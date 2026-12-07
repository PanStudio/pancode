// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Arena data shapes shared across the built-in TUI, the PanCode mux pane viewer,
 * and the on-disk `.pancode/data/arena/` records (schemaVersion 1, interoperable
 * with `extension:arena` and the GUI Arena page).
 *
 * PanCode records what each contender did and what the human preferred. It never
 * judges: no model scores a contender, and standings derive from votes alone.
 */
import type { FactSum } from "../../core/telemetry/fact.js";
import type { PricingSum } from "../../core/telemetry/pricing.js";

export const ARENA_SCHEMA_VERSION = 1;

export const ARENA_LABELS = ["A", "B", "C", "D"] as const;
export type ArenaLabel = (typeof ARENA_LABELS)[number];
export type ArenaChoice = ArenaLabel | "tie" | "both-bad";

export const ARENA_MIN_CONTENDERS = 2;
export const ARENA_MAX_CONTENDERS = 4;

/** Votes an identity needs before its Elo rating is shown; fewer is noise. */
export const ARENA_SCORE_MIN_VOTES = 5;

/** Every contender in a match runs at the same autonomy; yolo is always contained yolo. */
export type ArenaAutonomy = "default" | "yolo";

export interface ArenaAutonomyFact {
	confinement: "contained" | "unconfined";
	halted: string | null;
	openDecisions: number;
}

export interface ArenaContenderSpec {
	connection: string;
	model: string;
}

export interface ArenaDiffStat {
	files: number;
	insertions: number;
	deletions: number;
}

export interface ArenaCheckFact {
	id: string;
	exitCode: number | null;
	tail: string;
}

export interface ArenaFacts {
	exitCode: number | null;
	timedOut: boolean;
	durationMs: number;
	sessionId: string | null;
	turns: number;
	toolCalls: number;
	toolErrors: number;
	writes: number;
	blocks: number;
	totalTokens: FactSum | null;
	cost: PricingSum | null;
	finalText: string;
	diff: ArenaDiffStat | null;
	check: ArenaCheckFact | null;
	error: string | null;
	autonomy?: ArenaAutonomyFact;
}

export type ArenaContenderStatus = "pending" | "running" | "done" | "failed" | "timed-out";

export interface ArenaContender extends ArenaContenderSpec {
	index: number;
	status: ArenaContenderStatus;
	facts: ArenaFacts | null;
}

export type ArenaMatchStatus = "running" | "complete" | "failed";
export type ArenaIsolation = "worktree" | "read-only";

export interface ArenaMatch {
	schemaVersion: typeof ARENA_SCHEMA_VERSION;
	id: string;
	createdAt: string;
	completedAt: string | null;
	status: ArenaMatchStatus;
	prompt: string;
	suite: string | null;
	root: string;
	baselineSha: string | null;
	isolation: ArenaIsolation;
	autonomy?: ArenaAutonomy;
	seed: number;
	/** `order[k]` is the contender index shown under label `ARENA_LABELS[k]`. */
	order: number[];
	timeoutSeconds: number;
	maxCostUsd: number | null;
	check: string | null;
	contenders: ArenaContender[];
	error: string | null;
}

export interface ArenaVote {
	schemaVersion: typeof ARENA_SCHEMA_VERSION;
	matchId: string;
	choice: ArenaChoice;
	note: string | null;
	votedAt: string;
	replaced: boolean;
}

export interface ArenaRevealView {
	index: number;
	connection: string;
	model: string;
	durationMs: number | null;
	sessionId: string | null;
	tokens: string;
	cost: string;
	diffPath?: string;
}

export interface ArenaEntryView {
	label: ArenaLabel;
	status: ArenaContenderStatus;
	exitCode: number | null;
	timedOut: boolean;
	turns: number | null;
	toolCalls: number | null;
	toolErrors: number | null;
	writes: number | null;
	blocks: number | null;
	yolo: { paused: string | null; openDecisions: number } | null;
	diffStat: ArenaDiffStat | null;
	check: ArenaCheckFact | null;
	finalText: string;
	diff: string | null;
	diffTruncated: boolean;
	error: string | null;
	reveal: ArenaRevealView | null;
}

export interface ArenaMatchView {
	id: string;
	createdAt: string;
	completedAt: string | null;
	status: ArenaMatchStatus;
	prompt: string;
	suite: string | null;
	isolation: ArenaIsolation;
	autonomy: ArenaAutonomy;
	check: string | null;
	error: string | null;
	revealed: boolean;
	vote: { choice: ArenaChoice; note: string | null; votedAt: string } | null;
	entries: ArenaEntryView[];
}

export interface ArenaStanding {
	identity: string;
	connection: string;
	model: string;
	votes: number;
	wins: number;
	losses: number;
	ties: number;
	bad: number;
	score: number | null;
}

export interface ArenaStandings {
	suite: string | null;
	matches: number;
	votedMatches: number;
	minVotesForScore: number;
	standings: ArenaStanding[];
}

/** Live stream state folded from one contender's NDJSON file while running or completed. */
export interface ArenaLiveContenderStream {
	text: string;
	activeTool: string | null;
	tools: ReadonlyArray<string>;
	turns: number;
	toolCalls: number;
	toolErrors: number;
	writes: number;
	blocks: number;
}

export interface ArenaRunRequest {
	prompt: string;
	contenders: ArenaContenderSpec[];
	seed?: number;
	suite: string | null;
	timeoutSeconds: number;
	maxCostUsd: number | null;
	check: string | null;
	readOnly: boolean;
	autonomy: ArenaAutonomy;
}

/** What `/arena` hands to the interactive TUI surface. */
export type ArenaOpenRequest =
	| { mode: "home" }
	| { mode: "new" }
	| { mode: "list"; suite?: string }
	| { mode: "standings"; suite?: string }
	| { mode: "show"; matchId: string }
	| {
			mode: "run";
			contenders: ReadonlyArray<ArenaContenderSpec>;
			prompt: string;
			suite?: string;
			check?: string;
			readOnly?: boolean;
			autonomy?: ArenaAutonomy;
			timeoutSeconds?: number;
			maxCostUsd?: number;
	  }
	| {
			mode: "vote";
			matchId: string;
			choice: ArenaChoice;
			note?: string;
			replace?: boolean;
	  };
