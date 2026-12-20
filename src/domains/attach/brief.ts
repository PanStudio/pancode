// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attach `brief`: a few sentences Panos can be heard saying, composed from
 * facts the session already holds. No model call and no new state: a phone
 * asking "what's going on, anything blocked?" gets the answer at once, and
 * every word of it is something the host can show.
 */

import { type AttachApprovalView, type AttachQuestionView, type AttachTasks, sanitizeAttachTasks } from "./protocol.js";

/** Outcome of the most recent completed turn on the active branch. */
export interface AttachBriefLastTurn {
	stopReason: string;
	toolCount: number;
	lastResponse?: string | null;
}

/** What a brief reads: the projected board, the live fleet, the session's jobs and the open card or question. */
export interface AttachBriefFacts {
	phase: string;
	/** How long the session has been idle, waiting, or running, in milliseconds. */
	phaseDurationMs?: number | null;
	lastTurn?: AttachBriefLastTurn | null;
	plan: {
		title: string;
		tasks: ReadonlyArray<{
			id?: string;
			title: string;
			status: string;
			origin?: string;
			reason: string | null;
		}>;
	} | null;
	operatorTasks: ReadonlyArray<{
		id?: string;
		title: string;
		status: string;
		blockedReason?: string | null;
		evidence?: string | null;
		expectedOutputs?: ReadonlyArray<string>;
		verificationChecks?: number;
	}>;
	workers: ReadonlyArray<{ agentId: string; heartbeat: string }>;
	jobs: ReadonlyArray<{ state: string }>;
	approval: AttachApprovalView | null;
	question?: AttachQuestionView | null;
}

interface BriefTaskFrame {
	tasks: AttachTasks | null;
}

const briefTaskFrames: BriefTaskFrame[] = [];

/**
 * Run a synchronous brief producer while collecting the allow-listed `plan` and `operatorTasks`
 * facts passed into `composeAttachBrief` within this call frame. Never retains state across calls.
 */
export function readBriefWithTasks(run: () => string): { text: string; tasks: AttachTasks | null } {
	const frame: BriefTaskFrame = { tasks: null };
	briefTaskFrames.push(frame);
	try {
		const text = run();
		return { text, tasks: frame.tasks };
	} finally {
		briefTaskFrames.pop();
	}
}

const PHASE: Readonly<Record<string, string>> = {
	idle: "I'm idle.",
	ended: "I'm idle.",
	tool_blocked: "I'm waiting on you.",
	stuck: "I look stuck.",
	retrying: "I'm retrying a model request.",
	compacting: "I'm compacting my context.",
	cancelling: "I'm stopping.",
};
const PHASE_TIMED: Readonly<Record<string, string>> = {
	idle: "I've been idle for",
	ended: "I've been idle for",
	tool_blocked: "I've been waiting on you for",
};
const LAST_TURN_VERB: Readonly<Record<string, string>> = {
	error: "failed",
	no_answer: "failed",
	cancelled: "was cancelled",
	aborted: "was cancelled",
	generation_guard: "was cancelled",
};
const SPOKEN_MAX = 80;

const unit = (n: number, name: string): string => `${n} ${name}${n === 1 ? "" : "s"}`;

/** Strip markup, shorten paths to their last segment, and collapse whitespace. */
function flattenSpoken(text: string): string {
	return text
		.replace(/[`*#|<>[\]]/gu, "")
		.replace(/\S*\/(\S+)/gu, "$1")
		.replace(/\s+/gu, " ")
		.trim();
}

/** A title as it is said: no markup, a path by its last name, one line, short. */
function said(text: string): string {
	const flat = flattenSpoken(text);
	return flat.length <= SPOKEN_MAX ? flat : `${flat.slice(0, SPOKEN_MAX - 1).trimEnd()}…`;
}

/** First sentence of an assistant reply, cleaned through `said()`. */
function firstSentence(text: string): string {
	for (const paragraph of text.split(/\r?\n\s*\r?\n/u)) {
		const flat = flattenSpoken(paragraph);
		if (flat.length > 0) return said(/^(.+?[.!?])(?:\s|$)/u.exec(flat)?.[1] ?? flat);
	}
	return "";
}

function spokenDuration(ms: number | null | undefined): string | null {
	if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
	const secs = Math.floor(ms / 1_000);
	if (secs < 1) return "less than a second";
	if (secs < 60) return unit(secs, "second");
	const mins = Math.floor(secs / 60);
	if (mins < 60) return unit(mins, "minute");
	const hours = unit(Math.floor(mins / 60), "hour");
	return mins % 60 === 0 ? hours : `${hours} and ${unit(mins % 60, "minute")}`;
}

function phaseSentence(phase: string, durationMs: number | null | undefined): string {
	const known = Object.hasOwn(PHASE, phase) ? PHASE[phase] : undefined;
	const duration = spokenDuration(durationMs);
	if (duration === null) return known ?? "I'm working.";
	if (Object.hasOwn(PHASE_TIMED, phase)) return `${PHASE_TIMED[phase]} ${duration}.`;
	return known !== undefined
		? `${known.slice(0, -1)} after running for ${duration}.`
		: `I've been working for ${duration}.`;
}

const count = (n: number, one: string, many: string): string => (n === 1 ? `One ${one}` : `${n} ${many}`);

export function composeAttachBrief(facts: AttachBriefFacts): string {
	const activeFrame = briefTaskFrames.at(-1);
	if (activeFrame !== undefined) {
		activeFrame.tasks = sanitizeAttachTasks({
			...(facts.plan !== null
				? {
						plan: {
							title: facts.plan.title,
							tasks: facts.plan.tasks.map((task) => ({
								...(task.id !== undefined ? { id: task.id } : {}),
								title: task.title,
								status: task.status,
								...(task.origin !== undefined ? { origin: task.origin } : {}),
								reason: task.reason,
							})),
						},
					}
				: {}),
			...(facts.operatorTasks.length > 0
				? {
						operatorTasks: facts.operatorTasks.map((task) => ({
							...(task.id !== undefined ? { id: task.id } : {}),
							title: task.title,
							status: task.status,
							...(task.blockedReason !== undefined ? { blockedReason: task.blockedReason } : {}),
							...(task.evidence !== undefined ? { evidence: task.evidence } : {}),
							...(task.expectedOutputs !== undefined ? { expectedOutputs: [...task.expectedOutputs] } : {}),
							...(task.verificationChecks !== undefined ? { verificationChecks: task.verificationChecks } : {}),
						})),
					}
				: {}),
		});
	}
	const lines = [phaseSentence(facts.phase, facts.phaseDurationMs)];
	if (facts.approval !== null)
		lines.push(
			`I need your approval to run ${facts.approval.tool}, classed ${facts.approval.actionClass.replace(/_/gu, " ")}.`,
		);
	const firstQuestion = facts.question?.questions[0];
	if (firstQuestion !== undefined) {
		const total = facts.question?.questions.length ?? 1;
		lines.push(
			total === 1
				? `I have a question for you: ${said(firstQuestion.question)}`
				: `I have ${total} questions for you, starting with: ${said(firstQuestion.question)}`,
		);
	}
	if (facts.lastTurn != null) {
		const verb = Object.hasOwn(LAST_TURN_VERB, facts.lastTurn.stopReason)
			? LAST_TURN_VERB[facts.lastTurn.stopReason]
			: "finished";
		const tools = Number.isFinite(facts.lastTurn.toolCount) ? Math.max(0, Math.floor(facts.lastTurn.toolCount)) : 0;
		lines.push(`The last turn ${verb} ${tools === 0 ? "with no tool calls" : `after ${unit(tools, "tool call")}`}.`);
		const reply = facts.lastTurn.lastResponse ? firstSentence(facts.lastTurn.lastResponse) : "";
		if (reply.length > 0) lines.push(`Last reply: ${reply}${/[.!?…]$/u.test(reply) ? "" : "."}`);
	}
	const tasks = facts.plan?.tasks ?? [];
	const current = tasks.find((task) => task.status === "active");
	const done = tasks.filter((task) => task.status === "completed").length;
	if (current !== undefined) lines.push(`I'm on step ${done + 1} of ${tasks.length}: ${said(current.title)}.`);
	else if (tasks.length > 0)
		lines.push(`${done} of ${tasks.length} plan ${tasks.length === 1 ? "step is" : "steps are"} done.`);
	const blocked = [
		...tasks.filter((task) => task.status === "blocked").map((task) => ({ title: task.title, why: task.reason })),
		...facts.operatorTasks
			.filter((task) => task.status === "blocked")
			.map((task) => ({ title: task.title, why: task.blockedReason ?? null })),
	];
	const first = blocked[0];
	if (first !== undefined)
		lines.push(
			`${blocked.length === 1 ? "One thing is" : `${blocked.length} things are`} blocked, first ${said(first.title)}${first.why !== null ? `, because ${said(first.why)}` : ""}.`,
		);
	else if (tasks.length > 0 || facts.operatorTasks.length > 0) lines.push("Nothing is blocked.");
	if (facts.workers.length > 0) {
		const stale = facts.workers.filter((worker) => worker.heartbeat === "stale" || worker.heartbeat === "dead");
		const names = [...new Set(facts.workers.map((worker) => worker.agentId))].slice(0, 3).map(said).join(", ");
		lines.push(
			`${count(facts.workers.length, "worker is", "workers are")} running: ${names}${stale.length > 0 ? `; ${stale.length === 1 ? "one has" : `${stale.length} have`} gone quiet` : ""}.`,
		);
	}
	const active = facts.jobs.filter((job) => job.state === "active").length;
	const paused = facts.jobs.filter((job) => job.state === "paused").length;
	if (active + paused > 0)
		lines.push(
			`${active === 0 ? "No loop jobs are" : count(active, "loop job is", "loop jobs are")} active${paused > 0 ? ` and ${paused} paused` : ""}.`,
		);
	return lines.join(" ");
}
