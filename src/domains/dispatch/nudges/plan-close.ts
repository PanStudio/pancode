// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	isPlanCloseQuestion,
	isPlanOnlyRequest,
	isPlanRequest,
	operatorPlanRequestText,
} from "../../../core/plan-request.js";
import { ToolNames } from "../../../core/tool-names.js";
import { turnCanCallTool } from "../../../core/turn-constraints.js";
import type { MiddlewareHookRegistration } from "../../middleware/index.js";
import { dispatchMutatedParentWorkspace } from "../workspace-mutation.js";

// A full 128K request is too expensive to repeat solely for a closing card (#431).
const PLAN_CLOSE_CONTEXT_THRESHOLD = 128_000;
// Match the exploration advisory's short follow-up scope; a new task drops the close (#431).
const PLAN_CLOSE_REMINDER_IDLE_MS = 5 * 60_000;
// "Interview me first, then give me the plan": the plan waits on the operator's answers.
const INTERVIEW_FIRST_REQUEST = /\binterview\s+me\b|\bask\s+me\s+(?:first|about|some|a\s+few|questions)\b/iu;
const PLAN_CLOSE_FOLLOW_UP = /^(?:continue|go on|keep going|carry on|proceed)(?:[.!]|\s+please[.!]?)?$/iu;

/**
 * Close a requested plan through ask_user once. Proposal mode arms it, and so
 * does the operator's request naming a plan: the prompt contract alone closed 2
 * of 5 identical plan requests on a local model in the v0.6.0 flywheel. System
 * One does not arm it, because the extra round showed no measured benefit.
 */
export function createPlanCloseRegistration(deps: { canAsk: () => boolean }): MiddlewareHookRegistration {
	let armed = false;
	let planOnly = false;
	let changed = false;
	let asked = false;
	let closed = false;
	let interviewFirst = false;
	// What armed this turn's close, reported with the effects it causes (#431).
	let armedBy = "regex:PLAN_REQUEST@operator-request";
	let pending: { at: number; sessionId: string | undefined; message: string } | null = null;
	return {
		id: "nudge.plan-close",
		description: "close an unapproved plan through ask_user once",
		hooks: ["turn_start", "after_tool", "turn_end"],
		evaluate(input, context) {
			if (input.hook === "turn_start") {
				armed = false;
				changed = false;
				asked = false;
				closed = false;
				interviewFirst = false;
				const reminder = pending;
				pending = null;
				if (!deps.canAsk() || !turnCanCallTool(input, ToolNames.AskUser)) return [];
				if (
					reminder !== null &&
					reminder.sessionId === input.sessionId &&
					performance.now() - reminder.at < PLAN_CLOSE_REMINDER_IDLE_MS &&
					(input.metadata?.requestContinuation === true || PLAN_CLOSE_FOLLOW_UP.test(input.text?.trim() ?? ""))
				) {
					context?.evidence?.(
						input.metadata?.requestContinuation === true
							? "continuation:plan-close@turn"
							: "regex:PLAN_CLOSE_FOLLOW_UP@operator-request",
					);
					return [{ kind: "inject_reminder", audience: "model", message: reminder.message }];
				}
				if (input.metadata?.requestContinuation !== true) {
					const rawText = input.text ?? "";
					const request = operatorPlanRequestText(rawText, input.metadata?.promptChars);
					const wantsPlan = isPlanRequest(rawText, input.metadata?.promptChars);
					planOnly = wantsPlan && isPlanOnlyRequest(request);
					interviewFirst = wantsPlan && INTERVIEW_FIRST_REQUEST.test(request);
					const proposal = input.metadata?.turnMode === "proposal";
					armed = planOnly || proposal || wantsPlan;
					armedBy = planOnly
						? "regex:PLAN_ONLY@operator-request"
						: proposal
							? "mode:proposal@turn"
							: "regex:PLAN_REQUEST@operator-request";
				}
				if (armed) context?.evidence?.(armedBy);
				return armed
					? [
							{
								kind: "inject_reminder",
								audience: "model",
								message: `${interviewFirst ? "Ask the interview questions with ask_user before writing the plan, not in prose. " : ""}End the plan text without a question or option list; ask_user "Carry out this plan?" is its only close.${planOnly ? ' This is plan-only: the card must offer "Keep the plan (Recommended)" first, then any implementation choices, then "Revise the plan first".' : ""}`,
							},
						]
					: [];
			}
			if (!armed) return [];
			if (input.hook === "after_tool") {
				// A plan request carried out through dispatch is already done. The same receipt
				// reading the loop guard uses separates a worker that moved the parent's files
				// from a read-only scout, which leaves the plan still to be approved.
				if (
					input.toolName === ToolNames.Edit ||
					input.toolName === ToolNames.Write ||
					(input.toolName === ToolNames.Dispatch && dispatchMutatedParentWorkspace(input.toolResultDetails))
				)
					changed = true;
				if (input.toolName === ToolNames.AskUser) {
					asked = true;
					const questions = input.toolArgs?.questions;
					if (Array.isArray(questions)) {
						closed ||= questions.some(isPlanCloseQuestion);
					}
				}
				return [];
			}
			if (input.hook !== "turn_end") return [];
			armed = false;
			if (changed || closed || (asked && !input.text?.trim()) || !deps.canAsk() || input.metadata?.stopReason !== "stop")
				return [];
			// Asked to be interviewed first, a turn that ended without one has no plan to
			// close yet: its questions sat in prose. Demanding the close there told a local
			// model to close a plan it had not written and sent it into minutes of thinking.
			const interviewOwed = interviewFirst && !asked;
			const message = interviewOwed
				? 'The operator asked to be interviewed before the plan. Ask those questions now with ask_user, each with 2-4 options and the recommended one first; do not ask them in prose. After the answers, write the plan and close it with ask_user "Carry out this plan?".'
				: (planOnly
						? 'This request is plan-only. Offer "Keep the plan (Recommended)" first; implementation is optional and is not recommended. '
						: "") +
					'Close this plan with ask_user "Carry out this plan?". Put any open choices in the options, with one-line descriptions and the recommended option first, and end with "Revise the plan first" so the operator can decline. Do not restate the plan.';
			const contextTokens = input.metadata?.contextTokens;
			if (typeof contextTokens === "number" && contextTokens >= PLAN_CLOSE_CONTEXT_THRESHOLD) {
				pending = { at: performance.now(), sessionId: input.sessionId, message };
				return [];
			}
			context?.evidence?.(armedBy);
			return [{ kind: "request_continuation", note: "", message }];
		},
	};
}
