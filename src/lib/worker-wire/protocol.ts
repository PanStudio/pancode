// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canonicalJson, canonicalJsonStrict } from "../../core/canonical-json.js";
import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import { isFlowRestrictionSet } from "../../core/flow-restrictions.js";
import { sha256Hex } from "../../core/hash.js";
import { type ModelRunInfo, parseModelRunInfo } from "../../core/model-tier.js";
import { isRecord } from "../../core/type-guards.js";
import {
	LEDGER_REFUSAL_CODES,
	type LedgerProposal,
	type LedgerRefusalCode,
	type LedgerWireEntry,
	parseLedgerWireEntry,
} from "./agentives.js";
import { CONTROL_FRAME_PREFIX } from "./control-prefix.js";
import type { LedgerDelivery } from "./peer-data.js";
import { parseLedgerDeliveries } from "./peer-data.js";
/**
 * Worker wire protocol: lanes, bounds, and the attestation frame schema.
 *
 * Two lanes cross every transport, and they never share a queue:
 *
 *   - The bulk lane is worker stdout. It carries model and tool events. It is
 *     high volume, and an orchestrator may drop its display-only frames under
 *     pressure.
 *   - The control lane is worker stderr, restricted to lines that carry the
 *     CONTROL_FRAME_PREFIX marker. It carries the announce, heartbeats, and
 *     cancellation acknowledgements. A bulk flood cannot delay it,
 *     and unmarked stderr stays free-form operator diagnostics.
 *
 * Worker stdin carries the orchestrator's side: the spec line first, then
 * the `admit` verdict on the announce, steers, permission decisions and
 * credit-paged ledger deltas. The worker starts no model run until `admit`
 * arrives.
 *
 * Every lane has an explicit byte limit that is enforced on the raw line
 * before JSON parsing, so an oversized or adversarial frame costs a length
 * comparison rather than a parse.
 *
 * This module lives under src/lib/worker-wire so the worker, orchestrator,
 * and domains can share it without violating src/worker import boundaries.
 * Callers import the wire schema directly from here; orchestrator-only
 * attestation admission and bounded queue helpers live in
 * src/domains/dispatch/worker-protocol.ts.
 */

/** Internal JSON handoffs; artifact and mutation contracts keep their existing delivery paths. */
export const INTERNAL_HELPER_RESULT_KINDS = [
	"mutation-report",
	"scout-report",
	"research-report",
	"world-knowledge-report",
	"provenance-report",
	"oracle-report",
	"context-handbook",
] as const;

/**
 * Current wire protocol. A peer announcing anything else is not executed.
 * Version 2 held the model run until the orchestrator's `admit` frame.
 * Version 3 carries the ledger as acknowledged proposals and credit-paged
 * deltas, so a version 2 worker would post into a channel that never answers
 * and is refused.
 * Version 4 stamps the parent's clock on SSH `admit` frames and exits 254 to
 * request detached-stdout spool replay.
 * Version 5 binds SSH delivery identity and attempt on `admit`, wraps detached
 * lane records in authenticated AEAD envelopes, and seals completion behind
 * `@pancode-detach-exited/3 ` canonical final metadata.
 */
export const WORKER_PROTOCOL_VERSION = 5;

export { CONTROL_FRAME_PREFIX };

/**
 * Lane bounds. Control frames are small and fixed shape, so their ceiling is
 * tight. The bulk ceiling accommodates one large tool result while still
 * bounding a single allocation. The stdin ceilings bound what an orchestrator
 * may queue toward a worker that stopped reading.
 */
export const WORKER_CONTROL_FRAME_MAX_BYTES = 16 * 1024;
export const WORKER_BULK_FRAME_MAX_BYTES = 4 * 1024 * 1024;
/** Outer line ceiling for base64-encoded encrypted `delivery_record` frames wrapping a maximal bulk frame. */
export const WORKER_DELIVERY_WIRE_FRAME_MAX_BYTES = Math.ceil(WORKER_BULK_FRAME_MAX_BYTES * 1.4) + 16 * 1024;
/** Outer line ceiling for base64-encoded encrypted stderr control record lines. */
export const WORKER_CONTROL_WIRE_FRAME_MAX_BYTES = Math.ceil(WORKER_CONTROL_FRAME_MAX_BYTES * 1.4) + 4 * 1024;
export const WORKER_STDIN_FRAME_MAX_BYTES = 1024 * 1024;
export const WORKER_STDIN_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Unwritten stdout a worker may hold toward an orchestrator that is not
 * reading: four maximal frames. The orchestrator pauses the lane only once
 * 8 MiB of evidence waits on its side, so a backlog this deep means it stopped
 * reading, and the worker fails the run instead of growing without bound.
 */
export const WORKER_STDOUT_BACKLOG_MAX_BYTES = 4 * WORKER_BULK_FRAME_MAX_BYTES;
/** Stderr prefix a worker writes, followed by the reason, when its bulk trail has a gap. */
export const WORKER_STDOUT_INCOMPLETE_MARKER = "[worker] bulk output incomplete: ";
/**
 * Stderr prefix of the typed twin of that line: a JSON object with the closed failure class, the system error
 * code and the frame type being written, so the host records worker.channel_failed without reading prose (#425).
 */
export const WORKER_STDOUT_FAILURE_MARKER = "[worker] bulk lane failure ";
/** Followed by canonical JSON of the committed `FinalSpoolMeta` object after all lanes are flushed (#41). */
export const WORKER_DETACH_EXITED_MARKER = "@pancode-detach-exited/3 ";
/** Followed by canonical JSON of one encrypted `DeliveryRecordWireFrame` on the guarded stderr lane (#41). */
export const WORKER_DETACH_RECORD_MARKER = "@pancode-detach-record/1 ";
/** Reserved exit status a detached-stdout worker returns so SSH transport replays the spool even when stderr is stalled. */
export const WORKER_STDOUT_DETACHED_REPLAY_EXIT = 254;

/** Orchestrator event-queue ceiling, in frames, before display frames drop. */
export const WORKER_EVENT_QUEUE_MAX_FRAMES = 4096;

/**
 * How long the orchestrator waits, from writing the spec, for an attestation
 * verdict. A worker held for admission produces no bulk output, so the
 * bulk-triggered grace never starts for it; this bound refuses a peer that
 * heartbeats but never announces. It covers a cold module load, a busy host,
 * and an SSH connect (whose own default ConnectTimeout is 10 s).
 */
export const WORKER_ANNOUNCE_DEADLINE_MS = 60_000;

/**
 * How long an announced worker waits for `admit` before it exits unadmitted.
 * The orchestrator answers in the same tick it verifies the announce, so this
 * covers one round trip on a slow channel and nothing else.
 */
export const WORKER_ADMISSION_WAIT_MS = 30_000;

/**
 * Stdin frame the orchestrator writes once it accepts an announce. It names the
 * spec digest the orchestrator approved, and the worker checks it against the
 * digest it attested before it starts the run.
 */
export interface WorkerAdmitFrame {
	type: "admit";
	specDigest: string;
	/** Parent epoch ms sampled on verified admit for SSH workers so remote timers track parent time monotonically. */
	now?: number;
	/** Delivery identity bound on v5 SSH admission; absent on local workers. */
	deliveryId?: string;
	/** Persisted non-negative lineage attempt index bound on v5 SSH admission. */
	attempt?: number;
}

/**
 * Version of the `permission_hold` stdin frame this build honors. A worker
 * announces it in its attestation; a parent sends the frame only to a worker
 * that announced this version, because an older one drops the line and its
 * backstop would deny a hold the parent believed it extended.
 */
export const WORKER_PERMISSION_HOLD_VERSION = 1;

/** The longest a held worker ask can wait, counted from when it was opened, however often the person renews the hold. */
export const WORKER_PERMISSION_HOLD_LIMIT_MS = 60 * 60_000;

/** How far a worker's backstop sits past the parent's latest possible answer, which also covers a backed-up event lane. */
export const WORKER_APPROVAL_BACKSTOP_MARGIN_MS = 60_000;

/**
 * Stdin frame a parent that owns an ask's window writes when the person
 * renews a hold past the worker's current backstop: the parent answers within
 * `holdMs` from now, so the worker moves its backstop to just past that.
 */
export interface WorkerPermissionHoldFrame {
	type: "permission_hold";
	version: typeof WORKER_PERMISSION_HOLD_VERSION;
	requestId: string;
	holdMs: number;
}

/**
 * Where a worker's backstop for a held ask moves to: just past the parent's
 * promised answer, never past the hold limit counted from when the worker
 * opened the ask, and never earlier than where it already stands.
 */
export function permissionHoldBackstopAt(input: {
	openedAt: number;
	now: number;
	holdMs: number;
	currentAt: number;
}): number {
	const promised = Math.min(input.now + input.holdMs, input.openedAt + WORKER_PERMISSION_HOLD_LIMIT_MS);
	return Math.max(input.currentAt, promised + WORKER_APPROVAL_BACKSTOP_MARGIN_MS);
}

/**
 * One observable resource value. Unknown is a distinct state, never a zero or
 * an optimistic guess, so an active hard requirement can refuse it.
 */
export type WorkerResourceValue<T> = { known: true; value: T } | { known: false };

export function knownResource<T>(value: T): WorkerResourceValue<T> {
	return { known: true, value };
}

export const UNKNOWN_RESOURCE: WorkerResourceValue<never> = { known: false };

/** Bounded host resource facts observed by the worker that will execute. */
export interface WorkerResourceFacts {
	/** Operator-configured host labels carried through the spec. */
	labels: ReadonlyArray<string>;
	cpuCount: WorkerResourceValue<number>;
	totalMemoryBytes: WorkerResourceValue<number>;
	freeMemoryBytes: WorkerResourceValue<number>;
	gpuCount: WorkerResourceValue<number>;
	vramBytes: WorkerResourceValue<number>;
	residentModels: WorkerResourceValue<ReadonlyArray<string>>;
}

/** Bound on how much attested resource detail one announce may carry. */
export const WORKER_RESOURCE_LABEL_MAX = 32;
const WORKER_RESIDENT_MODEL_MAX = 64;

/**
 * Route and host identity attested by the process that will execute the run.
 * The orchestrator compares every field against the approved plan, and the
 * worker starts no model run until the orchestrator's `admit` frame names the
 * spec digest it attested here.
 */
export interface WorkerAttestation {
	protocolVersion: typeof WORKER_PROTOCOL_VERSION;
	specVersion: number;
	pid: number;
	/** Process-group leader id, or null where the platform has no groups. */
	processGroupId: number | null;
	host: string;
	/** Salted 16-hex-char machine-id fingerprint when observable on the worker host. */
	machine?: string;
	settingsFingerprint: string;
	/** Worker-computed digest of the specification document it received. */
	specDigest: string;
	runtimeId: string;
	connectionId: string;
	/** Hash of the resolved endpoint, so no receipt or log carries a raw URL. */
	endpointIdentityHash: string;
	wireModelId: string;
	toolSignature: string;
	/** Digest of the parameter schemas behind `toolSignature`'s names, from this build. */
	toolSchemaSignature: string;
	/** The `permission_hold` frame version this worker honors. */
	permissionHold: typeof WORKER_PERMISSION_HOLD_VERSION;
	resources: WorkerResourceFacts;
}

/** What a post learned: the admitted entry id, or a refusal token and, when the host gave one, its reason. */
/**
 * A kernel refusal from the host, or what the worker itself knows: no ledger
 * was assigned, the channel is closed, or it closed before the host answered.
 */
export type AgentLedgerPostRefusal = LedgerRefusalCode | "no-ledger" | "channel-closed" | "outcome-unknown";
export type AgentLedgerPostOutcome =
	| { ok: true; id: string }
	| { ok: false; reason: AgentLedgerPostRefusal; detail?: string };

/** One reader's board: wire entries in seq order and the flow sets they cite, by digest. */
export interface AgentLedgerBoard {
	open: boolean;
	/** The last seq this reader has scanned, visible or not. */
	watermark: number;
	entries: ReadonlyArray<LedgerWireEntry>;
	flows: ReadonlyMap<string, FlowRestrictionSet>;
	/** Who reads it: the worker's seat (`m2`), or `main`. */
	self: string;
}

/**
 * The port the ledger tool drives, for a worker and for the main session. A
 * proposal names its collective and task from `scope`; every other field of
 * the entry is host-stamped. A worker's `post` resolves on the orchestrator's
 * ack, or with `outcome-unknown` once the channel closes with it pending.
 * `read` answers from a local view and both return null when there is no
 * ledger at all.
 */
export interface AgentLedgerPort {
	scope(): { collective: string; task?: string } | null;
	post(
		proposal: LedgerProposal,
		flowRestrictions?: FlowRestrictionSet,
	): AgentLedgerPostOutcome | Promise<AgentLedgerPostOutcome>;
	read(): AgentLedgerBoard | null;
}

/**
 * Protocol 3 ledger wire. A worker proposes on the control lane and learns the
 * outcome from an ack; the orchestrator pages the worker's view down stdin
 * under a credit window the worker returns with `ledger_cursor`. The cursor
 * is a kernel seq: a worker lives inside one host writer's epoch.
 *
 * The audience a worker reads. "all" is the shared audience of a peers
 * collective, the only form paged today.
 */
export type WorkerLedgerView = "all";

/** One `ledger_delta` line, counted on the encoded frame. */
export const LEDGER_PAGE_MAX_BYTES = 256 * 1024;
/** Page bytes the worker has not yet confirmed with `ledger_cursor`. */
export const LEDGER_PAGES_IN_FLIGHT_MAX_BYTES = 1024 * 1024;
/** Characters of host reason text one refusal ack carries. */
export const LEDGER_REFUSAL_REASON_MAX_CHARS = 400;

/** Answers one proposal `p`: the admitted entry id, or a kernel refusal code with the host's reason. Best effort (D17). */
export type LedgerAck = { p: number; id: string } | { p: number; refusal: LedgerRefusalCode; reason?: string };

export interface WorkerLedgerDeltaFrame {
	type: "ledger_delta";
	view: WorkerLedgerView;
	/** The seq this page reaches, whether or not the entry there was visible. */
	cursor: number;
	entries: LedgerWireEntry[];
	flows: Record<string, FlowRestrictionSet>;
	acks: LedgerAck[];
	/** Messages addressed to this attempt, handed over once as peer data at its next turn boundary (spec 5.3). */
	deliver?: LedgerDelivery[];
}

/**
 * Where a pager reads its view: the visible entries after `after` in seq
 * order, the flow sets they cite, and `head`, the last seq scanned. The host
 * binds a member's page source from the kernel.
 */
export type LedgerPageSource = (after: number) => {
	head: number;
	entries: ReadonlyArray<LedgerWireEntry>;
	flows: ReadonlyMap<string, FlowRestrictionSet>;
};

/** The digest a ledger entry cites its flow set by; the kernel stores sets under the same one. */
function ledgerFlowDigest(set: FlowRestrictionSet): string {
	return sha256Hex(canonicalJsonStrict(set));
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const LEDGER_ENTRY_ID = /^e[1-9][0-9]*$/;

function parseLedgerAck(value: unknown): LedgerAck | null {
	if (!isRecord(value) || !isPositiveInteger(value.p)) return null;
	if (typeof value.id === "string" && LEDGER_ENTRY_ID.test(value.id) && value.refusal === undefined) {
		return { p: value.p, id: value.id };
	}
	const refusal = LEDGER_REFUSAL_CODES.find((code) => code === value.refusal);
	if (refusal === undefined || value.id !== undefined) return null;
	const reason = value.reason;
	if (reason === undefined) return { p: value.p, refusal };
	if (typeof reason !== "string" || reason.length === 0 || reason.length > LEDGER_REFUSAL_REASON_MAX_CHARS) return null;
	return { p: value.p, refusal, reason };
}

/** One page as the worker applies it. */
export interface WorkerLedgerPage {
	view: string;
	cursor: number;
	entries: LedgerWireEntry[];
	/** The sets the kept entries cite, each verified against its digest. */
	flows: Map<string, FlowRestrictionSet>;
	acks: LedgerAck[];
	/** Messages handed to this attempt as peer data; absent when the page carries none. */
	deliver?: LedgerDelivery[];
	/** Entries dropped because they were malformed or cited a flow set the page did not carry intact. */
	dropped: number;
}

/**
 * Parse one `ledger_delta` line. A flow set whose digest does not match is
 * discarded, and an entry citing a missing set is dropped rather than shown
 * unrestricted. Null when the page itself is unreadable, which leaves the
 * cursor where it was.
 */
export function parseLedgerDeltaFrame(value: unknown): WorkerLedgerPage | null {
	if (!isRecord(value) || value.type !== "ledger_delta") return null;
	if (typeof value.view !== "string" || value.view.length === 0) return null;
	const cursor = value.cursor;
	if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0) return null;
	if (!Array.isArray(value.entries) || !Array.isArray(value.acks) || !isRecord(value.flows)) return null;
	const carried = new Map<string, FlowRestrictionSet>();
	for (const [digest, set] of Object.entries(value.flows)) {
		if (isFlowRestrictionSet(set) && ledgerFlowDigest(set) === digest) carried.set(digest, structuredClone(set));
	}
	const entries: LedgerWireEntry[] = [];
	const flows = new Map<string, FlowRestrictionSet>();
	let dropped = 0;
	for (const candidate of value.entries) {
		const entry = parseLedgerWireEntry(candidate);
		const set = entry?.flow === undefined ? undefined : carried.get(entry.flow);
		if (entry === null || (entry.flow !== undefined && set === undefined)) {
			dropped += 1;
			continue;
		}
		entries.push(structuredClone(entry));
		if (entry.flow !== undefined && set !== undefined) flows.set(entry.flow, set);
	}
	const acks: LedgerAck[] = [];
	for (const candidate of value.acks) {
		const ack = parseLedgerAck(candidate);
		if (ack !== null) acks.push(ack);
	}
	const deliver = parseLedgerDeliveries(value.deliver);
	return { view: value.view, cursor, entries, flows, acks, ...(deliver.length > 0 ? { deliver } : {}), dropped };
}

/**
 * An api 2 extension tool hook of the dispatching session. The worker runs no
 * extension runtime: for each call a hook matches it sends a hook request on
 * the bulk lane and holds the call until the orchestrator, which ran the hook
 * on the session's own runtime, answers on stdin. The ids are the
 * orchestrator's registration ids for the generation that dispatched the run.
 */
export interface WorkerExtensionHook {
	id: string;
	point: "before_tool" | "after_tool";
	/** Exact names, or a prefix ending in `*`; absent matches every tool. */
	tools?: ReadonlyArray<string>;
	timeoutMs: number;
	onTimeout: "pass" | "block";
	onError: "pass" | "block";
}

/** Most extension tool hooks one worker spec carries. */
export const WORKER_EXTENSION_HOOKS_MAX = 64;

/** Bulk event that carries one hook request; dispatch takes it off the event stream before anything displays it. */
export const WORKER_HOOK_REQUEST_EVENT = "pancode_hook_request";

/**
 * How long past a hook's own deadline the worker waits for the answer: the
 * orchestrator enforces the deadline itself, so this bounds only the round
 * trip and a host that never answers.
 */
export const WORKER_HOOK_ROUND_TRIP_MS = 10_000;

export interface WorkerHookRequest {
	requestId: string;
	hookId: string;
	point: "before_tool" | "after_tool";
	tool: string;
	args?: Record<string, unknown>;
	/** Where the call lands, resolved in the worker's own filesystem and cwd. */
	landing?: Record<string, unknown>;
	/** The worker's own root, physical in its filesystem: its task worktree, else its cwd. */
	workspaceRoot?: string;
	outcome?: "ok" | "error";
	durationMs?: number;
	/** The bounded result digest, at after_tool. */
	result?: string;
	/** The worker's own model, so the session's hook judges the call by the model that made it. */
	model?: ModelRunInfo;
}

/** The dispatched run a hook request belongs to, as the orchestrator knows it. */
export interface WorkerHookRun {
	runId: string | null;
	sessionId: string | null;
	/** The session's directory the worker's root stands for, so its landings map back to the checkout. */
	sourceRoot?: string;
}

/** The effects a worker applies from a hook: every tool-point effect but the operator notice, which is the session's. */
export type WorkerHookEffect =
	| { kind: "block_tool"; reason: string }
	| { kind: "rewrite_tool_input"; args: Record<string, unknown>; reason: string; source: string }
	| { kind: "annotate_tool_result"; message: string; severity?: "info" | "warn" }
	| { kind: "protect_path"; path: string; reason: string }
	| { kind: "require_tool"; toolName: string }
	| { kind: "lock_tools" };

/** Stdin frame answering one hook request. */
export interface WorkerHookResultFrame {
	type: "hook_result";
	requestId: string;
	effects: ReadonlyArray<WorkerHookEffect>;
}

export function parseWorkerHookRequest(value: unknown): WorkerHookRequest | null {
	if (!isRecord(value)) return null;
	const { requestId, hookId, point, tool, args, landing, workspaceRoot, outcome, durationMs, result, model } = value;
	if (typeof requestId !== "string" || requestId.length === 0 || requestId.length > 128) return null;
	if (typeof hookId !== "string" || hookId.length === 0 || hookId.length > 512) return null;
	if (point !== "before_tool" && point !== "after_tool") return null;
	if (typeof tool !== "string" || tool.length === 0 || tool.length > 256) return null;
	if (args !== undefined && !isRecord(args)) return null;
	if (landing !== undefined && !isRecord(landing)) return null;
	if (
		workspaceRoot !== undefined &&
		(typeof workspaceRoot !== "string" || workspaceRoot.length === 0 || workspaceRoot.length > 4096)
	)
		return null;
	if (outcome !== undefined && outcome !== "ok" && outcome !== "error") return null;
	if (durationMs !== undefined && (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0))
		return null;
	if (result !== undefined && typeof result !== "string") return null;
	const parsedModel = model === undefined ? undefined : parseModelRunInfo(model);
	if (parsedModel === null) return null;
	return {
		requestId,
		hookId,
		point,
		tool,
		...(args === undefined ? {} : { args }),
		...(landing === undefined ? {} : { landing }),
		...(workspaceRoot === undefined ? {} : { workspaceRoot }),
		...(outcome === undefined ? {} : { outcome }),
		...(durationMs === undefined ? {} : { durationMs }),
		...(result === undefined ? {} : { result }),
		...(parsedModel === undefined ? {} : { model: parsedModel }),
	};
}

function parseWorkerHookEffect(value: unknown): WorkerHookEffect | null {
	if (!isRecord(value)) return null;
	if (value.kind === "block_tool" && typeof value.reason === "string")
		return { kind: "block_tool", reason: value.reason };
	if (
		value.kind === "rewrite_tool_input" &&
		isRecord(value.args) &&
		typeof value.reason === "string" &&
		typeof value.source === "string"
	)
		return { kind: "rewrite_tool_input", args: value.args, reason: value.reason, source: value.source };
	if (value.kind === "protect_path" && typeof value.path === "string" && typeof value.reason === "string")
		return { kind: "protect_path", path: value.path, reason: value.reason };
	if (value.kind === "require_tool" && typeof value.toolName === "string")
		return { kind: "require_tool", toolName: value.toolName };
	if (value.kind === "lock_tools") return { kind: "lock_tools" };
	if (value.kind === "annotate_tool_result" && typeof value.message === "string") {
		const severity = value.severity === "info" || value.severity === "warn" ? value.severity : undefined;
		return { kind: "annotate_tool_result", message: value.message, ...(severity === undefined ? {} : { severity }) };
	}
	return null;
}

/** Null for anything but a well-formed answer; an unreadable effect fails the whole answer, so the worker's policy decides. */
export function parseWorkerHookResult(value: unknown): WorkerHookResultFrame | null {
	if (!isRecord(value) || value.type !== "hook_result") return null;
	if (typeof value.requestId !== "string" || !Array.isArray(value.effects)) return null;
	const effects: WorkerHookEffect[] = [];
	for (const raw of value.effects) {
		const effect = parseWorkerHookEffect(raw);
		if (effect === null) return null;
		effects.push(effect);
	}
	return { type: "hook_result", requestId: value.requestId, effects };
}

/**
 * A model the worker's own request loaded and pinned. The orchestrator owns the
 * release of worker loads (#379), so the worker reports each one and the
 * orchestrator releases it when it exits. Only ids cross the wire: the
 * orchestrator resolves the endpoint and any headers from its own settings for
 * the admitted connection, so no credential ever travels on the control lane.
 */
export interface WorkerModelLoad {
	connectionId: string;
	modelId: string;
	/** Other names the server answered for the same model, such as a `:latest` tag. */
	aliasIds: ReadonlyArray<string>;
}

/** Bounds on one model load report. */
const WORKER_MODEL_LOAD_ID_MAX_CHARS = 256;
const WORKER_MODEL_LOAD_ALIAS_MAX = 8;

/**
 * One worker ask routed to the main agent (Phase D). It rides the control
 * lane, which is never journaled or shown, because it carries the effect
 * descriptor the host evaluates the grant against. Everything a display may
 * show also rides the bulk `pancode_permission_escalated` event, sanitized
 * and carrying the full redacted command target.
 */
export interface WorkerGrantRequestFrame {
	/** The worker registry's id for the parked call. */
	requestId: string;
	attemptToken: string;
	attempt: number;
	tool: string;
	actionClass: string;
	authority: "main" | "operator";
	/** sha256 over the canonical effect descriptor. */
	argDigest: string;
	/** Null when the descriptor did not fit the frame; a main grant then refuses. */
	effect: { tool: string; args: Record<string, unknown> } | null;
	summary: string;
	target?: string;
	/** Card text only: what a bash command would do, composed in the worker from the full command. */
	consequence?: ReadonlyArray<string>;
	reasons: ReadonlyArray<string>;
	axis?: string;
	timeoutMs: number;
	toolCallId?: string;
	/**
	 * For an MCP tool, the class its trust record gives it and its registered
	 * description, so the main session's judge reads the worker's call as it
	 * reads its own. Features of the tool, never a decision input.
	 */
	mcpTool?: { actionClass: string; description: string };
}

export type WorkerControlFrame =
	| { kind: "announce"; attestation: WorkerAttestation }
	| { kind: "heartbeat" }
	| { kind: "cancel_ack"; at: number }
	/** The proposal is checked where it is admitted, so a malformed one still earns an `invalid` ack. */
	| { kind: "ledger_propose"; p: number; proposal: unknown; flow?: unknown }
	| { kind: "ledger_cursor"; cursor: number }
	| { kind: "model_loaded"; load: WorkerModelLoad }
	| { kind: "grant_request"; request: WorkerGrantRequestFrame }
	| { kind: "diagnostic"; text: string };

const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * Canonical endpoint identity. The scheme, host, and port decide whether two
 * routes reach the same model plane; credentials, query, and trailing path
 * separators do not. An unset URL hashes a fixed sentinel so the field is
 * always present and never leaks absence as an empty string.
 */
export function endpointIdentityHash(url: string | undefined): string {
	if (url === undefined || url.trim().length === 0) return sha256Hex("pancode.endpoint:none");
	const raw = url.trim();
	let canonical: string;
	try {
		const parsed = new URL(raw);
		const path = parsed.pathname.replace(/\/+$/u, "");
		canonical = `${parsed.protocol}//${parsed.hostname}:${parsed.port}${path}`;
	} catch {
		canonical = raw.replace(/\/+$/u, "");
	}
	return sha256Hex(`pancode.endpoint:${canonical}`);
}

/** Digest of one WorkerSpec document, computed identically on both ends. */
export function workerSpecDigest(spec: unknown): string {
	return sha256Hex(`pancode.workerSpec:${canonicalJson(spec)}`);
}

/**
 * Digest of a worker permit's authority: its version, ceiling, allowance and
 * trust opt-in, never its own digest field. The host seals it and the worker
 * recomputes it, so the computation lives here rather than in the safety
 * domain the worker may not value-import.
 */
export function workerPermitDigest(permit: {
	version: number;
	ceiling: unknown;
	allowance: unknown;
	trustedUnmediated?: true;
}): string {
	const payload = {
		version: permit.version,
		ceiling: permit.ceiling,
		allowance: permit.allowance,
		...(permit.trustedUnmediated === true ? { trustedUnmediated: true } : {}),
	};
	return sha256Hex(`pancode.workerPermit:${canonicalJson(payload)}`);
}

/**
 * Digest over a worker envelope without its own digest field. Both ends compute it: the host seals the envelope with
 * it, and the worker refuses a spec whose envelope was edited after admission.
 */
export function workerEnvelopeDigest(body: unknown): string {
	return sha256Hex(`pancode.workerEnvelope:${canonicalJson(body)}`);
}

/** What a worker's static request head is made of: everything a provider sees before the first dynamic message. */
export interface WorkerStaticHeadInput {
	/** The runtime id, which fixes the wire API. */
	api: string;
	/** The connection the route resolved, which fixes the provider endpoint. */
	provider: string;
	model: string;
	thinking: string | null;
	systemPrompt: string;
	/** Sorted capability names and the digest of their parameter schemas. */
	tools: { names: ReadonlyArray<string>; schemas: string };
}

/**
 * The envelope's `staticHead` (DESIGN 4.4): sha256 over api, provider, model, thinking, system prompt and tool
 * declarations. The host seals it; the worker recomputes it from its own spec and refuses a mismatch, so a cache key
 * built on it names the head the worker really sends.
 */
export function workerStaticHead(input: WorkerStaticHeadInput): string {
	return sha256Hex(
		`pancode.workerStaticHead:${canonicalJson({
			api: input.api,
			provider: input.provider,
			model: input.model,
			thinking: input.thinking,
			systemPrompt: sha256Hex(input.systemPrompt),
			tools: { names: [...input.tools.names].sort(), schemas: input.tools.schemas },
		})}`,
	);
}

/**
 * The one signature of a tool surface by name: sha256 over the JSON array of its sorted names. Receipts, route
 * history and plan approvals store this digest, so the worker's announce carries the same one rather than a second
 * form of it (#434). The main agent's signature commits to its tool schemas instead, a different subject.
 */
export function toolSignatureOf(names: ReadonlyArray<string>): string {
	return sha256Hex(JSON.stringify([...names].sort()));
}

type FrameParseResult<T> = { ok: true; value: T } | { ok: false; reason: string };

/**
 * Reject an oversized line before it reaches JSON.parse. Byte length, not code
 * unit length, because the limit exists to bound allocation.
 */
export function withinFrameBudget(line: string, maxBytes: number): boolean {
	return Buffer.byteLength(line, "utf8") <= maxBytes;
}

function parseJsonObject(line: string, maxBytes: number, lane: string): FrameParseResult<Record<string, unknown>> {
	if (!withinFrameBudget(line, maxBytes)) {
		return { ok: false, reason: `${lane} frame exceeds ${maxBytes} bytes` };
	}
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return { ok: false, reason: `${lane} frame is not JSON` };
	}
	if (!isRecord(value)) {
		return { ok: false, reason: `${lane} frame is not a JSON object` };
	}
	return { ok: true, value };
}

/** Parse one bulk stdout line under the bulk ceiling. */
export function parseBulkFrame(line: string): FrameParseResult<Record<string, unknown>> {
	return parseJsonObject(line, WORKER_BULK_FRAME_MAX_BYTES, "bulk");
}

/** True when a raw stderr line belongs to the structured control lane. */
export function isControlLine(line: string): boolean {
	return line.startsWith(CONTROL_FRAME_PREFIX);
}

/** Serialize one control frame for the stderr control lane. */
export function encodeControlFrame(frame: WorkerControlFrame): string {
	return `${CONTROL_FRAME_PREFIX}${JSON.stringify(frame)}\n`;
}

function readFiniteNumber(record: Record<string, unknown>, key: string): number | null {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function readResourceValue(value: unknown, validate: (raw: unknown) => boolean): WorkerResourceValue<never> | null {
	if (!isRecord(value)) return null;
	if (value.known === false) return { known: false };
	if (value.known !== true || !validate(value.value)) return null;
	return { known: true, value: value.value } as WorkerResourceValue<never>;
}

function isFiniteNumber(value: unknown): boolean {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isBoundedStringArray(value: unknown, max: number): boolean {
	return Array.isArray(value) && value.length <= max && value.every((entry) => typeof entry === "string");
}

function parseResourceFacts(value: unknown): WorkerResourceFacts | null {
	if (!isRecord(value)) return null;
	if (!isBoundedStringArray(value.labels, WORKER_RESOURCE_LABEL_MAX)) return null;
	const numeric = ["cpuCount", "totalMemoryBytes", "freeMemoryBytes", "gpuCount", "vramBytes"] as const;
	const parsed: Record<string, unknown> = { labels: [...(value.labels as string[])] };
	for (const key of numeric) {
		const fact = readResourceValue(value[key], isFiniteNumber);
		if (fact === null) return null;
		parsed[key] = fact;
	}
	const residentModels = readResourceValue(value.residentModels, (raw) =>
		isBoundedStringArray(raw, WORKER_RESIDENT_MODEL_MAX),
	);
	if (residentModels === null) return null;
	parsed.residentModels = residentModels;
	return parsed as unknown as WorkerResourceFacts;
}

function parseAttestation(value: unknown): FrameParseResult<WorkerAttestation> {
	if (!isRecord(value)) {
		return { ok: false, reason: "announce attestation is not an object" };
	}
	const record = value;
	const protocolVersion = record.protocolVersion;
	if (protocolVersion !== WORKER_PROTOCOL_VERSION) {
		if (!isPositiveInteger(protocolVersion)) {
			return { ok: false, reason: "announce protocolVersion must be a positive integer" };
		}
		const action =
			protocolVersion < WORKER_PROTOCOL_VERSION
				? "the worker is older; upgrade PanCode on the worker host"
				: "this parent is older; upgrade PanCode on this machine";
		return { ok: false, reason: `worker protocol ${protocolVersion}, parent ${WORKER_PROTOCOL_VERSION}: ${action}` };
	}
	const specVersion = readFiniteNumber(record, "specVersion");
	if (specVersion === null) return { ok: false, reason: "announce specVersion must be a finite number" };
	const pid = readFiniteNumber(record, "pid");
	if (pid === null) return { ok: false, reason: "announce pid must be a finite number" };
	const rawPgid = record.processGroupId;
	if (rawPgid !== null && !(typeof rawPgid === "number" && Number.isFinite(rawPgid))) {
		return { ok: false, reason: "announce processGroupId must be a finite number or null" };
	}
	for (const key of ["host", "runtimeId", "connectionId", "wireModelId"] as const) {
		if (typeof record[key] !== "string" || (record[key] as string).trim().length === 0) {
			return { ok: false, reason: `announce ${key} must be a non-empty string` };
		}
	}
	const host = (record.host as string).trim().slice(0, 256);
	const rawMachine = record.machine;
	if (rawMachine !== undefined && (typeof rawMachine !== "string" || !/^[0-9a-f]{16}$/u.test(rawMachine))) {
		return { ok: false, reason: "announce machine must be a 16-char lowercase hex fingerprint" };
	}
	for (const key of ["settingsFingerprint", "specDigest", "endpointIdentityHash", "toolSignature"] as const) {
		if (typeof record[key] !== "string" || !HEX_64.test(record[key] as string)) {
			return { ok: false, reason: `announce ${key} must be a sha256 hex digest` };
		}
	}
	const resources = parseResourceFacts(record.resources);
	if (resources === null) return { ok: false, reason: "announce resources are missing or malformed" };
	const schemaSignature = record.toolSchemaSignature;
	if (typeof schemaSignature !== "string" || !HEX_64.test(schemaSignature)) {
		return { ok: false, reason: "announce toolSchemaSignature must be a sha256 hex digest" };
	}
	if (record.permissionHold !== WORKER_PERMISSION_HOLD_VERSION) {
		return {
			ok: false,
			reason: `announce permissionHold version ${String(record.permissionHold)} is unsupported (expected ${WORKER_PERMISSION_HOLD_VERSION})`,
		};
	}
	return {
		ok: true,
		value: {
			protocolVersion: WORKER_PROTOCOL_VERSION,
			specVersion,
			pid,
			processGroupId: typeof rawPgid === "number" ? rawPgid : null,
			host,
			...(rawMachine !== undefined ? { machine: rawMachine } : {}),
			settingsFingerprint: record.settingsFingerprint as string,
			specDigest: record.specDigest as string,
			runtimeId: record.runtimeId as string,
			connectionId: record.connectionId as string,
			endpointIdentityHash: record.endpointIdentityHash as string,
			wireModelId: record.wireModelId as string,
			toolSignature: record.toolSignature as string,
			toolSchemaSignature: schemaSignature,
			permissionHold: WORKER_PERMISSION_HOLD_VERSION,
			resources,
		},
	};
}

function isModelLoadId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= WORKER_MODEL_LOAD_ID_MAX_CHARS;
}

function parseModelLoad(value: unknown): FrameParseResult<WorkerModelLoad> {
	if (!isRecord(value)) {
		return { ok: false, reason: "model_loaded load is not an object" };
	}
	if (!isModelLoadId(value.connectionId))
		return { ok: false, reason: "model_loaded connectionId is missing or too long" };
	if (!isModelLoadId(value.modelId)) return { ok: false, reason: "model_loaded modelId is missing or too long" };
	const aliases = value.aliasIds ?? [];
	if (!Array.isArray(aliases) || aliases.length > WORKER_MODEL_LOAD_ALIAS_MAX || !aliases.every(isModelLoadId)) {
		return { ok: false, reason: "model_loaded aliasIds must be a short list of model ids" };
	}
	return { ok: true, value: { connectionId: value.connectionId, modelId: value.modelId, aliasIds: [...aliases] } };
}

const GRANT_TEXT_MAX_CHARS = 1024;

function boundedText(value: unknown, max = GRANT_TEXT_MAX_CHARS): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= max ? value : null;
}

const GRANT_CONSEQUENCE_MAX_LINES = 10;
const GRANT_CONSEQUENCE_LINE_MAX_CHARS = 512;

/** The display sentences of a grant request, or null when the field is absent or malformed. A bad one costs the card its line, never the request. */
function parseGrantConsequence(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0 || value.length > GRANT_CONSEQUENCE_MAX_LINES) return null;
	const lines: string[] = [];
	for (const entry of value) {
		const line = boundedText(entry, GRANT_CONSEQUENCE_LINE_MAX_CHARS);
		if (line === null) return null;
		lines.push(line);
	}
	return lines;
}

function parseGrantRequest(value: unknown): FrameParseResult<WorkerGrantRequestFrame> {
	if (!isRecord(value)) {
		return { ok: false, reason: "grant_request request is not an object" };
	}
	const record = value;
	const requestId = boundedText(record.requestId, 128);
	const attemptToken = boundedText(record.attemptToken, 128);
	const tool = boundedText(record.tool, 128);
	const actionClass = boundedText(record.actionClass, 64);
	const summary = boundedText(record.summary);
	if (requestId === null || attemptToken === null || tool === null || actionClass === null || summary === null) {
		return { ok: false, reason: "grant_request is missing an identity field" };
	}
	if (record.authority !== "main" && record.authority !== "operator") {
		return { ok: false, reason: "grant_request authority must be main or operator" };
	}
	if (typeof record.argDigest !== "string" || !HEX_64.test(record.argDigest)) {
		return { ok: false, reason: "grant_request argDigest must be a sha256 hex digest" };
	}
	if (!Number.isSafeInteger(record.attempt) || Number(record.attempt) < 0) {
		return { ok: false, reason: "grant_request attempt must be a non-negative integer" };
	}
	const timeoutMs = readFiniteNumber(record, "timeoutMs");
	if (timeoutMs === null || timeoutMs <= 0) return { ok: false, reason: "grant_request timeoutMs must be positive" };
	let effect: WorkerGrantRequestFrame["effect"] = null;
	if (record.effect !== null) {
		const raw = record.effect;
		if (!isRecord(raw)) {
			return { ok: false, reason: "grant_request effect must be an object or null" };
		}
		const effectTool = boundedText(raw.tool, 128);
		const args = raw.args;
		if (effectTool === null || !isRecord(args)) {
			return { ok: false, reason: "grant_request effect needs a tool and an args object" };
		}
		effect = { tool: effectTool, args };
	}
	const reasons = Array.isArray(record.reasons)
		? record.reasons.filter((entry): entry is string => typeof entry === "string").slice(0, 8)
		: [];
	const target = boundedText(record.target, WORKER_CONTROL_FRAME_MAX_BYTES);
	const consequence = parseGrantConsequence(record.consequence);
	const axis = boundedText(record.axis, 256);
	const toolCallId = boundedText(record.toolCallId, 256);
	const mcpTool = parseGrantMcpTool(record.mcpTool);
	return {
		ok: true,
		value: {
			requestId,
			attemptToken,
			attempt: Number(record.attempt),
			tool,
			actionClass,
			authority: record.authority,
			argDigest: record.argDigest,
			effect,
			summary,
			...(target !== null ? { target } : {}),
			...(consequence !== null ? { consequence } : {}),
			reasons: reasons.map((reason) => reason.slice(0, GRANT_TEXT_MAX_CHARS)),
			...(axis !== null ? { axis } : {}),
			timeoutMs,
			...(toolCallId !== null ? { toolCallId } : {}),
			...(mcpTool !== null ? { mcpTool } : {}),
		},
	};
}

function parseGrantMcpTool(value: unknown): { actionClass: string; description: string } | null {
	if (!isRecord(value)) return null;
	const actionClass = boundedText(value.actionClass, 64);
	const description = boundedText(value.description);
	return actionClass === null || description === null ? null : { actionClass, description };
}

/**
 * Parse one marked stderr line into a control frame. The caller has already
 * established that the line carries the marker.
 */
export function parseControlFrame(line: string): FrameParseResult<WorkerControlFrame> {
	if (!isControlLine(line)) return { ok: false, reason: "control frame is missing its lane marker" };
	const body = line.slice(CONTROL_FRAME_PREFIX.length);
	const parsed = parseJsonObject(body, WORKER_CONTROL_FRAME_MAX_BYTES, "control");
	if (!parsed.ok) return parsed;
	const record = parsed.value;
	switch (record.kind) {
		case "announce": {
			const attestation = parseAttestation(record.attestation);
			if (!attestation.ok) return attestation;
			return { ok: true, value: { kind: "announce", attestation: attestation.value } };
		}
		case "heartbeat":
			return { ok: true, value: { kind: "heartbeat" } };
		case "cancel_ack": {
			const at = readFiniteNumber(record, "at");
			if (at === null) return { ok: false, reason: "cancel_ack frame requires a finite at" };
			return { ok: true, value: { kind: "cancel_ack", at } };
		}
		case "ledger_propose": {
			if (!isPositiveInteger(record.p)) return { ok: false, reason: "ledger_propose requires a positive integer p" };
			return {
				ok: true,
				value: {
					kind: "ledger_propose",
					p: record.p,
					proposal: record.proposal,
					...(record.flow === undefined ? {} : { flow: record.flow }),
				},
			};
		}
		case "ledger_cursor": {
			const cursor = record.cursor;
			if (typeof cursor !== "number" || !Number.isSafeInteger(cursor) || cursor < 0) {
				return { ok: false, reason: "ledger_cursor requires a non-negative integer cursor" };
			}
			return { ok: true, value: { kind: "ledger_cursor", cursor } };
		}
		case "model_loaded": {
			const load = parseModelLoad(record.load);
			if (!load.ok) return load;
			return { ok: true, value: { kind: "model_loaded", load: load.value } };
		}
		case "grant_request": {
			const request = parseGrantRequest(record.request);
			if (!request.ok) return request;
			return { ok: true, value: { kind: "grant_request", request: request.value } };
		}
		case "diagnostic": {
			const text = boundedText(record.text, 2048);
			if (text === null) return { ok: false, reason: "diagnostic frame requires a bounded non-empty text string" };
			return { ok: true, value: { kind: "diagnostic", text } };
		}
		default:
			return { ok: false, reason: `unknown control frame kind ${String(record.kind)}` };
	}
}

/**
 * Bulk frames whose loss would destroy receipt evidence. Everything else on
 * the bulk lane exists to drive a live display and may be dropped under
 * pressure.
 *
 * Every entry must name a frame some worker emits and the receipt fold reads.
 * The tool frames feed `toolStats`, `skillActivations`, safety decisions,
 * in-flight tool coverage and finish-contract entries, so none may drop above
 * the queue bound.
 */
const RECEIPT_BEARING_BULK_TYPES = new Set([
	"pancode_helper_result",
	// The worker's repair count settles as measured; a dropped report would settle a false low count (C-28).
	"pancode_repair_rounds_started",
	"message_end",
	"pancode_run_outcome",
	"pancode_flow_restrictions",
	"pancode_permission_escalated",
	"pancode_permission_resolved",
	"pancode_permission_grant_execution",
	"pancode_steer_received",
	"pancode_steer_rejected",
	"pancode_repository_instructions",
	"pancode_tool_start",
	"pancode_tool_finish",
	"pancode_tool_observation",
	"pancode_model_call",
	"pancode_telemetry",
	"tool_execution_start",
	"tool_execution_end",
	"spawn_error",
]);

/** True when dropping this frame would lose evidence a receipt must seal. */
export function isReceiptBearingFrame(value: unknown): boolean {
	if (!isRecord(value)) return true;
	const { type } = value;
	if (typeof type !== "string") return true;
	return RECEIPT_BEARING_BULK_TYPES.has(type);
}
