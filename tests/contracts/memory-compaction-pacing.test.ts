// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import type { RuntimeNoticePayload } from "../../src/core/telemetry/live-events.js";
import { foldProjection } from "../../src/domains/context/fold/pressure.js";
import { createBackgroundMemoryRouting } from "../../src/domains/memory/background-route.js";
import { createFoldOffers } from "../../src/domains/memory/compaction/offers.js";
import { MemoryRuntime } from "../../src/domains/memory/runtime.js";
import type { TaskMemoryModelRequest } from "../../src/domains/memory/task-memory-policy.js";
import { releaseResidentColdRoutes } from "../../src/domains/providers/cold-route.js";
import { EMPTY_CAPABILITIES } from "../../src/domains/providers/index.js";
import litellm from "../../src/domains/providers/runtimes/protocol/litellm.js";
import type { SessionEntry } from "../../src/domains/session/index.js";
import { registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import { redactForMemoryRoute } from "../../src/lib/secrets/memory-route.js";

function messageEntry(turnId: string, role: string, payload: unknown): SessionEntry {
	return {
		kind: "message",
		turnId,
		parentTurnId: null,
		timestamp: "2026-01-01T00:00:00.000Z",
		role,
		payload,
	} as SessionEntry;
}

describe("memory observations", () => {
	it("admits a smaller compaction offer only when it fits the summarizer", () => {
		const memory = (raw: unknown) => {
			const result = validateSettings({ version: 2, context: { memory: raw } });
			deepStrictEqual(result.issues, []);
			return result.settings.context.memory.surfaces.observe;
		};
		strictEqual(DEFAULT_SETTINGS.context.memory.surfaces.observe, "off", "the default stays off");
		strictEqual(memory({ surfaces: { observe: "on" } }), "on");

		// The projection names the planner's path: live only when its live-prefix request is available.
		const fold = {
			pressure: 0.79,
			livePrefix: true as boolean | undefined,
			auto: true,
			runtimeId: "anthropic",
			trigger: 0.8,
		};
		const planner = {
			inspectLiveBudget: () =>
				({
					status: "available",
					capability: "native",
					view: {
						historical: false,
						inputTokens: fold.pressure * 100_000,
						effectiveWindow: 100_000,
						runtimeId: fold.runtimeId,
					},
					...(fold.livePrefix === undefined ? {} : { livePrefixSummary: () => fold.livePrefix }),
				}) as never,
			contextLedger: () => ({ compactionAuto: fold.auto, compactionThreshold: fold.trigger }),
		};
		strictEqual(foldProjection(planner, {})?.path, "live");
		fold.livePrefix = false;
		strictEqual(
			foldProjection(planner, {})?.path,
			"portable",
			"the chat route without a live-prefix request is portable",
		);
		fold.livePrefix = undefined;
		strictEqual(foldProjection(planner, {})?.path, "portable");
		fold.runtimeId = "openai-codex";
		strictEqual(foldProjection(planner, { provider: "native" })?.path, "native");
		fold.runtimeId = "anthropic";
		fold.auto = false;
		strictEqual(foldProjection(planner, {})?.path, "none");
		fold.auto = true;
		strictEqual(
			foldProjection({ ...planner, inspectLiveBudget: () => ({ status: "unavailable", reason: "x" }) }, {}),
			null,
		);

		const runtime = new MemoryRuntime();
		const registration = runtime.createIntervention({});
		const fitDeclines: Array<[unknown, string | null | undefined]> = [];
		const stopObs = telemetryHub().subscribe("memory.observation_recorded", (p, ctx) => {
			if (p.event === "offer-declined" && ctx?.sessionId === "sess-offer")
				fitDeclines.push([p.facts.reason, ctx.sessionId]);
		});
		try {
			const fitSlice = [messageEntry("f1", "assistant", { text: "detail ".repeat(8000), stopReason: "stop" })];
			const runFit = (text: string) => {
				const f = { memoryOffer: null as unknown, usage: null as unknown };
				const input = {
					entries: fitSlice,
					model: { contextWindow: 100_000, api: "copilot-sdk" },
					telemetry: { origin: { id: "sess-offer" } },
					offerMemory: () => ({ text, isCurrent: () => true, receipt: {} }),
				};
				const out = createFoldOffers(
					{
						input,
						entries: fitSlice,
						systemPrompt: "s",
						skeletons: new Map(),
						maxTokens: 128_000,
						summaryRoom: 6764,
						firstKept: null,
					} as never,
					f as never,
				).represent(fitSlice, fitSlice, [], false);
				return [f.memoryOffer !== null, out] as const;
			};
			const [accepted, out] = runFit("compact note");
			ok(accepted && out.includes("compact note"));
			strictEqual(runFit("oversized ".repeat(22_000))[0], false);
			deepStrictEqual(fitDeclines, [["no-fit", "sess-offer"]]);
			// C-32: a final settlement with nothing decided journals no reminder-outcomes row.
			const recorded: string[] = [];
			const stop = telemetryHub().subscribe("memory.observation_recorded", (payload) => {
				recorded.push(payload.event);
			});
			registration.reset();
			stop();
			deepStrictEqual(
				recorded.filter((event) => event === "reminder-outcomes"),
				[],
			);
		} finally {
			stopObs();
			runtime.dispose();
		}
	});
});

describe("memory history pacing", () => {
	it("a 409 stops memory with one route-stopped notice, no chat fallback, and resumes on a resident probe", async () => {
		const SLOT = "node-b/cold-memory-test";
		const CHAT = "node-a/chat-memory-test";
		const COLD = `409 model_not_resident: ${SLOT} is not loaded`;
		const ZERO = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
		const notices: RuntimeNoticePayload[] = [];
		const unsubscribe = telemetryHub().subscribe("runtime.notice_raised", (payload) => {
			if (payload.connectionId === "cold-memory-lab") notices.push(payload);
		});
		const faux = registerEngineFauxProvider({
			api: "memory-cold-route-test",
			models: [SLOT, CHAT].map((id) => ({ id, contextWindow: 100_000, maxTokens: 2048 })),
			tokensPerSecond: 0,
		});
		const sent: string[] = [];
		let slotResident = false;
		faux.setResponses(
			Array.from(
				{ length: 8 },
				() => (_c: unknown, _o: unknown, _s: unknown, model: { api: string; provider: string; id: string }) => {
					sent.push(model.id);
					const cold = model.id === SLOT && !slotResident;
					return {
						role: "assistant" as const,
						content: cold ? [] : [{ type: "text" as const, text: "<operations>[]</operations>\n<no_intervention/>" }],
						api: model.api,
						provider: model.provider,
						model: model.id,
						stopReason: cold ? ("error" as const) : ("stop" as const),
						...(cold ? { errorMessage: COLD } : {}),
						timestamp: Date.now(),
						usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: ZERO },
					};
				},
			),
		);
		const caps = {
			...EMPTY_CAPABILITIES,
			chat: true,
			tools: true,
			streaming: true,
			contextWindow: 100_000,
			maxTokens: 2048,
		};
		const runtime = {
			...litellm,
			id: "litellm",
			auth: "none" as const,
			defaultCapabilities: caps,
			synthesizeModel: (_c: unknown, id: string) => ({ ...faux.getModel(id) }),
		};
		const status: {
			connection: { id: string; runtime: string; url: string; defaultModel: string; wireModels: string[] };
			runtime: typeof runtime;
			available: boolean;
			capabilities: typeof caps;
			probeModelCapabilities: Record<string, typeof caps>;
			discoveredModels: string[];
			discoveredModelStates?: Record<string, { state: "loaded" | "unloaded"; detail: string }>;
			discoveredModelsSource: "probe";
			health: { status: "healthy"; lastCheckAt: string; lastError: null; latencyMs: number };
		} = {
			connection: {
				id: "cold-memory-lab",
				runtime: "litellm",
				url: "http://127.0.0.1:0",
				defaultModel: CHAT,
				wireModels: [SLOT, CHAT],
			},
			runtime,
			available: true,
			capabilities: caps,
			probeModelCapabilities: { [SLOT]: caps, [CHAT]: caps },
			discoveredModels: [SLOT, CHAT],
			discoveredModelsSource: "probe",
			health: { status: "healthy", lastCheckAt: new Date().toISOString(), lastError: null, latencyMs: 1 },
		};
		const providers = {
			list: () => [status],
			getConnection: (id: string) => (id === "cold-memory-lab" ? status.connection : null),
			getRuntime: (id: string) => (id === "litellm" ? runtime : null),
			probeConnection: async () => status,
			getDetectedReasoning: () => null,
			knowledgeBase: null,
		} as never;
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [status.connection];
		settings.routes = { use: "local" };
		settings.routeSets = { local: { main: `cold-memory-lab/${CHAT}`, memory: `cold-memory-lab/${SLOT}` } };
		const request = (): TaskMemoryModelRequest => ({
			purpose: "memory.history",
			systemPrompt: "stub",
			userPrompt: redactForMemoryRoute("stub"),
			maxTokens: 128,
			signal: new AbortController().signal,
		});
		try {
			const routing = createBackgroundMemoryRouting(providers, () => settings, telemetryHub(), undefined, true);
			const client = routing.getModelClient();
			ok(client);
			await rejects(client.complete(request()), /model_not_resident/);
			strictEqual(routing.getModelClient(), null);
			deepStrictEqual(sent, [SLOT]);
			const stoppedNotices = notices.filter((n) => n.kind === "route-stopped");
			strictEqual(stoppedNotices.length, 1);
			strictEqual(stoppedNotices[0]?.level, "error");
			match(stoppedNotices[0]?.message ?? "", /Memory stopped on cold-memory-lab\/node-b\/cold-memory-test/);
			match(stoppedNotices[0]?.message ?? "", /model_not_resident/);

			slotResident = true;
			status.discoveredModelStates = { [SLOT]: { state: "loaded", detail: "loaded" } };
			releaseResidentColdRoutes(status);
			releaseResidentColdRoutes(status);
			const resumedNotices = notices.filter((n) => n.kind === "route-resumed");
			strictEqual(resumedNotices.length, 1);
			strictEqual(resumedNotices[0]?.level, "info");
			const resumed = routing.getModelClient();
			ok(resumed);
			const answer = await resumed.complete(request());
			ok(answer.text.length > 0);
			deepStrictEqual(sent, [SLOT, SLOT]);
		} finally {
			status.discoveredModelStates = { [SLOT]: { state: "loaded", detail: "loaded" } };
			releaseResidentColdRoutes(status);
			unsubscribe();
			faux.unregister();
		}
	});
});
