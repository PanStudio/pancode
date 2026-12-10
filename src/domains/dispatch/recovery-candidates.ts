// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure failover-envelope admission for one recovery attempt. */

import type { RetryDecision } from "./failure-classification.js";
import {
	type ApprovedAssignmentRoute,
	approvedRouteCandidates,
	assertApprovedRecoveryCapability,
} from "./route-approval.js";
import type { RouteCandidate } from "./route-decision.js";
import type { DispatchFailoverCandidate, DispatchFailoverMode } from "./validation.js";

export function sameFailoverCandidate(left: DispatchFailoverCandidate, right: DispatchFailoverCandidate): boolean {
	return (
		left.agentId === right.agentId &&
		left.connection === right.connection &&
		left.model === right.model &&
		left.host === right.host
	);
}

export function retryDecisionWithinFailover(decision: RetryDecision, failover: DispatchFailoverMode): RetryDecision {
	if (failover !== "none") return decision;
	// A pinned route keeps its host, and a host that does not read the spec's
	// version refuses every retry the same way, so the first refusal is final.
	if (decision.retry && decision.excludedRouteParts.includes("host") && decision.reasonCode === "retry-host-version") {
		return { retry: false, excludedRouteParts: [], qualityEscalation: null, reasonCode: "non-retryable-host-version" };
	}
	return { ...decision, excludedRouteParts: [], qualityEscalation: null };
}

/**
 * The failover mode that actually governs a request's retries.
 *
 * `RoutingFailover` on the receipt's `routingIntent` has two values and
 * defaults to `none` for every request, while this axis has three and answers
 * `automatic` for an unpinned one. An unpinned run therefore sealed a receipt
 * reading `failover: "none"` while its retries were free to exclude the failed
 * route part, which made a sealed route and a drifting one indistinguishable in
 * evidence. The receipt records this answer as well.
 *
 * This is the reading the retry path already used; extracting it changes no
 * route selection.
 */
export function effectiveFailoverMode(req: {
	failover?: DispatchFailoverMode;
	host?: string;
	hosts?: ReadonlyArray<string>;
	connection?: string;
	route?: string | ReadonlyArray<string>;
}): DispatchFailoverMode {
	if (req.failover !== undefined) return req.failover;
	if ((Array.isArray(req.route) && req.route.length > 1) || (req.hosts !== undefined && req.hosts.length > 1)) {
		return "automatic";
	}
	return req.host !== undefined || req.connection !== undefined || req.route !== undefined ? "none" : "automatic";
}

export function approvedEnvelopeRejection(approval: ApprovedAssignmentRoute, candidate: RouteCandidate): string | null {
	try {
		assertApprovedRecoveryCapability(approval, candidate);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

export function selectApprovedRecoveryCandidates(input: {
	current: DispatchFailoverCandidate;
	allowed: ReadonlyArray<DispatchFailoverCandidate>;
	approval: ApprovedAssignmentRoute | null;
	decision: RetryDecision;
}): DispatchFailoverCandidate[] {
	if (!input.allowed.some((candidate) => sameFailoverCandidate(candidate, input.current))) {
		throw new Error("dispatch: approved failover envelope does not contain the current route");
	}
	const active = input.approval === null ? [] : approvedRouteCandidates(input.approval);
	if (input.approval !== null) {
		if (!active.some((candidate) => sameFailoverCandidate(candidate, input.current))) {
			throw new Error("dispatch: active approval does not contain the current route");
		}
		if (input.allowed.some((candidate) => !active.some((approved) => sameFailoverCandidate(approved, candidate)))) {
			throw new Error("dispatch: failover envelope exceeds the active route approval");
		}
	}
	if (input.decision.excludedRouteParts.every((part) => part === "runtime")) return [{ ...input.current }];
	const canChangeAgent =
		input.decision.qualityEscalation?.kind === "model-quality" &&
		input.decision.qualityEscalation.allowAgentChange &&
		input.approval !== null;
	const candidates = input.allowed.filter((candidate) => {
		if (sameFailoverCandidate(candidate, input.current)) return false;
		if (
			candidate.agentId !== input.current.agentId &&
			(!canChangeAgent || !active.some((entry) => sameFailoverCandidate(entry, candidate)))
		)
			return false;
		return input.decision.excludedRouteParts.some((part) => {
			if (part === "agent") return candidate.agentId !== input.current.agentId;
			if (part === "connection") return candidate.connection !== input.current.connection;
			if (part === "model") return candidate.model !== input.current.model;
			if (part === "host") return candidate.host !== input.current.host;
			return false;
		});
	});
	if (candidates.length === 0) throw new Error("dispatch: approved failover envelope has no eligible next candidate");
	return candidates.map((candidate) => ({ ...candidate }));
}
