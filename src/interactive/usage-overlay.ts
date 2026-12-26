// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatElapsed } from "../core/format-time.js";
import { tierPolicy, tierRevision, type UsageSections } from "../core/presentation-tier.js";
import type { RunTelemetryV1 } from "../core/telemetry/dto.js";
import type { Quantity } from "../core/telemetry/dto-quantities.js";
import type { FactMetric } from "../core/telemetry/dto-refs.js";
import type { EconomyGroup, EconomyProjection } from "../core/telemetry/economy.js";
import type { AgentRole } from "../core/telemetry/enums.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { freshCachedTokens, renderCount, renderUpperBound } from "../core/telemetry/render.js";
import {
	creditCost,
	sessionUsageNotes as sessionTokenNotes,
	USAGE_NOT_MEASURED,
	usageCoverage,
	usageFigure,
	usageGap,
	usageLineFigure,
	usageSaysNothing,
	usageStillRunning,
	usageUnmeasured,
} from "../core/views/usage-words.js";
import { BLIND_RUNS_NOTE, blindRuns } from "../domains/agentives/index.js";
import { openRunRegistry } from "../domains/dispatch/state.js";
import type { VerifiedOutcomeCount } from "../domains/evidence/verified-outcomes.js";
import { createQuotaSummaryFeed } from "../domains/quota/summary-feed.js";
import type { RecallTelemetry, SessionEntry } from "../domains/session/index.js";
import { foldRecallTelemetry, formatRecallTelemetry, hasRecallTelemetry } from "../domains/session/index.js";
import type { GitChanges } from "../domains/session/workspace/git-probe.js";
import type { TelemetryView } from "../domains/telemetry/contract.js";
import { describePricedSpend, type TelemetryContract } from "../domains/telemetry/index.js";
import type { Component, OverlayHandle, TUI } from "../engine/tui.js";
import { matchesKey, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import { USAGE_TAB_NAMES, type UsageTab } from "../session-control/slash-command-types.js";
import {
	ACTIVITY_SPAN_DAYS,
	ACTIVITY_SPARK_WEEKS,
	bucketActivity,
	renderActivityHeatmap,
	weeklyActivity,
} from "./activity-view.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";
import { createLocalMachineSampler, type LocalMachineMetrics } from "./footer/system-metrics.js";
import { zipColumns } from "./footer/widgets.js";
import { type HealthDataOptions, healthData, healthLines } from "./health-overlay.js";
import {
	buildResponsiveHint,
	type GrowableBody,
	type RowBudgetedBody,
	showPancodeOverlayFrame,
} from "./overlay-frame.js";
import type { QuotaProviders, RecordedWorkerRun } from "./quota-view.js";
import {
	bindingQuotaWindow,
	bindingWindowPart,
	linkedQuotaAccounts,
	quotaMeter,
	renderQuotaAccounts,
	renderWorkerUsage,
} from "./quota-view.js";
import {
	factRows,
	GLYPH,
	heightClass,
	meter,
	type PancodeTheme,
	padAnsi,
	pancodeTheme,
	positionRow,
	sectionRule,
	sparkline,
	type Tone,
} from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { contributed, nonZero, positiveDuration, sessionTokenQuantity } from "./turn-spend.js";
import {
	economyEvidence,
	economyReceipt,
	NO_VERIFIED_OUTCOME,
	type ReceiptPart,
	sentCallCount,
	sessionVerifiedOutcomes,
	verifiedOutcomeWords,
} from "./usage-words.js";

/** Each agent role's share of the calls row, in the note column; a role added later still shows, under its own name. */
const ROLE_WORD: Readonly<Record<AgentRole, string>> = {
	main: "conversation",
	coordinator: "coordinator",
	worker: "workers",
	compaction: "compaction",
	memory: "memory",
	"system-one": "System One",
	prewarm: "pre-warms",
	keepalive: "keepalive",
	btw: "side questions",
	handoff: "handoffs",
	helper: "helpers",
	"safety-judge": "safety judge",
};
const NOT_AVAILABLE = "spend not available: this session has no telemetry read model";
const NOT_STARTED = "nothing recorded yet: the session starts with its first prompt";

/** Session timing breakdown from already-recorded telemetry quantities: settle, first token, overhead parts, admission wait. */
function sessionTimingRow(view: TelemetryView, session: ReturnType<TelemetryView["session"]>): FactRow | null {
	const settle = positiveDuration(sessionTokenQuantity(view, "settle"));
	const firstToken = positiveDuration(sessionTokenQuantity(view, "firstToken"));
	const admissionWait = positiveDuration(sessionTokenQuantity(view, "admissionWait"));
	const model = positiveDuration(session.overhead.model);
	const tool = positiveDuration(session.overhead.tool);
	const network = positiveDuration(session.overhead.network);
	const harness = positiveDuration(session.overhead.harness);
	const parts = [
		...(firstToken !== null ? [`first token ${firstToken}`] : []),
		...(model !== null ? [`model ${model}`] : []),
		...(tool !== null ? [`tools ${tool}`] : []),
		...(network !== null ? [`network ${network}`] : []),
		...(harness !== null ? [`harness ${harness}`] : []),
		...(admissionWait !== null ? [`admission wait ${admissionWait}`] : []),
	];
	const primary = settle ?? model;
	if (primary === null && parts.length === 0) return null;
	return figureRow("time", primary ?? GLYPH.none, parts.length > 0 ? parts.join(` ${GLYPH.sep} `) : undefined);
}

/** Per-model timing breakdown from already-recorded telemetry quantities. */
function modelTimingRow(view: TelemetryView, modelKey: string): FactRow | null {
	const settle = positiveDuration(sessionTokenQuantity(view, "settle", modelKey));
	const firstToken = positiveDuration(sessionTokenQuantity(view, "firstToken", modelKey));
	const modelTime = positiveDuration(sessionTokenQuantity(view, "modelTime", modelKey));
	const admissionWait = positiveDuration(sessionTokenQuantity(view, "admissionWait", modelKey));
	const primary = settle ?? modelTime;
	const parts = [
		...(firstToken !== null ? [`first token ${firstToken}`] : []),
		...(settle !== null && modelTime !== null ? [`streaming ${modelTime}`] : []),
		...(admissionWait !== null ? [`admission wait ${admissionWait}`] : []),
	];
	if (primary === null && parts.length === 0) return null;
	return figureRow("time", primary ?? GLYPH.none, parts.length > 0 ? parts.join(` ${GLYPH.sep} `) : undefined);
}

/**
 * This tally sums what providers reported and never estimates, while the chat
 * panel falls back to estimating from the reasoning text a turn displayed. On a
 * model that reports nothing the two disagree by construction, so the row says
 * which of the two it is rather than leaving a footer reading `r≈900` beside an
 * overlay reading `reasoning 0`.
 */
const REASONING_NOTE = "provider-reported only";

/** One fact: its label, the figure for the number column, and a note for the third column. */
type FactRow = readonly [string, string, string?];

/** A figure no wider than this sits in the number column; a longer value is read in the note column instead. */
const VALUE_MAX = 12;
const NOTE_GAP = 3;
/** Under this many cells a note column would hold a word or two, so notes take the row under their figure. */
const NOTE_MIN = 16;
/** Where a fact's parts go: a figure stays in the number column, a word or a long value moves to the note column. */
function placeFact([key, value, note]: FactRow): { key: string; value: string; note: string } {
	const theme = pancodeTheme();
	const annotation = (text: string) => theme.fg("annotation", text);
	const text = stripTerminalSequences(value);
	// The number column holds figures and the dash; a word such as `unknown` is said in the note column.
	if (text.length > 0 && text !== GLYPH.none && !/\d/u.test(text))
		return { key, value: GLYPH.none, note: annotation(note ? `${text} ${GLYPH.sep} ${note}` : text) };
	return visibleWidth(value) <= VALUE_MAX
		? { key, value, note: note ? annotation(note) : "" }
		: { key, value: "", note: `${theme.fg("counter", value)}${note ? annotation(` ${GLYPH.sep} ${note}`) : ""}` };
}

/** The label and number columns several fact blocks share, so one tab's figures sit in one column. */
interface FactColumns {
	keyWidth: number;
	valueWidth: number;
}

function factColumns(entries: ReadonlyArray<FactRow>, contentWidth: number): FactColumns {
	const rows = entries.map(placeFact);
	return {
		keyWidth: Math.min(
			Math.max(0, ...rows.map((row) => visibleWidth(row.key))),
			Math.max(4, Math.floor(contentWidth * 0.4)),
		),
		valueWidth: Math.max(0, ...rows.map((row) => visibleWidth(row.value))),
	};
}

/**
 * Fact rows in three columns (7.8): labels left, every figure right-aligned in one column, every note starting in one
 * column and wrapping inside it. A word or a value too wide for the number column moves to the note column, so a
 * sentence never pushes the figures of its neighbours apart. Blocks of one tab pass the same `columns`. Under 32 cells
 * each label sits above its value.
 */
function kvBlock(
	entries: ReadonlyArray<FactRow>,
	contentWidth: number,
	columns: FactColumns = factColumns(entries, contentWidth),
): string[] {
	const theme = pancodeTheme();
	const counter = (value: string) => theme.fg("counter", value);
	if (contentWidth < 32)
		return entries.flatMap(([key, value, note]) => [
			...wrapTextWithAnsi(theme.fg("fieldName", key), contentWidth),
			...wrapTextWithAnsi(
				[value.length > 0 ? counter(value) : null, note ? theme.fg("annotation", note) : null]
					.filter((part) => part !== null)
					.join(" "),
				contentWidth,
			),
		]);
	const { keyWidth, valueWidth } = columns;
	const noteColumn = keyWidth + 2 + (valueWidth > 0 ? valueWidth + NOTE_GAP : 0);
	const stacked = contentWidth - noteColumn < NOTE_MIN;
	const noteIndent = stacked ? keyWidth + 2 : noteColumn;
	const noteRoom = Math.max(1, contentWidth - noteIndent);
	return entries.map(placeFact).flatMap((row) => {
		const lead = `${theme.fg("fieldName", padAnsi(row.key, keyWidth, GLYPH.ellipsis))}  ${
			valueWidth > 0 ? `${" ".repeat(valueWidth - visibleWidth(row.value))}${row.value ? counter(row.value) : ""}` : ""
		}`;
		const notes = row.note.length > 0 ? wrapTextWithAnsi(row.note, noteRoom) : [];
		const indent = " ".repeat(noteIndent);
		if (stacked || notes.length === 0) return [lead.trimEnd(), ...notes.map((line) => `${indent}${line}`)];
		const [first, ...rest] = notes;
		return [`${padAnsi(lead, noteColumn)}${first}`, ...rest.map((line) => `${indent}${line}`)];
	});
}

/** A titled rule whose meta drops before the title would be cut, so a narrow tab still names its block whole. */
function titledRule(contentWidth: number, label: string, meta: string): string {
	const fits = visibleWidth(label) + visibleWidth(meta) + 6 <= contentWidth;
	return sectionRule(pancodeTheme(), contentWidth, label, fits ? { meta } : {});
}

/** A figure for the number column; one nothing measured is the dash there and says `not measured` in the note. */
function figureRow(label: string, figure: string, note?: string): FactRow {
	if (figure === USAGE_NOT_MEASURED)
		return [label, GLYPH.none, note === undefined ? USAGE_NOT_MEASURED : `${USAGE_NOT_MEASURED} ${GLYPH.sep} ${note}`];
	return note === undefined ? [label, figure] : [label, figure, note];
}

const BARE_COUNT = /^[≥~]*\d[\d,]*$/u;

/**
 * A token display with its unit. The unit follows a bare count ("5,120 tokens"); a display that carries its own gap
 * clause ("≥5,120 (1 call unknown)") takes it as a label, since a unit after the clause misreads (#434).
 */
function tokensText(display: string): string {
	return BARE_COUNT.test(display) ? `${display} tokens` : `tokens: ${display}`;
}

/** Whole-session token rows, optionally for one model group; every value is the read model's own display. */
function tokenRows(view: TelemetryView, model: string | undefined, sections: UsageSections): FactRow[] {
	// Each row is the figure alone; the coverage row above the table says once how many calls reported nothing (F4).
	// One mark at most: `≥~27,252` stacked two qualifiers; the usage data row says once which calls PanCode estimated.
	const quantity = (metric: FactMetric) => sessionTokenQuantity(view, metric, model);
	const display = (metric: FactMetric) => usageLineFigure(quantity(metric));
	if (sections === "totals") return [figureRow("processed", display("total"), "tokens")];
	// `processed` counts the cache write, so Standard shows it whenever it is not zero, as the exit summary does.
	const cacheWrite = sections === "provenance" || nonZero(quantity("cacheWrite"));
	return [
		figureRow("input", display("input")),
		figureRow("output", display("output")),
		figureRow("cache read", display("cacheRead")),
		...(sections === "provenance" ? [figureRow("reasoning", display("reasoning"), REASONING_NOTE)] : []),
		...(cacheWrite ? [figureRow("cache write", display("cacheWrite"))] : []),
		figureRow("processed", display("total"), "tokens"),
	];
}

/**
 * What the session's token figures leave out, in the exit card's words. `1 of 2 calls had no usage data` counted a
 * missing cache-read figure as a call and a never-sent call as a second one, beside a receipt that measured the turn.
 */
function sessionUsageNotes(view: TelemetryView): string[] {
	return sessionTokenNotes(
		{
			input: sessionTokenQuantity(view, "input"),
			output: sessionTokenQuantity(view, "output"),
			cacheRead: sessionTokenQuantity(view, "cacheRead"),
			cacheWrite: sessionTokenQuantity(view, "cacheWrite"),
			reasoning: sessionTokenQuantity(view, "reasoning"),
			total: sessionTokenQuantity(view, "total"),
		},
		callsStillRunning(view),
	);
}

/** When this process started, as the journal writes times: every attempt it began after this, it also settles. */
const PROCESS_STARTED_AT = new Date(Date.now() - Math.round(process.uptime() * 1000)).toISOString();

/**
 * The session's own calls still out on the wire. This process settles every attempt it starts, so an unsettled one it
 * began is in flight; one an earlier process began and never settled is a call with no usage data. `/usage` opened
 * during a wait counted the waiting call as one that had no usage data.
 */
function callsStillRunning(view: TelemetryView): number {
	try {
		return view.calls({ dispositions: ["incomplete"], from: PROCESS_STARTED_AT }).matched;
	} catch {
		// A read model that cannot list calls leaves every gap as the read model counts it.
		return 0;
	}
}

/**
 * The calls row as the exit card counts them: the ones that went out, then in its note each role's share (from the
 * breakdown tier) and the attempts that never left. A role whose every step was skipped reads `memory 0 (8 never
 * sent)` rather than eight model calls nobody made.
 */
function callRow(
	view: TelemetryView,
	groups: ReadonlyArray<{ key: string; calls: Quantity }>,
	sections: UsageSections,
): FactRow {
	const word = (key: string): string => ROLE_WORD[key as AgentRole] ?? key;
	const breakdown = sections !== "totals";
	const total = sentCallCount(view);
	const row = (value: string, parts: readonly string[]): FactRow =>
		parts.length === 0 ? ["calls", value] : ["calls", value, parts.join(` ${GLYPH.sep} `)];
	if (Number.isNaN(total))
		return row(
			view.cost("role").total.calls.display,
			breakdown ? groups.map((group) => `${word(group.key)} ${group.calls.display}`) : [],
		);
	const unsent = (all: Quantity, sent: number): number => {
		const known = factKnownValue(all.fact);
		return Number.isFinite(known) ? Math.max(0, known - sent) : 0;
	};
	const count = (value: number) => value.toLocaleString("en-US");
	const roles = breakdown
		? groups.map((group) => {
				const sent = sentCallCount(view, { roles: [group.key as AgentRole] });
				const left = unsent(group.calls, sent);
				return `${word(group.key)} ${count(sent)}${left > 0 ? ` (${count(left)} never sent)` : ""}`;
			})
		: [];
	const left = unsent(view.cost("role").total.calls, total);
	return row(count(total), [...roles, ...(left > 0 ? [`${count(left)} more never sent`] : [])]);
}

interface PremiumBucket {
	billed: number;
	measured: number;
	sum: number;
	unknown: number;
}

function formatPremiumBucket(bucket: PremiumBucket): string | null {
	if (bucket.billed === 0) return null;
	if (bucket.measured === 0) return "unknown";
	const shown = Number(bucket.sum.toFixed(2)).toLocaleString("en-US");
	return bucket.unknown > 0 ? `at least ${shown} (${bucket.unknown} unknown)` : shown;
}

/**
 * Sum recorded Copilot / seat-billed premium requests for the whole session and per `connection/model` key
 * from the telemetry read model's settled calls. Null when no call journaled seat billing.
 */
function summarizePremiumRequests(view: TelemetryView): { session: string | null; byModel: Map<string, string> } {
	const total: PremiumBucket = { billed: 0, measured: 0, sum: 0, unknown: 0 };
	const models = new Map<string, PremiumBucket>();
	try {
		for (const call of view.calls().calls) {
			if (call.billing === null) continue;
			const reported = call.connection.reportedModel.fact;
			const model = reported.kind === "measured" ? reported.value : call.connection.requestedModel;
			const key = `${call.connection.connectionId}/${model}`;
			let bucket = models.get(key);
			if (bucket === undefined) {
				bucket = { billed: 0, measured: 0, sum: 0, unknown: 0 };
				models.set(key, bucket);
			}
			const fact = call.billing.premiumRequests.fact;
			for (const target of [total, bucket]) {
				target.billed += 1;
				if (fact.kind === "measured") {
					target.measured += 1;
					target.sum += fact.value;
				} else {
					target.unknown += 1;
				}
			}
		}
	} catch {
		return { session: null, byModel: new Map() };
	}
	const byModel = new Map<string, string>();
	for (const [key, bucket] of models.entries()) {
		const formatted = formatPremiumBucket(bucket);
		if (formatted !== null) byModel.set(key, formatted);
	}
	return { session: formatPremiumBucket(total), byModel };
}

/**
 * The Session tab: every call this session paid for, across every branch, as the telemetry read model folds it
 * (#434 §11.3). Nothing here adds or subtracts; an unknown cache read reads `not measured`, never `0`. The totals show
 * at every tier, the breakdown rows from standard, the cache accounting and recall from detailed.
 */
function summaryRows(
	view: TelemetryView,
	recall: RecallTelemetry | null,
	verified: VerifiedOutcomeCount | null,
	sections: UsageSections,
	receipt: readonly ReceiptPart[] = [],
	credits: string | null = null,
): FactRow[] {
	const session = view.session();
	const premiumRequests = summarizePremiumRequests(view).session;
	const byRole = view.cost("role");
	const cache = view.cache();
	const neverSent = session.own.counts.dispositions.neverSent;
	const groups = [...byRole.groups].sort((a, b) =>
		a.key === "main" ? -1 : b.key === "main" ? 1 : a.key.localeCompare(b.key),
	);
	// A measured zero read is a cache that served nothing, which the rows say; only a session no call fed hides them.
	const cached = contributed(cache.cacheRead) || contributed(cache.cacheWrite) || contributed(cache.rePrefilled);
	const v = cache.verdicts;
	const usageNotes = sessionUsageNotes(view);
	const usd = byRole.total.usd;
	// A route that priced no USD but debited seat credits costs those credits; the receipt keeps its other parts.
	const creditFigure = !contributed(usd) || usageUnmeasured(usd) ? credits : null;
	const noteParts = creditFigure === null ? receipt : receipt.filter((part) => part.text !== creditFigure);
	const receiptNote = noteParts.length > 0 ? receiptText(noteParts) : undefined;
	const timingRow = sections !== "totals" ? sessionTimingRow(view, session) : null;
	return [
		callRow(view, groups, sections),
		...(timingRow !== null ? [timingRow] : []),
		...(sections !== "totals" ? [["harness overhead", usageFigure(session.overhead.share)] as const] : []),
		...(usageNotes.length > 0 ? [["usage data", "", usageNotes.join(` ${GLYPH.sep} `)] as const] : []),
		// The calls row carries its never-sent count; a separate row is needed only when it could not.
		...(nonZero(neverSent) && Number.isNaN(sentCallCount(view))
			? [["never sent", neverSent.display, neverSent.display === "1" ? "call" : "calls"] as const]
			: []),
		// The receipt is the cost's evidence in words, so it is the cost row's note.
		...(creditFigure !== null
			? [figureRow("cost", creditFigure, receiptNote)]
			: contributed(usd)
				? [figureRow("cost", usageUnmeasured(usd) ? USAGE_NOT_MEASURED : usd.display, receiptNote)]
				: receiptNote !== undefined
					? [["receipt", "", receiptNote] as const]
					: []),
		...(premiumRequests !== null ? [["premium requests", premiumRequests] as const] : []),
		...(verified !== null ? verifiedRows(view, verified) : []),
		...tokenRows(view, undefined, sections),
		...(cached && sections === "provenance"
			? [
					["uncached prefill", usageFigure(cache.uncachedPrefill)] as const,
					[
						"re-prefilled",
						renderUpperBound(cache.rePrefilled.fact, usageFigure(cache.rePrefilled)),
						`${cache.breaks.length} breaks`,
					] as const,
					["cache-break bill", renderUpperBound(cache.breakUsd.fact, usageFigure(cache.breakUsd))] as const,
					[
						"cache verdicts",
						`hot ${v.hot} ${GLYPH.sep} partial ${v.partial} ${GLYPH.sep} cold ${v.cold} ${GLYPH.sep} small ${v.small} ${GLYPH.sep} unknown ${v.unknown}`,
					] as const,
				]
			: []),
		// #422: a recalled body is written to the cache once and read on every later
		// request, the same as if it had never left; the tokens here are what the
		// model asked back, not the recall requests' own prefix reads.
		...(recall !== null && hasRecallTelemetry(recall)
			? [
					[
						"recalled into context",
						formatRecallTelemetry(recall),
						`estimate ${GLYPH.sep} excludes operator recalls`,
					] as const,
				]
			: []),
	];
}

/**
 * The session's verified outcomes and what each cost, beside the totals they divide. Cost per outcome is the cost row's
 * own mark, so an unpriced route reads `not measured` on both; with no outcome there is no per-outcome row at all.
 */
function verifiedRows(view: TelemetryView, outcomes: VerifiedOutcomeCount): FactRow[] {
	const words = verifiedOutcomeWords(view, outcomes);
	if (words.kind === "none") return [["verified outcomes", GLYPH.none, NO_VERIFIED_OUTCOME.replace(/^none /u, "")]];
	return [
		["verified outcomes", words.count, words.parts.join(` ${GLYPH.sep} `)],
		["tokens per outcome", words.tokens],
		["cost per outcome", words.cost],
	];
}

/** The receipt's parts on one line; a part with an unknown is drawn in the neutral unknown tone, never as a fault. */
function receiptText(parts: readonly ReceiptPart[]): string {
	const theme = pancodeTheme();
	return parts
		.map((part) => (part.unknown ? theme.fg("unknownValue", part.text) : part.text))
		.join(theme.fg("annotation", ` ${GLYPH.sep} `));
}

/**
 * When the session's API equivalent covers only some calls, name the unpriced
 * models and their share of session tokens (or calls when tokens are unknown).
 */
function unpricedModelsNote(view: TelemetryView, economy: EconomyProjection): string | null {
	const api = economy.total.apiEquivalent;
	if ("refused" in api) return null;
	if (api.sum.unknownCount === 0 || api.sum.coverage.measured + api.sum.coverage.estimated === 0) return null;
	const unpricedKeys = economy.groups.model
		.filter((group) => !("refused" in group.apiEquivalent) && group.apiEquivalent.sum.unknownCount > 0)
		.map((group) => group.key);
	if (unpricedKeys.length === 0) return null;
	const byModel = view.cost("model");
	const groupMap = new Map(byModel.groups.map((group) => [group.key, group]));
	const knownNumber = (quantity: Quantity | undefined): number => {
		if (quantity === undefined) return 0;
		const value = factKnownValue(quantity.fact);
		return Number.isFinite(value) && value > 0 ? value : 0;
	};
	const totalTokens = knownNumber(byModel.total.tokens);
	const totalCalls = knownNumber(byModel.total.calls);
	const basis: "tokens" | "calls" | null = totalTokens > 0 ? "tokens" : totalCalls > 0 ? "calls" : null;
	const denominator = basis === "tokens" ? totalTokens : totalCalls;
	const ranked = unpricedKeys
		.map((key) => {
			const group = groupMap.get(key);
			const numerator = basis === "tokens" ? knownNumber(group?.tokens) : knownNumber(group?.calls);
			const ratio = denominator > 0 ? numerator / denominator : 0;
			return { key, ratio };
		})
		.sort((a, b) => b.ratio - a.ratio || a.key.localeCompare(b.key));
	const formatShare = (ratio: number): string => {
		if (basis === null || ratio <= 0) return "";
		const pct = Math.round(ratio * 100);
		return pct === 0 ? ` (<1% of ${basis})` : ` (${pct}% of ${basis})`;
	};
	const shown = ranked.slice(0, 3).map((entry) => `${entry.key}${formatShare(entry.ratio)}`);
	const more = ranked.length > shown.length ? `, +${ranked.length - shown.length} more` : "";
	return `unpriced: ${shown.join(", ")}${more}`;
}

/**
 * The session's receipt with the binding window of the quota accounts its calls draw on, linked by the calls' runtimes
 * and connections, when any is linked.
 */
function sessionReceipt(
	economy: SessionEconomy,
	quota: QuotaProviders,
	now: number,
	unpricedNote: string | null = null,
): ReceiptPart[] {
	const binding = bindingQuotaWindow(
		linkedQuotaAccounts(quota, {
			runtimeIds: economy.runtimeIds,
			connectionIds: economy.projection.groups.connection.map((group) => group.key),
		}),
	);
	const parts = economyReceipt(economy.projection.total, binding === null ? null : bindingWindowPart(binding, now));
	if (unpricedNote === null) return parts;
	return parts.map((part) =>
		part.text.startsWith("API equiv ") ? { ...part, text: `${part.text} (${unpricedNote})` } : part,
	);
}

/** The receipt's evidence, expanded under the Session tab; a value with an unknown keeps the neutral tone. */
function evidenceRows(economy: EconomyProjection, unpricedNote: string | null = null): FactRow[] {
	const theme = pancodeTheme();
	return economyEvidence(economy, "session").map(([label, value, note, unknown]) => {
		const shown = unknown ? theme.fg("unknownValue", value) : value;
		const fullNote =
			label === "API equivalent" && unpricedNote !== null
				? note === undefined
					? unpricedNote
					: `${note} ${GLYPH.sep} ${unpricedNote}`
				: note;
		return fullNote === undefined ? ([label, shown] as const) : ([label, shown, fullNote] as const);
	});
}

/**
 * The Session tab's facts under its titled rule, and the receipt's evidence under its own when shown. The two blocks
 * share their label and number columns, so every figure of the tab ends in one column and every note starts in one.
 */
function sessionLines(rows: readonly FactRow[], evidence: readonly FactRow[], contentWidth: number): string[] {
	const theme = pancodeTheme();
	const columns = factColumns([...rows, ...evidence], contentWidth);
	return [
		...kvBlock(rows, contentWidth, columns),
		...(evidence.length > 0
			? ["", sectionRule(theme, contentWidth, "Receipt evidence"), ...kvBlock(evidence, contentWidth, columns)]
			: []),
	];
}

function pricedSpendLines(view: TelemetryView | null, contentWidth: number, blind: boolean): string[] {
	const theme = pancodeTheme();
	const header = sectionRule(theme, contentWidth, "Priced spend", { meta: "toward safety.limits.sessionCostUsd" });
	if (!view?.pricedSpendRows) {
		return ["", header, theme.fg("annotation", "Spend detail unavailable")];
	}
	if (blind) return ["", header, theme.fg("annotation", BLIND_RUNS_NOTE)];
	const lines = describePricedSpend(view);
	if (lines.length === 0) {
		return ["", header, theme.fg("annotation", "No priced calls recorded")];
	}
	return [
		"",
		header,
		...lines.flatMap((line) =>
			wrapTextWithAnsi(line.startsWith("Spend detail incomplete:") ? theme.fg("annotation", line) : line, contentWidth),
		),
	];
}

/**
 * The funding pools this session's calls drew on, beside the account limits: each pool's extra cost and API
 * equivalent. A session's projection carries no declared fee, which belongs to its pool's period; any it does carry
 * is listed once per period.
 */
function poolLines(economy: EconomyProjection, contentWidth: number): string[] {
	const theme = pancodeTheme();
	const pools = economy.groups.pool;
	if (pools.length === 0) return [];
	return [
		"",
		sectionRule(theme, contentWidth, "Funding pools", { meta: "this session" }),
		...wrapTextWithAnsi(
			theme.fg("annotation", "Declared fees belong to their period, not a session: pancode usage report."),
			contentWidth,
		),
		...kvBlock(
			pools.flatMap((pool) => [
				pool.contributions > 0
					? ([`pool ${pool.key}`, pool.display.extra, pool.display.apiEquivalent] as const)
					: ([`pool ${pool.key}`, theme.fg("annotation", "no calls this session")] as const),
				...pool.periods.flatMap((period) =>
					period.fees.map(
						(fee) =>
							[
								"  fee",
								fee.display,
								`from ${fee.period.start.slice(0, 10)} ${GLYPH.sep} paid by ${fee.payer} ${GLYPH.sep} once per period`,
							] as const,
					),
				),
			]),
			contentWidth,
		),
	];
}

/** The Models tab: one block per `connection/model`, the reported model where the provider named one. */
function modelLines(
	view: TelemetryView,
	contentWidth: number,
	sections: UsageSections,
	economies: readonly EconomyGroup[],
	blind: boolean,
): string[] {
	const theme = pancodeTheme();
	// Before an arena's vote a model a worker ran on is left out whole: its figures would say which coder it was.
	const groups = view
		.cost("model")
		.groups.filter((group) => !blind || group.audience === null || !contributed(group.audience.worker.calls));
	if (groups.length === 0) return [theme.fg("menuDescription", "no model calls recorded for this session")];
	const premiumByModel = summarizePremiumRequests(view).byModel;
	const lines: string[] = [];
	for (const [index, group] of groups.entries()) {
		if (index > 0) lines.push("");
		lines.push(theme.style("modelIdentity", group.key, { bold: true }));
		const economy = economies.find((candidate) => candidate.key === group.key);
		const credits =
			economy !== undefined && (!contributed(group.usd) || usageUnmeasured(group.usd)) ? creditCost(economy) : null;
		const premium = premiumByModel.get(group.key) ?? null;
		const modelTiming = sections !== "totals" ? modelTimingRow(view, group.key) : null;
		lines.push(
			...kvBlock(
				[
					["model calls", group.calls.display],
					...(modelTiming !== null ? [modelTiming] : []),
					...(credits !== null
						? [figureRow("cost", credits)]
						: contributed(group.usd)
							? [figureRow("cost", usageUnmeasured(group.usd) ? USAGE_NOT_MEASURED : group.usd.display)]
							: []),
					...(premium !== null ? [["premium requests", premium] as const] : []),
					...tokenRows(view, group.key, sections),
				],
				contentWidth,
			),
		);
	}
	return lines;
}

/** What the overlay reads: the live view, and the ledger's recall fold, re-read on updates rather than per frame. */
interface UsageData {
	view: TelemetryView | null;
	/** Why `view` is null: no read model at all, or no session for it to read yet. */
	missing: string;
	recall: RecallTelemetry | null;
	/** The session's verified outcomes, re-read with the recall fold rather than per frame; null without a ledger. */
	verified: VerifiedOutcomeCount | null;
	/** The session's economics folded once (token economy S10), re-read when the view changes; null without a view. */
	economy: SessionEconomy | null;
}

/** The session's folded economics and the runtimes its calls ran on, which link its quota accounts. */
interface SessionEconomy {
	projection: EconomyProjection;
	runtimeIds: readonly string[];
}

interface OpenUsageOverlayOptions {
	getDispatchRows?: () => ReadonlyArray<DispatchBoardRow>;
	/** Session ledger, read on every render so newly settled and branched calls appear. */
	getSessionEntries?: () => ReadonlyArray<SessionEntry>;
	/** Sessions of this workspace, for the activity graph. Read once on open. */
	listSessions?: () => ReadonlyArray<{ createdAt?: string; lastActivityAt?: string; messageCount?: number }>;
	/** Working-tree changes; null until the probe lands or when there is no repository. */
	getChanges?: () => GitChanges | null;
	/** ISO instant this session began, for the elapsed time. */
	sessionStartedAt?: string | null;
	now?: () => number;
	/** The tab it opens on; Activity when absent. */
	tab?: UsageTab;
	/** Route and System One state for the Health tab, read live on each frame. */
	health?: HealthDataOptions;
}

/**
 * The glance tab's Session row: how long the session has run, what is known, then what is not, said once. It used to
 * read `not measured · tokens: not measured (18s)`, which named the gap twice and left the elapsed time unexplained.
 * A total nothing measured, or only a lower bound of zero, is not a figure, so it joins the unknown clause with the
 * calls that had no usage data, in the words every usage surface uses.
 */
function sessionValue(view: TelemetryView, elapsed: string | null, credits: string | null): string {
	const theme = pancodeTheme();
	const totals = view.session().totals;
	const tokenFigure = usageLineFigure(totals.tokens);
	const tokensKnown = !usageSaysNothing(tokenFigure);
	const usdKnown = contributed(totals.usd) && !usageUnmeasured(totals.usd);
	// A route that priced no USD but debited seat credits costs those credits, not `cost not measured`.
	const cost = usdKnown ? totals.usd.display : credits;
	const costShown = contributed(totals.usd) || cost !== null;
	const cacheRead = sessionTokenQuantity(view, "cacheRead");
	const split = cacheRead === null ? null : freshCachedTokens(totals.tokens.fact, cacheRead.fact);
	const tokens =
		split !== null
			? `${renderCount(split.fresh)} fresh + ${renderCount(split.cached)} cached tokens`
			: tokensKnown
				? tokensText(tokenFigure)
				: null;
	const known = [cost, tokens].filter((part) => part !== null);
	const unknown = [tokensKnown ? null : "tokens", costShown && cost === null ? "cost" : null].filter(
		(part) => part !== null,
	);
	const running = callsStillRunning(view);
	const missing = usageCoverage(Math.max(0, usageGap(totals.tokens) - running));
	const why = tokensKnown
		? null
		: [missing, running > 0 ? usageStillRunning(running) : null].filter((part) => part !== null).join(", ") || null;
	// Figures a running call will still report are not unmeasured yet, only not in.
	const pending = running > 0 && missing === null;
	const gap =
		unknown.length > 0
			? `${unknown.join(" and ")} ${pending ? "not reported yet" : USAGE_NOT_MEASURED}${why === null ? "" : ` (${why})`}`
			: null;
	return [
		...(elapsed === null ? [] : [theme.fg("annotation", elapsed)]),
		...known.map((part) => theme.fg("counter", part)),
		...(gap === null ? [] : [theme.fg("annotation", gap)]),
	].join(theme.fg("annotation", ` ${GLYPH.sep} `));
}

/**
 * The glance tab: the activity graph, then the four facts an operator asks for before any table, each `label  value`
 * on one column so the eye reads down the labels. The graph is a 26-week sparkline from the breakdown tier, and the
 * full heatmap only with provenance on a terminal of the H3 class or taller.
 */
function renderActivity(
	days: ReadonlyMap<string, number>,
	sessions: number,
	data: UsageData,
	quota: QuotaProviders,
	changes: GitChanges | null,
	startedAt: string | null,
	now: number,
	contentWidth: number,
	sections: UsageSections,
	terminalRows: number,
): string[] {
	const theme = pancodeTheme();
	const sparkLabel = `${ACTIVITY_SPARK_WEEKS} weeks`;
	const labelWidth = Math.max(visibleWidth(sparkLabel), visibleWidth("receipt")) + 2;
	// A value that wraps continues under its own column, not under the label, so a narrow Session row still reads
	// as one row.
	const row = (name: string, value: string): string[] =>
		contentWidth < 32
			? kvBlock([[name, value]], contentWidth)
			: wrapTextWithAnsi(value, Math.max(1, contentWidth - labelWidth)).map(
					(line, index) =>
						`${index === 0 ? padAnsi(theme.fg("fieldName", name), labelWidth) : " ".repeat(labelWidth)}${line}`,
				);
	const workspace = `${sessions} session${sessions === 1 ? "" : "s"} in this workspace`;
	const tall = heightClass(terminalRows) === "H3" || heightClass(terminalRows) === "H4";
	const lines: string[] = [];
	if (sections === "provenance" && tall)
		lines.push(
			...renderActivityHeatmap(days, now, contentWidth, `last ${ACTIVITY_SPAN_DAYS} days ${GLYPH.sep} ${workspace}`),
			"",
		);
	else if (sections !== "totals") {
		const cells = Math.max(1, Math.min(ACTIVITY_SPARK_WEEKS, contentWidth - labelWidth));
		lines.push(
			...row(sparkLabel, `${sparkline(theme, weeklyActivity(days, now), cells)}  ${theme.fg("annotation", workspace)}`),
		);
	}
	const changesValue =
		changes === null
			? theme.fg("annotation", "not observed")
			: `${theme.fg("success", `+${changes.insertions}`)} ${theme.fg("error", `-${changes.deletions}`)} ${theme.fg("annotation", `${GLYPH.sep} ${changes.files} file${changes.files === 1 ? "" : "s"}`)}`;
	lines.push(...row("changes", changesValue));
	const started = startedAt ? Date.parse(startedAt) : Number.NaN;
	const elapsed = Number.isFinite(started) ? `${formatElapsed(Math.max(0, now - started))} so far` : null;
	const view = data.view;
	if (!view)
		lines.push(
			...row(
				"session",
				theme.fg("annotation", [elapsed, data.missing].filter((part) => part !== null).join(` ${GLYPH.sep} `)),
			),
		);
	else {
		lines.push(
			...row("session", sessionValue(view, elapsed, data.economy ? creditCost(data.economy.projection.total) : null)),
		);
		// A token total nothing measured already says why on the session row, so its coverage is not said again here.
		const tokens = view.session().totals.tokens;
		const tokenCoverage = usageSaysNothing(usageFigure(tokens)) ? [] : sessionUsageNotes(view);
		const neverSent = view.session().own.counts.dispositions.neverSent;
		const usage = [
			...tokenCoverage,
			nonZero(neverSent) ? `${neverSent.display} ${neverSent.display === "1" ? "call" : "calls"} never sent` : null,
		].filter((part) => part !== null);
		if (usage.length > 0) lines.push(...row("usage", theme.fg("annotation", usage.join(` ${GLYPH.sep} `))));
	}
	// The window that binds first, the fullest one, not whichever account happened to be listed first.
	const window = bindingQuotaWindow(quota);
	if (window) {
		const meter =
			window.pct !== null && sections !== "totals"
				? `${quotaMeter(Math.min(100, window.pct), Math.min(28, Math.max(1, contentWidth - 30)), window.severity)} `
				: "";
		lines.push(
			...row(
				"plan",
				`${meter}${window.used} used ${theme.fg("annotation", `${GLYPH.sep} ${window.stale ? `STALE ${GLYPH.sep} ` : ""}${window.provider} ${window.window}`)}`,
			),
		);
	} else lines.push(...row("plan", theme.fg("annotation", "no subscription window reported")));
	// The plan row above names the binding window, so the receipt here starts at the extra cost.
	const receipt = data.economy ? economyReceipt(data.economy.projection.total, null) : [];
	if (receipt.length > 0) lines.push(...row("receipt", receiptText(receipt)));
	return lines;
}

interface RecordedRuns {
	runs: ReadonlyArray<RecordedWorkerRun>;
	/** An arena's coders ran in this session and are left out until the vote. */
	blind: boolean;
}

/**
 * The runs a session's telemetry references, newest first, read once per view. `view.run` reads and verifies the run's
 * scope files synchronously, so a settled run, whose rendered facts no later record changes, is read only once.
 */
function recordedRunReader(): (view: TelemetryView | null) => RecordedRuns {
	const settled = new Map<string, RunTelemetryV1>();
	let latest: (RecordedRuns & { view: TelemetryView }) | null = null;
	return (view) => {
		if (!view) return { runs: [], blind: false };
		if (latest?.view === view) return latest;
		const names = blindRuns(() => openRunRegistry().list());
		const all = view.runs();
		const rows = all
			.filter((row) => !names.has(row.runId))
			.sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? ""));
		const runs = rows.flatMap((row) => {
			const run = settled.get(row.runId) ?? view.run(row.runId);
			if (!run) return [];
			if (run.settled) settled.set(row.runId, run);
			return [{ run, enqueued: run.settled ? null : view.runEnqueued(row.runId) }];
		});
		latest = { view, runs, blind: rows.length < all.length };
		return latest;
	};
}

/** Each run's seat credits, folded once per view, the Workers tab's cost where a route priced no USD. */
function runCreditReader(): (view: TelemetryView | null) => (runId: string) => string | null {
	let latest: { view: TelemetryView; credits: Map<string, string | null> } | null = null;
	return (view) => {
		if (!view) return () => null;
		if (latest?.view !== view) latest = { view, credits: new Map() };
		const credits = latest.credits;
		return (runId) => {
			if (!credits.has(runId)) credits.set(runId, creditCost(view.economy({ runId }).total));
			return credits.get(runId) ?? null;
		};
	};
}

const USAGE_TABS = ["Activity", "Accounts", "Session", "Models", "Workers", "Health"] as const;

/**
 * One-row tab strip for `/usage`: keeps all six fixed-gutter tabs when they fit on one row, and otherwise collapses to
 * one compact active-tab row (`❯ 3/6 Session  ←→`), degrading through arrows -> elided name -> cursor+fraction -> index.
 */
function renderUsageTabRow(theme: PancodeTheme, tab: number, contentWidth: number): string {
	const fullPlainWidth =
		USAGE_TABS.reduce((sum, name, index) => sum + visibleWidth(`${GLYPH.cursor} ${index + 1} ${name}`), 0) +
		(USAGE_TABS.length - 1);
	if (fullPlainWidth <= contentWidth) {
		return USAGE_TABS.map((name, index) =>
			index === tab
				? theme.style("selectedOption", `${GLYPH.cursor} ${index + 1} ${name}`, { bold: true })
				: theme.fg("menuOption", `  ${index + 1} ${name}`),
		).join(" ");
	}
	const position = `${tab + 1}/${USAGE_TABS.length}`;
	const name = USAGE_TABS[tab] ?? "";
	const lead = `${GLYPH.cursor} ${position}`;
	const fullLabel = `${lead} ${name}`;
	const fullLabelWidth = visibleWidth(fullLabel);
	const arrows = GLYPH.leftRight;
	if (fullLabelWidth + 2 + visibleWidth(arrows) <= contentWidth) {
		return `${theme.style("selectedOption", fullLabel, { bold: true })}  ${theme.fg("keyboardHint", arrows)}`;
	}
	if (fullLabelWidth <= contentWidth) {
		return theme.style("selectedOption", fullLabel, { bold: true });
	}
	const leadWidth = visibleWidth(lead);
	const nameRoom = contentWidth - leadWidth - 1;
	const ellipsisWidth = visibleWidth(GLYPH.ellipsis);
	if (nameRoom >= ellipsisWidth + 1) {
		const elided = truncateToWidth(name, nameRoom, GLYPH.ellipsis, false);
		return theme.style("selectedOption", `${lead} ${elided}`, { bold: true });
	}
	if (leadWidth <= contentWidth) {
		return theme.style("selectedOption", lead, { bold: true });
	}
	const indexText = String(tab + 1);
	return theme.style(
		"selectedOption",
		visibleWidth(indexText) <= contentWidth ? indexText : truncateToWidth(indexText, contentWidth, "", false),
		{ bold: true },
	);
}

class UsageOverlayBody implements Component, RowBudgetedBody, GrowableBody {
	tab = 0;
	/** The Session tab shows the receipt's evidence; `e` toggles it, and Detailed opens with it shown. */
	evidence: boolean | null = null;
	private offsets = [0, 0, 0, 0, 0, 0];
	private height = 20;
	private pageHeight = 16;
	private lineCount = 0;
	private readonly recordedRuns = recordedRunReader();
	private readonly runCredits = runCreditReader();
	private tabRowMemo: { key: string; theme: PancodeTheme; line: string } | null = null;
	private renderMemo: {
		key: string;
		view: TelemetryView | null;
		recall: RecallTelemetry | null;
		verified: VerifiedOutcomeCount | null;
		economy: SessionEconomy | null;
		quota: QuotaProviders;
		changes: GitChanges | null;
		lines: string[];
	} | null = null;

	constructor(
		private readonly getData: () => UsageData,
		private readonly getQuotaSnapshots: () => QuotaProviders,
		private readonly getDispatchRows: () => ReadonlyArray<DispatchBoardRow>,
		private readonly requestRender: () => void,
		private readonly activity: {
			days: ReadonlyMap<string, number>;
			sessions: number;
			getChanges: () => GitChanges | null;
			startedAt: string | null;
			now: () => number;
		},
		private readonly getHealthLines: (width: number, sections: UsageSections) => string[],
		/** Terminal rows: the heatmap needs the H3 class or taller. */
		private readonly terminalRows: () => number,
		/** Told which tab each frame shows, so the machine sampler runs only under Health. */
		private readonly onTabShown: (tab: number) => void = () => {},
	) {}

	showsEvidence(): boolean {
		return this.evidence ?? tierPolicy().usageSections === "provenance";
	}

	/** Whether the open view has more than it shows, so the scroll keys move something. */
	overflows(): boolean {
		return this.lineCount > this.pageHeight;
	}

	setBodyRows(rows: number): void {
		if (rows > 0) this.height = Math.floor(rows);
	}

	wantsGrowth(): boolean {
		return this.terminalRows() >= 48;
	}

	handleInput(data: string): void {
		const selected = (["1", "2", "3", "4", "5", "6"] as const).findIndex((key) => matchesKey(data, key));
		if (selected >= 0) this.tab = selected;
		else if (matchesKey(data, "e") && this.tab === 2) this.evidence = !this.showsEvidence();
		else if (matchesKey(data, "tab") || matchesKey(data, "right")) this.tab = (this.tab + 1) % USAGE_TABS.length;
		else if (matchesKey(data, "shift+tab") || matchesKey(data, "left"))
			this.tab = (this.tab + USAGE_TABS.length - 1) % USAGE_TABS.length;
		else {
			let offset = this.offsets[this.tab] ?? 0;
			if (matchesKey(data, "up")) offset--;
			else if (matchesKey(data, "down")) offset++;
			else if (matchesKey(data, "pageUp")) offset -= this.pageHeight;
			else if (matchesKey(data, "pageDown")) offset += this.pageHeight;
			else if (matchesKey(data, "home") || matchesKey(data, "ctrl+home")) offset = 0;
			else if (matchesKey(data, "end") || matchesKey(data, "ctrl+end")) offset = this.lineCount;
			else return;
			this.offsets[this.tab] = Math.max(0, Math.min(offset, this.lineCount - this.pageHeight));
		}
		this.requestRender();
	}

	render(width: number): string[] {
		const contentWidth = Math.max(1, Math.floor(width));
		this.onTabShown(this.tab);
		const sections = tierPolicy().usageSections;
		const data = this.getData();
		const quota = this.getQuotaSnapshots();
		const changes = this.tab === 0 ? this.activity.getChanges() : null;
		const dispatchRows = this.tab === 4 ? this.getDispatchRows() : null;
		const terminalRows = this.terminalRows();
		const now = this.activity.now();
		const cacheable = this.tab !== 5;
		const cacheKey = (offset: number): string =>
			[
				contentWidth,
				this.height,
				terminalRows,
				this.tab,
				offset,
				this.evidence === null ? "" : this.evidence ? "1" : "0",
				skinEpoch(),
				tierRevision(),
				data.missing,
				this.tab === 0 || this.tab === 2 ? Math.floor(now / 1000) : 0,
				dispatchRows === null
					? ""
					: dispatchRows.map((row) => `${row.runId}:${row.status}:${row.elapsedMs}:${row.outcomeDetail ?? ""}`).join(","),
			].join("\0");
		const memo = this.renderMemo;
		if (
			cacheable &&
			memo !== null &&
			memo.view === data.view &&
			memo.recall === data.recall &&
			memo.verified === data.verified &&
			memo.economy === data.economy &&
			(memo.quota === quota || (memo.quota.length === 0 && quota.length === 0)) &&
			memo.changes === changes &&
			memo.key === cacheKey(this.offsets[this.tab] ?? 0)
		) {
			return memo.lines;
		}
		const theme = pancodeTheme();
		const showTabs = this.height >= 2;
		const showPositionSlot = this.height >= 3;
		const tabs = showTabs ? [this.renderTabRow(theme, contentWidth)] : [];
		const recorded = this.recordedRuns(this.tab >= 2 && this.tab <= 4 ? data.view : null);
		let body: string[];
		if (this.tab === 0)
			body = renderActivity(
				this.activity.days,
				this.activity.sessions,
				data,
				quota,
				changes,
				this.activity.startedAt,
				now,
				contentWidth,
				sections,
				terminalRows,
			);
		else if (this.tab === 1)
			body = [
				...(sections === "totals"
					? []
					: [
							theme.fg(
								"annotation",
								`Account-wide limits ${GLYPH.sep} filled = used ${GLYPH.sep} shared across sessions and devices`,
							),
							"",
						]),
				// An empty tab said only that nothing was journaled; it now says what would fill it.
				...(quota.length > 0
					? renderQuotaAccounts(quota, contentWidth, { compact: sections === "totals" })
					: wrapTextWithAnsi(
							theme.fg(
								"annotation",
								"No account quota is known. It appears here once a signed-in subscription connection reports its limits; local and API-key connections report none.",
							),
							contentWidth,
						)),
				...(data.economy ? poolLines(data.economy.projection, contentWidth) : []),
			];
		else if (this.tab === 2) {
			const unpricedNote = data.view && data.economy ? unpricedModelsNote(data.view, data.economy.projection) : null;
			body = [
				titledRule(contentWidth, "Session", "this session, every branch"),
				...(data.view
					? sessionLines(
							summaryRows(
								data.view,
								data.recall,
								data.verified,
								sections,
								data.economy ? sessionReceipt(data.economy, quota, now, unpricedNote) : [],
								data.economy ? creditCost(data.economy.projection.total) : null,
							),
							data.economy && this.showsEvidence() ? evidenceRows(data.economy.projection, unpricedNote) : [],
							contentWidth,
						)
					: [theme.fg("annotation", data.missing)]),
				...pricedSpendLines(data.view, contentWidth, recorded.blind),
				...(data.view && !nonZero(data.view.cost("role").total.calls)
					? [theme.fg("annotation", "no calls recorded for this session")]
					: []),
				...(sections === "provenance"
					? [
							"",
							theme.fg(
								"annotation",
								"Estimates and gaps are marked. Session tokens cannot be converted to subscription percentages.",
							),
						]
					: []),
			];
		} else if (this.tab === 3) {
			body = [
				titledRule(contentWidth, "Models", "this session, every branch"),
				...(sections === "provenance"
					? [
							theme.fg(
								"annotation",
								"Recorded calls per model across every branch, including cache traffic; not account quota.",
							),
							"",
						]
					: []),
				...(data.view
					? modelLines(data.view, contentWidth, sections, data.economy?.projection.groups.model ?? [], recorded.blind)
					: [theme.fg("annotation", data.missing)]),
			];
		} else if (this.tab === 5) body = this.getHealthLines(contentWidth, sections);
		else body = renderWorkerUsage(dispatchRows ?? [], recorded.runs, quota, contentWidth, this.runCredits(data.view));
		if ((this.tab === 3 || this.tab === 4) && recorded.blind) body.push("", theme.fg("annotation", BLIND_RUNS_NOTE));
		const lines = body.flatMap((line) => wrapTextWithAnsi(line, contentWidth));
		this.lineCount = lines.length;
		// Reserve one row for tabs (height >= 2) and one for a possible `n–m / N` position row (height >= 3).
		this.pageHeight = Math.max(1, this.height - (showTabs ? 1 : 0) - (showPositionSlot ? 1 : 0));
		const offset = Math.max(0, Math.min(this.offsets[this.tab] ?? 0, Math.max(0, lines.length - this.pageHeight)));
		this.offsets[this.tab] = offset;
		const visible = [...tabs, ...lines.slice(offset, offset + this.pageHeight)];
		// The same position row every scrolling overlay draws; the keys that move it are on the rail, once.
		if (showPositionSlot && lines.length > this.pageHeight)
			visible.push(
				positionRow(
					theme,
					{ start: offset + 1, end: Math.min(lines.length, offset + this.pageHeight), total: lines.length },
					contentWidth,
				),
			);
		this.renderMemo = cacheable
			? {
					key: cacheKey(offset),
					view: data.view,
					recall: data.recall,
					verified: data.verified,
					economy: data.economy,
					quota,
					changes,
					lines: visible,
				}
			: null;
		return visible;
	}

	private renderTabRow(theme: PancodeTheme, contentWidth: number): string {
		const { surface, mode } = theme.context;
		const key = `${contentWidth}|${this.tab}|${skinEpoch()}|${tierRevision()}|${theme.depth}|${surface}|${mode}`;
		if (this.tabRowMemo !== null && this.tabRowMemo.theme === theme && this.tabRowMemo.key === key) {
			return this.tabRowMemo.line;
		}
		const line = renderUsageTabRow(theme, this.tab, contentWidth);
		this.tabRowMemo = { key, theme, line };
		return line;
	}

	invalidate(): void {
		this.renderMemo = null;
		this.tabRowMemo = null;
	}
}

/**
 * Mount the read-only usage overlay. Quota comes from the shared presentation feed; spend and tokens come from the
 * telemetry read model's live session view (#434). `hide()` unsubscribes.
 */
export function openUsageOverlay(
	tui: TUI,
	telemetry: TelemetryContract,
	options?: OpenUsageOverlayOptions,
): OverlayHandle {
	const readModel = telemetry.read;
	const quotaFeed = createQuotaSummaryFeed({ onUpdate: () => tui.requestRender() });
	const readRecall = () => (options?.getSessionEntries ? foldRecallTelemetry(options.getSessionEntries()) : null);
	let recall = readRecall();
	const readVerified = (): VerifiedOutcomeCount | null => {
		const view = readModel?.live() ?? null;
		return view && options?.getSessionEntries ? sessionVerifiedOutcomes(view, options.getSessionEntries()) : null;
	};
	let verified = readVerified();
	const now = options?.now ?? (() => Date.now());
	const sessions = options?.listSessions?.() ?? [];
	// The local machine is sampled only while the Health tab is on screen.
	const machine = createLocalMachineSampler(() => tui.requestRender());
	// The fold reads every settled call, so it runs once per view, not once per frame.
	const economies = new WeakMap<TelemetryView, SessionEconomy>();
	const economyOf = (view: TelemetryView | null): SessionEconomy | null => {
		if (!view) return null;
		const cached = economies.get(view);
		if (cached) return cached;
		const runtimeIds = new Set<string>();
		for (const record of view.callRecords())
			if (record.k === "call.started") runtimeIds.add(record.data.connection.runtimeId);
		const economy = { projection: view.economy(), runtimeIds: [...runtimeIds] };
		economies.set(view, economy);
		return economy;
	};
	const body = new UsageOverlayBody(
		() => {
			const view = readModel?.live() ?? null;
			return {
				view,
				missing: readModel ? NOT_STARTED : NOT_AVAILABLE,
				recall,
				verified,
				economy: economyOf(view),
			};
		},
		() => {
			quotaFeed.peekSnapshots();
			return readModel?.quota().providers ?? [];
		},
		options?.getDispatchRows ?? (() => []),
		() => tui.requestRender(),
		{
			days: bucketActivity(
				sessions.map((meta) => ({ at: meta.lastActivityAt ?? meta.createdAt, weight: meta.messageCount ?? 1 })),
				now(),
			),
			sessions: sessions.length,
			getChanges: options?.getChanges ?? (() => null),
			startedAt: options?.sessionStartedAt ?? null,
			now,
		},
		// The machine block is healthy detail, so it joins the Health rows from the breakdown tier.
		(width, sections) => {
			const lines = healthLines(healthData(readModel, options?.health), width);
			return sections === "totals" ? lines : [...lines, "", ...machineBlock(machine.snapshot(), now(), width)];
		},
		() => tui.terminal.rows,
		(tab) => machine.setActive(tab === 5),
	);
	if (options?.tab) body.tab = Math.max(0, USAGE_TAB_NAMES.indexOf(options.tab));
	const handle = showPancodeOverlayFrame(tui, body, {
		markerId: "usage",
		size: "half",
		title: "Usage",
		// The scroll keys are named only while the open view has more than it shows.
		footerHint: (innerWidth) =>
			buildResponsiveHint([
				{ key: `1${GLYPH.range}6/Tab`, verb: "view", critical: true },
				// The evidence is folded away in Standard, so its key outlives the scroll keys on a narrow rail.
				...(body.tab === 2
					? [
							{
								key: "e",
								verb: body.showsEvidence() ? "hide evidence" : "evidence",
								short: body.showsEvidence() ? "hide" : "evidence",
								critical: true,
							},
						]
					: []),
				...(body.overflows()
					? [
							{ key: GLYPH.upDown, verb: "scroll" },
							{ key: "PgUp/PgDn", verb: "page" },
						]
					: []),
			])(innerWidth),
		visible: (_width, height) => {
			// The dock reports its own viewport: body rows plus the two rails.
			body.setBodyRows(Math.max(1, height - 2));
			return true;
		},
	});

	// The Workers tab reads the dispatch board, which the projection keeps current.
	const unsubscribe = telemetry.subscribe(() => tui.requestRender());
	// Spend changes arrive as persisted batches, at most 10 Hz; the ledger's recall fold is re-read then, not per frame.
	const refresh = () => {
		recall = readRecall();
		verified = readVerified();
		tui.requestRender();
	};
	const offs = readModel
		? (["session", "calls", "cost", "cache", "runs", "quota", "health"] as const).map((topic) =>
				readModel.subscribe(topic, refresh),
			)
		: [];

	return {
		...handle,
		hide(): void {
			quotaFeed.dispose();
			machine.dispose();
			unsubscribe();
			for (const off of offs) off();
			handle.hide();
		},
	};
}

/** At this width and above a page lays its sections out in two columns. */
const FOOTER_SPLIT_COLUMNS = 84;
const clean = (value: string) => sanitizeCallTargetText(redactSecretString(value));

/** Two column blocks beside each other, or stacked when the page is narrow. */
function columns(left: string[], right: string[], width: number): string[] {
	if (width < FOOTER_SPLIT_COLUMNS) return [...left, ...right];
	const leftWidth = Math.floor((width - 3) / 2);
	return zipColumns(left, right, leftWidth, width - leftWidth - 3, "   ");
}

/** The longest bar a page meter draws; past this a wide terminal gets room, not resolution. */
const PAGE_METER_CELLS = 48;

/** `label ━━━━━━──── 62%` for a page meter whose tone names the limit it approaches. */
function pageMeter(label: string, value: number | null, max: number, width: number, amount?: string): string {
	const theme = pancodeTheme();
	if (value === null || !Number.isFinite(value)) {
		return `${theme.fg("fieldName", label)} ${theme.fg("unknownValue", "warming up")}`;
	}
	const ratio = max > 0 ? value / max : 0;
	const tone: Tone | "meter" = ratio >= 0.95 ? "error" : ratio >= 0.8 ? "warning" : "meter";
	const shown = amount ?? `${Math.round(ratio * 100)}%`;
	const capped = Math.min(width, visibleWidth(label) + 1 + PAGE_METER_CELLS + 1 + visibleWidth(shown));
	return meter(theme, { label, value, max, width: capped, tone, amount: shown });
}

/**
 * The local machine: CPU, memory, GPU, network and disk, as the Health tab of
 * `/usage` shows them while it samples.
 */
function machineBlock(resource: LocalMachineMetrics | null, now: number, width: number): string[] {
	const theme = pancodeTheme();
	const gib = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
	const mib = (bytes: number) => `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
	const throughput = (value: number) =>
		value >= 1024 ** 2 ? `${(value / 1024 ** 2).toFixed(1)} MiB/s` : `${(value / 1024).toFixed(1)} KiB/s`;
	const value = (text: string): string =>
		theme.fg(
			/^(unknown|unreported|unavailable|none found|not sampled|sampling|warming up|pending|not available|not reported)/u.test(
				text,
			)
				? "unknownValue"
				: "fieldValue",
			clean(text),
		);
	const facts = (entries: ReadonlyArray<readonly [string, string]>, room: number): string[] =>
		factRows(
			theme,
			entries.map(([label, text]) => ({ label, value: value(text), fit: "clip" as const })),
			room,
			{ labelWidth: 14 },
		);
	const half = Math.floor((width - 3) / 2);
	const cpu = pageMeter("CPU", resource ? resource.cpuPercent : null, 100, width >= FOOTER_SPLIT_COLUMNS ? half : width);
	const ramUsed = resource ? resource.hostTotalBytes - resource.hostFreeBytes : null;
	const ram = resource
		? pageMeter(
				"RAM",
				ramUsed,
				resource.hostTotalBytes,
				width >= FOOTER_SPLIT_COLUMNS ? width - half - 3 : width,
				`${Math.round(((ramUsed ?? 0) / resource.hostTotalBytes) * 100)}% ${theme.fg("fieldValue", `${gib(ramUsed ?? 0)} / ${gib(resource.hostTotalBytes)}`)}`,
			)
		: pageMeter("RAM", null, 100, width);
	const gpu = resource?.gpu
		? resource.gpu.busyPercent === null
			? `${theme.fg("fieldName", "GPU")} ${value(
					`${resource.gpu.name} ${GLYPH.sep} ${resource.gpu.loadNote ?? "load unavailable"}${
						resource.gpu.usedBytes != null && resource.gpu.totalBytes != null
							? ` ${GLYPH.sep} ${gib(resource.gpu.usedBytes)} / ${gib(resource.gpu.totalBytes)}`
							: ""
					}`,
				)}`
			: pageMeter(
					`GPU ${clean(resource.gpu.name)}`,
					resource.gpu.busyPercent,
					100,
					width >= FOOTER_SPLIT_COLUMNS ? half : width,
					`${resource.gpu.busyPercent}%${
						resource.gpu.usedBytes != null && resource.gpu.totalBytes != null
							? ` ${theme.fg("fieldValue", `${gib(resource.gpu.usedBytes)} / ${gib(resource.gpu.totalBytes)}`)}`
							: ""
					}`,
				)
		: `${theme.fg("fieldName", "GPU")} ${value(resource?.gpuAbsent ? "none found" : "unavailable on this OS/driver")}`;
	const rss = `${theme.fg("fieldName", "PanCode RSS")} ${resource ? theme.fg("fieldValue", mib(resource.processRssBytes)) : value("sampling")}`;
	const machine = [
		sectionRule(theme, width, "Machine", {
			meta: resource
				? `${resource.scope} ${GLYPH.sep} sampled ${Math.max(0, Math.round((now - resource.sampledAt) / 1000))}s ago`
				: `local OS ${GLYPH.sep} sampling`,
		}),
		...columns([cpu], [ram], width),
		...columns([gpu], [rss], width),
		...facts(
			[
				[
					"Network",
					resource?.network
						? `${resource.network.name} ${GLYPH.down} ${throughput(resource.network.receivedPerSecond)} ${GLYPH.up} ${throughput(resource.network.sentPerSecond)}`
						: "warming up / unavailable",
				],
				[
					"Disk I/O",
					resource?.disk
						? `${resource.disk.name} R ${throughput(resource.disk.readPerSecond)} W ${throughput(resource.disk.writtenPerSecond)}`
						: "warming up / unavailable",
				],
				["Sampling", resource ? "every 2s" : "pending"],
				["Scope", `${resource?.scope ?? "local OS"} ${GLYPH.sep} busiest interface/disk ${GLYPH.sep} local only`],
			],
			width,
		),
	];

	return machine;
}
