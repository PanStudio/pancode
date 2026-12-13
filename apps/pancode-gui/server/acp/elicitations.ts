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
	resolveOnce: (result: ElicitationResult) => void;
	inflightDirect: number;
	withdrawnByHost: boolean;
};

export interface DirectElicitationAttempt {
	readonly guiId: string;
	readonly elicitationId: string;
	readonly result: ElicitationResult;
}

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
			let transportResolved = false;
			const resolveOnce = (result: ElicitationResult) => {
				if (transportResolved) return;
				transportResolved = true;
				resolve(result);
			};
			this.waiting.push({ elicitationId, prompt, resolveOnce, inflightDirect: 0, withdrawnByHost: false });
			if (this.waiting.length === 1) this.changed(this.current());
		});
	}
	/**
	 * Validates an elicitation submission without consuming the pending prompt, tracking an in-flight
	 * `_pancode/control/elicitation/answer` RPC so refusals keep the exact pending prompt ID open.
	 */
	beginDirectAnswer(id: string, submission: ElicitationSubmission): DirectElicitationAttempt {
		const { entry, result } = this.prepareAnswer(id, submission);
		entry.inflightDirect += 1;
		return { guiId: id, elicitationId: entry.elicitationId, result };
	}
	/**
	 * Coordinates completion of `_pancode/control/elicitation/answer` with host `_pancode/elicitation/cancel`:
	 * - Accepted (`ok: true`): removes the exact prompt, closes the parked transport once as `cancel`
	 *   transport cleanup (never issuing a second decision), and awaits host withdrawal outcome by `elicitationId`.
	 * - Refused/failed (`ok: false`): leaves the pending prompt open in `this.waiting`.
	 */
	finishDirectAnswer(attempt: DirectElicitationAttempt, accepted: boolean) {
		const entry = this.waiting.find((item) => item.prompt.id === attempt.guiId);
		if (!entry) return;
		entry.inflightDirect = Math.max(0, entry.inflightDirect - 1);
		if (!accepted) return;
		this.removeEntry(entry);
		entry.resolveOnce({ action: "cancel" });
		if (!entry.withdrawnByHost) {
			this.awaitingOutcome.set(entry.elicitationId, entry);
		}
	}
	private prepareAnswer(
		id: string,
		submission: ElicitationSubmission,
	): { readonly entry: Waiting; readonly result: ElicitationResult } {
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
		for (const entry of waiting) {
			entry.withdrawnByHost = true;
			entry.resolveOnce({ action: "cancel" });
		}
		for (const [elicitationId, awaiting] of [...this.awaitingOutcome]) {
			this.awaitingOutcome.delete(elicitationId);
			awaiting.withdrawnByHost = true;
			awaiting.resolveOnce({ action: "cancel" });
		}
	}
	withdraw(sessionId: string, value: unknown): void {
		const withdrawn = Value.Clean(ElicitationWithdrawal, structuredClone(value));
		if (!Value.Check(ElicitationWithdrawal, withdrawn) || withdrawn.sessionId !== sessionId) return;
		const entry =
			this.waiting.find((waiting) => waiting.elicitationId === withdrawn.elicitationId) ??
			this.awaitingOutcome.get(withdrawn.elicitationId);
		if (!entry) return;
		this.awaitingOutcome.delete(withdrawn.elicitationId);
		entry.withdrawnByHost = true;
		this.removeEntry(entry);
		// Close the parked transport request once as transport cleanup; never emit a second decision.
		entry.resolveOnce({ action: "cancel" });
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
		entry.withdrawnByHost = true;
		entry.resolveOnce(result);
	}
}
