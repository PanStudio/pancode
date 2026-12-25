// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative, resolve as resolvePath } from "node:path";
import { relativePathEscapes } from "../../core/path-containment.js";
import { ToolNames } from "../../core/tool-names.js";
import { contractDeclaresTaskGates, extractTaskGates } from "../../tools/verify/task-gates.js";
import { validateRecipeResult } from "../agents/result-contract.js";
import {
	builderReportFinish,
	mutationReportFailures,
	reportedCheckCommand,
} from "../agents/result-contract-builder-report.js";
import { nodeResultContractFilesystem } from "../agents/result-contract-filesystem.js";
import type { ActionClass } from "../safety/action-classifier.js";
import { activeRunAborted, moveActiveRun, stopEvidence } from "./active-run-state.js";
import { workerHasNetworkPosture } from "./admission-scope.js";
import type { AttemptSettlementState, FinalizingAttempt } from "./attempt-state.js";
import { confirmWorkerFailures } from "./attempt-verify.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { awaitEventDrain, recordFinalRunTimingAndDrops } from "./bundle-support.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { dispatchResultContract } from "./execution-role.js";
import {
	type FleetChangeImport,
	type FleetChangeReturn,
	importFleetChanges,
	importStagedFleetChanges,
} from "./fleet-change-return.js";
import { gateVerdictFactsOf } from "./gate-decisions.js";
import { type GradeContract, type GradeFacts, type GradeVerdict, grade } from "./grading.js";
import { WALL_HANDBACK_REPORTED, wallHandbackOutcomeDetail } from "./handback.js";
import { resolveObligation } from "./obligation.js";
import { type RunTerminationEvidence, resolveRunOutcome, resultContractWasDue } from "./outcome.js";
import type { HostRemoveOutcome } from "./remove-requests.js";
import {
	applyRemoveRequest,
	formatRemoveRefusal,
	REMOVE_LIMITATION_REASON,
	removeRequestFromEntries,
} from "./remove-requests.js";
import { assessDispatchFinishContract } from "./run-finish.js";
import {
	hasDurableFinalOutput,
	malformedWorkerStdoutLineCount,
	resolveTrustedOutcomeCodes,
} from "./run-outcome-detail.js";
import {
	blockedStateChangingCalls,
	blockedWriteAttempts,
	executedCalls,
	observationCalls,
	snapshotUnfinishedTools,
	summarizeToolActivity,
} from "./tool-stats.js";
import type { RunResultContractFact } from "./types.js";
import {
	describeUngroundedValidations,
	groundClaimedValidations,
	groundGateCheck,
	invalidatesQuality,
	readOnlyObservationNote,
	type ValidationGroundingInput,
} from "./validation-grounding.js";
import { countCheckingCalls } from "./worker-event-fold.js";
import {
	recordedLimitationsFromEntries,
	resolveWriteRootRequest,
	writeRootRequestDetail,
	writeRootRequestFromEntries,
} from "./write-root-requests.js";

async function importAttemptRemoteChanges(input: {
	remoteReturn: FleetChangeReturn;
	placedId: string;
	sshDelivery: FinalizingAttempt["worker"]["delivery"];
	verifiedDelivery: ReturnType<NonNullable<FinalizingAttempt["worker"]["delivery"]>["getVerifiedMeta"]>;
	authoredPaths: Iterable<string> | null;
	writeBoundaries: ReadonlyArray<string>;
	protectedArtifactPaths: ReadonlyArray<string>;
	remoteAgentId: string | undefined;
	allowMutate: boolean;
}): Promise<{
	imported?: FleetChangeImport;
	changeReturnFailure: string | null;
	unaccountedWorkNote: string | null;
}> {
	const { remoteReturn, placedId, sshDelivery, verifiedDelivery } = input;
	const mappedProtectedPaths = input.protectedArtifactPaths.map((artifactPath) => {
		const rel = relative(remoteReturn.worktree.root, artifactPath);
		return relativePathEscapes(rel) ? artifactPath : resolvePath(remoteReturn.worktree.path, rel);
	});
	try {
		if (sshDelivery !== undefined && verifiedDelivery !== null) {
			const imported = await importStagedFleetChanges({
				stateDir: sshDelivery.stateDir,
				runId: sshDelivery.runId,
				deliveryId: sshDelivery.deliveryId,
				rootDigest: verifiedDelivery.rootDigest,
				worktree: remoteReturn.worktree,
				writeRoots: input.writeBoundaries,
				protectedPaths: mappedProtectedPaths,
				...(verifiedDelivery.workManifest !== null ? { expectedManifest: verifiedDelivery.workManifest } : {}),
				allowMutate: input.allowMutate,
			});
			if (imported.unaccountedWork === true) {
				return {
					imported,
					changeReturnFailure: null,
					unaccountedWorkNote: `SSH delivery reported ${imported.unreturnedCount ?? "some"} unreturned or unaccounted item(s) on remote ${placedId} checkout ${remoteReturn.worktree.path}; automatic merge withheld and remote checkout preserved`,
				};
			}
			if (imported.applyPhase === "held") {
				return {
					imported,
					changeReturnFailure: `SSH staged work return held: ${imported.applyReason ?? "local task worktree drifted"}; both local and staged copies preserved.`,
					unaccountedWorkNote: null,
				};
			}
			return { imported, changeReturnFailure: null, unaccountedWorkNote: null };
		}
		const imported = await importFleetChanges(
			remoteReturn,
			input.authoredPaths,
			input.writeBoundaries,
			mappedProtectedPaths,
			input.remoteAgentId,
		);
		return { imported, changeReturnFailure: null, unaccountedWorkNote: null };
	} catch (error) {
		return {
			changeReturnFailure: `SSH change return failed: ${error instanceof Error ? error.message : String(error)}. Remote ${placedId} branch ${remoteReturn.worktree.branch} at ${remoteReturn.worktree.path} is preserved.`,
			unaccountedWorkNote: null,
		};
	}
}

export async function gradeAttemptResult(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	settling: AttemptSettlementState,
) {
	const { getProtectedArtifactState, recordingJournal, safety } = rt.core;
	const {
		activeRun,
		callUsage,
		envelope,
		escalationCounts,
		eventPump,
		finishContractEntries,
		grantAttempt,
		inFlightTools,
		runRegistryRef,
		lifecycle,
		outputCapture,
		placed,
		remoteReturn,
		req,
		runEffects,
		snapshotSteeringProvenance,
		telemetryIngestionErrorsOf,
		timing,
		tokenMeter,
		toolStats,
		toolTelemetryCoverageOf,
		trustedOutcomeCodes,
		trustedOutcomeDetails,
		verifyCalls,
		workerDone,
	} = attempt;

	const result = await workerDone;
	moveActiveRun(activeRun, { type: "exited" });
	// #425: stop board traffic as soon as the process settles, before receipt work awaits.
	attempt.unsubscribeAgentLedger?.();
	attempt.unsubscribeAgentLedger = null;
	recordingJournal.gap(envelope.id, result.droppedDisplayFrames ?? 0);
	// The receipt reads meters the domain pump fills. Finalization
	// always waits (bounded by the drain grace) for the pump to finish
	// the source stream, whether or not an external consumer ever
	// subscribed, so a fast worker cannot seal a zero-token receipt.
	const drained = await awaitEventDrain(eventPump.done);
	if (!drained) {
		attempt.runJournal?.gap("writer-drop");
		callUsage?.gap();
		recordingJournal.gap(envelope.id, 1);
		attempt.toolTelemetryIngestionErrors += 1;
		reportDispatchDiagnostic(`run ${envelope.id}`, new Error("event stream did not drain before run finalization"));
	}
	const malformedFrames = malformedWorkerStdoutLineCount(result);
	const lostCallFrames = malformedFrames + (result.evidenceIncomplete !== undefined ? 1 : 0);
	if (lostCallFrames > 0) {
		// An unparseable line is an invalid record; a trail a signal or an undrained lane cut short dropped
		// whatever the worker still held (#434).
		if (malformedFrames > 0) attempt.runJournal?.gap("invalid-record", malformedFrames);
		if (result.evidenceIncomplete !== undefined) attempt.runJournal?.gap("writer-drop");
		callUsage?.gap(lostCallFrames);
	}
	// Only a drained stream can show an attempt will never settle; a late frame would settle it twice (#434).
	if (drained) attempt.runJournal?.settleCalls(callUsage?.settleOpen("internal") ?? []);
	const finalCallUsage = callUsage?.snapshot();
	if (finalCallUsage) tokenMeter.usage = finalCallUsage;
	rt.grants.workerApprovalWindows.settleRun(envelope.id);
	rt.grants.dropAdoptedAsks(envelope.id);
	// The worker is gone: every grant it held settles now, after its last
	// execution report drained. Retries run as new attempts with new requests.
	if (grantAttempt !== undefined) {
		rt.grants.grantBroker.revokeRun(envelope.id, "the worker exited", { final: true });
		rt.grants.grantRunFallbacks.delete(envelope.id);
	}
	const endedAt = recordFinalRunTimingAndDrops(envelope.id, eventPump, timing, runRegistryRef);
	const sshDelivery = attempt.worker.delivery;
	const verifiedDelivery = sshDelivery?.getVerifiedMeta() ?? null;
	const evidence: RunTerminationEvidence = {
		exitCode: result.exitCode ?? null,
		...stopEvidence(activeRun.state),
		channelFailure: result.channelFailure ?? null,
		foundDead: result.foundDead === true,
		timedOut: false,
		permissionFailure: false,
		policyDenied: null,
		stopReason: null,
	};
	let { outcome, detail } = resolveRunOutcome(evidence);
	if (sshDelivery !== undefined && verifiedDelivery === null && outcome === "succeeded") {
		// v1 SSH deliveries require verified `@pancode-detach-exited/3` coverage before grading as succeeded (#41).
		evidence.channelFailure = evidence.channelFailure ?? "ssh_link";
		const unresolved = resolveRunOutcome(evidence);
		outcome = unresolved.outcome;
		detail =
			"SSH delivery ended without verified @pancode-detach-exited/3 final metadata coverage; remote spool retained";
		attempt.failureMessage = detail;
	}
	// The process's end, then one grader over what the host observed (DESIGN 4.8, fleet M9).
	let terminationDetail = detail;
	if (detail === "permission_required" && attempt.permissionDenialDetail !== null) {
		terminationDetail = `${detail}; ${attempt.permissionDenialDetail}`;
		attempt.failureMessage = attempt.permissionDenialDetail;
	}
	// The stream drained above, so this is the run's whole write record.
	let observedRunEffects = runEffects.snapshot();
	// The commit keeps byproducts out only on the strength of a complete
	// tool trail. A subprocess runtime publishes no tool events and a
	// partial trail has holes where a write would sit, so either one cannot
	// tell a file the worker made from a byproduct and commits every
	// untracked file instead of dropping the worker's own. The remote
	// commit of an independent SSH checkout and the local task commit
	// both take this one answer.
	let authoredPaths =
		toolTelemetryCoverageOf(telemetryIngestionErrorsOf(result), snapshotUnfinishedTools(inFlightTools).length) ===
		"complete"
			? observedRunEffects.mutatedPaths
			: null;
	let changeReturnFailure: string | null = null;
	let stagedUnaccountedWorkNote: string | null = null;
	if (remoteReturn && outcome === "succeeded") {
		const importedResult = await importAttemptRemoteChanges({
			remoteReturn,
			placedId: placed.id,
			sshDelivery,
			verifiedDelivery,
			authoredPaths,
			writeBoundaries: lifecycle.pathScope.writeBoundaries,
			protectedArtifactPaths: getProtectedArtifactState().artifacts.map((artifact) => artifact.path),
			remoteAgentId: lifecycle.runRole === "builder" ? lifecycle.recipe?.id : undefined,
			allowMutate: !activeRunAborted(activeRun.state) && outcome === "succeeded",
		});
		if (importedResult.imported !== undefined) attempt.remoteImport = importedResult.imported;
		changeReturnFailure = importedResult.changeReturnFailure;
		stagedUnaccountedWorkNote = importedResult.unaccountedWorkNote;
	}
	// DESIGN 4.5: the wall clock asked this worker for its report, and it exits 0 only once it has answered. That answer
	// came before the deadline, so the run is graded on it like any other; one stopped without it stays timed_out.
	const reportedInTime = outcome === "succeeded" && trustedOutcomeCodes.delete("worker_run_timeout");
	const resolvedOutcomeCode = resolveTrustedOutcomeCodes(trustedOutcomeCodes);
	// Carry out admitted `limitation(reason: "remove")` requests on the host
	// before measuring mutated paths, running host checks, or committing the
	// task worktree. Doing this here keeps exact-file sandboxes tight while
	// letting deletion-only runs settle as real changes.
	let hostRemovals: HostRemoveOutcome | null = null;
	if (
		outcome === "succeeded" &&
		resolvedOutcomeCode.code === null &&
		!lifecycle.readOnly &&
		!activeRunAborted(activeRun.state) &&
		changeReturnFailure === null
	) {
		const removeRequest = removeRequestFromEntries(finishContractEntries);
		if (removeRequest !== null) {
			const removalCwd = req.taskWorktree?.path ?? req.candidateWorktree?.path ?? lifecycle.cwd;
			hostRemovals = applyRemoveRequest({
				req,
				cwd: removalCwd,
				readOnlyPaths: attempt.spec.sandbox?.readOnlyPaths ?? [],
				request: removeRequest,
			});
			if (hostRemovals.applied.length > 0) {
				for (let index = 0; index < hostRemovals.applied.length; index += 1) {
					const removed = hostRemovals.applied[index];
					if (removed === undefined) continue;
					const lifecycleTarget = resolvePath(lifecycle.cwd, removed.relativePath);
					const callId = `host-remove:${envelope.id}:${index}`;
					runEffects.start(callId, ToolNames.Edit, { path: lifecycleTarget });
					runEffects.checkOutcome(callId, "ok");
					runEffects.finish(callId, false);
					if (removed.absolutePath !== lifecycleTarget) {
						const worktreeCallId = `host-remove:${envelope.id}:${index}:worktree`;
						runEffects.start(worktreeCallId, ToolNames.Edit, { path: removed.absolutePath });
						runEffects.checkOutcome(worktreeCallId, "ok");
						runEffects.finish(worktreeCallId, false);
					}
				}
				observedRunEffects = runEffects.snapshot();
				if (authoredPaths !== null) authoredPaths = observedRunEffects.mutatedPaths;
			}
		}
	}
	const hostRemovedPaths = hostRemovals?.applied.map((entry) => entry.relativePath) ?? [];
	const finishContract = assessDispatchFinishContract(
		{ safety },
		{
			req,
			runId: envelope.id,
			cwd: lifecycle.cwd,
			entries: finishContractEntries,
			assistantText: attempt.finishContractAssistantText,
			assistantTurnId: attempt.finishContractAssistantTurnId,
			gitHelpers: runEffects.gitHelpers,
			...(hostRemovedPaths.length > 0 ? { hostRemovedPaths } : {}),
		},
	);
	// Words appended to the graded detail: they inform the operator and decide nothing.
	const detailNotes: string[] = [];
	if (stagedUnaccountedWorkNote !== null) detailNotes.push(stagedUnaccountedWorkNote);
	if (result.remoteEnd !== undefined) detailNotes.push(result.remoteEnd);
	if (reportedInTime) detailNotes.push(WALL_HANDBACK_REPORTED);
	if (resolvedOutcomeCode.conflict !== null) {
		reportDispatchDiagnostic(`run ${envelope.id}`, new Error(resolvedOutcomeCode.conflict));
		detailNotes.push(resolvedOutcomeCode.conflict);
	}
	// The exit code alone says a contract ran out of repairs, not why.
	// The worker's own reason is what separates a model that cannot
	// meet a grounding rule from a prompt that asks for the impossible.
	const workerCodeDetail =
		resolvedOutcomeCode.code === null ? undefined : trustedOutcomeDetails.get(resolvedOutcomeCode.code);
	// DESIGN 4.5 (fleet M8): the host, not the worker's line written at the handback, says whether a report came back.
	const wallHandback =
		resolvedOutcomeCode.code === "worker_run_timeout"
			? wallHandbackOutcomeDetail({
					reported: hasDurableFinalOutput(outputCapture.snapshot()),
					unfinishedTools: snapshotUnfinishedTools(inFlightTools),
					runningAtStop: attempt.callsAtAbort,
					hostStopped: evidence.abortCause === "timeout",
					hostSignals: result.hostSignals ?? [],
					exitCode: result.exitCode ?? null,
					signal: result.signal ?? null,
				})
			: undefined;
	const appliedResultContract = dispatchResultContract(req, lifecycle.recipe) ?? null;
	const classifyTool = (tool: string): ActionClass => safety.classify({ tool }).actionClass;
	const mutatedPathCount =
		finishContract !== null
			? finishContract.assessment.mutatedPaths.length
			: hostRemovedPaths.length > 0
				? hostRemovedPaths.length
				: null;
	// DESIGN 4.8: what the result must rest on, from the run's role. A gate's read roots are what it may read.
	const gradeContract: GradeContract = {
		role: lifecycle.runRole,
		obligation: resolveObligation(lifecycle.runRole, appliedResultContract?.kind ?? null, req.intent?.readRoots ?? []),
		contractKind: appliedResultContract?.kind ?? null,
		toolLaneObserved: lifecycle.runtimeKind !== "subprocess",
		...(req.gate?.packet !== undefined ? { packet: req.gate.packet.ids } : {}),
		...(req.gate?.packet?.verified !== undefined ? { verifiedChecks: req.gate.packet.verified } : {}),
	};
	const gradeFacts: GradeFacts = {
		termination: { outcome, detail: terminationDetail },
		changeReturnFailure,
		workerCode: {
			code: resolvedOutcomeCode.code,
			...(workerCodeDetail !== undefined ? { detail: workerCodeDetail } : {}),
		},
		...(wallHandback !== undefined ? { wallHandback } : {}),
		finishGateEngaged: finishContract?.rigor === "high" && finishContract.assessment.kind === "engage",
		blockedWrites: blockedWriteAttempts(toolStats, classifyTool, mutatedPathCount),
	};
	settling.graded = grade(gradeContract, gradeFacts);
	const applyGrade = (next: GradeVerdict): void => {
		settling.graded = next;
		settling.finalOutcome = next.outcome;
		attempt.outcomeCode = next.outcomeCode;
		settling.finalDetail = next.detail;
		if (next.messageChanged && next.detail !== null) attempt.failureMessage = next.detail;
	};
	settling.finalOutcome = settling.graded.outcome;
	settling.finalDetail = settling.graded.detail;
	applyGrade(settling.graded);
	// A write worker that stopped to ask for wider write roots changed
	// nothing; whether the assignment continues is the request's decision.
	let writeRootRequest: string | null = null;
	const askedWriteRoots =
		settling.finalOutcome === "succeeded" && gradeContract.role === "builder" && mutatedPathCount === 0
			? writeRootRequestFromEntries(finishContractEntries)
			: null;
	if (askedWriteRoots !== null) {
		const resolution = resolveWriteRootRequest(req, askedWriteRoots);
		const routable = resolution.ok && req.mainGrantRoute?.kind === "yield" && typeof req.ownerSessionId === "string";
		if (resolution.ok && routable) rt.retry.writeRootPark.stage(envelope.id, resolution.request);
		writeRootRequest = writeRootRequestDetail(askedWriteRoots, resolution, routable);
	}
	// Close steering provenance before taking receipt snapshots. A late
	// acknowledgement after the bounded drain cannot race the sealed facts.
	const steering = snapshotSteeringProvenance();
	const capturedOutput = outputCapture.snapshot();
	const finalText = capturedOutput?.state === "final" ? capturedOutput.text : null;
	if (
		settling.finalOutcome === "succeeded" &&
		gradeContract.role === "builder" &&
		appliedResultContract?.kind === "mutation-report" &&
		observedRunEffects.mutationObserved
	) {
		// A red inside a longer command line is known only from the report. The report picks the check the host runs; the
		// host's own two runs decide (#77).
		const { notRunChecks, checkOutcomes, failedBashChecks } = observedRunEffects;
		const reported = mutationReportFailures(appliedResultContract, finalText, notRunChecks, checkOutcomes);
		const failures = new Map([
			...reported.map((name) => [name, reportedCheckCommand(name)] as const),
			...(failedBashChecks ?? []),
		]);
		const baselineFailures = await confirmWorkerFailures(rt, attempt, failures);
		if (baselineFailures.size) observedRunEffects = { ...observedRunEffects, baselineFailures };
	}
	const resultContract = validateRecipeResult({
		contract: appliedResultContract,
		reachedTerminalResult: resultContractWasDue(
			settling.finalOutcome,
			attempt.outcomeCode,
			attempt.refusalLimit === "reported",
		),
		output: finalText,
		outputTruncated: capturedOutput?.truncated === true,
		cwd: lifecycle.cwd,
		networkAllowed:
			workerHasNetworkPosture(lifecycle.admission) ||
			lifecycle.connection.runtime.externalAgentLoop?.network === "externally-governed-unobserved",
		observedRunEffects,
		filesystem: nodeResultContractFilesystem(),
	});
	const resultValidation = resultContract?.applicable === true ? resultContract.validation : null;
	// Same grounding E7 applied to mutatedPaths, one field over. The
	// typed validators derive quality from the report's own words: the
	// verifier's from its verdict alone, the mutation report's from
	// whether *any* command ran rather than the named one. A claim with
	// no matching execution is not correctness evidence, so it seals
	// unmeasured and says which claim it was.
	const freshness = runEffects.checkFreshness();
	const groundingInput: ValidationGroundingInput = {
		contractKind: appliedResultContract?.kind ?? null,
		output: finalText,
		// The wider set, matching the wider vocabulary the claim side reads
		// under. A run that verified with `git diff` or `npx vitest` did
		// check something, and calling that claim ungrounded is the same
		// false-confidence defect pointed the other way. The strict set
		// stays where a match opens a gate, in the result contract's
		// measured judgement above.
		// Only checks on the final tree ground a passing claim; earlier checks stay in snapshot().verificationCommands
		// for history readers and surface as stale-after-edit when a later mutation invalidated them (264, 264b).
		executedCommands: freshness.verificationCommands,
		unattributableCommands: observedRunEffects.unattributableVerificationCommands,
		// Only verify runs on the final tree ground a claim by check id or resolved command (bt-9, bt-27c).
		verifyRuns: freshness.verifyRuns,
		...(freshness.staleVerifyRuns !== undefined ? { staleVerifyRuns: freshness.staleVerifyRuns } : {}),
		...(freshness.staleVerificationCommands !== undefined ? { staleCommands: freshness.staleVerificationCommands } : {}),
		executedCheckingCalls: countCheckingCalls(toolStats, verifyCalls.calls),
		toolLaneObserved: gradeContract.toolLaneObserved,
		// The worker derived the same gates from the same task text.
		...(contractDeclaresTaskGates(appliedResultContract?.kind) ? { taskGates: extractTaskGates(req.task).gates } : {}),
		readOnly: lifecycle.readOnly,
	};
	const validationGrounding = groundClaimedValidations(groundingInput);
	const observationNote = readOnlyObservationNote(groundingInput, validationGrounding);
	const activity = summarizeToolActivity(toolStats, classifyTool);
	// A limitation the run recorded is a typed declaration whether or not the finish contract kept its words: an
	// assessment of a run that changed nothing carries no evidence, and an empty list is not "none recorded".
	// A "remove" request carried out in full by the host is no longer an open limitation; refused paths stay recorded.
	const openLimitationCalls = recordedLimitationsFromEntries(finishContractEntries, hostRemovals);
	const nonRemoveLimitationCount = (toolStats.get(ToolNames.Limitation)?.ok ?? 0) - (hostRemovals?.callCount ?? 0);
	const recordedLimitations =
		openLimitationCalls.length > 0
			? openLimitationCalls.map((item) =>
					item.reason === REMOVE_LIMITATION_REASON
						? item.scope
						: `limitation recorded: ${item.scope} (reason=${item.reason})`,
				)
			: nonRemoveLimitationCount > 0
				? ["a limitation was recorded"]
				: [];
	// The typed reason beside each entry, so grading never parses the text above; an untyped fallback reads "unknown".
	const recordedLimitationReasons =
		openLimitationCalls.length > 0
			? openLimitationCalls.map((item) => item.reason)
			: recordedLimitations.map(() => "unknown");
	const report = builderReportFinish(appliedResultContract, finalText);
	const rawCompletion = report?.completion ?? null;
	const completion =
		hostRemovals !== null && hostRemovals.refused.length > 0
			? rawCompletion === null
				? {
						state: "partly_done" as const,
						limitations: hostRemovals.refused.map((refusal) => ({
							what: formatRemoveRefusal(refusal),
							why: "blocked_by_policy" as const,
						})),
						remaining: [],
						unverified: [],
					}
				: rawCompletion.state === "done"
					? { ...rawCompletion, state: "partly_done" as const }
					: rawCompletion
			: rawCompletion;
	gradeFacts.handback = {
		finalOutput: hasDurableFinalOutput(capturedOutput),
		resultContract:
			resultContract === null
				? null
				: resultValidation === null
					? { conformance: "not-reached", reason: null }
					: { conformance: resultValidation.conformance, reason: resultValidation.reason ?? null },
	};
	gradeFacts.work = {
		activity:
			lifecycle.runtimeKind === "subprocess"
				? null
				: {
						executed: executedCalls(activity),
						observations: observationCalls(toolStats, classifyTool),
						mutatingSucceeded: activity.mutatingSucceeded || hostRemovedPaths.length > 0,
						storeWritten: activity.storeWritten === true,
					},
		mutatedPathCount,
		blockedStateChanging: blockedStateChangingCalls(toolStats, classifyTool),
		escalations: {
			denied: escalationCounts.denied,
			...(attempt.escalationDeniedBy !== undefined ? { deniedBy: attempt.escalationDeniedBy } : {}),
			timedOut: escalationCounts.timedOut,
		},
		recordedLimitations: recordedLimitations.length > 0 ? recordedLimitations : [],
		recordedLimitationReasons,
		writeRootRequest,
		completion,
		// A claim is unmet evidence only when no checking call ran at all; a name that matched no command lowers quality.
		ungroundedChecks:
			validationGrounding !== null && invalidatesQuality(validationGrounding) ? validationGrounding.ungrounded : [],
		gateVerdict: gateVerdictFactsOf(appliedResultContract, finalText, (claim) =>
			groundGateCheck(
				{
					executedCommands: freshness.verificationCommands,
					verifyRuns: freshness.verifyRuns,
				},
				claim,
			),
		),
	};
	applyGrade(grade(gradeContract, gradeFacts));
	let sealedResultContractFact: RunResultContractFact | null =
		resultContract === null
			? null
			: validationGrounding !== null && invalidatesQuality(validationGrounding) && resultContract.fact.quality === "pass"
				? { ...resultContract.fact, quality: "unmeasured" }
				: resultContract.fact;
	// FX-19: a run owing evidence it did not gather grades fail, so retry and summaries count it.
	if (settling.graded.qualityFail && sealedResultContractFact !== null)
		sealedResultContractFact = { ...sealedResultContractFact, quality: "fail" };
	if (validationGrounding !== null && validationGrounding.ungrounded.length > 0)
		detailNotes.push(describeUngroundedValidations(validationGrounding));
	if (observationNote !== null && sealedResultContractFact?.quality === "pass") {
		sealedResultContractFact = { ...sealedResultContractFact, quality: "unmeasured" };
		detailNotes.push(observationNote);
	}
	settling.sealedResultContractFact = sealedResultContractFact;
	// Host verification and attended landing can outlive the worker by minutes (#20).
	const refreshCancellation = (): void => {
		if (!activeRunAborted(activeRun.state) || evidence.abortedByOperator) return;
		Object.assign(evidence, stopEvidence(activeRun.state));
		gradeFacts.termination = resolveRunOutcome(evidence);
		applyGrade(grade(gradeContract, gradeFacts));
	};
	return {
		refreshCancellation,
		result,
		finalCallUsage,
		endedAt,
		evidence,
		observedRunEffects,
		authoredPaths,
		hostRemovals,
		detailNotes,
		appliedResultContract,
		gradeContract,
		gradeFacts,
		reportsNoTask: report?.reportsNoTask ?? false,
		applyGrade,
		steering,
		capturedOutput,
		finalText,
		resultValidation,
		validationGrounding,
	};
}
