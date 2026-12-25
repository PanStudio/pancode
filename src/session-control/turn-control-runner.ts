// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TurnConstraints } from "../core/turn-constraints.js";
import { countNoun } from "../core/views/count-words.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import type { DetachedBatchRecord } from "../domains/dispatch/detached-batches.js";
import { isFleetRootId } from "../domains/dispatch/fleet-root-record.js";
import type { FleetRunLauncher } from "../domains/dispatch/fleet-run-launcher.js";
import { BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import { batchesCollectedElsewhere, collectedElsewhereLine } from "../domains/dispatch/nudges/dispatch-nudge.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import type { SessionEntry, TurnCollection } from "../domains/session/entries.js";
import {
	committedCollections,
	renderCollectedBlock,
	renderCollectedElsewhereBlock,
} from "../lib/turn-control/index.js";
import { type BackgroundWork, renderBackgroundShellResult } from "../tools/background-work.js";
import { collectRuns } from "../tools/monitor-collect.js";
import { monitorFleetRoot } from "../tools/monitor-fleet.js";
import type { ToolInvokeOptions } from "../tools/registry/contract.js";
import { truncateUtf8 } from "../tools/truncate-utf8.js";

interface TurnControlInput {
	userTurnId: string;
	/** Ended work this turn's own text already names. */
	announced?: ReadonlyArray<string>;
	signal: AbortSignal;
}
export interface TurnControlResult {
	block: string | null;
	runIds: ReadonlyArray<string>;
	delivery?: TurnCollection;
	acknowledge?(): Promise<void>;
}
export interface TurnControlRunner {
	run(input: TurnControlInput): Promise<TurnControlResult>;
}
export interface TurnControlRunnerDeps {
	dispatch: DispatchContract | undefined;
	/** In-memory background bash commands for this session; finished ones collect alongside detached batches (#58). */
	backgroundShells?: Pick<BackgroundWork, "views" | "collect" | "list">;
	getInvokeOptions?: () => ToolInvokeOptions;
	getTurnConstraints(): TurnConstraints | undefined;
	readSessionEntries?(): ReadonlyArray<SessionEntry>;
	/** Finished detached batches, and sealed model-started fleet roots nothing has collected. */
	finishedDetachedBatchIds(snapshot: ReadonlyArray<DetachedBatchRecord>): ReadonlyArray<string>;
	/** The session's fleet launcher, told when the controller collects a root. */
	fleetRuns?: Pick<FleetRunLauncher, "markCollected">;
	emitNotice(text: string, level?: "info"): void;
}

const retriedNotice = (failure: string): string =>
	`a background result could not be read, and PanCode tries again at the next turn: ${failure}`;

/**
 * Collect detached batches that finished between turns. It is the one thing the harness does before an answer.
 * A batch this session dispatched that a fork collected first is named once in the same block, so the model
 * stops treating its runs as still in the background.
 */
export function createTurnControlRunner(deps: TurnControlRunnerDeps): TurnControlRunner {
	const empty = { block: null, runIds: [] };
	/** Repeated identical collection failures (e.g. a fork blocked by a live original owner) are reported once. */
	const noticedFailures = new Map<string, string>();
	/** Work a turn's own text named; one past the byte budget is collected at a later turn and stays unannounced. */
	const announced = new Set<string>();
	return {
		async run(input) {
			for (const id of input.announced ?? []) announced.add(id);
			const dispatch = deps.dispatch;
			const backgroundShells = deps.backgroundShells;
			if (input.signal.aborted || (!dispatch && !backgroundShells)) return empty;
			try {
				const owner = dispatch !== undefined ? dispatchOwnerOf(dispatch, deps.getInvokeOptions?.().sessionId) : null;
				const snapshot = owner !== null ? (dispatch?.detached?.list({ includeCollected: true, owner }) ?? []) : [];
				// Finalize any pending ledger mark whose collector crashed after committing to its session file.
				if (dispatch !== undefined) {
					for (const batch of snapshot) {
						if (batch.collectedAt !== null && typeof batch.pendingCollector === "string") {
							await dispatch.detached?.markCollected(batch.id, batch.pendingCollector).catch(() => {
								// Best-effort ledger finalization; another session or turn can retry if the ledger is busy.
							});
						}
					}
				}
				const allowCollect = deps.getTurnConstraints() === undefined;
				const ready = dispatch !== undefined && allowCollect ? deps.finishedDetachedBatchIds(snapshot) : [];
				const readyShellViews = allowCollect ? (backgroundShells?.views().filter((view) => view.terminal >= 1) ?? []) : [];
				if (snapshot.length === 0 && ready.length === 0 && readyShellViews.length === 0) return empty;
				const views =
					dispatch !== undefined && owner !== null && snapshot.length > 0
						? batchesCollectedElsewhere(dispatch, owner.sessionId, snapshot)
						: [];
				if (views.length === 0 && ready.length === 0 && readyShellViews.length === 0) return empty;
				const acknowledge = async (id: string, notice: boolean): Promise<void> => {
					if (dispatch === undefined || owner === null) return;
					try {
						if (notice) await dispatch.detached?.markOwnerTold?.(id);
						else if (isFleetRootId(id)) deps.fleetRuns?.markCollected(id);
						else if ((await dispatch.detached?.markCollected(id, owner.sessionId))?.collectedAt == null)
							throw new Error("the batch remains open");
					} catch (error) {
						deps.emitNotice(
							`background run ${id} could not be marked as read, and PanCode tries again at the next turn: ${error instanceof Error ? error.message : String(error)}`,
						);
					}
				};
				// The session append is the commit point. If the process stopped before
				// the ledger caught up, repair the mark without inserting the block again.
				const committed =
					ready.length > 0 || views.length > 0
						? committedCollections(deps.readSessionEntries?.() ?? [])
						: new Map<string, string>();
				for (const id of ready) if (committed.has(id)) await acknowledge(id, false);
				for (const view of views) if (committed.has(view.id)) await acknowledge(view.id, true);
				const batchIds = ready.filter((id) => !committed.has(id));
				const activeBatchIds = new Set(batchIds);
				for (const id of noticedFailures.keys()) if (!activeBatchIds.has(id)) noticedFailures.delete(id);
				const notices = views.filter((view) => !committed.has(view.id));
				const delivery: TurnCollection = { batchIds: [], notices: notices.map((view) => view.id) };
				const ownership = owner !== null ? dispatchOwnership(owner) : null;
				const runIds: string[] = [];
				let unannouncedRuns = 0;
				const rendered: string[] = [];
				let resultBytes = 0;
				const failures: string[] = [];
				let failedCount = 0;
				let newFailedCount = 0;
				if (dispatch !== undefined && ownership !== null) {
					for (const batchId of batchIds) {
						if (input.signal.aborted) return empty;
						// Admit the crossing batch whole and leave the rest for the next turn.
						if (resultBytes >= BATCH_RESULT_BYTES) break;
						try {
							const fleet = isFleetRootId(batchId);
							const outcome = fleet
								? await monitorFleetRoot({
										rootId: batchId,
										mode: "collect",
										timeoutMs: 0,
										signal: input.signal,
										ownership,
									})
								: await collectRuns({ dispatch }, batchId, [], ownership, input.signal);
							if (outcome.kind !== "ok") throw new Error(outcome.message);
							if (outcome.details?.complete !== true) throw new Error(`batch ${batchId} has not finished`);
							const known = runIds.length;
							if (fleet) runIds.push(batchId);
							else if (Array.isArray(outcome.details.runs))
								for (const run of outcome.details.runs) {
									if (run !== null && typeof run === "object" && typeof run.runId === "string") runIds.push(run.runId);
								}
							if (!announced.has(batchId)) unannouncedRuns += runIds.length - known;
							rendered.push(outcome.output);
							noticedFailures.delete(batchId);
							delivery.batchIds.push(batchId);
							resultBytes += Buffer.byteLength(outcome.output) + 2; // include the join separator
						} catch (error) {
							// Failures are not fitted results. Bound their diagnostics without starving later ready batches.
							failedCount++;
							const detail = truncateUtf8(
								`batch ${batchId}: ${error instanceof Error ? error.message : String(error)}`,
								960,
								"…",
							);
							if (noticedFailures.get(batchId) === detail) continue;
							noticedFailures.set(batchId, detail);
							newFailedCount++;
							if (failures.length < 4) failures.push(detail);
						}
					}
				}
				const collectedShellIds: string[] = [];
				let skippedShellCount = 0;
				if (backgroundShells !== undefined && readyShellViews.length > 0) {
					const shellsById = new Map(backgroundShells.list().map((shell) => [shell.id, shell]));
					const truncationMarker = "\n[background shell output truncated to batch budget]";
					const truncationMarkerBytes = Buffer.byteLength(truncationMarker);
					for (const view of readyShellViews) {
						if (input.signal.aborted) return empty;
						const remaining = Math.max(0, BATCH_RESULT_BYTES - resultBytes);
						if (remaining === 0) break;
						const shell = shellsById.get(view.id);
						if (shell === undefined || shell.state !== "finished" || shell.result === undefined) {
							skippedShellCount++;
							continue;
						}
						// Shell ids live in memory only (#58): read the settled result during preparation and mark it
						// collected only in `acknowledge()` once the turn commits, keeping `sh-<n>` out of `delivery.batchIds`.
						const rawOutput = renderBackgroundShellResult(shell, shell.result);
						const output =
							Buffer.byteLength(rawOutput) <= remaining
								? rawOutput
								: remaining > truncationMarkerBytes
									? truncateUtf8(rawOutput, remaining - truncationMarkerBytes, truncationMarker)
									: truncateUtf8(rawOutput, remaining, "");
						rendered.push(output);
						collectedShellIds.push(view.id);
						resultBytes += Buffer.byteLength(output) + 2; // include the join separator
					}
				}
				if (input.signal.aborted) return empty;
				if (newFailedCount > failures.length) failures.push(`${newFailedCount - failures.length} more batch(es)`);
				const blocks: string[] = [];
				if (rendered.length > 0) {
					const left = batchIds.length + readyShellViews.length - rendered.length - failedCount - skippedShellCount;
					for (const failure of failures) rendered.push(`Collection unavailable for ${failure}`);
					if (left > 0) rendered.push(`${left} more finished batch(es) follow at the next turn boundary.`);
					blocks.push(renderCollectedBlock(rendered.join("\n\n")));
				} else if (failures.length) deps.emitNotice(retriedNotice(failures.join("; ")));
				if (notices.length) {
					const { block, count } = renderCollectedElsewhereBlock(notices.map(collectedElsewhereLine));
					delivery.notices.length = count;
					if (count) blocks.push(block);
				}
				if (!blocks.length) return empty;
				const commands = collectedShellIds.filter((id) => !announced.has(id)).length;
				const collected = [
					...(unannouncedRuns > 0 ? [countNoun(unannouncedRuns, "background run")] : []),
					...(commands > 0 ? [countNoun(commands, "background command")] : []),
				].join(" and ");
				const hasDelivery = delivery.batchIds.length > 0 || delivery.notices.length > 0;
				return {
					block: blocks.join("\n\n"),
					runIds,
					...(hasDelivery ? { delivery } : {}),
					async acknowledge() {
						if (collected.length > 0) deps.emitNotice(`${collected} finished, and Panos has the results`, "info");
						for (const id of delivery.batchIds) await acknowledge(id, false);
						for (const id of delivery.notices) await acknowledge(id, true);
						for (const id of collectedShellIds) backgroundShells?.collect(id);
					},
				};
			} catch (error) {
				if (!input.signal.aborted) deps.emitNotice(retriedNotice(error instanceof Error ? error.message : String(error)));
				return empty;
			}
		},
	};
}
