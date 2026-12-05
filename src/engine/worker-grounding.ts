// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import path from "node:path";
import { CHAIN_OUTPUT_TRUNCATED_MARKER, type GatewayChainReceipt } from "../core/tool-surface.js";
import type { ObservedReadRanges } from "../domains/agents/result-contract-types.js";

export interface ReadCitationRequest {
	path: string | null;
	offset: number | null;
	tail: boolean;
}

/** What a read call asked for, as a citation span is later built from it. */
export function readCitationRequest(args: Record<string, unknown> | undefined): ReadCitationRequest | null {
	const readPath = typeof args?.path === "string" ? args.path.trim() : "";
	const hasPaths =
		Array.isArray(args?.paths) && args.paths.some((entry) => typeof entry === "string" && entry.trim().length > 0);
	if (readPath.length === 0 && !hasPaths) return null;
	const offset =
		typeof args?.offset === "number" && Number.isFinite(args.offset) && args.offset > 0 ? Math.floor(args.offset) : null;
	return { path: readPath.length > 0 ? readPath : null, offset, tail: args?.tail !== undefined };
}

/**
 * The text of a chain step the model actually saw, when the chain cut it to
 * the step's share of the aggregate; null when the step reached the model
 * whole. A cut step grounds only what survived the cut.
 */
export function chainStepVisibleText(child: GatewayChainReceipt): string | null {
	if (child.truncated !== true) return null;
	const content = child.result.content;
	const first = Array.isArray(content) ? (content[0] as { text?: unknown } | undefined) : undefined;
	const text = typeof first?.text === "string" ? first.text : "";
	return text.endsWith(CHAIN_OUTPUT_TRUNCATED_MARKER) ? text.slice(0, -CHAIN_OUTPUT_TRUNCATED_MARKER.length) : text;
}

/**
 * Keys `<rendered path>\0<line>` for every grep line the visible text shows in
 * full. Grep renders a match as `path:line: text` and context as
 * `path-line- text`; the last line of a cut text may be partial and is dropped.
 */
function visibleGrepLineKeys(text: string): Set<string> {
	const keys = new Set<string>();
	const lines = text.split("\n");
	lines.pop();
	for (const line of lines) {
		for (const match of line.matchAll(/([:-])(\d+)\1 /gu)) {
			keys.add(`${line.slice(0, match.index)}\0${match[2]}`);
		}
	}
	return keys;
}

/** Whether a rendered grep path (relative to the search root, or a basename) names this absolute file. */
function grepLineVisible(keys: ReadonlySet<string>, file: string, line: number): boolean {
	const parts = file.split(path.sep).filter((part) => part.length > 0);
	for (let start = parts.length - 1; start >= 0; start -= 1) {
		if (keys.has(`${parts.slice(start).join("/")}\0${line}`)) return true;
	}
	return keys.has(`${file}\0${line}`);
}

export const groundingRanges = (
	observedReadRanges: Map<string, Array<readonly [number, number]>>,
	observedGrepLines: Map<string, Set<number>>,
): ObservedReadRanges => {
	if (observedGrepLines.size === 0) return observedReadRanges;
	const merged = new Map<string, Array<readonly [number, number]>>(observedReadRanges);
	for (const [key, lines] of observedGrepLines) {
		merged.set(key, [...(merged.get(key) ?? []), ...[...lines].map((line) => [line, line] as const)]);
	}
	return merged;
};

interface FanOutReadDetail {
	path?: unknown;
	status?: unknown;
	textRange?: unknown;
	visibleLines?: unknown;
	details?: { observation?: Record<string, unknown> };
}

function recordSpan(
	cwd: string,
	ranges: Map<string, Array<readonly [number, number]>>,
	readPath: string,
	request: Pick<ReadCitationRequest, "offset" | "tail">,
	observation: Record<string, unknown> | undefined,
	visibleLines: number | null,
): void {
	if (!observation || (observation.unit !== undefined && observation.unit !== "lines")) return;
	const returned = observation.shownCount;
	const total = observation.totalCount;
	if (typeof returned !== "number" || !Number.isFinite(returned) || returned <= 0) return;
	const shown = visibleLines === null ? returned : Math.min(returned, visibleLines);
	if (shown <= 0) return;
	// A tail read lands at the end of the file, so it can only be placed once the total line count is known.
	if (request.tail && (typeof total !== "number" || !Number.isFinite(total))) return;
	const start = request.tail ? Math.max(1, Math.floor(total as number) - returned + 1) : (request.offset ?? 1);
	const key = path.resolve(cwd, readPath);
	const spans = ranges.get(key) ?? [];
	spans.push([start, start + shown - 1] as const);
	ranges.set(key, spans);
}

/** Fold one successful read (single or fan-out) into the observed line spans. */
export const recordObservedRead = (
	contractCwd: string,
	observedReadRanges: Map<string, Array<readonly [number, number]>>,
	request: ReadCitationRequest,
	result: unknown,
	visibleText: string | null = null,
): void => {
	const details = (result as { details?: { observation?: Record<string, unknown>; reads?: unknown } } | null)?.details;
	if (Array.isArray(details?.reads)) {
		for (const entry of details.reads as ReadonlyArray<FanOutReadDetail>) {
			const entryPath = entry?.status === "ok" && typeof entry.path === "string" ? entry.path.trim() : "";
			if (entryPath.length === 0) continue;
			let visibleLines =
				typeof entry.visibleLines === "number" && Number.isFinite(entry.visibleLines) ? entry.visibleLines : null;
			if (visibleText !== null) {
				const range = Array.isArray(entry.textRange) ? entry.textRange : null;
				const [start, end] = [Number(range?.[0] ?? -1), Number(range?.[1] ?? -1)];
				if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || visibleText.length <= start)
					continue;
				if (visibleText.length < end) {
					const chainLines = visibleText.slice(start).split("\n").length - 1;
					visibleLines = visibleLines === null ? chainLines : Math.min(visibleLines, chainLines);
				}
			}
			recordSpan(contractCwd, observedReadRanges, entryPath, request, entry.details?.observation, visibleLines);
		}
		return;
	}
	if (request.path === null) return;
	const visibleLines = visibleText === null ? null : visibleText.split("\n").length - 1;
	recordSpan(contractCwd, observedReadRanges, request.path, request, details?.observation, visibleLines);
};

/**
 * Fold the lines a grep result showed into the grounding set. `visibleText`
 * is the part of a chain-cut step the model saw; only lines shown there in
 * full count.
 */
export const recordObservedGrep = (
	observedGrepLines: Map<string, Set<number>>,
	details: unknown,
	visibleText: string | null = null,
): void => {
	const shown = (details as { observedLines?: unknown } | null)?.observedLines;
	if (shown === null || typeof shown !== "object" || Array.isArray(shown)) return;
	const visible = visibleText === null ? null : visibleGrepLineKeys(visibleText);
	for (const [file, lines] of Object.entries(shown as Record<string, unknown>)) {
		if (!Array.isArray(lines) || !path.isAbsolute(file)) continue;
		const bucket = observedGrepLines.get(file) ?? new Set<number>();
		for (const line of lines) {
			if (!Number.isInteger(line) || line <= 0) continue;
			if (visible !== null && !grepLineVisible(visible, file, line)) continue;
			bucket.add(line);
		}
		if (bucket.size > 0) observedGrepLines.set(file, bucket);
	}
};

/** Spans quoted back to the model, as `path:start-end`. */
export const observedReadAnchors = (
	contractCwd: string,
	observedReadRanges: Map<string, Array<readonly [number, number]>>,
): string[] =>
	[...observedReadRanges.entries()].flatMap(([key, spans]) =>
		spans.map(([start, end]) => `${path.relative(contractCwd, key) || key}:${start}-${end}`),
	);
