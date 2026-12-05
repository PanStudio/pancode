// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Type } from "typebox";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { ContextFoldPayload } from "../../src/core/telemetry/live-events.js";
import { type ToolName, ToolNames } from "../../src/core/tool-names.js";
import { foldWorkingSet } from "../../src/domains/context/working-set/fold.js";
import { resolveRecall } from "../../src/domains/context/working-set/recall.js";
import { SUPERSEDED_FLOOR_BYTES, selectSuperseded } from "../../src/domains/context/working-set/superseded.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import type { MiddlewareContract, MiddlewareHookRegistration } from "../../src/domains/middleware/index.js";
import { createReadStreakRegistration, READ_STREAK_REGISTRATION_ID } from "../../src/domains/middleware/read-streak.js";
import {
	EMPTY_CAPABILITIES,
	type ProvidersContract,
	type RuntimeDescriptor,
} from "../../src/domains/providers/index.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import { callChangesTree } from "../../src/domains/safety/index.js";
import {
	type ContextEvictionEntry,
	HOST_INSERT_CUSTOM_TYPE,
	type HostInsertRecord,
	type SessionEntry,
} from "../../src/domains/session/entries.js";
import { createSessionBundle } from "../../src/domains/session/extension.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { openAICompletionsApiProvider } from "../../src/engine/apis/openai-completions.js";
import { callReadWidth, callRepeatsAsRead, type DeclaredToolEffect } from "../../src/engine/loop-guard.js";
import { effectiveCallIdentity } from "../../src/engine/loop-guard-repeat.js";
import type { AgentMessage, Model } from "../../src/engine/types.js";
import { createProductionAutoCompact } from "../../src/entry/orchestrator.js";
import { type ChatLoopEvent, createChatLoop } from "../../src/session-control/chat-loop.js";
import { replayCurrentSession } from "../../src/session-control/session-restore.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { syntheticCompactionSummary } from "../harness/compaction-summary.js";
import { type CaptureServer, chatHarness, startCaptureServer, wireElements } from "../harness/context-capture.js";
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

useScratchProject("observation-aging-");

const RECORD = `record body\n${"r".repeat(40_000 - 12)}`;

const AT = "2026-09-21T09:00:00.000Z";

const text = (message: AgentMessage | undefined): string =>
	((message as { content?: Array<{ text?: string }> } | undefined)?.content ?? []).map((block) => block.text).join("");

const toolResults = (messages: AgentMessage[] | undefined): string[] =>
	(messages ?? []).filter((message) => message.role === "toolResult").map(text);

/** One OpenAI-completions SSE reply from `modelId`: the given tool calls, or the answer "done" when there are none. */
function completionReply(
	modelId: string,
	calls: ReadonlyArray<{ id: string; name: string; arguments: string }>,
): Response {
	const encoder = new TextEncoder();
	const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) =>
		encoder.encode(
			`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", model: modelId, choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
		);
	const toolRound = calls.length > 0;
	const delta = toolRound
		? {
				role: "assistant",
				tool_calls: calls.map(({ id, name, arguments: args }, index) => ({
					index,
					id,
					type: "function",
					function: { name, arguments: args },
				})),
			}
		: { role: "assistant", content: "done" };
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(chunk(delta));
			controller.enqueue(chunk({}, toolRound ? "tool_calls" : "stop"));
			controller.enqueue(encoder.encode("data: [DONE]\n\n"));
			controller.close();
		},
	});
	return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

describe("superseded results on a live session", () => {
	const SMALL = `small body\n${"s".repeat(12_000)}`;

	/** A `read` that returns the record for `record.md` and a small body for anything else. */
	const reader: ToolSpec = {
		name: ToolNames.Read,
		description: "Returns a fixed body for a path",
		parameters: Type.Object({ path: Type.String() }),
		baseActionClass: "read",
		run: async (input) => ({
			kind: "ok",
			output: (input as { path?: string }).path === "record.md" ? RECORD : SMALL,
		}),
	};

	/** Reads each path in turn, one call per request, then answers. */
	async function readsServer(paths: ReadonlyArray<string>): Promise<CaptureServer> {
		return startCaptureServer((_request, index) =>
			index < paths.length
				? { calls: [{ id: `c${index + 1}`, name: ToolNames.Read, arguments: { path: paths[index] } }] }
				: { text: "done" },
		);
	}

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

	const results = (elements: string[]): string[] => elements.filter((element) => element.startsWith("result:"));

	const noticeTexts = (events: ReadonlyArray<{ type: string }>): string[] =>
		events.flatMap((event) => (event.type === "notice" ? [String((event as { text?: unknown }).text)] : []));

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

	it("an uncached route commits a superseded read between tool batches; the ledger keeps the body and recall answers it", {
		timeout: 30_000,
	}, async (t) => {
		const server = await readsServer(["record.md", "record.md"]);
		t.after(() => server.close());
		const harness = chatHarness({ server, route: { caching: false }, tools: [reader] });
		const { folds, pruned } = observed(harness);
		try {
			await harness.submit("Read the record twice.");
			strictEqual(server.requests.length, 3);
			deepStrictEqual(results(wireElements(server.requests[1] as never)), [`result:${RECORD}`]);
			const [marker, fresh] = results(wireElements(server.requests[2] as never));
			ok(marker?.startsWith("result:[evicted ref=r1 reason=superseded_call by="), marker?.slice(0, 120));
			strictEqual(fresh, `result:${RECORD}`, "the fresh copy reaches the model");
			const entries = harness.session.readEntries() as SessionEntry[];
			const [record, ...rest] = evictions(entries);
			ok(record);
			deepStrictEqual(rest, []);
			strictEqual(record.policyId, "superseded-v1");
			strictEqual(JSON.stringify(entries).split(JSON.stringify(RECORD)).length - 1, 2, "the ledger keeps both bodies");
			const fold = folds.find((candidate) => candidate.stages.some((stage) => stage.recordId === record.turnId));
			ok(fold);
			strictEqual(fold.cause, "observation_aging");
			deepStrictEqual(fold.stages, [
				{ stage: "superseded", outcome: "committed", reason: "evicted", recordId: record.turnId },
			]);
			const [s0Pruned] = pruned.filter((event) => event.stage === "superseded");
			ok(s0Pruned);
			deepStrictEqual(
				[fold.tokensBefore, fold.tokensAfter],
				[s0Pruned.tokensBefore, s0Pruned.tokensAfter],
				"the fold states the record's own figures",
			);
			deepStrictEqual([record.tokensBefore, record.tokensAfter], [s0Pruned.tokensBefore, s0Pruned.tokensAfter]);
			ok(noticeTexts(harness.events).some((text) => text.startsWith("[context engine] superseded: 1 result")));
			const recalled = resolveRecall(entries, foldWorkingSet(entries), "r1");
			ok(recalled.ok, JSON.stringify(recalled));
			strictEqual(recalled.result.body, RECORD);
		} finally {
			await harness.close();
		}
	});

	it("a superseded set below the floor commits nothing, and the checkpoint records the hold", {
		timeout: 30_000,
	}, async (t) => {
		const server = await readsServer(["small.md", "small.md"]);
		t.after(() => server.close());
		const harness = chatHarness({ server, route: { caching: false }, tools: [reader] });
		const { folds } = observed(harness);
		try {
			await harness.submit("Read the small file twice.");
			deepStrictEqual(evictions(harness.session.readEntries() as SessionEntry[]), []);
			deepStrictEqual(results(wireElements(server.requests[2] as never)), [`result:${SMALL}`, `result:${SMALL}`]);
			const hold = folds.find((fold) =>
				fold.stages.some(
					(stage) => stage.stage === "superseded" && stage.outcome === "held" && stage.reason === "below_floor",
				),
			);
			ok(hold, JSON.stringify(folds));
			ok(hold.tokensBefore > 0, "the hold states the context it measured");
			strictEqual(hold.tokensAfter, hold.tokensBefore, "a hold changes nothing");
		} finally {
			await harness.close();
		}
	});
});

describe("which repeated calls are superseded", () => {
	const BIG = `big\n${"r".repeat(SUPERSEDED_FLOOR_BYTES + 1024)}`;

	/** The same call twice, each answered with a result past the floor, as ledger rows. */
	function repeated(name: string, args: Record<string, unknown>): SessionEntry[] {
		return ["a", "b"].flatMap((id, index) => [
			{
				kind: "message",
				turnId: `call-${id}`,
				parentTurnId: index === 0 ? null : "result-a",
				timestamp: AT,
				role: "assistant",
				payload: { content: [{ type: "toolCall", id, name, arguments: args }], stopReason: "toolUse" },
			},
			{
				kind: "message",
				turnId: `result-${id}`,
				parentTurnId: `call-${id}`,
				timestamp: AT,
				role: "tool_result",
				payload: { toolCallId: id, toolName: name, result: { content: [{ type: "text", text: BIG }] } },
			},
		]) as SessionEntry[];
	}

	const STEP = "extension_wtfp__next_step";

	const READER = "extension_wtfp__read_record";

	const RECORDER = "extension_wtfp__put_record";

	const EFFECTS: Record<string, DeclaredToolEffect> = {
		[STEP]: { readOnly: false, idempotent: false },
		[READER]: { readOnly: true, idempotent: false },
		[RECORDER]: { readOnly: false, idempotent: true },
	};

	const declared = (tool: string): DeclaredToolEffect | undefined => EFFECTS[tool];

	/** Whether S0 selects the earlier of two identical calls, classified by the loop guard as the session does. */
	function superseded(name: string, args: Record<string, unknown>): boolean {
		const entries = repeated(name, args);
		const selected = selectSuperseded({
			entries,
			sourceIds: entries.map((entry) => entry.turnId),
			view: foldWorkingSet([]),
			classify: (tool, callArgs) => ({
				identity: effectiveCallIdentity(tool, callArgs),
				read: callRepeatsAsRead(tool, callArgs, declared),
			}),
		});
		if (selected.length === 0) return false;
		deepStrictEqual(
			selected.map((candidate) => [candidate.ref.entry, candidate.by]),
			[["result-a", "result-b"]],
		);
		return true;
	}

	it("only a call A1 reads as making no change is superseded; a step tool never is (WTF-P 0.8.3 C3)", () => {
		// Extension tools: no annotations, or declared neither, answer the same arguments with a new state.
		strictEqual(superseded("extension_wtfp__unannotated", {}), false, "an extension tool with no annotations");
		strictEqual(superseded(STEP, {}), false, "a step tool declared neither read-only nor idempotent");
		strictEqual(superseded(READER, { path: "intro.md" }), true, "a read-only extension tool");
		strictEqual(superseded(RECORDER, { path: "intro.md" }), true, "an idempotent extension tool");
		// A gateway call is judged as the capability it runs.
		strictEqual(superseded("gateway", { op: "call", capability: STEP, args: {} }), false);
		strictEqual(superseded("gateway", { op: "call", capability: READER, args: { path: "intro.md" } }), true);
		// Builtins: read-class tools and plain-read bash qualify; a bash command that writes or runs a program does not.
		strictEqual(superseded("read", { path: "intro.md" }), true);
		strictEqual(superseded("grep", { pattern: "x" }), true);
		strictEqual(superseded("bash", { command: "cat intro.md | wc -l" }), true);
		strictEqual(superseded("bash", { command: "make build" }), false);
		strictEqual(superseded("bash", { command: "cat intro.md > copy.md" }), false);
		// SF-4: bash is read by its words, so a quoted operator splits nothing and a wrapped or path-spelled read is a read.
		for (const [command, read] of [
			['rg "a|b" src 2>&1', true],
			["env git status", true],
			["/usr/bin/git log -1", true],
			["git config --get user.name", true],
			["sed -n 1p intro.md", true],
			["git config user.name x", false],
			["sed -i s/a/b/ intro.md", false],
			[`awk '{print > "f"}' intro.md`, false],
			["tree -o out.txt", false],
			["rg --pre cat x .", false],
			// X1: `cd <one path>` reads and writes nothing, so a cd-prefixed read is a read and a cd-prefixed write is not.
			["cd src && rg loop .", true],
			["cd src; git status", true],
			["cd src && sed -i s/a/b/ intro.md", false],
			["cd src; make build", false],
			["cd && ls", false],
			["cd -P src && ls", false],
			["builtin cd src && ls", true],
			["command cd src && ls", true],
			// Only the builtin counts: a path-spelled, env-run, exec'd, sudo'd or xargs'd cd runs a program.
			["./cd deploy && ls", false],
			["/tmp/cd foo && ls", false],
			["env PATH=. cd foo && ls", false],
			["PATH=. env cd foo && ls", false],
			["X=1 cd foo && ls", false],
			["exec cd foo", false],
			["sudo cd foo && ls", false],
			["xargs cd foo", false],
			// A `$` in the operand is an expansion, and `${X@P}` can run code.
			[`cd \${X@P} && ls`, false],
			['cd "$X" && ls', false],
		] as const)
			strictEqual(callRepeatsAsRead("bash", { command }, declared), read, command);
		// Typed git: an inspection qualifies, a commit does not.
		strictEqual(superseded("git", { op: "status" }), true);
		strictEqual(superseded("git", { op: "commit", message: "x" }), false);
		// Any other builtin may return a new state for the same arguments.
		strictEqual(superseded("monitor", { mode: "collect" }), false);
	});

	const connection = { id: "aging-gate-fixture", runtime: "litellm", url: "http://fixture.invalid:4000" };

	const model = litellm.synthesizeModel(connection, "aging-model", null) as Model<"openai-completions">;

	/** Calls `tool` through the gateway with no arguments twice, then answers; every request sent is kept. */
	function transport(tool: string) {
		const args = JSON.stringify({ op: "call", capability: tool, args: {} });
		const requests: AgentMessage[][] = [];
		const fetch: typeof globalThis.fetch = async () => {
			const call = requests.length;
			return completionReply(model.id, call <= 2 ? [{ id: `call-${call}`, name: "gateway", arguments: args }] : []);
		};
		return { fetch, requests };
	}

	/** One uncached-route turn that calls the extension tool twice; S0 reads the registry's declared effect. */
	async function drive(effect: DeclaredToolEffect): Promise<AgentMessage[][]> {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		settings.chat.connection = connection.id;
		settings.chat.model = model.id;
		settings.chat.thinkingLevel = "off";
		settings.connections = [{ ...connection, defaultModel: model.id, cache: { retention: "none" } }];
		const runtime: RuntimeDescriptor = {
			...litellm,
			auth: "none",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true, contextWindow: 131072, maxTokens: 4096 },
			synthesizeModel: () => ({ ...model, input: ["text"], contextWindow: 131072, maxTokens: 4096 }),
		};
		const context = dispatchStubContext({ settings, runtime });
		const session = createSessionBundle(context).contract;
		const safety = context.getContract("safety");
		ok(safety);
		const registry = createRegistry({ safety, autonomy: () => "yolo" });
		registry.register(createGatewayTool({ registry }));
		let step = 0;
		registry.register({
			name: STEP as ToolName,
			placement: "gateway",
			description: "Advances the desk one step",
			parameters: Type.Object({}),
			baseActionClass: "read",
			metadata: {
				objective: "advance the desk",
				uiLabel: "wtfp/next_step",
				...effect,
				resultSizePolicy: { kind: "bounded", maxBytes: 256 * 1024 },
			},
			run: async () => {
				step += 1;
				return { kind: "ok", output: `step ${step}\n${BIG}` };
			},
		});
		const wire = transport(STEP);
		const loop = createChatLoop({
			getSettings: () => settings,
			providers: context.getContract("providers") as ProvidersContract,
			knownConnections: () => new Set([connection.id]),
			session,
			readSessionEntries: () => (session.current() ? session.readEntries() : []),
			toolRegistry: registry,
			bus: context.bus,
			createAgent: (options) =>
				createEngineAgent({
					...options,
					streamFn: (requestModel, requestContext, requestOptions) => {
						wire.requests.push(structuredClone(requestContext.messages) as AgentMessage[]);
						return openAICompletionsApiProvider.streamSimple(requestModel as Model<"openai-completions">, requestContext, {
							...requestOptions,
							apiKey: "fixture",
							fetch: (...args) => wire.fetch(...args),
						});
					},
				}),
		});
		try {
			await loop.submit("Advance twice.");
			await loop.whenSettled();
			return wire.requests;
		} finally {
			loop.dispose();
			await loop.whenSettled();
			await session.close();
		}
	}

	it("the session reads a registered tool's declared effect: a step tool's earlier result reaches the model whole", {
		timeout: 20_000,
	}, async () => {
		const stepped = await drive({ readOnly: false, idempotent: false });
		strictEqual(stepped.length, 3);
		const [first, second] = toolResults(stepped[2]);
		ok(first?.startsWith("step 1\n"), first?.slice(0, 200));
		ok(second?.startsWith("step 2\n"));

		const reader = await drive({ readOnly: true, idempotent: false });
		strictEqual(reader.length, 3);
		const [marker, fresh] = toolResults(reader[2]);
		ok(marker?.startsWith("[evicted ref=r1 reason=superseded_call by="), marker?.slice(0, 200));
		ok(fresh?.startsWith("step 2\n"));
	});
});

describe("a rebuilt, resumed or forked session sends the request the live one reached", () => {
	const SMALL = `small body\n${"s".repeat(2_000)}`;

	/** Small enough that the post-tool guard compacts after each further record read. */
	const WINDOW = 40_000;

	const connectionA = {
		id: "aging-a",
		runtime: "litellm",
		url: "http://fixture.invalid:4000",
		cache: { retention: "none" as const },
	};

	const connectionB = { ...connectionA, id: "aging-b" };

	const model = litellm.synthesizeModel(connectionA, "aging-model", null) as Model<"openai-completions">;

	/**
	 * One read per scripted path (a parallel batch of reads per path list), then an answer for every later request; every
	 * request the provider would receive is kept.
	 */
	function transport(paths: ReadonlyArray<string | ReadonlyArray<string>> = ["record.md", "record.md"]) {
		const requests: AgentMessage[][] = [];
		/** The message array each request put on the wire, as the provider received it. */
		const bodies: unknown[][] = [];
		const fetch: typeof globalThis.fetch = async (_url, init) => {
			bodies.push((JSON.parse(String(init?.body)) as { messages: unknown[] }).messages);
			const call = requests.length;
			const step = paths[call - 1];
			const batch =
				typeof step === "string"
					? [{ id: `read-${call}`, path: step }]
					: (step ?? []).map((path, index) => ({ id: `read-${call}-${index}`, path }));
			return completionReply(
				model.id,
				batch.map(({ id, path }) => ({ id, name: "read", arguments: JSON.stringify({ path }) })),
			);
		};
		return { fetch, requests, bodies };
	}

	/**
	 * A chat loop over its own session bundle, as one process holds it; every loop shares `wire`. A `window` declares that
	 * context window on the target and wires production compaction with a scripted summarizer.
	 */
	function harness(
		wire: ReturnType<typeof transport>,
		window?: number,
		extra?: { middleware: MiddlewareContract; body: (path: string) => string },
	) {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.prewarm = false;
		settings.chat.connection = connectionA.id;
		settings.chat.model = model.id;
		settings.chat.thinkingLevel = "off";
		const contextWindow = window ?? 131072;
		settings.connections = [
			{ ...connectionA, defaultModel: model.id, ...(window ? { capabilities: { contextWindow } } : {}) },
			{ ...connectionB, defaultModel: model.id },
		] as typeof settings.connections;
		const runtime: RuntimeDescriptor = {
			...litellm,
			auth: "none",
			defaultCapabilities: { ...EMPTY_CAPABILITIES, chat: true, tools: true, contextWindow, maxTokens: 4096 },
			synthesizeModel: () => ({ ...model, input: ["text"], contextWindow, maxTokens: 4096 }),
		};
		const context = dispatchStubContext({ settings, runtime });
		const session = createSessionBundle(context).contract;
		const safety = context.getContract("safety");
		ok(safety);
		const registry = createRegistry({
			safety,
			autonomy: () => "yolo",
			...(extra ? { middleware: extra.middleware } : {}),
		});
		registry.register({
			name: ToolNames.Read,
			description: "Returns the same body for a path every time",
			parameters: Type.Object({ path: Type.String() }),
			baseActionClass: "read",
			run: async (args) => ({
				kind: "ok",
				output: extra ? extra.body(String(args.path)) : args.path === "small.md" ? SMALL : RECORD,
			}),
		});
		// A turn that can edit is a writer to the read streak.
		if (extra)
			registry.register({
				name: ToolNames.Edit,
				description: "Never called",
				parameters: Type.Object({ path: Type.String() }),
				baseActionClass: "write",
				run: async () => ({ kind: "ok", output: "" }),
			});
		const events: ChatLoopEvent[] = [];
		const counter = { agents: 0, summaries: 0 };
		const providers = context.getContract("providers") as ProvidersContract;
		const loop = createChatLoop({
			getSettings: () => settings,
			providers,
			knownConnections: () => new Set([connectionA.id, connectionB.id]),
			session,
			readSessionEntries: () => (session.current() ? session.readEntries() : []),
			toolRegistry: registry,
			bus: context.bus,
			...(extra ? { middleware: extra.middleware } : {}),
			...(window
				? {
						autoCompact: createProductionAutoCompact(
							session,
							() => settings,
							providers,
							undefined,
							async () => ({
								text: syntheticCompactionSummary(`checkpoint ${++counter.summaries}`),
							}),
						),
					}
				: {}),
			createAgent: (options) => {
				counter.agents += 1;
				return createEngineAgent({
					...options,
					streamFn: (requestModel, requestContext, requestOptions) => {
						wire.requests.push(structuredClone(requestContext.messages) as AgentMessage[]);
						return openAICompletionsApiProvider.streamSimple(requestModel as Model<"openai-completions">, requestContext, {
							...requestOptions,
							apiKey: "fixture",
							fetch: (...args) => wire.fetch(...args),
						});
					},
				});
			},
		});
		loop.onEvent((event) => {
			events.push(event);
		});
		/** S0 records on the current session's ledger. */
		const records = () =>
			(session.current() ? (session.readEntries() as SessionEntry[]) : []).filter(
				(entry) => entry.kind === "contextEviction" && entry.policyId === "superseded-v1",
			).length;
		const notices = () =>
			events.filter(
				(event) =>
					event.type === "notice" && ((event as { text?: string }).text ?? "").startsWith("[context engine] superseded:"),
			).length;
		const close = async () => {
			loop.dispose();
			await loop.whenSettled();
			await session.close();
		};
		return { settings, session, loop, counter, records, notices, close };
	}

	it("a model switch that rebuilds the agent keeps the marker and writes no second record (WTF-P 0.8.3 C3)", {
		timeout: 20_000,
	}, async () => {
		const wire = transport();
		const { settings, loop, counter, records, notices, close } = harness(wire);
		try {
			await loop.submit("Read the record twice.");
			await loop.whenSettled();
			strictEqual(wire.requests.length, 3);
			const [marker, fresh] = toolResults(wire.requests[2]);
			ok(marker?.startsWith("[evicted ref=r1 reason=superseded_call by="), marker?.slice(0, 200));
			strictEqual(fresh, RECORD);
			strictEqual(records(), 1);
			strictEqual(notices(), 1);
			const built = counter.agents;

			// Another target with the same model rebuilds the agent rather than hot-swapping it.
			settings.chat.connection = connectionB.id;
			await loop.submit("Now answer.");
			await loop.whenSettled();
			strictEqual(counter.agents, built + 1, "the switch built a new agent");
			strictEqual(wire.requests.length, 4);
			const [kept, still] = toolResults(wire.requests[3]);
			strictEqual(kept, marker, "the marker reaches the rebuilt agent's request byte for byte");
			strictEqual(still, RECORD);
			strictEqual(records(), 1, "the rebuild writes no second record");
			strictEqual(notices(), 1, "nor announces one");
		} finally {
			await close();
		}
	});

	it("a resumed session, and a fork at its tip, send the request the live session had reached (D1-6)", {
		timeout: 20_000,
	}, async () => {
		// The record read is superseded past the floor and evicted; the small read is superseded below it and is not.
		const wire = transport(["record.md", "record.md", "small.md", "small.md"]);
		const first = harness(wire);
		let id: string | undefined;
		let tip: string | undefined;
		try {
			await first.loop.submit("Read the record twice, then the small file twice.");
			await first.loop.whenSettled();
			id = first.session.current()?.id;
			tip = (first.session.readEntries() as SessionEntry[]).filter((entry) => entry.kind === "message").at(-1)?.turnId;
			strictEqual(first.records(), 1);
		} finally {
			await first.close();
		}
		ok(id && tip);
		const before = toolResults(wire.requests.at(-1));
		ok(before[0]?.startsWith("[evicted ref=r1 reason=superseded_call"), before[0]?.slice(0, 200));
		strictEqual(before[2], SMALL, "below the floor the small read waits");

		const second = harness(wire);
		try {
			second.session.resume(id);
			replayCurrentSession(
				{ session: second.session, chat: second.loop, readEntries: () => second.session.readEntries() },
				id,
			);
			await second.loop.submit("Now answer.");
			await second.loop.whenSettled();
			deepStrictEqual(toolResults(wire.requests.at(-1)), before, "the resumed request carries the same results");
			strictEqual(second.records(), 1, "the resumed session writes no fresh record");
			strictEqual(second.notices(), 0);
		} finally {
			await second.close();
		}

		const third = harness(wire);
		try {
			third.session.resume(id);
			const child = third.session.fork(tip).id;
			ok(child !== id);
			strictEqual(third.records(), 1, "the fork inherits the parent's record");
			replayCurrentSession(
				{ session: third.session, chat: third.loop, readEntries: () => third.session.readEntries() },
				child,
			);
			await third.loop.submit("Answer from the fork.");
			await third.loop.whenSettled();
			deepStrictEqual(toolResults(wire.requests.at(-1)), before, "the fork sends the parent's results at its tip");
			strictEqual(third.records(), 1, "the fork writes no record of its own");
			strictEqual(third.notices(), 0);
		} finally {
			await third.close();
		}
	});

	for (const [compactions, paths] of [
		[1, ["a.md", "b.md", "c.md"]],
		[2, ["a.md", "b.md", "c.md", "d.md", "e.md"]],
	] as const) {
		it(`a resumed session extends the request the live turn sent after ${compactions} in-turn compaction(s) (bt-40)`, {
			timeout: 20_000,
		}, async () => {
			const wire = transport(paths);
			const first = harness(wire, WINDOW);
			let id: string | undefined;
			try {
				await first.loop.submit("Read the files one by one.");
				await first.loop.whenSettled();
				id = first.session.current()?.id;
				strictEqual(first.counter.summaries, compactions, "each compaction cut inside the running turn");
			} finally {
				await first.close();
			}
			ok(id);
			const live = wire.bodies.at(-1) ?? [];
			ok(JSON.stringify(live).includes("Active user instructions (verbatim)"), "the checkpoint carried the request");

			const second = harness(wire, WINDOW);
			try {
				second.session.resume(id);
				replayCurrentSession(
					{ session: second.session, chat: second.loop, readEntries: () => second.session.readEntries() },
					id,
				);
				await second.loop.submit("Now answer.");
				await second.loop.whenSettled();
			} finally {
				await second.close();
			}
			const resumed = wire.bodies.at(-1) ?? [];
			deepStrictEqual(resumed.slice(0, live.length), live, "the resumed request repeats every byte the live turn sent");
			deepStrictEqual(
				resumed.slice(live.length).map((message) => (message as { role: string }).role),
				["assistant", "user"],
			);
		});
	}

	it("the read streak's second step rides one boundary as a host insert, a cancel in preparation drops the next, and a rebuild sends the same bytes (X6)", {
		timeout: 30_000,
	}, async () => {
		// One batch of 40 reads crosses the second step; a batch of 20 more crosses the last, and that boundary is cancelled.
		const batch = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}${index}.md`);
		const wire = transport([batch("a", 40), batch("b", 20)]);
		const streak = createReadStreakRegistration({
			classifiers: { repeatsAsRead: callRepeatsAsRead, readWidth: callReadWidth, changesTree: callChangesTree },
			workspaceRoot: () => process.cwd(),
		});
		const emitted: string[] = [];
		const spied: MiddlewareHookRegistration = {
			...streak,
			evaluate(input, context) {
				const effects = streak.evaluate(input, context);
				for (const effect of effects) if (effect.kind === "inject_reminder") emitted.push(effect.message);
				return effects;
			},
		};
		let cancel = (): void => {};
		let stopped = 0;
		// The operator stops the run while the boundary after the second batch is being prepared.
		const stopper: MiddlewareHookRegistration = {
			id: "fixture.stop-in-preparation",
			description: "cancels the run in the second boundary's preparation",
			hooks: ["after_tool"],
			evaluate: () => [],
			evaluateAsync: async (input) => {
				if (input.metadata?.stage === "tool_batch_end" && wire.requests.length === 2) {
					stopped += 1;
					cancel();
				}
				return [];
			},
		};
		const extra = () => ({
			middleware: createMiddlewareBundle({ registrations: [spied, stopper] }).contract,
			body: (file: string) => `notes for ${file}`,
		});
		const second = "40 read-only calls in a row";
		const last = "60 read-only calls in a row";
		const carrying = (body: unknown[] | undefined, words: string) =>
			(body ?? []).filter((message) => JSON.stringify(message).includes(words));
		const first = harness(wire, undefined, extra());
		cancel = () => first.loop.cancel();
		let id: string | undefined;
		try {
			await first.loop.submit("Survey the notes.");
			await first.loop.whenSettled();
			id = first.session.current()?.id;
			strictEqual(stopped, 1, "the operator stopped the second boundary's preparation");
			ok(emitted.some((message) => message.includes(second)) && emitted.some((message) => message.includes(last)));
			// The second step rides the request after its batch once, last, as a host-framed user message.
			const live = wire.bodies[1] ?? [];
			strictEqual(carrying(live, second).length, 1);
			const tail = live.at(-1) as { role?: string; content?: unknown } | undefined;
			strictEqual(tail?.role, "user");
			ok(JSON.stringify(tail.content).includes(second) && JSON.stringify(tail.content).includes("<system-reminder>"));
			strictEqual((live.at(-2) as { role?: string } | undefined)?.role, "tool");
			// The cancelled boundary sent nothing and recorded nothing.
			for (const body of wire.bodies) strictEqual(carrying(body, last).length, 0);
			const entries = first.session.readEntries() as SessionEntry[];
			const inserts = entries.flatMap((entry) =>
				entry.kind === "custom" && entry.customType === HOST_INSERT_CUSTOM_TYPE ? [entry.data as HostInsertRecord] : [],
			);
			deepStrictEqual(
				inserts.map((record) => [record.source, record.rule, JSON.stringify(record.elements).includes(second)]),
				[["reminder", READ_STREAK_REGISTRATION_ID, true]],
			);
			// No reminder is filed as the operator's turn.
			const users = entries.filter((entry) => entry.kind === "message" && entry.role === "user");
			ok(
				users.every((entry) => !JSON.stringify(entry).includes("<system-reminder>")),
				JSON.stringify(users),
			);
		} finally {
			await first.close();
		}
		ok(id);
		const live = wire.bodies[1] ?? [];

		const rebuilt = harness(wire, undefined, extra());
		try {
			rebuilt.session.resume(id);
			replayCurrentSession(
				{ session: rebuilt.session, chat: rebuilt.loop, readEntries: () => rebuilt.session.readEntries() },
				id,
			);
			await rebuilt.loop.submit("Now answer.");
			await rebuilt.loop.whenSettled();
		} finally {
			await rebuilt.close();
		}
		const resumed = wire.bodies.at(-1) ?? [];
		deepStrictEqual(resumed.slice(0, live.length), live, "the rebuilt request repeats the live one through the insert");
		strictEqual(carrying(resumed, second).length, 1);
		strictEqual(carrying(resumed, last).length, 0);
	});
});
