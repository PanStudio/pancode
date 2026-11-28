// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The worker's control lane on the orchestrator side. Control frames ride
 * stderr; the announce is verified here, and every other frame kind is
 * honoured only from an admitted identity.
 */

import {
	LEDGER_PROPOSAL_BODY_MAX_BYTES,
	LEDGER_PROPOSALS_PER_ATTEMPT,
	type LedgerRefusal,
	parseControlFrame,
	type WorkerAdmitFrame,
} from "../../../lib/worker-wire/protocol.js";
import { verifyWorkerAttestation } from "../worker-protocol.js";
import type { AttestationGate } from "./attestation.js";
import type { LedgerPager } from "./ledger-pager.js";
import type { WorkerChannelScope } from "./scope.js";
import type { StdinLane } from "./stdin-lane.js";

export interface ControlLane {
	handleControlLine(line: string): void;
}

export function createControlLane(
	scope: WorkerChannelScope,
	gate: AttestationGate,
	send: StdinLane["send"],
	ledger: LedgerPager | null,
): ControlLane {
	const { opts, approved, appendStderr, stampHeartbeat, forceOwnedKill } = scope;
	const { failAttestation, clearAnnounceDeadline, releaseHeldFrames } = gate;
	let proposals = 0;

	/** Answer one proposal: the budget and the body bound are enforced here, the rest by the append. */
	function propose(
		pager: LedgerPager,
		frame: Extract<ReturnType<typeof parseControlFrame>, { ok: true }>["value"],
	): void {
		if (frame.kind !== "ledger_propose") return;
		const { p, body, flow } = frame;
		const answer = (outcome: { id: string } | { refusal: LedgerRefusal }): void => {
			pager.ack("id" in outcome ? { p, id: outcome.id } : { p, refusal: outcome.refusal });
		};
		proposals += 1;
		if (proposals > LEDGER_PROPOSALS_PER_ATTEMPT) {
			answer({ refusal: "post-budget" });
			return;
		}
		if (Buffer.byteLength(JSON.stringify(body), "utf8") > LEDGER_PROPOSAL_BODY_MAX_BYTES) {
			answer({ refusal: "too-large" });
			return;
		}
		const append = opts?.onLedgerPropose;
		if (append === undefined) {
			answer({ refusal: "ledger-closed" });
			return;
		}
		let pending: ReturnType<typeof append>;
		try {
			pending = append(body, flow);
		} catch {
			answer({ refusal: "append-failed" });
			return;
		}
		pending.then(answer, () => answer({ refusal: "append-failed" }));
	}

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
			ledger?.pump();
			return;
		}
		if (frame.value.kind === "ledger_propose" || frame.value.kind === "ledger_cursor") {
			if (!scope.announceAccepted || ledger === null) {
				// Attribution requires an admitted identity and an answer needs a view, so
				// such a frame is dropped rather than queued.
				appendStderr(`[worker] dropped a ${frame.value.kind} frame with no admitted ledger channel\n`);
				return;
			}
			if (frame.value.kind === "ledger_cursor") ledger.confirm(frame.value.cursor);
			else propose(ledger, frame.value);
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
