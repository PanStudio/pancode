// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, resolve, sep } from "node:path";
import { wallClockLocal } from "../../core/format-time.js";
import { type BoardViewSource, boardFailureDocument } from "../../core/views/board-source.js";
import {
	BOARD_VIEW_LIMITS,
	BOARD_VIEW_SCHEMA,
	type BoardSection,
	type BoardStatusRow,
	type BoardViewDocument,
} from "../../core/views/board-view.js";
import { factsDirectory, readBoardFacts } from "./fact-files.js";
import { boardFactsFile, emptyBoardFacts, readBoardFactsStore } from "./store.js";
import type { BoardDataset, BoardFact, BoardFactsRead, BoardFactsStore, BoardFigure, ExperimentFact } from "./types.js";

export interface BoardFactsContext {
	cwd: string;
	sessionId: string | null;
}

interface BoardFactsInput {
	cwd: string;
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

function document(title: string, subtitle: string, sections: BoardSection[], now: number): BoardViewDocument {
	return {
		schema: BOARD_VIEW_SCHEMA,
		title,
		subtitle: clip(subtitle, BOARD_VIEW_LIMITS.subtitleChars),
		updatedAt: new Date(now).toISOString(),
		sections: sections.length > 0 ? sections : [{ kind: "text", text: "Nothing recorded yet." }],
	};
}

function ignoredNote(facts: BoardFactsRead): BoardSection[] {
	if (facts.ignored === 0) return [];
	const files = facts.ignored === 1 ? "1 fact file" : `${facts.ignored} fact files`;
	return [
		{
			kind: "text",
			text: `${files} in .pancode/facts did not validate and ${facts.ignored === 1 ? "is" : "are"} left out.`,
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

/** Every figure the session produced, newest first, the newest drawn; `f<n>` opens figure n. */
export function chartView(input: BoardFactsInput, arg?: string): BoardViewDocument {
	const { store, cwd, now } = input;
	const present = (figure: BoardFigure) => existsSync(resolve(cwd, figure.path));
	const pick = arg === undefined ? null : /^f(\d+)$/u.exec(arg);
	if (pick !== null) {
		const figure = store.figures[Number(pick[1])];
		if (figure === undefined) return boardFailureDocument("Chart", `no figure ${arg} in this session`);
		return document("Chart", figureLabel(figure), [figureSection(figure, now)], now);
	}
	const newest = store.figures[0];
	const rows: BoardStatusRow[] = store.figures.map((figure, index) => ({
		label: clip(figureLabel(figure), BOARD_VIEW_LIMITS.labelChars),
		state: present(figure) ? "ok" : "skipped",
		detail: present(figure) ? figureDetail(figure, now) : `${figureDetail(figure, now)} · file removed`,
		open: `f${index}`,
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
	);
}

function datasetFactFor(facts: ReadonlyArray<BoardFact>, cwd: string, path: string): BoardFact | undefined {
	const target = resolve(cwd, path);
	return facts.find((fact) => {
		if (fact.kind !== "dataset" || fact.dataset.path === undefined) return false;
		const root = resolve(fact.file, "..", "..", "..");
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

/** Every dataset the session touched, then frames only the analysis code reported; `d<n>` opens dataset n. */
export function dataView(input: BoardFactsInput, arg?: string): BoardViewDocument {
	const { store, facts, cwd, now } = input;
	const datasetFacts = facts.facts.filter((fact) => fact.kind === "dataset");
	const pick = arg === undefined ? null : /^d(\d+)$/u.exec(arg);
	if (pick !== null) {
		const dataset = store.datasets[Number(pick[1])];
		if (dataset === undefined) return boardFailureDocument("Data", `no dataset ${arg} in this session`);
		return datasetDrill(dataset, datasetFactFor(datasetFacts, cwd, dataset.path), input);
	}
	const matched = new Set<BoardFact>();
	const rows: BoardStatusRow[] = store.datasets.map((dataset, index) => {
		const fact = datasetFactFor(datasetFacts, cwd, dataset.path);
		if (fact !== undefined) matched.add(fact);
		const broken = fact?.kind === "dataset" && fact.dataset.grain?.holds === false;
		return {
			label: clip(dataset.path, BOARD_VIEW_LIMITS.labelChars),
			state: broken ? "fail" : dataset.profile === undefined ? "pending" : "ok",
			detail: datasetDetail(dataset, fact, cwd, now),
			open: `d${index}`,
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
	return document("Data", total === 1 ? "1 dataset" : `${total} datasets`, sections, now);
}

function bestRuns(runs: ReadonlyArray<{ fact: BoardFact; experiment: ExperimentFact }>): Set<BoardFact> {
	const best = new Map<string, { fact: BoardFact; experiment: ExperimentFact }>();
	for (const run of runs) {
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

/** Model runs in this project, newest first; ★ marks the best run per target and metric, the newest best is highlighted. */
export function experimentView(input: BoardFactsInput): BoardViewDocument {
	const { facts, now } = input;
	const runs = facts.facts.flatMap((fact) =>
		fact.kind === "experiment" ? [{ fact, experiment: fact.experiment }] : [],
	);
	const best = bestRuns(runs);
	const shown = runs.slice(0, BOARD_VIEW_LIMITS.tableRows);
	const highlight = shown.findIndex((run) => best.has(run.fact));
	const rows = shown.map(({ fact, experiment }) => {
		const vsBaseline =
			experiment.baseline === undefined ? null : metricNumber(experiment.metric.value - experiment.baseline.value);
		const features =
			experiment.features.length <= 3
				? experiment.features.join(", ")
				: `${experiment.features.slice(0, 3).join(", ")} +${experiment.features.length - 3}`;
		const flags = [
			...(best.has(fact) ? ["★ best"] : []),
			...(experiment.leakage.length > 0 ? [`leakage: ${experiment.leakage.join("; ")}`] : []),
			...(fact.stale ? ["stale"] : []),
		];
		return [
			wallClockLocal(fact.at, now),
			clip(experiment.model, 400),
			clip(experiment.target, 400),
			clip(features, 400),
			clip(experiment.split, 400),
			experiment.metric.name,
			metricNumber(experiment.metric.value),
			experiment.baseline === undefined ? null : metricNumber(experiment.baseline.value),
			vsBaseline,
			clip(flags.join(" · "), 400),
		];
	});
	const sections: BoardSection[] = [
		...(rows.length > 0
			? [
					{
						kind: "table" as const,
						title: "Model runs",
						columns: ["When", "Model", "Target", "Features", "Split", "Metric", "Value", "Baseline", "vs baseline", "Flags"],
						rows,
						...(highlight >= 0 ? { highlight } : {}),
					},
				]
			: []),
		...ignoredNote(facts),
	];
	return document("Experiment", runs.length === 1 ? "1 model run" : `${runs.length} model runs`, sections, now);
}

async function loadInput(context: BoardFactsContext): Promise<BoardFactsInput> {
	const file = context.sessionId === null ? null : boardFactsFile(context.sessionId);
	return {
		cwd: context.cwd,
		store: file === null ? emptyBoardFacts() : readBoardFactsStore(file),
		facts: await readBoardFacts(factsDirectory(context.cwd)),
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
