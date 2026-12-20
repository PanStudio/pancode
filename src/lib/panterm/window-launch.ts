// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Launch-time owner for `interface.launchTarget` and shared reconcile runner for window settings. */

import { existsSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { readBoundedFileSync } from "../../core/bounded-file.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { lastProjectFolder } from "../../core/recent-projects.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { safeResourceWriteAsync } from "../../core/safe-resource-write.js";
import { errorText } from "../../core/type-guards.js";
import { readUserWindowSettings } from "../../core/window-settings.js";
import { resolvePancodeDirs } from "../../core/xdg.js";

export type WindowSyncKey = "openAtLogin" | "windowStartState" | "restoreOnLaunch";

const RESTORE_ON_LAUNCH_MARKER = "restore-on-launch";
const MAX_WINDOWS_MANIFEST_BYTES = 1_048_576;

/** Which host-reconciled window setting a dotted path names, or null. */
export function windowSyncKey(path: string): WindowSyncKey | null {
	return path === "interface.openAtLogin"
		? "openAtLogin"
		: path === "interface.windowStartState"
			? "windowStartState"
			: path === "window.restoreOnLaunch"
				? "restoreOnLaunch"
				: null;
}

function windowsManifestPantermDir(stateDir: string): string | null {
	const manifestPath = join(stateDir, "gui", "background", "windows.json");
	let raw: string;
	try {
		raw = readBoundedFileSync(
			manifestPath,
			MAX_WINDOWS_MANIFEST_BYTES,
			() => true,
			() => new Error("Windows launcher manifest is not a small regular file."),
		).toString("utf8");
	} catch {
		// Absent or unreadable manifest means no Windows/WSL background launcher directory to reconcile.
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const record = parsed as { owner?: unknown; appLocalDirectory?: unknown; appDirectory?: unknown };
		if (record.owner !== "pancode-gui-windows") return null;
		const base =
			typeof record.appLocalDirectory === "string" && record.appLocalDirectory.trim().length > 0
				? record.appLocalDirectory.trim()
				: typeof record.appDirectory === "string" && record.appDirectory.trim().length > 0
					? record.appDirectory.trim()
					: null;
		return base !== null && isAbsolute(base) ? join(base, "panterm") : null;
	} catch {
		// Malformed manifest is ignored during marker sync.
		return null;
	}
}

async function syncRestoreOnLaunchMarkerInDir(configDir: string, enabled: boolean): Promise<void> {
	const marker = join(configDir, RESTORE_ON_LAUNCH_MARKER);
	if (!enabled) {
		await unlink(marker).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		return;
	}
	try {
		await lstat(join(configDir, "config.toml"));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	await safeResourceWriteAsync(marker, "1\n", { mode: 0o644 });
}

async function syncRestoreOnLaunch(env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const enabled = readUserWindowSettings().restoreOnLaunch;
	const stateDir = resolvePancodeDirs().state;
	const dirs = new Set<string>();
	const isWsl = process.platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
	if (process.platform === "win32" || isWsl) {
		const winDir = windowsManifestPantermDir(stateDir);
		if (winDir !== null) dirs.add(winDir);
	}
	if (process.platform === "darwin" || process.platform === "linux") {
		const base = join(stateDir, "panterm");
		dirs.add(base);
		for (const bucket of process.platform === "linux" ? ["prefixes", "instances"] : []) {
			const entries = await readdir(join(base, bucket), { withFileTypes: true }).catch(() => []);
			for (const entry of entries) if (entry.isDirectory()) dirs.add(join(base, bucket, entry.name, "panterm"));
		}
	}
	for (const dir of dirs) await syncRestoreOnLaunchMarkerInDir(dir, enabled);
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

/** Reconciles the sign-in entry, start-maximized marker and/or restore-on-launch marker, keeping env intact. */
export async function syncWindowSettings(key?: WindowSyncKey): Promise<string | null> {
	if (key === "restoreOnLaunch") {
		try {
			await syncRestoreOnLaunch(process.env);
			return null;
		} catch (error) {
			const why = errorText(error);
			return `PanCode could not update window settings${why ? `: ${why}` : "."}`;
		}
	}
	if (key === undefined) {
		await syncRestoreOnLaunch(process.env).catch(() => undefined);
	}
	const cli = join(resolvePackageRoot(), "dist/cli/index.js");
	if (!existsSync(cli)) return "PanCode could not update window settings: this build has no command-line bundle.";
	const args = [cli, "gui", "launcher", "sync", ...(key ? [key] : [])];
	const result = await runCommandVector(process.execPath, args, { baseEnv: process.env, timeoutMs: 60_000 });
	const said = result.stdout.trim();
	if (result.exitCode === 0) return said.length > 0 ? said : null;
	const why = (result.stderr.trim() || said).split("\n").at(-1) ?? "";
	return `PanCode could not update window settings${why ? `: ${why}` : "."}`;
}
