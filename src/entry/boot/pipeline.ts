// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import type { createAcpElicitationChannel, createAcpInterviewChannel } from "../../acp/host-members.js";
import type { AcpHandoffControl } from "../../acp/server-options.js";
import type { RunJsonMainSessionFrame } from "../../cli/modes/run-json-schema.js";
import { writeRunDiagnostic } from "../../cli/run-failure.js";
import { startLoginEnvCapture } from "../../core/bash-exec.js";
import { formatBootTrace } from "../../core/boot-trace.js";
import type { PancodeSettings } from "../../core/config.js";
import { setAutonomousCommitProcess } from "../../core/git-commit-attribution.js";
import { consumeLauncherNotice } from "../../core/launcher-notice.js";
import { ensureProjectIgnore } from "../../core/project-ignore.js";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { applyCallRoutes, mainRoute } from "../../core/route-layers.js";
import { formatRouteTarget } from "../../core/routes.js";
import { prewarmSandboxAvailability } from "../../core/sandbox/availability.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { StartupTimer } from "../../core/startup-timer.js";
import { telemetryHub } from "../../core/telemetry/hub.js";
import { getTerminationCoordinator } from "../../core/termination.js";
import { yieldToEventLoop } from "../../core/timers.js";
import { captureProjectSurface, projectSurfaceTrustNotice } from "../../core/workspace-trust.js";
import type { ConfigContract } from "../../domains/config/contract.js";
import { createWorktreeBootRecovery } from "../../domains/dispatch/index.js";
import { ensurePancodeState } from "../../domains/install/index.js";
import { recordProductStart } from "../../domains/install/product-analytics.js";
import { primeMemoryRepositoryFingerprintAsync } from "../../domains/memory/index.js";
import { createCapabilityGate } from "../../domains/middleware/capability-gate.js";
import type { ProvidersContract } from "../../domains/providers/index.js";
import type { LlmRequestAdmission, OneShotPort } from "../../domains/providers/one-shot.js";
import { resolveModelReference } from "../../domains/providers/resolver.js";
import { resolveConnection } from "../../domains/providers/unpriced-routes.js";
import type { GitHookDriftGuard } from "../../domains/safety/hook-drift.js";
import type { FlowRestrictionSet, SafetyContract } from "../../domains/safety/index.js";
import type { ProtectedArtifactState } from "../../domains/safety/protected-artifacts.js";
import type { SafetyJudgeSeat } from "../../domains/safety/safety-judge.js";
import type { SessionMeta } from "../../domains/session/contract.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import type { HandoffServiceDeps } from "../../domains/session/handoff-service.js";
import type { SystemOne } from "../../domains/system-one/types.js";
import type {
	declareRuntimeNoticeProducer,
	EXIT_RELEASE_MS,
	releasePancodeLoadedModelsOnExit,
	setProtectedModelsProvider,
} from "../../engine/apis/residency.js";
import type {
	callReadWidth,
	callRepeatsAsRead,
	createLoopGuardRegistration,
	INTERACTIVE_LOOP_BLOCK_BUDGET,
	INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
	readOrchTurnToolCallBudget,
} from "../../engine/loop-guard.js";
import type { cwdHash } from "../../engine/session.js";
import type { wrapTextWithAnsi } from "../../engine/text-wrap.js";
import type * as InteractiveIndexModule from "../../interactive/index.js";
import type {
	actionKeyLabel,
	formatInvalidKeybindingNotice,
	validateKeybindings,
} from "../../interactive/keybinding-manager.js";
import type { BootInteractivity } from "../../interactive/terminal-lease.js";
import type { createToolProseRegistration } from "../../interactive/tool-prose-registration.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import type { ChatLoop, createChatLoop, createTurnControlRunner } from "../../session-control/chat-loop.js";
import type { clampThinkingLevel, replayCurrentSession, selectModel } from "../../session-control/index.js";
import type { BUILTIN_SLASH_COMMANDS, formatExtensionReloadNotice } from "../../session-control/slash-commands.js";
import type { createTurnOutcomeCollector } from "../../session-control/turn-outcome-collector.js";
import type { runWatchdogReview } from "../../session-control/watchdog-run.js";
import type { AskUserHandler } from "../../tools/ask-user.js";
import type { ToolBootstrapHandle } from "../../tools/bootstrap.js";
import type { KeymapView } from "../../tools/context/harness-review.js";
import type { ToolRegistry } from "../../tools/registry/contract.js";
import { startToolOffloadSweep } from "../../tools/result-shaping.js";
import type { BootOptions } from "../boot-options.js";
import type { BootResult, createProductionAutoCompact } from "../orchestrator.js";
import type { createSessionSettingsView } from "../session-settings-view.js";
import { buildBootAutonomy } from "./autonomy.js";
import { prepareBootReplay, startBootChat } from "./chat.js";
import { loadBootDomains } from "./domains.js";
import { wireBootExtensions } from "./extension-reload.js";
import { startGitHooksBaseline } from "./git-hooks-baseline.js";
import { buildBootGuards } from "./guards.js";
import { wireBootMemory } from "./memory.js";
import { buildBootRegistry } from "./registry.js";
import { resolveBootResume } from "./resume.js";
import { startBootSession } from "./session-start.js";
import { buildBootSettings } from "./settings.js";
import type { BootSurfaceCells, BootSurfaceInput } from "./surface.js";
import { buildBootSystemOne } from "./system-one.js";
import { registerBootTools } from "./tools.js";
import { registerBootTurnHooks } from "./turn-hooks.js";

/**
 * Values from Stage 0 seams and orchestrator-local helpers handed into the boot pipeline so `src/entry/orchestrator.ts`
 * stays the sole value importer of protected Stage 0 modules (rule6).
 */
export interface BootPipelineSeams {
	actionKeyLabel: typeof actionKeyLabel;
	bindAcpHandoff: (deps: HandoffServiceDeps) => AcpHandoffControl;
	buildBanner: () => string;
	BUILTIN_SLASH_COMMANDS: typeof BUILTIN_SLASH_COMMANDS;
	callReadWidth: typeof callReadWidth;
	callRepeatsAsRead: typeof callRepeatsAsRead;
	clampThinkingLevel: typeof clampThinkingLevel;
	createAcpElicitationChannel: typeof createAcpElicitationChannel;
	createAcpInterviewChannel: typeof createAcpInterviewChannel;
	createChatLoop: typeof createChatLoop;
	createLoopGuardRegistration: typeof createLoopGuardRegistration;
	createProductionAutoCompact: typeof createProductionAutoCompact;
	createSystemOneOneShot: (providers: ProvidersContract, admitRequest: LlmRequestAdmission) => OneShotPort;
	createToolProseRegistration: typeof createToolProseRegistration;
	createTurnControlRunner: typeof createTurnControlRunner;
	createTurnOutcomeCollector: typeof createTurnOutcomeCollector;
	cwdHash: typeof cwdHash;
	emitQuotaNotice: ReturnType<typeof declareRuntimeNoticeProducer<"stress">>;
	EXIT_RELEASE_MS: typeof EXIT_RELEASE_MS;
	formatExtensionReloadNotice: typeof formatExtensionReloadNotice;
	formatInvalidKeybindingNotice: typeof formatInvalidKeybindingNotice;
	INTERACTIVE_LOOP_BLOCK_BUDGET: typeof INTERACTIVE_LOOP_BLOCK_BUDGET;
	INTERACTIVE_SAME_CALL_BLOCK_LIMIT: typeof INTERACTIVE_SAME_CALL_BLOCK_LIMIT;
	loadInteractiveIndex: () => Promise<typeof InteractiveIndexModule>;
	printJsonSessionHeader: (
		meta: SessionMeta | null,
		settings: Readonly<PancodeSettings>,
	) => RunJsonMainSessionFrame | null;
	projectKeymap: (settings: Readonly<PancodeSettings>) => KeymapView;
	readFlowSessionEntries: (sessionId: string) => ReadonlyArray<unknown>;
	readOrchTurnToolCallBudget: typeof readOrchTurnToolCallBudget;
	readRecentSessionEntriesForContract: {
		(sessionId: string): SessionEntry[];
		(sessionId: string | undefined): SessionEntry[] | null;
	};
	readSessionEntriesForCompact: (sessionId: string) => SessionEntry[];
	releasePancodeLoadedModelsOnExit: typeof releasePancodeLoadedModelsOnExit;
	replayCurrentSession: typeof replayCurrentSession;
	runWatchdogReview: typeof runWatchdogReview;
	selectModel: typeof selectModel;
	setProtectedModelsProvider: typeof setProtectedModelsProvider;
	validateKeybindings: typeof validateKeybindings;
	wrapTextWithAnsi: typeof wrapTextWithAnsi;
}

interface BootPipelineCells {
	askUserBridge: AskUserHandler | undefined;
	chat: ChatLoop | undefined;
	effectiveSettingsForDispatch: (() => Readonly<PancodeSettings>) | null;
	flowRestrictionsForDispatch: (() => FlowRestrictionSet | null) | null;
	getCurrentSettings: ReturnType<typeof createSessionSettingsView>["getCurrentSettings"] | undefined;
	protectedArtifactStateForDispatch: (() => ProtectedArtifactState) | null;
	registryState: ReturnType<typeof buildBootRegistry>["registryState"] | undefined;
	safety: SafetyContract | undefined;
	safetyJudgeOneShot: OneShotPort | undefined;
	sessionOriginForDispatch: (() => { id: string; cwdHash: string; parentSessionId?: string | null } | null) | null;
	systemOne: SystemOne | undefined;
	toolBootstrap: ToolBootstrapHandle | undefined;
	toolRegistry: ToolRegistry | undefined;
	workerAskJudgeForDispatch: {
		seat: () => SafetyJudgeSeat;
		autonomy: () => AutonomyLevel;
		operatorAutonomy: () => AutonomyLevel;
		hookDrift: () => GitHookDriftGuard;
	} | null;
}

function requireBound<T>(value: T | undefined, name: string): T {
	if (value === undefined) throw new ReferenceError(`${name} accessed before initialization`);
	return value;
}

async function initBootPreamble(options: BootOptions, wrapText: typeof wrapTextWithAnsi) {
	const { registerRunningBuild } = await import("../../core/running-build.js");
	const bootSurface = options.acp ? "acp" : options.headless ? "run" : "tui";
	registerRunningBuild(bootSurface);
	// Only a headless run commits autonomously; TUI and ACP sessions keep the human author at any autonomy.
	setAutonomousCommitProcess(bootSurface === "run");
	// Every session this boot opens names its surface in the live record (#439).
	(await import("../../lib/heartbeat/heartbeat.js")).configureSessionHeartbeat({
		surface: bootSurface,
		terminate: (notice) => {
			const termination = getTerminationCoordinator();
			termination.notice(notice);
			void termination.shutdown(143);
		},
		signalNotice: (explain) => getTerminationCoordinator().explainSignal(explain),
	});
	const capabilityGate = createCapabilityGate();
	const bootStdout = (text: string): void => {
		if (options.terminalLease) options.terminalLease.writeDiagnostic("stdout", text);
		else process.stdout.write(text);
	};
	const bootStderr = (text: string): void => {
		if (options.terminalLease) options.terminalLease.writeDiagnostic("stderr", text);
		else process.stderr.write(text);
	};
	const timer = new StartupTimer(
		options.terminalLease
			? (phase, detail) => {
					const line = formatBootTrace(phase, detail);
					if (line) options.terminalLease?.deferDiagnostic("stderr", line);
				}
			: undefined,
	);
	const termination = getTerminationCoordinator();
	/** Start the spilled tool-output sweep once the surface first answers, off the boot path. */
	let bootRecorded = false;
	const recordBoot = (_interactivity?: BootInteractivity): void => {
		if (bootRecorded) return;
		bootRecorded = true;
		termination.onTerminate(startToolOffloadSweep());
		void recordProductStart();
	};
	// The Stage 0 shell answers the terminal only when the event loop turns.
	// Boot yields at each phase boundary, so typing, submits, Ctrl+C, resize and
	// signals are handled while Stage 1 hydrates. Once Ctrl+C or a signal closes
	// the lease, hydration stops at the next boundary and the shutdown that
	// closed the lease owns the exit.
	const lease = options.terminalLease;
	const bootPhaseBoundary = lease
		? async (): Promise<void> => {
				// The first immediate of a phase that began in an I/O callback runs before the loop polls again, so it reads no
				// key; the second one follows a poll wherever the phase began.
				await yieldToEventLoop();
				await yieldToEventLoop();
				lease.abortSignal.throwIfAborted();
			}
		: undefined;
	const bus = telemetryHub();
	termination.installSignalHandlers({ textWrapper: wrapText });

	ensurePancodeState();
	// A `.pancode/` without PanCode's own ignore file gets one on open.
	const projectRoot = pancodeProjectRoot(process.cwd());
	if (existsSync(join(projectRoot, ".pancode"))) ensureProjectIgnore(projectRoot);
	// The leased TUI turns boot diagnostics into transcript notices. Without a
	// lease (instant shell off) stderr would print before the first frame, so
	// the interactive boot holds trust notices for the transcript instead (C-4).
	const holdTrustNotices =
		options.terminalLease === undefined &&
		!options.headless &&
		options.acp === undefined &&
		process.env.PANCODE_INTERACTIVE === "1";
	const heldTrustNotices: string[] = [...(options.trustCardNotices ?? [])];
	if (options.trustCardNotices === undefined) {
		for (const surface of ["safety", "settings", "extensions", "plugins"] as const) {
			const snapshot = captureProjectSurface(process.cwd(), surface);
			if (snapshot.verdict === "trusted") continue;
			for (const file of snapshot.files) {
				if (file.text !== null || file.error !== undefined) {
					const notice = projectSurfaceTrustNotice(snapshot, file.path);
					// The tag tells a stderr reader which program spoke; a notice inside PanCode needs no tag and showed it raw.
					if (holdTrustNotices) heldTrustNotices.push(notice);
					else bootStderr(`[pancode:trust] ${notice}\n`);
				}
			}
		}
	}
	timer.mark("install check");

	// Every surface reads the sandbox probe right after boot: a headless run's first prompt, ACP's session/new
	// autonomyPosture, and the interactive footer as Stage 1 hydrates. Starting it here overlaps the bwrap probe with
	// domain loading so none of them blocks the event loop on it.
	void prewarmSandboxAvailability();
	const hookBaseline = startGitHooksBaseline(process.cwd());
	const memoryFingerprint = primeMemoryRepositoryFingerprintAsync(process.cwd());
	// A hard-killed coordinator leaves compete groups and task worktrees behind.
	// Their recovery starts once the first frame is up; dispatch holds its ledger
	// scan and every admission until it settles.
	const worktreeRecovery = createWorktreeBootRecovery({
		cwd: process.cwd(),
		...(options.startupSettings ? { worktreeRootSetting: options.startupSettings.fleet.worktrees.root } : {}),
	});
	// The first turn since the orchestrator graph loaded.
	await bootPhaseBoundary?.();
	return {
		bootPhaseBoundary,
		bootStderr,
		bootStdout,
		bus,
		capabilityGate,
		heldTrustNotices,
		hookBaseline,
		lease,
		memoryFingerprint,
		recordBoot,
		termination,
		timer,
		worktreeRecovery,
	};
}

type BootPreamble = Awaited<ReturnType<typeof initBootPreamble>>;

async function resolveInitialBootRoute(params: {
	options: BootOptions;
	config: ConfigContract | undefined;
	providers: ProvidersContract;
	bootStderr: (text: string) => void;
	termination: ReturnType<typeof getTerminationCoordinator>;
	timer: StartupTimer;
}): Promise<{ kind: "exit"; result: BootResult } | { kind: "ok"; settings: PancodeSettings }> {
	const { options, config, providers, bootStderr, termination, timer } = params;
	// Live routing is owned by this process. Seed it once from saved settings
	// (with any headless CLI overrides baked in); from here on every consumer
	// reads the effective view — shared snapshot + session routing overlay — so
	// another process writing settings.yaml can update defaults and the
	// connection catalog but never redirect this session's routing.
	// `run --connection/--model` and the interactive `pancode --connection/--model` seed the session route the same way.
	const routeRequest = options.headless ?? options.route;
	let initialRoutingSettings = applyCallRoutes(effectiveSettings(config), routeRequest);
	if (options.headless?.autonomy !== undefined) {
		initialRoutingSettings.safety.autonomy = options.headless.autonomy;
	}
	if (routeRequest?.model !== undefined) {
		// An explicit typed model resolves once, before the concrete session route is seeded (#416).
		try {
			await providers.probeAllLive();
		} catch (err) {
			bootStderr(
				`PanCode: model refresh failed; resolving cached catalog: ${err instanceof Error ? err.message : String(err)}\n`,
			);
		}
		const initialMain = mainRoute(initialRoutingSettings);
		const selected = resolveModelReference(routeRequest.model, providers, {
			use: "chat",
			...(initialMain?.connection ? { preferConnection: initialMain.connection } : {}),
		});
		if (selected.ref) {
			const thinkingLevel = routeRequest.thinking ?? selected.ref.thinkingLevel ?? initialMain?.thinkingLevel ?? null;
			initialRoutingSettings = applyCallRoutes(initialRoutingSettings, {
				...routeRequest,
				routes: {
					...(routeRequest.routes ?? {}),
					main: formatRouteTarget({
						connection: selected.ref.connection,
						model: selected.ref.model,
						thinkingLevel,
					}),
				},
			});
			if (selected.warning) bootStderr(`PanCode: ${selected.warning}\n`);
		} else if (selected.error || options.apiKey) {
			const exitCode = options.apiKey || /^no models match|not chat-eligible/u.test(selected.error ?? "") ? 2 : 1;
			const reason = selected.error ?? "--api-key supplied but the model connection could not be resolved";
			if (options.headless) writeRunDiagnostic(`pancode run: ${reason}\n`);
			else bootStderr(`pancode: ${reason}\n`);
			await termination.shutdown(exitCode);
			return { kind: "exit", result: { exitCode, bootTimeMs: timer.snapshot().totalMs } };
		}
	}
	return { kind: "ok", settings: initialRoutingSettings };
}

async function runBootFoundation(
	preamble: BootPreamble,
	options: BootOptions,
	seams: BootPipelineSeams,
	cells: BootPipelineCells,
) {
	const {
		bootPhaseBoundary,
		bootStderr,
		bootStdout,
		bus,
		capabilityGate,
		heldTrustNotices,
		lease,
		termination,
		timer,
		worktreeRecovery,
	} = preamble;
	const domains = await loadBootDomains({
		bootPhaseBoundary,
		bootStderr,
		BUILTIN_SLASH_COMMANDS: seams.BUILTIN_SLASH_COMMANDS,
		bus,
		capabilityGate,
		createAcpElicitationChannel: seams.createAcpElicitationChannel,
		createAcpInterviewChannel: seams.createAcpInterviewChannel,
		options,
		termination,
		timer,
		worktreeRecovery,
		cells: {
			get askUserBridge() {
				return requireBound(cells.askUserBridge, "askUserBridge");
			},
			get effectiveSettingsForDispatch() {
				return cells.effectiveSettingsForDispatch;
			},
			get flowRestrictionsForDispatch() {
				return cells.flowRestrictionsForDispatch;
			},
			get getCurrentSettings() {
				return requireBound(cells.getCurrentSettings, "getCurrentSettings");
			},
			get protectedArtifactStateForDispatch() {
				return cells.protectedArtifactStateForDispatch;
			},
			get registryState() {
				return requireBound(cells.registryState, "registryState");
			},
			get safety() {
				return cells.safety;
			},
			get sessionOriginForDispatch() {
				return cells.sessionOriginForDispatch;
			},
			get workerAskJudgeForDispatch() {
				return cells.workerAskJudgeForDispatch;
			},
		},
	});

	bus.emit("session.started", { at: Date.now() });
	timer.mark("session_start fired");

	const acpMode = options.acp !== undefined;
	const interactive = !options.headless && !acpMode && process.env.PANCODE_INTERACTIVE === "1";
	if (interactive || acpMode) domains.dispatch?.warmRouteHistory?.();
	// Headless and ACP boots paint no frame; recovery starts with the session.
	if (!interactive) void worktreeRecovery.start();
	if (!interactive && !options.headless && !acpMode) {
		bootStdout(seams.buildBanner());
		if (process.env.PANCODE_TIMING === "1") bootStdout(`${timer.report()}\n`);
	}

	const config = domains.result.getContract("config");
	const providers = domains.result.getContract("providers");
	timer.mark("providers resolved");

	if (!interactive && !options.headless && !acpMode) {
		bootStdout(`${chalk.dim("  (non-interactive boot. pass PANCODE_INTERACTIVE=1 to launch the TUI.)")}\n`);
		await termination.shutdown(0);
		return { kind: "exit" as const, result: { exitCode: 0, bootTimeMs: timer.snapshot().totalMs } };
	}

	const launcherNotice = options.launcherNotice ?? consumeLauncherNotice(process.env);
	const sessionStart = await startBootSession({
		heldTrustNotices,
		launcherNotice,
		interactive,
		middlewareDomain: domains.middlewareDomain,
		providers,
		readFlowSessionEntries: seams.readFlowSessionEntries,
		result: domains.result,
		telemetryDomain: domains.telemetryDomain,
		cells: {
			get flowRestrictionsForDispatch() {
				return cells.flowRestrictionsForDispatch;
			},
			set flowRestrictionsForDispatch(value) {
				cells.flowRestrictionsForDispatch = value;
			},
			get sessionOriginForDispatch() {
				return cells.sessionOriginForDispatch;
			},
			set sessionOriginForDispatch(value) {
				cells.sessionOriginForDispatch = value;
			},
		},
	});
	cells.safety = sessionStart.safety;
	// Registered after `domains.result.stop` so all session writers closed by shutdown are at rest before flushing.
	termination.onPersist(() => sessionStart.flowLedger.flushPending());
	const { dispatch } = domains;
	const { safety, telemetry, middleware, middlewareRegistrar } = sessionStart;
	if (!providers || !dispatch || !telemetry || !safety || !middleware || !middlewareRegistrar) {
		bootStderr(
			"PanCode: chat mode requires safety + middleware + providers + dispatch + telemetry contracts; aborting.\n",
		);
		await termination.shutdown(1);
		return { kind: "exit" as const, result: { exitCode: 1, bootTimeMs: timer.snapshot().totalMs } };
	}

	const { resumeState } = resolveBootResume({
		bootStderr,
		bus,
		interactive,
		options,
		session: sessionStart.session,
		termination,
	});
	const savedWorkspaceResumeFatal = options.pantermWorkspace?.savedSessionId !== undefined;
	if (resumeState.headlessResumeFailure !== null && !options.headless && !savedWorkspaceResumeFatal)
		sessionStart.initialNotices.push(`Nothing resumed: ${resumeState.headlessResumeFailure}. This is a fresh session.`);
	else if (resumeState.headlessResumeFailure !== null) {
		if (options.headless) {
			writeRunDiagnostic(`pancode run: ${resumeState.headlessResumeFailure}\n`, resumeState.headlessResumeSlug);
		} else {
			// Release any active Stage 0 terminal lease before explaining a failed saved-tab resume in the pane.
			await lease?.fail();
			process.stderr.write(`pancode: cannot open saved workspace tab: ${resumeState.headlessResumeFailure}\n`);
		}
		await termination.shutdown(2);
		return { kind: "exit" as const, result: { exitCode: 2, bootTimeMs: timer.snapshot().totalMs } };
	}

	const guards = buildBootGuards({
		acpMode,
		bus,
		config,
		createLoopGuardRegistration: seams.createLoopGuardRegistration,
		emitQuotaNotice: seams.emitQuotaNotice,
		interactive,
		INTERACTIVE_LOOP_BLOCK_BUDGET: seams.INTERACTIVE_LOOP_BLOCK_BUDGET,
		INTERACTIVE_SAME_CALL_BLOCK_LIMIT: seams.INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
		middlewareRegistrar,
		readOrchTurnToolCallBudget: seams.readOrchTurnToolCallBudget,
		safety,
		session: sessionStart.session,
		termination,
		cells: {
			get effectiveSettingsForDispatch() {
				return cells.effectiveSettingsForDispatch;
			},
			get protectedArtifactStateForDispatch() {
				return cells.protectedArtifactStateForDispatch;
			},
			set protectedArtifactStateForDispatch(value) {
				cells.protectedArtifactStateForDispatch = value;
			},
		},
	});

	await preamble.memoryFingerprint;
	const memory = wireBootMemory({
		admitModelFlow: sessionStart.admitModelFlow,
		bus,
		config,
		flowLedger: sessionStart.flowLedger,
		memoryOwner: domains.memoryOwner,
		middlewareRegistrar,
		options,
		providers,
		result: domains.result,
		session: sessionStart.session,
		telemetry,
		termination,
		cells: {
			get chat() {
				return requireBound(cells.chat, "chat");
			},
			get effectiveSettingsForDispatch() {
				return cells.effectiveSettingsForDispatch;
			},
			get getCurrentSettings() {
				return requireBound(cells.getCurrentSettings, "getCurrentSettings");
			},
		},
	});

	const extensionsBoot = wireBootExtensions({
		bus,
		config,
		contextDomain: sessionStart.contextDomain,
		extensions: sessionStart.extensions,
		formatExtensionReloadNotice: seams.formatExtensionReloadNotice,
		initialNotices: sessionStart.initialNotices,
		interactive,
		middlewareRegistrar,
		options,
		session: sessionStart.session,
		cells: {
			get chat() {
				return requireBound(cells.chat, "chat");
			},
			get toolBootstrap() {
				return requireBound(cells.toolBootstrap, "toolBootstrap");
			},
			get workerHookSource() {
				return domains.domainsState.workerHookSource;
			},
			set workerHookSource(value) {
				domains.domainsState.workerHookSource = value;
			},
		},
	});

	await bootPhaseBoundary?.();
	extensionsBoot.extensionReload.applyBoot();
	middlewareRegistrar.registerHook(guards.protectedArtifactsGuard);
	extensionsBoot.extensionsState.bootHookNotices = false;
	// The interactive graph loads while Stage 0 takes keys, before the chat loop starts producers whose notices reach
	// only the built application, so the import that starts the application finds it loaded. Fleet history loads later.
	if (lease) await seams.loadInteractiveIndex();
	const hookBaseline = await preamble.hookBaseline;
	// A lease closed during either wait stops boot here, before anything builds against it.
	await bootPhaseBoundary?.();

	const autonomy = buildBootAutonomy({
		acpMode,
		admitModelFlow: sessionStart.admitModelFlow,
		bus,
		capabilityGate,
		config,
		flowLedger: sessionStart.flowLedger,
		hookBaseline,
		interactive,
		middlewareRegistrar,
		options,
		prompts: sessionStart.prompts,
		providers,
		resources: sessionStart.resources,
		safety,
		session: sessionStart.session,
		cells: {
			get chat() {
				return requireBound(cells.chat, "chat");
			},
			get effectiveSettingsForDispatch() {
				return cells.effectiveSettingsForDispatch;
			},
			get getCurrentSettings() {
				return requireBound(cells.getCurrentSettings, "getCurrentSettings");
			},
			get safetyJudgeOneShot() {
				return requireBound(cells.safetyJudgeOneShot, "safetyJudgeOneShot");
			},
			get systemOne() {
				return requireBound(cells.systemOne, "systemOne");
			},
			get toolRegistry() {
				return requireBound(cells.toolRegistry, "toolRegistry");
			},
			get workerAskJudgeForDispatch() {
				return cells.workerAskJudgeForDispatch;
			},
			set workerAskJudgeForDispatch(value) {
				cells.workerAskJudgeForDispatch = value;
			},
		},
	});

	const registry = buildBootRegistry({
		acpInterviewChannel: domains.acpInterviewChannel,
		acpMode,
		activePathEntries: guards.activePathEntries,
		autonomyWindow: autonomy.autonomyWindow,
		bus,
		flowLedger: sessionStart.flowLedger,
		flowPort: sessionStart.flowPort,
		hookDrift: autonomy.hookDrift,
		loopGuard: guards.loopGuard,
		middleware,
		middlewareToolChoice: autonomy.middlewareToolChoice,
		operatorReturned: autonomy.operatorReturned,
		options,
		protectedArtifactsGuard: guards.protectedArtifactsGuard,
		resolveAdmissionAutonomy: autonomy.resolveAdmissionAutonomy,
		resolveEffectiveAutonomy: autonomy.resolveEffectiveAutonomy,
		safety,
		safetyJudge: autonomy.safetyJudge,
		session: sessionStart.session,
		sessionCodeConsent: extensionsBoot.sessionCodeConsent,
		unattendedYolo: autonomy.unattendedYolo,
		cells: {
			get getCurrentSettings() {
				return requireBound(cells.getCurrentSettings, "getCurrentSettings");
			},
			get toolBootstrap() {
				return requireBound(cells.toolBootstrap, "toolBootstrap");
			},
		},
	});
	cells.askUserBridge = registry.askUserBridge;
	cells.registryState = registry.registryState;
	cells.toolRegistry = registry.toolRegistry;

	return {
		kind: "ok" as const,
		acpMode,
		autonomy,
		config,
		dispatch,
		domains,
		extensionsBoot,
		guards,
		interactive,
		memory,
		middleware,
		middlewareRegistrar,
		providers,
		registry,
		resumeState,
		safety,
		sessionStart,
		telemetry,
	};
}

type BootFoundation = Extract<Awaited<ReturnType<typeof runBootFoundation>>, { kind: "ok" }>;

async function runBootRuntime(
	preamble: BootPreamble,
	foundation: BootFoundation,
	options: BootOptions,
	seams: BootPipelineSeams,
	cells: BootPipelineCells,
): Promise<{ kind: "exit"; result: BootResult } | { kind: "surface"; surface: BootSurfaceInput }> {
	const { bootPhaseBoundary, bootStderr, bus, capabilityGate, recordBoot, termination, timer, worktreeRecovery } =
		preamble;
	const {
		acpMode,
		autonomy,
		config,
		dispatch,
		domains,
		extensionsBoot,
		guards,
		interactive,
		memory,
		middleware,
		middlewareRegistrar,
		providers,
		registry,
		resumeState,
		safety,
		sessionStart,
		telemetry,
	} = foundation;

	// The runtime wiring starts on its own loop turn, after the foundation's.
	await bootPhaseBoundary?.();
	// The effective view has to exist before anything below composes against it.
	// `systemOne.bound()` reads it while the tool registry is assembled.
	const routeOutcome = await resolveInitialBootRoute({ options, config, providers, bootStderr, termination, timer });
	if (routeOutcome.kind === "exit") return routeOutcome;

	const settings = buildBootSettings({
		bus,
		clampThinkingLevel: seams.clampThinkingLevel,
		config,
		initialNotices: sessionStart.initialNotices,
		initialRoutingSettings: routeOutcome.settings,
		interactive,
		options,
		providers,
		selectModel: seams.selectModel,
		session: sessionStart.session,
		yoloRefusal: autonomy.yoloRefusal,
	});
	cells.getCurrentSettings = settings.getCurrentSettings;
	cells.effectiveSettingsForDispatch = settings.getCurrentSettings;
	void startLoginEnvCapture(); // after getCurrentSettings: building the capture's env reads unattendedYolo
	settings.startSessionSettings((hook) => termination.onDrain(hook));

	const systemOneBoot = buildBootSystemOne({
		createSystemOneOneShot: seams.createSystemOneOneShot,
		cwdHash: seams.cwdHash,
		flowLedger: sessionStart.flowLedger,
		getCurrentSettings: settings.getCurrentSettings,
		options,
		providers,
		result: domains.result,
		session: sessionStart.session,
		telemetry,
		unattendedYolo: autonomy.unattendedYolo,
	});
	cells.safetyJudgeOneShot = systemOneBoot.safetyJudgeOneShot;
	cells.systemOne = systemOneBoot.systemOne;

	const tools = registerBootTools({
		acpElicitationChannel: domains.acpElicitationChannel,
		acpInterviews: domains.acpInterviews,
		acpMode,
		agents: sessionStart.agents,
		askUserBridge: registry.askUserBridge,
		backgroundWork: registry.backgroundWork,
		bootStderr,
		bus,
		capabilityGate,
		config,
		createRoutedSession: settings.createRoutedSession,
		decisionBoard: registry.decisionBoard,
		dispatch,
		extensionReload: extensionsBoot.extensionReload,
		flowLedger: sessionStart.flowLedger,
		flowPort: sessionStart.flowPort,
		formatInvalidKeybindingNotice: seams.formatInvalidKeybindingNotice,
		getCurrentSettings: settings.getCurrentSettings,
		initialNotices: sessionStart.initialNotices,
		interactive,
		memoryEnabledNow: memory.memoryEnabledNow,
		memoryOwner: domains.memoryOwner,
		memoryWorkspaceRoot: memory.memoryWorkspaceRoot,
		options,
		persistSavedMutation: settings.persistSavedMutation,
		reloadSavedRoutes: settings.reloadSavedRoutes,
		projectKeymap: seams.projectKeymap,
		providers,
		reportSession: registry.reportSession,
		resolveAdmissionAutonomy: autonomy.resolveAdmissionAutonomy,
		resolvedSettings: guards.resolvedSettings,
		resolveEffectiveAutonomy: autonomy.resolveEffectiveAutonomy,
		restoreResumedRoute: settings.restoreResumedRoute,
		result: domains.result,
		resumedSessionAtBoot: resumeState.resumedSessionAtBoot,
		safety,
		session: sessionStart.session,
		sessionCodeConsent: extensionsBoot.sessionCodeConsent,
		setProtectedModelsProvider: seams.setProtectedModelsProvider,
		systemOne: systemOneBoot.systemOne,
		taskBoard: registry.taskBoard,
		taskMemoryBank: memory.taskMemoryBank,
		telemetry,
		termination,
		toolRegistry: registry.toolRegistry,
		userTasks: registry.userTasks,
		validateKeybindings: seams.validateKeybindings,
		cells: {
			get askUserHandler() {
				return registry.registryState.askUserHandler;
			},
			get chat() {
				return requireBound(cells.chat, "chat");
			},
			get deferredWatchdogNoticeSink() {
				return memory.memoryState.deferredWatchdogNoticeSink;
			},
			get reportReviewOpener() {
				return registry.registryState.reportReviewOpener;
			},
		},
	});
	cells.toolBootstrap = tools.toolBootstrap;

	if (options.apiKey) {
		const connection = resolveConnection(providers, mainRoute(settings.getCurrentSettings())?.connection ?? null);
		const runtime = connection ? providers.getRuntime(connection.runtime) : null;
		if (!connection || !runtime) {
			bootStderr("PanCode: --api-key supplied but no active orchestrator connection could be resolved; refusing.\n");
			await termination.shutdown(2);
			return { kind: "exit", result: { exitCode: 2, bootTimeMs: timer.snapshot().totalMs } };
		}
		providers.auth.setRuntimeOverrideForConnection(connection, runtime, options.apiKey);
	}

	const turnHooks = registerBootTurnHooks({
		acpMode,
		actionKeyLabel: seams.actionKeyLabel,
		agents: sessionStart.agents,
		autonomyWindow: autonomy.autonomyWindow,
		backgroundWork: registry.backgroundWork,
		bootStderr,
		bus,
		callReadWidth: seams.callReadWidth,
		callRepeatsAsRead: seams.callRepeatsAsRead,
		createToolProseRegistration: seams.createToolProseRegistration,
		createTurnControlRunner: seams.createTurnControlRunner,
		createTurnOutcomeCollector: seams.createTurnOutcomeCollector,
		dispatch,
		effectiveSettingsForDispatch: settings.getCurrentSettings,
		fleetRuns: tools.toolBootstrap.fleetRuns,
		getCurrentSettings: settings.getCurrentSettings,
		interactive,
		memoryWorkspaceRoot: memory.memoryWorkspaceRoot,
		middlewareRegistrar,
		options,
		prompts: sessionStart.prompts,
		readRecentSessionEntriesForContract: seams.readRecentSessionEntriesForContract,
		resolveEffectiveAutonomy: autonomy.resolveEffectiveAutonomy,
		restoreResumedRoute: settings.restoreResumedRoute,
		runWatchdogReview: seams.runWatchdogReview,
		safety,
		session: sessionStart.session,
		taskBoard: registry.taskBoard,
		telemetry,
		termination,
		unattendedYolo: autonomy.unattendedYolo,
		userTasks: registry.userTasks,
		cells: {
			get askUserHandler() {
				return registry.registryState.askUserHandler;
			},
			get chat() {
				return requireBound(cells.chat, "chat");
			},
			get deferredWatchdogNoticeSink() {
				return memory.memoryState.deferredWatchdogNoticeSink;
			},
		},
	});

	// A child Panos launched with `PANCODE_MAIL_LAUNCH` needs its own session before the chat loop starts so
	// `createMailDelivery` opens its mail host, claims the launch and delivers its first task without waiting for typing.
	if (
		interactive &&
		!resumeState.resumedSessionAtBoot &&
		sessionStart.session !== undefined &&
		sessionStart.session.current() === null &&
		(process.env.PANCODE_MAIL_LAUNCH?.trim() ?? "").length > 0
	) {
		settings.createRoutedSession();
	}

	if (resumeState.resumedSessionAtBoot) await bootPhaseBoundary?.();
	const buildResumedMessages = prepareBootReplay(
		resumeState.resumedSessionAtBoot ? sessionStart.session : undefined,
		turnHooks.readCurrentSessionEntries,
		seams.replayCurrentSession,
	);
	// The last boundary before the application. Once the chat loop starts, its producers' notices reach only the
	// built application, so the loop and the application are built in the same turn.
	await bootPhaseBoundary?.();
	const chatBoot = startBootChat({
		acpInterviews: domains.acpInterviews,
		acpMode,
		admitModelFlow: sessionStart.admitModelFlow,
		askUserBridge: registry.askUserBridge,
		autonomyWindow: autonomy.autonomyWindow,
		backgroundWork: registry.backgroundWork,
		beforeTurnRecorded: memory.beforeTurnRecorded,
		bootStderr,
		bus,
		config,
		contextDomain: sessionStart.contextDomain,
		createChatLoop: seams.createChatLoop,
		createProductionAutoCompact: seams.createProductionAutoCompact,
		decisionBoard: registry.decisionBoard,
		dispatch,
		EXIT_RELEASE_MS: seams.EXIT_RELEASE_MS,
		extensionReload: extensionsBoot.extensionReload,
		extensions: sessionStart.extensions,
		flowLedger: sessionStart.flowLedger,
		getCurrentSettings: settings.getCurrentSettings,
		teamRoutes: settings.teamRoutes,
		getReadySkillCount: autonomy.getReadySkillCount,
		isSkillStillAvailable: autonomy.isSkillStillAvailable,
		interactive,
		jobHost: tools.jobHost,
		loopGuard: guards.loopGuard,
		memoryEnabledNow: memory.memoryEnabledNow,
		memoryGuardian: memory.memoryState.memoryGuardian,
		memoryIntervention: memory.memoryIntervention,
		memoryOwner: domains.memoryOwner,
		memoryReader: tools.memoryReader,
		memoryRouteAvailable: memory.memoryRouteAvailable,
		readMemoryStore: tools.readTurnMemorySnapshot,
		middleware,
		middlewareToolChoice: autonomy.middlewareToolChoice,
		operatorReturned: autonomy.operatorReturned,
		options,
		prompts: sessionStart.prompts,
		protectedArtifactsGuard: guards.protectedArtifactsGuard,
		providers,
		readCurrentSessionEntries: turnHooks.readCurrentSessionEntries,
		readOrchTurnToolCallBudget: seams.readOrchTurnToolCallBudget,
		releasePancodeLoadedModelsOnExit: seams.releasePancodeLoadedModelsOnExit,
		buildResumedMessages,
		replayCurrentSession: seams.replayCurrentSession,
		resolveEffectiveAutonomy: autonomy.resolveEffectiveAutonomy,
		resumedSessionAtBoot: resumeState.resumedSessionAtBoot,
		runtimeHooks: extensionsBoot.runtimeHooks,
		safety,
		seedOutcomeFromSession: turnHooks.seedOutcomeFromSession,
		session: sessionStart.session,
		sessionScheduling: systemOneBoot.sessionScheduling,
		systemOne: systemOneBoot.systemOne,
		taskEstablished: turnHooks.taskEstablished,
		taskMemoryBank: memory.taskMemoryBank,
		telemetry,
		termination,
		toolBootstrap: tools.toolBootstrap,
		toolRegistry: registry.toolRegistry,
		turnControl: turnHooks.turnControl,
		turnOutcomeCollector: turnHooks.turnOutcomeCollector,
		visionSidecar: tools.visionSidecar,
		cells: {
			get declaredCompletionFacts() {
				return turnHooks.turnHookState.declaredCompletionFacts;
			},
			get deferredMemoryReminderSink() {
				return memory.memoryState.deferredMemoryReminderSink;
			},
			set deferredMemoryReminderSink(value) {
				memory.memoryState.deferredMemoryReminderSink = value;
			},
			get deferredWatchdogNoticeSink() {
				return memory.memoryState.deferredWatchdogNoticeSink;
			},
			set deferredWatchdogNoticeSink(value) {
				memory.memoryState.deferredWatchdogNoticeSink = value;
			},
			get isChatStreaming() {
				return memory.memoryState.isChatStreaming;
			},
			set isChatStreaming(value) {
				memory.memoryState.isChatStreaming = value;
			},
			get lastMemoryPromptRuntimeId() {
				return tools.toolState.lastMemoryPromptRuntimeId;
			},
			set lastMemoryPromptRuntimeId(value) {
				tools.toolState.lastMemoryPromptRuntimeId = value;
			},
			get operatorTask() {
				return tools.toolState.operatorTask;
			},
			set operatorTask(value) {
				tools.toolState.operatorTask = value;
			},
			get outcomeSessionId() {
				return turnHooks.turnHookState.outcomeSessionId;
			},
		},
	});
	cells.chat = chatBoot.chat;

	// The surface tails in src/entry/boot/ read the wired session through `surface`
	// and mutable phase state through `surfaceCells`.
	const surfaceCells: BootSurfaceCells = {
		get activeAcpSessionAutonomy() {
			return autonomy.autonomyState.activeAcpSessionAutonomy;
		},
		set activeAcpSessionAutonomy(value) {
			autonomy.autonomyState.activeAcpSessionAutonomy = value;
		},
		get askUserHandler() {
			return registry.registryState.askUserHandler;
		},
		set askUserHandler(value) {
			registry.registryState.askUserHandler = value;
		},
		get creditedRunChecks() {
			return turnHooks.turnHookState.creditedRunChecks;
		},
		get lastAutonomyHalt() {
			return autonomy.autonomyState.lastAutonomyHalt;
		},
		get reportReviewOpener() {
			return registry.registryState.reportReviewOpener;
		},
		set reportReviewOpener(value) {
			registry.registryState.reportReviewOpener = value;
		},
		get resumedSessionAtBoot() {
			return resumeState.resumedSessionAtBoot;
		},
		get unsubscribeDispatchShutdown() {
			return domains.domainsState.unsubscribeDispatchShutdown;
		},
		get yoloHeldAtBoot() {
			return settings.settingsState.yoloHeldAtBoot;
		},
	};
	const surface: BootSurfaceInput = {
		acpElicitationChannel: domains.acpElicitationChannel,
		acpInterviewChannel: domains.acpInterviewChannel,
		acpInterviews: domains.acpInterviews,
		acpWorkerPermissions: domains.acpWorkerPermissions,
		activePathEntries: guards.activePathEntries,
		agents: sessionStart.agents,
		applySettingsBlob: settings.applySettingsBlob,
		askUserBridge: registry.askUserBridge,
		autonomyWindow: autonomy.autonomyWindow,
		backgroundWork: registry.backgroundWork,
		beforeShellEntryRecorded: memory.beforeShellEntryRecorded,
		beginChatSettlement: chatBoot.beginChatSettlement,
		bindAcpHandoff: seams.bindAcpHandoff,
		bumpSessionState: settings.bumpSessionState,
		bus,
		captureRunIo: chatBoot.captureRunIo,
		chat: chatBoot.chat,
		chatIdle: extensionsBoot.chatIdle,
		clampAtScope: settings.clampAtScope,
		commitAcpSafeSettings: settings.commitAcpSafeSettings,
		commitExtensionHooks: extensionsBoot.commitExtensionHooks,
		commitSetting: settings.commitSetting,
		commitSettings: settings.commitSettings,
		config,
		contextDomain: sessionStart.contextDomain,
		createRoutedSession: settings.createRoutedSession,
		routedSessionInput: settings.routedSessionInput,
		decisionBoard: registry.decisionBoard,
		dispatch,
		extensions: sessionStart.extensions,
		flowLedger: sessionStart.flowLedger,
		getCurrentSettings: settings.getCurrentSettings,
		getTaskMemorySeedOffer: tools.getTaskMemorySeedOffer,
		guardianState: memory.guardianState,
		headlessGitHelpers: turnHooks.headlessGitHelpers,
		historyReviews: memory.historyReviews,
		hookDrift: autonomy.hookDrift,
		initialNotices: sessionStart.initialNotices,
		interop: sessionStart.interop,
		jobHost: tools.jobHost,
		loadDispatchEngine: domains.loadDispatchEngine,
		mcpSubmit: chatBoot.mcpSubmit,
		memoryIntervention: memory.memoryIntervention,
		memoryOwner: domains.memoryOwner,
		options,
		persistCurrentThinkingLevel: settings.persistCurrentThinkingLevel,
		printJsonSessionHeader: seams.printJsonSessionHeader,
		providers,
		readAcpSafeSettings: settings.readAcpSafeSettings,
		readCurrentSessionEntries: turnHooks.readCurrentSessionEntries,
		readSessionEntriesForCompact: seams.readSessionEntriesForCompact,
		recordBoot,
		reloadClasses: extensionsBoot.reloadClasses,
		reloadPlugins: extensionsBoot.reloadPlugins,
		reportSession: registry.reportSession,
		resolveBaselineAutonomy: autonomy.resolveBaselineAutonomy,
		resolveEffectiveAutonomy: autonomy.resolveEffectiveAutonomy,
		resources: sessionStart.resources,
		result: domains.result,
		routingGestures: settings.routingGestures,
		runContextInit: chatBoot.runContextInit,
		runtimeHooks: extensionsBoot.runtimeHooks,
		seedCurrentTaskMemoryFromHandoff: tools.seedCurrentTaskMemoryFromHandoff,
		selectAtScope: settings.selectAtScope,
		session: sessionStart.session,
		settingOrigin: settings.settingOrigin,
		startSessionExtensionHost: chatBoot.startSessionExtensionHost,
		startupOverrides: settings.startupOverrides,
		systemOne: systemOneBoot.systemOne,
		systemOneControl: systemOneBoot.systemOneControl,
		taskBoard: registry.taskBoard,
		taskMemoryBank: memory.taskMemoryBank,
		taskMemoryTier: chatBoot.taskMemoryTier,
		telemetry,
		telemetryRunReaders: sessionStart.telemetryRunReaders,
		terminalHost: tools.terminalHost,
		termination,
		timer,
		recallForComms: tools.recallForComms,
		toolBootstrap: tools.toolBootstrap,
		toolRegistry: registry.toolRegistry,
		unsubscribeChatShutdown: chatBoot.unsubscribeChatShutdown,
		userTasks: registry.userTasks,
		wikiRuntime: chatBoot.wikiRuntime,
		worktreeRecovery,
		yoloRefusal: autonomy.yoloRefusal,
		cells: surfaceCells,
	};
	return { kind: "surface", surface };
}

export async function runBootPipeline(
	options: BootOptions,
	seams: BootPipelineSeams,
): Promise<{ kind: "exit"; result: BootResult } | { kind: "surface"; surface: BootSurfaceInput }> {
	const cells: BootPipelineCells = {
		askUserBridge: undefined,
		chat: undefined,
		effectiveSettingsForDispatch: null,
		flowRestrictionsForDispatch: null,
		getCurrentSettings: undefined,
		protectedArtifactStateForDispatch: null,
		registryState: undefined,
		safety: undefined,
		safetyJudgeOneShot: undefined,
		sessionOriginForDispatch: null,
		systemOne: undefined,
		toolBootstrap: undefined,
		toolRegistry: undefined,
		workerAskJudgeForDispatch: null,
	};
	const preamble = await initBootPreamble(options, seams.wrapTextWithAnsi);
	const foundation = await runBootFoundation(preamble, options, seams, cells);
	if (foundation.kind === "exit") return foundation;
	return runBootRuntime(preamble, foundation, options, seams, cells);
}
