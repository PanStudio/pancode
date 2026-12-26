// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What the current thread holds: its title, which the header shows, and its folders, links, settings and other sessions
 * behind one card, `openCard`. The thread is read off the render path on bus events.
 */

import { realpathSync } from "node:fs";
import { isAbsolute, normalize, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expandHome } from "../core/expand-home.js";
import { type ThreadConfig, threadConfigIssue } from "../core/thread-config.js";
import type { SessionMeta } from "../domains/session/contract.js";
import { editMemberGoal, sessionActivityAt } from "../domains/session/index.js";
import type { ThreadEdit, ThreadLinks } from "../domains/session/thread-contract.js";
import { AUTONOMY_LEVELS } from "../lib/autonomy/autonomy.js";
import { sessionLiveOwner } from "../lib/heartbeat/live-owner.js";
import { threadTabsAvailable } from "../lib/panterm/thread-tabs.js";
import type { AskUserHandler } from "../tools/ask-user.js";
import { askGoalLink, askOne, type GoalEntry, openElsewhereNotice, openGoalMemberTab } from "./goal-actions.js";
import { collapseHomePath, shortSessionId } from "./theme/labels.js";

/** Other sessions of the thread the card offers, newest first. */
const CARD_SESSIONS = 3;

interface ThreadHeaderDeps {
	/** The current thread with its live projection, or null before a session exists. May read the disk. */
	read(rescan: boolean): GoalEntry | null;
	current(): SessionMeta | null;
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
	/** The current thread's title as last read, also the terminal title PanTerm's thread tabs are found by. */
	title(): string | null;
	/** The issue or pull request the thread is linked to, as last read. */
	link(): ThreadLinks["forge"] | null;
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

	const current = (): GoalEntry | null => {
		const key = sessionKey(deps.current());
		if (key !== readFor) schedule();
		return key === readFor ? entry : null;
	};
	return {
		title: () => current()?.row.title ?? null,
		link: () => current()?.thread.links?.forge ?? null,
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
