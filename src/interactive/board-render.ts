// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { boardGlyphs } from "../core/board-glyphs.js";
import { recognizedImageProtocolOverride, terminalBackgroundColor } from "../core/terminal-background.js";
import { hostImageProtocol } from "../core/terminal-host.js";
import type { ColorDepth } from "../core/terminal-preferences.js";
import { displayImageMimeType } from "../core/tool-result-images.js";
import { type BoardRow, layoutBoardView } from "../core/views/board-layout.js";
import type { BoardViewDocument } from "../core/views/board-view.js";
import { notebookOutputImage } from "../domains/board-facts/index.js";
import { getCapabilities, Image, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { imageCellRows } from "../lib/image/cell-image.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

/** Rows one picture may take, so a tall chart leaves the rest of the board view on screen. */
const IMAGE_MAX_ROWS = 18;
const IMAGE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_CACHE_LIMIT = 16;

/** A laid-out board row, or one row of a picture already painted for the terminal. */
export type BoardPanelRow = BoardRow | { painted: string; spans?: undefined; open?: undefined };

/** Whether Kitty graphics reach the active terminal screen directly or through the pane host. */
function kittyReachesScreen(env: NodeJS.ProcessEnv = process.env): boolean {
	const detected = getCapabilities().images;
	if (recognizedImageProtocolOverride(env) !== null) return detected === "kitty";
	return hostImageProtocol(detected, env) === "kitty";
}

async function readImageSource(
	file: string,
	output: { cell: number; index: number } | undefined,
): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
	if (output !== undefined) return notebookOutputImage(file, output.cell, output.index);
	const mimeType = displayImageMimeType(file);
	if (mimeType === null || (await stat(file)).size > IMAGE_FILE_MAX_BYTES) return null;
	return { bytes: await readFile(file), mimeType };
}

/** Lay out a board view document at `width` using PanCode's board glyphs and TUI text measurement. */
export function layoutBoardDocument(document: BoardViewDocument, width: number): BoardRow[] {
	return layoutBoardView(document, {
		width,
		glyphs: boardGlyphs(),
		measure: {
			cells: (text) => visibleWidth(text),
			fit: (text, cells) => (cells <= 0 ? "" : truncateToWidth(text, cells, GLYPH.ellipsis)),
			wrap: (text, cells) => wrapTextWithAnsi(text, Math.max(1, cells)),
		},
	});
}

/** Paint a single laid-out board row or pass through an already-painted image row. */
export function paintBoardRow(row: BoardPanelRow): string {
	if (row.spans === undefined) return row.painted;
	const theme = pancodeTheme();
	return row.spans.map((span) => theme.fg(span.role, span.text)).join("");
}

/** A board document painted with the TUI theme at `width`: `/view`'s board preview and text export. */
export function renderBoardDocument(document: BoardViewDocument, width: number): string[] {
	return layoutBoardDocument(document, width).map(paintBoardRow);
}

/**
 * Async inline image expander for the in-process Board panel. Decoding never runs on the render path:
 * a miss starts decoding and calls `onReady` when the picture lands. Uses Kitty graphics when the
 * active terminal draws them, half-block cells otherwise, and keeps text rows for SVG or 16-color.
 */
export function createBoardPanelImages(options: { cwd: () => string; depth: ColorDepth; onReady: () => void }) {
	const drawn = new Map<string, string[] | null>();
	const lastKey = new Map<string, string>();
	const pending = new Set<string>();
	let version = 0;
	const kitty = kittyReachesScreen();
	const background = terminalBackgroundColor() ?? undefined;

	const draw = async (file: string, image: NonNullable<BoardRow["image"]>, width: number): Promise<string[] | null> => {
		const source = await readImageSource(file, image.output);
		if (source === null || source.mimeType === "image/svg+xml") return null;
		if (kitty) {
			return [
				...new Image(
					Buffer.from(source.bytes).toString("base64"),
					source.mimeType,
					{ fallbackColor: (text) => text },
					{ maxWidthCells: width, maxHeightCells: IMAGE_MAX_ROWS },
				).render(width),
			];
		}
		return imageCellRows(source.bytes, {
			maxColumns: width,
			maxRows: IMAGE_MAX_ROWS,
			depth: options.depth,
			...(background !== undefined ? { background } : {}),
		});
	};

	const keyFor = async (file: string, image: NonNullable<BoardRow["image"]>, width: number): Promise<string> => {
		const changed = (await stat(file)).mtimeMs;
		return [file, image.output?.cell, image.output?.index, width, options.depth, changed].join("|");
	};

	const request = (image: NonNullable<BoardRow["image"]>, width: number): void => {
		const file = resolve(options.cwd(), image.path);
		const ask = `${file}|${image.output?.cell}|${image.output?.index}|${width}`;
		if (pending.has(ask)) return;
		pending.add(ask);
		void (async () => {
			try {
				const key = await keyFor(file, image, width);
				const wasPresent = drawn.has(key);
				if (wasPresent) {
					const existing = drawn.get(key) ?? null;
					drawn.delete(key);
					drawn.set(key, existing);
				} else {
					drawn.set(key, await draw(file, image, width).catch(() => null));
					while (drawn.size > IMAGE_CACHE_LIMIT) {
						const evicted = drawn.keys().next().value;
						if (evicted === undefined) break;
						drawn.delete(evicted);
						for (const [askKey, mappedKey] of lastKey) {
							if (mappedKey === evicted) lastKey.delete(askKey);
						}
					}
				}
				if (!wasPresent || lastKey.get(ask) !== key) {
					lastKey.set(ask, key);
					version += 1;
					options.onReady();
				}
			} catch {
				// File removed or unreadable since the view loaded: keep its text caption rows.
			} finally {
				pending.delete(ask);
			}
		})();
	};

	return {
		get version(): number {
			return version;
		},
		refresh(): void {
			lastKey.clear();
		},
		expand(rows: ReadonlyArray<BoardRow>, width: number): BoardPanelRow[] {
			const out: BoardPanelRow[] = [];
			let skip = 0;
			for (const row of rows) {
				if (skip > 0) {
					skip -= 1;
					continue;
				}
				const image = row.image;
				if (image === undefined) {
					out.push(row);
					continue;
				}
				const ask = `${resolve(options.cwd(), image.path)}|${image.output?.cell}|${image.output?.index}|${width}`;
				const key = lastKey.get(ask);
				const lines = key === undefined ? undefined : drawn.get(key);
				if (key === undefined || !drawn.has(key)) request(image, width);
				if (lines === undefined || lines === null) out.push(row);
				else {
					for (const line of lines) out.push({ painted: line });
					skip = image.captionRows - 1;
				}
			}
			return out;
		},
	};
}
