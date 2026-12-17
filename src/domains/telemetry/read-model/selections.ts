// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FactGroup, FactMetric } from "../../../core/telemetry/dto-refs.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { FactSum } from "../../../core/telemetry/fact.js";
import { type FreeRuleAgreement, freeRuleAgreement, type Pricing } from "../../../core/telemetry/pricing.js";
import { addCallTotals, addGroup, type CallTotals, emptyCallTotals, emptyFactSum } from "../folds.js";
import {
	addShare,
	type CacheState,
	cacheBreaks,
	cacheState,
	coldKeys,
	emptyShare,
	isBreak,
	mergeShare,
	type ShareParts,
	shareOf,
} from "./cache-state.js";
import { attemptFact, attemptsSum, callSum, runSum, withGap } from "./metrics.js";
import {
	type Attempt,
	byAttemptId,
	byStart,
	type Edit,
	edit,
	invoked,
	modelKey,
	noPricing,
	type PricedBy,
	type Run,
	runConnectionKey,
	runGap,
	runModelKey,
} from "./primitives.js";

/** A fold over an ordered list that keeps the value before its last item, so the newest attempt settling refolds nothing. */
interface Fold<S> {
	value: S;
	/** The fold of every item but the last; null once a removal left it unknown. */
	previous: S | null;
	readonly empty: () => S;
	readonly add: (state: S, attempt: Attempt) => void;
	readonly copy: (state: S) => S;
}

function refold<S>(fold: Fold<S>, items: readonly Attempt[]): void {
	const state = fold.empty();
	const last = items.length - 1;
	for (let index = 0; index < last; index += 1) fold.add(state, items[index] as Attempt);
	if (last < 0) {
		fold.previous = null;
		fold.value = state;
		return;
	}
	fold.previous = fold.copy(state);
	fold.add(state, items[last] as Attempt);
	fold.value = state;
}

/** Values already handed to a DTO are never mutated: every step folds into a copy. */
function advance<S>(fold: Fold<S>, change: Edit, after: Attempt | undefined, items: readonly Attempt[]): void {
	if (change === "append" && after) {
		const next = fold.copy(fold.value);
		fold.add(next, after);
		fold.previous = fold.value;
		fold.value = next;
	} else if (change === "replace-last" && after && fold.previous) {
		const next = fold.copy(fold.previous);
		fold.add(next, after);
		fold.value = next;
	} else if (change === "drop-last" && fold.previous) {
		fold.value = fold.previous;
		fold.previous = null;
	} else refold(fold, items);
}

const copySum = (sum: FactSum): FactSum => ({ ...sum, coverage: { ...sum.coverage } });

function copyTotals(totals: CallTotals): CallTotals {
	return {
		...totals,
		usage: {
			input: copySum(totals.usage.input),
			output: copySum(totals.usage.output),
			cacheRead: copySum(totals.usage.cacheRead),
			cacheWrite: copySum(totals.usage.cacheWrite),
			cacheWrite1h: copySum(totals.usage.cacheWrite1h),
			reasoning: copySum(totals.usage.reasoning),
		},
		promptTokens: copySum(totals.promptTokens),
		totalTokens: copySum(totals.totalTokens),
		usd: copySum(totals.usd),
	};
}

/**
 * One selection's attempts and their sums, kept current as batches land. The call fold follows attemptId order and
 * per-attempt fact folds follow the read model's order, exactly as a cold fold of the same members would (#434).
 */
export interface SelectionState {
	readonly matches: (attempt: Attempt) => boolean;
	readonly members: Attempt[];
	readonly byId: Attempt[];
	readonly calls: Fold<CallTotals>;
	readonly facts: Map<FactMetric, Fold<FactSum>>;
	/** The cached share's parts, folded once a reader asks for them. */
	share: Fold<ShareParts> | null;
	/** Members per call id, for the distinct call count. */
	readonly callIds: Map<string, number>;
	/** Invoked members whose token total is unknown. */
	missing: number;
	/** Invoked members by what priced them. */
	readonly pricedBy: Record<PricedBy, number>;
	totals: CallTotals | null;
}

function tokensUnknown(attempt: Attempt): boolean {
	const totals = emptyCallTotals();
	addCallTotals(totals, attempt.settled);
	return totals.totalTokens.unknownCount > 0;
}

function tallyMember(selection: SelectionState, attempt: Attempt, sign: 1 | -1): void {
	const callId = attempt.started.callId;
	const members = (selection.callIds.get(callId) ?? 0) + sign;
	if (members > 0) selection.callIds.set(callId, members);
	else selection.callIds.delete(callId);
	if (invoked(attempt) && attempt.settled) {
		selection.pricedBy[attempt.settled.pricing.pricedBy] += sign;
		if (tokensUnknown(attempt)) selection.missing += sign;
	}
}

/** `members` must already be in the read model's order; the selection owns the array from here on. */
export function selectionState(members: Attempt[], matches: (attempt: Attempt) => boolean): SelectionState {
	const selection: SelectionState = {
		matches,
		members,
		byId: [...members].sort(byAttemptId),
		calls: {
			value: emptyCallTotals(),
			previous: null,
			empty: emptyCallTotals,
			add: (totals, attempt) => addCallTotals(totals, attempt.settled),
			copy: copyTotals,
		},
		facts: new Map(),
		share: null,
		callIds: new Map(),
		missing: 0,
		pricedBy: noPricing(),
		totals: null,
	};
	for (const attempt of members) tallyMember(selection, attempt, 1);
	refold(selection.calls, selection.byId);
	return selection;
}

export function updateSelection(
	selection: SelectionState,
	before: Attempt | undefined,
	after: Attempt | undefined,
): void {
	const leaving = before && selection.matches(before) ? before : undefined;
	const joining = after && selection.matches(after) ? after : undefined;
	if (!leaving && !joining) return;
	if (leaving) tallyMember(selection, leaving, -1);
	if (joining) tallyMember(selection, joining, 1);
	const started = edit(selection.members, byStart, leaving, joining);
	for (const fold of selection.facts.values()) advance(fold, started, joining, selection.members);
	if (selection.share) advance(selection.share, started, joining, selection.members);
	advance(selection.calls, edit(selection.byId, byAttemptId, leaving, joining), joining, selection.byId);
	selection.totals = null;
}

function selectionTotals(selection: SelectionState): CallTotals {
	selection.totals ??= { ...selection.calls.value, logicalCalls: selection.callIds.size };
	return selection.totals;
}

function selectionFacts(selection: SelectionState, metric: FactMetric): FactSum {
	let fold = selection.facts.get(metric);
	if (!fold) {
		fold = {
			value: emptyFactSum(),
			previous: null,
			empty: emptyFactSum,
			add: (sum, attempt) => addGroup(sum, [attemptFact(attempt, metric)]),
			copy: copySum,
		};
		refold(fold, selection.members);
		selection.facts.set(metric, fold);
	}
	return fold.value;
}

function selectionShare(selection: SelectionState): ShareParts {
	if (!selection.share) {
		selection.share = {
			value: emptyShare(),
			previous: null,
			empty: emptyShare,
			add: addShare,
			copy: (parts) => ({ ...parts }),
		};
		refold(selection.share, selection.members);
	}
	return selection.share.value;
}

/** A group's attempts; a cold group holds breaks only, so a call that hit its route's engine floor is in none. */
export function groupAttempts(
	attempts: readonly Attempt[],
	group: { by: FactGroup; key: string },
	cache?: CacheState,
	options?: { includeAllRoles?: boolean },
): Attempt[] {
	if (group.by !== "cold") return attempts.filter((attempt) => attemptInGroup(attempt, group));
	return cacheBreaks(cache ?? cacheState(attempts, options)).filter((attempt) => coldKeys(attempt).includes(group.key));
}

export function attemptInGroup(attempt: Attempt, group: { by: FactGroup; key: string }): boolean {
	const settled = attempt.settled;
	switch (group.by) {
		case "role":
			return attempt.agent.role === group.key;
		case "model":
			return modelKey(settled?.connection ?? attempt.started.connection) === group.key;
		case "connection":
			return (settled?.connection ?? attempt.started.connection).connectionId === group.key;
		case "session":
			return attempt.ctx?.sessionId === group.key;
		case "turn":
			return (attempt.ctx?.turnId ?? "-") === group.key;
		case "cause":
			return settled?.stop.failure === group.key;
		case "wait":
			return settled?.stages.admission?.waitedOn === group.key;
		case "cold":
			return isBreak(attempt) && coldKeys(attempt).includes(group.key);
		case "run":
		case "category":
		case "turns":
			return false;
	}
}

function runInGroup(run: Run, group: { by: FactGroup; key: string }): boolean {
	switch (group.by) {
		case "role":
			return group.key === "worker";
		case "model":
			return runModelKey(run) === group.key;
		case "connection":
			return runConnectionKey(run) === group.key;
		case "session":
			return run.sessionId === group.key;
		case "turn":
			return (run.turnId ?? "-") === group.key;
		case "run":
			return run.runId === group.key;
		default:
			return false;
	}
}

export interface Part {
	attempts?: Attempt[];
	/** The running fold `attempts` belong to, when the selection keeps one. */
	selection?: SelectionState;
	run?: Run;
	gap: number;
}

export interface Selection {
	parts: Part[];
	attempt?: Attempt;
	describe: string;
}

export function groupedRunParts(run: Run, group: { by: FactGroup; key: string } | undefined): Part[] {
	if (group && (group.by === "model" || group.by === "connection") && run.fold.source === "calls") {
		const attempts = run.attempts.filter((attempt) => attemptInGroup(attempt, group));
		return attempts.length || runGap(run) > 0 ? [{ attempts, gap: runGap(run) }] : [];
	}
	return !group || runInGroup(run, group) ? [{ run, gap: runGap(run) }] : [];
}

function selectionSum(selection: SelectionState, metric: FactMetric): FactSum {
	return callSum(
		() => selectionTotals(selection),
		metric,
		() => selection.missing,
		() => selectionFacts(selection, metric),
	);
}

/** A free price is a measured local zero; one priced contribution elsewhere makes the claim a dollar claim. */
export function allFree(parts: readonly Part[]): boolean {
	let any = false;
	for (const part of parts) {
		if (part.run) {
			if (!part.run.source.present) return false;
			if (part.run.fold.allKnownFree) any = true;
			else if (
				part.run.fold.usd.coverage.measured + part.run.fold.usd.coverage.estimated + part.run.fold.usd.unknownCount >
				0
			)
				return false;
		}
		if (part.selection) {
			const counts = part.selection.pricedBy;
			const free = counts.free;
			if (counts.provider + counts["connection-rates"] + counts.catalog + counts.none > 0) return false;
			if (free > 0) any = true;
			continue;
		}
		for (const attempt of part.attempts ?? []) {
			if (!invoked(attempt)) continue;
			if (attempt.settled?.pricing.pricedBy !== "free") return false;
			any = true;
		}
	}
	return any;
}

/** The free-rule agreement across every priced contribution of the parts, which a free cost's wording names. */
export function partsFreeRule(parts: readonly Part[]): FreeRuleAgreement {
	const pricings: Array<Pick<Pricing, "pricedBy" | "freeRule">> = [];
	const add = (attempts: readonly Attempt[]) => {
		for (const attempt of attempts) if (invoked(attempt) && attempt.settled) pricings.push(attempt.settled.pricing);
	};
	for (const part of parts) {
		if (part.run) {
			if (part.run.fold.source === "aggregate") {
				const pricing = part.run.fold.aggregate?.pricing ?? part.run.settled?.data.pricing;
				if (pricing) pricings.push(pricing);
			} else if (part.run.fold.source === "parts") {
				const latestByPart = new Map<string, TelemetryRecord<"run.usage_reported">["data"]>();
				for (const record of part.run.source.records) {
					if (record.k !== "run.usage_reported" || record.data.partId === undefined) continue;
					const prior = latestByPart.get(record.data.partId);
					if (!prior || record.data.revision >= prior.revision) latestByPart.set(record.data.partId, record.data);
				}
				for (const entry of latestByPart.values()) pricings.push(entry.pricing);
			} else {
				add(part.run.attempts);
			}
		}
		add(part.attempts ?? []);
	}
	return freeRuleAgreement(pricings);
}

export function partSum(part: Part, metric: FactMetric): FactSum {
	return withGap(
		part.run
			? runSum(part.run, metric)
			: part.selection
				? selectionSum(part.selection, metric)
				: attemptsSum(part.attempts ?? [], metric),
		part.gap,
	);
}

/** A selection's share; a run that kept no calls, or none at all, is one call whose read is unknown. */
export function selectedShare(selection: Selection): ShareParts {
	if (selection.attempt) return shareOf([selection.attempt]);
	const share = emptyShare();
	for (const part of selection.parts) {
		if (part.selection) mergeShare(share, selectionShare(part.selection));
		else if (part.run) {
			if (part.run.source.present && part.run.fold.source === "calls") mergeShare(share, shareOf(part.run.attempts));
			else share.unknown += 1;
		} else mergeShare(share, shareOf(part.attempts ?? []));
		share.unknown += part.gap;
	}
	return share;
}
