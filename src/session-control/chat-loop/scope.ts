// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { AsyncLocalStorage } from "node:async_hooks";
import type { PendingSkillRequest, PendingSkillToolPolicy, SkillSurfaceChange } from "../../core/skill-activation.js";
import type { TurnConstraints } from "../../core/turn-constraints.js";
import type { MiddlewareToolChoiceControl } from "../../domains/middleware/index.js";
import type { createConversationEggs } from "../../domains/session/easter-eggs.js";
import type { RetrySettings } from "../../domains/session/retry.js";
import type { EngineAgentHandle, EngineAgentOptions } from "../../engine/agent.js";
import type { HeadlessObservationPool } from "../../tools/observation.js";
import type { ToolInvokeOptions } from "../../tools/registry/contract.js";
import type { ChatLoop, ChatLoopEvent, ChatNoticeEvent, CreateChatLoopDeps } from "../chat-loop.js";
import type { NoticeSource } from "../notice-source.js";
import type { TurnControlRunner } from "../turn-control-runner.js";
import type { TurnPreparationPhase, TurnPreparationStep } from "../turn-state.js";
import type { createChatLoopBus } from "./bus.js";
import type { createChatLoopComposition } from "./composition.js";
import type { createChatLoopStateMachine } from "./state-machine.js";
import type { createChatLoopSteering } from "./steering.js";

type ChatLoopComposition = ReturnType<typeof createChatLoopComposition>;
type ChatLoopBus = ReturnType<typeof createChatLoopBus>;
type ChatLoopStateMachine = ReturnType<typeof createChatLoopStateMachine>;
type ChatLoopSteering = ReturnType<typeof createChatLoopSteering>;

/**
 * The parts a stage reads before they exist: filled once just before createChatLoop returns, and read only inside
 * closures that run after that.
 */
export interface ChatLoopLate {
	api: ChatLoop;
	submitTracked: ChatLoop["submit"];
	stepTurnEnd: ChatLoopStateMachine["stepTurnEnd"];
	keepalive: ChatLoopStateMachine["keepalive"];
}

/**
 * What createChatLoop builds before its stages: the deps, callbacks and constants every stage reads. The turn's
 * mutable facts live in the turn state (`turn-state.ts`), never here.
 */
export interface ChatLoopBase {
	readonly deps: CreateChatLoopDeps;
	readonly createAgent: (options?: EngineAgentOptions) => EngineAgentHandle;
	readonly middlewareToolChoice: MiddlewareToolChoiceControl;
	readonly noteTurnControlCollection: (result: Awaited<ReturnType<TurnControlRunner["run"]>>) => void;
	readonly toolStartTimes: Map<string, number>;
	readonly setTurnPreparation: (phase: TurnPreparationPhase) => void;
	readonly markPreparationStep: (step: TurnPreparationStep) => void;
	readonly endPreparationCompaction: () => void;
	readonly emit: (event: ChatLoopEvent) => void;
	readonly refuseSkillRequests: (
		requests: ReadonlyArray<PendingSkillRequest>,
		inlinedPaths: ReadonlyArray<string>,
	) => boolean;
	readonly emitFooterNotice: (level: ChatNoticeEvent["level"], text: string, key: string) => void;
	readonly emitNotice: (
		text: string,
		level?: ChatNoticeEvent["level"],
		key?: string,
		skillSurface?: SkillSurfaceChange,
		source?: NoticeSource,
	) => void;
	readonly armSkillSurface: (
		policy: PendingSkillToolPolicy | undefined,
		loadedBefore?: ReadonlySet<string>,
		explicitOff?: boolean,
	) => void;
	readonly emitAdmissionNotice: (text: string, reason: string, level?: ChatNoticeEvent["level"]) => void;
	readonly visionModelOptions: () => string[];
	readonly nullRuntimeAdmissionReason: () => string;
	readonly retrySettings: () => RetrySettings;
	readonly headlessObservation: HeadlessObservationPool | null;
	readonly missingOutputs: () => string[];
	readonly hostRunContext: AsyncLocalStorage<ToolInvokeOptions["hostRun"]>;
	readonly preparingSubmits: () => number;
	readonly operatorToolLimits: TurnConstraints | undefined;
	readonly sessionResetListeners: Set<() => void>;
	readonly eggs: ReturnType<typeof createConversationEggs>;
	readonly leavePreparation: () => void;
	readonly enterPreparation: () => void;
	readonly sideQuestionRound: NonNullable<CreateChatLoopDeps["runSideQuestion"]>;
	readonly currentToolInvokeOptions: (toolCallId?: string) => Partial<ToolInvokeOptions>;
	readonly late: ChatLoopLate;
}

/** The scope a stage after the composition reads: the base widened by each stage built so far, in build order. */
export type ChatLoopAfterComposition = ChatLoopBase & ChatLoopComposition;
export type ChatLoopAfterBus = ChatLoopAfterComposition & ChatLoopBus;
export type ChatLoopAfterStateMachine = ChatLoopAfterBus & ChatLoopStateMachine;

/** The whole scope, once every stage is built: what the submit, cancel and command modules read. */
export type ChatLoopScope = ChatLoopAfterStateMachine & ChatLoopSteering;
