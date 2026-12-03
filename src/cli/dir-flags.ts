// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resetXdgCache } from "../core/xdg.js";

type CliDirRole = "config" | "data" | "state" | "cache";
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

/** Pin resolved parent PanCode directories into `process.env`. */
export function applyCliDirs(dirs: CliDirs | undefined): void {
	if (dirs === undefined) return;
	let changed = false;
	for (const role of ["config", "data", "state", "cache"] as const) {
		const value = dirs[role];
		if (value === undefined) continue;
		process.env[CLI_DIR_ENV[role]] = value;
		changed = true;
	}
	if (changed) resetXdgCache();
}
