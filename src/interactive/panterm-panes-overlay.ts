// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Docked Panes & Tabs manager overlay (`Alt+I` / `Ctrl+G i` / footer `Panes` chip):
 * live window tree via `watchPantermWindow` (with legacy `listPantermWindow` + `subscribePantermEvents` fallback),
 * direct keyboard and mouse control over focus, hide/show, move without restart, inline rename,
 * two-step close confirmation, and quick shell toggle.
 */

import { errorText } from "../core/type-guards.js";
import { SURFACE_MARKS, type SurfaceState } from "../core/views/surface-state.js";
import {
	type Component,
	isKeyRelease,
	isKeyRepeat,
	MouseRegion,
	matchesKey,
	type OverlayHandle,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
} from "../engine/tui.js";
import {
	closePantermSurface,
	focusPantermTab,
	hidePantermTab,
	layoutPantermPanes,
	listPantermWindow,
	type PantermControlOptions,
	placePantermPane,
	showPantermTab,
	subscribePantermEvents,
	titlePantermTab,
	unknownPantermRequest,
	watchPantermWindow,
} from "../lib/panterm/control.js";
import type {
	PantermControlResult,
	PantermPaneRect,
	PantermSurface,
	PantermWindowSurface,
} from "../lib/panterm/control-types.js";
import { directPantermWorkspacePaneId } from "../lib/panterm/workspace-recovery.js";
import { buildResponsiveHint, centeredWindow, type RowBudgetedBody, showPancodeOverlayFrame } from "./overlay-frame.js";
import {
	applyRenameInput,
	buildMoveDestinations,
	buildPanesManagerRows,
	createRenameBuffer,
	guardCloseSurface,
	guardHideToggle,
	type MoveDestinationOption,
	type PanesManagerModel,
	type PanesManagerSurfaceRow,
	type RenameBufferState,
} from "./panterm-panes-model.js";
import { GLYPH, type PancodeTheme, type PancodeToken, pancodeTheme, selectionRow } from "./theme/index.js";
import { fitPathLabel } from "./theme/labels.js";

const DOUBLE_CLICK_MS = 400;
const DEFAULT_FLOAT_RECT = { x: 667, y: 0, width: 333, height: 500 } as const;
const DEFAULT_LIST_ROWS = 10;

type ManagerMode = "list" | "move" | "rename";
type ActionId = "focus" | "hide" | "move" | "rename" | "close" | "shell";

interface ButtonHit {
	readonly startX: number;
	readonly endX: number;
	readonly action: ActionId;
	readonly disabled: boolean;
}

interface BannerMessage {
	readonly tone: "info" | "warning" | "error";
	readonly text: string;
}

interface RenderSnapshotState {
	readonly model: PanesManagerModel | null;
	readonly loading: boolean;
	readonly busy: boolean;
	readonly mode: ManagerMode;
	readonly selectedIndex: number;
	readonly currentRow: PanesManagerSurfaceRow | null;
	readonly moveSelected: number;
	readonly moveOptions: ReadonlyArray<MoveDestinationOption>;
	readonly moveSourceRow: PanesManagerSurfaceRow | null;
	readonly renameState: RenameBufferState | null;
	readonly confirmCloseId: string | null;
	readonly banner: BannerMessage | null;
	readonly bodyRowsBudget: number;
	readonly hasShellToggle: boolean;
}

interface RenderBodyOutput {
	readonly lines: string[];
	readonly rowHits: Map<number, number>;
	readonly actionBarY: number;
	readonly buttonHits: ReadonlyArray<ButtonHit>;
}

export interface OpenPanesManagerOverlayOptions {
	readonly onClose: () => void;
	readonly onToggleShell?: () => void;
	readonly requestRender?: () => void;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
	readonly showOverlayFrame?: typeof showPancodeOverlayFrame;
}

function statusToken(state: SurfaceState): PancodeToken {
	switch (state) {
		case "working":
			return "activity";
		case "waiting":
			return "attention";
		case "done":
			return "success";
		case "failed":
			return "error";
		case "idle":
			return "annotation";
	}
}

function formatSummaryLine(
	theme: PancodeTheme,
	model: PanesManagerModel | null,
	loading: boolean,
	width: number,
): string {
	if (loading && model === null) {
		return truncateToWidth(
			theme.fg("annotation", `Loading window surfaces${GLYPH.ellipsis}`),
			width,
			GLYPH.ellipsis,
			false,
		);
	}
	if (model === null) {
		return truncateToWidth(theme.fg("annotation", "Window unavailable"), width, GLYPH.ellipsis, false);
	}
	const { tabCount, paneCount, hiddenTabCount } = model.summary;
	const parts = [
		theme.fg("fieldValue", "Window"),
		theme.fg("annotation", `${tabCount} ${tabCount === 1 ? "tab" : "tabs"}`),
		theme.fg("annotation", `${paneCount} ${paneCount === 1 ? "pane" : "panes"}`),
		...(hiddenTabCount > 0 ? [theme.fg("annotation", `${hiddenTabCount} hidden`)] : []),
	];
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	return truncateToWidth(parts.join(sep), width, GLYPH.ellipsis, false);
}

function formatBadges(theme: PancodeTheme, row: PanesManagerSurfaceRow): string {
	const badges: string[] = [];
	if (row.isSelf) badges.push(theme.fg("accent", "self"));
	if (row.floating) badges.push(theme.fg("annotation", "floating"));
	if (row.side !== undefined) badges.push(theme.fg("annotation", row.side));
	if (row.hidden) badges.push(theme.fg("warning", "hidden"));
	if (row.exited) badges.push(theme.fg("annotation", `exited ${row.exitCode ?? 0}`));
	else if (row.role !== "tab" && row.role !== "pane") badges.push(theme.fg("annotation", row.role));
	return badges.join(theme.fg("separator", ` ${GLYPH.sep} `));
}

function renderSurfaceRow(
	theme: PancodeTheme,
	row: PanesManagerSurfaceRow,
	selected: boolean,
	armed: boolean,
	width: number,
): string {
	const indent = row.nested ? `  ${theme.fg("separator", row.treeGuide)}` : "";
	const mark = theme.fg(statusToken(row.status), SURFACE_MARKS[row.status]);
	const focusMark = row.focused ? `${theme.fg("accent", GLYPH.cursor)} ` : "";
	const titleTone: PancodeToken = armed ? "warning" : row.hidden ? "annotation" : "fieldValue";
	const titleText = theme.fg(titleTone, row.title);
	const badges = formatBadges(theme, row);
	const cwdRoom = Math.max(0, Math.min(28, Math.floor(width * 0.25)));
	const cwdText = row.cwd.length > 0 && cwdRoom >= 8 ? theme.fg("annotation", fitPathLabel(row.cwd, cwdRoom)) : "";
	const rightParts = [badges, cwdText].filter((part) => part.length > 0);
	const right = rightParts.join(theme.fg("separator", ` ${GLYPH.sep} `));
	const left = `${indent}${focusMark}${mark} ${titleText}`;
	return selectionRow(theme, { focused: selected, label: left, meta: right, width })[0] ?? "";
}

function buildActionBar(
	theme: PancodeTheme,
	row: PanesManagerSurfaceRow | null,
	mode: ManagerMode,
	busy: boolean,
	confirmCloseId: string | null,
	hasShellToggle: boolean,
	width: number,
): { readonly line: string; readonly hits: ButtonHit[] } {
	if (mode === "rename") {
		const hint = theme.fg("annotation", "Enter saves (empty restores auto title)  Esc cancels");
		return { line: truncateToWidth(hint, width, GLYPH.ellipsis, false), hits: [] };
	}
	if (mode === "move") {
		const hint = theme.fg("annotation", "1-5 or Enter moves without restart  Esc cancels");
		return { line: truncateToWidth(hint, width, GLYPH.ellipsis, false), hits: [] };
	}

	const hideGuard = row ? guardHideToggle(row) : { allowed: false as const, reason: "" };
	const closeGuard = row ? guardCloseSurface(row) : { allowed: false as const, reason: "" };
	const closeArmed = row !== null && confirmCloseId === row.surfaceId;

	const buttons: ReadonlyArray<{
		readonly action: ActionId;
		readonly label: string;
		readonly disabled: boolean;
		readonly armed?: boolean;
	}> = [
		{ action: "focus", label: "[Focus]", disabled: busy || row === null || row.isSelf },
		{ action: "hide", label: row?.hidden ? "[Show]" : "[Hide]", disabled: busy || row === null || !hideGuard.allowed },
		{ action: "move", label: "[Move]", disabled: busy || row === null },
		{ action: "rename", label: "[Rename]", disabled: busy || row === null },
		{ action: "close", label: "[Close]", disabled: busy || row === null || !closeGuard.allowed, armed: closeArmed },
		{ action: "shell", label: "[Shell]", disabled: busy || !hasShellToggle },
	];

	const hits: ButtonHit[] = [];
	const gap = "  ";
	const gapW = visibleWidth(gap);
	let out = "";
	let col = 0;

	for (const button of buttons) {
		const painted = button.disabled
			? theme.fg("annotation", button.label)
			: button.armed
				? theme.style("warning", button.label, { bold: true })
				: theme.fg("keyboardHint", button.label);
		const w = visibleWidth(painted);
		const sepW = out.length > 0 ? gapW : 0;
		if (col + sepW + w > width) break;
		if (out.length > 0) {
			out += gap;
			col += gapW;
		}
		hits.push({ startX: col, endX: col + w, action: button.action, disabled: button.disabled });
		out += painted;
		col += w;
	}

	return { line: out, hits };
}

function renderPanesManagerBody(state: RenderSnapshotState, width: number): RenderBodyOutput {
	const w = Math.max(10, width);
	const theme = pancodeTheme();
	const rowHits = new Map<number, number>();
	const lines: string[] = [];

	// Row 0: Header / summary
	lines.push(formatSummaryLine(theme, state.model, state.loading, w));

	const maxBodyLines = Math.max(3, state.bodyRowsBudget - 3);

	if (state.mode === "rename" && state.renameState !== null) {
		const prompt = `${theme.fg("fieldValue", "Rename tab:")} ${state.renameState.value}${theme.fg("accent", "_")}`;
		lines.push(truncateToWidth(prompt, w, GLYPH.ellipsis, false));
		lines.push(
			truncateToWidth(
				theme.fg("annotation", "Leave empty and press Enter to restore the automatic title."),
				w,
				GLYPH.ellipsis,
				false,
			),
		);
	} else if (state.mode === "move" && state.moveSourceRow !== null) {
		lines.push(
			truncateToWidth(
				theme.fg("fieldValue", `Move '${state.moveSourceRow.title}' without restart:`),
				w,
				GLYPH.ellipsis,
				false,
			),
		);
		for (let i = 0; i < state.moveOptions.length; i += 1) {
			const opt = state.moveOptions[i];
			if (!opt) continue;
			const disabled = opt.disabledReason !== undefined;
			const keyText = theme.fg(disabled ? "annotation" : "keyboardHint", opt.key);
			const labelText = theme.fg(disabled ? "annotation" : "fieldValue", opt.label);
			const right = opt.disabledReason ? theme.fg("annotation", opt.disabledReason) : "";
			rowHits.set(lines.length, i);
			lines.push(
				selectionRow(theme, {
					focused: i === state.moveSelected,
					label: `${keyText}  ${labelText}`,
					meta: right,
					width: w,
					...(disabled ? { disabled: true } : {}),
				})[0] ?? "",
			);
		}
	} else if (state.model === null || state.model.rows.length === 0) {
		lines.push(
			truncateToWidth(
				theme.fg("annotation", state.loading ? "" : "No tabs or panes reported by the PanCode window."),
				w,
				GLYPH.ellipsis,
				false,
			),
		);
	} else {
		const activeRowIdx = state.model.selectableIndices[state.selectedIndex] ?? 0;
		const [start, end] = centeredWindow(state.model.rows.length, activeRowIdx, maxBodyLines);
		const surfaceIndexByRow = new Map<number, number>();
		for (let s = 0; s < state.model.selectableIndices.length; s += 1) {
			const r = state.model.selectableIndices[s];
			if (r !== undefined) surfaceIndexByRow.set(r, s);
		}
		for (let r = start; r < end; r += 1) {
			const row = state.model.rows[r];
			if (!row) continue;
			if (row.kind === "section") {
				lines.push(truncateToWidth(theme.fg("annotation", `── ${row.label} ──`), w, GLYPH.ellipsis, false));
				continue;
			}
			const selIdx = surfaceIndexByRow.get(r);
			if (selIdx !== undefined) rowHits.set(lines.length, selIdx);
			const isSelected = selIdx === state.selectedIndex;
			const isArmed = state.confirmCloseId === row.surfaceId;
			lines.push(renderSurfaceRow(theme, row, isSelected, isArmed, w));
		}
	}

	// Row N-2: Status / feedback / close-confirmation banner
	if (state.banner !== null) {
		const tone: PancodeToken =
			state.banner.tone === "error" ? "error" : state.banner.tone === "warning" ? "warning" : "notice";
		lines.push(truncateToWidth(theme.fg(tone, state.banner.text), w, GLYPH.ellipsis, false));
	} else {
		lines.push("");
	}

	// Row N-1: Clickable action bar
	const bar = buildActionBar(
		theme,
		state.currentRow,
		state.mode,
		state.busy,
		state.confirmCloseId,
		state.hasShellToggle,
		w,
	);
	const actionBarY = lines.length;
	lines.push(bar.line);

	return { lines, rowHits, actionBarY, buttonHits: bar.hits };
}

async function executeMoveRequest(
	sourcePaneId: string,
	option: MoveDestinationOption,
	liveSelfPaneId: string | null,
	liveSelfTabId: string | null,
	controlOptions: PantermControlOptions,
): Promise<PantermControlResult<{ tabId: string; paneId: string }> | { readonly ok: false; readonly warning: string }> {
	switch (option.id) {
		case "tab":
			return placePantermPane({ source: sourcePaneId, where: "tab", focus: true }, controlOptions);
		case "parked":
			return placePantermPane({ source: sourcePaneId, where: "parked", focus: false }, controlOptions);
		case "right":
		case "down":
			if (liveSelfPaneId === null) return { ok: false, warning: "Current pane unknown" };
			return placePantermPane(
				{ source: sourcePaneId, where: option.id, target: liveSelfPaneId, ratio: 0.5, focus: true },
				controlOptions,
			);
		case "float":
			if (liveSelfTabId === null) return { ok: false, warning: "Current tab unknown" };
			return placePantermPane(
				{
					source: sourcePaneId,
					where: "float",
					target: liveSelfTabId,
					rect: DEFAULT_FLOAT_RECT,
					focus: true,
				},
				controlOptions,
			);
	}
}

class PanesManagerBody implements Component, RowBudgetedBody {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly controlOptions: PantermControlOptions;
	private readonly selfPaneId: string | null;
	private disposed = false;
	private loading = true;
	private busy = false;
	private mode: ManagerMode = "list";
	private model: PanesManagerModel | null = null;
	private selectedIndex = 0;
	private selectedSurfaceId: string | null = null;
	private moveSelected = 0;
	private moveOptions: ReadonlyArray<MoveDestinationOption> = [];
	private moveSourceRow: PanesManagerSurfaceRow | null = null;
	private renameState: RenameBufferState | null = null;
	private confirmCloseId: string | null = null;
	private banner: BannerMessage | null = null;
	private bodyRowsBudget = DEFAULT_LIST_ROWS + 3;
	private unsubscribe: (() => void) | null = null;
	private rowHits = new Map<number, number>();
	private actionBarY = -1;
	private buttonHits: ReadonlyArray<ButtonHit> = [];
	private lastClick: { readonly index: number; readonly at: number } | null = null;

	constructor(
		private readonly tui: TUI,
		private readonly options: OpenPanesManagerOverlayOptions,
	) {
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.controlOptions = { env: this.env, platform: this.platform };
		this.selfPaneId = directPantermWorkspacePaneId(this.env);
	}

	get keyboardScope(): "browse" | "edit" {
		return this.mode === "rename" ? "edit" : "browse";
	}

	get hasPendingInput(): boolean {
		return this.mode === "rename" || this.confirmCloseId !== null;
	}

	setBodyRows(rows: number): void {
		this.bodyRowsBudget = Math.max(5, Math.floor(rows));
	}

	start(): void {
		void this.startSubscription();
	}

	dispose(): void {
		this.disposed = true;
		this.unsubscribe?.();
		this.unsubscribe = null;
		this.model = null;
	}

	private requestRender(): void {
		this.options.requestRender?.();
		this.tui.requestRender();
	}

	private selectableRows(): PanesManagerSurfaceRow[] {
		if (!this.model) return [];
		const out: PanesManagerSurfaceRow[] = [];
		for (const idx of this.model.selectableIndices) {
			const row = this.model.rows[idx];
			if (row?.kind === "surface") out.push(row);
		}
		return out;
	}

	private currentRow(): PanesManagerSurfaceRow | null {
		const list = this.selectableRows();
		if (list.length === 0) return null;
		const clamped = Math.max(0, Math.min(this.selectedIndex, list.length - 1));
		return list[clamped] ?? null;
	}

	private setBanner(tone: BannerMessage["tone"], text: string): void {
		this.banner = { tone, text };
		this.requestRender();
	}

	private applySnapshot(
		surfaces: ReadonlyArray<PantermWindowSurface | PantermSurface>,
		layout?: ReadonlyArray<PantermPaneRect>,
	): void {
		if (this.disposed) return;
		this.loading = false;
		this.model = buildPanesManagerRows(surfaces, {
			selfPaneId: this.selfPaneId,
			...(layout !== undefined ? { layout } : {}),
		});
		const list = this.selectableRows();
		if (list.length === 0) {
			this.selectedIndex = 0;
			this.selectedSurfaceId = null;
			this.confirmCloseId = null;
		} else if (this.selectedSurfaceId !== null) {
			const found = list.findIndex((row) => row.surfaceId === this.selectedSurfaceId);
			if (found >= 0) {
				this.selectedIndex = found;
			} else {
				this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, list.length - 1));
				this.selectedSurfaceId = list[this.selectedIndex]?.surfaceId ?? null;
				this.confirmCloseId = null;
			}
		} else {
			const selfIdx = list.findIndex((row) => row.isSelf);
			this.selectedIndex = selfIdx >= 0 ? selfIdx : 0;
			this.selectedSurfaceId = list[this.selectedIndex]?.surfaceId ?? null;
		}
		this.requestRender();
	}

	private async refreshLegacy(): Promise<void> {
		const [listed, layout] = await Promise.all([
			listPantermWindow(this.controlOptions),
			layoutPantermPanes(this.controlOptions),
		]);
		if (this.disposed) return;
		if (!listed.ok) {
			this.loading = false;
			this.setBanner("error", listed.error);
			return;
		}
		this.applySnapshot(listed.surfaces, layout.ok ? layout.panes : undefined);
	}

	private async startSubscription(): Promise<void> {
		const watched = await watchPantermWindow((surfaces) => this.applySnapshot(surfaces), {
			...this.controlOptions,
			onEnd: (why) => {
				if (!this.disposed) this.setBanner("warning", `Window stream ended: ${why.error}`);
			},
		});
		if (this.disposed) {
			if (watched.ok) watched.unsubscribe();
			return;
		}
		if (watched.ok) {
			this.unsubscribe = watched.unsubscribe;
			return;
		}
		if (!unknownPantermRequest(watched)) {
			this.loading = false;
			this.setBanner("error", watched.error);
			return;
		}
		const events = await subscribePantermEvents(() => void this.refreshLegacy(), {
			...this.controlOptions,
			onEnd: (why) => {
				if (!this.disposed) this.setBanner("warning", `Window events ended: ${why.error}`);
			},
		});
		if (this.disposed) {
			if (events.ok) events.unsubscribe();
			return;
		}
		if (events.ok) this.unsubscribe = events.unsubscribe;
		await this.refreshLegacy();
	}

	private async runMutation(fn: () => Promise<void>): Promise<void> {
		if (this.busy || this.disposed) return;
		this.busy = true;
		this.requestRender();
		try {
			await fn();
		} catch (error) {
			if (!this.disposed) this.setBanner("error", errorText(error));
		} finally {
			this.busy = false;
			if (!this.disposed) this.requestRender();
		}
	}

	private moveSelection(delta: number): boolean {
		const list = this.selectableRows();
		if (list.length === 0) return false;
		const next = Math.max(0, Math.min(list.length - 1, this.selectedIndex + delta));
		if (next === this.selectedIndex) return false;
		this.selectedIndex = next;
		this.selectedSurfaceId = list[next]?.surfaceId ?? null;
		this.confirmCloseId = null;
		this.banner = null;
		this.requestRender();
		return true;
	}

	private jumpSelection(edge: "first" | "last"): void {
		const list = this.selectableRows();
		if (list.length === 0) return;
		const next = edge === "first" ? 0 : list.length - 1;
		if (next === this.selectedIndex) return;
		this.selectedIndex = next;
		this.selectedSurfaceId = list[next]?.surfaceId ?? null;
		this.confirmCloseId = null;
		this.banner = null;
		this.requestRender();
	}

	private focusRow(row: PanesManagerSurfaceRow): void {
		this.confirmCloseId = null;
		if (row.isSelf) {
			this.setBanner("info", "Already focused");
			return;
		}
		void this.runMutation(async () => {
			if (row.hidden) {
				const shown = await showPantermTab(row.tabId, this.controlOptions);
				if (this.disposed) return;
				if (!shown.ok) {
					this.setBanner("error", shown.error);
					return;
				}
			}
			const focused = await focusPantermTab(row.surfaceId, this.controlOptions);
			if (this.disposed) return;
			if (!focused.ok) {
				this.setBanner("error", focused.error);
				return;
			}
			this.options.onClose();
		});
	}

	private toggleHideRow(row: PanesManagerSurfaceRow): void {
		this.confirmCloseId = null;
		const guard = guardHideToggle(row);
		if (!guard.allowed) {
			this.setBanner("warning", guard.reason);
			return;
		}
		void this.runMutation(async () => {
			const result = row.hidden
				? await showPantermTab(row.tabId, this.controlOptions)
				: row.isTabRow
					? await hidePantermTab(row.tabId, this.controlOptions)
					: await placePantermPane({ source: row.paneId, where: "parked", focus: false }, this.controlOptions);
			if (this.disposed) return;
			if (!result.ok) {
				this.setBanner("error", result.error);
				return;
			}
			this.banner = { tone: "info", text: row.hidden ? `Shown '${row.title}'.` : `Hidden '${row.title}'.` };
		});
	}

	private openMovePicker(row: PanesManagerSurfaceRow): void {
		this.confirmCloseId = null;
		this.banner = null;
		this.moveSourceRow = row;
		this.moveOptions = buildMoveDestinations(
			row,
			this.model?.selfPaneId ?? this.selfPaneId,
			this.model?.selfTabId ?? null,
		);
		const firstEnabled = this.moveOptions.findIndex((opt) => opt.disabledReason === undefined);
		this.moveSelected = firstEnabled >= 0 ? firstEnabled : 0;
		this.mode = "move";
		this.requestRender();
	}

	private executeMoveOption(option: MoveDestinationOption): void {
		const source = this.moveSourceRow;
		if (!source) {
			this.mode = "list";
			this.requestRender();
			return;
		}
		if (option.disabledReason !== undefined) {
			this.setBanner("warning", option.disabledReason);
			return;
		}
		const liveSelfPaneId = this.model?.selfPaneId ?? this.selfPaneId;
		const liveSelfTabId = this.model?.selfTabId ?? null;
		this.mode = "list";
		this.moveSourceRow = null;
		void this.runMutation(async () => {
			const result = await executeMoveRequest(source.paneId, option, liveSelfPaneId, liveSelfTabId, this.controlOptions);
			if (this.disposed) return;
			if (!result.ok) {
				if ("warning" in result) this.setBanner("warning", result.warning);
				else this.setBanner("error", result.error);
				return;
			}
			this.banner = { tone: "info", text: `Moved '${source.title}' (${option.label.toLowerCase()}).` };
		});
	}

	private commitRename(): void {
		const state = this.renameState;
		this.renameState = null;
		this.mode = "list";
		if (!state) {
			this.requestRender();
			return;
		}
		const trimmed = state.value.trim();
		void this.runMutation(async () => {
			const result = await titlePantermTab(state.tabId, trimmed, this.controlOptions);
			if (this.disposed) return;
			if (!result.ok) {
				this.setBanner("error", result.error);
				return;
			}
			this.banner = {
				tone: "info",
				text: trimmed.length > 0 ? `Renamed tab to '${trimmed}'.` : "Restored automatic tab title.",
			};
		});
	}

	private closeRow(row: PanesManagerSurfaceRow): void {
		const guard = guardCloseSurface(row);
		if (!guard.allowed) {
			this.confirmCloseId = null;
			this.setBanner("warning", guard.reason);
			return;
		}
		if (!row.exited && this.confirmCloseId !== row.surfaceId) {
			this.confirmCloseId = row.surfaceId;
			this.setBanner("warning", `Press x or click [Close] again to close running '${row.title}'.`);
			return;
		}
		this.confirmCloseId = null;
		void this.runMutation(async () => {
			const result = await closePantermSurface(row.surfaceId, this.controlOptions);
			if (this.disposed) return;
			if (!result.ok) {
				this.setBanner("error", result.error);
				return;
			}
			this.banner = { tone: "info", text: `Closed '${row.title}'.` };
		});
	}

	private dispatchAction(action: ActionId): void {
		if (action === "shell") {
			this.confirmCloseId = null;
			if (!this.options.onToggleShell) {
				this.setBanner("info", "Quick shell is unavailable in this session.");
				return;
			}
			this.options.onToggleShell();
			this.requestRender();
			return;
		}
		const row = this.currentRow();
		if (!row) return;
		switch (action) {
			case "focus":
				this.focusRow(row);
				break;
			case "hide":
				this.toggleHideRow(row);
				break;
			case "move":
				this.openMovePicker(row);
				break;
			case "rename":
				this.confirmCloseId = null;
				this.banner = null;
				this.renameState = createRenameBuffer(row);
				this.mode = "rename";
				this.requestRender();
				break;
			case "close":
				this.closeRow(row);
				break;
		}
	}

	private handleRenameKey(data: string): void {
		if (matchesKey(data, "escape")) {
			this.renameState = null;
			this.mode = "list";
			this.banner = null;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			this.commitRename();
			return;
		}
		if (this.renameState !== null) {
			const next = applyRenameInput(this.renameState, data);
			if (next !== null) {
				this.renameState = next;
				this.requestRender();
			}
		}
	}

	private handleMoveKey(data: string): void {
		if (matchesKey(data, "escape") || data === "q") {
			this.mode = "list";
			this.moveSourceRow = null;
			this.banner = null;
			this.requestRender();
			return;
		}
		if (matchesKey(data, "up") || data === "k") {
			this.moveSelected = Math.max(0, this.moveSelected - 1);
			this.requestRender();
			return;
		}
		if (matchesKey(data, "down") || data === "j") {
			this.moveSelected = Math.min(Math.max(0, this.moveOptions.length - 1), this.moveSelected + 1);
			this.requestRender();
			return;
		}
		if (matchesKey(data, "enter")) {
			const opt = this.moveOptions[this.moveSelected];
			if (opt) this.executeMoveOption(opt);
			return;
		}
		const byKey = this.moveOptions.find((opt) => opt.key === data);
		if (byKey) this.executeMoveOption(byKey);
	}

	private handleListKey(data: string): void {
		if (data !== "x" && this.confirmCloseId !== null) {
			this.confirmCloseId = null;
			this.banner = null;
		}
		if (matchesKey(data, "escape") || data === "q") {
			this.options.onClose();
			return;
		}
		if (matchesKey(data, "up") || data === "k") this.moveSelection(-1);
		else if (matchesKey(data, "down") || data === "j") this.moveSelection(1);
		else if (matchesKey(data, "pageUp")) this.moveSelection(-Math.max(1, this.bodyRowsBudget - 4));
		else if (matchesKey(data, "pageDown")) this.moveSelection(Math.max(1, this.bodyRowsBudget - 4));
		else if (matchesKey(data, "home")) this.jumpSelection("first");
		else if (matchesKey(data, "end")) this.jumpSelection("last");
		else if (matchesKey(data, "enter") || data === "f") this.dispatchAction("focus");
		else if (data === "h") this.dispatchAction("hide");
		else if (data === "m") this.dispatchAction("move");
		else if (data === "r") this.dispatchAction("rename");
		else if (data === "x") this.dispatchAction("close");
		else if (data === "~" || data === "`") this.dispatchAction("shell");
	}

	handleInput(data: string): void {
		if (this.disposed || isKeyRelease(data)) return;
		if (this.mode === "rename") {
			this.handleRenameKey(data);
			return;
		}
		if (this.mode === "move") {
			if (isKeyRepeat(data) && !matchesKey(data, "up") && !matchesKey(data, "down")) return;
			this.handleMoveKey(data);
			return;
		}
		if (
			isKeyRepeat(data) &&
			!matchesKey(data, "up") &&
			!matchesKey(data, "down") &&
			!matchesKey(data, "pageUp") &&
			!matchesKey(data, "pageDown") &&
			data !== "j" &&
			data !== "k"
		) {
			return;
		}
		this.handleListKey(data);
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed || event.shift || event.ctrl || event.alt) return undefined;
		if (event.type === "wheel") {
			const delta = event.wheelDelta ?? 0;
			if (this.mode === "list" && delta !== 0) {
				return { handled: true, render: this.moveSelection(delta < 0 ? -1 : 1) };
			}
			return { handled: true, render: false };
		}
		if (event.button !== "left") return undefined;
		if (event.type === "release") {
			return event.y === this.actionBarY || this.rowHits.has(event.y) ? { handled: true, render: false } : undefined;
		}
		if (event.type !== "press") return undefined;

		if (event.y === this.actionBarY) {
			const hit = this.buttonHits.find((b) => event.x >= b.startX && event.x < b.endX);
			if (hit) {
				if (!hit.disabled) this.dispatchAction(hit.action);
				return { handled: true, render: true };
			}
			return { handled: true, render: false };
		}

		if (this.mode === "move") {
			const optIdx = this.rowHits.get(event.y);
			if (optIdx !== undefined) {
				const opt = this.moveOptions[optIdx];
				if (opt) this.executeMoveOption(opt);
				return { handled: true, render: true };
			}
			this.mode = "list";
			this.moveSourceRow = null;
			this.banner = null;
			return { handled: true, render: true };
		}

		if (this.mode === "list") {
			const idx = this.rowHits.get(event.y);
			if (idx === undefined) return undefined;
			const target = this.selectableRows()[idx];
			if (!target) return undefined;
			const now = Date.now();
			if (this.lastClick !== null && this.lastClick.index === idx && now - this.lastClick.at <= DOUBLE_CLICK_MS) {
				this.lastClick = null;
				this.selectedIndex = idx;
				this.selectedSurfaceId = target.surfaceId;
				this.focusRow(target);
				return { handled: true, render: true };
			}
			if (this.selectedIndex !== idx) {
				this.selectedIndex = idx;
				this.selectedSurfaceId = target.surfaceId;
				this.confirmCloseId = null;
				this.banner = null;
			}
			this.lastClick = { index: idx, at: now };
			return { handled: true, render: true };
		}

		return undefined;
	}

	render(width: number): string[] {
		const rendered = renderPanesManagerBody(
			{
				model: this.model,
				loading: this.loading,
				busy: this.busy,
				mode: this.mode,
				selectedIndex: this.selectedIndex,
				currentRow: this.currentRow(),
				moveSelected: this.moveSelected,
				moveOptions: this.moveOptions,
				moveSourceRow: this.moveSourceRow,
				renameState: this.renameState,
				confirmCloseId: this.confirmCloseId,
				banner: this.banner,
				bodyRowsBudget: this.bodyRowsBudget,
				hasShellToggle: this.options.onToggleShell !== undefined,
			},
			width,
		);
		this.rowHits = rendered.rowHits;
		this.actionBarY = rendered.actionBarY;
		this.buttonHits = rendered.buttonHits;
		return rendered.lines;
	}

	invalidate(): void {
		// Stateless render; frame re-renders directly.
	}
}

export function openPanesManagerOverlay(tui: TUI, options: OpenPanesManagerOverlayOptions): OverlayHandle {
	const inner = new PanesManagerBody(tui, options);
	const region = new MouseRegion(inner, (event) => inner.handleMouse(event));
	const body: Component & RowBudgetedBody = Object.assign(region, {
		get keyboardScope(): "browse" | "edit" {
			return inner.keyboardScope;
		},
		get hasPendingInput(): boolean {
			return inner.hasPendingInput;
		},
		setBodyRows(rows: number): void {
			inner.setBodyRows(rows);
		},
		handleInput(data: string): void {
			inner.handleInput(data);
		},
	});

	const showFrame = options.showOverlayFrame ?? showPancodeOverlayFrame;
	const footerHint = buildResponsiveHint(
		[
			{ key: `${GLYPH.up}${GLYPH.down}`, verb: "select" },
			{ key: "Enter", verb: "focus" },
			{ key: "h", verb: "hide/show" },
			{ key: "m", verb: "move" },
			{ key: "r", verb: "rename" },
			{ key: "x", verb: "close" },
			...(options.onToggleShell ? [{ key: "~", verb: "shell" }] : []),
		],
		{ key: "Esc", verb: "close" },
	);

	const handle = showFrame(tui, body, {
		markerId: "panes-manager",
		size: "half",
		title: "Panes & tabs",
		footerHint,
	});

	inner.start();

	return {
		...handle,
		hide(): void {
			inner.dispose();
			handle.hide();
		},
	};
}
