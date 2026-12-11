// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import type { ContinuityPersistencePorts } from "../../src/domains/session/continuity/contract.js";
import { resolveContinuityProjection } from "../../src/domains/session/continuity/projection.js";
import { isSessionEntry, type SessionEntry } from "../../src/domains/session/entries.js";
import {
	ContinuityController,
	type ContinuityReductionHooks,
} from "../../src/session-control/continuity-controller.js";

function fixture() {
	let clock = 1_000_000;
	let serial = 0;
	let leaf = "operator";
	let current = true;
	let fits = true;
	let admit = true;
	let flushFails = false;
	const entries: SessionEntry[] = [
		{
			kind: "message",
			turnId: leaf,
			parentTurnId: null,
			timestamp: new Date(clock).toISOString(),
			role: "user",
			payload: { text: "Complete the work." },
		},
	];
	const log: string[] = [];
	let reduction: (hooks: ContinuityReductionHooks) => Promise<void> = async () => {};
	const ports: ContinuityPersistencePorts = {
		append: (entry) => {
			ok(isSessionEntry(entry), `invalid ${entry.kind}`);
			entries.push(entry);
			log.push(entry.kind === "handoffTransaction" ? entry.event.phase : entry.kind);
		},
		readExact: () => ({ status: "unresolved" }),
		flushAppends: () => {
			log.push("flush");
			if (flushFails) throw new Error("fsync failed");
		},
		checkpoint: async () => {
			log.push("checkpoint");
			if (flushFails) throw new Error("checkpoint failed");
		},
		isStateRemoved: () => false,
		isOriginCurrent: () => current,
	};
	const controller = new ContinuityController({
		captureOrigin: () => ({
			sessionId: "session",
			leafTurnId: leaf,
			initiatingTurnId: "operator",
			sourceRevision: "fixture",
			ports,
		}),
		entries: () => entries,
		leaf: () => leaf,
		admitNote: () => admit,
		fits: () => fits,
		inputTokens: () => 300,
		reduce: async (hooks) => reduction(hooks),
		installReplay: () => {
			log.push("replay");
		},
		onCommit: () => log.push("notify"),
		notice: (text) => log.push(text),
		now: () => ++clock,
		id: () => `id-${++serial}`,
	});
	const append = (role: "user" | "assistant" | "tool_result", payload: unknown) => {
		const id = `message-${++serial}`;
		entries.push({
			kind: "message",
			turnId: id,
			parentTurnId: leaf,
			timestamp: new Date(++clock).toISOString(),
			role,
			payload,
		});
		leaf = id;
		return id;
	};
	const receipt = (toolCallId = "call") =>
		append("tool_result", {
			toolCallId,
			toolName: "self_compact",
			isError: false,
			result: { content: [{ type: "text", text: "prepared" }] },
		});
	const fold = () => resolveContinuityProjection({ entries, sessionId: "session", nowMs: clock }).current;
	return {
		controller,
		entries,
		log,
		append,
		receipt,
		fold,
		setReduction: (value: typeof reduction) => {
			reduction = value;
		},
		setCurrent: (value: boolean) => {
			current = value;
		},
		setFits: (value: boolean) => {
			fits = value;
		},
		setAdmit: (value: boolean) => {
			admit = value;
		},
		failFlush: () => {
			flushFails = true;
		},
		advanceClock: (deltaMs: number) => {
			clock += deltaMs;
		},
	};
}

test("an acknowledgement that skips delivery is refused, so the handoff is never read as finished", async () => {
	const f = fixture();
	await f.controller.request("Keep this exact note.", "call");
	const prepared = f.entries.find((entry) => entry.kind === "handoffTransaction");
	ok(prepared?.kind === "handoffTransaction" && prepared.event.phase === "prepared");
	const response = f.append("assistant", { text: "Work complete.", stopReason: "stop" });
	f.entries.push({
		...prepared,
		turnId: "forged-ack",
		parentTurnId: response,
		transition: { entryId: "forged-ack", prevEntryId: prepared.turnId, sequence: 1, attempt: 0 },
		event: { phase: "acknowledged", deliveryId: "never-delivered", terminalResponseEntryId: response },
	});
	const current = f.fold();
	strictEqual(current?.phase, "prepared");
	strictEqual(current.validated, false);
	deepStrictEqual(
		current.anomalies.map((anomaly) => [anomaly.kind, anomaly.entryId]),
		[["illegal_transition", "forged-ack"]],
	);
});
