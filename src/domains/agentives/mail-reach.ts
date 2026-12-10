// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Who may reach whom across sessions. One hop, see all (maintainer, 2026-12-10):
 *
 *   - each session has one boss (its direct creator, from its claimed launch) and a direct team (the sessions it
 *     created, from its own ledger);
 *   - a boss reaches its direct team (message, reply, assign, close);
 *   - a team member reaches only its boss (message, reply, and task receipts for tasks that boss assigned);
 *   - receipts go only to the assigner (`reportTo` naming anyone else is refused);
 *   - a member never assigns or closes its boss;
 *   - everything else (grandchildren, grandparents, siblings, foreign) is refused with a reason naming the owner to
 *     instruct instead.
 *
 * Both halves apply the one predicate, {@link reachRefusal}: the sender before it writes an envelope, the receiver at
 * admission, each from its own ledger only. Heartbeat `createdBy` is read-only metadata for displaying the full tree,
 * surfacing orphans and naming the owner in refusal messages; it never grants authority.
 */
import type { SessionAddress } from "../../lib/mailbox/envelope.js";

/**
 * What a sender does to a receiver. `assign` covers a task and the assigner's dependency notices to its holder;
 * `receipt` is a held task's state going to its assigner; `close` ends the receiver's tab.
 */
export type ReachOp = "message" | "reply" | "assign" | "receipt" | "close";

/** How another session stands to this one on the one-hop graph: its boss, a direct child, or anything else. */
export type Kin = "creator" | "child" | "unrelated";

/** One session's view of the creation tree, from its own ledger and the live heartbeats. */
export interface CreationTree {
	readonly self: SessionAddress;
	/** This session's direct creator (boss), from its own ledger only; null when the operator started it. */
	readonly creator: SessionAddress | null;
	/** Who created another session: this session for each child its ledger records, else what that session's heartbeat says. */
	creatorOf(address: SessionAddress): SessionAddress | null;
}

/** One hop only: `creator` (this session's boss), `child` (recorded in this session's ledger), or `unrelated`. */
export function kinOf(tree: CreationTree, other: SessionAddress): Kin {
	if (other === tree.self) return "unrelated";
	if (tree.creator === other) return "creator";
	if (tree.creatorOf(other) === tree.self) return "child";
	return "unrelated";
}

/** The same relation read from the other side: my creator sees me as its child. */
export function invertKin(kin: Kin): Kin {
	switch (kin) {
		case "creator":
			return "child";
		case "child":
			return "creator";
		case "unrelated":
			return "unrelated";
	}
}

/**
 * The admission rule: why `from` may not do `op` to `to`, or null when it may. `target` is how `to` stands to `from`
 * (the sender's view of the receiver; a receiver passes `invertKin` of how the sender stands to it). When refused as
 * `unrelated`, `owner` (who created `to`; null when the operator did) or `creator` (who created `from`) lets the reason
 * name who to go through.
 */
export function reachRefusal(
	from: SessionAddress,
	to: SessionAddress,
	target: Kin,
	op: ReachOp,
	owner?: SessionAddress | null,
	creator?: SessionAddress | null,
): string | null {
	switch (target) {
		case "child":
			if (op === "receipt") return `${from} may send task receipts only to its assigner, not to its child ${to}`;
			return null;
		case "creator":
			if (op === "close") return `${from} may not close ${to}: only a boss closes its direct team`;
			if (op === "assign")
				return `${from} may not assign a task to ${to}: only a boss assigns tasks to its direct team; message or reply to your creator instead`;
			return null;
		case "unrelated":
			if (owner !== undefined && owner !== null && owner !== to && owner !== from)
				return `${to} is not in ${from}'s direct team (one hop only); instruct ${owner}, which owns ${to}`;
			if (creator !== undefined && creator !== null && creator !== from && creator !== to)
				return `${to} is not in ${from}'s direct team (one hop only); message your creator ${creator} instead`;
			return `${to} is not in ${from}'s direct team (one hop only: a boss and its direct team); ${
				owner === null ? `the operator started ${to} and acts on it from the rail` : "it is visible, not reachable"
			}`;
	}
}

/**
 * The tree's reading order, for every reader that lays it out (the agents tool, the rail): each node right after its
 * creator, at one more depth, siblings and roots in input order. A node whose creator is not in the list is a root; a
 * cycle, which only a damaged record makes, is broken at the first node met.
 */
export function treeOrder<T>(
	nodes: readonly T[],
	key: (node: T) => string,
	parentKey: (node: T) => string | undefined,
): Array<{ node: T; depth: number }> {
	const keys = new Set(nodes.map(key));
	const children = new Map<string, T[]>();
	const roots: T[] = [];
	for (const node of nodes) {
		const parent = parentKey(node);
		if (parent === undefined || parent === key(node) || !keys.has(parent)) {
			roots.push(node);
			continue;
		}
		const siblings = children.get(parent) ?? [];
		siblings.push(node);
		children.set(parent, siblings);
	}
	const ordered: Array<{ node: T; depth: number }> = [];
	const seen = new Set<string>();
	const walk = (node: T, depth: number): void => {
		if (seen.has(key(node))) return;
		seen.add(key(node));
		ordered.push({ node, depth });
		for (const child of children.get(key(node)) ?? []) walk(child, depth + 1);
	};
	for (const root of roots) walk(root, 0);
	for (const node of nodes) walk(node, 0);
	return ordered;
}
