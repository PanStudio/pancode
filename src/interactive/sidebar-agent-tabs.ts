// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the rail's agent tab verbs (`AgentTabs`) to L2's {@link TerminalHost}: focusing a live session's or worker's
 * PanTerm tab/pane, opening (resuming an ended child via `launchPancode`, focusing a live tab or opening an observer
 * / worker-view tab), and closing a PanTerm surface (confirming before closing a tab this session did not open).
 */
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolve } from "node:path";
import { realpathOrNull } from "../core/path-canonical.js";
import { attachSocketReady } from "../domains/attach/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { liveSessionView } from "../lib/heartbeat/heartbeat.js";
import { isPantermControlAvailable, listPantermWindow } from "../lib/panterm/control.js";
import type { PantermSurface } from "../lib/panterm/control-types.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import type { TerminalHost } from "../session-control/terminal-host.js";
import type { TerminalEntry, TerminalSnapshot } from "../tools/terminal-registry.js";
import { visibleSurface } from "../tools/window-map.js";
import type { DispatchBoardView } from "./dispatch-board.js";
import type { DispatchBoardRow } from "./dispatch-row-model.js";
import type { AgentTabs, AgentTabTarget } from "./sidebar-agents.js";
import { rowSurfaceState } from "./sidebar-nav-model.js";
import { clipPlain } from "./sidebar-popup.js";
import { createWindowMapView } from "./window-map-view.js";

const WORKER_PREFIX = "worker:";
const SESSION_PREFIX = "session:";
const CONFIRM_NAME_CELLS = 40;

interface AgentTabsDeps {
	defaultCwd(): string;
	sessionId(): string | null;
	/** The runs the Agents hub lists, for the state of a run a tab shows. */
	rows(): ReadonlyArray<DispatchBoardRow>;
	/** The window map changed; repaint the views that read it. */
	onMapChange(): void;
	/** The Agents hub, whose keys open, go to, hide, show and close the window's tabs (#63, #68). */
	board: Pick<DispatchBoardView, "setWindowTabs">;
	warn(text: string, key: string): void;
	/** Operator confirmation before closing a tab this session did not open (or holding foreign panes). */
	confirm?: (question: string, yes: string) => Promise<boolean>;
}

function canonicalDir(dir: string | undefined): string | null {
	if (!dir) return null;
	const real = realpathOrNull(dir) ?? resolve(dir);
	// Windows PanTerm reports an OSC 7 folder as `C:/Users/...`; Windows paths compare without case or slash style.
	if (process.platform === "win32") {
		return real
			.replaceAll("/", "\\")
			.replace(/(?<!^[A-Za-z]:)\\+$/u, "")
			.toLowerCase();
	}
	return real.length > 1 ? real.replace(/\/+$/u, "") : real;
}

/** `pid` and its ancestors on Linux (for matching a session started inside a tab's shell). */
function ancestorPids(pid: number): Set<number> {
	const seen = new Set<number>([pid]);
	if (process.platform !== "linux") return seen;
	let current = pid;
	for (let depth = 0; depth < 12; depth += 1) {
		let stat: string;
		try {
			stat = readFileSync(`/proc/${current}/stat`, "utf8");
		} catch {
			// Process exited or /proc is unavailable; keep the ancestors collected so far.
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

function safeNameBase(prefix: string, id: string): string {
	const cleaned = id.replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 24);
	return `${prefix}-${cleaned || "item"}`;
}

function freeName(snapshot: TerminalSnapshot, base: string): string {
	for (let index = 1; ; index += 1) {
		const candidate = index === 1 ? base : `${base}-${index}`;
		if (snapshot.find(candidate) === undefined) return candidate;
	}
}

type MatchResult = { readonly entry: TerminalEntry } | { readonly reason: string };

function uniqueMatch(matches: readonly TerminalEntry[], label: string): MatchResult | null {
	if (matches.length === 1 && matches[0] !== undefined) return { entry: matches[0] };
	if (matches.length > 1)
		return { reason: `More than one tab matches "${label}"; switch to it from the PanCode window.` };
	return null;
}

async function matchSessionEntry(
	snapshot: TerminalSnapshot,
	sessionId: string,
	agent: AgentTabTarget,
	rememberedId: string | undefined,
): Promise<MatchResult> {
	const candidates = snapshot.entries.filter((entry) => !entry.self);
	if (rememberedId !== undefined) {
		const remembered = candidates.find((entry) => entry.id === rememberedId);
		if (remembered !== undefined) return { entry: remembered };
	}

	const live = liveSessionView(sessionId);
	if (live !== null && !live.stale && live.record.host === hostname()) {
		const raw = await listPantermWindow();
		if (raw.ok) {
			const paneById = new Map<string, PantermSurface>();
			for (const surface of raw.surfaces) {
				if (surface.kind === "pane") paneById.set(surface.id, surface);
			}
			if ([...paneById.values()].some((pane) => pane.pid !== null)) {
				const withPane = candidates.filter((entry) => entry.paneId !== null);
				const direct = withPane.find((entry) => paneById.get(entry.paneId as string)?.pid === live.record.pid);
				if (direct !== undefined) return { entry: direct };
				const ancestors = ancestorPids(live.record.pid);
				const byAncestor = withPane.find((entry) => {
					const pid = paneById.get(entry.paneId as string)?.pid;
					return pid !== null && pid !== undefined && ancestors.has(pid);
				});
				if (byAncestor !== undefined) return { entry: byAncestor };
				return { reason: `No tab found for "${agent.name}".` };
			}
			// Windows PanTerm reports no pid. The session's own pane names its tab once that pane reports the session's
			// folder (OSC 7): an id alone may belong to another PanTerm, or to this one before it restarted.
			const pane = live.record.pantermPane;
			const folder = canonicalDir(live.record.cwd);
			const byPane =
				pane === undefined || folder === null
					? undefined
					: candidates.find(
							(entry) =>
								entry.exited === undefined && entry.paneId === pane && canonicalDir(paneById.get(pane)?.cwd) === folder,
						);
			if (byPane !== undefined) return { entry: byPane };
		}
	}

	// Fallback when no pid or pane names the tab: require a unique match so we never act on the wrong tab.
	const liveCandidates = candidates.filter((entry) => entry.exited === undefined);
	const wantedTitle = pantermTabTitle(agent.name);
	const wantedCwd = canonicalDir(agent.cwd ?? live?.record.cwd);
	const byTitle = liveCandidates.filter((entry) => pantermTabTitle(entry.title) === wantedTitle);
	const titlePick = uniqueMatch(byTitle, agent.name);
	if (titlePick !== null && "entry" in titlePick) return titlePick;
	if (byTitle.length > 1 && wantedCwd !== null) {
		const narrowed = uniqueMatch(
			byTitle.filter((entry) => canonicalDir(entry.cwd) === wantedCwd),
			agent.name,
		);
		if (narrowed !== null) return narrowed;
	}
	if (titlePick !== null) return titlePick;

	if (wantedCwd !== null) {
		const byCwd = uniqueMatch(
			liveCandidates.filter((entry) => canonicalDir(entry.cwd) === wantedCwd),
			agent.name,
		);
		if (byCwd !== null) return byCwd;
	}

	return { reason: `No tab found for "${agent.name}".` };
}

function matchWorkerEntry(
	snapshot: TerminalSnapshot,
	runId: string,
	agent: AgentTabTarget,
	rememberedId: string | undefined,
): MatchResult {
	const candidates = snapshot.entries.filter((entry) => !entry.self);
	if (rememberedId !== undefined) {
		const remembered = candidates.find((entry) => entry.id === rememberedId);
		if (remembered !== undefined) return { entry: remembered };
	}
	const base = safeNameBase("w", runId);
	const byName = uniqueMatch(
		candidates.filter(
			(entry) =>
				entry.launch === "worker-view" &&
				(entry.name === base || entry.name.startsWith(`${base}-`) || entry.title.includes(runId)),
		),
		agent.name,
	);
	if (byName !== null) return byName;

	const wantedTitle = pantermTabTitle(agent.name);
	const byTitle = uniqueMatch(
		candidates.filter((entry) => entry.exited === undefined && pantermTabTitle(entry.title) === wantedTitle),
		agent.name,
	);
	if (byTitle !== null) return byTitle;

	return { reason: `No tab is open for worker "${agent.name}"; choose Open tab.` };
}

/**
 * Build the {@link AgentTabs} seam over L2's {@link TerminalHost}, shared by the rail and the Agents hub so each finds
 * the tab the other opened; null outside a PanCode window with tab control.
 */
export function createAgentTabs(host: TerminalHost | undefined, deps: AgentTabsDeps): AgentTabs | null {
	if (host === undefined || host.surfaceUnavailable !== null || !isPantermControlAvailable()) return null;
	const openedByAddress = new Map<string, string>();
	const map = createWindowMapView(host, {
		sessionId: deps.sessionId,
		runState: (runId) => {
			const row = deps.rows().find((candidate) => candidate.runId === runId);
			return row === undefined ? null : rowSurfaceState(row);
		},
		onChange: deps.onMapChange,
	});

	const find = async (agent: AgentTabTarget): Promise<MatchResult> => {
		const listed = await host.snapshot();
		if (!listed.ok) return { reason: listed.error };
		const rememberedId = openedByAddress.get(agent.address);
		if (agent.address.startsWith(WORKER_PREFIX)) {
			return matchWorkerEntry(listed.snapshot, agent.address.slice(WORKER_PREFIX.length), agent, rememberedId);
		}
		if (agent.address.startsWith(SESSION_PREFIX)) {
			return matchSessionEntry(listed.snapshot, agent.address.slice(SESSION_PREFIX.length), agent, rememberedId);
		}
		return { reason: `Unsupported agent address: ${agent.address}` };
	};

	/** Go to a surface, putting its tab back in the strip first when it is hidden: the window selects no hidden tab. */
	const focusEntry = async (entry: TerminalEntry): Promise<string | null> => {
		const tab =
			entry.hidden !== true || entry.kind === "tab"
				? entry
				: host.current()?.entries.find((candidate) => candidate.kind === "tab" && candidate.id === entry.tabId);
		if (tab?.hidden === true) {
			const shown = await host.show(tab);
			if (!shown.ok) return shown.error;
		}
		const focused = await host.focus(entry);
		return focused.ok ? null : focused.error;
	};

	const tabs: AgentTabs = {
		hasSurface: map.hasSurface,
		async focus(agent) {
			const matched = await find(agent);
			if ("reason" in matched) return matched.reason;
			return await focusEntry(matched.entry);
		},

		async open(agent) {
			if (agent.address.startsWith(WORKER_PREFIX)) {
				const existing = await find(agent);
				if ("entry" in existing) return await focusEntry(existing.entry);
				const listed = await host.snapshot();
				if (!listed.ok) return listed.error;
				const runId = agent.address.slice(WORKER_PREFIX.length);
				const opened = await host.open({
					name: freeName(listed.snapshot, safeNameBase("w", runId)),
					kind: "worker-view",
					where: "tab",
					cwd: agent.cwd ?? deps.defaultCwd(),
					run: runId,
					title: pantermTabTitle(agent.name),
				});
				if (!opened.ok) return opened.error;
				openedByAddress.set(agent.address, opened.entry.id);
				return await focusEntry(opened.entry);
			}

			if (!agent.address.startsWith(SESSION_PREFIX)) return `Unsupported agent address: ${agent.address}`;
			const sessionId = agent.address.slice(SESSION_PREFIX.length);

			if (agent.ended) {
				if (!agent.cwd) return `Cannot open "${agent.name}": its folder is unknown.`;
				const opened = await host.launchPancode({
					cwd: agent.cwd,
					title: pantermTabTitle(agent.name),
					args: ["--resume", sessionId],
				});
				if (!opened.ok) return opened.error;
				openedByAddress.set(agent.address, opened.entry.id);
				return await focusEntry(opened.entry);
			}

			const existing = await find(agent);
			if ("entry" in existing) return await focusEntry(existing.entry);

			if (!attachSocketReady(sessionId)) {
				return `"${agent.name}" is open in another terminal (and /attach is off); switch to its window.`;
			}
			const listed = await host.snapshot();
			if (!listed.ok) return listed.error;
			const opened = await host.open({
				name: freeName(listed.snapshot, safeNameBase("v", sessionId)),
				kind: "pancode-view",
				where: "tab",
				cwd: agent.cwd ?? deps.defaultCwd(),
				session: sessionId,
				title: pantermTabTitle(agent.name),
			});
			if (!opened.ok) return opened.error;
			openedByAddress.set(agent.address, opened.entry.id);
			return await focusEntry(opened.entry);
		},

		async close(agent) {
			const matched = await find(agent);
			if ("reason" in matched) return matched.reason;
			const { entry } = matched;
			if (entry.self) return "This PanCode's own tab does not close from here.";
			const foreignTab = !entry.owned;
			const mixedTab = entry.kind === "tab" && entry.hasForeignPanes && (!foreignTab || entry.paneId === null);
			if (foreignTab || mixedTab) {
				if (deps.confirm === undefined) {
					return foreignTab
						? "Only a tab opened by this session closes from here."
						: "That tab holds another pane this session did not open; close it from the PanCode window.";
				}
				const label = clipPlain(sanitizeCallTargetText(agent.name), CONFIRM_NAME_CELLS);
				const question = mixedTab
					? `Close "${label}"? That tab also holds another pane this session did not open.`
					: `Close "${label}"? This session did not open its tab.`;
				if (!(await deps.confirm(question, "Close tab"))) return null;
			}
			const closed = await host.close(entry);
			if (!closed.ok) return closed.error;
			openedByAddress.delete(agent.address);
			return null;
		},
	};
	const runTab = (row: DispatchBoardRow): AgentTabTarget => ({
		address: `${WORKER_PREFIX}${row.runId}`,
		name: row.taskSummary ? `${row.agentId}: ${row.taskSummary}` : row.agentId,
		ended: false,
	});
	/** Run one of the hub's tab keys and say what went wrong, if anything did. */
	const report = (key: string, work: Promise<string | null>): void => {
		void work.then((problem) => {
			if (problem !== null) deps.warn(problem, `dispatch-board:tab:${key}`);
		});
	};
	const onHiddenTab = async (
		tabId: string,
		act: (entry: TerminalEntry) => Promise<string | null>,
	): Promise<string | null> => {
		const entry = host.current()?.entries.find((candidate) => candidate.kind === "tab" && candidate.id === tabId);
		return entry === undefined ? "That tab is no longer open." : await act(entry);
	};
	const answer = (result: { ok: true } | { ok: false; error: string }): string | null =>
		result.ok ? null : result.error;
	// The person asks, so no surface reads as opened by "you" or as sharing the asker's tab.
	const asking = { sessionId: null, tabId: null };
	deps.board.setWindowTabs({
		open: (row) => report(row.runId, tabs.open(runTab(row))),
		hasTab: (row) => map.hasSurface(`${WORKER_PREFIX}${row.runId}`) === true,
		hide: (row) =>
			report(
				row.runId,
				find(runTab(row)).then(async (matched) =>
					"reason" in matched ? matched.reason : answer(await host.hide(matched.entry)),
				),
			),
		hidden: () =>
			map.hiddenTabs().map((surface) => {
				const seen = visibleSurface(surface, asking);
				return {
					id: surface.entry.id,
					name: seen.name,
					runs: seen.runs ?? seen.title,
					state: seen.state,
					folder: seen.folder,
				};
			}),
		show: (tabId, goTo) =>
			report(
				tabId,
				onHiddenTab(tabId, async (entry) => (goTo ? await focusEntry(entry) : answer(await host.show(entry)))),
			),
		close: (tabId) =>
			report(
				tabId,
				onHiddenTab(tabId, async (entry) => answer(await host.close(entry))),
			),
	});
	return tabs;
}
