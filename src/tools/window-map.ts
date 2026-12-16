// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The window map (#65): every tab and pane of the PanCode window with what runs in it, who opened it and its state.
 *
 * The surfaces come from the terminal host's registry, which the window's `list` fills and its event stream keeps
 * current. This module joins them to what the sessions' heartbeats and the run ledger say, in one place, so no reader
 * matches tabs to sessions or runs on its own.
 *
 * Who sees what (maintainer, 2026-12-14). Every agent sees the whole window: each tab and pane with its title, its
 * folder, who opened it and its state. No agent sees a surface's screen contents through the map. Seeing is not
 * managing: the map gives no agent control over a surface it did not open, and the terminal host's ownership rules
 * decide that separately. {@link visibleSurface} is the one place that applies the rule: every answer an agent gets
 * about the window is built from it, and it hands titles and folders on as the untrusted text they are, sanitized.
 */
import { readdirSync, readFileSync } from "node:fs";
import { type SurfaceState, sessionSurfaceState } from "../core/views/surface-state.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { type LiveSessionRecord, listLiveSessions, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import {
	isPantermControlAvailable,
	layoutPantermPanes,
	listPantermWindow,
	unknownPantermRequest,
	watchPantermWindow,
} from "../lib/panterm/control.js";
import type { PantermPaneRect } from "../lib/panterm/control-types.js";
import { matchLivePane } from "../lib/panterm/thread-tabs.js";
import { type TerminalEntry, TerminalRegistry, type TerminalSnapshot } from "./terminal-registry.js";

/** What runs in a surface, as far as the window's tags, the heartbeats and this process's own opens can tell. */
export type SurfaceContent =
	| { readonly kind: "session"; readonly sessionId: string }
	| { readonly kind: "run"; readonly runId: string }
	| { readonly kind: "command" }
	| { readonly kind: "view" }
	| { readonly kind: "unknown" };

export interface WindowSurface {
	/** The surface as the registry lists it: its ids, tab, title, folder, focus and exit. Entries keep view order. */
	readonly entry: TerminalEntry;
	/** The session whose tag the surface carries, which is the session that opened it; null when the person did. */
	readonly openedBy: string | null;
	readonly content: SurfaceContent;
	/** Null when nothing reports a state for what runs here. */
	readonly state: SurfaceState | null;
	/** Live process-tree memory for a hidden tab (`<n.n> MB proc`), when readable on this OS. */
	readonly cost?: string;
}

const LINUX_PAGE_KB = 4;

/** Recursively collect `rootPid` and every live descendant PID on Linux via `/proc/<pid>/task/<tid>/children`. */
function collectProcessTree(rootPid: number, visited: Set<number>): void {
	if (process.platform !== "linux" || !Number.isInteger(rootPid) || rootPid <= 0 || visited.has(rootPid)) return;
	visited.add(rootPid);
	let tids: string[];
	try {
		tids = readdirSync(`/proc/${rootPid}/task`);
	} catch {
		// Process may have exited or deny /proc/<pid>/task.
		return;
	}
	for (const tid of tids) {
		let children: string;
		try {
			children = readFileSync(`/proc/${rootPid}/task/${tid}/children`, "utf8").trim();
		} catch {
			// Thread may have exited or /proc/<pid>/task/<tid>/children may be unavailable.
			continue;
		}
		if (children.length === 0) continue;
		for (const token of children.split(/\s+/u)) {
			const childPid = Number(token);
			if (Number.isInteger(childPid) && childPid > 0) collectProcessTree(childPid, visited);
		}
	}
}

/** Live PSS (or RSS fallback) in MiB for one Linux process, or null when unavailable. */
function processMemoryMb(pid: number | null): number | null {
	if (process.platform !== "linux" || pid === null || !Number.isInteger(pid) || pid <= 0) return null;
	try {
		const rollup = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
		const match = /^Pss:\s+(\d+)\s+kB/mu.exec(rollup);
		if (match !== null) return Number(match[1]) / 1024;
	} catch {
		// Process may have exited or deny smaps_rollup; fall back to statm RSS.
	}
	try {
		const statm = readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/u);
		const rssPages = Number(statm[1]);
		if (Number.isFinite(rssPages) && rssPages >= 0) return (rssPages * LINUX_PAGE_KB) / 1024;
	} catch {
		// Process exited or /proc is unavailable; leave cost unset.
	}
	return null;
}

/** Sum live process-tree memory across every pane pid in a hidden tab (excluding the window's scrollback buffer). */
function hiddenTabMemoryCostMb(pids: ReadonlySet<number> | undefined): string | undefined {
	if (process.platform !== "linux" || pids === undefined || pids.size === 0) return undefined;
	const tree = new Set<number>();
	for (const pid of pids) collectProcessTree(pid, tree);
	let totalMb = 0;
	let measured = false;
	for (const pid of tree) {
		const mb = processMemoryMb(pid);
		if (mb === null) continue;
		totalMb += mb;
		measured = true;
	}
	return measured ? `${totalMb.toFixed(1)} MB proc` : undefined;
}

/** What the map joins the surfaces to. Each answers null for something it does not know. */
export interface WindowMapFacts {
	/** The live session drawing into a pane, by the pane its heartbeat names. */
	sessionInPane(paneId: string, entry: TerminalEntry): { readonly id: string; readonly state: SurfaceState } | null;
	runState(runId: string): SurfaceState | null;
}

function surfaceOf(entry: TerminalEntry, selfSessionId: string | null, facts: WindowMapFacts): WindowSurface {
	const openedBy = entry.owned ? selfSessionId : entry.ownerSession;
	const session = entry.paneId === null || entry.exited ? null : facts.sessionInPane(entry.paneId, entry);
	const reported = entry.status;
	if (session !== null)
		return {
			entry,
			openedBy,
			content: { kind: "session", sessionId: session.id },
			state: !reported || reported === "idle" ? session.state : reported,
		};
	if (entry.run !== undefined)
		return {
			entry,
			openedBy,
			content: { kind: "run", runId: entry.run },
			state: !reported || reported === "idle" ? (facts.runState(entry.run) ?? reported ?? null) : reported,
		};
	const kind = entry.reportedKind ?? entry.launch;
	if (kind === "command") {
		const state = entry.exited === undefined ? "working" : entry.exited.code === 0 ? "done" : "failed";
		return { entry, openedBy, content: { kind: "command" }, state };
	}
	const content: SurfaceContent = kind === null || kind === "panos" ? { kind: "unknown" } : { kind: "view" };
	const state = reported ?? (entry.exited === undefined ? null : entry.exited.code === 0 ? "done" : "failed");
	return { entry, openedBy, content, state };
}

/** Join the registry's surfaces to the facts, in the registry's order: each tab, then its panes. */
export function windowMap(
	snapshot: TerminalSnapshot,
	selfSessionId: string | null,
	facts: WindowMapFacts,
): WindowSurface[] {
	const hiddenPids = new Map<string, Set<number>>();
	for (const entry of snapshot.entries) {
		if (entry.hidden !== true || entry.exited !== undefined) continue;
		const pid = entry.pid ?? null;
		if (pid === null) continue;
		let pids = hiddenPids.get(entry.tabId);
		if (pids === undefined) {
			pids = new Set<number>();
			hiddenPids.set(entry.tabId, pids);
		}
		pids.add(pid);
	}
	return snapshot.entries.map((entry) => {
		const surface = surfaceOf(entry, selfSessionId, facts);
		if (entry.kind !== "tab" || entry.hidden !== true) return surface;
		const cost = hiddenTabMemoryCostMb(hiddenPids.get(entry.id));
		return cost === undefined ? surface : { ...surface, cost };
	});
}

/** The live sessions of this machine by the pane their heartbeat names, joined to `runState` for the runs. */
export function liveWindowFacts(runState: WindowMapFacts["runState"]): WindowMapFacts {
	const byPane = new Map<string, LiveSessionRecord[]>();
	for (const view of listLiveSessions().sessions) {
		const { record, stale } = view;
		if (stale || record.pantermPane === undefined || ownerOnThisHost(view) !== "alive") continue;
		const records = byPane.get(record.pantermPane) ?? [];
		records.push(record);
		byPane.set(record.pantermPane, records);
	}
	return {
		sessionInPane(id, entry) {
			const pane = { id, pid: entry.pid ?? null, cwd: entry.cwd };
			const matches = byPane.get(id)?.filter((record) => matchLivePane([pane], record));
			const record = matches?.length === 1 ? matches[0] : undefined;
			return record ? { id: record.id, state: sessionSurfaceState(record.activity?.state) } : null;
		},
		runState,
	};
}

export type PaneSide = "left" | "right" | "above" | "below";

/** Dividers and rounding keep two neighbours' edges a few of the window's units apart. */
const EDGE_SLACK = 6;

/**
 * Which side of the pane `self` its neighbours sit on, from the window's `layout`: per side, the nearest panes of
 * `tabPanes` (the panes of the same tab, whose rectangles share one origin) that run alongside it.
 */
export function paneSides(
	self: string | null,
	tabPanes: ReadonlySet<string>,
	layout: ReadonlyArray<PantermPaneRect>,
): Map<string, PaneSide> {
	const sides = new Map<string, PaneSide>();
	const me = layout.find((rect) => rect.paneId === self);
	if (me === undefined) return sides;
	const near: Record<PaneSide, Array<{ id: string; gap: number }>> = { left: [], right: [], above: [], below: [] };
	for (const rect of layout) {
		if (rect === me || !tabPanes.has(rect.paneId)) continue;
		const alongside = (from: number, size: number, otherFrom: number, otherSize: number): boolean =>
			Math.min(from + size, otherFrom + otherSize) > Math.max(from, otherFrom);
		const gaps: Record<PaneSide, number> = {
			left: me.x - (rect.x + rect.width),
			right: rect.x - (me.x + me.width),
			above: me.y - (rect.y + rect.height),
			below: rect.y - (me.y + me.height),
		};
		for (const side of ["left", "right", "above", "below"] as const) {
			const sideways = side === "left" || side === "right";
			const shares = sideways
				? alongside(me.y, me.height, rect.y, rect.height)
				: alongside(me.x, me.width, rect.x, rect.width);
			if (shares && gaps[side] >= -EDGE_SLACK) near[side].push({ id: rect.paneId, gap: gaps[side] });
		}
	}
	for (const side of ["left", "right", "above", "below"] as const) {
		const nearest = Math.min(...near[side].map((pane) => pane.gap));
		for (const pane of near[side]) if (pane.gap <= nearest + EDGE_SLACK) sides.set(pane.id, side);
	}
	return sides;
}

/** What an agent is told about one surface: where it is, what runs in it, who opened it and how it stands. */
export interface VisibleSurface {
	readonly name: string;
	readonly kind: TerminalEntry["kind"];
	/** The tab a pane sits in, by its listed name; null for a tab, or a pane in the asking session's own tab. */
	readonly tab: string | null;
	/** In the same tab as the asking session: what runs next to it. */
	readonly sameTab: boolean;
	/** The side of the asking session's pane this pane sits on, when it is a direct neighbour there. */
	readonly side: PaneSide | null;
	readonly focused: boolean;
	/** A tab with no place in the strip, or a pane of one (#63). */
	readonly hidden: boolean;
	readonly floating: boolean;
	readonly title: string;
	readonly label?: string;
	readonly group?: string;
	readonly folder: string;
	/** A session id, `you` for the asking session, or null when the person opened it. */
	readonly openedBy: string | null;
	/** `session <id>`, `run <id>`, `command`, `view`, or null when nothing says. */
	readonly runs: string | null;
	readonly state: SurfaceState | null;
}

const TITLE_MAX = 60;

/** One surface as any agent may see it: the rule above, applied. */
export function visibleSurface(
	surface: WindowSurface,
	asking: {
		readonly sessionId: string | null;
		readonly tabId: string | null;
		readonly sides?: ReadonlyMap<string, PaneSide>;
	},
): VisibleSurface {
	const { entry, content } = surface;
	const runs =
		content.kind === "session"
			? `session ${content.sessionId}`
			: content.kind === "run"
				? `run ${content.runId}`
				: content.kind === "unknown"
					? null
					: content.kind;
	return {
		name: entry.name,
		kind: entry.kind,
		tab: entry.tabName,
		sameTab: asking.tabId !== null && entry.tabId === asking.tabId,
		side: (entry.kind === "pane" ? asking.sides?.get(entry.id) : undefined) ?? null,
		focused: entry.focused,
		hidden: entry.hidden === true,
		floating: entry.place === "float",
		title: sanitizeCallTargetText(entry.title).replace(/\s+/gu, " ").trim().slice(0, TITLE_MAX),
		...(entry.label !== undefined && entry.label.length > 0
			? { label: sanitizeCallTargetText(entry.label).replace(/\s+/gu, " ").trim().slice(0, 120) }
			: {}),
		...(entry.group !== undefined && entry.group.length > 0
			? { group: sanitizeCallTargetText(entry.group).replace(/\s+/gu, " ").trim().slice(0, 64) }
			: {}),
		folder: sanitizeCallTargetText(entry.cwd),
		openedBy:
			surface.openedBy === null
				? null
				: surface.openedBy === asking.sessionId
					? "you"
					: sanitizeCallTargetText(surface.openedBy),
		runs: runs === null ? null : sanitizeCallTargetText(runs),
		state: surface.state,
	};
}

/** One snapshot for read-only clients that do not own a terminal host. */
export async function readWindowMap(): Promise<WindowSurface[] | null> {
	if (!isPantermControlAvailable()) return null;
	const registry = new TerminalRegistry();
	const watched = await watchPantermWindow((surfaces) => registry.reconcile(surfaces));
	if (watched.ok) watched.unsubscribe();
	else {
		if (!unknownPantermRequest(watched)) return null;
		const listed = await listPantermWindow();
		if (!listed.ok) return null;
		registry.reconcile(listed.surfaces);
	}
	return windowMap(
		registry.snapshot(null, null),
		null,
		liveWindowFacts(() => null),
	);
}

/** A worker opened nothing: it gets no names to act on and no surface reads as its own. */
export async function workerWindowView(): Promise<Array<Record<string, unknown>> | null> {
	const surfaces = await readWindowMap();
	if (!surfaces) return null;
	const ownPane = process.env.PANTERM_PANE?.trim() || null;
	const ownSurface =
		ownPane !== null ? surfaces.find((s) => s.entry.id === ownPane || s.entry.paneId === ownPane) : undefined;
	const ownTab = ownSurface?.entry.tabId ?? (process.env.PANTERM_TAB?.trim() || null);
	let sides: Map<string, PaneSide> | undefined;
	if (ownPane !== null) {
		const layout = await layoutPantermPanes();
		if (layout.ok) {
			const tabPanes = new Set(surfaces.filter((s) => ownTab !== null && s.entry.tabId === ownTab).map((s) => s.entry.id));
			const resolved = paneSides(ownPane, tabPanes, layout.panes);
			if (resolved.size > 0) sides = resolved;
		}
	}
	const asking = { sessionId: null, tabId: ownTab, ...(sides ? { sides } : {}) };
	return surfaces.map((surface) => {
		const seen = visibleSurface(surface, asking);
		return {
			kind: seen.kind,
			title: seen.title,
			...(seen.folder.length > 0 ? { folder: seen.folder } : {}),
			...(seen.openedBy !== null ? { openedBy: seen.openedBy } : {}),
			...(seen.runs !== null ? { runs: seen.runs } : {}),
			...(seen.state !== null ? { state: seen.state } : {}),
			...(seen.sameTab ? { sameTab: true } : {}),
			...(seen.side !== null ? { side: seen.side } : {}),
			...(seen.focused ? { focused: true } : {}),
			...(seen.hidden ? { hidden: true } : {}),
			...(seen.floating ? { floating: true } : {}),
		};
	});
}
