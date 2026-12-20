// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure admission checks against a collective's folded state. Each returns the refusal text or null. A target the
 * proposer cannot see reads exactly as one that does not exist.
 */
import type { BodyOf, LedgerAuthor, LedgerEntry, ProposedBody } from "../../lib/worker-wire/agentives.js";
import { type CollectiveView, type TaskView, TERMINAL } from "./fold.js";

export function missing(id: string): string {
	return `${id} does not exist`;
}

function normalizeWritePrefix(value: string): string {
	const stripped = value
		.trim()
		.replace(/\\/gu, "/")
		.replace(/^\.\/+/u, "")
		.replace(/\/+$/u, "");
	return stripped === "" || stripped === "." ? "." : stripped;
}

function writePrefixContained(candidate: string, allowed: readonly string[]): boolean {
	const normalized = normalizeWritePrefix(candidate);
	for (const entry of allowed) {
		const base = normalizeWritePrefix(entry);
		if (base === ".") return true;
		if (normalized === base || normalized.startsWith(`${base}/`)) return true;
	}
	return false;
}

/**
 * Whether `next` widens a task's declared write boundary relative to `current`.
 * An empty `writes` array means read-only (no writes declared), so adding any path widens it.
 */
export function writesWiden(current: readonly string[], next: readonly string[]): boolean {
	for (const path of next) {
		if (!writePrefixContained(path, current)) return true;
	}
	return false;
}

function taskSeat(view: CollectiveView, taskId: string): string | null {
	for (let index = view.attempts.length - 1; index >= 0; index -= 1) {
		const attempt = view.attempts[index];
		if (attempt?.task === taskId) return attempt.member;
	}
	return null;
}

function taskVisibleToSeat(view: CollectiveView, taskId: string, seat: string): boolean {
	if (view.policy.audience === "all") return true;
	const owner = taskSeat(view, taskId);
	if (owner === null || owner === seat) return true;
	if (view.policy.audience === "slot") return false;
	// Under `round` audience, another seat's task is visible only once a barrier closed its round.
	const barrieredRounds = view.barriers.length;
	if (barrieredRounds === 0) return false;
	const task = view.tasks.find((candidate) => candidate.id === taskId);
	return task?.state === "done" && view.barriers.some((barrier) => barrier.present.includes(owner));
}

/** A graph edit applies whole or not at all (spec 5.2). */
export function checkGraphEdit(view: CollectiveView, edit: BodyOf<"graph.revise">): string | null {
	if (view.close !== undefined) return `collective ${view.id} is closed`;
	const tasks = new Map(view.tasks.map((task) => [task.id, task]));
	const deps = new Map(view.tasks.map((task) => [task.id, task.def.dependsOn]));
	const touched = new Set<string>();
	const cancelledNow = new Set<string>();
	const addedOrEdited = new Set<string>();

	for (const { task, def } of edit.add) {
		if (deps.has(task)) return `task ${task} already exists`;
		deps.set(task, def.dependsOn);
		touched.add(task);
		addedOrEdited.add(task);
	}
	for (const change of edit.revise) {
		if (touched.has(change.task)) return `edit targets task ${change.task} more than once`;
		touched.add(change.task);
		const problem = checkRevision(tasks.get(change.task), change, change.def.writes);
		if (problem !== null) return problem;
		deps.set(change.task, change.def.dependsOn);
		addedOrEdited.add(change.task);
	}
	for (const change of edit.rewire) {
		if (touched.has(change.task)) return `edit targets task ${change.task} more than once`;
		touched.add(change.task);
		const problem = checkRevision(tasks.get(change.task), { ...change, onRunning: "refuse" });
		if (problem !== null) return problem;
		deps.set(change.task, change.dependsOn);
		addedOrEdited.add(change.task);
	}
	for (const taskId of edit.cancel) {
		if (touched.has(taskId)) return `edit targets task ${taskId} more than once`;
		touched.add(taskId);
		const task = tasks.get(taskId);
		if (task === undefined) return missing(taskId);
		if (TERMINAL.has(task.state)) {
			return `task ${taskId} already settled (${task.state}); cannot cancel`;
		}
		cancelledNow.add(taskId);
	}
	for (const [taskId, upstream] of deps) {
		const absent = upstream.find((dep) => !deps.has(dep));
		if (absent !== undefined) return `task ${taskId} depends on ${missing(absent)}`;
		if (addedOrEdited.has(taskId)) {
			const cancelledDep = upstream.find((dep) => {
				if (cancelledNow.has(dep)) return true;
				const existing = tasks.get(dep);
				return existing !== undefined && (existing.state === "cancelled" || existing.state === "skipped");
			});
			if (cancelledDep !== undefined) return `task ${taskId} depends on cancelled task ${cancelledDep}`;
		}
		if (view.policy.audience !== "all" && addedOrEdited.has(taskId)) {
			const seat = taskSeat(view, taskId);
			for (const dep of upstream) {
				const depSeat = taskSeat(view, dep);
				if (view.policy.audience === "slot" && depSeat !== null && (seat === null || depSeat !== seat)) {
					return `task ${taskId} depends on out-of-audience task ${dep}`;
				}
				if (seat !== null && !taskVisibleToSeat(view, dep, seat)) {
					return `task ${taskId} depends on out-of-audience task ${dep}`;
				}
			}
		}
	}
	const cycle = findCycle(deps);
	return cycle === null ? null : `the edit makes a dependency cycle through ${cycle}`;
}

function checkRevision(
	task: TaskView | undefined,
	change: { task: string; base: number; onRunning: "refuse" | "restart" },
	nextWrites?: readonly string[],
): string | null {
	if (task === undefined) return missing(change.task);
	if (TERMINAL.has(task.state)) {
		return `task ${change.task} is already ${task.state}; cannot revise settled work`;
	}
	if (change.base !== task.rev) {
		return `task ${change.task} is at revision ${task.rev}; the edit was made against revision ${change.base}`;
	}
	const started = task.state === "running" || task.state === "assigned";
	if (started && nextWrites !== undefined && writesWiden(task.def.writes, nextWrites)) {
		return `cannot widen the sandbox of started task ${change.task}`;
	}
	if (change.onRunning === "refuse" && started) {
		return `task ${change.task} has a started attempt; edit it with on_running="restart" or send a directive`;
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
			if (claim.collective !== view.id || !sameAuthor(claim.author, author))
				return `${claim.id} is not your claim; release only your own`;
			const held = view.board.claims.find((candidate) => candidate.id === claim.id);
			return held?.active === true ? null : `${claim.id} is no longer held`;
		}
		case "review":
			return refs.length === 1 ? null : "review cites exactly the entry it reviews in refs";
		case "graph.propose":
			return checkGraphProposal(view, body, author);
		case "submit": {
			if (author.principal !== "member" || author.member === undefined)
				return "only a seated collective member may submit";
			if (view.policy.form !== "peers") return "mid-run submit is only supported in a peers collective";
			const seat = view.members.find((candidate) => candidate.id === author.member);
			if (seat?.join?.worktree !== true)
				return `${author.member} is not running in its own worktree; mid-run submit requires a worktree member`;
			return null;
		}
		default:
			return null;
	}
}

function checkGraphProposal(view: CollectiveView, body: BodyOf<"graph.propose">, author: LedgerAuthor): string | null {
	const keys = new Set<string>();
	const proposedDeps = new Map<string, readonly string[]>();
	for (const { key, dependsOn } of body.tasks) {
		if (keys.has(key)) return `graph.propose names key ${key} twice`;
		keys.add(key);
		proposedDeps.set(key, dependsOn);
	}
	const known = new Set(view.tasks.map((task) => task.id));
	const memberSeat = author.principal === "member" ? author.member : undefined;
	for (const { key, dependsOn } of body.tasks) {
		const absent = dependsOn.find((dep) => {
			if (keys.has(dep)) return false;
			if (!known.has(dep)) return true;
			return memberSeat !== undefined && !taskVisibleToSeat(view, dep, memberSeat);
		});
		if (absent !== undefined) return `graph.propose task ${key} depends on ${missing(absent)}`;
	}
	const cycle = findCycle(proposedDeps);
	return cycle === null ? null : `graph.propose forms a dependency cycle through ${cycle}`;
}
