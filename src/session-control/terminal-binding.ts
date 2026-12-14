// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the terminal host port (`terminal-host.ts`) to this process: the PanTerm control v2 client, the
 * cross-session mail launch staging, the ids PanTerm handed this pane, and how a program starts in a new tab here.
 * Loaded on a session's first terminal op, so no surface pays for it at boot.
 */
import { userInfo } from "node:os";
import { join } from "node:path";
import { managedHerdrRef } from "../core/terminal-host.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import { isManagedRemoteTabSession } from "../lib/herdr/remote-tab-host.js";
import {
	closePantermSurface,
	focusPantermTab,
	hidePantermTab,
	isPantermControlAvailable,
	layoutPantermPanes,
	listPantermWindow,
	openLegacyPantermTab,
	PANTERM_PANE_ENV,
	PANTERM_TAB_ENV,
	placePantermPane,
	resizePantermPane,
	sendPantermText,
	showPantermTab,
	splitPantermPane,
	subscribePantermEvents,
	titlePantermTab,
	watchPantermWindow,
} from "../lib/panterm/control.js";
import { pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import { createRemoteLaneClient } from "./remote-lane-client.js";
import type { PantermClient, StageSessionLaunch, TerminalBinding, TerminalProgram } from "./terminal-host.js";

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

function createMailLaunchHooks(): Pick<TerminalBinding, "stageLaunch" | "awaitLaunch"> {
	const stageLaunch: StageSessionLaunch = async (creatorSessionId, first) => {
		try {
			const { prepareSessionLaunch } = await import("../domains/agentives/index.js");
			return { ok: true, launch: await prepareSessionLaunch(creatorSessionId, first) };
		} catch (error) {
			return { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
	};
	return {
		stageLaunch,
		async awaitLaunch(creatorSessionId, token, timeoutMs, signal) {
			try {
				const { launchedChild } = await import("../domains/agentives/index.js");
				return await launchedChild(creatorSessionId, token, timeoutMs, signal);
			} catch {
				// Failing to observe check-in never turns an opened tab into a failed launch.
				return null;
			}
		},
	};
}

export async function bindTerminal(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<TerminalBinding | { readonly unavailable: string }> {
	if (process.stdout.isTTY !== true) return { unavailable: "tab and pane control is unavailable in this session" };
	const entry = process.argv[1];
	const pancode = entry !== undefined && entry !== process.execPath ? [process.execPath, entry] : [process.execPath];
	const mailHooks = createMailLaunchHooks();

	if (!isPantermControlAvailable(env)) {
		const remoteRef = managedHerdrRef(env);
		if (remoteRef !== null && isManagedRemoteTabSession(env)) {
			return {
				client: null,
				remoteLane: createRemoteLaneClient(remoteRef),
				self: { tabId: null, paneId: null },
				pancode,
				homeEnv: homeEnv(env),
				...mailHooks,
				program: () => ({ error: "remote tab lane launches fixed PanCode tabs through the local window bridge only" }),
			};
		}
		return { unavailable: "tab and pane control is unavailable in this session" };
	}
	const controlOptions = { env, platform };
	const client: PantermClient = {
		list: () => listPantermWindow(controlOptions),
		watch: (onSnapshot, onEnd) => watchPantermWindow(onSnapshot, { ...controlOptions, onEnd }),
		place: (request) => placePantermPane(request, controlOptions),
		layout: () => layoutPantermPanes(controlOptions),
		open: (request) => openLegacyPantermTab(request, controlOptions),
		split: (request) => splitPantermPane(request, controlOptions),
		close: (id) => closePantermSurface(id, controlOptions),
		hide: (id) => hidePantermTab(id, controlOptions),
		show: (id) => showPantermTab(id, controlOptions),
		focus: (id) => focusPantermTab(id, controlOptions),
		title: (id, text) => titlePantermTab(id, text, controlOptions),
		resize: (id, ratio) => resizePantermPane(id, ratio, controlOptions),
		send: (id, text) => sendPantermText(id, text, controlOptions),
		subscribe(onEvent, onEnd) {
			let disposed = false;
			let unsubscribe: (() => void) | null = null;
			void subscribePantermEvents(
				(event) => {
					if (!disposed) onEvent(event);
				},
				{
					...controlOptions,
					onEnd: (why) => {
						unsubscribe = null;
						if (!disposed) onEnd(why);
					},
				},
			).then((result) => {
				if (!result.ok) {
					if (!disposed) onEnd(result);
					return;
				}
				if (disposed) result.unsubscribe();
				else unsubscribe = result.unsubscribe;
			});
			return () => {
				disposed = true;
				unsubscribe?.();
				unsubscribe = null;
			};
		},
	};
	return {
		client,
		self: { tabId: idFrom(env, PANTERM_TAB_ENV), paneId: idFrom(env, PANTERM_PANE_ENV) },
		pancode,
		homeEnv: homeEnv(env),
		...mailHooks,
		program(vector, tab, extraEnv): TerminalProgram | { readonly error: string } {
			const [program, ...args] = vector;
			if (program === undefined) return { error: "nothing to run" };
			const launch = pantermTabLaunch(args, tab, { env, platform, execPath: program });
			return {
				program: launch.program,
				args: launch.args,
				cwd: launch.cwd,
				title: launch.title,
				...(Object.keys(extraEnv).length > 0 ? { env: extraEnv } : {}),
			};
		},
	};
}
