// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import { shortRefusal } from "../../core/route-jobs.js";
import { mainRoute } from "../../core/route-layers.js";
import type { RouteTarget } from "../../core/routes.js";
import { filterPickerRows } from "../../core/views/model-picker.js";
import type { ThinkingLevel } from "../../core/views/thinking-levels.js";
import type { ModelFit, ProvidersContract, RuntimeResolutionDiagnostic } from "../../domains/providers/index.js";
import { AGENT_ROLE_TOOLS_REQUIRED_REASON, supportsAgentRoleTools } from "../../domains/providers/index.js";
import type { Component, OverlayHandle, TUI } from "../../engine/tui.js";
import { getKeybindings, Input, matchesKey, wrapTextWithAnsi } from "../../engine/tui.js";
import { localKey } from "../keyboard-owner.js";
import {
	buildResponsiveHint,
	FILTER_HINT,
	formatRuntimeResolutionDiagnostic,
	type HintEntry,
	pancodeError,
	type RowBudgetedBody,
	showPancodeOverlayFrame,
	windowRows,
} from "../overlay-frame.js";
import type { SideUnit } from "../theme/index.js";
import { chip, emptyState, fitSides, GLYPH, padAnsi, pancodeTheme, positionRow } from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import { formatModelDetail } from "./model-selector-detail.js";
import type { ModelItemsResult, ModelOverlaySummary, ModelRefreshScope, ModelRow } from "./model-selector-model.js";
import { buildModelItems } from "./model-selector-model.js";
import type { ModelTableEntry } from "./model-selector-table.js";
import { modelTableLines } from "./model-selector-table.js";

const VISIBLE_ROWS = 10;

const TAB = "\t";

export interface ModelSelection {
	connection: string;
	model: string;
	thinkingLevel?: ThinkingLevel;
}

export interface OpenModelOverlayDeps {
	settings: Readonly<PancodeSettings>;
	/** Optional live settings resolver so refreshes pick up connection/config edits made while the overlay is open. */
	getSettings?: () => Readonly<PancodeSettings>;
	providers: ProvidersContract;
	/** Enter: use the row for this session. */
	onSelect: (ref: ModelSelection) => void;
	/** `s`: use the row for more jobs or keep it for longer, through the job card. */
	onSave?: (ref: ModelSelection) => void;
	/** What switching to the row costs this session's prompt cache, shown in its detail because Enter does not stop at the card. */
	switchCost?: (ref: ModelSelection) => string | null;
	onToggleFavorite?: (ref: ModelSelection, favorite: boolean) => void;
	onClose: () => void;
	/** What a pick would do to the turn in flight, asked on every frame so it stays true up to the Enter. */
	turnEffect?: () => string | null;
	/** The row to select on open, as `connection/model`, when the picker reopens on a pick the operator backed out of. */
	initialSelection?: string;
	/** Custom overlay title (defaults to "Models"). */
	title?: string;
	/** Active target to highlight instead of `main` (for non-main roles opened from `/routes`). */
	activeTarget?: RouteTarget | null;
	/** Require tool-calling support (default true; false for non-tool side roles). */
	requireTools?: boolean;
	/** Include non-orchestrator runtimes (for agents and specialized side roles). */
	allowAllRuntimes?: boolean;
	/** The picker chooses a model for one job: every model shows, the ones that suit it first, each with why. */
	fit?: () => (ref: RouteTarget) => ModelFit;
	/** What to say when no model can do that job. */
	noModel?: string;
}

/** Order the rows by how well they suit the job and carry each one's reason; those that cannot do it come last. */
function rowsForJob(result: ModelItemsResult, fitOf: (ref: RouteTarget) => ModelFit): ModelItemsResult {
	const rated = result.rows.map((row) => {
		if (row.model.length === 0) return { row: { ...row, fit: row.refusal ?? "" }, rank: Number.POSITIVE_INFINITY };
		const { refusal, reason, rank } = fitOf({ connection: row.connection, model: row.model, thinkingLevel: null });
		const why = refusal ?? (row.selectable ? null : (row.refusal ?? "cannot do this job"));
		if (why === null) return { row: { ...row, fit: reason }, rank };
		return { row: { ...row, fit: shortRefusal(why), selectable: false, refusal: why }, rank: Number.POSITIVE_INFINITY };
	});
	// Infinity minus Infinity is NaN, which a sort treats as equal only through this comparison.
	rated.sort((a, b) => (a.rank === b.rank ? 0 : a.rank < b.rank ? -1 : 1));
	return { ...result, rows: rated.map(({ row }) => row) };
}

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * The picker's summary row, fitted from whole units so it never ends on a cut chip: the mode leads in the accent
 * because Tab changes it and never drops; the data-class counts go first when space tightens, then the connection
 * count, then the current route, and the match count last. The current route is printed whole or not at all; the
 * selection's status row prints whichever route the cursor is on (#50).
 */
function summaryLine(
	summary: ModelOverlaySummary,
	mode: string,
	matches: number,
	active: string,
	width: number,
): string {
	const theme = pancodeTheme();
	const muted = (text: string): string => chip(theme, text, "muted");
	const classUnits: SideUnit[] = [
		...(summary.yoursModels > 0 ? [{ text: `${summary.yoursModels} yours`, drop: 1, paint: muted }] : []),
		...(summary.noRetentionModels && summary.noRetentionModels > 0
			? [{ text: `${summary.noRetentionModels} nothing kept`, drop: 1, paint: muted }]
			: []),
		...(summary.hostedModels > 0 ? [{ text: `${summary.hostedModels} hosted`, drop: 1, paint: muted }] : []),
	];
	const units: SideUnit[] = [
		{ text: mode, paint: (text) => chip(theme, text, "accent") },
		{
			text: `${matches} of ${plural(summary.totalModels, "model", "models")}`,
			drop: 5,
			paint: muted,
			shorter: [{ text: `${matches} of ${summary.totalModels}`, rank: 4.5 }],
		},
		{ text: plural(summary.connections, "connection", "connections"), drop: 2, paint: muted },
		...classUnits,
		{ text: `${GLYPH.ok} current ${active}`, drop: 3, paint: muted },
	];
	return fitSides(theme, units, [], width).trimEnd();
}

function refreshStatusLine(
	refreshing: ModelRefreshScope | null | undefined,
	error: RuntimeResolutionDiagnostic | null | undefined,
): string | null {
	if (refreshing)
		return refreshing === "all"
			? `refreshing all connections and model catalogs${GLYPH.ellipsis}`
			: `refreshing selected connection models${GLYPH.ellipsis}`;
	return error ? formatRuntimeResolutionDiagnostic(error) : null;
}

/** Rows the body spends outside the table rows: summary, header, divider, blank, two detail rows. */
const MODEL_CHROME_ROWS = 6;
const MODEL_MIN_VISIBLE_ROWS = 3;

/** Filter terminal `ModelRow`s through `filterPickerRows`, keeping each row's matched field for table highlighting (#61). */
function filterModelMatches(rows: ReadonlyArray<ModelRow>, query: string): ModelTableEntry[] {
	return filterPickerRows(rows, query).map(({ row, on }) => ({ row: row as ModelRow, on }));
}

function renderModelOverlayLines(input: {
	rows: ReadonlyArray<ModelRow>;
	summary: ModelOverlaySummary;
	selectedIndex: number;
	query: string;
	width: number;
	/** Rows the frame granted, or zero while unknown. */
	bodyRows?: number;
	showAll?: boolean;
	refreshing?: ModelRefreshScope | null;
	refreshError?: RuntimeResolutionDiagnostic | null;
	selectionError?: string | null;
	noModel?: string | undefined;
	switchCost?: (ref: ModelSelection) => string | null;
	selectedThinkingLevel?: ThinkingLevel;
	thinkingChosen?: boolean;
	preFiltered?: { allCount: number; matches: ModelTableEntry[]; hidden: number; selectableFiltered: number };
}): string[] {
	const width = Math.max(1, input.width);
	const theme = pancodeTheme();
	const query = input.query.trim();
	const searching = query.length > 0;
	let allCount: number;
	let matches: ModelTableEntry[];
	let hidden: number;
	let selectableFiltered: number;
	if (input.preFiltered !== undefined) {
		({ allCount, matches, hidden, selectableFiltered } = input.preFiltered);
	} else {
		const viewRows = input.showAll ? input.rows : input.rows.filter((row) => row.short);
		matches = filterModelMatches(viewRows, input.query);
		allCount = input.showAll
			? matches.length
			: searching
				? filterPickerRows(input.rows, input.query).length
				: input.rows.length;
		hidden = input.showAll ? 0 : Math.max(0, allCount - matches.length);
		selectableFiltered = matches.filter((entry) => entry.row.selectable).length;
	}
	const selectedIndex = Math.max(0, Math.min(input.selectedIndex, Math.max(0, matches.length - 1)));
	const selected = matches[selectedIndex]?.row ?? null;
	const active = input.summary.activeRef || "not configured";
	const viewLabel = input.showAll ? (input.rows[0]?.fit === undefined ? "all" : "best fit first") : "focus";
	const mode = searching ? `${viewLabel} ${GLYPH.sep} "${query}"` : viewLabel;
	const detailDepth = tierPolicy().pickerDetail;
	const lines = [summaryLine(input.summary, mode, selectableFiltered, active, width)];
	if (input.noModel !== undefined && !input.rows.some((row) => row.selectable)) {
		const down = input.rows.some((row) => !row.available) ? " One that is unavailable now may do it." : "";
		lines.push(...wrapTextWithAnsi(theme.fg("warning", `${input.noModel}${down}`), width));
	}
	if (input.summary.newerModelNotice) {
		lines.push(...wrapTextWithAnsi(theme.fg("annotation", input.summary.newerModelNotice), width).slice(0, 1));
	}
	const refreshLine = refreshStatusLine(input.refreshing, input.refreshError);
	if (refreshLine)
		lines.push(
			...wrapTextWithAnsi(input.refreshError ? pancodeError(refreshLine) : theme.fg("annotation", refreshLine), width),
		);
	if (input.selectionError) lines.push(...wrapTextWithAnsi(pancodeError(input.selectionError), width));
	const bodyRows = input.bodyRows !== undefined && input.bodyRows > 0 ? input.bodyRows : 0;
	// The detail is sized before the table: the tier decides how deep it goes (one status row, the key facts, or the
	// full pane), and the table windows into what that leaves, so a deeper tier shows fewer rows rather than a cut pane.
	const cost =
		selected?.selectable && input.switchCost
			? input.switchCost({ connection: selected.connection, model: selected.model })
			: null;
	const naturalDetail = selected
		? formatModelDetail(
				selected,
				width,
				Number.POSITIVE_INFINITY,
				cost,
				detailDepth,
				input.selectedThinkingLevel,
				input.thinkingChosen,
			).length
		: 1;
	// Header, divider, position row and the blank row above the detail.
	const budget =
		bodyRows > 0 ? Math.max(MODEL_MIN_VISIBLE_ROWS, bodyRows - lines.length - 4 - naturalDetail) : VISIBLE_ROWS;
	if (matches.length === 0) {
		lines.push(
			...emptyState(
				theme,
				searching ? "No models match the filter." : "No focused models.",
				width,
				searching
					? {
							remedy: hidden > 0 ? `Tab searches all ${allCount} matches, or Esc clears the filter` : "Esc clears the filter",
						}
					: { remedy: "Type to search, or press Tab to list every model" },
			),
		);
	} else {
		let { window, start, position } = windowRows(matches, selectedIndex, budget);
		let table = modelTableLines(window, selectedIndex - start, width, input.query);
		// A selected row that carries its connection or id onto continuation rows takes them from the table, not the detail.
		const extra = table.length - window.length - 2;
		if (bodyRows > 0 && extra > 0 && budget - extra >= MODEL_MIN_VISIBLE_ROWS) {
			({ window, start, position } = windowRows(matches, selectedIndex, budget - extra));
			table = modelTableLines(window, selectedIndex - start, width, input.query);
		}
		lines.push(...table);
		if (position !== null || hidden > 0) {
			lines.push(
				positionRow(
					theme,
					{
						start: position?.start ?? 1,
						end: position?.end ?? matches.length,
						total: matches.length,
						unit: "models",
						keys: [...(position !== null ? ["PgUp/PgDn page"] : []), ...(hidden > 0 ? [`Tab shows all ${allCount}`] : [])],
					},
					width,
				),
			);
		}
	}
	// With no budget known yet the detail renders whole, the way every other windowed body does. A short
	// dock gives the detail what the table leaves and cuts it with a mark, rather than overfilling the frame
	// and losing the rows below the table to the frame's own cut.
	const spare = bodyRows > 0 ? bodyRows - lines.length : Number.POSITIVE_INFINITY;
	if (spare >= 3) lines.push("");
	if (selected) {
		const room = Math.max(1, spare >= 3 ? spare - 1 : spare);
		lines.push(
			...formatModelDetail(selected, width, room, cost, detailDepth, input.selectedThinkingLevel, input.thinkingChosen),
		);
	} else lines.push(theme.fg("menuDescription", "no selected model"));
	return lines.map((line) => padAnsi(line, width, GLYPH.ellipsis));
}

interface ModelRefreshActions {
	selected?: (connectionId: string) => Promise<ModelItemsResult>;
	all?: () => Promise<ModelItemsResult>;
	requestRender?: () => void;
}

export class ModelOverlayView implements Component, RowBudgetedBody {
	private selectedIndex = 0;
	private query = "";
	private readonly queryInput = new Input();
	get keyboardScope(): "edit" | "browse" {
		return this.query ? "edit" : "browse";
	}
	undoInput(): boolean {
		this.queryInput.applyEdit("undo");
		this.query = this.queryInput.getValue();
		this.selectedIndex = 0;
		return true;
	}
	private showAll: boolean;
	private rows: ModelRow[];
	private summary: ModelOverlaySummary;
	private refreshing: ModelRefreshScope | null = null;
	private refreshError: RuntimeResolutionDiagnostic | null = null;
	private selectionError: string | null = null;
	private bodyRows = 0;
	private rowsEpoch = 0;
	private thinkingEpoch = 0;
	private readonly chosenThinking = new Map<string, ThinkingLevel>();
	private filterMemo: {
		epoch: number;
		query: string;
		showAll: boolean;
		allCount: number;
		matches: ModelTableEntry[];
		hidden: number;
		selectableFiltered: number;
	} | null = null;
	private renderMemo: { key: string; lines: string[] } | null = null;
	private readonly lifecycle = new AbortController();

	constructor(
		rows: ReadonlyArray<ModelRow>,
		summary: ModelOverlaySummary,
		private readonly onSelect: (ref: ModelSelection) => void,
		private readonly onToggleFavorite: ((ref: ModelSelection, favorite: boolean) => void) | undefined,
		private readonly onClose: () => void,
		private readonly refreshActions: ModelRefreshActions = {},
		private readonly turnEffect?: () => string | null,
		private readonly extras: Pick<OpenModelOverlayDeps, "onSave" | "switchCost" | "noModel"> & {
			activeThinkingLevel?: ThinkingLevel | null;
		} = {},
	) {
		this.showAll = extras.noModel !== undefined;
		this.rows = [...rows];
		this.summary = summary;
	}

	selectedValue(): string | null {
		return this.selectedRow()?.value ?? null;
	}

	setSelectedValue(value: string): void {
		this.restoreSelection(value);
	}

	replaceItems(result: ModelItemsResult, preferredValue: string | null = this.selectedValue()): void {
		if (this.lifecycle.signal.aborted) return;
		this.rows = [...result.rows];
		this.summary = result.summary;
		this.selectionError = null;
		this.rowsEpoch += 1;
		this.filterMemo = null;
		this.restoreSelection(preferredValue);
	}

	dispose(): void {
		if (!this.lifecycle.signal.aborted) this.lifecycle.abort();
	}

	isDisposed(): boolean {
		return this.lifecycle.signal.aborted;
	}

	private restoreSelection(preferredValue: string | null, expandIfHidden = true): void {
		const matches = this.filteredMatches();
		if (preferredValue) {
			const idx = matches.findIndex((entry) => entry.row.value === preferredValue);
			if (idx >= 0) {
				this.selectedIndex = idx;
				return;
			}
			if (
				expandIfHidden &&
				!this.showAll &&
				this.query.length === 0 &&
				this.rows.some((row) => row.value === preferredValue)
			) {
				this.showAll = true;
				this.filterMemo = null;
				const expandedIdx = this.filteredMatches().findIndex((entry) => entry.row.value === preferredValue);
				if (expandedIdx >= 0) {
					this.selectedIndex = expandedIdx;
					return;
				}
			}
		}
		this.selectedIndex = 0;
	}

	private filteredSet(): {
		allCount: number;
		matches: ModelTableEntry[];
		hidden: number;
		selectableFiltered: number;
	} {
		const cached = this.filterMemo;
		if (cached && cached.epoch === this.rowsEpoch && cached.query === this.query && cached.showAll === this.showAll) {
			return cached;
		}
		// Filter runs over the current view (short or all) so Tab stays meaningful while searching (#61).
		const viewRows = this.showAll ? this.rows : this.rows.filter((row) => row.short);
		const matches = filterModelMatches(viewRows, this.query);
		const allCount = this.showAll
			? matches.length
			: this.query.trim().length > 0
				? filterPickerRows(this.rows, this.query).length
				: this.rows.length;
		const hidden = this.showAll ? 0 : Math.max(0, allCount - matches.length);
		const selectableFiltered = matches.filter((entry) => entry.row.selectable).length;
		const next = {
			epoch: this.rowsEpoch,
			query: this.query,
			showAll: this.showAll,
			allCount,
			matches,
			hidden,
			selectableFiltered,
		};
		this.filterMemo = next;
		return next;
	}

	private filteredMatches(): ModelTableEntry[] {
		return this.filteredSet().matches;
	}

	private selectedRow(): ModelRow | null {
		return this.filteredMatches()[this.selectedIndex]?.row ?? null;
	}

	/** Selected thinking level for `row`: operator's Left/Right choice, else active route's level when supported (#61). */
	private effectiveThinkingLevel(row: ModelRow | null): ThinkingLevel | undefined {
		if (!row || row.thinkingLevels.length === 0) return undefined;
		const picked = this.chosenThinking.get(row.value);
		if (picked !== undefined && row.thinkingLevels.includes(picked)) return picked;
		const active = this.extras.activeThinkingLevel;
		if (active !== undefined && active !== null && row.thinkingLevels.includes(active)) return active;
		const candidate = row.thinkingEffectiveLevel ?? row.thinking;
		const current = row.thinkingLevels.find((level) => level === candidate);
		return current ?? row.thinkingLevels[0];
	}

	private stepThinking(delta: -1 | 1): void {
		const row = this.selectedRow();
		if (!row || row.thinkingLevels.length <= 1) return;
		const current = this.effectiveThinkingLevel(row);
		const index = current !== undefined ? row.thinkingLevels.indexOf(current) : 0;
		const nextIndex = Math.max(0, Math.min(row.thinkingLevels.length - 1, (index < 0 ? 0 : index) + delta));
		const nextLevel = row.thinkingLevels[nextIndex];
		if (nextLevel === undefined) return;
		this.chosenThinking.set(row.value, nextLevel);
		this.thinkingEpoch += 1;
		this.selectionError = null;
		this.refreshActions.requestRender?.();
	}

	private selectionFor(row: ModelRow): ModelSelection {
		const picked = this.chosenThinking.get(row.value);
		const thinkingLevel = picked !== undefined && row.thinkingLevels.includes(picked) ? picked : undefined;
		return {
			connection: row.connection,
			model: row.model,
			...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
		};
	}

	private move(delta: number): void {
		this.selectionError = null;
		const count = this.filteredMatches().length;
		if (count === 0) {
			this.selectedIndex = 0;
			return;
		}
		this.selectedIndex = (this.selectedIndex + delta + count) % count;
	}

	private clearQuery(): void {
		if (this.query.length === 0) return;
		this.selectionError = null;
		this.query = "";
		this.queryInput.setValue("");
		this.selectedIndex = 0;
	}

	private toggleShowAll(): void {
		const current = this.selectedValue();
		this.selectionError = null;
		this.showAll = !this.showAll;
		this.filterMemo = null;
		// Keep the query and the selected value across Tab; fall back to row 0 only when absent from the new view (#61).
		this.restoreSelection(current, false);
	}

	private toggleFavorite(): void {
		const row = this.selectedRow();
		if (!row?.selectable || !this.onToggleFavorite) return;
		const nextFavorite = !(row.favorite === true || row.mark === "favorite");
		row.favorite = nextFavorite;
		if (row.mark !== "active") {
			if (nextFavorite) {
				row.mark = "favorite";
				row.short = true;
			} else if (row.mark === "favorite") {
				row.mark = row.recent ? "recent" : row.defaultModel || row.focusPinned ? "default" : null;
				if (row.mark === null) row.short = false;
			}
		}
		this.rowsEpoch += 1;
		this.filterMemo = null;
		const remaining = this.filteredMatches().length;
		this.selectedIndex = Math.max(0, Math.min(this.selectedIndex, Math.max(0, remaining - 1)));
		this.onToggleFavorite({ connection: row.connection, model: row.model }, nextFavorite);
	}

	refresh(scope: ModelRefreshScope): void {
		void this.runRefresh(scope);
	}

	private async runRefresh(scope: ModelRefreshScope): Promise<void> {
		if (this.refreshing || this.lifecycle.signal.aborted) return;
		const signal = this.lifecycle.signal;
		const selected = this.selectedRow();
		if (scope === "all" && !this.refreshActions.all) return;
		if (scope === "selected" && (!this.refreshActions.selected || !selected?.connection)) return;
		this.refreshing = scope;
		this.refreshError = null;
		this.selectionError = null;
		this.refreshActions.requestRender?.();
		try {
			const next =
				scope === "all"
					? await this.refreshActions.all?.()
					: await this.refreshActions.selected?.(selected?.connection ?? "");
			if (signal.aborted) return;
			// Read the selection after the probe finishes so navigation during the refresh is never undone (#61).
			if (next) this.replaceItems(next, this.selectedValue());
		} catch (err) {
			if (signal.aborted) return;
			this.refreshError = {
				severity: "error",
				code: "probe-failed",
				message: err instanceof Error ? err.message : String(err),
			};
		} finally {
			this.refreshing = null;
			if (!signal.aborted) this.refreshActions.requestRender?.();
		}
	}

	setBodyRows(rows: number): void {
		this.bodyRows = Math.max(0, Math.floor(rows));
	}

	render(width: number): string[] {
		const effect = this.turnEffect?.() ?? null;
		const key = [
			width,
			this.bodyRows,
			skinEpoch(),
			tierRevision(),
			effect ?? "",
			this.rowsEpoch,
			this.thinkingEpoch,
			this.selectedIndex,
			this.query,
			this.showAll ? 1 : 0,
			this.refreshing ?? "",
			this.refreshError ? `${this.refreshError.code}:${this.refreshError.message}` : "",
			this.selectionError ?? "",
		].join("\0");
		if (this.renderMemo?.key === key) return this.renderMemo.lines;
		const list = this.renderList(width, effect === null ? this.bodyRows : Math.max(0, this.bodyRows - 1));
		const lines = effect === null ? list : [padAnsi(pancodeTheme().fg("accent", effect), width, GLYPH.ellipsis), ...list];
		this.renderMemo = { key, lines };
		return lines;
	}

	private renderList(width: number, bodyRows: number): string[] {
		const { allCount, matches, hidden, selectableFiltered } = this.filteredSet();
		const selected = matches[Math.max(0, Math.min(this.selectedIndex, Math.max(0, matches.length - 1)))]?.row ?? null;
		const selectedThinkingLevel = this.effectiveThinkingLevel(selected);
		const picked = selected !== null ? this.chosenThinking.get(selected.value) : undefined;
		const thinkingChosen = picked !== undefined && selected?.thinkingLevels.includes(picked) === true;
		return renderModelOverlayLines({
			rows: this.rows,
			summary: this.summary,
			selectedIndex: this.selectedIndex,
			query: this.query,
			width,
			bodyRows,
			showAll: this.showAll,
			refreshing: this.refreshing,
			refreshError: this.refreshError,
			selectionError: this.selectionError,
			noModel: this.extras.noModel,
			preFiltered: { allCount, matches, hidden, selectableFiltered },
			...(selectedThinkingLevel !== undefined ? { selectedThinkingLevel } : {}),
			...(thinkingChosen ? { thinkingChosen: true } : {}),
			...(this.extras.switchCost ? { switchCost: this.extras.switchCost } : {}),
		});
	}

	invalidate(): void {
		this.renderMemo = null;
	}

	/** While a query is typed, s, r, R and * type into it, and Esc clears it instead of closing. */
	railHint(innerWidth: number): string {
		const use: HintEntry = this.extras.noModel
			? { key: "Enter", verb: "choose" }
			: { key: "Enter", verb: "use this session", short: "use" };
		const thinking: HintEntry[] =
			(this.selectedRow()?.thinkingLevels.length ?? 0) > 1 ? [{ key: GLYPH.leftRight, verb: "thinking" }] : [];
		// A narrow rail keeps its last extras, so r and R lead here to be the first to go.
		return this.query.length > 0
			? buildResponsiveHint([FILTER_HINT, use, ...thinking, { key: "Tab", verb: "focus/all" }], "clear filter")(innerWidth)
			: buildResponsiveHint([
					{ key: "r", verb: "refresh connection", short: "refresh" },
					{ key: "R", verb: "refresh all" },
					FILTER_HINT,
					use,
					...thinking,
					...(this.extras.onSave ? [{ key: "s", verb: "use for more", short: "more" }] : []),
					{ key: "Tab", verb: "focus/all" },
					{ key: "*", verb: "fav" },
				])(innerWidth);
	}

	handleInput(data: string): void {
		data = localKey(data);
		if (this.lifecycle.signal.aborted) return;
		if (matchesKey(data, "escape")) {
			if (this.query) this.clearQuery();
			else this.onClose();
			this.refreshActions.requestRender?.();
			return;
		}
		const kb = getKeybindings();
		if (kb.matches(data, "tui.select.up")) {
			this.move(-1);
			return;
		}
		if (kb.matches(data, "tui.select.down")) {
			this.move(1);
			return;
		}
		// Left and Right always step the selected row's thinking level, even while filtering (#61).
		if (matchesKey(data, "left")) {
			this.stepThinking(-1);
			return;
		}
		if (matchesKey(data, "right")) {
			this.stepThinking(1);
			return;
		}
		if (kb.matches(data, "tui.select.pageUp") || kb.matches(data, "tui.select.pageDown")) {
			this.selectionError = null;
			const count = this.filteredMatches().length;
			const page = Math.max(MODEL_MIN_VISIBLE_ROWS, this.bodyRows - MODEL_CHROME_ROWS);
			const next = this.selectedIndex + (kb.matches(data, "tui.select.pageDown") ? page : -page);
			this.selectedIndex = Math.max(0, Math.min(next, count - 1));
			return;
		}
		if (kb.matches(data, "tui.select.confirm") || matchesKey(data, "enter") || data === "\n") {
			const row = this.selectedRow();
			if (row?.selectable) {
				// Close the picker before handing the selection to its owner, which
				// may open another overlay that closing afterwards would dismiss.
				const selection = this.selectionFor(row);
				this.onClose();
				this.onSelect(selection);
				return;
			}
			this.selectionError = row
				? (row.refusal ??
					(row.model && row.capabilityDecisions && !supportsAgentRoleTools(row.capabilityDecisions)
						? `${row.model} ${AGENT_ROLE_TOOLS_REQUIRED_REASON}`
						: `connection ${row.connection} has no selectable model id`))
				: "no model is selected";
			this.refreshActions.requestRender?.();
			return;
		}
		if (kb.matches(data, "tui.select.cancel")) {
			// Esc unwinds one step at a time: an active filter is the thing the
			// user most recently built, so it goes first and the overlay stays
			// open. A second press with no filter left closes. Typing a filter
			// and reaching for Esc used to dump the whole overlay.
			if (this.query.length > 0) {
				this.clearQuery();
				this.refreshActions.requestRender?.();
				return;
			}
			this.onClose();
			return;
		}
		if (data === TAB) {
			this.toggleShowAll();
			return;
		}
		if (data === "r" && this.query.length === 0) {
			this.refresh("selected");
			return;
		}
		if (data === "R" && this.query.length === 0) {
			this.refresh("all");
			return;
		}
		if (data === "*" && this.query.length === 0) {
			this.toggleFavorite();
			return;
		}
		if (data === "s" && this.query.length === 0 && this.extras.onSave) {
			const row = this.selectedRow();
			if (row?.selectable) {
				const selection = this.selectionFor(row);
				this.onClose();
				this.extras.onSave(selection);
			}
			return;
		}
		this.queryInput.handleInput(data);
		const next = this.queryInput.getValue();
		if (next !== this.query) {
			this.query = next;
			this.selectedIndex = 0;
			this.selectionError = null;
			this.refreshActions.requestRender?.();
		}
	}
}

export function openModelOverlay(tui: TUI, deps: OpenModelOverlayDeps): OverlayHandle {
	const currentSettings = (): Readonly<PancodeSettings> => deps.getSettings?.() ?? deps.settings;
	const build = (): ModelItemsResult => {
		const items = buildModelItems({
			settings: currentSettings(),
			providers: deps.providers,
			...(deps.activeTarget !== undefined ? { activeTarget: deps.activeTarget } : {}),
			...(deps.requireTools !== undefined ? { requireTools: deps.requireTools } : {}),
			...(deps.allowAllRuntimes !== undefined ? { allowAllRuntimes: deps.allowAllRuntimes } : {}),
		});
		return deps.fit === undefined ? items : rowsForJob(items, deps.fit());
	};
	// Rows come once from the provider picker cache at open; nothing probes or reorders while the picker is open (#61).
	const initial = build();
	const activeMain = deps.activeTarget !== undefined ? deps.activeTarget : mainRoute(currentSettings());
	const activeConnection = activeMain?.connection.trim();
	const activeModel = activeMain?.model?.trim();
	const activeThinkingLevel = activeMain?.thinkingLevel ?? null;
	const view = new ModelOverlayView(
		initial.rows,
		initial.summary,
		(ref) => deps.onSelect(ref),
		deps.onToggleFavorite ? (ref, favorite) => deps.onToggleFavorite?.(ref, favorite) : undefined,
		() => deps.onClose(),
		{
			selected: async (connectionId) => {
				await deps.providers.probeConnection(connectionId);
				return build();
			},
			all: async () => {
				await deps.providers.probeAllLive();
				return build();
			},
			requestRender: () => tui.requestRender(),
		},
		deps.turnEffect,
		{
			...(deps.onSave ? { onSave: deps.onSave } : {}),
			...(deps.switchCost ? { switchCost: deps.switchCost } : {}),
			...(activeThinkingLevel !== null ? { activeThinkingLevel } : {}),
			...(deps.noModel !== undefined ? { noModel: deps.noModel } : {}),
		},
	);
	if (deps.initialSelection) view.setSelectedValue(deps.initialSelection);
	else if (activeConnection && activeModel) view.setSelectedValue(`${activeConnection}/${activeModel}`);
	const handle = showPancodeOverlayFrame(tui, view, {
		markerId: "model",
		size: "half",
		title: deps.title ?? "Models",
		footerHint: (innerWidth) => view.railHint(innerWidth),
	});
	return {
		...handle,
		hide(): void {
			view.dispose();
			handle.hide();
		},
	};
}
