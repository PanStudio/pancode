// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `pancode board view --watch <selection-file>`: the process inside the board dock.
 *
 * It draws the view the operator picked from the documents PanCode writes (src/domains/panes/board-files.ts), cycles
 * views and scrolls on its own, and sends PanCode one tap line for each thing only PanCode can do: load a view, run it
 * again, open a row one level down, hide the dock. It never runs a view and never loads the interactive theme; color
 * comes from core theme roles and glyphs from the shared table, so ASCII mode and NO_COLOR read as the TUI does.
 */

import { appendFileSync } from "node:fs";
import path from "node:path";
import { boardGlyphs } from "../core/board-glyphs.js";
import { GLYPH } from "../core/glyphs.js";
import { COLOR_DEPTHS, type ColorDepth, colorDepth } from "../core/terminal-preferences.js";
import { type BoardTextMeasure, layoutBoardView } from "../core/views/board-layout.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import {
	BOARD_TAP_LINE_MAX,
	type BoardSelection,
	type BoardTap,
	type BoardViewFile,
	encodeBoardTap,
	readBoardSelection,
	readBoardViewFile,
} from "../domains/panes/board-files.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui-primitives.js";
import { type BoardPaneRow, createBoardImages } from "./board-images.js";
import { createRolePaint, type RolePaint } from "./role-paint.js";

const HELP = `usage: pancode board view --watch <selection-file> [--dock-taps <file>] [--color-depth <depth>]

The process inside the board dock. PanCode opens it; run by hand it draws the
board a running session writes, and q quits it.
`;

const POLL_MS = 250;
/** Two cells: the row cursor, then a space. */
const MARGIN = 2;
const PLAIN_WIDTH = 80;

const measure: BoardTextMeasure = {
	cells: (text) => visibleWidth(text),
	fit: (text, cells) => (cells <= 0 ? "" : truncateToWidth(text, cells, GLYPH.ellipsis)),
	wrap: (text, cells) => wrapTextWithAnsi(text, Math.max(1, cells)),
};

interface ParsedArgs {
	watch: string;
	taps: string | null;
	colorDepth?: ColorDepth;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedArgs | "help" | string {
	let watch: string | undefined;
	let taps: string | null = null;
	let colorDepth: ColorDepth | undefined;
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--help" || arg === "-h") return "help";
		const value = argv[i + 1];
		if (arg !== "--watch" && arg !== "--dock-taps" && arg !== "--color-depth") return `unknown argument: ${arg}`;
		if (value === undefined || value.startsWith("-")) return `${arg} needs a value`;
		i++;
		if (arg === "--watch") watch = value;
		else if (arg === "--dock-taps") taps = value;
		else {
			const depth = COLOR_DEPTHS.find((entry) => entry === value);
			if (depth === undefined) return `--color-depth takes one of ${COLOR_DEPTHS.join(", ")}`;
			colorDepth = depth;
		}
	}
	if (watch === undefined) return "--watch <selection-file> is required";
	return { watch, taps, ...(colorDepth !== undefined ? { colorDepth } : {}) };
}

function paintRow(paint: RolePaint, row: BoardPaneRow): string {
	return row.spans === undefined ? row.painted : row.spans.map((span) => paint.fg(span.role, span.text)).join("");
}

/** The view's document file, read again only when it changed on disk. */
function createViewReader() {
	let viewId: string | null = null;
	let stamp: string | null = null;
	let file: BoardViewFile | null = null;
	let reason: string | null = null;
	return {
		read(selection: BoardSelection | null, id: string | null): { file: BoardViewFile | null; reason: string | null } {
			if (id !== viewId) {
				viewId = id;
				stamp = null;
				file = null;
				reason = null;
			}
			const entry = selection?.views.find((view) => view.id === id);
			if (!selection || !entry) return { file: null, reason: null };
			const result = readBoardViewFile(path.join(selection.dir, entry.file), entry.id, stamp);
			if (result.status === "read") {
				stamp = result.stamp;
				file = result.file;
				reason = null;
			} else if (result.status === "invalid") reason = result.reason;
			else if (result.status === "missing") {
				stamp = null;
				file = null;
			}
			return { file, reason };
		},
	};
}

export async function runBoardView(argv: ReadonlyArray<string>): Promise<number> {
	const parsed = parseArgs(argv);
	if (parsed === "help") {
		process.stdout.write(HELP);
		return 0;
	}
	if (typeof parsed === "string") {
		process.stderr.write(`pancode board view: ${parsed}\n${HELP}`);
		return 2;
	}
	const glyphs = boardGlyphs();
	const reader = createViewReader();

	if (process.stdout.isTTY !== true || process.stdin.isTTY !== true) {
		const selection = readBoardSelection(parsed.watch);
		const id = selection?.request ?? selection?.views[0]?.id ?? null;
		const { file, reason } = reader.read(selection, id);
		const document = file?.document;
		const lines =
			document === undefined
				? [reason ?? (selection === null ? "no board is running for this state directory" : "the view is not loaded")]
				: layoutBoardView(document, { width: PLAIN_WIDTH, measure, glyphs }).map((row) =>
						row.spans.map((span) => span.text).join(""),
					);
		process.stdout.write(`${lines.join("\n")}\n`);
		return 0;
	}

	const { PassiveProcessTerminal, TuiAltScreen, isKeyRelease, matchesKey } = await import("../engine/tui-primitives.js");
	const terminal = new PassiveProcessTerminal();
	const tui = new TuiAltScreen(terminal);
	const paint = createRolePaint(parsed.colorDepth);
	// The dock starts in the session's working directory, which is where image paths in a view resolve.
	const images = createBoardImages({
		cwd: process.cwd(),
		depth: parsed.colorDepth ?? colorDepth(),
		onReady: () => tui.requestRender(),
	});

	let selection: BoardSelection | null = null;
	let lastSeq = -1;
	let current: string | null = null;
	let file: BoardViewFile | null = null;
	let invalid: string | null = null;
	let top = 0;
	/** Index into the laid-out rows of the row the cursor is on; -1 when the view has nothing to open. */
	let cursor = -1;
	let laid: { document: BoardViewDocument; width: number; images: number; rows: BoardPaneRow[] } | null = null;
	let bodyRows = 1;

	const tap = (value: BoardTap): boolean => {
		if (parsed.taps === null) return false;
		try {
			const line = encodeBoardTap(value);
			if (line.length > BOARD_TAP_LINE_MAX) return false;
			appendFileSync(parsed.taps, line);
			return true;
		} catch {
			// PanCode is gone or its state root moved; the key does nothing rather than crash the dock.
			return false;
		}
	};

	const show = (viewId: string | null): void => {
		if (viewId === current) return;
		current = viewId;
		top = 0;
		cursor = -1;
		laid = null;
		if (viewId !== null) tap({ kind: "show", viewId });
	};

	const refresh = (): void => {
		const next = readBoardSelection(parsed.watch);
		if (next !== null) selection = next;
		const views = selection?.views ?? [];
		if (selection !== null && selection.seq !== lastSeq) {
			lastSeq = selection.seq;
			if (selection.request !== null && views.some((view) => view.id === selection?.request)) {
				// A request names the view PanCode wants shown; reselecting the same one still asks PanCode to load it.
				if (selection.request === current) tap({ kind: "show", viewId: current });
				show(selection.request);
			}
		}
		if (current === null || !views.some((view) => view.id === current)) show(views[0]?.id ?? null);
		const read = reader.read(selection, current);
		if (read.file !== file) {
			const drilled = read.file?.arg !== file?.arg;
			file = read.file;
			if (drilled) {
				top = 0;
				cursor = -1;
			}
		}
		invalid = read.reason;
	};

	const rowsAt = (width: number): BoardPaneRow[] => {
		const document = file?.document;
		if (document === undefined) return [];
		if (laid === null || laid.document !== document || laid.width !== width || laid.images !== images.version) {
			if (laid?.document !== document) images.refresh();
			// A picture landing adds rows above the cursor; it stays on the row it was on.
			const kept = laid?.rows[cursor]?.open;
			const rows = images.expand(layoutBoardView(document, { width, measure, glyphs }), width);
			laid = { document, width, images: images.version, rows };
			const at = kept === undefined ? -1 : rows.findIndex((row) => row.open === kept);
			if (at >= 0) cursor = at;
		}
		return laid.rows;
	};

	const openable = (rows: BoardPaneRow[]): number[] =>
		rows.flatMap((row, index) => (row.open === undefined ? [] : [index]));

	const header = (width: number): string[] => {
		const views = selection?.views ?? [];
		const index = views.findIndex((view) => view.id === current);
		const entry = views[index];
		const title = entry === undefined ? "board" : entry.title;
		const crumb = file?.arg === undefined ? "" : ` ${GLYPH.crumb} ${file.arg}`;
		const state = file?.loading ? ` ${GLYPH.ellipsis}` : "";
		const count = views.length > 1 ? `${index + 1}/${views.length}` : "";
		const left = ` ${paint.fg("heading", title)}${paint.fg("annotation", crumb)}${paint.fg("activity", state)}`;
		const gap = width - visibleWidth(left) - visibleWidth(count) - 1;
		const line = gap > 0 ? `${left}${" ".repeat(gap)}${paint.fg("positionCount", count)}` : left;
		return [truncateToWidth(line, width, GLYPH.ellipsis), paint.fg("divider", GLYPH.rule.repeat(Math.max(1, width)))];
	};

	const footer = (width: number, total: number): string => {
		const hints: Array<[string, string]> = [];
		if ((selection?.views.length ?? 0) > 1) hints.push(["tab", "view"]);
		if (cursor >= 0) hints.push([GLYPH.right, "open"]);
		if (file?.arg !== undefined) hints.push([GLYPH.left, "back"]);
		hints.push(["r", "refresh"], ["q", parsed.taps === null ? "quit" : "hide"]);
		const span = total <= bodyRows ? "" : `${top + 1}-${Math.min(total, top + bodyRows)}/${total}`;
		const room = width - visibleWidth(span) - 1;
		// Words go first from the right, so every key stays readable at 40 columns.
		let keys = "";
		for (let bare = 0; bare <= hints.length; bare++) {
			keys = ` ${hints
				.map(([key, word], index) =>
					index >= hints.length - bare
						? paint.fg("keyboardHint", `[${key}]`)
						: `${paint.fg("keyboardHint", `[${key}]`)} ${paint.fg("annotation", word)}`,
				)
				.join(" ")}`;
			if (visibleWidth(keys) <= room) break;
		}
		if (span.length === 0) return truncateToWidth(keys, width, "");
		const gap = width - visibleWidth(keys) - visibleWidth(span) - 1;
		return truncateToWidth(gap > 0 ? `${keys}${" ".repeat(gap)}${paint.fg("scrollMarker", span)}` : keys, width, "");
	};

	const emptyBody = (): string[] => {
		if (selection === null) return [paint.fg("emptyState", "waiting for PanCode to write the board")];
		if (selection.views.length === 0)
			return [
				paint.fg("emptyState", "No board views yet."),
				paint.fg("annotation", "A plugin adds one with board.views in its manifest."),
			];
		if (invalid !== null) return [paint.fg("error", `${GLYPH.error} this view's file is not valid: ${invalid}`)];
		return [paint.fg("activity", `loading ${GLYPH.ellipsis}`)];
	};

	const view = {
		render(width: number): string[] {
			const height = Math.max(4, terminal.rows);
			bodyRows = Math.max(1, height - 3);
			const inner = Math.max(1, width - MARGIN);
			const rows = rowsAt(inner);
			const opens = openable(rows);
			if (opens.length === 0) cursor = -1;
			else if (!opens.includes(cursor)) cursor = opens[0] ?? -1;
			top = Math.max(0, Math.min(top, Math.max(0, rows.length - bodyRows)));
			const body =
				rows.length === 0
					? emptyBody().map((line) => truncateToWidth(`${" ".repeat(MARGIN)}${line}`, width, GLYPH.ellipsis))
					: rows.slice(top, top + bodyRows).map((row, offset) => {
							const mark = top + offset === cursor ? paint.fg("selectedOption", GLYPH.cursor) : " ";
							const line = `${mark} ${paintRow(paint, row)}`;
							// A picture row is already sized to the inner width; a Kitty row carries an escape a cut would break.
							return row.spans === undefined ? line : truncateToWidth(line, width, "");
						});
			while (body.length < bodyRows) body.push("");
			return [...header(width), ...body, footer(width, rows.length)];
		},
		invalidate(): void {
			laid = null;
		},
	};
	tui.addChild(view);

	const cycle = (delta: number): void => {
		const views = selection?.views ?? [];
		if (views.length === 0) return;
		const index = Math.max(
			0,
			views.findIndex((entry) => entry.id === current),
		);
		show(views[(index + delta + views.length) % views.length]?.id ?? null);
	};

	const scroll = (delta: number): void => {
		top = Math.max(0, top + delta);
	};

	/** Up and Down walk the rows that open when a view has any, and scroll otherwise. */
	const step = (delta: number): void => {
		const opens = openable(laid?.rows ?? []);
		if (opens.length === 0) {
			scroll(delta);
			return;
		}
		const at = opens.indexOf(cursor);
		cursor = opens[Math.max(0, Math.min(opens.length - 1, (at < 0 ? 0 : at) + delta))] ?? cursor;
		if (cursor < top) top = cursor;
		if (cursor >= top + bodyRows) top = cursor - bodyRows + 1;
	};

	refresh();
	return await new Promise<number>((resolve) => {
		let settled = false;
		const timer = setInterval(() => {
			refresh();
			tui.requestRender();
		}, POLL_MS);
		const finish = (): void => {
			if (settled) return;
			settled = true;
			clearInterval(timer);
			removeInput();
			process.off("SIGTERM", finish);
			tui.stop();
			resolve(0);
		};
		const removeInput = tui.addInputListener((data: string) => {
			if (isKeyRelease(data)) return undefined;
			if (matchesKey(data, "ctrl+c")) {
				finish();
				return { consume: true };
			}
			if (matchesKey(data, "alt+k")) tap({ kind: "key" });
			else if (data === "q") {
				if (!tap({ kind: "hide" })) finish();
			} else if (matchesKey(data, "tab") || data === "]") cycle(1);
			else if (matchesKey(data, "shift+tab") || data === "[") cycle(-1);
			else if (/^[1-9]$/u.test(data)) {
				const target = selection?.views[Number(data) - 1];
				if (target) show(target.id);
			} else if (matchesKey(data, "up") || data === "k") step(-1);
			else if (matchesKey(data, "down") || data === "j") step(1);
			else if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+u")) scroll(-Math.max(1, bodyRows - 1));
			else if (matchesKey(data, "pageDown") || matchesKey(data, "ctrl+d")) scroll(Math.max(1, bodyRows - 1));
			else if (matchesKey(data, "home") || data === "g") top = 0;
			else if (matchesKey(data, "end") || data === "G") top = Number.MAX_SAFE_INTEGER;
			else if (data === "r") {
				if (current !== null) tap({ kind: "refresh", viewId: current });
			} else if (matchesKey(data, "enter") || matchesKey(data, "right") || data === "l") {
				const word = laid?.rows[cursor]?.open;
				if (current !== null && word !== undefined) tap({ kind: "open", viewId: current, arg: word });
			} else if (matchesKey(data, "left") || matchesKey(data, "backspace") || data === "h") {
				if (current !== null && file?.arg !== undefined) tap({ kind: "open", viewId: current });
			} else return undefined;
			tui.requestRender();
			return { consume: true };
		});
		process.once("SIGTERM", finish);
		tui.start();
		tui.requestRender();
	});
}
