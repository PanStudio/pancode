// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Binds the rail's agent tab verbs (`AgentTabs`) to L2's {@link TerminalHost}: focusing a live session's or worker's
 * PanTerm tab/pane, opening (resuming an ended child via `launchPancode`, focusing a live tab or opening an observer
 * / worker-view tab), and closing a PanTerm surface (confirming before closing a tab this session did not open).
 */
import { attachSocketReady } from "../domains/attach/index.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { isPantermControlAvailable } from "../lib/panterm/control.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import type { TerminalHost } from "../session-control/terminal-host.js";
import { freeTerminalName, type TerminalEntry, type TerminalSnapshot } from "../tools/terminal-registry.js";
import { liveWindowFacts, visibleSurface, windowMap } from "../tools/window-map.js";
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

function safeNameBase(prefix: string, id: string): string {
	const cleaned = id.replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 24);
	return `${prefix}-${cleaned || "item"}`;
}

type MatchResult = { readonly entry: TerminalEntry } | { readonly reason: string };

function matchWorkerEntry(snapshot: TerminalSnapshot, runId: string): TerminalEntry | undefined {
	// Titles and truncated names can be identical for different runs.
	return snapshot.entries.find((entry) => !entry.self && !entry.exited && entry.paneId !== null && entry.run === runId);
}

/**
 * Build the {@link AgentTabs} seam over L2's {@link TerminalHost}, shared by the rail and the Agents hub so each finds
 * the tab the other opened; null outside a PanCode window with tab control.
 */
export function createAgentTabs(host: TerminalHost | undefined, deps: AgentTabsDeps): AgentTabs | null {
	if (host === undefined || host.surfaceUnavailable !== null || !isPantermControlAvailable()) return null;
	const openedByAddress = new Map<string, string>();
	const opening = new Map<string, Promise<string | null>>();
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
		if (agent.address.startsWith(WORKER_PREFIX)) {
			const entry = matchWorkerEntry(listed.snapshot, agent.address.slice(WORKER_PREFIX.length));
			return entry ? { entry } : { reason: `No tab is open for worker "${agent.name}"; choose Open tab.` };
		}
		if (agent.address.startsWith(SESSION_PREFIX)) {
			const id = agent.address.slice(SESSION_PREFIX.length);
			const surfaces = windowMap(
				listed.snapshot,
				deps.sessionId(),
				liveWindowFacts(() => null),
			);
			const remembered = openedByAddress.get(agent.address);
			const entry =
				surfaces.find(({ content, entry }) => !entry.self && content.kind === "session" && content.sessionId === id)
					?.entry ??
				listed.snapshot.entries.find(
					(item) => !item.self && !item.exited && (item.viewSession === id || item.paneId === remembered),
				);
			return entry ? { entry } : { reason: `No tab found for "${agent.name}".` };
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

	const openWorker = async (agent: AgentTabTarget): Promise<string | null> => {
		const listed = await host.snapshot();
		if (!listed.ok) return listed.error;
		const runId = agent.address.slice(WORKER_PREFIX.length);
		const existing = matchWorkerEntry(listed.snapshot, runId);
		if (existing) return focusEntry(existing);
		const opened = await host.open({
			name: freeTerminalName(listed.snapshot, safeNameBase("w", runId)),
			kind: "worker-view",
			where: "tab",
			cwd: agent.cwd ?? deps.defaultCwd(),
			run: runId,
			title: pantermTabTitle(agent.name),
		});
		return opened.ok ? focusEntry(opened.entry) : opened.error;
	};

	const tabs: AgentTabs = {
		surface: map.surface,
		async focus(agent) {
			const matched = await find(agent);
			if ("reason" in matched) return matched.reason;
			return await focusEntry(matched.entry);
		},

		async open(agent) {
			if (agent.address.startsWith(WORKER_PREFIX)) {
				const pending = opening.get(agent.address);
				if (pending) return pending;
				const result = openWorker(agent).finally(() => opening.delete(agent.address));
				opening.set(agent.address, result);
				return result;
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
				if (opened.entry.paneId) openedByAddress.set(agent.address, opened.entry.paneId);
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
				name: freeTerminalName(listed.snapshot, safeNameBase("v", sessionId)),
				kind: "pancode-view",
				where: "tab",
				cwd: agent.cwd ?? deps.defaultCwd(),
				session: sessionId,
				title: pantermTabTitle(agent.name),
			});
			if (!opened.ok) return opened.error;
			if (opened.entry.paneId) openedByAddress.set(agent.address, opened.entry.paneId);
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
		name: row.taskSummary || row.agentId,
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
		hasTab: (row) => !!map.surface(`${WORKER_PREFIX}${row.runId}`),
		hide: (row) =>
			report(
				row.runId,
				find(runTab(row)).then(async (matched) => {
					if ("reason" in matched) return matched.reason;
					const { entry } = matched;
					// Hiding a worker view must not hide a Panos or another pane beside it.
					const shared =
						entry.kind === "pane" || host.current()?.entries.some((e) => e.tabId === entry.tabId && e.id !== entry.id);
					return answer(shared ? await host.move(entry, { where: "parked" }) : await host.hide(entry));
				}),
			),
		hidden: () =>
			map.hiddenTabs().map((surface) => {
				const seen = visibleSurface(surface, asking);
				return {
					id: surface.entry.id,
					name: seen.name,
					runs: seen.runs ?? seen.title,
					state: seen.state,
					...(surface.cost ? { cost: surface.cost } : {}),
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
