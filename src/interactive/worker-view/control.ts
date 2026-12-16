// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Owner-authenticated steer and cancel client for the PanTerm worker view (#69).
 */

import { randomBytes } from "node:crypto";
import { type OwnerIdentity, ownerIdentity, ownerState } from "../../core/process-identity.js";
import {
	readAndRemoveWorkerControlReceipt,
	unlinkOrphanedWorkerControlRequest,
	WORKER_CONTROL_TIMEOUT_MS,
	type WorkerControlReceipt,
	writeWorkerControlRequest,
} from "../../domains/dispatch/index.js";
import type { ViewOwner } from "../../lib/panterm/view-owner.js";

const RECEIPT_POLL_MS = 100;

type WorkerControlActionInput =
	| {
			readonly sessionId: string;
			readonly owner: ViewOwner;
			readonly token: string;
			readonly runId: string;
			readonly action: "cancel";
	  }
	| {
			readonly sessionId: string;
			readonly owner: ViewOwner;
			readonly token: string;
			readonly runId: string;
			readonly action: "steer";
			readonly text: string;
	  };

type WorkerControlOutcome =
	| { readonly kind: "receipt"; readonly receipt: WorkerControlReceipt }
	| { readonly kind: "owner_gone" }
	| { readonly kind: "timeout" }
	| { readonly kind: "error"; readonly message: string };

function toOwnerIdentity(viewOwner: ViewOwner): OwnerIdentity {
	const self = ownerIdentity();
	return {
		host: viewOwner.host,
		...(self.env !== undefined ? { env: self.env } : {}),
		pid: viewOwner.pid,
		birthToken: viewOwner.birth,
		pidNs: self.pidNs,
		bootId: self.bootId,
	};
}

/**
 * Send one authenticated cancel or steer request to the owning session's worker-control mailbox
 * and wait for its receipt, owner exit, or timeout.
 */
export async function sendWorkerControlAction(input: WorkerControlActionInput): Promise<WorkerControlOutcome> {
	const owner = toOwnerIdentity(input.owner);
	if (ownerState(owner) === "gone") return { kind: "owner_gone" };

	const requestId = randomBytes(16).toString("hex");
	const base = {
		v: 1 as const,
		requestId,
		sessionId: input.sessionId,
		runId: input.runId,
		owner,
		requestedAt: new Date().toISOString(),
	};
	const request =
		input.action === "cancel"
			? { ...base, action: "cancel" as const }
			: { ...base, action: "steer" as const, text: input.text };

	let requestPath: string;
	try {
		requestPath = writeWorkerControlRequest(request, input.token);
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}

	const deadline = Date.now() + WORKER_CONTROL_TIMEOUT_MS;
	for (;;) {
		const receipt = readAndRemoveWorkerControlReceipt(input.sessionId, requestId);
		if (receipt !== null) return { kind: "receipt", receipt };
		if (ownerState(owner) === "gone") {
			unlinkOrphanedWorkerControlRequest(requestPath);
			return { kind: "owner_gone" };
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			unlinkOrphanedWorkerControlRequest(requestPath);
			return { kind: "timeout" };
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, Math.min(RECEIPT_POLL_MS, remaining));
			timer.unref?.();
		});
	}
}

/** Honest one-line footer message describing a control action outcome. */
export function workerControlOutcomeNote(action: "cancel" | "steer", outcome: WorkerControlOutcome): string {
	switch (outcome.kind) {
		case "owner_gone":
			return "Owning session is no longer running";
		case "timeout":
			return "No response from owning session";
		case "error":
			return outcome.message;
		case "receipt":
			if (outcome.receipt.status === "accepted") {
				return action === "cancel" ? "Cancel sent" : "Steer sent";
			}
			if (outcome.receipt.status === "too_late") {
				return "Run already finished";
			}
			return outcome.receipt.reason ?? "Request rejected";
	}
}
