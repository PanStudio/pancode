// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { relative, resolve as resolvePath } from "node:path";
import { DEFAULT_SETTINGS } from "../../core/defaults.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { currentThreadLayer } from "../../core/settings-layers.js";
import { snapshotTurnConstraints } from "../../core/turn-constraints.js";
import {
	type CheckoutRootLookup,
	checkoutRootLookup,
	cleanupAccountedTaskWorktree,
	createAsyncCheckoutRootLookup,
	createTaskWorktree,
} from "../../tools/task-worktree.js";
import { keptTaskWorktreeDetail } from "../../tools/task-worktree-preview.js";
import { prepareWorktreeRootAsync } from "../../tools/worktree-root.js";
import { normalizeAgentSpec } from "../agents/spec.js";
import { AdmissionCanceledError, asDispatchAdmissionError, DispatchAdmissionError } from "./admission-error.js";
import { withStoreGrantBoundaries } from "./admission-scope.js";
import type { AdmissionOrderTicket } from "./bundle-capacity.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { ProbeClaim } from "./bundle-types.js";
import { resolveDispatchConnection } from "./connection-resolution.js";
import type { DispatchAdmissionObserver, DispatchPreparationOptions, DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import { placedInWorktree } from "./envelope.js";
import { writeModeInput } from "./envelope-stage.js";
import { agentRoleFactsResolver, requestRunRole } from "./execution-role.js";
import type { BatchVerificationGate } from "./host-verification.js";
import { requestedWriteNone } from "./obligation.js";
import { resolveDispatchPathScope } from "./path-scope.js";
import { releaseDispatchReservationMemberAsync, rollbackDispatchReservation } from "./reservation-store.js";
import { resolveRunWall, runTimeoutDeadlineAt, runWallCapMs } from "./run-limits.js";
import { newRunId } from "./state.js";
import type { RunResult } from "./types.js";
import { canonicalWriteRoots, joinWriterSet, type WriterSetLease } from "./writer-set.js";

function combineAbortSignals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
	if (a === undefined) return b;
	if (b === undefined) return a;
	if (a === b) return a;
	return AbortSignal.any([a, b]);
}

export function createDispatchRequests(rt: DispatchRuntime) {
	const { options } = rt;
	const { agents, assignments, getEffectiveSettings, now, previewHost, providers, connectionBreaker } = rt.core;

	/**
	 * Ruling 3 (M7): a builder whose write roots its placement cannot confine runs in its own task worktree, keeps
	 * bash and verify, and merges back only its roots. Decided from the facts the envelope reads; a request that
	 * cannot be resolved here is left as it is for admission to refuse with its own reason.
	 */
	function placedInOwnWorktree(req: DispatchRequest, checkoutRoot: CheckoutRootLookup): boolean {
		if (req.worktree === true || req.taskWorktree !== undefined || req.gate !== undefined) return false;
		try {
			const recipe = agents.get(req.agentId);
			if (!recipe) return false;
			const placement = previewHost(req);
			const pathScope = withStoreGrantBoundaries(req, resolveDispatchPathScope(req), () => placement.host);
			if (pathScope.writeBoundaries.length === 0) return false;
			const settings = getEffectiveSettings();
			const reads = rt.route.routeReads(checkoutRoot, settings);
			const connection = resolveDispatchConnection(req, recipe, settings, providers, {
				measured: { hostId: placement.host.id, samplesFor: reads.snapshot.samplesFor },
				live: rt.route.liveContextFor(req, settings, placement.host.id, reads),
			});
			return placedInWorktree(
				writeModeInput({
					req,
					recipe,
					spec: normalizeAgentSpec(recipe),
					pathScope,
					connection,
					settings,
					placement,
					checkoutRoot,
				}),
			);
		} catch {
			return false;
		}
	}

	async function dispatchAttempt(
		req: DispatchRequest,
		observer: DispatchAdmissionObserver | undefined,
		preparation: DispatchPreparationOptions | undefined,
		settlement: BatchVerificationGate | undefined,
		checkoutRoot: CheckoutRootLookup,
		admissionTicket: AdmissionOrderTicket,
	): ReturnType<typeof rt.attempt.admitDispatchAttempt> {
		const probeClaims: ProbeClaim[] = [];
		try {
			return await rt.attempt.admitDispatchAttempt(
				req,
				probeClaims,
				observer,
				preparation,
				settlement,
				checkoutRoot,
				admissionTicket,
			);
		} catch (error) {
			// A half-open route admitted this dispatch as its probe, but the run never
			// started. Without the release the route would wait on a probe outcome
			// that cannot arrive.
			for (const claim of probeClaims) connectionBreaker.release(claim.key, claim.owner);
			throw error;
		}
	}

	function dispatchRequest(
		req: DispatchRequest,
		observer?: DispatchAdmissionObserver,
		preparation?: DispatchPreparationOptions,
		settlement?: BatchVerificationGate,
	): Promise<{
		runId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
	}> {
		// Reserve FIFO admission order synchronously before any async I/O so concurrent dispatches enter the capacity
		// queue in call order and withheld merge cards see siblings in flight (265c). Held across awaitStartupRecovery
		// and pre-acquire git/worktree steps (bounded by 30 s git timeouts; writer-set queuing releases early via
		// onQueued, and later waiters can abort via their own signal).
		const admissionTicket = rt.capacity.enterAdmissionOrder();
		return dispatchRequestWithTicket(req, admissionTicket, observer, preparation, settlement).finally(() => {
			admissionTicket.release();
		});
	}

	async function dispatchRequestWithTicket(
		req: DispatchRequest,
		admissionTicket: AdmissionOrderTicket,
		observer?: DispatchAdmissionObserver,
		preparation?: DispatchPreparationOptions,
		settlement?: BatchVerificationGate,
	): Promise<{
		runId: string;
		events: AsyncIterableIterator<unknown>;
		finalPromise: Promise<RunResult>;
	}> {
		// Restart recovery settles before any run is admitted, so no stale
		// worktree or abandoned lease is reused (boot-recovery.ts).
		await rt.recovery.awaitStartupRecovery();
		// A ledger that does not read refuses here, before any board shows the run as queued.
		rt.runs.requireLedger();
		// Every stage of this admission, the attempt's included, reads the checkout once (async pre-warm, 265c). A run
		// that writes nothing takes no writer lease and no worktree, so no stage of its admission asks. A workspace-edit
		// agent joins the writer set even when it runs read-only, so its admission does.
		const requestedRecipe = agents.get(req.agentId);
		const capabilityClass = requestedRecipe === null ? null : normalizeAgentSpec(requestedRecipe).capabilityClass;
		const writesNothing =
			req.worktree !== true &&
			capabilityClass !== "workspace-edit" &&
			requestedWriteNone({ readOnly: req.readOnly, capabilityClass, hoareContract: false });
		let checkoutRoot = writesNothing
			? checkoutRootLookup()
			: await createAsyncCheckoutRootLookup([req.cwd ?? process.cwd()]);
		// A retry re-enters here with the request it was first admitted under, so
		// only a request that has never been stamped takes the current session.
		const sessionOrigin = options?.getSessionOrigin?.();
		if (req.ownerSessionId === undefined)
			req = { ...req, ownerSessionId: sessionOrigin?.id ?? options?.getSessionId?.() ?? null };
		if (req.ownerSessionCwdHash === undefined && sessionOrigin && sessionOrigin.id === req.ownerSessionId)
			req = { ...req, ownerSessionCwdHash: sessionOrigin.cwdHash };
		// Only the owner's own roots, read while it is current; a request owned by another session gets none.
		if (req.ownerThreadRoots === undefined)
			req = {
				...req,
				ownerThreadRoots:
					sessionOrigin !== null && sessionOrigin !== undefined && sessionOrigin.id === req.ownerSessionId
						? [...(currentThreadLayer()?.roots ?? [])]
						: [],
			};
		const constraints = snapshotTurnConstraints(preparation?.turnConstraints ?? req.turnConstraints);
		if (constraints) {
			req = {
				...req,
				turnConstraints: constraints,
				...(constraints.skills === "disabled" ? { noSkills: true } : {}),
				// A worker of a read-only run is read-only too, whatever its recipe.
				...(constraints.readOnly === true ? { readOnly: true } : {}),
			};
			// A task worktree is a checkout and a .git/worktrees entry in the
			// repository, and a host verification check runs a project command
			// unconfined; neither leaves the user's files alone.
			if (constraints.readOnly === true && req.worktree === true && req.taskWorktree === undefined)
				throw new DispatchAdmissionError(
					"dispatch: this run is read-only, so it cannot create a task worktree; dispatch without worktree: true",
				);
			if (constraints.readOnly === true && (req.resolvedVerification?.length ?? 0) > 0)
				throw new DispatchAdmissionError(
					"dispatch: this run is read-only, so it cannot run host verification checks; dispatch without intent.verification",
				);
			// Validate before creating worktrees or acquiring writer/capacity leases.
			try {
				rt.preview.previewFixed(req, undefined, rt.route.routeReads(checkoutRoot));
			} catch (error) {
				throw asDispatchAdmissionError(error, preparation?.signal?.aborted === true);
			}
		}
		// The role is resolved from the request as admitted, a turn's read-only narrowing included, by the rule the
		// envelope applies, so the journal, the route tuple and the receipt carry the envelope's role (DESIGN 4.2). A
		// request that already names the recovery population (a fleet repair step) keeps it.
		if (req.executionRole !== "recovery")
			req = {
				...req,
				executionRole: requestRunRole(
					req,
					agentRoleFactsResolver((id) => agents.getSpec(id)),
				),
			};
		// Every attempt takes its own run identity before the writer lease; retries
		// join the original writer group through lineage.rootRunId (#434).
		if (placedInOwnWorktree(req, checkoutRoot)) req = { ...req, worktree: true };
		if (req.runIdHint === undefined && req.worktree !== true) req = { ...req, runIdHint: newRunId() };
		// DESIGN 4.5: the run's wall clock starts when it gets its capacity slot, while queue waits (writer set and
		// capacity admission) stay bounded from this call. Record any hard deadline the call already carries (explicit
		// timeout_ms, retry root deadline, preparation deadline, routing deadline or the process's `--timeout`) so slot
		// admission never extends it.
		const wallRecipe = agents.get(req.agentId);
		const recipeWallMs = wallRecipe === null ? undefined : normalizeAgentSpec(wallRecipe).budget?.timeoutMs;
		const calledAt = now();
		const routingDeadlineAt =
			req.routingIntent?.deadlineMs !== undefined && req.routingIntent.deadlineMs !== null
				? calledAt + req.routingIntent.deadlineMs
				: Number.POSITIVE_INFINITY;
		const hardDeadlineAt = Math.min(
			req.assignmentHardDeadlineAt ?? Number.POSITIVE_INFINITY,
			req.assignmentDeadlineAt ?? Number.POSITIVE_INFINITY,
			preparation?.deadlineAt ?? Number.POSITIVE_INFINITY,
			routingDeadlineAt,
			runTimeoutDeadlineAt(calledAt, req.ownerSessionId !== null),
		);
		const wallClock = resolveRunWall({
			capMs: runWallCapMs((getEffectiveSettings() ?? DEFAULT_SETTINGS).fleet.limits, req.requestOrigin),
			...(recipeWallMs !== undefined ? { recipeMs: recipeWallMs } : {}),
			startedAt: calledAt,
			deadlineAt: hardDeadlineAt,
		});
		// A batch member waits while its siblings run, each on its own wall clock, so only a hard deadline bounds its wait.
		const queueDeadlineAt = preparation?.batched === true ? hardDeadlineAt : wallClock.deadlineAt;
		let prepared: DispatchRequest = {
			...req,
			...(Number.isFinite(queueDeadlineAt) ? { assignmentDeadlineAt: queueDeadlineAt } : {}),
			...(Number.isFinite(hardDeadlineAt) ? { assignmentHardDeadlineAt: hardDeadlineAt } : {}),
			runWallMs: req.runWallMs ?? wallClock.wallMs,
		};
		let createdWorktree: DispatchRequest["taskWorktree"];
		let writerLease: WriterSetLease | undefined;
		let reservationSettled = false;
		const controlRootFor = (target: DispatchRequest): string | undefined => {
			if (target.lineage !== undefined) {
				return target.runIdHint === undefined
					? target.lineage.rootRunId
					: rt.control.controlRootForAttempt(target, target.runIdHint);
			}
			return target.runIdHint;
		};
		// Combine the caller's turn/drain signal with the member's own control-root cancellation so
		// both turn Escape and dispatch.abort(runId) wake queued writer-set and capacity waits.
		let controlRoot = controlRootFor(prepared);
		let admissionSignal = combineAbortSignals(
			preparation?.signal,
			controlRoot === undefined ? undefined : rt.control.cancellationFor(controlRoot).signal,
		);
		let handle: Awaited<ReturnType<typeof dispatchAttempt>>;
		try {
			admissionSignal?.throwIfAborted();
			const writerRecipe = agents.get(req.agentId);
			if (writerRecipe !== null && normalizeAgentSpec(writerRecipe).capabilityClass === "workspace-edit") {
				const checkout = req.taskWorktree?.root ?? checkoutRoot(req.cwd ?? process.cwd());
				if (checkout !== null) {
					const roots = canonicalWriteRoots(req);
					const runId = req.runIdHint ?? req.lineage?.rootRunId;
					// A writer that would overlap a live set queues behind it until its run's deadline (DESIGN 4.5).
					writerLease = await joinWriterSet({
						checkout,
						deadlineAt: wallClock.deadlineAt,
						...(admissionSignal !== undefined ? { signal: admissionSignal } : {}),
						onQueued: (waitingOn) => {
							// Release early so later dispatches may overtake a writer queued behind a live set (intended).
							admissionTicket.release();
							reportDispatchDiagnostic(
								`writer set for ${req.agentId}`,
								new Error(`queued behind ${waitingOn}; it starts when that settles`),
							);
						},
						// A read-only run writes nothing, so it carries no holder: the envelope's one definition of read-only.
						...(requestedWriteNone({
							readOnly: req.readOnly,
							capabilityClass: agents.listSpecs().find((spec) => spec.id === req.agentId)?.capabilityClass ?? null,
							hoareContract: false,
						})
							? {}
							: {
									member: {
										// One dispatch call's requests, and their retries, share a group; widened roots may overlap a sibling's.
										group:
											(req.writeRootsWidened ? undefined : req.parentToolCallId) ??
											req.lineage?.rootRunId ??
											req.runIdHint ??
											newRunId(),
										...(req.writeRootsWidened ? { widened: true as const } : {}),
										roots: roots.length > 0 ? roots : null,
										isolated: req.worktree === true || req.taskWorktree !== undefined,
										agentId: req.agentId,
										...(runId !== undefined ? { runId } : {}),
									},
								}),
					});
				}
			}
			if (req.worktree === true && req.taskWorktree === undefined) {
				admissionSignal?.throwIfAborted();
				const requestedCwd = resolvePath(req.cwd ?? process.cwd());
				const root = checkoutRoot(requestedCwd);
				if (root === null) throw new DispatchAdmissionError("worktree_non_git_checkout");
				if (req.taskWorktreeDestination !== undefined && root !== req.taskWorktreeDestination) {
					throw new DispatchAdmissionError(
						"dispatch: worktree merge destination differs from the approved execution snapshot",
					);
				}
				// Admission sealed each check's cwd in the source checkout, before any
				// worktree existed. Verifying there judges the operator's tree, not the
				// candidate the worker produced (F6), so each check moves with the
				// worker. Sealed reference and baseline files stay where admission read them.
				const verificationRelatives = (req.resolvedVerification ?? []).map((check) => {
					const rel = relative(root, resolvePath(root, check.cwd));
					if (relativePathEscapes(rel)) {
						throw new DispatchAdmissionError(
							`dispatch: host verification check '${check.check}' runs outside the task worktree's checkout`,
						);
					}
					return rel;
				});
				const runId = newRunId();
				// fleet.worktrees.root moves the working tree for local placement
				// only: with fleet hosts the run may land on another host, which
				// reaches the worktree by the project-root path alone.
				const fleetSettings = getEffectiveSettings()?.fleet;
				const worktreeRoot = await prepareWorktreeRootAsync({
					setting: fleetSettings?.worktrees?.root ?? "disk",
					projectRoot: root,
					remoteEligible: (fleetSettings?.hosts?.length ?? 0) > 0,
				});
				if (worktreeRoot.notice !== undefined) {
					reportDispatchDiagnostic(`task worktree root for ${runId}`, new Error(worktreeRoot.notice));
				}
				const taskWorktree = await createTaskWorktree(
					root,
					runId,
					req.taskWorktreeBase,
					req.apply ?? "merge",
					worktreeRoot.parent,
					req.taskWorktreeLandBase,
				);
				createdWorktree = taskWorktree;
				const cwdRelative = relative(root, requestedCwd);
				const workerCwd = resolvePath(taskWorktree.path, cwdRelative);
				const resolvedVerification = req.resolvedVerification?.map((check, index) => ({
					...check,
					argv: [...check.argv],
					cwd: resolvePath(taskWorktree.path, verificationRelatives[index] ?? "."),
				}));
				prepared = {
					...prepared,
					runIdHint: runId,
					taskWorktree,
					cwd: workerCwd,
					protectedArtifactRemap: { sourceRoot: root, workerRoot: taskWorktree.path },
					...(resolvedVerification === undefined ? {} : { resolvedVerification }),
				};
				if (controlRoot === undefined) {
					controlRoot = controlRootFor(prepared);
					admissionSignal = combineAbortSignals(
						preparation?.signal,
						controlRoot === undefined ? undefined : rt.control.cancellationFor(controlRoot).signal,
					);
				}
				// Seed the new worktree's cwd asynchronously so envelope-stage never forks git synchronously (265c).
				checkoutRoot = await createAsyncCheckoutRootLookup([workerCwd], new Map([[resolvePath(requestedCwd), root]]));
			}
			admissionSignal?.throwIfAborted();
			const effectivePreparation: DispatchPreparationOptions | undefined =
				admissionSignal === preparation?.signal
					? preparation
					: { ...preparation, ...(admissionSignal !== undefined ? { signal: admissionSignal } : {}) };
			handle = await dispatchAttempt(prepared, observer, effectivePreparation, settlement, checkoutRoot, admissionTicket);
			writerLease?.bindRun(handle.runId);
		} catch (error) {
			writerLease?.release();
			if (createdWorktree !== undefined) {
				try {
					// No commit accounted for anything: a fresh worktree holds its base and no untracked file.
					const kept = cleanupAccountedTaskWorktree(createdWorktree, {
						commit: createdWorktree.base,
						untracked: new Map(),
					});
					if (kept !== null) {
						reportDispatchDiagnostic(
							`keep task worktree ${createdWorktree.runId} after admission failure`,
							new Error(keptTaskWorktreeDetail(createdWorktree, createdWorktree.base, kept)),
						);
					}
				} catch (cleanupError) {
					reportDispatchDiagnostic(`clean task worktree ${createdWorktree.runId} after admission failure`, cleanupError);
				}
			}
			if (req.reservation !== undefined && req.lineage === undefined && !reservationSettled) {
				reservationSettled = true;
				if (preparation?.detached === true) {
					try {
						// A detached sibling may already be running under this owner; release only this canceled member.
						await rt.runs.trackDurableWrite(
							releaseDispatchReservationMemberAsync(req.reservation.ownerId, req.reservation.memberId, now()),
						);
					} catch (releaseError) {
						reportDispatchDiagnostic(`release reservation member ${req.reservation.memberId}`, releaseError);
					}
				} else {
					rollbackDispatchReservation(req.reservation.ownerId, now());
				}
			}
			if (controlRoot !== undefined) rt.control.clearCancellation(controlRoot);
			if (
				admissionSignal?.aborted &&
				!(error instanceof AdmissionCanceledError) &&
				(error === admissionSignal.reason || (error instanceof Error && error.name === "AbortError"))
			) {
				throw new AdmissionCanceledError();
			}
			throw error;
		}
		// A finalization that throws before the barrier, and an ACP handle that
		// never reaches it at all, must not park their siblings forever. A member
		// that already arrived is parked and abandon() is a no-op for it, so this
		// fires harmlessly on the normal path.
		if (settlement !== undefined) {
			const release = (): void => settlement.abandon(handle.runId);
			handle.finalPromise.then(release, release);
		}
		// Requests carrying lineage are internal attempts (retry or nested
		// orchestration) and retain the per-attempt handle contract.
		if (req.lineage) {
			const finalPromise = handle.finalPromise.finally(() => writerLease?.release());
			rt.control.trackMemberWork(handle.runId, finalPromise);
			return { ...handle, finalPromise };
		}

		const assignment = assignments.open(handle.runId, rt.retry.assignmentPolicyFor(handle.effectiveRequest));
		// Attach before any await so a fast-finishing attempt cannot settle the
		// assignment (and close its stream) before attempt 1's frames are folded.
		assignments.attachAttempt(assignment.id, handle.events);
		// A finalization failure has no immutable receipt to settle with; preserve
		// the attempt error rather than leaving the assignment pending forever.
		handle.finalPromise.catch((error) => assignments.reject(assignment.id, error));
		const reservation = req.reservation;
		const terminal =
			reservation === undefined
				? assignment.terminal.finally(() => writerLease?.release())
				: assignment.terminal.finally(async () => {
						try {
							// Tracked so drain and stop wait for the shared capacity record. A
							// failed release is reported, never turned into a failed run whose
							// receipt already sealed its outcome (#428).
							await rt.runs.trackDurableWrite(
								releaseDispatchReservationMemberAsync(reservation.ownerId, reservation.memberId, now()),
							);
						} catch (error) {
							reportDispatchDiagnostic(`release reservation member ${reservation.memberId}`, error);
						} finally {
							writerLease?.release();
						}
					});
		return { runId: handle.runId, events: assignment.events, finalPromise: terminal };
	}

	return {
		dispatchRequest,
	};
}
