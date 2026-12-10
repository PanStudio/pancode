// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Pure task classification into dispatch jobs for automatic recipe selection and mismatch hints. */

import type { DispatchJob } from "../agents/dispatch-jobs.js";
import { maskCodeMembers } from "./code-members.js";

export type AgentTaskType =
	| "code_write"
	| "code_read"
	| "code_review"
	| "debug"
	| "refactor"
	| "test"
	| "docs"
	| "config"
	| "research"
	| "world_knowledge"
	| "run_records"
	| "unknown";
type AgentTaskComplexity = "trivial" | "simple" | "moderate" | "complex";
type AgentTaskDomain = "frontend" | "backend" | "infra" | "data" | "security" | "general";

/** Bounded task features. Raw task text never enters a decision or route history. */
interface AgentTaskFeatures {
	taskType: AgentTaskType;
	/** The job-table row this task resolves to (`dispatch-jobs.ts`). */
	job: DispatchJob;
	complexity: AgentTaskComplexity;
	domain: AgentTaskDomain;
	decomposable: boolean;
	estimatedSubtasks: number;
	confidence: number;
}

const TASK_TYPE_RULES: ReadonlyArray<readonly [AgentTaskType, RegExp]> = [
	// A review commonly discusses tests, documentation, and bugs. Its leading
	// request should win over those subjects when selecting a recipe. This is
	// a routing heuristic, never an authorization rule.
	["code_review", /^(?:please\s+)?(?:(?:independently|carefully)\s+)?(?:review|audit|critique|inspect for)\b/i],
	["test", /\b(tests?|unit tests?|coverage|spec file)\b/i],
	["docs", /\b(documentation|docs|readme|changelog|comment|docstring)\b/i],
	["code_review", /\b(review|audit|critique|inspect for)\b/i],
	["debug", /\b(debug|fix|bugs?|defects?|crash|failure|broken|regression)\b/i],
	["refactor", /\b(refactor|clean ?up|restructure|rename|extract|simplify)\b/i],
	["config", /\b(config|configuration|settings|setup|install|ci pipeline|workflow file)\b/i],
	[
		"world_knowledge",
		/\b(?:open[- ]world|ecosystem landscape|industry landscape|state of (?:the )?art|current alternatives|latest alternatives|advisory second opinion)\b/i,
	],
	["research", /\b(research|investigate|explore|survey|compare|find out)\b/i],
	["code_read", /\b(read|explain|understand|summarize|describe|walk through|map|locate|trace|find where|look at)\b/i],
	["code_write", /\b(write|implement|add|create|build|develop|introduce)\b/i],
];
// A test filename is an object of inspection, not an instruction to write or
// run tests. The generic `test` rule would otherwise consume it.
const LEADING_READ_TASK =
	/^(?:please\s+)?(?:read|inspect|explain|summarize|describe|map|locate|trace|look at|find where|judge|rank)\b/i;
/**
 * The repair family: a fix asked for by any of these verbs is the same change.
 * One list, so "resolve the parser crash" reads like "fix the parser crash".
 * patch, address and correct are also nouns and adjectives ("labels: correct,
 * incorrect"), so they ask for a change only with an object after them.
 */
const FIX_VERBS =
	"fix|repair|resolve|(?:patch|address|correct)(?=\\s+(?:the|this|that|a|an|any|it|these|those|all)\\b)";
const MUTATION_REQUEST = new RegExp(
	`\\b(?:write|implement|add|create|build|develop|${FIX_VERBS}|edit|change|modify|refactor|update)\\b`,
	"i",
);
/** A polite request ("could you fix ...", "can we add ...") is an instruction, not a question; it is read without its lead. */
const POLITE_REQUEST_LEAD =
	/^(?:please\s+)?(?:(?:can|could|would|will)\s+you|(?:can|could|should|shall)\s+(?:we|i))\s+(?:please\s+)?/i;
/** Sentence breaks; a path's dot (`src/a.ts`) is not one. */
const SENTENCE_BREAK = /(?<=[.!?])\s+/;
/** A task about a dispatched run's record: it names a run (run id, run record, run receipt). */
const RUN_RECORD_TASK = /\b(?:run[\s_-]?(?:records?|ids?|receipts?)|runIds?)\b/i;
/**
 * A mutation asked for rather than mentioned. The verb has to open a clause, so
 * "do not edit files" and "verify the fix" stay reports while "run the tests
 * and fix any failures" stays a change. Writing up the report itself is not a
 * mutation unless it names somewhere on disk to put it.
 */
const IMPERATIVE_MUTATION = new RegExp(
	`(?:^|[.;:!?,\\n]\\s*|\\b(?:and|then|also|please|must|should|need to|needs to)\\s+)(?:implement|add|create|build(?=\\s+(?:a|an|the\\s+(?:new|missing))\\b)|develop|${FIX_VERBS}|edit|change|modify|refactor|update|write(?!\\s+(?:up\\s+)?(?:(?:a|an|the|your)\\s+)?(?:\\w+\\s+)?(?:report|summary)\\b(?!\\s+(?:to|into|in|on)\\b)))\\b`,
	"i",
);

/**
 * A mutation verb whose object is nothing is a prohibition. "Change nothing."
 * opens a clause with "change", so it is removed before the imperative check;
 * "fix it and change nothing else" still mutates through "fix". A sentence that
 * carries an exception ("change nothing in x.ts except the limit") is kept.
 */
const MUTATION_PROHIBITION =
	/(?:\b(?:change|edit|modify|touch|write|alter|update)\s+(?:nothing|no\s+(?:files?|code|sources?)|none\s+of\s+(?:it|them|the\s+\w+))\b(?:\s+else\b)?|\bleave\s+(?:(?!\b(?:and|then|but|except|also|unchanged|untouched|as[\s-]is|alone|intact)\b)[^.;,\n]){0,60}?\b(?:unchanged|untouched|as[\s-]is|alone|intact)\b)(?=(?:(?!\b(?:except|but|other\s+than|besides|apart\s+from|aside\s+from|save\s+for|beyond|unless)\b|[.!?](?:\s|$))[^;\n])*(?:[.!?](?:\s|$)|[;\n]|$))/gi;

/**
 * A member name in code (`m.add(1,1)`, `cache.update`) is an identifier, not a verb: its dot would otherwise
 * open a clause for IMPERATIVE_MUTATION and its name would win the ordered `code_write` scan (M-40).
 */
function withoutCodeMembers(task: string): string {
	return maskCodeMembers(task, { verbs: true }, () => "member");
}

/**
 * Each sentence as the request it makes, polite lead removed, and whether it
 * asks for an answer: a sentence ending in "?" does, unless a polite lead
 * makes it a request.
 */
function taskSentences(task: string): Array<{ request: string; question: boolean }> {
	return task
		.trim()
		.split(SENTENCE_BREAK)
		.filter((sentence) => sentence.length > 0)
		.map((sentence) => ({
			request: sentence.replace(POLITE_REQUEST_LEAD, ""),
			question: !POLITE_REQUEST_LEAD.test(sentence) && /\?\s*$/.test(sentence),
		}));
}

/** Judged per sentence: a question ("which dependency do we need to patch?") asks for an answer, not a change. */
export function asksForMutation(task: string): boolean {
	return taskSentences(withoutCodeMembers(task).replace(MUTATION_PROHIBITION, " ")).some(
		(sentence) => !sentence.question && IMPERATIVE_MUTATION.test(sentence.request),
	);
}

const DOMAIN_RULES: ReadonlyArray<readonly [AgentTaskDomain, RegExp]> = [
	["security", /\b(security|vulnerabilit|auth|credential|secret|cve)\b/i],
	["frontend", /\b(ui|css|react|component|frontend|tui|overlay)\b/i],
	["infra", /\b(docker|kubernetes|k8s|deploy|terraform|infra|slurm|cluster)\b/i],
	["data", /\b(dataset|etl|pipeline data|schema migration|parquet|hdf5)\b/i],
	["backend", /\b(api|server|endpoint|database|backend|service)\b/i],
];

/**
 * The job a task shape asks for. A shape is a change only when the task asks
 * for one: "run the tests" is a check and "why does this crash" a diagnosis,
 * while "add a test" and "resolve the crash" write. A task with a question in it
 * or led by a read verb that asks for no change (`readOnly`) never gets a
 * writing job, so "where is the configuration loaded?" is an inspection.
 */
function jobForTaskShape(taskType: AgentTaskType, mutates: boolean, readOnly: boolean): DispatchJob {
	switch (taskType) {
		case "code_read":
		case "unknown":
			return mutates ? "implement" : "inspect";
		case "code_review":
			return "review";
		case "test":
			return mutates ? "add-tests" : "check";
		case "debug":
			return mutates ? "implement" : "diagnose";
		case "docs":
			return readOnly ? "inspect" : "docs";
		case "research":
			return "research";
		case "world_knowledge":
			return "open-world";
		case "run_records":
			return "run-records";
		case "code_write":
		case "refactor":
		case "config":
			return readOnly ? "inspect" : "implement";
	}
}

function requestedTaskType(request: string, mutates: boolean, leadingRead: boolean): AgentTaskType {
	if (!mutates && leadingRead) {
		// The deliverable in “locate X and judge whether it is a defect” is a diagnosis, not a map.
		// Only prose counts: reading tests/review.test.ts is still orientation.
		const prose = request.replace(/(?<!\S)(?=\S*[./]\w)\S+/g, " ");
		if (/\b(?:review|rank|audit|critique|inspect for)\b/i.test(prose)) return "code_review";
		if (/\b(?:defects?|bugs?|root[ -]causes?|debug|diagnose)\b/i.test(prose)) return "debug";
		if (/\bjudge\b/i.test(prose)) return "code_review";
	}
	if (!mutates && RUN_RECORD_TASK.test(request)) return "run_records";
	if (leadingRead && !MUTATION_REQUEST.test(request)) return "code_read";
	return TASK_TYPE_RULES.find(([, pattern]) => pattern.test(request))?.[0] ?? "unknown";
}

export function classifyAgentTask(task: string): AgentTaskFeatures {
	const text = withoutCodeMembers(task.trim());
	const request = text.replace(POLITE_REQUEST_LEAD, "");
	const mutates = asksForMutation(text);
	const leadingRead = LEADING_READ_TASK.test(request);
	const readOnly = !mutates && (leadingRead || taskSentences(text).some((sentence) => sentence.question));
	const taskType = requestedTaskType(request, mutates, leadingRead);
	const job = jobForTaskShape(taskType, mutates, readOnly);
	const domain = DOMAIN_RULES.find(([, pattern]) => pattern.test(text))?.[0] ?? "general";
	const words = text.split(/\s+/u).filter(Boolean).length;
	const complexity: AgentTaskComplexity =
		words <= 6 ? "trivial" : words <= 25 ? "simple" : words <= 80 ? "moderate" : "complex";
	const enumerated = (text.match(/(^|\n)\s*(\d+[.)]|[-*])\s+/gu) ?? []).length;
	const conjunctions = (text.match(/\b(and then|and also|; )\b/giu) ?? []).length;
	const estimatedSubtasks = Math.max(1, Math.min(4, enumerated > 1 ? enumerated : conjunctions > 0 ? 2 : 1));
	return {
		taskType,
		job,
		complexity,
		domain,
		decomposable: estimatedSubtasks > 1,
		estimatedSubtasks,
		confidence: taskType === "unknown" ? 0.3 : 0.7,
	};
}
