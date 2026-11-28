// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The worker's control lane on the orchestrator side. Control frames ride
 * stderr; the announce is verified here, and every other frame kind is
 * honoured only from an admitted identity.
 */

import { parseControlFrame, type WorkerAdmitFrame } from "../../../lib/worker-wire/protocol.js";
import { verifyWorkerAttestation } from "../worker-protocol.js";
import type { AttestationGate } from "./attestation.js";
import type { WorkerChannelScope } from "./scope.js";
import type { StdinLane } from "./stdin-lane.js";

export interface ControlLane {
	handleControlLine(line: string): void;
}

export function createControlLane(
	scope: WorkerChannelScope,
	gate: AttestationGate,
	send: StdinLane["send"],
): ControlLane {
	const { opts, approved, appendStderr, stampHeartbeat, forceOwnedKill } = scope;
	const { failAttestation, clearAnnounceDeadline, releaseHeldFrames } = gate;

	function handleControlLine(line: string): void {
		const frame = parseControlFrame(line);
		if (!frame.ok) {
			appendStderr(`[worker] rejected control frame: ${frame.reason}\n`);
			if (!scope.announceAccepted) failAttestation(`Invalid worker attestation: ${frame.reason}`);
			return;
		}
		stampHeartbeat();
		if (frame.value.kind === "announce") {
			if (scope.announceAccepted || scope.announceFailed) return;
			const verdict = verifyWorkerAttestation(frame.value.attestation, approved);
			if (!verdict.ok) {
				failAttestation(`Worker attestation rejected: ${verdict.reason}`);
				return;
			}
			scope.announceAccepted = true;
			clearAnnounceDeadline();
			scope.attestation = frame.value.attestation;
			opts?.onAnnounce?.(frame.value.attestation);
			// The worker holds its model run until this frame names the digest it
			// attested. A worker the admit cannot reach would only wait out its own
			// bound, so it is stopped here instead of holding its slot.
			if (!send({ type: "admit", specDigest: approved.specDigest } satisfies WorkerAdmitFrame)) {
				forceOwnedKill();
				return;
			}
			releaseHeldFrames();
			return;
		}
		if (frame.value.kind === "ledger_post") {
			if (!scope.announceAccepted) {
				// Attribution requires an admitted identity, so a post that arrives
				// before the announce is accepted is dropped rather than queued.
				appendStderr("[worker] dropped a ledger post that arrived before attestation was accepted\n");
				return;
			}
			opts?.onLedgerPost?.(frame.value.body, frame.value.flowRestrictions);
			return;
		}
		if (frame.value.kind === "model_loaded") {
			if (!scope.announceAccepted) {
				appendStderr("[worker] dropped a model load report that arrived before attestation was accepted\n");
				return;
			}
			opts?.onModelLoaded?.(frame.value.load);
			return;
		}
		if (frame.value.kind === "grant_request") {
			if (!scope.announceAccepted) {
				appendStderr("[worker] dropped a grant request that arrived before attestation was accepted\n");
				return;
			}
			opts?.onGrantRequest?.(frame.value.request);
			return;
		}
		opts?.onControl?.({ kind: frame.value.kind });
	}

	return { handleControlLine };
}
