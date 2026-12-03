// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isPlanOnlyRequest, isPlanRequest, operatorPlanRequestText } from "../../core/plan-request.js";
import { requestProse } from "../../core/request-prose.js";
import { forbidsFileWrites } from "../../core/write-prohibition.js";
import type { MiddlewareHookRegistration } from "./runtime.js";
import { parallelPartsCount, taskBoardPlacement, taskBoardSteps } from "./turn-plan-cue.js";
import { type MiddlewareEffect, metadataNumber } from "./types.js";

/**
 * Task-board reminder for explicitly enumerated multi-step requests. The
 * skill-mastery batteries established that local models read and ignore
 * ambient prompt channels (the Tool Contract routing line and the tasks
 * prompt hint both ask for a board before multi-step work) but comply with
 * the identical instruction as visible user-message text. Once per session,
 * on the first turn whose user text literally enumerates three or more
 * steps, this registration injects one compact line telling the model to
 * open the board first. Reminder text only: no tool policy changes.
 */

const TASK_BOARD_REMINDER_REGISTRATION_ID = "observer.task-board-reminder";

export function taskBoardReminderMessage(steps: number, placement: "direct" | "gateway" = "direct"): string {
	return (
		`[Tasks] This request enumerates ${steps} steps. ${taskBoardSteps(placement)} ` +
		"Reconcile partial updates before claiming completion. A plan is not approval: block proposed work with a note naming the pending operator decision, or drop it."
	);
}

/**
 * Count explicitly enumerated steps in a user turn. Only unambiguous
 * enumerations count: a run of numeric markers ("1)", "2.", "(3)", "step 4:")
 * that starts at 1 and increments without gaps, or three or more bulleted
 * lines. Prose that merely mentions numbers never triggers, so the reminder
 * cannot fire on ordinary requests; nor does a `Line 2:` label, which numbers
 * content, not steps (SF-14).
 */
function countEnumeratedSteps(text: string | undefined): number {
	const value = text ?? "";
	if (value.trim().length === 0) return 0;
	const markers: number[] = [];
	const markerPattern = /(?:^|(?<!\blines?)[\s(])(?:step\s+)?([1-9])\s*[).:]\s/gi;
	let match = markerPattern.exec(value);
	while (match !== null) {
		const digit = Number(match[1]);
		if (Number.isInteger(digit)) markers.push(digit);
		match = markerPattern.exec(value);
	}
	let run = 0;
	for (const digit of markers) {
		if (digit === run + 1) run += 1;
		else if (digit === 1) run = 1;
	}
	if (run >= 3) return run;
	const bulletLines = value.split(/\r?\n/).filter((line) => /^\s*[-*]\s+\S/.test(line)).length;
	return bulletLines >= 3 ? bulletLines : 0;
}

const NO_EFFECTS: ReadonlyArray<MiddlewareEffect> = [];

export function createTaskBoardReminderRegistration(): MiddlewareHookRegistration {
	// Same session-tracking shape as the skills reminder: the opening turn of a
	// fresh session can fire before the session id exists, and a genuinely
	// different id resets the per-session state.
	let lastSeenSessionId: string | null | undefined;
	let spentForActiveSession = false;

	return {
		id: TASK_BOARD_REMINDER_REGISTRATION_ID,
		description: "once per session, on the first explicitly enumerated multi-step turn, teaches the board-first protocol",
		hooks: ["turn_start"],
		evidence: "count:enumerated-steps@operator-request",
		evaluate(input): ReadonlyArray<MiddlewareEffect> {
			const sessionId = input.sessionId ?? null;
			if (lastSeenSessionId === undefined || (lastSeenSessionId === null && sessionId !== null)) {
				lastSeenSessionId = sessionId;
			} else if (sessionId !== lastSeenSessionId) {
				lastSeenSessionId = sessionId;
				spentForActiveSession = false;
			}
			if (spentForActiveSession) return NO_EFFECTS;

			// A step template's turn runs one step per turn, so its enumerated steps are the pipeline's,
			// not a task list for this turn; the shot is kept for a later turn.
			if (input.metadata?.turnStepPolicy === true) return NO_EFFECTS;
			// A request the host scoped to an answer, a proposal or read-only work changes nothing, so a board
			// for its enumerated questions is ceremony (bt-22: 13 tasks calls on a read-only explanation). So
			// is one whose own words forbid writing any file, though no flag scoped it.
			const mode = input.metadata?.turnMode;
			if (mode === "answer" || mode === "proposal" || input.metadata?.turnReadOnly === true) return NO_EFFECTS;
			const text = requestProse(input.text ?? "");
			if (isPlanOnlyRequest(text) || forbidsFileWrites(text)) return NO_EFFECTS;
			const steps = countEnumeratedSteps(text);
			if (steps < 3) return NO_EFFECTS;
			// A request to write a plan goes to plan-close, not to an implementation board.
			if (isPlanRequest(operatorPlanRequestText(input.text ?? "", input.metadata?.promptChars))) return NO_EFFECTS;
			const placement = taskBoardPlacement(input);
			if (!placement || (metadataNumber(input, "pendingSkillRequests") ?? 0) > 0) return NO_EFFECTS;
			spentForActiveSession = true;
			// A turn the turn-plan cue reads as parallel parts gets its board steps inside that one note, so two notes
			// never compete in one reminder block (lab L7). The shot is spent: the board was taught this session.
			if (parallelPartsCount(input) > 0) return NO_EFFECTS;

			return [{ kind: "inject_reminder", severity: "info", message: taskBoardReminderMessage(steps, placement) }];
		},
	};
}
