// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import type { DispatchRunIdentity } from "../../core/telemetry/live-events.js";
import {
	canonicalEndpointKey,
	type EndpointCapacity,
	endpointCapacityFor,
	endpointCapacityForStatus,
	foregroundStreamUsage,
	resolveEndpointCapacities,
} from "../providers/index.js";
import { describeLocalCapacityRefusal, resolveGlobalConcurrency } from "../scheduling/local-capacity.js";
import { createCapacityAdmissionController } from "./admission.js";
import type { LocalCapacityWaitBound } from "./admission-error.js";
import { AdmissionCanceledError, AdmissionTimedOutError } from "./admission-error.js";
import type { DispatchRuntime } from "./bundle-runtime.js";
import type { PendingCapacityAdmission } from "./bundle-types.js";
import {
	capacityLeaseUsage,
	capacityLeaseUsageAsync,
	createHostLeaseUsageReader,
	endpointCapacityUsage,
	readEndpointAdvisoryUsage,
} from "./capacity-lease.js";
import type { DispatchContract, DispatchRequest } from "./contract.js";
import { reportDispatchDiagnostic } from "./dispatch-diagnostic.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { fleetPreflightVerdict } from "./fleet-preflight.js";
import { acquireLaunch, type LaunchAcquisition } from "./launch-acquisition.js";
import {
	createDispatchReservation,
	isReservationMemberHeld,
	planQueueSlot,
	type ReservationCapacitySnapshot,
	rebindDispatchReservationMember,
	reservedPlanPeakSlots,
	rollbackDispatchReservation,
	wouldStartNextWave,
} from "./reservation-store.js";
import type { DispatchRequestOrigin, RunHostIdentity, RunLineage, RunOutcome, RunPhaseMarks } from "./types.js";

export interface AdmissionOrderTicket {
	waitTurn(signal?: AbortSignal): Promise<void>;
	release(): void;
}

function readAdvisoryEndpointOccupancy(options?: {
	nowMs?: number;
	timeoutMs?: number;
}): Readonly<Record<string, number>> | null {
	try {
		return endpointCapacityUsage(options);
	} catch {
		return null;
	}
}

function readAdvisoryEndpointUsageForAssignment(options: {
	nowMs?: number;
	timeoutMs?: number;
	assignmentId?: string;
}): { usage: Readonly<Record<string, number>>; ownedEndpointKey: string | null } | null {
	try {
		return readEndpointAdvisoryUsage(options);
	} catch {
		return null;
	}
}

export function createCapacityMachine(rt: DispatchRuntime) {
	const { context } = rt;
	const { getEffectiveSettings, now, providers, scheduling } = rt.core;
	const pendingCapacity = new Map<string, PendingCapacityAdmission>();
	const ownedReservations = new Set<string>();
	const capacityAdmission = createCapacityAdmissionController({
		limits: () => {
			const settings = getEffectiveSettings();
			const local = configuredLocalCapacity(settings);
			const hosts: Record<string, number> = { local: local.limit };
			for (const host of settings?.fleet?.hosts ?? []) hosts[host.id] = host.maxWorkers;
			return {
				global: configuredGlobalCapacity(settings),
				hosts,
				endpoints: configuredEndpointLimits(),
				...(local.localBound !== undefined ? { localBound: local.localBound } : {}),
			};
		},
		now,
		reservedPlanPeak: (planId) =>
			reservedPlanPeakSlots(planId, (error) => reportDispatchDiagnostic("read reserved plan peak", error)),
		onRenewalError: (error) => reportDispatchDiagnostic("renew capacity leases", error),
		onReleaseError: (leaseId, error) =>
			reportDispatchDiagnostic(`release capacity lease ${leaseId}; retrying at the next heartbeat`, error),
		onLeaseLost: (lease, detail) => {
			reportDispatchDiagnostic("capacity lease lost", new Error(detail));
			rt.control.stopLostCapacityOwner(lease.assignmentId, detail);
			// A member whose only remaining work was a retry in backoff settles no
			// assignment when that retry is canceled, so with no run left under the
			// lease nothing would ever release it and local admission would stay
			// refused. The store already lacks it; this clears the local record.
			if (![...rt.runs.active.values()].some((run) => rt.control.controlRootOf(run.runId) === lease.assignmentId))
				capacityAdmission.release(lease.leaseId);
		},
	});
	scheduling.fleet?.bindActiveWorkers(
		createHostLeaseUsageReader({
			now,
			onError: (error) => reportDispatchDiagnostic("read capacity lease usage", error),
		}),
	);
	scheduling.fleet?.bindPreflightVerdict(fleetPreflightVerdict);

	/**
	 * Every endpoint the configured fleet can reach.
	 *
	 * Deliberately resolved from the configured connections as well as the probed
	 * statuses. A connection whose status has not been built yet contributed no key,
	 * an absent key carries no limit, and reservation planning skips a dimension
	 * it has no limit for, so admission against a single-slot server used to fail
	 * open for whoever asked first after boot.
	 */
	function configuredEndpointCapacities(): Readonly<Record<string, EndpointCapacity>> {
		return resolveEndpointCapacities({
			statuses: providers.list(),
			connections: getEffectiveSettings()?.connections ?? [],
			runtimeFor: (runtimeId) => providers.getRuntime(runtimeId),
		});
	}

	function configuredEndpointLimits(): Readonly<Record<string, number>> {
		return Object.fromEntries(Object.entries(configuredEndpointCapacities()).map(([key, value]) => [key, value.limit]));
	}

	/**
	 * Endpoints still bound by the blind one-slot default have never been
	 * probed by any process, or their record expired. A fresh home carried that
	 * bound into its first batch and refused two tasks on a server running
	 * four, until the operator happened to run `connections --probe`. Probe each
	 * such endpoint once per process, in the background and without the
	 * inference-based reasoning check: the slot count is a header read, and the
	 * model's first dispatch call is seconds away at the earliest. The probe
	 * lands in the provider statuses and the durable slot store, which is where
	 * admission already looks.
	 */
	const probedDefaultBoundEndpoints = new Set<string>();
	function probeEndpointsAtDefaultBound(): void {
		const capacities = configuredEndpointCapacities();
		for (const connection of getEffectiveSettings()?.connections ?? []) {
			const key = canonicalEndpointKey(connection);
			if (key === null || capacities[key]?.source !== "local-native-default") continue;
			if (probedDefaultBoundEndpoints.has(key)) continue;
			probedDefaultBoundEndpoints.add(key);
			void providers.probeConnection(connection.id, { reasoning: false }).catch(() => undefined);
		}
	}

	function endpointCapacityLookup(
		settings: EffectiveSettings = getEffectiveSettings(),
	): (connectionId: string) => EndpointCapacity | null {
		const statuses = providers.list();
		const byConnection = new Map(statuses.map((entry) => [entry.connection.id, entry]));
		const capacities = resolveEndpointCapacities({
			statuses,
			connections: settings?.connections ?? [],
			runtimeFor: (runtimeId) => providers.getRuntime(runtimeId),
		});
		return (connectionId) => {
			const status = byConnection.get(connectionId);
			const connection = status?.connection ?? providers.getConnection(connectionId);
			if (connection === null || connection === undefined) return null;
			const endpoint =
				status === undefined
					? endpointCapacityFor({ connection, runtime: providers.getRuntime(connection.runtime) })
					: endpointCapacityForStatus(status);
			if (endpoint === null) return null;
			return capacities[endpoint.key] ?? endpoint;
		};
	}

	function endpointCapacityForConnection(connectionId: string): EndpointCapacity | null {
		return endpointCapacityLookup()(connectionId);
	}

	/**
	 * Effective configured concurrency limits and foreground stream counts for wave-split prediction, matching
	 * `reservationCapacitySnapshot` without holding a cross-process lock across preview calls.
	 */
	function waveSplitCapacity(
		settings: EffectiveSettings = getEffectiveSettings(),
	): Pick<ReservationCapacitySnapshot, "global" | "hosts" | "endpoints"> {
		const localCapacity = scheduling.localCapacity?.();
		const hosts: Record<string, { active: number; limit: number }> = {
			local: { active: 0, limit: localCapacity?.limit ?? configuredGlobalCapacity(settings) },
		};
		for (const host of settings?.fleet?.hosts ?? []) hosts[host.id] = { active: 0, limit: host.maxWorkers };
		const foreground = foregroundStreamUsage();
		const capacities = resolveEndpointCapacities({
			statuses: providers.list(),
			connections: settings?.connections ?? [],
			runtimeFor: (runtimeId) => providers.getRuntime(runtimeId),
		});
		const endpoints = Object.fromEntries(
			Object.entries(capacities).map(([key, value]) => [
				key,
				{ active: 0, limit: value.limit, foregroundStreams: foreground[key] ?? 0 },
			]),
		);
		return {
			global: { active: 0, limit: configuredGlobalCapacity(settings) },
			hosts,
			endpoints,
		};
	}

	/** Initial plan preparation has a synchronous host contract. */
	function reservationCapacitySnapshotSync(settings: EffectiveSettings): ReservationCapacitySnapshot {
		return reservationCapacitySnapshot(settings, capacityLeaseUsage());
	}

	function reservationCapacitySnapshot(
		settings: EffectiveSettings,
		usage: ReturnType<typeof capacityLeaseUsage>,
	): ReservationCapacitySnapshot {
		// Read budget after the capacity lock wait too; concurrent callbacks may spend.
		const preflight = scheduling.preflight();
		const localCapacity = scheduling.localCapacity?.();
		const localNote = localCapacity === undefined ? null : describeLocalCapacityRefusal(localCapacity);
		const hosts: Record<string, { active: number; limit: number; note?: string }> = {
			local: {
				active: usage.hosts.local ?? 0,
				limit: localCapacity?.limit ?? configuredGlobalCapacity(settings),
				...(localNote === null ? {} : { note: localNote }),
			},
		};
		for (const host of settings?.fleet?.hosts ?? [])
			hosts[host.id] = { active: usage.hosts[host.id] ?? 0, limit: host.maxWorkers };
		const endpoints = Object.fromEntries(
			Object.entries(configuredEndpointLimits()).map(([key, limit]) => [
				key,
				{
					active: usage.endpoints[key] ?? 0,
					limit,
					leases: usage.endpointHolders[key]?.leases ?? 0,
					foregroundStreams: usage.endpointHolders[key]?.foregroundStreams ?? 0,
				},
			]),
		);
		return {
			global: { active: usage.global, limit: configuredGlobalCapacity(settings) },
			hosts,
			endpoints,
			budget: { currentUsd: preflight.currentUsd, ceilingUsd: preflight.ceilingUsd },
		};
	}

	function prepareReservation(input: Parameters<NonNullable<DispatchContract["reservations"]>["prepare"]>[0]) {
		const record = createDispatchReservation({
			topology: input.topology,
			tasks: input.tasks.map((task) => ({
				memberId: task.memberId,
				wave: task.wave,
				hostId: task.resolution.host.id,
				...(task.resolution.endpoint !== undefined ? { endpointKey: task.resolution.endpoint.key } : {}),
				costUpperBoundUsd: task.resolution.costUpperBoundUsd,
			})),
			capacity: reservationCapacitySnapshotSync(getEffectiveSettings()),
			nowMs: now(),
		});
		ownedReservations.add(record.ownerId);
		return record;
	}

	function configuredGlobalCapacity(settings: EffectiveSettings): number {
		return scheduling.maxWorkers?.() ?? resolveGlobalConcurrency(settings?.fleet.concurrency);
	}

	/** The local host alone follows host facts under `auto`; global and SSH limits do not. */
	function configuredLocalCapacity(settings: EffectiveSettings): {
		limit: number;
		localBound?: LocalCapacityWaitBound;
	} {
		const local = scheduling.localCapacity?.();
		if (local === undefined) return { limit: configuredGlobalCapacity(settings) };
		const localBound: LocalCapacityWaitBound | undefined =
			local.bound === "cpu" ? "cpu" : local.bound === "memory" || local.bound === "cgroup" ? "memory" : undefined;
		return { limit: local.limit, ...(localBound !== undefined ? { localBound } : {}) };
	}

	function publishCapacityQueued(
		identity: DispatchRunIdentity & { requestOrigin: DispatchRequestOrigin },
		timing: RunPhaseMarks,
		host: RunHostIdentity | null,
	): void {
		pendingCapacity.set(identity.runId, { identity, timing, host });
		context.bus.emit("run.enqueued", identity);
	}

	function publishCapacityAdmissionFailure(
		identity: DispatchRunIdentity & { requestOrigin: DispatchRequestOrigin },
		error: unknown,
		signal?: AbortSignal,
	): void {
		const detail = error instanceof Error ? error.message : String(error);
		const outcome: RunOutcome =
			error instanceof AdmissionTimedOutError
				? "timed_out"
				: error instanceof AdmissionCanceledError || signal?.aborted === true
					? "canceled"
					: "denied_by_policy";
		context.bus.emit("run.failed", {
			...identity,
			outcome,
			outcomeDetail: detail,
			reason: outcome,
		});
	}

	async function admitAssignmentCapacity(
		req: DispatchRequest,
		hostId: string,
		timing: RunPhaseMarks,
		endpoint?: EndpointCapacity | null,
		signal?: AbortSignal,
		queuedRunId?: string,
	) {
		const queuedAt = now();
		timing.queuedAt = new Date(queuedAt).toISOString();
		// One lease per member: a top-level run's chain or a fleet member's chain holds one slot under its control
		// root, so siblings never share a lease that one of them releases.
		const assignmentId = capacityKey(req) ?? `pending-${queuedAt.toString(36)}-${randomBytes(6).toString("hex")}`;
		if (queuedRunId !== undefined) {
			const pending = pendingCapacity.get(queuedRunId);
			if (pending !== undefined) pending.assignmentId = assignmentId;
		}
		// A retry whose earlier attempt this process never ran already consumed its member; a static loop repair
		// starts at attempt >= 1 with the fleet root as parent while its plan member is still held.
		const parentRunId = req.lineage?.parentRunId ?? null;
		const consumesMember =
			req.lineage === undefined ||
			(assignmentId === req.runIdHint &&
				(req.lineage.attempt === 0 ||
					(parentRunId !== null && rt.control.controlAttempts.has(parentRunId)) ||
					(req.reservation !== undefined &&
						isReservationMemberHeld(req.reservation.ownerId, req.reservation.memberId, (error) =>
							reportDispatchDiagnostic("read reservation member state", error),
						))));
		const requestedAt = Date.parse(timing.requestedAt ?? timing.queuedAt);
		const routingDeadlineAt =
			req.routingIntent?.deadlineMs === undefined || req.routingIntent.deadlineMs === null
				? undefined
				: requestedAt + req.routingIntent.deadlineMs;
		const deadlineAt = req.assignmentDeadlineAt ?? routingDeadlineAt;
		if (deadlineAt !== undefined) req.assignmentDeadlineAt = deadlineAt;
		// A plan's queued members keep their wave order and their reserved peak.
		const plan =
			req.reservation === undefined
				? {}
				: planQueueSlot(req.reservation.ownerId, req.reservation.memberId, (error) =>
						reportDispatchDiagnostic("read plan queue identity", error),
					);
		signal?.throwIfAborted();
		const admitted = await capacityAdmission.admit({
			assignmentId,
			hostId,
			...(endpoint !== null && endpoint !== undefined ? { endpointKey: endpoint.key } : {}),
			...(deadlineAt === undefined ? {} : { deadlineAt }),
			...plan,
			// The attempt that starts a member still owns its held reservation
			// member, which admission transfers into the member's lease. Its retries
			// carry the same reservation identity after that member was consumed, so
			// they renew the member's lease normally.
			...(req.reservation !== undefined && consumesMember ? { reservation: req.reservation } : {}),
			...(req.requestOrigin === "user" ? { operatorStarted: true } : {}),
			// This attempt's own signal; other requests queued under its key keep waiting.
			...(signal !== undefined ? { signal } : {}),
		});
		timing.admittedAt = new Date(admitted.admittedAt).toISOString();
		// The run's wall clock starts once it holds its slot, never extending past any hard deadline the call carried.
		if (req.runWallMs !== undefined) {
			const hardDeadlineAt = Math.min(
				req.assignmentHardDeadlineAt ?? Number.POSITIVE_INFINITY,
				routingDeadlineAt ?? Number.POSITIVE_INFINITY,
			);
			req.assignmentDeadlineAt = Math.min(admitted.admittedAt + req.runWallMs, hardDeadlineAt);
		}
		return admitted.lease;
	}

	/** The lease key of `req`'s member, known before it launches; absent for a top-level run with no run id yet. */
	function capacityKey(req: DispatchRequest): string | undefined {
		if (req.lineage === undefined) return req.runIdHint;
		return req.runIdHint === undefined ? req.lineage.rootRunId : rt.control.controlRootForAttempt(req, req.runIdHint);
	}

	let preAdmissionActive = 0;
	let admissionOrderTail: Promise<void> = Promise.resolve();
	function enterAdmissionOrder(): AdmissionOrderTicket {
		preAdmissionActive += 1;
		const prev = admissionOrderTail;
		let released = false;
		let resolveGate!: () => void;
		const gate = new Promise<void>((resolve) => {
			resolveGate = resolve;
		});
		// A ticket's tail settles only after both its predecessor and its own gate settle, so an aborted middle
		// waiter never lets a later caller overtake an earlier caller still in pre-admission.
		admissionOrderTail = prev.then(() => gate);
		const release = (): void => {
			if (released) return;
			released = true;
			preAdmissionActive = Math.max(0, preAdmissionActive - 1);
			resolveGate();
		};
		return {
			waitTurn(signal) {
				if (signal === undefined) return prev;
				return new Promise<void>((resolve, reject) => {
					const abort = (): void => {
						release();
						reject(new AdmissionCanceledError());
					};
					if (signal.aborted) return abort();
					signal.addEventListener("abort", abort, { once: true });
					void prev.then(() => {
						signal.removeEventListener("abort", abort);
						if (signal.aborted) abort();
						else resolve();
					});
				});
			},
			release,
		};
	}

	/** Native and ACP launches both queue, admit and resolve the ledger here; `fail` releases what a later launch failure holds. */
	async function acquireDispatchLaunch(
		req: DispatchRequest,
		queuedIdentity: (DispatchRunIdentity & { requestOrigin: DispatchRequestOrigin }) | null,
		host: RunHostIdentity | null,
		timing: RunPhaseMarks,
		endpoint: EndpointCapacity | null,
		signal: AbortSignal | undefined,
		ticket?: AdmissionOrderTicket,
	): Promise<LaunchAcquisition> {
		let launchPromise: Promise<LaunchAcquisition>;
		try {
			if (ticket !== undefined) await ticket.waitTurn(signal);
			launchPromise = acquireLaunch({
				admit: async () => {
					if (queuedIdentity !== null) publishCapacityQueued(queuedIdentity, timing, host);
					try {
						return await admitAssignmentCapacity(req, host?.id ?? "local", timing, endpoint, signal, queuedIdentity?.runId);
					} catch (error) {
						if (queuedIdentity !== null) publishCapacityAdmissionFailure(queuedIdentity, error, signal);
						throw error;
					} finally {
						if (queuedIdentity !== null) pendingCapacity.delete(queuedIdentity.runId);
					}
				},
				controller: capacityAdmission,
				requireLedger: rt.runs.requireLedger,
				ownsAssignment: req.lineage === undefined,
				startsMember: req.lineage !== undefined && req.runIdHint !== undefined && capacityKey(req) === req.runIdHint,
				signal,
			});
		} finally {
			// `acquireLaunch` enqueues synchronously into `capacityAdmission.admit` before awaiting a slot, so releasing
			// here hands FIFO order to the next caller with zero gap between `preAdmissionCount` and `queuedCount`.
			ticket?.release();
		}
		return await launchPromise;
	}

	async function rebindReservationSlot(
		req: DispatchRequest,
		hostId: string,
		endpoint: EndpointCapacity | null,
		costUsd: number,
		settings: EffectiveSettings,
	): Promise<void> {
		if (req.reservation === undefined) return;
		const capacity = reservationCapacitySnapshot(settings, await capacityLeaseUsageAsync());
		const rebind = {
			...req.reservation,
			hostId,
			...(endpoint !== null ? { endpointKey: endpoint.key } : {}),
			costUpperBoundUsd: costUsd,
			capacity,
			nowMs: now(),
		};
		await rebindDispatchReservationMember(rebind);
	}

	async function releaseCapacityAtStop(): Promise<void> {
		await capacityAdmission.stop();
		for (const ownerId of ownedReservations) rollbackDispatchReservation(ownerId, now());
		ownedReservations.clear();
	}

	/** Rename a top-level launch lease onto its final root run id and transfer ownership to the assignment. */
	function adoptLaunchLease(req: DispatchRequest, launch: LaunchAcquisition, lineage: RunLineage): string {
		const queuedAs = launch.lease.assignmentId;
		if (req.lineage === undefined) {
			if (launch.lease.assignmentId !== lineage.rootRunId)
				capacityAdmission.rename(launch.lease.leaseId, lineage.rootRunId);
			launch.adopt(lineage.rootRunId);
		}
		return queuedAs;
	}

	/** The run just entered `active`; stop it if its lease was lost while it launched. */
	function stopIfCapacityLost(runId: string, leaseId: string): void {
		const detail = capacityAdmission.lostLeaseDetail(leaseId);
		if (detail === null) return;
		try {
			rt.contract.contract.abort(runId, { cause: "capacity", detail });
		} catch (error) {
			reportDispatchDiagnostic(`stop run ${runId} after lost capacity`, error);
		}
	}

	return {
		acquireDispatchLaunch,
		adoptLaunchLease,
		advisoryEndpointOccupancy: readAdvisoryEndpointOccupancy,
		advisoryEndpointUsageForAssignment: readAdvisoryEndpointUsageForAssignment,
		capacityAdmission,
		configuredGlobalCapacity,
		endpointCapacityForConnection,
		endpointCapacityLookup,
		enterAdmissionOrder,
		pendingCapacity,
		preAdmissionCount: () => preAdmissionActive,
		prepareReservation,
		probeEndpointsAtDefaultBound,
		rebindReservationSlot,
		releaseCapacityAtStop,
		stopIfCapacityLost,
		waveSplitCapacity,
		wouldStartNextWave,
	};
}
