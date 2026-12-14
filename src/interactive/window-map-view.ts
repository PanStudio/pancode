// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The window map as this session's own views read it (#65): the side rail and the Agents hub ask it which agent has a
 * tab and which tabs are hidden (#63), and it marks the tabs of commands this session opened, which have no process of
 * their own to report a state.
 *
 * Nothing is asked of the window until a view first reads the map. From then the terminal host's event stream keeps
 * it current, and the heartbeats are re-read at most once a second.
 */
import { markPantermTab } from "../lib/panterm/control.js";
import type { PantermTabStatus } from "../lib/panterm/control-types.js";
import type { TerminalHost } from "../session-control/terminal-host.js";
import { liveWindowFacts, type WindowMapFacts, type WindowSurface, windowMap } from "../tools/window-map.js";

const FACTS_MAX_AGE_MS = 1_000;

interface WindowMapViewDeps {
	sessionId(): string | null;
	runState: WindowMapFacts["runState"];
	/** The map changed; repaint what shows it. */
	onChange(): void;
}

export interface WindowMapView {
	/** Undefined before the first snapshot, null for an address without a surface. */
	surface(address: string): WindowSurface | null | undefined;
	/** The tabs with no place in the strip (#63), in the window's order; empty until the window was listed. */
	hiddenTabs(): ReadonlyArray<WindowSurface>;
	dispose(): void;
}

export function createWindowMapView(host: TerminalHost, deps: WindowMapViewDeps): WindowMapView {
	let asked = false;
	let memo: { at: number; surfaces: WindowSurface[] } | null = null;
	let facts: WindowMapFacts | undefined;
	let refreshFacts = 0;
	const marked = new Map<string, { wanted: PantermTabStatus; sent: PantermTabStatus | null; sending: boolean }>();
	let disposed = false;

	const pumpMark = async (
		paneId: string,
		entry: { wanted: PantermTabStatus; sent: PantermTabStatus | null; sending: boolean },
	): Promise<void> => {
		if (entry.sending) return;
		entry.sending = true;
		while (!disposed && entry.sent !== entry.wanted && marked.get(paneId) === entry) {
			const next = entry.wanted;
			// Best effort: a tab that closed in between refuses the mark, and nothing depends on it.
			await markPantermTab(paneId, next);
			entry.sent = next;
		}
		entry.sending = false;
	};

	/** A command's tab has no PanCode in it to say how it stands, so the session that opened it marks it. */
	const markCommandTabs = (surfaces: ReadonlyArray<WindowSurface>): void => {
		const self = deps.sessionId();
		const live = new Set<string>();
		for (const { entry, openedBy, content, state } of surfaces) {
			if (content.kind !== "command" || state === null || !entry.owned || !entry.paneId || openedBy !== self) continue;
			live.add(entry.paneId);
			let slot = marked.get(entry.paneId);
			if (slot === undefined) {
				slot = { wanted: state, sent: null, sending: false };
				marked.set(entry.paneId, slot);
			} else if (slot.wanted === state) continue;
			else slot.wanted = state;
			void pumpMark(entry.paneId, slot);
		}
		for (const pane of marked.keys()) if (!live.has(pane)) marked.delete(pane);
	};

	const changed = (): void => {
		memo = null;
		const surfaces = read();
		if (surfaces !== null) markCommandTabs(surfaces);
		deps.onChange();
	};
	const stop = host.onChange(changed);

	const read = (): ReadonlyArray<WindowSurface> | null => {
		const now = performance.now();
		if (memo !== null && now - memo.at < FACTS_MAX_AGE_MS) return memo.surfaces;
		const snapshot = host.current();
		if (snapshot === null) {
			if (!asked) {
				asked = true;
				void host.snapshot().then((listed) => {
					if (listed.ok) changed();
					else if (listed.kind !== "unavailable" && listed.kind !== "refused" && listed.kind !== "not-running")
						asked = false;
				});
			}
			return null;
		}
		if (!facts || now >= refreshFacts) {
			facts = liveWindowFacts(deps.runState);
			refreshFacts = now + FACTS_MAX_AGE_MS;
		}
		const surfaces = windowMap(snapshot, deps.sessionId(), facts);
		memo = { at: now, surfaces };
		return surfaces;
	};

	return {
		surface(address) {
			const surfaces = read();
			if (surfaces === null) return undefined;
			const [kind, id] = [address.slice(0, address.indexOf(":")), address.slice(address.indexOf(":") + 1)];
			return (
				surfaces.find(
					({ content, entry }) =>
						!entry.exited &&
						((kind === "session" && (entry.viewSession === id || (content.kind === "session" && content.sessionId === id))) ||
							(kind === "worker" && content.kind === "run" && content.runId === id)),
				) ?? null
			);
		},
		hiddenTabs: () => (read() ?? []).filter(({ entry }) => entry.kind === "tab" && entry.hidden === true),
		dispose() {
			disposed = true;
			marked.clear();
			stop();
		},
	};
}
