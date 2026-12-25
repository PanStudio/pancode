// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SandboxAvailability } from "../core/sandbox/types.js";
import type { CommsRoundOutcome, CommsRoundRequest } from "../domains/attach/index.js";
import type { AutonomyBoundaryAbortReason } from "../domains/safety/index.js";
import { createConversationEggs } from "../domains/session/easter-eggs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import type { BackgroundWork } from "../tools/background-work.js";
import type { SealedCompletion } from "../tools/finish.js";
import { type AttachController, type AttachScreenPorts, createAttachController } from "./attach-host.js";
import type { MachineTurnProjectionHost, MachineTurnRequest, MachineTurnResult } from "./job-turn-types.js";
import type { TurnControlRunner } from "./turn-control-runner.js";

export { runOutOfTurnRound } from "./side-question.js";
export { createTurnControlRunner } from "./turn-control-runner.js";

import { mainRoute } from "../core/route-layers.js";
import type { LiveBudgetView } from "../domains/context/budget/live-view.js";
import type { WorkerContextSnapshot } from "../domains/context/worker/contract.js";
import type { MemoryInterventionRegistration } from "../domains/memory/intervention/types.js";
import type { MemoryPromptRequest } from "../domains/memory/prompt-cache.js";
/**
 * The chat loop: one turn's state machine.
 *
 * Composition of single-owner turn modules:
 *   - turn-runtime.ts      connection resolution, hot-swap, agent + event pipeline
 *   - turn-context.ts      prompt compile cache, snapshots, compaction
 *   - turn-persistence.ts  session-ledger appends
 *   - turn-queues.ts       steer/follow-up mirror, stranded-steer resubmit
 *   - turn-recovery.ts     overflow compact-and-retry, transient retry chain
 *   - turn-middleware.ts   turn hooks and the reminder buffer
 *
 * This file owns the ChatLoop public surface and composes the chat-loop/
 * modules, which coordinate through one scope and the turn state.
 */

import type { PancodeSettings } from "../core/config.js";
import type { ThinkingLevel } from "../core/defaults.js";
import { type PendingSkillRequest, type SkillSurfaceChange, skillSurfaceNames } from "../core/skill-activation.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { TurnAbortSource } from "../core/telemetry/live-events.js";
import { snapshotTurnConstraints, type TurnConstraints } from "../core/turn-constraints.js";
import type { TurnOrigin, TurnToolCall } from "../core/turn-origin.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import type { QueuedMemberView } from "../core/views/steering-format.js";
import type { BudgetInspection } from "../domains/context/budget/inspection.js";
import type { DispatchContract } from "../domains/dispatch/index.js";
import type { PinnedContextBlock } from "../domains/extensions/pinned-context.js";
import type { BackgroundCompactionBudget, CompactInput, CompactResult } from "../domains/memory/compaction/types.js";
import {
	type CompletionFact,
	createMiddlewareToolChoiceControl,
	type MiddlewareContract,
	type MiddlewareRegistrar,
	type MiddlewareToolChoiceControl,
} from "../domains/middleware/index.js";
import type { PromptsContract } from "../domains/prompts/contract.js";
import type { ProvidersContract, ResolvedRuntimeConnection } from "../domains/providers/index.js";
import type { AutonomyHalt, AutonomyStatus } from "../domains/safety/autonomy-window.js";
import type { ProtectedArtifactState } from "../domains/safety/protected-artifacts.js";
import type { SchedulingContract } from "../domains/scheduling/contract.js";
import type { ContextLedger } from "../domains/session/context-ledger.js";
import type { SessionContract } from "../domains/session/contract.js";
import type { CompactionTrigger, SessionEntry } from "../domains/session/entries.js";
import type { TelemetryContract } from "../domains/telemetry/contract.js";
import { createEngineAgent } from "../engine/agent.js";
import type { AgentEvent, AgentMessage, ImageContent } from "../engine/types.js";
import type { AutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { AskUserToolPolicy, ToolInvokeOptions, ToolRegistry } from "../tools/registry/contract.js";
import type { VisionSidecar } from "../tools/vision-sidecar.js";
import type { ApprovalRequestView } from "./approval-request-view.js";
import { createChatLoopAdmission } from "./chat-loop/admission.js";
import { createChatLoopBus } from "./chat-loop/bus.js";
import { createChatLoopCancel } from "./chat-loop/cancel.js";
import { createChatLoopComposition } from "./chat-loop/composition.js";
import { createChatLoopContextCommands } from "./chat-loop/context-commands.js";
import { createChatLoopMachineTurn } from "./chat-loop/machine-turn.js";
import { createChatLoopNotices } from "./chat-loop/notices.js";
import { createChatLoopRouteMove } from "./chat-loop/route-move.js";
import type { ChatLoopBase, ChatLoopLate, ChatLoopScope } from "./chat-loop/scope.js";
import { createChatLoopSessionCommands } from "./chat-loop/session-commands.js";
import { createChatLoopSessionReset } from "./chat-loop/session-reset.js";
import { createChatLoopSideRounds } from "./chat-loop/side-rounds.js";
import { createChatLoopStateMachine } from "./chat-loop/state-machine.js";
import { createChatLoopSteering } from "./chat-loop/steering.js";
import { createChatLoopSubmit } from "./chat-loop/submit.js";
import { createChatLoopToolOptions, toolInvokeOptions } from "./chat-loop/tool-options.js";
import { createTurnPhase, type TurnPhaseListener, turnInFlight } from "./chat-loop/turn-phase.js";
import type { HandoffRepairInput } from "./handoff-round.js";
import type { TeamRouteSeat } from "./mail-delivery.js";
import type { HostNoticeSink, NoticeSource } from "./notice-source.js";
import type { OperatorMemoryChip, OperatorMemoryCommands, OperatorMemoryStorePort } from "./operator-memory.js";
import { type OutOfTurnRoute, runSideQuestion } from "./side-question.js";
import type { AgentStatusEvent, ModelRequestFacts } from "./status-types.js";
import type { TriageSystemOne } from "./steering-triage.js";
import type { LiveContextUsage, TurnContextDeps } from "./turn-context.js";
import type { TurnOutcomeCollector } from "./turn-outcome-collector.js";
import type {
	PendingOperatorMessage,
	PromptBatch,
	QueueContinuation,
	QueuedChatMessage,
	QueuedMessageKind,
	QueuedMessagesSnapshot,
	QueueRemovalReason,
	SteeringMode,
} from "./turn-queues.js";
import type { RetryForecast, RetryStatusEvent } from "./turn-recovery.js";
import type { AssistantDeltaEvent } from "./turn-runtime/types.js";
import { type AgentRuntime, type ChatLoopRunSnapshot, createTurnState, type TurnPhase } from "./turn-state.js";

export type { PendingOperatorMessage, QueuedChatMessage } from "./turn-queues.js";
export type { MovedRoute, RetryStatusPayload, RetryStatusPhase } from "./turn-recovery.js";
export type { ChatLoopRunSnapshot } from "./turn-state.js";

interface QueueUpdateEvent {
	type: "queue_update";
	messages: QueuedChatMessage[];
}

/**
 * A queued steer or follow-up the engine just injected into the run. Emitted
 * at injection time (never at enqueue time) so the transcript shows the user
 * turn exactly when the model sees it, mirroring the pi-coding-agent flow
 * where a pending message leaves the queue panel and enters the chat in the
 * same beat. Enqueue time shows the text only in the steering-queue panel.
 */
interface QueuedUserTurnEvent {
	display?: { text: string; note?: string };
	origin?: string;
	type: "queued_user_turn";
	text: string;
	/** `interrupt` marks a message that cancelled the run and was submitted as a fresh prompt. */
	kind: QueuedChatMessage["kind"] | "interrupt";
	/** A framed batch's members, each drawn as its own user row with its `#n` badge. */
	members?: ReadonlyArray<QueuedMemberView>;
	/**
	 * True when the submitting client already holds this text (its own opening prompt); false for mail PanCode
	 * delivered (in-run injection, a fresh-prompt batch, a server-assembled replacement prompt, a turn it started).
	 */
	clientOwnedPrompt: boolean;
}

/**
 * First-class advisory event. `surface` says where the notice belongs:
 * "transcript" notices are turn-adjacent chat lines (cancellations,
 * compaction summaries, configuration errors) and "footer" notices are
 * ambient status (nudge chips). Notices are never assistant messages: they
 * carry no `message_end`, cannot become a headless turn's answer, and never
 * end a run.
 */
export interface ChatNoticeEvent {
	type: "notice";
	level: NotificationLevel;
	surface: "footer" | "transcript";
	text: string;
	key?: string;
	/**
	 * Present only on a notice that reports a turn PanCode refused to start. The
	 * `reason` is a closed-set code, not prose: protocol surfaces (the ACP
	 * server) fail the turn with it instead of returning an empty success, and
	 * every other surface renders the notice exactly as before.
	 */
	admission?: { reason: string };
	/** Present only on the notice that entries wait in a held queue; the TUI names its bound keys. */
	heldQueue?: { count: number };
	/** Present only on the notice that a session change took these operator messages unsent; the TUI returns them to the composer. */
	queueDropped?: { texts: string[] };
	/**
	 * Present only on a notice about the skill tool surface. The TUI transcript
	 * states it as a `§` row (or, for a load that narrows nothing, not at all,
	 * since the load's own row says so); every other surface renders the text.
	 */
	skillSurface?: SkillSurfaceChange;
	/**
	 * Present only on the footer notice that the next response's prompt cache
	 * may be cold, naming why (`prompt_recompiled`, `dispatch`, …). The TUI
	 * transcript keeps them for the run and the Detailed receipt states them.
	 */
	coldReasons?: ReadonlyArray<string>;
	/**
	 * Present only on the transcript notice that closes a turn the operator
	 * cancelled. The level stays `warning` for headless and protocol surfaces;
	 * the TUI transcript marks it cancelled, as the footer verb does.
	 */
	operatorCancel?: true;
	/**
	 * Present only on the answer to a command the operator typed, such as /context compact. The TUI
	 * transcript wraps it whole as it does other command output, where an event keeps one row.
	 */
	commandReply?: true;
	/**
	 * Present only on the transcript notice that closes a turn an interrupt cut
	 * short to deliver a new message, or that a budget roll stopped at its tool
	 * boundary (XR-6): a run follows, so the turn was redirected and a headless
	 * or protocol host waits for that run instead of ending (bt-41).
	 */
	redirect?: true;
	/**
	 * Present only on an advisory, text addressed to the operator. The TUI
	 * transcript frames it under the source's title; every other surface renders
	 * the text. A notice without a source is an event and keeps its gutter row.
	 */
	source?: NoticeSource;
	/**
	 * Present only on the notice that reports an operator memory capture
	 * ("remember that ...", `# ...`, `/remember`). ACP carries it as
	 * `_meta["pancode/memory"]` so a client can draw the chip's actions.
	 */
	memory?: OperatorMemoryChip;
}

/**
 * Approval-lifecycle signal for a tool call that pi already started
 * (`tool_execution_start` fires before admission parks the body). The
 * interactive composition root emits it from the registry's
 * permission-required signal ("awaiting-approval") and from the operator's
 * one-shot grant ("resumed") so the chat panel can restyle the exact parked
 * segment instead of leaving a counting running line. Deny/cancel needs no
 * state here: the parked promise resolves blocked and the segment settles
 * through its ordinary `tool_execution_end`.
 */
export type ToolApprovalStateEvent =
	| {
			type: "tool_approval_state";
			toolCallId: string;
			state: "awaiting-approval";
			/**
			 * Already-redacted facts shown by the permission overlay. This payload
			 * exists only on the live event and is never written to the session
			 * ledger; the transcript renderer must not reconstruct safety facts
			 * from raw tool arguments.
			 */
			view: ApprovalRequestView;
			/**
			 * The card for this call is on the dock, so the transcript row keeps
			 * only its head: the dock already shows the target and the reason.
			 */
			docked?: boolean;
	  }
	| {
			type: "tool_approval_state";
			toolCallId: string;
			/**
			 * `judging`: the safety judge holds the call before admission, so it is
			 * not running yet. `resumed`: the call was admitted, by the operator's
			 * grant or the judge's allow, and its body runs from here.
			 */
			state: "judging" | "resumed";
			/** On `resumed`: who allowed it when that was not the operator at this terminal, as `attach c2 (apr)`. */
			grantedBy?: string;
	  };

export type ChatLoopEvent = (
	| AgentEvent
	| AssistantDeltaEvent
	| RetryStatusEvent
	| QueueUpdateEvent
	| QueuedUserTurnEvent
	| ChatNoticeEvent
	| AgentStatusEvent
	| ToolApprovalStateEvent
) & {
	modelTimeMs?: number;
	/**
	 * On a `message_end` or `agent_end` that closes a failed attempt: the attempt recovery will try next. The failure is
	 * then an event of a turn still underway, not that turn's outcome.
	 */
	retryPending?: RetryForecast;
};

export interface PromptSubmitInput {
	/** What the operator typed: the template invocation when one expanded. */
	typed: string;
	/** Who started this turn: an operator prompt, PanCode's continuation of a stopped turn, a job or a peer. */
	origin: TurnOrigin;
	/** What the model would receive. */
	text: string;
}

type PromptSubmitVerdict = { kind: "pass"; text: string } | { kind: "block"; reason: string };

export interface ChatSubmitOptions {
	/** Host-only fresh delivery. Its text never enters steering/editor queues (#411). */
	machineTurn?: {
		preparationToken: object;
		onStarting(): boolean;
		onSettled(result: MachineTurnResult): void;
	};
	/** Explicit host-owned task scope; never parsed from the prompt text. */
	constraints?: TurnConstraints;
	/** Presentation only; never part of the model message or persisted text. */
	display?: { text: string; note?: string };
	/** What the session titler reads in place of the turn's text; empty leaves the title alone. */
	titleText?: string;
	/**
	 * Set when this turn was not typed by the operator: who sent it, in words.
	 * Persisted on the user turn and carried through the queue, so the
	 * transcript and any replay attribute it. Never parsed, never sent to the
	 * model.
	 */
	origin?: string;
	/** Ended background work this turn's own text names, so its collection is not announced again. */
	announcedWork?: ReadonlyArray<string>;
	/** An `origin` turn whose text the operator wrote (an operator loop's task or an attach pair message); the safety judge reads it. */
	operatorAuthored?: boolean;
	/** The text is a worker's answer the operator passed on: their turn in every other way, persisted as `WORKER_RESULT_ORIGIN`. */
	workerResult?: boolean;
	/** Rechecked after admission awaits; a retired task inbox cannot start a turn. */
	isAdmissionCurrent?: () => boolean;
	/** Internal: the operator-stop serial when the public submit took its FIFO ticket; a stop since refuses admission. */
	operatorStopSerialAtTicket?: number;
	/** Internal: `activeSubmit` captured when `submitTracked` joined it; an interrupt awaits this run to settle. */
	priorSubmitAtTicket?: Promise<void>;
	/** Internal: monotonic sequence assigned by `submitTracked` so a submit never awaits itself in `sessionResetSettlement`. */
	ticketSeq?: number;
	/** Internal: `submitGeneration` pinned when a public submit took its ticket with no `pendingCreate` in flight. */
	submitGenerationAtTicket?: number;
	/** Host-owned run identity, scoped to this submit and its internal continuations. */
	hostRun?: ToolInvokeOptions["hostRun"];
	images?: ReadonlyArray<ImageContent>;
	/** Files already expanded into this session's working context. */
	workingContextPaths?: ReadonlyArray<string>;
	/** Skill requests parsed by the harness for this turn. Not recorded as loaded until the skill body loads. */
	pendingSkillRequests?: ReadonlyArray<PendingSkillRequest>;
	/** Internal middleware resubmit; does not reset the per-user-prompt stalled-turn nudge cap. */
	requestContinuation?: boolean;
	/** A yolo continuation of a stopped turn; does not reset the count against its cap (#445). */
	yoloContinuation?: boolean;
	/** That continuation's place against `TURN_CONTINUATION_CAP`, for hooks that read the turn's origin. */
	yoloContinuationAttempt?: number;
	/** The last tool call the stopped turn made, which the continuation's prompt_submit hooks read (WTF-P 0.8.3 B6). */
	continuationToolCall?: TurnToolCall;
	/**
	 * Delivery mode when a run is active; ignored when idle. Defaults to
	 * `next-slot`. `interrupt` cancels the run, waits for it to settle, and
	 * submits the text as a fresh prompt; see {@link ChatLoop.interruptRefusal}
	 * for the two states in which it degrades to `next-slot` instead.
	 */
	steering?: SteeringMode;
	/** The interrupt is triage's, not the operator's: the run it cuts short is redirected, not cancelled (bt-41). */
	triageInterrupt?: boolean;
	/** This prompt is an entry taken off the queue: it returns to the head if the prompt never starts (#447). */
	queued?: QueuedChatMessage;
	/** This prompt is a message taken off the queue by a path that does not return it; its recorded path continues. */
	continuesMessage?: QueueContinuation;
	/** This prompt is a framed run of queued operator entries; they return to the head if it never starts. */
	queuedBatch?: PromptBatch;
	/**
	 * While a run is active, queue a constrained submission to start as its own
	 * turn when the run settles instead of refusing it. The interactive Enter
	 * path sets it; a send-now still interrupts, and a caller that needs the
	 * turn's answer (ACP, headless) keeps the refusal.
	 */
	queueConstrainedTurn?: boolean;
	/**
	 * Queue the message at the head of the steering queue instead of the tail:
	 * a send-now the operator chose to wait with, or one the run refused.
	 */
	queueFront?: boolean;
	/**
	 * Commits the presentation of a consumed prompt after preparation opens and
	 * before admission work can make the turn durable. Interactive uses this to
	 * guarantee that even a fast probe or prompt compile paints one pending
	 * frame instead of opening and closing entirely between renderer ticks.
	 */
	onPreparationVisible?: () => Promise<void>;
	/**
	 * Fires when a submission with `constraints` arrives while a turn is live
	 * and is refused instead of queued, so the editor that consumed it can put
	 * the draft back rather than report it as queued.
	 */
	onRefused?: (reason: string) => void;
	/**
	 * Fires when this submit is placed in the active run's steer or follow-up
	 * queue instead of starting a fresh turn, so a caller that painted a pending
	 * row ahead of the FIFO gate can hide it until injection paints the turn.
	 */
	onQueued?: () => void;
	/**
	 * Fires once this submit owns the live turn (`isStreaming()` is true) and
	 * the next queued submit may use streaming queue routing. Stage 0 replay
	 * awaits it; the loop's own admission gate releases on it.
	 */
	onAdmitted?: () => void;
}

/** What the chat loop needs of the autonomous window. */
interface ChatAutonomyWindow {
	halted(): AutonomyHalt | null;
	/** An operator prompt is starting: a fresh window, clearing any halt. */
	operatorSpoke(): void;
	turnStarted(): void;
	turnSettled(): void;
	/** The window's counts for the footer; null below yolo. */
	status?(): AutonomyStatus | null;
}

/**
 * Options for {@link ChatLoop.cancel}. A bare cancel is an operator Esc/Ctrl+C
 * that ends the in-flight turn as an empty aborted message. Passing a `reason`
 * marks the cancel as an explained interrupt (the loop guard, or an operator
 * interrupt-with-message): the chat loop persists a durable, visible assistant
 * turn carrying that reason in place of the empty aborted turn, and tags the
 * `turn.aborted` event with `source`.
 */
export interface ChatCancelOptions {
	/** Operator-facing explanation for a system-initiated stop. */
	reason?: string;
	/** Source of the emitted `turn.aborted` event. Defaults to "stream_cancel". */
	source?: TurnAbortSource;
	/** Short reason carried by the live `turn.aborted` payload. Defaults to a source-appropriate phrase. */
	auditReason?: string;
	/**
	 * Stop at the next tool boundary instead of now: a tool batch already
	 * requested runs to settlement, and the turn stops before its next model
	 * request. An extension write aborted mid-call can be left half applied (F-C16).
	 */
	atToolBoundary?: boolean;
	/** Typed harness abort reason stamped on the closing record and `agent_end` (items 238, 247). */
	abortReason?: AutonomyBoundaryAbortReason;
}

export interface SideQuestionOptions {
	/** Cancels the round. Esc and Ctrl+C in the overlay abort through it. */
	signal?: AbortSignal;
	/** Streamed answer text so the overlay fills as the provider produces it. */
	onDelta?: (partialText: string) => void;
	/** The route the round was admitted on, before any answer arrives. */
	onRoute?: (route: OutOfTurnRoute) => void;
	/** Override the session's thinking level for this round only. */
	thinkingLevel?: ThinkingLevel;
}

export interface DraftOptions {
	/** Cancels every candidate round. */
	signal?: AbortSignal;
	/** One candidate's streamed text, by index in start order. */
	onCandidate?: (index: number, partialText: string) => void;
	/** The route the candidates were admitted on, before any text arrives. */
	onRoute?: (route: OutOfTurnRoute) => void;
}

/** One `/draft` candidate: its text, or why its round produced none. */
export type DraftCandidate = ({ status: "drafted"; text: string } | { status: "failed"; reason: string }) & {
	route?: OutOfTurnRoute;
};

export type DraftOutcome =
	| { status: "drafted"; candidates: DraftCandidate[]; aborted: boolean }
	| { status: "refused"; reason: string };

export interface HandoffRoundOptions extends SideQuestionOptions {
	/**
	 * Run the second and last extraction round, quoting the parser's complaint
	 * and what the first round returned. Both rounds are journaled calls under
	 * the handoff agent role (issue #223, #434).
	 */
	repair?: HandoffRepairInput;
}

/**
 * How a `/btw` round ended. `refused` is a round that never started (a turn was
 * in flight, or no orchestrator connection is configured); `failed` is a round that
 * started and the provider rejected.
 */
export type SideQuestionOutcome =
	| { status: "answered"; text: string; route?: OutOfTurnRoute }
	| { status: "aborted"; text: string }
	| { status: "refused"; reason: string }
	| { status: "failed"; reason: string };

export type { CommsRoundOutcome, CommsRoundRequest };

/**
 * `first-output` and `retry-wait` are the two waits a pick can still move: a request out with nothing back, and no
 * request out between attempts. The rest keep the pick for the next turn. `elsewhere` is everything that is not a model
 * call, such as admission or compaction.
 */
export type RouteMoveWait = "idle" | "first-output" | "retry-wait" | "output" | "tool" | "elsewhere";

export type RouteMoveFit =
	| { kind: "fits" }
	| { kind: "same" }
	| { kind: "too-large"; neededTokens: number; window: number }
	| { kind: "images" }
	| { kind: "unresolved"; reason: string };

export type RouteMoveResult =
	| { kind: "idle" }
	| { kind: "same" }
	| { kind: "moved"; wait: "first-output" | "retry-wait" }
	| { kind: "next-turn"; wait: RouteMoveWait; fit?: Exclude<RouteMoveFit, { kind: "fits" } | { kind: "same" }> };

export interface ChatLoop {
	/** Live operator adapters call this before expansion; internal submits never discover eggs. */
	discoverOperatorEgg?(text: string, ask?: AskUserHandler): Promise<boolean>;
	/** Whether these skill requests are refused in this session, with the notice shown. An install offer asks this first. */
	refuseSkillRequests?(requests: ReadonlyArray<PendingSkillRequest>, inlinedPaths: ReadonlyArray<string>): boolean;
	activeEggs?(): readonly string[];
	eggsCommand?(action: "status" | "off", id?: string): string;
	submit(text: string, options?: ChatSubmitOptions): Promise<void>;
	/** `/remember` and the capture chip's actions: change scope, undo. */
	operatorMemory?: OperatorMemoryCommands;
	submitMachineTurn?(request: MachineTurnRequest): Promise<MachineTurnResult>;
	/** Bound attended hosts project this ordinary turn through their existing lifecycle (#411). */
	bindMachineTurnProjection?(host: MachineTurnProjectionHost): () => void;
	machineTurnAvailable?(): boolean;
	currentTurnConstraints?(): TurnConstraints | undefined;
	/**
	 * Bind a session schema ceiling, or narrow admission for the current prompt
	 * without changing the standing prompt inputs and schemas (#423).
	 */
	setToolCeiling?(
		ceilings: ReadonlyArray<TurnConstraints | undefined>,
		lifetime?: "session" | "prompt",
	): TurnConstraints | undefined;
	/** The effective host limits, including a prompt ceiling, for work started outside a turn (#423). */
	toolLimits?(): TurnConstraints | undefined;
	/** Effective creating/current task and skill ceiling for session-owned jobs (#411). */
	jobConstraints?(): TurnConstraints | undefined;
	/**
	 * `display.note` names who sent a steer that is not the operator's own, painted when the engine takes it;
	 * `origin` records it on the queued entry as {@link queueFollowUp} does. `options.operatorAuthored` marks an
	 * `origin` steer whose text the operator wrote on another device (an attach pair client).
	 */
	steer(
		text: string,
		display?: { text: string; note?: string },
		origin?: string,
		options?: { operatorAuthored?: boolean },
	): boolean;
	queueFollowUp(text: string, display?: { text: string; note?: string }, origin?: string): boolean;
	/** The queued entries still in PanCode's hands, in delivery order. */
	queueEntries(): QueuedChatMessage[];
	/** Read-only snapshot of operator messages queued or in transfer to the engine, in delivery order. */
	pendingOperatorMessages?(): readonly PendingOperatorMessage[];
	/** Remove one queued entry; returns it, or null when it already left the queue. `reason` is recorded, never acted on. */
	removeQueuedEntry(id: string, reason?: QueueRemovalReason): QueuedChatMessage | null;
	/** Move one queued entry up (-1) or down (+1) in delivery order. */
	moveQueuedEntry(id: string, delta: -1 | 1): boolean;
	/** The operator's choice of slot for one entry; pins it against producers. */
	setQueuedEntryKind(id: string, kind: QueuedMessageKind): boolean;
	/**
	 * Take the leading operator run as one framed batch for a fresh prompt; null when the head is not the operator's,
	 * or, given `expectedHeadId`, when the head is no longer that entry.
	 */
	takeQueuedBatch?(expectedHeadId?: string): PromptBatch | null;
	/**
	 * Why an interrupt would be refused right now, or null when it would
	 * cancel the run. An attached dispatch is refused because the parent's abort
	 * kills the worker's run and discards its work with no receipt; a parked
	 * permission ask is refused because it is already waiting on the operator.
	 * In both cases `submit(text, { steering: "interrupt" })` says so and
	 * queues the text for the next slot instead.
	 */
	interruptRefusal(): string | null;
	/**
	 * Continue a yolo run the autonomous window paused, on the operator's
	 * keypress: a fresh window, then a continuation turn. False when nothing
	 * is paused or a run is active.
	 */
	resumeAutonomy(): boolean;
	/** The autonomous window at yolo, for the footer; null below yolo or when unwired. */
	autonomyStatus(): AutonomyStatus | null;
	/**
	 * `/skill off`: drop the tool surface an activated skill armed, so the next
	 * turn runs with the full surface again. Returns the skill names that were
	 * armed, or an empty list when nothing was.
	 */
	clearSkillSurface(): ReadonlyArray<string>;
	/** Skills whose tool surface is armed across turns right now; the footer shows them. */
	activeSkillSurface(): ReadonlyArray<string>;
	clearQueuedFollowUps(): string[];
	/** The texts {@link clearQueuedFollowUps} would return now, read without draining. */
	restorableQueuedTexts(): string[];
	queuedMessages(): QueuedMessagesSnapshot;
	cancel(options?: ChatCancelOptions): void;
	onEvent(handler: (event: ChatLoopEvent) => void): () => void;
	getSessionId(): string | null;
	captureWorkerContext?(): WorkerContextSnapshot | null;
	lastRunSnapshot?(): ChatLoopRunSnapshot | null;
	/** How the last turn ended as the host sealed it (fleet design 4.3); null before a turn ends. */
	lastTurnCompletion?(): SealedCompletion | null;
	/** How the last step pipeline ended, or null when the last prompt ran none (bt-15). */
	stepPipeline?(): StepPipelineEnd | null;
	/** What the conversation is doing. Whether PanCode is busy is `kind !== "idle"`, and nothing else. */
	turnPhase(): TurnPhase;
	/** Why a command that needs the session at rest is refused now, in words, or false when it may run. */
	turnInFlight(): string | false;
	/** Whether a run owns the stream, so text sent now steers it. Not whether PanCode is busy. */
	isStreaming(): boolean;
	/** Tool calls the run has started and not yet finished. */
	runningToolCalls(): number;
	/**
	 * How often the conversation was stopped, and how many turns a person started have ended. Two readings tell what
	 * they did in between. A guard's stop counts too, but it can only land on a run that already streams.
	 */
	personActivity(): { stops: number; turnsEnded: number };
	/** Evidence about the newest model request, for a surface that reports a silent wait. */
	modelRequest(): ModelRequestFacts | null;
	/** What the running turn is waiting on, which decides whether a route pick moves its request. */
	routeMoveWait?(): RouteMoveWait;
	/** Whether the running turn's request could go to this route. */
	routeMoveFit?(route: { connection: string; model: string }): RouteMoveFit;
	/** Whether the next request on this route would leave the route the session's cached prefix belongs to (#434). */
	routeLeavesCache?(route: { connection: string; model: string }): boolean;
	/** Send the waiting request to the route settings now name, if it still can go. Call after the pick is applied. */
	moveWaitingRequest?(): RouteMoveResult;
	/** Fires on every change of the turn phase, its counts included. */
	onTurnPhase(handler: TurnPhaseListener): () => void;
	/** Resolves once the turn read `idle`, after every submit's own promise; another turn may have started since. */
	whenIdle(): Promise<void>;
	contextUsage(): LiveContextUsage;
	/**
	 * Categorized context-window ledger for the `/context` overlay: where every
	 * occupied token lives (system prompt, tools, agents, skills, memory,
	 * messages), the autocompact reserve, and free space. Composes the live
	 * estimate with the current turn's prompt segment manifest.
	 */
	contextLedger(): ContextLedger;
	/**
	 * The live agent messages and when the operator last spoke, epoch milliseconds, for a
	 * reading of what entered the run since then. Role cannot say: reminders and continuations
	 * are user messages too. Null with no runtime.
	 */
	screenWindow(): { messages: ReadonlyArray<AgentMessage>; since: number } | null;
	/**
	 * The published live budget for the next request: one immutable view with
	 * the effective window, the structural accounting, the real output
	 * reservation, headroom, pressure, and an opaque revision every consumer
	 * quotes. A pure read of what the producer last published; it never rescans
	 * the conversation, calls a model, persists anything, or triggers reduction.
	 */
	liveBudget(): LiveBudgetView;
	inspectLiveBudget(): BudgetInspection;
	/**
	 * Republish the live budget before making a decision from it, for a consumer
	 * that may be observing results appended since the last publication. The
	 * only thing it mutates is the accounting cache.
	 */
	refreshLiveBudget(): LiveBudgetView;
	/**
	 * Force-run the compaction flow for the current session, swap the agent's
	 * in-memory `state.messages` for a single bridge message carrying the
	 * summary, and emit the standard summary notice. Used by `/context compact`
	 * slash command so the next user turn ships only the bridge plus the new
	 * text to the provider. When no session or compaction dependencies are
	 * wired, it skips compaction and emits a user-visible
	 * notice so the `/context compact` handler does not have to mirror the logic.
	 */
	compact(instructions?: string): Promise<void>;
	requestSelfCompact(note: unknown, toolCallId: string, signal?: AbortSignal): Promise<string>;
	recoverHandoff(handoffId: string, action: "reduce" | "deliver"): Promise<void>;
	/**
	 * `/btw`: answer one side question against the session's active connection,
	 * model, and compiled message history without starting a turn.
	 *
	 * Nothing this produces reaches the session ledger, the transcript, the
	 * context ledger, or the footer token counters; the message history is read,
	 * never mutated. The round's provider usage is still reported to `/usage`,
	 * labeled as a side question, because money was spent. Refused outright
	 * while a turn is in flight rather than queued.
	 */
	askSideQuestion(question: string, options?: SideQuestionOptions): Promise<SideQuestionOutcome>;
	/**
	 * The attach comms manager's round: one streamed request on the `comms` side route, thinking off unless the route
	 * names a level, carrying none of the session's history or tools. Like a side question it never becomes a turn and
	 * never waits on one; `refused` is a role that is off or unrouted.
	 */
	commsRound(request: CommsRoundRequest): Promise<CommsRoundOutcome>;
	/** The ledger id of the operator turn now running or being admitted; null between turns. */
	activeTurnId(): string | null;
	/**
	 * `/draft`: run `count` candidate rounds for one request in parallel against
	 * the session's active connection, each at its own temperature.
	 *
	 * Out of turn exactly as a side question is: the history is read and never
	 * mutated, nothing reaches the session, and each round's usage is billed to
	 * `/usage` as a side question. A round that fails reports why in its slot
	 * rather than failing the others.
	 */
	draftCandidates(request: string, count: number, options?: DraftOptions): Promise<DraftOutcome>;
	/**
	 * `/handoff`: run the extraction round for a goal against the same connection,
	 * model, and compiled message history, and return its raw JSON answer.
	 *
	 * Like a side question this is out of turn: no tools are sent, the message
	 * history is read and never mutated, and nothing the round produces reaches
	 * the ledger. Validating, bounding, and reviewing the answer belong to the
	 * caller; this method only owns the provider call. Refused outright while a
	 * turn is in flight rather than queued.
	 */
	extractHandoff(goal: string, options?: HandoffRoundOptions): Promise<SideQuestionOutcome>;
	/**
	 * Drop or replace the chat-loop's in-memory state after a session switch
	 * (/resume, /fork, /new). `leafTurnId` is the id the next user turn
	 * should parent under. `replayMessages` is the provider context rebuilt
	 * from the selected session entries; omit it for a fresh session.
	 */
	resetForSession(
		leafTurnId: string | null,
		replayMessages?: ReadonlyArray<AgentMessage>,
		options?: { preserveIdleConversations?: boolean },
	): void;
	/** Synchronous reset barrier, including an empty /new; ordinary first-turn creation does not fire it. */
	onSessionReset?(handler: () => void): () => void;
	/**
	 * Resolves once the last navigation has built the route, tools and session prompt its next request would carry
	 * and republished the context view from them, so a reopen reports what live would (SPEC §0). Makes no call.
	 */
	nextRequestReady(): Promise<void>;
	/** Shared attach host controller owned by this chat loop. */
	attach?: AttachController;
	/** Bind an attended surface's thin screen ports (notices, shown turns, cards, interviews) into `attach`. */
	bindAttachScreen?(ports: AttachScreenPorts): () => void;
	/** Abort the live agent and release pi-ai session-scoped resources before shutdown. */
	dispose(): void;
	/**
	 * Resolves once the in-flight submit (if any) has fully settled, including
	 * the aborted run's tool results and their ledger appends. Shutdown awaits
	 * this after dispose() so domains (the session writer among them) never
	 * stop while the turn is still persisting: `session.append` after session
	 * stop is impossible by ordering.
	 */
	whenSettled(): Promise<void>;
}

export interface CreateChatLoopDeps {
	eggAsk?: AskUserHandler;
	turnControl?: TurnControlRunner;
	/** Already registered by the caller; without one the loop registers its own through `middlewareRegistrar`. */
	turnOutcomeCollector?: TurnOutcomeCollector;
	/** Facts the host seals on an ended turn beside the middleware's, such as the finish contract's on a declared partly_done. */
	hostCompletionFacts?: () => ReadonlyArray<CompletionFact>;
	/** Lets the session's mail host move its live routes for the lead that started it. */
	teamRoutes?: TeamRouteSeat;
	/** The registration capability the loop's own outcome collector needs; only its constructor holds it. */
	middlewareRegistrar?: Pick<MiddlewareRegistrar, "registerHook">;
	getTaskEstablished?: () => boolean;
	outcomeDispatch?: Pick<DispatchContract, "getRun" | "warmWorkers">;
	memoryCommitBridge?: MemoryInterventionRegistration | undefined;
	interactiveGuidance?: boolean;
	/** An ACP client that advertised interviews: the prompt offers ask_user without the TUI-only guidance. */
	operatorInterviews?: boolean;
	/**
	 * The session's standing tool limits (`pancode --allow-tools`, `pancode acp
	 * --allow-tools`). Every turn's constraints are narrowed by them, and the
	 * tool surface holds them between turns, so a prewarmed runtime and a
	 * continuation see the same limit.
	 */
	sessionToolLimits?: TurnConstraints;
	/**
	 * True for a headless `pancode run`. Its permission listener denies every
	 * approval ask, so the session prompt says so instead of promising a pause.
	 */
	headless?: boolean;
	attachSurface?: "acp" | "tui";
	/** False when no operator message can arrive mid-run (a headless run without a steer channel). */
	liveSteering?: boolean;
	/** The limits a headless run stops at on this route and turn, as one constant line; empty when it has none. */
	runLimits?: (route: ResolvedRuntimeConnection, turn: TurnConstraints | undefined) => string;
	/** This host's sandbox backend; absent, the session prompt claims no sandbox. */
	sandboxAvailability?: () => SandboxAvailability;
	scheduling?: SchedulingContract;
	getSettings: () => Readonly<PancodeSettings>;
	/**
	 * The same effective autonomy level registry admission resolves, so the
	 * skill-activation gate and the tool gate can never disagree. Absent falls
	 * back to the settings value.
	 */
	getAutonomy?: () => AutonomyLevel;
	/**
	 * The autonomous window (ob-yolo D6). While it holds a halt every turn PanCode
	 * would send itself is refused; an operator prompt reopens it.
	 */
	autonomy?: ChatAutonomyWindow;
	providers: ProvidersContract;
	/** Optional independent image model, the `vision` route. */
	visionSidecar?: VisionSidecar;
	/**
	 * Whitelist of connection ids that the chat-loop is allowed to drive. The
	 * orchestrator composes this from `providers.list()` so an unknown
	 * `settings.chat.connection` surfaces a configuration error before
	 * the agent is constructed.
	 */
	knownConnections: () => ReadonlySet<string>;
	session?: SessionContract;
	/**
	 * Prompt compiler. When wired, the session system prompt is compiled once
	 * per session and applied to Pi’s system transcript baseline; recompiles happen
	 * only on explicit events (model/connection change, safety-level change,
	 * config hot-reload, session switch).
	 *
	 * Optional so unit tests can inject stubs and a degraded boot (prompts
	 * failed to load) still runs with the built-in identity fallback below.
	 * In production this is always wired by `entry/orchestrator.ts`.
	 */
	prompts?: PromptsContract;
	createAgent?: typeof createEngineAgent;
	/**
	 * The `/btw` round. Defaults to the real provider call; contracts inject a
	 * stub so they can assert what a side question does to the session without
	 * standing up a provider, exactly as `createAgent` does for a turn.
	 */
	runSideQuestion?: typeof runSideQuestion;
	/**
	 * Return the current session's entries for token estimation. The chat-loop
	 * calls this on every submit so the auto-compaction threshold sees the
	 * latest transcript. Returns an empty array when there is no current
	 * session or when the session contract is absent.
	 */
	readSessionEntries?: () => ReadonlyArray<SessionEntry>;
	/**
	 * Information-flow admission of each model request; see TurnRuntimeDeps.admitFlow. It also admits
	 * /btw, /draft, /handoff and the pre-warm, which send the live runtime's history.
	 */
	admitFlow?: (destination: { connectionId: string; runtimeId: string; wireModelId: string }) => string | null;
	/** Labels the information-flow sources that `@file` references inlined into a submitted prompt. */
	labelReferencedPaths?: (paths: ReadonlyArray<string>) => void;
	/** Why an operator's context-handoff request, with the `@file` paths it inlines, may not run in this session, or null. */
	refuseHandoffSkill?: (inlinedPaths: ReadonlyArray<string>) => string | null;
	/**
	 * Run the compaction flow end-to-end (read entries, resolve model,
	 * summarize, persist a compactionSummary entry) and return the result,
	 * or null when the flow is a legitimate no-op (no entries or no cut
	 * crossed). Configuration, provider, read, and persistence failures reject
	 * so the activity path can report them as failures. Chat-loop invokes this from two sites:
	 *   1. Before every agent.prompt when the threshold is crossed or
	 *      PANCODE_FORCE_COMPACT=1 is set.
	 *   2. After catching a ContextOverflowError, as the first half of the
	 *      one-shot compact-and-retry recovery path.
	 * Both sites share an AutoCompactionTrigger so two fires in the same tick
	 * coalesce onto one summarization call.
	 */
	autoCompact?: (
		instructions?: string,
		trigger?: CompactionTrigger,
		budget?: Pick<
			CompactInput,
			| "providerCompaction"
			| "livePrefix"
			| "providerFallbackReason"
			| "providerReplayFallback"
			| "keepRecentTokens"
			| "preserveUserTurnId"
			| "skillContextState"
			| "signal"
			| "beforeSummaryCall"
			| "onSummaryOutput"
			| "checkpointForSummary"
			| "checkpointTokenFigures"
		> & {
			background?: BackgroundCompactionBudget;
		},
	) => Promise<CompactResult | null>;
	/** Optional telemetry sink for orchestrator chat token usage. */
	telemetry?: TelemetryContract;
	/**
	 * Production tool admission path. When wired, every agent-facing tool runs
	 * through `ToolRegistry.invoke(...)` so safety classification and
	 * confirmation admission happen on the actual execution path.
	 */
	toolRegistry?: ToolRegistry;
	/**
	 * Middleware hook surface. When wired, the chat-loop fires `turn_start`
	 * when a prompt is accepted (flushing accumulated `inject_reminder`
	 * effects into the request as a system-reminder block) and `turn_end`
	 * when the final assistant message of a run lands (finish contract,
	 * tool-prose loop). Optional so unit tests that exercise neither stay
	 * minimal.
	 */
	middleware?: MiddlewareContract;
	/**
	 * The awaited prompt_submit gate of extension runtime hooks, present only
	 * where a surface hosts their runtimes. It runs once per submission that
	 * starts a fresh turn, sees the line the operator typed rather than an
	 * expanded template body, and may refuse the turn or, when nothing
	 * expanded the line, rewrite it.
	 */
	promptSubmit?: (input: PromptSubmitInput) => Promise<PromptSubmitVerdict>;
	/**
	 * Shared next-round provider routing. The registry applies effects emitted
	 * by before_tool/after_tool; the chat loop applies turn hooks and consumes
	 * the resulting choice when it builds each request.
	 */
	middlewareToolChoice?: MiddlewareToolChoiceControl;
	/**
	 * Protected-artifact state handle, backed by the protected-artifacts hook
	 * registration at the composition root. The chat-loop replaces the state
	 * wholesale on session switch so protections follow the active session.
	 */
	protectedArtifacts?: {
		replace(state: ProtectedArtifactState): void;
		markDegraded(reason: string): void;
	};
	/** Live-turn operator repeat allowance on the orchestrator's loop guard; workers never wire this. */
	loopGuard?: {
		setOperatorRepeatTurn(turnId: string | null): void;
	};
	/**
	 * Shared event bus. When wired, `cancel()` emits `turn.aborted` with
	 * `source: "stream_cancel"`, journaled in the session for every
	 * Esc-on-stream / Ctrl+C cancel.
	 * Optional so unit tests that drive chat-loop in isolation do not need
	 * to construct a bus.
	 */
	bus?: TelemetryHub;
	/**
	 * Build the approved-memory prompt section for the current turn. Returns
	 * the empty string when no approved, evidence-linked, in-scope memory
	 * applies; otherwise returns a compact markdown section that the prompt
	 * compiler injects via the memory dynamic fragment. Optional so unit
	 * tests omit it when memory is irrelevant.
	 */
	getMemorySection?: (request: MemoryPromptRequest) => string;
	memoryEnabled?: () => boolean;
	/** Runs before any turn is written, so a ledger fact can precede the text it describes. */
	beforeTurnRecorded?: (session: SessionContract) => void;
	getMemoryRecordStatuses?: TurnContextDeps["getMemoryRecordStatuses"];
	/**
	 * The memory store an operator's "remember that ..." writes, lent by the
	 * memory runtime. Absent, typed memory keywords reach the model unchanged.
	 */
	operatorMemory?: OperatorMemoryStorePort;
	/** Told when an operator submits a task, before anything else about the turn runs. Never told about a continuation. */
	onOperatorTurn?: (input: { task: string }) => void;
	/** The operator request the run is working on, for the steering triage round. Absent, triage sends no task. */
	currentOperatorTask?: () => string;
	/** Typed steering triage when a route is bound. Absent or unbound, triage is the side-model round. */
	systemOne?: TriageSystemOne;
	getReadySkillCount?: () => number;
	/** True while an armed skill is still installed, enabled, and trusted; returns false to disarm it. */
	isSkillStillAvailable?: (name: string) => boolean;
	/** The api 2 extensions' pinned context blocks; only a main session supplies them, so workers never see one. */
	pinnedContext?: () => ReadonlyArray<PinnedContextBlock>;
	/** Live source of each active route for the attended prompt (DF-7). */
	getRouteSources?: () => Readonly<Record<string, string>>;
	/** Structured, redacted task-bank export supplied only to an explicit context-handoff skill request. */
	getTaskMemoryHandoffSource?: () => string;
	/**
	 * Hand the composition root a delivery path for reminders that background
	 * observers produce after their turn boundary closed. Called once during
	 * composition; the loop owns the buffer the reminder lands in.
	 */
	registerDeferredReminderSink?: (sink: (message: string, isCurrent?: () => boolean) => void) => void;
	onMemoryRequestSubmitted?: ((messages: readonly AgentMessage[], systemPrompt?: string) => void) | undefined;
	/**
	 * The same seam for what is for the operator rather than the model: the
	 * watchdog's blockers, whose run settles after the turn it reviewed, and the
	 * host's own notices. Each becomes one transcript notice that never enters
	 * model context.
	 */
	registerDeferredNoticeSink?: (sink: HostNoticeSink) => void;
	/**
	 * Host-finalizer seam for branch-anchored interview snapshots. Called once,
	 * after the ask-user host finalizer has settled the policy and its transcript.
	 */
	onAskUserFinalized?: (policy: AskUserToolPolicy) => void;
	/**
	 * True while an attached `dispatch` call is running. An interrupt is refused
	 * in that state; the composition root wires this from the dispatch
	 * background registry, which holds exactly the attached calls.
	 */
	hasAttachedDispatch?: () => boolean;
	/** The main session's background registry, passed into tool invocations and read by cancel notices (#58). */
	backgroundWork?: BackgroundWork;
	/**
	 * True on a surface where a person is about to type the next turn. The
	 * orchestrator wires this false for headless `run`: the pre-warm buys latency
	 * that an unattended run never spends. Defaults to true.
	 */
	isLatencySurface?: () => boolean;
	/** An editor draft already owns the next foreground request. */
	isPrewarmBusy?: () => boolean;
	/**
	 * Claim one in-flight request on the pre-warm's endpoint for the duration of
	 * the round. Wired from the endpoint-capacity registry once #250 lands, so a
	 * pre-warm counts against the same per-endpoint bound the orchestrator's
	 * streaming turn does; see `registerEndpointSlot` in `turn-prewarm.ts`.
	 */
	registerPrewarmEndpointSlot?: (runtime: AgentRuntime) => (() => void) | null;
}

/**
 * How the last step pipeline ended, for a headless caller: `done` when its step
 * tool said `pipelineDone`; otherwise `stoppedBy` says whether the yolo
 * continuation cap (`cap`), a cancel (`cancel`), a terminal failure
 * (`failure`) or the end of a turn nothing continued (`turn`, such as
 * autonomy below yolo) stopped it (bt-15, SC-3). `unreported`
 * is a pipeline whose last turn, at the cap, made no step call and ended on
 * its own summary: no step was cut off, but the step tool never said
 * `pipelineDone`, so whether every step ran is unknown (N1).
 */
export interface StepPipelineEnd {
	stepTool: string;
	template?: string;
	done: boolean;
	stoppedBy?: "cap" | "turn" | "cancel" | "failure" | "unreported";
}

export function createChatLoop(deps: CreateChatLoopDeps): ChatLoop {
	const listeners = new Set<(event: ChatLoopEvent) => void>();
	const sessionResetListeners = new Set<() => void>();
	const middlewareToolChoice = deps.middlewareToolChoice ?? createMiddlewareToolChoiceControl();
	const state = createTurnState();
	const noteTurnControlCollection = ({ block, runIds }: Awaited<ReturnType<TurnControlRunner["run"]>>): void => {
		if (block !== null && runIds.length > 0) state.turnCollectedDetachedBatch = true;
	};
	const operatorToolLimits = snapshotTurnConstraints(deps.sessionToolLimits);
	state.currentTurnConstraints = operatorToolLimits;
	state.sessionToolLimits = operatorToolLimits;
	state.promptToolLimits = operatorToolLimits;
	const eggs = createConversationEggs({
		identity: () => deps.session?.current()?.id ?? null,
		ensureConversation: () => {
			if (!deps.session || deps.session.current()) return;
			const main = mainRoute(deps.getSettings());
			deps.session.create({
				cwd: process.cwd(),
				...(main?.connection ? { connection: main.connection } : {}),
				...(main?.model ? { model: main.model } : {}),
			});
		},
		notice: (text) => loop.emitNotice(text),
		changed: (active) =>
			deps.bus?.emit("session.eggs_changed", { sessionId: deps.session?.current()?.id ?? null, active }),
	});
	const toolStartTimes = new Map<string, number>();

	const unsubscribeEggSession = deps.bus?.subscribe("session.parked", () => eggs.reset());
	const { phaseListeners, ...turnPhase } = createTurnPhase(state);

	// Filled once just before createChatLoop returns; only closures that run after that read it.
	const late = {} as ChatLoopLate;
	const base: ChatLoopBase = {
		deps,
		createAgent: deps.createAgent ?? createEngineAgent,
		middlewareToolChoice,
		noteTurnControlCollection,
		toolStartTimes,
		...turnPhase,
		...createChatLoopNotices(deps, state, listeners),
		...createChatLoopToolOptions(deps, state),
		sideQuestionRound: deps.runSideQuestion ?? runSideQuestion,
		eggs,
		sessionResetListeners,
		operatorToolLimits,
		currentToolInvokeOptions: (toolCallId) => toolInvokeOptions(loop, state, toolCallId),
		late,
	};

	const composition = createChatLoopComposition(base, state);
	const afterComposition = Object.assign(base, composition);
	const {
		context,
		continuity,
		detachBoundaryReminders,
		detachOutcomeLedger,
		detachPeerData,
		operatorMemory,
		queues,
		recovery,
		routeMoveWait,
		semanticTitle,
		turnRuntime,
	} = composition;

	const bus = createChatLoopBus(afterComposition, state);
	const afterBus = Object.assign(afterComposition, bus);
	const {
		unsubscribeConfigNextTurn,
		unsubscribeConfigReload,
		unsubscribePluginsReload,
		unsubscribeCompactionPhase,
		unsubscribeSynthesisLock,
		unsubscribeToolBudgetLock,
	} = bus;

	// --- the state machine --------------------------------------------------

	const machine = createChatLoopStateMachine(afterBus, state);
	const afterMachine = Object.assign(afterBus, machine);
	const {
		interruptRefusalReason,
		keepalive,
		prewarm,
		restorableQueuedText,
		stepTurnEnd,
		unsubscribePrewarmCompaction,
		workerReceipts,
	} = machine;

	// Once a run leaves the stream, however it ended, its last request is no prefix anything will extend.
	phaseListeners.add((next, prev) => {
		if (prev.kind === "streaming" && next.kind !== "streaming") keepalive.cancel();
	});

	const steering = createChatLoopSteering(afterMachine, state);
	const loop: ChatLoopScope = Object.assign(afterMachine, steering);
	const { cancelTriage, queuedForTriage } = steering;

	const api: ChatLoop = {
		operatorMemory,
		steer: (text, display, origin, options) =>
			queuedForTriage(
				queues.steer(
					text,
					display,
					origin === undefined
						? undefined
						: { origin, ...(options?.operatorAuthored === true ? { operatorAuthored: true } : {}) },
				),
			),
		queueFollowUp: (text, display, origin) =>
			queuedForTriage(queues.queueFollowUp(text, display, origin === undefined ? undefined : { origin })),
		queueEntries: () => queues.entries(),
		pendingOperatorMessages: () => queues.pendingOperatorMessages(),
		removeQueuedEntry: (id, reason) => queues.removeEntry(id, reason),
		takeQueuedBatch: (expectedHeadId) => queues.takeLeadingBatch(expectedHeadId),
		moveQueuedEntry: (id, delta) => queues.moveEntry(id, delta),
		setQueuedEntryKind: (id, kind) => queues.setEntryKind(id, kind),
		interruptRefusal: () => (state.phase.kind === "streaming" ? interruptRefusalReason() : null),
		...createChatLoopSessionCommands(loop, state),
		autonomyStatus: () => deps.autonomy?.status?.() ?? null,
		activeSkillSurface: () => skillSurfaceNames(state.activeSkillSurface),
		activeEggs: eggs.active,
		activeTurnId: () => state.activeUserTurnId,
		eggsCommand: eggs.command,
		discoverOperatorEgg: (text, ask) =>
			deps.headless ? Promise.resolve(false) : eggs.discover(text, ask ?? deps.eggAsk),
		refuseSkillRequests: loop.refuseSkillRequests,
		// A queued template turn returns as the line the operator typed; its text is the expanded body.
		clearQueuedFollowUps: () => queues.clearQueuedMirror().map(restorableQueuedText),
		restorableQueuedTexts: () => queues.restorableQueued().map(restorableQueuedText),
		queuedMessages: () => queues.queuedMessages(),

		submit: createChatLoopSubmit(loop, state),

		...createChatLoopCancel(loop, state),

		onEvent(handler: (event: ChatLoopEvent) => void): () => void {
			listeners.add(handler);
			return () => {
				listeners.delete(handler);
			};
		},

		getSessionId: () => deps.session?.current()?.id ?? null,
		lastRunSnapshot: () => (state.lastRunSnapshot ? structuredClone(state.lastRunSnapshot) : null),
		lastTurnCompletion: () => (state.turnSealedCompletion ? structuredClone(state.turnSealedCompletion) : null),
		stepPipeline: () => (state.lastStepPipeline === null ? null : { ...state.lastStepPipeline }),
		turnPhase: () => state.phase,
		whenIdle: turnPhase.whenIdle,
		turnInFlight: () => turnInFlight(state.phase),
		isStreaming: () => state.phase.kind === "streaming",
		runningToolCalls: () => toolStartTimes.size,

		modelRequest() {
			state.refreshModelRequest?.();
			return state.modelRequest;
		},

		routeMoveWait,

		...createChatLoopRouteMove(loop, state),

		personActivity: () => ({ stops: state.operatorStopSerial, turnsEnded: state.personTurnsEnded }),

		onTurnPhase(handler) {
			phaseListeners.add(handler);
			return () => {
				phaseListeners.delete(handler);
			};
		},

		contextUsage: () => context.contextUsage(),
		currentTurnConstraints: () => state.currentTurnConstraints,
		contextLedger: () => context.contextLedger(),
		screenWindow: () =>
			state.runtime ? { messages: state.runtime.agent.state.messages, since: state.operatorSpokeAt } : null,
		liveBudget: () => context.liveBudget(),
		inspectLiveBudget: () => context.inspectLiveBudget(),
		refreshLiveBudget: () => context.refreshLiveBudget(),
		whenSettled: () => state.activeSubmit,
		nextRequestReady: () => state.nextRequestPrepared,
		...createChatLoopSessionReset(loop, state),

		dispose(): void {
			state.disposed = true;
			api.attach?.dispose();
			state.submitOwner?.abort();
			deps.loopGuard?.setOperatorRepeatTurn(null);
			state.pendingPreTurnRead?.abort();
			state.machineHostDisposed = true;
			sessionResetListeners.clear();
			unsubscribeEggSession?.();
			eggs.reset();
			state.pendingVisionSidecar?.abort();
			state.pendingCompactionPaint?.abort();
			turnRuntime.dispose();
			workerReceipts.dispose();
			unsubscribeConfigReload?.();
			unsubscribeConfigNextTurn?.();
			unsubscribePluginsReload?.();
			for (const unsubscribe of unsubscribeCompactionPhase) unsubscribe?.();
			unsubscribeSynthesisLock?.();
			unsubscribeToolBudgetLock?.();
			detachOutcomeLedger?.();
			detachBoundaryReminders?.();
			detachPeerData();
			semanticTitle.dispose();
			unsubscribePrewarmCompaction();
			prewarm.dispose();
			keepalive.dispose();
			context.dispose();
			if (state.runtime) {
				state.runtime.agent.abort();
				(state.runtime.agent as { clearAllQueues?: () => void } | undefined)?.clearAllQueues?.();
				turnRuntime.cleanupSessionResources(state.runtime.agent.sessionId);
			}
			recovery.cancelRetryCountdown();
			cancelTriage();
			queues.reset();
			middlewareToolChoice.reset();
		},

		...createChatLoopSideRounds(loop),

		requestSelfCompact: (note, toolCallId, signal) => continuity.request(note, toolCallId, signal),
		...createChatLoopContextCommands(loop, state),
	};

	const { submitTracked, submit } = createChatLoopAdmission(loop, state, api.submit.bind(api));
	api.submit = submit;
	late.api = api;
	late.submitTracked = submitTracked;
	late.stepTurnEnd = stepTurnEnd;
	late.keepalive = keepalive;
	Object.assign(api, createChatLoopMachineTurn(loop, state));
	if (deps.bus !== undefined) {
		const attach = createAttachController({
			surface: deps.headless ? "headless" : (deps.attachSurface ?? "tui"),
			bus: deps.bus,
			chat: api,
			...(deps.session ? { session: deps.session } : {}),
		});
		api.attach = attach;
		api.bindAttachScreen = (ports) => attach.bindScreen(ports);
	}
	return api;
}
