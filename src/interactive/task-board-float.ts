// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { errorText } from "../core/type-guards.js";
import { isPantermControlAvailable } from "../lib/panterm/control.js";
import { freeTerminalName } from "../tools/terminal-registry.js";
import type { OverlayGeneralOpenersDeps } from "./overlay-general-openers/types.js";

/** Only remember the person's choice. The window owns the board's rectangle. */
export function taskBoardFloat(app: OverlayGeneralOpenersDeps, fallback: () => void) {
	const host = app.terminalHost;
	if (!host || !isPantermControlAvailable()) return null;
	const warn = (text: string) => app.notify("warning", text, "tasks:window");
	const marker = (meta: { id: string; cwdHash: string }) =>
		join(app.stateDir, "sessions", meta.cwdHash, meta.id, "task-board.open");
	let board: { session: string; pane: string } | null = null;
	let disposed = false;
	let openEpoch = 0;
	const stop = host.onChange(() => {
		const meta = app.getSessionMeta();
		const snapshot = host.current();
		if (!meta || !snapshot?.find("self")) return;
		const pane = snapshot.entries.find((e) => e.owned && e.taskBoard && !e.exited)?.paneId;
		try {
			if (pane && board?.pane !== pane) {
				board = { session: meta.id, pane };
				safeResourceWrite(marker(meta), "open\n", { mode: 0o600 });
			} else if (!pane && board?.session === meta.id) {
				board = null;
				rmSync(marker(meta), { force: true });
			}
		} catch (error) {
			warn(`Could not remember task board: ${errorText(error)}`);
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
			cwd: meta.cwd,
			name: freeTerminalName(listed.snapshot, "tasks"),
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
