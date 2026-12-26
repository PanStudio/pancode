// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { relative, resolve } from "node:path";
import { noRepository } from "../../core/internal-git-run.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { isRecord } from "../../core/type-guards.js";
import { selectWorkerContext } from "../../domains/context/worker/select.js";
import type { DispatchPreviewWave, DispatchRequest, DispatchSelectRule } from "../../domains/dispatch/contract.js";
import {
	type AgentRoleFactsResolver,
	councilJudgeAgentId,
	gateDeciderAgentId,
	reviewerGateSeat,
	withRunRole,
} from "../../domains/dispatch/execution-role.js";
import {
	COUNCIL_JUDGE_PROMPT,
	COUNCIL_MIN_MEMBERS,
	councilBallotContract,
	councilSeatDownReason,
	councilTooFewLiveSeats,
	JUDGE_GATE_PROMPT,
	renderCompeteTeamMemberTask,
	renderCouncilVoteMemberTask,
} from "../../domains/dispatch/gate-role-prompts.js";
import { narrowDispatchIntentToReadOnly } from "../../domains/dispatch/intent.js";
import { renderDispatchReviewerTask } from "../../domains/dispatch/intent-requirements.js";
import { planCardLimitsUnderTimeout } from "../../domains/dispatch/run-limits.js";
import { confineGrantOnlyWriters, writerSetConflict } from "../../domains/dispatch/writer-set.js";
import { parseCompeteBranch } from "../compete-worktrees.js";
import type { ResolvedPlanTask } from "../dispatch-admission.js";
import {
	councilMemberPersona,
	type DispatchRejectedTask,
	type dispatchRequestsFromArgs,
	RefusedTasksError,
	resolveEachTask,
	stringArg,
	taskForbidsWritesRefusal,
	timeoutMsArg,
} from "../dispatch-arguments.js";
import {
	admitCollectiveAddition,
	admitDependencyPlan,
	type DependencyPlanAdmission,
	dependencyTaskRefs,
	sealDependencyPlan,
} from "../dispatch-dependency-plan.js";
import { normalizeDispatchAdmission } from "../dispatch-normalize.js";
import {
	dispatchPlanTopology,
	type ResolvedDispatchPlanArtifact,
	withCompeteCandidateRoute,
	withResolvedDispatchPlan,
} from "../dispatch-plan.js";
import { admitPlaybookCall } from "../dispatch-playbook.js";
import { unknownDispatchFieldRefusal } from "../dispatch-schema.js";
import {
	loadVerifiedScoutSource,
	prepareScoutContinuation,
	scoutContinuationRefFromArgs,
} from "../dispatch-scout-admission.js";
import {
	type DispatchEnvelopeSettings,
	type DispatchMode,
	type DispatchToolDeps,
	effectiveDispatchTimeoutMs,
} from "../dispatch-types.js";
import { gitCheckoutRoot, gitHeadIsUnborn, WORKTREE_UNBORN_HEAD_MESSAGE } from "../task-worktree.js";
import {
	admitDiscardCall,
	admitLandCall,
	announceOverlappingWriteRoots,
	COMPETE_NO_REVIEW_MESSAGE,
	COMPETE_SELECT_ONLY_MESSAGE,
	COMPETE_SINGLE_TASK_MESSAGE,
	competeSelectFromArgs,
	competeSettingsFromArgs,
	councilSettingsFromArgs,
	REVIEW_SINGLE_TASK_MESSAGE,
	reviewSettingsFromArgs,
} from "./settings.js";

function worktreeRefusal(
	request: DispatchRequest,
	mode: DispatchMode,
	specs: ReturnType<DispatchToolDeps["getAgentSpecs"]>,
): string | null {
	if (request.worktree !== true) return null;
	if (mode === "compete")
		return "worktree_compete_incompatible: compete gives every candidate its own worktree; drop worktree.";
	const parentCheckout = gitCheckoutRoot(process.cwd());
	if (parentCheckout === null)
		return `worktree_non_git_checkout: ${noRepository(process.cwd())}, so there is nothing to branch a worktree from; drop worktree.`;
	if (gitHeadIsUnborn(parentCheckout)) return WORKTREE_UNBORN_HEAD_MESSAGE;
	if (specs.find((candidate) => candidate.id === request.agentId)?.capabilityClass === "read-only")
		return `worktree_read_only_agent: ${request.agentId} writes nothing, so it takes no worktree; drop worktree from this task.`;
	return request.cwd !== undefined && relativePathEscapes(relative(parentCheckout, resolve(request.cwd)))
		? `worktree_cwd_outside_checkout: cwd ${request.cwd} is outside the checkout ${parentCheckout}; drop worktree or name a cwd inside it.`
		: null;
}

function parseBatchSelect(
	args: Record<string, unknown>,
	mode: DispatchMode,
	review: unknown,
	requests: ReadonlyArray<DispatchRequest>,
): { ok: true; select?: DispatchSelectRule } | { ok: false; message: string } {
	if (args.select === undefined || mode === "compete") return { ok: true };
	const worktreeBatch =
		mode === "parallel" && review === undefined && requests.length > 0 && requests.every((r) => r.worktree === true);
	if (!worktreeBatch) {
		return {
			ok: false,
			message:
				mode === "parallel"
					? "dispatch: select on a parallel batch requires worktree: true on every task (and no review gate)"
					: COMPETE_SELECT_ONLY_MESSAGE,
		};
	}
	return competeSelectFromArgs(args, requests[0]?.cwd ?? process.cwd());
}

/**
 * What admission of a call's stripped arguments reads from its controller. The wave notice is a live view: reserving a
 * plan sets it, and the snapshot taken after that reservation carries it.
 */
export interface StrippedArgumentScope {
	readonly deps: DispatchToolDeps;
	readonly dependencyPlans: DependencyPlanAdmission;
	readonly roleFacts: AgentRoleFactsResolver;
	parseRequests(
		args: Record<string, unknown>,
		refused: ReadonlyArray<DispatchRejectedTask>,
	): ReturnType<typeof dispatchRequestsFromArgs>;
	shapeRejection(args: Record<string, unknown>, message: string): Record<string, unknown>;
	trustExecution: DependencyPlanAdmission["trustExecution"];
	markPrepared: DependencyPlanAdmission["markPrepared"];
	preparationFailure: DependencyPlanAdmission["fail"];
	resolvedCostCeiling: DependencyPlanAdmission["costCeilingUsd"];
	dispatchExecutionSnapshot: DependencyPlanAdmission["dispatchExecutionSnapshot"];
	resolveTask: DependencyPlanAdmission["resolveTask"];
	markReservedPlan: DependencyPlanAdmission["markReservedPlan"];
	readonly reservedWaveNotice: string | null;
}

const ENVELOPE_FIELDS = new Map<string, keyof DispatchEnvelopeSettings>([
	["deadline_ms", "deadlineMs"],
	["tokens", "tokens"],
	["runs", "runs"],
]);

function envelopeSettingsFromArgs(
	args: Record<string, unknown>,
): { ok: true; envelope?: DispatchEnvelopeSettings } | { ok: false; message: string } {
	const raw = args.envelope;
	if (raw === undefined) return { ok: true };
	if (!isRecord(raw)) return { ok: false, message: "dispatch: envelope must be an options object" };
	const unknown = Object.keys(raw).filter((key) => !ENVELOPE_FIELDS.has(key));
	if (unknown.length > 0) {
		return {
			ok: false,
			message: `dispatch: envelope has unknown field${unknown.length === 1 ? "" : "s"} ${unknown.join(", ")}; expected deadline_ms, tokens, or runs`,
		};
	}
	const envelope: DispatchEnvelopeSettings = {};
	for (const [field, key] of ENVELOPE_FIELDS) {
		const value = raw[field];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
			return { ok: false, message: `dispatch: envelope.${field} must be a positive integer` };
		}
		envelope[key] = value;
	}
	if (Object.keys(envelope).length === 0) {
		return { ok: false, message: "dispatch: envelope must specify at least one of deadline_ms, tokens, or runs" };
	}
	return { ok: true, envelope };
}

function envelopeRefusal(
	envelope: DispatchEnvelopeSettings | undefined,
	mode: DispatchMode,
	detach: unknown,
	expectedRuns: number,
): string | null {
	if (envelope === undefined) return null;
	if (mode !== "parallel" && mode !== "compete")
		return `dispatch: envelope is supported only for parallel or compete dispatch; got '${mode}'`;
	if (detach === true) return "dispatch: envelope cannot combine with detach: true";
	if (envelope.runs !== undefined && envelope.runs < expectedRuns) {
		const subject = mode === "compete" ? "candidate run count" : "task count";
		return `dispatch: envelope.runs (${envelope.runs}) must be at least the ${subject} (${expectedRuns})`;
	}
	if (envelope.tokens !== undefined && envelope.tokens < expectedRuns) {
		return `dispatch: envelope.tokens (${envelope.tokens}) must allow at least 1 token per run (${expectedRuns} runs)`;
	}
	return null;
}

function resolveParallelBatchTasks(input: {
	args: Record<string, unknown>;
	parsed: { requests: ReadonlyArray<DispatchRequest>; positions: ReadonlyArray<number> };
	specs: ReturnType<DispatchToolDeps["getAgentSpecs"]>;
	openWave: (width: number) => DispatchPreviewWave | undefined;
	resolveTask: StrippedArgumentScope["resolveTask"];
}): ResolvedDispatchPlanArtifact["tasks"] {
	const { args, parsed, specs, openWave, resolveTask } = input;
	const isWriterRequest = (request: DispatchRequest): boolean =>
		request.readOnly !== true && specs.find((spec) => spec.id === request.agentId)?.capabilityClass === "workspace-edit";
	if (args.writers === 1) {
		let countedFirstWriter = false;
		const simultaneousWidth = parsed.requests.filter((request) => {
			if (!isWriterRequest(request)) return true;
			if (!countedFirstWriter) {
				countedFirstWriter = true;
				return true;
			}
			return false;
		}).length;
		const batchWave = openWave(simultaneousWidth);
		let firstWriterScheduled = false;
		return resolveEachTask(args, parsed, (request, position) => {
			let taskWave = batchWave;
			if (isWriterRequest(request)) {
				if (!firstWriterScheduled) firstWriterScheduled = true;
				else taskWave = undefined;
			}
			return resolveTask(request, "task", position, taskWave);
		});
	}
	const batchWave = openWave(parsed.requests.length);
	return resolveEachTask(args, parsed, (request, position) => resolveTask(request, "task", position, batchWave));
}

function resolveCouncilBatchTasks(input: {
	args: Record<string, unknown>;
	base: DispatchRequest;
	council: NonNullable<Extract<ReturnType<typeof councilSettingsFromArgs>, { ok: true }>["council"]>;
	deps: DispatchToolDeps;
	openWave: (width: number) => DispatchPreviewWave | undefined;
	resolveTask: StrippedArgumentScope["resolveTask"];
	shapeRejection: StrippedArgumentScope["shapeRejection"];
}):
	| { ok: true; tasks: ResolvedDispatchPlanArtifact["tasks"]; downSeats: Array<{ label: string; reason: string }> }
	| { ok: false; rejected: Record<string, unknown> } {
	const { args, base, council, deps, openWave, resolveTask, shapeRejection } = input;
	const tasks: ResolvedDispatchPlanArtifact["tasks"] = [];
	const subjects: Array<{ runId: string; digest: null }> = [];
	// A seat whose connection is down in round 1 sits out every round as a failed seat (FL-4).
	const downSeats: Array<{ label: string; reason: string }> = [];
	for (let round = 1; round <= council.rounds; round += 1) {
		const roundWave = openWave(council.members.length - downSeats.length);
		for (const [index, member] of council.members.entries()) {
			if (downSeats.some((seat) => seat.label === member.label)) continue;
			const memberRequest: DispatchRequest = {
				...base,
				...(member.agent !== undefined ? { agentId: member.agent } : {}),
				executionRole: "seat",
				readOnly: true,
				toolProfile: "council-read-only",
				...(base.intent === undefined ? {} : { intent: narrowDispatchIntentToReadOnly(base.intent) }),
				...councilMemberPersona(
					deps.getAgentSpecs().find((spec) => spec.id === (member.agent ?? base.agentId)),
					council.synthesis,
					base.systemPrompt,
				),
				...(council.synthesis === "vote"
					? {
							task: renderCouncilVoteMemberTask(base.task),
							resultContractOverride: councilBallotContract(base.task),
						}
					: {}),
				...(member.route !== undefined ? { route: member.route } : {}),
				gate: { role: "member", group: "plan-preview", cycle: round },
			};
			let task: ResolvedPlanTask;
			try {
				task = resolveTask(memberRequest, "member", (round - 1) * council.members.length + index + 1, roundWave);
			} catch (error) {
				const reason = round === 1 ? councilSeatDownReason(error) : null;
				if (reason === null) throw error;
				downSeats.push({ label: member.label, reason });
				continue;
			}
			if (task.host !== "local" || task.hostKind !== "local") {
				return { ok: false, rejected: shapeRejection(args, `council_member_remote_host: ${member.label}`) };
			}
			task.council = {
				label: member.label,
				...(member.color ? { color: member.color } : {}),
				round,
				rounds: council.rounds,
				synthesis: council.synthesis,
			};
			if (round === council.rounds) subjects.push({ runId: `plan-member-${member.label}`, digest: null });
			tasks.push(task);
		}
		if (round === 1 && council.members.length - downSeats.length < COUNCIL_MIN_MEMBERS) {
			return { ok: false, rejected: shapeRejection(args, councilTooFewLiveSeats(council.members.length, downSeats)) };
		}
	}
	if (council.synthesis === "judge") {
		const judgeRequest: DispatchRequest = {
			agentId: councilJudgeAgentId(council.judge?.agent, base.agentId),
			...(base.budget === undefined ? {} : { budget: base.budget }),
			...(base.record === undefined ? {} : { record: base.record }),
			executionRole: "judge",
			task: "Plan-time capability check for council synthesis.",
			systemPrompt: COUNCIL_JUDGE_PROMPT,
			readOnly: true,
			toolProfile: "council-read-only",
			gate: { role: "synthesis", group: "plan-preview", cycle: council.rounds, subjects },
			...(council.judge?.host ? { host: council.judge.host } : {}),
			...(council.judge?.hosts ? { hosts: [...council.judge.hosts] } : {}),
			...(council.judge?.route !== undefined ? { route: council.judge.route } : {}),
		};
		const judgeTask = resolveTask(judgeRequest, "synthesis", 1);
		if (judgeTask.host !== "local" || judgeTask.hostKind !== "local") {
			return { ok: false, rejected: shapeRejection(args, "council_member_remote_host: judge") };
		}
		judgeTask.council = {
			label: "synthesis",
			round: council.rounds,
			rounds: council.rounds,
			synthesis: council.synthesis,
		};
		tasks.push(judgeTask);
	}
	return { ok: true, tasks, downSeats };
}

/**
 * Prepare a call for admission. A batch that loses tasks starts over without them, so width, answer budget, writer
 * conflicts and the plan are judged on the tasks that run.
 */
export function prepareStrippedArguments(
	scope: StrippedArgumentScope,
	args: Record<string, unknown>,
): Record<string, unknown> {
	const refused: DispatchRejectedTask[] = [];
	for (;;) {
		try {
			return prepareWithoutRefused(scope, args, refused);
		} catch (error) {
			if (!(error instanceof RefusedTasksError)) throw error;
			refused.push(...error.tasks);
		}
	}
}

function prepareWithoutRefused(
	scope: StrippedArgumentScope,
	args: Record<string, unknown>,
	refused: ReadonlyArray<DispatchRejectedTask>,
): Record<string, unknown> {
	const {
		deps,
		dependencyPlans,
		roleFacts,
		parseRequests,
		shapeRejection,
		trustExecution,
		markPrepared,
		preparationFailure,
		resolvedCostCeiling,
		dispatchExecutionSnapshot,
		resolveTask,
		markReservedPlan,
	} = scope;
	const unknownField = unknownDispatchFieldRefusal(args, deps.getSchemaComposition?.());
	if (unknownField !== null) return shapeRejection(args, unknownField);
	if (args.list === true) return trustExecution(markPrepared(args), { kind: "list" });
	if (args.land !== undefined) return admitLandCall(dependencyPlans, args);
	if (args.discard !== undefined) return admitDiscardCall(dependencyPlans, args);
	const playbook = admitPlaybookCall(dependencyPlans, args);
	if (playbook !== null) return playbook;
	const continuation = scoutContinuationRefFromArgs(args);
	if (!continuation.ok) return preparationFailure(args, continuation.message);
	if (continuation.ref !== null) {
		try {
			const source = loadVerifiedScoutSource({
				ref: continuation.ref,
				dispatch: deps.dispatch,
				agentSpecs: deps.getAgentSpecs(),
			});
			const prepared = prepareScoutContinuation({
				source,
				authorization: deps.getAutonomy?.() === "yolo" ? "yolo-policy" : "operator-plan-approval",
				planAgentSelection: deps.dispatch.planAgentSelection,
				costCeilingUsd: resolvedCostCeiling(),
			});
			return sealDependencyPlan(dependencyPlans, args, prepared);
		} catch (error) {
			return preparationFailure(args, error);
		}
	}
	if (args.apply_winner !== undefined) {
		if (!isRecord(args.apply_winner)) {
			return shapeRejection(args, "dispatch: apply_winner must be an options object");
		}
		const branch = stringArg(args.apply_winner, "branch");
		if (branch === undefined) return shapeRejection(args, "dispatch: apply_winner.branch is required");
		const parsed = parseCompeteBranch(branch);
		if (parsed === null) {
			return shapeRejection(
				args,
				"dispatch: apply_winner.branch must be a pancode/compete/<group>/<n> or <slot>.<member> branch",
			);
		}
		try {
			const cwd = resolve(stringArg(args.apply_winner, "cwd") ?? process.cwd());
			return trustExecution(
				markPrepared(
					withResolvedDispatchPlan(args, {
						version: 3,
						topology: "compete",
						source: null,
						maxWorkers: null,
						onFailure: null,
						tasks: [],
						costCeilingUsd: resolvedCostCeiling(),
						deadlineMs: null,
						confirmation: { branch, group: parsed.group, index: parsed.index, cwd },
					}),
				),
				{ kind: "apply-winner", branch, cwd },
			);
		} catch (error) {
			return preparationFailure(args, error);
		}
	}
	const parsed = parseRequests(args, refused);
	if (!parsed.ok) return shapeRejection(args, parsed.message);
	try {
		const inheriting = parsed.requests.filter((request) => request.context && request.context.mode !== "isolated");
		if (inheriting.length > 0) {
			const source = deps.captureWorkerContext?.();
			if (!source) throw new Error("worker context: no active parent conversation is available");
			for (const request of inheriting) {
				const policy = request.context;
				if (!policy || policy.mode === "isolated") continue;
				request.contextSeed = selectWorkerContext(
					source,
					policy,
					request.intent ? [...request.intent.readRoots, ...request.intent.relevantPaths, ...request.intent.writeRoots] : [],
				);
			}
		}
	} catch (error) {
		return preparationFailure(args, error);
	}
	const collective = stringArg(args, "collective");
	if (args.collective !== undefined && collective === undefined) {
		return shapeRejection(args, "dispatch: collective must be a non-empty string");
	}
	const admitProposal = stringArg(args, "admit_proposal");
	if (args.admit_proposal !== undefined && admitProposal === undefined) {
		return shapeRejection(args, "dispatch: admit_proposal must be a non-empty string");
	}
	if (admitProposal !== undefined && collective === undefined) {
		return shapeRejection(args, "dispatch: admit_proposal requires collective");
	}
	if (collective !== undefined) {
		return admitCollectiveAddition(dependencyPlans, args, parsed, collective, admitProposal);
	}
	const dependency = dependencyTaskRefs(args);
	if (!dependency.ok) return shapeRejection(args, dependency.message);
	if (dependency.refs !== null) return admitDependencyPlan(dependencyPlans, args, parsed, dependency.refs);
	if (
		args.mode !== undefined &&
		!["parallel", "sequential", "pipeline", "compete", "council"].includes(String(args.mode))
	) {
		return shapeRejection(
			args,
			`dispatch: mode must be parallel, sequential, pipeline, compete, or council; got '${String(args.mode)}'`,
		);
	}
	const mode: DispatchMode =
		args.mode === "sequential"
			? "sequential"
			: args.mode === "pipeline"
				? "pipeline"
				: args.mode === "compete"
					? "compete"
					: args.mode === "council"
						? "council"
						: "parallel";
	if (args.writers !== undefined && args.writers !== 1) {
		return shapeRejection(args, "dispatch: writers must be 1 when present");
	}
	if (args.writers === 1 && mode !== "parallel") {
		return shapeRejection(args, "dispatch: writers is supported only for parallel dispatch");
	}
	// A detached batch launches every task at once and never reads writers,
	// so accepting both would silently drop the serialization asked for.
	if (args.writers === 1 && args.detach === true) {
		return shapeRejection(
			args,
			"dispatch: writers: 1 cannot combine with detach: true; a detached batch starts every task at once. Dispatch serialized writers attached, or detach writers that use worktree: true or disjoint intent.write_roots.",
		);
	}
	const envelopeResult = envelopeSettingsFromArgs(args);
	if (!envelopeResult.ok) return shapeRejection(args, envelopeResult.message);
	const specs = deps.getAgentSpecs();
	const notices = normalizeDispatchAdmission({
		args,
		requests: parsed.requests,
		positions: parsed.positions,
		mode,
		specs,
	});
	const writesArtifact = (id: string) => specs.find((spec) => spec.id === id)?.capabilityClass === "artifact-write";
	try {
		resolveEachTask(args, parsed, (request) => {
			const refusal = taskForbidsWritesRefusal(request, writesArtifact) ?? worktreeRefusal(request, mode, specs);
			if (refusal !== null) throw new Error(`dispatch: ${refusal}`);
		});
		if (mode === "parallel" && args.writers !== 1) {
			const conflict = writerSetConflict(parsed.requests, specs);
			if (conflict !== null && !confineGrantOnlyWriters(parsed.requests, specs)) {
				// Only tasks that would run can conflict, so one refused on its own is refused first.
				if (deps.dispatch.preview !== undefined)
					resolveEachTask(args, parsed, (request, position) => resolveTask(request, "task", position));
				return shapeRejection(args, conflict);
			}
			announceOverlappingWriteRoots(deps, args, parsed.requests, parsed.positions);
		}
	} catch (error) {
		if (error instanceof RefusedTasksError) throw error;
		return preparationFailure(args, error);
	}
	const reviewResult = reviewSettingsFromArgs(args);
	if (!reviewResult.ok) return shapeRejection(args, reviewResult.message);
	if (reviewResult.review !== undefined) {
		if (mode === "compete") return shapeRejection(args, COMPETE_NO_REVIEW_MESSAGE);
		if (mode !== "parallel") return shapeRejection(args, `dispatch: review does not combine with mode=${mode}`);
		if (parsed.requests.length !== 1 || parsed.requests[0] === undefined) {
			return shapeRejection(args, REVIEW_SINGLE_TASK_MESSAGE);
		}
	}
	if (mode === "compete" && (parsed.requests.length !== 1 || parsed.requests[0] === undefined)) {
		return shapeRejection(args, COMPETE_SINGLE_TASK_MESSAGE);
	}
	const batchSelectResult = parseBatchSelect(args, mode, reviewResult.review, parsed.requests);
	if (!batchSelectResult.ok) return shapeRejection(args, batchSelectResult.message);
	const batchSelect = batchSelectResult.select;
	if (batchSelect !== undefined) for (const request of parsed.requests) request.submissionSelect = batchSelect;
	const competeResult =
		mode === "compete" ? competeSettingsFromArgs(args, parsed.requests[0]?.cwd ?? process.cwd()) : undefined;
	if (competeResult !== undefined && !competeResult.ok) return shapeRejection(args, competeResult.message);
	const expectedRuns =
		mode === "compete" && competeResult !== undefined
			? competeResult.compete.candidates * (competeResult.compete.team ?? 1)
			: parsed.requests.length;
	const envelopeError = envelopeRefusal(envelopeResult.envelope, mode, args.detach, expectedRuns);
	if (envelopeError !== null) return shapeRejection(args, envelopeError);
	const councilResult = mode === "council" ? councilSettingsFromArgs(args, deps) : undefined;
	if (councilResult !== undefined && !councilResult.ok) return shapeRejection(args, councilResult.message);
	if (mode === "council") {
		if (parsed.requests.length !== 1 || parsed.requests[0] === undefined) {
			return shapeRejection(args, "dispatch: council requires exactly one task");
		}
		if (reviewResult.review !== undefined) return shapeRejection(args, "dispatch: council cannot combine with review");
		if ((parsed.requests[0].resolvedVerification?.length ?? 0) > 0) {
			return shapeRejection(args, "council_verification_unsupported");
		}
	}
	if (mode !== "compete" && args.team !== undefined) {
		return shapeRejection(args, "dispatch: team is only supported in compete mode");
	}
	// A detach the runner cannot honour is refused here, with the runner's own words, so normalize notices
	// describing rewrites of a request that never runs are dropped with it (CLI-P34).
	if (args.detach === true) {
		if (mode !== "parallel") return shapeRejection(args, `dispatch: detach only supports parallel mode; got '${mode}'`);
		if (reviewResult.review !== undefined) {
			return shapeRejection(args, "dispatch: detach cannot combine with a review gate; run gated dispatch attached");
		}
	}
	if (envelopeResult.envelope !== undefined && reviewResult.review !== undefined) {
		return shapeRejection(args, "dispatch: envelope cannot combine with review");
	}
	const snapshotFields = {
		requests: parsed.requests,
		positions: parsed.positions,
		...(parsed.rejectedTasks.length > 0 ? { rejectedTasks: parsed.rejectedTasks } : {}),
		...(notices.length > 0 ? { notices } : {}),
		mode,
		review: reviewResult.review,
		compete: competeResult?.ok === true ? competeResult.compete : undefined,
		council: councilResult?.ok === true ? councilResult.council : undefined,
		...(envelopeResult.envelope !== undefined ? { envelope: envelopeResult.envelope } : {}),
		...(batchSelect !== undefined ? { select: batchSelect } : {}),
	};
	if (
		parsed.requests.some((request) => request.externalReadRoot !== undefined) &&
		(mode !== "parallel" || reviewResult.review !== undefined)
	)
		return shapeRejection(
			args,
			"external_read_mode_unsupported: Outside Scouts require independent parallel tasks without review.",
		);
	if (deps.dispatch.preview === undefined) {
		const marked = markPrepared(args);
		return trustExecution(marked, dispatchExecutionSnapshot(marked, snapshotFields));
	}
	try {
		const topology = dispatchPlanTopology(args);
		const openWave = (width: number) => (width > 1 ? deps.dispatch.beginPreviewWave?.(width) : undefined);
		const tasks: ResolvedDispatchPlanArtifact["tasks"] = [];
		if (reviewResult.review !== undefined) {
			const base = parsed.requests[0];
			if (base === undefined) return shapeRejection(args, REVIEW_SINGLE_TASK_MESSAGE);
			const seat = reviewerGateSeat(reviewResult.review.reviewer, deps.getAgentSpecs());
			for (let cycle = 1; cycle <= reviewResult.review.maxCycles; cycle += 1) {
				const subject = { runId: `plan-builder-${cycle}`, digest: null };
				tasks.push(
					resolveTask(
						withRunRole({ ...base, gate: { role: "builder", group: "plan-preview", cycle } }, roleFacts),
						"builder",
						cycle,
					),
				);
				tasks.push(
					resolveTask(
						{
							agentId: seat.agentId,
							...(base.budget === undefined ? {} : { budget: base.budget }),
							...(base.record === undefined ? {} : { record: base.record }),
							executionRole: "reviewer",
							task: renderDispatchReviewerTask(base.task, subject.runId, cycle, base.intent),
							systemPrompt: seat.systemPrompt,
							readOnly: true,
							gate: { role: "reviewer", group: "plan-preview", cycle, subjects: [subject] },
							...(base.cwd !== undefined ? { cwd: base.cwd } : {}),
							...(reviewResult.review.host !== undefined ? { host: reviewResult.review.host } : {}),
							...(reviewResult.review.hosts !== undefined ? { hosts: [...reviewResult.review.hosts] } : {}),
							...(reviewResult.review.route !== undefined ? { route: reviewResult.review.route } : {}),
						},
						"reviewer",
						cycle,
					),
				);
			}
		} else if (mode === "compete") {
			const compete = competeResult?.ok === true ? competeResult.compete : undefined;
			if (compete === undefined) throw new Error("dispatch: compete admission settings are unavailable");
			const base = parsed.requests[0];
			if (base === undefined) return shapeRejection(args, COMPETE_SINGLE_TASK_MESSAGE);
			const subjects: Array<{ runId: string; digest: null }> = [];
			const teamSize = compete.team ?? 1;
			const candidateTask = renderCompeteTeamMemberTask(base.task, teamSize);
			const candidateWave = openWave(compete.candidates * teamSize);
			let position = 0;
			for (let candidate = 1; candidate <= compete.candidates; candidate += 1) {
				for (let member = 1; member <= teamSize; member += 1) {
					position += 1;
					subjects.push({ runId: `plan-candidate-${position}`, digest: null });
					tasks.push(
						resolveTask(
							withRunRole(
								{
									...withCompeteCandidateRoute(base, compete.candidateRoutes, candidate),
									task: candidateTask,
									gate: { role: "candidate", group: "plan-preview", cycle: candidate },
								},
								roleFacts,
							),
							"candidate",
							position,
							candidateWave,
						),
					);
				}
			}
			tasks.push(
				resolveTask(
					{
						agentId: gateDeciderAgentId(compete.judge?.agent),
						...(base.budget === undefined ? {} : { budget: base.budget }),
						...(base.record === undefined ? {} : { record: base.record }),
						executionRole: "judge",
						task:
							compete.select !== undefined
								? `Plan-time capability check for the ${compete.candidates}-candidate tie-breaker judge (winner selected by host check '${compete.select.check}', metric '${compete.select.metric}', direction ${compete.select.direction}; judge runs only on an exact tie).`
								: `Plan-time capability check for the ${compete.candidates}-candidate judge.`,
						systemPrompt: JUDGE_GATE_PROMPT,
						readOnly: true,
						gate: { role: "judge", group: "plan-preview", cycle: 1, subjects },
						...(base.cwd !== undefined ? { cwd: base.cwd } : {}),
						...(compete.judge?.host !== undefined ? { host: compete.judge.host } : {}),
						...(compete.judge?.hosts !== undefined ? { hosts: [...compete.judge.hosts] } : {}),
						...(compete.judge?.route !== undefined ? { route: compete.judge.route } : {}),
					},
					"judge",
					1,
				),
			);
		} else if (mode === "council") {
			const council = councilResult?.ok === true ? councilResult.council : undefined;
			const base = parsed.requests[0];
			if (council === undefined || base === undefined)
				throw new Error("dispatch: council admission settings are unavailable");
			const resolvedCouncil = resolveCouncilBatchTasks({
				args,
				base,
				council,
				deps,
				openWave,
				resolveTask,
				shapeRejection,
			});
			if (!resolvedCouncil.ok) return resolvedCouncil.rejected;
			tasks.push(...resolvedCouncil.tasks);
			if (resolvedCouncil.downSeats.length > 0)
				snapshotFields.council = { ...council, downSeats: resolvedCouncil.downSeats };
		} else if (mode === "parallel") {
			tasks.push(
				...resolveParallelBatchTasks({
					args,
					parsed,
					specs,
					openWave,
					resolveTask,
				}),
			);
		} else {
			tasks.push(...resolveEachTask(args, parsed, (request, position) => resolveTask(request, "task", position)));
		}
		// The preview cannot see the call's timeout_ms, the only timer that stops a whole run (M6).
		const effectiveTimeoutMs = effectiveDispatchTimeoutMs(timeoutMsArg(args), envelopeResult.envelope);
		if (effectiveTimeoutMs !== undefined)
			for (const task of tasks)
				if (task.limits !== undefined) task.limits = planCardLimitsUnderTimeout(task.limits, effectiveTimeoutMs);

		// Scope has already been resolved on tasks. Rendering the raw call here
		// would discard its typed intent and run legacy prose inference again.
		const planScale =
			tasks.length > 1 ||
			topology === "compete" ||
			tasks.some((task) => task.host !== "local" || task.failover === "approved");
		if (!planScale) {
			const marked = parsed.requests.some((request) => request.intent !== undefined || request.contextSeed !== undefined)
				? markPrepared(
						withResolvedDispatchPlan(args, {
							version: 3,
							topology,
							source: null,
							maxWorkers: null,
							onFailure: null,
							tasks,
							costCeilingUsd: resolvedCostCeiling(),
							deadlineMs: null,
						}),
					)
				: markPrepared(args);
			return trustExecution(marked, dispatchExecutionSnapshot(marked, snapshotFields));
		}
		const marked = markReservedPlan(args, {
			version: 3,
			topology,
			source: null,
			maxWorkers: null,
			onFailure: null,
			tasks,
			costCeilingUsd: resolvedCostCeiling(),
			deadlineMs: null,
		});
		const waveNotice = scope.reservedWaveNotice;
		return trustExecution(
			marked,
			dispatchExecutionSnapshot(
				marked,
				waveNotice === null
					? snapshotFields
					: { ...snapshotFields, notices: [...(snapshotFields.notices ?? []), waveNotice] },
			),
		);
	} catch (error) {
		if (error instanceof RefusedTasksError) throw error;
		return preparationFailure(args, error);
	}
}
