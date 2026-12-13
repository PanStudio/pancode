// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { evaluateSkillToolSurface } from "../core/skill-activation.js";
import { type TelemetryContext, telemetryContext, withToolTelemetryContext } from "../core/telemetry/context.js";
import { ToolNames } from "../core/tool-names.js";
import { turnAllowsTool, turnDelegatesTool } from "../core/turn-constraints.js";
import type { DispatchPreparationOptions, DispatchRequest } from "../domains/dispatch/contract.js";
import { compileExecutionPlan, requireAgentSteps } from "../domains/dispatch/execution-plan.js";
import { editableCollective, liveEditApproval } from "../domains/dispatch/live-collectives.js";
import { newRunId } from "../domains/dispatch/state.js";
import type { RunPlanProvenance } from "../domains/dispatch/types.js";
import { activeDecisionRefs } from "../domains/session/decision-board.js";
import { describeReadRoots, sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { COMPETE_NO_REVIEW_MESSAGE, COMPETE_SINGLE_TASK_MESSAGE } from "./dispatch-admission/settings.js";
import type { DispatchAdmissionState } from "./dispatch-admission.js";
import type { DispatchRejectedTask } from "./dispatch-arguments.js";
import {
	createStartupAbortScope,
	fallbackProgressBus,
	mergeDispatchPreparation,
	type RegisteredDispatchToolDeps,
} from "./dispatch-call.js";
import { competeErrorMessage, competeResult, runApplyWinner, runCompete } from "./dispatch-compete.js";
import { councilResult, runCouncil } from "./dispatch-council.js";
import {
	backgroundedDispatchResult,
	createBackgroundSwitch,
	DispatchBackgroundedError,
	registerBackgroundControl,
	runDetached,
} from "./dispatch-detach.js";
import { recoverPendingGateEvidence } from "./dispatch-gate-runs.js";
import { PipelineHaltError, runBatch, runPipeline, runSequential, runWriterLimitedBatch } from "./dispatch-modes.js";
import {
	type ApprovedExternalReadRoot,
	type CompletedRun,
	completeRun,
	dispatchApprovalLines,
	dispatchDetails,
	formatDispatchOutput,
	withNotRetried,
} from "./dispatch-output.js";
import {
	describeDispatchPlan,
	provenancePlanSource,
	RESOLVED_DISPATCH_PLAN_ARGUMENT,
	type ResolvedDispatchPlanArtifact,
	sourceExecutionPlanHash,
	withResolvedPlanTaskPin,
} from "./dispatch-plan.js";
import { type PlaybookExecutionSnapshot, runPlaybookCall } from "./dispatch-playbook.js";
import { REVIEW_SINGLE_TASK_MESSAGE, reviewGateResult, runReviewGated } from "./dispatch-review.js";
import { createDispatchRunEventRegistry } from "./dispatch-run-events.js";
import { dependencyPlanAuthorityGranted, runDependencyPlan } from "./dispatch-scout.js";
import {
	type DispatchAddToCollectiveExecutionSnapshot,
	type DispatchApplyWinnerExecutionSnapshot,
	type DispatchDiscardExecutionSnapshot,
	type DispatchEnvelopeSummary,
	type DispatchExecutionSnapshot,
	type DispatchLandExecutionSnapshot,
	type DispatchResultForm,
	type DispatchToolDeps,
	effectiveDispatchTimeoutMs,
} from "./dispatch-types.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * Prefix the tool name once. Errors raised inside the dispatch domain already
 * name themselves, and blind prefixing turned those into `dispatch: dispatch:
 * ...`, which spends the first eleven bytes of a short error saying the same
 * thing twice.
 */
function dispatchErrorMessage(err: unknown): string {
	const message = competeErrorMessage(err);
	return message.startsWith("dispatch: ") ? message : `dispatch: ${message}`;
}

async function ensureGateEvidenceRecovered(deps: RegisteredDispatchToolDeps): Promise<ToolResult | null> {
	try {
		await recoverPendingGateEvidence(deps);
		return null;
	} catch (error) {
		return {
			kind: "error",
			message: `dispatch: pending gate evidence recovery failed closed: ${competeErrorMessage(error)}`,
		};
	}
}

/** `dispatch land` / `dispatch discard`: host-side kept-worktree action behind an operator card. */
async function runWorktreeCardSnapshot(
	deps: RegisteredDispatchToolDeps,
	snapshot: DispatchLandExecutionSnapshot | DispatchDiscardExecutionSnapshot,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	// Boot recovery settles a dead run's claim; until then fleet land reads its branch as running.
	await deps.dispatch.awaitStartupRecovery?.();
	const signal = options?.signal !== undefined ? { signal: options.signal } : {};
	const land = snapshot.kind === "land";
	const res = land
		? await deps.dispatch.landKeptTask({ ref: snapshot.ref, cwd: snapshot.cwd, ...signal })
		: await deps.dispatch.discardKeptTasks({ refs: snapshot.refs, cwd: snapshot.cwd, ...signal });
	const refText = land ? snapshot.ref : snapshot.refs.join(", ");
	const details = {
		mode: snapshot.kind,
		outcome: res.outcome,
		...(res.branch !== undefined ? { branch: res.branch } : {}),
		...(res.targets !== undefined ? { targets: res.targets } : {}),
	};
	const label = res.branch ?? res.targets?.join(", ") ?? refText;
	return res.outcome === "refused" || res.outcome === "partial"
		? { kind: "error", message: `dispatch: ${snapshot.kind} ${refText}: ${res.detail}`, details }
		: { kind: "ok", output: `dispatch ${snapshot.kind} ${label}: ${res.detail}.`, details };
}

/** `dispatch({ collective, ... })`: add one or more tasks to an open collective via a live R3 graph edit. */
async function runCollectiveAddSnapshot(
	deps: RegisteredDispatchToolDeps,
	snapshot: DispatchAddToCollectiveExecutionSnapshot,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const found = editableCollective(
		deps.dispatch.collectives,
		{ collective: snapshot.collective },
		options?.sessionId ?? deps.dispatch.owner?.().sessionId ?? null,
	);
	if (!found.ok) return { kind: "error", message: `dispatch: ${found.reason}` };
	const { handle } = found;
	const approval = liveEditApproval(options?.approval, deps.getAutonomy?.() ?? "default", snapshot.readOnly);
	const decisionRefs = activeDecisionRefs(deps.getDecisionBoard?.() ?? []);
	const additions = snapshot.requests.map((rawRequest, index) => {
		const stepId = snapshot.stepIds[index] ?? `add-${index + 1}`;
		const authority = snapshot.authorities[index] ?? "read-only";
		const contract = snapshot.contracts[index] ?? "code-report";
		const depsList = snapshot.dependencies[index] ?? [];
		const request: DispatchRequest = {
			...structuredClone(rawRequest),
			...(decisionRefs.length > 0 ? { decisionRefs } : {}),
		};
		const scope =
			authority === "read-only" || authority === "verification" ? ("readonly" as const) : ("workspace" as const);
		const writes = request.intent?.writeRoots;
		return {
			step: {
				id: stepId,
				kind: "agent" as const,
				agentId: request.agentId,
				executionRole: request.executionRole,
				scope,
				expectedResultContract: contract,
				requestedAuthority: authority,
				approvedAuthority: approval !== undefined ? authority : null,
				dependencies: [...depsList],
				task: request.task,
				...(writes !== undefined && writes.length > 0 ? { writes: [...writes] } : {}),
			},
			request,
		};
	});
	const result = await handle.applyEdit({
		...(approval === undefined ? {} : { approval }),
		add: additions,
		...(snapshot.admitProposal === undefined ? {} : { refs: [snapshot.admitProposal] }),
	});
	if (!result.ok) {
		return { kind: "error", message: `dispatch: ${result.reason}` };
	}
	const addedSteps = result.added.map((entry) => entry.stepId);
	const proposalNote = snapshot.admitProposal === undefined ? "" : ` (admitting proposal ${snapshot.admitProposal})`;
	const noticeBlock =
		snapshot.notices !== undefined && snapshot.notices.length > 0 ? `\n${snapshot.notices.join("\n")}` : "";
	return {
		kind: "ok",
		output: `added ${addedSteps.length} task(s) [${addedSteps.join(", ")}] to collective ${handle.collectiveId} (entry ${result.entryId})${proposalNote}.${noticeBlock}`,
		details: {
			mode: "collective-add",
			collective: handle.collectiveId,
			ledger: handle.ledgerId,
			entryId: result.entryId,
			addedSteps,
			added: result.added,
			...(snapshot.admitProposal === undefined ? {} : { admitProposal: snapshot.admitProposal }),
			...(snapshot.notices !== undefined && snapshot.notices.length > 0 ? { notices: snapshot.notices } : {}),
		},
	};
}

/** `dispatch list`: the agent roster. */
function listAgentCatalog(deps: RegisteredDispatchToolDeps): ToolResult {
	const catalog = deps.getAgentCatalog?.().trim() ?? "";
	if (catalog.length === 0) {
		return { kind: "error", message: "dispatch: no agent catalog is available in this context" };
	}
	return { kind: "ok", output: catalog };
}

/** A playbook call: the session's launcher runs the preview admission sealed, as an approved `/fleet run` would. */
async function runPlaybookSnapshot(
	deps: RegisteredDispatchToolDeps,
	admissionState: DispatchAdmissionState,
	args: Record<string, unknown>,
	snapshot: PlaybookExecutionSnapshot,
	options: ToolInvokeOptions | undefined,
): Promise<ToolResult> {
	const sealed = admissionState.trustedResolvedPlans.get(args);
	// A fleet run reads the dispatch ledger; boot recovery must settle the dead runs in it first.
	if (!snapshot.ref.preview) await deps.dispatch.awaitStartupRecovery?.();
	return runPlaybookCall({
		snapshot,
		port: deps.playbooks,
		sealedPlanHash: sealed?.source?.kind === "playbook" ? sealed.source.planHash : null,
		authorized: options?.approval?.actionClass === "dispatch" || deps.getAutonomy?.() === "yolo",
		...(options?.turnConstraints !== undefined ? { turnConstraints: options.turnConstraints } : {}),
		...(options?.toolCallId !== undefined ? { toolCallId: options.toolCallId } : {}),
		...(options?.signal !== undefined ? { signal: options.signal } : {}),
	});
}

/** `dispatch apply_winner`: merge an approved compete winner, held to the destination the operator approved. */
async function runApplyWinnerSnapshot(
	deps: RegisteredDispatchToolDeps,
	admissionState: DispatchAdmissionState,
	args: Record<string, unknown>,
	snapshot: DispatchApplyWinnerExecutionSnapshot,
	options: ToolInvokeOptions | undefined,
	gateTelemetry: TelemetryContext | undefined,
): Promise<ToolResult> {
	const trustedWinnerPlan = admissionState.trustedResolvedPlans.get(args);
	if (trustedWinnerPlan === undefined) {
		return { kind: "error", message: "dispatch: trusted winner-application plan is unavailable" };
	}
	const confirmation = trustedWinnerPlan.confirmation;
	if (confirmation !== undefined) {
		if (
			snapshot.branch !== confirmation.branch ||
			(confirmation.cwd !== undefined && snapshot.cwd !== confirmation.cwd)
		) {
			return { kind: "error", message: "dispatch: winner destination differs from the approved plan" };
		}
	}
	const approval = options?.approval;
	const authority =
		approval?.actionClass === "dispatch"
			? {
					outcome: "operator-confirmed" as const,
					requestId: approval.requestId,
					requestedBy: approval.requestedBy,
				}
			: deps.getAutonomy?.() === "yolo"
				? { outcome: "yolo-applied" as const }
				: null;
	let protectedPaths: string[];
	try {
		protectedPaths = deps.dispatch.protectedArtifactState?.().artifacts.map((artifact) => artifact.path) ?? [];
	} catch (error) {
		return {
			kind: "error",
			message: `dispatch: protected artifact state is unavailable: ${competeErrorMessage(error)}`,
		};
	}
	const planHash = describeDispatchPlan({
		apply_winner: { branch: snapshot.branch, cwd: snapshot.cwd },
		[RESOLVED_DISPATCH_PLAN_ARGUMENT]: trustedWinnerPlan,
	}).hash;
	return runApplyWinner(
		snapshot,
		planHash,
		authority,
		gateTelemetry,
		deps.competeWorktrees?.mergeWinner,
		protectedPaths,
	);
}

function withApprovalHeaderLines(result: ToolResult, lines: ReadonlyArray<string>): ToolResult {
	if (lines.length === 0) return result;
	const prefix = `${lines.join("\n")}\n`;
	const text =
		result.kind === "ok" ? { output: `${prefix}${result.output}` } : { message: `${prefix}${result.message}` };
	return {
		...result,
		...text,
		...(result.modelContext === undefined ? {} : { modelContext: `${prefix}${result.modelContext}` }),
	};
}

/**
 * Asks once for every outside read root the call's tasks name, so a batch raises one approval card instead of one
 * per root in turn: the pilot's six Scouts raised six, and four lapsed unanswered one after another (323). Each run
 * is granted only its own roots, and a refusal rejects every task that reads outside, saying why.
 */
async function approveExternalReadRoots(
	requests: ReadonlyArray<DispatchRequest>,
	snapshot: Extract<DispatchExecutionSnapshot, { kind: "dispatch" }>,
	approveExternalRead: DispatchToolDeps["approveExternalRead"],
	options: ToolInvokeOptions | undefined,
): Promise<{
	permitted: ReadonlyArray<DispatchRequest>;
	rejectedExternal: DispatchRejectedTask[];
	approvedExternal: ApprovedExternalReadRoot[];
}> {
	const roots = new Set<string>();
	const readers = new Map<DispatchRequest, number>();
	for (const [index, request] of requests.entries()) {
		if (request.externalReadRoot === undefined && !request.extraReadRoots?.length) continue;
		readers.set(request, snapshot.positions?.[index] ?? index + 1);
		if (request.externalReadRoot !== undefined) roots.add(request.externalReadRoot);
		for (const extra of request.extraReadRoots ?? []) roots.add(extra);
	}
	const [first] = readers;
	if (!first) return { permitted: requests, rejectedExternal: [], approvedExternal: [] };
	const paths = [...roots];
	const approval = (await approveExternalRead?.(paths, options, {
		position: first[1],
		count: requests.length + (snapshot.rejectedTasks?.length ?? 0),
		text:
			readers.size === 1
				? first[0].task
				: `(${readers.size} tasks read ${roots.size === 1 ? "this root" : "these roots"}) ${[...readers].map(([r, position]) => `#${position}: ${r.task}`).join(" | ")}`,
	})) ?? { refused: "this host cannot ask for it" };
	if ("refused" in approval) {
		const reason = "external_read_approval_required";
		const message = `${reason}: ${describeReadRoots(paths)} not approved for this dispatch: ${sanitizeCallTargetText(approval.refused)}`;
		return {
			permitted: requests.filter((request) => !readers.has(request)),
			rejectedExternal: [...readers.values()].map((position) => ({ position, reason, message })),
			approvedExternal: [],
		};
	}
	return {
		permitted: requests.map((request) => {
			if (!readers.has(request)) return request;
			const runId = request.runIdHint ?? newRunId();
			const bound = (root: string) => ({ root, ...approval, runId });
			return {
				...request,
				runIdHint: runId,
				...(request.externalReadRoot !== undefined ? { externalReadApproval: bound(request.externalReadRoot) } : {}),
				...(request.extraReadRoots?.length ? { extraReadRootApprovals: request.extraReadRoots.map(bound) } : {}),
			};
		}),
		rejectedExternal: [],
		approvedExternal: paths.map((root) => ({ root, ...approval })),
	};
}

async function runCompeteMode(input: {
	deps: RegisteredDispatchToolDeps;
	requests: ReadonlyArray<DispatchRequest>;
	review: unknown;
	snapshot: Extract<DispatchExecutionSnapshot, { kind: "dispatch" }>;
	resolvedPlan: ResolvedDispatchPlanArtifact | null;
	autonomy: ReturnType<NonNullable<DispatchToolDeps["getAutonomy"]>>;
	timeoutMs: number | undefined;
	deadlineAt: number | undefined;
	signal: AbortSignal | undefined;
	gateTelemetry: TelemetryContext | undefined;
	sessionId: string | null | undefined;
	maxOutputBytes: number;
	resultForm: DispatchResultForm;
}): Promise<ToolResult> {
	const {
		deps,
		requests,
		review,
		snapshot,
		resolvedPlan,
		autonomy,
		timeoutMs,
		deadlineAt,
		signal,
		gateTelemetry,
		sessionId,
	} = input;
	if (requests.length !== 1 || requests[0] === undefined) return { kind: "error", message: COMPETE_SINGLE_TASK_MESSAGE };
	if (review !== undefined) return { kind: "error", message: COMPETE_NO_REVIEW_MESSAGE };
	if (snapshot.compete === undefined)
		return { kind: "error", message: "dispatch: trusted compete settings are unavailable" };
	const recoveryError = await ensureGateEvidenceRecovered(deps);
	if (recoveryError !== null) return recoveryError;
	let compete = structuredClone(snapshot.compete);
	if (resolvedPlan !== null) {
		const judge = resolvedPlan.tasks.find((task) => task.role === "judge");
		if (judge === undefined) return { kind: "error", message: "dispatch: resolved compete plan has no judge task" };
		compete = {
			...compete,
			judge: { agent: judge.agent, route: `${judge.connection}/${judge.model}`, host: judge.host },
			resolvedTasks: resolvedPlan.tasks,
		};
	}
	try {
		const outcome = await runCompete(
			deps,
			requests[0],
			compete,
			autonomy,
			timeoutMs,
			signal,
			gateTelemetry,
			sessionId,
			snapshot.envelope,
			deadlineAt,
		);
		return competeResult(deps, outcome, autonomy, input.maxOutputBytes, input.resultForm);
	} catch (err) {
		return { kind: "error", message: dispatchErrorMessage(err) };
	}
}

function worktreeConstraintRefusal(
	snapshot: DispatchExecutionSnapshot | undefined,
	constraints: ToolInvokeOptions["turnConstraints"],
): string | null {
	const kind = snapshot?.kind;
	const applies =
		kind === "apply-winner" ||
		kind === "land" ||
		kind === "discard" ||
		(kind === "dispatch" && snapshot?.mode === "compete");
	if (constraints === undefined || !applies) return null;
	if (constraints.readOnly === true) {
		return "dispatch: compete/worktree application cannot run under a read-only ceiling";
	}
	if (!turnDelegatesTool(constraints, ToolNames.Write)) {
		return "dispatch: compete/worktree application requires write in the delegated tool scope (pass --delegate-tools including write, or --allow-tools when no delegation ceiling is set)";
	}
	return null;
}

export async function runDispatchTool(
	inputDeps: DispatchToolDeps,
	admissionState: DispatchAdmissionState,
	args: Record<string, unknown>,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	// Gates retain the host owner without redirecting routing facts out of the active session (#434).
	const runId = options?.hostRun?.runId ?? options?.runId;
	const sessionId = options?.sessionId ?? telemetryContext()?.sessionId;
	const gateTelemetry = withToolTelemetryContext(
		{
			...options,
			...(runId === undefined ? {} : { runId }),
			...(sessionId == null ? {} : { sessionId }),
		},
		telemetryContext,
	);
	const deps: RegisteredDispatchToolDeps = {
		...inputDeps,
		runEvents: inputDeps.runEvents ?? createDispatchRunEventRegistry(),
	};
	const snapshot = admissionState.trustedExecutionSnapshots.get(args);
	const worktreeRefusal = worktreeConstraintRefusal(snapshot, options?.turnConstraints);
	if (worktreeRefusal !== null) {
		// Registry runs roll back via disposeAdmissionArguments; direct tool.run callers release their reservation here.
		const ownerId = admissionState.trustedReservationOwners.get(args);
		if (ownerId !== undefined) deps.dispatch.reservations?.rollbackUnconsumed(ownerId);
		return { kind: "error", message: worktreeRefusal };
	}
	if (snapshot?.kind === "list") return listAgentCatalog(deps);
	if (snapshot?.kind === "land" || snapshot?.kind === "discard") return runWorktreeCardSnapshot(deps, snapshot, options);
	if (snapshot?.kind === "playbook") return runPlaybookSnapshot(deps, admissionState, args, snapshot, options);
	// Gate evidence and compete recovery below must not race the boot's own recovery of the same groups.
	await deps.dispatch.awaitStartupRecovery?.();
	if (snapshot?.kind === "apply-winner") {
		const recoveryError = await ensureGateEvidenceRecovered(deps);
		if (recoveryError !== null) return recoveryError;
		return runApplyWinnerSnapshot(deps, admissionState, args, snapshot, options, gateTelemetry);
	}
	if (snapshot?.kind === "collective-add") return runCollectiveAddSnapshot(deps, snapshot, options);
	if (snapshot?.kind !== "dispatch") {
		return { kind: "error", message: "dispatch: trusted execution admission snapshot is unavailable" };
	}
	const mode = snapshot.mode;
	if (options?.signal?.aborted) return { kind: "error", message: "dispatch: aborted" };
	const maxOutputBytes = snapshot.maxOutputBytes;
	const resultForm = snapshot.resultForm ?? "compact";
	const timeoutMs = snapshot.timeoutMs;
	const effectiveTimeoutMs = effectiveDispatchTimeoutMs(timeoutMs, snapshot.envelope);
	const deadlineAt = effectiveTimeoutMs === undefined ? undefined : Date.now() + effectiveTimeoutMs;
	// All modes, including derived Scout/review runs, share the invocation's
	// admission bounds. Keep these off the serializable approved request.
	const dispatch = deps.dispatch;
	const invocation = invocationDispatch(
		dispatch,
		{
			...(snapshot.detach ? { detached: true } : {}),
			...(options?.turnConstraints === undefined ? {} : { turnConstraints: structuredClone(options.turnConstraints) }),
			...(options?.hostRun === undefined ? {} : { hostRun: structuredClone(options.hostRun) }),
			// Detached runs observe the turn signal only while initial admission is in flight (see invocationDispatch).
			...(snapshot.detach || options?.signal === undefined ? {} : { signal: options.signal }),
			...(deadlineAt === undefined ? {} : { deadlineAt }),
		},
		snapshot.detach ? options?.signal : undefined,
	);
	deps.dispatch = invocation.dispatch;
	let review = snapshot.review === undefined ? undefined : structuredClone(snapshot.review);
	let council = snapshot.council === undefined ? undefined : structuredClone(snapshot.council);

	// Plan-scale calls are either approved at supervised admission or run
	// unstopped in yolo; every run seals the same plan hash.
	const autonomy = deps.getAutonomy?.() ?? "default";
	const authenticatedApproval = options?.approval?.actionClass === "dispatch" ? options.approval : undefined;
	const trustedResolvedPlan = admissionState.trustedResolvedPlans.get(args) ?? null;
	const planView = snapshot.planView;
	// Production preparation always registers the authoritative snapshot.
	// The parser remains available in dispatch-plan.ts for direct utility
	// tests/tools, but a hidden model-supplied field is never execution trust.
	const resolvedPlan = trustedResolvedPlan;
	const reservationOwnerId = admissionState.trustedReservationOwners.get(args);
	// Stamp this call's own id on every request before the mode branches
	// split them. Derived sub-requests that spread a base request inherit
	// it; the ones built fresh (reviewer, judge) copy it explicitly. A
	// surface that cannot find the parent still renders the run, just not
	// nested, so an absent id is never an error.
	// An operator-typed call files its runs under the operator, for display only.
	const parentToolCallId = options?.toolCallId;
	const stamp: Pick<DispatchRequest, "parentToolCallId" | "rootRequestOrigin"> = {
		...(parentToolCallId !== undefined && parentToolCallId.length > 0 ? { parentToolCallId } : {}),
		...(options?.operatorStarted === true ? { rootRequestOrigin: "user" as const } : {}),
	};
	let requests: ReadonlyArray<DispatchRequest> = snapshot.requests.map((request) => ({
		...structuredClone(request),
		...stamp,
	}));
	// Seal the parent board's active decisions onto every request on the same
	// terms as the parent id: from the live board here, never from model
	// arguments (the validation projection strips the field). Derived reviewer,
	// judge, and synthesis requests copy it from their base explicitly.
	const decisionRefs = activeDecisionRefs(deps.getDecisionBoard?.() ?? []);
	if (decisionRefs.length > 0) requests = requests.map((request) => ({ ...request, decisionRefs }));
	// A plan admission sealed as all read-only on this machine ran without the plan stop (`isReadOnlyPlan`); the
	// judgement is the sealed snapshot's, never the call's arguments, and holds only with the sealed plan present.
	const readOnlyPlan = planView.readOnlyPlan === true && resolvedPlan !== null;
	// An operator-approved, dependency-plan-sealed or read-only-exempt plan fixes the route it shows (failover none), so the
	// parser's route freedom ends here.
	if (authenticatedApproval !== undefined || (resolvedPlan?.source ?? null) !== null || readOnlyPlan)
		requests = requests.map(({ routeFree: _free, ...request }) => request);
	if (planView.planScale && deps.dispatch.preview !== undefined && resolvedPlan === null) {
		return { kind: "error", message: "dispatch: resolved plan is missing after admission" };
	}
	if (planView.planScale && autonomy !== "yolo" && authenticatedApproval === undefined && !readOnlyPlan) {
		return {
			kind: "error",
			message: "dispatch: resolved plan requires a registry-authenticated operator approval",
		};
	}
	if (resolvedPlan !== null) {
		const primaryRole =
			review !== undefined ? "builder" : mode === "compete" ? "candidate" : mode === "council" ? "member" : "task";
		const primaryTasks = resolvedPlan.tasks.filter((task) => task.role === primaryRole);
		const executionTasks = primaryRole === "task" ? primaryTasks : primaryTasks.slice(0, 1);
		if (executionTasks.length !== requests.length) {
			return {
				kind: "error",
				message: `dispatch: resolved plan has ${executionTasks.length} primary task(s), expected ${requests.length}`,
			};
		}
		requests = requests.map((request, index) => {
			const task = executionTasks[index];
			const pinned = withResolvedPlanTaskPin(request, task);
			return reservationOwnerId !== undefined && task?.role !== undefined && task.position !== undefined
				? {
						...pinned,
						reservation: {
							ownerId: reservationOwnerId,
							memberId: task.stepId ?? `${task.role}-${task.position}`,
						},
					}
				: pinned;
		});
		if (review !== undefined) {
			const reviewer = resolvedPlan.tasks.find((task) => task.role === "reviewer");
			if (reviewer === undefined) {
				return { kind: "error", message: "dispatch: resolved review plan has no reviewer task" };
			}
			review = {
				...review,
				reviewer: reviewer.agent,
				route: `${reviewer.connection}/${reviewer.model}`,
				host: reviewer.host,
				resolvedTasks: resolvedPlan.tasks,
			};
		}
		if (council !== undefined) council = { ...council, resolvedTasks: resolvedPlan.tasks };
	}
	if (planView.planScale) {
		const plan: RunPlanProvenance = {
			hash: planView.hash,
			topology: planView.topology,
			taskCount: planView.taskCount,
			approval: authenticatedApproval !== undefined ? "operator" : autonomy === "yolo" ? "yolo" : "read-only",
			source: provenancePlanSource(resolvedPlan?.source ?? null),
			...(authenticatedApproval !== undefined
				? {
						approvalRequestId: authenticatedApproval.requestId,
						approvalRequestedBy: authenticatedApproval.requestedBy,
					}
				: {}),
			// The approval was given for another plan hash than the one sealed above (WX3).
			...(authenticatedApproval?.carriedOver !== undefined
				? {
						approvalCarry: {
							approvedPlanHash: authenticatedApproval.carriedOver.approvedPlanHash ?? null,
							rewrittenPlanHash: planView.hash,
							extension: authenticatedApproval.carriedOver.extension,
						},
					}
				: {}),
			...(planView.costCeilingUsd !== undefined ? { costCeilingUsd: planView.costCeilingUsd } : {}),
		};
		requests = requests.map((request) => ({ ...request, plan }));
	}
	const backgroundRefusal =
		resolvedPlan?.topology === "fleet"
			? "a dependency plan drives its stages from this turn"
			: mode === "compete"
				? "compete holds its judge gate in this turn"
				: mode === "council"
					? "council holds its rounds and synthesis in this turn"
					: review !== undefined
						? "a review gate holds its cycle state in this turn"
						: mode === "pipeline" && requests.length > 1
							? "a pipeline threads each step's output through this turn"
							: deps.dispatch.detached === undefined
								? "detached batch records are unavailable in this context"
								: null;
	// Phase D: a worker ask routed to the main agent needs a caller that can
	// yield. The same topologies that cannot move to the background cannot
	// yield, and dispatch refuses main routing for them at admission.
	const grantRouteRefusal =
		backgroundRefusal ??
		(snapshot.writers === 1 && mode === "parallel" && requests.length > 1 && !snapshot.detach
			? "a writer-limited batch admits its writers from this turn"
			: null);
	const mainCanSteer =
		turnAllowsTool(options?.turnConstraints, ToolNames.Steer) &&
		(options?.allowedTools === undefined || options.allowedTools.includes(ToolNames.Steer)) &&
		evaluateSkillToolSurface(options?.pendingSkillPolicy, ToolNames.Steer) === null;
	requests = requests.map(({ mainGrantRoute: _route, ...request }) => ({
		...request,
		// No route makes resolveDispatchPermit apply unavailable-responder deny
		// immediately, rather than parking an ask main has no authority to answer.
		...(mainCanSteer
			? {
					mainGrantRoute:
						grantRouteRefusal === null ? { kind: "yield" as const } : { kind: "refused" as const, reason: grantRouteRefusal },
				}
			: {}),
	}));
	// Refuse a detach the runner cannot honour before any outside-root approval is asked.
	if (snapshot.detach && resolvedPlan?.topology !== "fleet") {
		if (mode !== "parallel") {
			return { kind: "error", message: `dispatch: detach only supports parallel mode; got '${mode}'` };
		}
		if (review !== undefined) {
			return {
				kind: "error",
				message: "dispatch: detach cannot combine with a review gate; run gated dispatch attached",
			};
		}
	}
	const background = createBackgroundSwitch();
	const { permitted, rejectedExternal, approvedExternal } = await approveExternalReadRoots(
		requests,
		snapshot,
		deps.approveExternalRead,
		options,
	);
	requests = permitted;
	// One refusal covers every task that reads outside, so it is said once with their positions.
	const [refusedTask] = rejectedExternal;
	const externalFailures =
		refusedTask === undefined
			? ""
			: `${rejectedExternal.length === 1 ? "task" : "tasks"} ${rejectedExternal.map((task) => task.position).join(", ")} rejected: ${refusedTask.message}`;
	if (requests.length === 0) {
		if (reservationOwnerId !== undefined) deps.dispatch.reservations?.rollbackUnconsumed(reservationOwnerId);
		return { kind: "error", message: externalFailures, details: { rejectedTasks: rejectedExternal } };
	}
	// Review and Scout both execute under mode=parallel, so the operator-facing
	// label names the topology they actually asked for.
	const backgroundLabel = resolvedPlan?.topology === "fleet" ? "fleet" : review !== undefined ? "review" : mode;
	const releaseBackground = registerBackgroundControl(deps, options?.toolCallId, {
		label: `dispatch (${backgroundLabel})`,
		refusal: backgroundRefusal,
		fire: () => background.fire(),
	});
	const runPermitted = async (): Promise<ToolResult> => {
		if (resolvedPlan?.topology === "fleet") {
			if (rejectedExternal.length)
				return { kind: "error", message: "dispatch: the dependency plan cannot run without its rejected tasks" };
			const executionPlan = admissionState.trustedExecutionPlans.get(args);
			if (executionPlan === undefined || resolvedPlan.source === null || reservationOwnerId === undefined) {
				return { kind: "error", message: "dispatch: trusted dependency plan is unavailable" };
			}
			if (executionPlan.hash !== sourceExecutionPlanHash(resolvedPlan.source)) {
				return { kind: "error", message: "dispatch: dependency plan hash drifted after admission" };
			}
			if (!dependencyPlanAuthorityGranted(resolvedPlan, authenticatedApproval !== undefined, autonomy === "yolo")) {
				return { kind: "error", message: "dispatch: dependency plan lacks authenticated authority grants" };
			}
			const executable = compileExecutionPlan({
				topology: executionPlan.topology,
				rootTask: executionPlan.rootTask,
				maxWorkers: executionPlan.maxWorkers,
				...(executionPlan.writers === 1 ? { writers: 1 as const } : {}),
				onFailure: executionPlan.onFailure,
				steps: requireAgentSteps(executionPlan.steps).map((step) => ({
					...step,
					approvedAuthority: step.requestedAuthority,
				})),
			});
			try {
				const outcome = await runDependencyPlan({
					dispatch: deps.dispatch,
					plan: executable,
					artifact: resolvedPlan,
					requests,
					reservationOwnerId,
					ownerSessionId: sessionId ?? deps.dispatch.owner?.().sessionId ?? null,
					...(options?.signal === undefined ? {} : { signal: options.signal }),
					register: (handle, agentId) =>
						deps.runEvents.registerSingle(handle, agentId, fallbackProgressBus(deps)).completion,
					complete: (receipt, summary) => {
						const completed = completeRun(deps, receipt, summary);
						return { value: completed, integrityValid: true };
					},
				});
				const output = formatDispatchOutput(
					"fleet",
					outcome.runs,
					maxOutputBytes,
					null,
					resultForm,
					deps.dispatch.agentTraits?.bind(deps.dispatch),
					approvedExternal,
				);
				const details = {
					...dispatchDetails(deps, "fleet", outcome.runs),
					executionPlanHash: executable.hash,
					skippedSteps: outcome.skipped,
					...(outcome.collectiveId === undefined ? {} : { collectiveId: outcome.collectiveId }),
					...(outcome.ledgerId === undefined ? {} : { ledgerId: outcome.ledgerId }),
				};
				const failed = outcome.runs.some((run) => run.receipt.exitCode !== 0) || outcome.skipped.length > 0;
				return failed ? { kind: "error", message: output, details } : { kind: "ok", output, details };
			} catch (error) {
				return {
					kind: "error",
					message: `dispatch: dependency plan failed: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		}

		if (snapshot.detach) {
			try {
				return withApprovalHeaderLines(
					await runDetached(
						deps,
						requests,
						options?.sessionId ?? null,
						reservationOwnerId === undefined ? undefined : { reservationOwnerId },
					),
					dispatchApprovalLines([], approvedExternal),
				);
			} catch (err) {
				return { kind: "error", message: dispatchErrorMessage(err) };
			}
		}

		if (mode === "compete") {
			return runCompeteMode({
				deps,
				requests,
				review,
				snapshot,
				resolvedPlan,
				autonomy,
				timeoutMs: effectiveTimeoutMs,
				deadlineAt,
				signal: options?.signal,
				gateTelemetry,
				sessionId,
				maxOutputBytes,
				resultForm,
			});
		}

		if (mode === "council") {
			if (requests.length !== 1 || requests[0] === undefined || council === undefined) {
				return { kind: "error", message: "dispatch: trusted council settings are unavailable" };
			}
			try {
				// A clip belongs to the journal of the call that convened the council: the session's (or a worker's own
				// run), open now. The gate's host run journal opens only at its seal, so a clip there was dropped unowned.
				const clipTelemetry = withToolTelemetryContext(
					{ ...options, ...(sessionId == null ? {} : { sessionId }) },
					telemetryContext,
				);
				const outcome = await runCouncil(deps, requests[0], council, timeoutMs, options?.signal, clipTelemetry, sessionId);
				return withApprovalHeaderLines(councilResult(deps, outcome), dispatchApprovalLines(outcome.runs, approvedExternal));
			} catch (err) {
				return { kind: "error", message: dispatchErrorMessage(err) };
			}
		}

		if (review !== undefined) {
			if (requests.length !== 1 || requests[0] === undefined) {
				return { kind: "error", message: REVIEW_SINGLE_TASK_MESSAGE };
			}
			if (mode !== "parallel") {
				return { kind: "error", message: `dispatch: review does not combine with mode=${mode}` };
			}
			const recoveryError = await ensureGateEvidenceRecovered(deps);
			if (recoveryError !== null) return recoveryError;
			try {
				const outcome = await runReviewGated(
					deps,
					requests[0],
					review,
					timeoutMs,
					options?.signal,
					gateTelemetry,
					sessionId,
				);
				return await reviewGateResult(deps, outcome, maxOutputBytes, resultForm);
			} catch (err) {
				return { kind: "error", message: dispatchErrorMessage(err) };
			}
		}

		try {
			let runs: CompletedRun[];
			// Only the concurrent fan-out has peers, so only it has a board.
			let board: string | null = null;
			let envelopeSummary: DispatchEnvelopeSummary | undefined;
			const { envelope, select } = snapshot;
			const yieldMail = grantRouteRefusal === null ? options?.operatorMail : undefined;
			if (mode === "pipeline" && requests.length > 1) {
				runs = await runPipeline(deps, requests, timeoutMs, options?.signal, sessionId, {
					explicitPreserve: args.apply === "preserve",
				});
			} else if (mode === "sequential" || mode === "pipeline" || (requests.length === 1 && !envelope && !select)) {
				// A single-task pipeline has nothing to thread, so it degrades to
				// plain sequential and no pipeline-input message is sent.
				runs = await runSequential(deps, requests, mode, timeoutMs, options?.signal, background, sessionId, yieldMail);
			} else {
				const batch =
					snapshot.writers === 1
						? await runWriterLimitedBatch(
								deps,
								requests,
								effectiveTimeoutMs,
								options?.signal,
								sessionId,
								envelope,
								select,
								deadlineAt,
							)
						: await runBatch(
								deps,
								requests,
								effectiveTimeoutMs,
								options?.signal,
								background,
								sessionId,
								envelope,
								select,
								deadlineAt,
								yieldMail,
							);
				({ runs, board, envelope: envelopeSummary } = batch);
			}
			runs = await withNotRetried(deps, runs);
			const output = formatDispatchOutput(
				mode,
				runs,
				maxOutputBytes,
				board,
				resultForm,
				deps.dispatch.agentTraits?.bind(deps.dispatch),
				approvedExternal,
				envelopeSummary,
			);
			const details = dispatchDetails(deps, mode, runs, board, envelopeSummary);
			if (runs.some((run) => run.receipt.exitCode !== 0)) return { kind: "error", message: output, details };
			return { kind: "ok", output, details };
		} catch (err) {
			if (err instanceof DispatchBackgroundedError) {
				return await backgroundedDispatchResult(deps, err, mode, options?.sessionId ?? null);
			}
			if (err instanceof PipelineHaltError) {
				const haltMessage = `dispatch: ${err.message}`;
				const haltRuns = await withNotRetried(deps, err.runs);
				const output = formatDispatchOutput(
					mode,
					haltRuns,
					maxOutputBytes,
					null,
					resultForm,
					deps.dispatch.agentTraits?.bind(deps.dispatch),
					approvedExternal,
				);
				return {
					kind: "error",
					message: `${haltMessage}\n\n${output}`,
					details: dispatchDetails(deps, "pipeline", haltRuns),
				};
			}
			return { kind: "error", message: dispatchErrorMessage(err) };
		}
	};
	try {
		const result = await runPermitted();
		if (!externalFailures) return result;
		return {
			kind: "error",
			message: `${externalFailures}\n\n${result.kind === "ok" ? result.output : result.message}`,
			details: { ...result.details, rejectedTasks: rejectedExternal },
			...(result.modelContext === undefined ? {} : { modelContext: `${externalFailures}\n\n${result.modelContext}` }),
		};
	} finally {
		invocation.settleStartup();
		releaseBackground();
	}
}

/**
 * The dispatch contract one invocation uses: every call carries the invocation's admission bounds merged with its own.
 * A detached invocation's members hear the turn's cancel only until startup settles, so Escape releases members still
 * queued for a slot while workers already running, and steps added later by graph edits, outlive the turn (#425).
 */
function invocationDispatch(
	dispatch: RegisteredDispatchToolDeps["dispatch"],
	basePreparation: DispatchPreparationOptions,
	detachedTurnSignal: AbortSignal | undefined,
): { dispatch: RegisteredDispatchToolDeps["dispatch"]; settleStartup(): void } {
	const startupAbort = createStartupAbortScope(detachedTurnSignal);
	let startupSettled = false;
	const preparation = (): DispatchPreparationOptions =>
		!startupSettled && startupAbort.signal !== undefined
			? { ...basePreparation, signal: startupAbort.signal }
			: basePreparation;
	return {
		dispatch: {
			...dispatch,
			dispatch: (request, observer, callPreparation) =>
				dispatch.dispatch(request, observer, mergeDispatchPreparation(preparation(), callPreparation)),
			dispatchBatch: (requests, callPreparation) =>
				dispatch.dispatchBatch(requests, mergeDispatchPreparation(preparation(), callPreparation)),
		},
		settleStartup: () => {
			startupSettled = true;
			startupAbort.detach();
		},
	};
}
