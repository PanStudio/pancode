// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The owned-surface registry behind the terminal host port (`src/session-control/terminal-host.ts`): every PanTerm
 * tab and pane as one session addresses it, by name and never by PanTerm id.
 *
 * Ownership lives in PanTerm itself. A surface a session opens carries the tag `<sessionId>/<kind>/<name>` (session
 * ids carry no `/`), so any client sees who opened what, a restarted or resumed session rebuilds its names from
 * `list`, and a surface the operator closed drops out on the next `list` or `closed` event. A tag is only as
 * trustworthy as the processes that can reach the control channel: the main sandbox blocks the socket, but an
 * unsandboxed command the operator approved runs as the operator and could tag a surface. So the launch kind read
 * back from a tag never relaxes policy on its own; `openedHere` marks what this process opened itself.
 *
 * Names: an owned surface goes by the name its session gave it, this PanCode's own pane by `self`, and every other
 * surface by `ext-<n>`, fixed per surface id for the life of the process (PanTerm never reuses an id).
 */
import type { PantermEvent, PantermSurface, PantermSurfaceKind } from "../lib/panterm/control-types.js";

export const TERMINAL_KINDS = ["panos", "worker-view", "dashboard", "pancode-view", "command"] as const;
export type TerminalKind = (typeof TERMINAL_KINDS)[number];

/** The kinds that run a read-only PanCode view, where typed keys only navigate it (`q` quits). */
export const TERMINAL_VIEW_KINDS: ReadonlySet<TerminalKind> = new Set(["worker-view", "dashboard", "pancode-view"]);

export const TERMINAL_PLACEMENTS = ["tab", "right", "down"] as const;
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

/** The session, launch kind and name a surface's tag records, or null for a tag no PanCode session wrote. */
function parseTerminalTag(
	tag: string | undefined,
): { readonly session: string; readonly kind: TerminalKind; readonly name: string } | null {
	if (tag === undefined) return null;
	const [session, kind, name, ...rest] = tag.split("/");
	if (rest.length > 0 || session === undefined || session.length === 0 || name === undefined) return null;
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
	/** Owner session ids of a tab's non-self foreign panes (`null` for `self` or an untagged pane); empty for panes. */
	readonly foreignPaneOwners: ReadonlyArray<string | null>;
	/** What this session opened it as, read from its tag; null when this session does not own it. */
	readonly launch: TerminalKind | null;
	/** This process opened it as `launch`, so the kind is its own record rather than a tag read back from PanTerm. */
	readonly openedHere: boolean;
	/** The session a foreign PanCode surface's tag names. */
	readonly ownerSession: string | null;
	readonly title: string;
	readonly cwd: string;
	readonly focused: boolean;
	readonly exited?: { readonly code: number };
}

export interface TerminalSnapshot {
	readonly entries: ReadonlyArray<TerminalEntry>;
	/** Live surfaces this session owns, against {@link TERMINAL_OWNED_CAP}. */
	readonly owned: number;
	/** The entry `name` addresses, compared without case. */
	find(name: string): TerminalEntry | undefined;
}

/** The registry one terminal host keeps: PanTerm's surfaces as last listed or evented, and the names it handed out. */
export class TerminalRegistry {
	private readonly surfaces = new Map<string, PantermSurface>();
	private readonly foreignNames = new Map<string, string>();
	/** Exact surface ids this process opened, mapped to the kind it launched them as and the folder it launched them in. */
	private readonly opened = new Map<string, { readonly kind: TerminalKind; readonly cwd: string }>();
	private nextForeign = 1;

	/** Replace the cached surfaces with a full `list` answer. */
	reconcile(listed: ReadonlyArray<PantermSurface>): void {
		this.surfaces.clear();
		for (const surface of listed) this.surfaces.set(surface.id, surface);
		for (const id of this.opened.keys()) if (!this.surfaces.has(id)) this.opened.delete(id);
	}

	/** Record ids this process opened, their launch kind and folder, so tags read back never relax policy on their own. */
	markOpened(kind: TerminalKind, cwd: string, ...ids: string[]): void {
		for (const id of ids) this.opened.set(id, { kind, cwd });
	}

	forget(id: string): void {
		const surface = this.surfaces.get(id);
		this.surfaces.delete(id);
		this.opened.delete(id);
		if (surface?.kind !== "tab") return;
		for (const [paneId, pane] of this.surfaces) {
			if (pane.tabId === id) {
				this.surfaces.delete(paneId);
				this.opened.delete(paneId);
			}
		}
	}

	/** Apply one `events` frame; a later `list` corrects anything an event could not. */
	apply(event: PantermEvent): void {
		if (event.type === "opened") {
			this.surfaces.set(event.surface.id, event.surface);
			return;
		}
		if (event.type === "closed") {
			this.forget(event.id);
			return;
		}
		const surface = this.surfaces.get(event.id);
		if (surface === undefined) return;
		if (event.type === "exited") this.surfaces.set(event.id, { ...surface, exited: { code: event.code } });
		else if (event.type === "title") this.surfaces.set(event.id, { ...surface, title: event.title });
		else {
			for (const [id, other] of this.surfaces) {
				const sibling =
					surface.kind === "tab" ? other.kind === "tab" : other.kind === "pane" && other.tabId === surface.tabId;
				if (sibling && other.focused !== (id === event.id)) this.surfaces.set(id, { ...other, focused: id === event.id });
			}
		}
	}

	snapshot(sessionId: string | null, selfPaneId: string | null, selfTabId: string | null = null): TerminalSnapshot {
		const entries: TerminalEntry[] = [];
		const used = new Set<string>([TERMINAL_SELF]);
		const all = [...this.surfaces.values()];
		// Names belonging to surfaces this process opened are reserved against externally tagged duplicates earlier in list order.
		const verifiedNames = new Set<string>();
		for (const surface of all) {
			const tag = parseTerminalTag(surface.tag);
			if (tag !== null && tag.session === sessionId && this.opened.get(surface.id)?.kind === tag.kind)
				verifiedNames.add(tag.name.toLowerCase());
		}
		const panesOf = (tabId: string) => all.filter((surface) => surface.kind === "pane" && surface.tabId === tabId);
		const ownedName = (surface: PantermSurface): { kind: TerminalKind; name: string } | null => {
			const tag = parseTerminalTag(surface.tag);
			if (tag === null || tag.session !== sessionId) return null;
			const lower = tag.name.toLowerCase();
			if (used.has(lower)) return null;
			if (verifiedNames.has(lower) && this.opened.get(surface.id)?.kind !== tag.kind) return null;
			return tag;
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
				foreignPaneOwners: ReadonlyArray<string | null>;
			},
		): TerminalEntry => {
			const tag = parseTerminalTag(surface.tag);
			const exited = fields.pane?.exited ?? surface.exited;
			used.add(fields.name.toLowerCase());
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
				foreignPaneOwners: fields.foreignPaneOwners,
				launch: fields.owned?.kind ?? null,
				openedHere:
					fields.owned !== null &&
					this.opened.get(surface.id)?.kind === fields.owned.kind &&
					(fields.pane === null || this.opened.get(fields.pane.id)?.kind === fields.owned.kind),
				ownerSession: tag !== null && tag.session !== sessionId ? tag.session : null,
				title: surface.title,
				// Windows PanTerm starts a WSL PanCode through `wsl.exe --cd`, so it reports no folder; this process knows it.
				cwd: fields.pane?.cwd || surface.cwd || this.opened.get(fields.pane?.id ?? surface.id)?.cwd || "",
				focused: surface.focused,
				...(exited !== undefined ? { exited } : {}),
			};
		};
		for (const tab of all) {
			if (tab.kind !== "tab") continue;
			const panes = panesOf(tab.id);
			let tabName: string | null = null;
			const covered = new Set<string>();
			const isSelfTab = tab.id === selfTabId || panes.some((pane) => pane.id === selfPaneId);
			const effectiveSelfPaneId =
				isSelfTab && selfPaneId === null && panes.length === 1 ? (panes[0]?.id ?? null) : selfPaneId;
			// This PanCode's own tab is reached through `self`; nothing else may close or retitle it by name.
			if (!isSelfTab) {
				const owned = ownedName(tab);
				const sameTag = owned !== null ? panes.filter((pane) => pane.tag === tab.tag) : [];
				const own =
					owned !== null
						? sameTag.length === 1
							? sameTag
							: []
						: panes.length === 1 && parseTerminalTag(panes[0]?.tag)?.session !== sessionId
							? panes
							: [];
				for (const pane of own) covered.add(pane.id);
				const foreignPaneOwners: Array<string | null> = [];
				for (const pane of panes) {
					if (pane.id === effectiveSelfPaneId) {
						foreignPaneOwners.push(null);
						continue;
					}
					const paneSession = parseTerminalTag(pane.tag)?.session ?? null;
					if (paneSession !== sessionId) foreignPaneOwners.push(paneSession);
				}
				const hasForeignPanes = foreignPaneOwners.length > 0;
				tabName = owned?.name ?? this.foreignName(tab.id);
				entries.push(
					entry(tab, {
						name: tabName,
						owned,
						pane: own[0] ?? null,
						tabName: null,
						self: false,
						hasForeignPanes,
						foreignPaneOwners,
					}),
				);
			}
			for (const pane of panes) {
				if (covered.has(pane.id)) continue;
				const isSelf = pane.id === effectiveSelfPaneId;
				const owned = isSelf ? null : ownedName(pane);
				const name = isSelf ? TERMINAL_SELF : (owned?.name ?? this.foreignName(pane.id));
				entries.push(
					entry(pane, {
						name,
						owned,
						pane,
						tabName,
						self: isSelf,
						hasForeignPanes: false,
						foreignPaneOwners: [],
					}),
				);
			}
		}
		const byName = new Map(entries.map((item) => [item.name.toLowerCase(), item]));
		return {
			entries,
			owned: entries.filter((item) => item.owned).length,
			find: (name) => byName.get(name.trim().toLowerCase()),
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
