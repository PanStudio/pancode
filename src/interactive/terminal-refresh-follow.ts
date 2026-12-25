// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	PANTERM_REFRESH_MODE,
	PANTERM_TICK_MODE,
	reportRefreshRate,
	terminalHost,
	terminalRefreshMilliHertz,
} from "../core/terminal-host.js";
import type { ApplicationInputTui } from "../engine/tui.js";

const REFRESH_REPORT = new RegExp(`^\\u001b\\[\\?${PANTERM_REFRESH_MODE};(\\d+)n$`, "u");
const TICK = `\u001b[?${PANTERM_TICK_MODE};`;

/**
 * Follow PanTerm's refresh report, so a frame rate no settings layer sets tracks the monitor PanTerm's window is on
 * (terminal-host.ts), and draw on its refresh ticks. Only where PanCode draws into PanTerm itself: inside herdr the private mode would reach herdr,
 * which answers for itself. The listener sits ahead of the application input policy so keyboard, search, overlay and
 * arcade routing cannot swallow the report or treat it as operator input.
 */
export function followTerminalRefresh(
	tui: Pick<ApplicationInputTui, "addTerminalReportListener" | "frameClock" | "terminal">,
	env: Readonly<Record<string, string | undefined>> = process.env,
): { dispose(): void } {
	const host = terminalHost(env);
	if (host.panterm === null || host.herdr !== null || process.stdout.isTTY !== true) return { dispose() {} };
	const unsubscribe = tui.addTerminalReportListener((data) => {
		if (data.startsWith(TICK)) {
			const milliHertz = terminalRefreshMilliHertz(env);
			if (milliHertz !== null) tui.frameClock.tick(Number.parseInt(data.slice(TICK.length), 10), milliHertz / 1000);
			return { consume: true };
		}
		const report = REFRESH_REPORT.exec(data);
		if (report === null) return undefined;
		reportRefreshRate(Number(report[1]));
		return { consume: true };
	});
	tui.terminal.write(`\u001b[?${PANTERM_REFRESH_MODE}h`);
	tui.frameClock.followTicks((on) => tui.terminal.write(`\u001b[?${PANTERM_TICK_MODE}${on ? "h" : "l"}`));
	return {
		dispose() {
			unsubscribe();
			tui.frameClock.followTicks(null);
			tui.terminal.write(`\u001b[?${PANTERM_REFRESH_MODE}l`);
		},
	};
}
