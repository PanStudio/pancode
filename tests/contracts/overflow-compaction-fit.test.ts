// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { compactionFailureOf } from "../../src/domains/memory/compaction/checkpoint-validation.js";
import { compact } from "../../src/domains/memory/compaction/compact.js";
import type { CompactionCallObservation } from "../../src/domains/memory/compaction/types.js";
import {
	buildUserText,
	COMPACTION_SYSTEM_PROMPT,
	COMPACTION_TURN_PREFIX_PROMPT_TEMPLATE,
} from "../../src/domains/memory/compaction-prompts.js";
import { serializeConversation } from "../../src/domains/session/compaction/branch-summary.js";
import { findCutPoint } from "../../src/domains/session/compaction/cut-point.js";
import { estimateTokens } from "../../src/domains/session/compaction/tokens.js";
import { estimateAgentContextTokens } from "../../src/domains/session/context-accounting.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";

const timestamp = "2026-11-07T00:00:00.000Z";
function message(turnId: string, role: MessageEntry["role"], payload: unknown): MessageEntry {
	return { kind: "message", turnId, parentTurnId: null, timestamp, role, payload };
}
function chain(entries: SessionEntry[]): SessionEntry[] {
	return entries.map((entry, index) => ({ ...entry, parentTurnId: entries[index - 1]?.turnId ?? null }));
}

// afterF-2: a turn ended right after a checkpoint whose kept suffix was one
// whole-file read. That suffix (3432 tokens) was under twice the checkpoint
// (2 x 2117), so the next request, 112 tokens over the window, compacted
// nothing and was refused.
describe("overflow compaction of a retained suffix", () => {
	let faux: ReturnType<typeof registerEngineFauxProvider>;
	let calls: number;
	beforeEach(() => {
		calls = 0;
		faux = registerEngineFauxProvider({ api: "overflow-fit-fixture", models: [{ id: "summary" }], tokensPerSecond: 0 });
		faux.setResponses(
			Array.from({ length: 2 }, () => (_context, _options, _state, resolved) => {
				calls += 1;
				return {
					role: "assistant",
					content: [{ type: "text", text: syntheticCompactionSummary("List the multipliers") }],
					api: resolved.api,
					provider: resolved.provider,
					model: resolved.id,
					stopReason: "stop",
					timestamp: Date.now(),
					usage: {
						input: 10,
						output: 5,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 15,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
			}),
		);
	});
	afterEach(() => faux.unregister());
	function model() {
		const resolved = faux.getModel("summary");
		ok(resolved);
		return { ...resolved, contextWindow: 32768, maxTokens: 4096 };
	}
	function session(): SessionEntry[] {
		const checkpoint: SessionEntry = {
			kind: "compactionSummary",
			turnId: "checkpoint",
			parentTurnId: null,
			timestamp,
			summary: `## Goal\nList the multipliers.\n\n## Progress\n${"Read src/mod_c.ts in full. ".repeat(40)}`,
			firstKeptTurnId: "a-read",
			tokensBefore: 15000,
		};
		return chain([
			message("u1", "user", { text: "Read src/mod_c.ts and src/mod_d.ts, then list the multipliers." }),
			message("a-read", "assistant", {
				content: [{ type: "toolCall", id: "call_read", name: "read", arguments: { path: "src/mod_d.ts" } }],
			}),
			message("r-read", "tool_result", {
				toolCallId: "call_read",
				toolName: "read",
				result: { content: [{ type: "text", text: "const scaled = x * 20 + 5;\n".repeat(60) }] },
				isError: false,
			}),
			checkpoint,
			message("answer", "assistant", { content: [{ type: "text", text: "h05 uses 20." }] }),
		]);
	}

	it("rewrites a checkpoint whose kept suffix is under twice its size when the request must fit", async () => {
		const entries = session();
		const checkpointTokens = estimateTokens(entries[3] as SessionEntry);
		const suffixTokens = estimateTokens(entries[1] as SessionEntry) + estimateTokens(entries[2] as SessionEntry);
		ok(suffixTokens > checkpointTokens && suffixTokens < 2 * checkpointTokens, `${suffixTokens} vs ${checkpointTokens}`);

		const automatic = await compact({ entries, model: model(), keepRecentTokens: 10000 });
		strictEqual(automatic.summary, "");
		strictEqual(automatic.emptyReason, "protected-recent");
		strictEqual(calls, 0, "an automatic pass does not pay to rewrite a small suffix");

		const overflow = await compact({ entries, model: model(), keepRecentTokens: 10000, requireFit: true });
		strictEqual(calls, 1);
		ok(overflow.summary.length > 0, "a request that cannot fit otherwise gets the rewrite");
		strictEqual(overflow.emptyReason, undefined);
	});
});

// MD10: a split fold's history and split-turn summaries on a route with a second slot free.
describe("split fold summaries on a capacity-two route", () => {
	type Mode =
		| "pass"
		| "history-fails-split-held"
		| "split-fails-history-held"
		| "split-done-history-fails"
		| "hold-throws"
		| "parked-in-admission";
	const turns = () => new Promise<void>((resolve) => setImmediate(resolve));
	// Resolves on abort, or after a bounded wait so a missing wake fails an assertion instead of hanging the file.
	const abortOf = async (signal: AbortSignal) => {
		const aborted = new Promise<boolean>((resolve) =>
			signal.addEventListener("abort", () => resolve(true), { once: true }),
		);
		const bounded = (async () => {
			for (let turn = 0; turn < 2000 && !signal.aborted; turn++) await turns();
			return signal.aborted;
		})();
		return signal.aborted || (await Promise.race([aborted, bounded]));
	};
	async function fold(capacity: 1 | 2, mode: Mode = "pass") {
		const faux = registerEngineFauxProvider({
			api: "split-fold-fixture",
			models: [{ id: "summary" }],
			tokensPerSecond: 0,
		});
		const requests: string[] = [];
		const startsSeenAtSettle: Record<string, number> = {};
		const calls: CompactionCallObservation[] = [];
		let started = 0;
		let settled = 0;
		let releases = 0;
		let settledAtRelease = -1;
		let parkedWoken = false;
		let admissions = 0;
		const offerFailures: number[] = [];
		const respond = (): FauxResponseFactory => async (context, options, _state, resolved) => {
			// Normalized: message timestamps are send times, not request content.
			const user = JSON.stringify(context.messages.map(({ timestamp: _sent, ...rest }) => rest));
			const split = user.includes(JSON.stringify(COMPACTION_TURN_PREFIX_PROMPT_TEMPLATE).slice(1, 40));
			const kind = split ? "split" : "history";
			requests.push(JSON.stringify({ kind, user, maxTokens: options?.maxTokens }));
			started += 1;
			// Hold each response until both requests started; a serial build never sees the second start.
			for (let turn = 0; turn < 200 && started < 2; turn++) await turns();
			startsSeenAtSettle[kind] = started;
			let stopReason: "stop" | "error" = "stop";
			if (mode === "parked-in-admission") stopReason = "error";
			else if (kind === "history" && mode === "split-fails-history-held") {
				ok(options?.signal, "the history request carries a signal");
				await abortOf(options.signal);
			} else if (kind === "history") {
				// The split reply settles first, so installation order is the code's, not the arrival's.
				for (let turn = 0; turn < 200 && settled === 0 && started === 2; turn++) await turns();
				if (mode !== "pass") stopReason = "error";
			} else if (mode === "history-fails-split-held") {
				ok(options?.signal, "the split request carries a signal");
				await abortOf(options.signal);
			} else if (mode === "split-fails-history-held") stopReason = "error";
			settled += 1;
			return {
				role: "assistant",
				content: [{ type: "text", text: split ? "Split detail" : syntheticCompactionSummary("History goal") }],
				api: resolved.api,
				provider: resolved.provider,
				model: resolved.id,
				stopReason,
				...(stopReason === "error" ? { errorMessage: `${kind} summary failed` } : {}),
				timestamp: Date.now(),
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
		};
		faux.setResponses([respond(), respond()]);
		const resolved = faux.getModel("summary");
		ok(resolved);
		const entries: SessionEntry[] = chain([
			message("user-0", "user", { text: "Earlier work" }),
			message("user-1", "user", { text: "Continue" }),
			message("tail", "assistant", { text: "tail ".repeat(2000) }),
		]);
		try {
			const result = await compact({
				entries,
				model: { ...resolved, contextWindow: 32768, maxTokens: 4096 },
				keepRecentTokens: 100,
				onCall: (call) => calls.push(call),
				// Declined offers still hear the fold's failure, once each.
				offerMemory: () => {
					const index = offerFailures.push(0) - 1;
					return {
						text: "",
						receipt: {} as never,
						isCurrent: () => false,
						onOutcome: (outcome) => {
							if (outcome.kind === "failed") offerFailures[index] = (offerFailures[index] ?? 0) + 1;
						},
					};
				},
				// One admission passes; a later one parks until its own call's signal wakes it, as a ceiling wait does.
				...(mode === "parked-in-admission"
					? {
							beforeSummaryCall: async (_hold: unknown, signal?: AbortSignal) => {
								admissions += 1;
								if (admissions === 1) return;
								ok(signal, "admission receives the call's signal");
								parkedWoken = await abortOf(signal);
								signal.throwIfAborted();
							},
						}
					: {}),
				holdSecondSummarySlot: () => {
					if (mode === "hold-throws") throw new Error("slot hold failed");
					return capacity === 2
						? () => {
								releases += 1;
								settledAtRelease = settled;
							}
						: null;
				},
			}).then(
				(value) => ({ value }),
				(error: unknown) => ({ error }),
			);
			return {
				result,
				requests: requests.sort(),
				startsSeenAtSettle,
				calls,
				releases,
				settledAtRelease,
				parkedWoken,
				offerFailures,
			};
		} finally {
			faux.unregister();
		}
	}

	it("overlaps the two summaries, installs history first, and commits nothing when either fails", async () => {
		const serial = await fold(1);
		const concurrent = await fold(2);
		ok("value" in serial.result && "value" in concurrent.result);
		strictEqual(concurrent.result.value.isSplitTurn, true);
		deepStrictEqual(concurrent.startsSeenAtSettle, { history: 2, split: 2 }, "both start before either settles");
		deepStrictEqual(serial.startsSeenAtSettle, { history: 1, split: 2 }, "capacity one runs them in sequence");
		deepStrictEqual(concurrent.requests, serial.requests, "request content equals the serial build's");
		strictEqual(concurrent.result.value.summary, serial.result.value.summary);
		const summary = concurrent.result.value.summary;
		ok(summary.indexOf("History goal") < summary.indexOf("**Turn Context (split turn):**"), summary);
		strictEqual(concurrent.result.value.usage?.apiCalls, 2);
		strictEqual(concurrent.releases, 1);
		strictEqual(concurrent.settledAtRelease, 2, "the slot is released after both requests settle");

		const cancelled = await fold(2, "history-fails-split-held");
		ok("error" in cancelled.result && /history summary failed/.test(String(cancelled.result.error)));
		deepStrictEqual(cancelled.calls.map((call) => call.outcome).sort(), ["aborted", "error"]);
		strictEqual(cancelled.releases, 1);
		ok(cancelled.offerFailures.length > 0);
		ok(
			cancelled.offerFailures.every((count) => count === 1),
			`each offer hears one failure: ${cancelled.offerFailures}`,
		);

		const mirrored = await fold(2, "split-fails-history-held");
		ok("error" in mirrored.result && /split summary failed/.test(String(mirrored.result.error)));
		deepStrictEqual(mirrored.calls.map((call) => call.outcome).sort(), ["aborted", "error"]);
		strictEqual(mirrored.releases, 1);
		ok(mirrored.offerFailures.every((count) => count === 1));

		const thrown = await fold(2, "hold-throws");
		ok("error" in thrown.result && /slot hold failed/.test(String(thrown.result.error)));
		strictEqual(thrown.calls.length, 0, "nothing is sent");
		ok(thrown.offerFailures.length > 0);
		ok(
			thrown.offerFailures.every((count) => count === 1),
			"a throwing hold still fails the offers",
		);

		// A sibling's failure wakes the other while it is parked in admission, so the pair settles and the slot frees.
		const parked = await fold(2, "parked-in-admission");
		ok("error" in parked.result && /summary failed/.test(String(parked.result.error)));
		strictEqual(parked.parkedWoken, true);
		strictEqual(parked.calls.length, 1, "the parked request is never sent");
		strictEqual(parked.releases, 1);
		ok(parked.offerFailures.every((count) => count === 1));

		const charged = await fold(2, "split-done-history-fails");
		ok("error" in charged.result && /history summary failed/.test(String(charged.result.error)));
		const done = charged.calls.find((call) => call.outcome === "success");
		ok(done, "the completed sibling reports its call");
		ok(((done.usage as { totalTokens?: number }).totalTokens ?? 0) > 0, "and is charged its usage");
	});
});

// Item 253(a): bounded-prefix summary fallback when the compaction model has a
// smaller context window than the full history span.
describe("bounded-prefix compaction when compaction model window is smaller than span", () => {
	let faux: ReturnType<typeof registerEngineFauxProvider>;
	let calls: number;
	let capturedPrompts: Array<{ systemPrompt: string; userText: string }>;

	beforeEach(() => {
		calls = 0;
		capturedPrompts = [];
		faux = registerEngineFauxProvider({
			api: "bounded-prefix-fixture",
			models: [{ id: "small-summarizer" }],
			tokensPerSecond: 0,
		});
		faux.setResponses(
			Array.from({ length: 4 }, () => (context, _options, _state, resolved) => {
				calls += 1;
				const textOf = (msg: (typeof context.messages)[number] | undefined): string => {
					if (!msg || !("content" in msg)) return "";
					if (typeof msg.content === "string") return msg.content;
					if (!Array.isArray(msg.content)) return "";
					return msg.content
						.filter((block): block is { type: "text"; text: string } => block.type === "text")
						.map((block) => block.text)
						.join("\n");
				};
				const sysMsg = context.messages.find((msg) => msg.role === "system");
				const userMsg = context.messages.find((msg) => msg.role === "user");
				capturedPrompts.push({
					systemPrompt: textOf(sysMsg),
					userText: textOf(userMsg),
				});
				return {
					role: "assistant",
					content: [{ type: "text", text: syntheticCompactionSummary("Bounded prefix summary") }],
					api: resolved.api,
					provider: resolved.provider,
					model: resolved.id,
					stopReason: "stop",
					timestamp: Date.now(),
					usage: {
						input: 100,
						output: 40,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 140,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
			}),
		);
	});
	afterEach(() => faux.unregister());

	function smallModel(contextWindow: number, maxTokens = 2048) {
		const resolved = faux.getModel("small-summarizer");
		ok(resolved);
		return { ...resolved, contextWindow, maxTokens };
	}

	function oversizedHistoryWithTools(turnCount: number): SessionEntry[] {
		const raw: SessionEntry[] = [];
		for (let i = 0; i < turnCount; i++) {
			if (i > 0) {
				raw.push({
					kind: "modelChange",
					turnId: `mc-${i}`,
					parentTurnId: null,
					timestamp,
					connection: "p",
					provider: "p",
					modelId: "m",
				});
			}
			raw.push(
				message(`u-${i}`, "user", {
					text: `TURN-${i}-USER ${`user detail for turn ${i}. `.repeat(120)}`,
				}),
				message(`a-${i}-call`, "assistant", {
					content: [
						{ type: "text", text: `TURN-${i}-CALL ${`inspecting module ${i}. `.repeat(100)}` },
						{ type: "toolCall", id: `call_${i}`, name: "read", arguments: { path: `src/mod_${i}.ts` } },
					],
				}),
				message(`r-${i}-res`, "tool_result", {
					toolCallId: `call_${i}`,
					toolName: "read",
					result: { content: [{ type: "text", text: `export const mod_${i} = ${i};\n`.repeat(150) }] },
					isError: false,
				}),
				message(`a-${i}-done`, "assistant", {
					content: [{ type: "text", text: `TURN-${i}-DONE ${`completed analysis ${i}. `.repeat(120)}` }],
				}),
			);
		}
		return chain(raw);
	}

	function assertToolBatchesUnsplit(entries: ReadonlyArray<SessionEntry>, cutIndex: number): void {
		const firstKept = entries[cutIndex];
		ok(firstKept, "bounded cut leaves a retained suffix");
		ok(
			!(firstKept.kind === "message" && (firstKept.role === "tool_result" || firstKept.role === "tool_call")),
			"bounded cut never lands on a tool_result or tool_call",
		);
		const prefixCalls = new Set<string>();
		const prefixResults = new Set<string>();
		for (const entry of entries.slice(0, cutIndex)) {
			if (entry.kind !== "message") continue;
			if (entry.role === "assistant") {
				const content = (entry.payload as { content?: unknown } | null)?.content;
				if (Array.isArray(content)) {
					for (const block of content) {
						if (block?.type === "toolCall" && typeof block.id === "string") prefixCalls.add(block.id);
					}
				}
			} else if (entry.role === "tool_result") {
				const id = (entry.payload as { toolCallId?: unknown } | null)?.toolCallId;
				if (typeof id === "string") prefixResults.add(id);
			}
		}
		for (const id of prefixCalls) {
			ok(prefixResults.has(id), `toolCall ${id} in summarized prefix has its tool_result in prefix`);
		}
		for (const entry of entries.slice(cutIndex)) {
			if (entry.kind === "message" && entry.role === "tool_result") {
				const id = (entry.payload as { toolCallId?: unknown } | null)?.toolCallId;
				ok(typeof id !== "string" || !prefixCalls.has(id), `kept suffix does not hold tool_result for prefix call ${id}`);
			}
		}
	}

	it("summarizes the oldest fitting contiguous prefix in one call without splitting tool batches", async () => {
		const entries = oversizedHistoryWithTools(10);
		const keepRecentTokens = 2000;
		const fullCut = findCutPoint(entries, keepRecentTokens, { startIndex: 0 });
		ok(fullCut.firstKeptEntryIndex > 20, `expected large full span, got cut ${fullCut.firstKeptEntryIndex}`);

		const contextWindow = 10000;
		const maxTokens = 2048;
		const result = await compact({
			entries,
			model: smallModel(contextWindow, maxTokens),
			keepRecentTokens,
			reserveTokens: maxTokens,
		});

		strictEqual(calls, 1, "runs strictly one bounded summary call");
		strictEqual(result.usage?.apiCalls, 1);
		strictEqual(result.isSplitTurn, false);
		ok(result.firstKeptEntryIndex > 0, "advances past the summarized oldest prefix");
		ok(
			result.firstKeptEntryIndex < fullCut.firstKeptEntryIndex,
			`bounded cut ${result.firstKeptEntryIndex} leaves middle turns intact before full cut ${fullCut.firstKeptEntryIndex}`,
		);
		strictEqual(result.firstKeptTurnId, entries[result.firstKeptEntryIndex]?.turnId);
		strictEqual(result.messagesSummarized, result.firstKeptEntryIndex);
		ok(
			entries[result.firstKeptEntryIndex - 1]?.kind !== "modelChange",
			"widens bounded cut over bookkeeping so modelChange rides with the retained suffix",
		);
		assertToolBatchesUnsplit(entries, result.firstKeptEntryIndex);

		const prompt = capturedPrompts[0];
		ok(prompt);
		ok(
			prompt.userText.includes("TURN-0-USER"),
			`includes the oldest prefix (got ${prompt.userText.length} chars: ${prompt.userText.slice(0, 120)})`,
		);
		ok(!prompt.userText.includes("TURN-9-USER"), "leaves recent turns out of the bounded summary");
		ok(!prompt.userText.includes("TURN-7-DONE"), "leaves middle turns out of the bounded summary");
		const requestTokens = estimateAgentContextTokens({
			systemPrompt: prompt.systemPrompt,
			messages: [{ role: "user", content: [{ type: "text", text: prompt.userText }], timestamp: Date.now() }],
		});
		const hardLimit = contextWindow - Math.min(maxTokens, 1024);
		ok(requestTokens <= hardLimit, `bounded prompt ${requestTokens} fits hard limit ${hardLimit}`);
		ok(result.summary.includes("src/mod_0.ts"), "exact facts include files from the summarized prefix");
		ok(!result.summary.includes("src/mod_7.ts"), "exact facts exclude files from the retained middle turns");
	});

	it("falls back to a window failure with zero calls when even the minimal valid unsplit prefix exceeds the window", async () => {
		const entries = chain([
			message("a0", "assistant", {
				content: [
					{ type: "text", text: `First batch. ${"context detail ".repeat(80)}` },
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/big_1.ts" } },
					{ type: "toolCall", id: "c2", name: "read", arguments: { path: "src/big_2.ts" } },
					{ type: "toolCall", id: "c3", name: "read", arguments: { path: "src/big_3.ts" } },
				],
			}),
			message("r1", "tool_result", {
				toolCallId: "c1",
				toolName: "read",
				result: { content: [{ type: "text", text: "const alpha = 1;\n".repeat(200) }] },
				isError: false,
			}),
			message("r2", "tool_result", {
				toolCallId: "c2",
				toolName: "read",
				result: { content: [{ type: "text", text: "const beta = 2;\n".repeat(200) }] },
				isError: false,
			}),
			message("r3", "tool_result", {
				toolCallId: "c3",
				toolName: "read",
				result: { content: [{ type: "text", text: "const gamma = 3;\n".repeat(200) }] },
				isError: false,
			}),
			message("a1", "assistant", {
				content: [
					{ type: "text", text: `Second batch. ${"more detail ".repeat(80)}` },
					{ type: "toolCall", id: "c4", name: "read", arguments: { path: "src/big_4.ts" } },
					{ type: "toolCall", id: "c5", name: "read", arguments: { path: "src/big_5.ts" } },
					{ type: "toolCall", id: "c6", name: "read", arguments: { path: "src/big_6.ts" } },
				],
			}),
			message("r4", "tool_result", {
				toolCallId: "c4",
				toolName: "read",
				result: { content: [{ type: "text", text: "const delta = 4;\n".repeat(200) }] },
				isError: false,
			}),
			message("r5", "tool_result", {
				toolCallId: "c5",
				toolName: "read",
				result: { content: [{ type: "text", text: "const epsilon = 5;\n".repeat(200) }] },
				isError: false,
			}),
			message("r6", "tool_result", {
				toolCallId: "c6",
				toolName: "read",
				result: { content: [{ type: "text", text: "const zeta = 6;\n".repeat(200) }] },
				isError: false,
			}),
			message("u-recent", "user", { text: "Wrap up the recent work." }),
			message("a-recent", "assistant", { content: [{ type: "text", text: "Recent reply. ".repeat(180) }] }),
		]);

		let caught: unknown;
		await rejects(
			() =>
				compact({
					entries,
					model: smallModel(2500, 1024),
					keepRecentTokens: 500,
					reserveTokens: 1024,
				}),
			(error: unknown) => {
				caught = error;
				return true;
			},
		);
		strictEqual(compactionFailureOf(caught, false).cause, "window");
		strictEqual(calls, 0, "makes zero summary calls when the minimal unsplit prefix cannot fit");
	});

	it("accepts the minimal unsplit prefix when it exceeds the 80% preferred budget but fits hardLimit", async () => {
		const entries = chain([
			message("a0", "assistant", {
				content: [
					{ type: "text", text: `First batch. ${"context detail ".repeat(80)}` },
					{ type: "toolCall", id: "c1", name: "read", arguments: { path: "src/big_1.ts" } },
					{ type: "toolCall", id: "c2", name: "read", arguments: { path: "src/big_2.ts" } },
					{ type: "toolCall", id: "c3", name: "read", arguments: { path: "src/big_3.ts" } },
				],
			}),
			message("r1", "tool_result", {
				toolCallId: "c1",
				toolName: "read",
				result: { content: [{ type: "text", text: "const alpha = 1;\n".repeat(200) }] },
				isError: false,
			}),
			message("r2", "tool_result", {
				toolCallId: "c2",
				toolName: "read",
				result: { content: [{ type: "text", text: "const beta = 2;\n".repeat(200) }] },
				isError: false,
			}),
			message("r3", "tool_result", {
				toolCallId: "c3",
				toolName: "read",
				result: { content: [{ type: "text", text: "const gamma = 3;\n".repeat(200) }] },
				isError: false,
			}),
			message("a1", "assistant", {
				content: [
					{ type: "text", text: `Second batch. ${"more detail ".repeat(80)}` },
					{ type: "toolCall", id: "c4", name: "read", arguments: { path: "src/big_4.ts" } },
					{ type: "toolCall", id: "c5", name: "read", arguments: { path: "src/big_5.ts" } },
					{ type: "toolCall", id: "c6", name: "read", arguments: { path: "src/big_6.ts" } },
				],
			}),
			message("r4", "tool_result", {
				toolCallId: "c4",
				toolName: "read",
				result: { content: [{ type: "text", text: "const delta = 4;\n".repeat(200) }] },
				isError: false,
			}),
			message("r5", "tool_result", {
				toolCallId: "c5",
				toolName: "read",
				result: { content: [{ type: "text", text: "const epsilon = 5;\n".repeat(200) }] },
				isError: false,
			}),
			message("r6", "tool_result", {
				toolCallId: "c6",
				toolName: "read",
				result: { content: [{ type: "text", text: "const zeta = 6;\n".repeat(200) }] },
				isError: false,
			}),
			message("u-recent", "user", { text: "Wrap up the recent work." }),
			message("a-recent", "assistant", { content: [{ type: "text", text: "Recent reply. ".repeat(180) }] }),
		]);

		// With contextWindow=4000, maxTokens=1024: hardLimit=2976, preferredBudget=2380.
		// The first unsplit batch [a0..r3] (~2700 tokens) sits between preferredBudget and hardLimit,
		// while the full two-batch span (~4600 tokens) exceeds hardLimit.
		const result = await compact({
			entries,
			model: smallModel(4000, 1024),
			keepRecentTokens: 500,
			reserveTokens: 1024,
		});

		strictEqual(calls, 1);
		strictEqual(result.firstKeptEntryIndex, 4);
		strictEqual(result.firstKeptTurnId, "a1");
		strictEqual(result.isSplitTurn, false);
		assertToolBatchesUnsplit(entries, result.firstKeptEntryIndex);
	});

	it("prefers a clean turn start over a later fitting mid-turn assistant cut", async () => {
		const raw: SessionEntry[] = [];
		for (let i = 0; i < 5; i++) {
			if (i > 0) {
				raw.push({
					kind: "modelChange",
					turnId: `mc-${i}`,
					parentTurnId: null,
					timestamp,
					connection: "p",
					provider: "p",
					modelId: "m",
				});
			}
			raw.push(
				message(`u-${i}`, "user", {
					text: `TURN-${i}-USER ${"user requirement detail. ".repeat(55)}`,
				}),
				message(`a-${i}-step1`, "assistant", {
					content: [
						{ type: "text", text: `TURN-${i}-STEP1 ${"first step analysis. ".repeat(55)}` },
						{ type: "toolCall", id: `call_${i}_1`, name: "read", arguments: { path: `src/step_${i}_1.ts` } },
					],
				}),
				message(`r-${i}-step1`, "tool_result", {
					toolCallId: `call_${i}_1`,
					toolName: "read",
					result: { content: [{ type: "text", text: "export const s1_val = 12345;\n".repeat(50) }] },
					isError: false,
				}),
				message(`a-${i}-step2`, "assistant", {
					content: [
						{ type: "text", text: `TURN-${i}-STEP2 ${"second step analysis. ".repeat(55)}` },
						{ type: "toolCall", id: `call_${i}_2`, name: "read", arguments: { path: `src/step_${i}_2.ts` } },
					],
				}),
				message(`r-${i}-step2`, "tool_result", {
					toolCallId: `call_${i}_2`,
					toolName: "read",
					result: { content: [{ type: "text", text: "export const s2_val = 67890;\n".repeat(50) }] },
					isError: false,
				}),
				message(`a-${i}-done`, "assistant", {
					content: [{ type: "text", text: `TURN-${i}-DONE ${"finished turn summary. ".repeat(55)}` }],
				}),
			);
		}
		const entries = chain(raw);
		const keepRecentTokens = 1500;
		const fullCut = findCutPoint(entries, keepRecentTokens, { startIndex: 0 });
		const contextWindow = 6200;
		const maxTokens = 1024;
		const preferredBudget = Math.floor((contextWindow - maxTokens) * 0.8);

		const midTurnIndex = entries.findIndex((entry) => entry.turnId === "a-1-step1");
		const twoTurnsIndex = entries.findIndex((entry) => entry.turnId === "mc-2");
		ok(midTurnIndex > 0 && twoTurnsIndex > midTurnIndex && twoTurnsIndex < fullCut.firstKeptEntryIndex);
		const midTurnTokens = estimateAgentContextTokens({
			systemPrompt: COMPACTION_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: buildUserText(serializeConversation(entries.slice(0, midTurnIndex))) }],
					timestamp: Date.now(),
				},
			],
		});
		const twoTurnsTokens = estimateAgentContextTokens({
			systemPrompt: COMPACTION_SYSTEM_PROMPT,
			messages: [
				{
					role: "user",
					content: [{ type: "text", text: buildUserText(serializeConversation(entries.slice(0, twoTurnsIndex))) }],
					timestamp: Date.now(),
				},
			],
		});
		ok(midTurnTokens <= preferredBudget, `mid-turn cut (${midTurnTokens}) fits preferred budget (${preferredBudget})`);
		ok(
			twoTurnsTokens > preferredBudget,
			`two full turns (${twoTurnsTokens}) exceed preferred budget (${preferredBudget})`,
		);

		const result = await compact({
			entries,
			model: smallModel(contextWindow, maxTokens),
			keepRecentTokens,
			reserveTokens: maxTokens,
		});

		strictEqual(calls, 1, "runs strictly one bounded summary call");
		strictEqual(result.usage?.apiCalls, 1);
		strictEqual(result.isSplitTurn, false);
		strictEqual(result.firstKeptTurnId, "mc-1", "lands on the turn-1 boundary (widened to its leading bookkeeping)");
		const firstMessageKept = entries.slice(result.firstKeptEntryIndex).find((entry) => entry.kind === "message");
		ok(
			firstMessageKept?.kind === "message" && firstMessageKept.role === "user" && firstMessageKept.turnId === "u-1",
			"first retained message is a clean user turn start, never a mid-turn assistant message",
		);
		assertToolBatchesUnsplit(entries, result.firstKeptEntryIndex);

		const prompt = capturedPrompts[0];
		ok(prompt);
		ok(prompt.userText.includes("TURN-0-USER"), "summarizes turn 0 completely");
		ok(prompt.userText.includes("TURN-0-DONE"), "includes turn 0 completion");
		ok(!prompt.userText.includes("TURN-1-USER"), "leaves turn 1 completely intact in the retained suffix");
	});

	it("falls back to a single split-turn summary call when a single oversized turn exceeds the window", async () => {
		const activeDetail = "Detailed constraints for the refactor. ".repeat(30);
		const raw: SessionEntry[] = [
			message("u-0", "user", {
				text: `ACTIVE-REQ-MARKER-742: Refactor all pipeline modules and verify invariants. ${activeDetail}`,
			}),
		];
		for (let step = 0; step < 6; step++) {
			raw.push(
				message(`a-step-${step}`, "assistant", {
					content: [
						{ type: "text", text: `STEP-${step}-CALL ${`inspecting pipeline stage ${step}. `.repeat(35)}` },
						{ type: "toolCall", id: `step_call_${step}`, name: "read", arguments: { path: `src/stage_${step}.ts` } },
					],
				}),
				message(`r-step-${step}`, "tool_result", {
					toolCallId: `step_call_${step}`,
					toolName: "read",
					result: { content: [{ type: "text", text: `export const stage_${step} = ${step};\n`.repeat(45) }] },
					isError: false,
				}),
			);
		}
		raw.push(
			message("a-final", "assistant", {
				content: [{ type: "text", text: `FINAL-STEP ${"wrapping up the pipeline refactor. ".repeat(40)}` }],
			}),
		);
		const entries = chain(raw);
		const keepRecentTokens = 800;
		const fullCut = findCutPoint(entries, keepRecentTokens, { startIndex: 0 });
		ok(fullCut.isSplitTurn, "single oversized turn starts as a split turn");
		ok(fullCut.firstKeptEntryIndex > 5, `expected deep full cut, got ${fullCut.firstKeptEntryIndex}`);

		const contextWindow = 4000;
		const maxTokens = 1024;
		const result = await compact({
			entries,
			model: smallModel(contextWindow, maxTokens),
			keepRecentTokens,
			reserveTokens: maxTokens,
		});

		strictEqual(calls, 1, "runs strictly one split-turn bounded summary call");
		strictEqual(result.usage?.apiCalls, 1);
		strictEqual(result.isSplitTurn, true, "marks mid-turn bounded fallback as a split turn");
		ok(
			result.firstKeptEntryIndex > 0 && result.firstKeptEntryIndex < fullCut.firstKeptEntryIndex,
			`bounded split cut ${result.firstKeptEntryIndex} stays before full cut ${fullCut.firstKeptEntryIndex}`,
		);
		const firstKept = entries[result.firstKeptEntryIndex];
		ok(
			firstKept?.kind === "message" && firstKept.role === "assistant",
			"falls back to a valid mid-turn assistant boundary",
		);
		assertToolBatchesUnsplit(entries, result.firstKeptEntryIndex);

		const prompt = capturedPrompts[0];
		ok(prompt);
		ok(prompt.userText.includes(COMPACTION_TURN_PREFIX_PROMPT_TEMPLATE), "uses the split-turn prompt template");
		ok(prompt.userText.includes("ACTIVE-REQ-MARKER-742"), "preserves the active request in the split-turn prompt");
		ok(!prompt.userText.includes("STEP-4-CALL"), "leaves later steps of the turn in the retained suffix");
		const requestTokens = estimateAgentContextTokens({
			systemPrompt: prompt.systemPrompt,
			messages: [{ role: "user", content: [{ type: "text", text: prompt.userText }], timestamp: Date.now() }],
		});
		const hardLimit = contextWindow - Math.min(maxTokens, 1024);
		ok(requestTokens <= hardLimit, `bounded split prompt ${requestTokens} fits hard limit ${hardLimit}`);
		ok(result.summary.startsWith("**Turn Context (split turn):**"), "formats summary as a split-turn checkpoint");
		ok(
			result.userContext?.turnId === "u-0" && result.userContext.text.includes("ACTIVE-REQ-MARKER-742"),
			"preserves verbatim active userContext on split-turn bounded fallback",
		);
		ok(result.summary.includes("src/stage_0.ts"), "exact facts include files from the summarized turn prefix");
		ok(!result.summary.includes("src/stage_4.ts"), "exact facts exclude files from the retained turn suffix");
	});
});
