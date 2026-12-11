// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, notStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import type { TestContext } from "node:test";
import { after, before, describe, it, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { createAcpRuntimeNoticeRelay, subscribeAcpNotices } from "../../src/acp/runtime-notice.js";
import { canonicalJson } from "../../src/core/canonical-json.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { sha256Hex } from "../../src/core/hash.js";
import { resolvePackageRoot } from "../../src/core/package-root.js";
import { parsePackagedYaml, preparsePackagedYaml } from "../../src/core/packaged-yaml.js";
import { settingsChangeKind } from "../../src/core/settings-change-kind.js";
import { controlInstructions, settingControl } from "../../src/core/settings-controls.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { ToolName } from "../../src/core/tool-names.js";
import { ALL_TOOL_NAMES, ToolNames } from "../../src/core/tool-names.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { parseFrontmatter } from "../../src/domains/agents/frontmatter.js";
import { renderFleetInventory } from "../../src/domains/dispatch/fleet-inventory.js";
import type { InteropContract } from "../../src/domains/interop/contract.js";
import type { InteropAgentRecord } from "../../src/domains/interop/types.js";
import type { MiddlewareToolChoiceControl } from "../../src/domains/middleware/index.js";
import { isBareSignOff } from "../../src/domains/middleware/index.js";
import type {
	CompiledSessionPrompt,
	CompileInputs,
	SessionPromptInputs,
	WorkerPromptInputs,
} from "../../src/domains/prompts/compiler.js";
import {
	compile,
	compileWorker,
	PROMPT_BUDGET_CHARS,
	workerSafetyOneLiner,
} from "../../src/domains/prompts/compiler.js";
import type { PromptsContract } from "../../src/domains/prompts/contract.js";
import { createPromptsBundle } from "../../src/domains/prompts/extension.js";
import {
	voiceRegisterForOrigin,
	withVoiceRegister,
	withVoiceRegisterForOrigin,
} from "../../src/domains/prompts/index.js";
import { modelGuidanceFragmentId } from "../../src/domains/prompts/model-guidance.js";
import { guidanceForDocs, guidanceForSettings } from "../../src/domains/prompts/runtime-guidance.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { createEngineAgent } from "../../src/engine/agent.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { createReloadClasses } from "../../src/entry/reload-classes.js";
import { createSessionExtensionHosting } from "../../src/entry/session-extension-hosting.js";
import type { FragmentTable, LoadedFragment } from "../../src/lib/fragments/fragment-loader.js";
import { loadFragments } from "../../src/lib/fragments/fragment-loader.js";
import { toolSignatureFromState } from "../../src/session-control/chat-loop/messages.js";
import type { MainPromptCacheIdentityInput } from "../../src/session-control/prompt-cache-identity.js";
import {
	attachedToolSchemaBytes,
	attachedToolSchemasFromState,
	mainPromptCacheIdentity,
} from "../../src/session-control/prompt-cache-identity.js";
import { newReasoningDrops, reasoningDropNotice } from "../../src/session-control/reasoning-drops.js";
import {
	buildReplayAgentMessagesFromTurns,
	stringifyPreview,
	truncateReplayText,
} from "../../src/session-control/session-replay-messages.js";
import { createTurnContext } from "../../src/session-control/turn-context.js";
import type { TurnMiddleware } from "../../src/session-control/turn-middleware.js";
import { createTurnPersistence } from "../../src/session-control/turn-persistence.js";
import type { AgentRuntime } from "../../src/session-control/turn-state.js";
import { createTurnState } from "../../src/session-control/turn-state.js";
import { toolPromptHintsForNames } from "../../src/tools/builtin-tool-catalog.js";
import type { ToolRegistry } from "../../src/tools/registry/contract.js";
import type { IsolatedPancodeEnv } from "../harness/scratch-env.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

describe("prompt catalogs", () => {
	const claude = (binary: string | undefined): InteropAgentRecord => ({
		kind: "claude-code",
		presence: binary ? "present" : "absent",
		...(binary ? { binary } : {}),
		skillCount: 0,
		projectArtifacts: 0,
		fingerprint: "fixture",
	});

	const agentSpecs = [
		{ id: "coder", audience: "base", description: "Implements bounded code changes." },
		{ id: "scout", audience: "shadow", capabilityClass: "read-only", description: "Locates and maps code." },
	];

	/** One bundle per test: a second isolatePancodeEnv inside the same test waits on the first. */
	async function promptCompiler(t: TestContext, record: InteropAgentRecord, tools: ReadonlyArray<string>) {
		const env = await isolatePancodeEnv("pancode-peers-catalog-");
		t.after(() => env.restore());
		const cwd = path.join(env.dir, "repo");
		mkdirSync(cwd);
		const interop = {
			lastReport: () => ({ version: 1, detectedAt: "2026-01-01T00:00:00Z", agents: [record] }),
			configured: () => [],
		} as unknown as InteropContract;
		const agents = { listSpecs: () => agentSpecs };
		const context = {
			bus: createTelemetryHub(),
			getContract: (name: string) => (name === "interop" ? interop : name === "agents" ? agents : undefined),
		} as unknown as DomainContext;
		const bundle = createPromptsBundle(context, { fleetInventory: renderFleetInventory });
		await bundle.extension.start();
		t.after(() => bundle.extension.stop?.());
		return async (contextWindow?: number, extra?: Partial<SessionPromptInputs>) => {
			const sessionInputs: SessionPromptInputs = {
				coordinatorCapabilities: [...tools],
				toolNames: [...tools],
				providerSupportsTools: true,
				promptProfile: "v2",
				...(contextWindow !== undefined ? { contextWindow } : {}),
				...extra,
			};
			return (await bundle.contract.compileSessionPrompt({ sessionId: "peers", cwd, autonomy: "default", sessionInputs }))
				.systemPrompt;
		};
	}

	it("lists catalog names without purposes under a 48k window, keeping agent markers (S-87)", async (t) => {
		const compile = await promptCompiler(t, claude(undefined), ["dispatch"]);
		const full = await compile(200_000);
		const compact = await compile(32_768);
		ok(full.includes("- coder: Implements") && full.includes("- scout: (shadow, read-only) Locates"), full);
		const catalog = compact.slice(compact.indexOf("# Catalogs"));
		ok(catalog.includes("\n- coder\n") && !catalog.includes("Implements"), catalog);
		ok(catalog.includes("\n- scout (shadow, read-only)\n"), catalog);
	});

	it("lists uninstalled bundled specialist packs on attended sessions that reach pancode_hub, and omits them headless", async (t) => {
		const compile = await promptCompiler(t, claude(undefined), ["gateway", "pancode_hub"]);
		const attended = await compile(undefined, { toolNames: ["gateway"] });
		ok(
			attended.includes("Bundled packs (not installed; propose installing one only when the task clearly benefits"),
			attended,
		);
		for (const ref of ["extension:arena", "extension:campaign", "extension:research"]) {
			ok(attended.includes(`- ${ref}:`), `expected ${ref} in attended catalog`);
		}
		ok(!attended.includes("extension:local-status"), "example extension stays out of specialist pack suggestions");
		const headless = await compile(undefined, { toolNames: ["gateway"], headless: true });
		ok(!headless.includes("Bundled packs ("), "headless session omits bundled pack suggestions");
	});
});

describe("prompt preconditions", () => {
	function withFragments(files: Record<string, string>, run: (root: string) => void): void {
		const root = mkdtempSync(join(tmpdir(), "pancode-prompt-preconditions-"));
		try {
			for (const [name, text] of Object.entries(files)) {
				mkdirSync(join(root, name, ".."), { recursive: true });
				writeFileSync(join(root, name), text);
			}
			run(root);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	const header = (id: string, extra = ""): string =>
		`---\nid: ${id}\nversion: 1\ndescription: test fragment\n${extra}---\n`;

	describe("fragment preconditions in frontmatter", () => {
		it("parses requires, surfaces and when", () => {
			withFragments(
				{
					"a.md": `${header("test.a", "requires: [job, verify]\nsurfaces: [attended, worker]\nwhen: { sandbox: active, autonomy: yolo-unconfined }\n")}body\n`,
				},
				(root) => {
					const fragment = loadFragments(root).byId.get("test.a");
					deepStrictEqual(fragment?.requires, ["job", "verify"]);
					deepStrictEqual(fragment?.surfaces, ["attended", "worker"]);
					deepStrictEqual(fragment?.when, { sandbox: "active", autonomy: "yolo-unconfined" });
				},
			);
		});

		it("rejects an unknown when key, an unknown capability and an unknown row condition", () => {
			for (const [extra, body, pattern] of [
				["when: { network: on }\n", "body\n", /a\.md: frontmatter\.when\.network is not a known condition/],
				["requires: [web_find]\n", "body\n", /a\.md: frontmatter\.requires names unknown "web_find"/],
				["surfaces: [gui]\n", "body\n", /a\.md: frontmatter\.surfaces names unknown "gui"/],
				["", "first\n- {pane} row\n", /a\.md: body line 2 has unknown row condition \{pane\}/],
			] as const) {
				withFragments({ "a.md": `${header("test.a", extra)}${body}` }, (root) => {
					throws(() => loadFragments(root), pattern);
				});
			}
		});

		it("records each frontmatter parse for the build and keeps a value JSON cannot carry on the parser (Astra r8-3)", () => {
			withFragments({ "a.md": `${header("test.a", "requires: [job]\n")}body\n` }, (root) => {
				const asset = JSON.parse(preparsePackagedYaml(() => loadFragments(root))) as { entries: Record<string, string> };
				deepStrictEqual(
					Object.values(asset.entries).map((json) => JSON.parse(json)),
					[{ id: "test.a", version: 1, description: "test fragment", requires: ["job"] }],
				);
			});
			const nan = "limit: .nan\n";
			deepStrictEqual(JSON.parse(preparsePackagedYaml(() => parsePackagedYaml(nan))).entries, {});
			ok(Number.isNaN((parsePackagedYaml(nan) as { limit: number }).limit));
		});
	});

	describe("fragment preconditions in the compiled prompt", () => {
		const real = loadFragments();
		// operating.user-control stands in for any attended fragment: it is replaced
		// by one that requires `job` and carries an inline `{verify}`.
		const probe = (requires: string): FragmentTable => {
			const original = real.byId.get("operating.user-control") as LoadedFragment;
			const byId = new Map(real.byId);
			byId.set("operating.user-control", {
				...original,
				surfaces: ["attended"],
				requires: [requires],
				body: [
					"Probe opens. Wait with `job`.",
					"- Always here. {verify} Run `verify` on the declared",
					"  check. Then stop.",
				].join("\n"),
			});
			return { byId, rootDir: real.rootDir };
		};
		const prompt = (table: FragmentTable, toolNames: string[], headless = false): string =>
			compile(table, {
				identity: "identity.pancode",
				operatingContract: "operating.contract",
				safety: "safety.default",
				sessionInputs: {
					coordinatorCapabilities: toolNames,
					providerSupportsTools: true,
					toolNames,
					...(headless ? { headless: true } : {}),
				} satisfies SessionPromptInputs,
			}).systemPrompt;

		it("drops a fragment whose required capability or surface is missing", () => {
			const table = probe(ToolNames.Job);
			ok(prompt(table, [ToolNames.Read, ToolNames.Job]).includes("Probe opens."));
			ok(!prompt(table, [ToolNames.Read]).includes("Probe opens."));
			ok(!prompt(table, [ToolNames.Read, ToolNames.Job], true).includes("Probe opens."));
		});

		it("renders a row only when its condition holds, and strips the marker", () => {
			const table = probe(ToolNames.Read);
			const without = prompt(table, [ToolNames.Read]);
			ok(without.includes("Probe opens. Wait with `job`.\n- Always here. Then stop."), without);
			const withVerify = prompt(table, [ToolNames.Read, ToolNames.Verify]);
			ok(withVerify.includes("- Always here. Run `verify` on the declared\n  check. Then stop."), withVerify);
			ok(!withVerify.includes("{"), withVerify);
		});

		it("records the preconditions that held in the fragment manifest", () => {
			const compiled = compile(probe(ToolNames.Job), {
				identity: "identity.pancode",
				operatingContract: "operating.contract",
				safety: "safety.default",
				sessionInputs: {
					coordinatorCapabilities: [ToolNames.Job],
					providerSupportsTools: true,
					toolNames: [ToolNames.Job],
				},
			});
			const entry = compiled.fragmentManifest.find((fragment) => fragment.id === "operating.user-control");
			deepStrictEqual(entry?.preconditions, ["surface:attended", "requires:job"]);
			strictEqual(
				compiled.fragmentManifest.find((fragment) => fragment.id === "identity.pancode")?.preconditions,
				undefined,
			);
		});

		it("serves docs guidance with every row kept and no markers", () => {
			const memory = guidanceForDocs("remember this").find((entry) => entry.id === "operating.memory-guidance");
			ok(memory?.text.includes("tool. `memory_recall` only reads:"), memory?.text);
			ok(!memory?.text.includes("{memory_recall}"), memory?.text);
		});

		it("serves playbook guidance only on its topic (S-84)", () => {
			const ids = (query: string) => guidanceForDocs(query).map((entry) => entry.id);
			const authoring = guidanceForDocs("fleet authoring").find((entry) => entry.id === "identity.docs-routing");
			ok(authoring?.text.includes("playbook new <name> --from <builtin>"), authoring?.text);
			ok(!ids("how do I change the theme").includes("identity.docs-routing"));
			ok(!ids("how do I change the theme").includes("identity.settings-routing"));
			// Setup consent rides in settings results, never in the session prompt.
			const settings = guidanceForSettings()
				.map((block) => block.text)
				.join("\n");
			ok(settings.includes("yes authorizes those named changes and fleet creation"), settings);
			ok(settings.includes("Required per-write Apply or policy approval cards still"), settings);
			ok(!settings.includes("Offer setup once"), settings);
		});
	});

	describe("one entry per capability (S-83)", () => {
		const fixture = JSON.parse(
			readFileSync(new URL("../fixtures/prompt-tiers/attended-default.inputs.json", import.meta.url), "utf8"),
		) as { inputs: Parameters<typeof compile>[1] };
		const render = (declaredChecks: string[]) =>
			compile(loadFragments(), {
				...fixture.inputs,
				sessionInputs: { ...fixture.inputs.sessionInputs, declaredChecks },
			}).systemPrompt;

		it("names each mapped capability in exactly one entry, with no Usage notes section", () => {
			const prompt = render(["unit"]);
			const tools = prompt.slice(prompt.indexOf("# Tool Contract"), prompt.indexOf("## Ending a turn"));
			ok(!tools.includes("## Usage notes"));
			ok(!tools.includes("## Finding the right capability"));
			const entries = tools.split("\n").filter((line) => line.startsWith("- `"));
			const names = entries.map((line) => line.slice(3, line.indexOf("`", 3)));
			ok(names.length > 20);
			deepStrictEqual(names.length, new Set(names).size);
		});

		it("keeps the v2 Tool Contract within 6,601 characters on the reference fixture", () => {
			const prompt = compile(loadFragments(), {
				...fixture.inputs,
				sessionInputs: { ...fixture.inputs.sessionInputs, promptProfile: "v2" },
			}).systemPrompt;
			const start = prompt.indexOf("# Tool Contract");
			const end = prompt.indexOf("\nAutonomy: ", start);
			ok(start >= 0 && end > start);
			ok(end - start <= 6_601, `Tool Contract is ${end - start} characters`);
		});

		it("lists declared checks in Project, capped, and uses the first in the verify example", () => {
			const prompt = render(["unit", "lint"]);
			ok(prompt.includes("Declared checks (verify): unit, lint"));
			ok(prompt.includes('verify({"check":"unit"})'));
			const many = render(Array.from({ length: 15 }, (_, i) => `c${i}`));
			ok(many.includes("Declared checks (verify): c0, c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, +3 more"));
			const none = render([]);
			ok(!none.includes("Declared checks (verify)"));
			ok(none.includes("verify({})"));
		});
	});
});

describe("prompt section matrix", () => {
	/**
	 * Which gated prompt sections each condition renders. A row names one anchor per
	 * section, never a sentence: the byte goldens in prompt-tier-golden.test.ts pin
	 * the wording, and a row here pins that its section follows its condition.
	 * Anchors match the prompt with whitespace runs collapsed to one space.
	 */
	type Row = {
		name: string;
		inputs: SessionRowInputs | WorkerRowInputs;
		present?: string[];
		absent?: string[];
		/** Exact section ids in order. */
		sections?: string[];
		throws?: RegExp;
	};

	type SessionRowInputs = {
		tier: "session";
		/** A golden tier whose inputs the row starts from. */
		fixture?: string;
		safety?: "default" | "yolo";
		headless?: boolean;
		operatorInterviews?: boolean;
		providerSupportsTools?: boolean | null;
		toolNames?: ToolName[];
		profile?: "v1" | "v2";
		session?: Partial<SessionPromptInputs>;
	};

	type WorkerRowInputs = {
		tier: "worker";
		readOnly?: boolean;
		providerSupportsTools?: boolean | null;
		toolNames?: ToolName[];
		profile?: "v1" | "v2";
		worker?: Partial<Omit<WorkerPromptInputs, "persona">>;
		persona?: string;
	};

	const table = loadFragments();

	function compileSession(inputs: SessionRowInputs): CompiledSessionPrompt {
		const base: CompileInputs = inputs.fixture
			? (
					JSON.parse(
						readFileSync(new URL(`../fixtures/prompt-tiers/${inputs.fixture}.inputs.json`, import.meta.url), "utf8"),
					) as { inputs: CompileInputs }
				).inputs
			: {
					identity: "identity.pancode",
					operatingContract: "operating.contract",
					safety: "safety.default",
					sessionInputs: {
						provider: "local",
						model: "stable-model",
						contextWindow: 32_768,
						providerSupportsTools: true,
						coordinatorCapabilities: [],
					},
				};
		return compile(table, {
			...base,
			...(inputs.safety ? { safety: `safety.${inputs.safety}` } : {}),
			sessionInputs: {
				...base.sessionInputs,
				...(inputs.headless !== undefined ? { headless: inputs.headless } : {}),
				...(inputs.operatorInterviews !== undefined ? { operatorInterviews: inputs.operatorInterviews } : {}),
				...(inputs.providerSupportsTools !== undefined ? { providerSupportsTools: inputs.providerSupportsTools } : {}),
				...(inputs.toolNames ? { toolNames: inputs.toolNames } : {}),
				...(inputs.profile ? { promptProfile: inputs.profile } : {}),
				...inputs.session,
			},
		});
	}

	const WORKER_PERSONA =
		'# Matrix worker\n\nReturn `{"mutatedPaths":[],"validations":[{"name":"read","passed":true,"evidence":"observed"}]}`.';

	function compileWorkerRow(inputs: WorkerRowInputs): CompiledSessionPrompt {
		const toolNames = inputs.toolNames ?? [ToolNames.Read, ToolNames.Context, ToolNames.CodeNav];
		const providerSupportsTools = inputs.providerSupportsTools === undefined ? true : inputs.providerSupportsTools;
		const hasBoundSkills = inputs.worker?.hasBoundSkills ?? false;
		const body = inputs.persona ?? WORKER_PERSONA;
		return compileWorker(table, {
			...(inputs.readOnly ? { readOnly: true } : {}),
			...(inputs.profile ? { promptProfile: inputs.profile } : {}),
			providerSupportsTools,
			toolNames,
			toolPromptHints: toolPromptHintsForNames(toolNames, hasBoundSkills ? "bound-worker" : "worker"),
			hasCanonicalContext: providerSupportsTools === true && toolNames.includes(ToolNames.Context),
			hasBoundSkills,
			onPermission: "fail",
			...inputs.worker,
			persona: { id: "persona.matrix", relPath: "inline/matrix", body, contentHash: sha256Hex(body), dynamic: false },
		});
	}

	// The self-knowledge, gateway and skill-policy rows share one attended surface.
	const docsSurface = (session: Partial<SessionPromptInputs> = {}): SessionRowInputs => ({
		tier: "session",
		toolNames: [ToolNames.Context, ToolNames.Gateway],
		session: { coordinatorCapabilities: [ToolNames.PancodeDocs, ToolNames.PancodeHub], ...session },
	});

	// The compact-contract rows run a local model with every capability reachable.
	const localModel = (session: Partial<SessionPromptInputs> = {}): Partial<SessionPromptInputs> => ({
		provider: "node-b",
		model: "qwen3.8-27b",
		contextWindow: 262_144,
		thinkingGuidance:
			"For this local model, reason compactly before tool use and ground final claims in observed evidence.",
		coordinatorCapabilities: ALL_TOOL_NAMES,
		...session,
	});

	const SETTINGS_ROUTE = 'context(scope="settings")';
	const SKILL_GUIDANCE = ["# Skills", "Load a matching ready skill", "only the operator activates skills"];
	const REPORT_RULE = "first line is the bottom line";
	const ATTENDED_STANDING = "what you expected and did not get";

	const rows: Row[] = [
		// turn-ending-contract.test.ts
		{
			name: "teaches both states and the ask_user endings where an operator can answer",
			inputs: {
				tier: "session",
				operatorInterviews: true,
				toolNames: [ToolNames.AskUser, ToolNames.Read],
				session: { coordinatorCapabilities: [ToolNames.AskUser, ToolNames.Read] },
			},
			present: ["## Ending a turn", 'ask_user "Carry out this plan?"', "It ends a turn in one of two states."],
		},
		{
			name: "keeps both turn-ending states under yolo, with no approval cards and the yolo asking rule",
			inputs: {
				tier: "session",
				safety: "yolo",
				operatorInterviews: true,
				toolNames: [ToolNames.AskUser, ToolNames.Read],
				session: { coordinatorCapabilities: [ToolNames.AskUser, ToolNames.Read] },
			},
			present: ["## Ending a turn", "The operator can still answer"],
			absent: [
				"away by contract",
				"Nobody will answer a question",
				"Under yolo every turn ends Done",
				"let their approval cards gate them",
			],
		},
		{
			name: "leaves the asking rule out of a yolo session with no ask_user, as a headless run has none",
			inputs: {
				tier: "session",
				safety: "yolo",
				headless: true,
				toolNames: [ToolNames.Read],
				session: { coordinatorCapabilities: [ToolNames.Read] },
			},
			present: ["Settle every other open choice"],
			absent: ["The operator can still answer"],
		},
		...[
			{ surface: "headless", headless: true, operatorInterviews: true },
			{ surface: "ACP", headless: undefined, operatorInterviews: undefined },
		].map(
			({ surface, headless, operatorInterviews }): Row => ({
				name: `keeps only the no-offer half in headless and ACP prompts (${surface})`,
				inputs: {
					tier: "session" as const,
					...(headless ? { headless } : {}),
					...(operatorInterviews ? { operatorInterviews } : {}),
					toolNames: [ToolNames.AskUser, ToolNames.Read],
					session: { coordinatorCapabilities: [ToolNames.AskUser, ToolNames.Read] },
				},
				// The greeting rule needs an operator to greet; headless runs leave it out.
				present: [
					"It ends a turn in one of two states.",
					"with no closing offer",
					...(headless ? [] : ["stops there, without a question"]),
				],
				absent: ["## Ending a turn", 'ask_user "', ...(headless ? ["stops there, without a question"] : [])],
			}),
		),

		// compact-prompt-contracts.test.ts
		{
			name: "disabling skill discovery preserves the agent library without unsolicited skill activation instructions",
			inputs: {
				tier: "session",
				toolNames: [ToolNames.Context, ToolNames.Gateway, ToolNames.Dispatch],
				session: localModel({ skillDiscoveryEnabled: false }),
			},
			present: ["pancode_hub"],
			absent: ["# Skills", "Load matching installed skills"],
		},
		{
			name: "gates tool and skill prose on the attached surface (tools unavailable)",
			inputs: {
				tier: "session",
				providerSupportsTools: false,
				toolNames: [ToolNames.Context, ToolNames.Dispatch, ToolNames.CodeNav],
				session: localModel(),
			},
			present: ["Provider tool calls: unavailable."],
			absent: ["# Skills", "# Coordinator", "# Fleet", "source=pancode", 'context(scope="skills")'],
		},
		{
			name: "gates tool and skill prose on the attached surface (tool support unknown)",
			inputs: {
				tier: "session",
				providerSupportsTools: null,
				toolNames: [ToolNames.Context, ToolNames.Dispatch, ToolNames.CodeNav],
				session: localModel(),
			},
			present: ["# Skills", "# Coordinator"],
		},
		{
			name: "gates tool and skill prose on the attached surface (narrow surface)",
			inputs: { tier: "session", toolNames: [ToolNames.Read], session: localModel() },
			absent: ["# Skills", "# Coordinator", "# Fleet", "source=pancode", "workers behind dispatch"],
		},
		{
			name: "preserves Panos identity, safety, coordinator, evidence, and local-runtime anchors",
			inputs: {
				tier: "session",
				toolNames: ALL_TOOL_NAMES.filter((name) => name !== ToolNames.Ledger),
				session: localModel(),
			},
			present: [
				"You are Panos, the orchestrator agent of PanCode",
				"Autonomy: default.",
				"# Coordinator",
				"# Skills",
				"pancode_hub",
				"Provider: node-b",
				"Model: qwen3.8-27b",
				"Context window: 262144",
				"For this local model",
			],
			absent: ["Collect detached runs"],
		},
		{
			name: "keeps bound and unbound worker skills mutually exclusive (unbound)",
			inputs: { tier: "worker" },
			present: ["no operator skill-activation channel"],
			absent: ["harness-activated recipe-bound", "Marketplace"],
		},
		{
			name: "keeps bound and unbound worker skills mutually exclusive (bound)",
			inputs: {
				tier: "worker",
				worker: { hasBoundSkills: true },
				persona: "# Agent-Bound Skills\n\nThe harness explicitly activates these recipe-bound skills for this run.",
			},
			present: ["harness-activated recipe-bound"],
			absent: ["no operator skill-activation channel", "explicit pending skill request", "/skill <name>", "Marketplace"],
		},
		{
			name: "keeps bound and unbound worker skills mutually exclusive (bound without context)",
			inputs: { tier: "worker", toolNames: [ToolNames.Read, ToolNames.CodeNav], worker: { hasBoundSkills: true } },
			throws: /bound skills require canonical context/u,
		},
		...[false, true].map(
			(readOnly): Row => ({
				name: `preserves worker safety, permission routing, claims, result shape, and section order (readOnly=${readOnly})`,
				inputs: { tier: "worker" as const, readOnly },
				sections: readOnly
					? ["identity", "operating-contract", "steering", "tool-contract", "safety", "dispatch.read-only", "persona"]
					: ["identity", "operating-contract", "steering", "tool-contract", "safety", "persona"],
				present: [
					"You are a PanCode worker: one bounded fleet worker",
					"The assigned task is authoritative",
					"Never claim a completion",
				],
			}),
		),
		{
			name: "preserves worker safety, permission routing, claims, result shape, and section order (no live steering)",
			inputs: { tier: "worker", worker: { liveSteering: false } },
			sections: ["identity", "operating-contract", "tool-contract", "safety", "persona"],
		},
		...(
			[
				["deny", "Approval-required calls are denied immediately"],
				["fail", "fails and ends the worker run"],
				["escalate", "pause for a bounded operator decision"],
			] as const
		).map(
			([onPermission, anchor]): Row => ({
				name: `preserves worker safety, permission routing, claims, result shape, and section order (onPermission=${onPermission})`,
				inputs: { tier: "worker" as const, worker: { onPermission } },
				present: [anchor],
			}),
		),
		...[false, null].map(
			(providerSupportsTools): Row => ({
				name: `preserves worker safety, permission routing, claims, result shape, and section order (tools=${providerSupportsTools})`,
				inputs: { tier: "worker" as const, providerSupportsTools },
				absent: ["no operator skill-activation channel", "source=pancode"],
			}),
		),

		// prompt-preconditions.test.ts (S-81)
		{
			name: "a sandboxed session reads no recognized-command list",
			inputs: {
				tier: "session",
				toolNames: [ToolNames.Bash, ToolNames.Read, ToolNames.Dispatch],
				session: { coordinatorCapabilities: [ToolNames.Bash, ToolNames.Read, ToolNames.Dispatch], sandbox: true },
			},
			present: ["inside an OS sandbox"],
			absent: ["recognized commands run", "rev-parse", "`sed -n"],
		},
		...[false, true].map(
			(headless): Row => ({
				name: `an unsandboxed session reads nothing the sandbox would hide (headless=${headless})`,
				inputs: {
					tier: "session" as const,
					...(headless ? { headless } : {}),
					toolNames: [ToolNames.Bash, ToolNames.Read, ToolNames.Dispatch],
					session: { coordinatorCapabilities: [ToolNames.Bash, ToolNames.Read, ToolNames.Dispatch], sandbox: false },
				},
				present: ["This session has no OS sandbox"],
				absent: ["are hidden", "SSH agent", "unsandboxed: true", ...(headless ? ["/rewind"] : [])],
			}),
		),
		{
			name: "a worker without a shell reads no command rules",
			inputs: {
				tier: "worker",
				readOnly: true,
				toolNames: [
					ToolNames.CodeNav,
					ToolNames.Context,
					ToolNames.Find,
					ToolNames.Gateway,
					ToolNames.Grep,
					ToolNames.Ls,
					ToolNames.Read,
				],
				worker: { onPermission: "deny" },
			},
			present: ["You run no commands"],
			absent: ["bash", "Bash", "unsandboxed", "/rewind", "main session", "Main session"],
		},

		// prompt-skill-policy.test.ts
		...(["default", "yolo"] as const).flatMap((safety) =>
			(
				[
					[false, true],
					[true, false],
				] as const
			).map(
				([context, tools]): Row => ({
					name: `omits skill activation guidance at ${safety} with context=${context}, tools=${tools}`,
					inputs: {
						tier: "session" as const,
						safety,
						providerSupportsTools: tools,
						toolNames: context ? [ToolNames.Context, ToolNames.Gateway] : [ToolNames.Gateway],
						session: { coordinatorCapabilities: context ? [ToolNames.Context] : [] },
					},
					absent: SKILL_GUIDANCE,
				}),
			),
		),

		// self-knowledge-prompt.test.ts
		...(
			[
				["default", {}],
				["skill discovery off", { skillDiscoveryEnabled: false }],
				["no ready skills", { readySkillCount: 0 }],
				["answer mode", { turnConstraints: { mode: "answer" } }],
			] as const
		).map(
			([variant, session]): Row => ({
				name: `points settings questions at the live snapshot whenever context is on the surface (${variant})`,
				inputs: docsSurface(session),
				present: [SETTINGS_ROUTE],
			}),
		),
		...(["default", "yolo"] as const).map(
			(safety): Row => ({
				name: `keeps configure_pancode and setup consent procedure out of the prompt and in settings results (S-84) (${safety})`,
				inputs: { ...docsSurface({ canConfigurePancode: true }), safety },
				absent: ['capability="configure_pancode"', "Offer setup once"],
			}),
		),
		{
			name: "never routes to the code map file or the removed docs scope",
			inputs: docsSurface(),
			absent: ["codemap.json"],
		},
		{
			name: "offers a bounded semantic lookup only when the opt-in tool is reachable",
			inputs: docsSurface({ semanticSearchAvailable: true }),
			present: ["context(scope=semantic)"],
		},
		...(
			[
				["off", docsSurface()],
				["gateway only", { ...docsSurface({ semanticSearchAvailable: true }), toolNames: [ToolNames.Gateway] }],
				["no tool calls", { ...docsSurface({ semanticSearchAvailable: true }), providerSupportsTools: false }],
				["answer mode", docsSurface({ semanticSearchAvailable: true, turnConstraints: { mode: "answer" } })],
			] satisfies Array<[string, SessionRowInputs]>
		).map(
			([variant, inputs]): Row => ({
				name: `offers a bounded semantic lookup only when the opt-in tool is reachable (${variant})`,
				inputs,
				absent: ["context(scope=semantic)"],
			}),
		),

		// gateway-prompt.test.ts
		...(
			[
				["context and gateway", [ToolNames.Context, ToolNames.Gateway], true],
				["context only", [ToolNames.Context], true],
				["gateway only", [ToolNames.Gateway], true],
				["no tools", [], true],
				["a provider without tool calls", [ToolNames.Context, ToolNames.Gateway], false],
			] as const
		).map(([surface, toolNames, providerSupportsTools]): Row => {
			const gateway = providerSupportsTools && toolNames.some((name) => name === ToolNames.Gateway);
			const context = providerSupportsTools && toolNames.some((name) => name === ToolNames.Context);
			const gated = (on: boolean, anchors: string[]) => (on ? anchors : []);
			const gatewayAnchors = [
				"carry the procedure under Guidance",
				'capability="pancode_docs"',
				"pancode_hub kind=playbook",
			];
			const contextAnchors = ["# Skills", 'context(scope="skills", query="<task>")'];
			return {
				name: `gates documentation and skill catalog guidance for ${surface}`,
				inputs: { ...docsSurface(), toolNames: [...toolNames], providerSupportsTools },
				present: [...gated(gateway, gatewayAnchors), ...gated(context, [...contextAnchors, "Install only when requested"])],
				absent: [
					...gated(!gateway, gatewayAnchors),
					...gated(!context, contextAnchors),
					"# PanCode documentation routing",
					"only the operator activates or installs a skill",
					'context(scope="docs")',
					'context(scope="library")',
				],
			};
		}),

		// headless-approval-prompt.test.ts
		{
			name: "tells a headless session at default that approval-required calls are denied",
			inputs: { tier: "session", headless: true, toolNames: [ToolNames.Bash, ToolNames.Read] },
			present: ["No operator is attached to this headless run"],
			absent: ["pause for one operator confirmation"],
		},
		...[undefined, false].map(
			(headless): Row => ({
				name: `keeps the operator-confirmation sentence for an attached session at default (headless=${headless})`,
				inputs: {
					tier: "session" as const,
					...(headless === false ? { headless } : {}),
					toolNames: [ToolNames.Bash, ToolNames.Read],
				},
				present: ["pause for one operator confirmation"],
				absent: ["No operator is attached to this headless run"],
			}),
		),
		...[true, false].map(
			(headless): Row => ({
				name: `says nothing about approval-required calls at yolo, headless or attended (headless=${headless})`,
				inputs: {
					tier: "session" as const,
					safety: "yolo" as const,
					headless,
					toolNames: [ToolNames.Bash, ToolNames.Read],
				},
				present: ["refused instead of asked"],
				absent: ["pause for one operator confirmation", "No operator is attached to this headless run"],
			}),
		),
		...[true, false].map(
			(headless): Row => ({
				name: `keeps unsandboxed: true for sandbox failures, off pushes, and says the escape needs a request that names it (headless=${headless})`,
				inputs: {
					tier: "session" as const,
					headless,
					toolNames: [ToolNames.Bash, ToolNames.Read],
					session: { coordinatorCapabilities: [], sandbox: true },
				},
				present: ["unsandboxed: true"],
			}),
		),
		...[false, true].map(
			(headless): Row => ({
				name: `keeps the pancode_docs lookup but leaves docs, settings and operator-control guidance out of a headless session (headless=${headless})`,
				inputs: {
					tier: "session" as const,
					headless,
					toolNames: [ToolNames.Bash, ToolNames.Read, ToolNames.Gateway, ToolNames.Context],
					session: { coordinatorCapabilities: [ToolNames.PancodeDocs] },
				},
				present: headless
					? []
					: [
							"# User control and understanding",
							'Questions about PanCode itself: gateway(op="call", capability="pancode_docs"',
						],
				absent: [
					"# PanCode documentation routing",
					"# PanCode settings routing",
					...(headless ? ["# User control and understanding", "# Answering questions about PanCode", "pancode_docs"] : []),
				],
			}),
		),
		...(["headless-default", "headless-yolo"] as const).map(
			(fixture): Row => ({
				name: `names no interactive surface headless, and headless yolo waits in bash instead of a job (${fixture} v2)`,
				inputs: { tier: "session" as const, fixture, profile: "v2" as const },
				present: fixture === "headless-yolo" ? ["cannot own a job"] : [],
				absent: ["/rewind", "/fleet run", "ask_user", "decision tool", "- `job`", "pancode_docs"],
			}),
		),
		...[true, false].map(
			(headless): Row => ({
				name: `keeps clause evidence and conditional reproduction tests in unattended prompts only (headless=${headless})`,
				inputs: { tier: "session" as const, headless },
				present: headless ? ["map each clause", "record it with limitation"] : [],
				absent: ["against active decisions", ...(headless ? [] : ["reproduction test", "map each clause"])],
			}),
		),
		...(["v1", "v2"] as const).map(
			(profile): Row => ({
				name: `tells a dispatching session an undeclared verification check id is refused with the declared ids named (${profile})`,
				inputs: {
					tier: "session" as const,
					profile,
					toolNames: [ToolNames.Read, ToolNames.Dispatch],
					session: { coordinatorCapabilities: [ToolNames.Read, ToolNames.Dispatch] },
				},
				present: [
					profile === "v2"
						? "An undeclared `intent.verification` check id is refused naming the declared ids; no"
						: "an undeclared id is refused with the declared ids named, so no verify()",
				],
			}),
		),
		...(["v1", "v2"] as const).flatMap((profile): Row[] => [
			{
				name: `renders the report rule for headless and attended yolo main sessions only (${profile} headless)`,
				inputs: { tier: "session" as const, headless: true, profile },
				present: [REPORT_RULE],
				absent: [ATTENDED_STANDING, "why you are making it"],
			},
			{
				name: `renders the report rule for headless and attended yolo main sessions only (${profile} attended yolo)`,
				inputs: { tier: "session" as const, safety: "yolo" as const, profile },
				present: [REPORT_RULE],
			},
			{
				name: `renders the report rule for headless and attended yolo main sessions only (${profile} attended default)`,
				inputs: { tier: "session" as const, profile },
				present: [ATTENDED_STANDING, "why you are making it"],
				absent: [REPORT_RULE],
			},
		]),
		{
			name: "renders the report rule for headless and attended yolo main sessions only (worker)",
			inputs: { tier: "worker" },
			absent: [REPORT_RULE],
		},

		// attended tour guidance on v1 and v2 attended sessions
		...(["v1", "v2"] as const).flatMap((profile): Row[] => [
			{
				name: `renders the attended tour line and omits the removed Demo guidance block (${profile})`,
				inputs: { tier: "session" as const, profile },
				present: ["No tips normally", "docs/guide/show-me-around.md"],
				absent: ["## Demo guidance", "The harness shows capability tips itself"],
			},
			{
				name: `omits the attended tour line on headless sessions (${profile})`,
				inputs: { tier: "session" as const, profile, headless: true },
				absent: ["show-me-around", "## Demo guidance"],
			},
		]),
		{
			name: "omits the attended tour line on worker prompts",
			inputs: { tier: "worker" },
			absent: ["show-me-around", "## Demo guidance"],
		},
	];

	let env: IsolatedPancodeEnv;
	before(async () => {
		env = await isolatePancodeEnv("pancode-prompt-matrix-");
	});
	after(() => env.restore());

	test("prompt sections follow their conditions", () => {
		const failures: string[] = [];
		for (const row of rows) {
			const run = () => (row.inputs.tier === "session" ? compileSession(row.inputs) : compileWorkerRow(row.inputs));
			if (row.throws) {
				try {
					run();
					failures.push(`${row.name}: compiled, expected ${row.throws}`);
				} catch (error) {
					if (!row.throws.test(String(error))) failures.push(`${row.name}: threw ${String(error)}`);
				}
				continue;
			}
			const compiled = run();
			const text = compiled.systemPrompt.replace(/\s+/gu, " ");
			for (const anchor of row.present ?? []) if (!text.includes(anchor)) failures.push(`${row.name}: lacks ${anchor}`);
			for (const anchor of row.absent ?? []) if (text.includes(anchor)) failures.push(`${row.name}: renders ${anchor}`);
			// Every row: no template placeholder or row-condition marker survives compilation.
			const placeholder = /\{\{|\{[A-Z][A-Z_]+\}|\{[a-z_]+\} /u.exec(compiled.systemPrompt);
			if (placeholder) failures.push(`${row.name}: unresolved ${placeholder[0]}`);
			if (row.sections) {
				const ids = compiled.sections.map((section) => section.id).join(",");
				if (ids !== row.sections.join(",")) failures.push(`${row.name}: sections ${ids}`);
			}
		}
		deepStrictEqual(failures, []);
	});
});

describe("reload prompts", () => {
	const fragment = (id: string, body: string) => `---\nid: ${id}\nversion: 1\ndescription: Test.\n---\n${body}\n`;

	test("/reload prompts reports a modified fragment by id and keeps the old table when one is broken", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-reload-prompts-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		mkdirSync(join(root, "identity"));
		writeFileSync(join(root, "identity", "main.md"), fragment("identity.main", "One."));
		const bus = createTelemetryHub();
		let requested = 0;
		bus.subscribe("prompts.reload_requested", () => {
			requested += 1;
		});
		const reloads = createReloadClasses({
			config: undefined,
			bus,
			cwd: () => root,
			hub: () => undefined,
			reloadHub: () => {
				throw new Error("unused");
			},
			extensions: () => [],
			fragmentsRoot: root,
		});
		const operators = async () => ({ status: "ok", message: "", failures: [], nextSession: [] });

		writeFileSync(join(root, "identity", "main.md"), fragment("identity.main", "Two."));
		const changed = await reloads.run("prompts", operators);
		strictEqual(changed.failed, false);
		match(changed.text, /modified: 1 \(identity\.main\)/u);
		match(changed.text, /safety rule packs/u);
		strictEqual(requested, 1);

		writeFileSync(join(root, "identity", "broken.md"), "no frontmatter\n");
		const broken = await reloads.run("prompts", operators);
		strictEqual(broken.failed, true);
		ok(broken.text.includes("previous table kept"));
		match(broken.text, /broken\.md/u);
		strictEqual(requested, 1);
	});

	test("/reload prompts reports a failed recipe rediscovery instead of failed: none", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-reload-recipes-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		mkdirSync(join(root, "identity"));
		writeFileSync(join(root, "identity", "main.md"), fragment("identity.main", "One."));
		const bus = createTelemetryHub();
		bus.subscribe("prompts.reload_requested", (payload) => {
			(payload as { failures?: string[] }).failures?.push("agent id collides with plugin recipe x");
		});
		const reloads = createReloadClasses({
			config: undefined,
			bus,
			cwd: () => root,
			hub: () => undefined,
			reloadHub: () => {
				throw new Error("unused");
			},
			extensions: () => [],
			fragmentsRoot: root,
		});
		const result = await reloads.run("prompts", async () => ({
			status: "ok",
			message: "",
			failures: [],
			nextSession: [],
		}));
		strictEqual(result.failed, true);
		match(result.text, /Agent recipes .*collides with plugin recipe x/u);
		ok(!result.text.includes("failed: none"));
		ok(!result.text.includes("recipes: rediscovered"));
	});

	test("/reload prompts lists a malformed project rule once and clears errors after repair", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-reload-project-rules-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const fragmentsRoot = join(root, "fragments");
		const workspaceRoot = join(root, "workspace");
		mkdirSync(join(fragmentsRoot, "identity"), { recursive: true });
		writeFileSync(join(fragmentsRoot, "identity", "main.md"), fragment("identity.main", "One."));
		const rulesDir = join(workspaceRoot, ".pancode", "rules");
		mkdirSync(rulesDir, { recursive: true });
		const rulePath = join(rulesDir, "broken-rule.md");
		// Two invalid frontmatter fields in one file must still yield one diagnostic entry for that rule.
		writeFileSync(rulePath, "---\npaths: not-an-array\nenabled: yes\n---\nRule body.\n");

		const reloads = createReloadClasses({
			config: undefined,
			bus: createTelemetryHub(),
			cwd: () => workspaceRoot,
			hub: () => undefined,
			reloadHub: () => {
				throw new Error("unused");
			},
			extensions: () => [],
			fragmentsRoot,
		});
		const operators = async () => ({ status: "ok", message: "", failures: [], nextSession: [] });

		const malformed = await reloads.run("prompts", operators);
		strictEqual(malformed.failed, true);
		ok(!malformed.text.includes("failed: none"));
		const ruleLines = malformed.text.split("\n").filter((line) => line.includes("Project rules"));
		strictEqual(ruleLines.length, 1, malformed.text);
		const ruleLine = ruleLines[0] ?? "";
		match(ruleLine, /broken-rule\.md/u);
		match(ruleLine, /frontmatter paths must be a non-empty string array/u);
		match(ruleLine, /frontmatter enabled must be a boolean/u);
		strictEqual(malformed.text.match(/broken-rule\.md/gu)?.length ?? 0, 1, malformed.text);

		writeFileSync(rulePath, "---\npaths:\n  - src/**\nenabled: true\n---\nRule body.\n");
		const repaired = await reloads.run("prompts", operators);
		strictEqual(repaired.failed, false);
		match(repaired.text, /failed: none/u);
		ok(!repaired.text.includes("broken-rule.md"), repaired.text);
		ok(!repaired.text.includes("Project rules"), repaired.text);
	});

	test("/reload hub does not claim every agent recipe reloaded", async () => {
		const bus = createTelemetryHub();
		const reloads = createReloadClasses({
			config: undefined,
			bus,
			cwd: () => process.cwd(),
			hub: () => undefined,
			reloadHub: () => ({ generation: 2, packages: [] }) as never,
			extensions: () => [],
			fragmentsRoot: process.cwd(),
		});
		const report = await reloads.run("hub", async () => ({
			status: "ok",
			message: "",
			failures: [],
			nextSession: [],
		}));
		match(report.text, /agent recipes only from changed packages/u);
		ok(!/prompts, agents and playbooks reload here/u.test(report.text));
	});

	test("/reload settings recovers after a prior config.reload_failed event", async (t) => {
		const root = mkdtempSync(join(tmpdir(), "pancode-reload-settings-"));
		t.after(() => rmSync(root, { recursive: true, force: true }));
		const bus = createTelemetryHub();
		const settings = { chat: {}, safety: {} } as never;
		let shouldFail = true;
		const reloads = createReloadClasses({
			config: {
				get: () => settings,
				reload: () => {
					if (shouldFail)
						bus.emit("config.reload_failed", {
							message: "bad namespace key",
							headline: "bad namespace key",
							file: "settings.json",
							keys: ["bad"],
						});
				},
			} as never,
			bus,
			cwd: () => root,
			hub: () => undefined,
			reloadHub: () => {
				throw new Error("unused");
			},
			extensions: () => [],
			fragmentsRoot: root,
		});
		const operators = async () => ({ status: "ok", message: "", failures: [], nextSession: [] });

		const first = await reloads.run("settings", operators);
		strictEqual(first.failed, true);
		match(first.text, /bad namespace key/u);

		shouldFail = false;
		const recovered = await reloads.run("settings", operators);
		strictEqual(recovered.failed, false);
		match(recovered.text, /failed: none/u);
	});

	test("deferred /reload mcp reports thrown errors and drops a superseded deferred notice", async () => {
		const bus = createTelemetryHub();
		const notices: Array<{ target: string; text: string; failed: boolean }> = [];
		bus.subscribe("reload.applied", (payload) => {
			notices.push(payload);
		});
		let idle = false;
		let releaseFirst!: () => void;
		let calls = 0;
		const empty = { added: [], removed: [], changed: [], unchanged: [], needsTrust: [], diagnostics: [] };
		const reloads = createReloadClasses({
			config: undefined,
			bus,
			cwd: () => process.cwd(),
			hub: () => undefined,
			reloadHub: () => {
				throw new Error("unused");
			},
			extensions: () => [],
			fragmentsRoot: process.cwd(),
			mcp: {
				idle: () => idle,
				source: () => ({
					reloadDeclarations: async () => {
						calls += 1;
						if (calls === 1) {
							await new Promise<void>((resolve) => {
								releaseFirst = resolve;
							});
							return empty;
						}
						if (calls === 2) return empty;
						throw new Error("boom");
					},
				}),
			},
		});
		const operators = async () => ({ status: "ok", message: "", failures: [], nextSession: [] });

		// Defer, wake up in flight, then supersede with an immediate reload.
		const deferred = await reloads.run("mcp", operators);
		match(deferred.text, /deferred:/u);
		idle = true;
		bus.emit("turn.settled", { stopReason: "stop", terminal: true, retries: 0, bareFinishRefusals: 0 } as never);
		await new Promise((resolve) => setImmediate(resolve));
		const immediate = await reloads.run("mcp", operators);
		strictEqual(immediate.failed, false);
		releaseFirst();
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(notices.length, 0);

		// Deferred throw reports failure notice instead of vanishing.
		idle = false;
		await reloads.run("mcp", operators);
		idle = true;
		bus.emit("turn.settled", { stopReason: "stop", terminal: true, retries: 0, bareFinishRefusals: 0 } as never);
		await new Promise((resolve) => setImmediate(resolve));
		strictEqual(notices.length, 1);
		strictEqual(notices[0]?.failed, true);
		match(notices[0]?.text ?? "", /boom/u);
	});

	test("session extension hosting cancels deferred reload on reload() and disposes cleanly when start resolves after dispose", async () => {
		const bus = createTelemetryHub();
		const notices: string[] = [];
		bus.subscribe("reload.applied", (payload) => {
			notices.push(payload.text);
		});
		let idle = false;
		let disposedHosts = 0;
		let releaseStart!: () => void;
		const hosting = createSessionExtensionHosting({
			bus,
			idle: () => idle,
			commit: () => ({ status: "committed", generation: 1, hooks: 0 }) as never,
			report: () => undefined,
			start: async () => {
				await new Promise<void>((resolve) => {
					releaseStart = resolve;
				});
				return {
					ready: Promise.resolve({ status: "committed", message: "ok", degraded: 0 }),
					restart: async () => ({ status: "committed", message: "ok", degraded: 0 }),
					operator: { entries: () => [] },
					dispose: async () => {
						disposedHosts += 1;
					},
				} as never;
			},
		});

		// reload() cancels a pending deferral so turn.settled does not fire a second reload.
		const step = await hosting.reloadStep();
		strictEqual(step.status, "deferred");
		hosting.reload();
		await new Promise((resolve) => setImmediate(resolve));
		idle = true;
		bus.emit("turn.settled", { stopReason: "stop", terminal: true, retries: 0, bareFinishRefusals: 0 } as never);
		const disposing = hosting.dispose();
		releaseStart();
		await disposing;
		strictEqual(disposedHosts, 1);
		strictEqual(notices.length, 0);
	});

	test("subscribeAcpNotices re-announces commands on deferred MCP reload and flushes session notices without dedupe", () => {
		const bus = createTelemetryHub();
		const sent: Array<{ sessionId: string; key: string; text: string }> = [];
		let announcements = 0;
		let bound: string | null = null;
		const relay = createAcpRuntimeNoticeRelay((sessionId, notice) =>
			sent.push({ sessionId, key: notice.key, text: notice.text }),
		);
		const stop = subscribeAcpNotices(
			bus,
			relay,
			() => bound,
			() => {
				announcements += 1;
			},
		);
		try {
			bus.emit("reload.applied", { target: "mcp", text: "first", failed: false });
			relay.flush("s1");
			bus.emit("reload.applied", { target: "mcp", text: "second", failed: false });
			relay.flush("s1");
			strictEqual(sent.length, 2);
			bound = "s1";
			bus.emit("reload.applied", { target: "mcp", text: "third", failed: false });
			strictEqual(announcements, 1);
		} finally {
			stop();
		}
	});
});

describe("prompt cache correctness", () => {
	function identityInput(): MainPromptCacheIdentityInput {
		return {
			connectionId: "local",
			runtimeId: "llama.cpp",
			wireModelId: "stable-model",
			autonomy: "default",
			sessionId: "session-1",
			cwd: "/workspace",
			workingContextPaths: ["src/b.ts", "src/a.ts"],
			contextWindowSource: "loaded",
			promptInputEpoch: "1:1",
			sessionInputs: {
				provider: "local",
				model: "stable-model",
				contextWindow: 32_768,
				providerSupportsTools: true,
				thinkingGuidance: "Use the runtime envelope.",
				toolNames: ["read"],
				coordinatorCapabilities: ["read"],
				memorySection: "# Memory\n\n- stable",
			},
			attachedToolSchemas: [
				{
					name: "read",
					description: "Read one file.",
					parameters: { type: "object", properties: { path: { type: "string" } } },
				},
			],
		};
	}

	function compiledPrompt(systemPrompt: string): CompiledSessionPrompt {
		return {
			systemPrompt,
			systemPromptHash: sha256Hex(systemPrompt),
			tokenEstimate: 1,
			sections: [{ id: "test", tokenEstimate: 1 }],
			fragmentManifest: [],
		};
	}

	describe("main compiled-prompt cache identity", () => {
		it("is deterministic and changes for every live byte-affecting input class", () => {
			const base = identityInput();
			const baseSchema = base.attachedToolSchemas[0];
			if (!baseSchema) throw new Error("test fixture requires one attached tool schema");
			const baseKey = mainPromptCacheIdentity(base);
			strictEqual(
				baseKey,
				mainPromptCacheIdentity({ ...identityInput(), workingContextPaths: ["src/a.ts", "src/b.ts"] }),
				"working-context set order must not churn the cache",
			);

			const variants: Array<[string, MainPromptCacheIdentityInput]> = [
				[
					"turn constraints",
					{
						...identityInput(),
						sessionInputs: { ...identityInput().sessionInputs, turnConstraints: { mode: "answer", allowedTools: [] } },
					},
				],
				[
					"ready skill inventory",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, readySkillCount: 0 } },
				],
				["prompt input epoch", { ...identityInput(), promptInputEpoch: "2:1" }],
				["connection", { ...identityInput(), connectionId: "remote" }],
				["runtime", { ...identityInput(), runtimeId: "ollama" }],
				["wire model", { ...identityInput(), wireModelId: "changed-model" }],
				["autonomy", { ...identityInput(), autonomy: "yolo" }],
				["session", { ...identityInput(), sessionId: "session-2" }],
				["cwd", { ...identityInput(), cwd: "/other-workspace" }],
				["working-context membership", { ...identityInput(), workingContextPaths: ["src/a.ts"] }],
				[
					"context window",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, contextWindow: 16_384 } },
				],
				["context source", { ...identityInput(), contextWindowSource: "probe" }],
				[
					"tool support",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, providerSupportsTools: false } },
				],
				[
					"thinking guidance",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, thinkingGuidance: "Changed." } },
				],
				[
					"tool names",
					{ ...identityInput(), sessionInputs: { ...identityInput().sessionInputs, toolNames: ["read", "grep"] } },
				],
				[
					"memory",
					{
						...identityInput(),
						sessionInputs: { ...identityInput().sessionInputs, memorySection: "# Memory\n\n- changed" },
					},
				],
				[
					"schema name",
					{
						...identityInput(),
						attachedToolSchemas: [{ ...baseSchema, name: "read_file" }],
					},
				],
				[
					"schema description",
					{
						...identityInput(),
						attachedToolSchemas: [{ ...baseSchema, description: "Changed." }],
					},
				],
				[
					"schema parameters",
					{
						...identityInput(),
						attachedToolSchemas: [{ ...baseSchema, parameters: { type: "object", properties: {} } }],
					},
				],
				[
					"nested schema property order",
					{
						...identityInput(),
						attachedToolSchemas: [
							{
								...baseSchema,
								parameters: {
									type: "object",
									properties: { offset: { type: "number" }, path: { type: "string" } },
								},
							},
						],
					},
				],
				[
					"schema required order",
					{
						...identityInput(),
						attachedToolSchemas: [
							{
								...baseSchema,
								parameters: {
									type: "object",
									properties: { path: { type: "string" }, offset: { type: "number" } },
									required: ["offset", "path"],
								},
							},
						],
					},
				],
			];
			for (const [label, variant] of variants) {
				notStrictEqual(mainPromptCacheIdentity(variant), baseKey, `${label} must invalidate reuse`);
			}
		});

		it("preserves exact provider ordering for schema objects and tool arrays", () => {
			const schemaA = {
				name: "read",
				description: "Read one file.",
				parameters: {
					type: "object",
					properties: { path: { type: "string" }, offset: { type: "number" } },
					required: ["path", "offset"],
				},
			};
			const schemaB = {
				name: "grep",
				description: "Search files.",
				parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
			};
			const reorderedProperties = {
				...schemaA,
				parameters: {
					type: "object",
					properties: { offset: { type: "number" }, path: { type: "string" } },
					required: ["path", "offset"],
				},
			};
			const reorderedRequired = {
				...schemaA,
				parameters: { ...schemaA.parameters, required: ["offset", "path"] },
			};
			const base = identityInput();
			const key = mainPromptCacheIdentity({ ...base, attachedToolSchemas: [schemaA, schemaB] });

			strictEqual(attachedToolSchemaBytes([schemaA, schemaB]), JSON.stringify([schemaA, schemaB]));
			notStrictEqual(
				mainPromptCacheIdentity({ ...base, attachedToolSchemas: [reorderedProperties, schemaB] }),
				key,
				"nested property insertion order must invalidate reuse",
			);
			notStrictEqual(
				mainPromptCacheIdentity({ ...base, attachedToolSchemas: [reorderedRequired, schemaB] }),
				key,
				"required array order must invalidate reuse",
			);
			notStrictEqual(
				mainPromptCacheIdentity({ ...base, attachedToolSchemas: [schemaB, schemaA] }),
				key,
				"attached tool array order must invalidate reuse",
			);
			notStrictEqual(toolSignatureFromState([schemaA, schemaB]), toolSignatureFromState([reorderedProperties, schemaB]));
			notStrictEqual(toolSignatureFromState([schemaA, schemaB]), toolSignatureFromState([reorderedRequired, schemaB]));
			notStrictEqual(toolSignatureFromState([schemaA, schemaB]), toolSignatureFromState([schemaB, schemaA]));
			notStrictEqual(toolSignatureFromState([schemaA]), toolSignatureFromState([{ ...schemaA, name: "read_file" }]));
			notStrictEqual(toolSignatureFromState([schemaA]), toolSignatureFromState([{ ...schemaA, description: "Changed." }]));
		});

		it("fails closed when attached schemas cannot be serialized", () => {
			const circular: Record<string, unknown> = { type: "object" };
			circular.self = circular;
			throws(
				() => attachedToolSchemaBytes([{ name: "circular", description: "Invalid.", parameters: circular }]),
				/attached tool schemas are not JSON-serializable/u,
			);
			throws(
				() =>
					mainPromptCacheIdentity({
						...identityInput(),
						attachedToolSchemas: [{ name: "bigint", description: "Invalid.", parameters: { value: 1n } }],
					}),
				/attached tool schemas are not JSON-serializable/u,
			);
		});

		it("resolves runtime inputs and exact attached schemas before deciding reuse", async () => {
			let compileCalls = 0;
			let memorySection = "# Memory\n\n- first";
			let readySkillCount = 1;
			const prompts: PromptsContract = {
				inputEpoch: () => "1:1",
				async compileSessionPrompt(input) {
					compileCalls += 1;
					return compiledPrompt(canonicalJson(input.sessionInputs));
				},
				async compileWorkerPrompt() {
					throw new Error("not used");
				},
			};
			const state = createTurnState("off");
			const runtime = {
				connectionId: "local",
				runtimeId: "llama.cpp",
				wireModelId: "stable-model",
				runtimeResolution: {
					capabilityDecisions: { tools: true },
					contextWindowDetails: { effectiveContextWindow: 32_768, contextWindowSource: "loaded" },
				},
				agent: {
					state: {
						systemPrompt: "",
						thinkingLevel: "off",
						messages: [],
						model: { pancode: { quirks: { thinking: { guidance: "Use the runtime envelope." } } } },
						tools: [
							{
								name: "read",
								description: "Read one file.",
								parameters: Type.Object({ path: Type.String() }),
							},
						] as unknown[],
					},
				},
			};
			const agentRuntime = runtime as unknown as AgentRuntime;
			const context = createTurnContext({
				state,
				getSettings: () =>
					({ safety: { autonomy: "default" }, context: { semantic: { enabled: false } }, chat: {} }) as never,
				providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
				prompts,
				toolRegistry: { get: () => undefined, listAll: () => [] } as unknown as ToolRegistry,
				middleware: {} as TurnMiddleware,
				getMemorySection: () => memorySection,
				getReadySkillCount: () => readySkillCount,
				emitNotice: () => {},
			});

			await context.ensureSessionPrompt(agentRuntime);
			await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 1, "identical resolved inputs must reuse the compile");

			runtime.agent.state.tools = [
				{ name: "read", description: "Changed description.", parameters: Type.Object({ path: Type.String() }) },
			];
			await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 2, "attached schema descriptions must invalidate reuse");

			runtime.agent.state.tools = [
				{
					name: "read",
					description: "Changed description.",
					parameters: Type.Object({ path: Type.String(), offset: Type.Optional(Type.Number()) }),
				},
			];
			await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 3, "attached schema parameters must invalidate reuse");

			runtime.runtimeResolution.contextWindowDetails = {
				effectiveContextWindow: 16_384,
				contextWindowSource: "probe",
			} as never;
			await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 4, "resolved context-window inputs must invalidate reuse");

			memorySection = "# Memory\n\n- second";
			const frozenPrompt = await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 4, "memory changes must preserve the session's frozen compile");
			strictEqual(JSON.parse(frozenPrompt?.systemPrompt ?? "").memorySection, "# Memory\n\n- first");

			readySkillCount = 0;
			const refreshedPrompt = await context.ensureSessionPrompt(agentRuntime);
			strictEqual(
				compileCalls,
				6,
				"changed inventory makes the prompt cold, so a second compile incorporates live memory",
			);
			strictEqual(JSON.parse(refreshedPrompt?.systemPrompt ?? "").memorySection, memorySection);
			state.currentTurnConstraints = { mode: "answer", allowedTools: ["read"] };
			const scopedPrompt = await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 6, "turn scope must preserve the session's standing compile");
			const renderedInputs = JSON.parse(scopedPrompt?.systemPrompt ?? "");
			strictEqual(renderedInputs.readySkillCount, 0);
			strictEqual(renderedInputs.turnConstraints, undefined);
			await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 6, "unchanged scope must preserve the compiled result");

			strictEqual(attachedToolSchemasFromState(runtime.agent.state.tools)[0]?.description, "Changed description.");
			context.dispose();
		});

		it("recompiles on prompt-input epoch changes and reports only byte changes as cold", async () => {
			let compileCalls = 0;
			let epoch = "1:1";
			let promptBody = "# stable prompt";
			const promptEntries: Array<{ customType?: string }> = [];
			const prompts: PromptsContract = {
				inputEpoch: () => epoch,
				async compileSessionPrompt() {
					compileCalls += 1;
					return compiledPrompt(promptBody);
				},
				async compileWorkerPrompt() {
					throw new Error("not used");
				},
			};
			const state = createTurnState("off");
			const runtime = {
				connectionId: "local",
				runtimeId: "llama.cpp",
				wireModelId: "stable-model",
				runtimeResolution: {
					capabilityDecisions: { tools: true },
					contextWindowDetails: { effectiveContextWindow: 32_768, contextWindowSource: "loaded" },
				},
				agent: createEngineAgent({
					initialState: {
						systemPrompt: "",
						thinkingLevel: "off",
						messages: [],
						tools: [],
					},
				}).agent,
			};
			const transcriptNotices: string[] = [];
			const cacheNotices: string[][] = [];
			const context = createTurnContext({
				state,
				getSettings: () =>
					({ safety: { autonomy: "default" }, context: { semantic: { enabled: false } }, chat: {} }) as never,
				providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
				prompts,
				session: {
					current: () => ({
						id: "prompt-epoch-session",
						cwd: "/workspace",
						cwdHash: "prompt-epoch",
						createdAt: "2026-09-01T00:00:00.000Z",
						endedAt: null,
						model: "stable-model",
						connection: "local",
						pancodeVersion: "0.4.2",
						piMonoVersion: "0.84.0",
						platform: "test",
						nodeVersion: process.version,
					}),
					appendEntry: (entry: { customType?: string }) => {
						promptEntries.push(entry);
						return entry;
					},
				} as never,
				middleware: {} as TurnMiddleware,
				emitNotice: (text: string) => transcriptNotices.push(text),
				emitCacheNotice: (reasons) => cacheNotices.push([...reasons]),
			});
			const agentRuntime = runtime as unknown as AgentRuntime;

			await context.ensureSessionPrompt(agentRuntime);
			context.logPromptCompileIfPending();
			await context.ensureSessionPrompt(agentRuntime);
			strictEqual(compileCalls, 1, "unchanged epoch must reuse the compile");

			epoch = "2:1";
			await context.ensureSessionPrompt(agentRuntime);
			context.logPromptCompileIfPending();
			strictEqual(compileCalls, 2, "an epoch change must re-enter the compiler");
			strictEqual(promptEntries.length, 1, "byte-identical output must not log another prompt compile");
			context.consumeExpectedColdReasons("llama.cpp");
			const stablePayload = context.promptCachePayloadForAssistant({ input: 1 } as never) as {
				expectedColdReasons?: string[];
			};
			strictEqual(stablePayload.expectedColdReasons, undefined, "byte-identical output must not report a cold prefix");

			epoch = "3:1";
			promptBody = "# changed prompt";
			await context.ensureSessionPrompt(agentRuntime);
			context.logPromptCompileIfPending();
			strictEqual(compileCalls, 3);
			strictEqual(promptEntries.length, 2, "changed prompt bytes must append promptRecompiled telemetry");
			strictEqual(promptEntries[1]?.customType, "promptRecompiled");
			context.consumeExpectedColdReasons("llama.cpp");
			const changedPayload = context.promptCachePayloadForAssistant({ input: 1 } as never) as {
				expectedColdReasons?: string[];
			};
			deepStrictEqual(changedPayload.expectedColdReasons, ["prompt_recompiled"]);
			// Expected-cold telemetry goes to the footer's notice slot with its reasons,
			// never to the transcript.
			deepStrictEqual(cacheNotices, [["prompt_recompiled"]]);
			deepStrictEqual(transcriptNotices, []);

			// M-21: a compile superseded before it was recorded (a resume prices its budget before the turn restores its
			// thinking level) is not the prompt the next one follows: back to the recorded bytes is no recompile.
			epoch = "4:1";
			promptBody = "# unsent interim prompt";
			await context.ensureSessionPrompt(agentRuntime);
			epoch = "5:1";
			promptBody = "# changed prompt";
			await context.ensureSessionPrompt(agentRuntime);
			context.logPromptCompileIfPending();
			const settled = promptEntries.at(-1) as { data?: { previousHash?: string | null; hash?: string } } | undefined;
			strictEqual(
				settled?.data?.previousHash,
				sha256Hex("# changed prompt"),
				"provenance chains from the recorded prompt",
			);
			context.consumeExpectedColdReasons("llama.cpp");
			const returnedPayload = context.promptCachePayloadForAssistant({ input: 1 } as never) as {
				expectedColdReasons?: string[];
			};
			strictEqual(returnedPayload.expectedColdReasons, undefined, "the recorded bytes sent again are not cold");
			context.dispose();
		});
	});

	function ledgerEntry(seq: number, role: string, payload: unknown): SessionEntry {
		return {
			kind: "message",
			role,
			turnId: `t${seq}`,
			parentTurnId: seq === 0 ? null : `t${seq - 1}`,
			timestamp: `2026-09-02T00:00:${String(seq).padStart(2, "0")}.000Z`,
			payload,
		} as SessionEntry;
	}

	function toolCall(id: string, path: string): unknown {
		return { type: "toolCall", id, name: "read", arguments: { path } };
	}

	function toolResult(id: string, text: string): unknown {
		return { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false };
	}

	function toolCallIds(messages: ReadonlyArray<unknown>): string[] {
		return messages.flatMap((message) => {
			const record = message as { role?: string; toolCallId?: string };
			return record.role === "toolResult" && typeof record.toolCallId === "string" ? [record.toolCallId] : [];
		});
	}

	describe("session replay prefix stability", () => {
		it("replays a parallel batch's tool results in call order, not ledger completion order", () => {
			// The ledger appends a result when its tool finishes; the live loop sent
			// the batch in the assistant's call order. A resume that followed the
			// ledger swapped two messages and the provider prefix cache missed from
			// there for the rest of the session.
			const entries: SessionEntry[] = [
				ledgerEntry(0, "user", { role: "user", content: [{ type: "text", text: "read both" }] }),
				ledgerEntry(1, "assistant", {
					role: "assistant",
					content: [toolCall("call-a", "a.ts"), toolCall("call-b", "b.ts"), toolCall("call-c", "c.ts")],
					stopReason: "toolUse",
				}),
				ledgerEntry(2, "tool_result", toolResult("call-c", "c body")),
				ledgerEntry(3, "tool_result", toolResult("call-a", "a body")),
				ledgerEntry(4, "tool_result", toolResult("call-b", "b body")),
				ledgerEntry(5, "assistant", { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" }),
			];
			const messages = buildReplayAgentMessagesFromTurns(entries);
			deepStrictEqual(
				messages.map((message) => message.role),
				["user", "assistant", "toolResult", "toolResult", "toolResult", "assistant"],
			);
			deepStrictEqual(toolCallIds(messages), ["call-a", "call-b", "call-c"]);
			// Finding 5: a result the batch never issued has no provider call to pair
			// with. Drop it while preserving each batch's known result order.
			const orphaned: SessionEntry[] = [
				entries[0] as SessionEntry,
				entries[1] as SessionEntry,
				ledgerEntry(2, "tool_result", toolResult("call-x", "stray")),
				ledgerEntry(3, "tool_result", toolResult("call-b", "b body")),
				ledgerEntry(4, "tool_result", toolResult("call-a", "a body")),
				ledgerEntry(5, "tool_result", toolResult("call-c", "c body")),
				ledgerEntry(6, "user", { role: "user", content: [{ type: "text", text: "next" }] }),
				ledgerEntry(7, "assistant", { role: "assistant", content: [toolCall("call-d", "d.ts")], stopReason: "toolUse" }),
				ledgerEntry(8, "tool_result", toolResult("call-d", "d body")),
			];
			deepStrictEqual(toolCallIds(buildReplayAgentMessagesFromTurns(orphaned)), ["call-a", "call-b", "call-c", "call-d"]);
		});
	});

	it("a changed tool choice is a cold reason for the request that sends it, a #426 retry compares past the rejection, and a server's cache_n is its read (#434)", () => {
		const state = createTurnState("off");
		const runtime = { connectionId: "cloud", runtimeId: "fixture", wireModelId: "chat" } as unknown as AgentRuntime;
		state.runtime = runtime;
		state.streaming = true;
		const notices: string[][] = [];
		const context = createTurnContext({
			state,
			getSettings: () =>
				({ safety: { autonomy: "default" }, context: { semantic: { enabled: false } }, chat: {} }) as never,
			providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
			prompts: {} as PromptsContract,
			middleware: {} as TurnMiddleware,
			emitNotice: () => {},
			emitCacheNotice: (reasons) => notices.push([...reasons]),
		});
		const send = (toolChoice: unknown, afterRejection = false) => {
			context.noteCacheRequestToolChoice(JSON.stringify(toolChoice), afterRejection);
			return context.takeCallColdReasons?.() ?? [];
		};
		deepStrictEqual(send("auto"), []);
		deepStrictEqual(send("auto"), []);
		deepStrictEqual(send({ type: "function", name: "read" }), ["tool_choice_change"]);
		// The provider rejected the forced request, so the retry's "auto" matches the request before it.
		deepStrictEqual(send("auto", true), []);
		deepStrictEqual(send("auto"), []);
		// Another wire model shares no cache with the previous request; model_changed names that, not the tool choice.
		state.runtime = { ...runtime, wireModelId: "other" } as AgentRuntime;
		deepStrictEqual(send("none"), []);
		deepStrictEqual(notices, [["tool_choice_change"]]);
		// The ledger observation judges a server whose usage omits cache reads by its own cache_n, as the journal does,
		// so doctor and /usage count the same breaks (#434).
		state.runtime = null;
		const observation = (
			context.promptCachePayloadForAssistant(
				{ input: 10_000, output: 5, cacheRead: 0, cacheWrite: 0, cacheReadField: "omitted" } as never,
				{
					promptTokens: 10_000,
					cachedTokens: 6_000,
					predictedTokens: 5,
					promptMs: 120,
					predictedMs: 40,
					source: "llamacpp-timings",
				},
			) as { observation: { cacheReadTokens: number | null; inclusiveInputTokens: number } }
		).observation;
		deepStrictEqual([observation.cacheReadTokens, observation.inclusiveInputTokens], [6_000, 10_000]);
		context.dispose();
	});

	it("a step checkpoint is a cold reason only once its entry was appended", () => {
		const state = createTurnState("off");
		state.runtime = { connectionId: "cloud", runtimeId: "fixture", wireModelId: "chat" } as unknown as AgentRuntime;
		state.streaming = true;
		const bus = createTelemetryHub();
		const context = createTurnContext({
			state,
			bus,
			getSettings: () =>
				({ safety: { autonomy: "default" }, context: { semantic: { enabled: false } }, chat: {} }) as never,
			providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
			prompts: {} as PromptsContract,
			middleware: {} as TurnMiddleware,
			emitNotice: () => {},
			emitCacheNotice: () => {},
		});
		bus.emit("compaction.started", { trigger: "step", at: Date.now() });
		bus.emit("compaction.ended", { trigger: "step", at: Date.now(), outcome: "failed" });
		deepStrictEqual(context.takeCallColdReasons?.() ?? [], [], "a failed append committed nothing");
		bus.emit("compaction.started", { trigger: "step", at: Date.now() });
		bus.emit("compaction.ended", { trigger: "step", at: Date.now(), outcome: "completed" });
		deepStrictEqual(context.takeCallColdReasons?.() ?? [], ["step_checkpoint"]);
		context.dispose();
	});

	describe("replay truncation keeps text well formed", () => {
		it("never cuts a surrogate pair in half", () => {
			const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;
			const text = `ab${"\u{1F600}".repeat(10)}`;
			for (let limit = 1; limit < text.length; limit += 1) {
				const replayed = truncateReplayText(text, limit);
				strictEqual(loneSurrogate.test(replayed), false, `replay limit ${limit}`);
				const omitted = Number(/(\d+) more characters/u.exec(replayed)?.[1]);
				strictEqual(replayed.indexOf("\n\n[...") + omitted, text.length, `replay count ${limit}`);
				strictEqual(loneSurrogate.test(stringifyPreview(text, limit + 3)), false, `preview limit ${limit}`);
			}
		});
	});

	it("a provider's newly dropped reasoning is one warning per loss and names the cache break it caused (R07, C124)", () => {
		const state = createTurnState("off");
		const context = createTurnContext({
			state,
			getSettings: () =>
				({ safety: { autonomy: "default" }, context: { semantic: { enabled: false } }, chat: {} }) as never,
			providers: { getRuntime: () => undefined } as unknown as ProvidersContract,
			prompts: {} as PromptsContract,
			middleware: {} as TurnMiddleware,
			emitNotice: () => {},
			emitCacheNotice: () => {},
		});
		const entries: SessionEntry[] = [];
		const notices: Array<[string, string | undefined]> = [];
		const persistence = createTurnPersistence({
			state,
			session: {
				append: (turn: TurnInput & { parentId?: string | null }) => {
					const turnId = `assistant-${entries.length}`;
					entries.push({
						kind: "message",
						role: "assistant",
						turnId,
						parentTurnId: turn.parentId ?? null,
						timestamp: new Date().toISOString(),
						payload: turn.payload,
					} as unknown as SessionEntry);
					return { id: turnId };
				},
			} as unknown as SessionContract,
			readSessionEntries: () => entries,
			getSettings: () => ({}) as never,
			middlewareToolChoice: {} as MiddlewareToolChoiceControl,
			consumePersistedEcho: () => false,
			removeQueuedMirrorEntry: () => undefined,
			promptCachePayloadForAssistant: (...args) => context.promptCachePayloadForAssistant(...args),
			emitNotice: (text, level) => notices.push([text, level]),
		});
		const removed = (...ids: string[]) => [
			{
				type: "openai_input_transformations",
				details: {
					transformations: ids.map((id) => ({ type: "reasoning", id, action: "removed", reason: "prefix_mismatch" })),
				},
			},
		];
		const reply = (input: number, cacheRead: number, diagnostics?: unknown) =>
			persistence.appendAssistantTurn({
				role: "assistant",
				content: [{ type: "text", text: "ok" }],
				stopReason: "stop",
				timestamp: Date.now(),
				usage: { input, output: 5, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead + 5 },
				...(diagnostics === undefined ? {} : { diagnostics }),
			} as unknown as AgentMessage);
		const observation = () =>
			(
				(entries.at(-1) as { payload?: unknown } | undefined)?.payload as {
					promptCache: { observation: { cause: string; causeBasis: string } };
				}
			).promptCache.observation;

		reply(100, 9_000);
		reply(9_200, 0, removed("rs_1", "rs_2"));
		deepStrictEqual(notices, [
			[
				"OpenAI dropped 2 earlier reasoning items from this request (prefix_mismatch); the model answered without them.",
				"warning",
			],
		]);
		deepStrictEqual([observation().cause, observation().causeBasis], ["input_changed", "provider"]);
		// Every later request that replays those items reports them again; only a new loss is news.
		reply(100, 9_300, removed("rs_1", "rs_2"));
		strictEqual(notices.length, 1);
		reply(150, 9_400, removed("rs_1", "rs_2", "rs_3"));
		deepStrictEqual(notices.at(-1), [
			"OpenAI dropped 1 earlier reasoning item from this request (prefix_mismatch); the model answered without it.",
			"warning",
		]);
		context.dispose();
	});

	it("Anthropic's dropped thinking reads in its own noun, and turn-boundary reasoning is never a loss (C124)", () => {
		const thinking = (...paths: string[]) => [
			{
				type: "anthropic_input_transformations",
				details: {
					transformations: paths.map((path) => ({ type: "thinking_dropped", path, reason: "signature_invalid" })),
				},
			},
		];
		const one = newReasoningDrops(thinking("messages.1.content.0"), []);
		strictEqual(
			one && reasoningDropNotice(one),
			"Anthropic dropped 1 earlier thinking block from this request (signature_invalid); the model answered without it.",
		);
		strictEqual(newReasoningDrops(thinking("messages.1.content.0"), [thinking("messages.1.content.0")]), undefined);
		const both = newReasoningDrops(thinking("messages.1.content.0", "messages.3.content.0"), [
			thinking("messages.1.content.0"),
		]);
		strictEqual(both?.count, 1);
		const boundary = [
			{
				type: "openai_input_transformations",
				details: { transformations: [{ type: "reasoning", id: "rs_9", action: "removed", reason: "turn_boundary" }] },
			},
		];
		strictEqual(newReasoningDrops(boundary, []), undefined);

		// A previously seen diagnostic of one provider kind must not mask a fresh drop of another kind.
		const openaiPrior = [
			{
				type: "openai_input_transformations",
				details: { transformations: [{ type: "reasoning", id: "rs_1", action: "removed", reason: "prefix_mismatch" }] },
			},
		];
		const mixed = [...openaiPrior, ...thinking("messages.2.content.0")];
		const mixedDrop = newReasoningDrops(mixed, [openaiPrior]);
		strictEqual(
			mixedDrop && reasoningDropNotice(mixedDrop),
			"Anthropic dropped 1 earlier thinking block from this request (signature_invalid); the model answered without it.",
		);
	});
});

describe("prompt tier inputs", () => {
	/**
	 * Compile inputs captured off live sessions for the attended, headless, ACP and worker tiers. A worker persona
	 * is read from its shipped recipe; the fixture keeps only the bound-skill block dispatch appends.
	 */
	const dir = fileURLToPath(new URL("../fixtures/prompt-tiers/", import.meta.url));

	type Tier = { kind: "session"; inputs: CompileInputs } | { kind: "worker"; inputs: WorkerPromptInputs };
	type PersonaFixture = Omit<NonNullable<WorkerPromptInputs["persona"]>, "body" | "contentHash"> & {
		boundSkillBlock?: string;
	};

	function loadTier(name: string): Tier {
		const tier = JSON.parse(readFileSync(join(dir, `${name}.inputs.json`), "utf8")) as
			| { kind: "session"; inputs: CompileInputs }
			| { kind: "worker"; inputs: Omit<WorkerPromptInputs, "persona"> & { persona: PersonaFixture } };
		if (tier.kind === "session") return tier;
		const { boundSkillBlock = "", ...persona } = tier.inputs.persona;
		const source = join(resolvePackageRoot(), persona.relPath.replace(/^\/pancode\//u, ""));
		const recipe = parseFrontmatter(readFileSync(source, "utf8"), source).body;
		const body = [recipe, boundSkillBlock].filter((part) => part.trim().length > 0).join("\n\n");
		const contentHash = createHash("sha256").update(body).digest("hex");
		return { kind: "worker", inputs: { ...tier.inputs, persona: { ...persona, body, contentHash } } };
	}

	describe("read-only worker authority line (D-C)", () => {
		const promise = /workspace edits and recognized commands run/;
		const worker = (name: string, extra: Partial<WorkerPromptInputs> = {}) => {
			const tier = loadTier(name);
			if (tier.kind !== "worker") throw new Error(`${name} is not a worker tier`);
			return compileWorker(loadFragments(), { ...tier.inputs, ...extra }).systemPrompt;
		};

		it("a read-only run is not promised workspace edits; any other worker's line is unchanged", () => {
			const readOnly = worker("worker-scout");
			ok(readOnly.includes("# Read-only run"));
			ok(!promise.test(readOnly), "a read-only run must not be told workspace edits run");
			match(
				readOnly,
				/workspace edits are not permitted in this run; read-only inspection runs; other commands require approval\./,
			);
			ok(promise.test(worker("worker-scout", { readOnly: false })));
			ok(promise.test(worker("worker-coder")));
			strictEqual(
				workerSafetyOneLiner("deny"),
				"workspace edits and recognized commands run; other commands require approval. Approval-required calls are denied immediately; they are not parked for an operator.",
			);
		});
	});

	describe("prompts.profile v2 (S-82)", () => {
		const session = (name: string, extra: Record<string, unknown> = {}) => {
			const tier = loadTier(name);
			if (tier.kind !== "session") throw new Error(`${name} is not a session tier`);
			const inputs = { ...tier.inputs, sessionInputs: { ...tier.inputs.sessionInputs, promptProfile: "v2", ...extra } };
			return compile(loadFragments(), inputs as CompileInputs);
		};

		// The prompt names the package root and the live PanCode home, which vary with the checkout and the test's
		// TMPDIR. Sizes are measured as if installed at fixed paths so the bounds check the prompt, not the host.
		const installedSize = (text: string) => {
			const dirs = resolvePancodeDirs();
			const paths: Array<[string, string]> = [
				[dirs.config, "/home/user/.config/pancode"],
				[dirs.state, "/home/user/.local/state/pancode"],
				[resolvePackageRoot(), "/usr/local/lib/node_modules/pancode"],
			];
			return paths.reduce((acc, [host, fixed]) => acc.split(host).join(fixed), text).length;
		};

		it("fits the D-02 size bounds on the reference fixture", () => {
			const attended = installedSize(session("attended-default").systemPrompt);
			const headless = installedSize(session("headless-default").systemPrompt);
			ok(attended <= 27_720, `attended ${attended}`);
			ok(headless <= 22_373, `headless ${headless}`);
		});

		// ACP is the attended surface without the TUI: no operator interviews unless the client offers them.
		const budgets = [
			["attended-default", PROMPT_BUDGET_CHARS.attended],
			["attended-yolo", PROMPT_BUDGET_CHARS.attended],
			["acp", PROMPT_BUDGET_CHARS.acp],
			["headless-default", PROMPT_BUDGET_CHARS.headless],
			["headless-yolo", PROMPT_BUDGET_CHARS.headlessYolo],
			["worker-coder", PROMPT_BUDGET_CHARS.worker],
			["worker-scout", PROMPT_BUDGET_CHARS.worker],
		] as const;
		const budgetCompile = (table: FragmentTable, name: string) => {
			const tier = loadTier(name === "acp" ? "attended-default" : name);
			if (tier.kind === "worker") return compileWorker(table, { ...tier.inputs, promptProfile: "v2" });
			const { operatorInterviews: _interviews, terminal: _terminal, ...sessionInputs } = tier.inputs.sessionInputs;
			return compile(table, {
				...tier.inputs,
				sessionInputs: { ...(name === "acp" ? sessionInputs : tier.inputs.sessionInputs), promptProfile: "v2" },
			});
		};
		const overBudget = (table: FragmentTable) =>
			budgets.flatMap(([name, budget]) => {
				const compiled = budgetCompile(table, name);
				const size = installedSize(compiled.systemPrompt);
				const breakdown = compiled.sections.map((section) => `${section.id}~${section.tokenEstimate}t`).join(", ");
				return size > budget ? [`${name} ${size} > ${budget}: ${breakdown}`] : [];
			});

		it("stays within PROMPT_BUDGET_CHARS per tier", () => {
			deepStrictEqual(overBudget(loadFragments()), []);
		});

		it("fails the session budgets when any rendered fragment grows by 1,000 characters", () => {
			const table = loadFragments();
			const sessionTiers = ["attended-default", "attended-yolo", "acp", "headless-default", "headless-yolo"];
			const rendered = new Set(
				sessionTiers.flatMap((name) =>
					budgetCompile(table, name).fragmentManifest.flatMap((entry) => (entry.dynamic ? [] : [entry.id])),
				),
			);
			let grown = 0;
			for (const id of rendered) {
				const fragment = table.byId.get(id);
				if (fragment === undefined) continue;
				const byId = new Map(table.byId).set(id, { ...fragment, body: `${fragment.body}\n${"x".repeat(1_000)}` });
				const bigger = { ...table, byId };
				const changed = sessionTiers.some(
					(name) => budgetCompile(bigger, name).systemPrompt !== budgetCompile(table, name).systemPrompt,
				);
				if (!changed) continue;
				grown++;
				ok(overBudget(bigger).length > 0, `${id} grew by 1,000 characters within every budget`);
			}
			ok(grown >= 5, `${grown} fragments checked`);
		});

		it("gives Mermaid drawing guidance only to a terminal session", () => {
			const mermaid = "a Mermaid fence draws as a diagram only when it fits the screen width";
			ok(session("attended-default", { terminal: true }).systemPrompt.includes(mermaid), "terminal");
			ok(!session("attended-default", { terminal: false }).systemPrompt.includes(mermaid), "ACP or GUI");
			ok(!session("headless-default").systemPrompt.includes(mermaid), "headless");
		});

		it("says when a profile change applies the way the classifier applies it", () => {
			const control = settingControl("prompts.profile");
			ok(control !== undefined);
			strictEqual(settingsChangeKind("prompts.profile"), "nextTurn");
			const text = controlInstructions(control);
			ok(text.includes("next turn") && !text.includes("next session"), text);
		});

		it("tells only a session with `job` in its map to wait through a job (S-89)", () => {
			const jobWait = "Once the job exists, end your turn";
			const bashWait = "cannot own a job, so there wait inside one bash call";
			for (const confinement of [{}, { yoloConfinement: "unconfined" }]) {
				const headless = session("headless-yolo", confinement).systemPrompt;
				ok(!headless.includes(jobWait) && !headless.includes("with a `job` through the gateway"), "headless");
				ok(headless.includes(bashWait), "headless keeps the bash wait");
				ok(session("attended-yolo", confinement).systemPrompt.includes(jobWait), "attended");
			}
		});

		it("compact profile drops map examples under a 48k window (S-87)", () => {
			const full = session("attended-default", { contextWindow: 200_000 }).systemPrompt;
			const compact = session("attended-default", { contextWindow: 32_768 }).systemPrompt;
			ok(compact.length < full.length, `${compact.length} < ${full.length}`);
			const start = compact.indexOf("## Capability map");
			const map = compact.slice(start, compact.indexOf("\n\n", start + 20));
			ok(map.length > 0 && !map.includes('args={"') && !map.includes("Example:"), map);
		});

		it("keeps the shell last and the check after the last edit", () => {
			const text = session("headless-default").systemPrompt;
			ok(text.includes("Run a shell command only when no listed tool fits."), "shell-last rule");
			ok(text.includes("After your last edit, run the"), "check after the last edit");
		});

		it("lays sections in the D-02 order and drops the v1 core fragments", () => {
			const compiled = session("attended-default");
			const ids = compiled.sections.map((section) => section.id);
			const order = ["identity", "operating-contract", "harness", "tool-contract", "safety", "operator"];
			deepStrictEqual(
				ids.filter((id) => order.includes(id)),
				order,
			);
			const manifest = compiled.fragmentManifest.map((fragment) => fragment.id);
			for (const gone of [
				"identity.pancode",
				"identity.pancode-attended",
				"identity.self-awareness-attended",
				"operating.contract",
				"operating.contract-attended",
				"operating.user-control",
				"operating.coordinator",
				"operating.discovered-skills",
			])
				ok(!manifest.includes(gone), gone);
			for (const name of ["attended-default", "attended-yolo", "headless-default", "headless-yolo"]) {
				const text = session(name).systemPrompt;
				for (const banned of ["If you want", "Offer setup", "## Ending a turn", "# Demo guidance"])
					ok(!text.includes(banned), `${name}: ${banned}`);
			}
		});

		it("renders each harness row only with its capability", () => {
			const base = session("attended-default").systemPrompt;
			const baseV1 = session("attended-default", { promptProfile: "v1" }).systemPrompt;
			ok(base.includes("- Finding code, never through the shell:"), "finding-code row");
			const rows: Record<string, string> = {
				job: "create a `job` that polls",
				decide: "record it with `decide`",
				tasks: "on the `tasks` board",
				code_nav: "`code_nav` for a symbol",
				grep: "`grep` tool for text",
				read: "`read` the region with `line_numbers: true` if",
			};
			for (const [tool, text] of Object.entries(rows)) {
				const tier = loadTier("attended-default");
				if (tier.kind !== "session") throw new Error("not a session tier");
				const surfaceWithout = {
					toolNames: (tier.inputs.sessionInputs.toolNames ?? []).filter((name) => name !== tool),
					coordinatorCapabilities: tier.inputs.sessionInputs.coordinatorCapabilities.filter((name) => name !== tool),
					...(tier.inputs.sessionInputs.capabilityMap
						? { capabilityMap: tier.inputs.sessionInputs.capabilityMap.filter((entry) => entry.tool !== tool) }
						: {}),
				};
				const without = session("attended-default", surfaceWithout).systemPrompt;
				ok(base.includes(text), `${tool} row missing`);
				ok(!without.includes(text), `${tool} row survives without ${tool}`);
				if (tool === "tasks" || tool === "code_nav") {
					const withoutV1 = session("attended-default", { ...surfaceWithout, promptProfile: "v1" }).systemPrompt;
					ok(baseV1.includes(text), `v1 ${tool} row missing`);
					ok(!withoutV1.includes(text), `v1 ${tool} row survives without ${tool}`);
				}
			}
		});
	});

	describe("full-window runtime notes of the v1 profile on the pinned model", () => {
		const heading = "## Working with this window";
		const orient = "Before the first edit in a tree you have not read, find the code and what depends on it.";
		const split = "Parts are independent only when none needs another's result";
		const session = (name: string, extra: Record<string, unknown> = {}) => {
			const tier = loadTier(name);
			if (tier.kind !== "session") throw new Error(`${name} is not a session tier`);
			const sessionInputs: Record<string, unknown> = { ...tier.inputs.sessionInputs, model: "claude-opus-5.5", ...extra };
			if (sessionInputs.model === undefined) delete sessionInputs.model;
			if (sessionInputs.contextWindow === undefined) delete sessionInputs.contextWindow;
			return compile(loadFragments(), { ...tier.inputs, sessionInputs } as unknown as CompileInputs).systemPrompt;
		};
		const sessions = ["acp-unsandboxed", "attended-default", "attended-yolo", "headless-default", "headless-yolo"];
		const block = (text: string) => {
			const at = text.indexOf(`\n\n${heading}`);
			const next = text.indexOf("\n\n#", at + 2);
			return at < 0 ? "" : text.slice(at, next < 0 ? text.length : next);
		};

		it("adds one runtime-tail block at a window of 48,000 tokens or more, and nothing below it or when unknown", () => {
			for (const name of sessions) {
				const below = session(name, { contextWindow: 47_999 });
				const at = session(name, { contextWindow: 48_000 });
				for (const text of [below, session(name, { contextWindow: undefined }), session(name, { contextWindow: 0 })]) {
					ok(!text.includes(heading) && !text.includes(orient), `${name}: full-window notes below 48,000`);
				}
				ok(at.includes(orient) && at.includes(split), `${name}: full-window notes missing at 48,000`);
				ok(at.indexOf(heading) > at.indexOf("# Runtime"), `${name}: the notes must sit in the runtime tail`);
				strictEqual(at.replace(block(at), "").replace("Context window: 48000", "Context window: 47999"), below, name);
				const prefix = (text: string) => text.slice(0, text.indexOf("# Runtime"));
				strictEqual(prefix(session(name, { contextWindow: 200_000 })), prefix(below), `${name}: prefix moved`);
			}
		});

		it("leaves answers, proposals, the v2 profile and every worker without the notes", () => {
			for (const name of sessions) {
				for (const extra of [
					{ promptProfile: "v2" },
					{ turnConstraints: { mode: "answer" } },
					{ turnConstraints: { mode: "proposal" } },
					{ providerSupportsTools: false, toolNames: [] },
				]) {
					const text = session(name, { contextWindow: 200_000, ...extra });
					ok(!text.includes(heading) && !text.includes(orient), `${name} ${JSON.stringify(extra)}`);
				}
			}
			for (const name of ["worker-coder", "worker-scout"]) {
				const tier = loadTier(name);
				if (tier.kind !== "worker") throw new Error(`${name} is not a worker tier`);
				const text = compileWorker(loadFragments(), tier.inputs).systemPrompt;
				ok(!text.includes(heading) && !text.includes(orient), `${name}: a worker renders the notes`);
			}
		});

		it("renders the same block for exactly the pinned model id, and none for any other model", () => {
			for (const name of sessions) {
				const pinned = block(session(name, { contextWindow: 200_000 }));
				ok(pinned.includes(orient) && pinned.includes(split), name);
				for (const model of ["Claude-Opus-5.5", "claude-opus-5-5"]) {
					strictEqual(block(session(name, { contextWindow: 200_000, model })), pinned, `${name} ${model}`);
				}
				for (const model of [
					undefined,
					"mock-model",
					"gpt-5.6-luna",
					"claude-haiku-5.5",
					"claude-sonnet-5.5",
					"claude-opus-5",
					"claude-opus-4.8",
					"gemini-4-neon-preview",
					"gemini-4-hydrogen",
					"anthropic/claude-opus-5.5",
					"claude-opus-5.5-20261101",
					"google/gemini-4-neon",
					"gemini-4-neon",
					"GEMINI-4-NEON",
				]) {
					const text = session(name, { contextWindow: 200_000, model });
					ok(!text.includes(heading) && !text.includes(orient), `${name} ${model}: unpinned model renders the notes`);
				}
			}
		});

		it("names each tool only when the session's map has it", () => {
			const tier = loadTier("headless-default");
			if (tier.kind !== "session") throw new Error("not a session tier");
			const without = (...tools: string[]) => ({
				contextWindow: 200_000,
				toolNames: (tier.inputs.sessionInputs.toolNames ?? []).filter((name) => !tools.includes(name)),
				coordinatorCapabilities: tier.inputs.sessionInputs.coordinatorCapabilities.filter((name) => !tools.includes(name)),
				...(tier.inputs.sessionInputs.capabilityMap
					? { capabilityMap: tier.inputs.sessionInputs.capabilityMap.filter((entry) => !tools.includes(entry.tool)) }
					: {}),
			});
			const shell = "The shell is for commands no native tool covers.";
			const nativeRows = ["with `read`, not cat", "with `grep`, not shell grep", "Change a file with `edit`"] as const;
			const check = "run `verify` with the check that covers it";
			const record = "Record such a check with `limitation`.";
			const full = session("headless-default", { contextWindow: 200_000 });
			ok(full.includes("keeps its codemap current as it reads") && full.includes("`context` scope=workspace reports"));
			ok(full.includes("one worker per") && full.includes(shell) && full.includes(check) && full.includes(record));
			for (const row of nativeRows) ok(full.includes(row), row);
			for (const [tool, row] of [
				["read", nativeRows[0]],
				["grep", nativeRows[1]],
				["edit", nativeRows[2]],
			] as const) {
				const text = session("headless-default", without(tool));
				ok(text.includes(shell) && !text.includes(row), `${tool} sentence survives`);
			}
			const noShell = session("headless-default", without("bash"));
			ok(noShell.includes(orient) && !noShell.includes(shell) && !noShell.includes(nativeRows[0]), "shell row survives");
			const noVerify = session("headless-default", without("verify"));
			ok(noVerify.includes(orient) && !noVerify.includes(check) && !noVerify.includes(record), "verify row survives");
			const noLimitation = session("headless-default", without("limitation"));
			ok(noLimitation.includes(check) && !noLimitation.includes(record), "limitation sentence survives");
			const rows = (text: string) => block(text).slice(block(text).indexOf("\n- "));
			ok(!rows(noLimitation).includes("\n\n") && rows(noLimitation).endsWith("passed."), "a dropped sentence left a gap");
			const noNav = session("headless-default", without("code_nav"));
			ok(noNav.includes(orient) && !noNav.includes("keeps its codemap current as it reads"), "code_nav sentence survives");
			const noContext = session("headless-default", without("context"));
			ok(
				noContext.includes(orient) && !noContext.includes("`context` scope=workspace reports"),
				"context sentence survives",
			);
			const noDispatch = session("headless-default", without("dispatch"));
			ok(noDispatch.includes(orient) && !noDispatch.includes(split), "dispatch row survives");
		});
	});

	it("renders the Routes line with main, side, agents and session-scope entries", () => {
		const compiled = compile(loadFragments(), {
			identity: "identity.pancode",
			operatingContract: "operating.contract",
			safety: "safety.default",
			sessionInputs: {
				coordinatorCapabilities: [],
				provider: "litellm",
				model: "node-a/qwen4-35b-a3b",
				routeSources: {
					main: "user",
					side: "default",
					agents: "default",
					reviewer: "session",
				},
			},
		});
		ok(
			compiled.systemPrompt.includes("Routes: main user, side default, agents default, reviewer session."),
			compiled.systemPrompt,
		);
	});
});

describe("voice register selection by origin", () => {
	it("selects identity.voice-register only for panvoice attach origins and never double-frames", () => {
		const body = voiceRegisterForOrigin("attach pair c1 (panvoice)");
		ok(body.includes("Voice register (this reply only)") && body.includes("Want the details?"), body);
		strictEqual(voiceRegisterForOrigin("attach approver c2 (panvoice)"), body);
		for (const other of [undefined, "", "attach pair c1", "attach pair c1 (laptop)", "peer pane (panvoice)"]) {
			strictEqual(voiceRegisterForOrigin(other), "", `unexpected selection for ${String(other)}`);
			strictEqual(withVoiceRegisterForOrigin("status?", other), "status?", `unexpected framing for ${String(other)}`);
		}
		const framed = withVoiceRegisterForOrigin("status?", "attach pair c1 (panvoice)");
		ok(framed.startsWith("<system-reminder>\n") && framed.endsWith("\n\nstatus?"), framed);
		strictEqual(voiceRegisterForOrigin("attach pair c1 (panvoice)", framed), "");
		strictEqual(withVoiceRegister(framed), framed, "withVoiceRegister must be idempotent");
		strictEqual(withVoiceRegisterForOrigin(framed, "attach pair c1 (panvoice)"), framed);
	});

	it("selects model.qwen4 for qwen4 models and detects only unambiguous bare sign-offs", () => {
		strictEqual(modelGuidanceFragmentId("node-a/qwen4-35b-a3b"), "model.qwen4");
		strictEqual(modelGuidanceFragmentId("Qwen/Qwen4-35B-A3B"), "model.qwen4");
		strictEqual(modelGuidanceFragmentId("node-a/qwen3.8-27b"), null);
		for (const yes of ["thanks", "thanks, that's all for now", "ok cool", "cool, thanks!", "bye"]) {
			strictEqual(isBareSignOff(yes), true, `expected bare sign-off: ${yes}`);
		}
		for (const no of ["ok", "yes", "go ahead", "sounds good", "thanks, can you check git status?", "Read README.md"]) {
			strictEqual(isBareSignOff(no), false, `must not match as bare sign-off: ${no}`);
		}
	});
});
