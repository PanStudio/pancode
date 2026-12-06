// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Loop Rail V1: the one live home of this session's scheduled loops, a rail-locked cadence chip on the right of the
 * composer's bottom rail. Pure: every function reads the job records and a clock and paints nothing it does not return.
 * The Deck's LOOP row and the displaced-loop alert pick the same primary loop through `selectPrimaryLoop`.
 */

import { formatElapsed } from "../../core/format-time.js";
import type { JobRecord } from "../../core/job-types.js";
import { jobPollFailure } from "../../core/job-types.js";
import { asciiOnly } from "../../core/terminal-preferences.js";
import { truncateToWidth, visibleWidth } from "../../engine/tui.js";
import { tuiMotionAllowed } from "../motion.js";
import { GLYPH, type PancodeTheme, type PancodeToken, pancodeTheme } from "../theme/index.js";

const TRACK_CELLS = 5;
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

interface LoopCadence {
	bucket: string;
	label: string;
	shortLabel: string;
	progress: number;
}

type LoopRailState =
	| { kind: "unsaved" | "failing" | "stopping" | "paused" }
	| { kind: "delivery"; label: string }
	| { kind: "running"; elapsedMs: number }
	| { kind: "due" }
	| { kind: "waiting"; cadence: LoopCadence | null };

function loopRunning(job: JobRecord): boolean {
	return job.active !== null;
}

/** Coarse 20% steps until the final ten seconds, then a 1 Hz countdown; null when nothing is scheduled. */
function loopCadence(job: JobRecord, now: number): LoopCadence | null {
	const dueAt = job.nextDueAt;
	if (dueAt === null || loopRunning(job) || job.delivery?.state === "running") return null;
	const remMs = Math.max(0, dueAt - now);
	const intervalMs = Math.max(1, job.spec.intervalMs);
	if (remMs === 0) return { bucket: "due", label: "due now", shortLabel: "due", progress: 1 };
	if (remMs <= FINAL_COUNTDOWN_MS) {
		const sec = Math.max(1, Math.ceil(remMs / 1000));
		return {
			bucket: `s${sec}`,
			label: `in ${sec}s`,
			shortLabel: `${sec}s`,
			progress: Math.min(1, Math.max(0, 1 - remMs / intervalMs)),
		};
	}
	const stepMs = Math.max(5_000, Math.floor(intervalMs / 5));
	const bucketIdx = Math.max(1, Math.ceil(remMs / stepMs));
	const quantizedMs = Math.min(intervalMs, bucketIdx * stepMs);
	const displayMs = Math.max(10_000, Math.round(quantizedMs / 5_000) * 5_000);
	const progress = Math.min(1, Math.max(0, 1 - quantizedMs / intervalMs));
	const label = `~${formatElapsed(displayMs)}`;
	return { bucket: `c${bucketIdx}`, label, shortLabel: label, progress };
}

function loopRailState(job: JobRecord, now: number): LoopRailState {
	if (job.persistenceError !== null) return { kind: "unsaved" };
	if (job.state === "active" && jobPollFailure(job) !== null) return { kind: "failing" };
	if (job.cancelRequested) return { kind: "stopping" };
	if (job.state === "paused") return { kind: "paused" };
	const delivery = job.delivery?.state;
	if (delivery === "running" || delivery === "pending") {
		const what = job.delivery?.kind === "main_turn" ? "analysis" : "notice";
		return { kind: "delivery", label: `${what} ${delivery === "running" ? "running" : "waiting"}` };
	}
	if (job.active !== null) {
		const startedAt = job.active.startedAt ?? job.active.scheduledAt;
		return { kind: "running", elapsedMs: Math.max(0, now - startedAt) };
	}
	const cadence = loopCadence(job, now);
	if (cadence?.bucket === "due") return { kind: "due" };
	return { kind: "waiting", cadence };
}

function exitLabel(job: JobRecord): string {
	const failure = jobPollFailure(job);
	if (failure === null) return "poll failed";
	return failure.exitCode === null ? "poll failed" : `exit ${failure.exitCode}`;
}

/** The ticker's view of the rail: it changes only when the painted chip would. */
export function loopRailTickerKey(jobs: readonly JobRecord[], now: number): string {
	const selected = selectPrimaryLoop(jobs, now);
	if (selected === null) return "";
	const { primary, othersCount, otherFailingCount } = selected;
	const state = loopRailState(primary, now);
	const timing =
		state.kind === "due"
			? "due"
			: state.kind === "running"
				? `r${Math.floor(state.elapsedMs / 1000)}`
				: state.kind === "waiting" || state.kind === "failing"
					? (loopCadence(primary, now)?.bucket ?? "static")
					: "static";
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
		timing,
	].join(":");
}

type LoopWidthClass = "W1" | "W2" | "W3" | "W4";

function widthClass(width: number): LoopWidthClass {
	if (width >= 96) return "W4";
	if (width >= 72) return "W3";
	if (width >= 44) return "W2";
	return "W1";
}

export function loopRailCacheKey(
	jobs: readonly JobRecord[],
	now: number,
	width: number,
	motionAllowed: boolean,
): string {
	if (jobs.length === 0) return "";
	return `${widthClass(width)}|${motionAllowed ? 1 : 0}|${loopRailTickerKey(jobs, now)}`;
}

/** Changes once per start or due crossing of the primary loop, so the rail sweeps once per fire. */
export function loopFireBoundaryToken(jobs: readonly JobRecord[], now: number): string | null {
	const selected = selectPrimaryLoop(jobs, now);
	if (selected === null) return null;
	const { primary } = selected;
	if (primary.active !== null) return `${primary.id}:${primary.starts}:run`;
	if (
		primary.state === "active" &&
		primary.delivery?.state !== "running" &&
		primary.nextDueAt !== null &&
		primary.nextDueAt <= now
	)
		return `${primary.id}:${primary.starts}:due`;
	return null;
}

function cadenceTrack(theme: PancodeTheme, state: LoopRailState): string {
	if (state.kind === "running") {
		return theme.fg(
			"meterFill",
			`${GLYPH.meterFull}${GLYPH.meterHalf}${GLYPH.meterFull}${GLYPH.meterFull}${GLYPH.meterHalf}`,
		);
	}
	const progress = state.kind === "due" ? 1 : state.kind === "waiting" ? (state.cadence?.progress ?? 0) : 0;
	const units = Math.min(TRACK_CELLS, Math.max(0, progress * TRACK_CELLS));
	const full = Math.floor(units);
	const half = full < TRACK_CELLS && units - full >= 0.35 ? 1 : 0;
	const empty = Math.max(0, TRACK_CELLS - full - half);
	return (
		theme.fg("meterFill", `${GLYPH.meterFull.repeat(full)}${GLYPH.meterHalf.repeat(half)}`) +
		theme.fg("meterFree", GLYPH.innerDivider.repeat(empty))
	);
}

function warningWord(kind: "unsaved" | "failing" | "stopping" | "paused", short: boolean): string {
	if (kind === "unsaved") return short ? "unsaved" : "not saved";
	if (kind === "failing") return short ? "fail" : "failing";
	if (kind === "stopping") return short ? "stop" : "stopping";
	return short ? "pause" : "paused";
}

function isWarningState(
	state: LoopRailState,
): state is Extract<LoopRailState, { kind: "unsaved" | "failing" | "stopping" | "paused" }> {
	return state.kind === "unsaved" || state.kind === "failing" || state.kind === "stopping" || state.kind === "paused";
}

/** One piece of the chip: its text and the token it paints in; `raw` pieces arrive painted. */
interface ChipPart {
	text: string;
	token: PancodeToken;
	raw?: boolean;
}

function plainChip(
	job: JobRecord,
	state: LoopRailState,
	composerWidth: number,
	maxRoom: number,
	others: number,
	otherFailing: number,
): string {
	const sep = ` ${GLYPH.sep} `;
	const id = shortLoopId(job.id);
	if (composerWidth < 44) {
		const short = formatLoopCount(job, true);
		const body = isWarningState(state)
			? `${GLYPH.warn} ${id} ${warningWord(state.kind, true)}`
			: state.kind === "running"
				? `${short} run`
				: state.kind === "due"
					? `${short} due`
					: state.kind === "delivery"
						? `${short} ${state.label}`
						: state.cadence !== null
							? `${short}${sep}${state.cadence.shortLabel}`
							: short;
		return `[${body}]`;
	}
	const count = formatLoopCount(job);
	const body = isWarningState(state)
		? state.kind === "failing"
			? `${GLYPH.warn} Loop ${id} failing${sep}${exitLabel(job)}`
			: `${GLYPH.warn} Loop ${id} ${warningWord(state.kind, false)}${sep}${count}`
		: state.kind === "running"
			? `Loop running${sep}${count}${sep}${formatElapsed(state.elapsedMs)}`
			: state.kind === "due"
				? `Loop${sep}${count}${sep}due now`
				: state.kind === "delivery"
					? `Loop ${state.label}${sep}${count}`
					: state.cadence !== null
						? `Loop${sep}${count}${sep}${state.cadence.label}`
						: `Loop${sep}${count}`;
	const multi = others > 0 ? `${sep}+${others}${otherFailing > 0 ? ` (${otherFailing}!)` : ""}` : "";
	const withMulti = `[${body}${multi}]`;
	return visibleWidth(withMulti) <= maxRoom || multi === "" ? withMulti : `[${body}]`;
}

function chipParts(
	job: JobRecord,
	state: LoopRailState,
	cls: LoopWidthClass,
	theme: PancodeTheme,
	now: number,
	others: number,
	otherFailing: number,
): ChipPart[] {
	const id = shortLoopId(job.id);
	const count = formatLoopCount(job);
	const short = formatLoopCount(job, true);
	const lead = (text: string): ChipPart => ({ text, token: "annotation" });
	const value = (text: string): ChipPart => ({ text, token: "fieldValue" });
	const counter = (text: string): ChipPart => ({ text, token: "counter" });
	const warn = (text: string): ChipPart => ({ text, token: "warning" });
	const wideMulti = (): ChipPart[] =>
		others > 0
			? [
					{
						text: `+${others} ${others === 1 ? "loop" : "loops"}${otherFailing > 0 ? ` (${otherFailing} other failing)` : ""}`,
						token: otherFailing > 0 ? "warning" : "annotation",
					},
				]
			: [];
	const midMulti = (): ChipPart[] =>
		others > 0
			? [
					{ text: `+${others}`, token: "annotation" },
					...(otherFailing > 0 ? [{ text: `${otherFailing}!`, token: "warning" as const }] : []),
				]
			: [];
	const cadence = state.kind === "waiting" ? state.cadence : null;

	if (cls === "W1") {
		if (isWarningState(state)) return [warn(`${GLYPH.warn} ${id} ${warningWord(state.kind, true)}`)];
		if (state.kind === "running") return [lead(`${GLYPH.loop} ${short} run`)];
		if (state.kind === "due") return [lead(`${GLYPH.loop} ${short} due`)];
		if (state.kind === "delivery") return [lead(`${GLYPH.loop} ${short}`), value(state.label)];
		return cadence !== null
			? [lead(`${GLYPH.loop} ${short}`), counter(cadence.shortLabel)]
			: [lead(`${GLYPH.loop} ${short}`)];
	}
	if (cls === "W2") {
		if (state.kind === "failing") return [warn(`${GLYPH.warn} ${id} fail`), counter(short), ...midMulti()];
		if (isWarningState(state)) return [warn(`${GLYPH.warn} ${id} ${warningWord(state.kind, true)}`), counter(short)];
		if (state.kind === "running")
			return [lead(`${GLYPH.loop} ${count} running`), counter(formatElapsed(state.elapsedMs)), ...midMulti()];
		if (state.kind === "due") return [lead(`${GLYPH.loop} ${count}`), value("due now"), ...midMulti()];
		if (state.kind === "delivery") return [lead(`${GLYPH.loop} ${count}`), value(state.label), ...midMulti()];
		return [lead(`${GLYPH.loop} ${count}`), ...(cadence !== null ? [counter(cadence.label)] : []), ...midMulti()];
	}
	const wide = cls === "W4";
	const multi = wide ? wideMulti : midMulti;
	const withTrack = (text: string): ChipPart[] =>
		wide
			? [{ text: `${theme.fg("annotation", text)} ${cadenceTrack(theme, state)}`, token: "annotation", raw: true }]
			: [lead(text)];
	if (state.kind === "failing") {
		const cadenceLabel = wide ? (loopCadence(job, now)?.label ?? null) : null;
		return [
			warn(`${GLYPH.warn} Loop ${id} failing`),
			warn(exitLabel(job)),
			...(cadenceLabel !== null ? [counter(cadenceLabel)] : []),
			counter(count),
			...multi(),
		];
	}
	if (isWarningState(state))
		return [warn(`${GLYPH.warn} Loop ${id} ${warningWord(state.kind, false)}`), counter(count), ...multi()];
	if (state.kind === "delivery") return [lead(`${GLYPH.loop} Loop ${state.label}`), counter(count), ...multi()];
	if (state.kind === "running")
		return [
			...withTrack(`${GLYPH.loop} Loop running`),
			counter(count),
			counter(formatElapsed(state.elapsedMs)),
			...multi(),
		];
	if (state.kind === "due") return [...withTrack(`${GLYPH.loop} Loop`), counter(count), value("due now"), ...multi()];
	return [
		...withTrack(`${GLYPH.loop} Loop`),
		counter(count),
		...(cadence !== null ? [counter(cadence.label)] : []),
		...multi(),
	];
}

/**
 * The bottom rail's loop chip, fitted to `maxRoom`. Motion off or ASCII terminals get a bracketed plain form with no
 * cadence track; otherwise the width class of the composer picks how much of the chip stays.
 */
export function renderLoopRailChip(
	jobs: readonly JobRecord[],
	composerWidth: number,
	maxRoom: number,
	now: number,
	options?: { theme?: PancodeTheme; motionAllowed?: boolean },
): { text: string; tone: "normal" | "warning" } | null {
	if (jobs.length === 0 || maxRoom < 4) return null;
	const selected = selectPrimaryLoop(jobs, now);
	if (selected === null) return null;
	const theme = options?.theme ?? pancodeTheme();
	const motionAllowed = options?.motionAllowed ?? tuiMotionAllowed();
	const { primary, othersCount, otherFailingCount } = selected;
	const state = loopRailState(primary, now);
	const tone = isWarningState(state) ? "warning" : "normal";
	const room = Math.max(1, maxRoom);
	if (!motionAllowed || asciiOnly()) {
		const plain = plainChip(primary, state, composerWidth, room, othersCount, otherFailingCount);
		const painted = theme.fg(tone === "warning" ? "warning" : "annotation", plain);
		return { text: truncateToWidth(painted, room, GLYPH.ellipsis, false), tone };
	}
	const parts = chipParts(primary, state, widthClass(composerWidth), theme, now, othersCount, otherFailingCount);
	const sep = theme.fg("separator", ` ${GLYPH.sep} `);
	const painted = parts.map((part) => (part.raw === true ? part.text : theme.fg(part.token, part.text))).join(sep);
	return { text: truncateToWidth(painted, room, GLYPH.ellipsis, false), tone };
}

/** The alert a failing loop raises while a modal surface owns the bottom rail and hides the chip. */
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
