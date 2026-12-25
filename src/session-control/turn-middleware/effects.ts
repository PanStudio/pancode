// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { CompletionFact, MiddlewareEffect, MiddlewareReminderSeverity } from "../../domains/middleware/index.js";
import {
	FINISH_CONTRACT_ADVISORY_MESSAGE,
	FINISH_CONTRACT_COVERAGE_ADVISORY_MESSAGE,
	FINISH_CONTRACT_DECLARED_CHECKS_PREFIX,
	FINISH_CONTRACT_EVIDENCE_SCOPE_ADVISORY_MESSAGE,
	FINISH_CONTRACT_FAILED_CHECK_ADVISORY_MESSAGE,
	FINISH_CONTRACT_NO_CHECKS_ADVISORY_MESSAGE,
	FINISH_CONTRACT_RAN_CHANGED_PREFIX,
	FINISH_CONTRACT_RUN_CHECKS_PREFIX,
	retiredChecksNote,
} from "../../domains/safety/finish-contract.js";
import type { NoticeSource } from "../notice-source.js";
import type { AgentRuntime } from "../turn-state.js";
import type { createReminderBuffer } from "./buffer.js";
import type { TurnMiddlewareScope } from "./scope.js";

/** What a sealed fact still leaves open, in plain words, when no continuation note names it. */
const COMPLETION_FACT_NOTES: Record<CompletionFact, string> = {
	unvalidated_mutation: "the change has no validation evidence yet",
	no_checks_declared: "no check is declared in this workspace, so PanCode did not judge the change",
	failed_check: "a check failed after the last change",
	uncollected_run: "detached runs are still uncollected",
	open_task: "tasks are still open",
	observation_budget: "the observation pool refused the last reads, so what they would return was not read",
	missing_output: "a file the operator asked for does not exist",
	unavailable_check: "a check could not run because its program is not installed",
};

/** The transcript level of a reminder: advice informs, a warning or a hard stop warns. */
export function reminderNoticeLevel(severity: MiddlewareReminderSeverity): "info" | "warning" {
	return severity === "warn" || severity === "hard-block" ? "warning" : "info";
}

/** Applies the reminder, continuation and operator effects a turn's hooks return, and writes their ledger entries. */
export function createEffectAppliers(
	scope: Pick<TurnMiddlewareScope, "deps" | "state">,
	buffer: ReturnType<typeof createReminderBuffer>,
) {
	const { deps, state } = scope;
	const { bufferReminder } = buffer;

	const appendMiddlewareReminderEntry = (
		message: string,
		severity: MiddlewareReminderSeverity,
		source: NoticeSource,
		display = true,
		firingId?: string,
	): void => {
		if (!deps.session?.current()) return;
		try {
			deps.session.appendEntry({
				kind: "custom",
				parentTurnId: state.lastTurnId,
				customType: "middlewareReminder",
				display,
				// The source rides with the entry so a resumed transcript titles the callout the live one did. The firing id
				// joins the entry to its firing row and its settlement (memory design 4.1).
				data: { message, severity, source, ...(firingId !== undefined ? { firingId } : {}) },
			});
		} catch {
			// Reminder persistence is best-effort; the live notice still
			// reaches the operator through the existing chat event path.
		}
	};

	const applyTurnEndReminder = (
		agentRuntime: AgentRuntime,
		message: string,
		severity: MiddlewareReminderSeverity,
		source: NoticeSource = "reminder",
		modelOnly = false,
		firingId?: string,
		failedChecks: ReadonlyArray<string> = [],
		retired?: { checks: ReadonlyArray<string>; change: string },
	): boolean => {
		if (modelOnly && severity !== "hard-block") {
			// Advice for the model rides the next request and stays in the ledger
			// for inspection. As a callout it reached the operator after the
			// answer they asked for, addressed to someone else.
			const buffered = bufferReminder(message, severity, false, undefined, firingId);
			appendMiddlewareReminderEntry(message, severity, source, false, firingId);
			return buffered;
		}
		if (message.startsWith(FINISH_CONTRACT_ADVISORY_MESSAGE) && severity === "warn") {
			// The finish decision is already in the evidence ledger. Surface the
			// warning to the operator without posing it as a new user instruction
			// or carrying stale advice into the next model turn. When the workspace
			// declares checks, name the one to run rather than leave a bare warning.
			const named = (prefix: string): string[] => {
				const at = message.indexOf(prefix);
				if (at < 0) return [];
				// Check ids may hold dots, so a list ends at ". " or the message's final period.
				const rest = message.slice(at + prefix.length);
				const stop = rest.indexOf(". ");
				const list = stop >= 0 ? rest.slice(0, stop) : rest.replace(/\.$/u, "");
				return list.split(", ").filter((id) => id.length > 0);
			};
			const declared = named(FINISH_CONTRACT_DECLARED_CHECKS_PREFIX);
			const runChecks = named(FINISH_CONTRACT_RUN_CHECKS_PREFIX);
			const ran = named(FINISH_CONTRACT_RAN_CHANGED_PREFIX);
			const more = (list: ReadonlyArray<string>) => (list.length > 1 ? ` and ${list.length - 1} more` : "");
			const hint =
				declared.length > 0
					? `; run verify ${declared[0]}${declared.length > 1 ? ` (or ${declared.slice(1).join(", ")})` : ""}`
					: runChecks.length > 0
						? `; the run's --verify check (${runChecks.join(", ")}) still runs after the turn`
						: "";
			deps.emitFooterNotice(
				"warning",
				failedChecks.length > 0
					? `PanCode changed files and ran ${failedChecks[0]}${more(failedChecks)} after the edit; ${failedChecks.length > 1 ? "they" : "it"} failed${hint}`
					: retired !== undefined
						? `PanCode changed files; ${retiredChecksNote(retired)}${hint}`
						: ran.length > 0
							? `PanCode changed files and ran ${ran[0]}${more(ran)} afterwards, but no recognized check covered the change${hint}`
							: `PanCode changed files, but no recognized check covered the change${hint}`,
				"finish.unverified",
			);
			return false;
		}
		if (
			severity === "warn" &&
			(message === FINISH_CONTRACT_COVERAGE_ADVISORY_MESSAGE ||
				message === FINISH_CONTRACT_FAILED_CHECK_ADVISORY_MESSAGE ||
				message === FINISH_CONTRACT_EVIDENCE_SCOPE_ADVISORY_MESSAGE)
		) {
			// CLB-3: unknown coverage is operator status, never a recovery request
			// or permission to execute another check. A red after the last change is never "checks passed" (bt-44).
			const failed = message === FINISH_CONTRACT_FAILED_CHECK_ADVISORY_MESSAGE;
			deps.emitFooterNotice(
				failed ? "warning" : "info",
				failed
					? "a check failed after the last change; coverage of the change not measured"
					: message === FINISH_CONTRACT_COVERAGE_ADVISORY_MESSAGE
						? "checks passed; coverage of the change not measured"
						: "validation evidence recorded; coverage of the change not measured",
				"finish.coverage-unverified",
			);
			return false;
		}
		if (message === FINISH_CONTRACT_NO_CHECKS_ADVISORY_MESSAGE) {
			deps.emitFooterNotice("info", COMPLETION_FACT_NOTES.no_checks_declared, "finish.no-checks");
			return false;
		}
		const buffered = bufferReminder(message, severity, false, undefined, firingId);
		if (severity === "hard-block") {
			// Interrupt the turn unless the streaming tool-prose cutoff already
			// aborted it mid-delta; the buffered reminder carries the recovery
			// guidance into the next request either way.
			if (state.toolProseAbortReason === null) {
				state.toolProseAbortReason = message;
				agentRuntime.agent.abort();
				deps.emitNotice(message, "warning", source);
			}
			return buffered;
		}
		appendMiddlewareReminderEntry(message, severity, source, true, firingId);
		deps.emitNotice(message, reminderNoticeLevel(severity), source);
		return buffered;
	};

	/** Whether {@link applyTurnEndReminder} writes this reminder to the ledger; mirrors its branches. */
	const pairedReminderPersists = (effect: Extract<MiddlewareEffect, { kind: "inject_reminder" }>): boolean => {
		const severity = effect.severity ?? "info";
		if (severity === "hard-block") return false;
		if (effect.audience === "model") return true;
		if (severity !== "warn") return true;
		return !(
			effect.message.startsWith(FINISH_CONTRACT_ADVISORY_MESSAGE) ||
			effect.message === FINISH_CONTRACT_COVERAGE_ADVISORY_MESSAGE ||
			effect.message === FINISH_CONTRACT_FAILED_CHECK_ADVISORY_MESSAGE ||
			effect.message === FINISH_CONTRACT_EVIDENCE_SCOPE_ADVISORY_MESSAGE
		);
	};

	/**
	 * FX-38: a declared done the seal lowered, in one footer line, in place of the reminders that carried its facts. An
	 * honest partly_done or not_done claimed no more than the facts allow, so it gets no line.
	 */
	const announceAssessment = (effects: ReadonlyArray<MiddlewareEffect>): void => {
		const sealed = state.turnSealedCompletion;
		if (!sealed?.declared || sealed.claimed !== "done") return;
		if (sealed.assessed === "done") {
			if (sealed.facts.includes("no_checks_declared"))
				deps.emitFooterNotice("info", COMPLETION_FACT_NOTES.no_checks_declared, "finish.no-checks");
			return;
		}
		const noteOf = (fact: CompletionFact): string => {
			for (const effect of effects)
				if (effect.kind === "request_continuation" && effect.fact === fact && effect.note) return effect.note;
			for (const effect of effects)
				if (effect.kind === "inject_reminder" && effect.fact === fact && effect.retired)
					return retiredChecksNote(effect.retired);
			return COMPLETION_FACT_NOTES[fact];
		};
		// Only the agent closes its board rows (`/tasks` shows them), so the operator learns what to ask it for.
		const withRemedy = (fact: CompletionFact): string =>
			fact === "open_task" ? `${noteOf(fact)} (ask the agent to mark them done or dropped)` : noteOf(fact);
		const open = [...new Set(sealed.facts.map(withRemedy))].join("; ");
		deps.emitFooterNotice(
			"warning",
			`declared done, assessed ${sealed.assessed.replace("_", " ")}: ${open}`,
			"finish.assessed",
		);
	};

	const notifyOperator = (message: string, key: string): void => {
		// `notify_operator` is the operator-only advisory channel. A tip is not part
		// of the work, so it takes the footer's fading slot instead of a callout in
		// the transcript, and the rule's own `[tip]` label becomes the line's lead.
		deps.emitFooterNotice("info", message.replace(/^\[tip\]\s*/u, "tip: "), key);
	};

	const applyRequestContinuation = (
		message: string,
		note?: string,
		reserved?: "verification",
		persisted = false,
		firingId?: string,
	): boolean => {
		if (!state.continuation.request(reserved)) {
			if (reserved === "verification") {
				deps.emitFooterNotice(
					"warning",
					"the change has no validation evidence and this prompt's verification nudge is spent; it is recorded unverified",
					"nudge.verification.spent",
				);
				return false;
			}
			// One continuation per user prompt, and that cap is all this branch
			// knows. It cannot tell whether the model stalled, answered, or was
			// carried here by a second producer entirely, so it reports the cap and
			// leaves any claim about a stall to the watchdog that measures one.
			deps.emitFooterNotice("warning", "turn still has open work; this turn's nudge is spent", "nudge.continuation.spent");
			return false;
		}
		const buffered = bufferReminder(message, "info", false, undefined, firingId);
		// The nudge reaches the model as context inside the run, never as a
		// persisted operator turn, so the ledger keeps it for inspection only. A
		// paired reminder with the same text already keeps it there, once (XR-8).
		if (!persisted) appendMiddlewareReminderEntry(message, "info", "reminder", false, firingId);
		// The producer's own note says what was nudged. An empty note is the plan
		// close, whose "Carry out this plan?" card is already the announcement.
		if (note === "") return buffered;
		deps.emitFooterNotice(
			"info",
			note === undefined ? "nudged the model to continue" : `nudged the model to continue: ${note}`,
			"nudge.continuation.sent",
		);
		return buffered;
	};

	return {
		appendMiddlewareReminderEntry,
		applyTurnEndReminder,
		pairedReminderPersists,
		announceAssessment,
		notifyOperator,
		applyRequestContinuation,
	};
}
