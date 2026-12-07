// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared types for the built-in Research hill-climb TUI surface (`/research`).
 *
 * Schema version 1 matches `hub/packs/extensions/research` 1:1, reading and
 * auditing `.pancode/data/research/<id>/` (`campaign.json`, `journal.jsonl`,
 * `samples/*.json`, `run.lock`).
 */

export const RESEARCH_CAMPAIGN_VERSION = 1;

export type ResearchDirection = "min" | "max";
export type ResearchAutonomy = "default" | "yolo";
export type ResearchVerdict = "improved" | "unchanged" | "regressed" | "inconclusive";
export type ResearchHypothesisVerdict = "supported" | "refuted" | "inconclusive";

export type ResearchArchiveReason =
	| "agent-failed"
	| "no-op"
	| "duplicate"
	| "out-of-scope"
	| "protected"
	| "measure-failed"
	| "gate-failed"
	| "not-improved"
	| "ratchet-lost"
	| "deadline"
	| "interrupted";

export type ResearchStopReason =
	| "max-iterations"
	| "max-wall-minutes"
	| "max-cost-usd"
	| "budget-unenforceable"
	| "stopped"
	| "noisy"
	| "error";

export type ResearchCost =
	| { kind: "measured"; usd: number }
	| { kind: "estimated"; usd: number }
	| { kind: "free" }
	| { kind: "unknown"; reason: string };

export interface ResearchAgentAutonomy {
	confinement: "contained" | "unconfined";
	toolCalls: number;
	halted: { kind: string; detail: string } | null;
	openDecisions: Array<{ tool: string; kind: string; rule?: string; command: string }>;
	openDecisionsOmitted: number;
}

export interface ResearchObjective {
	check: string;
	metric: string;
	direction: ResearchDirection;
	minImprovement: number;
	trials: number;
}

export interface ResearchBudget {
	maxIterations: number;
	maxWallMinutes?: number;
	maxCostUsd?: number;
	allowUnpriced: boolean;
}

export interface ResearchCampaign {
	version: typeof RESEARCH_CAMPAIGN_VERSION;
	id: string;
	createdAt: string;
	project: string;
	objective: ResearchObjective;
	gates: string[];
	scope: string[];
	protected: string[];
	budget: ResearchBudget;
	allowNoisy: boolean;
	keep: boolean;
	agent: { connection?: string; model?: string; autonomy: ResearchAutonomy; goal?: string };
	base: string;
	ref: string;
	checks: ReadonlyArray<Readonly<Record<string, unknown>> & { readonly id: string; readonly kind: string }>;
	checkDigest: string;
	seed: number;
	resamples: number;
	pancodeVersion: string;
}

export interface ResearchGrade {
	verdict: ResearchVerdict;
	classification: "improved" | "unchanged" | "regressed" | "undefined";
	baseMedian: number | null;
	candidateMedian: number | null;
	delta: number | null;
	ci: { low: number; high: number } | null;
	seed: number;
	resamples: number;
}

export interface ResearchGateTally {
	passed: number;
	failed: number;
	skipped?: number;
	total?: number;
	runner?: string;
}

export interface ResearchGateResult {
	check: string;
	passed: boolean;
	execution: string;
	exitCode?: number | null;
	tally?: ResearchGateTally;
	summary: string;
	claim?: string;
}

export type ResearchJournalEvent =
	| { type: "opened"; at: string; base: string; ref: string }
	| { type: "aa"; at: string; samples: string; grade: ResearchGrade; noisy: boolean; allowed: boolean }
	| { type: "iteration-started"; at: string; iteration: number; parent: string; worktree: string }
	| {
			type: "agent-finished";
			at: string;
			iteration: number;
			exitCode: number | null;
			sessionId: string | null;
			outcome: string | null;
			summary: string;
			cost: ResearchCost;
			autonomy?: ResearchAgentAutonomy;
	  }
	| { type: "committed"; at: string; iteration: number; commit: string; tree: string; changed: string[] }
	| { type: "measured"; at: string; iteration: number; samples: string }
	| { type: "graded"; at: string; iteration: number; grade: ResearchGrade; gates: ResearchGateResult[] }
	| { type: "ratcheted"; at: string; iteration: number; from: string; to: string }
	| { type: "archived"; at: string; iteration: number; reason: ResearchArchiveReason; detail: string }
	| {
			type: "recorded";
			at: string;
			iteration: number;
			hypothesis: string | null;
			verdict?: ResearchHypothesisVerdict;
			claims: string[];
	  }
	| { type: "stopped"; at: string; reason: ResearchStopReason; detail: string; best: string }
	| { type: "resumed"; at: string; best: string; iterations: number; elapsedMs: number; interrupted: number[] };

export interface ResearchSamples {
	iteration: number | "aa";
	metric: string;
	baseCommit: string;
	candidateCommit: string;
	pairs: Array<{ base: number; candidate: number }>;
}

export interface ResearchSpendTotal {
	usd: number;
	estimated: boolean;
	unpriced: number;
}

export interface ResearchIterationView {
	iteration: number;
	startedAt: string | null;
	parent: string;
	commit: string | null;
	changed: string[];
	agent: { exitCode: number | null; sessionId: string | null; outcome: string | null; summary: string } | null;
	autonomy: ResearchAgentAutonomy | null;
	cost: ResearchCost | null;
	samples: string | null;
	grade: ResearchGrade | null;
	gates: ResearchGateResult[];
	outcome: "ratcheted" | ResearchArchiveReason | "running";
	detail: string;
	hypothesis: string | null;
	hypothesisVerdict: ResearchHypothesisVerdict | null;
	claims: string[];
}

export interface ResearchTrajectoryPoint {
	/** 0 for A/A initial baseline, 1..N for measured iterations. */
	step: number;
	label: string;
	/** Candidate median measured at this step (base median for step 0). */
	value: number;
	/** Best baseline value immediately after this step settled. */
	bestAfter: number;
	kept: boolean;
	outcome: "baseline" | "ratcheted" | ResearchArchiveReason | "running";
	delta: number | null;
}

export interface ResearchCampaignView {
	campaign: ResearchCampaign;
	state: "running" | "stopped";
	lockLive: boolean;
	stop: { reason: ResearchStopReason; detail: string; at: string } | null;
	best: string;
	aa: { grade: ResearchGrade; noisy: boolean; allowed: boolean; samples: string } | null;
	iterations: ResearchIterationView[];
	countedIterations: number;
	spend: ResearchSpendTotal;
	ratchets: number;
	unreadableJournalLines: number;
	trajectory: ResearchTrajectoryPoint[];
	initialBaseline: number | null;
	currentBestValue: number | null;
	cumulativeDelta: number | null;
}

export interface ResearchRecomputedGrade {
	of: "aa" | number;
	samples: string;
	journal: ResearchGrade | null;
	recomputed: ResearchGrade;
	agrees: boolean;
}

export interface ResearchRegradeReport {
	id: string;
	grades: ResearchRecomputedGrade[];
	agrees: boolean;
}

export interface ResearchStartRequest {
	check: string;
	metric: string;
	direction: ResearchDirection;
	maxIterations: number;
	gates: string[];
	scope: string[];
	trials?: number;
	minImprovement?: number;
	maxWallMinutes?: number;
	maxCostUsd?: number;
	allowUnpriced?: boolean;
	allowNoisy?: boolean;
	keep?: boolean;
	autonomy?: ResearchAutonomy;
	connection?: string;
	model?: string;
	goal?: string;
}

export type ResearchOpenRequest =
	| { mode: "home" }
	| { mode: "list" }
	| { mode: "new" }
	| { mode: "show"; id: string; regrade?: boolean }
	| { mode: "resume"; id: string }
	| { mode: "start"; request: ResearchStartRequest };
