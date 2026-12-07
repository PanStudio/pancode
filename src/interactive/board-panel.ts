// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * In-process Board panel (`Data` / `Chart` / `Experiment` views).
 *
 * Renders `BoardViewDocument` directly inside the active TUI canvas via `board-render.ts` with
 * view-tab switching (`Tab` / `Shift+Tab` / `1-9`), row drill-down (`Enter` / `→` / `l`),
 * back navigation (`←` / `Backspace` / `h`), rerun (`r`), Kitty/half-block inline images, and
 * coalesced live invalidation when a turn modifies workspace files or stores board facts.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import { colorDepth } from "../core/terminal-preferences.js";
import { type BoardViewSource, resolveBoardViewId } from "../core/views/board-source.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import {
	type Component,
	isKeyRelease,
	matchesKey,
	type OverlayHandle,
	type TUI,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import { toolMayChangeFiles } from "../session-control/board-views.js";
import { type BoardPanelRow, createBoardPanelImages, layoutBoardDocument, paintBoardRow } from "./board-render.js";
import { dockCanvasRows } from "./dock.js";
import { type KeyboardOwner, localKey } from "./keyboard-owner.js";
import { buildResponsiveHint, type HintEntry, type RowBudgetedBody, showPancodeOverlayFrame } from "./overlay-frame.js";
import { isEscapeKey } from "./overlay-key-routing.js";
import { GLYPH, pancodeTheme, rule } from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";

/** Two cells on the left of every body row: the cursor glyph and a separating space. */
const MARGIN = 2;
const BOARD_OVERLAY_MARGIN = { top: 0, right: 0, bottom: 0, left: 0 } as const;
/**
 * Coalesce `turn.settled` with the async `board.facts_stored` pass that follows right behind it,
 * so a write turn that also records datasets/figures triggers one view reload instead of two.
 */
const TURN_RELOAD_COALESCE_MS = 60;

interface ViewState {
	arg?: string;
	document?: BoardViewDocument;
	error?: string;
	running: Promise<void> | null;
	again: boolean;
	stale: boolean;
}

export type BoardOpenOutcome =
	| { status: "opened"; handle: OverlayHandle; viewId: string | null }
	| { status: "not-found"; view: string; views: ReadonlyArray<string> };

export interface BoardPanelControllerDeps {
	tui: TUI;
	bus: TelemetryHub;
	getCwd: () => string;
	sources: () => ReadonlyArray<BoardViewSource>;
	showOverlayFrame?: typeof showPancodeOverlayFrame;
	onClose: () => void;
	requestRender: () => void;
}

export interface BoardPanelController {
	open(requestedView?: string): BoardOpenOutcome;
	selectView(
		view: string,
	): { status: "selected"; viewId: string } | { status: "not-found"; view: string; views: ReadonlyArray<string> };
	dispose(): void;
}

interface LaidDocument {
	document: BoardViewDocument;
	width: number;
	imagesVersion: number;
	rows: BoardPanelRow[];
	openable: number[];
}

interface BoardRenderCache {
	width: number;
	totalRows: number;
	skin: number;
	sourcesVersion: number;
	currentId: string | null;
	doc: BoardViewDocument | undefined;
	arg: string | undefined;
	loading: boolean;
	error: string | undefined;
	imagesVersion: number;
	top: number;
	cursor: number;
	lines: string[];
}

interface BoardPanelBodyHost {
	readonly tui: TUI;
	readonly images: ReturnType<typeof createBoardPanelImages>;
	sources(): ReadonlyArray<BoardViewSource>;
	sourcesVersion(): number;
	currentId(): string | null;
	stateFor(id: string): ViewState;
	currentState(): ViewState | null;
	showView(viewId: string | null, force?: boolean): void;
	load(id: string): void;
	onClose(): void;
	requestRender(): void;
}

class BoardPanelBody implements Component, RowBudgetedBody, KeyboardOwner {
	readonly keyboardScope = "browse" as const;
	private rowBudget = 0;
	private top = 0;
	private cursor = -1;
	private laid: LaidDocument | null = null;
	private bodyRows = 1;
	private renderCache: BoardRenderCache | null = null;

	constructor(private readonly host: BoardPanelBodyHost) {}

	setBodyRows(rows: number): void {
		const next = Math.max(0, Math.floor(rows));
		if (next !== this.rowBudget) {
			this.rowBudget = next;
			this.renderCache = null;
		}
	}

	resetScroll(): void {
		this.top = 0;
		this.cursor = -1;
		this.laid = null;
		this.renderCache = null;
	}

	invalidate(): void {
		this.laid = null;
		this.renderCache = null;
	}

	private layoutFor(innerWidth: number): LaidDocument | null {
		const doc = this.host.currentState()?.document;
		if (doc === undefined) return null;
		const images = this.host.images;
		if (
			this.laid === null ||
			this.laid.document !== doc ||
			this.laid.width !== innerWidth ||
			this.laid.imagesVersion !== images.version
		) {
			if (this.laid?.document !== doc) images.refresh();
			const kept = this.laid?.rows[this.cursor]?.open;
			const rows = images.expand(layoutBoardDocument(doc, innerWidth), innerWidth);
			const openable: number[] = [];
			for (let i = 0; i < rows.length; i++) {
				if (rows[i]?.open !== undefined) openable.push(i);
			}
			this.laid = { document: doc, width: innerWidth, imagesVersion: images.version, rows, openable };
			const at = kept === undefined ? -1 : rows.findIndex((row) => row.open === kept);
			if (at >= 0) this.cursor = at;
		}
		return this.laid;
	}

	private renderTabStrip(width: number): string[] {
		const theme = pancodeTheme();
		const sources = this.host.sources();
		const currentId = this.host.currentId();
		const state = this.host.currentState();
		const crumb = state?.arg !== undefined ? theme.fg("annotation", ` ${GLYPH.crumb} ${state.arg}`) : "";
		const loading = state?.running !== null && state !== null ? theme.fg("activity", ` ${GLYPH.ellipsis}`) : "";
		const index = sources.findIndex((entry) => entry.id === currentId);
		const pos = sources.length > 1 && index >= 0 ? `${index + 1}/${sources.length}` : "";
		const activeSource = index >= 0 ? sources[index] : undefined;

		// Full strip when every tab fits without clipping the selected tab.
		const tabs = sources.map((source) =>
			source.id === currentId ? theme.fg("selectedOption", `[${source.title}]`) : theme.fg("muted", source.title),
		);
		const fullLeft = ` ${tabs.length > 0 ? tabs.join("  ") : theme.fg("heading", "Board")}${crumb}${loading}`;
		if (visibleWidth(fullLeft) <= width) {
			const gap = width - visibleWidth(fullLeft) - visibleWidth(pos) - 1;
			const headerLine = gap > 0 ? `${fullLeft}${" ".repeat(gap)}${theme.fg("positionCount", pos)}` : fullLeft;
			return [truncateToWidth(headerLine, width, GLYPH.ellipsis), rule(theme, width)];
		}

		// Narrow width: keep the selected tab visible with prev/next indicators instead of clipping it off the right.
		const selectedLabel = activeSource
			? theme.fg("selectedOption", `[${activeSource.title}]`)
			: theme.fg("heading", "Board");
		const prevMark = index > 0 ? theme.fg("muted", `${GLYPH.left} `) : "";
		const nextMark = index >= 0 && index < sources.length - 1 ? theme.fg("muted", ` ${GLYPH.right}`) : "";
		const compactCore = ` ${prevMark}${selectedLabel}${nextMark}`;
		const withDetail = `${compactCore}${crumb}${loading}`;
		const chosenLeft =
			visibleWidth(withDetail) <= width
				? withDetail
				: visibleWidth(compactCore) <= width
					? compactCore
					: ` ${selectedLabel}`;
		const gap = width - visibleWidth(chosenLeft) - visibleWidth(pos) - 1;
		const headerLine = gap > 0 ? `${chosenLeft}${" ".repeat(gap)}${theme.fg("positionCount", pos)}` : chosenLeft;
		return [truncateToWidth(headerLine, width, GLYPH.ellipsis), rule(theme, width)];
	}

	private renderShortFallback(width: number): string[] {
		const theme = pancodeTheme();
		const sources = this.host.sources();
		const currentId = this.host.currentId();
		const index = sources.findIndex((entry) => entry.id === currentId);
		const active = index >= 0 ? sources[index] : undefined;
		const title = active ? theme.fg("selectedOption", `[${active.title}]`) : theme.fg("heading", "Board");
		const pos = sources.length > 1 && index >= 0 ? theme.fg("positionCount", ` ${index + 1}/${sources.length}`) : "";
		const note = theme.fg("annotation", ` ${GLYPH.sep} enlarge terminal to view board`);
		const full = ` ${title}${pos}${note}`;
		const line = visibleWidth(full) <= width ? full : ` ${title}${pos}`;
		return [truncateToWidth(line, width, GLYPH.ellipsis)];
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const totalRows = this.rowBudget > 0 ? this.rowBudget : dockCanvasRows(this.host.tui);
		const skin = skinEpoch();
		const sourcesVersion = this.host.sourcesVersion();
		const currentId = this.host.currentId();
		const state = this.host.currentState();
		const doc = state?.document;
		const arg = state?.arg;
		const loading = state !== null && state.running !== null;
		const error = state?.error;
		const imagesVersion = this.host.images.version;

		const cached = this.renderCache;
		if (
			cached !== null &&
			cached.width === safeWidth &&
			cached.totalRows === totalRows &&
			cached.skin === skin &&
			cached.sourcesVersion === sourcesVersion &&
			cached.currentId === currentId &&
			cached.doc === doc &&
			cached.arg === arg &&
			cached.loading === loading &&
			cached.error === error &&
			cached.imagesVersion === imagesVersion &&
			cached.top === this.top &&
			cached.cursor === this.cursor
		) {
			return cached.lines;
		}

		// At 1-2 body rows, a 2-row tab header would leave zero reachable data rows; show a one-line fallback.
		if (totalRows <= 2) {
			this.bodyRows = 0;
			const lines = this.renderShortFallback(safeWidth);
			this.renderCache = {
				width: safeWidth,
				totalRows,
				skin,
				sourcesVersion,
				currentId,
				doc,
				arg,
				loading,
				error,
				imagesVersion,
				top: this.top,
				cursor: this.cursor,
				lines,
			};
			return lines;
		}

		this.bodyRows = Math.max(1, totalRows - 2);
		const inner = Math.max(1, safeWidth - MARGIN);
		const laid = this.layoutFor(inner);
		const rows = laid?.rows ?? [];
		const opens = laid?.openable ?? [];
		if (opens.length === 0) this.cursor = -1;
		else if (!opens.includes(this.cursor)) this.cursor = opens[0] ?? -1;
		this.top = Math.max(0, Math.min(this.top, Math.max(0, rows.length - this.bodyRows)));

		const theme = pancodeTheme();
		let body: string[];
		if (rows.length === 0) {
			const message =
				this.host.sources().length === 0
					? theme.fg("emptyState", "No board views available for this session.")
					: error !== undefined
						? theme.fg("error", `${GLYPH.error} ${error}`)
						: theme.fg("activity", `loading ${GLYPH.ellipsis}`);
			body = [truncateToWidth(`${" ".repeat(MARGIN)}${message}`, safeWidth, GLYPH.ellipsis)];
		} else {
			body = rows.slice(this.top, this.top + this.bodyRows).map((row, offset) => {
				const mark = this.top + offset === this.cursor ? theme.fg("selectedOption", GLYPH.cursor) : " ";
				const line = `${mark} ${paintBoardRow(row)}`;
				// A picture row is sized to `inner`; a Kitty escape sequence breaks if truncated.
				return row.spans === undefined ? line : truncateToWidth(line, safeWidth, "");
			});
		}
		while (body.length < this.bodyRows) body.push("");
		const lines = [...this.renderTabStrip(safeWidth), ...body];
		this.renderCache = {
			width: safeWidth,
			totalRows,
			skin,
			sourcesVersion,
			currentId,
			doc,
			arg,
			loading,
			error,
			imagesVersion,
			top: this.top,
			cursor: this.cursor,
			lines,
		};
		return lines;
	}

	getTitle(): string {
		const currentId = this.host.currentId();
		const entry = this.host.sources().find((source) => source.id === currentId);
		const arg = this.host.currentState()?.arg;
		if (entry === undefined) return "Board";
		return arg === undefined
			? `Board ${GLYPH.crumb} ${entry.title}`
			: `Board ${GLYPH.crumb} ${entry.title} ${GLYPH.crumb} ${arg}`;
	}

	getHint(innerWidth: number): string {
		const entries: HintEntry[] = [];
		if (this.host.sources().length > 1) entries.push({ key: "Tab", verb: "view" });
		if (this.bodyRows > 0 && this.cursor >= 0) entries.push({ key: "Enter", verb: "open" });
		if (this.host.currentState()?.arg !== undefined) entries.push({ key: GLYPH.left, verb: "back" });
		entries.push({ key: "r", verb: "refresh" });
		const total = this.laid?.rows.length ?? 0;
		const span =
			this.bodyRows <= 0 || total <= this.bodyRows
				? ""
				: `${this.top + 1}-${Math.min(total, this.top + this.bodyRows)}/${total}`;
		const renderHint = buildResponsiveHint(entries, "close");
		const hint = renderHint(span.length > 0 ? Math.max(1, innerWidth - span.length - 3) : innerWidth);
		if (span.length === 0) return hint;
		const theme = pancodeTheme();
		const combined = `${hint} ${theme.fg("divider", GLYPH.sep)} ${theme.fg("positionCount", span)}`;
		return visibleWidth(combined) <= innerWidth ? combined : renderHint(innerWidth);
	}

	private cycle(delta: number): void {
		const sources = this.host.sources();
		if (sources.length === 0) return;
		const currentId = this.host.currentId();
		const index = Math.max(
			0,
			sources.findIndex((entry) => entry.id === currentId),
		);
		const next = sources[(index + delta + sources.length) % sources.length];
		if (next) this.host.showView(next.id);
	}

	private scroll(delta: number): void {
		if (this.bodyRows <= 0) return;
		this.top = Math.max(0, this.top + delta);
	}

	private step(delta: number): void {
		if (this.bodyRows <= 0) return;
		const opens = this.laid?.openable ?? [];
		if (opens.length === 0) {
			this.scroll(delta);
			return;
		}
		const at = opens.indexOf(this.cursor);
		this.cursor = opens[Math.max(0, Math.min(opens.length - 1, (at < 0 ? 0 : at) + delta))] ?? this.cursor;
		if (this.cursor < this.top) this.top = this.cursor;
		if (this.cursor >= this.top + this.bodyRows) this.top = this.cursor - this.bodyRows + 1;
	}

	private openSelected(): void {
		const currentId = this.host.currentId();
		if (currentId === null || this.bodyRows <= 0) return;
		const word = this.laid?.rows[this.cursor]?.open;
		if (word === undefined) return;
		const state = this.host.stateFor(currentId);
		if (state.arg === word) return;
		state.arg = word;
		delete state.document;
		this.resetScroll();
		this.host.load(currentId);
	}

	private goBack(): void {
		const currentId = this.host.currentId();
		if (currentId === null) return;
		const state = this.host.stateFor(currentId);
		if (state.arg === undefined) return;
		delete state.arg;
		delete state.document;
		this.resetScroll();
		this.host.load(currentId);
	}

	handleInput(data: string): void {
		if (isKeyRelease(data)) return;
		if (isEscapeKey(data)) {
			this.host.onClose();
			return;
		}
		const key = localKey(data);
		if (matchesKey(data, "tab") || key === "]") this.cycle(1);
		else if (matchesKey(data, "shift+tab") || key === "[") this.cycle(-1);
		else if (/^[1-9]$/u.test(key)) {
			const target = this.host.sources()[Number(key) - 1];
			if (target) this.host.showView(target.id);
		} else if (matchesKey(data, "up") || key === "k") this.step(-1);
		else if (matchesKey(data, "down") || key === "j") this.step(1);
		else if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) this.scroll(-Math.max(1, this.bodyRows - 1));
		else if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) this.scroll(Math.max(1, this.bodyRows - 1));
		else if (matchesKey(data, "home") || key === "g") this.top = 0;
		else if (matchesKey(data, "end") || key === "G") this.top = Number.MAX_SAFE_INTEGER;
		else if (key === "r") {
			const currentId = this.host.currentId();
			if (currentId !== null) this.host.showView(currentId, true);
		} else if (matchesKey(data, "enter") || matchesKey(data, "right") || key === "l") this.openSelected();
		else if (matchesKey(data, "left") || matchesKey(data, "backspace") || key === "h") this.goBack();
		else return;
		this.host.requestRender();
	}
}

export function createBoardPanelController(deps: BoardPanelControllerDeps): BoardPanelController {
	const showFrame = deps.showOverlayFrame ?? showPancodeOverlayFrame;
	let disposed = false;
	let sources: ReadonlyArray<BoardViewSource> = [];
	let sourcesVersion = 0;
	let currentId: string | null = null;
	let activeView: BoardPanelBody | null = null;
	let pendingReload: ReturnType<typeof setTimeout> | null = null;
	const states = new Map<string, ViewState>();
	const images = createBoardPanelImages({
		cwd: deps.getCwd,
		depth: colorDepth(),
		onReady: () => {
			if (!disposed && activeView !== null) deps.requestRender();
		},
	});

	const cancelPendingReload = (): void => {
		if (pendingReload !== null) {
			clearTimeout(pendingReload);
			pendingReload = null;
		}
	};

	const refreshSources = (): void => {
		sources = deps.sources();
		sourcesVersion += 1;
	};

	const stateFor = (id: string): ViewState => {
		let state = states.get(id);
		if (state === undefined) {
			state = { running: null, again: false, stale: true };
			states.set(id, state);
		}
		return state;
	};

	const load = (id: string): void => {
		if (disposed) return;
		const source = sources.find((entry) => entry.id === id);
		if (source === undefined) return;
		const state = stateFor(id);
		if (state.running !== null) {
			state.again = true;
			return;
		}
		state.stale = false;
		delete state.error;
		const arg = state.arg;
		if (activeView !== null) deps.requestRender();
		state.running = source
			.load(arg)
			.then((document) => {
				if (state.arg === arg) {
					state.document = document;
					delete state.error;
				}
			})
			.catch((err) => {
				if (state.arg === arg) state.error = err instanceof Error ? err.message : String(err);
			})
			.finally(() => {
				state.running = null;
				if (!disposed && activeView !== null) deps.requestRender();
				if (state.again && !disposed) {
					state.again = false;
					load(id);
				}
			});
	};

	const ensureCurrent = (): void => {
		if (currentId !== null && sources.some((entry) => entry.id === currentId)) return;
		currentId = sources[0]?.id ?? null;
	};

	const showView = (viewId: string | null, force = false): void => {
		const changed = viewId !== currentId;
		currentId = viewId;
		if (changed) activeView?.resetScroll();
		if (viewId === null) return;
		const state = stateFor(viewId);
		if (force) cancelPendingReload();
		if (force || state.stale || (state.document === undefined && state.running === null)) load(viewId);
		if (activeView !== null) deps.requestRender();
	};

	const scheduleInvalidate = (delayMs: number): void => {
		if (disposed) return;
		for (const state of states.values()) state.stale = true;
		if (activeView === null || currentId === null) return;
		cancelPendingReload();
		pendingReload = setTimeout(() => {
			pendingReload = null;
			if (disposed || activeView === null || currentId === null) return;
			const state = stateFor(currentId);
			if (state.stale || state.document === undefined) load(currentId);
		}, delayMs);
		pendingReload.unref?.();
	};

	const resetSessionViews = (): void => {
		if (disposed) return;
		cancelPendingReload();
		states.clear();
		refreshSources();
		ensureCurrent();
		activeView?.resetScroll();
		if (activeView !== null && currentId !== null) load(currentId);
	};

	let turnMayHaveWritten = false;
	const unsubscribes: Array<() => void> = [
		deps.bus.subscribe("tool.settled", (payload, context) => {
			if (context?.agent.role === "main" && payload.outcome === "ok" && toolMayChangeFiles(payload.tool)) {
				turnMayHaveWritten = true;
			}
		}),
		deps.bus.subscribe("turn.settled", (_payload, context) => {
			if (context?.agent.role !== "main" || !turnMayHaveWritten) return;
			turnMayHaveWritten = false;
			scheduleInvalidate(TURN_RELOAD_COALESCE_MS);
		}),
		deps.bus.subscribe("board.facts_stored", () => scheduleInvalidate(0)),
		...(["session.started", "session.reattached", "session.parked"] as const).map((channel) =>
			deps.bus.subscribe(channel, () => {
				turnMayHaveWritten = false;
				resetSessionViews();
			}),
		),
	];

	const bodyHost: BoardPanelBodyHost = {
		tui: deps.tui,
		images,
		sources: () => sources,
		sourcesVersion: () => sourcesVersion,
		currentId: () => currentId,
		stateFor,
		currentState: () => (currentId === null ? null : (states.get(currentId) ?? null)),
		showView,
		load,
		onClose: deps.onClose,
		requestRender: deps.requestRender,
	};

	const resolveRequested = (view: string): string | null => {
		refreshSources();
		return resolveBoardViewId(sources, view);
	};

	return {
		selectView(view: string) {
			const resolved = resolveRequested(view);
			if (resolved === null) {
				return { status: "not-found", view, views: sources.map((entry) => entry.id) };
			}
			showView(resolved);
			return { status: "selected", viewId: resolved };
		},
		open(requestedView?: string): BoardOpenOutcome {
			refreshSources();
			let targetId: string | null;
			if (requestedView !== undefined) {
				const resolved = resolveBoardViewId(sources, requestedView);
				if (resolved === null) {
					return { status: "not-found", view: requestedView, views: sources.map((entry) => entry.id) };
				}
				targetId = resolved;
			} else {
				ensureCurrent();
				targetId = currentId;
			}
			const body = new BoardPanelBody(bodyHost);
			activeView = body;
			showView(targetId);
			const handle = showFrame(deps.tui, body, {
				anchor: "top-left",
				width: "100%",
				maxHeight: "100%",
				margin: BOARD_OVERLAY_MARGIN,
				markerId: "board",
				title: () => body.getTitle(),
				footerHint: (innerWidth) => body.getHint(innerWidth),
				canvas: true,
			});
			return {
				status: "opened",
				viewId: targetId,
				handle: {
					...handle,
					hide(): void {
						if (activeView === body) activeView = null;
						cancelPendingReload();
						handle.hide();
					},
				},
			};
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			activeView = null;
			cancelPendingReload();
			for (const stop of unsubscribes) stop();
			unsubscribes.length = 0;
		},
	};
}
