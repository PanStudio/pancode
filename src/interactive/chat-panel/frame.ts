// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The chat panel's frame: the transcript laid out as row pieces, the last frame kept until a
 * mutation or the layout key changes it, and the idle re-layout and render-ahead steps.
 */

import { performance } from "node:perf_hooks";
import type { OutputStyle } from "../../core/defaults.js";
import { dateLocal } from "../../core/format-time.js";
import {
	GAP_ROW,
	type LiveSplit,
	renderCallsAhead,
	renderEntryLines,
	rowsBudget,
	segmentsWalked,
	stacksUnder,
} from "../chat-entry-rows.js";
import type { ChatPanelRegions } from "../chat-panel.js";
import { entryHasRunningTool, entryIsStable, type TranscriptEntry } from "../chat-transcript-model.js";
import { isReceiptSettling } from "../chat-turn-receipt.js";
import { MOTION_BASE_MS } from "../motion.js";
import { type TranscriptDetailPolicy, transcriptDetail } from "../transcript-detail.js";
import {
	type EntryRun,
	entryAtRow,
	entryRows,
	joinRows,
	type PlacedPiece,
	type TranscriptViewport,
	viewportWindow,
} from "../transcript-runs.js";
import { dropLayouts, ENTRY_RENDER_CACHE } from "./cache.js";
import { EMPTY_TAIL_ROWS } from "./queue-tail.js";
import type { ChatPanelScope } from "./scope.js";

/** Row budget for the live queue preview tail (separator included), reserving >= 2 rows for active work. */
function computeTailBudget(
	terminalRows: number,
	viewport: TranscriptViewport | undefined,
	belowRows: number,
	previewBudget: number | undefined,
	unboundedToolBodies: boolean,
): number {
	if (unboundedToolBodies) return 0;
	const available = viewport !== undefined && viewport.rows > 0 ? viewport.rows : Math.max(0, terminalRows - belowRows);
	let budget = previewBudget ?? Math.min(Math.floor(terminalRows / 3), Math.max(0, available - 2));
	if (viewport !== undefined && viewport.rows > 0) {
		budget = Math.min(budget, Math.max(0, viewport.rows - 1));
	}
	return Math.max(0, Math.floor(budget));
}

const OUTPUT_STYLE_CYCLE: readonly OutputStyle[] = ["compact", "standard", "detailed"];
/** The key of the run standing in for history a first layout has not laid out yet; it matches no layout. */
const COLD_KEY = "cold";
/** Target maximum transcript entries per newly built stable run so appends never rejoin all prior history. */
const STABLE_RUN_TARGET_ENTRIES = 256;

interface StretchMember {
	readonly at: number;
	readonly run?: EntryRun;
}

interface StableStretch {
	readonly from: number;
	to: number;
	readonly parts: (readonly string[])[];
	rows: number;
	readonly members: StretchMember[];
	key: string;
}

function buildStretchRun(stretch: StableStretch, to: number): EntryRun {
	const starts = new Array<number>(to - stretch.from);
	let cursor = 0;
	for (let m = 0; m < stretch.members.length; m += 1) {
		const member = stretch.members[m];
		if (member === undefined) continue;
		if (member.run === undefined) {
			starts[cursor++] = member.at;
		} else {
			const oldStarts = member.run.starts;
			const offset = member.at;
			for (let s = 0; s < oldStarts.length; s += 1) {
				starts[cursor++] = (oldStarts[s] as number) + offset;
			}
		}
	}
	return {
		from: stretch.from,
		to,
		rows: joinRows(stretch.parts, stretch.rows),
		starts,
		key: stretch.key,
	};
}

function hasDynamicStability(entry: TranscriptEntry): boolean {
	return (
		(entry.role === "user" && entry.status !== undefined) || (entry.role === "replayBlock" && entry.isLive !== undefined)
	);
}

/**
 * The closest rendered predecessor before `index`, skipping pending user rows hidden as `queued`
 * so an entry after a hidden row neither opens a stray leading gap nor breaks card stacking.
 */
function previousVisibleEntry(transcript: readonly TranscriptEntry[], index: number): TranscriptEntry | undefined {
	for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
		const candidate = transcript[cursor];
		if (candidate?.role === "user" && candidate.status?.() === "queued") continue;
		return candidate;
	}
	return undefined;
}

function shouldResetColdRelayout(
	scope: ChatPanelScope,
	runList: readonly EntryRun[],
	layoutChanged: boolean,
	viewport: TranscriptViewport | undefined,
): boolean {
	if (scope.relayout?.cold !== true) return false;
	if (layoutChanged) return true;
	if (!scope.relayout.ready) {
		if (viewport === undefined || viewport.fromEnd > 0) return true;
		// Tail appends and tail receipt updates leave the cold history placeholder untouched;
		// only a mutation that split or removed that placeholder requires a synchronous fallback.
		const coldRun = scope.relayout.coldRun;
		return coldRun === undefined || !runList.includes(coldRun);
	}
	return runList.some((run) => run.key === COLD_KEY && !scope.relayout?.replacements.has(run));
}

function prerenderEntryOtherStyles(
	scope: ChatPanelScope,
	entry: TranscriptEntry,
	previous: TranscriptEntry | undefined,
	width: number,
	terminalRows: number,
	activeStyle: OutputStyle,
	aheadMs: number,
	day: string,
	unboundedToolBodies: boolean,
	bareFences: boolean,
	copyMarks: boolean,
	deadline: number,
): boolean {
	const { workerRenderOptions, queuedRows } = scope.workers;
	for (const style of OUTPUT_STYLE_CYCLE) {
		if (style === activeStyle) continue;
		const detail = transcriptDetail(style);
		const key = `${width}|${rowsBudget(detail, terminalRows)}|${style}|${day}${entry.role === "replayBlock" ? `|${terminalRows}` : ""}`;
		if (scope.entryRenderCache.get(entry)?.has(key)) continue;
		if (!renderCallsAhead(entry, width, unboundedToolBodies, copyMarks, detail, terminalRows, deadline)) return false;
		const lines = renderEntryLines(
			entry,
			width,
			aheadMs,
			unboundedToolBodies,
			bareFences,
			copyMarks,
			detail,
			terminalRows,
			previous,
			workerRenderOptions(entry),
			null,
			undefined,
			queuedRows,
		);
		scope.cache.rememberRender(entry, key, lines);
	}
	return true;
}

const PRERENDER_STEP_MS = 3;

function armReceiptSettle(scope: ChatPanelScope, deadline: number): void {
	const clock = scope.options.motionClock;
	if (clock === undefined) return;
	clock.start("receipt-settle", {
		kind: "oneshot",
		onTick: () => Date.now() < deadline,
		onFinish: () => {
			scope.dirty = true;
		},
	});
}

/**
 * The frame's idle work: a viewport-first re-layout that lays stale runs out again a few milliseconds at a time, and the
 * render-ahead of the other output styles, each stepping under one deadline between frames.
 */
function createIdleLayout(scope: ChatPanelScope) {
	const { options, transcript, entryRenderCache, runs, now } = scope;
	const { syncSkin, rememberRender } = scope.cache;
	const { workerRenderOptions, queuedRows } = scope.workers;
	const { refreshReceipts } = scope.receipts;
	const unboundedToolBodies = options.unboundedToolBodies === true;
	const bareFences = options.bareCodeFences === true;
	const copyMarks = options.copyMarks === true && !bareFences;
	let prerenderScheduled = false;

	/**
	 * One idle step of a viewport-first re-layout: lay the runs still showing an earlier key out again at the job's,
	 * a few milliseconds at a time, and ask for the frame that swaps them in once every one has its replacement.
	 */
	const relayoutStep = (): boolean => {
		syncSkin();
		refreshReceipts();
		const job = scope.relayout;
		if (job === null) return false;
		const deadline = performance.now() + PRERENDER_STEP_MS;
		const stale = (run: EntryRun): boolean => run.key !== job.key && run.key !== job.heightKey;
		for (const run of runs.list) {
			if (!stale(run) || job.replacements.has(run)) continue;
			if (job.building?.run !== run) job.building = { run, next: run.from, parts: [], starts: [], rows: 0, key: job.key };
			const building = job.building;
			for (; building.next < run.to; building.next += 1) {
				if (performance.now() >= deadline) return true;
				const index = building.next;
				const entry = transcript[index] as TranscriptEntry;
				const previous = previousVisibleEntry(transcript, index);
				const key = entry.role === "replayBlock" ? job.heightKey : job.key;
				let rows = entryRenderCache.get(entry)?.get(key);
				if (rows === undefined) {
					if (!renderCallsAhead(entry, job.width, unboundedToolBodies, copyMarks, job.detail, job.terminalRows, deadline))
						return true;
					rows = renderEntryLines(
						entry,
						job.width,
						now(),
						unboundedToolBodies,
						bareFences,
						copyMarks,
						job.detail,
						job.terminalRows,
						previous,
						workerRenderOptions(entry),
						null,
						undefined,
						queuedRows,
					);
					if (index >= transcript.length - ENTRY_RENDER_CACHE) rememberRender(entry, key, rows);
					else dropLayouts(entry);
				}
				const gap = previous !== undefined && rows.length > 0 && !stacksUnder(entry, previous, job.detail);
				building.starts.push(building.rows);
				if (gap) building.parts.push(GAP_ROW);
				building.parts.push(rows);
				building.rows += (gap ? 1 : 0) + rows.length;
				if (entry.role === "replayBlock") building.key = job.heightKey;
			}
			job.replacements.set(run, {
				from: run.from,
				to: run.to,
				rows: joinRows(building.parts, building.rows),
				starts: building.starts,
				key: building.key,
			});
			job.building = null;
		}
		job.ready = true;
		job.scheduled = false;
		scope.dirty = true;
		options.requestRender?.();
		return false;
	};
	const scheduleRelayout = (): void => {
		if (scope.relayout === null || scope.relayout.scheduled || options.scheduleIdle === undefined) return;
		scope.relayout.scheduled = true;
		options.scheduleIdle(relayoutStep);
	};

	const prerenderStep = (): boolean => {
		syncSkin();
		// A card rendered ahead must read the view its cached siblings were checked against.
		refreshReceipts();
		const job = scope.prerender;
		if (job === null || scope.relayout !== null || scope.receipts.hasPendingBacklog()) {
			prerenderScheduled = false;
			return false;
		}
		const deadline = performance.now() + PRERENDER_STEP_MS;
		let index = Math.max(job.next, transcript.length - ENTRY_RENDER_CACHE);
		let blocked = false;
		for (; index < transcript.length; index += 1) {
			if (performance.now() >= deadline) break;
			const entry = transcript[index];
			if (entry === undefined) continue;
			// Resume here once the entry settles; stepping past it would leave
			// every streamed answer out of the styles rendered ahead.
			if (!entryIsStable(entry)) {
				blocked = true;
				break;
			}
			const aheadMs = now();
			const day = dateLocal(aheadMs);
			const done = prerenderEntryOtherStyles(
				scope,
				entry,
				previousVisibleEntry(transcript, index),
				job.width,
				job.terminalRows,
				job.style,
				aheadMs,
				day,
				unboundedToolBodies,
				bareFences,
				copyMarks,
				deadline,
			);
			// A turn with more calls than one step renders stays the next step's entry.
			if (!done) break;
		}
		job.next = index;
		const more = !blocked && index < transcript.length;
		if (!more) prerenderScheduled = false;
		return more;
	};
	const schedulePrerender = (width: number, terminalRows: number, style: OutputStyle): void => {
		if (
			options.scheduleIdle === undefined ||
			unboundedToolBodies ||
			scope.relayout !== null ||
			scope.receipts.hasPendingBacklog()
		)
			return;
		if (
			scope.prerender === null ||
			scope.prerender.width !== width ||
			scope.prerender.terminalRows !== terminalRows ||
			scope.prerender.style !== style
		) {
			scope.prerender = { width, terminalRows, style, next: 0 };
		} else if (scope.prerender.next >= transcript.length) {
			return;
		}
		if (prerenderScheduled) return;
		prerenderScheduled = true;
		options.scheduleIdle(prerenderStep);
	};
	const resumePrerender = (): void => {
		if (scope.prerender !== null)
			schedulePrerender(scope.prerender.width, scope.prerender.terminalRows, scope.prerender.style);
	};

	return { scheduleRelayout, schedulePrerender, resumePrerender };
}

export function createChatFrame(scope: ChatPanelScope) {
	const { options, transcript, entryRenderCache, runs, liveReplayBlocks, now, currentDetail } = scope;
	const { syncSkin, rememberRender } = scope.cache;
	const { workerRenderOptions, queuedRows } = scope.workers;
	const { refreshReceipts } = scope.receipts;
	let cachedWidth: number | undefined;
	let cachedRegions: ChatPanelRegions = { pieces: [], rows: 0 };
	let cachedHistoryPieces: readonly (readonly string[])[] = [];
	let cachedHistoryRows = 0;
	let cachedTailRows: readonly string[] = EMPTY_TAIL_ROWS;
	let cachedTailGap = false;
	/** The last frame concatenated, built on first request; null until someone asks for it. */
	let cachedLines: string[] | null = [];
	let cachedDetail: TranscriptDetailPolicy | undefined;
	let cachedTick = 0;
	let cachedDay = "";
	let cachedTerminalRows = 0;
	/**
	 * Did the last executed render put a counting elapsed line on screen? It is
	 * what decides whether the render key carries a time tick at all, so a
	 * transcript with nothing running keeps the old mutation-only invalidation.
	 */
	let renderedRunningTool = false;
	/** True while a newly settled live turn receipt is inside its one-shot 220 ms OKLCH settle window. */
	let renderedSettlingReceipt = false;
	let cachedReceiptTick = 0;
	/** Where the last frame's pieces sit, so a re-layout can find the entries around the viewport. */
	let frameLayout: readonly PlacedPiece[] = [];
	const scrollback = createRegularScrollback(scope, () => frameLayout);
	/** The last walk back to the operator's message: from which entry, and where it ended. */
	let walked = { from: -1, entry: undefined as TranscriptEntry | undefined, asked: -1 };
	const askedAbove = (view: TranscriptViewport): string | null => {
		const last = frameLayout.at(-1);
		if (last === undefined) return null;
		const total = last.start + last.rows;
		const bottom = Math.min(total, total - view.fromEnd);
		const from = entryAtRow(frameLayout, bottom - 1)?.entry ?? -1;
		// A walk stops where the one before it began, so a long turn is not walked again for every row it grows.
		const known = scope.transcript[walked.from] === walked.entry ? walked : null;
		let index = from;
		for (; index >= 0; index--) {
			if (known && index === known.from) index = known.asked;
			if (scope.transcript[index]?.role === "user") break;
		}
		walked = { from, entry: scope.transcript[from], asked: index };
		const entry = scope.transcript[index];
		const rows = entryRows(frameLayout, index);
		if (entry?.role !== "user" || rows === null) return null;
		return rows.end <= total - view.fromEnd - view.rows ? entry.text : null;
	};
	const { scheduleRelayout, schedulePrerender, resumePrerender } = createIdleLayout(scope);
	const deferRelayout = options.deferRelayout === true && options.scheduleIdle !== undefined;
	const unboundedToolBodies = options.unboundedToolBodies === true;
	const bareFences = options.bareCodeFences === true;
	const copyMarks = options.copyMarks === true && !bareFences;

	/**
	 * One frame: every row the transcript shows, as row pieces. Each run of settled entries is one piece, handed on
	 * as the same array until an entry in it changes or the layout key does, so a streamed token renders and joins
	 * only the live entries, wherever they sit. Passing a `viewport` marks the fullscreen caller, the one that keeps
	 * its viewport on its rows when history joins above them.
	 */
	const renderFrame = (
		width: number,
		viewport?: TranscriptViewport,
		belowRows = 0,
		previewBudget?: number,
	): ChatPanelRegions => {
		syncSkin();
		refreshReceipts();
		const startedAt = performance.now();
		const detail = currentDetail();
		const terminalRows = options.getTerminalRows?.() ?? 40;
		const nowMs = now();
		// `dirty` is set on mutation and never on a tick, so without time in the
		// key a running tool's elapsed counter advanced only when something
		// unrelated invalidated the panel. The tick is the same 100 ms bucket
		// dispatch-board.ts uses for running rows, taken off the injectable
		// clock so a fixed clock still produces byte-stable output, and it is
		// pinned to 0 whenever nothing is counting so a settled transcript
		// re-renders no more often than it did before.
		const tick = renderedRunningTool ? Math.floor(nowMs / 100) : 0;
		const receiptTick = renderedSettlingReceipt ? (options.motionClock?.frameCount() ?? 0) : 0;
		// A receipt reads its end time bare on the day it ended and dated after, so a settled transcript
		// renders again once the local day turns; a receipt cached across midnight kept reading as today.
		const day = dateLocal(nowMs);
		// A live block that settled since the last frame changed what it renders, which no mutation marked: a `!false`
		// that exited inside one 100 ms tick kept reading `you are running` beside a rail reading `exited 1`.
		for (const live of liveReplayBlocks) {
			if (live()) continue;
			liveReplayBlocks.delete(live);
			scope.dirty = true;
		}
		// History a first layout left for idle steps is laid out at once when the transcript or layout changes, a
		// full-transcript render is asked for, the reader scrolls toward it, or a cold run splits after idle finished.
		const layoutChanged =
			cachedWidth !== width || cachedTerminalRows !== terminalRows || cachedDetail !== detail || cachedDay !== day;
		if (layoutChanged || viewport !== undefined) scope.receipts.flushDeferred();
		let holdViewport = false;
		let reenterCold = false;
		if (shouldResetColdRelayout(scope, runs.list, layoutChanged, viewport)) {
			// A resize while the initial cold layout is still catching up re-seeds the cold tail at the new geometry.
			reenterCold = layoutChanged && !scope.dirty && viewport !== undefined && deferRelayout && !unboundedToolBodies;
			scope.relayout = null;
			runs.replace(layoutChanged ? [] : runs.list.filter((run) => run.key !== COLD_KEY));
			scope.dirty = true;
			holdViewport = !reenterCold;
		}
		const tailBudget = computeTailBudget(terminalRows, viewport, belowRows, previewBudget, unboundedToolBodies);
		if (!scope.dirty && !layoutChanged && cachedTick === tick && cachedReceiptTick === receiptTick) {
			const preTail = scope.queueTail.render(width, tailBudget, cachedHistoryRows > 0, copyMarks);
			const tailChanged = preTail.rows !== cachedTailRows || preTail.gap !== cachedTailGap;
			if (!tailChanged) {
				scrollback.update(viewport, belowRows, cachedRegions.rows, terminalRows, cachedWidth, cachedDetail, day);
				options.onRenderMetrics?.({
					durationMs: performance.now() - startedAt,
					cacheHit: true,
					entriesRendered: 0,
					segmentsRendered: 0,
				});
				return cachedRegions;
			}
			const nextPieces =
				preTail.rows.length === 0
					? cachedHistoryPieces
					: preTail.gap
						? [...cachedHistoryPieces, GAP_ROW, preTail.rows]
						: [...cachedHistoryPieces, preTail.rows];
			const nextTotal = cachedHistoryRows + (preTail.gap ? 1 : 0) + preTail.rows.length;
			cachedTailRows = preTail.rows;
			cachedTailGap = preTail.gap;
			cachedRegions = { pieces: nextPieces, rows: nextTotal };
			cachedLines = null;
			scrollback.update(viewport, belowRows, nextTotal, terminalRows, width, detail, day);
			options.onRenderMetrics?.({
				durationMs: performance.now() - startedAt,
				cacheHit: false,
				entriesRendered: 0,
				segmentsRendered: 0,
			});
			return cachedRegions;
		}
		// Stable entries cache by width, height budget, and preset; a replay block and a run holding one by height too.
		const baseKey = `${width}|${rowsBudget(detail, terminalRows)}|${detail.style}|${day}`;
		const heightKey = `${baseKey}|${terminalRows}`;
		const valid = (run: EntryRun): boolean => run.key === baseKey || run.key === heightKey;
		const layoutKeys = { key: baseKey, heightKey, width, terminalRows, detail };
		// The one switch for a layout change: viewport-first while idle steps can catch the rest up, else every entry.
		const deferring = deferRelayout && !unboundedToolBodies;
		if (!deferring || (scope.relayout !== null && scope.relayout.key !== baseKey)) scope.relayout = null;
		// The entries a re-layout renders in this frame; outside them, a run laid out at an earlier key stays.
		let freshFrom = 0;
		let freshTo = 0;
		let anchor: { entry: number; offset: number; top: number } | null = null;
		const around = (): ReturnType<typeof viewportWindow> =>
			viewportWindow(
				frameLayout,
				cachedRegions.rows,
				transcript.length,
				viewport !== undefined
					? { fromEnd: viewport.fromEnd, rows: viewport.rows > 0 ? viewport.rows : terminalRows }
					: { fromEnd: 0, rows: terminalRows },
			);
		const startRelayout = (cold: boolean, coldRun?: EntryRun): void => {
			scope.relayout = {
				...layoutKeys,
				replacements: new Map(),
				building: null,
				ready: false,
				scheduled: false,
				cold,
				...(coldRun !== undefined ? { coldRun } : {}),
			};
		};
		let entriesRendered = 0;
		if (deferring && scope.relayout === null && runs.list.some((run) => !valid(run))) {
			const window = around();
			anchor = window.anchor;
			freshFrom = window.lo;
			freshTo = window.hi;
			// The window is read off the old rows. Shorter new ones bring entries from outside it onto the screen, so it
			// grows until the new rows cover two screens: down from the viewport's first entry, or up from the end.
			const wanted = 2 * Math.max(viewport?.rows ?? 0, terminalRows);
			const cover = (at: number, step: 1 | -1): number => {
				const covered = coverRows(scope, layoutKeys, nowMs, at, step, wanted);
				entriesRendered += covered.rendered;
				return covered.edge;
			};
			if (freshTo < transcript.length) freshTo = Math.max(freshTo, cover(anchor?.entry ?? freshFrom, 1));
			if (freshTo === transcript.length) freshFrom = Math.min(freshFrom, cover(freshTo, -1));
			runs.splitAt(freshFrom);
			runs.splitAt(freshTo);
			startRelayout(false);
		} else if (scope.relayout?.ready === true || holdViewport) {
			// The swap: every row above the viewport takes its new layout at once.
			anchor = around().anchor;
		} else if (
			deferring &&
			viewport !== undefined &&
			scope.relayout === null &&
			runs.list.length === 0 &&
			(cachedRegions.rows === 0 || reenterCold)
		) {
			// A first layout (or resize before its idle steps finished): the screens at the end now, the history above them in idle steps.
			const wanted = viewport.fromEnd + 2 * Math.max(viewport.rows, terminalRows);
			const { edge: tail, rendered } = coverRows(scope, layoutKeys, nowMs, transcript.length, -1, wanted);
			entriesRendered += rendered;
			// An entry above the window that is still changing lays out every entry now.
			if (tail > 0 && transcript.slice(0, tail).every(entryIsStable)) {
				const coldRun: EntryRun = {
					from: 0,
					to: tail,
					rows: [],
					starts: new Array<number>(tail).fill(0),
					key: COLD_KEY,
				};
				runs.replace([coldRun]);
				freshFrom = tail;
				freshTo = transcript.length;
				startRelayout(true, coldRun);
			}
		}
		const pieces: (readonly string[])[] = [];
		const layout: PlacedPiece[] = [];
		let total = 0;
		const emit = (rows: readonly string[], from: number, run?: EntryRun): void => {
			if (rows.length === 0) return;
			layout.push(
				run === undefined ? { start: total, rows: rows.length, from } : { start: total, rows: rows.length, from, run },
			);
			pieces.push(rows);
			total += rows.length;
		};
		const nextRuns: EntryRun[] = [];
		// The settled entries since the last live one, bounded so appends rejoin at most one tail run.
		let stretch: StableStretch | null = null;
		const openStretch = (from: number): StableStretch => {
			stretch ??= { from, to: from, parts: [], rows: 0, members: [], key: baseKey };
			return stretch;
		};
		const closeStretch = (to: number): void => {
			if (stretch === null) return;
			const only = stretch.members.length === 1 ? stretch.members[0]?.run : undefined;
			if (only !== undefined) {
				// One run reused whole: the same array as the frame before.
				nextRuns.push(only);
				emit(only.rows, only.from, only);
			} else {
				const run = buildStretchRun(stretch, to);
				nextRuns.push(run);
				emit(run.rows, run.from, run);
			}
			stretch = null;
		};
		const walkedBefore = segmentsWalked;
		// Entries inside a run are settled, so only the entries this frame walks can hold a running tool.
		let sawRunningTool = false;
		let sawSettlingReceipt = false;
		let settlingDeadline = 0;
		const held = runs.list;
		let runAt = 0;
		const reuse = (run: EntryRun): void => {
			const runEntries = run.to - run.from;
			if (runEntries >= STABLE_RUN_TARGET_ENTRIES) {
				closeStretch(run.from);
				nextRuns.push(run);
				emit(run.rows, run.from, run);
				return;
			}
			if (stretch !== null && run.to - stretch.from > STABLE_RUN_TARGET_ENTRIES) {
				closeStretch(run.from);
			}
			const into = openStretch(run.from);
			into.members.push({ at: into.rows, run });
			into.parts.push(run.rows);
			into.rows += run.rows.length;
			into.to = run.to;
			if (run.key === heightKey) into.key = heightKey;
			if (into.to - into.from >= STABLE_RUN_TARGET_ENTRIES) closeStretch(into.to);
		};
		for (let i = 0; i < transcript.length; ) {
			while (runAt < held.length && (held[runAt] as EntryRun).to <= i) runAt += 1;
			const run = held[runAt];
			if (run !== undefined && run.from === i && valid(run)) {
				reuse(run);
				i = run.to;
				continue;
			}
			if (run !== undefined && run.from === i && scope.relayout !== null && (run.to <= freshFrom || run.from >= freshTo)) {
				const replacement = scope.relayout.ready ? scope.relayout.replacements.get(run) : undefined;
				if (replacement !== undefined && valid(replacement)) {
					reuse(replacement);
				} else {
					// Laid out at an earlier key, away from the viewport: shown as it was until the idle steps catch up.
					closeStretch(i);
					nextRuns.push(run);
					emit(run.rows, run.from, run);
				}
				i = run.to;
				continue;
			}
			const entry = transcript[i] as TranscriptEntry;
			if (!sawRunningTool && entryHasRunningTool(entry)) sawRunningTool = true;
			const settlingReceipt =
				options.motionClock !== undefined &&
				entry.role === "assistant" &&
				!entry.pending &&
				isReceiptSettling(entry.turnUsage, nowMs);
			if (settlingReceipt) {
				sawSettlingReceipt = true;
				settlingDeadline = Math.max(settlingDeadline, (entry.turnUsage?.endedAtMs ?? nowMs) + MOTION_BASE_MS);
			}
			// Cards of one council round, of one fan-out, and helper rows are a
			// list, not a series of blocks, and so is every run of cards in
			// Compact. Anything else keeps the blank line between entries.
			const previous = previousVisibleEntry(transcript, i);
			const separated = previous !== undefined && !stacksUnder(entry, previous, detail);
			const split: LiveSplit = { heads: undefined };
			const renders = entryRenderCache.get(entry);
			const renderKey =
				entry.role === "replayBlock"
					? heightKey
					: entry.role === "worker" && entryHasRunningTool(entry)
						? `${baseKey}|${tick}`
						: baseKey;
			const cached = renders?.get(renderKey);
			// A replay block that is not live is a pure function of the render key,
			// so it caches like any settled entry. Excluding every replay block made
			// a long session's notices and `!` commands re-render on each rebuild:
			// 1,400 of them turned a 0.7 ms warm Alt+O revisit into 45 ms.
			// Worker mutations invalidate their own entry; only elapsed time needs a tick (#428).
			// A newly settled live receipt bypasses the cache for its 220 ms OKLCH settle, then caches permanently.
			let stableBefore: boolean | undefined;
			let cacheable = false;
			const recent = i >= transcript.length - ENTRY_RENDER_CACHE;
			// A worker card may still run far above the tail, where every frame asks for it.
			if (!settlingReceipt && entry.role === "worker") cacheable = true;
			else if (!settlingReceipt && recent) {
				stableBefore = entryIsStable(entry);
				cacheable = stableBefore;
			}
			let rows: string[];
			if (cacheable && cached !== undefined) {
				rows = cached;
			} else {
				entriesRendered += 1;
				rows = renderEntryLines(
					entry,
					width,
					nowMs,
					unboundedToolBodies,
					bareFences,
					copyMarks,
					detail,
					terminalRows,
					previous,
					workerRenderOptions(entry),
					options.getStopRequestedAt?.() ?? null,
					split,
					queuedRows,
				);
				if (cacheable) rememberRender(entry, renderKey, rows);
				else if (!recent && entryIsStable(entry)) dropLayouts(entry);
			}
			const heads = split.heads;
			let headRows = 0;
			if (heads !== undefined) for (const piece of heads) headRows += piece.length;
			// An entry with nothing to show draws no gap either.
			const gap = separated && (rows.length > 0 || headRows > 0);
			if (
				heads === undefined &&
				!settlingReceipt &&
				(stableBefore !== undefined && !hasDynamicStability(entry) ? stableBefore : entryIsStable(entry))
			) {
				const into = openStretch(i);
				into.members.push({ at: into.rows });
				if (gap) into.parts.push(GAP_ROW);
				into.parts.push(rows);
				into.rows += (gap ? 1 : 0) + rows.length;
				into.to = i + 1;
				if (entry.role === "replayBlock") into.key = heightKey;
				if (into.to - into.from >= STABLE_RUN_TARGET_ENTRIES) closeStretch(i + 1);
			} else {
				closeStretch(i);
				if (gap) emit(GAP_ROW, i);
				// Settled leading pieces keep the same array identity while they stand, so callers skip their rows (#428).
				if (heads !== undefined) {
					for (const piece of heads) emit(piece, i);
				}
				emit(rows, i);
			}
			i += 1;
		}
		closeStretch(transcript.length);
		runs.replace(nextRuns);
		const historyRows = total;
		const finalTail = scope.queueTail.render(width, tailBudget, historyRows > 0, copyMarks);
		let historyPieces: readonly (readonly string[])[];
		if (finalTail.rows.length > 0) {
			historyPieces = pieces.slice();
			if (finalTail.gap) {
				pieces.push(GAP_ROW);
				total += 1;
			}
			pieces.push(finalTail.rows);
			total += finalTail.rows.length;
		} else {
			historyPieces = pieces;
		}
		let shift: number | undefined;
		if (anchor !== null) {
			const span = entryRows(layout, anchor.entry);
			if (span !== null) shift = span.start + Math.min(anchor.offset, Math.max(0, span.end - span.start - 1)) - anchor.top;
		}
		if (scope.relayout !== null) {
			if (!nextRuns.some((run) => !valid(run))) scope.relayout = null;
			else {
				// A run that changed since its replacement was laid out is laid out again.
				scope.relayout.ready = false;
				scheduleRelayout();
			}
		}
		frameLayout = layout;
		cachedHistoryPieces = historyPieces;
		cachedHistoryRows = historyRows;
		cachedTailRows = finalTail.rows;
		cachedTailGap = finalTail.gap;
		cachedRegions = { pieces, rows: total, ...(shift !== undefined ? { shift } : {}) };
		cachedLines = null;
		cachedWidth = width;
		cachedDetail = detail;
		cachedTerminalRows = terminalRows;
		cachedTick = tick;
		cachedReceiptTick = receiptTick;
		cachedDay = day;
		renderedRunningTool = sawRunningTool;
		renderedSettlingReceipt = sawSettlingReceipt;
		if (sawSettlingReceipt && options.now === undefined) armReceiptSettle(scope, settlingDeadline);
		scope.dirty = false;
		scrollback.update(viewport, belowRows, total, terminalRows, width, detail, day);
		options.onRenderMetrics?.({
			durationMs: performance.now() - startedAt,
			cacheHit: false,
			entriesRendered,
			segmentsRendered: segmentsWalked - walkedBefore,
		});
		schedulePrerender(width, terminalRows, detail.style);
		return cachedRegions;
	};

	/**
	 * The whole frame as one array, built once per changed frame with a single
	 * exact-size copy. A cache hit returns the same array, which callers use as
	 * the signal that nothing moved.
	 */
	const render = (width: number): string[] => {
		const regions = renderFrame(width);
		cachedLines ??=
			regions.pieces.length === 1 ? (regions.pieces[0] as string[]) : joinRows(regions.pieces, regions.rows);
		return cachedLines;
	};

	return { renderFrame, render, resumePrerender, askedAbove, ...scrollback.api };
}

interface RegularScrollbackFrame {
	readonly cutoff: number;
	readonly width: number;
	readonly terminalRows: number;
	readonly detail: TranscriptDetailPolicy;
	readonly day: string;
	readonly baseKey: string;
	readonly heightKey: string;
}

/**
 * Tracks the regular-mode scrollback cutoff (`total + belowRows - terminalRows`) above `TuiMainScreen`'s
 * `prevViewportTop` and stages pre-renders for offscreen receipts without touching painted runs.
 */
function createRegularScrollback(scope: ChatPanelScope, getLayout: () => readonly PlacedPiece[]) {
	let frame: RegularScrollbackFrame | null = null;
	const update = (
		viewport: TranscriptViewport | undefined,
		belowRows: number,
		totalRows: number,
		terminalRows: number,
		width: number | undefined,
		detail: TranscriptDetailPolicy | undefined,
		day: string,
	): void => {
		if (
			viewport !== undefined ||
			scope.options.unboundedToolBodies === true ||
			scope.relayout !== null ||
			width === undefined ||
			detail === undefined
		) {
			frame = null;
			return;
		}
		const cutoff = totalRows + belowRows - terminalRows;
		if (cutoff <= 0) {
			frame = null;
			return;
		}
		if (
			frame !== null &&
			frame.cutoff === cutoff &&
			frame.width === width &&
			frame.terminalRows === terminalRows &&
			frame.detail === detail &&
			frame.day === day
		) {
			return;
		}
		const baseKey = `${width}|${rowsBudget(detail, terminalRows)}|${detail.style}|${day}`;
		frame = { cutoff, width, terminalRows, detail, day, baseKey, heightKey: `${baseKey}|${terminalRows}` };
	};
	return {
		update,
		api: {
			isInRegularScrollback: (entry: TranscriptEntry) => entryInRegularScrollback(scope, getLayout(), frame, entry),
			stageScrollbackEntry: (entry: TranscriptEntry) => stageScrollbackRender(scope, frame, entry),
		},
	};
}

/**
 * Whether `entry` lies strictly above `prevViewportTop` (boundary row kept visible) and is covered by a valid painted
 * run, so deferring its redraw keeps one layout truth until the single scrollback commit frame.
 */
function entryInRegularScrollback(
	scope: ChatPanelScope,
	layout: readonly PlacedPiece[],
	frame: RegularScrollbackFrame | null,
	entry: TranscriptEntry,
): boolean {
	if (frame === null) return false;
	const index = scope.transcript.lastIndexOf(entry);
	if (index < 0) return false;
	const span = entryRows(layout, index);
	if (span === null || span.end >= frame.cutoff) return false;
	return scope.runs.list.some(
		(run) => run.from <= index && index < run.to && (run.key === frame.baseKey || run.key === frame.heightKey),
	);
}

/** Drop stale cached styles for `entry` and pre-render it at the current frame's layout key without releasing runs. */
function stageScrollbackRender(
	scope: ChatPanelScope,
	frame: RegularScrollbackFrame | null,
	entry: TranscriptEntry,
): void {
	const { options, transcript, entryRenderCache, now } = scope;
	entryRenderCache.delete(entry);
	const index = transcript.lastIndexOf(entry);
	if (scope.prerender !== null && index >= 0 && index < scope.prerender.next) scope.prerender.next = index;
	if (frame === null || index < 0 || !entryIsStable(entry) || index < transcript.length - ENTRY_RENDER_CACHE) return;
	const nowMs = now();
	if (dateLocal(nowMs) !== frame.day) return;
	const bareFences = options.bareCodeFences === true;
	const rows = renderEntryLines(
		entry,
		frame.width,
		nowMs,
		options.unboundedToolBodies === true,
		bareFences,
		options.copyMarks === true && !bareFences,
		frame.detail,
		frame.terminalRows,
		previousVisibleEntry(transcript, index),
		scope.workers.workerRenderOptions(entry),
		options.getStopRequestedAt?.() ?? null,
		undefined,
		scope.workers.queuedRows,
	);
	scope.cache.rememberRender(entry, frame.baseKey, rows);
}

/** The layout a frame draws: the cache keys its entries are kept under, and what those keys are made of. */
type FrameLayout = Pick<
	NonNullable<ChatPanelScope["relayout"]>,
	"key" | "heightKey" | "width" | "terminalRows" | "detail"
>;

/**
 * Where a window over the transcript ends that has `wanted` rows in `layout`: walking from the edge `at` down (`1`) or
 * up (`-1`), settled entries rendered into the cache, so the frame reads them back.
 */
function coverRows(
	scope: ChatPanelScope,
	layout: FrameLayout,
	nowMs: number,
	at: number,
	step: 1 | -1,
	wanted: number,
): { edge: number; rendered: number } {
	const { options, transcript, entryRenderCache } = scope;
	const { rememberRender } = scope.cache;
	const { workerRenderOptions, queuedRows } = scope.workers;
	const { width, terminalRows, detail } = layout;
	const end = step < 0 ? 0 : transcript.length;
	let rendered = 0;
	let rows = 0;
	let edge = at;
	while (edge !== end && rows < wanted) {
		const index = step < 0 ? edge - 1 : edge;
		edge += step;
		const entry = transcript[index] as TranscriptEntry;
		if (!entryIsStable(entry)) continue;
		if (index < transcript.length - ENTRY_RENDER_CACHE) {
			// Too old to keep its rows, so it is not rendered twice: it counts for the least it takes, a row and its gap.
			rows += 2;
			continue;
		}
		const previous = previousVisibleEntry(transcript, index);
		const key = entry.role === "replayBlock" ? layout.heightKey : layout.key;
		let lines = entryRenderCache.get(entry)?.get(key);
		if (lines === undefined) {
			const split: LiveSplit = { heads: undefined };
			lines = renderEntryLines(
				entry,
				width,
				nowMs,
				options.unboundedToolBodies === true,
				options.bareCodeFences === true,
				options.copyMarks === true && options.bareCodeFences !== true,
				detail,
				terminalRows,
				previous,
				workerRenderOptions(entry),
				options.getStopRequestedAt?.() ?? null,
				split,
				queuedRows,
			);
			rendered += 1;
			if (split.heads === undefined) rememberRender(entry, key, lines);
		}
		if (lines.length > 0) {
			rows += lines.length + (previous !== undefined && !stacksUnder(entry, previous, detail) ? 1 : 0);
		}
	}
	return { edge, rendered };
}
