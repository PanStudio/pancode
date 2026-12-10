// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the terminal host port (`terminal-host.ts`) to this process: the PanTerm control v2 client, the
 * cross-session mail launch staging, the ids PanTerm handed this pane, and how a program starts in a new tab here.
 * Loaded on a session's first terminal op, so no surface pays for it at boot.
 *
 * The client (`src/lib/panterm/control.ts`) and `prepareSessionLaunch` (`src/domains/agentives/`) land with their
 * own lanes; until then `client` and `stageLaunch` stay null and the host answers `unavailable` or opens a Panos
 * without a creator link.
 */
import { resolvePancodeDirs } from "../core/xdg.js";
import { isPantermControlAvailable, PANTERM_TAB_ENV } from "../lib/panterm/control.js";
import { pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import type { TerminalBinding, TerminalProgram } from "./terminal-host.js";

/** The pane id PanTerm control v2 hands each pane's child (`src/lib/panterm/control-types.ts`). */
const PANTERM_PANE_ENV = "PANTERM_PANE";
/** POSIX `env`, which sets variables before it runs the rest of the vector; present on Linux, macOS and WSL. */
const POSIX_ENV = "/usr/bin/env";
/** The variables that move PanCode's home (`src/core/xdg.ts`). */
const HOME_VARIABLES = [
	"PANCODE_HOME",
	"PANCODE_CONFIG_DIR",
	"PANCODE_DATA_DIR",
	"PANCODE_STATE_DIR",
	"PANCODE_CACHE_DIR",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"XDG_CACHE_HOME",
];

/**
 * PanTerm starts a tab with its own environment, so a child shares this session's PanCode home (its staged launch,
 * mailbox and credentials) only when a home this process took from its environment is handed over explicitly.
 */
function homeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	if (!HOME_VARIABLES.some((key) => (env[key]?.trim() ?? "").length > 0)) return {};
	const dirs = resolvePancodeDirs();
	return {
		PANCODE_CONFIG_DIR: dirs.config,
		PANCODE_DATA_DIR: dirs.data,
		PANCODE_STATE_DIR: dirs.state,
		PANCODE_CACHE_DIR: dirs.cache,
	};
}

function idFrom(env: NodeJS.ProcessEnv, key: string): string | null {
	const value = env[key]?.trim();
	return value !== undefined && /^\d+$/u.test(value) ? value : null;
}

export async function bindTerminal(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<TerminalBinding | { readonly unavailable: string }> {
	if (process.stdout.isTTY !== true || !isPantermControlAvailable(env))
		return {
			unavailable:
				"this PanCode does not draw straight into PanTerm (another terminal, herdr, or no PanTerm control channel), so it has no tabs or panes to manage",
		};
	const entry = process.argv[1];
	return {
		client: null,
		self: { tabId: idFrom(env, PANTERM_TAB_ENV), paneId: idFrom(env, PANTERM_PANE_ENV) },
		pancode: entry !== undefined && entry !== process.execPath ? [process.execPath, entry] : [process.execPath],
		homeEnv: homeEnv(env),
		stageLaunch: null,
		program(vector, tab, extraEnv): TerminalProgram | { readonly error: string } {
			const assignments = Object.entries(extraEnv).map(([key, value]) => `${key}=${value}`);
			if (assignments.length > 0 && platform === "win32")
				return { error: "a native Windows PanCode cannot hand a PanTerm tab its environment" };
			const [program, ...args] = assignments.length > 0 ? [POSIX_ENV, ...assignments, ...vector] : vector;
			if (program === undefined) return { error: "nothing to run" };
			const launch = pantermTabLaunch(args, tab, { env, platform, execPath: program });
			return { program: launch.program, args: launch.args, cwd: launch.cwd, title: launch.title };
		},
	};
}
