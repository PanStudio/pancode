// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Launch-time owner for `interface.launchTarget` and shared reconcile runner for window settings. */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolvePackageRoot } from "../../core/package-root.js";
import { lastProjectFolder } from "../../core/recent-projects.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { readUserWindowSettings } from "../../core/window-settings.js";

export type WindowSyncKey = "openAtLogin" | "windowStartState";

/** Which host-reconciled window setting a dotted path names, or null. */
export function windowSyncKey(path: string): WindowSyncKey | null {
	return path === "interface.openAtLogin"
		? "openAtLogin"
		: path === "interface.windowStartState"
			? "windowStartState"
			: null;
}

/** First tab folder for a new launcher window: newest project when `launchTarget` is `last-project`, else null. */
export async function launchTargetFolder(home: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
	if (readUserWindowSettings().launchTarget !== "last-project") return null;
	const { isPantermControlAvailable, listPantermSurfaces, PANTERM_PANE_ENV, PANTERM_TAB_ENV } = await import(
		"./control.js"
	);
	if (isPantermControlAvailable(env)) {
		const listed = await listPantermSurfaces({ env });
		if (listed.ok) {
			const pane = env[PANTERM_PANE_ENV]?.trim();
			const self = pane ? listed.surfaces.find((s) => s.id === pane)?.tabId : env[PANTERM_TAB_ENV]?.trim();
			if (listed.surfaces.some((s) => s.kind === "tab" && s.id !== self)) return null;
		}
	}
	return lastProjectFolder(home);
}

/** Reconciles the sign-in entry and/or start-maximized marker via `pancode gui launcher sync`, keeping env intact. */
export async function syncWindowSettings(key?: WindowSyncKey): Promise<string | null> {
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	if (!existsSync(cli)) return "PanCode could not update window settings: this build has no command-line bundle.";
	const args = [cli, "gui", "launcher", "sync", ...(key ? [key] : [])];
	const result = await runCommandVector(process.execPath, args, { baseEnv: process.env, timeoutMs: 60_000 });
	const said = result.stdout.trim();
	if (result.exitCode === 0) return said.length > 0 ? said : null;
	const why = (result.stderr.trim() || said).split("\n").at(-1) ?? "";
	return `PanCode could not update window settings${why ? `: ${why}` : "."}`;
}
