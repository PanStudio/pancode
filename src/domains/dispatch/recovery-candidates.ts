// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure failover-envelope admission for one recovery attempt. */

import type { RetryDecision } from "./failure-classification.js";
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
 * The failover mode that governs a request's retries. A multi-target route chain or multi-host list runs in
 * `automatic` mode; a single explicit pin runs in `none` mode unless the caller sealed `approved`.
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

export function selectApprovedRecoveryCandidates(input: {
	current: DispatchFailoverCandidate;
	allowed: ReadonlyArray<DispatchFailoverCandidate>;
	decision: RetryDecision;
}): DispatchFailoverCandidate[] {
	if (!input.allowed.some((candidate) => sameFailoverCandidate(candidate, input.current))) {
		throw new Error("dispatch: approved failover envelope does not contain the current route");
	}
	if (input.decision.excludedRouteParts.every((part) => part === "runtime")) return [{ ...input.current }];
	const candidates = input.allowed.filter((candidate) => {
		if (sameFailoverCandidate(candidate, input.current)) return false;
		if (candidate.agentId !== input.current.agentId) return false;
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
