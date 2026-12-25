// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isAbsolute, relative, resolve } from "node:path";
import { type CatalogRow, parseCatalogRow } from "../../core/catalog-row.js";
import { THINKING_LEVELS } from "../../core/defaults.js";
import { MODEL_TIERS } from "../../core/model-tier.js";
import type { ProtectedModelRef, ResidencyRole } from "../../core/residency-protection.js";
import { assertValidResponseSchema, runtimeSpeaksResponseSchemaDialect } from "../../core/response-schema.js";
import {
	BOOLEAN_CAPABILITY_KEYS,
	RUNTIME_API_FAMILIES,
	RUNTIME_AUTHS,
	RUNTIME_KINDS,
} from "../../core/runtime-vocabulary.js";
import type { ModelRouteBinding } from "../../core/sandbox/egress/model-route-client.js";
import { originKey, parseEgressAllowEntry, upstreamProxyProblem } from "../../core/sandbox/egress/policy.js";
import { homeReadRootProblem } from "../../core/sandbox/home-read-roots.js";
import {
	HOME_READ_TOOLCHAINS,
	RESOURCE_LIMIT_KEYS,
	RESOURCE_LIMIT_MAX,
	WORKER_SANDBOX_SPEC_VERSION,
	type WorkerSandboxSpec,
} from "../../core/sandbox/types.js";
import type { SharedStoreGrant } from "../../core/store-shared-grant.js";
import type { WorkerTelemetryContext } from "../../core/telemetry/context.js";
import { isWorkerTelemetryContext } from "../../core/telemetry/context.js";
import { MIDDLEWARE_HOOKS, PROTECTED_ARTIFACT_SOURCES } from "../../core/telemetry/session-vocabulary.js";
import { isMcpToolName, mcpToolName, type ToolName } from "../../core/tool-names.js";
import { snapshotTurnConstraints, type TurnConstraints } from "../../core/turn-constraints.js";
import { isRecord } from "../../core/type-guards.js";
import { RUN_ROLES, type RunRole } from "../../core/views/run-roles.js";
import type { ResultContract } from "../../domains/agents/result-contract-types.js";
import type { AgentProduct } from "../../domains/agents/spec.js";
import type { WorkerContextSeed } from "../../domains/context/worker/contract.js";
import type { WorkerEnvelope } from "../../domains/dispatch/envelope.js";
import type { RunLimits } from "../../domains/dispatch/run-limits.js";
import type { MiddlewareEffectKind, MiddlewareSnapshot } from "../../domains/middleware/index.js";
import type {
	CapabilityFlags,
	ConnectionDescriptor,
	RuntimeApiFamily,
	RuntimeAuth,
	RuntimeConnectionSnapshot,
	RuntimeDescriptor,
	RuntimeKind,
	ThinkingLevel,
} from "../../domains/providers/index.js";
import type { FlowRestrictionSet, WorkerFlowPolicyInput } from "../../domains/safety/information-flow.js";
import type { ProtectedArtifact } from "../../domains/safety/protected-artifacts.js";
import type { WorkerPermit } from "../../domains/safety/worker-permit.js";
import type { ToolProfileName } from "../../tools/profiles.js";
import { parseWorkerContextSeed } from "./context-seed.js";
import { DELIVERY_ID_RE, DELIVERY_TOKEN_RE, validateEd25519PublicKeyBase64 } from "./delivery-codec.js";
import {
	normalizeWorkRelativePath,
	validateWorkReturnPolicy,
	type WorkReturnPolicy,
	workRootRuleCovers,
} from "./delivery-work.js";
import {
	INTERNAL_HELPER_RESULT_KINDS,
	WORKER_EXTENSION_HOOKS_MAX,
	type WorkerExtensionHook,
	type WorkerLedgerView,
	workerEnvelopeDigest,
	workerPermitDigest,
} from "./protocol.js";

export const DETACH_RUN_ID_RE = /^[a-zA-Z0-9_-]{4,64}$/u;
export const DETACH_TOKEN_RE = DELIVERY_TOKEN_RE;
/** Positive safe integer > 1, guarding remote process/group signalling against `kill -TERM -1`. */
export function validWorkerProcessId(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 1 ? value : null;
}

/**
 * Current attested, budget-bearing dispatch document emitted and read by this release (version 13).
 * Carries the immutable worker permit, sealed capability envelope (`envelope`), sealed run limits (`limits`),
 * flow source rules, live main-agent grant bindings (`escalation.grant`), optional session extension tool
 * hooks (`extensionHooks`), and v1 encrypted SSH delivery/work-return policy (`detach`). Any other version
 * is refused before model use.
 */
export const WORKER_SPEC_VERSION = 13;

/**
 * A worker's refusal of a spec version it does not read, matched on the
 * lowercased diagnostic. The dispatching session and the host run different
 * builds, so another host may serve the same spec.
 */
export const WORKER_SPEC_VERSION_SKEW = /workerspec version \S+ is not one this worker reads\b/;
const WORKER_RUNTIME_DESCRIPTOR_VERSION = 2;
export const WORKER_PROTECTED_ARTIFACT_STATE_VERSION = 1;

/**
 * Exit code a native worker uses to report that the run ended because a tool
 * call required interactive permission under fleet.permissions.mode="fail", or
 * because the deny posture refused WORKER_REFUSAL_LIMIT execute calls in one run.
 * The orchestrator's outcome resolver maps it to failed/permission_required.
 */
export const WORKER_EXIT_PERMISSION_REQUIRED = 3;

/**
 * Execute refusals a non-interactive worker absorbs before its run ends. The
 * model reads each refusal as a tool result and may take another route; a
 * model that keeps proposing commands nobody can approve is stuck, and the
 * limit turns that loop into a typed permission_required outcome. Sealed per
 * run as `limits.refusals` (fleet M8).
 */
export const WORKER_REFUSAL_LIMIT = 3;

/** Leads every refusal-limit reason, so dispatch can tell the cap from an ordinary refusal. */
export const WORKER_REFUSAL_LIMIT_PREFIX = "permission refusal limit reached:";

/**
 * Stderr prefix a native worker writes, followed by the status code, when its
 * run ends on a provider error after an HTTP error answer. The dispatch retry
 * policy reads it to stop resending a request the server rejected.
 */
export const WORKER_PROVIDER_HTTP_STATUS_MARKER = "[worker] provider answered http ";

interface SerializedWorkerRuntimeDescriptor {
	version: typeof WORKER_RUNTIME_DESCRIPTOR_VERSION;
	id: string;
	kind: RuntimeKind;
	apiFamily: RuntimeApiFamily;
	auth: RuntimeAuth;
	/** Alternate ids that resolve to this runtime; absent when it has none. */
	aliases?: ReadonlyArray<string>;
}

/** Immutable, admission-time snapshot of the parent session's hard blocks. */
export interface WorkerProtectedArtifactState {
	version: typeof WORKER_PROTECTED_ARTIFACT_STATE_VERSION;
	artifacts: ReadonlyArray<ProtectedArtifact>;
}

/** Advisory tool-call budget: estimates guide the worker, and only `ceiling` stops it. */
export interface WorkerBudget {
	mode: "advisory";
	/** Estimated tool calls; a planning baseline, never a stop. */
	toolCalls: number;
	/** Whether a reporting worker that reaches its ceiling may still write a tool-free final report. */
	synthesis: boolean;
	/** The per-run tool-call cap from settings; the run's tool ceiling when `ceiling` is absent. */
	hardCap: number;
	/**
	 * The recipe's maximum, enforced as a hard tool-call ceiling. Without it a
	 * worker that kept rewriting finished files ran 110 calls over 16 minutes (D7).
	 */
	ceiling?: number;
}

interface WorkerSpecFields {
	telemetryContext?: WorkerTelemetryContext;
	turnConstraints?: TurnConstraints;
	/**
	 * sha256 of the immutable settings snapshot this dispatch was admitted
	 * under. The worker echoes it in its announcement so the orchestrator can
	 * refuse a peer running against a different configuration before any model
	 * call happens.
	 */
	settingsFingerprint: string;
	systemPrompt: string;
	contextSeed?: WorkerContextSeed;
	dynamicPromptMessages?: ReadonlyArray<WorkerPromptMessage>;
	promptSignature?: string;
	toolSignature?: string;
	dynamicHash?: string;
	agentId: string;
	task: string;
	connection: ConnectionDescriptor;
	runtime: SerializedWorkerRuntimeDescriptor;
	/** The id the worker resolves its runtime by. */
	runtimeId: string;
	wireModelId: string;
	modelCapabilities?: Partial<CapabilityFlags>;
	/**
	 * The connection's own price and limits for `wireModelId` (OpenRouter `/models/user`), which main priced
	 * this route at. The worker prices its calls and builds its model from this row, not its own model cache.
	 */
	catalogRow?: CatalogRow;
	sessionId?: string;
	apiKey?: string;
	/** Only local PanCode workers may re-resolve this credential profile. */
	authProfile?: string;
	credentialExpiresAt?: number;
	/**
	 * `safety.workerIsolation: process` (D14): the worker's model calls to `origin` go through the host route, which
	 * holds the credential. Exclusive with `apiKey`, `authProfile`, `credentialExpiresAt` and `connection.auth.headers`.
	 */
	modelRoute?: ModelRouteBinding;
	/**
	 * With `modelRoute`, the bubblewrap the host probed, which the worker adopts for its children: inside the
	 * worker's user namespace a root-owned bwrap reads as owned by nobody and fails the trust check.
	 */
	isolatedSandbox?: { executable: string };
	thinkingLevel?: ThinkingLevel;
	/** JSON Schema enforced on the llama.cpp chat-completions request. */
	responseSchema?: Record<string, unknown>;
	/** Stable sampling for generated context, explicitly requested by the host. */
	sampling?: "deterministic";
	/** Epoch ms when the worker stops exploring and takes its terminal round. */
	synthesisAt?: number;
	/** Which of its head's cache lanes this run takes, so no two live workers share one provider session id (FL-17). */
	cacheLane?: number;
	/**
	 * Terminal contract from the admitted agent recipe. The worker validates its
	 * own final result against it and spends bounded repair rounds, so the
	 * orchestrator's sealed validation is a confirmation rather than the model's
	 * first and only notice that its result was the wrong shape.
	 */
	resultContract?: ResultContract;
	/** Host-selected internal JSON handoff mode; never a caller-supplied authority grant. */
	helperResult?: true;
	/**
	 * What this run delivers. It widens the reserve window's delivery-tool set,
	 * so it is validated here like every other closed field on the wire rather
	 * than trusted as free text.
	 */
	product?: AgentProduct;
	/** The run's role, resolved once at dispatch; it picks the context share of the run's handback round (M3). */
	role?: RunRole;
	/**
	 * The agent ledger this run coordinates on, present only when the dispatch
	 * unit has more than one concurrent peer: the collective and task the host
	 * assigned this attempt, its seat, and the view the orchestrator pages to it.
	 * Every page names this view; the worker drops one that does not.
	 */
	ledger?: { id: string; collective: string; member: string; task: string; view: WorkerLedgerView };
	/** Orchestrator-resolved effective runtime/capability decision for receipts and debugging. */
	runtimeResolution?: RuntimeConnectionSnapshot;
	/**
	 * The run's capability envelope, sealed over `permit` (fleet M7). Its tools are the admitted surface, its write
	 * mode the one definition of read-only, its roots the write boundaries the safety seam enforces (exact files lack
	 * a trailing slash, subtrees keep one), and `write.commandsBounded` whether the run's commands are bound to them.
	 */
	envelope: WorkerEnvelope;
	/** What stops the run, in the units that bind (DESIGN 4.5, fleet M8); `tools.ceiling` agrees with the budget. */
	limits: RunLimits;
	middlewareSnapshot?: MiddlewareSnapshot;
	/** The dispatching session's extension tool hooks; each matching call waits for the orchestrator to run it. */
	extensionHooks?: ReadonlyArray<WorkerExtensionHook>;
	/** Parent-session protections frozen before placement and worker launch. */
	protectedArtifactState?: WorkerProtectedArtifactState;
	/** Information-flow restrictions the inherited context carries; judged on every worker model request. */
	flowRestrictions?: FlowRestrictionSet;
	flowPolicy?: WorkerFlowPolicyInput;
	/**
	 * Wire model ids the operator's configuration references, each tagged with
	 * the role it serves (chat, memory, worker, connection default). The worker
	 * seeds its residency layer with these so it never evicts another profile's
	 * model, or the memory plane, from a shared local server.
	 */
	protectedModels?: ReadonlyArray<ProtectedModelRef>;
	trustProjectCompatRoots?: boolean;
	/** Effective commit-attribution setting inherited from the dispatching session. */
	gitCommitAttribution?: boolean;
	/** `integrations.git.commitAuthor`; a worker is autonomous, so `auto` makes PanCode the author of its commits. */
	gitCommitAuthor?: "auto" | "human";
	/** `integrations.providerPackages` from the parent's admitted settings snapshot, so the worker does not re-read settings.yaml. */
	providerPackages?: ReadonlyArray<string>;
	/**
	 * The dispatching session's dev-root owner token, so this worker counts as the
	 * owner of the dev extension folders that session registered. Secret: read once
	 * by the worker entry, and never put in an environment, a prompt or a file.
	 */
	devRootOwner?: string;
	/**
	 * Dispatch-time tool profile that narrowed the envelope's tools. Carried so
	 * black-box external CLI runtimes that cannot mediate per-tool calls can
	 * refuse a narrowing profile. Undefined or "full-agent" imposes no
	 * narrowing.
	 */
	toolProfile?: ToolProfileName;
	/**
	 * The host's immutable permit for this attempt: hard ceiling and standing
	 * allowance. The envelope wraps it and must agree with it.
	 */
	permit: WorkerPermit;
	/**
	 * The task worktree the host created and owns for this run. The worker
	 * re-attests it on every typed or bash Git mutation; only there does the
	 * permit's `git: worktree` allowance admit add and commit (Phase C). An
	 * older worker that ignores it only asks more.
	 */
	taskWorktree?: WorkerTaskWorktree;
	/**
	 * Escalation bounds, honored only when the envelope routes asks to a decision. A parked
	 * call that receives no operator decision within timeoutMs applies fallback.
	 * Defaults: 120000 ms, "deny".
	 */
	escalation?: WorkerEscalationConfig;
	/** Start a subprocess harness without its repository instruction files (see WorkerRunInput). */
	skipRepositoryInstructions?: boolean;
	/** Store tags this run may put into and the dispatch run its records name (M-31). */
	storeGrant?: { tags: ReadonlyArray<string>; dispatchRunId?: string; shared?: SharedStoreGrant };
	/**
	 * OS sandbox policy for this worker's own child processes. Absent means
	 * unsandboxed (`safety.sandbox: off`, or a runtime whose tools PanCode does not
	 * execute). The worker applies it through the shared exec seams.
	 */
	sandbox?: WorkerSandboxSpec;
	/**
	 * Remote-worker encrypted delivery spool identity and optional Part 2 work-return policy, set by
	 * the SSH transport so a remote worker survives a dropped SSH link after admission and returns
	 * authenticated results and work under a signed home receipt (#41).
	 */
	detach?: {
		runId: string;
		deliveryId: string;
		token: string;
		receiptPublicKey: string;
		workReturn?: WorkReturnPolicy;
	};
	/**
	 * Audience-matched path-scoped rules and handbook units kept out of the initial
	 * worker prompt, delivered once on matching `read`/`edit`/`write` calls.
	 */
	scopedRules?: ReadonlyArray<WorkerScopedRule>;
}

export const WORKER_SCOPED_RULES_MAX_ITEMS = 64;
export const WORKER_SCOPED_RULES_MAX_GLOBS = 64;
export const WORKER_SCOPED_RULE_MAX_GLOB_CHARS = 256;
export const WORKER_SCOPED_RULE_MAX_BODY_CHARS = 2000;
export const WORKER_SCOPED_RULES_MAX_TOTAL_BODY_CHARS = 16_000;
export const WORKER_SCOPED_RULE_MAX_POINTER_CHARS = 512;

export interface WorkerScopedRule {
	id: string;
	sourcePath: string;
	pathBase?: string;
	paths: ReadonlyArray<string>;
	body: string;
	/** Precomputed pointer line, e.g. for a handbook unit naming its handbook file and section. */
	pointer?: string;
}

/** The host's task worktree identity, the same facts its ownership claim records. */
interface WorkerTaskWorktree {
	root: string;
	runId: string;
	path: string;
	parent?: string;
	branch: string;
	base: string;
	ownerToken: string;
}

/** Current wire shape. Every document carries its concrete admitted budget and its sealed run limits. */
export type WorkerSpec = WorkerSpecFields & {
	specVersion: typeof WORKER_SPEC_VERSION;
	budget: WorkerBudget;
};

export interface WorkerPromptMessage {
	id: string;
	body: string;
	contentHash: string;
}

/** Bounds for the escalate posture; see WorkerSpec.escalation. */
export interface WorkerEscalationConfig {
	/** Wall-clock budget before the parked call applies the fallback. */
	timeoutMs: number;
	/** Posture applied when the operator does not decide within timeoutMs. */
	fallback: "deny" | "fail";
	/**
	 * Set only by a dispatching process that runs timeoutMs itself and answers
	 * with a timeout decision on stdin, which is what lets a person hold the
	 * window. The worker's own timer then waits this long instead, as a backstop
	 * for a parent that stopped answering. Absent means no parent owns the window,
	 * and the worker applies the fallback at timeoutMs on its own.
	 */
	backstopMs?: number;
	/**
	 * "none" when the dispatching process has no operator who can answer a
	 * worker escalation (headless run, ACP, the fleet CLI). The worker then
	 * applies the fallback at once with a reason saying so, instead of parking
	 * the call for the full timeout (F9).
	 */
	responder?: "none";
	/**
	 * "none" when no operator can answer, but the main agent can grant
	 * ordinary asks (a headless run at --autonomy yolo). Operator-authority
	 * asks then apply the fallback at once; main-authority asks still park.
	 */
	operatorResponder?: "none";
	/**
	 * Present when the permit routes asks to the main agent with main
	 * authority (Phase D). Every decision for such an ask must carry this
	 * attempt token and number plus the parked call's argument digest; a
	 * decision that does not is a denial.
	 */
	grant?: WorkerGrantBinding;
}

/** The per-attempt binding a live grant decision must name. */
export interface WorkerGrantBinding {
	/** Host-minted secret for this attempt; never shown to a model. */
	attemptToken: string;
	attempt: number;
}

/** Default escalation bounds when onPermission="escalate" but no override is given. */
export const DEFAULT_ESCALATION_TIMEOUT_MS = 120_000;
export const DEFAULT_ESCALATION_FALLBACK: "deny" | "fail" = "deny";

const TOOL_PROFILE_NAMES = [
	"minimal-local",
	"science-local",
	"full-agent",
	"council-read-only",
] as const satisfies ReadonlyArray<ToolProfileName>;
const WORKER_PRODUCTS = ["orientation"] as const satisfies ReadonlyArray<AgentProduct>;
const CONNECTION_LIFECYCLES = ["user-managed", "pancode-managed"] as const;
const RESIDENCY_ROLES = [
	"chat",
	"memory",
	"worker",
	"connection-default",
] as const satisfies ReadonlyArray<ResidencyRole>;
// notify_operator is deliberately absent: a worker has no operator surface, and
// createMiddlewareSnapshot strips rules that declare it before a spec is built.
const MIDDLEWARE_EFFECT_KINDS = [
	"inject_reminder",
	"annotate_tool_result",
	"block_tool",
	"protect_path",
	"request_continuation",
	"require_tool",
	"lock_tools",
] as const satisfies ReadonlyArray<MiddlewareEffectKind>;
const RUNTIME_RESOLUTION_SEVERITIES = ["info", "warning", "error"] as const;
// This worker wire validator stays dependency-light; runtime value imports
// from domains are forbidden by the worker build boundary.
const THINKING_MECHANISMS = ["effort-levels", "budget-tokens", "on-off", "always-on", "none"] as const;
const THINKING_BUDGET_ENFORCEMENTS = ["enforced", "informational", "none"] as const;
const THINKING_NOTICE_KINDS = ["applied", "ignored-on-off", "always-on", "unsupported"] as const;

export function serializeWorkerRuntimeDescriptor(runtime: RuntimeDescriptor): SerializedWorkerRuntimeDescriptor {
	return {
		version: WORKER_RUNTIME_DESCRIPTOR_VERSION,
		id: runtime.id,
		kind: runtime.kind,
		apiFamily: runtime.apiFamily,
		auth: runtime.auth,
		// Carried so the connection check can recognize a configured runtime id that
		// resolves to this runtime through an alias. Without them the contract has
		// no way to tell an alias spelling from a genuinely wrong runtime.
		...(runtime.aliases !== undefined && runtime.aliases.length > 0 ? { aliases: [...runtime.aliases] } : {}),
	};
}

/** A routed spec names its route and carries nothing the route exists to keep on the host. */
function validateModelRoute(spec: Record<string, unknown>): void {
	const route = readRecord(spec.modelRoute, "WorkerSpec.modelRoute");
	for (const key of ["origin", "route", "surrogate"] as const) readString(route[key], `WorkerSpec.modelRoute.${key}`);
	const origin = new URL(route.origin as string);
	const local = new URL(route.route as string);
	if (origin.origin !== route.origin) throw new Error("WorkerSpec.modelRoute.origin must be a bare origin");
	if (local.protocol !== "http:" || local.hostname !== "127.0.0.1")
		throw new Error("WorkerSpec.modelRoute.route must be an http://127.0.0.1 address");
	for (const key of ["apiKey", "authProfile", "credentialExpiresAt"] as const)
		if (spec[key] !== undefined) throw new Error(`WorkerSpec.modelRoute excludes WorkerSpec.${key}`);
	const auth = (spec.connection as { auth?: { headers?: unknown } } | undefined)?.auth;
	if (auth?.headers !== undefined) throw new Error("WorkerSpec.modelRoute excludes WorkerSpec.connection.auth.headers");
}

function readRecord(value: unknown, source: string): Record<string, unknown> {
	if (!isRecord(value)) {
		throw new Error(`${source} must be an object`);
	}
	return value;
}

function readWorkerPromptMessages(value: unknown, source: string): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) throw new Error(`${source} must be an array`);
	for (let index = 0; index < value.length; index++) {
		const entry = readRecord(value[index], `${source}[${index}]`);
		readString(entry.id, `${source}[${index}].id`);
		readString(entry.body, `${source}[${index}].body`);
		readString(entry.contentHash, `${source}[${index}].contentHash`);
	}
}

function readString(value: unknown, source: string, options?: { allowEmpty?: boolean }): string {
	if (typeof value !== "string") throw new Error(`${source} must be a string`);
	if (!options?.allowEmpty && value.length === 0) throw new Error(`${source} must be a non-empty string`);
	return value;
}

function readOptionalString(record: Record<string, unknown>, key: string, source: string): void {
	if (record[key] !== undefined) readString(record[key], `${source}.${key}`);
}

function readOptionalBoolean(record: Record<string, unknown>, key: string, source: string): void {
	const value = record[key];
	if (value !== undefined && typeof value !== "boolean") throw new Error(`${source}.${key} must be a boolean`);
}

function readOptionalNumber(record: Record<string, unknown>, key: string, source: string): void {
	const value = record[key];
	if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
		throw new Error(`${source}.${key} must be a finite number`);
	}
}

function readEnum<T extends string>(value: unknown, source: string, allowed: ReadonlyArray<T>): T {
	if (typeof value !== "string" || !allowed.includes(value as T)) {
		throw new Error(`${source} must be one of: ${allowed.join(", ")}`);
	}
	return value as T;
}

function readOptionalEnum<T extends string>(
	record: Record<string, unknown>,
	key: string,
	source: string,
	allowed: ReadonlyArray<T>,
): void {
	if (record[key] !== undefined) readEnum(record[key], `${source}.${key}`, allowed);
}

function readStringArray(value: unknown, source: string): string[] {
	if (!Array.isArray(value)) throw new Error(`${source} must be an array`);
	return value.map((item, index) => readString(item, `${source}[${index}]`));
}

function readOptionalStringArray(record: Record<string, unknown>, key: string, source: string): void {
	if (record[key] !== undefined) readStringArray(record[key], `${source}.${key}`);
}

/** Configured residency protections: each wire model id tagged with the configured role that references it. */
function validateProtectedModels(value: unknown): void {
	if (value === undefined) return;
	if (!Array.isArray(value)) throw new Error("WorkerSpec.protectedModels must be an array");
	value.forEach((item, index) => {
		const source = `WorkerSpec.protectedModels[${index}]`;
		const ref = readRecord(item, source);
		readString(ref.modelId, `${source}.modelId`);
		readEnum(ref.role, `${source}.role`, RESIDENCY_ROLES);
	});
}

/**
 * The configured connection names a runtime by whatever id the operator wrote, which
 * may be an alias a runtime plugin declares for its canonical id. Comparing the
 * two spellings literally would reject every dispatch to such a connection. An alias
 * is the same runtime, so it passes.
 */
function validateWireConnection(value: unknown, runtimeId: string, runtimeAliases: ReadonlyArray<string>): void {
	const connection = readRecord(value, "WorkerSpec.connection");
	readString(connection.id, "WorkerSpec.connection.id");
	const connectionRuntime = readString(connection.runtime, "WorkerSpec.connection.runtime");
	if (connectionRuntime !== runtimeId && !runtimeAliases.includes(connectionRuntime)) {
		throw new Error(
			`WorkerSpec connection runtime mismatch: connection.runtime=${connectionRuntime} runtimeId=${runtimeId}. Set the connection's runtime to '${runtimeId}' in settings.yaml.`,
		);
	}
	readOptionalString(connection, "url", "WorkerSpec.connection");
	readOptionalString(connection, "defaultModel", "WorkerSpec.connection");
	readOptionalStringArray(connection, "wireModels", "WorkerSpec.connection");
	readOptionalBoolean(connection, "modelRouter", "WorkerSpec.connection");
	readOptionalBoolean(connection, "trustedUnmediated", "WorkerSpec.connection");
	readOptionalEnum(connection, "lifecycle", "WorkerSpec.connection", CONNECTION_LIFECYCLES);
	if (connection.auth !== undefined) validateWireConnectionAuth(connection.auth);
	if (connection.pricing !== undefined) validateWireConnectionPricing(connection.pricing);
	if (connection.cache !== undefined) {
		const cache = readRecord(connection.cache, "WorkerSpec.connection.cache");
		readOptionalEnum(cache, "retention", "WorkerSpec.connection.cache", ["none", "short", "long"] as const);
		if (cache.deployment !== undefined) {
			const binding = readRecord(cache.deployment, "WorkerSpec.connection.cache.deployment");
			readString(binding.backend, "WorkerSpec.connection.cache.deployment.backend");
			readOptionalEnum(binding, "backend", "WorkerSpec.connection.cache.deployment", [
				"llamacpp",
				"vllm",
				"lmstudio",
			] as const);
			for (const key of ["controlUrl", "model", "build"]) {
				if (key === "build" && binding.backend === "lmstudio" && binding[key] === undefined) continue;
				readString(binding[key], `WorkerSpec.connection.cache.deployment.${key}`);
			}
			readOptionalString(binding, "routerDeploymentId", "WorkerSpec.connection.cache.deployment");
			const url = new URL(readString(binding.controlUrl, "WorkerSpec.connection.cache.deployment.controlUrl"));
			if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
				throw new Error(
					"WorkerSpec.connection.cache.deployment.controlUrl must be HTTP(S) without credentials, query, or fragment",
				);
		}
		if (cache.warm !== undefined) {
			const warm = readRecord(cache.warm, "WorkerSpec.connection.cache.warm");
			readOptionalBoolean(warm, "startup", "WorkerSpec.connection.cache.warm");
			for (const key of ["maxInputTokens", "maxDurationMs", "cooldownMs"]) {
				if (
					warm[key] !== undefined &&
					(typeof warm[key] !== "number" || !Number.isSafeInteger(warm[key]) || (warm[key] as number) < 1)
				)
					throw new Error(`WorkerSpec.connection.cache.warm.${key} must be a positive safe integer`);
			}
		}
	}
	if (connection.capabilities !== undefined)
		validateCapabilityPatch(connection.capabilities, "WorkerSpec.connection.capabilities");
}

function validateWireConnectionAuth(value: unknown): void {
	const auth = readRecord(value, "WorkerSpec.connection.auth");
	readOptionalString(auth, "apiKeyEnvVar", "WorkerSpec.connection.auth");
	readOptionalString(auth, "apiKeyRef", "WorkerSpec.connection.auth");
	readOptionalString(auth, "oauthProfile", "WorkerSpec.connection.auth");
	if (auth.headers === undefined) return;
	const headers = readRecord(auth.headers, "WorkerSpec.connection.auth.headers");
	for (const [key, value] of Object.entries(headers)) {
		readString(value, `WorkerSpec.connection.auth.headers.${key}`);
	}
}

function validateWireConnectionPricing(value: unknown): void {
	if (value === "free") return;
	const pricing = readRecord(value, "WorkerSpec.connection.pricing");
	const input = pricing.input;
	const output = pricing.output;
	if (typeof input !== "number" || !Number.isFinite(input) || input < 0) {
		throw new Error("WorkerSpec.connection.pricing.input must be a non-negative finite number");
	}
	if (typeof output !== "number" || !Number.isFinite(output) || output < 0) {
		throw new Error("WorkerSpec.connection.pricing.output must be a non-negative finite number");
	}
	readOptionalNumber(pricing, "cacheRead", "WorkerSpec.connection.pricing");
	readOptionalNumber(pricing, "cacheWrite", "WorkerSpec.connection.pricing");
}

function validateCapabilityPatch(value: unknown, source: string): void {
	const caps = readRecord(value, source);
	for (const key of BOOLEAN_CAPABILITY_KEYS) {
		readOptionalBoolean(caps, key, source);
	}
	for (const key of ["contextWindow", "maxTokens"] as const) {
		readOptionalNumber(caps, key, source);
	}
	if (caps.thinkingControlRuntime !== undefined) {
		readEnum(caps.thinkingControlRuntime, `${source}.thinkingControlRuntime`, ["lmstudio", "llamacpp"]);
	}
	if (caps.reasoningLevels !== undefined) {
		if (!Array.isArray(caps.reasoningLevels)) throw new Error(`${source}.reasoningLevels must be an array`);
		for (const level of caps.reasoningLevels) readEnum(level, `${source}.reasoningLevels[]`, THINKING_LEVELS);
	}
	for (const key of ["toolCallFormat", "thinkingFormat", "structuredOutputs"] as const) {
		readOptionalString(caps, key, source);
	}
}

const ENVELOPE_SKILL_DISCOVERY = ["off", "bound-only", "ranked"] as const;
const ENVELOPE_SHELLS = ["none", "sandboxed", "host"] as const;
const ENVELOPE_CHECKS = ["none", "declared", "any"] as const;
const ENVELOPE_ASKS = ["deny", "fail", "main", "operator", "judge"] as const;
const ENVELOPE_SANDBOX_BACKENDS = ["bwrap", "seatbelt", "none"] as const;
const SHA256_HEX = /^[0-9a-f]{64}$/;

/** The non-stall posture the envelope's approval block runs as: a decision route parks, deny and fail do not. */
export function envelopePermissionMode(
	approval: Pick<WorkerEnvelope["approval"], "asks">,
): "deny" | "fail" | "escalate" {
	return approval.asks === "deny" || approval.asks === "fail" ? approval.asks : "escalate";
}

/** The permit allowance view the envelope's approval block names: route, who decides, and the operator's yolo. */
export function envelopeAllowance(approval: WorkerEnvelope["approval"]): {
	asks: "deny" | "fail" | "main";
	approvalAuthority: "main" | "operator";
	executeAutonomy?: "yolo";
} {
	const asks = approval.asks === "deny" || approval.asks === "fail" ? approval.asks : "main";
	return {
		asks,
		approvalAuthority: approval.asks === "main" || approval.asks === "judge" ? "main" : "operator",
		...(approval.autonomy === "yolo" ? { executeAutonomy: "yolo" as const } : {}),
	};
}

function readNonEmptyStrings(value: unknown, source: string): string[] {
	const entries = readStringArray(value, source);
	for (const entry of entries) {
		if (entry.trim().length === 0) throw new Error(`${source} entries must be non-empty strings`);
	}
	return entries;
}
const ENVELOPE_WRITE_MODES = ["none", "roots", "worktree", "workspace"] as const;
const ENVELOPE_WITHHELD_REASONS = [
	"role",
	"tool-profile",
	"denied",
	"runtime",
	"no-network",
	"no-shell",
	"write-roots-unconfined",
	"judge-unseated",
	"main-route-unavailable",
] as const;

function positiveNumber(value: unknown, source: string): number {
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0)
		throw new Error(`${source} must be a positive finite number`);
	return value;
}

function shareOf(value: unknown, source: string): number {
	const share = positiveNumber(value, source);
	if (share > 1) throw new Error(`${source} must be at most 1`);
	return share;
}

/** Strict shape of the sealed run limits, and their agreement with the budget's tool ceiling (fleet M8). */
function validateRunLimits(value: unknown, budget: WorkerBudget): void {
	const limits = readRecord(value, "WorkerSpec.limits");
	exactKeys(
		limits,
		["version", "context", "time", "tools", "retries", "refusals", "depth", "resources"],
		"WorkerSpec.limits",
	);
	if (limits.version !== 1) throw new Error("WorkerSpec.limits.version must be 1");
	if (limits.depth !== 1) throw new Error("WorkerSpec.limits.depth must be 1: workers never dispatch");
	const context = readRecord(limits.context, "WorkerSpec.limits.context");
	exactKeys(context, ["workShare", "noteShare"], "WorkerSpec.limits.context");
	shareOf(context.workShare, "WorkerSpec.limits.context.workShare");
	shareOf(context.noteShare, "WorkerSpec.limits.context.noteShare");
	const time = readRecord(limits.time, "WorkerSpec.limits.time");
	exactKeys(time, ["wallMs", "deadlineAt", "handbackAt", "responseMs"], "WorkerSpec.limits.time");
	positiveNumber(time.wallMs, "WorkerSpec.limits.time.wallMs");
	const deadlineAt = positiveNumber(time.deadlineAt, "WorkerSpec.limits.time.deadlineAt");
	const handbackAt = positiveNumber(time.handbackAt, "WorkerSpec.limits.time.handbackAt");
	if (handbackAt > deadlineAt) throw new Error("WorkerSpec.limits.time.handbackAt must not be after deadlineAt");
	positiveNumber(time.responseMs, "WorkerSpec.limits.time.responseMs");
	const tools = readRecord(limits.tools, "WorkerSpec.limits.tools");
	exactKeys(tools, ["ceiling"], "WorkerSpec.limits.tools");
	if (tools.ceiling !== (budget.ceiling ?? budget.hardCap))
		throw new Error("WorkerSpec.limits.tools.ceiling must equal the budget's ceiling");
	const retries = readRecord(limits.retries, "WorkerSpec.limits.retries");
	exactKeys(retries, ["max"], "WorkerSpec.limits.retries");
	if (!Number.isSafeInteger(retries.max) || (retries.max as number) < 0)
		throw new Error("WorkerSpec.limits.retries.max must be a non-negative integer");
	if (!Number.isSafeInteger(limits.refusals) || (limits.refusals as number) < 1)
		throw new Error("WorkerSpec.limits.refusals must be a positive integer");
	if (limits.resources !== undefined) validateResourceLimits(limits.resources);
}

/** Present only with a ceiling set: each a positive integer within its bound (D13). */
function validateResourceLimits(value: unknown): void {
	const resources = readRecord(value, "WorkerSpec.limits.resources");
	exactKeys(resources, RESOURCE_LIMIT_KEYS, "WorkerSpec.limits.resources");
	const set = RESOURCE_LIMIT_KEYS.filter((key) => resources[key] !== undefined);
	if (set.length === 0) throw new Error("WorkerSpec.limits.resources must set at least one ceiling");
	for (const key of set) {
		const limit = resources[key];
		if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > RESOURCE_LIMIT_MAX[key])
			throw new Error(`WorkerSpec.limits.resources.${key} must be an integer from 1 to ${RESOURCE_LIMIT_MAX[key]}`);
	}
}

/** Strict shape and seal of the envelope; its agreement with the permit is checked with the permit. */
function validateWorkerEnvelope(value: unknown): void {
	const envelope = readRecord(value, "WorkerSpec.envelope");
	exactKeys(
		envelope,
		[
			"version",
			"role",
			"tools",
			"skills",
			"read",
			"write",
			"exec",
			"network",
			"approval",
			"sandbox",
			"withheld",
			"staticHead",
			"permitDigest",
			"digest",
		],
		"WorkerSpec.envelope",
	);
	if (envelope.version !== 1) throw new Error("WorkerSpec.envelope.version must be 1");
	readEnum(envelope.role, "WorkerSpec.envelope.role", RUN_ROLES);
	const tools = readRecord(envelope.tools, "WorkerSpec.envelope.tools");
	exactKeys(tools, ["direct", "gateway"], "WorkerSpec.envelope.tools");
	for (const key of ["direct", "gateway"] as const) {
		for (const name of readStringArray(tools[key], `WorkerSpec.envelope.tools.${key}`)) {
			if (name.trim().length === 0) throw new Error(`WorkerSpec.envelope.tools.${key} entries must be non-empty strings`);
		}
	}
	const write = readRecord(envelope.write, "WorkerSpec.envelope.write");
	exactKeys(write, ["mode", "roots", "commandsBounded"], "WorkerSpec.envelope.write");
	const mode = readEnum(write.mode, "WorkerSpec.envelope.write.mode", ENVELOPE_WRITE_MODES);
	const roots = readStringArray(write.roots, "WorkerSpec.envelope.write.roots");
	for (const root of roots) {
		if (root.trim().length === 0) throw new Error("WorkerSpec.envelope.write.roots entries must be non-empty strings");
	}
	if (mode === "none" && roots.length > 0)
		throw new Error("WorkerSpec.envelope.write.roots must be empty for mode none");
	if (mode === "roots" && roots.length === 0)
		throw new Error("WorkerSpec.envelope.write.roots must be non-empty for mode roots");
	if (typeof write.commandsBounded !== "boolean")
		throw new Error("WorkerSpec.envelope.write.commandsBounded must be a boolean");
	const skills = readRecord(envelope.skills, "WorkerSpec.envelope.skills");
	exactKeys(skills, ["bound", "paths", "discovery"], "WorkerSpec.envelope.skills");
	const bound = readNonEmptyStrings(skills.bound, "WorkerSpec.envelope.skills.bound");
	const skillPaths = readNonEmptyStrings(skills.paths, "WorkerSpec.envelope.skills.paths");
	const discovery = readEnum(skills.discovery, "WorkerSpec.envelope.skills.discovery", ENVELOPE_SKILL_DISCOVERY);
	if ((discovery === "bound-only") !== bound.length > 0)
		throw new Error("WorkerSpec.envelope.skills binds skills exactly when discovery is bound-only");
	if (discovery === "off" && skillPaths.length > 0)
		throw new Error("WorkerSpec.envelope.skills.paths must be empty when discovery is off");
	const read = readRecord(envelope.read, "WorkerSpec.envelope.read");
	exactKeys(read, ["roots", "outside"], "WorkerSpec.envelope.read");
	readNonEmptyStrings(read.roots, "WorkerSpec.envelope.read.roots");
	readNonEmptyStrings(read.outside, "WorkerSpec.envelope.read.outside");
	const exec = readRecord(envelope.exec, "WorkerSpec.envelope.exec");
	exactKeys(exec, ["shell", "checks"], "WorkerSpec.envelope.exec");
	readEnum(exec.shell, "WorkerSpec.envelope.exec.shell", ENVELOPE_SHELLS);
	readEnum(exec.checks, "WorkerSpec.envelope.exec.checks", ENVELOPE_CHECKS);
	const network = readRecord(envelope.network, "WorkerSpec.envelope.network");
	exactKeys(network, ["shell", "tools", "mcp"], "WorkerSpec.envelope.network");
	if (typeof network.shell !== "boolean") throw new Error("WorkerSpec.envelope.network.shell must be a boolean");
	readNonEmptyStrings(network.tools, "WorkerSpec.envelope.network.tools");
	readNonEmptyStrings(network.mcp, "WorkerSpec.envelope.network.mcp");
	const approval = readRecord(envelope.approval, "WorkerSpec.envelope.approval");
	exactKeys(approval, ["autonomy", "asks"], "WorkerSpec.envelope.approval");
	readEnum(approval.autonomy, "WorkerSpec.envelope.approval.autonomy", ["default", "yolo"] as const);
	readEnum(approval.asks, "WorkerSpec.envelope.approval.asks", ENVELOPE_ASKS);
	const sandbox = readRecord(envelope.sandbox, "WorkerSpec.envelope.sandbox");
	exactKeys(sandbox, ["backend", "confinesWrites", "unconfined", "workerIsolation"], "WorkerSpec.envelope.sandbox");
	readEnum(sandbox.backend, "WorkerSpec.envelope.sandbox.backend", ENVELOPE_SANDBOX_BACKENDS);
	if (typeof sandbox.confinesWrites !== "boolean")
		throw new Error("WorkerSpec.envelope.sandbox.confinesWrites must be a boolean");
	if (sandbox.confinesWrites && sandbox.backend !== "bwrap")
		throw new Error("WorkerSpec.envelope.sandbox.confinesWrites needs the bwrap backend");
	if (sandbox.unconfined !== undefined && (sandbox.unconfined !== true || sandbox.backend !== "none"))
		throw new Error("WorkerSpec.envelope.sandbox.unconfined must be true and only with no backend");
	if (sandbox.workerIsolation !== undefined && (sandbox.workerIsolation !== "process" || sandbox.backend !== "bwrap"))
		throw new Error("WorkerSpec.envelope.sandbox.workerIsolation must be process and only with the bwrap backend");
	if (!SHA256_HEX.test(readString(envelope.staticHead, "WorkerSpec.envelope.staticHead")))
		throw new Error("WorkerSpec.envelope.staticHead must be a sha256 hex digest");
	if (!Array.isArray(envelope.withheld)) throw new Error("WorkerSpec.envelope.withheld must be an array");
	for (const [index, raw] of envelope.withheld.entries()) {
		const source = `WorkerSpec.envelope.withheld[${index}]`;
		const entry = readRecord(raw, source);
		exactKeys(entry, ["capability", "reason", "remedy"], source);
		readString(entry.capability, `${source}.capability`);
		readEnum(entry.reason, `${source}.reason`, ENVELOPE_WITHHELD_REASONS);
		readOptionalString(entry, "remedy", source);
	}
	const permitDigest = readString(envelope.permitDigest, "WorkerSpec.envelope.permitDigest");
	if (!SHA256_HEX.test(permitDigest)) throw new Error("WorkerSpec.envelope.permitDigest must be a sha256 hex digest");
	const { digest, ...body } = envelope;
	if (workerEnvelopeDigest(body) !== digest) throw new Error("WorkerSpec.envelope.digest does not match the envelope");
}

/** Structural check only; the worker may not value-import the safety domain's guard. */
function validateFlowRestrictions(value: unknown): void {
	const set = readRecord(value, "WorkerSpec.flowRestrictions");
	if (set.version !== 1) throw new Error("WorkerSpec.flowRestrictions.version must be 1");
	if (!Array.isArray(set.restrictions)) throw new Error("WorkerSpec.flowRestrictions.restrictions must be an array");
	for (const [index, entry] of set.restrictions.entries()) {
		const r = readRecord(entry, `WorkerSpec.flowRestrictions.restrictions[${index}]`);
		if (typeof r.ruleId !== "string" || typeof r.policyHash !== "string" || typeof r.sourceRef !== "string")
			throw new Error(`WorkerSpec.flowRestrictions.restrictions[${index}] must name ruleId, policyHash and sourceRef`);
		if (!Array.isArray(r.recipients) || r.recipients.some((ref) => typeof ref !== "string"))
			throw new Error(`WorkerSpec.flowRestrictions.restrictions[${index}].recipients must be an array of strings`);
	}
	if (set.advisory !== undefined && (!Array.isArray(set.advisory) || set.advisory.some((a) => typeof a !== "string")))
		throw new Error("WorkerSpec.flowRestrictions.advisory must be an array of strings");
}

function validateWorkerBudget(value: unknown): void {
	const budget = readRecord(value, "WorkerSpec.budget");
	const expected = ["ceiling", "mode", "hardCap", "synthesis", "toolCalls"];
	const actual = Object.keys(budget).sort();
	if (
		actual.some((key) => !expected.includes(key)) ||
		actual.some((key) => key === "ceiling" && budget[key] === undefined)
	) {
		throw new Error(`WorkerSpec.budget may contain only: ${expected.join(", ")}`);
	}
	if (budget.mode !== "advisory") throw new Error("WorkerSpec.budget.mode must be advisory");
	for (const required of ["hardCap", "synthesis", "toolCalls"] as const) {
		if (!Object.hasOwn(budget, required)) throw new Error(`WorkerSpec.budget.${required} is required`);
	}
	for (const key of ["toolCalls", "hardCap"] as const) {
		const value = budget[key];
		if (typeof value !== "number" || !Number.isSafeInteger(value)) {
			throw new Error(`WorkerSpec.budget.${key} must be a safe integer`);
		}
	}
	if ((budget.toolCalls as number) <= 0) throw new Error("WorkerSpec.budget.toolCalls must be greater than zero");
	if ((budget.hardCap as number) <= 0) throw new Error("WorkerSpec.budget.hardCap must be greater than zero");
	if (typeof budget.synthesis !== "boolean") throw new Error("WorkerSpec.budget.synthesis must be a boolean");
	if (budget.ceiling !== undefined) {
		if (
			typeof budget.ceiling !== "number" ||
			!Number.isSafeInteger(budget.ceiling) ||
			budget.ceiling < (budget.toolCalls as number)
		) {
			throw new Error("WorkerSpec.budget.ceiling must be a safe integer no smaller than toolCalls");
		}
	}
}

function validateRuntimeCapabilityDecision(value: unknown, source: string): void {
	const caps = readRecord(value, source);
	for (const key of ["chat", "tools", "reasoning", "vision", "streaming"] as const) {
		if (typeof caps[key] !== "boolean") throw new Error(`${source}.${key} must be a boolean`);
	}
	for (const key of ["contextWindow", "maxTokens"] as const) {
		const n = caps[key];
		if (typeof n !== "number" || !Number.isFinite(n) || n < 0)
			throw new Error(`${source}.${key} must be a non-negative finite number`);
	}
}

function validateRuntimeResolution(value: unknown): void {
	if (value === undefined) return;
	const resolution = readRecord(value, "WorkerSpec.runtimeResolution");
	readString(resolution.connectionId, "WorkerSpec.runtimeResolution.connectionId");
	readString(resolution.runtimeId, "WorkerSpec.runtimeResolution.runtimeId");
	readEnum(resolution.runtimeKind, "WorkerSpec.runtimeResolution.runtimeKind", RUNTIME_KINDS);
	readEnum(resolution.apiFamily, "WorkerSpec.runtimeResolution.apiFamily", RUNTIME_API_FAMILIES);
	readEnum(resolution.auth, "WorkerSpec.runtimeResolution.auth", RUNTIME_AUTHS);
	if (typeof resolution.authRequired !== "boolean") {
		throw new Error("WorkerSpec.runtimeResolution.authRequired must be a boolean");
	}
	readString(resolution.wireModelId, "WorkerSpec.runtimeResolution.wireModelId");
	readEnum(resolution.requestedThinkingLevel, "WorkerSpec.runtimeResolution.requestedThinkingLevel", THINKING_LEVELS);
	readEnum(resolution.effectiveThinkingLevel, "WorkerSpec.runtimeResolution.effectiveThinkingLevel", THINKING_LEVELS);
	validateRuntimeCapabilityDecision(resolution.capabilities, "WorkerSpec.runtimeResolution.capabilities");
	const thinking = readRecord(resolution.thinking, "WorkerSpec.runtimeResolution.thinking");
	readEnum(thinking.mechanism, "WorkerSpec.runtimeResolution.thinking.mechanism", THINKING_MECHANISMS);
	readString(thinking.display, "WorkerSpec.runtimeResolution.thinking.display", { allowEmpty: true });
	for (const level of readStringArray(
		thinking.supportedLevels,
		"WorkerSpec.runtimeResolution.thinking.supportedLevels",
	)) {
		readEnum(level, "WorkerSpec.runtimeResolution.thinking.supportedLevels[]", THINKING_LEVELS);
	}
	readEnum(
		thinking.budgetEnforcement,
		"WorkerSpec.runtimeResolution.thinking.budgetEnforcement",
		THINKING_BUDGET_ENFORCEMENTS,
	);
	readEnum(thinking.noticeKind, "WorkerSpec.runtimeResolution.thinking.noticeKind", THINKING_NOTICE_KINDS);
	readString(thinking.notice, "WorkerSpec.runtimeResolution.thinking.notice", { allowEmpty: true });
	readRecord(resolution.request, "WorkerSpec.runtimeResolution.request");
	readRecord(resolution.response, "WorkerSpec.runtimeResolution.response");
	if (resolution.modelTier !== undefined)
		readEnum(resolution.modelTier, "WorkerSpec.runtimeResolution.modelTier", MODEL_TIERS);
	if (resolution.promptCaching !== undefined && typeof resolution.promptCaching !== "boolean")
		throw new Error("WorkerSpec.runtimeResolution.promptCaching must be a boolean");
	if (!Array.isArray(resolution.diagnostics)) {
		throw new Error("WorkerSpec.runtimeResolution.diagnostics must be an array");
	}
	for (let index = 0; index < resolution.diagnostics.length; index += 1) {
		const diag = readRecord(resolution.diagnostics[index], `WorkerSpec.runtimeResolution.diagnostics[${index}]`);
		readEnum(diag.severity, `WorkerSpec.runtimeResolution.diagnostics[${index}].severity`, RUNTIME_RESOLUTION_SEVERITIES);
		readString(diag.code, `WorkerSpec.runtimeResolution.diagnostics[${index}].code`);
		readString(diag.message, `WorkerSpec.runtimeResolution.diagnostics[${index}].message`);
	}
}

function validateMiddlewareSnapshot(value: unknown): void {
	const snapshot = readRecord(value, "WorkerSpec.middlewareSnapshot");
	if (snapshot.version !== 1) throw new Error("WorkerSpec.middlewareSnapshot version must be 1");
	if (!Array.isArray(snapshot.rules)) throw new Error("WorkerSpec.middlewareSnapshot.rules must be an array");
	for (let index = 0; index < snapshot.rules.length; index += 1) {
		const source = `WorkerSpec.middlewareSnapshot.rules[${index}]`;
		const rule = readRecord(snapshot.rules[index], source);
		readString(rule.id, `${source}.id`);
		if (rule.source !== "builtin") throw new Error(`${source}.source must be builtin`);
		readString(rule.description, `${source}.description`);
		if (typeof rule.enabled !== "boolean") throw new Error(`${source}.enabled must be a boolean`);
		for (const hook of readStringArray(rule.hooks, `${source}.hooks`)) {
			readEnum(hook, `${source}.hooks[]`, MIDDLEWARE_HOOKS);
		}
		for (const kind of readStringArray(rule.effectKinds, `${source}.effectKinds`)) {
			readEnum(kind, `${source}.effectKinds[]`, MIDDLEWARE_EFFECT_KINDS);
		}
	}
}

function validateExtensionHooks(value: unknown): void {
	if (!Array.isArray(value) || value.length > WORKER_EXTENSION_HOOKS_MAX)
		throw new Error(`WorkerSpec.extensionHooks must be an array of at most ${WORKER_EXTENSION_HOOKS_MAX} hooks`);
	for (const [index, entry] of value.entries()) {
		const source = `WorkerSpec.extensionHooks[${index}]`;
		const hook = readRecord(entry, source);
		exactKeys(hook, ["id", "point", "tools", "timeoutMs", "onTimeout", "onError"], source);
		readString(hook.id, `${source}.id`);
		readEnum(hook.point, `${source}.point`, ["before_tool", "after_tool"] as const);
		if (hook.tools !== undefined) readStringArray(hook.tools, `${source}.tools`);
		if (typeof hook.timeoutMs !== "number" || !Number.isFinite(hook.timeoutMs) || hook.timeoutMs <= 0)
			throw new Error(`${source}.timeoutMs must be a positive finite number`);
		readEnum(hook.onTimeout, `${source}.onTimeout`, ["pass", "block"] as const);
		readEnum(hook.onError, `${source}.onError`, ["pass", "block"] as const);
	}
}

function validateProtectedArtifactState(value: unknown): void {
	const state = readRecord(value, "WorkerSpec.protectedArtifactState");
	if (state.version !== WORKER_PROTECTED_ARTIFACT_STATE_VERSION) {
		throw new Error(
			`WorkerSpec.protectedArtifactState version ${String(state.version)} is unsupported; expected ${WORKER_PROTECTED_ARTIFACT_STATE_VERSION}`,
		);
	}
	if (!Array.isArray(state.artifacts)) {
		throw new Error("WorkerSpec.protectedArtifactState.artifacts must be an array");
	}
	for (let index = 0; index < state.artifacts.length; index += 1) {
		const source = `WorkerSpec.protectedArtifactState.artifacts[${index}]`;
		const artifact = readRecord(state.artifacts[index], source);
		readString(artifact.path, `${source}.path`);
		readString(artifact.protectedAt, `${source}.protectedAt`);
		readString(artifact.reason, `${source}.reason`);
		readEnum(artifact.source, `${source}.source`, PROTECTED_ARTIFACT_SOURCES);
		readOptionalString(artifact, "validationCommand", source);
		readOptionalNumber(artifact, "validationExitCode", source);
	}
}

const PERMIT_CAPABILITY_CLASSES = [
	"read-only",
	"artifact-write",
	"workspace-edit",
	"verification",
	"orchestration",
	"internal",
] as const;

function exactKeys(record: Record<string, unknown>, keys: ReadonlyArray<string>, source: string): void {
	for (const key of Object.keys(record)) {
		if (!keys.includes(key)) throw new Error(`${source}.${key} is unknown`);
	}
}

/**
 * Strict shape of the permit plus its agreement with the routing and
 * restriction fields the worker enforces, so a document cannot carry one
 * authority in its permit and another in the fields that act on it.
 */
function validateWorkerPermit(spec: Record<string, unknown>): void {
	const permit = readRecord(spec.permit, "WorkerSpec.permit");
	exactKeys(permit, ["version", "ceiling", "allowance", "digest", "trustedUnmediated"], "WorkerSpec.permit");
	if (permit.trustedUnmediated !== undefined && permit.trustedUnmediated !== true) {
		throw new Error("WorkerSpec.permit.trustedUnmediated must be true when present");
	}
	if (permit.version !== 1) throw new Error("WorkerSpec.permit.version must be 1");
	const digest = readString(permit.digest, "WorkerSpec.permit.digest");
	if (!SHA256_HEX.test(digest)) throw new Error("WorkerSpec.permit.digest must be a sha256 hex digest");
	const ceiling = readRecord(permit.ceiling, "WorkerSpec.permit.ceiling");
	exactKeys(
		ceiling,
		["capabilityClass", "tools", "readOnly", "writeRoots", "enforcement", "mcp"],
		"WorkerSpec.permit.ceiling",
	);
	const enforcement = readRecord(ceiling.enforcement, "WorkerSpec.permit.ceiling.enforcement");
	exactKeys(
		enforcement,
		["perCallMediation", "toolNarrowing", "scopeEnforcement", "grantPauseResume", "cancellation"],
		"WorkerSpec.permit.ceiling.enforcement",
	);
	for (const key of ["perCallMediation", "scopeEnforcement", "grantPauseResume", "cancellation"]) {
		if (typeof enforcement[key] !== "boolean") {
			throw new Error(`WorkerSpec.permit.ceiling.enforcement.${key} must be a boolean`);
		}
	}
	readEnum(enforcement.toolNarrowing, "WorkerSpec.permit.ceiling.enforcement.toolNarrowing", ["exact", "none"] as const);
	readEnum(ceiling.capabilityClass, "WorkerSpec.permit.ceiling.capabilityClass", PERMIT_CAPABILITY_CLASSES);
	const ceilingTools = new Set(readStringArray(ceiling.tools, "WorkerSpec.permit.ceiling.tools"));
	assertMcpAttestationShape(ceiling.mcp, ceilingTools);
	if (typeof ceiling.readOnly !== "boolean") throw new Error("WorkerSpec.permit.ceiling.readOnly must be a boolean");
	const roots = readStringArray(ceiling.writeRoots, "WorkerSpec.permit.ceiling.writeRoots");
	const allowance = readRecord(permit.allowance, "WorkerSpec.permit.allowance");
	exactKeys(allowance, ["git", "asks", "approvalAuthority", "executeAutonomy"], "WorkerSpec.permit.allowance");
	if (allowance.executeAutonomy !== undefined) {
		readEnum(allowance.executeAutonomy, "WorkerSpec.permit.allowance.executeAutonomy", ["yolo"] as const);
		if (ceiling.readOnly) throw new Error("WorkerSpec read-only permit cannot carry execute autonomy");
	}
	readEnum(allowance.git, "WorkerSpec.permit.allowance.git", ["inspect", "worktree"] as const);
	const asks = readEnum(allowance.asks, "WorkerSpec.permit.allowance.asks", ["deny", "fail", "main"] as const);
	const authority = readEnum(allowance.approvalAuthority, "WorkerSpec.permit.allowance.approvalAuthority", [
		"main",
		"operator",
	] as const);
	const envelope = spec.envelope as WorkerEnvelope;
	// The envelope's approval block is the worker's one reading of the allowance; it must say what the permit says.
	const approval = envelopeAllowance(envelope.approval);
	if (
		approval.asks !== asks ||
		approval.approvalAuthority !== authority ||
		approval.executeAutonomy !== (allowance.executeAutonomy as "yolo" | undefined)
	) {
		throw new Error("WorkerSpec.envelope approval disagrees with the permit allowance");
	}
	// Escalate parks a call until a decision arrives. Dispatch admission refuses
	// it for a runtime that cannot park; a document built outside admission must
	// not run under it either, because that runtime would quietly deny instead.
	if (envelopePermissionMode(envelope.approval) === "escalate" && enforcement.grantPauseResume !== true) {
		throw new Error(
			"WorkerSpec.envelope routes asks to a decision, but permit.ceiling.enforcement.grantPauseResume is false, so the runtime cannot park a call",
		);
	}
	// A main-authority permit parks asks only for a decision bound to this attempt.
	const escalation = spec.escalation as { grant?: unknown } | undefined;
	if (asks === "main" && authority === "main" && escalation?.grant === undefined) {
		throw new Error("WorkerSpec.escalation.grant is required when the permit routes asks to the main agent");
	}
	// The envelope wraps this permit: the same write scope and no tool past its ceiling, or the document was edited
	// after admission.
	if (envelope.permitDigest !== digest) throw new Error("WorkerSpec.envelope wraps another permit");
	if ((envelope.write.mode === "none") !== ceiling.readOnly) {
		throw new Error("WorkerSpec.envelope write mode disagrees with the permit ceiling");
	}
	const envelopeRoots = envelope.write.roots;
	if (envelopeRoots.length !== roots.length || envelopeRoots.some((root, index) => root !== roots[index])) {
		throw new Error("WorkerSpec.envelope write roots disagree with the permit ceiling");
	}
	const outside = [...envelope.tools.direct, ...envelope.tools.gateway].filter((tool) => !ceilingTools.has(tool));
	if (outside.length > 0) {
		throw new Error(`WorkerSpec.envelope tools exceed the permit ceiling: ${outside.join(", ")}`);
	}
	// Network grants reach only servers the permit attested with one.
	const mcp = (ceiling.mcp as { tools?: ReadonlyArray<{ serverId: string; network?: true }> } | undefined)?.tools ?? [];
	const granted = envelope.network.mcp.filter(
		(server) => !mcp.some((entry) => entry.serverId === server && entry.network),
	);
	if (granted.length > 0) {
		throw new Error(`WorkerSpec.envelope grants network to MCP servers the permit did not: ${granted.join(", ")}`);
	}
	// Admission and the receipt name the permit by this digest. Recomputing it
	// here keeps a permit edited after sealing from running under authority no
	// receipt records.
	const sealed = workerPermitDigest({
		version: 1,
		ceiling,
		allowance,
		...(permit.trustedUnmediated === true ? { trustedUnmediated: true as const } : {}),
	});
	if (sealed !== digest) throw new Error("WorkerSpec.permit.digest does not match the permit");
}

/**
 * The ceiling's MCP attestation, when present, names exactly the MCP
 * capabilities among its tools, once each. The worker launches only what it
 * names, so a document that drops or adds one must not run.
 */
function assertMcpAttestationShape(value: unknown, ceilingTools: ReadonlySet<string>): void {
	const mcpTools = [...ceilingTools].filter((tool) => isMcpToolName(tool));
	if (value === undefined) {
		if (mcpTools.length > 0) {
			throw new Error(`WorkerSpec.permit.ceiling.mcp is required for MCP capabilities: ${mcpTools.join(", ")}`);
		}
		return;
	}
	const source = "WorkerSpec.permit.ceiling.mcp";
	const mcp = readRecord(value, source);
	exactKeys(mcp, ["projectRoot", "tools", "skills"], source);
	const root = readString(mcp.projectRoot, `${source}.projectRoot`);
	if (!isAbsolute(root) || root.includes("\0")) throw new Error(`${source}.projectRoot must be an absolute path`);
	if (mcp.skills !== undefined) assertMcpSkillAttestations(mcp.skills, `${source}.skills`);
	if (!Array.isArray(mcp.tools) || (mcp.tools.length === 0 && mcp.skills === undefined)) {
		throw new Error(`${source}.tools must be a non-empty array unless the permit attests MCP skills`);
	}
	const named = new Set<string>();
	const granted = new Map<string, boolean>();
	for (const [index, raw] of mcp.tools.entries()) {
		const entrySource = `${source}.tools[${index}]`;
		const entry = readRecord(raw, entrySource);
		exactKeys(entry, ["serverId", "digest", "surfaceDigest", "tool", "actionClass", "network"], entrySource);
		if (entry.network !== undefined && entry.network !== true) throw new Error(`${entrySource}.network must be true`);
		// The grant is per server; entries that disagree leave the worker unable to say which one holds.
		const serverId = readString(entry.serverId, `${entrySource}.serverId`);
		const network = entry.network === true;
		if ((granted.get(serverId) ?? network) !== network) {
			throw new Error(`${entrySource}.network disagrees with another entry for MCP server '${serverId}'`);
		}
		granted.set(serverId, network);
		const name = mcpToolName(
			readString(entry.serverId, `${entrySource}.serverId`),
			readString(entry.tool, `${entrySource}.tool`),
		);
		if (!SHA256_HEX.test(readString(entry.digest, `${entrySource}.digest`))) {
			throw new Error(`${entrySource}.digest must be a sha256 hex digest`);
		}
		if (!SHA256_HEX.test(readString(entry.surfaceDigest, `${entrySource}.surfaceDigest`))) {
			throw new Error(`${entrySource}.surfaceDigest must be a sha256 hex digest`);
		}
		readEnum(entry.actionClass, `${entrySource}.actionClass`, ["read", "execute", "destructive", "unknown"] as const);
		if (name === null || !ceilingTools.has(name) || named.has(name)) {
			throw new Error(`${entrySource} must name one distinct MCP capability of the ceiling`);
		}
		named.add(name);
	}
	const missing = mcpTools.filter((tool) => !named.has(tool));
	if (missing.length > 0) throw new Error(`${source} does not attest ${missing.join(", ")}`);
}

/** Each attested MCP skill version whole, once per name: the worker lists them exactly. */
function assertMcpSkillAttestations(value: unknown, source: string): void {
	if (!Array.isArray(value) || value.length === 0) throw new Error(`${source} must be a non-empty array`);
	const names = new Set<string>();
	for (const [index, raw] of value.entries()) {
		const entrySource = `${source}[${index}]`;
		const entry = readRecord(raw, entrySource);
		exactKeys(
			entry,
			[
				"serverId",
				"serverScope",
				"digest",
				"displayName",
				"observedAt",
				"uri",
				"name",
				"description",
				"skillPath",
				"frontmatter",
				"manifestDigest",
				"files",
				"bytes",
			],
			entrySource,
		);
		const serverId = readString(entry.serverId, `${entrySource}.serverId`);
		readEnum(entry.serverScope, `${entrySource}.serverScope`, ["user", "project", "plugin"] as const);
		if (!SHA256_HEX.test(readString(entry.digest, `${entrySource}.digest`))) {
			throw new Error(`${entrySource}.digest must be a sha256 hex digest`);
		}
		if (!/^sha256:[0-9a-f]{64}$/.test(readString(entry.manifestDigest, `${entrySource}.manifestDigest`))) {
			throw new Error(`${entrySource}.manifestDigest must be a sha256: digest`);
		}
		const displayName = readString(entry.displayName, `${entrySource}.displayName`);
		if (!displayName.startsWith(`${serverId}:`) || names.has(displayName)) {
			throw new Error(`${entrySource}.displayName must name one distinct skill of server '${serverId}'`);
		}
		names.add(displayName);
		for (const key of ["observedAt", "uri", "name", "skillPath"] as const)
			readString(entry[key], `${entrySource}.${key}`);
		readString(entry.description, `${entrySource}.description`, { allowEmpty: true });
		readRecord(entry.frontmatter, `${entrySource}.frontmatter`);
		for (const key of ["files", "bytes"] as const) {
			const count = entry[key];
			if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) {
				throw new Error(`${entrySource}.${key} must be a non-negative integer`);
			}
		}
	}
}

const WORKER_SANDBOX_KEYS = new Set([
	"version",
	"mode",
	"writableRoots",
	"readOnlyPaths",
	"gitWritablePaths",
	"refusedGitDirs",
	"readableRoots",
	"network",
	"passEnv",
	"secretEnv",
	"unixSockets",
	"maskSettings",
	"backendExpected",
	"probedBackend",
	"egress",
	"unconfined",
	"homeReads",
	"sharedVenv",
]);

function readAbsolutePaths(value: unknown, source: string): void {
	for (const [index, entry] of readStringArray(value, source).entries()) {
		if (!isAbsolute(entry) || entry.includes("\0")) {
			throw new Error(`${source}[${index}] must be an absolute path`);
		}
	}
}

/** Strict: an unknown key could be a policy an older worker would silently ignore. */
function validateWorkerSandbox(value: unknown): void {
	const sandbox = readRecord(value, "WorkerSpec.sandbox");
	for (const key of Object.keys(sandbox)) {
		if (!WORKER_SANDBOX_KEYS.has(key)) throw new Error(`WorkerSpec.sandbox.${key} is not a recognized field`);
	}
	if (sandbox.version !== WORKER_SANDBOX_SPEC_VERSION) {
		throw new Error(`WorkerSpec.sandbox.version must be ${WORKER_SANDBOX_SPEC_VERSION}`);
	}
	readEnum(sandbox.mode, "WorkerSpec.sandbox.mode", ["auto", "required"] as const);
	for (const key of ["writableRoots", "readOnlyPaths", "gitWritablePaths", "readableRoots"] as const) {
		readAbsolutePaths(sandbox[key], `WorkerSpec.sandbox.${key}`);
	}
	if (sandbox.refusedGitDirs !== undefined)
		readAbsolutePaths(sandbox.refusedGitDirs, "WorkerSpec.sandbox.refusedGitDirs");
	if (typeof sandbox.network !== "boolean") throw new Error("WorkerSpec.sandbox.network must be a boolean");
	for (const key of ["passEnv", "secretEnv"] as const) {
		if (sandbox[key] !== undefined) readStringArray(sandbox[key], `WorkerSpec.sandbox.${key}`);
	}
	if (sandbox.unixSockets !== undefined)
		readEnum(sandbox.unixSockets, "WorkerSpec.sandbox.unixSockets", ["owned", "allow"] as const);
	if (sandbox.maskSettings !== undefined && sandbox.maskSettings !== true)
		throw new Error("WorkerSpec.sandbox.maskSettings must be true when present");
	if (sandbox.backendExpected !== undefined && sandbox.backendExpected !== true)
		throw new Error("WorkerSpec.sandbox.backendExpected must be true when present");
	if (sandbox.probedBackend !== undefined)
		validateProbedBackend(sandbox.probedBackend, sandbox.backendExpected === true);
	if (sandbox.egress !== undefined) {
		if (sandbox.network !== true) throw new Error("WorkerSpec.sandbox.egress needs network true");
		validateWorkerEgress(sandbox.egress);
	}
	if (sandbox.unconfined !== undefined && (sandbox.unconfined !== true || sandbox.mode === "required"))
		throw new Error("WorkerSpec.sandbox.unconfined must be true when present and only under mode auto");
	if (sandbox.sharedVenv !== undefined && sandbox.sharedVenv !== true)
		throw new Error("WorkerSpec.sandbox.sharedVenv must be true when present");
	if (sandbox.homeReads !== undefined) validateWorkerHomeReads(sandbox.homeReads);
}

/** Roots are checked as spelled; the worker expands `~/` in its own host's home. */
function validateWorkerHomeReads(value: unknown): void {
	const source = "WorkerSpec.sandbox.homeReads";
	const homeReads = readRecord(value, source);
	exactKeys(homeReads, ["roots", "toolchains"], source);
	for (const [index, root] of readStringArray(homeReads.roots, `${source}.roots`).entries()) {
		const problem = homeReadRootProblem(root);
		if (problem !== null) throw new Error(`${source}.roots[${index}] ${problem}`);
	}
	for (const [index, name] of readStringArray(homeReads.toolchains, `${source}.toolchains`).entries())
		readEnum(name, `${source}.toolchains[${index}]`, HOME_READ_TOOLCHAINS);
}

/** A host probe's working backend: only beside `backendExpected`, at an absolute binary. */
function validateProbedBackend(value: unknown, backendExpected: boolean): void {
	const source = "WorkerSpec.sandbox.probedBackend";
	if (!backendExpected) throw new Error(`${source} needs backendExpected`);
	const probed = readRecord(value, source);
	exactKeys(probed, ["backend", "executable", "networkIsolation"], source);
	const backend = readEnum(probed.backend, `${source}.backend`, ["bwrap", "seatbelt"] as const);
	if (typeof probed.executable !== "string" || !isAbsolute(probed.executable) || probed.executable.includes("\0"))
		throw new Error(`${source}.executable must be an absolute path`);
	if (probed.networkIsolation !== undefined && (probed.networkIsolation !== true || backend !== "bwrap"))
		throw new Error(`${source}.networkIsolation must be true when present and only for bwrap`);
}

/** The proxied worker's grants: canonical host:port origins, and the operator's upstream proxy only from this host. */
function validateWorkerEgress(value: unknown): void {
	const source = "WorkerSpec.sandbox.egress";
	const egress = readRecord(value, source);
	exactKeys(egress, ["origins", "open", "upstreamProxy"], source);
	if (egress.open !== undefined && egress.open !== true) throw new Error(`${source}.open must be true when present`);
	for (const [index, entry] of readStringArray(egress.origins, `${source}.origins`).entries()) {
		const parsed = parseEgressAllowEntry(entry);
		if (typeof parsed === "string" || originKey(parsed) !== entry)
			throw new Error(`${source}.origins[${index}] must be an exact host:port origin`);
	}
	if (egress.upstreamProxy !== undefined) {
		const proxy = egress.upstreamProxy;
		if (typeof proxy !== "string" || upstreamProxyProblem(proxy) !== null)
			throw new Error(`${source}.upstreamProxy must be an http(s) proxy URL`);
	}
}

function validateWorkerFlowPolicy(value: unknown): void {
	const source = "WorkerSpec.flowPolicy";
	const input = readRecord(value, source);
	exactKeys(input, ["version", "policyHash", "trusted", "approvedRuleIds", "refusal", "rules"], source);
	if (input.approvedRuleIds !== undefined) readStringArray(input.approvedRuleIds, `${source}.approvedRuleIds`);
	if (input.version !== 1 || typeof input.trusted !== "boolean")
		throw new Error(`${source} has an invalid version or trust flag`);
	if (input.policyHash !== null) readString(input.policyHash, `${source}.policyHash`);
	if (input.refusal !== null) readString(input.refusal, `${source}.refusal`);
	if (!Array.isArray(input.rules)) throw new Error(`${source}.rules must be an array`);
	for (const [index, value] of input.rules.entries()) {
		const name = `${source}.rules[${index}]`;
		const rule = readRecord(value, name);
		exactKeys(rule, ["id", "policyHash", "paths", "tools", "recipients", "dangling"], name);
		readString(rule.id, `${name}.id`);
		readString(rule.policyHash, `${name}.policyHash`);
		for (const key of ["tools", "recipients", "dangling"]) readStringArray(rule[key], `${name}.${key}`);
		if (rule.paths !== null) {
			const paths = readRecord(rule.paths, `${name}.paths`);
			exactKeys(paths, ["root", "sources"], `${name}.paths`);
			readAbsolutePaths([paths.root], `${name}.paths.root`);
			readStringArray(paths.sources, `${name}.paths.sources`);
		}
	}
}

/** The capability names a spec's envelope admits, sorted: what the worker registers and attests. */
export function workerSpecToolNames(spec: Pick<WorkerSpec, "envelope">): ToolName[] {
	return [...spec.envelope.tools.direct, ...spec.envelope.tools.gateway].sort() as ToolName[];
}

/**
 * Whether anything the run starts can write or commit: PanCode's own loop without write roots, commands or MCP servers
 * cannot. An external runtime runs its own tools, so it always can.
 */
export function workerSpecCanWrite(spec: Pick<WorkerSpec, "envelope" | "permit" | "runtime">): boolean {
	const { exec, write } = spec.envelope;
	return (
		spec.runtime.kind !== "http" ||
		write.mode !== "none" ||
		exec.shell !== "none" ||
		exec.checks !== "none" ||
		spec.permit.ceiling.mcp !== undefined
	);
}

export function parseWorkerSpec(value: unknown): WorkerSpec {
	const spec = readRecord(value, "WorkerSpec");
	const version = spec.specVersion;
	if (typeof version !== "number" || version !== WORKER_SPEC_VERSION) {
		throw new Error(
			`WorkerSpec version ${String(version)} is not one this worker reads (it reads ${WORKER_SPEC_VERSION}). The dispatching session and this host run different PanCode builds; upgrade the older one, or dispatch to another host.`,
		);
	}
	if (spec.budget === undefined) {
		throw new Error(`WorkerSpec version ${version} requires budget`);
	}
	if (typeof spec.settingsFingerprint !== "string" || !SHA256_HEX.test(spec.settingsFingerprint)) {
		throw new Error(`WorkerSpec version ${version} requires settingsFingerprint as a sha256 hex digest`);
	}
	const runtime = readRecord(spec.runtime, "WorkerSpec.runtime");
	if (runtime.version !== WORKER_RUNTIME_DESCRIPTOR_VERSION) {
		throw new Error(
			`WorkerSpec.runtime version ${String(runtime.version)} is unsupported; expected ${WORKER_RUNTIME_DESCRIPTOR_VERSION}`,
		);
	}
	const runtimeId = readString(spec.runtimeId, "WorkerSpec.runtimeId");
	const runtimeRefId = readString(runtime.id, "WorkerSpec.runtime.id");
	if (runtimeId !== runtimeRefId) {
		throw new Error(`WorkerSpec runtime id mismatch: runtimeId=${runtimeId} runtime.id=${runtimeRefId}`);
	}
	const runtimeAliases =
		runtime.aliases === undefined ? [] : readStringArray(runtime.aliases, "WorkerSpec.runtime.aliases");
	const runtimeKind = readEnum(runtime.kind, "WorkerSpec.runtime.kind", RUNTIME_KINDS);
	const runtimeApiFamily = readEnum(runtime.apiFamily, "WorkerSpec.runtime.apiFamily", RUNTIME_API_FAMILIES);
	readEnum(runtime.auth, "WorkerSpec.runtime.auth", RUNTIME_AUTHS);
	readString(spec.systemPrompt, "WorkerSpec.systemPrompt", { allowEmpty: true });
	readWorkerPromptMessages(spec.dynamicPromptMessages, "WorkerSpec.dynamicPromptMessages");
	if (spec.contextSeed !== undefined) {
		parseWorkerContextSeed(spec.contextSeed);
		if (runtimeKind !== "http") throw new Error("worker context: native history seeds require an HTTP/Pi runtime");
	}
	readOptionalString(spec, "promptSignature", "WorkerSpec");
	readOptionalString(spec, "toolSignature", "WorkerSpec");
	readOptionalString(spec, "dynamicHash", "WorkerSpec");
	readString(spec.agentId, "WorkerSpec.agentId");
	readString(spec.task, "WorkerSpec.task");
	validateWireConnection(spec.connection, runtimeId, runtimeAliases);
	readString(spec.wireModelId, "WorkerSpec.wireModelId");
	readOptionalString(spec, "sessionId", "WorkerSpec");
	if (spec.telemetryContext !== undefined && !isWorkerTelemetryContext(spec.telemetryContext))
		throw new Error("WorkerSpec.telemetryContext requires a worker run identity and no call or attempt id");
	readOptionalString(spec, "apiKey", "WorkerSpec");
	readOptionalString(spec, "authProfile", "WorkerSpec");
	readOptionalNumber(spec, "credentialExpiresAt", "WorkerSpec");
	if (spec.modelRoute !== undefined) validateModelRoute(spec);
	if (spec.isolatedSandbox !== undefined) {
		const isolated = readRecord(spec.isolatedSandbox, "WorkerSpec.isolatedSandbox");
		exactKeys(isolated, ["executable"], "WorkerSpec.isolatedSandbox");
		if (typeof isolated.executable !== "string" || !isolated.executable.startsWith("/"))
			throw new Error("WorkerSpec.isolatedSandbox.executable must be an absolute path");
		if (spec.modelRoute === undefined || spec.sandbox === undefined)
			throw new Error("WorkerSpec.isolatedSandbox needs WorkerSpec.modelRoute and WorkerSpec.sandbox");
	}
	readOptionalEnum(spec, "thinkingLevel", "WorkerSpec", THINKING_LEVELS);
	// A misspelled sampling policy must not silently restore the server defaults that varied handbooks.
	readOptionalEnum(spec, "sampling", "WorkerSpec", ["deterministic"] as const);
	readOptionalNumber(spec, "synthesisAt", "WorkerSpec");
	if (spec.cacheLane !== undefined && (!Number.isSafeInteger(spec.cacheLane) || (spec.cacheLane as number) < 0))
		throw new Error("WorkerSpec.cacheLane must be a non-negative integer");
	if (spec.modelCapabilities !== undefined)
		validateCapabilityPatch(spec.modelCapabilities, "WorkerSpec.modelCapabilities");
	if (spec.catalogRow !== undefined && parseCatalogRow(spec.catalogRow) === null)
		throw new Error("WorkerSpec.catalogRow must carry non-negative rates and positive integer limits");
	if (spec.responseSchema !== undefined) {
		assertValidResponseSchema(spec.responseSchema, "WorkerSpec.responseSchema");
		if (!runtimeSpeaksResponseSchemaDialect({ id: runtimeId, kind: runtimeKind, apiFamily: runtimeApiFamily })) {
			throw new Error("WorkerSpec.responseSchema is supported only by the native llamacpp runtime");
		}
		const structuredOutputs =
			spec.modelCapabilities === undefined
				? undefined
				: readRecord(spec.modelCapabilities, "WorkerSpec.modelCapabilities").structuredOutputs;
		if (structuredOutputs !== "json-schema") {
			throw new Error("WorkerSpec.responseSchema requires resolved JSON-schema model capability");
		}
	}
	validateWorkerEnvelope(spec.envelope);
	// The admitted isolation and the route travel together; either alone was edited after admission.
	if ((spec.modelRoute !== undefined) !== ((spec.envelope as WorkerEnvelope).sandbox.workerIsolation === "process"))
		throw new Error("WorkerSpec.modelRoute disagrees with the envelope's sandbox.workerIsolation");
	if (spec.helperResult !== undefined) {
		if (spec.helperResult !== true) throw new Error("WorkerSpec.helperResult must be true when present");
		const contract = readRecord(spec.resultContract, "WorkerSpec.resultContract");
		if (!(INTERNAL_HELPER_RESULT_KINDS as readonly unknown[]).includes(contract.kind)) {
			throw new Error("WorkerSpec.helperResult requires a supported internal JSON result contract");
		}
	}
	validateWorkerBudget(spec.budget);
	validateRunLimits(spec.limits, spec.budget as WorkerBudget);
	validateProtectedModels(spec.protectedModels);
	validateRuntimeResolution(spec.runtimeResolution);
	if (spec.middlewareSnapshot !== undefined) validateMiddlewareSnapshot(spec.middlewareSnapshot);
	if (spec.extensionHooks !== undefined) validateExtensionHooks(spec.extensionHooks);
	if (spec.flowPolicy !== undefined) validateWorkerFlowPolicy(spec.flowPolicy);
	if (spec.protectedArtifactState !== undefined) validateProtectedArtifactState(spec.protectedArtifactState);
	if (spec.flowRestrictions !== undefined) validateFlowRestrictions(spec.flowRestrictions);
	if (spec.turnConstraints !== undefined) snapshotTurnConstraints(spec.turnConstraints as TurnConstraints);
	// Fields the envelope now carries; a document that still sends them was built for another shape.
	for (const key of [
		"noSkills",
		"skillPaths",
		"agentSkills",
		"onPermission",
		"allowedTools",
		"readOnly",
		"writeRoots",
	]) {
		if (spec[key] !== undefined)
			throw new Error(`WorkerSpec.${key} is not part of spec version ${WORKER_SPEC_VERSION}; the envelope carries it`);
	}
	if (spec.trustProjectCompatRoots !== undefined && typeof spec.trustProjectCompatRoots !== "boolean") {
		throw new Error("WorkerSpec.trustProjectCompatRoots must be a boolean");
	}
	if (spec.gitCommitAuthor !== undefined && spec.gitCommitAuthor !== "auto" && spec.gitCommitAuthor !== "human") {
		throw new Error("WorkerSpec.gitCommitAuthor must be auto or human");
	}
	if (spec.gitCommitAttribution !== undefined && typeof spec.gitCommitAttribution !== "boolean") {
		throw new Error("WorkerSpec.gitCommitAttribution must be a boolean");
	}
	if (spec.providerPackages !== undefined) {
		readStringArray(spec.providerPackages, "WorkerSpec.providerPackages");
	}
	if (spec.devRootOwner !== undefined && !/^[0-9a-f-]{36}$/.test(String(spec.devRootOwner))) {
		throw new Error("WorkerSpec.devRootOwner must be a UUID");
	}
	readOptionalEnum(spec, "toolProfile", "WorkerSpec", TOOL_PROFILE_NAMES);
	readOptionalEnum(spec, "product", "WorkerSpec", WORKER_PRODUCTS);
	readOptionalEnum(spec, "role", "WorkerSpec", RUN_ROLES);
	if (spec.escalation !== undefined) {
		const escalation = readRecord(spec.escalation, "WorkerSpec.escalation");
		const timeoutMs = escalation.timeoutMs;
		if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw new Error("WorkerSpec.escalation.timeoutMs must be a positive finite number");
		}
		if (escalation.fallback !== "deny" && escalation.fallback !== "fail") {
			throw new Error('WorkerSpec.escalation.fallback must be "deny" or "fail"');
		}
		const backstopMs = escalation.backstopMs;
		if (
			backstopMs !== undefined &&
			(typeof backstopMs !== "number" || !Number.isFinite(backstopMs) || backstopMs < timeoutMs)
		) {
			throw new Error("WorkerSpec.escalation.backstopMs must be a finite number no shorter than timeoutMs");
		}
		if (escalation.responder !== undefined && escalation.responder !== "none") {
			throw new Error('WorkerSpec.escalation.responder must be "none" when present');
		}
		if (escalation.operatorResponder !== undefined && escalation.operatorResponder !== "none") {
			throw new Error('WorkerSpec.escalation.operatorResponder must be "none" when present');
		}
		if (escalation.grant !== undefined) {
			const grant = readRecord(escalation.grant, "WorkerSpec.escalation.grant");
			exactKeys(grant, ["attemptToken", "attempt"], "WorkerSpec.escalation.grant");
			const token = readString(grant.attemptToken, "WorkerSpec.escalation.grant.attemptToken");
			if (!/^[0-9a-f]{32,128}$/.test(token)) {
				throw new Error("WorkerSpec.escalation.grant.attemptToken must be a hex token");
			}
			if (!Number.isSafeInteger(grant.attempt) || Number(grant.attempt) < 0) {
				throw new Error("WorkerSpec.escalation.grant.attempt must be a non-negative integer");
			}
		}
	}
	if (spec.skipRepositoryInstructions !== undefined && typeof spec.skipRepositoryInstructions !== "boolean") {
		throw new Error("WorkerSpec.skipRepositoryInstructions must be a boolean");
	}
	validateWorkerPermit(spec);
	if (spec.taskWorktree !== undefined) {
		const worktree = readRecord(spec.taskWorktree, "WorkerSpec.taskWorktree");
		exactKeys(worktree, ["root", "runId", "path", "parent", "branch", "base", "ownerToken"], "WorkerSpec.taskWorktree");
		for (const key of ["root", "runId", "path", "branch", "base", "ownerToken"] as const) {
			readString(worktree[key], `WorkerSpec.taskWorktree.${key}`);
		}
		if (worktree.parent !== undefined) readString(worktree.parent, "WorkerSpec.taskWorktree.parent");
	}
	if (spec.ledger !== undefined) {
		const ledger = readRecord(spec.ledger, "WorkerSpec.ledger");
		readString(ledger.id, "WorkerSpec.ledger.id");
		for (const [key, prefix] of [
			["collective", "c"],
			["member", "m"],
			["task", "t"],
		] as const) {
			const value = readString(ledger[key], `WorkerSpec.ledger.${key}`);
			if (!new RegExp(`^${prefix}[1-9][0-9]*$`).test(value)) {
				throw new Error(`WorkerSpec.ledger.${key} must look like ${prefix}1`);
			}
		}
		if (ledger.view !== "all") throw new Error('WorkerSpec.ledger.view must be "all"');
	}
	if (spec.storeGrant !== undefined) {
		const grant = readRecord(spec.storeGrant, "WorkerSpec.storeGrant");
		if (readStringArray(grant.tags, "WorkerSpec.storeGrant.tags").length === 0) {
			throw new Error("WorkerSpec.storeGrant.tags must be a non-empty array when present");
		}
		if (grant.dispatchRunId !== undefined) readString(grant.dispatchRunId, "WorkerSpec.storeGrant.dispatchRunId");
		if (grant.shared !== undefined) validateSharedStoreGrant(grant.shared);
	}
	if (spec.sandbox !== undefined) {
		validateWorkerSandbox(spec.sandbox);
		// The sandbox policy is built from the envelope; one that disagrees was edited after admission.
		const sandbox = spec.sandbox as WorkerSandboxSpec;
		const envelope = spec.envelope as WorkerEnvelope;
		const restrictIfRecovered =
			sandbox.mode === "auto" && envelope.sandbox.backend === "none" && !sandbox.network && envelope.network.shell;
		if (sandbox.network !== envelope.network.shell && !restrictIfRecovered)
			throw new Error("WorkerSpec.sandbox.network disagrees with the envelope's network.shell");
		if ((sandbox.unconfined === true) !== (envelope.sandbox.unconfined === true))
			throw new Error("WorkerSpec.sandbox.unconfined disagrees with the envelope's sandbox.unconfined");
		if (sandbox.probedBackend !== undefined && sandbox.probedBackend.backend !== envelope.sandbox.backend)
			throw new Error("WorkerSpec.sandbox.probedBackend disagrees with the envelope's sandbox.backend");
		const unreadable = envelope.read.outside.filter((root) => !(sandbox.readableRoots ?? []).includes(root));
		if (unreadable.length > 0)
			throw new Error(`WorkerSpec.sandbox cannot read the envelope's outside roots: ${unreadable.join(", ")}`);
	}
	if (spec.detach !== undefined) {
		const detach = readRecord(spec.detach, "WorkerSpec.detach");
		exactKeys(detach, ["runId", "deliveryId", "token", "receiptPublicKey", "workReturn"], "WorkerSpec.detach");
		const runId = readString(detach.runId, "WorkerSpec.detach.runId");
		const deliveryId = readString(detach.deliveryId, "WorkerSpec.detach.deliveryId");
		const token = readString(detach.token, "WorkerSpec.detach.token");
		if (!DETACH_RUN_ID_RE.test(runId)) throw new Error("WorkerSpec.detach.runId is invalid");
		if (!DELIVERY_ID_RE.test(deliveryId)) {
			throw new Error("WorkerSpec.detach.deliveryId must be a 32-char lowercase hex id");
		}
		if (!DELIVERY_TOKEN_RE.test(token)) {
			throw new Error("WorkerSpec.detach.token must be a 64-char lowercase hex token");
		}
		validateEd25519PublicKeyBase64(detach.receiptPublicKey, "WorkerSpec.detach.receiptPublicKey");
		if (detach.workReturn !== undefined) {
			const workReturn = validateWorkReturnPolicy(detach.workReturn, "WorkerSpec.detach.workReturn");
			validateWorkReturnAgainstSpec(workReturn, spec);
		}
	}
	if (spec.scopedRules !== undefined) validateWorkerScopedRules(spec.scopedRules);
	return spec as unknown as WorkerSpec;
}

function normalizeEnvelopeRootForWorktree(root: string, worktreePath: string): string | "WHOLE_WORKTREE" | null {
	const posixRoot = root.split("\\").join("/");
	if (isAbsolute(root)) {
		const resolvedTree = resolve(worktreePath);
		const trailingSlash = posixRoot.endsWith("/");
		const resolvedRoot = resolve(root);
		if (resolvedRoot === resolvedTree) return "WHOLE_WORKTREE";
		const rel = relative(resolvedTree, resolvedRoot).split("\\").join("/");
		if (rel.length === 0 || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
		return normalizeWorkRelativePath(trailingSlash ? `${rel}/` : rel, { allowTrailingSlash: true, rejectGlobs: true });
	}
	return normalizeWorkRelativePath(posixRoot, { allowTrailingSlash: true, rejectGlobs: true });
}

function validateWorkReturnAgainstSpec(workReturn: WorkReturnPolicy, spec: Record<string, unknown>): void {
	const envelope = spec.envelope as WorkerEnvelope;
	if (envelope.write.mode === "none") {
		throw new Error("WorkerSpec.detach.workReturn is not permitted under a read-only envelope");
	}
	const taskWorktree = spec.taskWorktree as WorkerTaskWorktree | undefined;
	if (taskWorktree !== undefined) {
		if (workReturn.baseCommit !== taskWorktree.base) {
			throw new Error("WorkerSpec.detach.workReturn.baseCommit disagrees with WorkerSpec.taskWorktree.base");
		}
		if (workReturn.branch !== taskWorktree.branch) {
			throw new Error("WorkerSpec.detach.workReturn.branch disagrees with WorkerSpec.taskWorktree.branch");
		}
		if (workReturn.worktreePath !== taskWorktree.path) {
			throw new Error("WorkerSpec.detach.workReturn.worktreePath disagrees with WorkerSpec.taskWorktree.path");
		}
	}
	if (envelope.write.roots.length === 0) return;
	const normalizedEnvelopeRoots: string[] = [];
	let coversWholeWorktree = false;
	for (const envRoot of envelope.write.roots) {
		const mapped = normalizeEnvelopeRootForWorktree(envRoot, workReturn.worktreePath);
		if (mapped === "WHOLE_WORKTREE") {
			coversWholeWorktree = true;
			break;
		}
		if (mapped !== null) normalizedEnvelopeRoots.push(mapped);
	}
	if (coversWholeWorktree) return;
	if (workReturn.writeRoots.length === 0) {
		throw new Error("WorkerSpec.detach.workReturn.writeRoots cannot widen narrowed envelope write roots");
	}
	for (let index = 0; index < workReturn.writeRoots.length; index += 1) {
		const candidate = workReturn.writeRoots[index] as string;
		const covered = normalizedEnvelopeRoots.some((envRoot) => workRootRuleCovers(envRoot, candidate));
		if (!covered) {
			throw new Error(`WorkerSpec.detach.workReturn.writeRoots[${index}] widens the admitted envelope write roots`);
		}
	}
}

function validateWorkerScopedRules(value: unknown): void {
	const source = "WorkerSpec.scopedRules";
	if (!Array.isArray(value)) throw new Error(`${source} must be an array`);
	if (value.length > WORKER_SCOPED_RULES_MAX_ITEMS) {
		throw new Error(`${source} exceeds max item count (${WORKER_SCOPED_RULES_MAX_ITEMS})`);
	}
	let totalGlobs = 0;
	let totalBodyChars = 0;
	for (let index = 0; index < value.length; index += 1) {
		const label = `${source}[${index}]`;
		const entry = readRecord(value[index], label);
		exactKeys(entry, ["id", "sourcePath", "pathBase", "paths", "body", "pointer"], label);
		readString(entry.id, `${label}.id`);
		readString(entry.sourcePath, `${label}.sourcePath`);
		if (entry.pathBase !== undefined) readString(entry.pathBase, `${label}.pathBase`);
		const paths = readStringArray(entry.paths, `${label}.paths`);
		if (paths.length === 0) throw new Error(`${label}.paths must be non-empty`);
		totalGlobs += paths.length;
		if (totalGlobs > WORKER_SCOPED_RULES_MAX_GLOBS) {
			throw new Error(`${source} exceeds max glob count (${WORKER_SCOPED_RULES_MAX_GLOBS})`);
		}
		for (const pattern of paths) {
			if (pattern.length === 0 || pattern.length > WORKER_SCOPED_RULE_MAX_GLOB_CHARS) {
				throw new Error(`${label}.paths entries must be 1..${WORKER_SCOPED_RULE_MAX_GLOB_CHARS} chars`);
			}
		}
		if (typeof entry.body !== "string") throw new Error(`${label}.body must be a string`);
		if (entry.body.length > WORKER_SCOPED_RULE_MAX_BODY_CHARS) {
			throw new Error(`${label}.body exceeds max length (${WORKER_SCOPED_RULE_MAX_BODY_CHARS})`);
		}
		totalBodyChars += entry.body.length;
		if (totalBodyChars > WORKER_SCOPED_RULES_MAX_TOTAL_BODY_CHARS) {
			throw new Error(`${source} exceeds max total body chars (${WORKER_SCOPED_RULES_MAX_TOTAL_BODY_CHARS})`);
		}
		if (entry.pointer !== undefined) {
			const pointer = readString(entry.pointer, `${label}.pointer`);
			if (pointer.length > WORKER_SCOPED_RULE_MAX_POINTER_CHARS) {
				throw new Error(`${label}.pointer exceeds max length (${WORKER_SCOPED_RULE_MAX_POINTER_CHARS})`);
			}
		} else if (entry.body.length === 0) {
			throw new Error(`${label}.body must be non-empty when pointer is absent`);
		}
	}
}

/** The shared names of an SSH run's granted tags: every root a tag names is listed, and each path is relative. */
function validateSharedStoreGrant(value: unknown): void {
	const source = "WorkerSpec.storeGrant.shared";
	const shared = readRecord(value, source);
	if (shared.backend !== "local" && shared.backend !== "shared")
		throw new Error(`${source}.backend must be local or shared`);
	readString(shared.projectId, `${source}.projectId`);
	if (shared.backend === "shared") readString(shared.incarnation, `${source}.incarnation`);
	else if (shared.incarnation !== undefined) throw new Error(`${source}.incarnation is a shared folder's only`);
	if (typeof shared.projectKey !== "string" || !/^[0-9a-f]{16}$/u.test(shared.projectKey))
		throw new Error(`${source}.projectKey must be 16 lowercase hex characters`);
	if (!Array.isArray(shared.roots) || shared.roots.length === 0)
		throw new Error(`${source}.roots must be a non-empty array`);
	const ids = new Set<string>();
	shared.roots.forEach((item: unknown, index: number) => {
		const root = readRecord(item, `${source}.roots[${index}]`);
		ids.add(readString(root.id, `${source}.roots[${index}].id`));
		readString(root.name, `${source}.roots[${index}].name`);
	});
	if (!Array.isArray(shared.tags) || shared.tags.length === 0)
		throw new Error(`${source}.tags must be a non-empty array`);
	shared.tags.forEach((item: unknown, index: number) => {
		const tag = readRecord(item, `${source}.tags[${index}]`);
		readString(tag.tag, `${source}.tags[${index}].tag`);
		if (!ids.has(readString(tag.rootId, `${source}.tags[${index}].rootId`)))
			throw new Error(`${source}.tags[${index}].rootId names no root of the grant`);
		const relative = readString(tag.path, `${source}.tags[${index}].path`);
		if (isAbsolute(relative) || relative.split("/").includes(".."))
			throw new Error(`${source}.tags[${index}].path must be relative to its root and stay under it`);
	});
}

export function validateRehydratedWorkerRuntime(spec: WorkerSpec, runtime: RuntimeDescriptor): void {
	const expected = spec.runtime;
	if (runtime.id !== expected.id) {
		throw new Error(`WorkerSpec runtime rehydration mismatch for id: expected ${expected.id}, got ${runtime.id}`);
	}
	if (runtime.kind !== expected.kind) {
		throw new Error(`WorkerSpec runtime rehydration mismatch for kind: expected ${expected.kind}, got ${runtime.kind}`);
	}
	if (runtime.apiFamily !== expected.apiFamily) {
		throw new Error(
			`WorkerSpec runtime rehydration mismatch for apiFamily: expected ${expected.apiFamily}, got ${runtime.apiFamily}`,
		);
	}
	if (runtime.auth !== expected.auth) {
		throw new Error(`WorkerSpec runtime rehydration mismatch for auth: expected ${expected.auth}, got ${runtime.auth}`);
	}
}
