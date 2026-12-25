// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { holdsSession } from "../../../contracts/context-work.js";
import type { SessionSnapshot } from "../../../contracts/sessions.js";
import { AppProblem } from "../../services/problem.js";
import type { Entry } from "../child-entry.js";
import type { AcpClient } from "../client.js";

/** Work that holds a session between its turns. */
export type SessionWork =
	/** A context command sent from here, until it answers. */
	| { readonly kind: "context" }
	/** A handoff document is being drawn up; a request now would make it describe a moving session. */
	| { readonly kind: "drafting" }
	/**
	 * A branch change in flight. Its replay arrives before its response: a fork's or a handoff's under the new
	 * session's id, which moves this child to that id, and a switch's under the same id, after the old transcript
	 * is cleared. `arrived` is set once either has happened.
	 */
	| { readonly kind: "moving"; arrived: boolean; readonly moved: Moved }
	| { readonly kind: "switching"; arrived: boolean };

/** Told the new session's id before anyone else hears of it. */
export type Moved = (sessionId: string, child: AcpClient) => void;

interface SnapshotHost {
	snapshot(id: string): SessionSnapshot;
}

type Occupant = "turn" | "configuring" | SessionWork["kind"];

const OCCUPIED: Record<Exclude<Occupant, "turn">, string> = {
	configuring: "Session configuration is being changed.",
	moving: "The conversation is moving to another branch.",
	switching: "The conversation is moving to another branch.",
	drafting: "PanCode is drawing up a handoff for this conversation.",
	context: "Context work is running in this session. Wait for it or stop it.",
};

/**
 * What holds a session now, or null when it is free. Two operations that each need the conversation still must never
 * run in it at once, so every one of them asks here and none keeps a list of its own. Only what the agent refuses
 * too may be refused here.
 *
 *                                              turn     configuring  moving, switching, drafting, context
 *   message, shell line, context command       refused  refused      refused
 *   branch change, handoff, fleet run          refused  refused      refused
 *   reload, decision, snapshot restore         refused  refused      refused
 *   configuration change                       refused  refused      taken, as the agent takes it
 */
export function occupant(host: SnapshotHost, entry: Entry): Occupant | null {
	if (entry.turn.kind !== "idle") return "turn";
	if (entry.configuring) return "configuring";
	if (entry.work) return entry.work.kind;
	// A context command from another client of the session is known here only by the operation it opened.
	return holdsSession(host.snapshot(entry.id).contextWork?.active) ? "context" : null;
}

/** Refuses an operation while anything holds the session. `turn` is the operation's own words for an open turn. */
export function requireFree(host: SnapshotHost, entry: Entry, turn: string) {
	const held = occupant(host, entry);
	if (held !== null) throw new AppProblem("conflict", held === "turn" ? turn : OCCUPIED[held]);
}

/** Whether ending the child would cut something off: what holds the session, or context work that runs beside it. */
export function engaged(host: SnapshotHost, entry: Entry) {
	return occupant(host, entry) !== null || !!host.snapshot(entry.id).contextWork?.active;
}
