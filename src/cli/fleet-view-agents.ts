// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { formatElapsed } from "../core/format-time.js";
import { GLYPH, SURFACE_GLYPH } from "../core/glyphs.js";
import { sessionSurfaceState, surfaceStateWords } from "../core/views/surface-state.js";
import { type LedgerSnapshot, readLedgerSnapshot } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { type LiveWaitingOn, liveSessionView } from "../lib/heartbeat/heartbeat.js";
import type { ViewOwner } from "../lib/panterm/view-owner.js";
import { followBoard } from "./fleet-view-collective.js";
import { sanitizeBounded } from "./fleet-view-model.js";

function isLiveRun(run: RunEnvelope): boolean {
	return run.status === "queued" || run.status === "running" || run.status === "stale";
}

function runElapsedMs(run: RunEnvelope, nowMs: number): number {
	const started = Date.parse(run.startedAt);
	if (!Number.isFinite(started)) return 0;
	const end = run.endedAt !== null ? Date.parse(run.endedAt) : nowMs;
	return Number.isFinite(end) ? Math.max(0, end - started) : 0;
}

function runTimestamp(run: RunEnvelope): number {
	const ts = Date.parse(run.endedAt ?? run.startedAt);
	return Number.isFinite(ts) ? ts : 0;
}

function completedGlyph(run: RunEnvelope): string {
	if (run.outcome === "succeeded" || (run.status === "completed" && !run.outcome)) return SURFACE_GLYPH.done;
	if (run.outcome === "canceled" || run.status === "interrupted") return GLYPH.cancelled;
	return SURFACE_GLYPH.failed;
}

function runningGlyph(run: RunEnvelope): string {
	if (run.status === "queued") return GLYPH.queued;
	if (run.status === "stale") return GLYPH.degraded;
	return SURFACE_GLYPH.working;
}

function matchingDecision(run: RunEnvelope, decisions: readonly LiveWaitingOn[]): LiveWaitingOn | undefined {
	return decisions.find((d) => d.requestedBy === run.id || (d.requestedBy === undefined && d.agentId === run.agentId));
}

function formatRunLine(glyph: string, run: RunEnvelope, statusText: string, nowMs: number): string {
	const elapsed = formatElapsed(runElapsedMs(run, nowMs));
	const task = run.task.trim();
	const parts = [`${glyph} ${run.agentId}`, statusText, elapsed, ...(task ? [task] : [])];
	return parts.join(` ${GLYPH.sep} `);
}

/** Read-only floating Agents board following the opening session's dispatched runs and live state. */
export function followAgentsBoard(owner: ViewOwner): Promise<number> {
	const { id } = owner;
	let ledger: LedgerSnapshot | null = null;
	let activity = "";
	let lastTick = -1;
	let rows: string[] = [];

	function pull(): boolean {
		const nowMs = Date.now();
		const nextLedger = readLedgerSnapshot(ledger);
		const live = liveSessionView(id)?.record.activity;
		const nextActivity = JSON.stringify(live ?? null);
		const sessionRuns = nextLedger.runs.filter((run) => run.sessionId === id);
		const hasLive = sessionRuns.some(isLiveRun);
		const tick = hasLive ? Math.floor(nowMs / 1000) : 0;
		if (ledger !== null && nextLedger === ledger && nextActivity === activity && tick === lastTick) {
			return false;
		}
		ledger = nextLedger;
		activity = nextActivity;
		lastTick = tick;

		const state = sessionSurfaceState(live?.state);
		const decisions = live?.decisions ?? (live?.waitingOn ? [live.waitingOn] : []);
		rows = [`Agents board ${GLYPH.sep} ${SURFACE_GLYPH[state]} ${live ? surfaceStateWords(state) : "connecting"}`];

		if (sessionRuns.length === 0) {
			for (const d of decisions) {
				rows.push(`${SURFACE_GLYPH.waiting} ${d.tool}: ${d.text || d.reason || d.target || "needs input"}`);
			}
			rows.push("No active agents or runs in this session");
			rows.push("/run <agent> <task> starts one");
			return true;
		}

		const needsInput: Array<{ run: RunEnvelope; decision: LiveWaitingOn }> = [];
		const running: RunEnvelope[] = [];
		const completed: RunEnvelope[] = [];
		const matchedDecisions = new Set<LiveWaitingOn>();

		for (const run of sessionRuns) {
			if (isLiveRun(run)) {
				const decision = matchingDecision(run, decisions);
				if (decision !== undefined) {
					matchedDecisions.add(decision);
					needsInput.push({ run, decision });
				} else {
					running.push(run);
				}
			} else {
				completed.push(run);
			}
		}
		completed.sort((a, b) => runTimestamp(b) - runTimestamp(a));
		const unmatchedDecisions = decisions.filter((d) => !matchedDecisions.has(d));

		if (needsInput.length > 0 || unmatchedDecisions.length > 0) {
			rows.push(`Needs input (${needsInput.length + unmatchedDecisions.length})`);
			for (const { run, decision } of needsInput) {
				const reason = decision.text || decision.reason || decision.target || "needs input";
				rows.push(formatRunLine(SURFACE_GLYPH.waiting, run, `${decision.tool}: ${reason}`, nowMs));
			}
			for (const d of unmatchedDecisions) {
				rows.push(`${SURFACE_GLYPH.waiting} ${d.tool}: ${d.text || d.reason || d.target || "needs input"}`);
			}
		}

		if (running.length > 0) {
			rows.push(`Running (${running.length})`);
			for (const run of running) {
				rows.push(formatRunLine(runningGlyph(run), run, run.status, nowMs));
			}
		}

		if (completed.length > 0) {
			rows.push(`Completed (${completed.length})`);
			for (const run of completed) {
				rows.push(formatRunLine(completedGlyph(run), run, run.outcome ?? run.status, nowMs));
			}
		}

		return true;
	}

	pull();
	return followBoard({
		owner,
		title: "Agents board",
		closeOnLeft: true,
		pull,
		render(width) {
			const limit = Math.max(1, (process.stdout.rows || 24) - 1);
			const tail = rows.length > limit ? `+${rows.length - limit} more ${GLYPH.sep} q to close` : "q to close";
			return [...rows.slice(0, limit), tail].map((line) => sanitizeBounded(line.replace(/\s+/gu, " "), width));
		},
	});
}
