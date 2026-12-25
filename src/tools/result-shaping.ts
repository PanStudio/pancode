// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { writeFileSync } from "node:fs";
import { readdir, rm, rmdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { BASH_HARD_CAP_BYTES } from "../core/bash-exec.js";
import { DEFAULT_SETTINGS } from "../core/defaults.js";
import { sha256Hex } from "../core/hash.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { relativePathEscapes } from "../core/path-containment.js";
import { isMcpToolName, ToolNames } from "../core/tool-names.js";
import { INSTRUCTION_SHAPED_NOTE } from "../core/untrusted-content.js";
import { pancodeStateDir } from "../core/xdg.js";
import { acceptsImageInput } from "../domains/providers/image-input.js";
import { backgroundShellOutcome, type CollectedShellRecord } from "./background-work.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import {
	boundedToolResultExcerpt,
	deterministicToolResultDigest,
	fitDispositionHeader,
	formatUnstoredToolResultRetrieval,
	normalizeToolResultDisposition,
	projectToolResultContext,
	type ToolResultDigest,
	type ToolResultDisposition,
	type ToolResultDispositionFallback,
	type ToolResultDispositionMetadata,
	textToolResultDigest,
} from "./result-disposition.js";
import type { ToolResult, ToolResultDetails, ToolSpec } from "./tool-spec.js";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, formatSize, truncateTail, truncateTailAtToken } from "./truncate.js";
import { byteLength, truncateUtf8, utf8Prefix } from "./truncate-utf8.js";

// Backstop for tools without an explicit resultSizePolicy. Session settings may
// lower or raise this fallback, while explicit per-tool policies remain tighter.
export const DEFAULT_TOOL_RESULT_MAX_BYTES = DEFAULT_MAX_BYTES;
const RESULT_TRUNCATION_MARKER = "\n[tool result truncated]";
// Scratch offload ceiling per saved text artifact; independent of prompt size (Bash overrides to 16 MiB) (#66).
const RESULT_OFFLOAD_MAX_BYTES = 10 * 1024 * 1024;
const TAIL_NOTICE_RESERVE_BYTES = 512;
// Retention horizon for scratch offload files swept asynchronously on session turns (#66).
const TOOL_OFFLOAD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type ToolResultShapeContext = Pick<
	ToolInvokeOptions,
	"sessionId" | "toolCallId" | "toolResultMaxBytes" | "supportsImages"
>;

/**
 * Trusted effective sizing resolved for one invocation and carried across digest,
 * shaping, collected background shells and single-call gateway delegation (#66).
 */
export interface ResolvedResultSizing {
	readonly maxBytes: number;
	readonly imageMaxBytes?: number;
	readonly strictFit: boolean;
	readonly followUpHint?: string;
	readonly offloadMaxBytes?: number;
	readonly collectedShell?: CollectedShellRecord;
	readonly delegated?: true;
	/** Model-facing approval fact line to fit inside the byte bound for scoped results (#66). */
	readonly approvalNote?: string;
	/** True when upstream MCP rendering already truncated source bytes, so pointers stay retained-only (#66). */
	readonly sourceTruncated?: true;
}

/** Trusted in-process marker for MCP results whose upstream 1 MiB source rendering was truncated (#66). */
const sourceTruncatedResults = new WeakSet<ToolResult>();

/** Mark an MCP result whose upstream rendering was truncated so later refits keep retained-only pointers (#66). */
export function markSourceTruncatedResult<T extends ToolResult>(result: T): T {
	sourceTruncatedResults.add(result);
	return result;
}

/** True when a tool result was marked in-process as upstream source-truncated (#66). */
export function isSourceTruncatedResult(result: ToolResult): boolean {
	return sourceTruncatedResults.has(result);
}

/**
 * Chain results (`details.chainResults` identity) whose model-facing text had
 * `INSTRUCTION_SHAPED_NOTE` stripped from the body and relocated to the head (#66).
 */
const relocatedWarningChains = new WeakSet<object>();

/** True when warning preservation relocated `INSTRUCTION_SHAPED_NOTE` out of a chain body (#66). */
export function chainWarningRelocated(chainResults: object): boolean {
	return relocatedWarningChains.has(chainResults);
}

/**
 * Resolve the invocation's effective `context.toolResultMaxBytes` allowance (#66).
 * Missing or invalid values fall back to `DEFAULT_SETTINGS.context.toolResultMaxBytes` (65536).
 * Positive finite values floor to an integer without clamping up to 4096 so internal
 * remainder slices keep their exact budget; zero means exhaustion, not an omitted setting.
 */
export function invocationToolResultMaxBytes(context?: Pick<ToolInvokeOptions, "toolResultMaxBytes">): number {
	const value = context?.toolResultMaxBytes;
	if (typeof value === "number" && Number.isFinite(value)) {
		if (value === 0) return 0;
		if (value > 0) return Math.floor(value);
	}
	return DEFAULT_SETTINGS.context.toolResultMaxBytes;
}

/** Opted-in tool identities whose model projection honors `context.toolResultMaxBytes` end to end (#66). */
export function isScopedResultBudgetSpec(spec: ToolSpec): boolean {
	return spec.name === ToolNames.Bash || isMcpToolName(spec.name);
}

function mergeDetails(details: ToolResultDetails | undefined, resultSize: Record<string, unknown>): ToolResultDetails {
	return { ...(details ?? {}), resultSize };
}

function maxBytesFor(
	spec: ToolSpec,
	context?: ToolResultShapeContext,
	scoped = isScopedResultBudgetSpec(spec),
): number {
	const configured = spec.metadata?.resultSizePolicy?.maxBytes;
	const policyMax =
		typeof configured === "number" && Number.isFinite(configured) && configured > 0
			? Math.floor(configured)
			: DEFAULT_TOOL_RESULT_MAX_BYTES;
	if (scoped) {
		return Math.min(policyMax, invocationToolResultMaxBytes(context));
	}
	const sessionMax = context?.toolResultMaxBytes;
	return typeof sessionMax === "number" && Number.isFinite(sessionMax) && sessionMax > 0
		? Math.min(policyMax, Math.floor(sessionMax))
		: policyMax;
}

function followUpHint(spec: ToolSpec, sizing?: ResolvedResultSizing): string {
	return (
		sizing?.followUpHint ??
		spec.metadata?.resultSizePolicy?.followUpHint ??
		"Use a narrower query, offset/limit arguments, or a more specific tool call to inspect the omitted content."
	);
}

function offloadMaxBytesFor(spec: ToolSpec, sizing?: ResolvedResultSizing): number {
	if (sizing?.offloadMaxBytes !== undefined) return sizing.offloadMaxBytes;
	const configured = spec.metadata?.resultSizePolicy?.offloadMaxBytes;
	return typeof configured === "number" && Number.isFinite(configured) && configured > 0
		? Math.floor(configured)
		: RESULT_OFFLOAD_MAX_BYTES;
}

/**
 * Resolve effective sizing for one tool invocation from its spec, invocation context,
 * and any trusted in-process projection records (collected shell, single-call gateway
 * child, or mixed-media MCP observation ceiling) (#66).
 */
export function resolveResultSizing(
	spec: ToolSpec,
	context?: ToolResultShapeContext,
	extras?: {
		collectedShell?: CollectedShellRecord;
		nested?: ResolvedResultSizing;
		mixedMediaMaxBytes?: number;
		sourceTruncated?: true;
	},
): ResolvedResultSizing {
	const mixedCap = extras?.mixedMediaMaxBytes;
	if (extras?.collectedShell !== undefined) {
		const cap = Math.min(
			BASH_HARD_CAP_BYTES,
			invocationToolResultMaxBytes(context),
			mixedCap ?? Number.POSITIVE_INFINITY,
		);
		return {
			maxBytes: cap,
			strictFit: true,
			followUpHint: "Use a narrower command or a dedicated verification/read/search tool to inspect omitted output.",
			offloadMaxBytes: BASH_HARD_CAP_BYTES,
			collectedShell: extras.collectedShell,
		};
	}
	// Inherit delegated sizing only from trusted opted-in children (`strictFit: true`); other
	// capabilities (such as extension commands) stay on the gateway's own 600,000-byte policy (#66).
	if (extras?.nested?.strictFit) {
		const { approvalNote: _childApprovalNote, ...child } = extras.nested;
		const outerCap = invocationToolResultMaxBytes(context);
		const maxBytes = Math.min(child.maxBytes, outerCap, mixedCap ?? Number.POSITIVE_INFINITY);
		const imageMaxBytes =
			mixedCap !== undefined
				? maxBytes
				: child.imageMaxBytes === undefined
					? undefined
					: Math.min(child.imageMaxBytes, outerCap);
		return {
			...child,
			maxBytes,
			strictFit: true,
			...(imageMaxBytes === undefined ? {} : { imageMaxBytes }),
			...(extras.sourceTruncated === true ? { sourceTruncated: true as const } : {}),
			delegated: true,
		};
	}
	const scoped = isScopedResultBudgetSpec(spec) || mixedCap !== undefined;
	const baseMax = maxBytesFor(spec, context, scoped);
	const maxBytes = mixedCap === undefined ? baseMax : Math.min(baseMax, mixedCap);
	const configuredImageMax = spec.metadata?.resultSizePolicy?.imageMaxBytes;
	const imageMaxBytes =
		mixedCap !== undefined
			? maxBytes
			: typeof configuredImageMax === "number" && Number.isFinite(configuredImageMax) && configuredImageMax > maxBytes
				? Math.min(
						Math.floor(configuredImageMax),
						scoped
							? invocationToolResultMaxBytes(context)
							: typeof context?.toolResultMaxBytes === "number" &&
									Number.isFinite(context.toolResultMaxBytes) &&
									context.toolResultMaxBytes > 0
								? Math.floor(context.toolResultMaxBytes)
								: Number.POSITIVE_INFINITY,
					)
				: undefined;
	return {
		maxBytes,
		strictFit: scoped,
		...(imageMaxBytes === undefined ? {} : { imageMaxBytes }),
		...(extras?.sourceTruncated === true ? { sourceTruncated: true as const } : {}),
		followUpHint: followUpHint(spec),
		offloadMaxBytes: offloadMaxBytesFor(spec),
	};
}

/**
 * Build the task-memory diagnostic from the same normalized disposition that
 * will shape model context. A tool without a declared disposition gets the
 * default byte-capped digest.
 */
export function toolResultDigestFor(
	spec: ToolSpec,
	result: ToolResult,
	requestedDisposition?: ToolResultDisposition,
	context?: ToolResultShapeContext,
	sizing?: ResolvedResultSizing,
): ToolResultDigest {
	const resolved = sizing ?? resolveResultSizing(spec, context);
	const text = result.modelContext ?? resultText(result);
	const disposition = resolved.delegated
		? null
		: normalizeToolResultDisposition(spec, resolved.maxBytes, requestedDisposition);
	if (disposition === null) {
		const projected = shapeTextToolResult(spec, result, context, requestedDisposition, resolved);
		return textToolResultDigest(projected.modelContext ?? resultText(projected), { outcome: result.kind });
	}
	const capturedBytes = capturedBytesFor(result, text);
	return deterministicToolResultDigest({
		text,
		kind: result.kind,
		details: result.details,
		disposition,
		capturedBytes,
		displayedBytes: Math.min(capturedBytes, disposition.presentation.maxBytes),
		offloadPath: existingOffloadPath(result.details),
		followUpHint: followUpHint(spec, resolved),
	});
}

function detailsRecord(details: ToolResultDetails | undefined, key: string): Record<string, unknown> | null {
	const candidate = details?.[key];
	return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate)
		? (candidate as Record<string, unknown>)
		: null;
}

/**
 * A result that already spilled its full text to scratch (the canonical
 * tail-biased presentation path via `resultSize.offloadPath`, or an OBSERVE
 * tool's envelope via `observation.offloadPath`) is left alone; a second pass
 * would only cut the deliberate continuation notice.
 */
function existingOffloadPath(details: ToolResultDetails | undefined): string | null {
	const fromResultSize = detailsRecord(details, "resultSize")?.offloadPath;
	if (typeof fromResultSize === "string" && fromResultSize.length > 0) return fromResultSize;
	const fromObservation = detailsRecord(details, "observation")?.offloadPath;
	return typeof fromObservation === "string" && fromObservation.length > 0 ? fromObservation : null;
}

function existingDisposition(details: ToolResultDetails | undefined): ToolResultDispositionMetadata | null {
	const disposition = detailsRecord(details, "resultDisposition");
	return disposition?.version === 1 && disposition.applications === 1
		? (disposition as unknown as ToolResultDispositionMetadata)
		: null;
}

function safePathSegment(value: string): string {
	const safe = value
		.trim()
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.slice(0, 128);
	return safe.length > 0 ? safe : "unnamed";
}

function offloadBody(text: string, bytes: number, maxBytes: number): string {
	if (bytes <= maxBytes) return text;
	const notice = `\n[PanCode scratch output truncated at ${maxBytes} bytes; original size ${bytes} bytes]`;
	const prefixBudget = maxBytes - byteLength(notice);
	return `${truncateUtf8(text, Math.max(0, prefixBudget), "")}${notice}`;
}

interface ToolOffloadSweepResult {
	removed: number;
	skipped: number;
}

/** A loop turn that never keeps the process alive: an exiting process simply abandons the sweep. */
function unrefTurn(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve).unref());
}

/**
 * Remove regular offload files older than the retention cap. Every listing, stat and removal is an asynchronous fs
 * call with a loop turn after it, so a state directory of 10,000 spills never holds input for the scan. A stop
 * request ends the sweep at the next file; an unfinished sweep runs again on the next launch.
 */
async function sweepExpiredToolOffloads(
	now = Date.now(),
	stopped: () => boolean = () => false,
): Promise<ToolOffloadSweepResult> {
	const root = join(pancodeStateDir(), "scratch");
	const cutoff = now - TOOL_OFFLOAD_MAX_AGE_MS;
	let removed = 0;
	let skipped = 0;
	const tolerate = (error: unknown): void => {
		if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") skipped += 1;
	};
	// One level of nesting: the session directory, and the MCP downloads directory inside it.
	const sweepDir = async (dir: string, nested: boolean): Promise<boolean> => {
		for (const entry of await readdir(dir, { withFileTypes: true })) {
			await unrefTurn();
			if (stopped()) return false;
			const path = join(dir, entry.name);
			if (!nested && entry.isDirectory() && entry.name === MCP_DOWNLOADS_DIR) {
				if (!(await sweepDir(path, true))) return false;
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				if ((await stat(path)).mtimeMs >= cutoff) continue;
				await rm(path, { force: true });
				removed += 1;
			} catch (error) {
				tolerate(error);
			}
		}
		try {
			if ((await readdir(dir)).length === 0) await rmdir(dir);
		} catch (error) {
			tolerate(error);
		}
		return true;
	};
	try {
		for (const session of await readdir(root, { withFileTypes: true })) {
			if (stopped()) break;
			// `land-index/` holds live preview indexes whose copied git index preserves old mtimes.
			if (!session.isDirectory() || session.name === "land-index") continue;
			try {
				if (!(await sweepDir(join(root, session.name), false))) break;
			} catch (error) {
				tolerate(error);
			}
		}
	} catch (error) {
		tolerate(error);
	}
	return { removed, skipped };
}

/** Start the retention sweep once the session takes turns. Errors are swallowed; the returned hook stops it. */
export function startToolOffloadSweep(): () => void {
	let stopped = false;
	sweepExpiredToolOffloads(Date.now(), () => stopped).catch(() => {});
	return () => {
		stopped = true;
	};
}

/**
 * Persist the full text of a tool result to a per-session scratch file and
 * return its path (or null if the write fails). Self-shaping callers use this
 * to spill complete output before truncating and set
 * `details.resultSize.offloadPath`; canonical disposition shaping also uses it
 * once when presentation or model context omits captured content.
 *
 * The file is named by the sha256 of the captured text, so the path is a pure
 * function of the bytes: identical captures share one file and the
 * `retrieve=` header, the eviction marker, and the resume transcript carry the
 * same bytes every time, which is what keeps the prompt-cache prefix stable
 * across runs. Pass `digest` when the caller already hashed the text.
 */
/** The session's scratch directory, where offloads and MCP downloads live under the retention sweep. */
export function toolOffloadDir(sessionId: string | undefined, stateDir = pancodeStateDir()): string {
	return join(stateDir, "scratch", safePathSegment(sessionId ?? "no-session"));
}

/** Files an MCP tool result offered for download (experimental files extension), inside {@link toolOffloadDir}. */
export const MCP_DOWNLOADS_DIR = "mcp-files";

type ToolOffloadOutcome = { ok: true; path: string } | { ok: false; error: string };

export function writeToolOffloadWithError(
	text: string,
	context: ToolResultShapeContext | undefined,
	maxBytes: number = RESULT_OFFLOAD_MAX_BYTES,
	digest: string = sha256Hex(text),
): ToolOffloadOutcome {
	try {
		const bytes = byteLength(text);
		const dir = toolOffloadDir(context?.sessionId);
		const path = join(dir, `${digest}.txt`);
		makeDirectorySync(dir, 0o700);
		writeFileSync(path, offloadBody(text, bytes, maxBytes), { encoding: "utf8", mode: 0o600 });
		return { ok: true, path };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

export function writeToolOffload(
	text: string,
	context: ToolResultShapeContext | undefined,
	maxBytes: number = RESULT_OFFLOAD_MAX_BYTES,
	digest: string = sha256Hex(text),
): string | null {
	const outcome = writeToolOffloadWithError(text, context, maxBytes, digest);
	return outcome.ok ? outcome.path : null;
}

/**
 * The one framing for an offload pointer, shared by every truncation notice.
 * The path is a read-only overflow copy under PanCode's state directory, and a
 * bare absolute path there reads to a model like somewhere it is working: an
 * observed run took the pointer as its working directory, wrote its notes
 * beside it, and never touched the repository again. Naming what the path is
 * costs a few tokens on truncated results and removes that reading.
 */
const OFFLOAD_POINTER_NOTE = "overflow copy, read-only; not the workspace";
const RETAINED_OFFLOAD_POINTER_NOTE = "retained rendering only, read-only; not the workspace";

/** `full: <path> (<note>)`, the exact form every truncation notice carries. */
export function offloadPointer(offloadPath: string): string {
	return `full: ${offloadPath} (${OFFLOAD_POINTER_NOTE})`;
}

/** `retained: <path> (<note>)`, used when upstream source bytes were already truncated so no full copy exists (#66). */
export function retainedOffloadPointer(offloadPath: string): string {
	return `retained: ${offloadPath} (${RETAINED_OFFLOAD_POINTER_NOTE})`;
}

/**
 * True when filePath points inside this session's offload scratch directory
 * (where {@link writeToolOffload} spills full results). Reads of the session's
 * own offloaded output are exempt from the per-turn observation pool: the
 * "full: <path>" escape hatch a truncation stub offers must stay readable
 * exactly when that pool is exhausted, which is when the stub appears.
 */
export function isSessionOffloadPath(filePath: string, sessionId: string | undefined): boolean {
	const dir = toolOffloadDir(sessionId);
	const rel = relative(dir, resolve(filePath));
	if (!relativePathEscapes(relative(join(dir, MCP_DOWNLOADS_DIR), resolve(filePath)))) return false;
	return rel.length > 0 && !relativePathEscapes(rel);
}

function bracketedHintText(hint: string, offload: ToolOffloadOutcome, sourceTruncated = false): string {
	if (offload.ok) {
		return sourceTruncated
			? `${hint} ${retainedOffloadPointer(offload.path)}; read it with offset and limit to inspect the retained rendering.`
			: `${hint} ${offloadPointer(offload.path)}; read it with offset and limit to inspect the rest.`;
	}
	return sourceTruncated
		? `${hint} Could not save retained output: ${offload.error}.`
		: `${hint} Could not save full output: ${offload.error}.`;
}

function bracketedHint(spec: ToolSpec, offload: ToolOffloadOutcome, sizing?: ResolvedResultSizing): string {
	return bracketedHintText(followUpHint(spec, sizing), offload, sizing?.sourceTruncated === true);
}

function reuseOrWriteOffload(
	text: string,
	details: ToolResultDetails | undefined,
	context: ToolResultShapeContext | undefined,
	offloadMaxBytes: number,
): ToolOffloadOutcome {
	const prior = existingOffloadPath(details);
	if (prior !== null) return { ok: true, path: prior };
	return writeToolOffloadWithError(text, context, offloadMaxBytes);
}

/** Build a parseable JSON overflow stub that fits strictly inside `maxBytes` without cutting mid-document (#66). */
function fitScopedJsonStub(
	maxBytes: number,
	offload: ToolOffloadOutcome,
	next: string,
	sourceTruncated = false,
): string {
	if (maxBytes <= 0) return "";
	const offloadNote = sourceTruncated ? RETAINED_OFFLOAD_POINTER_NOTE : OFFLOAD_POINTER_NOTE;
	const candidates = [
		JSON.stringify({
			error: `result exceeded ${maxBytes} bytes`,
			...(offload.ok ? { offloadPath: offload.path, offloadPathNote: offloadNote } : { offloadError: offload.error }),
			next,
		}),
		JSON.stringify({
			error: `result exceeded ${maxBytes} bytes`,
			...(offload.ok ? { offloadPath: offload.path, offloadPathNote: offloadNote } : { offloadError: offload.error }),
		}),
		JSON.stringify({
			error: `result exceeded ${maxBytes} bytes`,
			...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
		}),
		JSON.stringify({
			error: "truncated",
			...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
		}),
		JSON.stringify({ truncated: true }),
		"{}",
	];
	for (const stub of candidates) {
		if (byteLength(stub) <= maxBytes) return stub;
	}
	return "";
}

function cutScopedBody(body: string, budget: number, overflow: "head" | "tail" | "head-tail"): string {
	if (budget <= 0 || body.length === 0) return "";
	if (byteLength(body) <= budget) return body;
	if (overflow === "tail") {
		return truncateTail(body, { maxBytes: budget, maxLines: Number.MAX_SAFE_INTEGER }).content;
	}
	if (overflow === "head-tail") {
		return boundedToolResultExcerpt(body, budget, "head-tail");
	}
	return utf8Prefix(body, budget);
}

/**
 * Fit text plus warning prefix, omission marker, offload pointer and optional follow-up hint strictly
 * inside `maxBytes` (#66). Charges prefix and suffix UTF-8 bytes first, drops the optional hint before
 * shrinking to a compact truthful receipt, and never splits a UTF-8 code point or exposes hidden body text.
 */
function fitScopedTextWithNotice(input: {
	text: string;
	maxBytes: number;
	overflow: "head" | "tail" | "head-tail";
	hint: string;
	offload: ToolOffloadOutcome;
	/** Mandatory approval fact line placed before any warning or leading prefix (#66). */
	approvalPrefix?: string;
	leadingPrefix?: string;
	omitOffloadInSuffix?: boolean;
	/** Keep retained-only receipts when upstream MCP rendering already truncated source bytes (#66). */
	sourceTruncated?: boolean;
}): string {
	const { maxBytes, overflow, hint, offload } = input;
	const sourceTruncated = input.sourceTruncated === true;
	if (maxBytes <= 0) return "";
	const warning = INSTRUCTION_SHAPED_NOTE;
	const hasWarning = input.text.includes(warning) || (input.leadingPrefix?.includes(warning) ?? false);
	const strippedText = hasWarning ? input.text.split(warning).join("").trimStart() : input.text;
	const strippedLeading =
		input.leadingPrefix === undefined
			? ""
			: hasWarning
				? input.leadingPrefix.split(warning).join("").trimStart()
				: input.leadingPrefix;
	const approvalPrefix = input.approvalPrefix ?? "";
	const prefixParts = [
		...(approvalPrefix.length > 0 ? [approvalPrefix] : []),
		...(hasWarning ? [`${warning}\n\n`] : []),
		...(strippedLeading.length > 0 ? [strippedLeading] : []),
	];
	const prefix = prefixParts.join("");
	const fullCandidate = `${prefix}${strippedText}`;
	if (byteLength(fullCandidate) <= maxBytes) return fullCandidate;

	const pointer = (offloadPath: string): string =>
		sourceTruncated ? retainedOffloadPointer(offloadPath) : offloadPointer(offloadPath);
	const shortPointer = (offloadPath: string): string =>
		sourceTruncated ? `retained: ${offloadPath}` : `full: ${offloadPath}`;
	const receiptBody = input.omitOffloadInSuffix
		? `truncated to fit ${maxBytes} bytes`
		: offload.ok
			? pointer(offload.path)
			: sourceTruncated
				? `Could not save retained output: ${offload.error}.`
				: `Could not save full output: ${offload.error}.`;
	const suffixes = [
		`${RESULT_TRUNCATION_MARKER}\n\n[${input.omitOffloadInSuffix ? `${hint} Output truncated to fit ${maxBytes} bytes.` : bracketedHintText(hint, offload, sourceTruncated)}]`,
		`${RESULT_TRUNCATION_MARKER}\n\n[${receiptBody}]`,
		`\n[truncated; ${receiptBody}]`,
		offload.ok && !input.omitOffloadInSuffix ? `\n[truncated; ${shortPointer(offload.path)}]` : "\n[truncated]",
	];
	const prefixBytes = byteLength(prefix);
	for (const suffix of suffixes) {
		const suffixBytes = byteLength(suffix);
		if (prefixBytes + suffixBytes <= maxBytes) {
			const bodyBudget = maxBytes - prefixBytes - suffixBytes;
			const body = cutScopedBody(strippedText, bodyBudget, overflow);
			if (body.length === 0) {
				const trimmedSuffix = suffix.replace(/^\n+/u, "");
				const sep = prefix.length > 0 && !prefix.endsWith("\n") ? "\n" : "";
				const joined = `${prefix}${sep}${trimmedSuffix}`;
				if (byteLength(joined) <= maxBytes) return joined;
			}
			return `${prefix}${body}${suffix}`;
		}
	}
	const compactReceipt = offload.ok
		? `[truncated; ${pointer(offload.path)}]`
		: sourceTruncated
			? "[truncated; retained output unavailable]"
			: "[truncated; full output unavailable]";
	const minReceipt = offload.ok ? `[truncated; ${shortPointer(offload.path)}]` : "[truncated]";
	const compactCandidates: string[] = [];
	if (approvalPrefix.length > 0) {
		if (hasWarning) compactCandidates.push(`${approvalPrefix}${warning}\n${compactReceipt}`);
		compactCandidates.push(`${approvalPrefix}${compactReceipt}`);
		compactCandidates.push(`${approvalPrefix}${minReceipt}`);
		compactCandidates.push(`${approvalPrefix}[truncated]`);
		compactCandidates.push(approvalPrefix.trimEnd());
	}
	if (hasWarning) {
		compactCandidates.push(`${warning}\n${compactReceipt}`);
		compactCandidates.push(`${warning}\n${minReceipt}`);
		compactCandidates.push(warning);
	}
	compactCandidates.push(compactReceipt, minReceipt, "[truncated]");
	for (const candidate of compactCandidates) {
		if (byteLength(candidate) <= maxBytes) return candidate;
	}
	return utf8Prefix(approvalPrefix.length > 0 ? approvalPrefix : hasWarning ? warning : minReceipt, maxBytes);
}

/**
 * Backstop for an oversize result that declared itself JSON via
 * `details.observation.format`. Cutting mid-document would hand the model
 * unparseable JSON, so the whole payload is offloaded and replaced with a
 * parseable stub carrying the path and the exact continuation call.
 */
function shapeJsonOverflow(
	spec: ToolSpec,
	result: ToolResult,
	text: string,
	bytes: number,
	maxBytes: number,
	context: ToolResultShapeContext | undefined,
	offloadMaxBytes: number,
	sizing?: ResolvedResultSizing,
): ToolResult {
	const observation = detailsRecord(result.details, "observation");
	const offload = sizing?.strictFit
		? reuseOrWriteOffload(text, result.details, context, offloadMaxBytes)
		: writeToolOffloadWithError(text, context, offloadMaxBytes);
	const next =
		typeof observation?.next === "string" && observation.next.length > 0 ? observation.next : followUpHint(spec, sizing);
	const sourceTruncated = sizing?.sourceTruncated === true;
	const notePrefix = sizing?.strictFit && sizing.approvalNote !== undefined ? `${sizing.approvalNote}\n` : "";
	const noteBytes = byteLength(notePrefix);
	const stub = sizing?.strictFit
		? noteBytes > 0 && noteBytes < maxBytes
			? `${notePrefix}${fitScopedJsonStub(maxBytes - noteBytes, offload, next, sourceTruncated)}`
			: noteBytes > 0 && noteBytes === maxBytes
				? notePrefix
				: fitScopedJsonStub(maxBytes, offload, next, sourceTruncated)
		: JSON.stringify({
				error: `result exceeded ${maxBytes} bytes`,
				...(offload.ok
					? {
							offloadPath: offload.path,
							offloadPathNote: sourceTruncated ? RETAINED_OFFLOAD_POINTER_NOTE : OFFLOAD_POINTER_NOTE,
						}
					: { offloadError: offload.error }),
				next,
			});
	const resultSize = {
		bytes,
		shownBytes: byteLength(stub),
		maxBytes,
		truncated: true,
		policy: spec.metadata?.resultSizePolicy?.kind ?? "truncate",
		followUpHint: followUpHint(spec, sizing),
		...(sourceTruncated ? { sourceTruncated: true } : {}),
		...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
	};
	if (result.kind === "ok") {
		return { ...result, output: stub, details: mergeDetails(result.details, resultSize) };
	}
	return { ...result, message: stub, details: mergeDetails(result.details, resultSize) };
}

function shapeTailOverflow(
	spec: ToolSpec,
	result: ToolResult,
	text: string,
	bytes: number,
	maxBytes: number,
	context: ToolResultShapeContext | undefined,
	offloadMaxBytes: number,
	sizing?: ResolvedResultSizing,
): ToolResult {
	const sourceTruncated = sizing?.sourceTruncated === true;
	const offload = sizing?.strictFit
		? reuseOrWriteOffload(text, result.details, context, offloadMaxBytes)
		: writeToolOffloadWithError(text, context, offloadMaxBytes);
	const formatTailNote = (truncation: ReturnType<typeof truncateTailAtToken>): string => {
		const startLine = truncation.totalLines - truncation.outputLines + 1;
		const scope = truncation.lastLinePartial
			? `last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is large)`
			: `lines ${startLine}-${truncation.totalLines} of ${truncation.totalLines}`;
		const location = offload.ok
			? sourceTruncated
				? ` Retained output saved to ${offload.path}; ${RETAINED_OFFLOAD_POINTER_NOTE}; read it with offset/limit.`
				: ` Full output saved to ${offload.path}; ${OFFLOAD_POINTER_NOTE}; read it with offset/limit.`
			: sourceTruncated
				? ` Could not save retained output: ${offload.error}.`
				: ` Could not save full output: ${offload.error}.`;
		return `[Output tail-truncated: showing ${scope} (${formatSize(maxBytes)} display limit).${location}]`;
	};
	let displayed: string;
	let shownBytes: number;
	if (sizing?.strictFit) {
		const notePrefix = sizing.approvalNote === undefined ? "" : `${sizing.approvalNote}\n`;
		const noteBytes = byteLength(notePrefix);
		const innerMaxBytes = maxBytes - noteBytes;
		const probe = truncateTailAtToken(text, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: Math.max(1, innerMaxBytes - TAIL_NOTICE_RESERVE_BYTES),
		});
		const probeNote = formatTailNote(probe);
		const reserve = byteLength(`\n\n${probeNote}`);
		if (innerMaxBytes > reserve) {
			let bodyBudget = innerMaxBytes - reserve;
			let truncation = truncateTailAtToken(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: Math.max(1, bodyBudget) });
			let note = formatTailNote(truncation);
			let candidate = `${notePrefix}${truncation.content}\n\n${note}`;
			if (byteLength(candidate) > maxBytes) {
				bodyBudget = Math.max(0, innerMaxBytes - byteLength(`\n\n${note}`));
				truncation =
					bodyBudget > 0
						? truncateTailAtToken(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: bodyBudget })
						: { ...truncation, content: "", outputBytes: 0, outputLines: 0 };
				note = formatTailNote(truncation);
				candidate = bodyBudget > 0 ? `${notePrefix}${truncation.content}\n\n${note}` : `${notePrefix}${note}`;
			}
			displayed =
				byteLength(candidate) <= maxBytes
					? candidate
					: fitScopedTextWithNotice({
							text,
							maxBytes,
							overflow: "tail",
							hint: followUpHint(spec, sizing),
							offload,
							...(notePrefix.length > 0 ? { approvalPrefix: notePrefix } : {}),
							...(sourceTruncated ? { sourceTruncated: true } : {}),
						});
			shownBytes = byteLength(displayed);
		} else {
			displayed = fitScopedTextWithNotice({
				text,
				maxBytes,
				overflow: "tail",
				hint: followUpHint(spec, sizing),
				offload,
				...(notePrefix.length > 0 ? { approvalPrefix: notePrefix } : {}),
				...(sourceTruncated ? { sourceTruncated: true } : {}),
			});
			shownBytes = byteLength(displayed);
		}
	} else {
		const truncation = truncateTailAtToken(text, {
			maxLines: DEFAULT_MAX_LINES,
			maxBytes: Math.max(1, maxBytes - TAIL_NOTICE_RESERVE_BYTES),
		});
		const note = formatTailNote(truncation);
		displayed = `${truncation.content}\n\n${note}`;
		shownBytes = truncation.outputBytes;
	}
	const resultSize = {
		bytes,
		shownBytes,
		maxBytes,
		truncated: true,
		policy: "tail",
		followUpHint: followUpHint(spec, sizing),
		...(sourceTruncated ? { sourceTruncated: true } : {}),
		...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
	};
	if (result.kind === "ok") return { ...result, output: displayed, details: mergeDetails(result.details, resultSize) };
	return { ...result, message: displayed, details: mergeDetails(result.details, resultSize) };
}

function shapeByteCappedToolResult(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	overflow: "head" | "tail" = "head",
	sizing?: ResolvedResultSizing,
): ToolResult {
	const strict = sizing?.strictFit === true;
	const maxBytes = sizing?.maxBytes ?? maxBytesFor(spec, context);
	const offloadMaxBytes = offloadMaxBytesFor(spec, sizing);
	const text = result.kind === "ok" ? result.output : result.message;
	const modelText = result.modelContext;
	if (!strict) {
		if (existingOffloadPath(result.details) !== null) return result;
		const bytes = byteLength(text);
		if (bytes <= maxBytes) return result;
		const observation = detailsRecord(result.details, "observation");
		if (observation?.format === "json") {
			return shapeJsonOverflow(spec, result, text, bytes, maxBytes, context, offloadMaxBytes, sizing);
		}
		if (overflow === "tail") {
			return shapeTailOverflow(spec, result, text, bytes, maxBytes, context, offloadMaxBytes, sizing);
		}
		const truncated = truncateUtf8(text, maxBytes, RESULT_TRUNCATION_MARKER);
		const offload = writeToolOffloadWithError(text, context, offloadMaxBytes);
		const resultSize = {
			bytes,
			shownBytes: byteLength(truncated),
			maxBytes,
			truncated: true,
			policy: spec.metadata?.resultSizePolicy?.kind ?? "truncate",
			followUpHint: followUpHint(spec, sizing),
			...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
		};
		if (result.kind === "ok") {
			return {
				...result,
				output: `${truncated}\n\n[${bracketedHint(spec, offload, sizing)}]`,
				details: mergeDetails(result.details, resultSize),
			};
		}
		return {
			...result,
			message: `${truncated}\n\n[${bracketedHint(spec, offload, sizing)}]`,
			details: mergeDetails(result.details, resultSize),
		};
	}

	// Scoped strict path (#66): reuse existing offloads without skipping final size checks,
	// fit notices and any approval fact line inside `maxBytes`, and check `modelContext`
	// independently of operator display.
	const sourceTruncated = sizing?.sourceTruncated === true;
	const notePrefix = sizing?.approvalNote === undefined ? "" : `${sizing.approvalNote}\n`;
	const textCandidate = notePrefix.length > 0 ? `${notePrefix}${text}` : text;
	const modelCandidate =
		modelText === undefined ? undefined : notePrefix.length > 0 ? `${notePrefix}${modelText}` : modelText;
	const bytes = byteLength(text);
	const modelBytes = modelText === undefined ? 0 : byteLength(modelText);
	const textFits = byteLength(textCandidate) <= maxBytes;
	const modelFits = modelCandidate === undefined || byteLength(modelCandidate) <= maxBytes;
	if (textFits && modelFits) {
		if (notePrefix.length === 0) return result;
		const existingSize = detailsRecord(result.details, "resultSize");
		const nextDetails =
			existingSize !== null
				? mergeDetails(result.details, {
						...existingSize,
						shownBytes: byteLength(textCandidate),
						...(sourceTruncated ? { sourceTruncated: true } : {}),
					})
				: result.details;
		if (result.kind === "ok") {
			return {
				...result,
				output: textCandidate,
				...(modelCandidate === undefined ? {} : { modelContext: modelCandidate }),
				...(nextDetails === undefined ? {} : { details: nextDetails }),
			};
		}
		return {
			...result,
			message: textCandidate,
			...(modelCandidate === undefined ? {} : { modelContext: modelCandidate }),
			...(nextDetails === undefined ? {} : { details: nextDetails }),
		};
	}

	const observation = detailsRecord(result.details, "observation");
	if (observation?.format === "json" && !textFits) {
		const jsonShaped = shapeJsonOverflow(spec, result, text, bytes, maxBytes, context, offloadMaxBytes, sizing);
		if (modelText === undefined) return jsonShaped;
		return { ...jsonShaped, modelContext: resultText(jsonShaped) };
	}
	if (overflow === "tail" && !textFits && modelText === undefined) {
		return shapeTailOverflow(spec, result, text, bytes, maxBytes, context, offloadMaxBytes, sizing);
	}

	const offloadSource = !modelFits && modelText !== undefined && modelBytes >= bytes ? modelText : text;
	const offload = reuseOrWriteOffload(offloadSource, result.details, context, offloadMaxBytes);
	const hint = followUpHint(spec, sizing);
	const fittedText = textFits
		? textCandidate
		: fitScopedTextWithNotice({
				text,
				maxBytes,
				overflow,
				hint,
				offload,
				...(notePrefix.length > 0 ? { approvalPrefix: notePrefix } : {}),
				...(sourceTruncated ? { sourceTruncated: true } : {}),
			});
	const fittedModel =
		modelCandidate === undefined
			? undefined
			: modelFits
				? modelCandidate
				: fitScopedTextWithNotice({
						text: modelText ?? "",
						maxBytes,
						overflow,
						hint,
						offload,
						...(notePrefix.length > 0 ? { approvalPrefix: notePrefix } : {}),
						...(sourceTruncated ? { sourceTruncated: true } : {}),
					});
	const currentSize = detailsRecord(result.details, "resultSize");
	const resultSize = {
		bytes: Math.max(bytes, numberField(currentSize, "bytes") ?? 0),
		shownBytes: byteLength(fittedText),
		maxBytes,
		truncated: true,
		policy: spec.metadata?.resultSizePolicy?.kind ?? "truncate",
		followUpHint: hint,
		...(sourceTruncated ? { sourceTruncated: true } : {}),
		...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
	};
	if (result.kind === "ok") {
		return {
			...result,
			output: fittedText,
			...(fittedModel === undefined ? {} : { modelContext: fittedModel }),
			details: mergeDetails(result.details, resultSize),
		};
	}
	return {
		...result,
		message: fittedText,
		...(fittedModel === undefined ? {} : { modelContext: fittedModel }),
		details: mergeDetails(result.details, resultSize),
	};
}

function specWithDisplayCap(spec: ToolSpec, maxBytes: number): ToolSpec {
	const metadata = spec.metadata;
	if (metadata === undefined) return spec;
	return {
		...spec,
		metadata: {
			...metadata,
			resultSizePolicy: { ...metadata.resultSizePolicy, maxBytes },
		},
	};
}

function resultText(result: ToolResult): string {
	return result.kind === "ok" ? result.output : result.message;
}

/**
 * The operator-facing trace of a disposition that was narrowed rather than
 * requested. Without it a throwing resolver degrades every call of that tool
 * to metadata-only with nothing on the transcript row to say so.
 */
function withFallbackNotice(result: ToolResult, fallback: ToolResultDispositionFallback): ToolResult {
	const note = `\n\n[result disposition fell back to metadata-only: ${fallback.reason} (${fallback.message}); the model received facts and retrieval only]`;
	return result.kind === "ok"
		? { ...result, output: `${result.output}${note}` }
		: { ...result, message: `${result.message}${note}` };
}

function numberField(record: Record<string, unknown> | null, key: string): number | null {
	const value = record?.[key];
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function capturedBytesFor(result: ToolResult, text: string): number {
	const declared = numberField(detailsRecord(result.details, "resultSize"), "bytes");
	return Math.max(byteLength(text), declared ?? 0);
}

function resultWasTruncated(result: ToolResult): boolean {
	return detailsRecord(result.details, "resultSize")?.truncated === true;
}

function withOffloadMetadata(
	result: ToolResult,
	offloadPath: string,
	capturedBytes: number,
	displayedBytes: number,
	maxBytes: number,
	hint: string,
): ToolResult {
	const current = detailsRecord(result.details, "resultSize") ?? {};
	const resultSize = {
		bytes: numberField(current, "bytes") ?? capturedBytes,
		shownBytes: numberField(current, "shownBytes") ?? displayedBytes,
		maxBytes: numberField(current, "maxBytes") ?? maxBytes,
		truncated: current.truncated === true,
		policy: typeof current.policy === "string" ? current.policy : "disposition",
		followUpHint: typeof current.followUpHint === "string" ? current.followUpHint : hint,
		...current,
		offloadPath,
	};
	return { ...result, details: mergeDetails(result.details, resultSize) };
}

/**
 * Trusted header/body boundary captured when canonical disposition projection runs (#66).
 * Refits and collected-shell re-shaping read this in-process record rather than re-parsing
 * model text for header prefixes, so stdout lines starting with `retrieve=`/`kind=`/`facts=`
 * can never spoof retrieval notices or consume header budget.
 */
interface DispositionProjectionRecord {
	readonly appliedMode: "full" | "bounded" | "summary" | "metadata-only";
	readonly kind: ToolResult["kind"];
	readonly capturedBytes: number;
	readonly displayedBytes: number;
	readonly truncated: boolean;
	readonly details: ToolResultDetails | undefined;
	readonly offloadPath: string | null;
	readonly offloadError?: string;
	readonly followUpHint: string;
	readonly provenance?: ToolResultDispositionMetadata["summaryProvenance"];
	readonly fallback?: ToolResultDispositionMetadata["fallback"];
	readonly prefixLines: ReadonlyArray<string>;
	readonly headerLines: ReadonlyArray<string>;
	readonly body: string;
	readonly hasRetrieval: boolean;
	readonly projectedText: string;
}

const dispositionProjectionRecords = new WeakMap<object, DispositionProjectionRecord>();

function recordDispositionProjection(
	result: ToolResult,
	metadata: ToolResultDispositionMetadata,
	record: DispositionProjectionRecord,
): ToolResult {
	dispositionProjectionRecords.set(result, record);
	dispositionProjectionRecords.set(metadata, record);
	return result;
}

function dispositionProjectionRecord(
	result: ToolResult,
	metadata?: ToolResultDispositionMetadata | null,
): DispositionProjectionRecord | undefined {
	const direct = dispositionProjectionRecords.get(result);
	if (direct !== undefined) return direct;
	if (metadata !== undefined && metadata !== null) {
		const fromMeta = dispositionProjectionRecords.get(metadata);
		if (fromMeta !== undefined) return fromMeta;
	}
	const rawMeta = detailsRecord(result.details, "resultDisposition");
	return rawMeta !== null ? dispositionProjectionRecords.get(rawMeta) : undefined;
}

/** Carry a trusted disposition projection record across in-process result clones (e.g. hook annotations) (#66). */
export function carryDispositionProjection(from: ToolResult, to: ToolResult): void {
	if (from === to) return;
	const record = dispositionProjectionRecord(from);
	if (record === undefined) return;
	dispositionProjectionRecords.set(to, record);
	const nextMeta = detailsRecord(to.details, "resultDisposition");
	if (nextMeta !== null) dispositionProjectionRecords.set(nextMeta, record);
}

/** Let go of the record of a call that has ended: nothing refits its result again, but the transcript keeps the metadata. */
export function releaseDispositionProjection(result: ToolResult): void {
	dispositionProjectionRecords.delete(result);
	const metadata = detailsRecord(result.details, "resultDisposition");
	if (metadata !== null) dispositionProjectionRecords.delete(metadata);
}

function collectHostPrefixLines(input: {
	approvalNote?: string;
	hasWarning: boolean;
	extraBefore: string;
	priorPrefixLines?: ReadonlyArray<string>;
}): string[] {
	const warning = INSTRUCTION_SHAPED_NOTE;
	const lines: string[] = [];
	const seen = new Set<string>();
	const pushUnique = (line: string): void => {
		if (line.length === 0) {
			if (lines.length > 0 && lines[lines.length - 1] !== "") lines.push("");
			return;
		}
		if (seen.has(line)) return;
		seen.add(line);
		lines.push(line);
	};
	if (input.approvalNote !== undefined && input.approvalNote.length > 0) {
		pushUnique(input.approvalNote);
	}
	for (const prior of input.priorPrefixLines ?? []) {
		if (prior.length === 0 || prior === warning) continue;
		pushUnique(prior);
	}
	if (input.hasWarning) {
		pushUnique(warning);
		lines.push("");
	}
	for (const raw of input.extraBefore.split("\n")) {
		const trimmed = raw.trimEnd();
		if (trimmed.length === 0 || trimmed === warning) continue;
		pushUnique(trimmed);
	}
	return lines;
}

function splitOuterAround(text: string, inner: string): { before: string; after: string } | null {
	if (inner.length === 0) return null;
	const index = text.indexOf(inner);
	if (index < 0) return null;
	return { before: text.slice(0, index), after: text.slice(index + inner.length) };
}

/**
 * Refit an already-dispositioned scoped result without reapplying its disposition from scratch (#66).
 * Uses the trusted in-process projection record instead of parsing stdout for header prefixes,
 * fits any approval note and warning inside the bound, emits a compact complete receipt when the
 * full header cannot fit, never exposes hidden body text for metadata-only results, and recounts metadata.
 */
function refitExistingDisposition(
	spec: ToolSpec,
	result: ToolResult,
	context: ToolResultShapeContext | undefined,
	sizing: ResolvedResultSizing,
	previous: ToolResultDispositionMetadata,
): ToolResult {
	const modelCap = Math.min(sizing.maxBytes, previous.context.maxBytes);
	const displayCap = Math.min(previous.presentation.maxBytes ?? modelCap, modelCap);
	const isMetadataOnly = previous.context.appliedMode === "metadata-only";
	const displayText = resultText(result);
	const modelText = result.modelContext ?? displayText;
	const hint = followUpHint(spec, sizing);
	const offloadMaxBytes = offloadMaxBytesFor(spec, sizing);
	const record = dispositionProjectionRecord(result, previous);
	const warning = INSTRUCTION_SHAPED_NOTE;
	const notePrefix = sizing.approvalNote === undefined ? "" : `${sizing.approvalNote}\n`;

	const fitDisplay = (
		raw: string,
		cap: number,
		overflow: "head" | "tail",
		priorOffload: ToolOffloadOutcome | null,
	): { text: string; truncated: boolean; offload: ToolOffloadOutcome | null } => {
		const candidate = notePrefix.length > 0 ? `${notePrefix}${raw}` : raw;
		if (byteLength(candidate) <= cap) return { text: candidate, truncated: false, offload: priorOffload };
		const offload = priorOffload ?? reuseOrWriteOffload(raw, result.details, context, offloadMaxBytes);
		const fitted = fitScopedTextWithNotice({
			text: raw,
			maxBytes: cap,
			overflow,
			hint,
			offload,
			...(notePrefix.length > 0 ? { approvalPrefix: notePrefix } : {}),
		});
		return { text: fitted, truncated: true, offload };
	};

	const modelOverflow: "head" | "tail" | "head-tail" = previous.context.excerpt === "tail" ? "tail" : "head-tail";
	const displayOverflow: "head" | "tail" = previous.presentation.overflow === "tail" ? "tail" : "head";

	const modelCandidate = notePrefix.length > 0 ? `${notePrefix}${modelText}` : modelText;
	let fittedModelText: string;
	let modelTruncated = false;
	let modelOffload: ToolOffloadOutcome | null = null;
	let appliedMode = previous.context.appliedMode;
	let downgrade = previous.downgrade;
	let nextRecord: DispositionProjectionRecord | null = null;

	if (byteLength(modelCandidate) <= modelCap) {
		fittedModelText = modelCandidate;
		if (record !== undefined) {
			nextRecord = {
				...record,
				prefixLines: sizing.approvalNote === undefined ? record.prefixLines : [sizing.approvalNote, ...record.prefixLines],
				projectedText: fittedModelText,
			};
		}
	} else {
		modelTruncated = true;
		const outer = record !== undefined ? splitOuterAround(modelText, record.projectedText) : null;
		const extraBefore = outer?.before ?? "";
		const extraAfter = outer?.after ?? "";
		const hasWarning = modelText.includes(warning) || (record?.prefixLines.includes(warning) ?? false);
		const prefixLines = collectHostPrefixLines({
			...(sizing.approvalNote === undefined ? {} : { approvalNote: sizing.approvalNote }),
			hasWarning,
			extraBefore,
			...(record === undefined ? {} : { priorPrefixLines: record.prefixLines }),
		});
		const trustedPriorPath = record?.offloadPath ?? previous.offloadPath ?? existingOffloadPath(result.details);
		const trustedPriorError = record?.offloadError;

		if (isMetadataOnly) {
			const fittedHeader = fitDispositionHeader(
				{
					appliedMode: "metadata-only",
					kind: result.kind,
					capturedBytes: previous.capturedBytes,
					displayedBytes: previous.displayedBytes,
					truncated: previous.contextTruncated,
					details: result.details,
					offloadPath: trustedPriorPath,
					...(trustedPriorError === undefined ? {} : { offloadError: trustedPriorError }),
					followUpHint: hint,
					...(previous.summaryProvenance === undefined ? {} : { provenance: previous.summaryProvenance }),
					...(previous.fallback === undefined ? {} : { fallback: previous.fallback }),
					...(prefixLines.length > 0 ? { prefixLines } : {}),
				},
				modelCap,
			);
			fittedModelText = fittedHeader.text;
			nextRecord = {
				appliedMode: "metadata-only",
				kind: result.kind,
				capturedBytes: previous.capturedBytes,
				displayedBytes: previous.displayedBytes,
				truncated: previous.contextTruncated,
				details: result.details,
				offloadPath: trustedPriorPath,
				...(trustedPriorError === undefined ? {} : { offloadError: trustedPriorError }),
				followUpHint: hint,
				...(previous.summaryProvenance === undefined ? {} : { provenance: previous.summaryProvenance }),
				...(previous.fallback === undefined ? {} : { fallback: previous.fallback }),
				prefixLines,
				headerLines: fittedHeader.lines,
				body: "",
				hasRetrieval: fittedHeader.hasRetrieval,
				projectedText: fittedModelText,
			};
		} else {
			if (appliedMode === "full") {
				appliedMode = "bounded";
				downgrade = { from: "full", to: "bounded", reason: "hard-budget" };
			}
			const trustedBody = record !== undefined ? `${record.body}${extraAfter}` : modelText;
			modelOffload =
				trustedPriorPath !== null
					? { ok: true, path: trustedPriorPath }
					: writeToolOffloadWithError(trustedBody, context, offloadMaxBytes);
			const resolvedOffloadPath = modelOffload.ok ? modelOffload.path : null;
			const resolvedOffloadError = modelOffload.ok ? undefined : modelOffload.error;
			const fittedHeader = fitDispositionHeader(
				{
					appliedMode,
					kind: result.kind,
					capturedBytes: previous.capturedBytes,
					displayedBytes: previous.displayedBytes,
					truncated: true,
					details: result.details,
					offloadPath: resolvedOffloadPath,
					...(resolvedOffloadError === undefined ? {} : { offloadError: resolvedOffloadError }),
					followUpHint: hint,
					...(previous.summaryProvenance === undefined ? {} : { provenance: previous.summaryProvenance }),
					...(previous.fallback === undefined ? {} : { fallback: previous.fallback }),
					...(prefixLines.length > 0 ? { prefixLines } : {}),
				},
				modelCap,
			);
			const headerBytes = byteLength(fittedHeader.text);
			const bodyBudget = fittedHeader.hasRetrieval ? modelCap - headerBytes - 1 : 0;
			const excerpt = bodyBudget > 0 ? cutScopedBody(trustedBody, bodyBudget, modelOverflow) : "";
			fittedModelText = excerpt.length > 0 ? `${fittedHeader.text}\n${excerpt}` : fittedHeader.text;
			nextRecord = {
				appliedMode,
				kind: result.kind,
				capturedBytes: previous.capturedBytes,
				displayedBytes: previous.displayedBytes,
				truncated: true,
				details: result.details,
				offloadPath: resolvedOffloadPath,
				...(resolvedOffloadError === undefined ? {} : { offloadError: resolvedOffloadError }),
				followUpHint: hint,
				...(previous.summaryProvenance === undefined ? {} : { provenance: previous.summaryProvenance }),
				...(previous.fallback === undefined ? {} : { fallback: previous.fallback }),
				prefixLines,
				headerLines: fittedHeader.lines,
				body: excerpt,
				hasRetrieval: fittedHeader.hasRetrieval,
				projectedText: fittedModelText,
			};
		}
	}

	const fittedDisplay = fitDisplay(displayText, displayCap, displayOverflow, modelOffload);
	const offload = fittedDisplay.offload ?? modelOffload;
	const offloadPath = offload?.ok ? offload.path : (previous.offloadPath ?? existingOffloadPath(result.details));
	const offloadError = offload !== null && !offload.ok ? offload.error : undefined;

	const displayedBytes = byteLength(fittedDisplay.text);
	const contextBytes = byteLength(fittedModelText);
	const presentationTruncated = previous.presentationTruncated || fittedDisplay.truncated;
	const contextTruncated = previous.contextTruncated || modelTruncated;

	const nextDisposition: ToolResultDispositionMetadata = {
		...previous,
		presentation: { ...previous.presentation, maxBytes: displayCap, content: fittedDisplay.text },
		context: { ...previous.context, appliedMode, maxBytes: modelCap },
		displayedBytes,
		contextBytes,
		presentationTruncated,
		contextTruncated,
		...(downgrade === undefined ? {} : { downgrade }),
		...(offloadPath !== null && offloadPath !== undefined ? { offloadPath } : {}),
		...(contextTruncated && previous.retrieval === undefined
			? {
					retrieval:
						offloadPath !== null && offloadPath !== undefined
							? `read ${offloadPath} with offset and limit to retrieve omitted content`
							: formatUnstoredToolResultRetrieval(hint, offloadError),
				}
			: {}),
	};
	const details: ToolResultDetails = { ...(result.details ?? {}), resultDisposition: nextDisposition };
	const currentSize = detailsRecord(result.details, "resultSize");
	if (currentSize !== null) {
		details.resultSize = {
			...currentSize,
			shownBytes: displayedBytes,
			maxBytes: displayCap,
			truncated: currentSize.truncated === true || fittedDisplay.truncated,
			...(offloadPath !== null && offloadPath !== undefined ? { offloadPath } : {}),
			...(offloadError !== undefined ? { offloadError } : {}),
		};
	}
	const refitted: ToolResult = {
		...result,
		...(result.kind === "ok" ? { output: fittedDisplay.text } : { message: fittedDisplay.text }),
		modelContext: fittedModelText,
		details,
	};
	if (nextRecord !== null) return recordDispositionProjection(refitted, nextDisposition, nextRecord);
	return refitted;
}

/**
 * Fit a trusted collected background shell result inside the collecting invocation's budget (#66).
 * Uses the stored result's trusted in-process projection record rather than parsing stdout, emits a
 * compact complete receipt when the full header cannot fit, keeps shell id, outcome, stop facts and
 * retrieval metadata intact, and never reconstructs metadata-only output from display.
 */
function fitCollectedShellResult(
	spec: ToolSpec,
	result: ToolResult,
	context: ToolResultShapeContext | undefined,
	sizing: ResolvedResultSizing,
): ToolResult {
	const record = sizing.collectedShell;
	if (record === undefined) return result;
	const cap = sizing.maxBytes;
	const storedDisposition = existingDisposition(record.storedResult.details);
	const storedRec = dispositionProjectionRecord(record.storedResult, storedDisposition);
	const storedSize = detailsRecord(record.storedResult.details, "resultSize");
	const launchTruncated =
		storedDisposition !== null ? storedDisposition.contextTruncated : storedSize?.truncated === true;
	const isMetadataOnly = storedDisposition?.context.appliedMode === "metadata-only";
	const launchCapNote =
		cap > record.launchCapBytes && launchTruncated
			? `[shell output was bounded to ${record.launchCapBytes} bytes at launch; raising context.toolResultMaxBytes to ${cap} at collect time cannot restore bytes omitted at launch]`
			: "";
	const hint = followUpHint(spec, sizing);
	const offloadMaxBytes = offloadMaxBytesFor(spec, sizing);
	const storedModelBody = record.storedResult.modelContext ?? resultText(record.storedResult);
	const baseRendered = `${record.header}\n${storedModelBody}`;
	const compactShellHeader = backgroundShellOutcome({
		...record.shell,
		state: "finished",
		result: record.storedResult,
	});
	const notePrefix = sizing.approvalNote === undefined ? "" : `${sizing.approvalNote}\n`;
	const warning = INSTRUCTION_SHAPED_NOTE;

	const insertLaunchNote = (text: string): string => {
		if (launchCapNote.length === 0 || text.includes(launchCapNote)) return text;
		const headerIndex = text.indexOf(record.header);
		if (headerIndex < 0) return `${launchCapNote}\n${text}`;
		const after = headerIndex + record.header.length;
		return `${text.slice(0, after)}\n${launchCapNote}${text.slice(after)}`;
	};

	const fitOne = (
		raw: string,
		priorOffload: ToolOffloadOutcome | null,
	): { text: string; truncated: boolean; offload: ToolOffloadOutcome | null } => {
		const withNote = notePrefix.length > 0 ? `${notePrefix}${raw}` : raw;
		const candidate = insertLaunchNote(withNote);
		if (byteLength(candidate) <= cap) return { text: candidate, truncated: false, offload: priorOffload };

		const outer = splitOuterAround(raw, baseRendered);
		const extraBefore = outer?.before ?? "";
		const extraAfter = outer?.after ?? "";
		const hasWarning =
			raw.includes(warning) || storedModelBody.includes(warning) || (storedRec?.prefixLines.includes(warning) ?? false);
		const prefixLines = collectHostPrefixLines({
			...(sizing.approvalNote === undefined ? {} : { approvalNote: sizing.approvalNote }),
			hasWarning,
			extraBefore,
			...(storedRec === undefined ? {} : { priorPrefixLines: storedRec.prefixLines }),
		});
		const optionalLines = launchCapNote.length > 0 ? [launchCapNote] : [];
		const collectReason =
			cap < record.launchCapBytes ? `Shortened to collecting context.toolResultMaxBytes (${cap} bytes).` : hint;
		const trustedPriorPath =
			storedRec?.offloadPath ??
			storedDisposition?.offloadPath ??
			existingOffloadPath(record.storedResult.details) ??
			existingOffloadPath(result.details);

		if (storedDisposition !== null) {
			if (isMetadataOnly) {
				const fittedHeader = fitDispositionHeader(
					{
						appliedMode: "metadata-only",
						kind: record.storedResult.kind,
						capturedBytes: storedDisposition.capturedBytes,
						displayedBytes: storedDisposition.displayedBytes,
						truncated: storedDisposition.contextTruncated,
						details: record.storedResult.details,
						offloadPath: trustedPriorPath,
						...(storedRec?.offloadError === undefined ? {} : { offloadError: storedRec.offloadError }),
						followUpHint: hint,
						...(storedDisposition.summaryProvenance === undefined ? {} : { provenance: storedDisposition.summaryProvenance }),
						...(storedDisposition.fallback === undefined ? {} : { fallback: storedDisposition.fallback }),
						...(prefixLines.length > 0 ? { prefixLines } : {}),
						shellHeader: record.header,
						compactShellHeader,
						...(optionalLines.length > 0 ? { optionalLines } : {}),
					},
					cap,
				);
				return { text: fittedHeader.text, truncated: true, offload: priorOffload };
			}

			const trustedBody =
				storedRec !== undefined
					? `${storedRec.body}${extraAfter}`
					: `${hasWarning ? storedModelBody.split(warning).join("").trimStart() : storedModelBody}${extraAfter}`;
			const offloadSource = storedRec !== undefined ? storedRec.body : storedModelBody;
			const offload =
				priorOffload ??
				(trustedPriorPath !== null
					? { ok: true, path: trustedPriorPath }
					: writeToolOffloadWithError(offloadSource, context, offloadMaxBytes));
			const appliedMode =
				storedDisposition.context.appliedMode === "full" ? "bounded" : storedDisposition.context.appliedMode;
			const fittedHeader = fitDispositionHeader(
				{
					appliedMode,
					kind: record.storedResult.kind,
					capturedBytes: storedDisposition.capturedBytes,
					displayedBytes: storedDisposition.displayedBytes,
					truncated: true,
					details: record.storedResult.details,
					offloadPath: offload.ok ? offload.path : null,
					...(offload.ok ? {} : { offloadError: offload.error }),
					followUpHint: collectReason,
					...(storedDisposition.summaryProvenance === undefined ? {} : { provenance: storedDisposition.summaryProvenance }),
					...(storedDisposition.fallback === undefined ? {} : { fallback: storedDisposition.fallback }),
					...(prefixLines.length > 0 ? { prefixLines } : {}),
					shellHeader: record.header,
					compactShellHeader,
					...(optionalLines.length > 0 ? { optionalLines } : {}),
				},
				cap,
			);
			const headerBytes = byteLength(fittedHeader.text);
			const bodyBudget = fittedHeader.hasRetrieval ? cap - headerBytes - 1 : 0;
			const excerpt = bodyBudget > 0 ? cutScopedBody(trustedBody, bodyBudget, "head-tail") : "";
			const text = excerpt.length > 0 ? `${fittedHeader.text}\n${excerpt}` : fittedHeader.text;
			return { text, truncated: true, offload };
		}

		// Plain non-dispositioned background result: fit header + body directly without parsing stdout (#66).
		const offload =
			priorOffload ??
			(trustedPriorPath !== null
				? { ok: true, path: trustedPriorPath }
				: writeToolOffloadWithError(storedModelBody, context, offloadMaxBytes));
		const nonApprovalPrefix = prefixLines.filter((line) => line !== sizing.approvalNote && line !== warning);
		const shellPrefix = `${[...nonApprovalPrefix, record.header, ...optionalLines].join("\n")}\n`;
		const body = `${hasWarning ? storedModelBody.split(warning).join("").trimStart() : storedModelBody}${extraAfter}`;
		const fitted = fitScopedTextWithNotice({
			text: body,
			maxBytes: cap,
			overflow: "head-tail",
			hint: collectReason,
			offload,
			...(notePrefix.length > 0 ? { approvalPrefix: notePrefix } : {}),
			leadingPrefix: `${hasWarning ? `${warning}\n\n` : ""}${shellPrefix}`,
		});
		if (fitted.includes(record.shell.id)) return { text: fitted, truncated: true, offload };
		const compact = fitDispositionHeader(
			{
				appliedMode: "bounded",
				kind: record.storedResult.kind,
				capturedBytes: byteLength(storedModelBody),
				displayedBytes: 0,
				truncated: true,
				details: record.storedResult.details,
				offloadPath: offload.ok ? offload.path : null,
				...(offload.ok ? {} : { offloadError: offload.error }),
				followUpHint: collectReason,
				...(prefixLines.length > 0 ? { prefixLines } : {}),
				shellHeader: record.header,
				compactShellHeader,
			},
			cap,
		);
		return { text: compact.text, truncated: true, offload };
	};

	const rawText = resultText(result);
	const fittedText = fitOne(rawText, null);
	const fittedModel = result.modelContext === undefined ? undefined : fitOne(result.modelContext, fittedText.offload);
	const offload = fittedModel?.offload ?? fittedText.offload;
	const anyTruncated = fittedText.truncated || (fittedModel?.truncated ?? false);
	const existingDetails = result.details ?? {};
	const nextDetails: ToolResultDetails = anyTruncated
		? {
				...existingDetails,
				resultSize: {
					bytes: byteLength(rawText),
					shownBytes: byteLength(fittedText.text),
					maxBytes: cap,
					truncated: true,
					policy: "bounded",
					followUpHint: hint,
					...(offload?.ok ? { offloadPath: offload.path } : {}),
					...(offload !== null && !offload.ok ? { offloadError: offload.error } : {}),
				},
			}
		: existingDetails;
	return {
		...result,
		...(result.kind === "ok" ? { output: fittedText.text } : { message: fittedText.text }),
		...(fittedModel === undefined ? {} : { modelContext: fittedModel.text }),
		details: nextDetails,
	};
}

/**
 * Apply the default byte cap or one declared canonical disposition. Registry calls
 * this once, after middleware annotations have produced the terminal result.
 */
function shapeTextToolResultBody(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	requestedDisposition?: ToolResultDisposition,
	sizing?: ResolvedResultSizing,
): ToolResult {
	const resolved = sizing ?? resolveResultSizing(spec, context);
	if (resolved.collectedShell !== undefined) {
		return fitCollectedShellResult(spec, result, context, resolved);
	}
	const priorDisposition = existingDisposition(result.details);
	if (priorDisposition !== null) {
		if (!resolved.strictFit) return result;
		return refitExistingDisposition(spec, result, context, resolved, priorDisposition);
	}
	const hardMaxBytes = resolved.maxBytes;
	const disposition = resolved.delegated
		? null
		: normalizeToolResultDisposition(spec, hardMaxBytes, requestedDisposition);
	if (disposition === null) return shapeByteCappedToolResult(spec, result, context, "head", resolved);

	const rawCapturedText = resultText(result);
	const warning = INSTRUCTION_SHAPED_NOTE;
	const leadingWarning = resolved.strictFit && rawCapturedText.startsWith(`${warning}\n\n`);
	const hasWarning =
		resolved.strictFit && (rawCapturedText.includes(warning) || result.modelContext?.includes(warning) === true);
	const capturedText = leadingWarning ? rawCapturedText.slice(warning.length + 2) : rawCapturedText;
	const capturedBytes = capturedBytesFor(result, capturedText);
	const prefixLines: string[] = [
		...(resolved.strictFit && resolved.approvalNote !== undefined ? [resolved.approvalNote] : []),
		...(hasWarning ? [warning, ""] : []),
	];
	const projectionSourceText =
		hasWarning && !leadingWarning ? capturedText.split(warning).join("").trimStart() : capturedText;
	const displaySizing: ResolvedResultSizing = {
		...resolved,
		maxBytes: disposition.presentation.maxBytes,
	};
	let displayed = shapeByteCappedToolResult(
		specWithDisplayCap(spec, disposition.presentation.maxBytes),
		result,
		context,
		disposition.presentation.overflow,
		displaySizing,
	);
	if (disposition.fallback !== undefined) displayed = withFallbackNotice(displayed, disposition.fallback);
	let displayedText = resultText(displayed);
	let displayedBytes = byteLength(displayedText);
	let offloadPath = existingOffloadPath(displayed.details);
	const existingOffloadError = detailsRecord(displayed.details, "resultSize")?.offloadError;
	let offloadError = typeof existingOffloadError === "string" ? existingOffloadError : undefined;
	const hint = followUpHint(spec, resolved);
	const offloadMaxBytes = offloadMaxBytesFor(spec, resolved);
	const projectionInput = {
		text: projectionSourceText,
		kind: result.kind,
		details: displayed.details,
		disposition,
		capturedBytes,
		displayedBytes,
		offloadPath,
		...(offloadError === undefined ? {} : { offloadError }),
		followUpHint: hint,
		...(prefixLines.length > 0 ? { prefixLines } : {}),
	};
	// Project first, then decide on retrieval. A projection that already carries
	// every captured byte (a short `summary`, a `full` inside budget) needs no
	// scratch artifact and must not claim truncation; anything that genuinely
	// omits content earns one offload and the honest omission facts with it.
	let projection = projectToolResultContext(projectionInput);
	if (offloadPath === null && offloadError === undefined && projection.truncated) {
		const offload = writeToolOffloadWithError(
			capturedText,
			context,
			offloadMaxBytes,
			projection.summaryProvenance?.sourceSha256,
		);
		if (offload.ok) {
			offloadPath = offload.path;
			displayed = withOffloadMetadata(
				displayed,
				offloadPath,
				capturedBytes,
				displayedBytes,
				disposition.presentation.maxBytes,
				hint,
			);
			displayedText = resultText(displayed);
			displayedBytes = byteLength(displayedText);
			projection = projectToolResultContext({
				...projectionInput,
				details: displayed.details,
				displayedBytes,
				offloadPath,
			});
		} else {
			offloadError = offload.error;
			const current = detailsRecord(displayed.details, "resultSize") ?? {};
			displayed = {
				...displayed,
				details: mergeDetails(displayed.details, {
					bytes: numberField(current, "bytes") ?? capturedBytes,
					shownBytes: numberField(current, "shownBytes") ?? displayedBytes,
					maxBytes: numberField(current, "maxBytes") ?? disposition.presentation.maxBytes,
					truncated: true,
					policy: typeof current.policy === "string" ? current.policy : "disposition",
					followUpHint: typeof current.followUpHint === "string" ? current.followUpHint : hint,
					...current,
					offloadError,
				}),
			};
			projection = projectToolResultContext({
				...projectionInput,
				details: displayed.details,
				offloadError,
			});
		}
	}
	const metadata: ToolResultDispositionMetadata = {
		version: 1,
		applications: 1,
		presentation: { ...disposition.presentation, content: displayedText },
		context: {
			requestedMode: disposition.context.mode,
			appliedMode: projection.appliedMode,
			maxBytes: disposition.context.maxBytes,
			...(disposition.context.mode === "bounded" && disposition.context.excerpt !== undefined
				? { excerpt: disposition.context.excerpt }
				: {}),
			...(disposition.context.mode === "full" && disposition.context.downgradeExcerpt !== undefined
				? { excerpt: disposition.context.downgradeExcerpt }
				: {}),
			...(disposition.context.mode === "summary" && disposition.context.strategy !== undefined
				? { summaryStrategy: disposition.context.strategy }
				: {}),
		},
		capturedBytes,
		displayedBytes,
		contextBytes: byteLength(projection.text),
		presentationTruncated: resultWasTruncated(displayed),
		contextTruncated: projection.truncated,
		...(projection.downgrade === undefined ? {} : { downgrade: projection.downgrade }),
		...(offloadPath === null ? {} : { offloadPath }),
		...(projection.truncated
			? {
					retrieval:
						offloadPath === null
							? formatUnstoredToolResultRetrieval(hint, offloadError)
							: `read ${offloadPath} with offset and limit to retrieve omitted content`,
				}
			: {}),
		...(projection.summaryProvenance === undefined ? {} : { summaryProvenance: projection.summaryProvenance }),
		...(disposition.fallback === undefined ? {} : { fallback: disposition.fallback }),
	};
	const projectedResult: ToolResult = {
		...displayed,
		details: { ...(displayed.details ?? {}), resultDisposition: metadata },
		modelContext: projection.text,
	};
	return recordDispositionProjection(projectedResult, metadata, {
		appliedMode: projection.appliedMode,
		kind: result.kind,
		capturedBytes,
		displayedBytes,
		truncated: projection.truncated,
		details: displayed.details,
		offloadPath,
		...(offloadError === undefined ? {} : { offloadError }),
		followUpHint: hint,
		...(projection.summaryProvenance === undefined ? {} : { provenance: projection.summaryProvenance }),
		...(disposition.fallback === undefined ? {} : { fallback: disposition.fallback }),
		prefixLines,
		headerLines: projection.headerLines,
		body: projection.body,
		hasRetrieval: projection.hasRetrieval,
		projectedText: projection.text,
	});
}

/** Keep the harness warning visible even when the chosen projection omits the source body. */
function shapeTextToolResult(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	requestedDisposition?: ToolResultDisposition,
	sizing?: ResolvedResultSizing,
): ToolResult {
	const resolved = sizing ?? resolveResultSizing(spec, context);
	const shaped = shapeTextToolResultBody(spec, result, context, requestedDisposition, resolved);
	const warning = INSTRUCTION_SHAPED_NOTE;
	if (!resultText(result).includes(warning) && result.modelContext?.includes(warning) !== true) return shaped;
	const hardMaxBytes = resolved.maxBytes;
	const disposition = resolved.delegated
		? null
		: normalizeToolResultDisposition(spec, hardMaxBytes, requestedDisposition);
	const previous = existingDisposition(shaped.details);
	const expectedPrefix =
		resolved.strictFit && resolved.approvalNote !== undefined ? `${resolved.approvalNote}\n${warning}` : warning;
	const preserve = (text: string, cap: number, tail: boolean): { text: string; relocated: boolean } => {
		if (cap <= 0) return { text: "", relocated: false };
		if (text.startsWith(expectedPrefix) && byteLength(text) <= cap) return { text, relocated: false };
		const approvalPrefix = resolved.strictFit && resolved.approvalNote !== undefined ? `${resolved.approvalNote}\n` : "";
		const prefix = `${approvalPrefix}${warning}\n\n`;
		const withoutApproval =
			approvalPrefix.length > 0 && text.startsWith(approvalPrefix) ? text.slice(approvalPrefix.length) : text;
		const remainder = withoutApproval.split(warning).join("").trimStart();
		const allowance = Math.max(0, cap - byteLength(prefix));
		if (allowance === 0) return { text: truncateUtf8(`${approvalPrefix}${warning}`, cap, ""), relocated: true };
		const body = tail
			? truncateTail(remainder, { maxBytes: allowance, maxLines: Number.MAX_SAFE_INTEGER }).content
			: truncateUtf8(remainder, allowance, "");
		return { text: prefix + body, relocated: true };
	};
	const displayCap = Math.min(
		hardMaxBytes,
		disposition?.presentation.maxBytes ?? previous?.presentation.maxBytes ?? hardMaxBytes,
	);
	const modelCap = Math.min(hardMaxBytes, disposition?.context.maxBytes ?? previous?.context.maxBytes ?? hardMaxBytes);
	const preservedOutput = preserve(
		resultText(shaped),
		displayCap,
		(disposition?.presentation.overflow ?? previous?.presentation.overflow) === "tail",
	);
	const preservedModel =
		shaped.modelContext === undefined
			? undefined
			: preserve(
					shaped.modelContext,
					modelCap,
					disposition?.context.mode === "bounded" && disposition.context.excerpt === "tail",
				);
	const output = preservedOutput.text;
	const modelContext = preservedModel?.text;
	// Record trusted warning relocation on the chain identity so observation settlement excludes only stripped
	// warning spans instead of stopping its prefix scan at the first relocated warning (#66).
	const modelRelocated = preservedModel !== undefined ? preservedModel.relocated : preservedOutput.relocated;
	if (modelRelocated && Array.isArray(shaped.details?.chainResults)) {
		relocatedWarningChains.add(shaped.details.chainResults);
	}
	if (output === resultText(shaped) && modelContext === shaped.modelContext) return shaped;
	const details = { ...shaped.details };
	if (previous !== null)
		details.resultDisposition = {
			...previous,
			presentation: { ...previous.presentation, content: output },
			displayedBytes: byteLength(output),
			contextBytes: byteLength(modelContext ?? output),
			presentationTruncated: previous.presentationTruncated || byteLength(resultText(shaped)) > byteLength(output),
			contextTruncated:
				previous.contextTruncated || byteLength(shaped.modelContext ?? "") > byteLength(modelContext ?? ""),
		};
	const size = detailsRecord(shaped.details, "resultSize");
	if (size !== null) details.resultSize = { ...size, shownBytes: byteLength(output) };
	const preserved: ToolResult = {
		...shaped,
		...(shaped.kind === "ok" ? { output } : { message: output }),
		...(modelContext === undefined ? {} : { modelContext }),
		details,
	};
	carryDispositionProjection(shaped, preserved);
	return preserved;
}

/** The note that stands in for images a result could not carry. */
export function imageOmissionNotice(omitted: number): string {
	return omitted > 0
		? `[${omitted} image(s) omitted: model capability, context policy, or tool result byte cap.]\n`
		: "";
}

/**
 * Image bytes share the same payload cap as text, including after annotation. A tool whose policy names
 * `imageMaxBytes` carries images up to that combined cap while its text keeps the tighter `maxBytes`.
 */
export function shapeToolResult(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	requestedDisposition?: ToolResultDisposition,
	sizing?: ResolvedResultSizing,
): ToolResult {
	const resolved = sizing ?? resolveResultSizing(spec, context);
	if (result.kind !== "ok" || !result.images?.length) {
		return shapeTextToolResult(spec, result, context, requestedDisposition, resolved);
	}
	const hardMaxBytes = resolved.maxBytes;
	const disposition = resolved.delegated
		? null
		: normalizeToolResultDisposition(spec, hardMaxBytes, requestedDisposition);
	const maxBytes = Math.min(hardMaxBytes, disposition?.context.maxBytes ?? hardMaxBytes);
	const imageMaxBytes =
		resolved.imageMaxBytes !== undefined
			? Math.min(resolved.imageMaxBytes, disposition?.context.maxBytes ?? Number.POSITIVE_INFINITY)
			: maxBytes;
	const images: NonNullable<typeof result.images> = [];
	let imageBytes = 0;
	// Keep bounded read images in session history even on non-vision models so
	// engine/agent.ts omitImageBlocks projects them per request and switching to
	// a vision model later sees the original image (pi #11750).
	const retainImages = spec.name === ToolNames.Read || acceptsImageInput({ vision: context?.supportsImages });
	// Keep at least 512 bytes (or room for an approval fact line plus margin) for text/notices alongside images (#66).
	const imageTextReserve = resolved.strictFit
		? Math.max(512, resolved.approvalNote === undefined ? 0 : byteLength(resolved.approvalNote) + 64)
		: 512;
	for (const image of result.images) {
		const bytes = byteLength(image.data);
		if (
			retainImages &&
			disposition?.context.mode !== "metadata-only" &&
			bytes + imageBytes < imageMaxBytes - imageTextReserve
		) {
			images.push(image);
			imageBytes += bytes;
		}
	}
	const omitted = result.images.length - images.length;
	const notice = imageOmissionNotice(omitted);
	if (resolved.strictFit) {
		// Scoped image results (e.g. mixed-media MCP) share one strict combined cap including notices (#66).
		const remaining = Math.max(0, Math.min(maxBytes, imageMaxBytes - imageBytes));
		const withNotice: ToolResult = {
			...result,
			output: notice + result.output,
			...(result.modelContext === undefined ? {} : { modelContext: notice + result.modelContext }),
			images,
		};
		const shaped = shapeTextToolResult(
			spec,
			withNotice,
			{ ...context, toolResultMaxBytes: remaining },
			requestedDisposition,
			{ ...resolved, maxBytes: remaining, imageMaxBytes: remaining, strictFit: true },
		);
		if (shaped.kind !== "ok") return shaped;
		return { ...shaped, images };
	}
	const remaining = Math.max(1, Math.min(maxBytes, imageMaxBytes - imageBytes));
	const shaped = shapeTextToolResult(
		spec,
		{ ...result, output: notice + result.output, images },
		{ ...context, toolResultMaxBytes: remaining },
		requestedDisposition,
	);
	if (shaped.kind !== "ok") return shaped;
	// Byte-cap truncation notices may extend beyond their text allowance; the image
	// envelope has a strict combined cap, so bound the final projections too.
	return {
		...shaped,
		images,
		output: truncateUtf8(shaped.output, remaining, ""),
		...(shaped.modelContext === undefined ? {} : { modelContext: truncateUtf8(shaped.modelContext, remaining, "") }),
	};
}
