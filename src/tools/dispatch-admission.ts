// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { resolve } from "node:path";
import { pancodeProjectRoot } from "../core/project-root.js";
import { ToolNames } from "../core/tool-names.js";
import { isRecord } from "../core/type-guards.js";
import { THINKING_LEVELS, type ThinkingLevel } from "../core/views/thinking-levels.js";
import { isReadOnlyShadow } from "../domains/agents/index.js";
import { isReadOnlyExplorer } from "../domains/agents/spec.js";
import type {
	DispatchDerivedGrants,
	DispatchPlanTaskResolution,
	DispatchPreviewWave,
	DispatchRequest,
} from "../domains/dispatch/contract.js";
import type { ExecutionPlan } from "../domains/dispatch/execution-plan.js";
import { agentRoleFactsResolver } from "../domains/dispatch/execution-role.js";
import { normalizeDispatchIntent } from "../domains/dispatch/intent.js";
import { operatorNamedChecks } from "../domains/dispatch/operator-checks.js";
import { candidateForecastLines } from "../domains/dispatch/route-policy.js";
import { defaultRoutingIntent } from "../domains/dispatch/routing-intent.js";
import type { DispatchFailoverMode } from "../domains/dispatch/validation.js";
import { prepareStrippedArguments, type StrippedArgumentScope } from "./dispatch-admission/prepare.js";
import {
	type DispatchRejectedTask,
	dispatchRequestsFromArgs,
	maxOutputBytesArg,
	prepareDispatchArguments,
	timeoutMsArg,
} from "./dispatch-arguments.js";
import { type DependencyPlanAdmission, deepFreeze } from "./dispatch-dependency-plan.js";
import { derivedGrantsNarrow, dispatchInputChangesOnlyIntent, dispatchRewriteNarrows } from "./dispatch-narrowing.js";
import {
	DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT,
	type DispatchPlanView,
	describeDispatchPlan,
	RESOLVED_DISPATCH_PLAN_ARGUMENT,
	type ResolvedDispatchPlanArtifact,
	resolvedDispatchPlanFromArgs,
	withResolvedDispatchPlan,
} from "./dispatch-plan.js";
import type { DispatchExecutionSnapshot, DispatchSnapshotGateInput, DispatchToolDeps } from "./dispatch-types.js";
import type { HostEffectCall } from "./registry/contract.js";
import { gitCheckoutRoot } from "./task-worktree.js";
import { runnableChecksAtRoot } from "./verify/resolve.js";
import { judgedFileSha256, readJudgedFile } from "./verify/scripts.js";

/**
 * The six identity-sensitive stores which bind synchronous admission to the
 * later, dynamically loaded dispatch runner. They intentionally live for one
 * tool surface and are never serialized or reconstructed.
 */
export interface DispatchAdmissionState {
	readonly preparedAdmissionArgs: WeakSet<Record<string, unknown>>;
	readonly trustedResolvedPlans: WeakMap<Record<string, unknown>, ResolvedDispatchPlanArtifact>;
	readonly trustedReservationOwners: WeakMap<Record<string, unknown>, string>;
	readonly trustedExecutionSnapshots: WeakMap<Record<string, unknown>, DispatchExecutionSnapshot>;
	readonly trustedExecutionPlans: WeakMap<Record<string, unknown>, ExecutionPlan>;
	readonly taskResolutions: WeakMap<object, DispatchPlanTaskResolution>;
}

interface DispatchAdmissionController {
	readonly state: DispatchAdmissionState;
	prepareAdmissionArguments(args: Record<string, unknown>): Record<string, unknown>;
	disposeAdmissionArguments(args: Record<string, unknown>): void;
	prepareArguments(args: Record<string, unknown>): Record<string, unknown>;
	describeDispatchPlan(args: Record<string, unknown>): DispatchPlanView;
	hostEffectCalls(args: Record<string, unknown>): ReadonlyArray<HostEffectCall>;
	rewriteNarrows(original: Record<string, unknown>, rewritten: Record<string, unknown>): boolean;
}

export type ResolvedPlanTask = ResolvedDispatchPlanArtifact["tasks"][number];

function worktreeDestination(root: string | null): { worktreeDestination?: string } {
	return root === null ? {} : { worktreeDestination: root };
}

/** Raw intent objects already announced, so the plan preview and the run parse one call but warn once. */
const dotWriteRootNoticed = new WeakSet<object>();

/**
 * A write root of "." or "./" is read as the whole workspace, which is what an
 * empty list means: no boundary, and the worker keeps bash, verify and git.
 * Normalization drops it silently, and a receipt then shows `writeRoots: []`
 * beside a call that named a root. This says what the entry did.
 */
function announceDotWriteRoot(deps: DispatchToolDeps, rawIntent: unknown): void {
	if (deps.bus === undefined || !isRecord(rawIntent) || dotWriteRootNoticed.has(rawIntent)) return;
	const roots = rawIntent.write_roots;
	if (!Array.isArray(roots) || !roots.some((entry) => typeof entry === "string" && /^\.\/?$/u.test(entry.trim())))
		return;
	dotWriteRootNoticed.add(rawIntent);
	deps.bus.emit("run.scope_notice_raised", {
		code: "write_root_dot_unconfined",
		level: "warning",
		message:
			'[dispatch scope] intent.write_roots "." names the whole workspace, so it sets no write boundary: the worker may change any file and keeps bash, verify and git. To confine it, list the files or directories it may change; a confined run loses bash and verify.',
	});
}

/**
 * Text of the operator's latest message in the model-visible history, the
 * turn issuing this dispatch. Empty when no parent conversation is available.
 */
function operatorTurnText(deps: DispatchToolDeps): string {
	let snapshot: ReturnType<NonNullable<DispatchToolDeps["captureWorkerContext"]>> | undefined;
	try {
		snapshot = deps.captureWorkerContext?.();
	} catch {
		return "";
	}
	const messages = snapshot?.messages ?? [];
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index] as { role?: unknown; content?: unknown } | undefined;
		if (message?.role !== "user") continue;
		if (typeof message.content === "string") return message.content;
		if (!Array.isArray(message.content)) return "";
		return message.content
			.flatMap((part: unknown) => {
				const block = part as { type?: unknown; text?: unknown } | null;
				return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
			})
			.join("\n");
	}
	return "";
}

/**
 * Resolve a call's intent against the checks its workspace declares, sealing each named check as host verification will
 * run it. Shared with contests, whose gates are the same checks.
 */
export function resolveDispatchIntent(
	deps: DispatchToolDeps,
	rawIntent: unknown,
	where: { sessionWorkspace: string; cwd: string | undefined; externalReadRoot?: string | undefined },
): ReturnType<NonNullable<Parameters<typeof dispatchRequestsFromArgs>[1]["resolveIntent"]>> {
	const { sessionWorkspace, cwd, externalReadRoot } = where;
	// One root for discovery and for every sealed path, read once, so the
	// check the host later runs is the check the catalog declared there (F6).
	const workspaceRoot = externalReadRoot ?? sessionWorkspace;
	// External Scouts cannot verify; do not inspect their project catalog before consent (#433).
	const discovery =
		externalReadRoot === undefined ? runnableChecksAtRoot(workspaceRoot, cwd) : { ok: true as const, checks: [] };
	if (!discovery.ok) return { ok: false, message: `verification_catalog_invalid: ${discovery.reason}` };
	// The ids verify runs, derived toolchain checks included, so a worker verifies as the main agent does (bt-7).
	const declared = discovery.checks;
	const byId = new Map(declared.map((check) => [check.id, check]));
	// A family word verify runs through its one derived owner seals that owner (FL-12).
	const aliases = "familyAliases" in discovery ? discovery.familyAliases : undefined;
	for (const [word, check] of aliases ?? []) byId.set(word, check);
	const normalized = normalizeDispatchIntent(rawIntent, byId);
	if (!normalized.ok)
		return { ok: false, reason: normalized.reason, message: `${normalized.reason}: ${normalized.message}` };
	// A sweep check judges one named run; host verification seals a fixed argv and has no run to append.
	const perRun = normalized.intent.verification.find((entry) => byId.get(entry.check)?.runs !== undefined);
	if (perRun !== undefined) {
		return {
			ok: false,
			message: `verification_check_per_run: '${perRun.check}' judges one sweep run per call; run it on the main thread as verify(check="${perRun.check}/<run>").`,
		};
	}
	// For a browser check, host verification would run its sealed argv, which is the dev server, not the check.
	// Workers get browser checks at S7; until then the main thread's verify and a fleet loop's code check run it.
	const browserCheck = normalized.intent.verification.find((entry) => byId.get(entry.check)?.kind === "browser");
	if (browserCheck !== undefined) {
		return {
			ok: false,
			message: `verification_check_browser: '${browserCheck.check}' is a browser check: host verification would run its sealed argv, which is the dev server, not the check, so a worker cannot verify with it (workers get browser checks at S7). Run it on the main thread as verify(check="${browserCheck.check}"), or in a fleet loop as a commands.yaml code check running 'pancode verifiers dry-run ${browserCheck.check}'.`,
		};
	}
	announceDotWriteRoot(deps, rawIntent);
	return {
		ok: true,
		intent: normalized.intent,
		resolvedVerification: normalized.intent.verification.map((entry) => {
			const check = byId.get(entry.check);
			if (check === undefined) throw new Error(`resolved verification check '${entry.check}' disappeared`);
			const checkRoot =
				check.source.kind === "project-catalog" ? pancodeProjectRoot(workspaceRoot, "verifiers.yaml") : workspaceRoot;
			return {
				check: entry.check,
				argv: [...check.command],
				cwd: resolve(checkRoot, check.cwd),
				timeoutMs: entry.timeoutMs,
				// A judged check seals its kind, absolute file paths and the digest of
				// each reference or baseline here. Host verification reads the file
				// again at run time and fails the check when it no longer matches
				// the digest, so a run that rewrites its own reference cannot pass.
				...(check.kind !== "command" ? { kind: check.kind } : {}),
				...(check.numeric !== undefined
					? {
							numeric: {
								reference: resolve(checkRoot, check.numeric.reference),
								tolerance: { ...check.numeric.tolerance },
								referenceSha256: judgedFileSha256(readJudgedFile(resolve(checkRoot, check.numeric.reference))),
								...(check.numeric.inputs !== undefined
									? { inputs: check.numeric.inputs.map((input) => resolve(checkRoot, input)) }
									: {}),
								...(check.numeric.provenance !== undefined
									? { provenance: check.numeric.provenance.map((probe) => [...probe]) }
									: {}),
								...(check.numeric.seed !== undefined ? { seed: { ...check.numeric.seed } } : {}),
								...(check.numeric.repeat !== undefined ? { repeat: check.numeric.repeat } : {}),
							},
						}
					: {}),
				...(check.perf !== undefined
					? {
							perf: {
								...(check.perf.budget !== undefined ? { budget: structuredClone(check.perf.budget) } : {}),
								...(check.perf.baseline !== undefined
									? {
											baseline: resolve(checkRoot, check.perf.baseline),
											baselineSha256: judgedFileSha256(readJudgedFile(resolve(checkRoot, check.perf.baseline))),
										}
									: {}),
								...(check.perf.tolerance !== undefined ? { tolerance: { ...check.perf.tolerance } } : {}),
							},
						}
					: {}),
				...(check.reproduce !== undefined
					? {
							reproduce:
								check.reproduce.compare.mode === "reference"
									? {
											spec: { ...structuredClone(check.reproduce), compare: { ...check.reproduce.compare } },
											declaredCwd: check.cwd,
											referenceSha256: judgedFileSha256(readJudgedFile(resolve(checkRoot, check.reproduce.compare.reference))),
										}
									: {
											spec: { ...structuredClone(check.reproduce), compare: { ...check.reproduce.compare } },
											declaredCwd: check.cwd,
										},
						}
					: {}),
			};
		}),
	};
}

export function createDispatchAdmissionController(deps: DispatchToolDeps): DispatchAdmissionController {
	const state: DispatchAdmissionState = {
		preparedAdmissionArgs: new WeakSet<Record<string, unknown>>(),
		trustedResolvedPlans: new WeakMap<Record<string, unknown>, ResolvedDispatchPlanArtifact>(),
		trustedReservationOwners: new WeakMap<Record<string, unknown>, string>(),
		trustedExecutionSnapshots: new WeakMap<Record<string, unknown>, DispatchExecutionSnapshot>(),
		trustedExecutionPlans: new WeakMap<Record<string, unknown>, ExecutionPlan>(),
		taskResolutions: new WeakMap<object, DispatchPlanTaskResolution>(),
	};
	/**
	 * A frozen deep copy of the arguments each preparation started from. A
	 * before_tool hook sees the live arguments through a shallow clone and can
	 * edit a nested task in place, so the rewrite check reads this copy (WX3).
	 */
	const preparedInputs = new WeakMap<Record<string, unknown>, Readonly<Record<string, unknown>>>();

	/** Null when the domain cannot derive them or refuses the request, which refuses a carry. */
	const derivedGrants = (request: DispatchRequest): DispatchDerivedGrants | null => {
		try {
			// Snapshot requests are frozen; preview gets its own copy to read.
			return deps.dispatch.derivedGrants?.(structuredClone(request)) ?? null;
		} catch {
			// A request preview refuses has no grants to compare; the rewrite still re-admits without the approval.
			return null;
		}
	};

	const roleFacts =
		deps.getAgentRoleFacts ?? agentRoleFactsResolver((id) => deps.getAgentSpecs().find((spec) => spec.id === id) ?? null);
	const parseRequests = (args: Record<string, unknown>, refused: ReadonlyArray<DispatchRejectedTask>) => {
		// A task cwd cannot supply its own approval boundary; only the host chooses the workspace (#433).
		const sessionWorkspace = deps.getWorkspaceRoot?.() ?? deps.dispatch.owner?.().cwd ?? process.cwd();
		const turnText = operatorTurnText(deps);
		return dispatchRequestsFromArgs(
			args,
			{
				workspaceRoot: sessionWorkspace,
				operatorNamedChecks(cwd) {
					if (turnText.length === 0) return [];
					const discovery = runnableChecksAtRoot(sessionWorkspace, cwd);
					if (!discovery.ok) return [];
					const declared = discovery.checks;
					// Sweep checks judge one named run and cannot ride host verification.
					const ids = new Set(declared.filter((check) => check.runs === undefined).map((check) => check.id));
					return operatorNamedChecks(turnText, ids);
				},
				isReadOnlyScout: (id) => isReadOnlyExplorer(deps.getAgentSpecs().find((spec) => spec.id === id)),
				isReadOnlyShadow: (id) => isReadOnlyShadow(deps.getAgentSpecs().find((spec) => spec.id === id)),
				resolveFacts: roleFacts,
				hasAgent: (id) => deps.getAgentSpecs().some((spec) => spec.id === id),
				...(deps.getRouteLayers ? { routeLayers: deps.getRouteLayers() } : {}),
				auto: {
					approvedAuthorities: ["read-only", "verification", "artifact-write", "workspace-edit"],
					authorityBasis: deps.getAutonomy?.() === "yolo" ? "yolo-policy" : "operator-plan-approval",
				},
				resolveIntent: (rawIntent, cwd, externalReadRoot) =>
					resolveDispatchIntent(deps, rawIntent, { sessionWorkspace, cwd, externalReadRoot }),
			},
			refused,
		);
	};
	const trustExecution = (args: Record<string, unknown>, snapshot: DispatchExecutionSnapshot) => {
		state.trustedExecutionSnapshots.set(args, deepFreeze(structuredClone(snapshot)));
		return args;
	};
	const dispatchExecutionSnapshot = (
		args: Record<string, unknown>,
		fields: Pick<
			DispatchExecutionSnapshot & { kind: "dispatch" },
			"requests" | "positions" | "rejectedTasks" | "notices" | "mode" | "envelope" | "select"
		> &
			DispatchSnapshotGateInput,
	): DispatchExecutionSnapshot => {
		const { review, compete, council, ...rest } = fields;
		// The plan is the tasks that run, so its size and its write scope never count one admission refused.
		const refused = new Set(fields.rejectedTasks?.map((task) => task.position));
		const running =
			refused.size === 0 || !Array.isArray(args.tasks)
				? args
				: { ...args, tasks: args.tasks.filter((_, index) => !refused.has(index + 1)) };
		return {
			kind: "dispatch",
			planView: {
				// The snapshot is the view admission reads on the prepared path, so the read-only judgement is made
				// here, on arguments whose resolved artifact this controller sealed (`markPrepared`).
				...describeDispatchPlan(running, state.trustedResolvedPlans.has(args), fields.rejectedTasks),
				...(fields.requests.some((request) => request.externalReadRoot !== undefined) &&
				fields.requests.every((request) =>
					isReadOnlyExplorer(deps.getAgentSpecs().find((spec) => spec.id === request.agentId)),
				)
					? { planScale: false }
					: {}),
			},
			...rest,
			// Unset gates and writers stay absent instead of being written as undefined keys.
			...(review !== undefined ? { review } : {}),
			...(compete !== undefined ? { compete } : {}),
			...(council !== undefined ? { council } : {}),
			...(args.writers === 1 ? { writers: 1 as const } : {}),
			detach: args.detach === true,
			timeoutMs: timeoutMsArg(args),
			maxOutputBytes: maxOutputBytesArg(args),
			// An explicit output budget asks for the answers themselves; without one each run returns its compact form.
			...(typeof args.max_output_bytes === "number" ? { resultForm: "full" as const } : {}),
		};
	};
	const markPrepared = (args: Record<string, unknown>): Record<string, unknown> => {
		const exposed = resolvedDispatchPlanFromArgs(args);
		if (exposed !== null) {
			const trusted = deepFreeze(structuredClone(exposed));
			const policyView = deepFreeze(structuredClone(exposed));
			state.trustedResolvedPlans.set(args, trusted);
			Object.defineProperty(args, RESOLVED_DISPATCH_PLAN_ARGUMENT, {
				value: policyView,
				enumerable: true,
				configurable: false,
				writable: false,
			});
		}
		state.preparedAdmissionArgs.add(args);
		return args;
	};
	const stripUntrustedPlanFields = (rawArgs: Record<string, unknown>): Record<string, unknown> => {
		const clean = { ...prepareDispatchArguments(rawArgs) };
		Reflect.deleteProperty(clean, RESOLVED_DISPATCH_PLAN_ARGUMENT);
		Reflect.deleteProperty(clean, DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT);
		return clean;
	};
	const preparationFailure = (args: Record<string, unknown>, err: unknown): Record<string, unknown> =>
		markPrepared({
			...args,
			[DISPATCH_PLAN_PREPARATION_ERROR_ARGUMENT]: err instanceof Error ? err.message : String(err),
		});
	const shapeRejection = (args: Record<string, unknown>, message: string): Record<string, unknown> =>
		preparationFailure(args, message);
	const resolveTask = (
		request: DispatchRequest,
		role: NonNullable<ResolvedPlanTask["role"]>,
		position: number,
		wave?: DispatchPreviewWave,
	): ResolvedPlanTask => {
		const resolution = wave !== undefined ? wave.preview(request) : deps.dispatch.preview?.(request);
		if (resolution === undefined) throw new Error("dispatch preview is unavailable");
		if (request.resolvedVerification?.length && resolution.runtimeId === "claude-code") {
			throw new Error("verification_unsupported_runtime: claude-code subprocess dispatch cannot run host verification");
		}
		const singleRoutePin =
			typeof request.route === "string" || (Array.isArray(request.route) && request.route.length === 1);
		const singleHostPin = request.hosts !== undefined ? request.hosts.length === 1 : request.host !== undefined;
		const pinned =
			singleRoutePin ||
			singleHostPin ||
			(request.route === undefined && (request.connection !== undefined || request.model !== undefined));
		const approvedCandidates = pinned || request.failover !== "approved" ? [] : (request.allowedCandidates ?? []);
		const failover: DispatchFailoverMode = pinned || approvedCandidates.length === 0 ? "none" : "approved";
		const task: ResolvedPlanTask = {
			agent: resolution.agentId,
			task: request.task,
			...(request.briefing !== undefined ? { briefing: request.briefing } : {}),
			...(request.record !== undefined ? { record: request.record } : {}),
			...(request.context ? { context: structuredClone(request.context) } : {}),
			...(request.contextSeed ? { workerContext: structuredClone(request.contextSeed.provenance) } : {}),
			...(request.worktree === true
				? {
						worktree: true as const,
						apply: request.apply ?? "merge",
						...worktreeDestination(gitCheckoutRoot(resolve(request.cwd ?? process.cwd()))),
					}
				: {}),
			connection: resolution.connectionId,
			model: resolution.wireModelId,
			...(typeof resolution.thinkingLevel === "string" &&
			(THINKING_LEVELS as ReadonlyArray<string>).includes(resolution.thinkingLevel)
				? { thinkingLevel: resolution.thinkingLevel as ThinkingLevel }
				: {}),
			host: resolution.host.id,
			hostKind: resolution.host.kind,
			...(resolution.host.host !== undefined ? { sshHost: resolution.host.host } : {}),
			routingIntent: request.routingIntent ?? defaultRoutingIntent(),
			failover,
			routeResolution: structuredClone(resolution.routeResolution),
			...(resolution.checkedAtRun !== undefined ? { checkedAtRun: [...resolution.checkedAtRun] } : {}),
			...(resolution.limits !== undefined ? { limits: resolution.limits } : {}),
			...(resolution.writes !== undefined ? { writes: resolution.writes } : {}),
			...(resolution.route !== undefined ? { route: resolution.route } : {}),
			...(resolution.routeFrom !== undefined ? { routeFrom: resolution.routeFrom } : {}),
			...(resolution.routeSkipped !== undefined && resolution.routeSkipped.length > 0
				? { routeSkipped: resolution.routeSkipped.map((entry) => ({ ...entry })) }
				: {}),
			...(resolution.withheld !== undefined ? { withheld: [...resolution.withheld] } : {}),
			...(resolution.forecasts !== undefined ? { forecasts: candidateForecastLines(resolution.forecasts) } : {}),
			agentSelection: request.agentSelection === undefined ? null : structuredClone(request.agentSelection),
			stepId: null,
			dependencies: [],
			executionRole: request.executionRole,
			expectedResultContract: null,
			authorityGrant: null,
			wave: null,
			...(failover === "approved" ? { allowedCandidates: approvedCandidates.map((candidate) => ({ ...candidate })) } : {}),
			role,
			position,
			...(request.intent !== undefined ? { intent: structuredClone(request.intent) } : {}),
			...(request.resolvedVerification !== undefined
				? { resolvedVerification: request.resolvedVerification.map((check) => ({ ...check, argv: [...check.argv] })) }
				: {}),
		};
		state.taskResolutions.set(task, resolution);
		wave?.placed(resolution);
		return task;
	};
	const resolvedCostCeiling = (): number => {
		const injected = deps.getCostCeilingUsd?.();
		if (injected !== undefined && Number.isFinite(injected) && injected > 0) return injected;
		const ceiling = deps.dispatch.costCeilingUsd?.();
		// Zero is `safety.limits.sessionCostUsd: 0`, no session ceiling.
		if (ceiling === undefined || !Number.isFinite(ceiling) || ceiling < 0) {
			throw new Error("dispatch scheduling cost ceiling is unavailable");
		}
		return ceiling;
	};
	const reservationWave = (
		topology: ResolvedDispatchPlanArtifact["topology"],
		task: ResolvedPlanTask,
		index: number,
	) => {
		if (topology === "fleet") return task.wave ?? index;
		if (topology === "parallel" || topology === "detached") return 0;
		if (topology === "compete") return task.role === "judge" ? 1 : 0;
		if (topology === "council")
			return task.role === "synthesis" ? (task.council?.rounds ?? 1) : (task.council?.round ?? 1) - 1;
		return index;
	};
	/** Set by the last markReservedPlan call when its plan ran wider than a limit and was split into waves (M8). */
	let reservedWaveNotice: string | null = null;
	const markReservedPlan = (args: Record<string, unknown>, artifact: ResolvedDispatchPlanArtifact) => {
		reservedWaveNotice = null;
		const prepared = withResolvedDispatchPlan(args, artifact);
		if (deps.dispatch.reservations === undefined) return markPrepared(prepared);
		const tasks = artifact.tasks.map((task, index) => {
			const resolution = state.taskResolutions.get(task);
			if (resolution === undefined || (task.stepId === null && (task.role === undefined || task.position === undefined))) {
				throw new Error("dispatch reservation resolution is incomplete");
			}
			return {
				memberId: task.stepId ?? `${task.role}-${task.position}`,
				wave: reservationWave(artifact.topology, task, index),
				resolution,
			};
		});
		const reservation = deps.dispatch.reservations.prepare({
			// A fleet's waves are already parallel by shape.
			topology: artifact.topology === "fleet" ? "parallel" : artifact.topology,
			tasks,
		});
		// DESIGN 4.5: a plan wider than a concurrency limit runs as waves instead of being refused (M8).
		const waveCount = (waves: ReadonlyArray<number>): number => new Set(waves).size;
		const asked = waveCount(tasks.map((task) => task.wave));
		const reserved = waveCount(reservation.members.map((member) => member.wave));
		if (reserved > asked) {
			const widest = Math.max(
				...[...new Set(reservation.members.map((member) => member.wave))].map(
					(wave) => reservation.members.filter((member) => member.wave === wave).length,
				),
			);
			reservedWaveNotice = `dispatch waves: the ${tasks.length} tasks run as ${reserved} waves of at most ${widest}, because they are more than the worker or endpoint slots allow at once; later waves start as earlier ones settle, each within its run's wall clock.`;
		}
		try {
			const marked = markPrepared(prepared);
			state.trustedReservationOwners.set(marked, reservation.ownerId);
			return marked;
		} catch (error) {
			deps.dispatch.reservations.rollback(reservation.ownerId);
			throw error;
		}
	};

	const dependencyPlans: DependencyPlanAdmission = {
		deps,
		state,
		resolveTask,
		costCeilingUsd: resolvedCostCeiling,
		markReservedPlan,
		markPrepared,
		trustExecution,
		dispatchExecutionSnapshot,
		fail: preparationFailure,
	};
	const preparation: StrippedArgumentScope = {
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
		get reservedWaveNotice() {
			return reservedWaveNotice;
		},
	};
	const prepareAdmissionArguments = (rawArgs: Record<string, unknown>): Record<string, unknown> => {
		const args = stripUntrustedPlanFields(rawArgs);
		const input = deepFreeze(structuredClone(args));
		const prepared = prepareStrippedArguments(preparation, args);
		preparedInputs.set(prepared, input);
		return prepared;
	};

	const prepareArguments = (args: Record<string, unknown>): Record<string, unknown> =>
		state.preparedAdmissionArgs.has(args) ? args : prepareAdmissionArguments(args);

	return {
		state,
		prepareAdmissionArguments,
		disposeAdmissionArguments(args) {
			const ownerId = state.trustedReservationOwners.get(args);
			if (ownerId !== undefined) deps.dispatch.reservations?.rollbackUnconsumed(ownerId);
		},
		prepareArguments,
		describeDispatchPlan(args) {
			const snapshot = state.trustedExecutionSnapshots.get(args);
			if (snapshot?.kind === "dispatch" || snapshot?.kind === "playbook" || snapshot?.kind === "collective-add") {
				return snapshot.planView;
			}
			const trusted = state.trustedResolvedPlans.get(args);
			return trusted === undefined
				? describeDispatchPlan(args)
				: describeDispatchPlan({ ...args, [RESOLVED_DISPATCH_PLAN_ARGUMENT]: trusted }, true);
		},
		hostEffectCalls(args) {
			// Host verification runs each sealed check as the dispatching agent, so
			// each is admitted as the direct verify call that agent would make (F6).
			// Read from the trusted snapshot only: model-supplied plan fields were
			// stripped during preparation and can neither add nor hide a check.
			const snapshot = state.trustedExecutionSnapshots.get(args);
			if (snapshot?.kind !== "dispatch" && snapshot?.kind !== "collective-add") return [];
			const calls: HostEffectCall[] = [];
			const seen = new Set<string>();
			for (const request of snapshot.requests) {
				for (const check of request.resolvedVerification ?? []) {
					const verifyArgs: Record<string, unknown> = {
						check: check.check,
						...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
					};
					const key = JSON.stringify(verifyArgs);
					if (seen.has(key)) continue;
					seen.add(key);
					calls.push({
						label: `host verification check '${check.check}'`,
						call: { tool: ToolNames.Verify, args: verifyArgs },
					});
				}
			}
			return calls;
		},
		rewriteNarrows(original, rewritten) {
			const originalInput = preparedInputs.get(original);
			const rewrittenInput = preparedInputs.get(rewritten);
			const originalSnapshot = state.trustedExecutionSnapshots.get(original);
			const rewrittenSnapshot = state.trustedExecutionSnapshots.get(rewritten);
			if (
				originalInput === undefined ||
				rewrittenInput === undefined ||
				!dispatchInputChangesOnlyIntent(originalInput, rewrittenInput) ||
				!dispatchRewriteNarrows(originalSnapshot, rewrittenSnapshot) ||
				originalSnapshot?.kind !== "dispatch" ||
				rewrittenSnapshot?.kind !== "dispatch"
			)
				return false;
			// Narrower write roots can switch an MCP server's network grant on, so
			// the grants admission derives are compared, not just the inputs (WX4).
			return originalSnapshot.requests.every((request, index) => {
				const next = rewrittenSnapshot.requests[index];
				return next !== undefined && derivedGrantsNarrow(derivedGrants(request), derivedGrants(next));
			});
		},
	};
}
