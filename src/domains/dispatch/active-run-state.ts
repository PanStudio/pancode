// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where a run this process owns stands between its spawn and its seal, and what stopped it. The dispatch bundle holds
 * one per active run; the watchdog, the snapshot, the budget stop and settlement ask it.
 *
 * Must never: a run without a worker is judged by that worker's heartbeat, or a stop changes who made it. A stall is
 * refused once the worker exited, and the first stop stands: a cancel after a timeout stays a timeout, and a run the
 * watchdog killed seals `stalled` whoever cancels it next.
 */
import type { AbortReason } from "./contract.js";

type ActiveRunStop =
	/** `reason` is null for an operator's cancel that gave none. */
	| { readonly by: "abort"; readonly reason: AbortReason | null }
	/** The watchdog found the worker silent and killed it. */
	| { readonly by: "stall" };

export interface ActiveRunState {
	/** After `exited` the host checks run here; on `card` the operator decides; from `sealing` nothing can be undone. */
	readonly at: "working" | "exited" | "card" | "sealing";
	readonly stop: ActiveRunStop | null;
}

export type ActiveRunEvent =
	| { readonly type: "exited" | "card-opened" | "card-closed" | "seal" | "stall" }
	| { readonly type: "abort"; readonly reason: AbortReason | null };

/** Where each event takes a run. An event a place does not name is refused. A stop keeps the place; the exit moves it on. */
const NEXT: Readonly<
	Record<ActiveRunState["at"], Readonly<Partial<Record<ActiveRunEvent["type"], ActiveRunState["at"]>>>>
> = {
	working: { exited: "exited", seal: "sealing", abort: "working", stall: "working" },
	exited: { "card-opened": "card", seal: "sealing", abort: "exited" },
	card: { "card-closed": "exited", seal: "sealing", abort: "card" },
	sealing: {},
};

export const WORKING: ActiveRunState = { at: "working", stop: null };

/** Apply one event to a run. False when the run refused it. */
export function moveActiveRun(run: { state: ActiveRunState }, event: ActiveRunEvent): boolean {
	const at = NEXT[run.state.at][event.type];
	if (at === undefined) return false;
	let { stop } = run.state;
	if (event.type === "abort" || event.type === "stall") {
		if (stop !== null) return false;
		stop = event.type === "abort" ? { by: "abort", reason: event.reason } : { by: "stall" };
	}
	run.state = { at, stop };
	return true;
}

/** Whether a bound may still stop the run: nothing stopped it, and it is neither on a card nor sealing. */
export function activeRunStoppable({ at, stop }: ActiveRunState): boolean {
	return stop === null && (at === "working" || at === "exited");
}

/** Whether a cancel or a bound stopped the run; a stalled worker's run was not canceled. */
export function activeRunAborted({ stop }: ActiveRunState): boolean {
	return stop?.by === "abort";
}

/** What a stopped run reads as in the snapshot and in a refusal. */
export function activeRunPhase({ stop }: ActiveRunState): "running" | "aborting" | "terminating" {
	return stop === null ? "running" : stop.by === "abort" ? "aborting" : "terminating";
}

/** The stop as termination evidence. */
export function stopEvidence({ stop }: ActiveRunState) {
	const reason = stop?.by === "abort" ? stop.reason : null;
	return {
		abortedByOperator: stop?.by === "abort",
		abortCause: reason?.cause ?? null,
		abortDetail: reason?.detail ?? null,
		stallKilled: stop?.by === "stall",
	};
}
