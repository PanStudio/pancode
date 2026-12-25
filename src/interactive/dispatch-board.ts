// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatElapsed } from "../core/format-time.js";
import { type BoardFact, tierPolicy, tierRevision } from "../core/presentation-tier.js";
import { USAGE_NOT_MEASURED, usageLineFigure } from "../core/views/usage-words.js";
import { foregroundStreamUsage } from "../domains/providers/index.js";
import type { TelemetrySnapshot } from "../domains/telemetry/index.js";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "../engine/tui.js";
import { Input, matchesKey, truncateToWidth, visibleWidth } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { councilGroupBody } from "./council-grid.js";
import {
	type AgentHubGroup,
	agentGroupRule,
	type DispatchBoardItem,
	dispatchBoardItems,
	earlierSessionsRule,
	formatRowRoute,
	itemAgentGroup,
	itemFromEarlierSession,
	selectableBoardRows,
} from "./dispatch-board-items.js";
import {
	type BoardWindowTabs,
	type HiddenTabSelection,
	hiddenTabCursor,
	hiddenTabHints,
} from "./dispatch-board-tabs.js";
import {
	createDispatchTakeoverController,
	type DispatchTakeoverControllerOptions,
	type DispatchTakeoverScroll,
	renderDispatchTakeoverView,
} from "./dispatch-feed-stream.js";
import {
	actionPhrase,
	boundMark,
	capacityWaitCardText,
	cardUnitsLine,
	cardWrappedValueLines,
	completedRunFailure,
	type DispatchBoardRow,
	deriveRunEvidenceState,
	dispatchUsageText,
	isDispatchBoardRowCancellable,
	isDispatchBoardRowSteerable,
	isTerminalStatus,
	type RunEvidencePresentation,
	runOwnerWords,
	runStartedUnits,
	SEP,
} from "./dispatch-row-model.js";
import {
	BOARD_GAP,
	councilName,
	liveActivityCell,
	paintedCell,
	type RunTable,
	rowSignature,
	runActivityCell,
	runRuleTitle,
	runStatusCell,
	runTable,
	stripPaint,
} from "./dispatch-run-table.js";
import { dispatchCardBody, evidenceCardLine, progressActionLine, trustCardLines } from "./dispatch-worker-card.js";
import { DOCK_BODY_ROWS_MAX } from "./dock.js";
import { type FleetAttentionCounts, type FleetFailureReview, formatAttentionCounts } from "./footer/fleet-band.js";
import {
	centeredWindow,
	cutRowWithEllipsis,
	type DisplayedRowAwareBody,
	fitHintEntryList,
	type GrowableBody,
	type HintEntry,
	keyLegendRows,
	type RowBudgetedBody,
	windowRows,
} from "./overlay-frame.js";
import { confirmOnceRail } from "./overlays/confirm-once.js";
import type { PancodeTheme } from "./theme/index.js";
import {
	emptyState,
	GLYPH,
	onRaisedTheme,
	padAnsi,
	pancodeTheme,
	positionRow,
	sectionRule,
	widthClass,
} from "./theme/index.js";
import { skinEpoch } from "./theme/tokens.js";
import { balanceWorkPage, roomyWorkPage, WORK_CARD_GAP, WORK_CARD_ROWS, workPageDeck } from "./work-page.js";
import { compactQuantity, completedRunMark } from "./worker-activity.js";

export { USAGE_NOT_MEASURED } from "../core/views/usage-words.js";
export const USAGE_NO_CALLS = "no calls yet";

/** What the selected run is doing now, or how it ended: its `doing` fact, which no tier leaves out. */
function doingLines(theme: PancodeTheme, row: DispatchBoardRow, width: number, now: number): string[] {
	const live = row.status === "running" || row.status === "stale";
	if (row.progress !== undefined && !isTerminalStatus(row.status)) {
		const line = progressActionLine(theme, row.progress, width, row.routeFirstOutput ?? null);
		if (line !== null) return [line];
	}
	if (row.status === "completed" && row.plan === undefined) {
		const failure = completedRunFailure(row);
		const words =
			failure === null ? theme.fg("body", "finished") : theme.fg(completedRunMark(failure).token, failure.words);
		// A run that ended is not doing anything: the same row states how it ended under its own word.
		return [cardUnitsLine(theme, "ended", [words], width)];
	}
	if (row.status === "enqueued" && row.capacityWait !== undefined) {
		const waitText = capacityWaitCardText(row.capacityWait, false);
		if (waitText !== null) return cardWrappedValueLines(theme, "waiting", theme.fg("body", waitText), width);
	}
	const cell = live ? liveActivityCell(theme, row, undefined, null) : runActivityCell(theme, row, now);
	const text = cell.text.length > 0 ? cell.text : "starting";
	return [cardUnitsLine(theme, "doing", [paintedCell(theme, { ...cell, text })], width)];
}

/** The selected run's facts at the tier's `boardFacts`, and how many facts that set left for Enter. */
function boardFactLines(
	theme: PancodeTheme,
	row: DispatchBoardRow,
	width: number,
	facts: readonly BoardFact[] | "all",
	load: { active: number; queued: number } | null,
	evidence: RunEvidencePresentation | undefined,
	now: number,
): { lines: string[]; hidden: number } {
	const usage = dispatchUsageText(row.usage);
	const firstOutput =
		row.ttft !== undefined && row.ttft !== null
			? `first output after ${row.ttft}`
			: row.status === "running"
				? "no output yet"
				: null;
	const task = row.taskSummary
		? cardWrappedValueLines(theme, "task", theme.fg("body", sanitizeCallTargetText(row.taskSummary)), width)
		: [];
	const firstTask = task[0];
	const slots = [
		...(row.endpoint !== undefined && load !== null
			? [
					theme.fg(
						"info",
						`${load.active}/${row.endpoint.limit} ${sanitizeCallTargetText(row.endpoint.label)}${load.queued > 0 ? ` +${load.queued} queued` : ""}`,
					),
				]
			: []),
		...(firstOutput === null ? [] : [theme.fg("body", firstOutput)]),
	];
	const started = runStartedUnits(theme, row);
	const measured = row.usage.kind === "ready" && compactQuantity(usage.prompt) !== null;
	const cost = row.usage.kind === "ready" ? compactQuantity(usage.cost) : null;
	const tokenUnits = [
		...(measured && row.usage.kind === "ready"
			? [
					theme.fg("body", `prompt ${boundMark(usageLineFigure(row.usage.prompt))}`),
					theme.fg("body", `out ${boundMark(usageLineFigure(row.usage.output))}`),
				]
			: [theme.fg("body", isTerminalStatus(row.status) ? USAGE_NOT_MEASURED : "none reported yet")]),
		theme.fg("body", cost === null || cost === USAGE_NOT_MEASURED ? "cost not measured on this route" : `cost ${cost}`),
	];
	const proof = evidence === undefined ? null : evidenceCardLine(theme, evidence, width);
	const trailUnits =
		row.progress !== undefined && row.progress.recentActions.length > 0
			? row.progress.recentActions.slice(0, 3).map((action) => actionPhrase(action, "finished"))
			: (row.recentTools ?? []).slice(0, 3).map((tool) => theme.fg("toolCapability", sanitizeCallTargetText(tool)));
	const all: ReadonlyArray<readonly [string, string[]]> = [
		["doing", doingLines(theme, row, width, now)],
		["task", firstTask === undefined ? [] : [task.length > 1 ? cutRowWithEllipsis(firstTask, width) : firstTask]],
		["slots", slots.length === 0 ? [] : [cardUnitsLine(theme, "slots", slots, width)]],
		["started", started.length === 0 ? [] : [cardUnitsLine(theme, "started", started, width)]],
		[
			"connection",
			[
				cardUnitsLine(
					theme,
					// `connection` is one cell wider than the key column and pushed its value out of line.
					"route",
					[
						theme.fg("footerIdentity", formatRowRoute(row)),
						...(row.host === undefined || row.host === "local" ? [] : [theme.fg("body", `on host ${row.host}`)]),
					],
					width,
				),
			],
		],
		["tokens", [cardUnitsLine(theme, "tokens", tokenUnits, width)]],
		["trust", trustCardLines(theme, row, width, false)],
		["trail", trailUnits.length === 0 ? [] : [cardUnitsLine(theme, "trail", trailUnits, width)]],
		["evidence", proof === null ? [] : [proof]],
	];
	const present = all.filter(([, lines]) => lines.length > 0);
	// A settled run's trust verdict is part of its state, which no tier hides (3, invariant 2).
	const settledTrust = isTerminalStatus(row.status);
	const shown =
		facts === "all"
			? present
			: present.filter(([name]) => (facts as readonly string[]).includes(name) || (name === "trust" && settledTrust));
	return { lines: shown.flatMap(([, lines]) => lines), hidden: present.length - shown.length };
}

interface BoardDetail {
	title: string;
	meta: string;
	runId: string;
	body: string[];
	/** Facts the tier left for Enter, named by the fold marker. */
	hidden: number;
	plan: boolean;
}

/**
 * The selected run's titled rule and its body in `room` rows. An open detail pages through the whole record; a folded
 * one shows the tier's facts, then, when `marker`, the row that says how many more Enter opens. A body cut at the
 * budget closes on the row that says where the rest is read.
 */
function detailSection(
	theme: PancodeTheme,
	detail: BoardDetail,
	rule: string | null,
	width: number,
	room: number,
	expanded: boolean,
	budgetKnown: boolean,
	detailWindow: { offset: number; pageRows: number },
	marker: boolean,
): string[] {
	if (budgetKnown && room <= 0) return [];
	const lines = rule === null ? [] : [rule];
	const rest = room - lines.length;
	const sep = ` ${GLYPH.sep} `;
	const fold =
		marker && !expanded && detail.hidden > 0
			? theme.fg(
					"annotation",
					truncateToWidth(`${GLYPH.ellipsis} ${detail.hidden} more rows${sep}[Enter] detail`, width, GLYPH.ellipsis, false),
				)
			: null;
	if ((expanded && !budgetKnown) || detail.body.length + (fold === null ? 0 : 1) <= rest) {
		if (expanded) {
			detailWindow.offset = 0;
			detailWindow.pageRows = 0;
		}
		lines.push(...detail.body, ...(fold === null ? [] : [fold]));
		return lines;
	}
	if (rest <= 0) return lines;
	if (expanded) {
		const page = Math.max(1, rest - 1);
		const start = Math.min(detailWindow.offset, Math.max(0, detail.body.length - page));
		detailWindow.offset = start;
		detailWindow.pageRows = page;
		lines.push(...detail.body.slice(start, start + page));
		if (rest > 1)
			lines.push(
				positionRow(theme, { start: start + 1, end: start + page, total: detail.body.length, unit: "detail rows" }, width),
			);
		return lines;
	}
	const kept = detail.body.slice(0, Math.max(0, rest - 1));
	const hidden = detail.body.length - kept.length + (marker ? detail.hidden : 0);
	// A fact the cut lands inside of wraps onto the next row, which starts blank under its key; the last row kept
	// then closes with the ellipsis, so `its answer was not in the` never reads as the whole of it.
	const nextRow = detail.body[kept.length];
	const lastKept = kept.at(-1);
	if (lastKept !== undefined && nextRow !== undefined && /^\s/u.test(stripPaint(nextRow)) && nextRow.trim().length > 0) {
		kept[kept.length - 1] = cutRowWithEllipsis(lastKept, width);
	}
	// Pointers drop whole from the end rather than cut, so a `/views` never shows a run id it cannot be typed from.
	// A plan is not a dispatch record; Enter opens its steps, not /views dispatch:<id>.
	const where = [`${hidden} more rows`, "[Enter] detail", ...(detail.plan ? [] : [`/views dispatch:${detail.runId}`])];
	const fits = (): boolean => visibleWidth(`${GLYPH.ellipsis} ${where.join(sep)}`) <= width;
	// The /views handle is the only way to the rows a narrow board cut, so the count shortens and Enter goes first.
	if (!fits() && where.length > 2) where.splice(1, 1);
	if (!fits()) where[0] = `${hidden} more`;
	if (!fits() && where.length > 1) where.shift();
	while (where.length > 1 && !fits()) where.pop();
	lines.push(
		...kept,
		theme.fg("annotation", truncateToWidth(`${GLYPH.ellipsis} ${where.join(sep)}`, width, GLYPH.ellipsis, false)),
	);
	return lines;
}

type BoardLineTarget = { kind: "run"; runId: string } | { kind: "hidden-tab"; tabId: string };

interface TableSlice {
	lines: string[];
	selectedLineIndex: number;
	runLineIds: ReadonlyMap<number, string>;
}

function boardItemRunId(item: DispatchBoardItem | undefined): string | null {
	if (item === undefined) return null;
	if (item.kind === "run") return item.row.runId;
	return item.group.selectedRunId ?? item.group.members[0]?.runId ?? item.group.synthesis?.runId ?? null;
}

function shiftRunLineIds(source: ReadonlyMap<number, string>, delta: number): Map<number, string> {
	const shifted = new Map<number, string>();
	for (const [line, runId] of source) shifted.set(line + delta, runId);
	return shifted;
}

/** The header, the rows in `tableBudget` around the cursor, group headers, earlier-sessions rule and position row. */
function tableWindowLines(
	theme: PancodeTheme,
	table: RunTable,
	items: ReadonlyArray<DispatchBoardItem>,
	selectedIndex: number,
	tableBudget: number,
	width: number,
	detailExpanded: boolean,
	maxLines?: number,
): TableSlice {
	const counts: Record<AgentHubGroup, number> = { "needs-input": 0, running: 0, completed: 0 };
	for (const item of items) counts[itemAgentGroup(item)] += 1;
	const firstEarlier = items.findIndex(itemFromEarlierSession);
	const slice = (start: number, count: number, options: { header: boolean; groups: boolean; earlier: boolean }) => {
		const { window, position } = windowRows(table.rows, start, count);
		const lines: string[] = [];
		const runLineIds = new Map<number, string>();
		let selectedLineIndex = -1;
		if (options.header && table.header !== null) lines.push(table.header);
		let currentGroup: AgentHubGroup | null = null;
		let insertedEarlier = false;
		for (let offset = 0; offset < window.length; offset += 1) {
			const idx = start + offset;
			const item = items[idx];
			if (options.groups && item !== undefined) {
				const group = itemAgentGroup(item);
				if (group !== currentGroup) {
					currentGroup = group;
					lines.push(agentGroupRule(theme, currentGroup, counts[currentGroup], width));
				}
			}
			if (options.earlier && !insertedEarlier && firstEarlier >= 0 && idx >= firstEarlier) {
				insertedEarlier = true;
				lines.push(earlierSessionsRule(theme, items.length - firstEarlier, width));
			}
			const rowLine = window[offset];
			if (rowLine !== undefined) {
				if (idx === selectedIndex) selectedLineIndex = lines.length;
				const runId = boardItemRunId(item);
				if (runId !== null) runLineIds.set(lines.length, runId);
				lines.push(rowLine);
			}
		}
		if (position) {
			// An open detail adds only how many runs it is hiding.
			const hidden = position.total - (position.end - position.start + 1);
			const keys = detailExpanded ? [`${hidden} hidden while the detail is open`] : [];
			lines.push(positionRow(theme, { ...position, unit: "runs", keys }, width));
		}
		return { lines, selectedLineIndex, runLineIds };
	};
	const variants = [
		{ header: true, groups: true, earlier: true },
		{ header: false, groups: true, earlier: false },
		{ header: true, groups: false, earlier: false },
		{ header: false, groups: false, earlier: false },
	] as const;
	const [start] = centeredWindow(table.rows.length, selectedIndex, tableBudget);
	const full = slice(start, tableBudget, variants[0]);
	if (maxLines === undefined || full.lines.length <= maxLines) return full;

	// Tight terminal height: drop table/group headers and shrink the window before allowing frame overflow
	// to clip away the selected row.
	const selectedLine = table.rows[selectedIndex];
	if (selectedLine === undefined) return { lines: [], selectedLineIndex: -1, runLineIds: new Map() };
	if (maxLines <= 1) {
		const runId = boardItemRunId(items[selectedIndex]);
		return {
			lines: [selectedLine],
			selectedLineIndex: 0,
			runLineIds: runId !== null ? new Map([[0, runId]]) : new Map(),
		};
	}

	if (table.rows.length <= maxLines) {
		for (const variant of variants) {
			const candidate = slice(0, table.rows.length, variant);
			if (candidate.lines.length <= maxLines) return candidate;
		}
		const runLineIds = new Map<number, string>();
		const limit = Math.min(table.rows.length, maxLines);
		for (let i = 0; i < limit; i += 1) {
			const runId = boardItemRunId(items[i]);
			if (runId !== null) runLineIds.set(i, runId);
		}
		return {
			lines: table.rows.slice(0, maxLines),
			selectedLineIndex: selectedIndex >= 0 && selectedIndex < maxLines ? selectedIndex : -1,
			runLineIds,
		};
	}

	const avail = Math.max(1, maxLines - 1);
	for (let count = Math.min(tableBudget, avail); count >= 1; count -= 1) {
		const [winStart] = centeredWindow(table.rows.length, selectedIndex, count);
		for (const variant of variants) {
			const candidate = slice(winStart, count, variant);
			if (candidate.lines.length <= maxLines) return candidate;
		}
	}
	const fallback = slice(selectedIndex, 1, variants[3]);
	const lines = fallback.lines.slice(0, maxLines);
	const runLineIds = new Map<number, string>();
	for (const [line, runId] of fallback.runLineIds) {
		if (line < lines.length) runLineIds.set(line, runId);
	}
	return {
		lines,
		selectedLineIndex:
			fallback.selectedLineIndex >= 0 && fallback.selectedLineIndex < lines.length ? fallback.selectedLineIndex : -1,
		runLineIds,
	};
}

const NO_FLEET_RUNS = "No active agents or runs in this session.";
const WORKER_LIST_NOTE = "Workers and collectives appear here grouped by Needs input, Running, and Completed.";
const START_RUN_COMMAND = "/run <agent> <task>";

function emptyFleetPage(theme: PancodeTheme, width: number, rows: number): string[] {
	const ink = onRaisedTheme(theme);
	const left = Math.floor((width - WORK_CARD_GAP) / 2);
	const heading = workPageDeck(theme, [
		{
			title: "Workers",
			rightMeta: "this session",
			width,
			lines: [ink.style("sectionHeading", NO_FLEET_RUNS, { bold: true }), ink.fg("body", WORKER_LIST_NOTE)],
		},
	]);
	const actions = workPageDeck(theme, [
		{
			title: "Start a run",
			width: left,
			lines: [
				`${ink.fg("inlineCode", START_RUN_COMMAND)} ${ink.fg("body", "starts one")}`,
				ink.fg("annotation", "Type /run and a space to see available agents."),
			],
		},
		{
			title: "Read a run",
			width: width - left - WORK_CARD_GAP,
			lines: [
				ink.fg("body", "When a run appears, its row shows its state."),
				ink.fg("annotation", "Select the run and press Enter for its record."),
			],
		},
	]);
	return balanceWorkPage([...heading, "", ...actions], rows);
}

/**
 * The board body for `budget` rows (6.5): the run table with its header, windowed around the cursor, then the
 * selected run's facts under a rule that names it and its state. The facts are the tier's `boardFacts`; Enter opens
 * the whole record, paged. From W5 the list and the facts sit side by side, 60 and 40 percent. `budgetKnown` is false
 * before the frame has granted rows; an open detail then renders whole and the frame's cut marks what is missing.
 */
interface FormattedDispatchBoardBody {
	lines: string[];
	selectedLineIndex: number;
	/** First displayed fact from the selected run, not the table cursor or the detail title. */
	detailLineIndex?: number;
	runLineIds: ReadonlyMap<number, string>;
	listOuter: number;
	detailStartRow: number;
	split: boolean;
}

function formatDispatchBoardBody(
	rows: ReadonlyArray<DispatchBoardRow>,
	width: number,
	budget: number,
	telemetry: TelemetrySnapshot | undefined,
	selectedRunId: string | null,
	detailExpanded: boolean,
	budgetKnown: boolean,
	detailWindow: { offset: number; pageRows: number },
	unread: string | null,
): FormattedDispatchBoardBody {
	const theme = pancodeTheme();
	const page = roomyWorkPage(width, budget);
	if (rows.length === 0) {
		return {
			lines: page
				? emptyFleetPage(theme, width, budget)
				: emptyState(theme, NO_FLEET_RUNS, width, {
						remedy: `${START_RUN_COMMAND} starts one ${GLYPH.sep} ${WORKER_LIST_NOTE}`,
					}),
			selectedLineIndex: -1,
			runLineIds: new Map(),
			listOuter: width,
			detailStartRow: -1,
			split: false,
		};
	}
	const now = Date.now();
	const endpointActive: Record<string, number> = { ...foregroundStreamUsage() };
	const endpointQueued: Record<string, number> = {};
	for (const row of rows) {
		if (row.endpoint === undefined) continue;
		if (row.status === "enqueued") endpointQueued[row.endpoint.key] = (endpointQueued[row.endpoint.key] ?? 0) + 1;
		else if (row.status === "running" || row.status === "stale" || row.status === "cancelling")
			endpointActive[row.endpoint.key] = (endpointActive[row.endpoint.key] ?? 0) + 1;
	}
	// A council is one question asked of several members, so its rows fold into
	// one table row and one detail block rather than unrelated neighbours.
	const items = dispatchBoardItems(rows, selectedRunId);
	const selectedIndex = Math.max(
		0,
		items.findIndex((item) =>
			item.kind === "run" ? item.row.runId === selectedRunId : item.group.selectedRunId !== undefined,
		),
	);
	const split = widthClass(width) === "W5";
	const gap = page ? WORK_CARD_GAP : BOARD_GAP;
	const listOuter = split ? Math.floor((width - gap) * 0.6) : width;
	const factsOuter = split ? width - listOuter - gap : width;
	const listWidth = listOuter - (page ? 4 : 0);
	const factsWidth = factsOuter - (page ? 4 : 0);
	const room = page ? budget - (split ? WORK_CARD_ROWS : 2 * WORK_CARD_ROWS + 1) : budget;
	const table = runTable(items, listWidth, { selectedRunId });
	const head = table.header === null ? 0 : 1;
	// On a short board the note would cost the selected run's status row, which says more than which columns left.
	const notes = table.note === null || (budgetKnown && room <= 4) || (!split && budget < 10) ? [] : [table.note];
	if (unread !== null) {
		notes.unshift(
			theme.fg("annotation", truncateToWidth(`${unread}${SEP}open detail to review`, listWidth, GLYPH.ellipsis)),
		);
	}
	const groupCount = new Set(items.map((entry) => itemAgentGroup(entry))).size;
	const dividerRows = groupCount + (items.some(itemFromEarlierSession) ? 1 : 0);
	const item = items[selectedIndex];
	const selectedRows = { start: 0, end: item?.kind === "council" ? 0 : Infinity };
	const detail = ((): BoardDetail | null => {
		if (item === undefined) return null;
		if (item.kind === "council") {
			return {
				title: `${councilName(item.group)}${item.group.task === undefined ? "" : ` ${GLYPH.sep} ${item.group.task}`}`,
				meta: item.group.round > 1 ? `round ${item.group.round} ${GLYPH.sep} ${item.group.elapsed}` : item.group.elapsed,
				runId: item.group.selectedRunId ?? item.group.members[0]?.runId ?? "",
				// The table keeps its selected row and position row, and the detail its rule, whatever the council's size.
				body: councilGroupBody(
					theme,
					item.group,
					factsWidth,
					Math.max(3, room - notes.length - dividerRows - head - 3),
					selectedRows,
				),
				hidden: 0,
				plan: false,
			};
		}
		const row = item.row;
		const evidence = deriveRunEvidenceState(telemetry, row.runId);
		const load =
			row.endpoint === undefined
				? null
				: { active: endpointActive[row.endpoint.key] ?? 0, queued: endpointQueued[row.endpoint.key] ?? 0 };
		const folded =
			detailExpanded || row.plan !== undefined
				? {
						lines: dispatchCardBody(row, factsWidth, evidence, {
							expanded: detailExpanded,
							detailKey: "Enter",
							...(load !== null ? { endpointActive: load.active, endpointQueued: load.queued } : {}),
						}),
						hidden: 0,
					}
				: boardFactLines(theme, row, factsWidth, tierPolicy().boardFacts, load, evidence, now);
		return {
			title: runRuleTitle(row),
			meta: `${stripPaint(runStatusCell(theme, row, undefined, factsWidth))} ${GLYPH.sep} ${row.telemetry?.activity.elapsed.display ?? formatElapsed(row.elapsedMs)}`,
			runId: row.runId,
			body: folded.lines,
			hidden: folded.hidden,
			plan: row.plan !== undefined,
		};
	})();
	const listCard = (lines: string[]) => ({
		title: "Run list",
		width: listOuter,
		lines,
		rightMeta: `${items.length} ${items.length === 1 ? "entry" : "entries"}`,
	});
	const detailLabel = detailExpanded ? "Run detail" : "Selected run";
	const title = detail === null ? detailLabel : `${detailLabel}${SEP}${detail.title}`;
	// The island's titled top border spends eight cells around a title and right meta. Merge
	// the inner rule only when the whole identity and status fit, without cutting either.
	const borderHeading =
		page && detail !== null && visibleWidth(title) + visibleWidth(detail.meta) + 8 <= factsOuter
			? { title, rightMeta: detail.meta }
			: null;
	const rule =
		detail !== null && borderHeading === null
			? sectionRule(theme, factsWidth, detail.title, { meta: detail.meta })
			: null;
	const factsAt = (rows: number, marker: boolean): string[] =>
		detail === null
			? []
			: detailSection(theme, detail, rule, factsWidth, rows, detailExpanded, budgetKnown, detailWindow, marker);
	const detailLineIndex = (facts: string[], top: number): number => {
		if (!detailExpanded || !detail) return -1;
		const start = detailWindow.offset;
		const first = Math.max(start, selectedRows.start);
		const index = Number(rule !== null) + first - start;
		// The page counter is not a fact, nor are other council members' rows on the same page.
		return first < Math.min(selectedRows.end, detail.body.length, start + (detailWindow.pageRows || Infinity)) &&
			index < facts.length
			? top + index
			: -1;
	};
	const detailCard = (lines: string[]) => ({
		...(borderHeading ?? { title: detailLabel }),
		...(detailExpanded ? { titleToken: "workerIdentity" as const } : {}),
		width: factsOuter,
		lines,
	});
	const maxLines = budgetKnown ? Math.max(1, room - notes.length) : undefined;
	const tableAt = (tableBudget: number) =>
		tableWindowLines(theme, table, items, selectedIndex, tableBudget, listWidth, detailExpanded, maxLines);
	if (split) {
		// Side by side, the list keeps every row the budget holds and the facts need no fold marker.
		const listRows = Math.max(1, room - head - notes.length - dividerRows);
		const tableBudget = table.rows.length <= listRows ? table.rows.length : Math.max(1, listRows - 1);
		const tableSlice = tableAt(tableBudget);
		const list = [...tableSlice.lines, ...notes];
		const facts = factsAt(room, false);
		if (page) {
			const deck = workPageDeck(theme, [listCard(list), detailCard(facts)]);
			const lines = balanceWorkPage(deck, budget);
			const topOffset = lines.length - deck.length;
			return {
				lines,
				selectedLineIndex: tableSlice.selectedLineIndex < 0 ? -1 : tableSlice.selectedLineIndex + 1 + topOffset,
				detailLineIndex: detailLineIndex(facts, 1 + topOffset),
				runLineIds: shiftRunLineIds(tableSlice.runLineIds, 1 + topOffset),
				listOuter,
				detailStartRow: topOffset,
				split: true,
			};
		}
		const height = Math.max(list.length, facts.length);
		return {
			lines: Array.from(
				{ length: height },
				(_, index) => `${padAnsi(list[index] ?? "", listWidth)}${" ".repeat(BOARD_GAP)}${facts[index] ?? ""}`,
			),
			selectedLineIndex: tableSlice.selectedLineIndex,
			detailLineIndex: detailLineIndex(facts, 0),
			runLineIds: tableSlice.runLineIds,
			listOuter,
			detailStartRow: 0,
			split: true,
		};
	}
	// An open detail leaves the table what its body and rule do not need, and never less than the selected row. A
	// table that cannot show every run spends one more row on the position row that counts the rest.
	const tableRoom = room - head - dividerRows - notes.length;
	const ruleRows = rule === null ? 0 : 1;
	const detailRows = detail === null ? 0 : detail.body.length + ruleRows + (detail.hidden > 0 ? 1 : 0);
	// A folded detail keeps its rule, its first facts and the pointer to the rest.
	const previewRows = detail === null ? 0 : Math.min(2, detail.body.length) + ruleRows + 1;
	const halfTable = Math.max(3, Math.floor(room / 2) - dividerRows - head);
	const tableBudget = detailExpanded
		? table.rows.length + detailRows <= tableRoom
			? table.rows.length
			: Math.max(1, Math.min(table.rows.length - 1, tableRoom - detailRows - 1))
		: Math.min(table.rows.length, Math.max(1, Math.min(halfTable, tableRoom - 1 - previewRows)));
	const tableSlice = tableAt(tableBudget);
	const list = [...tableSlice.lines, ...notes];
	if (detail === null) {
		return {
			lines: list,
			selectedLineIndex: tableSlice.selectedLineIndex,
			runLineIds: tableSlice.runLineIds,
			listOuter: width,
			detailStartRow: -1,
			split: false,
		};
	}
	const facts = factsAt(room - list.length, true);
	if (page) {
		const listDeck = workPageDeck(theme, [listCard(list)]);
		const detailDeck = workPageDeck(theme, [detailCard(facts)]);
		const deck = [...listDeck, "", ...detailDeck];
		const lines = balanceWorkPage(deck, budget);
		const topOffset = lines.length - deck.length;
		return {
			lines,
			selectedLineIndex: tableSlice.selectedLineIndex < 0 ? -1 : tableSlice.selectedLineIndex + 1 + topOffset,
			detailLineIndex: detailLineIndex(facts, lines.length - facts.length - 1),
			runLineIds: shiftRunLineIds(tableSlice.runLineIds, 1 + topOffset),
			listOuter: width,
			detailStartRow: topOffset + listDeck.length + 1,
			split: false,
		};
	}
	return {
		lines: [...list, ...facts],
		selectedLineIndex: tableSlice.selectedLineIndex,
		detailLineIndex: detailLineIndex(facts, list.length),
		runLineIds: tableSlice.runLineIds,
		listOuter: width,
		detailStartRow: list.length,
		split: false,
	};
}

/**
 * Live dispatch-board component. The table renders at the width the TUI
 * grants and the body at the rows the dock grants, so a narrow terminal drops
 * columns rather than clipping telemetry mid-token and a short one windows the
 * table around the cursor rather than cutting the board at the second card.
 * Rows and the telemetry snapshot are read per render and the body is
 * memoized on what they show, so a ticker repaint that changed nothing costs
 * the frame its identity check and no more. The only local state is the
 * selected run id, kept stable across lifecycle-driven reorders, and whether
 * its detail is expanded.
 */
type InlineSteerInputOutcome =
	| { kind: "typing" }
	| { kind: "cancel" }
	| {
			kind: "target-gone";
			label: string;
			runId: string;
			message: string;
			alreadyNotified: boolean;
	  }
	| { kind: "submit"; text: string; row: DispatchBoardRow };

export interface DispatchBoardView extends Component, RowBudgetedBody, DisplayedRowAwareBody, GrowableBody {
	selectedRow(): DispatchBoardRow | null;
	/** Select an exact run id among selectable rows; returns false when absent without moving selection. */
	selectRun(runId: string, options?: { readonly expandDetail?: boolean }): boolean;
	selectPrevious(): void;
	selectNext(): void;
	/** Home/End on the page grammar: the first or last selectable run. */
	selectEdge(edge: "first" | "last"): void;
	resetSelection(): void;
	/** Open or close the selected row's worker-progress detail. */
	toggleDetail(): void;
	scrollDetail(direction: -1 | 1): void;
	/** Smooth line-level scrolling of an expanded detail pane (e.g. mouse wheel). */
	scrollDetailLines(delta: number): void;
	detailExpanded(): boolean;
	/** Whether full-panel chronological live-feed takeover is active for a run. */
	takeoverActive(): boolean;
	/** Whether the selected worker row can enter full-panel live-feed takeover (`l` / `Right`). */
	canTakeover(): boolean;
	/** Enter full-panel live-feed takeover for the selected worker run. */
	openTakeover(): boolean;
	/** Return from full-panel live-feed takeover to the Agents run list. */
	closeTakeover(): void;
	/** Scroll the active takeover stream (`1`/`-1`, `"pageUp"`, `"pageDown"`, `"top"`, `"bottom"`). */
	scrollTakeover(action: DispatchTakeoverScroll): void;
	/** Toggle full task text expansion (`t`) inside takeover. */
	toggleTakeoverTask(): void;
	/** Advance incremental `feed.jsonl` fold and follow retry / fleet successors; returns true when state changed. */
	pollLiveFeed(): boolean;
	/** Whether the inline steer/reply input bar (or its undismissed target-gone lock) owns keyboard input. */
	isInlineSteerOpen(): boolean;
	/** True while an open inline draft's addressed row disappeared and awaits deliberate Esc dismissal. */
	isInlineSteerTargetGone(): boolean;
	/** True when the terminal's target body height itself (1-2 rows) is too short for inline steer. */
	isTargetHeightTooShort(): boolean;
	/** True while the selected row is actually visible in the currently displayed height. */
	hasVisibleTarget(): boolean;
	/** True while opening a fresh inline steer/reply draft is currently permitted and visible. */
	canOpenInlineSteer(): boolean;
	/** True while an active inline steer/reply draft can currently be submitted on Enter. */
	canSubmitInlineSteer(): boolean;
	/** Open inline steer/reply on the selected row; returns the targeted row or null if unavailable. */
	openInlineSteer(): DispatchBoardRow | null;
	/** Dismiss the inline steer/reply bar without closing the Agents hub. */
	closeInlineSteer(): void;
	/** Deliver a keystroke while the inline steer/reply bar holds focus. */
	handleInlineSteerInput(data: string): InlineSteerInputOutcome;
	/** Whether a first `x` asked about the selected run; a second `x` on it cancels. */
	cancelArmed(): boolean;
	/** Arm the selected run for cancel, or disarm. */
	armCancel(on: boolean): void;
	/** Whether `c` swaps the board for the Collectives view beside it. */
	offersCollectives(): boolean;
	/** Say when `c` opens something: this host wired the Collectives view and the session has a collective in it. */
	setCollectivesKey(available: () => boolean): void;
	/** Whether `o` opens the selected run in a window tab: the host wired the window's tabs and the row is one run. */
	offersTab(): boolean;
	/** Wire the window's tabs (#63, #65, #68); only a PanCode window with tab control sets it. */
	setWindowTabs(tabs: BoardWindowTabs): void;
	/** Whether the selected run already has a tab, so `o` reads as going to it and `h` hides it. */
	selectedHasTab(): boolean;
	/** `o`: open the selected run in its own tab, or go to the tab it already has. */
	openTab(): void;
	/** The hidden tab under the cursor with whether its first `x` asked to close it; null on a run's row. */
	selectedHiddenTab(): HiddenTabSelection | null;
	/** `h`, and on a hidden tab's row `o` and `x`: hide, show or close the tab under the cursor. False for any other key. */
	windowTabKey(data: string): boolean;
	/** Unread failures at the last layout, so the rail offers `r` without counting them on every frame. */
	unreadFailures(): number;
	/** `r`: mark every failure the board lists read, the operator's explicit review of them all. */
	markFailuresRead(): void;
	/** Whether `p` pops the board out into a floating pane of the PanCode window. */
	offersPopOut(): boolean;
	/** Wire the floating Agents board pop-out; only a PanCode window with floating panes sets it. */
	setPopOut(available: () => boolean, popOut: () => void): void;
	/** `p`: pop the Agents board out into a floating pane beside the chat. */
	popOut(): void;
}

/** Collectives sit beside Fleet Runs; the key leads the list, so a narrow rail drops it to the body before a run key. */
const COLLECTIVES_KEY: HintEntry = { key: "c", verb: "collectives" };
const MARK_READ_KEY: HintEntry = { key: "r", verb: "mark all read", short: "read" };
const POP_OUT_KEY: HintEntry = { key: "p", verb: "pop out" };

/** What a second `x` cancels: whose run it is and which, because the board lists the work of other sessions too. */
function cancelConfirmRail(row: DispatchBoardRow): HintEntry[] {
	return confirmOnceRail("x", "cancel", row.agentId, { owner: runOwnerWords(row), id: row.runId });
}

/**
 * The keys Agents hub offers for the selected row, without the way out the frame adds. The rail and the board's own
 * key row read this one list, so a key the rail has no room for is named in the body rather than lost (cards r1).
 */
export function dispatchBoardHintEntries(
	board: Pick<DispatchBoardView, "selectedRow" | "detailExpanded"> &
		Partial<
			Pick<
				DispatchBoardView,
				| "cancelArmed"
				| "offersCollectives"
				| "isInlineSteerOpen"
				| "hasVisibleTarget"
				| "canOpenInlineSteer"
				| "canSubmitInlineSteer"
				| "takeoverActive"
				| "canTakeover"
				| "unreadFailures"
				| "offersTab"
				| "selectedHasTab"
				| "selectedHiddenTab"
				| "offersPopOut"
			>
		>,
): HintEntry[] {
	if (board.isInlineSteerOpen?.() === true) {
		return board.canSubmitInlineSteer?.() === false ? [] : [{ key: "Enter", verb: "send", critical: true }];
	}
	if (board.takeoverActive?.() === true) {
		const row = board.selectedRow();
		if (row !== null && board.cancelArmed?.() === true && isDispatchBoardRowCancellable(row))
			return cancelConfirmRail(row);
		const entries: HintEntry[] = [
			{ key: GLYPH.upDown, verb: "scroll" },
			{ key: "t", verb: "task" },
		];
		if (row !== null && isDispatchBoardRowSteerable(row) && board.canOpenInlineSteer?.() !== false)
			entries.push({ key: "Space", verb: "steer", critical: true });
		if (row !== null && isDispatchBoardRowCancellable(row)) entries.push({ key: "x", verb: "cancel", critical: true });
		return entries;
	}
	// Keys that act on the whole board rather than the selected run.
	const boardWide = [
		...(board.offersCollectives?.() === true ? [COLLECTIVES_KEY] : []),
		...((board.unreadFailures?.() ?? 0) > 0 ? [MARK_READ_KEY] : []),
		...(board.offersPopOut?.() === true ? [POP_OUT_KEY] : []),
	];
	const hidden = board.selectedHiddenTab?.() ?? null;
	if (hidden !== null) return [...(hidden.armed ? [] : boardWide), ...hiddenTabHints(hidden)];
	if (board.hasVisibleTarget?.() === false) return boardWide;
	const row = board.selectedRow();
	if (row === null) return boardWide;
	if (board.cancelArmed?.() === true && isDispatchBoardRowCancellable(row)) return cancelConfirmRail(row);
	const entries: HintEntry[] = [...boardWide, { key: GLYPH.upDown, verb: "select" }];
	const steerable = isDispatchBoardRowSteerable(row);
	const canSteerInline = steerable && board.canOpenInlineSteer?.() !== false;
	// Enter goes one layer in: the run's detail, then its live stream. A run that can take a message leads with steer and
	// cancel; otherwise detail is what is left to read. A council's detail is its members' answers, a plan's its steps.
	if (!board.detailExpanded())
		entries.push({ key: "Enter", verb: "detail", critical: !steerable || row.plan !== undefined });
	else {
		entries.push({ key: "PgUp/PgDn", verb: "detail", critical: true });
		if (row.plan === undefined && row.council === undefined && board.canTakeover?.() === true)
			entries.push({ key: "Enter", verb: "live stream", short: "stream" });
	}
	if (canSteerInline) entries.push({ key: "Space", verb: "steer", critical: true });
	if (isDispatchBoardRowCancellable(row)) entries.push({ key: "x", verb: "cancel", critical: true });
	if (board.offersTab?.() === true) {
		const has = board.selectedHasTab?.() === true;
		entries.push({ key: "o", verb: has ? "go to tab" : "open in tab", short: "tab" });
		if (has) entries.push({ key: "h", verb: "hide tab", short: "hide" });
	}
	return entries;
}

/**
 * Esc by the shared rule: an open inline reply or run detail is a layer, so Esc folds it and
 * the board stays; from the table Esc returns to Chat.
 */
export function dispatchBoardEscapeEntry(board: {
	detailExpanded(): boolean;
	takeoverActive?: () => boolean;
	isInlineSteerOpen?: () => boolean;
	isInlineSteerTargetGone?: () => boolean;
	cancelArmed?: () => boolean;
}): HintEntry {
	if (board.isInlineSteerOpen?.() === true) {
		return board.isInlineSteerTargetGone?.() === true
			? { key: "Esc", verb: "dismiss", short: "dismiss" }
			: { key: "Esc", verb: "cancel reply", short: "cancel" };
	}
	// An armed cancel outlives the way out on a narrow rail: every key but `x` keeps the run, and an armed `x` must show.
	const critical = board.cancelArmed?.() !== true;
	if (board.takeoverActive?.() === true) return { key: "Esc", verb: "back to detail", short: "back", critical };
	// Esc names where it lands, so a folded detail and a closed board never read as one verb.
	return board.detailExpanded()
		? { key: "Esc", verb: "back to runs", short: "back", critical }
		: { key: "Esc", verb: "close", critical };
}

/** The keys the frame's rail drops at this width, as rows under the table; the arrows are on the position row. */
function droppedKeyRows(entries: ReadonlyArray<HintEntry>, width: number, esc: HintEntry): string[] {
	const all: HintEntry[] = [...entries, esc];
	// The frame fits its rail into the body's width less one cell.
	const { kept } = fitHintEntryList(all, width - 1);
	return keyLegendRows(
		all.filter((entry) => !kept.includes(entry) && entry.key !== GLYPH.upDown),
		width,
	);
}

/** Cap body key-legend rows on short terminals so the selected run row is never crowded out. */
function capKeyRows(rows: ReadonlyArray<string>, bodyRows: number, budget: number, reservedRows: number): string[] {
	if (bodyRows <= 0) return [...rows];
	const roomCap = Math.max(0, budget - reservedRows - 1);
	const heightCap = bodyRows <= 3 ? 0 : bodyRows <= 5 ? 1 : roomCap;
	return rows.slice(0, Math.min(roomCap, heightCap));
}

type InlineSteerState =
	| { status: "active"; row: DispatchBoardRow; label: string }
	| {
			status: "target-gone";
			row: DispatchBoardRow;
			label: string;
			message: string;
			notified: boolean;
	  }
	| null;

function renderShortBoardFallback(
	currentRows: ReadonlyArray<DispatchBoardRow>,
	inlineSteer: InlineSteerState,
	width: number,
	unread: string | null,
): string[] {
	const theme = pancodeTheme();
	if (inlineSteer !== null) {
		const note =
			inlineSteer.status === "target-gone"
				? `${inlineSteer.message}${SEP}[Esc] dismiss`
				: `Enlarge terminal to send steer${SEP}[Esc] cancel`;
		return [truncateToWidth(` ${theme.fg("warning", note)}`, width, GLYPH.ellipsis, false)];
	}
	const count = `${currentRows.length} ${currentRows.length === 1 ? "agent" : "agents"}`;
	const note = `${unread ?? count}${SEP}enlarge terminal to view agents`;
	return [truncateToWidth(` ${theme.fg("annotation", note)}`, width, GLYPH.ellipsis, false)];
}

function renderInlineSteerBarLines(inlineSteer: InlineSteerState, inlineInput: Input, width: number): string[] {
	if (inlineSteer === null) return [];
	const theme = pancodeTheme();
	const divider = theme.fg("divider", GLYPH.innerDivider.repeat(Math.max(1, width)));
	if (inlineSteer.status === "target-gone") {
		const note = `${inlineSteer.message}${SEP}[Esc] dismiss`;
		return [divider, truncateToWidth(` ${theme.fg("warning", note)}`, width, GLYPH.ellipsis, false)];
	}
	const lead = `Steer ${sanitizeCallTargetText(inlineSteer.label)} ${GLYPH.crumb} `;
	const inputLine = inlineInput.render(Math.max(8, width - visibleWidth(lead)))[0] ?? "";
	return [divider, truncateToWidth(`${theme.fg("selectedOption", lead)}${inputLine}`, width, GLYPH.ellipsis, false)];
}

/**
 * The failed run whose detail the operator asked for, held until a row of that detail is on screen. It is captured at
 * input time, so a failure that arrives later in an already open detail stays unread.
 */
function pendingFailureReview(review: FleetFailureReview | undefined) {
	return {
		target: null as DispatchBoardRow | null,
		/** The first row of the selected run's own detail in the last layout, or -1 when none was laid out. */
		detailLine: -1,
		/** The total unread attention count (failures + partial runs) the last unread note took. */
		unread: 0,
		syncUnread(): FleetAttentionCounts {
			const counts = review?.unreadAttention() ?? { failures: 0, partials: 0 };
			this.unread = counts.failures + counts.partials;
			return counts;
		},
		unreadNote(): string | null {
			return formatAttentionCounts(this.syncUnread(), "unread");
		},
		markAllRead(rows: ReadonlyArray<DispatchBoardRow>): void {
			for (const row of rows) review?.acknowledgeFailure(row);
			this.target = null;
			this.unread = 0;
		},
		/** Acknowledges the target once `line` is inside the displayed rows (0 when unknown), and says whether it did. */
		shown(runId: string | null, line: number, displayedRows: number): boolean {
			if (this.target === null || this.target.runId !== runId) return false;
			if (line < 0 || line >= (displayedRows || Infinity)) return false;
			review?.acknowledgeFailure(this.target);
			this.target = null;
			// The rail's `r` reads this count before the next layout recounts it.
			this.syncUnread();
			return true;
		},
	};
}

interface InlineSteerHost {
	rows: () => ReadonlyArray<DispatchBoardRow>;
	bodyRows: () => number;
	displayedBodyRows: () => number;
	effectiveDisplayedRows: () => number;
	hasVisibleTarget: () => boolean;
	visibleSelected: (currentRows: ReadonlyArray<DispatchBoardRow>) => DispatchBoardRow | null;
	invalidate: () => void;
}

function createInlineSteerController(host: InlineSteerHost) {
	let inlineSteer: InlineSteerState = null;
	// The lead already ends in ›; Input's own "> " prompt drew a second marker after it.
	const inlineInput = new Input({ prompt: "" });
	let renderedEndRow: number | null = null;

	const findLiveTarget = (currentRows: ReadonlyArray<DispatchBoardRow>): DispatchBoardRow | null => {
		if (inlineSteer?.status !== "active") return null;
		const runId = inlineSteer.row.runId;
		const match = currentRows.find((row) => row.runId === runId);
		return match !== undefined && isDispatchBoardRowSteerable(match) ? match : null;
	};

	const fits = (): boolean =>
		inlineSteer === null && (host.displayedBodyRows() === 0 || host.displayedBodyRows() >= host.bodyRows());

	const canSubmitFor = (currentRows: ReadonlyArray<DispatchBoardRow>): boolean => {
		if (inlineSteer === null || inlineSteer.status !== "active") return false;
		const shown = host.effectiveDisplayedRows();
		if (shown > 0 && shown <= 2) return false;
		if (shown > 0 && renderedEndRow !== null && renderedEndRow > shown) return false;
		const bodyRows = host.bodyRows();
		if (shown > 0 && bodyRows > 0 && shown < bodyRows && renderedEndRow === null) return false;
		return findLiveTarget(currentRows) !== null;
	};

	/**
	 * Lock an active inline draft into target-gone state without rebinding or releasing input ownership
	 * when its addressed row disappears or stops accepting input. Deliberate Esc dismissal is required
	 * before board shortcuts resume.
	 */
	const reconcile = (currentRows: ReadonlyArray<DispatchBoardRow>): void => {
		if (inlineSteer === null || inlineSteer.status === "target-gone") return;
		if (findLiveTarget(currentRows) !== null) return;
		const target = inlineSteer;
		const match = currentRows.find((row) => row.runId === target.row.runId);
		const safeLabel = sanitizeCallTargetText(target.label);
		const message =
			match === undefined
				? `Worker ${safeLabel} is no longer available; draft cancelled.`
				: `Worker ${safeLabel} is no longer running; draft cancelled.`;
		inlineSteer = { status: "target-gone", row: target.row, label: target.label, message, notified: false };
		inlineInput.setValue("");
		inlineInput.focused = false;
		host.invalidate();
	};

	const close = (): void => {
		inlineSteer = null;
		inlineInput.setValue("");
		inlineInput.focused = false;
		host.invalidate();
	};

	return {
		state: (): InlineSteerState => inlineSteer,
		setRenderedEndRow(endRow: number | null): void {
			renderedEndRow = endRow;
		},
		renderBarLines: (width: number): string[] => renderInlineSteerBarLines(inlineSteer, inlineInput, width),
		inlineKey: (): string =>
			inlineSteer === null
				? ""
				: inlineSteer.status === "target-gone"
					? `gone:${inlineSteer.row.runId}:${inlineSteer.message}`
					: `active:${inlineSteer.row.runId}`,
		draftKey: (): string => (inlineSteer?.status === "active" ? `:${inlineInput.getValue()}` : ""),
		isOpen: (): boolean => inlineSteer !== null,
		isTargetGone: (): boolean => inlineSteer?.status === "target-gone",
		fits,
		canOpen: (): boolean => fits() && host.hasVisibleTarget(),
		canSubmitFor,
		canSubmit: (): boolean => inlineSteer?.status === "active" && canSubmitFor(host.rows()),
		reconcile,
		open(): DispatchBoardRow | null {
			if (!fits()) return null;
			const row = host.visibleSelected(host.rows());
			if (row === null || !isDispatchBoardRowSteerable(row)) return null;
			inlineSteer = {
				status: "active",
				row,
				label: row.agentId,
			};
			inlineInput.setValue("");
			inlineInput.focused = true;
			host.invalidate();
			return row;
		},
		close,
		handleInput(data: string): InlineSteerInputOutcome {
			if (inlineSteer === null) return { kind: "cancel" };
			if (matchesKey(data, "escape")) {
				close();
				return { kind: "cancel" };
			}
			const currentRows = host.rows();
			reconcile(currentRows);
			if (inlineSteer.status === "target-gone") {
				const alreadyNotified = inlineSteer.notified;
				inlineSteer.notified = true;
				return {
					kind: "target-gone",
					label: inlineSteer.label,
					runId: inlineSteer.row.runId,
					message: inlineSteer.message,
					alreadyNotified,
				};
			}
			// Never type into or submit hidden steer input when displayed height clips it off-screen.
			const shown = host.effectiveDisplayedRows();
			if (shown > 0 && (shown <= 2 || (renderedEndRow !== null && renderedEndRow > shown))) {
				return { kind: "typing" };
			}
			if (matchesKey(data, "enter")) {
				if (!canSubmitFor(currentRows)) return { kind: "typing" };
				const text = inlineInput.getValue().trim();
				const row = inlineSteer.row;
				close();
				if (text.length === 0) return { kind: "cancel" };
				return { kind: "submit", text, row };
			}
			inlineInput.handleInput(data);
			host.invalidate();
			return { kind: "typing" };
		},
	};
}

type ActiveTakeoverSnapshot = NonNullable<ReturnType<ReturnType<typeof createDispatchTakeoverController>["snapshot"]>>;

function renderTakeoverFrame(params: {
	activeTakeover: ActiveTakeoverSnapshot;
	currentRows: ReadonlyArray<DispatchBoardRow>;
	snapshot: TelemetrySnapshot | undefined;
	inlineRows: string[];
	width: number;
	budget: number;
	displayedBodyRows: number;
}): {
	lines: string[];
	renderedSelectedLine: { runId: string; lineIndex: number } | null;
	renderedInlineEndRow: number | null;
	targetRunId: string | null;
	shownRows: number;
} {
	const { activeTakeover, currentRows, snapshot, inlineRows, width, budget, displayedBodyRows } = params;
	const targetRow = currentRows.find((entry) => entry.runId === activeTakeover.view.runId) ?? null;
	const bodyBudget = Math.max(3, budget - inlineRows.length);
	const lines = renderDispatchTakeoverView({
		theme: pancodeTheme(),
		row: targetRow,
		fold: activeTakeover.fold,
		fleet: activeTakeover.fleet,
		evidence: targetRow ? deriveRunEvidenceState(snapshot, targetRow.runId) : undefined,
		view: activeTakeover.view,
		width,
		budget: bodyBudget,
		nowMs: Date.now(),
	});
	const combined = [...lines.slice(0, bodyBudget), ...inlineRows];
	return {
		lines: combined,
		renderedSelectedLine: targetRow !== null ? { runId: targetRow.runId, lineIndex: 0 } : null,
		renderedInlineEndRow: inlineRows.length > 0 ? combined.length : null,
		targetRunId: targetRow?.runId ?? null,
		shownRows: Math.min(lines.length, budget - inlineRows.length, displayedBodyRows || Infinity),
	};
}

function layoutDispatchBoardLines(params: {
	currentRows: ReadonlyArray<DispatchBoardRow>;
	safeWidth: number;
	budget: number;
	bodyRows: number;
	snapshot: TelemetrySnapshot | undefined;
	selectedRunId: string | null;
	isExpanded: boolean;
	detailWindow: { offset: number; pageRows: number };
	unread: string | null;
	entries: ReadonlyArray<HintEntry>;
	esc: HintEntry;
	initialKeyRows: string[];
	tabRows: string[];
	tabIds: ReadonlyArray<string | null>;
	inlineRows: string[];
}): {
	lines: string[];
	selectedLineIndex: number;
	inlineEndRow: number | null;
	detailLine: number;
	lineTargets: Map<number, BoardLineTarget>;
	listOuter: number;
	detailStartRow: number;
	split: boolean;
} {
	const {
		currentRows,
		safeWidth,
		budget,
		bodyRows,
		snapshot,
		selectedRunId,
		isExpanded,
		detailWindow,
		unread,
		entries,
		esc,
		tabRows,
		tabIds,
		inlineRows,
	} = params;
	const reservedRows = inlineRows.length + tabRows.length;
	let keyRows = params.initialKeyRows;
	const bodyAt = (rowsUsed: number): FormattedDispatchBoardBody =>
		formatDispatchBoardBody(
			currentRows,
			safeWidth,
			Math.max(1, budget - rowsUsed - reservedRows),
			snapshot,
			selectedRunId,
			isExpanded,
			bodyRows > 0,
			detailWindow,
			unread,
		);
	let body = bodyAt(keyRows.length);
	// The detail's fold marker already names Enter, so the dropped-key row does not name it again (fleet finding 20).
	const namesEnter = (lines: ReadonlyArray<string>): boolean =>
		lines.some((line) => stripPaint(line).includes("[Enter] detail"));
	if (namesEnter(body.lines) && namesEnter(keyRows)) {
		const candidate = droppedKeyRows(
			entries.filter((entry) => entry.key !== "Enter"),
			safeWidth,
			esc,
		);
		const fewer = capKeyRows(candidate, bodyRows, budget, reservedRows);
		const roomier = bodyAt(fewer.length);
		if (namesEnter(roomier.lines)) {
			keyRows = fewer;
			body = roomier;
		}
	}
	let lines: string[];
	let selectedLineIndex = -1;
	let inlineEndRow: number | null = null;
	const lineTargets = new Map<number, BoardLineTarget>();
	let shownBodyLength = 0;
	if (currentRows.length === 0) {
		const emptyCap = bodyRows > 0 ? Math.max(0, budget - reservedRows) : body.lines.length;
		const shownBody = reservedRows > 0 ? body.lines.slice(0, emptyCap) : body.lines;
		shownBodyLength = shownBody.length;
		lines = reservedRows > 0 ? [...shownBody, ...tabRows, ...inlineRows] : body.lines;
		inlineEndRow = inlineRows.length > 0 ? lines.length : null;
	} else {
		const bodyCap = bodyRows > 0 ? Math.max(0, budget - reservedRows - keyRows.length) : Infinity;
		const shownBody = body.lines.slice(0, bodyCap);
		shownBodyLength = shownBody.length;
		selectedLineIndex = body.selectedLineIndex < shownBody.length ? body.selectedLineIndex : -1;
		for (const [lineIndex, runId] of body.runLineIds) {
			if (lineIndex < shownBody.length) lineTargets.set(lineIndex, { kind: "run", runId });
		}
		lines = [...shownBody, ...tabRows, ...inlineRows, ...keyRows];
		inlineEndRow = inlineRows.length > 0 ? shownBody.length + reservedRows : null;
	}
	for (let i = 0; i < tabRows.length; i += 1) {
		const tabId = tabIds[i];
		if (tabId !== null && tabId !== undefined) lineTargets.set(shownBodyLength + i, { kind: "hidden-tab", tabId });
	}
	const bodyCap = bodyRows > 0 ? budget - reservedRows - keyRows.length : Infinity;
	const detailLine = (body.detailLineIndex ?? -1) < bodyCap ? (body.detailLineIndex ?? -1) : -1;
	const detailStartRow = body.detailStartRow >= 0 && body.detailStartRow < shownBodyLength ? body.detailStartRow : -1;
	return {
		lines,
		selectedLineIndex,
		inlineEndRow,
		detailLine,
		lineTargets,
		listOuter: body.listOuter,
		detailStartRow,
		split: body.split,
	};
}

export function createDispatchBoardView(
	rows: () => ReadonlyArray<DispatchBoardRow>,
	telemetry: () => TelemetrySnapshot | undefined,
	options?: DispatchTakeoverControllerOptions & { failureReview?: FleetFailureReview },
): DispatchBoardView {
	const takeover = createDispatchTakeoverController(options);
	let armedCancelRunId: string | null = null;
	let selectedRunId: string | null = null;
	// Until the operator moves the cursor, the pick is the board's own, so a live run that registers after the board
	// opened takes it over from a finished one.
	let chosen = false;
	// Detail is a property of the operator's attention, not of a run, so it follows the cursor rather than pinning to
	// the row it was opened on. The board opens folded at every tier, so Esc from the list closes it in one press.
	let expanded = false;
	const detailWindow = { offset: 0, pageRows: 0 };
	let collectivesKey: () => boolean = () => false;
	let popOutAvailable: () => boolean = () => false;
	let popOutAction: () => void = () => {};
	// While the cursor is on a hidden tab's row the runs have no selected row.
	const tabs = hiddenTabCursor(() => view.invalidate());
	let bodyRows = 0;
	let displayedBodyRows = 0;
	const review = pendingFailureReview(options?.failureReview);
	let renderedSelectedLine: { runId: string; lineIndex: number } | null = null;
	let lineTargets: ReadonlyMap<number, BoardLineTarget> = new Map();
	let lastListOuter = 0;
	let lastDetailStartRow = -1;
	let lastSplit = false;
	let memo: {
		key: string;
		lines: string[];
		selectedLineIndex: number;
		inlineEndRow: number | null;
		lineTargets: ReadonlyMap<number, BoardLineTarget>;
		lastListOuter: number;
		lastDetailStartRow: number;
		lastSplit: boolean;
	} | null = null;

	const effectiveDisplayedRows = (): number => {
		if (bodyRows > 0 && displayedBodyRows > 0) return Math.min(bodyRows, displayedBodyRows);
		return displayedBodyRows > 0 ? displayedBodyRows : bodyRows;
	};
	const isTargetHeightTooShort = (): boolean => bodyRows > 0 && bodyRows <= 2;
	const hasVisibleTargetFor = (
		currentRows: ReadonlyArray<DispatchBoardRow>,
		selected: DispatchBoardRow | null,
	): boolean => {
		if (currentRows.length === 0) return false;
		const shown = effectiveDisplayedRows();
		if (shown > 0 && shown <= 2) return false;
		// A clipped body needs the selected row drawn inside it; an unclipped one only rejects a row drawn below it.
		const clipped = bodyRows > 0 && shown < bodyRows;
		if (shown <= 0 || (!clipped && renderedSelectedLine === null)) return true;
		if (selected === null || renderedSelectedLine === null) return false;
		if (renderedSelectedLine.runId !== selected.runId) return !clipped;
		return renderedSelectedLine.lineIndex >= 0 && renderedSelectedLine.lineIndex < shown;
	};
	const visibleSelected = (currentRows: ReadonlyArray<DispatchBoardRow>): DispatchBoardRow | null => {
		if (currentRows.length === 0) return null;
		const selected = normalizeSelection(currentRows);
		return hasVisibleTargetFor(currentRows, selected) ? selected : null;
	};
	const hasVisibleTarget = (): boolean => {
		const currentRows = rows();
		return currentRows.length > 0 && hasVisibleTargetFor(currentRows, normalizeSelection(currentRows));
	};
	const detailExpanded = (): boolean => expanded && hasVisibleTarget();
	/** The selected row when it is one worker run; a plan or a council is several, and each has its own row or detail. */
	const tabRow = (): DispatchBoardRow | null => {
		const row = visibleSelected(rows());
		return row !== null && row.plan === undefined && row.council === undefined ? row : null;
	};
	const steer = createInlineSteerController({
		rows,
		bodyRows: () => bodyRows,
		displayedBodyRows: () => displayedBodyRows,
		effectiveDisplayedRows,
		hasVisibleTarget,
		visibleSelected,
		invalidate: () => {
			memo = null;
		},
	});

	const normalizeSelection = (
		currentRows: ReadonlyArray<DispatchBoardRow>,
		visibleRows = selectableBoardRows(currentRows),
	): DispatchBoardRow | null => {
		if (visibleRows.length === 0) {
			selectedRunId = null;
			return null;
		}
		if (tabs.selected() !== null) return null;
		const previous = currentRows.find((row) => row.runId === selectedRunId);
		const held = visibleRows.find((row) => row.runId === selectedRunId);
		const isLive = (row: DispatchBoardRow): boolean => isDispatchBoardRowCancellable(row);
		const live = chosen || (held !== undefined && isLive(held)) ? undefined : visibleRows.find(isLive);
		const selected =
			live ??
			held ??
			visibleRows.find(
				(row) =>
					previous?.council !== undefined &&
					row.council?.group === previous.council.group &&
					row.council.label === previous.council.label,
			) ??
			visibleRows[0] ??
			null;
		if (selectedRunId !== selected?.runId) detailWindow.offset = 0;
		selectedRunId = selected?.runId ?? null;
		return selected;
	};

	const moveSelection = (delta: -1 | 1 | "first" | "last"): void => {
		const currentRows = rows();
		const visibleRows = selectableBoardRows(currentRows);
		const landed = tabs.move(delta, visibleRows, () => normalizeSelection(currentRows, visibleRows), expanded);
		if (landed !== null) {
			if (landed !== "tab") view.selectRun(landed.runId);
			return;
		}
		if (currentRows.length === 0) return;
		const selected = normalizeSelection(currentRows, visibleRows);
		if (selected === null || !hasVisibleTargetFor(currentRows, selected) || visibleRows.length < 2) return;
		const index = visibleRows.findIndex((row) => row.runId === selected.runId);
		const nextIndex =
			delta === "first"
				? 0
				: delta === "last"
					? visibleRows.length - 1
					: (index + delta + visibleRows.length) % visibleRows.length;
		selectedRunId = visibleRows[nextIndex]?.runId ?? selected.runId;
		chosen = true;
		detailWindow.offset = 0;
		review.target = expanded ? (visibleRows[nextIndex] ?? selected) : null;
	};

	const view: DispatchBoardView = {
		render(width: number): string[] {
			const currentRows = rows();
			steer.reconcile(currentRows);
			const selected = normalizeSelection(currentRows);
			const snapshot = telemetry();
			const safeWidth = Math.max(1, width);
			const budget = bodyRows > 0 ? bodyRows : DOCK_BODY_ROWS_MAX;
			const activeTakeover = takeover.snapshot();
			if (activeTakeover !== null) {
				const frame = renderTakeoverFrame({
					activeTakeover,
					currentRows,
					snapshot,
					inlineRows: steer.renderBarLines(safeWidth),
					width: safeWidth,
					budget,
					displayedBodyRows,
				});
				renderedSelectedLine = frame.renderedSelectedLine;
				steer.setRenderedEndRow(frame.renderedInlineEndRow);
				review.shown(frame.targetRunId, activeTakeover.view.detailRow, frame.shownRows);
				return frame.lines;
			}
			const inlineKey = steer.inlineKey();
			// At 1-2 granted target body rows, table + inline steer would be sliced off-screen; render a single-line fallback.
			// During canvas spring expansion on a taller terminal, keep laying out the full target page so the reveal does not flash this fallback.
			if (isTargetHeightTooShort()) {
				const fallbackKey = `short|${safeWidth}|${budget}|${skinEpoch()}|${inlineKey}|${currentRows.map(rowSignature).join(";")}`;
				renderedSelectedLine = null;
				steer.setRenderedEndRow(null);
				lineTargets = new Map();
				lastListOuter = safeWidth;
				lastDetailStartRow = -1;
				lastSplit = false;
				if (memo?.key === fallbackKey) return memo.lines;
				// A row that fails changes its signature, so the count is taken only when the line is built, as below.
				const lines = renderShortBoardFallback(currentRows, steer.state(), safeWidth, review.unreadNote());
				memo = {
					key: fallbackKey,
					lines,
					selectedLineIndex: -1,
					inlineEndRow: null,
					lineTargets,
					lastListOuter,
					lastDetailStartRow,
					lastSplit,
				};
				return lines;
			}
			// A waiting retry counts down by the second, so its row is keyed on the second.
			const clock = currentRows.some((row) => row.retry !== undefined) ? Math.floor(Date.now() / 1000) : 0;
			const evidence =
				snapshot?.runs
					.filter((run) => run.evidence)
					.map((run) => run.runId)
					.join(",") ?? "";
			const visible = hasVisibleTargetFor(currentRows, selected);
			const isExpanded = expanded && visible;
			const hintBoard = {
				selectedRow: () => selected,
				detailExpanded: () => isExpanded,
				cancelArmed: () => visible && selected !== null && armedCancelRunId === selected.runId,
				offersCollectives: view.offersCollectives,
				isInlineSteerOpen: view.isInlineSteerOpen,
				isInlineSteerTargetGone: view.isInlineSteerTargetGone,
				hasVisibleTarget: () => visible,
				canOpenInlineSteer: () => visible && steer.fits(),
				canSubmitInlineSteer: () => steer.canSubmitFor(currentRows),
				takeoverActive: view.takeoverActive,
				canTakeover: () => visible && takeover.canOpen(selected),
				unreadFailures: view.unreadFailures,
				selectedHiddenTab: view.selectedHiddenTab,
				offersPopOut: view.offersPopOut,
			};
			const entries = dispatchBoardHintEntries(hintBoard);
			const esc = dispatchBoardEscapeEntry(hintBoard);
			const inlineRows = steer.renderBarLines(safeWidth);
			const renderedTabs = tabs.rendered(pancodeTheme(), safeWidth, budget);
			const tabRows = renderedTabs.lines;
			const reservedRows = inlineRows.length + tabRows.length;
			const rawKeyRows = droppedKeyRows(entries, safeWidth, esc);
			const keyRows = capKeyRows(rawKeyRows, bodyRows, budget, reservedRows);
			const draftKey = steer.draftKey();
			const key = `${tabs.signature()}|${safeWidth}|${budget}|${selectedRunId}|${isExpanded}|${detailWindow.offset}|${tierRevision()}|${skinEpoch()}|${clock}|${evidence}|${inlineKey}${draftKey}|${view.offersCollectives() ? 1 : 0}|${view.offersPopOut() ? 1 : 0}|${keyRows.join("/")}|${currentRows.map(rowSignature).join(";")}`;
			// The reveal animation reuses a layout, so its detail can come into view without a new one. A review drops the
			// layout, because the unread note is part of it.
			if (memo?.key === key && review.shown(selectedRunId, review.detailLine, displayedBodyRows)) memo = null;
			if (memo?.key === key) {
				renderedSelectedLine =
					selectedRunId !== null && memo.selectedLineIndex >= 0
						? { runId: selectedRunId, lineIndex: memo.selectedLineIndex }
						: null;
				steer.setRenderedEndRow(memo.inlineEndRow);
				lineTargets = memo.lineTargets;
				lastListOuter = memo.lastListOuter;
				lastDetailStartRow = memo.lastDetailStartRow;
				lastSplit = memo.lastSplit;
				return memo.lines;
			}
			// A row that fails changes its signature, so the count is taken only with a layout.
			const layout = layoutDispatchBoardLines({
				currentRows,
				safeWidth,
				budget,
				bodyRows,
				snapshot,
				selectedRunId: tabs.selected() === null ? selectedRunId : null,
				isExpanded,
				detailWindow,
				unread: review.unreadNote(),
				entries,
				esc,
				initialKeyRows: keyRows,
				tabRows,
				tabIds: renderedTabs.tabIds,
				inlineRows,
			});
			renderedSelectedLine =
				selectedRunId !== null && layout.selectedLineIndex >= 0
					? { runId: selectedRunId, lineIndex: layout.selectedLineIndex }
					: null;
			steer.setRenderedEndRow(layout.inlineEndRow);
			lineTargets = layout.lineTargets;
			lastListOuter = layout.listOuter;
			lastDetailStartRow = layout.detailStartRow;
			lastSplit = layout.split;
			memo = {
				key,
				lines: layout.lines,
				selectedLineIndex: layout.selectedLineIndex,
				inlineEndRow: layout.inlineEndRow,
				lineTargets,
				lastListOuter,
				lastDetailStartRow,
				lastSplit,
			};
			review.detailLine = layout.detailLine;
			if (review.shown(selectedRunId, review.detailLine, displayedBodyRows)) memo = null;
			return layout.lines;
		},
		setBodyRows(next: number): void {
			bodyRows = Math.max(0, Math.floor(next));
		},
		setDisplayedBodyRows(next: number): void {
			displayedBodyRows = Math.max(0, Math.floor(next));
		},
		selectedRow(): DispatchBoardRow | null {
			return normalizeSelection(rows());
		},
		selectRun(runId: string, options?: { readonly expandDetail?: boolean }): boolean {
			const currentRows = rows();
			const visibleRows = selectableBoardRows(currentRows);
			const match = visibleRows.find((row) => row.runId === runId);
			if (match === undefined) return false;
			selectedRunId = match.runId;
			tabs.leave();
			chosen = true;
			armedCancelRunId = null;
			detailWindow.offset = 0;
			if (options?.expandDetail !== undefined) expanded = options.expandDetail;
			review.target = expanded ? match : null;
			memo = null;
			return true;
		},
		selectPrevious: () => moveSelection(-1),
		selectNext: () => moveSelection(1),
		selectEdge: (edge) => moveSelection(edge),
		resetSelection(): void {
			selectedRunId = null;
			tabs.leave();
			chosen = false;
			expanded = false;
			review.target = null;
			takeover.reset();
			steer.close();
			displayedBodyRows = 0;
			renderedSelectedLine = null;
			lineTargets = new Map();
			lastListOuter = 0;
			lastDetailStartRow = -1;
			lastSplit = false;
			steer.setRenderedEndRow(null);
			detailWindow.offset = 0;
			normalizeSelection(rows());
		},
		toggleDetail(): void {
			const row = visibleSelected(rows());
			if (row === null) return;
			expanded = !expanded;
			review.target = expanded ? row : null;
			detailWindow.offset = 0;
		},
		scrollDetail(direction): void {
			if (detailExpanded()) detailWindow.offset = Math.max(0, detailWindow.offset + direction * detailWindow.pageRows);
		},
		scrollDetailLines(delta: number): void {
			if (detailExpanded()) detailWindow.offset = Math.max(0, detailWindow.offset + delta);
		},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (steer.isOpen()) {
				return event.type === "wheel" ? { handled: true, render: false } : undefined;
			}
			if (takeover.active()) {
				if (event.type !== "wheel") return undefined;
				const dir = Math.sign(event.wheelDelta ?? 0);
				if (dir !== 0) view.scrollTakeover(dir * 3);
				return { handled: true, render: true };
			}
			if (event.type === "wheel") {
				const dir = Math.sign(event.wheelDelta ?? 0);
				if (dir === 0) return { handled: true, render: false };
				const overDetail = lastSplit ? event.x >= lastListOuter : lastDetailStartRow >= 0 && event.y >= lastDetailStartRow;
				if (detailExpanded() && overDetail) {
					view.scrollDetailLines(dir * 3);
				} else {
					moveSelection(dir > 0 ? 1 : -1);
				}
				return { handled: true, render: true };
			}
			if (event.type !== "press" || event.button !== "left" || event.shift || event.ctrl || event.alt) {
				return undefined;
			}
			const target = lineTargets.get(event.y);
			if (target === undefined) return undefined;
			if (target.kind === "run") {
				if (lastSplit && event.x >= lastListOuter) return undefined;
				if (tabs.selected() === null && selectedRunId === target.runId) {
					view.toggleDetail();
				} else {
					view.selectRun(target.runId);
				}
				return { handled: true, render: true };
			}
			armedCancelRunId = null;
			tabs.select(target.tabId);
			return { handled: true, render: true };
		},
		detailExpanded,
		takeoverActive: () => takeover.active(),
		canTakeover: () => takeover.canOpen(visibleSelected(rows())),
		openTakeover(): boolean {
			const row = visibleSelected(rows());
			if (row === null || !takeover.open(row)) return false;
			review.target = row;
			memo = null;
			return true;
		},
		closeTakeover(): void {
			review.target = null;
			const followed = takeover.close();
			if (followed !== null) selectedRunId = followed;
			memo = null;
		},
		scrollTakeover(action): void {
			takeover.scroll(action);
			memo = null;
		},
		toggleTakeoverTask(): void {
			takeover.toggleTask();
			memo = null;
		},
		pollLiveFeed(): boolean {
			const result = takeover.poll(rows());
			if (result.followedRunId !== null) selectedRunId = result.followedRunId;
			if (result.changed) memo = null;
			return result.changed;
		},
		isInlineSteerOpen: steer.isOpen,
		isInlineSteerTargetGone: steer.isTargetGone,
		isTargetHeightTooShort,
		hasVisibleTarget,
		canOpenInlineSteer: steer.canOpen,
		canSubmitInlineSteer: steer.canSubmit,
		openInlineSteer: steer.open,
		closeInlineSteer: steer.close,
		handleInlineSteerInput: steer.handleInput,
		cancelArmed(): boolean {
			const row = visibleSelected(rows());
			return row !== null && armedCancelRunId === row.runId;
		},
		armCancel(on: boolean): void {
			if (!on) tabs.disarm();
			let next: string | null = null;
			if (on) {
				const currentRows = rows();
				if (currentRows.length === 0) return;
				const row = normalizeSelection(currentRows);
				if (!hasVisibleTargetFor(currentRows, row)) return;
				next = row?.runId ?? null;
			}
			if (next === armedCancelRunId) return;
			armedCancelRunId = next;
			memo = null;
		},
		wantsGrowth(): boolean {
			return takeover.active() || detailExpanded() || tierPolicy().boardFacts === "all";
		},
		offersCollectives: () => collectivesKey(),
		setCollectivesKey(available: () => boolean): void {
			collectivesKey = available;
			memo = null;
		},
		offersTab: () => tabs.wired() && tabRow() !== null,
		setWindowTabs: tabs.wire,
		selectedHasTab: () => tabs.hasTab(tabRow()),
		openTab: () => tabs.open(tabRow()),
		selectedHiddenTab: tabs.selected,
		windowTabKey: (data) => !takeover.active() && tabs.key(data, tabRow),
		unreadFailures: () => review.unread,
		markFailuresRead(): void {
			review.markAllRead(rows());
			memo = null;
		},
		offersPopOut: () => popOutAvailable(),
		setPopOut(available: () => boolean, popOut: () => void): void {
			popOutAvailable = available;
			popOutAction = popOut;
			memo = null;
		},
		popOut(): void {
			if (popOutAvailable()) popOutAction();
		},
		invalidate(): void {
			memo = null;
		},
	};
	return view;
}
