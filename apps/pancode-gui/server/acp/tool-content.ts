// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { boundedText } from "../../contracts/session-projection.js";
import type { TimelineItem } from "../../contracts/sessions.js";
import { ACP_ADMISSION_META_KEY, ACP_SHELL_META_KEY, ACP_TOOL_TIMING_META_KEY } from "../../contracts/wire.js";
import { record } from "./client.js";

/**
 * The text of an ACP tool-call content array, or undefined when the frame
 * carries none. Only `{type:"content", content:{type:"text"}}` entries are
 * read: a diff or a terminal entry is structure, not a progress snapshot, and
 * flattening one into a string would show a client something it cannot act on.
 */
function toolProgressText(content: unknown): string | undefined {
	if (!Array.isArray(content)) return undefined;
	const parts = content.flatMap((value) => {
		const entry = record(value);
		if (entry.type !== "content") return [];
		const inner = record(entry.content);
		return inner.type === "text" && typeof inner.text === "string" ? [inner.text] : [];
	});
	return parts.length === 0 ? undefined : parts.join("");
}

/** Image types a tool card draws; anything else (SVG included, which can carry script) is dropped. */
const TOOL_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
type ToolImage = NonNullable<TimelineItem["images"]>[number];
const toolImageType = (value: unknown): value is ToolImage["mimeType"] =>
	typeof value === "string" && TOOL_IMAGE_TYPES.has(value);
const TOOL_IMAGES_MAX = 4;
const TOOL_IMAGE_DATA_MAX = 1_048_576;
/**
 * All of one call's image data together stays inside half the timeline's 2 MiB retention bound, as one long
 * message does (session-projection.ts STREAM_LIMIT): four full-size images in one row would evict the rest
 * of the conversation from the snapshot.
 */
const TOOL_IMAGES_TOTAL_MAX = 1_048_576;
const TOOL_IMAGE_LINK_MAX = 4096;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** An image block, bare (`rawOutput.result.content`) or wrapped as ACP tool content (`{type:"content", content}`). */
function imageBlock(value: unknown): Record<string, unknown> | undefined {
	const entry = record(value);
	const inner = entry.type === "content" ? record(entry.content) : entry;
	return inner.type === "image" ? inner : undefined;
}

/** The drawable images of a content array: allow-listed types, base64 data, bounded in count and size. */
function toolImages(content: unknown): ToolImage[] {
	if (!Array.isArray(content)) return [];
	const images: ToolImage[] = [];
	let total = 0;
	for (const value of content) {
		if (images.length >= TOOL_IMAGES_MAX) break;
		const block = imageBlock(value);
		if (block === undefined || !toolImageType(block.mimeType)) continue;
		const data = block.data;
		if (typeof data !== "string" || data.length > TOOL_IMAGE_DATA_MAX || total + data.length > TOOL_IMAGES_TOTAL_MAX)
			continue;
		if (!BASE64.test(data)) continue;
		total += data.length;
		images.push({ mimeType: block.mimeType, data });
	}
	return images;
}

/** Screenshot file paths sent as `resource_link` entries beside the image blocks: local `file:` URIs only. */
function toolImageLinks(content: unknown): Array<{ path: string; name: string }> {
	if (!Array.isArray(content)) return [];
	const links: Array<{ path: string; name: string }> = [];
	for (const value of content) {
		if (links.length >= TOOL_IMAGES_MAX) break;
		const entry = record(value);
		const inner = entry.type === "content" ? record(entry.content) : entry;
		if (inner.type !== "resource_link" || typeof inner.uri !== "string") continue;
		if (!toolImageType(inner.mimeType)) continue;
		if (inner.uri.length > TOOL_IMAGE_LINK_MAX || !inner.uri.startsWith("file:")) continue;
		let path: string;
		try {
			path = fileURLToPath(inner.uri);
		} catch {
			continue;
		}
		const name = typeof inner.name === "string" && inner.name.length > 0 ? inner.name : basename(path);
		links.push({ path: boundedText(path, TOOL_IMAGE_LINK_MAX), name: boundedText(name, 1024) });
	}
	return links;
}

/**
 * A content array with every image's bytes replaced by `{type:"image", mimeType, omitted:true}`. The bytes
 * ride on `TimelineItem.images`; left in `rawOutput` they would push the record past `raw`'s 32 KiB cap and
 * turn the whole result into a truncated snippet.
 */
function withoutImageData(content: unknown): unknown {
	if (!Array.isArray(content)) return content;
	return content.map((value) => {
		const block = imageBlock(value);
		if (block === undefined) return value;
		const omitted = {
			type: "image",
			...(typeof block.mimeType === "string" ? { mimeType: boundedText(block.mimeType, 128) } : {}),
			omitted: true,
		};
		return record(value).type === "content" ? { ...record(value), content: omitted } : omitted;
	});
}

/** `rawOutput` with the image bytes in `result.content` omitted, as `withoutImageData` does for `content`. */
function rawOutputWithoutImageData(rawOutput: unknown): Record<string, unknown> {
	const output = record(rawOutput);
	const result = record(output.result);
	return Array.isArray(result.content)
		? { ...output, result: { ...result, content: withoutImageData(result.content) } }
		: output;
}

const RAW_RECORD_MAX_BYTES = 32_768;
const DIFF_DOC_TRUNCATION_NOTE = "Diff truncated to fit wire budget.";

function isDiffDocRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const doc = value as Record<string, unknown>;
	if (doc.version !== 1 || typeof doc.kind !== "string") return false;
	const summary = record(doc.summary);
	const body = record(doc.body);
	if (Object.keys(summary).length === 0) return false;
	return (
		body.kind === "code" ||
		body.kind === "prose" ||
		body.kind === "structured" ||
		body.kind === "table" ||
		body.kind === "fallback"
	);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripSpansFromCodeRows(rows: unknown[]): { rows: unknown[]; stripped: boolean } {
	let stripped = false;
	const next = rows.map((row) => {
		if (!isPlainObject(row) || row.spans === undefined) return row;
		stripped = true;
		const { spans: _omit, ...rest } = row;
		return rest;
	});
	return { rows: next, stripped };
}

function stripSpansFromTableRows(rows: unknown[]): { rows: unknown[]; stripped: boolean } {
	let stripped = false;
	const next = rows.map((row) => {
		if (!isPlainObject(row) || !Array.isArray(row.changes)) return row;
		let rowChanged = false;
		const nextChanges = row.changes.map((c) => {
			if (!isPlainObject(c) || (c.beforeSpans === undefined && c.afterSpans === undefined)) return c;
			stripped = true;
			rowChanged = true;
			const { beforeSpans: _b, afterSpans: _a, ...rest } = c;
			return rest;
		});
		return rowChanged ? { ...row, changes: nextChanges } : row;
	});
	return { rows: next, stripped };
}

function stripDiffDocSpans(doc: Record<string, unknown>): { doc: Record<string, unknown>; stripped: boolean } {
	const body = record(doc.body);
	switch (body.kind) {
		case "code":
		case "fallback": {
			if (!Array.isArray(body.rows)) return { doc, stripped: false };
			const res = stripSpansFromCodeRows(body.rows);
			return res.stripped
				? { doc: { ...doc, body: { ...body, rows: res.rows } }, stripped: true }
				: { doc, stripped: false };
		}
		case "table": {
			if (!Array.isArray(body.rows)) return { doc, stripped: false };
			const res = stripSpansFromTableRows(body.rows);
			return res.stripped
				? { doc: { ...doc, body: { ...body, rows: res.rows } }, stripped: true }
				: { doc, stripped: false };
		}
		case "structured": {
			if (!Array.isArray(body.entries)) return { doc, stripped: false };
			let stripped = false;
			const entries = body.entries.map((entry) => {
				if (!isPlainObject(entry) || (entry.beforeSpans === undefined && entry.afterSpans === undefined)) return entry;
				stripped = true;
				const { beforeSpans: _b, afterSpans: _a, ...rest } = entry;
				return rest;
			});
			return stripped ? { doc: { ...doc, body: { ...body, entries } }, stripped: true } : { doc, stripped: false };
		}
		case "prose": {
			if (!Array.isArray(body.blocks)) return { doc, stripped: false };
			let stripped = false;
			const blocks = body.blocks.map((block) => {
				if (!isPlainObject(block)) return block;
				let changed = false;
				let next: Record<string, unknown> = block;
				if (block.beforeSpans !== undefined || block.afterSpans !== undefined) {
					const { beforeSpans: _b, afterSpans: _a, ...rest } = block;
					next = rest;
					changed = true;
					stripped = true;
				}
				if (Array.isArray(next.codeRows)) {
					const cr = stripSpansFromCodeRows(next.codeRows);
					if (cr.stripped) {
						next = { ...next, codeRows: cr.rows };
						changed = true;
						stripped = true;
					}
				}
				if (Array.isArray(next.tableRows)) {
					const tr = stripSpansFromTableRows(next.tableRows);
					if (tr.stripped) {
						next = { ...next, tableRows: tr.rows };
						changed = true;
						stripped = true;
					}
				}
				return changed ? next : block;
			});
			return stripped ? { doc: { ...doc, body: { ...body, blocks } }, stripped: true } : { doc, stripped: false };
		}
		default:
			return { doc, stripped: false };
	}
}

function diffDocArrayKey(body: Record<string, unknown>): "rows" | "blocks" | "entries" | null {
	if (body.kind === "prose" && Array.isArray(body.blocks)) return "blocks";
	if (body.kind === "structured" && Array.isArray(body.entries)) return "entries";
	if ((body.kind === "code" || body.kind === "table" || body.kind === "fallback") && Array.isArray(body.rows)) {
		return "rows";
	}
	return null;
}

function diffDocBodyLength(doc: Record<string, unknown>): number {
	const body = record(doc.body);
	if (body.kind === "prose" && Array.isArray(body.blocks)) {
		if (body.blocks.length === 1 && isPlainObject(body.blocks[0])) {
			const only = body.blocks[0];
			if (Array.isArray(only.codeRows) && only.codeRows.length > 0) return only.codeRows.length;
			if (Array.isArray(only.tableRows) && only.tableRows.length > 0) return only.tableRows.length;
		}
		return body.blocks.length;
	}
	const key = diffDocArrayKey(body);
	return key === null ? 0 : (body[key] as unknown[]).length;
}

function trimDiffDocTail(
	doc: Record<string, unknown>,
	fraction: number,
): { doc: Record<string, unknown>; shed: boolean } {
	const body = record(doc.body);
	const markTruncated = (nextBody: Record<string, unknown>): { doc: Record<string, unknown>; shed: boolean } => ({
		shed: true,
		doc: {
			...doc,
			body: nextBody,
			truncated: true,
			truncationNote: typeof doc.truncationNote === "string" ? doc.truncationNote : DIFF_DOC_TRUNCATION_NOTE,
		},
	});
	const keepCount = (len: number): number => {
		const drop = Math.max(1, Math.ceil(len * fraction));
		return Math.max(0, len - drop);
	};

	if (body.kind === "prose" && Array.isArray(body.blocks) && body.blocks.length === 1 && isPlainObject(body.blocks[0])) {
		const only = body.blocks[0];
		if (Array.isArray(only.codeRows) && only.codeRows.length > 0) {
			const nextRows = only.codeRows.slice(0, keepCount(only.codeRows.length));
			return markTruncated({ ...body, blocks: [{ ...only, codeRows: nextRows }] });
		}
		if (Array.isArray(only.tableRows) && only.tableRows.length > 0) {
			const nextRows = only.tableRows.slice(0, keepCount(only.tableRows.length));
			return markTruncated({ ...body, blocks: [{ ...only, tableRows: nextRows }] });
		}
	}

	const key = diffDocArrayKey(body);
	if (key === null) return { doc, shed: false };
	const items = body[key] as unknown[];
	if (items.length === 0) return { doc, shed: false };
	const nextItems = items.slice(0, keepCount(items.length));
	return markTruncated({ ...body, [key]: nextItems });
}

/**
 * If an oversize `rawOutput` carries native `diffDoc` payload(s) at `result.details.diffDoc` or
 * `result.details.chainResults[i].result.details.diffDoc`, shed body rows/blocks/entries from the
 * tail so the valid `DiffDocument` shape and `summary` survive inside the 32 KiB bound.
 */
function fitRawWithDiffDocs(value: Record<string, unknown>): Record<string, unknown> | null {
	const rawResult = value.result;
	if (typeof rawResult !== "object" || rawResult === null || Array.isArray(rawResult)) return null;
	const rawDetails = (rawResult as Record<string, unknown>).details;
	if (typeof rawDetails !== "object" || rawDetails === null || Array.isArray(rawDetails)) return null;

	const detailsCopy: Record<string, unknown> = { ...(rawDetails as Record<string, unknown>) };
	const slots: Array<{ container: Record<string, unknown>; doc: Record<string, unknown> }> = [];
	if (isDiffDocRecord(detailsCopy.diffDoc)) {
		slots.push({ container: detailsCopy, doc: detailsCopy.diffDoc });
	}
	if (Array.isArray(detailsCopy.chainResults)) {
		detailsCopy.chainResults = detailsCopy.chainResults.map((entry) => {
			if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return entry;
			const step = { ...(entry as Record<string, unknown>) };
			if (typeof step.result !== "object" || step.result === null || Array.isArray(step.result)) return step;
			const stepResult = { ...(step.result as Record<string, unknown>) };
			if (typeof stepResult.details !== "object" || stepResult.details === null || Array.isArray(stepResult.details)) {
				return step;
			}
			const stepDetails = { ...(stepResult.details as Record<string, unknown>) };
			if (isDiffDocRecord(stepDetails.diffDoc)) {
				slots.push({ container: stepDetails, doc: stepDetails.diffDoc });
			}
			stepResult.details = stepDetails;
			step.result = stepResult;
			return step;
		});
	}
	if (slots.length === 0) return null;

	const root: Record<string, unknown> = {
		...value,
		result: { ...(rawResult as Record<string, unknown>), details: detailsCopy },
	};
	let bytes = Buffer.byteLength(JSON.stringify(root));
	if (bytes > RAW_RECORD_MAX_BYTES) {
		let strippedAny = false;
		for (const slot of slots) {
			const res = stripDiffDocSpans(slot.doc);
			if (res.stripped) {
				slot.doc = res.doc;
				slot.container.diffDoc = res.doc;
				strippedAny = true;
			}
		}
		if (strippedAny) bytes = Buffer.byteLength(JSON.stringify(root));
	}
	while (bytes > RAW_RECORD_MAX_BYTES) {
		let best: { container: Record<string, unknown>; doc: Record<string, unknown> } | null = null;
		let bestLen = 0;
		for (const slot of slots) {
			const len = diffDocBodyLength(slot.doc);
			if (len > bestLen) {
				bestLen = len;
				best = slot;
			}
		}
		if (best === null || bestLen === 0) return null;
		const res = trimDiffDocTail(best.doc, bytes > RAW_RECORD_MAX_BYTES * 1.5 ? 0.5 : 0.25);
		if (!res.shed) return null;
		best.doc = res.doc;
		best.container.diffDoc = res.doc;
		bytes = Buffer.byteLength(JSON.stringify(root));
	}
	return root;
}

/** A tool record kept whole up to 32 KiB; past that only a bounded snippet of its JSON stays. */
function raw(value: unknown) {
	const text = JSON.stringify(value);
	if (Buffer.byteLength(text) <= RAW_RECORD_MAX_BYTES) return record(value);
	const rec = record(value);
	const fitted = fitRawWithDiffDocs(rec);
	if (fitted !== null) return fitted;
	return { truncated: true, snippet: boundedText(text, 32000) };
}

/** The turn's newest row for a tool call. The timeline is bounded, so a scan from its end costs less than an index. */
export function findToolCall(
	timeline: readonly TimelineItem[],
	turnId: string,
	toolCallId: unknown,
): TimelineItem | undefined {
	for (let i = timeline.length - 1; i >= 0; i--) {
		const row = timeline[i];
		if (row?.turnId === turnId && row.toolCallId === toolCallId) return row;
	}
	return undefined;
}

/** One `tool_call` or `tool_call_update` frame projected onto the row it updates (`previous`, when the turn has one). */
export function projectToolCall(
	update: Record<string, unknown>,
	toolCallId: string,
	meta: Record<string, unknown>,
	previous: TimelineItem | undefined,
	turnId: string,
	origin: TimelineItem["origin"],
	provenance: TimelineItem["provenance"],
): TimelineItem {
	const item: TimelineItem = {
		...previous,
		id: `${turnId}:tool:${toolCallId}`,
		turnId,
		sequence: previous?.sequence ?? 0,
		kind: "tool",
		text: boundedText(typeof update.title === "string" ? update.title : (previous?.text ?? "Tool")),
		status: typeof update.status === "string" ? update.status : (previous?.status ?? "pending"),
		origin,
		title: boundedText(typeof update.title === "string" ? update.title : (previous?.title ?? "Tool"), 4096),
		toolCallId,
		...(typeof update.name === "string" ? { toolName: boundedText(update.name, 128) } : {}),
		...(typeof update.kind === "string" ? { toolKind: update.kind } : {}),
		...(provenance ? { provenance } : {}),
	};
	if (Array.isArray(update.locations))
		item.locations = update.locations
			.flatMap((value) => {
				const location = record(value);
				return typeof location.path === "string"
					? [
							{
								path: boundedText(location.path, 4096),
								...(typeof location.line === "number" && Number.isInteger(location.line) ? { line: location.line } : {}),
							},
						]
					: [];
			})
			.slice(0, 64);
	if (update.rawInput) item.rawInput = raw(update.rawInput);
	// A tool-progress frame is non-terminal and its content is the whole
	// output so far, so it REPLACES the partial text rather than appending.
	// The terminal frame drops it: from then on `rawOutput` is the answer,
	// and leaving a stale snapshot beside it would show two versions of the
	// same output in the same row.
	const settled = item.status === "completed" || item.status === "failed";
	const timing = record(meta[ACP_TOOL_TIMING_META_KEY]).durationMs;
	if (settled && typeof timing === "number" && Number.isSafeInteger(timing) && timing >= 0) item.durationMs = timing;
	// The engine puts the judge's hold on the update's own `_meta`; the frame's `_meta` is read too, so either works.
	const admission = record(record(update._meta)[ACP_ADMISSION_META_KEY] ?? meta[ACP_ADMISSION_META_KEY]);
	if (settled || admission.state === "admitted") delete item.admission;
	else if (admission.state === "judging" && typeof admission.display === "string")
		item.admission = boundedText(admission.display, 128);
	const partial = settled ? undefined : toolProgressText(update.content);
	if (partial !== undefined) item.partialOutput = boundedText(partial, 16384);
	else if (settled) delete item.partialOutput;
	// A settled call's images come from its content, or from the result's own blocks when the content has none.
	if (settled) {
		const fromContent = toolImages(update.content);
		const images = fromContent.length > 0 ? fromContent : toolImages(record(record(update.rawOutput).result).content);
		if (images.length > 0) item.images = images;
		else delete item.images;
		const links = toolImageLinks(update.content);
		if (links.length > 0) item.imageLinks = links;
		else delete item.imageLinks;
	}
	const content = withoutImageData(update.content);
	// A shell line's terminal frame has its facts in `rawOutput` and its output only in `content`.
	if (update.rawOutput && settled && content && meta[ACP_SHELL_META_KEY] !== undefined)
		item.rawOutput = raw({ ...rawOutputWithoutImageData(update.rawOutput), content });
	else if (update.rawOutput) item.rawOutput = raw(rawOutputWithoutImageData(update.rawOutput));
	else if (settled && content) item.rawOutput = raw({ content });
	return item;
}
