// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A structural policy is an ordered rung list plus a protection profile.
 *
 * `composePolicy` turns that description into a `WorkingSetPolicy`. The
 * composer owns everything a rung is not allowed to decide: it builds the
 * path index and the protection cutoff once, resolves the profile's pins,
 * runs every candidate through `isProtected`, refuses duplicates and units
 * that are already out, and keeps the running projection the age rung
 * stops on. The rungs only say which units qualify and why.
 *
 * Policy ids are the composition spelled out. The two shipped ids name
 * fixed lists (`structural-v1`, the recorded previous default, and
 * `structural-v2`, the master), and the bench in scripts/evals accepts three
 * derived forms so an ablation is reproducible from the command line:
 * `<id>+<rung>` appends a rung before the pressure rungs, `<id>-<rung>`
 * drops one, and `rungs:<a>/<b>/<c>` spells the whole list. Live settings
 * accept only the shipped ids.
 */

import type { WorkingSetPolicyId } from "../../../../core/defaults.js";
import type { EvictionReason, SessionEntry } from "../../../session/entries.js";
import type { EvictionCandidate, PolicyInput, WorkingSetPolicy } from "../contract.js";
import { tokensFreedByEviction } from "../engine.js";
import { protectionCutoffIndex } from "../horizon.js";
import { buildPathIndex, type ChainMember, callPathsByToolCallId, type PathObservation } from "../path-index.js";
import { isProtected } from "../protect.js";
import { dropUnpricedHead } from "./cache-price.js";
import { profilePins, resolveWorkingSetProfile } from "./profiles.js";
import { RUNGS, type RungEmitter, type RungId } from "./rungs.js";

export const STRUCTURAL_V1_RUNGS: ReadonlyArray<RungId> = [
	"stale_after_mutation",
	"superseded_read",
	"failure_resolved",
	"superseded_call",
	"listing_consumed",
	"thinking_turn_closed",
	"age_horizon",
];

/**
 * The master composition: v1 plus the one new rung whose own replay row
 * moved the aggregate objective, `offloaded_body`, plus the churn pin. The
 * other three candidates stay available as rungs but not here: at the
 * shipped floor `diff_applied` cannot fire (every edit or write echo in the
 * recorded corpus is under 90 tokens), `search_narrowed` never found a
 * search whose every hit was later used, and `dispatch_run_record_settled` took
 * eight items on the real corpus without moving a metric. The pin cannot be
 * measured by replay (no corpus holds a recall entry); it enters as the one
 * signal the model itself emits.
 */
export const STRUCTURAL_V2_RUNGS: ReadonlyArray<RungId> = [
	"stale_after_mutation",
	"superseded_read",
	"failure_resolved",
	"superseded_call",
	"listing_consumed",
	"offloaded_body",
	"thinking_turn_closed",
	"age_horizon",
	"recalled_twice",
];

interface ComposedWorkingSetPolicy extends WorkingSetPolicy {
	/** The selection before head pricing, so the fold prices S0's and S1's union once (SPEC §2.4). */
	selectCandidates(input: PolicyInput): ReadonlyArray<EvictionCandidate>;
}

interface EarnedReason {
	reason: EvictionReason;
	by?: string;
}

/**
 * Record what one emission says about a chain aggregate's members and return
 * the reason the aggregate leaves for once every member has one, else null.
 * A rung that judged the whole entry (age, offload) speaks for every member
 * still unexplained; a path rung explains only the member it judged. Each
 * member keeps its first reason, as a lone result would.
 *
 * The aggregate carries its weakest member's reason, the latest rung in the
 * policy's order, because that rung is what finally let the whole body go.
 * A tie goes to the first member in receipt order, so the choice depends on
 * the ledger alone.
 */
function settleChain(
	members: ReadonlyArray<ChainMember>,
	earned: Map<string, EarnedReason>,
	unit: string | PathObservation,
	reason: EarnedReason,
	rank: (reason: EvictionReason) => number,
): EarnedReason | null {
	for (const member of members) {
		if (earned.has(member.toolCallId)) continue;
		if (typeof unit === "string" || member.observation === unit) earned.set(member.toolCallId, reason);
	}
	let chosen: EarnedReason | null = null;
	for (const member of members) {
		const own = earned.get(member.toolCallId);
		if (own === undefined) return null;
		if (chosen === null || rank(own.reason) > rank(chosen.reason)) chosen = own;
	}
	return chosen;
}

export function composePolicy(id: string, rungIds: ReadonlyArray<RungId>): ComposedWorkingSetPolicy {
	const rungs = rungIds.map((rungId) => {
		const rung = RUNGS.get(rungId);
		if (rung === undefined) throw new Error(`unknown working-set rung: ${rungId}`);
		return rung;
	});
	const pinsChurn = rungIds.includes("recalled_twice");
	const policy: ComposedWorkingSetPolicy = {
		// The live enum is the shipped ids; a composed id only ever reaches the bench in scripts/evals.
		id: id as WorkingSetPolicyId,
		select: (input) => dropUnpricedHead(policy.selectCandidates(input), input, callPathsByToolCallId(input.entries)),
		selectCandidates(input: PolicyInput): ReadonlyArray<EvictionCandidate> {
			const profile = resolveWorkingSetProfile(input.settings);
			const { entries, view } = input;
			const index = buildPathIndex(entries, { cwd: input.cwd });
			const callPaths = callPathsByToolCallId(entries);
			const cutoffIndex = protectionCutoffIndex(entries, input.settings);
			const pins = profilePins(profile, entries, index);
			const pinRecalledTwice = pinsChurn;
			const candidates: EvictionCandidate[] = [];
			const claimed = new Set<string>();
			let freed = 0;

			const entryIndexOf = new Map<string, number>();
			for (let i = 0; i < entries.length; i += 1) {
				const entry = entries[i];
				if (entry !== undefined) entryIndexOf.set(entry.turnId, i);
			}

			const earnedByChain = new Map<string, Map<string, EarnedReason>>();
			const rank = (reason: EvictionReason): number => (rungIds as ReadonlyArray<string>).indexOf(reason);

			const emit = ((unit: string | PathObservation, reason: EvictionReason, by?: string): boolean => {
				const turnId = typeof unit === "string" ? unit : unit.ref.entry;
				if (claimed.has(turnId) || view.evicted.has(turnId)) return false;
				const entryIndex = entryIndexOf.get(turnId);
				if (entryIndex === undefined) return false;
				const entry: SessionEntry | undefined = entries[entryIndex];
				if (entry === undefined) return false;
				if (isProtected(entry, { entryIndex, cutoffIndex, input, index, pins, pinRecalledTwice })) return false;
				let earned: EarnedReason = { reason, ...(by === undefined ? {} : { by }) };
				const members = index.chainMembers.get(turnId);
				if (members !== undefined) {
					let memberReasons = earnedByChain.get(turnId);
					if (memberReasons === undefined) {
						memberReasons = new Map();
						earnedByChain.set(turnId, memberReasons);
					}
					const settled = settleChain(members, memberReasons, unit, earned, rank);
					if (settled === null) return false;
					earned = settled;
				}
				const candidate: EvictionCandidate = { ref: { entry: turnId }, ...earned };
				const tokens = tokensFreedByEviction(input, entry, candidate, callPaths);
				// Priced here for the same reason `planEviction` refuses it: a unit
				// whose marker is as long as its body frees nothing, and the age
				// rung's headroom must not count it.
				if (tokens <= 0) return false;
				claimed.add(turnId);
				candidates.push(candidate);
				freed += tokens;
				return true;
			}) as RungEmitter;
			emit.projected = () => input.pressure.tokens - freed;

			// Newest-first within every rung, for the cost reason in charter 4.6:
			// evicting the youngest safe unit keeps the cold region after the
			// eviction point small, so the turn that pays for the event pays least.
			const newestFirst = [...index.observations].reverse();
			const rungInput = { input, index, cutoffIndex, newestFirst, ageOrder: profile.ageOrder };
			for (const rung of rungs) rung.run(rungInput, emit);
			return candidates;
		},
	};
	return policy;
}
