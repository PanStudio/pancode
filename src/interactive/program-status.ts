// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * OSC 7501 program status: the terminal tab PanCode's TUI owns shows whether PanCode is working, idle, or blocked on a
 * permission.
 *
 * pi-tui sends the support query and writes a status only after the terminal answers it, so a terminal without OSC
 * 7501 gets nothing. PanCode narrows that further. Under a multiplexer (herdr, which includes PanCode's own pane host,
 * tmux, screen, Zellij) the multiplexer owns the tab, and over SSH the tab belongs to the client machine, so there the
 * query is not even sent. `PANCODE_PROGRAM_STATUS=0` turns the status off and `=1` skips the query where it is
 * allowed; pi-tui's own `PI_PROGRAM_STATUS` is not honoured. Headless runs, ACP and workers start no TUI, so they
 * never report.
 */

import { selfStateFor } from "../core/agent-self-state.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import { multiplexed } from "../engine/instrumented-tui.js";
import type { Terminal } from "../engine/tui.js";

type ProgramStatusMode = "off" | "query" | "on";

/** The pane host's self-report throttle (`MUX_BRIDGE_THROTTLE_MS`), so both surfaces settle alike. */
const IDLE_SETTLE_MS = 250;

function programStatusMode(env: NodeJS.ProcessEnv = process.env): ProgramStatusMode {
	if (env.PANCODE_PROGRAM_STATUS === "0" || multiplexed(env) || env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY)
		return "off";
	return env.PANCODE_PROGRAM_STATUS === "1" ? "on" : "query";
}

/** Sets pi-tui's switch from PanCode's mode before the terminal starts; pi-tui reads it on every start. */
export function applyProgramStatusPolicy(env: NodeJS.ProcessEnv = process.env): void {
	const mode = programStatusMode(env);
	if (mode === "query") Reflect.deleteProperty(env, "PI_PROGRAM_STATUS");
	else env.PI_PROGRAM_STATUS = mode === "on" ? "1" : "0";
}

export interface ProgramStatusReportDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	terminal: Pick<Terminal, "setProgramStatus">;
	/** The session name is the only text a status carries; never prompt or output text. */
	sessionName: () => string | undefined;
	env?: NodeJS.ProcessEnv;
}

export function createProgramStatusReport(deps: ProgramStatusReportDeps): { dispose(): void } {
	if (programStatusMode(deps.env) === "off") return { dispose: () => undefined };
	let reported: string | null = null;
	const report = (state: ReturnType<typeof selfStateFor>): void => {
		const message = deps.sessionName();
		const key = `${state}\0${message ?? ""}`;
		if (key === reported) return;
		reported = key;
		deps.terminal.setProgramStatus({
			state,
			app: "pancode",
			...(state === "blocked" ? { kind: "permission" as const } : {}),
			...(message ? { message } : {}),
		});
	};
	report("idle");
	// A submit passes through idle for a few milliseconds between preparing and the turn; only an idle that lasts is shown.
	let settling: ReturnType<typeof setTimeout> | undefined;
	const unsubscribe = deps.bus.subscribe("agent.status_changed", (payload) => {
		clearTimeout(settling);
		const state = selfStateFor(payload.phase, payload.metadata?.toolName);
		if (state !== "idle") return report(state);
		settling = setTimeout(() => report("idle"), IDLE_SETTLE_MS);
		settling.unref?.();
	});
	return {
		dispose: () => {
			clearTimeout(settling);
			unsubscribe();
		},
	};
}
