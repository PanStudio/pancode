// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the terminal host port (`terminal-host.ts`) to this process: native PanTerm control v2,
 * or an attended terminal multiplexer (herdr, tmux, Zellij) adapted to the polling `PantermClient`
 * contract, along with cross-session mail launch staging, self coordinates, and launch vector builder.
 * Loaded lazily on a session's first terminal op, so no surface pays for it at boot.
 */
import { userInfo } from "node:os";
import { join } from "node:path";
import { managedHerdrRef, outerHerdrCoords } from "../core/terminal-host.js";
import { resolvePancodeDirs } from "../core/xdg.js";
import type { MuxBoundClient } from "../lib/mux/common.js";
import {
	applyPantermTabLayout,
	closePantermSurface,
	focusNextWaitingPanterm,
	focusPantermTab,
	foldPantermGroup,
	groupPantermTab,
	hidePantermTab,
	isPantermControlAvailable,
	layoutPantermPanes,
	listPantermWindow,
	movePantermTab,
	openLegacyPantermTab,
	orderPantermFloat,
	PANTERM_PANE_ENV,
	PANTERM_TAB_ENV,
	placePantermPane,
	readPantermTabLayout,
	resizePantermPane,
	sendPantermText,
	showPantermTab,
	splitPantermPane,
	stylePantermTab,
	subscribePantermEvents,
	swapPantermPanes,
	titlePantermPane,
	titlePantermTab,
	watchPantermWindow,
	zoomPantermPane,
} from "../lib/panterm/control.js";
import { pancodeLaunchCommand, pantermTabLaunch } from "../lib/panterm/thread-tabs.js";
import type { PantermClient, StageSessionLaunch, TerminalBinding, TerminalProgram } from "./terminal-host.js";

const UNAVAILABLE = { unavailable: "tab and pane control is unavailable in this session" } as const;
const TMUX_PANE_RE = /^%\d+$/u;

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
 * PanTerm and multiplexers start panes with their own environment, so a child shares this session's PanCode home
 * (its staged launch, mailbox, credentials and scratch isolation) only when a home this process took from its
 * environment is handed over.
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

function hasTmuxSignal(env: NodeJS.ProcessEnv): boolean {
	const tmux = env.TMUX?.trim();
	const pane = env.TMUX_PANE?.trim();
	return tmux !== undefined && tmux.length > 0 && pane !== undefined && TMUX_PANE_RE.test(pane);
}

function hasZellijSignal(env: NodeJS.ProcessEnv): boolean {
	const sessionName = env.ZELLIJ_SESSION_NAME?.trim();
	if (sessionName !== undefined && sessionName.length > 0) return true;
	const zellij = env.ZELLIJ?.trim().toLowerCase();
	return zellij !== undefined && zellij.length > 0 && zellij !== "0" && zellij !== "false";
}

type MailLaunchHooks = Pick<TerminalBinding, "stageLaunch" | "awaitLaunch" | "stageHostLaunch">;

function createMailLaunchHooks(): MailLaunchHooks {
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
		async stageHostLaunch(creatorSessionId, endpoint, first, token) {
			try {
				const { prepareHostSessionLaunch } = await import("../domains/agentives/index.js");
				return { ok: true, launch: await prepareHostSessionLaunch(creatorSessionId, endpoint, first, token) };
			} catch (error) {
				return { ok: false, error: error instanceof Error ? error.message : String(error) };
			}
		},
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

function buildNativeBinding(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	mailHooks: MailLaunchHooks,
): TerminalBinding {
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
		moveTab: (id, how, ref) => movePantermTab(id, how, ref, controlOptions),
		groupTab: (id, mode, key) => groupPantermTab(id, mode, key, controlOptions),
		foldGroup: (id, on) => foldPantermGroup(id, on, controlOptions),
		floatOrder: (id, to) => orderPantermFloat(id, to, controlOptions),
		zoom: (id, on) => zoomPantermPane(id, on, controlOptions),
		titlePane: (id, text) => titlePantermPane(id, text, controlOptions),
		nextWaiting: () => focusNextWaitingPanterm(controlOptions),
		tabLayout: (id) => readPantermTabLayout(id, controlOptions),
		applyLayout: (id, layout) => applyPantermTabLayout(id, layout, controlOptions),
		swap: (a, b) => swapPantermPanes(a, b, controlOptions),
		style: (id, style) => stylePantermTab(id, style, controlOptions),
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
		get pancode() {
			return pancodeLaunchCommand();
		},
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

function hasNulOrLineBreak(value: string): boolean {
	return value.includes("\0") || value.includes("\r") || value.includes("\n");
}

function buildMuxBinding(bound: MuxBoundClient, env: NodeJS.ProcessEnv, mailHooks: MailLaunchHooks): TerminalBinding {
	const client: PantermClient = bound.client;
	return {
		client,
		self: bound.self,
		get pancode() {
			return pancodeLaunchCommand();
		},
		homeEnv: homeEnv(env),
		...mailHooks,
		program(vector, tab, extraEnv): TerminalProgram | { readonly error: string } {
			const [program, ...args] = vector;
			if (program === undefined || program.length === 0 || program.includes("\0")) return { error: "nothing to run" };
			if (args.some((arg) => arg.includes("\0"))) return { error: "program arguments cannot contain NUL bytes" };
			if (hasNulOrLineBreak(tab.cwd)) return { error: "working directory cannot contain NUL or newline characters" };
			if (hasNulOrLineBreak(tab.title)) return { error: "title cannot contain NUL or newline characters" };
			const envCopy: Record<string, string> = {};
			for (const [key, value] of Object.entries(extraEnv)) {
				if (key.includes("\0") || value.includes("\0")) return { error: `invalid environment variable '${key}'` };
				envCopy[key] = value;
			}
			return {
				program,
				args,
				cwd: tab.cwd,
				title: tab.title,
				...(Object.keys(envCopy).length > 0 ? { env: envCopy } : {}),
			};
		},
	};
}

export async function bindTerminal(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
): Promise<TerminalBinding | { readonly unavailable: string }> {
	if (process.stdout.isTTY !== true) return UNAVAILABLE;
	const mailHooks = createMailLaunchHooks();

	if (isPantermControlAvailable(env)) return buildNativeBinding(env, platform, mailHooks);

	const herdrCoords = outerHerdrCoords(env);
	if (herdrCoords !== null) {
		if (managedHerdrRef(env) !== null) return UNAVAILABLE;
		const { createHerdrMuxClient } = await import("../lib/herdr/control-client.js");
		const bound = await createHerdrMuxClient({ coords: herdrCoords, env, platform });
		return bound === null ? UNAVAILABLE : buildMuxBinding(bound, env, mailHooks);
	}

	if (hasTmuxSignal(env)) {
		const { createTmuxMuxClient } = await import("../lib/mux/tmux-client.js");
		const bound = await createTmuxMuxClient({ env, platform });
		return bound === null ? UNAVAILABLE : buildMuxBinding(bound, env, mailHooks);
	}

	if (hasZellijSignal(env)) {
		const { createZellijMuxClient } = await import("../lib/mux/zellij-client.js");
		const bound = await createZellijMuxClient({ env, platform });
		return bound === null ? UNAVAILABLE : buildMuxBinding(bound, env, mailHooks);
	}

	return UNAVAILABLE;
}
