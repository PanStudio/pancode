// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import { Value } from "typebox/value";
import { isAntigravityAcp } from "../core/antigravity-profile.js";
import { watchCredentialExpiry } from "../core/credential-expiry.js";
import {
	DEFAULT_DELEGATION_CONNECT_TIMEOUT_MS,
	DEFAULT_DELEGATION_TURN_TIMEOUT_MS,
	type DelegationAgentConfig,
} from "../core/defaults.js";
import { readPancodeVersion } from "../core/package-root.js";
import { processBirthToken } from "../core/process-identity.js";
import type { WorkerTelemetryContext } from "../core/telemetry/context.js";
import { withTelemetryContext } from "../core/telemetry/context.js";
import type { Quantity } from "../core/telemetry/dto-quantities.js";
import type { Fact, FactSum } from "../core/telemetry/fact.js";
import { createTelemetryForwarder } from "../core/telemetry/forwarder.js";
import { sumFacts } from "../core/telemetry/pricing.js";
import type { RunUsage } from "../core/telemetry/run-schemas.js";
import { tokenUsageCounts } from "../core/token-split.js";
import { isRecord } from "../core/type-guards.js";
import type { HeartbeatStamp } from "../domains/dispatch/heartbeat.js";
import { isBuiltinClaudeAcp } from "../domains/providers/auth/index.js";
import type { SafetyContract } from "../domains/safety/contract.js";
import { externalUsageFacts, reportedUsageSums } from "../engine/external-call-telemetry.js";
import type { AgentEvent } from "../engine/types.js";
import type { PancodeWorkerEvent } from "../engine/worker-events.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import type { BodyOf } from "../lib/worker-wire/agentives.js";
import { prepareAntigravityLaunch } from "./antigravity-launch.js";

// The Antigravity connection probe reaches this through the adapter seam (check-boundaries rule6).
export { AcpAuthRequiredError } from "./errors.js";

import type { AntigravityQuestion, AntigravityShims } from "./antigravity-shims.js";
import { createAntigravityShims } from "./antigravity-shims.js";
import { withInstalledCodex } from "./codex-launch.js";
import { AcpAuthRequiredError, AcpError, AcpProcessError, AcpTimeoutError, acpErrorMessage } from "./errors.js";
import { AcpEventMapper } from "./event-mapper.js";
import { legacyModelRequest, offeredChoices, peerSelectOption } from "./peer-config-options.js";
import { AcpToolMediator } from "./tool-mediator.js";
import {
	type AcpForceTerminationResult,
	createStdioTransport,
	DEFAULT_CANCEL_GRACE_MS,
	type StdioTransportOptions,
} from "./transport.js";
import type {
	AcpInitializeResponse,
	AcpPromptResponse,
	AcpRequestPermissionResponse,
	AcpToolCallUpdate,
	AcpUsageMeta,
} from "./types.js";
import { ACP_USAGE_META_KEY, AcpUsageMetaSchema } from "./types.js";
import type { AcpDelegationFailureCode, AcpDelegationResult, AcpPostSettle, AcpUsageLimit } from "./types-fleet.js";
import {
	ACP_UPSTREAM_V1,
	AcpV1LoadSessionResponseSchema,
	AcpV1ResumeSessionResponseSchema,
} from "./upstream-schema.js";

type AcpRunEvent = AgentEvent | PancodeWorkerEvent;

/** Safety cap on how long a session stays open after its prompt while the peer still reports work in progress. */
const POST_SETTLE_CAP_MS = 120_000;
/** How often a post-settle window looks again for a closed transport between the peer's updates. */
const POST_SETTLE_POLL_MS = 100;

export interface AcpDelegationRunInput {
	telemetry?: { context: WorkerTelemetryContext; connection: RunUsage["connection"] };
	agent: DelegationAgentConfig;
	/** Resolved launch secrets are separate from the persisted agent recipe. */
	environment?: Record<string, string>;
	credentialExpiresAt?: number;
	task: string;
	/** Explicit peer model requested for this run. */
	model?: string;
	/** Explicit effort for a peer model that advertises effort variants. */
	thinkingLevel?: string;
	systemPrompt?: string;
	dynamicPromptMessages?: ReadonlyArray<{ body: string }>;
	cwd: string;
	safety: SafetyContract;
	readOnly?: boolean;
	/**
	 * Canonical tools this delegation may use, handed to the mediator as a hard
	 * scope. Absent leaves the peer's own surface to the safety net: an ACP
	 * delegation carries no recipe, so dispatch has no admitted list to supply
	 * and an empty one would deny every call.
	 */
	allowedTools?: ReadonlyArray<string>;
	signal?: AbortSignal;
	/** Testable SIGTERM grace used by hard termination. */
	terminationGraceMs?: number;
	/** Testable post-SIGKILL exit-observation bound. */
	terminationWaitMs?: number;
	/** Grace for session/cancel before abort escalates into hard termination. */
	cancelGraceMs?: number;
	/** Wall clock for the persisted heartbeat anchor. */
	now?: () => number;
	/** Monotonic clock for event-inactivity spans. */
	monotonicNow?: () => number;
	/**
	 * Puts a peer's fixed-choice question to a live operator and resolves the `optionId` they picked, or null when no
	 * operator may answer. Absent, or null, answers the question cancelled. The signal aborts when the run ends.
	 */
	askPeerQuestion?: (question: AcpPeerQuestion, signal: AbortSignal) => Promise<string | null>;
	/**
	 * Reopen this earlier peer session instead of opening a new one: `session/resume` when the peer advertises it, else
	 * `session/load` with its replayed history kept out of the run's events, else the run fails naming the peer.
	 */
	reopen?: { sessionId: string };
	/** Testable stand-in for the safety cap on a post-settle window; the run uses POST_SETTLE_CAP_MS. */
	postSettleCapMs?: number;
}

/** A fixed-choice question an ACP peer (agy `interaction_*`) asked, with the choices it takes back by `optionId`. */
export interface AcpPeerQuestion {
	questionId: string;
	question: string;
	options: ReadonlyArray<{ optionId: string; label: string }>;
	securityWarning?: string;
}

export interface AcpDelegationRunHandle {
	pid: number | null;
	events: AsyncIterableIterator<AcpRunEvent>;
	promise: Promise<AcpDelegationResult>;
	abort(): void;
	/**
	 * Hard-terminate a stalled peer: reject pending RPCs, SIGTERM the owned
	 * process scope, escalate to SIGKILL after a bounded grace, and keep
	 * `promise` pending until process/stdio closure has been observed or the
	 * final observation bound expires.
	 */
	kill(): void;
	/**
	 * Mid-turn guidance for a peer that takes it as another `session/prompt` (agy 1.5.0 and later), never
	 * `session/cancel`. False when the peer has no such channel or no turn is running.
	 */
	steer?(text: string): boolean;
	/** Honest agentives capability row for this live ACP peer (spec 6.3). */
	capabilities?(): BodyOf<"member.join">["capabilities"];
	heartbeatAt: HeartbeatStamp;
	toolCallLog(): ReturnType<AcpToolMediator["snapshot"]>["toolCallLog"];
}

function acpCapabilitiesForSteering(steers: boolean): BodyOf<"member.join">["capabilities"] {
	return {
		hostFacts: true,
		readBoard: false,
		propose: false,
		peerData: false,
		directive: steers,
		abort: true,
	};
}

/**
 * Honest pre-spawn agentives capability row for an ACP delegation recipe (spec 6.3).
 * External ACP peers carry no PanCode ledger or peer-data hook; `directive` is true only for
 * peers whose adapter exposes live prompt steering (`agy acp`, which admits version >= 1.5.1).
 */
export function acpDelegationCapabilities(agent: DelegationAgentConfig): BodyOf<"member.join">["capabilities"] {
	return acpCapabilitiesForSteering(isAntigravityAcp(agent));
}

class AsyncEventQueue<T> implements AsyncIterableIterator<T> {
	private readonly values: T[] = [];
	private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
	private done = false;

	[Symbol.asyncIterator](): AsyncIterableIterator<T> {
		return this;
	}

	next(): Promise<IteratorResult<T>> {
		const value = this.values.shift();
		if (value !== undefined) return Promise.resolve({ done: false, value });
		if (this.done) return Promise.resolve({ done: true, value: undefined });
		return new Promise((resolve) => this.waiters.push(resolve));
	}

	push(value: T): void {
		if (this.done) return;
		const waiter = this.waiters.shift();
		if (waiter) {
			waiter({ done: false, value });
			return;
		}
		this.values.push(value);
	}

	close(): void {
		if (this.done) return;
		this.done = true;
		while (this.waiters.length > 0) {
			const waiter = this.waiters.shift();
			waiter?.({ done: true, value: undefined });
		}
	}
}

/** The typed cause of a delegation that threw, or undefined when the error carries none (C-16). */
function delegationFailureCode(err: unknown, authFailed: boolean): AcpDelegationFailureCode | undefined {
	if (authFailed || err instanceof AcpAuthRequiredError) return "acp_auth_required";
	if (err instanceof AcpError && (err.code === "acp_model_unavailable" || err.code === "acp_thinking_unavailable"))
		return err.code;
	if (err instanceof AcpProcessError) return "acp_transport_error";
	return undefined;
}

/**
 * The peer's foreground state after a session update: what a `state_update` reports, or `previous` for any other
 * update. ACP v2 reports it, with a complete snapshot of background work when it reports any; v1 peers never send
 * it. Idle with no background listed is the peer saying its work is done.
 */
function peerStateAfter(
	update: Record<string, unknown> | null,
	previous: { busy: boolean; idle: boolean },
): { busy: boolean; idle: boolean } {
	if (update?.sessionUpdate !== "state_update") return previous;
	const backgroundWork = Array.isArray(update.background) && update.background.length > 0;
	return { busy: update.state !== "idle" || backgroundWork, idle: update.state === "idle" && !backgroundWork };
}

function sessionIdFrom(value: unknown): string | null {
	if (typeof value === "string" && value.length > 0) return value;
	if (!isRecord(value)) return null;
	const sessionId = value.sessionId ?? value.id;
	return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

function supportsSessionClose(init: AcpInitializeResponse | null): boolean {
	const caps = init?.agentCapabilities;
	if (!isRecord(caps)) return false;
	// Stable ACP v1 peers advertise session/close in sessionCapabilities.
	const sessionCaps = caps.sessionCapabilities;
	return isRecord(sessionCaps) && isRecord(sessionCaps.close);
}

/**
 * How a peer reopens an earlier session: `session/resume` restores it without replaying history, so it wins over
 * `session/load`, which streams the whole history back first. Null when the peer advertises neither.
 */
function reopenMethod(init: AcpInitializeResponse | null): "session/resume" | "session/load" | null {
	const caps = init?.agentCapabilities;
	if (!isRecord(caps)) return null;
	if (isRecord(caps.sessionCapabilities) && isRecord(caps.sessionCapabilities.resume)) return "session/resume";
	return caps.loadSession === true ? "session/load" : null;
}

function flattenPrompt(input: AcpDelegationRunInput, systemPromptSent = false): string {
	const parts = [
		systemPromptSent ? "" : (input.systemPrompt?.trim() ?? ""),
		...(input.dynamicPromptMessages ?? []).map((message) => message.body.trim()),
		"# Delegated Task",
		input.task.trim(),
	].filter((part) => part.length > 0);
	return parts.join("\n\n");
}

type QuantityFact = Quantity["fact"];
const notReported: Fact<number> = { kind: "unknown", reason: "provider-omitted" };

/** A peer's quantity as the sum it reported, coverage included, so an unknown part never erases the known (#434). */
function peerSum(fact: QuantityFact | undefined): FactSum {
	if (fact === undefined) return sumFacts([notReported]);
	if ("kind" in fact) return sumFacts([fact]);
	return { ...fact, coverage: { ...fact.coverage } };
}

/** The unknown contributions of a peer's count: how many of its calls reported no usage. */
function unreportedCalls(fact: QuantityFact | undefined): FactSum {
	if (fact === undefined) return sumFacts([notReported]);
	const count = "kind" in fact ? (fact.kind === "unknown" ? 1 : 0) : fact.unknownCount;
	return sumFacts([{ kind: "measured", value: count, source: "provider" }]);
}

const FULL_USAGE_CAPABILITIES = { _meta: { [ACP_USAGE_META_KEY]: { version: 1 } } };

/**
 * A PanCode peer's `_meta["pancode/usage"]`, read as the sums it states (#434). The session block covers the peer's
 * helpers and workers; the turn block covers what this delegation asked for. Its pricing is the peer's own claim.
 */
function pancodePeerUsageSums(meta: AcpUsageMeta, coverage: RunUsage["coverage"]): AcpUsageSums {
	const session = meta.session;
	const q = session?.quantities ?? meta.quantities;
	const usd = peerSum(q?.usd.fact);
	const free =
		session !== undefined &&
		session.pricedBy.free > 0 &&
		session.pricedBy.provider +
			session.pricedBy["connection-rates"] +
			session.pricedBy.catalog +
			session.pricedBy.none ===
			0;
	const priced = usd.coverage.measured > 0 || usd.coverage.estimated > 0;
	return {
		usage: {
			input: peerSum(q?.input.fact),
			output: peerSum(q?.output.fact),
			cacheRead: peerSum(q?.cacheRead.fact),
			cacheWrite: peerSum(q?.cacheWrite.fact),
			cacheWrite1h: sumFacts([notReported]),
			reasoning: peerSum(q?.reasoning.fact),
		},
		totalTokens: peerSum(q?.total.fact),
		apiCalls: peerSum(q?.calls.fact),
		unmeteredCalls: unreportedCalls(q?.total.fact),
		pricing: { usd, pricedBy: !priced ? "none" : free ? "free" : "provider" },
		coverage,
	};
}

type AcpUsageSums = Pick<RunUsage, "usage" | "totalTokens" | "apiCalls" | "unmeteredCalls" | "pricing" | "coverage">;

/** ACP reports describe a delegated scope; omitted call counts and pricing stay unknown (#434). */
export function acpUsageSums(value: unknown, coverage: RunUsage["coverage"] = "complete"): AcpUsageSums {
	if (Value.Check(AcpUsageMetaSchema, value) && (value.quantities !== undefined || value.session !== undefined))
		return pancodePeerUsageSums(value, coverage);
	// Another agent's usage carries plain counts and, at most, a cost it put no source on.
	const raw = isRecord(value) ? value : {};
	return reportedUsageSums(
		externalUsageFacts({
			coverage,
			usage: {
				...tokenUsageCounts(raw),
				pricedBy: "none",
				pancodeExternal: { tokenUsage: raw.estimated === true ? "unverified" : "provider-reported", cost: "unverified" },
			},
		}),
	);
}

function errorMessage(value: unknown): string {
	return value instanceof Error ? value.message : String(value);
}

function cancelGraceMs(value: number | undefined): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_CANCEL_GRACE_MS;
}

function errorEvents(messageText: string): AgentEvent[] {
	// The marker lets dispatch tell this fault from a real usage-less ACP reply, which looks identical otherwise.
	const message = {
		role: "assistant",
		pancodeSyntheticFault: true,
		content: [{ type: "text", text: messageText }],
		timestamp: Date.now(),
		stopReason: "error",
		errorMessage: messageText,
	};
	return [{ type: "message_end", message } as AgentEvent, { type: "agent_end", messages: [message] } as AgentEvent];
}

interface LaunchedAcpTransport {
	transport: ReturnType<typeof createStdioTransport>;
	antigravity: ReturnType<typeof prepareAntigravityLaunch> | null;
	agy: AntigravityShims | null;
}

/**
 * Admit agy's initialize answer, then sign in with agy's own Google login when it offers one: agy answers from its
 * stored login, and without one names the login command.
 */
async function admitAgy(
	agy: AntigravityShims | null,
	initialized: AcpInitializeResponse,
	transport: ReturnType<typeof createStdioTransport>,
	timeoutMs: number,
): Promise<void> {
	agy?.admit(initialized);
	const params = agy?.authenticate() ?? null;
	if (params === null) return;
	await transport.request<unknown>("authenticate", params, timeoutMs).catch((error: unknown) => {
		throw agy?.authFailure(error) ?? error;
	});
}

/**
 * What agy's store makes of a turn that ended with `ended` and no failure of its own: it fails only an end_turn or,
 * for quota, a refusal; any other end stands. agy maps only the provider's QUOTA_EXHAUSTED to refusal, so a refusal
 * is the usage limit even when the store said nothing. An API error counts only on end_turn.
 */
function agyStoreFailure(
	agy: AntigravityShims | null,
	sideband: ReturnType<AntigravityShims["sideband"]>,
	ended: string | undefined,
): { message?: string; usageLimit?: AcpUsageLimit; failureCode?: "acp_account_verification_required" } {
	const refused = agy !== null && ended === "refusal";
	if (ended !== "end_turn" && !refused) return {};
	const { validationRequired } = sideband;
	const usageLimit =
		sideband.usageLimit ?? (refused && validationRequired === undefined ? agy?.refusalLimit() : undefined);
	if (usageLimit !== undefined) return { message: usageLimit.message, usageLimit };
	if (validationRequired !== undefined)
		return { message: validationRequired.message, failureCode: "acp_account_verification_required" };
	return ended === "end_turn" && sideband.apiError !== undefined ? { message: sideband.apiError.message } : {};
}

function launchAcpTransport(
	input: Pick<AcpDelegationRunInput, "agent" | "cwd" | "environment" | "terminationGraceMs" | "terminationWaitMs">,
): LaunchedAcpTransport {
	const transportOptions: StdioTransportOptions = { cwd: input.agent.cwd ?? input.cwd };
	if (input.environment) transportOptions.env = input.environment;
	if (input.agent.env !== undefined) {
		// The safe child environment omits provider credentials. An explicitly
		// configured reference passes only the named value to this ACP peer,
		// while settings and receipts retain the reference rather than the key.
		transportOptions.env = {
			...transportOptions.env,
			...Object.fromEntries(
				Object.entries(input.agent.env).map(([name, value]) => {
					const reference = /^\{env:([A-Z_][A-Z0-9_]*)\}$/u.exec(value);
					if (reference === null) return [name, value];
					const sourceName = reference[1];
					const resolved = sourceName === undefined ? undefined : process.env[sourceName];
					if (resolved === undefined || resolved.length === 0)
						throw new Error(`ACP agent environment reference '${sourceName}' is unavailable`);
					return [name, resolved];
				}),
			),
		};
	}
	transportOptions.env = withInstalledCodex(input.agent, transportOptions.cwd ?? input.cwd, transportOptions.env);
	if (isBuiltinClaudeAcp(input.agent) && !input.agent.env?.PATH && !transportOptions.env?.CLAUDE_CODE_EXECUTABLE) {
		const installed = findExecutableOnPath("claude");
		if (installed) transportOptions.env = { ...transportOptions.env, CLAUDE_CODE_EXECUTABLE: installed };
	}
	const antigravity = isAntigravityAcp(input.agent)
		? prepareAntigravityLaunch(input.agent, transportOptions.env, transportOptions.cwd)
		: null;
	if (antigravity) transportOptions.env = antigravity.env;
	const agy = antigravity
		? createAntigravityShims({
				command: input.agent.command,
				launchArgs: antigravity.args,
				toolGovernance: input.agent.toolGovernance ?? "pancode-policy",
				profileDir: antigravity.profileDir,
				entryEnv: Object.keys(input.agent.env ?? {}),
			})
		: null;
	if (agy) Object.assign(transportOptions, agy.transportHooks);
	if (input.terminationGraceMs !== undefined) transportOptions.terminationGraceMs = input.terminationGraceMs;
	if (input.terminationWaitMs !== undefined) transportOptions.terminationWaitMs = input.terminationWaitMs;
	const transport = (() => {
		try {
			return createStdioTransport(input.agent.command, antigravity?.args ?? input.agent.args ?? [], transportOptions);
		} catch (error) {
			// No run will reach the finally below, so the launch dir goes now (spawn rejects, e.g., a NUL in an arg).
			antigravity?.discard();
			throw error;
		}
	})();
	antigravity?.recordChild(transport.pid);
	return { transport, antigravity, agy };
}

/** The earlier session reopened the way the peer allows, its answer held to the pinned upstream v1 schema. */
async function reopenAcpSession(
	transport: ReturnType<typeof createStdioTransport>,
	initialized: AcpInitializeResponse | null,
	earlier: string,
	cwd: string,
	connectTimeoutMs: number,
	callbacks: {
		onMethodChosen: (opened: "resume" | "load", sessionId: string) => void;
		setReplaying: (replaying: boolean) => void;
	},
): Promise<unknown> {
	const method = reopenMethod(initialized);
	if (method === null)
		throw new AcpError(
			"acp_session_unavailable",
			`ACP peer cannot reopen session '${earlier}': it advertises neither session/resume nor session/load`,
		);
	// Named before the answer, so an abort while the peer reopens it cancels that session.
	callbacks.onMethodChosen(method === "session/resume" ? "resume" : "load", earlier);
	callbacks.setReplaying(method === "session/load");
	let answer: unknown;
	try {
		answer = await transport.request<unknown>(method, { sessionId: earlier, cwd, mcpServers: [] }, connectTimeoutMs);
	} finally {
		callbacks.setReplaying(false);
	}
	const schema = method === "session/resume" ? AcpV1ResumeSessionResponseSchema : AcpV1LoadSessionResponseSchema;
	const invalid = Value.Errors(schema, answer)[0];
	if (invalid !== undefined)
		throw new AcpError(
			"acp_session_unavailable",
			`ACP peer answered ${method} outside ACP v1 (${ACP_UPSTREAM_V1.tag}): ${invalid.instancePath || "/"} ${invalid.message}`,
		);
	return answer;
}

async function configurePeerModelAndThinking(
	transport: ReturnType<typeof createStdioTransport>,
	sessionId: string,
	session: unknown,
	input: AcpDelegationRunInput,
	connectTimeoutMs: number,
	requireActive: () => void,
): Promise<string | null> {
	let selectedModelId: string | null = null;
	const configOptions = isRecord(session) ? session.configOptions : undefined;
	const modelOption = peerSelectOption(configOptions, "model", "model");
	let thoughtOption = peerSelectOption(configOptions, "thought_level");
	// agy also names a model with its effort as one legacy `<model>-<level>` id.
	const { model: requestedModel, thinkingLevel } = isAntigravityAcp(input.agent)
		? legacyModelRequest(input, modelOption, thoughtOption)
		: input;
	let effortInModelId = false;
	if (requestedModel !== undefined) {
		const ids = modelOption?.values ?? [];
		const current = modelOption?.currentValue ?? null;
		const matches = (id: string): boolean => id === requestedModel || id.startsWith(`${requestedModel}[`);
		const matching = ids.filter(matches);
		// An offered model id takes the level through its own options after the switch, never as an id suffix.
		const effortInModel = thinkingLevel !== undefined && thoughtOption === null && !ids.includes(requestedModel);
		effortInModelId = effortInModel;
		const requested =
			effortInModel && !requestedModel.endsWith("]") ? `${requestedModel}[${thinkingLevel}]` : requestedModel;
		const selected = ids.includes(requested)
			? requested
			: effortInModel || requestedModel.endsWith("]")
				? undefined
				: current !== null && matching.includes(current)
					? current
					: matching.length === 1
						? matching[0]
						: undefined;
		if (selected === undefined || modelOption === null) {
			throw new AcpError(
				"acp_model_unavailable",
				matching.length > 1 && thinkingLevel === undefined
					? `ACP peer offers multiple efforts for requested model '${requestedModel}'; specify thinkingLevel${offeredChoices(matching)}`
					: `ACP peer does not offer requested model '${requested}'${offeredChoices(ids)}`,
			);
		}
		if (selected !== current) {
			const updated = await transport.request<unknown>(
				"session/set_config_option",
				{ sessionId, configId: modelOption.id, value: selected },
				connectTimeoutMs,
			);
			requireActive();
			// The response carries the complete option state; a peer that
			// kept another model must not be recorded as running this one.
			const updatedOptions = isRecord(updated) ? updated.configOptions : undefined;
			const applied = peerSelectOption(updatedOptions, "model", "model")?.currentValue;
			if (typeof applied === "string" && applied !== selected) {
				throw new AcpError(
					"acp_model_unavailable",
					`ACP peer kept model '${applied}' after PanCode selected '${selected}'`,
				);
			}
			// Thinking levels differ per model (agy offers some models none), so the new state replaces the old.
			if (Array.isArray(updatedOptions)) thoughtOption = peerSelectOption(updatedOptions, "thought_level");
		}
		selectedModelId = selected;
	} else if (modelOption?.currentValue) {
		selectedModelId = modelOption.currentValue;
	}
	if (thinkingLevel !== undefined && !effortInModelId) {
		const level = thoughtOption?.values.find((value) => value.toLowerCase() === thinkingLevel.toLowerCase());
		if (thoughtOption === null || level === undefined) {
			throw new AcpError(
				"acp_thinking_unavailable",
				`ACP peer does not offer requested thinking level '${thinkingLevel}'${offeredChoices(thoughtOption?.values)}`,
			);
		}
		if (thoughtOption.currentValue !== level) {
			const updated = await transport.request<unknown>(
				"session/set_config_option",
				{ sessionId, configId: thoughtOption.id, value: level },
				connectTimeoutMs,
			);
			requireActive();
			const applied = peerSelectOption(
				isRecord(updated) ? updated.configOptions : undefined,
				"thought_level",
			)?.currentValue;
			if (typeof applied === "string" && applied !== level) {
				throw new AcpError(
					"acp_thinking_unavailable",
					`ACP peer kept thinking level '${applied}' after PanCode selected '${level}'`,
				);
			}
		}
	}
	return selectedModelId;
}

/**
 * Holds the session open after the prompt answered exactly while the peer reports work in progress, and closes it
 * once the peer reports idle (a v2 idle state with nothing in the background, or no call left open), at the
 * safety cap, or when the run is aborted or the transport closes.
 */
async function holdAcpPostSettle(params: {
	capMs: number;
	monotonicNow: () => number;
	getSessionUpdates: () => number;
	isAbortedOrClosed: () => boolean;
	isIdleOrNoBackground: () => boolean;
	clearPeerIdle: () => void;
	setWakeOnUpdate: (fn: () => void) => void;
	abortWake: Promise<"aborted">;
}): Promise<AcpPostSettle> {
	const startedAt = params.monotonicNow();
	const updatesBefore = params.getSessionUpdates();
	params.clearPeerIdle();
	const close = (ended: AcpPostSettle["ended"]): AcpPostSettle => ({
		waitedMs: Math.round(params.monotonicNow() - startedAt),
		updates: params.getSessionUpdates() - updatesBefore,
		ended,
	});
	try {
		for (;;) {
			if (params.isAbortedOrClosed()) return close("aborted");
			if (params.isIdleOrNoBackground()) return close("idle");
			const left = params.capMs - (params.monotonicNow() - startedAt);
			if (left <= 0) return close("cap");
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				new Promise<void>((resolve) => {
					params.setWakeOnUpdate(resolve);
					timer = setTimeout(resolve, Math.min(POST_SETTLE_POLL_MS, left));
				}),
				params.abortWake,
			]);
			clearTimeout(timer);
		}
	} finally {
		params.setWakeOnUpdate(() => {});
	}
}

async function closeAcpTransport(params: {
	transport: ReturnType<typeof createStdioTransport>;
	initialized: AcpInitializeResponse | null;
	sessionId: string | null;
	aborted: boolean;
	forceTermination: Promise<AcpForceTerminationResult> | null;
	beginForceTermination: () => Promise<AcpForceTerminationResult>;
	cancelGraceMs: number | undefined;
}): Promise<void> {
	let gracefulCloseFailed = false;
	if (
		params.forceTermination === null &&
		!params.aborted &&
		params.sessionId &&
		supportsSessionClose(params.initialized)
	) {
		try {
			await params.transport.request("session/close", { sessionId: params.sessionId }, 1000);
		} catch {
			gracefulCloseFailed = true;
		}
	}
	if (gracefulCloseFailed || params.aborted) {
		await params.beginForceTermination();
	} else if (params.forceTermination !== null) {
		await params.forceTermination;
	} else {
		params.transport.close();
		// A successful prompt still owns the external process. Give a peer
		// that does not advertise session/close a bounded EOF grace, then use
		// the same hard lifetime bound as abort/stall rather than returning a
		// successful run while the child remains alive.
		if (!(await params.transport.waitForExit(cancelGraceMs(params.cancelGraceMs)))) {
			await params.beginForceTermination();
		}
	}
}

async function answerAcpPeerQuestion(params: {
	shims: AntigravityShims;
	question: AntigravityQuestion;
	askPeerQuestion: AcpDelegationRunInput["askPeerQuestion"];
	isActive: () => boolean;
	parkedQuestions: Set<AbortController>;
	emit: (event: AcpRunEvent) => void;
}): Promise<AcpRequestPermissionResponse> {
	let optionId: string | null = null;
	const { askPeerQuestion: ask, question, shims } = params;
	if (ask !== undefined && question.options.length > 0 && params.isActive()) {
		const parked = new AbortController();
		params.parkedQuestions.add(parked);
		try {
			const { choices: _choices, ...asked } = question;
			optionId = await ask(asked, parked.signal);
		} catch {
			optionId = null;
		} finally {
			params.parkedQuestions.delete(parked);
		}
		if (parked.signal.aborted) optionId = null;
	}
	const response = shims.questionResponse(question, optionId);
	const picked = response.outcome.outcome === "selected" ? response.outcome.optionId : null;
	const selected = question.options.find((option) => option.optionId === picked)?.label;
	params.emit({
		type: "pancode_peer_question",
		payload: {
			questionId: question.questionId,
			question: question.question,
			choices: question.choices,
			...(question.securityWarning !== undefined ? { securityWarning: question.securityWarning } : {}),
			...(selected !== undefined ? { answer: "selected" as const, selected } : { answer: "cancelled" as const }),
		},
	});
	return response;
}

async function awaitAcpSteerPrompts(
	steerPrompts: ReadonlyArray<Promise<AcpPromptResponse>>,
	isAborted: () => boolean,
	abortWake: Promise<"aborted">,
	emit: (event: AcpRunEvent) => void,
): Promise<void> {
	// A steer continues the same turn: wait for every steer prompt, stop waiting on abort, and keep a steer
	// that failed after the turn answered as a record rather than the run's failure.
	for (let index = 0; index < steerPrompts.length && !isAborted(); index++) {
		const steered = steerPrompts[index];
		if (steered === undefined) continue;
		const outcome = await Promise.race([
			steered.then(
				() => "settled" as const,
				(error: unknown) => ({ error }),
			),
			abortWake,
		]);
		if (outcome === "aborted") break;
		if (outcome !== "settled")
			emit({ type: "pancode_peer_steer_failed", payload: { reason: acpErrorMessage(outcome.error) } });
	}
}

/**
 * The models a peer offers this sign-in, read from the `model` config option its `session/new` answer carries: one
 * launch, initialize, agy's own authenticate, an empty session, then close. No prompt is sent, so the peer spends
 * nothing; agy keeps the empty session in its own store.
 */
export async function listAcpPeerModels(
	agent: DelegationAgentConfig,
	options: { cwd: string; signal?: AbortSignal },
): Promise<{ models: string[]; current: string | null }> {
	options.signal?.throwIfAborted();
	const connectTimeoutMs = agent.connectTimeoutMs ?? DEFAULT_DELEGATION_CONNECT_TIMEOUT_MS;
	const { transport, antigravity, agy } = launchAcpTransport({ agent, cwd: options.cwd });
	let initialized: AcpInitializeResponse | null = null;
	let sessionId: string | null = null;
	let aborted = false;
	let forceTermination: Promise<AcpForceTerminationResult> | null = null;
	const beginForceTermination = (): Promise<AcpForceTerminationResult> => {
		forceTermination ??= transport.forceTerminate();
		return forceTermination;
	};
	const onAbort = (): void => {
		aborted = true;
		void beginForceTermination();
	};
	options.signal?.addEventListener("abort", onAbort, { once: true });
	try {
		initialized = await transport.request<AcpInitializeResponse>(
			"initialize",
			{
				protocolVersion: 1,
				clientCapabilities: agy?.clientCapabilities ?? FULL_USAGE_CAPABILITIES,
				clientInfo: { name: "pancode", title: "PanCode", version: readPancodeVersion() },
			},
			connectTimeoutMs,
		);
		await admitAgy(agy, initialized, transport, connectTimeoutMs);
		const params = agy?.sessionNew(options.cwd, undefined).params ?? { cwd: options.cwd, mcpServers: [] };
		const session = await transport.request<unknown>("session/new", params, connectTimeoutMs).catch((error: unknown) => {
			throw agy?.authFailure(error) ?? error;
		});
		sessionId = sessionIdFrom(session);
		const option = peerSelectOption(isRecord(session) ? session.configOptions : undefined, "model", "model");
		return { models: option?.values ?? [], current: option?.currentValue ?? null };
	} finally {
		options.signal?.removeEventListener("abort", onAbort);
		await closeAcpTransport({
			transport,
			initialized,
			sessionId,
			aborted,
			forceTermination,
			beginForceTermination,
			cancelGraceMs: undefined,
		});
		await antigravity?.cleanup();
	}
}

export function startAcpDelegationRun(input: AcpDelegationRunInput): AcpDelegationRunHandle {
	// Connection faults stay bounded. Elapsed turn time is not a progress signal;
	// only an explicit positive timeout stops a healthy turn. Dispatch owns its
	// event-inactivity watchdog and cancellation/process cleanup.
	const connectTimeoutMs = input.agent.connectTimeoutMs ?? DEFAULT_DELEGATION_CONNECT_TIMEOUT_MS;
	const turnTimeoutMs = input.agent.turnTimeoutMs ?? DEFAULT_DELEGATION_TURN_TIMEOUT_MS;
	const now = input.now ?? Date.now;
	const monotonicNow = input.monotonicNow ?? (() => performance.now());
	const heartbeatWallAnchor = now();
	const heartbeatMonotonicAnchor = monotonicNow();
	const heartbeatAt: HeartbeatStamp = {
		current: heartbeatWallAnchor,
		monotonic: heartbeatMonotonicAnchor,
	};
	const queue = new AsyncEventQueue<AcpRunEvent>();
	const { transport, antigravity, agy } = launchAcpTransport(input);
	// Tool frames map to PanCode calls as approvals do, through agy's shim when the peer is agy (C-15).
	const mapper = new AcpEventMapper({
		cwd: input.cwd,
		normalizeToolCall: (toolCall) => {
			const request = agy?.toolRequest({ toolCall });
			return isRecord(request) && isRecord(request.toolCall) ? (request.toolCall as AcpToolCallUpdate) : toolCall;
		},
	});
	let sessionId: string | null = null;
	let opened: "new" | "resume" | "load" = "new";
	let replaying = false;
	let replayedUpdates = 0;
	// What the peer has said since the prompt, which a post-settle window reads to tell live background work from done.
	let sessionUpdates = 0;
	let peerState = { busy: false, idle: false };
	// A post-settle window waits on this; every peer update wakes it to read the work the peer now reports.
	let wakeOnUpdate = (): void => {};
	let initialized: AcpInitializeResponse | null = null;
	let aborted = false;
	let finished = false;
	let cancelTimer: ReturnType<typeof setTimeout> | null = null;
	let forceTermination: Promise<AcpForceTerminationResult> | null = null;
	let unregisterAbortSignal = (): void => {};
	let authFailure: string | null = null;
	// A read-only run holds only while agy stays in the mode where it asks; set when agy reports another one.
	let modeFailure: string | null = null;
	const beginForceTermination = (): Promise<AcpForceTerminationResult> => {
		forceTermination ??= transport.forceTerminate();
		return forceTermination;
	};
	const clearCancelTimer = (): void => {
		if (cancelTimer === null) return;
		clearTimeout(cancelTimer);
		cancelTimer = null;
	};
	const emit = (event: AcpRunEvent): void => {
		const stamp = monotonicNow();
		heartbeatAt.monotonic = stamp;
		heartbeatAt.current = heartbeatWallAnchor + (stamp - heartbeatMonotonicAnchor);
		queue.push(event);
	};
	const telemetry = input.telemetry;
	const forwarder = telemetry
		? createTelemetryForwarder(
				telemetry.context,
				{ host: hostname(), pid: process.pid, birthToken: processBirthToken(), monoEpochWallMs: performance.timeOrigin },
				emit,
				4096,
				false,
			)
		: undefined;
	if (telemetry) {
		forwarder?.enqueue({
			kind: "process.started",
			data: {},
			ctx: telemetry.context,
			wallMs: Date.now(),
			mono: performance.now(),
		});
		forwarder?.flush();
	}
	let usageRecorded = false;
	/** The delegation's usage under the model its session ran, so a cost report groups it by that model, not the agent. */
	const recordUsage = (
		raw: unknown,
		scope: RunUsage["scope"],
		coverage: RunUsage["coverage"],
		selectedModelId: string | null,
	) => {
		if (!telemetry) return;
		const connection =
			selectedModelId === null ? telemetry.connection : { ...telemetry.connection, requestedModel: selectedModelId };
		forwarder?.enqueue({
			kind: "run.usage_reported",
			data: { ...acpUsageSums(raw, coverage), source: "acp", scope, revision: 0, connection },
			ctx: telemetry.context,
			wallMs: Date.now(),
			mono: performance.now(),
		});
		usageRecorded = true;
	};
	const mediator = new AcpToolMediator({
		safety: input.safety,
		cwd: input.cwd,
		toolGovernance: input.agent.toolGovernance ?? "pancode-policy",
		...(input.readOnly === true ? { readOnly: true } : {}),
		...(input.allowedTools !== undefined ? { allowedTools: input.allowedTools } : {}),
		onPermissionResolved: (event) =>
			emit({
				type: "pancode_permission_resolved",
				payload: event,
			} as PancodeWorkerEvent),
	});

	// Questions parked on the operator; each is released (answered cancelled) when the run stops or ends.
	const parkedQuestions = new Set<AbortController>();
	const releaseParkedQuestions = (): void => {
		for (const parked of parkedQuestions) parked.abort();
	};
	const answerPeerQuestion = (
		shims: AntigravityShims,
		question: AntigravityQuestion,
	): Promise<AcpRequestPermissionResponse> =>
		answerAcpPeerQuestion({
			shims,
			question,
			askPeerQuestion: input.askPeerQuestion,
			isActive: () => !finished && !aborted,
			parkedQuestions,
			emit,
		});

	const unregisters = [
		transport.onNotification("session/update", (params) => {
			// A session/load replays the session's history before it answers; that history is not this run's work.
			if (replaying) {
				replayedUpdates += 1;
				return;
			}
			sessionUpdates += 1;
			const update = isRecord(params) && isRecord(params.update) ? params.update : null;
			if (input.readOnly === true && modeFailure === null) {
				modeFailure = agy?.modeDrift(update) ?? null;
				// Killed at once, not cancelled: a cancel leaves agy time to run a write it no longer asks about.
				if (modeFailure !== null) void beginForceTermination();
			}
			peerState = peerStateAfter(update, peerState);
			for (const event of mapper.mapUpdate(params)) emit(event);
			wakeOnUpdate();
		}),
		transport.onRequest("session/request_permission", (params) => {
			const question = agy?.question(params) ?? null;
			if (agy !== null && question !== null) return answerPeerQuestion(agy, question);
			// agy's own tool shapes reach the mediator as the command or script they run.
			const request = agy?.toolRequest(params) ?? params;
			if (!telemetry) return mediator.handle(request);
			const toolCall = isRecord(params) && isRecord(params.toolCall) ? params.toolCall : undefined;
			return withTelemetryContext(
				{
					...telemetry.context,
					...(typeof toolCall?.toolCallId === "string" ? { toolCallId: toolCall.toolCallId } : {}),
				},
				() => mediator.handle(request),
			);
		}),
		transport.onStderr((chunk) => {
			if (process.env.PANCODE_INTERACTIVE !== "1") {
				process.stderr.write(chunk);
			}
		}),
	];

	// Wakes the turn's wait on pending steer prompts once the run is aborted or killed.
	let wakeOnAbort = (): void => {};
	const abortWake = new Promise<"aborted">((resolve) => {
		wakeOnAbort = () => resolve("aborted");
	});
	const abort = (): void => {
		if (finished) return;
		aborted = true;
		wakeOnAbort();
		releaseParkedQuestions();
		if (sessionId) {
			try {
				transport.notify("session/cancel", { sessionId });
			} catch {
				// best effort
			}
		}
		if (cancelTimer === null && forceTermination === null) {
			cancelTimer = setTimeout(() => {
				cancelTimer = null;
				void beginForceTermination();
			}, cancelGraceMs(input.cancelGraceMs));
		}
	};
	if (input.signal) {
		if (input.signal.aborted) abort();
		else {
			input.signal.addEventListener("abort", abort, { once: true });
			unregisterAbortSignal = () => input.signal?.removeEventListener("abort", abort);
		}
	}

	const stopExpiryWatch = watchCredentialExpiry(input.credentialExpiresAt, () => {
		authFailure =
			"PanCode's Claude subscription access token expired. Start a new delegation to refresh it; this run was stopped without replaying its work.";
		void beginForceTermination();
	});
	const promptTimeoutMs = turnTimeoutMs === 0 ? undefined : turnTimeoutMs;
	// Steer prompts sent into the running turn, and every prompt response of the turn in the order it settled.
	const steerPrompts: Array<Promise<AcpPromptResponse>> = [];
	const settledTurn: AcpPromptResponse[] = [];
	// True from the turn's first session/prompt until its response lands; a steer after that would open a new turn.
	let promptInFlight = false;
	const steer = (text: string): boolean => {
		const body = text.trim();
		if (finished || aborted || forceTermination !== null || transport.closed || !promptInFlight) return false;
		if (sessionId === null || body.length === 0 || agy?.steersByPrompt() !== true) return false;
		let sent: Promise<AcpPromptResponse>;
		try {
			sent = transport.request<AcpPromptResponse>(
				"session/prompt",
				{ sessionId, prompt: [{ type: "text", text: body }] },
				promptTimeoutMs,
			);
		} catch {
			return false;
		}
		// A write that failed or found stdin closed closes the transport and rejects the request: nothing reached the peer.
		if (transport.closed) {
			sent.catch(() => {});
			return false;
		}
		const tracked = sent.then((response) => {
			settledTurn.push(response);
			return response;
		});
		steerPrompts.push(tracked);
		// The peer answering the steer prompt with a real stop (not cancelled, not a null result) is its acceptance; the
		// sequence counts the steers sent into this run, as dispatch numbers its provenance. Registered before the turn
		// awaits it, so the ack precedes the settle, and the rejection handler keeps an early rejection from going unhandled.
		const sequence = steerPrompts.length;
		tracked.then(
			(response) => {
				const stop = isRecord(response) ? response.stopReason : undefined;
				if (aborted || typeof stop !== "string" || stop.length === 0 || stop === "cancelled") return;
				emit({ type: "pancode_steer_received", payload: { chars: body.length, sequence } });
			},
			() => {},
		);
		return true;
	};
	const promise = (async (): Promise<AcpDelegationResult> => {
		let selectedModelId: string | null = null;
		const requireActive = () => {
			if (aborted) throw new Error("the delegation was cancelled before its prompt");
		};
		/** Work in progress: a tool call still pending or in progress, or a v2 peer reporting running or background work. */
		const backgroundLive = (): boolean => mapper.openToolCalls() > 0 || peerState.busy;
		try {
			emit({ type: "agent_start" } as AgentEvent);
			requireActive();
			initialized = await transport.request<AcpInitializeResponse>(
				"initialize",
				{
					protocolVersion: 1,
					// PanCode serves no client-side method (fs/*, terminal/*) to a peer,
					// so it advertises no client capability; an omitted capability
					// means unsupported. agy needs the refusals spelled out.
					// A PanCode peer sends each usage quantity's fact only to a client that asks; the run's usage reads those facts.
					clientCapabilities: agy?.clientCapabilities ?? FULL_USAGE_CAPABILITIES,
					clientInfo: {
						name: "pancode",
						title: "PanCode",
						version: readPancodeVersion(),
					},
				},
				connectTimeoutMs,
			);
			requireActive();
			if (initialized.protocolVersion !== undefined && initialized.protocolVersion !== 1) {
				throw new Error(`ACP protocol version ${initialized.protocolVersion} is not supported`);
			}
			await admitAgy(agy, initialized, transport, connectTimeoutMs);
			requireActive();
			const sessionNew = agy?.sessionNew(input.cwd, input.systemPrompt) ?? {
				params: { cwd: input.cwd, mcpServers: [] },
				systemPromptSent: false,
			};
			const session =
				input.reopen === undefined
					? await transport.request<unknown>("session/new", sessionNew.params, connectTimeoutMs)
					: await reopenAcpSession(transport, initialized, input.reopen.sessionId, input.cwd, connectTimeoutMs, {
							onMethodChosen: (nextOpened, nextSessionId) => {
								opened = nextOpened;
								sessionId = nextSessionId;
							},
							setReplaying: (value) => {
								replaying = value;
							},
						});
			sessionId = input.reopen?.sessionId ?? sessionIdFrom(session);
			requireActive();
			if (!sessionId) throw new Error("ACP session/new response did not include sessionId");
			const modeReset = agy?.defaultMode(sessionId, session) ?? null;
			if (modeReset !== null) {
				const reset = await transport.request<unknown>(modeReset.method, modeReset.params, connectTimeoutMs);
				requireActive();
				if (modeReset.method === "session/set_config_option") agy?.confirmMode(reset);
			}
			selectedModelId = await configurePeerModelAndThinking(
				transport,
				sessionId,
				session,
				input,
				connectTimeoutMs,
				requireActive,
			);
			requireActive();
			agy?.sidebandBaseline(sessionId);
			promptInFlight = true;
			const turnPrompt = transport.request<AcpPromptResponse>(
				"session/prompt",
				{
					sessionId,
					prompt: [
						{
							type: "text",
							// A reopened session already holds the system prompt its first turn carried.
							text: flattenPrompt(input, opened !== "new" || sessionNew.systemPromptSent),
						},
					],
				},
				promptTimeoutMs,
			);
			// Registered before the await below, so steers are refused as soon as the turn's answer lands.
			turnPrompt.then(
				(response) => {
					promptInFlight = false;
					settledTurn.push(response);
				},
				() => {
					promptInFlight = false;
				},
			);
			let promptResponse = await turnPrompt;
			await awaitAcpSteerPrompts(steerPrompts, () => aborted, abortWake, emit);
			if (agy !== null && steerPrompts.length > 0) promptResponse = agy.settleTurn(settledTurn);
			// Background work can outlive the prompt (Phase 3.3): while the peer still reports work in progress, its updates
			// belong to this run, so the session stays open until the peer reports idle, under the safety cap.
			const postSettle =
				!aborted && promptResponse?.stopReason === "end_turn" && backgroundLive()
					? await holdAcpPostSettle({
							capMs: input.postSettleCapMs ?? POST_SETTLE_CAP_MS,
							monotonicNow,
							getSessionUpdates: () => sessionUpdates,
							isAbortedOrClosed: () => aborted || transport.closed,
							isIdleOrNoBackground: () => peerState.idle || !backgroundLive(),
							clearPeerIdle: () => {
								peerState = { ...peerState, idle: false };
							},
							setWakeOnUpdate: (fn) => {
								wakeOnUpdate = fn;
							},
							abortWake,
						})
					: undefined;
			// agy ends some failed turns as if they succeeded and records why only in its own store.
			const sideband = aborted ? {} : (agy?.sideband(sessionId) ?? {});
			// ACP v1 has no usage field on PromptResponse. PanCode servers report it in
			// _meta; other agents (Copilot/Codex/OpenCode) report nothing here, so usage
			// is best-effort. Fall back to the top-level usage fields a peer may report.
			const metaUsage = isRecord(promptResponse?._meta)
				? (promptResponse._meta as Record<string, unknown>)[ACP_USAGE_META_KEY]
				: undefined;
			if (Value.Check(AcpUsageMetaSchema, metaUsage)) {
				// This adapter creates one fresh peer session and submits one prompt. PanCode's session block covers that
				// peer's helpers and workers, so it is the delegation's scope when present (#434).
				recordUsage(metaUsage, metaUsage.session ? "peer-session" : "run", "complete", selectedModelId);
			} else {
				recordUsage(promptResponse?.usage ?? promptResponse?.tokenUsage, "run", "complete", selectedModelId);
			}
			const peerFailure = modeFailure ?? authFailure ?? mapper.reportedFailure();
			const store = agyStoreFailure(agy, sideband, peerFailure === null ? promptResponse?.stopReason : undefined);
			const reportedFailure =
				peerFailure ??
				store.message ??
				(typeof promptResponse?.stopReason === "string" && promptResponse.stopReason.length > 0
					? null
					: "ACP prompt response missing stopReason");
			// An abort that lands after the turn answered (a steer still pending, say) is the run's outcome: report it
			// as cancelled, as the peer would, rather than an end_turn with a failing exit code.
			if (aborted && reportedFailure === null) promptResponse = { ...promptResponse, stopReason: "cancelled" };
			for (const event of mapper.finalEvents(promptResponse ?? null, reportedFailure, selectedModelId)) emit(event);
			const stopReason =
				reportedFailure !== null
					? "error"
					: typeof promptResponse?.stopReason === "string"
						? promptResponse.stopReason
						: "error";
			const toolSnapshot = mediator.snapshot();
			return {
				messages: [],
				exitCode: aborted || reportedFailure !== null || stopReason === "cancelled" ? 1 : stopReason === "end_turn" ? 0 : 1,
				stopReason,
				...(reportedFailure !== null || (stopReason !== "end_turn" && stopReason !== "cancelled")
					? { failureMessage: reportedFailure ?? `ACP stopReason=${stopReason}` }
					: {}),
				...(authFailure !== null && reportedFailure === authFailure ? { failureCode: "acp_auth_required" as const } : {}),
				...(store.failureCode !== undefined ? { failureCode: store.failureCode } : {}),
				...(store.usageLimit !== undefined ? { usageLimit: store.usageLimit } : {}),
				delegation: {
					acpSessionId: sessionId,
					opened,
					...(replayedUpdates > 0 ? { replayedUpdates } : {}),
					...(postSettle !== undefined ? { postSettle } : {}),
					...(sideband.nonResumable !== undefined ? { nonResumable: sideband.nonResumable } : {}),
					...(selectedModelId !== null ? { selectedModelId } : {}),
					initialize: initialized,
					toolCallsRequested: toolSnapshot.toolCallsRequested,
					toolCallsApproved: toolSnapshot.toolCallsApproved,
					toolCallsDenied: toolSnapshot.toolCallsDenied,
				},
			};
		} catch (caught) {
			// agy answers "Authentication required" to any request once its sign-in ends, a turn's prompt included.
			const err = agy?.authFailure(caught) ?? caught;
			promptInFlight = false;
			// A pick made during the termination grace belongs to a dead run: answer parked questions cancelled first.
			releaseParkedQuestions();
			const termination = await beginForceTermination();
			const baseMessage = `ACP delegation failed: ${modeFailure ?? authFailure ?? errorMessage(err)}`;
			const message = termination.exited
				? baseMessage
				: `${baseMessage}; ACP ${termination.scope} exit was not observed within the force-termination bound`;
			for (const event of errorEvents(message)) emit(event);
			// A mode refusal is PanCode's own stop, not a transport fault of the connection.
			const failureCode = aborted || modeFailure !== null ? undefined : delegationFailureCode(err, authFailure !== null);
			const toolSnapshot = mediator.snapshot();
			return {
				messages: [],
				exitCode: 1,
				stopReason: aborted ? "cancelled" : "error",
				...(err instanceof AcpTimeoutError ? { timedOut: true } : {}),
				...(err instanceof AcpAuthRequiredError ? { authRequired: { loginCommand: err.loginCommand } } : {}),
				failureMessage: message,
				...(failureCode !== undefined ? { failureCode } : {}),
				delegation: {
					acpSessionId: sessionId,
					opened,
					...(replayedUpdates > 0 ? { replayedUpdates } : {}),
					...(selectedModelId !== null ? { selectedModelId } : {}),
					initialize: initialized,
					toolCallsRequested: toolSnapshot.toolCallsRequested,
					toolCallsApproved: toolSnapshot.toolCallsApproved,
					toolCallsDenied: toolSnapshot.toolCallsDenied,
				},
			};
		} finally {
			releaseParkedQuestions();
			stopExpiryWatch();
			unregisterAbortSignal();
			for (const unregister of unregisters) unregister();
			clearCancelTimer();
			await closeAcpTransport({
				transport,
				initialized,
				sessionId,
				aborted,
				forceTermination,
				beginForceTermination,
				cancelGraceMs: input.cancelGraceMs,
			});
			// The child is gone (or past the kill bound), so its unpacked runtime can go.
			await antigravity?.cleanup();
			if (!usageRecorded) recordUsage(undefined, "run", "unknown", selectedModelId);
			forwarder?.close();
			queue.close();
			finished = true;
		}
	})();

	const kill = (): void => {
		if (finished) return;
		aborted = true;
		wakeOnAbort();
		releaseParkedQuestions();
		clearCancelTimer();
		void beginForceTermination();
	};

	return {
		pid: transport.pid,
		events: queue,
		promise,
		abort,
		kill,
		...(agy !== null ? { steer } : {}),
		capabilities: () => acpCapabilitiesForSteering(agy !== null),
		heartbeatAt,
		toolCallLog: () => mediator.snapshot().toolCallLog,
	};
}
