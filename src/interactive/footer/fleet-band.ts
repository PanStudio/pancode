// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Hybrid B->A transient Fleet band mounted in the footer stack above the deck/status line. Loops are not
 * listed here: their one live home is the composer's bottom rail (`renderers/loop-rail.ts`).
 *
 * Auto-folds to 0 rows when no run is live or unread, when `/fleet` overlay is open, at compact tier (which keeps
 * worker counts on its 2-row ceiling), or under H1 (< 20 terminal rows).
 */

import { formatElapsed } from "../../core/format-time.js";
import { presentationTier, tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import {
	compareRuns,
	type RunApprovalFacts,
	type RunCell,
	type RunCountBuckets,
	type RunFacts,
	type RunOrigin,
	type RunValidation,
	runCountBuckets,
	runCountRow,
} from "../../core/run-row.js";
import type { SemanticRole } from "../../core/theme-roles.js";
import { PARTIAL_WORK_LABEL, PARTIAL_WORK_SHORT_LABEL } from "../../core/views/run-lifecycle.js";
import {
	isCheckerValidationExempt,
	reviewFindingsWords,
	workerFailureHeadline,
} from "../../domains/dispatch/failure-headline.js";
import type { Component } from "../../engine/tui.js";
import { truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { isHelperRun } from "../../session-control/worker-stream.js";
import { type DispatchBoardRow, isPartialWorkRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import type { HarnessFactsSource } from "../harness-facts.js";
import { actionKeyLabel } from "../keybinding-manager.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import {
	approvalWaitWords,
	countFigure,
	dockedWorkerApprovalRun,
	paintRunCells,
	runIntegrityOf,
	workerActivityWords,
} from "../worker-activity.js";

const FLEET_KEY_ACTION = "pancode.panel.agents";
const BAND_MIN_TERMINAL_ROWS = 20;
const MAX_LISTED_WORKERS = 3;
const RULE_MIN_FILL = 3;
const TELEMETRY_WIDE_COLS = 112;

export interface FleetBandDeps {
	/** Shared harness facts source; when supplied, work rows and loops read from it. */
	facts?: Pick<HarnessFactsSource, "work" | "currentRevision"> &
		Partial<Pick<HarnessFactsSource, "liveDispatchRows" | "settledWorkerRows" | "lastCleanTurnSettledAt">>;
	getRows?: () => ReadonlyArray<DispatchBoardRow>;
	/** True while any modal overlay or dock owns the surface; band folds to 0 rows. */
	isDockOpen?: () => boolean;
	/** True while the `/fleet` overlay owns the surface, so the band folds. */
	isFleetBoardOpen?: () => boolean;
	getTerminalRows?: () => number;
	now?: () => number;
}

export interface FleetAttentionCounts {
	readonly failures: number;
	readonly partials: number;
}

const ZERO_ATTENTION: FleetAttentionCounts = { failures: 0, partials: 0 };

/** Plain-language summary of failure and partial-work counts with a shared leading word (`earlier`, `unread`). */
export function formatAttentionCounts(counts: FleetAttentionCounts, lead: string): string | null {
	if (counts.failures === 0 && counts.partials === 0) return null;
	const parts: string[] = [];
	if (counts.failures > 0) parts.push(`${counts.failures} ${lead} failure${counts.failures === 1 ? "" : "s"}`);
	if (counts.partials > 0) {
		const prefix = counts.failures === 0 ? `${lead} ` : "";
		parts.push(`${counts.partials} ${prefix}${PARTIAL_WORK_SHORT_LABEL} ${counts.partials === 1 ? "run" : "runs"}`);
	}
	return parts.join(` ${GLYPH.sep} `);
}

export interface FleetFailureReview {
	unreadAttention(): FleetAttentionCounts;
	acknowledgeFailure(row: DispatchBoardRow): void;
}

export interface FleetBand extends Component, FleetFailureReview {
	/** Visibility check for coordinating Row 1 worker counts without rendering. */
	isVisible(): boolean;
}

function isTerminal(row: DispatchBoardRow): boolean {
	return row.status === "completed" || row.status === "failed" || row.status === "aborted" || row.status === "dead";
}

function validationOf(row: DispatchBoardRow): RunValidation {
	if (row.hostVerification === "rejected" || row.validationFailure !== undefined) return "failed";
	if (isCheckerValidationExempt(row, row.trust?.axes.validationGrounding)) return "none";
	switch (row.trust?.axes.validationGrounding) {
		case "validated":
			return "passed";
		case "failed":
			return "failed";
		case "ungrounded":
			return "self-reported";
		case "absent":
			return "none";
		default:
			return "unknown";
	}
}

function settledFailure(row: DispatchBoardRow): boolean {
	if (row.status === "failed" || row.status === "dead") return true;
	return (
		row.status === "completed" &&
		(validationOf(row) === "failed" || runIntegrityOf(row.trust?.axes.artifactIntegrity) === "compromised")
	);
}

function workItemIdentity(row: DispatchBoardRow): string | null {
	if (typeof row.assignmentId !== "string" || row.assignmentId.length === 0) return null;
	if (row.phase?.stepId) return `${row.assignmentId}:step:${row.phase.stepId}`;
	if (row.council) {
		return `${row.assignmentId}:council:${row.council.group}:${row.council.label}:${row.council.round}`;
	}
	if (row.gate) return `${row.assignmentId}:gate:${row.gate.role}:${row.gate.cycle}`;
	// Only an explicitly single-work-item dispatch may use a bare assignmentId; a shared or unclassified root stays unresolved.
	return row.assignmentScope === "single" ? `single:${row.assignmentId}` : null;
}

/**
 * Highest and second-highest attempt per work-item identity (with distinct `runId`) so checking
 * whether another run has a strictly higher attempt is O(1) instead of O(N) per failure.
 */
interface RetryPeak {
	maxAttempt: number;
	maxRunId: string;
	secondAttempt: number;
}

function indexRetryAttempts(rows: ReadonlyArray<DispatchBoardRow>): Map<string, RetryPeak> {
	const index = new Map<string, RetryPeak>();
	for (const row of rows) {
		if (typeof row.attempt !== "number") continue;
		const work = workItemIdentity(row);
		if (work === null) continue;
		const peak = index.get(work);
		if (peak === undefined) {
			index.set(work, { maxAttempt: row.attempt, maxRunId: row.runId, secondAttempt: Number.NEGATIVE_INFINITY });
		} else if (row.runId === peak.maxRunId) {
			if (row.attempt > peak.maxAttempt) peak.maxAttempt = row.attempt;
		} else if (row.attempt > peak.maxAttempt) {
			peak.secondAttempt = peak.maxAttempt;
			peak.maxAttempt = row.attempt;
			peak.maxRunId = row.runId;
		} else if (row.attempt > peak.secondAttempt) {
			peak.secondAttempt = row.attempt;
		}
	}
	return index;
}

function hasProvenRetry(index: ReadonlyMap<string, RetryPeak>, work: string | null, failed: DispatchBoardRow): boolean {
	if (work === null || typeof failed.attempt !== "number") return false;
	const peak = index.get(work);
	if (peak === undefined) return false;
	const bestOther = peak.maxRunId !== failed.runId ? peak.maxAttempt : peak.secondAttempt;
	return bestOther > failed.attempt;
}

export interface SettledFailureClassification {
	readonly unresolved: DispatchBoardRow[];
	/** Failures superseded by a terminally successful retry of the same work item (matches `/fleet` recovered). */
	readonly succeededRetryCount: number;
	/** Failures currently being retried by an active same-work-item attempt. */
	readonly retryingCount: number;
	/** Hard failures and partial-work runs with no retry, quieted only because the parent moved on cleanly (`/fleet` still lists them). */
	readonly earlier: FleetAttentionCounts;
}

/**
 * Partition settled worker failures into unresolved failures that still need the operator (earn red)
 * vs. quieted failures, preserving the exact reason breakdown so the live deck never mislabels
 * in-flight retries or parent-moved-on failures as `/fleet`-recovered:
 *   - `succeededRetryCount`: terminally successful retry of the same work item (exact `/fleet` recovery predicate)
 *   - `retryingCount`: same-work-item retry still in flight (`enqueued` / `running` / `cancelling` / `retrying` / `stale`)
 *   - `earlier`: hard failures and partial-work runs with no retry, quieted only because `lastCleanTurnSettledAt > settledAtMs`
 * Never infers recovery from equal attempts, shared fleet roots alone, or matching task summaries.
 */
export function classifySettledFailures(
	liveRows: ReadonlyArray<DispatchBoardRow>,
	settledRows: ReadonlyArray<DispatchBoardRow>,
	lastCleanTurnSettledAt: number | null = null,
): SettledFailureClassification {
	const failed = settledRows.filter(settledFailure);
	if (failed.length === 0) {
		return {
			unresolved: [],
			succeededRetryCount: 0,
			retryingCount: 0,
			earlier: ZERO_ATTENTION,
		};
	}

	const succeededIndex = indexRetryAttempts(
		settledRows.filter((row) => row.status === "completed" && !settledFailure(row)),
	);
	const activeIndex = indexRetryAttempts(liveRows.filter((row) => !isTerminal(row)));
	const unresolved: DispatchBoardRow[] = [];
	let succeededRetryCount = 0;
	let retryingCount = 0;
	let earlierFailures = 0;
	let earlierPartials = 0;

	for (const row of failed) {
		const failedAt = row.settledAtMs ?? 0;
		const work = workItemIdentity(row);
		if (hasProvenRetry(succeededIndex, work, row)) {
			succeededRetryCount += 1;
		} else if (hasProvenRetry(activeIndex, work, row)) {
			retryingCount += 1;
		} else if (lastCleanTurnSettledAt !== null && failedAt > 0 && lastCleanTurnSettledAt > failedAt) {
			if (isPartialWorkRow(row)) earlierPartials += 1;
			else earlierFailures += 1;
		} else {
			unresolved.push(row);
		}
	}
	return {
		unresolved,
		succeededRetryCount,
		retryingCount,
		earlier: { failures: earlierFailures, partials: earlierPartials },
	};
}

function isOwnBandRow(row: DispatchBoardRow): boolean {
	return row.foreign !== true && row.earlier !== true;
}

function bandRuns(rows: ReadonlyArray<DispatchBoardRow>): DispatchBoardRow[] {
	const own = rows.filter(isOwnBandRow);
	const planLive = own.some((row) => row.plan !== undefined && !isTerminal(row));
	if (!planLive) return own;
	return own.filter(
		(row) => row.plan !== undefined || row.phase === undefined || row.progress?.awaitingApproval === true,
	);
}

/**
 * The live runs the band counts, by state: a live plan is its plan row, not its steps. The idle footer reads these, so
 * it never says ready alone beside a band that shows a plan running.
 */
export function liveRunCounts(rows: ReadonlyArray<DispatchBoardRow>, now: number): RunCountBuckets {
	return runCountBuckets(
		bandRuns(rows)
			.filter((row) => ACTIVE_DISPATCH_STATUSES.has(row.status))
			.map((row) => runFactsOf(row, now)),
	);
}

function originOf(row: DispatchBoardRow): RunOrigin {
	switch (row.requestOrigin) {
		case "agent":
			return "model";
		case "internal":
		case "harness":
			return "harness";
		default:
			return "operator";
	}
}

function compactTokenCount(row: DispatchBoardRow): string | null {
	const display = row.telemetry?.row.tokens.display ?? (row.usage.kind === "ready" ? row.usage.total.display : null);
	const figure = display === null ? null : countFigure(display);
	if (figure === null || /^(?:≥|≈|~|>=)?0$/u.test(figure)) return null;
	// Nothing counted yet says nothing; a count says what it counts, as the deck's `tok` does, so no bare number
	// hangs at the row's right edge (tui-verify 5).
	return /^(?:≥|≈|~|>=)?\d/u.test(figure) ? `${figure} tok` : figure;
}

function approvalOf(row: DispatchBoardRow, now: number): RunApprovalFacts | undefined {
	const progress = row.progress;
	if (progress?.awaitingApproval !== true) return undefined;
	const window = progress.approvalWindow;
	return {
		decider: window?.decider ?? "operator",
		...(window?.owner !== undefined ? { owner: window.owner } : {}),
		words: (room) => approvalWaitWords(progress, { now, room, ownerFirst: true }),
		...(dockedWorkerApprovalRun() === row.runId ? { cardDocked: true } : {}),
	};
}

function livePhase(row: DispatchBoardRow, room = 48): string {
	if (row.plan !== undefined) {
		const live = row.plan.steps.filter((step) => step.state === "running").length;
		return live > 0 ? `${live} ${live === 1 ? "step" : "steps"} running` : `${row.plan.steps.length} steps`;
	}
	if (row.status === "enqueued") {
		return row.endpoint
			? `waiting for slot ${GLYPH.sep} ${sanitizeCallTargetText(row.endpoint.label)}`
			: "waiting for slot";
	}
	if (row.status === "retrying") return row.retry ? `retrying ${GLYPH.sep} attempt ${row.retry.attempt}` : "retrying";
	if (row.status === "cancelling") return "canceling";
	if (row.progress === undefined) return "starting";
	return workerActivityWords(row.progress, { room, history: row.routeFirstOutput ?? null });
}

function runFactsOf(row: DispatchBoardRow, now: number): RunFacts {
	const task = row.taskSummary === undefined ? undefined : sanitizeCallTargetText(row.taskSummary);
	const base = {
		agent: sanitizeCallTargetText(row.plan !== undefined ? `plan ${row.plan.name}` : (row.council?.label ?? row.agentId)),
		origin: originOf(row),
		...(isHelperRun(row) && row.council === undefined ? { helper: true } : {}),
		runId: row.runId,
		elapsed: formatElapsed(row.elapsedMs),
		startedAt: now - row.elapsedMs,
		...(task === undefined ? {} : { task }),
	};
	const reason = workerFailureHeadline(row.outcomeDetail?.replace(/^dispatch:\s*/u, "") ?? null) ?? undefined;
	switch (row.status) {
		case "enqueued":
			return { ...base, outcome: "queued", phase: livePhase(row) };
		case "cancelling":
			return { ...base, outcome: "running", phase: "canceling" };
		case "aborted":
			return { ...base, outcome: "cancelled", ...(reason === undefined ? {} : { reason }) };
		case "failed":
		case "dead":
			return {
				...base,
				outcome: isPartialWorkRow(row) ? "partial" : "failed",
				...(reason === undefined ? {} : { reason }),
			};
		case "completed": {
			const note =
				row.reviewFindings !== undefined
					? reviewFindingsWords(row.reviewFindings)
					: typeof row.checkerVerdict === "string"
						? row.checkerVerdict
						: undefined;
			return {
				...base,
				outcome: "succeeded",
				validation: validationOf(row),
				integrity: runIntegrityOf(row.trust?.axes.artifactIntegrity),
				...(note === undefined ? {} : { task: task === undefined ? note : `${note} ${GLYPH.sep} ${task}` }),
				...(row.validationFailure === undefined ? {} : { reason: sanitizeCallTargetText(row.validationFailure) }),
			};
		}
		default: {
			const approval = approvalOf(row, now);
			return {
				...base,
				outcome: "running",
				phase: livePhase(row),
				...(approval === undefined ? {} : { approval }),
			};
		}
	}
}

/** The Workers key, or `/fleet` when the operator disabled it: the band names a route that works. */
function fleetKeyLabel(): string {
	return actionKeyLabel(FLEET_KEY_ACTION) ?? "/fleet";
}

interface FleetCountUnit {
	count: number;
	label: string;
	glyph: NonNullable<RunCell["glyph"]>;
	role: SemanticRole;
	shrinks: boolean;
}

/**
 * Count row for the fleet band header: distinguishes declared partial work (`worker_partial_work`)
 * in warning tone from red failures while keeping `runCountRow`'s ordering and width fitting.
 */
function fleetCountRow(entries: readonly { row: DispatchBoardRow; fact: RunFacts }[], width: number): RunCell[] {
	let partialCount = 0;
	const nonPartialFacts: RunFacts[] = [];
	for (const entry of entries) {
		if (isPartialWorkRow(entry.row)) {
			partialCount += 1;
		} else {
			nonPartialFacts.push(entry.fact);
		}
	}
	const buckets = runCountBuckets(nonPartialFacts);
	if (partialCount === 0) return runCountRow(buckets, width);
	const rawUnits: FleetCountUnit[] = [
		{ count: buckets.failed, label: "failed", glyph: "error", role: "error", shrinks: false },
		{ count: buckets.waiting, label: "waiting", glyph: "phaseBlocked", role: "attention", shrinks: false },
		{ count: partialCount, label: PARTIAL_WORK_SHORT_LABEL, glyph: "warn", role: "warning", shrinks: false },
		{ count: buckets.unverified, label: "unverified", glyph: "warn", role: "warning", shrinks: false },
		{ count: buckets.running, label: "running", glyph: "running", role: "activity", shrinks: true },
		{ count: buckets.queued, label: "queued", glyph: "queued", role: "annotation", shrinks: true },
		{ count: buckets.cancelled, label: "cancelled", glyph: "cancelled", role: "annotation", shrinks: false },
		{ count: buckets.ok, label: "ok", glyph: "ok", role: "success", shrinks: true },
	];
	const units = rawUnits
		.filter((unit) => unit.count > 0)
		.map((unit) => ({
			...unit,
			full: ` ${unit.count} ${unit.label}`,
			short: ` ${unit.count}`,
		}));
	const sepCell = (): RunCell => ({ slot: "sep", lead: " ", glyph: "sep", text: "", role: "separator" });
	const build = (kept: typeof units, shortFrom: number): RunCell[] =>
		kept.flatMap((unit, index) => {
			const text = unit.shrinks && index >= shortFrom ? unit.short : unit.full;
			const cell: RunCell = { slot: "state", lead: index > 0 ? " " : "", glyph: unit.glyph, text, role: unit.role };
			return index > 0 ? [sepCell(), cell] : [cell];
		});
	const plainWidth = (cells: readonly RunCell[]): number =>
		cells.reduce((sum, cell) => sum + cell.lead.length + (cell.glyph === undefined ? 0 : 1) + cell.text.length, 0);
	for (let count = units.length; count > 0; count--) {
		const kept = units.slice(0, count);
		for (let shortFrom = count; shortFrom >= 0; shortFrom--) {
			const cells = build(kept, shortFrom);
			if (plainWidth(cells) <= width) return cells;
		}
	}
	return [];
}

/** `Fleet ─── ● 2 running · Alt+2 detail ─` (no keycap brackets); loops live on the composer's bottom rail. */
function renderHeaderRule(entries: readonly { row: DispatchBoardRow; fact: RunFacts }[], width: number): string {
	const theme = pancodeTheme();
	const title = `${theme.style("activity", "Fleet", { bold: true })} `;
	const tail = ` ${theme.fg("divider", GLYPH.rule)}`;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const key = fleetKeyLabel();
	const actionFull = theme.fg("keyboardHint", `${key} detail`);
	const actionShort = theme.fg("keyboardHint", key);

	const tryBuild = (action: string): string | null => {
		const rightText = action;
		const roomForCounts =
			width - visibleWidth(title) - RULE_MIN_FILL - 1 - visibleWidth(rightText) - 3 - visibleWidth(tail);
		const counts = roomForCounts > 0 ? fleetCountRow(entries, roomForCounts) : [];
		const meta = counts.length > 0 ? `${paintRunCells(counts)}${sep}${rightText}` : rightText;
		const fill = width - visibleWidth(title) - 1 - visibleWidth(meta) - visibleWidth(tail);
		if (fill < RULE_MIN_FILL) return null;
		return `${title}${theme.fg("divider", GLYPH.rule.repeat(fill))} ${meta}${tail}`;
	};

	return (
		tryBuild(actionFull) ??
		tryBuild(actionShort) ??
		truncateToWidth(
			`${title}${paintRunCells(fleetCountRow(entries, width))} ${actionShort}`,
			width,
			GLYPH.ellipsis,
			false,
		)
	);
}

function padRightVisible(text: string, width: number): string {
	const clipped = truncateToWidth(text, width, GLYPH.ellipsis, false);
	const pad = Math.max(0, width - visibleWidth(clipped));
	return `${clipped}${" ".repeat(pad)}`;
}

function padLeftVisible(text: string, width: number): string {
	const clipped = truncateToWidth(text, width, "", false);
	const pad = Math.max(0, width - visibleWidth(clipped));
	return `${" ".repeat(pad)}${clipped}`;
}

function renderWorkerRow(row: DispatchBoardRow, fact: RunFacts, width: number, showTelemetry: boolean): string {
	const theme = pancodeTheme();
	const agentWidth = width >= 80 ? 9 : 8;
	const originGlyph = fact.origin === "operator" ? GLYPH.workerHuman : GLYPH.workerAgent;
	const isPartial = isPartialWorkRow(row);
	const isFailed =
		!isPartial && (fact.outcome === "failed" || fact.validation === "failed" || fact.integrity === "compromised");
	const isWaiting = fact.approval !== undefined;
	const glyphTone = isFailed ? "error" : isPartial || isWaiting ? "warning" : "workerIdentity";
	const agentText = theme.fg("workerIdentity", padRightVisible(fact.agent, agentWidth));
	const timeText = theme.fg("counter", padLeftVisible(fact.elapsed ?? "", 6));
	const lead = `  ${theme.fg(glyphTone, originGlyph)} ${agentText} ${timeText}  `;
	const leadWidth = visibleWidth(lead);
	const remaining = Math.max(1, width - leadWidth);

	let rightText = "";
	if (showTelemetry) {
		const sep = theme.fg("separator", ` ${GLYPH.sep} `);
		const tokens = compactTokenCount(row);
		const calls = row.progress?.toolCalls ?? row.completion?.toolCalls;
		const rightParts = [
			...(tokens ? [tokens] : []),
			...(calls !== undefined && calls > 0 ? [`${calls} ${calls === 1 ? "call" : "calls"}`] : []),
		];
		if (rightParts.length > 0) {
			const candidate = theme.fg("annotation", rightParts.join(sep));
			if (remaining - visibleWidth(candidate) - 2 >= 20) rightText = candidate;
		}
	}

	const phaseRoom = rightText ? remaining - visibleWidth(rightText) - 2 : remaining;
	let phaseText: string;
	if (isPartial) {
		const headline = fact.reason ?? PARTIAL_WORK_LABEL;
		phaseText = theme.fg("warning", truncateToWidth(`${GLYPH.warn} ${headline}`, phaseRoom, GLYPH.ellipsis, false));
	} else if (isFailed) {
		const headline = fact.reason ?? "failed";
		phaseText = theme.fg("error", truncateToWidth(`${GLYPH.error} ${headline}`, phaseRoom, GLYPH.ellipsis, false));
	} else if (isWaiting && fact.approval) {
		const waitWords = fact.approval.words(Math.max(1, phaseRoom - 2));
		phaseText = truncateToWidth(
			`${theme.fg("attention", GLYPH.phaseBlocked)} ${theme.fg("warning", waitWords)}`,
			phaseRoom,
			GLYPH.ellipsis,
			false,
		);
	} else if (fact.outcome === "cancelled") {
		phaseText = theme.fg("annotation", truncateToWidth(fact.reason ?? "stopping", phaseRoom, GLYPH.ellipsis, false));
	} else {
		const phase = livePhase(row, phaseRoom);
		const phaseStyled = theme.fg(
			fact.outcome === "running" ? "activity" : "body",
			truncateToWidth(phase, phaseRoom, GLYPH.ellipsis, false),
		);
		const taskBrief = width >= 80 && fact.task ? fact.task.trim() : "";
		const briefRoom = taskBrief ? phaseRoom - visibleWidth(phaseStyled) - 3 : 0;
		if (taskBrief && briefRoom >= 16) {
			phaseText = `${phaseStyled}${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("annotation", truncateToWidth(taskBrief, briefRoom, GLYPH.ellipsis, false))}`;
		} else {
			phaseText = phaseStyled;
		}
	}

	if (!rightText) return `${lead}${phaseText}`;
	const gap = Math.max(2, remaining - visibleWidth(phaseText) - visibleWidth(rightText));
	return `${lead}${phaseText}${" ".repeat(gap)}${rightText}`;
}

/** The hidden rows by state, `+N more running` for one state, `+N more (2 running · 1 failed)` for a mix. */
function overflowCountText(hidden: readonly { row: DispatchBoardRow; fact: RunFacts }[]): string {
	const counts = new Map<string, number>();
	for (const { row, fact } of hidden) {
		const state = isPartialWorkRow(row)
			? PARTIAL_WORK_SHORT_LABEL
			: fact.outcome === "failed" || fact.validation === "failed" || fact.integrity === "compromised"
				? "failed"
				: fact.approval !== undefined
					? "waiting"
					: fact.outcome;
		counts.set(state, (counts.get(state) ?? 0) + 1);
	}
	const [only] = counts.keys();
	if (counts.size === 1 && only !== undefined) return `+${hidden.length} more ${only}`;
	return `+${hidden.length} more (${[...counts].map(([state, n]) => `${n} ${state}`).join(` ${GLYPH.sep} `)})`;
}

function renderOverflowRow(hidden: readonly { row: DispatchBoardRow; fact: RunFacts }[], width: number): string {
	const theme = pancodeTheme();
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const count = theme.fg("annotation", `  ${overflowCountText(hidden)}`);
	const next = hidden[0];
	if (!next || width < 80) return truncateToWidth(count, Math.max(1, width), GLYPH.ellipsis, false);
	const nextLabel = next.fact.reason ?? (isPartialWorkRow(next.row) ? PARTIAL_WORK_LABEL : livePhase(next.row, 24));
	const nextDetail =
		width >= 96
			? `${next.fact.agent} (${nextLabel} ${GLYPH.sep} ${next.fact.elapsed})`
			: `${next.fact.agent} (${next.fact.elapsed})`;
	return truncateToWidth(`${count}${sep}${theme.fg("metadata", nextDetail)}`, Math.max(1, width), GLYPH.ellipsis, false);
}

function earlierAttentionCue(counts: FleetAttentionCounts, width: number): string[] {
	const summary = formatAttentionCounts(counts, "earlier");
	if (summary === null) return EMPTY_BAND_LINES;
	const text = `${summary} ${GLYPH.sep} ${fleetKeyLabel()}`;
	return [pancodeTheme().fg("annotation", truncateToWidth(text, width, GLYPH.ellipsis))];
}

interface FleetBandMemo {
	key: string;
	lines: string[];
}

const EMPTY_BAND_LINES: string[] = [];

export function createFleetBand(deps: FleetBandDeps): FleetBand {
	const acknowledged = new Set<string>();
	let memo: FleetBandMemo | null = null;
	let feed: { key: string | null; runs: DispatchBoardRow[]; folded: FleetAttentionCounts } | null = null;
	let unreadMemo: { revision: number; counts: FleetAttentionCounts } | null = null;

	// One feed per facts revision and second serves isVisible and render in a frame; the second is in the key because a
	// live plan row's elapsed time is read from the clock, which no revision follows, nor does a `getRows` band's input.
	const currentFeed = () => {
		const revision = deps.getRows === undefined ? deps.facts?.currentRevision : undefined;
		const key = revision === undefined ? null : `${revision}|${Math.floor((deps.now?.() ?? Date.now()) / 1000)}`;
		if (key !== null && feed?.key === key) return feed;
		const facts = deps.facts;
		let rawLive: ReadonlyArray<DispatchBoardRow>;
		let rawSettled: ReadonlyArray<DispatchBoardRow>;
		let lastCleanTurnSettledAt: number | null;
		if (facts?.liveDispatchRows && facts.settledWorkerRows && facts.lastCleanTurnSettledAt) {
			rawLive = deps.getRows?.() ?? facts.liveDispatchRows();
			rawSettled = facts.settledWorkerRows();
			lastCleanTurnSettledAt = facts.lastCleanTurnSettledAt();
		} else {
			const work = facts?.work();
			rawLive = deps.getRows?.() ?? work?.liveRows ?? [];
			rawSettled = work?.settledWorkerRows ?? rawLive;
			lastCleanTurnSettledAt = work?.lastCleanTurnSettledAt ?? null;
		}
		const live = rawLive.filter(isOwnBandRow);
		const settled = rawSettled.filter((row) => isOwnBandRow(row) && !acknowledged.has(row.runId));
		const { unresolved, earlier } = classifySettledFailures(live, settled, lastCleanTurnSettledAt);
		// The live council feed includes settled siblings. Their failures follow the same review and quieting rules.
		const listed = live.filter((row) => !settledFailure(row));
		const listedIds = new Set(listed.map((row) => row.runId));
		const kept = unresolved.filter((row) => !listedIds.has(row.runId));
		feed = {
			key,
			runs: bandRuns(kept.length === 0 ? listed : [...listed, ...kept]),
			folded: earlier,
		};
		return feed;
	};

	const unreadAttention = (): FleetAttentionCounts => {
		const revision = deps.getRows === undefined ? deps.facts?.currentRevision : undefined;
		if (revision !== undefined && unreadMemo?.revision === revision) return unreadMemo.counts;
		const rows = deps.facts?.settledWorkerRows?.() ?? deps.facts?.work().settledWorkerRows ?? deps.getRows?.() ?? [];
		let failures = 0;
		let partials = 0;
		for (const row of rows) {
			if (isOwnBandRow(row) && settledFailure(row) && !acknowledged.has(row.runId)) {
				if (isPartialWorkRow(row)) partials += 1;
				else failures += 1;
			}
		}
		const counts = failures === 0 && partials === 0 ? ZERO_ATTENTION : { failures, partials };
		if (revision !== undefined) unreadMemo = { revision, counts };
		return counts;
	};

	const isVisible = (): boolean => {
		const policy = tierPolicy(presentationTier());
		if (!policy.hintRow) return false;
		const terminalRows = deps.getTerminalRows?.() ?? 40;
		if (terminalRows < BAND_MIN_TERMINAL_ROWS) return false;
		if (deps.isDockOpen?.() === true || deps.isFleetBoardOpen?.() === true) return false;
		// Loops live on the composer's bottom rail; the band is for runs only.
		const { runs, folded } = currentFeed();
		return runs.length > 0 || folded.failures > 0 || folded.partials > 0;
	};

	return {
		isVisible,
		unreadAttention,
		acknowledgeFailure(row) {
			if (isOwnBandRow(row) && settledFailure(row)) {
				acknowledged.add(row.runId);
				memo = null;
				feed = null;
				unreadMemo = null;
			}
		},
		render(width) {
			const policy = tierPolicy(presentationTier());
			const terminalRows = deps.getTerminalRows?.() ?? 40;
			const dockOpen = deps.isDockOpen?.() === true || deps.isFleetBoardOpen?.() === true;
			if (!policy.hintRow || terminalRows < BAND_MIN_TERMINAL_ROWS || dockOpen) {
				memo = null;
				return EMPTY_BAND_LINES;
			}
			const { runs, folded } = currentFeed();
			const safeWidth = Math.max(1, Math.floor(width));
			const now = deps.now?.() ?? Date.now();
			const secondBucket = Math.floor(now / 1000);
			const factsRev = deps.getRows === undefined ? deps.facts?.currentRevision : undefined;

			const memoKey =
				factsRev !== undefined
					? [safeWidth, terminalRows, policy.tier, tierRevision(), skinEpoch(), factsRev, secondBucket].join("|")
					: null;
			if (memoKey !== null && memo !== null && memo.key === memoKey) return memo.lines;
			if (runs.length === 0) {
				const cue = earlierAttentionCue(folded, safeWidth);
				if (memoKey !== null) memo = { key: memoKey, lines: cue };
				return cue;
			}

			// Live workers hold the listed rows; a settled failure waiting for `/fleet` follows them (fleet finding 14).
			const ordered = runs
				.map((row) => ({ row, fact: runFactsOf(row, now) }))
				.sort(
					(a, b) =>
						Number(isTerminal(a.row)) - Number(isTerminal(b.row)) ||
						(isTerminal(a.row) ? Number(isPartialWorkRow(a.row)) - Number(isPartialWorkRow(b.row)) : 0) ||
						compareRuns(a.fact, b.fact),
				);
			const header = renderHeaderRule(ordered, safeWidth);
			const showTelemetry = policy.provenance || safeWidth >= TELEMETRY_WIDE_COLS;
			const listed = ordered.slice(0, MAX_LISTED_WORKERS);
			const hidden = ordered.slice(MAX_LISTED_WORKERS);
			const lines = [
				header,
				...listed.map((entry) => renderWorkerRow(entry.row, entry.fact, safeWidth, showTelemetry)),
				...(hidden.length > 0 ? [renderOverflowRow(hidden, safeWidth)] : []),
				...earlierAttentionCue(folded, safeWidth),
			];

			if (memoKey !== null) memo = { key: memoKey, lines };
			return lines;
		},
		invalidate() {
			memo = null;
			feed = null;
			unreadMemo = null;
		},
	};
}
