// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** How a session touched a dataset. */
export type DatasetTouch = "read" | "written" | "queried";

/** A figure a turn produced: an image file it wrote, or one image output of a notebook it ran. */
export interface BoardFigure {
	/** The image file, or the notebook holding the output; workspace-relative under the working directory. */
	path: string;
	/** Set for a notebook output: the cell number and the output's index among the cell's outputs (both 1-based), and the cell id when the notebook has ids. */
	cell?: { number: number; id?: string; output: number; mimeType: string };
	turn: number;
	/** ISO time the file was last written. */
	at: string;
	/** The script or notebook that made it, when one run in the turn covers the file's write time. */
	madeBy?: string;
}

export interface DatasetColumn {
	name: string;
	type: string;
	nulls: number;
}

/** What the core profiler read from a delimited text file. */
export interface DatasetProfile {
	rows: number;
	/** False when the scan stopped at its row, byte or time bound: `rows` is then a lower bound. */
	rowsExact: boolean;
	columns: DatasetColumn[];
	/** The file as profiled, so a later change reads as stale. */
	size: number;
	mtimeMs: number;
}

export interface BoardQuery {
	sql: string;
	turn: number;
	at: string;
}

export interface BoardDataset {
	/** Workspace-relative under the working directory, else absolute. */
	path: string;
	touches: DatasetTouch[];
	turn: number;
	at: string;
	bytes?: number;
	profile?: DatasetProfile;
	/** Why the profile is missing or partial, in a few words. */
	profileNote?: string;
	lastQuery?: BoardQuery;
}

/** One session's board facts, kept beside its transcript. */
export interface BoardFactsStore {
	version: 1;
	/** User turns this session has run, so a resumed session keeps counting. */
	turns: number;
	figures: BoardFigure[];
	datasets: BoardDataset[];
	lastQuery?: BoardQuery;
}

export const BOARD_FACT_SCHEMA = "pancode.board.fact/v1";

export type MetricDirection = "higher" | "lower";

export interface DatasetFact {
	name: string;
	path?: string;
	rows?: number;
	columns?: DatasetColumn[];
	grain?: { keys: string[]; holds: boolean; duplicates?: number };
}

export interface ExperimentFact {
	model: string;
	target: string;
	features: string[];
	split: string;
	metric: { name: string; value: number; better: MetricDirection };
	baseline?: { name: string; value: number };
	leakage: string[];
}

/** One validated `pancode.board.fact/v1` record, as analysis code wrote it in the project's facts directory. */
export type BoardFact = {
	id: string;
	at: string;
	source?: string;
	/** The fact file, absolute. */
	file: string;
	/** The source or dataset file changed after `at`. */
	stale: boolean;
} & ({ kind: "dataset"; dataset: DatasetFact } | { kind: "experiment"; experiment: ExperimentFact });

export interface BoardFactsRead {
	facts: BoardFact[];
	/** Fact files that did not validate and were left out. */
	ignored: number;
}
