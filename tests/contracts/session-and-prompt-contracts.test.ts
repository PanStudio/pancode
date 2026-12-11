// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, { deepStrictEqual, match, notStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it, test } from "node:test";
import { Type } from "typebox";
import { type AcpCommandHost, acpCommandControl } from "../../src/acp/commands.js";
import { modelBootstrapGenerate } from "../../src/cli/bootstrap-generate.js";
import { SYSTEM_ONE_HELP } from "../../src/cli/system-one.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { parseJsonObjectPayload } from "../../src/core/json-payload.js";
import { hostFramedTexts, neutralizeFraming } from "../../src/core/reminder-framing.js";
import { formatReplyLanguage, parseReplyLanguage } from "../../src/core/reply-language.js";
import { UnsupportedResponseSchemaError } from "../../src/core/response-schema.js";
import type { RouteSetsRaw, RouteTableRaw } from "../../src/core/route-layers.js";
import { parseRouteTarget } from "../../src/core/routes.js";
import { settingsPlacementForPath } from "../../src/core/settings-areas.js";
import { settingsChangeKind } from "../../src/core/settings-change-kind.js";
import { applyControlValue, settingControl } from "../../src/core/settings-controls.js";
import { readLayeredSettings } from "../../src/core/settings-layers.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import type {
	BootstrapGenerateInput,
	BootstrapGenerationTelemetry,
} from "../../src/domains/context/bootstrap-types.js";
import { loadProjectRules, type ProjectRule } from "../../src/domains/context/project-rules.js";
import {
	compileScopedRules,
	createScopedRuleReminderRegistration,
	SCOPED_RULE_REMINDER_REGISTRATION_ID,
	type ScopedRuleSnapshot,
} from "../../src/domains/context/scoped-rule-reminder.js";
import type { DispatchContract, DispatchRequest as DispatchRequest_1 } from "../../src/domains/dispatch/contract.js";
import type { DispatchRequest } from "../../src/domains/dispatch/index.js";
import { resolveDispatchPathScope } from "../../src/domains/dispatch/path-scope.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import type { RunEnvelope } from "../../src/domains/dispatch/types.js";
import { generateSemanticSessionTitle } from "../../src/domains/memory/index.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import { type CompileInputs, compile, compileWorker } from "../../src/domains/prompts/compiler.js";
import {
	chooseSecondOpinionRoute,
	modelLineage,
	secondOpinionIndependence,
} from "../../src/domains/providers/model-lineage.js";
import { settingsRuntimeFacts } from "../../src/domains/providers/settings-facts.js";
import type { HostInsertSource } from "../../src/domains/session/entries.js";
import type { SessionContract } from "../../src/domains/session/index.js";
import { type ConsultValue, consultPoint } from "../../src/domains/system-one/points/index.js";
import { filterQuestions, pick, pointQuestion, yesNo } from "../../src/domains/system-one/questions.js";
import { BREAKER_THRESHOLD, createRunner, type RunnerRoute } from "../../src/domains/system-one/runner.js";
import { resolveDecideRoutes } from "../../src/domains/system-one/selection.js";
import { describeStatus, formatStatus, SYSTEM_ONE_REACH } from "../../src/domains/system-one/status.js";
import type {
	DecisionEngine,
	DecisionPoint,
	EngineCapabilities,
	EngineDestination,
	EngineReply,
	EngineRequest,
	Question,
} from "../../src/domains/system-one/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { runTable } from "../../src/interactive/dispatch-run-table.js";
import { readDurableWorkerRuns } from "../../src/interactive/fleet-run-history.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import type { OperatorMemoryStorePort } from "../../src/session-control/operator-memory.js";
import { mainPromptCacheIdentity } from "../../src/session-control/prompt-cache-identity.js";
import { createSemanticSessionTitleController } from "../../src/session-control/semantic-session-title.js";
import { createTurnMiddleware } from "../../src/session-control/turn-middleware.js";
import type { TurnMiddlewareState } from "../../src/session-control/turn-state.js";
import { createRegistry } from "../../src/tools/registry.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("json-payload-trailing-result", () => {
	test("a Markdown review that closes with its JSON result yields that result", () => {
		const fencedAfterCode = [
			"## Review",
			"```ts",
			"function f() { return 1; }",
			"```",
			"Result:",
			"```json",
			'{"verdict":"pass","checks":[{"name":"scope","passed":true,"evidence":"plan-01 P2"}]}',
			"```",
		].join("\n");
		deepStrictEqual(parseJsonObjectPayload(fencedAfterCode), {
			ok: true,
			value: { verdict: "pass", checks: [{ name: "scope", passed: true, evidence: "plan-01 P2" }] },
		});
		const bareAfterBraces =
			'The plan keeps `f() {` intact and says "{". Final: {"findings":[{"claim":"a } in a string"}]}';
		deepStrictEqual(parseJsonObjectPayload(bareAfterBraces), {
			ok: true,
			value: { findings: [{ claim: "a } in a string" }] },
		});
		deepStrictEqual(parseJsonObjectPayload("## Review\nAll checks pass."), { ok: false, reason: "not-json" });
	});
});

describe("semantic-session-title", () => {
	type MemoryClient = ReturnType<NonNullable<OperatorMemoryStorePort["titleModelClient"]>>;
	const flush = () => new Promise<void>((r) => setImmediate(r));
	const tick = () => new Promise<void>((r) => setTimeout(r, 0));
	const runGen = (text: string) =>
		generateSemanticSessionTitle({ complete: async () => ({ text }) }, { prompt: "x" }, new AbortController().signal);

	function makeHarness(dedicated: MemoryClient) {
		const bus = createTelemetryHub();
		const events: string[] = [];
		bus.subscribe("session.title_changed", (e) => {
			events.push(e.title);
		});
		const names: string[] = [];
		const counts = { current: 0, client: 0, snapshot: 0 };
		const session = {
			current: () => {
				counts.current += 1;
				return { id: "s1", name: names.at(-1) };
			},
			setName: (name: string) => names.push(name),
		} as unknown as SessionContract;
		const store = {
			titleModelClient: () => {
				counts.client += 1;
				return dedicated;
			},
		} as unknown as OperatorMemoryStorePort;
		const controller = createSemanticSessionTitleController({
			store,
			session,
			bus,
			debounceMs: 0,
			getTitleSnapshot: () => {
				counts.snapshot += 1;
				return { activeTasks: ["Ship footer"], recentTools: ["read"] };
			},
		});
		counts.current = 0;
		return { controller, events, names, counts };
	}

	test("no dedicated route or junk model output emits nothing", async () => {
		for (const client of [null, { complete: async () => ({ text: '{"title":"...","state":"---"}' }) }]) {
			const h = makeHarness(client);
			h.controller.onOperatorTurn("Fix footer contrast");
			await flush();
			await tick();
			deepStrictEqual([h.events, h.names], [[], []]);
			h.controller.dispose();
		}
		for (const text of ["not json", '{"title":"..."}', JSON.stringify({ title: `${"!".repeat(50)}word` })]) {
			strictEqual(await runGen(text), null);
		}
		const res = await runGen(JSON.stringify({ title: "Fixing contrast", state: `${"!".repeat(25)}ok` }));
		deepStrictEqual(res, { title: "Fixing contrast", source: "memory" });
	});

	test("onOperatorTurn does zero synchronous work on submit", async () => {
		const h = makeHarness({ complete: async () => ({ text: '{"title":"Inspecting footer"}' }) });
		h.controller.onOperatorTurn("Inspect the footer");
		deepStrictEqual(h.counts, { current: 0, client: 0, snapshot: 0 });
		deepStrictEqual([h.events, h.names], [[], []]);
		await flush();
		await tick();
		deepStrictEqual([h.counts.snapshot, h.counts.client], [1, 1]);
		deepStrictEqual([h.events, h.names], [["Inspecting footer"], ["Inspecting footer"]]);
		h.controller.dispose();
	});

	test("an identical turn supersedes an in-flight request before dedup", async () => {
		const calls: Array<{ signal: AbortSignal; resolve: (text: string) => void }> = [];
		const h = makeHarness({
			complete: ({ signal }) => new Promise((r) => calls.push({ signal, resolve: (text) => r({ text }) })),
		});
		h.controller.onOperatorTurn("Same prompt");
		await flush();
		strictEqual(calls.length, 1);
		h.controller.onOperatorTurn("Same prompt");
		strictEqual(calls[0]?.signal.aborted, true);
		calls[0]?.resolve('{"title":"Stale first title"}');
		await flush();
		await tick();
		strictEqual(calls.length, 2);
		deepStrictEqual(h.events, []);
		calls[1]?.resolve('{"title":"Fresh second title"}');
		await tick();
		deepStrictEqual([h.events, h.names], [["Fresh second title"], ["Fresh second title"]]);
		h.controller.dispose();
	});

	test("ß capitalization precedes capping and astral code points cap cleanly", async () => {
		const eszett = await runGen(JSON.stringify({ title: `ß${"a".repeat(47)}` }));
		strictEqual(eszett?.title, `SS${"a".repeat(43)}...`);
		strictEqual([...(eszett?.title ?? "")].length, 48);

		const fit = await runGen(JSON.stringify({ title: `Fix ${"𝄞".repeat(26)}`, state: `run ${"𝄞".repeat(14)}` }));
		deepStrictEqual(fit, { title: `Fix ${"𝄞".repeat(26)}`, state: `run ${"𝄞".repeat(14)}`, source: "memory" });

		const capped = await runGen(JSON.stringify({ title: `Fix ${"𝄞".repeat(46)}`, state: `run ${"𝄞".repeat(20)}` }));
		ok(capped?.state);
		strictEqual(capped.title, `Fix ${"𝄞".repeat(41)}...`);
		strictEqual(capped.state, `run ${"𝄞".repeat(13)}...`);
		strictEqual([...capped.title].length, 48);
		strictEqual([...capped.state].length, 20);
	});
});

describe("oracle-second-opinion", () => {
	test("model ids resolve to their training family through gateway prefixes and aliases", () => {
		const cases: Array<[string, string]> = [
			["node-a/qwen3.8-27b-iq4r-v4", "alibaba"],
			["openrouter/qwen/qwen3-coder", "alibaba"],
			["claude-sonnet-5-5", "anthropic"],
			["bedrock/us.anthropic.claude-opus-4", "anthropic"],
			["gpt-5-codex", "openai"],
			["o3-mini", "openai"],
			["gemma-3-27b-it", "google"],
			["meta-llama/Llama-3.3-70B-Instruct", "meta"],
			["ollama/llama3.1", "meta"],
			["devstral-small", "mistral"],
			["deepseek-r1-distill-qwen-32b", "deepseek"],
			["z-ai/glm-4.6", "zhipu"],
			["smart", "unknown"],
			["", "unknown"],
		];
		for (const [id, lineage] of cases) assert.equal(modelLineage(id), lineage, id);
		assert.equal(secondOpinionIndependence("node-a/qwen3.8-27b", "qwen3-coder"), "same-lineage");
		assert.equal(secondOpinionIndependence("node-a/qwen3.8-27b", "gemma-3-27b"), "independent");
		assert.equal(secondOpinionIndependence("node-a/qwen3.8-27b", "smart"), "unknown");
	});

	test("a second opinion takes a reachable model of another family, never one of the main family", () => {
		const main = { connection: "gw", model: "qwen3-27b" };
		const route = chooseSecondOpinionRoute(main, [
			{ connection: "gw", model: "qwen3-coder", health: "healthy", available: true },
			{ connection: "down", model: "claude-sonnet-5-5", health: "down", available: true },
			{ connection: "gw", model: "gemma-3-27b", health: "healthy", available: true },
			{ connection: "other", model: "gpt-5", health: "healthy", available: true },
			{ connection: "alias", model: "smart", health: "healthy", available: true },
		]);
		assert.deepEqual(route, { connection: "other", model: "gpt-5", lineage: "openai", mainLineage: "alibaba" });
		assert.equal(
			chooseSecondOpinionRoute(main, [{ connection: "gw", model: "qwq-32b", health: "healthy", available: true }]),
			null,
		);
		assert.equal(chooseSecondOpinionRoute({ connection: "gw", model: "smart" }, []), null);
	});

	const ANSWER = {
		verdict: "Keep the lexer",
		challenge: "The parser tests are thin",
		changesMyMind: "A failing parser test",
		citedDecisions: [],
	};

	function oracleHost(options: {
		refusePinned?: boolean;
		routes?: RouteTableRaw;
		routeSets?: RouteSetsRaw;
		chatModel: string;
	}): {
		host: AcpCommandHost;
		requests: DispatchRequest[];
		notes: string[];
	} {
		const requests: DispatchRequest[] = [];
		const notes: string[] = [];
		const dispatch = {
			ownsProgressBus: () => true,
			dispatch: async (request: DispatchRequest) => {
				requests.push(request);
				if (options.refusePinned && request.route !== undefined) throw new Error("route not admitted");
				const target = typeof request.route === "string" ? parseRouteTarget(request.route) : null;
				const model = target?.model ?? "qwen3-coder";
				return {
					runId: `oracle-${requests.length}`,
					events: (async function* () {})(),
					finalPromise: Promise.resolve({
						runId: `oracle-${requests.length}`,
						outcome: "succeeded",
						connectionId: target?.connection ?? "gw",
						wireModelId: model,
						output: { text: JSON.stringify(ANSWER), state: "final", truncated: false },
					}),
				};
			},
		} as unknown as AcpCommandHost["dispatch"];
		const status = (id: string, defaultModel: string, wireModels: string[] = []) => ({
			connection: { id, runtime: "openai-compat", defaultModel, wireModels },
			runtime: null,
			available: true,
			reason: "",
			health: { status: "healthy", lastCheckAt: null, lastError: null, latencyMs: null },
			capabilities: {},
		});
		const providers = {
			list: () => [status("gw", "qwen3-27b", ["qwen3-coder"]), status("gw2", "gemma-3-27b")],
			getConnection: () => null,
		} as unknown as AcpCommandHost["providers"];
		const host: AcpCommandHost = {
			dispatch,
			bus: createTelemetryHub(),
			providers,
			submitOperatorNote: (text) => notes.push(text),
			isTurnInFlight: () => false,
			oracleBriefing: () => ({ decisions: [], tasks: [], compactionSummary: null }),
			getChatConnection: () => "gw",
			getChatModel: () => options.chatModel,
			getRouting: () => ({
				...DEFAULT_SETTINGS,
				connections: [{ id: "gw", runtime: "litellm" }],
				routes: options.routes ?? {},
				routeSets: options.routeSets ?? {},
			}),
		};
		return { host, requests, notes };
	}

	test("/oracle asks a model of another family than the live chat model and says how independent it was", async () => {
		const pinned = oracleHost({ chatModel: "qwen3-27b" });
		const result = await acpCommandControl(pinned.host).invoke({ command: "oracle", argv: ["Keep the lexer?"] });
		assert.notEqual(result.level, "error", result.lines.join("\n"));
		assert.equal(pinned.requests[0]?.route, "gw2/gemma-3-27b");
		assert.match(pinned.notes[0] ?? "", /gw2\/gemma-3-27b, a different model family/);

		// The live model decides: after a /model switch to gemma the advisor must be a qwen.
		const switched = oracleHost({ chatModel: "gemma-3-27b" });
		await acpCommandControl(switched.host).invoke({ command: "oracle", argv: ["Keep the lexer?"] });
		assert.match(typeof switched.requests[0]?.route === "string" ? switched.requests[0].route : "", /^gw\/qwen3/);

		const bound = oracleHost({
			chatModel: "qwen3-27b",
			routes: { use: "p" },
			routeSets: { p: { oracle: "gw/qwen3-27b" } },
		});
		await acpCommandControl(bound.host).invoke({ command: "oracle", argv: ["Keep the lexer?"] });
		assert.equal(bound.requests[0]?.route, undefined, "an operator binding is kept");
		assert.match(bound.notes[0] ?? "", /same model family as the main model; its agreement is weak/);

		const refused = oracleHost({ chatModel: "qwen3-27b", refusePinned: true });
		const fallback = await acpCommandControl(refused.host).invoke({ command: "oracle", argv: ["Keep the lexer?"] });
		assert.equal(refused.requests.length, 2);
		assert.equal(refused.requests[1]?.route, undefined);
		assert.match(fallback.lines.join("\n"), /could not use gw2\/gemma-3-27b/);
		assert.equal(refused.notes.length, 1, "a refused pin still yields an answer");
	});
});

describe("bootstrap-schema-retry-identity", () => {
	type DispatchRequest = DispatchRequest_1;
	for (const schemaFallback of [false, true]) {
		test(`bootstrap treats serialized handbook text as evidence with ${schemaFallback ? "parser fallback" : "native schema"}`, async () => {
			const cwd = mkdtempSync(join(tmpdir(), "pancode-bootstrap-scope-"));
			const output = {
				projectName: "Harbor Batches",
				identity: "A sensor upload project.",
				conventions: [],
				invariants: [],
				sections: [{ title: "Architecture", body: "- `src/batches.js` groups uploads." }],
			};
			const requests: DispatchRequest[] = [];
			const generations: BootstrapGenerationTelemetry[] = [];
			const fallbacks: string[] = [];
			const dispatch = {
				dispatch: async (request: DispatchRequest) => {
					requests.push(request);
					// Exercise the production admission scope resolver, without a worker
					// or provider. The JSON-escaped newline was the real pre-model failure.
					match(request.task, /Batches\\n\\nBaseline/u);
					throws(
						() =>
							resolveDispatchPathScope({
								agentId: request.agentId,
								executionRole: request.executionRole,
								task: request.task,
								cwd,
							}),
						/scope_path_malformed/u,
					);
					const scope = resolveDispatchPathScope(request);
					strictEqual(scope.source, "declared");
					// The canonical intent normalizer represents repository-wide scope
					// as an empty list; the existing researcher recipe stays read-only.
					deepStrictEqual(scope.workingContextPaths, []);
					deepStrictEqual(scope.writeBoundaries, []);
					strictEqual(request.executionRole, "explorer");
					strictEqual(request.noSkills, true);
					if (schemaFallback && request.responseSchema) {
						throw new UnsupportedResponseSchemaError("fixture does not support response schemas");
					}
					return {
						runId: "bootstrap-scope-fixture",
						events: (async function* () {
							yield { type: "text_delta", text: JSON.stringify(output) };
						})(),
						finalPromise: Promise.resolve({
							runId: "bootstrap-scope-fixture",
							exitCode: 0,
							tokenCount: 0,
							toolCalls: 0,
							toolStats: [],
						}),
					};
				},
				abort: () => {},
			} as unknown as DispatchContract;
			const input: BootstrapGenerateInput = {
				cwd,
				expectedProjectName: "Harbor Batches",
				projectType: "javascript",
				existingPancodeMdText: "# Harbor Batches\n\nBaseline: preserve authored instructions.",
				siblingFiles: [],
				adoption: {
					cwd,
					homeDir: cwd,
					includeGlobal: false,
					sources: [],
					rejected: [],
					importedRules: [],
					conflicts: [],
					sourceHash: "fixture",
					sourceSnapshots: [],
				},
				codewiki: { version: 5, language: "javascript", files: [], symbols: [], edges: [] },
				reportGeneration: (generation) => generations.push(generation),
			};
			try {
				const actual = await modelBootstrapGenerate({
					dispatch,
					onFallback: (error) => fallbacks.push(error.message),
				})(input);
				deepStrictEqual(fallbacks, []);
				deepStrictEqual(actual, output);
				strictEqual(requests.length, schemaFallback ? 2 : 1);
				ok(requests[0]?.runIdHint, "generation owns a stable root identity");
				if (schemaFallback) strictEqual(requests[0]?.runIdHint, requests[1]?.runIdHint);
				strictEqual(generations.at(-1)?.mode, "model");
				strictEqual(generations.at(-1)?.parserOutcome, "parsed");
			} finally {
				rmSync(cwd, { recursive: true, force: true });
			}
		});
	}

	test("prose scope inference refuses absolute paths glued to key separators instead of reading them as relative", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-inferred-absolute-"));
		try {
			for (const task of ["Read key:/data/x.txt", "Summarize path=/etc/hosts"]) {
				throws(
					() => resolveDispatchPathScope({ agentId: "researcher", executionRole: "explorer", task, cwd }),
					/scope_path_absolute/u,
					task,
				);
			}
			resolveDispatchPathScope({ agentId: "researcher", executionRole: "explorer", task: "Read key:data/x.txt", cwd });
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("prose scope inference skips scheme URIs but still refuses file:// paths", () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-inferred-scheme-"));
		try {
			const scope = resolveDispatchPathScope({
				agentId: "researcher",
				executionRole: "explorer",
				task: "Draft project://paper/background from s3://bucket/notes and https://example.org/a/b",
				cwd,
			});
			deepStrictEqual(
				scope.workingContextPaths.filter((path) => path.includes("paper") || path.includes("bucket")),
				[],
			);
			throws(
				() =>
					resolveDispatchPathScope({
						agentId: "researcher",
						executionRole: "explorer",
						task: "Read file:///etc/hosts",
						cwd,
					}),
				/scope_path_absolute/u,
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("fleet-run-history-prime", () => {
	async function settledRun(cwd: string, agentId: string): Promise<void> {
		const ledger = openRunRegistry();
		const run = ledger.create({
			agentId,
			executionRole: "builder",
			task: `${agentId} task`,
			connectionId: "local",
			wireModelId: "model",
			runtimeId: "openai",
			runtimeKind: "http",
			sessionId: null,
			cwd,
		});
		ledger.update(run.id, { status: "completed", endedAt: new Date().toISOString() });
		await ledger.persist();
	}

	const ids = (rows: ReadonlyArray<{ runId: string }>): string[] => rows.map((row) => row.runId);

	test("worker history loads a run per loop turn after the read that asks, and is taken once complete", async () => {
		const home = await isolatePancodeEnv("pancode-fleet-run-history-prime-");
		try {
			const project = join(home.dir, "project");
			const other = join(home.dir, "other");
			mkdirSync(project);
			mkdirSync(other);
			for (const agent of ["a", "b", "c"]) await settledRun(project, agent);

			// The first read reads nothing on the caller's turn; each later turn reads one run, newest first.
			let turns = 0;
			let release: () => void = () => {};
			const turn = () =>
				new Promise<void>((resolve) => {
					turns += 1;
					release = resolve;
				});
			let arrived = 0;
			deepStrictEqual(
				readDurableWorkerRuns(project, undefined, () => (arrived += 1), turn),
				{
					rows: [],
					complete: false,
				},
			);
			release();
			await new Promise((resolve) => setImmediate(resolve));
			strictEqual(readDurableWorkerRuns(project).rows.length, 0); // the ledger listing took this turn
			release();
			await new Promise((resolve) => setImmediate(resolve));
			const partial = readDurableWorkerRuns(project);
			deepStrictEqual([partial.rows.length, partial.complete], [1, false]);
			const newest = ids(partial.rows)[0];
			for (let i = 0; i < 2; i += 1) {
				release();
				await new Promise((resolve) => setImmediate(resolve));
			}
			strictEqual(turns, 4);
			strictEqual(arrived, 1);
			const loaded = readDurableWorkerRuns(project);
			deepStrictEqual([loaded.rows.length, loaded.complete, ids(loaded.rows)[0]], [3, true, newest]);

			// Taken once: the next read starts a fresh load that sees a run settled since.
			await settledRun(project, "d");
			strictEqual(readDurableWorkerRuns(project, undefined, undefined, async () => {}).complete, false);
			await new Promise((resolve) => setImmediate(resolve));
			strictEqual(readDurableWorkerRuns(project).rows.length, 4);

			// A read for another project or worktree root abandons a load for this one.
			const arrivals: string[] = [];
			readDurableWorkerRuns(
				project,
				undefined,
				() => arrivals.push("project"),
				async () => {},
			);
			readDurableWorkerRuns(
				other,
				undefined,
				() => arrivals.push("other"),
				async () => {},
			);
			await new Promise((resolve) => setImmediate(resolve));
			deepStrictEqual(arrivals, ["other"]);
			deepStrictEqual(readDurableWorkerRuns(other), { rows: [], complete: true });
		} finally {
			home.restore();
		}
	});

	test("restarted fleet history restores retry identity to mute superseded failures while missing scope stays red", async () => {
		const home = await isolatePancodeEnv("pancode-fleet-run-history-recovery-");
		try {
			const project = join(home.dir, "project");
			mkdirSync(project);
			const recordRun = async (patch: Partial<RunEnvelope>) => {
				const ledger = openRunRegistry();
				const run = ledger.create({
					agentId: "coder",
					executionRole: "builder",
					task: "repair export",
					connectionId: "local",
					wireModelId: "model",
					runtimeId: "openai",
					runtimeKind: "http",
					sessionId: "sess-1",
					cwd: project,
				});
				ledger.update(run.id, { endedAt: new Date().toISOString(), ...patch });
				await ledger.persist();
				return run.id;
			};

			// Pair 1: persisted assignmentScope + lineage allows retry muting after restart.
			const recoveredFailId = await recordRun({
				status: "failed",
				outcome: "failed",
				outcomeDetail: "transient timeout",
				lineage: { rootRunId: "root-recovered", parentRunId: null, attempt: 0, depth: 0 },
				assignmentScope: "single",
			});
			await recordRun({
				status: "completed",
				outcome: "succeeded",
				lineage: { rootRunId: "root-recovered", parentRunId: null, attempt: 1, depth: 0 },
				assignmentScope: "single",
			});

			// Pair 2: missing assignmentScope (older row) must stay red after restart.
			const unscopeFailId = await recordRun({
				status: "failed",
				outcome: "failed",
				outcomeDetail: "legacy failure",
				lineage: { rootRunId: "root-legacy", parentRunId: null, attempt: 0, depth: 0 },
			});
			await recordRun({
				status: "completed",
				outcome: "succeeded",
				lineage: { rootRunId: "root-legacy", parentRunId: null, attempt: 1, depth: 0 },
			});

			// Drain durable history load as on restart.
			let loaded = readDurableWorkerRuns(project, undefined, undefined, async () => {});
			for (let i = 0; i < 20 && !loaded.complete; i += 1) {
				await new Promise((resolve) => setImmediate(resolve));
				loaded = readDurableWorkerRuns(project);
			}
			strictEqual(loaded.complete, true);
			const rows = loaded.rows;
			strictEqual(rows.length, 4);

			const recoveredFail = rows.find((row) => row.runId === recoveredFailId);
			const unscopeFail = rows.find((row) => row.runId === unscopeFailId);
			ok(recoveredFail !== undefined);
			ok(unscopeFail !== undefined);
			strictEqual(recoveredFail.assignmentId, "root-recovered");
			strictEqual(recoveredFail.assignmentScope, "single");
			strictEqual(recoveredFail.attempt, 0);
			strictEqual(unscopeFail.assignmentScope, undefined);
			strictEqual(unscopeFail.assignmentId, undefined);

			const theme = pancodeTheme();
			const mutedStatus = theme.fg("annotation", `${GLYPH.error} failed`);
			const redStatus = `${theme.fg("error", GLYPH.error)} ${theme.fg("error", "failed")}`;
			const table = runTable(
				rows.map((row) => ({ kind: "run" as const, row })),
				120,
				{ now: Date.now() },
			);
			const renderedRecovered = table.rows[rows.indexOf(recoveredFail)] ?? "";
			const renderedLegacy = table.rows[rows.indexOf(unscopeFail)] ?? "";

			ok(renderedRecovered.includes(mutedStatus), `expected recovered row muted:\n${JSON.stringify(renderedRecovered)}`);
			ok(renderedRecovered.includes(theme.fg("annotation", "transient timeout")), JSON.stringify(renderedRecovered));
			ok(!renderedRecovered.includes(redStatus), JSON.stringify(renderedRecovered));

			ok(renderedLegacy.includes(redStatus), `expected missing-scope row red:\n${JSON.stringify(renderedLegacy)}`);
			ok(renderedLegacy.includes(theme.fg("error", "legacy failure")), JSON.stringify(renderedLegacy));
			ok(!renderedLegacy.includes(mutedStatus), JSON.stringify(renderedLegacy));
		} finally {
			home.restore();
		}
	});
});

describe("reply-language", () => {
	const table = loadFragments();

	function baseCompileInputs(overrides: Partial<CompileInputs["sessionInputs"]> = {}): CompileInputs {
		return {
			identity: "identity.pancode",
			operatingContract: "operating.contract",
			safety: "safety.default",
			sessionInputs: {
				provider: "copilot",
				model: "gpt-6-luna",
				contextWindow: 128_000,
				providerSupportsTools: true,
				toolNames: ["read", "bash", "gateway"],
				coordinatorCapabilities: ["read", "bash", "gateway"],
				...overrides,
			},
		};
	}

	describe("chat.replyLanguage contract", () => {
		it("validates, canonicalizes, and names BCP 47 tags while rejecting invalid ones with a reason", () => {
			deepStrictEqual(parseReplyLanguage("el"), { ok: true, tag: "el", name: "Greek" });
			deepStrictEqual(parseReplyLanguage("EL"), { ok: true, tag: "el", name: "Greek" });
			deepStrictEqual(parseReplyLanguage("pt-br"), { ok: true, tag: "pt-BR", name: "Brazilian Portuguese" });
			deepStrictEqual(parseReplyLanguage("zh-hans"), { ok: true, tag: "zh-Hans", name: "Simplified Chinese" });
			strictEqual(formatReplyLanguage("el"), "Greek (el)");
			strictEqual(formatReplyLanguage("pt-BR"), "Brazilian Portuguese (pt-BR)");

			strictEqual(validateSettings({ version: 2 }).settings.chat.replyLanguage, null);
			strictEqual(validateSettings({ version: 2, chat: { replyLanguage: null } }).settings.chat.replyLanguage, null);
			const valid = validateSettings({ version: 2, chat: { replyLanguage: "pt-br" } });
			deepStrictEqual(valid.issues, []);
			strictEqual(valid.settings.chat.replyLanguage, "pt-BR");

			for (const bad of [
				"",
				"   ",
				"Greek",
				"english",
				"pt_BR",
				"123",
				"xx",
				"el-9999",
				"und",
				"zxx",
				"el-u-ca-gregory",
				"en-x-foo",
				42,
				true,
			]) {
				const res = validateSettings({ version: 2, chat: { replyLanguage: bad } });
				strictEqual(res.issues.length, 1, `expected rejection for ${JSON.stringify(bad)}`);
				strictEqual(res.issues[0]?.path, "chat.replyLanguage");
				ok((res.issues[0]?.message.length ?? 0) > 10, `expected reason for ${JSON.stringify(bad)}`);
			}
		});

		it("wires area placement, nextTurn timing, and control editing with clear-to-automatic", () => {
			strictEqual(settingsChangeKind("chat.replyLanguage"), "nextTurn");
			deepStrictEqual(settingsPlacementForPath("chat.replyLanguage"), { area: "chat", group: "Replies" });
			const control = settingControl("chat.replyLanguage");
			ok(control !== undefined);
			strictEqual(control.menu, true);
			strictEqual(control.optional, true);
			strictEqual(control.kind, "string");

			const settings = structuredClone(DEFAULT_SETTINGS);
			applyControlValue(settings, "chat.replyLanguage", "pt-br", settingsRuntimeFacts());
			strictEqual(settings.chat.replyLanguage, "pt-BR");
			applyControlValue(settings, "chat.replyLanguage", "", settingsRuntimeFacts());
			strictEqual(settings.chat.replyLanguage, null);
			throws(() => applyControlValue(settings, "chat.replyLanguage", "Greek", settingsRuntimeFacts()), /BCP 47/);
			strictEqual(settings.chat.replyLanguage, null);
		});

		it("renders operating.reply-language in attended and headless main prompts (v1 and v2) with English name and tag", () => {
			for (const profile of ["v1", "v2"] as const) {
				for (const headless of [false, true] as const) {
					const compiled = compile(
						table,
						baseCompileInputs({
							promptProfile: profile,
							...(headless ? { headless: true } : {}),
							replyLanguage: "el",
						}),
					);
					match(compiled.systemPrompt, /# Reply language/);
					match(compiled.systemPrompt, /Greek \(el\)/);
					match(compiled.systemPrompt, /column names/);
					const entry = compiled.fragmentManifest.find((f) => f.id === "operating.reply-language");
					ok(entry !== undefined, `manifest entry missing for ${profile} headless=${headless}`);
					deepStrictEqual(entry.preconditions, [headless ? "surface:headless" : "surface:attended"]);
					const runtimePos = compiled.systemPrompt.indexOf("# Runtime");
					const replyLangPos = compiled.systemPrompt.indexOf("# Reply language");
					ok(runtimePos >= 0 && replyLangPos > runtimePos, "renders inside the runtime tail");
				}
			}
		});

		it("keeps pinnedPrefix and stablePrefix unchanged across replyLanguage values and excludes workers", () => {
			const unset = compile(table, baseCompileInputs());
			const greek = compile(table, baseCompileInputs({ replyLanguage: "el" }));
			const english = compile(table, baseCompileInputs({ replyLanguage: "en" }));

			ok(!unset.systemPrompt.includes("# Reply language"));
			deepStrictEqual(greek.pinnedPrefix, unset.pinnedPrefix);
			deepStrictEqual(english.pinnedPrefix, unset.pinnedPrefix);
			deepStrictEqual(greek.stablePrefix, unset.stablePrefix);
		});

		it("keeps pinnedPrefix stable across XDG home paths under v1 and preserves v2 split parity", async () => {
			const homeA = await isolatePancodeEnv("pancode-pin-a-");
			let v1A: ReturnType<typeof compile>;
			let v2A: ReturnType<typeof compile>;
			try {
				v1A = compile(table, baseCompileInputs());
				v2A = compile(table, baseCompileInputs({ promptProfile: "v2" }));
			} finally {
				homeA.restore();
			}
			const homeB = await isolatePancodeEnv("pancode-pin-b-");
			let v1B: ReturnType<typeof compile>;
			let v2B: ReturnType<typeof compile>;
			try {
				v1B = compile(table, baseCompileInputs());
				v2B = compile(table, baseCompileInputs({ promptProfile: "v2" }));
			} finally {
				homeB.restore();
			}
			notStrictEqual(v1A.systemPrompt, v1B.systemPrompt, "per-home XDG paths still render in v1 harness-awareness");
			deepStrictEqual(v1A.pinnedPrefix, v1B.pinnedPrefix, "v1 pinnedPrefix excludes per-home harness-awareness");
			ok(v1A.pinnedPrefix && !v1A.systemPrompt.slice(0, v1A.pinnedPrefix.chars).includes("User settings live in"));
			notStrictEqual(v2A.systemPrompt, v2B.systemPrompt, "per-home XDG paths render in v2 Runtime");
			deepStrictEqual(v2A.pinnedPrefix, v2B.pinnedPrefix, "v2 pinnedPrefix stays invariant across XDG homes");
			ok(v2A.pinnedPrefix && v2A.systemPrompt.slice(v2A.pinnedPrefix.chars).startsWith("# Retrieval Hints"));
		});

		it("changes mainPromptCacheIdentity when replyLanguage changes", () => {
			const cacheBase = {
				connectionId: "copilot",
				runtimeId: "copilot-sdk",
				wireModelId: "gpt-6-luna",
				autonomy: "default" as const,
				sessionId: "sess-1",
				cwd: "/workspace",
				workingContextPaths: [],
				contextWindowSource: null,
				promptInputEpoch: "1:0:0:abc",
				attachedToolSchemas: [],
			};
			const keyUnset = mainPromptCacheIdentity({ ...cacheBase, sessionInputs: baseCompileInputs().sessionInputs });
			const keyGreek1 = mainPromptCacheIdentity({
				...cacheBase,
				sessionInputs: baseCompileInputs({ replyLanguage: "el" }).sessionInputs,
			});
			const keyGreek2 = mainPromptCacheIdentity({
				...cacheBase,
				sessionInputs: baseCompileInputs({ replyLanguage: "el" }).sessionInputs,
			});
			const keyEnglish = mainPromptCacheIdentity({
				...cacheBase,
				sessionInputs: baseCompileInputs({ replyLanguage: "en" }).sessionInputs,
			});
			strictEqual(keyGreek1, keyGreek2);
			notStrictEqual(keyUnset, keyGreek1);
			notStrictEqual(keyGreek1, keyEnglish);

			const worker = compileWorker(table, {
				providerSupportsTools: true,
				toolNames: ["read"],
				toolPromptHints: [],
				hasCanonicalContext: false,
				hasBoundSkills: false,
				onPermission: "deny",
				persona: {
					id: "persona.test",
					relPath: "inline/test",
					body: "# Test worker",
					contentHash: "0".repeat(64),
					dynamic: false,
				},
			});
			ok(!worker.systemPrompt.includes("# Reply language"));
			deepStrictEqual(table.byId.get("operating.reply-language")?.surfaces, ["attended", "headless"]);
		});

		it("admits chat.replyLanguage from a trusted project .pancode/settings.yaml layer", async (t) => {
			const env = await isolatePancodeEnv("pancode-reply-language-");
			const projectDir = mkdtempSync(join(tmpdir(), "pancode-reply-lang-proj-"));
			t.after(() => {
				rmSync(projectDir, { recursive: true, force: true });
				env.restore();
			});
			mkdirSync(join(projectDir, ".pancode"), { recursive: true });
			writeFileSync(join(projectDir, ".pancode", "settings.yaml"), "version: 2\nchat:\n  replyLanguage: el\n", "utf8");
			const surface = captureProjectSurface(projectDir, "settings");
			ok(surface.contentHash);
			recordProjectSurfaceTrust(projectDir, "settings", surface.contentHash);

			const layered = readLayeredSettings(projectDir);
			deepStrictEqual(layered.issues, []);
			strictEqual(layered.settings.chat.replyLanguage, "el");
			strictEqual(layered.sources["chat.replyLanguage"], "project");
		});
	});
});

describe("scoped-rule-reminder", () => {
	function withTempWorkspace(run: (root: string) => Promise<void> | void): Promise<void> {
		const dir = mkdtempSync(join(tmpdir(), "pancode-scoped-rules-"));
		return Promise.resolve()
			.then(() => run(dir))
			.finally(() => {
				rmSync(dir, { recursive: true, force: true });
			});
	}

	function writeRuleFile(root: string, relId: string, content: string): string {
		const full = join(root, ".pancode", "rules", relId);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
		return full;
	}

	interface QueuedHostReminder {
		text: string;
		source: HostInsertSource;
		rule?: string;
	}

	function makeRegistryHarness(options: {
		cwd: string;
		getSnapshot: (sessionId: string, cwd: string) => ScopedRuleSnapshot | null;
		failTools?: ReadonlySet<string>;
		notExecutedPaths?: ReadonlySet<string>;
	}) {
		const queued: QueuedHostReminder[] = [];
		const notices: string[] = [];
		const registration = createScopedRuleReminderRegistration({
			getSnapshot: options.getSnapshot,
			getCwd: () => options.cwd,
		});
		const registry = createRegistry({
			safety: createWorkerSafety(),
			middleware: createMiddlewareBundle({ registrations: [registration] }).contract,
		});
		const turnMiddleware = createTurnMiddleware({
			state: {} as TurnMiddlewareState,
			middlewareToolChoice: createMiddlewareToolChoiceControl(),
			emitNotice: (text) => {
				notices.push(text);
			},
			emitFooterNotice: () => {},
			queueHostMessage: (text, source, rule) => {
				queued.push({ text, source, ...(rule !== undefined ? { rule } : {}) });
				return true;
			},
		});
		registry.onToolBoundaryReminders?.((batch) => {
			turnMiddleware.applyToolBoundaryReminders(batch);
		});
		const registerStub = (name: typeof ToolNames.Read | typeof ToolNames.Edit | typeof ToolNames.Write) => {
			registry.register({
				name,
				description: `${name} fixture`,
				parameters: Type.Object({ path: Type.String() }),
				baseActionClass: name === ToolNames.Read ? "read" : "write",
				run: async (args) => {
					if (options.failTools?.has(name)) return { kind: "error", message: `${name} failed` };
					const rawPath = typeof args.path === "string" ? args.path : "";
					if (options.notExecutedPaths?.has(rawPath)) {
						return { kind: "ok", output: "budget exhausted", details: { notExecuted: true } };
					}
					return { kind: "ok", output: "ok" };
				},
			});
		};
		registerStub(ToolNames.Read);
		registerStub(ToolNames.Edit);
		registerStub(ToolNames.Write);
		return { registry, queued, notices };
	}

	describe("observer.scoped-rules (S1)", () => {
		test("matching read queues one host-framed batch message with the whole short body; next edit adds nothing", async () => {
			await withTempWorkspace(async (root) => {
				const shortBody = "Keep core modules pure and free of domain imports.\nDo not add new top-level state files.";
				writeRuleFile(root, "short.md", ["---", "paths:", "  - src/core/**", "---", shortBody].join("\n"));
				const loaded = loadProjectRules(root);
				strictEqual(loaded.issues.length, 0);
				const compiled = compileScopedRules(loaded.rules);
				let snapshotCalls = 0;
				const { registry, queued, notices } = makeRegistryHarness({
					cwd: root,
					getSnapshot: () => {
						snapshotCalls += 1;
						return { compiled };
					},
				});

				// Caller syntax with leading `@` expands lexically like the real tools do.
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "@src/core/defaults.ts" } },
					{ sessionId: "s1", turnId: "t1" },
				);
				strictEqual(queued.length, 1);
				strictEqual(notices.length, 0);
				const delivered = queued[0];
				ok(delivered !== undefined);
				strictEqual(delivered.source, "reminder");
				strictEqual(delivered.rule, SCOPED_RULE_REMINDER_REGISTRATION_ID);

				// Observe the production host-framed user message that scopedRulesDelta reads via hostFramedTexts.
				const extracted = hostFramedTexts([{ role: "user", content: delivered.text }]);
				strictEqual(extracted.length, 1);
				const body = extracted[0] ?? "";
				ok(body.startsWith("# Project rules for files in working context\n"));
				ok(body.includes(neutralizeFraming(shortBody)));
				strictEqual(body.split("\n").length, 3);
				ok(body.length <= 1500);

				// A subsequent edit of the same file in the same session emits nothing.
				await registry.invoke(
					{ tool: ToolNames.Edit, args: { path: "src/core/defaults.ts" } },
					{ sessionId: "s1", turnId: "t1" },
				);
				strictEqual(queued.length, 1);
				strictEqual(snapshotCalls, 2);
			});
		});

		test("long body yields one pointer line naming the real .md file, never a cut body", async () => {
			await withTempWorkspace(async (root) => {
				const ruleFile = writeRuleFile(
					root,
					"recipes/long-rule.md",
					[
						"---",
						"paths:",
						"  - packages/app/src/**",
						"---",
						"Step 1: update contract.",
						"Step 2: update extension.",
						"Step 3: update tests.",
						"Step 4: verify boundary rules.",
					].join("\n"),
				);
				ok(existsSync(ruleFile));
				const nestedCwd = join(root, "packages", "app");
				mkdirSync(nestedCwd, { recursive: true });
				const loaded = loadProjectRules(nestedCwd);
				const compiled = compileScopedRules(loaded.rules);
				const { registry, queued } = makeRegistryHarness({
					cwd: nestedCwd,
					getSnapshot: () => ({ compiled }),
				});

				await registry.invoke({ tool: ToolNames.Write, args: { path: "src/index.ts" } }, { sessionId: "s2", turnId: "t1" });
				strictEqual(queued.length, 1);
				const body = hostFramedTexts([{ role: "user", content: queued[0]?.text ?? "" }])[0] ?? "";
				ok(body.startsWith("# Project rules for files in working context\n"));
				ok(body.includes("../../.pancode/rules/recipes/long-rule.md"));
				ok(!body.includes("Step 1:"), "long body must not be truncated inline");
				ok(body.split("\n").length <= 3);
				ok(body.length <= 1500);
				ok(existsSync(resolve(nestedCwd, "../../.pancode/rules/recipes/long-rule.md")));
			});
		});

		test("rule already delivered by the turn tail yields nothing", async () => {
			await withTempWorkspace(async (root) => {
				writeRuleFile(
					root,
					"seeded.md",
					["---", "paths:", "  - src/tools/**", "---", "Register every new tool in policy and classifier."].join("\n"),
				);
				const loaded = loadProjectRules(root);
				const compiled = compileScopedRules(loaded.rules);
				const renderedRuleIds = new Set<string>(["seeded.md"]);
				const { registry, queued } = makeRegistryHarness({
					cwd: root,
					getSnapshot: () => ({ compiled, renderedRuleIds }),
				});

				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/tools/read.ts" } },
					{ sessionId: "s3", turnId: "t1" },
				);
				strictEqual(queued.length, 0);
			});
		});

		test("negatives: nonmatching, disabled, unconditional, failed, notExecuted, and out-of-root calls emit nothing", async () => {
			await withTempWorkspace(async (root) => {
				writeRuleFile(root, "active.md", ["---", "paths:", "  - src/feature/**", "---", "Active rule body."].join("\n"));
				writeRuleFile(
					root,
					"disabled.md",
					["---", "enabled: false", "paths:", "  - src/disabled/**", "---", "Disabled rule body."].join("\n"),
				);
				writeRuleFile(root, "unconditional.md", "Unconditional rule stays in the system prompt.");

				const loaded = loadProjectRules(root);
				const compiled = compileScopedRules(loaded.rules);
				const { registry, queued } = makeRegistryHarness({
					cwd: root,
					getSnapshot: () => ({ compiled }),
					failTools: new Set([ToolNames.Edit]),
					notExecutedPaths: new Set(["src/feature/budgeted.ts"]),
				});

				// Nonmatching path
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/other/file.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				// Disabled rule
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/disabled/file.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				// Failed tool call on a matching path
				await registry.invoke(
					{ tool: ToolNames.Edit, args: { path: "src/feature/file.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				// Budget refusal (kind:"ok" with details.notExecuted) must not fire or burn the offered set
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/feature/budgeted.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				// Out-of-root relative, home-expanded, and absolute paths (e.g. sister repo)
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "../sister-repo/src/feature/file.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "~/outside-home/src/feature/file.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: join(root, "..", "outside", "src", "feature", "file.ts") } },
					{ sessionId: "s4", turnId: "t1" },
				);
				strictEqual(queued.length, 0);

				// Confirm neither the failed edit nor the notExecuted read burned the offered set.
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/feature/file.ts" } },
					{ sessionId: "s4", turnId: "t1" },
				);
				strictEqual(queued.length, 1);
				ok((hostFramedTexts([{ role: "user", content: queued[0]?.text ?? "" }])[0] ?? "").includes("Active rule body."));
			});
		});

		test("ceilings: 65 globs, glob >256 chars, or path >1024 chars skips JIT", async () => {
			await withTempWorkspace(async (root) => {
				const makeSyntheticRule = (id: string, paths: string[]): ProjectRule => ({
					id,
					sourcePath: `.pancode/rules/${id}`,
					hash: "0123456789abcdef",
					tokenEstimate: 10,
					paths,
					enabled: true,
					body: "Ceiling test body.",
				});

				// 1. One rule with 65 globs (> 64 ceiling) yields nothing.
				const manyGlobs = Array.from({ length: 65 }, (_, index) => `src/mod${index}/**`);
				const tooMany = compileScopedRules([makeSyntheticRule("many.md", manyGlobs)]);
				strictEqual(tooMany.skipped, true);
				const h1 = makeRegistryHarness({ cwd: root, getSnapshot: () => ({ compiled: tooMany }) });
				await h1.registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/mod0/index.ts" } },
					{ sessionId: "s5", turnId: "t1" },
				);
				strictEqual(h1.queued.length, 0);

				// 2. Any glob over 256 chars yields nothing.
				const longGlob = `src/${"a".repeat(260)}/**`;
				const tooLongGlob = compileScopedRules([makeSyntheticRule("long-glob.md", [longGlob])]);
				strictEqual(tooLongGlob.skipped, true);

				// 3. Target path over 1024 chars is skipped cleanly.
				const normal = compileScopedRules([makeSyntheticRule("normal.md", ["src/**"])]);
				strictEqual(normal.skipped, false);
				const h2 = makeRegistryHarness({ cwd: root, getSnapshot: () => ({ compiled: normal }) });
				const longPath = `src/${"segment/".repeat(140)}file.ts`;
				ok(longPath.length > 1024);
				await h2.registry.invoke({ tool: ToolNames.Read, args: { path: longPath } }, { sessionId: "s6", turnId: "t1" });
				strictEqual(h2.queued.length, 0);
			});
		});

		test("multi-path read delivers per matching member once per rule; overflowed rules stay unoffered", async () => {
			await withTempWorkspace(async (root) => {
				writeRuleFile(root, "alpha.md", ["---", "paths:", "  - src/alpha/**", "---", "Alpha rule."].join("\n"));
				writeRuleFile(root, "beta.md", ["---", "paths:", "  - src/beta/**", "---", "Beta rule."].join("\n"));
				writeRuleFile(root, "gamma1.md", ["---", "paths:", "  - src/gamma/**", "---", "Gamma one."].join("\n"));
				writeRuleFile(root, "gamma2.md", ["---", "paths:", "  - src/gamma/**", "---", "Gamma two."].join("\n"));
				writeRuleFile(root, "gamma3.md", ["---", "paths:", "  - src/gamma/**", "---", "Gamma three."].join("\n"));
				const compiled = compileScopedRules(loadProjectRules(root).rules);
				const { registry, queued } = makeRegistryHarness({
					cwd: root,
					getSnapshot: () => ({ compiled }),
				});

				// Multi-path read fans out per member: alpha.md and beta.md each queue one <=3-line host message;
				// the second src/alpha/ member does not repeat alpha.md.
				await registry.invoke(
					{ tool: ToolNames.Read, args: { paths: ["src/alpha/a.ts", "src/beta/b.ts", "src/alpha/c.ts"] } },
					{ sessionId: "s7", turnId: "t1" },
				);
				strictEqual(queued.length, 2);
				const firstBody = hostFramedTexts([{ role: "user", content: queued[0]?.text ?? "" }])[0] ?? "";
				const secondBody = hostFramedTexts([{ role: "user", content: queued[1]?.text ?? "" }])[0] ?? "";
				ok(firstBody.includes("Alpha rule."));
				ok(secondBody.includes("Beta rule."));
				ok(firstBody.split("\n").length <= 3 && secondBody.split("\n").length <= 3);

				// Three rules on one path: line 2 renders gamma1, line 3 shows +2 more without marking gamma2/gamma3 offered,
				// so a subsequent read still delivers gamma2 and gamma3.
				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/gamma/x.ts" } },
					{ sessionId: "s7", turnId: "t1" },
				);
				strictEqual(queued.length, 3);
				const gammaFirst = hostFramedTexts([{ role: "user", content: queued[2]?.text ?? "" }])[0] ?? "";
				ok(gammaFirst.includes("Gamma one."));
				ok(gammaFirst.includes("+2 more rules"));
				strictEqual(gammaFirst.split("\n").length, 3);

				await registry.invoke(
					{ tool: ToolNames.Read, args: { path: "src/gamma/y.ts" } },
					{ sessionId: "s7", turnId: "t1" },
				);
				strictEqual(queued.length, 4);
				const gammaRest = hostFramedTexts([{ role: "user", content: queued[3]?.text ?? "" }])[0] ?? "";
				ok(gammaRest.includes("Gamma two."));
				ok(gammaRest.includes("Gamma three."));
				strictEqual(gammaRest.split("\n").length, 3);
			});
		});
	});
});

describe("system-one-foundation", () => {
	const NETWORK: EngineDestination = { connectionId: "t", runtimeId: "systemone", wireModelId: "m" };

	const JULIA_SHAPED: EngineCapabilities = {
		semantics: new Set(["boolean", "exclusive", "ordinal", "independent"]),
		readout: {
			boolean: "softmax-binary",
			exclusive: "softmax-exclusive",
			ordinal: "ordinal-expectation",
			independent: "softmax-binary",
		},
		probabilities: true,
		minOptions: 2,
		maxOptions: 20,
		optionTokens: 48,
		headTokens: 512,
		windowTokens: 8192,
		windowCounts: "per-question",
		renderer: "julia-compact-v1",
	};

	const LABEL_ONLY: EngineCapabilities = {
		semantics: new Set(["exclusive"]),
		readout: {
			boolean: "categorical",
			exclusive: "softmax-exclusive",
			ordinal: "categorical",
			independent: "categorical",
		},
		probabilities: true,
		minOptions: 2,
		maxOptions: 255,
		optionTokens: null,
		headTokens: null,
		windowTokens: null,
		windowCounts: "per-question",
		renderer: "gliner-label-v1",
	};

	const IN_PROCESS: EngineCapabilities = {
		...JULIA_SHAPED,
		readout: { boolean: "server", exclusive: "server", ordinal: "server", independent: "server" },
		probabilities: false,
		minOptions: 1,
		maxOptions: 255,
		optionTokens: null,
		headTokens: null,
		windowTokens: null,
		renderer: "systemone-v1",
	};

	type Reply = (request: EngineRequest) => Promise<EngineReply>;

	function engine(
		name: string,
		capabilities: EngineCapabilities,
		destination: EngineDestination | null,
		reply: Reply,
	): DecisionEngine & { asked: EngineRequest[] } {
		const asked: EngineRequest[] = [];
		return {
			name,
			kind: "systemone",
			profile: "generic",
			capabilities,
			destination,
			asked,
			decide(request) {
				asked.push(request);
				return reply(request);
			},
		};
	}

	function route(built: DecisionEngine, timeoutMs = 5_000): RunnerRoute {
		return { name: built.name, engine: built, digest: built.name, timeoutMs };
	}

	/** Answers every question it was sent: yes/no at 0.8, the first option at 0.7, the first label at 0.8. */
	const answerAll: Reply = async (request) => {
		const answers: Record<string, EngineReply["answers"][string]> = {};
		for (const [id, question] of Object.entries(request.questions)) {
			if (question.type === "noul") answers[id] = { type: "noul", noul: 0.8 };
			else if (question.type === "choice") {
				const [first, second] = Object.keys(question.criteria) as [string, string];
				answers[id] = { type: "choice", choice: first, probabilities: { [first]: 0.8, [second]: 0.2 } };
			}
		}
		return { build: "fake-build", answers };
	};

	const hang: Reply = (request) =>
		new Promise((_resolve, reject) => {
			request.signal.addEventListener("abort", () => reject(request.signal.reason), { once: true });
		});

	const object = { state: { task: "t" }, files: {} };

	const mixedPoint = (): DecisionPoint<typeof object, ConsultValue> =>
		consultPoint({
			risky: pointQuestion(yesNo("Is it risky?", "It is", "It is not")),
			which: pointQuestion(pick("Which file?", { a: "cache.ts", b: "store.ts" })),
			...filterQuestions(
				{ instructions: "Does this item touch persistence?", whenTrue: "It does", whenFalse: "It does not" },
				{ one: "cache.ts", two: "view.ts" },
			),
		});

	test("a Julia-shaped engine reads yes/no, pick and filter natively, and its numbers carry its readout", async () => {
		const julia = engine("julia", JULIA_SHAPED, NETWORK, answerAll);
		const verdict = await createRunner({}).ask([route(julia)], mixedPoint(), object, {});
		ok(verdict);
		const sent = julia.asked[0]?.questions as Record<string, Question>;
		strictEqual(sent.risky?.type, "noul");
		strictEqual(sent.which?.type, "choice");
		strictEqual(sent.one?.type, "noul");
		deepStrictEqual(verdict.value.answers.one, { kind: "yesNo", pTrue: 0.8, certainty: 0.6 });
		deepStrictEqual(verdict.value.answers.which, {
			kind: "pick",
			distribution: { a: 0.8, b: 0.2 },
			certainty: 0.6,
		});
	});

	test("a bounded renderer abstains on an option it cannot prove fits, and the reason reaches the reader", async () => {
		const julia = engine("julia", JULIA_SHAPED, NETWORK, answerAll);
		const long = "x".repeat(200);
		const point = consultPoint({
			short: pointQuestion(yesNo("Is it risky?", "It is", "It is not")),
			long: pointQuestion(pick("Which?", { a: long, b: "other" })),
		});
		const verdict = await createRunner({}).ask([route(julia)], point, object, {});
		ok(verdict);
		strictEqual(Object.keys(julia.asked[0]?.questions ?? {}).join(), "short");
		const reading = verdict.value.answers.long as { abstained: true; reason?: string };
		strictEqual(reading.abstained, true);
		ok(reading.reason?.includes("not truncated"));
	});

	test("a label-only engine gets a two-label choice per yes/no item, and match mass decodes back to a yes/no", async () => {
		const labels = engine("labels", LABEL_ONLY, NETWORK, answerAll);
		const verdict = await createRunner({}).ask([route(labels)], mixedPoint(), object, {});
		ok(verdict);
		const sent = labels.asked[0]?.questions as Record<string, Question>;
		for (const id of ["risky", "one", "two"]) {
			const question = sent[id];
			ok(question?.type === "choice");
			deepStrictEqual(Object.keys(question.criteria), ["match", "other"]);
		}
		deepStrictEqual(verdict.value.answers.two, { kind: "yesNo", pTrue: 0.8, certainty: 0.6 });
		strictEqual((verdict.value.answers.which as { kind: string }).kind, "pick");
	});

	test("an engine that reads neither, or demands more than two options, abstains on a yes/no before any byte leaves", async () => {
		const ordinalOnly = engine(
			"ordinal",
			{ ...JULIA_SHAPED, semantics: new Set(["ordinal"]), renderer: "systemone-v1" },
			NETWORK,
			answerAll,
		);
		const threeUp = engine("three", { ...LABEL_ONLY, minOptions: 3 }, NETWORK, answerAll);
		const point = consultPoint({ risky: pointQuestion(yesNo("Is it risky?", "It is", "It is not")) });
		let reason = "";
		const verdict = await createRunner({}).ask([route(ordinalOnly), route(threeUp)], point, object, {
			onFailure: (text) => {
				reason = text;
			},
		});
		strictEqual(verdict, null);
		strictEqual(ordinalOnly.asked.length + threeUp.asked.length, 0);
		ok(reason.length > 0);
	});

	test("an in-process engine has no destination, so nothing that judges a network ever sees it", async () => {
		const local = engine("local", IN_PROCESS, null, answerAll);
		const verdict = await createRunner({
			flowCheck: () => {
				throw new Error("a null destination must not reach the flow check");
			},
			slotsFull: () => {
				throw new Error("a null destination must not reach the slot check");
			},
		}).ask([route(local)], { ...mixedPoint(), optional: true }, object, {});
		ok(verdict);
		strictEqual(verdict.engine, "local");
	});

	test("a failed route moves to the next one once, and a hung one still leaves the next usable inside the total", async () => {
		const broken = engine("broken", JULIA_SHAPED, NETWORK, async () => {
			throw new Error("refused");
		});
		const hung = engine("hung", JULIA_SHAPED, NETWORK, hang);
		const good = engine("good", JULIA_SHAPED, NETWORK, answerAll);
		const verdict = await createRunner({}).ask([route(broken), route(hung, 20), route(good)], mixedPoint(), object, {});
		ok(verdict);
		strictEqual(verdict.engine, "good");
		deepStrictEqual(
			verdict.routes.map((attempt) => [attempt.engine, attempt.outcome]),
			[
				["broken", "failed"],
				["hung", "timeout"],
				["good", "answered"],
			],
		);
		strictEqual(broken.asked.length, 1);
		strictEqual(hung.asked.length, 1);
	});

	test("a route whose timeouts opened its breaker is skipped, and a total that runs out does not count against it", async () => {
		const hung = engine("hung", JULIA_SHAPED, NETWORK, hang);
		const good = engine("good", JULIA_SHAPED, NETWORK, answerAll);
		const runner = createRunner({});
		for (let attempt = 0; attempt < BREAKER_THRESHOLD; attempt += 1) {
			await runner.ask([route(hung, 5), route(good)], mixedPoint(), object, {});
		}
		strictEqual(hung.asked.length, BREAKER_THRESHOLD);
		const after = await runner.ask([route(hung, 5), route(good)], mixedPoint(), object, {});
		strictEqual(hung.asked.length, BREAKER_THRESHOLD);
		strictEqual(after?.routes[0]?.outcome, "breaker-open");
		strictEqual(after?.engine, "good");

		const slow = engine("slow", JULIA_SHAPED, NETWORK, hang);
		const shortTotal = { ...mixedPoint(), deadlineMs: 5 };
		strictEqual(await runner.ask([route(slow)], shortTotal, object, {}), null);
		strictEqual(runner.breakers().filter((breaker) => breaker.engine === "slow").length, 0);
	});

	test("a route the flow check denies, or one with no free slot on an optional point, is skipped without a byte", async () => {
		const denied = engine("denied", JULIA_SHAPED, { ...NETWORK, connectionId: "denied" }, answerAll);
		const full = engine("full", JULIA_SHAPED, { ...NETWORK, connectionId: "full" }, answerAll);
		const good = engine("good", JULIA_SHAPED, NETWORK, answerAll);
		const runner = createRunner({
			flowCheck: ({ destination }) =>
				destination.connectionId === "denied" ? { allowed: false, reason: "no" } : { allowed: true },
			slotsFull: (destination) => destination.connectionId === "full",
		});
		const verdict = await runner.ask(
			[route(denied), route(full), route(good)],
			{ ...mixedPoint(), optional: true },
			object,
			{},
		);
		strictEqual(verdict?.engine, "good");
		strictEqual(denied.asked.length + full.asked.length, 0);
		deepStrictEqual(
			verdict?.routes.map((attempt) => attempt.outcome),
			["flow-denied", "busy", "answered"],
		);
	});

	test("a point that requires real probabilities skips a route that does not declare them", async () => {
		const labels = engine("no-mass", { ...JULIA_SHAPED, probabilities: false }, NETWORK, answerAll);
		const good = engine("good", JULIA_SHAPED, NETWORK, answerAll);
		const verdict = await createRunner({}).ask(
			[route(labels), route(good)],
			{ ...mixedPoint(), requires: { probabilities: true } },
			object,
			{},
		);
		strictEqual(verdict?.engine, "good");
		strictEqual(labels.asked.length, 0);
		strictEqual(verdict?.routes[0]?.outcome, "unsupported");
	});

	test("a route carrying the whole ask wins; with none, the first carrying part answers and the rest abstain", async () => {
		const point = consultPoint({
			risky: pointQuestion(yesNo("Is it risky?", "It is", "It is not")),
			one: pointQuestion(pick("Only one option", { only: "the only one" })),
		});
		const part = engine("part", JULIA_SHAPED, NETWORK, answerAll);
		const whole = engine("whole", IN_PROCESS, null, async (request) => {
			const reply = await answerAll({ ...request, questions: { risky: request.questions.risky as Question } });
			return {
				...reply,
				answers: { ...reply.answers, one: { type: "choice", choice: "only", probabilities: { only: 1 } } },
			};
		});
		const runner = createRunner({});
		strictEqual((await runner.ask([route(part), route(whole)], point, object, {}))?.engine, "whole");
		const partial = await runner.ask([route(part)], point, object, {});
		strictEqual(partial?.engine, "part");
		ok("abstained" in (partial?.value.answers.one ?? {}));
	});

	test("the server refusing a model by name stops that route for good", async () => {
		const refuses = engine("refuses", JULIA_SHAPED, NETWORK, async () => {
			throw new Error("400 unknown model jev-9");
		});
		const runner = createRunner({});
		await runner.ask([route(refuses)], mixedPoint(), object, {});
		await runner.ask([route(refuses)], mixedPoint(), object, {});
		strictEqual(refuses.asked.length, 1);
		strictEqual(runner.refused()[0]?.engine, "refuses");
	});

	test("one content-free decided event reaches subscribers with the route walk", async () => {
		const seen: unknown[] = [];
		const stop = telemetryHub().subscribe("system_one.decided", (payload) => {
			seen.push(payload);
		});
		try {
			const broken = engine("broken", JULIA_SHAPED, NETWORK, async () => {
				throw new Error("refused");
			});
			const good = engine("good", JULIA_SHAPED, NETWORK, async (request) => ({
				...(await answerAll(request)),
				usage: { input: 10, output: 2 },
			}));
			await createRunner({}).ask([route(broken), route(good)], mixedPoint(), object, { ref: "tool-1" });
		} finally {
			stop();
		}
		strictEqual(seen.length, 1);
		const event = seen[0] as Record<string, unknown> & { routes: Array<Record<string, unknown>> };
		strictEqual(event.point, "consult");
		strictEqual(event.set, "consult-v1");
		strictEqual(event.ref, "tool-1");
		strictEqual(event.outcome, "answered");
		strictEqual(event.build, "fake-build");
		strictEqual(event.readout, "softmax-binary");
		deepStrictEqual(event.tokens, { input: 10, output: 2 });
		strictEqual(event.asked, 4);
		strictEqual(event.abstained, 0);
		strictEqual(event.routes.length, 2);
		strictEqual(JSON.stringify(event).includes("cache.ts"), false);
	});

	test("routes.decide resolves ordered engines: decide runtimes run systemone, chat runtimes run llm, off disables", () => {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [
			{ id: "jev", runtime: "typesafe-jev" },
			{ id: "local", runtime: "litellm", defaultModel: "small" },
		];
		settings.routes.decide = ["jev", "local/small"];
		const routed = resolveDecideRoutes(settings);
		strictEqual(routed.resolution.status, "routed");
		deepStrictEqual(
			routed.engines.map((entry) => [entry.engine.kind, entry.engine.connection, entry.engine.profile]),
			[
				["systemone", "jev", "jev"],
				["llm", "local", undefined],
			],
		);
		settings.routes.decide = "off";
		const off = resolveDecideRoutes(settings);
		strictEqual(off.resolution.status, "off");
		deepStrictEqual(off.engines, []);
	});

	test("every surface says a bound route reaches past consult, and the CLI lists only what exists", () => {
		const help = SYSTEM_ONE_HELP.replace(/\s+/g, " ");
		for (const words of ["safety judge", "web and MCP results", "steering triage", "leaves the machine"]) {
			ok(help.includes(words), `help says ${words}`);
		}
		deepStrictEqual(
			SYSTEM_ONE_HELP.split("\n")
				.filter((line) => line.startsWith("pancode systemone "))
				.map((line) => line.split(" ")[2]),
			["status", "use", "off", "check"],
		);
		ok(!/calibrate|\bexport\b/.test(SYSTEM_ONE_HELP));
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [{ id: "jev", runtime: "typesafe-jev" }];
		settings.routes.decide = "jev";
		ok(formatStatus(describeStatus({ settings })).join("\n").includes(SYSTEM_ONE_REACH));
		settings.routes.decide = "off";
		ok(!formatStatus(describeStatus({ settings })).join("\n").includes(SYSTEM_ONE_REACH));
	});
});
