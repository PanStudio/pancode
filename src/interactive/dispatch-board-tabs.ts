// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The window's tabs as the Agents hub reaches them: `o` on a run opens or goes to its tab (#68), `h` hides it, and the
 * hidden tabs (#63) are one list under the runs whose rows take the hub's own keys. Only a PanCode window with tab
 * control wires the port; without it the hub lists runs as it always did.
 */
import type { RunLifecycleView } from "../core/views/run-lifecycle.js";
import { runSurfaceState, type SurfaceState, surfaceStateWords } from "../core/views/surface-state.js";
import { matchesKey, truncateToWidth } from "../engine/tui.js";
import { isPantermControlAvailable } from "../lib/panterm/control.js";
import { pantermTabTitle } from "../lib/panterm/thread-tabs.js";
import type { TerminalHost } from "../session-control/terminal-host.js";
import { freeTerminalName, type TerminalEntry, type TerminalSnapshot } from "../tools/terminal-registry.js";
import { visibleSurface } from "../tools/window-map.js";
import { rowNeedsInput } from "./activity-marks.js";
import { boardRule } from "./dispatch-board-items.js";
import { completedRunFailure, type DispatchBoardRow, SEP } from "./dispatch-row-model.js";
import { type HintEntry, windowRows } from "./overlay-frame.js";
import { confirmOnceRail } from "./overlays/confirm-once.js";
import { GLYPH, type PancodeTheme, RAIL_MARKS } from "./theme/index.js";
import { createWindowMapView } from "./window-map-view.js";

/** A hidden tab as the hub lists it: what runs in it, how it stands and where, never its screen. */
export interface HiddenTabRow {
	readonly id: string;
	readonly name: string;
	/** `session <id>`, `run <id>`, `command`, `view`, or the tab's title when nothing says what runs. */
	readonly runs: string;
	readonly state: SurfaceState | null;
	readonly cost?: string;
	readonly folder: string;
}

export interface BoardWindowTabs {
	/** `o` on a run: open its tab, or go to the one it has, shown first when it is hidden. */
	open(row: DispatchBoardRow): void;
	hasTab(row: DispatchBoardRow): boolean;
	/** `h` on a run: take its tab out of the strip. What runs in it keeps running. */
	hide(row: DispatchBoardRow): void;
	/** The hidden tabs, in the window's order. */
	hidden(): ReadonlyArray<HiddenTabRow>;
	/** `h` on a hidden tab puts it back in the strip; `o` also goes to it. */
	show(tabId: string, goTo: boolean): void;
	/** `x` twice on a hidden tab. */
	close(tabId: string): void;
}

/** The list never takes more rows than this, rule included, so the runs keep the board. */
const HIDDEN_TAB_ROWS_MAX = 6;

/** The hidden tabs under the runs: a counted rule, then the rows around the cursor. Empty when no tab is hidden. */
function hiddenTabRendered(
	theme: PancodeTheme,
	tabs: ReadonlyArray<HiddenTabRow>,
	selectedId: string | null,
	width: number,
	budget: number,
): { lines: string[]; tabIds: ReadonlyArray<string | null> } {
	const room = Math.min(HIDDEN_TAB_ROWS_MAX, Math.floor(budget / 3)) - 1;
	if (tabs.length === 0 || room < 1) return { lines: [], tabIds: [] };
	const at = tabs.findIndex((tab) => tab.id === selectedId);
	const { window } = windowRows(tabs, at - Math.floor(room / 2), room);
	return {
		lines: [
			boardRule(theme, "annotation", `Hidden tabs${SEP}${tabs.length}`, width),
			...window.map((tab) => {
				const selected = tab.id === selectedId;
				const mark = RAIL_MARKS[tab.state ?? "idle"];
				const facts = [tab.runs, tab.state === null ? null : surfaceStateWords(tab.state), tab.cost, tab.folder];
				const lead = `${selected ? theme.fg("selectedOption", GLYPH.cursor) : " "} ${theme.fg(mark.tone, mark.glyph)} `;
				const name = selected ? theme.style("selectedOption", tab.name, { bold: true }) : theme.fg("menuOption", tab.name);
				const rest = theme.fg("annotation", `${SEP}${facts.filter((fact) => fact).join(SEP)}`);
				return truncateToWidth(`${lead}${name}${rest}`, width, GLYPH.ellipsis, false);
			}),
		],
		tabIds: [null, ...window.map((tab) => tab.id)],
	};
}

/** The hidden tab under the hub's cursor, and whether its first `x` asked to close it. */
export interface HiddenTabSelection {
	readonly tab: HiddenTabRow;
	readonly armed: boolean;
}

/** The keys a hidden tab's row takes, or the confirmation its first `x` asked for. */
export function hiddenTabHints({ tab, armed }: HiddenTabSelection): HintEntry[] {
	if (armed) return confirmOnceRail("x", "close", tab.name);
	return [
		{ key: GLYPH.upDown, verb: "select" },
		{ key: "o", verb: "go to tab", short: "tab", critical: true },
		{ key: "h", verb: "show in strip", short: "show", critical: true },
		{ key: "x", verb: "close", critical: true },
	];
}

/**
 * The hub's cursor over the hidden tabs and the keys the window's tabs take. The hidden tabs follow the runs in one
 * walk: the cursor enters the list past either end of the runs and leaves it the same way. `changed` runs whenever
 * what the hub draws for the tabs may differ.
 */
export function hiddenTabCursor(changed: () => void) {
	let port: BoardWindowTabs | null = null;
	let selectedId: string | null = null;
	let armedId: string | null = null;
	const list = (): ReadonlyArray<HiddenTabRow> => port?.hidden() ?? [];
	const selected = (): HiddenTabSelection | null => {
		const tab = selectedId === null ? undefined : list().find((candidate) => candidate.id === selectedId);
		if (tab === undefined) selectedId = armedId = null;
		return tab === undefined ? null : { tab, armed: armedId === tab.id };
	};
	const leave = (): void => {
		if (selectedId !== null) changed();
		selectedId = armedId = null;
	};
	return {
		wire(tabs: BoardWindowTabs): void {
			port = tabs;
			changed();
		},
		wired: (): boolean => port !== null,
		hasTab: (run: DispatchBoardRow | null): boolean => run !== null && port?.hasTab(run) === true,
		open(run: DispatchBoardRow | null): void {
			if (run !== null) port?.open(run);
		},
		selected,
		select(tabId: string): boolean {
			const match = list().find((tab) => tab.id === tabId);
			if (match === undefined) return false;
			selectedId = match.id;
			armedId = null;
			changed();
			return true;
		},
		leave,
		/** Any key but `x` keeps a tab whose close was asked for. */
		disarm(): void {
			if (armedId !== null) changed();
			armedId = null;
		},
		/**
		 * One step of the walk. Answers the run the cursor lands on, `"tab"` when it lands on a hidden tab, or null for a
		 * move between two runs, which stays the hub's own. An open run detail keeps the cursor among the runs.
		 */
		move(
			delta: -1 | 1 | "first" | "last",
			runs: ReadonlyArray<DispatchBoardRow>,
			selectedRun: () => DispatchBoardRow | null,
			detailOpen: boolean,
		): DispatchBoardRow | "tab" | null {
			const tabs = list();
			const at = tabs.findIndex((tab) => tab.id === selectedId);
			if (typeof delta !== "number" || tabs.length === 0 || (at < 0 && detailOpen)) {
				leave();
				return null;
			}
			const from = at >= 0 ? runs.length + at : runs.findIndex((run) => run.runId === selectedRun()?.runId);
			const count = runs.length + tabs.length;
			const to = from < 0 ? (delta > 0 ? runs.length : count - 1) : (from + delta + count) % count;
			if (at < 0 && to < runs.length) return null;
			selectedId = tabs[to - runs.length]?.id ?? null;
			armedId = null;
			changed();
			return runs[to] ?? "tab";
		},
		/**
		 * `h`, and on a hidden tab's row `o` and `x`: hide, show or close the tab under the cursor. On a run's row `o` and
		 * `x` stay the run's keys, and `h` hides the tab it has. False for a key that is not the tabs'.
		 */
		key(data: string, selectedRun: () => DispatchBoardRow | null): boolean {
			const key = (["h", "o", "x"] as const).find((candidate) => matchesKey(data, candidate));
			if (key === undefined || port === null) return false;
			const at = selected();
			if (at === null) {
				const run = key === "h" ? selectedRun() : null;
				if (run === null || !port.hasTab(run)) return false;
				port.hide(run);
				return true;
			}
			armedId = key === "x" && !at.armed ? at.tab.id : null;
			changed();
			if (key !== "x") port.show(at.tab.id, key === "o");
			else if (at.armed) port.close(at.tab.id);
			return true;
		},
		rendered: (
			theme: PancodeTheme,
			width: number,
			budget: number,
		): { lines: string[]; tabIds: ReadonlyArray<string | null> } =>
			hiddenTabRendered(theme, list(), selectedId, width, budget),
		lines: (theme: PancodeTheme, width: number, budget: number): string[] =>
			hiddenTabRendered(theme, list(), selectedId, width, budget).lines,
		/** What the rows above show, for the hub's layout memo. */
		signature: (): string =>
			`${selectedId}|${armedId}|${list()
				.map((tab) => `${tab.id}:${tab.name}:${tab.runs}:${tab.state}:${tab.cost ?? ""}:${tab.folder}`)
				.join(",")}`,
	};
}

const WORKER_PREFIX = "worker:";

interface DispatchBoardWindowTabsDeps {
	defaultCwd(): string;
	sessionId(): string | null;
	/** The runs the Agents hub lists, for the state of a run a tab shows. */
	rows(): ReadonlyArray<DispatchBoardRow>;
	/** The window map changed; repaint the views that read it. */
	onMapChange(): void;
	/** The Agents hub, whose keys open, go to, hide, show and close the window's tabs (#63, #68). */
	board: { setWindowTabs(tabs: BoardWindowTabs): void };
	warn(text: string, key: string): void;
}

function safeNameBase(prefix: string, id: string): string {
	const cleaned = id.replace(/[^A-Za-z0-9._-]/gu, "").slice(0, 24);
	return `${prefix}-${cleaned || "item"}`;
}

function matchWorkerEntry(snapshot: TerminalSnapshot, runId: string): TerminalEntry | undefined {
	// Titles and truncated names can be identical for different runs.
	return snapshot.entries.find((entry) => !entry.self && !entry.exited && entry.paneId !== null && entry.run === runId);
}

const ENDED_VIEW: Partial<Record<DispatchBoardRow["status"], RunLifecycleView>> = {
	completed: "done",
	canceled: "stopped",
	failed: "failed",
	stalled: "failed",
};

function rowSurfaceState(row: DispatchBoardRow): SurfaceState {
	return runSurfaceState(ENDED_VIEW[row.status] ?? "running", rowNeedsInput(row), completedRunFailure(row) === null);
}

/**
 * Bind the Agents hub's window-tab keys (`o`, `h`, hidden tabs list, `x`) to L2's {@link TerminalHost};
 * null outside a PanCode window with tab control.
 */
export function wireDispatchBoardWindowTabs(
	host: TerminalHost | undefined,
	deps: DispatchBoardWindowTabsDeps,
): { dispose(): void } | null {
	if (host === undefined || host.surfaceUnavailable !== null || !isPantermControlAvailable()) return null;
	const opening = new Map<string, Promise<string | null>>();
	const map = createWindowMapView(host, {
		sessionId: deps.sessionId,
		runState: (runId) => {
			const row = deps.rows().find((candidate) => candidate.runId === runId);
			return row === undefined ? null : rowSurfaceState(row);
		},
		onChange: deps.onMapChange,
	});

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

	const openWorker = async (runId: string, name: string): Promise<string | null> => {
		const listed = await host.snapshot();
		if (!listed.ok) return listed.error;
		const existing = matchWorkerEntry(listed.snapshot, runId);
		if (existing) return focusEntry(existing);
		const opened = await host.open({
			name: freeTerminalName(listed.snapshot, safeNameBase("w", runId)),
			kind: "worker-view",
			where: "tab",
			cwd: deps.defaultCwd(),
			run: runId,
			title: pantermTabTitle(name),
		});
		return opened.ok ? focusEntry(opened.entry) : opened.error;
	};

	const openRun = (row: DispatchBoardRow): Promise<string | null> => {
		const address = `${WORKER_PREFIX}${row.runId}`;
		const pending = opening.get(address);
		if (pending) return pending;
		const result = openWorker(row.runId, row.taskSummary || row.agentId).finally(() => opening.delete(address));
		opening.set(address, result);
		return result;
	};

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
		open: (row) => report(row.runId, openRun(row)),
		hasTab: (row) => !!map.surface(`${WORKER_PREFIX}${row.runId}`),
		hide: (row) =>
			report(
				row.runId,
				host.snapshot().then(async (listed) => {
					if (!listed.ok) return listed.error;
					const entry = matchWorkerEntry(listed.snapshot, row.runId);
					if (!entry) return `No tab is open for worker "${row.taskSummary || row.agentId}"; choose Open tab.`;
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
	return { dispose: () => map.dispose() };
}
