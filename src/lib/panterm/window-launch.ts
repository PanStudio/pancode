// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Launch-time owners for `interface.windowStartState`, `interface.launchTarget`, and `interface.openAtLogin` sync. */

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolvePackageRoot } from "../../core/package-root.js";
import { lastProjectFolder } from "../../core/recent-projects.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { readUserWindowSettings } from "../../core/window-settings.js";

/**
 * Applied before PanTerm starts. PanTerm restores `<configDir>/window-state.toml`'s `maximized` flag over config
 * (0008-window-geometry.patch), so `maximized` sets that flag while keeping saved unmaximized bounds.
 */
export function applyWindowStartState(configDir: string, settingsDir?: string): void {
	if (readUserWindowSettings(settingsDir).windowStartState !== "maximized") return;
	const statePath = join(configDir, "window-state.toml");
	try {
		const info = lstatSync(statePath);
		if (!info.isFile() || info.size > 16_384) return;
		const text = readFileSync(statePath, "utf8");
		const next = text.replace(/^maximized\s*=\s*false\s*$/mu, "maximized = true");
		if (next !== text) safeResourceWrite(statePath, next, { mode: 0o644 });
	} catch {
		/* Unreadable or absent state file lets PanTerm decide its own first-launch geometry. */
	}
}

/** Fast CLI entry for `pancode gui launcher window --config-dir <dir>` without loading the GUI bundle. */
export function runWindowLaunch(args: readonly string[]): number {
	const [flag, dir, ...rest] = args;
	if (flag !== "--config-dir" || !dir || rest.length > 0) {
		process.stderr.write("usage: pancode gui launcher window --config-dir <dir>\n");
		return 2;
	}
	applyWindowStartState(resolve(dir));
	return 0;
}

/** First tab folder for a new launcher window: newest project when `launchTarget` is `last-project`, else null. */
export async function launchTargetFolder(home: string, env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
	if (readUserWindowSettings().launchTarget !== "last-project") return null;
	const { isPantermControlAvailable, listPantermTabs, PANTERM_TAB_ENV } = await import("./control.js");
	if (isPantermControlAvailable(env)) {
		const tabs = await listPantermTabs({ env });
		const self = env[PANTERM_TAB_ENV]?.trim();
		if (tabs?.some((tab) => tab.id !== self)) return null;
	}
	return lastProjectFolder(home);
}

/** Reconciles the platform sign-in entry via `pancode gui launcher login`, keeping home and platform env intact. */
export async function syncOpenAtLogin(): Promise<string | null> {
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	if (!existsSync(cli)) return "PanCode could not update the sign-in entry: this build has no command-line bundle.";
	const result = await runCommandVector(process.execPath, [cli, "gui", "launcher", "login"], {
		baseEnv: process.env,
		timeoutMs: 60_000,
	});
	const said = result.stdout.trim();
	if (result.exitCode === 0) return said.length > 0 ? said : null;
	const why = (result.stderr.trim() || said).split("\n").at(-1) ?? "";
	return `PanCode could not update the sign-in entry${why ? `: ${why}` : "."}`;
}
