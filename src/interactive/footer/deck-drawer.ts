// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Hybrid B->A `Alt+U` boxed island deck drawer (`Route`, `Work`, `Context`).
 *
 * Open by default at `detailed` (`Alt+U` still folds it); closed by default at `compact`
 * and `standard` (`Alt+U` opens it). Auto-folds under W1 (< 44 cols), H1 (< 20 rows), or
 * while any modal overlay owns the dock.
 *
 * Strictly zero inline keycaps beside facts, zero `Fleet idle` / `Notices none` filler,
 * light-theme `overOwned` contrast lift on all borders/dividers/tracks over `raisedSurface`,
 * and memoized by `(width, terminalRows, tier, skinEpoch, factsRevision, secondBucket)`.
 */

import { formatCount, formatElapsed } from "../../core/format-time.js";
import type { JobRecord } from "../../core/job-types.js";
import { presentationTier, tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import { COST_NOT_MEASURED, renderUsdLimit } from "../../core/telemetry/render.js";
import { motionEnabled } from "../../core/terminal-preferences.js";
import { autonomyModeReadout, autonomyWindowReadout } from "../../domains/safety/autonomy-readout.js";
import { taskBoardCounts } from "../../domains/session/task-board.js";
import { truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { redactSecretString } from "../../lib/secrets/redaction.js";
import { buildSegmentedContextBar } from "../context-bar.js";
import { contextPercentRole, renderContextMeterBar } from "../context-meter.js";
import { ACTIVE_DISPATCH_STATUSES } from "../footer-panel.js";
import { continuousMotionAllowed, continuousStepMs, MOTION_SHIMMER_STEP_MS } from "../motion.js";
import type { BoxIslandOptions } from "../theme/index.js";
import { boxIsland, GLYPH, onRaisedTheme, type PancodeTheme, pancodeTheme } from "../theme/index.js";
import { type PancodeToken, skinEpoch } from "../theme/tokens.js";
import {
	type ContextOccupancyFacts,
	contextBreakdownForBar,
	contextReadingQualifier,
	thinkingRailUnit,
} from "./context-rail.js";
import type { FooterDashboardRenderState } from "./dashboard.js";
import { extensionFactsKey, renderExtensionsIsland } from "./extension-facts.js";
import { formatNotificationPanel } from "./notifications.js";
import {
	activeTaskBrief,
	contextOccupancyFrom,
	elideModelId,
	footerRateSpeed,
	isMainBusy,
	renderPhaseSegment,
} from "./status-line.js";

const DECK_H1_ROWS = 20;
const DECK_W1_CELLS = 44;
const DECK_TWO_COL_MIN = 60;
const DECK_THREE_COL_MIN = 80;
const DECK_WIDE_MIN = 112;
const TITLE_META_CHROME = 8; // boxIsland's corners, leads and spaces around the title and meta
const CONTEXT_META_RESERVE = 9; // `100% full`
const LOOP_METER_CELLS = 6;
const CONTEXT_METER_TARGET = 6;
const CONTEXT_METER_MAX = 16;

const clean = (value: string): string => sanitizeCallTargetText(redactSecretString(value));

/** A card title stays neutral (`sectionHeading`) while the agent is idle; a live turn lends it the card's role accent. */
const cardTitleToken = (busy: boolean, live: PancodeToken): PancodeToken => (busy ? live : "sectionHeading");

const COMPACT_COUNT = /^(\d+(?:\.\d+)?)([kmgb]?)$/iu;
const COUNT_SCALE: Readonly<Record<string, number>> = { "": 1, k: 1e3, m: 1e6, g: 1e9, b: 1e9 };

function countValue(text: string): number | null {
	const match = COMPACT_COUNT.exec(text.replaceAll(",", ""));
	if (!match) return null;
	const scale = COUNT_SCALE[(match[2] ?? "").toLowerCase()];
	return scale === undefined ? null : Number(match[1]) * scale;
}

function cacheHitPercent(cache: { read: string; write: string; uncached: string } | null | undefined): number | null {
	if (!cache) return null;
	const read = countValue(cache.read);
	const write = countValue(cache.write);
	const uncached = countValue(cache.uncached);
	if (read === null || write === null || uncached === null) return null;
	const total = read + write + uncached;
	return total > 0 ? Math.round((read / total) * 100) : null;
}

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

function formatLoopMeter(theme: PancodeTheme, filled: number): string {
	const clamped = Math.max(0, Math.min(LOOP_METER_CELLS, filled));
	return (
		theme.fg("composerRail", GLYPH.meterFull.repeat(clamped)) +
		theme.fg("meterFree", GLYPH.meterEmpty.repeat(LOOP_METER_CELLS - clamped))
	);
}

function renderLoopLine(theme: PancodeTheme, loops: readonly JobRecord[], now: number, room: number): string | null {
	const active = loops.find((job) => job.state !== "terminal");
	if (!active) return null;
	const counter = active.spec.count === null ? `${active.settled}` : `${active.settled}/${active.spec.count}`;
	const dueAt = active.active === null ? active.nextDueAt : null;
	const filled =
		dueAt !== null && active.spec.intervalMs > 0
			? Math.min(
					LOOP_METER_CELLS,
					Math.max(0, Math.floor((1 - (dueAt - now) / active.spec.intervalMs) * LOOP_METER_CELLS)),
				)
			: 0;
	const meterBar = dueAt !== null ? ` ${formatLoopMeter(theme, filled)}` : "";
	const countdown = dueAt === null ? null : dueAt <= now ? "now" : formatElapsed(dueAt - now);
	const next =
		countdown !== null
			? `${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("annotation", "next")} ${theme.fg("counter", countdown)}`
			: "";
	const full = `${theme.fg("fieldName", "Loop")} ${theme.fg("counter", counter)}${meterBar}${next}`;
	if (visibleWidth(full) <= room) return full;
	const compact = `${theme.fg("fieldName", "Loop")} ${theme.fg("counter", counter)}${next}`;
	return truncateToWidth(compact, Math.max(1, room), GLYPH.ellipsis, false);
}

function renderToolsSummary(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	busy: boolean,
	room: number,
	omitCallCount = false,
): string | null {
	const counts = state.toolCounts;
	const entries = Object.entries(counts.tools)
		.filter(([, count]) => count > 0)
		.sort((a, b) => b[1] - a[1]);
	const totalCalls = entries.reduce((sum, [, count]) => sum + count, 0);
	const active = counts.active ?? 0;
	if (busy && active > 0) {
		const parts = [
			`${theme.fg("fieldName", "Tools")} ${theme.fg("counter", `${active}`)} ${theme.fg("annotation", "active")}`,
			...(totalCalls > 0 ? [theme.fg("annotation", `${totalCalls} ${totalCalls === 1 ? "call" : "calls"}`)] : []),
		];
		return joinParts(theme, parts, room);
	}
	if (totalCalls === 0) return null;
	const top = entries
		.slice(0, 2)
		.map(([name, count]) => `${clean(name)} ${count}`)
		.join(` ${GLYPH.sep} `);
	if (omitCallCount && top) {
		return truncateToWidth(
			`${theme.fg("fieldName", "Tools")}  ${theme.fg("metadata", top)}`,
			room,
			GLYPH.ellipsis,
			false,
		);
	}
	const lead = `${theme.fg("fieldName", "Tools")} ${theme.fg("counter", `${totalCalls}`)} ${theme.fg("annotation", totalCalls === 1 ? "call" : "calls")}`;
	return joinParts(theme, [lead, ...(top ? [theme.fg("metadata", top)] : [])], room);
}

function routeMeta(theme: PancodeTheme, state: FooterDashboardRenderState, narrow: boolean): string {
	const autonomy = state.session.autonomy ?? "default";
	if (autonomy === "yolo") {
		const confinement = state.session.yoloConfinement === "unconfined" ? "unconfined" : "contained";
		const osSandbox = state.session.autonomyWindow?.osSandbox !== false;
		// A missing OS sandbox reads `no sandbox` at every width; the verbose form fits only a wide Route card.
		const readout = autonomyModeReadout({ confinement, osSandbox, narrow: narrow || !osSandbox, dot: GLYPH.sep });
		const label = narrow && confinement === "contained" && osSandbox ? "YOLO" : readout.text;
		return theme.style(readout.tone === "warning" ? "warning" : "yoloLabel", label, { bold: true });
	}
	return theme.fg("annotation", narrow ? clean(autonomy) : `autonomy ${clean(autonomy)}`);
}

function routeBox(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	width: number,
	title: string,
	lines: string[],
	contextMeta?: string,
): BoxIslandOptions {
	const yolo = state.session.autonomy === "yolo";
	const mode = contextMeta === undefined || yolo ? routeMeta(theme, state, width < 30 || contextMeta !== undefined) : "";
	const room = width - visibleWidth(title) - TITLE_META_CHROME;
	let rightMeta = [mode, contextMeta].filter(Boolean).join(theme.fg("separator", ` ${GLYPH.sep} `));
	if (mode && visibleWidth(rightMeta) > room) {
		rightMeta = routeMeta(theme, state, true);
		if (yolo && visibleWidth(rightMeta) > room) {
			// Keep the model on row one. Use a spare body row for the disclosure before growing the whole deck.
			const spare = lines.indexOf("", 1);
			if (spare < 0) lines.push(rightMeta);
			else lines[spare] = rightMeta;
			rightMeta = contextMeta ?? "";
		}
	}
	return {
		title,
		titleToken: cardTitleToken(isMainBusy(state.status), "activeModelIdentity"),
		width,
		lines,
		rightMeta,
		rightMetaRaw: true,
	};
}

function routeThinkingLine(
	theme: PancodeTheme,
	state: FooterDashboardRenderState,
	detailed: boolean,
	room: number,
): string {
	const thinking = state.thinking;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const autonomy = state.session.autonomy ?? "default";
	const window = autonomy === "yolo" ? (state.session.autonomyWindow ?? null) : null;

	let thinkPart = "";
	if (thinking && !thinking.quiet && (thinking.hasLevels || thinking.note !== undefined)) {
		const unit = thinkingRailUnit(theme, thinking, "marks");
		if (unit) {
			if (detailed) {
				thinkPart = unit;
			} else {
				const plainUnit = thinkingRailUnit(theme, thinking, "labelled");
				// Avoid doubling "think think low" when marks already fell back to `think <level>` (ASCII / NO_COLOR).
				thinkPart = unit === plainUnit ? unit : `${theme.fg("fieldName", "think")} ${unit}`;
			}
		}
	}

	if (detailed) {
		const confinement = state.session.yoloConfinement === "unconfined" ? "unconfined" : "contained";
		const osSandbox = state.session.autonomyWindow?.osSandbox !== false;
		const sandboxDetail =
			autonomy === "yolo"
				? confinement === "unconfined"
					? theme.fg("warning", "unconfined")
					: osSandbox
						? theme.fg("annotation", "auto in ws")
						: theme.fg("warning", "no OS sandbox")
				: theme.fg("annotation", "auto in ws");
		return joinParts(theme, [thinkPart, sandboxDetail], room);
	}

	if (window !== null) {
		const cap = autonomyWindowReadout(window, { narrow: true, dot: GLYPH.sep, resumeHint: "Enter continues" });
		if (cap !== null) {
			const capStyled = theme.fg(cap.tone === "warning" ? "warning" : "annotation", cap.text);
			if (thinkPart && visibleWidth(`${thinkPart}${sep}${capStyled}`) <= room) {
				return `${thinkPart}${sep}${capStyled}`;
			}
			// Step down thinking to word-only (`low · 0/100 turns`) before clipping the nearest YOLO cap.
			const wordOnly =
				thinking && !thinking.quiet && (thinking.hasLevels || thinking.note !== undefined)
					? thinkingRailUnit(theme, thinking, "word")
					: null;
			if (wordOnly && visibleWidth(`${wordOnly}${sep}${capStyled}`) <= room) {
				return `${wordOnly}${sep}${capStyled}`;
			}
			return truncateToWidth(capStyled, room, GLYPH.ellipsis, false);
		}
	}
	return truncateToWidth(thinkPart, room, GLYPH.ellipsis, false);
}

function renderRouteIsland(
	baseTheme: PancodeTheme,
	state: FooterDashboardRenderState,
	islandWidth: number,
	totalWidth: number,
	detailed: boolean,
): BoxIslandOptions {
	const theme = onRaisedTheme(baseTheme);
	const contentWidth = Math.max(1, islandWidth - 4);
	const rawModel = clean(state.session.modelId ?? state.session.connection ?? "not configured");
	const connection = state.session.connectionId ? clean(state.session.connectionId) : null;
	const connectionSuffixWidth = connection && state.session.modelId ? visibleWidth(connection) + 3 : 0;
	const fittedModel = elideModelId(
		rawModel,
		connectionSuffixWidth > 0 && contentWidth - connectionSuffixWidth >= 12
			? contentWidth - connectionSuffixWidth
			: contentWidth,
	);
	const model = theme.style("activeModelIdentity", fittedModel, { bold: true });
	const connectionFact = connection && state.session.modelId ? theme.fg("footerIdentity", connection) : "";
	const row1 = joinParts(theme, [model, connectionFact], contentWidth);
	const thinking = routeThinkingLine(theme, state, detailed, contentWidth);
	// At 80 cols a full model name can leave no room for its connection. Use the existing support row
	// if both facts fit; never buy the connection by shortening a thinking or safety readout.
	const spillConnection = connectionFact && visibleWidth(fittedModel) + connectionSuffixWidth > contentWidth;
	const row2 =
		spillConnection && visibleWidth(connectionFact) <= contentWidth
			? joinParts(theme, [thinking, connectionFact], contentWidth)
			: thinking;
	const lines = [row1, row2];
	if (detailed) {
		const autonomy = state.session.autonomy ?? "default";
		const window = autonomy === "yolo" ? (state.session.autonomyWindow ?? null) : null;
		let row3 = "";
		if (window !== null) {
			const readout = (narrow: boolean) =>
				autonomyWindowReadout(window, { narrow, dot: GLYPH.sep, resumeHint: "Enter continues" });
			const all = readout(totalWidth < DECK_WIDE_MIN);
			// Whole meters only: a clipped `0/12…` reads as a figure. A warning that cannot show every meter names the
			// one that earned it instead of the first that fits.
			const cap = all !== null && all.tone === "warning" && visibleWidth(all.text) > contentWidth ? readout(true) : all;
			if (cap !== null) {
				const tone = cap.tone === "warning" ? "warning" : "annotation";
				row3 = joinParts(
					theme,
					cap.text.split(` ${GLYPH.sep} `).map((meter) => theme.fg(tone, meter)),
					contentWidth,
				);
			}
		} else {
			const parts: string[] = [];
			if (state.context.memory) parts.push(theme.fg("annotation", clean(state.context.memory)));
			const skills = state.session.activeSkills ?? [];
			if (skills.length > 0) {
				const first = clean(skills[0] ?? "");
				parts.push(theme.fg("annotation", skills.length > 1 ? `skill ${first} +${skills.length - 1}` : `skill ${first}`));
			}
			const mcpCount = state.connections?.mcp.length ?? 0;
			if (mcpCount > 0) parts.push(theme.fg("annotation", `mcp ${mcpCount}`));
			row3 = joinParts(theme, parts, contentWidth);
		}
		lines.push(row3);
	}

	return routeBox(theme, state, islandWidth, "Route", lines);
}

function renderDetailedTaskRow(theme: PancodeTheme, state: FooterDashboardRenderState, room: number): string | null {
	const board = state.agent.taskBoard;
	if (!board || board.tasks.length === 0) return null;
	const counts = taskBoardCounts(board);
	if (counts.open === 0) return null;
	const active =
		board.tasks.find((task) => task.status === "active") ?? board.tasks.find((task) => task.status === "blocked");
	const head = `${theme.fg("fieldName", "Tasks")} ${theme.fg("counter", `${counts.completed}/${counts.total}`)}`;
	if (!active) return visibleWidth(head) <= room ? head : null;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const marker = active.status === "blocked" ? theme.fg("warning", GLYPH.warn) : theme.fg("activity", GLYPH.running);
	const titleRoom = room - visibleWidth(head) - 5;
	if (titleRoom < 6) return visibleWidth(head) <= room ? head : null;
	const title = truncateToWidth(clean(active.title), titleRoom, GLYPH.ellipsis, false);
	return `${head}${sep}${marker} ${theme.fg("body", title)}`;
}

function renderWorkIsland(
	baseTheme: PancodeTheme,
	state: FooterDashboardRenderState,
	islandWidth: number,
	totalWidth: number,
	detailed: boolean,
): BoxIslandOptions {
	const theme = onRaisedTheme(baseTheme);
	const contentWidth = Math.max(1, islandWidth - 4);
	const busy = isMainBusy(state.status);
	const loops: readonly JobRecord[] = state.loops ?? [];

	let row1: string;
	if (busy) {
		row1 = renderPhaseSegment(theme, state, totalWidth, contentWidth);
	} else if (
		(state.readiness && (!state.readiness.available || state.readiness.health === "down")) ||
		state.readiness?.lastStop === "error" ||
		state.readiness?.lastStop === "no_answer" ||
		(state.status.phase === "ended" && state.status.summary?.stopReason === "error")
	) {
		row1 = renderPhaseSegment(theme, state, totalWidth, contentWidth);
	} else {
		const last = state.agent.lastTurn;
		if (last !== null) {
			const workMs = Math.max(0, last.elapsedMs - (last.humanWaitMs ?? 0));
			// The receipt's model-call count, never the tool tally: the card sat under `✓ Done · 7 calls` saying 6.
			const turn = state.telemetry.kind === "ready" ? state.telemetry.turn : null;
			const calls = turn?.calls ?? 0;
			if (detailed) {
				const parts = [
					`${theme.fg("success", GLYPH.ok)} ${theme.fg("fieldValue", `Last ${formatElapsed(workMs)}`)}`,
					...(calls > 0 ? [theme.fg("annotation", `${calls} ${calls === 1 ? "call" : "calls"}`)] : []),
					// `in` is the uncached part, so it reads `new in` beside a cache read, as the turn receipt does.
					...(turn?.input ? [theme.fg("metadata", `${turn.cacheRead === null ? "in" : "new in"} ${turn.input}`)] : []),
					...(turn?.output ? [theme.fg("metadata", `out ${turn.output}`)] : []),
				];
				row1 = joinParts(theme, parts, contentWidth);
			} else {
				const callsSuffix = calls > 0 ? ` (${calls} ${calls === 1 ? "call" : "calls"})` : "";
				const parts = [
					`${theme.fg("success", GLYPH.ok)} ${theme.fg("success", "Ready")}`,
					theme.fg("annotation", `last ${formatElapsed(workMs)}${callsSuffix}`),
				];
				row1 = joinParts(theme, parts, contentWidth);
			}
		} else {
			row1 = `${theme.fg("success", GLYPH.ok)} ${theme.fg("success", "Ready")}`;
		}
	}

	const taskLine = detailed
		? renderDetailedTaskRow(theme, state, contentWidth)
		: activeTaskBrief(theme, state, contentWidth);
	const loopLine = loops.length > 0 ? renderLoopLine(theme, loops, state.now, contentWidth) : null;
	const row1HasCalls =
		detailed &&
		!busy &&
		state.agent.lastTurn !== null &&
		state.telemetry.kind === "ready" &&
		(state.telemetry.turn?.calls ?? 0) > 0;
	const toolsLine = renderToolsSummary(theme, state, busy, contentWidth, row1HasCalls);
	const liveWorkers = state.dispatchRows.filter(
		(row) => row.plan === undefined && ACTIVE_DISPATCH_STATUSES.has(row.status),
	).length;
	const bandOwnsLoop = state.fleetBandVisible === true && (totalWidth >= 80 || liveWorkers === 0);

	let row2 = taskLine ?? "";
	let toolsUsedOnRow2 = false;
	if (!row2 && !detailed && busy && loopLine && !bandOwnsLoop) {
		row2 = loopLine;
	} else if (!row2 && detailed && !busy && toolsLine) {
		row2 = toolsLine;
		toolsUsedOnRow2 = true;
	}

	const lines = [row1, row2];
	if (detailed) {
		const endedCount = (state.endedNotices ?? []).filter(
			(notice) => notice.level === "warning" || notice.level === "error",
		).length;
		let row3 = "";
		if (loopLine) {
			row3 = loopLine;
		} else if (endedCount > 0) {
			row3 = truncateToWidth(
				`${theme.fg("warning", GLYPH.warn)} ${theme.fg("warning", `${endedCount} earlier ${endedCount === 1 ? "alert" : "alerts"}`)}${theme.fg("separator", ` ${GLYPH.sep} `)}${theme.fg("keyboardHint", "/usage")}`,
				contentWidth,
				GLYPH.ellipsis,
				false,
			);
		} else if (!toolsUsedOnRow2 && toolsLine) {
			row3 = toolsLine;
		}
		lines.push(row3);
	}

	const rightMeta =
		busy && state.status.phase !== "cancelling" ? theme.style("warning", "Esc cancels", { bold: true }) : "";
	return {
		title: "Work",
		titleToken: cardTitleToken(busy, "activity"),
		borderToken: busy ? "transcriptRule" : "border",
		rightMeta,
		rightMetaRaw: true,
		lines,
		width: islandWidth,
	};
}

function contextHeaderMeta(theme: PancodeTheme, facts: ContextOccupancyFacts): string {
	const used = facts.budget ? facts.used : (facts.ledger?.usedTokens ?? facts.used);
	const win = facts.budget ? facts.contextWindow : (facts.ledger?.contextWindow ?? facts.contextWindow);
	// Before the first measured turn, row 1 already states `window <W>`; leave header meta silent to avoid echoing it.
	if (used === null || !win) return "";
	const pct = (used / win) * 100;
	const whole = Math.round(pct);
	const pctStr = pct > 0 && whole === 0 ? "<1%" : `${whole}%`;
	const role = contextPercentRole(pct);
	const word = pct >= 95 ? " full" : pct >= 80 ? " high" : "";
	return theme.style(role, `${pctStr}${word}`, { bold: true });
}

function contextBarRow(theme: PancodeTheme, facts: ContextOccupancyFacts, room: number): string {
	const used = facts.budget ? facts.used : (facts.ledger?.usedTokens ?? facts.used);
	const win = facts.budget ? facts.contextWindow : (facts.ledger?.contextWindow ?? facts.contextWindow);
	if (used === null) {
		return win ? `${theme.fg("fieldName", "window")} ${theme.fg("counter", formatCount(win))}` : "";
	}
	const qualifier = contextReadingQualifier(facts);
	const qualPrefix =
		qualifier === "" ? "" : `${theme.fg("annotation", qualifier)}${qualifier === GLYPH.estimate ? "" : " "}`;
	// Right-align the reading with the card's header meta. Size the meter to what's left, not the other way around:
	// a long qualifier or window must not turn a measured limit into an ellipsis at 80 columns.
	const usedPart = `${qualPrefix}${theme.fg("metricValue", formatCount(used))}`;
	let reading = `${usedPart} ${theme.fg("metricUnit", "used")}`;
	if (win) {
		const limit = theme.fg("metricUnit", formatCount(win));
		const slash = theme.fg("separator", "/");
		reading = `${usedPart} ${slash} ${limit}`;
		if (room - visibleWidth(reading) - 1 < CONTEXT_METER_TARGET) reading = `${usedPart}${slash}${limit}`;
	}
	const trackRoom = room - visibleWidth(reading);
	const barCells = Math.min(CONTEXT_METER_MAX, trackRoom - 1);
	if (barCells <= 0) return truncateToWidth(reading, room, GLYPH.ellipsis, false);
	const bar =
		!facts.budget && facts.ledger
			? renderContextMeterBar(facts.ledger, barCells, theme)
			: buildSegmentedContextBar(theme, barCells, facts.contextWindow ?? 0, contextBreakdownForBar(facts), false);
	return `${bar}${" ".repeat(trackRoom - barCells)}${reading}`;
}

function renderContextIsland(
	baseTheme: PancodeTheme,
	state: FooterDashboardRenderState,
	islandWidth: number,
	title: string,
	detailed: boolean,
): BoxIslandOptions {
	const theme = onRaisedTheme(baseTheme);
	const contentWidth = Math.max(1, islandWidth - 4);
	const facts = contextOccupancyFrom(state);
	const row1 = contextBarRow(theme, facts, contentWidth);

	const speed = footerRateSpeed(state);
	const telemetry = state.telemetry;
	const rawCost = telemetry.kind === "ready" ? telemetry.cost : null;
	const hasMeasuredCost = rawCost !== null && rawCost !== COST_NOT_MEASURED;
	const cachePct = telemetry.kind === "ready" ? cacheHitPercent(telemetry.promptCache) : null;
	const ttft = telemetry.kind === "ready" ? (telemetry.speed?.ttft ?? null) : null;

	const lines = [row1];
	if (detailed) {
		const neverSent = telemetry.kind === "ready" ? telemetry.neverSent : null;
		const unknownUsage = telemetry.kind === "ready" && telemetry.tokens !== null && telemetry.measuredTokens === null;
		const sessionTokens =
			telemetry.kind === "ready"
				? telemetry.measuredTokens !== null
					? telemetry.measuredTokens
					: telemetry.tokens === null && neverSent !== null
						? "0"
						: null
				: null;
		const ceiling =
			typeof state.costCeilingUsd === "number" && Number.isFinite(state.costCeilingUsd) && state.costCeilingUsd > 0
				? renderUsdLimit(state.costCeilingUsd)
				: null;
		const costPart = hasMeasuredCost
			? ceiling
				? `${theme.fg("counter", rawCost)} ${theme.fg("metadata", `/ ${ceiling}`)}`
				: theme.fg("counter", rawCost)
			: sessionTokens !== null && neverSent === null
				? theme.fg("metadata", "unpriced")
				: "";
		const tokenLabel =
			sessionTokens !== null
				? neverSent && visibleWidth(`session ${sessionTokens} tokens ${GLYPH.sep} ${neverSent}`) > contentWidth
					? `${theme.fg("counter", `${sessionTokens} tok`)}`
					: `${theme.fg("fieldName", "session")} ${theme.fg("counter", `${sessionTokens} tokens`)}`
				: "";
		const row2Parts = [
			...(unknownUsage ? [theme.fg("unknownValue", "usage not measured")] : tokenLabel ? [tokenLabel] : []),
			...(costPart ? [costPart] : []),
			...(neverSent ? [theme.fg("warning", neverSent)] : []),
		];
		const row2 = joinParts(theme, row2Parts, contentWidth);
		lines.push(row2);

		const neverSentPlaced = neverSent === null || row2.includes(neverSent);
		const row3Parts = [
			...(!neverSentPlaced && neverSent ? [theme.fg("warning", neverSent)] : []),
			...(speed ? [theme.fg("counter", speed)] : []),
			...(ttft ? [`${theme.fg("fieldName", "ttft")} ${theme.fg("counter", ttft)}`] : []),
			...(cachePct !== null ? [theme.fg("annotation", `${cachePct}% cached`)] : []),
		];
		lines.push(joinParts(theme, row3Parts, contentWidth));
	} else {
		const row2Parts = [
			...(speed ? [theme.fg("counter", speed)] : []),
			...(hasMeasuredCost ? [theme.fg("counter", rawCost)] : []),
			...(cachePct !== null ? [theme.fg("annotation", `${cachePct}% cached`)] : []),
		];
		lines.push(joinParts(theme, row2Parts, contentWidth));
	}

	return {
		title,
		titleToken: cardTitleToken(isMainBusy(state.status), "metricValue"),
		rightMeta: contextHeaderMeta(theme, facts),
		rightMetaRaw: true,
		lines,
		width: islandWidth,
	};
}

function renderRouteModelRow(theme: PancodeTheme, state: FooterDashboardRenderState, contentWidth: number): string {
	const thinkWord =
		state.thinking && !state.thinking.quiet && state.thinking.hasLevels
			? thinkingRailUnit(theme, state.thinking, "word")
			: null;
	const thinkReserve = thinkWord ? visibleWidth(thinkWord) + 3 : 0;
	const model = elideModelId(
		clean(state.session.modelId ?? state.session.connection ?? "not configured"),
		contentWidth - thinkReserve,
	);
	return joinParts(
		theme,
		[theme.style("activeModelIdentity", model, { bold: true }), ...(thinkWord ? [thinkWord] : [])],
		contentWidth,
	);
}

function renderMergedRouteContextIsland(
	baseTheme: PancodeTheme,
	state: FooterDashboardRenderState,
	islandWidth: number,
	detailed: boolean,
): BoxIslandOptions {
	const theme = onRaisedTheme(baseTheme);
	const contentWidth = Math.max(1, islandWidth - 4);
	const facts = contextOccupancyFrom(state);
	const row1 = renderRouteModelRow(theme, state, contentWidth);
	const row2 = contextBarRow(theme, facts, contentWidth);
	const lines = [row1, row2];
	if (detailed) {
		const speed = footerRateSpeed(state);
		const rawCost = state.telemetry.kind === "ready" ? state.telemetry.cost : null;
		const cost = rawCost && rawCost !== COST_NOT_MEASURED ? rawCost : null;
		lines.push(
			joinParts(
				theme,
				[...(speed ? [theme.fg("counter", speed)] : []), ...(cost ? [theme.fg("counter", cost)] : [])],
				contentWidth,
			),
		);
	}
	const nonDefaultAutonomy = (state.session.autonomy ?? "default") !== "default";
	const ctxMeta = contextHeaderMeta(theme, facts);
	const title = nonDefaultAutonomy && islandWidth < 36 ? "Route" : "Route & Context";
	return routeBox(theme, state, islandWidth, title, lines, ctxMeta);
}

function renderStackedCompactDeck(baseTheme: PancodeTheme, state: FooterDashboardRenderState, width: number): string[] {
	const theme = onRaisedTheme(baseTheme);
	const contentWidth = Math.max(1, width - 4);
	const row1 = renderRouteModelRow(theme, state, contentWidth);
	const row2 = renderPhaseSegment(theme, state, width, contentWidth);
	const facts = contextOccupancyFrom(state);
	const percent = contextHeaderMeta(theme, facts);
	const meterRoom = percent ? Math.max(1, contentWidth - visibleWidth(percent) - 3) : contentWidth;
	const row3 = joinParts(theme, [contextBarRow(theme, facts, meterRoom), percent], contentWidth);
	return boxIsland(baseTheme, {
		title: "Details",
		rightMeta: routeMeta(theme, state, true),
		rightMetaRaw: true,
		lines: [row1, row2, row3],
		width,
	});
}

function joinIslandsHorizontal(theme: PancodeTheme, boxes: readonly BoxIslandOptions[]): string[] {
	const height = Math.max(...boxes.map((box) => box.lines.length));
	const islands = boxes.map((box) => {
		const extra = height - box.lines.length;
		return boxIsland(theme, extra ? { ...box, lines: [...box.lines, ...Array<string>(extra).fill("")] } : box);
	});
	return Array.from({ length: height + 2 }, (_, row) => islands.map((island) => island[row]).join(" "));
}

interface DeckDrawerOptions {
	readonly themeOverride?: PancodeTheme;
	/** Optional idle Capabilities map box lines (rendered below the islands when `!busy`). */
	readonly capabilityMapLines?: readonly string[];
	/** Stable cache key for `capabilityMapLines` so memoization stays O(1). */
	readonly capabilityMapKey?: string;
}

interface DeckMemo {
	key: string;
	lines: string[];
}

let lastDeckMemo: DeckMemo | null = null;

/**
 * Render the Hybrid B->A boxed island deck drawer, with the Extensions island under the islands
 * while any extension has a live status. Returns `[]` when auto-folded (W1 < 44 cols, H1 < 20 rows, or modal overlay owns dock).
 */
export function renderDeckDrawer(
	state: FooterDashboardRenderState,
	width: number,
	terminalRows = Number.POSITIVE_INFINITY,
	options: DeckDrawerOptions = {},
): string[] {
	const w = Math.max(1, Math.floor(width));
	if (w < DECK_W1_CELLS || terminalRows < DECK_H1_ROWS) return [];
	if (state.keyContext === "surface" || state.fleetBoardOpen === true) return [];

	const policy = tierPolicy(state.outputStyle ?? presentationTier());
	const detailed = policy.provenance;
	const busy = isMainBusy(state.status);
	const capLines = !busy && options.capabilityMapLines ? options.capabilityMapLines : [];

	const animating = busy && state.status.phase !== "tool_blocked" && motionEnabled();
	const timed = busy || (state.loops?.length ?? 0) > 0 || (state.background?.length ?? 0) > 0;
	const activeTheme = options.themeOverride ?? pancodeTheme();
	const shimmerTick =
		animating && continuousMotionAllowed() && activeTheme.truecolor
			? Math.floor(state.now / continuousStepMs(MOTION_SHIMMER_STEP_MS))
			: state.tick;
	const timeKey = animating
		? `${Math.floor(state.now / 1000)}:${shimmerTick}`
		: timed
			? `${Math.floor(state.now / 1000)}`
			: "0";
	const memoKey =
		options.themeOverride === undefined && state.factsRevision !== undefined
			? [
					w,
					terminalRows,
					policy.tier,
					tierRevision(),
					skinEpoch(),
					state.factsRevision,
					options.capabilityMapKey ?? capLines.length,
					extensionFactsKey(state.extensionFacts),
					timeKey,
				].join("|")
			: null;
	if (memoKey !== null && lastDeckMemo !== null && lastDeckMemo.key === memoKey) return lastDeckMemo.lines;

	const theme = options.themeOverride ?? pancodeTheme();
	let islandRows: string[];
	if (w >= DECK_THREE_COL_MIN) {
		// Grow Route and Work along with Context rather than leaving long model and task names in fixed columns.
		const inner = w - 2;
		const w1 = Math.max(24, Math.round(inner * 0.32));
		const contextTitle = detailed && w >= DECK_WIDE_MIN ? "Context & Spend" : "Context";
		// Reserve the pressure word even when usage is low, so crossing a threshold never shifts the columns.
		const contextFloor = visibleWidth(contextTitle) + TITLE_META_CHROME + CONTEXT_META_RESERVE;
		const w3 = Math.max(contextFloor, Math.round(inner * 0.28));
		const w2 = inner - w1 - w3;
		islandRows = joinIslandsHorizontal(theme, [
			renderRouteIsland(theme, state, w1, w, detailed),
			renderWorkIsland(theme, state, w2, w, detailed),
			renderContextIsland(theme, state, w3, contextTitle, detailed),
		]);
	} else if (w >= DECK_TWO_COL_MIN) {
		const w1 = Math.floor((w - 1) / 2);
		const w2 = w - 1 - w1;
		islandRows = joinIslandsHorizontal(theme, [
			renderMergedRouteContextIsland(theme, state, w1, detailed),
			renderWorkIsland(theme, state, w2, w, detailed),
		]);
	} else {
		islandRows = renderStackedCompactDeck(theme, state, w);
	}

	const noticeLines =
		(state.notices?.length ?? 0) > 0 || (state.endedNotices?.length ?? 0) > 0
			? formatNotificationPanel(state.notices ?? [], w, {
					...(state.dismissKeyLabel ? { dismissKeyLabel: state.dismissKeyLabel } : {}),
					...(state.endedNotices ? { ended: state.endedNotices } : {}),
					now: state.now,
					theme,
				})
			: [];
	const lines = [...islandRows, ...noticeLines, ...renderExtensionsIsland(theme, state.extensionFacts, w), ...capLines];
	if (memoKey !== null) lastDeckMemo = { key: memoKey, lines };
	return lines;
}
