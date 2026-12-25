// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { recognizedImageProtocolOverride } from "../../core/terminal-background.js";
import { hostImageProtocol } from "../../core/terminal-host.js";
import { getCapabilities } from "../../engine/tui.js";

/** Whether Kitty graphics reach the active terminal screen directly or through a multiplexer that passes them on. */
export function kittyReachesScreen(env: NodeJS.ProcessEnv = process.env): boolean {
	const detected = getCapabilities().images;
	if (recognizedImageProtocolOverride(env) !== null) return detected === "kitty";
	return hostImageProtocol(detected, env) === "kitty";
}
