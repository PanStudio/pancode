// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MemoryRecord } from "../../domains/memory/index.js";
import {
	approveMemoryRecord,
	canonicalMemoryRepositoryIdentity,
	checkoutWithholding,
	loadMemoryRecordsSync,
	proposeTaskBankPromotion,
	readRecallUseLedger,
	rejectMemoryRecord,
} from "../../domains/memory/index.js";
import { openMemoryOverlay } from "../memory-overlay.js";
import type { OverlayGeneralOpenersDeps } from "./types.js";

export function createMemoryOpener(
	deps: Pick<
		OverlayGeneralOpenersDeps,
		| "openMemoryOverlay"
		| "transitions"
		| "getTaskMemoryStatus"
		| "dataDir"
		| "notify"
		| "stateDir"
		| "getSessionMeta"
		| "tui"
		| "getSettings"
		| "closeOverlay"
		| "sessionFlowRestricted"
		| "requestRender"
	>,
): () => void {
	const openMemoryOverlayFactory = deps.openMemoryOverlay ?? openMemoryOverlay;
	return (): void => {
		if (deps.transitions.state !== "closed" || !deps.getTaskMemoryStatus) return;
		let records: MemoryRecord[] = [];
		let recordsReadAt = performance.now();
		try {
			records = loadMemoryRecordsSync(deps.dataDir);
		} catch (error) {
			deps.notify(
				"warning",
				`memory: durable lessons unavailable: ${error instanceof Error ? error.message : String(error)}`,
				"memory:durable-read",
			);
		}
		let recallUse = readRecallUseLedger(deps.stateDir).records;
		let recallReadAt = performance.now();
		// The check the session load applies, so a lesson the relevance gate dropped before its check still reads as withheld.
		let deliveryRefusal: (record: MemoryRecord) => string | null = () => null;
		try {
			deliveryRefusal = checkoutWithholding(deps.getSessionMeta()?.cwd ?? process.cwd());
		} catch {
			/* Without the checkout's check, the prompt selection's own refusals still show. */
		}
		deps.transitions.state = "memory";
		deps.transitions.handle = openMemoryOverlayFactory(
			deps.tui,
			deps.getTaskMemoryStatus,
			() => {
				// Background retention updates the store while inspection stays open; do one bounded read per refresh.
				if (performance.now() - recordsReadAt >= 1000) {
					recordsReadAt = performance.now();
					try {
						records = loadMemoryRecordsSync(deps.dataDir);
					} catch {
						records = []; /* A failed read must not present stale records as available. */
					}
				}
				return records;
			},
			{
				activeRepository: () => {
					// Before the first turn there is no session record yet, but the folder the
					// session will open in is already known, and lessons for it already apply.
					return canonicalMemoryRepositoryIdentity(deps.getSessionMeta()?.cwd ?? process.cwd());
				},
				activeRuntime: () => {
					const settings = deps.getSettings?.();
					const connectionId = deps.getSessionMeta()?.connection ?? settings?.chat.connection;
					const runtime = settings?.connections.find((connection) => connection.id === connectionId)?.runtime;
					return runtime ? { kind: "runtime", key: runtime } : null;
				},
				activeAgent: () => null,
				recallUse: () => {
					// The observer rewrites the ledger as each turn settles; one bounded read per refresh, as for records.
					if (performance.now() - recallReadAt >= 1000) {
						recallReadAt = performance.now();
						recallUse = readRecallUseLedger(deps.stateDir).records;
					}
					return recallUse;
				},
				deliveryRefusal,
				onClose: deps.closeOverlay,
				onPromote: async (entry, scope) => {
					const meta = deps.getSessionMeta();
					if (!meta) throw new Error("memory promotion requires an active session");
					if (deps.sessionFlowRestricted?.(meta.id) === true)
						throw new Error("this session carries an information-flow restriction, and a record reaches every later route");
					const result = await proposeTaskBankPromotion(deps.dataDir, { id: meta.id, cwd: meta.cwd }, entry, scope);
					records = loadMemoryRecordsSync(deps.dataDir);
					return result;
				},
				onReview: async (record, action) => {
					const updated =
						action === "approve"
							? await approveMemoryRecord(deps.dataDir, record.id)
							: await rejectMemoryRecord(deps.dataDir, record.id);
					records = loadMemoryRecordsSync(deps.dataDir);
					return updated;
				},
			},
		);
		deps.requestRender();
	};
}
