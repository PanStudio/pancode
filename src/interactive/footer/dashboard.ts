// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import type { OutputStyle } from "../../core/defaults.js";
import type { JobRecord } from "../../core/job-types.js";
import { tierRevision } from "../../core/presentation-tier.js";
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
import { type Component, matchesKey, Text } from "../../engine/tui.js";
import type { BackgroundShell } from "../../tools/background-work.js";
import type { BackgroundCall } from "../background-calls.js";
import type { ContextActivitySnapshot } from "../context-activity.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import { ACTIVE_DISPATCH_STATUSES, type FooterPanel } from "../footer-panel.js";
import type { HarnessFactsSnapshot, HarnessFactsSource, HarnessRouteReadinessData } from "../harness-facts.js";
import { createHarnessFactsSource } from "../harness-facts.js";
import { continuousMotionAllowed } from "../motion.js";
import type { QuotaProviders } from "../quota-view.js";
import type { AgentStatus, TurnSummary } from "../status/index.js";
import { animationStep } from "../theme/index.js";
import type { StoneAsk } from "../theme/stone.js";
import { skinEpoch } from "../theme/tokens.js";
import { projectFooterRenderState } from "./chrome-projection.js";
import type { ThinkingRailFacts } from "./context-rail.js";
import { type ExtensionFact, extensionFactsKey } from "./extension-facts.js";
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

/** Whether Alt+U has opened the dashboard; never a presentation tier. */
type FooterDashboardMode = "closed" | "open";

/** What Enter and `x` ask of the running thing the operator chose. */
interface FooterAction {
	readonly kind: "open" | "stop";
	readonly choice: FooterChoice;
}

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
	getLastTurnSummary?: () => TurnSummary | null;
	getExtensionStats?: () => { active: number; installed: number; hooks?: number };
	getContextState?: () => ContextState;
	getNotifications?: () => ReadonlyArray<Notification>;
	getEndedNotifications?: () => ReadonlyArray<Notification>;
	/** Side-agent model calls in flight; the rail names them, and the footer stops repeating them. */
	getBackgroundCalls?: () => ReadonlyArray<BackgroundCall>;
	/** Unretired background shell commands for the Alt+U deck's SHELL row (#58). */
	getBackgroundShells?: () => ReadonlyArray<BackgroundShell>;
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
	/** True while `/fleet` owns the dock, which hides the deck. */
	isFleetBoardOpen?: () => boolean;
	dismissKeyLabel?: string;
	now?: () => number;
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
	mode(): FooterDashboardMode;
	isExpanded(): boolean;
	setExpanded(expanded: boolean): void;
	toggleExpanded(): FooterDashboardMode;
	/** Up, Down, Enter and `x` in the opened footer; false leaves the key to the input box. */
	handleKey(data: string): boolean;
	/** Bound late, once the input and the overlays are wired. */
	setActionHandler(handler: (action: FooterAction) => void): void;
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

export function buildFooterDashboard(deps: FooterDashboardDeps): FooterDashboardPanel {
	const facts = factsSourceFromDeps(deps);
	const terminalRows = () => deps.getTerminalRows?.() ?? process.stdout.rows ?? 40;
	const fleetBoardOpenProbe = () => deps.isFleetBoardOpen?.() === true;
	const surfaceOpen = (): boolean => deps.isSurfaceOpen?.() === true || fleetBoardOpenProbe();
	let openRev = 0;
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
	let lastTimeKind: "none" | "second" | "step" = "none";
	const timeBucket = (): string => {
		if (lastTimeKind === "none") return "0";
		const now = currentNow();
		const sec = Math.floor(now / 1000);
		if (lastTimeKind === "second" || !continuousMotionAllowed()) return String(sec);
		return `${sec}:${animationStep(now)}`;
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
				openRev,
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
	let cachedReadiness: HarnessRouteReadinessData | null = null;
	// Sub-second animation ticks reuse the projected render state within the same second when no UI input changed.
	let cachedProjected: {
		snapshot: HarnessFactsSnapshot;
		second: number;
		uiKey: string;
		state: FooterDashboardRenderState;
	} | null = null;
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
	let lastComposedHeight = 1;
	let actionHandler: ((action: FooterAction) => void) | undefined;
	let disposed = false;

	function composeFooter(width: number, refreshFacts = true): string[] {
		const now = currentNow();
		const second = Math.floor(now / 1000);
		let snapshot = cachedSnapshot;
		if (
			refreshFacts ||
			snapshot === null ||
			cachedSnapshotBranch !== branchSlot ||
			cachedSnapshotTierRev !== tierRevision()
		) {
			snapshot = facts.snapshot(branchSlot, false);
			cachedSnapshot = snapshot;
			cachedSnapshotBranch = branchSlot;
			cachedSnapshotTierRev = tierRevision();
			cachedReadiness = facts.routeReadiness();
			cachedProjected = null;
		}
		const status = snapshot.activity.status;
		const notices = snapshot.notices.live;
		const dispatch = snapshot.work.liveRows;
		const mainBusy = status.phase !== "idle" && status.phase !== "ended";
		const backgroundShells = deps.getBackgroundShells?.() ?? [];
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
			};
			cachedProjected = uiKey !== null ? { snapshot, second, uiKey, state: current } : null;
		}
		const said = footerFacts(current);
		const room = openRoom(width);
		choices = room === null ? [] : footerChoices(current);
		lastTimeKind = room === null && footerMoves(said) ? "step" : hasTimed ? "second" : "none";
		const lines =
			room === null
				? renderFooterRows(said, now, width)
				: renderOpenFooterRows(openFooterFacts(current, chosenNow()), width, room);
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
	const setExpanded = (expanded: boolean): void => {
		opened = expanded;
		chosenId = null;
		openRev += 1;
		refresh();
	};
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
		view,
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
		renderedHeight() {
			return lastComposedHeight;
		},
		dispose() {
			disposed = true;
		},
	};
}
