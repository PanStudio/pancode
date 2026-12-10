// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared types for the built-in Campaign TUI surface (`/campaign`).
 *
 * Schema version 3 matches `hub/packs/extensions/campaign` 1:1, so any directory
 * produced by `pancode campaign run --out <dir>` opens directly in `/campaign`,
 * and any campaign started from `/campaign` writes the exact same `entry.json`,
 * `run.stdout.log`, `run.stderr.log` layout plus a lightweight `campaign.json`
 * manifest.
 */

export const CAMPAIGN_SCHEMA_VERSION = 3;
export const CAMPAIGN_MAX_REPEAT = 100;
export const CAMPAIGN_MAX_ENTRIES = 500;

export const CAMPAIGN_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type CampaignThinkingLevel = (typeof CAMPAIGN_THINKING_LEVELS)[number];

export type CampaignAutonomy = "default" | "yolo";

export type CampaignEntryStatus =
	| "queued"
	| "running"
	| "completed"
	| "unscripted"
	| "timed-out"
	| "failed"
	| "canceled"
	| "error";

export interface CampaignRosterEntry {
	connection: string;
	model: string;
	thinking: string | null;
	routeSet?: string;
	label: string;
}

export interface CampaignProbe {
	extension: string;
	command: string;
}

export interface CampaignProbeResult {
	extension: string;
	command: string;
	exitCode: number | null;
	text: string | null;
	data: unknown;
	error: string | null;
}

export interface CampaignRunTokens {
	input: number;
	fresh: number | null;
	cached: number | null;
	output: number;
	unsplitCalls?: number;
}

export interface CampaignRunDigest {
	sessionId: string | null;
	gates: {
		reached: string[];
		interviews: number;
		answered: number;
		unscripted: number;
		unanswered: number;
	};
	refusals: {
		hookBlocks: number;
		toolRefusals: number;
	};
	loopGuardBlocks: number;
	tokens: CampaignRunTokens | null;
}

export interface CampaignEntryCompletion {
	claimed: "done" | "partly_done" | "not_done" | null;
	assessed: "done" | "partly_done" | "not_done" | "unknown";
	facts: string[];
}

export interface CampaignEntryVerification {
	outcome: string;
	outcomeDetail: string | null;
	causes: string[];
	checks: Array<{ command: string; status: string }>;
}

export interface CampaignGradeCheck {
	id: string;
	execution: string;
	validation: string | null;
	exitCode: number | null;
	durationMs: number;
	passed: boolean;
}

export interface CampaignGrade {
	checks: CampaignGradeCheck[];
	passed: number;
	total: number;
	error: string | null;
}

export interface CampaignPruneFacts {
	count: number;
	tokensRemoved: number;
	triggers: Record<string, number>;
}

export interface CampaignContextFacts {
	sessions: number;
	calls: number;
	window: number | null;
	peakContextTokens: number | null;
	peakPromptTokens: number | null;
	folds: { count: number; byCheckpoint: Record<string, number>; tokensRemoved: number };
	pruned: Record<string, CampaignPruneFacts>;
	compactions: Record<string, number>;
	cache: {
		verdicts: Record<string, number>;
		coldReasons: Record<string, number>;
		cacheReadTokens: number;
		rePrefilledTokens: number;
	};
}

export interface CampaignUnscriptedQuestion {
	kind: "extension-interview" | "ask-user";
	header?: string;
	checkpoint?: string;
	question?: string;
	reason: string;
}

export interface CampaignScriptedAnswer {
	rule: string;
	header?: string;
	question?: string;
	answer?: string;
	file?: string;
	unused?: true;
}

export interface CampaignEntryResult {
	schemaVersion: number;
	arm: string | null;
	index: number;
	repetition: number;
	label: string;
	connection: string;
	model: string;
	thinking: string | null;
	routeSet?: string;
	status: CampaignEntryStatus;
	exitCode: number | null;
	startedAt: string | null;
	wallMs: number | null;
	dir: string;
	metrics: CampaignRunDigest;
	completion: CampaignEntryCompletion | null;
	verification: CampaignEntryVerification | null;
	grade: CampaignGrade | null;
	context: CampaignContextFacts | null;
	desk: CampaignProbeResult | null;
	unscripted?: CampaignUnscriptedQuestion;
	scriptedAnswers?: CampaignScriptedAnswer[];
	error: string | null;
}

export interface CampaignRecord {
	schemaVersion: number;
	id: string;
	fixture: string | null;
	answers: string | null;
	prompt: string | null;
	out: string;
	timeoutSeconds: number | null;
	repeat: number;
	autonomy: CampaignAutonomy;
	grader: string | null;
	arm: string | null;
	routeSet?: string;
	startedAt: string | null;
	completedAt: string | null;
	canceled: boolean;
	entries: CampaignEntryResult[];
}

export type CampaignAggregate = "pass" | "partial" | "fail" | "running" | "empty";

export interface CampaignTotals {
	total: number;
	completed: number;
	running: number;
	queued: number;
	failed: number;
	unscripted: number;
	timedOut: number;
	canceled: number;
	error: number;
	wallMs: number;
	inputTokens: number;
	freshTokens: number;
	cachedTokens: number;
	outputTokens: number;
	hasTokens: boolean;
	hookBlocks: number;
	toolRefusals: number;
	loopGuardBlocks: number;
	gradePassed: number;
	gradeTotal: number;
}

export interface CampaignSummary {
	record: CampaignRecord;
	aggregate: CampaignAggregate;
	totals: CampaignTotals;
	updatedAtMs: number;
}

export interface CampaignLiveStream {
	text: string;
	tools: Array<{ name: string; ok: boolean | null }>;
	turns: number;
	lastEvent: string | null;
	bytes: number;
}

export interface CampaignRunRequest {
	fixture: string;
	roster: ReadonlyArray<CampaignRosterEntry>;
	prompt: string;
	answersFile: string | null;
	answers: string;
	out: string | null;
	repeat: number;
	timeoutSeconds: number;
	autonomy: CampaignAutonomy;
	probe: CampaignProbe | null;
	grader: string | null;
	arm: string | null;
	routeSet?: string;
}

export type CampaignOpenRequest =
	| { mode: "home" }
	| { mode: "list" }
	| { mode: "new"; prompt?: string }
	| { mode: "show"; dir: string }
	| {
			mode: "run";
			prompt: string;
			fixture?: string;
			rosterFile?: string;
			contenders: CampaignRosterEntry[];
			answersFile?: string;
			out?: string;
			repeat?: number;
			timeoutSeconds?: number;
			autonomy?: CampaignAutonomy;
			probe?: CampaignProbe;
			grader?: string;
			arm?: string;
			routeSet?: string;
	  };
