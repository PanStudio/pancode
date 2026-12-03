// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resetXdgCache } from "../core/xdg.js";

export type CliDirRole = "config" | "data" | "state" | "cache";
export type CliDirs = Partial<Record<CliDirRole, string>>;

const CLI_DIR_FLAGS: Record<string, CliDirRole> = {
	"--config-dir": "config",
	"--data-dir": "data",
	"--state-dir": "state",
	"--cache-dir": "cache",
};

const CLI_DIR_ENV: Record<CliDirRole, string> = {
	config: "PANCODE_CONFIG_DIR",
	data: "PANCODE_DATA_DIR",
	state: "PANCODE_STATE_DIR",
	cache: "PANCODE_CACHE_DIR",
};

/** Parse one `--<role>-dir <path>` flag; returns null for other args, or an error string if invalid. */
export function parseCliDirFlag(
	arg: string,
	next: string | undefined,
): { role: CliDirRole; value: string } | string | null {
	const role = Object.hasOwn(CLI_DIR_FLAGS, arg) ? CLI_DIR_FLAGS[arg] : undefined;
	if (role === undefined) return null;
	if (next === undefined || next.length === 0 || next.startsWith("-")) {
		return `${arg} requires a directory path`;
	}
	return { role, value: next };
}

/** Pin resolved parent PanCode directories into `process.env` and return a restore callback. */
export function applyCliDirs(dirs: CliDirs | undefined): () => void {
	if (dirs === undefined) return () => {};
	const saved: Array<[string, string | undefined]> = [];
	for (const role of ["config", "data", "state", "cache"] as const) {
		const value = dirs[role];
		if (value === undefined) continue;
		const envKey = CLI_DIR_ENV[role];
		saved.push([envKey, process.env[envKey]]);
		process.env[envKey] = value;
	}
	if (saved.length === 0) return () => {};
	resetXdgCache();
	return () => {
		for (const [envKey, prev] of saved) {
			if (prev === undefined) Reflect.deleteProperty(process.env, envKey);
			else process.env[envKey] = prev;
		}
		resetXdgCache();
	};
}
