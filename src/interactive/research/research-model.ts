// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure presentation, hill-climb trajectory chart, and split-pane layout helpers
 * for the built-in Research TUI surface (`/research`).
 *
 * Plots the objective metric trajectory over baseline + iterations (showing both
 * the monotone kept-baseline frontier and kept/rejected candidate points), renders
 * the iteration timeline table and 3-tab inspector (Summary, Samples & CI, Files
 * & Agent), and formats the campaigns list.
 */
import { relative, stampLocal } from "../../core/format-time.js";
import { renderUsdLimit, renderUsdSpend } from "../../core/telemetry/render.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import { aaNoiseStatus } from "../../lib/research/store.js";
import type {
	ResearchCampaignView,
	ResearchCost,
	ResearchGrade,
	ResearchIterationView,
	ResearchRegradeReport,
	ResearchSamples,
	ResearchTrajectoryPoint,
} from "../../lib/research/types.js";
import { selectionLabel, selectionMark } from "../overlay-frame.js";
import { dotSep, GLYPH, padAnsi, pancodeTheme, rule, spinnerFrame } from "../theme/index.js";

const SPLIT_MIN_WIDTH = 96;
const PANE_SEP = ` ${GLYPH.rail} `;
const PANE_SEP_WIDTH = 3;

export type ResearchSplitGrid =
	| { mode: "split"; leftWidth: number; rightWidth: number }
	| { mode: "single"; width: number };

export type ResearchDetailTab = "summary" | "samples" | "agent";

export function researchSplitLayout(totalWidth: number, zoomed: boolean): ResearchSplitGrid {
	const safe = Math.max(1, Math.floor(totalWidth));
	if (zoomed || safe < SPLIT_MIN_WIDTH) return { mode: "single", width: safe };
	const avail = safe - PANE_SEP_WIDTH;
	const leftWidth = Math.max(42, Math.min(64, Math.floor(avail * 0.48)));
	const rightWidth = avail - leftWidth;
	if (rightWidth < 40) return { mode: "single", width: safe };
	return { mode: "split", leftWidth, rightWidth };
}

function fitLine(text: string, width: number): string {
	const clipped = visibleWidth(text) > width ? truncateToWidth(text, width, GLYPH.ellipsis, true) : text;
	return padAnsi(clipped, width);
}

export function zipResearchColumns(
	left: ReadonlyArray<string>,
	right: ReadonlyArray<string>,
	lw: number,
	rw: number,
): string[] {
	const height = Math.max(left.length, right.length);
	const sep = pancodeTheme().fg("border", PANE_SEP);
	const out: string[] = [];
	for (let row = 0; row < height; row++) {
		out.push(`${fitLine(left[row] ?? "", lw)}${sep}${fitLine(right[row] ?? "", rw)}`);
	}
	return out;
}

function formatMetric(value: number | null): string {
	if (value === null || !Number.isFinite(value)) return GLYPH.none;
	const abs = Math.abs(value);
	if (abs === 0) return "0";
	if (abs >= 1e7) return value.toExponential(2);
	if (abs >= 10_000) return value.toFixed(0);
	if (abs >= 100) return value.toFixed(1);
	if (abs >= 1) return value.toFixed(2);
	if (abs >= 0.01) return value.toFixed(4);
	return value.toExponential(2);
}

function formatPct(fraction: number | null): string {
	if (fraction === null || !Number.isFinite(fraction)) return GLYPH.none;
	const pct = fraction * 100;
	const sign = pct > 0 ? "+" : "";
	return `${sign}${pct.toFixed(2)}%`;
}

function formatDeltaColored(delta: number | null, direction: "min" | "max"): string {
	const theme = pancodeTheme();
	if (delta === null || !Number.isFinite(delta)) return theme.fg("annotation", GLYPH.none);
	const text = formatPct(delta);
	const improved = direction === "min" ? delta < 0 : delta > 0;
	if (delta === 0) return theme.fg("annotation", text);
	return improved ? theme.fg("success", text) : theme.fg("error", text);
}

function formatCostValue(cost: ResearchCost | null): string {
	if (cost === null) return GLYPH.none;
	if (cost.kind === "measured") return renderUsdSpend(cost.usd, { estimated: false, unpriced: false });
	if (cost.kind === "estimated") return renderUsdSpend(cost.usd, { estimated: true, unpriced: false });
	if (cost.kind === "free") return "free";
	return `unknown (${cost.reason})`;
}

function formatTotalSpend(view: ResearchCampaignView): string {
	const s = view.spend;
	if (s.usd === 0 && s.unpriced === 0) return "free";
	return renderUsdSpend(s.usd, { estimated: s.estimated, unpriced: s.unpriced > 0 });
}

function stateBadge(view: ResearchCampaignView, tick: number): string {
	const theme = pancodeTheme();
	if (view.state === "running") {
		return view.lockLive
			? theme.style("accent", `${spinnerFrame(tick, true)} RUNNING`, { bold: true })
			: theme.style("warning", "INTERRUPTED", { bold: true });
	}
	const reason = view.stop?.reason ?? "stopped";
	if (reason === "max-iterations" || reason === "max-wall-minutes" || reason === "max-cost-usd") {
		return theme.style("success", reason.toUpperCase(), { bold: true });
	}
	if (reason === "noisy" || reason === "error" || reason === "budget-unenforceable") {
		return theme.style("error", reason.toUpperCase(), { bold: true });
	}
	return theme.fg("annotation", reason.toUpperCase());
}

function outcomeMark(outcome: ResearchIterationView["outcome"], tick: number): string {
	const theme = pancodeTheme();
	switch (outcome) {
		case "ratcheted":
			return theme.fg("success", GLYPH.ok);
		case "running":
			return theme.fg("accent", spinnerFrame(tick, true));
		case "not-improved":
		case "no-op":
		case "duplicate":
			return theme.fg("annotation", GLYPH.hollow);
		case "interrupted":
		case "deadline":
			return theme.fg("warning", GLYPH.cancelled);
		default:
			return theme.fg("error", GLYPH.error);
	}
}

function outcomeLabel(outcome: ResearchIterationView["outcome"]): string {
	const theme = pancodeTheme();
	if (outcome === "ratcheted") return theme.fg("success", "kept");
	if (outcome === "running") return theme.fg("accent", "running");
	if (outcome === "not-improved") return theme.fg("annotation", "not-impr");
	if (outcome === "gate-failed") return theme.fg("error", "gate-fail");
	if (outcome === "agent-failed") return theme.fg("error", "agent-err");
	if (outcome === "measure-failed") return theme.fg("error", "meas-err");
	if (outcome === "out-of-scope") return theme.fg("warning", "scope");
	if (outcome === "protected") return theme.fg("warning", "protect");
	if (outcome === "ratchet-lost") return theme.fg("warning", "cas-lost");
	if (outcome === "interrupted") return theme.fg("warning", "interrupt");
	if (outcome === "deadline") return theme.fg("warning", "deadline");
	return theme.fg("annotation", outcome.slice(0, 9));
}

export function renderResearchHeader(
	view: ResearchCampaignView,
	width: number,
	liveStep: string | null,
	regrade: ResearchRegradeReport | null,
	tick: number,
): string[] {
	const theme = pancodeTheme();
	const sep = dotSep(theme);
	const obj = view.campaign.objective;
	const parts: string[] = [
		theme.style("accent", view.campaign.id, { bold: true }),
		stateBadge(view, tick),
		`${obj.direction} ${obj.metric} (${obj.check})`,
		`${view.countedIterations}/${view.campaign.budget.maxIterations} it`,
		theme.fg("success", `${view.ratchets} kept`),
		formatTotalSpend(view),
	];
	if (view.campaign.budget.maxCostUsd !== undefined) {
		parts.push(`cap ${renderUsdLimit(view.campaign.budget.maxCostUsd)}`);
	}
	if (regrade !== null) {
		parts.push(
			regrade.agrees ? theme.fg("success", `audit ok (${regrade.grades.length})`) : theme.fg("error", "audit DRIFT"),
		);
	}
	if (view.unreadableJournalLines > 0) {
		parts.push(theme.fg("warning", `${view.unreadableJournalLines} torn`));
	}
	const line1 = truncateToWidth(parts.join(sep), width, GLYPH.ellipsis, true);

	const meta: string[] = [];
	if (liveStep) meta.push(theme.fg("accent", liveStep));
	if (view.aa) {
		const noise = aaNoiseStatus(view.aa.grade);
		const noiseStyled =
			noise === "quiet"
				? theme.fg("success", "A/A quiet")
				: noise === "noisy"
					? theme.fg("error", "A/A noisy")
					: theme.fg("warning", "A/A inconclusive");
		meta.push(noiseStyled);
	}
	meta.push(`best ${view.best.slice(0, 10)}`);
	meta.push(`branch ${view.campaign.ref.replace(/^refs\/heads\//u, "")}`);
	if (view.campaign.gates.length > 0) meta.push(`gates: ${view.campaign.gates.join(",")}`);
	if (view.campaign.agent.goal) meta.push(`"${view.campaign.agent.goal.replace(/\s+/gu, " ").trim()}"`);
	const line2 = truncateToWidth(theme.fg("annotation", meta.join(sep)), width, GLYPH.ellipsis, true);
	return [line1, line2];
}

/**
 * Plot the objective metric trajectory over baseline and measured iterations.
 * Shows the monotone kept-baseline frontier plus kept (`ok`) and rejected (`hollow`/`error`)
 * candidate points, scaled cleanly to `[min, max]` with Y-axis labels and cumulative gain.
 */
export function renderHillClimbChart(input: {
	view: ResearchCampaignView;
	selectedStep: number | null;
	width: number;
	plotRows: number;
}): string[] {
	const theme = pancodeTheme();
	const { view, selectedStep, width, plotRows } = input;
	const safeW = Math.max(1, Math.floor(width));
	const safeRows = Math.max(4, Math.min(10, plotRows));
	const obj = view.campaign.objective;
	const sep = dotSep(theme);

	const summaryParts = [
		theme.style("accent", `TRAJECTORY (${obj.direction} ${obj.metric})`, { bold: true }),
		...(view.initialBaseline !== null && view.currentBestValue !== null
			? [
					`${formatMetric(view.initialBaseline)} ${GLYPH.right} ${theme.style("success", formatMetric(view.currentBestValue), { bold: true })} (${formatDeltaColored(view.cumulativeDelta, obj.direction)})`,
				]
			: [theme.fg("annotation", "awaiting measurements")]),
		theme.fg(
			"annotation",
			`${theme.fg("success", GLYPH.ok)} kept  ${theme.fg("warning", GLYPH.hollow)}/${theme.fg("error", GLYPH.error)} rej  ${theme.fg("accent", GLYPH.rule)} best`,
		),
	];
	const headerLine = truncateToWidth(summaryParts.join(sep), safeW, GLYPH.ellipsis, true);

	const points = view.trajectory;
	if (points.length === 0) {
		return [
			headerLine,
			truncateToWidth(
				theme.fg("annotation", "  No measured points yet; trajectory populates after A/A and iteration 1."),
				safeW,
				GLYPH.ellipsis,
				true,
			),
		];
	}

	const yAxisW = 10;
	if (safeW < yAxisW + 6) {
		return [headerLine];
	}
	const plotW = Math.max(4, safeW - yAxisW - 2);
	const visiblePoints: ReadonlyArray<ResearchTrajectoryPoint> =
		points.length > plotW ? points.slice(points.length - plotW) : points;

	let minVal = Number.POSITIVE_INFINITY;
	let maxVal = Number.NEGATIVE_INFINITY;
	for (const pt of visiblePoints) {
		if (pt.value < minVal) minVal = pt.value;
		if (pt.value > maxVal) maxVal = pt.value;
		if (pt.bestAfter < minVal) minVal = pt.bestAfter;
		if (pt.bestAfter > maxVal) maxVal = pt.bestAfter;
	}
	if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
		return [headerLine, theme.fg("annotation", "  Non-finite metric samples.")];
	}
	if (minVal === maxVal) {
		const pad = Math.abs(minVal) > 0 ? Math.abs(minVal) * 0.1 : 1;
		minVal -= pad;
		maxVal += pad;
	}

	const toRow = (val: number): number => {
		const norm = (val - minVal) / (maxVal - minVal);
		return Math.max(0, Math.min(safeRows - 1, Math.round((1 - norm) * (safeRows - 1))));
	};

	const cols = Array.from({ length: safeRows }, () => Array.from({ length: plotW }, () => " "));
	const xCoords: number[] = visiblePoints.map((_, idx) =>
		visiblePoints.length === 1 ? 0 : Math.round((idx / (visiblePoints.length - 1)) * (plotW - 1)),
	);

	// 1. Draw the kept-baseline frontier step line across the plot.
	for (let i = 0; i < visiblePoints.length; i++) {
		const pt = visiblePoints[i];
		const x = xCoords[i] ?? 0;
		const nextX = xCoords[i + 1] ?? x;
		if (!pt) continue;
		const bestRow = toRow(pt.bestAfter);
		for (let cx = x; cx <= nextX; cx++) {
			const rowArr = cols[bestRow];
			if (rowArr && rowArr[cx] === " ") rowArr[cx] = theme.fg("accent", GLYPH.rule);
		}
		const nextPt = visiblePoints[i + 1];
		if (nextPt) {
			const nextBestRow = toRow(nextPt.bestAfter);
			const lo = Math.min(bestRow, nextBestRow);
			const hi = Math.max(bestRow, nextBestRow);
			for (let r = lo; r <= hi; r++) {
				const rowArr = cols[r];
				if (rowArr && rowArr[nextX] === " ") rowArr[nextX] = theme.fg("accent", GLYPH.rail);
			}
		}
	}

	// 2. Plot candidate/baseline markers over the frontier.
	for (let i = 0; i < visiblePoints.length; i++) {
		const pt = visiblePoints[i];
		const x = xCoords[i] ?? 0;
		if (!pt) continue;
		const r = toRow(pt.value);
		const rowArr = cols[r];
		if (!rowArr) continue;
		const isSelected = selectedStep !== null && pt.step === selectedStep;
		let glyph: string;
		if (pt.step === 0) {
			glyph = isSelected
				? theme.style("selectedOption", GLYPH.active, { bold: true, bg: "selectionBackground" })
				: theme.fg("accent", GLYPH.active);
		} else if (pt.kept) {
			glyph = isSelected
				? theme.style("selectedOption", GLYPH.ok, { bold: true, bg: "selectionBackground" })
				: theme.style("success", GLYPH.ok, { bold: true });
		} else {
			const regressed =
				pt.delta !== null && ((obj.direction === "min" && pt.delta > 0) || (obj.direction === "max" && pt.delta < 0));
			const ch = regressed ? GLYPH.error : GLYPH.hollow;
			glyph = isSelected
				? theme.style("selectedOption", ch, { bold: true, bg: "selectionBackground" })
				: regressed
					? theme.fg("error", ch)
					: theme.fg("warning", ch);
		}
		rowArr[x] = glyph;
	}

	const out: string[] = [headerLine];
	const midRow = Math.floor((safeRows - 1) / 2);
	const midVal = (minVal + maxVal) / 2;
	for (let r = 0; r < safeRows; r++) {
		let yLabel = "";
		if (r === 0) yLabel = formatMetric(maxVal);
		else if (r === safeRows - 1) yLabel = formatMetric(minVal);
		else if (r === midRow && safeRows >= 5) yLabel = formatMetric(midVal);
		const fittedLabel = yLabel.length > yAxisW ? yLabel.slice(0, yAxisW) : yLabel.padStart(yAxisW);
		const axis = `${theme.fg("annotation", fittedLabel)} ${theme.fg("border", GLYPH.rail)}`;
		out.push(truncateToWidth(`${axis}${cols[r]?.join("") ?? ""}`, safeW, "", false));
	}

	// X-axis baseline + step tick labels
	const xAxis = `${" ".repeat(yAxisW)} ${theme.fg("border", `${GLYPH.bottomLeft}${GLYPH.rule.repeat(plotW)}`)}`;
	out.push(truncateToWidth(xAxis, safeW, "", false));

	const firstLabel = visiblePoints[0]?.label ?? "";
	const lastLabel = visiblePoints[visiblePoints.length - 1]?.label ?? "";
	const midPoint = visiblePoints.length >= 3 ? visiblePoints[Math.floor(visiblePoints.length / 2)] : null;
	const tickPrefix = " ".repeat(yAxisW + 2);
	if (visiblePoints.length === 1) {
		out.push(truncateToWidth(`${tickPrefix}${theme.fg("annotation", firstLabel)}`, safeW, "", false));
	} else {
		const midText = midPoint ? midPoint.label : "";
		const gapLeft = Math.max(1, Math.floor((plotW - firstLabel.length - lastLabel.length - midText.length) / 2));
		const gapRight = Math.max(1, plotW - firstLabel.length - midText.length - lastLabel.length - gapLeft);
		const ticks = midText
			? `${firstLabel}${" ".repeat(gapLeft)}${midText}${" ".repeat(gapRight)}${lastLabel}`
			: `${firstLabel}${" ".repeat(Math.max(1, plotW - firstLabel.length - lastLabel.length))}${lastLabel}`;
		out.push(truncateToWidth(`${tickPrefix}${theme.fg("annotation", ticks)}`, safeW, "", false));
	}
	return out;
}

export interface ResearchTimelineRow {
	kind: "aa" | "iteration";
	step: number;
	iteration?: ResearchIterationView;
}

export function researchTimelineRows(view: ResearchCampaignView): ResearchTimelineRow[] {
	const rows: ResearchTimelineRow[] = [];
	if (view.aa !== null) rows.push({ kind: "aa", step: 0 });
	for (const iter of view.iterations) {
		rows.push({ kind: "iteration", step: iter.iteration, iteration: iter });
	}
	return rows;
}

export function renderResearchTimelinePane(input: {
	view: ResearchCampaignView;
	rows: ReadonlyArray<ResearchTimelineRow>;
	selectedIndex: number;
	focused: boolean;
	width: number;
	height: number;
	tick: number;
}): string[] {
	const theme = pancodeTheme();
	const { view, rows, selectedIndex, focused, width, height, tick } = input;
	const safeH = Math.max(1, Math.floor(height));
	const lines: string[] = [];
	const dir = view.campaign.objective.direction;

	const ownerMark = focused ? theme.fg("accent", GLYPH.laneOwner) : theme.fg("annotation", GLYPH.laneCurrent);
	lines.push(
		fitLine(
			`${ownerMark} ${theme.style("accent", "ITERATIONS", { bold: true })} ${theme.fg("annotation", `(${view.ratchets} kept / ${view.iterations.length})`)}`,
			width,
		),
	);
	lines.push(focused ? theme.fg("accent", GLYPH.laneRule.repeat(width)) : rule(theme, width));

	const showGates = width >= 46;
	const showHyp = width >= 56;
	const hdr = [
		"  ",
		padAnsi("STEP", 7),
		padAnsi("OUTCOME", 10),
		padAnsi("DELTA", 10),
		...(showGates ? [padAnsi("GATES", 7)] : []),
		...(showHyp ? [padAnsi("HYP", 5)] : []),
		"MEDIAN",
	];
	lines.push(fitLine(theme.fg("annotation", hdr.join("")), width));

	const listRows = Math.max(0, safeH - lines.length);
	if (listRows === 0) {
		return lines.slice(0, safeH);
	}
	if (rows.length === 0) {
		lines.push(fitLine(theme.fg("annotation", "  Waiting for A/A and iterations..."), width));
	} else {
		const start = Math.max(0, Math.min(selectedIndex - Math.floor(listRows / 2), rows.length - listRows));
		const end = Math.min(rows.length, start + listRows);
		for (let idx = start; idx < end; idx++) {
			const item = rows[idx];
			if (!item) continue;
			const isSelected = idx === selectedIndex;
			const mark = selectionMark(isSelected);
			if (item.kind === "aa") {
				const aa = view.aa;
				const noise = aa ? aaNoiseStatus(aa.grade) : "inconclusive";
				const icon =
					noise === "quiet"
						? theme.fg("success", GLYPH.ok)
						: noise === "noisy"
							? theme.fg("error", GLYPH.error)
							: theme.fg("warning", GLYPH.degraded);
				const label = selectionLabel(isSelected, "A/A");
				const outText =
					noise === "quiet"
						? theme.fg("success", "quiet")
						: noise === "noisy"
							? theme.fg("error", "noisy")
							: theme.fg("warning", "inconc");
				const cells = [
					`${mark} `,
					`${icon} `,
					padAnsi(label, 5),
					padAnsi(outText, 10),
					padAnsi(truncateToWidth(formatDeltaColored(aa?.grade.delta ?? null, dir), 9, GLYPH.ellipsis, true), 10),
					...(showGates ? [padAnsi(GLYPH.none, 7)] : []),
					...(showHyp ? [padAnsi(GLYPH.none, 5)] : []),
					formatMetric(aa?.grade.baseMedian ?? null),
				];
				lines.push(fitLine(cells.join(""), width));
			} else {
				const it = item.iteration;
				if (!it) continue;
				const icon = outcomeMark(it.outcome, tick);
				const stepLabel = selectionLabel(isSelected, `#${it.iteration}`);
				const gatePassed = it.gates.filter((g) => g.passed).length;
				const gateCell =
					it.gates.length === 0
						? GLYPH.none
						: gatePassed === it.gates.length
							? theme.fg("success", `${gatePassed}/${it.gates.length}`)
							: theme.fg("error", `${gatePassed}/${it.gates.length}`);
				const hypCell =
					it.hypothesisVerdict === "supported"
						? theme.fg("success", "sup")
						: it.hypothesisVerdict === "refuted"
							? theme.fg("error", "ref")
							: it.hypothesisVerdict === "inconclusive"
								? theme.fg("annotation", "inc")
								: GLYPH.none;
				const cells = [
					`${mark} `,
					`${icon} `,
					padAnsi(truncateToWidth(stepLabel, 5, "", false), 5),
					padAnsi(outcomeLabel(it.outcome), 10),
					padAnsi(truncateToWidth(formatDeltaColored(it.grade?.delta ?? null, dir), 9, GLYPH.ellipsis, true), 10),
					...(showGates ? [padAnsi(gateCell, 7)] : []),
					...(showHyp ? [padAnsi(hypCell, 5)] : []),
					formatMetric(it.grade?.candidateMedian ?? null),
				];
				lines.push(fitLine(cells.join(""), width));
			}
		}
	}

	while (lines.length < safeH) lines.push(" ".repeat(width));
	return lines.slice(0, safeH);
}

function renderGradeSection(
	grade: ResearchGrade,
	direction: "min" | "max",
	regradeAgrees: boolean | null,
	width: number,
): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	const kv = (label: string, value: string): void => {
		const prefix = `${theme.fg("annotation", label.padEnd(13))} `;
		const wrapped = wrapTextWithAnsi(value, Math.max(12, width - 14));
		out.push(`${prefix}${wrapped[0] ?? ""}`);
		for (const cont of wrapped.slice(1)) out.push(`${" ".repeat(14)}${cont}`);
	};
	kv("Verdict", `${grade.verdict} (${grade.classification})`);
	kv("Medians", `${formatMetric(grade.baseMedian)} ${GLYPH.right} ${formatMetric(grade.candidateMedian)}`);
	kv("Delta", formatDeltaColored(grade.delta, direction));
	kv(
		"95% CI",
		grade.ci !== null ? `[${formatPct(grade.ci.low)}, ${formatPct(grade.ci.high)}]` : theme.fg("annotation", GLYPH.none),
	);
	kv("Bootstrap", `seed ${grade.seed}, ${grade.resamples} resamples`);
	if (regradeAgrees !== null) {
		kv(
			"Audit",
			regradeAgrees
				? theme.fg("success", `${GLYPH.ok} recomputed grade matches journal`)
				: theme.fg("error", `${GLYPH.error} recomputed grade DISAGREES with journal`),
		);
	}
	return out;
}

function buildSummaryTab(
	view: ResearchCampaignView,
	row: ResearchTimelineRow | null,
	regrade: ResearchRegradeReport | null,
	width: number,
): string[] {
	const theme = pancodeTheme();
	const dir = view.campaign.objective.direction;
	const out: string[] = [];
	const kv = (label: string, value: string): void => {
		const prefix = `${theme.fg("annotation", label.padEnd(13))} `;
		const wrapped = wrapTextWithAnsi(value, Math.max(12, width - 14));
		out.push(`${prefix}${wrapped[0] ?? ""}`);
		for (const cont of wrapped.slice(1)) out.push(`${" ".repeat(14)}${cont}`);
	};

	if (!row) {
		if (view.stop) {
			kv("Stop", `${view.stop.reason}${view.stop.detail ? ` ${GLYPH.sep} ${view.stop.detail}` : ""}`);
			return out;
		}
		return [theme.fg("annotation", "No iterations recorded yet.")];
	}

	if (row.kind === "aa") {
		const aa = view.aa;
		if (!aa) return [theme.fg("annotation", "No A/A noise check recorded.")];
		const noise = aaNoiseStatus(aa.grade);
		out.push(theme.style("accent", "Baseline A/A Noise Check", { bold: true }));
		kv("Status", `${noise}${aa.allowed ? " (allowed)" : ""}`);
		kv("Base commit", view.campaign.base.slice(0, 12));
		const audit = regrade?.grades.find((g) => g.of === "aa");
		out.push(...renderGradeSection(aa.grade, dir, audit ? audit.agrees : null, width));
		if (view.stop && view.stop.reason === "noisy" && view.stop.detail) {
			out.push("");
			kv("Stopped", view.stop.detail);
		}
		return out;
	}

	const it = row.iteration;
	if (!it) return [theme.fg("annotation", "Select an iteration.")];
	kv("Outcome", `${outcomeLabel(it.outcome)}${it.detail ? ` ${GLYPH.sep} ${it.detail}` : ""}`);
	if (it.startedAt) kv("Started", stampLocal(it.startedAt));
	kv("Parent", it.parent.slice(0, 12));
	if (it.commit) kv("Commit", it.commit.slice(0, 12));
	kv("Cost", formatCostValue(it.cost));

	if (it.grade) {
		out.push("");
		out.push(theme.style("accent", "Measurement Grade", { bold: true }));
		const audit = regrade?.grades.find((g) => g.of === it.iteration);
		out.push(...renderGradeSection(it.grade, dir, audit ? audit.agrees : null, width));
	}

	if (it.gates.length > 0) {
		out.push("");
		out.push(theme.style("accent", "Gates", { bold: true }));
		for (const gate of it.gates) {
			const mark = gate.passed ? theme.fg("success", GLYPH.ok) : theme.fg("error", GLYPH.error);
			const tally = gate.tally
				? ` (${gate.tally.passed} pass, ${gate.tally.failed} fail${gate.tally.skipped ? `, ${gate.tally.skipped} skip` : ""})`
				: "";
			out.push(`  ${mark} ${gate.check}${theme.fg("annotation", `${tally} ${gate.execution}`)}`);
			if (gate.summary.trim().length > 0) {
				for (const wrapped of wrapTextWithAnsi(theme.fg("annotation", `    ${gate.summary.trim()}`), width).slice(0, 3)) {
					out.push(wrapped);
				}
			}
		}
	}

	if (it.hypothesis || it.claims.length > 0) {
		out.push("");
		out.push(theme.style("accent", "Hypothesis & Claims", { bold: true }));
		if (it.hypothesis) {
			kv("Hypothesis", `${it.hypothesis}${it.hypothesisVerdict ? ` (${it.hypothesisVerdict})` : ""}`);
		}
		if (it.claims.length > 0) kv("Claims", it.claims.join(", "));
	}

	if (it.autonomy && (it.autonomy.halted || it.autonomy.openDecisions.length > 0)) {
		out.push("");
		out.push(theme.style("warning", "Contained Yolo Open Decisions", { bold: true }));
		if (it.autonomy.halted) kv("Halted", `${it.autonomy.halted.kind}: ${it.autonomy.halted.detail}`);
		for (const dec of it.autonomy.openDecisions.slice(0, 6)) {
			out.push(truncateToWidth(`  ${dec.tool} (${dec.kind}): ${dec.command}`, width, GLYPH.ellipsis, true));
		}
		if (it.autonomy.openDecisionsOmitted > 0) {
			out.push(theme.fg("annotation", `  +${it.autonomy.openDecisionsOmitted} more omitted`));
		}
	}

	return out;
}

function buildSamplesTab(view: ResearchCampaignView, samples: ResearchSamples | null, width: number): string[] {
	const theme = pancodeTheme();
	if (!samples || samples.pairs.length === 0) {
		return [theme.fg("annotation", "No raw trial samples recorded for this step.")];
	}
	const dir = view.campaign.objective.direction;
	const out: string[] = [
		theme.style("accent", `Interleaved Trials (${samples.pairs.length} pairs, ${samples.metric})`, { bold: true }),
		theme.fg("annotation", `base ${samples.baseCommit.slice(0, 10)} vs cand ${samples.candidateCommit.slice(0, 10)}`),
		"",
		theme.fg(
			"annotation",
			`${padAnsi("PAIR", 6)}${padAnsi("BASE", 13)}${padAnsi("CANDIDATE", 13)}${padAnsi("DELTA", 11)}BAR`,
		),
	];

	const maxVal = samples.pairs.reduce((m, p) => Math.max(m, Math.abs(p.base), Math.abs(p.candidate)), 0) || 1;
	const barW = Math.max(6, Math.min(20, width - 45));
	for (let i = 0; i < samples.pairs.length; i++) {
		const pair = samples.pairs[i];
		if (!pair) continue;
		const delta =
			pair.base === 0 ? (pair.candidate === 0 ? 0 : null) : (pair.candidate - pair.base) / Math.abs(pair.base);
		const filled = Math.max(1, Math.min(barW, Math.round((Math.abs(pair.candidate) / maxVal) * barW)));
		const improved = delta !== null && (dir === "min" ? delta < 0 : delta > 0);
		const bar = theme.fg(improved ? "success" : "annotation", GLYPH.barFull.repeat(filled));
		out.push(
			truncateToWidth(
				`${padAnsi(`#${i + 1}`, 6)}${padAnsi(formatMetric(pair.base), 13)}${padAnsi(formatMetric(pair.candidate), 13)}${padAnsi(formatDeltaColored(delta, dir), 11)}${bar}`,
				width,
				GLYPH.ellipsis,
				true,
			),
		);
	}
	return out;
}

function buildAgentTab(
	view: ResearchCampaignView,
	row: ResearchTimelineRow | null,
	width: number,
	runnerStep?: string | null,
	runnerTail?: ReadonlyArray<string>,
): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	const kv = (label: string, value: string): void => {
		const prefix = `${theme.fg("annotation", label.padEnd(12))} `;
		const wrapped = wrapTextWithAnsi(value, Math.max(12, width - 13));
		out.push(`${prefix}${wrapped[0] ?? ""}`);
		for (const cont of wrapped.slice(1)) out.push(`${" ".repeat(13)}${cont}`);
	};

	if (row?.kind === "iteration" && row.iteration) {
		const it = row.iteration;
		out.push(theme.style("accent", `Changed Files (${it.changed.length})`, { bold: true }));
		if (it.changed.length === 0) out.push(theme.fg("annotation", "  (none)"));
		else
			for (const file of it.changed) out.push(`  ${truncateToWidth(file, Math.max(10, width - 2), GLYPH.ellipsis, true)}`);

		out.push("");
		out.push(theme.style("accent", "Agent Run", { bold: true }));
		if (!it.agent) {
			out.push(theme.fg("annotation", "  Agent run not settled yet."));
		} else {
			kv("Exit", it.agent.exitCode === null ? GLYPH.none : String(it.agent.exitCode));
			if (it.agent.outcome) kv("Outcome", it.agent.outcome);
			if (it.agent.sessionId) kv("Session", it.agent.sessionId);
			if (it.agent.summary.trim().length > 0) {
				out.push("");
				for (const line of it.agent.summary.split("\n")) {
					if (line.length === 0) out.push("");
					else out.push(...wrapTextWithAnsi(theme.fg("assistantProse", line), width));
				}
			}
		}
	} else {
		out.push(theme.fg("annotation", "Select an iteration row to view its changed files and agent summary."));
	}

	out.push("");
	out.push(theme.style("accent", "Campaign Policy", { bold: true }));
	kv("Autonomy", view.campaign.agent.autonomy);
	if (view.campaign.agent.connection && view.campaign.agent.model) {
		kv("Model", `${view.campaign.agent.connection}/${view.campaign.agent.model}`);
	}
	kv("Scope", view.campaign.scope.length > 0 ? view.campaign.scope.join(", ") : "(all unprotected)");
	kv("Protected", `${view.campaign.protected.length} paths`);
	if (view.stop) {
		kv("Stop", `${view.stop.reason}${view.stop.detail ? ` (${view.stop.detail})` : ""}`);
	}
	if (runnerTail && runnerTail.length > 0) {
		out.push("");
		out.push(
			theme.style("accent", `Runner Log${runnerStep ? ` (${runnerStep})` : ""}`, {
				bold: true,
			}),
		);
		for (const line of runnerTail.slice(-12)) {
			out.push(truncateToWidth(`  ${line}`, width, GLYPH.ellipsis, true));
		}
	}
	return out;
}

export function renderResearchDetailPane(input: {
	view: ResearchCampaignView;
	row: ResearchTimelineRow | null;
	samples: ResearchSamples | null;
	regrade: ResearchRegradeReport | null;
	tab: ResearchDetailTab;
	scrollOffset: number;
	focused: boolean;
	width: number;
	height: number;
	runnerStep?: string | null;
	runnerTail?: ReadonlyArray<string>;
}): { lines: string[]; maxScroll: number } {
	const theme = pancodeTheme();
	const { view, row, samples, regrade, tab, scrollOffset, focused, width, height, runnerStep, runnerTail } = input;
	const safeH = Math.max(1, Math.floor(height));
	const lines: string[] = [];

	const ownerMark = focused ? theme.fg("accent", GLYPH.laneOwner) : theme.fg("annotation", GLYPH.laneCurrent);
	const tabs: Array<{ id: ResearchDetailTab; label: string }> = [
		{ id: "summary", label: "1:Summary" },
		{ id: "samples", label: "2:Samples" },
		{ id: "agent", label: "3:Files/Agent" },
	];
	const tabBar = tabs
		.map((t) =>
			t.id === tab
				? theme.style("selectedOption", `[${t.label}]`, { bold: true, bg: "selectionBackground" })
				: theme.fg("annotation", t.label),
		)
		.join(" ");
	const heading = !row ? "Details" : row.kind === "aa" ? "Baseline A/A" : `Iteration #${row.step}`;
	lines.push(fitLine(`${ownerMark} ${theme.style("accent", heading, { bold: true })}`, width));
	lines.push(fitLine(tabBar, width));
	lines.push(focused ? theme.fg("accent", GLYPH.laneRule.repeat(width)) : rule(theme, width));

	const bodyH = Math.max(0, safeH - lines.length);
	if (bodyH === 0) {
		return { lines: lines.slice(0, safeH), maxScroll: 0 };
	}
	const body =
		tab === "summary"
			? buildSummaryTab(view, row, regrade, width)
			: tab === "samples"
				? buildSamplesTab(view, samples, width)
				: buildAgentTab(view, row, width, runnerStep, runnerTail);

	const maxScroll = Math.max(0, body.length - bodyH);
	const clamped = Math.max(0, Math.min(scrollOffset, maxScroll));
	for (const line of body.slice(clamped, clamped + bodyH)) {
		lines.push(fitLine(line, width));
	}
	while (lines.length < safeH) lines.push(" ".repeat(width));
	return { lines: lines.slice(0, safeH), maxScroll };
}

export function renderResearchListLines(
	campaigns: ReadonlyArray<ResearchCampaignView>,
	selectedIndex: number,
	width: number,
	tick: number,
): string[] {
	const theme = pancodeTheme();
	const sep = dotSep(theme);
	if (campaigns.length === 0) {
		return [
			theme.fg("annotation", "No research campaigns found under .pancode/data/research/."),
			theme.fg("annotation", "Press n to configure and launch a hill-climb campaign from .pancode/verifiers.yaml."),
		];
	}
	return campaigns.map((item, idx) => {
		const isSelected = idx === selectedIndex;
		const mark = selectionMark(isSelected);
		const id = selectionLabel(isSelected, item.campaign.id);
		const obj = item.campaign.objective;
		const gain =
			item.cumulativeDelta !== null
				? formatDeltaColored(item.cumulativeDelta, obj.direction)
				: theme.fg("annotation", GLYPH.none);
		const when = relative(item.campaign.createdAt, Date.now(), { compact: true });
		const row = `${mark} ${[
			id,
			stateBadge(item, tick),
			`${obj.direction} ${obj.metric} (${obj.check})`,
			`${item.ratchets} kept / ${item.countedIterations}/${item.campaign.budget.maxIterations}`,
			gain,
			when,
		].join(sep)}`;
		return truncateToWidth(row, width, GLYPH.ellipsis, true);
	});
}
