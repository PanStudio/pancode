// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The state one `createInteractiveApplication` call shares across its stages. Fields are read where
 * they are used, never copied, so every stage sees the current value; a binding a stage reads before
 * the stage that builds it runs is a getter, read at call time, and each stage's output is a getter.
 */

import type { TurnSurfaceState } from "../../core/views/surface-state.js";
import type { ChatLoopEvent } from "../../session-control/chat-loop.js";
import type { WorkerEntryState } from "../../session-control/worker-stream.js";
import type { ApplicationController } from "../application-controller.js";
import type { ArcadeSession } from "../arcade-overlay.js";
import type { ContextBoard } from "../context-board.js";
import type { createDetachedBatchWake } from "../detached-batch-wake.js";
import type { EditorSubmitController } from "../editor-submit.js";
import type { createExitSummaryCollector } from "../exit-summary-collector.js";
import type { InteractiveDeps } from "../interactive-deps.js";
import type { InteractivePresentation } from "../interactive-presentation.js";
import type { createInteractiveRestart } from "../interactive-restart.js";
import type { createProcessInteractiveShell, getActiveRenderTrace } from "../interactive-shell.js";
import type { InteractiveSlashRuntime } from "../interactive-slash-runtime.js";
import type { createInteractiveSubscriptions } from "../interactive-subscriptions.js";
import type { OverlayLifecycleController } from "../overlay-lifecycle.js";
import type { createSessionFileRecorder } from "../session-file.js";
import type { SessionTranscript } from "../session-transcript.js";
import type { GoalNav } from "../sidebar-goals.js";
import type { SidebarNavController } from "../sidebar-nav.js";
import type { SidebarRail } from "../sidebar-rail.js";
import type { StreamIngress } from "../stream-pacer.js";
import type { SuggestionController } from "../suggestion-controller.js";
import type { TerminalLease } from "../terminal-lease.js";
import type { WorkspaceFacts } from "../workspace-facts.js";
import type { createAppEditor } from "./editor.js";
import type { createAppExtensions } from "./extensions.js";
import type { createAppInput } from "./input.js";
import type { createAppOverlays } from "./overlays.js";
import type { createAppPresentation } from "./presentation.js";
import type { createAppProjection } from "./projection.js";
import type { createAppStartup } from "./startup.js";
import type { createAppTurnSources } from "./turn-sources.js";

type ApplicationShell = ReturnType<typeof createProcessInteractiveShell>;

export interface ApplicationScope {
	readonly deps: InteractiveDeps;
	readonly terminal: ApplicationShell["terminal"];
	readonly tui: ApplicationShell["tui"];
	readonly shell: ApplicationShell;
	readonly lease: TerminalLease | undefined;
	readonly workspaceFacts: WorkspaceFacts;
	readonly sessionTranscript: SessionTranscript;
	readonly readStructuredEntries: SessionTranscript["readStructuredEntries"];
	readonly recordChatEventIngress: (event: ChatLoopEvent) => StreamIngress | undefined;
	readonly exitSummary: ReturnType<typeof createExitSummaryCollector>;
	readonly sessionFile: ReturnType<typeof createSessionFileRecorder>;
	readonly disposeSessionFileListeners: () => void;
	readonly refreshLiveWorkspaceGit: WorkspaceFacts["refreshLiveWorkspaceGit"];
	readonly renderTrace: ReturnType<typeof getActiveRenderTrace>;
	readonly dumpInputWedgeOnTerminate: (() => void) | null;
	readonly liveEdge: () => void;
	refreshPresentationFooter: () => void;

	/**
	 * Ctrl+G armed the leader and is waiting for the next key. Owned here because
	 * the footer reads it and the input runtime that flips it is built later.
	 */
	leaderArmed: boolean;
	/**
	 * False, or the armed line the footer shows while a second Ctrl+C would quit within the
	 * APPLICATION_DOUBLE_TAP_MS (3 s) window. Owned here for the same reason as the leader flag above.
	 */
	shutdownArmed: string | false;
	/** Active local voice state published to footer and Alt+U deck, else null. */
	voiceState: import("../footer/widgets.js").VoiceChromeState | null;
	updateTimer: ReturnType<typeof setTimeout> | undefined;
	updateMonitor: ReturnType<typeof import("../update-monitor.js").startUpdateMonitor> | undefined;
	upgradeFlow: ReturnType<typeof import("../interactive-upgrade.js").createInteractiveUpgradeFlow> | undefined;
	refreshOperatorUi: () => void;
	scheduleOperatorMaintenance: () => void;
	operatorTimer: ReturnType<typeof setTimeout> | undefined;
	finishExtensionStartup: () => void;
	// The worker fold is built with the subscriptions below; a replay before then has no live run to adopt.
	adoptLiveWorker: (runId: string) => WorkerEntryState | undefined;
	// The arcade egg owns every key while it is open; closing it hands the TUI back as it was. An approval or an
	// ask_user card puts it away with the board kept, and the trigger phrase brings it back where it stopped.
	arcade: ArcadeSession | null;
	// R-11: the report offer watcher loads after the first frame; until then nothing can be offered.
	reportOffers: import("../../domains/report/extension.js").ReportOfferWatcher | null;
	lastOperatorInputAt: number;
	/** The idle worker-connection preparation, armed a second after the first painted frame. */
	startupTimer: ReturnType<typeof setTimeout> | undefined;

	/**
	 * Assigned by the overlay stage because it renders into the presentation. The composer rail reads it
	 * through the optional chain before then as "no prompt".
	 */
	overlayLifecycle: OverlayLifecycleController;
	readonly keybindings: InteractivePresentation["keybindings"];
	readonly chatPanel: InteractivePresentation["chatPanel"];
	readonly notifications: InteractivePresentation["notifications"];
	readonly notify: InteractivePresentation["notify"];
	readonly editor: InteractivePresentation["editor"];
	readonly chatRenderer: InteractivePresentation["chatRenderer"];
	readonly slashRuntime: InteractiveSlashRuntime;
	readonly editorSubmit: EditorSubmitController;
	readonly interactiveRestart: ReturnType<typeof createInteractiveRestart>;
	readonly showMachineTurn: (text: string, origin: string) => void;
	readonly startNewSession: (input?: { threadId?: string }) => Promise<void>;
	/** Layout-independent Sidebar C controller shared by future rail/drawer views and keyboard/menu paths. */
	readonly sidebarNav: SidebarNavController;
	/** Goal navigation, shared by the rail and `/resume`; null without a session contract. */
	readonly goalNav: GoalNav | null;
	/** Managed-window Projects/Fleet side rail when host-eligible; null otherwise. */
	readonly sidebarRail: SidebarRail | null;
	/** Next-prompt suggestion controller when `deps.nextPromptSuggestions` is provided; null otherwise (#55). */
	suggestionController: SuggestionController | null;
	/** This process's own turn: parked on the operator, in flight, or idle. The current thread's mark follows it. */
	readonly turnState: () => TurnSurfaceState;
	readonly contextBoard: ContextBoard | null;

	readonly appExtensions: ReturnType<typeof createAppExtensions>;
	readonly appPresentation: ReturnType<typeof createAppPresentation>;
	/** Assigned by the input stage; the exit wait and the lease adopt read it after construction. */
	applicationController: ApplicationController;
	/** False from agent_start until agent_end, so the exit guard tells a run from its settle tail. */
	readonly agentRunEnded: boolean;
	/** Installed after first paint; until then a no-op. */
	readonly removeDiagnosticSink: () => void;
	readonly operatorSubscriptions: readonly (() => void)[];
	readonly detachedBatchWake: ReturnType<typeof createDetachedBatchWake>;
	readonly appProjection: ReturnType<typeof createAppProjection>;
	readonly appEditor: ReturnType<typeof createAppEditor>;
	readonly appOverlays: ReturnType<typeof createAppOverlays>;
	readonly appTurnSources: ReturnType<typeof createAppTurnSources>;
	readonly appInput: ReturnType<typeof createAppInput>;
	readonly appStartup: ReturnType<typeof createAppStartup>;
	readonly interactiveSubscriptions: ReturnType<typeof createInteractiveSubscriptions>;
}

interface OperatorIdleOptions {
	/** Require no active chat turn (streaming or preparing). Default: true. */
	turn?: boolean;
	/** Require empty composer, no armed leader/shutdown, and no busy operator extension. Default: true. */
	input?: boolean;
	/** Require no running dispatch workers or queued chat messages. Default: false. */
	background?: boolean;
	/** Require no upgrade flow in flight. Default: false. */
	upgrade?: boolean;
	/** Require no live footer notifications. Default: false. */
	quietFooter?: boolean;
}

/**
 * Whether the interactive application is idle for the requested gates. Every caller checks closed overlays and no
 * active local `!bash`; narrower callers opt out of `turn` (detached-batch wake) or `input` (extension reloads),
 * while update and upgrade flows also require quiet background work, upgrade flow, or footer notifications.
 */
export function operatorIdle(scope: ApplicationScope, options: OperatorIdleOptions = {}): boolean {
	const { turn = true, input = true, background = false, upgrade = false, quietFooter = false } = options;
	if ((scope.overlayLifecycle?.getState() ?? "closed") !== "closed") return false;
	if (scope.editorSubmit?.hasActiveEditorBash()) return false;
	if (input) {
		if (
			scope.editor.getText().length > 0 ||
			scope.leaderArmed ||
			scope.shutdownArmed ||
			scope.appExtensions.operatorExtensions?.busy === true
		) {
			return false;
		}
	}
	if (upgrade && scope.upgradeFlow?.isRunning() === true) return false;
	if (turn) {
		if (scope.deps.chat.isStreaming() || scope.deps.chat.turnPreparation().phase !== "idle") return false;
	}
	if (background) {
		if (scope.deps.dispatch.snapshot().running.length > 0) return false;
		const queue = scope.deps.chat.queuedMessages();
		if (queue.steer.length + queue.followUp.length > 0) return false;
	}
	if (quietFooter && scope.notifications.count() > 0) return false;
	return true;
}
