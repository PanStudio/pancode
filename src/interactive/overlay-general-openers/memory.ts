// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { MemoryDecision, MemoryRecord, MemoryRepositoryIdentity } from "../../domains/memory/index.js";
import {
	approveMemoryRecord,
	canonicalMemoryRepositoryIdentity,
	checkoutWithholding,
	forgetMemory,
	loadMemoryRecords,
	loadMemoryRecordsSync,
	proposeTaskBankPromotion,
	readMemoryDecisions,
	readRecallUseLedger,
	undoForget,
} from "../../domains/memory/index.js";
import { memoryRevision } from "../../domains/memory/promotion.js";
import { openMemoryOverlay } from "../memory-overlay.js";
import type { OverlayGeneralOpenersDeps } from "./types.js";

const UNDOABLE_OPS = new Set<MemoryDecision["op"]>(["drop", "expire", "merge", "distill", "reject", "evict"]);

function latestUndoableDecisionId(decisions: ReadonlyArray<MemoryDecision>): string | null {
	const undone = new Set(
		decisions.flatMap((decision) => (decision.op === "undo" && decision.undoes ? [decision.undoes] : [])),
	);
	for (let index = decisions.length - 1; index >= 0; index -= 1) {
		const decision = decisions[index];
		if (decision !== undefined && UNDOABLE_OPS.has(decision.op) && !undone.has(decision.id)) {
			return decision.id;
		}
	}
	return null;
}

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
		let decisions: MemoryDecision[] = [];
		let recordsReadAt = performance.now();
		let recordsRefreshing = false;
		try {
			records = loadMemoryRecordsSync(deps.dataDir);
			decisions = readMemoryDecisions(deps.dataDir);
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
						decisions = readMemoryDecisions(deps.dataDir);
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
		const refreshNow = async (): Promise<void> => {
			records = await loadMemoryRecords(deps.dataDir);
			decisions = readMemoryDecisions(deps.dataDir);
			recordsReadAt = performance.now();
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
					const connectionId = deps.getSessionMeta()?.connection ?? settings?.chat.connection;
					const runtime = settings?.connections.find((connection) => connection.id === connectionId)?.runtime;
					return runtime ? { kind: "runtime", key: runtime } : null;
				},
				activeAgent: () => null,
				getDecisions: () => decisions,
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
					await refreshNow();
					return result;
				},
				onReview: async (record, action) => {
					if (action === "approve") {
						const updated = await approveMemoryRecord(deps.dataDir, record.id);
						await refreshNow();
						return updated;
					}
					const outcome = await forgetMemory(deps.dataDir, {
						ids: [record.id],
						mode: "drop",
						by: { actor: "operator", sessionId: deps.getSessionMeta()?.id ?? null, surface: "overlay" },
						reason: "operator rejected proposal",
						expect: { [record.id]: memoryRevision(record) },
					});
					await refreshNow();
					return outcome;
				},
				onForget: async (record) => {
					const outcome = await forgetMemory(deps.dataDir, {
						ids: [record.id],
						mode: "drop",
						by: { actor: "operator", sessionId: deps.getSessionMeta()?.id ?? null, surface: "overlay" },
						reason: "operator forgot from /memory",
						expect: { [record.id]: memoryRevision(record) },
					});
					await refreshNow();
					return outcome;
				},
				onUndo: async (decisionId) => {
					const targetId = decisionId ?? latestUndoableDecisionId(readMemoryDecisions(deps.dataDir));
					if (targetId === null) {
						return { decisionId: null, dropped: [], refused: [{ id: "undo", why: "no undoable memory decision" }] };
					}
					const outcome = await undoForget(deps.dataDir, targetId, {
						actor: "operator",
						sessionId: deps.getSessionMeta()?.id ?? null,
						surface: "overlay",
					});
					await refreshNow();
					return outcome;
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
