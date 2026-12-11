// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Type } from "typebox";
import type { ContextFoldPayload } from "../../src/core/telemetry/live-events.js";
import { ToolNames } from "../../src/core/tool-names.js";
import type { ContextEvictionEntry, SessionEntry } from "../../src/domains/session/entries.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { chatHarness, startCaptureServer } from "../harness/context-capture.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

/** Gives each test of the enclosing suite a fresh PanCode home and an empty project directory under it as its cwd. */
function useScratchProject(prefix: string): void {
	let env: IsolatedPancodeEnv;
	let previousCwd: string;
	beforeEach(async () => {
		env = await isolatePancodeEnv(prefix);
		previousCwd = process.cwd();
		const project = path.join(env.dir, "project");
		mkdirSync(project);
		process.chdir(project);
	});
	afterEach(() => {
		process.chdir(previousCwd);
		env.restore();
	});
}

useScratchProject("observation-aging-");

const RECORD = `record body\n${"r".repeat(40_000 - 12)}`;

const AT = "2026-09-21T09:00:00.000Z";

describe("superseded results on a live session", () => {
	const RECORD_TOOL = "extension_wtfp__read_record";

	/** A desk read declared read-only: the loop guard reads its repeat as a read, and S1's rungs know no op for it. */
	const recordTool: ToolSpec = {
		name: RECORD_TOOL as ToolSpec["name"],
		description: "Reads a desk record",
		parameters: Type.Object({ id: Type.String() }),
		baseActionClass: "read",
		metadata: {
			objective: "read a record",
			uiLabel: "wtfp/read_record",
			readOnly: true,
			resultSizePolicy: { kind: "bounded", maxBytes: 256 * 1024 },
		},
		run: async () => ({ kind: "ok", output: RECORD }),
	};

	function row(
		turnId: string,
		parentTurnId: string | null,
		role: "user" | "assistant" | "tool_result",
		payload: unknown,
	) {
		return { kind: "message", turnId, parentTurnId, timestamp: AT, role, payload } as SessionEntry;
	}

	function callRow(turnId: string, parentTurnId: string, id: string, name: string, args: Record<string, unknown>) {
		return row(turnId, parentTurnId, "assistant", {
			content: [{ type: "toolCall", id, name, arguments: args }],
			stopReason: "toolUse",
		});
	}

	function resultRow(turnId: string, parentTurnId: string, id: string, name: string, text: string) {
		return row(turnId, parentTurnId, "tool_result", {
			toolCallId: id,
			toolName: name,
			result: { content: [{ type: "text", text }] },
		});
	}

	/** An earlier turn: two identical file reads S1's rungs select, then two identical record reads S0 qualifies. */
	function seeded(): SessionEntry[] {
		return [
			row("u1", null, "user", { text: "read everything twice" }),
			callRow("a1", "u1", "c1", ToolNames.Read, { path: "src/big.ts" }),
			resultRow("r1", "a1", "c1", ToolNames.Read, RECORD),
			callRow("a2", "r1", "c2", ToolNames.Read, { path: "src/big.ts" }),
			resultRow("r2", "a2", "c2", ToolNames.Read, RECORD),
			callRow("a3", "r2", "x1", RECORD_TOOL, { id: "intro" }),
			resultRow("r3", "a3", "x1", RECORD_TOOL, RECORD),
			callRow("a4", "r3", "x2", RECORD_TOOL, { id: "intro" }),
			resultRow("r4", "a4", "x2", RECORD_TOOL, RECORD),
			row("a5", "r4", "assistant", { content: [{ type: "text", text: "read" }] }),
		];
	}

	const evictions = (entries: ReadonlyArray<SessionEntry>): ContextEvictionEntry[] =>
		entries.filter((entry): entry is ContextEvictionEntry => entry.kind === "contextEviction");

	/** A harness that keeps every `context.fold` and `context.pruned` it publishes. */
	function observed(harness: ReturnType<typeof chatHarness>) {
		const folds: ContextFoldPayload[] = [];
		const pruned: Array<{ stage: string; tokensBefore: number; tokensAfter: number }> = [];
		harness.context.bus.subscribe("context.fold", (event) => {
			folds.push(event as ContextFoldPayload);
		});
		harness.context.bus.subscribe("context.pruned", (event) => {
			pruned.push(event as (typeof pruned)[number]);
		});
		return { folds, pruned };
	}

	for (const [label, route, superseded] of [
		["a small cached route", { tier: "small", caching: true }, false],
		["an uncached route", { caching: false }, true],
	] as const) {
		it(`${label} with a viable S1 batch and qualifying identical reads ${superseded ? "commits" : "holds no"} superseded item`, {
			timeout: 30_000,
		}, async (t) => {
			const server = await startCaptureServer(() => ({ text: "answered" }));
			t.after(() => server.close());
			const options = { server, route: { ...route, window: 50_000 }, tools: [recordTool], autoCompact: true };
			const seed = chatHarness(options);
			let id: string;
			try {
				id = seed.session.create({ cwd: process.cwd() }).id;
				for (const entry of seeded()) seed.session.appendEntry(entry as never);
			} finally {
				await seed.close();
			}
			const harness = chatHarness(options);
			harness.settings.context.workingSet.protectLastTurns = 1;
			harness.settings.context.workingSet.protectLastSteps = 1;
			const { folds } = observed(harness);
			try {
				harness.reopen(id);
				await harness.submit("go on");
				const records = evictions(harness.session.readEntries() as SessionEntry[]);
				ok(records.length > 0, "a record committed");
				const items = records.flatMap((record) => record.evicted);
				// Items, not triggers: r3 is the record read only S0 selects; S1's rungs know no op for the desk tool.
				const s0 = items.filter((item) => item.ref.entry === "r3");
				if (superseded) {
					deepStrictEqual(
						s0.map((item) => [item.reason, item.by]),
						[["superseded_call", "r4"]],
					);
				} else {
					deepStrictEqual(s0, []);
					deepStrictEqual(
						items.filter((item) => item.reason === "superseded_call"),
						[],
					);
					deepStrictEqual(
						items.map((item) => [item.ref.entry, item.reason]),
						[["r1", "superseded_read"]],
						"S1 committed its own batch",
					);
				}
				for (const record of records)
					ok(
						folds.some((fold) => fold.stages.some((stage) => stage.recordId === record.turnId)),
						"every commit has a context.fold stage entry",
					);
			} finally {
				await harness.close();
			}
		});
	}
});
