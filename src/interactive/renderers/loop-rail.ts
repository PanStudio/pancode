// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * This session's scheduled loops as the footer reads them. Pure: every function takes the job records and a clock. The
 * Deck's LOOP row and the failing-loop alert pick the same primary loop through `selectPrimaryLoop`.
 */

import type { JobRecord } from "../../core/job-types.js";
import { jobPollFailure } from "../../core/job-types.js";
import { GLYPH } from "../theme/index.js";

const FINAL_COUNTDOWN_MS = 10_000;

/** A loop whose record failed to save or whose polls keep failing; the operator has something to look at. */
export function isLoopFailing(job: JobRecord): boolean {
	return job.persistenceError !== null || (job.state === "active" && jobPollFailure(job) !== null);
}

function loopPriority(job: JobRecord, now: number): number {
	if (job.persistenceError !== null) return 0;
	if (job.state === "active" && jobPollFailure(job) !== null) return 1;
	if (job.cancelRequested) return 2;
	if (
		job.active !== null ||
		job.delivery?.state === "running" ||
		(job.state === "active" && job.nextDueAt !== null && job.nextDueAt <= now)
	)
		return 3;
	if (job.state === "active") return 4;
	if (job.state === "paused") return 5;
	return 6;
}

/** Failed first, then stopping, firing, waiting, paused and settling; ties break on the next due time, then the id. */
export function compareLoopPriority(left: JobRecord, right: JobRecord, now: number): number {
	return (
		loopPriority(left, now) - loopPriority(right, now) ||
		(left.nextDueAt ?? Number.POSITIVE_INFINITY) - (right.nextDueAt ?? Number.POSITIVE_INFINITY) ||
		left.id.localeCompare(right.id)
	);
}

export function selectPrimaryLoop(
	jobs: readonly JobRecord[],
	now: number,
): { primary: JobRecord; othersCount: number; otherFailingCount: number } | null {
	if (jobs.length === 0) return null;
	const sorted = [...jobs].sort((a, b) => compareLoopPriority(a, b, now));
	const primary = sorted[0];
	if (primary === undefined) return null;
	return {
		primary,
		othersCount: sorted.length - 1,
		otherFailingCount: sorted.slice(1).filter(isLoopFailing).length,
	};
}

/** `3/20` for a bounded loop; `16 runs` (or `16` short) for one that runs until stopped. */
export function formatLoopCount(job: JobRecord, short = false): string {
	if (job.spec.count !== null) return `${job.settled}/${job.spec.count}`;
	return short ? String(job.settled) : `${job.settled} ${job.settled === 1 ? "run" : "runs"}`;
}

/** The job id on one line, at most ten cells. */
export function shortLoopId(id: string): string {
	const cleanId =
		id
			.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
			.trim()
			.split(" ")[0] ?? "";
	return cleanId.length <= 10 ? cleanId : cleanId.slice(0, 10);
}

/** Coarse 20% steps until the final ten seconds, then a 1 Hz countdown; a running poll counts its seconds. */
function loopTiming(job: JobRecord, now: number): string {
	if (job.persistenceError !== null || job.cancelRequested || job.state === "paused") return "static";
	const failing = job.state === "active" && jobPollFailure(job) !== null;
	if (!failing && job.active !== null) {
		const elapsedMs = now - (job.active.startedAt ?? job.active.scheduledAt);
		return `r${Math.floor(Math.max(0, elapsedMs) / 1000)}`;
	}
	if (job.nextDueAt === null || job.active !== null || job.delivery?.state === "running") return "static";
	const remMs = Math.max(0, job.nextDueAt - now);
	if (remMs === 0) return "due";
	if (remMs <= FINAL_COUNTDOWN_MS) return `s${Math.ceil(remMs / 1000)}`;
	return `c${Math.ceil(remMs / Math.max(5_000, Math.floor(Math.max(1, job.spec.intervalMs) / 5)))}`;
}

function exitLabel(job: JobRecord): string {
	const failure = jobPollFailure(job);
	if (failure === null) return "poll failed";
	return failure.exitCode === null ? "poll failed" : `exit ${failure.exitCode}`;
}

/** The ticker's view of the primary loop: it changes only when what the footer says about it would. */
export function loopRailTickerKey(jobs: readonly JobRecord[], now: number): string {
	const selected = selectPrimaryLoop(jobs, now);
	if (selected === null) return "";
	const { primary, othersCount, otherFailingCount } = selected;
	const failure = primary.state === "active" ? jobPollFailure(primary) : null;
	return [
		primary.id,
		primary.state,
		primary.settled,
		primary.spec.count ?? "-",
		failure === null ? "-" : (failure.exitCode ?? "x"),
		primary.persistenceError !== null ? 1 : 0,
		primary.cancelRequested ? 1 : 0,
		primary.delivery?.state ?? "-",
		othersCount,
		otherFailingCount,
		loopTiming(primary, now),
	].join(":");
}

/** The alert a failing loop raises. */
export function displacedLoopAlertText(jobs: readonly JobRecord[], now: number): string | null {
	const selected = selectPrimaryLoop(jobs, now);
	if (selected === null || !isLoopFailing(selected.primary)) return null;
	const { primary, otherFailingCount } = selected;
	const id = shortLoopId(primary.id);
	const count = formatLoopCount(primary);
	const otherFail = otherFailingCount > 0 ? ` +${otherFailingCount} failing` : "";
	if (primary.persistenceError !== null) return `Loop ${id} not saved (${count})${otherFail} ${GLYPH.sep} /loop status`;
	return `Loop ${id} failing (${exitLabel(primary)} ${GLYPH.sep} ${count})${otherFail} ${GLYPH.sep} /loop status`;
}
