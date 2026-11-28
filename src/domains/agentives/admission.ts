// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure admission checks against a collective's folded state. Each returns the refusal text or null. A target the
 * proposer cannot see reads exactly as one that does not exist.
 */
import type { BodyOf, LedgerAuthor, LedgerEntry, ProposedBody } from "../../lib/worker-wire/agentives.js";
import type { CollectiveView, TaskView } from "./fold.js";

export function missing(id: string): string {
	return `${id} does not exist`;
}

/** A graph edit applies whole or not at all (spec 5.2). */
export function checkGraphEdit(view: CollectiveView, edit: BodyOf<"graph.revise">): string | null {
	const tasks = new Map(view.tasks.map((task) => [task.id, task]));
	const deps = new Map(view.tasks.map((task) => [task.id, task.def.dependsOn]));
	for (const { task, def } of edit.add) {
		if (deps.has(task)) return `task ${task} already exists`;
		deps.set(task, def.dependsOn);
	}
	const changes = [
		...edit.revise.map((change) => ({ ...change, dependsOn: change.def.dependsOn })),
		...edit.rewire.map((change) => ({ ...change, onRunning: "refuse" as const })),
	];
	for (const change of changes) {
		const problem = checkRevision(tasks.get(change.task), change);
		if (problem !== null) return problem;
		deps.set(change.task, change.dependsOn);
	}
	for (const task of edit.cancel) if (!tasks.has(task)) return missing(task);
	for (const [task, upstream] of deps) {
		const absent = upstream.find((dep) => !deps.has(dep));
		if (absent !== undefined) return `task ${task} depends on ${missing(absent)}`;
	}
	const cycle = findCycle(deps);
	return cycle === null ? null : `the edit makes a dependency cycle through ${cycle}`;
}

function checkRevision(
	task: TaskView | undefined,
	change: { task: string; base: number; onRunning: "refuse" | "restart" },
): string | null {
	if (task === undefined) return missing(change.task);
	if (change.base !== task.rev) {
		return `task ${change.task} is at revision ${task.rev}; the edit was made against revision ${change.base}`;
	}
	if (change.onRunning === "refuse" && (task.state === "running" || task.state === "assigned")) {
		return `task ${change.task} has a started attempt; edit it with onRunning restart or send a directive`;
	}
	return null;
}

function findCycle(deps: ReadonlyMap<string, readonly string[]>): string | null {
	const state = new Map<string, "visiting" | "done">();
	const visit = (task: string): string | null => {
		const seen = state.get(task);
		if (seen === "done") return null;
		if (seen === "visiting") return task;
		state.set(task, "visiting");
		for (const dep of deps.get(task) ?? []) {
			const cycle = visit(dep);
			if (cycle !== null) return cycle;
		}
		state.set(task, "done");
		return null;
	};
	for (const task of deps.keys()) {
		const cycle = visit(task);
		if (cycle !== null) return cycle;
	}
	return null;
}

function sameAuthor(a: LedgerAuthor, b: LedgerAuthor): boolean {
	return a.principal === b.principal && a.member === b.member;
}

/** Kind rules for a proposal whose refs are already known to exist and be visible to the proposer. */
export function checkProposedBody(
	view: CollectiveView,
	body: ProposedBody,
	refs: readonly LedgerEntry[],
	author: LedgerAuthor,
): string | null {
	if (author.principal === "member" && author.member !== undefined) {
		const seat = view.members.find((candidate) => candidate.id === author.member);
		if (seat?.join !== undefined && seat.join.capabilities.propose !== true) {
			return `${author.member}'s runtime cannot post to the ledger`;
		}
	}
	switch (body.kind) {
		case "release": {
			const [claim] = refs;
			if (refs.length !== 1 || claim?.body.kind !== "claim") return "release cites exactly one claim in refs";
			if (!sameAuthor(claim.author, author)) return `${claim.id} is not your claim; release only your own`;
			const held = view.board.claims.find((candidate) => candidate.id === claim.id);
			return held?.active === true ? null : `${claim.id} is no longer held`;
		}
		case "review":
			return refs.length === 1 ? null : "review cites exactly the entry it reviews in refs";
		case "graph.propose":
			return checkGraphProposal(view, body);
		default:
			return null;
	}
}

function checkGraphProposal(view: CollectiveView, body: BodyOf<"graph.propose">): string | null {
	const keys = new Set<string>();
	for (const { key } of body.tasks) {
		if (keys.has(key)) return `graph.propose names key ${key} twice`;
		keys.add(key);
	}
	const known = new Set(view.tasks.map((task) => task.id));
	for (const { key, dependsOn } of body.tasks) {
		const absent = dependsOn.find((dep) => !keys.has(dep) && !known.has(dep));
		if (absent !== undefined) return `graph.propose task ${key} depends on ${missing(absent)}`;
	}
	return null;
}
