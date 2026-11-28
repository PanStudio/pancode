// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { attributeCommitMessage } from "../../../core/commit-attribution.js";
import { gitCommitAuthorSetting, resolvePancodeCommitAuthorship } from "../../../core/git-commit-attribution.js";
import { hostVerificationSandbox } from "../../../core/sandbox/host-verification-sandbox.js";
import { telemetryHub } from "../../../core/telemetry/hub.js";
import { sumPricing } from "../../../core/telemetry/pricing.js";
import {
	type CodeStepRunInput,
	codeStepDir,
	commitPointSnapshot,
	preflightCodeStep,
	runCodeStep,
	workspaceChangedPaths,
	workspaceChangeSnapshot,
	writeCommitBaseline,
} from "../code-step.js";
import type { ExecutionHandoff } from "../execution-handoff.js";
import { type ExecutionPlanCodeStep, executionPlanAncestors } from "../execution-plan.js";
import type { ExecutionStepResult } from "../execution-scheduler.js";
import { changedCheckFiles, deriveFleetCommitAttribution, isVacuousCheckArgv } from "../fleet-commit-attribution.js";
import { gateFailureLines } from "../fleet-gate.js";
import { codeStepSettledFacts, fleetPlanWaveIndex } from "../fleet-step-run.js";
import { type FleetRunScope, mutationReportPaths } from "./scope.js";

export async function runFleetCodeStep(
	fleet: Pick<
		FleetRunScope,
		| "refuseCanceledAdmission"
		| "input"
		| "commitMessageFor"
		| "codeChangedPathsByStep"
		| "receiptsByStep"
		| "workspaceRoot"
		| "fleetRootId"
		| "commitArtifactsFor"
		| "stepDispatched"
		| "notice"
		| "rootTelemetry"
		| "rootJournalPath"
		| "announceSettled"
		| "livePlan"
		| "validationFresh"
		| "independentReviewFresh"
		| "commitBaseline"
	>,
	step: ExecutionPlanCodeStep,
	_handoffs: ReadonlyArray<ExecutionHandoff>,
	signal: AbortSignal,
	priorResults: ReadonlyMap<string, ExecutionStepResult>,
	codeRunId: string,
): Promise<ExecutionStepResult> {
	const {
		refuseCanceledAdmission,
		input,
		commitMessageFor,
		codeChangedPathsByStep,
		receiptsByStep,
		workspaceRoot,
		fleetRootId,
		commitArtifactsFor,
		stepDispatched,
		notice,
		rootTelemetry,
		rootJournalPath,
		announceSettled,
	} = fleet;
	refuseCanceledAdmission();
	const command = input.commands?.commands.get(step.commandId);
	if (command === undefined) throw new Error(`fleet code step '${step.id}' has no registered command`);
	const isCommit = step.commitFrom !== undefined;
	const evidence = isCommit
		? deriveFleetCommitAttribution({
				plan: fleet.livePlan,
				step,
				priorResults,
				validationFresh: fleet.validationFresh,
				independentReviewFresh: fleet.independentReviewFresh,
			})
		: null;
	if (!isCommit && step.scope === "workspace" && step.verification !== true) {
		fleet.validationFresh = false;
		fleet.independentReviewFresh = false;
	}
	const originalMessage = isCommit ? commitMessageFor(step, priorResults) : null;
	const mutatedPaths = new Set<string>();
	const notes: string[] = [];
	if (step.loop?.role === "check" && step.gate === undefined) {
		const ancestors = executionPlanAncestors(fleet.livePlan, step.id);
		for (const source of fleet.livePlan.steps) {
			if (source.scope !== "workspace" || !ancestors.has(source.id)) continue;
			const result = priorResults.get(source.id);
			if (result?.integrityValid !== true) continue;
			if (source.kind === "code") {
				// A commit records changes rather than making them, so it is never tracked.
				if (source.commitFrom !== undefined) continue;
				// Absent means the step ran in an earlier process and was replayed on
				// resume; its paths were never persisted, so the check says so.
				const changed = codeChangedPathsByStep.get(source.id);
				if (changed === null || changed === undefined) {
					notes.push(
						`changed tests from code step '${source.id}' not run: its workspace changes could not be measured${changed === undefined ? " after resume" : ""}`,
					);
				}
				for (const filename of changed ?? []) mutatedPaths.add(filename);
				continue;
			}
			const receipt = receiptsByStep.get(source.id);
			const paths =
				source.expectedResultContract === "mutation-report"
					? mutationReportPaths({ kind: "mutation-report" }, result.output)
					: [];
			for (const filename of [...paths, ...(receipt?.changedPaths ?? [])]) {
				mutatedPaths.add(filename);
			}
		}
	}
	// A loop check or gate executes what the workers before it wrote, so it runs
	// where host verification runs a check; an action or commit step is the
	// operator's own command and runs as before.
	const shellSandbox =
		!isCommit && (step.loop?.role === "check" || step.gate !== undefined)
			? hostVerificationSandbox(input.settings, workspaceRoot)
			: undefined;
	const commitAuthorship =
		isCommit && input.attributionEnabled && gitCommitAuthorSetting() === "auto"
			? resolvePancodeCommitAuthorship(workspaceRoot)
			: null;
	const runInput: CodeStepRunInput = {
		runId: codeRunId,
		...(mutatedPaths.size > 0 ? { mutatedPaths: [...mutatedPaths] } : {}),
		...(notes.length > 0 ? { notes } : {}),
		...(step.args ? { args: step.args } : {}),
		stepId: step.id,
		command,
		workspaceRoot,
		artifactDir: codeStepDir(fleetRootId),
		signal,
		...(shellSandbox !== undefined ? { shellSandbox } : {}),
		...(step.gate !== undefined ? { substitutions: { path: step.gate.path } } : {}),
		...(isCommit && evidence !== null && originalMessage !== null
			? {
					substitutions: {
						commitMessage: attributeCommitMessage(
							originalMessage,
							evidence,
							input.attributionEnabled,
							commitAuthorship === null ? {} : { pancodeAuthorFor: commitAuthorship.human },
						),
					},
					requireWorkspaceChanges: true,
					stage: { baseline: fleet.commitBaseline, artifacts: commitArtifactsFor(step, priorResults) },
					commitAttribution: {
						enabled: input.attributionEnabled,
						evidence,
						...(commitAuthorship === null ? {} : { authorship: commitAuthorship }),
					},
				}
			: {}),
	};
	// Announced before the command runs, as an agent step is at launch, so
	// a code-only fleet reads as running while it runs and an ACP client
	// learns it started without waiting for the first command to finish.
	// Validated first, so a step that cannot start never reads as started.
	preflightCodeStep(runInput);
	const event = {
		stepId: step.id,
		kind: "code" as const,
		waveIndex: fleetPlanWaveIndex(fleet.livePlan, step.id),
		assignmentId: codeRunId,
		commandId: command.id,
	};
	stepDispatched(event);
	// Only a later code loop check consumes these paths, so a step with
	// none downstream pays for no git status or hashing.
	const tracksChanges =
		!isCommit &&
		step.scope === "workspace" &&
		fleet.livePlan.steps.some(
			(later) =>
				later.kind === "code" &&
				later.loop?.role === "check" &&
				later.gate === undefined &&
				executionPlanAncestors(fleet.livePlan, later.id).has(step.id),
		);
	const before = tracksChanges ? workspaceChangeSnapshot(workspaceRoot) : null;
	const outcome = await runCodeStep(runInput);
	if (tracksChanges) {
		const after = before === null ? null : workspaceChangeSnapshot(workspaceRoot);
		codeChangedPathsByStep.set(step.id, before === null || after === null ? null : workspaceChangedPaths(before, after));
	}
	if (isCommit && outcome.report.passed) {
		fleet.commitBaseline = commitPointSnapshot(workspaceRoot);
		if (fleet.commitBaseline !== null) writeCommitBaseline(codeStepDir(fleetRootId), fleet.commitBaseline);
	}
	if (step.verification === true) {
		// A pass over check files a worker in this run wrote proves only that the worker's check agrees
		// with the worker; it stays a pass but earns no Tested-by, and the run says why.
		const selfWritten: string[] = [];
		const writers: string[] = [];
		if (outcome.report.passed) {
			const ran = [command, ...(outcome.record.commandRuns ?? [])];
			for (const [stepId, receipt] of receiptsByStep) {
				const source = fleet.livePlan.steps.find((candidate) => candidate.id === stepId);
				if (source?.kind !== "agent" || source.scope !== "workspace") continue;
				const files = changedCheckFiles(ran, receipt.changedPaths, workspaceRoot);
				if (files.length === 0) continue;
				writers.push(stepId);
				selfWritten.push(...files);
			}
		}
		fleet.validationFresh = outcome.report.passed && !isVacuousCheckArgv(command.argv) && writers.length === 0;
		if (writers.length > 0)
			notice(
				`step ${step.id}: check passed without Tested-by: worker step${writers.length === 1 ? "" : "s"} ${writers.map((id) => `'${id}'`).join(", ")} changed the check's own files (${[...new Set(selfWritten)].sort().join(", ")})`,
			);
	}
	if (!telemetryHub().emit("code_step.settled", codeStepSettledFacts(outcome.record), rootTelemetry.context))
		throw new Error(`fleet code step '${step.id}' settlement could not be enqueued`);
	await rootTelemetry.flush();
	const recordPath = rootJournalPath;
	announceSettled(
		step,
		{
			...event,
			succeeded: outcome.report.passed,
			terminalRunId: outcome.record.runId,
			// No model ran, so there was nothing to price.
			pricing: sumPricing([{ usd: { kind: "absent", reason: "not-applicable" }, pricedBy: "none" }]),
			codeStep: outcome.record,
			recordPath,
		},
		(settled) => {
			if (input.onStepSettled !== undefined) input.onStepSettled(settled);
			else
				notice(
					`step ${step.id} code:${command.id}: ${settled.succeeded ? "passed" : "failed"}${settled.failureReason !== undefined ? ` reason=${settled.failureReason}` : ""} exit=${outcome.report.exitCode} ${outcome.record.durationMs}ms record=${recordPath}`,
				);
		},
	);
	return {
		stepId: step.id,
		assignmentId: outcome.record.runId,
		terminalRunId: outcome.record.runId,
		runDigest: outcome.record.reportDigest,
		commandRecord: { journal: fleetRootId, digest: outcome.record.reportDigest },
		output: step.gate === undefined ? outcome.output : gateFailureLines(outcome.report.outputExcerpt),
		succeeded: outcome.report.passed,
		// The runner authored this report itself, so its provenance is
		// valid by construction; only the command's verdict can be red.
		integrityValid: true,
		...(outcome.unrepairable ? { unrepairable: true as const } : {}),
	};
}
