// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The window map as this session's own views read it (#65): the side rail and the Agents hub ask it which agent has a
 * tab, and it marks the tabs of commands this session opened, which have no process of their own to report a state.
 *
 * Nothing is asked of the window until a view first reads the map. From then the terminal host's event stream keeps
 * it current, and the heartbeats are re-read at most once a second.
 */
import { hostname } from "node:os";
import { sessionSurfaceState } from "../core/views/surface-state.js";
import { listLiveSessions } from "../lib/heartbeat/heartbeat.js";
import { markPantermTab } from "../lib/panterm/control.js";
import type { PantermTabStatus } from "../lib/panterm/control-types.js";
import type { TerminalHost } from "../session-control/terminal-host.js";
import { type WindowMapFacts, type WindowSurface, windowMap } from "../session-control/window-map.js";

const FACTS_MAX_AGE_MS = 1_000;

interface WindowMapViewDeps {
	sessionId(): string | null;
	runState: WindowMapFacts["runState"];
	/** The map changed; repaint what shows it. */
	onChange(): void;
}

export interface WindowMapView {
	/** Whether a `session:<id>` or `worker:<run>` address has a surface in the window; null until that is known. */
	hasSurface(address: string): boolean | null;
	dispose(): void;
}

export function createWindowMapView(host: TerminalHost, deps: WindowMapViewDeps): WindowMapView {
	let asked = false;
	let memo: { at: number; surfaces: WindowSurface[] } | null = null;
	const marked = new Map<string, PantermTabStatus>();

	/** A command's tab has no PanCode in it to say how it stands, so the session that opened it marks it. */
	const markCommandTabs = (surfaces: ReadonlyArray<WindowSurface>): void => {
		const self = deps.sessionId();
		for (const { entry, openedBy, content, state } of surfaces) {
			if (content.kind !== "command" || state === null || entry.kind !== "tab" || openedBy !== self) continue;
			if (marked.get(entry.id) === state) continue;
			marked.set(entry.id, state);
			// Best effort: a tab that closed in between refuses the mark, and nothing depends on it.
			void markPantermTab(entry.id, state);
		}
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
				});
			}
			return null;
		}
		const byPane = new Map<string, { id: string; state: ReturnType<typeof sessionSurfaceState> }>();
		for (const { record, stale } of listLiveSessions().sessions) {
			// A pane id means this window only for a session on this machine that still beats.
			if (stale || record.pantermPane === undefined || record.host !== hostname()) continue;
			byPane.set(record.pantermPane, { id: record.id, state: sessionSurfaceState(record.activity?.state) });
		}
		const surfaces = windowMap(snapshot, deps.sessionId(), {
			sessionInPane: (paneId) => byPane.get(paneId) ?? null,
			runState: deps.runState,
		});
		memo = { at: now, surfaces };
		return surfaces;
	};

	return {
		hasSurface(address) {
			const surfaces = read();
			if (surfaces === null) return null;
			const [kind, id] = [address.slice(0, address.indexOf(":")), address.slice(address.indexOf(":") + 1)];
			return surfaces.some(
				({ content }) =>
					(kind === "session" && content.kind === "session" && content.sessionId === id) ||
					(kind === "worker" && content.kind === "run" && content.runId === id),
			);
		},
		dispose: stop,
	};
}
