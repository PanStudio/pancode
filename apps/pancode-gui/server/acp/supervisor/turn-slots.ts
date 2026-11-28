// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import type { SessionDelta, Turn } from "../../../contracts/sessions.js";
import { AppProblem } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import { ENGINE_ENDED } from "../child-lifecycle.js";
import { acpProblem } from "../client.js";

/** The Supervisor members turn slots read and write. */
export interface TurnSlotsHost {
	readonly entries: Map<string, Entry>;
	readonly waiting: Entry[];
	readonly turnCapacity: number;
	publish(event: SessionDelta): void;
	revision(id: string): number;
	queue(id: string): Promise<unknown>;
}

/** Turns whose request is with an agent now. A replayed turn and a queued one hold no slot. */
export function runningTurns(host: TurnSlotsHost) {
	let count = 0;
	for (const entry of host.entries.values())
		if (entry.turnId !== null && entry.replay === null && !entry.queued) count++;
	return count;
}

/** Send queued turns to their agents, oldest first, while slots are free. */
export function admit(host: TurnSlotsHost) {
	while (host.waiting.length > 0 && runningTurns(host) < host.turnCapacity) {
		const entry = host.waiting.shift();
		const queued = entry?.queued;
		if (!entry || !queued || entry.turnId === null) continue;
		delete entry.queued;
		host.publish({
			type: "turn.admitted",
			payload: {
				resource: entry.id,
				revision: host.revision(entry.id),
				turnId: entry.turnId,
				startedAt: new Date().toISOString(),
			},
		});
		queued.admit();
	}
}

export function begin(
	host: TurnSlotsHost,
	entry: Entry,
	prompt: string,
	origin: "live" | "replay",
	id: string = randomUUID(),
	images = 0,
	files = 0,
	queued = false,
	/** A replayed turn's start as its ledger recorded it; never the current clock. */
	recordedAt: string | null = null,
) {
	const turn: Turn = {
		id,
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
	entry.turnId = id;
	entry.droppedFrames = 0;
	if (origin === "live" && hasQueue(entry)) {
		entry.queueEmpty = null;
		entry.queueVersion++;
	}
	host.publish({ type: "turn.started", payload: { resource: entry.id, revision: host.revision(entry.id), turn } });
	return id;
}

export function finish(
	host: TurnSlotsHost,
	entry: Entry,
	stopReason: string,
	usage: Turn["usage"],
	problem: Turn["problem"],
	finishedAt: string | null,
	details?: Turn["details"],
) {
	if (!entry.turnId) return;
	entry.permissions?.cancel();
	entry.interviews?.cancel();
	entry.elicitations?.cancel();
	host.publish({
		type: "turn.finished",
		payload: {
			resource: entry.id,
			revision: host.revision(entry.id),
			turnId: entry.turnId,
			stopReason,
			usage,
			problem,
			finishedAt,
			...(details ? { details } : {}),
		},
	});
	entry.turnId = null;
	delete entry.scheduled;
	delete entry.stopUnconfirmedAt;
	entry.activeAt = performance.now();
	const queued = entry.queued;
	if (queued) {
		delete entry.queued;
		const index = host.waiting.indexOf(entry);
		if (index >= 0) host.waiting.splice(index, 1);
		queued.drop();
	}
	if (entry.bound && !entry.closing && hasQueue(entry)) void host.queue(entry.id).catch(() => {});
	// Whatever ended this turn freed its slot.
	admit(host);
}

export function finishReplay(host: TurnSlotsHost, entry: Entry) {
	const reason = entry.replayStopReason ?? "end_turn";
	const problem =
		reason === "error" ? new AppProblem("upstream_acp", "The recorded turn ended with an error.").problem : null;
	finish(host, entry, reason, entry.replayUsage ?? null, problem, entry.replayFinishedAt ?? null, entry.replayDetails);
	delete entry.replayStopReason;
	delete entry.replayFinishedAt;
	delete entry.replayDetails;
	delete entry.replayUsage;
}

export function failTurn(host: TurnSlotsHost, entry: Entry, problem: AppProblem) {
	finish(host, entry, "failed", null, problem.problem, new Date().toISOString());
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
