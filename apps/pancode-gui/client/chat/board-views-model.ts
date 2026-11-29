// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The desktop board: which document to draw, how its rows read, when a view reruns, and which figures belong to
 * which turn. Pure: the panel and the conversation render what this returns and decide nothing.
 *
 * Every document passes the board's own validator again before it is drawn, whatever the server checked, so a
 * stale or foreign server can never put a control character, an unbounded list or a path outside the workspace
 * on screen.
 */

import { boardFailureDocument } from "../../../../src/core/views/board-source.js";
import {
	type BoardSection,
	type BoardStatusState,
	type BoardTableCell,
	type BoardViewDocument,
	validateBoardView,
} from "../../../../src/core/views/board-view.js";
import type { BoardFigure, BoardImage, BoardViewEntry } from "../../contracts/board-views.js";
import type { Turn } from "../../contracts/sessions.js";
import type { StatusTone } from "../design/status-model.js";

/** The document as the board draws it, or one failed row saying why it is not drawn. */
export function drawableBoardDocument(title: string, value: unknown): BoardViewDocument {
	const checked = validateBoardView(value);
	return checked.ok ? checked.document : boardFailureDocument(title, `This view cannot be drawn: ${checked.reason}`);
}

export const BOARD_STATE_TONES: Readonly<Record<BoardStatusState, StatusTone>> = {
	ok: "success",
	fail: "fail",
	pending: "unverified",
	skipped: "neutral",
};

/** The state in words, for the screen reader: the glyph carries it on screen. */
export const BOARD_STATE_WORDS: Readonly<Record<BoardStatusState, string>> = {
	ok: "OK",
	fail: "Failed",
	pending: "Pending",
	skipped: "Skipped",
};

export function boardCellText(cell: BoardTableCell): string {
	if (cell === null) return "";
	if (typeof cell === "number")
		return Number.isInteger(cell) ? cell.toLocaleString("en-US") : String(Number(cell.toPrecision(6)));
	return cell;
}

export interface BoardTableView {
	readonly columns: readonly { readonly name: string; readonly numeric: boolean }[];
	readonly rows: readonly {
		readonly cells: readonly string[];
		readonly highlighted: boolean;
		/** The word that opens this row one level down; absent for a row that does not open. */
		readonly open?: string;
	}[];
}

/** A column of numbers (and blanks) aligns right; the highlighted row is the one the view marks; a row may open. */
export function boardTableView(section: Extract<BoardSection, { kind: "table" }>): BoardTableView {
	return {
		columns: section.columns.map((name, index) => ({
			name,
			numeric:
				section.rows.some((row) => typeof row[index] === "number") &&
				section.rows.every((row) => row[index] === null || typeof row[index] === "number"),
		})),
		rows: section.rows.map((row, index) => {
			const open = section.open?.[index] ?? null;
			return {
				cells: row.map(boardCellText),
				highlighted: index === section.highlight,
				...(open !== null ? { open } : {}),
			};
		}),
	};
}

/** "Updated 14:05" today, with the date on another day; local time. */
export function boardUpdatedWords(iso: string, now: Date): string {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	const two = (value: number): string => String(value).padStart(2, "0");
	const clock = `${two(at.getHours())}:${two(at.getMinutes())}`;
	return at.toDateString() === now.toDateString()
		? `Updated ${clock}`
		: `Updated ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${clock}`;
}

/**
 * Where the board stands in one view: the open words followed down from its top document, newest last. The
 * document shown is the view loaded with the last word; Back drops it.
 */
export type BoardTrail = readonly string[];

export function boardOpenWord(trail: BoardTrail): string | undefined {
	return trail.at(-1);
}

/**
 * The dataset a Data view drill-down shows, as an index into the session's board facts: the core Data view names
 * dataset n `d<n>`. Null for any other view or word.
 */
export function boardDatasetIndex(view: string, open: string | undefined): number | null {
	if (view !== "data" || open === undefined) return null;
	const match = /^d(\d{1,4})$/u.exec(open);
	return match ? Number(match[1]) : null;
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/u;
const DRAWABLE = new Set<string>(["image/png", "image/jpeg", "image/gif", "image/webp", "image/svg+xml"]);

/**
 * A `data:` URL for an image the server sent, or null. SVG is drawn only this way: an `<img>` renders SVG with
 * scripts, event handlers and external loads disabled, and the bytes never reach the page as a document.
 */
export function boardImageSource(image: BoardImage | undefined): string | null {
	if (image?.status !== "image" || !DRAWABLE.has(image.mimeType) || !BASE64.test(image.data)) return null;
	return `data:${image.mimeType};base64,${image.data}`;
}

export function boardImageLabel(path: string, output: { cell: number; index: number } | undefined): string {
	return output === undefined ? path : `${path}, cell ${output.cell}, output ${output.index}`;
}

/** The view to show: the one picked while it is still offered, else the first. */
export function shownBoardView(views: readonly BoardViewEntry[], picked: string | null): BoardViewEntry | undefined {
	return views.find((view) => view.id === picked) ?? views[0];
}

/** A file's time can trail the turn's own clock by a moment, and a figure is written before the turn reports its end. */
const FIGURE_SLACK_MS = 2_000;

/**
 * The figures a turn produced: those whose file was written between the turn's start and its end. A replayed turn
 * has no recorded times, so it claims none; the board's Chart view still lists every figure.
 */
export function turnFigures(
	figures: readonly BoardFigure[],
	row: Pick<Turn, "startedAt" | "finishedAt" | "status"> | undefined,
): BoardFigure[] {
	if (row === undefined || row.status === "running" || row.startedAt === null || row.finishedAt === null) return [];
	const start = Date.parse(row.startedAt) - FIGURE_SLACK_MS;
	const end = Date.parse(row.finishedAt) + FIGURE_SLACK_MS;
	if (Number.isNaN(start) || Number.isNaN(end)) return [];
	return figures
		.filter((figure) => {
			const at = Date.parse(figure.at);
			return at >= start && at <= end;
		})
		.reverse();
}

export function figureKey(figure: BoardFigure): string {
	return figure.output === undefined ? figure.path : `${figure.path}#${figure.output.cell}.${figure.output.index}`;
}

export function figureAlt(figure: BoardFigure): string {
	const made = figure.madeBy !== undefined && figure.madeBy !== figure.path ? ` made by ${figure.madeBy}` : "";
	return `Figure ${boardImageLabel(figure.path, figure.output)}${made}`;
}
