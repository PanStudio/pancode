// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolveGuardrail } from "../../core/guardrails.js";
import { ToolNames } from "../../core/tool-names.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../../domains/middleware/types.js";
import { resolveReadPath } from "../../tools/path-utils.js";
import type { CreateLoopGuardRegistrationOptions } from "../loop-guard.js";
import {
	bumpBoundedCounter,
	NO_TURN_BUCKET,
	RESULT_STAGNATION_THRESHOLD,
	SUCCEEDED_FINGERPRINT_LIMIT,
	setBoundedEntry,
	setBoundedLruEntry,
} from "./shared.js";

export type LoopGuardReadCoverageOptions = Pick<CreateLoopGuardRegistrationOptions, "readResultMaxBytes" | "now">;

export interface LoopGuardReadCoverageDeps {
	isTurnLockedOut: (turnKey: string) => boolean;
	blockAsLoop: (
		input: MiddlewareHookInput,
		turnKey: string,
		tool: string,
		repeatCount: number,
		baseReason: string,
		now: number,
		redundantRepeat?: boolean,
	) => ReadonlyArray<MiddlewareEffect>;
}

export function createLoopGuardReadCoverage(options: LoopGuardReadCoverageOptions, deps: LoopGuardReadCoverageDeps) {
	const eofByTurn = new Map<string, { identity: string; streak: number; batch?: string }>();
	// Actual returned line coverage, not requested limits. File stamps retire old
	// coverage after external changes; successful writes/edits clear it as well.
	const readCoverage = new Map<string, { bytes: number; mtimeMs: number; ranges: Array<[number, number]> }>();
	const redundantReadsByTurn = new Map<string, number>();

	const clearReadCoverage = (): void => {
		readCoverage.clear();
		redundantReadsByTurn.clear();
	};

	const readCoverageEffects = (input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> => {
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		const reset = () => {
			redundantReadsByTurn.delete(turnKey);
			return [];
		};
		// Only a read that may have shown new lines ends a redundant run: a
		// grep between two rereads of one range is still a reread (X5). A
		// failed read showed nothing; an ok read this guard cannot measure may
		// have shown new lines, so it resets.
		if (input.toolName !== ToolNames.Read || input.metadata?.resultKind !== "ok") return [];
		const details = input.toolResultDetails;
		const file = details?.file as { bytes?: unknown; mtimeMs?: unknown } | undefined;
		const observation = details?.observation as
			| { tool?: unknown; unit?: unknown; format?: unknown; shownCount?: unknown; truncated?: unknown }
			| undefined;
		const path = input.toolArgs?.path;
		const offset = input.toolArgs?.offset ?? 1;
		const resultBytes = input.metadata?.resultBytes;
		// after_tool precedes the registry's final shaping pass. If that pass
		// could shorten the source, its pre-shaping line count is not evidence.
		// A getter that throws turns coverage off for this read, not the rest of after_tool.
		let shapingCap: number | undefined;
		try {
			shapingCap =
				typeof options.readResultMaxBytes === "function" ? options.readResultMaxBytes() : options.readResultMaxBytes;
		} catch {
			return reset();
		}
		const deliveredCap = Math.min(shapingCap ?? 0, resolveGuardrail("readMaxBytes"));
		if (
			!Number.isFinite(deliveredCap) ||
			deliveredCap <= 0 ||
			typeof resultBytes !== "number" ||
			!Number.isFinite(resultBytes) ||
			resultBytes > deliveredCap ||
			typeof path !== "string" ||
			input.toolArgs?.tail !== undefined ||
			typeof offset !== "number" ||
			!Number.isSafeInteger(offset) ||
			offset < 1 ||
			typeof file?.bytes !== "number" ||
			!Number.isFinite(file.bytes) ||
			typeof file.mtimeMs !== "number" ||
			!Number.isFinite(file.mtimeMs) ||
			details?.fileChange !== undefined ||
			observation?.tool !== ToolNames.Read ||
			observation.unit !== "lines" ||
			observation.format !== "text" ||
			typeof observation.shownCount !== "number" ||
			!Number.isSafeInteger(observation.shownCount) ||
			observation.shownCount <= 0
		)
			return reset();
		// A byte-truncated final line may only be a prefix. Conservatively exclude
		// the last line of any truncated window from previously observed coverage.
		const end = offset + observation.shownCount - 1;
		const coveredEnd = end - (observation.truncated === true ? 1 : 0);
		if (!Number.isSafeInteger(end)) return reset();
		// Use the same path resolution as read (including symlinks and aliases).
		// Numbered output is separate evidence: the first citation reread is useful.
		let canonicalPath: string;
		try {
			canonicalPath = resolveReadPath(path);
		} catch {
			return reset();
		}
		// A PDF page range or an archive member renders its own numbered lines, so
		// each is separate coverage, keyed as read normalizes them.
		const pages = input.toolArgs?.pages;
		const member = input.toolArgs?.member;
		const document = JSON.stringify([
			typeof pages === "string" && pages.trim().length > 0 ? pages : null,
			typeof member === "string" && member.length > 0 ? member : null,
		]);
		const key = `${turnKey}\0${canonicalPath}\0${input.toolArgs?.line_numbers === true}\0${document}`;
		let entry = readCoverage.get(key);
		if (!entry || entry.bytes !== file.bytes || entry.mtimeMs !== file.mtimeMs) {
			entry = { bytes: file.bytes, mtimeMs: file.mtimeMs, ranges: [] };
		}
		const redundant = entry.ranges.some(([start, stop]) => start <= offset && stop >= end);
		// Even a possibly partial one-line result is redundant when an earlier
		// complete read already covered that line. It need not add new coverage.
		const ranges: Array<[number, number]> = [...entry.ranges];
		if (coveredEnd >= offset) ranges.push([offset, coveredEnd]);
		ranges.sort((a, b) => a[0] - b[0]);
		entry.ranges = [];
		for (const range of ranges) {
			const last = entry.ranges.at(-1);
			if (last && range[0] <= last[1] + 1) last[1] = Math.max(last[1], range[1]);
			else entry.ranges.push(range);
		}
		// Forget excess evidence conservatively instead of retaining unbounded state.
		entry.ranges = entry.ranges.slice(-SUCCEEDED_FINGERPRINT_LIMIT);
		setBoundedLruEntry(readCoverage, key, entry, SUCCEEDED_FINGERPRINT_LIMIT);
		if (!redundant) return reset();
		const streak = bumpBoundedCounter(redundantReadsByTurn, turnKey);
		if (streak < RESULT_STAGNATION_THRESHOLD || deps.isTurnLockedOut(turnKey)) return [];
		// The read already ran and remains successful. The threshold is an
		// annotation (DESIGN 3.5): it spends no loop block budget and cannot
		// lock the turn, and the count starts over once it fires. The text is
		// advice: wording a model can read as a block makes it report one (ACP-H5).
		redundantReadsByTurn.delete(turnKey);
		return [
			{
				kind: "annotate_tool_result",
				message: "These lines were already shown in this turn; reuse them unless the file changed.",
				severity: "warn",
			},
		];
	};

	// Read's typed EOF result proves that changing offsets cannot reveal more
	// content in this file version. Error strings contain offsets and therefore
	// cannot use the byte-identical successful-result detector.
	const readEofEffects = (input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> => {
		const turnKey = input.turnId ?? NO_TURN_BUCKET;
		const details = input.toolResultDetails;
		const file = details?.file as { bytes?: unknown; mtimeMs?: unknown } | undefined;
		if (
			input.toolName !== ToolNames.Read ||
			input.metadata?.resultKind !== "error" ||
			details?.code !== "read_past_eof" ||
			typeof input.toolArgs?.path !== "string" ||
			typeof file?.bytes !== "number" ||
			!Number.isFinite(file.bytes) ||
			typeof file.mtimeMs !== "number" ||
			!Number.isFinite(file.mtimeMs) ||
			typeof details.totalLines !== "number" ||
			!Number.isSafeInteger(details.totalLines) ||
			details.totalLines < 0
		) {
			eofByTurn.delete(turnKey);
			return [];
		}
		let path: string;
		try {
			path = resolveReadPath(input.toolArgs.path);
		} catch {
			eofByTurn.delete(turnKey);
			return [];
		}
		const identity = JSON.stringify([path, file.bytes, file.mtimeMs, details.totalLines]);
		const previous = eofByTurn.get(turnKey);
		// Parallel page reads in one batch were all issued before any returned, so a sibling's
		// past-end hit repeats nothing the model saw and does not extend the streak (289).
		const batch = input.correlationId;
		if (previous?.identity === identity && batch !== undefined && previous.batch === batch) return [];
		const streak = previous?.identity === identity ? previous.streak + 1 : 1;
		setBoundedEntry(eofByTurn, turnKey, { identity, streak, ...(batch !== undefined ? { batch } : {}) });
		if (streak < 2 || deps.isTurnLockedOut(turnKey)) return [];
		const reason = `loop detected: ${streak} consecutive reads went past the end of the same unchanged file. Changing offset or limit cannot reveal more content. Reuse the evidence already returned and synthesize the answer.`;
		return deps
			.blockAsLoop(input, turnKey, ToolNames.Read, streak, reason, options.now?.() ?? Date.now())
			.map((effect) =>
				effect.kind === "block_tool"
					? { kind: "annotate_tool_result" as const, message: effect.reason, severity: "warn" as const }
					: effect,
			);
	};

	return {
		clearReadCoverage,
		readCoverageEffects,
		readEofEffects,
	};
}
