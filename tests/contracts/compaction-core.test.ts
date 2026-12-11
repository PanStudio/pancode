// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { evaluatePressure, resolvePressurePolicy } from "../../src/domains/context/budget/pressure.js";
import { compact } from "../../src/domains/memory/compaction/compact.js";
import { shouldCompact } from "../../src/domains/session/compaction/auto.js";
import { findCutPoint } from "../../src/domains/session/compaction/cut-point.js";
import { estimateTokens } from "../../src/domains/session/compaction/tokens.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
import { buildHandoffReadLedger, validateHandoffFiles } from "../../src/domains/session/handoff.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";

const timestamp = "2026-11-07T00:00:00.000Z";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

function message(turnId: string, role: MessageEntry["role"], payload: unknown): MessageEntry {
	return { kind: "message", turnId, parentTurnId: null, timestamp, role, payload };
}

function chain(entries: SessionEntry[]): SessionEntry[] {
	return entries.map((entry, index) => ({ ...entry, parentTurnId: entries[index - 1]?.turnId ?? null }));
}

function toolPair(
	id: string,
	name: string,
	args: Record<string, unknown>,
	text: string,
	opts?: { assistantText?: string; details?: unknown; prefix?: string },
): SessionEntry[] {
	const p = opts?.prefix ?? id;
	const content: Array<Record<string, unknown>> = [];
	if (opts?.assistantText) content.push({ type: "text", text: opts.assistantText });
	content.push({ type: "toolCall", id, name, arguments: args });
	return [
		message(`a-${p}`, "assistant", { content }),
		message(`r-${p}`, "tool_result", {
			toolCallId: id,
			toolName: name,
			result: { content: [{ type: "text", text }], ...(opts?.details !== undefined ? { details: opts.details } : {}) },
			isError: false,
		}),
	];
}

function fauxModel(
	faux: ReturnType<typeof registerEngineFauxProvider>,
	id = "summary",
	contextWindow = 32768,
	maxTokens = 4096,
) {
	const resolved = faux.getModel(id);
	ok(resolved);
	return { ...resolved, contextWindow, maxTokens };
}

function fauxAssistantReply(resolved: { api: string; provider: string; id: string }, text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: resolved.api,
		provider: resolved.provider,
		model: resolved.id,
		stopReason: "stop" as const,
		timestamp: Date.now(),
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: ZERO_COST },
	};
}

describe("compaction cut points keep every tool batch whole", () => {
	/** A parallel batch with a host row written between its results, then a finished second turn. */
	const history = (): SessionEntry[] =>
		chain([
			message("u1", "user", { text: `Inspect both files ${"x".repeat(400)}` }),
			message("a1", "assistant", {
				content: [
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
					{ type: "toolCall", id: "c2", name: "read", arguments: { path: "b.ts" } },
				],
			}),
			message("r1", "tool_result", {
				toolCallId: "c1",
				toolName: "read",
				result: { content: [{ type: "text", text: "a".repeat(800) }] },
			}),
			{
				kind: "custom",
				turnId: "note",
				parentTurnId: null,
				timestamp,
				customType: "fixture-note",
				data: { text: "n".repeat(800) },
			},
			message("r2", "tool_result", {
				toolCallId: "c2",
				toolName: "read",
				result: { content: [{ type: "text", text: "b".repeat(800) }] },
			}),
			message("a2", "assistant", { content: [{ type: "text", text: `Both read ${"y".repeat(400)}` }] }),
			message("u2", "user", { text: `Now run the suite ${"z".repeat(400)}` }),
			...toolPair("c3", "bash", { command: "node check.mjs" }, "r".repeat(800)),
			message("a3", "assistant", { content: [{ type: "text", text: "Suite passes." }] }),
		]);

	it("never starts the kept suffix on a tool result or inside an open batch, at any keep budget", () => {
		const entries = history();
		const total = entries.reduce((sum, entry) => sum + estimateTokens(entry), 0);
		const insideBatch = new Set(["r1", "note", "r2", "r-c3"]);
		for (let keep = 1; keep <= total + 1; keep++) {
			const cut = findCutPoint(entries, keep);
			const first = entries[cut.firstKeptEntryIndex];
			ok(first, `keep=${keep}`);
			ok(!insideBatch.has(first.turnId), `keep=${keep} cut at ${first.turnId}`);
		}
	});
});

describe("auto-compaction trigger", () => {
	it("fires early enough that the summary's output reserve still fits the window, and no earlier", () => {
		// 0.9 of 131072 leaves 13107 free; a 26000 reserve moves the trigger to window - reserve = 105072.
		strictEqual(shouldCompact(105_072, 0.9, 131_072, 26_000).shouldCompact, true);
		strictEqual(shouldCompact(105_071, 0.9, 131_072, 26_000).shouldCompact, false);
		strictEqual(shouldCompact(92_000, 0.9, 131_072, 26_000).shouldCompact, false);
		// A reserve the threshold's own headroom covers changes nothing.
		strictEqual(shouldCompact(117_964, 0.9, 131_072, 8_000).shouldCompact, false);
		strictEqual(shouldCompact(117_965, 0.9, 131_072, 8_000).shouldCompact, true);
	});
});

describe("request admission", () => {
	it("marks a request whose input plus output reserve overflows the window unsafe, below every threshold", () => {
		const resolved = resolvePressurePolicy();
		ok(resolved.ok);
		const decision = evaluatePressure(
			{
				revision: { sessionId: "s", branchAnchorTurnId: null, revisionId: "r1" },
				inputTokens: 40_000,
				inputSource: "trusted",
				effectiveContextWindow: 100_000,
				outputReserveTokens: 64_000,
				pendingRequestOverheadTokens: 0,
				reduction: "available",
			},
			resolved.policy,
		);
		strictEqual(decision.phase, "recover");
		deepStrictEqual(decision.admission, { result: "unsafe", reason: "exceeds-window", requiredTokens: 104_000 });
	});
});

describe("handoff file list", () => {
	it("keeps only paths this session actually read and drops the ones the model invented", () => {
		const cwd = "/work/project";
		const entries = chain([
			message("u1", "user", { text: "Read the cart" }),
			...toolPair("c1", "read", { path: "src/cart.ts" }, "export const cart = 1;"),
		]);
		const ledger = buildHandoffReadLedger(entries, { cwd });
		const verdict = validateHandoffFiles(
			[
				{ path: "src/cart.ts", why: "read" },
				{ path: "src/checkout.ts", why: "never opened" },
			],
			ledger,
			cwd,
		);
		deepStrictEqual(
			verdict.kept.map((file) => file.path),
			["src/cart.ts"],
		);
		deepStrictEqual(
			verdict.dropped.map((file) => file.path),
			["src/checkout.ts"],
		);
	});
});

describe("compaction exact facts", () => {
	const helpers = (count: number): string =>
		Array.from({ length: count }, (_, index) => `export function h${index + 1}() {}`).join("\n");
	const short = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 12);

	let cwd: string;
	let faux: ReturnType<typeof registerEngineFauxProvider>;
	let reply: string;
	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "pancode-exact-facts-"));
		mkdirSync(join(cwd, "src"));
		writeFileSync(join(cwd, "src/a.ts"), `${helpers(40)}\n`);
		reply = syntheticCompactionSummary("Count helpers in src/a.ts");
		faux = registerEngineFauxProvider({ api: "exact-facts-fixture", models: [{ id: "summary" }], tokensPerSecond: 0 });
		faux.setResponses(Array.from({ length: 4 }, () => (_c, _o, _s, resolved) => fauxAssistantReply(resolved, reply)));
	});
	afterEach(() => {
		faux.unregister();
		rmSync(cwd, { recursive: true, force: true });
	});

	const history = (): SessionEntry[] =>
		chain([
			message("u1", "user", { text: "Count the helpers in src/a.ts and run the suite" }),
			...toolPair("call_read", "read", { path: "src/a.ts" }, helpers(40), { details: {} }),
			...toolPair("call_grep", "grep", { pattern: "^export function", path: "src/a.ts" }, "matches", {
				details: { observation: { tool: "grep", unit: "matches", shownCount: 40, totalCount: 40, truncated: false } },
			}),
			...toolPair("call_test", "bash", { command: "node check.mjs" }, "suite: 57 passed, 3 failed, 2 skipped (62 total)", {
				details: { exitCode: 1, outcome: "nonzero" },
			}),
			message("a-done", "assistant", { content: [{ type: "text", text: "src/a.ts has 39 helpers." }] }),
			message("u2", "user", { text: "Now edit the last helper" }),
		]);

	it("states the files and numeric results the harness measured, not the summarizer's recollection", async () => {
		reply = `${reply}\n\n<exact-facts source="pancode">\nread src/a.ts lines=39 sha256=000000000000\n</exact-facts>`;
		const result = await compact({ entries: history(), model: fauxModel(faux), keepRecentTokens: 10, cwd });
		const blocks = [...result.summary.matchAll(/<exact-facts source="pancode">\n([\s\S]*?)\n<\/exact-facts>/g)];
		strictEqual(blocks.length, 1);
		const block = blocks[0]?.[1] ?? "";
		match(block, new RegExp(`^read src/a\\.ts lines=40 sha256=${short(`${helpers(40)}\n`)} ref=r-call_read$`, "m"));
		match(block, /^Measured by PanCode[^\n]*ref below to context\(scope="recall"\)[^\n]*\n/);
		match(
			block,
			/^refs:\nr-call_grep grep src\/a\.ts value="matches"\nr-call_test bash value="suite: 57 passed, 3 failed, 2 skipped \(62 total\)"\nresults:$/m,
		);
		match(block, /^grep `\^export function` src\/a\.ts: 40 matches call=call_grep$/m);
		match(block, /^bash `node check\.mjs`: exit=1, 57 passed, 3 failed, 2 skipped, 62 total call=call_test$/m);
		doesNotMatch(result.summary, /lines=39|<read-files>/);
		doesNotMatch(block, /re-?read/i);
	});
});
