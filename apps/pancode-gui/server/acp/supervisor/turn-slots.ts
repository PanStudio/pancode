// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionDelta, SessionSnapshot, Turn } from "../../../contracts/sessions.js";
import { AppProblem } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import { ENGINE_ENDED } from "../child-lifecycle.js";
import { acpProblem } from "../client.js";
import { heldTurn, nextTurn, type OpenTurn } from "./turn-life.js";

/** The Supervisor members turn slots read and write. */
export interface TurnSlotsHost {
	readonly entries: Map<string, Entry>;
	readonly waiting: Entry[];
	readonly snapshots: Map<string, SessionSnapshot>;
	readonly turnCapacity: number;
	publish(event: SessionDelta): void;
	revision(id: string): number;
	queue(id: string): Promise<unknown>;
}

/** Turns whose request is with an agent now. A replayed turn and a queued one hold no slot. */
export function runningTurns(host: TurnSlotsHost) {
	let count = 0;
	for (const entry of host.entries.values())
		if (entry.turn.kind === "running" || entry.turn.kind === "crossed" || entry.turn.kind === "scheduled") count++;
	return count;
}

/** Send queued turns to their agents, oldest first, while slots are free. */
export function admit(host: TurnSlotsHost) {
	while (runningTurns(host) < host.turnCapacity) {
		// One behind a job's turn, or in a task nobody controls, keeps its place in the line, and a child on its way out
		// takes nothing more.
		const entry = host.waiting.find((row) => row.turn.kind === "queued" && !row.unheld && !row.closing && !row.parking);
		if (entry?.turn.kind !== "queued") return;
		const { turn } = entry;
		host.waiting.splice(host.waiting.indexOf(entry), 1);
		entry.turn = nextTurn(turn, { kind: "admit" });
		host.publish({
			type: "turn.admitted",
			payload: {
				resource: entry.id,
				revision: host.revision(entry.id),
				turnId: turn.turnId,
				startedAt: new Date().toISOString(),
			},
		});
		turn.admit();
	}
}

/** Records and publishes a turn; false when the session holds one that this one cannot open beside. */
export function begin(
	host: TurnSlotsHost,
	entry: Entry,
	prompt: string,
	open: OpenTurn,
	images = 0,
	files = 0,
	/** A replayed turn's start as its ledger recorded it; never the current clock. */
	recordedAt: string | null = null,
) {
	const held = entry.turn;
	entry.turn = nextTurn(held, { kind: "begin", turn: open });
	if (entry.turn === held) return false;
	const origin = open.kind === "replaying" ? "replay" : "live";
	const queued = open.kind === "queued";
	const turn: Turn = {
		id: open.turnId,
		prompt,
		origin,
		status: "running",
		startedAt: origin === "live" ? (queued ? null : new Date().toISOString()) : recordedAt,
		finishedAt: null,
		stopReason: null,
		usage: null,
		problem: null,
		...(images > 0 ? { images } : {}),
		...(files > 0 ? { files } : {}),
		...(queued ? { queued: true as const } : {}),
	};
	entry.droppedFrames = 0;
	if (origin === "live" && hasQueue(entry)) {
		entry.queueEmpty = null;
		entry.queueVersion++;
	}
	host.publish({ type: "turn.started", payload: { resource: entry.id, revision: host.revision(entry.id), turn } });
	return true;
}

/**
 * Puts a message the agent refused for a job's turn, or because control had moved on, back in the line, first: it held
 * a slot. False for any other refusal and for a message the person stopped.
 */
export function putBack(host: TurnSlotsHost, entry: Entry, turnId: string, { problem }: AppProblem) {
	const row = host.snapshots.get(entry.id)?.turns.find((turn) => turn.id === turnId);
	const sent = heldTurn(entry.turn, turnId)?.kind;
	if (problem.code !== "conflict" || !row || !(sent === "crossed" || (sent === "running" && problem.controlRefusal)))
		return false;
	const held = entry.turn;
	entry.turn = nextTurn(held, { kind: "put-back" });
	if (entry.turn === held) return false;
	host.waiting.unshift(entry);
	host.publish({
		type: "turn.started",
		payload: {
			resource: entry.id,
			revision: host.revision(entry.id),
			turn: { ...row, startedAt: null, queued: true },
		},
	});
	admit(host);
	return true;
}

/** Ends the open turn `turnId` names, the session's own or the one behind a job's; any other has ended already. */
export function finish(
	host: TurnSlotsHost,
	entry: Entry,
	turnId: string | null,
	stopReason: string,
	usage: Turn["usage"],
	problem: Turn["problem"],
	finishedAt: string | null,
	details?: Turn["details"],
) {
	const turn = heldTurn(entry.turn, turnId);
	if (!turn) return;
	// What the agent asks belongs to the turn it runs, never to one behind it.
	if (turn === entry.turn) {
		entry.permissions?.cancel();
		entry.interviews?.cancel();
		entry.elicitations?.cancel();
		entry.droppedFrames = 0;
	}
	host.publish({
		type: "turn.finished",
		payload: {
			resource: entry.id,
			revision: host.revision(entry.id),
			turnId: turn.turnId,
			stopReason,
			usage,
			problem,
			finishedAt,
			...(details ? { details } : {}),
		},
	});
	entry.turn = nextTurn(entry.turn, { kind: "end", turnId });
	entry.activeAt = performance.now();
	if (turn.kind === "queued") {
		const index = host.waiting.indexOf(entry);
		if (index >= 0) host.waiting.splice(index, 1);
		turn.done();
	} else if (turn.kind === "running" || turn.kind === "crossed") turn.message?.done();
	if (entry.bound && !entry.closing && hasQueue(entry)) void host.queue(entry.id).catch(() => {});
	// Whatever ended this turn freed its slot.
	admit(host);
}

/** Ends the replayed turn, if one is open. The next one, or the end of the replay, says it is complete. */
export function finishReplay(host: TurnSlotsHost, entry: Entry) {
	if (entry.turn.kind !== "replaying") return;
	const { stopReason, usage = null, finishedAt = null, details } = entry.turn.recorded;
	const problem =
		stopReason === "error" ? new AppProblem("upstream_acp", "The recorded turn ended with an error.").problem : null;
	finish(host, entry, entry.turn.turnId, stopReason, usage, problem, finishedAt, details);
}

export function failTurn(host: TurnSlotsHost, entry: Entry, turnId: string | null, problem: AppProblem) {
	const turn = heldTurn(entry.turn, turnId);
	// The person had stopped it and the agent then refused it, so it ends as they asked: nothing failed.
	const stopped =
		(turn?.kind === "crossed" || turn?.kind === "running") && turn.stop && problem.problem.code === "conflict";
	const [stopReason, shown] = stopped ? ["cancelled", null] : ["failed", problem.problem];
	finish(host, entry, turnId, stopReason, null, shown, new Date().toISOString());
}

/** A prompt that failed because the child ended on its own says so, rather than repeating the transport's words. */
export function turnFailure(entry: Entry, error: unknown) {
	return entry.client.transport.closed && !entry.closing
		? new AppProblem("upstream_acp", ENGINE_ENDED)
		: acpProblem(error);
}

export function hasQueue(entry: Entry) {
	return entry.client.capabilities.steering?.main === true || entry.client.capabilities.queue !== undefined;
}
