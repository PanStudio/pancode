// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { accessSync, existsSync, constants as fsConstants } from "node:fs";
import { delimiter, join, relative, resolve as resolvePath } from "node:path";
import {
	HOST_VERIFICATION_EVENT,
	REFUSED_PACKAGE_CHECK_PREFIX,
	type RunRefusedPackageCheck,
	type VerificationSlotState,
} from "../../core/host-verification.js";
import { sandboxAvailability } from "../../core/sandbox/availability.js";
import { hostVerificationSandbox } from "../../core/sandbox/host-verification-sandbox.js";
import { shellLikeArgv } from "../../core/shell-argv.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { ToolNames } from "../../core/tool-names.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { refreshTaskWorktreeIndex, taskWorktreeBaseDiff } from "../../tools/task-worktree.js";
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
import { checkedTree } from "./host-verification-memo.js";
import { failsTheSameOnBase } from "./host-verification-note.js";
import { runResolvedCheck } from "./host-verification-runner.js";
import { type ResolvedCheck, taskChangedPaths } from "./host-verification-scope.js";
import {
	boundedCheck,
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
import type { RunHostVerification, RunHostVerificationCheck, RunOutcomeCode } from "./types.js";
import { cloneValidationGrounding } from "./validation-grounding.js";
import type { VerificationSlotEvents } from "./verification-slot.js";

function executableAvailableForCheck(argv: ReadonlyArray<string>, cwd: string, env: NodeJS.ProcessEnv): boolean {
	const bin = argv[0] ?? "";
	const found = (env.PATH ?? "").split(delimiter).some((dir) => {
		if (!dir) return false;
		try {
			accessSync(join(dir, bin), fsConstants.X_OK);
			return true;
		} catch {
			return false;
		}
	});
	return found && ((bin !== "node" && bin !== "tsx") || existsSync(resolvePath(cwd, argv[1] ?? "")));
}

async function runRefusedPackageChecks(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	existing: RunHostVerification | undefined,
	skipHostChecks: boolean,
	input: Partial<
		Pick<Parameters<typeof runResolvedCheck>[0], "slot" | "env" | "shellSandbox" | "onDiagnostic" | "signal">
	>,
): Promise<{
	hostVerification: RunHostVerification | undefined;
	refusedPackageChecks: RunRefusedPackageCheck[];
	ranResolvedChecks: ResolvedCheck[];
}> {
	const { activeRun, envelope, refusedPackageChecks: candidates, req } = attempt;
	if (candidates.length === 0) return { hostVerification: existing, refusedPackageChecks: [], ranResolvedChecks: [] };
	const baseCwd = req.taskWorktree?.path ?? req.candidateWorktree?.path ?? attempt.lifecycle.cwd;
	const sandbox = input.shellSandbox;
	const earlyReason = skipHostChecks
		? "host_checks_skipped"
		: activeRun.aborted
			? "aborted"
			: sandbox === undefined
				? "no_sandbox"
				: null;
	const recorded: RunRefusedPackageCheck[] = candidates.map((c) => ({
		command: c.command,
		status: "unattended",
		reason: c.eligible ? (earlyReason ?? "aborted") : (c.ineligibleReason ?? "ineligible"),
		...(c.overflowCount !== undefined ? { overflowCount: c.overflowCount } : {}),
	}));
	const mark = (idx: number, status: RunRefusedPackageCheck["status"], reason?: string) => {
		recorded[idx] = { command: candidates[idx]?.command ?? "", status, ...(reason ? { reason } : {}) };
	};
	const finish = (hv: RunHostVerification | undefined = existing, ranResolvedChecks: ResolvedCheck[] = []) => ({
		hostVerification: hv,
		refusedPackageChecks: recorded,
		ranResolvedChecks,
	});
	if (earlyReason !== null || sandbox === undefined) return finish();
	// Re-check confinement before showing the card so any TOCTOU swap during the worker run is never offered.
	const cardEntries: Array<{ idx: number; command: string; argv: string[]; targetPath: string; rawCwd?: string }> = [];
	for (const [idx, c] of candidates.entries()) {
		if (!c.eligible) continue;
		if (!confinePackageCheck(baseCwd, c.eligible.rawCwd, c.eligible.targetPath))
			mark(idx, "unattended", "outside_worktree");
		else cardEntries.push({ idx, command: c.command, ...c.eligible });
	}
	if (cardEntries.length === 0) return finish();
	const ans = await rt.grants.askRefusedCheck(activeRun, {
		agentId: req.agentId,
		runId: envelope.id,
		commands: cardEntries.map((e) => e.command),
		cwd: baseCwd,
		...(req.taskWorktree ? { branch: req.taskWorktree.branch } : {}),
	});
	if (ans?.choice !== "run") {
		const status = ans === null ? "unattended" : "skipped";
		for (const e of cardEntries) mark(e.idx, status, ans === null ? "card_not_shown" : undefined);
		return finish();
	}
	const ran: RunHostVerificationCheck[] = [];
	const ranResolvedChecks: ResolvedCheck[] = [];
	const env = input.env ?? process.env;
	for (const [i, entry] of cardEntries.entries()) {
		if (activeRun.aborted) {
			mark(entry.idx, "unattended", "aborted");
			continue;
		}
		// Re-canonicalize cwd and target immediately before spawning to block TOCTOU symlink swaps (79).
		const confined = confinePackageCheck(baseCwd, entry.rawCwd, entry.targetPath);
		if (!confined) {
			mark(entry.idx, "unattended", "outside_worktree");
			continue;
		}
		if (!executableAvailableForCheck(entry.argv, confined.cwd, env)) {
			mark(entry.idx, "unattended", "executable_unavailable");
			continue;
		}
		const resolvedCheck: ResolvedCheck = {
			check: `${REFUSED_PACKAGE_CHECK_PREFIX}${i + 1}`,
			argv: entry.argv,
			cwd: confined.cwd,
			timeoutMs: 120_000,
			kind: "command",
		};
		const { check } = await runResolvedCheck({
			...input,
			runId: envelope.id,
			index: (req.resolvedVerification?.length ?? 0) + i,
			resolvedCheck,
			stateDir: pancodeStateDir(),
			env,
			shellSandbox: sandbox,
		});
		// Aborted, unexecuted or stale checks stay unrun and never reject the run.
		if (activeRun.aborted) mark(entry.idx, "unattended", "aborted");
		else if (check.notRun !== undefined) mark(entry.idx, "unattended", "not_run");
		else {
			ran.push(check);
			ranResolvedChecks.push(resolvedCheck);
			mark(entry.idx, "run");
		}
	}
	if (ran.length === 0) return finish();
	// Append-only: a refused package check may reject on failure, never upgrade an undeclared run to verified.
	const status: RunHostVerification["status"] = ran.some((c) => c.exitCode !== 0)
		? "rejected"
		: (existing?.status ?? "skipped");
	return finish({ ...(existing ?? {}), status, checks: [...(existing?.checks ?? []), ...ran] }, ranResolvedChecks);
}

/** Only replay plain test invocations with stable, named failure output. No wrappers, fail-fast or plugin flags (#77). */
function replayArgv(command: string): string[] | null {
	// Workers often switch pytest's cache off; both host runs get a private one, so the flag changes nothing here.
	const argv = shellLikeArgv(command.replace(/ -p no:cacheprovider(?= |$)/gu, ""), { rejectComments: true });
	if (argv instanceof Error) return null;
	const moduleFlag = argv[1] === "-B" ? 2 : 1;
	const module = /^python3?$/u.test(argv[0] ?? "") && argv[moduleFlag] === "-m";
	const [runner, ...args] = module ? argv.slice(moduleFlag + 1) : argv;
	if (runner !== "pytest" && !(runner === "unittest" && module)) return null;
	if (args.some((arg) => !/^(?:-[qv]|discover|[\w.][\w./-]*\.py)$/u.test(arg) || arg.split("/").includes("..")))
		return null;
	// Both host runs get fresh private scratch. Neither should depend on (or update) a previous pytest cache.
	return runner === "pytest" ? [...argv, "-o", "cache_dir=/tmp/pytest-cache"] : argv;
}

/** Confirm a worker's standing reds from two independent, sandboxed host executions, never from its output. */
export async function confirmWorkerFailures(
	rt: DispatchRuntime,
	attempt: FinalizingAttempt,
	failures: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, string>> {
	const confirmed = new Map<string, string>();
	if (failures.size === 0) return confirmed;
	const { lifecycle, req, checkoutBaseline, envelope, placed } = attempt;
	if (placed.kind !== "local" || lifecycle.runtimeKind !== "http" || req.expect === "red" || req.readOnly || req.council)
		return confirmed;
	const worktree =
		req.taskWorktree ??
		req.candidateWorktree ??
		(checkoutBaseline?.cleanHead
			? { path: checkoutBaseline.root, root: checkoutBaseline.root, base: checkoutBaseline.cleanHead }
			: undefined);
	if (!worktree || sandboxAvailability().backend !== "bwrap") return confirmed;
	const { cwd } = lifecycle;
	const sandbox = hostVerificationSandbox(lifecycle.settings, worktree);
	if (!sandbox) return confirmed;
	const changed = taskChangedPaths(worktree, true);
	if (
		!changed?.length ||
		changed.some(
			(file) =>
				isTestFilePath(relative(worktree.path, file)) ||
				/\/(?:test[^/]*\.py|conftest\.py|\.?pytest\.(?:ini|toml)|pyproject\.toml|setup\.cfg|tox\.ini|(?:pytest|unittest)(?:\.py|\/.+))$/u.test(
					file,
				),
		)
	)
		return confirmed;
	const { signal } = rt.control.cancellationFor(rt.control.controlRootOf(envelope.id));
	// The network stays as declared checks have it. The base replay is always offline, so a test that needs the network
	// differs there and stays red; offline on both sides, one connection error would hide what the change broke.
	const shellSandbox = {
		...sandbox,
		readOnly: true as const,
		writableRoots: [],
	};
	let index = 0;
	for (const [name, command] of failures) {
		if (signal.aborted) break;
		const argv = replayArgv(command);
		if (!argv || rt.core.safety.evaluate({ tool: ToolNames.Bash, args: { command } }).kind !== "allow") continue;
		const resolvedCheck: ResolvedCheck = {
			check: `worker-red-${index + 1}`,
			argv,
			cwd,
			timeoutMs: 120_000,
			kind: "command",
		};
		try {
			const { check, completeOutput } = await runResolvedCheck({
				runId: envelope.id,
				index: index++,
				resolvedCheck,
				stateDir: pancodeStateDir(),
				env: process.env,
				signal,
				shellSandbox,
			});
			if (!completeOutput || check.notRun || !check.tree || signal.aborted) continue;
			await compareHostVerificationBase({
				verification: { status: "rejected", checks: [check] },
				testOutputs: new Map([[check.check, completeOutput]]),
				request: { candidateWorktree: worktree, resolvedVerification: [resolvedCheck] },
				...(sandbox.homeReads ? { homeReads: sandbox.homeReads } : {}),
				signal,
			});
			if (!signal.aborted && failsTheSameOnBase(check) && check.tree.fingerprint === checkedTree(cwd)?.tree.fingerprint)
				confirmed.set(name, command);
		} catch (error) {
			reportDispatchDiagnostic(`compare worker check for ${envelope.id}`, error);
		}
	}
	return confirmed;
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
	if (req.taskWorktree !== undefined) await refreshTaskWorktreeIndex(req.taskWorktree);

	// Skip host verification for council seats and for read-only non-reviewer/non-verifier workers
	// that changed no files in the checkout. Reviewers' and verifiers' declared checks still run.
	const checkoutBefore = lifecycle.runtimeKind === "subprocess" ? checkoutBaseline : null;
	const checkoutAfter = checkoutBaseline === null ? null : await snapshotCheckoutSince(checkoutBaseline, lifecycle.cwd);
	const observedNoCheckoutChanges =
		checkoutBaseline !== null &&
		checkoutAfter !== null &&
		checkoutAfter.root === checkoutBaseline.root &&
		changedCheckoutPaths(checkoutBaseline, checkoutAfter).length === 0;
	// A structured handback may have no assistant text for the finish window, and a subprocess has no tool
	// trail. Only reject a contradictory done when the host can also account for the absence of work (#83).
	const work = gradeFacts.work;
	if (settling.reportsNoTask && work?.completion?.state === "done" && settling.finalOutcome === "succeeded") {
		work.noTaskAndNoChange =
			req.taskWorktree !== undefined
				? !taskWorktreeHoldsWork(req.taskWorktree)
				: checkoutBaseline !== null
					? observedNoCheckoutChanges
					: gradeContract.toolLaneObserved && !observedRunEffects.mutationObserved;
		applyGrade(grade(gradeContract, gradeFacts));
	}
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
	const { signal } = rt.control.cancellationFor(rt.control.controlRootOf(envelope.id));
	const hostVerificationInput = {
		runId: envelope.id,
		signal,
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
		signal,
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
	const hostUnavailable =
		hostVerification?.status === "unavailable" ||
		(hostVerification?.checks.some((check) => check.notRun === "unavailable") ?? false);
	const workerSucceeded = settling.finalOutcome === "succeeded";
	gradeFacts.host = {
		rejection: hostRejection === null ? null : { code: hostRejection.outcomeCode, detail: hostRejection.detail },
		...(hostUnavailable ? { unavailable: true } : {}),
	};
	applyGrade(grade(gradeContract, gradeFacts));
	if (hostVerification?.status === "unavailable") {
		const missing = hostVerification.checks
			.filter((check) => check.notRun === "unavailable")
			.map((check) =>
				check.unavailable !== undefined
					? `${check.check} (${check.unavailable.executable}: ${check.unavailable.reason}; ${check.unavailable.remedy})`
					: check.check,
			);
		detailNotes.push(
			`host verification unavailable: ${missing.length > 0 ? missing.join("; ") : (hostVerification.reason ?? "required toolchain unavailable")}`,
		);
	}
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
	const { baselineFailures } = observedRunEffects;
	if (baselineFailures?.size)
		detailNotes.push(`already failing before the change: ${[...baselineFailures.values()].map(boundedCheck).join("; ")}`);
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
		validationGrounding: validationGrounding === null ? null : cloneValidationGrounding(validationGrounding),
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
		...compromisedCause(
			appliedResultContract,
			finalText,
			failedChecks,
			observedRunEffects.notRunChecks,
			observedRunEffects.checkOutcomes,
			baselineFailures,
		),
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
					checkOutcomes: observedRunEffects.checkOutcomes,
					...(baselineFailures ? { baselineFailures } : {}),
					...(hostVerification !== undefined ? { hostVerification } : {}),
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
		hostVerificationRequired: runHostChecks || ranResolvedChecks.length > 0,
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
