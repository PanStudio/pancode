// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The owned-surface registry behind the terminal host port (`src/session-control/terminal-host.ts`): every PanTerm
 * tab and pane as one session addresses it, by name and never by PanTerm id.
 *
 * Ownership lives in PanTerm itself. A surface a session opens carries the tag `<sessionId>/<kind>/<name>` (session
 * ids carry no `/`), so any client sees who opened what, a restarted or resumed session rebuilds its names from
 * `list-all`, and a surface the operator closed drops out on the next listing or `closed` event. A tag is only as
 * trustworthy as the processes that can reach the control channel: the main sandbox blocks the socket, but an
 * unsandboxed command the operator approved runs as the operator and could tag a surface. So the launch kind read
 * back from a tag never relaxes policy on its own; `openedHere` marks what this process opened itself.
 *
 * Names: an owned surface goes by the name its session gave it, this PanCode's own pane by `self`, and every other
 * surface by `ext-<n>`, fixed per surface id for the life of the process (PanTerm never reuses an id).
 */
import { isSafeId } from "../core/safe-id.js";
import type { SurfaceState } from "../core/views/surface-state.js";
import type {
	PantermEvent,
	PantermFloatRect,
	PantermSurface,
	PantermSurfaceKind,
	PantermTabColor,
	PantermTabFold,
	PantermTabGrouping,
	PantermWindowSurface,
} from "../lib/panterm/control-types.js";

export const TERMINAL_KINDS = ["panos", "worker-view", "dashboard", "pancode-view", "command"] as const;
export type TerminalKind = (typeof TERMINAL_KINDS)[number];

/**
 * The kinds that run a read-only PanCode view, where typed keys only navigate it (`q` quits).
 * `worker-view` is excluded because worker-view tabs carry owner-authenticated steer/cancel
 * controls, so `terminal send` must ask the operator rather than typing unconfirmed.
 */
export const TERMINAL_VIEW_KINDS: ReadonlySet<TerminalKind> = new Set(["dashboard", "pancode-view"]);

export const TERMINAL_PLACEMENTS = ["tab", "right", "down", "float"] as const;
export const DEFAULT_FLOAT_RECT = { x: 667, y: 0, width: 333, height: 500 } as const;
export type TerminalPlacement = (typeof TERMINAL_PLACEMENTS)[number];
/** The longest task a Panos launch carries: the task mail's note. */
export const TERMINAL_TASK_MAX = 4000;

/** Live owned surfaces a session may hold before another open asks the operator. */
export const TERMINAL_OWNED_CAP = 8;
/** This PanCode's own pane. */
export const TERMINAL_SELF = "self";
/** Every surface this session owns, for `close`. */
export const TERMINAL_ALL = "all";

const FOREIGN_NAME = /^ext-\d+$/iu;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/u;

/** Why `name` cannot name a surface this session opens, or null when it can. */
export function terminalNameProblem(name: string): string | null {
	if (!NAME_PATTERN.test(name))
		return `'${name}' is not a surface name: use 1-40 letters, digits, dots, dashes or underscores, starting with a letter or digit`;
	const lower = name.toLowerCase();
	if (lower === TERMINAL_SELF || lower === TERMINAL_ALL || FOREIGN_NAME.test(lower)) return `'${name}' is reserved`;
	return null;
}

export function terminalTag(sessionId: string, kind: TerminalKind, name: string): string {
	return `${sessionId}/${kind}/${name}`;
}

interface TerminalTag {
	readonly session: string;
	readonly kind: TerminalKind;
	readonly name: string;
}

/** The session, launch kind and name a surface's tag records, or null for a tag no PanCode session wrote. */
function parseTerminalTag(tag: string | undefined): TerminalTag | null {
	if (tag === undefined) return null;
	const [session, kind, name, ...rest] = tag.split("/");
	if (rest.length > 0 || session === undefined || !isSafeId(session) || name === undefined) return null;
	if (!(TERMINAL_KINDS as ReadonlyArray<string>).includes(kind ?? "") || terminalNameProblem(name) !== null) return null;
	return { session, kind: kind as TerminalKind, name };
}

export interface TerminalEntry {
	readonly name: string;
	readonly kind: PantermSurfaceKind;
	/** The PanTerm id the entry stands for: the tab for a tab entry, else the pane. */
	readonly id: string;
	readonly tabId: string;
	/** The pane `send` and `resize` reach: the pane itself, or a tab's own pane; null for a tab of several panes. */
	readonly paneId: string | null;
	/** The listed name of the tab a pane sits in; null for a tab, or a pane in this PanCode's own tab. */
	readonly tabName: string | null;
	readonly owned: boolean;
	readonly self: boolean;
	/** True for a tab that holds `self` or any pane this session did not open. */
	readonly hasForeignPanes: boolean;
	/** What this session opened it as, read from its tag; null when this session does not own it. */
	readonly launch: TerminalKind | null;
	/** Informational only. A foreign pane's tag and window metadata never confer ownership. */
	readonly reportedKind?: TerminalKind;
	readonly pid?: number | null;
	readonly status?: PantermWindowSurface["status"];
	readonly place?: PantermWindowSurface["place"];
	readonly rect?: PantermWindowSurface["rect"];
	readonly windowId?: string;
	readonly order?: number;
	readonly z?: number;
	readonly color?: PantermTabColor | "custom";
	readonly pinned?: boolean;
	readonly group?: string;
	readonly grouping?: PantermTabGrouping;
	readonly folded?: boolean;
	readonly fold?: PantermTabFold;
	readonly mark?: SurfaceState;
	readonly zoomed?: boolean;
	readonly share?: number;
	readonly floatRect?: PantermFloatRect;
	readonly label?: string;
	readonly viewSession?: string;
	readonly taskBoard?: true;
	readonly agentsBoard?: true;
	/** This process opened it as `launch`, so the kind is its own record rather than a tag read back from PanTerm. */
	readonly openedHere: boolean;
	/** The session a foreign PanCode surface's tag names. */
	readonly ownerSession: string | null;
	readonly title: string;
	readonly cwd: string;
	readonly focused: boolean;
	/** A tab with no place in the strip, or a pane of one (#63): it runs, and nothing of it is on screen. */
	readonly hidden?: true;
	readonly exited?: { readonly code: number };
	/** The run a worker view shows, known for a view this process opened. */
	readonly run?: string;
	/** Present only for surfaces backed by a restricted remote-tab lane (detach-only close, no global discovery). */
	readonly remoteLane?: true;
}

export interface TerminalSnapshot {
	readonly entries: ReadonlyArray<TerminalEntry>;
	/** Live surfaces this session owns, against {@link TERMINAL_OWNED_CAP}. */
	readonly owned: number;
	/** The entry `name` addresses, compared without case. */
	find(name: string): TerminalEntry | undefined;
	/** True when backed by `watch-window-2` (35+ field frames); false for 21-field or legacy windows. */
	readonly extended?: boolean;
	/** True when this snapshot comes from a restricted remote-tab lane (only `self` and creator-owned handles). */
	readonly remoteLane?: true;
}

/** The registry one terminal host keeps: PanTerm's surfaces as last listed or evented, and the names it handed out. */
export class TerminalRegistry {
	private readonly surfaces = new Map<string, PantermSurface & Partial<PantermWindowSurface>>();
	private readonly foreignNames = new Map<string, string>();
	/** The tabs with no place in the strip, from `list-all` and the `hidden` and `shown` events (#63). */
	private readonly hiddenTabs = new Set<string>();
	/** Exact surface ids this process opened, mapped to the kind it launched them as and the folder it launched them in. */
	private readonly opened = new Map<
		string,
		{
			readonly kind: TerminalKind;
			readonly cwd: string;
			readonly run?: string;
			readonly taskBoard?: boolean;
			readonly agentsBoard?: boolean;
		}
	>();
	private nextForeign = 1;
	private extendedWatch = false;

	get extended(): boolean {
		return this.extendedWatch;
	}

	surface(id: string): (PantermSurface & Partial<PantermWindowSurface>) | undefined {
		return this.surfaces.get(id);
	}

	hasPane(id: string, tabId?: string, place?: PantermWindowSurface["place"]): boolean {
		const pane = this.surfaces.get(id);
		return pane?.kind === "pane" && (!tabId || pane.tabId === tabId) && (!place || pane.place === place);
	}

	/** Replace the cached surfaces with a full `list` or `watch-window` answer. */
	reconcile(listed: ReadonlyArray<PantermSurface & Partial<PantermWindowSurface>>): void {
		this.surfaces.clear();
		this.hiddenTabs.clear();
		this.extendedWatch = listed.some((surface) => surface.extended === true);
		for (const surface of listed) {
			this.surfaces.set(surface.id, surface);
			if (surface.kind === "tab" && surface.hidden === true) this.hiddenTabs.add(surface.id);
		}
		for (const id of this.opened.keys()) if (!this.surfaces.has(id)) this.opened.delete(id);
		for (const id of this.foreignNames.keys()) if (!this.surfaces.has(id)) this.foreignNames.delete(id);
	}

	/** Record ids this process opened, their launch kind and folder, so tags read back never relax policy on their own. */
	markOpened(
		launch: { kind: TerminalKind; cwd: string; run?: string; taskBoard?: boolean; agentsBoard?: boolean },
		...ids: string[]
	): void {
		for (const id of ids) this.opened.set(id, launch);
	}

	forget(id: string): void {
		const surface = this.surfaces.get(id);
		this.surfaces.delete(id);
		this.opened.delete(id);
		this.foreignNames.delete(id);
		this.hiddenTabs.delete(id);
		if (surface?.kind !== "tab") return;
		for (const [paneId, pane] of this.surfaces) {
			if (pane.tabId === id) this.forget(paneId);
		}
	}

	/** Apply one `events` frame; a later `list` corrects anything an event could not. */
	apply(event: PantermEvent): void {
		if (event.type === "closed") {
			this.forget(event.id);
			return;
		}
		if (event.type === "hidden" || event.type === "shown") {
			if (event.type === "hidden") {
				this.hiddenTabs.add(event.id);
				const tab = this.surfaces.get(event.id);
				if (tab?.focused) this.surfaces.set(event.id, { ...tab, focused: false });
			} else {
				this.hiddenTabs.delete(event.id);
			}
			return;
		}
		const surface = event.type === "opened" ? event.surface : this.surfaces.get(event.id);
		if (surface === undefined) return;
		if (event.type === "opened") this.surfaces.set(surface.id, surface);
		else if (event.type === "exited") this.surfaces.set(event.id, { ...surface, exited: { code: event.code } });
		else if (event.type === "title") this.surfaces.set(event.id, { ...surface, title: event.title });
		if (event.type === "focus" || (event.type === "opened" && surface.focused)) {
			for (const [id, other] of this.surfaces) {
				const sibling =
					surface.kind === "tab" ? other.kind === "tab" : other.kind === "pane" && other.tabId === surface.tabId;
				if (sibling && other.focused !== (id === surface.id))
					this.surfaces.set(id, { ...other, focused: id === surface.id });
			}
		}
	}

	snapshot(sessionId: string | null, selfPaneId: string | null, selfTabId: string | null = null): TerminalSnapshot {
		const entries: TerminalEntry[] = [];
		const panesByTab = new Map<string, PantermSurface[]>();
		const tags = new Map<string, TerminalTag>();
		const owners = new Map<string, string>();
		for (const surface of this.surfaces.values()) {
			const tag = parseTerminalTag(surface.tag);
			if (tag) tags.set(surface.id, tag);
			if (surface.kind !== "pane") continue;
			const panes = panesByTab.get(surface.tabId);
			if (panes) panes.push(surface);
			else panesByTab.set(surface.tabId, [surface]);
			if (!tag || tag.session !== sessionId || surface.id === selfPaneId) continue;
			// A tab and its original pane share a name. Only that pane can claim it, and a
			// duplicate tag earlier in view order cannot displace a pane we opened ourselves.
			const key = tag.name.toLowerCase();
			if (!owners.has(key) || this.opened.get(surface.id)?.kind === tag.kind) owners.set(key, surface.id);
		}
		const ownedName = (pane: PantermSurface) => {
			const tag = tags.get(pane.id);
			return tag && owners.get(tag.name.toLowerCase()) === pane.id ? tag : null;
		};
		const entry = (
			surface: PantermSurface,
			fields: {
				name: string;
				owned: { kind: TerminalKind } | null;
				pane: PantermSurface | null;
				tabName: string | null;
				self: boolean;
				hasForeignPanes: boolean;
			},
		): TerminalEntry => {
			const pane = fields.pane && this.surfaces.get(fields.pane.id);
			const surfaceRec = this.surfaces.get(surface.id);
			const tabRec = surface.kind === "tab" ? surfaceRec : fields.self ? this.surfaces.get(surface.tabId) : undefined;
			const info = pane ?? surfaceRec;
			const tag = tags.get(info?.id ?? surface.id);
			const exited = fields.pane?.exited ?? surface.exited;
			const ref = info?.ref && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(info.ref) ? info.ref : undefined;
			const run = pane ? (this.opened.get(pane.id)?.run ?? (tag?.kind === "worker-view" ? ref : undefined)) : undefined;
			const z = pane?.z ?? surfaceRec?.z;
			return {
				name: fields.name,
				kind: surface.kind,
				id: surface.id,
				tabId: surface.tabId,
				paneId: fields.pane?.id ?? null,
				tabName: fields.tabName,
				owned: fields.owned !== null,
				self: fields.self,
				hasForeignPanes: fields.hasForeignPanes,
				launch: fields.owned?.kind ?? null,
				openedHere: fields.owned !== null && !!pane && this.opened.get(pane.id)?.kind === fields.owned.kind,
				pid: pane?.pid ?? null,
				...(pane && this.opened.get(pane.id)?.taskBoard ? { taskBoard: true as const } : {}),
				...(pane && this.opened.get(pane.id)?.agentsBoard ? { agentsBoard: true as const } : {}),
				...(tag ? { reportedKind: tag.kind } : {}),
				...(info?.status ? { status: info.status, place: info.place, rect: info.rect } : {}),
				...(surfaceRec?.windowId !== undefined ? { windowId: surfaceRec.windowId } : {}),
				...(surfaceRec?.order !== undefined ? { order: surfaceRec.order } : {}),
				...(z !== undefined ? { z } : {}),
				...(tabRec?.color !== undefined ? { color: tabRec.color } : {}),
				...(tabRec?.pinned !== undefined ? { pinned: tabRec.pinned } : {}),
				...(tabRec?.group !== undefined ? { group: tabRec.group } : {}),
				...(tabRec?.grouping !== undefined ? { grouping: tabRec.grouping } : {}),
				...(tabRec?.folded !== undefined ? { folded: tabRec.folded } : {}),
				...(tabRec?.fold !== undefined ? { fold: tabRec.fold } : {}),
				...(tabRec?.mark !== undefined ? { mark: tabRec.mark } : {}),
				...(pane?.zoomed !== undefined ? { zoomed: pane.zoomed } : {}),
				...(pane?.share !== undefined ? { share: pane.share } : {}),
				...(pane?.floatRect !== undefined ? { floatRect: pane.floatRect } : {}),
				...(pane?.label !== undefined ? { label: pane.label } : {}),
				...(pane && tag?.kind === "pancode-view" && ref ? { viewSession: ref } : {}),
				ownerSession: tag && tag.session !== sessionId ? tag.session : null,
				title: surface.title,
				// Windows PanTerm starts a WSL PanCode through `wsl.exe --cd`, so it reports no folder; this process knows it.
				cwd: fields.pane?.cwd || surface.cwd || this.opened.get(fields.pane?.id ?? surface.id)?.cwd || "",
				focused:
					!this.hiddenTabs.has(surface.tabId) &&
					!!this.surfaces.get(surface.tabId)?.focused &&
					(fields.pane ?? surface).focused,
				...(this.hiddenTabs.has(surface.tabId) ? { hidden: true as const } : {}),
				...(exited !== undefined ? { exited } : {}),
				...(run !== undefined ? { run } : {}),
			};
		};
		for (const tab of this.surfaces.values()) {
			if (tab.kind !== "tab") continue;
			const panes = panesByTab.get(tab.id) ?? [];
			let tabName: string | null = null;
			let covered: PantermSurface | undefined;
			const isSelfTab = selfPaneId === null ? tab.id === selfTabId : panes.some((pane) => pane.id === selfPaneId);
			const effectiveSelfPaneId =
				isSelfTab && selfPaneId === null && panes.length === 1 ? (panes[0]?.id ?? null) : selfPaneId;
			// This PanCode's own tab is reached through `self`; nothing else may close or retitle it by name.
			if (!isSelfTab) {
				covered = panes.find((pane) => pane.tag === tab.tag && ownedName(pane) !== null);
				const owned = covered ? ownedName(covered) : null;
				const single = panes.length === 1 ? panes[0] : undefined;
				if (single && !owned && !ownedName(single) && !this.foreignNames.has(single.id)) covered = single;
				const hasForeignPanes = panes.some((pane) => !ownedName(pane));
				tabName = owned?.name ?? this.foreignName(tab.id);
				entries.push(
					entry(tab, { name: tabName, owned, pane: covered ?? null, tabName: null, self: false, hasForeignPanes }),
				);
			}
			for (const pane of panes) {
				if (pane === covered) continue;
				const isSelf = pane.id === effectiveSelfPaneId;
				const owned = isSelf ? null : ownedName(pane);
				const name = isSelf ? TERMINAL_SELF : (owned?.name ?? this.foreignName(pane.id));
				entries.push(entry(pane, { name, owned, pane, tabName, self: isSelf, hasForeignPanes: false }));
			}
		}
		const byName = new Map(entries.map((item) => [item.name.toLowerCase(), item]));
		return {
			entries,
			owned: entries.filter((item) => item.owned).length,
			find: (name) => byName.get(name.trim().toLowerCase()),
			extended: this.extendedWatch,
		};
	}

	private foreignName(id: string): string {
		let name = this.foreignNames.get(id);
		if (name === undefined) {
			name = `ext-${this.nextForeign}`;
			this.nextForeign += 1;
			this.foreignNames.set(id, name);
		}
		return name;
	}
}

/** The first of `base`, `base-2`, `base-3`, ... no entry is named yet. */
export function freeTerminalName(snapshot: TerminalSnapshot, base: string): string {
	for (let index = 1; ; index += 1) {
		const name = index === 1 ? base : `${base}-${index}`;
		if (snapshot.find(name) === undefined) return name;
	}
}
