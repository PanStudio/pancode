// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { isRecord } from "../../core/type-guards.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { findSessionDir } from "../../engine/session.js";
import type { BoardDataset, BoardFactsStore, BoardFigure, BoardQuery } from "./types.js";

export const BOARD_FIGURES_MAX = 200;
const BOARD_DATASETS_MAX = 100;
const STORE_FILE = "board-facts.json";

/** The session directory found last: finding one looks into every workspace's folder, and each tool call asks again. */
let found: { stateDir: string; sessionId: string; dir: string } | null = null;

/** The session's board facts file, beside its transcript; null when the session has no directory. */
export function boardFactsFile(sessionId: string): string | null {
	const stateDir = pancodeStateDir();
	if (found?.sessionId !== sessionId || found.stateDir !== stateDir || !existsSync(found.dir)) {
		try {
			found = { stateDir, sessionId, dir: findSessionDir(sessionId) };
		} catch {
			return null;
		}
	}
	return join(found.dir, STORE_FILE);
}

export function emptyBoardFacts(): BoardFactsStore {
	return { version: 1, turns: 0, figures: [], datasets: [] };
}

/** The store at `file`, or an empty one when it is missing or not this version's shape. */
export function readBoardFactsStore(file: string): BoardFactsStore {
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		if (
			isRecord(value) &&
			value.version === 1 &&
			typeof value.turns === "number" &&
			Array.isArray(value.figures) &&
			Array.isArray(value.datasets)
		)
			return value as unknown as BoardFactsStore;
	} catch {
		// Missing or torn: the board starts from nothing, as a new session does.
	}
	return emptyBoardFacts();
}

export function writeBoardFactsStore(file: string, store: BoardFactsStore): void {
	safeResourceWrite(file, `${JSON.stringify(store)}\n`);
}

/** Start recording into `file`: a session records once its store exists. */
export function openBoardFactsStore(file: string): void {
	if (existsSync(file)) return;
	try {
		writeBoardFactsStore(file, emptyBoardFacts());
	} catch {
		// The board still shows what the files hold; the session just keeps not recording.
	}
}

/**
 * A board opened before this process had a session has no store to create, and the TUI creates the session with the
 * first message, so the turn the operator opened the board for went unrecorded. The collector creates it for that turn.
 */
let boardOpenedWithoutSession = false;

export function noteBoardOpenedWithoutSession(): void {
	boardOpenedWithoutSession = true;
}

export function takeBoardOpenedWithoutSession(): boolean {
	const opened = boardOpenedWithoutSession;
	boardOpenedWithoutSession = false;
	return opened;
}

/** A fork starts with its parent's board. */
export function inheritBoardFacts(parentSessionId: string, childSessionId: string): void {
	const source = boardFactsFile(parentSessionId);
	const target = boardFactsFile(childSessionId);
	if (source === null || target === null || !existsSync(source)) return;
	try {
		copyFileSync(source, target);
	} catch {
		// The fork starts with an empty board; its next turn fills it again.
	}
}

function figureKey(figure: BoardFigure): string {
	return figure.cell === undefined ? figure.path : `${figure.path}#${figure.cell.number}.${figure.cell.output}`;
}

/** Newest first, one row per file or notebook output, at most BOARD_FIGURES_MAX. */
export function mergeFigures(held: ReadonlyArray<BoardFigure>, added: ReadonlyArray<BoardFigure>): BoardFigure[] {
	const byKey = new Map<string, BoardFigure>();
	for (const figure of [...held, ...added]) byKey.set(figureKey(figure), figure);
	return [...byKey.values()]
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.turn - a.turn)
		.slice(0, BOARD_FIGURES_MAX);
}

/**
 * Newest touch first, one row per path, at most BOARD_DATASETS_MAX. A later touch adds its kind and replaces the
 * profile only when it brings one, so a query that profiles nothing keeps the profile an earlier read made.
 */
export function mergeDatasets(held: ReadonlyArray<BoardDataset>, added: ReadonlyArray<BoardDataset>): BoardDataset[] {
	const byPath = new Map<string, BoardDataset>();
	for (const dataset of held) byPath.set(dataset.path, dataset);
	for (const dataset of added) {
		const prior = byPath.get(dataset.path);
		if (prior === undefined) {
			byPath.set(dataset.path, dataset);
			continue;
		}
		const lastQuery: BoardQuery | undefined = dataset.lastQuery ?? prior.lastQuery;
		const profile = dataset.profile ?? prior.profile;
		const bytes = dataset.bytes ?? prior.bytes;
		const profileNote = dataset.profile !== undefined ? dataset.profileNote : (dataset.profileNote ?? prior.profileNote);
		byPath.set(dataset.path, {
			path: dataset.path,
			touches: [...new Set([...prior.touches, ...dataset.touches])],
			turn: dataset.turn,
			at: dataset.at,
			...(bytes !== undefined ? { bytes } : {}),
			...(profile !== undefined ? { profile } : {}),
			...(profileNote !== undefined ? { profileNote } : {}),
			...(lastQuery !== undefined ? { lastQuery } : {}),
		});
	}
	return [...byPath.values()]
		.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.turn - a.turn)
		.slice(0, BOARD_DATASETS_MAX);
}
