// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MiddlewareHookInput } from "../../middleware/types.js";
import {
	type MemoryCommitScope,
	MemoryCommitState,
	type MemoryCommitVerdict,
	type MemoryContentStamp,
	type MemoryRestorationOffer,
	type SuccessfulMemoryContextCommit,
} from "../commit-state.js";
import type { MemoryRestorationInput } from "../restoration.js";
import { settleDeliveries } from "./deliveries.js";
import { type InterventionScope, interventionSettings, noTokens, resetScopeFields } from "./scope.js";
import { emitTelemetry } from "./telemetry.js";

export function captureMemoryAuthority(
	scope: InterventionScope,
): { scope: MemoryCommitScope; stamp: MemoryContentStamp } | null {
	return scope.commitScope && scope.commitState
		? { scope: { ...scope.commitScope }, stamp: scope.commitState.capture() }
		: null;
}

export function bindCommitScope(scope: InterventionScope, next: MemoryCommitScope): void {
	scope.commitBridgeEnabled = true;
	if (
		scope.commitScope?.sessionId === next.sessionId &&
		scope.commitScope.branchAnchorTurnId === next.branchAnchorTurnId &&
		scope.commitState
	)
		return;
	if (scope.commitState) reset(scope);
	scope.commitScope = { ...next };
	scope.commitState = new MemoryCommitState(next, scope.generation);
	scope.observedSessionId = next.sessionId;
	scope.stepContext = { sessionId: next.sessionId, agent: { role: "memory", id: next.sessionId } };
}

export function notifyContextCommitted(
	scope: InterventionScope,
	input: SuccessfulMemoryContextCommit,
): MemoryCommitVerdict | undefined {
	return scope.commitState?.notifyContextCommitted(input, scope.generation);
}

export function prepareRestoration(
	scope: InterventionScope,
	currentState: MemoryRestorationInput["currentState"],
	maxTokens: number,
): MemoryRestorationOffer | null {
	if (!scope.commitScope || !interventionSettings(scope).enabled) return null;
	const staleProceduralIds = new Set<string>();
	for (const failure of scope.failures.values()) {
		if (failure.lastStep <= scope.lastWorkspaceChangeStep) staleProceduralIds.add(failure.entryId);
	}
	return (
		scope.commitState?.prepareRestoration({
			scope: scope.commitScope,
			generation: scope.generation,
			bank: scope.deps.bank.snapshot(),
			currentState,
			maxTokens: Math.min(maxTokens, interventionSettings(scope).maxTokens),
			staleProceduralIds,
		}) ?? null
	);
}

export function canAcknowledgeRestoration(scope: InterventionScope, offer: MemoryRestorationOffer): boolean {
	return (
		!!scope.commitScope && !!scope.commitState?.canAcknowledgeRestoration(offer, scope.commitScope, scope.generation)
	);
}

export function acknowledgeRestoration(scope: InterventionScope, offer: MemoryRestorationOffer): boolean {
	if (!scope.commitScope || !scope.commitState?.acknowledgeRestoration(offer, scope.commitScope, scope.generation))
		return false;
	scope.deps.bank.recordInjection(offer.citedEntryIds);
	return true;
}

export function releaseRestoration(scope: InterventionScope, offer: MemoryRestorationOffer): boolean {
	return !!scope.commitScope && !!scope.commitState?.releaseRestoration(offer, scope.commitScope, scope.generation);
}

export function dispose(scope: InterventionScope): void {
	scope.disposed = true;
	reset(scope);
}

export function observeSession(scope: InterventionScope, input: MiddlewareHookInput): void {
	if (input.sessionId !== undefined) {
		if (scope.observedSessionId !== undefined && scope.observedSessionId !== input.sessionId) reset(scope);
		scope.observedSessionId = input.sessionId;
	}
	const sessionId = input.sessionId ?? (input.runId === undefined ? scope.observedSessionId : undefined);
	if (sessionId === undefined && input.runId === undefined) return;
	const owner =
		sessionId !== undefined
			? { sessionId, ...(input.runId === undefined ? {} : { runId: input.runId }) }
			: { sessionId: null, runId: input.runId as string };
	const sameOwner = scope.stepContext?.sessionId === owner.sessionId && scope.stepContext?.runId === owner.runId;
	const turnId = input.turnId ?? (sameOwner ? scope.stepContext?.turnId : undefined);
	scope.stepContext = {
		...owner,
		agent: { role: "memory", id: owner.sessionId ?? (input.runId as string) },
		...(turnId === undefined ? {} : { turnId }),
	};
}

export function cancelStoppedTurn(scope: InterventionScope): void {
	const { deps } = scope;
	if (!scope.promptedStepInFlight && scope.pendingTriggers.size === 0 && scope.toolStep <= scope.lastTurnEndStep) {
		// Nothing of this registration's is pending, so no generation bump or telemetry row;
		// the owner still drops its own in-flight content work.
		deps.onContentCancelled?.();
		return;
	}
	const tier = scope.promptedStepInFlight ? scope.promptedStepTier : "rules";
	// Retain completed bank entries, but revoke pending content and delivery
	// authority. Late provider usage still belongs to its captured origin.
	scope.generation += 1;
	scope.pendingOffers.clear();
	scope.offeredLessons.clear();
	scope.commitState?.cancel(scope.generation);
	deps.onContentCancelled?.();
	scope.generationController.abort();
	scope.generationController = new AbortController();
	scope.promptedStepInFlight = false;
	scope.outstandingStep = Promise.resolve();
	scope.pendingTriggers.clear();
	scope.toolsSinceMemoryStep = 0;
	scope.consecutiveErrors = 0;
	scope.lastTurnEndStep = scope.toolStep;
	scope.rulesInjectedSincePromptedStep = false;
	scope.annotatedSinceTurnEnd = false;
	scope.lastDecision = "silent";
	emitTelemetry(scope, ["turn_end"], tier, "silent", "scope_changed", 0, noTokens, noTokens, process.hrtime.bigint());
}

export function reset(scope: InterventionScope): void {
	const { deps } = scope;
	scope.pendingOffers.clear();
	scope.submittedContents.clear();
	scope.offeredLessons.clear();
	scope.sectionCarries = () => false;
	try {
		const lessons = deps.bank.snapshot().knowledge.filter((entry) => entry.durable === true);
		if (lessons.length > 0) deps.onScopeEnd?.({ sessionId: scope.observedSessionId, lessons });
	} catch {
		// Same contract as onInjectedEntries: the store's failure is not the session's.
	}
	settleDeliveries(scope, true);
	scope.commitState?.dispose();
	scope.commitState = null;
	scope.commitScope = null;
	scope.generation += 1;
	scope.generationController.abort();
	scope.generationController = new AbortController();
	deps.bank.clear();
	scope.pending.clear();
	scope.turnLog.length = 0;
	scope.succeededCommands.clear();
	scope.succeededSegments.clear();
	scope.unpassedVerifyChecks.clear();
	scope.observedReads.clear();
	scope.failedForFix.clear();
	scope.shownReads.clear();
	scope.trajectory.length = 0;
	scope.failures.clear();
	scope.pendingTriggers.clear();
	scope.activity.length = 0;
	scope.annotatedThisTurn.clear();
	scope.durableWatch.clear();
	scope.deliveredLessons.clear();
	resetScopeFields(scope);
	scope.telemetryBankSnapshot = deps.bank.snapshot();
}
