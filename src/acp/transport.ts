// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { performance } from "node:perf_hooks";
import type { Readable, Writable } from "node:stream";
import {
	gitCommitAttributionEnabled,
	reportCommitAttributionDiagnostic,
	withManagedGitCommitAttributionEnvironment,
} from "../core/git-commit-attribution.js";
import { incompleteInstallationAcpAdvice } from "../core/incomplete-installation.js";
import { buildSafeToolEnv } from "../core/safe-exec.js";
import { configuredCommandLaunch } from "../core/self-update.js";
import { MAX_TIMER_DELAY_MS } from "../core/timers.js";
import { isRecord } from "../core/type-guards.js";
import { killWin32ProcessTree, win32TreeAlive } from "../core/win32-taskkill.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import {
	ACP_INTERNAL_ERROR_MESSAGE,
	ACP_METHOD_NOT_FOUND_MESSAGE,
	AcpProcessError,
	AcpProtocolError,
	AcpRequestError,
	AcpTimeoutError,
	acpErrorData,
	acpErrorMessage,
	settingsRefusal,
} from "./errors.js";
import type { AcpJsonRpcFailure, AcpJsonRpcMessage, AcpJsonRpcSuccess } from "./types.js";

/**
 * Largest single stdin line this process will buffer, in UTF-8 bytes. A
 * newline-delimited protocol has no other backstop: without a bound, a peer
 * that never sends a newline grows the pending buffer until the process dies.
 * Past the bound the line is discarded up to the next newline, one error frame
 * is emitted, and the channel stays open and parseable.
 */
export const ACP_MAX_INPUT_LINE_BYTES = 1024 * 1024;

/**
 * Maximum queued and sink-held outbound bytes before the transport closes on a
 * stalled output stream. Distinct from {@link ACP_MAX_INPUT_LINE_BYTES}, which
 * bounds a single inbound stdin line: an outbound burst or slow reader holds
 * multiple frames while waiting for `drain`, and only a sink that fails to
 * drain past this ceiling closes the channel.
 */
export const ACP_MAX_OUTPUT_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * Largest single stdout line read from an external ACP child process, in UTF-8
 * bytes. Without a cap, an agent that writes an unterminated stream grows the
 * pending line buffer without bound.
 */
const ACP_MAX_CHILD_STDOUT_LINE_BYTES = 16 * 1024 * 1024;

export const DEFAULT_CANCEL_GRACE_MS = 1_000;
export const DEFAULT_TERMINATION_GRACE_MS = 500;
export const DEFAULT_TERMINATION_WAIT_MS = 2_000;
/**
 * Maximum time after child `exit` to wait for buffered stdout frames to drain
 * when a descendant keeps stdio open and prevents `close` from firing.
 */
const ACP_EXIT_DRAIN_TIMEOUT_MS = 1_000;

/**
 * Cheap guard before the O(n) byte measurement. UTF-8 never spends more than
 * three bytes on one UTF-16 code unit (a surrogate pair is two units and four
 * bytes), so anything at or under a third of the bound cannot exceed it.
 */
function exceedsLineBytes(value: string, maxBytes: number): boolean {
	if (value.length <= maxBytes / 3) return false;
	return Buffer.byteLength(value, "utf8") > maxBytes;
}

function exceedsInputLineBytes(value: string): boolean {
	return exceedsLineBytes(value, ACP_MAX_INPUT_LINE_BYTES);
}

type NotificationHandler = (params: unknown) => void;
type RequestHandler = (params: unknown) => Promise<unknown> | unknown;
/** Stops the work of an in-flight request; true when that request will still answer itself, as a cancelled prompt does. */
type RequestCancelHook = (params: unknown) => boolean;
type StderrHandler = (chunk: string) => void;
type CloseHandler = () => void;

interface PendingRequest {
	resolve(value: unknown): void;
	reject(reason: unknown): void;
	timer?: ReturnType<typeof setTimeout>;
	method: string;
}

export interface AcpJsonRpcTransport {
	readonly closed: boolean;
	readonly pid: number | null;
	/**
	 * Scope owned by this transport's force-termination path. POSIX transports
	 * own a dedicated process group and cover descendants that remain in that
	 * group. Descendants that create a new session/process group are outside the
	 * owned scope. On Windows a signal ends the direct child and all it started,
	 * because an `npx` agent runs below a cmd.exe.
	 */
	readonly terminationScope: AcpTerminationScope;
	request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
	notify(method: string, params?: unknown): void;
	onNotification(method: string, handler: NotificationHandler): () => void;
	onRequest(method: string, handler: RequestHandler): () => void;
	onStderr(handler: StderrHandler): () => void;
	/** Close the JSON-RPC channel cooperatively by ending stdin. Sends no signal. */
	close(): void;
	/** Observe owned process/stdio closure for a bounded interval without signalling. */
	waitForExit(timeoutMs: number): Promise<boolean>;
	/** End the channel and send one SIGTERM without waiting or escalating. */
	terminate(): void;
	/** SIGTERM, bounded grace, SIGKILL fallback, then a bounded exit observation. */
	forceTerminate(): Promise<AcpForceTerminationResult>;
}

type AcpTerminationScope = "process-group" | "child";

export interface AcpForceTerminationResult {
	/** True only when the owned process scope and the direct child's stdio handles were observed closed. */
	exited: boolean;
	/** True when the SIGTERM grace expired and SIGKILL was sent. */
	escalated: boolean;
	/** Exact scope the implementation was able to signal. */
	scope: AcpTerminationScope;
}

/**
 * Per-frame local output-stream handoff result for one-way JSON-RPC notifications.
 * `handedOff: true` proves the local output stream accepted and completed the write
 * callback without error; it is not a remote-client acknowledgement.
 */
export type AcpNotificationHandoff = { handedOff: true } | { handedOff: false; reason: string };

export interface AcpJsonRpcPeerTransport {
	readonly closed: boolean;
	request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
	notify(method: string, params?: unknown): void;
	/** Whether the transport's local output stream can accept a notification right now. */
	canSendNotification?(): boolean;
	/** Send a notification and settle once the frame completes or fails local output handoff. */
	sendNotification?(method: string, params?: unknown, signal?: AbortSignal): Promise<AcpNotificationHandoff>;
	onNotification(method: string, handler: NotificationHandler): () => void;
	onRequest(method: string, handler: RequestHandler): () => void;
	/** How a `$/cancel_request` naming an in-flight `method` request stops it; without one the request answers -32800. */
	onRequestCancel?(method: string, hook: RequestCancelHook): () => void;
	onClose(handler: CloseHandler): () => void;
	close(): void;
}

/**
 * Holds a request until it settles. Settling with `{ result }` answers the request with that result and its handler
 * never runs; throwing answers the error.
 */
export type AcpRequestGate = (method: string, params: unknown) => Promise<{ readonly result: unknown } | undefined>;

/** The server side can hold requests while an ACP workspace graph boots. */
export interface AcpBootablePeerTransport extends AcpJsonRpcPeerTransport {
	setRequestGate(gate: AcpRequestGate | null): void;
	setRequestGuard(guard: ((method: string, params: unknown) => void) | null): void;
	setFallbackRequestHandler(handler: ((method: string, params: unknown) => Promise<unknown>) | null): void;
	invokeRegistered(method: string, params: unknown): Promise<unknown>;
}

/**
 * What a `transformStdout` hook decides for one stdout line: the line to parse
 * as JSON-RPC, a `{ frame }` it already parsed, `null` to drop it, or
 * `{ diagnostic }` to hand its text, redacted and bounded, to the stderr
 * handlers instead of the parser.
 */
type AcpStdoutLineDisposition = string | null | { diagnostic: string } | { frame: Record<string, unknown> };

export interface StdioTransportOptions {
	cwd?: string;
	env?: Record<string, string>;
	/** SIGTERM grace before SIGKILL. Defaults to 500ms. */
	terminationGraceMs?: number;
	/** Maximum post-SIGKILL wait for process/handle closure. Defaults to 2s. */
	terminationWaitMs?: number;
	/**
	 * Let the child outlive this process on Windows, as it does elsewhere. Windows ends an attached child with its
	 * parent, before it sees the closed stdin, so what it ran stays and its session is never ended. It starts without a
	 * console, so set this only for a program that opens no console window of its own.
	 */
	outlivesParent?: boolean;
	/**
	 * Sees each nonblank stdout line before JSON-RPC parsing. A peer that prints
	 * plain text on stdout, such as an OAuth URL, routes it away here: the parser
	 * fails every pending request on a `{`-prefixed line that is not JSON. Unset
	 * means identity; a hook that throws leaves the line as it was.
	 */
	transformStdout?: (line: string) => AcpStdoutLineDisposition;
	/**
	 * Rewrites `session/update` notification params before any handler sees
	 * them, so events and run records carry the rewritten form. Unset means
	 * identity; a hook that throws leaves the params as they were.
	 */
	transformSessionUpdate?: (params: unknown) => unknown;
}

function isJsonRpcId(value: unknown): boolean {
	return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/**
 * A request, notification or response the dispatcher acts on without failing
 * pending requests. A method frame keeps today's id handling, `null` included;
 * a response carries exactly one of `result` and a well-formed `error`.
 */
function isJsonRpcFrame(value: unknown): value is Record<string, unknown> {
	if (!isRecord(value) || value.jsonrpc !== "2.0") return false;
	if (typeof value.method === "string" && value.method.length > 0) {
		return !("id" in value) || value.id === null || isJsonRpcId(value.id);
	}
	if (!("id" in value) || !(value.id === null || isJsonRpcId(value.id))) return false;
	const hasResult = "result" in value;
	const hasError = "error" in value;
	if (hasResult === hasError) return false;
	if (hasResult) return true;
	const error = value.error;
	return isRecord(error) && typeof error.code === "number" && typeof error.message === "string";
}

/**
 * A `transformStdout` for a peer that prints text on stdout: only a well-formed
 * JSON-RPC 2.0 frame reaches the dispatcher, parsed once here from the same
 * trimmed text the unhooked path parses (leading whitespace and BOM removed);
 * any other line, plain text, a `{`-prefixed fragment, or a JSON log record,
 * goes to the stderr handlers as a diagnostic, so no stray line can fail a
 * pending request.
 */
export function routeNonJsonRpcStdout(line: string): AcpStdoutLineDisposition {
	const trimmed = line.trimStart();
	if (!trimmed.startsWith("{")) return { diagnostic: line };
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return { diagnostic: line };
	}
	return isJsonRpcFrame(parsed) ? { frame: parsed } : { diagnostic: line };
}

/** Longest routed diagnostic handed to the stderr handlers, after redaction and marker included. */
const ACP_MAX_DIAGNOSTIC_CHARS = 4096;

/**
 * OAuth authorization codes, device and user codes, and `state` sit in query
 * names the shared secret-name rule leaves alone, since in other text they are
 * ordinary words; on a routed sign-in line they are the credential.
 */
const OAUTH_QUERY_VALUE_RE = /([?&#;](?:code|state|[a-z]+_code)=)[^&#;\s"'<>]+/giu;

/** The head of `value` within `chars` code units, never ending on half a surrogate pair. */
function headWithin(value: string, chars: number): string {
	const head = value.slice(0, Math.max(0, chars));
	const last = head.charCodeAt(head.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? head.slice(0, -1) : head;
}

function redactedDiagnostic(text: string): string {
	const redacted = redactSecretString(text).replace(OAUTH_QUERY_VALUE_RE, "$1[redacted]");
	if (redacted.length <= ACP_MAX_DIAGNOSTIC_CHARS) return redacted;
	// The marker for the whole text is the longest any cut of it can need.
	const longestMarker = `[${redacted.length} chars omitted]`.length;
	const head = headWithin(redacted, ACP_MAX_DIAGNOSTIC_CHARS - longestMarker);
	return `${head}[${redacted.length - head.length} chars omitted]`;
}

/** One shared bound on what a tool update keeps of its `content`, `rawInput` and `rawOutput`. */
interface AcpToolPayloadBudget {
	/** JSON values kept, containers and leaves alike, markers included. */
	maxNodes: number;
	/** UTF-16 code units across every string and record key kept, markers included. */
	maxChars: number;
}

const ACP_TOOL_PAYLOAD_BUDGET: AcpToolPayloadBudget = { maxNodes: 2_000, maxChars: 64 * 1024 };

const TOOL_PAYLOAD_FIELDS = ["content", "rawInput", "rawOutput"] as const;
const FORMATTED_OUTPUT_KEYS = new Set(["formatted_output", "formattedOutput"]);
const OMITTED_KEY = "[omitted]";
const OMITTED_META_KEY = "pancode/omitted";

interface PayloadWalk {
	nodes: number;
	chars: number;
	changed: boolean;
	/** Root nodes held back for the payload fields the walk has not reached yet. */
	reservedNodes: number;
	readonly budget: AcpToolPayloadBudget;
}

function nodeRoom(walk: PayloadWalk): number {
	return walk.budget.maxNodes - walk.reservedNodes - walk.nodes;
}

function charRoom(walk: PayloadWalk): number {
	return walk.budget.maxChars - walk.chars;
}

/**
 * An ACP image block with inline data keeps its shape with `data` emptied and
 * the omission typed under `_meta["pancode/omitted"]`. It stays an image, so
 * a consumer that reads text from tool content finds none in it, as before.
 */
function strippedInlineImage(value: Record<string, unknown>): Record<string, unknown> | null {
	if (value.type !== "image" || typeof value.data !== "string" || value.data.length === 0) return null;
	const meta = isRecord(value._meta) ? value._meta : {};
	const omitted = {
		kind: "image",
		...(typeof value.mimeType === "string" ? { mimeType: headWithin(value.mimeType, 64) } : {}),
		chars: value.data.length,
	};
	return { ...value, data: "", _meta: { ...meta, [OMITTED_META_KEY]: omitted } };
}

/** A `formatted_output` string that repeats a sibling string field of the same record. */
function duplicateFormattedOutput(record: Record<string, unknown>, key: string, value: unknown): boolean {
	if (!FORMATTED_OUTPUT_KEYS.has(key) || typeof value !== "string") return false;
	const text = value.trim();
	return Object.entries(record).some(
		([other, sibling]) => other !== key && typeof sibling === "string" && sibling.trim() === text,
	);
}

/**
 * A string kept whole when it fits; otherwise its head plus a marker that fit
 * the remaining characters together, or an empty string when even the marker
 * does not fit.
 */
function boundPayloadString(value: string, walk: PayloadWalk): string {
	const room = charRoom(walk);
	if (value.length <= room) {
		walk.chars += value.length;
		return value;
	}
	walk.changed = true;
	// The marker for the whole string is the longest any cut of it can need.
	const longestMarker = `[${value.length} chars omitted]`.length;
	if (room < longestMarker) return "";
	const head = headWithin(value, room - longestMarker);
	const kept = `${head}[${value.length - head.length} chars omitted]`;
	walk.chars += kept.length;
	return kept;
}

/** A marker is kept only when its node and characters fit; the update-level flag still records the cut. */
function fitsMarker(walk: PayloadWalk, chars: number): boolean {
	if (nodeRoom(walk) < 1 || charRoom(walk) < chars) return false;
	walk.nodes += 1;
	walk.chars += chars;
	return true;
}

/**
 * Charges one node for `value`, then visits children only while a node and,
 * for a record, the key's characters still fit, so recursion depth is bounded
 * by the budget. Records are rebuilt with `Object.fromEntries`, which defines a
 * peer's `__proto__` key as data rather than assigning a prototype.
 */
function boundPayloadNode(input: unknown, walk: PayloadWalk): unknown {
	walk.nodes += 1;
	if (typeof input === "string") return boundPayloadString(input, walk);
	if (Array.isArray(input)) {
		const out: unknown[] = [];
		for (let index = 0; index < input.length; index++) {
			if (nodeRoom(walk) < 1) {
				walk.changed = true;
				const marker = `[${input.length - index} items omitted]`;
				if (fitsMarker(walk, marker.length)) out.push(marker);
				break;
			}
			out.push(boundPayloadNode(input[index], walk));
		}
		return out;
	}
	if (!isRecord(input)) return input;
	const image = strippedInlineImage(input);
	if (image !== null) walk.changed = true;
	const value = image ?? input;
	const out: Array<[string, unknown]> = [];
	let omitted = 0;
	for (const [key, child] of Object.entries(value)) {
		if (duplicateFormattedOutput(value, key, child)) {
			walk.changed = true;
			continue;
		}
		if (nodeRoom(walk) < 1 || charRoom(walk) < key.length) {
			omitted += 1;
			continue;
		}
		walk.chars += key.length;
		out.push([key, boundPayloadNode(child, walk)]);
	}
	if (omitted > 0) {
		walk.changed = true;
		const marker = `${omitted} fields`;
		if (fitsMarker(walk, OMITTED_KEY.length + marker.length)) out.push([OMITTED_KEY, marker]);
	}
	return Object.fromEntries(out);
}

/**
 * A `transformSessionUpdate` for a peer whose tool updates carry bulk. On a
 * `tool_call` or `tool_call_update` it empties the `data` of inline base64
 * images in `content`, `rawInput` and `rawOutput` (the block stays an image,
 * typed under `_meta["pancode/omitted"]`), removes a `formatted_output`
 * string that repeats a sibling field, and keeps of the rest what fits one node
 * count and one character budget, keys and markers included. A cut leaves a
 * marker where one fits, and the rewritten update always carries
 * `_meta["pancode/omitted"]` `{ kind: "tool_payload", maxNodes, maxChars }`.
 * Each present field keeps at least its root, so a record stays a record. Other
 * updates, and a payload with nothing to cut, return the same object.
 */
export function boundAcpSessionUpdate(
	params: unknown,
	budget: AcpToolPayloadBudget = ACP_TOOL_PAYLOAD_BUDGET,
): unknown {
	if (!isRecord(params) || !isRecord(params.update)) return params;
	const update = params.update;
	if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") return params;
	const present = TOOL_PAYLOAD_FIELDS.filter((field) => Object.hasOwn(update, field));
	const walk: PayloadWalk = { nodes: 0, chars: 0, changed: false, reservedNodes: present.length, budget };
	const bounded: Record<string, unknown> = { ...update };
	for (const field of present) {
		walk.reservedNodes -= 1;
		bounded[field] = boundPayloadNode(update[field], walk);
	}
	if (!walk.changed) return params;
	const meta = isRecord(update._meta) ? update._meta : {};
	const omitted = { kind: "tool_payload", maxNodes: budget.maxNodes, maxChars: budget.maxChars };
	return { ...params, update: { ...bounded, _meta: { ...meta, [OMITTED_META_KEY]: omitted } } };
}

export interface StdioServerTransportOptions {
	input?: Readable;
	output?: Writable;
	/** Callback-capable writer (e.g. `writeRawStdout`) that reports backpressure and confirms per-frame completion. */
	writeWithCallback?: (chunk: string, callback?: (error?: Error | null) => void) => boolean;
	/**
	 * Where the original text of an unclassified handler failure goes. Stdout is
	 * JSON-RPC only, so the detail behind an `internal_error` frame lands on the
	 * unstructured stderr tail (CONTRACT C001 §6). Defaults to dropping it.
	 */
	diagnostics?: (line: string) => void;
}

function isSuccess(value: Record<string, unknown>): value is Record<string, unknown> & AcpJsonRpcSuccess {
	return "id" in value && "result" in value;
}

function isFailure(value: Record<string, unknown>): value is Record<string, unknown> & AcpJsonRpcFailure {
	return "id" in value && isRecord(value.error);
}

function errorMessage(value: unknown): string {
	try {
		return value instanceof Error ? String(value.message) : String(value);
	} catch {
		return "non-convertible error value";
	}
}

function errorCode(value: unknown): string | undefined {
	return isRecord(value) && typeof value.code === "string" ? value.code : undefined;
}

function boundedMilliseconds(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

/**
 * An omitted low-level timeout remains available for lifecycle calls whose
 * owner supplies another bound. An explicit timeout, however, must be a real
 * bound; accepting zero here previously turned valid application settings
 * into requests that could wait forever.
 */
function validateRequestTimeout(method: string, timeoutMs: number | undefined): number | undefined {
	if (timeoutMs === undefined) return undefined;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
		throw new AcpTimeoutError(`ACP request timeout must be between 1 and ${MAX_TIMER_DELAY_MS} ms: ${method}`);
	}
	return timeoutMs;
}

function jsonRpcError(id: string | number | null, code: number, message: string, data?: unknown): AcpJsonRpcFailure {
	return {
		jsonrpc: "2.0",
		id,
		error: data === undefined ? { code, message } : { code, message, data },
	};
}

/**
 * The one serialization for a request handler that threw. A thrower that knows
 * its failure raises {@link AcpRequestError} and owns the JSON-RPC code, the
 * host-authored message, and the machine-readable detail; anything else is an
 * internal error the client cannot act on beyond retrying, and its message is
 * text no part of this process authored. Bounding that text was not enough:
 * whatever threw can name an absolute path, a URL with credentials, or a token,
 * and a bounded copy of a secret is still the secret. The frame carries fixed
 * host text plus the `internal_error` code, the original goes to `diagnostics`,
 * and neither form ever carries a stack, an echoed frame, or unbounded data.
 */
function handlerErrorFrame(id: string | number, err: unknown, diagnostics?: (line: string) => void): AcpJsonRpcFailure {
	if (err instanceof AcpRequestError) {
		const message = err.detail.code === "internal_error" ? ACP_INTERNAL_ERROR_MESSAGE : acpErrorMessage(err.message);
		return jsonRpcError(id, err.rpcCode, message, acpErrorData(err.detail));
	}
	const refusal = settingsRefusal(err);
	diagnostics?.(`${refusal === null ? "internal error: " : ""}${acpErrorMessage(err)}`);
	if (refusal !== null) return handlerErrorFrame(id, refusal);
	// A lazy chunk a rebuild deleted: the client gets host text naming the agent restart.
	const advice = incompleteInstallationAcpAdvice(err);
	if (advice)
		return jsonRpcError(
			id,
			-32603,
			advice.message,
			acpErrorData({ code: "incomplete_installation", reason: advice.reason }),
		);
	return jsonRpcError(id, -32603, ACP_INTERNAL_ERROR_MESSAGE, acpErrorData({ code: "internal_error" }));
}

class StdioJsonRpcTransport implements AcpJsonRpcTransport {
	readonly child: ChildProcessWithoutNullStreams;
	readonly terminationScope: AcpTerminationScope = process.platform === "win32" ? "child" : "process-group";
	private nextId = 1;
	private buffer = "";
	private stdoutOversized = false;
	private isClosed = false;
	private inputEnded = false;
	private childHandlesClosed = false;
	private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
	private exitDrainTimer: ReturnType<typeof setTimeout> | null = null;
	private forceTermination: Promise<AcpForceTerminationResult> | null = null;
	private readonly terminationGraceMs: number;
	private readonly terminationWaitMs: number;
	private readonly childClosePromise: Promise<void>;
	private resolveChildClose: (() => void) | null = null;
	private readonly pending = new Map<string | number, PendingRequest>();
	private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>();
	private readonly requestHandlers = new Map<string, RequestHandler>();
	private readonly stderrHandlers = new Set<StderrHandler>();
	private readonly transformStdout: ((line: string) => AcpStdoutLineDisposition) | undefined;
	private readonly transformSessionUpdate: ((params: unknown) => unknown) | undefined;

	constructor(command: string, args: string[], options: StdioTransportOptions = {}) {
		this.terminationGraceMs = boundedMilliseconds(options.terminationGraceMs, DEFAULT_TERMINATION_GRACE_MS);
		this.terminationWaitMs = boundedMilliseconds(options.terminationWaitMs, DEFAULT_TERMINATION_WAIT_MS);
		this.transformStdout = options.transformStdout;
		this.transformSessionUpdate = options.transformSessionUpdate;
		this.childClosePromise = new Promise((resolve) => {
			this.resolveChildClose = resolve;
		});
		const childEnvironment = buildSafeToolEnv(options.env);
		// A delegated external harness authors its own commits. PanCode only
		// assisted by delegating, so no Co-authored-by is claimed for it.
		const attribution = withManagedGitCommitAttributionEnvironment(childEnvironment, {
			cwd: options.cwd ?? process.cwd(),
			enabled: gitCommitAttributionEnabled(process.env),
			evidence: { materiallyAssisted: true },
			author: "human",
		});
		reportCommitAttributionDiagnostic(attribution.diagnostic);
		const {
			file,
			args: argv,
			...verbatim
		} = configuredCommandLaunch(command, args, {
			cwd: options.cwd,
			env: attribution.env,
		});
		this.child = spawn(file, argv, {
			...verbatim,
			cwd: options.cwd,
			env: attribution.env,
			stdio: ["pipe", "pipe", "pipe"],
			// POSIX detached children lead a new session/process group whose id is
			// the child pid. That makes negative-pid signaling safe for this owned
			// group. Windows has no such group; taskkill walks the tree there.
			detached: process.platform !== "win32" || options.outlivesParent === true,
			windowsHide: true,
		});
		this.child.stdout.setEncoding("utf8");
		this.child.stderr.setEncoding("utf8");
		this.child.stdout.on("data", (chunk: string) => this.consumeStdout(chunk));
		this.child.stdout.on("end", () => {
			if (this.exitInfo !== null) {
				this.failPendingOnExit(this.exitInfo.code, this.exitInfo.signal);
			}
		});
		this.child.stderr.on("data", (chunk: string) => this.emitStderr(chunk));
		this.child.on("error", (err) => {
			this.closeChannel(new AcpProcessError(`ACP process error: ${errorMessage(err)}`));
		});
		this.child.on("exit", (code, signal) => {
			this.exitInfo = { code, signal };
			if (this.child.stdout.readableEnded) {
				this.failPendingOnExit(code, signal);
				return;
			}
			// Wait briefly for buffered stdout replies to drain, but bound the wait so a
			// descendant holding inherited stdout/stderr cannot stall pending requests.
			if (this.pending.size > 0 && this.exitDrainTimer === null) {
				this.exitDrainTimer = setTimeout(() => {
					this.exitDrainTimer = null;
					const exit = this.exitInfo;
					this.failPendingOnExit(exit?.code ?? code, exit?.signal ?? signal);
				}, ACP_EXIT_DRAIN_TIMEOUT_MS);
				this.exitDrainTimer.unref?.();
			}
		});
		this.child.on("close", (code, signal) => {
			this.childHandlesClosed = true;
			const finalCode = this.exitInfo !== null ? this.exitInfo.code : code;
			const finalSignal = this.exitInfo !== null ? this.exitInfo.signal : signal;
			this.failPendingOnExit(finalCode, finalSignal);
			this.resolveChildClose?.();
			this.resolveChildClose = null;
		});
		// Closing stdin during termination can race a peer exit. Consume the
		// resulting EPIPE instead of letting an unhandled stream error escape.
		this.child.stdin.on("error", (err) => {
			if (!this.closed) this.closeChannel(new AcpProcessError(`ACP stdin error: ${errorMessage(err)}`));
		});
	}

	get closed(): boolean {
		return this.isClosed || this.child.exitCode !== null || this.child.signalCode !== null;
	}

	get pid(): number | null {
		return this.child.pid ?? null;
	}

	request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
		if (this.closed) throw new AcpProcessError(`ACP process is closed; cannot request ${method}`);
		const requestTimeoutMs = validateRequestTimeout(method, timeoutMs);
		const id = this.nextId++;
		const message = { jsonrpc: "2.0" as const, id, method, params };
		const promise = new Promise<T>((resolve, reject) => {
			const pending: PendingRequest = {
				method,
				resolve: (value) => resolve(value as T),
				reject,
			};
			if (requestTimeoutMs !== undefined) {
				// The timer must hold the event loop: its firing is the only
				// thing that resolves a request the peer never answers. It is
				// cleared on response and by failAll on close.
				pending.timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new AcpTimeoutError(`ACP request timed out after ${requestTimeoutMs}ms: ${method}`));
				}, requestTimeoutMs);
			}
			this.pending.set(id, pending);
		});
		this.write(message);
		return promise;
	}

	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		this.write({ jsonrpc: "2.0" as const, method, params });
	}

	onNotification(method: string, handler: NotificationHandler): () => void {
		const handlers = this.notificationHandlers.get(method) ?? new Set<NotificationHandler>();
		handlers.add(handler);
		this.notificationHandlers.set(method, handlers);
		return () => {
			handlers.delete(handler);
		};
	}

	onRequest(method: string, handler: RequestHandler): () => void {
		this.requestHandlers.set(method, handler);
		return () => {
			if (this.requestHandlers.get(method) === handler) this.requestHandlers.delete(method);
		};
	}

	onStderr(handler: StderrHandler): () => void {
		this.stderrHandlers.add(handler);
		return () => {
			this.stderrHandlers.delete(handler);
		};
	}

	close(): void {
		this.closeChannel(new AcpProcessError("ACP transport closed"));
	}

	terminate(): void {
		this.closeChannel(new AcpProcessError("ACP transport terminated"));
		this.signalOwnedScope("SIGTERM");
	}

	forceTerminate(): Promise<AcpForceTerminationResult> {
		if (this.forceTermination !== null) return this.forceTermination;
		this.forceTermination = this.runForceTermination();
		return this.forceTermination;
	}

	waitForExit(timeoutMs: number): Promise<boolean> {
		return this.waitForTermination(boundedMilliseconds(timeoutMs, 0));
	}

	private write(message: AcpJsonRpcMessage): void {
		if (this.closed || !this.child.stdin.writable || this.child.stdin.destroyed) return;
		try {
			this.child.stdin.write(`${JSON.stringify(message)}\n`);
		} catch (err) {
			this.closeChannel(new AcpProcessError(`ACP stdin write failed: ${errorMessage(err)}`));
		}
	}

	private consumeStdout(chunk: string): void {
		if (this.stdoutOversized) return;
		this.buffer += chunk;
		for (;;) {
			const idx = this.buffer.indexOf("\n");
			if (idx === -1) break;
			const line = this.buffer.slice(0, idx).trimEnd();
			this.buffer = this.buffer.slice(idx + 1);
			if (line.length === 0) continue;
			if (exceedsLineBytes(line, ACP_MAX_CHILD_STDOUT_LINE_BYTES)) {
				this.failOversizedStdoutLine();
				return;
			}
			this.handleLine(line);
			if (this.stdoutOversized) return;
		}
		if (exceedsLineBytes(this.buffer, ACP_MAX_CHILD_STDOUT_LINE_BYTES)) {
			this.failOversizedStdoutLine();
		}
	}

	private failOversizedStdoutLine(): void {
		this.stdoutOversized = true;
		this.buffer = "";
		this.closeChannel(new AcpProtocolError(`ACP stdout line exceeded ${ACP_MAX_CHILD_STDOUT_LINE_BYTES} byte limit`));
		this.signalOwnedScope("SIGTERM");
	}

	private emitStderr(chunk: string): void {
		for (const handler of this.stderrHandlers) handler(chunk);
	}

	private handleLine(rawLine: string): void {
		let line = rawLine;
		if (this.transformStdout !== undefined) {
			let disposition: AcpStdoutLineDisposition = rawLine;
			try {
				disposition = this.transformStdout(rawLine);
			} catch {
				// A failing hook must not cost a frame: the line parses as it came.
			}
			if (disposition === null) return;
			if (typeof disposition !== "string") {
				if ("frame" in disposition) {
					// The guard the unhooked path applies: a custom hook cannot inject a non-2.0 frame.
					const frame: unknown = disposition.frame;
					if (isRecord(frame) && frame.jsonrpc === "2.0") this.dispatchFrame(frame);
					return;
				}
				// Stdout text never reached a sink before a hook routed it, so it is
				// redacted and bounded on its way to one.
				this.emitStderr(`${redactedDiagnostic(disposition.diagnostic)}\n`);
				return;
			}
			line = disposition;
		}
		const trimmed = line.trimStart();
		if (!trimmed.startsWith("{")) {
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(trimmed);
		} catch (err) {
			this.failAll(new AcpProtocolError(`ACP stdout contained invalid JSON: ${errorMessage(err)}`, { line }));
			return;
		}
		if (!isRecord(parsed) || parsed.jsonrpc !== "2.0") {
			return;
		}
		this.dispatchFrame(parsed);
	}

	private dispatchFrame(parsed: Record<string, unknown>): void {
		if (isSuccess(parsed) || isFailure(parsed)) {
			this.handleResponse(parsed);
			return;
		}
		const method = typeof parsed.method === "string" ? parsed.method : "";
		if (!method) {
			this.failAll(new AcpProtocolError("ACP request/notification missing method", parsed));
			return;
		}
		if ("id" in parsed) {
			void this.handleIncomingRequest(parsed.id as string | number, method, parsed.params);
			return;
		}
		const handlers = this.notificationHandlers.get(method);
		if (!handlers) return;
		const params = method === "session/update" ? this.sessionUpdateParams(parsed.params) : parsed.params;
		for (const handler of handlers) handler(params);
	}

	private sessionUpdateParams(params: unknown): unknown {
		if (this.transformSessionUpdate === undefined) return params;
		try {
			return this.transformSessionUpdate(params);
		} catch {
			// A failing hook must not cost an update: handlers see it as it came.
			return params;
		}
	}

	private handleResponse(message: AcpJsonRpcSuccess | AcpJsonRpcFailure): void {
		const pending = this.pending.get(message.id ?? "");
		if (!pending) return;
		this.pending.delete(message.id ?? "");
		if (pending.timer) clearTimeout(pending.timer);
		if (this.pending.size === 0) this.clearExitDrainTimer();
		if ("error" in message) {
			pending.reject(new AcpProtocolError(`ACP ${pending.method} failed: ${message.error.message}`, message.error));
			return;
		}
		pending.resolve(message.result);
	}

	private async handleIncomingRequest(id: string | number, method: string, params: unknown): Promise<void> {
		const handler = this.requestHandlers.get(method);
		if (!handler) {
			this.write({
				jsonrpc: "2.0",
				id,
				error: { code: -32601, message: `method not found: ${method}` },
			});
			return;
		}
		try {
			const result = await handler(params);
			this.write({ jsonrpc: "2.0", id, result });
		} catch (err) {
			this.write(handlerErrorFrame(id, err));
		}
	}

	private closeChannel(reason: unknown): void {
		this.clearExitDrainTimer();
		if (!this.isClosed) {
			this.isClosed = true;
			this.failAll(reason);
		}
		if (this.inputEnded) return;
		this.inputEnded = true;
		try {
			this.child.stdin.end();
		} catch {
			// The peer may have closed stdin concurrently.
		}
	}

	private clearExitDrainTimer(): void {
		if (this.exitDrainTimer !== null) {
			clearTimeout(this.exitDrainTimer);
			this.exitDrainTimer = null;
		}
	}

	private failPendingOnExit(code: number | null, signal: NodeJS.Signals | null): void {
		this.clearExitDrainTimer();
		this.isClosed = true;
		if (this.pending.size === 0) return;
		const reason = new AcpProcessError(
			`ACP process exited before replying (code=${code ?? "null"}, signal=${signal ?? "null"})`,
		);
		this.failAll(reason);
	}

	private directChildAlive(): boolean {
		return !this.childHandlesClosed && this.child.exitCode === null && this.child.signalCode === null;
	}

	private processGroupAlive(): boolean {
		if (this.terminationScope !== "process-group") return win32TreeAlive(this.child);
		const pid = this.pid;
		if (pid === null) return this.directChildAlive();
		try {
			process.kill(-pid, 0);
			return true;
		} catch (err) {
			const code = errorCode(err);
			if (code === "ESRCH") return false;
			// EPERM means the scope exists but cannot be signalled. Unknown errors
			// are also treated as alive so force termination never reports success
			// without observing disappearance.
			return true;
		}
	}

	private terminationObserved(): boolean {
		return this.childHandlesClosed && !this.processGroupAlive();
	}

	private signalOwnedScope(signal: NodeJS.Signals): boolean {
		const pid = this.pid;
		if (this.terminationScope === "process-group" && pid !== null) {
			try {
				process.kill(-pid, signal);
				return true;
			} catch {
				// Fall through to direct-child signaling. This cannot cover the
				// group, but it is still safer than abandoning a live leader.
			}
		}
		if (!this.directChildAlive()) return false;
		if (process.platform === "win32") {
			void killWin32ProcessTree(this.child, signal);
			return true;
		}
		try {
			return this.child.kill(signal);
		} catch {
			// The child may exit between the liveness check and signal.
			return false;
		}
	}

	private async waitForTermination(timeoutMs: number): Promise<boolean> {
		// Monotonic deadline: a backward wall-clock step used to extend this wait
		// past the bound the caller asked for.
		const deadline = performance.now() + timeoutMs;
		while (!this.terminationObserved()) {
			const remaining = deadline - performance.now();
			if (remaining <= 0) return this.terminationObserved();
			const interval = Math.min(10, remaining);
			if (this.childHandlesClosed) {
				await new Promise<void>((resolve) => setTimeout(resolve, interval));
			} else {
				await Promise.race([this.childClosePromise, new Promise<void>((resolve) => setTimeout(resolve, interval))]);
			}
		}
		return true;
	}

	private async runForceTermination(): Promise<AcpForceTerminationResult> {
		this.closeChannel(new AcpProcessError("ACP transport force-terminated"));
		if (this.terminationObserved()) {
			return { exited: true, escalated: false, scope: this.terminationScope };
		}

		this.signalOwnedScope("SIGTERM");
		if (await this.waitForExit(this.terminationGraceMs)) {
			return { exited: true, escalated: false, scope: this.terminationScope };
		}

		const escalated = this.signalOwnedScope("SIGKILL");
		const exited = await this.waitForExit(this.terminationWaitMs);
		return { exited, escalated, scope: this.terminationScope };
	}

	private failAll(reason: unknown): void {
		this.clearExitDrainTimer();
		for (const [id, pending] of this.pending.entries()) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(reason);
			this.pending.delete(id);
		}
	}
}

export function createStdioTransport(
	command: string,
	args: string[] = [],
	options: StdioTransportOptions = {},
): AcpJsonRpcTransport {
	if (command.trim().length === 0) {
		throw new AcpProcessError("ACP stdio command must not be empty");
	}
	return new StdioJsonRpcTransport(command, args, options);
}

/** ACP's protocol-level cancellation of one in-flight request. */
const ACP_CANCEL_REQUEST_METHOD = "$/cancel_request";
/** Methods ACP defines only as notifications: a request naming one is refused rather than run or booted for. */
const NOTIFICATION_ONLY_METHODS: ReadonlySet<string> = new Set(["session/cancel", ACP_CANCEL_REQUEST_METHOD]);

/** A request this side has received and not yet answered. */
interface IncomingRequest {
	method: string;
	params: unknown;
	/** Answered -32800 by `$/cancel_request`: its handler does not run, or its late answer is dropped. */
	cancelled: boolean;
}

interface QueuedOutputFrame {
	line: string;
	bytes: number;
	settle?: (result: AcpNotificationHandoff) => void;
	signal?: AbortSignal;
	aborted?: boolean;
	/** True once the frame has been handed to `output.write` / `writeCallbackOverride` and can no longer be recalled. */
	started?: boolean;
}

class StreamJsonRpcPeerTransport implements AcpBootablePeerTransport {
	private outputPaused = false;
	private flushingOutput = false;
	private queuedOutputBytes = 0;
	private sinkOutputBytes = 0;
	private activeWriteBytes = 0;
	private inFlightSinkBytes = 0;
	private pendingSinkWrites = 0;
	private readonly outputQueue: QueuedOutputFrame[] = [];
	private readonly inFlightWrites = new Set<(reason: string) => void>();
	private nextId = 1;
	private buffer = "";
	/** True while the bytes of an oversized line are being dropped up to its terminating newline. */
	private discardingLine = false;
	private isClosed = false;
	private readonly pending = new Map<string | number, PendingRequest>();
	private readonly notificationHandlers = new Map<string, Set<NotificationHandler>>();
	private readonly requestHandlers = new Map<string, RequestHandler>();
	private readonly cancelHooks = new Map<string, RequestCancelHook>();
	private readonly incoming = new Map<string | number, IncomingRequest>();
	private requestGate: AcpRequestGate | null = null;
	private requestGuard: ((method: string, params: unknown) => void) | null = null;
	private fallbackRequestHandler: ((method: string, params: unknown) => Promise<unknown>) | null = null;
	private readonly closeHandlers = new Set<CloseHandler>();
	private readonly input: Readable;
	private readonly output: Writable;
	private readonly writeCallbackOverride?: (chunk: string, callback?: (error?: Error | null) => void) => boolean;
	private readonly diagnostics?: (line: string) => void;

	constructor(options: StdioServerTransportOptions = {}) {
		this.input = options.input ?? process.stdin;
		this.output = options.output ?? process.stdout;
		if (options.writeWithCallback !== undefined) this.writeCallbackOverride = options.writeWithCallback;
		if (options.diagnostics !== undefined) this.diagnostics = options.diagnostics;
		this.input.setEncoding("utf8");
		this.input.on("data", (chunk: string) => this.consume(chunk));
		// EOF with a nonblank partial frame drops that frame silently. A partial
		// frame has no id, so there is no request to answer, and the channel it
		// would be answered on is the one that just ended.
		this.input.on("end", () => this.markClosed(new AcpProcessError("ACP input closed")));
		this.input.on("error", (err) => this.markClosed(new AcpProcessError(`ACP input error: ${errorMessage(err)}`)));
		this.output.on?.("error", (err) => this.markClosed(new AcpProcessError(`ACP output error: ${errorMessage(err)}`)));
		this.output.on?.("finish", () => this.markClosed(new AcpProcessError("ACP output finished")));
		this.output.on?.("close", () => this.markClosed(new AcpProcessError("ACP output closed")));
	}

	get closed(): boolean {
		return this.isClosed;
	}

	request<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
		if (this.closed) throw new AcpProcessError(`ACP transport is closed; cannot request ${method}`);
		const requestTimeoutMs = validateRequestTimeout(method, timeoutMs);
		const id = this.nextId++;
		const message = { jsonrpc: "2.0" as const, id, method, params };
		const promise = new Promise<T>((resolve, reject) => {
			const pending: PendingRequest = {
				method,
				resolve: (value) => resolve(value as T),
				reject,
			};
			if (requestTimeoutMs !== undefined) {
				// The timer must hold the event loop: its firing is the only
				// thing that resolves a request the peer never answers. It is
				// cleared on response and by failAll on close.
				pending.timer = setTimeout(() => {
					this.pending.delete(id);
					reject(new AcpTimeoutError(`ACP request timed out after ${requestTimeoutMs}ms: ${method}`));
				}, requestTimeoutMs);
			}
			this.pending.set(id, pending);
		});
		this.write(message);
		return promise;
	}

	notify(method: string, params?: unknown): void {
		if (this.closed) return;
		this.write({ jsonrpc: "2.0", method, params });
	}

	canSendNotification(): boolean {
		if (this.closed) return false;
		try {
			const writable = this.outputWritable();
			return !this.closed && writable;
		} catch {
			return false;
		}
	}

	sendNotification(method: string, params?: unknown, signal?: AbortSignal): Promise<AcpNotificationHandoff> {
		let writablePreflight = false;
		try {
			writablePreflight = !this.closed && this.outputWritable();
		} catch (err) {
			const reason = `ACP output write failed: ${errorMessage(err)}`;
			if (!this.closed) this.markClosed(new AcpProcessError(reason));
			return Promise.resolve({ handedOff: false, reason });
		}
		if (this.closed || !writablePreflight) {
			const reason = "ACP transport output is closed";
			if (!this.closed) this.markClosed(new AcpProcessError(reason));
			return Promise.resolve({ handedOff: false, reason });
		}
		if (signal?.aborted) {
			return Promise.resolve({ handedOff: false, reason: "ACP notification handoff aborted" });
		}
		let line: string;
		try {
			line = `${JSON.stringify({ jsonrpc: "2.0" as const, method, params })}\n`;
		} catch (err) {
			return Promise.resolve({
				handedOff: false,
				reason: `ACP notification serialization failed: ${errorMessage(err)}`,
			});
		}
		if (signal?.aborted) {
			return Promise.resolve({ handedOff: false, reason: "ACP notification handoff aborted before write" });
		}
		return new Promise<AcpNotificationHandoff>((resolve) => {
			let done = false;
			const entry: QueuedOutputFrame = {
				line,
				bytes: Buffer.byteLength(line, "utf8"),
				...(signal !== undefined ? { signal } : {}),
			};
			const onAbort = (): void => {
				entry.aborted = true;
				if (!entry.started) {
					const idx = this.outputQueue.indexOf(entry);
					if (idx !== -1) {
						this.outputQueue.splice(idx, 1);
						this.queuedOutputBytes = Math.max(0, this.queuedOutputBytes - entry.bytes);
					}
					settle({ handedOff: false, reason: "ACP notification handoff aborted before write" });
					if (!this.closed && !this.outputPaused && this.outputQueue.length > 0) this.flushOutput();
					return;
				}
				settle({
					handedOff: false,
					reason: "ACP notification handoff aborted while write was already in flight (output flush uncertain)",
				});
			};
			let abortDisposable: Disposable | undefined;
			const settle = (result: AcpNotificationHandoff): void => {
				if (done) return;
				done = true;
				abortDisposable?.[Symbol.dispose]();
				abortDisposable = undefined;
				resolve(result);
			};
			entry.settle = settle;
			if (signal !== undefined) abortDisposable = addAbortListener(signal, onAbort);
			this.enqueueOutput(entry);
		});
	}

	onNotification(method: string, handler: NotificationHandler): () => void {
		const handlers = this.notificationHandlers.get(method) ?? new Set<NotificationHandler>();
		handlers.add(handler);
		this.notificationHandlers.set(method, handlers);
		return () => {
			handlers.delete(handler);
		};
	}

	onRequest(method: string, handler: RequestHandler): () => void {
		this.requestHandlers.set(method, handler);
		return () => {
			if (this.requestHandlers.get(method) === handler) this.requestHandlers.delete(method);
		};
	}

	onRequestCancel(method: string, hook: RequestCancelHook): () => void {
		this.cancelHooks.set(method, hook);
		return () => {
			if (this.cancelHooks.get(method) === hook) this.cancelHooks.delete(method);
		};
	}

	setRequestGate(gate: AcpRequestGate | null): void {
		this.requestGate = gate;
	}

	setRequestGuard(guard: ((method: string, params: unknown) => void) | null): void {
		this.requestGuard = guard;
	}

	setFallbackRequestHandler(handler: ((method: string, params: unknown) => Promise<unknown>) | null): void {
		this.fallbackRequestHandler = handler;
	}

	async invokeRegistered(method: string, params: unknown): Promise<unknown> {
		const handler = this.requestHandlers.get(method);
		if (handler) return await handler(params);
		if (this.fallbackRequestHandler) return await this.fallbackRequestHandler(method, params);
		throw new AcpRequestError(-32601, ACP_METHOD_NOT_FOUND_MESSAGE, { code: "method_not_found" });
	}

	onClose(handler: CloseHandler): () => void {
		if (this.closed) {
			queueMicrotask(() => this.runCloseHandler(handler));
			return () => {};
		}
		this.closeHandlers.add(handler);
		return () => {
			this.closeHandlers.delete(handler);
		};
	}

	close(): void {
		this.markClosed(new AcpProcessError("ACP transport closed"));
	}

	private outputWritable(): boolean {
		return !this.output.destroyed && !this.output.writableEnded && this.output.writable !== false;
	}

	private write(message: AcpJsonRpcMessage): void {
		if (this.closed) return;
		const line = `${JSON.stringify(message)}\n`;
		this.enqueueOutput({ line, bytes: Buffer.byteLength(line, "utf8") });
	}

	private heldSinkBytes(): number {
		const writableLength = this.output.writableLength;
		const buffered = writableLength === 0 ? 0 : Math.min(this.sinkOutputBytes, writableLength * 3);
		// `activeWriteBytes` is strictly disjoint from both `buffered` and `inFlightSinkBytes`:
		// it holds only a dequeued frame's bytes before transfer into `inFlightSinkBytes` or `sinkOutputBytes`.
		return Math.max(buffered, this.inFlightSinkBytes) + this.activeWriteBytes;
	}

	private enqueueOutput(entry: QueuedOutputFrame): void {
		let writableNow = false;
		let sinkBytes = 0;
		try {
			writableNow = !this.closed && this.outputWritable();
			if (writableNow) sinkBytes = this.heldSinkBytes();
		} catch (err) {
			const reason = `ACP output write failed: ${errorMessage(err)}`;
			entry.settle?.({ handedOff: false, reason });
			this.markClosed(new AcpProcessError(reason));
			return;
		}
		// Recheck closure, cancellation, and current queue/in-flight state AFTER all sink property
		// reads so a getter side effect cannot insert an orphaned, aborted, or under-charged frame.
		if (this.closed || !writableNow) {
			const reason = "ACP transport output is closed";
			entry.settle?.({ handedOff: false, reason });
			if (!this.closed) this.markClosed(new AcpProcessError(reason));
			return;
		}
		if (entry.aborted || entry.signal?.aborted) {
			entry.settle?.({ handedOff: false, reason: "ACP notification handoff aborted before write" });
			return;
		}
		const willHoldInQueue =
			this.flushingOutput ||
			this.outputPaused ||
			this.outputQueue.length > 0 ||
			(entry.settle !== undefined && this.pendingSinkWrites > 0);
		if (willHoldInQueue) {
			const currentSinkBytes = Math.max(sinkBytes, this.inFlightSinkBytes + this.activeWriteBytes);
			if (this.queuedOutputBytes + currentSinkBytes + entry.bytes > ACP_MAX_OUTPUT_BUFFER_BYTES) {
				const reason = "ACP output buffer exceeded byte limit";
				entry.settle?.({ handedOff: false, reason });
				this.markClosed(new AcpProcessError(reason));
				return;
			}
		}
		this.outputQueue.push(entry);
		this.queuedOutputBytes += entry.bytes;
		if (!this.outputPaused) this.flushOutput();
	}

	private readonly onOutputDrain = (): void => {
		this.outputPaused = false;
		this.flushOutput();
	};

	private readonly flushOutput = (): void => {
		if (this.flushingOutput || this.outputPaused) return;
		this.flushingOutput = true;
		try {
			while (!this.closed && !this.outputPaused && this.outputQueue.length > 0) {
				const head = this.outputQueue[0];
				if (head === undefined) break;
				if (head.aborted || head.signal?.aborted) {
					this.outputQueue.shift();
					this.queuedOutputBytes = Math.max(0, this.queuedOutputBytes - head.bytes);
					head.settle?.({ handedOff: false, reason: "ACP notification handoff aborted before write" });
					continue;
				}
				// Retain cancelable/confirmed frames in our own queue until all preceding transport
				// writes have completed so host/session close can recall them before Writable buffers them.
				if (head.settle !== undefined && this.pendingSinkWrites > 0) break;
				const entry = this.outputQueue.shift();
				if (entry === undefined) break;
				this.queuedOutputBytes = Math.max(0, this.queuedOutputBytes - entry.bytes);
				// Keep the dequeued frame charged across every sink property read so a reentrant
				// getter cannot bypass the combined output buffer budget before the writer runs.
				let activeCharged = entry.bytes;
				const releaseActiveWrite = (): void => {
					if (activeCharged === 0) return;
					this.activeWriteBytes = Math.max(0, this.activeWriteBytes - activeCharged);
					activeCharged = 0;
				};
				this.activeWriteBytes += activeCharged;
				let writableNow = false;
				let defaultWrite: ((chunk: string, callback?: (error?: Error | null) => void) => boolean) | undefined;
				try {
					writableNow = this.outputWritable();
					if (writableNow) {
						// Stdout can count buffered strings in UTF-16 units rather than bytes.
						// Retain their byte count until drain, bounding earlier writes by at
						// most three UTF-8 bytes per unit still held by the sink.
						const preWritableLength = this.output.writableLength;
						this.sinkOutputBytes = Math.min(this.sinkOutputBytes, preWritableLength * 3);
						// Resolve the default writer before the final abort check so an accessor on
						// `output.write` cannot abort after `entry.started` and still invoke the writer.
						if (!this.writeCallbackOverride) {
							defaultWrite = this.output.write as (chunk: string, callback?: (error?: Error | null) => void) => boolean;
						}
					}
				} catch (err) {
					releaseActiveWrite();
					const reason = `ACP output write failed: ${errorMessage(err)}`;
					entry.settle?.({ handedOff: false, reason });
					this.markClosed(new AcpProcessError(reason));
					return;
				}
				if (this.closed || !writableNow) {
					releaseActiveWrite();
					const reason = "ACP transport output is closed";
					entry.settle?.({ handedOff: false, reason });
					if (!this.closed) this.markClosed(new AcpProcessError(reason));
					return;
				}
				// Final pre-write cancellation check after all sink property reads and writer resolution.
				if (entry.aborted || entry.signal?.aborted) {
					releaseActiveWrite();
					entry.settle?.({ handedOff: false, reason: "ACP notification handoff aborted before write" });
					continue;
				}
				let settled = false;
				let sinkDone = false;
				const failInFlight = (reason: string): void => {
					if (settled) return;
					settled = true;
					this.inFlightWrites.delete(failInFlight);
					entry.settle?.({ handedOff: false, reason });
				};
				const onSinkDone = (err?: Error | null): void => {
					if (sinkDone) return;
					sinkDone = true;
					this.pendingSinkWrites = Math.max(0, this.pendingSinkWrites - 1);
					this.inFlightSinkBytes = Math.max(0, this.inFlightSinkBytes - entry.bytes);
					releaseActiveWrite();
					if (!settled) {
						settled = true;
						this.inFlightWrites.delete(failInFlight);
						if (err) {
							const reason = `ACP output write failed: ${errorMessage(err)}`;
							entry.settle?.({ handedOff: false, reason });
							this.markClosed(new AcpProcessError(reason));
							return;
						}
						entry.settle?.({ handedOff: true });
					}
					if (!this.closed && !this.outputPaused && this.pendingSinkWrites === 0 && this.outputQueue.length > 0) {
						this.flushOutput();
					}
				};
				if (entry.settle !== undefined) this.inFlightWrites.add(failInFlight);
				this.pendingSinkWrites += 1;
				this.inFlightSinkBytes += entry.bytes;
				// Transfer the charge cleanly from `activeWriteBytes` into `inFlightSinkBytes`.
				releaseActiveWrite();
				entry.started = true;
				try {
					let ready: boolean;
					if (this.writeCallbackOverride) {
						ready = this.writeCallbackOverride(entry.line, onSinkDone);
					} else if (defaultWrite !== undefined) {
						ready = defaultWrite.call(this.output, entry.line, onSinkDone);
					} else {
						throw new Error("ACP output writer is unavailable");
					}
					const postWritableLength = this.output.writableLength;
					this.sinkOutputBytes = postWritableLength === 0 ? 0 : this.sinkOutputBytes + entry.bytes;
					releaseActiveWrite();
					if (!ready && !this.closed) {
						const postSinkBytes = this.heldSinkBytes();
						if (this.closed) return;
						if (this.queuedOutputBytes + postSinkBytes > ACP_MAX_OUTPUT_BUFFER_BYTES) {
							this.markClosed(new AcpProcessError("ACP output buffer exceeded byte limit"));
							return;
						}
						this.outputPaused = true;
						this.output.once("drain", this.onOutputDrain);
					}
				} catch (err) {
					if (!sinkDone) {
						sinkDone = true;
						this.pendingSinkWrites = Math.max(0, this.pendingSinkWrites - 1);
						this.inFlightSinkBytes = Math.max(0, this.inFlightSinkBytes - entry.bytes);
					}
					releaseActiveWrite();
					const reason = `ACP output write failed: ${errorMessage(err)}`;
					failInFlight(reason);
					this.markClosed(new AcpProcessError(reason));
				}
			}
		} finally {
			this.flushingOutput = false;
		}
	};

	private consume(chunk: string): void {
		this.buffer += chunk;
		for (;;) {
			const idx = this.buffer.indexOf("\n");
			if (idx === -1) break;
			const line = this.buffer.slice(0, idx).trimEnd();
			this.buffer = this.buffer.slice(idx + 1);
			// The tail of a line already reported as oversized. Its newline ends the
			// discard; the bytes before it are dropped without a second report.
			if (this.discardingLine) {
				this.discardingLine = false;
				continue;
			}
			if (line.length === 0) continue;
			// A complete but oversized line, which arrives when the whole line and
			// its newline land in one chunk and the pending-buffer check below never
			// saw it.
			if (exceedsInputLineBytes(line)) {
				this.reportOversizedLine();
				continue;
			}
			this.handleLine(line);
		}
		if (this.discardingLine) {
			this.buffer = "";
			return;
		}
		// No newline yet: bound what is held for a line still being received.
		if (exceedsInputLineBytes(this.buffer)) {
			this.buffer = "";
			this.discardingLine = true;
			this.reportOversizedLine();
		}
	}

	/** One error frame per oversized line. The transport stays open and parseable. */
	private reportOversizedLine(): void {
		this.write(
			jsonRpcError(null, -32600, "input line exceeds the maximum size", acpErrorData({ code: "input_line_too_large" })),
		);
	}

	private handleLine(line: string): void {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			// The parser's own message quotes the input it choked on, so the frame
			// says only that parsing failed. The client already has the line.
			this.write(jsonRpcError(null, -32700, "parse error", acpErrorData({ code: "parse_error" })));
			return;
		}
		if (!isRecord(parsed) || parsed.jsonrpc !== "2.0") {
			this.write(jsonRpcError(null, -32600, "invalid JSON-RPC message", acpErrorData({ code: "invalid_request" })));
			return;
		}
		const id = "id" in parsed ? parsed.id : undefined;
		if (id !== undefined && id !== null && typeof id !== "string" && (typeof id !== "number" || !Number.isFinite(id))) {
			this.write(jsonRpcError(null, -32600, "invalid request id", acpErrorData({ code: "invalid_request_id" })));
			return;
		}
		if (isSuccess(parsed) || isFailure(parsed)) {
			this.handleResponse(parsed);
			return;
		}
		const method = typeof parsed.method === "string" ? parsed.method : "";
		if (!method) {
			if (id !== undefined) {
				this.write(
					jsonRpcError(id, -32600, "request/notification missing method", acpErrorData({ code: "invalid_request" })),
				);
			}
			return;
		}
		if (id !== undefined) {
			void this.handleRequest(id, method, parsed.params);
			return;
		}
		if (method === ACP_CANCEL_REQUEST_METHOD) {
			this.cancelIncoming(parsed.params);
			return;
		}
		const handlers = this.notificationHandlers.get(method);
		if (!handlers) return;
		for (const handler of handlers) handler(parsed.params);
	}

	/**
	 * `$/cancel_request`: the request it names answers once, either by itself after its hook stopped its work (a prompt
	 * ends with stopReason `cancelled`) or now with -32800. An unknown or already answered id has nothing to answer.
	 */
	private cancelIncoming(params: unknown): void {
		const requestId = isRecord(params) ? params.requestId : undefined;
		if (typeof requestId !== "string" && typeof requestId !== "number") return;
		const request = this.incoming.get(requestId);
		if (request === undefined || request.cancelled) return;
		const hook = this.cancelHooks.get(request.method);
		let answersItself = false;
		try {
			answersItself = hook?.(request.params) === true;
		} catch (err) {
			this.diagnostics?.(`request cancel hook failed: ${errorMessage(err)}`);
		}
		if (answersItself) return;
		request.cancelled = true;
		this.write(jsonRpcError(requestId, -32800, "request cancelled", acpErrorData({ code: "request_cancelled" })));
	}

	private handleResponse(message: AcpJsonRpcSuccess | AcpJsonRpcFailure): void {
		const pending = this.pending.get(message.id ?? "");
		if (!pending) return;
		this.pending.delete(message.id ?? "");
		if (pending.timer) clearTimeout(pending.timer);
		if ("error" in message) {
			pending.reject(new AcpProtocolError(`ACP ${pending.method} failed: ${message.error.message}`, message.error));
			return;
		}
		pending.resolve(message.result);
	}

	private async handleRequest(id: string | number | null, method: string, params: unknown): Promise<void> {
		// A null id is a request nothing can answer, since a response correlates by
		// id. Saying so beats the silent drop that left the caller waiting out its
		// own timeout with no evidence of what happened.
		if (id === null) {
			this.write(jsonRpcError(null, -32600, "request id must not be null", acpErrorData({ code: "invalid_request_id" })));
			return;
		}
		// Refused before the gate, so a notification sent with an id neither runs nor boots a workspace. Like an unknown
		// method, the method name is not echoed back.
		if (NOTIFICATION_ONLY_METHODS.has(method)) {
			this.write(
				jsonRpcError(
					id,
					-32600,
					"this method is a notification and takes no id",
					acpErrorData({ code: "notification_only" }),
				),
			);
			return;
		}
		const request: IncomingRequest = { method, params, cancelled: false };
		this.incoming.set(id, request);
		const answer = (message: AcpJsonRpcMessage | null): void => {
			if (this.incoming.get(id) === request) this.incoming.delete(id);
			if (message !== null && !request.cancelled) this.write(message);
		};
		let gated: { readonly result: unknown } | undefined;
		try {
			if (this.requestGate !== null) gated = await this.requestGate(method, params);
			this.requestGuard?.(method, params);
		} catch (err) {
			answer(handlerErrorFrame(id, err, this.diagnostics));
			return;
		}
		// Cancelled or closed while it waited at the gate: never starts.
		if (request.cancelled || this.closed) {
			answer(null);
			return;
		}
		if (gated !== undefined) {
			answer({ jsonrpc: "2.0", id, result: gated.result });
			return;
		}
		const handler = this.requestHandlers.get(method);
		if (!handler && !this.fallbackRequestHandler) {
			// The method name never goes back out. Bounding it was not enough: it is
			// peer-controlled text on a channel where every message is authored by this
			// process, and the client already knows which method it called. The frame
			// carries fixed host text plus the `method_not_found` code.
			answer(jsonRpcError(id, -32601, ACP_METHOD_NOT_FOUND_MESSAGE, acpErrorData({ code: "method_not_found" })));
			return;
		}
		try {
			const result = await (handler ? handler(params) : this.fallbackRequestHandler?.(method, params));
			answer({ jsonrpc: "2.0", id, result });
		} catch (err) {
			answer(handlerErrorFrame(id, err, this.diagnostics));
		}
	}

	private runCloseHandler(handler: CloseHandler): void {
		try {
			handler();
		} catch (err) {
			try {
				this.diagnostics?.(`close handler failed: ${errorMessage(err)}`);
			} catch {
				/* Diagnostic reporting must not block remaining close handlers or abort closure. */
			}
		}
	}

	private markClosed(reason: unknown): void {
		if (this.isClosed) return;
		this.isClosed = true;
		const message = errorMessage(reason);
		const dropped = this.outputQueue.splice(0, this.outputQueue.length);
		this.queuedOutputBytes = 0;
		this.activeWriteBytes = 0;
		this.inFlightSinkBytes = 0;
		for (const entry of dropped) entry.settle?.({ handedOff: false, reason: message });
		for (const fail of [...this.inFlightWrites]) fail(message);
		this.inFlightWrites.clear();
		this.failAll(reason);
		try {
			this.output.removeListener("drain", this.onOutputDrain);
		} catch {
			/* Close handlers still run even if removing the drain listener throws. */
		}
		for (const handler of this.closeHandlers) this.runCloseHandler(handler);
		this.closeHandlers.clear();
	}

	private failAll(reason: unknown): void {
		for (const [id, pending] of this.pending.entries()) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(reason);
			this.pending.delete(id);
		}
	}
}

export function createStdioServerTransport(options: StdioServerTransportOptions = {}): AcpBootablePeerTransport {
	return new StreamJsonRpcPeerTransport(options);
}
