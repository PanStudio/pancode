// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { errorText } from "../core/type-guards.js";
import { isPantermControlAvailable } from "../lib/panterm/control.js";
import { freeTerminalName, type TerminalEntry } from "../tools/terminal-registry.js";
import type { OverlayGeneralOpenersDeps } from "./overlay-general-openers/types.js";

interface FloatingBoardConfig {
	readonly markerFile: string;
	readonly baseName: string;
	readonly board: "tasks" | "agents";
	readonly warnKey: string;
	readonly label: string;
	readonly matches: (entry: TerminalEntry) => boolean;
}

/** Only remember the person's choice. The window owns the board's rectangle. */
function createFloatingBoard(app: OverlayGeneralOpenersDeps, config: FloatingBoardConfig, fallback: () => void) {
	const host = app.terminalHost;
	if (!host || !isPantermControlAvailable()) return null;
	const warn = (text: string) => app.notify("warning", text, config.warnKey);
	const marker = (meta: { id: string; cwdHash: string }) =>
		join(app.stateDir, "sessions", meta.cwdHash, meta.id, config.markerFile);
	let board: { session: string; pane: string } | null = null;
	let disposed = false;
	let openEpoch = 0;
	const stop = host.onChange(() => {
		const meta = app.getSessionMeta();
		const snapshot = host.current();
		if (!meta || !snapshot?.find("self")) return;
		const pane = snapshot.entries.find(config.matches)?.paneId;
		try {
			if (pane && board?.pane !== pane) {
				board = { session: meta.id, pane };
				safeResourceWrite(marker(meta), "open\n", { mode: 0o600 });
			} else if (!pane && board?.session === meta.id) {
				board = null;
				rmSync(marker(meta), { force: true });
			}
		} catch (error) {
			warn(`Could not remember ${config.label}: ${errorText(error)}`);
		}
	});
	const open = async (restore: boolean) => {
		if (!restore && app.transitions.state !== "closed") return;
		const meta = app.getSessionMeta();
		if (!meta || disposed || (restore && !existsSync(marker(meta)))) {
			if (!restore && !disposed) fallback();
			return;
		}
		const epoch = ++openEpoch;
		const releaseSidebarFocus = restore ? null : (app.captureSidebarRailFocusRelease?.() ?? null);
		const listed = await host.snapshot();
		if (disposed || epoch !== openEpoch || app.getSessionMeta()?.id !== meta.id) return;
		if (!listed.ok || !listed.snapshot.find("self")?.place) {
			if (!restore) fallback();
			if (!listed.ok) warn(listed.error);
			return;
		}
		const result = await host.open({
			kind: "dashboard",
			where: "float",
			board: config.board,
			cwd: meta.cwd,
			name: freeTerminalName(listed.snapshot, config.baseName),
		});
		if (!result.ok) {
			warn(result.error);
			return;
		}
		if (
			!restore &&
			!disposed &&
			epoch === openEpoch &&
			app.getSessionMeta()?.id === meta.id &&
			app.transitions.state === "closed"
		) {
			releaseSidebarFocus?.();
		}
	};
	const resume = () => {
		openEpoch += 1;
		queueMicrotask(() => {
			if (!disposed) void open(true);
		});
	};
	const off = app.bus.subscribe("session.reattached", resume);
	const park = app.bus.subscribe("session.parked", () => {
		openEpoch += 1;
		board = null;
	});
	resume();
	return {
		canOpen: () => !disposed && app.getSessionMeta() !== null,
		open: () => void open(false),
		dispose() {
			disposed = true;
			openEpoch += 1;
			off();
			park();
			stop();
		},
	};
}

export function taskBoardFloat(app: OverlayGeneralOpenersDeps, fallback: () => void) {
	return createFloatingBoard(
		app,
		{
			markerFile: "task-board.open",
			baseName: "tasks",
			board: "tasks",
			warnKey: "tasks:window",
			label: "task board",
			matches: (e) => e.owned && e.taskBoard === true && !e.exited,
		},
		fallback,
	);
}

export function agentsBoardFloat(app: OverlayGeneralOpenersDeps, fallback: () => void) {
	return createFloatingBoard(
		app,
		{
			markerFile: "agents-board.open",
			baseName: "agents",
			board: "agents",
			warnKey: "agents:window",
			label: "agents board",
			matches: (e) => e.owned && e.agentsBoard === true && !e.exited,
		},
		fallback,
	);
}
