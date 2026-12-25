// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * PanCode's top edge: one row that says where you are. The session's title stands left, the folder and its branch
 * right, each anchored to its own end so neither moves when the other changes. It holds nothing that changes while a
 * turn runs and nothing to click. On the regular screen, whose top belongs to the terminal's scrollback, the same row
 * heads the footer.
 *
 * What the thread holds beside its title (its folders, links, settings and other sessions) is behind one card,
 * `openCard`. The thread is read off the render path on bus events; a frame only lays it out.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandHome } from "../core/expand-home.js";
import { GLYPH } from "../core/glyphs.js";
import { type ThreadConfig, threadConfigIssue } from "../core/thread-config.js";
import type { SessionMeta } from "../domains/session/contract.js";
import { editMemberGoal, sessionActivityAt } from "../domains/session/index.js";
import type { ThreadEdit, ThreadLinks } from "../domains/session/thread-contract.js";
import { type Component, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { AUTONOMY_LEVELS } from "../lib/autonomy/autonomy.js";
import { sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { threadTabsAvailable } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { edgeRow } from "./footer/status-line.js";
import type { WorkspaceFacts } from "./footer/widgets.js";
import { askGoalLink, askOne, type GoalEntry, openElsewhereNotice, openGoalMemberTab } from "./goal-actions.js";
import { onRaisedTheme, pancodeTheme } from "./theme/index.js";
import { collapseHomePath, fitPathLabel, shortSessionId } from "./theme/labels.js";

/** Other sessions of the thread the card offers, newest first. */
const CARD_SESSIONS = 3;

interface ThreadHeaderDeps {
	/** The current thread with its live projection, or null before a session exists. May read the disk. */
	read(rescan: boolean): GoalEntry | null;
	current(): SessionMeta | null;
	/** The folder PanCode works in and its branch. */
	place(): WorkspaceFacts;
	/** The effective chat model and autonomy, thread layer included, and whether the user file accepted yolo. */
	settings(): { model: string | null; autonomy: string; yoloAccepted: boolean } | null;
	ask: AskUserHandler;
	/** Resume a member in this process; returns why it cannot, or null. */
	resume(sessionId: string): Promise<string | null>;
	/** Open the current session on the web; absent where this process cannot open a browser. */
	openWeb?: () => Promise<void> | void;
	notify(text: string): void;
	requestRender(): void;
	subscribe(listener: (rescan?: boolean) => void): () => void;
}

interface ThreadHeader {
	readonly component: Component;
	/** The current thread's title as last read, the terminal title PanTerm's thread tabs are found by. */
	title(): string | null;
	/** Read the thread again off the render path: its evidence changed without a bus event. */
	refresh(): void;
	/** The card with what this session is tied to; false while there is no thread or a card of it is already open. */
	openCard(): boolean;
	dispose(): void;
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

/** `folder · branch*`, the folder cut first. */
function placeLabel(place: WorkspaceFacts, folders: number, room: number): string {
	const branch = place.branch ?? (place.detachedAt === undefined ? "" : `detached at ${place.detachedAt}`);
	const tail = [folders > 1 ? `+${folders - 1}` : "", branch ? `${branch}${place.dirty === true ? "*" : ""}` : ""]
		.filter(Boolean)
		.join(` ${GLYPH.sep} `);
	const folder = collapseHomePath(place.cwd);
	const left = room - (tail ? visibleWidth(tail) + 3 : 0);
	if (left < 8) return truncateToWidth(tail || fitPathLabel(folder, room), room, GLYPH.ellipsis, false);
	return [fitPathLabel(folder, left), tail].filter(Boolean).join(` ${GLYPH.sep} `);
}

export function createThreadHeader(deps: ThreadHeaderDeps): ThreadHeader {
	let entry: GoalEntry | null = null;
	/** The session id and cwd the last read was for: a resume, switch or `/cwd` move may fire no bus event. */
	let readFor: string | null | undefined;
	let pending: NodeJS.Immediate | undefined;
	let pendingRescan = false;
	let busy = false;
	let disposed = false;

	const reload = (rescan: boolean): void => {
		if (disposed) return;
		try {
			readFor = sessionKey(deps.current());
			entry = deps.read(rescan);
		} catch {
			// An unreadable thread keeps the last header; the rail and /resume report the store's error.
		}
		deps.requestRender();
	};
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

	const ask = (header: string, question: string, options: string[], text = false) =>
		askOne(deps.ask, header, question, options, text);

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
			if (!tab?.ok) deps.notify(`Session ${shortSessionId(member.id)} is open in another terminal; switch to it there.`);
			return;
		}
		const elsewhere = openElsewhereNotice(member);
		if (elsewhere) return deps.notify(elsewhere);
		const blocked = await deps.resume(member.id);
		if (blocked) deps.notify(blocked);
	};

	const editLinks = async (thread: GoalEntry): Promise<void> => {
		const change = await askGoalLink(thread, deps.current()?.cwd ?? process.cwd(), deps.ask);
		// Another session may have edited this thread meanwhile, or replaced it here. Even a dismissed card reads
		// again: it asks anew about links whose last answer is old.
		reload(true);
		if (typeof change === "string") return deps.notify(change);
		if (!change) return;
		const now = entry?.thread;
		const [kind] = Object.keys(change) as [keyof ThreadLinks];
		if (now?.id !== thread.thread.id || !isDeepStrictEqual(now.links?.[kind], thread.thread.links?.[kind]))
			return deps.notify("Link not changed: the thread changed while the card was open.");
		return edit({ kind: "links", links: { ...now.links, ...change } as ThreadLinks });
	};

	/** Attach or detach one folder, or type a new one. The first folder is the thread's home and stays. */
	const editFolders = async (thread: GoalEntry): Promise<void> => {
		const attached = thread.thread.resources?.folders ?? [];
		const held = new Set(attached.map(realFolder));
		const choices = new Map<string, ThreadEdit>();
		for (const folder of attached.slice(1)) {
			choices.set(`Detach ${collapseHomePath(folder)}`, { kind: "detach", folder });
		}
		for (const folder of [deps.current()?.cwd, ...thread.row.folders]) {
			if (folder && !held.has(realFolder(folder)))
				choices.set(`Attach ${collapseHomePath(folder)}`, { kind: "attach", folder });
		}
		const answer = await ask(
			"Folders",
			"Attach or detach a folder, or type one (absolute or ~/path)",
			[...choices.keys()],
			true,
		);
		const change = answer?.option ? choices.get(answer.option) : undefined;
		if (change) edit(change);
		else if (answer?.text) edit({ kind: "attach", folder: expandFolder(answer.text, process.cwd()) });
	};

	const card = async (thread: GoalEntry): Promise<void> => {
		const currentId = deps.current()?.id;
		const others = thread.row.members
			.filter((meta) => meta.id !== currentId)
			.sort((a, b) => sessionActivityAt(b).localeCompare(sessionActivityAt(a)));
		const choices = new Map<string, () => unknown>([
			["Model and autonomy for this session", () => editConfig(thread)],
			["Folders", () => editFolders(thread)],
			["Linked plan, branch, pull request or issue", () => editLinks(thread)],
			...others
				.slice(0, CARD_SESSIONS)
				.map((meta): [string, () => unknown] => [
					`Switch to session #${shortSessionId(meta.id)}`,
					() => openSession(thread, meta.id),
				]),
			...(deps.openWeb ? [["Open in the browser", () => deps.openWeb?.()] as [string, () => unknown]] : []),
		]);
		const pick = await ask("Session", thread.row.title, [...choices.keys()]);
		await choices.get(pick?.option ?? "")?.();
	};

	let drawn: { key: string; rows: string[] } | null = null;
	return {
		component: {
			render(width) {
				if (sessionKey(deps.current()) !== readFor) schedule();
				const theme = onRaisedTheme(pancodeTheme());
				const inner = Math.max(1, width >= 4 ? width - 2 : width);
				const title = entry?.row.title ?? "";
				const folders = entry?.thread.resources?.folders?.length ?? 0;
				// The title is what tells sessions apart, so on a narrow screen the folder gives way first, then the branch.
				const spare = inner - (title ? visibleWidth(title) + 3 : 0);
				const place = placeLabel(deps.place(), folders, Math.max(Math.min(24, Math.floor(inner / 3)), spare));
				const room = inner - visibleWidth(place) - 3;
				const said = title
					? theme.style("title", truncateToWidth(title, Math.max(1, room), GLYPH.ellipsis, false), { bold: true })
					: "";
				const row = edgeRow(theme, said, theme.fg("annotation", place), width);
				if (drawn?.key !== row) drawn = { key: row, rows: [row] };
				return drawn.rows;
			},
			invalidate() {
				drawn = null;
			},
		},
		title: () => entry?.row.title ?? null,
		refresh: () => schedule(false),
		openCard() {
			if (disposed || busy || entry === null) return false;
			busy = true;
			void card(entry).finally(() => {
				busy = false;
			});
			return true;
		},
		dispose(): void {
			disposed = true;
			unsubscribe();
			if (pending !== undefined) clearImmediate(pending);
		},
	};
}
