// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import type { OutputStyle } from "../../core/defaults.js";
import type { JobRecord } from "../../core/job-types.js";
import { presentationTier, tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import { asciiOnly } from "../../core/terminal-preferences.js";
import { runInOwnTurn } from "../../core/timers.js";
import type { LiveBudgetView } from "../../domains/context/budget/live-view.js";
import type { ContextState } from "../../domains/context/index.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { AutonomyStatus } from "../../domains/safety/autonomy-window.js";
import type { LocalCapacity } from "../../domains/scheduling/local-capacity.js";
import type { ContextUsageSnapshot } from "../../domains/session/context-accounting.js";
import type { ContextLedger } from "../../domains/session/context-ledger.js";
import type { TaskBoardSnapshot } from "../../domains/session/task-board.js";
import type { WorkspaceSnapshot } from "../../domains/session/workspace/index.js";
import type { TelemetryView } from "../../domains/telemetry/contract.js";
import type { TokenThroughputSnapshot } from "../../domains/telemetry/index.js";
import {
	type Component,
	MouseRegion,
	matchesKey,
	Text,
	type TuiMouseEvent,
	truncateToWidth,
	visibleWidth,
} from "../../engine/tui.js";
import type { BackgroundShell } from "../../tools/background-work.js";
import type { BackgroundCall } from "../background-calls.js";
import type { ContextActivitySnapshot } from "../context-activity.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES, type FooterPanel } from "../footer-panel.js";
import type { HarnessFactsSnapshot, HarnessFactsSource, HarnessRouteReadinessData } from "../harness-facts.js";
import { createHarnessFactsSource } from "../harness-facts.js";
import { actionKeyLabel } from "../keybinding-manager.js";
import type { RailFocusHint, RailFocusOwner } from "../keyboard-owner.js";
import { continuousMotionAllowed } from "../motion.js";
import type { QuotaProviders } from "../quota-view.js";
import type { AgentStatus, TurnSummary } from "../status/index.js";
import { animationStep, GLYPH, onRaisedTheme, paintRaisedSurfaceRow, pancodeTheme } from "../theme/index.js";
import type { StoneAsk } from "../theme/stone.js";
import { skinEpoch } from "../theme/tokens.js";
import { projectFooterRenderState } from "./chrome-projection.js";
import type { ThinkingRailFacts } from "./context-rail.js";
import { renderDecisionHistoryRows } from "./decision-history.js";
import { renderDeckDrawer } from "./deck-drawer.js";
import { type ExtensionFact, extensionFactsKey } from "./extension-facts.js";
import type { FleetBand } from "./fleet-band.js";
import type { Notification } from "./notifications.js";
import type { FooterTelemetry } from "./spend.js";
import {
	type FooterChoice,
	footerChoices,
	footerFacts,
	footerMoves,
	openFooterFacts,
	openFooterRoom,
	renderFooterRows,
	renderOpenFooterRows,
} from "./status-line.js";
import type { AgentWorkFacts, ContextEngineFacts, SessionFacts, ToolTallySnapshot, WorkspaceFacts } from "./widgets.js";
import { fitDashboardLine } from "./widgets.js";

/** Whether Alt+U has opened the dashboard; never a presentation tier. */
type FooterDashboardMode = "closed" | "open";

export type FooterClickAction =
	| { readonly kind: "dismiss-alert" }
	| { readonly kind: "autonomy" }
	| { readonly kind: "workers" }
	| { readonly kind: "context" }
	| { readonly kind: "thinking" }
	| { readonly kind: "model" }
	| { readonly kind: "toggle-deck" }
	| { readonly kind: "actions-menu" }
	| { readonly kind: "panel"; readonly panel: "chat" | "agents" | "tasks" | "board" | "views" }
	| { readonly kind: "hub" }
	| { readonly kind: "style" }
	| { readonly kind: "panes" }
	| { readonly kind: "shell" }
	| { readonly kind: "help" }
	| { readonly kind: "deck-tab"; readonly tab: "details" | "fleet" | "context" | "decisions" }
	| { readonly kind: "deck-promote" }
	| { readonly kind: "deck-close" }
	| { readonly kind: "open" | "stop"; readonly choice: FooterChoice };
interface FooterHitSpan {
	readonly row: number;
	readonly start: number;
	readonly end: number;
	readonly action: FooterClickAction;
}

export type ExpandedFooterBoard = "details" | "fleet" | "context" | "decisions";

const EXPANDED_FOOTER_BOARDS: readonly ExpandedFooterBoard[] = ["details", "fleet", "context", "decisions"];

export interface FooterDashboardDeps {
	/** Shared harness facts source; when supplied, all harness facts read from it. */
	facts?: HarnessFactsSource;
	getQuotaSnapshots?: () => QuotaProviders;
	getConnections?: () => { mcp: string[]; plugins: string[] };
	/** Live extension status facts for row 2 and the Alt+U deck. */
	getExtensionFacts?: () => ReadonlyArray<ExtensionFact>;
	/** The active extension workspace's footer line, with how to leave it. */
	getWorkspaceLine?: (width: number) => string | null;
	getLifecycleHint?: () => string | null;
	providers: ProvidersContract;
	getSettings?: () => Readonly<PancodeSettings>;
	getAgentStatus?: () => AgentStatus;
	getTerminalColumns?: () => number;
	getTerminalRows?: () => number;
	onHeightChange?: (rows: number) => void;
	/** The telemetry read model's live view; absent when there is no read model, which renders "not available". */
	getTelemetry?: () => TelemetryView | null;
	getTokenThroughput?: () => TokenThroughputSnapshot | null;
	getContextUsage?: () => ContextUsageSnapshot &
		Partial<Pick<LiveBudgetView, "revision" | "historical" | "inputSource">>;
	getContextLedger?: () => ContextLedger;
	getDispatchRows?: () => ReadonlyArray<DispatchBoardRow>;
	getTaskBoard?: () => TaskBoardSnapshot | null;
	/** Local host worker limit and its binding input; sampled only while workers are listed. */
	getLocalCapacity?: () => LocalCapacity | null;
	getContextActivity?: () => ContextActivitySnapshot | null;
	getToolCounts?: () => ToolTallySnapshot;
	getWorkspaceSnapshot?: () => WorkspaceSnapshot | null;
	getSessionInfo?: () => { id: string | null; name: string | null; turns: number | null };
	getHistorySessionId?: () => string | null;
	getLastTurnSummary?: () => TurnSummary | null;
	getExtensionStats?: () => { active: number; installed: number; hooks?: number };
	getContextState?: () => ContextState;
	getNotifications?: () => ReadonlyArray<Notification>;
	getEndedNotifications?: () => ReadonlyArray<Notification>;
	/** Side-agent model calls in flight; the rail names them, and the footer stops repeating them. */
	getBackgroundCalls?: () => ReadonlyArray<BackgroundCall>;
	/** Unretired background shell commands for the Alt+U deck's SHELL row (#58). */
	getBackgroundShells?: () => ReadonlyArray<BackgroundShell>;
	/** Stop the running background command the operator picked in that row. */
	stopBackgroundShell?: (id: string) => void;
	/** Alt+U found the screen too small for the opened footer. */
	onNoRoom?: () => void;
	/** Text in the input box, which then has every key. */
	hasDraft?: () => boolean;
	/** A card or a menu needs the rows the opened footer would take. */
	isSurfaceOpen?: () => boolean;
	/** The decision a docked card waits for; it opens the footer's point. */
	getAsk?: () => StoneAsk | null;
	/** Whether the operator scrolled the transcript away from its newest text. */
	isScrolledAway?: () => boolean;
	/** Whether the Ctrl+G leader is armed and waiting for its next key. */
	getLeaderArmed?: () => boolean;
	/** Whether a Ctrl+C armed the double tap and its window is still open. */
	getShutdownArmed?: () => boolean | string;
	/** Active local voice state (phase, setup detail, stop control); null while idle. */
	getVoiceState?: () => import("./widgets.js").VoiceChromeState | null;
	/** Skills whose tool surface is armed across turns; the compact line names them. */
	getActiveEggs?: () => readonly string[];
	getActiveSkillSurface?: () => ReadonlyArray<string>;
	/** The autonomous window at yolo; null below it. */
	getAutonomyStatus?: () => AutonomyStatus | null;
	/** Transient Fleet & Loop band mounted between the Alert row and the Deck / Status bar. */
	fleetBand?: FleetBand;
	/** True while `/fleet` owns the dock, which hides the deck. */
	isFleetBoardOpen?: () => boolean;
	/** Handler for clickable footer status-line and Expanded Footer actions (#56). */
	onFooterAction?: (action: FooterClickAction) => void;
	/** Notified when Expanded Footer rail focus changes so the host can repaint Row 2 focus hints. */
	onFocusChanged?: () => void;
	dismissKeyLabel?: string;
	now?: () => number;
	/** Monotonic millisecond clock paired with `fleetBand.nextExpiryAt()`; defaults to `performance.now()` (#70). */
	monotonicNow?: () => number;
	resolveCurrentBranch?: (cwd: string) => Promise<string | null>;
}

export interface FooterDashboardRenderState {
	/** Session-wide presentation tier; absent uses the default tier. */
	outputStyle?: OutputStyle;
	/** Live extension status facts: idle Row 2 right slot (ahead of the onboarding whisper) and the deck's Extensions island. */
	extensionFacts?: ReadonlyArray<ExtensionFact>;
	/** Active extension workspace leave chord, slotted into the bottom bar without adding an extra row. */
	workspaceLine?: string | null;
	/** A waiting update and how to take it. */
	updateHint?: string | null;
	quota?: QuotaProviders;
	quotaRoute?: Pick<DispatchBoardRow, "runtimeId" | "wireModelId" | "host">;
	/** What a long silence owes the operator, widest form first; the row shows the first that fits. */
	silenceNotes?: readonly string[] | null;
	/** The decision a docked card waits for. */
	ask?: StoneAsk | null;
	/** The operator scrolled the transcript away from its newest text. */
	scrolledAway?: boolean;
	background?: ReadonlyArray<BackgroundCall>;
	connections?: { mcp: string[]; plugins: string[] };
	costCeilingUsd?: number;

	workspace: WorkspaceFacts;
	session: SessionFacts;
	context: ContextEngineFacts;
	agent: AgentWorkFacts;
	notices: ReadonlyArray<Notification>;
	/** Warnings and errors that already left the footer, which the Activity page still lists. */
	endedNotices?: ReadonlyArray<Notification>;
	dismissKeyLabel?: string;
	status: AgentStatus;
	toolCounts: ToolTallySnapshot;
	dispatchRows: ReadonlyArray<DispatchBoardRow>;
	throughput: TokenThroughputSnapshot | null;
	telemetry: FooterTelemetry;
	tick: number;
	now: number;
	/** Revision from `HarnessFactsSnapshot` for width x tier x revision memoization. */
	factsRevision?: number;
	thinking?: ThinkingRailFacts;
	/** Session-scoped scheduled loops for Row 2 / compact busy Row 1. */
	loops?: ReadonlyArray<JobRecord>;
	/** Background shell commands for the Alt+U deck's SHELL row (#58). */
	backgroundShells?: ReadonlyArray<BackgroundShell>;
	/** The background command a second `x` stops. */
	stopPick?: string;
	/** Route readiness data for idle blocker/fault display on Row 1. */
	readiness?: HarnessRouteReadinessData | null;
	/** This session's settled worker runs for classifying unresolved vs. recovered failures. */
	settledWorkerRows?: ReadonlyArray<DispatchBoardRow>;
	/** Timestamp of the most recent parent turn that settled cleanly (`end_turn`). */
	lastCleanTurnSettledAt?: number | null;
	/** Live semantic session title produced asynchronously by the `memory` role route. */
	semanticTitle?: { readonly title: string; readonly state?: string } | null;
}

export interface FooterDashboardPanel extends Omit<FooterPanel, "view"> {
	view: Component;
	readonly activity: Component;
	readonly focusOwner: RailFocusOwner;
	mode(): FooterDashboardMode;
	activeBoard(): ExpandedFooterBoard;
	openBoard(board: ExpandedFooterBoard, options?: { readonly focus?: boolean }): boolean;
	isExpanded(): boolean;
	setExpanded(expanded: boolean): void;
	toggleExpanded(): FooterDashboardMode;
	/** Up, Down, Enter and `x` in the opened footer; false leaves the key to the input box. */
	handleKey(data: string): boolean;
	/** Late-bind the footer click action handler after input/overlay wiring completes (#56). */
	setActionHandler(handler: (action: FooterClickAction) => void): void;
	/** Late-bind the focus-change callback so Row 2 focus hints repaint immediately (#56). */
	setFocusChangedHandler(handler: () => void): void;
	/** Last composed footer stack height in terminal rows (for screen-space pointer gating). */
	renderedHeight(): number;
	dispose(): void;
}

function factsSourceFromDeps(deps: FooterDashboardDeps): HarnessFactsSource {
	if (deps.facts) return deps.facts;
	return createHarnessFactsSource({
		providers: deps.providers,
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		...(deps.getTerminalRows ? { getTerminalRows: deps.getTerminalRows } : {}),
		...(deps.getAgentStatus ? { getAgentStatus: deps.getAgentStatus } : {}),
		...(deps.getContextUsage ? { getContextUsage: deps.getContextUsage } : {}),
		...(deps.getContextLedger ? { getContextLedger: deps.getContextLedger } : {}),
		...(deps.getContextState ? { getContextState: deps.getContextState } : {}),
		...(deps.getContextActivity ? { getContextActivity: deps.getContextActivity } : {}),
		...(deps.getDispatchRows ? { getDispatchRows: deps.getDispatchRows } : {}),
		...(deps.getTaskBoard ? { getTaskBoard: deps.getTaskBoard } : {}),
		...(deps.getLocalCapacity ? { getLocalCapacity: deps.getLocalCapacity } : {}),
		...(deps.getTelemetry ? { getTelemetry: deps.getTelemetry } : {}),
		...(deps.getTokenThroughput ? { getTokenThroughput: deps.getTokenThroughput } : {}),
		...(deps.getQuotaSnapshots ? { getQuotaSnapshots: deps.getQuotaSnapshots } : {}),
		...(deps.getToolCounts ? { getToolCounts: deps.getToolCounts } : {}),
		...(deps.getWorkspaceSnapshot ? { getWorkspaceSnapshot: deps.getWorkspaceSnapshot } : {}),
		...(deps.getSessionInfo ? { getSessionInfo: deps.getSessionInfo } : {}),
		...(deps.getLastTurnSummary ? { getLastTurnSummary: deps.getLastTurnSummary } : {}),
		...(deps.getExtensionStats ? { getExtensionStats: deps.getExtensionStats } : {}),
		...(deps.getLifecycleHint ? { getLifecycleHint: deps.getLifecycleHint } : {}),
		...(deps.getConnections ? { getConnections: deps.getConnections } : {}),
		...(deps.getNotifications ? { getNotifications: deps.getNotifications } : {}),
		...(deps.getEndedNotifications ? { getEndedNotifications: deps.getEndedNotifications } : {}),
		...(deps.getBackgroundCalls ? { getBackgroundCalls: deps.getBackgroundCalls } : {}),
		...(deps.getLeaderArmed ? { getLeaderArmed: deps.getLeaderArmed } : {}),
		...(deps.getShutdownArmed ? { getShutdownArmed: deps.getShutdownArmed } : {}),
		...(deps.getVoiceState ? { getVoiceState: deps.getVoiceState } : {}),
		...(deps.getActiveEggs ? { getActiveEggs: deps.getActiveEggs } : {}),
		...(deps.getActiveSkillSurface ? { getActiveSkillSurface: deps.getActiveSkillSurface } : {}),
		...(deps.getAutonomyStatus ? { getAutonomyStatus: deps.getAutonomyStatus } : {}),
		getDismissKeyLabel: () => deps.dismissKeyLabel,
	});
}

/** The footer's rows, drawn again only when what they show has changed: an unchanged frame is the same array. */
class FooterView extends Text {
	private lines: string[] = [];
	private revision = -1;
	private shown: string | null = null;
	private dirty = true;

	constructor(
		private readonly compose: (width: number, refreshFacts: boolean) => string[],
		private readonly getRevision: () => number,
		/** Everything besides the facts that the rows depend on. */
		private readonly getKey: (width: number) => string,
	) {
		super("", 0, 0);
	}

	markDirty(): void {
		this.dirty = true;
	}

	override render(width: number): string[] {
		const factsChanged = this.dirty || this.getRevision() !== this.revision;
		if (factsChanged || this.getKey(width) !== this.shown) {
			this.dirty = false;
			// Clock ticks reuse the last facts instead of reading the context, history and providers again.
			const next = this.compose(width, factsChanged);
			// Read after composing, which can move both.
			this.revision = this.getRevision();
			this.shown = this.getKey(width);
			if (next.length !== this.lines.length || next.some((line, index) => line !== this.lines[index])) this.lines = next;
		}
		return this.lines;
	}

	override invalidate(): void {
		this.shown = null;
		super.invalidate();
	}
}

const DECK_MIN_COLS = 44;
const DECK_MIN_ROWS = 20;
const DECK_H2_ROWS = 30;

function formatCompactTokens(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "0";
	if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
	if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
	return String(Math.round(tokens));
}

function boardPromoteLabel(board: ExpandedFooterBoard): string {
	switch (board) {
		case "details":
			return "open /usage";
		case "fleet":
			return "open Agents";
		case "context":
			return "open /context";
		case "decisions":
			return "open /decisions";
	}
}

function renderContextBoardRows(state: FooterDashboardRenderState, width: number, maxRows: number): string[] {
	const theme = onRaisedTheme(pancodeTheme());
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const ledger = state.context.ledger;
	const used = ledger?.usedTokens ?? state.context.used;
	const windowTokens = ledger?.contextWindow ?? state.context.contextWindow;
	const pct =
		ledger?.percent ??
		(used !== null && windowTokens !== null && windowTokens > 0 ? Math.round((used / windowTokens) * 100) : null);
	const ready = state.telemetry.kind === "ready" ? state.telemetry : null;
	const cacheShare = ready?.promptCache?.share ?? null;
	const threshold = ledger?.compactionThreshold ?? state.context.compactionThreshold ?? null;
	const autoCompact = ledger?.compactionAuto ?? state.context.compactionAuto ?? true;

	const summaryParts: string[] = [];
	if (used !== null && windowTokens !== null && windowTokens > 0) {
		summaryParts.push(
			`${theme.fg("fieldName", "used")} ${theme.fg("metricValue", `${formatCompactTokens(used)}/${formatCompactTokens(windowTokens)}`)}${pct !== null ? theme.fg("annotation", ` (${Math.round(pct)}%)`) : ""}`,
		);
	} else if (used !== null && used > 0) {
		summaryParts.push(
			`${theme.fg("fieldName", "used")} ${theme.fg("metricValue", formatCompactTokens(used))}${theme.fg("annotation", " (context window unknown)")}`,
		);
	} else {
		summaryParts.push(theme.fg("annotation", "Context usage pending"));
	}
	if (cacheShare !== null) {
		summaryParts.push(`${theme.fg("fieldName", "cache")} ${theme.fg("metricValue", cacheShare)}`);
	}
	if (threshold !== null && threshold > 0) {
		const triggerPct = Math.round(threshold <= 1 ? threshold * 100 : threshold);
		summaryParts.push(
			`${theme.fg("fieldName", "compact")} ${theme.fg("annotation", autoCompact ? `auto ${triggerPct}%` : `manual (${triggerPct}%)`)}`,
		);
	} else {
		summaryParts.push(`${theme.fg("fieldName", "compact")} ${theme.fg("annotation", autoCompact ? "auto" : "manual")}`);
	}
	const rows: string[] = [fitDashboardLine(summaryParts.join(sep), width)];
	const groups = ledger?.groups ?? [];
	const roomForCategories = Math.max(0, maxRows - 1);
	if (groups.length > 0 && roomForCategories > 0) {
		const sorted = [...groups].filter((g) => g.tokens > 0).sort((a, b) => b.tokens - a.tokens);
		// Pack categories cleanly into the available body rows (2 per row when wide, 1 per row when narrow).
		const perRow = width >= 68 ? 2 : 1;
		for (let r = 0; r < roomForCategories && r * perRow < sorted.length; r += 1) {
			const chunk = sorted.slice(r * perRow, (r + 1) * perRow);
			const line = chunk
				.map((g) => {
					const pctText = g.percent !== null ? theme.fg("annotation", ` ${Math.round(g.percent)}%`) : "";
					return `${theme.fg("fieldName", g.label)} ${theme.fg("counter", formatCompactTokens(g.tokens))}${pctText}`;
				})
				.join(sep);
			rows.push(fitDashboardLine(line, width));
		}
	}
	return rows.slice(0, Math.max(1, maxRows));
}

function renderBoardSwitcherBar(
	activeBoard: ExpandedFooterBoard,
	focused: boolean,
	counts: { readonly workers: number; readonly contextPct: number | null; readonly decisions: number },
	width: number,
	rowIndex: number,
): { readonly line: string; readonly hits: FooterHitSpan[] } {
	const baseTheme = pancodeTheme();
	const theme = onRaisedTheme(baseTheme);
	const leftPad = width >= 4 ? 1 : 0;
	const innerW = Math.max(16, width - (width >= 4 ? 2 : 0));
	const railPrefix = `${theme.fg("separator", GLYPH.rail)} `;
	const railW = visibleWidth(railPrefix);
	const bodyW = Math.max(1, innerW - railW);
	const promoteGlyph = asciiOnly() ? "[^]" : "[↗]";
	const closeGlyph = asciiOnly() ? "[x]" : "[×]";

	const buildRight = (ctrlGap: number, key: string | null) => {
		const controls: ReadonlyArray<{ readonly text: string; readonly action: FooterClickAction }> = [
			{ text: theme.fg("keyboardHint", promoteGlyph), action: { kind: "deck-promote" } },
			{
				text: theme.fg("keyboardHint", key ? `${closeGlyph} ${key}` : closeGlyph),
				action: { kind: "deck-close" },
			},
		];
		const text = controls.map((c) => c.text).join(" ".repeat(ctrlGap));
		return { controls, text, width: visibleWidth(text), ctrlGap };
	};

	const measureTabs = (
		defs: ReadonlyArray<{ readonly id: ExpandedFooterBoard; readonly label: string }>,
		tabSep: string,
	) => {
		const painted = defs.map((tab) => {
			const isActive = tab.id === activeBoard;
			const text = isActive
				? theme.style(focused ? "accent" : "sectionHeading", `[${tab.label}]`, { bold: true })
				: theme.fg("annotation", tab.label);
			return { id: tab.id, text, width: visibleWidth(text) };
		});
		const tabSepW = visibleWidth(tabSep);
		const totalWidth = painted.reduce((sum, item, idx) => sum + item.width + (idx > 0 ? tabSepW : 0), 0);
		return { painted, totalWidth, tabSep, tabSepW };
	};

	const fullWithCounts: ReadonlyArray<{ readonly id: ExpandedFooterBoard; readonly label: string }> = [
		{ id: "details", label: "Details" },
		{ id: "fleet", label: counts.workers > 0 ? `Fleet (${counts.workers})` : "Fleet" },
		{ id: "context", label: counts.contextPct !== null ? `Context ${counts.contextPct}%` : "Context" },
		{ id: "decisions", label: counts.decisions > 0 ? `Decisions (${counts.decisions})` : "Decisions" },
	];
	const fullNoCounts: ReadonlyArray<{ readonly id: ExpandedFooterBoard; readonly label: string }> = [
		{ id: "details", label: "Details" },
		{ id: "fleet", label: "Fleet" },
		{ id: "context", label: "Context" },
		{ id: "decisions", label: "Decisions" },
	];
	const compactWithCounts: ReadonlyArray<{ readonly id: ExpandedFooterBoard; readonly label: string }> = [
		{ id: "details", label: "Det" },
		{ id: "fleet", label: counts.workers > 0 ? `Flt(${counts.workers})` : "Flt" },
		{ id: "context", label: counts.contextPct !== null ? `Ctx ${counts.contextPct}%` : "Ctx" },
		{ id: "decisions", label: counts.decisions > 0 ? `Dec(${counts.decisions})` : "Dec" },
	];
	const compactNoCounts: ReadonlyArray<{ readonly id: ExpandedFooterBoard; readonly label: string }> = [
		{ id: "details", label: "Det" },
		{ id: "fleet", label: "Flt" },
		{ id: "context", label: "Ctx" },
		{ id: "decisions", label: "Dec" },
	];

	const deckKey = width >= 72 ? actionKeyLabel("pancode.status.toggle") : null;
	const rightWideKey = deckKey ? buildRight(2, deckKey) : null;
	const rightWide = buildRight(2, null);
	const rightCompact = buildRight(1, null);

	const fallback = { tabs: measureTabs(compactNoCounts, " "), right: rightCompact };
	const candidates = [
		...(rightWideKey ? [{ tabs: measureTabs(fullWithCounts, "  "), right: rightWideKey }] : []),
		{ tabs: measureTabs(fullWithCounts, "  "), right: rightWide },
		{ tabs: measureTabs(fullWithCounts, " "), right: rightCompact },
		{ tabs: measureTabs(fullNoCounts, " "), right: rightCompact },
		{ tabs: measureTabs(compactWithCounts, " "), right: rightCompact },
		fallback,
	];
	const chosen = candidates.find((c) => c.tabs.totalWidth <= Math.max(1, bodyW - c.right.width - 1)) ?? fallback;

	const hits: FooterHitSpan[] = [];
	let leftText = "";
	let col = leftPad + railW;
	for (const tab of chosen.tabs.painted) {
		if (leftText.length > 0) {
			leftText += chosen.tabs.tabSep;
			col += chosen.tabs.tabSepW;
		}
		hits.push({
			row: rowIndex,
			start: col,
			end: Math.min(leftPad + innerW, col + tab.width),
			action: { kind: "deck-tab", tab: tab.id },
		});
		leftText += tab.text;
		col += tab.width;
	}

	const leftW = chosen.tabs.totalWidth;
	const rightW = chosen.right.width;
	const gap = Math.max(1, bodyW - leftW - rightW);
	const rightStart = leftPad + railW + leftW + gap;
	let ctrlCol = rightStart;
	for (const ctrl of chosen.right.controls) {
		const w = visibleWidth(ctrl.text);
		if (ctrlCol < leftPad + innerW) {
			hits.push({
				row: rowIndex,
				start: ctrlCol,
				end: Math.min(leftPad + innerW, ctrlCol + w),
				action: ctrl.action,
			});
		}
		ctrlCol += w + chosen.right.ctrlGap;
	}

	const content =
		leftW + 1 + rightW <= bodyW
			? `${railPrefix}${leftText}${" ".repeat(gap)}${chosen.right.text}`
			: `${railPrefix}${truncateToWidth(`${leftText} ${chosen.right.text}`, bodyW, GLYPH.ellipsis, false)}`;
	return { line: paintRaisedSurfaceRow(baseTheme, content, width), hits };
}

function renderDeckTooSmallHint(width: number, rows: number): string {
	const baseTheme = pancodeTheme();
	const theme = onRaisedTheme(baseTheme);
	const inner = width >= 4 ? width - 2 : Math.max(1, width);
	const deckKey = actionKeyLabel("pancode.status.toggle");
	const need =
		width < DECK_MIN_COLS && rows < DECK_MIN_ROWS
			? `${DECK_MIN_COLS}x${DECK_MIN_ROWS}+`
			: width < DECK_MIN_COLS
				? `${DECK_MIN_COLS}+ cols`
				: `${DECK_MIN_ROWS}+ rows`;
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const key = deckKey === null ? "" : `${sep}${theme.fg("keyboardHint", deckKey)}`;
	const full = `${theme.fg("annotation", `Too small for details (${need})`)}${key}`;
	const short = `${theme.fg("annotation", `Need ${need}`)}${key}`;
	const content =
		visibleWidth(full) <= inner
			? full
			: visibleWidth(short) <= inner
				? short
				: fitDashboardLine(theme.fg("annotation", `Need ${need}`), inner);
	return paintRaisedSurfaceRow(baseTheme, content, width);
}

function renderExpandedFooterPanel(params: {
	readonly current: FooterDashboardRenderState;
	readonly dispatch: ReadonlyArray<DispatchBoardRow>;
	readonly activeBoard: ExpandedFooterBoard;
	readonly deckFocused: boolean;
	readonly width: number;
	readonly rows: number;
	readonly panelRowStart: number;
	readonly historySessionId: string | null;
	readonly fleetBand?: FleetBand;
}): { readonly lines: string[]; readonly hits: FooterHitSpan[]; readonly nextExpiryAt: number | null } {
	const { current, dispatch, activeBoard, deckFocused, width, rows, panelRowStart, historySessionId, fleetBand } =
		params;
	const baseTheme = pancodeTheme();
	const theme = onRaisedTheme(baseTheme);
	const policy = tierPolicy(current.outputStyle ?? presentationTier());
	const bodyBudget = rows < DECK_H2_ROWS ? Math.min(policy.dashboardRows, 3) : policy.dashboardRows;
	const innerW = Math.max(16, width - 4);
	const liveWorkerCount = dispatch.filter(
		(row) => row.plan === undefined && ACTIVE_DISPATCH_STATUSES.has(row.status),
	).length;
	const ctxPct =
		current.context.ledger?.percent ??
		(current.context.used !== null && current.context.contextWindow !== null && current.context.contextWindow > 0
			? Math.round((current.context.used / current.context.contextWindow) * 100)
			: null);
	const decisionData = renderDecisionHistoryRows(historySessionId, innerW, bodyBudget);
	const deckRows = activeBoard === "details" ? renderDeckDrawer(current, width, rows) : null;
	const switcherRow = deckRows !== null && deckRows.length < 2 ? panelRowStart : panelRowStart + 1;
	const switcher = renderBoardSwitcherBar(
		activeBoard,
		deckFocused,
		{
			workers: liveWorkerCount,
			contextPct: ctxPct !== null ? Math.round(ctxPct) : null,
			decisions: decisionData.total,
		},
		width,
		switcherRow,
	);
	if (deckRows !== null) {
		const lines =
			deckRows.length >= 2 ? [deckRows[0] ?? "", switcher.line, ...deckRows.slice(1)] : [switcher.line, ...deckRows];
		return { lines, hits: switcher.hits, nextExpiryAt: null };
	}
	const rule = baseTheme.fg("separator", GLYPH.rule.repeat(Math.max(1, width)));
	let nextExpiryAt: number | null = null;
	let boardBody: string[];
	if (activeBoard === "fleet") {
		const board = fleetBand?.renderBoardRows?.(innerW, bodyBudget);
		if (board !== undefined) {
			boardBody = board.rows;
			nextExpiryAt = board.nextExpiryAt;
		} else {
			boardBody = [
				theme.fg(
					"annotation",
					liveWorkerCount > 0 ? `${liveWorkerCount} active worker${liveWorkerCount === 1 ? "" : "s"}` : "No active workers.",
				),
			];
		}
	} else if (activeBoard === "context") {
		boardBody = renderContextBoardRows(current, innerW, bodyBudget);
	} else {
		boardBody = decisionData.rows;
	}
	const paintedBody = boardBody.map((row) =>
		paintRaisedSurfaceRow(baseTheme, `${theme.fg("separator", GLYPH.rail)} ${fitDashboardLine(row, innerW)}`, width),
	);
	return { lines: [rule, switcher.line, ...paintedBody, rule], hits: switcher.hits, nextExpiryAt };
}

function createExpandedFooterFocusOwner(controls: {
	readonly isFocused: () => boolean;
	readonly isExpanded: () => boolean;
	readonly canFocus: () => boolean;
	readonly focus: () => boolean;
	readonly blur: () => void;
	readonly activeBoard: () => ExpandedFooterBoard;
	readonly selectBoard: (board: ExpandedFooterBoard) => void;
	readonly notifyFocusChanged: () => void;
	readonly promote: () => void;
	readonly watchPress: () => () => void;
	/** The running background commands the shown board lists. */
	readonly runningShells: () => ReadonlyArray<string>;
	readonly stopShell: (id: string) => void;
}): RailFocusOwner & { stopPick(): string | undefined } {
	let picked: string | undefined;
	/** The command picked to stop; losing the focus, or the command's own end, drops the pick. */
	const stopPick = (): string | undefined => {
		if (!controls.isFocused() || !controls.runningShells().includes(picked ?? "")) picked = undefined;
		return picked;
	};
	/** `x` picks a command and `x` again stops it; Left and Right pick another, and any other key lets it run. */
	const handleStopKey = (data: string): boolean => {
		const running = controls.runningShells();
		const at = running.indexOf(stopPick() ?? "");
		if (at < 0 && (data !== "x" || running.length === 0)) return false;
		const step = matchesKey(data, "right") ? 1 : matchesKey(data, "left") ? running.length - 1 : 0;
		if (at < 0) picked = running[0];
		else picked = step === 0 ? undefined : running[(at + step) % running.length];
		if (at >= 0 && data === "x") controls.stopShell(running[at] as string);
		controls.notifyFocusChanged();
		return true;
	};
	return {
		stopPick,
		isFocused: () => controls.isFocused() && controls.canFocus() && controls.isExpanded(),
		canFocus: controls.canFocus,
		focus: controls.focus,
		blur: controls.blur,
		handleFocusKey(data: string): boolean {
			if (!controls.isFocused() || !controls.canFocus() || !controls.isExpanded()) return false;
			if (handleStopKey(data)) return true;
			if (matchesKey(data, "escape") || matchesKey(data, "up")) {
				controls.blur();
				return true;
			}
			const index = EXPANDED_FOOTER_BOARDS.indexOf(controls.activeBoard());
			if (matchesKey(data, "left")) {
				if (index <= 0) {
					controls.blur();
					return true;
				}
				const prev = EXPANDED_FOOTER_BOARDS[index - 1];
				if (prev) controls.selectBoard(prev);
				controls.notifyFocusChanged();
				return true;
			}
			if (matchesKey(data, "right") || matchesKey(data, "tab")) {
				const next = EXPANDED_FOOTER_BOARDS[(index + 1) % EXPANDED_FOOTER_BOARDS.length];
				if (next) controls.selectBoard(next);
				controls.notifyFocusChanged();
				return true;
			}
			if (matchesKey(data, "shift+tab")) {
				const prev = EXPANDED_FOOTER_BOARDS[(index - 1 + EXPANDED_FOOTER_BOARDS.length) % EXPANDED_FOOTER_BOARDS.length];
				if (prev) controls.selectBoard(prev);
				controls.notifyFocusChanged();
				return true;
			}
			if (data === "1" || data === "2" || data === "3" || data === "4") {
				const target = EXPANDED_FOOTER_BOARDS[Number(data) - 1];
				if (target) {
					controls.selectBoard(target);
					controls.notifyFocusChanged();
				}
				return true;
			}
			if (matchesKey(data, "enter")) {
				controls.promote();
				return true;
			}
			return false;
		},
		focusHint(): RailFocusHint {
			return {
				owner: "Footer",
				moves: `${GLYPH.left}${GLYPH.right}/1-4`,
				enter: boardPromoteLabel(controls.activeBoard()),
				escBack: false,
				...(controls.runningShells().length > 0 ? { extra: ["x stop a command"] } : {}),
			};
		},
		watchPress: controls.watchPress,
	};
}

function createFooterMouseHandler(controls: {
	readonly getDeckRowRange: () => readonly [number, number] | null;
	readonly getComposedHits: () => ReadonlyArray<FooterHitSpan>;
	readonly isDeckFocused: () => boolean;
	readonly markPressLandedInDeck: () => void;
	readonly focusDeck: () => boolean;
	readonly blurDeck: () => void;
	readonly selectBoard: (board: ExpandedFooterBoard) => void;
	readonly setExpanded: (expanded: boolean) => void;
	readonly dispatchAction: (action: FooterClickAction) => void;
}) {
	return (event: TuiMouseEvent) => {
		if (event.shift || event.ctrl || event.alt) return undefined;
		if (event.button !== "left") return undefined;
		const range = controls.getDeckRowRange();
		const inDeck = range !== null && event.y >= range[0] && event.y < range[1];
		const hit = controls
			.getComposedHits()
			.find((span) => span.row === event.y && event.x >= span.start && event.x < span.end);
		if (!inDeck && hit === undefined) return undefined;
		if (event.type !== "press") return { handled: true, render: false };
		if (inDeck) {
			controls.markPressLandedInDeck();
			if (!controls.isDeckFocused() && hit?.action.kind !== "deck-close" && hit?.action.kind !== "deck-promote") {
				controls.focusDeck();
			}
		}
		if (hit !== undefined) {
			if (hit.action.kind === "deck-tab") {
				controls.selectBoard(hit.action.tab);
				controls.focusDeck();
				return { handled: true, render: true };
			}
			if (hit.action.kind === "deck-close") {
				controls.setExpanded(false);
				return { handled: true, render: true };
			}
			if (hit.action.kind === "deck-promote") {
				controls.blurDeck();
				controls.dispatchAction(hit.action);
				return { handled: true, render: true };
			}
			controls.dispatchAction(hit.action);
		}
		return { handled: true, render: true };
	};
}

export function buildFooterDashboard(deps: FooterDashboardDeps): FooterDashboardPanel {
	const facts = factsSourceFromDeps(deps);
	const terminalRows = () => deps.getTerminalRows?.() ?? process.stdout.rows ?? 40;
	const fleetBoardOpenProbe = () => deps.isFleetBoardOpen?.() === true;
	const surfaceOpen = (): boolean => deps.isSurfaceOpen?.() === true || fleetBoardOpenProbe();
	let deckOverrideRev = 0;
	// Tracks whether the last composed state had any time-driven element (busy spinner/clock, loop countdown,
	// background call, expiring notice, or transient Fleet failure) so idle keystrokes return `"0"` in O(1)
	// without reading clocks once nothing is pending expiry (#70).
	// Latch Date.now() for the current synchronous render turn so activity.render,
	// measureHeight, and view.render inside one doRender() share one timestamp and
	// compose the footer once instead of multiple times per frame.
	let frameNow: number | null = null;
	const currentNow = (): number => {
		if (deps.now !== undefined) return deps.now();
		if (frameNow === null) {
			frameNow = Date.now();
			queueMicrotask(() => {
				frameNow = null;
			});
		}
		return frameNow;
	};
	let frameMonoNow: number | null = null;
	const currentMonotonicNow = (): number => {
		if (deps.monotonicNow !== undefined) return deps.monotonicNow();
		if (frameMonoNow === null) {
			frameMonoNow = performance.now();
			queueMicrotask(() => {
				frameMonoNow = null;
			});
		}
		return frameMonoNow;
	};
	let lastTimeKind: "none" | "second" | "step" = "none";
	let lastFleetExpiryAt: number | null = null;
	// Check Fleet failure expiry on the monotonic clock so a wall-clock rollback cannot keep a stale footer
	// cache entry alive past the transient deadline (#70).
	const timeBucket = (): string => {
		if (lastTimeKind === "none" && lastFleetExpiryAt === null) return "0";
		const expired = lastFleetExpiryAt !== null && currentMonotonicNow() >= lastFleetExpiryAt ? ":expired" : "";
		if (lastTimeKind === "none") return `0${expired}`;
		const now = currentNow();
		const sec = Math.floor(now / 1000);
		if (lastTimeKind === "second" || !continuousMotionAllowed()) return `${sec}${expired}`;
		return `${sec}:${animationStep(now)}${expired}`;
	};
	const askKey = (ask: StoneAsk | null | undefined): string =>
		ask ? [ask.who, ask.wants, ...ask.keys.map(({ key, long }) => `${key} ${long}`)].join("\x1e") : "";
	const view = new FooterView(
		(width, refreshFacts) => composeFooter(width, refreshFacts),
		() => facts.currentRevision,
		(width) =>
			[
				width,
				terminalRows(),
				skinEpoch(),
				tierRevision(),
				deckOverrideRev,
				chosenNow()?.id ?? "",
				surfaceOpen(),
				timeBucket(),
				askKey(deps.getAsk?.()),
				deps.isScrolledAway?.() === true,
				deps.getWorkspaceLine?.(width) ?? "",
				extensionFactsKey(deps.getExtensionFacts?.()),
			].join("\x1d"),
	);
	let branchSlot: string | null = null;
	// Cached snapshot & readiness so pure clock/spinner ticks and keyContext switches never
	// re-run `facts.snapshot()` (`contextUsage` / `#historyBudget` / `providers.list`).
	let cachedSnapshot: HarnessFactsSnapshot | null = null;
	let cachedSnapshotBranch: string | null = null;
	let cachedSnapshotTierRev = -1;
	let cachedSnapshotDeck = false;
	let cachedReadiness: HarnessRouteReadinessData | null = null;
	// Sub-second animation ticks reuse the projected render state within the same second when no UI input changed.
	let cachedProjected: {
		snapshot: HarnessFactsSnapshot;
		second: number;
		uiKey: string;
		state: FooterDashboardRenderState;
	} | null = null;
	// Output style purity (#56): Expanded Footer is opened/closed strictly by explicit operator action
	// (`Alt+U` / `Ctrl+G u` / click), never auto-opened by `detailed` and never reset on tier switches.
	let explicitDeckOpen = false;
	/** Alt+U opened the footer into the whole stone; a screen too small for it, or a card there, shows the bar. */
	let opened = false;
	const openRoom = (width: number): number | null =>
		opened && !surfaceOpen() ? openFooterRoom(width, terminalRows()) : null;
	let choices: readonly FooterChoice[] = [];
	let chosenId: string | null = null;
	/** The running thing the operator chose; while a draft has the keys nothing is. */
	const chosenNow = (): FooterChoice | undefined =>
		chosenId === null || deps.hasDraft?.() === true ? undefined : choices.find(({ id }) => id === chosenId);
	const handleKey = (data: string): boolean => {
		if (deps.hasDraft?.() === true || !isExpanded()) return false;
		const chosen = chosenNow();
		const at = chosen === undefined ? -1 : choices.indexOf(chosen);
		const step = matchesKey(data, "down") ? 1 : matchesKey(data, "up") ? -1 : 0;
		if (step !== 0) {
			// Up with nothing chosen is still the input box's, which goes back through the prompts.
			if (choices.length === 0 || (step < 0 && at < 0)) return false;
			chosenId = choices[Math.min(at + step, choices.length - 1)]?.id ?? null;
			return true;
		}
		if (chosen === undefined) return false;
		const opens = matchesKey(data, "enter") && (chosen.kind === "worker" || chosen.kind === "tasks");
		if (!opens && (!matchesKey(data, "x") || chosen.kind === "tasks")) return false;
		actionHandler?.({ kind: opens ? "open" : "stop", choice: chosen });
		return true;
	};
	let activeBoard: ExpandedFooterBoard = "details";
	let deckFocused = false;
	let pressLandedInDeck = false;
	let composedHits: FooterHitSpan[] = [];
	let deckRowRange: readonly [number, number] | null = null;
	let lastComposedHeight = 1;
	let actionHandler: ((action: FooterClickAction) => void) | undefined = deps.onFooterAction;
	let focusChangedHandler: (() => void) | undefined = deps.onFocusChanged;
	let disposed = false;

	const notifyFocusChanged = (): void => {
		deckOverrideRev += 1;
		view.markDirty();
		focusChangedHandler?.();
	};
	const desiredDeckOpen = (): boolean => explicitDeckOpen;
	const isViewportTooSmallForDeck = (width: number, rows: number): boolean =>
		rows < DECK_MIN_ROWS || width < DECK_MIN_COLS;
	const explicitDeckRequested = (): boolean => explicitDeckOpen;

	function composeFooter(width: number, refreshFacts = true): string[] {
		const now = currentNow();
		const second = Math.floor(now / 1000);
		const rows = terminalRows();
		const suppressed = surfaceOpen();
		const tooSmall = isViewportTooSmallForDeck(width, rows);
		const deckOpen = desiredDeckOpen() && !suppressed && !tooSmall;
		let snapshot = cachedSnapshot;
		if (
			refreshFacts ||
			snapshot === null ||
			cachedSnapshotBranch !== branchSlot ||
			cachedSnapshotTierRev !== tierRevision() ||
			cachedSnapshotDeck !== deckOpen
		) {
			snapshot = facts.snapshot(branchSlot, deckOpen);
			cachedSnapshotDeck = deckOpen;
			cachedSnapshot = snapshot;
			cachedSnapshotBranch = branchSlot;
			cachedSnapshotTierRev = tierRevision();
			cachedReadiness = facts.routeReadiness();
			cachedProjected = null;
		}
		const status = snapshot.activity.status;
		const notices = snapshot.notices.live;
		const dispatch = snapshot.work.liveRows;
		if (!deckOpen && deckFocused) deckFocused = false;
		const smallViewportHint = explicitDeckRequested() && !suppressed && tooSmall;
		const mainBusy = status.phase !== "idle" && status.phase !== "ended";
		const backgroundShells = deps.getBackgroundShells?.() ?? [];
		const stopPick = focusOwner.stopPick();
		const hasTimed =
			mainBusy ||
			snapshot.work.loops.length > 0 ||
			snapshot.activity.backgroundCalls.length > 0 ||
			backgroundShells.some((shell) => shell.state === "running") ||
			notices.some((notice) => notice.expiresAt !== null) ||
			dispatch.some((row) => ACTIVE_DISPATCH_STATUSES.has(row.status));
		const workspace = deps.getWorkspaceLine?.(width) ?? null;
		const extensionFacts = deps.getExtensionFacts?.() ?? [];
		const ask = deps.getAsk?.() ?? null;
		const scrolledAway = deps.isScrolledAway?.() === true;
		const uiKey =
			backgroundShells.length === 0
				? `${askKey(ask)}|${scrolledAway}|${workspace ?? ""}|${extensionFactsKey(extensionFacts)}`
				: null;
		let current: FooterDashboardRenderState;
		if (
			uiKey !== null &&
			cachedProjected !== null &&
			cachedProjected.snapshot === snapshot &&
			cachedProjected.second === second &&
			cachedProjected.uiKey === uiKey
		) {
			current = { ...cachedProjected.state, now, tick: animationStep(now) };
		} else {
			current = {
				...projectFooterRenderState(snapshot, {
					now,
					readiness: cachedReadiness,
					...(extensionFacts.length > 0 ? { extensionFacts } : {}),
					...(workspace ? { workspaceLine: workspace } : {}),
				}),
				ask,
				scrolledAway,
				...(backgroundShells.length > 0 ? { backgroundShells } : {}),
				...(stopPick !== undefined ? { stopPick } : {}),
			};
			cachedProjected = uiKey !== null ? { snapshot, second, uiKey, state: current } : null;
		}
		const said = footerFacts(current);
		const room = openRoom(width);
		choices = room === null ? [] : footerChoices(current);
		lastTimeKind = room === null && footerMoves(said) ? "step" : hasTimed ? "second" : "none";
		const bodyRows =
			room === null
				? renderFooterRows(said, now, width)
				: renderOpenFooterRows(openFooterFacts(current, chosenNow()), width, room);
		let nextExpiry: number | null = null;
		const nextHits: FooterHitSpan[] = [];
		const panelRowStart = 0;
		let panel: string[];
		if (deckOpen) {
			const rendered = renderExpandedFooterPanel({
				current,
				dispatch,
				activeBoard,
				deckFocused,
				width,
				rows,
				panelRowStart,
				historySessionId: deps.getHistorySessionId?.() ?? null,
				...(deps.fleetBand ? { fleetBand: deps.fleetBand } : {}),
			});
			panel = rendered.lines;
			nextHits.push(...rendered.hits);
			if (rendered.nextExpiryAt !== null && (nextExpiry === null || rendered.nextExpiryAt < nextExpiry)) {
				nextExpiry = rendered.nextExpiryAt;
			}
			deckRowRange = [panelRowStart, panelRowStart + panel.length];
		} else {
			deckRowRange = null;
			panel = smallViewportHint ? [renderDeckTooSmallHint(width, rows)] : [];
		}
		lastFleetExpiryAt = nextExpiry;

		composedHits = nextHits;
		const lines = [...panel, ...bodyRows];
		lastComposedHeight = Math.max(1, lines.length);
		// Report combined footer stack height (alert + fleet band + deck + status line) so docks above size accurately.
		deps.onHeightChange?.(lastComposedHeight);
		return lines;
	}
	const refresh = (): void => {
		if (disposed) return;
		view.markDirty();
	};
	const columns = (): number => deps.getTerminalColumns?.() ?? process.stdout.columns ?? 80;
	const isExpanded = (): boolean => openRoom(columns()) !== null;
	const isDeckShown = (): boolean => {
		const width = deps.getTerminalColumns?.() ?? process.stdout.columns ?? 80;
		const rows = terminalRows();
		if (surfaceOpen()) return false;
		if (isViewportTooSmallForDeck(width, rows)) return explicitDeckRequested();
		return desiredDeckOpen();
	};
	const setExpanded = (expanded: boolean): void => {
		opened = expanded;
		chosenId = null;
		if (!expanded) explicitDeckOpen = false;
		if (!expanded && deckFocused) {
			deckFocused = false;
			focusChangedHandler?.();
		}
		deckOverrideRev += 1;
		refresh();
	};
	const selectBoard = (board: ExpandedFooterBoard): void => {
		if (activeBoard === board) return;
		activeBoard = board;
		deckOverrideRev += 1;
		refresh();
	};
	const canFocusDeck = (): boolean => {
		if (disposed) return false;
		const width = deps.getTerminalColumns?.() ?? process.stdout.columns ?? 80;
		const rows = terminalRows();
		return !surfaceOpen() && !isViewportTooSmallForDeck(width, rows);
	};
	const blurDeck = (): void => {
		if (!deckFocused) return;
		deckFocused = false;
		notifyFocusChanged();
	};
	const focusDeck = (): boolean => {
		if (!canFocusDeck()) return false;
		if (!explicitDeckOpen) explicitDeckOpen = true;
		if (!deckFocused) {
			deckFocused = true;
			notifyFocusChanged();
		} else {
			deckOverrideRev += 1;
			refresh();
		}
		return true;
	};
	const openBoard = (board: ExpandedFooterBoard, options?: { readonly focus?: boolean }): boolean => {
		activeBoard = board;
		explicitDeckOpen = true;
		if (options?.focus === true && canFocusDeck()) {
			deckFocused = true;
			notifyFocusChanged();
			return true;
		}
		deckOverrideRev += 1;
		refresh();
		return isExpanded();
	};
	const focusOwner = createExpandedFooterFocusOwner({
		isFocused: () => deckFocused,
		isExpanded: isDeckShown,
		canFocus: canFocusDeck,
		focus: focusDeck,
		blur: blurDeck,
		activeBoard: () => activeBoard,
		selectBoard,
		notifyFocusChanged,
		runningShells: () =>
			activeBoard === "details" && deps.stopBackgroundShell !== undefined
				? (deps.getBackgroundShells?.() ?? []).filter((shell) => shell.state === "running").map((shell) => shell.id)
				: [],
		stopShell: (id) => deps.stopBackgroundShell?.(id),
		promote: () => {
			blurDeck();
			actionHandler?.({ kind: "deck-promote" });
		},
		watchPress() {
			pressLandedInDeck = false;
			return () => {
				if (!pressLandedInDeck) blurDeck();
			};
		},
	});
	const handleMouse = createFooterMouseHandler({
		getDeckRowRange: () => deckRowRange,
		getComposedHits: () => composedHits,
		isDeckFocused: () => deckFocused,
		markPressLandedInDeck: () => {
			pressLandedInDeck = true;
		},
		focusDeck,
		blurDeck,
		selectBoard,
		setExpanded,
		dispatchAction: (action) => actionHandler?.(action),
	});
	const mouseView = new MouseRegion(view, handleMouse);
	refresh();
	// Workspace facts own the Git branch probe; only an explicit caller-supplied resolver populates the fallback slot.
	if (deps.resolveCurrentBranch !== undefined) {
		const resolveBranch = deps.resolveCurrentBranch;
		const branchCwd = process.cwd();
		void runInOwnTurn(() => (disposed ? null : resolveBranch(branchCwd))).then((name) => {
			if (disposed || name === null) return;
			branchSlot = name;
			refresh();
		});
	}
	return {
		view: mouseView,
		focusOwner,
		activity: {
			render(width) {
				// Both sides of the composer use the same frame, whichever the layout measures first.
				view.render(width);
				return [];
			},
			invalidate: () => view.invalidate(),
		},
		refresh,
		mode() {
			return isExpanded() ? "open" : "closed";
		},
		activeBoard() {
			return activeBoard;
		},
		openBoard,
		isExpanded,
		setExpanded,
		handleKey,
		toggleExpanded() {
			const fits = openFooterRoom(columns(), terminalRows()) !== null;
			if (!fits) deps.onNoRoom?.();
			setExpanded(fits && !isExpanded());
			return isExpanded() ? "open" : "closed";
		},
		setActionHandler(handler) {
			actionHandler = handler;
		},
		setFocusChangedHandler(handler) {
			focusChangedHandler = handler;
		},
		renderedHeight() {
			return lastComposedHeight;
		},
		dispose() {
			disposed = true;
			deckFocused = false;
			deps.fleetBand?.dispose?.();
		},
	};
}
