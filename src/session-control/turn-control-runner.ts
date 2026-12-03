// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import type { TurnConstraints } from "../core/turn-constraints.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { isFleetRootId } from "../domains/dispatch/fleet-root-record.js";
import type { FleetRunLauncher } from "../domains/dispatch/fleet-run-launcher.js";
import { BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import { batchesCollectedElsewhere, collectedElsewhereLine } from "../domains/dispatch/nudges/dispatch-nudge.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import type { TurnControlRecord, TurnFacts } from "../lib/turn-control/index.js";
import {
	decide,
	decisionHash,
	factsDigest,
	renderCollectedBlock,
	renderCollectedElsewhereBlock,
} from "../lib/turn-control/index.js";
import { collectDetachedBatch } from "../tools/monitor-collect.js";
import { monitorFleetRoot } from "../tools/monitor-fleet.js";
import type { ToolInvokeOptions } from "../tools/registry/contract.js";
import { truncateUtf8 } from "../tools/truncate-utf8.js";

interface TurnControlInput {
	userTurnId: string;
	signal: AbortSignal;
}
export interface TurnControlRunner {
	run(input: TurnControlInput): Promise<{ block: string | null; record: TurnControlRecord }>;
}
export interface TurnControlRunnerDeps {
	getSettings(): Readonly<PancodeSettings>;
	dispatch: DispatchContract | undefined;
	getInvokeOptions?: () => ToolInvokeOptions;
	getTurnConstraints(): TurnConstraints | undefined;
	/** Finished detached batches, and sealed model-started fleet roots nothing has collected. */
	finishedDetachedBatchIds(): ReadonlyArray<string>;
	/** The session's fleet launcher, told when the controller collects a root. */
	fleetRuns?: Pick<FleetRunLauncher, "markCollected">;
	emitNotice(text: string): void;
}

/**
 * Collect detached batches that finished between turns. It is the one thing the harness does before an answer.
 * A batch this session dispatched that a fork collected first is named once in the same block, so the model
 * stops treating its runs as still in the background.
 */
export function createTurnControlRunner(deps: TurnControlRunnerDeps): TurnControlRunner {
	const tellCollectedElsewhere = async (): Promise<string | null> => {
		const dispatch = deps.dispatch;
		if (!dispatch) return null;
		let views: ReturnType<typeof batchesCollectedElsewhere>;
		try {
			views = batchesCollectedElsewhere(dispatch, deps.getInvokeOptions?.().sessionId);
		} catch {
			return null;
		}
		if (views.length === 0) return null;
		for (const view of views) {
			try {
				await dispatch.detached?.markOwnerTold?.(view.id);
			} catch {
				/* Best effort: an unrecorded notice is repeated next turn, never lost. */
			}
		}
		return renderCollectedElsewhereBlock(views.map(collectedElsewhereLine));
	};
	const withElsewhere = (block: string | null, elsewhere: string | null): string | null =>
		elsewhere === null ? block : block === null ? elsewhere : `${block}\n\n${elsewhere}`;
	return {
		async run(input) {
			const started = performance.now();
			const facts: TurnFacts = {
				explicitConstraints: deps.getTurnConstraints() !== undefined,
				finishedDetachedBatchIds: deps.finishedDetachedBatchIds(),
			};
			const decision = decide(facts, deps.getSettings().turnControl);
			const record: TurnControlRecord = {
				version: 1,
				turnId: input.userTurnId,
				factsDigest: factsDigest(facts),
				decision,
				decisionHash: decisionHash(decision),
				executed: null,
			};
			if (input.signal.aborted) return { block: null, record: { ...record, executed: { refused: "canceled" } } };
			const elsewhere = await tellCollectedElsewhere();
			if (decision.kind !== "collect") return { block: elsewhere, record };
			try {
				if (!deps.dispatch) throw new Error("detached collection is unavailable");
				const monitorDeps = { dispatch: deps.dispatch };
				const ownership = dispatchOwnership(dispatchOwnerOf(monitorDeps.dispatch, deps.getInvokeOptions?.().sessionId));
				const rendered: string[] = [];
				const runIds: string[] = [];
				let resultBytes = 0;
				const failures: string[] = [];
				let failedCount = 0;
				for (const batchId of decision.batchIds) {
					if (input.signal.aborted) throw new Error("canceled");
					// Collect marks a batch before returning. Admit the crossing batch whole (under two batch caps
					// total, plus framing) and leave the rest unmarked for the next turn.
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
									...(deps.fleetRuns !== undefined ? { onCollected: deps.fleetRuns.markCollected } : {}),
								})
							: await collectDetachedBatch(monitorDeps, batchId, ownership);
						if (outcome.kind !== "ok") throw new Error(outcome.message);
						if (fleet) {
							if (outcome.details?.complete !== true) throw new Error(`fleet root ${batchId} has not sealed`);
							runIds.push(batchId);
						} else if (outcome.details?.complete !== true || outcome.details.collected !== true) {
							throw new Error(`batch ${batchId} is not durably collected`);
						} else if (Array.isArray(outcome.details.runs))
							for (const run of outcome.details.runs) {
								if (run !== null && typeof run === "object" && typeof run.runId === "string") runIds.push(run.runId);
							}
						rendered.push(outcome.output);
						resultBytes += Buffer.byteLength(outcome.output) + 2; // include the join separator
					} catch (error) {
						// Failures are not fitted results. Bound their diagnostics without starving later ready batches.
						failedCount++;
						if (failures.length < 4)
							failures.push(
								truncateUtf8(`batch ${batchId}: ${error instanceof Error ? error.message : String(error)}`, 960, "…"),
							);
					}
				}
				if (input.signal.aborted) throw new Error("canceled");
				if (failedCount > failures.length) failures.push(`${failedCount - failures.length} more batch(es)`);
				if (rendered.length === 0) throw new Error(failures.join("; "));
				const left = decision.batchIds.length - rendered.length - failedCount;
				deps.emitNotice(`[Collected] ${rendered.length} batch(es)`);
				for (const failure of failures) rendered.push(`Collection unavailable for ${failure}`);
				if (left > 0) rendered.push(`${left} more finished batch(es) follow at the next turn boundary.`);
				const block = renderCollectedBlock(rendered.join("\n\n"));
				return {
					block: withElsewhere(block, elsewhere),
					record: { ...record, executed: { runIds, blockChars: block.length, durationMs: performance.now() - started } },
				};
			} catch (error) {
				const message = input.signal.aborted ? "canceled" : error instanceof Error ? error.message : String(error);
				if (!input.signal.aborted) deps.emitNotice(`[Collected] unavailable: ${message}`);
				return {
					block: input.signal.aborted ? null : elsewhere,
					record: { ...record, executed: { refused: message } },
				};
			}
		},
	};
}
