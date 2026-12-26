// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The interactive application's startup stage: operator extension subscriptions and maintenance, the
 * termination drain, the lease adopt, the report review and offer watcher, the idle worker-connection
 * preparation and the work that waits for the first painted frame.
 */

import { hydrateHarnessProfile } from "../../core/harness-profile.js";
import { INTEROP_REVIEW } from "../../core/interop-agents.js";
import { readPancodeVersion } from "../../core/package-root.js";
import { mainRoute } from "../../core/route-layers.js";
import { managedHerdrRef } from "../../core/terminal-host.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { runInOwnTurn } from "../../core/timers.js";
import { keepVerifiedPackages } from "../../core/verified-tree.js";
import { updateChecksDisabled } from "../../domains/install/index.js";
import { loadApiClient } from "../../engine/agent.js";
import { subscribeExtensionObservations } from "../../tools/extension-observations.js";
import { warmTranscriptRender } from "../chat-panel.js";
import { appendNotice } from "../command-output.js";
import { keepUnsentText } from "../kept-draft.js";
import { projectShadowNotice } from "../project-shadow-notice.js";
import { registerReportDraftReview } from "../report-draft-review.js";
import { REPORT_OFFER_AWAY_MS, REPORT_OFFER_NOTICE_KEY, REPORT_OFFER_TTL_MS } from "./overlays.js";
import { type ApplicationScope, operatorIdle } from "./scope.js";

/** How long no key came before the API client loads. */
const CLIENT_LOAD_PAUSE_MS = 500;

export function createAppStartup(scope: ApplicationScope) {
	const { deps, tui, terminal, shell, lease } = scope;
	const { updateAbort, armDeferredUpdate, operatorExtensions, devSession, workspaceSurfaces, ambientSurfaces } =
		scope.appExtensions;
	const { presentation, footer, notifications, notify, editor, yoloActivation, busNoticeSink } = scope.appPresentation;
	const { editorSubmit } = scope.appEditor;
	const { openResumeOverlayState } = scope.appOverlays;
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
	if (deps.startupAttach) {
		presentation.collapseWelcomeDashboard();
		scope.slashRuntime.dispatchCommand(`/attach ${deps.startupAttach}`);
	}
	if (deps.session) getTerminationCoordinator().onDrain(keepUnsentText(editor, deps.session, deps.bus));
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
	if (
		!deps.startsResumed &&
		!deps.opensResumePicker &&
		!deps.startupAttach &&
		deps.session !== undefined &&
		startupSession === null &&
		!deps.session.pendingCreate() &&
		managedHerdrRef() !== null
	) {
		void import("../../lib/herdr/remote-tab-host.js")
			.then(({ isManagedRemoteTabSession }) => {
				if (
					!startupAbort.signal.aborted &&
					deps.session?.current() === null &&
					!deps.session.pendingCreate() &&
					isManagedRemoteTabSession()
				) {
					deps.session.reserveId?.();
				}
			})
			.catch(() => {
				// Best-effort reservation; ordinary lazy session creation still handles the first turn.
			});
	}
	const prepareStartup = () => {
		const settings = deps.getSettings?.();
		if (settings && !startupAbort.signal.aborted && process.cwd() === startupWorkspace) {
			// Refresh provider catalogs once after boot even over a startup overlay, so /model reads warm rows (#61).
			void deps.providers
				.probeAllLive()
				.then(async () => {
					if (startupAbort.signal.aborted) return;
					const { warmPickerRows } = await import("../../domains/providers/index.js");
					const current = deps.getSettings?.();
					if (current && !startupAbort.signal.aborted)
						warmPickerRows(() => ({ settings: deps.getSettings?.() ?? current, providers: deps.providers }));
				})
				.catch(() => {
					// Startup provider probe is best-effort; cached catalogs and explicit r/R refresh remain available (#61).
				});
		}
		const startupConfiguration = JSON.stringify(settings);
		const isBusy = () =>
			startupAbort.signal.aborted ||
			process.cwd() !== startupWorkspace ||
			JSON.stringify(deps.getSettings?.()) !== startupConfiguration ||
			scope.overlayLifecycle.getState() !== "closed" ||
			editorSubmit.hasActiveEditorBash() ||
			(deps.session?.current()?.id ?? null) !== (startupSession?.id ?? null) ||
			editor.getText().length > 0 ||
			deps.chat.turnPhase().kind !== "idle" ||
			deps.dispatch.snapshot().running.length > 0;
		if (isBusy()) return;
		const inventory = !deps.startsResumed && !deps.startupAttach;
		void deps.interop
			?.detect({ cwd: startupWorkspace, inventory })
			.then(async (report) => {
				if (!inventory || isBusy()) return;
				const { planInteropReview } = await import("../../domains/interop/index.js");
				const plans = planInteropReview(report, { cwd: startupWorkspace, userOnly: true });
				if (!isBusy() && plans.some((plan) => plan.entries.some((e) => e.action === "install" || e.sourceChanged)))
					notify("info", `Items from other agents are waiting for review. Open ${INTEROP_REVIEW}.`, "interop");
			})
			.catch(() => {
				if (!startupAbort.signal.aborted)
					notify("warning", `Could not check other agents. Try ${INTEROP_REVIEW}.`, "interop");
			});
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
				.catch(() => {
					// Background worker prewarm is optional; foreground admission prepares connections on demand.
				});
	};
	// The first request's client links some 250 modules in one piece, so a pause in the typing takes them, not the first Enter.
	const loadClientInPause = (): void => {
		const settings = deps.getSettings?.();
		const main = settings ? mainRoute(settings) : null;
		if (startupAbort.signal.aborted || !main?.model || deps.chat.turnPhase().kind !== "idle") return;
		const wait = scope.lastOperatorInputAt + CLIENT_LOAD_PAUSE_MS - Date.now();
		if (wait > 0) {
			scope.startupTimer = setTimeout(loadClientInPause, wait);
			scope.startupTimer.unref();
			return;
		}
		const connection = deps.providers.getConnection(main.connection);
		const runtime = connection ? deps.providers.getRuntime(connection.runtime) : null;
		if (!connection || !runtime) return;
		const known = deps.providers.knowledgeBase?.lookup(main.model, runtime.id) ?? null;
		loadApiClient(runtime.synthesizeModel(connection, main.model, known).api);
	};
	void shell.nextCommittedFrame().then((frame) => {
		if (startupAbort.signal.aborted) return;
		// One task per loop iteration, so a key typed after the first frame waits for one of them at most.
		const afterPaint = (task: () => void): void => void runInOwnTurn(task);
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
		afterPaint(keepVerifiedPackages);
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
					const main = settings ? mainRoute(settings) : null;
					const model = main?.model ?? null;
					const connection = settings?.connections.find((entry) => entry.id === main?.connection);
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
		// First interactive start after an upgrade: thank fixed reports and show What's new, claiming once shown (#54).
		if (process.stdout.isTTY === true) {
			afterPaint(() => {
				if (startupAbort.signal.aborted || scope.arcade?.isOpen() === true) return;
				void Promise.all([import("../../domains/install/index.js"), import("../../core/changelog.js")])
					.then(([{ peekUpgradeNotice, takeUpgradeNotice }, { readPackagedChangelog, whatsNewSections }]) => {
						if (startupAbort.signal.aborted || scope.arcade?.isOpen() === true) return;
						const transition = peekUpgradeNotice();
						if (transition === null) return;
						const changelog = readPackagedChangelog();
						void import("../../domains/report/index.js")
							.then(({ takeFixedReportNotices }) => {
								if (startupAbort.signal.aborted) return;
								for (const text of takeFixedReportNotices(deps.stateDir, transition, { changelog }))
									appendNotice("info", text, busNoticeSink);
							})
							.catch(() => {
								// Fixed-report thank-you lines are advisory; a failed load leaves the session unaffected (#54).
							});
						if (deps.getSettings?.().interface.whatsNew === false) {
							takeUpgradeNotice();
							return;
						}
						const sections = changelog !== null ? whatsNewSections(changelog, transition) : [];
						if (sections.length === 0) {
							takeUpgradeNotice();
							return;
						}
						scope.overlayLifecycle.openWhatsNewOverlayState({
							startup: true,
							sections,
							to: transition.to,
							onOpened: () => {
								takeUpgradeNotice();
							},
						});
					})
					.catch(() => {
						// What's new is advisory; a failed load leaves startup unaffected (#54).
					});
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
				.catch(() => {
					// The notice is advisory; a failed scan leaves the transcript as it was.
				});
		});
		if (!updateChecksDisabled()) {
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
					.catch(() => {
						// Advisory reply checks fail silently; the next daily check retries.
					});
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
							isIdle: () => operatorIdle(scope, { background: true, upgrade: true, quietFooter: true }),
						});
					})
					.catch(() => {
						// Update monitoring is advisory; a failed load leaves the session unaffected.
					});
			}, 5000);
			scope.updateTimer.unref();
		}
		// Pay the transcript renderers' first-use cost now, between the hydrated
		// frame and the first answer, rather than in the middle of that answer.
		afterPaint(() => {
			if (!startupAbort.signal.aborted && !deps.chat.isStreaming()) warmTranscriptRender(terminal.columns);
		});
		scope.startupTimer = setTimeout(() => {
			prepareStartup();
			loadClientInPause();
		}, 1000);
		scope.startupTimer.unref();
	});

	return {
		operatorSubscriptions,
		startupAbort,
	};
}

/**
 * Starts the report-offer watcher. Its listeners go live before the loop turns again: the application can
 * deliver an event (a domain failure at the first hydrated frame) from its next turn on.
 */
function startReportOffers(scope: ApplicationScope): void {
	void import("../../domains/report/extension.js")
		.then(({ startReportOfferWatcher }) => {
			if (getTerminationCoordinator().getPhase() !== "idle") return;
			scope.reportOffers = startReportOfferWatcher({
				stateDir: scope.deps.stateDir,
				version: readPancodeVersion(),
				sessionId: () => scope.deps.session?.current()?.id ?? null,
				offers: () => scope.deps.getSettings?.().report?.offers ?? "ask",
				turnRunning: () => scope.deps.chat.turnPhase().kind !== "idle",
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
