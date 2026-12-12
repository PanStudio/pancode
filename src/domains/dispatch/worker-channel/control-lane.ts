// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The worker's control lane on the orchestrator side. Control frames ride
 * stderr; the announce is verified here, and every other frame kind is
 * honoured only from an admitted identity.
 */

import { isFlowRestrictionSet } from "../../../core/flow-restrictions.js";
import {
	LEDGER_ENTRY_MAX_BYTES,
	LEDGER_POSTS_PER_ATTEMPT,
	type LedgerRefusalCode,
	parseLedgerProposal,
} from "../../../lib/worker-wire/agentives.js";
import {
	LEDGER_REFUSAL_REASON_MAX_CHARS,
	parseControlFrame,
	type WorkerAdmitFrame,
} from "../../../lib/worker-wire/protocol.js";
import { verifyWorkerAttestation } from "../worker-protocol.js";
import type { AttestationGate } from "./attestation.js";
import type { LedgerPager } from "./ledger-pager.js";
import type { WorkerChannelScope } from "./scope.js";
import type { StdinLane } from "./stdin-lane.js";

interface ControlLane {
	handleControlLine(line: string): void;
}

type ControlLaneScope = Pick<
	WorkerChannelScope,
	| "opts"
	| "approved"
	| "announceAccepted"
	| "announceFailed"
	| "attestation"
	| "appendStderr"
	| "stampHeartbeat"
	| "forceOwnedKill"
>;

export function createControlLane(
	scope: ControlLaneScope,
	gate: Pick<AttestationGate, "failAttestation" | "clearAnnounceDeadline" | "releaseHeldFrames">,
	send: StdinLane["send"],
	ledger: LedgerPager | null,
	sampleAdmitNow?: () => number,
): ControlLane {
	const { opts, approved, appendStderr, stampHeartbeat, forceOwnedKill } = scope;
	const { failAttestation, clearAnnounceDeadline, releaseHeldFrames } = gate;
	let proposals = 0;

	/**
	 * Answer one proposal. The budget, the kernel's proposal shape and the
	 * entry bound are enforced here, so the host's admission sees only a
	 * well-formed proposal; everything else is the admission's to decide.
	 */
	function propose(
		pager: LedgerPager,
		frame: Extract<ReturnType<typeof parseControlFrame>, { ok: true }>["value"],
	): void {
		if (frame.kind !== "ledger_propose") return;
		const { p, flow } = frame;
		const answer = (outcome: { id: string } | { refusal: LedgerRefusalCode; reason?: string }): void => {
			if ("id" in outcome) {
				pager.ack({ p, id: outcome.id });
				return;
			}
			const reason = outcome.reason?.slice(0, LEDGER_REFUSAL_REASON_MAX_CHARS);
			pager.ack({ p, refusal: outcome.refusal, ...(reason ? { reason } : {}) });
		};
		proposals += 1;
		if (proposals > LEDGER_POSTS_PER_ATTEMPT) {
			answer({ refusal: "budget", reason: `this attempt has used its ${LEDGER_POSTS_PER_ATTEMPT} proposals` });
			return;
		}
		const parsed = parseLedgerProposal(frame.proposal);
		if (!parsed.ok) {
			answer({ refusal: "invalid", reason: parsed.reason });
			return;
		}
		if (flow !== undefined && !isFlowRestrictionSet(flow)) {
			answer({ refusal: "invalid", reason: "the carried flow restrictions are not a valid set" });
			return;
		}
		if (Buffer.byteLength(JSON.stringify(parsed.value), "utf8") > LEDGER_ENTRY_MAX_BYTES) {
			answer({ refusal: "invalid", reason: `the entry exceeds ${LEDGER_ENTRY_MAX_BYTES} bytes` });
			return;
		}
		const append = opts?.onLedgerPropose;
		if (append === undefined) {
			answer({ refusal: "closed", reason: "this attempt has no ledger" });
			return;
		}
		let pending: ReturnType<typeof append>;
		try {
			pending = append(parsed.value, flow === undefined ? undefined : structuredClone(flow));
		} catch {
			answer({ refusal: "unavailable", reason: "the host could not admit the entry" });
			return;
		}
		pending.then(answer, () => answer({ refusal: "unavailable", reason: "the host could not admit the entry" }));
	}

	function handleControlLine(line: string): void {
		const frame = parseControlFrame(line);
		if (!frame.ok) {
			appendStderr(`[worker] rejected control frame: ${frame.reason}\n`);
			if (!scope.announceAccepted) failAttestation(`Invalid worker attestation: ${frame.reason}`);
			return;
		}
		stampHeartbeat();
		opts?.onFrame?.(frame.value.kind === "heartbeat" ? "heartbeat" : "control");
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
			const admitNow = sampleAdmitNow?.();
			const admit: WorkerAdmitFrame = {
				type: "admit",
				specDigest: approved.specDigest,
				...(admitNow !== undefined ? { now: admitNow } : {}),
			};
			if (!send(admit)) {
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
