// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The files between PanCode and the board pane. PanCode writes a selection file (which views exist, which one it asks
 * the pane to show) and one file per view holding that view's current document; the pane reads both on every poll
 * and appends one tap line per key meant for PanCode. The pane never runs a view: running needs the session's board
 * facts, which live in PanCode.
 *
 * One selection file per state root, like the workers dock's, so a dock that survived a crashed session follows the
 * next session the moment it writes the file; the documents live under a per-session directory the selection names.
 */

import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { type BoardViewDocument, validateBoardView } from "../../core/views/board-view.js";

export interface BoardSelectionView {
	id: string;
	title: string;
	/** File name inside the selection's `dir`. */
	file: string;
}

export interface BoardSelection {
	version: 1;
	/** Grows with each request; the pane jumps to `request` only when it sees a new one. */
	seq: number;
	session: string;
	/** A view PanCode asks the pane to show (`/board data`), or null to leave the pane where it is. */
	request: string | null;
	dir: string;
	views: BoardSelectionView[];
}

export interface BoardViewFile {
	viewId: string;
	/** The `open` word this document was loaded for, when the operator drilled down. */
	arg?: string;
	/** True while PanCode is loading the view again; `document` is then the previous one, if any. */
	loading?: true;
	document?: BoardViewDocument;
}

export type BoardTap =
	| { kind: "hide" }
	| { kind: "key" }
	| { kind: "show"; viewId: string }
	| { kind: "refresh"; viewId: string }
	| { kind: "open"; viewId: string; arg?: string };

/** A tap line's ceiling: a view id plus one open word. */
export const BOARD_TAP_LINE_MAX = 512;
const VIEW_ID = /^[a-z0-9][a-z0-9:/._-]{0,159}$/u;
const OPEN_WORD = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}$/u;

export function boardSelectionPath(stateDir: string): string {
	return path.join(stateDir, "board-selection.json");
}

export function boardTapPath(stateDir: string): string {
	return path.join(stateDir, "board-dock-taps");
}

/** The documents of one session's board. */
export function boardViewsDir(stateDir: string, sessionId: string | null): string {
	return path.join(stateDir, "board", sha256Hex(JSON.stringify(sessionId)).slice(0, 32));
}

/** A view id as a file name: ids carry `:` and `/`, file names cannot. */
export function boardViewFileName(viewId: string): string {
	return `${sha256Hex(viewId).slice(0, 24)}.json`;
}

function isBoardViewId(value: string): boolean {
	return VIEW_ID.test(value);
}

export function writeBoardSelection(file: string, selection: BoardSelection): void {
	safeResourceWrite(file, `${JSON.stringify(selection)}\n`, { durable: false });
}

export function writeBoardViewFile(dir: string, file: BoardViewFile): void {
	safeResourceWrite(path.join(dir, boardViewFileName(file.viewId)), `${JSON.stringify(file)}\n`, { durable: false });
}

/** Null on a missing, torn or foreign file: the pane keeps what it drew and tries again on the next poll. */
export function readBoardSelection(file: string): BoardSelection | null {
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return null;
	}
	if (!isRecord(value) || value.version !== 1) return null;
	const { seq, session, request, dir, views } = value;
	if (typeof seq !== "number" || !Number.isSafeInteger(seq) || typeof session !== "string") return null;
	if (request !== null && (typeof request !== "string" || !isBoardViewId(request))) return null;
	if (typeof dir !== "string" || !path.isAbsolute(dir) || !Array.isArray(views) || views.length > 64) return null;
	const list: BoardSelectionView[] = [];
	for (const view of views) {
		if (!isRecord(view)) return null;
		const { id, title, file: name } = view;
		if (typeof id !== "string" || !isBoardViewId(id) || typeof title !== "string" || title.length > 120) return null;
		if (typeof name !== "string" || name !== path.basename(name) || !name.endsWith(".json")) return null;
		list.push({ id, title, file: name });
	}
	return { version: 1, seq, session, request, dir, views: list };
}

type BoardViewFileRead =
	| { status: "missing" }
	| { status: "unchanged" }
	| { status: "invalid"; reason: string }
	| { status: "read"; file: BoardViewFile; stamp: string };

/**
 * One view's file, re-validated: the state directory is the operator's own, but the pane draws only what the
 * document contract admits. `stamp` (size and mtime) lets a poll skip a file that did not change.
 */
export function readBoardViewFile(file: string, viewId: string, previousStamp: string | null): BoardViewFileRead {
	const stat = statSync(file, { throwIfNoEntry: false });
	if (!stat) return { status: "missing" };
	const stamp = `${stat.size}:${stat.mtimeMs}`;
	if (stamp === previousStamp) return { status: "unchanged" };
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(file, "utf8"));
	} catch (error) {
		return { status: "invalid", reason: error instanceof Error ? error.message : String(error) };
	}
	if (!isRecord(value) || value.viewId !== viewId) return { status: "invalid", reason: "the file names another view" };
	const arg = value.arg;
	if (arg !== undefined && (typeof arg !== "string" || !OPEN_WORD.test(arg)))
		return { status: "invalid", reason: "arg is not one open word" };
	let document: BoardViewDocument | undefined;
	if (value.document !== undefined) {
		const checked = validateBoardView(value.document);
		if (!checked.ok) return { status: "invalid", reason: checked.reason };
		document = checked.document;
	}
	return {
		status: "read",
		stamp,
		file: {
			viewId,
			...(arg !== undefined ? { arg } : {}),
			...(value.loading === true ? { loading: true as const } : {}),
			...(document !== undefined ? { document } : {}),
		},
	};
}

export function encodeBoardTap(tap: BoardTap): string {
	switch (tap.kind) {
		case "hide":
		case "key":
			return `${tap.kind}\n`;
		case "show":
		case "refresh":
			return `${tap.kind} ${tap.viewId}\n`;
		case "open":
			return tap.arg === undefined ? `open ${tap.viewId}\n` : `open ${tap.viewId} ${tap.arg}\n`;
	}
}

export function decodeBoardTap(line: string): BoardTap | null {
	const [kind, viewId, arg, extra] = line.trim().split(" ");
	if (extra !== undefined) return null;
	if ((kind === "hide" || kind === "key") && viewId === undefined) return { kind };
	if (viewId === undefined || !isBoardViewId(viewId)) return null;
	if ((kind === "show" || kind === "refresh") && arg === undefined) return { kind, viewId };
	if (kind !== "open") return null;
	if (arg === undefined) return { kind, viewId };
	return OPEN_WORD.test(arg) ? { kind, viewId, arg } : null;
}
