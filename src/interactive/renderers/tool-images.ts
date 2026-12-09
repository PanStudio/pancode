// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Screenshots and read images inside a settled tool card. A terminal that speaks the Kitty or iTerm2 graphics
 * protocol draws each image inline under the result; when the terminal cannot draw an image (or the protocol cannot
 * encode its format), each image renders as one concise text fallback line (name, dimensions, size, and how to open
 * it) rather than blank reserved rows.
 *
 * Images come from the result's own image blocks (what an image route sent the model) and, when it carries none,
 * from the screenshot files it names in `details.shots`, so a text-only route still shows the person its screenshots.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readSync } from "node:fs";
import { basename } from "node:path";
import { detectEditorTerminal } from "../../core/editor-terminal.js";
import { isSshSession } from "../../core/open-browser.js";
import { recognizedImageProtocolOverride } from "../../core/terminal-background.js";
import {
	displayImageMimeType,
	type ToolResultImage,
	toolResultImages,
	toolResultShotPaths,
} from "../../core/tool-result-images.js";
import { isRecord } from "../../core/type-guards.js";
import { formatSize } from "../../core/views/tool-words.js";
import { getCapabilities, Image, truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { isGraphicsRow } from "../canvas-image-boundary.js";
import { cardRail } from "../card.js";
import { GLYPH, pancodeTheme } from "../theme/index.js";

/** Images drawn under one card; the rest stay listed by path in the result text. */
const MAX_CARD_IMAGES = 4;
/** Rows one image may take, so a full-page screenshot does not push the conversation off screen. */
const MAX_IMAGE_ROWS = 18;
const MAX_IMAGE_COLUMNS = 100;
/** A screenshot file read for display is skipped above this size. */
const MAX_SHOT_FILE_BYTES = 8 * 1024 * 1024;
/** Header bytes read from disk or decoded from base64 to parse dimensions without loading a full multi-MB image. */
const MAX_HEADER_PROBE_BYTES = 96 * 1024;
const CACHE_LIMIT = 32;

/** Shown on one line when an image would draw inside VS Code, but `terminal.integrated.enableImages` is off. */
export const VSCODE_IMAGES_OFF_HINT = "Images off in VS Code; enable terminal.integrated.enableImages (WebGL)";

type Env = Readonly<Record<string, string | undefined>>;
type FallbackReason = "terminal" | "format";

interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

interface ImageFallbackInfo {
	mimeType: string;
	filename?: string;
	path?: string;
	dimensions?: ImageDimensions;
	sizeBytes?: number;
}

function vscodeImagesOff(env: Env = process.env): boolean {
	if (detectEditorTerminal(env)?.id !== "vscode") return false;
	return recognizedImageProtocolOverride(env) !== "none";
}

function isWslEnv(env: Env): boolean {
	return Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

const SHOT_OPEN_FLAGS =
	process.platform === "win32"
		? fsConstants.O_RDONLY
		: fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);

function readBoundedFd(fd: number, expectedSize: number): Buffer | null {
	const chunks: Buffer[] = [];
	let total = 0;
	const step = Math.min(Math.max(4096, expectedSize + 1), 65_536);
	const scratch = Buffer.allocUnsafe(step);
	for (;;) {
		const n = readSync(fd, scratch, 0, scratch.length, null);
		if (n === 0) break;
		total += n;
		if (total > MAX_SHOT_FILE_BYTES) return null;
		chunks.push(Buffer.from(scratch.subarray(0, n)));
	}
	return total > 0 ? Buffer.concat(chunks, total) : null;
}

function readHeaderFd(fd: number, maxBytes: number): Buffer | null {
	const size = Math.min(maxBytes, MAX_HEADER_PROBE_BYTES);
	if (size <= 0) return null;
	const buffer = Buffer.allocUnsafe(size);
	let total = 0;
	while (total < size) {
		const n = readSync(fd, buffer, total, size - total, null);
		if (n === 0) break;
		total += n;
	}
	return total > 0 ? buffer.subarray(0, total) : null;
}

function decodedBase64Bytes(base64Data: string): number {
	if (base64Data.length === 0) return 0;
	const padding = base64Data.endsWith("==") ? 2 : base64Data.endsWith("=") ? 1 : 0;
	return Math.max(0, Math.floor((base64Data.length * 3) / 4) - padding);
}

function positiveDimensions(widthPx: number, heightPx: number): ImageDimensions | null {
	return widthPx > 0 && heightPx > 0 ? { widthPx, heightPx } : null;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function pngDimensions(bytes: Buffer): ImageDimensions | null {
	if (bytes.length < 24) return null;
	if (PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return null;
	// The first chunk must be a 13-byte IHDR.
	if (bytes.readUInt32BE(8) !== 13 || bytes.subarray(12, 16).toString("ascii") !== "IHDR") return null;
	return positiveDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20));
}

/** Start-of-frame markers carry the frame size; DHT (`c4`), JPG (`c8`) and DAC (`cc`) share the range but do not. */
function isJpegStartOfFrame(marker: number): boolean {
	return marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
}

function jpegDimensions(bytes: Buffer): ImageDimensions | null {
	if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
	let offset = 2;
	while (offset + 1 < bytes.length) {
		if (bytes[offset] !== 0xff) return null;
		// Fill bytes: any run of 0xff before the marker byte.
		while (offset + 1 < bytes.length && bytes[offset + 1] === 0xff) offset += 1;
		if (offset + 1 >= bytes.length) return null;
		const marker = bytes[offset + 1] ?? 0;
		// End of image or start of scan before any frame header: no dimensions to read.
		if (marker === 0xd9 || marker === 0xda) return null;
		if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
			offset += 2;
			continue;
		}
		if (offset + 4 > bytes.length) return null;
		const segmentLength = bytes.readUInt16BE(offset + 2);
		if (segmentLength < 2) return null;
		if (isJpegStartOfFrame(marker)) {
			if (segmentLength < 7 || offset + 2 + segmentLength > bytes.length) return null;
			return positiveDimensions(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5));
		}
		offset += 2 + segmentLength;
	}
	return null;
}

function gifDimensions(bytes: Buffer): ImageDimensions | null {
	if (bytes.length < 10) return null;
	const sig = bytes.subarray(0, 6).toString("ascii");
	if (sig !== "GIF87a" && sig !== "GIF89a") return null;
	return positiveDimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8));
}

function webpDimensions(bytes: Buffer): ImageDimensions | null {
	if (bytes.length < 25) return null;
	if (bytes.subarray(0, 4).toString("ascii") !== "RIFF" || bytes.subarray(8, 12).toString("ascii") !== "WEBP") {
		return null;
	}
	const chunk = bytes.subarray(12, 16).toString("ascii");
	const chunkSize = bytes.readUInt32LE(16);
	if (chunk === "VP8 ") {
		// Lossy: a key frame (bit 0 of the frame tag clear) followed by the 9d 01 2a start code.
		const keyFrame =
			bytes.length >= 30 &&
			chunkSize >= 10 &&
			((bytes[20] ?? 1) & 1) === 0 &&
			bytes[23] === 0x9d &&
			bytes[24] === 0x01 &&
			bytes[25] === 0x2a;
		if (!keyFrame) return null;
		return positiveDimensions(bytes.readUInt16LE(26) & 0x3fff, bytes.readUInt16LE(28) & 0x3fff);
	}
	if (chunk === "VP8L") {
		// Lossless: the 0x2f signature byte, then 14-bit width-1 and height-1.
		if (chunkSize < 5 || bytes[20] !== 0x2f) return null;
		const bits = bytes.readUInt32LE(21);
		return positiveDimensions((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
	}
	if (chunk === "VP8X") {
		// Extended: a 10-byte chunk carrying 24-bit canvas width-1 and height-1.
		if (bytes.length < 30 || chunkSize !== 10) return null;
		const widthPx = ((bytes[24] ?? 0) | ((bytes[25] ?? 0) << 8) | ((bytes[26] ?? 0) << 16)) + 1;
		const heightPx = ((bytes[27] ?? 0) | ((bytes[28] ?? 0) << 8) | ((bytes[29] ?? 0) << 16)) + 1;
		return positiveDimensions(widthPx, heightPx);
	}
	return null;
}

function imageDimensionsFromBytes(bytes: Buffer, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") return pngDimensions(bytes);
	if (mimeType === "image/jpeg") return jpegDimensions(bytes);
	if (mimeType === "image/gif") return gifDimensions(bytes);
	if (mimeType === "image/webp") return webpDimensions(bytes);
	return null;
}

function imageDimensionsFromBase64(base64Data: string, mimeType: string): ImageDimensions | null {
	if (base64Data.length === 0) return null;
	const maxChars = mimeType === "image/jpeg" ? Math.floor((MAX_HEADER_PROBE_BYTES * 4) / 3 / 4) * 4 : 64;
	const slice = base64Data.length > maxChars ? base64Data.slice(0, maxChars) : base64Data;
	return imageDimensionsFromBytes(Buffer.from(slice, "base64"), mimeType);
}

/** One display line from an untrusted label: C0, DEL, C1 and bidi controls become spaces. */
function sanitizeSingleLineLabel(text: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip untrusted control bytes from filenames.
	return text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu, " ").trim();
}

function openHintText(hasPath: boolean, reason: FallbackReason, env: Env): string {
	if (reason === "terminal" && vscodeImagesOff(env)) {
		return hasPath ? `/views (o) ${GLYPH.sep} ${VSCODE_IMAGES_OFF_HINT}` : VSCODE_IMAGES_OFF_HINT;
	}
	const prefix = reason === "format" ? "format not drawn inline" : "no inline images";
	if (isSshSession(env)) return `${prefix} over SSH; open locally`;
	if (!hasPath) return `${prefix} in this terminal`;
	if (isWslEnv(env)) return `${prefix}; open with wslview or explorer.exe`;
	if (process.platform === "darwin") return `${prefix}; open with macOS open`;
	if (process.platform === "win32") return `${prefix}; open with start`;
	return `${prefix}; open with xdg-open`;
}

/**
 * One concise annotation line standing in for an image the terminal cannot draw: its name (or the path, when that
 * fits), pixel dimensions, size, and how to open it, truncated to `width`.
 */
function formatImageFallbackRow(
	info: ImageFallbackInfo,
	width: number,
	reason: FallbackReason,
	env: Env = process.env,
): string {
	const available = Math.max(1, width);
	const rawName = info.filename ?? (info.path ? basename(info.path) : "");
	const name = sanitizeSingleLineLabel(rawName) || info.mimeType;
	const pathLabel = info.path !== undefined ? sanitizeSingleLineLabel(info.path) : "";
	const meta: string[] = [];
	if (info.dimensions !== undefined) meta.push(`${info.dimensions.widthPx}x${info.dimensions.heightPx}`);
	if (info.sizeBytes !== undefined && info.sizeBytes > 0) meta.push(formatSize(info.sizeBytes));
	meta.push(openHintText(Boolean(info.path), reason, env));
	const separator = ` ${GLYPH.sep} `;
	const baseLine = [`[image] ${name}`, ...meta].join(separator);
	let line = baseLine;
	if (info.path !== undefined && pathLabel.length > 0 && pathLabel !== name) {
		// The path replaces a name derived from it; a distinct filename keeps its place and the path follows the
		// metadata, so dimensions, size and the open hint are never crowded out by a long path.
		const withPath =
			info.filename === undefined || sanitizeSingleLineLabel(basename(info.path)) === name
				? [`[image] ${pathLabel}`, ...meta].join(separator)
				: [`[image] ${name}`, ...meta.slice(0, -1), pathLabel, meta.at(-1) ?? ""].join(separator);
		if (visibleWidth(withPath) <= available) line = withPath;
	}
	// Keep the VS Code setting name whole: a truncated hint names no setting the person can find.
	if (reason === "terminal" && vscodeImagesOff(env) && visibleWidth(line) > available) line = VSCODE_IMAGES_OFF_HINT;
	return pancodeTheme().fg("annotation", truncateToWidth(line, available, GLYPH.ellipsis));
}

function readResultImagePath(result: unknown): string | undefined {
	const blocks = Array.isArray(result)
		? result
		: isRecord(result) && Array.isArray(result.content)
			? result.content
			: null;
	if (blocks === null) return undefined;
	for (const block of blocks) {
		if (!isRecord(block) || block.type !== "text" || typeof block.text !== "string") continue;
		const firstLine = block.text.split("\n", 1)[0]?.trim() ?? "";
		if (firstLine.startsWith("Image: ")) {
			const candidate = firstLine.slice("Image: ".length).trim();
			if (candidate.length > 0) return candidate;
		}
	}
	return undefined;
}

function readResultFileBytes(result: unknown): number | undefined {
	const details = isRecord(result) && isRecord(result.details) ? result.details : null;
	const file = details !== null && isRecord(details.file) ? details.file : null;
	const bytes = file?.bytes;
	return typeof bytes === "number" && Number.isFinite(bytes) && bytes > 0 ? bytes : undefined;
}

interface CardImage extends ToolResultImage {
	key: string;
	filename?: string;
	path?: string;
	sizeBytes?: number;
}

interface CachedImageEntry {
	component: Image;
	dimensions: ImageDimensions | null;
}

/** A drawn image with the facts its fallback line shows when the protocol draws nothing. */
interface CardImageItem {
	entry: CachedImageEntry;
	info: ImageFallbackInfo;
}

const components = new Map<string, CachedImageEntry>();
const shotDimensions = new Map<string, ImageDimensions | null>();

/** The protocol is part of the key: a component keeps the rows it drew for the protocol it saw first. */
function componentKey(imageKey: string): string {
	return `${getCapabilities().images}:${imageKey}`;
}

function cachedEntry(imageKey: string): CachedImageEntry | undefined {
	const key = componentKey(imageKey);
	const existing = components.get(key);
	if (existing !== undefined) {
		// Refresh recency so the oldest image is the one evicted.
		components.delete(key);
		components.set(key, existing);
	}
	return existing;
}

function cached(image: CardImage): CachedImageEntry {
	const existing = cachedEntry(image.key);
	if (existing !== undefined) return existing;
	// No `filename` option: PanCode draws its own sanitized fallback line instead of pi-tui's.
	const entry: CachedImageEntry = {
		component: new Image(
			image.data,
			image.mimeType,
			{ fallbackColor: (text) => pancodeTheme().fg("annotation", text) },
			{ maxWidthCells: MAX_IMAGE_COLUMNS, maxHeightCells: MAX_IMAGE_ROWS },
		),
		dimensions: imageDimensionsFromBase64(image.data, image.mimeType),
	};
	components.set(componentKey(image.key), entry);
	if (components.size > CACHE_LIMIT) {
		const oldest = components.keys().next().value;
		if (oldest !== undefined) components.delete(oldest);
	}
	return entry;
}

function shotInfo(
	path: string,
	mimeType: string,
	sizeBytes: number,
	dimensions: ImageDimensions | null,
): ImageFallbackInfo {
	return {
		mimeType,
		filename: basename(path),
		path,
		sizeBytes,
		...(dimensions !== null ? { dimensions } : {}),
	};
}

/** The drawn component for a screenshot file; a cache hit reuses its component without reading the file again. */
function cachedShotEntry(path: string): CardImageItem | null {
	const mimeType = displayImageMimeType(path);
	if (mimeType === null) return null;
	let fd = -1;
	try {
		fd = openSync(path, SHOT_OPEN_FLAGS);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SHOT_FILE_BYTES) return null;
		const key = `file:${path}:${stat.mtimeMs}:${stat.size}`;
		const hit = cachedEntry(key);
		if (hit !== undefined) return { entry: hit, info: shotInfo(path, mimeType, stat.size, hit.dimensions) };
		const bytes = readBoundedFd(fd, stat.size);
		if (bytes === null) return null;
		const entry = cached({ key, mimeType, data: bytes.toString("base64") });
		return { entry, info: shotInfo(path, mimeType, stat.size, entry.dimensions) };
	} catch {
		return null;
	} finally {
		if (fd >= 0) closeSync(fd);
	}
}

/** Fallback facts for a screenshot file without drawing it: the header alone gives its dimensions. */
function shotFallbackInfo(path: string): ImageFallbackInfo | null {
	const mimeType = displayImageMimeType(path);
	if (mimeType === null) return null;
	let fd = -1;
	try {
		fd = openSync(path, SHOT_OPEN_FLAGS);
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SHOT_FILE_BYTES) return null;
		const key = `file:${path}:${stat.mtimeMs}:${stat.size}`;
		let dimensions = shotDimensions.get(key);
		if (dimensions === undefined) {
			const header = readHeaderFd(fd, stat.size);
			dimensions = header !== null ? imageDimensionsFromBytes(header, mimeType) : null;
			shotDimensions.set(key, dimensions);
			if (shotDimensions.size > CACHE_LIMIT) {
				const oldest = shotDimensions.keys().next().value;
				if (oldest !== undefined) shotDimensions.delete(oldest);
			}
		} else {
			shotDimensions.delete(key);
			shotDimensions.set(key, dimensions);
		}
		return shotInfo(path, mimeType, stat.size, dimensions);
	} catch {
		return null;
	} finally {
		if (fd >= 0) closeSync(fd);
	}
}

function inlineCardImages(result: unknown, fallbackPath?: string): CardImage[] {
	const inline = toolResultImages(result);
	if (inline.length === 0) return [];
	// Shot paths name the inline images only when they pair one to one.
	const shots = toolResultShotPaths(result);
	const pairedShots = shots.length === inline.length ? shots : [];
	const singlePath = inline.length === 1 ? (fallbackPath ?? readResultImagePath(result)) : undefined;
	const singleFileBytes = inline.length === 1 ? readResultFileBytes(result) : undefined;
	return inline.slice(0, MAX_CARD_IMAGES).map((image, index) => {
		const path = pairedShots[index] ?? singlePath;
		const sizeBytes = singleFileBytes ?? decodedBase64Bytes(image.data);
		return {
			...image,
			key: `inline:${image.mimeType}:${image.data.length}:${image.data.slice(0, 48)}:${image.data.slice(-48)}`,
			...(path !== undefined ? { path, filename: basename(path) } : {}),
			...(sizeBytes > 0 ? { sizeBytes } : {}),
		};
	});
}

function cardImageItems(result: unknown, fallbackPath?: string): CardImageItem[] {
	const inline = inlineCardImages(result, fallbackPath);
	if (inline.length > 0) {
		return inline.map((image) => {
			const entry = cached(image);
			return { entry, info: fallbackInfoForCardImage(image, entry.dimensions) };
		});
	}
	const items: CardImageItem[] = [];
	for (const path of toolResultShotPaths(result)) {
		const item = cachedShotEntry(path);
		if (item !== null) items.push(item);
		if (items.length >= MAX_CARD_IMAGES) break;
	}
	return items;
}

function cardFallbackInfos(result: unknown, fallbackPath?: string): ImageFallbackInfo[] {
	const inline = inlineCardImages(result, fallbackPath);
	if (inline.length > 0) return inline.map((image) => fallbackInfoForCardImage(image, null));
	const infos: ImageFallbackInfo[] = [];
	for (const path of toolResultShotPaths(result)) {
		const info = shotFallbackInfo(path);
		if (info !== null) infos.push(info);
		if (infos.length >= MAX_CARD_IMAGES) break;
	}
	return infos;
}

function fallbackInfoForCardImage(image: CardImage, cachedDimensions: ImageDimensions | null): ImageFallbackInfo {
	const dimensions = cachedDimensions ?? imageDimensionsFromBase64(image.data, image.mimeType);
	const sizeBytes = image.sizeBytes ?? decodedBase64Bytes(image.data);
	return {
		mimeType: image.mimeType,
		...(image.filename !== undefined ? { filename: image.filename } : {}),
		...(image.path !== undefined ? { path: image.path } : {}),
		...(dimensions !== null ? { dimensions } : {}),
		...(sizeBytes > 0 ? { sizeBytes } : {}),
	};
}

/**
 * Rows drawing one image at most `width` columns wide, or one concise text fallback line when the terminal cannot
 * draw the image inline. The `/views` overlay uses it for a screenshot artifact.
 */
export function inlineImageRows(
	image: ToolResultImage & { key: string; path?: string },
	width: number,
	env: Env = process.env,
): readonly string[] {
	if (width <= 0) return [];
	if (getCapabilities().images === null) {
		return [formatImageFallbackRow(fallbackInfoForCardImage(image, null), width, "terminal", env)];
	}
	const entry = cached(image);
	const rendered = entry.component.render(Math.max(1, Math.min(MAX_IMAGE_COLUMNS, width)));
	if (rendered.some((line) => isGraphicsRow(line))) return rendered;
	return [formatImageFallbackRow(fallbackInfoForCardImage(image, entry.dimensions), width, "format", env)];
}

/**
 * Rows drawing a settled result's images inside the card rail, or one concise text fallback line per image when the
 * terminal cannot draw images inline (never blank rows). Returns none when the result has no images, when the card
 * is too narrow for any row, or when the card is being written out as text (`unbounded`, the export and inspection
 * path).
 */
export function renderToolResultImages(
	result: unknown,
	width: number,
	opts: { unbounded?: boolean; path?: string; env?: Env } = {},
): string[] {
	if (opts.unbounded === true) return [];
	const fallbackWidth = width - 4;
	if (fallbackWidth <= 0) return [];
	const env = opts.env ?? process.env;
	const rail = cardRail(false);
	if (getCapabilities().images === null) {
		return cardFallbackInfos(result, opts.path).map(
			(info) => `${rail}${formatImageFallbackRow(info, fallbackWidth, "terminal", env)}`,
		);
	}
	const columns = Math.max(1, Math.min(MAX_IMAGE_COLUMNS, fallbackWidth));
	const rows: string[] = [];
	for (const { entry, info } of cardImageItems(result, opts.path)) {
		const rendered = entry.component.render(columns);
		if (rendered.some((line) => isGraphicsRow(line))) {
			for (const line of rendered) rows.push(`${rail}${line}`);
		} else {
			rows.push(`${rail}${formatImageFallbackRow(info, fallbackWidth, "format", env)}`);
		}
	}
	return rows;
}
