// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A session's board for the desktop app, read in the reads worker: the same view list the terminal's board dock and
 * `/view` read. Pictures and dataset previews resolve only inside the session's workspace.
 */
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { inspectCsv, inspectXlsx } from "@pancode/scidata";
import { boardFailureDocument } from "../../../../../src/core/views/board-source.js";
import { type BoardViewDocument, validateBoardView } from "../../../../../src/core/views/board-view.js";
import { resolvePancodeDirs } from "../../../../../src/core/xdg.js";
import {
	boardFactsFile,
	datasetWord,
	notebookOutputImage,
	readBoardFactsStore,
} from "../../../../../src/domains/board-facts/index.js";
import { boardViewSources } from "../../../../../src/session-control/board-views.js";
import {
	BOARD_IMAGE_MAX_BYTES,
	type BoardFigureList,
	type BoardImage,
	type BoardImageQuery,
	type BoardImageType,
	type BoardViewList,
	type BoardViewLoaded,
	DATASET_PREVIEW_LIMITS,
	type DatasetPreview,
} from "../../../contracts/board-views.js";
import { openWorkspaceFile, resolveWorkspaceFile } from "../../services/file-preview.js";

export interface BoardSession {
	/** The session's working directory, its workspace. */
	cwd: string;
	/** The PanCode session id; the desktop app names sessions by it. */
	sessionId: string;
}

function sources(session: BoardSession) {
	return boardViewSources({ cwd: session.cwd, stateDir: resolvePancodeDirs().state, sessionId: session.sessionId });
}

export function listBoardViews(session: BoardSession): BoardViewList {
	return {
		views: sources(session).map(({ id, title }) => ({ id, title })),
	};
}

/** One view's document, checked against the board view contract; anything it refuses comes back as one failed row. */
export async function loadBoardView(session: BoardSession, view: string, openWord?: string): Promise<BoardViewLoaded> {
	const source = sources(session).find((entry) => entry.id === view);
	const loaded: BoardViewDocument =
		source === undefined
			? boardFailureDocument(view, "This session offers no board view by that name now.")
			: await source.load(openWord);
	const checked = validateBoardView(loaded);
	return {
		view,
		...(openWord !== undefined ? { open: openWord } : {}),
		document: checked.ok
			? checked.document
			: boardFailureDocument(source?.title ?? view, `The view is not a valid board document: ${checked.reason}`),
	};
}

/** The session's board facts file, which the server watches to tell windows the board changed. */
export function boardStoreFile(session: BoardSession): string | null {
	return boardFactsFile(session.sessionId);
}

/** A store path as the board takes it: workspace-relative with forward slashes, or null for anything else. */
function boardPath(path: string): string | null {
	if (path.includes("\\") || path.startsWith("/") || /^[A-Za-z]:/u.test(path) || path.includes("\0")) return null;
	return path.split("/").some((part) => part === "" || part === "." || part === "..") ? null : path;
}

export function listBoardFigures(session: BoardSession): BoardFigureList {
	const file = boardFactsFile(session.sessionId);
	const store = file === null ? null : readBoardFactsStore(file);
	const figures: BoardFigureList["figures"] = [];
	for (const figure of store?.figures ?? []) {
		const path = boardPath(figure.path);
		if (path === null) continue;
		figures.push({
			path,
			...(figure.cell !== undefined ? { output: { cell: figure.cell.number, index: figure.cell.output } } : {}),
			at: figure.at,
			...(figure.madeBy !== undefined ? { madeBy: figure.madeBy } : {}),
		});
	}
	return { figures };
}

const EXTENSION_TYPES: Readonly<Record<string, BoardImageType>> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

const LEADING_SPACE = /\s*/uy;
const SVG_OPEN = /<svg[\s>/]/iuy;

/** Linear-time check for an SVG root after an optional BOM, XML declaration, comments and doctype. */
function hasSvgRoot(head: string): boolean {
	let i = head.charCodeAt(0) === 0xfeff ? 1 : 0;
	const skipSpace = (): void => {
		LEADING_SPACE.lastIndex = i;
		const match = LEADING_SPACE.exec(head);
		if (match !== null) i += match[0].length;
	};
	skipSpace();
	if (head.slice(i, i + 5).toLowerCase() === "<?xml") {
		const close = head.indexOf(">", i + 5);
		if (close < i + 6 || head.charCodeAt(close - 1) !== 0x3f) return false;
		i = close + 1;
		skipSpace();
	}
	while (i < head.length) {
		if (head.startsWith("<!--", i)) {
			const close = head.indexOf("-->", i + 4);
			if (close === -1) return false;
			i = close + 3;
			skipSpace();
			continue;
		}
		if (head.slice(i, i + 9).toLowerCase() === "<!doctype") {
			const close = head.indexOf(">", i + 9);
			if (close === -1) return false;
			i = close + 1;
			skipSpace();
			continue;
		}
		break;
	}
	SVG_OPEN.lastIndex = i;
	return SVG_OPEN.test(head);
}

/** The image type the bytes themselves carry, from their signature; null when they are no image the board draws. */
function sniffImage(bytes: Uint8Array): BoardImageType | null {
	const starts = (signature: ReadonlyArray<number>, at = 0) =>
		signature.every((byte, index) => bytes[at + index] === byte);
	if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
	if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
	if (starts([0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61)
		return "image/gif";
	if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
	const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 4096));
	return hasSvgRoot(head) ? "image/svg+xml" : null;
}

function imageOf(path: string, mimeType: BoardImageType, bytes: Uint8Array): BoardImage {
	const found = sniffImage(bytes);
	if (found !== mimeType)
		return {
			status: "unsupported",
			path,
			reason: `This file's bytes are ${found === null ? "not an image the board draws" : found} while its name says ${mimeType}.`,
		};
	return { status: "image", path, mimeType, data: Buffer.from(bytes).toString("base64"), bytes: bytes.byteLength };
}

const tooLarge = (path: string): BoardImage => ({
	status: "too-large",
	path,
	reason: `This image is larger than ${BOARD_IMAGE_MAX_BYTES / (1024 * 1024)} MiB, so the board does not send it.`,
});

/**
 * One board image: a workspace-relative image file, or the image of a notebook output (cell and index from 1). The
 * path must stay inside the workspace after links resolve, and the agent's secret rules withhold what they withhold.
 */
export async function readBoardImage(session: BoardSession, query: BoardImageQuery): Promise<BoardImage> {
	const spelled = boardPath(query.path);
	if (spelled === null)
		return { status: "outside", path: query.path, reason: "A board image names a path inside the workspace." };
	const file = await resolveWorkspaceFile(session.cwd, spelled);
	if ("status" in file) return file;
	const extension = extname(file.path).toLowerCase();
	if (extension === ".ipynb") {
		if (query.cell === undefined || query.index === undefined)
			return { status: "unsupported", path: file.path, reason: "A notebook figure names its cell and output." };
		const output = await notebookOutputImage(file.real, query.cell, query.index);
		if (output === null)
			return {
				status: "missing",
				path: file.path,
				reason: `Cell ${query.cell} of this notebook holds no image at output ${query.index} now.`,
			};
		if (output.bytes.byteLength > BOARD_IMAGE_MAX_BYTES) return tooLarge(file.path);
		const mimeType = Object.values(EXTENSION_TYPES).find((type) => type === output.mimeType);
		if (mimeType === undefined)
			return { status: "unsupported", path: file.path, reason: `The board does not draw ${output.mimeType}.` };
		return imageOf(file.path, mimeType, output.bytes);
	}
	const mimeType = EXTENSION_TYPES[extension];
	if (mimeType === undefined)
		return { status: "unsupported", path: file.path, reason: "The board draws PNG, JPEG, GIF, WebP and SVG images." };
	if (file.size > BOARD_IMAGE_MAX_BYTES) return tooLarge(file.path);
	const opened = await openWorkspaceFile(file);
	if ("status" in opened) return opened;
	try {
		if (opened.size > BOARD_IMAGE_MAX_BYTES) return tooLarge(file.path);
		const bytes = Buffer.alloc(opened.size);
		const { bytesRead } = await opened.handle.read(bytes, 0, opened.size, 0);
		return imageOf(file.path, mimeType, bytes.subarray(0, bytesRead));
	} finally {
		await opened.handle.close();
	}
}

/** Past this a preview stops reading and shows what it has. */
const PREVIEW_READ_MS = 2000;

function clipCell(value: string): string {
	return value.length <= DATASET_PREVIEW_LIMITS.cellChars
		? value
		: `${value.slice(0, DATASET_PREVIEW_LIMITS.cellChars)}…`;
}

/**
 * The first rows of the dataset a Data view row's word names in the session's board facts, with the column
 * types and null counts the session's profile recorded. CSV and TSV through the data tool's reader, the first sheet
 * of an .xlsx workbook through scidata's workbook reader; at most DATASET_PREVIEW_LIMITS rows, never the file.
 */
export async function previewBoardDataset(session: BoardSession, word: string): Promise<DatasetPreview> {
	const file = boardFactsFile(session.sessionId);
	const dataset =
		file === null ? undefined : readBoardFactsStore(file).datasets.find((entry) => datasetWord(entry) === word);
	if (dataset === undefined)
		return { status: "missing", path: word, reason: "This session's board lists no such dataset now." };
	const found = await resolveWorkspaceFile(session.cwd, dataset.path);
	if ("status" in found) return found;
	const extension = extname(found.path).toLowerCase();
	if (extension !== ".csv" && extension !== ".tsv" && extension !== ".xlsx")
		return {
			status: "unsupported",
			path: found.path,
			reason: `The board previews CSV, TSV and XLSX files; this is ${extension.slice(1) || "a file without an extension"}.`,
		};
	const format = extension === ".xlsx" ? "xlsx" : extension === ".tsv" ? "tsv" : "csv";
	const bounds = {
		maxRows: DATASET_PREVIEW_LIMITS.rows,
		sampleRows: DATASET_PREVIEW_LIMITS.rows,
		signal: AbortSignal.timeout(PREVIEW_READ_MS),
	};
	const read =
		format === "xlsx"
			? await inspectXlsx(found.real, bounds)
			: await inspectCsv(found.real, { format, highWaterMark: 16 * 1024, ...bounds });
	if (!read.ok) return { status: "unreadable", path: found.path, reason: read.message.slice(0, 400) };
	const names = read.header ?? read.columns.map((column) => column.name);
	const shown = names.slice(0, DATASET_PREVIEW_LIMITS.columns);
	const profile = dataset.profile;
	const info = await stat(found.real);
	return {
		status: "table",
		path: found.path,
		format,
		...("sheet" in read ? { sheet: read.sheet.slice(0, 200) } : {}),
		columns: shown.map((name, column) => {
			const profiled = profile?.columns[column];
			return {
				name: clipCell(name),
				...(profiled !== undefined && profiled.name === name ? { type: profiled.type, nulls: profiled.nulls } : {}),
			};
		}),
		hiddenColumns: Math.max(0, names.length - shown.length),
		rows: read.sample.map((row) =>
			shown.map((_, column) => {
				const value = row[column];
				return value == null ? null : clipCell(value);
			}),
		),
		...(profile !== undefined ? { rowsTotal: profile.rows } : read.rowCount !== null ? { rowsTotal: read.rowCount } : {}),
		rowsExact: profile !== undefined ? profile.rowsExact : read.rowCount !== null,
		more: read.rowCount === null,
		stale: profile !== undefined && (profile.size !== info.size || profile.mtimeMs !== info.mtimeMs),
	};
}
