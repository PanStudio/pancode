// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Screenshots inside a settled tool card. A terminal that speaks the Kitty or iTerm2 graphics protocol draws each
 * image inline under the result; every other terminal keeps the text the result already prints (the screenshot
 * paths and the `[image …]` placeholder), so nothing is added there.
 *
 * Images come from the result's own image blocks (what an image route sent the model) and, when it carries none,
 * from the screenshot files it names in `details.shots`, so a text-only route still shows the person its screenshots.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { detectEditorTerminal } from "../../core/editor-terminal.js";
import {
	displayImageMimeType,
	type ToolResultImage,
	toolResultImages,
	toolResultShotPaths,
} from "../../core/tool-result-images.js";
import { getCapabilities, Image, truncateToWidth } from "../../engine/tui.js";
import { cardRail } from "../card.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";

/** Images drawn under one card; the rest stay listed by path in the result text. */
const MAX_CARD_IMAGES = 4;
/** Rows one image may take, so a full-page screenshot does not push the conversation off screen. */
const MAX_IMAGE_ROWS = 18;
const MAX_IMAGE_COLUMNS = 100;
/** A screenshot file read for display is skipped above this size. */
const MAX_SHOT_FILE_BYTES = 8 * 1024 * 1024;
const CACHE_LIMIT = 32;

/** Shown on one line when an image would draw inside VS Code, but `terminal.integrated.enableImages` is off. */
export const VSCODE_IMAGES_OFF_HINT = "Images off in VS Code; enable terminal.integrated.enableImages (WebGL)";

function vscodeImagesOff(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	if (detectEditorTerminal(env)?.id !== "vscode") return false;
	const override = env.PI_IMAGE_PROTOCOL?.trim().toLowerCase();
	return override !== "none" && override !== "0";
}

const SHOT_OPEN_FLAGS =
	process.platform === "win32"
		? fsConstants.O_RDONLY
		: fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

function readBoundedFd(fd: number, expectedSize: number): Buffer | null {
	const limit = MAX_SHOT_FILE_BYTES;
	const chunks: Buffer[] = [];
	let total = 0;
	const step = Math.min(Math.max(4096, expectedSize + 1), 65_536);
	const scratch = Buffer.allocUnsafe(step);
	for (;;) {
		const n = readSync(fd, scratch, 0, scratch.length, null);
		if (n === 0) break;
		total += n;
		if (total > limit) return null;
		chunks.push(Buffer.from(scratch.subarray(0, n)));
	}
	return total > 0 ? Buffer.concat(chunks, total) : null;
}

function hasCardImages(result: unknown): boolean {
	if (toolResultImages(result).length > 0) return true;
	for (const path of toolResultShotPaths(result)) {
		let fd = -1;
		try {
			fd = openSync(path, SHOT_OPEN_FLAGS);
			const stat = fstatSync(fd);
			if (stat.isFile() && stat.size > 0 && stat.size <= MAX_SHOT_FILE_BYTES) return true;
		} catch {
			// Missing, symlinked, non-regular, or unreadable screenshot file is skipped.
		} finally {
			if (fd >= 0) closeSync(fd);
		}
	}
	return false;
}

function vscodeHintRow(width: number): string {
	return pancodeTheme().fg("annotation", truncateToWidth(VSCODE_IMAGES_OFF_HINT, Math.max(4, width), GLYPH.ellipsis));
}

interface CardImage extends ToolResultImage {
	key: string;
	filename?: string;
}

const components = new Map<string, Image>();

function cached(image: CardImage): Image {
	// The protocol is part of the key: a component keeps the rows it drew for the protocol it saw first.
	const key = `${getCapabilities().images}:${image.key}`;
	const existing = components.get(key);
	if (existing !== undefined) {
		// Refresh recency so the oldest image is the one evicted.
		components.delete(key);
		components.set(key, existing);
		return existing;
	}
	const component = new Image(
		image.data,
		image.mimeType,
		{ fallbackColor: (text) => pancodeTheme().fg("annotation", text) },
		{
			maxWidthCells: MAX_IMAGE_COLUMNS,
			maxHeightCells: MAX_IMAGE_ROWS,
			...(image.filename !== undefined ? { filename: image.filename } : {}),
		},
	);
	components.set(key, component);
	if (components.size > CACHE_LIMIT) {
		const oldest = components.keys().next().value;
		if (oldest !== undefined) components.delete(oldest);
	}
	return component;
}

function shotImage(path: string): CardImage | null {
	const mimeType = displayImageMimeType(path);
	if (mimeType === null) return null;
	let fd = -1;
	try {
		fd = openSync(path, SHOT_OPEN_FLAGS);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SHOT_FILE_BYTES) return null;
		const key = `file:${path}:${stat.mtimeMs}:${stat.size}`;
		if (components.has(`${getCapabilities().images}:${key}`))
			return { key, mimeType, data: "", filename: basename(path) };
		const bytes = readBoundedFd(fd, stat.size);
		if (bytes === null) return null;
		return { key, mimeType, data: bytes.toString("base64"), filename: basename(path) };
	} catch {
		return null;
	} finally {
		if (fd >= 0) closeSync(fd);
	}
}

function cardImages(result: unknown): CardImage[] {
	const inline = toolResultImages(result);
	if (inline.length > 0) {
		return inline.slice(0, MAX_CARD_IMAGES).map((image) => ({
			...image,
			key: `inline:${image.mimeType}:${image.data.length}:${image.data.slice(0, 48)}:${image.data.slice(-48)}`,
		}));
	}
	const images: CardImage[] = [];
	for (const path of toolResultShotPaths(result)) {
		const image = shotImage(path);
		if (image !== null) images.push(image);
		if (images.length >= MAX_CARD_IMAGES) break;
	}
	return images;
}

/**
 * Rows drawing one image at most `width` columns wide, or none when the terminal draws no images (except one
 * hint line in VS Code when `terminal.integrated.enableImages` is off). The `/view` overlay uses it for a
 * screenshot artifact.
 */
export function inlineImageRows(
	image: ToolResultImage & { key: string; filename?: string },
	width: number,
	env: Readonly<Record<string, string | undefined>> = process.env,
): readonly string[] {
	if (getCapabilities().images === null) {
		return vscodeImagesOff(env) ? [vscodeHintRow(width)] : [];
	}
	return cached(image).render(Math.max(4, Math.min(MAX_IMAGE_COLUMNS, width)));
}

/**
 * Rows drawing a settled result's images inside the card rail, or none when the terminal draws no images, the
 * result has none, or the card is being written out as text (`unbounded`, the export and inspection path). In
 * VS Code with images off, a result carrying images renders one hint line naming `terminal.integrated.enableImages`.
 */
export function renderToolResultImages(
	result: unknown,
	width: number,
	opts: { unbounded?: boolean; env?: Readonly<Record<string, string | undefined>> } = {},
): string[] {
	if (opts.unbounded === true) return [];
	if (getCapabilities().images === null) {
		if (!vscodeImagesOff(opts.env) || !hasCardImages(result)) return [];
		const rail = cardRail(false);
		return [`${rail}${vscodeHintRow(Math.min(MAX_IMAGE_COLUMNS, width - 4))}`];
	}
	const images = cardImages(result);
	if (images.length === 0) return [];
	const rail = cardRail(false);
	const columns = Math.max(4, Math.min(MAX_IMAGE_COLUMNS, width - 4));
	const rows: string[] = [];
	for (const image of images) {
		for (const line of cached(image).render(columns)) rows.push(`${rail}${line}`);
	}
	return rows;
}
