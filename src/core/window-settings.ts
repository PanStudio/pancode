// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** User-only window settings read directly from settings.yaml before any session boots. */

import { join } from "node:path";
import { type ResolvedPantermAppearance, resolveAppearanceOptions } from "./appearance-settings.js";
import { DEFAULT_SETTINGS } from "./defaults.js";
import { parseSettingsText, readSettingsText } from "./settings-document.js";
import { WINDOW_LAUNCH_TARGETS, WINDOW_START_STATES } from "./settings-schema.js";
import { isRecord } from "./type-guards.js";
import { resolvePancodeDirs } from "./xdg.js";

export interface UserWindowSettings {
	launchTarget: (typeof WINDOW_LAUNCH_TARGETS)[number];
	windowStartState: (typeof WINDOW_START_STATES)[number];
	openAtLogin: boolean;
	whatsNew: boolean;
	restoreOnLaunch: boolean;
	readonly appearance: ResolvedPantermAppearance;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	return allowed.find((item) => item === value) ?? fallback;
}

export function readUserWindowSettings(configDir: string = resolvePancodeDirs().config): UserWindowSettings {
	const d = DEFAULT_SETTINGS.interface;
	const path = join(configDir, "settings.yaml");
	const text = readSettingsText(path);
	const read = text.kind === "ok" ? parseSettingsText(path, text.text) : null;
	const doc = read?.kind === "parsed" && isRecord(read.document) ? read.document : null;
	const ui = doc !== null && isRecord(doc.interface) ? doc.interface : null;
	const win = doc !== null && isRecord(doc.window) ? doc.window : null;
	return {
		launchTarget: pick(ui?.launchTarget, WINDOW_LAUNCH_TARGETS, d.launchTarget),
		windowStartState: pick(ui?.windowStartState, WINDOW_START_STATES, d.windowStartState),
		openAtLogin: typeof ui?.openAtLogin === "boolean" ? ui.openAtLogin : d.openAtLogin,
		whatsNew: typeof ui?.whatsNew === "boolean" ? ui.whatsNew : d.whatsNew,
		restoreOnLaunch:
			typeof win?.restoreOnLaunch === "boolean" ? win.restoreOnLaunch : DEFAULT_SETTINGS.window.restoreOnLaunch,
		appearance: resolveAppearanceOptions(ui),
	};
}
