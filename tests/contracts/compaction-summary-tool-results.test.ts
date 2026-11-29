// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { type Context, createAssistantMessageEventStream, type Message } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import { compact } from "../../src/domains/memory/compaction/compact.js";
import { estimateAgentContextTokens } from "../../src/domains/session/context-accounting.js";
import type { MessageEntry, SessionEntry } from "../../src/domains/session/entries.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { prepareInPrefixSummary } from "../../src/engine/in-prefix-summary.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";

const timestamp = "2026-11-07T00:00:00.000Z";
function message(turnId: string, role: MessageEntry["role"], payload: unknown): MessageEntry {
	return { kind: "message", turnId, parentTurnId: null, timestamp, role, payload };
}
function chain(entries: SessionEntry[]): SessionEntry[] {
	return entries.map((entry, index) => ({ ...entry, parentTurnId: entries[index - 1]?.turnId ?? null }));
}

/** A helper library whose later helpers sit well past the first 2000 characters. */
function library(file: string, multipliers: Record<number, number>): string {
	const helpers: string[] = [`// ${file}: numeric helper library`];
	for (let n = 1; n <= 30; n++) {
		const h = String(n).padStart(2, "0");
		const m = multipliers[n] ?? 10 + n;
		helpers.push(
			`/** ${file} helper ${n}: scales the input by ${m}. */\nexport function ${file}_h${h}(x: number): number {\n\tconst scaled = x * ${m} + ${n};\n\tif (scaled % 3 === 0) return scaled / 3;\n\treturn scaled - ${n + 7};\n}`,
		);
	}
	return helpers.join("\n\n");
}

function read(id: string, file: string, text: string): SessionEntry[] {
	return [
		message(`${id}-call`, "assistant", {
			text: "",
			content: [{ type: "toolCall", id, name: "read", arguments: { path: `src/${file}.ts` } }],
		}),
		message(`${id}-result`, "tool_result", {
			toolCallId: id,
			toolName: "read",
			result: { content: [{ type: "text", text }] },
		}),
	];
}

// beforeD-1/afterG-1 TD: a request to read mod_c and mod_d in full overflowed
// after both reads, and the split-turn checkpoint summarized mod_c's read from
// its first 2000 characters. Only mod_c_h05 survived; the answer took h15/h25
// from mod_d, still in context.
describe("split-turn checkpoint input keeps a whole read the summarizer can fit", () => {
	let faux: ReturnType<typeof registerEngineFauxProvider>;
	beforeEach(() => {
		faux = registerEngineFauxProvider({ api: "summary-tool-results-fixture", models: [{ id: "summary" }] });
	});
	afterEach(() => faux.unregister());

	const modC = library("mod_c", { 5: 31, 15: 74, 25: 83 });
	const modD = library("mod_d", { 5: 20, 15: 84, 25: 53 });
	const entries = chain([
		message("ask", "user", {
			text: "Read src/mod_c.ts and src/mod_d.ts in full, then list the h05/h15/h25 multipliers.",
		}),
		...read("c", "mod_c", modC),
		...read("d", "mod_d", modD),
	]);

	async function summaryInput(contextWindow: number): Promise<{ text: string; tokens: number }> {
		const resolved = faux.getModel("summary");
		ok(resolved);
		const model = { ...resolved, contextWindow, maxTokens: 4096 };
		let text = "";
		let tokens = 0;
		const result = await compact({
			entries,
			model,
			keepRecentTokens: 1000,
			requireFit: true,
			preserveUserTurnId: "ask",
			summarize: async ({ systemPrompt, userText }) => {
				text += userText;
				tokens += estimateAgentContextTokens({
					systemPrompt,
					messages: [{ role: "user", content: userText, timestamp: 0 }],
				});
				return { text: syntheticCompactionSummary("List the multipliers") };
			},
		});
		ok(result.isSplitTurn, "the cut keeps mod_d's read and summarizes mod_c's");
		return { text, tokens };
	}

	it("sends the whole read when it fits the summarizer's window", async () => {
		ok(modC.indexOf("x * 74") > 2000, "the fact sits past the old cap");
		const { text } = await summaryInput(200_000);
		match(text, /x \* 74 \+ 15/);
		match(text, /x \* 83 \+ 25/);
		doesNotMatch(text, /more characters not shown here; the assistant read this result in full/);
	});

	it("sends a code read that would be clipped on a small window as its signatures", async () => {
		// Output room is half the 4000 window; the estimate gets a 20% margin.
		const { text, tokens } = await summaryInput(4000);
		ok(tokens <= (4000 - 2000) * 0.8, `${tokens} estimated tokens`);
		// CTX-17: every declaration survives, the first and the last, where a head-and-tail clip dropped those between.
		match(
			text,
			/\[Signatures only: 30 function bodies omitted to fit the summary; the assistant read this result in full\]/,
		);
		for (const n of ["01", "15", "30"]) match(text, new RegExp(`export function mod_c_h${n}\\(x: number\\): number \\{`));
		match(text, /\t\/\* 3 lines of body omitted \*\/\n\}/);
		doesNotMatch(text, /x \* 31 \+ 5|more characters not shown here/);
	});

	// CTX-6: a read the earlier checkpoint kept live reaches the next summary through <previous-context>,
	// which still cut every body at 2000 characters whatever the summarizer's window.
	it("sends a prior checkpoint's retained read whole when it fits", async () => {
		const resolved = faux.getModel("summary");
		ok(resolved);
		let text = "";
		await compact({
			entries: chain([
				message("old", "user", { text: "Start the multiplier audit." }),
				message("old-reply", "assistant", { text: "Started." }),
				message("ask", "user", { text: "Read src/mod_c.ts in full." }),
				...read("c", "mod_c", modC),
				message("c-reply", "assistant", { text: "Read mod_c." }),
				{
					kind: "compactionSummary",
					turnId: "checkpoint",
					parentTurnId: null,
					timestamp,
					summary: syntheticCompactionSummary("Audit the multipliers"),
					tokensBefore: 9000,
					firstKeptTurnId: "ask",
				},
				message("ask-d", "user", { text: "Now read src/mod_d.ts in full." }),
				...read("d", "mod_d", modD),
				message("d-reply", "assistant", { text: "Read mod_d." }),
				message("list", "user", { text: "List the h05/h15/h25 multipliers." }),
			]),
			model: { ...resolved, contextWindow: 200_000, maxTokens: 4096 },
			keepRecentTokens: 100,
			requireFit: true,
			summarize: async ({ userText }) => {
				text += userText;
				return { text: syntheticCompactionSummary("List the multipliers") };
			},
		});
		match(text, /<previous-context>[\s\S]*x \* 74 \+ 15[\s\S]*<\/previous-context>/);
		doesNotMatch(text, /more characters not shown here/);
	});

	// bt3 RV-G: one oversized read was summarized before any model call saw it, under a marker
	// and template saying the assistant read it in full, and the answer was made up.
	it("marks a read no assistant message followed as clipped before it was read", async () => {
		const resolved = faux.getModel("summary");
		ok(resolved);
		let text = "";
		await compact({
			entries: chain([
				message("ask", "user", { text: "Read src/mod_c.ts in full." }),
				...read("c", "mod_c", modC.repeat(60)),
				{ kind: "custom", turnId: "note", parentTurnId: null, timestamp, customType: "fixture-note" },
			]),
			model: { ...resolved, contextWindow: 65_536, maxTokens: 4096 },
			keepRecentTokens: 1000,
			requireFit: true,
			summarize: async ({ userText }) => {
				text += userText;
				return { text: syntheticCompactionSummary("Read mod_c") };
			},
		});
		match(text, /more characters not shown here; clipped before the assistant read it, so a narrow re-read is expected/);
		doesNotMatch(text, /read this result in full|was read in full by the assistant/);
	});

	// u10: a capped summary on a 32K window was sized to the window's edge in PanCode's estimate. The wire's clamp keeps
	// its 4096-token margin past a chars/3.5 count, so a request naming 2461 output tokens went out with 983, below
	// the checkpoint floor.
	it("sizes a capped summary so the wire still sends the output it names", async () => {
		const resolved = faux.getModel("summary");
		ok(resolved);
		const prose = (n: number) =>
			`Turn ${n}: reviewed the retry ledger, the cache keys and the queue drain order; ${"noted the edge cases and the fallback paths. ".repeat(80)}`;
		const history: SessionEntry[] = [];
		for (let n = 0; n < 15; n++)
			history.push(message(`u${n}`, "user", { text: prose(n) }), message(`a${n}`, "assistant", { text: prose(n) }));
		const sent: { systemPrompt: string; userText: string; maxTokens: number }[] = [];
		await compact({
			entries: chain([...history, message("last", "user", { text: "Summarize the review." })]),
			model: { ...resolved, contextWindow: 32_768, maxTokens: 8192 },
			keepRecentTokens: 1000,
			requireFit: true,
			summaryOutputCap: 2461,
			summarize: async ({ systemPrompt, userText, maxTokens }) => {
				ok(maxTokens !== undefined, "a capped summary names its output");
				sent.push({ systemPrompt, userText, maxTokens });
				return { text: syntheticCompactionSummary("Summarize the review") };
			},
		});
		ok(sent.length > 0);
		for (const { systemPrompt, userText, maxTokens } of sent) {
			const wire = clampMaxTokensToContext(
				{ contextWindow: 32_768 } as never,
				{ systemPrompt, messages: [{ role: "user", content: userText, timestamp: 0 }] } as never,
				maxTokens,
			);
			ok(wire >= maxTokens, `wire allows ${wire} of the ${maxTokens} output tokens the summary names`);
		}
	});

	// rev residual on u10: the live-prefix fit counted the messages after the last request at chars/4, while Pi's
	// clamp counts the newest usage plus chars/3.5 past it. A summary at the edge lost about an eighth of that part
	// from the output it names; a capped fit now takes the larger count (A4).
	it("fits a capped live-prefix summary on the count the wire's clamp reads", async () => {
		const resolved = faux.getModel("summary");
		ok(resolved);
		const window = 50_000;
		const model = { ...resolved, contextWindow: window, maxTokens: 8192 };
		// The live request's route: a cached prefix whose model matches the summary model.
		const route = { ...model, api: "openai-responses", cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 } };
		const usage = { input: 10_000, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 10_050 };
		const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const summary = syntheticCompactionSummary("Summarize the review");
		faux.setResponses(
			Array.from({ length: 4 }, () => (_context, _options, _state, resolvedModel) => ({
				role: "assistant",
				content: [{ type: "text", text: summary }],
				api: resolvedModel.api,
				provider: resolvedModel.provider,
				model: resolvedModel.id,
				stopReason: "stop",
				timestamp: Date.now(),
				usage: { ...usage, cost: zero },
			})),
		);
		const prose = (n: number) =>
			`Turn ${n}: reviewed the retry ledger, the cache keys and the queue drain order; ${"noted the edge cases and the fallback paths. ".repeat(80)}`;
		const history: SessionEntry[] = [];
		for (let n = 0; n < 40; n++)
			history.push(message(`u${n}`, "user", { text: prose(n) }), message(`a${n}`, "assistant", { text: prose(n) }));
		const sent: Message[] = [{ role: "user", content: [{ type: "text", text: "Read the log." }], timestamp: 1 }];
		const run = async (logRepeats: number) => {
			const live: Message[] = [
				...sent,
				{
					role: "assistant",
					content: [{ type: "toolCall", id: "log", name: "read", arguments: { path: "build.log" } }],
					api: route.api,
					provider: route.provider,
					model: route.id,
					stopReason: "toolUse",
					timestamp: 2,
					usage: { ...usage, cost: zero },
				},
				{
					role: "toolResult",
					toolCallId: "log",
					toolName: "read",
					content: [{ type: "text", text: "step ok; cache warm; queue drained. ".repeat(logRepeats) }],
					isError: false,
					timestamp: 3,
				},
			];
			const prepared = await prepareInPrefixSummary(
				{ state: { model: route, messages: live }, convertToLlm: async (m: Message[]) => m } as never,
				{
					request: { model: route as never, context: { messages: sent }, options: {} },
					sentAt: Date.now(),
					promptTokens: usage.input,
					cachedTokens: 0,
				},
				{ free: false },
			);
			ok(typeof prepared === "object", String(prepared));
			const streamed: { tail: string; maxTokens: number }[] = [];
			await compact({
				entries: chain([...history, message("last", "user", { text: "Summarize the review." })]),
				model,
				keepRecentTokens: 1000,
				requireFit: true,
				summaryOutputCap: 2461,
				livePrefix: async () => ({
					...prepared,
					stream: (tail, options) => {
						ok(options.maxTokens !== undefined, "a capped summary names its output");
						streamed.push({ tail, maxTokens: options.maxTokens });
						const events = createAssistantMessageEventStream();
						const reply = {
							role: "assistant" as const,
							content: [{ type: "text" as const, text: summary }],
							api: route.api,
							provider: route.provider,
							model: route.id,
							stopReason: "stop" as const,
							timestamp: 4,
							usage: { ...usage, cost: zero },
						};
						queueMicrotask(() => {
							events.push({ type: "done", reason: "stop", message: reply });
							events.end(reply);
						});
						return events;
					},
				}),
			});
			for (const { tail, maxTokens } of streamed) {
				const context: Context = {
					messages: [...live, { role: "user", content: [{ type: "text", text: tail }], timestamp: 4 }],
				};
				const wire = clampMaxTokensToContext({ contextWindow: window } as never, context as never, maxTokens);
				ok(wire >= maxTokens, `wire allows ${wire} of the ${maxTokens} output tokens the live summary names`);
			}
			return streamed.length;
		};
		// A log that fits on both counts rides the cached prefix.
		strictEqual(await run(1500), 1);
		// One that fits only at chars/4 (about 42.2K of 50K against Pi's 46.8K) goes portable.
		strictEqual(await run(3500), 0);
	});
});
