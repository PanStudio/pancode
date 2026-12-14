// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Program status: the terminal tab PanCode's TUI owns shows whether PanCode is working, idle, or blocked on a
 * permission. The PanCode window is told over its control channel and marks the tab itself, adding how the last turn
 * ended; every other terminal gets OSC 7501.
 *
 * pi-tui sends the support query and writes a status only after the terminal answers it, so a terminal without OSC
 * 7501 gets nothing. PanCode narrows that further. Under a multiplexer (herdr, tmux, screen, Zellij)
 * the multiplexer owns the tab, and over SSH the tab belongs to the client machine, so there the
 * query is not even sent. `PANCODE_PROGRAM_STATUS=0` turns the status off and `=1` skips the query where it is
 * allowed; pi-tui's own `PI_PROGRAM_STATUS` is not honoured. Headless runs, ACP and workers start no TUI, so they
 * never report.
 */

import { selfStateFor } from "../core/agent-self-state.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { AgentStatusChangedPayload } from "../core/telemetry/live-events.js";
import { multiplexed } from "../engine/instrumented-tui.js";
import type { Terminal } from "../engine/tui.js";
import {
	isPantermControlAvailable,
	listPantermSurfaces,
	markPantermTab,
	PANTERM_PANE_ENV,
	PANTERM_TAB_ENV,
} from "../lib/panterm/control.js";
import type { PantermTabStatus } from "../lib/panterm/control-types.js";

type ProgramStatusMode = "off" | "query" | "on";

/** How long idle must hold before the tab says so, so the gap between turns does not flicker it. */
const IDLE_SETTLE_MS = 250;
/** Growing retry delays for transient control transport failures (`timeout` or dropped socket). */
const TAB_MARK_RETRY_MS = [250, 500, 1_000] as const;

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

interface ProgramStatusReportDeps {
	bus: Pick<TelemetryHub, "subscribe">;
	terminal: Pick<Terminal, "setProgramStatus">;
	/** The session name is the only text a status carries; never prompt or output text. */
	sessionName: () => string | undefined;
	env?: NodeJS.ProcessEnv;
}

/** The tab this PanCode marks: its own in the PanCode window, when the control channel reaches it and status is on. */
export function windowTab(env: NodeJS.ProcessEnv = process.env): string | undefined {
	if (programStatusMode(env) === "off" || !isPantermControlAvailable(env)) return undefined;
	return env[PANTERM_TAB_ENV]?.trim() || undefined;
}

/**
 * The mark for this PanCode's tab. A finished turn leaves `done` or `failed` on the tab until the next one starts;
 * a turn the person stopped leaves none, and idle never erases what the turn's end left.
 */
function tabStatusFor(payload: AgentStatusChangedPayload, shown: PantermTabStatus): PantermTabStatus {
	if (payload.phase === "idle") return shown === "working" || shown === "waiting" ? "idle" : shown;
	if (payload.phase === "ended") {
		const reason = payload.metadata?.reason;
		if (reason === "error" || reason === "no_answer" || reason === "generation_guard") return "failed";
		return reason === undefined || reason === "aborted" || reason === "cancelled" ? "idle" : "done";
	}
	return selfStateFor(payload.phase, payload.metadata?.toolName) === "blocked" ? "waiting" : "working";
}

/**
 * Marks this PanCode in the PanCode window's strip (#67). The mark goes on this PanCode's own pane, so a tab of several
 * panes shows each one's state and the window rolls them up to the tab; a window that only marks whole tabs refuses a
 * pane, and from then the tab is marked. One request is in flight at a time, latest wins.
 */
function createWindowTabReport(
	bus: ProgramStatusReportDeps["bus"],
	tabId: string,
	env: NodeJS.ProcessEnv,
): { dispose(): void } {
	let target = env[PANTERM_PANE_ENV]?.trim() || tabId;
	let wanted: PantermTabStatus = "idle";
	let sent: PantermTabStatus | null = null;
	let sending = false;
	let disposed = false;
	let retries = 0;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;

	const clearRetry = (): void => {
		if (retryTimer !== undefined) {
			clearTimeout(retryTimer);
			retryTimer = undefined;
		}
	};

	const pump = async (): Promise<void> => {
		if (sending) return;
		sending = true;
		clearRetry();
		try {
			while (sent !== wanted) {
				const next = wanted;
				const marked = await markPantermTab(target, next, { env });
				if (!marked.ok && marked.kind === "refused" && target === env[PANTERM_PANE_ENV]?.trim()) {
					const listed = await listPantermSurfaces({ env });
					const current = listed.ok && listed.surfaces.find((s) => s.kind === "pane" && s.id === target);
					if (current) {
						target = current.tabId;
						continue;
					}
				}
				if (marked.ok) {
					sent = next;
					retries = 0;
					continue;
				}
				if (wanted !== next) {
					retries = 0;
					continue;
				}
				const transient = marked.kind === "timeout" || marked.kind === "failed";
				const delay = TAB_MARK_RETRY_MS[retries];
				if (!transient || disposed || delay === undefined) {
					// Refused, missing window, disposed, or retries exhausted: do not retry further.
					sent = next;
					retries = 0;
					continue;
				}
				retries += 1;
				retryTimer = setTimeout(() => {
					retryTimer = undefined;
					void pump();
				}, delay);
				retryTimer.unref?.();
				break;
			}
		} finally {
			sending = false;
		}
	};
	void pump();
	const unsubscribe = bus.subscribe("agent.status_changed", (payload) => {
		const next = tabStatusFor(payload, wanted);
		if (next === wanted) return;
		wanted = next;
		retries = 0;
		clearRetry();
		void pump();
	});
	return {
		dispose: () => {
			disposed = true;
			unsubscribe();
			clearRetry();
			// The shell PanCode was started from can live on in this tab.
			wanted = "idle";
			void pump();
		},
	};
}

export function createProgramStatusReport(deps: ProgramStatusReportDeps): { dispose(): void } {
	const tabId = windowTab(deps.env);
	if (tabId !== undefined) return createWindowTabReport(deps.bus, tabId, deps.env ?? process.env);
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
