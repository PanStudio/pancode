// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { WorkingSetPolicyId } from "../../../src/core/defaults.js";
import type {
	EvictionCandidate,
	PolicyInput,
	WorkingSetPolicy,
} from "../../../src/domains/context/working-set/contract.js";
import { tokensFreedByEviction } from "../../../src/domains/context/working-set/engine.js";
import { protectionCutoffIndex } from "../../../src/domains/context/working-set/horizon.js";
import { buildPathIndex, callPathsByToolCallId } from "../../../src/domains/context/working-set/path-index.js";
import { ageHorizonPolicy } from "../../../src/domains/context/working-set/policies/age-horizon.js";
import {
	composePolicy,
	STRUCTURAL_V1_RUNGS,
	STRUCTURAL_V2_RUNGS,
} from "../../../src/domains/context/working-set/policies/compose.js";
import { RUNGS, type RungId } from "../../../src/domains/context/working-set/policies/rungs.js";
import { isProtected } from "../../../src/domains/context/working-set/protect.js";
import type { SessionEntry } from "../../../src/domains/session/entries.js";
import type { ReferenceGraph } from "./reference-graph.js";
import { mulberry32 } from "./synthetic.js";

/** Replay-only diagnostic surface; it does not widen the live policy contract. */
export interface ReplayCandidatePoolPolicy extends WorkingSetPolicy {
	/** Number of currently usable candidates before target-based truncation. */
	replayCandidateCount(input: PolicyInput): number;
}

function controlId(id: string): WorkingSetPolicyId {
	return id as WorkingSetPolicyId;
}

function eligibleToolResults(input: PolicyInput): SessionEntry[] {
	const cutoff = protectionCutoffIndex(input.entries, input.settings);
	const index = buildPathIndex(input.entries, { cwd: input.cwd });
	const out: SessionEntry[] = [];
	for (let entryIndex = cutoff - 1; entryIndex >= 0; entryIndex -= 1) {
		const entry = input.entries[entryIndex];
		if (entry?.kind !== "message" || entry.role !== "tool_result") continue;
		if (input.view.evicted.has(entry.turnId)) continue;
		if (isProtected(entry, { entryIndex, cutoffIndex: cutoff, input, index })) continue;
		out.push(entry);
	}
	return out;
}

function takeToTarget(input: PolicyInput, entries: ReadonlyArray<SessionEntry>): EvictionCandidate[] {
	let tokensNeeded = Math.max(0, input.pressure.tokens - input.pressure.target * input.pressure.contextWindow);
	if (tokensNeeded <= 0) return [];
	const selected: EvictionCandidate[] = [];
	const callPaths = callPathsByToolCallId(input.entries);
	for (const entry of entries) {
		const candidate: EvictionCandidate = { ref: { entry: entry.turnId }, reason: "age_horizon" };
		selected.push(candidate);
		tokensNeeded -= tokensFreedByEviction(input, entry, candidate, callPaths);
		if (tokensNeeded <= 0) break;
	}
	return selected;
}

/**
 * The checkpoint the oracle is being asked at: one past the position of the
 * newest trace entry the model can see. Synthetic replay records (evictions,
 * summaries) carry no position and are skipped.
 */
function currentCheckpoint(input: PolicyInput, graph: ReferenceGraph): number {
	for (let index = input.entries.length - 1; index >= 0; index -= 1) {
		const entry = input.entries[index];
		if (entry === undefined) continue;
		const position = graph.positionOf.get(entry.turnId);
		if (position !== undefined) return position + 1;
	}
	return 1;
}

export function makeOraclePolicy(graph: ReferenceGraph): ReplayCandidatePoolPolicy {
	let lastInput: PolicyInput | null = null;
	let lastCandidateCount = 0;
	const safeEntries = (input: PolicyInput): SessionEntry[] => {
		const checkpoint = currentCheckpoint(input, graph);
		return eligibleToolResults(input).filter((entry) => {
			const future = graph.futureReferencesOf.get(entry.turnId) ?? [];
			return future.every((point) => point.position < checkpoint);
		});
	};
	return {
		id: controlId("oracle"),
		select(input): ReadonlyArray<EvictionCandidate> {
			// Replay calls before the entry the checkpoint precedes is appended. A
			// reference at that position or later is still future from the model's view.
			const safe = safeEntries(input);
			lastInput = input;
			lastCandidateCount = safe.length;
			return takeToTarget(input, safe);
		},
		replayCandidateCount(input): number {
			return input === lastInput ? lastCandidateCount : safeEntries(input).length;
		},
	};
}

export function makeRandomPolicy(seed: number): ReplayCandidatePoolPolicy {
	let lastInput: PolicyInput | null = null;
	let lastCandidateCount = 0;
	return {
		id: controlId("random"),
		select(input): ReadonlyArray<EvictionCandidate> {
			const entries = [...eligibleToolResults(input)];
			lastInput = input;
			lastCandidateCount = entries.length;
			const random = mulberry32(seed);
			for (let index = entries.length - 1; index > 0; index -= 1) {
				const swap = Math.floor(random() * (index + 1));
				const value = entries[index];
				entries[index] = entries[swap] as SessionEntry;
				entries[swap] = value as SessionEntry;
			}
			return takeToTarget(input, entries);
		},
		replayCandidateCount(input): number {
			return input === lastInput ? lastCandidateCount : eligibleToolResults(input).length;
		},
	};
}

export const nonePolicy: WorkingSetPolicy = {
	id: controlId("none"),
	select: () => [],
};

/** Rungs that look at pressure or that a composition keeps last; `+rung` inserts before them. */
const TAIL_RUNGS: ReadonlyArray<RungId> = ["thinking_turn_closed", "age_horizon"];

const SHIPPED: ReadonlyMap<string, ReadonlyArray<RungId>> = new Map([
	["structural-v1", STRUCTURAL_V1_RUNGS],
	["structural-v2", STRUCTURAL_V2_RUNGS],
]);

function isRungId(value: string): value is RungId {
	return RUNGS.has(value as RungId);
}

function withoutTail(ids: ReadonlyArray<RungId>): { head: RungId[]; tail: RungId[] } {
	const head: RungId[] = [];
	const tail: RungId[] = [];
	for (const id of ids) (TAIL_RUNGS.includes(id) || id === "recalled_twice" ? tail : head).push(id);
	return { head, tail };
}

/**
 * Parse a composed policy id into its ordered rung list, or null when the id
 * is not a shipped or derived composition (`age-horizon` and replay controls
 * resolve elsewhere).
 */
export function composedRungIds(id: string): ReadonlyArray<RungId> | null {
	const shipped = SHIPPED.get(id);
	if (shipped !== undefined) return shipped;
	if (id.startsWith("rungs:")) {
		const ids = id
			.slice("rungs:".length)
			.split("/")
			.map((part) => part.trim())
			.filter((part) => part.length > 0);
		if (ids.length === 0 || !ids.every(isRungId)) return null;
		return ids as RungId[];
	}
	const derived = /^([a-z0-9-]+?)([+-])([a-z_]+)$/.exec(id);
	if (derived === null) return null;
	const [, baseId, operator, rungId] = derived;
	const base = baseId === undefined ? undefined : SHIPPED.get(baseId);
	if (base === undefined || rungId === undefined || !isRungId(rungId)) return null;
	if (operator === "-") return base.filter((existing) => existing !== rungId);
	if (base.includes(rungId)) return base;
	const { head, tail } = withoutTail(base);
	return [...head, rungId, ...tail];
}

function resolveComposedPolicy(id: string): WorkingSetPolicy | null {
	const rungIds = composedRungIds(id);
	return rungIds === null ? null : composePolicy(id, rungIds);
}

/** Every id the bench accepts: the shipped ids plus the derived compositions. Null when unknown. */
export function resolveReplayPolicy(id: string): WorkingSetPolicy | null {
	if (id === "age-horizon") return ageHorizonPolicy;
	return resolveComposedPolicy(id);
}
