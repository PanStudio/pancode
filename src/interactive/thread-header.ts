// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The thread header (product spec §4): two rows above the transcript, the only place the current thread's goal
 * appears. Row 1 is the state, the goal and the `⚙` config chip; row 2 is the thread's folders (home first),
 * `+ attach`, and its sessions. The thread is read off the render path on bus events; the frame only lays it out.
 * Mouse clicks act where the fullscreen screen routes them; every action goes through the operator's card.
 */

import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { GLYPH } from "../core/glyphs.js";
import { PRESET_SLOTS, type PresetSlot } from "../core/presets.js";
import { asciiOnly } from "../core/terminal-preferences.js";
import { type ThreadConfig, threadConfigIssue } from "../core/thread-config.js";
import type { SessionMeta } from "../domains/session/contract.js";
import { editMemberGoal } from "../domains/session/index.js";
import type { ThreadEdit } from "../domains/session/thread-contract.js";
import {
	type Component,
	MouseRegion,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import { AUTONOMY_LEVELS } from "../lib/autonomy/autonomy.js";
import { sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { openThreadTab, threadTabsAvailable } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { type GoalEntry, goalTabHome, openElsewhereNotice } from "./sidebar-goals.js";
import { GOAL_STATE_SPRITE } from "./sidebar-nav-model.js";
import { pancodeTheme } from "./theme/index.js";
import { collapseHomePath, fitPathLabel } from "./theme/labels.js";
import { railSprite } from "./theme/rail-sprites.js";

const SESSION_CHIPS = 3;

export interface ThreadHeaderDeps {
	/** The current thread with its live projection, or null before a session exists. May read the disk. */
	read(rescan: boolean): GoalEntry | null;
	current(): SessionMeta | null;
	/** The effective chat model and autonomy, thread layer included, and whether the user file accepted yolo. */
	settings(): { model: string | null; autonomy: string; yoloAccepted: boolean } | null;
	ask: AskUserHandler;
	/** Resume a member in this process; returns why it cannot, or null. */
	resume(sessionId: string): Promise<string | null>;
	/** Show the folder in the rail's FOLDERS view; false when the rail cannot. */
	revealFolder?: (path: string) => boolean;
	/** True while no modal, prompt or menu owns the screen. */
	canInteract(): boolean;
	notify(text: string): void;
	requestRender(): void;
	subscribe(listener: () => void): () => void;
}

type HeaderAction =
	| { kind: "config" }
	| { kind: "folder"; path: string }
	| { kind: "attach" }
	| { kind: "session"; sessionId: string };

interface Hit {
	y: number;
	start: number;
	end: number;
	action: HeaderAction;
}

export interface ThreadHeader {
	readonly component: Component;
	/** The current thread's title as last read, the terminal title PanTerm's thread tabs are found by. */
	title(): string | null;
	dispose(): void;
}

const short = (id: string): string => id.replace(/^t_/u, "").slice(0, 4);

function activity(meta: SessionMeta): string {
	return meta.lastActivityAt ?? meta.endedAt ?? meta.createdAt ?? "";
}

function modelWord(route: string | null | undefined): string | null {
	if (!route) return null;
	const base = route.split(":")[0] ?? route;
	const model = base.includes("/") ? base.slice(base.lastIndexOf("/") + 1) : base;
	return model.length > 0 ? model : null;
}

function expandFolder(text: string, cwd: string): string {
	const trimmed = text.trim();
	if (trimmed === "~") return homedir();
	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));
	return isAbsolute(trimmed) ? trimmed : resolve(cwd, trimmed);
}

/** Lays segments left to right, recording each one's columns, until `room` runs out. */
function lay(segments: ReadonlyArray<{ text: string; action?: HeaderAction }>, room: number, y: number, hits: Hit[]) {
	let line = "";
	let used = 0;
	for (const segment of segments) {
		const width = visibleWidth(segment.text);
		if (used + width > room) break;
		if (segment.action) hits.push({ y, start: used, end: used + width, action: segment.action });
		line += segment.text;
		used += width;
	}
	return { line, used };
}

export function createThreadHeader(deps: ThreadHeaderDeps): ThreadHeader {
	let entry: GoalEntry | null = null;
	/** The session the last read was for: a resume at startup or a switch announces itself on no bus event. */
	let readFor: string | null | undefined;
	/** Members open in some process, read with the thread so a frame never touches the live registry. */
	let live: ReadonlySet<string> = new Set();
	let hits: Hit[] = [];
	let pending: NodeJS.Immediate | undefined;
	let busy = false;
	let disposed = false;

	const reload = (rescan: boolean): void => {
		if (disposed) return;
		try {
			readFor = deps.current()?.id ?? null;
			entry = deps.read(rescan);
			const currentId = deps.current()?.id;
			live = new Set(
				(entry?.row.members ?? [])
					.filter((meta) => meta.id === currentId || sessionLiveOwner(meta) !== null)
					.map((meta) => meta.id),
			);
		} catch {
			// An unreadable thread keeps the last header; the rail and /resume report the store's error.
		}
		deps.requestRender();
	};
	const schedule = (): void => {
		if (pending !== undefined || disposed) return;
		pending = setImmediate(() => {
			pending = undefined;
			reload(false);
		});
	};
	const unsubscribe = deps.subscribe(schedule);
	schedule();

	const ask = async (header: string, question: string, options: string[], text = false) => {
		const result = await deps.ask([
			{ header, question, options: options.map((label) => ({ label })), ...(text ? {} : { fixedChoices: true }) },
		]);
		const answer = result.cancelled || result.timedOut !== undefined ? undefined : result.answers[0];
		if (!answer || answer.auto || answer.scripted) return null;
		return { option: answer.options?.[0], text: answer.value?.trim() || undefined };
	};

	const edit = (change: ThreadEdit): void => {
		const current = deps.current();
		if (!entry || !current) return;
		try {
			editMemberGoal({ sessionId: current.id, threadId: entry.row.id, revision: entry.row.revision }, change);
		} catch (error) {
			deps.notify(error instanceof Error ? error.message : String(error));
		}
		reload(true);
	};

	const editConfig = async (thread: GoalEntry): Promise<void> => {
		const config: ThreadConfig = thread.thread.config ?? {};
		const effective = deps.settings();
		const choices = [
			`Main route (${config.routes?.chat ?? `inherit: ${effective?.model ?? "unset"}`})`,
			`Autonomy (${config.autonomy ?? `inherit: ${effective?.autonomy ?? "default"}`})`,
			`Pin agent${Object.keys(config.agents ?? {}).length > 0 ? ` (${Object.keys(config.agents ?? {}).length} pinned)` : ""}`,
			...(Object.keys(config).length > 0 ? ["Clear thread config"] : []),
		];
		const pick = await ask("Thread config", `Panos settings for "${thread.row.title}" only`, choices);
		const index = choices.indexOf(pick?.option ?? "");
		let next: ThreadConfig | null = null;
		if (index === 0) {
			const route = await ask(
				"Main route",
				"Type connection[/model][:thinking] for this thread's chat, or pick Inherit.",
				["Inherit"],
				true,
			);
			if (!route) return;
			const { chat: _chat, ...routes } = config.routes ?? {};
			const value = route.text ?? (route.option === "Inherit" ? null : route.option);
			next = { ...config, routes: value ? { ...routes, chat: value } : routes };
			if (Object.keys(next.routes ?? {}).length === 0) delete next.routes;
		} else if (index === 1) {
			// Yolo stays behind its activation gate (#407): a thread offers it only once the user file accepted it, the
			// same acceptance the thread settings layer requires before it applies a thread's yolo.
			const levels = AUTONOMY_LEVELS.filter((level) => level !== "yolo" || effective?.yoloAccepted === true);
			const level = await ask("Autonomy", "Autonomy for this thread", [...levels, "Inherit"]);
			if (!level?.option) return;
			const { autonomy: _autonomy, ...rest } = config;
			next =
				level.option === "Inherit" ? rest : { ...rest, autonomy: level.option as NonNullable<ThreadConfig["autonomy"]> };
		} else if (index === 2) {
			const pin = await ask(
				"Pin agent",
				`Type agent=slot (slots: ${PRESET_SLOTS.join(", ")}); agent= alone unpins it.`,
				[],
				true,
			);
			const [agent, slot] = (pin?.text ?? "").split("=").map((part) => part.trim());
			if (!agent) return;
			const { [agent]: _dropped, ...agents } = config.agents ?? {};
			next = { ...config, agents: slot ? { ...agents, [agent]: slot as PresetSlot } : agents };
			if (Object.keys(next.agents ?? {}).length === 0) delete next.agents;
		} else if (index === 3) {
			next = {};
		}
		if (next === null) return;
		const issue = threadConfigIssue(next);
		if (issue) return deps.notify(`Thread config not changed: ${issue}.`);
		edit({ kind: "config", config: next });
	};

	const openSession = async (thread: GoalEntry, sessionId: string): Promise<void> => {
		const member = thread.row.members.find((meta) => meta.id === sessionId);
		if (!member || member.id === deps.current()?.id) return;
		if (sessionLiveOwner(member) !== null) {
			// Open in another process: its tab, when PanTerm can find one, is where it lives.
			if (!threadTabsAvailable())
				return deps.notify(`Session ${short(member.id)} is open in another terminal; switch to it there.`);
			const { home, problem } = goalTabHome(
				thread.thread,
				thread.thread.resources?.folders[0] ?? member.cwd ?? process.cwd(),
			);
			const tab = await openThreadTab({ threadId: thread.row.id, title: thread.row.title, home, sessionId });
			if (!tab.ok) deps.notify(`Session ${short(member.id)} is open in another terminal; switch to it there.`);
			else if (problem !== null) deps.notify(`Opened in ${home}, not its scratch folder: ${problem}`);
			return;
		}
		const elsewhere = openElsewhereNotice(member);
		if (elsewhere) return deps.notify(elsewhere);
		const blocked = await deps.resume(member.id);
		if (blocked) deps.notify(blocked);
	};

	// Left-click shows the folder in the rail; the menu, reached by right-click or where no rail shows it, detaches.
	const folderMenu = async (path: string): Promise<void> => {
		const detach = `Detach ${collapseHomePath(path)}`;
		if ((await ask("Folder", collapseHomePath(path), [detach]))?.option === detach)
			edit({ kind: "detach", folder: path });
	};

	const run = async (action: HeaderAction, button: "left" | "right"): Promise<void> => {
		const thread = entry;
		if (!thread || busy) return;
		busy = true;
		try {
			switch (action.kind) {
				case "config":
					return await editConfig(thread);
				case "folder":
					if (button === "left" && deps.revealFolder?.(action.path)) return;
					return await folderMenu(action.path);
				case "attach": {
					const answer = await ask("Attach folder", "Folder to attach to this thread (absolute or ~/path)", [], true);
					if (answer?.text) edit({ kind: "attach", folder: expandFolder(answer.text, process.cwd()) });
					return;
				}
				case "session":
					return await openSession(thread, action.sessionId);
			}
		} finally {
			busy = false;
		}
	};

	const render = (width: number): string[] => {
		hits = [];
		if ((deps.current()?.id ?? null) !== readFor) schedule();
		const thread = entry;
		if (!thread || width < 20) return [];
		const theme = pancodeTheme();
		const { row } = thread;
		const config = thread.thread.config;
		const effective = deps.settings();
		const configured = config !== undefined && Object.keys(config).length > 0;
		const agents = Object.keys(config?.agents ?? {}).length;
		const chipText = [
			`${GLYPH.threadConfig} ${modelWord(config?.routes?.chat) ?? modelWord(effective?.model) ?? "no model"}`,
			config?.autonomy ?? effective?.autonomy ?? "default",
			...(agents > 0 ? [`${agents} agent${agents === 1 ? "" : "s"}`] : []),
		].join(` ${GLYPH.sep} `);
		const chip = theme.fg(configured ? "accent" : "metadata", chipText);
		const chipWidth = visibleWidth(chipText);
		const glyph = railSprite(GOAL_STATE_SPRITE[row.state], "thread-header:state", asciiOnly());
		const goalRoom = Math.max(1, width - visibleWidth(glyph) - chipWidth - 2);
		const goal = truncateToWidth(theme.style("heading", row.title, { bold: true }), goalRoom);
		const left1 = `${glyph}${goal}`;
		const gap1 = Math.max(1, width - visibleWidth(left1) - chipWidth);
		hits.push({ y: 0, start: width - chipWidth, end: width, action: { kind: "config" } });
		const row1 = truncateToWidth(`${left1}${" ".repeat(gap1)}${chip}`, width);

		const folders = thread.thread.resources?.folders ?? [];
		const members = [...row.members].sort((a, b) => activity(b).localeCompare(activity(a)));
		const currentId = deps.current()?.id;
		const sessionSegments: Array<{ text: string; action?: HeaderAction }> = [
			{ text: theme.fg("metadata", `${GLYPH.threadSessions} `) },
		];
		for (const [index, meta] of members.slice(0, SESSION_CHIPS).entries()) {
			const word = `${short(meta.id)}${live.has(meta.id) ? " live" : ""}`;
			if (index > 0) sessionSegments.push({ text: theme.fg("separator", ` ${GLYPH.sep} `) });
			sessionSegments.push({
				text: theme.fg(meta.id === currentId ? "selectedOption" : "metadata", word),
				action: { kind: "session", sessionId: meta.id },
			});
		}
		const runs = row.activeRuns + row.completedRuns;
		if (runs > 0)
			sessionSegments.push({ text: theme.fg("metadata", ` ${GLYPH.sep} ${runs} run${runs === 1 ? "" : "s"}`) });
		const sessionsText = sessionSegments.map((segment) => segment.text).join("");
		const sessionsWidth = visibleWidth(sessionsText);
		const folderRoom = Math.max(0, width - sessionsWidth - 2);
		const folderSegments: Array<{ text: string; action?: HeaderAction }> = [];
		const chipRoom = Math.max(12, Math.floor(folderRoom / Math.max(1, Math.min(folders.length, 3))) - 4);
		for (const [index, folder] of folders.entries()) {
			const label = fitPathLabel(collapseHomePath(folder), chipRoom);
			folderSegments.push({
				text: `${theme.fg("workspacePath", `${GLYPH.threadFolder} ${label}`)}${index === 0 ? theme.fg("annotation", " (home)") : ""}  `,
				action: { kind: "folder", path: folder },
			});
		}
		if (folders.length === 0) folderSegments.push({ text: theme.fg("annotation", "no folder  ") });
		folderSegments.push({ text: theme.fg("commandHint", "+ attach"), action: { kind: "attach" } });
		const left2 = lay(folderSegments, folderRoom, 1, hits);
		const sessionStart = width - sessionsWidth;
		let offset = sessionStart;
		for (const segment of sessionSegments) {
			const segmentWidth = visibleWidth(segment.text);
			if (segment.action) hits.push({ y: 1, start: offset, end: offset + segmentWidth, action: segment.action });
			offset += segmentWidth;
		}
		const row2 = truncateToWidth(
			`${left2.line}${" ".repeat(Math.max(1, sessionStart - left2.used))}${sessionsText}`,
			width,
		);
		return [row1, row2];
	};

	const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
		if (event.shift || event.ctrl || event.alt) return undefined;
		if (event.button !== "left" && event.button !== "right") return undefined;
		const hit = hits.find((h) => h.y === event.y && event.x >= h.start && event.x < h.end);
		if (!hit) return undefined;
		if (event.type !== "press") return { handled: true, render: false };
		if (!deps.canInteract()) return { handled: true, render: false };
		void run(hit.action, event.button);
		return { handled: true, render: true };
	};

	return {
		component: new MouseRegion({ render, invalidate: () => undefined }, handleMouse),
		title: () => entry?.row.title ?? null,
		dispose(): void {
			disposed = true;
			unsubscribe();
			if (pending !== undefined) clearImmediate(pending);
		},
	};
}
