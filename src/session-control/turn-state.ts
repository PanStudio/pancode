// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared state for one chat loop, and which turn module may write which part.
 * The modules `createChatLoop` composes coordinate through this one object, so
 * the loop keeps exactly one copy of every turn fact.
 *
 * - Only `chat-loop.ts` holds the whole `ChatTurnState`; it opens and settles
 *   turns and resets per-turn fields.
 * - Every other module gets a view below (`TurnRuntimeState`, ...) naming only
 *   the fields it touches, with read-only ones `readonly`, so a new write is a
 *   type error until the view grants it.
 * - Continuation state (middleware continuation request and its in-run carry,
 *   per-prompt nudge caps, yolo continuation count, recorded turn stop) lives
 *   in `ContinuationState`, changed only through its methods; `continuation`
 *   itself is readonly, so the owner is never replaced.
 * - `rule16` in `tests/boundaries/check-boundaries.ts` enforces both: no module
 *   but these two names `ChatTurnState`, and nothing outside this file assigns
 *   a continuation field.
 */

import type { CompletionDeclaration } from "../core/completion.js";
import type { PancodeSettings } from "../core/config.js";
import type { PendingSkillToolPolicy } from "../core/skill-activation.js";
import type { TurnAbortSource } from "../core/telemetry/live-events.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { TurnOrigin } from "../core/turn-origin.js";
import type {
	AuthResolution,
	ConnectionDescriptor,
	ResolvedRuntimeConnection,
	RuntimeConnectionSnapshot,
	RuntimeDescriptor,
	ThinkingLevel,
} from "../domains/providers/index.js";
import type { AutonomyBoundaryAbortReason } from "../domains/safety/index.js";
import type { createEngineAgent } from "../engine/agent.js";
import type { MainRequestRecord } from "../engine/in-prefix-summary.js";
import type { AgentMessage } from "../engine/types.js";
import type { TurnFailureRecord } from "../lib/turn-control/outcome.js";
import type { SealedCompletion } from "../tools/finish.js";
import type { AskUserToolPolicy } from "../tools/registry/contract.js";
import { rebaseToolMarkupReprompt, type ToolMarkupRepromptBudget } from "./chat-loop/messages.js";
import type { ChatCancelOptions, StepPipelineEnd } from "./chat-loop.js";
import type { SubmitEvidence } from "./run-evidence.js";
import { RunEvidenceLog } from "./run-evidence.js";
import type { ModelRequestFacts } from "./status-types.js";

export interface ChatLoopConnection {
	connection: ConnectionDescriptor;
	runtime: RuntimeDescriptor;
	wireModelId: string;
	runtimeResolution: ResolvedRuntimeConnection;
}

export interface AgentRuntime {
	lastAuthResolution?: AuthResolution;
	lastProviderStatus?: number;
	agent: ReturnType<typeof createEngineAgent>["agent"];
	connectionId: string;
	runtimeId: string;
	wireModelId: string;
	runtimeResolution: ResolvedRuntimeConnection;
}

export interface ChatLoopRunSnapshot {
	/** Deterministic request refusal, retained for the main-agent receipt. */
	outcomeCode?: "information_flow_blocked";
	connectionId: string;
	connectionUrl: string | null;
	runtimeId: string;
	runtimeKind: RuntimeDescriptor["kind"];
	wireModelId: string;
	autonomy: PancodeSettings["safety"]["autonomy"];
	pricedBy?: ResolvedRuntimeConnection["pricedBy"];
	compiledPromptHash: string | null;
	staticCompositionHash: string | null;
	promptSignature: string | null;
	toolSignature: string | null;
	runtimeResolution?: RuntimeConnectionSnapshot;
	sessionId: string | null;
	cwd: string;
}

/** What is out, carried by every phase so a count can never disagree with it. */
interface TurnInFlight {
	/** Submits between their start and their settle: a run, a steer returning at once, an internal resubmit. */
	readonly submits: number;
	/** Consumed prompts, and an operator `/context compact`, that have not reached the stream or ended. */
	readonly held: number;
}

/**
 * What the main conversation is doing: the one answer to "is PanCode busy". It must never read `idle` while a
 * consumed prompt, a run or a continuation countdown is out, nor busy when none is.
 *
 * Outside `idle`, `/new` and a session switch cancel and wait, `!` keeps its draft and says why, and an exit, a
 * restart and an extension reload wait or name what is running. Esc and Ctrl+C stop every phase but `settling`, which
 * has nothing left to stop. A reader asks for the kind; no module keeps a flag of its own.
 */
export type TurnPhase =
	| { readonly kind: "idle"; readonly submits: 0; readonly held: 0 }
	/** A prompt has left the editor and is not on the stream yet (#251). A prompt typed now waits behind it. */
	| (TurnInFlight & { readonly kind: "preparing"; readonly compacting: boolean })
	/** A run owns the stream. A prompt typed now steers it or queues. `continues`: it carries on the turn before it. */
	| (TurnInFlight & { readonly kind: "streaming"; readonly continues: boolean })
	/** A stopped turn counts down to its own continuation (#445). A prompt typed now replaces that continuation. */
	| (TurnInFlight & { readonly kind: "waiting" })
	/** The run is over and its submit still records the outcome or starts what follows. */
	| (TurnInFlight & { readonly kind: "settling" });

export type TurnPhaseEvent =
	| "prompt_held"
	| "prompt_released"
	| "submit_opened"
	| "submit_closed"
	| "compaction_started"
	| "compaction_ended"
	| "run_started"
	| "run_continued"
	| "run_ended"
	| "countdown_started"
	| "countdown_ended";

const IDLE_TURN: TurnPhase = { kind: "idle", submits: 0, held: 0 };

/** Where the turn rests once no run and no countdown owns it. */
function restingPhase(submits: number, held: number): TurnPhase {
	if (held > 0) return { kind: "preparing", submits, held, compacting: false };
	return submits > 0 ? { kind: "settling", submits, held } : IDLE_TURN;
}

/** A run and a countdown outrank a prompt waiting behind them, and neither outlives the last open submit. */
function recountTurn(prev: TurnPhase, submits: number, held: number): TurnPhase {
	const owned =
		prev.kind === "streaming" || prev.kind === "waiting" ? submits > 0 : prev.kind === "preparing" && held > 0;
	return owned ? ({ ...prev, submits, held } as TurnPhase) : restingPhase(submits, held);
}

/**
 * The turn's only transition. An event its phase does not admit is a late or superseded one, such as the end of a run
 * a session reset already ended: it is ignored, `prev` itself comes back, and nobody is told because nothing changed.
 *
 * "Rests" is `preparing` with a prompt held, else `settling` with a submit open, else `idle`.
 *
 * | event                          | idle     | preparing          | streaming | waiting   | settling  |
 * | ------------------------------ | -------- | ------------------ | --------- | --------- | --------- |
 * | `run_started`, `run_continued` | refused  | streaming, or refused with no submit open | refused | streaming | streaming |
 * | `run_ended`                    | refused  | refused            | rests     | refused   | refused   |
 * | `countdown_started`            | refused  | waiting, or refused with no submit open   | refused | refused | waiting |
 * | `countdown_ended`              | refused  | refused            | refused   | rests     | refused   |
 * | `compaction_started`, `_ended` | refused  | marks it           | refused   | refused   | refused   |
 * | `prompt_held`, `submit_opened` | rests    | counts, stays      | counts    | counts    | counts, rests |
 * | `prompt_released`              | refused  | counts, rests at 0 | counts, or refused at 0 | same | same |
 * | `submit_closed`                | refused  | counts, or refused at 0 | counts, rests at 0 | counts, rests at 0 | counts, rests at 0 |
 */
export function nextTurnPhase(prev: TurnPhase, event: TurnPhaseEvent): TurnPhase {
	const { submits, held } = prev;
	switch (event) {
		case "prompt_held":
			return recountTurn(prev, submits, held + 1);
		case "prompt_released":
			return held === 0 ? prev : recountTurn(prev, submits, held - 1);
		case "submit_opened":
			return recountTurn(prev, submits + 1, held);
		case "submit_closed":
			return submits === 0 ? prev : recountTurn(prev, submits - 1, held);
		// The context operation reports its own card, so a compaction outside the preparation window changes nothing here.
		case "compaction_started":
		case "compaction_ended": {
			const compacting = event === "compaction_started";
			return prev.kind === "preparing" && prev.compacting !== compacting ? { ...prev, compacting } : prev;
		}
		// Only an open submit can own the stream, and only one can own it at a time.
		case "run_started":
		case "run_continued":
			return submits === 0 || prev.kind === "streaming"
				? prev
				: { kind: "streaming", submits, held, continues: event === "run_continued" };
		case "run_ended":
			return prev.kind === "streaming" ? restingPhase(submits, held) : prev;
		case "countdown_started":
			return submits === 0 || prev.kind === "streaming" || prev.kind === "waiting"
				? prev
				: { kind: "waiting", submits, held };
		case "countdown_ended":
			return prev.kind === "waiting" ? restingPhase(submits, held) : prev;
	}
}

/**
 * Whether this change ends the turn that last ran. The end of an attempt or of a run does not: a retry, a compaction
 * or a continuation may still carry the turn on. It is over once nothing is out, or once another prompt's run starts.
 */
export function turnIsOver(next: TurnPhase, prev: TurnPhase): boolean {
	return next.kind === "idle" || (next.kind === "streaming" && prev.kind !== "streaming" && !next.continues);
}

/** A local request stage must stay distinct from an invoked stream stall (#424). */
export type PreInvocationStage = "transform" | "auth" | "budget admission" | "admission";

export type TurnStop =
	| {
			cause: "retries_exhausted" | "compaction";
			reason: string;
			retryAfterMs?: number;
	  }
	| {
			/** The provider asked for longer than PanCode waits on one request, so nothing may go back to it before then. */
			cause: "wait_past_budget";
			reason: string;
			retryAfterMs: number;
	  }
	| {
			/** Consecutive stream-stall timeouts hit the identical-retry cap; stop and let the operator steer. */
			cause: "stream_stall";
			reason: string;
	  };

/**
 * The single owner of whether, and how, a turn goes on past its own end.
 *
 * Two producers feed it: a middleware `request_continuation` (the stalled-turn
 * nudge, one per operator prompt) and a stop recorded by recovery that a yolo
 * continuation may get past (#445). Middleware, runtime, recovery, queues and
 * the loop each call the one method for their step; every field is private,
 * so no module can set a flag another module consumes behind the owner's back.
 */
export class ContinuationState {
	/** A middleware request_continuation is waiting to resubmit after settle. */
	#requested = false;
	/** The running prompt is a synthetic `requestContinuation` resubmit (`payload.synthetic = true`). */
	#activeRequestContinuation = false;
	/** That request moved into the run still out, delivered by the runtime's prepareNextTurn. */
	#inRun = false;
	/** One stalled-turn nudge per user prompt; reset when a real prompt arrives. */
	#nudgeSpent = false;
	/** The finish gate's reserved verification nudge, one per user prompt like the shared one. */
	#verificationNudgeSpent = false;
	/** Continuations spent since the operator's last prompt (#445). */
	#yoloContinuations = 0;
	/** A way this turn ended that nobody asked for and another turn could get past (#445). */
	#stop: TurnStop | null = null;

	get requested(): boolean {
		return this.#requested;
	}

	get activeRequestContinuation(): boolean {
		return this.#activeRequestContinuation;
	}

	get nudgeSpent(): boolean {
		return this.#nudgeSpent;
	}

	get verificationNudgeSpent(): boolean {
		return this.#verificationNudgeSpent;
	}

	get yoloContinuations(): number {
		return this.#yoloContinuations;
	}

	get stop(): TurnStop | null {
		return this.#stop;
	}

	/** Prompt acceptance: a fresh operator prompt resets the caps its own continuations, middleware or yolo, do not (FX-41). */
	beginPrompt(kind: { requestContinuation: boolean; yoloContinuation: boolean }): void {
		this.#activeRequestContinuation = kind.requestContinuation;
		this.#inRun = false;
		this.#stop = null;
		if (kind.yoloContinuation) return;
		this.#yoloContinuations = 0;
		if (!kind.requestContinuation) {
			this.#nudgeSpent = false;
			this.#verificationNudgeSpent = false;
		}
	}

	/** Prompt settlement: clears the active synthetic-continuation marker for the finished turn. */
	clearActiveRequestContinuation(): void {
		this.#activeRequestContinuation = false;
	}

	/**
	 * Middleware asks for one more request. False when the nudge it draws on is
	 * already spent this prompt: the finish gate's reserved verification nudge,
	 * or else the shared one.
	 */
	request(reserved?: "verification"): boolean {
		if (reserved === "verification") {
			if (this.#verificationNudgeSpent) return false;
			this.#verificationNudgeSpent = true;
		} else if (this.#nudgeSpent) return false;
		else this.#nudgeSpent = true;
		this.#requested = true;
		return true;
	}

	/** The run is still out, so it carries the waiting request itself instead of a post-settle resubmit. */
	carryIntoRun(): void {
		if (!this.#requested) return;
		this.#requested = false;
		this.#inRun = true;
	}

	/** The runtime delivers the carried request; true exactly once per carry. */
	takeInRun(): boolean {
		if (!this.#inRun) return false;
		this.#inRun = false;
		return true;
	}

	/** A new run starts; nothing carried from an earlier one survives into it. */
	clearInRun(): void {
		this.#inRun = false;
	}

	/** The post-settle resubmit takes the waiting request; true exactly once per request. */
	takeRequest(): boolean {
		if (!this.#requested) return false;
		this.#requested = false;
		return true;
	}

	/** A stranded operator message goes out as the next prompt and supersedes the waiting request. */
	dropRequest(): void {
		this.#requested = false;
	}

	/** Recovery records why the turn stopped; the settle reads it to decide a yolo continuation. */
	recordStop(stop: TurnStop): void {
		this.#stop = stop;
	}

	/** Count one capped yolo continuation and return its attempt number. */
	countYoloContinuation(): number {
		this.#yoloContinuations += 1;
		return this.#yoloContinuations;
	}
}

export interface ChatTurnState {
	/** Live agent runtime; built or hot-swapped by turn-runtime. */
	runtime: AgentRuntime | null;
	/** The newest main-turn request and the runtime that sent it; compaction summarizes inside its cached prefix (T4). */
	lastMainRequest?: { runtime: AgentRuntime; record: MainRequestRecord };
	/** Ledger cursor: the id the next appended turn parents under. */
	lastTurnId: string | null;
	/** What the conversation is doing; only `chat-loop/turn-phase.ts` moves it, through `nextTurnPhase`. */
	phase: TurnPhase;
	/** Provider context rebuilt on session switch, consumed by the next runtime build. */
	replayedContextMessages: AgentMessage[];
	/** The clock the installed history's continuity was rendered at, when a ledger render installed it (F14). */
	continuityAtMs: number | null;
	/** The user turn id of the in-flight submit; null between turns. */
	activeUserTurnId: string | null;
	/**
	 * Set by an operator or explained interrupt. A nonempty aborted assistant
	 * carries this reason; hollow abort messages are suppressed and replaced
	 * by one durable closing turn after in-flight tool results have landed.
	 * Cleared at settlement and defensively at the start of each submit.
	 */
	activeInterruptReason: string | null;
	/**
	 * Who stopped the turn (`TurnAbortSource`), read only while `activeInterruptReason` is set; cancel writes both and
	 * `clearActiveInterrupt` clears both.
	 */
	activeInterruptSource: TurnAbortSource | null;
	/** Typed abort reason carried by a tool-boundary autonomy halt (items 238, 247). Written with the reason. */
	activeInterruptAbortReason: AutonomyBoundaryAbortReason | null;
	/** The provider's nonempty aborted message closes this interrupt without a synthetic second assistant. */
	interruptedAssistantMessage: AgentMessage | null;
	/** Accounting for the hollow call carried by the interrupt's closing turn (#430). */
	interruptedCall: { message: AgentMessage; timing: { ttftMs: number | null; apiMs: number } | null } | null;
	/**
	 * Loop-guard synthesis lockout: once the guard locks a turn, the remaining
	 * model rounds are forced text-only at the request level (tool_choice none
	 * from the text-only round in transcriptStreamFn). Cleared when the next user turn starts.
	 */
	synthesisToolLock: boolean;
	/**
	 * The loop guard's soft per-turn tool budget was crossed: every further
	 * call this turn is blocked, so turn_end reminders must not ask for one.
	 * Cleared with `synthesisToolLock`.
	 */
	toolBudgetLock: boolean;
	/** Consecutive re-prompts this operator turn for tool calls the model only wrote out (`claimToolMarkupReprompt`). */
	toolMarkupReprompt: ToolMarkupRepromptBudget | null;
	/** Continuation requests, carries and stops; written only through its methods. */
	readonly continuation: ContinuationState;
	/** The in-flight submit's own message events by attempt; consumers judge a run from it, never from the projected array. */
	readonly runEvidence: RunEvidenceLog;
	/** Reason a streaming tool-prose cutoff (or hard-block reminder) aborted the run. */
	toolProseAbortReason: string | null;
	/** Set when the repetition check stopped a looping stream; consumed by the one nudge after it (`repetition-detector.ts`). */
	repetitionAbortReason: string | null;
	/** The operator turn that spent repetition recoveries, and how many (`repetitionRecoveryStage`). */
	repetitionRepromptTurnId: string | null;
	repetitionRepromptStages: number;
	/** The operator turn that already spent its one recovery from a thinking-only length stop (`thinking-length-recovery.ts`). */
	thinkingLengthRecoveryTurnId: string | null;
	/** Per-turn output cap override active during a single raise-cap thinking-length recovery retry. */
	thinkingLengthRecoveryMaxOutputTokens: number | null;
	/** Reason the stall watchdog aborted a silent stream. Set just before `agent.abort()` and consumed by `reclassifyStallAbort` once the run settles, which is what separates a watchdog abort from an operator Esc. */
	streamStallReason: string | null;
	/** A route pick the waiting request is moving to. Pinned at the pick, so a later pick changes the next turn only. */
	routeMove: ChatLoopConnection | null;
	/** True only while a run the recovery ladder settles is out, because nothing else would send the moved request. */
	routeMoveSeat: boolean;
	/** The newest model request of this session, read by the status surfaces as evidence during a silent wait. */
	modelRequest: ModelRequestFacts | null;
	/** Refreshes the live parts of `modelRequest` for a surface about to read it; throttled by its owner. */
	refreshModelRequest: (() => void) | null;
	/** Local stage held at a watchdog abort; null once invoked or after recovery (#424). */
	streamStallStage: PreInvocationStage | null;
	/** Answer length at the last tool-prose scan, so the scan samples instead of running per delta. */
	toolProseAssessedChars: number;
	/** Tool calls observed in the current turn; feeds turn_end metadata. */
	turnToolCalls: number;
	/** Names of those calls, in order, so turn_end can tell a listing-only turn from a working one. */
	turnToolNames: string[];
	/** Labels of the calls that ran without error this turn, such as `edit src/x.py`; a written-out-call nudge names them. */
	turnCallsDone: string[];
	/** A `[worker result]` note the operator shared entered this turn, as the prompt or as a steer; feeds turn_end metadata. */
	turnSharedWorkerNote: boolean;
	/** Results from a detached batch were collected into this turn; feeds turn_end metadata. */
	turnCollectedDetachedBatch: boolean;
	/** The completion this submitted turn declared through `finish`, or null; feeds turn_end metadata (fleet design 4.3). */
	turnCompletion: CompletionDeclaration | null;
	/** The host's seal of how the last turn ended: the claim beside its assessment from the turn's facts (fleet design 4.3). */
	turnSealedCompletion: SealedCompletion | null;
	/** A tool other than `finish` ran since the operator's prompt; a continuation of that prompt keeps it. */
	turnCalledWork: boolean;
	/** The one pinned `finish` round an unattended turn gets is spent; a continuation of that prompt keeps it. */
	finishRoundSpent: boolean;
	/**
	 * This operator prompt's one refusal of a `finish(done)` while an output its session named is absent is spent (M-4);
	 * reset on a handed-over operator message, and a yolo continuation of the prompt keeps it.
	 */
	finishOutputRefused: boolean;
	/**
	 * An assistant reply segment settled in the current user turn (`replySegment !== null`): `finish.run` accepts a
	 * declaration once this turn has replied, and `finishRoundDue` pins a declaration round only after it. Reset on
	 * every settled user message, including a yolo continuation prompt (`turn-runtime/events.ts`).
	 */
	turnReplied: boolean;
	currentPendingSkillPolicy: PendingSkillToolPolicy | undefined;
	currentTurnConstraints: TurnConstraints | undefined;
	/** Who started the current submitted turn; hooks read it on prompt_submit, turn_start and turn_end. */
	currentTurnOrigin: TurnOrigin | null;
	/** Who started the prompt a yolo continuation's chain belongs to, which decides whether it is watched (CLI-P46). */
	promptOrigin: TurnOrigin["origin"] | null;
	/**
	 * Tool surface an activated skill narrowed, held across the operator's
	 * later turns. Replaced when the operator activates a different skill,
	 * cleared by `/skill off`, gone with the session.
	 */
	activeSkillSurface: PendingSkillToolPolicy | undefined;
	currentAskUserPolicy: AskUserToolPolicy | undefined;
	lastRunSnapshot: ChatLoopRunSnapshot | null;
	/** The session's tool ceiling: the operator's limits, narrowed by `/tool-ceiling`. */
	sessionToolLimits: TurnConstraints | undefined;
	/** The tool limits this operator prompt runs under, carried into its continuations. */
	promptToolLimits: TurnConstraints | undefined;
	lastHistoricalImageNoticeKey: string | null;
	operatorSpokeAt: number;
	/** The session whose run the queue was typed behind; a reset within it keeps the operator's entries (#447). */
	queueSessionId: string | null;
	submitOwner: AbortController | null;
	/** The owner a loop guard stop aborted. The guard ended that run, not the operator's request, so yolo may still continue it (#450). */
	guardStoppedOwner: AbortController | null;
	submitGeneration: number;
	/** Bumped by every stop that is not a redirect, so a submit that started before it knows it lost its admission. */
	operatorStopSerial: number;
	/** Turns a person started here or from an attached client that have ended; a job or a machine turn is not one. */
	personTurnsEnded: number;
	disposed: boolean;
	terminalTurnFailure: TurnFailureRecord | undefined;
	turnRetryAttempts: number;
	providerRetryAttempts: number;
	/** Moves the running turn's foreground slot, which belongs to the endpoint it is using, along with its request. */
	moveForeground: ((runtime: AgentRuntime) => void) | null;
	/** A stop waiting for the running round's tool batch to settle (F-C16); cleared when the submit settles. */
	boundaryStop: ChatCancelOptions | null;
	/**
	 * The budget that rolls the running turn into a continuation at its tool boundary (XR-6): set when a turn a
	 * continuation follows crosses its per-turn call or observation budget, read and cleared as the turn settles.
	 */
	budgetRoll: "calls" | "observation" | null;
	/** The interview this operator prompt closed, carried into its continuations so a complete there is already_complete (C-25). */
	promptInterview: AskUserToolPolicy | undefined;
	/** The failed call behind this turn's loop lockout or stop; read once as the turn settles. */
	loopGuardFailure: { tool: string; failure: string } | null;
	/** The prompt template whose step policy ended this turn; read once as the turn settles. */
	stepPolicyStop: { template?: string } | null;
	lastStepPipeline: StepPipelineEnd | null;
	/** The running submit's runtime, where its own messages start, and whether it is a yolo continuation. */
	stepTurnScope: { evidence: SubmitEvidence; continuation: boolean } | null;
	/** Settlement tracking for whenSettled(): every submit still going, coerced to never reject so shutdown ordering cannot throw. */
	activeSubmit: Promise<void>;
	/** Monotonic sequence assigned to each tracked submit; paired with `sessionResetAtSeq` so a submit never awaits itself on reset. */
	submitSeq: number;
	/** `submitSeq` at the last `resetForSession`, so submits already in `sessionResetSettlement` await only their own prior submits. */
	sessionResetAtSeq: number;
	sessionResetSettlement: Promise<void>;
	machinePreparation: { token: object; runtime: AgentRuntime | null } | null;
	machineTurnRunning: object | null;
	pendingMachineCancellation: object | null;
	machineHostDisposed: boolean;
	nextRequestPrepared: Promise<void>;
	nextRequestNavigation: number;
	pendingPreTurnRead: AbortController | null;
	pendingVisionSidecar: AbortController | null;
	pendingCompactionPaint: AbortController | null;
	/**
	 * Operator turns the session already holds, for the outcome row's `turnIndex`. Reparsing the whole ledger every
	 * turn made the row cost grow with the session, so it is counted once per session and advanced as turns are
	 * appended; `resetForSession` clears it for /new, /resume, /fork and a park.
	 */
	operatorTurnsBefore: number | null;
}

/**
 * A module's slice of the turn state: what it only reads comes through
 * `Readonly`, what it writes stays mutable, and nothing else is visible.
 */
type TurnStateView<Reads extends keyof ChatTurnState, Writes extends keyof ChatTurnState = never> = Readonly<
	Pick<ChatTurnState, Exclude<Reads, Writes>>
> &
	Pick<ChatTurnState, Writes>;

/** turn-runtime: builds or swaps the runtime, runs the stream, and owns its watchdog and tool-prose scan. */
export type TurnRuntimeState = TurnStateView<
	| "activeInterruptSource"
	| "activeInterruptAbortReason"
	| "activeInterruptReason"
	| "activeUserTurnId"
	| "continuation"
	| "currentAskUserPolicy"
	| "currentTurnConstraints"
	| "currentTurnOrigin"
	| "promptOrigin"
	| "lastRunSnapshot"
	| "replayedContextMessages"
	| "routeMove"
	| "runEvidence"
	| "phase"
	| "synthesisToolLock"
	| "toolBudgetLock",
	| "modelRequest"
	| "refreshModelRequest"
	| "runtime"
	| "streamStallReason"
	| "streamStallStage"
	| "repetitionAbortReason"
	| "thinkingLengthRecoveryMaxOutputTokens"
	| "toolMarkupReprompt"
	| "toolProseAbortReason"
	| "toolProseAssessedChars"
	| "turnToolCalls"
	| "turnToolNames"
	| "turnCallsDone"
	| "turnCollectedDetachedBatch"
	| "turnCompletion"
	| "turnCalledWork"
	| "finishRoundSpent"
	| "finishOutputRefused"
	| "turnReplied"
>;

/** turn-middleware: reads the turn's facts for its hooks; a hard block sets the tool-prose abort reason. */
export type TurnMiddlewareState = TurnStateView<
	| "activeInterruptReason"
	| "activeUserTurnId"
	| "continuation"
	| "currentTurnConstraints"
	| "currentTurnOrigin"
	| "finishRoundSpent"
	| "lastTurnId"
	| "synthesisToolLock"
	| "toolBudgetLock"
	| "turnSharedWorkerNote"
	| "turnCollectedDetachedBatch"
	| "turnCompletion"
	| "turnToolCalls"
	| "turnToolNames",
	"toolProseAbortReason" | "turnSealedCompletion"
>;

/** turn-context: reads the turn for compaction and memory; owns the replayed provider context. */
export type TurnContextState = TurnStateView<
	| "activeSkillSurface"
	| "activeUserTurnId"
	| "currentPendingSkillPolicy"
	| "lastMainRequest"
	| "lastTurnId"
	| "runtime"
	| "phase",
	"continuityAtMs" | "replayedContextMessages"
>;

/** turn-persistence: owns the ledger cursor, the filed user turn and the interrupt's closing records. */
export type TurnPersistenceState = TurnStateView<
	"activeInterruptReason" | "runtime",
	| "activeUserTurnId"
	| "currentTurnOrigin"
	| "finishOutputRefused"
	| "turnReplied"
	| "interruptedAssistantMessage"
	| "interruptedCall"
	| "lastTurnId"
	| "synthesisToolLock"
	| "toolBudgetLock"
	| "turnCompletion"
>;

/** turn-recovery: owns the route move and consumes the stall watchdog's reason. */
export type TurnRecoveryState = TurnStateView<
	"activeInterruptReason" | "continuation" | "runEvidence",
	"routeMove" | "routeMoveSeat" | "streamStallReason" | "streamStallStage"
>;

/** The stall reclassification seam: consumes the watchdog's reason. */
export type StallAbortState = TurnStateView<"activeInterruptReason", "streamStallReason" | "streamStallStage">;

/** The stall rewrite seam: reads the watchdog's reason without consuming it. */
export type StallAbortReadState = TurnStateView<"activeInterruptReason" | "streamStallReason" | "streamStallStage">;

/** turn-queues: reads whether a run is out and steers its runtime; continuation only through the owner. */
export type TurnQueuesState = TurnStateView<"continuation" | "runtime" | "phase">;

/** turn-prewarm: stays out of a live turn and parents its ledger row under the cursor. */
export type TurnPrewarmState = TurnStateView<"lastTurnId">;

/** chat-loop/composition: builds the turn modules and hands each its own view; reads and writes what they do. */
export type ChatLoopCompositionState = TurnStateView<
	| "activeInterruptAbortReason"
	| "activeInterruptReason"
	| "activeInterruptSource"
	| "activeSkillSurface"
	| "continuation"
	| "currentAskUserPolicy"
	| "currentPendingSkillPolicy"
	| "currentTurnConstraints"
	| "lastRunSnapshot"
	| "moveForeground"
	| "promptOrigin"
	| "repetitionRepromptStages"
	| "repetitionRepromptTurnId"
	| "runEvidence"
	| "sessionToolLimits"
	| "phase"
	| "submitGeneration"
	| "submitOwner"
	| "thinkingLengthRecoveryTurnId"
	| "turnSharedWorkerNote",
	| "activeUserTurnId"
	| "boundaryStop"
	| "budgetRoll"
	| "continuityAtMs"
	| "currentTurnOrigin"
	| "finishOutputRefused"
	| "finishRoundSpent"
	| "interruptedAssistantMessage"
	| "interruptedCall"
	| "lastMainRequest"
	| "lastTurnId"
	| "modelRequest"
	| "operatorSpokeAt"
	| "providerRetryAttempts"
	| "refreshModelRequest"
	| "repetitionAbortReason"
	| "replayedContextMessages"
	| "routeMove"
	| "routeMoveSeat"
	| "runtime"
	| "streamStallReason"
	| "streamStallStage"
	| "synthesisToolLock"
	| "terminalTurnFailure"
	| "thinkingLengthRecoveryMaxOutputTokens"
	| "toolBudgetLock"
	| "toolMarkupReprompt"
	| "toolProseAbortReason"
	| "toolProseAssessedChars"
	| "turnCalledWork"
	| "turnCallsDone"
	| "turnCollectedDetachedBatch"
	| "turnCompletion"
	| "turnReplied"
	| "turnRetryAttempts"
	| "turnSealedCompletion"
	| "turnToolCalls"
	| "turnToolNames"
>;

/** chat-loop/bus: the safety bus locks the synthesis and tool budget turns. */
export type ChatLoopBusState = TurnStateView<
	never,
	"loopGuardFailure" | "stepPolicyStop" | "synthesisToolLock" | "toolBudgetLock"
>;

/** chat-loop/state-machine: reads the turn to admit, settle and record it. */
export type ChatLoopStateMachineState = TurnStateView<
	| "activeUserTurnId"
	| "budgetRoll"
	| "continuation"
	| "currentAskUserPolicy"
	| "currentTurnConstraints"
	| "disposed"
	| "lastTurnId"
	| "nextRequestNavigation"
	| "runtime"
	| "sessionToolLimits"
	| "stepPolicyStop"
	| "stepTurnScope"
	| "phase"
	| "submitGeneration"
	| "synthesisToolLock"
	| "toolBudgetLock"
	| "turnCompletion",
	"operatorTurnsBefore" | "pendingCompactionPaint"
>;

/** chat-loop/steering: reads whether a run is out before a triage round touches it. */
export type ChatLoopSteeringState = TurnStateView<"runtime" | "phase", never>;

/** chat-loop/submit: runs one submitted turn end to end, so it owns the per-turn fields. */
export type ChatLoopSubmitState = TurnStateView<
	| "phase"
	| "activeSkillSurface"
	| "continuation"
	| "disposed"
	| "guardStoppedOwner"
	| "lastTurnId"
	| "machinePreparation"
	| "operatorStopSerial"
	| "promptToolLimits"
	| "runEvidence"
	| "runtime"
	| "sessionResetAtSeq"
	| "sessionResetSettlement"
	| "sessionToolLimits"
	| "submitGeneration"
	| "synthesisToolLock"
	| "toolBudgetLock",
	| "activeInterruptAbortReason"
	| "activeInterruptReason"
	| "activeInterruptSource"
	| "activeUserTurnId"
	| "boundaryStop"
	| "budgetRoll"
	| "currentAskUserPolicy"
	| "currentPendingSkillPolicy"
	| "currentTurnConstraints"
	| "currentTurnOrigin"
	| "finishOutputRefused"
	| "finishRoundSpent"
	| "interruptedAssistantMessage"
	| "interruptedCall"
	| "lastHistoricalImageNoticeKey"
	| "lastRunSnapshot"
	| "lastStepPipeline"
	| "loopGuardFailure"
	| "moveForeground"
	| "operatorSpokeAt"
	| "operatorTurnsBefore"
	| "pendingPreTurnRead"
	| "pendingVisionSidecar"
	| "personTurnsEnded"
	| "promptInterview"
	| "promptOrigin"
	| "providerRetryAttempts"
	| "queueSessionId"
	| "repetitionAbortReason"
	| "repetitionRepromptStages"
	| "repetitionRepromptTurnId"
	| "routeMove"
	| "routeMoveSeat"
	| "stepPolicyStop"
	| "stepTurnScope"
	| "streamStallReason"
	| "streamStallStage"
	| "submitOwner"
	| "terminalTurnFailure"
	| "thinkingLengthRecoveryMaxOutputTokens"
	| "thinkingLengthRecoveryTurnId"
	| "toolMarkupReprompt"
	| "toolProseAbortReason"
	| "toolProseAssessedChars"
	| "turnCalledWork"
	| "turnCallsDone"
	| "turnCollectedDetachedBatch"
	| "turnCompletion"
	| "turnReplied"
	| "turnRetryAttempts"
	| "turnSealedCompletion"
	| "turnSharedWorkerNote"
	| "turnToolCalls"
	| "turnToolNames"
>;

/** chat-loop/admission: reads the stop serial and generation a ticket carries. */
export type ChatLoopAdmissionState = TurnStateView<
	"activeSubmit" | "operatorStopSerial" | "phase" | "submitGeneration",
	"machinePreparation" | "submitSeq"
>;

/** chat-loop/turn-phase: moves the phase and tracks every submit still going. */
export type ChatLoopPhaseState = TurnStateView<never, "activeSubmit" | "phase">;

/** chat-loop/notices: reads the turn a notice belongs to and arms the skill surface. */
export type ChatLoopNoticesState = TurnStateView<"lastTurnId", "activeSkillSurface">;

/** chat-loop/tool-options: reads the running turn a tool call is invoked in. */
export type ChatLoopToolOptionsState = TurnStateView<
	| "activeInterruptReason"
	| "activeUserTurnId"
	| "continuation"
	| "currentAskUserPolicy"
	| "currentPendingSkillPolicy"
	| "currentTurnConstraints"
	| "lastTurnId"
	| "machineTurnRunning"
	| "runtime"
	| "synthesisToolLock"
	| "toolProseAbortReason"
	| "turnReplied",
	never
>;

/** chat-loop/cancel: stops the running turn and records which cause asked. */
export type ChatLoopCancelState = TurnStateView<
	| "activeUserTurnId"
	| "disposed"
	| "machineTurnRunning"
	| "pendingCompactionPaint"
	| "pendingPreTurnRead"
	| "pendingVisionSidecar"
	| "runtime"
	| "phase"
	| "submitOwner",
	| "activeInterruptAbortReason"
	| "activeInterruptReason"
	| "activeInterruptSource"
	| "boundaryStop"
	| "guardStoppedOwner"
	| "operatorStopSerial"
	| "pendingMachineCancellation"
>;

/** chat-loop/route-move: reads the running request a route move would carry. */
export type ChatLoopRouteMoveState = TurnStateView<"runtime", "routeMove" | "streamStallReason" | "streamStallStage">;

/** chat-loop/context-commands: reads the idle turn an operator context command runs between. */
export type ChatLoopContextCommandsState = TurnStateView<
	"lastTurnId" | "phase" | "submitGeneration" | "submitOwner",
	"activeInterruptAbortReason" | "activeInterruptReason" | "activeInterruptSource" | "activeUserTurnId"
>;

/** chat-loop/session-reset: clears the turn when the session under the loop changes. */
export type ChatLoopSessionResetState = TurnStateView<
	| "phase"
	| "activeSubmit"
	| "pendingCompactionPaint"
	| "pendingPreTurnRead"
	| "pendingVisionSidecar"
	| "runtime"
	| "sessionToolLimits"
	| "submitOwner"
	| "submitSeq",
	| "activeSkillSurface"
	| "activeUserTurnId"
	| "boundaryStop"
	| "budgetRoll"
	| "continuityAtMs"
	| "currentAskUserPolicy"
	| "currentPendingSkillPolicy"
	| "currentTurnConstraints"
	| "lastHistoricalImageNoticeKey"
	| "lastRunSnapshot"
	| "lastStepPipeline"
	| "lastTurnId"
	| "loopGuardFailure"
	| "nextRequestNavigation"
	| "nextRequestPrepared"
	| "operatorTurnsBefore"
	| "promptInterview"
	| "queueSessionId"
	| "replayedContextMessages"
	| "sessionResetAtSeq"
	| "sessionResetSettlement"
	| "stepPolicyStop"
	| "stepTurnScope"
	| "submitGeneration"
	| "turnCompletion"
	| "turnSealedCompletion"
>;

/** chat-loop/session-commands: reads the turn scope an operator session command narrows or resumes. */
export type ChatLoopSessionCommandsState = TurnStateView<
	| "activeSkillSurface"
	| "activeUserTurnId"
	| "currentPendingSkillPolicy"
	| "disposed"
	| "lastTurnId"
	| "replayedContextMessages"
	| "runtime"
	| "phase",
	"currentTurnConstraints" | "promptToolLimits" | "sessionToolLimits"
>;

/** chat-loop/machine-turn: reads whether the conversation is idle enough to admit a job's turn. */
export type ChatLoopMachineTurnState = TurnStateView<
	| "activeUserTurnId"
	| "currentAskUserPolicy"
	| "machineHostDisposed"
	| "pendingCompactionPaint"
	| "pendingPreTurnRead"
	| "pendingVisionSidecar"
	| "runtime"
	| "phase",
	"machinePreparation" | "machineTurnRunning" | "pendingMachineCancellation"
>;

/**
 * The thinking level argument is ignored: the agent state owns the level and
 * turn state keeps no copy. The parameter stays optional because existing test
 * call sites still pass one, and removing it from them is test work.
 */
export function createTurnState(_initialThinkingLevel?: ThinkingLevel): ChatTurnState {
	return {
		runtime: null,
		lastTurnId: null,
		phase: IDLE_TURN,
		replayedContextMessages: [],
		continuityAtMs: null,
		activeUserTurnId: null,
		activeInterruptReason: null,
		activeInterruptSource: null,
		activeInterruptAbortReason: null,
		interruptedAssistantMessage: null,
		interruptedCall: null,
		synthesisToolLock: false,
		toolBudgetLock: false,
		toolMarkupReprompt: null,
		continuation: new ContinuationState(),
		runEvidence: new RunEvidenceLog(),
		toolProseAbortReason: null,
		repetitionAbortReason: null,
		repetitionRepromptTurnId: null,
		repetitionRepromptStages: 0,
		thinkingLengthRecoveryTurnId: null,
		thinkingLengthRecoveryMaxOutputTokens: null,
		streamStallReason: null,
		routeMove: null,
		routeMoveSeat: false,
		modelRequest: null,
		refreshModelRequest: null,
		streamStallStage: null,
		toolProseAssessedChars: 0,
		turnToolCalls: 0,
		turnToolNames: [],
		turnCallsDone: [],
		turnSharedWorkerNote: false,
		turnCollectedDetachedBatch: false,
		turnCompletion: null,
		turnSealedCompletion: null,
		turnCalledWork: false,
		finishRoundSpent: false,
		finishOutputRefused: false,
		turnReplied: false,
		currentPendingSkillPolicy: undefined,
		currentTurnConstraints: undefined,
		currentTurnOrigin: null,
		promptOrigin: null,
		activeSkillSurface: undefined,
		currentAskUserPolicy: undefined,
		lastRunSnapshot: null,
		sessionToolLimits: undefined,
		promptToolLimits: undefined,
		lastHistoricalImageNoticeKey: null,
		operatorSpokeAt: 0,
		queueSessionId: null,
		submitOwner: null,
		guardStoppedOwner: null,
		submitGeneration: 0,
		operatorStopSerial: 0,
		personTurnsEnded: 0,
		disposed: false,
		terminalTurnFailure: undefined,
		turnRetryAttempts: 0,
		providerRetryAttempts: 0,
		moveForeground: null,
		boundaryStop: null,
		budgetRoll: null,
		promptInterview: undefined,
		loopGuardFailure: null,
		stepPolicyStop: null,
		lastStepPipeline: null,
		stepTurnScope: null,
		activeSubmit: Promise.resolve(),
		submitSeq: 0,
		sessionResetAtSeq: 0,
		sessionResetSettlement: Promise.resolve(),
		machinePreparation: null,
		machineTurnRunning: null,
		pendingMachineCancellation: null,
		machineHostDisposed: false,
		nextRequestPrepared: Promise.resolve(),
		nextRequestNavigation: 0,
		pendingPreTurnRead: null,
		pendingVisionSidecar: null,
		pendingCompactionPaint: null,
		operatorTurnsBefore: null,
	};
}

/** Consume callback-written accounting after the provider settles, outside submit's narrowing (#430). */
export function takeInterruptedCall(state: TurnStateView<never, "interruptedCall">): ChatTurnState["interruptedCall"] {
	const interrupted = state.interruptedCall;
	state.interruptedCall = null;
	return interrupted;
}

type RoundAccounting =
	| "toolMarkupReprompt"
	| "turnCallsDone"
	| "turnCollectedDetachedBatch"
	| "turnToolCalls"
	| "turnToolNames";

/** Reset the per-round tool accounting a submit and an in-run continuation both start from. */
export function beginRound(state: TurnStateView<never, RoundAccounting>): void {
	state.turnToolCalls = 0;
	state.toolMarkupReprompt = rebaseToolMarkupReprompt(state.toolMarkupReprompt);
	state.turnToolNames = [];
	state.turnCallsDone = [];
	state.turnCollectedDetachedBatch = false;
}

/**
 * Reset what one submitted turn accounts for. The finish round and the missing-output refusal are once per operator
 * prompt (fleet M5, M-4): a continuation of the prompt keeps them, and a handed-over operator message resets them in
 * turn-persistence.
 */
export function beginSubmit(
	state: TurnStateView<
		never,
		| RoundAccounting
		| "finishOutputRefused"
		| "finishRoundSpent"
		| "turnCalledWork"
		| "turnCompletion"
		| "turnReplied"
		| "turnSealedCompletion"
	>,
	kind: "prompt" | "continuation",
): void {
	beginRound(state);
	state.turnCompletion = null;
	state.turnSealedCompletion = null;
	if (kind !== "prompt") return;
	state.turnCalledWork = false;
	state.finishRoundSpent = false;
	state.finishOutputRefused = false;
	state.turnReplied = false;
}

/** Clear an interrupt with the actor flags written alongside it, so a later stop never inherits an earlier actor (x7-3). */
export function clearActiveInterrupt(
	state: TurnStateView<never, "activeInterruptReason" | "activeInterruptSource" | "activeInterruptAbortReason">,
): void {
	state.activeInterruptReason = null;
	state.activeInterruptSource = null;
	state.activeInterruptAbortReason = null;
}
