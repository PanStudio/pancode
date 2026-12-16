// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { sha256Hex } from "../../../core/hash.js";
import { isRecord } from "../../../core/type-guards.js";
import type { WikiDependencyChange, WikiPageResolution, WikiSnapshot, WikiSnapshotPage } from "./reader-types.js";

const ACP_MAX_LINES = 200;
const ACP_MAX_LINE_BYTES = 1024;
const MAX_HEADER_LINES = 8;
const MAX_CURSOR_CHARS = 200;
const MAX_CURSOR_OFFSET = 999_999_999;
const MAX_CURSOR_JSON_BYTES = 142; // 10 ("cursor:v1:") + ceil(142 * 4 / 3) = 200
const CURSOR_PREFIX = "cursor:v1:";
const PAGE_ID_HEX_LEN = 16;
const PAGE_ID_HASH_LEN = 24;
const EVIDENCE_SAMPLE_BYTES = 280;
const HEADER_PREVIEW_BYTES = 240;

const SHA256_HEX_RE = /^[0-9a-f]{64}$/u;
const PAGE_ID_HASH_RE = /^[0-9a-f]{24}$/u;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/u;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const LIST_KEYS = new Set(["v", "s", "k", "o"]);
const PAGE_KEYS = new Set(["v", "s", "k", "o", "i", "ih"]);

// Strip 7-bit/8-bit ANSI escape sequences (OSC, DCS/SOS/PM/APC, CSI, nF/2-byte ESC, bare ESC).
const TERMINAL_ESCAPE_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape neutralization
	/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|\[[0-?]*[ -/]*[@-~]?|[ -/]*[0-~])|\x1b|\u009b[0-?]*[ -/]*[@-~]?|\u009d[^\u0007\u009c\x1b]*(?:\u0007|\u009c|\x1b\\)?|[\u0090\u0098\u009e\u009f][^\u009c\x1b]*(?:\u009c|\x1b\\)?/gu;
// Strip C0/C1 controls, DEL, Unicode line/paragraph separators, and bidi overrides/isolates.
const CONTROL_AND_BIDI_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control and bidi neutralization
	/[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
// Reject control and bidi characters in lookup queries and decoded cursor IDs.
const FORBIDDEN_QUERY_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control and bidi chars in queries
	/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

type CursorTarget = { kind: "list" | "changed"; offset: number } | { kind: "page"; pageId: string; offset: number };

type PageMatch = { by: "id"; value: string } | { by: "hash"; value: string };

type ParsedCursor =
	| { ok: true; snapshotIdentity: string; kind: "list" | "changed"; offset: number }
	| { ok: true; snapshotIdentity: string; kind: "page"; match: PageMatch; offset: number }
	| { ok: false; message: string };

/** Stable single-token SHA-256 path ID (`p_<16 lowercase hex>`) for a wiki-relative POSIX `.md` path. */
export function wikiPageId(relPath: string): string {
	return `p_${sha256Hex(relPath).slice(0, PAGE_ID_HEX_LEN)}`;
}

function neutralize(text: string, inline: boolean): string {
	const stripped = text.replace(TERMINAL_ESCAPE_RE, "");
	const flat = inline ? stripped.replace(/[\r\n\u2028\u2029]+/gu, " ") : stripped;
	return flat.replace(/\t/gu, "  ").replace(CONTROL_AND_BIDI_RE, "");
}

function sliceUtf8End(text: string, start: number, maxBytes: number): number {
	let index = start;
	let bytes = 0;
	while (index < text.length) {
		const cp = text.codePointAt(index) ?? 0;
		const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
		if (bytes + cpBytes > maxBytes) break;
		bytes += cpBytes;
		index += cp > 0xffff ? 2 : 1;
	}
	if (index === start && start < text.length) {
		return start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1);
	}
	return index;
}

function truncateUtf8(clean: string, maxBytes: number): { text: string; shortened: boolean } {
	if (Buffer.byteLength(clean, "utf8") <= maxBytes) return { text: clean, shortened: false };
	const end = sliceUtf8End(clean, 0, Math.max(4, maxBytes - 3));
	return { text: `${clean.slice(0, end).trimEnd()}...`, shortened: true };
}

function boundPreview(text: string, maxBytes: number): { text: string; shortened: boolean } {
	return truncateUtf8(neutralize(text, true).trim(), maxBytes);
}

function boundHeaderLine(text: string): string {
	return truncateUtf8(neutralize(text, true).trimEnd(), ACP_MAX_LINE_BYTES).text;
}

/** Wrap one neutralized line into `<= 1024`-byte UTF-8 chunks with zero hidden truncation. */
function wrapPrefixedLine(prefix: string, contPrefix: string, clean: string, blankLine?: string): string[] {
	const content = clean.trimEnd();
	if (content.trim().length === 0) {
		if (blankLine !== undefined) return [blankLine];
		const trimmed = prefix.trimEnd();
		return trimmed.length > 0 ? [trimmed] : [];
	}
	const out: string[] = [];
	let pos = 0;
	while (pos < content.length) {
		const activePrefix = out.length === 0 ? prefix : contPrefix;
		const budget = Math.max(4, ACP_MAX_LINE_BYTES - Buffer.byteLength(activePrefix, "utf8"));
		let end = sliceUtf8End(content, pos, budget);
		let nextPos = end;
		if (end < content.length) {
			const spaceIdx = content.lastIndexOf(" ", end - 1);
			if (spaceIdx > pos + Math.floor((end - pos) / 2) && content.slice(pos, spaceIdx).trimEnd().length > 0) {
				end = spaceIdx;
				nextPos = spaceIdx + 1;
			}
		}
		const chunk = content.slice(pos, end).trimEnd();
		if (chunk.length > 0) out.push(`${activePrefix}${chunk}`);
		else if (blankLine !== undefined) out.push(blankLine);
		pos = nextPos;
	}
	return out;
}

function pushWrapped(lines: string[], prefix: string, contPrefix: string, raw: string): void {
	for (const chunk of wrapPrefixedLine(prefix, contPrefix, neutralize(raw, true))) lines.push(chunk);
}

function normalizeIdentity(identity: string): string {
	return SHA256_HEX_RE.test(identity) ? identity : sha256Hex(identity);
}

function encodeCursor(snapshot: WikiSnapshot, target: CursorTarget): string {
	const s = normalizeIdentity(snapshot.identity);
	const o = Math.max(0, Math.min(MAX_CURSOR_OFFSET, Math.trunc(target.offset)));
	let json: string;
	if (target.kind === "page") {
		const direct = JSON.stringify({ v: 1, s, k: "page", i: target.pageId, o });
		if (Buffer.byteLength(direct, "utf8") <= MAX_CURSOR_JSON_BYTES) {
			json = direct;
		} else {
			const ih = sha256Hex(target.pageId).slice(0, PAGE_ID_HASH_LEN);
			json = JSON.stringify({ v: 1, s, k: "page", ih, o });
		}
	} else {
		json = JSON.stringify({ v: 1, s, k: target.kind, o });
	}
	return `${CURSOR_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
}

function parseCursor(token: string): ParsedCursor {
	const fail = (message: string): ParsedCursor => ({ ok: false, message });
	if (token.length > MAX_CURSOR_CHARS) return fail(`Wiki cursor exceeds ${MAX_CURSOR_CHARS}-character limit.`);
	if (!token.startsWith(CURSOR_PREFIX)) {
		return fail(`Unsupported or malformed wiki cursor; expected ${CURSOR_PREFIX}<base64url>.`);
	}
	const payload = token.slice(CURSOR_PREFIX.length);
	if (payload.length === 0 || !BASE64URL_RE.test(payload)) {
		return fail("Malformed wiki cursor encoding; expected unpadded base64url.");
	}
	const bytes = Buffer.from(payload, "base64url");
	if (bytes.byteLength === 0 || bytes.toString("base64url") !== payload) {
		return fail("Non-canonical wiki cursor encoding.");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(UTF8_FATAL.decode(bytes));
	} catch {
		return fail("Wiki cursor payload is not valid UTF-8 JSON.");
	}
	if (!isRecord(parsed) || parsed.v !== 1) return fail("Unsupported wiki cursor version; expected version 1.");
	const snapshotIdentity = parsed.s;
	if (typeof snapshotIdentity !== "string" || !SHA256_HEX_RE.test(snapshotIdentity)) {
		return fail("Wiki cursor snapshot identity is invalid.");
	}
	const offset = parsed.o;
	if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 || offset > MAX_CURSOR_OFFSET) {
		return fail("Wiki cursor offset is invalid.");
	}
	const kind = parsed.k;
	const keys = Object.keys(parsed);
	if (kind === "list" || kind === "changed") {
		if (keys.length !== 4 || !keys.every((k) => LIST_KEYS.has(k))) return fail("Wiki cursor has unexpected fields.");
		return { ok: true, snapshotIdentity, kind, offset };
	}
	if (kind === "page") {
		const hasId = Object.hasOwn(parsed, "i");
		const hasHash = Object.hasOwn(parsed, "ih");
		if (keys.length !== 5 || hasId === hasHash || !keys.every((k) => PAGE_KEYS.has(k))) {
			return fail("Wiki page cursor has invalid fields.");
		}
		if (hasId) {
			if (typeof parsed.i !== "string" || parsed.i.length === 0 || FORBIDDEN_QUERY_RE.test(parsed.i)) {
				return fail("Wiki page cursor id is invalid.");
			}
			return { ok: true, snapshotIdentity, kind: "page", match: { by: "id", value: parsed.i }, offset };
		}
		if (typeof parsed.ih !== "string" || !PAGE_ID_HASH_RE.test(parsed.ih)) {
			return fail("Wiki page cursor id hash is invalid.");
		}
		return { ok: true, snapshotIdentity, kind: "page", match: { by: "hash", value: parsed.ih }, offset };
	}
	return fail("Wiki cursor kind must be list, changed, or page.");
}

const shortDigest = (identity: string): string => normalizeIdentity(identity).slice(0, 16);
const shortHash = (hash: string | null): string => (hash === null ? "none" : hash.slice(0, 8));
const publishedLabel = (updatedAt: string | null): string =>
	updatedAt !== null ? boundPreview(updatedAt, 64).text : "unrecorded";

function statusCounts(pages: readonly WikiSnapshotPage[]): Record<WikiSnapshotPage["status"], number> {
	const counts: Record<WikiSnapshotPage["status"], number> = { verified: 0, changed: 0, pending: 0, unknown: 0 };
	for (const page of pages) counts[page.status] += 1;
	return counts;
}

function orderedPages(pages: readonly WikiSnapshotPage[]): WikiSnapshotPage[] {
	const rank = (p: WikiSnapshotPage): number => (p.path === "quickstart.md" ? 0 : p.generated ? 2 : 1);
	return [...pages].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
}

function formatGit(snapshot: WikiSnapshot): string {
	const { git } = snapshot;
	if (git.state === "same") return `same (${shortHash(git.currentHead)})`;
	if (git.state === "advanced") return `advanced (${shortHash(git.recordedHead)} -> ${shortHash(git.currentHead)})`;
	return `unavailable${git.reason ? ` (${boundPreview(git.reason, 80).text})` : ""}`;
}

function formatCompleteness(snapshot: WikiSnapshot): string {
	const { completeness: c } = snapshot;
	if (c.state === "unknown") return "unknown";
	const parts = [`${c.pagesWritten}/${c.pagesPlanned} written`];
	if (c.missingWrittenPaths.length > 0) parts.push(`${c.missingWrittenPaths.length} missing`);
	if (c.pagesPending > 0) parts.push(`${c.pagesPending} owed`);
	if (c.unplannedPaths.length > 0) parts.push(`${c.unplannedPaths.length} unplanned`);
	return `${c.state} (${parts.join(", ")})`;
}

function formatProvenance(snapshot: WikiSnapshot, view: string): string {
	return boundHeaderLine(
		`Wiki snapshot ${shortDigest(snapshot.identity)} | view: ${view} | publication: ${snapshot.publication} ` +
			`| published: ${publishedLabel(snapshot.updatedAt)} (page dates not recorded) ` +
			`| git: ${formatGit(snapshot)} | integrity: ${snapshot.integrity.state} ` +
			`| completeness: ${formatCompleteness(snapshot)}`,
	);
}

function formatWarning(snapshot: WikiSnapshot, page?: WikiSnapshotPage): string {
	if (snapshot.publication === "absent") {
		return "Warning: No wiki is published under .pancode/wiki; inspect current workspace code directly.";
	}
	const caveats: string[] = [];
	if (page) {
		if (page.status === "changed") {
			const n = `${page.changedDependencies.length}${page.changedDependenciesTruncated ? "+" : ""}`;
			caveats.push(`page has ${n} changed dep${page.changedDependencies.length === 1 ? "" : "s"}`);
		} else if (page.status === "pending") caveats.push("page is pending validation");
		else if (page.status === "unknown") caveats.push("page freshness is unverified");
	} else {
		const counts = statusCounts(snapshot.pages);
		if (counts.changed > 0) caveats.push(`${counts.changed} changed`);
		if (counts.unknown > 0) caveats.push(`${counts.unknown} unknown`);
		if (counts.pending > 0) caveats.push(`${counts.pending} pending`);
		if (snapshot.completeness.missingWrittenPaths.length > 0) {
			caveats.push(`${snapshot.completeness.missingWrittenPaths.length} missing`);
		}
		if (snapshot.completeness.pendingPaths.length > 0) caveats.push(`${snapshot.completeness.pendingPaths.length} owed`);
	}
	if (snapshot.git.state === "advanced") caveats.push("git HEAD advanced");
	if (snapshot.git.state === "unavailable") caveats.push("git unavailable");
	if (snapshot.integrity.state !== "ok") caveats.push(`integrity ${snapshot.integrity.state}`);
	if (snapshot.pagesTruncated) caveats.push("inventory capped");
	const detail = caveats.length > 0 ? ` (${caveats.join("; ")})` : "";
	return boundHeaderLine(
		`Warning: Historical wiki prose from wiki publication ${publishedLabel(snapshot.updatedAt)} ` +
			`(page dates not recorded)${detail}; verify against current code before relying on claims.`,
	);
}

function appendSample(base: string, label: string, items: readonly string[]): string {
	if (items.length === 0) return base;
	const prefix = ` | ${label}: `;
	const shown: string[] = [];
	let used = Buffer.byteLength(prefix, "utf8");
	for (const raw of items) {
		const item = neutralize(raw, true).trim();
		if (item.length === 0) continue;
		const sep = shown.length > 0 ? ", " : "";
		const reserve = items.length > shown.length + 1 ? 12 : 0;
		const needed = Buffer.byteLength(sep, "utf8") + Buffer.byteLength(item, "utf8");
		if (used + needed + reserve > EVIDENCE_SAMPLE_BYTES) {
			if (shown.length === 0 && EVIDENCE_SAMPLE_BYTES - used - reserve >= 12) {
				shown.push(boundPreview(item, EVIDENCE_SAMPLE_BYTES - used - reserve).text);
			}
			break;
		}
		shown.push(item);
		used += needed;
	}
	if (shown.length === 0) return base;
	const extra = items.length > shown.length ? ` (+${items.length - shown.length})` : "";
	const candidate = `${base}${prefix}${shown.join(", ")}${extra}`;
	return Buffer.byteLength(candidate, "utf8") <= ACP_MAX_LINE_BYTES ? candidate : base;
}

function formatEvidenceHeader(page: WikiSnapshotPage): string {
	const changed = `${page.changedDependencies.length}${page.changedDependenciesTruncated ? "+" : ""}`;
	let line =
		`Evidence: sources=${page.sources.length} tests=${page.tests.length} deps=${page.dependencies.length} ` +
		`changed=${changed} unknown=${page.unknownDependencies.length}`;
	line = appendSample(line, "sources", page.sources);
	line = appendSample(
		line,
		"stale",
		page.changedDependencies.map((d) => `${d.path}[${d.kind}]`),
	);
	return boundHeaderLine(appendSample(line, "unknown", page.unknownDependencies));
}

function formatDepChange(c: WikiDependencyChange): string {
	const rec = shortHash(c.recordedHash);
	if (c.kind === "deleted") return `${c.path} [deleted] recorded=${rec} current=absent (proven)`;
	if (c.kind === "added") return `${c.path} [added] recorded=none current=${shortHash(c.currentHash)}`;
	return `${c.path} [modified] recorded=${rec} current=${shortHash(c.currentHash)}`;
}

function pushPreamble(lines: string[], snapshot: WikiSnapshot, includeCap: boolean): void {
	if (includeCap && snapshot.pagesTruncated) {
		lines.push("Notice: Wiki markdown inventory hit a walk or byte cap; additional pages on disk may be omitted.");
	}
	if (snapshot.git.state === "unavailable" && snapshot.git.reason) {
		pushWrapped(lines, "Git detail: ", "  ", snapshot.git.reason);
	}
	if (snapshot.integrity.issues.length > 0) {
		lines.push(`Integrity issues (${snapshot.integrity.issues.length}):`);
		for (const issue of snapshot.integrity.issues) {
			pushWrapped(lines, "  - ", "    ", `${issue.code}${issue.path ? ` (${issue.path})` : ""}: ${issue.message}`);
		}
	}
}

function pushMissingAndOwed(lines: string[], snapshot: WikiSnapshot): void {
	const { missingWrittenPaths, pendingPaths } = snapshot.completeness;
	if (missingWrittenPaths.length > 0) {
		lines.push(`Missing written pages (${missingWrittenPaths.length} — marked written in plan, absent from disk):`);
		for (const path of missingWrittenPaths) pushWrapped(lines, "  - ", "    ", path);
	}
	if (pendingPaths.length > 0) {
		const idByPath = new Map(snapshot.pages.map((p) => [p.path, p.id]));
		lines.push(`Owed planned pages (${pendingPaths.length} — pending in plan):`);
		for (const path of pendingPaths) {
			const draftId = idByPath.get(path);
			const state = draftId !== undefined ? `[draft on disk: ${draftId}]` : "[unwritten]";
			pushWrapped(lines, "  - ", "    ", `${path} ${state}`);
		}
	}
}

function pushCatalogEntry(lines: string[], snapshot: WikiSnapshot, page: WikiSnapshotPage, withSummary: boolean): void {
	const notes: string[] = [];
	if (page.changedDependencies.length > 0) {
		notes.push(`${page.changedDependencies.length}${page.changedDependenciesTruncated ? "+" : ""} changed`);
	}
	if (page.unknownDependencies.length > 0) notes.push(`${page.unknownDependencies.length} unknown`);
	const nav = page.generated ? " [nav]" : "";
	const note = notes.length > 0 ? ` (${notes.join(", ")})` : "";
	const summary = withSummary && page.summary.length > 0 ? `: ${page.summary}` : "";
	pushWrapped(lines, "- ", "  ", `${page.id} [${page.status}]${nav} ${page.path} — ${page.title}${note}${summary}`);
	lines.push(`  open: /context wiki ${encodeCursor(snapshot, { kind: "page", pageId: page.id, offset: 0 })}`);
}

function normalizeLegacyQuery(raw: string): string | null {
	if (raw.length === 0 || FORBIDDEN_QUERY_RE.test(raw)) return null;
	let normalized = raw.replace(/\\/gu, "/");
	if (normalized.startsWith("/") || /^[A-Za-z]:/u.test(normalized)) return null;
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	if (normalized.startsWith(".pancode/wiki/")) normalized = normalized.slice(".pancode/wiki/".length);
	normalized = normalized.replace(/\/+$/u, "");
	if (normalized.length === 0) return null;
	return normalized.split("/").some((s) => s === "" || s === "." || s === "..") ? null : normalized;
}

function resolveMatches(matches: readonly WikiSnapshotPage[]): WikiPageResolution | null {
	if (matches.length === 0) return null;
	if (matches.length === 1 && matches[0]) return { ok: true, page: matches[0] };
	return { ok: false, kind: "ambiguous", matches: orderedPages(matches) };
}

/**
 * Resolve a page by stable SHA-256 ID, unique legacy wiki path (`.pancode/wiki/...`, `./...`, optional `.md`),
 * or unique page title. Rejects traversal/control inputs and reports ambiguity explicitly without fuzzy guesses.
 */
export function resolveWikiPage(snapshot: WikiSnapshot, query: string): WikiPageResolution {
	const trimmed = query.trim();
	if (trimmed.length === 0 || FORBIDDEN_QUERY_RE.test(trimmed)) return { ok: false, kind: "not-found", matches: [] };

	const exactId = resolveMatches(snapshot.pages.filter((p) => p.id === trimmed));
	if (exactId !== null) return exactId;

	const legacy = normalizeLegacyQuery(trimmed);
	if (legacy !== null) {
		const legacyMd = legacy.endsWith(".md") ? legacy : `${legacy}.md`;
		const legacyId = wikiPageId(legacyMd);
		const exactPath = resolveMatches(
			snapshot.pages.filter((p) => p.path === legacy || p.path === legacyMd || p.id === legacyId),
		);
		if (exactPath !== null) return exactPath;
	}

	const exactTitle = resolveMatches(snapshot.pages.filter((p) => p.title.trim() === trimmed));
	if (exactTitle !== null) return exactTitle;

	const lowerQuery = trimmed.toLowerCase();
	const lowerLegacy = legacy?.toLowerCase() ?? null;
	const lowerMd = lowerLegacy === null ? null : lowerLegacy.endsWith(".md") ? lowerLegacy : `${lowerLegacy}.md`;
	const ci = resolveMatches(
		snapshot.pages.filter((p) => {
			if (lowerLegacy !== null && lowerMd !== null) {
				const path = p.path.toLowerCase();
				if (path === lowerLegacy || path === lowerMd) return true;
			}
			return p.title.trim().toLowerCase() === lowerQuery;
		}),
	);
	return ci ?? { ok: false, kind: "not-found", matches: [] };
}

function sanitizeHeader(header: readonly string[]): string[] {
	return header
		.slice(0, MAX_HEADER_LINES)
		.map(boundHeaderLine)
		.filter((line) => line.trim().length > 0);
}

function paginate(
	header: readonly string[],
	body: readonly string[],
	offset: number,
	makeCursor: (nextOffset: number) => string,
): string[] {
	const safeHeader = sanitizeHeader(header);
	const available = ACP_MAX_LINES - safeHeader.length;
	const safeBody = body.length > 0 ? body : ["(no content)"];

	if (offset < 0 || offset >= safeBody.length) {
		return [
			...safeHeader,
			boundHeaderLine(`Error: Cursor offset ${offset} is out of range for ${safeBody.length} lines.`),
			"Restart with /context wiki, /context wiki --changed, or /context wiki <id>.",
		].slice(0, ACP_MAX_LINES);
	}
	if (safeBody.length - offset <= available) return [...safeHeader, ...safeBody.slice(offset)];

	// Reserve 1 line for continuation; guaranteed >= 1 line of forward progress per chunk.
	const nextOffset = offset + Math.max(1, available - 1);
	const nextLine = boundHeaderLine(
		`Next: /context wiki ${makeCursor(nextOffset)} (lines ${offset + 1}-${nextOffset} of ${safeBody.length})`,
	);
	return [...safeHeader, ...safeBody.slice(offset, nextOffset), nextLine];
}

function boundedResponse(header: readonly string[], body: readonly string[], overflowNotice: string): string[] {
	const safeHeader = sanitizeHeader(header);
	const available = ACP_MAX_LINES - safeHeader.length;
	if (body.length <= available) return [...safeHeader, ...body];
	return [...safeHeader, ...body.slice(0, Math.max(1, available - 1)), boundHeaderLine(overflowNotice)];
}

function renderCatalogView(snapshot: WikiSnapshot, kind: "list" | "changed", offset: number): string[] {
	const makeCursor = (next: number): string => encodeCursor(snapshot, { kind, offset: next });
	if (snapshot.publication === "absent") {
		const header = [formatProvenance(snapshot, kind), formatWarning(snapshot)];
		return paginate(header, ["No wiki exists under .pancode/wiki."], offset, makeCursor);
	}

	const counts = statusCounts(snapshot.pages);
	const { completeness } = snapshot;
	const missingCount = completeness.missingWrittenPaths.length;
	const owedCount = completeness.pendingPaths.length;
	const ordered = orderedPages(snapshot.pages);
	const changed = ordered.filter((p) => p.status === "changed");
	const summaryLine =
		kind === "list"
			? `Summary: pages=${snapshot.pages.length} (verified=${counts.verified}, changed=${counts.changed}, ` +
				`pending=${counts.pending}, unknown=${counts.unknown}) | missing_written=${missingCount} ` +
				`| owed_pending=${owedCount} | unplanned=${completeness.unplannedPaths.length} ` +
				`| integrity_issues=${snapshot.integrity.issues.length}`
			: `Summary: changed=${changed.length}/${snapshot.pages.length} | unknown=${counts.unknown} ` +
				`| pending=${counts.pending} | missing_written=${missingCount} | owed_pending=${owedCount} ` +
				`| integrity_issues=${snapshot.integrity.issues.length}`;
	const header = [formatProvenance(snapshot, kind), formatWarning(snapshot), summaryLine];

	const body: string[] = [];
	pushPreamble(body, snapshot, true);
	if (kind === "list") {
		if (ordered.length === 0) body.push("No readable markdown pages were found under .pancode/wiki.");
		else {
			body.push(`Pages (${ordered.length}):`);
			for (const page of ordered) pushCatalogEntry(body, snapshot, page, true);
		}
	} else if (changed.length === 0) {
		const hasCaveats =
			counts.unknown > 0 ||
			counts.pending > 0 ||
			missingCount > 0 ||
			owedCount > 0 ||
			snapshot.integrity.state !== "ok" ||
			snapshot.git.state !== "same";
		body.push(
			hasCaveats
				? "No pages have proven source drift, but unverified, pending, missing/owed, or snapshot caveats remain."
				: "No wiki pages have source drift against recorded publication hashes.",
		);
	} else {
		body.push(`Changed pages (${changed.length}):`);
		for (const page of changed) {
			pushCatalogEntry(body, snapshot, page, false);
			pushWrapped(
				body,
				`  sources (${page.sources.length}): `,
				"    ",
				page.sources.length > 0 ? page.sources.join(", ") : "none",
			);
			if (page.tests.length > 0) pushWrapped(body, `  tests (${page.tests.length}): `, "    ", page.tests.join(", "));
			for (const dep of page.changedDependencies) pushWrapped(body, "  changed: ", "    ", formatDepChange(dep));
			if (page.changedDependenciesTruncated) {
				body.push("  changed: Notice: additional changed dependencies omitted at snapshot per-page cap.");
			}
			if (page.unknownDependencies.length > 0) {
				pushWrapped(body, `  unknown (${page.unknownDependencies.length}): `, "    ", page.unknownDependencies.join(", "));
			}
		}
	}

	pushMissingAndOwed(body, snapshot);
	if (kind === "list" && completeness.unplannedPaths.length > 0) {
		body.push(`Unplanned pages on disk (${completeness.unplannedPaths.length} — absent from plan):`);
		for (const path of completeness.unplannedPaths) pushWrapped(body, "  - ", "    ", path);
	}
	return paginate(header, body, offset, makeCursor);
}

function renderDetailView(snapshot: WikiSnapshot, page: WikiSnapshotPage, offset: number): string[] {
	const pathPreview = boundPreview(page.path, HEADER_PREVIEW_BYTES);
	const titlePreview = boundPreview(page.title, HEADER_PREVIEW_BYTES);
	const header = [
		formatProvenance(snapshot, `page:${page.id}`),
		formatWarning(snapshot, page),
		`Page: ${page.id} | status: ${page.status} | kind: ${page.generated ? "nav" : "content"} ` +
			`| sha256: ${page.sha256.slice(0, 16)} | path: ${pathPreview.text} | title: ${titlePreview.text}`,
		formatEvidenceHeader(page),
	];

	const body: string[] = [];
	if (pathPreview.shortened) pushWrapped(body, "Path: ", "  ", page.path);
	if (titlePreview.shortened) pushWrapped(body, "Title: ", "  ", page.title);
	if (page.summary.length > 0) pushWrapped(body, "Summary: ", "  ", page.summary);
	pushPreamble(body, snapshot, false);

	if (page.reasons.length > 0) {
		body.push(`Status reasons (${page.reasons.length}):`);
		for (const reason of page.reasons) pushWrapped(body, "  - ", "    ", reason);
	}
	if (page.lastFailure) {
		const runPart = page.lastFailure.runId ? ` run=${page.lastFailure.runId}` : "";
		pushWrapped(body, `Last plan failure (${page.lastFailure.phase}${runPart}): `, "  ", page.lastFailure.detail);
	}
	pushWrapped(
		body,
		`Sources (${page.sources.length}): `,
		"  ",
		page.sources.length > 0 ? page.sources.join(", ") : "none",
	);
	if (page.tests.length > 0) pushWrapped(body, `Tests (${page.tests.length}): `, "  ", page.tests.join(", "));
	if (page.dependencies.length > 0) {
		pushWrapped(body, `Tracked dependencies (${page.dependencies.length}): `, "  ", page.dependencies.join(", "));
	}
	if (page.changedDependencies.length > 0) {
		const count = `${page.changedDependencies.length}${page.changedDependenciesTruncated ? "+" : ""}`;
		body.push(`Changed dependencies (${count}):`);
		for (const dep of page.changedDependencies) pushWrapped(body, "  - ", "    ", formatDepChange(dep));
		if (page.changedDependenciesTruncated) {
			body.push("  - Notice: additional changed dependencies omitted at snapshot per-page cap.");
		}
	}
	if (page.unknownDependencies.length > 0) {
		pushWrapped(
			body,
			`Unknown dependencies (${page.unknownDependencies.length}): `,
			"  ",
			page.unknownDependencies.join(", "),
		);
	}
	if (page.bodyTruncated) body.push("Notice: Page body was truncated at the snapshot byte retention cap.");

	if (page.body.trim().length === 0) {
		body.push("Body: (empty)");
	} else {
		body.push("Body (inert markdown, | prefixed):");
		for (const rawLine of page.body.split(/\r\n?|\n|\u2028|\u2029/gu)) {
			for (const chunk of wrapPrefixedLine("| ", "| ", neutralize(rawLine, false), "|")) body.push(chunk);
		}
	}

	const makeCursor = (next: number): string => encodeCursor(snapshot, { kind: "page", pageId: page.id, offset: next });
	return paginate(header, body, offset, makeCursor);
}

function findCursorPage(snapshot: WikiSnapshot, match: PageMatch): WikiSnapshotPage | null {
	if (match.by === "id") return snapshot.pages.find((p) => p.id === match.value) ?? null;
	const hits = snapshot.pages.filter((p) => sha256Hex(p.id).slice(0, PAGE_ID_HASH_LEN) === match.value);
	return hits.length === 1 ? (hits[0] ?? null) : null;
}

function renderMessage(snapshot: WikiSnapshot, view: string, body: readonly string[], overflow: string): string[] {
	return boundedResponse([formatProvenance(snapshot, view), formatWarning(snapshot)], body, overflow);
}

/**
 * Format `/context wiki [id|--changed|cursor:v1:<base64url>]` into ACP-safe non-blank lines
 * (`<= 200` lines, `<= 1024` UTF-8 bytes each, terminal/bidi controls neutralized, inert `|`-framed
 * markdown body preserving blank lines, explicit historical warning and wiki published date on every
 * chunk, full paginated evidence, and snapshot-bound versioned base64url tokens that refuse drift).
 */
export function formatWikiRead(snapshot: WikiSnapshot, query?: string): string[] {
	const trimmed = (query ?? "").trim();
	if (trimmed.length === 0) return renderCatalogView(snapshot, "list", 0);
	if (trimmed === "--changed") return renderCatalogView(snapshot, "changed", 0);

	if (trimmed.startsWith("cursor:")) {
		const parsed = parseCursor(trimmed);
		if (!parsed.ok) {
			return renderMessage(
				snapshot,
				"cursor",
				[
					...wrapPrefixedLine("Error: ", "  ", neutralize(parsed.message, true)),
					"Restart with /context wiki, /context wiki --changed, or /context wiki <id>.",
				],
				"Error: Malformed wiki cursor.",
			);
		}
		const currentId = normalizeIdentity(snapshot.identity);
		if (parsed.snapshotIdentity !== currentId) {
			const boundShort = parsed.snapshotIdentity.slice(0, 16);
			const currentShort = currentId.slice(0, 16);
			const msg =
				`Error: Snapshot drift detected; token bound to ${boundShort} ` +
				`does not match current snapshot ${currentShort}.`;
			return renderMessage(
				snapshot,
				"cursor-drift",
				[boundHeaderLine(msg), "Restart with /context wiki, /context wiki --changed, or /context wiki <id>."],
				"Error: Snapshot drift detected.",
			);
		}
		if (parsed.kind !== "page") {
			return renderCatalogView(snapshot, parsed.kind, parsed.offset);
		}
		const page = findCursorPage(snapshot, parsed.match);
		if (!page) {
			const digest = shortDigest(snapshot.identity);
			const msg = `Error: Token page "${parsed.match.value}" is not present in snapshot ${digest}.`;
			return renderMessage(
				snapshot,
				"cursor",
				[boundHeaderLine(msg), "Restart with /context wiki or /context wiki <id>."],
				"Error: Token page is not present in snapshot.",
			);
		}
		return renderDetailView(snapshot, page, parsed.offset);
	}

	if (snapshot.publication === "absent") {
		const body: string[] = [];
		pushWrapped(body, "No wiki exists under .pancode/wiki (cannot resolve ", "  ", `"${trimmed}").`);
		return renderMessage(snapshot, "detail", body, "No wiki exists under .pancode/wiki.");
	}

	const resolved = resolveWikiPage(snapshot, trimmed);
	if (!resolved.ok) {
		if (resolved.kind === "ambiguous") {
			const body: string[] = [];
			pushWrapped(body, "Query: ", "  ", trimmed);
			body.push(`Matching pages (${resolved.matches.length}):`);
			for (const match of resolved.matches) pushCatalogEntry(body, snapshot, match, false);
			return boundedResponse(
				[
					formatProvenance(snapshot, "ambiguous"),
					formatWarning(snapshot),
					`Ambiguous query: ${resolved.matches.length} pages match; select by stable ID or snapshot-bound token.`,
				],
				body,
				"Notice: Additional ambiguous matches omitted; run /context wiki to browse the full paginated catalog.",
			);
		}
		const body: string[] = [];
		pushWrapped(body, "No wiki page matches ", "  ", `"${trimmed}".`);
		body.push(
			`Use /context wiki to list all ${snapshot.pages.length} pages, or /context wiki --changed for drifted pages.`,
		);
		return renderMessage(snapshot, "not-found", body, "Use /context wiki to list all pages.");
	}

	return renderDetailView(snapshot, resolved.page, 0);
}
