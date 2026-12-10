// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { mainRoute } from "../../core/route-layers.js";
import type { MemoryRecord, MemoryRepositoryIdentity } from "../../domains/memory/index.js";
import {
	approveMemoryRecord,
	canonicalMemoryRepositoryIdentity,
	checkoutWithholding,
	loadMemoryRecords,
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
		let closed = false;
		let records: MemoryRecord[] = [];
		let recordsReadAt = performance.now();
		let recordsRefreshing = false;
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
		// Resolving the repository identity walks ancestor `.git` metadata synchronously;
		// cache by cwd instead of walking the filesystem on every render and keypress.
		let cachedRepo: { cwd: string; identity: MemoryRepositoryIdentity | null } | null = null;
		const resolveRepository = (): MemoryRepositoryIdentity | null => {
			const cwd = deps.getSessionMeta()?.cwd ?? process.cwd();
			if (cachedRepo !== null && cachedRepo.cwd === cwd) return cachedRepo.identity;
			const identity = canonicalMemoryRepositoryIdentity(cwd);
			cachedRepo = { cwd, identity };
			return identity;
		};
		// The check the session load applies, so a lesson the relevance gate dropped before its check still reads as withheld.
		let deliveryRefusal: (record: MemoryRecord) => string | null = () => null;
		try {
			deliveryRefusal = checkoutWithholding(deps.getSessionMeta()?.cwd ?? process.cwd());
		} catch {
			/* Without the checkout's check, the prompt selection's own refusals still show. */
		}
		const refreshRecordsAsync = (): void => {
			if (recordsRefreshing || closed) return;
			recordsRefreshing = true;
			void loadMemoryRecords(deps.dataDir)
				.then(
					(next) => {
						if (closed) return;
						records = next;
						deps.requestRender();
					},
					() => {
						if (closed) return;
						records = []; /* A failed read must not present stale records as available. */
						deps.requestRender();
					},
				)
				.finally(() => {
					recordsRefreshing = false;
				});
		};
		deps.transitions.state = "memory";
		const handle = openMemoryOverlayFactory(
			deps.tui,
			deps.getTaskMemoryStatus,
			() => {
				// Background retention updates the store while inspection stays open; refresh off the render stack.
				if (!closed && !recordsRefreshing && performance.now() - recordsReadAt >= 1000) {
					recordsReadAt = performance.now();
					refreshRecordsAsync();
				}
				return records;
			},
			{
				activeRepository: resolveRepository,
				activeRuntime: () => {
					const settings = deps.getSettings?.();
					const connectionId = deps.getSessionMeta()?.connection ?? (settings ? mainRoute(settings)?.connection : undefined);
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
					records = await loadMemoryRecords(deps.dataDir);
					recordsReadAt = performance.now();
					return result;
				},
				onReview: async (record, action) => {
					const updated =
						action === "approve"
							? await approveMemoryRecord(deps.dataDir, record.id)
							: await rejectMemoryRecord(deps.dataDir, record.id);
					records = await loadMemoryRecords(deps.dataDir);
					recordsReadAt = performance.now();
					return updated;
				},
			},
		);
		deps.transitions.handle = {
			...handle,
			hide(): void {
				closed = true;
				handle.hide();
			},
		};
		deps.requestRender();
	};
}
