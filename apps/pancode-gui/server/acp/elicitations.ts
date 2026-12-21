// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { Value } from "typebox/value";
import {
	type ElicitationPrompt,
	ElicitationRequest,
	type ElicitationResult,
	ElicitationSubmission,
	ElicitationWithdrawal,
	elicitationContentErrors,
} from "../../contracts/elicitation.js";
import { AppProblem } from "../services/problem.js";

/** The most MCP elicitations one session keeps waiting; tools that ask at once are shown one after another. */
const MAX_WAITING = 8;

type Waiting = {
	elicitationId: string;
	prompt: ElicitationPrompt;
	resolve: (result: ElicitationResult) => void;
};

export interface ElicitationOutcomeNotice {
	readonly server: string;
	readonly settled: boolean;
	readonly completed: boolean;
	readonly action?: "accept" | "decline" | "cancel";
	readonly status?: "cancelled" | "expired";
}

/**
 * MCP servers' forms and links parked for the person at this GUI, oldest
 * first. Nothing here answers for them: only an authorized submission, a cancel,
 * the runtime withdrawing/completing the request, or the turn ending settles one.
 */
export class Elicitations {
	private waiting: Waiting[] = [];
	/** Accepted direct RPC elicitations awaiting host `_pancode/elicitation/cancel` outcome, keyed by host elicitationId. */
	private readonly awaitingOutcome = new Map<string, Waiting>();
	constructor(
		private readonly changed: (prompt: ElicitationPrompt | null) => void,
		private readonly onOutcome: (outcome: ElicitationOutcomeNotice) => void = () => {},
	) {}
	current(): ElicitationPrompt | null {
		const head = this.waiting[0];
		return head ? structuredClone(head.prompt) : null;
	}
	request(sessionId: string, turnId: string | null, value: unknown): Promise<ElicitationResult> {
		if (!Value.Check(ElicitationRequest, value) || value.sessionId !== sessionId || !turnId)
			throw new AppProblem("upstream_acp", "Elicitation does not match this session's active turn or its contract.");
		if (this.waiting.length >= MAX_WAITING)
			throw new AppProblem("upstream_acp", "Too many MCP elicitations are already waiting in this session.");
		const { sessionId: _session, elicitationId, ...asked } = value;
		const prompt = {
			...structuredClone(asked),
			id: randomUUID(),
			turnId,
			requestedAt: new Date().toISOString(),
		} as ElicitationPrompt;
		return new Promise((resolve) => {
			this.waiting.push({ elicitationId, prompt, resolve });
			if (this.waiting.length === 1) this.changed(this.current());
		});
	}
	/**
	 * The host took this screen's `_pancode/control/elicitation/answer`: the prompt clears, its parked transport request
	 * ends as cleanup rather than as a second answer, and the host's cancel notice names the outcome.
	 */
	answerAccepted(entry: Waiting) {
		if (!this.waiting.includes(entry)) return;
		this.awaitingOutcome.set(entry.elicitationId, entry);
		this.settle(entry, { action: "cancel" });
	}
	/** Checks a submission against the oldest prompt, leaving the prompt open. */
	prepareAnswer(id: string, submission: ElicitationSubmission): { entry: Waiting; result: ElicitationResult } {
		const head = this.waiting[0];
		if (!head || head.prompt.id !== id) throw new AppProblem("conflict", "This MCP request is no longer waiting.");
		if (!Value.Check(ElicitationSubmission, submission))
			throw new AppProblem("validation", "The answer does not match the elicitation submission contract.");
		if (submission.action !== "accept") return { entry: head, result: { action: submission.action } };
		if (head.prompt.mode === "url") {
			if (submission.content !== undefined)
				throw new AppProblem("validation", "A link request is accepted without form content.");
			return { entry: head, result: { action: "accept" } };
		}
		const content = submission.content ?? {};
		const errors = elicitationContentErrors(head.prompt.fields, content);
		if (errors.length > 0) throw new AppProblem("validation", errors.join("; "));
		return { entry: head, result: { action: "accept", content } };
	}
	answer(id: string, submission: ElicitationSubmission) {
		const { entry, result } = this.prepareAnswer(id, submission);
		this.settle(entry, result);
	}
	cancel() {
		const waiting = this.waiting;
		this.waiting = [];
		if (waiting.length > 0) this.changed(null);
		for (const entry of waiting) entry.resolve({ action: "cancel" });
		this.awaitingOutcome.clear();
	}
	withdraw(sessionId: string, value: unknown): void {
		const withdrawn = Value.Clean(ElicitationWithdrawal, structuredClone(value));
		if (!Value.Check(ElicitationWithdrawal, withdrawn) || withdrawn.sessionId !== sessionId) return;
		const entry =
			this.waiting.find((waiting) => waiting.elicitationId === withdrawn.elicitationId) ??
			this.awaitingOutcome.get(withdrawn.elicitationId);
		if (!entry) return;
		this.awaitingOutcome.delete(withdrawn.elicitationId);
		this.removeEntry(entry);
		// Close the parked transport request once as transport cleanup; never emit a second decision.
		entry.resolve({ action: "cancel" });
		this.onOutcome({
			server: entry.prompt.server,
			settled: withdrawn.settled === true,
			completed: withdrawn.completed === true,
			...(withdrawn.action !== undefined ? { action: withdrawn.action } : {}),
			...(withdrawn.status !== undefined ? { status: withdrawn.status } : {}),
		});
	}
	private removeEntry(entry: Waiting) {
		const at = this.waiting.indexOf(entry);
		if (at < 0) return;
		this.waiting.splice(at, 1);
		if (at === 0) this.changed(this.current());
	}
	private settle(entry: Waiting, result: ElicitationResult) {
		this.removeEntry(entry);
		entry.resolve(result);
	}
}
