// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { writeFileSync } from "node:fs";
import { readdir, rm, rmdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { sha256Hex } from "../core/hash.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { relativePathEscapes } from "../core/path-containment.js";
import { ToolNames } from "../core/tool-names.js";
import { INSTRUCTION_SHAPED_NOTE } from "../core/untrusted-content.js";
import { pancodeStateDir } from "../core/xdg.js";
import { acceptsImageInput } from "../domains/providers/image-input.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import {
	deterministicToolResultDigest,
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
import { byteLength, truncateUtf8 } from "./truncate-utf8.js";

// Backstop for tools without an explicit resultSizePolicy. Session settings may
// lower or raise this fallback, while explicit per-tool policies remain tighter.
export const DEFAULT_TOOL_RESULT_MAX_BYTES = DEFAULT_MAX_BYTES;
const RESULT_TRUNCATION_MARKER = "\n[tool result truncated]";
const RESULT_OFFLOAD_MAX_BYTES = 10 * 1024 * 1024;
const TAIL_NOTICE_RESERVE_BYTES = 512;
export const TOOL_OFFLOAD_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

type ToolResultShapeContext = Pick<
	ToolInvokeOptions,
	"sessionId" | "toolCallId" | "toolResultMaxBytes" | "supportsImages"
>;

function mergeDetails(details: ToolResultDetails | undefined, resultSize: Record<string, unknown>): ToolResultDetails {
	return { ...(details ?? {}), resultSize };
}

function maxBytesFor(spec: ToolSpec, context?: ToolResultShapeContext): number {
	const configured = spec.metadata?.resultSizePolicy?.maxBytes;
	const policyMax =
		typeof configured === "number" && Number.isFinite(configured) && configured > 0
			? Math.floor(configured)
			: DEFAULT_TOOL_RESULT_MAX_BYTES;
	const sessionMax = context?.toolResultMaxBytes;
	return typeof sessionMax === "number" && Number.isFinite(sessionMax) && sessionMax > 0
		? Math.min(policyMax, Math.floor(sessionMax))
		: policyMax;
}

function followUpHint(spec: ToolSpec): string {
	return (
		spec.metadata?.resultSizePolicy?.followUpHint ??
		"Use a narrower query, offset/limit arguments, or a more specific tool call to inspect the omitted content."
	);
}

function offloadMaxBytesFor(spec: ToolSpec): number {
	const configured = spec.metadata?.resultSizePolicy?.offloadMaxBytes;
	return typeof configured === "number" && Number.isFinite(configured) && configured > 0
		? Math.floor(configured)
		: RESULT_OFFLOAD_MAX_BYTES;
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
): ToolResultDigest {
	const text = resultText(result);
	const disposition = normalizeToolResultDisposition(spec, maxBytesFor(spec, context), requestedDisposition);
	if (disposition === null) {
		const projected = shapeByteCappedToolResult(spec, result, context);
		return textToolResultDigest(resultText(projected), { outcome: result.kind });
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
		followUpHint: followUpHint(spec),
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

/** `full: <path> (<note>)`, the exact form every truncation notice carries. */
export function offloadPointer(offloadPath: string): string {
	return `full: ${offloadPath} (${OFFLOAD_POINTER_NOTE})`;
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

function bracketedHint(spec: ToolSpec, offload: ToolOffloadOutcome): string {
	const hint = followUpHint(spec);
	if (offload.ok) {
		return `${hint} ${offloadPointer(offload.path)}; read it with offset and limit to inspect the rest.`;
	}
	return `${hint} Could not save full output: ${offload.error}.`;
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
): ToolResult {
	const observation = detailsRecord(result.details, "observation");
	const offload = writeToolOffloadWithError(text, context, offloadMaxBytes);
	const next =
		typeof observation?.next === "string" && observation.next.length > 0 ? observation.next : followUpHint(spec);
	const stub = JSON.stringify({
		error: `result exceeded ${maxBytes} bytes`,
		...(offload.ok
			? { offloadPath: offload.path, offloadPathNote: OFFLOAD_POINTER_NOTE }
			: { offloadError: offload.error }),
		next,
	});
	const resultSize = {
		bytes,
		shownBytes: byteLength(stub),
		maxBytes,
		truncated: true,
		policy: spec.metadata?.resultSizePolicy?.kind ?? "truncate",
		followUpHint: followUpHint(spec),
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
): ToolResult {
	const truncation = truncateTailAtToken(text, {
		maxLines: DEFAULT_MAX_LINES,
		maxBytes: Math.max(1, maxBytes - TAIL_NOTICE_RESERVE_BYTES),
	});
	const offload = writeToolOffloadWithError(text, context, offloadMaxBytes);
	const startLine = truncation.totalLines - truncation.outputLines + 1;
	const scope = truncation.lastLinePartial
		? `last ${formatSize(truncation.outputBytes)} of line ${startLine} (line is large)`
		: `lines ${startLine}-${truncation.totalLines} of ${truncation.totalLines}`;
	const location = offload.ok
		? ` Full output saved to ${offload.path}; ${OFFLOAD_POINTER_NOTE}; read it with offset/limit.`
		: ` Could not save full output: ${offload.error}.`;
	const note = `[Output tail-truncated: showing ${scope} (${formatSize(maxBytes)} display limit).${location}]`;
	const resultSize = {
		bytes,
		shownBytes: truncation.outputBytes,
		maxBytes,
		truncated: true,
		policy: "tail",
		followUpHint: followUpHint(spec),
		...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
	};
	const displayed = `${truncation.content}\n\n${note}`;
	if (result.kind === "ok") return { ...result, output: displayed, details: mergeDetails(result.details, resultSize) };
	return { ...result, message: displayed, details: mergeDetails(result.details, resultSize) };
}

function shapeByteCappedToolResult(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	overflow: "head" | "tail" = "head",
): ToolResult {
	if (existingOffloadPath(result.details) !== null) return result;
	const maxBytes = maxBytesFor(spec, context);
	const offloadMaxBytes = offloadMaxBytesFor(spec);
	const text = result.kind === "ok" ? result.output : result.message;
	const bytes = byteLength(text);
	if (bytes <= maxBytes) return result;
	const observation = detailsRecord(result.details, "observation");
	if (observation?.format === "json") {
		return shapeJsonOverflow(spec, result, text, bytes, maxBytes, context, offloadMaxBytes);
	}
	if (overflow === "tail") {
		return shapeTailOverflow(spec, result, text, bytes, maxBytes, context, offloadMaxBytes);
	}
	const truncated = truncateUtf8(text, maxBytes, RESULT_TRUNCATION_MARKER);
	const offload = writeToolOffloadWithError(text, context, offloadMaxBytes);
	const resultSize = {
		bytes,
		shownBytes: byteLength(truncated),
		maxBytes,
		truncated: true,
		policy: spec.metadata?.resultSizePolicy?.kind ?? "truncate",
		followUpHint: followUpHint(spec),
		...(offload.ok ? { offloadPath: offload.path } : { offloadError: offload.error }),
	};
	if (result.kind === "ok") {
		return {
			...result,
			output: `${truncated}\n\n[${bracketedHint(spec, offload)}]`,
			details: mergeDetails(result.details, resultSize),
		};
	}
	return {
		...result,
		message: `${truncated}\n\n[${bracketedHint(spec, offload)}]`,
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
 * Apply the default byte cap or one declared canonical disposition. Registry calls
 * this once, after middleware annotations have produced the terminal result.
 */
function shapeTextToolResultBody(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	requestedDisposition?: ToolResultDisposition,
): ToolResult {
	if (existingDisposition(result.details) !== null) return result;
	const hardMaxBytes = maxBytesFor(spec, context);
	const disposition = normalizeToolResultDisposition(spec, hardMaxBytes, requestedDisposition);
	if (disposition === null) return shapeByteCappedToolResult(spec, result, context);

	const capturedText = resultText(result);
	const capturedBytes = capturedBytesFor(result, capturedText);
	let displayed = shapeByteCappedToolResult(
		specWithDisplayCap(spec, disposition.presentation.maxBytes),
		result,
		context,
		disposition.presentation.overflow,
	);
	if (disposition.fallback !== undefined) displayed = withFallbackNotice(displayed, disposition.fallback);
	let displayedText = resultText(displayed);
	let displayedBytes = byteLength(displayedText);
	let offloadPath = existingOffloadPath(displayed.details);
	const existingOffloadError = detailsRecord(displayed.details, "resultSize")?.offloadError;
	let offloadError = typeof existingOffloadError === "string" ? existingOffloadError : undefined;
	const projectionInput = {
		text: capturedText,
		kind: result.kind,
		details: displayed.details,
		disposition,
		capturedBytes,
		displayedBytes,
		offloadPath,
		...(offloadError === undefined ? {} : { offloadError }),
		followUpHint: followUpHint(spec),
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
			offloadMaxBytesFor(spec),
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
				followUpHint(spec),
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
					followUpHint: typeof current.followUpHint === "string" ? current.followUpHint : followUpHint(spec),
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
							? formatUnstoredToolResultRetrieval(followUpHint(spec), offloadError)
							: `read ${offloadPath} with offset and limit to retrieve omitted content`,
				}
			: {}),
		...(projection.summaryProvenance === undefined ? {} : { summaryProvenance: projection.summaryProvenance }),
		...(disposition.fallback === undefined ? {} : { fallback: disposition.fallback }),
	};
	return {
		...displayed,
		details: { ...(displayed.details ?? {}), resultDisposition: metadata },
		modelContext: projection.text,
	};
}

/** Keep the harness warning visible even when the chosen projection omits the source body. */
function shapeTextToolResult(
	spec: ToolSpec,
	result: ToolResult,
	context?: ToolResultShapeContext,
	requestedDisposition?: ToolResultDisposition,
): ToolResult {
	const shaped = shapeTextToolResultBody(spec, result, context, requestedDisposition);
	const warning = INSTRUCTION_SHAPED_NOTE;
	if (!resultText(result).includes(warning)) return shaped;
	const hardMaxBytes = maxBytesFor(spec, context);
	const disposition = normalizeToolResultDisposition(spec, hardMaxBytes, requestedDisposition);
	const preserve = (text: string, cap: number, tail: boolean): string => {
		if (text.startsWith(warning) && byteLength(text) <= cap) return text;
		const prefix = `${warning}\n\n`;
		const remainder = text.split(warning).join("").trimStart();
		const allowance = Math.max(0, cap - byteLength(prefix));
		if (allowance === 0) return truncateUtf8(warning, cap, "");
		const body = tail
			? truncateTail(remainder, { maxBytes: allowance, maxLines: Number.MAX_SAFE_INTEGER }).content
			: truncateUtf8(remainder, allowance, "");
		return prefix + body;
	};
	const output = preserve(
		resultText(shaped),
		Math.min(hardMaxBytes, disposition?.presentation.maxBytes ?? hardMaxBytes),
		disposition?.presentation.overflow === "tail",
	);
	const modelContext =
		shaped.modelContext === undefined
			? undefined
			: preserve(
					shaped.modelContext,
					Math.min(hardMaxBytes, disposition?.context.maxBytes ?? hardMaxBytes),
					disposition?.context.mode === "bounded" && disposition.context.excerpt === "tail",
				);
	const previous = existingDisposition(shaped.details);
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
	return {
		...shaped,
		...(shaped.kind === "ok" ? { output } : { message: output }),
		...(modelContext === undefined ? {} : { modelContext }),
		details,
	};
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
): ToolResult {
	if (result.kind !== "ok" || !result.images?.length)
		return shapeTextToolResult(spec, result, context, requestedDisposition);
	const hardMaxBytes = maxBytesFor(spec, context);
	const disposition = normalizeToolResultDisposition(spec, hardMaxBytes, requestedDisposition);
	const maxBytes = Math.min(hardMaxBytes, disposition?.context.maxBytes ?? hardMaxBytes);
	const configuredImageMax = spec.metadata?.resultSizePolicy?.imageMaxBytes;
	const imageMaxBytes =
		typeof configuredImageMax === "number" && Number.isFinite(configuredImageMax) && configuredImageMax > maxBytes
			? Math.min(
					Math.floor(configuredImageMax),
					context?.toolResultMaxBytes ?? Number.POSITIVE_INFINITY,
					disposition?.context.maxBytes ?? Number.POSITIVE_INFINITY,
				)
			: maxBytes;
	const images: NonNullable<typeof result.images> = [];
	let imageBytes = 0;
	// Keep bounded read images in session history even on non-vision models so
	// engine/agent.ts omitImageBlocks projects them per request and switching to
	// a vision model later sees the original image (pi #11750).
	const retainImages = spec.name === ToolNames.Read || acceptsImageInput({ vision: context?.supportsImages });
	for (const image of result.images) {
		const bytes = byteLength(image.data);
		if (retainImages && disposition?.context.mode !== "metadata-only" && bytes + imageBytes < imageMaxBytes - 512) {
			images.push(image);
			imageBytes += bytes;
		}
	}
	const omitted = result.images.length - images.length;
	const notice = imageOmissionNotice(omitted);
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
