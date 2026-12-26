// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatCount, formatElapsed, wallClockLocal } from "../core/format-time.js";
/** The receipt row under a finished turn: outcome, duration, spend, cache and worker facts. */
import { renderCalls } from "../core/telemetry/render.js";
import { visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { turnNoAnswerSentence, writtenCallsFact } from "../session-control/chat-loop/messages.js";
import { coldReasonList } from "../session-control/cold-reasons.js";
import { AMBER_WARN, dimText, GREEN_OK, hangProseLines, PROSE_GUTTER_WIDTH, RED_CRIT, RESET } from "./chat-ink.js";
import { type ChatPanelTurnUsage, reasoningFromTurnUsage } from "./chat-transcript-model.js";
import { MOTION_BASE_MS, tuiMotionAllowed } from "./motion.js";
import {
	GLYPH,
	hasTruecolorMotionPalette,
	joinFacts,
	paintRoleTransition,
	pancodeTheme,
	releaseSpaces,
} from "./theme/index.js";
import { modelNickname } from "./theme/labels.js";
import type { TranscriptDetailPolicy } from "./transcript-detail.js";
import { turnWorkersFact } from "./turn-spend.js";

/** True while a live turn's receipt glyph is within its one-shot 220 ms OKLCH settle window. */
export function isReceiptSettling(usage: ChatPanelTurnUsage | undefined, nowMs: number): boolean {
	if (
		usage === undefined ||
		usage.replayed === true ||
		usage.endedAtMs === undefined ||
		!tuiMotionAllowed() ||
		!hasTruecolorMotionPalette(pancodeTheme())
	) {
		return false;
	}
	const elapsed = nowMs - usage.endedAtMs;
	if (elapsed < 0 || elapsed >= MOTION_BASE_MS) return false;
	const outcome = receiptOutcome(usage);
	return outcome !== "Cancelled" && outcome !== TURN_ENDED;
}

/** A turn that ended before its workers or background commands did has ended, but its work was not done then. */
const receiptOutcome = (usage: ChatPanelTurnUsage): string => {
	const outcome = usage.outcome ?? "Done";
	return outcome === "Done" && (usage.workers !== undefined || usage.commandsLeft !== undefined) ? TURN_ENDED : outcome;
};

/**
 * `in` is the sum of every model call the turn made, not the size of one
 * prompt. A long agentic turn makes dozens of calls that each resend a growing
 * context, so the total runs far past the model's context window and reads as
 * one impossible request unless the call count is beside it. One live turn
 * reported 717676 input tokens against a 500k window; it was 65 calls of about
 * 11k, which the preceding one-call turns had already shown.
 */
export function renderTurnUsageLine(
	usage: ChatPanelTurnUsage,
	width: number,
	receipt: TranscriptDetailPolicy["receipt"],
	nowMs: number,
): string[] {
	const outcome = receiptOutcome(usage);
	// Every form leads with the outcome glyph and word; an operator's stop reads as one (`⊘ Stopped`).
	const word = outcome === "Cancelled" ? "Canceled" : outcome;
	// When the turn ended closes every receipt, after the outcome and duration a reader scans for first.
	const ended = usage.endedAtMs === undefined ? null : wallClockLocal(usage.endedAtMs, nowMs);
	const endedFact = ended === null ? [] : [ended];
	const settleProgress =
		isReceiptSettling(usage, nowMs) && usage.endedAtMs !== undefined ? (nowMs - usage.endedAtMs) / MOTION_BASE_MS : null;
	const glyph = receiptGlyph(outcome, settleProgress);
	const room = Math.max(1, width - PROSE_GUTTER_WIDTH);
	const callsNotRun = usage.ending?.kind === "call_not_run" ? writtenCallsFact(usage.ending.writtenTools) : null;
	const commandsLeft =
		usage.commandsLeft === undefined
			? null
			: `${usage.commandsLeft} ${usage.commandsLeft === 1 ? "command" : "commands"} left running`;
	// A turn with no answer states why at every tier: compact drops the spend, not this.
	const noAnswer =
		usage.ending?.kind === "no_answer"
			? hangProseLines(
					wrapTextWithAnsi(`${turnNoAnswerSentence(usage.ending)} Ask again, or /model switches route.`, room).map((row) =>
						dimText(releaseSpaces(row)),
					),
				)
			: [];
	// Reserve the whole clock before adding optional facts. If even the required facts overflow,
	// shorten the wait label first, then wrap at a fact boundary as in Detailed.
	const finish = (facts: string[]): string[] => {
		const all = [...facts, ...endedFact];
		const line = joinFacts(all);
		const fits = visibleWidth(line) <= room;
		// On a continuation, carry the last fact with the clock when the pair fits.
		if (!fits && ended !== null && facts.length > 1 && receipt !== "full") {
			const closing = joinFacts(all.slice(-2));
			if (visibleWidth(closing) <= room) all.splice(-2, 2, closing);
		}
		const rows = fits ? [releaseSpaces(line)] : factRows(all, room);
		const outcomeWord = releaseSpaces(facts[0] ?? "");
		const styled = rows.map((row, index) => {
			if (index === 0 && outcomeWord.length > 0) {
				if (row.startsWith(outcomeWord)) {
					const rest = row.slice(outcomeWord.length);
					return `${paintOutcomeWord(outcome, outcomeWord)}${rest.length > 0 ? dimText(rest) : ""}`;
				}
				if (outcomeWord.startsWith(row)) return paintOutcomeWord(outcome, row);
			}
			return dimText(row);
		});
		return [...hangProseLines(styled, glyph), ...noAnswer];
	};
	const briefFacts = (label: string): string[] => {
		const notes = [
			...[callsNotRun, commandsLeft].filter((fact): fact is string => fact !== null),
			...(receipt === "summary" && usage.promptRecall === true ? [PROMPT_RECALL_FACT] : []),
		];
		// Compact states the work alone.
		const duration = receiptDuration(usage).slice(0, receipt === "outcome" ? 1 : undefined);
		const facts = [label, ...duration, ...notes];
		if (duration.length < 2 || visibleWidth(joinFacts([...facts, ...endedFact])) <= room) return facts;
		return [label, ...receiptDuration(usage, true), ...notes];
	};
	const spend = usage.spend;
	const workersFact =
		usage.workers === undefined
			? null
			: turnWorkersFact(usage.workers, receipt === "outcome" ? undefined : spend?.workers);
	if (receipt === "outcome") return finish([...briefFacts(word), ...(workersFact === null ? [] : [workersFact])]);
	// A wait the provider asked for spends no retry, so the receipt keeps it apart: a count of them approached no limit.
	const retries =
		[
			usage.providerWaits ? `${usage.providerWaits} provider wait${usage.providerWaits === 1 ? "" : "s"}` : null,
			usage.retries ? `${usage.retries} ${usage.retries === 1 ? "retry" : "retries"}` : null,
		]
			.filter(Boolean)
			.join(", ") || null;
	const moved = usage.movedTo ? `moved to ${modelNickname(usage.movedTo)}` : null;
	if (receipt === "summary") {
		// The outcome, then how long and how many calls; a call count of one says nothing unless retries explain it.
		// Calls PanCode never sent are part of the count, so they are said inside it: `2 calls · 1 call never sent` read as
		// three calls.
		const unsent = spend?.neverSent ?? 0;
		const calls =
			spend?.calls != null && (spend.calls > 1 || retries !== null || moved !== null)
				? `${renderCalls(String(spend.calls), "call")}${unsent > 0 && spend.calls > unsent ? `, ${unsent} never sent` : ""}`
				: null;
		const coverageNote =
			unsent > 0 &&
			calls !== null &&
			spend?.calls != null &&
			spend.calls > unsent &&
			spend.coverageNote?.endsWith("never sent") === true
				? null
				: (spend?.coverageNote ?? null);
		// A call moved away from has no amounts of its own. The row states the answering call beside the move, and
		// Detailed keeps the sum.
		const stated = moved !== null ? spend?.answer : spend;
		// A narrow row loses the least useful facts whole, so it never ends on half an amount.
		const rowFacts = briefFacts(word);
		const callsFact =
			calls !== null || retries !== null || moved !== null ? [calls, retries, moved].filter(Boolean).join(", ") : null;
		// `in` is the uncached part, so the cached shares travel with the amounts: a narrow row that dropped them alone
		// read the uncached remainder as the whole prompt. Copilot reports most of a prompt as a cache write, which the row
		// states too (bt finding 6). A route that reports no cache states no cached share; Detailed and /usage keep that
		// unknown.
		const amountParts = [
			stated?.tokens ?? null,
			stated?.cached != null ? `cached ${stated.cached}` : null,
			stated?.cacheWritten !== undefined ? `cache write ${stated.cacheWritten}` : null,
		].filter((part): part is string => part !== null);
		const amounts = amountParts.join(RECEIPT_SEP) || null;
		// Keep the token amounts and their cache breakdown together or omit the group.
		// A bare call count yields to the amounts it qualifies. Separate worker spend ranks first.
		const ordered = [callsFact, coverageNote, amounts, workersFact === null ? null : (spend?.cost ?? null), workersFact];
		const rank = [...(retries === null && moved === null ? [2, 1, 0] : [0, 1, 2]), 3];
		const kept = new Set<number>();
		const fits = (index: number) => {
			const trial = ordered.filter((_, at) => at === index || kept.has(at)) as string[];
			return visibleWidth(joinFacts([...rowFacts, ...trial, ...endedFact])) <= room;
		};
		// How the workers stand is why the turn ended rather than finished, so only what they spent yields.
		if (usage.workers !== undefined) {
			if (!fits(4)) ordered[4] = turnWorkersFact(usage.workers, undefined);
			kept.add(4);
		}
		for (const index of rank) {
			if (ordered[index] == null) continue;
			if (fits(index)) kept.add(index);
		}
		rowFacts.push(...(ordered.filter((fact, at) => fact != null && kept.has(at)) as string[]));
		return finish(rowFacts);
	}
	const facts: string[] = [
		word,
		...[callsNotRun, commandsLeft, retries, moved].filter((fact): fact is string => fact !== null),
		...receiptDuration(usage),
	];
	// Detailed states what the turn spent, one fact per field, as the read model
	// folds the turn with its workers, so the line and the footer agree: the
	// calls it made, input and output tokens in the compact token format, what
	// the provider served from its prompt cache, the reasoning it reported (`≈`
	// when PanCode estimated it), and why the cache was expected to be cold when
	// nothing was reused. A field with nothing to say is left out, and with no
	// read model the line keeps only what the run itself knows. It wraps only
	// between facts, so no row ends inside one.
	if (usage.promptRecall === true) facts.push(PROMPT_RECALL_FACT);
	if (spend) {
		if (spend.firstToken !== undefined) facts.push(`first token ${spend.firstToken}`);
		if (spend.toolTime !== undefined) facts.push(`tools ${spend.toolTime}`);
		if (spend.admissionWait !== undefined) facts.push(`admission wait ${spend.admissionWait}`);
		if (spend.calls !== null && spend.calls > 1) facts.push(`${spend.calls} calls`);
		facts.push(`${spend.cacheRead === null ? "in" : "new in"} ${spend.input}`, `out ${spend.output}`);
		if (spend.cacheRead !== null) facts.push(`cached ${spend.cacheRead}`);
		if (spend.cacheWrite !== null) facts.push(`cache write ${spend.cacheWrite}`);
	}
	const reasoning = reasoningFromTurnUsage(usage);
	if (reasoning.tokens > 0 && reasoning.provenance !== "unmeasured") {
		facts.push(`reasoning ${reasoning.provenance === "provider" ? "" : GLYPH.estimate}${formatCount(reasoning.tokens)}`);
	}
	if (spend?.cost != null) facts.push(spend.cost);
	if (workersFact !== null) facts.push(workersFact);
	if (spend?.cacheRead == null && usage.coldReasons !== undefined && usage.coldReasons.length > 0) {
		facts.push(`prompt read again after ${coldReasonList(usage.coldReasons)}`);
	}
	// How many calls had no usage data closes the line once, after the figures it qualifies (F4).
	if (spend?.coverage) facts.push(spend.coverage);
	return finish(facts);
}

/**
 * Facts packed into rows of `room` cells, broken only at ` · `: a row never ends inside a fact or on a separator. A
 * fact wider than a whole row alone wraps at its own spaces, since nothing else can hold it.
 */
function factRows(facts: readonly string[], room: number): string[] {
	const rows: string[] = [];
	let row: string[] = [];
	for (const fact of facts) {
		if (row.length > 0 && visibleWidth(joinFacts([...row, fact])) > room) {
			rows.push(releaseSpaces(joinFacts(row)));
			row = [];
		}
		row.push(fact);
	}
	if (row.length > 0) rows.push(releaseSpaces(joinFacts(row)));
	return rows.flatMap((line) => (visibleWidth(line) > room ? wrapTextWithAnsi(line, room) : [line]));
}

/** A turn that waited on the operator states work and wait separately. */
function receiptDuration(usage: ChatPanelTurnUsage, shortWait = false): string[] {
	if (usage.elapsedMs === undefined) return [];
	const waited = usage.humanWaitMs ?? 0;
	if (waited < 1000) return [formatElapsed(usage.elapsedMs)];
	return [
		`${formatElapsed(Math.max(0, usage.elapsedMs - waited))} work`,
		`${formatElapsed(waited)} ${shortWait ? "wait" : "waiting on you"}`,
	];
}

/** The separator {@link joinFacts} draws, for facts a receipt joins before the row does. */
const RECEIPT_SEP = ` ${GLYPH.sep} `;

const PROMPT_RECALL_FACT = `${GLYPH.up} recalls your prompt`;

const TURN_ENDED = "Turn ended";

function paintOutcomeWord(outcome: string, text: string): string {
	const theme = pancodeTheme();
	if (outcome === "Done") return theme.fg("success", text);
	if (outcome === "Cancelled" || outcome === TURN_ENDED) return dimText(text);
	if (outcome === "Failed" || outcome === "No answer") return theme.style("error", text, { bold: true });
	return theme.style("warning", text, { bold: true });
}

function receiptGlyph(outcome: string, settleProgress: number | null): string {
	if (outcome === "Done") {
		if (settleProgress !== null)
			return `${paintRoleTransition(pancodeTheme(), GLYPH.ok, "wordmark", "success", settleProgress)} `;
		return `${GREEN_OK()}${GLYPH.ok}${RESET} `;
	}
	// Nothing went wrong, and the work is not done either: the dispatch mark says where it went.
	if (outcome === TURN_ENDED) return `${dimText(GLYPH.phaseDispatch)} `;
	if (outcome === "Failed" || outcome === "No answer") {
		if (settleProgress !== null)
			return `${paintRoleTransition(pancodeTheme(), GLYPH.error, "wordmark", "error", settleProgress)} `;
		return `${RED_CRIT()}${GLYPH.error}${RESET} `;
	}
	if (outcome === "Cancelled") return `${dimText(GLYPH.cancelled)} `;
	if (settleProgress !== null)
		return `${paintRoleTransition(pancodeTheme(), GLYPH.warn, "wordmark", "warning", settleProgress)} `;
	return `${AMBER_WARN()}${GLYPH.warn}${RESET} `;
}
