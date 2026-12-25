// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isCopilotRefusal } from "../../core/copilot-refusal.js";
import { isProviderQuotaExhausted } from "../../core/quota-exhaustion.js";
import { isResponseSchemaRejection } from "../../core/response-schema.js";
import { isEngineContextOverflow, isProviderContentFilter } from "../../engine/ai.js";
import { WORKER_STDOUT_UNDRAINED_REASON } from "../../lib/worker-wire/ndjson.js";
import {
	WORKER_EXIT_PERMISSION_REQUIRED,
	WORKER_PROVIDER_HTTP_STATUS_MARKER,
	WORKER_SPEC_VERSION_SKEW,
} from "../../lib/worker-wire/spec-contract.js";
import type { RunTerminationEvidence } from "./outcome.js";
import type { RunOutcome, RunOutcomeCode } from "./types.js";
import {
	ORCHESTRATOR_STDOUT_UNREAD_REASON,
	type SpawnedWorkerResult,
	WORKER_REPORTED_EVIDENCE_PREFIX,
} from "./worker-spawn.js";

export type FailureClass =
	| "operator-cancel"
	| "policy"
	| "permission"
	| "deterministic-task"
	| "model-quality"
	| "provider-refusal"
	| "connection-auth"
	| "connection-rate-limit"
	| "connection-transient"
	| "capacity"
	| "host-channel"
	| "host-version"
	| "host-resource"
	| "worker-runtime"
	| "internal";

const FAILURE_CLASS_WORDS: Partial<Record<FailureClass, string>> = {
	"model-quality": "the model gave no usable result",
	"provider-refusal": "the provider refused the request",
	"connection-auth": "the provider rejected its credentials",
	"connection-rate-limit": "the provider rate-limited it",
	"connection-transient": "the provider was unavailable",
	capacity: "the route ran out of capacity",
	"host-channel": "its worker was lost for an unknown reason",
	"host-version": "its host runs an incompatible version",
	"host-resource": "its host ran out of resources",
	"worker-runtime": "the worker failed to run",
};

/**
 * Why a route was left, in the operator's words; an unmapped reason passes through as it was recorded. Many things end a
 * worker on its host, so there `detail`, the run's own end, is the reason; a bare exit code names none.
 */
export function failureClassWords(failureClass: string, detail: string | null = null): string {
	if (failureClass === "host-channel" && detail !== null)
		return detail.startsWith("exit code ") ? `its worker ended for an unknown reason (${detail})` : detail;
	return FAILURE_CLASS_WORDS[failureClass as FailureClass] ?? failureClass;
}

export type RoutePart = "agent" | "connection" | "model" | "host" | "runtime";

export interface RetryDecision {
	retry: boolean;
	retryAfterMs?: number;
	excludedRouteParts: RoutePart[];
	/** Typed authority to consider another agent; only model-quality evidence can carry it. */
	qualityEscalation: null | { kind: "model-quality"; allowAgentChange: true };
	reasonCode: string;
}

/**
 * Connection failures worth another attempt. A bare 500 and a refused, reset, or
 * failed connection mean the endpoint could not answer this time, not that the
 * worker runtime is broken, so they fail over to another connection. "Request timed
 * out." and "Connection error." are the OpenAI SDK's own wording for the same.
 */
const TRANSIENT_CONNECTION_TEXT =
	/timeout|timed out|temporar|unavailable|\b50[0234]\b|internal server error|econnrefused|econnreset|fetch failed|connection error/;

const WORKERSPEC_REJECTION = /\[worker\] fatal: workerspec/;

/** CopilotSdkUnavailableError and ClaudeAgentSdkUnavailableError wording, lowercased. */
const MISSING_RUNTIME_COMPONENT =
	/the (?:copilot-sdk|claude sdk) runtime needs \S+\. run: pancode programs install (?:copilot-sdk|claude-sdk)\b|no @anthropic-ai\/claude-agent-sdk in prepared prefix\b/;

/** The Copilot runtime's not-signed-in refusal, lowercased; only an operator sign-in changes it. */
const COPILOT_NOT_SIGNED_IN = /github copilot is not signed in\b/;

/** HTTP status the worker reported for the provider answer that ended its run. */
function workerProviderHttpStatus(result: SpawnedWorkerResult | null): number | null {
	const tail = result?.stderrTail;
	if (typeof tail !== "string") return null;
	const at = tail.lastIndexOf(WORKER_PROVIDER_HTTP_STATUS_MARKER);
	if (at < 0) return null;
	const match = /^\d{3}\b/u.exec(tail.slice(at + WORKER_PROVIDER_HTTP_STATUS_MARKER.length));
	return match === null ? null : Number(match[0]);
}

/** Lines of a worker's stderr tail that carry the provider's own message. */
const PROVIDER_MESSAGE_LINE = /^(?:\[worker\] (?:agent ended with stopreason=error|provider error): |(?=acp ))(.*)$/;

/**
 * The provider's message alone: the worker's last provider error and the
 * stderr lines that quote one. Text patterns run only over this, so a port
 * number, a test name or a file error elsewhere in the tail cannot read as a
 * provider status.
 */
function providerMessageText(result: SpawnedWorkerResult | null, providerError?: string | null): string {
	const tail = (result?.stderrTail ?? "").toLowerCase();
	// A tail with no worker line came from a peer or runtime that writes the provider's answer as is.
	const lines = !/^\[worker\] /m.test(tail)
		? tail.length > 0
			? [tail]
			: []
		: tail
				.split("\n")
				.map((line) => PROVIDER_MESSAGE_LINE.exec(line)?.[1])
				.filter((line): line is string => line !== undefined);
	if (typeof providerError === "string" && providerError.length > 0) lines.push(providerError.toLowerCase());
	return lines.join("\n");
}

function resultText(result: SpawnedWorkerResult | null, providerError?: string | null): string {
	return [result?.stderrTail, providerError]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join("\n")
		.toLowerCase();
}

// The worker words this remedy for its own machine: the client command it names does not reach the host.
const COMPONENT_REMEDY =
	/Run: pancode programs install (copilot-sdk|claude-sdk)\. This installs a separate component at ([^;]+);/g;

/** A remote worker's missing-component remedy, reworded to the client command that installs it on that host. */
export function hostComponentRemedy(text: string, hostId: string): string {
	return text.replace(
		COMPONENT_REMEDY,
		(_match, tool: string, path: string) =>
			`Install it on host '${hostId}' from this client: pancode fleet hosts programs install ${hostId} ${tool} --yes. This installs a separate component at ${path} on that host;`,
	);
}

/** A relayed worker frame with every string's missing-component remedy reworded for the host; the input is not mutated. */
export function hostComponentRemedyEvent<T>(event: T, hostId: string): T {
	const rewrite = (value: unknown): unknown => {
		if (typeof value === "string") return hostComponentRemedy(value, hostId);
		if (Array.isArray(value)) return value.map(rewrite);
		if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
			return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, rewrite(inner)]));
		}
		return value;
	};
	return JSON.stringify(event)?.includes("pancode programs install") === true ? (rewrite(event) as T) : event;
}

/** True only for typed terminal conditions that retrying unchanged cannot heal. */
export function isDeterministicOutcomeCode(code: RunOutcomeCode | null | undefined): boolean {
	return (
		code === "vram_capacity_fit_failure" ||
		code === "worker_tool_call_cap_exhausted" ||
		code === "worker_context_exhausted" ||
		code === "worker_turn_timeout" ||
		code === "worker_run_timeout" ||
		code === "worker_output_cap_exhausted" ||
		code === "loop_guard_tools_disabled_exhausted" ||
		code === "exploration_stalled" ||
		code === "result_contract_exhausted" ||
		code === "host_verification_rejected" ||
		code === "obligation_unmet" ||
		code === "worker_not_done" ||
		code === "worker_partial_work" ||
		code === "worker_mutation_blocked" ||
		code === "merge_withheld" ||
		code === "worker_removed_tests" ||
		code === "assurance_compromised" ||
		code === "information_flow_blocked" ||
		code === "acp_model_unavailable" ||
		code === "acp_thinking_unavailable"
	);
}

/**
 * Whether a deterministic-task class came from the provider's context-overflow
 * verdict rather than an outcome code, a rejected schema, or a rejected worker
 * spec. Only this cause can succeed elsewhere: the same prompt fits a route
 * whose window is larger.
 */
export function isContextOverflowFailure(
	failureClass: FailureClass,
	result: SpawnedWorkerResult | null,
	code: RunOutcomeCode | null | undefined,
	providerError?: string | null,
): boolean {
	if (failureClass !== "deterministic-task") return false;
	// A run that exhausted its window is the same verdict reached from inside the run: it earns the overflow's one
	// retry onto a strictly larger window, and nothing else retries it (DESIGN 4.5, fleet M8).
	if (code === "worker_context_exhausted") return true;
	if (isDeterministicOutcomeCode(code)) return false;
	const diagnostic = resultText(result, providerError);
	if (diagnostic === "" || isResponseSchemaRejection(diagnostic) || WORKERSPEC_REJECTION.test(diagnostic)) return false;
	return isEngineContextOverflow(diagnostic);
}

/**
 * Classify coordinator-owned termination evidence without mutating routing state.
 * `providerError` is the worker's last provider error message. A worker that
 * ends on a structured handoff writes nothing to stderr, so without it a 429
 * or a content filter on a scout classified as a worker runtime failure. The
 * ACP path already passes the provider message in place of stderr.
 */
export function classifyFailure(
	evidence: RunTerminationEvidence,
	result: SpawnedWorkerResult | null,
	outcome: RunOutcome,
	code: RunOutcomeCode | null | undefined,
	providerError?: string | null,
): FailureClass {
	if (evidence.abortedByOperator || outcome === "canceled") return "operator-cancel";
	if (evidence.policyDenied !== null || outcome === "denied_by_policy") return "policy";
	if (evidence.permissionFailure || evidence.exitCode === WORKER_EXIT_PERMISSION_REQUIRED) return "permission";
	// Ruling 5: an unmet obligation is the model's, even under a deterministic code such as a builder's obligation_unmet.
	if (evidence.obligationUnmet !== undefined) return "model-quality";
	if (isDeterministicOutcomeCode(code)) return "deterministic-task";
	// The peer refused this seat's sign-in, as a 401/403 does: another connection may serve, this one will not (C-16).
	// Google wants the peer's account verified (403 VALIDATION_REQUIRED): this seat serves nothing until the operator does.
	if (code === "acp_auth_required" || code === "acp_account_verification_required") return "connection-auth";
	// #425: an unrepaired result can be retried, but its shape says nothing about endpoint health.
	if (code === "result_contract_invalid") return "model-quality";
	if (evidence.qualityGateFailure === true) return "model-quality";
	// A host whose worker does not read this spec's version runs another
	// build. The spec is sound and another host may read it, so the attempt
	// moves off this host; the host itself stays usable for specs it reads.
	if (WORKER_SPEC_VERSION_SKEW.test(resultText(result, providerError))) return "host-version";
	// A typed control-channel failure is host evidence on its own. It is checked
	// before the diagnostic text so a stderr tail that happens to mention a
	// connection error cannot reclassify a channel that demonstrably failed.
	// A lost hook answer is not one: the worker decides the call by the hook's
	// own policy and the run goes on, so the run's end classifies by its own evidence.
	if (result?.channelFailure !== undefined && result.channelFailure !== "hook_result") return "host-channel";
	// A worker its host found dead moves to another host whatever its exit code: a full disk there exits 1, not 255.
	if (result?.foundDead === true) return "host-channel";
	if (evidence.stallKilled || outcome === "stalled" || outcome === "spawn_failed" || result?.exitCode === 255) {
		return "host-channel";
	}
	// #425: an output gap left because this host read the worker's stdout too
	// slowly says nothing about the route, so it retries unchanged and charges
	// no breaker, whichever side noticed the gap.
	const gap = result?.evidenceIncomplete;
	if (
		gap?.startsWith(ORCHESTRATOR_STDOUT_UNREAD_REASON) === true ||
		gap?.startsWith(`${WORKER_REPORTED_EVIDENCE_PREFIX}${WORKER_STDOUT_UNDRAINED_REASON}`) === true
	) {
		return "internal";
	}
	const diagnostic = resultText(result, providerError);
	// Copilot refused on policy, quota, rate limit or authorization. That is the seat's answer, not endpoint
	// health: it is surfaced as is and never retried on this or another account or connection.
	if (isCopilotRefusal(diagnostic)) return "policy";
	// The provider's content filter answered, so the endpoint is up and the
	// worker runtime did nothing wrong. Charging it to the connection breaker let
	// three filtered scouts in a row park a healthy Mercury endpoint for every
	// other run. The filter is stochastic: over 28 scout attempts on this
	// repository it stopped 13, and a same-route retry recovered half of the
	// filtered assignments.
	if (outcome === "failed" && isProviderContentFilter(diagnostic)) return "provider-refusal";
	// A response schema the server will not compile into a grammar is a verdict
	// on the request PanCode sent, not on the connection. Retrying the identical bytes
	// earns the identical 400, and letting it reach the connection breaker parks a
	// healthy endpoint for every other run in the window. Deterministic ends the
	// attempt here and leaves the caller free to redispatch without the schema.
	if (isResponseSchemaRejection(diagnostic)) return "deterministic-task";
	// The worker rejected the specification the orchestrator wrote. A retry sends
	// a document built the same way from the same settings and earns the same
	// rejection, so three attempts only tripled the cost of one configuration
	// error. Ending it here surfaces the contract message the operator has to act
	// on instead of burying it under two more identical failures.
	if (WORKERSPEC_REJECTION.test(diagnostic)) return "deterministic-task";
	// The worker's machine lacks an optional runtime SDK component. Every attempt
	// on that machine earns the same refusal until someone installs it, so a
	// retry only repeats the error and charging the connection breaker blames an
	// endpoint PanCode never reached.
	if (MISSING_RUNTIME_COMPONENT.test(diagnostic)) return "deterministic-task";
	// A Copilot worker that is not signed in earns the same refusal on every
	// attempt until the operator signs in.
	if (COPILOT_NOT_SIGNED_IN.test(diagnostic)) return "deterministic-task";
	// ACP model admission and 400/404 prompt verdicts reject the same request
	// on every attempt. They do not indicate that the peer is unhealthy.
	if (
		/^acp delegation failed: acp peer (?:does not offer requested (?:model|thinking level)|offers multiple efforts for requested model|cannot reopen session|answered session\/(?:resume|load) outside acp v1)\b/.test(
			diagnostic,
		) ||
		/^acp peer reported http (?:400|404):/.test(diagnostic) ||
		/^acp delegation failed: acp (?:session\/prompt|session\/set_model) failed: (?:http )?(?:400|404)\b/.test(diagnostic)
	)
		return "deterministic-task";
	// An ACP peer never writes the worker's typed status marker, so its 408
	// needs the same transient verdict here that the typed 408 gets below.
	// Without it a 408 whose body lacks timeout wording fell to worker-runtime.
	if (/^acp peer reported http 408:/.test(diagnostic)) return "connection-transient";
	// A provider that reports the prompt no longer fits the model's context
	// window has judged the request, not the connection. The identical input earns
	// the identical overflow on every retry, and charging it to the connection
	// breaker would park a healthy endpoint for runs whose prompts do fit. The
	// engine's detector carries pi-ai's per-provider patterns, including the
	// llama.cpp and Ollama "exceeds the available context size" wording.
	if (diagnostic !== "" && isEngineContextOverflow(diagnostic)) return "deterministic-task";
	const message = providerMessageText(result, providerError);
	// Terminal provider quota or credit exhaustion (such as OpenRouter free-models-per-day) is a route/account limit,
	// not a transient throttle: stop without retrying or failing over to another connection.
	if (isProviderQuotaExhausted(message)) return "policy";
	// The server rejected the request itself. Resending the identical bytes earns
	// the identical answer: a coder worker sent one 400 three times in 0.6 s while
	// the main agent sent it once. 408 and 429 stay retryable, and 401/403 keep
	// their connection failover below.
	const httpStatus = workerProviderHttpStatus(result);
	if (httpStatus !== null && httpStatus >= 400 && httpStatus < 500 && ![401, 403, 408, 429].includes(httpStatus)) {
		return "deterministic-task";
	}
	// A typed 408 says the endpoint gave up waiting on this request, the same
	// verdict a 5xx carries. Typed 5xx reach connection-transient only because the
	// marker line matches TRANSIENT_CONNECTION_TEXT; 408 has no such wording, so it
	// fell to worker-runtime and retried on another runtime against the same
	// slow connection.
	if (httpStatus === 408) return "connection-transient";
	// The typed status decides before any text: it is what the provider answered.
	if (httpStatus === 401 || httpStatus === 403) return "connection-auth";
	if (httpStatus === 429) return "connection-rate-limit";
	if (httpStatus !== null && httpStatus >= 500 && httpStatus < 600) return "connection-transient";
	if (/\b(?:401|403)\b|unauthorized|forbidden|invalid api key|authentication/.test(message)) return "connection-auth";
	if (/\b429\b|rate[ -]?limit|too many requests|^antigravity quota exhausted\b/m.test(message))
		return "connection-rate-limit";
	if (/\bvram\b|\bgpu\b|\bcuda\b|\boom\b|out of memory/.test(message)) return "host-resource";
	// Anthropic's overloaded_error is the provider's own load, not this host's capacity.
	if (/overloaded_error/.test(message)) return "connection-transient";
	if (/capacity|overloaded|queue full/.test(message)) return "capacity";
	if (evidence.timedOut || outcome === "timed_out" || TRANSIENT_CONNECTION_TEXT.test(message)) {
		return "connection-transient";
	}
	if (outcome === "failed") return "worker-runtime";
	return "internal";
}

/** Pure bounded retry policy. attempt is the zero-based lineage attempt. */
export function decideRetry(failureClass: FailureClass, attempt: number, maxRetries: number): RetryDecision {
	const exhausted = maxRetries <= 0 || attempt >= maxRetries;
	const base = (
		excludedRouteParts: RoutePart[],
		reasonCode: string,
		qualityEscalation: RetryDecision["qualityEscalation"] = null,
	): RetryDecision => ({
		retry: !exhausted,
		excludedRouteParts,
		qualityEscalation,
		reasonCode: exhausted ? "retry-exhausted" : reasonCode,
	});

	switch (failureClass) {
		case "operator-cancel":
		case "policy":
		case "permission":
		case "deterministic-task":
			return {
				retry: false,
				excludedRouteParts: [],
				qualityEscalation: null,
				reasonCode: `non-retryable-${failureClass}`,
			};
		case "provider-refusal":
			return base([], "retry-provider-refusal");
		case "model-quality":
			return base(["agent", "model"], "retry-model-quality", {
				kind: "model-quality",
				allowAgentChange: true,
			});
		case "host-channel":
			return base(["host"], "retry-host-channel");
		case "host-version":
			return base(["host"], "retry-host-version");
		case "host-resource":
			return base(["host"], "retry-host-resource");
		case "connection-auth":
			return base(["connection"], "retry-connection-auth");
		case "connection-rate-limit": {
			const decision = base(["connection"], "retry-connection-rate-limit");
			return decision.retry ? { ...decision, retryAfterMs: 1_000 } : decision;
		}
		case "connection-transient":
			return base(["connection"], "retry-connection-transient");
		case "capacity":
			return base(["host"], "retry-capacity");
		case "worker-runtime":
			return base(["runtime"], "retry-worker-runtime");
		case "internal":
			return base([], "retry-internal");
	}
}

export function affectsConnectionBreaker(failureClass: FailureClass): boolean {
	return (
		failureClass === "connection-auth" ||
		failureClass === "connection-rate-limit" ||
		failureClass === "connection-transient" ||
		failureClass === "worker-runtime"
	);
}

function affectsHostBreaker(failureClass: FailureClass): boolean {
	return failureClass === "host-channel" || failureClass === "host-resource" || failureClass === "capacity";
}

export function isInfrastructureFailure(failureClass: FailureClass): boolean {
	return (
		affectsConnectionBreaker(failureClass) ||
		affectsHostBreaker(failureClass) ||
		failureClass === "host-version" ||
		failureClass === "internal"
	);
}
