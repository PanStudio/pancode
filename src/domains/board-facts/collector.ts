// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, resolve } from "node:path";
import { relativeWithin } from "../../core/path-containment.js";
import { isMcpToolName, ToolNames } from "../../core/tool-names.js";
import type { MiddlewareHookRegistration } from "../middleware/runtime.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../middleware/types.js";
import { executedFiles } from "../safety/index.js";
import { profileDataset } from "./profile.js";
import {
	type ChangedFile,
	changedWorkspaceFiles,
	DATASET_EXTENSIONS,
	datasetPathsInQuery,
	datasetPathsNamedIn,
	IMAGE_EXTENSIONS,
	type NotebookCells,
	readNotebookCells,
} from "./scan.js";
import {
	BOARD_FIGURES_MAX,
	boardFactsFile,
	mergeDatasets,
	mergeFigures,
	readBoardFactsStore,
	writeBoardFactsStore,
} from "./store.js";
import type { BoardDataset, BoardFigure, BoardQuery, DatasetTouch } from "./types.js";

const NO_EFFECTS: ReadonlyArray<MiddlewareEffect> = [];
/** Datasets one turn profiles; more touched files keep their earlier profile or none. */
const PROFILES_PER_TURN = 20;
const QUERY_TEXT_MAX = 500;
/** A script larger than this is not read to see whether it names an image. */
const SCRIPT_TEXT_MAX_BYTES = 1024 * 1024;
/** File times can trail the clock that stamped the turn start; a write this close before it still belongs to the turn. */
const MTIME_SLACK_MS = 1000;
/** A DuckDB MCP server's query tool, whatever id the plugin gave the server. */
const DUCKDB_QUERY_TOOL = /^mcp_[a-z0-9_-]*duckdb[a-z0-9_-]*__(?:execute_)?query$/u;
/** A dataset file named on a command line. */
const COMMAND_DATA_PATH =
	/(?:^|[\s'"=(>])([^\s'"=;|&<>()]+\.(?:csv|tsv|parquet|xlsx|xls|jsonl|feather))(?=$|[\s'");|&])/giu;
/** An image file named on a command line. */
const COMMAND_IMAGE_PATH =
	/(?:^|[\s'"=(>])([^\s'"=;|&<>()]+\.(?:png|jpe?g|svg|gif|webp))(?=$|[\s'");|&])/giu;

function expandCommandPath(raw: string, cwd: string): string {
	const tmp = process.env.TMPDIR?.trim();
	if (tmp && (raw === "$TMPDIR" || raw.startsWith("$TMPDIR/") || raw.startsWith("${TMPDIR}/"))) {
		const rest = raw.startsWith("${TMPDIR}/") ? raw.slice("${TMPDIR}/".length) : raw.slice("$TMPDIR".length).replace(/^\/+/u, "");
		return resolve(tmp, rest);
	}
	return resolve(cwd, raw);
}

interface ToolRun {
	/** When the call that ran these files returned, so a file written before it and after the run before it is its. */
	endMs: number;
	cwd: string;
	/** Scripts and notebooks the call ran. */
	files: string[];
	/** Dataset paths its command line names. */
	named: string[];
}

interface TurnFacts {
	userTurnId: string | undefined;
	sessionId: string | undefined;
	startMs: number;
	turn: number;
	/** A call that can write files ran, so the pass walks the workspace. */
	acted: boolean;
	runs: ToolRun[];
	/** Paths write and edit changed; datasets among them count as written. */
	written: string[];
	/** Image paths bash commands named; checked by mtime without walking outside the workspace. */
	namedImages: string[];
	/** Dataset paths MCP calls named, touched when the pass finds the file. */
	named: Array<{ path: string; kind: DatasetTouch }>;
	touches: Map<string, Set<DatasetTouch>>;
	queries: Map<string, BoardQuery>;
	lastQuery?: BoardQuery;
	/** The session records board facts; see `recording`. */
	recording?: boolean;
}

export interface BoardFactsDeps {
	cwd: () => string;
	now?: () => number;
	/** The store file for a session; defaults to `board-facts.json` beside its transcript. */
	storeFile?: (sessionId: string) => string | null;
	/** Called after a pass wrote a session's store, so a board shows that turn's facts rather than the turn before's. */
	onStored?: (sessionId: string) => void;
}

export interface BoardFactsRegistration extends MiddlewareHookRegistration {
	/** Settles once the passes turn ends started have written the store. */
	whenIdle(): Promise<void>;
}

/** `folder` and each folder above it up to `root`, nearest first; only `folder` when it is outside `root`. */
function foldersUpTo(folder: string, root: string): string[] {
	const folders = [folder];
	if (relativeWithin(folder, root) === null) return folders;
	let at = folder;
	while (at !== root && dirname(at) !== at) {
		at = dirname(at);
		folders.push(at);
	}
	return folders;
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

function hasExtension(path: string, extensions: ReadonlySet<string>): boolean {
	return extensions.has(extname(path).toLowerCase());
}

/**
 * The datasets an MCP call named (an Excel server's `read_range` or `write_range` workbook): the host files its
 * server's declared path arguments resolve to, with their declared access. A server that declares none is read by
 * its string arguments that end in a dataset extension, and only on a read-class call: a call that may write leaves
 * what it wrote to the workspace walk, which sees the change itself.
 */
function mcpDatasetFiles(input: MiddlewareHookInput, root: string): Array<{ path: string; kind: DatasetTouch }> {
	const declared = input.metadata?.hostFiles;
	if (typeof declared === "string") {
		const files = JSON.parse(declared) as Array<{ access: "read" | "write"; path: string }>;
		return files
			.filter((file) => hasExtension(file.path, DATASET_EXTENSIONS))
			.map((file) => ({ path: file.path, kind: file.access === "read" ? "read" : "written" }));
	}
	if (input.metadata?.actionClass !== "read") return [];
	return Object.values(input.toolArgs ?? {})
		.filter((value): value is string => typeof value === "string" && hasExtension(value, DATASET_EXTENSIONS))
		.map((value) => ({ path: resolve(root, value), kind: "read" }));
}

/**
 * The collector behind the board's Chart and Data views. It watches a main session's tool calls (files read and
 * written, commands and the scripts or notebooks they run, DuckDB queries) and, when a turn ends, starts one pass
 * the turn never waits for: a bounded walk for the images, notebooks and datasets written since the turn started,
 * the profile of each dataset it touched, and a merge into the session's store. It records only a session whose
 * board has opened, which creates the store; any other session pays for nothing but its turn count.
 */
export function createBoardFactsRegistration(deps: BoardFactsDeps): BoardFactsRegistration {
	const now = deps.now ?? Date.now;
	const storeFile = deps.storeFile ?? boardFactsFile;
	let current: TurnFacts | null = null;
	/** The last turn number handed out, since the pass that stores it may still be running when the next turn starts. */
	let lastTurn = 0;
	let queue: Promise<void> = Promise.resolve();

	const turnCount = (sessionId: string | undefined): number => {
		const file = sessionId === undefined ? null : storeFile(sessionId);
		return file === null ? 0 : readBoardFactsStore(file).turns;
	};

	const startTurn = (input: MiddlewareHookInput, userTurnId: string | undefined): TurnFacts => {
		lastTurn = Math.max(lastTurn, turnCount(input.sessionId)) + 1;
		return {
			userTurnId,
			sessionId: input.sessionId,
			startMs: now(),
			turn: lastTurn,
			acted: false,
			runs: [],
			written: [],
			namedImages: [],
			named: [],
			touches: new Map(),
			queries: new Map(),
		};
	};

	/**
	 * The turn a hook belongs to, by the user turn id every hook carries in `metadata.userTurnId`. A session the TUI
	 * creates with its first message is adopted by the turn already running, so the turn keeps its start.
	 */
	const turnFor = (input: MiddlewareHookInput): TurnFacts => {
		const userTurnId = typeof input.metadata?.userTurnId === "string" ? input.metadata.userTurnId : undefined;
		if (current !== null && current.sessionId === undefined && input.sessionId !== undefined) {
			current.sessionId = input.sessionId;
			const stored = turnCount(input.sessionId);
			if (stored >= current.turn) current.turn = lastTurn = stored + 1;
		}
		const sameTurn = userTurnId === undefined || current?.userTurnId === undefined || current.userTurnId === userTurnId;
		if (current === null || current.sessionId !== input.sessionId || !sameTurn) current = startTurn(input, userTurnId);
		else if (current.userTurnId === undefined && userTurnId !== undefined) current.userTurnId = userTurnId;
		return current;
	};

	/** Whether this session can record board facts: it has a store path. The store file is created lazily on first fact. */
	const recording = (turn: TurnFacts): boolean => {
		if (turn.recording) return true;
		const file = turn.sessionId === undefined ? null : storeFile(turn.sessionId);
		turn.recording = file !== null;
		return turn.recording;
	};

	const touch = (turn: TurnFacts, path: string, kind: DatasetTouch): void => {
		const kinds = turn.touches.get(path) ?? new Set<DatasetTouch>();
		kinds.add(kind);
		turn.touches.set(path, kinds);
	};

	const recordCall = (input: MiddlewareHookInput): void => {
		const name = input.toolName;
		// A gateway call is recorded once, under the capability it ran: that inner call fires its own after_tool.
		if (name === undefined || name === ToolNames.Gateway) return;
		const turn = turnFor(input);
		if (!recording(turn)) return;
		const root = resolve(deps.cwd());
		const args = input.toolArgs ?? {};
		const ok = input.metadata?.resultKind === "ok";
		// Only a call that can write files PanCode cannot name walks the workspace; write and edit name their paths.
		if (
			name === ToolNames.Bash ||
			name === ToolNames.RunScript ||
			name === ToolNames.Dispatch ||
			(isMcpToolName(name) && input.metadata?.actionClass !== "read")
		)
			turn.acted = true;
		const path = typeof args.path === "string" ? resolve(root, args.path) : null;
		if (
			(name === ToolNames.Read || name === ToolNames.Data) &&
			ok &&
			path !== null &&
			hasExtension(path, DATASET_EXTENSIONS)
		)
			touch(turn, path, "read");
		else if ((name === ToolNames.Write || name === ToolNames.Edit) && ok && path !== null) turn.written.push(path);
		else if (name === ToolNames.Bash && typeof args.command === "string") {
			const cwd = resolve(root, typeof args.cwd === "string" ? args.cwd : ".");
			const named = [...args.command.matchAll(COMMAND_DATA_PATH)].map((match) =>
				expandCommandPath(match[1] as string, cwd),
			);
			for (const match of args.command.matchAll(COMMAND_IMAGE_PATH)) {
				turn.namedImages.push(expandCommandPath(match[1] as string, cwd));
			}
			turn.runs.push({ endMs: now(), cwd, files: executedFiles(args.command, args.cwd, root), named });
		} else if (name === ToolNames.RunScript && typeof args.script === "string") {
			const cwd = resolve(root, typeof args.cwd === "string" ? args.cwd : ".");
			turn.runs.push({ endMs: now(), cwd, files: [resolve(cwd, args.script)], named: [] });
		} else if (DUCKDB_QUERY_TOOL.test(name)) {
			const sql = typeof args.query === "string" ? args.query : typeof args.sql === "string" ? args.sql : null;
			if (sql === null) return;
			const query: BoardQuery = { sql: sql.slice(0, QUERY_TEXT_MAX), turn: turn.turn, at: new Date(now()).toISOString() };
			turn.lastQuery = query;
			for (const named of datasetPathsInQuery(sql)) {
				const file = resolve(root, named);
				touch(turn, file, "queried");
				turn.queries.set(file, query);
			}
		} else if (isMcpToolName(name) && ok) {
			for (const file of mcpDatasetFiles(input, root)) turn.named.push(file);
		}
	};

	/**
	 * The datasets a run read: the paths its command names, and those its scripts or notebooks name, each resolved
	 * against where it ran, then the script's own folder. Notebooks already read for figures are not read again.
	 */
	const touchRunDatasets = async (
		turn: TurnFacts,
		notebooks: ReadonlyMap<string, NotebookCells | null>,
		root: string,
	) => {
		for (const run of turn.runs) {
			for (const named of run.named) if (await exists(named)) touch(turn, named, "read");
			for (const file of run.files) {
				// A path a script builds from its project root (`ROOT / "data" / ...`) resolves from a folder above it.
				const bases = [run.cwd, ...foldersUpTo(dirname(file), root)];
				for (const named of await datasetPathsNamedIn(file, notebooks.get(file))) {
					for (const candidate of bases.map((base) => resolve(base, named))) {
						if (!(await exists(candidate))) continue;
						touch(turn, candidate, "read");
						break;
					}
				}
			}
		}
	};

	const collect = async (turn: TurnFacts): Promise<void> => {
		if (turn.sessionId === undefined) return;
		const file = storeFile(turn.sessionId);
		if (file === null) return;
		const root = resolve(deps.cwd());
		const shown = (path: string): string => relativeWithin(path, root) ?? path;
		const notebooks = new Map<string, NotebookCells | null>();
		const notebookCells = async (path: string): Promise<NotebookCells | null> => {
			if (!notebooks.has(path)) notebooks.set(path, await readNotebookCells(path));
			return notebooks.get(path) ?? null;
		};
		const sources = new Map<string, Promise<string>>();
		const readSource = async (path: string): Promise<string> => {
			if (path.toLowerCase().endsWith(".ipynb")) return (await notebookCells(path))?.code.join("\n") ?? "";
			try {
				return (await stat(path)).size > SCRIPT_TEXT_MAX_BYTES ? "" : await readFile(path, "utf8");
			} catch {
				return "";
			}
		};
		/** A script's text, read once per pass however many images ask about it. */
		const sourceText = (path: string): Promise<string> => {
			let text = sources.get(path);
			if (text === undefined) {
				text = readSource(path);
				sources.set(path, text);
			}
			return text;
		};
		/**
		 * The script or notebook behind an image file: among the runs whose return covers its write time (a parallel
		 * batch returns together), the one whose source names the file, else the earliest.
		 */
		const imageMadeBy = async (path: string, mtimeMs: number): Promise<string | undefined> => {
			const covering = turn.runs.filter((run) => run.endMs + MTIME_SLACK_MS >= mtimeMs);
			const name = basename(path);
			for (const run of covering)
				for (const ran of run.files) if ((await sourceText(ran)).includes(name)) return shown(ran);
			const first = covering[0]?.files[0];
			return first === undefined ? undefined : shown(first);
		};
		/**
		 * The notebook behind a notebook's image outputs: the run that executed it, or executed the notebook it was
		 * written from (`lab.ipynb` for nbconvert's `lab.nbconvert.ipynb`), else a notebook run covering its write time,
		 * else the notebook itself.
		 */
		const notebookMadeBy = (path: string, mtimeMs: number): string => {
			const ranNotebooks = turn.runs.flatMap((run) => run.files.filter((file) => file.toLowerCase().endsWith(".ipynb")));
			const stem = basename(path).replace(/\.ipynb$/iu, "");
			const ran =
				ranNotebooks.find((file) => file === path) ??
				ranNotebooks.find(
					(file) => dirname(file) === dirname(path) && stem.startsWith(`${basename(file).replace(/\.ipynb$/iu, "")}.`),
				) ??
				turn.runs
					.find((run) => run.endMs + MTIME_SLACK_MS >= mtimeMs && run.files.some((file) => file.endsWith(".ipynb")))
					?.files.find((file) => file.endsWith(".ipynb"));
			return shown(ran ?? path);
		};
		const changedFiles = new Map<string, ChangedFile>();
		if (turn.acted)
			for (const changed of await changedWorkspaceFiles(root, turn.startMs - MTIME_SLACK_MS, now))
				changedFiles.set(changed.path, changed);
		for (const path of turn.written) {
			if (changedFiles.has(path)) continue;
			try {
				const info = await stat(path);
				changedFiles.set(path, { path, mtimeMs: info.mtimeMs, size: info.size });
			} catch {
				// Written and removed again within the turn.
			}
		}
		for (const path of turn.namedImages) {
			if (changedFiles.has(path)) continue;
			try {
				const info = await stat(path);
				if (info.isFile() && info.mtimeMs >= turn.startMs - MTIME_SLACK_MS) {
					changedFiles.set(path, { path, mtimeMs: info.mtimeMs, size: info.size });
				}
			} catch {
				// Named image absent or removed within the turn.
			}
		}
		// The store keeps the newest BOARD_FIGURES_MAX figures, so older images this turn wrote are not looked into.
		const keptImages = new Set(
			[...changedFiles.values()]
				.filter((changed) => hasExtension(changed.path, IMAGE_EXTENSIONS))
				.sort((a, b) => b.mtimeMs - a.mtimeMs)
				.slice(0, BOARD_FIGURES_MAX),
		);
		const figures: BoardFigure[] = [];
		for (const changed of changedFiles.values()) {
			const at = new Date(changed.mtimeMs).toISOString();
			if (hasExtension(changed.path, IMAGE_EXTENSIONS)) {
				if (!keptImages.has(changed)) continue;
				const by = await imageMadeBy(changed.path, changed.mtimeMs);
				figures.push({ path: shown(changed.path), turn: turn.turn, at, ...(by !== undefined ? { madeBy: by } : {}) });
			} else if (changed.path.toLowerCase().endsWith(".ipynb")) {
				const by = notebookMadeBy(changed.path, changed.mtimeMs);
				const notebook = await notebookCells(changed.path);
				for (const output of notebook?.images ?? [])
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
			} else if (hasExtension(changed.path, DATASET_EXTENSIONS)) touch(turn, changed.path, "written");
		}
		await touchRunDatasets(turn, notebooks, root);
		for (const named of turn.named) if (await exists(named.path)) touch(turn, named.path, named.kind);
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
		const storeExists = existsSync(file);
		if (!storeExists && figures.length === 0 && datasets.length === 0 && turn.lastQuery === undefined) return;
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
		deps.onStored?.(turn.sessionId);
	};

	return {
		id: "observer.board-facts",
		description: "record the figures, datasets and queries a turn produced for the board's Chart and Data views",
		hooks: ["turn_start", "after_tool", "turn_end"],
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			if (input.hook === "turn_start") {
				// A continuation of the same user turn keeps collecting into it.
				turnFor(input);
				return NO_EFFECTS;
			}
			if (input.hook === "after_tool") {
				recordCall(input);
				return NO_EFFECTS;
			}
			if (input.hook !== "turn_end" || current === null) return NO_EFFECTS;
			const turn = current;
			// A continuation of this user turn starts a fresh window: what this pass finds is already recorded.
			current = {
				...turn,
				startMs: now(),
				acted: false,
				runs: [],
				written: [],
				namedImages: [],
				named: [],
				touches: new Map(),
				queries: new Map(),
			};
			delete current.lastQuery;
			if (!recording(turn)) return NO_EFFECTS;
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
