// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's projection stage: the chat event projection, the tool registry and
 * interop surface, submit expansions, the arcade egg and the interactive restart.
 */

import { GLYPH } from "../../core/glyphs.js";
import { scheduleHarnessFeature } from "../../core/harness-profile.js";
import { firePendingModelRestart } from "../../core/restart-request.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { openDetachedBatchViews } from "../../domains/dispatch/nudges/dispatch-nudge.js";
import type { NextPromptSuggestionInput } from "../../domains/memory/index.js";
import { isArcadeTrigger } from "../../domains/session/easter-eggs.js";
import { filterEntriesToActivePath, type SessionEntry } from "../../domains/session/index.js";
import type { ChatLoopEvent } from "../../session-control/chat-loop.js";
import { ARCADE_PAUSED_NOTICE, openArcadeOverlay } from "../arcade-overlay.js";
import { appendNotice } from "../command-output.js";
import { dockTop } from "../dock.js";
import { expandInteractiveSubmitAsync, type InteractiveSubmitExpansion } from "../interactive-deps.js";
import { createInteractiveEventProjection } from "../interactive-event-projection.js";
import { createInteractiveRestart, interactiveRestartBusyReason } from "../interactive-restart.js";
import { formatPlatformKeybindingNotice } from "../keybinding-manager.js";
import { interopOverlaySurface } from "../overlays/interop.js";
import type { ApplicationScope } from "./scope.js";

const MAX_SUGGESTION_USER_CHARS = 1_200;
const MAX_SUGGESTION_ASSISTANT_CHARS = 1_600;

function isNonOperatorUserPayload(payload: Record<string, unknown>): boolean {
	if (payload.synthetic === true || payload.automated === true) return true;
	if (typeof payload.origin === "string" && payload.origin.trim().length > 0) return true;
	if (payload.mail !== undefined) return true;
	if (typeof payload.source === "string" && payload.source !== "operator" && payload.source !== "user") return true;
	return false;
}

function isPrivateOrMailFraming(text: string): boolean {
	const trimmed = text.trimStart();
	return (
		trimmed.startsWith("<system-reminder>") ||
		trimmed.startsWith("<agent-mail") ||
		trimmed.startsWith("[Operator messages queued") ||
		trimmed.startsWith("[mail")
	);
}

function extractPlainTextBlocks(content: unknown, filterFraming: boolean): string {
	if (typeof content === "string") {
		if (filterFraming && isPrivateOrMailFraming(content)) return "";
		return content.trim();
	}
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		const record = block as { type?: unknown; text?: unknown };
		if (record.type !== "text" || typeof record.text !== "string") continue;
		if (filterFraming && isPrivateOrMailFraming(record.text)) continue;
		const trimmed = record.text.trim();
		if (trimmed.length > 0) parts.push(trimmed);
	}
	return parts.join("\n").trim();
}

function extractNonFramedText(value: unknown): string {
	if (typeof value !== "string") return "";
	const trimmed = value.trim();
	if (trimmed.length === 0 || isPrivateOrMailFraming(trimmed)) return "";
	return trimmed;
}

function extractSanitizedSuggestionInput(
	entries: ReadonlyArray<SessionEntry>,
	leafId: string | null,
): NextPromptSuggestionInput | null {
	const active = filterEntriesToActivePath(entries, leafId ?? undefined);
	let lastUserPrompt = "";
	let lastAssistantSummary = "";
	for (let i = active.length - 1; i >= 0; i -= 1) {
		const entry = active[i];
		if (entry?.kind !== "message") continue;
		const payload =
			typeof entry.payload === "object" && entry.payload !== null && !Array.isArray(entry.payload)
				? (entry.payload as Record<string, unknown>)
				: null;
		if (payload === null) continue;
		if (entry.role === "assistant" && lastAssistantSummary.length === 0) {
			const contentText = extractPlainTextBlocks(payload.content, false);
			const text = contentText || (typeof payload.text === "string" ? payload.text.trim() : "");
			if (text.length > 0) lastAssistantSummary = text.slice(0, MAX_SUGGESTION_ASSISTANT_CHARS);
		} else if (entry.role === "user" && lastUserPrompt.length === 0) {
			if (isNonOperatorUserPayload(payload)) return null;
			const display =
				typeof payload.display === "object" && payload.display !== null
					? (payload.display as { text?: unknown }).text
					: undefined;
			const text =
				extractNonFramedText(payload.operatorText) ||
				extractNonFramedText(display) ||
				extractPlainTextBlocks(payload.content, true) ||
				extractNonFramedText(payload.text);
			if (text.length > 0) lastUserPrompt = text.slice(0, MAX_SUGGESTION_USER_CHARS);
		}
		if (lastUserPrompt.length > 0 && lastAssistantSummary.length > 0) break;
	}
	if (lastUserPrompt.length === 0 || lastAssistantSummary.length === 0) return null;
	return { lastUserPrompt, lastAssistantSummary };
}

export function createAppProjection(scope: ApplicationScope) {
	const {
		deps,
		terminal,
		tui,
		exitSummary,
		sessionTranscript,
		sessionFile,
		recordChatEventIngress,
		refreshLiveWorkspaceGit,
	} = scope;
	const { operatorExtensions, turnObservations, devSession } = scope.appExtensions;
	/** Whether a run is live: only a steer it delivers between `agent_start` and `agent_end` is a committed turn. */
	let inRun = false;
	/** Active turn metadata for `#55` next-prompt suggestions. */
	let activeSuggestionTurn: { turnId: string | null; synthetic: boolean; aborted: boolean } | null = null;
	/** Monotonic generation invalidating deferred `#55` suggestion triggers across new turns, aborts, session changes, and dispose. */
	let suggestionSettleGeneration = 0;
	const invalidatePendingSuggestionSettle = (): void => {
		suggestionSettleGeneration += 1;
	};
	const stopSuggestionSessionWatchers = (["session.reattached", "session.parked", "session.turn_switched"] as const)
		.map((channel) =>
			deps.bus?.subscribe?.(channel, () => {
				activeSuggestionTurn = null;
				invalidatePendingSuggestionSettle();
			}),
		)
		.filter((stop): stop is () => void => typeof stop === "function");
	/**
	 * Every committed turn is observed here, from the engine's own events, whatever started it: `agent_start` fires only
	 * after the turn's user row is on the ledger, so a refused preflight or a capture-only statement never counts; its
	 * `synthetic` flag (from `requestContinuation`) excludes synthetic continuations directly without guessing from
	 * rendered text, and its `turnId` counts recovery re-prompts once and is recorded before later ingress listeners
	 * (such as `--session-file`) can snapshot the ledger. A steer the live run delivers counts on its `queued_user_turn`;
	 * one before any run started is a stranded resubmit that counts at its own `agent_start`. The ledger is recounted at
	 * turn boundaries, never on a repaint.
	 */
	const observeCommittedTurn = (event: ChatLoopEvent): void => {
		if (event.type === "agent_start") {
			inRun = true;
			invalidatePendingSuggestionSettle();
			const start = event as { turnId?: unknown; synthetic?: unknown };
			const turnId = typeof start.turnId === "string" && start.turnId.trim().length > 0 ? start.turnId : null;
			activeSuggestionTurn = {
				turnId,
				synthetic: start.synthetic === true,
				aborted: false,
			};
			scope.suggestionController?.onTurnStart();
			if (start.synthetic !== true) {
				sessionTranscript.recordCommittedTurn(turnId ?? undefined);
			}
			sessionTranscript.refreshTurnCount();
		} else if (event.type === "queued_user_turn") {
			if (inRun && event.kind !== "interrupt") sessionTranscript.recordCommittedTurn();
		} else if (event.type === "message_start" && event.message.role === "assistant") {
			sessionTranscript.refreshTurnCount();
		} else if (event.type === "agent_end") {
			inRun = false;
			sessionTranscript.refreshTurnCount();
		}
	};
	const {
		projectTrust,
		keybindings,
		editor,
		notify,
		statusController,
		presentation,
		chatRenderer,
		followUpQueuePanel,
		agentProgress,
		desktopNotifications,
		staleBuildNotice,
		footer,
		notifications,
		busNoticeSink,
	} = scope.appPresentation;
	const platformWarnings = process.stdin.isTTY ? keybindings.platformWarnings() : [];
	const initialNotices = [
		...(deps.initialNotices ?? []),
		...(platformWarnings.length > 0 ? [formatPlatformKeybindingNotice(platformWarnings)] : []),
	];
	const rawEventProjection = createInteractiveEventProjection({
		heldQueueNotice: (count) =>
			// One transcript row at 80 columns: the keys are why it is there.
			`${count} queued message${count === 1 ? "" : "s"} held, not sent ${GLYPH.sep} ${keybindings.actionLabel("pancode.message.interrupt")} sends ${GLYPH.sep} ${keybindings.actionLabel("pancode.queue.open")} then a restores`,
		restoreDroppedQueue: (texts) => {
			const current = editor.getExpandedText();
			editor.setLiteralText([texts.join("\n\n"), current].filter((part) => part.trim().length > 0).join("\n\n"));
			notify(
				"info",
				`${texts.length === 1 ? "1 message" : `${texts.length} messages`} queued behind the old session ${texts.length === 1 ? "was" : "were"} put back in the editor`,
				"session:queue",
			);
		},
		isReloadReporting: () => deps.reloadClasses?.active === true,
		bus: deps.bus,
		chat: deps.chat,
		status: statusController,
		...(initialNotices.length > 0 ? { initialNotices } : {}),
		...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
		getSessionId: () => deps.chat.getSessionId(),
		getTerminalColumns: () => terminal.columns,
		onChatEventIngress: (event) => {
			observeCommittedTurn(event);
			turnObservations?.chatEvent(event);
			exitSummary.observeChat(event);
			sessionFile?.observeChat(event);
			const ingress = recordChatEventIngress(event);
			presentation.recordChatEvent(event);
			return ingress;
		},
		applyChatEvent: chatRenderer.applyEvent,
		setFollowUpMessages: (messages) => {
			followUpQueuePanel.setMessages(messages);
			// A navigator on screen stays open when the run drains the queue under it and
			// says so, because closing it handed the next key, meant for a message, to the
			// composer. One drained behind an approval card is put away when the card closes
			// (`restorable` in the overlay lifecycle).
		},
		isAskUserWaiting: () => scope.overlayLifecycle.isAskUserWaiting(),
		closeAskUserSession: () => scope.overlayLifecycle.closeAskUserSession(),
		resetAskUserCancellation: () => scope.overlayLifecycle.resetAskUserCancellation(),
		recordToolStart: (toolName, toolCallId) => {
			presentation.recordToolStart(toolCallId, toolName);
			turnObservations?.toolStart(toolCallId);
		},
		recordToolEnd: (toolName, toolCallId, isError, truncated, settledAsSteps) => {
			presentation.recordToolEnd({ toolCallId, isError, truncated, ...(settledAsSteps ? { settledAsSteps } : {}) });
			turnObservations?.toolEnd(toolName, toolCallId, isError);
		},
		setLastTurnSummary: (summary) => presentation.setLastTurnSummary(summary),
		startTerminalProgress: () => agentProgress.start(),
		stopTerminalProgress: () => agentProgress.stop(),
		onTurnAborted: () => {
			invalidatePendingSuggestionSettle();
			if (activeSuggestionTurn !== null) activeSuggestionTurn.aborted = true;
			scope.suggestionController?.onTurnAborted();
		},
		onTurnEnded: () => {
			const stopReason = statusController.current().summary?.stopReason;
			desktopNotifications.turnEnded(stopReason);
			scope.detachedBatchWake.poke();
			devSession?.poke();
			staleBuildNotice();
			firePendingModelRestart();
			const finishedTurn = activeSuggestionTurn;
			activeSuggestionTurn = null;
			const suggestions = scope.suggestionController;
			if (
				suggestions === null ||
				finishedTurn === null ||
				finishedTurn.synthetic ||
				finishedTurn.aborted ||
				finishedTurn.turnId === null ||
				stopReason === "error" ||
				stopReason === "aborted"
			) {
				return;
			}
			const expectedSessionId = deps.session?.current()?.id ?? deps.getSessionId?.() ?? "";
			if (expectedSessionId.length === 0) return;
			const generation = ++suggestionSettleGeneration;
			const turnId = finishedTurn.turnId;
			const triggerAfterSettle = (): void => {
				if (generation !== suggestionSettleGeneration) return;
				const settledStopReason = statusController.current().summary?.stopReason;
				if (settledStopReason === "error" || settledStopReason === "aborted") return;
				const currentSessionId = deps.session?.current()?.id ?? deps.getSessionId?.() ?? "";
				if (currentSessionId.length === 0 || currentSessionId !== expectedSessionId) return;
				try {
					const entries = sessionTranscript.readStructuredEntries(currentSessionId);
					const input = extractSanitizedSuggestionInput(entries, deps.session?.leafId?.() ?? null);
					if (input !== null) {
						suggestions.onTurnCompleted({
							sessionId: currentSessionId,
							turnId,
							input,
						});
					}
				} catch {
					// Best effort: unreadable session history never blocks turn settlement.
				}
			};
			if (deps.chat.turnPhase().kind !== "idle") {
				void deps.chat.whenSettled().then(triggerAfterSettle, () => {});
			} else {
				triggerAfterSettle();
			}
		},
		refreshLiveWorkspaceGit: (force) => void refreshLiveWorkspaceGit(force),
		refreshFooter: () => {
			presentation.announceSettingChanges();
			footer.refresh();
		},
		requestRender: () => tui.requestRender(),
		notify,
		dismissNotification: (key) => notifications.dismiss(key),
		supersedeWorkNotifications: () => notifications.supersede("work"),
		appendTranscriptNotice: (level, text, source) => appendNotice(level, text, busNoticeSink, source),
		refreshSettingsOverlay: () => scope.overlayLifecycle.refreshSettingsOverlay(),
		onConfigHotReload: (settings) => {
			// Read the effective view so an unrelated hot reload keeps any session-scoped keybinding override.
			const effective = deps.getSettings?.() ?? settings;
			tui.frameClock.setRate(effective.interface.frameRate);
			keybindings.reload(effective.interface.keybindings ?? {});
			scope.suggestionController?.onContextOrSettingsChange();
			presentation.announceSettingChanges();
			footer.refresh();
			tui.requestRender();
			chatRenderer.setSmoothStreamingMode(effective.interface.smoothStreaming);
		},
	});
	const disposePrimary = (): void => {
		activeSuggestionTurn = null;
		invalidatePendingSuggestionSettle();
		rawEventProjection.disposePrimary();
	};
	const disposeRemaining = (): void => {
		activeSuggestionTurn = null;
		invalidatePendingSuggestionSettle();
		for (const stop of stopSuggestionSessionWatchers.splice(0)) stop();
		rawEventProjection.disposeRemaining();
	};
	const eventProjection = {
		disposePrimary,
		disposeRemaining,
		dispose(): void {
			disposePrimary();
			disposeRemaining();
		},
	};
	// The overlay reads the report this process already produced at boot; it
	// never probes on a keystroke.
	const interop = deps.interop;
	// `/council` reaches execution only through the tool registry, so the
	// approval overlay this application already installs on it is the same one an
	// operator-typed council parks.
	const toolRegistry = deps.toolRegistry;
	const interopSurface = interop ? interopOverlaySurface(interop, (level, text) => notify(level, text)) : null;
	// What the operator uses themselves retires the matching tip.
	// A host that passes no settings reader records nothing.
	// The profile write is synchronous and durable, and it runs on the Enter path of
	// any `@` or slash submit: it held the acknowledging frame 10 to 20 ms. The frame
	// goes out on the next tick, ahead of this immediate.
	const recordFeature = (feature: string): void => {
		if (deps.getSettings) scheduleHarnessFeature(feature);
	};
	// Every submit expansion in flight owns its controller, so a second submit
	// never orphans the first. A huge `@file.pdf` could otherwise hold Enter for
	// two 60 s poppler timeouts with no way out; Esc, Ctrl+C and shutdown abort
	// it, and the status line names the file while it is read.
	const submitExpansions = new Set<AbortController>();
	const SUBMIT_EXPANSION_STATUS = "submit:expanding";
	const expandSubmitCancellable = async (text: string): Promise<InteractiveSubmitExpansion> => {
		const controller = new AbortController();
		submitExpansions.add(controller);
		try {
			const expansion = await expandInteractiveSubmitAsync(text, deps.resources, process.cwd(), {
				signal: controller.signal,
				...(deps.mcpSubmit ? { mcp: deps.mcpSubmit } : {}),
				onExtract: (shortPath) =>
					notifications.add({
						level: "info",
						text: `Reading ${shortPath} ${GLYPH.sep} Esc cancels and keeps your message`,
						key: SUBMIT_EXPANSION_STATUS,
						ttlMs: 0,
					}),
			});
			// A cancel that lands after the last read still wins; the operator asked for nothing to be sent.
			controller.signal.throwIfAborted();
			return expansion;
		} finally {
			submitExpansions.delete(controller);
			if (submitExpansions.size === 0) notifications.dismiss(SUBMIT_EXPANSION_STATUS);
		}
	};
	// `/oracle`, `/council` and `/poll` wait on their workers outside any turn, so Esc and Ctrl+C stop them here.
	const stoppableCommands = new Set<AbortController>();
	const beginStoppable = (): { signal: AbortSignal; end(): void } => {
		const controller = new AbortController();
		stoppableCommands.add(controller);
		return { signal: controller.signal, end: () => void stoppableCommands.delete(controller) };
	};
	const openOperatorWaits = () => [...submitExpansions, ...stoppableCommands].filter((wait) => !wait.signal.aborted);
	const cancelOperatorWaits = (): boolean => {
		const waits = openOperatorWaits();
		for (const wait of waits) wait.abort();
		return waits.length > 0;
	};
	const arcadeNeedsOperator = (): boolean =>
		scope.overlayLifecycle?.getState() === "permission-confirm" || dockTop(tui)?.frame.dockAwaitingInput?.() === true;
	const noticeArcadePaused = (): void => {
		notifications.add({ level: "info", key: "arcade:paused", text: ARCADE_PAUSED_NOTICE, ttlMs: 6_000 });
	};
	const openArcadeEgg = (text: string): boolean => {
		if (!isArcadeTrigger(text) || scope.arcade?.isOpen()) return false;
		if (scope.arcade?.isPaused()) {
			if (!scope.arcade.resume())
				notifications.add({
					level: "info",
					key: "arcade:paused",
					text: "Ms. PanCode waits until PanCode's question is answered",
					ttlMs: 4_000,
				});
			return true;
		}
		scope.arcade = openArcadeOverlay(tui, {
			needsOperator: arcadeNeedsOperator,
			onPause: noticeArcadePaused,
			onClose: () => {
				scope.arcade = null;
			},
		});
		return true;
	};

	// `restart_session` asks for a restart during a turn; it runs once that turn has settled.
	const interactiveRestart = createInteractiveRestart({
		...(deps.session ? { session: deps.session } : {}),
		stateDir: deps.stateDir,
		saveWorkspace: () => operatorExtensions?.saveWorkspace(),
		busyReason: () =>
			interactiveRestartBusyReason({
				chat: deps.chat,
				dispatch: deps.dispatch,
				...(deps.jobs ? { jobs: deps.jobs } : {}),
				operator: operatorExtensions,
				editorBash: scope.editorSubmit.hasActiveEditorBash(),
				reloading: deps.reloadClasses?.active === true,
				shuttingDown: scope.shutdownArmed !== false || getTerminationCoordinator().getPhase() !== "idle",
			}),
		settle: () => deps.chat.whenSettled(),
		confirmFolder: projectTrust.confirmFolder,
		openBatchCount: () => openDetachedBatchViews(deps.dispatch).length,
		armHandoff: (target, cwd) => deps.armRestartHandoff?.(target, cwd),
		shutdown: () => scope.applicationController.shutdown(),
		notify,
		answer: (text) => appendNotice("info", text, busNoticeSink),
	});

	return {
		eventProjection,
		toolRegistry,
		interopSurface,
		recordFeature,
		expandSubmitCancellable,
		beginStoppable,
		openOperatorWaits,
		cancelOperatorWaits,
		noticeArcadePaused,
		openArcadeEgg,
		interactiveRestart,
	};
}
