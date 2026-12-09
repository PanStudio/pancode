// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * One goal's navigation row from what the caller already holds: the thread header, the members its access boundary
 * lets it see, and live signals. Pure: no store, subprocess, network or filesystem read, so a render may call it.
 */
import { sanitizeCallTargetText } from "../../lib/call-target/call-target.js";
import { createRedactionTally, headForRedaction, redactSecretsText } from "../../lib/secrets/redact.js";
import type { SessionMeta } from "./contract.js";
import type { ProjectThread, Signals, Thread, ThreadRun, ThreadState } from "./thread-contract.js";

const PREVIEW_MAX_CHARS = 80;

/** One terminal-safe line, or "" when nothing printable is left. */
function clean(text: string | null | undefined): string {
	return sanitizeCallTargetText(text ?? "");
}

/** Explicit title, stated goal, the founder's name, the founder's first ask with secrets masked, `Untitled goal`. */
function threadTitle(thread: Thread, founder: SessionMeta | undefined): string {
	const preview = founder?.firstMessagePreview;
	return (
		clean(thread.title) ||
		clean(thread.goal) ||
		clean(founder?.name) ||
		(preview ? clean(redactSecretsText(headForRedaction(preview, PREVIEW_MAX_CHARS), createRedactionTally())) : "") ||
		"Untitled goal"
	);
}

function activityAt(member: SessionMeta): number {
	const at = Date.parse(member.lastActivityAt ?? member.lastCheckpointAt ?? member.createdAt);
	return Number.isFinite(at) ? at : 0;
}

interface WorkUnit {
	live: boolean;
	needsYou: boolean;
	completed: boolean;
}

/**
 * Live and history copies of a run collapse by run id, and a plan root and its steps collapse into one unit, so a
 * finished plan counts once. A terminal copy wins over a stale live one; a request on finished work is stale.
 */
function workUnits(runs: readonly ThreadRun[]): WorkUnit[] {
	const byRun = new Map<string, ThreadRun & { key: string }>();
	for (const run of runs) {
		const seen = byRun.get(run.runId);
		const key = seen?.key ?? run.rootId ?? run.runId;
		byRun.set(
			run.runId,
			seen
				? {
						...seen,
						key,
						live: seen.live || run.live,
						needsYou: seen.needsYou || run.needsYou,
						completed: seen.completed || run.completed,
					}
				: { ...run, key },
		);
	}
	const units = new Map<string, { live: boolean; needsYou: boolean; allCompleted: boolean }>();
	for (const run of byRun.values()) {
		const live = run.live && !run.completed;
		const unit = units.get(run.key) ?? { live: false, needsYou: false, allCompleted: true };
		unit.live ||= live;
		unit.needsYou ||= live && run.needsYou;
		unit.allCompleted &&= run.completed;
		units.set(run.key, unit);
	}
	return [...units.values()].map((u) => ({
		live: u.live,
		needsYou: u.needsYou,
		completed: !u.live && u.allCompleted,
	}));
}

/** Goal-wide progress: every member plan root's known step counts summed; null when no root knows its total. */
function goalSteps(runs: readonly ThreadRun[]): { done: number; total: number } | null {
	const roots = new Map<string, { done: number; total: number }>();
	for (const run of runs) {
		if (run.steps === undefined || run.runId !== run.rootId) continue;
		// Live and history copies of one root: the furthest progress is the newest.
		const seen = roots.get(run.runId);
		if (seen === undefined || run.steps.done > seen.done) roots.set(run.runId, run.steps);
	}
	if (roots.size === 0) return null;
	let done = 0;
	let total = 0;
	for (const steps of roots.values()) {
		done += steps.done;
		total += steps.total;
	}
	return total > 0 ? { done, total } : null;
}

function plural(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/**
 * Evaluation order: an outstanding operator request first, then late live work (never hidden behind a terminal
 * disposition), explicit Archived, a PR awaiting review, completion (explicit or evidenced), current, Parked.
 */
function threadState(
	thread: Thread,
	signals: Signals,
	m: { waiting: number; liveSessions: number; activeRuns: number; needsYouRuns: number; current: boolean },
): { state: ThreadState; reason: string } {
	const { evidence } = signals;
	const evidenceReason = evidence.reasons.map(clean).filter(Boolean).join("; ");
	if (m.waiting > 0 || m.needsYouRuns > 0) {
		const what = [
			m.waiting > 0 ? plural(m.waiting, "session") : "",
			m.needsYouRuns > 0 ? plural(m.needsYouRuns, "worker") : "",
		];
		return { state: "Needs you", reason: `Needs you: ${what.filter(Boolean).join(" and ")} waiting` };
	}
	if (m.liveSessions > 0 || m.activeRuns > 0 || evidence.plan === "running") {
		const what = [
			m.liveSessions > 0 ? `${plural(m.liveSessions, "session")} working` : "",
			m.activeRuns > 0 ? `${plural(m.activeRuns, "worker")} running` : "",
			m.activeRuns === 0 && evidence.plan === "running" ? "plan running" : "",
		].filter(Boolean);
		return { state: "Active", reason: `Active: ${what.join(", ")}` };
	}
	if (thread.disposition === "archived") return { state: "Archived", reason: "Archived" };
	if (evidence.git === "review") return { state: "Needs you", reason: `Needs you: ${evidenceReason || "review"}` };
	if (thread.disposition === "settled") return { state: "Settled", reason: "Settled by operator" };
	if (evidence.plan === "passed" || evidence.git === "shipped") {
		return { state: "Settled", reason: `Settled: ${evidenceReason || "linked evidence"}` };
	}
	if (m.current) return { state: "Active", reason: "Active: current session" };
	return { state: "Parked", reason: "Parked" };
}

export const projectThread: ProjectThread = (thread, members, signals) => {
	const ordered = [...members].sort((a, b) => activityAt(b) - activityAt(a) || a.id.localeCompare(b.id));
	const ids = new Set(ordered.map((member) => member.id));
	const current = signals.currentId !== null && ids.has(signals.currentId);
	const runs = signals.runs.filter((run) => ids.has(run.sessionId));
	const units = workUnits(runs);
	const count = (set: ReadonlySet<string>) => ordered.filter((member) => set.has(member.id)).length;
	const activeRuns = units.filter((unit) => unit.live).length;
	const { state, reason } = threadState(thread, signals, {
		waiting: count(signals.waiting),
		liveSessions: count(signals.live),
		activeRuns,
		needsYouRuns: units.filter((unit) => unit.needsYou).length,
		current,
	});
	return {
		id: thread.id,
		revision: thread.revision,
		title: threadTitle(
			thread,
			ordered.find((member) => `t_${member.id}` === thread.id),
		),
		state,
		reason,
		current,
		// Resume prefers the current member, then the most recently active one.
		sessionId: current && signals.currentId !== null ? signals.currentId : (ordered[0]?.id ?? ""),
		members: ordered,
		folders: [...new Set(ordered.map((member) => member.cwd))],
		activeRuns,
		completedRuns: units.filter((unit) => unit.completed).length,
		steps: goalSteps(runs),
	};
};
