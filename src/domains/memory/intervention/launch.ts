// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MiddlewareHookEvaluationContext } from "../../middleware/runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../../middleware/types.js";
import type { TaskMemoryPolicyReason } from "../task-memory-policy.js";
import { cancelStoppedTurn, observeSession } from "./lifecycle.js";
import { captureContentGuard, offerCurrent } from "./offers.js";
import { runPromptedStep } from "./prompted-step.js";
import {
	budgetSkipped,
	type InterventionScope,
	interventionSettings,
	NO_EFFECTS,
	noTokens,
	YIELDED_REASONS,
} from "./scope.js";
import { emitTelemetry } from "./telemetry.js";
import type { MemoryStepLaunchOutcome } from "./types.js";

/** Reasons that mean the model tier cannot run right now; deterministic rules keep working. */
const UNAVAILABLE_REASONS: ReadonlySet<TaskMemoryPolicyReason> = new Set([
	"no_client",
	"client_error",
	"information_flow_blocked",
	"llm_timeout_backoff",
]);

/**
 * Kicks off the background memory step and returns immediately. The pi
 * agent does not go idle until every `agent_end` listener settles, so
 * awaiting a local memory model here would stall the visible turn for its
 * full latency. Small local models measure in tens of seconds, which is far
 * past any tolerable end-of-turn pause and past the policy timeout itself.
 * The reminder is delivered through `onDeferredReminder` instead, landing
 * at the next native tool-batch boundary or the next submitted turn.
 */
export async function evaluateAsync(
	scope: InterventionScope,
	input: MiddlewareHookInput,
	context?: MiddlewareHookEvaluationContext,
): Promise<ReadonlyArray<MiddlewareEffect>> {
	const { deps } = scope;
	observeSession(scope, input);
	if (input.hook === "turn_end" && input.metadata?.stopReason === "aborted") {
		cancelStoppedTurn(scope);
		return NO_EFFECTS;
	}
	const boundaryHook =
		input.hook === "turn_end" || (input.hook === "after_tool" && input.metadata?.stage === "tool_batch_end");
	if (scope.disposed || !interventionSettings(scope).enabled || !boundaryHook || scope.pendingTriggers.size === 0)
		return NO_EFFECTS;
	const boundary = input.turnId ?? input.metadata?.userTurnId?.toString() ?? `tool-step:${scope.toolStep}`;
	if (boundary === scope.lastPromptedBoundary) return NO_EFFECTS;
	// Without a next turn a step launched at the turn's end has no request to ride, so a headless run starts none
	// there; mid-turn its reminder still rides the run's next request, as it does on every other surface. One row
	// rather than none, so a headless operator reading the log sees why the tier did not run.
	if (deps.deliversDeferredReminders === false && input.hook === "turn_end") {
		emitTelemetry(
			scope,
			[...scope.pendingTriggers],
			"rules",
			"silent",
			"no_consumer",
			0,
			noTokens,
			noTokens,
			process.hrtime.bigint(),
		);
		scope.pendingTriggers.clear();
		return NO_EFFECTS;
	}
	if (deps.deferBoundaryPolicy?.()) return NO_EFFECTS;
	// A step slower than the turns that trigger it must not queue: dropping
	// this boundary keeps at most one background call alive per session. The
	// drop is recorded, because a starved cadence and a quiet one are
	// otherwise indistinguishable in the telemetry log. Triggers stay pending
	// so the next free boundary still runs for them.
	if (scope.promptedStepInFlight) {
		emitTelemetry(
			scope,
			[...scope.pendingTriggers],
			scope.promptedStepTier,
			"dropped",
			"step_in_flight",
			0,
			noTokens,
			noTokens,
			process.hrtime.bigint(),
		);
		return NO_EFFECTS;
	}
	if (scope.lastLaunchYielded && endpointStillBusy(scope)) return NO_EFFECTS;
	if (scope.lastLaunchUnavailable && input.hook !== "turn_end") return NO_EFFECTS;
	scope.lastPromptedBoundary = boundary;
	// The rules tier may already have spoken for this boundary, either as a
	// turn_end reminder in prior effects or as a mid-turn tool annotation.
	const priorRulesReminder =
		context?.priorEffects.some((effect) => effect.kind === "inject_reminder" && effect.message.startsWith("Memory:")) ??
		false;
	void launchPromptedStep(scope, priorRulesReminder);
	return NO_EFFECTS;
}

export function pendingWork(scope: InterventionScope): boolean {
	if (scope.disposed || !interventionSettings(scope).enabled) return false;
	return scope.pendingTriggers.size > 0;
}

export function owesBoundaryStep(scope: InterventionScope): boolean {
	return (
		!scope.disposed &&
		interventionSettings(scope).enabled &&
		scope.deps.deliversDeferredReminders !== false &&
		!scope.promptedStepInFlight &&
		!scope.lastLaunchUnavailable &&
		!scope.lastLaunchSkipped &&
		scope.pendingTriggers.size > 0
	);
}

export async function runIdleStep(scope: InterventionScope): Promise<MemoryStepLaunchOutcome> {
	if (scope.disposed || !interventionSettings(scope).enabled || scope.promptedStepInFlight) return "none";
	if (scope.deps.deliversDeferredReminders === false || scope.pendingTriggers.size === 0) return "none";
	if (scope.lastLaunchSkipped) return "skipped";
	if (scope.lastLaunchYielded && endpointStillBusy(scope)) return "yielded";
	scope.lastPromptedBoundary = `idle:${scope.toolStep}`;
	return launchPromptedStep(scope, false);
}

export function signalLoop(scope: InterventionScope): void {
	if (!scope.disposed && interventionSettings(scope).enabled && interventionSettings(scope).surfaces.correct === "model")
		scope.pendingTriggers.add("loop_signal");
}

/**
 * Start one detached step for every pending trigger. A step that yielded to
 * endpoint occupancy puts its triggers back, so the work resumes at the next
 * boundary or idle wake instead of being lost with the boundary that
 * started it.
 */
function launchPromptedStep(scope: InterventionScope, priorRulesReminder: boolean): Promise<MemoryStepLaunchOutcome> {
	const { deps } = scope;
	const triggers = [...scope.pendingTriggers];
	scope.pendingTriggers.clear();
	const priorToolsSinceMemoryStep = scope.toolsSinceMemoryStep;
	scope.toolsSinceMemoryStep = 0;
	scope.consecutiveErrors = 0;
	const rulesAlreadySpoke = scope.rulesInjectedSincePromptedStep || priorRulesReminder;
	scope.rulesInjectedSincePromptedStep = false;
	const stepGeneration = scope.generation;
	const contentCurrent = captureContentGuard(scope);
	scope.promptedStepInFlight = true;
	notifyStepActivity(scope);
	let outcome: MemoryStepLaunchOutcome = "none";
	const settled = runPromptedStep(scope, {
		deterministicTrigger: triggers.some((trigger) => trigger !== "interval"),
		suppressIntervention: rulesAlreadySpoke,
		triggerReasons: triggers,
	})
		.then((result) => {
			if (!contentCurrent()) return;
			if (budgetSkipped(result.reason)) {
				// Nothing was reviewed. The triggers and the interval count do not come back, so the cadence decides
				// again instead of every tool step.
				scope.lastLaunchYielded = false;
				scope.lastLaunchUnavailable = false;
				scope.lastLaunchSkipped = true;
				outcome = "skipped";
				return;
			}
			scope.lastLaunchSkipped = false;
			const yielded = YIELDED_REASONS.has(result.reason);
			const unavailable = UNAVAILABLE_REASONS.has(result.reason);
			if (yielded || unavailable) {
				// Nothing was reviewed: restore the work the step claimed so a later
				// step reviews it. A yielded step retries once the endpoint has room;
				// an unavailable one parks until a turn end or recovery wake.
				for (const trigger of triggers) scope.pendingTriggers.add(trigger);
				scope.toolsSinceMemoryStep += priorToolsSinceMemoryStep;
				scope.lastPromptedBoundary = null;
				scope.lastLaunchYielded = yielded;
				scope.lastLaunchUnavailable = unavailable;
				outcome = yielded ? "yielded" : "unavailable";
				return;
			}
			scope.lastLaunchYielded = false;
			scope.lastLaunchUnavailable = false;
			outcome = "ran";
			// A rules-only reminder can win the visible boundary while the optional
			// background route resolves to null. Preserve the operator-visible
			// injected outcome instead of overwriting it with that no-client silence.
			if (rulesAlreadySpoke && result.decision === "silent") scope.lastDecision = "injected";
			const offer = result.offer;
			if (result.reminder === null || offer === undefined) return;
			deps.onDeferredReminder?.(offer.content, () => contentCurrent() && offerCurrent(scope, offer));
		})
		.catch(() => {
			// runPromptedStep already resolves failures to silence; this only
			// covers a throwing delivery sink, which must not surface anywhere.
		})
		.finally(() => {
			if (stepGeneration === scope.generation) scope.promptedStepInFlight = false;
			notifyStepActivity(scope);
		});
	scope.outstandingStep = settled;
	return settled.then(() => outcome);
}

function endpointStillBusy(scope: InterventionScope): boolean {
	try {
		return scope.deps.backgroundEndpointBusy?.() === true;
	} catch {
		// Unreadable occupancy fails closed: stay yielded rather than pile on.
		return true;
	}
}

function notifyStepActivity(scope: InterventionScope): void {
	try {
		scope.deps.onStepActivity?.();
	} catch {
		// Status refresh is observability; it never steers a step.
	}
}
