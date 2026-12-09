// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { type Context, createAssistantMessageEventStream, type Message, type Tool } from "@earendil-works/pi-ai";
import { clampMaxTokensToContext } from "@earendil-works/pi-ai/api/simple-options";
import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { ExtensionObservationV2 } from "@pancode/sdk/extension";
import { parseExtensionToolResult } from "@pancode/sdk/pack";
import { Type } from "typebox";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { ModelTier } from "../../src/core/model-tier.js";
import type { ContextFoldPayload } from "../../src/core/telemetry/live-events.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir, resolvePancodeDirs } from "../../src/core/xdg.js";
import type { BudgetInspection } from "../../src/domains/context/budget/inspection.js";
import { batchOutgrowsRoom } from "../../src/domains/context/fold/pressure.js";
import {
	createExtensionRuntimeHookBridge,
	type ExtensionRuntimeHookExecutor,
} from "../../src/domains/extensions/runtime-hook-bridge.js";
import { installExtension, listInstalledExtensions } from "../../src/domains/extensions/state.js";
import { compactionFailureOf } from "../../src/domains/memory/compaction/checkpoint-validation.js";
import { compact } from "../../src/domains/memory/compaction/compact.js";
import { runCompactionFlow } from "../../src/domains/memory/compaction/flow.js";
import { hostCheckpoint } from "../../src/domains/memory/compaction/ledger-extract.js";
import type { CompactionCallObservation } from "../../src/domains/memory/compaction/types.js";
import {
	buildLivePrefixUserText,
	buildTurnPrefixUserText,
	buildUserText,
	COMPACTION_SYSTEM_PROMPT,
	COMPACTION_TURN_PREFIX_PROMPT_TEMPLATE,
} from "../../src/domains/memory/compaction-prompts.js";
import type { MiddlewareContract, MiddlewareHookInput } from "../../src/domains/middleware/index.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import {
	EMPTY_CAPABILITIES,
	type ProvidersContract,
	type RuntimeDescriptor,
} from "../../src/domains/providers/index.js";
import openaiCodex from "../../src/domains/providers/runtimes/cloud/openai-codex.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { serializeConversation } from "../../src/domains/session/compaction/branch-summary.js";
import { findCutPoint } from "../../src/domains/session/compaction/cut-point.js";
import { estimateTokens } from "../../src/domains/session/compaction/tokens.js";
import { estimateAgentContextTokens } from "../../src/domains/session/context-accounting.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import { type MessageEntry, type SessionEntry, SKILL_CONTEXT_STATE } from "../../src/domains/session/entries.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { storeToolDetail } from "../../src/domains/session/tool-details.js";
import { readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { engineMainStreamSimple, registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { registerPancodeApiProviders } from "../../src/engine/apis/index.js";
import { LOCAL_CONTEXT_OVERFLOW_PREFIX } from "../../src/engine/apis/output-budget.js";
import { normalizeContext } from "../../src/engine/context.js";
import { type MainRequestRecord, prepareInPrefixSummary } from "../../src/engine/in-prefix-summary.js";
import { sessionCurrentPath } from "../../src/engine/session.js";
import type { EngineAgent as Agent, AgentEvent, AgentMessage, EngineModel, Model } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createProductionAutoCompact } from "../../src/entry/orchestrator.js";
import { type ChatLoopEvent, type CreateChatLoopDeps, createChatLoop } from "../../src/session-control/chat-loop.js";
import { buildModelReplayAgentMessagesFromTurns } from "../../src/session-control/model-session-replay.js";
import { replayCurrentSession } from "../../src/session-control/session-restore.js";
import { createStepStartTracker } from "../../src/session-control/step-start.js";
import { createContextTool } from "../../src/tools/context/index.js";
import { createDetailTool } from "../../src/tools/detail.js";
import { createDispatchTool } from "../../src/tools/dispatch.js";
import { subscribeExtensionObservations } from "../../src/tools/extension-observations.js";
import { buildExtensionRuntimeToolSpecs, ensureDetailTool } from "../../src/tools/extension-runtime-tools.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import { createMonitorTool } from "../../src/tools/monitor.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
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

const timestamp = "2026-11-07T00:00:00.000Z";

function message(turnId: string, role: MessageEntry["role"], payload: unknown): MessageEntry {
	return { kind: "message", turnId, parentTurnId: null, timestamp, role, payload };
}

function chain(entries: SessionEntry[]): SessionEntry[] {
	return entries.map((entry, index) => ({ ...entry, parentTurnId: entries[index - 1]?.turnId ?? null }));
}

describe("overflow fit pins the admitted request", () => {
	beforeEach(() => registerPancodeApiProviders());
	useScratchProject("overflow-fit-pin-");

	/** drv-cf3a: a 32768-token window, four station logs of about 8.6 KB, then a 40 KB manual. */
	const WINDOW = 32_768;

	const OUTPUT_SAFETY = 4_096;

	const body = (title: string, chars: number): string => {
		const head = `# ${title}\n\n`;
		let text = head;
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

	const READS = Object.keys(FILES);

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
		const fetch: typeof globalThis.fetch = async (_url, init) => {
			const raw = String(init?.body);
			const parsed = JSON.parse(raw) as { max_tokens?: number; max_completion_tokens?: number };
			requests.push({ maxTokens: parsed.max_completion_tokens ?? parsed.max_tokens ?? -1, chars: raw.length, body: raw });
			const encoder = new TextEncoder();
			const call = (index: number, id: string, name: string, args: Record<string, unknown>) => ({
				index,
				id,
				type: "function",
				function: { name, arguments: JSON.stringify(args) },
			});
			const choice = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
				id: "fixture",
				object: "chat.completion.chunk",
				model: model.id,
				choices: [{ index: 0, delta, finish_reason }],
			});
			const round = rounds ? (rounds[step++] ?? []) : parallel && reads === 0 ? paths : paths.slice(reads, reads + 1);
			const next = round[0];
			// drv-f1r: after the reads, one batch recalls r1..rN, as Haiku did on the reruns.
			const batch = next === undefined && recalls > 0 && !recalled;
			if (batch) recalled = true;
			const tool = next !== undefined || batch;
			reads += round.length;
			called.push(...round);
			// A provider tokenizer near 3.3 characters a token, as drv-cf3a's measured about 27.2k for this request.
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
							? Array.from({ length: recalls }, (_, i) =>
									call(i, `recall_${i + 1}`, ToolNames.Context, { scope: "recall", ref: `r${i + 1}` }),
								)
							: round.map((path, i) => call(i, `call_${called.length - round.length + i + 1}`, "read", { path }));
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
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		settings.chat.connection = connection.id;
		settings.chat.model = model.id;
		settings.chat.thinkingLevel = "low";
		settings.context.workingSet.protectLastSteps = protectLastSteps;
		settings.context.workingSet.target = 0.6;
		settings.context.compaction.threshold = 0.8;
		settings.connections = [
			{ ...connection, defaultModel: model.id, capabilities: { contextWindow: window } },
		] as typeof settings.connections;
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
			// The production read's own ceiling, about 192 KB.
			metadata: {
				objective: "Read a fixture file.",
				uiLabel: "Read",
				resultSizePolicy: { kind: "bounded", maxBytes: 196_608 },
			},
			// The production read's readRange rides along, so a cut can name the lines it removed.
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
				const endLine = start + output.split("\n").length - 1;
				return { kind: "ok", output, details: { readRange: { startLine: start, endLine, partialLine: false } } };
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
		loop.onEvent((event) => {
			events.push(event);
		});
		const notices = () =>
			events.flatMap((event) => (event.type === "notice" ? [(event as { text?: string }).text ?? ""] : []));
		/** The turn.settled records the session journaled. */
		const settledTurns = async () => {
			await journals.flush();
			const sessionId = session.current()?.id;
			ok(sessionId);
			const read = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), sessionId));
			return read.records.flatMap(({ record }) => (record.k === "turn.settled" ? [record.data] : []));
		};
		const close = async () => {
			loop.dispose();
			await loop.whenSettled();
			await session.close();
		};
		const submit = async (prompt: string) => {
			await loop.submit(prompt);
			await loop.whenSettled();
		};
		const resume = (id: string) => {
			session.resume(id);
			replayCurrentSession({ session, chat: loop, readEntries: () => session.readEntries() }, id);
		};
		return {
			settings,
			session,
			submit,
			resume,
			events,
			notices,
			close,
			piCounts,
			published,
			folds,
			summaries: () => summaries,
			settledTurns,
		};
	}

	const A1_ASK = `Read ${READS.join(", ")} in order, one read per round, each in full, then say done.\n\n${"Read guidance for the station fixture. ".repeat(700)}`;

	// drv-cf3a's b1 was a dispatch brief of about this size.
	const B1_ASK = [
		"Call the dispatch tool exactly once with a fork-mode worker and this task.",
		'Step 1: call the context tool with scope "recall" and ref "r1" and copy its full result text verbatim into your report.',
		"Step 2: using only the read tool, one read call per round, each in full with no offset or limit, read bignotes/pump-1.md, then bignotes/pump-2.md, then bignotes/pump-3.md.",
		"Step 3: read notes/station-5.md with offset 1 and limit 30, then in the next round read notes/station-5.md again with exactly the same offset 1 and limit 30.",
		'Step 4: call the grep tool with pattern "ALDER" and path "notes/station-5.md", then in the next round call the grep tool again with the identical pattern and path.',
		"Step 5: report (a) the verbatim result of step 1, (b) the seal serial for pump 1, (c) the grep result. Do not write any files and do not call the artifact tool.",
		"Do not read files yourself. When the worker returns, reply with its full report verbatim.",
	].join("\n");

	/**
	 * Every request the provider saw left the 4096-token output floor, the last one is the request Pi counts, and the
	 * published view priced it on that same figure (CF-6 r2 item 2).
	 */
	function assertAdmitted(
		wire: ReturnType<typeof transport>,
		piCounts: ReadonlyArray<number>,
		published: ReadonlyArray<number | null>,
	): number {
		assertOutputRoom(wire.requests);
		const last = wire.requests.at(-1);
		ok(last);
		// Below the model ceiling the wire's max_tokens is the window less the input Pi's clamp read and its 4096 margin.
		const pinned = WINDOW - OUTPUT_SAFETY - last.maxTokens;
		// A4 pins max(fold count, Pi's count): after a fold the fold's carried anchor can be the larger of the two.
		ok(pinned >= (piCounts.at(-1) ?? Number.POSITIVE_INFINITY), `Pi's clamp read ${pinned}, below Pi's own count`);
		strictEqual(published.at(-1), pinned, "the published view showed the figure admission and Pi's clamp read");
		ok(pinned + 8_192 <= WINDOW, `admitted input ${pinned} fits the window with the reserve`);
		return pinned;
	}

	/**
	 * One requireFit summary clears the manual's overflow without cutting a protected read,
	 * and the request after it carries the manual in full.
	 */
	function assertSummaryFit(live: ReturnType<typeof harness>, wire: ReturnType<typeof transport>): void {
		strictEqual(live.summaries(), 1, "the requireFit summary ends the overflow");
		const next = wire.requests.at(-1)?.body ?? "";
		ok(next.includes(JSON.stringify(FILES["bignotes/manual.md"]).slice(1, -1)), "the next request carries the manual");
	}

	type Fixture = ReturnType<typeof harness>;

	async function withHarness<T>(live: Fixture, run: (live: Fixture) => Promise<T>): Promise<T> {
		try {
			return await run(live);
		} finally {
			await live.close();
		}
	}

	function assertDone(entries: ReturnType<Fixture["session"]["readEntries"]>) {
		const answer = entries.at(-2);
		strictEqual(answer?.kind === "message" ? (answer.payload as { text?: string }).text : undefined, "done");
	}

	function assertOutputRoom(requests: WireRequest[]) {
		for (const request of requests) ok(request.maxTokens >= OUTPUT_SAFETY, `max_tokens ${request.maxTokens}`);
	}

	const refusals = (notices: ReadonlyArray<string>) =>
		notices.filter((text) => /refused this request|overflow persisted|exceeds the available context window/.test(text));

	it("bt-r2 finding 1: a --max-context-tokens window below the fixed prompt and a minimum reply is refused before any call", {
		timeout: 30_000,
	}, async () => {
		const wire = transport([]);
		const live = harness(wire, FILES, { window: 3_000 });
		process.env.PANCODE_RUN_OVERRIDES = JSON.stringify({ maxContextTokens: 3_000 });
		try {
			await live.submit("Say done.");
			strictEqual(wire.requests.length, 0, "no model call");
			const floor = live.notices().filter((text) => text.includes("--max-context-tokens 3000 is below"));
			strictEqual(floor.length, 1, live.notices().join("\n"));
			const named = /floor of (\d+) tokens.*raise --max-context-tokens to at least (\d+)\.$/.exec(floor[0] ?? "");
			ok(named && Number(named[1]) > 3_000 && named[1] === named[2], floor[0]);
		} finally {
			delete process.env.PANCODE_RUN_OVERRIDES;
			await live.close();
		}
	});

	it("drv-cf3a D-A: an overflow fit admits the next request on the figure it fitted, live (bt-47)", {
		timeout: 30_000,
	}, async () => {
		const wire = transport(READS);
		await withHarness(harness(wire), async (live) => {
			await live.submit(A1_ASK);
			deepStrictEqual(refusals(live.notices()), [], "no refusal and no retry");
			deepStrictEqual(
				live.folds
					.filter((fold) => fold.checkpoint === "overflow")
					.map((fold) => fold.stages.map(({ stage, outcome, reason }) => [stage, outcome, reason])),
				[
					[
						["working_set", "held", "no_gain"],
						["llm_summary", "committed", "summarized"],
					],
				],
				"a low-yield plan writes no eviction and the same overflow checkpoint commits a summary",
			);
			assertSummaryFit(live, wire);
			deepStrictEqual(
				live.folds.flatMap((fold) => fold.stages.filter(({ stage }) => stage === "batch_cut")),
				[],
				"o7: a batch an empty history would hold keeps the summary first",
			);
			strictEqual(wire.requests.length, READS.length + 1);
			assertAdmitted(wire, live.piCounts, live.published);
			const entries = live.session.readEntries();
			strictEqual(entries.filter((entry) => JSON.stringify(entry).includes("admission_refused")).length, 0);
			assertDone(entries);
			// b1: the next ask, refused twice on the old build, goes out on the same session.
			await live.submit(B1_ASK);
			deepStrictEqual(refusals(live.notices()), [], "the next ask is not refused");
			strictEqual(wire.requests.length, READS.length + 2);
			assertOutputRoom(wire.requests);
		});
	});

	it("a refused overflow summary falls back to an eviction-only fit and the turn finishes, naming why", {
		timeout: 30_000,
	}, async () => {
		const wire = transport(READS);
		const summaryError = "Invalid prompt: your prompt was flagged as potentially violating our usage policy";
		await withHarness(harness(wire, FILES, { summaryError }), async (live) => {
			await live.submit(A1_ASK);
			strictEqual(live.summaries(), 1, "the overflow summary was asked for once and refused");
			ok(
				live.notices().some((text) => /overflow summary failed \(.*usage policy\); .*without a summary/.test(text)),
				"a notice names the refusal",
			);
			assertDone(live.session.readEntries());
			strictEqual(wire.requests.length, READS.length + 1);
			assertOutputRoom(wire.requests);
		});
	});

	it("drv-cf3a A4 addendum: the format 7 ledger reopens after the overflow summary and sends the same next request (bt-47)", {
		timeout: 30_000,
	}, async () => {
		const first = transport(READS);
		const id = await withHarness(harness(first), async (live) => {
			await live.submit(A1_ASK);
			assertSummaryFit(live, first);
			return live.session.current()?.id;
		});
		ok(id);
		const header = JSON.parse(readFileSync(sessionCurrentPath(id), "utf8").split("\n")[0] as string) as Row;
		strictEqual(header.version, 7);

		const wire = transport([]);
		await withHarness(harness(wire), async (second) => {
			second.resume(id);
			await second.submit("Say done.");
			strictEqual(second.summaries(), 0);
			deepStrictEqual(refusals(second.notices()), []);
			strictEqual(wire.requests.length, 1, "one request, nothing refused or retried");
			const toolMessages = (body: string) =>
				(JSON.parse(body) as { messages: Array<{ role: string }> }).messages.filter((m) => m.role === "tool");
			const before = toolMessages(first.requests.at(-1)?.body ?? "{}");
			const after = toolMessages(wire.requests[0]?.body ?? "{}");
			deepStrictEqual(after, before, "the resumed request replays the observations the live one sent");
		});
	});

	type Row = Record<string, unknown>;

	/**
	 * What the pre-fix build appended after the manual read (drv-cf3a rows 22-36): the fold that fit on PanCode's count,
	 * its operation record, the admission refusal, one more thinking eviction and a second refusal, the failed turn's
	 * outcome, then the next ask (b1) refused the same way twice. Written from that ledger, not by this build.
	 */
	function oldBuildTail(sliced: ReadonlyArray<Row>, sessionId: string, cwd: string): Row[] {
		const rows: Row[] = [];
		let clock = Date.parse(String(sliced.at(-1)?.timestamp)) + 1_000;
		let serial = 0;
		const next = (): { turnId: string; timestamp: string } => {
			clock += 37;
			serial += 1;
			return {
				turnId: `01a1ef3b-0000-7000-8000-${String(serial).padStart(12, "0")}`,
				timestamp: new Date(clock).toISOString(),
			};
		};
		const messages = sliced.filter((row) => row.kind === "message");
		const assistants = messages.filter((row) => row.role === "assistant");
		const results = messages.filter((row) => row.role === "tool_result");
		const userTurn = String(messages.find((row) => row.role === "user")?.turnId);
		let parent = String(sliced.at(-1)?.turnId);
		const thinking = (row: Row | undefined, tokensFreed: number) => ({
			ref: { entry: String(row?.turnId) },
			reason: "thinking_turn_closed",
			tokensFreed,
			marker: "",
		});
		const aged = (alias: string, index: number, tokensFreed: number) => {
			const pathName = READS[index] as string;
			const text = FILES[pathName] as string;
			const preview = text.replace(/\s+/g, " ").slice(0, 120);
			return {
				alias,
				ref: { entry: String(results[index]?.turnId) },
				reason: "age_horizon",
				tokensFreed,
				marker: `[evicted ref=${alias} reason=age_horizon tool=read path=${pathName} size=${text.split("\n").length} lines/${(text.length / 1024).toFixed(1)}KB recall=context(scope="recall", ref="${alias}") preview="${preview}"]`,
				contentHash: createHash("sha256").update(text).digest("hex"),
			};
		};
		const eviction = (evicted: ReadonlyArray<Row>, before: number, after: number) => {
			const id = next();
			rows.push({
				kind: "contextEviction",
				basis: "request-context",
				policyId: "structural-v2",
				trigger: "pressure",
				evicted,
				tokensBefore: before,
				tokensAfter: after,
				pressureBefore: before / 26_998,
				snapshotIdBefore: `snap-${clock}-${serial}-cf3a`,
				parentTurnId: parent,
				...id,
			});
			rows.push({
				kind: "custom",
				customType: "pancode.context-operation",
				parentTurnId: parent,
				data: {
					kind: "compaction",
					sessionId,
					cwd,
					origin: "automatic",
					reason: "request overflow",
					version: 1,
					id: `op-${serial}`,
					startedAt: id.timestamp,
					facts: [{ kind: "omitted", unit: "observations", count: evicted.length }],
					tokens: { before, after, basis: "runtime-estimate" },
					warnings: [],
					outcome: "completed",
					elapsedMs: 38,
				},
				...next(),
			});
		};
		const failure = {
			invoked: false,
			stage: "admission",
			httpStatus: null,
			errorClass: "admission_refused",
			retryAttempts: 0,
		};
		const refusal = (leave: number, input: number) => {
			const id = next();
			rows.push({
				kind: "message",
				parentTurnId: parent,
				role: "assistant",
				payload: {
					text: "",
					content: [],
					responseModelIdObservation: { state: "not-observed" },
					usage: null,
					callId: `cal_${id.turnId}`,
					attemptId: `att_${id.turnId}`,
					callInvoked: false,
					failure,
					api: "openai-completions",
					provider: "litellm",
					model: model.id,
					stopReason: "error",
					errorMessage: `Context window exceeded before the provider call: the request would leave ${leave} output tokens of a ${WINDOW}-token window (estimated input ${input}), below the usable minimum of 4096.\n\nLiteLLM route '${model.id}' on connection 'litellm' failed. PanCode did not substitute another model; select a different route with /model, then resend.`,
					failureRoute: {
						connectionId: "litellm",
						url: connection.url,
						stage: "admission",
						errorClass: "admission_refused",
						partialReply: false,
					},
				},
				...id,
			});
			parent = id.turnId;
		};
		const outcome = (turnId: string, turnIndex: number, toolCalls: number) =>
			rows.push({
				kind: "custom",
				customType: "turnOutcome",
				parentTurnId: parent,
				display: false,
				data: {
					version: 1,
					turnId,
					turnIndex,
					continuation: false,
					control: null,
					coordinator: {
						toolCalls,
						byTool: toolCalls > 0 ? { read: toolCalls } : {},
						readOnlyCallsBeforeFirstDispatch: toolCalls,
						dispatches: [],
						duplicateDispatch: false,
					},
					failure,
					stopReason: "error",
				},
				...next(),
			});

		// a1: rows 22-28.
		eviction(
			[thinking(assistants[1], 96), thinking(assistants[0], 127), aged("r1", 1, 2887), aged("r2", 0, 2910)],
			30_311,
			24_291,
		);
		refusal(3_013, 22_651);
		eviction([thinking(assistants[2], 26)], 24_291, 24_265);
		refusal(3_043, 22_651);
		outcome(userTurn, 0, READS.length);
		// b1: rows 29-36.
		const b1 = next();
		rows.push({
			kind: "message",
			parentTurnId: parent,
			role: "user",
			payload: { text: B1_ASK, operatorText: B1_ASK },
			...b1,
		});
		parent = b1.turnId;
		refusal(2_324, 23_271);
		eviction([thinking(assistants[4], 10), thinking(assistants[3], 17)], 23_271, 23_244);
		refusal(2_355, 23_244);
		outcome(b1.turnId, 1, 0);
		return rows;
	}

	it("drv-cf3a D-A: a session the old build wedged resumes and is admitted on the fold's figure (bt-47)", {
		timeout: 30_000,
	}, async () => {
		// The rows up to the manual read are what either build writes; the run past it is replaced by the old build's.
		const id = await withHarness(harness(transport(READS)), async (first) => {
			await first.submit(A1_ASK);
			return first.session.current()?.id;
		});
		ok(id);
		const file = sessionCurrentPath(id);
		const lines = readFileSync(file, "utf8").trim().split("\n");
		const header = JSON.parse(lines[0] as string) as Row;
		const rows = lines.slice(1).map((line) => JSON.parse(line) as Row);
		const manual = rows.findIndex(
			(row) =>
				row.role === "tool_result" && (row.payload as { toolCallId?: string }).toolCallId === `call_${READS.length}`,
		);
		ok(manual > 0);
		const sliced = rows.slice(0, manual + 1);
		const tail = oldBuildTail(sliced, id, String(header.cwd));
		writeFileSync(file, `${[header, ...sliced, ...tail].map((row) => JSON.stringify(row)).join("\n")}\n`);

		const wire = transport([]);
		await withHarness(harness(wire), async (second) => {
			second.resume(id);
			await second.submit("Reply with the first entry of station BIRCH, then say done.");
			deepStrictEqual(refusals(second.notices()), [], "the resumed turn is not refused");
			ok(
				second.notices().some((text) => /working set: \d+ items? evicted/.test(text)),
				"the overflow fold ran before the request",
			);
			strictEqual(wire.requests.length, 1, "one request, no retry");
			assertAdmitted(wire, second.piCounts, second.published);
			const added = second.session.readEntries().slice(sliced.length + tail.length);
			strictEqual(added.filter((entry) => JSON.stringify(entry).includes("admission_refused")).length, 0);
		});
	});

	// Astra #1: at 65,536 with a 32,768 ceiling, 160,000 characters cost 40,000 tokens in PanCode and 45,715 in Pi. At
	// Pi's count the wire reserve is 15,725 and the request fits; the reserve read at PanCode's count (21,440) refused it.
	for (const via of ["submit", "post-tool guard"] as const) {
		it(`Astra #1: the ${via} fit check resolves the output reserve at the count it chose`, {
			timeout: 30_000,
		}, async () => {
			const text = body("Field survey", 160_000);
			const wire = transport(via === "submit" ? [] : ["notes/survey.md"]);
			const live = harness(wire, { "notes/survey.md": text }, { window: 65_536 });
			live.settings.context.toolResultMaxBytes = 262_144;
			try {
				await live.submit(via === "submit" ? text : "Read notes/survey.md in full, then say done.");
				deepStrictEqual(refusals(live.notices()), []);
				strictEqual(live.summaries(), 0, "nothing compacts a request that fits");
				strictEqual(wire.requests.length, via === "submit" ? 1 : 2);
				ok(wire.requests.at(-1)?.body.includes(JSON.stringify(text).slice(1, -1)), "the last request carries the text");
			} finally {
				await live.close();
			}
		});
	}

	// bt3 drv-rv5: mini measured 36,228 input for turn 1's prose (about 5 characters a token); the resumed turn added
	// 51,872 characters and was refused at 65,768 + 12,288, though the anchored request (about 50k) fit 65,536.
	for (const endpoint of ["same", "moved"] as const) {
		it(`bt3 drv-rv5: a resumed turn is admitted on the measured anchor only on the endpoint that measured it (${endpoint})`, {
			timeout: 30_000,
		}, async () => {
			const prose = (title: string, chars: number) => {
				let text = `${title}. `;
				while (text.length < chars)
					text += "The survey crew logged the pump hall readings and noted every valve in order. ";
				return text.slice(0, chars);
			};
			const first = transport([], { charsPerToken: 5 });
			const id = await withHarness(harness(first, FILES, { window: 65_536 }), async (live) => {
				await live.submit(prose("Field notes part one", 142_000));
				deepStrictEqual(refusals(live.notices()), []);
				return live.session.current()?.id;
			});
			ok(id);
			const wire = transport([], { charsPerToken: 5 });
			const second = harness(wire, FILES, {
				window: 65_536,
				...(endpoint === "moved" ? { baseUrl: "http://elsewhere.invalid:4000" } : {}),
			});
			try {
				second.resume(id);
				await second.submit(prose("Field notes part two", 51_872));
				if (endpoint === "moved") {
					// Another endpoint under the same model id measured nothing here, so the request is priced whole (CTX-9).
					ok(
						refusals(second.notices()).length > 0 || second.summaries() > 0,
						"the moved endpoint does not reuse the anchor",
					);
					return;
				}
				deepStrictEqual(refusals(second.notices()), [], "the resumed turn is not refused");
				strictEqual(second.summaries(), 0, "nothing compacts a request that fits");
				strictEqual(wire.requests.length, 1, "the request goes out");
				ok((wire.requests[0]?.maxTokens ?? 0) >= OUTPUT_SAFETY, `max_tokens ${wire.requests[0]?.maxTokens}`);
			} finally {
				await second.close();
			}
		});
	}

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

	/**
	 * drv-m3a: one turn at a 28000-token window reads 8 or 12 design notes of about 8.1 KB, one per round, every read
	 * inside the protected window (protectLastSteps 8). The ask's guidance stands in for the copilot route's system
	 * prompt and tools, so the automatic pass first sees about 16.9k, as the run did. At 64000 the notes are 1.5 times
	 * as large and the guidance longer, so the reads cross the fit line mid-turn there too.
	 */
	const M3A_SIZES = [8_102, 8_066, 8_010, 8_097, 8_006, 8_104, 8_109, 8_053, 8_084, 8_133, 8_086, 8_173];

	const M3A_PAD = 1_550;

	const M3A_LARGE = { pad: 2_700, scale: 1.5 };

	function designNotes(count: number, small: boolean) {
		const files: Record<string, string> = {};
		M3A_SIZES.slice(0, count).forEach((size, index) => {
			files[`docs/part${index + 1}.md`] = body(
				`Design note part ${index + 1}`,
				small ? size : Math.round(size * M3A_LARGE.scale),
			);
		});
		const reads = Object.keys(files);
		const ask = `Read ${reads.join(", ")} in order, one read per round, each in full, then say done.\n\n${"Read guidance for the design notes. ".repeat(small ? M3A_PAD : M3A_LARGE.pad)}`;
		return { files, reads, ask };
	}

	// The 12-read rows are drv-f1's F1b shape. The drv-f1r rows rerun both, and after the reads the model recalls r1..rN
	// in one batch, as Haiku did on r8b and r12b. A summary leaves no rN alias, so these protect one step and S1 mints them.
	for (const [count, recalls, window] of [
		[8, 0, 28_000],
		[12, 0, 28_000],
		[8, 4, 64_000],
		[12, 9, 64_000],
	] as const) {
		const small = window < 52_428;
		const protectLastSteps = recalls > 0 ? 1 : 8;
		const title =
			recalls > 0
				? `drv-f1r: a ${count}-read turn at ${window} then one batch of ${recalls} recalls readmits only what fits`
				: `drv-f1x: a ${count}-read turn at ${window} cuts no protected read`;
		it(`${title} (bt-47)`, {
			timeout: 60_000,
		}, async () => {
			const { files, reads, ask } = designNotes(count, small);
			const wire = transport(reads, { recalls });
			await withHarness(harness(wire, files, { window, protectLastSteps, recall: recalls > 0 }), async (live) => {
				await live.submit(ask);
				// cf-x6 r2's m3a residual: an unpinned request admitted at 20310 met Pi's anchor clamp at 20575, whose answer
				// room fell below the usable floor; the local refusal's reactive retry paid one summary per row. Admission now
				// hands Pi's clamp its own figure on every main request (CF-6 r2 item 2).
				const refusals = live.events.filter(
					(event) =>
						event.type === "message_end" &&
						event.message.role === "assistant" &&
						(event.message.errorMessage ?? "").startsWith(LOCAL_CONTEXT_OVERFLOW_PREFIX),
				);
				strictEqual(refusals.length, 0, "no local context-window refusal");
				const guardStops = [
					...live.notices(),
					...live.events.flatMap((event) =>
						event.type === "message_end" && event.message.role === "assistant" ? [event.message.errorMessage ?? ""] : [],
					),
				].filter((text) => text.includes("post-tool context guard"));
				deepStrictEqual(guardStops, [], "no guard stop");
				deepStrictEqual([...new Set(wire.called)], reads, "every part read, in order");
				strictEqual(
					wire.requests.length,
					wire.called.length + (recalls > 0 ? 2 : 1),
					"every read and the recall batch answered, then the answer",
				);
				const entries = live.session.readEntries();
				// Protected reads overflow into the requireFit summary; the oversized-read stop never fires on these reads.
				if (protectLastSteps === 8) ok(live.summaries() > 0, "the requireFit summary clears each overflow");
				strictEqual(
					entries.filter((entry) => entry.kind === "message" && entry.role === "tool_result").length,
					count + recalls,
				);
				if (recalls > 0) {
					// drv-f1r: the batch readmitted about 2020 tokens a recall past the fit line, and the guard stopped the run.
					const results = entries.flatMap((entry, index) =>
						entry.kind === "message" &&
						entry.role === "tool_result" &&
						String((entry.payload as { toolCallId?: string }).toolCallId).startsWith("recall_")
							? [{ index, text: JSON.stringify(entry.payload) }]
							: [],
					);
					strictEqual(results.length, recalls);
					const stubbed = results.filter(({ text }) => text.includes("not recalled: no room in the context window now"));
					ok(stubbed.length > 0, "the recalls past the room return the stub");
					strictEqual(
						entries.filter((entry) => entry.kind === "contextRecall").length,
						recalls - stubbed.length,
						"a stubbed recall appends no contextRecall entry",
					);
					// Siblings share one room: no summary follows the batch, and the next request carries every admitted body.
					const last = results.at(-1);
					ok(last, "the recall batch is in the ledger");
					// An automatic pass may follow once the trigger prices the bodies at the route's measured rate (CTX-1); an
					// overflow pass would mean a recall was readmitted past the fit line.
					ok(
						!entries.slice(last.index).some((entry) => entry.kind === "compactionSummary" && entry.trigger === "overflow"),
						"the admitted recalls fit",
					);
					const sent = (
						JSON.parse(wire.requests.at(-1)?.body ?? "{}") as {
							messages: Array<{ role: string; tool_call_id?: string; content?: unknown }>;
						}
					).messages.filter((message) => message.role === "tool" && message.tool_call_id?.startsWith("recall_"));
					strictEqual(sent.length, recalls);
					strictEqual(
						sent.filter((message) => !/not recalled|^\[evicted/.test(JSON.stringify(message.content).slice(1))).length,
						recalls - stubbed.length,
						"the next request carries every admitted body",
					);
				}
				assertDone(entries);
			});
		});
	}

	/**
	 * A stand-in for @microsoft/copilot-sdk whose sessions keep, as the live server does, every prompt and tool result
	 * they were handed. Each model call reports that held history at 3.3 characters a token, reads the next path of
	 * the script and ends with "done"; `__pancodeCopilotHeld` records what each call saw.
	 */
	const HELD_HISTORY_SDK = `
import { EventEmitter } from "node:events";
const state = (globalThis.__pancodeCopilotHeld ??= { calls: [], script: [], next: 0 });
class Session {
	constructor(config) {
		this.sessionId = config.sessionId;
		this.config = config;
		this.handlers = new Set();
		this.tools = new Map((config.tools?.definitions ?? []).map((tool) => [tool.name, tool]));
		this.held = config.systemMessage?.content ?? "";
		this.held += JSON.stringify((config.tools?.definitions ?? []).map((tool) => [tool.name, tool.description, tool.parameters]));
		this.rpc = { usage: { getMetrics: async () => ({ totalPremiumRequestCost: 0, totalNanoAiu: 0 }) } };
	}
	on(handler) { this.handlers.add(handler); return () => this.handlers.delete(handler); }
	emit(type, data) { for (const handler of [...this.handlers]) handler({ type, data, id: "e", parentId: null, timestamp: "" }); }
	async setModel() {}
	async setTools(tools) { this.tools = new Map(tools.map((tool) => [tool.name, tool])); }
	async abort() {}
	async disconnect() {}
	async send(options) {
		this.held += options.prompt;
		setTimeout(() => void this.run(), 0);
		return "m";
	}
	async run() {
		for (;;) {
			state.calls.push({ sessionId: this.sessionId, held: this.held });
			const inputTokens = Math.ceil(this.held.length / 3.3);
			const path = state.script[state.next];
			this.emit("assistant.usage", { model: "m3a", inputTokens, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 });
			if (path === undefined) {
				this.emit("assistant.message", { messageId: "done", content: "done" });
				this.emit("session.idle", {});
				return;
			}
			state.next += 1;
			const toolCallId = "call_" + state.next;
			this.emit("assistant.message", { messageId: toolCallId, content: "", toolRequests: [{ toolCallId, name: "read", arguments: { path } }] });
			let result;
			try {
				result = await this.tools.get("read").handler({ path }, { toolCallId, sessionId: this.sessionId, toolName: "read", arguments: { path } });
			} catch {
				return;
			}
			this.held += result.textResultForLlm;
		}
	}
}
export class CopilotClient {
	constructor(options) {
		this.options = options;
		this.state = "disconnected";
		// The private 2.0.8 layout PanCode's client watches.
		const handle = () => Object.assign(new EventEmitter(), { ref() {}, unref() {} });
		this.cliProcess = Object.assign(handle(), { stdin: handle(), stdout: handle(), stderr: handle() });
		this.cliStartTimeout = null;
	}
	async start() { this.state = "connected"; }
	async stop() { this.state = "disconnected"; return []; }
	async forceStop() { this.state = "disconnected"; }
	async getAuthStatus() { return { isAuthenticated: true, login: "octo", host: "https://github.com" }; }
	async listModels() { return []; }
	async deleteSession() {}
	async createSession(config) { return new Session(config); }
	async resumeSession() { throw new Error("Session not found"); }
}
`;

	it("drv-r4a: on copilot-sdk evicted reads leave the provider's held input, and the 12-read turn finishes (bt-47)", {
		timeout: 60_000,
	}, async () => {
		const dir = path.join(
			resolvePancodeDirs().data,
			"components",
			"copilot-sdk",
			"2.0.8",
			"node_modules",
			"@microsoft",
			"copilot-sdk",
		);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "@microsoft/copilot-sdk", type: "module", exports: "./index.js" }),
		);
		writeFileSync(path.join(dir, "index.js"), HELD_HISTORY_SDK);
		const { files, reads, ask } = designNotes(M3A_SIZES.length, false);
		const held = { calls: [] as Array<{ held: string }>, script: reads, next: 0 };
		(globalThis as { __pancodeCopilotHeld?: unknown }).__pancodeCopilotHeld = held;
		// With one protected step the age horizon evicts the older reads, and the fold fits the turn without a summary.
		const live = harness(transport([]), files, { window: 64_000, protectLastSteps: 1, api: "copilot-sdk" });
		try {
			await live.submit(ask);
			ok(!live.notices().some((text) => text.includes("post-tool context guard")), "no guard stop");
			strictEqual(live.summaries(), 0, "the provider honored every eviction, so no overflow summary was paid");
			strictEqual(held.calls.length, reads.length + 1, "every read answered, then the answer");
			const entries = live.session.readEntries();
			assertDone(entries);
			const callIds = new Map(
				entries.flatMap((entry) =>
					entry.kind === "message" && entry.role === "tool_result"
						? [[entry.turnId, String((entry.payload as { toolCallId?: string }).toolCallId)] as const]
						: [],
				),
			);
			const taken = entries
				.flatMap((entry) => (entry.kind === "contextEviction" ? entry.evicted : []))
				.filter((item) => callIds.has(item.ref.entry));
			ok(taken.length > 0);
			// What the Copilot server holds for the answer has none of the bodies the working set took out.
			const last = held.calls.at(-1)?.held ?? "";
			for (const item of taken) {
				const part = String(callIds.get(item.ref.entry)).replace("call_", "");
				ok(!last.includes(`# Design note part ${part}\n`), `part ${part} (${item.reason}) is still held`);
			}
		} finally {
			await live.close();
		}
	});

	/**
	 * ctx-gym r2/r3: after two station reads, one batch of four log reads of about 50 KB that no window up to 64k holds
	 * past its fixed request and reply. Each read's kept characters come back by path, from the cut note the model saw.
	 */
	const LOG_BATCH = ["logs/incident-1.log", "logs/incident-2.log", "logs/incident-3.log", "logs/incident-4.log"];

	const LOG_FILES: Record<string, string> = {
		"notes/station-1.md": FILES["notes/station-1.md"] as string,
		"notes/station-2.md": FILES["notes/station-2.md"] as string,
		...Object.fromEntries(LOG_BATCH.map((path, index) => [path, body(`Incident ${index + 1} log`, 51_558 - index * 97)])),
	};

	async function logBatchReplay(window: number) {
		const wire = transport([], { rounds: [["notes/station-1.md"], ["notes/station-2.md"], LOG_BATCH] });
		return withHarness(harness(wire, LOG_FILES, { window, protectLastSteps: 1 }), async (live) => {
			await live.submit(
				`Read notes/station-1.md, then notes/station-2.md, then the four incident logs at once, then say done.\n\n${"Read guidance for the incident fixture. ".repeat(300)}`,
			);
			const last = wire.requests.at(-1);
			const kept = Object.fromEntries(
				LOG_BATCH.map((path) => {
					const told = new RegExp(`out of this read ${path.replace(/\./g, "\\.")} result, keeping (\\d+) of its `, "u").exec(
						last?.body ?? "",
					);
					return [path, told ? Number(told[1]) : (LOG_FILES[path] as string).length];
				}),
			);
			const lineNamed = LOG_BATCH.filter((path) =>
				new RegExp(`\\[PanCode cut lines \\d+-\\d+ out of this read ${path.replace(/\./g, "\\.")} result`, "u").test(
					last?.body ?? "",
				),
			);
			return {
				summaries: live.summaries(),
				folds: live.folds,
				batchCut: live.folds.flatMap((fold) =>
					fold.stages.flatMap(({ stage, outcome, reason }) => (stage === "batch_cut" ? [{ stage, outcome, reason }] : [])),
				),
				kept,
				lineNamed,
				requests: wire.requests,
				settled: await live.settledTurns(),
			};
		});
	}

	const keptLine = (kept: Record<string, number>) =>
		LOG_BATCH.map((path) => `${path.slice(5, 15)} ${kept[path]}`).join(", ");

	for (const window of [WINDOW, 65_536] as const) {
		it(`o7 overflow shrink at ${window}: a batch no summary makes room for is cut first, leveled, with no summary`, {
			timeout: 60_000,
		}, async (t) => {
			const cut = await logBatchReplay(window);
			t.diagnostic(`cut first (${window}): ${keptLine(cut.kept)}; ${cut.summaries} summaries`);
			strictEqual(cut.summaries, 0, "no summary is paid for");
			deepStrictEqual(cut.batchCut, [{ stage: "batch_cut", outcome: "committed", reason: "fit" }]);
			deepStrictEqual(cut.lineNamed, LOG_BATCH, "every log read is cut on line ends and told which lines");
			const sizes = Object.values(cut.kept);
			ok(Math.max(...sizes) - Math.min(...sizes) < 400, `the cut is leveled: ${sizes.join(", ")}`);
			strictEqual(cut.requests.length, 4, "the request after the batch reaches the model");
			assertOutputRoom(cut.requests);
			strictEqual(cut.settled.at(-1)?.stopReason, "stop");
		});
	}

	it("o7 overflow shrink: batch_cut updates context.fold tokensAfter when an earlier stage already committed in the same fold", {
		timeout: 30_000,
	}, async () => {
		const window = 45_000;
		const files: Record<string, string> = {
			"notes/station-1.md": body("Station 1", 40_000),
			"notes/station-2.md": body("Station 2", 40_000),
			"logs/incident-1.log": body("Incident 1 log", 45_000),
			"logs/incident-2.log": body("Incident 2 log", 45_000),
			"logs/incident-3.log": body("Incident 3 log", 45_000),
		};
		const wire = transport([], {
			charsPerToken: 10,
			rounds: [
				["notes/station-1.md", "notes/station-2.md"],
				["logs/incident-1.log", "logs/incident-2.log", "logs/incident-3.log"],
			],
		});
		await withHarness(harness(wire, files, { window, protectLastSteps: 1 }), async (live) => {
			await live.submit("Read notes/station-1.md, then read both incident logs, then say done.");
			const cutFold = live.folds.find((fold) => fold.stages.some((entry) => entry.stage === "batch_cut"));
			ok(
				cutFold,
				`context.fold recorded the batch_cut pass; folds=${JSON.stringify(live.folds)} notices=${JSON.stringify(live.notices())}`,
			);
			ok(
				cutFold.stages.some(
					(entry) => (entry.stage === "working_set" || entry.stage === "superseded") && entry.outcome === "committed",
				),
				`expected an earlier eviction stage to commit in the same fold: fold=${JSON.stringify(cutFold)} notices=${JSON.stringify(live.notices())}`,
			);
			ok(
				cutFold.stages.some((entry) => entry.stage === "batch_cut" && entry.outcome === "committed"),
				"batch_cut committed",
			);
			// Without decision.committed(...), tokensAfter stays stuck at the earlier stage's pre-cut tokensAfter
			// instead of recording batch_cut's cutAfter (which the persisted context-operation entry records in tokens.after).
			const cutOperation = live.session
				.readEntries()
				.flatMap((entry) =>
					entry.kind === "custom" && entry.customType === "pancode.context-operation"
						? [entry.data as { tokens?: { before: number; after: number } }]
						: [],
				)
				.find((op) => op.tokens !== undefined);
			ok(cutOperation?.tokens, "persisted context-operation entry recorded batch_cut tokens");
			strictEqual(
				cutFold.tokensAfter,
				cutOperation.tokens.after,
				`context.fold tokensAfter (${cutFold.tokensAfter}) must equal batch_cut's cutAfter (${cutOperation.tokens.after}), not the earlier eviction stage's tokensAfter`,
			);
		});
	});

	it("batchOutgrowsRoom: the batch alone against the room past the fixed request and reserve", () => {
		const room = { window: 32_768, reserve: 8_192, fixedTokens: 4_000 };
		strictEqual(batchOutgrowsRoom({ ...room, batchTokens: 20_576 }), false, "exactly the room");
		strictEqual(batchOutgrowsRoom({ ...room, batchTokens: 20_577 }), true);
		strictEqual(batchOutgrowsRoom({ ...room, window: 0, batchTokens: 90_000 }), false, "no known window, no claim");
	});
});

describe("overflow compaction fit", () => {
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
});

describe("step turns start from a compact state on small or uncached routes", () => {
	// WTF-P 0.8.3 C5: under `turnPolicy: step` every step turn resent the whole
	// conversation. On a small or uncached route each step turn after the first now
	// starts from a step-boundary checkpoint: the previous step's final summary and
	// the template body, with every earlier message kept in the ledger only. A cached
	// frontier route keeps the full history.

	const STEP = "extension_wtfp__next_step";

	const BODY = "Advance the paper one step: call extension_wtfp__next_step, run the step it returns, then summarize.";

	const MARKER = "TOOL-RESULT-MARKER section intro: 412 words";

	const SKILL_BODY = "SKILL-BODY-MARKER: every figure in the paper is a labelled diagram.";

	/** A resumed session whose earlier turn loaded a skill through the tool, with its full receipt (as compaction verifies it). */
	function skillLoad(): { entries: SessionEntry[]; leaf: string } {
		const timestamp = new Date().toISOString();
		const message = (turnId: string, role: string, payload: unknown, parentTurnId: string | null) =>
			({ kind: "message", turnId, parentTurnId, timestamp, role, payload }) as SessionEntry;
		const activation = {
			name: "diagram",
			filePath: "/skills/diagram/SKILL.md",
			hash: "a".repeat(64),
			source: "pancode",
			sourceOrigin: "project",
			triggeredBy: "tool" as const,
			turnId: "skill-request",
			drift: "match" as const,
		};
		const args = { scope: "skills", name: "diagram" };
		const bytes = Buffer.byteLength(SKILL_BODY);
		return {
			leaf: "skill-selected",
			entries: [
				message("skill-request", "user", { text: "[Skill request] diagram", operatorText: "" }, null),
				message(
					"skill-assistant",
					"assistant",
					{ content: [{ type: "toolCall", id: "load", name: "context", arguments: args }] },
					"skill-request",
				),
				message("skill-call", "tool_call", { toolCallId: "load", name: "context", args }, "skill-assistant"),
				{ kind: "skillActivation", turnId: "skill-activation", parentTurnId: "skill-request", timestamp, activation },
				message(
					"skill-result",
					"tool_result",
					{
						toolCallId: "load",
						toolName: "context",
						isError: false,
						outcome: "ok",
						resultSummary: { bytes, truncated: false },
						result: {
							content: [{ type: "text", text: SKILL_BODY }],
							details: {
								kind: "ok",
								name: "diagram",
								path: activation.filePath,
								hash: activation.hash,
								source: activation.source,
								sourceOrigin: "project",
								scope: "project",
								sourceInfo: { path: activation.filePath, scope: "project", source: "project" },
								drift: "match",
								observation: { truncated: false, shownBytes: bytes, totalBytes: bytes },
							},
						},
					},
					"skill-call",
				),
				{
					kind: "custom",
					turnId: "skill-selected",
					parentTurnId: "skill-result",
					timestamp,
					customType: SKILL_CONTEXT_STATE,
					data: { version: 1, activationRefs: ["skill-activation"] },
				} as SessionEntry,
			],
		};
	}

	interface Run {
		histories: string[];
		/** The text each request adds after its history: the turn's reminders and its prompt. */
		texts: string[];
		entries: SessionEntry[];
		continued: string[];
		hooks: MiddlewareHookInput[];
		observations: ExtensionObservationV2[];
		close(): Promise<void>;
	}

	interface Drive {
		model: string;
		tier: ModelTier;
		uncached?: boolean;
		/** How the first step turn stops: its step policy (the default), or a loop-guard tool lockout. */
		firstStop?: "step" | "loop_guard";
		/** Resume a session that already loaded a skill. */
		skill?: boolean;
	}

	async function stepDrive(route: Drive): Promise<Run> {
		const scratch = await isolatePancodeEnv("pancode-step-compact-");
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		settings.connections = [
			{
				id: `route-${route.model}`,
				runtime: "openai",
				defaultModel: route.model,
				...(route.uncached === true ? { cache: { retention: "none" as const } } : {}),
			},
		];
		const context = dispatchStubContext({ settings });
		settings.chat.connection = `route-${route.model}`;
		settings.chat.model = route.model;
		const providers = {
			...(context.getContract("providers") as ProvidersContract),
			modelTierOverride: () => route.tier,
		} as ProvidersContract;
		const seed = route.skill === true ? skillLoad() : null;
		const entries: SessionEntry[] = seed?.entries ?? [];
		let leaf: string | null = seed?.leaf ?? null;
		const session = {
			current: () => ({ id: "step-session", cwd: scratch.dir, cwdHash: "step-repo" }),
			tree: () => ({ leafId: leaf }),
			pendingCreate: () => null,
			leafId: () => leaf,
			append(turn: TurnInput) {
				const id = turn.id ?? `turn-${entries.length + 1}`;
				leaf = id;
				entries.push({
					kind: "message",
					turnId: id,
					parentTurnId: turn.parentId,
					timestamp: new Date().toISOString(),
					role: turn.kind,
					payload: turn.payload,
				} as SessionEntry);
				return { id };
			},
			appendEntry(entry: Parameters<SessionContract["appendEntry"]>[0]) {
				const row = {
					...entry,
					turnId: entry.turnId ?? `entry-${entries.length + 1}`,
					timestamp: new Date().toISOString(),
				} as SessionEntry;
				entries.push(row);
				return row;
			},
		} as unknown as SessionContract;
		const continued: string[] = [];
		context.bus.subscribe("turn.continued", (payload) => {
			continued.push((payload as { cause: string }).cause);
		});
		const hooks: MiddlewareHookInput[] = [];
		const middleware: MiddlewareContract = {
			runHook(input) {
				hooks.push(input);
				return { hook: input.hook, input, effects: [], ruleIds: [] };
			},
			snapshot: () => ({ version: 1, rules: [] }),
		};
		const observations: ExtensionObservationV2[] = [];
		const unobserve = subscribeExtensionObservations(context.bus, (observation) => observations.push(observation));
		const histories: string[] = [];
		const texts: string[] = [];
		let prompts = 0;
		const loop = createChatLoop({
			getSettings: () => settings,
			getAutonomy: () => "yolo",
			providers,
			knownConnections: () => new Set([`route-${route.model}`]),
			session,
			bus: context.bus,
			readSessionEntries: () => entries,
			middleware,
			pinnedContext: () => [{ extensionId: "wtfp", text: "Milestone 2: methods. Next: plan-section" }],
			createAgent: ((agentOptions: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
				let listener: (event: AgentEvent) => unknown = () => {};
				const state = { ...agentOptions?.initialState, messages: [] as AgentMessage[] };
				// The engine appends a message and then emits its message_end, which the run evidence log records.
				const settle = async (...messages: AgentMessage[]) => {
					for (const message of messages) {
						state.messages.push(message);
						await listener({ type: "message_end", message });
					}
				};
				return {
					requestCorrelationId: () => undefined,
					agent: {
						state,
						subscribe: (next: typeof listener) => {
							listener = next;
							return () => {};
						},
						abort() {},
						clearAllQueues() {},
						async continue() {
							throw new Error("the fixture never retries");
						},
						async prompt(text: string) {
							histories.push(JSON.stringify(state.messages));
							texts.push(text);
							prompts++;
							state.messages.push({
								role: "user",
								content: [{ type: "text", text }],
								timestamp: Date.now(),
							} as unknown as AgentMessage);
							await listener({ type: "agent_start" });
							await listener({ type: "turn_start" });
							let reply = "Step two ran: drafted methods; after=methods-done.";
							if (prompts === 1) {
								// The step's tool round lives only in this turn's context.
								await settle({
									role: "assistant",
									content: [{ type: "toolCall", id: "call-1", name: STEP, arguments: { after: "start" } }],
									stopReason: "toolUse",
									timestamp: Date.now(),
								} as unknown as AgentMessage);
								await settle({
									role: "toolResult",
									toolCallId: "call-1",
									toolName: STEP,
									content: [{ type: "text", text: MARKER }],
									isError: false,
									timestamp: Date.now(),
								} as unknown as AgentMessage);
								if (route.firstStop === "loop_guard")
									// A repeated call locked the turn's tools mid-step.
									context.bus.emit("safety.loop_blocked", {
										tool: STEP,
										repeatCount: 3,
										blocksThisTurn: 3,
										budget: 3,
										interrupted: false,
										disposition: "lockout",
										at: Date.now(),
									});
								// A second step-tool call was refused: the step policy ended the turn.
								else
									context.bus.emit("safety.tool_budget_exceeded", {
										tool: STEP,
										callsThisTurn: 2,
										softBudget: 2,
										hardCeiling: 17,
										interrupted: false,
										at: Date.now(),
										template: "wtfp:advance",
										stepTool: STEP,
									});
								reply = "Step one ran: drafted intro; after=intro-done.";
							} else {
								// The second step is the pipeline's last, so the chain ends after it.
								await settle(
									{
										role: "assistant",
										content: [{ type: "toolCall", id: `call-${prompts}`, name: STEP, arguments: { after: "intro-done" } }],
										stopReason: "toolUse",
										timestamp: Date.now(),
									} as unknown as AgentMessage,
									{
										role: "toolResult",
										toolCallId: `call-${prompts}`,
										toolName: STEP,
										content: [{ type: "text", text: "step: draft methods; pipeline complete" }],
										details: { pipelineDone: true },
										isError: false,
										timestamp: Date.now(),
									} as unknown as AgentMessage,
								);
							}
							const message = {
								role: "assistant",
								content: [{ type: "text", text: reply }],
								stopReason: "stop",
								timestamp: Date.now(),
							} as AgentMessage;
							state.messages.push(message);
							await listener({ type: "message_end", message });
							await listener({ type: "agent_end", messages: [message] });
						},
					},
				};
			}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
		});
		if (seed !== null) loop.resetForSession(seed.leaf);
		await loop.submit(BODY, {
			constraints: { turnPolicy: { mode: "step", stepTool: STEP, template: "wtfp:advance" } },
			display: { text: "/wtfp:advance" },
		});
		await loop.whenSettled();
		return {
			histories,
			texts,
			entries,
			continued,
			hooks,
			observations,
			close: async () => {
				unobserve();
				loop.dispose();
				await loop.whenSettled();
				scratch.restore();
			},
		};
	}

	it("a small-tier route's second step turn carries the compact state and not the earlier tool results", async () => {
		const run = await stepDrive({ model: "step-small-model", tier: "small" });
		try {
			strictEqual(run.histories.length, 2, "the step stop continues into one more step turn");
			strictEqual(run.continued[0], "step");
			ok(run.histories[0]?.length !== undefined);
			const second = run.histories[1] ?? "";
			ok(second.includes("Step checkpoint."), second);
			ok(second.includes("Previous step's final summary:\\nStep one ran: drafted intro; after=intro-done."), second);
			ok(second.includes("Template instructions for this step (verbatim):"), second);
			ok(second.includes("Advance the paper one step"), second);
			ok(!second.includes("TOOL-RESULT-MARKER"), second);
			// The checkpoint dropped the pinned block's earlier copy, so this request carries it again.
			ok(run.texts[1]?.includes('<pinned-context extension="wtfp">'), run.texts[1]);
			const checkpoint = run.entries.find((entry) => entry.kind === "compactionSummary");
			ok(checkpoint?.kind === "compactionSummary");
			strictEqual(checkpoint.trigger, "step");
			strictEqual(checkpoint.firstKeptTurnId, "");
			// The ledger keeps the step turn the checkpoint cut from replay.
			ok(run.entries.some((entry) => JSON.stringify(entry).includes("Step one ran: drafted intro")));
		} finally {
			await run.close();
		}
	});

	it("an uncached route compacts the same way", async () => {
		const run = await stepDrive({ model: "step-uncached-model", tier: "frontier", uncached: true });
		try {
			const second = run.histories[1] ?? "";
			ok(second.includes("Step checkpoint."), second);
			ok(!second.includes("TOOL-RESULT-MARKER"), second);
		} finally {
			await run.close();
		}
	});

	it("a cached frontier route keeps the full history", async () => {
		const run = await stepDrive({ model: "step-frontier-model", tier: "frontier" });
		try {
			strictEqual(run.histories.length, 2);
			const second = run.histories[1] ?? "";
			ok(second.includes("TOOL-RESULT-MARKER"), second);
			ok(!second.includes("Step checkpoint."), second);
			ok(run.texts[0]?.includes('<pinned-context extension="wtfp">'), run.texts[0]);
			ok(!run.texts[1]?.includes("<pinned-context"), run.texts[1]);
			ok(!run.entries.some((entry) => entry.kind === "compactionSummary"));
		} finally {
			await run.close();
		}
	});

	it("a step turn the loop guard stopped is followed by the full history, not a checkpoint", async () => {
		const run = await stepDrive({ model: "step-guarded-model", tier: "small", firstStop: "loop_guard" });
		try {
			strictEqual(run.histories.length, 2);
			strictEqual(run.continued[0], "loop_guard");
			const second = run.histories[1] ?? "";
			ok(second.includes("TOOL-RESULT-MARKER"), second);
			ok(!second.includes("Step checkpoint."), second);
			ok(!run.entries.some((entry) => entry.kind === "compactionSummary"));
		} finally {
			await run.close();
		}
	});

	it("a step checkpoint fires on_compaction with trigger step and carries the loaded skill to the next request", async () => {
		const run = await stepDrive({ model: "step-skill-model", tier: "small", skill: true });
		try {
			const compaction = run.hooks.filter((input) => input.hook === "on_compaction");
			strictEqual(compaction.length, 1);
			strictEqual(compaction[0]?.metadata?.trigger, "step");
			strictEqual(compaction[0]?.metadata?.stage, "step_checkpoint");
			ok(
				run.observations.some(
					(observation) =>
						observation.event === "compaction_end" && observation.trigger === "step" && observation.outcome === "ok",
				),
			);
			const checkpoint = run.entries.find((entry) => entry.kind === "compactionSummary");
			ok(checkpoint?.kind === "compactionSummary");
			strictEqual(checkpoint.skillContext?.skills[0]?.activationRef, "skill-activation");
			const second = run.histories[1] ?? "";
			const at = second.indexOf("Step checkpoint.");
			ok(at >= 0, second);
			ok(second.indexOf("SKILL-BODY-MARKER", at) > at, second);
			ok(!second.includes("TOOL-RESULT-MARKER"), second);
		} finally {
			await run.close();
		}
	});

	it("a step checkpoint folds the previous checkpoint's goal and keeps its preserved request", () => {
		const timestamp = new Date().toISOString();
		const userContext = { turnId: "request", text: "Write the methods section; never touch the intro." };
		const entries = (later: boolean) =>
			[
				{
					kind: "message",
					turnId: "request",
					parentTurnId: null,
					timestamp,
					role: "user",
					payload: { text: userContext.text },
				},
				{
					kind: "compactionSummary",
					turnId: "s1",
					parentTurnId: "request",
					timestamp,
					summary:
						'## Goal\nGOAL-MARKER finish the paper\n\n<operator-notes encoding="xml">\n- NOTE-MARKER keep APA style\n</operator-notes>',
					tokensBefore: 100,
					firstKeptTurnId: "",
					userContext,
				},
				{
					kind: "message",
					turnId: "next",
					parentTurnId: "s1",
					timestamp,
					role: "user",
					payload: later ? { text: "A new request." } : { text: "continue", synthetic: true },
				},
			] as SessionEntry[];
		const carried = hostCheckpoint(entries(false), "Step checkpoint.");
		ok(carried.summary.indexOf("GOAL-MARKER") < carried.summary.indexOf("Step checkpoint."), carried.summary);
		strictEqual(carried.summary.split("NOTE-MARKER").length, 2, carried.summary);
		deepStrictEqual(carried.userContext, userContext);
		// A later operator turn retires the old request, as native compaction does.
		strictEqual(hostCheckpoint(entries(true), "Step checkpoint.").userContext, undefined);
		// After a step checkpoint the next one carries the summarized body once and only its own lead (x2-1).
		const chained = [...entries(false)];
		chained.push({
			...(chained[1] as SessionEntry & { kind: "compactionSummary" }),
			turnId: "s2",
			parentTurnId: "next",
			summary: carried.summary,
			trigger: "step",
		});
		const next = hostCheckpoint(chained, "Step checkpoint two.");
		strictEqual(next.summary.split("GOAL-MARKER").length, 2, next.summary);
		strictEqual(next.summary.split("NOTE-MARKER").length, 2, next.summary);
		strictEqual(next.summary.split("Step checkpoint").length, 2, next.summary);
		deepStrictEqual(next.userContext, userContext);
		// An oversized body loses its start, never the newest text.
		const long = [...entries(false)];
		long[1] = {
			...(long[1] as SessionEntry & { kind: "compactionSummary" }),
			summary: `## Goal\n${"x".repeat(80_000)}TAIL-MARKER`,
		};
		const cut = hostCheckpoint(long, "Step checkpoint.").summary;
		ok(cut.startsWith("[earlier checkpoint start truncated: "), cut.slice(0, 80));
		ok(cut.includes("TAIL-MARKER\n\n---\n\nStep checkpoint."), cut.slice(-200));
	});

	it("a settled step leads only the same session standing on the settled leaf", () => {
		const constraints = { turnPolicy: { mode: "step" as const, stepTool: STEP, template: "wtfp:advance" } };
		const a = { sessionId: "session-a", leafTurnId: "a-leaf" };
		const settled = () => {
			const tracker = createStepStartTracker();
			strictEqual(tracker.begin(constraints, BODY, false, { ...a, leafTurnId: "a-start" }), null);
			tracker.settle(constraints, "Session A finished the paper.", true, a);
			return tracker;
		};
		ok(settled().begin(constraints, BODY, true, a)?.includes("Session A finished the paper."));
		// m2b-D2: a new session is created at its first submit, after step one began; step one still seeds the chain.
		const created = createStepStartTracker();
		strictEqual(created.begin(constraints, BODY, false, { sessionId: null, leafTurnId: null }), null);
		created.settle(constraints, "Step one in the new session.", true, a);
		ok(created.begin(constraints, BODY, true, a)?.includes("Step one in the new session."));
		// A resumed session B invoking the same template never takes A's summary as its checkpoint lead.
		strictEqual(settled().begin(constraints, BODY, false, { sessionId: "session-b", leafTurnId: "a-leaf" }), null);
		// A tree navigation inside A left the settled leaf.
		strictEqual(settled().begin(constraints, BODY, false, { ...a, leafTurnId: "a-sibling" }), null);
		const reset = settled();
		reset.reset();
		strictEqual(reset.begin(constraints, BODY, true, a), null);
		// A late settlement from session A does not arm the chain session B began.
		const late = createStepStartTracker();
		late.begin(constraints, BODY, false, { sessionId: "session-b", leafTurnId: "b-leaf" });
		late.settle(constraints, "Session A finished the paper.", true, a);
		strictEqual(late.begin(constraints, BODY, true, a), null);
		strictEqual(late.begin(constraints, BODY, true, { sessionId: "session-b", leafTurnId: "b-leaf" }), null);
	});
});

describe("split-turn checkpoint input keeps a whole read the summarizer can fit", () => {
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
	// from the output it names; a capped fit now takes the larger count (A4). The clamp keeps its margin uncapped too:
	// a 64K route passed the fit without it and the wire refused the request, or cut its output to 1139 tokens.
	it("fits a live-prefix summary on the count the wire's clamp reads, capped or not", async () => {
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
		const run = async (logRepeats: number, summaryOutputCap?: number) => {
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
				...(summaryOutputCap !== undefined ? { summaryOutputCap } : {}),
				livePrefix: async () => ({
					...prepared,
					stream: (tail, options) => {
						ok(options.maxTokens !== undefined, "the live summary names its output");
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
		strictEqual(await run(1500, 2461), 1);
		strictEqual(await run(1500), 1);
		// One that fits only at chars/4 (about 42.2K of 50K against Pi's 46.8K) goes portable.
		strictEqual(await run(3500, 2461), 0);
		// Uncapped it names 8192: 37.7K at chars/4 fits without the margin, while the wire would leave about 5K.
		strictEqual(await run(3000), 0);
	});
});

describe("compaction exact facts", () => {
	function toolTurn(id: string, name: string, args: Record<string, unknown>, text: string, details: unknown) {
		return [
			message(`a-${id}`, "assistant", { content: [{ type: "toolCall", id, name, arguments: args }] }),
			message(`r-${id}`, "tool_result", {
				toolCallId: id,
				toolName: name,
				result: { content: [{ type: "text", text }], details },
				isError: false,
			}),
		];
	}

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
		faux.setResponses(
			Array.from({ length: 4 }, () => (_context, _options, _state, resolved) => ({
				role: "assistant",
				content: [{ type: "text", text: reply }],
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
			})),
		);
	});
	afterEach(() => {
		faux.unregister();
		rmSync(cwd, { recursive: true, force: true });
	});
	function model() {
		const resolved = faux.getModel("summary");
		ok(resolved);
		return { ...resolved, contextWindow: 32768, maxTokens: 4096 };
	}
	function history(): SessionEntry[] {
		return chain([
			message("u1", "user", { text: "Count the helpers in src/a.ts and run the suite" }),
			...toolTurn("call_read", "read", { path: "src/a.ts" }, helpers(40), {}),
			...toolTurn("call_grep", "grep", { pattern: "^export function", path: "src/a.ts" }, "matches", {
				observation: { tool: "grep", unit: "matches", shownCount: 40, totalCount: 40, truncated: false },
			}),
			...toolTurn("call_test", "bash", { command: "node check.mjs" }, "suite: 57 passed, 3 failed, 2 skipped (62 total)", {
				exitCode: 1,
				outcome: "nonzero",
			}),
			message("a-done", "assistant", { content: [{ type: "text", text: "src/a.ts has 39 helpers." }] }),
			message("u2", "user", { text: "Now edit the last helper" }),
		]);
	}

	it("states the files and numeric results the harness measured, not the summarizer's recollection", async () => {
		// The summarizer echoes a block with its own (wrong) numbers; only the harness copy may survive.
		reply = `${reply}\n\n<exact-facts source="pancode">\nread src/a.ts lines=39 sha256=000000000000\n</exact-facts>`;
		const result = await compact({ entries: history(), model: model(), keepRecentTokens: 10, cwd });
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
		// Re-read advice in the block sent a small model into whole-file re-read loops.
		doesNotMatch(block, /re-?read/i);
	});

	it("reports a shell exit status only where it belongs to the whole command", async () => {
		const entries = chain([
			message("u1", "user", { text: "Run the suite" }),
			...toolTurn(
				"call_tail",
				"bash",
				{ command: 'node check.mjs; echo "exit=$?"' },
				"suite: 57 passed, 3 failed\nexit=1",
				{ exitCode: 0 },
			),
			...toolTurn("call_and", "bash", { command: "node check.mjs 2>&1 && echo 'a; b | c'" }, "57 passed, 3 failed", {
				exitCode: 1,
			}),
			message("u2", "user", { text: "Continue" }),
		]);
		const result = await compact({ entries, model: model(), keepRecentTokens: 10, cwd });
		match(result.summary, /^bash `node check\.mjs; echo "exit=\$\?"`: 57 passed, 3 failed call=call_tail$/m);
		match(
			result.summary,
			/^bash `node check\.mjs 2>&1 && echo 'a; b \| c'`: exit=1, 57 passed, 3 failed call=call_and$/m,
		);
	});

	it("carries files and results into the next checkpoint and re-measures the files on disk", async () => {
		const first = await compact({ entries: history(), model: model(), keepRecentTokens: 10, cwd });
		writeFileSync(join(cwd, "src/a.ts"), `${helpers(41)}\n`);
		const entries = chain([
			...history(),
			{
				kind: "compactionSummary",
				turnId: "c1",
				parentTurnId: null,
				timestamp,
				summary: first.summary,
				firstKeptTurnId: "u2",
				tokensBefore: 1000,
				messagesSummarized: 8,
			},
			...toolTurn("call_edit", "edit", { path: "src/a.ts", edits: [] }, "edited src/a.ts", {}),
			message("a-edit", "assistant", { content: [{ type: "text", text: "Added a helper." }] }),
			message("u3", "user", { text: "Continue" }),
		]);
		const second = await compact({ entries, model: model(), keepRecentTokens: 10, cwd });
		match(
			second.summary,
			new RegExp(`^modified src/a\\.ts lines=41 sha256=${short(`${helpers(41)}\n`)} ref=r-call_read$`, "m"),
		);
		match(second.summary, /^bash `node check\.mjs`: exit=1, 57 passed, 3 failed, 2 skipped, 62 total call=call_test$/m);
		strictEqual(second.summary.match(/call=call_test/g)?.length, 1);
	});

	it("rides the native provider checkpoint too", async () => {
		const result = await compact({
			entries: history(),
			model: model(),
			cwd,
			providerCheckpointSource: { sessionId: "s1", archive: join(cwd, "archive.jsonl") },
			providerCompaction: async () => ({
				outputJson: "{}",
				usage: {
					input: 10,
					output: 5,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 15,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				compatibility: { accountScope: "a", provider: "openai-codex", model: "m", protocol: "codex-responses-trigger-v1" },
				initialEffort: "low",
				effectiveEffort: "low",
				policyDigest: "p",
			}),
		});
		ok(result.providerCheckpoint);
		match(result.summary, /^Native Codex checkpoint/);
		match(result.summary, /^read src\/a\.ts lines=40 sha256=[0-9a-f]{12} ref=r-call_read$/m);
		match(result.summary, /exit=1, 57 passed/);
	});

	// CTX-12: the native call ran ahead of the automatic below-summary-room skip, so a pass with almost nothing new
	// since the last checkpoint still paid for a native checkpoint of the whole ledger.
	it("skips a native checkpoint an automatic pass gains nothing from", async () => {
		let nativeCalls = 0;
		const result = await compact({
			entries: history(),
			model: model(),
			cwd,
			automatic: true,
			providerCheckpointSource: { sessionId: "s1", archive: join(cwd, "archive.jsonl") },
			providerCompaction: async () => {
				nativeCalls += 1;
				throw new Error("native must not run");
			},
		});
		strictEqual(nativeCalls, 0);
		strictEqual(result.emptyReason, "below-summary-room");
		strictEqual(result.noGain, true);
		strictEqual(result.providerCheckpoint, undefined);
	});

	it("asks the summarizer to mark its own counts unverified on every route", () => {
		for (const prompt of [
			buildUserText("conversation"),
			buildTurnPrefixUserText("conversation"),
			buildLivePrefixUserText({ retainedFrom: "next" }),
		]) {
			match(prompt, /count or quantity the assistant worked out itself[^\n]*"\(unverified\)"/);
			match(prompt, /do not write one yourself/);
		}
	});
});

describe("compact tool results", () => {
	beforeEach(() => isolateDispatchState());

	afterEach(() => restoreDispatchState());

	function ok_(result: ToolResult): string {
		if (result.kind !== "ok") throw new Error(`expected ok, got ${JSON.stringify(result)}`);
		return result.output;
	}

	/** A session store directory, which is where the session's tool details live. */
	function sessionStore(sessionId: string): void {
		const directory = path.join(pancodeStateDir(), "sessions", "compact-repo", sessionId);
		mkdirSync(directory, { recursive: true });
		writeFileSync(
			path.join(directory, "current.jsonl"),
			`${JSON.stringify({ type: "session", version: 6, id: sessionId, timestamp: new Date().toISOString(), cwd: "/" })}\n`,
		);
	}

	it("an api 2 tool's summary reaches the model and detail(ref) returns the stored detail (WTF-P 0.8.3 C3)", async () => {
		const dir = pancodeStateDir();
		const root = path.join(dir, "..", "source");
		const cwd = path.join(dir, "..", "workspace");
		mkdirSync(root, { recursive: true });
		mkdirSync(cwd, { recursive: true });
		writeFileSync(
			path.join(root, "pancode-extension.json"),
			JSON.stringify({
				id: "papers",
				name: "papers",
				version: "1.0.0",
				description: "A runtime whose tool returns a compact result",
				runtime: {
					api: 2,
					entrypoint: "extension.mjs",
					tools: [
						{ name: "outline", description: "Outline a section", actionClass: "read", inputSchema: { type: "object" } },
					],
				},
			}),
		);
		writeFileSync(path.join(root, "extension.mjs"), "export default () => {};\n");
		ok(installExtension(root, { cwd, scope: "user" }).extension?.loadable);
		const [entry] = listInstalledExtensions(readServedPlugins, cwd, { all: true });
		ok(entry?.runtimeV2);
		const declaration = entry.runtimeV2;

		const detail = Array.from({ length: 400 }, (_, index) => `section ${index}: evidence row ${"x".repeat(40)}`).join(
			"\n",
		);
		const raw = { text: detail, summary: "outline ready: 400 sections, 3 gaps", data: { gaps: 3 } };
		// The host parses what the runtime returned before the tool sees it; an oversized summary is refused.
		throws(() => parseExtensionToolResult({ text: "t", summary: "s".repeat(2049) }, declaration), /summary must be/u);
		const bridge = createExtensionRuntimeHookBridge();
		bridge.bind({
			tool: async () => parseExtensionToolResult(raw, declaration),
		} as unknown as ExtensionRuntimeHookExecutor);
		const [outline] = buildExtensionRuntimeToolSpecs([entry], bridge);
		ok(outline);
		const registry = createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "default" });
		registry.register(outline);

		const sessionId = "compact-session";
		sessionStore(sessionId);
		const verdict = await registry.invoke({ tool: outline.name, args: {} }, { sessionId });
		strictEqual(verdict.kind, "ok", JSON.stringify(verdict));
		if (verdict.kind !== "ok") return;
		const shown = ok_(verdict.result);
		ok(shown.startsWith("outline ready: 400 sections, 3 gaps"), shown);
		ok(!shown.includes("section 399"), "the model sees the summary, not the detail");
		const ref = /detail_ref: (xd_[0-9a-f]{16})/u.exec(shown)?.[1];
		ok(ref, shown);
		ok(Buffer.byteLength(shown) < 512, `the compact result is bounded: ${Buffer.byteLength(shown)} bytes`);

		// The standalone detail tool reads the detail from the session's store, paged by byte offset.
		const detailTool = createDetailTool();
		const pages: string[] = [];
		let next: number | undefined = 0;
		while (next !== undefined) {
			const page = ok_(await detailTool.run({ ref, offset: next }, { sessionId }));
			const header = page.slice(0, page.indexOf("\n\n"));
			pages.push(page.slice(header.length + 2));
			const offset = /offset:(\d+)/u.exec(header)?.[1];
			next = offset === undefined ? undefined : Number(offset);
		}
		ok(pages.length > 1, "a detail past one page is read by offset");
		strictEqual(pages.join(""), `${detail}\n${JSON.stringify({ gaps: 3 })}`);

		// Another session's store does not hold it, and a malformed ref is refused before any read.
		sessionStore("other-session");
		match((await detailTool.run({ ref }, { sessionId: "other-session" })).kind === "error" ? "refused" : "", /refused/u);
		strictEqual((await detailTool.run({ ref: "../escape" }, { sessionId })).kind, "error");
	});

	it("a session without dispatch reads an extension result's detail_ref through the gateway (WTF-P 0.8.3 C3)", async () => {
		const sessionId = "detail-reach-session";
		sessionStore(sessionId);
		const detail = "the whole outline, as the extension returned it";
		const ref = storeToolDetail(sessionId, detail);

		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: pancodeStateDir() }),
			autonomy: () => "default",
		});
		registry.register(createGatewayTool({ registry }));
		strictEqual(registry.get(ToolNames.Detail), undefined, "a session registers no detail capability until needed");
		ensureDetailTool(registry);
		ensureDetailTool(registry);
		const detailTool = registry.get(ToolNames.Detail);
		strictEqual(detailTool?.placement, "gateway");
		strictEqual(detailTool?.metadata?.startupPrompt, false, "no prompt map entry, so the request bytes do not move");
		deepStrictEqual(
			registry.listGateway().map((spec) => spec.name),
			[ToolNames.Detail],
		);

		const verdict = await registry.invoke(
			{ tool: ToolNames.Gateway, args: { op: "call", capability: ToolNames.Detail, args: { ref } } },
			{ sessionId },
		);
		ok(verdict.kind === "ok" && verdict.result.kind === "ok", JSON.stringify(verdict));
		ok(verdict.result.output.endsWith(detail), verdict.result.output);
	});

	const REPORT_TAIL = "Closing note: the nonuniform path never measures boundary convergence.";

	const longReport = JSON.stringify({
		completion: { state: "done", limitations: [], unverified: [] },
		mutatedPaths: [],
		validations: [{ name: "source read", passed: true, evidence: "Read the requested files; no tests ran." }],
		summary: [
			...Array.from({ length: 60 }, (_, index) => `Finding ${index + 1}. The stencil weights differ at row ${index}.`),
			REPORT_TAIL,
		].join("\n\n"),
	});

	it("a dispatch result is compact by default and monitor(mode=record) returns the whole answer (WTF-P 0.8.3 C3)", {
		timeout: 15_000,
	}, async () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.fleet.retry.maxRetries = 0;
		settings.safety.autonomy = "yolo";
		const context = dispatchStubContext({ settings });
		const agents = context.getContract("agents");
		ok(agents);
		const bundle = makeDispatchBundle(context, {
			spawnWorker: () => ({
				pid: null,
				promise: Promise.resolve({ exitCode: 0, signal: null }),
				events: (async function* () {
					yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok", durationMs: 1 } };
					yield { type: "message_end", message: { role: "assistant", content: longReport, stopReason: "stop" } };
				})(),
				abort: () => {},
				heartbeatAt: { current: Date.now() },
			}),
		});
		const dispatch = createDispatchTool({
			dispatch: bundle.contract,
			bus: context.bus,
			getAgentSpecs: () => agents.listSpecs(),
			getAutonomy: () => "yolo",
		});
		const monitor = createMonitorTool({ dispatch: bundle.contract });
		const intent = { read_roots: ["."], write_roots: [] };
		await bundle.extension.start();
		try {
			const compact = ok_(await dispatch.run({ agent: "coder", task: "Explain the stencils.", intent }, {}));
			const run = bundle.contract.listRuns()[0];
			ok(run);
			// A lone run's answer budget is 12,000 bytes, so the compact form carries this report whole (M3).
			ok(compact.includes(REPORT_TAIL), "the compact form fits the answer in the run's budget");
			match(compact, new RegExp(`- ${run.id} agent=coder exit=0`), "the run line keeps its key facts");
			match(compact, /^ {2}worker (claims|output)/mu, "the trust line stays");
			// The run line keeps what the run delivered and leaves setup diagnostics to the record. Its task declares
			// write_roots: [], so it ran read-only (XR-60) and its trust names no validation rather than an inferred one.
			match(compact, /trust="sealed; no validation observed/u);
			match(compact, /runs read-only: its intent\.write_roots: \[\] declares no writes/u);
			match(compact, /findings=no-validation/u);
			ok(!/budget_recipe_policy=|project_context=|trust_status=|route_decision=/u.test(compact), compact);

			const record = ok_(await monitor.run({ mode: "record", run_id: run.id }, {}));
			ok(record.startsWith("answer (final,"), record.slice(0, 200));
			ok(record.includes(REPORT_TAIL), "the record carries the whole answer");
			ok(record.includes("\n\nrun record:\n{"), "the sealed record follows the answer");

			// An explicit output budget asks for the full form.
			const full = ok_(
				await dispatch.run({ agent: "coder", task: "Explain the stencils.", intent, max_output_bytes: 20_000 }, {}),
			);
			ok(full.includes(REPORT_TAIL), "max_output_bytes returns the whole answer");
			match(full, /budget_recipe_policy=/u, "the full form keeps every run label");
			ok(
				Buffer.byteLength(compact) < Buffer.byteLength(full),
				`compact ${Buffer.byteLength(compact)} vs full ${Buffer.byteLength(full)}`,
			);
		} finally {
			await bundle.extension.stop?.();
		}
	});
});

/** In-prefix compaction admission (A8): which routes may summarize inside the cached request prefix, and at what cost. */
describe("in-prefix summary admission", () => {
	function model(api: string, overrides: Partial<EngineModel> = {}): EngineModel {
		return {
			id: "fixture",
			name: "fixture",
			api,
			provider: "fixture",
			baseUrl: "https://fixture.invalid",
			reasoning: false,
			input: ["text"],
			contextWindow: 200_000,
			maxTokens: 8_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			...overrides,
		} as EngineModel;
	}

	const history: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }], timestamp: 1 }];

	function agent(m: EngineModel): Agent {
		return {
			state: { model: m, messages: history },
			convertToLlm: async (messages: Message[]) => messages,
		} as unknown as Agent;
	}

	function record(m: EngineModel, cachedTokens: number | null): MainRequestRecord {
		return {
			request: { model: m, context: { messages: history }, options: {} },
			sentAt: 1_000,
			promptTokens: 20_000,
			cachedTokens,
		};
	}

	const free = { free: true };

	const unknown = { free: false };

	it("a slot cache is trusted only on a route known to bill nothing whose last request reused a prefix", async () => {
		const slot = model("openai-completions", { provider: "llamacpp" });
		const admitted = await prepareInPrefixSummary(agent(slot), record(slot, 18_432), free, undefined, 2_000);
		ok(typeof admitted === "object");
		// Prefill bills nothing for cached tokens, but up to one checkpoint of them is prefilled again.
		const tailCost = admitted.inputCost("") - 4096;
		ok(tailCost > 0 && tailCost < 100);
		strictEqual(await prepareInPrefixSummary(agent(slot), record(slot, 0), free, undefined, 2_000), "no-cache-reuse");
	});

	it("an unpriced completions gateway reporting cache reads stays unknown and is refused", async () => {
		// LiteLLM-style gateway with no declared rates: zero catalog cost, but its backend and cache are unknown.
		const gateway = model("openai-completions", { provider: "litellm" });
		strictEqual(
			await prepareInPrefixSummary(agent(gateway), record(gateway, 18_432), unknown, undefined, 2_000),
			"lifetime-unknown",
		);
		const pricedGateway = model("openai-completions", { cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } });
		strictEqual(
			await prepareInPrefixSummary(agent(pricedGateway), record(pricedGateway, 18_432), unknown, undefined, 2_000),
			"lifetime-unknown",
		);
	});

	it("OpenAI Responses prices the cached prefix from the catalog and expires with the hosted lifetime", async () => {
		const responses = model("openai-responses", { cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 0 } });
		const admitted = await prepareInPrefixSummary(agent(responses), record(responses, 0), unknown, undefined, 2_000);
		ok(typeof admitted === "object");
		const tailCost = admitted.inputCost("") - 0.1 * 20_000;
		ok(tailCost > 0 && tailCost < 100);
		strictEqual(
			await prepareInPrefixSummary(agent(responses), record(responses, 0), unknown, undefined, 1_000 + 300_000),
			"expired",
		);
		const google = model("google-generative-ai");
		strictEqual(
			await prepareInPrefixSummary(agent(google), record(google, 0), unknown, undefined, 2_000),
			"unsupported-api",
		);
	});

	it("openai-codex-responses qualifies for in-prefix compaction with disableContinuation and preserves wire prefix", async () => {
		const codex = openaiCodex.synthesizeModel(
			{ id: "fixture", runtime: "openai-codex", url: "https://codex.invalid/backend-api" },
			"gpt-6-luna",
			null,
		);
		const claims = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct_fixture" } }));
		const fakeJwt = `e30.${claims.toString("base64url")}.sig`;
		const tools: Tool[] = [
			{ name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) },
		];
		const mainContext = normalizeContext({ systemPrompt: "System instructions.", tools, messages: history });
		const mainOptions = { sessionId: "pancode-m-head-0", apiKey: fakeJwt, transport: "sse" as const };
		const captured: Array<{ body: Record<string, unknown>; sessionHeader: string | null }> = [];
		const captureFetch: typeof globalThis.fetch = async (_input, init) => {
			const raw = init?.body;
			const text =
				typeof raw === "string" ? raw : raw instanceof Uint8Array ? zstdDecompressSync(raw).toString("utf8") : "{}";
			const headers = new Headers(init?.headers);
			captured.push({
				body: JSON.parse(text) as Record<string, unknown>,
				sessionHeader: headers.get("session_id") ?? headers.get("session-id"),
			});
			const response = { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 10, output_tokens: 1 } };
			return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		await engineMainStreamSimple(codex, mainContext, { ...mainOptions, fetch: captureFetch }).result();
		const last: MainRequestRecord = {
			request: { model: codex, context: mainContext, options: mainOptions },
			sentAt: 1_000,
			promptTokens: 20_000,
			cachedTokens: 16_000,
		};
		const codexAgent = {
			state: { model: codex, messages: mainContext.messages },
			convertToLlm: async (messages: Message[]) => messages,
			getApiKey: async () => fakeJwt,
		} as unknown as Agent;
		const admitted = await prepareInPrefixSummary(codexAgent, last, unknown, undefined, 2_000);
		ok(typeof admitted === "object");
		strictEqual(await prepareInPrefixSummary(codexAgent, last, unknown, undefined, 1_000 + 300_000), "expired");
		const stream = admitted.stream("Summarize this conversation.", { maxTokens: 512, fetch: captureFetch });
		await stream.result();
		const [mainReq, summaryReq] = captured;
		ok(mainReq && summaryReq, "captured both main and in-prefix summary requests");
		const mainInput = mainReq.body.input as unknown[];
		const summaryInput = summaryReq.body.input as Array<Record<string, unknown>>;
		ok(Array.isArray(mainInput) && Array.isArray(summaryInput));
		deepStrictEqual(
			summaryInput.slice(0, mainInput.length),
			mainInput,
			"in-prefix summary leading items must equal the main request's normalized tools/system/history prefix",
		);
		strictEqual(summaryInput.length, mainInput.length + 1);
		deepStrictEqual(summaryInput.at(-1), {
			role: "user",
			content: [{ type: "input_text", text: "Summarize this conversation." }],
		});
		strictEqual(summaryReq.body.prompt_cache_key, mainReq.body.prompt_cache_key);
		strictEqual(summaryReq.sessionHeader, mainReq.sessionHeader);
		strictEqual(summaryReq.body.max_output_tokens, 512);
		strictEqual(summaryReq.body.previous_response_id, undefined);
	});
});

describe("runCompactionFlow chat-route fallback on override window overflow", () => {
	const WINDOWS = { "small-ov": 2_500, "mid-ov": 30_000, "big-chat": 100_000, "eq-chat": 30_000, "lt-chat": 20_000 };
	const OVERFLOW = "prompt is too long: 35000 tokens > 30000 maximum";
	const EMPTY_USAGE = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const SUMMARY = syntheticCompactionSummary("Chat-route fallback summary");
	let faux: ReturnType<typeof registerEngineFauxProvider>;
	beforeEach(() => {
		faux = registerEngineFauxProvider({
			api: "compaction-fallback-fixture",
			models: Object.entries(WINDOWS).map(([id, contextWindow]) => ({ id, contextWindow, maxTokens: 1024 })),
			tokensPerSecond: 0,
		});
	});
	afterEach(() => faux.unregister());

	const setup = (override: keyof typeof WINDOWS, chat: keyof typeof WINDOWS) => {
		const called: string[] = [];
		const modelIds = Object.keys(WINDOWS);
		const caps = (contextWindow: number) => ({
			...EMPTY_CAPABILITIES,
			chat: true,
			tools: true,
			streaming: true,
			contextWindow,
			maxTokens: 1024,
		});
		const probeModelCapabilities = Object.fromEntries(Object.entries(WINDOWS).map(([id, w]) => [id, caps(w)]));
		const runtime: RuntimeDescriptor = {
			...litellm,
			id: "litellm",
			auth: "none",
			defaultCapabilities: caps(100_000),
			synthesizeModel: (_c, id) => {
				const resolved = faux.getModel(id);
				ok(resolved);
				return { ...resolved };
			},
		};
		const statuses = ["chat", "override"].map((id) => ({
			connection: { id, runtime: "litellm", url: "http://127.0.0.1:0", defaultModel: chat, wireModels: modelIds },
			runtime,
			available: true,
			capabilities: caps(100_000),
			probeModelCapabilities,
			discoveredModels: modelIds,
			discoveredModelsSource: "probe" as const,
			health: { status: "healthy" as const, lastCheckAt: null, lastError: null, latencyMs: null },
		}));
		const providers = {
			list: () => statuses,
			getConnection: (id: string) => statuses.find((s) => s.connection.id === id)?.connection ?? null,
			getRuntime: (id: string) => (id === runtime.id ? runtime : null),
			probeConnection: async (id: string) => statuses.find((s) => s.connection.id === id) ?? statuses[0],
			getDetectedReasoning: () => null,
			knowledgeBase: null,
		} as unknown as ProvidersContract;
		const entries: SessionEntry[] = chain([
			message("u-old", "user", { text: "Earlier baseline." }),
			{
				kind: "compactionSummary",
				turnId: "cs-prev",
				parentTurnId: null,
				timestamp,
				firstKeptTurnId: "u0",
				tokensBefore: 12_000,
				messagesSummarized: 1,
				isSplitTurn: false,
				summary: syntheticCompactionSummary("prior constraint.\n".repeat(320)),
			},
			message("u0", "user", { text: "requirement alpha.\n".repeat(40) }),
			message("a0", "assistant", { content: [{ type: "text", text: "finding beta.\n".repeat(40) }] }),
			message("u-recent", "user", { text: "Wrap up." }),
			message("a-recent", "assistant", { content: [{ type: "text", text: "Done." }] }),
		]);
		const session = {
			current: () => ({ id: "s1", cwd: process.cwd(), createdAt: timestamp }),
			leafId: () => entries.at(-1)?.turnId ?? null,
			readEntries: () => [...entries],
			appendEntry: (e: Omit<SessionEntry, "timestamp">) => entries.push({ ...e, timestamp } as SessionEntry),
			flushAppends: () => {},
		} as unknown as SessionContract;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.connection = "chat";
		settings.chat.model = chat;
		settings.presets = { use: "side", side: { compaction: `override/${override}` } };
		const reply =
			(errorMessage?: string): FauxResponseFactory =>
			(_ctx, _opts, _state, m) => {
				called.push(m.id);
				return {
					role: "assistant",
					content: errorMessage ? [] : [{ type: "text", text: SUMMARY }],
					api: m.api,
					provider: m.provider,
					model: m.id,
					usage: EMPTY_USAGE,
					stopReason: errorMessage ? "error" : "stop",
					...(errorMessage ? { errorMessage } : {}),
					timestamp: Date.now(),
				};
			};
		const run = () =>
			runCompactionFlow(
				(_s, history, leaf) => buildModelReplayAgentMessagesFromTurns(history, leaf ? { activeLeafTurnId: leaf } : {}),
				session,
				settings,
				providers,
				undefined,
				"force",
				undefined,
				{ keepRecentTokens: 200 },
			);
		return { called, entries, reply, run };
	};

	it("falls back to the chat route before send when history exceeds the override window", async () => {
		const { called, entries, reply, run } = setup("small-ov", "big-chat");
		faux.setResponses([reply()]);
		const result = await run();
		ok(result?.checkpointId);
		deepStrictEqual(called, ["big-chat"]);
		strictEqual(result.usage?.connectionId, "chat");
		strictEqual(result.usage?.modelId, "big-chat");
		const saved = entries.at(-1);
		ok(saved?.kind === "compactionSummary" && saved.turnId === result.checkpointId);
		strictEqual(saved.usage?.connectionId, "chat");
		strictEqual(saved.usage?.modelId, "big-chat");
		strictEqual(saved.usage?.apiCalls, 1);
		ok((saved.usage?.totalTokens ?? 0) > 0);
	});

	it("falls back to the chat route exactly once on a provider context-overflow error", async () => {
		const okRun = setup("mid-ov", "big-chat");
		faux.setResponses([okRun.reply(OVERFLOW), okRun.reply()]);
		const result = await okRun.run();
		ok(result?.checkpointId);
		deepStrictEqual(okRun.called, ["mid-ov", "big-chat"]);
		strictEqual(result.usage?.connectionId, "chat");
		strictEqual(result.usage?.modelId, "big-chat");

		const failRun = setup("mid-ov", "big-chat");
		faux.setResponses([failRun.reply(OVERFLOW), failRun.reply(OVERFLOW), failRun.reply()]);
		await rejects(failRun.run(), /prompt is too long/);
		deepStrictEqual(failRun.called, ["mid-ov", "big-chat"]);
	});

	it("falls back to the chat route exactly once on a cold slot, even to a smaller window", async () => {
		const COLD = "409 model_not_resident: mid-ov";
		const okRun = setup("mid-ov", "lt-chat");
		faux.setResponses([okRun.reply(COLD), okRun.reply()]);
		const result = await okRun.run();
		ok(result?.checkpointId);
		deepStrictEqual(okRun.called, ["mid-ov", "lt-chat"]);
		strictEqual(result.usage?.modelId, "lt-chat");

		const failRun = setup("mid-ov", "lt-chat");
		faux.setResponses([failRun.reply(COLD), failRun.reply(COLD), failRun.reply()]);
		await rejects(failRun.run(), /model_not_resident/);
		deepStrictEqual(failRun.called, ["mid-ov", "lt-chat"]);
	});

	it("does not fall back when the chat route window is less than or equal to the override window", async () => {
		for (const chat of ["lt-chat", "eq-chat"] as const) {
			const { called, entries, reply, run } = setup("mid-ov", chat);
			const before = entries.length;
			faux.setResponses([reply(OVERFLOW), reply()]);
			await rejects(run(), /prompt is too long/);
			deepStrictEqual(called, ["mid-ov"]);
			strictEqual(entries.length, before);
		}
	});
});
