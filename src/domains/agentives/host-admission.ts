// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Checks on a host entry before it is appended. The host decided the fact; these refuse a fact the ledger contradicts
 * (an unknown seat, a stale base revision, a closed collective) and stamp the task revision it binds to.
 */
import type { HostBody, LedgerEntry } from "../../lib/worker-wire/agentives.js";
import { checkGraphEdit, missing } from "./admission.js";
import type { CollectiveView } from "./fold.js";

export interface HostStamp {
	task?: string;
	rev?: number;
}

interface HostDraftFacts {
	collective: string;
	body: HostBody;
	task?: string;
	refs?: string[];
}

const AFTER_CLOSE = new Set<HostBody["kind"]>(["collective.detach", "collective.collect", "collective.told"]);

/** The refusal text, or the task and revision the entry binds to. */
export function checkHostDraft(
	view: CollectiveView | undefined,
	draft: HostDraftFacts,
	lookup: (id: string) => LedgerEntry | undefined,
): string | HostStamp {
	if (draft.body.kind === "collective.open")
		return view === undefined ? {} : `collective ${draft.collective} already exists`;
	if (view === undefined) return missing(draft.collective);
	if (view.close !== undefined && !AFTER_CLOSE.has(draft.body.kind)) return `collective ${view.id} is closed`;
	const cited = draft.refs?.[0] === undefined ? undefined : lookup(draft.refs[0]);
	const ref = cited?.collective === view.id ? cited : undefined;
	return checkKind(view, draft, ref);
}

function hasSeat(view: CollectiveView, seat: string): boolean {
	return view.members.some((member) => member.id === seat);
}

function taskStamp(view: CollectiveView, task: string | undefined): string | HostStamp {
	if (task === undefined) return "the entry names no task";
	const found = view.tasks.find((candidate) => candidate.id === task);
	return found === undefined ? missing(task) : { task, rev: found.rev };
}

function attemptStamp(view: CollectiveView, attempt: string, member: string): string | HostStamp {
	const found = view.attempts.find((candidate) => candidate.id === attempt && candidate.member === member);
	if (found === undefined) return missing(`attempt ${attempt} of ${member}`);
	return {
		...(found.task === undefined ? {} : { task: found.task }),
		...(found.rev === undefined ? {} : { rev: found.rev }),
	};
}

function checkKind(view: CollectiveView, draft: HostDraftFacts, ref: LedgerEntry | undefined): string | HostStamp {
	const body = draft.body;
	switch (body.kind) {
		case "graph.revise":
			return checkGraphEdit(view, body) ?? {};
		case "task.assign":
			return checkAssign(view, draft.task, body.attempt);
		case "task.skip":
			return taskStamp(view, draft.task);
		case "member.join":
			return attemptStamp(view, body.attempt, body.member);
		case "attempt.end":
			if ((body.run === undefined) === (body.noRun === undefined))
				return "attempt.end names its run or why there was none";
			return attemptStamp(view, body.attempt, body.member);
		case "verdict":
			return checkVerdict(view, draft.task, body);
		case "decision":
			if (draft.refs?.length !== 1 || ref?.body.kind !== "verdict") return "decision cites its verdict in refs";
			return ref.body.outcome === "winner" ? {} : "decision requires a winner verdict";
		case "directive":
		case "grant":
			return hasSeat(view, body.kind === "directive" ? body.target : body.member)
				? {}
				: missing(body.kind === "directive" ? body.target : body.member);
		case "directive.ack":
			return ref?.body.kind === "directive" && ref.body.target === body.target
				? {}
				: "directive.ack cites its directive in refs";
		case "stop":
			return body.target === view.id || hasSeat(view, body.target) ? {} : missing(body.target);
		case "round.barrier":
			return checkBarrier(view, body);
		default:
			return {};
	}
}

function checkVerdict(
	view: CollectiveView,
	task: string | undefined,
	body: Extract<HostBody, { kind: "verdict" }>,
): string | HostStamp {
	if (body.outcome === "winner") {
		if (body.winner === undefined) return "winner verdict names the winning seat";
		if (!hasSeat(view, body.winner)) return missing(body.winner);
	} else if (body.winner !== undefined) {
		return "only a winner verdict names a winning seat";
	}
	return task === undefined ? {} : taskStamp(view, task);
}

function checkBarrier(view: CollectiveView, body: Extract<HostBody, { kind: "round.barrier" }>): string | HostStamp {
	if (view.policy.audience !== "round") return "round.barrier applies only to a round-audience collective";
	if (body.round !== view.round) return `round ${body.round} is not the round in progress (${view.round})`;
	const seen = new Set<string>();
	for (const seat of body.present) {
		if (!hasSeat(view, seat)) return missing(seat);
		if (seen.has(seat)) return `duplicate seat ${seat} in round.barrier`;
		seen.add(seat);
	}
	for (const item of body.missing) {
		if (!hasSeat(view, item.member)) return missing(item.member);
		if (seen.has(item.member)) return `duplicate seat ${item.member} in round.barrier`;
		seen.add(item.member);
	}
	return {};
}

function checkAssign(view: CollectiveView, task: string | undefined, attempt: string): string | HostStamp {
	const stamp = taskStamp(view, task);
	if (typeof stamp === "string") return stamp;
	const state = view.tasks.find((candidate) => candidate.id === task)?.state;
	if (state === "cancelled" || state === "skipped") return `task ${task} is ${state}`;
	if (view.attempts.some((candidate) => candidate.id === attempt)) return `attempt ${attempt} already exists`;
	return stamp;
}
