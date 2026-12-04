// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { MIDDLEWARE_HOOKS } from "../../core/telemetry/session-vocabulary.js";
import { noteEvidence } from "./intervention/evidence.js";
import { evaluateAsync, owesBoundaryStep, pendingWork, runIdleStep, signalLoop } from "./intervention/launch.js";
import { offerLessonsForTask } from "./intervention/lessons.js";
import {
	acknowledgeRestoration,
	bindCommitScope,
	canAcknowledgeRestoration,
	captureMemoryAuthority,
	dispose,
	notifyContextCommitted,
	prepareRestoration,
	releaseRestoration,
	reset,
} from "./intervention/lifecycle.js";
import { acknowledgeSubmission, captureContentGuard, hasPendingOffers } from "./intervention/offers.js";
import { runPromptedStep } from "./intervention/prompted-step.js";
import { evaluate } from "./intervention/rules.js";
import { createInterventionScope } from "./intervention/scope.js";
import type { MemoryInterventionDeps, MemoryInterventionRegistration } from "./intervention/types.js";

const MEMORY_INTERVENTION_REGISTRATION_ID = "observer.memory-intervention";

/**
 * Rules-only proactive-memory policy. It observes bounded tool history and
 * emits only cited, advisory reminders through the existing visible channel.
 */
export function createMemoryInterventionRegistration(deps: MemoryInterventionDeps): MemoryInterventionRegistration {
	const scope = createInterventionScope(deps);

	return {
		captureMemoryAuthority: () => captureMemoryAuthority(scope),
		bindCommitScope: (next) => bindCommitScope(scope, next),
		notifyContextCommitted: (input) => notifyContextCommitted(scope, input),
		prepareRestoration: (currentState, maxTokens) => prepareRestoration(scope, currentState, maxTokens),
		canAcknowledgeRestoration: (offer) => canAcknowledgeRestoration(scope, offer),
		acknowledgeRestoration: (offer) => acknowledgeRestoration(scope, offer),
		releaseRestoration: (offer) => releaseRestoration(scope, offer),
		isContentCurrent: (content) => captureContentGuard(scope, content),
		hasPendingOffers: () => hasPendingOffers(scope),
		acknowledgeSubmission: (texts) => acknowledgeSubmission(scope, texts),
		offerLessonsForTask: (task, carried) => offerLessonsForTask(scope, task, carried),
		noteEvidence: (args) => noteEvidence(scope, args),
		sideArmCount: () => scope.armsInScope,
		reset: () => reset(scope),
		dispose: () => dispose(scope),
		id: MEMORY_INTERVENTION_REGISTRATION_ID,
		description: "maintain bounded task execution memory and selectively remind after repeated failures or compaction",
		hooks: MIDDLEWARE_HOOKS,
		evidence: "count:failure-recurrence@task-memory",
		evaluate: (input, context) => evaluate(scope, input, context),
		evaluateAsync: async (input, context) => evaluateAsync(scope, input, context),
		runPromptedStep: async (input) => runPromptedStep(scope, input),
		pendingWork: () => pendingWork(scope),
		owesBoundaryStep: () => owesBoundaryStep(scope),
		runIdleStep: async () => runIdleStep(scope),
		signalLoop: () => signalLoop(scope),
		lastDecision: () => scope.lastDecision,
		recentActivity: () => [...scope.activity],
		stepInFlight: () => scope.promptedStepInFlight,
		whenIdle: () => scope.outstandingStep,
	};
}
