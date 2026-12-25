// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { writeDiagnostic } from "../../core/diagnostics.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { telemetryBundlePath, telemetryJournalPath, telemetryRunDirectory } from "../telemetry/index.js";
import type { DispatchBundleOptions } from "./bundle-types.js";
import {
	discoverRecoverableDeliveryRunIds,
	recoverOneDelivery,
	recoverPendingDeliveries,
} from "./delivery-recovery.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { gateDecisionsDirectory } from "./gate-decisions.js";
import { endRecoveredAttempts, sealOrphanedFleetRoots } from "./ledger-recovery.js";
import { findLocalOrphans, reapLocalOrphan, recoverAbandonedRuns } from "./orphan-recovery.js";
import { sealTerminalRunJournal, settleOrphanedRunJournal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";
import { reapRemoteOrphan } from "./transport.js";
import type { RunEnvelope } from "./types.js";

interface StartupRecoveryDeps {
	readonly options: DispatchBundleOptions | undefined;
	trackDurableWrite<T>(operation: Promise<T>): Promise<T>;
	openRunLedger(): RunRegistry;
}

export function createStartupRecovery(deps: StartupRecoveryDeps) {
	const { options, trackDurableWrite, openRunLedger } = deps;
	// The ledger scan, after restart worktree recovery (start()).
	let startupRecovery: Promise<void> = Promise.resolve();
	let startupRecovered = false;

	/** Starts a boot recovery not yet started and settles once restart recovery has finished. */
	async function awaitStartupRecovery(): Promise<void> {
		if (startupRecovered) return;
		void options?.bootRecovery?.start();
		await startupRecovery;
	}

	/** Stop the local workers that outlived their dead orchestrator, so their rows can close. */
	async function reapLocalOrphans(orphans: ReturnType<typeof findLocalOrphans>): Promise<void> {
		await Promise.all(
			orphans.map((orphan) =>
				reapLocalOrphan(orphan).catch((error) => reportDispatchDiagnostic(`reap local orphan ${orphan.runId}`, error)),
			),
		);
	}

	/** Each abandoned run's record lands before its terminal row does, as a live run's does. */
	async function journalAbandoned({ unsettled }: ReturnType<typeof recoverAbandonedRuns>): Promise<void> {
		await Promise.all(
			unsettled.map(({ runId, settlement }) =>
				trackDurableWrite(settleOrphanedRunJournal(telemetryRunDirectory(pancodeStateDir(), runId), settlement)).catch(
					(error) => reportDispatchDiagnostic(`settle the journal of run ${runId}`, error),
				),
			),
		);
	}

	/**
	 * What the boot scan does for a run whose process died before this one booted, for those of `where` whose process died
	 * since. It never reloads the ledger, which would drop what this session has not persisted yet.
	 */
	async function settleDeadRuns(where: (run: Readonly<RunEnvelope>) => boolean): Promise<void> {
		await awaitStartupRecovery();
		const ledger = openRunLedger();
		await reapLocalOrphans(findLocalOrphans(ledger).filter(({ row }) => where(row)));
		const reservedRunIds = await discoverRecoverableDeliveryRunIds();
		const recovery = recoverAbandonedRuns(ledger, { where, reservedRunIds });
		await journalAbandoned(recovery);
		if (recovery.abandoned > 0 || recovery.sealed > 0) await ledger.persist();
	}

	async function recoverStartupRuns(): Promise<void> {
		// A reader may have opened the ledger before this; a sibling may have
		// settled a run since, and a scan or reconcile against that stale copy
		// would settle the run, or the assignment it answers, as abandoned. A
		// ledger that does not read skips both.
		let runLedger: RunRegistry;
		try {
			runLedger = openRunLedger();
			runLedger.reload();
		} catch (error) {
			// The person reads this as a notice in a TUI, whose session goes on without workers.
			writeDiagnostic(`No worker can start: ${error instanceof Error ? error.message : String(error)}\n`, "error");
			return;
		}
		// Symphony P10: restart recovery from durable artifacts. Reap any local
		// worker that outlived its dead parent orchestrator before scanning rows,
		// so its row settles from its journal or closes as stalled on this boot.
		try {
			await reapLocalOrphans(findLocalOrphans(runLedger));
			const stateDir = pancodeStateDir();
			// Discover all durable v1 SSH deliveries BEFORE legacy abandonment so recoverable
			// runs are reserved and never closed as stalled or handed to `reapRemoteOrphan` (#41).
			const reservedRunIds = await discoverRecoverableDeliveryRunIds(stateDir);
			// Pass seated rows with a recorded owner; `endRecoveredAttempts` enforces the single
			// `ownerState === "gone"` check (returning "unknown" for other environments) and spares live/stale-heartbeat owners.
			const seated = runLedger
				.list({
					where: (row) => row.ledgerLocator !== null && row.owner !== undefined && !reservedRunIds.has(row.id),
				})
				.map(({ id }) => id);
			const recovery = recoverAbandonedRuns(runLedger, {
				stateDir,
				reservedRunIds,
				journalUnsealed: (runId) => {
					const directory = telemetryRunDirectory(stateDir, runId);
					return existsSync(telemetryJournalPath(directory)) && !existsSync(telemetryBundlePath(directory));
				},
			});
			let configuredHosts: ReturnType<typeof effectiveSettings>["fleet"]["hosts"] = [];
			if (recovery.remoteOrphans.length > 0 || reservedRunIds.size > 0) {
				try {
					configuredHosts = effectiveSettings(options?.getSettings).fleet.hosts;
				} catch {
					// Unreadable settings skips host config lookup rather than failing boot.
				}
			}
			// Resume all reserved v1 SSH deliveries from their strongest verified durable evidence (#41).
			if (reservedRunIds.size === 1) {
				const soleRunId = [...reservedRunIds][0];
				if (soleRunId !== undefined) {
					void trackDurableWrite(
						recoverOneDelivery({
							runId: soleRunId,
							ledger: runLedger,
							deps: { stateDir, hosts: configuredHosts },
						}).catch((error) => reportDispatchDiagnostic(`SSH delivery recovery ${soleRunId}`, error)),
					);
				}
			} else if (reservedRunIds.size > 1) {
				void trackDurableWrite(
					recoverPendingDeliveries(runLedger, { stateDir, hosts: configuredHosts }).catch((error) =>
						reportDispatchDiagnostic("SSH delivery recovery", error),
					),
				);
			}
			// Reap any abandoned remote SSH workers whose orchestrator died before settling them (219b).
			if (recovery.remoteOrphans.length > 0) {
				const queue = recovery.remoteOrphans.flatMap((orphan) => {
					const host = configuredHosts.find((entry) => entry.id === orphan.hostId);
					return host ? [{ host, orphan }] : [];
				});
				const runNext = async (): Promise<void> => {
					for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
						const err = await reapRemoteOrphan(next.host, next.orphan);
						if (err !== null) reportDispatchDiagnostic(`reap remote orphan ${next.orphan.runId}`, new Error(err));
					}
				};
				void trackDurableWrite(Promise.all(Array.from({ length: Math.min(4, queue.length) }, runNext)));
			}
			await journalAbandoned(recovery);
			// A terminal row persisted before its journal's seal landed gets that seal now, and one whose run.settled never
			// landed gets the correcting record the row states before it (#434).
			const sealing = recovery.unsealed.map(({ runId, settlement }) =>
				trackDurableWrite(sealTerminalRunJournal(telemetryRunDirectory(pancodeStateDir(), runId), settlement)).catch(
					(error) => reportDispatchDiagnostic(`seal the journal of run ${runId}`, error),
				),
			);
			// Their ledger attempts end once each run's record has landed, citing it,
			// before persisting terminal rows so a second crash cannot strand open seats.
			// Failures here are reported without blocking `runLedger.persist()` below.
			await trackDurableWrite(
				Promise.all(sealing)
					.then(() =>
						endRecoveredAttempts(
							runLedger,
							new Set([
								...seated,
								...recovery.unsettled.map(({ runId }) => runId),
								...recovery.unsealed.map(({ runId }) => runId),
							]),
							pancodeStateDir(),
						),
					)
					.then(() => sealOrphanedFleetRoots(runLedger, pancodeStateDir()))
					.then((sealed) => {
						if (sealed > 0 && process.env.PANCODE_INTERACTIVE !== "1")
							process.stderr.write(`[dispatch] fleet recovery: sealed=${sealed} orphaned root(s)\n`);
					})
					.catch((error) => reportDispatchDiagnostic("recovered ledger and fleet cleanup", error)),
			);
			if (recovery.abandoned > 0 || recovery.sealed > 0) {
				await runLedger.persist();
				if (process.env.PANCODE_INTERACTIVE !== "1") {
					process.stderr.write(`[dispatch] ledger recovery: sealed=${recovery.sealed} abandoned=${recovery.abandoned}\n`);
				}
			}
			// Recover pending gate decisions once at startup (best-effort): one bad record must not
			// fail boot or block non-gate modes. Compete, review, and apply-winner still fail closed lazily.
			if (existsSync(gateDecisionsDirectory())) {
				try {
					await Promise.all(sealing);
					const { recoverPendingGateEvidence } = await import("../../tools/dispatch-gate-runs.js");
					const sessionId = options?.getSessionId?.() ?? null;
					const parentSessionId = options?.getSessionParentId?.() ?? null;
					const worktreeRoot = options?.getSettings?.()?.fleet?.worktrees?.root;
					await recoverPendingGateEvidence({
						dispatch: {
							getRun: (runId) => runLedger.get(runId),
							owner: () => ({
								sessionId,
								cwd: process.cwd(),
								...(worktreeRoot !== undefined && isAbsolute(worktreeRoot) ? { worktreeRoot } : {}),
								...(parentSessionId !== null ? { ancestorSessionIds: [parentSessionId] } : {}),
							}),
							protectedArtifactState: () => options?.getProtectedArtifactState?.() ?? { artifacts: [] },
						},
					});
				} catch (error) {
					reportDispatchDiagnostic("pending gate evidence recovery", error);
				}
			}
		} catch (error) {
			// Recovery is best-effort; a failed scan never blocks startup.
			reportDispatchDiagnostic("ledger recovery", error);
		}
	}

	/** Boot starts its worktree recovery after the first frame; the scan follows it, so abandoned rows observe the workers it terminated. */
	function beginStartupRecovery(): Promise<void> {
		const bootRecovery = options?.bootRecovery;
		startupRecovery = bootRecovery ? bootRecovery.settled.then(recoverStartupRuns) : recoverStartupRuns();
		void startupRecovery.then(() => {
			startupRecovered = true;
		});
		return startupRecovery;
	}

	return {
		awaitStartupRecovery,
		settleDeadRuns,
		beginStartupRecovery,
		get startupRecovery() {
			return startupRecovery;
		},
	};
}
