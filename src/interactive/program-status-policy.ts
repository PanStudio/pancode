// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure environment policy for terminal program status (OSC 7501 and PanCode window tab marks).
 * Kept separate from `program-status.ts` so Stage 0 configures `PI_PROGRAM_STATUS` before
 * `ProcessTerminal` starts without statically pulling `lib/panterm/control.ts` into first paint.
 */

import { multiplexed } from "../engine/instrumented-tui.js";

type ProgramStatusMode = "off" | "query" | "on";

export function programStatusMode(env: NodeJS.ProcessEnv = process.env): ProgramStatusMode {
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
