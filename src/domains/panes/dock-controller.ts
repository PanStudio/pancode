// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Dock geometry and lifecycle: the managed tier of PanCode-owned panes.
 *
 * A dock is a pane in a fixed position relative to PanCode's anchor pane with a
 * target share of the anchor's axis, a minimum size in cells, and a managed
 * lifecycle. Three slots exist: `workers` and `board` to the right of the anchor, sharing that column (the TUI shows
 * one and parks the other), and `extension` below it. The files view runs in its own full-window `files` tab rather
 * than a fractional split dock. Ad-hoc utility panes are not docks: only their placement
 * ({@link planUtilityPlacement}) is decided here, against the anchor's width and the dock column.
 *
 * The controller owns geometry only. Ownership stays in the pane registry,
 * error swallowing stays in the contract's `attempt` wrapper: every method
 * here that talks to the socket may throw a `MuxError`, and the contract is
 * the layer that turns that into a null/false answer.
 *
 * A dock can be hidden: `pane.move` carries the running pane into one parking
 * tab per PanCode session and back, so the tool inside it (Yazi's directory,
 * an extension pane's playback) survives. Hidden docks keep their slot, their remembered
 * share and their ownership; only `close` ends the process.
 *
 * Three rules run through the reconciliation logic:
 *
 *   1. A user action is a decision. A resize observed via `layout.updated`
 *      that does not match what PanCode last applied becomes the new target; a
 *      closed dock stays closed; a moved dock is followed to its new id.
 *   2. PanCode's own corrections must not read as user actions. Every applied
 *      share is remembered and an observation matching it (or the target)
 *      within {@link SHARE_EPSILON} is a no-op.
 *   3. Opening never steals focus. Focus and zoom live on the contract and
 *      only ever run on explicit request.
 */

import type { MuxClient, MuxPaneMoveRequest, MuxPaneMoveResult } from "./socket-client.js";
import {
	MuxError,
	type MuxLayoutNode,
	type MuxLog,
	type MuxPane,
	type MuxPaneRef,
	type MuxRect,
	type MuxResizePaneResult,
	type MuxTabGeometry,
	type PanesShareCapReason,
} from "./types.js";

/** The managed dock positions, in the order the dock report lists them. */
export const DOCK_SLOTS = ["workers", "board", "extension"] as const;
export type DockSlot = (typeof DOCK_SLOTS)[number];

interface DockSpec {
	slot: DockSlot;
	direction: "right" | "down";
	/** Default share of the anchor's axis the dock takes when none is configured. */
	defaultShare: number;
	/** Floor in cells (columns for `right`, rows for `down`) below which a dock is useless. */
	minCells: number;
}

/**
 * Fixed per slot rather than heuristic: the workers viewer wants columns, the
 * file pane wants rows, and a dock that wanders per terminal width would make
 * the layout feel like weather.
 */
const DOCK_SPECS: Readonly<Record<DockSlot, DockSpec>> = {
	// The workers dashboard reads at 40 columns (src/cli/fleet-board.ts sheds the
	// task, then the model, never the state or clock), which is half of an
	// 80-column terminal.
	workers: { slot: "workers", direction: "right", defaultShare: 0.34, minCells: 40 },
	// The board pane reads at 40 columns too: a status row sheds its detail onto the next line first.
	board: { slot: "board", direction: "right", defaultShare: 0.34, minCells: 40 },
	// Views need rows; splitting down preserves the workers dock to the right.
	extension: { slot: "extension", direction: "down", defaultShare: 0.3, minCells: 12 },
};

/** Label of the tab hidden docks wait in, so the operator can tell whose panes they are. */
export const PARKING_TAB_LABEL = "pancode parked";

/** A dock may never take more than half the axis, whatever the share asks. */
const DOCK_MAX_SHARE = 0.5;
/** Observed-vs-applied share differences below this are rounding, not a user drag. */
const SHARE_EPSILON = 0.02;

export interface DockState {
	slot: DockSlot;
	paneId: string;
	tabId: string;
	/** Share of the axis the dock should hold; user resizes overwrite it. */
	targetShare: number;
	/** What PanCode last set, so its own correction is not adopted as a user drag. */
	lastAppliedShare: number;
	/** True while the pane waits in the parking tab: still running, out of the layout. */
	hidden: boolean;
	/** The floor this dock was opened with, when it asked for more than its slot's. */
	minCells?: number;
}

/** A slot's spec with the floor one dock asked for; a floor below the slot's never lowers it. */
function dockSpecWithFloor(slot: DockSlot, minCells: number | undefined): DockSpec {
	const spec = DOCK_SPECS[slot];
	return minCells !== undefined && minCells > spec.minCells ? { ...spec, minCells } : spec;
}

/** Wire ratio for a split where the dock is the `second` child: the anchor keeps the rest. */
function ratioForDockShare(share: number): number {
	return 1 - share;
}

/** Clamps a requested share into (0, DOCK_MAX_SHARE]. */
export function clampDockShare(share: number): number {
	if (!Number.isFinite(share) || share <= 0) return DOCK_SPECS.workers.defaultShare;
	return Math.min(DOCK_MAX_SHARE, share);
}

/** Clamps a non-dock pane's requested share into [0.1, 0.9]. */
export function clampPaneShare(share: number): number {
	if (!Number.isFinite(share) || share <= 0) return 0.5;
	return Math.max(0.1, Math.min(0.9, share));
}

/** Collect every leaf pane id under `node` in left-to-right / top-to-bottom order. */
function collectLayoutPaneIds(node: MuxLayoutNode, out: string[] = []): string[] {
	if (node.type === "pane") {
		if (node.paneId !== null) out.push(node.paneId);
		return out;
	}
	collectLayoutPaneIds(node.first, out);
	collectLayoutPaneIds(node.second, out);
	return out;
}

/** Path from the root to the parent split directly holding `paneId`, or null when it is the sole pane. */
function findPaneParentSplit(
	root: MuxLayoutNode,
	paneId: string,
	path: boolean[] = [],
): {
	path: boolean[];
	paneIsSecond: boolean;
	direction: "right" | "down";
	ratio: number;
	siblingPaneIds: string[];
} | null {
	if (root.type !== "split") return null;
	if (root.first.type === "pane" && root.first.paneId === paneId) {
		return {
			path,
			paneIsSecond: false,
			direction: root.direction,
			ratio: root.ratio,
			siblingPaneIds: collectLayoutPaneIds(root.second),
		};
	}
	if (root.second.type === "pane" && root.second.paneId === paneId) {
		return {
			path,
			paneIsSecond: true,
			direction: root.direction,
			ratio: root.ratio,
			siblingPaneIds: collectLayoutPaneIds(root.first),
		};
	}
	return (
		findPaneParentSplit(root.first, paneId, [...path, false]) ?? findPaneParentSplit(root.second, paneId, [...path, true])
	);
}

/** The axis length in cells a spec's direction measures on a rect. */
function axisCells(rect: { width: number; height: number }, spec: DockSpec): number {
	return spec.direction === "right" ? rect.width : rect.height;
}

/**
 * Boolean path from the root to the split separating `anchorPaneId` from
 * `dockPaneId`, plus which side the dock sits on. Null when the tree does not
 * hold such a split, which is how a stale path is detected after user moves.
 */
function deriveSplitPath(
	root: MuxLayoutNode,
	anchorPaneId: string,
	dockPaneId: string,
): { path: ReadonlyArray<boolean>; dockIsSecond: boolean; direction: "right" | "down" } | null {
	const contains = (node: MuxLayoutNode, paneId: string): boolean => {
		if (node.type === "pane") return node.paneId === paneId;
		return contains(node.first, paneId) || contains(node.second, paneId);
	};
	const walk = (
		node: MuxLayoutNode,
		path: boolean[],
	): { path: boolean[]; dockIsSecond: boolean; direction: "right" | "down" } | null => {
		if (node.type !== "split") return null;
		const dockFirst = contains(node.first, dockPaneId);
		const dockSecond = contains(node.second, dockPaneId);
		const anchorFirst = contains(node.first, anchorPaneId);
		const anchorSecond = contains(node.second, anchorPaneId);
		if (dockFirst && anchorSecond) return { path, dockIsSecond: false, direction: node.direction };
		if (dockSecond && anchorFirst) return { path, dockIsSecond: true, direction: node.direction };
		if (dockFirst && anchorFirst) return walk(node.first, [...path, false]);
		if (dockSecond && anchorSecond) return walk(node.second, [...path, true]);
		return null;
	};
	return walk(root, []);
}

/** Whether `outer` contains `inner`, cell-inclusive. */
function containsRect(outer: MuxRect, inner: MuxRect): boolean {
	return (
		outer.x <= inner.x &&
		outer.y <= inner.y &&
		outer.x + outer.width >= inner.x + inner.width &&
		outer.y + outer.height >= inner.y + inner.height
	);
}

/**
 * The dock side's observed share at the split separating it from the anchor,
 * from live geometry. The separating split is the smallest split rect holding
 * both panes: split rects nest, so that is their lowest common ancestor. Its
 * live ratio is read directly rather than summing pane cells, because the
 * anchor's rect stops standing for its whole side the moment the user splits
 * it for something else, and a cell sum then misreads an untouched dock as a
 * resize. A separating split on the wrong axis measures nothing.
 */
function observedDockShare(
	geometry: MuxTabGeometry,
	spec: DockSpec,
	anchorPaneId: string,
	dockPaneId: string,
): number | null {
	const anchor = geometry.panes.find((pane) => pane.paneId === anchorPaneId);
	const dock = geometry.panes.find((pane) => pane.paneId === dockPaneId);
	if (!anchor || !dock) return null;
	let separating: MuxTabGeometry["splits"][number] | null = null;
	for (const split of geometry.splits) {
		if (!containsRect(split.rect, anchor.rect) || !containsRect(split.rect, dock.rect)) continue;
		if (!separating || split.rect.width * split.rect.height < separating.rect.width * separating.rect.height) {
			separating = split;
		}
	}
	if (!separating || separating.direction !== spec.direction) return null;
	// On opposite sides of the divider, the second child always starts past the
	// first, so a coordinate compare says which side the dock holds.
	const dockIsSecond = spec.direction === "right" ? dock.rect.x > anchor.rect.x : dock.rect.y > anchor.rect.y;
	return dockIsSecond ? 1 - separating.ratio : separating.ratio;
}

interface DockOpenPlan {
	direction: "right" | "down";
	/** Wire ratio for `pane.split`: the share the anchor keeps. */
	ratio: number;
	share: number;
}

function dockRefusalRemedy(spec: DockSpec): string {
	const unit = spec.direction === "right" ? "columns" : "rows";
	const minAnchor = Math.ceil(spec.minCells / DOCK_MAX_SHARE);
	const inlineHint = spec.slot === "board" ? ", or use /view board in this pane" : "";
	return `enlarge the anchor pane to at least ${minAnchor} ${unit} before trying again${inlineHint}`;
}

/**
 * Decides whether a dock fits beside the anchor and with what split ratio,
 * from the anchor's current rect. Refusal happens here, before any split
 * reaches the wire, so a too-small terminal never flashes a sliver pane.
 */
function planDockOpen(
	anchorRect: { width: number; height: number },
	spec: DockSpec,
	requestedShare?: number,
): DockOpenPlan | { refused: string } {
	const axis = axisCells(anchorRect, spec);
	if (axis * DOCK_MAX_SHARE < spec.minCells) {
		return {
			refused: `the ${spec.slot} dock needs ${spec.minCells} ${spec.direction === "right" ? "columns" : "rows"} and at most half of ${axis} is available`,
		};
	}
	const share = Math.max(clampDockShare(requestedShare ?? spec.defaultShare), spec.minCells / axis);
	return { direction: spec.direction, ratio: ratioForDockShare(share), share };
}

/** PanCode never lets a pane it opens leave its own pane narrower than this. */
const TUI_MIN_COLUMNS = 60;
const MIN_PANE_SHARE = 0.1;

type AnchorRightSharePlan = { ok: true; share: number; capped: boolean } | { ok: false; kept: number; needed: number };

/**
 * Bound a horizontal split beside PanCode's anchor pane so PanCode keeps at
 * least {@link TUI_MIN_COLUMNS} columns. Caps `requestedShare` down to the
 * largest share that leaves PanCode >= 60 columns, or refuses when even the
 * minimum pane share would crush PanCode below 60 columns.
 */
export function fitAnchorRightShare(anchorWidth: number, requestedShare: number): AnchorRightSharePlan {
	const clamped = clampPaneShare(requestedShare);
	if (Math.floor(anchorWidth * (1 - clamped)) >= TUI_MIN_COLUMNS) {
		return { ok: true, share: clamped, capped: false };
	}
	const rawMax = (anchorWidth - TUI_MIN_COLUMNS) / anchorWidth;
	const maxShare = Math.floor(rawMax * 100) / 100;
	if (maxShare < MIN_PANE_SHARE || Math.floor(anchorWidth * (1 - maxShare)) < TUI_MIN_COLUMNS) {
		const kept = Math.floor(anchorWidth * (1 - MIN_PANE_SHARE));
		return { ok: false, kept, needed: TUI_MIN_COLUMNS - kept };
	}
	return { ok: true, share: maxShare, capped: true };
}

/**
 * Bound a split that fell back to stacking vertically under the right-hand dock
 * column so the dock keeps at least half its column height.
 */
export function fitDockColumnStackShare(requestedShare: number): { share: number; capped: boolean } {
	const clamped = clampPaneShare(requestedShare);
	const share = Math.min(clamped, DOCK_MAX_SHARE);
	return { share, capped: share < clamped };
}

type UtilityPanePlacement = { direction: "right" | "down"; targetPaneId: string } | { refused: string };

/**
 * Where a utility pane that opens beside the anchor goes. A plain split hands the new pane half the anchor's width, so
 * it splits the anchor to the right only when the anchor keeps at least {@link TUI_MIN_COLUMNS}. Otherwise it stacks
 * under the dock column, which leaves the anchor's width alone, and with no dock column it is refused before any split
 * reaches the wire, naming the columns it is short.
 */
export function planUtilityPlacement(
	anchor: { paneId: string; width: number },
	dockColumnPaneId: string | null,
	label: string,
): UtilityPanePlacement {
	const kept = Math.floor(anchor.width / 2);
	if (kept >= TUI_MIN_COLUMNS) return { direction: "right", targetPaneId: anchor.paneId };
	if (dockColumnPaneId !== null) return { direction: "down", targetPaneId: dockColumnPaneId };
	return {
		refused: `${label} needs ${TUI_MIN_COLUMNS - kept} more columns: opening it would leave PanCode ${kept} columns, and it keeps at least ${TUI_MIN_COLUMNS}.`,
	};
}

interface DockControllerOptions {
	client: MuxClient;
	anchorPaneId: string;
	log?: MuxLog;
	/**
	 * Leaves zoom on the anchor's tab. herdr refuses to move a pane into or out
	 * of a zoomed tab, and `pane.zoom off` focuses the pane it addresses, so it
	 * runs only after a move was refused for that reason, never ahead of one.
	 */
	leaveZoom?: () => Promise<void>;
	/** Ownership predicate so park/wake never targets or swaps a foreign pane. */
	isOwnedPane?: (paneId: string) => boolean;
	/** Canonical owned tab name for a tab id, so waking the last pane recreates its named tab. */
	tabNameFor?: (tabId: string) => string | null;
	/** True when `tabId` is PanCode's dedicated full-window files tab. */
	isManagedFilesTab?: (tabId: string) => boolean;
	/** Current live tab id for an owned tab name, so waking joins an existing logical tab instead of duplicating it. */
	liveTabIdForName?: (name: string) => string | null;
	/** Called when waking a pane recreates an owned named tab that closed when emptied. */
	onTabRecreated?: (tabId: string, workspaceId: string, name: string, managedFiles?: boolean) => void;
}

type DockWakeResult = {
	ref: MuxPaneRef;
	share?: number;
	capped?: boolean;
	capReason?: PanesShareCapReason;
	stacked?: boolean;
} | null;

export interface DockController {
	/** Live dock states, for status output. */
	states(): ReadonlyArray<DockState>;
	stateFor(slot: DockSlot): DockState | null;
	/** The pane of a visible dock that forms a column beside the anchor in `geometry`'s tab, or null. */
	columnPaneId(geometry: MuxTabGeometry): string | null;
	/**
	 * Splits the anchor for a dock and converges it to its cell floor. Returns
	 * the new pane, or null when the anchor is too small. Throws MuxError on
	 * wire failure; the contract's attempt wrapper owns that.
	 */
	open(
		slot: DockSlot,
		options?: {
			share?: number;
			cwd?: string;
			env?: Readonly<Record<string, string>>;
			/** Start the pane in the parking tab instead of beside the anchor, so boot never reshapes the layout. */
			hidden?: boolean;
			/** A higher floor than the slot's, kept for every later show. */
			minCells?: number;
			onRefused?: (reason: string) => void;
		},
	): Promise<MuxPaneRef | null>;
	/**
	 * Move a visible dock into the parking tab. The process keeps running. True
	 * when the dock is hidden afterwards (including when it already was); false
	 * when there is no such dock or the host declined.
	 */
	hide(slot: DockSlot): Promise<boolean>;
	/** Move a hidden dock back beside the anchor at its remembered share, without focusing it. */
	show(slot: DockSlot, options?: { onRefused?: (reason: string) => void }): Promise<MuxPaneRef | null>;
	/** Open a non-dock pane directly in the shared parking tab, never taking focus or altering layout. */
	openBackground(options?: {
		cwd?: string;
		env?: Readonly<Record<string, string>>;
		share?: number;
		/** When set, waking this parked pane recreates a dedicated tab with this name instead of splitting the anchor. */
		homeTabName?: string;
		/** True when this parked pane belongs to PanCode's dedicated full-window files tab. */
		managedFiles?: boolean;
	}): Promise<MuxPaneRef>;
	/** Park any owned pane (dock or named pane) into the shared parking tab with its process alive. */
	parkPane(paneId: string): Promise<MuxPaneRef | null>;
	/** Bring a parked pane back to its remembered tab, direction and share, without focusing it. */
	wakePane(paneId: string, options?: { onRefused?: (reason: string) => void }): Promise<DockWakeResult>;
	/** True while `paneId` waits in the parking tab, whether dock or named pane. */
	isParked(paneId: string): boolean;
	/** Set any owned pane's share of its split (or remembered share while parked), enforcing PanCode's 60-column floor. */
	resizePane(paneId: string, share: number): Promise<MuxResizePaneResult>;
	/** Update remembered home tab names when an owned tab is renamed while panes from it are parked. */
	noteTabRenamed(previousName: string, name: string): void;
	/** Logical owned tab names currently remembered by parked panes. */
	parkedTabNames(): ReadonlyArray<string>;
	/** Parked pane ids belonging to a logical owned tab (by live tab id or remembered tab name). */
	parkedPaneIdsForTab(tabId: string | null, tabName: string): ReadonlyArray<string>;
	/** Record an adopted pane (crash recovery) as this slot's dock. */
	adopt(slot: DockSlot, ref: MuxPaneRef, options?: { hidden?: boolean }): void;
	/** Feed a `layout.updated` push; user resizes become the new target. */
	noteLayoutUpdated(geometry: MuxTabGeometry): void;
	/** Feed a pane departure; a closed dock is a decision, not a fault. */
	notePaneGone(paneId: string): void;
	/** Feed a `pane.moved` id rewrite; the dock is followed to its new id. */
	notePaneMoved(previousPaneId: string, paneId: string, tabId: string): void;
	/** Pane ids of every live dock, for the contract's clean-exit sweep. */
	paneIds(): ReadonlyArray<string>;
	clear(): void;
}

interface ParkedPane {
	tabId: string;
	homeTabId: string;
	homeTabName: string | null;
	managedFiles?: boolean;
	/** Owned/anchor neighbor pane ids in preference order (sibling subtree first, then tab). */
	neighborPaneIds: string[];
	direction: "right" | "down";
	/** True when the pane was the second child (right/bottom); false when first (left/top). */
	paneIsSecond: boolean;
	share: number;
}

function collectParkedPaneIdsForTab(
	parkedByPane: ReadonlyMap<string, ParkedPane>,
	tabId: string | null,
	tabName: string,
): ReadonlyArray<string> {
	const lower = tabName.trim().toLowerCase();
	const ids: string[] = [];
	for (const [paneId, parked] of parkedByPane) {
		if (
			(tabId !== null && parked.homeTabId === tabId) ||
			(parked.homeTabName !== null && parked.homeTabName.toLowerCase() === lower)
		) {
			ids.push(paneId);
		}
	}
	return ids;
}

function collectParkedTabNames(parkedByPane: ReadonlyMap<string, ParkedPane>): ReadonlyArray<string> {
	const seen = new Set<string>();
	const names: string[] = [];
	for (const parked of parkedByPane.values()) {
		if (parked.homeTabName === null) continue;
		const lower = parked.homeTabName.toLowerCase();
		if (seen.has(lower)) continue;
		seen.add(lower);
		names.push(parked.homeTabName);
	}
	return names;
}

/**
 * Effective horizontal split width that scales PanCode's anchor pane when
 * resizing the split separating `anchorPaneId` from `paneId`. Returns null
 * when resizing does not change PanCode's column count.
 */
function anchorHorizontalResizeWidth(geometry: MuxTabGeometry, anchorPaneId: string, paneId: string): number | null {
	const anchor = geometry.panes.find((entry) => entry.paneId === anchorPaneId);
	const pane = geometry.panes.find((entry) => entry.paneId === paneId);
	if (!anchor || !pane) return null;
	let separating: MuxTabGeometry["splits"][number] | null = null;
	for (const split of geometry.splits) {
		if (!containsRect(split.rect, anchor.rect) || !containsRect(split.rect, pane.rect)) continue;
		if (!separating || split.rect.width * split.rect.height < separating.rect.width * separating.rect.height) {
			separating = split;
		}
	}
	if (separating?.direction !== "right") return null;
	const anchorIsFirst = anchor.rect.x < pane.rect.x;
	const currentAnchorSide = Math.max(
		1,
		Math.round(separating.rect.width * (anchorIsFirst ? separating.ratio : 1 - separating.ratio)),
	);
	const anchorFraction = Math.min(1, anchor.rect.width / currentAnchorSide);
	return Math.floor(separating.rect.width * anchorFraction);
}

async function fitHorizontalResize(
	client: MuxClient,
	anchorPaneId: string,
	paneId: string,
	share: number,
	subject: string,
): Promise<{ ok: true; share: number; capped: boolean } | { ok: false; reason: string }> {
	const geometry = await client.paneLayout(paneId);
	const effectiveWidth = anchorHorizontalResizeWidth(geometry, anchorPaneId, paneId);
	if (effectiveWidth === null) return { ok: true, share, capped: false };
	const fitted = fitAnchorRightShare(effectiveWidth, share);
	return fitted.ok
		? fitted
		: {
				ok: false,
				reason: `${subject} would leave PanCode ${fitted.kept} columns, and it keeps at least ${TUI_MIN_COLUMNS}.`,
			};
}

/** Resize an owned pane while enforcing PanCode's 60-column floor on any horizontal split beside the anchor. */
async function resizeOwnedPane(
	deps: {
		client: MuxClient;
		anchorPaneId: string;
		bySlot: ReadonlyMap<DockSlot, DockState>;
		parkedByPane: ReadonlyMap<string, ParkedPane>;
		slotForPane: (paneId: string) => DockSlot | null;
		applyShare: (state: DockState, share: number) => Promise<boolean>;
	},
	paneId: string,
	share: number,
): Promise<MuxResizePaneResult> {
	const { client, anchorPaneId, bySlot, parkedByPane, slotForPane, applyShare } = deps;
	const slot = slotForPane(paneId);
	if (slot !== null) {
		const state = bySlot.get(slot);
		if (!state) return { ok: false };
		const requested = clampPaneShare(share);
		const clamped = clampDockShare(requested);
		const dockCapped = clamped < requested;
		if (state.hidden) {
			state.targetShare = clamped;
			state.lastAppliedShare = clamped;
			return { ok: true, share: clamped, ...(dockCapped ? { capped: true, capReason: "dock-max" as const } : {}) };
		}
		let targetShare = clamped;
		let capReason: PanesShareCapReason | undefined = dockCapped ? "dock-max" : undefined;
		if (dockSpecWithFloor(slot, state.minCells).direction === "right") {
			const checked = await fitHorizontalResize(client, anchorPaneId, state.paneId, clamped, `resizing '${slot}'`);
			if (!checked.ok) return checked;
			targetShare = checked.share;
			if (checked.capped) capReason = "anchor-floor";
		}
		return (await applyShare(state, targetShare))
			? { ok: true, share: targetShare, ...(capReason !== undefined ? { capped: true, capReason } : {}) }
			: { ok: false };
	}
	const clamped = clampPaneShare(share);
	const parked = parkedByPane.get(paneId);
	if (parked) {
		parked.share = clamped;
		return { ok: true, share: clamped };
	}
	const tree = await client.layoutExport({ paneId });
	const found = findPaneParentSplit(tree.root, paneId);
	if (!found) return { ok: false };
	let targetShare = clamped;
	let capReason: PanesShareCapReason | undefined;
	if (found.direction === "right" && found.siblingPaneIds.includes(anchorPaneId)) {
		const checked = await fitHorizontalResize(client, anchorPaneId, paneId, clamped, "resizing");
		if (!checked.ok) return checked;
		targetShare = checked.share;
		if (checked.capped) capReason = "anchor-floor";
	}
	const ratio = found.paneIsSecond ? 1 - targetShare : targetShare;
	await client.layoutSetSplitRatio({ tabId: tree.tabId, path: found.path, ratio });
	return { ok: true, share: targetShare, ...(capReason !== undefined ? { capped: true, capReason } : {}) };
}

interface ParkedMoveDeps {
	client: MuxClient;
	anchorPaneId: string;
	isUsableTarget: (paneId: string) => boolean;
	dockColumnPaneId: (geometry: MuxTabGeometry) => string | null;
	move: (request: MuxPaneMoveRequest) => Promise<MuxPaneMoveResult>;
	resyncTab: (paneId?: string) => Promise<void>;
	liveTabIdForName?: (name: string) => string | null;
	onTabRecreated?: (tabId: string, workspaceId: string, name: string, managedFiles?: boolean) => void;
	parkedByPane: Map<string, ParkedPane>;
}

/** Restore one parked non-dock pane to its original neighbor, side, share and named tab without touching foreign panes. */
async function wakeParkedNamedPane(
	deps: ParkedMoveDeps,
	paneId: string,
	parked: ParkedPane,
	wakeOptions: { onRefused?: (reason: string) => void },
): Promise<DockWakeResult> {
	const { client, anchorPaneId, isUsableTarget, move, resyncTab, liveTabIdForName, onTabRecreated, parkedByPane } = deps;
	const anchorGeo = await client.paneLayout(anchorPaneId);
	const panes = await client.paneList(anchorGeo.workspaceId);
	// Resolve logical named tab against currently live owned tabs so waking joins a recreated or reused tab of that name.
	// The dedicated managed files tab always wakes as its own unsplit full-window tab and never joins an unrelated tab.
	const liveNamedTabId =
		parked.managedFiles === true
			? null
			: parked.homeTabName !== null
				? (liveTabIdForName?.(parked.homeTabName) ?? null)
				: null;
	const effectiveHomeTabId = parked.managedFiles === true ? "" : (liveNamedTabId ?? parked.homeTabId);
	const homeTabPanes = panes.filter((entry) => entry.tabId === effectiveHomeTabId && entry.paneId !== paneId);
	// If this was the last pane in a named owned tab and no live tab with that name exists, recreate it by name.
	if (homeTabPanes.length === 0 && parked.homeTabName !== null) {
		const moved = await move({
			paneId,
			destination: { type: "new_tab", label: parked.homeTabName, workspaceId: anchorGeo.workspaceId },
		});
		if (!moved.changed) {
			wakeOptions.onRefused?.(`could not recreate tab '${parked.homeTabName}' to wake pane`);
			return null;
		}
		parkedByPane.delete(paneId);
		onTabRecreated?.(moved.pane.tabId, moved.pane.workspaceId, parked.homeTabName, parked.managedFiles === true);
		if (parked.managedFiles !== true) {
			// Point any other parked panes from the same logical tab at this recreated tab id.
			const targetLower = parked.homeTabName.toLowerCase();
			for (const other of parkedByPane.values()) {
				if (other.managedFiles === true) continue;
				if (other.homeTabName?.toLowerCase() === targetLower) other.homeTabId = moved.pane.tabId;
			}
		}
		await resyncTab(moved.pane.paneId);
		return { ref: moved.pane };
	}
	let destTabId = effectiveHomeTabId;
	let targetPaneId: string | null = null;
	if (homeTabPanes.length > 0) {
		const liveHomeIds = new Set(homeTabPanes.map((entry) => entry.paneId));
		targetPaneId =
			parked.neighborPaneIds.find((id) => liveHomeIds.has(id) && isUsableTarget(id)) ??
			homeTabPanes.find((entry) => isUsableTarget(entry.paneId))?.paneId ??
			null;
		if (targetPaneId === null) {
			wakeOptions.onRefused?.(
				`cannot wake pane into ${parked.homeTabName ? `tab '${parked.homeTabName}'` : "its tab"}: it contains only panes PanCode did not open`,
			);
			return null;
		}
	} else {
		destTabId = anchorGeo.tabId;
		targetPaneId = anchorPaneId;
	}
	let splitDirection: "right" | "down" = parked.direction;
	let appliedShare = parked.share;
	let capped = false;
	let capReason: PanesShareCapReason | undefined;
	let stackedUnderDock = false;
	let swappedSide = !parked.paneIsSecond;
	// Protect PanCode's 60-column floor whenever waking horizontally beside PanCode's own anchor pane.
	if (targetPaneId === anchorPaneId && splitDirection === "right") {
		const anchorRect = anchorGeo.panes.find((entry) => entry.paneId === anchorPaneId)?.rect;
		if (anchorRect) {
			const fitted = fitAnchorRightShare(anchorRect.width, parked.share);
			if (fitted.ok) {
				appliedShare = fitted.share;
				capped = fitted.capped;
				if (capped) capReason = "anchor-floor";
			} else {
				const dockCol = deps.dockColumnPaneId(anchorGeo);
				if (dockCol !== null) {
					splitDirection = "down";
					targetPaneId = dockCol;
					swappedSide = false;
					stackedUnderDock = true;
					const stacked = fitDockColumnStackShare(parked.share);
					appliedShare = stacked.share;
					capped = stacked.capped;
					if (capped) capReason = "dock-column";
				} else {
					wakeOptions.onRefused?.(
						`waking the pane needs ${fitted.needed} more columns: it would leave PanCode ${fitted.kept} columns, and it keeps at least ${TUI_MIN_COLUMNS}.`,
					);
					return null;
				}
			}
		}
	}
	const moved = await move({
		paneId,
		destination: {
			type: "tab",
			tabId: destTabId,
			split: splitDirection,
			targetPaneId,
			ratio: 1 - appliedShare,
		},
	});
	if (!moved.changed && moved.reason !== "same_tab") {
		wakeOptions.onRefused?.("the pane host declined to wake the pane");
		return null;
	}
	parkedByPane.delete(paneId);
	if (swappedSide) {
		const swapped = await client.paneSwap({ sourcePaneId: moved.pane.paneId, targetPaneId });
		if (swapped.changed) {
			const afterTree = await client.layoutExport({ paneId: moved.pane.paneId });
			const split = findPaneParentSplit(afterTree.root, moved.pane.paneId);
			if (split) {
				await client.layoutSetSplitRatio({
					tabId: afterTree.tabId,
					path: split.path,
					ratio: split.paneIsSecond ? 1 - appliedShare : appliedShare,
				});
			}
		}
	}
	await resyncTab(targetPaneId);
	return {
		ref: moved.pane,
		share: appliedShare,
		...(capped ? { capped: true, ...(capReason !== undefined ? { capReason } : {}) } : {}),
		...(stackedUnderDock ? { stacked: true } : {}),
	};
}

/** Capture live split context and move one non-dock pane into the shared parking tab without recording foreign neighbors. */
async function parkNonDockPane(
	deps: {
		client: MuxClient;
		isUsableTarget: (paneId: string) => boolean;
		tabNameFor?: (tabId: string) => string | null;
		isManagedFilesTab?: (tabId: string) => boolean;
		moveToParkingTab: (paneId: string) => Promise<MuxPaneMoveResult>;
		resyncTab: (paneId?: string) => Promise<void>;
		parkedByPane: Map<string, ParkedPane>;
	},
	paneId: string,
): Promise<MuxPaneRef | null> {
	const tree = await deps.client.layoutExport({ paneId });
	const parent = findPaneParentSplit(tree.root, paneId);
	const direction = parent?.direction ?? "right";
	const paneIsSecond = parent?.paneIsSecond ?? true;
	const share = parent ? clampPaneShare(parent.paneIsSecond ? 1 - parent.ratio : parent.ratio) : 0.5;
	const allTabIds = collectLayoutPaneIds(tree.root);
	const neighborSet = new Set<string>();
	const neighborPaneIds: string[] = [];
	for (const candidate of [...(parent?.siblingPaneIds ?? []), ...allTabIds]) {
		if (candidate === paneId || neighborSet.has(candidate) || !deps.isUsableTarget(candidate)) continue;
		neighborSet.add(candidate);
		neighborPaneIds.push(candidate);
	}
	const homeTabName = deps.tabNameFor?.(tree.tabId) ?? null;
	const managedFiles = deps.isManagedFilesTab?.(tree.tabId) === true;
	const moved = await deps.moveToParkingTab(paneId);
	if (!moved.changed) return null;
	deps.parkedByPane.set(moved.pane.paneId, {
		tabId: moved.pane.tabId,
		homeTabId: tree.tabId,
		homeTabName,
		...(managedFiles ? { managedFiles: true } : {}),
		neighborPaneIds,
		direction,
		paneIsSecond,
		share,
	});
	const sibling = neighborPaneIds[0];
	if (sibling) await deps.resyncTab(sibling);
	return moved.pane;
}

export function createDockController(options: DockControllerOptions): DockController {
	const { client, anchorPaneId } = options;
	const log = options.log ?? ((): void => undefined);
	const isUsableTarget = (paneId: string): boolean => paneId === anchorPaneId || (options.isOwnedPane?.(paneId) ?? true);
	const bySlot = new Map<DockSlot, DockState>();
	const parkedByPane = new Map<string, ParkedPane>();

	/**
	 * Re-derives the split path from a fresh export and applies a ratio for the
	 * dock's share. The path is never cached: user splits and moves invalidate
	 * it silently, and one export per resize is cheap.
	 */
	const applyShare = async (state: DockState, share: number): Promise<boolean> => {
		const tree = await client.layoutExport({ tabId: state.tabId });
		const derived = deriveSplitPath(tree.root, anchorPaneId, state.paneId);
		if (!derived) {
			log("debug", `mux ${state.slot} dock split path is gone from ${state.tabId}; leaving layout alone`);
			return false;
		}
		// After a user move the separating split can run the other axis, and the
		// share would then set a height where minCells measures columns. Wrong-axis
		// geometry is declined, not silently applied.
		if (derived.direction !== DOCK_SPECS[state.slot].direction) {
			log("debug", `mux ${state.slot} dock split runs ${derived.direction}; declining the wrong-axis resize`);
			return false;
		}
		const ratio = derived.dockIsSecond ? ratioForDockShare(share) : share;
		await client.layoutSetSplitRatio({ tabId: state.tabId, path: derived.path, ratio });
		state.targetShare = share;
		state.lastAppliedShare = share;
		return true;
	};

	/**
	 * Everything that can create the parking tab runs in turn. Two docks born or
	 * hidden at once would each find no parking tab and make their own, and the
	 * operator would see one "pancode parked" tab per dock.
	 */
	let parkingQueue: Promise<unknown> = Promise.resolve();
	const withParkingTab = <T>(task: () => Promise<T>): Promise<T> => {
		const run = parkingQueue.then(task, task);
		parkingQueue = run.then(
			() => undefined,
			() => undefined,
		);
		return run;
	};

	/** One `pane.move`, retried once after leaving zoom when herdr refuses a zoomed tab. */
	const move = async (request: MuxPaneMoveRequest): Promise<MuxPaneMoveResult> => {
		const first = await client.paneMove(request);
		if (first.changed || first.reason !== "zoomed_tab" || !options.leaveZoom) return first;
		await options.leaveZoom();
		return client.paneMove(request);
	};

	/**
	 * herdr lays the anchor's tab out again after a `pane.move` but does not resize the panes' terminals, so PanCode kept
	 * drawing at the width it had beside the dock after the dock left (bt-11). A zero-amount resize of the anchor makes
	 * herdr send each pane in the tab its size without moving any edge or focus. Best effort: a host without
	 * `pane.resize` leaves the old width, never a failed hide or show.
	 */
	const resyncTab = async (paneId: string = anchorPaneId): Promise<void> => {
		try {
			await client.paneResize({ paneId, direction: "right", amount: 0 });
		} catch (error) {
			log("debug", `mux tab resync after a move failed: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	/** Any hidden dock or parked pane marks the shared parking tab; it disappears when emptied. */
	const parkingAnchor = (): { paneId: string; tabId: string } | null => {
		for (const state of bySlot.values()) {
			if (state.hidden) return { paneId: state.paneId, tabId: state.tabId };
		}
		for (const [paneId, parked] of parkedByPane) {
			return { paneId, tabId: parked.tabId };
		}
		return null;
	};

	const slotForPane = (paneId: string): DockSlot | null => {
		for (const [slot, state] of bySlot) {
			if (state.paneId === paneId) return slot;
		}
		return null;
	};

	const spawnInParkingTab = async (
		workspaceId: string,
		spawn: { cwd?: string; env?: Readonly<Record<string, string>> },
	): Promise<MuxPane> => {
		const createParkingTab = async (): Promise<MuxPane> =>
			(await client.tabCreate({ workspaceId, label: PARKING_TAB_LABEL, focus: false, ...spawn })).rootPane;
		const parking = parkingAnchor();
		if (parking) {
			try {
				return await client.paneSplit({ direction: "down", targetPaneId: parking.paneId, focus: false, ...spawn });
			} catch (error) {
				if (!(error instanceof MuxError && error.kind === "not_found")) throw error;
				return await createParkingTab();
			}
		}
		return await createParkingTab();
	};

	/**
	 * A fresh dock born hidden: its pane is created in the parking tab, so the
	 * anchor is never split and PanCode's own pane never resizes at boot.
	 */
	const openParked = (
		slot: DockSlot,
		spec: DockSpec,
		workspaceId: string,
		openOptions: { share?: number; cwd?: string; env?: Readonly<Record<string, string>>; minCells?: number },
	): Promise<MuxPaneRef | null> =>
		withParkingTab(async () => {
			const spawn = {
				...(openOptions.cwd !== undefined ? { cwd: openOptions.cwd } : {}),
				...(openOptions.env ? { env: openOptions.env } : {}),
			};
			const pane = await spawnInParkingTab(workspaceId, spawn);
			const share = clampDockShare(openOptions.share ?? spec.defaultShare);
			bySlot.set(slot, {
				slot,
				paneId: pane.paneId,
				tabId: pane.tabId,
				targetShare: share,
				lastAppliedShare: share,
				hidden: true,
				...(spec.minCells !== DOCK_SPECS[slot].minCells ? { minCells: spec.minCells } : {}),
			});
			return { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
		});

	/**
	 * Ratio-at-split lands on the anchor's old rect; prior splits or a resize
	 * since the read can leave the dock under its floor. One converge pass fixes
	 * it; failure to converge is not failure to place.
	 */
	const converge = async (state: DockState, spec: DockSpec): Promise<void> => {
		try {
			const after = await client.paneLayout(anchorPaneId);
			const dockRect = after.panes.find((entry) => entry.paneId === state.paneId)?.rect;
			if (dockRect && axisCells(dockRect, spec) < spec.minCells) {
				const anchorAfter = after.panes.find((entry) => entry.paneId === anchorPaneId)?.rect;
				const total = anchorAfter ? axisCells(anchorAfter, spec) + axisCells(dockRect, spec) : 0;
				if (total > 0) await applyShare(state, Math.min(DOCK_MAX_SHARE, spec.minCells / total));
			}
		} catch (error) {
			log("debug", `mux ${state.slot} dock converge skipped: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	const moveToParkingTab = async (paneId: string): Promise<MuxPaneMoveResult> => {
		const parking = parkingAnchor();
		let moved: MuxPaneMoveResult | null = null;
		if (parking) {
			try {
				moved = await move({
					paneId,
					destination: { type: "tab", tabId: parking.tabId, split: "down" },
				});
			} catch (error) {
				if (!(error instanceof MuxError && error.kind === "not_found")) throw error;
			}
		}
		return moved ?? move({ paneId, destination: { type: "new_tab", label: PARKING_TAB_LABEL } });
	};

	const hideNow = async (slot: DockSlot): Promise<boolean> => {
		const state = bySlot.get(slot);
		if (!state) return false;
		if (state.hidden) return true;
		const moved = await moveToParkingTab(state.paneId);
		if (!moved.changed) {
			log("debug", `mux ${slot} dock was not hidden: ${moved.reason ?? "the pane host declined the move"}`);
			return false;
		}
		state.paneId = moved.pane.paneId;
		state.tabId = moved.pane.tabId;
		state.hidden = true;
		await resyncTab();
		return true;
	};

	return {
		states(): ReadonlyArray<DockState> {
			return [...bySlot.values()].map((state) => ({ ...state }));
		},

		stateFor(slot: DockSlot): DockState | null {
			const state = bySlot.get(slot);
			return state ? { ...state } : null;
		},

		columnPaneId(geometry: MuxTabGeometry): string | null {
			for (const state of bySlot.values()) {
				if (state.hidden || DOCK_SPECS[state.slot].direction !== "right") continue;
				if (geometry.panes.some((pane) => pane.paneId === state.paneId)) return state.paneId;
			}
			return null;
		},

		async open(slot, openOptions = {}): Promise<MuxPaneRef | null> {
			const existing = bySlot.get(slot);
			if (existing) {
				return { paneId: existing.paneId, tabId: existing.tabId, workspaceId: "" };
			}
			const spec = dockSpecWithFloor(slot, openOptions.minCells);
			const geometry = await client.paneLayout(anchorPaneId);
			if (openOptions.hidden) return openParked(slot, spec, geometry.workspaceId, openOptions);
			const anchorRect = geometry.panes.find((pane) => pane.paneId === anchorPaneId)?.rect;
			if (!anchorRect) {
				openOptions.onRefused?.("could not read the current pane layout; check /panes before trying again");
				log("debug", `mux ${slot} dock open found no anchor rect for ${anchorPaneId}`);
				return null;
			}
			const plan = planDockOpen(anchorRect, spec, openOptions.share);
			if ("refused" in plan) {
				openOptions.onRefused?.(`${plan.refused}; ${dockRefusalRemedy(spec)}`);
				log("info", `mux ${slot} dock refused: ${plan.refused}`);
				return null;
			}
			const pane = await client.paneSplit({
				direction: plan.direction,
				targetPaneId: anchorPaneId,
				ratio: plan.ratio,
				focus: false,
				...(openOptions.cwd !== undefined ? { cwd: openOptions.cwd } : {}),
				...(openOptions.env ? { env: openOptions.env } : {}),
			});
			const state: DockState = {
				slot,
				paneId: pane.paneId,
				tabId: pane.tabId,
				targetShare: plan.share,
				lastAppliedShare: plan.share,
				hidden: false,
				...(spec.minCells !== DOCK_SPECS[slot].minCells ? { minCells: spec.minCells } : {}),
			};
			bySlot.set(slot, state);
			await converge(state, spec);
			return { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
		},

		hide(slot): Promise<boolean> {
			return withParkingTab(() => hideNow(slot));
		},

		async show(slot, showOptions = {}): Promise<MuxPaneRef | null> {
			const state = bySlot.get(slot);
			if (!state) return null;
			if (!state.hidden) return { paneId: state.paneId, tabId: state.tabId, workspaceId: "" };
			const spec = dockSpecWithFloor(slot, state.minCells);
			const geometry = await client.paneLayout(anchorPaneId);
			const anchorRect = geometry.panes.find((pane) => pane.paneId === anchorPaneId)?.rect;
			if (!anchorRect) {
				showOptions.onRefused?.("could not read the current pane layout; check /panes before trying again");
				return null;
			}
			// The remembered share, not the default: a drag made before the dock was
			// hidden is the operator's decision and survives the round trip.
			const plan = planDockOpen(anchorRect, spec, state.targetShare);
			if ("refused" in plan) {
				showOptions.onRefused?.(`${plan.refused}; ${dockRefusalRemedy(spec)}`);
				log("info", `mux ${slot} dock stays hidden: ${plan.refused}`);
				return null;
			}
			const moved = await move({
				paneId: state.paneId,
				destination: {
					type: "tab",
					tabId: geometry.tabId,
					split: plan.direction,
					targetPaneId: anchorPaneId,
					ratio: plan.ratio,
				},
			});
			if (!moved.changed && moved.reason !== "same_tab") {
				log("debug", `mux ${slot} dock show declined: ${moved.reason ?? "no reason given"}`);
				showOptions.onRefused?.(
					moved.reason === "zoomed_tab"
						? `cannot show the ${slot} dock while the current tab is zoomed; unzoom it and try again`
						: `the pane host could not move the ${slot} dock into the layout`,
				);
				return null;
			}
			state.paneId = moved.pane.paneId;
			state.tabId = moved.pane.tabId;
			state.hidden = false;
			state.lastAppliedShare = plan.share;
			await converge(state, spec);
			await resyncTab();
			return { paneId: moved.pane.paneId, tabId: moved.pane.tabId, workspaceId: moved.pane.workspaceId };
		},

		openBackground(openOptions = {}): Promise<MuxPaneRef> {
			return withParkingTab(async () => {
				const geometry = await client.paneLayout(anchorPaneId);
				const spawn = {
					...(openOptions.cwd !== undefined ? { cwd: openOptions.cwd } : {}),
					...(openOptions.env ? { env: openOptions.env } : {}),
				};
				const pane = await spawnInParkingTab(geometry.workspaceId, spawn);
				parkedByPane.set(pane.paneId, {
					tabId: pane.tabId,
					homeTabId: openOptions.homeTabName !== undefined ? "" : geometry.tabId,
					homeTabName: openOptions.homeTabName ?? null,
					...(openOptions.managedFiles ? { managedFiles: true } : {}),
					neighborPaneIds: [anchorPaneId],
					direction: "right",
					paneIsSecond: true,
					share: clampPaneShare(openOptions.share ?? 0.5),
				});
				return { paneId: pane.paneId, tabId: pane.tabId, workspaceId: pane.workspaceId };
			});
		},

		parkPane(paneId: string): Promise<MuxPaneRef | null> {
			const slot = slotForPane(paneId);
			if (slot !== null) {
				return withParkingTab(async () => {
					const ok = await hideNow(slot);
					const after = bySlot.get(slot);
					return ok && after ? { paneId: after.paneId, tabId: after.tabId, workspaceId: "" } : null;
				});
			}
			const already = parkedByPane.get(paneId);
			if (already) return Promise.resolve({ paneId, tabId: already.tabId, workspaceId: "" });
			return withParkingTab(() =>
				parkNonDockPane(
					{
						client,
						isUsableTarget,
						...(options.tabNameFor ? { tabNameFor: options.tabNameFor } : {}),
						...(options.isManagedFilesTab ? { isManagedFilesTab: options.isManagedFilesTab } : {}),
						moveToParkingTab,
						resyncTab,
						parkedByPane,
					},
					paneId,
				),
			);
		},

		async wakePane(paneId: string, wakeOptions = {}): Promise<DockWakeResult> {
			const slot = slotForPane(paneId);
			if (slot !== null) {
				const ref = await this.show(slot, wakeOptions);
				return ref === null ? null : { ref };
			}
			const parked = parkedByPane.get(paneId);
			if (!parked) return null;
			return await wakeParkedNamedPane(
				{
					client,
					anchorPaneId,
					isUsableTarget,
					dockColumnPaneId: (geometry) => this.columnPaneId(geometry),
					move,
					resyncTab,
					...(options.liveTabIdForName ? { liveTabIdForName: options.liveTabIdForName } : {}),
					...(options.onTabRecreated ? { onTabRecreated: options.onTabRecreated } : {}),
					parkedByPane,
				},
				paneId,
				parked,
				wakeOptions,
			);
		},

		isParked(paneId: string): boolean {
			const slot = slotForPane(paneId);
			if (slot !== null) return bySlot.get(slot)?.hidden === true;
			return parkedByPane.has(paneId);
		},

		resizePane(paneId: string, share: number): Promise<MuxResizePaneResult> {
			return resizeOwnedPane({ client, anchorPaneId, bySlot, parkedByPane, slotForPane, applyShare }, paneId, share);
		},

		noteTabRenamed(previousName: string, name: string): void {
			// Parking the last pane may already have retired the original host tab id.
			const previous = previousName.toLowerCase();
			for (const parked of parkedByPane.values()) {
				if (parked.managedFiles === true) continue;
				if (parked.homeTabName?.toLowerCase() === previous) parked.homeTabName = name;
			}
		},

		parkedTabNames(): ReadonlyArray<string> {
			return collectParkedTabNames(parkedByPane);
		},

		parkedPaneIdsForTab(tabId: string | null, tabName: string): ReadonlyArray<string> {
			return collectParkedPaneIdsForTab(parkedByPane, tabId, tabName);
		},

		adopt(slot: DockSlot, ref: MuxPaneRef, adoptOptions = {}): void {
			const spec = DOCK_SPECS[slot];
			bySlot.set(slot, {
				slot,
				paneId: ref.paneId,
				tabId: ref.tabId,
				// The surviving pane's actual share is adopted lazily by the next
				// layout observation; until then the default is the best guess.
				targetShare: spec.defaultShare,
				lastAppliedShare: spec.defaultShare,
				hidden: adoptOptions.hidden === true,
			});
		},

		noteLayoutUpdated(geometry: MuxTabGeometry): void {
			for (const state of bySlot.values()) {
				if (state.tabId !== geometry.tabId) continue;
				const observed = observedDockShare(geometry, DOCK_SPECS[state.slot], anchorPaneId, state.paneId);
				if (observed === null) continue;
				if (Math.abs(observed - state.targetShare) <= SHARE_EPSILON) continue;
				if (Math.abs(observed - state.lastAppliedShare) <= SHARE_EPSILON) continue;
				// The user dragged the divider. Their ratio is the target now, and a
				// later terminal resize must not fight them back to the old one.
				log("debug", `mux ${state.slot} dock resized by the user to ${(observed * 100).toFixed(0)}%`);
				state.targetShare = observed;
				state.lastAppliedShare = observed;
			}
		},

		notePaneGone(paneId: string): void {
			for (const [slot, state] of bySlot) {
				if (state.paneId === paneId) bySlot.delete(slot);
			}
			parkedByPane.delete(paneId);
			for (const parked of parkedByPane.values()) {
				const idx = parked.neighborPaneIds.indexOf(paneId);
				if (idx >= 0) parked.neighborPaneIds.splice(idx, 1);
			}
		},

		notePaneMoved(previousPaneId: string, paneId: string, tabId: string): void {
			for (const state of bySlot.values()) {
				if (state.paneId !== previousPaneId) continue;
				state.paneId = paneId;
				// A hidden dock that lands anywhere but its parking tab was put back by
				// the operator; our own show/hide already wrote the tab it moved to.
				if (state.hidden && tabId !== state.tabId) state.hidden = false;
				state.tabId = tabId;
			}
			const parked = parkedByPane.get(previousPaneId);
			if (parked) {
				parkedByPane.delete(previousPaneId);
				// A parked pane moved out of the parking tab by the user is no longer parked.
				if (tabId === parked.tabId) parkedByPane.set(paneId, { ...parked, tabId });
			}
			for (const other of parkedByPane.values()) {
				const idx = other.neighborPaneIds.indexOf(previousPaneId);
				if (idx >= 0) other.neighborPaneIds[idx] = paneId;
			}
		},

		paneIds(): ReadonlyArray<string> {
			return [...bySlot.values()].map((state) => state.paneId);
		},

		clear(): void {
			bySlot.clear();
			parkedByPane.clear();
		},
	};
}
