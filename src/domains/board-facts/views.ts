// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { wallClockLocal } from "../../core/format-time.js";
import { sha256Hex } from "../../core/hash.js";
import { pancodeWorkspaceRoot } from "../../core/project-root.js";
import { type BoardViewSource, boardFailureDocument, plainBoardText } from "../../core/views/board-source.js";
import {
	BOARD_VIEW_LIMITS,
	BOARD_VIEW_SCHEMA,
	type BoardSection,
	type BoardStatusRow,
	type BoardViewDocument,
} from "../../core/views/board-view.js";
import { factsDirectory, readBoardFacts } from "./fact-files.js";
import { boardFactsFile, emptyBoardFacts, readBoardFactsStore, writeBoardFactsStore } from "./store.js";
import type { BoardDataset, BoardFact, BoardFactsRead, BoardFactsStore, BoardFigure, ExperimentFact } from "./types.js";

export interface BoardFactsContext {
	cwd: string;
	sessionId: string | null;
}

interface BoardFactsInput {
	cwd: string;
	/** The project root a fact's relative paths resolve against. */
	root: string;
	store: BoardFactsStore;
	facts: BoardFactsRead;
	now: number;
}

const DETAIL_MAX = BOARD_VIEW_LIMITS.detailChars;

function clip(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function count(value: number): string {
	return value.toLocaleString("en-US");
}

/** A store path as an image section takes it: under the working directory, forward slashes; null otherwise. */
function projectPath(path: string): string | null {
	if (isAbsolute(path)) return null;
	const forward = path.split(sep).join("/");
	return forward.split("/").some((part) => part === ".." || part === "") ? null : forward;
}

/** Every string inside `value` as plain board text: paths, column names, queries and fact strings come from the workspace. */
function plainStrings<T>(value: T): T {
	if (typeof value === "string") return plainBoardText(value) as T;
	if (Array.isArray(value)) return value.map(plainStrings) as T;
	if (typeof value === "object" && value !== null)
		return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plainStrings(entry)])) as T;
	return value;
}

/** What an empty Chart or Data view says: what a turn produced before the board first opened was not recorded. */
const SESSION_EMPTY =
	"Nothing recorded yet. A session records the figures and datasets its turns produce from the turn after its board first opened.";

function document(
	title: string,
	subtitle: string,
	sections: BoardSection[],
	now: number,
	empty = "Nothing recorded yet.",
): BoardViewDocument {
	return {
		schema: BOARD_VIEW_SCHEMA,
		title,
		subtitle: plainBoardText(clip(subtitle, BOARD_VIEW_LIMITS.subtitleChars)),
		updatedAt: new Date(now).toISOString(),
		sections: sections.length > 0 ? plainStrings(sections) : [{ kind: "text", text: empty }],
	};
}

function ignoredNote(facts: BoardFactsRead): BoardSection[] {
	if (facts.ignored === 0) return [];
	const files = facts.ignored === 1 ? "1 fact file" : `${facts.ignored} fact files`;
	return [
		{
			kind: "text",
			text: `${files} in this project's board facts did not validate and ${facts.ignored === 1 ? "is" : "are"} left out.`,
		},
	];
}

function figureLabel(figure: BoardFigure): string {
	return figure.cell === undefined ? figure.path : `${figure.path} cell ${figure.cell.number}`;
}

function figureDetail(figure: BoardFigure, now: number): string {
	const parts = [`turn ${figure.turn}`, wallClockLocal(figure.at, now)];
	if (figure.madeBy !== undefined) parts.push(`by ${figure.madeBy}`);
	if (figure.cell?.id !== undefined) parts.push(`id ${figure.cell.id}`);
	return clip(parts.join(" · "), DETAIL_MAX);
}

function figureSection(figure: BoardFigure, now: number): BoardSection {
	const path = projectPath(figure.path);
	const alt = clip(
		`Figure ${figureLabel(figure)}${figure.madeBy !== undefined ? ` made by ${figure.madeBy}` : ""}`,
		400,
	);
	if (path === null)
		return { kind: "keyValue", title: figureLabel(figure), rows: [{ key: "Made", value: figureDetail(figure, now) }] };
	return {
		kind: "image",
		title: clip(`${figureLabel(figure)} · ${figureDetail(figure, now)}`, 120),
		path,
		alt,
		...(figure.cell !== undefined ? { output: { cell: figure.cell.number, index: figure.cell.output } } : {}),
	};
}

/**
 * The drill-down word for one item, from what the item is rather than where it sits: the lists are newest first, so a
 * position would point a drilled-in pane at a different item once a turn adds one.
 */
function itemWord(prefix: "f" | "d" | "e", identity: string): string {
	return `${prefix}${sha256Hex(identity).slice(0, 10)}`;
}

const figureWord = (figure: BoardFigure): string =>
	itemWord("f", `${figure.path}\u0000${figure.cell?.number ?? ""}\u0000${figure.cell?.output ?? ""}`);
/** The Data view word that opens one dataset; the desktop asks for that dataset's preview by it. */
export const datasetWord = (dataset: BoardDataset): string => itemWord("d", dataset.path);
const runWord = (fact: BoardFact): string => itemWord("e", fact.id);

/** Every figure the session produced, newest first, the newest drawn; a figure's word opens it. */
function chartView(input: BoardFactsInput, arg?: string): BoardViewDocument {
	const { store, cwd, now } = input;
	const present = (figure: BoardFigure) => existsSync(resolve(cwd, figure.path));
	if (arg !== undefined) {
		const figure = store.figures.find((entry) => figureWord(entry) === arg);
		if (figure === undefined) return boardFailureDocument("Chart", `no figure ${arg} in this session`);
		return document("Chart", figureLabel(figure), [figureSection(figure, now)], now);
	}
	const newest = store.figures[0];
	const rows: BoardStatusRow[] = store.figures.map((figure) => ({
		label: clip(figureLabel(figure), BOARD_VIEW_LIMITS.labelChars),
		state: present(figure) ? "ok" : "skipped",
		detail: present(figure) ? figureDetail(figure, now) : `${figureDetail(figure, now)} · file removed`,
		open: figureWord(figure),
	}));
	const subtitle =
		store.figures.length === 1 ? "1 figure this session" : `${store.figures.length} figures this session, newest first`;
	return document(
		"Chart",
		subtitle,
		[
			...(newest !== undefined && present(newest) ? [figureSection(newest, now)] : []),
			...(rows.length > 0 ? [{ kind: "status" as const, title: "Figures", rows }] : []),
		],
		now,
		SESSION_EMPTY,
	);
}

function datasetFactFor(
	facts: ReadonlyArray<BoardFact>,
	cwd: string,
	root: string,
	path: string,
): BoardFact | undefined {
	const target = resolve(cwd, path);
	return facts.find((fact) => {
		if (fact.kind !== "dataset" || fact.dataset.path === undefined) return false;
		return resolve(root, fact.dataset.path) === target;
	});
}

function grainText(fact: BoardFact | undefined): string | null {
	if (fact?.kind !== "dataset" || fact.dataset.grain === undefined) return null;
	const { keys, holds, duplicates } = fact.dataset.grain;
	const verdict = holds ? "holds" : `broken${duplicates !== undefined ? `, ${count(duplicates)} duplicate keys` : ""}`;
	return `${keys.join(" + ")} ${verdict}${fact.stale ? " (stale)" : ""}`;
}

function shapeText(dataset: BoardDataset): string | null {
	const profile = dataset.profile;
	if (profile === undefined) return null;
	return `${profile.rowsExact ? "" : "≥ "}${count(profile.rows)} rows × ${profile.columns.length} columns`;
}

function profileStale(dataset: BoardDataset, cwd: string): boolean {
	if (dataset.profile === undefined) return false;
	try {
		const stat = statSync(resolve(cwd, dataset.path));
		return stat.mtimeMs !== dataset.profile.mtimeMs || stat.size !== dataset.profile.size;
	} catch {
		return true;
	}
}

function datasetDetail(dataset: BoardDataset, fact: BoardFact | undefined, cwd: string, now: number): string {
	const parts = [shapeText(dataset) ?? dataset.profileNote ?? "not profiled", dataset.touches.join(", ")];
	const grain = grainText(fact);
	if (grain !== null) parts.push(`grain ${grain}`);
	if (profileStale(dataset, cwd)) parts.push("changed since profiled");
	parts.push(`turn ${dataset.turn} ${wallClockLocal(dataset.at, now)}`);
	return clip(parts.join(" · "), DETAIL_MAX);
}

function datasetDrill(dataset: BoardDataset, fact: BoardFact | undefined, input: BoardFactsInput): BoardViewDocument {
	const { cwd, now } = input;
	const grain = grainText(fact);
	const rows = [
		{ key: "Path", value: dataset.path },
		{ key: "Shape", value: shapeText(dataset) ?? dataset.profileNote ?? "not profiled" },
		...(dataset.bytes !== undefined ? [{ key: "Size", value: `${count(dataset.bytes)} bytes` }] : []),
		{ key: "Touched", value: `${dataset.touches.join(", ")} · turn ${dataset.turn} ${wallClockLocal(dataset.at, now)}` },
		...(grain !== null ? [{ key: "Grain", value: grain }] : []),
		...(profileStale(dataset, cwd) ? [{ key: "Profile", value: "the file changed since it was profiled" }] : []),
		...(dataset.lastQuery !== undefined
			? [{ key: "Last query", value: clip(dataset.lastQuery.sql, BOARD_VIEW_LIMITS.valueChars) }]
			: []),
	];
	const columns = dataset.profile?.columns ?? (fact?.kind === "dataset" ? (fact.dataset.columns ?? []) : []);
	return document(
		"Data",
		basename(dataset.path),
		[
			{ kind: "keyValue", rows },
			...(columns.length > 0
				? [
						{
							kind: "table" as const,
							title: "Columns",
							columns: ["Column", "Type", "Nulls"],
							rows: columns.slice(0, BOARD_VIEW_LIMITS.tableRows).map((column) => [column.name, column.type, column.nulls]),
						},
					]
				: []),
		],
		now,
	);
}

/** Every dataset the session touched, then frames only the analysis code reported; a dataset's word opens it. */
function dataView(input: BoardFactsInput, arg?: string): BoardViewDocument {
	const { store, facts, cwd, root, now } = input;
	const datasetFacts = facts.facts.filter((fact) => fact.kind === "dataset");
	if (arg !== undefined) {
		const dataset = store.datasets.find((entry) => datasetWord(entry) === arg);
		if (dataset === undefined) return boardFailureDocument("Data", `no dataset ${arg} in this session`);
		return datasetDrill(dataset, datasetFactFor(datasetFacts, cwd, root, dataset.path), input);
	}
	const matched = new Set<BoardFact>();
	const rows: BoardStatusRow[] = store.datasets.map((dataset) => {
		const fact = datasetFactFor(datasetFacts, cwd, root, dataset.path);
		if (fact !== undefined) matched.add(fact);
		const broken = fact?.kind === "dataset" && fact.dataset.grain?.holds === false;
		return {
			label: clip(dataset.path, BOARD_VIEW_LIMITS.labelChars),
			state: broken ? "fail" : dataset.profile === undefined ? "pending" : "ok",
			detail: datasetDetail(dataset, fact, cwd, now),
			open: datasetWord(dataset),
		};
	});
	const frames: BoardStatusRow[] = datasetFacts
		.filter((fact) => !matched.has(fact))
		.map((fact) => {
			const dataset = fact.kind === "dataset" ? fact.dataset : null;
			const parts = [
				dataset?.rows !== undefined ? `${count(dataset.rows)} rows` : null,
				dataset?.columns !== undefined ? `${dataset.columns.length} columns` : null,
				grainText(fact) !== null ? `grain ${grainText(fact)}` : null,
				fact.source !== undefined ? `from ${fact.source}` : null,
				wallClockLocal(fact.at, now),
			].filter((part): part is string => part !== null);
			return {
				label: clip(dataset?.name ?? fact.id, BOARD_VIEW_LIMITS.labelChars),
				state: dataset?.grain?.holds === false ? "fail" : "ok",
				detail: clip(parts.join(" · "), DETAIL_MAX),
			};
		});
	const sections: BoardSection[] = [
		...(rows.length > 0 ? [{ kind: "status" as const, title: "Datasets this session", rows }] : []),
		...(frames.length > 0 ? [{ kind: "status" as const, title: "Reported by analysis code", rows: frames }] : []),
		...(store.lastQuery !== undefined
			? [
					{
						kind: "keyValue" as const,
						title: "Last query",
						rows: [{ key: `turn ${store.lastQuery.turn}`, value: clip(store.lastQuery.sql, BOARD_VIEW_LIMITS.valueChars) }],
					},
				]
			: []),
		...ignoredNote(facts),
	];
	const total = rows.length + frames.length;
	return document("Data", total === 1 ? "1 dataset" : `${total} datasets`, sections, now, SESSION_EMPTY);
}

/** The best run per target and metric among runs with no leakage flag: a leaked score is not a result to rank. */
function bestRuns(runs: ReadonlyArray<{ fact: BoardFact; experiment: ExperimentFact }>): Set<BoardFact> {
	const best = new Map<string, { fact: BoardFact; experiment: ExperimentFact }>();
	for (const run of runs) {
		if (run.experiment.leakage.length > 0) continue;
		const key = `${run.experiment.target}\u0000${run.experiment.metric.name}`;
		const held = best.get(key);
		const better =
			held === undefined ||
			(run.experiment.metric.better === "higher"
				? run.experiment.metric.value > held.experiment.metric.value
				: run.experiment.metric.value < held.experiment.metric.value);
		if (better) best.set(key, run);
	}
	return new Set([...best.values()].map((run) => run.fact));
}

function metricNumber(value: number): number {
	return Number(value.toPrecision(4));
}

function beatsBaseline(experiment: ExperimentFact): boolean | null {
	if (experiment.baseline === undefined) return null;
	return experiment.metric.better === "higher"
		? experiment.metric.value > experiment.baseline.value
		: experiment.metric.value < experiment.baseline.value;
}

function scoreText(experiment: ExperimentFact): string {
	const score = `${experiment.metric.name} ${metricNumber(experiment.metric.value)}`;
	return experiment.baseline === undefined
		? `${score}, no baseline`
		: `${score} vs ${experiment.baseline.name} ${metricNumber(experiment.baseline.value)}`;
}

function runDrill(
	fact: BoardFact,
	experiment: ExperimentFact,
	best: boolean,
	input: BoardFactsInput,
): BoardViewDocument {
	const verdict = beatsBaseline(experiment);
	const rows = [
		{ key: "Model", value: experiment.model },
		{ key: "Target", value: experiment.target },
		{ key: "Score", value: `${scoreText(experiment)} (${experiment.metric.better} is better)` },
		{
			key: "Baseline",
			value: verdict === null ? "none recorded" : verdict ? "beaten on the test data" : "not beaten",
		},
		{ key: "Split", value: experiment.split },
		{ key: "Leakage", value: experiment.leakage.length > 0 ? experiment.leakage.join("; ") : "none flagged" },
		...(best ? [{ key: "Best", value: `best ${experiment.metric.name} for ${experiment.target}` }] : []),
		...(fact.source !== undefined ? [{ key: "Source", value: fact.source }] : []),
		{ key: "Recorded", value: `${wallClockLocal(fact.at, input.now)}${fact.stale ? ", source changed since" : ""}` },
	];
	return document(
		"Experiment",
		`${experiment.model} → ${experiment.target}`,
		[
			{
				kind: "keyValue",
				rows: rows.map((row) => ({ key: row.key, value: clip(row.value, BOARD_VIEW_LIMITS.valueChars) })),
			},
			{
				kind: "table",
				title: `Features (${experiment.features.length})`,
				columns: ["Feature"],
				rows: experiment.features.map((feature) => [feature]),
			},
		],
		input.now,
	);
}

/**
 * Model runs in this project, newest first, one openable row each so the view reads at 40 columns: ★ marks the best
 * run per target and metric among runs without leakage flags, a run that does not beat its baseline or carries
 * leakage flags reads as failed, and a run's word opens it with its features, split and flags.
 */
function experimentView(input: BoardFactsInput, arg?: string): BoardViewDocument {
	const { facts, now } = input;
	const runs = facts.facts.flatMap((fact) =>
		fact.kind === "experiment" ? [{ fact, experiment: fact.experiment }] : [],
	);
	const best = bestRuns(runs);
	if (arg !== undefined) {
		const run = runs.find((entry) => runWord(entry.fact) === arg);
		if (run === undefined) return boardFailureDocument("Experiment", `no model run ${arg} in this project`);
		return runDrill(run.fact, run.experiment, best.has(run.fact), input);
	}
	const rows: BoardStatusRow[] = runs.slice(0, BOARD_VIEW_LIMITS.statusRows).map(({ fact, experiment }) => {
		const verdict = beatsBaseline(experiment);
		const flags = [
			...(experiment.leakage.length > 0 ? [`leakage flagged (${experiment.leakage.length})`] : []),
			...(fact.stale ? ["stale"] : []),
		];
		return {
			label: clip(`${best.has(fact) ? "★ " : ""}${experiment.model} → ${experiment.target}`, BOARD_VIEW_LIMITS.labelChars),
			state: verdict === false || experiment.leakage.length > 0 ? "fail" : verdict === null ? "pending" : "ok",
			detail: clip(
				[scoreText(experiment), `${experiment.features.length} features`, ...flags, wallClockLocal(fact.at, now)].join(
					" · ",
				),
				DETAIL_MAX,
			),
			open: runWord(fact),
		};
	});
	const sections: BoardSection[] = [
		...(rows.length > 0 ? [{ kind: "status" as const, title: "Model runs, newest first", rows }] : []),
		...ignoredNote(facts),
	];
	return document("Experiment", runs.length === 1 ? "1 model run" : `${runs.length} model runs`, sections, now);
}

/**
 * Opening the board on any surface creates the session's store, which is what turns its collector on (collector.ts);
 * the store is a file, so a board opened in another process, the desktop app's, counts too.
 */
function openSessionStore(file: string): void {
	if (existsSync(file)) return;
	try {
		writeBoardFactsStore(file, emptyBoardFacts());
	} catch {
		// The board still shows what the files hold; the session just keeps not recording.
	}
}

async function loadInput(context: BoardFactsContext): Promise<BoardFactsInput> {
	const file = context.sessionId === null ? null : boardFactsFile(context.sessionId);
	if (file !== null) openSessionStore(file);
	const root = pancodeWorkspaceRoot(context.cwd);
	return {
		cwd: context.cwd,
		root,
		store: file === null ? emptyBoardFacts() : readBoardFactsStore(file),
		facts: await readBoardFacts(factsDirectory(context.cwd), root),
		now: Date.now(),
	};
}

/** The board's core views, Data, Chart and Experiment, read from the session's store and the project's fact files. */
export function boardFactViews(context: BoardFactsContext): BoardViewSource[] {
	const view = (
		id: string,
		title: string,
		build: (input: BoardFactsInput, arg?: string) => BoardViewDocument,
	): BoardViewSource => ({
		id,
		title,
		origin: "core",
		refresh: "turn",
		load: async (arg) => {
			try {
				return build(await loadInput(context), arg);
			} catch (err) {
				return boardFailureDocument(title, err instanceof Error ? err.message : String(err));
			}
		},
	});
	return [
		view("data", "Data", dataView),
		view("chart", "Chart", chartView),
		view("experiment", "Experiment", experimentView),
	];
}
