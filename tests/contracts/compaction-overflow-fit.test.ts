// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import { Type } from "typebox";
import type { ContextFoldPayload } from "../../src/core/telemetry/live-events.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import type { BudgetInspection } from "../../src/domains/context/budget/inspection.js";
import {
	EMPTY_CAPABILITIES,
	type ProvidersContract,
	type RuntimeDescriptor,
} from "../../src/domains/providers/index.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { registerPancodeApiProviders } from "../../src/engine/apis/index.js";
import type { Model } from "../../src/engine/types.js";
import { createProductionAutoCompact } from "../../src/entry/orchestrator.js";
import { type ChatLoopEvent, createChatLoop } from "../../src/session-control/chat-loop.js";
import { replayCurrentSession } from "../../src/session-control/session-restore.js";
import { createContextTool } from "../../src/tools/context/index.js";
import { createRegistry } from "../../src/tools/registry.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";
import { createLoopTestSettings } from "../harness/session-loop-fixture.js";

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

describe("overflow fit pins the admitted request", () => {
	beforeEach(() => registerPancodeApiProviders());
	useScratchProject("overflow-fit-pin-");

	/** drv-cf3a: a 32768-token window, four station logs of about 8.6 KB, then a 40 KB manual. */
	const WINDOW = 32_768;
	const OUTPUT_SAFETY = 4_096;

	const body = (title: string, chars: number): string => {
		let text = `# ${title}\n\n`;
		for (let line = 1; text.length < chars; line += 1)
			text += `- entry ${String(line).padStart(3, "0")}: reading ${(line * 7919) % 100_000} on sensor kernel mesh latency\n`;
		return text.slice(0, chars);
	};

	const FILES: Record<string, string> = {
		"notes/station-1.md": body("Station ALDER maintenance log", 8_643),
		"notes/station-2.md": body("Station BIRCH maintenance log", 8_520),
		"notes/station-3.md": body("Station CEDAR maintenance log", 8_610),
		"notes/station-4.md": body("Station DOGWOOD maintenance log", 8_655),
		"bignotes/manual.md": body("Operations manual", 40_008),
	};
	const connection = {
		id: "litellm",
		runtime: "litellm",
		url: "http://fixture.invalid:4000",
		cache: { retention: "none" as const },
	};
	const model = litellm.synthesizeModel(connection, "cf3a-model", null) as Model<"openai-completions">;

	interface WireRequest {
		maxTokens: number;
		chars: number;
		body: string;
	}

	/** One read per scripted path, or all of them in one parallel batch, then an answer; each request's `max_tokens` and size are kept. */
	function transport(
		paths: ReadonlyArray<string>,
		{
			recalls = 0,
			charsPerToken = 3.3,
			parallel = false,
			rounds,
		}: {
			recalls?: number;
			charsPerToken?: number;
			parallel?: boolean;
			rounds?: ReadonlyArray<ReadonlyArray<string>>;
		} = {},
	) {
		const requests: WireRequest[] = [];
		const called: string[] = [];
		let reads = 0;
		let step = 0;
		let recalled = false;
		const encoder = new TextEncoder();
		const fetch: typeof globalThis.fetch = async (_url, init) => {
			const raw = String(init?.body);
			const parsed = JSON.parse(raw) as { max_tokens?: number; max_completion_tokens?: number };
			requests.push({ maxTokens: parsed.max_completion_tokens ?? parsed.max_tokens ?? -1, chars: raw.length, body: raw });
			const choice = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
				id: "fixture",
				object: "chat.completion.chunk",
				model: model.id,
				choices: [{ index: 0, delta, finish_reason }],
			});
			const round = rounds ? (rounds[step++] ?? []) : parallel && reads === 0 ? paths : paths.slice(reads, reads + 1);
			const next = round[0];
			const batch = next === undefined && recalls > 0 && !recalled;
			if (batch) recalled = true;
			const tool = next !== undefined || batch;
			reads += round.length;
			called.push(...round);
			const prompt = Math.ceil(raw.length / charsPerToken);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					const send = (payload: Record<string, unknown>) =>
						controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
					if (tool) {
						send(
							choice({
								role: "assistant",
								reasoning_content: `The next file in the operator's order is ${next}; one read, in full. `.repeat(4),
							}),
						);
						const calls = batch
							? Array.from({ length: recalls }, (_, i) => ({
									index: i,
									id: `recall_${i + 1}`,
									type: "function",
									function: { name: ToolNames.Context, arguments: JSON.stringify({ scope: "recall", ref: `r${i + 1}` }) },
								}))
							: round.map((p, i) => ({
									index: i,
									id: `call_${called.length - round.length + i + 1}`,
									type: "function",
									function: { name: "read", arguments: JSON.stringify({ path: p }) },
								}));
						send(choice({ role: "assistant", tool_calls: calls }));
					} else {
						send(choice({ role: "assistant", content: "done" }));
					}
					send(choice({}, tool ? "tool_calls" : "stop"));
					send({
						id: "fixture",
						object: "chat.completion.chunk",
						model: model.id,
						choices: [],
						usage: { prompt_tokens: prompt, completion_tokens: 20, total_tokens: prompt + 20 },
					});
					controller.enqueue(encoder.encode("data: [DONE]\n\n"));
					controller.close();
				},
			});
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		};
		return { fetch, requests, called };
	}

	function harness(
		wire: ReturnType<typeof transport>,
		files: Record<string, string> = FILES,
		{
			window = WINDOW,
			protectLastSteps = 3,
			api,
			recall = false,
			summaryError,
			baseUrl,
		}: {
			window?: number;
			protectLastSteps?: number;
			api?: "copilot-sdk";
			recall?: boolean;
			summaryError?: string;
			baseUrl?: string;
		} = {},
	) {
		const settings = createLoopTestSettings((s) => {
			s.routes.main = `${connection.id}/${model.id}:low`;
			s.context.workingSet.protectLastSteps = protectLastSteps;
			s.context.workingSet.target = 0.6;
			s.context.compaction.threshold = 0.8;
			s.connections = [
				{ ...connection, defaultModel: model.id, capabilities: { contextWindow: window } },
			] as typeof s.connections;
		});
		const runtime: RuntimeDescriptor = {
			...litellm,
			auth: "none",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true, contextWindow: window, maxTokens: window },
			synthesizeModel: () => ({
				...model,
				...(api ? { api, provider: api } : {}),
				...(baseUrl ? { baseUrl } : {}),
				reasoning: true,
				input: ["text"],
				contextWindow: window,
				maxTokens: window,
			}),
		};
		const context = dispatchStubContext({ settings, runtime });
		const session = createSessionBundle(context).contract;
		const safety = context.getContract("safety");
		ok(safety);
		const registry = createRegistry({ safety, autonomy: () => "yolo" });
		registry.register({
			name: ToolNames.Read,
			description: "Reads a fixture file in full",
			parameters: Type.Object({
				path: Type.String(),
				offset: Type.Optional(Type.Number()),
				limit: Type.Optional(Type.Number()),
			}),
			baseActionClass: "read",
			metadata: {
				objective: "Read a fixture file.",
				uiLabel: "Read",
				resultSizePolicy: { kind: "bounded", maxBytes: 196_608 },
			},
			run: async (args) => {
				const text = files[String(args.path)] ?? "missing";
				const start = typeof args.offset === "number" ? args.offset : 1;
				const output =
					typeof args.offset === "number"
						? text
								.split("\n")
								.slice(start - 1, start - 1 + Number(args.limit))
								.join("\n")
						: text;
				return {
					kind: "ok",
					output,
					details: { readRange: { startLine: start, endLine: start + output.split("\n").length - 1, partialLine: false } },
				};
			},
		});
		let inspectLiveBudget: (() => BudgetInspection) | undefined;
		if (recall)
			registry.register({
				...createContextTool({
					getContextBudget: () => inspectLiveBudget?.() ?? { status: "unavailable", reason: "no loop yet" },
					session: {
						hasSession: () => session.current() !== null,
						readEntries: () => session.readEntries(),
						activeLeafTurnId: () => {
							const meta = session.current();
							return meta ? (session.leafId(meta.id) ?? undefined) : undefined;
						},
						appendEntry: (entry) => session.appendEntry(entry),
					},
				}),
				metadata: {
					objective: "Recall an evicted body.",
					uiLabel: "Context",
					resultSizePolicy: { kind: "bounded", maxBytes: 196_608 },
				},
			});
		const events: ChatLoopEvent[] = [];
		const folds: ContextFoldPayload[] = [];
		context.bus.subscribe("context.fold", (fold) => {
			folds.push(fold);
		});
		const piCounts: number[] = [];
		const published: Array<number | null> = [];
		let publishedInput: () => number | null = () => null;
		let summaries = 0;
		const providers = context.getContract("providers") as ProvidersContract;
		const journals = createSessionJournals(pancodeStateDir(), () => {
			throw new Error("fixture journal unavailable");
		});
		const loop = createChatLoop({
			telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
			getSettings: () => settings,
			providers,
			knownConnections: () => new Set([connection.id]),
			session,
			readSessionEntries: () => (session.current() ? session.readEntries() : []),
			toolRegistry: registry,
			bus: context.bus,
			autoCompact: createProductionAutoCompact(
				session,
				() => settings,
				providers,
				undefined,
				async () => {
					summaries += 1;
					if (summaryError !== undefined) throw new Error(summaryError);
					return { text: syntheticCompactionSummary("checkpoint") };
				},
			),
			createAgent: (options) =>
				createEngineAgent({
					...options,
					transcriptStreamFn: (requestModel, requestContext, requestOptions) => {
						piCounts.push(requestContext.messages.reduce((sum, m) => sum + estimateMessageTokens(m as never), 0));
						published.push(publishedInput());
						return (
							options?.transcriptStreamFn ??
							(() => {
								throw new Error("no transcript stream");
							})
						)(requestModel, requestContext, {
							...requestOptions,
							apiKey: "fixture",
							fetch: (...args: Parameters<typeof globalThis.fetch>) => wire.fetch(...args),
						});
					},
				}),
		});
		publishedInput = () => loop.liveBudget().inputTokens;
		inspectLiveBudget = () => loop.inspectLiveBudget();
		loop.onEvent((event) => events.push(event));
		return {
			settings,
			session,
			events,
			piCounts,
			published,
			folds,
			summaries: () => summaries,
			notices: () => events.flatMap((event) => (event.type === "notice" ? [(event as { text?: string }).text ?? ""] : [])),
			settledTurns: async () => {
				await journals.flush();
				const sessionId = session.current()?.id;
				ok(sessionId);
				const read = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), sessionId));
				return read.records.flatMap(({ record }) => (record.k === "turn.settled" ? [record.data] : []));
			},
			close: async () => {
				loop.dispose();
				await loop.whenSettled();
				await session.close();
			},
			submit: async (prompt: string) => {
				await loop.submit(prompt);
				await loop.whenSettled();
			},
			resume: (id: string) => {
				session.resume(id);
				replayCurrentSession({ session, chat: loop, readEntries: () => session.readEntries() }, id);
			},
		};
	}

	type Fixture = ReturnType<typeof harness>;

	async function withHarness<T>(live: Fixture, run: (live: Fixture) => Promise<T>): Promise<T> {
		try {
			return await run(live);
		} finally {
			await live.close();
		}
	}

	const refusals = (notices: ReadonlyArray<string>) =>
		notices.filter((text) => /refused this request|overflow persisted|exceeds the available context window/.test(text));

	function withOversizedManual(
		manual: string,
		run: (live: Fixture, wire: ReturnType<typeof transport>) => Promise<void>,
	) {
		const files = { ...FILES, "bignotes/manual.md": manual };
		const wire = transport(["notes/station-1.md", "bignotes/manual.md"]);
		return withHarness(harness(wire, files), async (live) => {
			// The default 64 KB result cap would shape the read below the window; an operator can raise it.
			live.settings.context.toolResultMaxBytes = 262_144;
			await live.submit("Read notes/station-1.md, then bignotes/manual.md in full, then say done.");
			await run(live, wire);
		});
	}

	function assistantErrors(live: Fixture) {
		return live.events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error"
				? [event.message.errorMessage ?? ""]
				: [],
		);
	}

	it("drv-cf3a D-A: a protected read larger than the window is cut to fit and the turn goes on (bt-47)", {
		timeout: 30_000,
	}, async () => {
		await withOversizedManual(body("Operations manual", 140_000), async (live, wire) => {
			deepStrictEqual(assistantErrors(live), [], "the guard bounds the read instead of ending the turn");
			deepStrictEqual(refusals(live.notices()), []);
			strictEqual(wire.requests.length, 3, "both reads and the answer reach the provider");
			const last = wire.requests.at(-1);
			// The model is told which lines were cut, on line ends, so it can read exactly those again (o7 live w64k run).
			const told =
				/\[PanCode cut lines (\d+)-(\d+) out of this read bignotes\/manual\.md result, keeping (\d+) of its 140000 characters /u.exec(
					last?.body ?? "",
				);
			ok(told, "the model is told which lines were cut");
			const [first, cutLast, shown] = [Number(told[1]), Number(told[2]), told[3]];
			ok(first > 3 && cutLast > first, `lines ${first}-${cutLast}`);
			const entry = (line: number) => {
				const n = line - 2;
				return `- entry ${String(n).padStart(3, "0")}: reading ${(n * 7919) % 100_000} on sensor kernel mesh latency`;
			};
			ok(
				last?.body.includes(
					`${entry(first - 1)}\\n\\n[PanCode cut lines ${first}-${cutLast} out of this read bignotes/manual.md result, keeping ${shown} of its 140000 characters from its start and end, so the request fits the ${WINDOW}-token context window. Nothing was refused: read lines ${first}-${cutLast} in your next calls with offset=${first} and a smaller limit instead of repeating this call. Any line counts or next offset below describe the read before this cut.]\\n\\n${entry(cutLast + 1)}\\n`,
				),
				"the note sits between the last line kept from the start and the first line kept from the end",
			);
			ok((last?.maxTokens ?? 0) >= OUTPUT_SAFETY, `max_tokens ${last?.maxTokens}`);
			ok(
				live
					.notices()
					.some((text) => text.startsWith("[PanCode] The read bignotes/manual.md result (140000 characters) did not fit")),
				"the operator is told",
			);
			const [settled] = await live.settledTurns();
			strictEqual(settled?.stopReason, "stop");
			// Only the outgoing request is cut; the session record keeps the whole read.
			const kept = live.session
				.readEntries()
				.some(
					(entry) => entry.kind === "message" && entry.role === "tool_result" && JSON.stringify(entry).length > 140_000,
				);
			ok(kept, "the session keeps the full result");
		});
	});

	it("a cut result with no line ends to cut on keeps its start and end by characters and says so", {
		timeout: 30_000,
	}, async () => {
		await withOversizedManual("0123456789".repeat(14_000), async (live, wire) => {
			const told =
				/\[PanCode cut this read bignotes\/manual\.md result from 140000 to (\d+) characters, keeping its start and end, so the request fits the 32768-token context window\. Nothing was refused: ask for the part you need in narrower ranges \(an offset and limit, or filtered output\) in your next calls instead of repeating this call\. Any counts or next offset below describe the result before this cut\.\]/u.exec(
					wire.requests.at(-1)?.body ?? "",
				);
			ok(told && Number(told[1]) < 140_000, "the model is told the characters kept");
			const [settled] = await live.settledTurns();
			strictEqual(settled?.stopReason, "stop");
		});
	});

	it("bt-r5 R4: one batch of 8 parallel reads larger than a 25000-token window is cut to fit and the turn goes on", {
		timeout: 30_000,
	}, async () => {
		const files: Record<string, string> = {};
		for (let part = 1; part <= 8; part += 1) files[`part_0${part}.py`] = body(`Part ${part}`, 15_700);
		const wire = transport(Object.keys(files), { parallel: true });
		await withHarness(harness(wire, files, { window: 25_000 }), async (live) => {
			await live.submit("Read all eight part files at once, then say done.");
			deepStrictEqual(assistantErrors(live), [], "the guard bounds the batch instead of ending the turn");
			strictEqual(wire.requests.length, 2, "the batch and the answer reach the provider");
			const cut = Object.keys(files).filter((path) =>
				wire.requests.at(-1)?.body.includes(`out of this read ${path} result, keeping `),
			);
			ok(cut.length > 4, `more than four reads cut: ${cut.join(", ")}`);
			const [settled] = await live.settledTurns();
			strictEqual(settled?.stopReason, "stop");
		});
	});
});
