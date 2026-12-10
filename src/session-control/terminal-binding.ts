// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the terminal host port (`terminal-host.ts`) to this process: the PanTerm control v2 client, the
 * cross-session mail launch staging, the ids PanTerm handed this pane, and how a program starts in a new tab here.
 * Loaded on a session's first terminal op, so no surface pays for it at boot.
 *
 * The PanTerm control v2 client (`src/lib/panterm/control.ts`) lands with its own lane; until then `client` stays
 * null and the host answers `unavailable`.
 */
import { userInfo } from "node:os";
import { join } from "node:path";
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
/** Isolation variables a scratch or relocated PanCode home sets and a child PanCode must inherit. */
const ISOLATION_VARIABLES = ["PANCODE_INTEROP_HOME", "PANCODE_AUTO_UPDATE", "TMPDIR"];

function homeRelocated(env: NodeJS.ProcessEnv): boolean {
	if (HOME_VARIABLES.some((key) => (env[key]?.trim() ?? "").length > 0)) return true;
	const envHome = env.HOME?.trim();
	if (!envHome) return false;
	try {
		return envHome !== userInfo().homedir;
	} catch {
		return false;
	}
}

/**
 * PanTerm starts a tab with its own environment, so a child shares this session's PanCode home (its staged launch,
 * mailbox, credentials and scratch isolation) only when a home this process took from its environment is handed over.
 */
function homeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const out: Record<string, string> = {};
	if (homeRelocated(env)) {
		const dirs = env === process.env ? resolvePancodeDirs() : null;
		const pancodeHome = env.PANCODE_HOME?.trim();
		const config =
			env.PANCODE_CONFIG_DIR?.trim() || (pancodeHome ? join(pancodeHome, "config") : undefined) || dirs?.config;
		const data = env.PANCODE_DATA_DIR?.trim() || (pancodeHome ? join(pancodeHome, "data") : undefined) || dirs?.data;
		const state = env.PANCODE_STATE_DIR?.trim() || (pancodeHome ? join(pancodeHome, "state") : undefined) || dirs?.state;
		const cache = env.PANCODE_CACHE_DIR?.trim() || (pancodeHome ? join(pancodeHome, "cache") : undefined) || dirs?.cache;
		if (config) out.PANCODE_CONFIG_DIR = config;
		if (data) out.PANCODE_DATA_DIR = data;
		if (state) out.PANCODE_STATE_DIR = state;
		if (cache) out.PANCODE_CACHE_DIR = cache;
	}
	for (const key of ISOLATION_VARIABLES) {
		const value = env[key]?.trim();
		if (value && value.length > 0) out[key] = value;
	}
	return out;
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
		async stageLaunch(creatorSessionId, first) {
			try {
				const { prepareSessionLaunch } = await import("../domains/agentives/index.js");
				return { ok: true, launch: await prepareSessionLaunch(creatorSessionId, first) };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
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
