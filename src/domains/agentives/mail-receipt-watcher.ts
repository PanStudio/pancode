// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Background receipt watcher and boot reconciliation for pending and routed cross-session mail.
 *
 * Reads durable receipts without requiring a surviving route, snapshots per-pair outboxes before
 * reading receipts so concurrent settlement cannot hide an answer, retries persistence failures,
 * and delivers one non-interrupting host notice for late refusals or unconfirmed delivery.
 */
import { randomUUID } from "node:crypto";
import { UNTRUSTED_CONTENT_BANNER } from "../../core/untrusted-content.js";
import { addressedSession, type SessionAddress } from "../../lib/mailbox/envelope.js";
import {
	awaitReceipt,
	listOutboxPairs,
	mailRoute,
	RETURN_ROUTE_HOST_ID,
	readReceipt,
	routedOutboxForPair,
	sweepMailRoutes,
	UNCONFIRMED_DELIVERY_REASON,
} from "../../lib/mailbox/store.js";
import type { MailDelivery } from "./mail-host.js";
import type { MailLine } from "./mail-lines.js";
import { displayAddress } from "./mail-remote.js";

const SWEEP_INTERVAL_MS = 30_000;

/** Quote untrusted text onto one JSON line and escape `</` so it cannot close `<mail-notice>`. */
function quoted(text: string): string {
	return JSON.stringify(text).replaceAll("</", "<\\/");
}

/** Build one non-interrupting host notice for a late refusal or unconfirmed delivery. */
export function renderLateRefusalNotice(input: {
	envelopeId: string;
	to: SessionAddress;
	hostId?: string;
	taskId?: string;
	reason: string;
}): MailDelivery {
	const recipient = displayAddress(input.to, input.hostId);
	const taskPart = input.taskId !== undefined ? ` (task ${input.taskId})` : "";
	const boundedReason = input.reason.slice(0, 400);
	const text = [
		`[PanCode mail host] Late refusal for mail ${input.envelopeId} to ${recipient}${taskPart}.`,
		UNTRUSTED_CONTENT_BANNER,
		"<mail-notice>",
		`mail: ${input.envelopeId}`,
		`to: ${recipient}`,
		...(input.taskId !== undefined ? [`task: ${input.taskId}`] : []),
		"status: refused",
		`reason: ${quoted(boundedReason)}`,
		"</mail-notice>",
	].join("\n");
	return {
		id: randomUUID(),
		text,
		origin: "mail host",
		urgent: false,
	};
}

export interface ReceiptWatcherDeps {
	sessionId: string;
	mailRoot: string;
	pollMs: number;
	isClosed(): boolean;
	/** Persist terminal acceptance in the sender's ledger (serial + flush); throw on failure to retry. */
	onAccepted(envelopeId: string): Promise<void>;
	/**
	 * Persist terminal refusal in the sender's ledger (serial + flush), forward failure to waiting
	 * dependants (including same-holder dependants), and emit one non-interrupting host notice.
	 * Throw on persistence failure so the watcher retries on its next poll.
	 */
	onLateRefusal(envelopeId: string, reason: string, hostId?: string): Promise<void>;
	/** Best-effort lookup of the registered remote host id for display on late refusal notices. */
	hostIdFor(envelopeId: string, to: SessionAddress): string | undefined;
}

export interface ReceiptWatcher {
	/** Poll one in-flight envelope's receipt in the background until it settles or the host closes. */
	watch(receiverId: string, envelopeId: string, hostId?: string): void;
	/** Reconcile all pinned routed `out` envelopes and active outboxes at boot without requiring a surviving route. */
	reconcileAtBoot(lines: readonly MailLine[]): Promise<void>;
	/** Cancel every pending receipt poll timer. */
	cancel(): void;
}

export function createReceiptWatcher(deps: ReceiptWatcherDeps): ReceiptWatcher {
	const timers = new Map<string, NodeJS.Timeout>();
	const active = new Set<string>();
	let lastSweepMs = 0;

	const maybeSweep = (): void => {
		const now = Date.now();
		if (now - lastSweepMs < SWEEP_INTERVAL_MS) return;
		lastSweepMs = now;
		try {
			sweepMailRoutes(deps.mailRoot);
		} catch {
			// Best-effort sweep; retried on the next interval.
		}
	};

	const cancel = (): void => {
		for (const timer of timers.values()) clearTimeout(timer);
		timers.clear();
		active.clear();
	};

	const watch = (receiverId: string, envelopeId: string, hostId?: string): void => {
		if (deps.isClosed() || timers.has(envelopeId) || active.has(envelopeId)) return;
		const schedule = (): void => {
			if (deps.isClosed() || timers.has(envelopeId)) return;
			const timer = setTimeout(poll, deps.pollMs);
			timer.unref();
			timers.set(envelopeId, timer);
		};
		const poll = (): void => {
			timers.delete(envelopeId);
			if (deps.isClosed()) return;
			active.add(envelopeId);
			maybeSweep();
			void awaitReceipt(receiverId, envelopeId, 0, deps.mailRoot, deps.sessionId)
				.then(async (receipt) => {
					if (deps.isClosed()) return;
					if (receipt === null) {
						schedule();
						return;
					}
					if (receipt.status === "accepted") {
						await deps.onAccepted(envelopeId);
						return;
					}
					await deps.onLateRefusal(envelopeId, receipt.reason ?? "refused", hostId);
				})
				.catch(() => {
					// Transient read or ledger flush failure; retry while the host remains open.
					if (!deps.isClosed()) schedule();
				})
				.finally(() => {
					active.delete(envelopeId);
				});
		};
		schedule();
	};

	const reconcileAtBoot = async (lines: readonly MailLine[]): Promise<void> => {
		if (deps.isClosed()) return;
		try {
			sweepMailRoutes(deps.mailRoot);
			lastSweepMs = Date.now();
		} catch {
			// Best-effort sweep before reconciling.
		}

		const settledIds = new Set<string>();
		for (const line of lines) {
			if (line.rec.kind === "accepted" || line.rec.kind === "refused") settledIds.add(line.rec.id);
		}

		// Snapshot every outbox pair belonging to this sender BEFORE reading receipts so concurrent
		// settlement cannot hide a receipt between scanning outboxes and reading receipts.
		const outboxByPeerSide = new Map<string, Set<string>>();
		for (const pair of listOutboxPairs(deps.mailRoot)) {
			if (pair.localId !== deps.sessionId) continue;
			for (const side of ["lead", "return"] as const) {
				const ids = new Set(routedOutboxForPair(pair.peerId, deps.sessionId, deps.mailRoot, side).map((item) => item.id));
				if (ids.size > 0) outboxByPeerSide.set(`${pair.peerId}\n${side}`, ids);
			}
		}

		const seenOut = new Set<string>();
		const toWatch: Array<{ peerId: string; id: string; hostId?: string }> = [];

		for (const line of lines) {
			if (deps.isClosed()) return;
			if (line.rec.kind !== "out") continue;
			const { id, to } = line.rec.env;
			if (settledIds.has(id) || seenOut.has(id)) continue;
			seenOut.add(id);

			const peerId = addressedSession(to);
			const isPinnedRouted = line.rec.via !== undefined;
			const pinnedSide =
				line.rec.via === undefined ? undefined : line.rec.via.hostId === RETURN_ROUTE_HOST_ID ? "return" : "lead";
			const inOutbox =
				pinnedSide !== undefined
					? outboxByPeerSide.get(`${peerId}\n${pinnedSide}`)?.has(id) === true
					: outboxByPeerSide.get(`${peerId}\nlead`)?.has(id) === true ||
						outboxByPeerSide.get(`${peerId}\nreturn`)?.has(id) === true;
			const hasRoute =
				isPinnedRouted ||
				inOutbox ||
				mailRoute(peerId, deps.sessionId, deps.mailRoot, "lead") !== null ||
				mailRoute(peerId, deps.sessionId, deps.mailRoot, "return") !== null;
			if (!hasRoute) continue;

			const hostId =
				line.rec.via !== undefined && line.rec.via.hostId !== RETURN_ROUTE_HOST_ID
					? line.rec.via.hostId
					: deps.hostIdFor(id, to);

			// Read receipts WITHOUT requiring a surviving route.
			const receipt = readReceipt(peerId, id, deps.mailRoot);
			if (receipt !== null) {
				try {
					if (receipt.status === "accepted") {
						await deps.onAccepted(id);
					} else {
						await deps.onLateRefusal(id, receipt.reason ?? "refused", hostId);
					}
				} catch {
					toWatch.push({ peerId, id, ...(hostId !== undefined ? { hostId } : {}) });
				}
				continue;
			}

			if (inOutbox) {
				toWatch.push({ peerId, id, ...(hostId !== undefined ? { hostId } : {}) });
				continue;
			}

			if (isPinnedRouted) {
				// A pinned routed `out` with neither an outbox file nor a durable receipt nor a ledger decision
				// is reconciled once as unconfirmed — never automatically re-sent from redacted ledger text.
				try {
					await deps.onLateRefusal(id, UNCONFIRMED_DELIVERY_REASON, hostId);
				} catch {
					toWatch.push({ peerId, id, ...(hostId !== undefined ? { hostId } : {}) });
				}
			}
		}

		for (const item of toWatch) {
			if (!deps.isClosed()) watch(item.peerId, item.id, item.hostId);
		}
	};

	return { watch, reconcileAtBoot, cancel };
}
