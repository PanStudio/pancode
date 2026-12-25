// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Turn } from "../../../contracts/sessions.js";

/** What a replayed turn's frames say its ledger recorded. */
type RecordedTurn = Pick<Turn, "details"> &
	Partial<Pick<Turn, "usage" | "finishedAt">> & { readonly stopReason: string };

/** Set when a stop went unconfirmed; a second stop of the same turn forces it. */
type Stoppable = { readonly turnId: string; readonly stopUnconfirmed?: true };

/** A turn this server holds open. */
export type OpenTurn =
	/** A recorded turn arriving as frames, after a load or a branch change. */
	| (Stoppable & { readonly kind: "replaying"; readonly recorded: RecordedTurn })
	/** In the task and waiting for a slot: `admit` sends it to the agent, `drop` gives it up. */
	| { readonly kind: "queued"; readonly turnId: string; admit(): void; drop(): void }
	/** A message or a shell line the agent has. */
	| (Stoppable & { readonly kind: "running" })
	/** A job's turn. No `session/prompt` brackets it; `job.changed` does. */
	| (Stoppable & { readonly kind: "scheduled"; readonly jobId: string });

export type TurnLife = { readonly kind: "idle"; readonly turnId: null } | OpenTurn;

type TurnEvent =
	| { readonly kind: "begin"; readonly turn: OpenTurn }
	| { readonly kind: "record"; readonly recorded: Partial<RecordedTurn> }
	| { readonly kind: "admit" }
	| { readonly kind: "stop-unconfirmed" }
	| { readonly kind: "end" };

export const IDLE: TurnLife = { kind: "idle", turnId: null };

/**
 * Moves a session's turn. An ended turn must never leave anything behind that refuses the next one, and an open turn
 * must never be replaced by another: it ends first. A refused event returns `turn` itself.
 *
 *              begin     record     admit    stop-unconfirmed  end
 *   idle       the turn  refused    refused  refused           refused
 *   replaying  refused   replaying  refused  replaying         idle
 *   queued     refused   refused    running  refused           idle
 *   running    refused   refused    refused  running           idle
 *   scheduled  refused   refused    refused  scheduled         idle
 */
export function nextTurn(turn: TurnLife, event: TurnEvent): TurnLife {
	switch (event.kind) {
		case "begin":
			return turn.kind === "idle" ? event.turn : turn;
		case "record":
			return turn.kind === "replaying" ? { ...turn, recorded: { ...turn.recorded, ...event.recorded } } : turn;
		case "admit":
			return turn.kind === "queued" ? { kind: "running", turnId: turn.turnId } : turn;
		case "stop-unconfirmed":
			return turn.kind === "idle" || turn.kind === "queued" ? turn : { ...turn, stopUnconfirmed: true };
		case "end":
			return IDLE;
	}
}
