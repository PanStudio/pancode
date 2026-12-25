// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { Static } from "typebox";
import { Type } from "typebox";
import { PricedByCountsSchema, QuantitySchema, TurnQuantitiesSchema } from "../core/telemetry/dto-quantities.js";
import { TurnNoAnswerCause } from "../core/telemetry/enums.js";
import { MAX_TIMER_DELAY_MS } from "../core/timers.js";
import type { SessionControlView } from "../core/views/session-control.js";
import type { ACP_V1_TOOL_CALL_STATUSES } from "./upstream-schema.js";

/**
 * ACP extensibility reserves `_meta` for non-spec data. PanCode namespaces its
 * extensions so a strict client (Zed/serde) never sees an unknown top-level
 * field on a standard response.
 */
export const ACP_USAGE_META_KEY = "pancode/usage";
export const ACP_SESSION_META_KEY = "pancode/session";
/** `_meta["pancode/unreadableSessions"]` on `session/list`: unreadable records kept out of standard loadable rows. */
export const ACP_UNREADABLE_SESSIONS_META_KEY = "pancode/unreadableSessions";
/**
 * Per-frame agent attribution on `session/update`. It names which agent
 * produced the frame so a client can label a message, reasoning item, or tool
 * call instead of attributing every frame to the product. Purely additive: a
 * client that does not read it sees exactly the frames it saw before.
 */
export const ACP_AGENT_META_KEY = "pancode/agent";
/**
 * Opt-in key for non-terminal `tool_call_update` frames carrying a running
 * tool's cumulative output. It is an opt-in and not a default because a client
 * that renders every frame it receives without collapsing repeated updates for
 * one call would redraw the whole tool segment several times a second.
 */
export const ACP_TOOL_PROGRESS_META_KEY = "pancode/toolProgress";
/**
 * Decision facts attached to `session/request_permission`. The server already
 * classifies the ask to pick the option labels; without this the tier, the
 * consequence, and the reversibility it computed are discarded and a client is
 * left re-deriving them from a tool name.
 */
export const ACP_DECISION_META_KEY = "pancode/decision";
/**
 * Operator-command catalog and invocation. The names live here, in the leaf
 * that holds every other wire constant, rather than beside the projection in
 * `./commands.js`: that module value-imports the whole slash registry, and the
 * ACP server may not drag the registry's closure into the Stage 0 chunk budget
 * just to know what a method is called (rule6, tests/boundaries).
 */
export const ACP_COMMANDS_META_KEY = "pancode/commands";
export const ACP_COMMANDS_LIST_METHOD = "_pancode/commands/list";
export const ACP_COMMANDS_INVOKE_METHOD = "_pancode/commands/invoke";
/**
 * Read-only live attach observer over an admitted local session's attach socket.
 * Binds no ACP-owned session and exposes no remote action channel.
 */
export const ACP_ATTACH_META_KEY = "pancode/attach";
export const ACP_ATTACH_JOIN_METHOD = "_pancode/attach/join";
export const ACP_ATTACH_LEAVE_METHOD = "_pancode/attach/leave";
export const ACP_ATTACH_ACTION_METHOD = "_pancode/attach/action";
export const ACP_ATTACH_UPDATE_NOTIFICATION = "_pancode/attach/update";
/** Host-adjudicated session input control over ACP (`options.chat.attach`). */
export const ACP_CONTROL_META_KEY = "pancode/control";
export const ACP_CONTROL_STATE_METHOD = "_pancode/control/state";
export const ACP_CONTROL_LINK_OPEN_METHOD = "_pancode/control/link/open";
export const ACP_CONTROL_LINK_CLOSE_METHOD = "_pancode/control/link/close";
export const ACP_CONTROL_HANDOVER_METHOD = "_pancode/control/handover";
export const ACP_CONTROL_RECLAIM_METHOD = "_pancode/control/reclaim";
export const ACP_CONTROL_STOP_METHOD = "_pancode/control/stop";
export const ACP_CONTROL_DECIDE_PERMISSION_METHOD = "_pancode/control/decision/decide";
export const ACP_CONTROL_ANSWER_INTERVIEW_METHOD = "_pancode/control/interview/answer";
export const ACP_CONTROL_ANSWER_ELICITATION_METHOD = "_pancode/control/elicitation/answer";
export const ACP_CONTROL_UPDATE_NOTIFICATION = "_pancode/control/update";
/** `_meta["pancode/prompt"]` on a prompt template's command row: the marks the terminal's palette shows on it. */
export const ACP_PROMPT_META_KEY = "pancode/prompt";
/**
 * Attended-surface opt-ins. A client that advertises one at initialize says a
 * person is there to answer, which is the only thing that makes the runtime
 * ask. A client that advertises neither keeps the unattended behavior: no
 * `ask_user` tool, no merge card, worker permission asks denied at once.
 * The interview names live in this leaf for the reason the commands names do.
 */
export const ACP_INTERVIEWS_META_KEY = "pancode/interviews";
export const ACP_INTERVIEW_REQUEST_METHOD = "_pancode/interview/request";
export const ACP_INTERVIEW_CANCEL_METHOD = "_pancode/interview/cancel";
/**
 * MCP elicitation for a client that opted in with `pancode/elicitation`: an
 * MCP server's form or link, put to the person at the client. The interviews
 * opt-in alone does not carry it, because what is typed here goes to a server
 * and not to PanCode.
 */
export const ACP_ELICITATION_META_KEY = "pancode/elicitation";
export const ACP_ELICITATION_REQUEST_METHOD = "_pancode/elicitation/request";
export const ACP_ELICITATION_CANCEL_METHOD = "_pancode/elicitation/cancel";
/**
 * `_meta` of every interview request: `{version: 1, operatorOnly, recommended?}`. An
 * `operator_only` round is the operator's own choice, which no agent or policy
 * may answer for them and which closes unanswered when its window passes, so a
 * client labels that card the way the TUI does. `recommended` has one entry per
 * wire question: the index into that question's `options` the host recommends
 * (the harness's preselected option, else the one an absent operator gets), or
 * null for a question without options. It rides in `_meta` and not on the
 * option because a client that validates the question shape closed would refuse
 * an unknown option field.
 */
export const ACP_INTERVIEW_META_KEY = "pancode/interview";
/**
 * The longest request window a client may negotiate with `timeoutMs` in the
 * `pancode/interviews` or `pancode/workerPermissions` opt-in: Node's
 * timer ceiling, the same bound `pancode acp --permission-timeout` takes.
 */
export const ACP_MAX_NEGOTIATED_TIMEOUT_MS = MAX_TIMER_DELAY_MS;
/**
 * `pancode/workerPermissions` asks the host to forward a dispatched worker's
 * permission ask as `session/request_permission`. The client must also name the
 * notification it takes a withdrawn ask on, because the wire has no way to cancel
 * one request: an ask the worker already gave up on would otherwise sit on the
 * client and refuse the next real approval.
 */
export const ACP_WORKER_PERMISSIONS_META_KEY = "pancode/workerPermissions";
export const ACP_OPT_INS_META_KEY = "pancode/optIns";
export const ACP_PERMISSION_WITHDRAW_METHOD = "_pancode/permission/withdraw";
/** Provenance a forwarded worker ask carries beside the decision facts. */
export const ACP_WORKER_ASK_META_KEY = "pancode/workerAsk";
/**
 * `{version: 1, requestId}` on a main-session `session/request_permission`,
 * sent only to a client that opted into `pancode/workerPermissions`. The
 * withdraw notification names this `requestId` when the host abandons the ask
 * (its window closed, the prompt was cancelled, or the call was settled
 * elsewhere), so the client can close the card it still shows.
 */
export const ACP_PERMISSION_ASK_META_KEY = "pancode/permissionAsk";

/**
 * Every other `_pancode/*` method, notification and `_meta` key. The feature
 * modules re-export the names they own, so a client in another process (the GUI
 * server and its browser bundle) can import this leaf alone and never spell a
 * wire name of its own.
 */
export const ACP_ERROR_META_KEY = "pancode/error";
export const ACP_REPLAY_META_KEY = "pancode/replay";
export const ACP_NOTICE_META_KEY = "pancode/notice";
/** The heading of a `user_message_chunk` PanCode sent by itself (a loop, mail, ended background work), live and replayed. */
export const ACP_SELF_SENT_META_KEY = "pancode/selfSent";
/** `{ open }` on `session_info_update`: brackets a turn PanCode started with no job record to carry `turn` (mail, ended background work). */
export const ACP_SELF_TURN_META_KEY = "pancode/selfTurn";
/** The same bracket stands around a turn a person started without a prompt: a shared result, an attached terminal's message. */
export interface AcpSelfTurn {
	open: boolean;
	/** On the closing one, how a turn that did not end normally ended: stopped, or the error a prompt would be answered with. */
	cancelled?: true;
	error?: AcpJsonRpcFailure["error"];
}
export const ACP_EGGS_META_KEY = "pancode/eggs";
/** `{ state }` of the always-on memory guardian, pushed on `session_info_update` when it changes. */
export const ACP_MEMORY_META_KEY = "pancode/memory";
/**
 * Beside `_meta["pancode/notice"]` on the chunk that reports an operator
 * memory capture ("remember that ...", `# ...`, `/remember`):
 * `{ version: 1, captureId, action: "remembered" | "forgot" | "undone" | "refused", scope?: "session" | "project" | "global", kind?, text }`.
 * A client draws the chip from it; its actions are `remember scope <scope> <captureId>` and `remember undo <captureId>`
 * through `_pancode/commands/invoke`.
 */
export const ACP_MEMORY_CAPTURE_META_KEY = "pancode/memoryCapture";
export const ACP_TURN_META_KEY = "pancode/turn";
/**
 * `{ durationMs }` on a terminal `tool_call_update`: the engine's own span for
 * the call, admission wait excluded, live and on replay when the ledger
 * recorded it. Purely additive: a client that does not read it sees exactly
 * the frames it saw before.
 */
export const ACP_TOOL_TIMING_META_KEY = "pancode/toolTiming";
export const ACP_TRUNCATED_META_KEY = "pancode/truncated";
export const ACP_TOOLS_META_KEY = "pancode/tools";
export const ACP_RUN_RESULT_META_KEY = "pancode/runResult";
export const ACP_DISPATCH_PLAN_META_KEY = "pancode/dispatchPlan";
export const ACP_WORKSPACE_META_KEY = "pancode/workspace";
export const ACP_PLAN_META_KEY = "pancode/plan";
export const ACP_TRUST_META_KEY = "pancode/trust";
/**
 * A session cost ceiling stop. It rides on the `agent_message_chunk` that
 * carries the stop's notice text, live while the prompt waits and again on
 * replay, so a client can offer the raise instead of showing a silent turn (#424).
 */
export const ACP_BUDGET_META_KEY = "pancode/budget";
/**
 * A client's enforced capability ceiling: `params._meta` on `session/new` (the
 * whole session) and `session/prompt` (that prompt), echoed as applied on both
 * responses. It only narrows the limits the operator started `acp` with.
 */
export const ACP_CEILING_META_KEY = "pancode/ceiling";
/** Every field a client ceiling may carry; any other key refuses the request. */
export const ACP_CEILING_FIELDS = ["allowedTools", "delegatedTools", "delegation", "readOnly"] as const;
export const ACP_SESSION_TRUST_METHOD = "_pancode/session/trust";
export const ACP_SESSION_LABEL_METHOD = "_pancode/session/label";
export const ACP_SESSION_LIST_METHOD = "session/list";
export const ACP_SETTINGS_META_KEY = "pancode/settings";
export const ACP_SETTINGS_GET_SAFE_METHOD = "_pancode/settings/get_safe";
export const ACP_SETTINGS_PATCH_SAFE_METHOD = "_pancode/settings/patch_safe";
export const ACP_ROUTES_META_KEY = "pancode/routes";
export const ACP_ROUTES_GET_METHOD = "_pancode/routes/get";
export const ACP_ROUTES_SET_METHOD = "_pancode/routes/set";
export const ACP_CONNECTIONS_META_KEY = "pancode/connections";
export const ACP_CONNECTIONS_LIST_METHOD = "_pancode/connections/list";
export const ACP_CONNECTIONS_PROBE_METHOD = "_pancode/connections/probe";
/** Shared ordered model picker rows for every surface (#61). */
export const ACP_MODELS_LIST_METHOD = "_pancode/models/list";
export const ACP_STEERING_META_KEY = "pancode/steering";
export const ACP_SESSION_STEER_METHOD = "_pancode/session/steer";
export const ACP_SESSION_QUEUE_METHOD = "_pancode/session/queue";
export const ACP_SESSION_QUEUE_CLEAR_METHOD = "_pancode/session/queue_clear";
export const ACP_SESSION_INTERRUPT_METHOD = "_pancode/session/interrupt";
export const ACP_DISPATCH_STEER_METHOD = "_pancode/dispatch/steer";
export const ACP_QUEUE_META_KEY = "pancode/queue";
export const ACP_QUEUE_EDIT_METHOD = "_pancode/session/queue_edit";
export const ACP_QUEUE_CHANGED_NOTIFICATION = "_pancode/session/queue_changed";
export const ACP_SHELL_META_KEY = "pancode/shell";
export const ACP_SESSION_SHELL_METHOD = "_pancode/session/shell";
export const ACP_EVENTS_META_KEY = "pancode/events";
export const ACP_EVENT_NOTIFICATION = "_pancode/event";
export const ACP_BOARD_META_KEY = "pancode/board";
export const ACP_BOARD_METHOD = "_pancode/session/board";
export const ACP_DECISION_SUPERSEDE_METHOD = "_pancode/decisions/supersede";
export const ACP_MEMORY_PROPOSE_METHOD = "_pancode/memory/propose";
export const ACP_BRANCHES_META_KEY = "pancode/branches";
export const ACP_SESSION_TREE_METHOD = "_pancode/session/tree";
export const ACP_SESSION_SWITCH_TURN_METHOD = "_pancode/session/switch_turn";
export const ACP_SESSION_FORK_METHOD = "_pancode/session/fork";
/** The session's model choices, for a client that picks the model through {@link ACP_SESSION_SET_MODEL_METHOD}. */
export const ACP_MODELS_META_KEY = "pancode/models";
export const ACP_SESSION_SET_MODEL_METHOD = "_pancode/session/set_model";
/** The supported model's thinking levels on a `model` config option value. */
export const ACP_THINKING_LEVELS_META_KEY = "pancode/thinkingLevels";
/** `session/cancel` as a request, for a client that waits for the stop to be acknowledged. */
export const ACP_SESSION_CANCEL_METHOD = "_pancode/session/cancel";
export const ACP_SNAPSHOTS_META_KEY = "pancode/snapshots";
export const ACP_SNAPSHOTS_LIST_METHOD = "_pancode/session/snapshots";
export const ACP_SNAPSHOT_PREVIEW_METHOD = "_pancode/session/snapshot_preview";
export const ACP_SNAPSHOT_RESTORE_METHOD = "_pancode/session/snapshot_restore";
export const ACP_HANDOFF_META_KEY = "pancode/handoff";
export const ACP_HANDOFF_PREPARE_METHOD = "_pancode/session/handoff/prepare";
export const ACP_HANDOFF_COMMIT_METHOD = "_pancode/session/handoff/commit";
export const ACP_HANDOFF_CANCEL_METHOD = "_pancode/session/handoff/cancel";
export const ACP_JOBS_META_KEY = "pancode/jobs";
export const ACP_JOBS_LIST_METHOD = "_pancode/jobs/list";
export const ACP_FLEET_META_KEY = "pancode/fleet";
export const ACP_FLEET_PREVIEW_METHOD = "_pancode/fleet/preview";
export const ACP_FLEET_RUN_METHOD = "_pancode/fleet/run";
/** `_pancode/collectives/*`: read-only audience-scoped collectives views and wake notice (spec 8, 13 V3). */
export const ACP_COLLECTIVES_META_KEY = "pancode/collectives";
export const ACP_COLLECTIVES_SNAPSHOT_METHOD = "_pancode/collectives/snapshot";
export const ACP_COLLECTIVES_DELTAS_METHOD = "_pancode/collectives/deltas";
export const ACP_COLLECTIVES_FOLLOW_METHOD = "_pancode/collectives/follow";
export const ACP_COLLECTIVES_UPDATE_NOTIFICATION = "_pancode/collectives/updated";
export const ACP_CONTEXT_META_KEY = "pancode/context";
export const ACP_CONTEXT_LEDGER_METHOD = "_pancode/context/ledger";
export const ACP_ARTIFACTS_META_KEY = "pancode/artifacts";
export const ACP_ARTIFACTS_LIST_METHOD = "_pancode/artifacts/list";
export const ACP_ARTIFACTS_READ_METHOD = "_pancode/artifacts/read";
export const ACP_EXTENSIONS_META_KEY = "pancode/extensions";
export const ACP_EXTENSIONS_LIST_METHOD = "_pancode/extensions/list";
export const ACP_EXTENSIONS_RELOAD_METHOD = "_pancode/extensions/reload";
export const ACP_HUB_META_KEY = "pancode/hub";
export const ACP_HUB_RELOAD_METHOD = "_pancode/hub/reload";
export const ACP_ASIDE_META_KEY = "pancode/aside";
export const ACP_ASIDE_ASK_METHOD = "_pancode/aside/ask";
export const ACP_ASIDE_DRAFT_METHOD = "_pancode/aside/draft";
export const ACP_ASIDE_CANCEL_METHOD = "_pancode/aside/cancel";
/** `_pancode/telemetry/*`: the telemetry read model's DTOs, every quantity `{fact, display, ref}` (#434 §11.3). */
export const ACP_TELEMETRY_META_KEY = "pancode/telemetry";
export const ACP_TELEMETRY_METHODS = {
	session: "_pancode/telemetry/session",
	calls: "_pancode/telemetry/calls",
	cost: "_pancode/telemetry/cost",
	cache: "_pancode/telemetry/cache",
	timeline: "_pancode/telemetry/timeline",
	run: "_pancode/telemetry/run",
	runs: "_pancode/telemetry/runs",
	quota: "_pancode/telemetry/quota",
	health: "_pancode/telemetry/health",
	whyStopped: "_pancode/telemetry/why_stopped",
	explain: "_pancode/telemetry/explain",
} as const;
/** A coalesced `telemetry_update` notice, at most 10 Hz and never per token; a client re-reads the topics it shows. */
export const ACP_TELEMETRY_UPDATE_NOTIFICATION = "_pancode/telemetry/update";

/** Wire bounds on `_pancode/connections/list` and `_pancode/models/list`: connections, models and picker rows. */
export const ACP_MAX_CONNECTIONS = 64;
export const ACP_CONNECTION_MODEL_LIMIT = 64;
export const ACP_MAX_MODEL_PICKER_ROWS = 4096;
export const ACP_MAX_CONNECTION_ID_BYTES = 128;
export const ACP_MAX_MODEL_ID_BYTES = 256;

/**
 * Wire bounds for one prompt turn (CONTRACT C001 §3). A client renders every
 * frame it receives, so an unbounded one is a denial-of-service on the client
 * and a disclosure surface on the server: `rawInput` for a `write` carries the
 * whole file body and for `bash` the whole command line.
 *
 * Every cap is UTF-8 bytes, which is what the peer's read buffer and any
 * intermediary actually spend. `String.length` counts UTF-16 code units, so
 * measuring with it let a chunk of CJK text reach three times its stated bound
 * and a chunk of emoji twice.
 */
export const ACP_MAX_STRING_BYTES = 4096;
export const ACP_MAX_RAW_RECORD_BYTES = 32768;
export const ACP_MAX_CHUNK_BYTES = 16384;

/**
 * The one raw-record string the generic 4 KiB cap actively harmed. `edit` and
 * `write` put a rendered unified diff on `details.diff`, already capped by the
 * engine's own `MAX_DIFF_BYTES` (32 KiB, `src/tools/edit-diff.ts`). At four
 * context lines and roughly 60 bytes a line, 4 KiB is about 65 diff lines, so a
 * multi-hunk refactor arrived cut mid-hunk and a client could not tell a
 * truncated hunk from a hunk that ended there.
 *
 * It sits below {@link ACP_MAX_RAW_RECORD_BYTES} rather than at it because the
 * record cap elides the WHOLE record when it trips: a diff sized at exactly the
 * record bound would serialize past it once JSON escaping and the rest of the
 * result are counted, and the client would have received `{truncated:true}`
 * instead of the 4 KiB it used to get. The reserve is one
 * {@link ACP_MAX_STRING_BYTES} budget for everything else in the record.
 */
export const ACP_MAX_RAW_DIFF_BYTES = ACP_MAX_RAW_RECORD_BYTES - ACP_MAX_STRING_BYTES;

/**
 * Per-call ceiling on non-terminal tool-progress frames. The tool's own
 * throttle bounds the rate, not the total: a build that prints for ten minutes
 * is a bounded stream of unbounded length, and a client holding per-call state
 * has to be told where the stream stops.
 */
export const ACP_MAX_TOOL_PROGRESS_FRAMES_PER_CALL = 64;

/**
 * Floor between two progress frames for one call, on top of the 100 ms throttle
 * `src/core/bash-exec.ts` already applies upstream. The upstream throttle is a
 * rendering budget for a terminal that redraws in place; a JSON-RPC peer pays
 * serialization and a full segment re-render per frame, so the wire gets its
 * own, slower floor.
 */
export const ACP_MIN_TOOL_PROGRESS_INTERVAL_MS = 250;

/**
 * Upper bound on a `toolCallId` this server puts on the wire, in UTF-8 bytes
 * (CONTRACT C001 §3). Identity is one call per id in both directions: an engine
 * id over this bound, missing, or already claimed by another call this turn
 * travels under a `pancode-tool-<n>` alias, and an engine id starting a second call
 * mints a fresh alias rather than reusing the first call's wire id. A permission
 * request binds only to an id the client already received a `tool_call` for and
 * has not yet seen finish; nothing is minted on that path.
 */
export const ACP_MAX_TOOL_CALL_ID_BYTES = 128;

/** ACP v1 `ToolKind` closed enum (schema v1.23.0). */
export type AcpToolKind =
	| "read"
	| "edit"
	| "delete"
	| "move"
	| "search"
	| "execute"
	| "think"
	| "fetch"
	| "switch_mode"
	| "other";

/** ACP v1 `ToolCallStatus` closed enum (schema v1.23.0). */
/**
 * A tool call status PanCode sends, held to the pinned upstream v1 list: v1 has no `cancelled`, so a cancelled call
 * goes out as `failed` with the reason in its content.
 */
export type AcpToolCallStatus = (typeof ACP_V1_TOOL_CALL_STATUSES)[number];

interface AcpJsonRpcRequest {
	jsonrpc: "2.0";
	id: string | number;
	method: string;
	params?: unknown;
}

interface AcpJsonRpcNotification {
	jsonrpc: "2.0";
	method: string;
	params?: unknown;
}

export interface AcpJsonRpcSuccess {
	jsonrpc: "2.0";
	id: string | number;
	result: unknown;
}

export interface AcpJsonRpcFailure {
	jsonrpc: "2.0";
	id: string | number | null;
	error: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export type AcpJsonRpcMessage = AcpJsonRpcRequest | AcpJsonRpcNotification | AcpJsonRpcSuccess | AcpJsonRpcFailure;

interface AcpImplementationInfo {
	name?: string;
	title?: string;
	version?: string;
}

interface AcpAuthMethod {
	id: string;
	name: string;
	description?: string;
	type: "agent" | "terminal";
	args?: string[];
	env?: Record<string, string>;
}

export interface AcpInitializeResponse {
	protocolVersion: number;
	agentCapabilities?: Record<string, unknown>;
	agentInfo?: AcpImplementationInfo;
	authMethods?: AcpAuthMethod[];
}

/** ACP v1 `ToolCallLocation` (schema v1.23.0). */
export interface AcpToolCallLocation {
	/** The file path being accessed or modified. */
	path: string;
	/** Optional zero-based line number within the file. */
	line?: number | null;
	/** ACP extension point. */
	_meta?: unknown;
}

export interface AcpToolCallUpdate {
	sessionUpdate?: "tool_call" | "tool_call_update";
	toolCallId?: string;
	title?: string;
	kind?: string;
	status?: "pending" | "in_progress" | "completed" | "failed" | "cancelled" | string;
	content?: unknown;
	locations?: AcpToolCallLocation[] | null;
	rawInput?: Record<string, unknown>;
	rawOutput?: Record<string, unknown>;
}

export interface AcpSessionUpdateParams {
	sessionId?: string;
	update?: Record<string, unknown>;
	/** Namespaced extension slot; carries replay and agent-attribution metadata. */
	_meta?: Record<string, unknown>;
}

type AcpPermissionOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;

export interface AcpPermissionOption {
	optionId: string;
	name?: string;
	kind: AcpPermissionOptionKind;
}

export interface AcpRequestPermissionParams {
	sessionId?: string;
	toolCall?: AcpToolCallUpdate;
	options?: AcpPermissionOption[];
}

type AcpPermissionOutcome = { outcome: "selected"; optionId: string } | { outcome: "cancelled" };

export interface AcpRequestPermissionResponse {
	outcome: AcpPermissionOutcome;
}

export interface AcpPromptResponse {
	stopReason?: string;
	usage?: unknown;
	tokenUsage?: unknown;
	_meta?: unknown;
}

/* -------------------------------------------------------------------------- */
/* Extension wire shapes                                                       */
/* -------------------------------------------------------------------------- */

/**
 * Shapes a client in another process validates at runtime are TypeBox schemas,
 * declared here once with their static type. The server builds its payloads
 * against the static type and the client checks the same schema, so the two
 * sides cannot drift. Every schema is closed: a client that runs `Value.Clean`
 * first reads a newer engine's extra fields as absent instead of invalid.
 */
export const closed = { additionalProperties: false };
export const wireMethod = Type.String({ maxLength: 128 });

/** A wire value as the server holds it: its constant tables are readonly and serialize the same. */
export type AcpWire<T> =
	T extends ReadonlyArray<infer E>
		? ReadonlyArray<AcpWire<E>>
		: T extends object
			? { readonly [K in keyof T]: AcpWire<T[K]> }
			: T;

export const noControls = "^[^\\u0000-\\u001f\\u007f]+$";

/**
 * The admission reasons this server puts on the wire (CONTRACT C001 §4). The
 * engine's runtime-resolution diagnostics are a larger and faster-moving set
 * (`runtime-connection-unsupported`, `runtime-use-unsupported`,
 * `required-capability-missing`, …), and a client cannot branch on codes the
 * profile never promised, so anything outside this set is reported as
 * `admission-failed` rather than leaking an engine-internal identifier.
 */
export const ACP_ADMISSION_REASONS = [
	"orchestrator-not-configured",
	"connection-unknown",
	"connection-not-configured",
	"connection-not-found",
	"runtime-not-registered",
	"model-not-configured",
	"chat-unsupported",
	"streaming-unsupported",
	"context-window-exceeded",
	"handoff-skill-refused",
	"skill-not-installed",
	"admission-failed",
] as const;
export type AcpAdmissionReason = (typeof ACP_ADMISSION_REASONS)[number];

/** A separately installed runtime component, named by its `pancode programs install` id. */
export const AcpRuntimeComponent = Type.Union([Type.Literal("copilot-sdk"), Type.Literal("claude-sdk")]);

/** Which ACP tool kinds ask for `session/request_permission` at this session's autonomy. */
export interface AcpSessionPermissionPolicy {
	askingToolKinds: ReadonlyArray<AcpToolKind>;
	workspaceWritesRunUnasked: boolean;
}

/** `_meta["pancode/session"]` on a `session/new`, `session/load`, `session/resume`, fork or handoff result. */
export interface AcpSessionResultMeta {
	sessionId: string;
	connection: string | null;
	model: string | null;
	autonomy: string;
	permissions: AcpSessionPermissionPolicy;
	createdAt: string;
	resumed: boolean;
	replayed?: { turns: number; truncated: boolean };
}

export const sessionId = Type.String({ minLength: 1, maxLength: 128 });
export const queuedKind = Type.Union([Type.Literal("steer"), Type.Literal("follow-up")]);

export const AcpEmptyResult = Type.Object({}, closed);
export type AcpEmptyResult = Static<typeof AcpEmptyResult>;

export interface AcpErrorDetail {
	code: string;
	/** The session a -32002 refusal names; ACP carries it as `data.sessionId`, outside `_meta`. */
	sessionId?: string;
	reason?: string;
	/** A turn that failed before the model call: the failure's stage (`auth`, `admission`, `transport`, `provider`). */
	stage?: string;
	/** With `stage`: the failure's fixed error class word, never provider text. */
	errorClass?: string;
	/** With reason `component-missing`: the `pancode programs install` id the turn's runtime needs. */
	component?: Static<typeof AcpRuntimeComponent>;
	supported?: number[];
	modelSelection?: {
		code: "model_not_declared";
		connectionId: string | null;
		requestedModel: string | null;
		availableModels: string[];
		remedy: string;
	};
}

/**
 * `_meta["pancode/usage"]`: the prompt's operator turns, their workers included, and the session's whole spend, as
 * read-model quantities: each a fact or fact sum beside its canonical display and ref (#434). No plain number stands
 * in for a quantity, so an unknown or partial count never reaches a client as a zero.
 */
const SessionUsageQuantitiesSchema = Type.Object(
	{
		input: QuantitySchema,
		output: QuantitySchema,
		cacheRead: QuantitySchema,
		cacheWrite: QuantitySchema,
		reasoning: QuantitySchema,
		total: QuantitySchema,
		usd: QuantitySchema,
		calls: QuantitySchema,
	},
	closed,
);
export const AcpUsageMetaSchema = Type.Object(
	{
		quantities: Type.Optional(TurnQuantitiesSchema),
		session: Type.Optional(
			Type.Object({ quantities: SessionUsageQuantitiesSchema, pricedBy: PricedByCountsSchema }, closed),
		),
	},
	closed,
);
export type AcpUsageMeta = Static<typeof AcpUsageMetaSchema>;
/** One display string per quantity an object schema names, in its order. */
function displaysOf(schema: { properties: Record<string, unknown> }) {
	return Type.Object(Object.fromEntries(Object.keys(schema.properties).map((key) => [key, Type.String()])), closed);
}
const TurnUsageDisplaysSchema = displaysOf(TurnQuantitiesSchema);
const SessionUsageDisplaysSchema = displaysOf(SessionUsageQuantitiesSchema);
/**
 * `_meta["pancode/usage"]` unless the client asked for the full form: each quantity as the read model's display of
 * it, which words an unknown or partial count, so it still never reads as zero. A client that sends
 * `clientCapabilities._meta[ACP_USAGE_META_KEY] = {version: 1}` receives {@link AcpUsageMetaSchema} instead.
 */
export const AcpCompactUsageMetaSchema = Type.Object(
	{
		quantities: Type.Optional(TurnUsageDisplaysSchema),
		session: Type.Optional(Type.Object({ quantities: SessionUsageDisplaysSchema }, closed)),
	},
	closed,
);
export type AcpCompactUsageMeta = Static<typeof AcpCompactUsageMetaSchema>;
export const AcpTurnMetaSchema = Type.Object(
	{
		model: Type.Optional(Type.String({ maxLength: ACP_MAX_MODEL_ID_BYTES })),
		connection: Type.Optional(Type.String({ maxLength: ACP_MAX_CONNECTION_ID_BYTES })),
		ttftMs: Type.Optional(Type.Number({ minimum: 0 })),
		outputTokensPerSecond: Type.Optional(Type.Number({ minimum: 0 })),
		noAnswer: Type.Optional(TurnNoAnswerCause),
	},
	closed,
);
export const AcpInitializeResultSchema = Type.Object(
	{ protocolVersion: Type.Literal(1) },
	{ additionalProperties: true },
);
export const AcpSessionIdentitySchema = Type.Object({ sessionId }, { additionalProperties: true });
const attachId = Type.String({ minLength: 1, maxLength: 128 });
const attachNonNegInt = Type.Integer({ minimum: 0 });

const AcpAttachBlockSchema = Type.Union([
	Type.Object({ kind: Type.Literal("request"), text: Type.String(), heading: Type.Optional(Type.String()) }, closed),
	Type.Object(
		{
			kind: Type.Literal("response"),
			text: Type.String(),
			reasoning: Type.Boolean(),
			model: Type.Union([Type.String(), Type.Null()]),
		},
		closed,
	),
	Type.Object(
		{ kind: Type.Literal("tool"), name: Type.String(), args: Type.String(), viaGateway: Type.Boolean() },
		closed,
	),
	Type.Object(
		{
			kind: Type.Literal("result"),
			name: Type.String(),
			text: Type.String(),
			failed: Type.Boolean(),
			viaGateway: Type.Boolean(),
		},
		closed,
	),
	Type.Object({ kind: Type.Literal("note"), title: Type.String(), text: Type.String() }, closed),
]);
export type AcpAttachBlock = Static<typeof AcpAttachBlockSchema>;

const AcpAttachKeyedBlockSchema = Type.Object(
	{ key: Type.String({ minLength: 1, maxLength: 256 }), block: AcpAttachBlockSchema },
	closed,
);
export type AcpAttachKeyedBlock = Static<typeof AcpAttachKeyedBlockSchema>;

const AcpAttachStatusSchema = Type.Object(
	{
		phase: Type.String({ minLength: 1, maxLength: 64 }),
		turnId: Type.Optional(Type.Union([Type.String({ maxLength: 128 }), Type.Null()])),
		leafTurnId: Type.Optional(Type.Union([Type.String({ maxLength: 128 }), Type.Null()])),
	},
	closed,
);
export type AcpAttachStatus = Static<typeof AcpAttachStatusSchema>;

const AcpAttachApprovalSchema = Type.Object(
	{
		requestId: attachId,
		tool: attachId,
		actionClass: attachId,
		origin: Type.Union([
			Type.Object({ kind: Type.Literal("main") }, closed),
			Type.Object({ kind: Type.Literal("worker"), agentId: Type.String(), runId: Type.String() }, closed),
		]),
		reason: Type.String(),
		target: Type.Optional(Type.String()),
		consequence: Type.Optional(Type.Array(Type.String())),
		mutation: Type.Optional(
			Type.Object(
				{
					kind: Type.Union([Type.Literal("write"), Type.Literal("edit")]),
					bytes: attachNonNegInt,
					replacements: attachNonNegInt,
					digest: Type.String(),
				},
				closed,
			),
		),
	},
	closed,
);
export type AcpAttachApproval = Static<typeof AcpAttachApprovalSchema>;

const AcpAttachQuestionSchema = Type.Object(
	{
		requestId: attachId,
		questions: Type.Array(
			Type.Object(
				{
					question: Type.String(),
					header: Type.Optional(Type.String()),
					options: Type.Optional(
						Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }, closed)),
					),
					allowFreeText: Type.Boolean(),
					multiSelect: Type.Optional(Type.Boolean()),
				},
				closed,
			),
		),
	},
	closed,
);
export type AcpAttachQuestion = Static<typeof AcpAttachQuestionSchema>;

const AcpSessionControlLinkSchema = Type.Object(
	{
		linkId: attachId,
		principalId: Type.String({ minLength: 1, maxLength: 128 }),
		principalKind: Type.Union([Type.Literal("human"), Type.Literal("panos-agent"), Type.Literal("headless-job")]),
		surface: Type.Union([
			Type.Literal("tui"),
			Type.Literal("attach"),
			Type.Literal("acp"),
			Type.Literal("gui"),
			Type.Literal("headless"),
			Type.Literal("voice"),
		]),
		label: Type.Optional(Type.String({ maxLength: 80 })),
		isOwner: Type.Boolean(),
		inputEligible: Type.Boolean(),
		canApprove: Type.Boolean(),
		canAnswerOperatorOnly: Type.Boolean(),
		canRescueHeadless: Type.Boolean(),
		canStop: Type.Boolean(),
		holdsInput: Type.Boolean(),
	},
	closed,
);
export type AcpSessionControlLink = Static<typeof AcpSessionControlLinkSchema>;

const AcpSessionControlPermissionsSchema = Type.Object(
	{
		input: Type.Boolean(),
		steer: Type.Boolean(),
		interrupt: Type.Boolean(),
		answerQuestion: Type.Boolean(),
		approve: Type.Boolean(),
		handover: Type.Boolean(),
		reclaim: Type.Boolean(),
		stop: Type.Boolean(),
	},
	closed,
);

export const AcpSessionControlViewSchema = Type.Object(
	{
		seq: attachNonNegInt,
		sessionId,
		mode: Type.Union([Type.Literal("interactive"), Type.Literal("ended")]),
		work: Type.Union([Type.Literal("idle"), Type.Literal("running"), Type.Literal("waiting-decision")]),
		grantState: Type.Union([Type.Literal("held"), Type.Literal("reserved"), Type.Literal("ended")]),
		holder: Type.Union([AcpSessionControlLinkSchema, Type.Null()]),
		lostHolderPrincipalId: Type.Union([Type.String({ minLength: 1, maxLength: 128 }), Type.Null()]),
		you: Type.Union([AcpSessionControlLinkSchema, Type.Null()]),
		yourGrantId: Type.Optional(attachId),
		links: Type.Array(AcpSessionControlLinkSchema, { maxItems: 64 }),
		transferTargets: Type.Array(attachId, { maxItems: 64 }),
		permitted: AcpSessionControlPermissionsSchema,
	},
	closed,
);
export type AcpSessionControlView = Static<typeof AcpSessionControlViewSchema>;

/** Project a readonly host `SessionControlView` onto the mutable wire schema shape. */
export function toWireControlView(view: SessionControlView): AcpSessionControlView {
	return {
		...view,
		links: view.links.map((link) => ({ ...link })),
		transferTargets: [...view.transferTargets],
		...(view.holder !== null ? { holder: { ...view.holder } } : { holder: null }),
		...(view.you !== null ? { you: { ...view.you } } : { you: null }),
		permitted: { ...view.permitted },
	};
}

export const AcpControlStateResultSchema = Type.Object(
	{
		control: AcpSessionControlViewSchema,
		grantId: Type.Optional(Type.Union([attachId, Type.Null()])),
		ownerToken: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	closed,
);
export type AcpControlStateResult = Static<typeof AcpControlStateResultSchema>;

export const AcpControlLinkOpenResultSchema = Type.Object(
	{
		linkId: attachId,
		control: AcpSessionControlViewSchema,
	},
	closed,
);
export type AcpControlLinkOpenResult = Static<typeof AcpControlLinkOpenResultSchema>;

export const AcpControlActionResultSchema = Type.Union([
	Type.Object(
		{
			ok: Type.Literal(true),
			control: AcpSessionControlViewSchema,
		},
		closed,
	),
	Type.Object(
		{
			ok: Type.Literal(false),
			code: Type.String({ minLength: 1, maxLength: 64 }),
			reason: Type.String({ minLength: 1, maxLength: 512 }),
			control: Type.Optional(AcpSessionControlViewSchema),
		},
		closed,
	),
]);
export type AcpControlActionResult = Static<typeof AcpControlActionResultSchema>;

export const AcpControlDecisionResultSchema = Type.Union([
	Type.Object(
		{
			ok: Type.Literal(true),
			control: Type.Optional(AcpSessionControlViewSchema),
		},
		closed,
	),
	Type.Object(
		{
			ok: Type.Literal(false),
			code: Type.String({ minLength: 1, maxLength: 64 }),
			reason: Type.String({ minLength: 1, maxLength: 512 }),
			control: Type.Optional(AcpSessionControlViewSchema),
		},
		closed,
	),
]);
export type AcpControlDecisionResult = Static<typeof AcpControlDecisionResultSchema>;

export const AcpControlUpdateNotificationSchema = Type.Object(
	{
		sessionId,
		control: AcpSessionControlViewSchema,
	},
	closed,
);
export type AcpControlUpdateNotification = Static<typeof AcpControlUpdateNotificationSchema>;

export const AcpAttachActionResultSchema = Type.Union([
	Type.Object(
		{
			ok: Type.Literal(true),
			detail: Type.String({ maxLength: 512 }),
			requestId: Type.Optional(attachId),
			control: Type.Optional(AcpSessionControlViewSchema),
		},
		closed,
	),
	Type.Object(
		{
			ok: Type.Literal(false),
			code: Type.String({ minLength: 1, maxLength: 64 }),
			reason: Type.String({ minLength: 1, maxLength: 512 }),
			control: Type.Optional(AcpSessionControlViewSchema),
		},
		closed,
	),
]);
export type AcpAttachActionResult = Static<typeof AcpAttachActionResultSchema>;

export const AcpAttachJoinResultSchema = Type.Object(
	{
		watchId: attachId,
		sessionId,
		clientId: Type.String({ minLength: 1, maxLength: 64 }),
		linkId: Type.Optional(attachId),
		role: Type.Union([Type.Literal("observer"), Type.Literal("approver"), Type.Literal("pair")]),
		owner: Type.Object(
			{
				pid: Type.Integer({ minimum: 1 }),
				host: Type.String({ minLength: 1, maxLength: 255 }),
				surface: Type.String({ minLength: 1, maxLength: 32 }),
				startedAt: Type.String({ minLength: 1, maxLength: 64 }),
			},
			closed,
		),
		snapshot: Type.Object(
			{
				blocks: Type.Array(AcpAttachKeyedBlockSchema, { maxItems: 200 }),
				omitted: attachNonNegInt,
				status: AcpAttachStatusSchema,
				pendingApprovals: Type.Array(AcpAttachApprovalSchema, { maxItems: 32 }),
				pendingQuestions: Type.Array(AcpAttachQuestionSchema, { maxItems: 32 }),
				control: Type.Optional(AcpSessionControlViewSchema),
			},
			closed,
		),
	},
	closed,
);
export type AcpAttachJoinResult = Static<typeof AcpAttachJoinResultSchema>;
export type AcpAttachLeaveResult = { left: boolean };

const AcpAttachEventSchema = Type.Union([
	Type.Object(
		{ type: Type.Literal("block"), key: Type.String({ minLength: 1, maxLength: 256 }), block: AcpAttachBlockSchema },
		closed,
	),
	Type.Object(
		{
			type: Type.Literal("replay"),
			blocks: Type.Array(AcpAttachKeyedBlockSchema, { maxItems: 200 }),
			omitted: attachNonNegInt,
		},
		closed,
	),
	Type.Object({ type: Type.Literal("status"), status: AcpAttachStatusSchema }, closed),
	Type.Object({ type: Type.Literal("approval.open"), request: AcpAttachApprovalSchema }, closed),
	Type.Object(
		{
			type: Type.Literal("approval.closed"),
			requestId: attachId,
			status: Type.Union([Type.Literal("granted"), Type.Literal("denied"), Type.Literal("expired")]),
			decidedBy: Type.Optional(Type.String()),
		},
		closed,
	),
	Type.Object({ type: Type.Literal("question.open"), request: AcpAttachQuestionSchema }, closed),
	Type.Object(
		{
			type: Type.Literal("question.closed"),
			requestId: attachId,
			status: Type.Union([Type.Literal("answered"), Type.Literal("cancelled"), Type.Literal("expired")]),
			answeredBy: Type.Optional(Type.String()),
		},
		closed,
	),
	Type.Object(
		{
			type: Type.Literal("event"),
			kind: Type.Union([Type.Literal("run.completed"), Type.Literal("run.failed"), Type.Literal("job.changed")]),
			payload: Type.Record(Type.String(), Type.Unknown()),
		},
		closed,
	),
	Type.Object({ type: Type.Literal("control"), control: AcpSessionControlViewSchema }, closed),
	Type.Object(
		{ type: Type.Literal("detached"), reason: Type.String({ maxLength: 512 }), ownerStopped: Type.Boolean() },
		closed,
	),
]);
export type AcpAttachEvent = Static<typeof AcpAttachEventSchema>;

export const AcpAttachUpdateNotificationSchema = Type.Object(
	{ watchId: attachId, sessionId, event: AcpAttachEventSchema },
	closed,
);
export type AcpAttachUpdateNotification = Static<typeof AcpAttachUpdateNotificationSchema>;

export const AcpPromptResultSchema = Type.Object(
	{
		stopReason: Type.Union([
			Type.Literal("end_turn"),
			Type.Literal("cancelled"),
			Type.Literal("max_tokens"),
			Type.Literal("max_turn_requests"),
			Type.Literal("refusal"),
		]),
		_meta: Type.Object(
			{
				[ACP_USAGE_META_KEY]: Type.Union([AcpUsageMetaSchema, AcpCompactUsageMetaSchema]),
				[ACP_TURN_META_KEY]: Type.Optional(AcpTurnMetaSchema),
			},
			{ additionalProperties: true },
		),
	},
	{ additionalProperties: true },
);
