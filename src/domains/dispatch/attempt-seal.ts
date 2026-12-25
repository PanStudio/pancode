// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative, resolve as resolvePath } from "node:path";
import { discardIdleTaskWorktree, recordTaskWorktreeRemote, settleTaskWorktree } from "../../tools/task-worktree.js";
import { LEFT_UNCOMMITTED_LIST_LIMIT } from "../../tools/worktree-commit.js";
import {
	type AcceptedWorkerSlates,
	recordAcceptedWorkerSlates,
	recordHostVerificationClaims,
	snapshotAcceptedWorkerSlates,
} from "../claims/index.js";
import { mergeFlowRestrictions } from "../safety/information-flow.js";
import { endAttemptSeat } from "./attempt-ledger.js";
import type { FinalizingAttempt, LandedSettlement } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { runSettlementReceiptFields, sealRouteResolution } from "./bundle-support.js";
import { changedCheckoutPaths, scopeCheckoutChangedPaths } from "./checkout-changes.js";
import { type HomeDeliveryRecord, readHomeDeliveryRecord, updateHomeDeliveryRecord } from "./delivery-state.js";
import { syncDeliveryStatusSnapshot } from "./delivery-status.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { classifyFailure, hostComponentRemedy, isContextOverflowFailure } from "./failure-classification.js";
import {
	cleanupFleetChangeReturn,
	pristineTaskWorktreeRemote,
	releaseRemoteTaskWorktree,
} from "./fleet-change-return.js";
import type { RunVerdict } from "./grading.js";
import { resolveRunTerminalReason, runStatusForOutcome } from "./outcome.js";
import { flushRunFeed } from "./run-feed.js";
import { verificationWithHostVerdict } from "./run-findings.js";
import { emitTerminalDispatchEvent, sealTaskWorktreeReceipt } from "./run-finish.js";
import { idleBuilderOutcome } from "./run-outcome-detail.js";
import { settleRunResult } from "./run-settlement.js";
import type { RunEnvelope } from "./types.js";
import { cloneValidationGrounding } from "./validation-grounding.js";
import type { WriteBoundaryAttributionDowngrade } from "./write-boundary.js";
import { recordedLimitationsFromEntries } from "./write-root-requests.js";

export async function sealAttemptReceipt(rt: DispatchRuntime, attempt: FinalizingAttempt, settling: LandedSettlement) {
	const sshDelivery = attempt.worker.delivery;
	try {
		return await sealAttemptReceiptBody(rt, attempt, settling);
	} finally {
		sshDelivery?.releaseClaim();
	}
}

async function sealAttemptReceiptBody(rt: DispatchRuntime, attempt: FinalizingAttempt, settling: LandedSettlement) {
	const { context } = rt;
	const { firstNotice, recordConnectionOutcome } = rt.core;
	const sshDelivery = attempt.worker.delivery;
	const verifiedDelivery = sshDelivery?.getVerifiedMeta() ?? null;
	let worktreeReceipt = settling.worktreeReceipt;
	const {
		activeRun,
		buildReceiptDraft,
		callUsage,
		checkoutBaseline,
		closeRunJournal,
		envelope,
		finalizing,
		finishContractEntries,
		runRegistryRef,
		lifecycle,
		placed,
		remoteReturn,
		req,
	} = attempt;
	const {
		assurance,
		capturedOutput,
		checkoutAfter,
		checkoutBefore,
		claimReleased,
		endedAt,
		evidence,
		finalCallUsage,
		gradeContract,
		hostVerification,
		hypothesisBindings,
		observedRunEffects,
		result,
		sealedResultContractFact,
		steering,
		validationGrounding,
	} = settling;

	if (settling.graded.qualityGateFailure) evidence.qualityGateFailure = true;
	if (settling.graded.retryObligation !== null) evidence.obligationUnmet = settling.graded.retryObligation;
	const runVerdict: RunVerdict = {
		version: 1,
		obligation: gradeContract.obligation,
		rules: settling.graded.rules,
		assurance,
	};
	const status = runStatusForOutcome(settling.finalOutcome);
	const failureClass = classifyFailure(
		evidence,
		result,
		settling.finalOutcome,
		attempt.outcomeCode,
		attempt.providerErrorMessage,
	);
	const contextOverflow = isContextOverflowFailure(
		failureClass,
		result,
		attempt.outcomeCode,
		attempt.providerErrorMessage,
	);
	let receiptResult = result;
	// A host worker missing an SDK component names the install for its own
	// machine; the operator runs the client command that installs it there.
	if (failureClass === "deterministic-task" && placed.kind !== "local") {
		if (attempt.failureMessage !== undefined)
			attempt.failureMessage = hostComponentRemedy(attempt.failureMessage, placed.id);
		if (settling.finalDetail !== null) settling.finalDetail = hostComponentRemedy(settling.finalDetail, placed.id);
		if (typeof receiptResult.stderrTail === "string")
			receiptResult = { ...receiptResult, stderrTail: hostComponentRemedy(receiptResult.stderrTail, placed.id) };
	}
	const receiptDraft = buildReceiptDraft(
		receiptResult,
		endedAt,
		status,
		settling.finalOutcome,
		settling.finalDetail,
		capturedOutput,
		steering,
		sealedResultContractFact,
		validationGrounding === null ? null : cloneValidationGrounding(validationGrounding),
		observedRunEffects,
	);
	receiptDraft.verdict = runVerdict;
	// What the run's limitation calls recorded, which its own report can leave out (row 371).
	const recordedLimitationCalls = recordedLimitationsFromEntries(finishContractEntries, settling.hostRemovals);
	if (recordedLimitationCalls.length > 0) receiptDraft.recordedLimitations = recordedLimitationCalls;
	const terminal = resolveRunTerminalReason(evidence, attempt.outcomeCode);
	attempt.resolvedTerminal = terminal;
	Object.assign(receiptDraft, runSettlementReceiptFields(terminal, callUsage?.snapshot()));
	if (checkoutBaseline !== null) {
		if (checkoutAfter !== null && checkoutAfter.root === checkoutBaseline.root) {
			receiptDraft.checkoutChanges = {
				cwd: checkoutBaseline.root,
				changedPaths: scopeCheckoutChangedPaths({
					root: checkoutBaseline.root,
					changedPaths: changedCheckoutPaths(checkoutBaseline, checkoutAfter),
					cwd: lifecycle.cwd,
					runtimeKind: lifecycle.runtimeKind,
					writeRecordComplete: observedRunEffects.writeRecordComplete,
					mutatedPaths: observedRunEffects.mutatedPaths,
					...(req.intent?.writeRoots !== undefined ? { writeRoots: req.intent.writeRoots } : {}),
				}),
				attribution: "observed-delta",
			};
		}
	}
	if (hostVerification !== undefined) {
		receiptDraft.hostVerification = hostVerification;
		receiptDraft.verification = verificationWithHostVerdict(receiptDraft.verification, hostVerification);
	}
	if (settling.refusedPackageChecks.length > 0) {
		receiptDraft.refusedPackageChecks = settling.refusedPackageChecks;
	}
	if (remoteReturn && worktreeReceipt) {
		// The remote commit's byproducts stay on the host, so the local commit never saw them.
		const remoteLeft = attempt.remoteImport?.leftUncommitted;
		const localLeft = worktreeReceipt.leftUncommitted;
		worktreeReceipt = {
			...worktreeReceipt,
			...(remoteLeft !== undefined
				? {
						leftUncommitted: {
							count: remoteLeft.count + (localLeft?.count ?? 0),
							paths: [...remoteLeft.paths, ...(localLeft?.paths ?? [])].slice(0, LEFT_UNCOMMITTED_LIST_LIMIT),
						},
					}
				: {}),
			detail: [
				worktreeReceipt.detail,
				`SSH return from ${placed.id}: branch ${remoteReturn.worktree.branch}, path ${remoteReturn.worktree.path}, commit ${attempt.remoteImport?.commit ?? "not imported"}; remote work preserved unless the guarded local application succeeds`,
			]
				.filter(Boolean)
				.join("; "),
		};
	}
	worktreeReceipt = sealTaskWorktreeReceipt(
		{ context },
		req,
		envelope.id,
		worktreeReceipt,
		settling.accounted,
		receiptDraft,
	);
	// The harness read its own files unreconciled; the operator owns them and hears once per process.
	const peerStale = lifecycle.peerStale;
	if (
		peerStale !== undefined &&
		lifecycle.projectContext.peerInstructions?.delivery === "coexist" &&
		firstNotice(`peer-stale\0${peerStale.message}`)
	) {
		context.bus.emit("run.scope_notice_raised", {
			code: "peer_instructions_stale",
			level: "warning",
			agentId: req.agentId,
			runId: envelope.id,
			files: peerStale.files,
			stale: peerStale.stale,
			message: peerStale.message,
		});
	}
	// A hypothesis slate the worker wrote enters the log only once the host accepted the run into the project
	// (#406): a merged task worktree's changed paths, or the observed writes of a run in the checkout that
	// settled succeeded; nothing the worker reported is used. The bytes are read here, in the same synchronous
	// step that accepted the run, and recorded after the receipt is sealed only while the files still hold them.
	let acceptedSlates: AcceptedWorkerSlates = [];
	const checkoutChanges = receiptDraft.checkoutChanges;
	const acceptedPaths =
		settling.finalOutcome !== "succeeded"
			? []
			: req.taskWorktree !== undefined
				? worktreeReceipt?.applied === true
					? (worktreeReceipt.changedPaths ?? []).map((path) => resolvePath(req.taskWorktree?.root ?? lifecycle.cwd, path))
					: []
				: checkoutChanges !== undefined && checkoutBefore !== null
					? checkoutChanges.changedPaths.map((path) => resolvePath(checkoutChanges.cwd, path))
					: [...observedRunEffects.mutatedPaths];
	if (acceptedPaths.some((path) => path.endsWith(".json"))) {
		try {
			acceptedSlates = snapshotAcceptedWorkerSlates({
				projectCwd: req.taskWorktree?.root ?? lifecycle.cwd,
				paths: acceptedPaths,
			});
		} catch (error) {
			reportDispatchDiagnostic(`read hypothesis slates for ${envelope.id}`, error);
		}
	}
	const ledgerPatch: Partial<RunEnvelope> = {
		status,
		outcome: settling.finalOutcome,
		outcomeCode: attempt.outcomeCode,
		outcomeDetail: receiptDraft.outcomeDetail ?? settling.finalDetail,
		...(steering.length > 0 ? { steering: steering.map((entry) => ({ ...entry })) } : {}),
		endedAt,
		exitCode: receiptDraft.exitCode,
		spend: receiptDraft.spend,
		spendSums: receiptDraft.spendSums,
		sessionShellHash: receiptDraft.sessionShellHash ?? null,
		dynamicHash: receiptDraft.dynamicHash ?? null,
		...(activeRun.heartbeatAt ? { heartbeatAt: rt.heartbeat.heartbeatIso(activeRun.heartbeatAt) } : {}),
	};
	if (attempt.runJournal === undefined) throw new Error(`run ${envelope.id} has no run journal to settle in`);
	const receipt = await settleRunResult(
		runRegistryRef,
		envelope.id,
		sealRouteResolution(receiptDraft, attempt.routeResolution),
		ledgerPatch,
		attempt.runJournal,
		{
			terminal,
			processExitCode: result.exitCode,
			frameType: result.channelFailure ?? null,
			usage: finalCallUsage?.facts,
			...(attempt.reportedRepairRounds !== undefined ? { repairRounds: attempt.reportedRepairRounds } : {}),
			...(verifiedDelivery !== null
				? {
						delivery: {
							deliveryId: verifiedDelivery.meta.deliveryId,
							rootDigest: verifiedDelivery.rootDigest,
						},
					}
				: {}),
		},
	);
	// Host-verified reproduce and numeric-compare verdicts become claims in the operator's project, keyed by the
	// sealed receipt (#406). Awaited so a headless run cannot exit first; a failed write never fails the run.
	if (receipt.hostVerification !== undefined && receipt.hostVerification.checks.length > 0) {
		try {
			await recordHostVerificationClaims({
				runId: receipt.runId,
				receiptDigest: receipt.digest,
				checks: receipt.hostVerification.checks,
				projectCwd: req.taskWorktree?.root ?? lifecycle.cwd,
				...(hypothesisBindings !== undefined ? { hypotheses: hypothesisBindings } : {}),
			});
		} catch (error) {
			reportDispatchDiagnostic(`record claims for ${envelope.id}`, error);
		}
	}
	if (acceptedSlates.length > 0) {
		try {
			const ingested = await recordAcceptedWorkerSlates({
				runId: receipt.runId,
				receiptDigest: receipt.digest,
				projectCwd: req.taskWorktree?.root ?? lifecycle.cwd,
				slates: acceptedSlates,
			});
			if (ingested.drifted.length > 0)
				reportDispatchDiagnostic(
					`record hypotheses for ${envelope.id}`,
					new Error(
						`not recorded, changed after the host accepted the run: ${ingested.drifted.map((path) => relative(lifecycle.cwd, path) || path).join(", ")}`,
					),
				);
		} catch (error) {
			reportDispatchDiagnostic(`record hypotheses for ${envelope.id}`, error);
		}
	}
	if (attempt.ledgerSeat !== null) {
		const carried = mergeFlowRestrictions(attempt.spec.flowRestrictions, receipt.safety?.flowRestrictions);
		endAttemptSeat(attempt.ledgerSeat, receipt, (carried?.restrictions.length ?? 0) > 0);
	}
	// Two independent ways a run's write record can fail to be a closed
	// list, and either one files it as `null` rather than as an empty
	// one. The difference decides whether the write boundary may clear a
	// path it did not see this run touch.
	//
	// The telemetry axis is whether the events were seen at all: a
	// subprocess runtime publishes no tool events, and a partial trail
	// has its holes exactly where an unobserved write would sit.
	//
	// The opacity axis is whether the events that were seen say enough.
	// A run that called bash, verify, dispatch, or steer to a clean exit
	// could have written through a channel no argument names, so nothing
	// in the checkout can be cleared on the strength of its absence from
	// the set. That run's window keeps today's blame-the-whole-diff
	// behaviour; a run that never touched such a tool keeps the
	// protection.
	const toolTelemetryComplete = receipt.safety?.toolTelemetry?.coverage === "complete";
	const downgrades: WriteBoundaryAttributionDowngrade[] = observedRunEffects.writeRecordDowngrades.map((entry) => ({
		reason: entry.reason,
		tool: entry.tool,
		toolCallId: entry.toolCallId,
		runId: envelope.id,
		stepId: null,
	}));
	if (!toolTelemetryComplete) {
		downgrades.push({
			reason: "incomplete_tool_telemetry",
			tool: null,
			toolCallId: null,
			runId: envelope.id,
			stepId: null,
		});
	}
	rt.runs.recordRunWriteAttribution(envelope.id, {
		recorded: [...observedRunEffects.mutatedPaths],
		complete: toolTelemetryComplete && observedRunEffects.writeRecordComplete,
		downgrades,
	});
	// No result leaves before its run.settled is on disk. Startup recovery ends the row from that record, so the row's own
	// write holds nothing up; nor does the slot of a success nothing continues, whose worker has exited.
	void rt.runs.persistLedgerInBackground(runRegistryRef, envelope.id);
	if (
		settling.finalOutcome === "succeeded" &&
		evidence.obligationUnmet === undefined &&
		!rt.retry.writeRootPark.isStaged(envelope.id)
	)
		rt.runs.releaseMemberCapacityDurably(rt.control.controlRootOf(envelope.id));
	if (worktreeReceipt?.applied === true && req.taskWorktree !== undefined) {
		try {
			// v1 SSH deliveries never delete a user's remote checkout automatically (#41).
			if (remoteReturn && attempt.remoteImport && sshDelivery === undefined) {
				await cleanupFleetChangeReturn(remoteReturn, attempt.remoteImport);
			}
		} catch (cleanupError) {
			reportDispatchDiagnostic(`clean applied task worktree ${req.taskWorktree.runId}`, cleanupError);
		}
	} else if (req.taskWorktree !== undefined && !claimReleased) {
		// The run is over and its worktree stays for the operator (preserve
		// mode, a failed run, a refused merge). Saying so on the claim keeps
		// restart recovery from reading it as a crash.
		try {
			// A canceled run that never produced work leaves nothing to keep. An idle builder that left its
			// obligation unmet keeps the tree until the retry decision below, since its retry runs in it.
			if (
				!(
					(settling.finalOutcome === "canceled" ||
						(idleBuilderOutcome(attempt.outcomeCode) &&
							evidence.obligationUnmet === undefined &&
							!rt.retry.writeRootPark.isStaged(envelope.id))) &&
					discardIdleTaskWorktree(req.taskWorktree)
				)
			) {
				settleTaskWorktree(req.taskWorktree, settling.accounted);
			}
		} catch (settleError) {
			reportDispatchDiagnostic(`settle task worktree ${req.taskWorktree.runId}`, settleError);
		}
	}
	if (remoteReturn && req.taskWorktree !== undefined && worktreeReceipt?.applied !== true && sshDelivery === undefined) {
		// The host side of a run that did not land here: a kept branch records it for its later land or discard, and
		// anything else is released now. The host keeps whatever the worker left that the stamp does not cover.
		const imported = attempt.remoteImport;
		const hostId = remoteReturn.host.id;
		const stamp =
			imported !== undefined
				? { hostId, commit: imported.commit, untracked: imported.untracked }
				: pristineTaskWorktreeRemote(hostId, req.taskWorktree.base);
		let recorded = false;
		if (imported !== undefined) {
			try {
				recordTaskWorktreeRemote(req.taskWorktree, stamp);
				recorded = true;
			} catch {
				// The local claim is gone (discarded here), so nothing waits on the host side.
			}
		}
		if (!recorded) {
			const note = await releaseRemoteTaskWorktree(req.taskWorktree, stamp, [remoteReturn.host]);
			if (note !== null) reportDispatchDiagnostic(`release task worktree ${req.taskWorktree.runId}`, new Error(note));
		}
	}
	recordConnectionOutcome(
		envelope.id,
		lifecycle.connection.connection.id,
		lifecycle.connection.runtime.id,
		lifecycle.connection.wireModelId,
		status,
		receipt.exitCode,
		failureClass,
	);
	attempt.connectionOutcomeRecorded = true;
	rt.heartbeat.recordHostChannelOutcome(activeRun, settling.finalOutcome, failureClass, settling.finalDetail);
	if (result.remoteCleanupIncomplete === true) activeRun.remoteCleanupIncomplete = true;
	// A terminal event's readers show the sealed record, so the seal lands first with the feed's last rows in it.
	rt.runs.journalBridge?.closeFeed(settling.finalOutcome, receipt.outcomeDetail, {
		runId: envelope.id,
		agentId: req.agentId,
		exitCode: receipt.exitCode,
	});
	await Promise.all([closeRunJournal(), flushRunFeed(envelope.id)]);
	if (sshDelivery !== undefined && verifiedDelivery !== null) {
		try {
			if (readHomeDeliveryRecord(sshDelivery.stateDir, envelope.id) !== null) {
				const checksState =
					hostVerification?.status === "verified"
						? ("passed" as const)
						: hostVerification?.status === "rejected"
							? ("failed" as const)
							: ("not-run" as const);
				updateHomeDeliveryRecord(sshDelivery.stateDir, envelope.id, (current) => {
					const next: HomeDeliveryRecord = { ...current, phase: "sealed" };
					const { snapshot } = syncDeliveryStatusSnapshot(next, { checks: checksState });
					return { ...next, status: snapshot };
				});
			}
		} catch (deliveryErr) {
			reportDispatchDiagnostic(`update SSH delivery sealed status for ${envelope.id}`, deliveryErr);
		}
		try {
			const receiptOutcome = await sshDelivery.sendSignedReceipt();
			if (!receiptOutcome.ok) {
				reportDispatchDiagnostic(`deliver signed SSH receipt for ${envelope.id}`, new Error(receiptOutcome.reason));
			}
		} catch (receiptError) {
			reportDispatchDiagnostic(`deliver signed SSH receipt for ${envelope.id}`, receiptError);
		}
	}
	rt.runs.active.delete(envelope.id);
	rt.runs.accumulateFinalizedTotals(receipt);
	attempt.terminalEventEmitted = true;
	emitTerminalDispatchEvent({ context }, finalizing, receipt, settling.finalOutcome);
	const continues = rt.retry.completeAssignmentAttempt(
		activeRun,
		receipt,
		settling.finalOutcome,
		receipt.outcomeDetail ?? settling.finalDetail,
		failureClass,
		contextOverflow,
		evidence.obligationUnmet,
		attempt.providerWait,
	);
	attempt.assignmentCompleted = true;
	// The idle tree kept above goes once no retry will run in it.
	if (
		!continues &&
		idleBuilderOutcome(attempt.outcomeCode) &&
		evidence.obligationUnmet !== undefined &&
		req.taskWorktree !== undefined &&
		worktreeReceipt?.applied !== true &&
		!claimReleased
	) {
		try {
			discardIdleTaskWorktree(req.taskWorktree);
		} catch (discardError) {
			reportDispatchDiagnostic(`discard idle task worktree ${req.taskWorktree.runId}`, discardError);
		}
	}
	return receipt;
}
