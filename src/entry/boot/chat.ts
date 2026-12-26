// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { AcpHostReport } from "../../acp/commands.js";
import { modelBootstrapGenerate, resolveBootstrapRoute } from "../../cli/bootstrap-generate.js";
import { endWin32CommandLeftovers, killLiveCommandGroups } from "../../core/bash-exec.js";
import type { PancodeSettings } from "../../core/config.js";
import { hostFramedTexts } from "../../core/reminder-framing.js";
import { mainRoute, routeLayersOf, routeOf } from "../../core/route-layers.js";
import { type RoleSpec, SIDE_ROLES } from "../../core/routes.js";
import {
	SAFE_EXEC_DEFAULT_KILL_GRACE_MS,
	SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS,
	SAFE_EXEC_PIPE_DRAIN_BOUND_MS,
} from "../../core/safe-exec.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { mainShellContained } from "../../core/sandbox/main-session.js";
import type { TelemetryHub } from "../../core/telemetry/hub.js";
import { type getTerminationCoordinator, resolveShutdownHookBudgetMs } from "../../core/termination.js";
import { pancodeDataDir } from "../../core/xdg.js";
import type { ConfigContract } from "../../domains/config/contract.js";
import type { ContextContract } from "../../domains/context/contract.js";
import { bootstrapInputFromInitOptions } from "../../domains/context/init-options.js";
import type { DispatchContract } from "../../domains/dispatch/contract.js";
import type { ExtensionsContract } from "../../domains/extensions/contract.js";
import { isLoadableExtension } from "../../domains/extensions/index.js";
import type { ExtensionRuntimeHookBridge } from "../../domains/extensions/runtime-hook-bridge.js";
import type {
	CompactionFlowAdmission,
	CompactionFlowBudget,
	CompactionTelemetry,
} from "../../domains/memory/compaction/flow.js";
import type { CompactInput, CompactResult } from "../../domains/memory/compaction/types.js";
import type { MemoryGuardian } from "../../domains/memory/guardian.js";
import { type MemoryRuntime, memoryRecordStanding, renderTaskMemoryHandoffSource } from "../../domains/memory/index.js";
import type { MemoryInterventionRegistration } from "../../domains/memory/intervention/types.js";
import type { MemoryPromptReader } from "../../domains/memory/prompt-cache.js";
import type { readMemoryStoreSnapshot } from "../../domains/memory/store.js";
import type { TaskMemoryBank } from "../../domains/memory/task-bank.js";
import type { MiddlewareContract } from "../../domains/middleware/contract.js";
import type { CompletionFact } from "../../domains/middleware/index.js";
import type { MiddlewareToolChoiceControl } from "../../domains/middleware/tool-choice-control.js";
import type { PromptsContract } from "../../domains/prompts/contract.js";
import { modelEndpointKey, type ProvidersContract, registerForegroundStream } from "../../domains/providers/index.js";
import type { AutonomyWindow } from "../../domains/safety/autonomy-window.js";
import type { SafetyContract } from "../../domains/safety/contract.js";
import type { ProtectedArtifactsRegistration } from "../../domains/safety/protected-artifacts-registration.js";
import type { SchedulingContract } from "../../domains/scheduling/contract.js";
import type { SessionContract } from "../../domains/session/contract.js";
import type { DecisionBoardStore } from "../../domains/session/decision-board.js";
import type { CompactionTrigger, SessionEntry } from "../../domains/session/entries.js";
import type { SystemOne } from "../../domains/system-one/types.js";
import type { TelemetryContract } from "../../domains/telemetry/contract.js";
import type { EXIT_RELEASE_MS, releasePancodeLoadedModelsOnExit } from "../../engine/apis/residency.js";
import type { createLoopGuardRegistration, readOrchTurnToolCallBudget } from "../../engine/loop-guard.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import type { createChatLoop } from "../../session-control/chat-loop.js";
import type { replayCurrentSession } from "../../session-control/index.js";
import type { HostNoticeSink } from "../../session-control/notice-source.js";
import type { RunIo } from "../../session-control/slash-command-types.js";
import type { TurnControlRunner } from "../../session-control/turn-control-runner.js";
import type { TurnOutcomeCollector } from "../../session-control/turn-outcome-collector.js";
import type { AskUserHandler } from "../../tools/ask-user.js";
import { type BackgroundWork, backgroundShellLabel } from "../../tools/background-work.js";
import type { ToolBootstrapHandle } from "../../tools/bootstrap.js";
import { mcpSubmitReader } from "../../tools/gateway/mcp-submit-reader.js";
import { restoreLostBackgroundShells } from "../../tools/lost-background-shells.js";
import type { ToolRegistry } from "../../tools/registry/contract.js";
import type { VisionSidecar } from "../../tools/vision-sidecar.js";
import type { BootOptions } from "../boot-options.js";
import type { ExtensionReloadCoordinator } from "../extension-reload.js";
import type { createFlowLedger } from "../flow-ledger.js";
import type { createJobHost } from "../job-host.js";
import type { createSessionSettingsView } from "../session-settings-view.js";
import { headlessRunLimits } from "./headless-run-limits.js";
import { wireBootWikiRuntime } from "./wiki-runtime.js";

type SessionSettingsView = ReturnType<typeof createSessionSettingsView>;

/**
 * bootOrchestrator's lets and the names it declares after this stage, read and written live: a copy would miss
 * the later writes, and a name built later is read only once it exists.
 */
interface BootChatCells {
	readonly declaredCompletionFacts: readonly CompletionFact[];
	deferredMemoryReminderSink: ((message: string, isCurrent?: () => boolean) => void) | null;
	deferredWatchdogNoticeSink: HostNoticeSink | null;
	isChatStreaming: () => boolean;
	lastMemoryPromptRuntimeId: string | undefined;
	operatorTask: string;
	readonly outcomeSessionId: string | null;
}

/** What startBootChat reads from the names bootOrchestrator built before it. */
interface BootChatInput {
	acpInterviews: boolean;
	acpMode: boolean;
	admitModelFlow: (destination: { connectionId: string; runtimeId: string; wireModelId: string }) => string | null;
	askUserBridge: AskUserHandler;
	autonomyWindow: AutonomyWindow;
	backgroundWork: BackgroundWork;
	beforeTurnRecorded: (target: SessionContract) => void;
	bootStderr: (text: string) => void;
	bus: TelemetryHub;
	config: ConfigContract | undefined;
	contextDomain: ContextContract | undefined;
	createChatLoop: typeof createChatLoop;
	createProductionAutoCompact: (
		session: SessionContract,
		getSettings: () => PancodeSettings,
		providers: ProvidersContract,
		telemetry?: CompactionTelemetry,
		summarize?: CompactInput["summarize"],
		admission?: CompactionFlowAdmission,
	) => (
		instructions?: string,
		trigger?: CompactionTrigger,
		budget?: CompactionFlowBudget,
	) => Promise<CompactResult | null>;
	decisionBoard: DecisionBoardStore;
	dispatch: DispatchContract;
	EXIT_RELEASE_MS: typeof EXIT_RELEASE_MS;
	extensionReload: ExtensionReloadCoordinator;
	extensions: ExtensionsContract | undefined;
	flowLedger: ReturnType<typeof createFlowLedger>;
	getCurrentSettings: SessionSettingsView["getCurrentSettings"];
	teamRoutes: SessionSettingsView["teamRoutes"];
	getReadySkillCount: () => number;
	isSkillStillAvailable: (name: string) => boolean;
	interactive: boolean;
	jobHost: ReturnType<typeof createJobHost>;
	loopGuard: ReturnType<typeof createLoopGuardRegistration>;
	memoryEnabledNow: () => boolean;
	memoryGuardian: MemoryGuardian;
	memoryIntervention: MemoryInterventionRegistration;
	memoryOwner: MemoryRuntime;
	memoryReader: MemoryPromptReader;
	memoryRouteAvailable: () => boolean;
	readMemoryStore: typeof readMemoryStoreSnapshot;
	middleware: MiddlewareContract;
	middlewareToolChoice: MiddlewareToolChoiceControl;
	operatorReturned: () => void;
	options: BootOptions;
	prompts: PromptsContract | undefined;
	protectedArtifactsGuard: ProtectedArtifactsRegistration;
	providers: ProvidersContract;
	readCurrentSessionEntries: () => ReadonlyArray<SessionEntry>;
	readOrchTurnToolCallBudget: typeof readOrchTurnToolCallBudget;
	releasePancodeLoadedModelsOnExit: typeof releasePancodeLoadedModelsOnExit;
	buildResumedMessages: ReturnType<typeof prepareBootReplay>;
	replayCurrentSession: typeof replayCurrentSession;
	resolveEffectiveAutonomy: () => AutonomyLevel;
	resumedSessionAtBoot: boolean;
	runtimeHooks: ExtensionRuntimeHookBridge;
	safety: SafetyContract;
	seedOutcomeFromSession: () => void;
	session: SessionContract | undefined;
	sessionScheduling: SchedulingContract | undefined;
	systemOne: SystemOne;
	taskEstablished: () => boolean;
	taskMemoryBank: TaskMemoryBank;
	telemetry: TelemetryContract;
	termination: ReturnType<typeof getTerminationCoordinator>;
	toolBootstrap: ToolBootstrapHandle;
	toolRegistry: ToolRegistry;
	turnControl: TurnControlRunner;
	turnOutcomeCollector: TurnOutcomeCollector;
	visionSidecar: VisionSidecar;
	cells: BootChatCells;
}

const SIDE_GROUP_SPEC: RoleSpec = { ...(SIDE_ROLES[0] as RoleSpec), id: "side" };

function routeSourcesFor(settings: Readonly<PancodeSettings>): Record<string, string> {
	const scopeOf = (role: Parameters<typeof routeOf>[1]): string => {
		const res = routeOf(settings, role);
		if (res.status === "off") return "off";
		const head = res.steps.find((step) => step.skipped === null);
		return head?.scope ?? "unrouted";
	};
	const sources: Record<string, string> = {
		main: scopeOf("main"),
		side: scopeOf(SIDE_GROUP_SPEC),
		agents: scopeOf("agents"),
	};
	for (const { scope, set, table } of routeLayersOf(settings, { includeDefault: false })) {
		if (scope !== "session" && scope !== "team") continue;
		if (set !== undefined) sources.use ??= scope;
		for (const key of Object.keys(table.routes).sort()) sources[key] ??= scope;
		for (const job of Object.keys(table.tasks).sort()) sources[`task.${job}`] ??= scope;
	}
	return sources;
}

/**
 * Retires a replaced conversation's background shells on session reset and names any still-running shells before
 * process exit kills live command groups (#58).
 */
function wireBackgroundShellLifecycle(deps: {
	backgroundWork: BackgroundWork;
	chat: ReturnType<typeof createChatLoop>;
	session: SessionContract | undefined;
	termination: ReturnType<typeof getTerminationCoordinator>;
	emitNotice: (text: string) => void;
	bootStderr: (text: string) => void;
	readEntries: () => ReadonlyArray<SessionEntry>;
}): { noteSession: (sessionId: string | null) => void; stop: () => Promise<void>; unsubscribe: () => void } {
	let rememberedSessionId: string | null = deps.session?.current()?.id ?? null;
	// Track lazily created sessions when a shell starts so replacing that conversation retires it (#58).
	const unsubscribeStart = deps.backgroundWork.subscribe((shell, change) => {
		if (change === "started" && shell.sessionId !== null) rememberedSessionId = shell.sessionId;
	});
	const unsubscribeReset = deps.chat.onSessionReset?.(() => {
		const nextSessionId = deps.session?.current()?.id ?? null;
		const previousSessionId = rememberedSessionId;
		rememberedSessionId = nextSessionId;
		if (previousSessionId === nextSessionId) return;
		const stopped =
			previousSessionId === null ? [] : deps.backgroundWork.retire(previousSessionId, "conversation replaced");
		// After the retire: ids start at sh-1 in every process, so the two conversations may share one.
		if (nextSessionId !== null) restoreLostBackgroundShells(deps.backgroundWork, nextSessionId, deps.readEntries());
		if (stopped.length === 0) return;
		const ids = stopped.map((shell) => shell.id).join(", ");
		deps.emitNotice(`Background commands stopped (conversation replaced): ${ids}`);
	});
	let exitNoticeWritten = false;
	const stop = (): Promise<void> => {
		if (!exitNoticeWritten) {
			const running = deps.backgroundWork.list().filter((shell) => shell.state === "running");
			if (running.length > 0) {
				exitNoticeWritten = true;
				const items = running.map((shell) => `${shell.id} (${backgroundShellLabel(shell.command)})`).join(", ");
				deps.bootStderr(`Stopping background commands: ${items}\n`);
			}
		}
		deps.backgroundWork.abortAll("PanCode exiting");
		killLiveCommandGroups();
		return endWin32CommandLeftovers();
	};
	// Detached shell command groups outlive PanCode unless reaped before exit when drain times out or force-exits.
	// Windows needs a moment to find them; a forced exit leaves that to the watcher.
	deps.termination.onTerminate(stop, { timeoutMs: 5_000 });
	deps.termination.onForceExit(stop);
	return {
		stop,
		noteSession(sessionId) {
			if (sessionId !== null) rememberedSessionId = sessionId;
		},
		unsubscribe() {
			unsubscribeStart();
			unsubscribeReset?.();
		},
	};
}

/**
 * The resumed session's replay, built on a loop turn before the one that builds the chat loop and the application
 * together. The returned `buildMessages` hands it over once, for the same entries and leaf, and `startBootChat` builds
 * and reports it itself otherwise. The boot's shutdown hooks keep the function, so it lets the transcript go.
 */
export function prepareBootReplay(
	session: SessionContract | undefined,
	readEntries: () => ReadonlyArray<SessionEntry>,
	replay: typeof replayCurrentSession,
): NonNullable<Parameters<typeof replayCurrentSession>[0]["buildMessages"]> {
	const id = session?.current()?.id;
	let prepared: ReturnType<typeof replayCurrentSession> | null = null;
	try {
		if (session && id !== undefined) prepared = replay({ session, chat: { resetForSession() {} }, readEntries }, id);
	} catch {
		// The replay that seeds the chat loop fails the same way and says so.
	}
	return (entries, leaf) => {
		const held = prepared;
		prepared = null;
		return held?.entries === entries && held.leafTurnId === leaf ? held.messages : undefined;
	};
}

/**
 * Stage P12: the chat loop over everything wired before it, its settlement and shutdown, the resumed transcript
 * replay, and the run helpers the surfaces share (context init, run IO capture, the session extension host).
 */
export function startBootChat(input: BootChatInput) {
	const {
		acpInterviews,
		acpMode,
		admitModelFlow,
		askUserBridge,
		autonomyWindow,
		backgroundWork,
		beforeTurnRecorded,
		bootStderr,
		bus,
		config,
		contextDomain,
		createChatLoop,
		createProductionAutoCompact,
		decisionBoard,
		dispatch,
		EXIT_RELEASE_MS,
		extensionReload,
		extensions,
		flowLedger,
		getCurrentSettings,
		getReadySkillCount,
		isSkillStillAvailable,
		interactive,
		jobHost,
		loopGuard,
		memoryEnabledNow,
		memoryGuardian,
		memoryIntervention,
		memoryOwner,
		memoryReader,
		memoryRouteAvailable,
		middleware,
		middlewareToolChoice,
		operatorReturned,
		options,
		prompts,
		protectedArtifactsGuard,
		providers,
		readCurrentSessionEntries,
		readOrchTurnToolCallBudget,
		releasePancodeLoadedModelsOnExit,
		buildResumedMessages,
		replayCurrentSession,
		resolveEffectiveAutonomy,
		resumedSessionAtBoot,
		runtimeHooks,
		safety,
		seedOutcomeFromSession,
		session,
		sessionScheduling,
		systemOne,
		taskEstablished,
		taskMemoryBank,
		telemetry,
		termination,
		toolBootstrap,
		toolRegistry,
		turnControl,
		turnOutcomeCollector,
		visionSidecar,
	} = input;
	const { cells } = input;
	let backgroundLifecycle: ReturnType<typeof wireBackgroundShellLifecycle> | undefined;
	// No boundary from here to `lease.adopt`. The chat loop starts a connection probe
	// and a prewarm timer whose notices, like the lease diagnostics taken below,
	// reach only subscribers the interactive application registers; a loop turn
	// in between would deliver them to nobody.
	const chat = createChatLoop({
		...(acpInterviews ? { eggAsk: askUserBridge } : {}),
		turnControl,
		turnOutcomeCollector,
		hostCompletionFacts: () => cells.declaredCompletionFacts,
		teamRoutes: input.teamRoutes,
		...(dispatch ? { outcomeDispatch: dispatch } : {}),
		getTaskEstablished: taskEstablished,
		visionSidecar,
		getReadySkillCount,
		isSkillStillAvailable,
		pinnedContext: () => runtimeHooks.pinned(),
		...(options.headless === undefined
			? {
					getRouteSources: () => routeSourcesFor(getCurrentSettings()),
				}
			: {}),
		interactiveGuidance: !options.headless && !options.acp,
		// Headless binds its single task's ceiling after template expansion (#423).
		...(options.headless === undefined && options.toolLimits !== undefined
			? { sessionToolLimits: options.toolLimits }
			: {}),
		...(acpInterviews ? { operatorInterviews: true } : {}),
		headless: options.headless !== undefined,
		attachSurface: acpMode ? "acp" : "tui",
		...(options.headless !== undefined && options.headless.steerChannel === undefined && options.attach !== "pair"
			? { liveSteering: false }
			: {}),
		...(options.headless === undefined
			? {}
			: {
					runLimits: headlessRunLimits(options.headless, getCurrentSettings, sessionScheduling, resolveEffectiveAutonomy),
				}),
		sandboxAvailability,
		// The pre-warm holds one slot on its endpoint while it runs, so dispatch
		// admission (#250) sees it exactly as it sees the orchestrator's own turn.
		registerPrewarmEndpointSlot: (runtime) => {
			const key = modelEndpointKey(runtime.runtimeResolution.connection, runtime.wireModelId);
			return key === null ? null : registerForegroundStream(key);
		},
		getSettings: getCurrentSettings,
		getAutonomy: resolveEffectiveAutonomy,
		autonomy: {
			halted: () => autonomyWindow.halted(),
			operatorSpoke: operatorReturned,
			turnStarted: () => autonomyWindow.turnStarted(),
			turnSettled: () => autonomyWindow.turnSettled(),
			status: () => {
				const caps = autonomyWindow.caps();
				if (caps === null) return null;
				return {
					usage: autonomyWindow.usage(),
					turn: loopGuard.turnMeter(autonomyWindow.turnToolCalls(), readOrchTurnToolCallBudget().soft),
					caps,
					halted: autonomyWindow.halted(),
					osSandbox: mainShellContained(getCurrentSettings().safety.sandbox, sandboxAvailability()),
				};
			},
		},
		providers,
		middleware,
		// The turn_start observation rides the prompt seam, so it names the line
		// the operator typed (or a hook's rewrite of it), never an expanded
		// template body.
		promptSubmit: async ({ typed, text, origin }) => {
			runtimeHooks.current()?.observeTurnOver?.();
			const gate = extensionReload.promptGate();
			const verdict =
				gate !== null && gate.size > 0
					? await gate.run(typed, typed === text, origin, providers.chatModel?.())
					: { kind: "pass" as const, text: typed, notices: [], advisories: [] };
			const executor = runtimeHooks.current();
			for (const notice of verdict.notices) executor?.notify(notice);
			for (const { text, key } of verdict.advisories) {
				if (executor?.advise) executor.advise(text, key);
				else executor?.notify(text);
			}
			if (verdict.kind === "block") return { kind: "block" as const, reason: verdict.reason };
			executor?.observeTurnStart?.(verdict.text);
			return { kind: "pass" as const, text: verdict.text === typed ? text : verdict.text };
		},
		middlewareToolChoice,
		protectedArtifacts: {
			replace: (state) => protectedArtifactsGuard.replaceState(state),
			markDegraded: (reason) => protectedArtifactsGuard.markDegraded(reason),
		},
		loopGuard: {
			setOperatorRepeatTurn: (turnId) => loopGuard.setOperatorRepeatTurn(turnId),
		},
		knownConnections: () => new Set(providers.list().map((entry) => entry.connection.id)),
		telemetry,
		...(sessionScheduling ? { scheduling: sessionScheduling } : {}),
		bus,
		...(prompts ? { prompts } : {}),
		...(session ? { session } : {}),
		memoryEnabled: memoryEnabledNow,
		beforeTurnRecorded,
		getMemorySection: (request) => {
			cells.lastMemoryPromptRuntimeId = request.runtimeId;
			return memoryReader(request);
		},
		operatorMemory: memoryOwner.operatorStatements,
		getMemoryRecordStatuses: (ids) => {
			try {
				const records = new Map(input.readMemoryStore(pancodeDataDir()).records.map((record) => [record.id, record]));
				return new Map(ids.map((id) => [id, memoryRecordStanding(records.get(id))] as const));
			} catch {
				// An unreadable store cannot establish a withdrawal (#423).
				return new Map();
			}
		},
		onOperatorTurn: ({ task }) => {
			cells.operatorTask = task;
			const currentId = session?.current()?.id ?? null;
			backgroundLifecycle?.noteSession(currentId);
			if (currentId !== cells.outcomeSessionId) seedOutcomeFromSession();
		},
		currentOperatorTask: () => cells.operatorTask,
		systemOne,
		// The skill writes a plain file that a later session reads with no label; /handoff carries the labels.
		refuseHandoffSkill: (inlinedPaths) => {
			// Read through current(): labels absorbed before a session exists have no session id to ask about.
			if ((flowLedger.current()?.restrictions.length ?? 0) === 0 && flowLedger.refusal() === null) {
				const inlinedLabels =
					inlinedPaths.length > 0 ? (safety?.policy?.flowRestrictionsForPaths?.(inlinedPaths, process.cwd()) ?? null) : null;
				return inlinedLabels === null
					? null
					: "context-handoff refused: this request references a file under an information-flow restriction, and a handoff file carries no label. Nothing was sent and this session stays unrestricted. Send the request without that file.";
			}
			return `context-handoff refused: this session carries an information-flow restriction, and a handoff file carries no label. ${
				options.headless
					? "A headless run has no /handoff; hand off from an interactive session, where /handoff <goal> copies the restrictions into the new session."
					: "Use /handoff <goal>, which copies the restrictions into the new session."
			}`;
		},
		getTaskMemoryHandoffSource: () => {
			// Memory off stops handoff seeding, and the empty block still told the model to copy it into the handoff.
			if (!memoryEnabledNow()) return "";
			const meta = session?.current();
			if (!meta) throw new Error("task memory handoff requires an active session");
			const settings = getCurrentSettings();
			const connectionId = meta.connection ?? mainRoute(settings)?.connection ?? null;
			const runtimeId = connectionId ? providers.getConnection(connectionId)?.runtime : undefined;
			return renderTaskMemoryHandoffSource(taskMemoryBank.snapshot(), {
				sessionId: meta.id,
				evidenceRefs: [`session-${meta.id}`],
				runtimeIds: runtimeId === undefined ? [] : [runtimeId],
				agentIds: [],
			});
		},
		memoryCommitBridge: memoryIntervention,
		onMemoryRequestSubmitted: (messages, systemPrompt) =>
			memoryOwner.recordSubmittedMemoryContext(hostFramedTexts(messages), systemPrompt),
		registerDeferredReminderSink: (sink) => {
			cells.deferredMemoryReminderSink = sink;
		},
		registerDeferredNoticeSink: (sink) => {
			cells.deferredWatchdogNoticeSink = sink;
		},
		onAskUserFinalized: (policy) => {
			decisionBoard.recordFinalizedInterview(policy);
		},
		...(session
			? {
					readSessionEntries: readCurrentSessionEntries,
					autoCompact: createProductionAutoCompact(session, getCurrentSettings, providers, telemetry, undefined, {
						...(sessionScheduling ? { scheduling: sessionScheduling } : {}),
						headless: options.headless !== undefined,
						getCeilingUsd: () => getCurrentSettings().safety.limits.sessionCostUsd,
						admitFlow: admitModelFlow,
						memory: memoryOwner,
					}),
				}
			: {}),
		toolRegistry,
		admitFlow: admitModelFlow,
		labelReferencedPaths: (paths) => flowLedger.labelPaths(paths, process.cwd(), "file-reference"),
		backgroundWork,
		hasAttachedDispatch: () => backgroundWork.dispatchCount() > 0,
		// The pre-warm buys latency for a person about to type the next turn. A
		// headless `run` submits its one prompt immediately and an unattended boot
		// never submits at all, so neither has latency to buy; the ACP surface has
		// an operator on the other end of the client and keeps it.
		isLatencySurface: () => interactive || acpMode,
		isPrewarmBusy: () => Boolean(options.terminalLease?.editor.getText().trim()),
	});
	// The guardian works during a turn only through endpoint admission and
	// reads history shallowly while one streams, so it needs the live answer.
	cells.isChatStreaming = () => chat.isStreaming();
	// `/<id>:<prompt>` and `@<id>:<uri>` read the same servers on every surface; a read-only turn never starts one trusted above read.
	const mcpSubmit = toolBootstrap.mcpCapabilities
		? mcpSubmitReader(toolBootstrap.mcpCapabilities, {
				readOnly: () => options.headless?.constraints?.readOnly === true || chat.toolLimits?.()?.readOnly === true,
			})
		: undefined;
	jobHost.attachChat(chat);
	backgroundLifecycle = wireBackgroundShellLifecycle({
		backgroundWork,
		chat,
		session,
		termination,
		emitNotice: (text) => {
			if (cells.deferredWatchdogNoticeSink) cells.deferredWatchdogNoticeSink(text);
			else bootStderr(`${text}\n`);
		},
		bootStderr,
		readEntries: readCurrentSessionEntries,
	});
	memoryGuardian.wake("ready");
	const wikiRuntime = wireBootWikiRuntime(input, chat);

	// Stop preparation and tool admission synchronously at the shutdown edge;
	// settlement still owns terminal events and accepted session appends.
	let chatSettlement: Promise<void> | undefined;
	const beginChatSettlement = (): Promise<void> => {
		if (chatSettlement) return chatSettlement;
		chat.dispose();
		chatSettlement = (async () => {
			await jobHost.close();
			await chat.whenSettled();
		})();
		return chatSettlement;
	};
	const unsubscribeChatShutdown = bus.subscribe("shutdown.requested", () => {
		void beginChatSettlement().catch(() => {
			// The awaited drain hook reports this same rejection.
		});
	});
	// Safe-exec has the longest local tool grace; external CLI grace is shorter.
	const chatShutdownAllowanceMs =
		SAFE_EXEC_DEFAULT_KILL_GRACE_MS +
		SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS +
		SAFE_EXEC_PIPE_DRAIN_BOUND_MS +
		resolveShutdownHookBudgetMs();
	termination.onDrain(
		async () => {
			unsubscribeChatShutdown();
			backgroundLifecycle?.unsubscribe();
			// Tool cleanup precedes terminal accounting and accepted writes; the
			// extra hook allowance covers settlement before domain persistence closes.
			await beginChatSettlement();
		},
		{ timeoutMs: chatShutdownAllowanceMs },
	);

	// Every Ollama chat pins its model with keep_alive -1, and the ownership
	// record dies with this process, so release the models this process loaded
	// once the drain above has stopped the turn that could pin them again
	// (#379). Terminate runs on every coordinated exit: a finished or failed
	// headless run, --timeout, SIGINT, SIGTERM, and interactive quit. The
	// release bounds itself, so an unreachable server never stalls the exit.
	termination.onTerminate(() => releasePancodeLoadedModelsOnExit(), { timeoutMs: EXIT_RELEASE_MS + 500 });

	// A boot-time resume (headless --session or --continue) must replay the resumed
	// session into the chat loop the same way the interactive /resume overlay
	// does. Without this, the first submit runs with an empty provider context
	// and parents its user turn at null, appending a second root that silently
	// abandons the resumed session's active path. The leaf id is restored even
	// when rebuilding replay messages fails, so parenting stays correct and
	// only the provider context degrades.
	if (resumedSessionAtBoot && session) {
		const resumedMeta = session.current();
		if (resumedMeta) {
			let leafTurnId: string | null = null;
			try {
				leafTurnId = session.leafId(resumedMeta.id);
			} catch (err) {
				bootStderr(
					`PanCode: failed to read resumed session tree ${resumedMeta.id}: ${err instanceof Error ? err.message : String(err)}\n`,
				);
			}
			try {
				const resumedEntries = readCurrentSessionEntries();
				telemetry?.resetSession(resumedMeta.id);
				// Scoped to the leaf resume landed on for the same reason the /resume
				// overlay is (issue #107): with a /tree pin persisted, the file still
				// holds the abandoned branch after the pinned turn, and replaying it
				// unfiltered seeds the provider with turns the next append does not
				// parent onto.
				const ports = { session, chat, readEntries: () => resumedEntries, buildMessages: buildResumedMessages };
				replayCurrentSession(ports, resumedMeta.id, "leaf", leafTurnId);
				restoreLostBackgroundShells(backgroundWork, resumedMeta.id, resumedEntries);
			} catch (err) {
				chat.resetForSession(leafTurnId);
				bootStderr(
					`PanCode: failed to replay resumed session context ${resumedMeta.id}: ${err instanceof Error ? err.message : String(err)}\n`,
				);
			}
		}
	}

	const taskMemoryTier = (): "llm" | "rules" => {
		return memoryRouteAvailable() ? "llm" : "rules";
	};

	// One context-init runner for the TUI and ACP hosts.
	const runContextInit = async (
		options: {
			preview?: boolean;
			adopt?: boolean;
			applyPancodeMd?: boolean;
			rewritePancodeMd?: boolean;
			proposePancodeMd?: boolean;
			includeGlobalImports?: boolean;
			heuristic?: boolean;
			depth?: "quick" | "standard" | "deep";
			accept?: boolean;
			acceptRef?: string;
		},
		runIo?: RunIo,
	) => {
		if (options.accept === true) {
			if (!contextDomain?.acceptProposal) throw new Error("context domain unavailable");
			const accepted = contextDomain.acceptProposal({
				cwd: process.cwd(),
				...(options.acceptRef ? { ref: options.acceptRef } : {}),
			});
			if (!accepted.ok) throw new Error(`context init --accept refused: ${accepted.reason}`);
			runIo?.stdout(`Wrote ${accepted.handbookPath} from ${accepted.proposalPath}\n`);
			return accepted;
		}
		// Context init explores the repo with the configured connection by
		// default, grounded in the freshly built codewiki, and falls back to the
		// deterministic heuristic when no connection is reachable. --heuristic and
		// --preview skip model generation.
		const useModel = options.heuristic !== true && options.preview !== true;
		const bootstrapOptions = bootstrapInputFromInitOptions(options);
		if (!contextDomain) throw new Error("context domain unavailable");
		return contextDomain.runBootstrap({
			cwd: process.cwd(),
			...(runIo ? { io: runIo } : {}),
			adopt: options.adopt === true,
			...bootstrapOptions,
			...(useModel
				? {
						generate: modelBootstrapGenerate({
							dispatch,
							resolveRoute: () => {
								if (!config) throw new Error("context-bootstrap configuration unavailable");
								return resolveBootstrapRoute(config.get());
							},
							// Names the agent that actually ran and reports the throw as
							// what it is. "Scout unavailable" was wrong twice over: the
							// agent is context-bootstrap, and the same line was printed
							// for a worker that failed, a worker whose answer the loop
							// guard removed, and a worker that succeeded and whose
							// payload the reader then refused.
							onFallback: (err, mode) =>
								runIo?.stderr(
									`context init: context-bootstrap did not produce a handbook, using ${mode === "existing" ? "the existing PANCODE.md" : "the heuristic writer"} (${err.message})\n`,
								),
						}),
						modelId: "configured-pancode-connection",
					}
				: {}),
		});
	};

	// A context operation that writes progress to a RunIo answers an ACP client with what it wrote.
	const captureRunIo = () => {
		const written: string[] = [];
		let warned = false;
		return {
			io: {
				stdout: (text: string) => {
					written.push(text);
				},
				stderr: (text: string) => {
					warned = true;
					written.push(text);
				},
			} satisfies RunIo,
			report: (fallback: string): AcpHostReport => ({
				level: warned ? "warn" : "success",
				text: written.join("").trim() || fallback,
			}),
		};
	};

	/**
	 * The api 2 runtime host of a headless run or an ACP session; the TUI hosts
	 * its own. Loaded only when an installed api 2 extension could run, so a
	 * session without one pays nothing. Disposed with the drain, which closes
	 * the session for each runtime.
	 */
	const startSessionExtensionHost = async (
		mode: "headless" | "acp",
		ask?: AskUserHandler,
	): Promise<import("../extension-host.js").ExtensionHost | null> => {
		if (!extensions) return null;
		const hostable = (cwd: string) =>
			extensions.list(cwd, { all: true }).filter((entry) => isLoadableExtension(entry) && entry.runtimeV2 !== undefined);
		if (hostable(process.cwd()).length === 0) return null;
		const { startExtensionHost } = await import("../extension-host.js");
		const host = startExtensionHost({
			mode,
			list: hostable,
			runtimeHooks,
			bus,
			chat,
			sessionId: () => session?.current()?.id ?? null,
			connectionId: () => mainRoute(getCurrentSettings())?.connection ?? "",
			frozenTools: toolRegistry.listAll().flatMap((tool) => tool.sourceInfo?.extension || []),
			services: {
				providers,
				...(sessionScheduling ? { scheduling: sessionScheduling } : {}),
				getSettings: getCurrentSettings,
				telemetry,
				session,
			},
			sandboxUnixSockets: () => getCurrentSettings().safety.sandboxUnixSockets,
			readOnly: () => options.headless?.constraints?.readOnly === true,
			notify: (line) => process.stderr.write(`pancode: ${line}\n`),
			...(ask ? { ask } : {}),
		});
		termination.onDrain(() => host.dispose(), { timeoutMs: 6500 });
		return host;
	};
	return {
		beginChatSettlement,
		captureRunIo,
		chat,
		mcpSubmit,
		runContextInit,
		startSessionExtensionHost,
		stopCommands: backgroundLifecycle.stop,
		taskMemoryTier,
		unsubscribeChatShutdown,
		wikiRuntime,
	};
}
