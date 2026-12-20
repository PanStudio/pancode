// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Watch-confirmed window mutations and arrangement operations for {@link createTerminalHost}.
 *
 * Kept separate from `terminal-host.ts` so `createTerminalHost` stays well under the 500-line limit while every
 * mutating host method, old and new, shares one confirmation loop over `watch-window-2` / `watch-window` batches.
 */
import { unknownPantermRequest } from "../lib/panterm/control.js";
import type {
	PantermControlErrorKind,
	PantermControlResult,
	PantermFloatOrder,
	PantermFloatRect,
	PantermLayoutNode,
	PantermPlacement,
	PantermTabGrouping,
	PantermTabLayout,
	PantermTabMoveHow,
	PantermTabStyle,
} from "../lib/panterm/control-types.js";
import type { TerminalEntry, TerminalRegistry, TerminalSnapshot } from "../tools/terminal-registry.js";
import type {
	PantermClient,
	TerminalFailure,
	TerminalHost,
	TerminalMutationResult,
	TerminalResult,
} from "./terminal-host.js";

interface ArrangeHostContext {
	local(): Promise<TerminalResult<{ readonly client: PantermClient }>>;
	readonly registry: TerminalRegistry;
	currentSnapshot(): TerminalResult<{ readonly snapshot: TerminalSnapshot }>;
	snapshot(): Promise<TerminalResult<{ readonly snapshot: TerminalSnapshot }>>;
	legacy(): boolean;
	onBatch(listener: () => void): () => void;
	readonly disposeSignal: AbortSignal;
}

const DEFAULT_CONFIRM_MS = 5_000;
const EMPTY_TITLE_WAIT_MS = 500;

function failure(kind: PantermControlErrorKind, error: string): TerminalFailure {
	return { ok: false, kind, error };
}

function unsupported(action: string, mux?: PantermClient["mux"]): TerminalFailure {
	return mux !== undefined
		? failure("refused", `this window does not support ${action} on ${mux}`)
		: failure("refused", `this window does not support ${action}; a newer PanCode window does`);
}

function unconfirmed(action: string): TerminalFailure {
	return failure("failed", `the window accepted ${action} but did not confirm it; list shows the current state`);
}

function mapVerbError(action: string, result: TerminalFailure, mux?: PantermClient["mux"]): TerminalFailure {
	return unknownPantermRequest(result) ? unsupported(action, mux) : result;
}

function paneOf(entry: TerminalEntry): TerminalResult<{ readonly paneId: string }> {
	return entry.paneId !== null
		? { ok: true, paneId: entry.paneId }
		: failure("refused", `'${entry.name}' is a tab of several panes; name one of its panes`);
}

function rectEqual(a: PantermFloatRect | undefined, b: PantermFloatRect): boolean {
	return a !== undefined && a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function collectTileShares(
	node: PantermLayoutNode,
	expectedShare: number | null,
	out: Map<string, number | null>,
): void {
	if ("pane" in node) {
		out.set(node.pane, expectedShare);
		return;
	}
	collectTileShares(node.first, 1000 - node.ratio, out);
	collectTileShares(node.second, node.ratio, out);
}

function layoutMatches(registry: TerminalRegistry, layout: PantermTabLayout): boolean {
	for (let index = 0; index < layout.floats.length; index += 1) {
		const float = layout.floats[index];
		if (!float) continue;
		const surface = registry.surface(float.pane);
		if (
			surface?.place !== "float" ||
			surface.z !== index + 1 ||
			surface.zoomed === true ||
			!rectEqual(surface.floatRect, float.rect)
		)
			return false;
	}
	const shares = new Map<string, number | null>();
	collectTileShares(layout.tiles, null, shares);
	for (const [paneId, expectedShare] of shares) {
		const surface = registry.surface(paneId);
		if (surface?.place !== "tile" || surface.z !== 0) return false;
		if (surface.zoomed !== (layout.zoomed === paneId)) return false;
		if (expectedShare !== null) {
			if (surface.share === undefined || Math.abs(surface.share - expectedShare) > 1) return false;
		}
	}
	return true;
}

type ArrangeMethods = Pick<
	TerminalHost,
	| "move"
	| "focus"
	| "hide"
	| "show"
	| "title"
	| "resize"
	| "reorder"
	| "group"
	| "fold"
	| "style"
	| "stack"
	| "zoom"
	| "label"
	| "swap"
	| "nextWaiting"
	| "readLayout"
	| "applyLayout"
>;

interface ArrangeOps {
	readonly confirm: (predicate: () => boolean, ms?: number) => Promise<boolean>;
	readonly methods: ArrangeMethods;
}

export function createArrangeOps(ctx: ArrangeHostContext): ArrangeOps {
	const { registry, disposeSignal } = ctx;

	const confirm = (predicate: () => boolean, ms = DEFAULT_CONFIRM_MS): Promise<boolean> =>
		new Promise((resolve) => {
			if (disposeSignal.aborted) return resolve(false);
			if (predicate()) return resolve(true);
			let done = false;
			const finish = (matched: boolean): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				stop();
				disposeSignal.removeEventListener("abort", onAbort);
				resolve(matched);
			};
			const onAbort = (): void => finish(false);
			const check = (): void => {
				if (disposeSignal.aborted) finish(false);
				else if (predicate()) finish(true);
			};
			const stop = ctx.onBatch(check);
			const timer = setTimeout(() => finish(false), ms);
			disposeSignal.addEventListener("abort", onAbort, { once: true });
			check();
		});

	const waitNextBatch = (ms = EMPTY_TITLE_WAIT_MS): Promise<void> =>
		new Promise((resolve) => {
			if (disposeSignal.aborted) return resolve();
			let done = false;
			const finish = (): void => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				stop();
				disposeSignal.removeEventListener("abort", finish);
				resolve();
			};
			const stop = ctx.onBatch(finish);
			const timer = setTimeout(finish, ms);
			disposeSignal.addEventListener("abort", finish, { once: true });
		});

	const finishConfirmed = async (
		action: string,
		predicate: () => boolean,
	): Promise<TerminalResult<TerminalMutationResult>> => {
		if (!(await confirm(predicate))) return unconfirmed(action);
		return ctx.currentSnapshot();
	};

	const requireModernLocal = async (action: string): Promise<TerminalResult<{ readonly client: PantermClient }>> => {
		const listed = await ctx.snapshot();
		if (!listed.ok) return listed;
		const bound = await ctx.local();
		if (!bound.ok) return bound;
		if (ctx.legacy()) return unsupported(action, bound.client.mux);
		return bound;
	};

	const onTab = async (
		entry: TerminalEntry,
		verb: "title" | "hide" | "show",
		call: (client: PantermClient) => Promise<PantermControlResult>,
		predicate: () => boolean,
		emptyTitle = false,
	): Promise<TerminalResult<TerminalMutationResult>> => {
		if (entry.kind !== "tab")
			return failure(
				"refused",
				`'${entry.name}' is a pane; only a tab ${verb === "title" ? "has a title" : "is hidden or shown"}`,
			);
		const bound = await ctx.local();
		if (!bound.ok) return bound;
		const mux = bound.client.mux;
		const result = await call(bound.client);
		if (!result.ok) return mapVerbError(verb, result, mux);
		if (ctx.legacy()) {
			if (verb !== "title") registry.apply({ type: verb === "hide" ? "hidden" : "shown", id: entry.id });
			const refreshed = await ctx.snapshot();
			if (!refreshed.ok) return refreshed;
			if (mux !== undefined && !(emptyTitle && verb === "title") && !predicate()) return unconfirmed(verb);
			return refreshed;
		}
		if (emptyTitle) {
			await waitNextBatch();
			return ctx.currentSnapshot();
		}
		return await finishConfirmed(verb, predicate);
	};

	return {
		confirm,
		methods: {
			async move(entry: TerminalEntry, placement: PantermPlacement): Promise<TerminalResult<TerminalMutationResult>> {
				const pane = paneOf(entry);
				if (!pane.ok) return pane;
				if (placement.where === "parked" && (entry.self || entry.reportedKind === "panos" || entry.launch === "panos"))
					return failure("refused", "a PanCode session cannot be hidden");
				const bound = await ctx.local();
				if (!bound.ok) return bound;
				if (!bound.client.place || ctx.legacy()) {
					return bound.client.mux !== undefined
						? unsupported("move", bound.client.mux)
						: failure("refused", "this window does not support moving panes");
				}
				const moved = await bound.client.place({ ...placement, source: pane.paneId, focus: false });
				if (!moved.ok) return mapVerbError("move", moved, bound.client.mux);
				const place = placement.where === "parked" || placement.where === "float" ? placement.where : "tile";
				const extended = registry.extended;
				const ok = await confirm(() => {
					const surface = registry.surface(pane.paneId);
					if (!surface || surface.tabId !== moved.tabId || surface.place !== place) return false;
					if (placement.where === "float" && extended) return rectEqual(surface.floatRect, placement.rect);
					return true;
				});
				if (!ok) return unconfirmed("move");
				const snap = ctx.currentSnapshot();
				if (!snap.ok) return snap;
				return placement.where === "float" && !extended ? { ...snap, confirmed: false as const } : snap;
			},

			async focus(entry: TerminalEntry): Promise<TerminalResult<TerminalMutationResult>> {
				const bound = await ctx.local();
				if (!bound.ok) return bound;
				const targetId = entry.paneId ?? entry.id;
				const result = await bound.client.focus(targetId);
				if (!result.ok) return result;
				const matchesFocus = (): boolean => {
					const tab = registry.surface(entry.tabId);
					if (tab?.focused !== true) return false;
					const pane = registry.surface(targetId);
					return pane?.focused === true;
				};
				if (ctx.legacy()) {
					const refreshed = await ctx.snapshot();
					if (!refreshed.ok) return refreshed;
					if (bound.client.mux !== undefined && !matchesFocus()) return unconfirmed("focus");
					return refreshed;
				}
				return await finishConfirmed("focus", matchesFocus);
			},

			hide: (entry) =>
				onTab(
					entry,
					"hide",
					(client) => client.hide(entry.id),
					() => registry.surface(entry.id)?.hidden === true,
				),

			show: (entry) =>
				onTab(
					entry,
					"show",
					(client) => client.show(entry.id),
					() => {
						const surface =
							registry.surface(entry.id) ?? (entry.paneId !== null ? registry.surface(entry.paneId) : undefined);
						return surface !== undefined && surface.hidden !== true;
					},
				),

			title: (entry, text) =>
				onTab(
					entry,
					"title",
					(client) => client.title(entry.id, text),
					() => registry.surface(entry.id)?.title === text,
					text.length === 0,
				),

			async resize(entry: TerminalEntry, ratio: number): Promise<TerminalResult<TerminalMutationResult>> {
				const pane = paneOf(entry);
				if (!pane.ok) return pane;
				const bound = await ctx.local();
				if (!bound.ok) return bound;
				const result = await bound.client.resize(pane.paneId, ratio);
				if (!result.ok) return result;
				if (ctx.legacy()) {
					const refreshed = await ctx.snapshot();
					if (!refreshed.ok) return refreshed;
					if (bound.client.mux !== undefined) {
						const share = registry.surface(pane.paneId)?.share;
						const wanted = Math.round(ratio * 1000);
						if (share === undefined || Math.abs(share - wanted) > 20) return unconfirmed("resize");
					}
					return refreshed;
				}
				if (!registry.extended) {
					const snap = ctx.currentSnapshot();
					return snap.ok ? { ...snap, confirmed: false as const } : snap;
				}
				const wanted = Math.round(ratio * 1000);
				return await finishConfirmed("resize", () => {
					const share = registry.surface(pane.paneId)?.share;
					return share !== undefined && Math.abs(share - wanted) <= 1;
				});
			},

			async reorder(
				entry: TerminalEntry,
				to: { readonly how: PantermTabMoveHow; readonly ref?: string },
			): Promise<TerminalResult<TerminalMutationResult>> {
				const bound = await requireModernLocal("reorder");
				if (!bound.ok) return bound;
				if (!bound.client.moveTab) return unsupported("reorder");
				const tabId = entry.tabId;
				const result = await bound.client.moveTab(tabId, to.how, to.ref ?? "");
				if (!result.ok) return mapVerbError("reorder", result);
				return await finishConfirmed("reorder", () => registry.surface(tabId)?.order === result.index);
			},

			async group(
				entry: TerminalEntry,
				mode: PantermTabGrouping,
				key?: string,
			): Promise<TerminalResult<TerminalMutationResult>> {
				const bound = await requireModernLocal("group");
				if (!bound.ok) return bound;
				if (!bound.client.groupTab) return unsupported("group");
				const tabId = entry.tabId;
				const result = await bound.client.groupTab(tabId, mode, key ?? "");
				if (!result.ok) return mapVerbError("group", result);
				return await finishConfirmed("group", () => {
					const surface = registry.surface(tabId);
					return surface !== undefined && (surface.group ?? "") === result.group && surface.grouping === mode;
				});
			},

			async fold(
				entry: TerminalEntry,
				on: boolean,
			): Promise<TerminalResult<TerminalMutationResult & { readonly group: string; readonly folded: boolean }>> {
				const bound = await requireModernLocal("fold");
				if (!bound.ok) return bound;
				if (!bound.client.foldGroup) return unsupported("fold");
				const tabId = entry.tabId;
				const result = await bound.client.foldGroup(tabId, on);
				if (!result.ok) return mapVerbError("fold", result);
				const wanted = on ? "manual" : "auto";
				const confirmed = await finishConfirmed("fold", () => registry.surface(tabId)?.fold === wanted);
				if (!confirmed.ok) return confirmed;
				return { ...confirmed, group: result.group, folded: result.folded };
			},

			async style(entry: TerminalEntry, style: PantermTabStyle): Promise<TerminalResult<TerminalMutationResult>> {
				const bound = await ctx.local();
				if (!bound.ok) return bound;
				if (!bound.client.style) return unsupported("style", bound.client.mux);
				const isTab = entry.kind === "tab" || entry.self;
				const targetId = isTab ? entry.tabId : entry.id;
				const result = await bound.client.style(targetId, style);
				if (!result.ok) return mapVerbError("style", result, bound.client.mux);
				if (ctx.legacy()) return await ctx.snapshot();
				if (!registry.extended) {
					if (!isTab && style.status !== undefined && style.color === undefined && style.pinned === undefined) {
						return await finishConfirmed("style", () => registry.surface(targetId)?.status === style.status);
					}
					const snap = ctx.currentSnapshot();
					return snap.ok ? { ...snap, confirmed: false as const } : snap;
				}
				return await finishConfirmed("style", () => {
					const surface = registry.surface(targetId);
					if (!surface) return false;
					if (!isTab) return style.status === undefined || surface.status === style.status;
					if (style.color !== undefined && surface.color !== style.color) return false;
					if (style.pinned !== undefined && surface.pinned !== style.pinned) return false;
					if (style.status !== undefined && surface.mark !== style.status) return false;
					return true;
				});
			},

			async stack(
				entry: TerminalEntry,
				to: PantermFloatOrder,
			): Promise<TerminalResult<TerminalMutationResult & { readonly z: number; readonly count: number }>> {
				const pane = paneOf(entry);
				if (!pane.ok) return pane;
				const bound = await requireModernLocal("stack");
				if (!bound.ok) return bound;
				if (!bound.client.floatOrder) return unsupported("stack");
				const result = await bound.client.floatOrder(pane.paneId, to);
				if (!result.ok) return mapVerbError("stack", result);
				const confirmed = await finishConfirmed("stack", () => registry.surface(pane.paneId)?.z === result.z);
				if (!confirmed.ok) return confirmed;
				return { ...confirmed, z: result.z, count: result.count };
			},

			async zoom(
				entry: TerminalEntry,
				on: boolean,
			): Promise<TerminalResult<TerminalMutationResult & { readonly zoomed: string | null }>> {
				const pane = paneOf(entry);
				if (!pane.ok) return pane;
				const bound = await requireModernLocal("zoom");
				if (!bound.ok) return bound;
				if (!bound.client.zoom) return unsupported("zoom");
				const result = await bound.client.zoom(pane.paneId, on);
				if (!result.ok) return mapVerbError("zoom", result);
				const expected = result.zoomed === pane.paneId;
				const confirmed = await finishConfirmed("zoom", () => registry.surface(pane.paneId)?.zoomed === expected);
				if (!confirmed.ok) return confirmed;
				return { ...confirmed, zoomed: result.zoomed };
			},

			async label(entry: TerminalEntry, text: string): Promise<TerminalResult<TerminalMutationResult>> {
				const pane = paneOf(entry);
				if (!pane.ok) return pane;
				const listed = await ctx.snapshot();
				if (!listed.ok) return listed;
				const bound = await ctx.local();
				if (!bound.ok) return bound;
				const mux = bound.client.mux;
				if (!bound.client.titlePane || (ctx.legacy() && mux === undefined)) return unsupported("title", mux);
				const result = await bound.client.titlePane(pane.paneId, text);
				if (!result.ok) return mapVerbError("title", result, mux);
				if (mux !== undefined) {
					const refreshed = await ctx.snapshot();
					if (!refreshed.ok) return refreshed;
					if ((registry.surface(pane.paneId)?.label ?? "") !== text) return unconfirmed("title");
					return refreshed;
				}
				return await finishConfirmed("title", () => (registry.surface(pane.paneId)?.label ?? "") === text);
			},

			async swap(a: TerminalEntry, b: TerminalEntry): Promise<TerminalResult<TerminalMutationResult>> {
				const paneA = paneOf(a);
				if (!paneA.ok) return paneA;
				const paneB = paneOf(b);
				if (!paneB.ok) return paneB;
				const bound = await requireModernLocal("swap");
				if (!bound.ok) return bound;
				if (!bound.client.swap) return unsupported("swap");
				const beforeA = registry.surface(paneA.paneId);
				const beforeB = registry.surface(paneB.paneId);
				const result = await bound.client.swap(paneA.paneId, paneB.paneId);
				if (!result.ok) return mapVerbError("swap", result);
				return await finishConfirmed("swap", () => {
					const afterA = registry.surface(paneA.paneId);
					const afterB = registry.surface(paneB.paneId);
					if (!afterA || !afterB) return false;
					if (afterA.tabId !== result.tabA || afterB.tabId !== result.tabB) return false;
					if (beforeA && beforeB) {
						if (afterA.place !== beforeB.place || afterA.order !== beforeB.order) return false;
						if (afterB.place !== beforeA.place || afterB.order !== beforeA.order) return false;
					}
					return true;
				});
			},

			async nextWaiting(): Promise<
				TerminalResult<TerminalMutationResult & { readonly tabId: string; readonly paneId: string }>
			> {
				const bound = await requireModernLocal("next-waiting");
				if (!bound.ok) return bound;
				if (!bound.client.nextWaiting) return unsupported("next-waiting");
				const result = await bound.client.nextWaiting();
				if (!result.ok) return mapVerbError("next-waiting", result);
				const confirmed = await finishConfirmed(
					"next-waiting",
					() => registry.surface(result.paneId)?.focused === true && registry.surface(result.tabId)?.focused === true,
				);
				if (!confirmed.ok) return confirmed;
				return { ...confirmed, tabId: result.tabId, paneId: result.paneId };
			},

			async readLayout(
				entry: TerminalEntry,
			): Promise<TerminalResult<{ readonly layout: PantermTabLayout; readonly snapshot: TerminalSnapshot }>> {
				const bound = await requireModernLocal("layout");
				if (!bound.ok) return bound;
				if (!bound.client.tabLayout) return unsupported("layout");
				const result = await bound.client.tabLayout(entry.tabId);
				if (!result.ok) return mapVerbError("layout", result);
				const snap = ctx.currentSnapshot();
				if (!snap.ok) return snap;
				return { ok: true, layout: result.layout, snapshot: snap.snapshot };
			},

			async applyLayout(
				entry: TerminalEntry,
				layout: PantermTabLayout,
			): Promise<TerminalResult<TerminalMutationResult & { readonly layout: PantermTabLayout }>> {
				const bound = await requireModernLocal("layout");
				if (!bound.ok) return bound;
				if (!bound.client.applyLayout) return unsupported("layout");
				const result = await bound.client.applyLayout(entry.tabId, layout);
				if (!result.ok) return mapVerbError("layout", result);
				const confirmed = await finishConfirmed("layout", () => layoutMatches(registry, result.layout));
				if (!confirmed.ok) return confirmed;
				return { ...confirmed, layout: result.layout };
			},
		},
	};
}
