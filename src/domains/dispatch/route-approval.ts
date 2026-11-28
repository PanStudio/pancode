// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Strict plan-time authority for one actively routed assignment. */

import { isRecord } from "../../core/type-guards.js";
import { isExecutionRole } from "./execution-role.js";
import { isRouteDecisionAgentSelection, type RouteDecisionV1, sameRouteIdentity } from "./route-decision.js";
import { ROUTE_POLICY_VERSION } from "./route-policy.js";
import type { DispatchFailoverCandidate } from "./validation.js";

const APPROVED_ASSIGNMENT_ROUTE_VERSION = 1;

export interface ApprovedAssignmentRoute {
	version: 1;
	/** The same resolver artifact later sealed on every attempt receipt. */
	decision: RouteDecisionV1;
	/** Aggregate ceiling for the root attempt and every permitted retry. */
	totalCostUpperBoundUsd: number;
	/** Explicit assignment-wide duration; null means no elapsed deadline. */
	deadlineMs: number | null;
	/** Root attempt included. */
	maxAttempts: number;
}

function routeCandidate(value: unknown): boolean {
	if (!isRecord(value) || !isExecutionRole(value.executionRole)) return false;
	return [
		"agentId",
		"specFingerprint",
		"connectionId",
		"modelId",
		"runtimeId",
		"nodeId",
		"toolSignature",
		"promptCompositionHash",
		"endpointIdentityHash",
		"settingsFingerprint",
	].every((field) => typeof value[field] === "string" && value[field].length > 0);
}

export function isApprovedAssignmentRoute(value: unknown): value is ApprovedAssignmentRoute {
	if (!isRecord(value) || value.version !== APPROVED_ASSIGNMENT_ROUTE_VERSION || !isRecord(value.decision)) return false;
	const decision = value.decision;
	if (
		decision.mode !== "active" ||
		!routeCandidate(decision.selected) ||
		!routeCandidate(decision.executedRoute) ||
		!Array.isArray(decision.approvedFallbacks) ||
		!decision.approvedFallbacks.every(routeCandidate) ||
		!isRouteDecisionAgentSelection(decision.agentSelection) ||
		!Array.isArray(decision.candidateEvaluations) ||
		!decision.candidateEvaluations.every(
			(evaluation) =>
				isRecord(evaluation) &&
				routeCandidate(evaluation.candidate) &&
				isRecord(evaluation.activeReadiness) &&
				typeof evaluation.activeReadiness.ready === "boolean" &&
				Array.isArray(evaluation.activeReadiness.gaps) &&
				evaluation.activeReadiness.gaps.every((gap) => typeof gap === "string") &&
				Number.isInteger(evaluation.activeReadiness.labelsNeeded),
		) ||
		decision.policyVersion !== ROUTE_POLICY_VERSION ||
		typeof decision.decisionHash !== "string" ||
		!/^[0-9a-f]{64}$/u.test(decision.decisionHash)
	) {
		return false;
	}
	try {
		assertApprovedAssignmentRoute(value as unknown as ApprovedAssignmentRoute);
		return true;
	} catch {
		return false;
	}
}

export function assertApprovedAssignmentRoute(value: ApprovedAssignmentRoute): void {
	if (value.version !== APPROVED_ASSIGNMENT_ROUTE_VERSION) {
		throw new Error("dispatch: unsupported active route approval version");
	}
	if (value.decision.policyVersion !== ROUTE_POLICY_VERSION) {
		throw new Error("dispatch: active route approval uses an unsupported route policy");
	}
	if (!isRouteDecisionAgentSelection(value.decision.agentSelection)) {
		throw new Error("dispatch: active route approval has invalid agent-selection evidence");
	}
	if (value.decision.mode !== "active" || !sameRouteIdentity(value.decision.selected, value.decision.executedRoute)) {
		throw new Error("dispatch: active route approval must seal one selected and executed identity");
	}
	const agentSelection = value.decision.agentSelection;
	if (agentSelection.activation !== "active") {
		throw new Error("dispatch: active route approval has non-active agent selection evidence");
	}
	if (
		agentSelection.request === "explicit" &&
		[value.decision.selected, ...value.decision.approvedFallbacks].some(
			(candidate) => candidate.agentId !== agentSelection.baselineAgentId,
		)
	) {
		throw new Error("dispatch: explicit route approval cannot authorize another agent");
	}
	if (value.decision.selected.agentId !== agentSelection.baselineAgentId) {
		const transition = agentSelection.authorityTransition;
		if (
			agentSelection.request !== "auto" ||
			transition === null ||
			transition.from !== agentSelection.baselineAgentId ||
			transition.to !== value.decision.selected.agentId
		)
			throw new Error("dispatch: active agent transition is not explained by the approved decision");
	}
	for (const candidate of [value.decision.selected, ...value.decision.approvedFallbacks]) {
		const evaluation = value.decision.candidateEvaluations.find((entry) => sameRouteIdentity(entry.candidate, candidate));
		if (evaluation === undefined || evaluation.rejection !== null || !evaluation.activeReadiness.ready) {
			throw new Error("dispatch: active route approval contains a rejected or readiness-ineligible route");
		}
		const agentEvaluation = agentSelection.evaluations.find(
			(entry) =>
				entry.agentId === candidate.agentId &&
				entry.specFingerprint === candidate.specFingerprint &&
				entry.executionRole === candidate.executionRole,
		);
		if (agentEvaluation === undefined || agentEvaluation.rejections.length > 0) {
			throw new Error("dispatch: active route approval contains an agent rejected by hard filters");
		}
	}
	if (!Number.isFinite(value.totalCostUpperBoundUsd) || value.totalCostUpperBoundUsd < 0) {
		throw new Error("dispatch: active route approval total cost bound is invalid");
	}
	if (value.deadlineMs !== null && (!Number.isInteger(value.deadlineMs) || value.deadlineMs <= 0)) {
		throw new Error("dispatch: active route approval deadline is invalid");
	}
	if (!Number.isInteger(value.maxAttempts) || value.maxAttempts < 1) {
		throw new Error("dispatch: active route approval attempt bound is invalid");
	}
}

export function cloneApprovedAssignmentRoute(value: ApprovedAssignmentRoute): ApprovedAssignmentRoute {
	assertApprovedAssignmentRoute(value);
	return structuredClone(value);
}

export function approvedRouteCandidates(value: ApprovedAssignmentRoute): DispatchFailoverCandidate[] {
	assertApprovedAssignmentRoute(value);
	return [value.decision.selected, ...value.decision.approvedFallbacks].map(
		(candidate): DispatchFailoverCandidate => ({
			agentId: candidate.agentId,
			connection: candidate.connectionId,
			model: candidate.modelId,
			node: candidate.nodeId,
		}),
	);
}

/** Recheck every capability dimension that must survive a recovery-role prompt change. */
export function assertApprovedRecoveryCapability(
	approval: ApprovedAssignmentRoute,
	actual: RouteDecisionV1["selected"],
): void {
	assertApprovedAssignmentRoute(approval);
	const approved = [approval.decision.selected, ...approval.decision.approvedFallbacks].find(
		(candidate) =>
			candidate.agentId === actual.agentId &&
			candidate.connectionId === actual.connectionId &&
			candidate.modelId === actual.modelId &&
			candidate.runtimeId === actual.runtimeId &&
			candidate.nodeId === actual.nodeId,
	);
	if (
		approved === undefined ||
		approved.specFingerprint !== actual.specFingerprint ||
		approved.thinkingLevel !== actual.thinkingLevel ||
		approved.toolSignature !== actual.toolSignature ||
		approved.endpointIdentityHash !== actual.endpointIdentityHash ||
		approved.settingsFingerprint !== actual.settingsFingerprint
	) {
		throw new Error("dispatch: recovery route capability drifted outside the active approval");
	}
}
