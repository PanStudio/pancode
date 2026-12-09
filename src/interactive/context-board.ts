// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatCount } from "../core/format-time.js";
import type { CacheReportV1 } from "../core/telemetry/dto.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import { usageFigure, usageKnownAmount, usageUnmeasured } from "../core/views/usage-words.js";
import type { ContextLedger, ContextLedgerCategory } from "../domains/session/context-ledger.js";
import type { TelemetryReadModel, TelemetryView } from "../domains/telemetry/contract.js";
import { matchesKey, truncateToWidth, visibleWidth } from "../engine/tui.js";
import type { AgentMessage } from "../engine/types.js";
import type { ChatLoopEvent } from "../session-control/chat-loop.js";
import { coldReasonList } from "../session-control/cold-reasons.js";
import { contextBarGlyphs, contextCategorySwatch, contextPercentRole, renderUsedContextBar } from "./context-meter.js";
import type { RailFocusHint, RailFocusOwner } from "./keyboard-owner.js";
import type { TranscriptSide } from "./layout.js";
import type { MotionClock } from "./motion.js";
import { cacheEndGlyph, GLYPH, type PancodeTheme, type PancodeToken, padAnsi, pancodeTheme } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/**
 * The context board: one authoritative context readout beside the fullscreen transcript.
 *
 * Reads every total, percentage, and category split from the session's `ContextLedger`
 * (the exact same source `/context`, the footer gauge, and the HUD read). Draws one
 * contiguous stacked bar of used tokens in prompt order with at least one visible cell
 * per nonzero category, marks where the cache read ends and where autocompact triggers,
 * prints each nonzero category's exact token count beside its swatch (omitting zero
 * categories), and keeps the session cache facts (hit %, from cache, breaks).
 */

const MIN_MAIN_COLUMNS = 60;
const BOARD_MIN_WIDTH = 22;
const BOARD_MAX_WIDTH = 29;

/** Prompt-order categories shown on the board (at most 8 distinct hues). */
const BOARD_CATEGORIES: ReadonlyArray<readonly [ContextLedgerCategory, string]> = [
	["system", "system"],
	["tools", "tools"],
	["agents", "agents"],
	["skills", "skills"],
	["project", "project"],
	["memory", "memory"],
	["messages", "messages"],
	["toolResults", "results"],
];

interface BoardCacheState {
	/** Prefix tokens served from cache on the last settled call. */
	cachedTokens: number;
	/** Non-null when a main call of this turn broke the cache. */
	breakAt: number | null;
	lastBreak: CacheReportV1["breaks"][number] | null;
}

function emptyCacheState(): BoardCacheState {
	return { cachedTokens: 0, breakAt: null, lastBreak: null };
}

function boardPanelWidth(columns: number): number {
	const preferred = Math.floor(columns / 5);
	return Math.max(BOARD_MIN_WIDTH, Math.min(BOARD_MAX_WIDTH, preferred));
}

interface BoardSegment {
	readonly category: ContextLedgerCategory;
	readonly label: string;
	readonly tokens: number;
}

/**
 * Collapse `ledger.groups` into the 8 prompt-order categories, folding in-flight
 * `pending` and `streaming` tokens into `messages` so displayed counts sum to `usedTokens`
 * and zero categories are omitted.
 */
function boardSegments(ledger: ContextLedger): BoardSegment[] {
	const byCategory = new Map<ContextLedgerCategory, number>();
	for (const group of ledger.groups) {
		if (group.tokens <= 0) continue;
		const key: ContextLedgerCategory =
			group.category === "pending" || group.category === "streaming" ? "messages" : group.category;
		byCategory.set(key, (byCategory.get(key) ?? 0) + group.tokens);
	}
	const out: BoardSegment[] = [];
	for (const [category, label] of BOARD_CATEGORIES) {
		const tokens = byCategory.get(category) ?? 0;
		if (tokens > 0) out.push({ category, label, tokens });
	}
	return out;
}

/** Align `left` and `right` inside `width`, clipping `left` if needed while keeping `right` whole. */
function lrRow(left: string, right: string, width: number): string {
	const rightW = visibleWidth(right);
	if (rightW === 0) return truncateToWidth(left, width, GLYPH.ellipsis, false);
	if (rightW >= width) return truncateToWidth(right, width, GLYPH.ellipsis, false);
	const leftMax = Math.max(1, width - rightW - 1);
	const fittedLeft = truncateToWidth(left, leftMax, GLYPH.ellipsis, false);
	const gap = Math.max(1, width - visibleWidth(fittedLeft) - rightW);
	return `${fittedLeft}${" ".repeat(gap)}${right}`;
}

/**
 * One-line cache boundary track aligned directly beneath the used stacked bar.
 * Accent teal marks the cached prefix span ending at `cacheCol`; a cache break
 * marks its boundary in error red.
 */
function renderCacheTrack(
	theme: PancodeTheme,
	usedTokens: number,
	cachedTokens: number,
	breakAt: number | null,
	width: number,
): string | null {
	if (width <= 0 || usedTokens <= 0) return null;
	const clampedCached = Math.min(usedTokens, Math.max(0, cachedTokens));
	if (clampedCached <= 0 && breakAt === null) return null;
	const pointer = cacheEndGlyph();
	const spanChar = asciiOnly() ? "-" : GLYPH.laneRule;
	const trackChar = " ";
	const endCol = clampedCached > 0 ? Math.max(1, Math.min(width, Math.round((clampedCached / usedTokens) * width))) : 0;
	const breakCol =
		breakAt !== null
			? Math.max(0, Math.min(width - 1, Math.round((Math.min(usedTokens, breakAt) / usedTokens) * width)))
			: -1;
	let out = "";
	for (let col = 0; col < width; col += 1) {
		if (col === breakCol) {
			out += theme.fg("error", GLYPH.error);
		} else if (endCol > 0 && col === endCol - 1) {
			out += theme.fg("activity", pointer);
		} else if (col < endCol) {
			out += theme.fg("activity", spanChar);
		} else {
			out += trackChar;
		}
	}
	return out;
}

/**
 * One-line window-scale track marking used capacity and the autocompact trigger position.
 */
function renderThresholdTrack(theme: PancodeTheme, ledger: ContextLedger, width: number): string | null {
	if (width <= 0 || ledger.contextWindow <= 0 || ledger.compactionThreshold === null) return null;
	const { filled, free } = contextBarGlyphs();
	const usedRatio = Math.max(0, Math.min(1, ledger.usedTokens / ledger.contextWindow));
	const usedCols = ledger.usedTokens > 0 ? Math.max(1, Math.min(width, Math.round(usedRatio * width))) : 0;
	const triggerCol = Math.max(0, Math.min(width - 1, Math.round(ledger.compactionThreshold * width)));
	const triggerMark = asciiOnly() ? "|" : GLYPH.rail;
	const overTrigger = ledger.overTriggerTokens > 0;
	const fillTone: PancodeToken = overTrigger ? "warning" : "annotation";
	let out = "";
	for (let col = 0; col < width; col += 1) {
		if (col === triggerCol) {
			out += theme.fg("warning", triggerMark);
		} else if (col < usedCols) {
			out += theme.fg(fillTone, filled);
		} else {
			out += theme.fg("meterFree", free);
		}
	}
	return out;
}

/** The cache figures the read model folded for the session, as /usage and the exit card state them. */
function scoreRows(cache: CacheReportV1 | undefined): Array<[string, string]> {
	const share = cache?.share;
	const measured = share !== undefined && !("kind" in share.fact) && share.fact.coverage.measured > 0;
	const breaks = cache ? `${cache.breaks.length}` : GLYPH.none;
	const read = cache ? usageKnownAmount(cache.cacheRead) : null;
	return [
		["cache hit", measured ? share.display : GLYPH.none],
		["from cache", read === null ? GLYPH.none : formatCount(read)],
		[
			"breaks",
			cache && cache.breaks.length > 0 && !usageUnmeasured(cache.breakUsd)
				? `${breaks} ${GLYPH.sep} ${usageFigure(cache.breakUsd)}`
				: breaks,
		],
	];
}

/** Two lines naming the lever the board's state calls for: the commands are the real ones. */
function hint(state: BoardCacheState, ledger: ContextLedger): [PancodeToken, string, string] {
	const last = state.lastBreak;
	if (state.breakAt !== null && last) {
		const reasons = last.expectedColdReasons ?? [];
		if (reasons.length > 0) return ["error", "cache broke after", coldReasonList(reasons)];
		const section = last.firstDivergentSection;
		const known =
			(section.fact.kind === "measured" || section.fact.kind === "estimated") && typeof section.fact.value === "string";
		return known
			? ["error", "cache broke after", `${section.display} changed`]
			: ["error", "cache broke:", "cause not reported"];
	}
	const trigger = ledger.contextWindow - ledger.reserveTokens;
	if (ledger.reserveTokens > 0 && ledger.usedTokens >= trigger - ledger.contextWindow * 0.05) {
		return ["warning", "near the trigger:", "/compact frees room"];
	}
	if (ledger.usedTokens <= 0) return ["annotation", "fills as calls land", ""];
	return ["annotation", "/context explains it", ""];
}

function ledgerKey(ledger: ContextLedger): string {
	const groupSig = ledger.groups.map((g) => `${g.category}:${g.tokens}`).join(",");
	return `${ledger.contextWindow}|${ledger.reserveTokens}|${ledger.usedTokens}|${ledger.percent}|${ledger.compactionThreshold}|${ledger.promptCache?.cacheReadTokens ?? ""}|${groupSig}`;
}

function latestCachedTokens(messages: ReadonlyArray<AgentMessage>): number {
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i];
		if (msg?.role === "assistant" && typeof msg.usage?.cacheRead === "number") {
			return Math.max(0, msg.usage.cacheRead);
		}
	}
	return 0;
}

export interface ContextBoardOptions {
	chat: {
		onEvent(handler: (event: ChatLoopEvent) => void): () => void;
		onSessionReset?(handler: () => void): () => void;
		contextLedger(): ContextLedger;
		isStreaming(): boolean;
		screenWindow(): { messages: ReadonlyArray<AgentMessage> } | null;
	};
	bus: Pick<TelemetryHub, "subscribe">;
	/** The read model the score is read from; absent shows no score. */
	telemetry?: Pick<TelemetryReadModel, "live" | "subscribe">;
	motion: MotionClock;
	terminal: { readonly columns: number; readonly rows?: number | undefined };
	requestRender(): void;
	/** Open the read-only /context inspection; absent, the summary has no Enter. */
	inspect?(): void;
	/** The board took or gave back the keyboard, or its selection moved: what the footer names has changed. */
	onFocusChange?(): void;
}

export interface ContextBoard extends TranscriptSide, RailFocusOwner {
	/** Show or hide the board; false when the terminal is too narrow to show it. */
	toggle(): boolean;
	/** True only when toggled on and currently visible at the terminal's width (not auto-hidden for narrow columns). */
	visible(): boolean;
	dispose(): void;
}

/** The main calls' breaks the read model newly lists; a side call's break is not this prefix's. */
function newMainBreaks(view: TelemetryView, cache: CacheReportV1, seen: Set<string>): CacheReportV1["breaks"] {
	const fresh = cache.breaks.filter((entry) => !seen.has(entry.attemptId));
	for (const entry of fresh) seen.add(entry.attemptId);
	if (fresh.length === 0) return [];
	const main = new Set(view.calls({ roles: ["main"] }).calls.map((call) => call.attemptId));
	return fresh.filter((entry) => main.has(entry.attemptId));
}

/** Show or hide the board; what stops it showing when it cannot, for the operator. */
export function toggleContextBoard(board: ContextBoard | null): string | null {
	if (board?.toggle()) return null;
	return board
		? "The context board needs a wider terminal."
		: "The context board shows beside the fullscreen transcript: set interface.mode to fullscreen.";
}

export function createContextBoard(options: ContextBoardOptions): ContextBoard {
	let shown = false;
	let lastVisible = false;
	let state = emptyCacheState();
	let ledger: ContextLedger | null = null;
	let score: CacheReportV1 | undefined;
	const seenBreaks = new Set<string>();
	let revision = 0;
	let cached: { key: string; lines: string[] } | null = null;
	let unsubscribe: Array<() => void> = [];
	let stale = false;
	let awaitingRuntime = false;
	let terminalSize = "";
	const listeners: Array<() => void> = [];
	let focused = false;
	/** Index into `stopRows`; 0 is the summary. */
	let selected = 0;
	/** The drawn rows Up and Down walk: summary, legend entries, and session facts. */
	let stopRows: number[] = [];

	const changed = (): void => {
		revision += 1;
		options.requestRender();
	};
	const readScore = (): void => {
		const view = options.telemetry?.live() ?? null;
		score = view?.cache();
		if (!view || !score) return;
		const main = newMainBreaks(view, score, seenBreaks);
		const last = main.at(-1);
		if (last) {
			state.breakAt = state.cachedTokens;
			state.lastBreak = last;
		}
	};
	const reseed = (): void => {
		const window = options.chat.screenWindow();
		awaitingRuntime = window === null;
		ledger = options.chat.contextLedger();
		state = emptyCacheState();
		state.cachedTokens = ledger.promptCache?.cacheReadTokens ?? latestCachedTokens(window?.messages ?? []);
		seenBreaks.clear();
		for (const entry of options.telemetry?.live()?.cache().breaks ?? []) seenBreaks.add(entry.attemptId);
		readScore();
	};
	const onEvent = (event: ChatLoopEvent): void => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			ledger = options.chat.contextLedger();
			const read = event.message.usage?.cacheRead;
			if (typeof read === "number" && Number.isFinite(read)) state.cachedTokens = Math.max(0, read);
			changed();
		} else if (event.type === "agent_start") {
			state.breakAt = null;
			state.lastBreak = null;
			changed();
		} else if (event.type === "agent_end") {
			ledger = options.chat.contextLedger();
			changed();
		}
	};
	const subscribe = (): void => {
		unsubscribe = [
			options.chat.onEvent(onEvent),
			options.bus.subscribe("context.pruned", () => {
				ledger = options.chat.contextLedger();
				state.cachedTokens = Math.min(state.cachedTokens, ledger.usedTokens);
				changed();
			}),
			options.bus.subscribe("context.snapshotted", () => {
				ledger = options.chat.contextLedger();
				changed();
			}),
			...(options.telemetry
				? [
						options.telemetry.subscribe("calls", () => {
							readScore();
							changed();
						}),
					]
				: []),
			...(options.chat.onSessionReset
				? [
						options.chat.onSessionReset(() => {
							stale = true;
							changed();
						}),
					]
				: []),
		];
	};
	const boardWidth = (): number => boardPanelWidth(options.terminal.columns);

	const setFocused = (next: boolean): void => {
		if (focused === next) return;
		focused = next;
		selected = 0;
		options.onFocusChange?.();
		options.requestRender();
	};

	const render = (width: number, viewportRows: number): string[] => {
		const lines = paint(width, viewportRows);
		if (lines.length === 0 && focused) queueMicrotask(() => setFocused(false));
		const row = focused ? stopRows[selected] : undefined;
		const line = row === undefined ? undefined : lines[row];
		if (line === undefined) return lines;
		const theme = pancodeTheme();
		const border = theme.fg("border", GLYPH.rail);
		if (!line.startsWith(border)) return lines;
		const marked = [...lines];
		marked[row as number] =
			`${theme.paint(GLYPH.right, { fg: "selectedOption", bold: true })}${line.slice(border.length)}`;
		return marked;
	};

	const syncVisibility = (nextVisible: boolean): void => {
		if (lastVisible === nextVisible) return;
		lastVisible = nextVisible;
		queueMicrotask(() => {
			for (const listener of listeners) listener();
		});
	};

	const paint = (width: number, viewportRows: number): string[] => {
		if (!shown || (width > boardWidth() && width - boardWidth() < MIN_MAIN_COLUMNS)) {
			syncVisibility(false);
			return [];
		}
		syncVisibility(true);
		if (stale || (awaitingRuntime && options.chat.screenWindow() !== null)) {
			stale = false;
			reseed();
			revision += 1;
		}
		// Always read from the single authoritative ledger so board, footer, HUD, and /context agree.
		const nextLedger = options.chat.contextLedger();
		if (ledger === null || ledgerKey(nextLedger) !== ledgerKey(ledger)) revision += 1;
		ledger = nextLedger;
		const resolvedCached =
			typeof ledger.promptCache?.cacheReadTokens === "number" && ledger.promptCache.cacheReadTokens >= 0
				? ledger.promptCache.cacheReadTokens
				: state.cachedTokens;

		const size = `${options.terminal.columns}x${options.terminal.rows ?? 0}`;
		if (size !== terminalSize) {
			if (terminalSize !== "") options.requestRender();
			terminalSize = size;
		}
		const panelWidth = boardWidth();
		const height = viewportRows > 0 ? viewportRows : 12;
		const inspectable = focused && options.inspect !== undefined;
		const key = `${panelWidth}|${height}|${revision}|${skinEpoch()}|${inspectable}|${resolvedCached}`;
		if (cached?.key === key) return cached.lines;

		const theme = pancodeTheme();
		const border = theme.fg("border", GLYPH.rail);
		const inner = Math.max(12, panelWidth - 2);
		const row = (text: string): string =>
			`${border} ${padAnsi(truncateToWidth(text, inner, GLYPH.ellipsis, false), inner)}`;

		const percent = ledger.percent;
		const percentText =
			percent === null ? "?" : percent > 0 && Math.round(percent) === 0 ? "<1%" : `${Math.round(percent)}%`;
		const titleText = inspectable ? "Inspect context" : "Context";
		const title = theme.style("sectionHeading", titleText, { bold: true });
		const headerLine = row(lrRow(title, theme.fg(contextPercentRole(percent), percentText), inner));

		const usedStr = `${formatCount(ledger.usedTokens)} / ${ledger.contextWindow > 0 ? formatCount(ledger.contextWindow) : "?"}`;
		const usedLine = row(`${theme.fg("counter", usedStr)} ${theme.fg("annotation", "used")}`);

		const segments = boardSegments(ledger);
		const barLine = row(renderUsedContextBar(segments, ledger.usedTokens, inner, theme));

		const cacheTrack = renderCacheTrack(theme, ledger.usedTokens, resolvedCached, state.breakAt, inner);
		const cacheLabelLine =
			resolvedCached > 0
				? row(
						lrRow(
							`${theme.fg("activity", cacheEndGlyph())} ${theme.fg("annotation", "cache end")}`,
							theme.fg("activity", formatCount(Math.min(ledger.usedTokens, resolvedCached))),
							inner,
						),
					)
				: null;

		const thresholdTrack = renderThresholdTrack(theme, ledger, inner);
		const thresholdLabelLine =
			ledger.compactionThreshold !== null && ledger.contextWindow > 0
				? row(
						lrRow(
							`${theme.fg("warning", asciiOnly() ? "|" : GLYPH.rail)} ${theme.fg("annotation", "compact")}`,
							theme.fg(
								ledger.overTriggerTokens > 0 ? "warning" : "counter",
								`${Math.round(ledger.compactionThreshold * 100)}% ${GLYPH.sep} ${formatCount(Math.max(0, ledger.contextWindow - ledger.reserveTokens))}`,
							),
							inner,
						),
					)
				: null;

		// Legend: nonzero categories only, in prompt order, with exact token counts beside each swatch.
		const legendLines = segments.map((segment) =>
			row(
				lrRow(
					`${contextCategorySwatch(segment.category, theme)} ${theme.fg("annotation", segment.label)}`,
					theme.fg("counter", formatCount(segment.tokens)),
					inner,
				),
			),
		);

		const [adviceToken, advice, adviceMore] = hint(state, ledger);
		const sessionHeading = row(theme.style("sectionHeading", "Session", { bold: true }));
		const sessionLines = scoreRows(score).map(([label, figure]) =>
			row(lrRow(theme.fg("annotation", label), theme.fg("counter", figure), inner)),
		);
		const adviceLines = [advice, adviceMore]
			.filter((text) => text.length > 0)
			.map((text) => row(theme.fg(adviceToken, text)));

		const lines: string[] = [];
		const nextStopRows: number[] = [];
		const pushLine = (line: string, stop = false): boolean => {
			if (lines.length >= height) return false;
			if (stop) nextStopRows.push(lines.length);
			lines.push(line);
			return true;
		};
		pushLine(headerLine, true);
		pushLine(usedLine, true);
		pushLine(barLine);
		if (cacheTrack !== null) pushLine(row(cacheTrack));
		if (cacheLabelLine !== null) pushLine(cacheLabelLine, true);
		if (thresholdTrack !== null) pushLine(row(thresholdTrack));
		if (thresholdLabelLine !== null) pushLine(thresholdLabelLine, true);
		if (legendLines.length > 0 && lines.length + 1 < height) {
			if (lines.length + 1 + legendLines.length <= height) pushLine(row(""));
			for (const line of legendLines) {
				if (!pushLine(line, true)) break;
			}
		}
		if (lines.length + 2 <= height) {
			if (lines.length + 2 + sessionLines.length <= height) pushLine(row(""));
			pushLine(sessionHeading);
			for (const line of sessionLines) {
				if (!pushLine(line, true)) break;
			}
		}
		for (const line of adviceLines) {
			if (!pushLine(line, true)) break;
		}
		while (lines.length < height) {
			lines.push(row(""));
		}

		stopRows = nextStopRows;
		selected = Math.min(selected, Math.max(0, stopRows.length - 1));
		cached = { key, lines };
		return lines;
	};

	const setShown = (next: boolean): void => {
		if (shown === next) return;
		shown = next;
		lastVisible = next && options.terminal.columns - boardWidth() >= MIN_MAIN_COLUMNS;
		if (!shown) setFocused(false);
		if (shown) {
			reseed();
			subscribe();
		} else {
			for (const off of unsubscribe) off();
			unsubscribe = [];
			cached = null;
			stale = false;
			awaitingRuntime = false;
		}
		for (const listener of listeners) listener();
		changed();
	};

	return {
		render,
		invalidate: () => {
			cached = null;
		},
		shown: () => shown,
		visible: () => shown && lastVisible && options.terminal.columns - boardWidth() >= MIN_MAIN_COLUMNS,
		toggle(): boolean {
			if (!shown && options.terminal.columns - boardWidth() < MIN_MAIN_COLUMNS) return false;
			setShown(!shown);
			return true;
		},
		onShownChange: (listener) => listeners.push(listener),
		dispose: () => setShown(false),
		isFocused: () => focused && shown,
		canFocus: () => shown || options.terminal.columns - boardWidth() >= MIN_MAIN_COLUMNS,
		focus(): boolean {
			if (!shown) {
				if (options.terminal.columns - boardWidth() < MIN_MAIN_COLUMNS) return false;
				setShown(true);
			}
			setFocused(true);
			return true;
		},
		blur: () => setFocused(false),
		handleFocusKey(data: string): boolean {
			if (!focused || !shown) return false;
			if (matchesKey(data, "escape")) setFocused(false);
			else if (matchesKey(data, "up")) selected = Math.max(0, selected - 1);
			else if (matchesKey(data, "down")) selected = Math.min(Math.max(0, stopRows.length - 1), selected + 1);
			else if (matchesKey(data, "enter")) {
				if (selected === 0) options.inspect?.();
			} else return false;
			options.onFocusChange?.();
			options.requestRender();
			return true;
		},
		focusHint: (): RailFocusHint => ({
			owner: "Context board",
			enter: selected === 0 && options.inspect !== undefined ? "inspect context" : null,
			escBack: false,
		}),
	};
}
