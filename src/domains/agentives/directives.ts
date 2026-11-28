// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Directives on record (spec 5.3, D3). A steer to a seated member is recorded as a `directive` before its frame is
 * written: target, the steer's sequence, its byte count and content hash, never its text. The worker's
 * acknowledgment for that sequence becomes one `directive.ack`, `applied` or `rejected` with the reason, citing the
 * directive. A frame that could not be written is rejected the same way. Each directive is acknowledged once; a steer
 * belongs to one attempt's process, so a consumed directive is never replayed to a later one.
 *
 * The ledger records, it does not gate: the steer goes out unchanged whatever the ledger says. A refused draft (the
 * collective closed, the seat unknown) skips that directive; a store that fails is reported once and the recorder
 * stops recording.
 */
import { sha256Hex } from "../../core/hash.js";
import type { HostEntryDraft } from "./ledger.js";
import { AgentLedgerError } from "./store.js";

export interface DirectiveRecorder {
	/** Record the steer about to be written to the member's worker. */
	record(sequence: number, text: string): void;
	applied(sequence: number): void;
	rejected(sequence: number, reason: string): void;
}

export interface DirectiveRecorderOptions {
	ledger: { record(draft: HostEntryDraft): { id: string } };
	collective: string;
	member: string;
	/** Called once, with the first store failure; nothing is recorded after it. */
	onFailure?: (error: unknown) => void;
}

const REASON_MAX = 400;

export function createDirectiveRecorder(options: DirectiveRecorderOptions): DirectiveRecorder {
	const { ledger, collective, member } = options;
	const recorded = new Map<number, string>();
	const seen = new Set<number>();
	let degraded = false;
	const append = (draft: Omit<HostEntryDraft, "collective">): string | null => {
		if (degraded) return null;
		try {
			return ledger.record({ collective, ...draft }).id;
		} catch (error) {
			if (error instanceof AgentLedgerError && error.code === "refused") return null;
			degraded = true;
			options.onFailure?.(error);
			return null;
		}
	};
	const ack = (sequence: number, status: "applied" | "rejected", reason?: string): void => {
		const directive = recorded.get(sequence);
		if (directive === undefined) return;
		recorded.delete(sequence);
		const cut = reason?.trim().slice(0, REASON_MAX);
		append({
			body: {
				kind: "directive.ack",
				target: member,
				status,
				...(cut !== undefined && cut.length > 0 ? { reason: cut } : {}),
			},
			refs: [directive],
		});
	};
	return {
		record(sequence, text) {
			if (seen.has(sequence)) return;
			seen.add(sequence);
			const id = append({
				body: {
					kind: "directive",
					target: member,
					sequence,
					bytes: Buffer.byteLength(text, "utf8"),
					hash: sha256Hex(text),
				},
			});
			if (id !== null) recorded.set(sequence, id);
		},
		applied: (sequence) => ack(sequence, "applied"),
		rejected: (sequence, reason) => ack(sequence, "rejected", reason),
	};
}
