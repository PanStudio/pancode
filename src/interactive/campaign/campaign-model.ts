// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure presentation and split-pane layout helpers for the built-in Campaign TUI
 * surface (`/campaign`).
 *
 * Computes split-pane (Matrix + Entry Inspector) and side-by-side 2-column
 * comparison geometry, formats campaign roster tables, structured entry detail
 * tabs (overview, context & cache, live output, stderr), explicit baseline vs
 * candidate delta comparisons, and discovered campaign list rows.
 */
import { formatCount, formatElapsed, relative, stampLocal } from "../../core/format-time.js";
import type { ConnectionStatus } from "../../domains/providers/index.js";
import { modelIdsForStatus } from "../../domains/providers/index.js";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../../engine/tui.js";
import type {
	CampaignAggregate,
	CampaignEntryResult,
	CampaignEntryStatus,
	CampaignLiveStream,
	CampaignSummary,
} from "../../lib/campaign/types.js";
import { centeredWindow, selectionLabel, selectionMark } from "../overlay-frame.js";
import { dotSep, GLYPH, padAnsi, pancodeTheme, rule, spinnerFrame, zipPaneColumns } from "../theme/index.js";

const SPLIT_MIN_WIDTH = 96;
const COMPARE_MIN_WIDTH = 72;
const PANE_SEP_WIDTH = 3;

export type CampaignSplitGrid =
	| { mode: "split"; leftWidth: number; rightWidth: number }
	| { mode: "single"; width: number };

export type CampaignCompareGrid =
	| { mode: "columns"; leftWidth: number; rightWidth: number }
	| { mode: "single"; width: number };

export type CampaignDetailTab = "overview" | "context" | "output" | "stderr";

export interface CampaignModelOption {
	key: string;
	connection: string;
	model: string;
	available: boolean;
	reason: string;
}

export function campaignSplitLayout(totalWidth: number, zoomed: boolean): CampaignSplitGrid {
	const safe = Math.max(1, Math.floor(totalWidth));
	if (zoomed || safe < SPLIT_MIN_WIDTH) return { mode: "single", width: safe };
	const avail = safe - PANE_SEP_WIDTH;
	const leftWidth = Math.max(46, Math.min(72, Math.floor(avail * 0.52)));
	const rightWidth = avail - leftWidth;
	if (rightWidth < 38) return { mode: "single", width: safe };
	return { mode: "split", leftWidth, rightWidth };
}

export function campaignCompareLayout(totalWidth: number): CampaignCompareGrid {
	const safe = Math.max(1, Math.floor(totalWidth));
	if (safe < COMPARE_MIN_WIDTH) return { mode: "single", width: safe };
	const avail = safe - PANE_SEP_WIDTH;
	const leftWidth = Math.ceil(avail / 2);
	const rightWidth = avail - leftWidth;
	return { mode: "columns", leftWidth, rightWidth };
}

export function campaignModelOptions(statuses: ReadonlyArray<ConnectionStatus>): CampaignModelOption[] {
	const seen = new Set<string>();
	const options: CampaignModelOption[] = [];
	for (const status of statuses) {
		const connId = status.connection.id;
		const models = new Set<string>(modelIdsForStatus(status));
		if (typeof status.connection.defaultModel === "string" && status.connection.defaultModel.trim().length > 0) {
			models.add(status.connection.defaultModel.trim());
		}
		for (const model of models) {
			const key = `${connId}/${model}`;
			if (seen.has(key)) continue;
			seen.add(key);
			options.push({
				key,
				connection: connId,
				model,
				available: status.available,
				reason: status.reason ?? "",
			});
		}
	}
	options.sort((a, b) => Number(b.available) - Number(a.available) || a.key.localeCompare(b.key));
	return options;
}

function campaignEntryName(summary: CampaignSummary, entry: CampaignEntryResult): string {
	return summary.record.repeat > 1 ? `${entry.label} r${entry.repetition + 1}` : entry.label;
}

/** Tone, glyph and badge per entry status; a status this build does not know reads as failed. */
const STATUS_LOOK = {
	completed: { tone: "success", glyph: GLYPH.ok, badge: "done" },
	running: { tone: "accent", glyph: GLYPH.running, badge: "running" },
	queued: { tone: "annotation", glyph: GLYPH.queued, badge: "queued" },
	unscripted: { tone: "warning", glyph: "?", badge: "unscript" },
	"timed-out": { tone: "warning", glyph: GLYPH.degraded, badge: "timeout" },
	canceled: { tone: "annotation", glyph: GLYPH.cancelled, badge: "canceled" },
	error: { tone: "error", glyph: GLYPH.error, badge: "error" },
	failed: { tone: "error", glyph: GLYPH.error, badge: "failed" },
} as const satisfies Record<CampaignEntryStatus, { tone: string; glyph: string; badge: string }>;

function statusLook(status: CampaignEntryStatus) {
	return STATUS_LOOK[status] ?? STATUS_LOOK.failed;
}

function statusMark(status: CampaignEntryStatus, tick: number): string {
	const look = statusLook(status);
	return pancodeTheme().fg(look.tone, status === "running" ? spinnerFrame(tick, true) : look.glyph);
}

function statusBadge(status: CampaignEntryStatus): string {
	const look = statusLook(status);
	return pancodeTheme().fg(look.tone, look.badge);
}

function aggregateBadge(aggregate: CampaignAggregate): string {
	const theme = pancodeTheme();
	switch (aggregate) {
		case "pass":
			return theme.style("success", "PASS", { bold: true });
		case "partial":
			return theme.style("warning", "PARTIAL", { bold: true });
		case "fail":
			return theme.style("error", "FAIL", { bold: true });
		case "running":
			return theme.style("accent", "RUNNING", { bold: true });
		default:
			return theme.fg("annotation", "EMPTY");
	}
}

function completionText(entry: CampaignEntryResult): string {
	const c = entry.completion;
	if (c === null) return GLYPH.none;
	return c.claimed === c.assessed ? c.assessed : `${c.claimed ?? "none"}>${c.assessed}`;
}

function gradeText(entry: CampaignEntryResult): string {
	if (entry.grade === null) return GLYPH.none;
	if (entry.grade.error !== null && entry.grade.checks.length === 0) return "err";
	return `${entry.grade.passed}/${entry.grade.total}`;
}

function contextFillText(entry: CampaignEntryResult): string {
	const ctx = entry.context;
	if (ctx === null || ctx.peakContextTokens === null) return GLYPH.none;
	const peak = formatCount(ctx.peakContextTokens);
	return ctx.window === null ? peak : `${peak}/${formatCount(ctx.window)}`;
}

function tokensShortText(entry: CampaignEntryResult): string {
	const t = entry.metrics.tokens;
	if (t === null) return GLYPH.none;
	return `${formatCount(t.input)}/${formatCount(t.output)}`;
}

function wallText(entry: CampaignEntryResult): string {
	if (entry.wallMs !== null) return formatElapsed(entry.wallMs);
	if (entry.status === "running" && entry.startedAt !== null) {
		const started = Date.parse(entry.startedAt);
		if (Number.isFinite(started)) return formatElapsed(Math.max(0, Date.now() - started));
	}
	return GLYPH.none;
}

function tallyPairs(counts: Record<string, number>): string {
	return Object.entries(counts)
		.map(([k, v]) => `${k} ${v}`)
		.join(", ");
}

export function fitLine(text: string, width: number): string {
	const clipped = visibleWidth(text) > width ? truncateToWidth(text, width, GLYPH.ellipsis, true) : text;
	return padAnsi(clipped, width);
}

/** The list move a key asks for: -1 for up or `k`, 1 for down or `j`, 0 for any other key. */
export function navStep(data: string, key: string): -1 | 0 | 1 {
	if (matchesKey(data, "up") || key === "k") return -1;
	return matchesKey(data, "down") || key === "j" ? 1 : 0;
}

/** A tab or pane name: bracketed on the selection background when active, annotation ink otherwise. */
export function tabLabel(active: boolean, label: string): string {
	const theme = pancodeTheme();
	return active
		? theme.style("selectedOption", `[${label}]`, { bold: true, bg: "selectionBackground" })
		: theme.fg("annotation", label);
}

/** The narrow-layout row naming which of the list and Detail panes is showing, and why only one is. */
export function paneSwitcherLine(listLabel: string, listActive: boolean, zoomed: boolean, width: number): string {
	const modeTag = zoomed ? "zoomed, z unzooms" : "narrow, Tab switches";
	return truncateToWidth(
		`${tabLabel(listActive, listLabel)}  ${tabLabel(!listActive, "Detail")}  ${pancodeTheme().fg("annotation", `(${modeTag})`)}`,
		width,
		GLYPH.ellipsis,
		true,
	);
}

/** A `label value` writer into `out`: the label padded to `labelWidth`, the value wrapped under it. */
export function kvWriter(out: string[], width: number, labelWidth: number): (label: string, value: string) => void {
	const theme = pancodeTheme();
	const indent = labelWidth + 1;
	return (label, value) => {
		const wrapped = wrapTextWithAnsi(value, Math.max(12, width - indent));
		out.push(`${theme.fg("annotation", label.padEnd(labelWidth))} ${wrapped[0] ?? ""}`);
		for (const cont of wrapped.slice(1)) out.push(`${" ".repeat(indent)}${cont}`);
	};
}

export function renderCampaignHeader(
	summary: CampaignSummary,
	width: number,
	progress: string | null,
	tick: number,
): string[] {
	const theme = pancodeTheme();
	const { record, aggregate, totals } = summary;
	const parts: string[] = [
		theme.style("accent", record.id, { bold: true }),
		aggregateBadge(aggregate),
		`${totals.completed}/${totals.total} done`,
	];
	if (totals.running > 0) parts.push(theme.fg("accent", `${spinnerFrame(tick, true)} ${totals.running} live`));
	if (totals.failed + totals.error > 0) parts.push(theme.fg("error", `${totals.failed + totals.error} fail`));
	if (totals.unscripted > 0) parts.push(theme.fg("warning", `${totals.unscripted} unscript`));
	if (totals.timedOut > 0) parts.push(theme.fg("warning", `${totals.timedOut} timeout`));
	if (totals.gradeTotal > 0) parts.push(`grade ${totals.gradePassed}/${totals.gradeTotal}`);
	if (record.arm !== null) parts.push(theme.fg("accent", `arm ${record.arm}`));
	if (totals.hasTokens) {
		parts.push(`tok ${formatCount(totals.inputTokens)}in/${formatCount(totals.outputTokens)}out`);
	}
	if (totals.wallMs > 0) parts.push(formatElapsed(totals.wallMs));
	const sep = dotSep(theme);
	const line1 = truncateToWidth(parts.join(sep), width, GLYPH.ellipsis, true);

	const metaParts: string[] = [];
	if (progress) metaParts.push(theme.fg("accent", progress));
	if (record.prompt) metaParts.push(`"${record.prompt.replace(/\s+/gu, " ").trim()}"`);
	else metaParts.push(record.out);
	const line2 = truncateToWidth(theme.fg("annotation", metaParts.join(sep)), width, GLYPH.ellipsis, true);
	return [line1, line2];
}

export function renderCampaignMatrixPane(input: {
	summary: CampaignSummary;
	selectedIndex: number;
	pinnedIndex: number | null;
	focused: boolean;
	width: number;
	height: number;
	tick: number;
}): string[] {
	const theme = pancodeTheme();
	const { summary, selectedIndex, pinnedIndex, focused, width, height, tick } = input;
	const safeH = Math.max(1, Math.floor(height));
	const entries = summary.record.entries;
	const lines: string[] = [];

	const ownerMark = focused ? theme.fg("accent", GLYPH.laneOwner) : theme.fg("annotation", GLYPH.laneCurrent);
	const title = `${ownerMark} ${theme.style("accent", "ROSTER MATRIX", { bold: true })} ${theme.fg("annotation", `(${entries.length})`)}`;
	lines.push(fitLine(title, width));
	lines.push(focused ? theme.fg("accent", GLYPH.laneRule.repeat(width)) : rule(theme, width));

	const showGrade = width >= 54;
	const showRefusals = width >= 66;
	const showTokens = width >= 78;
	const showContext = width >= 92;
	const labelW = Math.max(
		14,
		width - 2 - 2 - 9 - (showGrade ? 7 : 0) - (showRefusals ? 8 : 0) - (showTokens ? 12 : 0) - (showContext ? 12 : 0) - 7,
	);

	const headerCells = [
		"  ",
		padAnsi("ENTRY", labelW + 2),
		padAnsi("STATUS", 9),
		...(showGrade ? [padAnsi("GRADE", 7)] : []),
		...(showRefusals ? [padAnsi("REF h/t", 8)] : []),
		...(showTokens ? [padAnsi("TOK in/out", 12)] : []),
		...(showContext ? [padAnsi("CTX", 12)] : []),
		padAnsi("WALL", 7),
	];
	lines.push(fitLine(theme.fg("annotation", headerCells.join("")), width));

	const listRows = Math.max(0, safeH - lines.length);
	if (listRows === 0) {
		return lines.slice(0, safeH);
	}
	if (entries.length === 0) {
		lines.push(fitLine(theme.fg("annotation", "  No campaign entries found."), width));
	} else {
		const [start, end] = centeredWindow(entries.length, selectedIndex, listRows);
		for (let idx = start; idx < end; idx++) {
			const entry = entries[idx];
			if (!entry) continue;
			const isSelected = idx === selectedIndex;
			const isPinned = idx === pinnedIndex;
			const nameRaw = `${isPinned ? "[P] " : ""}${campaignEntryName(summary, entry)}`;
			const nameClipped = truncateToWidth(nameRaw, labelW, GLYPH.ellipsis, true);
			const mark = selectionMark(isSelected);
			const stIcon = statusMark(entry.status, tick);
			const nameCell = isSelected ? selectionLabel(true, nameClipped) : nameClipped;
			const cells = [
				`${mark} `,
				`${stIcon} `,
				padAnsi(nameCell, labelW),
				padAnsi(statusBadge(entry.status), 9),
				...(showGrade ? [padAnsi(gradeText(entry), 7)] : []),
				...(showRefusals
					? [padAnsi(`${entry.metrics.refusals.hookBlocks}/${entry.metrics.refusals.toolRefusals}`, 8)]
					: []),
				...(showTokens ? [padAnsi(tokensShortText(entry), 12)] : []),
				...(showContext ? [padAnsi(contextFillText(entry), 12)] : []),
				padAnsi(wallText(entry), 7),
			];
			lines.push(fitLine(cells.join(""), width));
		}
	}

	while (lines.length < safeH) lines.push(" ".repeat(width));
	return lines.slice(0, safeH);
}

function buildOverviewBody(entry: CampaignEntryResult, width: number): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	const kv = kvWriter(out, width, 13);

	kv("Route", `${entry.connection}/${entry.model}${entry.thinking ? ` @${entry.thinking}` : ""}`);
	kv(
		"Status",
		`${statusBadge(entry.status)}${entry.exitCode !== null ? theme.fg("annotation", ` (exit ${entry.exitCode})`) : ""}${entry.wallMs !== null ? theme.fg("annotation", ` ${GLYPH.sep} ${formatElapsed(entry.wallMs)}`) : ""}`,
	);
	if (entry.startedAt) kv("Started", stampLocal(entry.startedAt));
	if (entry.arm) kv("Arm", entry.arm);

	kv("Completion", completionText(entry));
	if ((entry.completion?.facts.length ?? 0) > 0) {
		kv("Open facts", theme.fg("warning", entry.completion?.facts.join(", ") ?? ""));
	}
	if (entry.verification) {
		const v = entry.verification;
		const detail = v.outcomeDetail ? ` (${v.outcomeDetail})` : "";
		kv("Verify", `${v.outcome}${detail}`);
		if (v.causes.length > 0) kv("Causes", v.causes.join(", "));
		for (const chk of v.checks) {
			const mark = chk.status === "passed" ? theme.fg("success", GLYPH.ok) : theme.fg("error", GLYPH.error);
			out.push(
				`  ${mark} ${truncateToWidth(`${chk.command} (${chk.status})`, Math.max(10, width - 4), GLYPH.ellipsis, true)}`,
			);
		}
	}

	if (entry.grade) {
		out.push("");
		const g = entry.grade;
		out.push(theme.style("accent", `Grader ${g.passed}/${g.total}`, { bold: true }));
		if (g.error) out.push(theme.fg("error", `  ${g.error}`));
		for (const chk of g.checks) {
			const mark = chk.passed ? theme.fg("success", GLYPH.ok) : theme.fg("error", GLYPH.error);
			const meta = `${chk.validation ?? chk.execution} ${formatElapsed(chk.durationMs)}`;
			out.push(`  ${mark} ${chk.id} ${theme.fg("annotation", meta)}`);
		}
	}

	out.push("");
	out.push(theme.style("accent", "Gates & Guards", { bold: true }));
	const g = entry.metrics.gates;
	kv(
		"Gates",
		g.reached.length > 0
			? `${g.reached.length} (${g.reached.join(", ")})`
			: `${g.interviews} interviews, ${g.answered} answered`,
	);
	kv(
		"Refusals",
		`hooks ${entry.metrics.refusals.hookBlocks}, tools ${entry.metrics.refusals.toolRefusals}, loop-guard ${entry.metrics.loopGuardBlocks}`,
	);
	if (entry.unscripted) {
		kv(
			"Unscripted",
			theme.fg(
				"warning",
				`${entry.unscripted.checkpoint ?? entry.unscripted.header ?? entry.unscripted.question ?? entry.unscripted.kind}: ${entry.unscripted.reason}`,
			),
		);
	}
	if ((entry.scriptedAnswers?.length ?? 0) > 0) {
		const matched = entry.scriptedAnswers?.filter((a) => a.unused !== true) ?? [];
		const unused = entry.scriptedAnswers?.filter((a) => a.unused === true) ?? [];
		if (matched.length > 0) kv("Scripted", `${matched.length} matched (${matched.map((a) => a.rule).join(", ")})`);
		if (unused.length > 0) kv("Unused rules", `${unused.length} (${unused.map((a) => a.rule).join(", ")})`);
	}

	if (entry.desk) {
		out.push("");
		out.push(theme.style("accent", `Probe ${entry.desk.extension}:${entry.desk.command}`, { bold: true }));
		if (entry.desk.error) {
			out.push(...wrapTextWithAnsi(theme.fg("error", entry.desk.error), width));
		} else if (entry.desk.text) {
			out.push(...wrapTextWithAnsi(entry.desk.text, width));
		}
	}

	if (entry.error) {
		out.push("");
		out.push(theme.style("error", "Error", { bold: true }));
		out.push(...wrapTextWithAnsi(theme.fg("error", entry.error), width));
	}

	return out;
}

function buildContextBody(entry: CampaignEntryResult, width: number): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	const kv = kvWriter(out, width, 15);

	out.push(theme.style("accent", "Tokens", { bold: true }));
	const t = entry.metrics.tokens;
	if (t === null) {
		out.push(theme.fg("annotation", "  No provider-measured tokens recorded."));
	} else {
		kv("Input total", formatCount(t.input));
		kv("Fresh input", t.fresh === null ? GLYPH.none : formatCount(t.fresh));
		kv("Cached input", t.cached === null ? GLYPH.none : formatCount(t.cached));
		kv("Output", formatCount(t.output));
		if (t.input > 0 && t.cached !== null) {
			const hitPct = Math.round((t.cached / t.input) * 100);
			kv("Cache share", `${hitPct}%`);
		}
		if (t.unsplitCalls) kv("Unsplit calls", String(t.unsplitCalls));
	}

	out.push("");
	out.push(theme.style("accent", "Context Engine", { bold: true }));
	const ctx = entry.context;
	if (ctx === null) {
		out.push(theme.fg("annotation", "  No session journals found under entry home."));
		return out;
	}
	kv("Sessions / Calls", `${ctx.sessions} sessions, ${ctx.calls} model calls`);
	if (ctx.peakContextTokens !== null) {
		const pct = ctx.window && ctx.window > 0 ? ` (${Math.round((ctx.peakContextTokens / ctx.window) * 100)}%)` : "";
		kv(
			"Peak context",
			`${formatCount(ctx.peakContextTokens)}${ctx.window !== null ? ` / ${formatCount(ctx.window)}${pct}` : ""}`,
		);
		if (ctx.window && ctx.window > 0) {
			const barW = Math.max(10, Math.min(28, width - 18));
			const filled = Math.min(barW, Math.round((ctx.peakContextTokens / ctx.window) * barW));
			const bar =
				theme.fg("accent", GLYPH.contextFull.repeat(filled)) +
				theme.fg("annotation", GLYPH.contextFree.repeat(Math.max(0, barW - filled)));
			kv("Peak fill", bar);
		}
	}
	if (ctx.peakPromptTokens !== null) kv("Peak prompt", formatCount(ctx.peakPromptTokens));
	if (ctx.folds.count > 0) {
		kv("Folds", `${ctx.folds.count} (${tallyPairs(ctx.folds.byCheckpoint)}) -${formatCount(ctx.folds.tokensRemoved)}`);
	}
	for (const [stage, prune] of Object.entries(ctx.pruned)) {
		kv(`Prune ${stage}`, `${prune.count} (${tallyPairs(prune.triggers)}) -${formatCount(prune.tokensRemoved)}`);
	}
	if (Object.keys(ctx.compactions).length > 0) {
		kv("Compactions", tallyPairs(ctx.compactions));
	}
	if (Object.keys(ctx.cache.verdicts).length > 0) {
		kv("Cache verdicts", tallyPairs(ctx.cache.verdicts));
	}
	if (Object.keys(ctx.cache.coldReasons).length > 0) {
		kv("Cold reasons", tallyPairs(ctx.cache.coldReasons));
	}
	if (ctx.cache.cacheReadTokens > 0 || ctx.cache.rePrefilledTokens > 0) {
		kv(
			"Cache tokens",
			`read ${formatCount(ctx.cache.cacheReadTokens)}, re-prefill ${formatCount(ctx.cache.rePrefilledTokens)}`,
		);
	}
	return out;
}

function buildOutputBody(stream: CampaignLiveStream, width: number): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	const meta = [
		`turns ${stream.turns}`,
		`tools ${stream.tools.length}`,
		stream.lastEvent ? `last ${stream.lastEvent}` : "no events",
		`${formatCount(stream.bytes)}B`,
	].join(dotSep(theme));
	out.push(theme.fg("annotation", meta));
	if (stream.tools.length > 0) {
		const tail = stream.tools.slice(-10).map((item) => {
			const icon =
				item.ok === null
					? theme.fg("accent", GLYPH.running)
					: item.ok
						? theme.fg("success", GLYPH.ok)
						: theme.fg("error", GLYPH.error);
			return `${icon} ${item.name}`;
		});
		out.push(...wrapTextWithAnsi(tail.join(` ${GLYPH.sep} `), width));
		out.push(rule(theme, width));
	}
	if (stream.text.trim().length === 0) {
		out.push(theme.fg("annotation", "No stream output recorded yet."));
		return out;
	}
	for (const line of stream.text.split("\n")) {
		if (line.length === 0) out.push("");
		else out.push(...wrapTextWithAnsi(theme.fg("assistantProse", line), width));
	}
	return out;
}

export function renderCampaignDetailPane(input: {
	summary: CampaignSummary;
	entry: CampaignEntryResult | null;
	stream: CampaignLiveStream;
	stderrText: string;
	tab: CampaignDetailTab;
	scrollOffset: number;
	focused: boolean;
	width: number;
	height: number;
}): { lines: string[]; totalLines: number; maxScroll: number } {
	const theme = pancodeTheme();
	const { summary, entry, stream, stderrText, tab, scrollOffset, focused, width, height } = input;
	const safeW = Math.max(1, Math.floor(width));
	const safeH = Math.max(1, Math.floor(height));
	const lines: string[] = [];

	const ownerMark = focused ? theme.fg("accent", GLYPH.laneOwner) : theme.fg("annotation", GLYPH.laneCurrent);
	const tabs: Array<{ id: CampaignDetailTab; label: string }> = [
		{ id: "overview", label: "1:Overview" },
		{ id: "context", label: "2:Context" },
		{ id: "output", label: "3:Output" },
		{ id: "stderr", label: "4:Stderr" },
	];
	const tabBar = tabs.map((t) => tabLabel(t.id === tab, t.label)).join(" ");
	const name = entry ? campaignEntryName(summary, entry) : "No entry";
	lines.push(fitLine(`${ownerMark} ${theme.style("accent", name, { bold: true })}`, safeW));
	lines.push(fitLine(tabBar, safeW));
	lines.push(focused ? theme.fg("accent", GLYPH.laneRule.repeat(safeW)) : rule(theme, safeW));

	const bodyH = Math.max(0, safeH - lines.length);
	if (bodyH === 0) {
		return { lines: lines.slice(0, safeH), totalLines: 0, maxScroll: 0 };
	}
	let body: string[];
	if (!entry) {
		body = [theme.fg("annotation", "Select an entry to inspect.")];
	} else if (tab === "overview") {
		body = buildOverviewBody(entry, safeW);
	} else if (tab === "context") {
		body = buildContextBody(entry, safeW);
	} else if (tab === "output") {
		body = buildOutputBody(stream, safeW);
	} else {
		body =
			stderrText.trim().length > 0
				? stderrText.split("\n").flatMap((line) => (line.length === 0 ? [""] : wrapTextWithAnsi(line, safeW)))
				: [theme.fg("annotation", "run.stderr.log is empty.")];
	}

	const maxScroll = Math.max(0, body.length - bodyH);
	const clamped = Math.max(0, Math.min(scrollOffset, maxScroll));
	for (const line of body.slice(clamped, clamped + bodyH)) {
		lines.push(fitLine(line, safeW));
	}
	while (lines.length < safeH) lines.push(" ".repeat(safeW));
	return { lines: lines.slice(0, safeH), totalLines: body.length, maxScroll };
}

function signedDelta(
	candidate: number | null,
	baseline: number | null,
	format: (n: number) => string,
	lowerIsBetter: boolean,
): string {
	if (candidate === null || baseline === null) return "";
	const theme = pancodeTheme();
	const diff = candidate - baseline;
	if (diff === 0) return theme.fg("annotation", " (0)");
	const sign = diff > 0 ? "+" : "-";
	const text = ` (${sign}${format(Math.abs(diff))})`;
	const better = lowerIsBetter ? diff < 0 : diff > 0;
	return better ? theme.fg("success", text) : theme.fg("warning", text);
}

function renderCompareColumn(
	title: string,
	role: string,
	entry: CampaignEntryResult,
	peer: CampaignEntryResult | null,
	stream: CampaignLiveStream,
	width: number,
): string[] {
	const theme = pancodeTheme();
	const out: string[] = [];
	out.push(fitLine(`${theme.style("accent", title, { bold: true })} ${theme.fg("annotation", `[${role}]`)}`, width));
	out.push(rule(theme, width));
	const kv = (label: string, value: string): void => {
		out.push(fitLine(`${theme.fg("annotation", label.padEnd(11))} ${value}`, width));
	};

	kv("Model", `${entry.connection}/${entry.model}${entry.thinking ? `@${entry.thinking}` : ""}`);
	kv(
		"Status",
		`${statusBadge(entry.status)}${entry.exitCode !== null ? theme.fg("annotation", ` (exit ${entry.exitCode})`) : ""}`,
	);
	kv("Done", completionText(entry));
	kv(
		"Grade",
		`${gradeText(entry)}${peer ? signedDelta(entry.grade?.passed ?? null, peer.grade?.passed ?? null, String, false) : ""}`,
	);
	kv(
		"Gates",
		`${entry.metrics.gates.reached.length}${peer ? signedDelta(entry.metrics.gates.reached.length, peer.metrics.gates.reached.length, String, false) : ""}`,
	);
	const refCount = entry.metrics.refusals.hookBlocks + entry.metrics.refusals.toolRefusals;
	const peerRef = peer ? peer.metrics.refusals.hookBlocks + peer.metrics.refusals.toolRefusals : null;
	kv(
		"Refusals",
		`${entry.metrics.refusals.hookBlocks}h/${entry.metrics.refusals.toolRefusals}t${peer ? signedDelta(refCount, peerRef, String, true) : ""}`,
	);
	kv(
		"Loop guard",
		`${entry.metrics.loopGuardBlocks}${peer ? signedDelta(entry.metrics.loopGuardBlocks, peer.metrics.loopGuardBlocks, String, true) : ""}`,
	);
	kv(
		"Input tok",
		`${entry.metrics.tokens ? formatCount(entry.metrics.tokens.input) : GLYPH.none}${peer ? signedDelta(entry.metrics.tokens?.input ?? null, peer.metrics.tokens?.input ?? null, formatCount, true) : ""}`,
	);
	kv(
		"Output tok",
		`${entry.metrics.tokens ? formatCount(entry.metrics.tokens.output) : GLYPH.none}${peer ? signedDelta(entry.metrics.tokens?.output ?? null, peer.metrics.tokens?.output ?? null, formatCount, true) : ""}`,
	);
	kv(
		"Peak ctx",
		`${contextFillText(entry)}${peer ? signedDelta(entry.context?.peakContextTokens ?? null, peer.context?.peakContextTokens ?? null, formatCount, true) : ""}`,
	);
	kv("Wall", `${wallText(entry)}${peer ? signedDelta(entry.wallMs, peer.wallMs, formatElapsed, true) : ""}`);
	if (entry.desk) {
		out.push("");
		out.push(
			fitLine(theme.style("accent", `Probe (${entry.desk.extension}:${entry.desk.command})`, { bold: true }), width),
		);
		const text = entry.desk.error ?? entry.desk.text ?? "";
		for (const wrapped of wrapTextWithAnsi(text, width).slice(0, 6)) out.push(fitLine(wrapped, width));
	}
	if (entry.error) {
		out.push("");
		out.push(fitLine(theme.fg("error", `Error: ${entry.error.replace(/\s+/gu, " ")}`), width));
	}
	out.push("");
	out.push(
		fitLine(theme.style("accent", `Output (${stream.turns} turns, ${stream.tools.length} tools)`, { bold: true }), width),
	);
	if (stream.text.trim().length === 0) {
		out.push(fitLine(theme.fg("annotation", "No stream text recorded."), width));
	} else {
		for (const line of stream.text.split("\n")) {
			if (line.length === 0) out.push(" ".repeat(width));
			else for (const w of wrapTextWithAnsi(theme.fg("assistantProse", line), width)) out.push(fitLine(w, width));
		}
	}
	return out;
}

export function renderCampaignCompareView(input: {
	summary: CampaignSummary;
	baseline: CampaignEntryResult;
	candidate: CampaignEntryResult;
	baselineStream: CampaignLiveStream;
	candidateStream: CampaignLiveStream;
	scrollOffset: number;
	width: number;
	height: number;
}): { lines: string[]; maxScroll: number } {
	const { summary, baseline, candidate, baselineStream, candidateStream, scrollOffset, width, height } = input;
	const safeW = Math.max(1, Math.floor(width));
	const safeH = Math.max(1, Math.floor(height));
	const layout = campaignCompareLayout(safeW);
	const leftTitle = campaignEntryName(summary, baseline);
	const rightTitle = campaignEntryName(summary, candidate);
	let combined: string[];
	if (layout.mode === "columns") {
		const left = renderCompareColumn(leftTitle, "baseline", baseline, null, baselineStream, layout.leftWidth);
		const right = renderCompareColumn(rightTitle, "candidate", candidate, baseline, candidateStream, layout.rightWidth);
		combined = zipPaneColumns(pancodeTheme(), [left, right], [layout.leftWidth, layout.rightWidth]);
	} else {
		combined = [
			...renderCompareColumn(leftTitle, "baseline", baseline, null, baselineStream, layout.width),
			"",
			...renderCompareColumn(rightTitle, "candidate", candidate, baseline, candidateStream, layout.width),
		];
	}
	const maxScroll = Math.max(0, combined.length - safeH);
	const clamped = Math.max(0, Math.min(scrollOffset, maxScroll));
	const visible = combined.slice(clamped, clamped + safeH);
	while (visible.length < safeH) visible.push(" ".repeat(safeW));
	return { lines: visible, maxScroll };
}

export function renderCampaignListLines(
	campaigns: ReadonlyArray<CampaignSummary>,
	selectedIndex: number,
	width: number,
): string[] {
	const theme = pancodeTheme();
	if (campaigns.length === 0) {
		return [
			theme.fg("annotation", "No campaigns found under .pancode/data/campaign/ or the workspace root."),
			theme.fg("annotation", "Press n to start a campaign, or run /campaign show <dir> on a CLI campaign output dir."),
		];
	}
	return campaigns.map((item, idx) => {
		const isSelected = idx === selectedIndex;
		const mark = selectionMark(isSelected);
		const id = selectionLabel(isSelected, item.record.id);
		const badge = aggregateBadge(item.aggregate);
		const count = `${item.totals.completed}/${item.totals.total}`;
		const when = item.record.startedAt ? relative(item.record.startedAt, Date.now(), { compact: true }) : GLYPH.none;
		const arm = item.record.arm ? `arm:${item.record.arm}` : "";
		const prompt = item.record.prompt ? item.record.prompt.replace(/\s+/gu, " ").trim() : item.record.out;
		const row = `${mark} ${[id, badge, count, when, ...(arm ? [arm] : []), theme.fg("annotation", prompt)].join(dotSep(theme))}`;
		return truncateToWidth(row, width, GLYPH.ellipsis, true);
	});
}
