// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Single pure operator status and safe-to-stop projection for Single-Host SSH
 * Recovery v1 (#41), shared between live transport, receipt confirmation, and
 * restart recovery.
 *
 * `safeToStop` is ALWAYS derived from verified durable facts (never copied
 * from a cached boolean) and never claims the entire host is safe or recommends
 * automatic power-down, rental cancellation, or checkout deletion.
 */

import type {
	HomeDeliveryChecksState,
	HomeDeliveryRecord,
	HomeDeliveryStatusKind,
	HomeDeliveryStatusSnapshot,
} from "./delivery-state.js";

/** Exact operator notice emitted ONLY when this job's custody is sealed, confirmed, and complete. */
export const SAFE_TO_STOP_NOTICE = "This job no longer needs the rented host";

const DISK_CHARGES_CAVEAT =
	"Continuing disk or volume charges may still apply even after compute is stopped; check your host provider billing and other jobs before stopping the machine.";

export interface DeliveryStatusProjectionOptions {
	otherActiveJobsOnHost?: ReadonlyArray<string> | null;
	/** True when `delivery.status.remainingMs` came from a fresh authenticated remote check. */
	remainingFresh?: boolean;
	/** Next reconnect backoff delay in ms when currently reconnecting. */
	nextRetryMs?: number | null;
}

export interface DeliveryStatusProjection {
	kind: HomeDeliveryStatusKind;
	label: string;
	headline: string;
	reason: string;
	nextStep: string;
	safeToStop: boolean;
	safeToStopNotice: string | null;
	details: {
		hostId: string;
		hostAddress: string;
		remoteLocation: string;
		localRunLocation: string;
		receivedBytes: number;
		expectedBytes: number | null;
		remainingMs: number | null;
		remainingLabel: string;
		checks: HomeDeliveryChecksState;
		receiptState: HomeDeliveryRecord["receipt"]["state"];
		deletionStatus: string;
		unreturnedCount: number | null;
		unaccountedWork: boolean | null;
		otherJobsOnHost: ReadonlyArray<string> | "unknown";
		diskChargesCaveat: string | null;
	};
}

function formatDurationShort(ms: number): string {
	const clamped = Math.max(0, Math.floor(ms));
	const totalMinutes = Math.floor(clamped / 60_000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
	if (hours > 0) return `${hours}h`;
	if (minutes > 0) return `${minutes}m`;
	const seconds = Math.max(1, Math.ceil(clamped / 1000));
	return `${seconds}s`;
}

function checksSuffix(checks: HomeDeliveryChecksState): string {
	switch (checks) {
		case "passed":
			return "checks passed";
		case "failed":
			return "checks failed";
		case "pending":
			return "checks pending";
		case "not-run":
			return "checks not run";
	}
}

function computeSafeToStop(delivery: HomeDeliveryRecord): boolean {
	if (delivery.phase !== "confirmed") return false;
	if (delivery.receipt.state !== "confirmed") return false;
	if (delivery.sealDigest === null || delivery.settlementDigest === null) return false;
	if (delivery.rootDigest === null || delivery.receipt.root !== delivery.rootDigest) return false;
	if (delivery.work.state === "awaiting") return false;
	if (delivery.work.unaccountedWork === true) return false;
	if ((delivery.work.unreturnedCount ?? 0) > 0) return false;
	// Writable jobs with a frozen work-return policy must positively prove zero unaccounted/unreturned work.
	if (
		delivery.work.policyRef !== null &&
		(delivery.work.unaccountedWork !== false || delivery.work.unreturnedCount !== 0)
	) {
		return false;
	}
	return true;
}

function formatRemainingLabel(
	remainingMs: number | null,
	remainingObservedAtMs: number | null,
	fresh: boolean,
): string {
	if (remainingMs === null) return "remaining time unknown";
	const formatted = formatDurationShort(remainingMs);
	if (fresh) return `${formatted} left`;
	if (remainingObservedAtMs !== null) return `last known ${formatted} left`;
	return `last known ${formatted} left`;
}

function defaultReasonAndNextStep(
	delivery: HomeDeliveryRecord,
	kind: HomeDeliveryStatusKind,
	safeToStop: boolean,
	nextRetryMs: number | null,
): { reason: string; nextStep: string } {
	const reasonCode = delivery.status.reasonCode;
	switch (kind) {
		case "running":
			return {
				reason: "remote worker is admitted and running on the pinned host",
				nextStep: "wait for completion or cancel via the active run control",
			};
		case "reconnecting": {
			const retryNote =
				nextRetryMs !== null && nextRetryMs >= 0
					? `next reconnect attempt in ${formatDurationShort(nextRetryMs)}`
					: "retrying connection to pinned host without relaunching the worker";
			return {
				reason:
					delivery.phase === "receipt-pending"
						? "local result is sealed; waiting for authenticated receipt confirmation from pinned host"
						: "SSH transport link dropped; remote worker spool remains retained",
				nextStep: retryNote,
			};
		}
		case "worker-only":
			return {
				reason: "remote worker finished, but verified local home custody is not yet complete",
				nextStep: `reconnect to pinned host '${delivery.host.id}' (${delivery.host.address}) before retention expires`,
			};
		case "received": {
			if (safeToStop) {
				return {
					reason: "result and work are verified, sealed locally, and confirmed deleted from remote spool",
					nextStep: "review local run record and returned files; no further action needed on the remote host for this job",
				};
			}
			if (delivery.work.unaccountedWork === true || (delivery.work.unreturnedCount ?? 0) > 0) {
				return {
					reason: `local result received, but ${delivery.work.unreturnedCount ?? "some"} unreturned or unaccounted file(s) remain on the remote checkout`,
					nextStep: `inspect retained remote checkout on '${delivery.host.id}' before stopping the host`,
				};
			}
			if (delivery.receipt.state !== "confirmed") {
				return {
					reason: "verified result received locally; remote spool receipt confirmation is still pending",
					nextStep: `keep pinned host '${delivery.host.id}' reachable until receipt confirmation completes`,
				};
			}
			return {
				reason: "verified result received locally",
				nextStep: "finish local grading, sealing, and verification",
			};
		}
		case "expired-incomplete": {
			if (delivery.phase === "conflict" || reasonCode === "conflict") {
				return {
					reason: "delivery conflict detected; automatic deletion and merge are frozen",
					nextStep: `inspect local stage and retained remote checkout on '${delivery.host.id}' for manual review`,
				};
			}
			if (delivery.phase === "expired" || reasonCode === "ttl_elapsed") {
				return {
					reason: "remote delivery retention expired before home custody completed",
					nextStep: `inspect any retained remote checkout on '${delivery.host.id}' or start a new run`,
				};
			}
			if (reasonCode === "boot_changed" || reasonCode === "clock_unavailable" || reasonCode === "clock_rollback") {
				return {
					reason: "worker rebooted or age unavailable",
					nextStep: `inspect any retained remote checkout on '${delivery.host.id}' or start a new run`,
				};
			}
			return {
				reason: reasonCode ?? "delivery is incomplete and could not be verified",
				nextStep: `reconnect pinned host '${delivery.host.id}' or inspect retained remote checkout for manual review`,
			};
		}
	}
}

function deriveStatusKind(delivery: HomeDeliveryRecord): HomeDeliveryStatusKind {
	switch (delivery.phase) {
		case "prepared":
		case "admitting":
		case "live":
			return "running";
		case "reconnecting":
			return delivery.status.kind === "worker-only" ? "worker-only" : "reconnecting";
		case "staged":
		case "verified":
		case "grading":
		case "settled":
		case "sealed":
		case "confirmed":
			return "received";
		case "receipt-pending":
			return delivery.sealDigest !== null ? "received" : "reconnecting";
		case "expired":
		case "incomplete":
		case "conflict":
			return "expired-incomplete";
	}
}

/**
 * Pure projection of a `HomeDeliveryRecord` into structured operator status
 * and exact issue-#41 user-facing labels.
 */
export function projectDeliveryStatus(
	delivery: HomeDeliveryRecord,
	opts?: DeliveryStatusProjectionOptions,
): DeliveryStatusProjection {
	const safeToStop = computeSafeToStop(delivery);
	const kind = deriveStatusKind(delivery);
	const remainingMs = delivery.status.remainingMs;
	const remainingFresh = opts?.remainingFresh === true;
	const remainingLabel = formatRemainingLabel(remainingMs, delivery.status.remainingObservedAtMs, remainingFresh);
	const nextRetryMs = opts?.nextRetryMs ?? null;
	const { reason, nextStep } = defaultReasonAndNextStep(delivery, kind, safeToStop, nextRetryMs);

	let label: string;
	switch (kind) {
		case "running":
			label = "Running";
			break;
		case "reconnecting":
			label = "Reconnecting";
			break;
		case "worker-only":
			label = `Only on worker · ${remainingLabel}`;
			break;
		case "received":
			label = `Received · ${checksSuffix(delivery.status.checks)}`;
			break;
		case "expired-incomplete":
			label = "Expired / incomplete";
			break;
	}

	const pendingReceiptTag = kind === "received" && delivery.receipt.state !== "confirmed" ? " (receipt pending)" : "";
	const headline = kind === "expired-incomplete" ? `${label} — ${reason}` : `${label}${pendingReceiptTag}`;

	const deletionStatus =
		delivery.receipt.state === "confirmed"
			? `remote spool deletion confirmed${delivery.receipt.confirmedAtMs !== null ? ` at ${new Date(delivery.receipt.confirmedAtMs).toISOString()}` : ""}`
			: delivery.phase === "expired"
				? "remote spool expired"
				: `remote spool retained (${remainingLabel})`;

	const otherJobsOnHost: ReadonlyArray<string> | "unknown" =
		opts?.otherActiveJobsOnHost === undefined || opts.otherActiveJobsOnHost === null
			? "unknown"
			: [...opts.otherActiveJobsOnHost];

	return {
		kind,
		label,
		headline,
		reason,
		nextStep,
		safeToStop,
		safeToStopNotice: safeToStop ? SAFE_TO_STOP_NOTICE : null,
		details: {
			hostId: delivery.host.id,
			hostAddress: delivery.host.address,
			remoteLocation: `runs/remote-${delivery.runId}`,
			localRunLocation: `runs/${delivery.runId}`,
			receivedBytes: delivery.status.receivedBytes,
			expectedBytes: delivery.status.expectedBytes,
			remainingMs,
			remainingLabel,
			checks: delivery.status.checks,
			receiptState: delivery.receipt.state,
			deletionStatus,
			unreturnedCount: delivery.work.unreturnedCount,
			unaccountedWork: delivery.work.unaccountedWork,
			otherJobsOnHost,
			diskChargesCaveat: safeToStop ? DISK_CHARGES_CAVEAT : null,
		},
	};
}

/** Update the embedded `HomeDeliveryRecord.status` snapshot strictly from the pure projection. */
export function syncDeliveryStatusSnapshot(
	delivery: HomeDeliveryRecord,
	opts?: DeliveryStatusProjectionOptions & {
		reasonCode?: string | null;
		receivedBytes?: number;
		expectedBytes?: number | null;
		remainingMs?: number | null;
		remainingObservedAtMs?: number | null;
		checks?: HomeDeliveryChecksState;
		nextStepOverride?: string;
	},
): { snapshot: HomeDeliveryStatusSnapshot; projection: DeliveryStatusProjection } {
	const candidate: HomeDeliveryRecord = {
		...delivery,
		status: {
			...delivery.status,
			...(opts?.reasonCode !== undefined ? { reasonCode: opts.reasonCode } : {}),
			...(opts?.receivedBytes !== undefined ? { receivedBytes: opts.receivedBytes } : {}),
			...(opts?.expectedBytes !== undefined ? { expectedBytes: opts.expectedBytes } : {}),
			...(opts?.remainingMs !== undefined ? { remainingMs: opts.remainingMs } : {}),
			...(opts?.remainingObservedAtMs !== undefined ? { remainingObservedAtMs: opts.remainingObservedAtMs } : {}),
			...(opts?.checks !== undefined ? { checks: opts.checks } : {}),
			...(opts?.nextStepOverride !== undefined ? { nextStep: opts.nextStepOverride } : {}),
		},
	};
	const projection = projectDeliveryStatus(candidate, opts);
	const snapshot: HomeDeliveryStatusSnapshot = {
		kind: projection.kind,
		reasonCode: candidate.status.reasonCode,
		nextStep: opts?.nextStepOverride ?? projection.nextStep,
		receivedBytes: candidate.status.receivedBytes,
		expectedBytes: candidate.status.expectedBytes,
		remainingMs: candidate.status.remainingMs,
		remainingObservedAtMs: candidate.status.remainingObservedAtMs,
		checks: candidate.status.checks,
		safeToStop: projection.safeToStop,
	};
	return { snapshot, projection };
}
