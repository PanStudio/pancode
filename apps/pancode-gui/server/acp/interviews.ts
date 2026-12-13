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

type PendingInterview = {
	round: InterviewRound;
	resolveOnce: (result: InterviewResult) => void;
	inflightDirect: number;
	withdrawnByHost: boolean;
	cleared: boolean;
};

export interface DirectInterviewAttempt {
	readonly guiId: string;
	readonly interviewId: string | undefined;
	readonly result: InterviewResult;
}

export interface InterviewOutcomeNotice {
	readonly settled: boolean;
	readonly status: "answered" | "cancelled" | "expired";
}

/** A parked runtime callback, with no browser-owned decisions or automatic selection. */
export class Interviews {
	private pending: PendingInterview | null = null;
	/** Accepted direct RPC rounds awaiting host `_pancode/interview/cancel` outcome, keyed by host interviewId. */
	private readonly awaitingOutcome = new Map<string, PendingInterview>();
	/** Withdrawn rounds still awaiting an in-flight direct RPC reply, keyed by exact GUI round id. */
	private readonly withdrawnInflight = new Map<string, PendingInterview>();
	constructor(
		private readonly changed: (round: InterviewRound | null) => void,
		private readonly onOutcome: (outcome: InterviewOutcomeNotice) => void = () => {},
	) {}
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
			let transportResolved = false;
			const resolveOnce = (result: InterviewResult) => {
				if (transportResolved) return;
				transportResolved = true;
				resolve(result);
			};
			this.pending = { round, resolveOnce, inflightDirect: 0, withdrawnByHost: false, cleared: false };
			this.changed(round);
		});
	}
	/**
	 * Validates an interview submission against the active round without consuming it,
	 * tracking an in-flight direct RPC so both orderings with host cancellation coordinate cleanly.
	 */
	beginDirectAnswer(id: string, submission: InterviewSubmission): DirectInterviewAttempt {
		const prepared = this.prepareAnswer(id, submission);
		const pending = this.pending;
		if (!pending || pending.round.id !== id)
			throw new AppProblem("conflict", "This interview round is no longer waiting.");
		pending.inflightDirect += 1;
		return { guiId: id, ...prepared };
	}
	/**
	 * Coordinates completion of `_pancode/control/interview/answer` in both orderings against host cancellation:
	 * - Accepted (`ok: true`): clears the exact round and closes the parked transport request once as `cancelled`
	 *   transport cleanup (never issuing a second decision and never touching any subsequent round).
	 * - Refused/failed (`ok: false`): leaves the round open if not withdrawn; finishes cleanup only if withdrawn.
	 */
	finishDirectAnswer(attempt: DirectInterviewAttempt, accepted: boolean) {
		const pending =
			this.pending?.round.id === attempt.guiId ? this.pending : this.withdrawnInflight.get(attempt.guiId);
		if (!pending) return;
		pending.inflightDirect = Math.max(0, pending.inflightDirect - 1);
		if (accepted) {
			if (this.pending === pending) this.pending = null;
			this.withdrawnInflight.delete(attempt.guiId);
			pending.resolveOnce({ answers: [], cancelled: true });
			if (!pending.withdrawnByHost && pending.round.interviewId) {
				this.awaitingOutcome.set(pending.round.interviewId, pending);
			}
			if (!pending.cleared) {
				pending.cleared = true;
				this.changed(this.current());
			}
			return;
		}
		if (pending.withdrawnByHost && pending.inflightDirect === 0) {
			this.withdrawnInflight.delete(attempt.guiId);
			pending.resolveOnce({ answers: [], cancelled: true });
			if (!pending.cleared) {
				pending.cleared = true;
				this.changed(this.current());
			}
		}
	}
	private prepareAnswer(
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
	answer(id: string, submission: InterviewSubmission) {
		const { result } = this.prepareAnswer(id, submission);
		this.finish(result);
	}
	cancel() {
		if (this.pending) this.finish({ answers: [], cancelled: true });
		for (const [interviewId, awaiting] of [...this.awaitingOutcome]) {
			this.awaitingOutcome.delete(interviewId);
			awaiting.withdrawnByHost = true;
			awaiting.resolveOnce({ answers: [], cancelled: true });
		}
	}
	withdraw(sessionId: string, value: unknown): void {
		const withdrawn = Value.Clean(InterviewWithdrawal, structuredClone(value));
		if (!Value.Check(InterviewWithdrawal, withdrawn) || withdrawn.sessionId !== sessionId) return;
		const pending =
			this.pending?.round.interviewId === withdrawn.interviewId
				? this.pending
				: this.awaitingOutcome.get(withdrawn.interviewId);
		if (!pending) return;
		if (this.pending === pending) this.pending = null;
		this.awaitingOutcome.delete(withdrawn.interviewId);
		pending.withdrawnByHost = true;
		pending.resolveOnce({ answers: [], cancelled: true });
		if (withdrawn.status !== undefined) {
			this.onOutcome({ settled: withdrawn.settled === true, status: withdrawn.status });
		}
		if (pending.inflightDirect > 0 && withdrawn.status === undefined) {
			this.withdrawnInflight.set(pending.round.id, pending);
			return;
		}
		this.withdrawnInflight.delete(pending.round.id);
		if (!pending.cleared) {
			pending.cleared = true;
			this.changed(this.current());
		}
	}
	private finish(result: InterviewResult) {
		const pending = this.pending;
		if (!pending) return;
		this.pending = null;
		pending.withdrawnByHost = true;
		if (!pending.cleared) {
			pending.cleared = true;
			this.changed(null);
		}
		pending.resolveOnce(result);
	}
}
