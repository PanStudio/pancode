// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The protection horizon: where the recent, untouchable window begins.
 *
 * Both policies and every protection predicate answer "is this entry inside the
 * recent window" the same way, so the arithmetic lives here once.
 *
 * Two horizons, and the window is the narrower of them. The turn horizon
 * walks back `protectLastTurns` turn starts. The step horizon walks back
 * `protectLastSteps` assistant messages. Real ledgers put most of a session
 * inside one to four user turns, each with dozens of tool results, so a
 * turn-only window covered the whole session and the layer never fired; the
 * step horizon is what lets a stale read from forty steps ago leave while the
 * last few steps, including the assistant message whose thinking the provider
 * still needs paired with its tool results, stay untouched.
 */

import { isRecord } from "../../../core/type-guards.js";
import type { SessionEntry } from "../../session/entries.js";
import type { WorkingSetView } from "./contract.js";
import { projectWorkingSet } from "./project.js";

export interface ProtectionHorizon {
	protectLastTurns: number;
	protectLastSteps: number;
}

/**
 * What starts a turn, in the sense the protection horizon counts. A local `!`
 * bash execution and a branch summary both open a new stretch of work the same
 * way an operator message does.
 */
export function isTurnStart(entry: SessionEntry): boolean {
	if (entry.kind === "bashExecution" || entry.kind === "branchSummary") return true;
	return entry.kind === "message" && entry.role === "user";
}

/** What starts a step: the assistant message whose tool calls the following results answer. */
function isStepStart(entry: SessionEntry): boolean {
	return entry.kind === "message" && entry.role === "assistant";
}

function cutoffByStarts(
	entries: ReadonlyArray<SessionEntry>,
	horizon: number,
	isStart: (entry: SessionEntry) => boolean,
): number {
	const wanted = Math.max(1, Math.floor(horizon));
	let seen = 0;
	for (let i = entries.length - 1; i >= 0; i -= 1) {
		const entry = entries[i];
		if (!entry || !isStart(entry)) continue;
		seen += 1;
		if (seen >= wanted) return i;
	}
	return 0;
}

/**
 * Index of the first protected entry. Entries before it are candidates,
 * entries from it on are the recent window nothing touches. The later of the
 * two cutoffs wins: the window is at most `protectLastTurns` turns and at most
 * `protectLastSteps` steps.
 *
 * A turn whose model reply has not started yet has no step start after its
 * user message; the step cutoff then falls inside the previous turn and the
 * turn cutoff, which is later, decides. A ledger with no assistant message at
 * all protects everything, as before.
 */
export function protectionCutoffIndex(entries: ReadonlyArray<SessionEntry>, horizon: ProtectionHorizon): number {
	const byTurn = cutoffByStarts(entries, horizon.protectLastTurns, isTurnStart);
	const byStep = cutoffByStarts(entries, horizon.protectLastSteps, isStepStart);
	return Math.max(byTurn, byStep);
}

/** An assistant reply that stopped in error or abort never consumed the preceding step's tool results. */
function isIncompleteStep(entry: SessionEntry | undefined): boolean {
	if (entry?.kind !== "message" || entry.role !== "assistant" || !isRecord(entry.payload)) return false;
	return entry.payload.stopReason === "aborted" || entry.payload.stopReason === "error";
}

/**
 * Narrow `protectLastSteps` to the trailing steps whose projected tokens fit inside `budgetTokens`,
 * for a pre-summary retry when large reads fill the whole step horizon. Always keeps at least the
 * newest tool-bearing and completed steps (plus any trailing aborted or errored steps). Returns
 * null when the token bound would not advance the protection cutoff past `horizon`.
 */
export function tokenBoundedProtectLastSteps(input: {
	entries: ReadonlyArray<SessionEntry>;
	view: WorkingSetView;
	horizon: ProtectionHorizon;
	estimateTokens: (entry: SessionEntry) => number;
	budgetTokens: number;
}): number | null {
	const { entries, view, horizon, estimateTokens, budgetTokens } = input;
	const maxSteps = Math.max(1, Math.floor(horizon.protectLastSteps));
	if (maxSteps <= 1 || !(budgetTokens > 0)) return null;
	const stepStarts: number[] = [];
	let newestToolStep: number | undefined;
	for (let i = 0; i < entries.length; i += 1) {
		const entry = entries[i];
		if (entry?.kind !== "message") continue;
		if (entry.role === "assistant") {
			stepStarts.push(i);
			if (
				isRecord(entry.payload) &&
				Array.isArray(entry.payload.content) &&
				entry.payload.content.some((block: unknown) => isRecord(block) && block.type === "toolCall")
			) {
				newestToolStep = stepStarts.length - 1;
			}
		} else if (stepStarts.length > 0 && (entry.role === "tool_call" || entry.role === "tool_result")) {
			newestToolStep = stepStarts.length - 1;
		}
	}
	if (stepStarts.length <= 1) return null;
	let tail = stepStarts.length - 1;
	while (tail >= 0 && isIncompleteStep(entries[stepStarts[tail] as number])) tail -= 1;
	const minSteps = stepStarts.length - Math.max(0, Math.min(tail, newestToolStep ?? tail));
	if (minSteps >= maxSteps || minSteps >= stepStarts.length) return null;

	const projected = projectWorkingSet(entries, view);
	let accumulated = 0;
	let keptSteps = 0;
	const earliest = Math.max(0, stepStarts.length - maxSteps);
	for (let k = stepStarts.length - 1; k >= earliest; k -= 1) {
		const start = stepStarts[k] as number;
		const end = k + 1 < stepStarts.length ? (stepStarts[k + 1] as number) : entries.length;
		let stepTokens = 0;
		for (let j = start; j < end; j += 1) {
			const entry = projected[j];
			if (entry !== undefined) stepTokens += estimateTokens(entry);
		}
		const stepsIncluded = stepStarts.length - k;
		if (stepsIncluded > minSteps && accumulated + stepTokens > budgetTokens) break;
		accumulated += stepTokens;
		keptSteps = stepsIncluded;
	}
	if (keptSteps >= maxSteps || keptSteps >= stepStarts.length) return null;
	const originalCutoff = protectionCutoffIndex(entries, horizon);
	const relaxedCutoff = protectionCutoffIndex(entries, { ...horizon, protectLastSteps: keptSteps });
	return relaxedCutoff > originalCutoff ? keptSteps : null;
}
