// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure live-fact ordering over an operator's usable worker route chain.
 *
 * Keeps the operator's listed (or measured) order when the head has no proven live constraint, and promotes at most
 * one listed alternative to the front stably when the head is full, near quota, or exceeds an applicable cost bound.
 * Never invents models, drops targets, scores history, or touches I/O, clocks, caches, or mutable module state.
 */

import { LIVE_ROUTE_REASON_PREFIX, type RouteTarget } from "../../core/routes.js";

export interface LiveQuotaFact {
	readonly state: "clear" | "warning" | "denied";
	readonly usedPct?: number;
}

export interface LiveCostFact {
	readonly pricedBy: string;
	readonly estimateUsd: number;
	readonly budgetExempt: boolean;
}

export interface LiveTargetFacts {
	readonly capacity?: {
		readonly key: string;
		readonly limit: number;
		readonly occupied: number;
	} | null;
	readonly quota?: LiveQuotaFact | null;
	readonly cost?: LiveCostFact | null;
	/** True when an alternative is barred by an approved envelope, cooling breaker, or known incompatible requirement. */
	readonly ineligible?: boolean;
	/** Canonical wire model label when the RouteTarget omitted an explicit model name. */
	readonly modelLabel?: string | null;
}

export interface LiveOrderInput<T extends RouteTarget> {
	readonly targets: readonly T[];
	readonly facts: readonly (LiveTargetFacts | undefined)[];
	readonly remainingCostUsd?: number | null;
	readonly costLimitUsd?: number | null;
	readonly batchSize: number;
	readonly pinned?: boolean;
	readonly requirePriced?: boolean;
	readonly costBoundLabel?: string;
}

export interface LiveOrderResult<T extends RouteTarget> {
	targets: T[];
	changed: boolean;
	reasons: string[];
	singleModelHint: string | null;
}

interface TargetFlags {
	full: boolean;
	occupied: number;
	limit: number;
	quota: boolean;
	quotaState: "clear" | "warning" | "denied" | null;
	quotaUsedPct: number | null;
	expensive: boolean;
	exceedsCall: boolean;
	exceedsSession: boolean;
	knownPrice: boolean;
	estimateUsd: number | null;
	budgetExempt: boolean;
	ineligible: boolean;
}

const MAX_LABEL_CHARS = 64;

function finiteNonNegative(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function finitePositive(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function sanitizeLabel(raw: string): string {
	const cleaned = raw
		.replace(/[\p{Cc}|]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	if (cleaned.length <= MAX_LABEL_CHARS) return cleaned;
	return `${cleaned.slice(0, MAX_LABEL_CHARS - 3)}...`;
}

function targetLabel(target: RouteTarget, facts: LiveTargetFacts | undefined): string {
	const model = target.model ?? facts?.modelLabel ?? null;
	const thinking = target.thinkingLevel ? `:${target.thinkingLevel}` : "";
	return sanitizeLabel(`${target.connection}${model ? `/${model}` : ""}${thinking}`);
}

function evaluateFlags(
	facts: LiveTargetFacts | undefined,
	remainingCost: number | null,
	callCostLimit: number | null,
): TargetFlags {
	const cap = facts?.capacity;
	const limit = finitePositive(cap?.limit);
	const occupied = finiteNonNegative(cap?.occupied);
	const hasKey = typeof cap?.key === "string" && cap.key.length > 0;
	const full = hasKey && limit !== null && occupied !== null && occupied >= limit;

	const q = facts?.quota;
	const quotaState = q?.state === "clear" || q?.state === "warning" || q?.state === "denied" ? q.state : null;
	const quota = quotaState === "warning" || quotaState === "denied";
	const rawPct = finiteNonNegative(q?.usedPct);
	const quotaUsedPct = rawPct !== null && rawPct <= 100 ? rawPct : null;

	const cost = facts?.cost;
	const estimateUsd = finiteNonNegative(cost?.estimateUsd);
	const knownPrice = cost !== null && cost !== undefined && cost.pricedBy !== "none" && estimateUsd !== null;
	const budgetExempt = cost?.budgetExempt === true;
	const exceedsCall = knownPrice && callCostLimit !== null && estimateUsd > callCostLimit;
	const exceedsSession =
		knownPrice && !budgetExempt && remainingCost !== null && (remainingCost === 0 || estimateUsd > remainingCost);
	const expensive = exceedsCall || exceedsSession;

	return {
		full,
		occupied: occupied ?? 0,
		limit: limit ?? 0,
		quota,
		quotaState,
		quotaUsedPct,
		expensive,
		exceedsCall,
		exceedsSession,
		knownPrice,
		estimateUsd,
		budgetExempt,
		ineligible: facts?.ineligible === true,
	};
}

function hasPositiveCostFit(
	flags: TargetFlags,
	remainingCost: number | null,
	callCostLimit: number | null,
	requirePriced: boolean,
): boolean {
	if (requirePriced && !flags.knownPrice) return false;
	if (callCostLimit !== null) {
		if (!flags.knownPrice || flags.estimateUsd === null || flags.estimateUsd > callCostLimit) return false;
	}
	if (remainingCost !== null) {
		if (flags.budgetExempt) return true;
		if (!flags.knownPrice || flags.estimateUsd === null || remainingCost <= 0 || flags.estimateUsd > remainingCost)
			return false;
	}
	return true;
}

function singleModelHint(facts: LiveTargetFacts | undefined, batchSize: number): string | null {
	const clauses: string[] = [];
	const cap = facts?.capacity;
	const limit = finitePositive(cap?.limit);
	const occupied = finiteNonNegative(cap?.occupied);
	const hasKey = typeof cap?.key === "string" && cap.key.length > 0;
	const isFull = hasKey && limit !== null && occupied !== null && occupied >= limit;
	const isOneSlot = hasKey && limit === 1;
	const width = Number.isInteger(batchSize) && batchSize > 1 ? batchSize : 1;

	if (isFull && isOneSlot) {
		clauses.push(
			width > 1
				? `${width} tasks share one slot; endpoint full (${occupied}/${limit}); collect outstanding work before adding more`
				: `one slot, endpoint full (${occupied}/${limit}); parallel tasks queue, collect outstanding work before adding more`,
		);
	} else if (isFull) {
		clauses.push(`endpoint full (${occupied}/${limit}); collect outstanding work before adding more`);
	} else if (isOneSlot) {
		clauses.push(
			width > 1
				? `${width} tasks share one slot; parallel tasks queue. Combine related survey work`
				: "one slot; parallel tasks queue. Combine related survey work",
		);
	}

	const q = facts?.quota;
	if (q?.state === "denied") {
		clauses.push("quota denied; avoid optional fan-out");
	} else if (q?.state === "warning") {
		const rawPct = finiteNonNegative(q.usedPct);
		const pctText = rawPct !== null && rawPct <= 100 ? ` (${Math.round(rawPct)}%)` : "";
		clauses.push(`quota near limit${pctText}; avoid optional fan-out`);
	}

	return clauses.length === 0 ? null : clauses.join("; ");
}

function formatLiveReason<T extends RouteTarget>(
	winner: T,
	winnerFacts: LiveTargetFacts | undefined,
	head: T,
	headFacts: LiveTargetFacts | undefined,
	headFlags: TargetFlags,
	constrainedSkipped: number,
	costBoundLabel: string | undefined,
): string {
	const clauses: string[] = [];
	if (headFlags.full) clauses.push(`endpoint full (${headFlags.occupied}/${headFlags.limit})`);
	if (headFlags.quota) {
		if (headFlags.quotaState === "denied") clauses.push("quota denied");
		else if (headFlags.quotaUsedPct !== null) clauses.push(`quota near limit (${Math.round(headFlags.quotaUsedPct)}%)`);
		else clauses.push("quota near limit");
	}
	if (headFlags.expensive) {
		const custom = costBoundLabel ? sanitizeLabel(costBoundLabel) : "";
		if (custom.length > 0) clauses.push(`estimate exceeds ${custom}`);
		else if (headFlags.exceedsCall && headFlags.exceedsSession)
			clauses.push("estimate exceeds call and remaining limits");
		else if (headFlags.exceedsCall) clauses.push("estimate exceeds call limit");
		else clauses.push("estimate exceeds remaining limit");
	}
	if (constrainedSkipped === 1) clauses.push("1 alternative constrained");
	else if (constrainedSkipped > 1) clauses.push(`${constrainedSkipped} alternatives constrained`);
	const winnerLabel = targetLabel(winner, winnerFacts);
	const headLabel = targetLabel(head, headFacts);
	return `${LIVE_ROUTE_REASON_PREFIX}chose ${winnerLabel} over ${headLabel}: ${clauses.join("; ")}`;
}

/**
 * Promote at most one listed alternative to index 0 when the first target has a proven live constraint (full
 * endpoint, near/denied quota, or cost exceeding an applicable bound) and a later alternative is free of flags.
 */
export function reorderTargetsByLiveFacts<T extends RouteTarget>(input: LiveOrderInput<T>): LiveOrderResult<T> {
	const count = input.targets.length;
	if (count === 0) return { targets: [], changed: false, reasons: [], singleModelHint: null };
	if (input.facts.length !== count) {
		return { targets: [...input.targets], changed: false, reasons: [], singleModelHint: null };
	}
	if (count === 1) {
		return {
			targets: [...input.targets],
			changed: false,
			reasons: [],
			singleModelHint: input.pinned === true ? null : singleModelHint(input.facts[0], input.batchSize),
		};
	}
	if (input.pinned === true) {
		return { targets: [...input.targets], changed: false, reasons: [], singleModelHint: null };
	}

	const remainingCost = finiteNonNegative(input.remainingCostUsd);
	const callCostLimit = finiteNonNegative(input.costLimitUsd);
	const requirePriced = input.requirePriced === true;
	const flags = input.targets.map((_, index) => evaluateFlags(input.facts[index], remainingCost, callCostLimit));
	const headFlags = flags[0] as TargetFlags;
	if (!headFlags.full && !headFlags.quota && !headFlags.expensive) {
		return { targets: [...input.targets], changed: false, reasons: [], singleModelHint: null };
	}

	let winnerIndex = -1;
	let constrainedSkipped = 0;
	for (let index = 1; index < count; index += 1) {
		const candidateFlags = flags[index] as TargetFlags;
		if (candidateFlags.ineligible || candidateFlags.full || candidateFlags.quota || candidateFlags.expensive) {
			constrainedSkipped += 1;
			continue;
		}
		if (headFlags.expensive && !hasPositiveCostFit(candidateFlags, remainingCost, callCostLimit, requirePriced)) {
			continue;
		}
		winnerIndex = index;
		break;
	}

	if (winnerIndex === -1) {
		return { targets: [...input.targets], changed: false, reasons: [], singleModelHint: null };
	}

	const winner = input.targets[winnerIndex] as T;
	const head = input.targets[0] as T;
	const reordered: T[] = [winner, ...input.targets.slice(0, winnerIndex), ...input.targets.slice(winnerIndex + 1)];
	return {
		targets: reordered,
		changed: true,
		reasons: [
			formatLiveReason(
				winner,
				input.facts[winnerIndex],
				head,
				input.facts[0],
				headFlags,
				constrainedSkipped,
				input.costBoundLabel,
			),
		],
		singleModelHint: null,
	};
}
