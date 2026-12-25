// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Middleware turn hooks for the chat loop: turn_start / turn_end /
 * on_compaction dispatch, the pending-reminder buffer that flushes into the
 * next request, hard-block interrupts, and the stalled-turn continuation
 * nudge. Owns every `deps.middleware` interaction of the loop.
 */

import { runtimeModelField } from "../core/model-tier.js";
import { systemReminderBlock } from "../core/reminder-framing.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { ToolNames } from "../core/tool-names.js";
import { turnAllowsTool } from "../core/turn-constraints.js";
import { turnOriginMetadata } from "../core/turn-origin.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import {
	type CompletionFact,
	MIDDLEWARE_HOOK_TEXT_MAX_CHARS,
	type MiddlewareContract,
	type MiddlewareEffect,
	type MiddlewareHookInput,
	type MiddlewareMetadataValue,
	type MiddlewareReminderSeverity,
	type MiddlewareToolChoiceControl,
} from "../domains/middleware/index.js";
import { withPluginDiscoveryPass } from "../domains/plugins/index.js";
import type { SessionContract } from "../domains/session/contract.js";
import type {
	CompactionTrigger,
	EvictionTrigger,
	HostInsertSource,
	RecallTrigger,
} from "../domains/session/entries.js";
import type { AgentMessage } from "../engine/types.js";
import type { ToolBoundaryReminder, ToolRegistry } from "../tools/registry/contract.js";
import { toolNamesFromAgentState } from "./chat-loop/messages.js";
import type { HostInserts } from "./host-inserts.js";
import type { NoticeSource } from "./notice-source.js";
import { createReminderBuffer } from "./turn-middleware/buffer.js";
import { createEffectAppliers, reminderNoticeLevel } from "./turn-middleware/effects.js";
import { createHookRunners, NO_HOOK_RESULT } from "./turn-middleware/hooks.js";
import type { TurnMiddlewareScope } from "./turn-middleware/scope.js";
import { createTurnEnd } from "./turn-middleware/turn-end.js";
import type { AgentRuntime, TurnMiddlewareState } from "./turn-state.js";

export interface TurnMiddlewareDeps {
	memoryContentGuard?: ((content?: string) => () => boolean) | undefined;
	state: TurnMiddlewareState;
	middleware?: MiddlewareContract | undefined;
	toolRegistry?: ToolRegistry | undefined;
	session?: SessionContract | undefined;
	/** Writes the deferred reminder tail durably before it joins the live history. */
	hostInserts?: HostInserts | undefined;
	middlewareToolChoice: MiddlewareToolChoiceControl;
	emitNotice: (text: string, level?: "info" | "warning" | "error", source?: NoticeSource) => void;
	emitFooterNotice: (level: NotificationLevel, text: string, key: string) => void;
	/** Journals a middleware failure that escaped the runtime, as `middleware.hook_failed`. */
	bus?: TelemetryHub | undefined;
	/**
	 * At turn_end of a step-policy turn, before it settles: whether a step continuation follows it, and the user row
	 * of the earlier turn that opened the step pipeline it continues (bt-12 #4). Null off a step-policy turn.
	 */
	stepTurnEnd?: () => { continues: boolean; startTurnId?: string } | null;
	/** Facts the host itself seals on every ended turn beside the middleware's, such as a headless run's spent observation pool (CLI-P42). */
	hostCompletionFacts?: () => CompletionFact[];
	/** The outputs the session's operator prompts named that do not exist at the seal (M-4): each is a `missing_output`. */
	missingOutputs?: () => string[];
	/**
	 * The settling firings whose effect never entered a request: a spent or declared-away continuation, a turn that
	 * errored or was aborted, a refused turn start, a released reminder buffer. The outcome ledger settles them
	 * `suppressed` (memory design 4.1).
	 */
	suppressFirings?: (firingIds: ReadonlyArray<string>) => void;
	/** Queues a host message for the next tool-batch boundary (`TurnQueues.queueHostMessage`); false when not queued. */
	queueHostMessage?: (text: string, source: HostInsertSource, rule?: string) => boolean;
}

/** The admitted awaited turn_start phase's effects, each settling effect mapped to its firing. */
export interface AwaitedTurnStart {
	readonly effects: ReadonlyArray<MiddlewareEffect>;
	readonly firings: ReadonlyMap<MiddlewareEffect, string>;
}

/** The awaited turn_start phase's answer: the turn's refusal, or the effects an admitted turn applies. */
type TurnStartGate = { refusal: string } | ({ refusal: null } & AwaitedTurnStart);

export interface TurnMiddleware {
	/** Async-only completed tool-batch observation and delivery of already-finished background reminders. */
	prepareToolContinuation(agentRuntime: AgentRuntime, signal?: AbortSignal): Promise<boolean>;
	/**
	 * `userTurnId` is the id the turn's user row is filed under; without it the
	 * turn already filed (an in-run continuation's) is the one that starts.
	 * `awaited` is the admitted awaited phase's answer, applied after this
	 * synchronous phase's own.
	 */
	fireTurnStart(
		agentRuntime: AgentRuntime,
		promptText: string,
		pendingSkillRequestCount?: number,
		requestContinuation?: boolean,
		userTurnId?: string,
		awaited?: AwaitedTurnStart,
	): void;
	/**
	 * The awaited turn_start phase for extension runtime hooks: the turn's gate,
	 * run before anything else the turn spends or buffers (an image sidecar
	 * call, turn control, the synchronous phase's reminders). It awaits nothing
	 * unless an awaited registration matches turn_start. A hard block_tool there
	 * is a closed gate refusing the turn: its reason comes back and no other
	 * effect of the phase applies. An admitted turn gets the phase's effects,
	 * which the caller hands to `fireTurnStart`.
	 */
	awaitTurnStart(
		agentRuntime: AgentRuntime,
		promptText: string,
		pendingSkillRequestCount?: number,
		userTurnId?: string,
	): Promise<TurnStartGate>;
	/**
	 * `pinFinishRound` says whether this turn's one pinned `finish` round would go out were the turn counted as work.
	 * Resolves true when the stalled-turn nudge yielded to that round (memory design 4.6, MD14): the caller then spends
	 * the round as if the turn had done work.
	 */
	fireTurnEnd(
		agentRuntime: AgentRuntime,
		messages: ReadonlyArray<AgentMessage>,
		terminalToolResult?: { toolCallId: string; toolName: string },
		pinFinishRound?: () => boolean,
	): Promise<boolean>;
	/**
	 * The started turn is over without a `fireTurnEnd` that ended it (it failed, was stopped, or never ran): run the
	 * declared `turn_end` hooks it still owes. With a `token` only the turn that submit started ends.
	 */
	endTurn(token?: number): Promise<void>;
	fireCompactionHook(
		stage: "superseded" | "working_set_evict" | "working_set_recall" | "llm_summary" | "step_checkpoint",
		trigger: CompactionTrigger | EvictionTrigger | RecallTrigger,
		tokensBefore?: number,
	): void;
	flushPendingReminders(): string;
	/**
	 * Take the buffer for the turn's request. `leading` yields host-owned turn text that opens the block (turn scope,
	 * prompt delta). The taken reminders wait for that request: `requestCarried` when it goes out, or the submit's
	 * `releaseTurnHolds` when it ends without sending it.
	 */
	takePendingReminderProjection(leading?: () => readonly string[]): () => string;
	/**
	 * A submit starts holding effects for its requests: what an earlier submit still holds was abandoned with it and
	 * settles `suppressed`. The returned token releases this submit's holds and no later one's.
	 */
	beginTurnHolds(): number;
	/**
	 * The submit `token` began ended: what it held for a request that never went out (a taken buffer, an armed tool
	 * choice, a flushed continuation, an awaited gate's effects) never entered one. Buffered reminders stay for the next
	 * request.
	 */
	releaseTurnHolds(token: number): void;
	/**
	 * A main request went out: the settling firings whose effects it carries (the taken reminders its last composition
	 * held, an armed tool choice, a flushed continuation). A taken reminder the composition left out as no longer
	 * current never entered it and settles `suppressed`. Each firing is named once.
	 */
	requestCarried(): string[];
	/** The settling firings whose effect still waits for a request: buffered, taken, armed, flushed or gated. */
	heldFirings(): ReadonlySet<string>;
	clearPendingReminders(): void;
	/**
	 * Deliver a reminder produced after its own turn boundary already closed.
	 * Background observers that outlive a turn use this instead of a hook return
	 * value; the reminder joins the same buffer, ledger, and transcript path a
	 * turn_end reminder takes.
	 */
	injectDeferredReminder(
		message: string,
		severity?: MiddlewareReminderSeverity,
		isCurrent?: () => boolean,
		source?: NoticeSource,
	): void;
	/**
	 * Deliver an operator-facing finding produced after its turn boundary closed.
	 * The watchdog seam: its run settles well after the turn it reviewed, and
	 * what it found is for the person, not the model. Unlike a deferred
	 * reminder, this never joins the pending-reminder buffer and never appends a
	 * `middlewareReminder` entry, so nothing it says can enter the next request.
	 */
	emitDeferredNotice(text: string, level?: "info" | "warning", source?: NoticeSource): void;
	/**
	 * Reminders a synchronous after_tool rule emitted (X6): each becomes one host-framed `<system-reminder>` user
	 * message waiting for the next tool-batch boundary, where the turn runtime appends it to the outgoing context as a
	 * host insert (never through the engine's steering queue). It never interrupts a running tool.
	 */
	applyToolBoundaryReminders(reminders: ReadonlyArray<ToolBoundaryReminder>): void;
}

export function createTurnMiddleware(deps: TurnMiddlewareDeps): TurnMiddleware {
	const { state, middlewareToolChoice } = deps;
	// Internal availability includes admitted gateway capabilities. Keep the
	// attached names separate: prose detection needs the actual model surface.
	const activeCapabilityNames = (runtime: AgentRuntime): string => {
		const attached = toolNamesFromAgentState(runtime.agent.state.tools);
		const hidden = attached.includes(ToolNames.Gateway)
			? (deps.toolRegistry?.listGateway() ?? []).map((spec) => spec.name)
			: [];
		return [...new Set([...attached, ...hidden])]
			.filter((name) => turnAllowsTool(state.currentTurnConstraints, name))
			.join(",");
	};

	const scope: TurnMiddlewareScope = {
		deps,
		state,
		pendingReminders: [],
		taken: null,
		armed: new Set<string>(),
		gated: new Set<string>(),
		owedEnd: null,
	};
	const { pendingReminders, armed, gated } = scope;
	/** The submit whose holds these are; a release from any other is not this one's to make. */
	let holdToken = 0;
	const buffer = createReminderBuffer(scope);
	const {
		entryFirings,
		heldFirings,
		releaseFirings,
		settleTaken,
		abandonHeld,
		dropStale,
		bufferReminder,
		suppressUnentered,
	} = buffer;
	const hooks = createHookRunners(scope);
	const { runMiddlewareTurnHook, runMiddlewareTurnHookAsync } = hooks;
	const appliers = createEffectAppliers(scope, buffer);
	const { appendMiddlewareReminderEntry, notifyOperator } = appliers;
	const { fireTurnEnd, endTurn } = createTurnEnd(scope, buffer, hooks, appliers, activeCapabilityNames);

	const turnStartInput = (
		agentRuntime: AgentRuntime,
		promptText: string,
		pendingSkillRequestCount: number,
		requestContinuation: boolean,
		userTurnId: string | undefined,
	): MiddlewareHookInput => {
		const sessionId = deps.session?.current()?.id;
		// The user turn its tool hooks and turn_end name in `userTurnId`, so extensions correlate a turn by one id.
		const turnId = userTurnId ?? state.activeUserTurnId;
		return {
			hook: "turn_start",
			...(sessionId ? { sessionId } : {}),
			modelId: agentRuntime.wireModelId,
			...runtimeModelField(agentRuntime.runtimeResolution),
			// The raw user text so the skills reminder can tell a substantive task
			// turn from a bare greeting; the runtime caps it on clone.
			text: promptText.slice(0, MIDDLEWARE_HOOK_TEXT_MAX_CHARS),
			metadata: {
				promptChars: promptText.length,
				queued: false,
				requestContinuation,
				turnMode: state.currentTurnConstraints?.mode ?? "",
				// The route-scoped step policy this turn runs under, if any: such a turn runs one step, not a task list.
				turnStepPolicy: state.currentTurnConstraints?.turnPolicy !== undefined,
				turnReadOnly: state.currentTurnConstraints?.readOnly === true,
				activeToolNames: toolNamesFromAgentState(agentRuntime.agent.state.tools).join(","),
				activeCapabilityNames: activeCapabilityNames(agentRuntime),
				// First-substantive-turn signal for once-per-session reminders:
				// a fresh session's opening turn has an empty conversation.
				conversationMessages: agentRuntime.agent.state.messages.filter((message) => message.role !== "system").length,
				pendingSkillRequests: pendingSkillRequestCount,
				...turnOriginMetadata(state.currentTurnOrigin),
				...(turnId ? { userTurnId: turnId } : {}),
			},
		};
	};

	const applyTurnStartEffects = (
		effects: ReadonlyArray<MiddlewareEffect>,
		firings: ReadonlyMap<MiddlewareEffect, string> = new Map(),
	): void => {
		middlewareToolChoice.apply(effects);
		// A tool-choice effect is armed for the turn's next request; a reminder enters it when buffered. Nothing else
		// applies here.
		const entered = new Set<string>();
		for (const effect of effects) {
			const firingId = firings.get(effect);
			if (effect.kind === "inject_reminder") {
				if (bufferReminder(effect.message, effect.severity ?? "info", false, undefined, firingId) && firingId)
					entered.add(firingId);
			} else if (effect.kind === "notify_operator") {
				notifyOperator(effect.message, effect.key);
			} else if ((effect.kind === "lock_tools" || effect.kind === "require_tool") && firingId) {
				armed.add(firingId);
				entered.add(firingId);
			}
		}
		suppressUnentered(firings, entered);
	};

	return {
		async prepareToolContinuation(agentRuntime, signal): Promise<boolean> {
			const sessionId = deps.session?.current()?.id;
			const userTurnId = state.activeUserTurnId;
			const current = () =>
				!signal?.aborted &&
				state.activeInterruptReason === null &&
				deps.session?.current()?.id === sessionId &&
				state.activeUserTurnId === userTurnId;
			if (!current()) return false;
			// This is not a user-turn finish: run only the async observation phase,
			// never completion assessors or foreground continuation effects.
			const observed = await runMiddlewareTurnHookAsync(
				{
					hook: "after_tool",
					...(sessionId ? { sessionId } : {}),
					...(state.lastTurnId ? { turnId: state.lastTurnId } : {}),
					metadata: { stage: "tool_batch_end", ...(userTurnId ? { userTurnId } : {}) },
				},
				[],
			);
			// Its effects are observation only and never applied.
			suppressUnentered(observed.firings, new Set());
			if (!current()) return false;
			dropStale();
			const ready = pendingReminders.filter((entry) => entry.deferred);
			if (ready.length === 0) return false;
			const content = systemReminderBlock([...new Set(ready.map((entry) => entry.message))]);
			// injectDeferredReminder already persisted a middleware receipt. Update
			// context directly: message events would invent a new operator turn and
			// reset task/tool authority in appendQueuedUserTurn.
			const reminder: AgentMessage = { role: "user", content, timestamp: Date.now() };
			if (deps.hostInserts) deps.hostInserts.insert(agentRuntime, "reminder", [reminder]);
			else agentRuntime.agent.state.messages.push(reminder);
			// The delivered text rides the run's next request, as a flushed buffer does, with the firings that joined it.
			for (let index = pendingReminders.length - 1; index >= 0; index--) {
				if (!pendingReminders[index]?.deferred) continue;
				for (const firingId of entryFirings(pendingReminders.splice(index, 1))) armed.add(firingId);
			}
			return true;
		},

		fireTurnStart(
			agentRuntime,
			promptText,
			pendingSkillRequestCount = 0,
			requestContinuation = false,
			userTurnId,
			awaited,
		): void {
			const input = turnStartInput(agentRuntime, promptText, pendingSkillRequestCount, requestContinuation, userTurnId);
			// The skills reminder and the marketplace offer each list installed
			// skills on a session's first substantive turn. One discovery pass
			// verifies every plugin tree once for all turn_start registrations.
			const started = withPluginDiscoveryPass(() => runMiddlewareTurnHook(input));
			applyTurnStartEffects(started.effects, started.firings);
			if (awaited === undefined) return;
			for (const firingId of awaited.firings.values()) gated.delete(firingId);
			applyTurnStartEffects(awaited.effects, awaited.firings);
		},

		async awaitTurnStart(agentRuntime, promptText, pendingSkillRequestCount = 0, userTurnId): Promise<TurnStartGate> {
			// A superseded submit may still owe its turn's end, which comes before this start.
			await endTurn();
			const input = turnStartInput(agentRuntime, promptText, pendingSkillRequestCount, false, userTurnId);
			const { effects, firings } = deps.middleware?.hasAwaitedHook?.("turn_start")
				? await runMiddlewareTurnHookAsync(input, [], true)
				: NO_HOOK_RESULT;
			const refusal = effects.find((effect) => effect.kind === "block_tool");
			// A refused turn sends no request, so nothing its gate fired can enter one.
			if (refusal !== undefined) {
				suppressUnentered(firings, new Set());
				return { refusal: refusal.reason };
			}
			// An admitted turn's gate holds its firings until fireTurnStart applies them; a submit that returns first
			// releases them unsent.
			for (const firingId of firings.values()) gated.add(firingId);
			const { text: _prompt, hook: _start, ...turn } = input;
			scope.owedEnd = {
				token: holdToken,
				input: { ...turn, hook: "turn_end", metadata: { ...input.metadata, stopReason: "aborted" } },
			};
			return { refusal: null, effects, firings };
		},

		fireTurnEnd,
		endTurn,

		/**
		 * Observe-only lifecycle point fired before each compaction or working-set
		 * stage. Consumers record telemetry or state around projected context
		 * changes; returned effects are discarded by design.
		 */
		fireCompactionHook(stage, trigger, tokensBefore): void {
			if (!deps.middleware) return;
			const sessionId = deps.session?.current()?.id;
			const metadata: Record<string, MiddlewareMetadataValue> = { stage, trigger };
			if (tokensBefore !== undefined) metadata.tokensBefore = tokensBefore;
			// The ledger settles a firing here `suppressed` itself: this hook's effects are discarded by design.
			runMiddlewareTurnHook({
				hook: "on_compaction",
				...(sessionId ? { sessionId } : {}),
				...(state.activeUserTurnId ? { turnId: state.activeUserTurnId } : {}),
				metadata,
			});
		},

		takePendingReminderProjection(leading = () => []): () => string {
			// A projection taken earlier and never sent was abandoned with the turn that took it.
			settleTaken(new Set());
			const entries = pendingReminders.splice(0);
			const own: NonNullable<typeof scope.taken> = { entries, carried: new Set() };
			scope.taken = own;
			return (): string => {
				const current = entries.filter((entry) => entry.isCurrent?.() !== false);
				own.carried = new Set(current);
				const messages = [...new Set([...leading(), ...current.map((entry) => entry.message)])];
				return messages.length ? systemReminderBlock(messages) : "";
			};
		},
		beginTurnHolds(): number {
			abandonHeld();
			holdToken += 1;
			return holdToken;
		},
		releaseTurnHolds(token): void {
			// A later submit's holds are its own to release.
			if (token === holdToken) abandonHeld();
		},
		requestCarried(): string[] {
			const rode = scope.taken === null ? [] : settleTaken(scope.taken.carried);
			const carried = [...new Set([...armed, ...rode])];
			armed.clear();
			return carried;
		},
		heldFirings,
		flushPendingReminders(): string {
			dropStale();
			if (pendingReminders.length === 0) return "";
			// Severity affects host actions, not the text delivered to the model.
			// A paired continuation/info and reminder/warn still needs one copy.
			const messages = [...new Set(pendingReminders.map((entry) => entry.message))];
			// The flushed text rides the run's next request; a run that ends first releases it unsent.
			for (const firingId of entryFirings(pendingReminders.splice(0))) armed.add(firingId);
			return systemReminderBlock(messages);
		},

		clearPendingReminders(): void {
			const buffered = entryFirings(pendingReminders.splice(0));
			abandonHeld();
			releaseFirings(buffered);
		},

		injectDeferredReminder(message, severity = "advisory", isCurrent, source = "reminder"): void {
			dropStale();
			if (isCurrent?.() === false) return;
			const text = message.trim();
			if (text.length === 0) return;
			// A deferred reminder never carries hard-block authority: the turn it
			// could have interrupted is already over.
			const level: MiddlewareReminderSeverity = severity === "hard-block" ? "advisory" : severity;
			if (pendingReminders.some((entry) => entry.message === text)) return;
			bufferReminder(text, level, true, isCurrent);
			appendMiddlewareReminderEntry(text, level, source);
			deps.emitNotice(text, reminderNoticeLevel(level), source);
		},

		emitDeferredNotice(text, level = "warning", source): void {
			const message = text.trim();
			if (message.length === 0) return;
			deps.emitNotice(message, level, source);
		},

		applyToolBoundaryReminders(reminders): void {
			for (const reminder of reminders) {
				const severity = reminder.severity ?? "info";
				// Journaled as a `reminder` insert carrying its rule, a record builds before X6 still read.
				const queued =
					deps.queueHostMessage?.(systemReminderBlock([reminder.message]), "reminder", reminder.ruleId) ?? false;
				// Advice for the model alone stays out of the transcript, as it does at turn_end.
				if (queued && reminder.audience !== "model") deps.emitNotice(reminder.message, reminderNoticeLevel(severity));
			}
		},
	};
}
