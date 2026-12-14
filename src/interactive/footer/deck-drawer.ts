// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Alt+U Session-Aware Dynamic Harness Deck.
 *
 * Renders live harness internals on `raisedSurface` crowned by PanCode's OKLCH Emerald->Azure
 * spectrum rail and left vertical brand stripe, leading with `◥▼◤ PanCode`.
 *
 * Design invariants:
 * - Zero config repetition: persistent Row 1 below the deck owns cwd, branch, context meter,
 *   thinking level, and model/connection; the deck devotes 100% of its pixels to live harness state.
 * - Strict TierPolicy scaling (`src/core/presentation-tier.ts`): `dashboardRows` (2/4/6),
 *   `dockRuns` (0/3/5), `hintRow`, `evidence`, and `provenance` — never literal tier comparisons.
 * - One continuous motion owner per screen: the activity row above the composer owns `activityMark`
 *   and `paintBrandShimmer`; this deck stays calm and high-density.
 * - Red is reserved strictly for unresolved worker failures (`classifySettledFailures`); recovered
 *   retries fold to a quiet provenance count in `STANDING`.
 */

import { formatCount, formatElapsed } from "../../core/format-time.js";
import { SURFACE_GLYPH } from "../../core/glyphs.js";
import type { JobRecord } from "../../core/job-types.js";
import { jobPollFailure } from "../../core/job-types.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { presentationTier, tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import type { ContextActivityPhase } from "../../core/telemetry/live-events.js";
import { COST_NOT_MEASURED, renderUsdLimit } from "../../core/telemetry/render.js";
import { autonomyModeReadout, autonomyWindowReadout } from "../../domains/safety/autonomy-readout.js";
import { focusTask, taskBoardCounts } from "../../domains/session/task-board.js";
import { truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import type { BackgroundShell } from "../../tools/background-work.js";
import { backgroundShellLabel } from "../../tools/background-work.js";
import type { ContextActivitySnapshot } from "../context-activity.js";
import { buildSegmentedContextBar } from "../context-bar.js";
import { contextPercentRole, renderContextMeterBar } from "../context-meter.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import { actionKeyLabel } from "../keybinding-manager.js";
import { formatLoopCount, isLoopFailing, selectPrimaryLoop, shortLoopId } from "../renderers/loop-rail.js";
import {
	brandMark,
	GLYPH,
	onRaisedTheme,
	type PancodeTheme,
	type PancodeToken,
	padAnsi,
	paintRaisedSurfaceRow,
	paintSpectrumRule,
	paintVerticalSpectrumBar,
	pancodeTheme,
	wordmarkName,
} from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import { type ContextOccupancyFacts, contextBreakdownForBar, contextReadingQualifier } from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import { extensionFactsKey, renderExtensionsIsland } from "./extension-facts.js";
import { classifySettledFailures, type FleetAttentionCounts, formatAttentionCounts } from "./fleet-band.js";
import { formatNotificationPanel } from "./notifications.js";
import { contextOccupancyFrom, footerRateSpeed, isMainBusy } from "./status-line.js";

const PACKAGE_VERSION = readPancodeVersion();
const TAG_COL_WIDTH = 10;
const TAG_COL_NARROW = 8;
const NARROW_TAGS: Readonly<Record<string, string>> = {
	"NEEDS YOU": "ALERT",
	"BG AGENT": "AGENT",
	STANDING: "SETUP",
	"LAST TURN": "TURN",
};

const STAGE_LABELS: Readonly<Record<ContextActivityPhase, string>> = {
	scan: "scan",
	codewiki: "index",
	generate: "draft",
	"pancode-md": "handbook",
	state: "save",
	compact: "prepare",
	summarize: "summarize",
	done: "done",
};

const clean = (value: string): string => sanitizeCallTargetText(redactSecretString(value));

function joinParts(theme: PancodeTheme, parts: readonly string[], room: number): string {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const kept = parts.filter((part) => part.length > 0);
	if (kept.length === 0) return "";
	let out = "";
	for (const part of kept) {
		const candidate = out === "" ? part : `${out}${sep}${part}`;
		if (out !== "" && visibleWidth(candidate) > room) break;
		out = candidate;
	}
	return truncateToWidth(out, Math.max(1, room), GLYPH.ellipsis, false);
}

function lrLine(left: string, right: string, width: number): string {
	const safe = Math.max(1, width);
	const rw = visibleWidth(right);
	if (rw === 0) return padAnsi(left, safe, GLYPH.ellipsis);
	if (rw >= safe - 2) return truncateToWidth(right, safe, GLYPH.ellipsis, false);
	const leftMax = Math.max(1, safe - rw - 2);
	const fittedLeft = truncateToWidth(left, leftMax, GLYPH.ellipsis, false);
	const gap = Math.max(2, safe - visibleWidth(fittedLeft) - rw);
	return `${fittedLeft}${" ".repeat(gap)}${right}`;
}

function taggedRow(
	theme: PancodeTheme,
	tag: string,
	tagToken: PancodeToken,
	body: string,
	right: string,
	innerWidth: number,
): string {
	const tagW = innerWidth < 68 ? TAG_COL_NARROW : TAG_COL_WIDTH;
	const shownTag = tagW === TAG_COL_NARROW ? (NARROW_TAGS[tag] ?? tag) : tag;
	const tagCol = padAnsi(theme.style(tagToken, shownTag, { bold: true }), tagW);
	const bodyRoom = Math.max(8, innerWidth - tagW);
	return `${tagCol}${lrLine(body, right, bodyRoom)}`;
}

function formatYoloBadge(theme: PancodeTheme, state: FooterDashboardRenderState): string {
	if (state.session.autonomy !== "yolo") return "";
	const confinement = state.session.yoloConfinement === "unconfined" ? "unconfined" : "contained";
	const osSandbox = state.session.autonomyWindow?.osSandbox !== false;
	const readout = autonomyModeReadout({ confinement, osSandbox, narrow: true, dot: GLYPH.sep });
	return theme.style(readout.tone === "error" ? "error" : "yoloLabel", readout.text, { bold: true });
}

function formatBudgetRow(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	ctxFacts: ContextOccupancyFacts,
	cacheText: string,
	perfText: string,
	room: number,
): { body: string; right: string } {
	const ctxLedger = ctxFacts.ledger;
	const hasLedgerTotal = ctxLedger != null && (ctxLedger.usedTokens > 0 || ctxFacts.used !== null);
	const used = hasLedgerTotal ? ctxLedger.usedTokens : ctxFacts.used;
	const win = ctxLedger && ctxLedger.contextWindow > 0 ? ctxLedger.contextWindow : ctxFacts.contextWindow;

	let right = "";
	if (used !== null && win) {
		const pct = (used / win) * 100;
		const whole = Math.round(pct);
		const pctStr = pct > 0 && whole === 0 ? "<1%" : `${whole}%`;
		const word = pct >= 95 ? " full" : pct >= 80 ? " high" : "";
		right = theme.style(contextPercentRole(pct), `${pctStr}${word}`, { bold: true });
	}

	const breakdown = contextBreakdownForBar(ctxFacts);
	const barCells = room >= 92 ? 20 : room >= 64 ? 14 : 10;
	const bar =
		hasLedgerTotal && ctxFacts.ledger && ctxFacts.ledger.contextWindow > 0
			? renderContextMeterBar(ctxFacts.ledger, barCells, theme)
			: buildSegmentedContextBar(theme, barCells, win ?? 0, breakdown, false);

	const qualifier = contextReadingQualifier(ctxFacts);
	const qual = qualifier ? `${theme.fg("annotation", qualifier)}${qualifier === GLYPH.estimate ? "" : " "}` : "";
	const reading =
		used !== null && win
			? `${qual}${theme.fg("metricValue", formatCount(used))} ${theme.fg("separator", "/")} ${theme.fg("metricUnit", formatCount(win))}`
			: used !== null
				? `${qual}${theme.fg("metricValue", formatCount(used))} ${theme.fg("metricUnit", "used")}`
				: win
					? `${theme.fg("fieldName", "window")} ${theme.fg("counter", formatCount(win))}`
					: "";

	const segParts: string[] = [];
	if (breakdown) {
		if (breakdown.systemPromptTokens > 0) segParts.push(`sys ${formatCount(breakdown.systemPromptTokens)}`);
		if (breakdown.toolSchemaTokens > 0) segParts.push(`tools ${formatCount(breakdown.toolSchemaTokens)}`);
		if (breakdown.messageTokens > 0) segParts.push(`hist ${formatCount(breakdown.messageTokens)}`);
	}
	const segText = segParts.length > 0 ? theme.fg("metadata", segParts.join(` ${GLYPH.sep} `)) : "";
	const ledger = state.context.ledger;
	const trigger =
		ledger && ledger.contextWindow <= 0 && ledger.compactionCeilingTokens
			? "at ceiling"
			: ledger?.compactionThreshold != null
				? `${Math.round(ledger.compactionThreshold * 100)}%`
				: null;
	const compactMeta = trigger
		? theme.fg("metadata", `${ledger?.compactionAuto ? "autocompact" : "compact"} ${trigger}`)
		: "";
	const meterLead = reading ? `${bar}  ${reading}` : bar;
	return {
		body: joinParts(
			theme,
			[meterLead, segText, cacheText, perfText, compactMeta],
			Math.max(12, room - visibleWidth(right) - 2),
		),
		right,
	};
}

function isContextActivitySnapshot(
	activity: FooterDashboardRenderState["agent"]["contextActivity"],
): activity is ContextActivitySnapshot {
	return (
		activity !== null &&
		activity !== undefined &&
		"startedAtMs" in activity &&
		typeof activity.startedAtMs === "number" &&
		"kind" in activity
	);
}

function formatCompactionStepper(theme: PancodeTheme, activity: ContextActivitySnapshot): string {
	const stages: readonly ContextActivityPhase[] =
		activity.stages && activity.stages.length > 0
			? activity.stages.filter((stage) => stage !== "done")
			: ["compact", "summarize", "state"];
	const currentIdx = stages.indexOf(activity.phase);
	const arrow = theme.fg("separator", ` ${GLYPH.rule}${GLYPH.cursor} `);
	return stages
		.map((stage, index) => {
			const label = STAGE_LABELS[stage] ?? stage;
			if (currentIdx >= 0 && index < currentIdx) return theme.fg("success", `${GLYPH.ok} ${label}`);
			if (index === currentIdx) {
				const progress =
					activity.current !== null && activity.total !== null && activity.total > 0
						? ` (${Math.min(100, Math.round((activity.current / activity.total) * 100))}%)`
						: "";
				return theme.style("wordmark", `${GLYPH.running} ${label}${progress}`, { bold: true });
			}
			return theme.fg("metadata", `${GLYPH.queued} ${label}`);
		})
		.join(arrow);
}

function buildStandingSummary(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	quietedFailures: { readonly succeededRetryCount: number; readonly earlier: FleetAttentionCounts },
): { activeTaskLine: string | null; standingLine: string } {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const parts: string[] = [];
	let activeTaskLine: string | null = null;
	const board = state.agent.taskBoard;
	if (board && board.tasks.length > 0) {
		const counts = taskBoardCounts(board);
		const active =
			focusTask(board) ??
			board.tasks.find((task) => task.status === "blocked") ??
			board.tasks.find((task) => task.status === "pending");
		const done = `${theme.fg("counter", `${counts.completed}/${counts.total}`)} ${theme.fg("annotation", "done")}`;
		parts.push(`${theme.fg("fieldName", "board")} ${done}`);
		if (active) {
			const glyph =
				active.status === "active"
					? theme.fg("wordmark", GLYPH.cursor)
					: active.status === "blocked"
						? theme.fg("warning", GLYPH.warn)
						: theme.fg("metadata", GLYPH.queued);
			activeTaskLine = `${glyph} ${theme.fg("fieldValue", clean(active.title))}${sep}${done}`;
		}
	}

	if (state.context.memory) {
		parts.push(`${theme.fg("fieldName", "memory")} ${theme.fg("annotation", clean(state.context.memory))}`);
	}
	if (state.context.pancodeMd) {
		parts.push(`${theme.fg("fieldName", "handbook")} ${theme.fg("annotation", clean(state.context.pancodeMd))}`);
	}
	const mcpCount = state.connections?.mcp.length ?? 0;
	if (mcpCount > 0) parts.push(`${theme.fg("fieldName", "mcp")} ${theme.fg("counter", `${mcpCount}`)}`);
	const pluginCount = state.connections?.plugins.length ?? 0;
	if (pluginCount > 0) parts.push(`${theme.fg("fieldName", "plugins")} ${theme.fg("counter", `${pluginCount}`)}`);
	const skillsCount = state.session.activeSkills?.length ?? 0;
	if (skillsCount > 0) parts.push(`${theme.fg("fieldName", "skills")} ${theme.fg("counter", `${skillsCount}`)}`);
	const ext = state.context.extensions;
	if (ext && ext.installed > 0) {
		parts.push(`${theme.fg("fieldName", "ext")} ${theme.fg("counter", `${ext.active}/${ext.installed}`)}`);
	}
	if (ext?.hooks !== undefined && ext.hooks > 0) {
		parts.push(
			`${theme.fg("fieldName", "hooks")} ${theme.fg("counter", `${ext.hooks}`)} ${theme.fg("annotation", "active")}`,
		);
	}
	if (quietedFailures.succeededRetryCount > 0) {
		parts.push(theme.fg("metadata", `${quietedFailures.succeededRetryCount} recovered (/fleet)`));
	}
	const earlierText = formatAttentionCounts(quietedFailures.earlier, "earlier");
	if (earlierText !== null) {
		parts.push(theme.fg("metadata", `${earlierText} (/fleet)`));
	}
	if (parts.length === 0) {
		parts.push(theme.fg("annotation", "ready for turns, workers, or background agents"));
	}
	return { activeTaskLine, standingLine: parts.join(sep) };
}

/** The deck's LOOP row: the same primary loop the bottom rail shows, with its cadence and next fire spelled out. */
function formatLoopRow(
	theme: PancodeTheme,
	loops: readonly JobRecord[],
	now: number,
): { body: string; right: string; tone: PancodeToken } {
	const selected = selectPrimaryLoop(loops, now);
	if (selected === null) return { body: "", right: "", tone: "sectionHeading" };
	const { primary, othersCount, otherFailingCount } = selected;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const failure = primary.state === "active" ? jobPollFailure(primary) : null;
	const running = primary.active !== null || primary.delivery?.state === "running";
	const stateWord =
		primary.persistenceError !== null
			? "not saved"
			: failure !== null
				? "failing"
				: primary.cancelRequested
					? "stopping"
					: primary.state === "paused"
						? "paused"
						: running
							? "running"
							: "waiting";
	const warn = isLoopFailing(primary) || primary.cancelRequested || primary.state === "paused";
	const parts = [
		`${theme.fg(warn ? "warning" : "fieldValue", shortLoopId(primary.id))} ${theme.fg(warn ? "warning" : "annotation", stateWord)}`,
		theme.fg("counter", formatLoopCount(primary)),
		`${theme.fg("fieldName", "every")} ${theme.fg("counter", formatElapsed(primary.spec.intervalMs))}`,
	];
	if (failure !== null) {
		const exit = failure.exitCode === null ? "poll failed" : `exit ${failure.exitCode}`;
		const stderr = failure.stderr?.split("\n")[0]?.trim() ?? "";
		parts.push(theme.fg("warning", stderr ? `${exit}: ${clean(stderr)}` : exit));
	} else if (!running && primary.state === "active" && primary.nextDueAt !== null) {
		const remaining = primary.nextDueAt - now;
		parts.push(theme.fg("counter", remaining <= 0 ? "due now" : `next in ${formatElapsed(remaining)}`));
	}
	const right =
		othersCount > 0
			? theme.fg(
					otherFailingCount > 0 ? "warning" : "annotation",
					`+${othersCount} ${othersCount === 1 ? "loop" : "loops"}${otherFailingCount > 0 ? ` (${otherFailingCount} failing)` : ""}`,
				)
			: "";
	return { body: parts.join(sep), right, tone: warn ? "warning" : "sectionHeading" };
}

function shellFailed(shell: BackgroundShell): boolean {
	if (shell.state !== "finished" || shell.result === undefined) return false;
	if (shell.result.kind !== "ok") return true;
	const details = shell.result.details;
	return (
		details?.timedOut === true ||
		details?.aborted === true ||
		(typeof details?.exitCode === "number" && details.exitCode !== 0)
	);
}

/** The deck's SHELL row: running and finished (uncollected) background commands by state (#58). */
function formatShellRow(
	theme: PancodeTheme,
	shells: readonly BackgroundShell[],
	now: number,
	room: number,
): { body: string; right: string; tone: PancodeToken } {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const sepWidth = visibleWidth(sep);
	const running = shells.filter((shell) => shell.state === "running");
	const finished = shells.filter((shell) => shell.state === "finished");
	const ordered = [...running, ...finished];
	const items = ordered.map((shell) => {
		const failed = shellFailed(shell);
		const idToken: PancodeToken = failed ? "warning" : "fieldValue";
		const stateToken: PancodeToken = shell.state === "running" ? "annotation" : failed ? "warning" : "success";
		const label = clean(backgroundShellLabel(shell.command));
		const elapsed = formatElapsed(Math.max(0, now - shell.startedAt));
		return `${theme.fg(idToken, shell.id)} ${theme.fg(stateToken, shell.state)} ${theme.fg("fieldValue", label)} ${theme.fg("counter", elapsed)}`;
	});
	const kept: string[] = [];
	let used = 0;
	for (const [i, item] of items.entries()) {
		const itemWidth = visibleWidth(item);
		const remainingAfter = items.length - i - 1;
		const suffixReserve = remainingAfter > 0 ? visibleWidth(`+${remainingAfter} shells`) + 2 : 0;
		const nextUsed = kept.length === 0 ? itemWidth : used + sepWidth + itemWidth;
		if (kept.length > 0 && nextUsed + suffixReserve > room) break;
		kept.push(item);
		used = nextUsed;
	}
	const hidden = items.length - kept.length;
	const right = hidden > 0 ? theme.fg("annotation", `+${hidden} ${hidden === 1 ? "shell" : "shells"}`) : "";
	const tone: PancodeToken = running.length > 0 ? "wordmark" : finished.some(shellFailed) ? "warning" : "sectionHeading";
	return { body: kept.join(sep), right, tone };
}

/** The deck's YOLO row: the session window's caps, how near the nearest one is, and the sandbox posture. */
function formatYoloWindowRow(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	busy: boolean,
): { body: string; right: string } {
	const window = state.session.autonomyWindow;
	if (window === undefined) return { body: "", right: "" };
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	// The running turn's budget belongs to the turn; at rest the row shows the session window alone.
	const { turn, ...sessionWindow } = window;
	const readout = autonomyWindowReadout(busy && turn !== undefined ? window : sessionWindow, {
		narrow: false,
		dot: GLYPH.sep,
		resumeHint: "Enter continues",
	});
	const ratios = [
		window.caps.toolCalls > 0 ? window.usage.toolCalls / window.caps.toolCalls : null,
		window.caps.minutes > 0 ? window.usage.activeMs / 60_000 / window.caps.minutes : null,
		window.caps.tokens > 0 ? window.usage.tokens / window.caps.tokens : null,
	].filter((ratio): ratio is number => ratio !== null);
	const peak = ratios.length > 0 ? Math.round(Math.max(...ratios) * 100) : null;
	const readoutText = readout === null ? null : readout.text.replace(/^yolo\s*(?:[·|•-]\s*)?/iu, "").trim();
	const parts = [
		readout === null
			? theme.fg("annotation", "no window caps")
			: theme.fg(readout.tone === "warning" ? "warning" : "annotation", readoutText || readout.text),
		...(readout?.halted !== true && peak !== null
			? [`${theme.fg("fieldName", "peak")} ${theme.fg(peak >= 80 ? "warning" : "counter", `${peak}%`)}`]
			: []),
	];
	const posture =
		state.session.yoloConfinement === "unconfined"
			? theme.fg("error", "unconfined")
			: window.osSandbox
				? theme.fg("annotation", "os sandbox")
				: theme.fg("warning", "no sandbox");
	return { body: parts.join(sep), right: posture };
}

function buildToolTallyLine(theme: PancodeTheme, state: FooterDashboardRenderState): string | null {
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const entries = Object.entries(state.toolCounts.tools)
		.filter(([, count]) => count > 0)
		.sort((a, b) => b[1] - a[1]);
	const total = entries.reduce((sum, [, count]) => sum + count, 0);
	if (total === 0) return null;
	const top = entries
		.slice(0, 4)
		.map(([name, count]) => `${clean(name)} ${count}`)
		.join(` ${GLYPH.sep} `);
	const errPart =
		state.toolCounts.errors > 0 ? theme.fg("error", `${state.toolCounts.errors} err`) : theme.fg("metadata", "0 errors");
	return `${theme.fg("counter", `${total}`)} ${theme.fg("annotation", total === 1 ? "call" : "calls")}${sep}${theme.fg("fieldValue", top)}${sep}${errPart}`;
}

export interface DeckDrawerOptions {
	readonly themeOverride?: PancodeTheme;
}

let lastDeckMemo: { key: string; lines: string[] } | null = null;

/**
 * Render the Alt+U Session-Aware Dynamic Harness Deck driven strictly by `TierPolicy` budgets.
 */
export function renderDeckDrawer(
	state: FooterDashboardRenderState,
	width: number,
	terminalRows = Number.POSITIVE_INFINITY,
	options: DeckDrawerOptions = {},
): string[] {
	const w = Math.max(1, Math.floor(width));
	const policy = tierPolicy(state.outputStyle ?? presentationTier());
	const busy = isMainBusy(state.status);
	const activeWorkers = state.dispatchRows.filter(
		(row) => row.plan === undefined && ACTIVE_DISPATCH_STATUSES.has(row.status),
	);
	const bgCalls = state.background ?? [];
	const loops = state.loops ?? [];
	const activeShells = (state.backgroundShells ?? []).filter((shell) => shell.state !== "collected");
	const hasRunningShell = activeShells.some((shell) => shell.state === "running");
	const hasNotices = (state.notices?.length ?? 0) > 0 || (state.endedNotices?.length ?? 0) > 0;
	const timeKey =
		busy || activeWorkers.length > 0 || bgCalls.length > 0 || loops.length > 0 || hasRunningShell || hasNotices
			? String(Math.floor(state.now / 1000))
			: "static";

	const voice = state.session.voice ?? null;
	const voiceKey = `${voice?.phase ?? ""}:${voice?.detail ?? ""}:${voice?.stopLabel ?? ""}:${actionKeyLabel("pancode.dictation.toggle") ?? ""}`;
	const shellsKey = activeShells.map((shell) => `${shell.id}:${shell.state}`).join(",");
	const memoKey =
		options.themeOverride === undefined && state.factsRevision !== undefined
			? [
					w,
					terminalRows,
					policy.tier,
					tierRevision(),
					skinEpoch(),
					state.factsRevision,
					voiceKey,
					shellsKey,
					extensionFactsKey(state.extensionFacts),
					timeKey,
				].join("|")
			: null;
	if (memoKey !== null && lastDeckMemo !== null && lastDeckMemo.key === memoKey) return lastDeckMemo.lines;

	const baseTheme = options.themeOverride ?? pancodeTheme();
	const theme = onRaisedTheme(baseTheme);
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const innerW = Math.max(16, w - 4); // `paintRaisedSurfaceRow` pads 1 col each side + `┃ ` (2)

	const { unresolved, succeededRetryCount, retryingCount, earlier } = classifySettledFailures(
		activeWorkers,
		state.settledWorkerRows ?? [],
		state.lastCleanTurnSettledAt ?? null,
	);
	const telemetry = state.telemetry;
	const ready = telemetry.kind === "ready" ? telemetry : null;
	const speed = footerRateSpeed(state);
	const ttft = ready?.speed?.ttft ?? null;
	const rawCost = ready?.cost ?? null;
	const hasMeasuredCost = rawCost !== null && rawCost !== COST_NOT_MEASURED;
	const cacheShare = ready?.promptCache?.share ?? null;
	const cachedRead = ready?.promptCache?.hasRead === true ? ready.promptCache.read : null;
	const turn = ready?.turn ?? null;

	const ctxSnapshot = isContextActivitySnapshot(state.agent.contextActivity) ? state.agent.contextActivity : null;
	const ctxActivityRunning = ctxSnapshot !== null && ctxSnapshot.status === "running";
	const compacting =
		state.context.compactionActive === true ||
		state.status.phase === "compacting" ||
		(ctxActivityRunning && ctxSnapshot.kind === "compaction");
	const streaming =
		busy &&
		activeWorkers.length === 0 &&
		(state.status.phase === "writing" || state.status.phase === "thinking" || state.status.phase === "waiting_model");

	const statusPills: string[] = [];
	if (voice !== null) {
		const voiceLabel =
			voice.phase === "preparing"
				? "voice setup"
				: voice.phase === "listening"
					? w >= 92
						? `listening (${clean(voice.stopLabel)})`
						: "listening"
					: "transcribing";
		statusPills.push(
			theme.style(voice.phase === "listening" ? "wordmark" : "warning", `${GLYPH.running} ${voiceLabel}`, {
				bold: true,
			}),
		);
	}
	if (unresolved.length > 0) {
		statusPills.push(
			theme.style(
				"error",
				`${GLYPH.error} ${unresolved.length} unresolved ${unresolved.length === 1 ? "failure" : "failures"}`,
				{ bold: true },
			),
		);
	}
	if (retryingCount > 0) {
		statusPills.push(theme.fg("annotation", `${retryingCount} retrying`));
	}
	if (compacting) {
		statusPills.push(theme.style("warning", `${GLYPH.running} compacting`, { bold: true }));
	}
	if (activeWorkers.length > 0) {
		const localCap = state.agent.localCapacity;
		const capTxt =
			localCap !== undefined && localCap !== null && policy.evidence
				? localCap.used !== undefined
					? ` (${localCap.used}/${localCap.limit} slots)`
					: ` (cap ${localCap.limit})`
				: "";
		statusPills.push(
			theme.style(
				"wordmark",
				`${GLYPH.running} ${activeWorkers.length} ${activeWorkers.length === 1 ? "worker" : "workers"}${capTxt}`,
				{ bold: true },
			),
		);
	}
	const bgCount = bgCalls.length + (ctxActivityRunning && !compacting ? 1 : 0);
	if (bgCount > 0) {
		statusPills.push(theme.style("wordmarkCode", `${GLYPH.running} ${bgCount} background`, { bold: true }));
	}
	if (busy && state.status.phase === "tool_running") {
		statusPills.push(theme.style("wordmark", `${GLYPH.running} tool active`, { bold: true }));
	} else if (streaming) {
		// Speed is shown once on the STREAM row, never repeated in the header pill.
		statusPills.push(theme.style("wordmark", `${GLYPH.running} streaming`, { bold: true }));
	}

	// Row 0: Header (`◥▼◤ PanCode · <title state / version> [· YOLO confinement]` | live status pills). The goal
	// itself lives only in the thread header above the transcript (product spec §4).
	const liveState = policy.evidence && busy && statusPills.length > 0 ? state.semanticTitle?.state?.trim() : undefined;
	const sessionLabel = liveState
		? theme.fg("wordmarkCode", clean(liveState))
		: theme.fg("metadata", `v${PACKAGE_VERSION}`);
	const showYoloRow = state.session.autonomy === "yolo" && state.session.autonomyWindow !== undefined;
	// Show autonomy once in the HUD: the YOLO window row owns autonomy + confinement when present;
	// only fall back to a header badge when no YOLO window row will render.
	const yoloBadge = showYoloRow ? "" : formatYoloBadge(theme, state);
	const headerLeft = [
		`${brandMark(theme)} ${wordmarkName(theme)}`,
		...(yoloBadge ? [yoloBadge] : [sessionLabel]),
		...(yoloBadge && w >= 92 ? [sessionLabel] : []),
	].join(sep);

	if (statusPills.length === 0) {
		const cachePill =
			cacheShare !== null && policy.evidence ? `${sep}${theme.fg("annotation", `${cacheShare} cache`)}` : "";
		statusPills.push(`${theme.fg("annotation", `${SURFACE_GLYPH.idle} idle`)}${cachePill}`);
		if (w >= 92) {
			const voiceTrigger = actionKeyLabel("pancode.dictation.toggle");
			if (voiceTrigger !== null) statusPills.push(theme.fg("keyboardHint", `${voiceTrigger} dictate`));
		}
	}
	if (activeWorkers.length > 0 && w >= 88) {
		const fleetKey = actionKeyLabel("pancode.panel.agents");
		if (fleetKey !== null) statusPills.push(theme.fg("keyboardHint", `${fleetKey} fleet`));
	}
	const foldKey = policy.hintRow ? null : actionKeyLabel("pancode.status.toggle");
	// Compact tier has no Row 2, so `Alt+U fold` lives right inside the compact deck header.
	if (foldKey !== null) statusPills.push(theme.fg("keyboardHint", `${foldKey} fold`));

	const rows: string[] = [lrLine(headerLeft, statusPills.join(sep), innerW)];

	// 1. UNRESOLVED FAILURES BAND (red strictly earned)
	const top = unresolved[0];
	if (top !== undefined) {
		const reason = clean(top.outcomeDetail ?? top.validationFailure ?? top.status);
		const more = unresolved.length > 1 ? `${sep}${theme.fg("error", `+${unresolved.length - 1} more`)}` : "";
		const errBody = `${theme.fg("error", GLYPH.error)} ${theme.style("error", clean(top.agentId), { bold: true })} ${theme.fg("fieldValue", reason)}${sep}${theme.fg("counter", formatElapsed(top.elapsedMs))}${more}`;
		const model = clean(top.wireModelId.split("/").at(-1) ?? top.wireModelId);
		const errRight = `${theme.fg("metadata", model)}${sep}${theme.fg("keyboardHint", "/fleet")}`;
		rows.push(taggedRow(theme, "NEEDS YOU", "error", errBody, errRight, innerW));
	}

	// 2. COMPACTION BAND (live pipeline stepper + token reclaim delta from real ContextActivitySnapshot)
	if (compacting) {
		const stepper =
			ctxSnapshot !== null
				? formatCompactionStepper(theme, ctxSnapshot)
				: theme.style("warning", `${GLYPH.running} compacting context`, { bold: true });
		const elapsed =
			ctxSnapshot !== null ? theme.fg("counter", formatElapsed(Math.max(0, state.now - ctxSnapshot.startedAtMs))) : "";
		const comp = ctxSnapshot?.compaction;
		const routePart = comp?.route
			? `${theme.fg("fieldName", "route")} ${theme.fg("wordmarkCode", clean(comp.route))}`
			: "";
		const compRight = [routePart, elapsed].filter(Boolean).join(sep);
		const detail = ctxSnapshot?.detail ? `${sep}${theme.fg("annotation", clean(ctxSnapshot.detail))}` : "";
		rows.push(taggedRow(theme, "COMPACT", "warning", `${stepper}${detail}`, compRight, innerW));
		if (comp && policy.evidence) {
			const reclaimParts = [
				`${theme.fg("warning", formatCount(comp.beforeTokens))}`,
				...(comp.targetTokens !== undefined
					? [
							`${theme.fg("separator", GLYPH.next)} ${theme.fg("wordmark", `${GLYPH.estimate}${formatCount(comp.targetTokens)}`)}`,
							...(comp.beforeTokens > comp.targetTokens
								? [theme.fg("annotation", `(freeing ${GLYPH.estimate}${formatCount(comp.beforeTokens - comp.targetTokens)})`)]
								: []),
						]
					: [theme.fg("annotation", "tokens in flight")]),
			];
			rows.push(taggedRow(theme, "RECLAIM", "metricValue", reclaimParts.join(" "), "", innerW));
		}
	}

	// 3. FLEET / WORKERS BAND (bounded by policy.dockRuns)
	if (activeWorkers.length > 0 && policy.dockRuns > 0) {
		const shown = activeWorkers.slice(0, Math.min(3, policy.dockRuns));
		for (const [i, worker] of shown.entries()) {
			const role = padAnsi(
				theme.style(
					worker.gate !== undefined || worker.agentAudience === "shadow" ? "wordmarkCode" : "wordmark",
					clean(worker.agentId),
					{ bold: true },
				),
				9,
			);
			const action = clean(
				worker.currentTool ? `${worker.currentTool}: ${worker.taskSummary ?? ""}` : (worker.taskSummary ?? "working"),
			);
			const model = theme.fg("metadata", clean(worker.wireModelId.split("/").at(-1) ?? worker.wireModelId));
			const elapsed = theme.fg("counter", formatElapsed(worker.elapsedMs));
			const body = `${theme.fg("wordmark", GLYPH.cursor)} ${role} ${theme.fg("fieldValue", action)}`;
			rows.push(taggedRow(theme, i === 0 ? "FLEET" : "", "wordmark", body, `${elapsed}${sep}${model}`, innerW));
		}
	}

	// 4. BACKGROUND AGENTS BAND (real BackgroundCall + non-compaction ContextActivitySnapshot)
	for (const call of bgCalls.slice(0, 2)) {
		const elapsed = formatElapsed(Math.max(0, state.now - call.startedAt));
		const model = clean(call.model.split("/").at(-1) ?? call.model);
		const tag = call.purpose.toLowerCase().includes("memory")
			? "MEMORY"
			: call.purpose.toLowerCase().includes("judge")
				? "JUDGE"
				: "BG AGENT";
		const detail = `${theme.fg("wordmarkCode", GLYPH.running)} ${theme.fg("fieldValue", clean(call.purpose))}`;
		const right = `${theme.fg("counter", elapsed)}${sep}${theme.fg("metadata", model)}${sep}${call.blocksTurn ? theme.fg("warning", "blocking") : theme.fg("annotation", "non-blocking")}`;
		rows.push(taggedRow(theme, tag, "wordmarkCode", detail, right, innerW));
	}
	if (ctxActivityRunning && !compacting && ctxSnapshot !== null) {
		const msg = clean(ctxSnapshot.message);
		const progress =
			ctxSnapshot.current !== null && ctxSnapshot.total !== null ? ` (${ctxSnapshot.current}/${ctxSnapshot.total})` : "";
		const elapsed = theme.fg("counter", formatElapsed(Math.max(0, state.now - ctxSnapshot.startedAtMs)));
		rows.push(
			taggedRow(
				theme,
				"CONTEXT",
				"wordmark",
				`${theme.fg("wordmark", GLYPH.running)} ${theme.fg("fieldValue", `${msg}${progress}`)}`,
				elapsed,
				innerW,
			),
		);
	}

	// 5. ACTIVE TOOL EXECUTION BAND
	if (busy && state.status.phase === "tool_running" && !compacting) {
		const tool = state.status.tool;
		const elapsed = formatElapsed(Math.max(0, state.now - (state.status.toolStartedAt ?? state.status.since)));
		const name = clean(tool?.toolName ?? "tool");
		const sandboxPart =
			!showYoloRow && state.session.autonomyWindow !== undefined
				? `${sep}${theme.fg(state.session.autonomyWindow.osSandbox ? "annotation" : "warning", state.session.autonomyWindow.osSandbox ? "os sandbox" : "unsandboxed")}`
				: "";
		const admission = tool?.admission;
		const judgePart =
			tool?.judging === true
				? `${sep}${theme.fg("warning", "safety judge")}`
				: admission !== undefined
					? `${sep}${theme.fg(admission.verdict === "allow" ? "success" : admission.verdict === "block" ? "error" : "warning", `judge: ${admission.verdict}${admission.latencyMs !== undefined ? ` (${admission.latencyMs}ms)` : ""}`)}`
					: "";
		const execBody = `${theme.fg("wordmark", GLYPH.running)} ${theme.style("fieldValue", name, { bold: true })}${sandboxPart}${judgePart}${sep}${theme.fg("counter", elapsed)}`;
		const totalTools = Object.values(state.toolCounts.tools).reduce((sum, count) => sum + count, 0);
		const tallyRight =
			totalTools > 0 ? theme.fg("annotation", `${totalTools} ${totalTools === 1 ? "call" : "calls"} session`) : "";
		rows.push(taggedRow(theme, "EXEC", "wordmark", execBody, tallyRight, innerW));
	}

	// 6. LIVE STREAMING TELEMETRY BAND
	if (streaming && !compacting) {
		const elapsed = formatElapsed(Math.max(0, state.now - (state.status.phaseSince ?? state.status.since)));
		const phaseWord =
			state.status.phase === "thinking"
				? "reasoning"
				: state.status.phase === "waiting_model"
					? "waiting for model"
					: "streaming response";
		const streamParts = [
			`${theme.fg("wordmark", GLYPH.running)} ${theme.fg("fieldValue", phaseWord)}`,
			...(ttft ? [`${theme.fg("fieldName", "ttft")} ${theme.fg("counter", ttft)}`] : []),
			...(turn?.output ? [`${theme.fg("counter", turn.output)} ${theme.fg("annotation", "out")}`] : []),
			...(turn?.prompt ? [`${theme.fg("annotation", "in")} ${theme.fg("counter", turn.prompt)}`] : []),
			...(cacheShare !== null ? [theme.fg("wordmark", `${cacheShare} cache`)] : []),
		];
		const right = `${speed ? `${theme.style("wordmark", speed, { bold: true })}${sep}` : ""}${theme.fg("counter", elapsed)}`;
		rows.push(taggedRow(theme, "STREAM", "wordmark", joinParts(theme, streamParts, innerW - 24), right, innerW));
	}

	// 7. BUDGET ROW (always shown: high-density context + breakdown + cache + perf; the STREAM row owns live speed)
	const streamOwnsSpeed = streaming && !compacting;
	const ctxFacts = contextOccupancyFrom(state);
	const cacheText =
		cacheShare !== null
			? `${theme.fg("wordmark", `${cacheShare} cache`)}${cachedRead ? theme.fg("metadata", ` (${cachedRead})`) : ""}`
			: cachedRead !== null
				? theme.fg("wordmark", `cached ${cachedRead}`)
				: "";
	const perfText = [
		...(!streamOwnsSpeed && ttft ? [`${theme.fg("fieldName", "ttft")} ${theme.fg("counter", ttft)}`] : []),
		...(!streamOwnsSpeed && speed ? [theme.fg("counter", speed)] : []),
		...(hasMeasuredCost ? [theme.fg("counter", rawCost)] : []),
	].join(sep);
	const budgetRow = formatBudgetRow(theme, state, ctxFacts, cacheText, perfText, innerW - TAG_COL_WIDTH);
	rows.push(taggedRow(theme, "BUDGET", "metricValue", budgetRow.body, budgetRow.right, innerW));

	// 8. STANDING / BOARD / LAST TURN / SESSION / TRACE ROWS — strictly bounded by TierPolicy (one labeled period per row)
	const workerExpansion = activeWorkers.length > 0 && policy.dockRuns > 0 ? Math.min(2, activeWorkers.length) : 0;
	const baseMaxRows = Math.max(2, policy.dashboardRows + workerExpansion);
	const shellSlot = activeShells.length > 0 ? 1 : 0;
	const maxRows =
		shellSlot > 0 ? Math.max(baseMaxRows, rows.length + shellSlot + (policy.provenance ? 1 : 0)) : baseMaxRows;
	const preTraceLimit = policy.provenance ? Math.max(2, maxRows - 1) : maxRows;

	// 7b. LOOP, SHELL and YOLO rows follow BUDGET, so the row under the header never moves with them.
	const activeLoops = loops.filter((job) => job.state !== "terminal");
	if (activeLoops.length > 0 && rows.length + shellSlot < preTraceLimit) {
		const loopRow = formatLoopRow(theme, activeLoops, state.now);
		rows.push(taggedRow(theme, "LOOP", loopRow.tone, loopRow.body, loopRow.right, innerW));
	}
	if (activeShells.length > 0 && rows.length < preTraceLimit) {
		const tagW = innerW < 68 ? TAG_COL_NARROW : TAG_COL_WIDTH;
		const shellRow = formatShellRow(theme, activeShells, state.now, Math.max(8, innerW - tagW));
		rows.push(taggedRow(theme, "SHELL", shellRow.tone, shellRow.body, shellRow.right, innerW));
	}
	if (state.session.autonomy === "yolo" && state.session.autonomyWindow && rows.length < preTraceLimit) {
		const yoloRow = formatYoloWindowRow(theme, state, busy);
		rows.push(taggedRow(theme, "YOLO", "yoloLabel", yoloRow.body, yoloRow.right, innerW));
	}

	const { activeTaskLine, standingLine } = buildStandingSummary(theme, state, {
		succeededRetryCount,
		earlier,
	});
	const toolsLine = buildToolTallyLine(theme, state);

	if (policy.evidence && rows.length < preTraceLimit) {
		if (busy && activeTaskLine && activeWorkers.length === 0) {
			rows.push(taggedRow(theme, "BOARD", "sectionHeading", activeTaskLine, "", innerW));
		} else if (!busy && !compacting) {
			rows.push(taggedRow(theme, "STANDING", "sectionHeading", standingLine, "", innerW));
		}
	}

	if (policy.evidence && !busy && !compacting && bgCalls.length === 0 && activeWorkers.length === 0) {
		const pushLastTurnRow = (): void => {
			if (rows.length >= preTraceLimit) return;
			const lastTurn = state.agent.lastTurn;
			const waited = lastTurn?.humanWaitMs ?? 0;
			const lastElapsed = lastTurn !== null ? formatElapsed(Math.max(0, lastTurn.elapsedMs - waited)) : "";
			const lastClock = lastElapsed && waited >= 1000 ? `${lastElapsed} (${formatElapsed(waited)} waiting)` : lastElapsed;
			const turnMetrics = [
				...(turn?.prompt ? [`${theme.fg("fieldName", "in")} ${theme.fg("counter", turn.prompt)}`] : []),
				...(turn?.output ? [`${theme.fg("fieldName", "out")} ${theme.fg("counter", turn.output)}`] : []),
				...(turn?.cacheRead ? [`${theme.fg("fieldName", "cached")} ${theme.fg("wordmark", turn.cacheRead)}`] : []),
			].join(sep);
			const lastNote = lastClock ? theme.fg("annotation", lastClock) : "";
			const turnBody = turnMetrics || (lastClock ? theme.fg("annotation", `completed in ${lastClock}`) : "");
			if (turnBody) {
				rows.push(taggedRow(theme, "LAST TURN", "sectionHeading", turnBody, turnMetrics ? lastNote : "", innerW));
			}
		};

		const pushSessionRow = (): void => {
			if (!toolsLine || rows.length >= preTraceLimit) return;
			const sessionRight =
				ready?.sessionToolTime !== undefined
					? theme.fg("annotation", `${ready.sessionToolTime} in tools`)
					: theme.fg("metadata", "session");
			rows.push(taggedRow(theme, "SESSION", "sectionHeading", toolsLine, sessionRight, innerW));
		};

		if (policy.provenance) {
			// Detailed (`dashboardRows: 6`): show both single-period rows (`LAST TURN` + `SESSION`) above `TRACE`.
			pushLastTurnRow();
			pushSessionRow();
		} else {
			// Standard (`dashboardRows: 4`): prioritize `SESSION` tool/error counts (not on the transcript receipt),
			// falling back to `LAST TURN` only when the accumulated session tally is empty.
			pushSessionRow();
			pushLastTurnRow();
		}
	}

	// 9. TRACE ROW (Detailed tier: `policy.provenance === true` — strictly whole-session provenance & #434 invariants)
	if (policy.provenance && rows.length < maxRows) {
		const traceParts: string[] = [];
		if (telemetry.kind === "ready") {
			const neverSent = telemetry.neverSent;
			const unknownUsage = telemetry.tokens !== null && telemetry.measuredTokens === null;
			const sessionTokens =
				telemetry.measuredTokens !== null
					? telemetry.measuredTokens
					: telemetry.tokens === null && neverSent !== null
						? "0"
						: null;
			if (unknownUsage) {
				traceParts.push(theme.fg("unknownValue", "usage not measured"));
			} else if (sessionTokens !== null) {
				traceParts.push(`${theme.fg("fieldName", "session")} ${theme.fg("counter", `${sessionTokens} tokens`)}`);
			}
			const ceiling =
				typeof state.costCeilingUsd === "number" && Number.isFinite(state.costCeilingUsd) && state.costCeilingUsd > 0
					? renderUsdLimit(state.costCeilingUsd)
					: null;
			if (hasMeasuredCost) {
				traceParts.push(
					ceiling ? `${theme.fg("counter", rawCost)} ${theme.fg("metadata", `/ ${ceiling}`)}` : theme.fg("counter", rawCost),
				);
			} else if (sessionTokens !== null && neverSent === null) {
				traceParts.push(theme.fg("metadata", "unpriced"));
			}
			if (neverSent) traceParts.push(theme.fg("warning", neverSent));
		} else if (telemetry.kind === "reading") {
			traceParts.push(theme.fg("metadata", "telemetry reading"));
		} else {
			traceParts.push(theme.fg("metadata", "telemetry unavailable"));
		}
		rows.push(
			taggedRow(
				theme,
				"TRACE",
				"wordmarkCode",
				joinParts(theme, traceParts, innerW - TAG_COL_WIDTH - 10),
				theme.fg("metadata", `v${PACKAGE_VERSION}`),
				innerW,
			),
		);
	}

	const visibleRows = rows.slice(0, maxRows);
	const live =
		voice !== null ||
		busy ||
		compacting ||
		activeWorkers.length > 0 ||
		bgCalls.length > 0 ||
		hasRunningShell ||
		ctxActivityRunning ||
		unresolved.length > 0;
	const topRail = paintRaisedSurfaceRow(
		baseTheme,
		paintSpectrumRule(baseTheme, Math.max(1, w - 2), live ? GLYPH.laneRule : GLYPH.rule),
		w,
	);
	const bodyRows = visibleRows.map((row, index) => {
		const bar = paintVerticalSpectrumBar(baseTheme, index, visibleRows.length, GLYPH.stripeBar);
		return paintRaisedSurfaceRow(baseTheme, `${bar} ${padAnsi(row, innerW, GLYPH.ellipsis)}`, w);
	});
	const bottomRail = paintRaisedSurfaceRow(baseTheme, theme.fg("divider", GLYPH.rule.repeat(Math.max(1, w - 2))), w);

	const noticeLines = hasNotices
		? formatNotificationPanel(state.notices ?? [], w, {
				...(state.dismissKeyLabel ? { dismissKeyLabel: state.dismissKeyLabel } : {}),
				...(state.endedNotices ? { ended: state.endedNotices } : {}),
				now: state.now,
				theme: baseTheme,
			})
		: [];
	const lines = [
		topRail,
		...bodyRows,
		bottomRail,
		...noticeLines,
		...renderExtensionsIsland(baseTheme, state.extensionFacts, w),
	];
	if (memoKey !== null) lastDeckMemo = { key: memoKey, lines };
	return lines;
}
