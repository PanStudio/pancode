// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Turn } from "../../../contracts/sessions.js";

/** What a replayed turn's frames say its ledger recorded. */
type RecordedTurn = Pick<Turn, "details"> &
	Partial<Pick<Turn, "usage" | "finishedAt">> & { readonly stopReason: string };

/** `stop` is what the person asked and the agent has not refused; a second stop of an unconfirmed one forces it. */
type Stoppable = { readonly turnId: string; readonly stop?: "asked" | "unconfirmed" };

/** In the task and waiting for a slot. `admit` sends it to the agent; `done` runs once, when its turn has ended. */
export type QueuedTurn = { readonly kind: "queued"; readonly turnId: string; admit(): void; done(): void };

/** A message, or a shell line, which has no `message` to go back to. */
type Sent = Stoppable & { readonly message?: QueuedTurn };

/**
 * Sent before this server saw a job's turn open. The agent runs one turn at a time, so it had already answered this
 * one or it refuses it, and only its reply says which.
 */
type CrossedTurn = Sent & { readonly kind: "crossed" };

/** A turn this server holds open. */
export type OpenTurn =
	/** A recorded turn arriving as frames, after a load or a branch change. */
	| (Stoppable & { readonly kind: "replaying"; readonly recorded: RecordedTurn })
	| QueuedTurn
	/** The agent has it. */
	| (Sent & { readonly kind: "running" })
	| CrossedTurn
	/**
	 * A job's turn. No `session/prompt` brackets it; `job.changed` does. The agent starts one whatever waits here, so the
	 * turn it went ahead of stands `behind` it and is the session's turn again after it.
	 */
	| (Stoppable & { readonly kind: "scheduled"; readonly jobId: string; readonly behind?: QueuedTurn | CrossedTurn });

export type TurnLife = { readonly kind: "idle"; readonly turnId: null } | OpenTurn;

type TurnEvent =
	| { readonly kind: "begin"; readonly turn: OpenTurn }
	| { readonly kind: "record"; readonly recorded: Partial<RecordedTurn> }
	| { readonly kind: "admit" }
	/** The agent refused the message, so it waits for a slot again, unless the person stopped it. */
	| { readonly kind: "put-back" }
	/** `asked` comes before the request goes out: a job's turn can close in the same read as the reply. */
	| { readonly kind: "stop"; readonly stop: "asked" | "unconfirmed" | "refused" }
	| { readonly kind: "end"; readonly turnId: string | null };

export const IDLE: TurnLife = { kind: "idle", turnId: null };

/** The open turn `turnId` names: the session's own, or the one behind it. */
export function heldTurn(turn: TurnLife, turnId: string | null): OpenTurn | undefined {
	if (turn.kind === "idle") return undefined;
	if (turn.turnId === turnId) return turn;
	return turn.kind === "scheduled" && turn.behind?.turnId === turnId ? turn.behind : undefined;
}

/**
 * Moves a session's turn. An ended turn must never leave anything behind that refuses the next one, and an open turn
 * must never be replaced by another: it ends first, or stands behind a job's. A refused event returns `turn` itself.
 *
 *              begin                record     admit    put-back  stop       end
 *   idle       the turn             refused    refused  refused   refused    refused
 *   replaying  refused              replaying  refused  refused   replaying  idle
 *   queued     a job's, this behind refused    running  refused   refused    idle
 *   running    a job's, this behind refused    refused  queued    running    idle
 *   crossed    a job's, this behind refused    refused  queued    crossed    idle
 *   scheduled  refused              refused    refused  scheduled scheduled  the one behind it, else idle
 *
 * `put-back` and `end` reach the turn behind a job's as well, and leave the job's turn as it is. A message that
 * carries `stop` must never be sent again, so its `put-back` is refused and it ends.
 */
export function nextTurn(turn: TurnLife, event: TurnEvent): TurnLife {
	switch (event.kind) {
		case "begin":
			if (turn.kind === "idle") return event.turn;
			if (event.turn.kind !== "scheduled" || turn.kind === "replaying" || turn.kind === "scheduled") return turn;
			return { ...event.turn, behind: turn.kind === "running" ? { ...turn, kind: "crossed" } : turn };
		case "record":
			return turn.kind === "replaying" ? { ...turn, recorded: { ...turn.recorded, ...event.recorded } } : turn;
		case "admit":
			return turn.kind === "queued" ? { kind: "running", turnId: turn.turnId, message: turn } : turn;
		case "put-back": {
			const sent = turn.kind === "scheduled" ? turn.behind : turn;
			if ((sent?.kind !== "crossed" && sent?.kind !== "running") || sent.stop || !sent.message) return turn;
			return turn.kind === "scheduled" ? { ...turn, behind: sent.message } : sent.message;
		}
		case "stop": {
			if (turn.kind === "idle" || turn.kind === "queued") return turn;
			const { stop: _stop, ...unasked } = turn;
			return event.stop === "refused" ? unasked : { ...unasked, stop: event.stop };
		}
		case "end": {
			if (turn.kind !== "scheduled") return turn.turnId === event.turnId ? IDLE : turn;
			const { behind, ...job } = turn;
			if (job.turnId === event.turnId) return behind ?? IDLE;
			return behind?.turnId === event.turnId ? job : turn;
		}
	}
}
