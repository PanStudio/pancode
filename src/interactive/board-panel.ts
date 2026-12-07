// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * In-process Board panel (`Data` / `Chart` / `Experiment` views).
 *
 * Renders `BoardViewDocument` directly inside the active TUI canvas via `board-render.ts` with
 * view-tab switching (`Tab` / `Shift+Tab` / `1-9`), row drill-down (`Enter` / `→` / `l`),
 * back navigation (`←` / `Backspace` / `h`), rerun (`r`), Kitty/half-block inline images, and
 * live invalidation when a turn modifies workspace files or stores board facts.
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
import { buildResponsiveHint, type HintEntry, type RowBudgetedBody, showPancodeOverlayFrame } from "./overlay-frame.js";
import { isEscapeKey } from "./overlay-key-routing.js";
import { GLYPH, pancodeTheme, rule } from "./theme/index.js";

/** Two cells on the left of every body row: the cursor glyph and a separating space. */
const MARGIN = 2;
const BOARD_OVERLAY_MARGIN = { top: 0, right: 0, bottom: 0, left: 0 } as const;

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
}

export function createBoardPanelController(deps: BoardPanelControllerDeps): BoardPanelController {
	const showFrame = deps.showOverlayFrame ?? showPancodeOverlayFrame;
	let disposed = false;
	let sources: ReadonlyArray<BoardViewSource> = [];
	let currentId: string | null = null;
	let activeView: BoardPanelBody | null = null;
	const states = new Map<string, ViewState>();
	const images = createBoardPanelImages({
		cwd: deps.getCwd,
		depth: colorDepth(),
		onReady: () => {
			if (!disposed && activeView !== null) deps.requestRender();
		},
	});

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
		if (force || state.stale || (state.document === undefined && state.running === null)) load(viewId);
		if (activeView !== null) deps.requestRender();
	};

	const invalidateViews = (): void => {
		if (disposed) return;
		if (activeView !== null) {
			for (const source of sources) {
				if (source.id === currentId) load(source.id);
				else if (states.has(source.id)) stateFor(source.id).stale = true;
			}
			return;
		}
		for (const state of states.values()) state.stale = true;
	};

	const resetSessionViews = (): void => {
		if (disposed) return;
		states.clear();
		sources = deps.sources();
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
			invalidateViews();
		}),
		deps.bus.subscribe("board.facts_stored", () => invalidateViews()),
		...(["session.started", "session.reattached", "session.parked"] as const).map((channel) =>
			deps.bus.subscribe(channel, () => {
				turnMayHaveWritten = false;
				resetSessionViews();
			}),
		),
	];

	class BoardPanelBody implements Component, RowBudgetedBody {
		private rowBudget = 0;
		private top = 0;
		private cursor = -1;
		private laid: LaidDocument | null = null;
		private bodyRows = 1;

		setBodyRows(rows: number): void {
			this.rowBudget = Math.max(0, Math.floor(rows));
		}

		resetScroll(): void {
			this.top = 0;
			this.cursor = -1;
			this.laid = null;
		}

		invalidate(): void {
			this.laid = null;
		}

		private currentState(): ViewState | null {
			return currentId === null ? null : (states.get(currentId) ?? null);
		}

		private rowsAt(innerWidth: number): BoardPanelRow[] {
			const doc = this.currentState()?.document;
			if (doc === undefined) return [];
			if (
				this.laid === null ||
				this.laid.document !== doc ||
				this.laid.width !== innerWidth ||
				this.laid.imagesVersion !== images.version
			) {
				if (this.laid?.document !== doc) images.refresh();
				const kept = this.laid?.rows[this.cursor]?.open;
				const rows = images.expand(layoutBoardDocument(doc, innerWidth), innerWidth);
				this.laid = { document: doc, width: innerWidth, imagesVersion: images.version, rows };
				const at = kept === undefined ? -1 : rows.findIndex((row) => row.open === kept);
				if (at >= 0) this.cursor = at;
			}
			return this.laid.rows;
		}

		private openableIndices(rows: ReadonlyArray<BoardPanelRow>): number[] {
			const indices: number[] = [];
			for (let i = 0; i < rows.length; i++) {
				if (rows[i]?.open !== undefined) indices.push(i);
			}
			return indices;
		}

		private renderTabStrip(width: number): string[] {
			const theme = pancodeTheme();
			const tabs = sources.map((source) => {
				if (source.id === currentId) return theme.fg("selectedOption", `[${source.title}]`);
				return theme.fg("muted", source.title);
			});
			const state = this.currentState();
			const crumb = state?.arg !== undefined ? theme.fg("annotation", ` ${GLYPH.crumb} ${state.arg}`) : "";
			const loading = state?.running !== null && state !== null ? theme.fg("activity", ` ${GLYPH.ellipsis}`) : "";
			const index = sources.findIndex((entry) => entry.id === currentId);
			const pos = sources.length > 1 && index >= 0 ? `${index + 1}/${sources.length}` : "";
			const left = ` ${tabs.length > 0 ? tabs.join("  ") : theme.fg("heading", "Board")}${crumb}${loading}`;
			const gap = width - visibleWidth(left) - visibleWidth(pos) - 1;
			const headerLine = gap > 0 ? `${left}${" ".repeat(gap)}${theme.fg("positionCount", pos)}` : left;
			return [truncateToWidth(headerLine, width, GLYPH.ellipsis), rule(theme, width)];
		}

		render(width: number): string[] {
			const safeWidth = Math.max(1, width);
			const totalRows = this.rowBudget > 0 ? this.rowBudget : dockCanvasRows(deps.tui);
			this.bodyRows = Math.max(1, totalRows - 2);
			const inner = Math.max(1, safeWidth - MARGIN);
			const rows = this.rowsAt(inner);
			const opens = this.openableIndices(rows);
			if (opens.length === 0) this.cursor = -1;
			else if (!opens.includes(this.cursor)) this.cursor = opens[0] ?? -1;
			this.top = Math.max(0, Math.min(this.top, Math.max(0, rows.length - this.bodyRows)));

			const theme = pancodeTheme();
			const state = this.currentState();
			let body: string[];
			if (rows.length === 0) {
				const message =
					sources.length === 0
						? theme.fg("emptyState", "No board views available for this session.")
						: state?.error !== undefined
							? theme.fg("error", `${GLYPH.error} ${state.error}`)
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
			return [...this.renderTabStrip(safeWidth), ...body];
		}

		getTitle(): string {
			const entry = sources.find((source) => source.id === currentId);
			const arg = this.currentState()?.arg;
			if (entry === undefined) return "Board";
			return arg === undefined
				? `Board ${GLYPH.crumb} ${entry.title}`
				: `Board ${GLYPH.crumb} ${entry.title} ${GLYPH.crumb} ${arg}`;
		}

		getHint(innerWidth: number): string {
			const entries: HintEntry[] = [];
			if (sources.length > 1) entries.push({ key: "Tab", verb: "view" });
			if (this.cursor >= 0) entries.push({ key: "Enter", verb: "open" });
			if (this.currentState()?.arg !== undefined) entries.push({ key: GLYPH.left, verb: "back" });
			entries.push({ key: "r", verb: "refresh" });
			const total = this.laid?.rows.length ?? 0;
			const span = total <= this.bodyRows ? "" : `${this.top + 1}-${Math.min(total, this.top + this.bodyRows)}/${total}`;
			const renderHint = buildResponsiveHint(entries, "close");
			const hint = renderHint(span.length > 0 ? Math.max(1, innerWidth - span.length - 3) : innerWidth);
			if (span.length === 0) return hint;
			const theme = pancodeTheme();
			const combined = `${hint} ${theme.fg("divider", GLYPH.sep)} ${theme.fg("positionCount", span)}`;
			return visibleWidth(combined) <= innerWidth ? combined : renderHint(innerWidth);
		}

		private cycle(delta: number): void {
			if (sources.length === 0) return;
			const index = Math.max(
				0,
				sources.findIndex((entry) => entry.id === currentId),
			);
			const next = sources[(index + delta + sources.length) % sources.length];
			if (next) showView(next.id);
		}

		private scroll(delta: number): void {
			this.top = Math.max(0, this.top + delta);
		}

		private step(delta: number): void {
			const opens = this.openableIndices(this.laid?.rows ?? []);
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
			if (currentId === null) return;
			const word = this.laid?.rows[this.cursor]?.open;
			if (word === undefined) return;
			const state = stateFor(currentId);
			if (state.arg === word) return;
			state.arg = word;
			delete state.document;
			this.resetScroll();
			load(currentId);
		}

		private goBack(): void {
			if (currentId === null) return;
			const state = stateFor(currentId);
			if (state.arg === undefined) return;
			delete state.arg;
			delete state.document;
			this.resetScroll();
			load(currentId);
		}

		handleInput(data: string): void {
			if (isKeyRelease(data)) return;
			if (isEscapeKey(data)) {
				deps.onClose();
				return;
			}
			if (matchesKey(data, "tab") || data === "]") this.cycle(1);
			else if (matchesKey(data, "shift+tab") || data === "[") this.cycle(-1);
			else if (/^[1-9]$/u.test(data)) {
				const target = sources[Number(data) - 1];
				if (target) showView(target.id);
			} else if (matchesKey(data, "up") || data === "k") this.step(-1);
			else if (matchesKey(data, "down") || data === "j") this.step(1);
			else if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) this.scroll(-Math.max(1, this.bodyRows - 1));
			else if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) this.scroll(Math.max(1, this.bodyRows - 1));
			else if (matchesKey(data, "home") || data === "g") this.top = 0;
			else if (matchesKey(data, "end") || data === "G") this.top = Number.MAX_SAFE_INTEGER;
			else if (data === "r") {
				if (currentId !== null) showView(currentId, true);
			} else if (matchesKey(data, "enter") || matchesKey(data, "right") || data === "l") this.openSelected();
			else if (matchesKey(data, "left") || matchesKey(data, "backspace") || data === "h") this.goBack();
			else return;
			deps.requestRender();
		}
	}

	const resolveRequested = (view: string): string | null => {
		sources = deps.sources();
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
			sources = deps.sources();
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
			const body = new BoardPanelBody();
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
						handle.hide();
					},
				},
			};
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			activeView = null;
			for (const stop of unsubscribes) stop();
			unsubscribes.length = 0;
		},
	};
}
