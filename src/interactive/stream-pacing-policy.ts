// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { screenReaderMode } from "../core/terminal-preferences.js";

/** Fixed terminal capabilities. The shell's backpressure signal stays live. */
export function processAutoPacingAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
	if (!process.stdout.isTTY || env.SSH_CONNECTION || env.SSH_TTY || env.TMUX || env.STY || env.CI) return false;
	const term = env.TERM?.trim().toLowerCase();
	if (!term || term === "dumb" || term === "unknown") return false;
	return env.PANCODE_REDUCE_MOTION !== "1" && !screenReaderMode(env);
}
