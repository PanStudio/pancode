// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Who may reach whom across sessions. Reach runs down the creation tree (maintainer, 2026-12-10):
 *
 *   - an ancestor may message, assign and close any descendant, at any depth;
 *   - a descendant reaches only its direct creator (message, reply and receipts; never assign or close);
 *   - a task's receipts may go to any ancestor of the assignee its assignment names as `reportTo`;
 *   - everything else is refused, with a reason the sender's model can act on.
 *
 * Both halves apply the one predicate, {@link reachRefusal}: the sender before it writes an envelope, the receiver at
 * admission, each from its own records. Trust follows authority. A session's ancestors come from its own ledger only
 * (the creator it claimed at boot and the lineage that creator's host stamped into the launch), so the right to
 * command a session never rests on another process's claim. Descendants below a session's own children come from the
 * `createdBy` each live session's heartbeat carries; they earn only what a descendant may send up, and a chain through
 * a session whose heartbeat is gone is not followed.
 */
import { LINEAGE_MAX, type SessionAddress } from "../../lib/mailbox/envelope.js";

/**
 * What a sender does to a receiver. `assign` covers a task and the assigner's dependency notices to its holder;
 * `receipt` is a held task's state going to its `reportTo`; `close` ends the receiver's tab.
 */
export type ReachOp = "message" | "reply" | "assign" | "receipt" | "close";

/** How another session stands to this one in the creation tree. */
export type Kin = "creator" | "ancestor" | "child" | "descendant" | "unrelated";

/** One session's view of the creation tree, from its own ledger and the live heartbeats. */
export interface CreationTree {
	readonly self: SessionAddress;
	/** This session's ancestors, nearest first: its creator, that creator's creator, ... Empty when the operator started it. */
	readonly ancestors: readonly SessionAddress[];
	/** Who created another session: this session for each child its ledger records, else what that session's heartbeat says. */
	creatorOf(address: SessionAddress): SessionAddress | null;
}

/** How `other` stands to the tree's own session. */
export function kinOf(tree: CreationTree, other: SessionAddress): Kin {
	if (other === tree.self) return "unrelated";
	const above = tree.ancestors.indexOf(other);
	if (above === 0) return "creator";
	if (above > 0) return "ancestor";
	let hop = other;
	for (let depth = 1; depth <= LINEAGE_MAX; depth += 1) {
		const parent = tree.creatorOf(hop);
		if (parent === null) return "unrelated";
		if (parent === tree.self) return depth === 1 ? "child" : "descendant";
		// A branch under one of this session's ancestors that does not pass through it: a sibling's or a cousin's.
		if (tree.ancestors.includes(parent)) return "unrelated";
		hop = parent;
	}
	return "unrelated";
}

/** The same relation read from the other side: my creator sees me as its child. */
export function invertKin(kin: Kin): Kin {
	switch (kin) {
		case "creator":
			return "child";
		case "child":
			return "creator";
		case "ancestor":
			return "descendant";
		case "descendant":
			return "ancestor";
		case "unrelated":
			return "unrelated";
	}
}

/**
 * Whether `candidate` is an ancestor of `subject` in `tree` (used at admission when a descendant delivers a third-party
 * `reportTo` receipt, so `assigner` must sit on `subject`'s lineage rather than naming a foreign or sibling session).
 */
export function isAncestorOf(tree: CreationTree, candidate: SessionAddress, subject: SessionAddress): boolean {
	if (candidate === subject) return false;
	if (subject === tree.self) return tree.ancestors.includes(candidate);
	let hop = subject;
	for (let depth = 1; depth <= LINEAGE_MAX; depth += 1) {
		const parent = tree.creatorOf(hop);
		if (parent === null) return false;
		if (parent === candidate) return true;
		if (parent === tree.self) return tree.ancestors.includes(candidate);
		if (tree.ancestors.includes(parent)) return false;
		hop = parent;
	}
	return false;
}

/**
 * The admission rule: why `from` may not do `op` to `to`, or null when it may. `target` is how `to` stands to `from`
 * (the sender's view of the receiver; a receiver passes `invertKin` of how the sender stands to it).
 */
export function reachRefusal(from: SessionAddress, to: SessionAddress, target: Kin, op: ReachOp): string | null {
	switch (target) {
		case "child":
		case "descendant":
			if (op === "receipt") return `${from} may send task receipts only to an ancestor, not to its ${target} ${to}`;
			return null;
		case "creator":
			if (op === "close") return `${from} may not close ${to}: only an ancestor closes a session`;
			if (op === "assign")
				return `${from} may not assign a task to ${to}: only an ancestor assigns tasks; message or reply to your creator instead`;
			return null;
		case "ancestor":
			if (op === "receipt") return null;
			return `${from} reaches only its direct creator above it; ${to} is further up its tree and takes only the task receipts it asked for`;
		case "unrelated":
			return `${to} is not in ${from}'s creation tree (neither its ancestor nor its descendant); it is visible, not reachable, until the operator adopts it into a team`;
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
