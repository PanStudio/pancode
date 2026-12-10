// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import {
	bindBoardActions,
	createAcpElicitationChannel,
	createAcpInterviewChannel,
	createHostToolEvents,
	followWorkerRuns,
	oracleBriefingFromEntries,
	runHostDispatch,
} from "../acp/host-members.js";
import type { AcpHandoffControl } from "../acp/server-options.js";
import { createStdioServerTransport } from "../acp/transport.js";
import type { RunJsonMainSessionFrame } from "../cli/modes/run-json-schema.js";
import { RUN_JSON_SCHEMA_VERSION } from "../cli/modes/run-json-schema.js";
import { readPancodeVersionLabel } from "../core/build-info.js";
import type { PancodeSettings } from "../core/config.js";
import { startIdleHeapTrim } from "../core/idle-heap-trim.js";
import { mainRoute } from "../core/route-layers.js";
import { readStrictLayeredSettings } from "../core/settings-layers.js";
import { detectTerminalKeyHost } from "../core/terminal-keys.js";
import { PANCODE_APP_KEYBINDINGS, type PancodeKeybinding } from "../domains/config/keybindings.js";
import { prepareBackgroundMemoryModel } from "../domains/memory/background-route.js";
import {
	type CompactionFlowAdmission,
	type CompactionFlowBudget,
	type CompactionReplay,
	type CompactionTelemetry,
	runCompactionFlow,
} from "../domains/memory/compaction/flow.js";
import type { CompactInput, CompactResult } from "../domains/memory/compaction/types.js";
import { type ProvidersContract, withReasoningRoom } from "../domains/providers/index.js";
import {
	type LlmRequestAdmission,
	type OneShotPort,
	oneShotRoundOptions,
	oneShotTokens,
} from "../domains/providers/one-shot.js";
import { LOCAL_API_KEY_FALLBACK, resolveSideCallAuth } from "../domains/providers/side-call-auth.js";
import { DEFAULT_RECENT_ENTRY_LIMIT } from "../domains/safety/finish-entries.js";
import { collectSessionEntries } from "../domains/session/compaction/session-entries.js";
import type { SessionContract, SessionMeta } from "../domains/session/contract.js";
import type { CompactionTrigger, SessionEntry } from "../domains/session/entries.js";
import { commitHandoff, type HandoffServiceDeps, prepareHandoff } from "../domains/session/handoff-service.js";
import {
	declareRuntimeNoticeProducer,
	EXIT_RELEASE_MS,
	releasePancodeLoadedModelsOnExit,
	setProtectedModelsProvider,
} from "../engine/apis/residency.js";
import {
	callReadWidth,
	callRepeatsAsRead,
	createLoopGuardRegistration,
	INTERACTIVE_LOOP_BLOCK_BUDGET,
	INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
	readOrchTurnToolCallBudget,
} from "../engine/loop-guard.js";
import { cwdHash, openSession, readSessionTailTurns, sessionCurrentPath, sessionPaths } from "../engine/session.js";
import { wrapTextWithAnsi } from "../engine/text-wrap.js";
import {
	actionKeyLabel,
	createKeybindingManagerForTesting,
	detectPlatformKeybindingWarnings,
	detectTerminalKeySupport,
	formatInvalidKeybindingNotice,
	formatKeyLabel,
	formatPlatformKeybindingNotice,
	validateKeybindings,
} from "../interactive/keybinding-manager.js";
import { createToolProseRegistration } from "../interactive/tool-prose-registration.js";
import { createChatLoop, createTurnControlRunner, runOutOfTurnRound } from "../session-control/chat-loop.js";
import {
	answerExtensionLine,
	clampThinkingLevel,
	replayCurrentSession,
	resolvePermission,
	selectModel,
} from "../session-control/index.js";
import { subscribeLoopGuardStop } from "../session-control/loop-guard-interrupt.js";
import {
	buildModelReplayAgentMessagesFromTurns,
	continuityContextFromSession,
} from "../session-control/model-session-replay.js";
import {
	BUILTIN_SLASH_COMMANDS,
	BUILTIN_SLASH_NAMES,
	formatExtensionReloadNotice,
	parseSlashCommand,
} from "../session-control/slash-commands.js";
import { createTurnOutcomeCollector } from "../session-control/turn-outcome-collector.js";
import { runWatchdogReview } from "../session-control/watchdog-run.js";
import type { KeymapView } from "../tools/context/harness-review.js";
import { runAcpSurface } from "./boot/acp-surface.js";
import { runHeadlessSurface } from "./boot/headless-surface.js";
import { runInteractiveSurface } from "./boot/interactive-surface.js";
import { type BootPipelineSeams, runBootPipeline } from "./boot/pipeline.js";
import type { BootSurfaceSeams } from "./boot/surface.js";
import type { BootOptions } from "./boot-options.js";
import { FLOW_RESTRICTION_ENTRY_TYPE } from "./flow-ledger.js";

export interface BootResult {
	exitCode: number;
	bootTimeMs: number;
}

/**
 * The bannered boot is the whole of what a piped or CI invocation of bare
 * `pancode` shows, so it is the entire first impression for a stranger who is not
 * on a TTY. It used to end in a hardcoded `ready`, a word with no relationship
 * to anything: a machine with no connection configured at all printed it and
 * exited 0, which is the one state where the installation can do nothing.
 *
 * What the line reports now is the orchestrator connection the settings actually
 * declare, and when none is declared it says so and names the command that
 * fixes it. The exit status stays 0 either way, because this path answers
 * "did PanCode boot", which it did, and CI scripts already depend on that
 * answer; the readiness of the configuration is reported in words instead.
 */
function bannerConfigurationLine(): string {
	let settings: PancodeSettings;
	try {
		settings = readStrictLayeredSettings(process.cwd()).settings;
	} catch {
		return chalk.yellow("settings.yaml is not valid. Run `pancode doctor` for the exact keys.");
	}
	const main = mainRoute(settings);
	if (!main) {
		return chalk.yellow("no model connection configured. Run `pancode configure` to add one.");
	}
	return chalk.dim(`connection ${main.connection}${main.model ? ` · model ${main.model}` : " · no default model"}`);
}

function buildBanner(): string {
	const pancode = readPancodeVersionLabel();
	return `
  ${chalk.cyan("PanCode")}
  ${chalk.dim(`v${pancode} · PanCode · HPC & scientific software`)}
  ${bannerConfigurationLine()}
`;
}

/** The session frame names the route the run is on, which a resume's --route or --model may have moved (B-52). */
function printJsonSessionHeader(
	meta: SessionMeta | null,
	settings: Readonly<PancodeSettings>,
): RunJsonMainSessionFrame | null {
	if (!meta) return null;
	const main = mainRoute(settings);
	return {
		type: "session",
		schemaVersion: RUN_JSON_SCHEMA_VERSION,
		mode: "main",
		version: meta.sessionFormatVersion,
		id: meta.id,
		timestamp: meta.createdAt,
		cwd: meta.cwd,
		connection: main?.connection ?? meta.connection,
		model: main?.model ?? meta.model,
		pancodeVersion: meta.pancodeVersion,
	};
}

/**
 * One tool-free completion for a System One engine that reads an ordinary chat
 * connection, for the runtimes that have no chat-completions wire of their own
 * (subscription and CLI-backed ones). Connection and model resolve the way the
 * background memory role resolves them, and the round runs beside the session
 * without ever becoming a turn. The answer is text, so an engine behind this
 * port can vote but cannot read logprobs.
 */
function createSystemOneOneShot(providers: ProvidersContract, admitRequest: LlmRequestAdmission): OneShotPort {
	return async (request) => {
		const connection = providers.getConnection(request.connectionId);
		const wireModelId = request.model ?? connection?.defaultModel ?? null;
		if (connection === null || wireModelId === null) {
			throw new Error(`connection '${request.connectionId}' names no model to ask`);
		}
		const { model, refined } = prepareBackgroundMemoryModel(
			providers,
			request.connectionId,
			wireModelId,
			request.thinkingLevel,
		);
		// A vote asks for off, resolved the way the memory role resolves; a route that names a level (the judge's slot
		// suffix) asks for what the model makes of it, with reasoning room beside the answer as triage sizes it.
		const thinkingLevel = request.thinkingLevel === undefined ? "off" : refined.effectiveThinkingLevel;
		const sideAuth = await resolveSideCallAuth(
			providers.auth,
			refined.connection,
			refined.runtime,
			LOCAL_API_KEY_FALLBACK,
			request.signal,
		);
		let recordUsage: Awaited<ReturnType<LlmRequestAdmission>> | undefined;
		const result = await runOutOfTurnRound({
			model,
			messages: [],
			systemPrompt: request.system,
			userText: request.user,
			maxTokens: withReasoningRoom(model.api, request.maxTokens, thinkingLevel),
			thinkingLevel,
			signal: request.signal,
			runtimeId: refined.runtime.id,
			beforeRequest: async () => {
				recordUsage = await admitRequest({
					...(request.engine !== undefined ? { engine: request.engine } : {}),
					connectionId: request.connectionId,
					model: wireModelId,
					signal: request.signal,
				});
				return recordUsage.withContext ? { withContext: recordUsage.withContext } : undefined;
			},
			onUsage: (usage, observation) => recordUsage?.(usage, observation),
			...sideAuth,
			...oneShotRoundOptions(request),
		});
		if (result.aborted) throw new Error("the one-shot round was aborted");
		return {
			text: result.text,
			...(result.usage !== null ? { usage: oneShotTokens(result.usage) } : {}),
			...(result.reportedModel !== undefined ? { model: result.reportedModel } : {}),
		};
	};
}

const emitQuotaNotice = declareRuntimeNoticeProducer("anthropic-quota", ["stress"]);

function readSessionEntriesForCompact(sessionId: string): SessionEntry[] {
	const reader = openSession(sessionId);
	return collectSessionEntries(reader.turns(), sessionPaths(reader.meta()).current);
}

/** Only flow custom entries need validation here; message payloads never enter this ledger. */
function readFlowSessionEntries(sessionId: string): ReadonlyArray<unknown> {
	return openSession(sessionId)
		.turns()
		.filter(
			(entry) =>
				typeof entry === "object" &&
				entry !== null &&
				"customType" in entry &&
				entry.customType === FLOW_RESTRICTION_ENTRY_TYPE,
		);
}

/**
 * The finish-contract only inspects the window since the last user message
 * (`recentEntries`, capped at 80), so it reads a bounded tail of the ledger
 * instead of parsing the whole file every turn_end. 160 = twice the 80-entry cap
 * leaves ample margin above any entries appended after the assistant turn, so the
 * assessed window is byte-identical to the whole-file read (see the
 * behaviour-equivalence contract test) while cost stays bounded by session
 * *shape*, not session *length*.
 */
const FINISH_CONTRACT_TAIL_ENTRIES = DEFAULT_RECENT_ENTRY_LIMIT * 2;

/** No session reads as none, which disables the finish contract's assessment for the turn. */
function readRecentSessionEntriesForContract(sessionId: string): SessionEntry[];
function readRecentSessionEntriesForContract(sessionId: string | undefined): SessionEntry[] | null;
function readRecentSessionEntriesForContract(sessionId: string | undefined): SessionEntry[] | null {
	if (sessionId === undefined) return null;
	return collectSessionEntries(
		readSessionTailTurns(sessionId, FINISH_CONTRACT_TAIL_ENTRIES).entries,
		sessionCurrentPath(sessionId),
	);
}

/**
 * Compose the production chat-loop compaction callback. Errors intentionally
 * propagate: the chat loop owns activity failure reporting and distinguishes
 * a thrown read/model/persistence failure from the legitimate no-op that
 * `runCompactionFlow` returns: null for an empty session, and a result with no
 * summary and its `emptyReason` for an unavailable cut.
 */
export function createProductionAutoCompact(
	session: SessionContract,
	getSettings: () => PancodeSettings,
	providers: ProvidersContract,
	telemetry?: CompactionTelemetry,
	summarize?: CompactInput["summarize"],
	admission?: CompactionFlowAdmission,
): (
	instructions?: string,
	trigger?: CompactionTrigger,
	budget?: CompactionFlowBudget,
) => Promise<CompactResult | null> {
	return (instructions, trigger, budget) =>
		runCompactionFlow(
			replayCompactionHistory,
			session,
			getSettings(),
			providers,
			instructions,
			trigger,
			telemetry,
			budget,
			summarize,
			admission,
		);
}

/** The session-control replay the compaction flow prices its before and after projections with. */
const replayCompactionHistory: CompactionReplay = (session, history, activeLeafTurnId) =>
	buildModelReplayAgentMessagesFromTurns(history, {
		...(activeLeafTurnId === undefined ? {} : { activeLeafTurnId }),
		continuity: continuityContextFromSession(session),
	});

export async function bootOrchestrator(options: BootOptions = {}): Promise<BootResult> {
	const seams: BootSurfaceSeams = {
		answerExtensionLine,
		bindBoardActions,
		buildModelReplayAgentMessagesFromTurns,
		continuityContextFromSession,
		createHostToolEvents,
		createStdioServerTransport,
		followWorkerRuns,
		loadAcpCommands: () => import("../acp/commands.js"),
		loadAcpServer: () => import("../acp/server.js"),
		loadInteractiveIndex: () => import("../interactive/index.js"),
		oracleBriefingFromEntries,
		parseSlashCommand,
		releasePancodeLoadedModelsOnExit,
		resolvePermission,
		runHostDispatch,
		subscribeLoopGuardStop,
	};
	const projectKeymap = (settings: Readonly<PancodeSettings>): KeymapView => {
		const manager = createKeybindingManagerForTesting(
			settings.interface.keybindings ?? {},
			process.env,
			detectTerminalKeyHost(process.env),
		);
		const leaderKey = manager.getKeys("pancode.leader")[0];
		return {
			leader: leaderKey ? formatKeyLabel(leaderKey) : "(unbound)",
			hostHint: manager.hostHint(),
			overrideCount: manager.overrideCount(),
			keys: manager.hotkeyEntries().map((row) => {
				const appDescriptor = Object.hasOwn(PANCODE_APP_KEYBINDINGS, row.id)
					? PANCODE_APP_KEYBINDINGS[row.id as PancodeKeybinding]
					: undefined;
				const disabled = manager.isDisabled(row.id);
				return {
					id: row.id,
					label: manager.getLabel(row.id),
					keys: disabled ? "(unbound)" : manager.fullActionLabel(row.id),
					directKeys: manager.getKeys(row.id).map((k) => formatKeyLabel(k)),
					actionLabel: manager.actionLabel(row.id),
					description: row.description,
					...(appDescriptor && "command" in appDescriptor && appDescriptor.command !== undefined
						? { command: appDescriptor.command }
						: {}),
					source: row.source,
					disabled,
				};
			}),
			conflicts: manager.getConflicts().map((c) => ({ key: String(c.key), keybindings: [...c.keybindings] })),
			invalidBindings: manager.invalidBindings().map((inv) => ({ id: inv.id, keys: [...inv.keys] })),
			platformWarnings: manager.platformWarnings().map((w) => ({
				id: w.id,
				keys: [...w.keys],
				terminal: w.terminal,
				reason: w.reason,
				source: w.source,
			})),
		};
	};
	const pipelineSeams: BootPipelineSeams = {
		actionKeyLabel,
		bindAcpHandoff,
		buildBanner,
		BUILTIN_SLASH_COMMANDS,
		BUILTIN_SLASH_NAMES,
		callReadWidth,
		callRepeatsAsRead,
		clampThinkingLevel,
		createAcpElicitationChannel,
		createAcpInterviewChannel,
		createChatLoop,
		createLoopGuardRegistration,
		createProductionAutoCompact,
		createSystemOneOneShot,
		createToolProseRegistration,
		createTurnControlRunner,
		createTurnOutcomeCollector,
		cwdHash,
		detectPlatformKeybindingWarnings,
		detectTerminalKeySupport,
		emitQuotaNotice,
		EXIT_RELEASE_MS,
		formatExtensionReloadNotice,
		formatInvalidKeybindingNotice,
		formatPlatformKeybindingNotice,
		INTERACTIVE_LOOP_BLOCK_BUDGET,
		INTERACTIVE_SAME_CALL_BLOCK_LIMIT,
		loadInteractiveIndex: seams.loadInteractiveIndex,
		printJsonSessionHeader,
		projectKeymap,
		readFlowSessionEntries,
		readOrchTurnToolCallBudget,
		readRecentSessionEntriesForContract,
		readSessionEntriesForCompact,
		releasePancodeLoadedModelsOnExit,
		replayCurrentSession,
		runWatchdogReview,
		selectModel,
		setProtectedModelsProvider,
		validateKeybindings,
		wrapTextWithAnsi,
	};
	const outcome = await runBootPipeline(options, pipelineSeams);
	if (outcome.kind === "exit") return outcome.result;
	if (!options.headless) startIdleHeapTrim();
	if (options.acp) {
		const { onReady, deferDispatchEngine } = options.acp;
		// A deferred dispatch engine reaches the ACP front with ready, which starts its load after the binding answer.
		const ready = onReady && deferDispatchEngine === true ? () => onReady(outcome.surface.loadDispatchEngine) : onReady;
		return runAcpSurface(outcome.surface, seams, { ...options.acp, ...(ready ? { onReady: ready } : {}) });
	}
	if (options.headless) return runHeadlessSurface(outcome.surface, seams, options.headless);
	return runInteractiveSurface(outcome.surface, seams);
}

/** The shared handoff service, bound to one host's session and chat for the ACP server. */
function bindAcpHandoff(deps: HandoffServiceDeps): AcpHandoffControl {
	return {
		prepare: (goal) => prepareHandoff(deps, goal),
		commit: (draft, document) => commitHandoff(deps, draft, document),
	};
}
