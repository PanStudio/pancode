// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attach `brief`: a few sentences Panos can be heard saying, composed from
 * facts the session already holds. No model call and no new state: a phone
 * asking "what's going on, anything blocked?" gets the answer at once, and
 * every word of it is something the host can show.
 */

import type { AttachApprovalView, AttachQuestionView } from "./protocol.js";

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
	plan: { title: string; tasks: ReadonlyArray<{ title: string; status: string; reason: string | null }> } | null;
	operatorTasks: ReadonlyArray<{ title: string; status: string; blockedReason?: string | null }>;
	workers: ReadonlyArray<{ agentId: string; heartbeat: string }>;
	jobs: ReadonlyArray<{ state: string }>;
	approval: AttachApprovalView | null;
	question?: AttachQuestionView | null;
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
const SPOKEN_MAX = 80;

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

/** The first sentence of an assistant reply, cleaned through the same spoken form as `said()`. */
function firstSentence(text: string): string {
	for (const paragraph of text.split(/\r?\n\s*\r?\n/u)) {
		const flat = flattenSpoken(paragraph);
		if (flat.length === 0) continue;
		const match = /^(.+?[.!?])(?:\s|$)/u.exec(flat);
		const sentence = match?.[1] ?? flat;
		return sentence.length <= SPOKEN_MAX ? sentence : `${sentence.slice(0, SPOKEN_MAX - 1).trimEnd()}…`;
	}
	return "";
}

function spokenDuration(ms: number | null | undefined): string | null {
	if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
	const seconds = Math.floor(ms / 1_000);
	if (seconds < 1) return "less than a second";
	if (seconds < 60) return seconds === 1 ? "1 second" : `${seconds} seconds`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return minutes === 1 ? "1 minute" : `${minutes} minutes`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	const hourPart = hours === 1 ? "1 hour" : `${hours} hours`;
	return remMinutes === 0 ? hourPart : `${hourPart} and ${remMinutes === 1 ? "1 minute" : `${remMinutes} minutes`}`;
}

function phaseSentence(phase: string, durationMs: number | null | undefined): string {
	const duration = spokenDuration(durationMs);
	if (duration === null) return PHASE[phase] ?? "I'm working.";
	switch (phase) {
		case "idle":
		case "ended":
			return `I've been idle for ${duration}.`;
		case "tool_blocked":
			return `I've been waiting on you for ${duration}.`;
		case "stuck":
			return `I look stuck after running for ${duration}.`;
		case "retrying":
			return `I'm retrying a model request after running for ${duration}.`;
		case "compacting":
			return `I'm compacting my context after running for ${duration}.`;
		case "cancelling":
			return `I'm stopping after running for ${duration}.`;
		default:
			return `I've been working for ${duration}.`;
	}
}

function lastTurnOutcome(stopReason: string): "finished" | "failed" | "cancelled" {
	switch (stopReason) {
		case "error":
		case "no_answer":
			return "failed";
		case "cancelled":
		case "aborted":
		case "generation_guard":
			return "cancelled";
		default:
			return "finished";
	}
}

const count = (n: number, one: string, many: string): string => (n === 1 ? `One ${one}` : `${n} ${many}`);

export function composeAttachBrief(facts: AttachBriefFacts): string {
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
	if (facts.lastTurn !== null && facts.lastTurn !== undefined) {
		const outcome = lastTurnOutcome(facts.lastTurn.stopReason);
		const tools = Math.max(0, Math.floor(facts.lastTurn.toolCount));
		const verb = outcome === "cancelled" ? "was cancelled" : outcome;
		const toolPhrase =
			tools === 0 ? "with no tool calls" : tools === 1 ? "after 1 tool call" : `after ${tools} tool calls`;
		lines.push(`The last turn ${verb} ${toolPhrase}.`);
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
