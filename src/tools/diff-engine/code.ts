// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded code / line-based diff analyzer with:
 * - 3-line context around changes
 * - O(N) moved/renamed block detection (exact normalized hash + 3-line rolling shingle)
 * - Bounded multi-line paired del/add word-level inline spans
 * - Line-preserving pre-span redaction and 500-char line capping
 * - Single-line fast-path for minified >64 KiB lines
 */

import * as Diff from "diff";
import type { DiffCodeRow, DiffDocument, DiffSummary } from "../../core/views/diff-model.js";
import { capDiffLine, DIFF_TRUNCATION_MARKER } from "../../core/views/diff-rows.js";
import {
	computeWordSpans,
	createSpanBudget,
	exceedsSingleLineFastPath,
	redactLinePreserving,
	redactMultilinePemBlocks,
	type SpanBudget,
} from "./budget.js";

const CODE_CONTEXT_LINES = 3;
const MAX_MOVE_RUNS = 200;
const MIN_MOVE_NON_BLANK_LINES = 3;
const MAX_SHINGLE_POSTINGS = 10;
const MAX_PAIRED_LINES_PER_HUNK = 20;
const MAX_INLINE_SPAN_LINE_CHARS = 500;
const MAX_EMITTED_CODE_ROWS = 400;
const MAX_LINE_DIFF_EDIT_LENGTH = 2_000;
const SINGLE_LINE_FAST_PATH_NOTE = "Single-line file exceeds 64 KiB; showing capped preview";
const EDIT_BUDGET_EXCEEDED_NOTE = "Large diff exceeded exact line-diff edit budget; showing bounded preview";

interface DiffRun {
	readonly partIndex: number;
	readonly startLine: number;
	readonly lines: readonly string[];
	readonly nonBlankNormalized: readonly string[];
	readonly signature: string;
}

interface MoveMatch {
	readonly moveId: number;
	readonly delPartIndex: number;
	readonly addPartIndex: number;
	readonly delStartLine: number;
	readonly addStartLine: number;
}

function splitLinesForDiffPart(value: string): string[] {
	const raw = value.split("\n");
	if (raw[raw.length - 1] === "") raw.pop();
	return raw;
}

function buildShingles(lines: readonly string[]): Set<string> {
	const out = new Set<string>();
	for (let i = 0; i + 2 < lines.length; i += 1) {
		out.add(`${lines[i]}\0${lines[i + 1]}\0${lines[i + 2]}`);
	}
	return out;
}

function detectMovedRuns(
	delRuns: readonly DiffRun[],
	addRuns: readonly DiffRun[],
): { byDelPart: Map<number, MoveMatch>; byAddPart: Map<number, MoveMatch>; count: number } {
	const byDelPart = new Map<number, MoveMatch>();
	const byAddPart = new Map<number, MoveMatch>();
	const matchedDel = new Set<number>();
	const matchedAdd = new Set<number>();
	let nextMoveId = 1;

	// Pass 1: exact normalized block hash match, O(N).
	const delBySignature = new Map<string, number[]>();
	for (let i = 0; i < delRuns.length; i += 1) {
		const run = delRuns[i];
		if (run === undefined) continue;
		const bucket = delBySignature.get(run.signature);
		if (bucket === undefined) delBySignature.set(run.signature, [i]);
		else bucket.push(i);
	}

	for (let ai = 0; ai < addRuns.length; ai += 1) {
		const addRun = addRuns[ai];
		if (addRun === undefined) continue;
		const bucket = delBySignature.get(addRun.signature);
		const di = bucket?.shift();
		if (di === undefined) continue;
		const delRun = delRuns[di];
		if (delRun === undefined) continue;
		const match: MoveMatch = {
			moveId: nextMoveId,
			delPartIndex: delRun.partIndex,
			addPartIndex: addRun.partIndex,
			delStartLine: delRun.startLine,
			addStartLine: addRun.startLine,
		};
		nextMoveId += 1;
		matchedDel.add(di);
		matchedAdd.add(ai);
		byDelPart.set(delRun.partIndex, match);
		byAddPart.set(addRun.partIndex, match);
	}

	// Pass 2: 3-line rolling shingle match for lightly edited moved blocks, O(N).
	const shingleIndex = new Map<string, number[]>();
	const delShingleCounts = new Map<number, number>();
	for (let di = 0; di < delRuns.length; di += 1) {
		if (matchedDel.has(di)) continue;
		const delRun = delRuns[di];
		if (delRun === undefined || delRun.nonBlankNormalized.length < MIN_MOVE_NON_BLANK_LINES) continue;
		const shingles = buildShingles(delRun.nonBlankNormalized);
		delShingleCounts.set(di, shingles.size);
		for (const shingle of shingles) {
			const postings = shingleIndex.get(shingle);
			if (postings === undefined) {
				shingleIndex.set(shingle, [di]);
			} else if (postings.length < MAX_SHINGLE_POSTINGS) {
				postings.push(di);
			}
		}
	}

	for (let ai = 0; ai < addRuns.length; ai += 1) {
		if (matchedAdd.has(ai)) continue;
		const addRun = addRuns[ai];
		if (addRun === undefined || addRun.nonBlankNormalized.length < MIN_MOVE_NON_BLANK_LINES) continue;
		const addShingles = buildShingles(addRun.nonBlankNormalized);
		if (addShingles.size === 0) continue;

		const hits = new Map<number, number>();
		for (const shingle of addShingles) {
			const postings = shingleIndex.get(shingle);
			if (postings === undefined || postings.length >= MAX_SHINGLE_POSTINGS) continue;
			for (const di of postings) {
				if (matchedDel.has(di)) continue;
				hits.set(di, (hits.get(di) ?? 0) + 1);
			}
		}

		let bestDi = -1;
		let bestScore = 0;
		for (const [di, overlap] of hits) {
			const delRun = delRuns[di];
			const delCount = delShingleCounts.get(di) ?? 0;
			if (delRun === undefined || delCount === 0) continue;
			const maxLines = Math.max(delRun.nonBlankNormalized.length, addRun.nonBlankNormalized.length);
			const minLines = Math.min(delRun.nonBlankNormalized.length, addRun.nonBlankNormalized.length);
			if (maxLines > minLines * 2) continue;
			const union = addShingles.size + delCount - overlap;
			const score = union > 0 ? overlap / union : 0;
			if (score >= 0.5 && score > bestScore) {
				bestScore = score;
				bestDi = di;
			}
		}

		if (bestDi !== -1) {
			const delRun = delRuns[bestDi];
			if (delRun === undefined) continue;
			const match: MoveMatch = {
				moveId: nextMoveId,
				delPartIndex: delRun.partIndex,
				addPartIndex: addRun.partIndex,
				delStartLine: delRun.startLine,
				addStartLine: addRun.startLine,
			};
			nextMoveId += 1;
			matchedDel.add(bestDi);
			matchedAdd.add(ai);
			byDelPart.set(delRun.partIndex, match);
			byAddPart.set(addRun.partIndex, match);
		}
	}

	return { byDelPart, byAddPart, count: nextMoveId - 1 };
}

function prepareSafeLine(raw: string): { text: string; safeForSpans: boolean; lineCapped: boolean } {
	const redacted = redactLinePreserving(raw);
	const capped = capDiffLine(redacted.text);
	const wasCapped = capped !== redacted.text;
	return {
		text: capped,
		safeForSpans: !redacted.mutated && !wasCapped && capped.length <= MAX_INLINE_SPAN_LINE_CHARS,
		lineCapped: wasCapped,
	};
}

function boundedPrefixSuffixDiff(
	before: string,
	after: string,
	truncationNote: string,
): { rows: DiffCodeRow[]; summary: DiffSummary; truncated: boolean; truncationNote: string } {
	const oldLines = before.split("\n");
	const newLines = after.split("\n");
	let prefix = 0;
	const minLen = Math.min(oldLines.length, newLines.length);
	while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix += 1;
	let suffix = 0;
	while (suffix < minLen - prefix && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]) {
		suffix += 1;
	}

	const delStart = prefix;
	const delEnd = oldLines.length - suffix;
	const addStart = prefix;
	const addEnd = newLines.length - suffix;
	const removedLines = delEnd - delStart;
	const addedLines = addEnd - addStart;
	const firstChangedLine = removedLines > 0 || addedLines > 0 ? prefix + 1 : undefined;

	const rows: DiffCodeRow[] = [];
	const ctxStart = Math.max(0, prefix - CODE_CONTEXT_LINES);
	if (ctxStart > 0) rows.push({ kind: "elision", text: "..." });
	for (let i = ctxStart; i < prefix; i += 1) {
		const line = prepareSafeLine(oldLines[i] ?? "");
		rows.push({
			kind: "context",
			oldLine: i + 1,
			newLine: i + 1,
			text: line.text,
			...(line.lineCapped ? { lineCapped: true } : {}),
		});
	}

	for (let i = delStart; i < delEnd; i += 1) {
		if (rows.length >= MAX_EMITTED_CODE_ROWS) {
			break;
		}
		const line = prepareSafeLine(oldLines[i] ?? "");
		rows.push({
			kind: "del",
			oldLine: i + 1,
			text: line.text,
			...(line.lineCapped ? { lineCapped: true } : {}),
		});
	}
	for (let i = addStart; i < addEnd; i += 1) {
		if (rows.length >= MAX_EMITTED_CODE_ROWS) {
			break;
		}
		const line = prepareSafeLine(newLines[i] ?? "");
		rows.push({
			kind: "add",
			newLine: i + 1,
			text: line.text,
			...(line.lineCapped ? { lineCapped: true } : {}),
		});
	}

	const tailEnd = Math.min(oldLines.length, delEnd + CODE_CONTEXT_LINES);
	for (let i = 0; i < tailEnd - delEnd && rows.length < MAX_EMITTED_CODE_ROWS; i += 1) {
		const line = prepareSafeLine(oldLines[delEnd + i] ?? "");
		rows.push({
			kind: "context",
			oldLine: delEnd + i + 1,
			newLine: addEnd + i + 1,
			text: line.text,
			...(line.lineCapped ? { lineCapped: true } : {}),
		});
	}
	if (tailEnd < oldLines.length && rows.length < MAX_EMITTED_CODE_ROWS) {
		rows.push({ kind: "elision", text: "..." });
	}

	return {
		rows,
		summary: {
			addedLines,
			removedLines,
			...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
		},
		truncated: true,
		truncationNote,
	};
}

/**
 * Compute bounded `DiffCodeRow[]` and `DiffSummary` for two LF-normalized strings.
 * Shared by `diffCode` and `prose.ts` (for fenced code blocks).
 */
export function diffCodeLines(
	before: string,
	after: string,
	spanBudget: SpanBudget = createSpanBudget(),
): { rows: DiffCodeRow[]; summary: DiffSummary; truncated: boolean; truncationNote?: string } {
	const safeBefore = redactMultilinePemBlocks(before);
	const safeAfter = redactMultilinePemBlocks(after);
	if (exceedsSingleLineFastPath(safeBefore) || exceedsSingleLineFastPath(safeAfter)) {
		return boundedPrefixSuffixDiff(safeBefore, safeAfter, SINGLE_LINE_FAST_PATH_NOTE);
	}

	const parts = Diff.diffLines(safeBefore, safeAfter, { maxEditLength: MAX_LINE_DIFF_EDIT_LENGTH });
	if (parts === undefined) {
		return boundedPrefixSuffixDiff(safeBefore, safeAfter, EDIT_BUDGET_EXCEEDED_NOTE);
	}
	const splitParts: string[][] = parts.map((p) => splitLinesForDiffPart(p.value));

	// First pass: gather bounded del/add runs for O(N) moved-block detection and exact line starts.
	const delRuns: DiffRun[] = [];
	const addRuns: DiffRun[] = [];
	const partOldStart: number[] = [];
	const partNewStart: number[] = [];
	let scanOld = 1;
	let scanNew = 1;

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		const lines = splitParts[i] ?? [];
		partOldStart.push(scanOld);
		partNewStart.push(scanNew);
		if (part?.removed) {
			if (delRuns.length < MAX_MOVE_RUNS) {
				const nonBlank = lines.map((l) => l.trim()).filter((l) => l.length > 0);
				if (nonBlank.length >= MIN_MOVE_NON_BLANK_LINES) {
					delRuns.push({
						partIndex: i,
						startLine: scanOld,
						lines,
						nonBlankNormalized: nonBlank,
						signature: nonBlank.join("\n"),
					});
				}
			}
			scanOld += lines.length;
		} else if (part?.added) {
			if (addRuns.length < MAX_MOVE_RUNS) {
				const nonBlank = lines.map((l) => l.trim()).filter((l) => l.length > 0);
				if (nonBlank.length >= MIN_MOVE_NON_BLANK_LINES) {
					addRuns.push({
						partIndex: i,
						startLine: scanNew,
						lines,
						nonBlankNormalized: nonBlank,
						signature: nonBlank.join("\n"),
					});
				}
			}
			scanNew += lines.length;
		} else {
			scanOld += lines.length;
			scanNew += lines.length;
		}
	}

	const moves = detectMovedRuns(delRuns, addRuns);

	// Second pass: emit bounded rows while accumulating exact addedLines / removedLines.
	const rows: DiffCodeRow[] = [];
	let addedLines = 0;
	let removedLines = 0;
	let firstChangedLine: number | undefined;
	let truncated = false;
	let lastWasChange = false;

	const pushRow = (row: DiffCodeRow): boolean => {
		if (rows.length >= MAX_EMITTED_CODE_ROWS) {
			truncated = true;
			return false;
		}
		rows.push(row);
		return true;
	};

	for (let i = 0; i < parts.length; i += 1) {
		const part = parts[i];
		const lines = splitParts[i] ?? [];
		if (part === undefined) continue;

		if (part.removed || part.added) {
			const nextPart = parts[i + 1];
			// Handle paired del + add hunk with word-level inline spans.
			if (part.removed && nextPart?.added) {
				const delLines = lines;
				const addLines = splitParts[i + 1] ?? [];
				const delStart = partOldStart[i] ?? 1;
				const addStart = partNewStart[i + 1] ?? 1;
				removedLines += delLines.length;
				addedLines += addLines.length;
				firstChangedLine ??= addStart;

				const delMove = moves.byDelPart.get(i);
				const addMove = moves.byAddPart.get(i + 1);
				const pairCount =
					delMove === undefined && addMove === undefined
						? Math.min(delLines.length, addLines.length, MAX_PAIRED_LINES_PER_HUNK)
						: 0;

				const preparedDel = delLines.map(prepareSafeLine);
				const preparedAdd = addLines.map(prepareSafeLine);
				const delSpans: Array<readonly number[] | undefined> = new Array(delLines.length);
				const addSpans: Array<readonly number[] | undefined> = new Array(addLines.length);

				for (let p = 0; p < pairCount; p += 1) {
					const d = preparedDel[p];
					const a = preparedAdd[p];
					if (d !== undefined && a !== undefined && d.safeForSpans && a.safeForSpans) {
						const computed = computeWordSpans(d.text, a.text, spanBudget, MAX_INLINE_SPAN_LINE_CHARS);
						delSpans[p] = computed.beforeSpans;
						addSpans[p] = computed.afterSpans;
					}
				}

				for (let k = 0; k < preparedDel.length; k += 1) {
					const item = preparedDel[k];
					if (item === undefined) continue;
					const spans = delSpans[k];
					const ok = pushRow({
						kind: delMove !== undefined ? "moved-out" : "del",
						oldLine: delStart + k,
						text: item.text,
						...(spans !== undefined && spans.length > 0 ? { spans } : {}),
						...(delMove !== undefined ? { moveId: delMove.moveId } : {}),
						...(delMove !== undefined && k === 0 ? { note: `moved to line ${delMove.addStartLine}` } : {}),
						...(item.lineCapped ? { lineCapped: true } : {}),
					});
					if (!ok) break;
				}
				for (let k = 0; k < preparedAdd.length; k += 1) {
					const item = preparedAdd[k];
					if (item === undefined) continue;
					const spans = addSpans[k];
					const ok = pushRow({
						kind: addMove !== undefined ? "moved-in" : "add",
						newLine: addStart + k,
						text: item.text,
						...(spans !== undefined && spans.length > 0 ? { spans } : {}),
						...(addMove !== undefined ? { moveId: addMove.moveId } : {}),
						...(addMove !== undefined && k === 0 ? { note: `moved from line ${addMove.delStartLine}` } : {}),
						...(item.lineCapped ? { lineCapped: true } : {}),
					});
					if (!ok) break;
				}

				i += 1;
				lastWasChange = true;
				continue;
			}

			if (part.removed) {
				const delStart = partOldStart[i] ?? 1;
				const delMove = moves.byDelPart.get(i);
				removedLines += lines.length;
				firstChangedLine ??= delStart;
				for (let k = 0; k < lines.length; k += 1) {
					const item = prepareSafeLine(lines[k] ?? "");
					const ok = pushRow({
						kind: delMove !== undefined ? "moved-out" : "del",
						oldLine: delStart + k,
						text: item.text,
						...(delMove !== undefined ? { moveId: delMove.moveId } : {}),
						...(delMove !== undefined && k === 0 ? { note: `moved to line ${delMove.addStartLine}` } : {}),
						...(item.lineCapped ? { lineCapped: true } : {}),
					});
					if (!ok) break;
				}
			} else {
				const addStart = partNewStart[i] ?? 1;
				const addMove = moves.byAddPart.get(i);
				addedLines += lines.length;
				firstChangedLine ??= addStart;
				for (let k = 0; k < lines.length; k += 1) {
					const item = prepareSafeLine(lines[k] ?? "");
					const ok = pushRow({
						kind: addMove !== undefined ? "moved-in" : "add",
						newLine: addStart + k,
						text: item.text,
						...(addMove !== undefined ? { moveId: addMove.moveId } : {}),
						...(addMove !== undefined && k === 0 ? { note: `moved from line ${addMove.delStartLine}` } : {}),
						...(item.lineCapped ? { lineCapped: true } : {}),
					});
					if (!ok) break;
				}
			}
			lastWasChange = true;
			continue;
		}

		// Unchanged context lines with 3-line window around changes.
		const nextPart = parts[i + 1];
		const nextIsChange = Boolean(nextPart?.added || nextPart?.removed);
		const oldStart = partOldStart[i] ?? 1;
		const newStart = partNewStart[i] ?? 1;

		if (lastWasChange || nextIsChange) {
			const leading = lastWasChange ? Math.min(lines.length, CODE_CONTEXT_LINES) : 0;
			const trailing = nextIsChange ? Math.min(lines.length - leading, CODE_CONTEXT_LINES) : 0;
			const skipped = lines.length - leading - trailing;

			for (let k = 0; k < leading; k += 1) {
				const item = prepareSafeLine(lines[k] ?? "");
				if (
					!pushRow({
						kind: "context",
						oldLine: oldStart + k,
						newLine: newStart + k,
						text: item.text,
						...(item.lineCapped ? { lineCapped: true } : {}),
					})
				) {
					break;
				}
			}
			if (skipped > 0) {
				pushRow({ kind: "elision", text: "...", note: `${skipped} unchanged lines` });
			}
			const tailOffset = lines.length - trailing;
			for (let k = 0; k < trailing; k += 1) {
				const idx = tailOffset + k;
				const item = prepareSafeLine(lines[idx] ?? "");
				if (
					!pushRow({
						kind: "context",
						oldLine: oldStart + idx,
						newLine: newStart + idx,
						text: item.text,
						...(item.lineCapped ? { lineCapped: true } : {}),
					})
				) {
					break;
				}
			}
		}
		lastWasChange = false;
	}

	return {
		rows,
		summary: {
			addedLines,
			removedLines,
			...(firstChangedLine !== undefined ? { firstChangedLine } : {}),
			...(moves.count > 0 ? { movedBlocks: moves.count } : {}),
		},
		truncated,
		...(truncated ? { truncationNote: DIFF_TRUNCATION_MARKER } : {}),
	};
}

/** Build a code `DiffDocument` for two LF-normalized strings. */
export function diffCode(
	before: string,
	after: string,
	options?: { filePath?: string; language?: string; spanBudget?: SpanBudget },
): DiffDocument {
	const result = diffCodeLines(before, after, options?.spanBudget ?? createSpanBudget());
	return {
		version: 1,
		kind: "code",
		...(options?.filePath !== undefined ? { filePath: options.filePath } : {}),
		...(options?.language !== undefined ? { language: options.language } : {}),
		summary: result.summary,
		body: {
			kind: "code",
			...(options?.language !== undefined ? { language: options.language } : {}),
			rows: result.rows,
		},
		truncated: result.truncated,
		...(result.truncationNote !== undefined ? { truncationNote: result.truncationNote } : {}),
	};
}
