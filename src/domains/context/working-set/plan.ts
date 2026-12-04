// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One eviction record from the stages a fold checkpoint reached (SPEC §2.4):
 * S0's superseded selection and S1's policy selection, priced once and
 * materialized together.
 *
 * S0 selects first. S1 then selects against the request S0 leaves: the
 * estimate less what S0 frees, over a view where S0's units are already out,
 * so neither stage claims a unit twice and S1 stops at the same target it
 * would have reached alone. The union goes through head pricing in request
 * order (skipped when the request must fit) and is materialized by
 * `planEviction` as one selection. Last, every S0 item must still name a
 * visible cover and the S0 bytes must still meet the floor; a union that
 * broke either drops S0 and plans S1 alone, once.
 */

import type { WorkingSetPolicyId } from "../../../core/defaults.js";
import type {
	EvictedState,
	EvictionCandidate,
	EvictionPlan,
	PolicyInput,
	WorkingSetPolicy,
	WorkingSetView,
} from "./contract.js";
import { planEviction, tokensFreedByEviction } from "./engine.js";
import { protectionCutoffIndex, tokenBoundedProtectLastSteps } from "./horizon.js";
import { buildPathIndex, callPathsByToolCallId } from "./path-index.js";
import { dropUnpricedHead } from "./policies/cache-price.js";
import { profilePins, resolveWorkingSetProfile, settingsUnderProfile } from "./policies/profiles.js";
import { isProtected } from "./protect.js";
import {
	SUPERSEDED_FLOOR_BYTES,
	SUPERSEDED_POLICY_ID,
	type SupersededCandidate,
	supersededBytes,
} from "./superseded.js";

type Planner = (policy: WorkingSetPolicy, input: PolicyInput) => EvictionPlan | null;

export interface FoldPlanInput {
	/** S1's policy; null when the checkpoint reaches S0 only. */
	policy: (WorkingSetPolicy & { selectCandidates?: (input: PolicyInput) => ReadonlyArray<EvictionCandidate> }) | null;
	/** S0's selection; empty off an uncached route. */
	superseded: ReadonlyArray<SupersededCandidate>;
	input: PolicyInput;
	/** S1 alone, as the checkpoint planned it before S0 existed (the test seam). */
	planner?: Planner;
}

/** S0's part of a plan, for the stage entry the checkpoint writes. */
export type SupersededOutcome = { outcome: "none" | "held" | "dropped" } | { outcome: "planned"; items: number };

export interface FoldPlan {
	plan: EvictionPlan | null;
	superseded: SupersededOutcome;
	/** S1 placed at least one item in the record. */
	structural: boolean;
}

function withEvicted(view: WorkingSetView, plan: EvictionPlan): WorkingSetView {
	const evicted = new Map<string, EvictedState>(view.evicted);
	for (const item of plan.items)
		evicted.set(item.ref.entry, {
			...(item.alias === undefined ? {} : { alias: item.alias }),
			reason: item.reason,
			marker: item.marker,
			...(item.by === undefined ? {} : { by: item.by }),
			tokensFreed: item.tokensFreed,
			evictedAtTurnId: "",
			policyId: plan.policyId,
		});
	return { ...view, evicted };
}

/** Materialize a selection already made, under an internal stage id. */
function planSelection(
	policyId: string,
	candidates: ReadonlyArray<EvictionCandidate>,
	input: PolicyInput,
): EvictionPlan | null {
	// The internal stage ids are not shipped policy ids; compose.ts names its composed ids the same way.
	return planEviction({ id: policyId as WorkingSetPolicyId, select: () => candidates }, input);
}

export function planFold(input: FoldPlanInput): FoldPlan {
	const { policy, input: policyInput } = input;
	const planS1 = (): EvictionPlan | null =>
		policy === null ? null : (input.planner ?? planEviction)(policy, policyInput);
	const visible = new Set(policyInput.entries.map((entry) => entry.turnId));
	const selected = input.superseded.filter((candidate) => visible.has(candidate.ref.entry));
	const alone = (superseded: SupersededOutcome): FoldPlan => {
		const plan = planS1();
		return { plan, superseded, structural: plan !== null };
	};
	if (selected.length === 0) return alone({ outcome: "none" });
	if (supersededBytes(selected) < SUPERSEDED_FLOOR_BYTES) return alone({ outcome: "held" });
	const first = planSelection(SUPERSEDED_POLICY_ID, selected, policyInput);
	if (first === null) return alone({ outcome: "dropped" });
	let structural: ReadonlyArray<EvictionCandidate> = [];
	if (policy !== null) {
		const after: PolicyInput = {
			...policyInput,
			view: withEvicted(policyInput.view, first),
			pressure: { ...policyInput.pressure, tokens: first.tokensAfter },
		};
		structural = policy.selectCandidates ? policy.selectCandidates(after) : policy.select(after);
	}
	const order = new Map(policyInput.entries.map((entry, index) => [entry.turnId, index]));
	const at = (candidate: EvictionCandidate) => order.get(candidate.ref.entry) ?? -1;
	const union = [...selected, ...structural].sort((a, b) => at(a) - at(b));
	const priced = policyInput.pressure.forced
		? union
		: dropUnpricedHead(union, policyInput, callPathsByToolCallId(policyInput.entries));
	const s1Ids = new Set(structural.map((candidate) => candidate.ref.entry));
	const policyId = policy !== null && priced.some((candidate) => s1Ids.has(candidate.ref.entry)) ? policy.id : null;
	const plan = planSelection(policyId ?? SUPERSEDED_POLICY_ID, priced, policyInput);
	if (plan === null) return alone({ outcome: "dropped" });
	const s0ById = new Map(selected.map((candidate) => [candidate.ref.entry, candidate]));
	const out = new Set(plan.items.map((item) => item.ref.entry));
	const kept = plan.items.flatMap((item) => {
		const candidate = s0ById.get(item.ref.entry);
		return candidate === undefined ? [] : [candidate];
	});
	const covered = kept.every((candidate) => !policyInput.view.evicted.has(candidate.by) && !out.has(candidate.by));
	if (!covered || supersededBytes(kept) < SUPERSEDED_FLOOR_BYTES) return alone({ outcome: "dropped" });
	return {
		plan,
		superseded: { outcome: "planned", items: kept.length },
		structural: kept.length < plan.items.length,
	};
}

/**
 * True when no un-evicted, token-freeing eligible unit sits before the recent-window cutoff,
 * and at least one such unit sits inside it. Separates recency blockage (`protected_recent`)
 * from an empty or non-evictable history (`no_candidates`).
 */
export function recencyBlockedEligibleUnits(
	raw: PolicyInput,
	pinRecalledTwice = true,
	excludeTurnIds?: ReadonlySet<string>,
): boolean {
	const profile = resolveWorkingSetProfile(raw.settings);
	const input: PolicyInput = { ...raw, settings: settingsUnderProfile(raw.settings, profile) };
	const { entries, view } = input;
	const cutoffIndex = protectionCutoffIndex(entries, input.settings);
	if (cutoffIndex >= entries.length) return false;
	const index = buildPathIndex(entries, { cwd: input.cwd });
	const pins = profilePins(profile, entries, index);
	const callPaths = callPathsByToolCallId(entries);
	const effectivePinRecalledTwice = profile.pinRecalledTwice ?? pinRecalledTwice;
	const isEligible = (entryIndex: number): boolean => {
		const entry = entries[entryIndex];
		if (
			entry === undefined ||
			entry.kind !== "message" ||
			view.evicted.has(entry.turnId) ||
			excludeTurnIds?.has(entry.turnId)
		)
			return false;
		if (
			isProtected(entry, {
				entryIndex,
				cutoffIndex: entries.length,
				input,
				index,
				pins,
				pinRecalledTwice: effectivePinRecalledTwice,
			})
		)
			return false;
		const reason = entry.role === "assistant" ? "thinking_turn_closed" : "age_horizon";
		return tokensFreedByEviction(input, entry, { ref: { entry: entry.turnId }, reason }, callPaths) > 0;
	};
	for (let i = 0; i < cutoffIndex; i += 1) {
		if (isEligible(i)) return false;
	}
	for (let i = cutoffIndex; i < entries.length; i += 1) {
		if (isEligible(i)) return true;
	}
	return false;
}

/**
 * Narrow `protectLastSteps` under the active profile to the trailing steps fitting `budgetTokens`.
 */
export function relaxedProtectLastSteps(raw: PolicyInput, budgetTokens: number): number | null {
	const profile = resolveWorkingSetProfile(raw.settings);
	const horizon = settingsUnderProfile(raw.settings, profile);
	return tokenBoundedProtectLastSteps({
		entries: raw.entries,
		view: raw.view,
		horizon,
		estimateTokens: raw.estimateTokens,
		budgetTokens,
	});
}
