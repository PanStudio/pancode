// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import { delimiter, join, resolve as resolvePath } from "node:path";
import {
	HOST_VERIFICATION_EVENT,
	REFUSED_PACKAGE_CHECK_PREFIX,
	type VerificationSlotState,
} from "../../core/host-verification.js";
import { hostVerificationSandbox } from "../../core/sandbox/host-verification-sandbox.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { taskWorktreeBaseDiff } from "../../tools/task-worktree.js";
import { taskWorktreeHoldsWork } from "../../tools/task-worktree-claims.js";
import { hasSharedWorktreeVenv } from "../../tools/task-worktree-dependencies.js";
import type { TaskWorktreePreview } from "../../tools/task-worktree-preview.js";
import { bindHostVerificationHypotheses } from "../claims/index.js";
import { confinePackageCheck } from "./attempt-fold.js";
import type { FinalizingAttempt, GradedSettlement } from "./attempt-state.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import { attemptEventIdentity } from "./bundle-support.js";
import {
	addedUntrackedPaths,
	changedCheckoutDiff,
	changedCheckoutPaths,
	snapshotCheckoutSince,
} from "./checkout-changes.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { grade } from "./grading.js";
import { compareHostVerificationBase, hostVerificationRejection, runHostVerification } from "./host-verification.js";
import { runResolvedCheck } from "./host-verification-runner.js";
import type { ResolvedCheck } from "./host-verification-scope.js";
import {
	compromisedCause,
	mergeGateVerdict,
	mergeWithheldDetail,
	preservesPartialResult,
	removedTestCases,
	taskRequestsTestRemoval,
} from "./merge-gate.js";
import {
	deriveRunVerification,
	typedValidationFactsFromObservedEffects,
	typedValidationFactsFromVerifyCalls,
	verificationWithHostVerdict,
} from "./run-findings.js";
import { receiptAssurance } from "./run-settlement.js";
import { snapshotToolStats } from "./tool-stats.js";
import type { RunHostVerification, RunHostVerificationCheck, RunOutcomeCode, RunRefusedPackageCheck } from "./types.js";
import type { VerificationSlotEvents } from "./verification-slot.js";

function executableAvailableForCheck(argv: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv): boolean {
	const bin = argv[0];
	if (!bin) return false;
	const isExec = (path: string): boolean => {
		try {
			accessSync(path, fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	};
	const found =
		bin.includes("/") || bin.includes("\\")
			? isExec(resolvePath(cwd, bin))
			: (env.PATH ?? "").split(delimiter).some((dir) => dir.length > 0 && isExec(join(dir, bin)));
	if (!found) return false;
	if (bin === "node" || bin === "tsx") {
		const entry = argv[1];
		if (!entry || !existsSync(resolvePath(cwd, entry))) return false;
	}
	return true;
}

async function runRefusedPackageChecks(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	existing: RunHostVerification | undefined,
	skipHostChecks: boolean,
	input: {
		slot: VerificationSlotEvents;
		env?: NodeJS.ProcessEnv;
		shellSandbox?: ReturnType<typeof hostVerificationSandbox>;
		onDiagnostic: (e: unknown) => void;
	},
): Promise<{
	hostVerification: RunHostVerification | undefined;
	refusedPackageChecks: RunRefusedPackageCheck[];
	ranResolvedChecks: ResolvedCheck[];
}> {
	const { activeRun, envelope, refusedPackageChecks: candidates, req } = attempt;
	if (candidates.length === 0) {
		return { hostVerification: existing, refusedPackageChecks: [], ranResolvedChecks: [] };
	}
	const baseCwd = req.taskWorktree?.path ?? req.candidateWorktree?.path ?? attempt.lifecycle.cwd;
	const sandbox = input.shellSandbox;
	const earlyReason = skipHostChecks
		? "host_checks_skipped"
		: activeRun.aborted
			? "aborted"
			: sandbox === undefined
				? "no_sandbox"
				: null;
	if (earlyReason !== null || sandbox === undefined) {
		const why = earlyReason ?? "no_sandbox";
		return {
			hostVerification: existing,
			refusedPackageChecks: candidates.map((c) => ({
				command: c.command,
				status: "unattended",
				reason: c.eligible ? why : (c.ineligibleReason ?? "ineligible"),
			})),
			ranResolvedChecks: [],
		};
	}
	// Re-check confinement before showing the card so any TOCTOU swap during the worker run is never offered.
	const recorded: Array<RunRefusedPackageCheck | null> = candidates.map(() => null);
	const cardEntries: Array<{ idx: number; command: string; argv: string[]; targetPath: string; rawCwd?: string }> = [];
	for (const [idx, c] of candidates.entries()) {
		if (!c.eligible) {
			recorded[idx] = { command: c.command, status: "unattended", reason: c.ineligibleReason ?? "ineligible" };
			continue;
		}
		if (!confinePackageCheck(baseCwd, c.eligible.rawCwd, c.eligible.targetPath)) {
			recorded[idx] = { command: c.command, status: "unattended", reason: "outside_worktree" };
			continue;
		}
		cardEntries.push({ idx, command: c.command, ...c.eligible });
	}
	if (cardEntries.length === 0) {
		return {
			hostVerification: existing,
			refusedPackageChecks: recorded.filter((entry): entry is RunRefusedPackageCheck => entry !== null),
			ranResolvedChecks: [],
		};
	}
	const ans = await rt.grants.askRefusedCheck(activeRun, {
		agentId: req.agentId,
		runId: envelope.id,
		commands: cardEntries.map((entry) => entry.command),
		cwd: baseCwd,
		...(req.taskWorktree ? { branch: req.taskWorktree.branch } : {}),
	});
	if (ans?.choice !== "run") {
		const status = ans === null ? "unattended" : "skipped";
		const reason = ans === null ? "card_not_shown" : undefined;
		for (const entry of cardEntries) {
			recorded[entry.idx] = { command: entry.command, status, ...(reason ? { reason } : {}) };
		}
		return {
			hostVerification: existing,
			refusedPackageChecks: recorded.filter((entry): entry is RunRefusedPackageCheck => entry !== null),
			ranResolvedChecks: [],
		};
	}
	const canceled = new AbortController();
	const watch = setInterval(() => {
		if (activeRun.aborted) canceled.abort();
	}, 500);
	watch.unref?.();
	const ran: RunHostVerificationCheck[] = [];
	const ranResolvedChecks: ResolvedCheck[] = [];
	const env = input.env ?? process.env;
	try {
		for (const [i, entry] of cardEntries.entries()) {
			if (canceled.signal.aborted || activeRun.aborted) {
				recorded[entry.idx] = { command: entry.command, status: "unattended", reason: "aborted" };
				continue;
			}
			// Re-canonicalize cwd and target immediately before spawning to block TOCTOU symlink swaps (79).
			const confined = confinePackageCheck(baseCwd, entry.rawCwd, entry.targetPath);
			if (confined === null) {
				recorded[entry.idx] = { command: entry.command, status: "unattended", reason: "outside_worktree" };
				continue;
			}
			if (!executableAvailableForCheck(entry.argv, confined.cwd, env)) {
				recorded[entry.idx] = { command: entry.command, status: "unattended", reason: "executable_unavailable" };
				continue;
			}
			const resolvedCheck: ResolvedCheck = {
				check: `${REFUSED_PACKAGE_CHECK_PREFIX}${entry.command}`,
				argv: entry.argv,
				cwd: confined.cwd,
				timeoutMs: 120_000,
				kind: "command",
			};
			const { check } = await runResolvedCheck({
				runId: envelope.id,
				index: (req.resolvedVerification?.length ?? 0) + i,
				resolvedCheck,
				stateDir: pancodeStateDir(),
				env,
				shellSandbox: sandbox,
				onDiagnostic: input.onDiagnostic,
				slot: input.slot,
				signal: canceled.signal,
			});
			// Aborted or unexecuted checks stay unrun and never reject the run.
			if (canceled.signal.aborted || activeRun.aborted) {
				recorded[entry.idx] = { command: entry.command, status: "unattended", reason: "aborted" };
			} else if (check.notRun !== undefined) {
				recorded[entry.idx] = { command: entry.command, status: "unattended", reason: "not_run" };
			} else {
				ran.push(check);
				ranResolvedChecks.push(resolvedCheck);
				recorded[entry.idx] = { command: entry.command, status: "run" };
			}
		}
	} finally {
		clearInterval(watch);
	}
	const finalRecorded = recorded.filter((entry): entry is RunRefusedPackageCheck => entry !== null);
	if (ran.length === 0) {
		return { hostVerification: existing, refusedPackageChecks: finalRecorded, ranResolvedChecks: [] };
	}
	// Append-only: a refused package check may reject on failure, never upgrade an undeclared run to verified.
	const failed = ran.some((c) => c.exitCode !== 0);
	const status: RunHostVerification["status"] = failed ? "rejected" : (existing?.status ?? "skipped");
	return {
		hostVerification: { ...(existing ?? {}), status, checks: [...(existing?.checks ?? []), ...ran] },
		refusedPackageChecks: finalRecorded,
		ranResolvedChecks,
	};
}

export async function verifyAttemptOnHost(rt: DispatchRuntime, attempt: FinalizingAttempt, settling: GradedSettlement) {
	const { context } = rt;
	const { checkoutBaseline, envelope, lifecycle, req, runEffects, settlement, toolStats, verifyCalls } = attempt;
	const {
		appliedResultContract,
		applyGrade,
		detailNotes,
		finalText,
		gradeContract,
		gradeFacts,
		observedRunEffects,
		sealedResultContractFact,
		validationGrounding,
	} = settling;

	// Skip host verification for council seats and for read-only non-reviewer/non-verifier workers
	// that changed no files in the checkout. Reviewers' and verifiers' declared checks still run.
	const checkoutBefore = lifecycle.runtimeKind === "subprocess" ? checkoutBaseline : null;
	const checkoutAfter = checkoutBaseline === null ? null : await snapshotCheckoutSince(checkoutBaseline, lifecycle.cwd);
	const observedNoCheckoutChanges =
		checkoutBaseline !== null &&
		checkoutAfter !== null &&
		checkoutAfter.root === checkoutBaseline.root &&
		changedCheckoutPaths(checkoutBaseline, checkoutAfter).length === 0;
	const isReviewOrVerificationRole =
		req.executionRole === "reviewer" ||
		req.executionRole === "checker" ||
		lifecycle.capabilityClass === "verification" ||
		req.resultContractOverride?.kind === "review-verdict";
	const skipHostChecks =
		req.council !== undefined ||
		(req.readOnly === true && !isReviewOrVerificationRole && (checkoutBaseline === null || observedNoCheckoutChanges));
	const runHostChecks = (req.resolvedVerification?.length ?? 0) > 0 && !skipHostChecks;
	const hostVerificationSandboxPolicy =
		runHostChecks || (!skipHostChecks && attempt.refusedPackageChecks.length > 0)
			? hostVerificationSandbox(lifecycle.settings, req.taskWorktree ?? req.candidateWorktree ?? lifecycle.cwd)
			: undefined;
	// The worker has ended, so the card's phase is the run's own: a check queued behind the machine's one
	// verification slot says so instead of reading as a worker waiting for its model.
	let hostVerificationPhase: VerificationSlotState | null = null;
	const publishHostVerificationPhase = (message: VerificationSlotState): void => {
		if (hostVerificationPhase === message) return;
		hostVerificationPhase = message;
		context.bus.emit("run.progressed", {
			...attemptEventIdentity(envelope.id, req, lifecycle),
			event: { type: HOST_VERIFICATION_EVENT, message },
		});
	};
	const hostVerificationSlot: VerificationSlotEvents = {
		onWaiting: () => publishHostVerificationPhase("waiting for a verification slot"),
		onTaken: () => publishHostVerificationPhase("running host checks"),
		onUnavailable: (error) => reportDispatchDiagnostic(`take the verification slot for ${envelope.id}`, error),
	};
	const { resolvedVerification: _skippedChecks, ...reqWithoutChecks } = req;
	const verificationWorktree = req.taskWorktree ?? req.candidateWorktree;
	const sharedVenv = verificationWorktree !== undefined && hasSharedWorktreeVenv(verificationWorktree);
	const hostVerificationInput = {
		runId: envelope.id,
		request: runHostChecks ? req : reqWithoutChecks,
		workerSuccessful: settling.finalOutcome === "succeeded",
		...(hostVerificationSandboxPolicy !== undefined ? { shellSandbox: hostVerificationSandboxPolicy } : {}),
		...(sharedVenv ? { env: { ...process.env, UV_OFFLINE: "1", UV_NO_SYNC: "1" } } : {}),
		onDiagnostic: (error: unknown) => reportDispatchDiagnostic(`write host verification memo for ${envelope.id}`, error),
		slot: hostVerificationSlot,
	};
	// The hypotheses each declared check tests are bound now, before any of them starts (#406): a check-start
	// record per bound check enters the project's log, so a slate that lands while they run is not credited.
	let hypothesisBindings: ReadonlyMap<string, ReadonlyArray<string>> | undefined;
	if (runHostChecks) {
		try {
			hypothesisBindings = await bindHostVerificationHypotheses(
				req.taskWorktree?.root ?? lifecycle.cwd,
				envelope.id,
				(req.resolvedVerification ?? []).map((check) => check.check),
			);
		} catch (error) {
			reportDispatchDiagnostic(`bind hypotheses for ${envelope.id}`, error);
		}
	}
	// This await is the batch barrier. It already sits before
	// buildReceiptDraft below, which is why batch settlement needs no
	// receipt restructuring: every member parks here with its outcome
	// resolved and nothing sealed.
	const baseVerification =
		settlement === undefined
			? await runHostVerification(hostVerificationInput)
			: await settlement.arrive(hostVerificationInput);
	const { hostVerification, refusedPackageChecks, ranResolvedChecks } = await runRefusedPackageChecks(
		rt,
		attempt,
		baseVerification,
		skipHostChecks,
		hostVerificationInput,
	);
	await compareHostVerificationBase({
		verification: hostVerification,
		request:
			ranResolvedChecks.length > 0
				? { ...req, resolvedVerification: [...(req.resolvedVerification ?? []), ...ranResolvedChecks] }
				: req,
		slot: hostVerificationSlot,
		...(hostVerificationSandboxPolicy?.homeReads !== undefined
			? { homeReads: hostVerificationSandboxPolicy.homeReads }
			: {}),
	});
	// Refused attempts often leave their probe script behind; the operator learns of it here, not by accident.
	const strayFiles =
		attempt.refusalLimit !== null && checkoutBaseline !== null && checkoutAfter !== null
			? addedUntrackedPaths(checkoutBaseline, checkoutAfter)
			: [];
	const strayNote =
		strayFiles.length > 0
			? `untracked files this run left in the checkout: ${strayFiles.slice(0, 5).join(", ")}${strayFiles.length > 5 ? `, and ${strayFiles.length - 5} more` : ""}`
			: null;
	const hostRejection = hostVerificationRejection(hostVerification);
	const workerSucceeded = settling.finalOutcome === "succeeded";
	gradeFacts.host = {
		rejection: hostRejection === null ? null : { code: hostRejection.outcomeCode, detail: hostRejection.detail },
	};
	applyGrade(grade(gradeContract, gradeFacts));
	// A run in the current tree has no merge to withhold, so a change that
	// deletes existing test cases fails the run instead; the edits stay for
	// the operator to judge (flywheel F-D1). A task that asks for the removal is exempt.
	if (checkoutBefore !== null && settling.finalOutcome === "succeeded" && !taskRequestsTestRemoval(req.task)) {
		gradeFacts.removedTests = removedTestCases(
			await changedCheckoutDiff(checkoutBefore, checkoutAfter, (path) => isTestFilePath(path) || path.endsWith(".rs")),
		);
		applyGrade(grade(gradeContract, gradeFacts));
	}
	if (strayNote !== null) {
		detailNotes.push(strayNote);
		attempt.failureMessage = [attempt.failureMessage, strayNote].filter(Boolean).join("; ");
	}
	// The detail the operator reads so far: the graded words, then the notes beside them.
	const notedDetail = (): string | null => [settling.finalDetail, ...detailNotes].filter(Boolean).join("; ") || null;
	// Assurance is the one value the merge gate, the exit code and a parent's finish contract read (4.8).
	const assuranceQuality = {
		typedValidations: [
			...typedValidationFactsFromVerifyCalls(snapshotToolStats(toolStats), verifyCalls.calls, runEffects.checkFreshness()),
			...typedValidationFactsFromObservedEffects(observedRunEffects),
		],
		resultContract: sealedResultContractFact,
	};
	const assuranceVerification = deriveRunVerification(
		{ toolStats: snapshotToolStats(toolStats), typedValidations: assuranceQuality.typedValidations },
		{ capabilityClass: lifecycle.capabilityClass, checkFreshness: runEffects.checkFreshness() },
	);
	const assurance = receiptAssurance({
		quality: assuranceQuality,
		validationGrounding:
			validationGrounding === null ? null : { ...validationGrounding, ungrounded: [...validationGrounding.ungrounded] },
		...(hostVerification !== undefined ? { hostVerification } : {}),
		verification:
			hostVerification === undefined
				? assuranceVerification
				: verificationWithHostVerdict(assuranceVerification, hostVerification),
	});
	// What lowered it, in the merge gate's words: the checks this run executed that failed on its final tree.
	const failedChecks = assuranceQuality.typedValidations
		.filter((fact) => !fact.passed)
		.map((fact) => fact.sourceId.replace(/^[\w-]+:/u, ""));
	// A test-first step's red is its deliverable, but only a failure the host observed; a claim alone is not red.
	const expectedRed = req.expect === "red" && assurance === "compromised" && failedChecks.length > 0;
	const assuranceFact = {
		value: assurance,
		...compromisedCause(appliedResultContract, finalText, failedChecks, observedRunEffects.notRunChecks),
		...(expectedRed ? { expectedRed: true } : {}),
	};
	// A worker whose own report lists a failing check does not land on the
	// operator's branch unless host verification passed. With no declared
	// check the merge used to rest on the exit status alone, and a Git
	// Master's `npm test: exit 1` commit merged onto main (flywheel s5r2).
	// The tree is still committed to its preserved branch, so a failure the
	// operator knows was already there costs one merge command.
	// A worktree that holds nothing has no merge to withhold. Gating it failed a read-only run over a
	// "no check needed" line in the worker's report and left an empty branch behind; without the gate it
	// takes the ordinary applied path, which removes the worktree and its branch.
	const mergeGateInput =
		req.taskWorktree !== undefined &&
		(req.apply ?? "merge") === "merge" &&
		settling.finalOutcome === "succeeded" &&
		taskWorktreeHoldsWork(req.taskWorktree)
			? {
					assurance,
					failedChecks,
					notRunChecks: observedRunEffects.notRunChecks,
					...(expectedRed ? { expectedRed: true } : {}),
					contract: appliedResultContract,
					output: finalText,
					branch: req.taskWorktree.branch,
					// Removal the task asked for is what was asked (flywheel F-D1).
					removedTests: taskRequestsTestRemoval(req.task)
						? []
						: removedTestCases(taskWorktreeBaseDiff(req.taskWorktree) ?? ""),
				}
			: null;
	const withheldDetail = mergeGateInput === null ? null : mergeWithheldDetail(mergeGateInput);
	const withheldVerdict = mergeGateInput === null ? null : mergeGateVerdict(mergeGateInput);
	const mergeWithheld = withheldDetail !== null;
	// One grade (4.8): a builder whose assurance is compromised is not delivered. A merge-mode branch with work is
	// held by the merge gate, which reads the same assurance, and graded with its landing below.
	if (mergeGateInput === null) {
		gradeFacts.assurance = assuranceFact;
		applyGrade(grade(gradeContract, gradeFacts));
	}
	// Its branch is kept like any failed verification, committed for the operator's one land command.
	const assuranceHeld = req.taskWorktree !== undefined && attempt.outcomeCode === "assurance_compromised";
	// Any worktree run whose worker finished cleanly but failed host verification or post-worker grading
	// commits its edits onto its preserved branch (whether apply is merge or preserve) so every
	// finished worktree worker hands back one committed shape (#94).
	const failedVerification = req.taskWorktree !== undefined && workerSucceeded && settling.finalOutcome !== "succeeded";
	// A worker stopped at its tool-call cap, or one that reported it did not
	// finish, commits what it changed on its preserved branch as a partial
	// result: never merged, never dropped.
	const cappedPartial =
		!workerSucceeded &&
		preservesPartialResult(attempt.outcomeCode, req.taskWorktree !== undefined, settling.finalOutcome);

	// Set when the operator discarded the branch and worktree from the merge card.
	const worktreeDiscarded = false;
	// What the last apply pass accounted for; automatic cleanup removes nothing beyond it.

	const onAccounted = (entry: TaskWorktreePreview): void => {
		settling.accounted = entry;
	};
	// Set once the task claim is gone, so the closing settle below does not
	// look for it. A discard that removed the worktree but not the branch
	// releases the claim too: nothing of PanCode's is left to guard.
	const claimReleased = false;
	// Why landing the run's work failed or was held (V6); the grader seals it beside every other rule.
	const landingFailure: { code: RunOutcomeCode | null; detail: string } | null = null;
	// The operator merged a held branch from the card: a person accepted the result (V6).
	const operatorMerged = false;
	const landingAttempted = req.taskWorktree !== undefined;
	settling.hypothesisBindings = hypothesisBindings;
	settling.worktreeDiscarded = worktreeDiscarded;
	settling.claimReleased = claimReleased;
	settling.landingFailure = landingFailure;
	settling.operatorMerged = operatorMerged;
	return {
		hostVerification,
		refusedPackageChecks,
		checkoutBefore,
		checkoutAfter,
		notedDetail,
		assurance,
		assuranceFact,
		mergeGateInput,
		withheldDetail,
		withheldVerdict,
		mergeWithheld,
		assuranceHeld,
		failedVerification,
		cappedPartial,
		onAccounted,
		landingAttempted,
	};
}
