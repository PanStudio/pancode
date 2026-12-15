// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanTerm tabs that run PanCode: one tab per open thread (product spec §2). Opening a thread focuses its tab when one
 * is open and otherwise opens `pancode --resume <member>` in that member's own folder; a folder with no thread yet
 * opens plain `pancode` there.
 * Outside an attended PanTerm (herdr, other terminals, headless) nothing here runs and callers keep their notice.
 */

import { lstatSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { GLYPH } from "../../core/glyphs.js";
import { sameDirectory } from "../../core/leading-cd.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { activatedNativeSwitch } from "../../core/running-build.js";
import { assertSafeId } from "../../core/safe-id.js";
import { sanitizeCallTargetText } from "../call-target/call-target.js";
import type { LiveSessionRecord } from "../heartbeat/heartbeat.js";
import { listLiveSessions, liveSessionsDir, liveSessionView, ownerOnThisHost } from "../heartbeat/heartbeat.js";
import { redactSecretString } from "../secrets/redaction.js";
import {
	focusPantermTab,
	isPantermControlAvailable,
	isWindowsNamedPipeChannel,
	listPantermSurfaces,
	openPantermTab,
	PANTERM_CONTROL_ENV,
	PANTERM_PANE_ENV,
	PANTERM_TAB_ENV,
	type PantermControlOptions,
} from "./control.js";
import type { PantermOpenTabRequest, PantermSurface } from "./control-types.js";

const MAX_TAB_TITLE_CHARS = 44;
const TITLE_SEGMENTS = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const VALID_WSL_TOKEN = /^[A-Za-z0-9_][\w.-]{0,63}$/u;

export interface PantermTabHost {
	readonly env: NodeJS.ProcessEnv;
	readonly platform: NodeJS.Platform;
	readonly execPath: string;
	readonly entryScript?: string;
}

/**
 * Resolves the PanCode launch vector from `<prefix>/install.json` so tabs opened after a native upgrade run the
 * activated version's Node and entry instead of the running process's old executable.
 */
export function pancodeLaunchCommand(): [string, ...string[]] {
	const next = activatedNativeSwitch(resolvePackageRoot());
	if (next !== null && next.node !== null) return [next.node, next.entry];
	const entry = process.argv[1];
	return entry !== undefined && entry !== process.execPath ? [process.execPath, entry] : [process.execPath];
}

const processHost = (): PantermTabHost => {
	const [execPath, entryScript] = pancodeLaunchCommand();
	return {
		env: process.env,
		platform: process.platform,
		execPath,
		...(entryScript !== undefined ? { entryScript } : {}),
	};
};

/** Automatic titles name the task, not the agent or its group. Explicit renames bypass this. */
export function pantermTabTitle(text: string): string {
	const line = redactSecretString(sanitizeCallTargetText(text))
		.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
		.trim()
		.replace(/^(?:please\s+|(?:can|could|would) you\s+)+/iu, "")
		.split(/\s+/u, 3)
		.join(" ")
		.replace(/[.,:;!?]+$/u, "");
	if (line.length <= MAX_TAB_TITLE_CHARS) return line;
	const cut = TITLE_SEGMENTS.segment(line).containing(MAX_TAB_TITLE_CHARS - 1);
	return `${line.slice(0, cut?.index).trimEnd()}${GLYPH.ellipsis}`;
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

function sessionAncestors(pid: number): Set<number> {
	const seen = new Set<number>([pid]);
	if (process.platform !== "linux") return seen;
	let current = pid;
	for (let depth = 0; depth < 12; depth += 1) {
		let stat: string;
		try {
			stat = readFileSync(`/proc/${current}/stat`, "utf8");
		} catch {
			// Process exited or /proc is unavailable; keep collected ancestors.
			break;
		}
		const close = stat.lastIndexOf(")");
		if (close < 0) break;
		const ppid = Number(
			stat
				.slice(close + 1)
				.trim()
				.split(/\s+/u)[1],
		);
		if (!Number.isSafeInteger(ppid) || ppid <= 1 || seen.has(ppid)) break;
		seen.add(ppid);
		current = ppid;
	}
	return seen;
}

type PaneIdentity = Pick<PantermSurface, "id" | "pid" | "cwd">;

function sameFolder(pane: PaneIdentity, cwd: string): boolean {
	return pane.cwd !== "" && (pane.cwd === cwd || sameDirectory(pane.cwd, cwd));
}

export function matchLivePane<T extends PaneIdentity>(panes: readonly T[], record: LiveSessionRecord): T | undefined {
	const { pid, pantermPane, cwd } = record;
	const direct = panes.find((p) => p.pid === pid);
	if (direct) return direct;
	const ancestors = sessionAncestors(pid);
	// Pane numbers repeat across windows with different control channels. Prefer process identity;
	// Windows has no pid, so corroborate its pane id with the session's OSC 7 folder when reported.
	return (
		panes.find((p) => p.pid !== null && ancestors.has(p.pid)) ??
		panes.find((p) => p.id === pantermPane && (p.pid === null || process.platform === "darwin") && sameFolder(p, cwd))
	);
}

async function focusPane(id: string): Promise<ThreadTabResult> {
	const focused = await focusPantermTab(id);
	return focused.ok ? { ok: true, tab: "focused" } : focused;
}

function localAttachSocketExists(sessionId: string): boolean {
	if (process.platform === "win32") return false;
	try {
		assertSafeId(sessionId, "session");
		return lstatSync(join(liveSessionsDir(), `${sessionId}.attach.sock`), { throwIfNoEntry: false })?.isSocket() === true;
	} catch {
		return false;
	}
}

function matchTaggedPane(
	panes: readonly PantermSurface[],
	tag: string,
	sessionId: string | null,
): PantermSurface | undefined {
	// The launch tag survives renames and a restart of the caller, but not the pane it identifies;
	// skip a tagged pane that another live session now occupies.
	const tagged = panes.filter((p) => p.tag === tag || (sessionId !== null && p.tag === sessionId));
	if (tagged.length === 0) return undefined;
	const occupied = new Set<string>();
	for (const view of listLiveSessions().sessions) {
		if (view.record.id === sessionId || ownerOnThisHost(view) !== "alive") continue;
		const pane = matchLivePane(panes, view.record);
		if (pane) occupied.add(pane.id);
	}
	return tagged.find((p) => !occupied.has(p.id));
}

async function focusExisting(request: ThreadTabRequest, tag: string, open: OpenTab): Promise<ThreadTabResult | null> {
	const listed = await listPantermSurfaces();
	if (!listed.ok) return listed;
	const self = process.env[PANTERM_PANE_ENV]?.trim();
	const tab = self ? listed.surfaces.find((s) => s.id === self)?.tabId : process.env[PANTERM_TAB_ENV]?.trim();
	const panes = listed.surfaces.filter(
		(s) => s.kind === "pane" && !s.exited && (self ? s.id !== self : s.tabId !== tab),
	);
	const live = request.sessionId === null ? null : liveSessionView(request.sessionId);
	if (live !== null && request.sessionId !== null) {
		const owner = ownerOnThisHost(live);
		if (owner === "alive") {
			const match = matchLivePane(panes, live.record);
			if (match) return focusPane(match.id);
			// Host-owned live session on this machine without a matching PanTerm pane: attach instead of spawning a second owner.
			if (localAttachSocketExists(request.sessionId)) {
				const existingAttach = matchTaggedPane(panes, tag, request.sessionId);
				if (existingAttach) return focusPane(existingAttach.id);
				const launch = pantermTabLaunch(["session", "attach", request.sessionId], {
					cwd: request.home,
					title: request.title,
				});
				const opened = await open({ ...launch, tag }, {});
				return opened.ok ? { ok: true, tab: "opened" } : opened;
			}
		}
		if (owner === "alive" || (owner === "foreign" && !live.stale))
			return {
				ok: false,
				error: "This session is open in another terminal; switch to it there or stop it before resuming.",
			};
	}
	const known = matchTaggedPane(panes, tag, request.sessionId);
	if (known) return focusPane(known.id);
	const title = pantermTabTitle(request.title);
	if (!title) return null;
	const titled = new Set(
		listed.surfaces
			.filter((s) => s.kind === "tab" && s.id !== tab && !s.tag && pantermTabTitle(s.title) === title)
			.map((s) => s.id),
	);
	const matches = panes.filter((p) => p.focused && !p.tag && titled.has(p.tabId) && sameFolder(p, request.home));
	return matches.length === 1 && matches[0] ? focusPane(matches[0].id) : null;
}

type OpenTab = (
	launch: PantermOpenTabRequest,
	options: PantermControlOptions,
) => Promise<{ ok: true; tabId: string } | { ok: false; error: string }>;

async function focusOrOpen(request: ThreadTabRequest, tag: string | null, open: OpenTab): Promise<ThreadTabResult> {
	if (tag !== null) {
		const focused = await focusExisting(request, tag, open);
		if (focused) return focused;
	}
	const launch = pantermTabLaunch(request.sessionId !== null ? ["--resume", request.sessionId] : [], {
		cwd: request.home,
		title: request.title,
	});
	const opened = await open(tag === null ? launch : { ...launch, tag }, {});
	return opened.ok ? { ok: true, tab: "opened" } : opened;
}

const opening = new Map<string, Promise<ThreadTabResult>>();

/** Repeated activations before the window answers must not launch competing resumes. */
export function openThreadTab(
	request: ThreadTabRequest,
	{ openTab = openPantermTab }: { openTab?: OpenTab } = {},
): Promise<ThreadTabResult> {
	const tag = request.threadId ?? request.sessionId;
	if (tag === null) return focusOrOpen(request, null, openTab);
	const key = request.sessionId ?? tag;
	const pending = opening.get(key);
	if (pending) return pending;
	const result = focusOrOpen(request, tag, openTab).finally(() => opening.delete(key));
	opening.set(key, result);
	return result;
}
