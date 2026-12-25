// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The chat panel's turn receipts: each one rereads its turn's spend from the read model on every
 * new view until the view holds the run's own calls, and worker cards refresh their telemetry.
 */

import { performance } from "node:perf_hooks";
import type { TelemetryView } from "../../domains/telemetry/contract.js";
import type { WorkerEntryState } from "../../session-control/worker-stream.js";
import type { TranscriptEntry } from "../chat-transcript-model.js";
import { type TurnWorkerCounts, turnHoldsCalls, turnSpend } from "../turn-spend.js";
import type { ChatPanelScope } from "./scope.js";

type Receipt = Extract<TranscriptEntry, { role: "assistant" }>;

/** How long one idle step reads replayed receipts, the same slice as the frame's render-ahead steps. */
const BACKLOG_STEP_MS = 3;
/** Receipts one step may change: bounds the entries the next frame lays out again on fullscreen and visible slices. */
const BACKLOG_STEP_CHANGES = 16;
/**
 * How long a receipt reads on after its last worker moved. A worker's calls reach the view after its card does, and a
 * worker that made none never does, so the view cannot say when to stop.
 */
const WORKER_SPEND_LAG_MS = 5_000;

export function createChatReceipts(scope: ChatPanelScope) {
	const { options, workerEntries, dispatchGroups, liveReceipts, now } = scope;
	const { invalidateEntryCache, releaseEntryRun, markDirty } = scope.cache;
	const { telemetryShown } = scope.workers;
	/**
	 * Regular-mode scrollback receipts whose spend was read and pre-rendered into `entryRenderCache`, held back from
	 * releasing their runs until the backlog finishes (or a view/layout/transcript change flushes them) so `TuiMainScreen`
	 * pays one full-scrollback redraw instead of one per slice.
	 */
	const deferredScrollback = new Set<Receipt>();
	const flushDeferred = (): boolean => {
		if (deferredScrollback.size === 0) return false;
		for (const entry of deferredScrollback) releaseEntryRun(entry);
		deferredScrollback.clear();
		markDirty();
		return true;
	};
	const clearDeferred = (): void => {
		deferredScrollback.clear();
	};
	/** The receipt a settled run's worker-starting calls closed under. */
	const receiptOfCall = new Map<string, Receipt>();
	const reset = (): void => {
		receiptOfCall.clear();
		backlog = [];
		deferredScrollback.clear();
	};
	const forgetPromptRecall = (): void => {
		if (scope.promptRecallReceipt?.turnUsage) {
			delete scope.promptRecallReceipt.turnUsage.promptRecall;
			invalidateEntryCache(scope.promptRecallReceipt);
		}
		scope.promptRecallReceipt = null;
	};
	/** Read one receipt's turn from the view; it stays live until the view holds all of the turn's spend. */
	const readReceipt = (entry: Receipt, view: TelemetryView, deferScrollback = false): boolean => {
		const usage = entry.turnUsage;
		if (usage?.turnId === undefined) {
			liveReceipts.delete(entry);
			return false;
		}
		// The answer closes the run, so the moved turn's answering call is the run's last.
		const spend = turnSpend(
			view,
			usage.turnId,
			usage.movedTo === undefined ? undefined : usage.callIds?.at(-1),
			usage.replayed === true ? "lineage" : "session",
			usage.workers !== undefined,
		);
		if (spend === null) return false;
		const changed = JSON.stringify(spend) !== JSON.stringify(usage.spend);
		if (changed) {
			if (deferScrollback) {
				entry.turnUsage = { ...usage, spend };
				scope.frame.stageScrollbackEntry(entry);
				deferredScrollback.add(entry);
			} else {
				deferredScrollback.delete(entry);
				invalidateEntryCache(entry);
				entry.turnUsage = { ...usage, spend };
				markDirty();
			}
		}
		const workersMoving =
			(usage.workers?.running ?? 0) > 0 || now() - (usage.workersChangedAt ?? -Infinity) < WORKER_SPEND_LAG_MS;
		if (
			!workersMoving &&
			!runningTurns(view).has(usage.turnId) &&
			turnHoldsCalls(view, usage.turnId, usage.callIds ?? [])
		)
			liveReceipts.delete(entry);
		return changed;
	};
	/** The turns with a referenced run still going, built once per view: a replay reads one view for every receipt. */
	const runningTurnsByView = new WeakMap<TelemetryView, ReadonlySet<string>>();
	const runningTurns = (view: TelemetryView): ReadonlySet<string> => {
		let running = runningTurnsByView.get(view);
		if (running === undefined) {
			running = new Set(
				view.runs().flatMap((run) => (run.terminalReason === null && run.turnId !== null ? [run.turnId] : [])),
			);
			runningTurnsByView.set(view, running);
		}
		return running;
	};
	/**
	 * Replayed receipts the current view has not read yet, oldest first so the step pops the newest, the ones a resumed
	 * viewport shows, first. A resume's first merged view reads hundreds of them; read and laid out again in one frame,
	 * that was a 40 ms frame over the first keystrokes. Visible receipts paint one slice per frame; regular-mode receipts
	 * above the viewport stage their pre-render in idle steps and commit in one redraw when the backlog finishes.
	 */
	let backlog: Receipt[] = [];
	let backlogScheduled = false;
	const backlogStep = (): boolean => {
		// A view that arrived since the last step flushes any staged scrollback and starts the backlog over from it.
		const flushedOnView = readView();
		const view = scope.receiptView;
		// A frame still owes the rows of the slice before: it asks for the next step once it has drawn them.
		if (view === null || scope.dirty) {
			backlogScheduled = false;
			if (flushedOnView || (scope.dirty && backlog.length > 0)) options.requestRender?.();
			return false;
		}
		if (backlog.length === 0) {
			backlogScheduled = false;
			if (flushDeferred()) options.requestRender?.();
			else scope.frame.resumePrerender();
			return false;
		}
		const deadline = performance.now() + BACKLOG_STEP_MS;
		let changes = 0;
		let visibleChanges = 0;
		while (backlog.length > 0 && changes < BACKLOG_STEP_CHANGES && performance.now() < deadline) {
			const entry = backlog.pop() as Receipt;
			if (!liveReceipts.has(entry)) continue;
			const offscreen = scope.frame.isInRegularScrollback(entry);
			if (visibleChanges > 0 && offscreen) {
				backlog.push(entry);
				break;
			}
			if (readReceipt(entry, view, offscreen)) {
				changes += 1;
				if (!offscreen) visibleChanges += 1;
			}
		}
		if (visibleChanges > 0) {
			backlogScheduled = false;
			options.requestRender?.();
			return false;
		}
		if (backlog.length > 0) {
			backlogScheduled = true;
			return true;
		}
		backlogScheduled = false;
		if (flushDeferred()) options.requestRender?.();
		else scope.frame.resumePrerender();
		return false;
	};
	let lastFleetOwned = options.fleetOwnsLiveProgress?.() === true;
	const readView = (): boolean => {
		const fleetOwned = options.fleetOwnsLiveProgress?.() === true;
		const fleetOwnedChanged = fleetOwned !== lastFleetOwned;
		lastFleetOwned = fleetOwned;
		const view = options.getTelemetry?.() ?? null;
		if (view === scope.receiptView && !fleetOwnedChanged) return false;
		const flushed = flushDeferred();
		scope.receiptView = view;
		for (const entry of workerEntries.values()) {
			const shown = telemetryShown(entry.state, view);
			if (shown === entry.telemetryShown) continue;
			entry.telemetryShown = shown;
			invalidateEntryCache(entry);
			scope.dirty = true;
		}
		backlog = [];
		// A view still merging its cold read holds a partial session; its turns are read once it has merged.
		if (view === null || view.seeding) return flushed;
		for (const entry of liveReceipts) {
			// The live run's receipt reads now; replayed ones, without an idle scheduler, too.
			if (options.scheduleIdle === undefined || entry.turnUsage?.replayed !== true) readReceipt(entry, view);
			else backlog.push(entry);
		}
		return flushed;
	};
	const refreshReceipts = (): void => {
		readView();
		if (backlog.length === 0 || backlogScheduled || options.scheduleIdle === undefined) return;
		backlogScheduled = true;
		options.scheduleIdle(backlogStep);
	};
	/** A receipt the run just gave a turn: read now, and again on each new view while it is live. */
	const trackReceipt = (entry: Receipt): void => {
		liveReceipts.add(entry);
		const view = options.getTelemetry?.() ?? null;
		if (view !== null && !view.seeding) readReceipt(entry, view);
	};
	const countWorkers = (calls: ReadonlyArray<string>): TurnWorkerCounts => {
		const cards = calls.flatMap((id) => dispatchGroups.get(id) ?? []).map((card) => card.state);
		const running = cards.filter((card) => card.pending).length;
		const ended = (outcome: string) => cards.filter((card) => !card.pending && card.result?.outcome === outcome).length;
		const canceled = ended("canceled");
		return { total: cards.length, running, canceled, failed: cards.length - running - canceled - ended("succeeded") };
	};
	/** A settled run's receipt answers for the workers of `calls`; `outlived` when one was still running at its end. */
	const followWorkers = (entry: Receipt, calls: ReadonlyArray<string>, outlived: boolean): void => {
		for (const id of calls) receiptOfCall.set(id, entry);
		if (calls.length > 0)
			entry.turnUsage = { ...entry.turnUsage, workerCalls: calls, ...(outlived ? { workers: countWorkers(calls) } : {}) };
	};
	/** A card moved: the receipt of the call that started it, settled before, counts it again. `placed` for a new card. */
	const workerMoved = (state: WorkerEntryState, placed: boolean): void => {
		const entry = state.parentToolCallId === undefined ? undefined : receiptOfCall.get(state.parentToolCallId);
		const usage = entry?.turnUsage;
		if (entry === undefined || usage?.workerCalls === undefined) return;
		if (usage.workers === undefined && !placed && !state.pending) return;
		const workers = countWorkers(usage.workerCalls);
		if (JSON.stringify(workers) === JSON.stringify(usage.workers)) return;
		invalidateEntryCache(entry);
		entry.turnUsage = { ...usage, workers, workersChangedAt: now() };
		trackReceipt(entry);
	};

	const hasPendingBacklog = (): boolean => backlog.length > 0 || deferredScrollback.size > 0;

	return {
		forgetPromptRecall,
		refreshReceipts,
		trackReceipt,
		followWorkers,
		workerMoved,
		flushDeferred,
		clearDeferred,
		reset,
		hasPendingBacklog,
	};
}
