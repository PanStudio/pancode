// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { appendHostHandoffNotes } from "../core/host-verification.js";
import { heldLedger, pendingGraphProposals } from "../domains/agentives/index.js";
import type { LedgerBoardRef } from "../domains/dispatch/agent-ledger.js";
import type { DispatchContract, DispatchRequest, WorkerGrantView } from "../domains/dispatch/contract.js";
import type { DetachedBatchRun } from "../domains/dispatch/detached-batches.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import { compileExecutionPlan, type ExecutionPlanAgentStep } from "../domains/dispatch/execution-plan.js";
import { executePlan } from "../domains/dispatch/execution-scheduler.js";
import { type LiveCollectiveHandle, revisedStepRequest } from "../domains/dispatch/live-collectives.js";
import { dispatchOwnerOf } from "../domains/dispatch/ownership.js";
import {
	fallbackProgressBus,
	isAdmissionCancellation,
	type RegisteredDispatchToolDeps,
	sessionLedgerId,
} from "./dispatch-call.js";
import {
	closeWhenSettled,
	openPeerLedger,
	openSerializedLedger,
	seatRequests,
	seatSerialized,
} from "./dispatch-ledger.js";
import type { CompletedRun } from "./dispatch-output.js";
import type { DispatchToolDeps } from "./dispatch-types.js";
import { grantRequestLines } from "./grant-request-text.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * One-shot latch an attached executor races against its runs. Firing it never
 * aborts anything: the registry drain that meters the runs was never owned by
 * the awaiting code path, so unwinding the await leaves token metering, run
 * tails, and bus progress flowing.
 */
export interface BackgroundSwitch {
	/** Resolves when the operator fires the control; never rejects. */
	readonly requested: Promise<void>;
	fire(): void;
}

export function createBackgroundSwitch(): BackgroundSwitch {
	let fired = false;
	let signal = (): void => {};
	const requested = new Promise<void>((resolve) => {
		signal = resolve;
	});
	return {
		requested,
		fire: () => {
			if (fired) return;
			fired = true;
			signal();
		},
	};
}

/**
 * Resolves when a worker in this call parks an ask for the main agent (Phase
 * D). The attached call then yields: the main agent cannot decide while it is
 * still inside this call, so waiting would only run the request out.
 */
interface GrantYieldWatch {
	requested: Promise<{ kind: "yield"; views: WorkerGrantView[] }>;
	dispose(): void;
}

export function watchGrantYield(dispatch: DispatchContract, runIds: () => ReadonlyArray<string>): GrantYieldWatch {
	const grants = dispatch.grants;
	if (grants === undefined) return { requested: new Promise(() => {}), dispose: () => {} };
	const matches = (view: WorkerGrantView): boolean => {
		// A judge-reviewed ask settles on the safety judge's verdict; the call need not yield for it.
		if (view.approvalAuthority !== "main" || view.state !== "pending" || view.reviewer !== undefined) return false;
		const ids = runIds();
		return ids.includes(view.rootRunId) || ids.includes(view.runId);
	};
	let resolveYield: (value: { kind: "yield"; views: WorkerGrantView[] }) => void = () => {};
	const requested = new Promise<{ kind: "yield"; views: WorkerGrantView[] }>((resolve) => {
		resolveYield = resolve;
	});
	const settle = (): void => {
		const views = grants.list({ pendingOnly: true }).filter(matches);
		if (views.length > 0) resolveYield({ kind: "yield", views: [...views] });
	};
	const unsubscribe = grants.onPending((view) => {
		if (matches(view)) settle();
	});
	// A request parked before the watch started is found by this first check.
	settle();
	return { requested, dispose: unsubscribe };
}

/**
 * Resolves when pending unheld operator `steer` mail wakes a detachable attached dispatch
 * so the model can read the message while live workers keep running untouched.
 */
interface MailYieldWatch {
	requested: Promise<{ kind: "mail" }>;
	dispose(): void;
}

export function watchOperatorMailYield(operatorMail: OperatorMailChannel | undefined): MailYieldWatch {
	if (operatorMail === undefined) return { requested: new Promise(() => {}), dispose: () => {} };
	let settled = false;
	let resolveMail: (value: { kind: "mail" }) => void = () => {};
	const requested = new Promise<{ kind: "mail" }>((resolve) => {
		resolveMail = resolve;
	});
	const wake = (): void => {
		if (settled) return;
		if (!operatorMail.hasPendingSteer()) return;
		settled = true;
		resolveMail({ kind: "mail" });
	};
	const unsubscribe = operatorMail.subscribe(wake);
	if (operatorMail.hasPendingSteer()) wake();
	return {
		requested,
		dispose: () => {
			settled = true;
			unsubscribe();
		},
	};
}

interface RunDetachedOptions {
	reservationOwnerId?: string;
}

async function runDetachedCollective(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	sessionId: string | null,
	options?: RunDetachedOptions,
): Promise<ToolResult> {
	const detached = deps.dispatch.detached;
	if (!detached) {
		return { kind: "error", message: "dispatch: detach is not supported in this context" };
	}
	const preview = deps.dispatch.preview;
	const collectives = deps.dispatch.collectives;
	if (preview === undefined || collectives === undefined) {
		return { kind: "error", message: "dispatch: detached collective requires preview and collectives support" };
	}
	const specs = deps.getAgentSpecs();
	const steps: ExecutionPlanAgentStep[] = requests.map((request, index) => {
		const spec = specs.find((candidate) => candidate.id === request.agentId);
		const isWorkspace =
			request.readOnly !== true &&
			((request.intent?.writeRoots.length ?? 0) > 0 ||
				spec?.capabilityClass === "workspace-edit" ||
				spec?.capabilityClass === "artifact-write");
		return {
			kind: "agent",
			// The reservation names a task by its place in the call, which a refused sibling leaves a gap in.
			id: request.reservation?.memberId ?? `task-${index + 1}`,
			agentId: request.agentId,
			executionRole: isWorkspace ? "builder" : "explorer",
			task: request.task,
			dependencies: [],
			scope: isWorkspace ? "workspace" : "readonly",
			expectedResultContract: isWorkspace ? "code-report" : "scout-report",
			requestedAuthority: isWorkspace ? "workspace-edit" : "read-only",
			approvedAuthority: isWorkspace ? "workspace-edit" : "read-only",
		};
	});
	const plan = compileExecutionPlan({
		topology: "parallel",
		rootTask: "detached batch",
		maxWorkers: Math.max(1, steps.length),
		onFailure: "continue",
		steps,
	});
	const byStep = new Map<string, DispatchRequest>(
		steps.map((step, index) => [step.id, structuredClone(requests[index] as DispatchRequest)]),
	);
	const providedOwnerId = options?.reservationOwnerId;
	const initialStepIds = steps.map((step) => step.id);
	const startedByStep = new Map<string, DetachedBatchRun>();
	const canceledInitialSteps = new Map<string, unknown>();
	const canceledAssignmentIds = new Set<string>();
	let openedHandle: LiveCollectiveHandle | undefined;
	let startupDone = false;
	let resolveStartup: () => void = () => {};
	let rejectStartup: (error: unknown) => void = () => {};
	const startupPromise = new Promise<void>((resolve, reject) => {
		resolveStartup = resolve;
		rejectStartup = reject;
	});
	const checkStartupReady = (): void => {
		if (startupDone) return;
		if (
			openedHandle !== undefined &&
			initialStepIds.every((id) => startedByStep.has(id) || canceledInitialSteps.has(id))
		) {
			startupDone = true;
			if (startedByStep.size > 0) {
				resolveStartup();
			} else {
				const firstCancel = canceledInitialSteps.values().next().value;
				try {
					if (providedOwnerId !== undefined) deps.dispatch.reservations?.rollbackUnconsumed(providedOwnerId);
				} catch (rollbackError) {
					reportDispatchDiagnostic("rollback unconsumed detached reservation", rollbackError);
				} finally {
					rejectStartup(firstCancel ?? new Error("detached collective canceled before any run started"));
				}
			}
		}
	};
	let providedOwnerUsed = false;
	let syntheticReserveSeq = 0;
	const launchedSteps = new Set<string>();
	const ledgerId = sessionLedgerId(deps.dispatch, sessionId);

	const planPromise = executePlan(plan, {
		collectives,
		ownerSessionId: sessionId ?? deps.dispatch.owner?.().sessionId ?? null,
		ledgerId,
		initialStepWrites(step) {
			const writeRoots = byStep.get(step.id)?.intent?.writeRoots;
			if (writeRoots !== undefined && writeRoots.length > 0) return [...writeRoots];
			return step.scope === "workspace" ? ["."] : [];
		},
		onCollectiveOpened(handle) {
			openedHandle = handle;
			checkStartupReady();
		},
		awaitPendingDecisions(handle) {
			const held = heldLedger(handle.ledgerId);
			const current = held?.collective(handle.collectiveId);
			if (
				held === undefined ||
				current === undefined ||
				current.close !== undefined ||
				pendingGraphProposals(current).length === 0
			) {
				return Promise.resolve();
			}
			const baselineTaskCount = current.tasks.length;
			const baselineRevs = new Map(current.tasks.map((task) => [task.id, task.rev]));
			const shouldWake = (view: ReturnType<typeof held.collective>): boolean => {
				if (view === undefined || view.close !== undefined) return true;
				if (pendingGraphProposals(view).length === 0) return true;
				if (view.tasks.length > baselineTaskCount) return true;
				return view.tasks.some((task) => task.rev > (baselineRevs.get(task.id) ?? 0));
			};
			return new Promise<void>((resolve) => {
				let settled = false;
				let unsubscribe = (): void => {};
				const finish = (): void => {
					if (settled) return;
					settled = true;
					unsubscribe();
					resolve();
				};
				unsubscribe = held.onAppend(() => {
					if (shouldWake(held.collective(handle.collectiveId))) finish();
				});
				if (shouldWake(held.collective(handle.collectiveId))) finish();
			});
		},
		onEditAddStep(step, request) {
			if (request !== undefined) byStep.set(step.id, structuredClone(request));
		},
		onEditRollbackStep(stepId) {
			byStep.delete(stepId);
		},
		onEditReviseStep(step, change) {
			const existing = byStep.get(step.id);
			if (existing === undefined) return;
			byStep.set(step.id, revisedStepRequest(existing, step, change));
		},
		preflight(step) {
			const request = byStep.get(step.id);
			if (request === undefined) throw new Error(`detached plan step '${step.id}' has no request`);
			const resolution = preview(request);
			return { step, costUpperBoundUsd: resolution.costUpperBoundUsd, hostId: resolution.host.id };
		},
		reserve() {
			if (providedOwnerId !== undefined && !providedOwnerUsed) {
				providedOwnerUsed = true;
				return { ownerId: providedOwnerId };
			}
			syntheticReserveSeq += 1;
			return { ownerId: `detached-${Date.now().toString(36)}-${syntheticReserveSeq}` };
		},
		async run(step, handoffs, reservation, place) {
			const base = byStep.get(step.id);
			if (base === undefined) throw new Error(`detached plan step '${step.id}' has no request`);
			const isFirstLaunch = !launchedSteps.has(step.id);
			launchedSteps.add(step.id);
			const { reservation: _staleReservation, runIdHint: baseRunIdHint, ...cleanBase } = base;
			const useReservation = providedOwnerId !== undefined && reservation.ownerId === providedOwnerId;
			const request: DispatchRequest = {
				...cleanBase,
				...(isFirstLaunch && baseRunIdHint !== undefined ? { runIdHint: baseRunIdHint } : {}),
				predecessorHandoffs: handoffs,
				...(useReservation ? { reservation } : {}),
				...place,
			};
			let handle: Awaited<ReturnType<typeof deps.dispatch.dispatch>>;
			try {
				handle = await deps.dispatch.dispatch(request, undefined, { detached: true });
			} catch (error) {
				if (isAdmissionCancellation(error)) {
					// Keep already-started detached siblings running; settle only this queued step as canceled.
					const detail = error instanceof Error ? error.message : String(error);
					if (initialStepIds.includes(step.id)) {
						canceledInitialSteps.set(step.id, error);
						checkStartupReady();
					}
					const canceledId = `canceled-${step.id}`;
					canceledAssignmentIds.add(canceledId);
					return {
						assignmentId: canceledId,
						result: Promise.resolve({
							stepId: step.id,
							assignmentId: canceledId,
							terminalRunId: "",
							runDigest: "",
							output: "",
							succeeded: false,
							integrityValid: true,
							failureReason: detail,
						}),
					};
				}
				throw error;
			}
			if (initialStepIds.includes(step.id)) {
				startedByStep.set(step.id, {
					runId: handle.runId,
					assignmentId: handle.runId,
					agentId: request.agentId,
				});
				checkStartupReady();
			}
			const completion = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps)).completion;
			return {
				assignmentId: handle.runId,
				result: completion.then(({ receipt }) => ({
					stepId: step.id,
					assignmentId: handle.runId,
					terminalRunId: receipt.runId,
					runDigest: receipt.digest,
					output: appendHostHandoffNotes(receipt),
					succeeded: receipt.exitCode === 0 && (receipt.outcome === undefined || receipt.outcome === "succeeded"),
					integrityValid: true,
				})),
			};
		},
		cancel: (assignmentId, reason) => {
			if (canceledAssignmentIds.has(assignmentId)) return;
			deps.dispatch.abort(assignmentId, reason);
		},
		release: (ownerId) => {
			if (providedOwnerId !== undefined && ownerId === providedOwnerId) deps.dispatch.reservations?.release(ownerId);
		},
		releaseUnconsumed: (ownerId) => {
			if (providedOwnerId !== undefined && ownerId === providedOwnerId) {
				deps.dispatch.reservations?.rollbackUnconsumed(ownerId);
			}
		},
	});
	planPromise.then(
		() => {
			if (!startupDone) {
				startupDone = true;
				rejectStartup(new Error("detached collective closed before its runs started"));
			}
		},
		(error) => {
			if (!startupDone) {
				startupDone = true;
				rejectStartup(error);
			}
		},
	);
	await startupPromise;
	// Keep the background scheduler promise handled after startup succeeds.
	planPromise.catch((error) => {
		reportDispatchDiagnostic("detached collective scheduler", error);
	});

	const startedStepIds = initialStepIds.filter((id) => startedByStep.has(id));
	const canceledStepIds = initialStepIds.filter((id) => canceledInitialSteps.has(id));
	const runs = startedStepIds.map((id) => startedByStep.get(id) as DetachedBatchRun);
	const assignmentIds = runs.map((run) => run.assignmentId);
	const collectiveRef =
		openedHandle === undefined ? null : { ledger: openedHandle.ledgerId, collective: openedHandle.collectiveId };
	const batchId =
		collectiveRef !== null ? `${collectiveRef.ledger}/${collectiveRef.collective}` : `batch-${Date.now().toString(36)}`;
	return registerAndFormatDetachedBatch(deps, detached, {
		batchId,
		runs,
		assignmentIds,
		sessionId,
		collective: collectiveRef,
		stepIds: startedStepIds,
		...(canceledStepIds.length > 0 ? { canceledStepIds } : {}),
	});
}

/**
 * Fan out without waiting: admit and spawn every task, persist the durable
 * batch record, then hand the merged event stream to a background drain so
 * token metering, run tails (monitor peek), and bus progress keep flowing
 * while the orchestrator's turn continues. The tool result carries only the
 * batch id and run ids; results are gathered later through monitor
 * mode="wait"/"collect", in this session or after a resume.
 */
export async function runDetached(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	sessionId: string | null,
	options?: RunDetachedOptions,
): Promise<ToolResult> {
	const detached = deps.dispatch.detached;
	if (!detached) {
		return { kind: "error", message: "dispatch: detach is not supported in this context" };
	}
	if (deps.dispatch.collectives !== undefined && deps.dispatch.preview !== undefined) {
		return runDetachedCollective(deps, requests, sessionId, options);
	}
	// Detached runs are concurrent peers, so two or more share a board; a lone run takes a coord-only seat.
	const ledger = sessionLedgerId(deps.dispatch, sessionId);
	const peers = requests.length > 1 ? await openPeerLedger(ledger, requests, "dispatch detached batch") : null;
	const lone = peers === null ? await openSerializedLedger(ledger, requests, "dispatch detached", false) : null;
	const ledgered = peers === null ? seatSerialized(lone, requests) : seatRequests(peers, requests);
	let handle: Awaited<ReturnType<typeof deps.dispatch.dispatchBatch>>;
	try {
		handle = await deps.dispatch.dispatchBatch(ledgered, { detached: true });
	} catch (error) {
		// Release reserved capacity when startup failed before any member consumed it.
		if (options?.reservationOwnerId !== undefined) {
			try {
				deps.dispatch.reservations?.rollbackUnconsumed(options.reservationOwnerId);
			} catch (rollbackError) {
				reportDispatchDiagnostic("rollback unconsumed detached reservation", rollbackError);
			}
		}
		throw error;
	}
	const registered = deps.runEvents.registerBatch(
		handle,
		ledgered.map((request) => request.agentId),
		fallbackProgressBus(deps),
	);
	const assignmentIds = handle.assignmentIds;
	const runs = handle.assignmentIds.map((runId, index) => ({
		runId,
		assignmentId: assignmentIds[index] ?? runId,
		agentId: requests[index]?.agentId ?? "unknown",
	}));
	registered.completion.catch(() => {});
	const collective = peers ?? lone;
	const batchId = collective !== null ? `${collective.ledger}/${collective.collective}` : handle.batchId;
	if (collective !== null) closeWhenSettled(collective, registered.completion);
	return registerAndFormatDetachedBatch(deps, detached, {
		batchId,
		runs,
		assignmentIds: [...handle.assignmentIds],
		sessionId,
		collective: collective !== null ? { ledger: collective.ledger, collective: collective.collective } : null,
	});
}

async function registerAndFormatDetachedBatch(
	deps: RegisteredDispatchToolDeps,
	detached: NonNullable<RegisteredDispatchToolDeps["dispatch"]["detached"]>,
	input: {
		batchId: string;
		runs: Array<{ runId: string; assignmentId: string; agentId: string }>;
		assignmentIds: string[];
		sessionId: string | null;
		collective: { ledger: string; collective: string } | null;
		stepIds?: ReadonlyArray<string>;
		canceledStepIds?: ReadonlyArray<string>;
	},
): Promise<ToolResult> {
	const { batchId, runs, assignmentIds, sessionId, collective, stepIds, canceledStepIds } = input;
	// The runs are live; make their assignment records durable before returning
	// so an immediate collect resolves the logical assignment (and any queued
	// retry) instead of falling back to a bare, possibly-failed first attempt.
	await deps.dispatch.assignments?.flushWrites?.();
	try {
		await detached.register({
			batchId,
			runs,
			sessionId,
			cwd: dispatchOwnerOf(deps.dispatch, sessionId).cwd,
			...(collective !== null ? { collective } : {}),
		});
	} catch (err) {
		// The runs are already live; report the durability gap instead of
		// pretending the batch does not exist.
		const message = err instanceof Error ? err.message : String(err);
		return {
			kind: "error",
			message: `dispatch: detached assignments started (batch=${batchId}, assignments=${assignmentIds.join(", ")}) but the durable batch record failed: ${message}`,
			details: { mode: "detached", batchId, assignmentIds },
		};
	}
	const collectiveTag = stepIds !== undefined && collective !== null ? ` collective=${collective.collective}` : "";
	const canceledTag =
		canceledStepIds !== undefined && canceledStepIds.length > 0
			? ` (${canceledStepIds.length} queued canceled: ${canceledStepIds.join(", ")})`
			: "";
	const lines = [
		`dispatch (detached) batch=${batchId}${collectiveTag} started ${runs.length} run(s)${canceledTag}`,
		...runs.map((run, index) => {
			const withheld = deps.dispatch.getRun(run.runId)?.projection?.withheld ?? [];
			const stepTag = stepIds === undefined ? "" : ` task=${stepIds[index] ?? `task-${index + 1}`}`;
			return `- ${run.assignmentId}${stepTag} agent=${run.agentId}${withheld.length > 0 ? ` [withheld: ${withheld.map((entry) => entry.capability).join(", ")}]` : ""}`;
		}),
		...(runs.some((run) =>
			(deps.dispatch.getRun(run.runId)?.projection?.withheld ?? []).some(
				(entry) => entry.reason === "write-roots-unconfined",
			),
		)
			? [CHECKS_WITHHELD_DETACHED]
			: []),
		"",
		detachedNextStep(batchId),
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "detached",
			batchId,
			...(stepIds !== undefined && collective !== null
				? { ledgerId: collective.ledger, collectiveId: collective.collective }
				: {}),
			...(canceledStepIds !== undefined && canceledStepIds.length > 0 ? { canceledStepIds: [...canceledStepIds] } : {}),
			assignmentIds,
			runs: runs.map((run, index) => ({
				runId: run.runId,
				assignmentId: run.assignmentId,
				agentId: run.agentId,
				...(stepIds === undefined ? {} : { stepId: stepIds[index] ?? `task-${index + 1}` }),
			})),
		},
	};
}

/** What a detached start tells the model to do next: keep working, because the settle notice finds it at a tool boundary. */
const detachedNextStep = (batchId: string): string =>
	`Runs continue in the background, and PanCode names the batch at your next tool call once it finishes: keep working, do not poll. monitor(mode="collect", batch_id="${batchId}") returns the results and waits if you have nothing else to do; steer(action="guide" or "cancel", run_id=<id>) redirects a run.`;

/**
 * Runs started with write roots no OS sandbox enforces have no bash or verify.
 * The parent learned that only after collect and briefed checks the workers
 * could not run (CLI-H2), so the start result says it per run.
 */
const CHECKS_WITHHELD_DETACHED =
	"Runs whose [withheld] list names bash or verify have write roots with neither an OS sandbox nor a task worktree binding commands to them, so they cannot run checks: they report edits, and you run the checks after collect. worktree: true, or no write roots, keeps bash and verify.";

/**
 * Publish this call's conversion control for as long as its topology branch
 * runs. A refusing control still registers: the operator who pressed the key
 * needs the topology's reason, and an unregistered call would answer with the
 * "nothing running" no-op instead.
 */
export function registerBackgroundControl(
	deps: DispatchToolDeps,
	toolCallId: string | undefined,
	plan: { label: string; refusal: string | null; fire: () => void },
): () => void {
	const registry = deps.backgroundWork;
	if (registry === undefined || toolCallId === undefined || toolCallId.length === 0) return () => {};
	let release = (): void => {};
	release = registry.register({
		toolCallId,
		level: "dispatch",
		label: plan.label,
		convert: () => {
			if (plan.refusal !== null) {
				return { ok: false, message: `${plan.label} cannot be backgrounded: ${plan.refusal}` };
			}
			// Drop the control before firing so a second keypress reaches the next
			// attached dispatch instead of re-firing a converted one.
			release();
			plan.fire();
			return { ok: true, message: `${plan.label} is moving to the background as a detached batch` };
		},
	});
	return () => release();
}

/**
 * Thrown out of an attached executor when the operator converts the call to a
 * detached batch. The runs keep going; only the await unwinds. `settled` names
 * sequential steps that already finished, and `undispatched` names later steps
 * that were never started, because a mid-sequence conversion really does leave
 * them unstarted and reporting a completed sequence would be a lie.
 */
export class DispatchBackgroundedError extends Error {
	constructor(
		readonly batchId: string,
		readonly live: ReadonlyArray<DetachedBatchRun>,
		readonly settled: ReadonlyArray<CompletedRun>,
		readonly undispatched: ReadonlyArray<string>,
		/**
		 * The board the live runs still share. It stays open until they settle
		 * and rides on the detached record so a later collect renders it, the
		 * same as a batch that was detached from the start.
		 */
		readonly board: LedgerBoardRef | null = null,
		/** Set when the call yielded to the main agent for a worker's permission request (Phase D). */
		readonly yielded: ReadonlyArray<WorkerGrantView> = [],
		/** The collective (`peers` or `serialized`) the live runs already sit on. */
		readonly collective: LedgerBoardRef | null = board,
		/** Set when the call yielded cleanly for pending unheld operator `steer` mail. */
		readonly operatorMailPending: boolean = false,
	) {
		super(
			yielded.length > 0
				? "dispatch: yielded for a worker permission request"
				: operatorMailPending
					? "dispatch: yielded for pending operator message"
					: "dispatch: backgrounded by operator",
		);
		this.name = "DispatchBackgroundedError";
	}
}

/**
 * Finish an operator-initiated conversion: persist the same durable batch
 * record a `detach: true` call would have written, so monitor collect, the
 * completion nudge, and resume all attach to it exactly as they do for a
 * model-initiated detach, then answer the model in the detached shape.
 */
export async function backgroundedDispatchResult(
	deps: RegisteredDispatchToolDeps,
	converted: DispatchBackgroundedError,
	mode: string,
	sessionId: string | null,
): Promise<ToolResult> {
	const liveIds = converted.live.map((run) => run.assignmentId);
	const detached = deps.dispatch.detached;
	if (!detached) {
		return {
			kind: "error",
			message: `dispatch: the operator moved this call to the background, but detached batch records are unavailable in this context; ${liveIds.join(", ")} keep running and can only be reached with monitor(mode="wait", run_id=<id>)`,
			details: { mode: "detached", assignmentIds: liveIds },
		};
	}
	// Same ordering as runDetached: the runs are already live, so their
	// assignment records must land before the batch record an immediate collect
	// would resolve through.
	await deps.dispatch.assignments?.flushWrites?.();
	try {
		await detached.register({
			batchId: converted.batchId,
			runs: converted.live,
			sessionId,
			cwd: dispatchOwnerOf(deps.dispatch, sessionId).cwd,
			...(converted.collective !== null ? { collective: converted.collective } : {}),
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			kind: "error",
			message: `dispatch: the operator moved this call to the background (batch=${converted.batchId}, assignments=${liveIds.join(", ")}) but the durable batch record failed: ${message}`,
			details: { mode: "detached", batchId: converted.batchId, assignmentIds: liveIds },
		};
	}
	const yielded = converted.yielded;
	const lines =
		yielded.length > 0
			? [
					`dispatch (${mode}) yielded to you: a worker is waiting for your permission decision. batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)`,
					...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
					"",
					...yielded.flatMap((view) => grantRequestLines(view)),
				]
			: converted.operatorMailPending
				? [
						`dispatch (${mode}) yielded early because an operator message is pending; background runs continue independently. batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)`,
						...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
					]
				: [
						`dispatch (${mode}) was moved to the background by the operator: batch=${converted.batchId} holds ${converted.live.length} still-running assignment(s)`,
						...converted.live.map((run) => `- ${run.assignmentId} agent=${run.agentId}`),
					];
	if (converted.settled.length > 0) {
		lines.push(
			`${converted.settled.length} earlier ${mode} step(s) had already finished and are not in this batch: ${converted.settled.map((run) => run.receipt.runId).join(", ")}. Read them with monitor(mode="record", run_id=<id>).`,
		);
	}
	if (converted.undispatched.length > 0) {
		lines.push(
			`${converted.undispatched.length} later ${mode} step(s) were never dispatched (agents: ${converted.undispatched.join(", ")}); re-issue them if they are still wanted.`,
		);
	}
	lines.push("", detachedNextStep(converted.batchId));
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			mode: "detached",
			conversion:
				yielded.length > 0 ? "permission-yield" : converted.operatorMailPending ? "operator-mail" : "operator-backgrounded",
			...(yielded.length > 0 ? { pendingPermissions: yielded.map((view) => ({ ...view })) } : {}),
			...(converted.operatorMailPending ? { operatorMailPending: true } : {}),
			batchId: converted.batchId,
			assignmentIds: liveIds,
			runs: converted.live.map((run) => ({ runId: run.runId, assignmentId: run.assignmentId, agentId: run.agentId })),
			settledRunIds: converted.settled.map((run) => run.receipt.runId),
			undispatchedAgentIds: [...converted.undispatched],
		},
	};
}
