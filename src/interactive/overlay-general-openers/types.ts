// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../../core/config.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import type { TurnConstraints } from "../../core/turn-constraints.js";
import type { NotificationLevel } from "../../core/views/notice-words.js";
import type { AgentsContract } from "../../domains/agents/contract.js";
import type { FleetRunLauncher } from "../../domains/dispatch/fleet-run-launcher.js";
import type { DispatchContract, executeFleetRun, FleetRunPreviewInput } from "../../domains/dispatch/index.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { BudgetPreflight } from "../../domains/scheduling/contract.js";
import type { ContextLedger } from "../../domains/session/context-ledger.js";
import type { SessionMeta } from "../../domains/session/index.js";
import type { SystemOne } from "../../domains/system-one/index.js";
import type { TelemetryContract } from "../../domains/telemetry/index.js";
import type { UserTasksStore } from "../../domains/user-tasks/store.js";
import type { UserTasksInboxWatcher } from "../../domains/user-tasks/watch.js";
import type { ApplicationInputTui } from "../../engine/tui.js";
import type { ArenaOpenRequest } from "../../lib/arena/types.js";
import type { CampaignOpenRequest } from "../../lib/campaign/types.js";
import type { ResearchOpenRequest } from "../../lib/research/types.js";
import type { ChatLoop, DraftOutcome, QueuedChatMessage } from "../../session-control/chat-loop.js";
import type { OutOfTurnRoute } from "../../session-control/side-question.js";
import type {
	BoardSlashOutcome,
	ContextClearCommandOptions,
	FleetRunStartOptions,
	UsageTab,
} from "../../session-control/slash-command-types.js";
import type { ArtifactProviderDeps } from "../../session-control/view-artifacts.js";
import type { openArenaOverlay } from "../arena/arena-overlay.js";
import type { openCampaignOverlay } from "../campaign/campaign-overlay.js";
import type { openCollectivesOverlay } from "../collectives-overlay.js";
import type { CommandNotice } from "../command-fallbacks.js";
import type { OpenContextOverlayOptions, openContextOverlay } from "../context-overlay.js";
import type { createDispatchBoardView } from "../dispatch-board.js";
import type { DispatchBoardRow } from "../dispatch-row-model.js";
import type { FleetPlanRuns } from "../fleet-plan-runs.js";
import type { openMemoryOverlay } from "../memory-overlay.js";
import type { showPancodeOverlayFrame } from "../overlay-frame.js";
import type { OverlayTransitions } from "../overlay-transitions.js";
import type { openContextResetOverlay } from "../overlays/context-reset.js";
import type { openDecisionsOverlay } from "../overlays/decisions.js";
import type { openDraftOverlay } from "../overlays/draft.js";
import type { openFleetRunApprovalOverlay } from "../overlays/fleet-run-approval.js";
import type { openPromptPreviewOverlay } from "../overlays/prompt-preview.js";
import type { openPromptTemplateOverlay } from "../overlays/prompt-template.js";
import type { openQueueNavigatorOverlay } from "../overlays/queue-navigator.js";
import type { openSideQuestionOverlay } from "../overlays/side-question.js";
import type { ThinkingLevelChoice } from "../overlays/thinking-level.js";
import type { openPanesManagerOverlay } from "../panterm-panes-overlay.js";
import type { openResearchOverlay } from "../research/research-overlay.js";
import type { openTasksOverlay } from "../tasks-overlay.js";
import type { openUsageOverlay } from "../usage-overlay.js";
import type { openViewOverlay } from "../view/view-overlay.js";

export interface OverlayGeneralOpenersDeps {
	readTranscript?: ArtifactProviderDeps["readTranscript"];
	tui: ApplicationInputTui;
	transitions: OverlayTransitions;
	telemetry: TelemetryContract;
	getDispatchRows?: () => ReadonlyArray<DispatchBoardRow>;
	getSessionId?: () => string | null;
	getContextLedger: () => ContextLedger;
	contextChat: NonNullable<OpenContextOverlayOptions["chat"]>;
	bus: TelemetryHub;
	onContextClear?: (options: ContextClearCommandOptions) => Promise<void> | void;
	stderr: (text: string) => void;
	/** Informational transcript lines, such as a fleet loop's checkpoint, which `stderr` would draw as errors. */
	stdout?: (text: string) => void;
	/** A transcript block drawn at the width of each paint, so a card never keeps the width it was made at. */
	appendBlock?: (render: (width: number) => string[]) => void;
	refreshFooter: () => void;
	toggleFooter: () => void;
	renderTaskIsland: () => void;
	requestRender: () => void;
	getTaskBoard?: Parameters<typeof openTasksOverlay>[1];
	terminalHost?: import("../../session-control/terminal-host.js").TerminalHost;
	/** Capture a one-shot release for the sidebar rail's current focus before an async managed open. */
	captureSidebarRailFocusRelease?: () => (() => void) | null;
	editTaskBoard?: NonNullable<Parameters<typeof openTasksOverlay>[2]>["onEditBoard"];
	userTasks?: UserTasksStore;
	/** The live inbox an open /tasks overlay follows, so another terminal's edit shows without a key. */
	userTasksInbox?: Pick<UserTasksInboxWatcher, "subscribe">;
	getDecisionBoard?: Parameters<typeof openDecisionsOverlay>[1];
	decisionHistory?: Parameters<typeof openDecisionsOverlay>[2]["history"];
	sessionFlowRestricted?: (sessionId: string) => boolean;
	supersedeDecision?: (interviewId: string, key: string, correction?: string) => unknown;
	submitChat: (text: string) => void;
	getTaskMemoryStatus?: Parameters<typeof openMemoryOverlay>[1];
	dataDir: string;
	notify: (level: NotificationLevel, text: string, key?: string) => void;
	dismissNotification?: (key: string) => void;
	/** Writes a command's record to the transcript. */
	getSlashNotice?: () => CommandNotice;
	dispatch: DispatchContract;
	/** The process's System One, whose engine breakers the Health tab shows; read when the overlay opens. */
	systemOne?: () => SystemOne | undefined;
	/** System One's status lines, shown above its breakers on the Health tab. */
	systemOneControl?: () => { run(): string[] } | undefined;
	stateDir: string;
	getSessionMeta: () => SessionMeta | null;
	/** Every session of this workspace, for the usage activity graph. */
	listSessions?: () => ReadonlyArray<SessionMeta>;
	readSessionEntries?: ArtifactProviderDeps["readSessionEntries"];
	/** Live settings, so `/context` can state the configured working-set policy. */
	getSettings?: () => Readonly<PancodeSettings>;
	terminal: { columns: number };
	dispatchBoard: ReturnType<typeof createDispatchBoardView>;
	startDispatchBoardTicker: () => void;
	closeOverlay: () => void;
	showOverlayFrame?: typeof showPancodeOverlayFrame;
	openUsageOverlay?: typeof openUsageOverlay;
	openContextOverlay?: typeof openContextOverlay;
	openContextResetOverlay?: typeof openContextResetOverlay;
	openTasksOverlay?: typeof openTasksOverlay;
	openDecisionsOverlay?: typeof openDecisionsOverlay;
	openMemoryOverlay?: typeof openMemoryOverlay;
	openViewOverlay?: typeof openViewOverlay;
	openSideQuestionOverlay?: typeof openSideQuestionOverlay;
	openFleetRunApprovalOverlay?: typeof openFleetRunApprovalOverlay;
	openQueueNavigatorOverlay?: typeof openQueueNavigatorOverlay;
	openPanesManagerOverlay?: typeof openPanesManagerOverlay;
	openCollectivesOverlay?: typeof openCollectivesOverlay;
	openArenaOverlay?: typeof openArenaOverlay;
	openCampaignOverlay?: typeof openCampaignOverlay;
	openResearchOverlay?: typeof openResearchOverlay;
	providers?: ProvidersContract;
	/**
	 * The steering queue the navigator works on, and the editor-side actions
	 * only the application can perform. Absent, the navigator is unavailable.
	 */
	queueNavigator?: {
		chat: Pick<
			ChatLoop,
			| "queueEntries"
			| "removeQueuedEntry"
			| "moveQueuedEntry"
			| "setQueuedEntryKind"
			| "isStreaming"
			| "turnPreparation"
			| "interruptRefusal"
		>;
		toEditor(entry: QueuedChatMessage): void;
		sendNow(entry: QueuedChatMessage): void;
		restoreAll(): void;
		matchesRestoreAll(data: string): boolean;
	};
	/** Recipe registry `/fleet run` resolves every step's agent against. */
	agents?: AgentsContract;
	/** Session budget state the run would be admitted under; absent leaves it unknown. */
	getBudgetPreflight?: () => BudgetPreflight;
	/**
	 * True while a turn is streaming. `/fleet run` is refused then, never
	 * queued: an approved plan describes the workspace as it stands, and a turn
	 * still in flight is about to change it.
	 */
	isTurnInFlight?: () => boolean;
	/**
	 * The session's `--allow-tools`/`--delegate-tools` limits. Every worker a
	 * fleet run starts carries them, as a `/run` worker does.
	 */
	standingTurnConstraints?: () => TurnConstraints | undefined;
	/** Record which wave and step a dispatched run belongs to, for the board's phase column. */
	setFleetRunPhase?: (runId: string, phase: { wave: number; stepId: string }) => void;
	fleetPlans?: FleetPlanRuns;
	/** The session's fleet launcher, which the main agent's playbook runs share; absent builds one for this surface. */
	fleetRuns?: FleetRunLauncher;
	/** The runner a launcher built here uses; overridable so a test can observe one call. */
	runFleet?: typeof executeFleetRun;
	/** Contract and command-registry loader; overridable so a test projects a fixture. */
	loadFleetSources?: FleetRunPreviewInput["load"];
	/**
	 * Run one `/btw` round. Absent on a host with no chat loop, in which case
	 * `/btw` reports that instead of opening an empty overlay.
	 */
	askSideQuestion?: (
		question: string,
		options: { signal: AbortSignal; onDelta: (partialText: string) => void; onRoute?: (route: OutOfTurnRoute) => void },
	) => Promise<
		| { status: "answered"; text: string; route?: OutOfTurnRoute }
		| { status: "aborted"; text: string }
		| { status: "refused"; reason: string }
		| { status: "failed"; reason: string }
	>;
	/** Run the `/draft` candidate rounds. Absent on a host with no chat loop. */
	draftCandidates?: (
		request: string,
		count: number,
		options: {
			signal: AbortSignal;
			onCandidate: (index: number, partialText: string) => void;
			onRoute?: (route: OutOfTurnRoute) => void;
		},
	) => Promise<DraftOutcome>;
	openDraftOverlay?: typeof openDraftOverlay;
	openPromptPreviewOverlay?: typeof openPromptPreviewOverlay;
	openPromptTemplateOverlay?: typeof openPromptTemplateOverlay;
	/** The composer `/draft`, `/preview`, and `/template` read or write. Absent, use/insert is disabled. */
	composer?: {
		getText(): string;
		setText(text: string): void;
		getExpandedText?(): string;
		setLiteralText?(text: string): void;
		appendLiteralText?(text: string): void;
	};
}

export interface OverlayGeneralOpeners {
	openUsage(tab?: UsageTab): void;
	openContextView(): void;
	openContextReset(): void;
	/** `/thinking` with no level: pick one from the levels the current model takes. */
	openThinkingLevel(
		choices: ReadonlyArray<ThinkingLevelChoice>,
		current: string | undefined,
		onPick: (level: string) => void,
	): void;
	toggleFooter(): void;
	openTasks(): void;
	openDecisions(): void;
	openMemory(): void;
	/** `/rewind`: this session's workspace snapshots, a preview, then a confirmed restore. */
	openRewind(): void;
	openBoard(requestedView?: string): BoardSlashOutcome;
	openView(initialFilter?: string): void;
	toggleDispatchBoard(): void;
	/** `/fleet collectives`, or `c` on Fleet Runs: the session's collectives beside Fleet Runs, read only. */
	openCollectives(): void;
	/** `/arena`: live side-by-side blind model comparison, vote, reveal and standings. */
	openArena(request?: ArenaOpenRequest): void;
	/** `/campaign`: roster comparison matrix, side-by-side deltas, gates/context/grader inspector. */
	openCampaign(request?: CampaignOpenRequest): void;
	/** `/research`: hill-climb trajectory chart, iteration timeline, bootstrap audit, and launcher. */
	openResearch(request?: ResearchOpenRequest): void;
	/** The steering queue as a list the operator can reorder, relabel, edit, remove or send now. */
	openQueueNavigator(): void;
	/** Manage tabs and panes in the local PanCode window (`Alt+I` / `Ctrl+G i`). */
	openPanesManager(options?: { readonly onToggleShell?: () => void }): void;
	openSideQuestion(question: string): void;
	/** `/draft [N] <request>`: N candidates in parallel, judged by a decision model. */
	openDraft(request: string, count: number): void;
	/** `/preview [text]`: read-only Markdown preview of the current composer draft or explicit text. */
	openPromptPreview(text?: string): void;
	/** `/template [preset]`: section-by-section prompt builder overlay. */
	openPromptTemplate(preset?: string): void;
	/** `/fleet run <playbook> [--var k=v ...]`: preview the plan, then dispatch on approval. */
	startFleetRun(name: string, vars: Readonly<Record<string, string>>, options?: FleetRunStartOptions): void;
	/** Unsubscribe listeners owned by the general openers (for example the fleet run watcher). */
	dispose?(): void;
}
