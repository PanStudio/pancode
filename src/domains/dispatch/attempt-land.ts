// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative } from "node:path";
import { heldLandCardPin, landHeldTaskBranch } from "../../tools/task-land.js";
import {
	applyTaskWorktree,
	discardTaskWorktree,
	settleTaskWorktree,
	withStrayWrites,
} from "../../tools/task-worktree.js";
import { mergeDestination, previewTaskWorktree, type TaskWorktreePreview } from "../../tools/task-worktree-preview.js";
import { WORKTREE_COMMIT_REFUSED } from "../../tools/task-worktree-reasons.js";
import { protectedPathsChangedByWorktreeBranch } from "../../tools/worktree-branch-diff.js";
import { mutationReportFailures, resultContractAuthorship } from "../agents/result-contract-builder-report.js";
import { activeRunAborted, moveActiveRun } from "./active-run-state.js";
import type { FinalizingAttempt, VerifiedSettlement } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { attendedMergeNeedsLandCard } from "./bundle-support.js";
import { type ApplyIntentRecord, readApplyIntent, recordDeliveryLandingIntent } from "./delivery-return.js";
import { type HomeDeliveryRecord, updateHomeDeliveryRecord } from "./delivery-state.js";
import { syncDeliveryStatusSnapshot } from "./delivery-status.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { lifecycleMergeRoots } from "./envelope-stage.js";
import { grade } from "./grading.js";
import { mergeCardCauseNote } from "./merge-card.js";
import { landCardClause, partialResultDetail, taskWorktreeCommitMessage } from "./merge-gate.js";
import { accountUnappliedTaskWorktree, snapshotUnappliedTaskWorktree } from "./run-finish.js";
import type { RunResultDraft } from "./types.js";

export async function landAttemptWorktree(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	settling: VerifiedSettlement,
) {
	const { getProtectedArtifactState } = rt.core;
	const { options } = rt;
	let worktreeReceipt: RunResultDraft["worktree"];
	let worktreeDiscarded = settling.worktreeDiscarded;
	let claimReleased = settling.claimReleased;
	let landingFailure = settling.landingFailure;
	let operatorMerged = settling.operatorMerged;
	const { activeRun, lifecycle, req } = attempt;
	const {
		appliedResultContract,
		applyGrade,
		assuranceFact,
		assuranceHeld,
		authoredPaths,
		cappedPartial,
		capturedOutput,
		detailNotes,
		failedVerification,
		gradeContract,
		gradeFacts,
		hostVerification,
		landingAttempted,
		mergeGateInput,
		mergeWithheld,
		notedDetail,
		observedRunEffects,
		onAccounted,
		refusedPackageChecks,
		resultValidation,
		withheldDetail,
		withheldVerdict,
	} = settling;

	if (
		req.taskWorktree !== undefined &&
		!activeRunAborted(activeRun.state) &&
		(settling.finalOutcome === "succeeded" || failedVerification || cappedPartial || assuranceHeld)
	) {
		const authorship =
			appliedResultContract !== null && resultValidation?.conformance !== "fail"
				? resultContractAuthorship(appliedResultContract, capturedOutput?.state === "final" ? capturedOutput.text : null)
				: null;
		// A report without a commitMessage still lands a readable subject: the
		// worker's summary, else the task it was given, never only the run id.
		const taskCommitMessage = taskWorktreeCommitMessage({
			task: req.task,
			partial: cappedPartial,
			commitMessage: authorship?.commitMessage ?? null,
			summary: authorship?.summary ?? null,
		});
		const protectedPaths = getProtectedArtifactState().artifacts.map((artifact) => artifact.path);
		// In an attended session, never auto-merge onto the operator's checkout without the Land card (item 200).
		const attendedMergeNeedsCard =
			!mergeWithheld &&
			!failedVerification &&
			!cappedPartial &&
			!assuranceHeld &&
			attendedMergeNeedsLandCard(
				req.apply,
				options?.operatorAsk?.available() === true,
				rt.core.withLiveAutonomy(rt.core.getEffectiveSettings()),
			);
		const commitAgentId = lifecycle.runRole === "builder" ? lifecycle.recipe?.id : undefined;
		const sshDelivery = attempt.worker.delivery;
		const verifiedDelivery = sshDelivery?.getVerifiedMeta() ?? null;
		let existingDeliveryIntent: ApplyIntentRecord | null = null;
		if (sshDelivery !== undefined) {
			try {
				existingDeliveryIntent = readApplyIntent(sshDelivery.stateDir, attempt.envelope.id);
			} catch (intentErr) {
				reportDispatchDiagnostic(`read delivery apply intent ${attempt.envelope.id}`, intentErr);
			}
		}
		const deliveryWithholdsMerge =
			sshDelivery !== undefined &&
			(attempt.remoteImport?.unaccountedWork === true ||
				attempt.remoteImport?.applyPhase === "held" ||
				existingDeliveryIntent?.phase === "held" ||
				verifiedDelivery?.workManifest?.unaccountedWork === true ||
				verifiedDelivery?.workManifest?.complete === false);
		const apply =
			mergeWithheld ||
			deliveryWithholdsMerge ||
			attendedMergeNeedsCard ||
			failedVerification ||
			cappedPartial ||
			assuranceHeld
				? "preserve"
				: (req.apply ?? "merge");
		if (deliveryWithholdsMerge && (req.apply ?? "merge") === "merge" && !mergeWithheld) {
			detailNotes.push(
				`automatic merge withheld for branch ${req.taskWorktree.branch}: SSH work delivery reported unaccounted, incomplete, or held work`,
			);
		}
		if (sshDelivery !== undefined && apply === "merge") {
			try {
				recordDeliveryLandingIntent({
					stateDir: sshDelivery.stateDir,
					runId: attempt.envelope.id,
					phase: "planned",
				});
			} catch (intentErr) {
				reportDispatchDiagnostic(`write delivery landing intent ${attempt.envelope.id}`, intentErr);
			}
		}
		// Once the host starts applying to the source checkout it cannot promise to undo it (#20).
		if (apply === "merge") moveActiveRun(activeRun, { type: "seal" });
		worktreeReceipt = await applyTaskWorktree({
			worktree: req.taskWorktree,
			apply,
			protectedPaths,
			commitMessage: taskCommitMessage,
			...(commitAgentId !== undefined ? { agentId: commitAgentId } : {}),
			authoredPaths,
			...lifecycleMergeRoots(lifecycle.envelope),
			onAccounted,
		});
		worktreeReceipt = withStrayWrites(worktreeReceipt, req.taskWorktree, observedRunEffects.mutatedPaths);
		if (worktreeReceipt.reason === WORKTREE_COMMIT_REFUSED) {
			// Whole work is not failed because Git refused the commit; a run that failed for its own cause keeps that cause.
			if (worktreeReceipt.detail !== undefined) detailNotes.push(worktreeReceipt.detail);
			if (mergeWithheld)
				landingFailure = {
					code: "merge_withheld",
					detail: `merge withheld: ${withheldVerdict?.reason ?? "its report"}; ${worktreeReceipt.detail}`,
				};
			else if (settling.finalOutcome !== "succeeded") attempt.failureMessage = notedDetail() ?? attempt.failureMessage;
		} else if (worktreeReceipt.reason !== undefined) {
			landingFailure = {
				code: null,
				detail:
					failedVerification || cappedPartial || assuranceHeld
						? [notedDetail(), worktreeReceipt.detail ?? worktreeReceipt.reason].filter(Boolean).join("; ")
						: (worktreeReceipt.detail ?? worktreeReceipt.reason),
			};
		} else if (cappedPartial) {
			if (worktreeReceipt.commit !== undefined && (worktreeReceipt.changedPaths?.length ?? 0) > 0) {
				detailNotes.push(partialResultDetail(req.taskWorktree.branch));
				attempt.failureMessage = notedDetail() ?? attempt.failureMessage;
			}
		} else if (failedVerification || assuranceHeld) {
			// Only a commit on the branch makes the command true; a worker that
			// changed nothing leaves the branch at its base.
			if (worktreeReceipt.commit !== undefined && (worktreeReceipt.changedPaths?.length ?? 0) > 0) {
				detailNotes.push(
					`its work is committed on the preserved branch ${req.taskWorktree.branch}, \`pancode fleet land ${req.taskWorktree.branch}\` previews the merge and \`pancode fleet land ${req.taskWorktree.branch} --yes\` lands it if you accept the result; ${landCardClause(req.taskWorktree.branch)}`,
				);
				attempt.failureMessage = notedDetail() ?? attempt.failureMessage;
			}
		} else if (mergeWithheld || (attendedMergeNeedsCard && (worktreeReceipt.changedPaths?.length ?? 0) > 0)) {
			// An attached operator may overrule the gate or confirm a clean landing for this one branch. The
			// tree is already committed and pinned above, so Land re-enters the
			// same guarded path (head attestation, protected paths, pinned
			// commit) rather than a second implementation of it.
			const cardReason = withheldVerdict?.reason ?? "the task finished and asks to land its branch on your checkout";
			let discardFailed = false;
			let branchKept = false;
			let discardChanged: string | null = null;
			// The commit the card describes and the untracked files beside it,
			// recorded before the card shows. Land lands this id or nothing, and
			// neither choice removes a worktree that changed since.
			const previewedCommit = worktreeReceipt.commit;
			let preview: TaskWorktreePreview | undefined;
			if (previewedCommit !== undefined) {
				try {
					// The apply pass's own post-commit snapshot is what the receipt reports; a fresh
					// one taken now would silently cover a file that arrived in between (D12).
					preview =
						settling.accounted?.commit === previewedCommit
							? settling.accounted
							: previewTaskWorktree(req.taskWorktree, previewedCommit);
				} catch (previewError) {
					// Without the record no card is built, so nothing can remove the worktree unguarded.
					reportDispatchDiagnostic(`preview task worktree ${req.taskWorktree.runId}`, previewError);
				}
			}
			// The preserve pass does not look at protected paths, only the merge
			// does, so the card learns of them here and withholds Merge. A surface
			// with no operator never builds a card, so it pays for no git call.
			const worktreeRoot = req.taskWorktree.root;
			let previewedProtected: string[] | null = null;
			if (previewedCommit !== undefined && options?.operatorAsk?.available() === true) {
				try {
					previewedProtected = protectedPathsChangedByWorktreeBranch(worktreeRoot, previewedCommit, protectedPaths).map(
						(path) => relative(worktreeRoot, path) || path,
					);
				} catch (protectedError) {
					// Without the check a Merge offer could land a protected path.
					reportDispatchDiagnostic(`protected paths of ${req.taskWorktree.runId}`, protectedError);
				}
			}
			// What the card shows is what Land is bound to: this tip, onto this destination at this head.
			const asksCard =
				(mergeWithheld ? withheldVerdict !== null : true) &&
				preview !== undefined &&
				previewedProtected !== null &&
				(worktreeReceipt.changedPaths?.length ?? 0) > 0;
			const landPin =
				asksCard && previewedCommit !== undefined ? heldLandCardPin(req.taskWorktree.root, previewedCommit) : null;
			const card =
				asksCard && previewedProtected !== null
					? await rt.grants.askWithheldMerge(activeRun, {
							branch: req.taskWorktree.branch,
							destination: landPin?.destination ?? mergeDestination(req.taskWorktree.root),
							changedPaths: worktreeReceipt.changedPaths ?? [],
							reason: cardReason,
							workerFailedChecks: mutationReportFailures(
								mergeGateInput?.contract ?? null,
								mergeGateInput?.output ?? null,
								mergeGateInput?.notRunChecks,
								mergeGateInput?.checkOutcomes,
								mergeGateInput?.baselineFailures,
							),
							...(hostVerification !== undefined ? { hostVerification } : {}),
							...(refusedPackageChecks.length > 0 ? { unrunPackageChecks: refusedPackageChecks } : {}),
							protectedPaths: previewedProtected,
						})
					: null;
			// The card waits as long as the operator takes, once for each card queued
			// ahead of it, and protection is live state that throws while it is degraded. Merge reads it again here and
			// withholds when it cannot, never on the list from before the wait.
			let landProtectedPaths: string[] | null = null;
			if (card?.choice === "land") {
				try {
					landProtectedPaths = getProtectedArtifactState().artifacts.map((artifact) => artifact.path);
				} catch (protectedError) {
					reportDispatchDiagnostic(`protected artifacts at land of ${req.taskWorktree.runId}`, protectedError);
				}
			}
			const heldReason = withheldVerdict?.reason ?? "of its report";
			if (card?.choice === "land" && (landProtectedPaths === null || preview === undefined || landPin === null)) {
				const reason = `${landProtectedPaths === null ? "protected artifact state" : "the previewed branch and destination"} could not be read when the operator chose Land; nothing was merged and branch ${req.taskWorktree.branch} is preserved`;
				worktreeReceipt = {
					...worktreeReceipt,
					reason: "protected_state_unavailable",
					detail: `operator land refused: ${reason}`,
				};
				landingFailure = {
					code: mergeWithheld ? "merge_withheld" : null,
					detail: mergeWithheld
						? `merge withheld: ${withheldVerdict?.reason ?? "its report"}; operator land refused: ${reason}`
						: `operator land refused: ${reason}`,
				};
			} else if (card?.choice === "land" && landProtectedPaths !== null && preview !== undefined && landPin !== null) {
				// Land is the operator's own action, carried out here on the host with
				// fleet land's checks, so no sandboxed agent ever needs to run it.
				try {
					// A live claim reads as a running task to fleet land; the closing settle repeats this harmlessly.
					await options?.checkoutSnapshot?.(req.taskWorktree.root).catch(() => undefined);
					if (activeRunAborted(activeRun.state)) throw new Error("run canceled before landing");
					moveActiveRun(activeRun, { type: "seal" });
					settleTaskWorktree(req.taskWorktree, preview);
					const landed = await landHeldTaskBranch({
						worktree: req.taskWorktree,
						preview,
						shown: landPin,
						protectedPaths: landProtectedPaths,
						...(commitAgentId !== undefined ? { agentId: commitAgentId } : {}),
					});
					settling.accounted = preview;
					operatorMerged = true;
					const mergeSummary =
						landed.landed !== null
							? `merged ${landed.landed.slice(0, 7)} onto ${landed.destination}`
							: `nothing merged: ${landed.destination} already holds it`;
					worktreeReceipt = {
						...worktreeReceipt,
						apply: "merge",
						applied: true,
						...(landed.landing !== undefined ? { landing: landed.landing } : {}),
						detail: `${mergeSummary}; ${mergeWithheld ? `operator land accepted after the gate held it because ${heldReason}` : "operator approved on Land card"}`,
					};
				} catch (landError) {
					const refused = landError instanceof Error ? landError.message : String(landError);
					worktreeReceipt = { ...worktreeReceipt, detail: `operator land refused: ${refused}` };
					// Not the withheld detail's fleet land command alone: the branch may hold work nobody previewed.
					landingFailure = {
						code: mergeWithheld ? "merge_withheld" : null,
						detail: mergeWithheld
							? `merge withheld: ${withheldVerdict?.reason ?? "its report"}; operator land refused: ${refused}. Branch ${req.taskWorktree.branch} is preserved; inspect it before landing.`
							: `operator land refused: ${refused}. Branch ${req.taskWorktree.branch} is preserved; inspect it before landing.`,
					};
				}
			} else if (card?.choice === "discard" && !activeRunAborted(activeRun.state)) {
				moveActiveRun(activeRun, { type: "seal" });
				const discard = discardTaskWorktree(req.taskWorktree, preview);
				if (discard.outcome === "discarded") {
					worktreeDiscarded = true;
					claimReleased = discard.claimReleased;
					if (discard.folderLeft !== undefined)
						reportDispatchDiagnostic(`discard task worktree ${req.taskWorktree.runId}`, new Error(discard.folderLeft));
				} else if (discard.outcome === "changed") {
					// Nothing was removed, so this settles as a keep that says why.
					discardChanged = discard.detail;
				} else {
					reportDispatchDiagnostic(`discard task worktree ${req.taskWorktree.runId}`, discard.error);
					// Either nothing was removed and this settles as a keep, or the
					// worktree is gone and only the branch remains.
					branchKept = discard.outcome === "branch_kept";
					discardFailed = !branchKept;
					if (discard.outcome === "branch_kept") claimReleased = discard.claimReleased;
				}
			}
			if (card?.choice !== "land") {
				let withheld = withheldDetail ?? notedDetail() ?? "merge withheld";
				if (worktreeDiscarded) {
					withheld = `merge withheld: ${withheldVerdict?.reason ?? "its report"}; the operator discarded branch ${req.taskWorktree.branch} and its worktree`;
					worktreeReceipt = {
						...worktreeReceipt,
						reason: "operator_discarded",
						detail: "operator discard: deleted the branch and its worktree on the merge card",
					};
				} else if (branchKept) {
					withheld = `${withheld}; the operator discarded the worktree but deleting branch ${req.taskWorktree.branch} failed, so the branch remains and \`git branch -D ${req.taskWorktree.branch}\` finishes the discard`;
					worktreeReceipt = {
						...worktreeReceipt,
						detail: `operator discard: removed the worktree, but deleting branch ${req.taskWorktree.branch} failed; the branch is preserved`,
					};
				} else if (discardChanged !== null) {
					// Not the withheld detail: its `pancode fleet land` command would land work
					// nobody previewed.
					withheld = `merge withheld: ${withheldVerdict?.reason ?? "its report"}; operator discard refused: ${discardChanged}. Branch ${req.taskWorktree.branch} and its worktree are preserved; inspect them before merging or discarding.`;
					worktreeReceipt = {
						...worktreeReceipt,
						detail: `operator keep: discard refused because the worktree changed after the preview (${discardChanged}); branch and worktree preserved`,
					};
				} else if (card !== null) {
					worktreeReceipt = {
						...worktreeReceipt,
						detail: `operator keep: ${discardFailed ? "the discard failed; branch and worktree preserved" : `${mergeCardCauseNote(card.cause)}; branch preserved`}`,
					};
				}
				if (mergeWithheld) {
					landingFailure = { code: "merge_withheld", detail: withheld };
				}
			}
		}
	}
	// The landing is the last rule: its words already carry the notes made before it.
	const preLandingDetail = notedDetail();
	if (landingAttempted) {
		if (mergeGateInput !== null)
			gradeFacts.assurance = { ...assuranceFact, ...(operatorMerged ? { operatorAccepted: true } : {}) };
		gradeFacts.landing = { failure: landingFailure };
		applyGrade(grade(gradeContract, gradeFacts));
	}
	settling.finalDetail = landingFailure !== null ? settling.finalDetail : preLandingDetail;
	if (landingFailure !== null) attempt.failureMessage = settling.finalDetail ?? attempt.failureMessage;
	if (req.taskWorktree !== undefined && worktreeReceipt === undefined) {
		worktreeReceipt = snapshotUnappliedTaskWorktree(req.taskWorktree, req.apply ?? "merge");
		settling.accounted ??= accountUnappliedTaskWorktree(req.taskWorktree, authoredPaths);
		// An already failed run whose HEAD also moved says so, so the
		// operator knows the preserved branch lacks the work (F5).
		if (worktreeReceipt.detail !== undefined) {
			settling.finalDetail = [settling.finalDetail, worktreeReceipt.detail].filter(Boolean).join("; ");
			attempt.failureMessage = settling.finalDetail;
		}
	}
	settling.worktreeReceipt = worktreeReceipt;
	settling.claimReleased = claimReleased;
	const sshDeliveryAfterLand = attempt.worker.delivery;
	if (sshDeliveryAfterLand !== undefined && req.taskWorktree !== undefined) {
		let currentIntentPhase: ApplyIntentRecord["phase"] | null = null;
		try {
			currentIntentPhase = readApplyIntent(sshDeliveryAfterLand.stateDir, attempt.envelope.id)?.phase ?? null;
		} catch {
			currentIntentPhase = null;
		}
		const finalWorkState: "applied" | "held" =
			worktreeReceipt?.applied === true || operatorMerged
				? "applied"
				: landingFailure !== null ||
						attempt.remoteImport?.unaccountedWork === true ||
						attempt.remoteImport?.applyPhase === "held" ||
						currentIntentPhase === "held" ||
						failedVerification ||
						cappedPartial ||
						assuranceHeld
					? "held"
					: currentIntentPhase === "applied"
						? "applied"
						: "held";
		try {
			recordDeliveryLandingIntent({
				stateDir: sshDeliveryAfterLand.stateDir,
				runId: attempt.envelope.id,
				phase: finalWorkState,
				...(finalWorkState === "held" && landingFailure?.detail !== undefined ? { reason: landingFailure.detail } : {}),
			});
		} catch (intentErr) {
			reportDispatchDiagnostic(`record delivery landing result ${attempt.envelope.id}`, intentErr);
		}
		try {
			const checksState =
				hostVerification?.status === "verified"
					? ("passed" as const)
					: hostVerification?.status === "rejected"
						? ("failed" as const)
						: ("not-run" as const);
			updateHomeDeliveryRecord(sshDeliveryAfterLand.stateDir, attempt.envelope.id, (current) => {
				const next: HomeDeliveryRecord = {
					...current,
					work: {
						...current.work,
						intentRef: "apply-intent.json",
						state: finalWorkState,
					},
				};
				const { snapshot } = syncDeliveryStatusSnapshot(next, { checks: checksState });
				return { ...next, status: snapshot };
			});
		} catch (deliveryErr) {
			reportDispatchDiagnostic(`sync delivery work state ${attempt.envelope.id}`, deliveryErr);
		}
	}
}
