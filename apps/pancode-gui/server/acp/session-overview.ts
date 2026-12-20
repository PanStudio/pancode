// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type RunLifecycle,
	reduceRunLifecycle,
	runLifecycleEvent,
	runLifecycleLive,
} from "../../contracts/fleet-events.js";
import type { SessionOverviewItem, SessionWorkerRun } from "../../contracts/session-overview.js";
import type { SessionSnapshot } from "../../contracts/sessions.js";

type WorkerSummary = { active: number; queued: number; complete: boolean; hosts: string[]; runs: SessionWorkerRun[] };
const NO_WORKERS: WorkerSummary = { active: 0, queued: 0, complete: true, hosts: [], runs: [] };
/** The overview names this many live runs; the counts above still cover every one. */
const LISTED_RUNS = 64;

/** Ended runs remembered so a straggling frame cannot bring one back as live. */
const ENDED_RUNS = 1024;

/** Live ownership outlives the bounded event feed; a quiet worker must not disappear when that feed rolls over. */
export class SessionWorkers {
	private readonly runs = new Map<string, { agentId: string | null; lifecycle: RunLifecycle; host: string | null }>();
	private readonly ended = new Map<string, RunLifecycle>();
	private complete = true;
	observe(fact: { type: string; payload: unknown }) {
		const event = runLifecycleEvent(fact.type, fact.payload);
		if (event === null || event.kind === "aborted" || event.kind === "settled") return;
		const payload = fact.payload as Record<string, unknown>;
		const previous = this.runs.get(event.runId);
		const lifecycle = reduceRunLifecycle(previous?.lifecycle ?? this.ended.get(event.runId), event);
		if (!runLifecycleLive(lifecycle)) {
			// An ended run leaves the live set and is remembered, so a straggling start or progress frame cannot list it again.
			this.runs.delete(event.runId);
			this.ended.delete(event.runId);
			this.ended.set(event.runId, lifecycle);
			const oldest = this.ended.keys().next();
			if (this.ended.size > ENDED_RUNS && !oldest.done) this.ended.delete(oldest.value);
			return;
		}
		if (!previous && this.runs.size >= 4096) {
			// Preserve every known live run and report a lower bound instead of evicting a quiet owner.
			this.complete = false;
			return;
		}
		this.runs.set(event.runId, {
			agentId: typeof payload.agentId === "string" ? payload.agentId.slice(0, 128) : (previous?.agentId ?? null),
			lifecycle,
			host: typeof payload.host === "string" && payload.host ? payload.host.slice(0, 256) : (previous?.host ?? null),
		});
	}
	get hasWork() {
		return this.runs.size > 0 || !this.complete;
	}
	summary(): WorkerSummary {
		let active = 0;
		let queued = 0;
		const hosts = new Set<string>();
		const listed: SessionWorkerRun[] = [];
		const waiting: SessionWorkerRun[] = [];
		for (const [runId, run] of this.runs) {
			const state = run.lifecycle.phase === "queued" ? "queued" : "active";
			if (state === "active") active++;
			else queued++;
			if (run.host && hosts.size < 128) hosts.add(run.host);
			const rows = state === "active" ? listed : waiting;
			if (rows.length < LISTED_RUNS) rows.push({ runId, agentId: run.agentId, state, host: run.host });
		}
		const runs = [...listed, ...waiting].slice(0, LISTED_RUNS);
		return { active, queued, complete: this.complete, hosts: [...hosts], runs };
	}
}

export function projectSessionOverview(
	snapshot: SessionSnapshot,
	questions = 0,
	questionAt?: string,
	workers: WorkerSummary = NO_WORKERS,
): SessionOverviewItem {
	const last = snapshot.turns.at(-1);
	const held = snapshot.state === "open" || snapshot.state === "starting";
	const pendingApprovals = held
		? snapshot.permissions.filter((item) => item.status === "pending" || item.status === "escalated").length
		: 0;
	const pendingQuestions = held ? questions : 0;
	const activeJobs = held
		? (snapshot.jobs?.filter((job) => job.running || job.turn || job.delivery?.state === "running").length ?? 0)
		: 0;
	let activity: SessionOverviewItem["activity"];
	if (snapshot.state === "closed" || snapshot.state === "failed" || snapshot.state === "unknown")
		activity = snapshot.state;
	else if (snapshot.state === "parked") activity = "parked";
	else if (pendingApprovals) activity = "approval";
	else if (pendingQuestions) activity = "question";
	else if (snapshot.state === "starting") activity = "starting";
	else if (snapshot.contextWork?.active) activity = "working";
	else if (last?.status === "running") activity = last.queued ? "queued" : "working";
	else if (workers.active || activeJobs) activity = "working";
	else if (workers.queued) activity = "queued";
	else if (!workers.complete) activity = "unknown";
	else if (last?.status === "failed") activity = "failed";
	else activity = "ready";
	let updatedAt: string | null = null;
	let latestTime = Number.NEGATIVE_INFINITY;
	for (const value of [
		last?.finishedAt,
		last?.startedAt,
		snapshot.contextWork?.active?.operation?.startedAt,
		snapshot.contextWork?.latest?.startedAt,
		questionAt,
		snapshot.fleet.at(-1)?.at,
	]) {
		if (typeof value !== "string") continue;
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed) && parsed > latestTime) {
			latestTime = parsed;
			updatedAt = value;
		}
	}
	return {
		id: snapshot.id,
		workspaceId: snapshot.workspaceId,
		revision: snapshot.revision,
		state: snapshot.state,
		activity,
		title: (
			snapshot.label?.trim() ||
			snapshot.turns.find((turn) => turn.prompt.trim())?.prompt.trim() ||
			"Untitled session"
		)
			.replace(/\s+/gu, " ")
			.slice(0, 512),
		model: snapshot.config?.options.find((option) => option.id === "model")?.currentValue ?? null,
		connection: snapshot.config?.connection ?? null,
		updatedAt,
		turnCount: snapshot.turns.length,
		currentTurnId: held && last?.status === "running" ? last.id : null,
		pendingApprovals,
		pendingQuestions,
		activeWorkers: held ? workers.active : 0,
		queuedWorkers: held ? workers.queued : 0,
		workersComplete: held ? workers.complete : true,
		activeJobs,
		hosts: held ? workers.hosts : [],
		runs: held ? workers.runs : [],
		recoveredOrphan: snapshot.recoveredOrphan,
		untouched:
			snapshot.state === "open" &&
			snapshot.turns.length === 0 &&
			snapshot.timeline.length === 0 &&
			!snapshot.contextWork?.active &&
			!snapshot.contextWork?.latest &&
			pendingApprovals === 0 &&
			pendingQuestions === 0 &&
			workers.active === 0 &&
			workers.queued === 0 &&
			workers.complete &&
			activeJobs === 0 &&
			!snapshot.recoveredOrphan,
	};
}
