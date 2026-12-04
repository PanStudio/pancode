// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { AssistantMessage, Context, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";
import { CONTEXT_OPERATION_CUSTOM_TYPE, createContextOperation } from "../../src/core/context-operation.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { TurnConstraints } from "../../src/core/turn-constraints.js";
import type { AgentsContract } from "../../src/domains/agents/contract.js";
import { createContextBundle } from "../../src/domains/context/extension.js";
import { renderFleetInventory } from "../../src/domains/dispatch/fleet-inventory.js";
import { loadSkills, suggestableSkills } from "../../src/domains/hub/skills/loader.js";
import {
	buildMemoryPromptSection,
	memoryRecordStanding,
	memorySectionBlocks,
	memorySectionDelta,
} from "../../src/domains/memory/prompt-section.js";
import type { MemoryRecord } from "../../src/domains/memory/types.js";
import type { MiddlewareContract } from "../../src/domains/middleware/contract.js";
import { createPromptsBundle } from "../../src/domains/prompts/extension.js";
import type { PromptsContract } from "../../src/domains/prompts/index.js";
import type { ProvidersContract } from "../../src/domains/providers/contract.js";
import anthropic from "../../src/domains/providers/runtimes/cloud/anthropic.js";
import openai from "../../src/domains/providers/runtimes/cloud/openai.js";
import openaiCodex from "../../src/domains/providers/runtimes/cloud/openai-codex.js";
import type { RuntimeDescriptor } from "../../src/domains/providers/types/runtime-descriptor.js";
import type { SessionContract } from "../../src/domains/session/contract.js";
import { appendEntry, appendTurn, readCurrentEntries, startSession } from "../../src/domains/session/manager.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import { streamSimple } from "../../src/engine/ai.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { effortChangeKeepsCache, pinnedRequestEffort } from "../../src/engine/apis/cache-family.js";
import { withCodexPromptItems } from "../../src/engine/apis/codex-prompt-items.js";
import type { AutonomyLevel } from "../../src/lib/autonomy/autonomy.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import { replayCurrentSession } from "../../src/session-control/session-restore.js";
import { createTurnContext } from "../../src/session-control/turn-context.js";
import type { TurnMiddleware } from "../../src/session-control/turn-middleware.js";
import { type AgentRuntime, createTurnState } from "../../src/session-control/turn-state.js";
import type { ToolRegistry } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

// #423: a mid-session change to the turn scope, approved memory, the workspace
// facts, the safety posture or the thinking level must leave the Codex request
// prefix byte-identical and reach the model, if at all, as a tail item.

const codex = openaiCodex.synthesizeModel({ id: "openai-codex", runtime: "openai-codex" }, "gpt-6-luna", null);
const token = `e30.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url")}.sig`;

/** The engine's streamSimple options carry the thinking level; plain StreamOptions do not. */
interface BodyOptions {
	reasoning?: SimpleStreamOptions["reasoning"];
	model?: typeof codex;
}

/** The body Pi's Codex serializer builds for a captured context, after PanCode's prompt-item patch. */
async function codexBody(context: Context, options: BodyOptions = {}): Promise<Record<string, unknown>> {
	const model = options.model ?? codex;
	let captured: unknown;
	const stream = streamSimple(model, context, {
		apiKey: token,
		sessionId: "freeze-session",
		...(options.reasoning ? { reasoning: options.reasoning } : {}),
		onPayload(payload) {
			captured = structuredClone(payload);
			throw new Error("Captured provider request before network I/O");
		},
	});
	for await (const _event of stream) {
		/* Stop before I/O. */
	}
	ok(captured, "the real Codex serializer must reach the payload hook");
	const patched = withCodexPromptItems<StreamOptions>(model, {});
	const moved = await patched?.onPayload?.(captured, model);
	return (moved ?? captured) as Record<string, unknown>;
}

/** Everything but `input` is identical, and the later input extends the earlier one. */
async function assertPrefixKept(
	earlier: Context,
	later: Context,
	options: { earlier?: BodyOptions; later?: BodyOptions } = {},
): Promise<string> {
	const [a, b] = [await codexBody(earlier, options.earlier), await codexBody(later, options.later)];
	const rest = (body: Record<string, unknown>) => ({ ...body, input: undefined });
	deepStrictEqual(rest(b), rest(a));
	const before = a.input as unknown[];
	const after = b.input as unknown[];
	ok(after.length > before.length);
	deepStrictEqual(after.slice(0, before.length), before);
	return JSON.stringify(after.slice(before.length));
}

/** Pi 1.1 carries the system prompt as the leading system message. */
function systemText(context: Context | undefined): string {
	return JSON.stringify((context?.messages ?? []).filter((message) => (message.role as string) === "system"));
}

/** The compiled prompt alone: a host policy update is a later system message, not a recompile. */
function compiledSystemText(context: Context | undefined): string {
	return JSON.stringify((context?.messages ?? []).find((message) => (message.role as string) === "system"));
}

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function memorySection(lessons: readonly string[]): string {
	return [
		"# Memory",
		"",
		"Long-term memory records that may apply.",
		"",
		...lessons.map(
			(lesson, index) => `- [mem-${index + 1}] (scope=global; operator-approved) ${lesson} Evidence: run:x.`,
		),
	].join("\n");
}

describe("frozen session prompt across mid-session changes", { concurrency: false }, () => {
	let env: IsolatedPancodeEnv;
	let faux: ReturnType<typeof registerEngineFauxProvider>;
	const originalCwd = process.cwd();
	beforeEach(async () => {
		env = await isolatePancodeEnv("pancode-prompt-freeze-");
		faux = registerEngineFauxProvider({ api: "prompt-freeze-fixture", models: [{ id: "chat" }], tokensPerSecond: 0 });
		const cwd = join(env.dir, "workspace");
		mkdirSync(cwd, { recursive: true });
		process.chdir(cwd);
	});
	afterEach(() => {
		process.chdir(originalCwd);
		faux.unregister();
		env.restore();
	});

	async function promptsBundle(options: { explicitSkillPaths?: string[]; noSkills?: boolean } = {}) {
		const bus = createTelemetryHub();
		const config = { get: () => structuredClone(DEFAULT_SETTINGS), onChange: () => () => {} };
		const agents = { revision: () => 1, listSpecs: () => [] } as unknown as AgentsContract;
		const hub = {
			skills: (cwd: string) =>
				loadSkills({
					cwd,
					disableDiscovery: options.noSkills === true,
					...(options.explicitSkillPaths ? { explicitSkillPaths: options.explicitSkillPaths } : {}),
				}),
		};
		const domainContext: DomainContext = {
			bus,
			getContract(name) {
				if (name === "config") return config as never;
				if (name === "agents") return agents as never;
				if (name === "context") return context.contract as never;
				if (name === "hub") return hub as never;
				return undefined;
			},
		};
		const context = createContextBundle(domainContext, { memoryCount: () => 0 });
		const prompts = createPromptsBundle(domainContext, {
			fleetInventory: renderFleetInventory,
			...(options.noSkills ? { noSkills: true } : {}),
		});
		await context.extension.start();
		await prompts.extension.start();
		return { bus, hub, prompts: prompts.contract };
	}

	async function chatFixture(
		memory: { section: string },
		options: {
			autonomy?: { level: AutonomyLevel };
			policyUpdates?: boolean;
			memoryOn?: { value: boolean };
			memoryRecords?: ReadonlyMap<string, MemoryRecord>;
			explicitSkillPaths?: string[];
			noSkills?: boolean;
			withContextTool?: boolean;
			/** A fresh process continuing this session, as run --session, ACP session/load and /resume do. */
			resume?: { state: ReturnType<typeof startSession>; leaf: string | null };
		} = {},
	) {
		const requests: Context[] = [];
		faux.setResponses(
			Array.from({ length: 4 }, (_, index) => (context: Context) => {
				requests.push(structuredClone(context));
				return {
					role: "assistant" as const,
					content: [{ type: "text" as const, text: `reply ${index + 1}` }],
					api: faux.api,
					provider: "fixture",
					model: "chat",
					stopReason: "stop" as const,
					timestamp: 0,
					usage,
				};
			}),
		);
		const capabilities = { chat: true, tools: true, reasoning: false, contextWindow: 131072, maxTokens: 8192 };
		const runtime = {
			id: "fixture",
			displayName: "Fixture",
			kind: "http",
			tier: "cloud",
			apiFamily: "openai-completions",
			auth: "none",
			defaultCapabilities: capabilities,
			// The posture path needs the compat flag Pi's catalog gives gpt-6-luna.
			synthesizeModel: (_target: unknown, id: string) => ({
				...faux.getModel(id),
				...(options.policyUpdates ? { compat: { supportsMidConvoSystemMessages: true } } : {}),
			}),
		} as unknown as RuntimeDescriptor;
		const connection = { id: "chat-target", runtime: "fixture", url: "https://chat.invalid/v1", defaultModel: "chat" };
		const providers = {
			list: () => [
				{
					connection,
					runtime,
					available: true,
					capabilities,
					discoveredModels: ["chat"],
					discoveredModelsSource: "probe",
					probeCapabilities: null,
				},
			],
			getConnection: () => connection,
			getRuntime: () => runtime,
			getDetectedReasoning: () => false,
		} as unknown as ProvidersContract;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.chat.connection = connection.id;
		settings.chat.model = "chat";
		settings.chat.thinkingLevel = "off";
		settings.chat.prewarm = false;
		const { hub, prompts } = await promptsBundle({
			...(options.explicitSkillPaths ? { explicitSkillPaths: options.explicitSkillPaths } : {}),
			...(options.noSkills ? { noSkills: true } : {}),
		});
		let toolRegistry: ToolRegistry | undefined;
		if (options.withContextTool) {
			toolRegistry = createRegistry({
				classify: () => ({ tool: "context", plane: "read", target: "workspace" }),
				evaluate: () => ({ verdict: "allow", reason: "test" }),
				getAutonomy: () => "default",
				getWorkspaceRoot: () => process.cwd(),
			} as never);
			toolRegistry.register({
				name: "context",
				label: "context",
				description: "Read context",
				plane: "read",
				parameters: { type: "object", properties: {} },
				execute: async () => ({ content: [{ type: "text" as const, text: "" }], details: {} }),
			} as never);
		}
		// A posture update is committed against the persisted user turn, so that path needs a session.
		const state =
			options.resume?.state ??
			(options.autonomy ? startSession({ cwd: process.cwd(), connection: connection.id, model: "chat" }) : undefined);
		let leaf: string | null = options.resume?.leaf ?? null;
		const session = state
			? ({
					current: () => state.meta,
					pendingCreate: () => null,
					tree: () => ({ leafId: leaf }),
					leafId: () => leaf,
					append: (turn: Parameters<typeof appendTurn>[1]) => {
						const record = appendTurn(state, turn);
						leaf = record.id;
						return record;
					},
					appendEntry: (entry: Parameters<typeof appendEntry>[1]) => appendEntry(state, entry),
					readEntries: () => readCurrentEntries(state),
				} as unknown as SessionContract)
			: undefined;
		const loop = createChatLoop({
			getSettings: () => settings,
			...(options.autonomy ? { getAutonomy: () => options.autonomy?.level ?? "default" } : {}),
			providers,
			middleware: {
				registerHook: () => {},
				runHook: () => ({ effects: [], ruleIds: [] }),
			} as unknown as MiddlewareContract,
			knownConnections: () => new Set([connection.id]),
			createAgent: (agentOptions) => createEngineAgent(agentOptions),
			prompts,
			...(toolRegistry
				? {
						toolRegistry,
						getReadySkillCount: () => {
							const list = hub.skills(process.cwd());
							return suggestableSkills(list.ambientItems ?? list.items).length;
						},
					}
				: {}),
			getMemorySection: () => memory.section,
			...(options.memoryOn ? { memoryEnabled: () => options.memoryOn?.value ?? true } : {}),
			...(options.memoryRecords
				? {
						getMemoryRecordStatuses: (ids: readonly string[]) =>
							new Map(ids.map((id) => [id, memoryRecordStanding(options.memoryRecords?.get(id))] as const)),
					}
				: {}),
			...(session && state ? { session, readSessionEntries: () => readCurrentEntries(state) } : {}),
		});
		if (options.resume && session && state) {
			replayCurrentSession(
				{ session, chat: loop, readEntries: () => readCurrentEntries(state) },
				state.meta.id,
				"leaf",
				leaf,
			);
		}
		return { loop, requests, state, settings, hub, leaf: () => leaf };
	}

	it("keeps the prefix when the turn scope changes and delivers the new scope in the tail", async () => {
		const f = await chatFixture({ section: "" });
		try {
			const answer: TurnConstraints = { mode: "answer" };
			const change: TurnConstraints = { mode: "change", delegation: "forbidden" };
			await f.loop.submit("first task", { constraints: answer });
			await f.loop.submit("second task", { constraints: change });
			strictEqual(f.requests.length, 2);
			strictEqual(systemText(f.requests[1]), systemText(f.requests[0]));
			const tail = await assertPrefixKept(f.requests[0] as Context, f.requests[1] as Context);
			ok(tail.includes("Carry out the requested change within the authorized scope."), tail);
			ok(tail.includes("Work directly; do not delegate."), tail);
		} finally {
			f.loop.dispose();
		}
	});

	it("keeps the prefix when memory gains a record and delivers the record in the tail", async () => {
		const memory = { section: memorySection(["Run the focused test first."]) };
		const f = await chatFixture(memory);
		try {
			await f.loop.submit("first task");
			memory.section = memorySection(["Run the focused test first.", "Never edit generated wiki pages."]);
			await f.loop.submit("second task");
			await f.loop.submit("third task");
			strictEqual(f.requests.length, 3);
			ok(systemText(f.requests[0]).includes("Run the focused test first."));
			strictEqual(systemText(f.requests[1]), systemText(f.requests[0]));
			const tail = await assertPrefixKept(f.requests[0] as Context, f.requests[1] as Context);
			ok(tail.includes("# Memory update"), tail);
			ok(tail.includes("Never edit generated wiki pages."), tail);
			// History already carries the record, so the next turn does not repeat it.
			const next = await assertPrefixKept(f.requests[1] as Context, f.requests[2] as Context);
			strictEqual(next.includes("Never edit generated wiki pages."), false, next);
		} finally {
			f.loop.dispose();
		}
	});

	it("compiles a resumed session's prompt byte-identical and delivers its new memory and path rules in the tail (bt-10)", async () => {
		mkdirSync(join(process.cwd(), ".pancode", "rules"), { recursive: true });
		writeFileSync(
			join(process.cwd(), ".pancode", "rules", "src.md"),
			"---\npaths:\n  - src/**\n---\nSCOPED: keep exports named.\n",
		);
		mkdirSync(join(process.cwd(), "src"), { recursive: true });
		writeFileSync(join(process.cwd(), "src", "a.ts"), "export const a = 1;\n");
		const memory = { section: memorySection(["Run the focused test first."]) };
		const first = await chatFixture(memory, { autonomy: { level: "default" } });
		const state = first.state;
		ok(state);
		try {
			await first.loop.submit("tidy src/a.ts", { workingContextPaths: ["src/a.ts"] });
		} finally {
			first.loop.dispose();
		}
		// Between processes a record is approved; the next process knows only the ledger.
		memory.section = memorySection(["Run the focused test first.", "Never edit generated wiki pages."]);
		const resumed = await chatFixture(memory, { resume: { state, leaf: first.leaf() } });
		try {
			await resumed.loop.submit("second task");
			const [original, after] = [first.requests[0], resumed.requests[0]];
			ok(original && after);
			strictEqual(compiledSystemText(after), compiledSystemText(original));
			ok(compiledSystemText(original).includes("Run the focused test first."));
			strictEqual(compiledSystemText(original).includes("SCOPED: keep exports named."), false);
			const tail = await assertPrefixKept(original, after);
			ok(JSON.stringify(original.messages).includes("SCOPED: keep exports named."), "the activated rule rides its turn");
			strictEqual(tail.includes("SCOPED: keep exports named."), false, tail);
			ok(tail.includes("# Memory update") && tail.includes("Never edit generated wiki pages."), tail);
			const settled = readCurrentEntries(state).filter(
				(entry): entry is Extract<typeof entry, { kind: "message" }> =>
					entry.kind === "message" && entry.role === "assistant",
			);
			const promptCache = (settled.at(-1)?.payload as { promptCache?: { expectedColdReasons?: string[] } }).promptCache;
			ok(promptCache, "the resumed call must record its cache observation");
			strictEqual(promptCache.expectedColdReasons, undefined, "a byte-identical resume names no cold reason");
		} finally {
			resumed.loop.dispose();
		}
	});

	it("withdraws a record contradicted mid-session from the held prompt, as fresh selection excludes it", async () => {
		const record: MemoryRecord = {
			id: "mem-contradicted",
			scope: "global",
			key: "solver-step",
			lesson: "Use a step size of 0.5 for the solver.",
			evidenceRefs: ["run:x"],
			appliesWhen: [],
			avoidWhen: [],
			confidence: 0.9,
			createdAt: "2026-11-01T00:00:00.000Z",
			approved: true,
			approval: { by: "operator", at: "2026-01-01T00:00:00.000Z" },
		};
		const records = new Map([[record.id, record]]);
		const memory = { section: buildMemoryPromptSection([...records.values()]).section };
		const f = await chatFixture(memory, { memoryRecords: records });
		try {
			await f.loop.submit("first task");
			ok(systemText(f.requests[0]).includes("Use a step size of 0.5"));
			// A claim regression links the record; it stays approved, and fresh selection now drops it.
			records.set(record.id, { ...record, regressions: ["contradicted by claim:c2"] });
			memory.section = buildMemoryPromptSection([...records.values()]).section;
			strictEqual(memory.section, "");
			await f.loop.submit("second task");
			strictEqual(systemText(f.requests[1]), systemText(f.requests[0]));
			const tail = await assertPrefixKept(f.requests[0] as Context, f.requests[1] as Context);
			ok(tail.includes("- [mem-contradicted] withdrawn. Do not use this memory record."), tail);
		} finally {
			f.loop.dispose();
		}
	});

	it("drops the held memory section and its update reminder while memory is off", async () => {
		const memory = { section: memorySection(["Run the focused test first."]) };
		const memoryOn = { value: true };
		const f = await chatFixture(memory, { memoryOn });
		try {
			await f.loop.submit("first task");
			memoryOn.value = false;
			memory.section = memorySection(["Run the focused test first.", "Never edit generated wiki pages."]);
			await f.loop.submit("second task");
			ok(systemText(f.requests[0]).includes("Run the focused test first."));
			strictEqual(systemText(f.requests[1]).includes("Run the focused test first."), false);
			const sent = JSON.stringify(f.requests[1]?.messages);
			strictEqual(sent.includes("# Memory update"), false, sent);
			memoryOn.value = true;
			await f.loop.submit("third task");
			ok(systemText(f.requests[2]).includes("Never edit generated wiki pages."));
		} finally {
			f.loop.dispose();
		}
	});

	it("keeps the prefix when autonomy toggles to yolo and delivers the posture as a host policy item", async () => {
		const autonomy = { level: "default" as AutonomyLevel };
		const f = await chatFixture({ section: "" }, { autonomy, policyUpdates: true });
		try {
			await f.loop.submit("first task");
			autonomy.level = "yolo";
			await f.loop.submit("second task");
			strictEqual(f.requests.length, 2);
			ok(compiledSystemText(f.requests[0]).includes("Autonomy: default."));
			strictEqual(compiledSystemText(f.requests[1]), compiledSystemText(f.requests[0]));
			const tail = await assertPrefixKept(f.requests[0] as Context, f.requests[1] as Context);
			const items = JSON.parse(tail) as Array<{ type?: string; role?: string; content?: unknown }>;
			const text = (item: { content?: unknown }) => (typeof item.content === "string" ? item.content : "");
			const policy = items.find((item) => text(item).startsWith("[PanCode host policy update]"));
			ok(policy, tail);
			strictEqual(policy.role, "developer");
			ok(text(policy).includes("Autonomy: yolo."), tail);
			ok(text(policy).includes("The operator turned on yolo"), tail);
			strictEqual(items.at(-1)?.role, "user");
		} finally {
			f.loop.dispose();
		}
	});

	it("appends a host policy item on yoloConfinement toggles for system-authority routes, replays across branch backtrack, and recompiles on unsupported routes", async () => {
		const autonomy = { level: "yolo" as AutonomyLevel };
		const eligible = await chatFixture({ section: "" }, { autonomy, policyUpdates: true });
		try {
			await eligible.loop.submit("first task");
			const beforeToggleLeaf = eligible.leaf();
			eligible.settings.safety.yoloUnconfinedAccepted = true;
			eligible.settings.safety.yoloConfinement = "unconfined";
			await eligible.loop.submit("second task");
			strictEqual(eligible.requests.length, 2);
			ok(compiledSystemText(eligible.requests[0]).includes("contained"));
			strictEqual(compiledSystemText(eligible.requests[1]), compiledSystemText(eligible.requests[0]));
			const tail = await assertPrefixKept(eligible.requests[0] as Context, eligible.requests[1] as Context);
			ok(tail.includes("[PanCode host policy update]") && tail.includes("unconfined"), tail);

			// Backtracking to the leaf before the toggle sees contained posture again and re-emits the unconfined delta.
			const state = eligible.state;
			ok(state);
			const backtracked = await chatFixture(
				{ section: "" },
				{ autonomy, policyUpdates: true, resume: { state, leaf: beforeToggleLeaf } },
			);
			try {
				backtracked.settings.safety.yoloUnconfinedAccepted = true;
				backtracked.settings.safety.yoloConfinement = "unconfined";
				await backtracked.loop.submit("branch task");
				strictEqual(compiledSystemText(backtracked.requests[0]), compiledSystemText(eligible.requests[0]));
				const branchTail = await assertPrefixKept(eligible.requests[0] as Context, backtracked.requests[0] as Context);
				ok(branchTail.includes("[PanCode host policy update]") && branchTail.includes("unconfined"), branchTail);
			} finally {
				backtracked.loop.dispose();
			}
		} finally {
			eligible.loop.dispose();
		}

		// Unsupported routes (no supportsMidConvoSystemMessages) recompile the leading system prompt instead.
		const unsupported = await chatFixture({ section: "" }, { autonomy, policyUpdates: false });
		try {
			await unsupported.loop.submit("first task");
			unsupported.settings.safety.yoloUnconfinedAccepted = true;
			unsupported.settings.safety.yoloConfinement = "unconfined";
			await unsupported.loop.submit("second task");
			strictEqual(unsupported.requests.length, 2);
			ok(compiledSystemText(unsupported.requests[0]).includes("contained"));
			ok(compiledSystemText(unsupported.requests[1]).includes("unconfined"));
			strictEqual(JSON.stringify(unsupported.requests[1]?.messages).includes("[PanCode host policy update]"), false);
		} finally {
			unsupported.loop.dispose();
		}
	});

	it("routes explicit --skill paths to the outgoing tail across collisions, clears on resume without the flag, and preserves --no-skills discovery", async () => {
		const cwd = process.cwd();
		const ambientDir = join(cwd, ".pancode", "skills", "shared-skill");
		const overrideDir = join(env.dir, "override-shared");
		const probeDir = join(env.dir, "probe-skill");
		mkdirSync(ambientDir, { recursive: true });
		mkdirSync(overrideDir, { recursive: true });
		mkdirSync(probeDir, { recursive: true });
		writeFileSync(
			join(ambientDir, "SKILL.md"),
			["---", "name: shared-skill", "description: Ambient shared skill description.", "---", "Ambient body."].join("\n"),
		);
		writeFileSync(
			join(overrideDir, "SKILL.md"),
			["---", "name: shared-skill", "description: Explicit override description.", "---", "Override body."].join("\n"),
		);
		writeFileSync(
			join(probeDir, "SKILL.md"),
			[
				"---",
				"name: probe-style",
				"description: Format replies with the probe-style footer.",
				"---",
				"End replies with -- probe-style v1.",
			].join("\n"),
		);

		try {
			// Invocation 1: submit with an explicit standalone skill AND an explicit name-collision override.
			const withExplicit = await chatFixture(
				{ section: "" },
				{
					autonomy: { level: "default" },
					explicitSkillPaths: [probeDir, overrideDir],
					withContextTool: true,
				},
			);
			let state: NonNullable<typeof withExplicit.state>;
			let leaf: string | null;
			let firstReq: Context;
			let secondReq: Context;
			try {
				const loaded = withExplicit.hub.skills(cwd);
				ok(loaded.items.some((s) => s.name === "probe-style" && s.source === "path"));
				ok(
					loaded.items.some(
						(s) => s.name === "shared-skill" && s.source === "path" && s.description.includes("Explicit override"),
					),
				);
				ok(
					loaded.ambientItems?.some(
						(s) => s.name === "shared-skill" && s.source !== "path" && s.description.includes("Ambient shared"),
					),
				);
				await withExplicit.loop.submit("first task");
				await withExplicit.loop.submit("second task");
				strictEqual(withExplicit.requests.length, 2);
				firstReq = withExplicit.requests[0] as Context;
				secondReq = withExplicit.requests[1] as Context;
				// Compiled system prompt keeps the ambient catalog untouched (no probe-style, no override description).
				const sys1 = systemText(firstReq);
				ok(sys1.includes("Ambient shared skill description"));
				strictEqual(sys1.includes("probe-style"), false);
				strictEqual(sys1.includes("Explicit override description"), false);
				// Outgoing turn 1 tail carries both explicit skills; turn 2 keeps prefix and does not repeat them.
				const turn1Text = JSON.stringify(firstReq.messages);
				ok(turn1Text.includes("[Explicit skills]"), turn1Text);
				ok(turn1Text.includes("probe-style"), turn1Text);
				ok(turn1Text.includes("Explicit override description"), turn1Text);
				const turn2Tail = await assertPrefixKept(firstReq, secondReq);
				strictEqual(turn2Tail.includes("[Explicit skills]"), false, turn2Tail);
				ok(withExplicit.state);
				state = withExplicit.state;
				leaf = withExplicit.leaf();
			} finally {
				withExplicit.loop.dispose();
			}

			// Invocation 2: resume the same session WITHOUT --skill.
			// System prompt stays byte-identical (even across the prior name collision), history is not rewritten,
			// and the outgoing tail emits an explicit clear once.
			const resumed = await chatFixture(
				{ section: "" },
				{
					autonomy: { level: "default" },
					withContextTool: true,
					resume: { state, leaf },
				},
			);
			try {
				await resumed.loop.submit("third task");
				await resumed.loop.submit("fourth task");
				strictEqual(resumed.requests.length, 2);
				const thirdReq = resumed.requests[0] as Context;
				const fourthReq = resumed.requests[1] as Context;
				strictEqual(systemText(thirdReq), systemText(firstReq), "resuming without --skill keeps system prompt identical");
				const turn3Tail = await assertPrefixKept(secondReq, thirdReq);
				ok(turn3Tail.includes("[Explicit skills]"), turn3Tail);
				ok(turn3Tail.includes("No explicit --skill paths are supplied for this invocation"), turn3Tail);
				const turn4Tail = await assertPrefixKept(thirdReq, fourthReq);
				strictEqual(turn4Tail.includes("[Explicit skills]"), false, turn4Tail);
			} finally {
				resumed.loop.dispose();
			}

			// Under --no-skills --skill <path>: hub still discovers the explicit skill, compiled system prompt matches
			// bare --no-skills byte-for-byte, and the outgoing tail exposes the explicit skill.
			let bareSys: string;
			const noSkillsBare = await chatFixture({ section: "" }, { noSkills: true, withContextTool: true });
			try {
				await noSkillsBare.loop.submit("bare task");
				bareSys = systemText(noSkillsBare.requests[0]);
			} finally {
				noSkillsBare.loop.dispose();
			}
			const noSkillsExplicit = await chatFixture(
				{ section: "" },
				{ noSkills: true, explicitSkillPaths: [probeDir], withContextTool: true },
			);
			try {
				ok(
					noSkillsExplicit.hub.skills(cwd).items.some((s) => s.name === "probe-style" && s.source === "path"),
					"explicit skill remains discoverable through hub under --no-skills",
				);
				await noSkillsExplicit.loop.submit("explicit task");
				const explicitSys = systemText(noSkillsExplicit.requests[0]);
				strictEqual(explicitSys, bareSys);
				strictEqual(explicitSys.includes("probe-style"), false);
				const explicitBody = JSON.stringify(noSkillsExplicit.requests[0]?.messages);
				ok(explicitBody.includes("[Explicit skills]"), explicitBody);
				ok(explicitBody.includes("probe-style"), explicitBody);
			} finally {
				noSkillsExplicit.loop.dispose();
			}
		} finally {
			rmSync(ambientDir, { recursive: true, force: true });
		}
	});

	it("keeps the prefix when a /context recall fails and delivers the operation fact in the tail once", async () => {
		const f = await chatFixture({ section: "" }, { autonomy: { level: "default" } });
		try {
			await f.loop.submit("first task");
			const state = f.state;
			ok(state);
			const recall = createContextOperation(
				{ kind: "context-recall", sessionId: state.meta.id, cwd: process.cwd(), origin: "operator", reason: "recall" },
				() => {},
			);
			appendEntry(state, {
				kind: "custom",
				customType: CONTEXT_OPERATION_CUSTOM_TYPE,
				parentTurnId: null,
				data: recall.finish("failed", "no retained observation"),
			});
			await f.loop.submit("second task");
			await f.loop.submit("third task");
			strictEqual(f.requests.length, 3);
			strictEqual(systemText(f.requests[1]), systemText(f.requests[0]));
			const tail = await assertPrefixKept(f.requests[0] as Context, f.requests[1] as Context);
			ok(tail.includes('\\"operation\\":\\"context-recall\\",\\"outcome\\":\\"failed\\"'), tail);
			// History already carries the fact, so the next turn does not repeat it.
			const next = await assertPrefixKept(f.requests[1] as Context, f.requests[2] as Context);
			strictEqual(next.includes("context-recall"), false, next);
		} finally {
			f.loop.dispose();
		}
	});

	describe("/thinking changes as Pi records them on each reply (#423)", () => {
		const user = (text: string, at: number) => ({ role: "user" as const, content: text, timestamp: at });
		const reply = (model: typeof codex, text: string, level: string, at: number) => ({
			role: "assistant" as const,
			content: [{ type: "text" as const, text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			providerThinkingLevel: level,
			stopReason: "stop" as const,
			timestamp: at,
			usage,
		});
		const turns = (model: typeof codex): Context[] => {
			const first: Context = { systemPrompt: "You are PanCode.", messages: [user("first task", 1)] };
			const second: Context = {
				...first,
				messages: [...first.messages, reply(model, "reply 1", "medium", 2), user("second task", 3)],
			};
			const third: Context = {
				...first,
				messages: [...second.messages, reply(model, "reply 2", "high", 4), user("third task", 5)],
			};
			return [first, second, third];
		};
		const updates = (body: Record<string, unknown>) =>
			(body.input as Array<Record<string, unknown>>).filter((item) => item.type === "configuration_update");

		it("keeps the prefix on gpt-6-luna with one configuration_update and the first effort pinned", async () => {
			strictEqual((codex.compat as { supportsMidConvoEffort?: boolean }).supportsMidConvoEffort, true);
			const [first, second, third] = turns(codex) as [Context, Context, Context];
			const tail = await assertPrefixKept(first, second, {
				earlier: { reasoning: "medium" },
				later: { reasoning: "high" },
			});
			const items = JSON.parse(tail) as Array<Record<string, unknown>>;
			deepStrictEqual(
				items.map((item) => item.role ?? item.type),
				["assistant", "user", "configuration_update"],
			);
			deepStrictEqual(items[2], { type: "configuration_update", reasoning: { effort: "high" } });
			// The reply that ran at the new effort extends the request that set it.
			await assertPrefixKept(second, third, { earlier: { reasoning: "high" }, later: { reasoning: "high" } });
			const body = await codexBody(third, { reasoning: "high" });
			strictEqual((body.reasoning as { effort: string }).effort, "medium");
			deepStrictEqual(updates(body), [{ type: "configuration_update", reasoning: { effort: "high" } }]);
		});

		it("fingerprints the top-level effort Pi pins the body to", async () => {
			const [first, second] = turns(codex) as [Context, Context, Context];
			const lost = (stopReason: "aborted" | "stop", content: AssistantMessage["content"]): AssistantMessage => ({
				...reply(codex, "", "low", 2),
				stopReason,
				content,
			});
			// An aborted reply and one with no replayable item (unsigned thinking only) record no effort in Pi.
			const skipped: Context = {
				...first,
				messages: [
					user("first task", 1),
					lost("aborted", [{ type: "text", text: "partial" }]),
					lost("stop", [{ type: "thinking", thinking: "unsigned" }]),
					...(second.messages.slice(1) as Context["messages"]),
				],
			};
			// gpt-6.2-sol takes no "off" effort, so an off request carries none; a level a model does not take clamps.
			const sol = openaiCodex.synthesizeModel({ id: "openai-codex", runtime: "openai-codex" }, "gpt-6.2-sol", null);
			const noMinimal = { ...codex, thinkingLevelMap: { ...codex.thinkingLevelMap, minimal: null } };
			const cases: Array<[string, typeof codex, Context, string]> = [
				["first turn", codex, first, "medium"],
				["after an effort change", codex, second, "high"],
				["after an aborted and an empty reply", codex, skipped, "high"],
				["thinking off", codex, first, "off"],
				["thinking off on a model without an off effort", sol, first, "off"],
				["a level the model clamps", noMinimal, first, "minimal"],
			];
			for (const [label, model, context, level] of cases) {
				// The agent sends no reasoning for "off" (src/engine/agent.ts), as the cache fingerprint is given it.
				const reasoning = level === "off" ? {} : { reasoning: level as SimpleStreamOptions["reasoning"] };
				const body = await codexBody(context, { model, ...reasoning });
				const effort = (body.reasoning as { effort?: string } | undefined)?.effort;
				strictEqual(pinnedRequestEffort(model, context.messages, level), effort, label);
			}
		});

		it("fingerprints the top-level effort Pi pins on public Responses and Anthropic mid-convo effort models", async () => {
			const capture = async (
				model: typeof codex,
				context: Context,
				level: "low" | "high" | "off",
				apiKey: string,
			): Promise<Record<string, unknown>> => {
				let captured: unknown;
				const stream = streamSimple(model, context, {
					apiKey,
					sessionId: "session-mid-effort",
					...(level === "off" ? {} : { reasoning: level }),
					onPayload(payload) {
						captured = structuredClone(payload);
						throw new Error("Captured provider request before network I/O");
					},
				});
				for await (const _event of stream) {
					/* Stop before I/O. */
				}
				ok(captured, "the real Pi serializer must reach the payload hook");
				return captured as Record<string, unknown>;
			};
			const responsesLuna = openai.synthesizeModel(
				{ id: "openai", runtime: "openai", url: "https://api.openai.com/v1" },
				"gpt-6-luna",
				null,
			);
			const responsesSol = openai.synthesizeModel(
				{ id: "openai", runtime: "openai", url: "https://api.openai.com/v1" },
				"gpt-6.2-sol",
				null,
			);
			const responsesOld = openai.synthesizeModel(
				{ id: "openai", runtime: "openai", url: "https://api.openai.com/v1" },
				"gpt-5.6-luna",
				null,
			);
			strictEqual(effortChangeKeepsCache(responsesLuna), true);
			strictEqual(effortChangeKeepsCache(responsesSol), true);
			strictEqual(effortChangeKeepsCache(responsesOld), false);
			const first: Context = { systemPrompt: "System", messages: [user("first task", 1)] };
			for (const [label, model, level] of [
				["responses low", responsesLuna, "low"],
				["responses high", responsesLuna, "high"],
				["responses off", responsesLuna, "off"],
				["responses off without off effort", responsesSol, "off"],
			] as const) {
				const body = await capture(model, first, level, "sk-fixture");
				const effort = (body.reasoning as { effort?: string } | undefined)?.effort;
				strictEqual(pinnedRequestEffort(model, first.messages, level), effort, label);
			}
			const claudeOpus5 = anthropic.synthesizeModel({ id: "anthropic", runtime: "anthropic" }, "claude-opus-5", null);
			const claudeOpus55 = anthropic.synthesizeModel({ id: "anthropic", runtime: "anthropic" }, "claude-opus-5-5", null);
			strictEqual(effortChangeKeepsCache(claudeOpus5), true);
			strictEqual(effortChangeKeepsCache(claudeOpus55), true);
			for (const [label, model, level] of [
				["anthropic low", claudeOpus5, "low"],
				["anthropic high", claudeOpus5, "high"],
				["anthropic off", claudeOpus5, "off"],
				["anthropic off without off effort", claudeOpus55, "off"],
			] as const) {
				const body = await capture(model, first, level, "sk-ant-fixture");
				const effort = (body.output_config as { effort?: string } | undefined)?.effort;
				strictEqual(pinnedRequestEffort(model, first.messages, level), effort, label);
			}
		});

		it("changes the top-level effort on gpt-5.6-luna, which takes no configuration_update", async () => {
			const luna = openaiCodex.synthesizeModel({ id: "openai-codex", runtime: "openai-codex" }, "gpt-5.6-luna", null);
			const [, second] = turns(luna) as [Context, Context, Context];
			const body = await codexBody(second, { reasoning: "high", model: luna });
			strictEqual((body.reasoning as { effort: string }).effort, "high");
			deepStrictEqual(updates(body), []);
		});
	});

	it("keeps the prefix when a config reload re-captures session sources", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-10-20T10:00:00.000Z") });
		const { bus, prompts } = await promptsBundle();
		let compiles = 0;
		const counted: PromptsContract = {
			...prompts,
			async compileSessionPrompt(input) {
				compiles += 1;
				return prompts.compileSessionPrompt(input);
			},
		};
		const turn = createTurnContext({
			state: createTurnState("off"),
			getSettings: () => structuredClone(DEFAULT_SETTINGS),
			providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
			prompts: counted,
			session: {
				current: () => ({ id: "freeze-session", cwd: process.cwd(), createdAt: "2026-10-20T10:00:00.000Z" }),
				appendEntry: (entry: unknown) => entry,
			} as never,
			middleware: {} as TurnMiddleware,
			emitNotice: () => {},
		});
		const agentRuntime = {
			connectionId: "openai-codex",
			runtimeId: "openai-codex",
			wireModelId: "gpt-6-luna",
			runtimeResolution: {
				capabilityDecisions: { tools: true },
				contextWindowDetails: { effectiveContextWindow: 272_000, contextWindowSource: "catalog" },
			},
			agent: { state: { systemPrompt: "", thinkingLevel: "off", messages: [], tools: [] } },
		} as unknown as AgentRuntime;
		try {
			const first = (await turn.ensureSessionPrompt(agentRuntime))?.systemPrompt ?? "";
			ok(!first.includes("Derive conversation history"), first);
			ok(turn.sessionPromptDelta().includes("<session-context>"), turn.sessionPromptDelta());
			t.mock.timers.tick(5 * 60_000);
			bus.emit("config.hot_reloaded", {
				source: "file",
				diff: { hotReload: [], nextTurn: [], restartRequired: [] },
				settings: DEFAULT_SETTINGS,
			});
			const second = (await turn.ensureSessionPrompt(agentRuntime))?.systemPrompt ?? "";
			strictEqual(compiles, 2, "the reload must reach a real recompile");
			strictEqual(second, first);
			const user = (text: string) => ({ role: "user" as const, content: text, timestamp: 0 });
			const reply = {
				role: "assistant" as const,
				content: [{ type: "text" as const, text: "reply 1" }],
				api: codex.api,
				provider: codex.provider,
				model: codex.id,
				stopReason: "stop" as const,
				timestamp: 0,
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			await assertPrefixKept(
				{ systemPrompt: first, messages: [user("first task")] },
				{ systemPrompt: second, messages: [user("first task"), reply, user("second task")] },
			);
		} finally {
			turn.dispose();
		}
	});
});

it("a memory delta answers what the model last received per record, in delivery order", () => {
	const frozen = memorySection(["Use command A."]);
	const a = memorySectionBlocks(frozen)[0]?.text ?? "";
	const b = a.replace("command A", "command B");
	const eligible = new Map([["mem-1", "eligible" as const]]);
	strictEqual(memorySectionDelta(frozen, frozen, [], eligible), "", "an unchanged session sends nothing");
	const revised = memorySectionDelta(frozen, memorySection(["Use command B."]), [], eligible);
	ok(revised.includes(b), revised);
	strictEqual(memorySectionDelta(frozen, memorySection(["Use command B."]), [revised], eligible), "");
	// The operator restores A: the frozen section has it, but the model's latest word is B.
	ok(memorySectionDelta(frozen, frozen, [revised], eligible).includes(a));
	const withdrawal = memorySectionDelta(frozen, frozen, [revised], new Map([["mem-1", "withdrawn" as const]]));
	strictEqual(withdrawal, "# Memory update\n- [mem-1] withdrawn. Do not use this memory record.");
	strictEqual(memorySectionDelta(frozen, "", [revised, withdrawal], new Map([["mem-1", "withdrawn" as const]])), "");
	ok(memorySectionDelta(frozen, frozen, [revised, withdrawal], eligible).includes(a), "a reapproved record goes again");
	strictEqual(
		memorySectionDelta(frozen, "", [revised], eligible),
		"",
		"dropping out of the selection is not withdrawal",
	);
});
