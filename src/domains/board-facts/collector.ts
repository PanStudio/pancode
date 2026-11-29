// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { relativeWithin } from "../../core/path-containment.js";
import { ensureProjectIgnore } from "../../core/project-root.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import type { MiddlewareHookRegistration } from "../middleware/runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../middleware/types.js";
import { executedFiles } from "../safety/index.js";
import { factsDirectory } from "./fact-files.js";
import { profileDataset } from "./profile.js";
import {
	changedWorkspaceFiles,
	DATASET_EXTENSIONS,
	datasetPathsInQuery,
	datasetPathsNamedIn,
	IMAGE_EXTENSIONS,
	notebookImageOutputs,
} from "./scan.js";
import { boardFactsFile, mergeDatasets, mergeFigures, readBoardFactsStore, writeBoardFactsStore } from "./store.js";
import type { BoardDataset, BoardFigure, BoardQuery, DatasetTouch } from "./types.js";

const NO_EFFECTS: ReadonlyArray<MiddlewareEffect> = [];
/** Datasets one turn profiles; more touched files keep their earlier profile or none. */
const PROFILES_PER_TURN = 20;
const QUERY_TEXT_MAX = 500;
/** File times can trail the clock that stamped the turn start; a write this close before it still belongs to the turn. */
const MTIME_SLACK_MS = 1000;
/** A DuckDB MCP server's query tool, whatever id the plugin gave the server. */
const DUCKDB_QUERY_TOOL = /^mcp_[a-z0-9_-]*duckdb[a-z0-9_-]*__(?:execute_)?query$/u;
/** A dataset file named on a command line. */
const COMMAND_DATA_PATH =
	/(?:^|[\s'"=(])([^\s'"=;|&<>()]+\.(?:csv|tsv|parquet|xlsx|xls|jsonl|feather))(?=$|[\s'");|&])/giu;

interface ToolRun {
	/** When the call that ran these files returned, so a file written before it and after the run before it is its. */
	endMs: number;
	files: string[];
}

interface TurnFacts {
	userTurnId: string | undefined;
	sessionId: string | undefined;
	startMs: number;
	turn: number;
	/** A call that can write files ran, so the pass walks the workspace. */
	acted: boolean;
	runs: ToolRun[];
	touches: Map<string, Set<DatasetTouch>>;
	queries: Map<string, BoardQuery>;
	lastQuery?: BoardQuery;
}

export interface BoardFactsDeps {
	cwd: () => string;
	now?: () => number;
	/** The store file for a session; defaults to `board-facts.json` beside its transcript. */
	storeFile?: (sessionId: string) => string | null;
}

export interface BoardFactsRegistration extends MiddlewareHookRegistration {
	/** Settles once the passes turn ends started have written the store. */
	whenIdle(): Promise<void>;
}

function hasExtension(path: string, extensions: ReadonlySet<string>): boolean {
	return extensions.has(extname(path).toLowerCase());
}

/**
 * The collector behind the board's Chart and Data views. It watches a main session's tool calls (files read and
 * written, commands and the scripts or notebooks they run, DuckDB queries) and, when a turn ends, starts one pass
 * the turn never waits for: a bounded walk for the images, notebooks and datasets written since the turn started,
 * the profile of each dataset it touched, and a merge into the session's store.
 */
export function createBoardFactsRegistration(deps: BoardFactsDeps): BoardFactsRegistration {
	const now = deps.now ?? Date.now;
	const storeFile = deps.storeFile ?? boardFactsFile;
	let current: TurnFacts | null = null;
	/** The last turn number handed out, since the pass that stores it may still be running when the next turn starts. */
	let lastTurn = 0;
	let queue: Promise<void> = Promise.resolve();

	const startTurn = (input: MiddlewareHookInput, userTurnId: string | undefined): TurnFacts => {
		const sessionId = input.sessionId;
		const file = sessionId === undefined ? null : storeFile(sessionId);
		const turns = file === null ? 0 : readBoardFactsStore(file).turns;
		lastTurn = Math.max(lastTurn, turns) + 1;
		return {
			userTurnId,
			sessionId,
			startMs: now(),
			turn: lastTurn,
			acted: false,
			runs: [],
			touches: new Map(),
			queries: new Map(),
		};
	};

	const turnFor = (input: MiddlewareHookInput): TurnFacts => {
		const userTurnId = typeof input.metadata?.userTurnId === "string" ? input.metadata.userTurnId : input.turnId;
		if (current === null || current.sessionId !== input.sessionId) current = startTurn(input, userTurnId);
		return current;
	};

	const touch = (turn: TurnFacts, path: string, kind: DatasetTouch): void => {
		const kinds = turn.touches.get(path) ?? new Set<DatasetTouch>();
		kinds.add(kind);
		turn.touches.set(path, kinds);
	};

	const recordCall = (input: MiddlewareHookInput): void => {
		if (input.toolName === undefined) return;
		const turn = turnFor(input);
		const root = resolve(deps.cwd());
		const call = effectiveToolCall(input.toolName, input.toolArgs, input.toolResultDetails);
		const args = call.args ?? {};
		const ok = input.metadata?.resultKind === "ok";
		if (call.toolName !== ToolNames.Read) turn.acted = true;
		const path = typeof args.path === "string" ? resolve(root, args.path) : null;
		if (call.toolName === ToolNames.Read && ok && path !== null && hasExtension(path, DATASET_EXTENSIONS))
			touch(turn, path, "read");
		else if (
			(call.toolName === ToolNames.Write || call.toolName === ToolNames.Edit) &&
			ok &&
			path !== null &&
			hasExtension(path, DATASET_EXTENSIONS)
		)
			touch(turn, path, "written");
		else if (call.toolName === ToolNames.Bash && typeof args.command === "string") {
			const cwd = resolve(root, typeof args.cwd === "string" ? args.cwd : ".");
			const files = executedFiles(args.command, args.cwd, root);
			turn.runs.push({ endMs: now(), files });
			for (const match of args.command.matchAll(COMMAND_DATA_PATH)) {
				const named = resolve(cwd, match[1] as string);
				if (existsSync(named)) touch(turn, named, "read");
			}
			for (const file of files) touchNamedDatasets(turn, file, cwd);
		} else if (call.toolName === ToolNames.RunScript && typeof args.script === "string") {
			const cwd = resolve(root, typeof args.cwd === "string" ? args.cwd : ".");
			const script = resolve(cwd, args.script);
			turn.runs.push({ endMs: now(), files: [script] });
			touchNamedDatasets(turn, script, cwd);
		} else if (DUCKDB_QUERY_TOOL.test(call.toolName)) {
			const sql = typeof args.query === "string" ? args.query : typeof args.sql === "string" ? args.sql : null;
			if (sql === null) return;
			const query: BoardQuery = { sql: sql.slice(0, QUERY_TEXT_MAX), turn: turn.turn, at: new Date(now()).toISOString() };
			turn.lastQuery = query;
			for (const named of datasetPathsInQuery(sql)) {
				const file = resolve(root, named);
				touch(turn, file, "queried");
				turn.queries.set(file, query);
			}
		}
	};

	/** The datasets a script or notebook names, resolved against where it ran, then its own folder. */
	const touchNamedDatasets = (turn: TurnFacts, file: string, cwd: string): void => {
		for (const named of datasetPathsNamedIn(file)) {
			const found = [resolve(cwd, named), resolve(dirname(file), named)].find((candidate) => existsSync(candidate));
			if (found !== undefined) touch(turn, found, "read");
		}
	};

	const collect = async (turn: TurnFacts): Promise<void> => {
		if (turn.sessionId === undefined) return;
		const file = storeFile(turn.sessionId);
		if (file === null) return;
		const root = resolve(deps.cwd());
		// Analysis code creates .pancode/facts/ itself; PanCode's generated-entries ignore file keeps it out of Git.
		const factsDir = factsDirectory(root);
		if (existsSync(factsDir)) ensureProjectIgnore(dirname(dirname(factsDir)));
		const shown = (path: string): string => relativeWithin(path, root) ?? path;
		const madeBy = (mtimeMs: number): string | undefined => {
			const run = turn.runs.find((candidate) => candidate.endMs + MTIME_SLACK_MS >= mtimeMs);
			const ran = run?.files[0];
			return ran === undefined ? undefined : shown(ran);
		};
		const figures: BoardFigure[] = [];
		const changedFiles = turn.acted ? changedWorkspaceFiles(root, turn.startMs - MTIME_SLACK_MS, now) : [];
		for (const changed of changedFiles) {
			const at = new Date(changed.mtimeMs).toISOString();
			if (hasExtension(changed.path, IMAGE_EXTENSIONS)) {
				const by = madeBy(changed.mtimeMs);
				figures.push({ path: shown(changed.path), turn: turn.turn, at, ...(by !== undefined ? { madeBy: by } : {}) });
			} else if (changed.path.toLowerCase().endsWith(".ipynb")) {
				const by = madeBy(changed.mtimeMs) ?? shown(changed.path);
				for (const output of notebookImageOutputs(changed.path))
					figures.push({
						path: shown(changed.path),
						cell: {
							number: output.cell,
							...(output.cellId !== undefined ? { id: output.cellId } : {}),
							output: output.output,
							mimeType: output.mimeType,
						},
						turn: turn.turn,
						at,
						madeBy: by,
					});
			} else touch(turn, changed.path, "written");
		}
		const datasets: BoardDataset[] = [];
		for (const [index, [path, kinds]] of [...turn.touches].entries()) {
			const outcome = index < PROFILES_PER_TURN ? await profileDataset(path) : null;
			const query = turn.queries.get(path);
			datasets.push({
				path: shown(path),
				touches: [...kinds],
				turn: turn.turn,
				at: new Date(now()).toISOString(),
				...(outcome?.bytes !== undefined ? { bytes: outcome.bytes } : {}),
				...(outcome !== null && "profile" in outcome ? { profile: outcome.profile } : {}),
				...(outcome?.note !== undefined ? { profileNote: outcome.note } : {}),
				...(query !== undefined ? { lastQuery: query } : {}),
			});
		}
		const store = readBoardFactsStore(file);
		if (figures.length === 0 && datasets.length === 0 && turn.lastQuery === undefined && store.turns >= turn.turn) return;
		const lastQuery = turn.lastQuery ?? store.lastQuery;
		writeBoardFactsStore(file, {
			version: 1,
			turns: Math.max(store.turns, turn.turn),
			figures: mergeFigures(store.figures, figures),
			datasets: mergeDatasets(store.datasets, datasets),
			...(lastQuery !== undefined ? { lastQuery } : {}),
		});
	};

	return {
		id: "observer.board-facts",
		description: "record the figures, datasets and queries a turn produced for the board's Chart and Data views",
		hooks: ["turn_start", "after_tool", "turn_end"],
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.hook === "turn_start") {
				// A continuation of the same user turn keeps collecting into it.
				if (current === null || current.userTurnId !== input.turnId || current.sessionId !== input.sessionId)
					current = startTurn(input, input.turnId);
				return NO_EFFECTS;
			}
			if (input.hook === "after_tool") {
				recordCall(input);
				return NO_EFFECTS;
			}
			if (input.hook !== "turn_end" || current === null) return NO_EFFECTS;
			const turn = current;
			// A continuation of this user turn starts a fresh window: what this pass finds is already recorded.
			current = { ...turn, startMs: now(), acted: false, runs: [], touches: new Map(), queries: new Map() };
			delete current.lastQuery;
			queue = queue.then(() =>
				collect(turn).catch(() => {
					// A board that misses one turn is not a failed turn; the next pass records what it finds then.
				}),
			);
			return NO_EFFECTS;
		},
		whenIdle: () => queue,
	};
}
