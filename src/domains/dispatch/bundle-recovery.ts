// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { ownerInSameEnvironment, ownerState } from "../../core/process-identity.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { telemetryBundlePath, telemetryJournalPath, telemetryRunDirectory } from "../telemetry/index.js";
import type { DispatchBundleOptions } from "./bundle-types.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { gateDecisionsDirectory } from "./gate-decisions.js";
import { endRecoveredAttempts, sealOrphanedFleetRoots } from "./ledger-recovery.js";
import { findLocalOrphans, reapLocalOrphan, recoverAbandonedRuns } from "./orphan-recovery.js";
import { sealTerminalRunJournal, settleOrphanedRunJournal } from "./run-telemetry.js";
import type { RunRegistry } from "./state.js";
import { reapRemoteOrphan } from "./transport.js";

interface StartupRecoveryDeps {
	readonly options: DispatchBundleOptions | undefined;
	trackDurableWrite<T>(operation: Promise<T>): Promise<T>;
}

export function createStartupRecovery(deps: StartupRecoveryDeps) {
	const { options, trackDurableWrite } = deps;
	// The ledger scan, after restart worktree recovery (start()).
	let startupRecovery: Promise<void> = Promise.resolve();
	let startupRecovered = false;

	/** Starts a boot recovery not yet started and settles once restart recovery has finished. */
	async function awaitStartupRecovery(): Promise<void> {
		if (startupRecovered) return;
		void options?.bootRecovery?.start();
		await startupRecovery;
	}

	async function recoverStartupRuns(runLedger: RunRegistry): Promise<void> {
		// The ledger was read before the first frame; a sibling may have settled
		// a run since, and a scan or reconcile against that stale copy would
		// settle the run, or the assignment it answers, as abandoned. A ledger
		// that no longer reads skips both.
		try {
			runLedger.reload();
		} catch (error) {
			reportDispatchDiagnostic("ledger recovery", error);
			return;
		}
		// Symphony P10: restart recovery from durable artifacts. Reap any local
		// worker that outlived its dead parent orchestrator before scanning rows,
		// so its row settles from its journal or closes as stalled on this boot.
		try {
			const localOrphans = findLocalOrphans(runLedger);
			if (localOrphans.length > 0) {
				await Promise.all(
					localOrphans.map((orphan) =>
						reapLocalOrphan(orphan).catch((error) => reportDispatchDiagnostic(`reap local orphan ${orphan.runId}`, error)),
					),
				);
			}
			// Only rows whose recorded owner is proven gone in this environment enter the broad seated scan;
			// live processes whose heartbeat went stale (laptop sleep, SIGSTOP) and legacy ownerless rows are not touched here.
			const goneOwners = new Map<string, boolean>();
			const isOwnerGoneHere = (owner: NonNullable<ReturnType<RunRegistry["list"]>[number]["owner"]>): boolean => {
				const key = `${owner.host}\0${owner.env ?? ""}\0${owner.pid}\0${owner.birthToken ?? ""}\0${owner.pidNs ?? ""}\0${owner.bootId ?? ""}`;
				let gone = goneOwners.get(key);
				if (gone === undefined) {
					gone = ownerInSameEnvironment(owner) && ownerState(owner) === "gone";
					goneOwners.set(key, gone);
				}
				return gone;
			};
			const seated = runLedger
				.list({ where: (row) => row.ledgerLocator !== null && row.owner !== undefined && isOwnerGoneHere(row.owner) })
				.map(({ id }) => id);
			const recovery = recoverAbandonedRuns(runLedger, {
				journalUnsealed: (runId) => {
					const directory = telemetryRunDirectory(pancodeStateDir(), runId);
					return existsSync(telemetryJournalPath(directory)) && !existsSync(telemetryBundlePath(directory));
				},
			});
			// Reap any abandoned remote SSH workers whose orchestrator died before settling them (219b).
			if (recovery.remoteOrphans.length > 0) {
				let configuredHosts: ReturnType<typeof effectiveSettings>["fleet"]["hosts"] = [];
				try {
					configuredHosts = effectiveSettings(options?.getSettings).fleet.hosts;
				} catch {
					// Unreadable settings skips remote orphan reaping rather than failing boot.
				}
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
			// Each abandoned run's record lands before its terminal row does, as a live run's does.
			await Promise.all(
				recovery.unsettled.map(({ runId, settlement }) =>
					trackDurableWrite(settleOrphanedRunJournal(telemetryRunDirectory(pancodeStateDir(), runId), settlement)).catch(
						(error) => reportDispatchDiagnostic(`settle the journal of run ${runId}`, error),
					),
				),
			);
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
	function beginStartupRecovery(runLedger: RunRegistry): Promise<void> {
		const bootRecovery = options?.bootRecovery;
		startupRecovery = bootRecovery
			? bootRecovery.settled.then(() => recoverStartupRuns(runLedger))
			: recoverStartupRuns(runLedger);
		void startupRecovery.then(() => {
			startupRecovered = true;
		});
		return startupRecovery;
	}

	return {
		awaitStartupRecovery,
		beginStartupRecovery,
		get startupRecovery() {
			return startupRecovery;
		},
	};
}
