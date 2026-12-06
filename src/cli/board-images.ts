// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pictures for the board pane's image sections. A section's first text row carries its locator; once the image is
 * decoded the row becomes the picture and the path row under it stays as the caption. Decoding never runs on the
 * render path: a miss starts it and the pane redraws when it lands. Kitty graphics go out only when the terminal
 * outside the pane draws them; otherwise the picture is half-block cells, and SVG or a 16-color terminal keep the text.
 */

import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	herdrOuterTerminalSupportsKitty,
	isInsideHerdr,
	recognizedImageProtocolOverride,
	terminalBackgroundColor,
} from "../core/terminal-background.js";
import type { ColorDepth } from "../core/terminal-preferences.js";
import { displayImageMimeType } from "../core/tool-result-images.js";
import type { BoardRow } from "../core/views/board-layout.js";
import { notebookOutputImage } from "../domains/board-facts/scan.js";
import { getCapabilities, Image } from "../engine/tui-primitives.js";
import { imageCellRows } from "../lib/image/cell-image.js";

/** Rows one picture may take, so a tall chart leaves the rest of the view on screen. */
const IMAGE_MAX_ROWS = 18;
const IMAGE_FILE_MAX_BYTES = 8 * 1024 * 1024;
const CACHE_LIMIT = 16;

/** A laid-out row, or one row of a picture already painted for the terminal. */
export type BoardPaneRow = BoardRow | { painted: string; spans?: undefined; open?: undefined };

/**
 * Whether Kitty images reach the screen: pi-tui says the terminal speaks Kitty, and inside herdr the terminal around
 * herdr is one that draws them, since herdr answers Kitty itself and forwards the picture only to such a terminal.
 * A `PI_IMAGE_PROTOCOL` value pi-tui recognizes decides on its own.
 */
function kittyReachesScreen(env: NodeJS.ProcessEnv = process.env): boolean {
	if (getCapabilities().images !== "kitty") return false;
	const override = recognizedImageProtocolOverride(env);
	if (override !== null) return override === "kitty";
	if (!isInsideHerdr(env)) return true;
	return herdrOuterTerminalSupportsKitty(env);
}

interface ImageSource {
	bytes: Uint8Array;
	mimeType: string;
}

async function imageSource(
	file: string,
	output: { cell: number; index: number } | undefined,
): Promise<ImageSource | null> {
	if (output !== undefined) return notebookOutputImage(file, output.cell, output.index);
	const mimeType = displayImageMimeType(file);
	if (mimeType === null || (await stat(file)).size > IMAGE_FILE_MAX_BYTES) return null;
	return { bytes: await readFile(file), mimeType };
}

export function createBoardImages(options: { cwd: string; depth: ColorDepth; onReady: () => void }) {
	const drawn = new Map<string, string[] | null>();
	/** For each image section asked about, the cache key of the file as it was last seen. */
	const lastKey = new Map<string, string>();
	const pending = new Set<string>();
	let version = 0;
	const kitty = kittyReachesScreen();
	const background = terminalBackgroundColor() ?? undefined;

	const draw = async (file: string, image: NonNullable<BoardRow["image"]>, width: number): Promise<string[] | null> => {
		const source = await imageSource(file, image.output);
		if (source === null || source.mimeType === "image/svg+xml") return null;
		if (kitty)
			return [
				...new Image(
					Buffer.from(source.bytes).toString("base64"),
					source.mimeType,
					{ fallbackColor: (text) => text },
					{ maxWidthCells: width, maxHeightCells: IMAGE_MAX_ROWS },
				).render(width),
			];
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

	/** Starts drawing a picture once; the pane redraws when it is ready, or keeps its text when it cannot be drawn. */
	const request = (image: NonNullable<BoardRow["image"]>, width: number): void => {
		const file = resolve(options.cwd, image.path);
		const ask = `${file}|${image.output?.cell}|${image.output?.index}|${width}`;
		if (pending.has(ask)) return;
		pending.add(ask);
		void (async () => {
			try {
				const key = await keyFor(file, image, width);
				if (!drawn.has(key)) {
					drawn.set(key, await draw(file, image, width).catch(() => null));
					if (drawn.size > CACHE_LIMIT) drawn.delete(drawn.keys().next().value as string);
				}
				// A cached picture found again after a refresh changes the layout as much as a new one does.
				if (lastKey.get(ask) !== key) {
					lastKey.set(ask, key);
					version += 1;
					options.onReady();
				}
			} catch {
				// A file removed or unreadable since the view was written keeps its text rows.
			} finally {
				pending.delete(ask);
			}
		})();
	};

	return {
		/** Grows each time a picture lands, so the pane lays the view out again. */
		get version(): number {
			return version;
		},
		/** A new document arrived: look at each file again, so a chart a turn rewrote is drawn anew. */
		refresh(): void {
			lastKey.clear();
		},
		/** The laid-out rows with each drawable image section's first row replaced by its picture. */
		expand(rows: ReadonlyArray<BoardRow>, width: number): BoardPaneRow[] {
			const out: BoardPaneRow[] = [];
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
				const ask = `${resolve(options.cwd, image.path)}|${image.output?.cell}|${image.output?.index}|${width}`;
				const key = lastKey.get(ask);
				const lines = key === undefined ? undefined : drawn.get(key);
				if (key === undefined) request(image, width);
				if (lines === undefined || lines === null) out.push(row);
				else {
					for (const line of lines) out.push({ painted: line });
					// The picture stands in for its whole caption, not only the row that carried its address.
					skip = image.captionRows - 1;
				}
			}
			return out;
		},
	};
}
