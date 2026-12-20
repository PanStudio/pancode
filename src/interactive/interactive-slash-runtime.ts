// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../core/config.js";
import type { FrameClock } from "../core/frame-clock.js";
import { mainRoute } from "../core/route-layers.js";
import type { PendingSkillRequest } from "../core/skill-activation.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { ConfigChangeSource } from "../core/telemetry/live-events.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { NoticeLevel } from "../core/views/notice-words.js";
import type { AgentsContract } from "../domains/agents/contract.js";
import type { AttachOperations } from "../domains/attach/host.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { ExtensionsContract } from "../domains/extensions/index.js";
import type { HubContract } from "../domains/hub/index.js";
import type { installSkill } from "../domains/hub/skills/marketplace.js";
import {
	type ProvidersContract,
	type ResolvedThinkingCapability,
	resolveModelRuntimeCapabilitiesForProviders,
	type ThinkingLevel,
} from "../domains/providers/index.js";
import type { SessionContract, SessionEntry } from "../domains/session/index.js";
import type { ShareArchiver } from "../domains/share/index.js";
import type { TelemetryView } from "../domains/telemetry/contract.js";
import type { UserTasksStore } from "../domains/user-tasks/store.js";
import type { ImageContent } from "../engine/types.js";
import type { ChatLoop } from "../session-control/chat-loop.js";
import { type OracleDigestSources, oracleBriefingFromEntries } from "../session-control/oracle.js";
import type {
	ContextClearCommandOptions,
	ContextWikiAction,
	FleetRunStartOptions,
	HubBrowseRequest,
	InitCommandOptions,
	RunIo,
	SlashCommandContext,
	SlashCommandDispatchResult,
	TaskMemorySeedCommandResult,
} from "../session-control/slash-command-types.js";
import { parseSlashCommand, type SettingsAreaId } from "../session-control/slash-commands.js";
import { dispatchSlashCommand } from "../session-control/slash-dispatch.js";
import type { WorkerEntryState } from "../session-control/worker-stream.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import type { JobOperations } from "../tools/job-types.js";
import type { ChatPanel } from "./chat-panel.js";
import { appendNotice } from "./command-output.js";
import type { PendingModelScope } from "./overlays/model-scope.js";
import type { ThinkingLevelChoice } from "./overlays/thinking-level.js";
import type { SubmitPhase } from "./render-trace.js";
import { createSlashContext } from "./slash-runtime/context.js";
import type { SlashRuntimeScope } from "./slash-runtime/scope.js";
import { createSlashSubmit } from "./slash-runtime/submit.js";

export interface InteractiveSlashSubmitExpansion {
	text: string;
	images: ImageContent[];
	workingContextPaths: string[];
	pendingSkillRequests: PendingSkillRequest[];
	/**
	 * The typed line to paint and persist instead of `text`, and for a prompt
	 * template the note naming it; see `InteractiveSubmitExpansion`. An
	 * operator `/skill` carries its editor line without a note, so its row
	 * leads with `/skill <name>` live and on resume.
	 */
	display?: { text: string; note?: string };
	/** A prompt template's `allowed-tools`; see `SubmitExpansion.constraints`. */
	constraints?: TurnConstraints;
	/** See `SubmitExpansion.template`. */
	template?: string;
	/** See `SubmitExpansion.promptRefusal`. */
	promptRefusal?: string;
}

type SlashChat = Pick<
	ChatLoop,
	| "operatorMemory"
	| "discoverOperatorEgg"
	| "eggsCommand"
	| "clearSkillSurface"
	| "getSessionId"
	| "isStreaming"
	| "refuseSkillRequests"
	| "submit"
	| "toolLimits"
> &
	Partial<Pick<ChatLoop, "attach" | "turnPreparation">>;
type SlashChatPanel = Pick<ChatPanel, "appendReplayBlock" | "appendUser" | "stagePendingUser">;
type SlashResources = Pick<HubContract, "prompts" | "promptsForDisplay" | "expandPromptTemplate" | "reload">;
type SlashExtensions = Pick<ExtensionsContract, "list">;
type SlashAgents = Pick<AgentsContract, "getSpec" | "listSpecs">;
type SlashShare = Pick<ShareArchiver, "writeArchive" | "planImport" | "importArchive">;

export interface InteractiveSlashRuntimeDeps {
	openTransientAskUser?: AskUserHandler;
	/** Opens the arcade egg when the text is its trigger phrase; true means the text was consumed. */
	arcadeEgg?: (text: string) => boolean;
	/** Note a harness feature the operator used, so its tip retires. */
	recordFeature?: (feature: string) => void;
	keyboardActions?: SlashCommandContext["keyboardActions"];
	operatorExtensions?: SlashCommandContext["operatorExtensions"];
	extensionDev?: SlashCommandContext["extensionDev"];
	showExtensionCard?: SlashCommandContext["showExtensionCard"];
	showExtensionOutput?: SlashCommandContext["showExtensionOutput"];
	io: RunIo;
	bus: TelemetryHub;
	dispatch: DispatchContract;
	getDecisionBoard?: SlashCommandContext["getDecisionBoard"];
	providers: ProvidersContract;
	chat: SlashChat;
	chatPanel: SlashChatPanel;
	resources?: SlashResources;
	mcpPromptClaims?: SlashCommandContext["mcpPromptClaims"];
	extensions?: SlashExtensions;
	reloadExtensions?: SlashCommandContext["reloadExtensions"];
	reloadPlugins?: SlashCommandContext["reloadPlugins"];
	mcpStatuses?: SlashCommandContext["mcpStatuses"];
	reloadClasses?: SlashCommandContext["reloadClasses"];
	restart?: SlashCommandContext["restart"];
	moveFolder?: SlashCommandContext["moveFolder"];
	openProjectTrust?: SlashCommandContext["openProjectTrust"];
	interop?: SlashCommandContext["interop"];
	agents?: SlashAgents;
	share?: SlashShare;
	userTasks?: UserTasksStore;
	getSettings?: () => Readonly<PancodeSettings>;
	writeSettings?: (next: PancodeSettings) => void;
	/**
	 * Scoped commit of one settings leaf, the same path /settings edits take.
	 * Slash commands use scope "session": they change the running session, and
	 * making a value permanent stays the Settings overlay's explicit choice.
	 */
	commitSetting?: (
		id: string,
		next: PancodeSettings,
		scope: "session" | "project" | "global",
		source?: ConfigChangeSource,
	) => void;
	onSelectModel?: (
		ref: { connection: string; model: string },
		scope: "session" | "project" | "global",
		source?: ConfigChangeSource,
	) => void;
	onSetThinkingLevel?: (
		level: ThinkingLevel,
		scope?: "session" | "project" | "global",
		source?: ConfigChangeSource,
	) => void;
	onCompact?: (instructions: string | undefined) => Promise<void>;
	onRecoverHandoff?: (handoffId: string, action: "reduce" | "deliver") => Promise<void>;
	onInit?: (options: InitCommandOptions, io?: RunIo) => Promise<unknown>;
	onContextClear?: (options: ContextClearCommandOptions, io?: RunIo) => Promise<void>;
	onContextRefresh?: (io?: RunIo) => Promise<void>;
	runContextWikiCommand?: (
		cwd: string,
		query?: string,
		action?: ContextWikiAction,
		io?: { notice?: (level: NoticeLevel, text: string) => void },
	) => Promise<{ level: NoticeLevel; text: string }>;
	/** Review and run the self-upgrade lifecycle after explicit operator consent. */
	startUpgrade?: () => void;
	stateDir: string;
	shutdown: () => void | Promise<void>;
	requestRender: () => void;
	beforeSemanticSubmit?: () => void;
	/**
	 * Record an operator command's echo in the session, so `/resume` states it
	 * above the run it started. Absent hosts do not persist it.
	 */
	recordOperatorCommand?: (text: string) => void;
	/**
	 * Bring a fullscreen transcript back to its live edge. A submission asks
	 * for what comes next, so a view the operator scrolled up follows the new
	 * turn again. A regular-screen host has no viewport to move.
	 */
	returnToLiveEdge?: () => void;
	settleVisibleFrame?: (reason: string) => Promise<void>;
	refreshFooter: () => void;
	dismissContextBootstrapNotices: () => void;
	readStructuredEntries: (sessionId: string) => ReadonlyArray<SessionEntry>;
	/** The live telemetry view whose turn spend `/export` receipts read, as the transcript's do (#434 §11.3). */
	getTelemetry?: () => TelemetryView | null;
	/** The TUI's frame clock, whose live and peak rates `/doctor` reports. */
	frameClock?: Pick<FrameClock, "rate" | "peakRate" | "overrunCount">;
	/**
	 * Leaf lookup for `/export`, so the export follows the branch the session
	 * is actually on. current.jsonl still holds the abandoned turns after a
	 * `/tree` pin, and an unscoped rehydrate reproduced them (issue #109).
	 * `/context recall` uses the same leaf for its fold, plus `appendEntry` for
	 * the `contextRecall` record.
	 */
	session?: Pick<SessionContract, "leafId" | "current" | "appendEntry" | "setName">;
	expandSubmit: (text: string) => Promise<InteractiveSlashSubmitExpansion>;
	/** Render-trace stamps for one chat submit; the armed trace is the only consumer. */
	onSubmitPhase?: (submitSeq: number, phase: SubmitPhase) => void;
	openAskUser: AskUserHandler;
	openSkillsHub: (request?: HubBrowseRequest) => void;
	openUsage: (tab?: import("../session-control/slash-command-types.js").UsageTab) => void;
	/** Run one `/btw` side question in its own overlay. */
	openSideQuestion: (question: string) => void;
	/** Run one `/draft` in its own overlay. */
	openDraft: (request: string, count: number) => void;
	/** Open `/preview [text]` read-only Markdown preview overlay. */
	openPromptPreview?: (text?: string) => void;
	/** Open `/template [preset]` section-by-section prompt builder overlay. */
	openPromptTemplate?: (preset?: string) => void;
	/** Run one `/handoff <goal>`: extract, review, and seed a successor session. */
	startHandoff: (goal: string) => void;
	/** `/report`: the report review, its status list, and forgetting a draft. */
	openReport?: SlashCommandContext["openReport"];
	showReportStatus?: SlashCommandContext["showReportStatus"];
	forgetReport?: SlashCommandContext["forgetReport"];
	/** Run one `/fleet run <playbook>`: approval preview first, dispatch only on accept. */
	startFleetRun?: (name: string, vars: Readonly<Record<string, string>>, options?: FleetRunStartOptions) => void;
	/**
	 * Run one `/council <task>`: the prepared dispatch-tool arguments go through
	 * the ordinary tool-admission path, so supervised autonomy parks the call and
	 * the approval overlay opens before any member runs. Absent on a host with no
	 * tool registry, in which case `/council` says so.
	 */
	runCouncilDispatch?: SlashCommandContext["runCouncilDispatch"];
	openContextView: () => void;
	toggleContextBoard: () => string | null;
	openTasks: () => void;
	openDecisions: () => void;
	openMemory: () => void;
	seedTaskMemory?: () => TaskMemorySeedCommandResult;
	openBoard?: SlashCommandContext["openBoard"];
	openWeb?: SlashCommandContext["openWeb"];
	openView: (filter?: string) => void;
	/** The attach socket behind `/attach`. Absent outside the interactive terminal. */
	attach?: AttachOperations;
	/** Local dictation control behind `/voice`. Absent outside the interactive terminal. */
	voice?: SlashCommandContext["voice"];
	/** The shared job control behind `/loop`. Absent where no session-owned job host exists. */
	jobs?: JobOperations;
	openModel: () => void;
	openRoutes?: () => void;
	/** Apply a resolved `/model <pattern>` swap for this session the way Enter in the picker does, notice included. */
	applyModelSession?: (ref: PendingModelScope) => void;
	openSettings: (area?: SettingsAreaId) => void;
	openFleetRuns?: () => void;
	openCollectives?: () => void;
	openArena?: SlashCommandContext["openArena"];
	openCampaign?: SlashCommandContext["openCampaign"];
	openResearch?: SlashCommandContext["openResearch"];
	openResume: (target?: string) => void;
	startNewSession: () => void;
	openTree: () => void;
	openRewind?: () => void;
	openMessagePicker: (name?: string) => void;
	openHelp: (query?: string) => void;
	openTour?: () => void;
	openWhatsNew?: () => void;
	openExtensions: () => void;
	openInterop?: () => void;
	openContextReset: () => void;
	/** `/thinking` with no level: the plain level list. */
	openThinkingLevel?: (
		choices: ReadonlyArray<ThinkingLevelChoice>,
		current: string | undefined,
		onPick: (level: string) => void,
	) => void;
	setEditorText: (text: string) => void;
	/** Puts a refused submission back into the editor when the editor is still empty; returns true when restored. */
	restoreRefusedDraft?: (text: string) => boolean;
	/** Worker blocks this session folded, oldest first; `/share` picks a finished one. */
	listWorkerRuns?: () => ReadonlyArray<WorkerEntryState>;
	getCwd?: () => string;
	installSkill?: typeof installSkill;
	now?: () => Date;
}

/**
 * An editor line on its way through command dispatch. Pi already cleared the
 * editor, so a chat submission takes the draft over: the line enters prompt
 * history once its `@path` attachments expand, and a cancelled expansion puts
 * it back in the editor instead.
 */
export interface ChatDraft {
	/** Set when a chat submission took the draft over; the editor then leaves its history to it. */
	claimed: boolean;
	admitted(): void;
	cancelled(): void;
}

export interface InteractiveSlashRuntime {
	context: SlashCommandContext;
	notice: SlashCommandContext["notice"];
	dispatchCommand(text: string, draft?: ChatDraft): SlashCommandDispatchResult;
	/** Admit captured Stage 0 input without waiting for the model turn to finish. */
	admitCommand(text: string, signal?: AbortSignal): Promise<SlashCommandDispatchResult>;
}

/** Owns slash-command context construction and its asynchronous command state. */

/** Thinking capability of the active orchestrator connection and model, or null when unresolved. */
export function resolveThinkingCapability(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
): ResolvedThinkingCapability | null {
	const main = mainRoute(settings);
	const resolved = resolveModelRuntimeCapabilitiesForProviders(
		providers,
		main?.connection ?? null,
		main?.model ?? null,
		main?.thinkingLevel ?? "off",
	);
	return resolved?.thinking ?? null;
}

/**
 * Thinking levels permitted for the active orchestrator connection. This is the
 * same resolved surface used by the runtime payload builders and dashboard.
 * Unknown or unconfigured connections return `["off"]`.
 */
export function resolveAvailableThinkingLevels(
	providers: ProvidersContract,
	settings: Readonly<PancodeSettings>,
): ReadonlyArray<ThinkingLevel> {
	return resolveThinkingCapability(providers, settings)?.supportedLevels ?? ["off"];
}

export function createInteractiveSlashRuntime(deps: InteractiveSlashRuntimeDeps): InteractiveSlashRuntime {
	const cwd = (): string => deps.getCwd?.() ?? process.cwd();
	const resources = deps.resources;
	const userTasks = deps.userTasks;
	// The last rejected settings reload, for /doctor: the footer notice can be
	// clamped or dismissed, and doctor re-reads the file, which says nothing
	// about the settings this session is still running on (M-25). One
	// subscription for the runtime's life, which is the session's.
	let settingsReloadFailure: string | null = null;
	deps.bus.subscribe("config.reload_failed", (payload) => {
		settingsReloadFailure = typeof payload?.message === "string" ? payload.message : null;
	});

	const oracleBriefingSources = (): Omit<OracleDigestSources, "question"> => {
		const sessionId = deps.chat.getSessionId();
		if (sessionId === null) return { decisions: [], tasks: [], compactionSummary: null };
		const leafTurnId = deps.session?.leafId(sessionId) ?? undefined;
		return oracleBriefingFromEntries(deps.readStructuredEntries(sessionId), leafTurnId);
	};

	const appendCommandNotice: SlashCommandContext["notice"] = (level, text, options) => {
		appendNotice(
			level,
			text,
			{
				appendReplayBlock: (renderBlock) => deps.chatPanel.appendReplayBlock(renderBlock),
				requestRender: deps.requestRender,
			},
			undefined,
			options,
		);
	};

	const scope: SlashRuntimeScope = {
		deps,
		cwd,
		resources,
		userTasks,
		...(deps.runContextWikiCommand ? { runContextWikiCommand: deps.runContextWikiCommand } : {}),
		get settingsReloadFailure() {
			return settingsReloadFailure;
		},
		oracleBriefingSources,
		appendCommandNotice,
		latestAdmission: Promise.resolve(),
		latestLocalOperation: Promise.resolve(),
		activeAdmissionSignal: undefined,
		activeOperatorText: undefined,
		activeDraft: undefined,
		activeAdmissionCaptured: false,
		get submit() {
			return submit;
		},
		get context() {
			return context;
		},
	};
	const submit = createSlashSubmit(scope);
	const { recordSlashFeature } = submit;
	const context = createSlashContext(scope);

	return {
		context,
		notice: appendCommandNotice,
		dispatchCommand: (text, draft) => {
			recordSlashFeature(text);
			const command = parseSlashCommand(text);
			const previous = scope.activeOperatorText;
			const previousDraft = scope.activeDraft;
			scope.activeOperatorText = command.kind === "unknown" ? text : undefined;
			scope.activeDraft = draft;
			try {
				return dispatchSlashCommand(command, context);
			} finally {
				scope.activeOperatorText = previous;
				scope.activeDraft = previousDraft;
			}
		},
		admitCommand: async (text, signal) => {
			signal?.throwIfAborted();
			recordSlashFeature(text);
			// Pane opens and focus changes mutate a remote registry. A following
			// slash read must observe their settled state, just as the tool path does.
			await scope.latestLocalOperation;
			const command = parseSlashCommand(text);
			const before = scope.latestAdmission;
			const localBefore = scope.latestLocalOperation;
			const previousSignal = scope.activeAdmissionSignal;
			const previousCaptured = scope.activeAdmissionCaptured;
			const previousOperatorText = scope.activeOperatorText;
			scope.activeOperatorText = command.kind === "unknown" ? text : undefined;
			scope.activeAdmissionSignal = signal;
			scope.activeAdmissionCaptured = true;
			let result: SlashCommandDispatchResult;
			try {
				result = dispatchSlashCommand(command, context);
			} finally {
				scope.activeAdmissionSignal = previousSignal;
				scope.activeAdmissionCaptured = previousCaptured;
				scope.activeOperatorText = previousOperatorText;
			}
			if (scope.latestAdmission !== before) await scope.latestAdmission;
			if (scope.latestLocalOperation !== localBefore) await scope.latestLocalOperation;
			return result;
		},
	};
}
