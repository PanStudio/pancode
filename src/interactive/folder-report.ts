// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * OSC 7 working directory: the TUI tells its terminal the folder it works in, as `file://<host><path>`, so PanTerm
 * lists that folder for PanCode's pane on every platform, including Windows PanTerm hosting a WSL PanCode, where
 * PanTerm cannot read the directory of the process behind the pane. Where PanTerm lists no pid, the rail confirms a
 * session's tab by this folder (`sidebar-agent-tabs.ts`).
 *
 * Reported at start and again at the next status change after the folder changed. The host lets a terminal ignore a
 * report that crossed SSH from another machine. Headless runs, ACP and workers start no TUI, so they never report.
 */

import { hostname } from "node:os";
import { pathToFileURL } from "node:url";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { Terminal } from "../engine/tui.js";

const HOST_NAME = /^[A-Za-z0-9.-]+$/u;

/** The OSC 7 sequence naming `folder` on `host`; a host that is no plain DNS name is left out (RFC 8089: this one). */
function folderReportSequence(folder: string, host: string = hostname()): string {
	const url = pathToFileURL(folder);
	const authority = url.host !== "" ? url.host : HOST_NAME.test(host) ? host : "";
	return `\x1b]7;file://${authority}${url.pathname}\x1b\\`;
}

export interface FolderReportDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	terminal: Pick<Terminal, "write">;
}

export function createFolderReport(deps: FolderReportDeps): { dispose(): void } {
	// A forced interactive surface writing to a pipe or file reports nothing.
	if (process.stdout.isTTY !== true) return { dispose: () => undefined };
	let reported: string | null = null;
	const report = (): void => {
		let current: string;
		try {
			current = process.cwd();
		} catch {
			// Deleted working directory; keep the last reported folder until the directory exists again.
			return;
		}
		if (current === reported) return;
		reported = current;
		deps.terminal.write(folderReportSequence(current));
	};
	report();
	const unsubscribe = deps.bus.subscribe("agent.status_changed", report);
	return { dispose: unsubscribe };
}
