// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The attestation gate of one worker channel. Nothing a worker emits reaches
 * a consumer before its announce proves the approved route identity: early
 * bulk frames wait in a quarantine, and a peer that never attests, attests
 * wrongly or floods the quarantine is stopped.
 */

import { WORKER_ANNOUNCE_DEADLINE_MS } from "../../../lib/worker-wire/protocol.js";
import {
	type BoundedEventQueue,
	createBoundedEventQueue,
	WORKER_QUARANTINE_MAX_BYTES,
	WORKER_QUARANTINE_MAX_FRAMES,
} from "../worker-protocol.js";
import type { BulkLane } from "./bulk-lane.js";
import type { WorkerChannelScope } from "./scope.js";

/**
 * How long bulk output may precede the announce. The two lanes are separate
 * pipes with no ordering guarantee, so a frame arriving first proves nothing;
 * this bounds how long that benefit of the doubt lasts.
 */
const DEFAULT_ATTESTATION_GRACE_MS = 2000;

export interface AttestationGate {
	readonly preAnnounce: BoundedEventQueue;
	clearAnnounceDeadline(): void;
	clearTimers(): void;
	startAnnounceDeadline(timeoutMessage?: string): void;
	failAttestation(message: string): void;
	releaseHeldFrames(): void;
	startAttestationGrace(): void;
}

export type AttestationGateScope = Pick<
	WorkerChannelScope,
	"opts" | "announceAccepted" | "announceFailed" | "appendStderr" | "forceOwnedKill"
>;

export function createAttestationGate(scope: AttestationGateScope, push: BulkLane["push"]): AttestationGate {
	const { opts, appendStderr, forceOwnedKill } = scope;
	const attestationGraceMs = opts?.attestationGraceMs ?? DEFAULT_ATTESTATION_GRACE_MS;
	const announceDeadlineMs = opts?.announceDeadlineMs ?? WORKER_ANNOUNCE_DEADLINE_MS;

	let announceDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
	let attestationGraceTimer: ReturnType<typeof setTimeout> | null = null;

	function clearAnnounceDeadline(): void {
		if (announceDeadlineTimer === null) return;
		clearTimeout(announceDeadlineTimer);
		announceDeadlineTimer = null;
	}

	function clearAttestationGrace(): void {
		if (attestationGraceTimer === null) return;
		clearTimeout(attestationGraceTimer);
		attestationGraceTimer = null;
	}

	function clearTimers(): void {
		clearAnnounceDeadline();
		clearAttestationGrace();
	}

	/**
	 * A worker produces no bulk output until it is admitted, so the
	 * bulk-triggered grace below never starts for one that heartbeats but never
	 * announces. This bound starts with the spec write, which for a held worker
	 * is adoption rather than spawn.
	 */
	function startAnnounceDeadline(timeoutMessage?: string): void {
		const forced = timeoutMessage !== undefined;
		if (announceDeadlineTimer !== null || (!forced && scope.announceAccepted) || scope.announceFailed) return;
		announceDeadlineTimer = setTimeout(() => {
			announceDeadlineTimer = null;
			if ((!forced && scope.announceAccepted) || scope.announceFailed) return;
			failAttestation(
				timeoutMessage ??
					`Missing worker attestation: the peer did not announce its route identity within ${announceDeadlineMs} ms of receiving its spec`,
			);
		}, announceDeadlineMs);
		announceDeadlineTimer.unref?.();
	}

	function failAttestation(message: string): void {
		if (scope.announceFailed) return;
		scope.announceFailed = true;
		clearTimers();
		// Held unattested frames are never released, so nothing keeps them.
		preAnnounce.clear();
		appendStderr(`[worker] ${message}\n`);
		// A peer that did not prove the approved route identity must not execute.
		// Terminate the whole group authoritatively rather than offering a
		// catchable grace signal.
		forceOwnedKill();
	}

	/**
	 * Bulk frames that arrived before the announce verdict. stdout and stderr are
	 * separate pipes with no ordering guarantee between them, so an early bulk
	 * frame is not evidence of a missing attestation. Frames are held in a
	 * quarantine that drops nothing and released only once the attestation
	 * verifies; a peer that floods past its bound, fails or never attests is
	 * stopped and its held frames discarded, so no unattested output ever
	 * reaches a consumer.
	 */
	const preAnnounce = createBoundedEventQueue(WORKER_QUARANTINE_MAX_FRAMES, {
		softFrames: Number.POSITIVE_INFINITY,
		softBytes: Number.POSITIVE_INFINITY,
		hardFrames: WORKER_QUARANTINE_MAX_FRAMES,
		hardBytes: WORKER_QUARANTINE_MAX_BYTES,
	});

	function releaseHeldFrames(): void {
		clearAttestationGrace();
		for (let held = preAnnounce.take(); held !== undefined; held = preAnnounce.take()) push(held.value, held.bytes);
	}

	/**
	 * Bulk output means the peer is alive and past its announce point, so the
	 * announce is already in flight on the other pipe. This bounds how long the
	 * orchestrator waits for it before treating the peer as unattested.
	 */
	function startAttestationGrace(): void {
		if (attestationGraceTimer !== null || scope.announceAccepted || scope.announceFailed) return;
		attestationGraceTimer = setTimeout(() => {
			attestationGraceTimer = null;
			if (scope.announceAccepted || scope.announceFailed) return;
			failAttestation("Missing worker attestation: the peer produced output without announcing its route identity");
		}, attestationGraceMs);
		attestationGraceTimer.unref?.();
	}

	return {
		preAnnounce,
		clearAnnounceDeadline,
		clearTimers,
		startAnnounceDeadline,
		failAttestation,
		releaseHeldFrames,
		startAttestationGrace,
	};
}
