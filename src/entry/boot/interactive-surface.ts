// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mcpLiveStatuses } from "../../cli/mcp.js";
import { formatBootTrace } from "../../core/boot-trace.js";
import { armRestartHandoff } from "../../core/restart-handoff.js";
import { mainRoute, routeOf, targetWithDefaultModel } from "../../core/route-layers.js";
import { terminalHost as detectTerminalHost, outerHerdrCoords } from "../../core/terminal-host.js";
import { pancodeDataDir, pancodeStateDir } from "../../core/xdg.js";
import { onHostLedgerAppend } from "../../domains/agentives/index.js";
import {
	createBackgroundCallJournal,
	createNextPromptSuggestionService,
	taskMemoryBankSize,
} from "../../domains/memory/index.js";
import { MEMORY_INTERVENTION_ACTIVITY_LIMIT } from "../../domains/memory/intervention/telemetry.js";
import { projectTaskMemoryActivity } from "../../domains/memory/task-memory-status.js";
import { pluginSnapshotFor } from "../../domains/plugins/index.js";
import { resolveModelDestination } from "../../domains/safety/index.js";
import { createShareArchiver } from "../../domains/share/index.js";
import { readTaskMemorySpendSummary } from "../../domains/telemetry/index.js";
import { watchUserTasksInbox } from "../../domains/user-tasks/watch.js";
import type { BootInteractivity } from "../../interactive/terminal-lease.js";
import type { RunIo } from "../../session-control/slash-command-types.js";
import { bindPageOperatorTool } from "../../tools/page-operator.js";
import type { BootResult } from "../orchestrator.js";
import { pendingDistillationNotice } from "./session-start.js";
import type { BootSurfaceInput, BootSurfaceSeams } from "./surface.js";

/** The interactive terminal: the last surface bootOrchestrator reaches, started once the session core is wired. */
export async function runInteractiveSurface(surface: BootSurfaceInput, seams: BootSurfaceSeams): Promise<BootResult> {
	const {
		agents,
		applySettingsBlob,
		autonomyWindow,
		backgroundWork,
		beforeShellEntryRecorded,
		bus,
		chat,
		clampAtScope,
		commitExtensionHooks,
		commitSetting,
		commitSettings,
		config,
		contextDomain,
		createRoutedSession,
		routedSessionInput,
		decisionBoard,
		dispatch,
		extensions,
		flowLedger,
		getCurrentSettings,
		getTaskMemorySeedOffer,
		guardianState,
		historyReviews,
		hookDrift,
		initialNotices,
		interop,
		jobHost,
		mcpSubmit,
		memoryIntervention,
		memoryOwner,
		options,
		providers,
		readCurrentSessionEntries,
		recordBoot,
		reloadClasses,
		reloadPlugins,
		resources,
		result,
		routingGestures,
		runContextInit,
		runtimeHooks,
		seedCurrentTaskMemoryFromHandoff,
		selectAtScope,
		session,
		settingOrigin,
		systemOne,
		systemOneControl,
		taskBoard,
		taskMemoryTier,
		telemetry,
		telemetryRunReaders,
		terminalHost,
		termination,
		timer,
		recallForComms,
		toolBootstrap,
		toolRegistry,
		userTasks,
		wikiRuntime,
		worktreeRecovery,
		yoloRefusal,
	} = surface;
	const { cells } = surface;
	if (options.terminalLease) {
		for (const diagnostic of options.terminalLease.takeDiagnostics()) {
			const text = diagnostic.text.trimEnd();
			if (text.length > 0) initialNotices.push(text);
		}
	}
	if (getCurrentSettings().context.memory.enabled) {
		const distillationNotice = pendingDistillationNotice(pancodeDataDir());
		if (distillationNotice !== null) initialNotices.push(distillationNotice);
	}

	const activePluginIds = () =>
		pluginSnapshotFor(process.cwd())
			.packages.filter((p) => p.loadable && (p.kind === undefined || p.kind === "plugin"))
			.map((p) => p.id);
	let dashboardPlugins = activePluginIds();
	const unsubscribeDashboardPlugins = bus.subscribe("plugin.reloaded", () => {
		dashboardPlugins = activePluginIds();
	});
	termination.onTerminate(() => unsubscribeDashboardPlugins());
	const unsubscribeInteractiveLedgerWake = onHostLedgerAppend((ledger, seq) => {
		bus.emit("ledger.appended", { ledger, seq });
	});
	termination.onTerminate(() => unsubscribeInteractiveLedgerWake());
	// One watcher per process: the footer, the /tasks overlay and the session-addressed handoff all read its cache.
	const userTasksInbox = watchUserTasksInbox({ path: userTasks.path, read: () => userTasks.snapshot() });
	termination.onTerminate(() => userTasksInbox.dispose());
	// TUI-only prewire for background next-prompt suggestions (#55): zero triggers until interactive UI activates it.
	const suggestionSessionSpendUsd = (): number =>
		result.getContract("scheduling")?.preflight().currentUsd ?? telemetry.sessionSpend().usd ?? 0;
	const suggestionCallJournal = createBackgroundCallJournal(
		providers,
		() => telemetry.acquireTelemetrySession,
		() => session?.current(),
		() => telemetry,
	);
	const admitSuggestionModelFlow = (destination: {
		connectionId: string;
		runtimeId: string;
		wireModelId: string;
	}): string | null =>
		flowLedger.admitDestination(
			resolveModelDestination({
				connectionId: destination.connectionId,
				runtimeId: destination.runtimeId,
				url: providers.getConnection(destination.connectionId)?.url ?? null,
				model: destination.wireModelId,
			}),
		);
	const nextPromptSuggestions = createNextPromptSuggestionService({
		providers,
		getSettings: getCurrentSettings,
		bus,
		admitModelFlow: admitSuggestionModelFlow,
		sessionSpendUsd: suggestionSessionSpendUsd,
		admitMeteredCall: async (target) => {
			await result.getContract("scheduling")?.admitMeteredCall?.({
				...target,
				sessionId: target.sessionId ?? session?.current()?.id ?? null,
			});
		},
		callJournal: suggestionCallJournal,
	});
	termination.onDrain(() => {
		nextPromptSuggestions.cancel();
	});
	const { startInteractive } = await seams.loadInteractiveIndex();
	const outerHerdr = outerHerdrCoords();
	const outerHerdrReporter =
		outerHerdr !== null
			? (await import("../../lib/herdr/outer-reporter.js")).createOuterHerdrReporter({
					bus,
					coords: outerHerdr,
					getSessionId: () => session?.current()?.id ?? null,
				})
			: null;
	if (outerHerdrReporter !== null) {
		// The release starts at drain and is awaited after the domain stops, so herdr's reply overlaps them. Persist awaits
		// only a release drain started: hooks registered after a signal took the drain snapshot must not release on 143.
		let released: Promise<void> | undefined;
		termination.onDrain(() => {
			if (termination.getExitCode() === 0 && !termination.hasExitHandoff()) released = outerHerdrReporter.release();
			else outerHerdrReporter.dispose();
		});
		termination.onPersist(() => released);
	}
	let hostWarningDeliver: ((text: string) => void) | null = null;
	const pendingHostWarnings: string[] = [];
	const deliverHostWarning = (text: string): void => {
		if (hostWarningDeliver !== null) hostWarningDeliver(text);
		else pendingHostWarnings.push(text);
	};
	const pantermWorkspace = options.pantermWorkspace;
	const workspaceRecoveryModule =
		pantermWorkspace !== undefined ? await import("../../lib/panterm/workspace-recovery.js") : null;
	let pantermWorkspaceReporter: import("../../lib/panterm/workspace-recovery.js").PantermWorkspaceReporter | null = null;
	let pantermWorkspaceStarted = false;
	let pantermWorkspaceDrained = false;
	// Start binding only once interactive open commits its first frame, so a failed startInteractive never binds.
	const startPantermWorkspaceReporterOnce = (): void => {
		if (
			pantermWorkspaceStarted ||
			pantermWorkspaceDrained ||
			pantermWorkspace === undefined ||
			workspaceRecoveryModule === null
		)
			return;
		pantermWorkspaceStarted = true;
		const getCurrentTarget = () => {
			const current = session?.current();
			return current ? { cwd: current.cwd, session: current.id } : null;
		};
		const initialBind =
			getCurrentTarget() ??
			(detectTerminalHost().homeSession || options.resume?.kind === "picker" ? null : { cwd: process.cwd(), session: "" });
		pantermWorkspaceReporter = workspaceRecoveryModule.createPantermWorkspaceReporter({
			paneId: pantermWorkspace.paneId,
			bus,
			getCurrentTarget,
			initialBind,
			onWarn: deliverHostWarning,
		});
	};
	if (pantermWorkspace !== undefined) {
		let flushed: Promise<void> | undefined;
		termination.onDrain(() => {
			pantermWorkspaceDrained = true;
			flushed = pantermWorkspaceReporter?.flush();
		});
		termination.onPersist(() => flushed);
	}
	const configuredAttach = getCurrentSettings().session.attach;
	const startupAttach =
		options.attach ?? (configuredAttach !== "off" && process.platform !== "win32" ? configuredAttach : undefined);
	await startInteractive({
		jobs: jobHost.operations,
		getConnections: () => ({
			mcp: toolBootstrap.mcpCapabilities?.connectedIds({ readyOnly: true }) ?? [],
			plugins: dashboardPlugins,
		}),
		...(mcpSubmit ? { mcpSubmit } : {}),
		bus,
		providers,
		dispatch,
		...(agents ? { agents } : {}),
		...(toolBootstrap.fleetRuns ? { fleetRuns: toolBootstrap.fleetRuns } : {}),
		...(() => {
			const scheduling = result.getContract("scheduling");
			return scheduling ? { scheduling } : {};
		})(),
		systemOne,
		systemOneControl,
		telemetry,
		...(telemetryRunReaders ? { telemetryRunReaders } : {}),
		terminalHost,
		chat,
		...(options.sessionFile === undefined ? {} : { sessionFile: options.sessionFile }),
		...(options.terminalLease
			? {
					terminalLease: options.terminalLease,
					onHydratedFrameCommit: (frameId: number | null, interactivity: BootInteractivity) => {
						timer.mark("Stage 1 hydration", frameId === null ? undefined : `frameId=${frameId}`);
						const line = formatBootTrace("Stage 0 input blocked", `max=${interactivity.inputBlockedMaxMs.toFixed(1)}ms`);
						if (line) options.terminalLease?.deferDiagnostic("stderr", line);
						recordBoot(interactivity);
						// Every reload subscriber exists now; a settings write held
						// during hydration reloads here.
						config?.releaseReloads?.();
						void worktreeRecovery.start();
						startPantermWorkspaceReporterOnce();
					},
				}
			: {
					onFirstFrameCommit: () => {
						timer.mark("first TUI paint");
						recordBoot();
						void worktreeRecovery.start();
						startPantermWorkspaceReporterOnce();
					},
				}),
		...(initialNotices.length > 0 ? { initialNotices } : {}),
		yoloRefusal,
		...(cells.yoloHeldAtBoot ? { yoloHeldAtBoot: true } : {}),
		...(resources ? { resources } : {}),
		...(extensions ? { extensions } : {}),
		runtimeHooks,
		reloadExtensions: commitExtensionHooks,
		reloadPlugins,
		...(toolBootstrap.mcpCapabilities
			? { mcpStatuses: () => mcpLiveStatuses(toolBootstrap.mcpCapabilities?.catalog().servers ?? []) }
			: {}),
		reloadClasses,
		armRestartHandoff: (target, cwd) => armRestartHandoff(pancodeStateDir(), termination, undefined, target, cwd),
		...(interop ? { interop } : {}),
		share: createShareArchiver(
			config?.update ? { writeSettings: (mutate) => config.update?.(mutate, "slash-command") } : undefined,
		),
		toolRegistry,
		...(session ? { session } : {}),
		...(session ? { readSessionEntries: readCurrentSessionEntries } : {}),
		gitHookChanges: () => hookDrift.sessionChanges(),
		autonomy: () => autonomyWindow.report(),
		labelOperatorCommand: flowLedger.labelCommand,
		beforeShellEntryRecorded,
		getTaskBoard: () => taskBoard.cachedSnapshot(),
		editTaskBoard: (mutation) => taskBoard.apply(mutation, "operator"),
		getDecisionBoard: () => decisionBoard.snapshot(),
		absorbFlow: (set) => flowLedger.absorb(set, { tool: "handoff" }),
		sessionFlowRestricted: (sessionId) => flowLedger.isRestricted(sessionId),
		supersedeDecision: (interviewId, key, correction) => decisionBoard.supersede(interviewId, key, correction),
		userTasks,
		userTasksInbox,
		recallForComms,
		getTaskMemoryStatus: () => {
			const settings = getCurrentSettings();
			const bank = memoryOwner.contract.taskSnapshot();
			const memRes = routeOf(settings, "memory");
			const memTarget = memRes.targets[0] ? targetWithDefaultModel(settings, memRes.targets[0]) : null;
			const main = mainRoute(settings);
			return {
				enabled: settings.context.memory.enabled,
				tier: taskMemoryTier(),
				route:
					memTarget !== null
						? {
								connection: memTarget.connection,
								model: memTarget.model,
								thinkingLevel: memTarget.thinkingLevel,
								source: "slot" as const,
							}
						: {
								connection: main?.connection ?? null,
								model: main?.model ?? null,
								thinkingLevel: null,
								source: "chat" as const,
							},
				size: taskMemoryBankSize(bank),
				bank,
				...projectTaskMemoryActivity(
					memoryOwner.contract.interventionStatus(),
					historyReviews.recent(session?.current()?.id ?? null),
					MEMORY_INTERVENTION_ACTIVITY_LIMIT,
				),
				stepInFlight: memoryIntervention.stepInFlight(),
				guardian: guardianState.current(),
				observations: memoryOwner.contract.observationStatus(),
				retention: memoryOwner.contract.retentionStatus(),
				promptSelection: memoryOwner.contract.promptSelection(),
				// Fold retained memory decisions and call facts across the telemetry journals (#434).
				// Lazy because the footer composes this status on every refresh and never reads
				// spend: any journal write misses the fold's fingerprint, so an eager read rescanned
				// every retained journal on the input thread several times per turn.
				get spend() {
					return readTaskMemorySpendSummary(pancodeStateDir());
				},
			};
		},
		getTaskMemorySeedOffer,
		seedTaskMemory: seedCurrentTaskMemoryFromHandoff,
		nextPromptSuggestions,
		stateDir: pancodeStateDir(),
		dataDir: pancodeDataDir(),
		registerReportReviewOpener: (open) => {
			cells.reportReviewOpener = open;
			return () => {
				if (cells.reportReviewOpener === open) cells.reportReviewOpener = null;
			};
		},
		registerAskUserHandler: (handler) => {
			cells.askUserHandler = handler;
			return () => {
				if (cells.askUserHandler === handler) cells.askUserHandler = null;
			};
		},
		registerAttachPagePort: (port) => bindPageOperatorTool(toolRegistry, port),
		registerJobNoticeSink: (sink) =>
			jobHost.bindNoticeSink({
				canDeliver: (owner) => sink.canDeliver() && session?.current()?.id === owner.sessionId,
				deliver: async (notice) => {
					if (!sink.canDeliver() || session?.current()?.id !== notice.owner.sessionId) {
						return { handedOff: false, reason: "The job's session is no longer active in this terminal." };
					}
					return sink.deliver({ level: notice.level, text: notice.text })
						? { handedOff: true, summary: "Condition notice inserted into terminal transcript." }
						: { handedOff: false, reason: "Terminal transcript did not accept the job notice." };
				},
			}),
		registerHostWarningSink: (deliver) => {
			hostWarningDeliver = deliver;
			for (const warning of pendingHostWarnings.splice(0)) deliver(warning);
			return () => {
				if (hostWarningDeliver === deliver) hostWarningDeliver = null;
			};
		},
		getSettings: getCurrentSettings,
		getFleetHosts: () => result.getContract("scheduling")?.fleet?.list() ?? [],
		getRouteBreakers: () => result.getContract("dispatch")?.routeBreakers?.() ?? [],
		onBackgroundDispatch: () => backgroundWork.backgroundNext(),
		backgroundWork,
		...(detectTerminalHost().panterm !== null ? { initialSidebarRailExpanded: true } : {}),
		// A boot-time resume opens onto an existing conversation, so the welcome
		// header starts collapsed rather than offering fresh-start onboarding.
		...(cells.resumedSessionAtBoot ? { startsResumed: true } : {}),
		...(options.resume?.kind === "picker" ? { opensResumePicker: true } : {}),
		...(startupAttach !== undefined ? { startupAttach } : {}),
		...(session ? { getSessionId: () => session.current()?.id ?? null } : {}),
		...(contextDomain
			? {
					getContextState: (cwd?: string) => contextDomain.contextState(cwd),
					onInit: runContextInit,
					onContextClear: async (
						options: {
							all?: boolean;
							confirmed?: boolean;
							confirmedAll?: boolean;
							confirmedTargets?: ReadonlyArray<string>;
						},
						runIo?: RunIo,
					) => {
						await contextDomain.runContextClear({
							cwd: process.cwd(),
							all: options.all === true,
							...(options.confirmedTargets !== undefined ? { confirmedTargets: options.confirmedTargets } : {}),
							...(runIo ? { io: runIo } : {}),
							confirmContext: () => options.confirmed === true,
							confirmAll: () => options.confirmedAll === true,
						});
					},
					onContextRefresh: async (runIo?: RunIo) => {
						await contextDomain.runContextRefresh({
							cwd: process.cwd(),
							...(runIo ? { io: runIo } : {}),
						});
					},
				}
			: {}),
		runContextWikiCommand: wikiRuntime.runCommand,
		// An unscoped caller gets the scope that cannot outlive this session.
		onSetThinkingLevel: (level, scope, source) =>
			clampAtScope({ thinkingLevel: level }, scope ?? "session", source ?? "settings-ui"),
		onCycleThinking: () => routingGestures.cycleThinking(),
		onSelectModel: ({ connection, model }, scope, source) =>
			selectAtScope({ connection, model }, scope, source ?? "settings-ui"),
		// An edit names its surface; one that names none came from an overlay.
		writeSettings: (next, previous) => applySettingsBlob(next, "settings-ui", previous),
		commitSetting: (id, next, scope, source) => commitSetting(id, next, scope, source ?? "settings-ui"),
		...(commitSettings
			? {
					commitSettings: (ids, next, scope, source) => commitSettings(ids, next, scope, source ?? "settings-ui"),
				}
			: {}),
		settingOrigin,
		...(session
			? {
					onResumeSession: (sessionId) => {
						try {
							session.resume(sessionId);
							taskBoard.snapshot();
						} catch (err) {
							process.stderr.write(
								`[/resume] failed to resume ${sessionId}: ${err instanceof Error ? err.message : String(err)}\n`,
							);
						}
					},
					onNewSession: createRoutedSession,
					routedSessionInput,
					onForkSession: (parentTurnId, input) => {
						try {
							session.fork(parentTurnId, input);
						} catch (err) {
							process.stderr.write(
								`[/fork] failed at turn ${parentTurnId}: ${err instanceof Error ? err.message : String(err)}\n`,
							);
						}
					},
					onRecoverHandoff: (handoffId, action) => chat.recoverHandoff(handoffId, action),
					onCompact: async (instructions) => {
						await chat.compact(instructions);
					},
				}
			: {}),
		onCycleScopedModelForward: () => routingGestures.cycleScopedModel("forward"),
		onCycleScopedModelBackward: () => routingGestures.cycleScopedModel("backward"),
		onShutdown: async () => {
			await termination.shutdown(0);
		},
	}).finally(() => {
		nextPromptSuggestions.cancel();
		outerHerdrReporter?.dispose();
		pantermWorkspaceDrained = true;
		void pantermWorkspaceReporter?.flush();
		userTasksInbox.dispose();
	});
	return { exitCode: 0, bootTimeMs: timer.snapshot().totalMs };
}
