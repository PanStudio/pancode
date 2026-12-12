// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import {
	INTERVIEW_META_KEY,
	InterviewRequest,
	type InterviewResult,
	type InterviewRound,
	InterviewSubmission,
	InterviewWithdrawal,
} from "../../contracts/interviews.js";
import { AppProblem } from "../services/problem.js";

/** Whether the runtime's interview metadata marks the round operator_only; anything malformed reads as not. */
function operatorOnly(meta: Record<string, unknown> | undefined): boolean {
	const entry = meta?.[INTERVIEW_META_KEY];
	return typeof entry === "object" && entry !== null && (entry as { operatorOnly?: unknown }).operatorOnly === true;
}

/** A parked runtime callback, with no browser-owned decisions or automatic selection. */
export class Interviews {
	private pending: {
		round: InterviewRound;
		resolve: (result: InterviewResult) => void;
	} | null = null;
	constructor(private readonly changed: (round: InterviewRound | null) => void) {}
	current(): InterviewRound | null {
		return this.pending ? structuredClone(this.pending.round) : null;
	}
	request(sessionId: string, turnId: string | null, value: unknown): Promise<InterviewResult> {
		if (!Value.Check(InterviewRequest, value) || value.sessionId !== sessionId || !turnId || this.pending)
			throw new AppProblem("upstream_acp", "Interview does not match this session's active turn or question contract.");
		const round: InterviewRound = {
			id: randomUUID(),
			turnId,
			requestedAt: new Date().toISOString(),
			questions: structuredClone(value.questions),
			...(value.interviewId ? { interviewId: value.interviewId } : {}),
			...(operatorOnly(value._meta) ? { operatorOnly: true as const } : {}),
		};
		return new Promise((resolve) => {
			this.pending = { round, resolve };
			this.changed(round);
		});
	}
	/**
	 * Validates an interview submission against the active round without consuming it,
	 * so a host refusal leaves the exact pending interview card open.
	 */
	prepareAnswer(
		id: string,
		submission: InterviewSubmission,
	): { readonly interviewId: string | undefined; readonly result: InterviewResult } {
		const pending = this.pending;
		if (!pending || pending.round.id !== id)
			throw new AppProblem("conflict", "This interview round is no longer waiting.");
		if (!Value.Check(InterviewSubmission, submission))
			throw new AppProblem("validation", "The interview answer does not match its submission contract.");
		if ("cancelled" in submission) {
			return { interviewId: pending.round.interviewId, result: { answers: [], cancelled: true } };
		}
		if (submission.answers.length !== pending.round.questions.length)
			throw new AppProblem("validation", "Answer every question before submitting this round.");
		const answers = pending.round.questions.map((question, index) => {
			const answer = submission.answers[index];
			if (
				!answer ||
				(!question.multi_select && answer.selected.length > 1) ||
				answer.selected.some((choice) => !question.options?.[choice])
			)
				throw new AppProblem("validation", "An interview answer names a choice this question does not offer.");
			const options = [...answer.selected].sort((a, b) => a - b).map((choice) => question.options?.[choice]?.label ?? "");
			const text = answer.text.trim();
			if (options.length === 0 && !text)
				throw new AppProblem("validation", "Answer every question before submitting this round.");
			return {
				question: question.question,
				answer: [...options, ...(text ? [text] : [])].join("; "),
				...(options.length ? { options } : {}),
				...(text ? { value: answer.text } : {}),
			};
		});
		return { interviewId: pending.round.interviewId, result: { answers } };
	}
	/**
	 * Clears the pending interview card after the real host accepted `_pancode/control/interview/answer`.
	 * Intentionally does NOT resolve the parked `_pancode/interview/request` promise, avoiding a second decision.
	 */
	settleAccepted(id: string) {
		const pending = this.pending;
		if (!pending || pending.round.id !== id) return;
		this.pending = null;
		this.changed(null);
	}
	answer(id: string, submission: InterviewSubmission) {
		const { result } = this.prepareAnswer(id, submission);
		this.finish(result);
	}
	cancel() {
		if (this.pending) this.finish({ answers: [], cancelled: true });
	}
	withdraw(sessionId: string, value: unknown): void {
		if (
			Value.Check(InterviewWithdrawal, value) &&
			value.sessionId === sessionId &&
			value.interviewId === this.pending?.round.interviewId
		)
			this.cancel();
	}
	private finish(result: InterviewResult) {
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		this.changed(null);
		pending.resolve(result);
	}
}
