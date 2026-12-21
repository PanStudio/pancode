// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { processAlive, processBirthToken } from "../../../core/process-identity.js";
import {
	JOB_HISTORY_LIMIT,
	jobEvidence,
	jobHasUnresolvedCleanup,
	jobIsComplete,
	normalizeJobOwner,
	sameJobOwner,
} from "../job-model.js";
import type { JobOwner, JobRecord, JobRunnerPorts } from "../job-types.js";
import { copy, type JobRuntime } from "./runtime.js";

export const CONTROLLER_CLOSED_MESSAGE = "job: controller closed; reopen or resume an attended conversation.";

export function ownerFailure(
	ports: Pick<JobRunnerPorts, "isCurrent" | "ownerRefusal">,
	owner: JobOwner,
): { detail: string | null } | null {
	const current = ports.isCurrent(owner);
	const rawDetail = ports.ownerRefusal?.(owner) ?? null;
	if (!current || rawDetail !== null) {
		const detail = rawDetail !== null && rawDetail.trim().length > 0 ? rawDetail : null;
		return { detail };
	}
	return null;
}

export function assertOwnerCurrent(
	rt: Pick<JobRuntime, "closed" | "options">,
	owner: JobOwner,
	prefix: "job: owner is not current" | "job: owner changed during admission",
): void {
	if (rt.closed) throw new Error(CONTROLLER_CLOSED_MESSAGE);
	const failure = ownerFailure(rt.options.ports, owner);
	if (failure !== null) throw new Error(failure.detail ? `${prefix}: ${failure.detail}` : prefix);
}

export function recover(
	rt: Pick<
		JobRuntime,
		| "closed"
		| "store"
		| "records"
		| "owned"
		| "instanceId"
		| "commit"
		| "processOwner"
		| "blockUnresolvedCleanup"
		| "now"
		| "dropDelivery"
		| "schedule"
	>,
	ownerInput: JobOwner,
): JobRecord[] {
	const {
		store,
		records,
		owned,
		instanceId,
		commit,
		processOwner,
		blockUnresolvedCleanup,
		now,
		dropDelivery,
		schedule,
	} = rt;
	if (rt.closed) throw new Error(CONTROLLER_CLOSED_MESSAGE);
	const owner = normalizeJobOwner(ownerInput);
	for (const stored of store.list(owner)) {
		const cached = records.get(stored.id);
		if (cached && owned(cached)) continue;
		records.set(stored.id, stored);
		if (stored.process.instanceId === instanceId || jobIsComplete(stored)) continue;
		const alive =
			processAlive(stored.process.pid) &&
			(stored.process.birthToken === null ||
				processBirthToken(stored.process.pid) === null ||
				stored.process.birthToken === processBirthToken(stored.process.pid));
		if (alive) continue;
		commit(stored, (draft) => {
			draft.process = { ...processOwner };
			draft.generation += 1;
			draft.cancelRequested = false;
			draft.pending = null;
			draft.nextDueAt = null;
			draft.pendingReason = "owner exited; explicit resume required";
			if (jobHasUnresolvedCleanup(draft)) {
				blockUnresolvedCleanup(draft);
				return;
			}
			if (draft.active) {
				draft.costUsd = null;
				draft.history = [
					...draft.history,
					{
						...draft.active,
						state: "terminal" as const,
						endedAt: now(),
						evidence: jobEvidence({ outcome: "failed", summary: "execution interrupted; outcome unknown" }, "interrupted"),
					},
				].slice(-JOB_HISTORY_LIMIT);
				draft.active = null;
				draft.settled += 1;
			}
			if (draft.delivery?.state === "running") {
				draft.costUsd = null;
				draft.delivery.state = "failed";
				draft.delivery.endedAt = now();
				draft.delivery.reason = "delivery interrupted; not replayed";
				draft.delivery.evidence = jobEvidence({ outcome: "failed", summary: draft.delivery.reason }, "interrupted");
			} else dropDelivery(draft, "session owner exited; wake not replayed");
			if (draft.state !== "terminal") {
				if (draft.spec.count !== null && draft.starts >= draft.spec.count) {
					draft.state = "terminal";
					draft.reason ??= "count";
					draft.pendingReason = null;
				} else draft.state = "paused";
			}
		});
	}
	schedule();
	return [...records.values()].filter((row) => sameJobOwner(row.owner, owner)).map(copy);
}

export async function authorization(
	rt: Pick<JobRuntime, "closed" | "options" | "lifetime" | "now">,
	job: JobRecord,
	phase: "create" | "resume",
): Promise<void> {
	const { options, lifetime, now } = rt;
	assertOwnerCurrent(rt, job.owner, "job: owner is not current");
	const abort = new AbortController();
	const onClose = (): void => abort.abort(lifetime.signal.reason);
	lifetime.signal.addEventListener("abort", onClose, { once: true });
	const remaining =
		job.spec.deadlineAt === null ? job.spec.timeoutMs : Math.min(job.spec.timeoutMs, job.spec.deadlineAt - now());
	if (remaining <= 0) {
		lifetime.signal.removeEventListener("abort", onClose);
		throw new Error("job: deadline expired");
	}
	const timeout = setTimeout(() => abort.abort(new Error("job: admission timeout")), Math.min(remaining, 2_147_483_647));
	timeout.unref();
	try {
		const admission = await options.ports.admit({ job: copy(job), phase, signal: abort.signal });
		if (rt.closed) throw new Error(CONTROLLER_CLOSED_MESSAGE);
		abort.signal.throwIfAborted();
		assertOwnerCurrent(rt, job.owner, "job: owner changed during admission");
		if (job.spec.deadlineAt !== null && now() >= job.spec.deadlineAt) throw new Error("job: deadline expired");
		if (admission.status !== "ready")
			throw new Error(admission.reason.startsWith("job: ") ? admission.reason : `job: ${admission.reason}`);
	} finally {
		clearTimeout(timeout);
		lifetime.signal.removeEventListener("abort", onClose);
	}
}
