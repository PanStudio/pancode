// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { basename } from "node:path";
import { sha256Hex } from "../core/hash.js";
import { isRecord } from "../core/type-guards.js";
import { createRedactionTally, redactSecretsText } from "../lib/secrets/redact.js";
import { CUT_TRIM_LIMIT_CHARS, cutHeadGuard, dropShortCutHead } from "../lib/secrets/redaction.js";
import type { ToolPresentationPolicy } from "./presentation.js";
import type { ToolResult, ToolResultDetails, ToolSpec } from "./tool-spec.js";
import { byteLength, fitsUtf8Bytes, utf8Prefix, utf8Suffix } from "./truncate-utf8.js";

type ToolResultExcerptBias = "head-tail" | "tail";

/** How much of a captured tool result is inserted into the model conversation. */
export type ToolResultContextDisposition =
	| { mode: "full"; maxBytes?: number; downgradeExcerpt?: ToolResultExcerptBias }
	| { mode: "bounded"; maxBytes: number; excerpt?: ToolResultExcerptBias }
	| { mode: "summary"; maxBytes: number; strategy?: "head-tail" | "diagnostic"; redact?: boolean }
	| { mode: "metadata-only"; maxBytes: number };

/** Operator-facing policy for one result, independent of its model projection. */
interface ToolResultPresentationDisposition extends ToolPresentationPolicy {
	/** Registry display backstop. Overflow is retained in scratch when possible. */
	maxBytes?: number;
	/** Which edge of textual overflow the canonical shaper preserves. */
	overflow?: "head" | "tail";
}

/**
 * Why a disposition is not the one the tool asked for. Today the only cause is
 * a throwing `resolveResultDisposition`: the registry then fails closed to
 * metadata-only, and this record is what keeps that narrowing visible to the
 * operator and the model instead of reading as a deliberate request.
 */
export interface ToolResultDispositionFallback {
	reason: "resolver-error";
	message: string;
}

/**
 * The canonical tool-result disposition vocabulary. Presentation controls the
 * operator surface; context independently controls what the model receives.
 */
export interface ToolResultDisposition {
	presentation: ToolResultPresentationDisposition;
	context: ToolResultContextDisposition;
	fallback?: ToolResultDispositionFallback;
}

type AppliedToolResultContextMode = ToolResultContextDisposition["mode"];

interface ToolResultSummaryProvenance {
	producer: "code";
	algorithm: "sha256-head-tail-v1" | "sha256-diagnostic-v1";
	sourceSha256: string;
	sourceLines: number;
	redactions?: number;
}

const TOOL_RESULT_DIGEST_MAX_BYTES = 240;

export interface ToolResultDigestProvenance {
	producer: "code";
	source: "canonical-result-disposition" | "text-fallback";
	algorithm: "redacted-context-digest-v1" | "redacted-text-digest-v1";
	contextMode?: AppliedToolResultContextMode;
	summaryAlgorithm?: ToolResultSummaryProvenance["algorithm"];
	redactions?: number;
}

/** A bounded diagnostic that is safe to pass to task memory. */
export interface ToolResultDigest {
	text: string;
	provenance: ToolResultDigestProvenance;
}

export interface ToolResultDispositionMetadata {
	version: 1;
	applications: 1;
	presentation: ToolResultPresentationDisposition & { content: string };
	context: {
		requestedMode: AppliedToolResultContextMode;
		appliedMode: AppliedToolResultContextMode;
		maxBytes: number;
		excerpt?: ToolResultExcerptBias;
		summaryStrategy?: "head-tail" | "diagnostic";
	};
	capturedBytes: number;
	displayedBytes: number;
	contextBytes: number;
	presentationTruncated: boolean;
	contextTruncated: boolean;
	downgrade?: {
		from: "full";
		to: "bounded";
		reason: "hard-budget";
	};
	offloadPath?: string;
	retrieval?: string;
	summaryProvenance?: ToolResultSummaryProvenance;
	fallback?: ToolResultDispositionFallback;
}

export interface NormalizedToolResultDisposition {
	presentation: ToolResultPresentationDisposition & { maxBytes: number };
	context: ToolResultContextDisposition & { maxBytes: number };
	fallback?: ToolResultDispositionFallback;
}

interface ToolResultContextProjection {
	text: string;
	appliedMode: AppliedToolResultContextMode;
	/**
	 * True when the projection omits captured content, which is exactly when a
	 * retrieval artifact earns its place. Whitespace-only differences (trimmed
	 * line ends, dropped blank lines) do not count as omitted content.
	 */
	truncated: boolean;
	downgrade?: ToolResultDispositionMetadata["downgrade"];
	summaryProvenance?: ToolResultSummaryProvenance;
	/** Trusted header/body boundary and retrieval state captured at projection time so refits never parse stdout (#66). */
	headerLines: ReadonlyArray<string>;
	body: string;
	hasRetrieval: boolean;
}

interface ProjectToolResultContextInput {
	text: string;
	kind: ToolResult["kind"];
	details: ToolResultDetails | undefined;
	disposition: NormalizedToolResultDisposition;
	capturedBytes: number;
	displayedBytes: number;
	offloadPath: string | null;
	offloadError?: string;
	followUpHint: string;
	/** Host-owned lines (approval note, warning) fitted ahead of the disposition header (#66). */
	prefixLines?: ReadonlyArray<string>;
}

const ESSENTIAL_DETAIL_KEYS = new Set([
	"aborted",
	"continuation",
	"continuationHint",
	"decision",
	"error",
	"errors",
	"evidence",
	"exitCode",
	"exitScope",
	"exitStatus",
	"outputBytes",
	"outputCapped",
	"next",
	"outcome",
	"safety",
	"safetyDecision",
	"status",
	"signal",
	"terminate",
	"timedOut",
	// Which limit ended a timed-out call: the command's own timeout, the run deadline, or idle (#66).
	"timedOutBy",
	"retainedBytes",
	"stderrBytes",
	"stdoutBytes",
]);

function positiveByteCap(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

/** Normalize one declared disposition against the registry's non-negotiable hard cap. */
export function normalizeToolResultDisposition(
	spec: ToolSpec,
	hardMaxBytes: number,
	requested: ToolResultDisposition | undefined = spec.metadata?.resultDisposition,
): NormalizedToolResultDisposition | null {
	if (requested === undefined) return null;
	// Zero remaining room is exhaustion, not a missing setting (#66).
	const hardCap =
		typeof hardMaxBytes === "number" && Number.isFinite(hardMaxBytes) && hardMaxBytes >= 0 ? Math.floor(hardMaxBytes) : 1;
	const presentationCap = Math.min(positiveByteCap(requested.presentation.maxBytes, hardCap), hardCap);
	const contextCap = Math.min(positiveByteCap(requested.context.maxBytes, hardCap), hardCap);
	return {
		presentation: {
			foldDefault: requested.presentation.foldDefault,
			showDiffWhenFolded: requested.presentation.showDiffWhenFolded,
			failureExcerpt: requested.presentation.failureExcerpt,
			maxBytes: presentationCap,
			...(requested.presentation.overflow === undefined ? {} : { overflow: requested.presentation.overflow }),
		},
		context: { ...requested.context, maxBytes: contextCap },
		...(requested.fallback === undefined ? {} : { fallback: requested.fallback }),
	};
}

function stableValue(value: unknown, seen: Set<object>): unknown {
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	if (Array.isArray(value)) {
		const items = value.map((item) => stableValue(item, seen));
		seen.delete(value);
		return items;
	}
	const record = value as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(record).sort()) out[key] = stableValue(record[key], seen);
	seen.delete(value);
	return out;
}

function stableJson(value: unknown): string {
	try {
		return JSON.stringify(stableValue(value, new Set())) ?? "null";
	} catch {
		return JSON.stringify(String(value));
	}
}

function essentialFacts(details: ToolResultDetails | undefined): Record<string, unknown> | null {
	if (details === undefined) return null;
	const facts: Record<string, unknown> = {};
	for (const key of Object.keys(details).sort()) {
		if (ESSENTIAL_DETAIL_KEYS.has(key)) facts[key] = details[key];
	}
	const observation = isRecord(details.observation) ? details.observation : null;
	if (observation !== null && observation.next !== undefined) facts.next = observation.next;
	const sandbox = isRecord(details.sandbox) ? details.sandbox : null;
	if (
		sandbox !== null &&
		sandbox.outcome === "ran" &&
		(sandbox.confinement === "sandboxed" || sandbox.confinement === "unconfined" || sandbox.confinement === "host")
	) {
		facts.confinement =
			sandbox.confinement === "sandboxed" && typeof sandbox.backend === "string" && sandbox.backend.length > 0
				? `${sandbox.confinement}: ${sandbox.backend}`
				: sandbox.confinement;
	}
	return Object.keys(facts).length > 0 ? facts : null;
}

function capDigestUtf8(text: string, maxBytes: number): string {
	if (fitsUtf8Bytes(text, maxBytes)) return text;
	const marker = "…";
	const markerBytes = byteLength(marker);
	if (markerBytes >= maxBytes) return utf8Prefix(text, maxBytes);
	return `${utf8Prefix(text, maxBytes - markerBytes).trimEnd()}${marker}`;
}

/** How far an excerpt edge may move to land on a line or word boundary instead of inside a word. */
const EXCERPT_SNAP_WINDOW_BYTES = 16;

/**
 * The head of `text` within `maxBytes`, ending on a whitespace boundary when one
 * lies within {@link EXCERPT_SNAP_WINDOW_BYTES} of the cut, so an excerpt never
 * ends on `ve` of `very`. Only ever shorter than the byte bound.
 */
function utf8WordPrefix(text: string, maxBytes: number): string {
	const prefix = utf8Prefix(text, maxBytes);
	if (/\s/u.test(text.charAt(prefix.length)) || /\s$/u.test(prefix)) return prefix;
	const window = utf8Suffix(prefix, EXCERPT_SNAP_WINDOW_BYTES);
	const boundary = window.search(/\s\S*$/u);
	if (boundary < 0) return prefix;
	const kept = prefix.slice(0, prefix.length - window.length + boundary).trimEnd();
	return kept.length > 0 ? kept : prefix;
}

/** The tail of `text` within `maxBytes`, starting on a whitespace boundary when one is near; see {@link utf8WordPrefix}. */
function utf8WordSuffix(text: string, maxBytes: number): string {
	const suffix = utf8Suffix(text, maxBytes);
	if (/\s/u.test(text.charAt(text.length - suffix.length - 1)) || /^\s/u.test(suffix)) return suffix;
	const boundary = utf8Prefix(suffix, EXCERPT_SNAP_WINDOW_BYTES).search(/\s/u);
	if (boundary < 0) return suffix;
	const kept = suffix.slice(boundary).trimStart();
	return kept.length > 0 ? kept : suffix;
}

/**
 * The head of unredacted text, ending on a whole credential-sized token. Word snapping gives up past its small window,
 * which left `https://user:hunter2` beside the omission marker where no later redaction can recognize it. A longer token
 * keeps its bytes (#446).
 */
function wholeTokenPrefix(text: string, maxBytes: number): string {
	const prefix = utf8Prefix(text, maxBytes);
	if (/\s/u.test(text.charAt(prefix.length))) return prefix;
	const floor = Math.max(0, prefix.length - CUT_TRIM_LIMIT_CHARS);
	let end = prefix.length;
	while (end > floor && !/\s/u.test(prefix.charAt(end - 1))) end -= 1;
	const whole = prefix.slice(0, end).trimEnd();
	return (end === floor && floor > 0) || whole.length === 0 ? prefix : whole;
}

/** The tail of unredacted text, with the credential-sized tokens a cut leaves unrecognizable discarded (#446). */
function wholeTokenSuffix(text: string, maxBytes: number): string {
	return dropShortCutHead(utf8Suffix(text, maxBytes), cutHeadGuard());
}

/**
 * The excerpt of a raw tool result, which the ledger keeps and later redaction reads. Those bytes are omitted output
 * either way, and a result under its budget is never cut.
 */
function rawResultExcerpt(text: string, maxBytes: number, bias: ToolResultExcerptBias): string {
	if (maxBytes <= 0) return "";
	if (fitsUtf8Bytes(text, maxBytes)) return text;
	if (bias === "tail") return wholeTokenSuffix(text, maxBytes);
	const marker = "\n[… omitted …]\n";
	const markerBytes = byteLength(marker);
	if (markerBytes >= maxBytes) return wholeTokenPrefix(text, maxBytes);
	const bodyBudget = maxBytes - markerBytes;
	const headBudget = Math.floor(bodyBudget / 2);
	return `${wholeTokenPrefix(text, headBudget)}${marker}${wholeTokenSuffix(text, bodyBudget - headBudget)}`;
}

/** A deterministic, UTF-8-safe excerpt of already redacted text whose total bytes never exceed maxBytes. */
export function boundedToolResultExcerpt(
	text: string,
	maxBytes: number,
	bias: ToolResultExcerptBias = "head-tail",
): string {
	if (maxBytes <= 0) return "";
	if (fitsUtf8Bytes(text, maxBytes)) return text;
	if (bias === "tail") return utf8WordSuffix(text, maxBytes);
	const marker = "\n[… omitted …]\n";
	const markerBytes = byteLength(marker);
	if (markerBytes >= maxBytes) return utf8Prefix(text, maxBytes);
	const bodyBudget = maxBytes - markerBytes;
	const headBudget = Math.floor(bodyBudget / 2);
	const tailBudget = bodyBudget - headBudget;
	return `${utf8WordPrefix(text, headBudget)}${marker}${utf8WordSuffix(text, tailBudget)}`;
}

function sourceLineCount(text: string): number {
	if (text.length === 0) return 0;
	let lines = 1;
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code === 10) {
			lines += 1;
		} else if (code === 13) {
			lines += 1;
			if (text.charCodeAt(i + 1) === 10) i += 1;
		}
	}
	return lines;
}

const ERROR_LIKE_LINE =
	/(?:\b(?:abort(?:ed)?|assert(?:ion)?|error|exception|fail(?:ed|ure)?|fatal|killed|panic|signal|timed?\s*out|timeout)\b|\bnot ok\b|\bERR!\b)/iu;
const SUMMARY_LINE_MAX_BYTES = 768;

/**
 * A selected summary body plus the two facts the caller needs to stay honest:
 * how many secrets the redactor replaced, and whether every nonempty captured
 * line survived verbatim. `complete` is the input to the retrieval decision;
 * it is false whenever any line was dropped, cut, or redacted.
 */
interface ToolResultSummarySelection {
	text: string;
	redactions: number;
	complete: boolean;
}

function summaryLine(line: string): string {
	return boundedToolResultExcerpt(line, SUMMARY_LINE_MAX_BYTES);
}

function normalizeNewlines(text: string): string {
	return text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

/**
 * The non-diagnostic summary strategy: every nonempty line, trimmed, in order.
 * Redaction is applied here too, so `redact` is honored whichever strategy the
 * caller declared.
 */
function deterministicHeadTailSummary(text: string, redact = true): ToolResultSummarySelection {
	const tally = createRedactionTally();
	const safeText = redact ? redactSecretsText(text, tally) : text;
	const lines = normalizeNewlines(safeText)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	return { text: lines.join("\n"), redactions: tally.count, complete: tally.count === 0 };
}

function renderSummarySection(label: string, lines: ReadonlyArray<string>): string {
	return lines.length === 0 ? "" : `[${label}]\n${lines.map(summaryLine).join("\n")}`;
}

/**
 * Stable Bash-style diagnostic summary. It keeps a bounded head and tail plus
 * error-like lines from the middle, and applies the repository secret redactor
 * before any selected content enters model context.
 */
export function deterministicDiagnosticSummary(
	text: string,
	maxBytes: number,
	redact = true,
): ToolResultSummarySelection {
	if (maxBytes <= 0 || text.length === 0) return { text: "", redactions: 0, complete: text.length === 0 };
	const tally = createRedactionTally();
	const safeText = redact ? redactSecretsText(text, tally) : text;
	const lines = normalizeNewlines(safeText).split("\n");
	const nonempty = lines.map((line, index) => ({ line: line.trim(), index })).filter((entry) => entry.line.length > 0);
	// Whitespace-only output carries no content to omit, so dropping it is
	// exactly the whitespace-only difference the completeness contract ignores.
	if (nonempty.length === 0) return { text: "", redactions: tally.count, complete: tally.count === 0 };
	if (nonempty.length === 1) {
		const only = nonempty[0]?.line ?? "";
		return {
			text: boundedToolResultExcerpt(only, maxBytes),
			redactions: tally.count,
			complete: tally.count === 0 && byteLength(only) <= maxBytes,
		};
	}

	// Head and tail are disjoint by construction. Overlapping slices used to
	// emit every line of a short output twice, so a two-line result summarized
	// larger than the output it summarized.
	const head = nonempty.slice(0, 4);
	const tail = nonempty.slice(Math.max(head.length, nonempty.length - 6));
	const edgeIndexes = new Set([...head, ...tail].map((entry) => entry.index));
	const diagnostics = nonempty.filter((entry) => !edgeIndexes.has(entry.index) && ERROR_LIKE_LINE.test(entry.line));
	const sections = [
		renderSummarySection(
			"diagnostic head",
			head.map((entry) => entry.line),
		),
		renderSummarySection(
			"error-like lines",
			diagnostics.map((entry) => entry.line),
		),
		renderSummarySection(
			"diagnostic tail",
			tail.map((entry) => entry.line),
		),
	].filter((section) => section.length > 0);
	const selected = [...head, ...diagnostics, ...tail];
	const keepsEveryLine =
		selected.length === nonempty.length && selected.every((entry) => byteLength(entry.line) <= SUMMARY_LINE_MAX_BYTES);
	// Section labels earn their bytes by telling the model which lines were
	// elided. When nothing was elided they are pure overhead, and on a short
	// output they made the summary larger than the output itself.
	const rendered = keepsEveryLine ? selected.map((entry) => summaryLine(entry.line)).join("\n") : sections.join("\n");
	if (byteLength(rendered) <= maxBytes) {
		return { text: rendered, redactions: tally.count, complete: keepsEveryLine && tally.count === 0 };
	}

	// Preserve all three signal classes under pressure. The middle allocation is
	// deliberately largest because those error-like lines are the summary's
	// value over an ordinary head/tail excerpt.
	const weights = diagnostics.length > 0 ? [0.25, 0.45, 0.3] : [0.4, 0.6];
	const boundedSections: string[] = [];
	for (const [index, section] of sections.entries()) {
		const budget = Math.floor(maxBytes * (weights[index] ?? 0));
		if (budget > 0) boundedSections.push(boundedToolResultExcerpt(section, budget));
	}
	return { text: utf8Prefix(boundedSections.join("\n"), maxBytes), redactions: tally.count, complete: false };
}

export function formatUnstoredToolResultRetrieval(followUpHint: string, offloadError?: string): string {
	return offloadError === undefined ? followUpHint : `${followUpHint} Could not save full output: ${offloadError}.`;
}

function retrievalLine(offloadPath: string | null, followUpHint: string, offloadError?: string): string {
	const instruction =
		offloadPath === null
			? formatUnstoredToolResultRetrieval(followUpHint, offloadError)
			: `read ${offloadPath} with offset and limit`;
	return `retrieve=${JSON.stringify(instruction)}`;
}

/** Input to {@link fitDispositionHeader}, shared by initial projection and later refits (#66). */
export interface DispositionHeaderInput {
	readonly appliedMode: AppliedToolResultContextMode;
	readonly kind: ToolResult["kind"];
	readonly capturedBytes: number;
	readonly displayedBytes: number;
	readonly truncated: boolean;
	readonly details: ToolResultDetails | undefined;
	readonly offloadPath: string | null;
	readonly offloadError?: string;
	readonly followUpHint: string;
	readonly provenance?: ToolResultSummaryProvenance;
	readonly fallback?: ToolResultDispositionFallback;
	/** Mandatory host prefix lines (warning, approval note, catalog notice) placed before the receipt (#66). */
	readonly prefixLines?: ReadonlyArray<string>;
	/** Full collected-shell header line and its shorter outcome-only fallback (#66). */
	readonly shellHeader?: string;
	readonly compactShellHeader?: string;
	/** Optional informational lines (e.g. launch cap note) dropped before outcome and stop facts (#66). */
	readonly optionalLines?: ReadonlyArray<string>;
}

/** A complete disposition header or compact receipt guaranteed to fit within its byte budget (#66). */
export interface FittedDispositionHeader {
	readonly text: string;
	readonly lines: ReadonlyArray<string>;
	readonly hasRetrieval: boolean;
}

const PRIORITY_FACT_KEYS: ReadonlyArray<string> = [
	"outcome",
	"exitCode",
	"exitStatus",
	"signal",
	"timedOut",
	"timedOutBy",
	"aborted",
	"outputCapped",
	"status",
	"decision",
	"safetyDecision",
	"terminate",
	"confinement",
	"error",
	"errors",
	"exitScope",
	"safety",
];

function buildContextHeaderLines(input: DispositionHeaderInput, includeFollowUp: boolean): string[] {
	const lines = [
		`[tool-result ${input.appliedMode}]`,
		`kind=${input.kind} capturedBytes=${input.capturedBytes} displayedBytes=${input.displayedBytes} truncated=${String(input.truncated)}`,
		...(input.truncated
			? [
					retrievalLine(input.offloadPath, input.followUpHint, input.offloadError),
					...(includeFollowUp ? [`followUp=${JSON.stringify(input.followUpHint)}`] : []),
				]
			: []),
	];
	if (input.provenance !== undefined) {
		lines.push(
			`summary=code/${input.provenance.algorithm} sha256=${input.provenance.sourceSha256} lines=${input.provenance.sourceLines}`,
		);
	}
	if (input.fallback !== undefined) {
		lines.push(`fallback=${input.fallback.reason} ${JSON.stringify(input.fallback.message)}`);
	}
	const facts = essentialFacts(input.details);
	if (facts !== null) lines.push(`facts=${stableJson(facts)}`);
	return lines;
}

function contextHeader(
	input: ProjectToolResultContextInput,
	appliedMode: AppliedToolResultContextMode,
	truncated: boolean,
	provenance?: ToolResultSummaryProvenance,
	displayedBytes = input.displayedBytes,
	includeFollowUp = true,
): string {
	const prefix = input.prefixLines ?? [];
	const headerLines = buildContextHeaderLines(
		{
			appliedMode,
			kind: input.kind,
			capturedBytes: input.capturedBytes,
			displayedBytes,
			truncated,
			details: input.details,
			offloadPath: input.offloadPath,
			...(input.offloadError === undefined ? {} : { offloadError: input.offloadError }),
			followUpHint: input.followUpHint,
			...(provenance === undefined ? {} : { provenance }),
			...(input.disposition.fallback === undefined ? {} : { fallback: input.disposition.fallback }),
		},
		includeFollowUp,
	);
	return [...prefix, ...headerLines].join("\n");
}

function compactFactsLine(facts: Record<string, unknown> | null, maxBytes: number): string | null {
	if (facts === null || maxBytes <= 0) return null;
	const full = `facts=${stableJson(facts)}`;
	if (byteLength(full) <= maxBytes) return full;
	const orderedKeys = [
		...PRIORITY_FACT_KEYS.filter((key) => Object.hasOwn(facts, key)),
		...Object.keys(facts)
			.sort()
			.filter((key) => !PRIORITY_FACT_KEYS.includes(key)),
	];
	const selected: Record<string, unknown> = {};
	let best: string | null = null;
	for (const key of orderedKeys) {
		selected[key] = facts[key];
		const candidate = `facts=${stableJson(selected)}`;
		if (byteLength(candidate) <= maxBytes) {
			best = candidate;
		} else {
			delete selected[key];
		}
	}
	if (best !== null) return best;
	const tokens: string[] = [];
	for (const key of orderedKeys) {
		const value = facts[key];
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
		const token = `${key}=${String(value)}`;
		const candidate = [...tokens, token].join(" ");
		if (byteLength(candidate) <= maxBytes) tokens.push(token);
	}
	return tokens.length > 0 ? tokens.join(" ") : null;
}

function compactRetrievalCandidates(input: DispositionHeaderInput): string[] {
	if (!input.truncated) return [];
	const candidates: string[] = [];
	if (input.offloadPath !== null) {
		candidates.push(retrievalLine(input.offloadPath, input.followUpHint, input.offloadError));
		candidates.push(`retrieve=${JSON.stringify(input.offloadPath)}`);
		const base = basename(input.offloadPath);
		if (base.length > 0) {
			candidates.push(`offload=${JSON.stringify(base)}`);
			const stem = base.endsWith(".txt") ? base.slice(0, -4) : base;
			if (stem.length > 0) candidates.push(`offloadId=${stem.slice(0, 16)}`);
		}
	} else {
		candidates.push(retrievalLine(null, input.followUpHint, input.offloadError));
		candidates.push(input.offloadError !== undefined ? 'retrieve="offload-failed"' : 'retrieve="unstored"');
	}
	if (input.offloadPath === null && input.provenance !== undefined) {
		candidates.push(`sha256=${input.provenance.sourceSha256.slice(0, 16)}`);
	}
	return candidates;
}

/**
 * Fit a disposition header strictly inside `maxBytes` without ever clipping a serialized header line (#66).
 * Drops the optional `followUp=` line and informational notes first; when the header still does not fit
 * (for example due to a long offload path or save error), emits a compact complete receipt prioritizing
 * outcome, stop facts (`timedOutBy`, `exitCode`, etc.) and a usable lookup id.
 */
export function fitDispositionHeader(input: DispositionHeaderInput, maxBytes: number): FittedDispositionHeader {
	if (maxBytes <= 0) return { text: "", lines: [], hasRetrieval: false };
	const prefix = input.prefixLines ?? [];
	const shell = input.shellHeader === undefined ? [] : [input.shellHeader];
	const optional = input.optionalLines ?? [];

	const fullHeaderLines = buildContextHeaderLines(input, true);
	const fullLines = [...prefix, ...shell, ...optional, ...fullHeaderLines];
	const fullText = fullLines.join("\n");
	if (byteLength(fullText) <= maxBytes) {
		return { text: fullText, lines: fullLines, hasRetrieval: input.truncated };
	}

	const noFollowUpHeaderLines = input.truncated ? buildContextHeaderLines(input, false) : fullHeaderLines;
	if (input.truncated) {
		const noFollowUpLines = [...prefix, ...shell, ...optional, ...noFollowUpHeaderLines];
		const noFollowUpText = noFollowUpLines.join("\n");
		if (byteLength(noFollowUpText) <= maxBytes) {
			return { text: noFollowUpText, lines: noFollowUpLines, hasRetrieval: true };
		}
	}
	if (optional.length > 0) {
		const withoutOptionalLines = [...prefix, ...shell, ...noFollowUpHeaderLines];
		const withoutOptionalText = withoutOptionalLines.join("\n");
		if (byteLength(withoutOptionalText) <= maxBytes) {
			return { text: withoutOptionalText, lines: withoutOptionalLines, hasRetrieval: input.truncated };
		}
	}

	// Build a compact complete receipt prioritizing prefix, shell id, outcome, stop facts and lookup id (#66).
	const lines: string[] = [];
	let remaining = maxBytes;
	const lineCost = (line: string): number => (lines.length === 0 ? byteLength(line) : 1 + byteLength(line));
	const tryAppend = (line: string): boolean => {
		const cost = lineCost(line);
		if (cost > remaining) return false;
		lines.push(line);
		remaining -= cost;
		return true;
	};

	for (const line of prefix) {
		if (line.length === 0 && lines.length === 0) continue;
		tryAppend(line);
	}

	let shellLineIndex = -1;
	const compactShell = input.compactShellHeader ?? input.shellHeader;
	if (compactShell !== undefined) {
		const shellIdToken = compactShell.split(/\s+/u)[0];
		if (tryAppend(compactShell)) {
			shellLineIndex = lines.length - 1;
		} else if (shellIdToken !== undefined && shellIdToken.length > 0 && tryAppend(shellIdToken)) {
			shellLineIndex = lines.length - 1;
		}
	}

	const statusCandidates = [
		`[tool-result ${input.appliedMode}] kind=${input.kind} truncated=${String(input.truncated)}`,
		`[${input.appliedMode} ${input.kind}${input.truncated ? " truncated" : ""}]`,
		`kind=${input.kind}`,
	];
	for (const candidate of statusCandidates) {
		if (tryAppend(candidate)) break;
	}

	const lookupCandidates = compactRetrievalCandidates(input);
	const smallestLookup = lookupCandidates[lookupCandidates.length - 1];
	const smallestLookupCost = smallestLookup === undefined ? 0 : 1 + byteLength(smallestLookup);

	const facts = essentialFacts(input.details);
	if (facts !== null && remaining > 0) {
		const sep = lines.length === 0 ? 0 : 1;
		const reservedBudget =
			smallestLookupCost > 0 && remaining - sep > smallestLookupCost
				? remaining - sep - smallestLookupCost
				: remaining - sep;
		const factsLine = compactFactsLine(facts, reservedBudget) ?? compactFactsLine(facts, remaining - sep);
		if (factsLine !== null) tryAppend(factsLine);
	}

	let hasRetrieval = false;
	for (const candidate of lookupCandidates) {
		if (tryAppend(candidate)) {
			hasRetrieval = true;
			break;
		}
	}

	if (shellLineIndex >= 0 && input.shellHeader !== undefined && lines[shellLineIndex] !== input.shellHeader) {
		const currentShell = lines[shellLineIndex] ?? "";
		const delta = byteLength(input.shellHeader) - byteLength(currentShell);
		if (delta <= remaining) {
			lines[shellLineIndex] = input.shellHeader;
			remaining -= delta;
		}
	}

	if (input.fallback !== undefined) {
		tryAppend(`fallback=${input.fallback.reason}`);
	}

	if (lines.length === 0) {
		const minimal = [`[${input.kind}]`, input.kind === "ok" ? "ok" : "err"];
		for (const candidate of minimal) {
			if (tryAppend(candidate)) break;
		}
	}

	return { text: lines.join("\n"), lines, hasRetrieval };
}

function fittedContextHeader(
	input: ProjectToolResultContextInput,
	appliedMode: AppliedToolResultContextMode,
	truncated: boolean,
	maxBytes: number,
	provenance?: ToolResultSummaryProvenance,
	displayedBytes = input.displayedBytes,
): FittedDispositionHeader {
	return fitDispositionHeader(
		{
			appliedMode,
			kind: input.kind,
			capturedBytes: input.capturedBytes,
			displayedBytes,
			truncated,
			details: input.details,
			offloadPath: input.offloadPath,
			...(input.offloadError === undefined ? {} : { offloadError: input.offloadError }),
			followUpHint: input.followUpHint,
			...(provenance === undefined ? {} : { provenance }),
			...(input.disposition.fallback === undefined ? {} : { fallback: input.disposition.fallback }),
			...(input.prefixLines !== undefined && input.prefixLines.length > 0 ? { prefixLines: input.prefixLines } : {}),
		},
		maxBytes,
	);
}

function joinHeaderAndBody(
	header: string,
	body: string,
	maxBytes: number,
	bias: ToolResultExcerptBias = "head-tail",
): { text: string; body: string } {
	if (maxBytes <= 0 || header.length === 0) return { text: "", body: "" };
	if (body.length === 0) return { text: header, body: "" };
	const headerBytes = byteLength(header);
	if (headerBytes + 1 >= maxBytes) return { text: header, body: "" };
	const excerpt = rawResultExcerpt(body, maxBytes - headerBytes - 1, bias);
	return { text: `${header}\n${excerpt}`, body: excerpt };
}

const NUL = "\u0000";

/**
 * A raw NUL cannot survive the provider conversation as content: it is not
 * printable, it terminates strings in most consumers downstream of the model,
 * and it carries no diagnostic value. It is removed from the model projection
 * only. Removal is byte-exact and touches no other byte, so multi-byte code
 * points stay whole and ANSI escape sequences are never cut mid-sequence.
 * Presentation text and the retrieval artifact keep the captured bytes.
 */
function stripNulForContext(text: string): { text: string; stripped: number } {
	if (!text.includes(NUL)) return { text, stripped: 0 };
	const parts = text.split(NUL);
	return { text: parts.join(""), stripped: parts.length - 1 };
}

function projectToolResultContextWithBody(input: ProjectToolResultContextInput): {
	projection: ToolResultContextProjection;
	body: string;
} {
	const requestedMode = input.disposition.context.mode;
	const maxBytes = input.disposition.context.maxBytes;
	const sanitized = stripNulForContext(input.text);
	const body = sanitized.text;
	// The captured text can already be a partial capture, and NUL removal drops
	// bytes the operator surface still holds. Either way content is omitted.
	const capturedTextIsComplete = input.capturedBytes <= byteLength(input.text) && sanitized.stripped === 0;
	if (requestedMode === "full") {
		const prefixLines = input.prefixLines ?? [];
		const prefixBlock = prefixLines.length > 0 ? `${prefixLines.join("\n")}\n` : "";
		const facts = essentialFacts(input.details);
		const bodyWithMeta = facts === null ? body : `${body}\n\n[tool-result metadata]\nfacts=${stableJson(facts)}`;
		const candidate = `${prefixBlock}${bodyWithMeta}`;
		if (capturedTextIsComplete && byteLength(candidate) <= maxBytes) {
			return {
				projection: {
					text: candidate,
					appliedMode: "full",
					truncated: false,
					headerLines: prefixLines,
					body,
					hasRetrieval: false,
				},
				body,
			};
		}
		const header = fittedContextHeader(input, "bounded", true, maxBytes);
		const joined = joinHeaderAndBody(header.text, body, maxBytes, input.disposition.context.downgradeExcerpt);
		return {
			projection: {
				text: joined.text,
				appliedMode: "bounded",
				truncated: true,
				downgrade: { from: "full", to: "bounded", reason: "hard-budget" },
				headerLines: header.lines,
				body: joined.body,
				hasRetrieval: header.hasRetrieval,
			},
			body: joined.body,
		};
	}
	if (requestedMode === "metadata-only") {
		const header = fittedContextHeader(input, "metadata-only", input.capturedBytes > 0, maxBytes);
		return {
			projection: {
				text: header.text,
				appliedMode: "metadata-only",
				truncated: input.capturedBytes > 0,
				headerLines: header.lines,
				body: "",
				hasRetrieval: header.hasRetrieval,
			},
			body: "",
		};
	}
	if (requestedMode === "summary") {
		const diagnostic = input.disposition.context.strategy === "diagnostic";
		const provenance: ToolResultSummaryProvenance = {
			producer: "code",
			algorithm: diagnostic ? "sha256-diagnostic-v1" : "sha256-head-tail-v1",
			sourceSha256: sha256Hex(input.text),
			sourceLines: sourceLineCount(input.text),
		};
		const redact = input.disposition.context.redact !== false;
		// Budget against the fitted truncated header, which adds the retrieve and followUp
		// lines; a complete selection drops them below, so this only ever over-reserves.
		const budgetHeader = fittedContextHeader(input, "summary", true, maxBytes, provenance);
		const bodyBudget = Math.max(0, maxBytes - byteLength(budgetHeader.text) - 1);
		const selected = diagnostic
			? deterministicDiagnosticSummary(body, bodyBudget, redact)
			: deterministicHeadTailSummary(body, redact);
		const summaryBytes = byteLength(selected.text);
		if (selected.redactions > 0) provenance.redactions = selected.redactions;
		// "Nothing omitted" is only true if the whole selection also survives the
		// header it would then render, so the claim can never itself be truncated.
		const completeHeader = contextHeader(input, "summary", false, provenance, summaryBytes);
		const fits = byteLength(completeHeader) + 1 + summaryBytes <= maxBytes;
		const truncated = input.capturedBytes > 0 && !(capturedTextIsComplete && selected.complete && fits);
		const initialHeader = fittedContextHeader(input, "summary", truncated, maxBytes, provenance, summaryBytes);
		const provisional = joinHeaderAndBody(initialHeader.text, selected.text, maxBytes);
		const emittedBytes = byteLength(provisional.body);
		const finalHeader =
			emittedBytes === summaryBytes
				? initialHeader
				: fittedContextHeader(input, "summary", truncated, maxBytes, provenance, emittedBytes);
		const joined =
			emittedBytes === summaryBytes ? provisional : joinHeaderAndBody(finalHeader.text, provisional.body, maxBytes);
		return {
			projection: {
				text: joined.text,
				appliedMode: "summary",
				truncated,
				summaryProvenance: provenance,
				headerLines: finalHeader.lines,
				body: joined.body,
				hasRetrieval: finalHeader.hasRetrieval,
			},
			body: joined.body,
		};
	}
	const completeHeader = contextHeader(input, "bounded", false);
	const truncated = byteLength(completeHeader) + 1 + byteLength(body) > maxBytes || !capturedTextIsComplete;
	const header = fittedContextHeader(input, "bounded", truncated, maxBytes);
	const joined = joinHeaderAndBody(header.text, body, maxBytes, input.disposition.context.excerpt);
	return {
		projection: {
			text: joined.text,
			appliedMode: "bounded",
			truncated,
			headerLines: header.lines,
			body: joined.body,
			hasRetrieval: header.hasRetrieval,
		},
		body: joined.body,
	};
}

/** Build the deterministic model projection for a normalized disposition. */
export function projectToolResultContext(input: ProjectToolResultContextInput): ToolResultContextProjection {
	return projectToolResultContextWithBody(input).projection;
}

const DIGEST_FACT_KEYS = [
	"outcome",
	"exitCode",
	"timedOut",
	"aborted",
	"outputCapped",
	"signal",
	"status",
	"error",
	"decision",
	"next",
] as const;

function digestFactText(details: ToolResultDetails | undefined): string {
	if (details === undefined) return "";
	const facts: string[] = [];
	for (const key of DIGEST_FACT_KEYS) {
		if (details[key] !== undefined) facts.push(`${key}=${stableJson(details[key])}`);
	}
	return facts.join(" ");
}

function digestText(
	status: string,
	facts: string,
	body: string,
	redactions: number,
	maxBytes: number,
): { text: string; redactions: number } {
	const tally = createRedactionTally();
	const safeStatus = redactSecretsText(status, tally);
	const safeFacts = redactSecretsText(facts, tally);
	const statusAndFacts = [safeStatus, safeFacts].filter((value) => value.length > 0).join(" ");
	const bodyBudget = Math.max(0, maxBytes - byteLength(statusAndFacts) - 2);
	const selected = deterministicDiagnosticSummary(body, bodyBudget, true);
	const candidate = [statusAndFacts, selected.text.replace(/\s+/gu, " ").trim()]
		.filter((value) => value.length > 0)
		.join("; ");
	return {
		text: capDigestUtf8(candidate, maxBytes),
		redactions: redactions + tally.count + selected.redactions,
	};
}

/**
 * Reuse the applied model-context projection as task memory's diagnostic
 * source. Metadata-only never contributes captured content, and bounded or
 * summarized modes contribute only the body admitted by that projection.
 */
export function deterministicToolResultDigest(
	input: ProjectToolResultContextInput,
	maxBytes = TOOL_RESULT_DIGEST_MAX_BYTES,
): ToolResultDigest {
	const { projection, body } = projectToolResultContextWithBody(input);
	const status = [
		`kind=${input.kind}`,
		`mode=${projection.appliedMode}`,
		`truncated=${String(projection.truncated)}`,
		...(projection.appliedMode === "metadata-only" || projection.truncated
			? [`capturedBytes=${input.capturedBytes}`]
			: []),
	].join(" ");
	const digest = digestText(
		status,
		digestFactText(input.details),
		body,
		projection.summaryProvenance?.redactions ?? 0,
		Math.max(1, Math.floor(maxBytes)),
	);
	return {
		text: digest.text,
		provenance: {
			producer: "code",
			source: "canonical-result-disposition",
			algorithm: "redacted-context-digest-v1",
			contextMode: projection.appliedMode,
			...(projection.summaryProvenance === undefined ? {} : { summaryAlgorithm: projection.summaryProvenance.algorithm }),
			...(digest.redactions > 0 ? { redactions: digest.redactions } : {}),
		},
	};
}

/** Deterministic digest for results without a canonical disposition. */
export function textToolResultDigest(
	text: string,
	options: { outcome: "ok" | "error"; maxBytes?: number },
): ToolResultDigest {
	const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? TOOL_RESULT_DIGEST_MAX_BYTES));
	const fallback = options.outcome === "error" && text.trim().length === 0 ? "an unknown tool error" : text;
	const digest = digestText("", "", fallback, 0, maxBytes);
	return {
		text: digest.text,
		provenance: {
			producer: "code",
			source: "text-fallback",
			algorithm: "redacted-text-digest-v1",
			...(digest.redactions > 0 ? { redactions: digest.redactions } : {}),
		},
	};
}

/** Reapply the memory boundary's redaction and byte cap to a supplied digest. */
export function sanitizeToolResultDigest(
	digest: ToolResultDigest,
	maxBytes = TOOL_RESULT_DIGEST_MAX_BYTES,
): ToolResultDigest {
	const tally = createRedactionTally();
	const safe = redactSecretsText(digest.text, tally).replace(/\s+/gu, " ").trim();
	const redactions = (digest.provenance.redactions ?? 0) + tally.count;
	return {
		text: capDigestUtf8(safe, Math.max(1, Math.floor(maxBytes))),
		provenance: {
			...digest.provenance,
			...(redactions > 0 ? { redactions } : {}),
		},
	};
}

/** The text inserted into the provider conversation for a registry result. */
export function toolResultContextText(result: ToolResult): string {
	if (result.modelContext !== undefined) return result.modelContext;
	return result.kind === "ok" ? result.output : result.message;
}

/** Whether a registry or agent-tool result is an applied canonical failure envelope. */
export function isDispositionedToolResultError(result: unknown): boolean {
	if (!isRecord(result)) return false;
	const details = isRecord(result.details) ? result.details : null;
	const metadata = details !== null && isRecord(details.resultDisposition) ? details.resultDisposition : null;
	const kind = result.kind ?? details?.kind;
	return kind === "error" && metadata?.version === 1 && metadata.applications === 1;
}

/**
 * An error result whose details carry a structured refusal, such as a skill
 * the context tool would not load. Like a dispositioned error it is returned
 * rather than thrown, because a thrown error reaches the transcript with its
 * details replaced by `{}`; the model sees the same message either way.
 */
export function isRefusalToolResultError(result: unknown): boolean {
	if (!isRecord(result)) return false;
	const details = isRecord(result.details) ? result.details : null;
	const kind = result.kind ?? details?.kind;
	return kind === "error" && details !== null && isRecord(details.refusal) && typeof details.refusal.kind === "string";
}

/** Operator text retained beside an independently projected AgentToolResult. */
export function toolResultPresentationText(result: unknown): string | null {
	if (!isRecord(result)) return null;
	const details = isRecord(result.details) ? result.details : null;
	const metadata = details !== null && isRecord(details.resultDisposition) ? details.resultDisposition : null;
	const presentation = metadata !== null && isRecord(metadata.presentation) ? metadata.presentation : null;
	return presentation !== null && typeof presentation.content === "string" ? presentation.content : null;
}

/** The text blocks of a tool result's content, joined and trimmed: what the tool told the model. */
export function toolResultText(content: unknown): string {
	if (!Array.isArray(content)) return "";
	return content
		.map((block) => (isRecord(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
		.join("")
		.trim();
}
