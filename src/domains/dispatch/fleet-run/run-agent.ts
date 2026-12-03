// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../../core/hash.js";
import { appendUnrunPackageChecksNote } from "../../../core/host-verification.js";
import { hostVerificationSandbox } from "../../../core/sandbox/host-verification-sandbox.js";
import { sumRunSpend } from "../../../core/telemetry/pricing.js";
import { renderPricing } from "../../../core/telemetry/render.js";
import { codeStepDir, runCodeStep } from "../code-step.js";
import type { DispatchRequest } from "../contract.js";
import { buildDelegationProposalBriefing, validateDelegationPlan } from "../delegation-plan.js";
import type { ExecutionHandoff } from "../execution-handoff.js";
import type { ExecutionPlanAgentStep } from "../execution-plan.js";
import { gateAuthorContractKind } from "../execution-role.js";
import type { ExecutionStepResult, PlanSeat } from "../execution-scheduler.js";
import { expectRedFailure, gateBaselineFailure } from "../fleet-gate.js";
import { fleetPlanWaveIndex, fleetStepIntent, stepRunOf } from "../fleet-step-run.js";
import { type FleetRunScope, stepRequestOrigin, verifyDispatchStepRoute } from "./scope.js";

export async function runFleetAgentStep(
	fleet: Pick<
		FleetRunScope,
		| "refuseCanceledAdmission"
		| "receiptsByStep"
		| "workspaceRoot"
		| "input"
		| "decisionRefs"
		| "fleetRootId"
		| "proposalMembers"
		| "dispatch"
		| "memberReceipts"
		| "recordMemberReceipts"
		| "stepDispatched"
		| "collectMemberReceipts"
		| "announceSettled"
		| "notice"
		| "livePlan"
		| "validationFresh"
		| "independentReviewFresh"
	>,
	step: ExecutionPlanAgentStep,
	handoffs: ReadonlyArray<ExecutionHandoff>,
	reservation: { ownerId: string; memberId: string },
	place: PlanSeat,
	signal?: AbortSignal,
): Promise<{ assignmentId: string; result: Promise<ExecutionStepResult> }> {
	const {
		refuseCanceledAdmission,
		receiptsByStep,
		workspaceRoot,
		input,
		decisionRefs,
		fleetRootId,
		proposalMembers,
		dispatch,
		memberReceipts,
		recordMemberReceipts,
		stepDispatched,
		collectMemberReceipts,
		announceSettled,
		notice,
	} = fleet;
	refuseCanceledAdmission();
	// A loop repair is attempt n of the same logical work, so it enters
	// the run ledger as one: recovery evidence, not a fresh observation.
	const attempt = step.loop?.role === "repair" ? step.loop.attempt : 0;
	const parentReceipt = step.planParentId === undefined ? undefined : receiptsByStep.get(step.planParentId);
	if (step.planParentId !== undefined && parentReceipt === undefined) {
		throw new Error(`fleet dynamic step '${step.id}' has no terminal plan-step run`);
	}
	// The fleet write boundary is deliberately enforced after the step. The enforcer in
	// write-boundary-enforcer.ts snapshots and verifies the step window. Pre-emptive
	// confinement for declared commands would require a command sandbox, which does not exist.
	//
	// That enforcement split is exactly why a step's declared `writes:` reaches
	// typed intent as `relevant_paths` rather than as `write_roots`. The
	// playbook already said what this position may change and the enforcer
	// already holds it; restating it as intent write roots would mint a second
	// grant enforced at the per-tool worker seam, which refuses outright on the
	// subprocess and ACP runtimes a fleet may legitimately route a step to.
	// Carrying it as declared scope changes no authority and gets the
	// playbook's own paths into project-rule selection and worker context,
	// where prose tokens scraped from the rendered prompt were standing in for
	// a declaration the playbook had already made.
	const stepIntent = fleetStepIntent(step.writes);
	const request: DispatchRequest = {
		agentId: step.agentId,
		executionRole: step.executionRole,
		task: step.task,
		cwd: workspaceRoot,
		...(stepIntent === null ? {} : { intent: stepIntent }),
		...(input.turnConstraints !== undefined ? { turnConstraints: input.turnConstraints } : {}),
		predecessorHandoffs: handoffs,
		...stepRequestOrigin(input),
		...(decisionRefs.length > 0 ? { decisionRefs } : {}),
		lineage: {
			parentRunId: parentReceipt?.runId ?? input.resume?.record.id ?? fleetRootId,
			rootRunId: fleetRootId,
			attempt,
			depth: parentReceipt === undefined ? 1 : 2,
		},
		reservation,
		...place,
		...(step.loop?.role === "check"
			? {
					gate: {
						role: "reviewer" as const,
						group: `${fleetRootId}:${step.loop.loopId}`,
						cycle: step.loop.attempt,
						subjects: handoffs.map((handoff) => ({
							runId: handoff.terminalRunId,
							digest: handoff.runDigest,
						})),
					},
				}
			: {}),
		...(step.scope === "readonly" ? { readOnly: true as const } : {}),
		...(step.connection !== undefined ? { connection: step.connection } : {}),
		...(step.profile !== undefined ? { workerProfile: step.profile } : {}),
		...(step.expect === "red" ? { expect: "red" as const } : {}),
		...(step.plan !== undefined
			? { resultContractOverride: { kind: "delegation-plan" as const } }
			: step.gate !== undefined
				? { resultContractOverride: { kind: gateAuthorContractKind(step.executionRole) } }
				: {}),
	};
	if (step.plan?.proposals === true) {
		const members = await Promise.all(
			(proposalMembers.get(step.id) ?? []).map(async ({ memberId, request: proposalRequest }) => {
				try {
					// Each proposal owns capacity independently; hostRun preserves its published fleet lineage.
					const proposal = await dispatch.dispatch(
						{
							...proposalRequest,
							lineage: {
								parentRunId: fleetRootId,
								rootRunId: `${reservation.ownerId}:${memberId}`,
								attempt: 0,
								depth: 1,
							},
							reservation: { ownerId: reservation.ownerId, memberId },
						},
						undefined,
						{
							...(signal ? { signal } : {}),
							hostRun: {
								runId: fleetRootId,
								lineage: { parentRunId: null, rootRunId: fleetRootId, attempt: 0, depth: 0 },
							},
						},
					);
					const cancel = () => dispatch.abort(proposal.runId);
					signal?.addEventListener("abort", cancel, { once: true });
					if (signal?.aborted) cancel();
					void (async () => {
						for await (const _event of proposal.events) {
							/* Proposal events are drained while their final answers are collected. */
						}
					})().catch(() => {});
					try {
						const member = await memberReceipts(proposal.runId, await proposal.finalPromise);
						return { agent: proposalRequest.agentId, member };
					} finally {
						try {
							await dispatch.drainMember?.(proposal.runId);
						} finally {
							signal?.removeEventListener("abort", cancel);
						}
					}
				} catch {
					// A proposal is advisory; admission or worker failure must not cancel its siblings.
					return { agent: proposalRequest.agentId, member: null };
				}
			}),
		);
		const proposals: Array<{ agent: string; output: string }> = [];
		for (const { agent, member } of members) {
			const receipt = member === null ? null : await recordMemberReceipts(member);
			const output =
				receipt?.exitCode === 0 &&
				(receipt.outcome === undefined || receipt.outcome === "succeeded") &&
				receipt.output?.state === "final"
					? receipt.output.text
					: "[proposal failed]";
			proposals.push({ agent, output });
		}
		request.briefing = buildDelegationProposalBriefing(proposals);
	}
	signal?.throwIfAborted();
	verifyDispatchStepRoute(input, step.id, request);
	const handle = await dispatch.dispatch(request, undefined, signal ? { signal } : undefined);
	const waveIndex = fleetPlanWaveIndex(fleet.livePlan, step.id);
	stepDispatched({
		stepId: step.id,
		kind: "agent",
		waveIndex,
		assignmentId: handle.runId,
		agentId: step.agentId,
	});
	void (async () => {
		for await (const _event of handle.events) {
			/* background display drain */
		}
	})().catch(() => {});
	return {
		assignmentId: handle.runId,
		result: handle.finalPromise.then(async (firstReceipt) => {
			const receipt = await collectMemberReceipts(handle.runId, firstReceipt, step.id);
			if (step.scope === "workspace") {
				fleet.validationFresh = false;
				fleet.independentReviewFresh = false;
			}
			receiptsByStep.set(step.id, stepRunOf(receipt));
			// The result is the one dispatch handed back in memory: authentic as held.
			const integrityValid = true;
			const succeeded = receipt.exitCode === 0 && (receipt.outcome === undefined || receipt.outcome === "succeeded");
			// A test-first step that left no host-observed red hands on a test that states nothing.
			const redFailure = step.expect === "red" && succeeded ? expectRedFailure(receipt.verdict?.assurance) : null;
			let stepSucceeded = succeeded && redFailure === null;
			let failureReason: string | undefined = succeeded
				? (redFailure ?? undefined)
				: (receipt.outcomeDetail ?? receipt.outcomeCode ?? receipt.outcome ?? "worker failed");
			let gatePathHash: string | undefined;
			let delegationPlanHash: string | undefined;
			let delegationPlan: ExecutionStepResult["delegationPlan"];
			if (step.gate !== undefined && succeeded) {
				let gateBytes = "";
				try {
					gateBytes = readFileSync(join(workspaceRoot, step.gate.path), "utf8");
				} catch {
					gateBytes = "";
				}
				gatePathHash = sha256Hex(gateBytes);
				const command = input.commands?.commands.get(step.gate.commandId);
				if (gateBytes.length === 0 || command === undefined) {
					stepSucceeded = false;
					failureReason = gateBytes.length === 0 ? "gate_path_missing" : "gate_command_missing";
				} else {
					const shellSandbox = hostVerificationSandbox(input.settings, workspaceRoot);
					const baseline = await runCodeStep({
						stepId: `${step.id}.baseline`,
						command,
						workspaceRoot,
						artifactDir: codeStepDir(fleetRootId),
						substitutions: { path: step.gate.path },
						...(shellSandbox !== undefined ? { shellSandbox } : {}),
					});
					const baselineFailure = gateBaselineFailure(baseline.report.passed);
					if (baselineFailure !== null) {
						stepSucceeded = false;
						failureReason = baselineFailure;
					}
				}
			}
			if (step.plan !== undefined && succeeded) {
				let value: unknown = null;
				try {
					value = JSON.parse(receipt.output?.state === "final" ? receipt.output.text : "");
				} catch {
					value = null;
				}
				const validated = validateDelegationPlan({
					value,
					roster: step.plan.roster,
					maxTasks: step.plan.maxTasks,
					writes: step.writes ?? [],
				});
				if (!validated.ok) {
					stepSucceeded = false;
					failureReason = validated.reason;
				} else {
					delegationPlanHash = validated.hash;
					delegationPlan = validated.plan;
				}
			}
			// Settle only after the gate baseline and the delegation-plan
			// validation have run: a receipt that succeeded on its own can
			// still fail the step, and the operator must see that reason.
			announceSettled(
				step,
				{
					stepId: step.id,
					kind: "agent",
					waveIndex,
					assignmentId: handle.runId,
					agentId: step.agentId,
					succeeded: stepSucceeded,
					terminalRunId: receipt.runId,
					pricing: sumRunSpend([receipt]),
					run: receipt,
					...(failureReason !== undefined ? { failureReason } : {}),
				},
				(settled) => {
					if (input.onStepSettled !== undefined) input.onStepSettled(settled);
					else
						notice(
							`step ${step.id} ${step.agentId}: ${settled.succeeded ? "succeeded" : "failed"}${settled.failureReason !== undefined ? ` reason=${settled.failureReason}` : ""} assignment=${handle.runId} terminal-run=${receipt.runId} cost=${renderPricing(receipt.spend.pricing)}`,
						);
				},
			);
			return {
				stepId: step.id,
				assignmentId: handle.runId,
				terminalRunId: receipt.runId,
				runDigest: receipt.digest,
				output: appendUnrunPackageChecksNote(
					receipt.output?.state === "final" ? receipt.output.text : "",
					receipt.refusedPackageChecks,
				),
				succeeded: stepSucceeded,
				integrityValid,
				...(receipt.decisionRefs !== undefined ? { decisionRefs: receipt.decisionRefs } : {}),
				...(failureReason !== undefined ? { failureReason } : {}),
				...(gatePathHash !== undefined ? { gatePathHash } : {}),
				...(delegationPlanHash !== undefined ? { delegationPlanHash } : {}),
				...(delegationPlan !== undefined ? { delegationPlan } : {}),
			};
		}),
	};
}
