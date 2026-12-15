// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The thread header (product spec §4): two rows above the transcript, the only place the current thread's goal
 * appears. Row 1 is the state, the goal and the `⚙` config chip; row 2 is the thread's folders (home first),
 * `+ attach`, and its sessions. The thread is read off the render path on bus events; the frame only lays it out.
 * Mouse clicks act where the fullscreen screen routes them; every action goes through the operator's card. The
 * keyboard reaches the same items through the actions menu: Left and Right move between them, Enter does what a
 * click does and Esc returns to the composer.
 */

import { realpathSync } from "node:fs";
import { basename, isAbsolute, normalize, resolve } from "node:path";
import { expandHome } from "../core/expand-home.js";
import { GLYPH } from "../core/glyphs.js";
import { tierPolicy } from "../core/presentation-tier.js";
import { type ThreadConfig, threadConfigIssue } from "../core/thread-config.js";
import type { TurnSurfaceState } from "../core/views/surface-state.js";
import type { SessionMeta } from "../domains/session/contract.js";
import { editMemberGoal, sessionActivityAt } from "../domains/session/index.js";
import type { ThreadEdit } from "../domains/session/thread-contract.js";
import {
	type Component,
	MouseRegion,
	matchesKey,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import { AUTONOMY_LEVELS } from "../lib/autonomy/autonomy.js";
import { sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { threadTabsAvailable } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import type { RailFocusHint, RailFocusOwner } from "./keyboard-owner.js";
import { type GoalEntry, openElsewhereNotice, openGoalMemberTab } from "./sidebar-goals.js";
import { goalMark } from "./sidebar-nav-model.js";
import { railBand } from "./sidebar-popup.js";
import { pancodeTheme, RAIL_MARKS } from "./theme/index.js";
import { collapseHomePath, fitPathLabel } from "./theme/labels.js";

const SESSION_CHIPS = 3;
const ATTACH_LABEL = "+ attach";
const COMPACT_ATTACH_LABEL = "+";
/** Below W1 (44 cols), the thread header collapses to 1 row while keeping all interactive stops reachable. */
const THREAD_HEADER_W1_COLS = 44;

interface ThreadHeaderDeps {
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
	/** Open the current session on the web; absent where this process cannot open a browser. */
	openWeb?: () => Promise<void> | void;
	/** True while no modal, prompt or menu owns the screen. */
	canInteract(): boolean;
	/** This process's own turn: a wait on the operator reads as needs you, a turn in flight as working. */
	turnState(): TurnSurfaceState;
	notify(text: string): void;
	requestRender(): void;
	subscribe(listener: (rescan?: boolean) => void): () => void;
	/** The header took or gave back the keyboard, or its selection moved: what the footer names has changed. */
	onFocusChange?: () => void;
}

type HeaderAction =
	| { kind: "config" }
	| { kind: "web" }
	| { kind: "folder"; path: string }
	| { kind: "attach" }
	| { kind: "session"; sessionId: string };

/**
 * One item the keyboard stops on, keyed by what it is so a refresh keeps the selection. The state and the goal carry
 * no action, as a click on them does nothing; every other stop is also where a click lands.
 */
interface Stop {
	key: string;
	y: number;
	start: number;
	end: number;
	action?: HeaderAction;
}

interface Segment {
	text: string;
	stop?: { key: string; action?: HeaderAction };
}

interface DisplayedFolder {
	path: string;
	key: string;
	home: boolean;
	liveHere: boolean;
}

interface ThreadHeader extends RailFocusOwner {
	readonly component: Component;
	/** The current thread's title as last read, the terminal title PanTerm's thread tabs are found by. */
	title(): string | null;
	dispose(): void;
}

const short = (id: string): string => id.replace(/^t_/u, "").slice(0, 4);

function modelWord(route: string | null | undefined): string | null {
	if (!route) return null;
	const base = route.split(":")[0] ?? route;
	const model = base.includes("/") ? base.slice(base.lastIndexOf("/") + 1) : base;
	return model.length > 0 ? model : null;
}

function expandFolder(text: string, cwd: string): string {
	const expanded = expandHome(text.trim());
	return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

function sessionKey(meta: SessionMeta | null): string | null {
	return meta ? `${meta.id}\0${meta.cwd}` : null;
}

function normalizeFolder(folder: string): string {
	const normalized = normalize(folder);
	return normalized.length > 1 ? normalized.replace(/[\\/]+$/u, "") : normalized;
}

function realFolder(folder: string): string {
	const normalized = normalizeFolder(folder);
	try {
		return normalizeFolder(realpathSync(normalized));
	} catch {
		return normalized;
	}
}

function folderTag(folder: DisplayedFolder): string {
	if (folder.home) return " (home)";
	return folder.liveHere ? " (live)" : "";
}

/**
 * Displayed thread folders: attached resource folders (keeping `resources.folders[0]` first as `(home)`),
 * plus every distinct member folder and the current session's cwd, deduplicated by canonical key.
 * When the live session runs in a non-home folder, place it right after home so narrow terminals keep both visible.
 */
function collectFolders(
	attachedFolders: readonly string[],
	memberFolders: readonly string[],
	currentCwd: string | undefined,
	folderKey: (folder: string) => string,
): DisplayedFolder[] {
	const currentKey = currentCwd ? folderKey(currentCwd) : null;
	const seen = new Set<string>();
	const folders: DisplayedFolder[] = [];
	const push = (path: string | undefined, home: boolean): void => {
		if (!path) return;
		const key = folderKey(path);
		if (seen.has(key)) return;
		seen.add(key);
		folders.push({ path, key, home, liveHere: currentKey !== null && key === currentKey });
	};
	for (const [index, folder] of attachedFolders.entries()) push(folder, index === 0);
	push(currentCwd, false);
	for (const folder of memberFolders) push(folder, false);
	const liveIndex = folders.findIndex((folder) => folder.liveHere);
	const liveSlot = folders[0]?.home ? 1 : 0;
	if (liveIndex > liveSlot) {
		const [liveFolder] = folders.splice(liveIndex, 1);
		if (liveFolder) folders.splice(liveSlot, 0, liveFolder);
	}
	return folders;
}

function shortFolderName(folderPath: string): string {
	const name = basename(folderPath);
	return name.length > 0 ? name : collapseHomePath(folderPath);
}

/** Path-label cell budgets for each displayed folder, accounting for icons, tags, gaps and `+ attach`. */
function folderLabelRooms(folders: readonly DisplayedFolder[], folderRoom: number, compact = false): number[] {
	if (folders.length === 0) return [];
	const prefixWidth = visibleWidth(GLYPH.threadFolder) + 1;
	const attachExtra = 2 + visibleWidth(compact ? COMPACT_ATTACH_LABEL : ATTACH_LABEL);
	const rawWidths = folders.map((folder) =>
		visibleWidth(compact ? shortFolderName(folder.path) : collapseHomePath(folder.path)),
	);
	const chromeWidths = folders.map((folder) => prefixWidth + (compact ? 0 : visibleWidth(folderTag(folder))));
	let fitCount = Math.min(folders.length, 3);
	let labelBudget = 0;
	for (; fitCount >= 1; fitCount -= 1) {
		const fixed = chromeWidths.slice(0, fitCount).reduce((sum, w) => sum + w, 0) + 2 * (fitCount - 1);
		const withAttach = folderRoom - fixed - attachExtra;
		if (withAttach >= fitCount * 10) {
			labelBudget = withAttach;
			break;
		}
		const withoutAttach = folderRoom - fixed;
		if (withoutAttach >= fitCount * 8 || fitCount === 1) {
			labelBudget = Math.max(4, withoutAttach);
			break;
		}
	}
	const rooms = new Array<number>(folders.length).fill(Math.max(8, Math.floor(labelBudget / Math.max(1, fitCount))));
	const active = Array.from({ length: fitCount }, (_, index) => index);
	let remaining = labelBudget;
	while (active.length > 0) {
		const share = Math.floor(remaining / active.length);
		let settled = false;
		for (let i = active.length - 1; i >= 0; i -= 1) {
			const idx = active[i];
			if (idx === undefined) continue;
			const needed = rawWidths[idx] ?? 0;
			if (needed <= share) {
				rooms[idx] = needed;
				remaining -= needed;
				active.splice(i, 1);
				settled = true;
			}
		}
		if (!settled) {
			const base = Math.max(1, Math.floor(remaining / active.length));
			let extra = Math.max(0, remaining - base * active.length);
			for (const idx of active) {
				rooms[idx] = base + (extra > 0 ? 1 : 0);
				if (extra > 0) extra -= 1;
			}
			break;
		}
	}
	return rooms;
}

/** Lays segments from column `from`, recording each stop's columns, until `room` runs out. */
function lay(segments: readonly Segment[], room: number, y: number, stops: Stop[], from = 0) {
	let line = "";
	let used = 0;
	for (const segment of segments) {
		const width = visibleWidth(segment.text);
		if (used + width > room) break;
		if (segment.stop) stops.push({ ...segment.stop, y, start: from + used, end: from + used + width });
		line += segment.text;
		used += width;
	}
	return { line, used };
}

/** What Enter does on a stop, in the footer's words; null where a click does nothing. */
function enterWord(action: HeaderAction | undefined, currentId: string | undefined): string | null {
	if (action === undefined) return null;
	switch (action.kind) {
		case "config":
			return "config";
		case "web":
			return "open on web";
		case "folder":
			return "open";
		case "attach":
			return "attach";
		case "session":
			return action.sessionId === currentId ? null : "resume";
	}
}

interface CompactHeaderRowInput {
	width: number;
	title: string;
	glyph: string;
	glyphWidth: number;
	configured: boolean;
	hasOpenWeb: boolean;
	primaryFolder: DisplayedFolder | undefined;
	primarySession: SessionMeta | undefined;
	currentId: string | undefined;
	theme: ReturnType<typeof pancodeTheme>;
	banded: (key: string, text: string) => string;
	stops: Stop[];
}

/** W1 (< 44 cols): collapse to 1 row keeping compact `⚙` + folder + `+` + session tokens reachable via Ctrl+G e & mouse. */
function renderCompactHeaderRow(input: CompactHeaderRowInput): string {
	const {
		width,
		title,
		glyph,
		glyphWidth,
		configured,
		hasOpenWeb,
		primaryFolder,
		primarySession,
		currentId,
		theme,
		banded,
		stops,
	} = input;
	const rightSegments: Segment[] = [
		{
			text: banded("config", theme.fg(configured ? "accent" : "metadata", GLYPH.threadConfig)),
			stop: { key: "config", action: { kind: "config" } },
		},
	];
	if (hasOpenWeb) {
		rightSegments.push({ text: " " });
		rightSegments.push({
			text: banded("web", theme.fg("commandHint", "web")),
			stop: { key: "web", action: { kind: "web" } },
		});
	}
	if (primaryFolder) {
		const maxFolderChars = Math.max(4, Math.min(10, Math.floor((width - 14) / 2)));
		const folderName = truncateToWidth(shortFolderName(primaryFolder.path), maxFolderChars, GLYPH.ellipsis, false);
		const folderStopKey = `folder:${primaryFolder.key}`;
		rightSegments.push({ text: " " });
		rightSegments.push({
			text: banded(folderStopKey, theme.fg("workspacePath", `${GLYPH.threadFolder}${folderName}`)),
			stop: { key: folderStopKey, action: { kind: "folder", path: primaryFolder.path } },
		});
	}
	rightSegments.push({ text: " " });
	rightSegments.push({
		text: banded("attach", theme.fg("commandHint", COMPACT_ATTACH_LABEL)),
		stop: { key: "attach", action: { kind: "attach" } },
	});
	if (primarySession) {
		const sessionStopKey = `session:${primarySession.id}`;
		rightSegments.push({ text: " " });
		rightSegments.push({
			text: banded(
				sessionStopKey,
				theme.fg(primarySession.id === currentId ? "selectedOption" : "metadata", `#${short(primarySession.id)}`),
			),
			stop: { key: sessionStopKey, action: { kind: "session", sessionId: primarySession.id } },
		});
	}
	const rightWidth = rightSegments.reduce((sum, segment) => sum + visibleWidth(segment.text), 0);
	const goalRoom = Math.max(1, width - glyphWidth - 1 - rightWidth - 1);
	const goalText = truncateToWidth(theme.style("heading", title, { bold: true }), goalRoom, GLYPH.ellipsis);
	const goalWidth = visibleWidth(goalText);
	const left = `${glyph}${banded("goal", goalText)}`;
	const leftWidth = visibleWidth(left);
	stops.push({ key: "state", y: 0, start: 0, end: glyphWidth });
	stops.push({ key: "goal", y: 0, start: glyphWidth + 1, end: glyphWidth + 1 + goalWidth });
	const rightStart = Math.max(leftWidth + 1, width - rightWidth);
	const right = lay(rightSegments, Math.max(0, width - rightStart), 0, stops, rightStart);
	return truncateToWidth(
		`${left}${" ".repeat(Math.max(1, rightStart - leftWidth))}${right.line}`,
		width,
		GLYPH.ellipsis,
	);
}

export function createThreadHeader(deps: ThreadHeaderDeps): ThreadHeader {
	let entry: GoalEntry | null = null;
	/** The session id and cwd the last read was for: a resume, switch or `/cwd` move may fire no bus event. */
	let readFor: string | null | undefined;
	/** Members open in some process, read with the thread so a frame never touches the live registry. */
	let live: ReadonlySet<string> = new Set();
	/** Normalized folder -> real path, precomputed in `reload` so `layout` never does filesystem I/O. */
	let canonicalFolders: ReadonlyMap<string, string> = new Map();
	const folderKey = (folder: string): string => {
		const normalized = normalizeFolder(folder);
		return canonicalFolders.get(normalized) ?? normalized;
	};
	const isAttachedFolder = (thread: GoalEntry, path: string): boolean => {
		const target = folderKey(path);
		return (thread.thread.resources?.folders ?? []).some((folder) => folderKey(folder) === target);
	};
	/** The last frame's stops, left to right and row by row: the keyboard's order and the pointer's targets. */
	let stops: Stop[] = [];
	let pending: NodeJS.Immediate | undefined;
	let busy = false;
	let disposed = false;
	let focused = false;
	/** A press reached the header since `watchPress` last asked (#44). */
	let pressLanded = false;
	let selectedKey: string | null = null;
	/** Where the selection was, so a stop that leaves on a refresh hands it to its neighbour. */
	let selectedIndex = 0;
	let focusNoticeQueued = false;
	const focusChanged = (): void => {
		deps.onFocusChange?.();
		deps.requestRender();
	};
	/** A frame changed the focus or the selection; the footer hears it after the frame, never inside one. */
	const focusChangedAfterFrame = (): void => {
		if (focusNoticeQueued) return;
		focusNoticeQueued = true;
		queueMicrotask(() => {
			focusNoticeQueued = false;
			if (!disposed) focusChanged();
		});
	};

	const reload = (rescan: boolean): void => {
		if (disposed) return;
		try {
			const current = deps.current();
			readFor = sessionKey(current);
			entry = deps.read(rescan);
			const currentId = current?.id;
			const nextLive = new Set(
				(entry?.row.members ?? [])
					.filter((meta) => meta.id === currentId || sessionLiveOwner(meta) !== null)
					.map((meta) => meta.id),
			);
			if (currentId !== undefined) nextLive.add(currentId);
			live = nextLive;
			const nextCanonical = new Map<string, string>();
			const recordFolder = (folder: string | undefined): void => {
				if (!folder) return;
				const normalized = normalizeFolder(folder);
				if (!nextCanonical.has(normalized)) nextCanonical.set(normalized, realFolder(normalized));
			};
			for (const folder of entry?.thread.resources?.folders ?? []) recordFolder(folder);
			for (const folder of entry?.row.folders ?? []) recordFolder(folder);
			recordFolder(current?.cwd);
			canonicalFolders = nextCanonical;
		} catch {
			// An unreadable thread keeps the last header; the rail and /resume report the store's error.
		}
		deps.requestRender();
	};
	let pendingRescan = false;
	const schedule = (rescan = true): void => {
		if (rescan) pendingRescan = true;
		if (pending !== undefined || disposed) return;
		pending = setImmediate(() => {
			pending = undefined;
			const next = pendingRescan;
			pendingRescan = false;
			reload(next);
		});
	};
	const unsubscribe = deps.subscribe(schedule);
	schedule(false);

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
		const mainEntry = config.routes?.main;
		const mainLabel = typeof mainEntry === "string" ? mainEntry : mainEntry ? JSON.stringify(mainEntry) : null;
		const otherRouteCount = Object.keys(config.routes ?? {}).filter((key) => key !== "main").length;
		const choices = [
			`Main route (${mainLabel ?? `inherit: ${effective?.model ?? "unset"}`})`,
			`Autonomy (${config.autonomy ?? `inherit: ${effective?.autonomy ?? "default"}`})`,
			`Route role${otherRouteCount > 0 ? ` (${otherRouteCount} set)` : ""}`,
			...(Object.keys(config).length > 0 ? ["Clear thread config"] : []),
		];
		const pick = await ask("Thread config", `Panos settings for "${thread.row.title}" only`, choices);
		const index = choices.indexOf(pick?.option ?? "");
		let next: ThreadConfig | null = null;
		if (index === 0) {
			const route = await ask(
				"Main route",
				"Type connection[/model][:thinking] for this thread's main route, or pick Inherit.",
				["Inherit"],
				true,
			);
			if (!route) return;
			const { main: _main, ...routes } = config.routes ?? {};
			const value = route.text ?? (route.option === "Inherit" ? null : route.option);
			next = { ...config, routes: value ? { ...routes, main: value } : routes };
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
				"Route role",
				"Type role=connection[/model][:thinking] (for example coder=claude/sonnet-5-5); role= alone clears it.",
				[],
				true,
			);
			const eq = (pin?.text ?? "").indexOf("=");
			const role = eq > 0 ? (pin?.text ?? "").slice(0, eq).trim() : "";
			const target = eq > 0 ? (pin?.text ?? "").slice(eq + 1).trim() : "";
			if (!role) return;
			const { [role]: _dropped, ...routes } = config.routes ?? {};
			next = { ...config, routes: target ? { ...routes, [role]: target } : routes };
			if (Object.keys(next.routes ?? {}).length === 0) delete next.routes;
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
			const tab = threadTabsAvailable() ? await openGoalMemberTab(thread.row, member) : null;
			if (!tab?.ok) deps.notify(`Session ${short(member.id)} is open in another terminal; switch to it there.`);
			return;
		}
		const elsewhere = openElsewhereNotice(member);
		if (elsewhere) return deps.notify(elsewhere);
		const blocked = await deps.resume(member.id);
		if (blocked) deps.notify(blocked);
	};

	// Left-click shows the folder in the rail; the menu, reached by right-click or where no rail shows it, detaches
	// an attached resource folder or offers to attach a member-session folder not yet recorded on the thread.
	const folderMenu = async (thread: GoalEntry, path: string): Promise<void> => {
		const label = collapseHomePath(path);
		const attached = isAttachedFolder(thread, path);
		const verb = attached ? `Detach ${label}` : `Attach ${label}`;
		if ((await ask("Folder", label, [verb]))?.option === verb)
			edit(attached ? { kind: "detach", folder: path } : { kind: "attach", folder: path });
	};

	const run = async (action: HeaderAction, button: "left" | "right"): Promise<void> => {
		const thread = entry;
		if (!thread || busy) return;
		busy = true;
		try {
			switch (action.kind) {
				case "config":
					return await editConfig(thread);
				case "web":
					if (button === "left") await deps.openWeb?.();
					return;
				case "folder":
					// The rail takes the keyboard to show the folder, so the header lets go of it.
					if (button === "left" && deps.revealFolder?.(action.path)) return blur();
					return await folderMenu(thread, action.path);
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
		const drawn = layout(width);
		return reconcileSelection() ? layout(width) : drawn;
	};

	/**
	 * The selection follows its stop by key; a stop that left hands it to the one now in its place, and a header that
	 * stopped drawing gives the keyboard back to the composer. Returns true when the band moved and the frame must
	 * redraw with the new selection.
	 */
	const reconcileSelection = (): boolean => {
		if (!focused) return false;
		if (stops.length === 0) {
			focused = false;
			selectedKey = null;
			focusChangedAfterFrame();
			return false;
		}
		const at = stops.findIndex((stop) => stop.key === selectedKey);
		if (at >= 0) {
			selectedIndex = at;
			return false;
		}
		selectedIndex = Math.min(selectedIndex, stops.length - 1);
		selectedKey = stops[selectedIndex]?.key ?? null;
		focusChangedAfterFrame();
		return true;
	};

	const layout = (width: number): string[] => {
		stops = [];
		const current = deps.current();
		if (sessionKey(current) !== readFor) schedule();
		const thread = entry;
		if (!thread || width < 20) return [];
		const theme = pancodeTheme();
		const banded = (key: string, text: string): string =>
			focused && key === selectedKey ? railBand(text, visibleWidth(text)) : text;
		const { row } = thread;
		const policy = tierPolicy();
		const compact = !policy.evidence;
		const detailed = policy.provenance;
		const config = thread.thread.config;
		const effective = deps.settings();
		const configured = config !== undefined && Object.keys(config).length > 0;
		const extraRoutes = Object.keys(config?.routes ?? {}).filter((key) => key !== "main").length;
		const mainEntry = config?.routes?.main;
		const mainText = typeof mainEntry === "string" ? mainEntry : undefined;
		const mark = RAIL_MARKS[goalMark(row, deps.turnState())];
		const glyphWidth = visibleWidth(mark.glyph);
		const glyph = `${banded("state", theme.fg(mark.tone, mark.glyph))} `;

		const currentId = current?.id;
		const existingCurrent = currentId === undefined ? undefined : row.members.find((meta) => meta.id === currentId);
		const currentMember = current ? (existingCurrent ? { ...existingCurrent, ...current } : current) : undefined;
		const otherMembers = row.members
			.filter((meta) => meta.id !== currentId)
			.sort((a, b) => sessionActivityAt(b).localeCompare(sessionActivityAt(a)));
		const shownMembers = currentMember
			? [currentMember, ...otherMembers.slice(0, SESSION_CHIPS - 1)]
			: otherMembers.slice(0, SESSION_CHIPS);
		const folders = collectFolders(thread.thread.resources?.folders ?? [], row.folders, current?.cwd, folderKey);

		// W1 (< 44 cols): collapse to 1 row keeping compact `⚙` + folder + `+` + session tokens reachable via Ctrl+G e & mouse.
		if (width < THREAD_HEADER_W1_COLS) {
			return [
				renderCompactHeaderRow({
					width,
					title: row.title,
					glyph,
					glyphWidth,
					configured,
					hasOpenWeb: Boolean(deps.openWeb),
					primaryFolder: folders[0],
					primarySession: shownMembers[0],
					currentId,
					theme,
					banded,
					stops,
				}),
			];
		}

		const modelLabel = detailed
			? (mainText ?? effective?.model ?? "no model")
			: (modelWord(mainText) ?? modelWord(effective?.model) ?? "no model");
		const chipText = compact
			? `${GLYPH.threadConfig} ${modelLabel}`
			: [
					`${GLYPH.threadConfig} ${modelLabel}`,
					config?.autonomy ?? effective?.autonomy ?? "default",
					...(extraRoutes > 0 ? [`${extraRoutes} route${extraRoutes === 1 ? "" : "s"}`] : []),
				].join(` ${GLYPH.sep} `);
		const chip = banded("config", theme.fg(configured ? "accent" : "metadata", chipText));
		const chipWidth = visibleWidth(chipText);
		const webLabel = deps.openWeb ? (compact ? "web" : "Open on the web") : "";
		const right1Width = chipWidth + (webLabel ? 2 + webLabel.length : 0);
		const goalRoom = Math.max(1, width - glyphWidth - 1 - right1Width - 2);
		const goalText = truncateToWidth(theme.style("heading", row.title, { bold: true }), goalRoom, GLYPH.ellipsis);
		const goalWidth = visibleWidth(goalText);
		const left1 = `${glyph}${banded("goal", goalText)}`;
		const left1Width = visibleWidth(left1);
		const gap1 = Math.max(1, width - left1Width - right1Width);
		const chipStart = left1Width + gap1;
		stops.push({ key: "state", y: 0, start: 0, end: glyphWidth });
		stops.push({ key: "goal", y: 0, start: glyphWidth + 1, end: glyphWidth + 1 + goalWidth });
		const pushRow1 = (key: "config" | "web", start: number, span: number) => {
			if (start < width) stops.push({ key, y: 0, start, end: Math.min(width, start + span), action: { kind: key } });
		};
		pushRow1("config", chipStart, chipWidth);
		if (webLabel) pushRow1("web", chipStart + chipWidth + 2, webLabel.length);
		const webChip = webLabel ? `  ${banded("web", theme.fg("commandHint", webLabel))}` : "";
		const row1 = truncateToWidth(`${left1}${" ".repeat(gap1)}${chip}${webChip}`, width, GLYPH.ellipsis);

		const sessionSegments: Segment[] =
			shownMembers.length > 0 && !compact
				? [{ text: theme.fg("metadata", shownMembers.length === 1 ? "session " : "sessions ") }]
				: [];
		for (const [index, meta] of shownMembers.entries()) {
			const isLive = meta.id === currentId || live.has(meta.id);
			const idToken = detailed ? meta.id : short(meta.id);
			const word = compact ? `#${idToken}` : `#${idToken}${isLive ? " live" : ""}`;
			const key = `session:${meta.id}`;
			if (index > 0) sessionSegments.push({ text: theme.fg("separator", ` ${GLYPH.sep} `) });
			sessionSegments.push({
				text: banded(key, theme.fg(meta.id === currentId ? "selectedOption" : "metadata", word)),
				stop: { key, action: { kind: "session", sessionId: meta.id } },
			});
		}
		const runs = row.activeRuns + row.completedRuns;
		if (runs > 0 && !compact) {
			const sep = sessionSegments.length > 0 ? ` ${GLYPH.sep} ` : "";
			const runText =
				detailed && row.activeRuns > 0
					? `${row.activeRuns} active/${runs} run${runs === 1 ? "" : "s"}`
					: `${runs} run${runs === 1 ? "" : "s"}`;
			sessionSegments.push({ text: theme.fg("metadata", `${sep}${runText}`) });
		}
		const sessionsWidth = sessionSegments.reduce((sum, segment) => sum + visibleWidth(segment.text), 0);
		const folderRoom = Math.max(0, width - sessionsWidth - 2);
		const labelRooms = folderLabelRooms(folders, folderRoom, compact);
		const folderSegments: Segment[] = [];
		for (const [index, folder] of folders.entries()) {
			const rawLabel = compact ? shortFolderName(folder.path) : collapseHomePath(folder.path);
			const label = fitPathLabel(rawLabel, labelRooms[index] ?? 12);
			const key = `folder:${folder.key}`;
			const tone = folder.liveHere && (folders.length > 1 || !folder.home) ? "selectedOption" : "workspacePath";
			const tag = compact ? "" : folderTag(folder);
			folderSegments.push({
				text: banded(key, `${theme.fg(tone, `${GLYPH.threadFolder} ${label}`)}${tag ? theme.fg("annotation", tag) : ""}`),
				stop: { key, action: { kind: "folder", path: folder.path } },
			});
			folderSegments.push({ text: "  " });
		}
		if (folders.length === 0)
			folderSegments.push({ text: theme.fg("annotation", compact ? `${GLYPH.none}  ` : "no folder  ") });
		folderSegments.push({
			text: banded("attach", theme.fg("commandHint", compact ? COMPACT_ATTACH_LABEL : ATTACH_LABEL)),
			stop: { key: "attach", action: { kind: "attach" } },
		});
		const left2 = lay(folderSegments, folderRoom, 1, stops);
		const sessionStart = Math.max(left2.used + 1, width - sessionsWidth);
		const right2 = lay(sessionSegments, Math.max(0, width - sessionStart), 1, stops, sessionStart);
		const row2 = truncateToWidth(
			`${left2.line}${" ".repeat(Math.max(1, sessionStart - left2.used))}${right2.line}`,
			width,
			GLYPH.ellipsis,
		);
		return [row1, row2];
	};

	const handleMouse = (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
		if (event.type === "press") pressLanded = true;
		if (event.shift || event.ctrl || event.alt) return undefined;
		if (event.button !== "left" && event.button !== "right") return undefined;
		const hit = stops.find((stop) => stop.action && stop.y === event.y && event.x >= stop.start && event.x < stop.end);
		if (!hit?.action) return undefined;
		if (event.type !== "press") return { handled: true, render: false };
		if (!deps.canInteract()) return { handled: true, render: false };
		void run(hit.action, event.button);
		return { handled: true, render: true };
	};

	const blur = (): void => {
		if (!focused) return;
		focused = false;
		focusChanged();
	};

	const canFocus = (): boolean => !disposed && entry !== null && stops.length > 0;

	const handleFocusKey = (data: string): boolean => {
		if (!focused) return false;
		if (matchesKey(data, "escape")) {
			blur();
			return true;
		}
		if (matchesKey(data, "left") || matchesKey(data, "right")) {
			const at = stops.findIndex((stop) => stop.key === selectedKey);
			const next = Math.max(0, Math.min(stops.length - 1, (at < 0 ? 0 : at) + (matchesKey(data, "left") ? -1 : 1)));
			selectedIndex = next;
			selectedKey = stops[next]?.key ?? null;
			focusChanged();
			return true;
		}
		if (matchesKey(data, "enter")) {
			// The stop drawn on the band last frame, never a replacement that took its place since.
			const action = stops.find((stop) => stop.key === selectedKey)?.action;
			if (action && deps.canInteract()) void run(action, "left");
			return true;
		}
		return false;
	};

	const focusHint = (): RailFocusHint => ({
		owner: "Thread header",
		moves: `${GLYPH.left}${GLYPH.right}`,
		enter: enterWord(stops.find((stop) => stop.key === selectedKey)?.action, deps.current()?.id),
		escBack: false,
	});

	return {
		component: new MouseRegion({ render, invalidate: () => undefined }, handleMouse),
		title: () => entry?.row.title ?? null,
		isFocused: () => focused,
		canFocus,
		focus(): boolean {
			if (!canFocus()) return false;
			if (!focused) {
				focused = true;
				selectedIndex = 0;
				selectedKey = stops[0]?.key ?? null;
			}
			focusChanged();
			return true;
		},
		blur,
		handleFocusKey,
		focusHint,
		watchPress(): () => void {
			pressLanded = false;
			return () => {
				if (!pressLanded) blur();
			};
		},
		dispose(): void {
			disposed = true;
			focused = false;
			unsubscribe();
			if (pending !== undefined) clearImmediate(pending);
		},
	};
}
