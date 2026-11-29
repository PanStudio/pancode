// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The chat panel's turn receipts: each one rereads its turn's spend from the read model on every
 * new view until the view holds the run's own calls, and worker cards refresh their telemetry.
 */

import { performance } from "node:perf_hooks";
import type { TelemetryView } from "../../domains/telemetry/contract.js";
import type { TranscriptEntry } from "../chat-transcript-model.js";
import { turnHoldsCalls, turnSpend } from "../turn-spend.js";
import type { ChatPanelScope } from "./scope.js";

type Receipt = Extract<TranscriptEntry, { role: "assistant" }>;

/** How long one idle step reads replayed receipts, the same slice as the frame's render-ahead steps. */
const BACKLOG_STEP_MS = 3;
/** Receipts one step may change: the frame after it lays each of them out again. */
const BACKLOG_STEP_CHANGES = 32;

export function createChatReceipts(scope: ChatPanelScope) {
	const { options, workerEntries, liveReceipts } = scope;
	const { invalidateEntryCache, markDirty } = scope.cache;
	const { telemetryShown } = scope.workers;
	const forgetPromptRecall = (): void => {
		if (scope.promptRecallReceipt?.turnUsage) {
			delete scope.promptRecallReceipt.turnUsage.promptRecall;
			invalidateEntryCache(scope.promptRecallReceipt);
		}
		scope.promptRecallReceipt = null;
	};
	/** Read one receipt's turn from the view; it stays live until the view holds all of the turn's spend. */
	const readReceipt = (entry: Receipt, view: TelemetryView): boolean => {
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
			usage.detachedRunIds,
		);
		if (spend === null) return false;
		const changed = JSON.stringify(spend) !== JSON.stringify(usage.spend);
		if (changed) {
			invalidateEntryCache(entry);
			entry.turnUsage = { ...usage, spend };
			markDirty();
		}
		if (!runningTurns(view).has(usage.turnId) && turnHoldsCalls(view, usage.turnId, usage.callIds ?? []))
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
	 * that was a 40 ms frame over the first keystrokes. Each step reads a slice and leaves its rows to the next frame,
	 * which asks for the step after it.
	 */
	let backlog: Receipt[] = [];
	let backlogScheduled = false;
	const backlogStep = (): boolean => {
		// A view that arrived since the last step starts the backlog over from it.
		readView();
		const view = scope.receiptView;
		// A frame still owes the rows of the slice before: it asks for the next step once it has drawn them.
		if (view === null || backlog.length === 0 || scope.dirty) {
			backlogScheduled = false;
			if (scope.dirty && backlog.length > 0) options.requestRender?.();
			return false;
		}
		const deadline = performance.now() + BACKLOG_STEP_MS;
		let changes = 0;
		while (backlog.length > 0 && changes < BACKLOG_STEP_CHANGES && performance.now() < deadline) {
			const entry = backlog.pop() as Receipt;
			if (liveReceipts.has(entry) && readReceipt(entry, view)) changes += 1;
		}
		if (changes > 0) {
			backlogScheduled = false;
			options.requestRender?.();
			return false;
		}
		backlogScheduled = backlog.length > 0;
		return backlogScheduled;
	};
	let lastFleetOwned = options.fleetOwnsLiveProgress?.() === true;
	const readView = (): void => {
		const fleetOwned = options.fleetOwnsLiveProgress?.() === true;
		const fleetOwnedChanged = fleetOwned !== lastFleetOwned;
		lastFleetOwned = fleetOwned;
		const view = options.getTelemetry?.() ?? null;
		if (view === scope.receiptView && !fleetOwnedChanged) return;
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
		if (view === null || view.seeding) return;
		for (const entry of liveReceipts) {
			// The live run's receipt reads now; replayed ones, without an idle scheduler, too.
			if (options.scheduleIdle === undefined || entry.turnUsage?.replayed !== true) readReceipt(entry, view);
			else backlog.push(entry);
		}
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

	return { forgetPromptRecall, refreshReceipts, trackReceipt };
}
