// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readPackagedChangelog, type WhatsNewSection, whatsNewSections } from "../core/changelog.js";
import { readPancodeVersion } from "../core/package-root.js";
import { isUserVisibleAgent } from "../domains/agents/spec.js";
import { dispatchSlashCommand } from "../session-control/slash-dispatch.js";
import type { OverlayAskUserLifecycle } from "./overlay-ask-user-lifecycle.js";
import { createOverlayAuthLifecycle } from "./overlay-auth-lifecycle.js";
import { showPancodeOverlayFrame } from "./overlay-frame.js";
import { createOverlayGeneralOpeners, type OverlayGeneralOpeners } from "./overlay-general-openers.js";
import { wireAskUserOverlay, wirePermissionOverlay } from "./overlay-lifecycle/prompt-wiring.js";
import { createOverlayModelSelectors } from "./overlay-model-selectors.js";
import type { OverlayPermissionLifecycle } from "./overlay-permission-lifecycle.js";
import type { HubOpenRequest } from "./overlay-resource-openers.js";
import { createOverlayResourceOpeners } from "./overlay-resource-openers.js";
import { createOverlaySessionLifecycle, type OverlaySessionLifecycleDeps } from "./overlay-session-lifecycle.js";
import { createOverlayTransitions } from "./overlay-transitions.js";
import type { PermissionOverlayBodyHandle } from "./permission-overlay.js";

export * from "./overlay-key-routing.js";

import type { OverlayState } from "./overlay-key-routing.js";
import type { PendingModelScope } from "./overlays/model-scope.js";
import type { SettingsSectionId } from "./overlays/settings.js";
import type { SettingsCenterRowId } from "./overlays/settings-center-model.js";
import { createPermissionSettleWindow } from "./permission-settle.js";
import { reviewAutonomyRaise } from "./yolo-activation.js";

// Runtime lifecycle construction lives beside the pure modal key router so the
// application composition root does not own the mutable overlay state.
type OverlayLifecycleApplicationDeps = Pick<
	import("./interactive-deps.js").InteractiveDeps,
	| "agents"
	| "fleetRuns"
	| "bus"
	| "chat"
	| "commitSetting"
	| "commitSettings"
	| "dataDir"
	| "dispatch"
	| "getFleetHosts"
	| "getRouteBreakers"
	| "getSessionId"
	| "getSettings"
	| "getTaskBoard"
	| "terminalHost"
	| "editTaskBoard"
	| "userTasks"
	| "userTasksInbox"
	| "getDecisionBoard"
	| "absorbFlow"
	| "sessionFlowRestricted"
	| "getTaskMemoryStatus"
	| "systemOne"
	| "systemOneControl"
	| "interop"
	| "telemetry"
	| "onContextClear"
	| "onForkSession"
	| "onNewSession"
	| "onResumeSession"
	| "onSelectModel"
	| "onSetThinkingLevel"
	| "providers"
	| "readSessionEntries"
	| "registerAskUserHandler"
	| "resources"
	| "scheduling"
	| "session"
	| "settingOrigin"
	| "stateDir"
	| "supersedeDecision"
	| "toolRegistry"
	| "writeSettings"
>;

/** Pending proposals from the report this process already holds; the picker never probes. */
function interopProposalsFor(
	interop: NonNullable<OverlayLifecycleApplicationDeps["interop"]>,
): () => ReadonlyArray<import("../domains/interop/index.js").InteropProposal> {
	return () => {
		const report = interop.lastReport();
		return report === null ? [] : interop.proposals(report);
	};
}

interface OverlayLifecycleRuntimeDeps {
	onOverlayClosed?: () => void;
	/** Goal rows for `/resume`; the picker lists sessions flat when this is absent or throws. */
	goalRows?: OverlaySessionLifecycleDeps["goalRows"];
	/** Monotonic milliseconds; stamps each permission card's open time. Defaults to `performance.now`. */
	now?: () => number;
	/** Wall-clock ms of the operator's last keystroke; a lapsed question window latches "away" until the next one. */
	lastOperatorInputAt?: () => number;
	app: OverlayLifecycleApplicationDeps;
	getDispatchRows?: () => ReadonlyArray<import("./dispatch-row-model.js").DispatchBoardRow>;
	/** Built-in commands this session leaves out of `/help`, as the palette does. */
	commandHidden?: (command: string) => boolean;
	tui: import("../engine/tui.js").ApplicationInputTui;
	footer: import("./footer/dashboard.js").FooterDashboardPanel;
	interactiveTickers: import("./interactive-tickers.js").InteractiveTickers;
	busNoticeSink: Parameters<typeof import("./command-output.js").appendNotice>[2];
	chatRenderer: { applyEvent(event: import("../session-control/chat-loop.js").ToolApprovalStateEvent): void };
	notify: (level: import("../core/views/notice-words.js").NotificationLevel, text: string, key?: string) => void;
	dismissNotification?: (key: string) => void;
	/** Shared write-only operator clipboard seam for copying structured approval commands. */
	commandClipboard?: Pick<import("./command-clipboard.js").CommandClipboard, "copy" | "recordApproval">;
	/** The report offer on screen; `/report` consumes it to pre-fill the draft. */
	takeReportOffer?: () => import("../domains/report/index.js").ReportOfferPrefill | null;
	onToolResumed?: (toolCallId: string) => void;
	/** The safety judge holds this started call before admission. */
	onToolJudging?: (toolCallId: string) => void;
	terminal: Pick<import("../engine/tui.js").ProcessTerminal, "columns">;
	dispatchBoard: ReturnType<typeof import("./dispatch-board.js").createDispatchBoardView>;
	/** Record a dispatched fleet step's plan position for the board's phase column. */
	setFleetRunPhase?: (runId: string, phase: { wave: number; stepId: string }) => void;
	fleetPlans?: import("./fleet-plan-runs.js").FleetPlanRuns;
	chatPanel: import("./chat-panel.js").ChatPanel;
	/** Clears the transcript and every view folded alongside it; the session overlays call it before a replay. */
	resetTranscript: () => void;
	/**
	 * Stop and restart the terminal around a child process that owns the screen.
	 * `/handoff` uses it for the external editor, the same way the composer's
	 * own `$EDITOR` opener does.
	 */
	suspendTerminal: <T>(run: () => T) => T;
	/** Keep the same terminal owner suspended until setup releases stdin. */
	suspendTerminalAsync?: <T>(run: () => Promise<T>) => Promise<T>;
	io: import("../session-control/slash-command-types.js").RunIo;
	readStructuredEntries: (sessionId: string) => ReadonlyArray<import("../domains/session/index.js").SessionEntry>;
	announceTaskMemorySeedOffer: () => void;
	/** Rescopes the footer's last-turn line when a session overlay changes the branch. */
	setLastTurnSummary?: (summary: import("./status/index.js").TurnSummary | null) => void;
	seedToolCounts?: (snapshot: import("./footer/widgets.js").ToolTallySnapshot) => void;
	keybindings: ReturnType<typeof import("./keybinding-manager.js").createKeybindingManager>;
	editor: Pick<import("./pancode-editor.js").PancodeEditor, "getText" | "render" | "setText"> &
		Partial<Pick<import("./pancode-editor.js").PancodeEditor, "getExpandedText" | "setLiteralText">>;
	/** Editor-side actions of the queue navigator; the queue itself comes from `app.chat`. */
	queueNavigator?: {
		toEditor(entry: import("../session-control/chat-loop.js").QueuedChatMessage): void;
		sendNow(entry: import("../session-control/chat-loop.js").QueuedChatMessage): void;
		restoreAll(): void;
	};
	getSlashContext: () => import("../session-control/slash-command-types.js").SlashCommandContext;
	/**
	 * A worker permission or ask_user request parked waiting for the operator.
	 * Wired to the desktop notification; absent hosts simply do not notify.
	 */
	onOperatorParked?: () => void;
	onAskUserRoundOpened?: (
		roundId: number,
		questions: ReadonlyArray<import("../tools/ask-user.js").AskUserQuestion>,
		origin: "main" | "harness",
	) => void;
	onAskUserRoundClosed?: (roundId: number) => void;
	showOverlayFrame?: typeof showPancodeOverlayFrame;
	openAuthDialog?: typeof import("./overlays/auth-dialog.js").openAuthDialog;
	openAskUserOverlay?: typeof import("./overlays/ask-user.js").openAskUserOverlay;
	openModelOverlay?: typeof import("./overlays/model-selector.js").openModelOverlay;
	openModelScopeOverlay?: typeof import("./overlays/model-scope.js").openModelScopeOverlay;
	openSettingsOverlay?: typeof import("./overlays/settings.js").openSettingsOverlay;
	openSessionOverlay?: typeof import("./overlays/session-selector.js").openSessionOverlay;
	openTreeOverlay?: typeof import("./overlays/tree-selector.js").openTreeOverlay;
	openMessagePickerOverlay?: typeof import("./overlays/message-picker.js").openMessagePickerOverlay;
	openCwdFallbackOverlay?: typeof import("./overlays/cwd-fallback.js").openCwdFallbackOverlay;
	openUsageOverlay?: typeof import("./usage-overlay.js").openUsageOverlay;
	openContextOverlay?: typeof import("./context-overlay.js").openContextOverlay;
	openContextResetOverlay?: typeof import("./overlays/context-reset.js").openContextResetOverlay;
	openTasksOverlay?: typeof import("./tasks-overlay.js").openTasksOverlay;
	openDecisionsOverlay?: typeof import("./overlays/decisions.js").openDecisionsOverlay;
	openMemoryOverlay?: typeof import("./memory-overlay.js").openMemoryOverlay;
	openViewOverlay?: typeof import("./view/view-overlay.js").openViewOverlay;
	openHelpOverlay?: typeof import("./overlays/help-reference.js").openHelpOverlay;
	openSkillsHub?: typeof import("./overlays/hub.js").openHubOverlay;
	openExtensionsOverlay?: typeof import("./overlays/extensions.js").openExtensionsOverlay;
	openInteropOverlay?: typeof import("./overlays/interop.js").openInteropOverlay;
	submitPrompt?: (prompt: string) => void;
	getSidebarRailWidth?: () => number;
	captureSidebarRailFocusRelease?: () => (() => void) | null;
}

export interface OverlayLifecycleController {
	openExtensionViewPanelState: import("./overlay-resource-openers.js").OverlayResourceOpeners["openExtensionViewPanelState"];
	getState(): OverlayState;
	closeOverlay(): void;
	finishAuthOverlay(dismiss: boolean): void;
	openAskUserOverlayState: import("../tools/ask-user.js").AskUserHandler;
	/** Confirmation UI that is not persisted as an interview decision. */
	openTransientAskUserOverlayState: import("../tools/ask-user.js").AskUserHandler;
	closeAskUserSession(): void;
	isAskUserWaiting(): boolean;
	resetAskUserCancellation(): void;
	refreshSettingsOverlay(): void;
	openUsageOverlayState(tab?: import("../session-control/slash-command-types.js").UsageTab): void;
	openContextViewOverlayState(): void;
	openContextResetOverlayState(): void;
	openThinkingLevelOverlayState: OverlayGeneralOpeners["openThinkingLevel"];
	toggleFooterDashboardState(): void;
	openTasksOverlayState(): void;
	openDecisionsOverlayState(): void;
	openMemoryOverlayState(): void;
	openRewindOverlayState(): void;
	openBoardOverlayState(requestedView?: string): import("../session-control/slash-command-types.js").BoardSlashOutcome;
	openViewOverlayState(initialFilter?: string): void;
	/** `/btw <question>`: one side-question round rendered in its own overlay. */
	openSideQuestionOverlayState(question: string): void;
	/** `/draft [N] <request>`: parallel candidates judged by a decision model. */
	openDraftOverlayState(request: string, count: number): void;
	/** `/preview [text]`: read-only Markdown preview of the composer draft or explicit text. */
	openPromptPreviewOverlayState(text?: string): void;
	/** `/template [preset]`: section-by-section prompt template builder. */
	openPromptTemplateOverlayState(preset?: string): void;
	/** `/handoff <goal>`: extract, review, and seed a successor session. */
	startHandoffState(goal: string): void;
	/** `/report`: review a report, and send it only on the send step's key. */
	openReportState(
		request: import("../session-control/slash-command-types.js").SlashReportRequest,
		options?: import("./report-flow.js").OpenReportOptions,
	): void;
	/** `/report status`: the reports and drafts on this machine. */
	showReportStatusState(): void;
	/** `/report forget <id>`: delete a local draft. */
	forgetReportState(id: string): void;
	startFleetRunState(
		name: string,
		vars: Readonly<Record<string, string>>,
		options?: import("../session-control/slash-command-types.js").FleetRunStartOptions,
	): void;
	openModelOverlayState(): void;
	/** `/model <pattern>` lands here: applied for this session, as Enter in the picker does. */
	applyModelSessionState(ref: PendingModelScope): void;
	openRoutesOverlayState(initialRole?: string): void;
	openSettingsOverlayState(section?: SettingsSectionId, rowId?: SettingsCenterRowId): void;
	openResumeOverlayState(target?: string): void;
	/** After a boot resume, offer Continue / Fork here when the session's directory is gone (C199). */
	probeBootResumeCwdState(): void;
	openTreeOverlayState(): void;
	openMessagePickerOverlayState(name?: string): void;
	openHelpOverlayState(query?: string): void;
	openTourOverlayState(options?: { readonly firstRun?: boolean }): boolean;
	openWhatsNewOverlayState(options?: {
		readonly startup?: boolean;
		readonly sections?: ReadonlyArray<WhatsNewSection>;
		readonly to?: string;
		readonly onOpened?: () => void;
	}): boolean;
	openSkillsHubState(request?: HubOpenRequest): void;
	openExtensionsOverlayState(): void;
	openInteropOverlayState(): void;
	openProjectTrustState: import("./overlay-resource-openers.js").OverlayResourceOpeners["openProjectTrustState"];
	toggleDispatchBoardOverlay(): void;
	openCollectivesOverlayState(): void;
	openArenaOverlayState(request?: import("../lib/arena/types.js").ArenaOpenRequest): void;
	openCampaignOverlayState(request?: import("../lib/campaign/types.js").CampaignOpenRequest): void;
	openResearchOverlayState(request?: import("../lib/research/types.js").ResearchOpenRequest): void;
	openQueueNavigatorState(): void;
	openPanesManagerOverlayState(options?: { readonly onToggleShell?: () => void }): void;
	/** The card's primary answer; on a standing grant it opens the review instead of answering. */
	confirmPermission(): void;
	/** A standing-grant review is open over the card. */
	isReviewingPermission(): boolean;
	/** The review's own confirmation: allows only the reviewed card, once its review was drawn. */
	confirmReviewedPermission(): void;
	/** Raising session autonomy: commits only from its review's explicit raise row (keys spec row Y). */
	reviewAutonomyRaise(raise: import("./keyboard-owner.js").AutonomyRaise): void;
	/** The live card offers its sandbox escape's session option (M-7), and choosing it. */
	canConfirmPermissionForSession(): boolean;
	confirmPermissionForSession(): void;
	permissionSessionScopeLabel(): string;
	/** The live card opened less than `PERMISSION_SETTLE_MS` ago, so Enter does not allow it yet. */
	isPermissionSettling(): boolean;
	/** True while focus is in the explicit steer composer under the open approval card. */
	isSteeringApproval(): boolean;
	setApprovalSteerFocused(focused: boolean): void;
	/** Origin of the open approval card so the steer composer targets the asking agent. */
	approvalSteerTarget(): import("../session-control/approval-request-view.js").ApprovalRequestView["origin"] | null;
	cancelPermission(): void;
	/** The approval card on screen, for a second decision source such as an attached approver. */
	permissionCards(): Pick<
		import("./overlay-permission-lifecycle.js").OverlayPermissionLifecycle,
		"cardOnScreen" | "answerOnScreen" | "onCardShown"
	>;
	/** The open `ask_user` interview on screen, for a second answer source such as an attached v2 client. */
	askUserQuestions(): Pick<
		OverlayAskUserLifecycle,
		"questionOnScreen" | "answerOnScreen" | "onQuestionOpened" | "onQuestionClosed"
	>;
	retryPendingPermission(): boolean;
	stopTurnFromPermission(): void;
	/** A key reached the app while an approval or interview card was up: the operator is present (#421). */
	noteOperatorPresence(): void;
	/** Whether the live permission card has a mutation the operator can read here. */
	canInspectMutation(): boolean;
	/** Whether that mutation is currently open. */
	isInspectingMutation(): boolean;
	toggleMutationInspection(): void;
	scrollMutationInspection(delta: number): void;
	/** Whether the live permission card proposes a copyable shell command. */
	canCopyPermissionCommand(): boolean;
	/** Write the live permission card's proposed command to the system clipboard on explicit operator action. */
	copyPermissionCommand(): void;
	/** Fold or unfold the standing approval terms on the live permission card. */
	togglePermissionTerms(): void;
	/** Whether the live card's terms are unfolded. */
	isShowingPermissionTerms(): boolean;
	/** Scroll a permission card taller than its rows; false when the card fits. */
	scrollPermissionCard(delta: number): boolean;
	cancelAskUser(): void;
	dispose(): void;
}

function loadReportHost(
	deps: OverlayLifecycleRuntimeDeps,
	transitions: ReturnType<typeof createOverlayTransitions>,
): Promise<import("./report-flow.js").ReportHost> {
	return Promise.all([import("./report-flow.js"), import("../domains/telemetry/process-journal.js")]).then(
		([{ createReportHost }, { telemetryProcessId }]) =>
			createReportHost({
				tui: deps.tui,
				transitions,
				stateDir: deps.app.stateDir,
				notify: deps.notify,
				terminal: deps.terminal,
				suspendTerminal: deps.suspendTerminal,
				session: () => {
					const meta = deps.app.session?.current();
					if (!meta) return null;
					const settings = deps.app.getSettings?.();
					const autonomy = settings?.safety.autonomy;
					// Session meta names the connection; the report's Runtime line wants that connection's runtime.
					const runtime = settings?.connections.find((connection) => connection.id === meta.connection)?.runtime;
					return {
						id: meta.id,
						cwd: meta.cwd,
						facts: {
							...(meta.model ? { model: meta.model } : {}),
							...(runtime ? { runtime } : {}),
							...(autonomy ? { autonomy } : {}),
						},
					};
				},
				identitySettings: () => ({ connections: deps.app.getSettings?.().connections ?? [] }),
				flushTelemetry: () => deps.app.telemetry.flush(),
				telemetryProcess: () => telemetryProcessId(),
				...(deps.takeReportOffer ? { takeOffer: deps.takeReportOffer } : {}),
			}),
	);
}

/** The report host and the domain behind it load on the first /report, never at boot. */
function createLazyReportHost(
	deps: OverlayLifecycleRuntimeDeps,
	transitions: ReturnType<typeof createOverlayTransitions>,
): (use: (host: import("./report-flow.js").ReportHost) => void, onError?: (reason: string) => void) => void {
	let reportHost: Promise<import("./report-flow.js").ReportHost> | null = null;
	return (use, onError) => {
		reportHost ??= loadReportHost(deps, transitions);
		const report = (error: unknown, what: string): void => {
			const message = error instanceof Error ? error.message : String(error);
			if (onError) onError(message);
			else deps.notify("error", `/report ${what}: ${message}`);
		};
		reportHost.then(
			(host) => {
				// A damaged or newer outbox throws from these synchronous reads; it must not end the session.
				try {
					use(host);
				} catch (error) {
					report(error, "failed");
				}
			},
			(error: unknown) => {
				reportHost = null;
				report(error, "could not be loaded");
			},
		);
	};
}

function queueNavigatorDeps(deps: Pick<OverlayLifecycleRuntimeDeps, "queueNavigator" | "app" | "keybindings">) {
	if (!deps.queueNavigator) return {};
	return {
		queueNavigator: {
			chat: deps.app.chat,
			toEditor: deps.queueNavigator.toEditor,
			sendNow: deps.queueNavigator.sendNow,
			restoreAll: deps.queueNavigator.restoreAll,
			matchesRestoreAll: (data: string) => deps.keybindings.matches(data, "pancode.message.dequeue"),
		},
	};
}

function routeAgentsFor(agents: OverlayLifecycleRuntimeDeps["app"]["agents"]) {
	return () =>
		(agents?.listSpecs() ?? [])
			.filter(isUserVisibleAgent)
			.map((spec) => ({ id: spec.id, wants: spec.latencyClass, capabilityClass: spec.capabilityClass }));
}

function permissionCardsPort(
	overlayPermission: OverlayPermissionLifecycle | null,
	refreshUi: () => void,
): ReturnType<OverlayLifecycleController["permissionCards"]> {
	return {
		cardOnScreen: () => overlayPermission?.cardOnScreen() ?? null,
		answerOnScreen: (requestId, decision, decidedBy) => {
			const answered = overlayPermission?.answerOnScreen(requestId, decision, decidedBy) === true;
			if (answered) refreshUi();
			return answered;
		},
		onCardShown: (listener) => overlayPermission?.onCardShown(listener) ?? (() => undefined),
	};
}

function askUserQuestionsPort(
	overlayAskUser: OverlayAskUserLifecycle,
	refreshUi: () => void,
): ReturnType<OverlayLifecycleController["askUserQuestions"]> {
	return {
		questionOnScreen: () => overlayAskUser.questionOnScreen(),
		answerOnScreen: (requestId, answers, by) => {
			const outcome = overlayAskUser.answerOnScreen(requestId, answers, by);
			if (outcome.status === "resolved") refreshUi();
			return outcome;
		},
		onQuestionOpened: (listener) => overlayAskUser.onQuestionOpened(listener),
		onQuestionClosed: (listener) => overlayAskUser.onQuestionClosed(listener),
	};
}
function createTourOpener(
	deps: OverlayLifecycleRuntimeDeps,
	transitions: ReturnType<typeof createOverlayTransitions>,
	isBusy: () => boolean,
) {
	let opening = false;
	return (options?: { readonly firstRun?: boolean }): boolean => {
		const firstRun = options?.firstRun === true;
		const blocked = () =>
			transitions.state !== "closed" ||
			isBusy() ||
			deps.app.toolRegistry?.hasParkedCalls() === true ||
			(firstRun &&
				(deps.editor.getText().length > 0 ||
					deps.app.chat.isStreaming() ||
					deps.app.chat.turnPreparation().phase !== "idle"));
		if (opening || blocked()) {
			if (!firstRun && !opening) deps.notify("info", "Close the open panel first, then run /tour.", "tour:blocked");
			return false;
		}
		opening = true;
		void import("./onboarding-tour.js").then(
			({ launchOnboardingTour }) => {
				opening = false;
				if (blocked()) return;
				const handle = launchOnboardingTour(deps.tui, {
					firstRun,
					noticeSink: deps.busNoticeSink,
					...(deps.getSidebarRailWidth ? { getRailWidth: deps.getSidebarRailWidth } : {}),
					onClose: transitions.close,
					onSubmitPrompt: (prompt) => deps.submitPrompt?.(prompt),
				});
				if (!handle) return;
				transitions.state = "tour";
				transitions.handle = handle;
				deps.tui.requestRender();
			},
			(error) => {
				opening = false;
				const message = error instanceof Error ? error.message : String(error);
				if (!firstRun) deps.notify("error", `Tour could not load: ${message}`, "tour:load-failed");
			},
		);
		return true;
	};
}

function createWhatsNewOpener(
	deps: OverlayLifecycleRuntimeDeps,
	transitions: ReturnType<typeof createOverlayTransitions>,
	isBusy: () => boolean,
) {
	let opening = false;
	return (options?: {
		readonly startup?: boolean;
		readonly sections?: ReadonlyArray<WhatsNewSection>;
		readonly to?: string;
		readonly onOpened?: () => void;
	}): boolean => {
		const startup = options?.startup === true;
		const sections =
			options?.sections ??
			(() => {
				const changelog = readPackagedChangelog();
				return changelog !== null ? whatsNewSections(changelog) : [];
			})();
		if (sections.length === 0) {
			if (!startup) {
				const running = readPancodeVersion().replace(/^v/u, "");
				deps
					.getSlashContext()
					.notice(
						"info",
						`This release has no What's new page. The full changelog is at https://github.com/PanStudio/pancode/releases/tag/v${running}.`,
					);
			}
			return false;
		}
		// Reuse the tour's blocked() rule so startup never interrupts typing, a turn, or another overlay (#54).
		const blocked = () =>
			transitions.state !== "closed" ||
			isBusy() ||
			deps.app.toolRegistry?.hasParkedCalls() === true ||
			(startup &&
				(deps.editor.getText().length > 0 ||
					deps.app.chat.isStreaming() ||
					deps.app.chat.turnPreparation().phase !== "idle"));
		if (opening || blocked()) {
			if (!startup && !opening) {
				deps.notify("info", "Close the open panel first, then run /whatsnew.", "whats-new:blocked");
			}
			return false;
		}
		const to = options?.to ?? sections[0]?.version ?? readPancodeVersion();
		opening = true;
		void import("./whats-new-overlay.js").then(
			({ openWhatsNewOverlay }) => {
				opening = false;
				if (blocked()) return;
				const handle = openWhatsNewOverlay(deps.tui, sections, {
					to,
					noticeSink: deps.busNoticeSink,
					onClose: transitions.close,
				});
				if (handle) {
					transitions.state = "whats-new";
					transitions.handle = handle;
					deps.tui.requestRender();
				}
				options?.onOpened?.();
			},
			(error) => {
				opening = false;
				const message = error instanceof Error ? error.message : String(error);
				if (!startup) deps.notify("error", `What's new could not load: ${message}`, "whats-new:load-failed");
			},
		);
		return true;
	};
}

/** One-shot pages never come back after another overlay closes, and an empty queue has nothing to navigate (#54). */
function overlayRestorable(
	state: OverlayState,
	chat: Pick<OverlayLifecycleRuntimeDeps["app"]["chat"], "queueEntries">,
): boolean {
	if (state === "tour" || state === "whats-new") return false;
	return state !== "queue-navigator" || chat.queueEntries().length > 0;
}

function localAskUserControlCallbacks(
	chat: Pick<OverlayLifecycleRuntimeDeps["app"]["chat"], "attach">,
	getAskUser: () => OverlayAskUserLifecycle | null,
): {
	readonly canLocalAnswer: () => { readonly ok: true } | { readonly ok: false; readonly reason: string };
	readonly canReclaimOnLoss: () => boolean;
	readonly reclaimLocalControl: () => { readonly ok: true } | { readonly ok: false; readonly reason: string };
} {
	return {
		canLocalAnswer: () => {
			const attach = chat.attach;
			if (attach === undefined) return { ok: true };
			const localGrant = attach.checkLocalInputGrant();
			if (!localGrant.ok) return { ok: false, reason: localGrant.reason };
			const q = getAskUser()?.questionOnScreen();
			const auth = attach.authorizeQuestionAnswer({
				linkId: localGrant.linkId,
				grantId: localGrant.grantId,
				...(q?.operatorOnly === true ? { operatorOnly: true } : {}),
			});
			return auth.ok ? { ok: true } : { ok: false, reason: auth.reason };
		},
		canReclaimOnLoss: () => {
			const attach = chat.attach;
			if (attach === undefined) return false;
			const view = attach.controlView();
			return view.grantState === "reserved" && view.permitted.reclaim;
		},
		reclaimLocalControl: () => {
			const attach = chat.attach;
			if (attach === undefined) return { ok: false, reason: "host control is unavailable" };
			const res = attach.reclaimControl(attach.localLinkId());
			return res.ok ? { ok: true } : { ok: false, reason: res.reason };
		},
	};
}

function taskPorts({
	terminalHost,
	getTaskBoard,
	editTaskBoard,
	userTasks,
	userTasksInbox,
}: OverlayLifecycleApplicationDeps) {
	return {
		...(terminalHost ? { terminalHost } : {}),
		...(getTaskBoard ? { getTaskBoard } : {}),
		...(editTaskBoard ? { editTaskBoard } : {}),
		...(userTasks ? { userTasks } : {}),
		...(userTasksInbox ? { userTasksInbox } : {}),
	};
}

export function createOverlayLifecycle(deps: OverlayLifecycleRuntimeDeps): OverlayLifecycleController {
	const {
		tui,
		footer,
		interactiveTickers,
		busNoticeSink,
		chatRenderer,
		notify,
		terminal,
		dispatchBoard,
		chatPanel,
		resetTranscript,
		io,
		readStructuredEntries,
		announceTaskMemorySeedOffer,
		setLastTurnSummary,
		seedToolCounts,
		keybindings,
		editor,
		showOverlayFrame = showPancodeOverlayFrame,
	} = deps;
	let overlayPermission: OverlayPermissionLifecycle | null = null;
	let overlayAskUser: OverlayAskUserLifecycle | null = null;
	/**
	 * The live permission card's body, held only while its dialog is on screen.
	 * The mutation text it can show lives here and nowhere else, so dropping the
	 * reference when the dialog closes drops the text with it.
	 */
	let permissionBody: PermissionOverlayBodyHandle | null = null;
	let approvalSteerFocused = false;
	/** The card a standing-grant review was opened on; `y` commits only while that card is still the one on screen. */
	let reviewedRequestId: string | undefined;
	const permissionSettle = createPermissionSettleWindow({
		now: deps.now ?? (() => performance.now()),
		requestRender: () => tui.requestRender(),
	});
	const isPermissionSettling = (): boolean =>
		overlayTransitions.state === "permission-confirm" && permissionSettle.settling();
	const inspectionHint = (): import("./permission-hint.js").PermissionInspectionHint => {
		if (permissionBody === null || !permissionBody.canInspect()) return "none";
		return permissionBody.isInspecting() ? "open" : "closed";
	};
	const overlayTransitions = createOverlayTransitions({
		stopDispatchBoardTicker: () => interactiveTickers.stopDispatchBoardTicker(),
		renderContextIsland: () => interactiveTickers.renderContextIsland(),
		renderTaskIsland: () => interactiveTickers.renderTaskIsland(),
		requestRender: () => tui.requestRender(),
		cancelPendingAskUser: () => overlayAskUser?.cancelPending() ?? false,
		finishAuth: (dismiss) => overlayAuth.finish(dismiss),
		onPermissionOverlayClosed: () => {
			permissionBody = null;
			approvalSteerFocused = false;
			reviewedRequestId = undefined;
			overlayPermission?.onPermissionOverlayClosed();
			deps.onOverlayClosed?.();
		},
		onOverlayClosed: () => {
			overlayPermission?.retryPending();
			deps.onOverlayClosed?.();
		},
		restorable: (state) => overlayRestorable(state, deps.app.chat),
	});
	const closeOverlay = overlayTransitions.close;
	let disposed = false;
	const isOverlayBusy = () =>
		disposed || overlayAskUser?.isWaiting() === true || overlayPermission?.cardOnScreen() !== null;
	const openTourOverlayState = createTourOpener(deps, overlayTransitions, isOverlayBusy);
	const openWhatsNewOverlayState = createWhatsNewOpener(deps, overlayTransitions, isOverlayBusy);

	const overlayAuth = createOverlayAuthLifecycle({
		tui,
		providers: deps.app.providers,
		...(deps.app.getSettings ? { getSettings: deps.app.getSettings } : {}),
		notify,
		refreshFooter: () => footer.refresh(),
		renderContextIsland: () => interactiveTickers.renderContextIsland(),
		renderTaskIsland: () => interactiveTickers.renderTaskIsland(),
		requestRender: () => tui.requestRender(),
		getOverlayState: () => overlayTransitions.state,
		setOverlayState: (state) => {
			overlayTransitions.state = state;
		},
		getOverlayHandle: () => overlayTransitions.handle,
		setOverlayHandle: (handle) => {
			overlayTransitions.handle = handle;
		},
		...(deps.openAuthDialog ? { openAuthDialog: deps.openAuthDialog } : {}),
	});

	overlayPermission = wirePermissionOverlay({
		app: deps.app,
		tui,
		busNoticeSink,
		chatRenderer,
		showOverlayFrame,
		overlayTransitions,
		closeOverlay,
		setPermissionBody: (body) => {
			permissionBody = body;
		},
		onPermissionSettleOpen: () => {
			// If the operator was mid-message when the card opened, start with focus in the steer so habitual Enter
			// sends the steer instead of allowing an unread call (#186).
			approvalSteerFocused = editor.getText().length > 0;
			permissionSettle.open();
		},
		isPermissionSettling,
		inspectionHint,
		...(deps.onToolResumed ? { onToolResumed: deps.onToolResumed } : {}),
		...(deps.onToolJudging ? { onToolJudging: deps.onToolJudging } : {}),
		...(deps.onOperatorParked ? { onOperatorParked: deps.onOperatorParked } : {}),
		...(deps.commandClipboard
			? { observeCommand: (command: string) => void deps.commandClipboard?.recordApproval(command) }
			: {}),
	});

	overlayAskUser = wireAskUserOverlay({
		tui,
		busNoticeSink,
		interactiveTickers,
		overlayTransitions,
		...(deps.app.getSettings ? { getSettings: deps.app.getSettings } : {}),
		...(deps.app.registerAskUserHandler ? { registerAskUserHandler: deps.app.registerAskUserHandler } : {}),
		...(deps.lastOperatorInputAt ? { lastOperatorInputAt: deps.lastOperatorInputAt } : {}),
		...(deps.onOperatorParked ? { onOperatorParked: deps.onOperatorParked } : {}),
		...(deps.onAskUserRoundOpened ? { onAskUserRoundOpened: deps.onAskUserRoundOpened } : {}),
		...(deps.onAskUserRoundClosed ? { onAskUserRoundClosed: deps.onAskUserRoundClosed } : {}),
		...(deps.openAskUserOverlay ? { openAskUserOverlay: deps.openAskUserOverlay } : {}),
		...localAskUserControlCallbacks(deps.app.chat, () => overlayAskUser),
	});

	const overlayModelSelectors = createOverlayModelSelectors({
		tui,
		transitions: overlayTransitions,
		providers: deps.app.providers,
		bus: deps.app.bus,
		refreshFooter: () => footer.refresh(),
		notify,
		closeOverlay,
		...(deps.app.getSettings ? { getSettings: deps.app.getSettings } : {}),
		...(deps.app.writeSettings ? { writeSettings: deps.app.writeSettings } : {}),
		...(deps.app.commitSetting ? { commitSetting: deps.app.commitSetting } : {}),
		...(deps.app.commitSettings ? { commitSettings: deps.app.commitSettings } : {}),
		...(deps.app.settingOrigin ? { settingOrigin: deps.app.settingOrigin } : {}),
		...(deps.app.onSelectModel ? { onSelectModel: deps.app.onSelectModel } : {}),
		isTurnInFlight: () => deps.app.chat.isStreaming(),
		historyTokens: () => {
			const usage = deps.app.chat.contextUsage();
			return usage.breakdown && usage.breakdown.messageTokens <= 0 ? null : usage.tokens;
		},
		...(deps.app.chat.routeLeavesCache
			? { routeLeavesCache: (route) => deps.app.chat.routeLeavesCache?.(route) ?? false }
			: {}),
		...(deps.app.chat.routeMoveWait ? { routeMoveWait: () => deps.app.chat.routeMoveWait?.() ?? "idle" } : {}),
		...(deps.app.chat.routeMoveFit
			? { routeMoveFit: (route) => deps.app.chat.routeMoveFit?.(route) ?? { kind: "fits" } }
			: {}),
		...(deps.app.chat.moveWaitingRequest
			? { moveWaitingRequest: () => deps.app.chat.moveWaitingRequest?.() ?? { kind: "idle" } }
			: {}),
		...(deps.app.onSetThinkingLevel ? { onSetThinkingLevel: deps.app.onSetThinkingLevel } : {}),
		...(deps.app.getFleetHosts ? { getFleetHosts: deps.app.getFleetHosts } : {}),
		...(deps.app.getRouteBreakers ? { getRouteBreakers: deps.app.getRouteBreakers } : {}),
		...(deps.app.agents ? { getRouteAgents: routeAgentsFor(deps.app.agents) } : {}),
		connectConnection: (connectionId, options) => overlayAuth.openConnectFlow(connectionId, options),
		...(deps.app.interop ? { getInteropProposals: interopProposalsFor(deps.app.interop) } : {}),
		...(deps.openModelOverlay ? { openModelOverlay: deps.openModelOverlay } : {}),
		...(deps.openModelScopeOverlay ? { openModelScopeOverlay: deps.openModelScopeOverlay } : {}),
		...(deps.openSettingsOverlay ? { openSettingsOverlay: deps.openSettingsOverlay } : {}),
		checkSetup: () => {
			dispatchSlashCommand({ kind: "doctor", deep: false }, deps.getSlashContext());
		},
		...(deps.suspendTerminal ? { suspendTerminal: deps.suspendTerminal } : {}),
	});

	const overlayResourceOpeners = createOverlayResourceOpeners({
		tui,
		transitions: overlayTransitions,
		keybindings,
		editor,
		getSlashContext: deps.getSlashContext,
		...(deps.app.resources ? { resources: deps.app.resources } : {}),
		closeOverlay,
		...(deps.commandHidden ? { commandHidden: deps.commandHidden } : {}),
		...(deps.openHelpOverlay ? { openHelpOverlay: deps.openHelpOverlay } : {}),
		...(deps.openSkillsHub ? { openSkillsHub: deps.openSkillsHub } : {}),
		...(deps.openExtensionsOverlay ? { openExtensionsOverlay: deps.openExtensionsOverlay } : {}),
		...(deps.openInteropOverlay ? { openInteropOverlay: deps.openInteropOverlay } : {}),
	});

	const overlaySessions = createOverlaySessionLifecycle({
		tui,
		transitions: overlayTransitions,
		...(deps.app.session ? { session: deps.app.session } : {}),
		chat: deps.app.chat,
		chatPanel,
		resetTranscript,
		readStructuredEntries,
		getSlashNotice: () => deps.getSlashContext().notice,
		...(deps.app.onResumeSession ? { onResumeSession: deps.app.onResumeSession } : {}),
		...(deps.app.onForkSession ? { onForkSession: deps.app.onForkSession } : {}),
		...(deps.app.onNewSession ? { onNewSession: deps.app.onNewSession } : {}),
		...(deps.goalRows ? { goalRows: deps.goalRows } : {}),
		...(deps.app.getDecisionBoard ? { getDecisionBoard: deps.app.getDecisionBoard } : {}),
		...(deps.app.absorbFlow ? { absorbFlow: deps.app.absorbFlow } : {}),
		terminal: deps.terminal,
		suspendTerminal: deps.suspendTerminal,
		announceTaskMemorySeedOffer,
		sessionUsage: deps.app.telemetry,
		...(setLastTurnSummary ? { setLastTurnSummary } : {}),
		...(seedToolCounts ? { seedToolCounts } : {}),
		refreshFooter: () => footer.refresh(),
		requestRender: () => tui.requestRender(),
		stderr: (text) => io.stderr(text),
		notify,
		...(deps.openSessionOverlay ? { openSessionOverlay: deps.openSessionOverlay } : {}),
		...(deps.openTreeOverlay ? { openTreeOverlay: deps.openTreeOverlay } : {}),
		...(deps.openMessagePickerOverlay ? { openMessagePickerOverlay: deps.openMessagePickerOverlay } : {}),
		...(deps.openCwdFallbackOverlay ? { openCwdFallbackOverlay: deps.openCwdFallbackOverlay } : {}),
	});

	const scheduling = deps.app.scheduling;
	const overlayGeneralOpeners = createOverlayGeneralOpeners({
		readTranscript: () => chatPanel.inspectionArtifacts(),
		tui,
		transitions: overlayTransitions,
		telemetry: deps.app.telemetry,
		systemOne: () => deps.app.systemOne,
		systemOneControl: () => deps.app.systemOneControl,
		...(deps.getDispatchRows ? { getDispatchRows: deps.getDispatchRows } : {}),
		...(deps.app.getSessionId ? { getSessionId: deps.app.getSessionId } : {}),
		getContextLedger: () => deps.app.chat.contextLedger(),
		contextChat: deps.app.chat,
		bus: deps.app.bus,
		...(deps.app.onContextClear ? { onContextClear: (options) => deps.app.onContextClear?.(options, deps.io) } : {}),
		stderr: (text) => io.stderr(text),
		stdout: (text) => io.stdout(text),
		appendBlock: (render) => {
			chatPanel.appendReplayBlock(render);
			tui.requestRender();
		},
		refreshFooter: () => footer.refresh(),
		toggleFooter: () => footer.toggleExpanded(),
		...(deps.dismissNotification ? { dismissNotification: deps.dismissNotification } : {}),
		getSlashNotice: () => deps.getSlashContext().notice,
		renderTaskIsland: () => interactiveTickers.renderTaskIsland(),
		requestRender: () => tui.requestRender(),
		...taskPorts(deps.app),
		...(deps.app.getDecisionBoard ? { getDecisionBoard: deps.app.getDecisionBoard } : {}),
		...(deps.app.sessionFlowRestricted ? { sessionFlowRestricted: deps.app.sessionFlowRestricted } : {}),
		...(footer.decisionHistory === undefined ? {} : { decisionHistory: footer.decisionHistory }),
		...(deps.app.supersedeDecision ? { supersedeDecision: deps.app.supersedeDecision } : {}),
		submitChat: (text) => deps.getSlashContext().submitChat(text),
		...(deps.app.getTaskMemoryStatus ? { getTaskMemoryStatus: deps.app.getTaskMemoryStatus } : {}),
		dataDir: deps.app.dataDir,
		notify,
		dispatch: deps.app.dispatch,
		stateDir: deps.app.stateDir,
		getSessionMeta: () => deps.app.session?.current() ?? null,
		...(deps.app.session ? { listSessions: () => deps.app.session?.history() ?? [] } : {}),
		...(deps.app.readSessionEntries ? { readSessionEntries: deps.app.readSessionEntries } : {}),
		...(deps.app.getSettings ? { getSettings: deps.app.getSettings } : {}),
		terminal,
		dispatchBoard,
		startDispatchBoardTicker: () => interactiveTickers.startDispatchBoardTicker(),
		closeOverlay,
		showOverlayFrame,
		...queueNavigatorDeps(deps),
		...(deps.openUsageOverlay ? { openUsageOverlay: deps.openUsageOverlay } : {}),
		...(deps.openContextOverlay ? { openContextOverlay: deps.openContextOverlay } : {}),
		...(deps.openContextResetOverlay ? { openContextResetOverlay: deps.openContextResetOverlay } : {}),
		...(deps.openTasksOverlay ? { openTasksOverlay: deps.openTasksOverlay } : {}),
		...(deps.openDecisionsOverlay ? { openDecisionsOverlay: deps.openDecisionsOverlay } : {}),
		...(deps.openMemoryOverlay ? { openMemoryOverlay: deps.openMemoryOverlay } : {}),
		...(deps.openViewOverlay ? { openViewOverlay: deps.openViewOverlay } : {}),
		askSideQuestion: (question, options) => deps.app.chat.askSideQuestion(question, options),
		draftCandidates: (request, count, options) => deps.app.chat.draftCandidates(request, count, options),
		composer: editor,
		...(deps.app.agents ? { agents: deps.app.agents } : {}),
		...(scheduling ? { getBudgetPreflight: () => scheduling.preflight() } : {}),
		isTurnInFlight: () => deps.app.chat.isStreaming(),
		standingTurnConstraints: () => deps.app.chat.toolLimits?.(),
		...(deps.setFleetRunPhase ? { setFleetRunPhase: deps.setFleetRunPhase } : {}),
		...(deps.fleetPlans ? { fleetPlans: deps.fleetPlans } : {}),
		...(deps.app.fleetRuns ? { fleetRuns: deps.app.fleetRuns } : {}),
		...(deps.captureSidebarRailFocusRelease
			? { captureSidebarRailFocusRelease: deps.captureSidebarRailFocusRelease }
			: {}),
		providers: deps.app.providers,
	});

	const withReportHost = createLazyReportHost(deps, overlayTransitions);

	const askTransient = overlayAskUser.transientHandler;
	return {
		getState: () => overlayTransitions.state,
		closeOverlay,
		finishAuthOverlay: overlayAuth.finish,
		openAskUserOverlayState: overlayAskUser.handler,
		openTransientAskUserOverlayState: askTransient,
		closeAskUserSession: overlayAskUser.close,
		isAskUserWaiting: overlayAskUser.isWaiting,
		resetAskUserCancellation: overlayAskUser.resetCancellation,
		refreshSettingsOverlay: overlayModelSelectors.refreshSettingsOverlay,
		openUsageOverlayState: overlayGeneralOpeners.openUsage,
		openContextViewOverlayState: overlayGeneralOpeners.openContextView,
		openContextResetOverlayState: overlayGeneralOpeners.openContextReset,
		openThinkingLevelOverlayState: overlayGeneralOpeners.openThinkingLevel,
		toggleFooterDashboardState: overlayGeneralOpeners.toggleFooter,
		openTasksOverlayState: overlayGeneralOpeners.openTasks,
		openDecisionsOverlayState: overlayGeneralOpeners.openDecisions,
		openMemoryOverlayState: overlayGeneralOpeners.openMemory,
		openRewindOverlayState: overlayGeneralOpeners.openRewind,
		openBoardOverlayState: overlayGeneralOpeners.openBoard,
		openViewOverlayState: overlayGeneralOpeners.openView,
		openSideQuestionOverlayState: overlayGeneralOpeners.openSideQuestion,
		openDraftOverlayState: overlayGeneralOpeners.openDraft,
		openPromptPreviewOverlayState: overlayGeneralOpeners.openPromptPreview,
		openPromptTemplateOverlayState: overlayGeneralOpeners.openPromptTemplate,
		startFleetRunState: overlayGeneralOpeners.startFleetRun,
		startHandoffState: overlaySessions.startHandoff,
		openReportState: (request, options) => withReportHost((host) => host.open(request, options), options?.onUnavailable),
		showReportStatusState: () => withReportHost((host) => host.status()),
		forgetReportState: (id) => withReportHost((host) => host.forget(id)),
		openModelOverlayState: overlayModelSelectors.openModelOverlayState,
		applyModelSessionState: overlayModelSelectors.applyModelSessionState,
		openRoutesOverlayState: overlayModelSelectors.openRoutesOverlayState,
		openSettingsOverlayState: overlayModelSelectors.openSettingsOverlayState,
		openResumeOverlayState: overlaySessions.openResume,
		probeBootResumeCwdState: overlaySessions.probeBootResumeCwd,
		openTreeOverlayState: overlaySessions.openTree,
		openMessagePickerOverlayState: overlaySessions.openMessagePicker,
		openHelpOverlayState: overlayResourceOpeners.openHelpOverlayState,
		openTourOverlayState,
		openWhatsNewOverlayState,
		openSkillsHubState: overlayResourceOpeners.openSkillsHubState,
		openExtensionsOverlayState: overlayResourceOpeners.openExtensionsOverlayState,
		openExtensionViewPanelState: overlayResourceOpeners.openExtensionViewPanelState,
		openInteropOverlayState: overlayResourceOpeners.openInteropOverlayState,
		openProjectTrustState: overlayResourceOpeners.openProjectTrustState,
		toggleDispatchBoardOverlay: overlayGeneralOpeners.toggleDispatchBoard,
		openCollectivesOverlayState: overlayGeneralOpeners.openCollectives,
		openArenaOverlayState: overlayGeneralOpeners.openArena,
		openCampaignOverlayState: overlayGeneralOpeners.openCampaign,
		openResearchOverlayState: overlayGeneralOpeners.openResearch,
		openQueueNavigatorState: overlayGeneralOpeners.openQueueNavigator,
		openPanesManagerOverlayState: overlayGeneralOpeners.openPanesManager,
		// The router and the leader menu's session-allow item hold Enter and the session grant while the card settles and
		// while its choices are scrolled out of view (7.4, 225); the card's own dimmed-allow row reads only the settle window.
		isPermissionSettling: () => isPermissionSettling() || permissionBody?.choicesOutOfView() === true,
		isSteeringApproval: () => overlayTransitions.state === "permission-confirm" && approvalSteerFocused,
		setApprovalSteerFocused: (focused) => {
			approvalSteerFocused = focused && overlayTransitions.state === "permission-confirm";
		},
		approvalSteerTarget: () =>
			overlayTransitions.state === "permission-confirm" ? (overlayPermission?.cardOnScreen()?.origin ?? null) : null,
		// The card's primary answer. On a standing grant it opens the review instead, and repeating it there does
		// nothing: only the review's own `y` commits (keys spec row A).
		confirmPermission: () => {
			const body = permissionBody;
			if (body?.reviewsStandingGrant() === true) {
				if (!body.isReviewing() && body.openReview()) reviewedRequestId = overlayPermission?.cardOnScreen()?.requestId;
				tui.requestRender();
				return;
			}
			overlayPermission?.confirm();
			footer.refresh();
			tui.requestRender();
		},
		isReviewingPermission: () => permissionBody?.isReviewing() ?? false,
		confirmReviewedPermission: () => {
			// Revalidated at commit: the same card, its review drawn, and no settle or out-of-view hold.
			const body = permissionBody;
			if (
				body === null ||
				!body.reviewReady() ||
				isPermissionSettling() ||
				reviewedRequestId === undefined ||
				overlayPermission?.cardOnScreen()?.requestId !== reviewedRequestId
			)
				return;
			reviewedRequestId = undefined;
			overlayPermission?.confirm();
			footer.refresh();
			tui.requestRender();
		},
		reviewAutonomyRaise: (raise) => reviewAutonomyRaise(raise, deps.app.getSettings?.(), askTransient, notify),
		canConfirmPermissionForSession: () => overlayPermission?.canConfirmForSession() ?? false,
		// The menu row names the exact scope it grants, never a generic "allow" (keys spec row P).
		permissionSessionScopeLabel: () => overlayPermission?.cardOnScreen()?.escapeScope?.label ?? "Allow for this session",
		confirmPermissionForSession: () => {
			overlayPermission?.confirmForSession();
			footer.refresh();
			tui.requestRender();
		},
		cancelPermission: () => {
			// Backing out of a review returns to the intact card; it is not a denial.
			if (permissionBody?.isReviewing() === true) {
				permissionBody.closeReview();
				reviewedRequestId = undefined;
				tui.requestRender();
				return;
			}
			overlayPermission?.cancel();
			footer.refresh();
			tui.requestRender();
		},
		permissionCards: () =>
			permissionCardsPort(overlayPermission, () => {
				footer.refresh();
				tui.requestRender();
			}),
		askUserQuestions: () =>
			askUserQuestionsPort(overlayAskUser, () => {
				footer.refresh();
				tui.requestRender();
			}),
		retryPendingPermission: () => {
			if (overlayTransitions.state !== "closed" || !deps.app.toolRegistry?.hasParkedCalls()) return false;
			overlayPermission?.retryPending();
			return true;
		},
		stopTurnFromPermission: () => {
			overlayPermission?.stopTurn();
			footer.refresh();
			tui.requestRender();
		},
		noteOperatorPresence: () => {
			overlayPermission?.notePresence();
			if (overlayTransitions.state === "ask-user") overlayAskUser?.notePresence();
		},
		canInspectMutation: () => permissionBody?.canInspect() ?? false,
		isInspectingMutation: () => permissionBody?.isInspecting() ?? false,
		toggleMutationInspection: () => {
			permissionBody?.toggleInspect();
			tui.requestRender();
		},
		scrollMutationInspection: (delta) => {
			permissionBody?.scrollInspect(delta);
			tui.requestRender();
		},
		canCopyPermissionCommand: () => permissionBody?.canCopyCommand() ?? false,
		copyPermissionCommand: () => {
			const currentBody = permissionBody;
			const command = currentBody?.copyableCommand() ?? null;
			if (currentBody === null || command === null || deps.commandClipboard === undefined) return;
			void deps.commandClipboard.copy(command, {
				onStatus: (message) => {
					if (permissionBody !== currentBody) return;
					currentBody.setCopyStatus(message);
					tui.requestRender();
				},
			});
		},
		togglePermissionTerms: () => {
			permissionBody?.toggleTerms();
			tui.requestRender();
		},
		isShowingPermissionTerms: () => permissionBody?.isShowingTerms() ?? false,
		scrollPermissionCard: (delta) => {
			const consumed = permissionBody?.scrollCard(delta) ?? false;
			if (consumed) tui.requestRender();
			return consumed;
		},
		cancelAskUser: overlayAskUser.cancel,
		dispose: () => {
			disposed = true;
			overlayAuth.finish(true);
			overlayAskUser?.dispose();
			overlayPermission?.dispose();
			overlayModelSelectors.dispose();
			overlayTransitions.dispose?.();
			overlayGeneralOpeners.dispose?.();
			permissionSettle.dispose();
		},
	};
}
