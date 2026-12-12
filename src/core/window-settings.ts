// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** User-only window settings read directly from settings.yaml before any session boots. */

import { join } from "node:path";
import { DEFAULT_SETTINGS } from "./defaults.js";
import { parseSettingsText, readSettingsText } from "./settings-document.js";
import { isRecord } from "./type-guards.js";
import { resolvePancodeDirs } from "./xdg.js";

export const WINDOW_LAUNCH_TARGETS = ["home", "last-project"] as const;
export const WINDOW_START_STATES = ["remembered", "maximized"] as const;

export interface UserWindowSettings {
	launchTarget: (typeof WINDOW_LAUNCH_TARGETS)[number];
	windowStartState: (typeof WINDOW_START_STATES)[number];
	openAtLogin: boolean;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return allowed.find((item) => item === value) ?? fallback;
}

export function readUserWindowSettings(configDir: string = resolvePancodeDirs().config): UserWindowSettings {
	const d = DEFAULT_SETTINGS.interface;
	const path = join(configDir, "settings.yaml");
	const text = readSettingsText(path);
	const read = text.kind === "ok" ? parseSettingsText(path, text.text) : null;
	const ui =
		read?.kind === "parsed" && isRecord(read.document) && isRecord(read.document.interface)
			? read.document.interface
			: null;
	return {
		launchTarget: pick(ui?.launchTarget, WINDOW_LAUNCH_TARGETS, d.launchTarget),
		windowStartState: pick(ui?.windowStartState, WINDOW_START_STATES, d.windowStartState),
		openAtLogin: typeof ui?.openAtLogin === "boolean" ? ui.openAtLogin : d.openAtLogin,
	};
}
