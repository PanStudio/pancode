// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomUUID } from "node:crypto";
import { formatCount } from "../../core/format-time.js";
import type { ContextActivityPayload, ContextActivityPhase } from "../../core/telemetry/live-events.js";
import type { ContextActivityStatus } from "../../core/telemetry/session-vocabulary.js";
import { compactionCut } from "../../domains/context/working-set/visible.js";
import { checkpointContinuityCarry, hostCheckpoint } from "../../domains/memory/compaction/ledger-extract.js";
import { checkpointSkillContext } from "../../domains/memory/compaction/skill-context.js";
import { type CompactionSummaryEntry, mainSkillContextState } from "../../domains/session/entries.js";
import { findLastEntry } from "../../domains/session/tree/active-path.js";
import { CONTEXT_STATUS_NOTICE_KEY } from "../compaction-lines.js";
import { createContextFold, ledgerHoldsCheckpoint } from "../context-fold.js";
import { buildModelReplayAgentMessagesFromTurns, continuityContextFromSession } from "../model-session-replay.js";
import type { TurnContext } from "../turn-context.js";
import {
	type CompactionLifecycle,
	compactionFailureMessage,
	createAutoCompactSummary,
	createTurnContextAutoCompact,
} from "./auto-compact.js";
import type { TurnContextAfterProvider } from "./scope.js";

/**
 * Context compaction for one turn context: the reduction lifecycle and its activity card, the context fold, the
 * automatic compaction (`performAutoCompact`, `runAutoCompact`) and the step checkpoint.
 */
export function createTurnContextCompaction(shared: TurnContextAfterProvider) {
	const {
		activeEntries,
		budgetProducer,
		captureRuntimeContextSnapshot,
		carryReconciledAnchorThroughProjection,
		deps,
		evictionAnchor,
		liveContextEstimate,
		middleware,
		noteColdReason,
		overflowFitTokens,
		persistContextSnapshot,
		pinOverflowFit,
		reconciledHistoryTokens,
		refreshLiveBudget,
		resetCacheCallBaseline,
		state,
	} = shared;

	const compaction: CompactionLifecycle = {
		/** The last request S0 found nothing to commit in; the same request is not read again. */
		supersededAttemptKey: null,
		// The chat and summarizer route the failures above were counted on: another route clears them.
		autoCompactRouteKey: "",
		compactionOperation: null,
		compactionLifecycleStarted: false,
		compactionLifecycleTrigger: "auto",
		compactionFacts: [],
		compactionTokens: undefined,
		/** The summary line a completed compaction raised, persisted on its operation so a resumed card states it. */
		compactionNotice: undefined,
		compactionConclusion: "Context compaction finished",
		compactionActivityPhase: "compact",
		reductionInFlight: null,
		/** The running reduction's fold decision, closed once the reduction settles. */
		foldDecision: null,
	};
	const emitCompactionActivity = (
		status: ContextActivityStatus,
		message: string,
		phase: ContextActivityPhase = status === "completed"
			? "done"
			: status === "failed"
				? compaction.compactionActivityPhase
				: "compact",
		measure?: {
			current?: number;
			total?: number;
			unit: "tokens";
			compaction?: ContextActivityPayload["compaction"];
		},
	): void => {
		if (status === "started" && !compaction.compactionLifecycleStarted) {
			compaction.compactionLifecycleStarted = true;
			deps.bus?.emit("compaction.started", { trigger: compaction.compactionLifecycleTrigger, at: Date.now() });
		}
		compaction.compactionActivityPhase = phase;
		if (status === "completed" || status === "failed") {
			compaction.compactionConclusion = message;
			return;
		}
		compaction.compactionOperation?.progress({
			phase,
			status,
			message,
			...(measure?.current !== undefined ? { current: measure.current } : {}),
			...(measure?.total !== undefined ? { total: measure.total } : {}),
			...(measure?.unit !== undefined ? { unit: measure.unit } : {}),
			...(measure?.compaction !== undefined ? { compaction: measure.compaction } : {}),
			...(phase === "summarize" ? { stages: ["compact", "summarize", "state"] as const } : {}),
		});
	};

	// `shared.late.notifyMemoryCommit` and `shared.late.controller` resolve lazily; their owners wire after this call.
	const contextFold = createContextFold({
		// Every line the fold emits is working-set status, so it carries the context status tag.
		deps: { ...deps, emitNotice: (text) => deps.emitNotice(text, "info", CONTEXT_STATUS_NOTICE_KEY) },
		state,
		liveContextEstimate,
		overflowFitTokens: (runtime, pendingUserText) => overflowFitTokens(runtime, pendingUserText),
		pinOverflowFit,
		reconciledHistoryTokens: (runtime, commit) => reconciledHistoryTokens(runtime, undefined, commit),
		evictionAnchor,
		carryReconciledAnchorThroughProjection,
		dropReconciledAnchor: () => {
			shared.reconciledAnchor = null;
		},
		publishSnapshot: (runtime, threshold, metadata) => {
			const snapshot = captureRuntimeContextSnapshot(runtime, state.activeUserTurnId || "compaction", threshold, metadata);
			shared.currentContextSnapshot = snapshot;
			persistContextSnapshot(snapshot);
			return snapshot;
		},
		persistContextSnapshot,
		noteCompactionEvent: (event) => {
			shared.lastCompactionEvent = event;
		},
		notifyMemoryCommit: (commitId, kind, outcome) => shared.late.notifyMemoryCommit(commitId, kind, outcome),
		resetCacheCallBaseline,
		resetSummaryRearm: () => {
			shared.summaryRearm = null;
		},
		noteColdReason,
		refreshLiveBudget,
		emitCompactionActivity,
		compactionFailureMessage,
		noteStructuralEviction: (planned) => {
			const count = planned.items.length;
			compaction.compactionFacts.push({ kind: "omitted", unit: "observations", count });
			emitCompactionActivity("completed", `${count} working-set ${count === 1 ? "item" : "items"} evicted`);
			compaction.compactionTokens = {
				before: planned.tokensBefore,
				after: planned.tokensAfter,
				basis: "runtime-estimate",
			};
		},
		recompilePosturePrompt: async (runtime) => {
			if (!shared.postureGeneration) return;
			await shared.late.controller.ensureSessionPrompt(runtime);
			shared.late.controller.logPromptCompileIfPending();
		},
	});
	const refreshAgentMessagesFromSession = contextFold.refreshAgentMessagesFromSession;
	const performAutoCompact = createTurnContextAutoCompact(
		shared,
		compaction,
		contextFold,
		createAutoCompactSummary(shared, compaction, contextFold, emitCompactionActivity),
	);

	/** Post-abort grace before cutting a compaction stream that ignores AbortSignal. */
	const COMPACTION_ABORT_GRACE_MS = 1_500;

	const runAutoCompact: TurnContext["runAutoCompact"] = (...args) => {
		if (compaction.reductionInFlight) {
			if (args[7]) return Promise.reject(new Error("Another context reduction is already in progress."));
			return compaction.reductionInFlight;
		}
		const controller = new AbortController();
		shared.compactionController = controller;
		const operationArgs: Parameters<TurnContext["runAutoCompact"]> = [...args];
		const combinedSignal = args[6] ? AbortSignal.any([args[6], controller.signal]) : controller.signal;
		operationArgs[6] = combinedSignal;
		shared.lastCompactionCardSettled = false;
		compaction.foldDecision = null;
		shared.reductionPendingText = args[4];
		const compactStarted = performance.now();
		const rawAttempt = performAutoCompact(...operationArgs);
		// Prevent an unhandled rejection if the underlying provider call rejects after the abort grace cut.
		void rawAttempt.catch(() => {});
		let abortGraceTimer: ReturnType<typeof setTimeout> | null = null;
		const guardedAttempt = new Promise<boolean>((resolve, reject) => {
			let settled = false;
			const cleanup = (): void => {
				if (abortGraceTimer !== null) {
					clearTimeout(abortGraceTimer);
					abortGraceTimer = null;
				}
				combinedSignal.removeEventListener("abort", onAbort);
			};
			const onAbort = (): void => {
				if (settled || abortGraceTimer !== null) return;
				abortGraceTimer = setTimeout(() => {
					abortGraceTimer = null;
					if (settled) return;
					settled = true;
					cleanup();
					reject(new DOMException("Compaction cancelled", "AbortError"));
				}, COMPACTION_ABORT_GRACE_MS);
				abortGraceTimer.unref?.();
			};
			if (combinedSignal.aborted) onAbort();
			else combinedSignal.addEventListener("abort", onAbort, { once: true });
			rawAttempt.then(
				(changed) => {
					if (settled) return;
					settled = true;
					cleanup();
					resolve(changed);
				},
				(err) => {
					if (settled) return;
					settled = true;
					cleanup();
					reject(err);
				},
			);
		});
		const operation = guardedAttempt
			.then(
				(changed) => {
					const outcome = changed || compaction.compactionFacts.length > 0 ? "completed" : "unchanged";
					compaction.compactionOperation?.finish(outcome, compaction.compactionConclusion, {
						facts: compaction.compactionFacts,
						...(compaction.compactionTokens ? { tokens: compaction.compactionTokens } : {}),
						...(compaction.compactionNotice !== undefined ? { notice: compaction.compactionNotice } : {}),
					});
					if (compaction.compactionLifecycleStarted)
						deps.bus?.emit("compaction.ended", {
							trigger: compaction.compactionLifecycleTrigger,
							at: Date.now(),
							outcome,
							durationMs: Math.max(0, Math.round(performance.now() - compactStarted)),
						});
					return changed;
				},
				(error: unknown) => {
					const outcome =
						operationArgs[6]?.aborted || (error instanceof Error && error.name === "AbortError") ? "cancelled" : "failed";
					// A stop is the operator's own choice, not a fault, and what it left behind is the fact they need.
					// The card is the one place a stop is reported, so it carries the size the context stayed at.
					const inputTokens =
						outcome === "cancelled" && compaction.compactionFacts.length === 0 ? budgetProducer.current()?.inputTokens : null;
					const conclusion =
						outcome === "cancelled"
							? compaction.compactionFacts.length === 0
								? `nothing saved; context still ${inputTokens != null ? `${formatCount(inputTokens)} tokens` : "as it was"}`
								: "cancelled before the summary was saved"
							: compactionFailureMessage(error);
					shared.lastCompactionCardSettled = compaction.compactionOperation !== null && outcome === "cancelled";
					compaction.compactionOperation?.finish(outcome, conclusion, {
						facts: compaction.compactionFacts,
						...(compaction.compactionTokens ? { tokens: compaction.compactionTokens } : {}),
					});
					if (compaction.compactionLifecycleStarted)
						deps.bus?.emit("compaction.ended", {
							trigger: compaction.compactionLifecycleTrigger,
							at: Date.now(),
							outcome,
							durationMs: Math.max(0, Math.round(performance.now() - compactStarted)),
						});
					throw error;
				},
			)
			.finally(() => {
				shared.reductionPendingText = undefined;
				compaction.foldDecision?.close();
				compaction.foldDecision = null;
				compaction.compactionOperation = null;
				compaction.compactionLifecycleStarted = false;
				if (shared.compactionController === controller) shared.compactionController = null;
			});
		compaction.reductionInFlight = operation;
		void operation
			.finally(() => {
				if (compaction.reductionInFlight === operation) compaction.reductionInFlight = null;
			})
			.catch(() => {});
		return operation;
	};

	/**
	 * A step-boundary checkpoint (WTF-P 0.8.3 C5): a compaction summary the host
	 * writes from the previous checkpoint and `lead` with no summarizer call, cutting every earlier message
	 * from replay. The ledger keeps them, so resume, recall and token
	 * attribution read the same history the next request starts from. After the
	 * write it does what a native checkpoint does: the on_compaction hook and
	 * the compaction lifecycle carry trigger `step`, the entry carries the
	 * verified skill context, the previous checkpoint's preserved request and
	 * the continuity payload, which replay puts
	 * right after the summary, and the memory bridge learns of the commit, so
	 * its restoration rides this turn's tail.
	 */
	const runStepCheckpoint: TurnContext["runStepCheckpoint"] = async (agentRuntime, lead, pendingSkillPolicy) => {
		if (compaction.reductionInFlight !== null || !deps.readSessionEntries || !deps.session?.current()) return false;
		const sessionId = deps.session.current()?.id;
		const active = activeEntries();
		const visible = compactionCut(active).visible;
		const messagesSummarized = visible.filter((entry) => entry.kind === "message").length;
		const cutCursor = findLastEntry(active, (entry) => entry.kind === "message")?.turnId;
		if (messagesSummarized === 0 || cutCursor === undefined) return false;
		// Throws when a skill an earlier checkpoint carried no longer verifies, as native compaction does.
		const skills = checkpointSkillContext(
			active,
			active,
			mainSkillContextState(active, pendingSkillPolicy ?? state.currentPendingSkillPolicy ?? state.activeSkillSurface),
		);
		// A native checkpoint keeps a skill turn it cannot carry as raw messages; this one keeps none, so it does not cut.
		if (skills.protectedStart !== null) return false;
		const continuity = continuityContextFromSession(deps.session);
		const continuityCarry = checkpointContinuityCarry({ entries: active, ...continuity });
		const stepStarted = performance.now();
		deps.bus?.emit("compaction.started", { trigger: "step", at: Date.now() });
		const threshold = deps.getSettings().context.compaction?.threshold ?? null;
		const before = captureRuntimeContextSnapshot(agentRuntime, state.activeUserTurnId || "compaction", threshold);
		const tokensBefore = liveContextEstimate(agentRuntime).tokens;
		middleware.fireCompactionHook("step_checkpoint", "step", tokensBefore);
		const entry: Omit<CompactionSummaryEntry, "timestamp"> = {
			kind: "compactionSummary",
			turnId: randomUUID(),
			parentTurnId: cutCursor,
			...hostCheckpoint(active, lead, process.cwd()),
			...(skills.skillContext ? { skillContext: skills.skillContext } : {}),
			...(continuityCarry === null ? {} : { continuity: continuityCarry }),
			tokensBefore,
			firstKeptTurnId: "",
			messagesSummarized,
			isSplitTurn: false,
			trigger: "step",
		};
		entry.tokensAfter = liveContextEstimate(
			agentRuntime,
			undefined,
			buildModelReplayAgentMessagesFromTurns([...active, { ...entry, timestamp: new Date().toISOString() }], {
				activeLeafTurnId: cutCursor,
				continuity,
			}),
		).tokens;
		const decision = contextFold.beginDecision({ checkpoint: "step", agentRuntime, sessionId });
		decision.measure(tokensBefore);
		try {
			deps.session.appendEntry(entry);
			deps.session.flushAppends?.();
		} catch (error) {
			// A write may reach the ledger before its caller throws: the checkpoint id decides, as it does for a summary.
			if (!ledgerHoldsCheckpoint(deps.readSessionEntries(), entry.turnId)) {
				decision.stage({ stage: "step_checkpoint", outcome: "failed", reason: "error" });
				deps.bus?.emit("compaction.ended", {
					trigger: "step",
					at: Date.now(),
					outcome: "failed",
					durationMs: Math.max(0, Math.round(performance.now() - stepStarted)),
				});
				decision.close();
				throw error;
			}
		}
		decision.stage({ stage: "step_checkpoint", outcome: "committed", reason: "step_boundary", recordId: entry.turnId });
		try {
			// The entry carries no memory receipt, so nothing waits on a durable session checkpoint before memory hears of it.
			if (deps.memoryCommitBridge) shared.late.notifyMemoryCommit(entry.turnId, "summary", "summarized");
			const published = await contextFold.publishCheckpoint({
				checkpointId: entry.turnId,
				kind: "step",
				agentRuntime,
				before,
				threshold,
				tokensBefore,
				pendingUserText: undefined,
				trigger: "step",
				sessionId,
			});
			decision.committed({ tokensBefore: published.tokensBefore, tokensAfter: published.tokensAfter });
			// Ended last: its subscriber restarts the cache comparison for the new context generation.
			deps.bus?.emit("compaction.ended", {
				trigger: "step",
				at: Date.now(),
				outcome: "completed",
				durationMs: Math.max(0, Math.round(performance.now() - stepStarted)),
			});
		} finally {
			decision.close();
		}
		refreshLiveBudget();
		return true;
	};
	return { contextFold, refreshAgentMessagesFromSession, runAutoCompact, runStepCheckpoint };
}
