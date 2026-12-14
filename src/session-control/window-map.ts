// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The window map (#65): every tab and pane of the PanCode window with what runs in it, who opened it and its state.
 *
 * The surfaces come from the terminal host's registry, which the window's `list` fills and its event stream keeps
 * current. This module joins them to what the sessions' heartbeats and the run ledger say, in one place, so no reader
 * matches tabs to sessions or runs on its own. It is the whole window: which reader may see which part is decided
 * where a reader asks for it, and today only the person's own views (strip, rail, Agents hub) do.
 */
import type { SurfaceState } from "../core/views/surface-state.js";
import type { TerminalEntry, TerminalSnapshot } from "../tools/terminal-registry.js";

/** What runs in a surface, as far as the window's tags, the heartbeats and this process's own opens can tell. */
export type SurfaceContent =
	| { readonly kind: "session"; readonly sessionId: string }
	| { readonly kind: "run"; readonly runId: string }
	| { readonly kind: "command" }
	| { readonly kind: "view" }
	| { readonly kind: "unknown" };

export interface WindowSurface {
	/** The surface as the registry lists it: its ids, tab, title, folder, focus and exit. Entries keep view order. */
	readonly entry: TerminalEntry;
	/** The session whose tag the surface carries, which is the session that opened it; null when the person did. */
	readonly openedBy: string | null;
	readonly content: SurfaceContent;
	/** Null when nothing reports a state for what runs here. */
	readonly state: SurfaceState | null;
}

/** What the map joins the surfaces to. Each answers null for something it does not know. */
export interface WindowMapFacts {
	/** The live session drawing into a pane, by the pane its heartbeat names. */
	sessionInPane(paneId: string): { readonly id: string; readonly state: SurfaceState } | null;
	runState(runId: string): SurfaceState | null;
}

function surfaceOf(entry: TerminalEntry, selfSessionId: string | null, facts: WindowMapFacts): WindowSurface {
	const openedBy = entry.owned ? selfSessionId : entry.ownerSession;
	const session = entry.paneId === null ? null : facts.sessionInPane(entry.paneId);
	if (session !== null)
		return { entry, openedBy, content: { kind: "session", sessionId: session.id }, state: session.state };
	if (entry.run !== undefined)
		return { entry, openedBy, content: { kind: "run", runId: entry.run }, state: facts.runState(entry.run) };
	if (entry.launch === "command") {
		const state = entry.exited === undefined ? "working" : entry.exited.code === 0 ? "done" : "failed";
		return { entry, openedBy, content: { kind: "command" }, state };
	}
	const content: SurfaceContent =
		entry.launch === null || entry.launch === "panos" ? { kind: "unknown" } : { kind: "view" };
	return { entry, openedBy, content, state: null };
}

/** Join the registry's surfaces to the facts, in the registry's order: each tab, then its panes. */
export function windowMap(
	snapshot: TerminalSnapshot,
	selfSessionId: string | null,
	facts: WindowMapFacts,
): WindowSurface[] {
	return snapshot.entries.map((entry) => surfaceOf(entry, selfSessionId, facts));
}
