// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * Chronological `feed.jsonl` stream and full-panel takeover rendering for the
 * in-process Agents panel, reusing the incremental feed fold and formatting
 * helpers moved out of the workers dock (`src/domains/dispatch/run-feed-fold.ts`).
 */

import { formatElapsed } from "../core/format-time.js";
import {
	createRunFoldCache,
	type FleetRunContext,
	formatStreamCallText,
	formatStreamOffset,
	type RunFold,
	type RunFoldCache,
	readFleetRunContext,
	type StreamRow,
	successorRunFromLedger,
} from "../domains/dispatch/index.js";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "../engine/tui.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { redactSecretString } from "../lib/secrets/redaction.js";
import type { DispatchBoardRow, RunEvidencePresentation } from "./dispatch-row-model.js";
import { dispatchStatusPresentation, isTerminalStatus, SEP } from "./dispatch-row-model.js";
import { dispatchCardBody } from "./dispatch-worker-card.js";
import type { PancodeTheme } from "./theme/index.js";
import { animationStep, GLYPH } from "./theme/index.js";

/** State for an active single-run takeover inside the Agents panel. */
export interface DispatchTakeoverState {
	runId: string;
	/** First body row on screen, or null to follow the newest row of a live run. */
	scrollTop: number | null;
	/** Advance to a retry or next fleet step automatically when this run finishes. */
	followSuccessor: boolean;
	/** `[t]` toggles full task expansion inside the takeover header facts. */
	taskExpanded: boolean;
	/** First row of the stream section on the previous frame, to keep scroll stable across `[t]`. */
	streamStart: number;
	/** Updated on every render for scroll bounds. */
	streamLength: number;
	bodyHeight: number;
	live: boolean;
}

export type DispatchTakeoverScroll = number | "pageUp" | "pageDown" | "top" | "bottom";

function createDispatchTakeoverState(runId: string, live: boolean, followSuccessor: boolean): DispatchTakeoverState {
	return {
		runId,
		scrollTop: live ? null : 0,
		followSuccessor,
		taskExpanded: false,
		streamStart: -1,
		streamLength: 0,
		bodyHeight: 1,
		live,
	};
}

/** Scroll the takeover body; reaching the newest row of a live run resumes live tail-follow. */
function scrollDispatchTakeover(view: DispatchTakeoverState, action: DispatchTakeoverScroll): void {
	const maxTop = Math.max(0, view.streamLength - view.bodyHeight);
	if (action === "top") {
		view.scrollTop = 0;
		return;
	}
	if (action === "bottom") {
		view.scrollTop = view.live ? null : maxTop;
		return;
	}
	const half = Math.max(1, Math.floor(view.bodyHeight / 2));
	const delta = action === "pageUp" ? -half : action === "pageDown" ? half : action;
	const next = Math.max(0, Math.min(maxTop, (view.scrollTop ?? maxTop) + delta));
	view.scrollTop = next >= maxTop && view.live ? null : next;
}

/** Compact fingerprint so memoized Agents renders repaint whenever `feed.jsonl` advances. */
function feedFoldVersion(fold: RunFold): string {
	const last = fold.rows[fold.rows.length - 1];
	const tail =
		last === undefined
			? ""
			: `${last.kind}:${last.pending === true ? "p" : ""}:${last.outcome ?? ""}:${last.text.length}:${last.durationMs ?? ""}`;
	return `${fold.present ? 1 : 0}|${fold.truncated ? 1 : 0}|${fold.droppedRows}|${fold.phase}|${fold.rows.length}|${tail}|${fold.terminal?.outcome ?? ""}`;
}

function clean(text: string): string {
	return sanitizeCallTargetText(redactSecretString(text));
}

function cut(text: string, width: number): string {
	if (width <= 0) return "";
	return truncateToWidth(text, width, GLYPH.ellipsis, false);
}

function wrapPrefixed(prefix: string, text: string, width: number, indent: number): string[] {
	const room = Math.max(1, width - indent);
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		const wrapped = paragraph.trim().length === 0 ? [""] : wrapTextWithAnsi(paragraph, room);
		for (const line of wrapped) lines.push(line);
	}
	while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines.map((line, index) => `${index === 0 ? prefix : " ".repeat(indent)}${line}`);
}

function outcomeMark(theme: PancodeTheme, row: StreamRow): string {
	const took = row.durationMs === undefined ? "" : ` ${formatElapsed(row.durationMs)}`;
	if (row.pending) return theme.fg("info", ` ${GLYPH.ellipsis}`);
	if (row.outcome === "error") return theme.fg("error", ` ${GLYPH.error} failed${took}`);
	if (row.outcome === "blocked") return theme.fg("warning", ` ${GLYPH.cancelled} blocked${took}`);
	if (row.outcome === "ok") return `${theme.fg("success", ` ${GLYPH.ok}`)}${theme.fg("toolMetadata", took)}`;
	return theme.fg("toolMetadata", took);
}

function renderStreamRow(theme: PancodeTheme, row: StreamRow, startedAtMs: number, width: number): string[] {
	const at = Date.parse(row.at);
	const offset = theme.fg("toolMetadata", formatStreamOffset(Number.isFinite(at) ? at - startedAtMs : 0).padStart(6));
	const prefixWidth = 9;
	const room = Math.max(1, width - prefixWidth);
	const lead = (glyph: string): string => `${offset} ${glyph} `;
	switch (row.kind) {
		case "tool": {
			const mark = outcomeMark(theme, row);
			const call = cut(formatStreamCallText(row), Math.max(1, room - visibleWidth(mark)));
			const lines = [
				`${lead(theme.fg("toolMetadata", GLYPH.phaseTool))}${theme.fg(row.pending ? "info" : "toolTarget", call)}${mark}`,
			];
			if (row.reason !== undefined && row.outcome !== "ok") {
				const why = wrapPrefixed(" ".repeat(prefixWidth), clean(row.reason), width, prefixWidth);
				if (why.length > 2) why[1] = cut(`${why[1]}${GLYPH.ellipsis}`, width);
				lines.push(...why.slice(0, 2).map((line) => theme.fg("warning", line)));
			}
			return lines;
		}
		case "text": {
			const prose = row.text
				.split("\n")
				.map((line) => clean(line))
				.join("\n");
			return wrapPrefixed(lead(theme.fg("assistantProse", GLYPH.agent)), prose, width, prefixWidth).map((line, index) =>
				index === 0 ? line : theme.fg("assistantProse", line),
			);
		}
		case "thinking":
			return [`${lead(theme.fg("toolMetadata", GLYPH.phaseThinking))}${theme.fg("annotation", "thinking")}`];
		case "approval": {
			const what = [row.tool, row.text].filter((part) => part !== undefined && part.length > 0).join(" ");
			return wrapPrefixed(
				lead(theme.fg("warning", GLYPH.phaseBlocked)),
				theme.fg("warning", `approval asked ${GLYPH.sep} ${clean(what)}`),
				width,
				prefixWidth,
			);
		}
		case "decision": {
			const approved = row.outcome === "ok";
			const words = `${approved ? "approved" : clean(row.text || "denied")} ${clean(row.tool ?? "")}`.trim();
			const reason = row.reason === undefined ? "" : `: ${clean(row.reason)}`;
			const token = approved ? "success" : "warning";
			return wrapPrefixed(
				lead(theme.fg(token, approved ? GLYPH.ok : GLYPH.cancelled)),
				theme.fg(token, `${words}${reason}`),
				width,
				prefixWidth,
			);
		}
		case "error": {
			const reason = row.reason === undefined ? "" : `: ${clean(row.reason)}`;
			return wrapPrefixed(
				lead(theme.fg("error", GLYPH.error)),
				theme.fg("error", `${clean(row.text)}${reason}`),
				width,
				prefixWidth,
			);
		}
		default:
			return wrapPrefixed(
				lead(theme.fg("toolMetadata", GLYPH.dot)),
				theme.fg("toolMetadata", clean(row.text)),
				width,
				prefixWidth,
			);
	}
}

function sectionRule(theme: PancodeTheme, title: string, width: number): string {
	const fill = Math.max(0, width - visibleWidth(title) - 3);
	return cut(` ${theme.fg("annotation", title)} ${theme.fg("divider", GLYPH.rule.repeat(fill))}`, width);
}

/** Chronological `feed.jsonl` stream rows, formatted for the Agents panel. */
function renderFeedStreamLines(
	theme: PancodeTheme,
	fold: RunFold,
	startedAtMs: number,
	width: number,
	options: { live: boolean } = { live: true },
): string[] {
	const lines: string[] = [];
	if (!fold.present) {
		lines.push(
			cut(` ${theme.fg("annotation", "no display feed for this run (fleet.history.journal may be off)")}`, width),
		);
		return lines;
	}
	if (fold.droppedRows > 0 || fold.truncated) {
		lines.push(cut(theme.fg("toolMetadata", `   ${GLYPH.ellipsis} earlier events are not shown`), width));
	}
	for (const row of fold.rows) {
		lines.push(...renderStreamRow(theme, row, startedAtMs, width));
	}
	if (fold.rows.length === 0) {
		lines.push(
			cut(` ${theme.fg("annotation", options.live ? "started; no events yet" : "no events recorded in feed")}`, width),
		);
	}
	return lines.map((line) => cut(line, width));
}

export interface RenderDispatchTakeoverInput {
	theme: PancodeTheme;
	row: DispatchBoardRow | null;
	fold: RunFold;
	fleet: FleetRunContext | null;
	evidence: RunEvidencePresentation | undefined;
	view: DispatchTakeoverState;
	width: number;
	budget: number;
	nowMs: number;
}

/** Full-panel single-run takeover view: pinned run header + scrollable facts and chronological feed stream. */
export function renderDispatchTakeoverView(input: RenderDispatchTakeoverInput): string[] {
	const { theme, row, fold, fleet, evidence, view, nowMs } = input;
	const columns = Math.max(1, input.width);
	const rule = theme.fg("divider", GLYPH.rule.repeat(columns));
	const bodyHeight = Math.max(1, input.budget - 2);

	if (row === null) {
		const header = cut(
			` ${theme.fg("keyboardHint", "[Esc]")} ${theme.fg("annotation", "back")}${SEP}${theme.fg("toolMetadata", `run ${clean(view.runId)}`)}`,
			columns,
		);
		const waiting = [
			cut(` ${theme.fg("annotation", `waiting for run ${clean(view.runId)} to appear${GLYPH.ellipsis}`)}`, columns),
		];
		view.live = true;
		view.streamLength = waiting.length;
		view.bodyHeight = bodyHeight;
		return [header, rule, ...waiting];
	}

	const live = !isTerminalStatus(row.status);
	const status = dispatchStatusPresentation(row.status, {
		...(row.status === "running" ? { tick: animationStep(nowMs) } : {}),
	});
	const elapsed = row.telemetry?.activity.elapsed.display ?? formatElapsed(row.elapsedMs);
	const headerParts = [
		`${theme.fg("keyboardHint", "[Esc]")} ${theme.fg("annotation", "back")}`,
		`${theme.fg(status.token, `${status.glyph} ${status.label}`)} ${theme.fg("workerIdentity", clean(row.agentId))}`,
		theme.fg("toolMetadata", elapsed),
		...(view.followSuccessor && live ? [theme.fg("info", "following")] : []),
		...(live && view.scrollTop === null ? [theme.fg("success", "live")] : []),
	];
	const header = cut(` ${headerParts.join(SEP)}`, columns);

	const bodyLines: string[] = [];
	if (fleet !== null) {
		const progress =
			fleet.plannedSteps > 0 ? ` ${GLYPH.sep} ${fleet.settledSteps}/${fleet.plannedSteps} steps settled` : "";
		bodyLines.push(
			cut(
				` ${theme.fg("annotation", "fleet")}  ${theme.fg("toolMetadata", `${clean(fleet.name)}${progress}${fleet.running && view.followSuccessor ? ` ${GLYPH.sep} following` : ""}`)}`,
				columns,
			),
		);
	}
	const cardLines = dispatchCardBody(row, Math.max(1, columns - 1), evidence, {
		expanded: view.taskExpanded,
		detailKey: "t",
	});
	for (const line of cardLines) bodyLines.push(cut(` ${line}`, columns));

	bodyLines.push(sectionRule(theme, "stream", columns));
	const streamStart = bodyLines.length;
	const startedAtMs = row.startedAtMs ?? Math.max(0, nowMs - row.elapsedMs);
	bodyLines.push(...renderFeedStreamLines(theme, fold, startedAtMs, columns, { live }));

	if (!live && fleet?.running === true && view.followSuccessor) {
		bodyLines.push(
			cut(` ${theme.fg("info", `${GLYPH.phaseWaiting} waiting for the fleet's next step${GLYPH.ellipsis}`)}`, columns),
		);
	}

	// Keep the stream anchored when `[t]` expands or folds the task above it.
	if (view.scrollTop !== null && view.streamStart >= 0 && streamStart !== view.streamStart) {
		view.scrollTop =
			view.streamStart < view.scrollTop + view.bodyHeight
				? view.scrollTop + (streamStart - view.streamStart)
				: Math.min(view.scrollTop, streamStart);
	}
	view.streamStart = streamStart;
	view.live = live;
	view.streamLength = bodyLines.length;
	view.bodyHeight = bodyHeight;

	const maxTop = Math.max(0, bodyLines.length - bodyHeight);
	if (view.scrollTop !== null) view.scrollTop = Math.max(0, Math.min(view.scrollTop, maxTop));
	const top = view.scrollTop ?? maxTop;
	const visible = bodyLines.slice(top, top + bodyHeight);
	const below = bodyLines.length - (top + bodyHeight);
	if (below > 0 && visible.length > 0) {
		visible[visible.length - 1] = cut(
			` ${theme.fg("annotation", `${GLYPH.ellipsis} ${below + 1} more rows (${GLYPH.down} or G for live tail)`)}`,
			columns,
		);
	}
	return [header, rule, ...visible];
}

export interface DispatchTakeoverControllerOptions {
	stateDir?: string;
	foldCache?: RunFoldCache;
	findSuccessor?: (runId: string) => string | null;
	readFleetContext?: (rootId: string) => FleetRunContext | null;
}

export interface DispatchTakeoverController {
	active(): boolean;
	state(): DispatchTakeoverState | null;
	canOpen(row: DispatchBoardRow | null): boolean;
	open(row: DispatchBoardRow | null): boolean;
	close(): string | null;
	reset(): void;
	scroll(action: DispatchTakeoverScroll): void;
	toggleTask(): void;
	poll(rows: ReadonlyArray<DispatchBoardRow>): { changed: boolean; followedRunId: string | null };
	fold(runId: string): RunFold;
	fleetContext(row: DispatchBoardRow | null): FleetRunContext | null;
	version(runId: string | null): string;
}

function findInMemorySuccessor(rows: ReadonlyArray<DispatchBoardRow>, current: DispatchBoardRow): string | null {
	const assignmentId = current.assignmentId;
	if (assignmentId === undefined) return null;
	const currentStart = current.startedAtMs ?? 0;
	const currentAttempt = current.attempt ?? 0;
	const candidates = rows.filter((entry) => {
		if (entry.runId === current.runId || entry.plan !== undefined || entry.peer !== undefined) return false;
		if (entry.assignmentId !== assignmentId) return false;
		if (current.assignmentScope === "fleet") return (entry.startedAtMs ?? 0) >= currentStart;
		return (entry.attempt ?? 0) > currentAttempt || (entry.startedAtMs ?? 0) > currentStart;
	});
	if (candidates.length === 0) return null;
	const live = candidates.filter((entry) => !isTerminalStatus(entry.status));
	const pool = live.length > 0 ? live : candidates;
	pool.sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0) || (b.attempt ?? 0) - (a.attempt ?? 0));
	return pool[0]?.runId ?? null;
}

/** Manages takeover state, incremental `feed.jsonl` folding, and retry/fleet successor follow for the Agents panel. */
export function createDispatchTakeoverController(
	options: DispatchTakeoverControllerOptions = {},
): DispatchTakeoverController {
	let cache: RunFoldCache | null = options.foldCache ?? null;
	let current: DispatchTakeoverState | null = null;
	let lastVersion = "";

	const ensureCache = (): RunFoldCache => {
		cache ??= createRunFoldCache(options.stateDir);
		return cache;
	};

	const findSuccessor = (rows: ReadonlyArray<DispatchBoardRow>, runId: string): string | null => {
		const row = rows.find((entry) => entry.runId === runId);
		if (row !== undefined) {
			const inMemory = findInMemorySuccessor(rows, row);
			if (inMemory !== null) return inMemory;
		}
		if (options.findSuccessor !== undefined) return options.findSuccessor(runId);
		return options.stateDir !== undefined ? successorRunFromLedger(runId, options.stateDir) : null;
	};

	const feedWired = options.stateDir !== undefined || options.foldCache !== undefined;

	return {
		active: () => current !== null,
		state: () => current,
		canOpen: (row) =>
			feedWired && row !== null && row.plan === undefined && row.peer === undefined && row.council === undefined,
		open(row): boolean {
			if (row === null || row.plan !== undefined || row.peer !== undefined || row.council !== undefined) return false;
			const live = !isTerminalStatus(row.status);
			current = createDispatchTakeoverState(row.runId, live, live);
			const folded = ensureCache().fold(row.runId);
			lastVersion = feedFoldVersion(folded);
			return true;
		},
		close(): string | null {
			const runId = current?.runId ?? null;
			current = null;
			lastVersion = "";
			return runId;
		},
		reset(): void {
			current = null;
			lastVersion = "";
		},
		scroll(action): void {
			if (current === null) return;
			scrollDispatchTakeover(current, action);
		},
		toggleTask(): void {
			if (current === null) return;
			current.taskExpanded = !current.taskExpanded;
		},
		poll(rows): { changed: boolean; followedRunId: string | null } {
			if (cache !== null) {
				const keep = new Set(rows.map((row) => row.runId));
				if (current !== null) keep.add(current.runId);
				cache.retain(keep);
			}
			if (current === null) return { changed: false, followedRunId: null };
			const folded = ensureCache().fold(current.runId);
			const nextVersion = feedFoldVersion(folded);
			const changed = nextVersion !== lastVersion;
			lastVersion = nextVersion;

			const row = rows.find((entry) => entry.runId === current?.runId);
			const finished = row !== undefined ? isTerminalStatus(row.status) : folded.phase === "settled";
			if (finished && current.followSuccessor) {
				const successor = findSuccessor(rows, current.runId);
				if (successor !== null && successor !== current.runId) {
					const nextRow = rows.find((entry) => entry.runId === successor);
					const nextLive = nextRow === undefined ? true : !isTerminalStatus(nextRow.status);
					current = createDispatchTakeoverState(successor, nextLive, true);
					lastVersion = feedFoldVersion(ensureCache().fold(successor));
					return { changed: true, followedRunId: successor };
				}
			}
			return { changed, followedRunId: null };
		},
		fold(runId): RunFold {
			return ensureCache().fold(runId);
		},
		fleetContext(row): FleetRunContext | null {
			if (row === null || row.assignmentScope !== "fleet" || row.assignmentId === undefined) return null;
			if (options.readFleetContext !== undefined) return options.readFleetContext(row.assignmentId);
			return options.stateDir !== undefined ? readFleetRunContext(row.assignmentId) : null;
		},
		version(runId): string {
			if (runId === null || (current === null && cache === null)) return "";
			return feedFoldVersion(ensureCache().fold(runId));
		},
	};
}
