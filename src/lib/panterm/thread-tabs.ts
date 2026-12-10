// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanTerm tabs that run PanCode: one tab per open thread (product spec §2) and the worker lane tabs beside it
 * (`src/interactive/panterm-lane-tabs.ts`). Opening a thread focuses its tab when one is open and otherwise opens
 * `pancode --resume <member>` in that member's own folder; a folder with no thread yet opens plain `pancode` there.
 * Outside an attended PanTerm (herdr, other terminals, headless) nothing here runs and callers keep their notice.
 */

import { userInfo } from "node:os";
import { GLYPH } from "../../core/glyphs.js";
import {
	focusPantermTab,
	isPantermControlAvailable,
	isWindowsNamedPipeChannel,
	openPantermTab,
	PANTERM_CONTROL_ENV,
	PANTERM_TAB_ENV,
	type PantermControlOptions,
	type PantermTabInfo,
	readPantermTabs,
} from "./control.js";
import type { PantermOpenTabRequest } from "./control-types.js";

const MAX_TAB_TITLE_CHARS = 44;
const VALID_WSL_TOKEN = /^[A-Za-z0-9_][\w.-]{0,63}$/u;

export interface PantermTabHost {
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly execPath: string;
	readonly entryScript?: string;
}

const processHost = (): PantermTabHost => ({
	env: process.env,
	platform: process.platform,
	execPath: process.execPath,
	...(process.argv[1] !== undefined ? { entryScript: process.argv[1] } : {}),
});

/** One line, at most {@link MAX_TAB_TITLE_CHARS} characters, for PanTerm's tab strip. */
export function pantermTabTitle(text: string): string {
	const line = text
		.replace(/\p{Cc}+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim();
	return line.length <= MAX_TAB_TITLE_CHARS
		? line
		: `${line.slice(0, MAX_TAB_TITLE_CHARS - 1).trimEnd()}${GLYPH.ellipsis}`;
}

function wslUser(env: NodeJS.ProcessEnv): string | null {
	const fromEnv = env.USER?.trim();
	if (fromEnv && VALID_WSL_TOKEN.test(fromEnv)) return fromEnv;
	try {
		const name = userInfo().username.trim();
		if (VALID_WSL_TOKEN.test(name)) return name;
	} catch {
		// Fall back to the distribution's default user.
	}
	return null;
}

/**
 * The PanTerm `open` request running this PanCode with `args` in `cwd`, identical on native Linux, macOS and Windows
 * and on Windows PanTerm driving a WSL2 PanCode, where the tab starts `wsl.exe` into the same distribution and user.
 */
export function pantermTabLaunch(
	args: readonly string[],
	tab: { cwd: string; title: string },
	host: PantermTabHost = processHost(),
): PantermOpenTabRequest & { cwd: string; title: string; program: string; args: string[] } {
	const command = [host.execPath];
	if (host.entryScript && host.entryScript !== host.execPath) command.push(host.entryScript);
	command.push(...args);
	const title = pantermTabTitle(tab.title);
	const channel = (host.env[PANTERM_CONTROL_ENV] ?? "").trim();
	if (host.platform === "linux" && isWindowsNamedPipeChannel(channel)) {
		const distro = host.env.WSL_DISTRO_NAME?.trim();
		const user = wslUser(host.env);
		const wslArgs: string[] = [];
		if (distro && VALID_WSL_TOKEN.test(distro)) wslArgs.push("-d", distro);
		if (user !== null) wslArgs.push("-u", user);
		if (tab.cwd.length > 0) wslArgs.push("--cd", tab.cwd);
		// GNU env stops reading options at the first NAME=value, so a `--` after them would run as the command.
		wslArgs.push("--exec", "env", "TERM_PROGRAM=PanTerm", "COLORTERM=truecolor", ...command);
		return { cwd: "", title, program: "wsl.exe", args: wslArgs };
	}
	return { cwd: tab.cwd, title, program: command[0] as string, args: command.slice(1) };
}

/** True when this process may open and focus PanTerm tabs: an attended TTY drawing straight into PanTerm. */
export function threadTabsAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
	return process.stdout.isTTY === true && isPantermControlAvailable(env);
}

export interface ThreadTabRequest {
	/** Null for a folder with no thread yet: the tab's PanCode makes the folder's thread. */
	threadId: string | null;
	title: string;
	/** The tab's working directory: the resumed member's own folder, where `--resume` finds it, else the folder. */
	home: string;
	/** The member to resume, or null for plain `pancode`. */
	sessionId: string | null;
}

export type ThreadTabResult = { ok: true; tab: "focused" | "opened" } | { ok: false; error: string };

type TabStep<T extends object = object> = Promise<
	({ readonly ok: true } & T) | { readonly ok: false; readonly error: string }
>;

export interface ThreadTabDeps {
	host?: PantermTabHost;
	listTabs?: () => Promise<PantermTabInfo[] | null>;
	openTab?: (input: PantermOpenTabRequest, options: PantermControlOptions) => TabStep<{ tabId: string }>;
	focusTab?: (tabId: string, options: PantermControlOptions) => TabStep;
}

/** Tabs this process opened, by thread: exact even when two threads share a title. */
const openedByThread = new Map<string, string>();

/**
 * Focus the thread's tab when one is open (one this process opened, else one titled as the thread, never this
 * process's own tab), else open one. Never throws.
 */
export async function openThreadTab(request: ThreadTabRequest, deps: ThreadTabDeps = {}): Promise<ThreadTabResult> {
	const host = deps.host ?? processHost();
	const options = { env: host.env, platform: host.platform };
	let listError = "PanTerm did not answer its control channel.";
	const listTabs =
		deps.listTabs ??
		(async () => {
			const reply = await readPantermTabs(options);
			if (reply.ok) return reply.value;
			listError = reply.error;
			return null;
		});
	const openTab = deps.openTab ?? openPantermTab;
	const focusTab = deps.focusTab ?? focusPantermTab;
	const title = pantermTabTitle(request.title);
	const tabs = await listTabs();
	if (tabs === null) return { ok: false, error: listError };
	const self = host.env[PANTERM_TAB_ENV]?.trim();
	const remembered = request.threadId !== null ? openedByThread.get(request.threadId) : undefined;
	const existing =
		tabs.find((tab) => tab.id === remembered) ??
		(request.threadId !== null
			? tabs.find((tab) => tab.id !== self && pantermTabTitle(tab.title) === title && title.length > 0)
			: undefined);
	if (existing) {
		const focused = await focusTab(existing.id, options);
		if (!focused.ok) return focused;
		if (request.threadId !== null) openedByThread.set(request.threadId, existing.id);
		return { ok: true, tab: "focused" };
	}
	const launch = pantermTabLaunch(
		request.sessionId !== null ? ["--resume", request.sessionId] : [],
		{
			cwd: request.home,
			title: request.title,
		},
		host,
	);
	const opened = await openTab(launch, options);
	if (!opened.ok) return opened;
	if (request.threadId !== null) openedByThread.set(request.threadId, opened.tabId);
	return { ok: true, tab: "opened" };
}
