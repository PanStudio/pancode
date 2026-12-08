// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's startup stage: operator extension subscriptions and maintenance, the
 * termination drain, the lease adopt, the report review and offer watcher, the idle worker-connection
 * preparation and the work that waits for the first painted frame.
 */

import { hydrateHarnessProfile } from "../../core/harness-profile.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { immediateSequence } from "../../core/timers.js";
import { TuiAltScreen } from "../../engine/tui.js";
import { subscribeExtensionObservations } from "../../tools/extension-observations.js";
import { warmTranscriptRender } from "../chat-panel.js";
import { appendNotice } from "../command-output.js";
import { projectShadowNotice } from "../project-shadow-notice.js";
import { REPORT_OFFER_AWAY_MS, REPORT_OFFER_NOTICE_KEY, REPORT_OFFER_TTL_MS } from "./overlays.js";
import type { ApplicationScope } from "./scope.js";

export function createAppStartup(scope: ApplicationScope) {
	const { deps, tui, terminal, shell, lease } = scope;
	const { updateAbort, armDeferredUpdate, operatorExtensions, devSession, workspaceSurfaces, ambientSurfaces } =
		scope.appExtensions;
	const { presentation, footer, notifications, notify, editor, yoloActivation, yaziBridge, busNoticeSink } =
		scope.appPresentation;
	const { editorSubmit } = scope.appEditor;
	const { openResumeOverlayState } = scope.appOverlays;
	const { mux } = scope.appPanes;
	const { undeliveredMessages } = scope.appInput;
	const operatorSubscriptions = operatorExtensions
		? (["session.started", "session.ended", "session.parked", "session.reattached", "session.turn_switched"] as const)
				.map((channel) =>
					deps.bus.subscribe(channel, () => operatorExtensions.invalidateContext(channel === "session.reattached")),
				)
				.concat(subscribeExtensionObservations(deps.bus, (observation) => operatorExtensions.observeV2(observation)))
		: [];
	scope.scheduleOperatorMaintenance = () => {
		clearTimeout(scope.operatorTimer);
		const delay = operatorExtensions?.maintenanceDelayMs;
		if (delay === undefined || delay === null) return;
		scope.operatorTimer = setTimeout(() => {
			operatorExtensions?.maintenance();
			scope.scheduleOperatorMaintenance();
		}, delay);
		scope.operatorTimer.unref();
	};
	getTerminationCoordinator().onDrain(
		async () => {
			clearTimeout(scope.operatorTimer);
			for (const unsubscribe of operatorSubscriptions) unsubscribe();
			deps.runtimeHooks?.bind(null);
			devSession?.dispose();
			await operatorExtensions?.dispose();
			workspaceSurfaces?.dispose();
			await ambientSurfaces?.dispose();
		},
		{ timeoutMs: 6500 },
	);
	if (lease) {
		const adopted = lease.adopt({
			root: presentation.root,
			editorChrome: presentation.editorChrome,
			admitSubmission: (submission) => editorSubmit.admitCapturedText(submission.rawText, lease.abortSignal),
			undeliveredMessages,
			notice: (text, key) => {
				notifications.add({ level: "warning", text, ...(key ? { key } : {}) });
				tui.requestRender();
			},
			onHydratedFrame: (frameId, interactivity) => {
				void hydrateHarnessProfile();
				deps.onHydratedFrameCommit?.(frameId, interactivity);
			},
		});
		if (!adopted) void scope.applicationController.shutdown();
	} else {
		void shell.nextCommittedFrame().then(() => {
			void hydrateHarnessProfile();
		});
	}

	const unregisterReportReview = registerReportDraftReview(scope);
	if (unregisterReportReview) getTerminationCoordinator().onDrain(unregisterReportReview);
	startReportOffers(scope);

	const startupAbort = new AbortController();
	// A startup that never reaches its reload must not park hook calls forever.
	startupAbort.signal.addEventListener("abort", () => scope.finishExtensionStartup(), { once: true });
	if (!operatorExtensions) scope.finishExtensionStartup();
	const startupWorkspace = process.cwd();
	const startupSession = deps.session?.current() ?? null;
	const prepareStartup = () => {
		const startupConfiguration = JSON.stringify(deps.getSettings?.());
		const isBusy = () =>
			startupAbort.signal.aborted ||
			process.cwd() !== startupWorkspace ||
			JSON.stringify(deps.getSettings?.()) !== startupConfiguration ||
			scope.overlayLifecycle.getState() !== "closed" ||
			editorSubmit.hasActiveEditorBash() ||
			(deps.session?.current()?.id ?? null) !== (startupSession?.id ?? null) ||
			editor.getText().length > 0 ||
			deps.chat.isStreaming() ||
			deps.chat.turnPreparation().phase !== "idle" ||
			deps.dispatch.snapshot().running.length > 0;
		if (isBusy()) return;
		void deps.interop?.detect({ cwd: startupWorkspace }).catch(() => {});
		const settings = deps.getSettings?.();
		if (settings)
			void import("../startup-background.js")
				.then(({ prepareWorkerConnections }) =>
					prepareWorkerConnections({
						settings,
						providers: deps.providers,
						signal: startupAbort.signal,
						isBusy,
						callJournal: (connectionId, runtimeId, pricedBy) => {
							const acquire = deps.telemetry.acquireTelemetrySession;
							if (!acquire) return undefined;
							return {
								origin: startupSession ?? null,
								acquire,
								role: "prewarm",
								connectionId,
								runtimeId,
								pricedBy,
							};
						},
					}),
				)
				.catch(() => {});
	};
	void shell.nextCommittedFrame().then((frame) => {
		if (startupAbort.signal.aborted) return;
		// One task per loop iteration, so a key typed after the first frame waits for one of them at most.
		const afterPaint = immediateSequence();
		// The startup reload starts operator extension runtimes and commits the
		// next extension and hook generation, walking every installed plugin
		// again. Boot already committed a paired generation from the same
		// inventory, so running it after the first committed frame only starts
		// runtimes one frame later and takes the walk off the path to that frame.
		// A shell that reports no frames still reloads.
		if (operatorExtensions)
			afterPaint(() => {
				if (startupAbort.signal.aborted) return;
				// Dev copies are taken before the startup reload lists packages.
				devSession?.start();
				void operatorExtensions.reload("startup").finally(scope.finishExtensionStartup);
			});
		if (deps.opensResumePicker)
			afterPaint(() => {
				if (!startupAbort.signal.aborted) openResumeOverlayState();
			});
		if (deps.startsResumed)
			afterPaint(() => {
				if (!startupAbort.signal.aborted) scope.overlayLifecycle.probeBootResumeCwdState();
			});
		if (frame === null) return;
		// Project agents and playbooks load without trust; a copy that replaces
		// the operator's or a built-in one by name is said once, after paint.
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			const shadows = projectShadowNotice(process.cwd());
			if (shadows !== null) notify("warning", shadows, "project-shadow");
		});
		// Read only the saved connection snapshot after paint; never probe for upgrade advice (#416).
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			void Promise.all([
				import("../../domains/providers/model-recency.js"),
				import("../../domains/providers/connection-model-cache.js"),
			])
				.then(([{ newerModelNotice }, { readConnectionModelSnapshot }]) => {
					if (startupAbort.signal.aborted) return;
					const settings = deps.getSettings?.();
					const model = settings?.chat.model;
					const connection = settings?.connections.find((entry) => entry.id === settings.chat.connection);
					if (!model || !connection) return;
					const snapshot = readConnectionModelSnapshot(connection);
					if (!snapshot) return;
					const notice = newerModelNotice(connection.id, model, snapshot.models, snapshot.modelCreatedAt);
					if (notice !== null) appendNotice("info", notice, busNoticeSink);
				})
				.catch(() => {
					// Upgrade advice is optional when cached metadata cannot be read (#416).
				});
		});
		// A session started at yolo before the operator ever accepted it holds at
		// default and asks once, now that the screen can show the card (#407).
		if (deps.yoloHeldAtBoot === true && yoloActivation !== undefined) {
			afterPaint(() => {
				if (!startupAbort.signal.aborted) void yoloActivation.requestHeldAtBoot();
			});
		}
		// A second terminal in this folder gets its own session; say so when another
		// one is live here, so a shared folder never reads as a shared session (#420).
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			void import("../../domains/session/history.js")
				.then(({ liveSessionsElsewhere }) => {
					if (startupAbort.signal.aborted) return;
					const currentId = deps.session?.current()?.id;
					const live = liveSessionsElsewhere(process.cwd()).filter((session) => session.id !== currentId);
					const first = live[0];
					if (!first) return;
					appendNotice(
						"info",
						`${live.length === 1 ? "Another PanCode session is" : `${live.length} other PanCode sessions are`} open in this folder. This terminal keeps its own conversation, and ${live.length === 1 ? "both" : "all of them"} work on the same files.`,
						busNoticeSink,
					);
				})
				// The notice is advisory; a failed scan leaves the transcript as it was.
				.catch(() => {});
		});
		// The files tab is opened or pre-warmed only now that the first frame is out:
		// pane host traffic and a Yazi boot never sit in front of the paint, and
		// running once here avoids racing boot composition against hidden prepare.
		afterPaint(() => {
			if (startupAbort.signal.aborted) return;
			const settings = deps.getSettings?.();
			void (async () => {
				// Parked orphans first: a crashed session's hidden pane must not keep
				// running beside the pane this session is about to prepare.
				await mux?.reapParkedOrphans().catch(() => 0);
				if (startupAbort.signal.aborted) return;
				if (yaziBridge && mux?.available() && settings?.interface.panes.files.enabled && !yaziBridge.isOpen()) {
					const layout = settings.interface.panes.layout;
					const openTab = layout === "files" || layout === "cockpit";
					void yaziBridge
						.open(openTab ? { focus: false, ifClosed: true } : { hidden: true, ifClosed: true })
						.then((result) => {
							if (!openTab || startupAbort.signal.aborted) return;
							if (result.status === "missing-binary") {
								notify("warning", result.detail, "files:boot");
								tui.requestRender();
							} else if (result.status === "profile-error") {
								notify("warning", result.reason, "files:boot");
								tui.requestRender();
							} else if (result.status === "unavailable" && result.skipped !== true) {
								notify("warning", result.reason, "files:boot");
								tui.requestRender();
							}
						})
						.catch((error: unknown) => {
							if (!openTab || startupAbort.signal.aborted) return;
							const reason = error instanceof Error ? error.message : String(error);
							notify("warning", `files pane could not open at startup: ${reason}`, "files:boot");
							tui.requestRender();
						});
				}
			})();
		});
		if (process.env.PANCODE_UPDATE_CHECK !== "0" && !process.env.NO_UPDATE_NOTIFIER && !process.env.CI) {
			// No import, disk probe, subprocess or registry request belongs on the boot path.
			const runningVersion = readPancodeVersion();
			scope.updateTimer = setTimeout(() => {
				if (updateAbort.signal.aborted) return;
				// The reply check reads only reports whose reporter ticked it, at most once a day (R-14).
				void import("../../domains/report/index.js")
					.then(({ runReplyCheck }) => runReplyCheck(deps.stateDir))
					.then((lines) => {
						if (updateAbort.signal.aborted) return;
						for (const [index, text] of lines.entries())
							notifications.add({ level: "info", key: `report:reply:${index}`, text });
					})
					.catch(() => {});
				void import("../update-monitor.js")
					.then(({ startUpdateMonitor }) => {
						if (updateAbort.signal.aborted) return;
						scope.updateMonitor = startUpdateMonitor({
							runningVersion,
							signal: updateAbort.signal,
							autoUpdate: () => deps.getSettings?.().interface.autoUpdate ?? true,
							onDeferredUpdate: (start) => {
								armDeferredUpdate(start);
							},
							onChange: () => {
								footer.refresh();
								tui.requestRender();
							},
							isIdle: () => {
								const queue = deps.chat.queuedMessages();
								return (
									scope.overlayLifecycle.getState() === "closed" &&
									editor.getText().length === 0 &&
									!scope.leaderArmed &&
									!scope.shutdownArmed &&
									!operatorExtensions?.busy &&
									!(scope.upgradeFlow?.isRunning() ?? false) &&
									!editorSubmit.hasActiveEditorBash() &&
									!deps.chat.isStreaming() &&
									deps.chat.turnPreparation().phase === "idle" &&
									deps.dispatch.snapshot().running.length === 0 &&
									queue.steer.length + queue.followUp.length === 0 &&
									notifications.count() === 0
								);
							},
						});
					})
					.catch(() => {});
			}, 5000);
			scope.updateTimer.unref();
		}
		// Pay the transcript renderers' first-use cost now, between the hydrated
		// frame and the first answer, rather than in the middle of that answer.
		afterPaint(() => {
			if (!startupAbort.signal.aborted && !deps.chat.isStreaming()) warmTranscriptRender(terminal.columns);
		});
		scope.startupTimer = setTimeout(prepareStartup, 1000);
		scope.startupTimer.unref();
	});

	return {
		operatorSubscriptions,
		startupAbort,
	};
}

/**
 * Routes an agent-saved report draft into the attended in-session masked review once the active turn settles.
 * Approvals, active modals, composer typing, queued turns, unattended yolo, or session changes keep precedence and
 * fall back to a `/report send <id>` notification.
 */
function registerReportDraftReview(scope: ApplicationScope): (() => void) | undefined {
	const { deps, tui } = scope;
	if (!deps.registerReportReviewOpener) return undefined;
	const { notifications, editor } = scope.appPresentation;
	const { editorSubmit } = scope.appEditor;
	let disposed = false;
	let pendingGeneration = 0;

	const fallbackNotice = (draftId: string, reason?: string): void => {
		if (disposed) return;
		const detail = reason ? ` (${reason})` : "";
		notifications.add({
			level: "info",
			key: `report:draft:${draftId}`,
			text: `PanCode drafted a report${detail}; /report send ${draftId} reviews it`,
		});
		tui.requestRender();
	};

	const blockReason = (draftSessionId: string | null): string | null => {
		if (disposed || scope.shutdownArmed !== false || getTerminationCoordinator().getPhase() !== "idle")
			return "session is closing";
		if ((deps.session?.current()?.id ?? null) !== draftSessionId) return "session changed";
		const overlayState = scope.overlayLifecycle?.getState() ?? "closed";
		if (
			overlayState === "permission-confirm" ||
			scope.overlayLifecycle?.permissionCards?.().cardOnScreen() !== null ||
			deps.toolRegistry?.hasParkedCalls() === true
		)
			return "an approval is waiting";
		if (overlayState === "ask-user" || scope.overlayLifecycle?.isAskUserWaiting?.() === true)
			return "a question is waiting";
		if (overlayState !== "closed" || scope.arcade?.isOpen() === true) return "another panel is open";
		if (tui instanceof TuiAltScreen && tui.isSearchFocused) return "search is open";
		if (editorSubmit.hasActiveEditorBash()) return "a shell command is running";
		if (editor.getText().length > 0) return "composer has draft text";
		if (deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle") return "another turn is running";
		const queue = deps.chat.queuedMessages();
		if (queue.steer.length + queue.followUp.length > 0) return "turns are queued";
		if (deps.getSettings?.().safety.autonomy === "yolo" && Date.now() - scope.lastOperatorInputAt >= REPORT_OFFER_AWAY_MS)
			return "operator is away";
		return null;
	};

	const unregister = deps.registerReportReviewOpener((draftId) => {
		if (disposed) return;
		const draftSessionId = deps.session?.current()?.id ?? null;
		const generation = ++pendingGeneration;
		const attempt = (): void => {
			if (disposed || generation !== pendingGeneration) return;
			const blocked = blockReason(draftSessionId);
			if (blocked !== null) {
				if (blocked !== "session is closing") fallbackNotice(draftId, blocked);
				return;
			}
			scope.overlayLifecycle.openReportState(
				{ kind: "draft", draftId },
				{
					canOpen: () => blockReason(draftSessionId),
					onUnavailable: (reason) => {
						if (reason !== "session is closing") fallbackNotice(draftId, reason);
					},
				},
			);
		};
		const inFlight = deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle";
		if (!inFlight) {
			attempt();
			return;
		}
		void Promise.resolve(deps.chat.whenSettled?.()).then(attempt, () => fallbackNotice(draftId));
	});

	return () => {
		disposed = true;
		pendingGeneration += 1;
		unregister();
	};
}

/**
 * Starts the report-offer watcher. Its listeners go live before the loop turns again: the application can
 * deliver an event (a domain failure at the first hydrated frame) from its next turn on.
 */
export function startReportOffers(scope: ApplicationScope): void {
	void import("../../domains/report/extension.js")
		.then(({ startReportOfferWatcher }) => {
			if (getTerminationCoordinator().getPhase() !== "idle") return;
			scope.reportOffers = startReportOfferWatcher({
				stateDir: scope.deps.stateDir,
				version: readPancodeVersion(),
				sessionId: () => scope.deps.session?.current()?.id ?? null,
				offers: () => scope.deps.getSettings?.().report?.offers ?? "ask",
				turnRunning: () => scope.deps.chat.isStreaming() || scope.deps.chat.turnPreparation().phase !== "idle",
				// At yolo the operator may have walked away; an offer waits for a key pressed in the last two minutes.
				attended: () =>
					scope.deps.getSettings?.().safety.autonomy !== "yolo" ||
					Date.now() - scope.lastOperatorInputAt < REPORT_OFFER_AWAY_MS,
				show: (candidate) => {
					const { notifications } = scope.appPresentation;
					// An offer and a tip never stand after the same turn: the offer takes the tip's place.
					for (const entry of notifications.list()) if (entry.key?.startsWith("guidance.")) notifications.dismiss(entry.id);
					notifications.add({
						level: "info",
						text: candidate.text,
						key: REPORT_OFFER_NOTICE_KEY,
						ttlMs: REPORT_OFFER_TTL_MS,
					});
					scope.tui.requestRender();
				},
			});
			getTerminationCoordinator().onDrain(() => scope.reportOffers?.dispose());
		})
		.catch(() => {
			// The offer is optional; a watcher that cannot load leaves the session as it was.
		});
}
