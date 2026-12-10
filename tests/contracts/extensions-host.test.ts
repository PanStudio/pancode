// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert, { deepStrictEqual, equal, match, notEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path, { join } from "node:path";
import type { TestContext } from "node:test";
import { after, before, describe, it, test } from "node:test";
import type {
	ExtensionCompletionRequest,
	ExtensionHookEvent,
	ExtensionRunRequest,
	Interview,
} from "@pancode/sdk/extension";
import type { ExtensionBinaryDeclaration } from "@pancode/sdk/pack";
import {
	capabilityEnvelope,
	envelopeDigest,
	envelopeGrowth,
	parseExtensionHookResult,
	parseExtensionOutputV2,
	parseExtensionRuntimeV2,
	RUNTIME_V2_LIMITS,
} from "@pancode/sdk/pack";
import { readBlobHistory } from "@pancode/store";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { runPackVerb } from "../../src/cli/extensions.js";
import { runHomes } from "../../src/cli/extensions.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { DomainContext } from "../../src/core/domain-loader.js";
import { sha256Hex } from "../../src/core/hash.js";
import { TURN_CONTINUATION_CAP } from "../../src/core/job-types.js";
import { recentPackActivity } from "../../src/core/pack-activity.js";
import type { RunCommandVectorOptions, SafeCommandResult } from "../../src/core/safe-exec.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { ExtensionBinaryRanSchema } from "../../src/core/telemetry/host-schemas.js";
import { createTelemetryHub, telemetryHub } from "../../src/core/telemetry/hub.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import type { CallSettled } from "../../src/core/telemetry/schemas.js";
import { applyToolEnvControls, EXTENSION_RUN_DEPTH_ENV } from "../../src/core/tool-env-controls.js";
import { directSurfaceNames } from "../../src/core/tool-surface.js";
import { pancodeStateDir, resetXdgCache } from "../../src/core/xdg.js";
import { parseExtensionManifest } from "../../src/domains/extensions/discovery.js";
import { createExtensionsBundle } from "../../src/domains/extensions/extension.js";
import type { ExtensionCommandRow } from "../../src/domains/extensions/operator-commands.js";
import { extensionInvocation, resolveExtensionAliases } from "../../src/domains/extensions/operator-commands.js";
import type { OperatorExtensionsOptions } from "../../src/domains/extensions/operator-extensions.js";
import { OperatorExtensions } from "../../src/domains/extensions/operator-extensions.js";
import {
	createWriteRoots,
	PathGrantError,
	releaseCreatedRoots,
	resolvePathGrants,
} from "../../src/domains/extensions/path-grants.js";
import { createExtensionRuntimeHookBridge } from "../../src/domains/extensions/runtime-hook-bridge.js";
import {
	assertPlainProjectDir,
	assertPlainWorktreeParent,
	extensionProjectDir,
	extensionWorktreeParent,
	prepareProjectDir,
	readOnlyRuntimeDeclaration,
} from "../../src/domains/extensions/runtime-sandbox.js";
import {
	installPackBinaries,
	packBinaryPath,
	parsePackBinaryRun,
	removePackBinaries,
	resolvePackBinary,
	syncPackBinaries,
} from "../../src/domains/extensions/services/binaries.js";
import type { PackBinaryCaller } from "../../src/domains/extensions/services/binary-runs.js";
import { runPackBinary } from "../../src/domains/extensions/services/binary-runs.js";
import { resolveExtensionKeys } from "../../src/domains/extensions/services/keys.js";
import { routeSetConnectionsFromSettings } from "../../src/domains/extensions/services/run-env.js";
import type {
	ExtensionRunCeilings,
	ExtensionRunError,
	ExtensionRunHomes,
	ExtensionRunServiceDeps,
} from "../../src/domains/extensions/services/runs.js";
import { createExtensionRunService } from "../../src/domains/extensions/services/runs.js";
import { createExtensionRequestScope } from "../../src/domains/extensions/services/scope.js";
import {
	disableExtension,
	installExtension,
	installedExtensionClaims,
	listInstalledExtensions,
	removeExtension,
} from "../../src/domains/extensions/state.js";
import type { ExtensionServiceBinding, ExtensionServiceHost } from "../../src/domains/extensions/types.js";
import {
	CLAUDE_AGENT_SDK_VERSION,
	ClaudeAgentSdkUnavailableError,
} from "../../src/domains/install/claude-sdk-install.js";
import {
	COPILOT_SDK_PACKAGE,
	COPILOT_SDK_VERSION,
	CopilotSdkUnavailableError,
	resolveCopilotSdkEntry,
} from "../../src/domains/install/copilot-sdk-install.js";
import { createMiddlewareBundle } from "../../src/domains/middleware/extension.js";
import { createMiddlewareToolChoiceControl } from "../../src/domains/middleware/tool-choice-control.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import { modelEndpointKey } from "../../src/domains/providers/index.js";
import type { RuntimeDescriptor } from "../../src/domains/providers/types/runtime-descriptor.js";
import type { SessionContract, TurnInput } from "../../src/domains/session/contract.js";
import type { SessionEntry } from "../../src/domains/session/entries.js";
import { foldRunDigest } from "../../src/domains/session/run-digest.js";
import { openStoreBackend } from "../../src/domains/store/index.js";
import { readCallJournal } from "../../src/domains/telemetry/call-journal.js";
import type { TelemetryContract } from "../../src/domains/telemetry/contract.js";
import { createSessionJournals } from "../../src/domains/telemetry/session-journals.js";
import { engineStreamSimple, registerEngineFauxProvider } from "../../src/engine/api-registry.js";
import type { ToolRound } from "../../src/engine/provider-payload.js";
import { applyToolRounds } from "../../src/engine/provider-payload.js";
import type { AgentEvent, AgentMessage, AgentTool, EngineModel } from "../../src/engine/types.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { startExtensionHost } from "../../src/entry/extension-host.js";
import { createExtensionReloadCoordinator } from "../../src/entry/extension-reload.js";
import { buildExtensionPromptGate, buildExtensionRuntimeHooks } from "../../src/entry/extension-runtime-hooks.js";
import { createKeybindingManagerForTesting } from "../../src/interactive/keybinding-manager.js";
import { settleExtensionKeys } from "../../src/interactive/surfaces/extension-keys.js";
import { currentProgramPlatform } from "../../src/lib/programs/index.js";
import { toolSignatureFromState } from "../../src/session-control/chat-loop/messages.js";
import type { CreateChatLoopDeps } from "../../src/session-control/chat-loop.js";
import { createChatLoop } from "../../src/session-control/chat-loop.js";
import { resolveExtensionLine } from "../../src/session-control/extension-line.js";
import { createTurnMiddleware } from "../../src/session-control/turn-middleware.js";
import type { AgentRuntime } from "../../src/session-control/turn-state.js";
import { createTurnState } from "../../src/session-control/turn-state.js";
import { resolveAgentTools } from "../../src/tools/agent-tools.js";
import type { ExtensionHostServicesDeps } from "../../src/tools/extension-host-services.js";
import { assignExtensionServiceModel, createExtensionHostServices } from "../../src/tools/extension-host-services.js";
import { runParkedInterview } from "../../src/tools/extension-interview.js";
import { buildExtensionRuntimeToolSpecs } from "../../src/tools/extension-runtime-tools.js";
import { createGatewayTool } from "../../src/tools/gateway/index.js";
import type { ToolRegistry } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolSpec } from "../../src/tools/tool-spec.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { runCli } from "../harness/headless-run.js";
import { middlewareOwner } from "../harness/middleware-owner.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

type Faux = ReturnType<typeof registerEngineFauxProvider>;
const runtimeV2 = { api: 2, entrypoint: "extension.mjs" };
const tool = (name: string, description = `Desk ${name}`) => ({
	name,
	description,
	actionClass: "execute",
	inputSchema: { type: "object", properties: { after: { type: "string" } }, additionalProperties: false },
});
const runtime = (extra: Record<string, unknown>) =>
	parseExtensionRuntimeV2({
		...runtimeV2,
		tools: ["next_step", "status", "gate", "record", "archive"].map((name) => tool(name)),
		...extra,
	});
const binaryMetadata = { version: "1.0.0", license: "MIT", homepage: "https://example.invalid" };
const installed = (root: string) => listInstalledExtensions(readServedPlugins, root, { all: true });
const live = () => new AbortController().signal;
const scratchDir = async (t: TestContext, prefix = "pancode-ext-services-") =>
	(await isolatePancodeEnvForTest(t, prefix)).dir;
const runScratchDir = (t: TestContext, prefix: string) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
};
const waitUntil = async (pred: () => boolean, tries = 100) => {
	for (let i = 0; i < tries && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
};

function installExt(
	dir: string,
	cwd: string,
	id: string,
	runtimeBlock: Record<string, unknown>,
	source = "export default () => {};\n",
	opts: { description?: string; sourceDir?: string; files?: Record<string, string> } = {},
) {
	const root = join(dir, opts.sourceDir ?? `src-${id}`);
	mkdirSync(root, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	for (const [file, text] of Object.entries(opts.files ?? {})) writeFileSync(join(cwd, file), text);
	writeFileSync(
		join(root, "pancode-extension.json"),
		JSON.stringify({
			id,
			name: id,
			version: "1.0.0",
			description: opts.description ?? `Pack ${id}`,
			runtime: { ...runtimeV2, ...runtimeBlock },
		}),
	);
	writeFileSync(join(root, runtimeV2.entrypoint), source);
	const res = installExtension(root, { cwd, scope: "user" });
	ok(res.extension?.loadable, res.diagnostics.map((d) => d.message).join("; "));
	return cwd;
}

async function extEnv(t: TestContext, prefix: string) {
	const env = await isolatePancodeEnv(prefix);
	const prev = process.cwd();
	const cleanups: Array<() => Promise<void> | void> = [];
	t.after(async () => {
		try {
			for (const fn of cleanups.reverse()) await fn();
		} finally {
			process.chdir(prev);
			env.restore();
		}
	});
	process.env.HOME = env.dir;
	return {
		dir: env.dir,
		cleanup: cleanups,
		operator(workspace: string, sessionId = "attended", opts: Partial<OperatorExtensionsOptions> = {}) {
			const op = new OperatorExtensions({
				list: installed,
				context: () => ({ workspace, sessionId, mode: "interactive" }),
				isIdle: () => true,
				...opts,
			});
			cleanups.push(() => op.dispose());
			return op;
		},
	};
}

function gitInit(repo: string, commitFile?: string) {
	mkdirSync(repo, { recursive: true });
	const git = (args: string[]) =>
		execFileSync("git", args, {
			cwd: repo,
			env: {
				...process.env,
				GIT_AUTHOR_NAME: "T",
				GIT_AUTHOR_EMAIL: "t@t",
				GIT_COMMITTER_NAME: "T",
				GIT_COMMITTER_EMAIL: "t@t",
			},
			stdio: "ignore",
		});
	git(["init", "-q"]);
	if (commitFile) {
		writeFileSync(join(repo, commitFile), "hello\n");
		git(["add", commitFile]);
		git(["commit", "-q", "-m", "init"]);
	}
}

const answer = (text: string, stopReason: "stop" | "length" = "stop") => ({
	role: "assistant" as const,
	content: [{ type: "text" as const, text }],
	api: "ext-services-fixture",
	provider: "fixture",
	model: "chat",
	stopReason,
	timestamp: Date.now(),
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});

function fixtureRoutes(compat?: object): { faux: Faux; providers: ProvidersContract; connection: { url: string } } {
	const faux = registerEngineFauxProvider({ api: "ext-services-fixture", models: [{ id: "chat" }], tokensPerSecond: 0 });
	const capabilities = { chat: true, tools: false, reasoning: false, contextWindow: 131072, maxTokens: 8192 };
	const connection = { id: "fixture", runtime: "fixture", url: "https://fixture.invalid/v1", defaultModel: "chat" };
	const runtime = {
		id: "fixture",
		displayName: "Fixture",
		kind: "http",
		tier: "cloud",
		apiFamily: "openai-completions",
		auth: "oauth",
		defaultCapabilities: capabilities,
		synthesizeModel: (_t: unknown, id: string) => ({ ...faux.getModel(id), ...(compat ? { compat } : {}) }),
	} as unknown as RuntimeDescriptor;
	const providers = {
		list: () => [
			{ connection, runtime, available: true, capabilities, discoveredModels: ["chat"], discoveredModelsSource: "probe" },
		],
		getConnection: (id: string) => (id === connection.id ? connection : undefined),
		getRuntime: () => runtime,
		getDetectedReasoning: () => false,
		auth: {
			resolveForConnection: async () => ({
				providerId: "fixture",
				available: true,
				credentialType: "oauth",
				source: "stored-oauth",
				detail: "fixture",
				apiKey: "fixture-key",
			}),
		},
	} as unknown as ProvidersContract;
	return { faux, providers, connection };
}

const services = (extra: Record<string, unknown> = {}) => ({
	model: { sessionTokens: 1000, maxOutputTokens: 200 },
	store: { read: ["refs"], write: ["drafts"] },
	...extra,
});
const binding = (workspace: string, overrides: Partial<ExtensionServiceBinding> = {}): ExtensionServiceBinding => ({
	extensionId: "scribe",
	scope: "user",
	sessionId: "s1",
	workspace,
	declaration: parseExtensionRuntimeV2({ ...runtimeV2, services: services() }),
	readOnly: () => false,
	...overrides,
});
const ask = (text: string, maxOutputTokens = 200): ExtensionCompletionRequest => ({
	messages: [{ role: "user", text }],
	maxOutputTokens,
});

function modelFixture(dir: string, compat?: object) {
	const routes = fixtureRoutes(compat);
	const conn = routes.providers.getConnection("fixture");
	ok(conn);
	const endpoint = modelEndpointKey(conn, "chat");
	ok(endpoint);
	const assignment = { connection: "fixture", model: "chat", endpoint, assignedAt: "2026-01-01T00:00:00Z" };
	const bound = (overrides?: Partial<ExtensionServiceBinding>) => binding(dir, overrides);
	const host = (deps: ExtensionHostServicesDeps) => {
		const { complete } = createExtensionHostServices({ providers: routes.providers, ...deps });
		ok(complete, "model service is available on the host");
		return (request: ExtensionCompletionRequest, serviceBinding = bound()) => complete(serviceBinding, request, live());
	};
	return {
		dir,
		faux: routes.faux,
		connection: routes.connection,
		bound,
		host,
		assignedHost: (deps: ExtensionHostServicesDeps = {}) => host({ assignment: () => assignment, ...deps }),
	};
}

test("model service: assignment, attended prompt, budget, route drift, sampler, and journaling", async (t) => {
	const dir = await scratchDir(t);
	const m1 = modelFixture(dir);
	await rejects(
		m1.host({ assignment: () => undefined })(ask("hi")),
		/no model is assigned to extension scribe; run pancode extensions services scribe --model <connection>\/<model>/u,
	);
	equal(m1.faux.state.callCount, 0);

	m1.faux.setResponses([answer("chosen"), answer("again")]);
	const offered: string[][] = [];
	let pick = "Keep it unavailable";
	const prompted = m1.host({
		ask: async (qs) => {
			offered.push(qs[0]?.options.map((o) => o.label) ?? []);
			return { answers: [{ options: [pick] }] };
		},
	});
	const dev = m1.bound({ scope: "dev" });
	await rejects(prompted(ask("hi"), dev), /no model is assigned/u);
	pick = "fixture/chat";
	equal((await prompted(ask("hi"), dev)).text, "chosen");
	equal((await prompted(ask("hi"), dev)).text, "again");
	deepStrictEqual(offered, [
		["fixture/chat", "Keep it unavailable"],
		["fixture/chat", "Keep it unavailable"],
	]);

	// Concurrent calls exceeding session budget: exactly one runs.
	const m2 = modelFixture(dir);
	m2.faux.setResponses([answer("one"), answer("two")]);
	const tight = m2.bound({
		declaration: parseExtensionRuntimeV2({
			...runtimeV2,
			services: services({ model: { sessionTokens: 300, maxOutputTokens: 200 } }),
		}),
	});
	const c2 = m2.assignedHost();
	const settled = await Promise.allSettled([c2(ask("first"), tight), c2(ask("second"), tight)]);
	deepStrictEqual(
		settled.map((e) => e.status),
		["fulfilled", "rejected"],
	);
	match(String((settled[1] as PromiseRejectedResult).reason), /model budget refused/u);
	equal(m2.faux.state.callCount, 1);

	// Spent budget carries across calls; separate session gets a fresh budget.
	const m3 = modelFixture(dir);
	m3.faux.setResponses([answer("x".repeat(3200), "length")]);
	const c3 = m3.assignedHost();
	const first = await c3(ask("draft"));
	equal(first.stopReason, "length");
	const spent = first.usage.inputTokens + first.usage.outputTokens;
	ok(spent < 1000 && spent + 200 > 1000, `spent ${spent} of 1000`);
	await rejects(c3(ask("again")), /model budget refused/u);
	equal(m3.faux.state.callCount, 1);
	m3.faux.setResponses([answer("fresh")]);
	equal((await c3(ask("third"), m3.bound({ sessionId: "s2" }))).text, "fresh");

	// Route drift requires re-approval.
	const m4 = modelFixture(dir);
	m4.connection.url = "https://elsewhere.invalid/v1";
	await rejects(
		m4.assignedHost()(ask("hi")),
		/approval needed again: fixture\/chat now resolves to .*elsewhere.*; run pancode extensions services scribe/u,
	);
	equal(m4.faux.state.callCount, 0);

	// Route refusing sampler runs at default temperature.
	const m5 = modelFixture(dir, { supportsTemperature: false });
	const sent: Array<number | undefined> = [];
	m5.faux.setResponses([
		(_c: unknown, opts: { temperature?: number } | undefined) => {
			sent.push(opts?.temperature);
			return answer("plain");
		},
	]);
	equal((await m5.assignedHost()({ ...ask("hi"), temperature: 0.4 })).text, "plain");
	deepStrictEqual(sent, [undefined]);

	// Completion is journaled and attributed to the extension.
	const m6 = modelFixture(dir);
	m6.faux.setResponses([answer("noted")]);
	const sessionId = "ext-journal";
	const session = {
		current: () => ({ id: sessionId, cwd: m6.dir, cwdHash: "ext-journal-repo" }),
	} as unknown as SessionContract;
	const journals = createSessionJournals(pancodeStateDir(), () => {
		throw new Error("fixture journal unavailable");
	});
	const reply = await m6.assignedHost({
		telemetry: { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract,
		session,
	})({ system: "terse", ...ask("note it") }, m6.bound({ sessionId }));
	await journals.flush();
	const recs = (await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), sessionId))).records.map(
		({ record }) => record,
	);
	const started = recs.find((r) => r.k === "call.started");
	ok(started);
	deepStrictEqual(started.ctx.agent, { role: "helper", id: "extension:scribe" });
	const callSettled = recs.find((r) => r.k === "call.settled")?.data as CallSettled | undefined;
	equal(callSettled?.disposition, "settled");
	deepStrictEqual(
		[callSettled?.usage?.input, callSettled?.usage?.output].map((f) => (f?.kind === "measured" ? f.value : f?.kind)),
		[reply.usage.inputTokens, reply.usage.outputTokens],
	);
});

test("a put to an approved tag records the extension as its actor; anything else is refused", async (t) => {
	const workspace = join(await scratchDir(t), "workspace");
	mkdirSync(workspace);
	const source = join(workspace, "draft.md");
	writeFileSync(source, "draft one\n");
	const backend = await openStoreBackend(workspace);
	for (const tag of ["drafts", "refs"]) await backend.getOrCreateTag(tag);
	let granted: string[] | undefined;
	const host = createExtensionHostServices({ grants: () => granted });
	const put = (overrides: Partial<ExtensionServiceBinding> = {}, tag = "drafts") =>
		host.blobs?.(
			binding(workspace, overrides),
			{ op: "put", tag, blob: "a.md", sourcePath: source, note: "first pass" },
			live(),
		) ?? Promise.resolve();
	deepStrictEqual(Object.keys((await put()) as object).sort(), ["bytes", "sha256"]);
	const { records } = await readBlobHistory(backend, "drafts", "a.md");
	deepStrictEqual(
		records.map((r) => r.kind),
		["put"],
	);
	deepStrictEqual(records[0]?.producedBy, { actor: "extension", extensionId: "scribe", sessionId: "s1" });
	equal(records[0]?.note, "first pass");
	for (const [overrides, tag, re] of [
		[{}, "refs", /'refs' is not approved for writing/u],
		[{}, "secrets", /'secrets' is not approved for writing/u],
		[{ readOnly: () => true }, "drafts", /read-only session/u],
	] as const) {
		await rejects(put(overrides, tag), re);
	}
	granted = ["refs"];
	await rejects(put(), /outside the tags this run granted/u);
	granted = undefined;
	const got = (await host.blobs?.(binding(workspace), { op: "get", tag: "drafts", blob: "a.md" }, live())) as {
		base64: string;
	};
	equal(Buffer.from(got.base64, "base64").toString(), "draft one\n");
	deepStrictEqual(await host.blobs?.(binding(workspace), { op: "stat", tag: "refs", blob: "none.md" }, live()), null);
	await rejects(
		host.blobs?.(binding(workspace), { op: "stat", tag: "secrets", blob: "x" }, live()) ?? Promise.resolve(),
		/not approved for reading/u,
	);
});

test("capability envelope growth detects services, budgets, tags, aliases, binaries, keys, tool reclassification, and hook covers", () => {
	const envOf = (extra: Record<string, unknown>) =>
		capabilityEnvelope(parseExtensionRuntimeV2({ ...runtimeV2, ...extra }));
	const prog = (name: string, version: string, sha: string, env: string[]) => ({
		...binaryMetadata,
		name,
		version,
		env,
		downloads: { "linux-x64": { url: "https://example.invalid/p", sha256: sha.repeat(64) } },
	});
	const both = envOf({ services: services() });
	deepStrictEqual(envelopeGrowth(envOf({}), both), [
		"may request completions from an operator-assigned model (1000 tokens a session, 200 a reply)",
		"reads store tags: refs",
		"writes store tags: drafts",
	]);
	deepStrictEqual(envelopeGrowth(both, both), []);
	deepStrictEqual(
		envelopeGrowth(
			both,
			envOf({
				services: services({
					model: { sessionTokens: 2000, maxOutputTokens: 400 },
					store: { read: ["refs", "notes"], write: ["drafts", "out"] },
				}),
			}),
		),
		[
			"a larger model budget (2000 tokens a session, approved 1000)",
			"longer model replies (400 tokens, approved 200)",
			"reads store tags: notes",
			"writes store tags: out",
		],
	);

	const baseBin = envOf({
		commands: [{ name: "play", description: "play" }],
		binaries: [prog("player", "1.0.0", "a", ["THEME"])],
	});
	const grownBin = envOf({
		commands: [{ name: "play", description: "play", alias: "tunes" }],
		binaries: [prog("player", "1.0.0", "b", ["THEME", "VOLUME"]), prog("helper", "2.0.0", "c", [])],
		keys: [{ key: "alt+m", action: "play", label: "Play" }],
	});
	deepStrictEqual(envelopeGrowth(baseBin, grownBin), [
		"claims bare commands: /tunes",
		"program player changed: 1.0.0 (approved 1.0.0)",
		"program player environment: VOLUME",
		"new program: helper 2.0.0",
		"new keys: alt+m:play",
	]);
	deepStrictEqual(envelopeGrowth(grownBin, grownBin), []);

	// Reclassifying an approved tool asks again and names both classes (Astra r6-2).
	const writer = (actionClass: string) =>
		envOf({ tools: [{ ...tool("gate"), actionClass }], permissions: { fs: { write: ["out"] } } });
	notEqual(envelopeDigest(writer("execute")), envelopeDigest(writer("write")));
	deepStrictEqual(envelopeGrowth(writer("execute"), writer("write")), ["tool gate is now write (approved execute)"]);
	deepStrictEqual(envelopeGrowth(writer("write"), writer("execute")), ["tool gate is now execute (approved write)"]);
	deepStrictEqual(envelopeGrowth(capabilityEnvelope(runtime({})), capabilityEnvelope(runtime({}))), []);

	// One approved hook covers one reloaded hook, taking narrowest cover first (Astra r6-5).
	const hooks = (...entries: Array<Record<string, unknown>>) => capabilityEnvelope(runtime({ hooks: entries }));
	const turn = { on: "turn_start" };
	deepStrictEqual(envelopeGrowth(hooks(turn), hooks(turn, turn, turn)), [
		"hook turn_start (250 ms)",
		"hook turn_start (250 ms)",
	]);
	const broad = { on: "before_tool", timeoutMs: 1000 };
	const narrow = { on: "before_tool", tools: ["gate"] };
	const approved = hooks(broad, narrow, turn);
	deepStrictEqual(envelopeGrowth(approved, hooks(turn, narrow, broad)), []);
	deepStrictEqual(envelopeGrowth(approved, hooks(narrow, { on: "before_tool", tools: ["status"] }, turn)), []);
	deepStrictEqual(envelopeGrowth(approved, hooks(narrow, narrow, narrow)), [
		"hook before_tool on gate (250 ms; can refuse the call)",
	]);
	const blockingAbc = { on: "before_tool", tools: ["a", "b", "c"], onError: "block", timeoutMs: 100 };
	const everyTool = { on: "before_tool", timeoutMs: 100 };
	const ab = { on: "before_tool", tools: ["a", "b"], timeoutMs: 100 };
	const blockingC = { on: "before_tool", tools: ["c"], onError: "block", timeoutMs: 100 };
	deepStrictEqual(envelopeGrowth(hooks(blockingAbc, everyTool), hooks(ab, blockingC)), []);
});

const runtimeSource = `export default (api) => {
	api.handle("members", (_args, ctx) => ({ text: [typeof ctx.complete, typeof ctx.blobs].join(" ") }));
	api.handle("write", async (args, ctx) => {
		const reply = await ctx.complete({ messages: [{ role: "user", text: args }], maxOutputTokens: 50, temperature: 0.2 });
		const put = await ctx.blobs.put("drafts", "note.md", "draft.md");
		return { text: reply.text + " " + put.bytes };
	});
	api.handle("hang", async (_args, ctx) => { await ctx.complete({ messages: [{ role: "user", text: "wait" }] }); return { text: "done" }; });
	api.handle("leave", (_args, ctx) => { void ctx.complete({ messages: [{ role: "user", text: "left behind" }] }).catch(() => {}); return { text: "left" }; });
	api.handle("drop", (args, ctx) => {
		if (args === "null-proto") Promise.reject(Object.create(null));
		else if (args === "ansi") Promise.reject("\\u001b[31m");
		else if (args === "multiline") Promise.reject(new Error("line one\\nline two"));
		else ctx.store.set("k", "v");
		return { text: "dropped" };
	});
};`;

async function inWorkspace(t: TestContext, declared: Record<string, unknown> | undefined) {
	const env = await extEnv(t, "pancode-ext-services-");
	const cwd = installExt(
		env.dir,
		join(env.dir, "workspace"),
		"scribe",
		{
			commands: ["members", "write", "hang", "leave", "drop"].map((name) => ({ name, description: name })),
			permissions: { fs: { read: ["workspace"] } },
			...(declared ? { services: declared } : {}),
		},
		runtimeSource,
		{ description: "Writes with a model", sourceDir: "source", files: { "draft.md": "from the runtime\n" } },
	);
	process.chdir(cwd);
	const start = async (svc: ExtensionServiceHost, onDiagnostic?: (line: string) => void) => {
		const op = env.operator(cwd, "attended", {
			services: svc,
			onlyId: "scribe",
			...(onDiagnostic ? { onDiagnostic } : {}),
		});
		equal((await op.reload("startup")).status, "committed");
		return op;
	};
	return { cwd, env, start };
}

const invoke = (operator: OperatorExtensions, command: string, args = "", signal = live()) =>
	operator.invoke(extensionInvocation("scribe", command), args, [], signal);

test("runtime with no declared services gets no service members and reports unhandled rejections once", async (t) => {
	const { start } = await inWorkspace(t, undefined);
	const diagnostics: string[] = [];
	const operator = await start(createExtensionHostServices({}), (line) => diagnostics.push(line));
	equal((await invoke(operator, "members")).text, "undefined undefined");
	for (const args of ["", "", "null-proto", "ansi", "multiline"])
		equal((await invoke(operator, "drop", args)).text, "dropped", args);
	await waitUntil(() => diagnostics.length >= 4);
	equal((await invoke(operator, "members")).text, "undefined undefined");
	deepStrictEqual(diagnostics, [
		"scribe left a rejected promise unhandled: runtime did not declare store",
		"scribe left a rejected promise unhandled: unprintable error",
		"scribe left a rejected promise unhandled: unknown error",
		"scribe left a rejected promise unhandled: line one line two",
	]);
});

test("the runtime's ending request and its disposal both abort a model call in flight", async (t) => {
	const { start } = await inWorkspace(t, services());
	const aborted: string[] = [];
	let started!: () => void;
	const waiting = () =>
		new Promise<void>((resolve) => {
			started = resolve;
		});
	const operator = await start({
		complete: (_b, req, signal) =>
			new Promise((_resolve, reject) => {
				started();
				signal.addEventListener("abort", () => {
					aborted.push(req.messages[0]?.text ?? "");
					reject(signal.reason);
				});
			}),
	});
	let running = waiting();
	equal((await invoke(operator, "leave")).text, "left");
	await running;
	await waitUntil(() => aborted.length > 0);
	deepStrictEqual(aborted, ["left behind"]);
	running = waiting();
	const hung = rejects(invoke(operator, "hang"), /cancelled/u);
	await running;
	await operator.dispose();
	await hung;
	deepStrictEqual(aborted, ["left behind", "wait"]);
});

test("the noninteractive host completes and puts the same as the attended one", async (t) => {
	const { cwd, env, start } = await inWorkspace(t, services());
	const { faux, providers } = fixtureRoutes();
	const backend = await openStoreBackend(cwd);
	await backend.getOrCreateTag("drafts");
	ok(
		assignExtensionServiceModel(providers, { id: "scribe", connection: "fixture", model: "chat" }, { cwd, scope: "user" })
			.endpoint,
	);
	const seen: Array<number | undefined> = [];
	faux.setResponses(
		["attended", "headless"].map((text) => (_c: unknown, opts: { temperature?: number } | undefined) => {
			seen.push(opts?.temperature);
			return answer(text);
		}),
	);
	const operator = await start(createExtensionHostServices({ providers }));
	equal((await invoke(operator, "write", "go")).text, "attended 17");
	await operator.dispose();

	const notices: string[] = [];
	const host = startExtensionHost({
		mode: "headless",
		list: installed,
		runtimeHooks: createExtensionRuntimeHookBridge(),
		bus: createTelemetryHub(),
		chat: { isStreaming: () => false, turnPreparation: () => ({ phase: "idle", since: 0 }), onEvent: () => () => {} },
		sessionId: () => "headless-session",
		connectionId: () => "fixture",
		notify: (line) => notices.push(line),
		services: { providers },
	});
	env.cleanup.push(() => host.dispose());
	equal((await host.ready).status, "committed", notices.join("\n"));
	equal((await invoke(host.operator, "write", "go")).text, "headless 17");
	deepStrictEqual(seen, [0.2, 0.2]);
	const actors = (await readBlobHistory(backend, "drafts", "note.md")).records
		.filter((r) => r.kind === "put")
		.map((r) => r.producedBy)
		.sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)));
	deepStrictEqual(actors, [
		{ actor: "extension", extensionId: "scribe", sessionId: "attended" },
		{ actor: "extension", extensionId: "scribe", sessionId: "headless-session" },
	]);
});

describe("extension binaries service", () => {
	const NAME = "pancode-bin-fixture";
	const script = Buffer.from(`#!/bin/sh\nprintf '%s|%s|%s' "$FIXTURE_HOME" "$(pwd)" "$1"\n`);
	let root: string;
	let previousPath: string | undefined;
	let previousData: string | undefined;
	const caller = (parent = "command", readOnly = false): PackBinaryCaller => ({
		owner: { kind: "extension", id: "fixture", version: "1.0.0", digest: "", scope: "user" },
		sessionId: null,
		parent,
		readOnly,
	});
	const binary = (sha256: string): ExtensionBinaryDeclaration => {
		const platform = currentProgramPlatform();
		return {
			...binaryMetadata,
			name: NAME,
			env: ["FIXTURE_HOME"],
			documents: [],
			downloads: platform ? { [platform]: { url: "https://example.invalid/fixture", sha256, archive: "raw" } } : {},
		};
	};
	before(() => {
		root = mkdtempSync(join(tmpdir(), "binary-service-"));
		previousPath = process.env.PATH;
		previousData = process.env.PANCODE_DATA_DIR;
		process.env.PANCODE_DATA_DIR = root;
	});
	after(() => {
		process.env.PATH = previousPath;
		if (previousData === undefined) delete process.env.PANCODE_DATA_DIR;
		else process.env.PANCODE_DATA_DIR = previousData;
		rmSync(root, { recursive: true, force: true });
	});

	it("installs pinned sha256, runs in store with declared keys, audits refusals, and blocks PATH shadowing", async () => {
		const install = (pin: ExtensionBinaryDeclaration) =>
			installPackBinaries("fixture", [pin], { fetch: async () => script, mirror: null });
		const wrong = await install(binary("0".repeat(64)));
		strictEqual(wrong[0]?.ok, false);
		match(wrong[0]?.message ?? "", /checksum mismatch/u);

		const pinned = binary(sha256Hex(script));
		const missing = packBinaryPath("fixture", pinned);
		ok(
			"reason" in missing &&
				/pancode hub install extension:fixture/u.test(missing.reason) &&
				!/pancode programs install/u.test(missing.reason),
		);
		strictEqual((await install(pinned))[0]?.ok, true);
		strictEqual(resolvePackBinary("fixture", pinned).source, "vendored");

		const store = mkdtempSync(join(root, "store-"));
		const req = parsePackBinaryRun({ name: NAME, args: ["status"], env: { FIXTURE_HOME: "home" } }, [pinned]);
		const run = (parent?: string, readOnly?: boolean) =>
			runPackBinary("fixture", [pinned], req, store, caller(parent, readOnly));
		deepStrictEqual(await run(), { exitCode: 0, timedOut: false, stdout: `home|${store}|status`, stderr: "" });
		await rejects(
			run("observe"),
			/ctx.binaries runs only from a command, an action or a tool call, not from an event or timer handler/u,
		);
		await rejects(run("tool", true), /read-only turn/u);
		deepStrictEqual(
			recentPackActivity("fixture")
				.filter((e) => e.kind === "binary:run")
				.slice(-3)
				.map((e) => [e.outcome, e.details?.parent, e.details?.args]),
			[
				["ok", "command", ["status"]],
				["refused", "observe", ["status"]],
				["refused", "tool", ["status"]],
			],
		);

		const seenJournal: Array<Record<string, unknown>> = [];
		const off = telemetryHub().subscribe("extension.binary_ran", (payload) => {
			ok(Value.Check(ExtensionBinaryRanSchema, payload));
			seenJournal.push(payload as Record<string, unknown>);
		});
		try {
			await rejects(run(""), /not from an unknown request/u);
		} finally {
			off();
		}
		deepStrictEqual(
			seenJournal.map((e) => [e.parent, e.outcome, e.reasonCode]),
			[["unknown", "refused", "background-request"]],
		);

		removePackBinaries("fixture");
		strictEqual(resolvePackBinary("fixture", pinned).source, "none");

		// Never runs a same-named program on PATH in place of the pin.
		const bin = join(root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, NAME), `#!/bin/sh\necho "${NAME} 2.0.0"\n`);
		chmodSync(join(bin, NAME), 0o755);
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
		const shadowed = resolvePackBinary("fixture", binary("0".repeat(64)));
		deepStrictEqual([shadowed.source, shadowed.binaryPath], ["none", null]);
		const missPath = packBinaryPath("fixture", binary("0".repeat(64)));
		strictEqual("reason" in missPath && /PATH/u.test(missPath.reason), false);
	});

	it("validates binary declarations, run args/env, write-class/sandbox refusals, and syncs installed copies", async (t) => {
		const pinned = binary("0".repeat(64));
		const loader = { ...pinned, env: ["FIXTURE_HOME", "LD_PRELOAD"] };
		for (const [fields, decl, re] of [
			[{ name: "sh" }, pinned, /binary 'sh' is not declared/u],
			[{ env: { OTHER: "x" } }, pinned, /environment key OTHER/u],
			[{ env: { LD_PRELOAD: "x" } }, loader, /environment key LD_PRELOAD/u],
			[{ args: Array(65).fill("a") }, pinned, /at most 64 strings/u],
			[{ timeoutMs: 60_000 }, pinned, /from 1 to 10000/u],
		] as const) {
			throws(() => parsePackBinaryRun({ name: NAME, ...fields }, [decl]), re);
		}

		const withMember = (member: string) => ({
			...binaryMetadata,
			name: NAME,
			downloads: {
				"linux-x64": { url: "https://example.invalid/a.tgz", sha256: "a".repeat(64), archive: "tar.gz", member },
			},
		});
		const base = { ...runtimeV2, permissions: { fs: { write: ["out"] } }, binaries: [withMember("bin/a")] };
		throws(
			() =>
				parseExtensionRuntimeV2({
					...base,
					tools: [{ name: "mutate", description: "mutate", inputSchema: { type: "object" }, actionClass: "write" }],
				}),
			/no exec or binaries/u,
		);
		const parsed = parseExtensionRuntimeV2(base);
		throws(
			() =>
				readOnlyRuntimeDeclaration(parsed, {
					available: true,
					backend: "bwrap",
					executable: "/usr/bin/bwrap",
					reason: null,
				}),
			/external programs that run outside the sandbox/u,
		);
		ok(
			envelopeGrowth(
				capabilityEnvelope(parsed),
				capabilityEnvelope(parseExtensionRuntimeV2({ ...base, binaries: [withMember("bin/evil")] })),
			).some((l) => /changed/u.test(l)),
		);

		const platform = currentProgramPlatform();
		if (!platform) return t.skip("no pinned platform here");
		const dir = await scratchDir(t, "pancode-ext-binaries-");
		const cwd = installExt(
			dir,
			join(dir, "workspace"),
			"player",
			{
				commands: [{ name: "play", description: "play", alias: "tunes" }],
				binaries: [
					{
						...binaryMetadata,
						name: NAME,
						downloads: { [platform]: { url: "https://example.invalid/fixture", sha256: sha256Hex(script) } },
					},
				],
			},
			`export default (api) => api.handle("play", () => ({ text: "ok" }));\n`,
		);
		strictEqual(installedExtensionClaims("tunes", cwd), true);
		const store = join(dir, "tools");
		mkdirSync(join(store, "ext", "player", "stale-bin", "1.0.0"), { recursive: true });
		deepStrictEqual(await syncPackBinaries("player", cwd, { root: store, fetch: async () => script, mirror: null }), []);
		deepStrictEqual(
			[existsSync(join(store, "ext", "player", NAME)), existsSync(join(store, "ext", "player", "stale-bin"))],
			[true, false],
		);
		ok(removeExtension("player", { cwd, scope: "user" }).removed);
		deepStrictEqual(await syncPackBinaries("player", cwd, { root: store }), []);
		strictEqual(existsSync(join(store, "ext", "player")), false);
	});
});

describe("extension keys and aliases", () => {
	it("resolves keys, aliases, reserved defaults, and starts deferred extensions on key press", async (t) => {
		const { bound, refused } = resolveExtensionKeys(
			[
				{ extensionId: "music", keys: [{ key: "Alt+A", action: "toggle", label: "Music" }] },
				{
					extensionId: "radio",
					keys: [
						{ key: "alt+r", action: "play", label: "Radio" },
						{ key: "alt+q", action: "quit", label: "Quit" },
					],
				},
				{
					extensionId: "clock",
					keys: [
						{ key: "alt+r", action: "show", label: "Clock" },
						{ key: "ctrl+k", action: "show", label: "Clock" },
						{ key: "alt+b", action: "show", label: "Clock" },
					],
				},
			],
			new Map([["alt+q", "pancode.app.quit"]]),
			new Map([["b", "the extension workspace"]]),
		);
		deepStrictEqual(bound, [{ extensionId: "music", key: "alt+a", letter: "a", action: "toggle", label: "Music" }]);
		deepStrictEqual(
			refused.map((e) => `${e.extensionId} ${e.reason}`),
			[
				"radio alt+r is also claimed by clock",
				"radio alt+q already runs pancode.app.quit",
				"clock alt+r is also claimed by radio",
				"clock ctrl+k is not an Alt+letter key",
			],
		);

		const row = (extensionId: string, invocation: string, command: string): ExtensionCommandRow => ({
			origin: "extension",
			invocation,
			extensionId,
			scope: "user",
			description: "",
			generation: 1,
			available: true,
			alias: { command },
		});
		const aliases = resolveExtensionAliases(
			[
				row("music", "music", "music"),
				row("shadow", "model", "pick"),
				row("notes", "review", "review"),
				row("a", "twin", "go"),
				row("b", "twin", "go"),
			],
			new Set(["model"]),
			["review"],
		);
		deepStrictEqual(
			aliases.map((e) => `${e.invocation} ${e.available} ${e.reason ?? ""}`.trim()),
			[
				"music true",
				"model false /model is a built-in command; use /ext:shadow:pick",
				"review false /review belongs to an existing prompt template; use /ext:notes:review",
				"twin false /twin is also claimed by b; use /ext:a:go",
				"twin false /twin is also claimed by a; use /ext:b:go",
			],
		);
		const transientRefused = resolveExtensionAliases(
			[{ ...row("notes", "review", "review"), available: false, transient: true }],
			new Set(),
			["Review"],
		);
		strictEqual(transientRefused[0]?.transient, undefined);
		strictEqual(
			resolveExtensionLine("/review", "review", { commands: () => transientRefused } as unknown as OperatorExtensions, [
				{ name: "Review" },
			]),
			null,
		);

		const manager = createKeybindingManagerForTesting({ "pancode.output.cycle": "alt+z", "pancode.leader": [] });
		const settled = settleExtensionKeys(
			[
				{
					extensionId: "music",
					keys: [
						{ key: "alt+o", action: "a", label: "A" },
						{ key: "alt+z", action: "b", label: "B" },
					],
				},
			],
			manager,
		);
		deepStrictEqual([settled.bound.length, settled.refused.length], [0, 2]);

		const env = await extEnv(t, "pancode-ext-key-ondemand-");
		const cwd = installExt(
			env.dir,
			join(env.dir, "workspace"),
			"keyed",
			{ commands: [{ name: "ping", description: "ping" }], keys: [{ key: "alt+k", action: "toggle", label: "Keyed" }] },
			`export default (api) => { api.handle("ping", () => ({ text: "ok" })); api.action("toggle", (e) => ({ text: e.source + ":" + e.key })); };\n`,
		);
		process.chdir(cwd);
		const operator = env.operator(cwd, "s1");
		equal((await operator.reload("startup")).status, "committed");
		equal(operator.entries()[0]?.state, "inactive");
		equal((await operator.action("keyed", { id: "toggle", source: "key", key: "tap" })).text, "key:tap");
		equal(operator.entries()[0]?.state, "ready");
	});
});

test("chat-loop turn hooks carry origin and shared turnId; prompt_submit advisories and turn_start block policies enforce gates", async (t) => {
	// bt-4: turn_start and turn_end share the user row turnId and report operator vs continuation origin.
	const env = await isolatePancodeEnvForTest(t, "pancode-turn-hooks-");
	const workspace = join(env.dir, "workspace");
	installExt(env.dir, workspace, "desk", {
		hooks: [
			{ on: "prompt_submit", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
			{ on: "turn_start", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
			{ on: "turn_end", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
		],
	});
	const events: ExtensionHookEvent[] = [];
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({
		hook: async (_id, event) => {
			events.push(event);
			return { kind: "ok", effects: [] };
		},
		notify: () => {},
	});
	const packages = installed(workspace);
	const opts = { generation: 1, recordReceipt: () => {} };
	const gate = buildExtensionPromptGate(packages, bridge, opts);
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	const context = dispatchStubContext({ settings });
	const connection = settings.connections[0];
	ok(connection);
	settings.routes.main = `${connection.id}/${connection.defaultModel ?? "gpt-4o"}`;
	const entries: SessionEntry[] = [];
	let leaf: string | null = null;
	const session = {
		current: () => ({ id: "origin-session", cwd: env.dir, cwdHash: "origin-repo" }),
		pendingCreate: () => null,
		tree: () => ({ leafId: leaf }),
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
			const row = { ...entry, turnId: `entry-${entries.length + 1}`, timestamp: new Date().toISOString() } as SessionEntry;
			entries.push(row);
			return row;
		},
	} as unknown as SessionContract;
	let prompts = 0;
	const loop = createChatLoop({
		getSettings: () => settings,
		getAutonomy: () => "yolo",
		providers: context.getContract("providers") as ProvidersContract,
		knownConnections: () => new Set([connection.id]),
		session,
		bus: context.bus,
		readSessionEntries: () => entries,
		middleware: createMiddlewareBundle({
			registrations: buildExtensionRuntimeHooks(packages, bridge, opts).registrations,
		}).contract,
		promptSubmit: async ({ typed, text, origin }) => {
			const verdict = await gate.run(typed, typed === text, origin);
			return verdict.kind === "block" ? verdict : { kind: "pass", text };
		},
		createAgent: ((agentOptions: Parameters<NonNullable<CreateChatLoopDeps["createAgent"]>>[0]) => {
			let listener: (event: AgentEvent) => unknown = () => {};
			const state = { ...agentOptions?.initialState, messages: [] as AgentMessage[] };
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
					async prompt() {
						prompts++;
						await listener({ type: "agent_start" });
						await listener({ type: "turn_start" });
						if (prompts === 1)
							context.bus.emit("safety.tool_budget_exceeded", {
								tool: "bash",
								callsThisTurn: 60,
								softBudget: 60,
								hardCeiling: 75,
								interrupted: false,
								at: Date.now(),
							});
						const message = {
							role: "assistant",
							content: [{ type: "text", text: "fixture reply" }],
							stopReason: "stop",
							timestamp: Date.now(),
						} as AgentMessage;
						state.messages.push(message);
						await listener({ type: "message_end", message } as AgentEvent);
						await listener({ type: "agent_end", messages: [message] });
					},
				},
			};
		}) as unknown as NonNullable<CreateChatLoopDeps["createAgent"]>,
	});
	try {
		await loop.submit("advance the desk");
		await loop.whenSettled();
	} finally {
		loop.dispose();
		await loop.whenSettled();
	}
	const userRows = entries.filter((e) => e.kind === "message" && e.role === "user").map((e) => e.turnId);
	strictEqual(userRows.length, 2);
	const [opTurn, contTurn] = userRows;
	ok(opTurn && contTurn && opTurn !== contTurn);
	const op = { origin: "operator" as const };
	const cont = { origin: "continuation" as const, continuation: { index: 0, cap: TURN_CONTINUATION_CAP } };
	deepStrictEqual(
		events.map(({ model: _m, ...event }: ExtensionHookEvent & { model?: unknown }) => event),
		[
			{ point: "prompt_submit", ...op },
			{ point: "turn_start", turnId: opTurn, ...op },
			{ point: "turn_end", turnId: opTurn, outcome: "completed", ...op },
			{ point: "prompt_submit", ...cont },
			{ point: "turn_start", turnId: contTurn, ...cont },
			{ point: "turn_end", turnId: contTurn, outcome: "completed", ...cont },
		],
	);

	// WTF-P F13: prompt_submit notify_operator becomes a keyed advisory, not a host notice.
	bridge.bind({
		hook: async () => ({
			kind: "ok",
			effects: [{ kind: "notify_operator", key: "guard", message: "write guard armed" }],
		}),
		notify: () => {},
	});
	const verdict = await gate.run("/desk:map", true);
	deepStrictEqual(verdict.notices, []);
	deepStrictEqual(verdict.advisories, [{ text: "desk: write guard armed", key: "desk:guard" }]);

	// Astra r6-1: turn_start block policy fails closed; turn_end cannot declare block; after_tool annotates.
	const blockManifest = {
		id: "desk",
		name: "Desk",
		version: "1.0.0",
		description: "Checks every turn",
		runtime: {
			...runtimeV2,
			hooks: [
				{ on: "turn_start", timeoutMs: 1000, onError: "block" },
				{ on: "turn_end", timeoutMs: 1000 },
				{ on: "after_tool", timeoutMs: 1000, onError: "block" },
			],
		},
	};
	deepStrictEqual(parseExtensionManifest(blockManifest, "/pkg/pancode-extension.json").diagnostics, []);
	const turnEndBlock = structuredClone(blockManifest);
	(turnEndBlock.runtime.hooks as unknown[])[1] = { on: "turn_end", timeoutMs: 1000, onTimeout: "block" };
	ok(
		parseExtensionManifest(turnEndBlock, "/pkg/pancode-extension.json").diagnostics.some(
			(d) =>
				d.type === "error" &&
				d.message.includes("runtime.hooks[1].onTimeout cannot be block at turn_end, which runs after the turn"),
		),
	);
	removeExtension("desk", { cwd: workspace, scope: "user" });
	installExt(env.dir, workspace, "desk", blockManifest.runtime, undefined, { sourceDir: "src-desk-block" });
	const notices: string[] = [];
	const outcomes: string[] = [];
	const blockBridge = createExtensionRuntimeHookBridge();
	blockBridge.bind({ hook: async () => ({ kind: "error", message: "boom" }), notify: (text) => notices.push(text) });
	const { registrations } = buildExtensionRuntimeHooks(installed(workspace), blockBridge, {
		generation: 1,
		recordReceipt: (r) => outcomes.push(`${r.extension?.id}:${r.hook}:${r.outcome}:${r.effectKinds ?? []}`),
	});
	const turns = createTurnMiddleware({
		state: createTurnState("off"),
		middleware: createMiddlewareBundle({ registrations }).contract,
		middlewareToolChoice: createMiddlewareToolChoiceControl(),
		emitNotice: () => {},
		emitFooterNotice: () => {},
	});
	const agentRt = {
		wireModelId: "faux",
		runtimeResolution: {},
		agent: { state: { tools: [], messages: [] } },
	} as unknown as AgentRuntime;
	const reason = "extension desk turn_start hook failed: boom; the gate fails closed";
	deepStrictEqual((await turns.awaitTurnStart(agentRt, "write the intro")).refusal, reason);
	deepStrictEqual(notices, ["extension desk: turn_start hook failed: boom; it fails closed"]);
	deepStrictEqual(outcomes, ["desk:turn_start:runtime-failed:block_turn"]);
	const afterTool = registrations.find((r) => r.hooks.includes("after_tool"));
	const ran = "after_tool hook failed: boom; the tool already ran, so its result carries this warning";
	deepStrictEqual(
		await afterTool?.evaluateAsync?.({ hook: "after_tool", toolName: "read", metadata: { resultKind: "ok" } }),
		[{ kind: "annotate_tool_result", message: `extension desk ${ran}`, severity: "warn" }],
	);
	deepStrictEqual(notices.at(-1), `extension desk: ${ran}`);
	blockBridge.bind(null);
	deepStrictEqual(
		(await turns.awaitTurnStart(agentRt, "write the intro")).refusal,
		reason.replace("failed: boom", "has no running runtime"),
	);
});

function sessionRegistry(cwd: string): ToolRegistry {
	const registry = createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => "default" });
	registry.register({
		name: "read",
		description: "Read a file",
		parameters: Type.Object({ path: Type.String() }),
		baseActionClass: "read",
		run: async () => ({ kind: "ok", output: "" }),
	});
	registry.register(createGatewayTool({ registry }));
	return registry;
}

const anthropic: EngineModel = {
	id: "claude-fixture",
	name: "Fixture",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10000,
	maxTokens: 1000,
};

async function wire(tools: AgentTool[], rounds: readonly (ToolRound | undefined)[]) {
	const controlled = applyToolRounds(
		anthropic,
		{ messages: [{ role: "user" as const, content: "advance", timestamp: 0 }], tools },
		{ apiKey: "fixture" },
		rounds,
	);
	let body: { tools?: unknown; tool_choice?: unknown } | undefined;
	await engineStreamSimple(anthropic, controlled.context, {
		...controlled.options,
		onPayload: async (payload, current) => {
			body = structuredClone((await controlled.options?.onPayload?.(payload, current)) ?? payload) as typeof body;
			throw new Error("captured before network I/O");
		},
	}).result();
	ok(body);
	return body;
}

test("promoted tools: manifest caps, require_tool rules, direct attachment, wire pinning, reload cap, and worker exclusion", async (t) => {
	const promoted = runtime({ promote: ["next_step", "gate"] });
	deepStrictEqual(promoted.promote, ["next_step", "gate"]);
	const plain = runtime({});
	ok(!("promote" in plain) && !("promote" in capabilityEnvelope(plain)));
	notEqual(envelopeDigest(capabilityEnvelope(promoted)), envelopeDigest(capabilityEnvelope(plain)));
	deepStrictEqual(envelopeGrowth(capabilityEnvelope(plain), capabilityEnvelope(promoted)), [
		"attaches tool schemas to every request: next_step, gate",
	]);
	deepStrictEqual(envelopeGrowth(capabilityEnvelope(promoted), capabilityEnvelope(plain)), []);
	equal(RUNTIME_V2_LIMITS.promotedTools, 4);
	for (const [fn, re] of [
		[() => runtime({ promote: ["missing"] }), /runtime\.promote\[0\] 'missing' is not a declared runtime tool/u],
		[() => runtime({ promote: ["gate", "gate"] }), /runtime\.promote lists a tool twice/u],
		[
			() => runtime({ promote: ["next_step", "status", "gate", "record", "archive"] }),
			/runtime\.promote allows at most 4 entries/u,
		],
		[
			() =>
				parseExtensionRuntimeV2({
					...runtimeV2,
					tools: [tool("wide", "w".repeat(1000)), { ...tool("deep"), description: "d".repeat(1000) }].map((e) => ({
						...e,
						inputSchema: { type: "object", properties: { note: { type: "string", description: "n".repeat(1100) } } },
					})),
					promote: ["wide"],
				}),
			/'wide' would attach \d+ bytes of description and input schema to every request; a promoted tool allows at most 2048/u,
		],
	] as const) {
		throws(fn, re);
	}

	const decl = runtime({ promote: ["next_step"] });
	const reqTool = (toolName: string) =>
		parseExtensionHookResult({ effects: [{ kind: "require_tool", toolName }] }, decl, "turn_start", "desk");
	deepStrictEqual(reqTool("extension_desk__next_step").effects, [
		{ kind: "require_tool", toolName: "extension_desk__next_step" },
	]);
	throws(
		() => reqTool("extension_desk__status"),
		/effects\[0\]\.toolName extension_desk__status is not promoted, so no request can require it; list status under runtime\.promote/u,
	);
	throws(
		() => reqTool("next_step"),
		/effects\[0\]\.toolName 'next_step' is this package's tool extension_desk__next_step; name it in full/u,
	);
	for (const outside of ["read", "extension_other__status", "mcp_files__list"])
		deepStrictEqual(reqTool(outside).effects, [{ kind: "require_tool", toolName: outside }]);

	// Attachment, gateway refusal, signature determinism, and wire tool_choice pinning.
	const env = await isolatePancodeEnvForTest(t, "pancode-promoted-tools-");
	const cwd = join(env.dir, "workspace");
	installExt(env.dir, cwd, "desk", {
		tools: [tool("next_step"), tool("status")],
		promote: ["next_step"],
		hooks: [{ on: "after_tool", tools: ["write"], timeoutMs: 1000 }],
	});
	const packages = installed(cwd);
	const bridge = createExtensionRuntimeHookBridge();
	const specs = buildExtensionRuntimeToolSpecs(packages, bridge);
	deepStrictEqual(
		specs.map((s) => [s.name, s.placement]),
		[
			["extension_desk__next_step", "direct"],
			["extension_desk__status", "gateway"],
		],
	);
	const admission = ({ name, description, parameters, baseActionClass, executionMode, metadata }: ToolSpec) => ({
		name,
		description,
		parameters,
		baseActionClass,
		executionMode,
		metadata,
	});
	const [unpromoted] = buildExtensionRuntimeToolSpecs(
		packages.map((e) => {
			const { promote: _p, ...rest } = e.runtimeV2 ?? { promote: [] };
			return e.runtimeV2 ? { ...e, runtimeV2: rest as NonNullable<typeof e.runtimeV2> } : e;
		}),
		bridge,
	);
	ok(specs[0] && unpromoted);
	equal(unpromoted.placement, "gateway");
	deepStrictEqual(admission(specs[0]), admission(unpromoted));

	const registry = sessionRegistry(cwd);
	for (const spec of specs) registry.register(spec);
	const tools = resolveAgentTools({ registry });
	deepStrictEqual(
		tools.map((e) => e.name),
		["extension_desk__next_step", "gateway", "read"],
	);
	deepStrictEqual(
		registry.listGateway().map((s) => s.name),
		["extension_desk__status"],
	);
	const viaGateway = await registry.invoke({
		tool: "gateway",
		args: { op: "call", capability: "extension_desk__next_step", args: {} },
	});
	ok(viaGateway.kind === "ok" && viaGateway.result.kind === "error");
	match(
		viaGateway.result.message,
		/"extension_desk__next_step" is a direct tool with an attached schema; call it directly/u,
	);
	deepStrictEqual(
		directSurfaceNames(["extension_desk__next_step", "gateway", "read"], new Set(["extension_desk__next_step"])),
		["extension_desk__next_step", "gateway", "read"],
	);

	const sig = toolSignatureFromState(tools);
	equal(toolSignatureFromState(resolveAgentTools({ registry })), sig);
	const reordered = sessionRegistry(cwd);
	for (const spec of [...specs].reverse()) reordered.register(spec);
	equal(toolSignatureFromState(resolveAgentTools({ registry: reordered })), sig);

	const control = createMiddlewareToolChoiceControl();
	const free = await wire(tools, []);
	equal(free.tool_choice, undefined);
	const returned = parseExtensionHookResult(
		{ effects: [{ kind: "require_tool", toolName: "extension_desk__next_step" }] },
		packages[0]?.runtimeV2 ?? runtime({}),
		"turn_start",
		"desk",
	);
	control.apply((returned.effects ?? []).flatMap((e) => (e.kind === "require_tool" ? [e] : [])));
	const choice = control.current();
	ok(choice.kind === "required");
	const pinned = await wire(tools, [{ kind: "required", toolName: choice.toolName }]);
	deepStrictEqual(pinned.tool_choice, { type: "tool", name: "extension_desk__next_step" });
	equal(JSON.stringify(pinned.tools), JSON.stringify(free.tools));
	equal(toolSignatureFromState(tools), sig);
	control.toolStarted("extension_desk__next_step", {});
	deepStrictEqual(control.current(), { kind: "auto" });
	equal(
		(
			await wire(resolveAgentTools({ registry, allowedTools: ["read", "gateway"] as never }), [
				{ kind: "required", toolName: "extension_desk__next_step" },
			])
		).tool_choice,
		undefined,
	);

	// Worker evaluator never receives require_tool for a session's runtime tool.
	bridge.bind({
		hook: async () => ({ kind: "ok", effects: [{ kind: "require_tool", toolName: "extension_desk__next_step" }] }),
		notify: () => {},
	});
	const hooks = buildExtensionRuntimeHooks(packages, bridge, { generation: 1, recordReceipt: () => {} });
	const [reg] = hooks.registrations;
	const worker = hooks.workerEvaluators.get(reg?.id ?? "");
	ok(reg?.evaluateAsync && worker);
	const hookInput = { hook: "after_tool" as const, toolName: "write", metadata: { resultKind: "ok" } };
	deepStrictEqual(await reg.evaluateAsync(hookInput), [{ kind: "require_tool", toolName: "extension_desk__next_step" }]);
	deepStrictEqual(await worker(hookInput), []);

	// Reload generation stability and session cap of 8 promoted tools.
	const bundle = createExtensionsBundle(
		{ bus: {} as DomainContext["bus"], getContract: () => undefined },
		{ servedPlugins: readServedPlugins, cwd: () => cwd },
	);
	bundle.extension.start();
	t.after(() => bundle.extension.stop?.());
	const lines: string[] = [];
	const coordinator = createExtensionReloadCoordinator({
		extensions: bundle.contract,
		middleware: middlewareOwner(createMiddlewareBundle()),
		cwd: () => cwd,
		recordReceipt: () => {},
		report: (line) => lines.push(line),
		runtimeHooks: createExtensionRuntimeHookBridge(),
	});
	equal(coordinator.applyBoot().status, "committed");
	const reloadReg = sessionRegistry(cwd);
	coordinator.attachRuntimeTools(reloadReg);
	const attached = () =>
		resolveAgentTools({ registry: reloadReg })
			.map((e) => e.name)
			.filter((n) => n.startsWith("extension_"));
	const reloadSig = () => toolSignatureFromState(resolveAgentTools({ registry: reloadReg }));
	deepStrictEqual(attached(), ["extension_desk__next_step"]);
	const booted = reloadSig();
	equal(coordinator.reload().status, "committed");
	equal(reloadSig(), booted);

	const four = ["one", "two", "three", "four"];
	for (const id of ["alpha", "zeta"]) installExt(env.dir, cwd, id, { tools: four.map((n) => tool(n)), promote: four });
	equal(coordinator.reload().status, "committed");
	equal(RUNTIME_V2_LIMITS.promotedToolsPerSession, 8);
	deepStrictEqual(
		attached(),
		[
			...four.map((n) => `extension_alpha__${n}`),
			"extension_desk__next_step",
			...four.slice(0, 3).map((n) => `extension_zeta__${n}`),
		].sort(),
	);
	ok(reloadReg.listGateway().some((s) => s.name === "extension_zeta__four"));
	ok(
		lines.some((l) =>
			/promoted tool extension_zeta__four stays behind the gateway: a session attaches at most 8 promoted tools/u.test(l),
		),
		lines.join("\n"),
	);
	notEqual(reloadSig(), booted);
	for (const id of ["alpha", "zeta"]) disableExtension(id, { cwd });
	equal(coordinator.reload().status, "committed");
	deepStrictEqual(attached(), ["extension_desk__next_step"]);
	equal(reloadSig(), booted);
});

interface Call {
	file: string;
	args: string[];
	options: RunCommandVectorOptions;
	answers: string | null;
}

const cmdResult = (partial: Partial<SafeCommandResult>): SafeCommandResult => ({
	file: "pancode",
	args: [],
	cwd: "/w",
	stdout: "",
	stderr: "",
	exitCode: 0,
	signal: null,
	aborted: false,
	timedOut: false,
	outputCapped: false,
	durationMs: 1,
	...partial,
});

const sourceEnv = { PATH: "/bin", SECRET_TOKEN: "x" };
const depth = (value: string) => ({ ...sourceEnv, [EXTENSION_RUN_DEPTH_ENV]: value });
const yolo = { autonomy: ["default", "yolo"] } as const;
const runError = (code: ExtensionRunError["code"], message?: RegExp) => (error: ExtensionRunError) =>
	error.code === code && (!message || message.test(error.message));

type RunHarnessOptions = Partial<Omit<ExtensionRunServiceDeps, "ceilings">> & {
	ceilings?: Partial<ExtensionRunCeilings>;
};
function harness(t: TestContext, { ceilings, spawn, ...overrides }: RunHarnessOptions = {}) {
	const tempRoot = runScratchDir(t, "run-service-");
	const calls: Call[] = [];
	const service = createExtensionRunService({
		ceilings: { maxConcurrent: 2, autonomy: ["default"], maxCostUsd: 2, maxTimeoutSeconds: 600, ...ceilings },
		launch: { file: "node", args: ["/pancode.js"], env: { PANCODE_SELF: "1" } },
		sourceEnv,
		envPolicy: { connections: [], passEnv: [] },
		yoloRefusal: () => null,
		resolvePlace: (place) =>
			place === "workspace"
				? { cwd: "/w", workspaceRoot: "/w" }
				: "path" in place
					? { cwd: place.path, workspaceRoot: place.path, envPolicy: { connections: [], passEnv: ["PLACE_ONLY"] } }
					: { cwd: `/t/${place.worktree}`, workspaceRoot: "/t" },
		tempRoot,
		...overrides,
		spawn: (file, args, options = {}) => {
			const idx = args.indexOf("--answers");
			calls.push({
				file,
				args: [...args],
				options,
				answers: idx >= 0 ? readFileSync(args[idx + 1] as string, "utf8") : null,
			});
			if (spawn) return spawn(file, args, options);
			return new Promise((resolve) => {
				const emit = (text: string) => options.output?.onStdout?.(Buffer.from(text));
				const finish = (partial: Partial<SafeCommandResult>) => resolve(cmdResult(partial));
				const prompt = args.at(-1);
				if (prompt === "hang")
					return void options.signal?.addEventListener("abort", () => finish({ aborted: true, exitCode: null }));
				if (prompt === "flood") {
					for (let i = 0; i < 5000; i += 1) emit(`{"type":"tick","n":${i}}\n`);
					emit('{"type":"run_end","outcome":"succeeded","exitCode":0}\n');
					return void setImmediate(() => finish({}));
				}
				emit('{"type":"session","id":"s1"}\nnot json\n{"type":"turn_');
				setImmediate(() => {
					emit('end","text":"hi"}\n{"type":"run_end","outcome":"succeeded","exitCode":0}');
					finish({});
				});
			});
		},
	});
	t.after(() => service.dispose());
	return { service, calls, tempRoot };
}

const base = { prompt: "do it", connection: "openai-codex", model: "gpt-6-luna", timeoutSeconds: 60 };

describe("extension run service", () => {
	it("launches stream-json runs, enforces ceilings, yolo, depth, scope, read-only, answers, and frame window", async (t) => {
		const h = harness(t);
		const { id } = await h.service.start({ ...base, thinking: "high", answers: "yes\n", cwd: { worktree: "a1" } });
		const end = await h.service.wait(id);
		deepStrictEqual([end.outcome, end.end?.type], ["succeeded", "run_end"]);
		const call = h.calls[0] as Call;
		deepStrictEqual(call.args.slice(0, 6), [
			"/pancode.js",
			"run",
			"--cwd",
			"/t/a1",
			"--route",
			"main=openai-codex/gpt-6-luna",
		]);
		equal(call.args[call.args.indexOf("--max-cost-usd") + 1], "2");
		deepStrictEqual(call.args.slice(-4), ["--output-format", "stream-json", "--", "do it"]);
		deepStrictEqual(
			[
				call.answers,
				call.options.timeoutMs,
				call.options.env?.SECRET_TOKEN,
				call.options.env?.PANCODE_SELF,
				readdirSync(h.tempRoot).length,
			],
			["yes\n", 90_000, undefined, "1", 0],
		);
		const page = await h.service.frames(id, { cursor: 0, limit: 2 });
		deepStrictEqual(
			page.frames.map((f) => f.type),
			["session", "turn_end"],
		);
		const rest = await h.service.frames(id, { cursor: page.next });
		deepStrictEqual([rest.frames[0]?.type, rest.done], ["run_end", true]);

		// Slow reader dropped-frame accounting.
		const floodId = (await h.service.start({ ...base, prompt: "flood" })).id;
		await h.service.wait(floodId);
		const fp = await h.service.frames(floodId, { cursor: 0, limit: 1 });
		ok(fp.dropped > 0);
		equal(fp.next, fp.dropped + 1);

		// Ceilings, busy limit, cancel.
		const c = harness(t, { ceilings: { maxConcurrent: 1 } });
		await rejects(c.service.start({ ...base, autonomy: "yolo" }), runError("refused"));
		await rejects(c.service.start({ ...base, timeoutSeconds: 601 }), /timeoutSeconds/u);
		await rejects(c.service.start({ ...base, connection: "--evil" }), /connection/u);
		const hung = await c.service.start({ ...base, prompt: "hang", maxCostUsd: 50 });
		equal((c.calls[0] as Call).args[(c.calls[0] as Call).args.indexOf("--max-cost-usd") + 1], "2");
		await rejects(c.service.start(base), runError("busy"));
		await c.service.cancel(hung.id);
		equal((await c.service.wait(hung.id)).outcome, "canceled");

		// Yolo gate refusal & contained yolo.
		await rejects(
			harness(t, { ceilings: yolo, yoloRefusal: () => "yolo is not contained here" }).service.start({
				...base,
				autonomy: "yolo",
			}),
			/not contained/u,
		);
		const yh = harness(t, { ceilings: yolo });
		await yh.service.wait((await yh.service.start({ ...base, autonomy: "yolo" })).id);
		ok((yh.calls[0] as Call).args.includes("yolo"));
		equal((yh.calls[0] as Call).options.env?.PANCODE_YOLO_CONFINEMENT, "contained");

		// Run depth enforcement + tool-env-controls non-downgrade.
		const nested = harness(t, { sourceEnv: depth("1") });
		await nested.service.wait((await nested.service.start(base)).id);
		equal(nested.calls[0]?.options.env?.PANCODE_EXTENSION_RUN_DEPTH, "2");
		for (const [val, re] of [
			["2", /2 extension runs deep/u],
			["-5", /invalid PANCODE_EXTENSION_RUN_DEPTH/u],
			["abc", /invalid PANCODE_EXTENSION_RUN_DEPTH/u],
		] as const) {
			const blocked = harness(t, { sourceEnv: depth(val) });
			await rejects(blocked.service.start(base), runError("refused", re), val);
			equal(blocked.calls.length, 0, val);
		}
		const prevDepth = process.env[EXTENSION_RUN_DEPTH_ENV];
		try {
			for (const [parent, supplied, expected] of [
				[undefined, undefined, undefined],
				[undefined, "1", "1"],
				["1", undefined, "1"],
				["1", "0", "1"],
				["1", "2", "2"],
				["1", "-5", "2"],
				["2", undefined, "2"],
				["2", "1", "2"],
			] as const) {
				if (parent === undefined) delete process.env[EXTENSION_RUN_DEPTH_ENV];
				else process.env[EXTENSION_RUN_DEPTH_ENV] = parent;
				equal(
					applyToolEnvControls(supplied === undefined ? {} : { [EXTENSION_RUN_DEPTH_ENV]: supplied })[
						EXTENSION_RUN_DEPTH_ENV
					],
					expected,
				);
			}
		} finally {
			if (prevDepth === undefined) delete process.env[EXTENSION_RUN_DEPTH_ENV];
			else process.env[EXTENSION_RUN_DEPTH_ENV] = prevDepth;
		}

		// Request scope cancellation.
		const sc = harness(t);
		const scope = createExtensionRequestScope();
		const sid = (await sc.service.start({ ...base, prompt: "hang" }, scope)).id;
		const waiting = sc.service.frames(sid, { cursor: Number.NaN, limit: Number.NaN, waitMs: 30_000 }, scope);
		await scope.end();
		const sp = await waiting;
		deepStrictEqual([sp.next, sp.dropped, (await sc.service.wait(sid)).outcome], [0, 0, "canceled"]);

		// Pre-flight refusal(), answers validation, and read-only enforcement.
		const ro = harness(t, { ceilings: yolo, readOnly: () => true });
		const gated = harness(t, { ceilings: yolo, yoloRefusal: () => "yolo is not contained here" });
		const deep = harness(t, { sourceEnv: depth("2") });
		const pre = harness(t);
		equal(await pre.service.refusal(), null);
		match((await pre.service.refusal({ autonomy: "yolo" })) ?? "", /does not allow autonomy yolo/u);
		equal(await gated.service.refusal({ autonomy: "yolo" }), "yolo is not contained here");
		match((await ro.service.refusal()) ?? "", /read-only session/u);
		equal(await ro.service.refusal({ readOnly: true }), null);
		match((await deep.service.refusal()) ?? "", /2 extension runs deep/u);
		equal(await pre.service.refusal({ answers: "answers: []\n" }), null);
		match((await pre.service.refusal({ answers: "answers: 5\n" })) ?? "", /answers/u);
		match((await pre.service.refusal({ answers: "x".repeat(65 * 1024) })) ?? "", /exceed 64 KiB/u);
		await rejects(pre.service.start({ ...base, answers: "x".repeat(65 * 1024) }), /exceed 64 KiB/u);
		equal(pre.calls.length + gated.calls.length + deep.calls.length + ro.calls.length, 0);
		await rejects(ro.service.start(base), runError("refused"));
		await rejects(ro.service.start({ ...base, readOnly: true, autonomy: "yolo" }), runError("refused"));
		const roRun = await ro.service.start({ ...base, readOnly: true });
		equal((await ro.service.wait(roRun.id)).outcome, "succeeded");
		ok((ro.calls[0] as Call).args.includes("--read-only"));
	});

	it("validates run homes, digests them after completion, and enforces runs.command", async (t) => {
		const root = runScratchDir(t, "run-home-");
		const read: Array<[string, string]> = [];
		const homes: ExtensionRunHomes = {
			writeRoots: [root],
			env: (home) => ({ PANCODE_DATA_DIR: join(home, "data") }),
			digest: (home, cwd) => {
				read.push([home, cwd]);
				return {
					sessionId: "s1",
					gates: { reached: [], interviews: 0, answered: 0, unscripted: 0, unanswered: 0 },
					refusals: { hookBlocks: 0, toolRefusals: 0 },
					loopGuardBlocks: 0,
					tokens: null,
				};
			},
		};
		await rejects(
			harness(t).service.start({ ...base, home: join(root, "a") }),
			/home needs a write root the operator granted/u,
		);
		const h = harness(t, { sourceEnv: { ...sourceEnv, PLACE_ONLY: "p", PANCODE_REQUIRE_HOME_PREFIX: "1" }, homes });
		writeFileSync(join(root, "file"), "");
		const outside = runScratchDir(t, "run-home-outside-");
		const escapeLink = join(root, "escape");
		symlinkSync(join(outside, "sub"), escapeLink);
		const symlinkedHome = join(root, "symlinked-home");
		mkdirSync(symlinkedHome, { mode: 0o755 });
		symlinkSync(outside, join(symlinkedHome, "data"));
		for (const [home, re] of [
			["rel", /home must be an absolute path/u],
			[tmpdir(), /outside every path the operator granted/u],
			[join(root, "file"), /is not a directory/u],
			[`${escapeLink}/..`, /outside every path/u],
			[symlinkedHome, /not a plain directory/u],
		] as const) {
			await rejects(h.service.start({ ...base, home }), re);
		}
		const project = join(root, "project");
		const home = join(root, "e1", "home");
		mkdirSync(home, { recursive: true, mode: 0o755 });
		chmodSync(home, 0o755);
		const { id } = await h.service.start({ ...base, cwd: { path: project }, home });
		if (process.platform !== "win32") equal(statSync(home).mode & 0o777, 0o700);
		for (const role of ["data", "state", "cache"]) {
			ok(existsSync(join(home, role)), role);
			if (process.platform !== "win32") equal(statSync(join(home, role)).mode & 0o777, 0o700, role);
		}
		const call = h.calls[0] as Call;
		deepStrictEqual(
			[
				call.args[call.args.indexOf("--cwd") + 1],
				call.options.env?.PANCODE_DATA_DIR,
				call.options.env?.PANCODE_REQUIRE_HOME_PREFIX,
				call.options.env?.PLACE_ONLY,
			],
			[project, join(home, "data"), undefined, "p"],
		);
		equal((await h.service.wait(id)).outcome, "succeeded");
		equal((await h.service.digest(id)).sessionId, "s1");
		deepStrictEqual(read, [[home, project]]);
		const plain = await h.service.start(base);
		await h.service.wait(plain.id);
		equal(h.calls[1]?.options.env?.PLACE_ONLY, undefined);
		await rejects(h.service.digest(plain.id), /started without a home/u);

		// runs.command
		const req = { extension: "desk", command: "status", timeoutSeconds: 30 };
		await rejects(harness(t).service.command(req), /does not declare runs\.commands/u);
		const cmdH = harness(t, { ceilings: { commands: true }, homes: { ...homes, digest: () => assert.fail("not read") } });
		await rejects(cmdH.service.command({ ...req, extension: "--evil" }), /extension must be/u);
		await rejects(cmdH.service.command({ ...req, timeoutSeconds: 601 }), /timeoutSeconds/u);
		const cmdHome = join(root, "cmd-home");
		const cmdAns = await cmdH.service.command({ ...req, cwd: { path: root }, home: cmdHome });
		equal(cmdAns.exitCode, 0);
		match(cmdAns.stdout, /"type":"run_end"/u);
		const c0 = cmdH.calls[0] as Call;
		deepStrictEqual(c0.args, ["/pancode.js", "extensions", "run", "desk", "status", "--json"]);
		deepStrictEqual(
			[
				c0.options.cwd,
				c0.options.timeoutMs,
				c0.options.env?.PANCODE_DATA_DIR,
				c0.options.env?.PANCODE_EXTENSION_RUN_DEPTH,
				c0.options.env?.SECRET_TOKEN,
			],
			[root, 30_000, join(cmdHome, "data"), "1", undefined],
		);
		const deepCmd = harness(t, { ceilings: { commands: true }, sourceEnv: depth("2") });
		await rejects(deepCmd.service.command(req), /runs\.command: .*2 extension runs deep/u);
		equal(deepCmd.calls.length, 0);
	});
});

describe("runs, long commands, verbs and path grants", () => {
	const driveRt = (extra: Record<string, unknown>) =>
		parseExtensionRuntimeV2({ ...runtimeV2, commands: [{ name: "drive", description: "drive" }], ...extra });
	const runs = { runs: { maxTimeoutSeconds: 600 } };
	const verb = (paths: unknown, svc: Record<string, unknown> = runs) =>
		driveRt({ services: svc, cli: [{ verb: "go", command: "drive", summary: "go", ...(paths ? { paths } : {}) }] });

	it("validates manifest dependencies, command output limits, and envelope growth", () => {
		const longCmd = { commands: [{ name: "drive", description: "drive", long: true, timeoutMs: 3_600_000 }] };
		for (const [fn, re] of [
			[() => driveRt(longCmd), /long.*needs runtime\.services\.runs/u],
			[() => driveRt({ commands: [{ name: "drive", description: "drive", timeoutMs: 3_600_000 }] }), /timeoutMs/u],
			[() => driveRt({ services: { claims: true } }), /claims.*services\.verify/u],
			[() => driveRt({ cli: [{ verb: "go", command: "missing", summary: "go" }] }), /runtime\.cli/u],
			[() => driveRt({ cli: [{ verb: "Go", command: "drive", summary: "go" }] }), /runtime\.cli\[0\]\.verb/u],
			[() => verb([{ flag: "--cwd", access: "read" }]), /cannot name a path grant/u],
			[
				() =>
					verb([
						{ flag: "--a", access: "read" },
						{ flag: "--a", access: "write" },
					]),
				/repeats '--a'/u,
			],
			[() => verb([{ flag: "out", access: "read" }]), /paths\[0\]\.flag/u],
			[() => verb([{ flag: "--a", access: "exec" }]), /paths\[0\]\.access/u],
			[() => verb(Array.from({ length: 9 }, (_, i) => ({ flag: `--f${i}`, access: "read" }))), /paths/u],
		] as const) {
			throws(fn, re);
		}
		equal(driveRt({ ...longCmd, services: runs }).commands[0]?.timeoutMs, 3_600_000);
		equal(driveRt({ services: { worktrees: true } }).services?.worktrees, true);
		deepStrictEqual(driveRt({ services: runs }).services?.runs?.autonomy, ["default"]);
		deepStrictEqual(verb([{ flag: "--out", access: "write" }]).cli?.[0]?.paths, [{ flag: "--out", access: "write" }]);
		equal(verb(undefined).cli?.[0]?.paths, undefined);

		const decl = driveRt({});
		const longText = "x".repeat(40_000);
		equal(parseExtensionOutputV2({ text: longText, stderr: "note" }, decl, "command").text, longText);
		for (const origin of ["tool", "observation", "action"] as const) {
			throws(() => parseExtensionOutputV2({ text: longText }, decl, origin), /text/u, origin);
			throws(() => parseExtensionOutputV2({ text: "ok", stderr: "note" }, decl, origin), /only a command/u);
		}
		throws(
			() => parseExtensionOutputV2({ text: "y".repeat(RUNTIME_V2_LIMITS.commandTextChars + 1) }, decl, "command"),
			/text/u,
		);

		const grown = capabilityEnvelope(
			driveRt({
				commands: [{ name: "drive", description: "drive", long: true }],
				services: { ...runs, worktrees: true },
				cli: [{ verb: "drive-it", command: "drive", summary: "drive" }],
			}),
		);
		const growth = envelopeGrowth(capabilityEnvelope(decl), grown);
		for (const re of [/headless PanCode runs/u, /git worktrees/u, /long-running commands: drive/u, /drive-it/u])
			ok(
				growth.some((l) => re.test(l)),
				`${re} in ${JSON.stringify(growth)}`,
			);
		deepStrictEqual(envelopeGrowth(grown, grown), []);

		const cmds = { runs: { maxTimeoutSeconds: 600, commands: true } };
		equal(verb(undefined, cmds).services?.runs?.commands, true);
		const vGrowth = envelopeGrowth(
			capabilityEnvelope(verb(undefined)),
			capabilityEnvelope(verb([{ flag: "--out", access: "write" }], cmds)),
		);
		for (const re of [/pancode go --out \(write\)/u, /installed extensions' commands/u])
			ok(vGrowth.some((l) => re.test(l)));
	});

	it("resolves verb path grants, refuses forbidden roots, and creates/releases write roots", async (t) => {
		const declared = [
			{ flag: "--in", access: "read" as const },
			{ flag: "--out", access: "write" as const },
		];
		const env = await isolatePancodeEnvForTest(t, "pancode-grants-");
		const realDir = realpathSync(env.dir);
		const ws = join(realDir, "ws");
		mkdirSync(join(ws, ".pancode"), { recursive: true });
		mkdirSync(join(ws, "sub"));
		writeFileSync(join(ws, "in.txt"), "");
		writeFileSync(join(ws, "file"), "");
		gitInit(ws);

		deepStrictEqual(
			resolvePathGrants(declared, ["--in", "in.txt", "--json", "--out", "o", "--", "--in", "x"], ws).map(
				({ flag, access, path: p, exists }) => [flag, access, p, exists],
			),
			[
				["--in", "read", join(ws, "in.txt"), true],
				["--out", "write", join(ws, "o"), false],
			],
		);
		deepStrictEqual(resolvePathGrants(declared, ["--in"], ws), []);
		deepStrictEqual(resolvePathGrants(declared, ["--other", "/"], ws), []);

		process.env.HOME = join(env.dir, "home");
		mkdirSync(process.env.HOME);
		const other = join(realDir, "other-project");
		mkdirSync(join(other, ".pancode"), { recursive: true });
		symlinkSync(join(env.dir, "config", "sub"), join(ws, "config-link"));
		symlinkSync(join(ws, "loop"), join(ws, "loop"));
		const safeTarget = join(realDir, "safe-dir");
		mkdirSync(join(safeTarget, "sub"), { recursive: true });
		symlinkSync(join(safeTarget, "sub"), join(ws, "safe-link"));

		const refusal = (argv: string[], from = ws): string => {
			try {
				resolvePathGrants(declared, argv, from);
			} catch (error) {
				ok(error instanceof PathGrantError);
				return `${error.flag} ${error.value}: ${error.message}`;
			}
			return "granted";
		};
		for (const [argv, from, re] of [
			[["--in", "/"], ws, /^--in \/: cannot grant the filesystem root$/u],
			[["--in", join(env.dir, "config", "x")], ws, /overlaps PanCode-managed path/u],
			[["--out", env.dir], ws, /overlaps PanCode-managed path/u],
			[["--out", ".pancode/out"], ws, /overlaps PanCode-managed path .*\.pancode$/u],
			[["--out", "../.pancode"], join(ws, "sub"), /overlaps PanCode-managed path/u],
			[["--out", join(other, ".pancode", "out")], ws, /overlaps PanCode-managed path/u],
			[["--out", other], ws, /overlaps PanCode-managed path/u],
			[["--in", "config-link/.."], ws, /overlaps PanCode-managed path/u],
			[["--in", "loop"], ws, /cannot resolve path/u],
			[["--out", "file"], ws, /^--out file: is not a directory$/u],
		] as const) {
			match(refusal([...argv], from), re);
		}
		equal(refusal(["--in", process.env.HOME]), `--in ${process.env.HOME}: cannot grant the home directory itself`);
		equal(refusal(["--in", ".pancode"]), "granted");
		const nestedHome = join(env.dir, "homes", "alice");
		mkdirSync(nestedHome, { recursive: true });
		process.env.HOME = nestedHome;
		match(refusal(["--in", join(env.dir, "homes")]), /cannot grant an ancestor of the home directory/u);
		const diverged = resolvePathGrants(declared, ["--out", "safe-link/../out"], ws);
		deepStrictEqual([diverged[0]?.path, diverged[0]?.canonical], [join(safeTarget, "out"), join(safeTarget, "out")]);

		const grants = (out: string) => resolvePathGrants(declared, ["--out", out], ws);
		const created = createWriteRoots(grants("a/b"));
		deepStrictEqual(created, [join(ws, "a"), join(ws, "a", "b")]);
		releaseCreatedRoots(created);
		equal(existsSync(join(ws, "a")), false);
		const kept = createWriteRoots(grants("c/d"));
		writeFileSync(join(ws, "c", "d", "result"), "");
		releaseCreatedRoots(kept);
		ok(existsSync(join(ws, "c", "d", "result")));
		writeFileSync(join(ws, "e"), "");
		throws(
			() => createWriteRoots(grants("e/f")),
			(e: unknown) => e instanceof PathGrantError && /ENOTDIR/u.test(e.message),
		);
	});
});

const driverSource = `export default (api) => {
	api.handle("drive", async (args, ctx) => {
		ctx.progress("starting " + args);
		const { id } = await ctx.runs.start({ prompt: args, connection: "fixture", model: "chat", timeoutSeconds: 60 });
		const end = await ctx.runs.wait(id);
		ctx.progress("waited");
		ctx.progress("finished");
		return { text: end.outcome + " " + typeof ctx.storeDir, exitCode: end.outcome === "succeeded" ? 0 : 3 };
	});
	api.handle("plain", (args, ctx) => ({
		text: [typeof ctx.progress, typeof ctx.runs, args, ctx.argv && JSON.stringify(ctx.argv)].filter(Boolean).join(" "),
		...(ctx.argv ? { stderr: "plain: a note" } : {}),
		exitCode: 4,
	}));
	api.handle("grant", async (_args, ctx) => {
		const { readFileSync, writeFileSync } = await import("node:fs");
		const named = Object.fromEntries((ctx.paths ?? []).map((g) => [g.flag, g]));
		const text = readFileSync(named["--in"].path, "utf8");
		if (ctx.argv.includes("--keep")) writeFileSync(named["--out"].path + "/copy.yaml", text);
		const bad = await ctx.yaml("a: [").then(() => null, (e) => e.message);
		return { text: JSON.stringify({ paths: (ctx.paths ?? []).map((g) => [g.flag, g.access]), doc: await ctx.yaml(text), bad: typeof bad }) };
	});
};`;

describe("an extension's project directory", () => {
	it("resolves under .pancode/data, rejects invalid/symlinked components, isolates packs, and enforces read-only", async (t) => {
		const root = runScratchDir(t, "ext-project-");
		gitInit(root);
		mkdirSync(join(root, "sub"));
		const project = extensionProjectDir(join(root, "sub"), "arena");
		deepStrictEqual(project, { root, dir: join(root, ".pancode", "data", "arena") });
		for (const bad of ["../escape", "a/b", ".."]) throws(() => extensionProjectDir(root, bad), /invalid extension id/u);
		assert.doesNotThrow(() => assertPlainProjectDir(project));
		equal(existsSync(join(root, ".pancode")), false);
		deepStrictEqual(prepareProjectDir(project), [
			join(root, ".pancode"),
			join(root, ".pancode", "data"),
			join(root, ".pancode", "data", "arena"),
		]);
		deepStrictEqual(prepareProjectDir(project), []);
		assert.doesNotThrow(() => assertPlainProjectDir(project));
		rmSync(join(root, ".pancode", "data"), { recursive: true });
		symlinkSync(tmpdir(), join(root, ".pancode", "data"));
		throws(() => prepareProjectDir(project), /not a plain directory/u);
		throws(() => assertPlainProjectDir(project), /not a plain directory/u);

		const env = await extEnv(t, "pancode-ext-proj-iso-");
		const repo = join(env.dir, "repo");
		const sub = join(repo, "sub");
		gitInit(repo);
		mkdirSync(sub, { recursive: true });
		const probeSrc = `import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default (api) => api.handle("probe", (args, ctx) => {
	const [op, file, content] = args.split(" ");
	if (op === "write") { writeFileSync(join(ctx.projectDir, file), content); return { text: "wrote:" + ctx.projectDir }; }
	if (op === "read") return { text: readFileSync(join(ctx.projectDir, file), "utf8") };
	if (op === "peek") { try { return { text: "leaked:" + readFileSync(file, "utf8") }; } catch (e) { return { text: "blocked:" + (e?.code ?? String(e)) }; } }
	return { text: String(ctx.projectDir) };
});`;
		for (const [id, readWs] of [
			["pack-alpha", false],
			["pack-beta", true],
		] as const) {
			installExt(
				env.dir,
				repo,
				id,
				{
					state: { project: true },
					permissions: readWs ? { fs: { read: ["workspace"] } } : {},
					commands: [{ name: "probe", description: "probe" }],
				},
				probeSrc,
			);
		}
		process.chdir(repo);
		const writer = env.operator(repo, "s1");
		equal((await writer.reload("startup")).status, "committed");
		match(
			(await writer.invoke(extensionInvocation("pack-alpha", "probe"), "write secret.txt alpha-secret")).text,
			/^wrote:/,
		);
		const alphaSecret = join(realpathSync(repo), ".pancode", "data", "pack-alpha", "secret.txt");
		equal(readFileSync(alphaSecret, "utf8"), "alpha-secret");
		const peekB = await writer.invoke(extensionInvocation("pack-beta", "probe"), `peek ${alphaSecret}`);
		match(peekB.text, /^blocked:/, `pack-beta unexpectedly read pack-alpha's file: ${peekB.text}`);

		const reader = env.operator(sub, "s2", { onlyId: "pack-alpha", readOnly: () => true });
		equal((await reader.reload("startup")).status, "committed");
		equal((await reader.invoke(extensionInvocation("pack-alpha", "probe"), "read secret.txt")).text, "alpha-secret");
		await rejects(
			() => reader.invoke(extensionInvocation("pack-alpha", "probe"), "write ro.txt nope"),
			/Access to this API has been restricted|EACCES|EROFS|ERR_ACCESS_DENIED/u,
		);
		await writer.dispose();
		await reader.dispose();
		rmSync(join(repo, ".pancode", "data", "pack-alpha"), { recursive: true });
		symlinkSync(tmpdir(), join(repo, ".pancode", "data", "pack-alpha"));
		const badReader = env.operator(repo, "s3", { onlyId: "pack-alpha", readOnly: () => true });
		await badReader.reload("startup");
		await rejects(
			() => badReader.invoke(extensionInvocation("pack-alpha", "probe"), "read secret.txt"),
			/not a plain directory/u,
		);
	});
});

type VerbStep = [expected: number | null, ...args: Parameters<typeof runPackVerb>] | { disable: string };
async function checkVerbs(cwd: string, steps: VerbStep[]) {
	const probe = `
		import assert from "node:assert/strict";
		import { runPackVerb } from ${JSON.stringify(new URL("../../src/cli/extensions.ts", import.meta.url).href)};
		import { disableExtension } from ${JSON.stringify(new URL("../../src/domains/extensions/state.ts", import.meta.url).href)};
		for (const step of JSON.parse(process.argv[1])) {
			if (Array.isArray(step)) {
				const [expected, ...args] = step;
				assert.equal(await runPackVerb(...args), expected, JSON.stringify(args));
			} else {
				assert.equal(disableExtension(step.disable, { cwd: process.cwd(), scope: "user" }).extension?.enabled, false);
			}
		}
	`;
	const res = await runCli([probe, JSON.stringify(steps)], {
		cwd,
		env: process.env,
		cli: "--eval",
		node: ["--import", import.meta.resolve("tsx"), "--input-type=module"],
		timeoutMs: 120_000,
	});
	equal(res.code, 0, res.stderr);
	return res;
}

describe("an installed extension's work services", () => {
	it("runs long commands with progress, executes declared verbs with path grants and YAML, and cleans transient worktrees", async (t) => {
		const env = await extEnv(t, "pancode-ext-runs-");
		const cwd = join(env.dir, "workspace");
		installExt(
			env.dir,
			cwd,
			"driver",
			{
				commands: [
					{ name: "drive", description: "drive", long: true, timeoutMs: 120_000 },
					{ name: "plain", description: "plain" },
					{ name: "grant", description: "grant" },
				],
				permissions: { fs: { write: ["store"] } },
				services: { runs: { maxTimeoutSeconds: 600 } },
				cli: [
					{ verb: "drive-plain", command: "plain", summary: "a plain answer" },
					{
						verb: "drive-grant",
						command: "grant",
						summary: "grants",
						paths: [
							{ flag: "--in", access: "read" },
							{ flag: "--out", access: "write" },
						],
					},
				],
			},
			driverSource,
			{ files: { "in.yaml": "a: [1, 2]\n" } },
		);
		process.chdir(cwd);
		const fakeRun = join(env.dir, "fake-run.mjs");
		writeFileSync(
			fakeRun,
			'process.stdout.write(JSON.stringify({ type: "run_end", outcome: "succeeded", exitCode: 0 }) + "\\n");\n',
		);

		// Long command progress vs plain command.
		const operator = env.operator(cwd, "attended", {
			onlyId: "driver",
			work: { launch: { file: process.execPath, args: [fakeRun] }, env: { PATH: process.env.PATH ?? "" } },
		});
		equal((await operator.reload("startup")).status, "committed");
		const progress: string[] = [];
		const out = await operator.invoke(extensionInvocation("driver", "drive"), "now", [], live(), (text) =>
			progress.push(text),
		);
		deepStrictEqual(out, { text: "succeeded string", exitCode: 0 });
		deepStrictEqual([progress[0], progress.at(-1)], ["starting now", "finished"]);
		const heard = progress.length;
		equal(
			(await operator.invoke(extensionInvocation("driver", "plain"), "", [], live(), (text) => progress.push(text))).text,
			"undefined object",
		);
		equal(progress.length, heard);
		await operator.dispose();

		// All verb checks in one subprocess: path grants, YAML, verbatim args/stderr, absent bundled verb, disabled verb.
		const argv = ["sub", "--help", "--cwd", cwd, "--", "-x y"];
		const absent = join(cwd, "absent");
		const grant = (o: string, ...a: string[]) => ["--in", "in.yaml", "--out", o, ...a];
		const { stdout, stderr } = await checkVerbs(cwd, [
			[0, "drive-grant", grant("made/out", "--keep")],
			[0, "drive-grant", grant("released")],
			[2, "drive-grant", grant(".pancode/x")],
			[4, "drive-plain", argv],
			[2, "drive-plain", [], "--no-skills is not honored"],
			[2, "drive-plain", ["--cwd", absent]],
			[null, "not-a-verb", []],
			[2, "arena", ["list"]],
			{ disable: "driver" },
			[2, "drive-plain", []],
		]);
		const grantJson = JSON.stringify({
			paths: [
				["--in", "read"],
				["--out", "write"],
			],
			doc: { a: [1, 2] },
			bad: "string",
		});
		equal(stdout, `${grantJson}\n${grantJson}\nundefined object ${argv.join(" ")} ${JSON.stringify(argv)}\n`);
		equal(readFileSync(join(cwd, "made", "out", "copy.yaml"), "utf8"), "a: [1, 2]\n");
		equal(existsSync(join(cwd, "released")), false);
		match(
			stderr,
			new RegExp(
				`^${[
					"pancode drive-grant: --out \\.pancode/x: overlaps PanCode-managed path .*",
					"see: pancode drive-grant --help",
					"plain: a note",
					"error: --no-skills is not honored",
					`pancode drive-plain: --cwd ${absent.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}: not a directory`,
					"see: pancode drive-plain --help",
					"pancode arena: extension:arena is not installed; pancode hub install extension:arena installs it",
					"pancode drive-plain: extension:driver is disabled; pancode extensions enable driver enables it",
					"",
				].join("\\n")}$`,
				"u",
			),
		);

		// Transient worktrees created by a command are removed before invoke resolves.
		const repo = join(env.dir, "repo");
		gitInit(repo, "f.txt");
		installExt(
			env.dir,
			repo,
			"wt-scope",
			{ commands: [{ name: "make", description: "make" }], services: { worktrees: true } },
			`export default (api) => api.handle("make", async (_a, ctx) => ({ text: (await ctx.worktrees.create({ base: "HEAD" })).path }));`,
		);
		process.chdir(repo);
		const wtOp = env.operator(repo, "attended", { onlyId: "wt-scope" });
		equal((await wtOp.reload("startup")).status, "committed");
		const wtOut = await wtOp.invoke(extensionInvocation("wt-scope", "make"), "", [], live());
		ok(wtOut.text);
		equal(existsSync(wtOut.text), false);
	});
});

describe("extension run service: routes and presets", () => {
	const CONNECTIONS = [
		{ id: "chat", runtime: "openai-compatible", auth: { apiKeyEnvVar: "CHAT_KEY" } },
		{ id: "other", runtime: "openai-compatible", auth: { apiKeyEnvVar: "OTHER_KEY" } },
	] as const;
	const okSpawn: ExtensionRunServiceDeps["spawn"] = async (_f, _a, opts = {}) => {
		opts.output?.onStdout?.(Buffer.from('{"type":"run_end","outcome":"succeeded","exitCode":0}\n'));
		return cmdResult({});
	};
	const go = { prompt: "go", timeoutSeconds: 60 };

	it("routes default, place, named, invalid, and preset credentials", async (t) => {
		const policy = (id: string | null) => ({ connections: CONNECTIONS, passEnv: [], defaultConnection: id });
		const startRouted = async (req: ExtensionRunRequest, placeConn?: string) => {
			const h = harness(t, {
				ceilings: { maxCostUsd: null },
				launch: { file: "node", args: ["/pancode.js"] },
				sourceEnv: { PATH: "/bin", CHAT_KEY: "c", OTHER_KEY: "o" },
				envPolicy: policy("chat"),
				resolvePlace: () => ({
					cwd: "/w",
					workspaceRoot: "/w",
					...(placeConn === undefined ? {} : { envPolicy: policy(placeConn) }),
				}),
				spawn: okSpawn,
			});
			await h.service.wait((await h.service.start(req)).id);
			ok(h.calls[0]);
			return h.calls[0];
		};

		const def = await startRouted({ ...go, delegate: false });
		deepStrictEqual([def.args.includes("--route"), def.args.includes("--model")], [false, false]);
		deepStrictEqual(def.args.slice(1, 5), ["run", "--cwd", "/w", "--no-delegate"]);
		deepStrictEqual([def.options.env?.CHAT_KEY, def.options.env?.OTHER_KEY], ["c", undefined]);

		const place = await startRouted(go, "other");
		deepStrictEqual([place.options.env?.OTHER_KEY, place.options.env?.CHAT_KEY], ["o", undefined]);

		const named = await startRouted({ ...go, connection: "other", model: "m" });
		equal(named.args.includes("--no-delegate"), false);
		deepStrictEqual(named.args.slice(4, 6), ["--route", "main=other/m"]);
		deepStrictEqual([named.options.env?.OTHER_KEY, named.options.env?.CHAT_KEY], ["o", undefined]);

		const bad = harness(t, { ceilings: { maxCostUsd: null }, envPolicy: policy(null), spawn: okSpawn });
		await rejects(
			bad.service.start({ ...go, connection: "chat" }),
			runError("invalid", /connection and model go together/u),
		);
		await rejects(bad.service.start({ ...go, model: "m" }), runError("invalid"));
		await rejects(
			bad.service.start({ ...go, delegate: true as unknown as false }),
			runError("invalid", /delegate may only be false/u),
		);
		await rejects(
			bad.service.start({ ...go, preset: "local" } as never),
			runError("invalid", /unknown request field: preset/u),
		);
		equal(bad.calls.length, 0);

		// Presets & Object.prototype fail-closed checks.
		const env = await isolatePancodeEnvForTest(t, "run-preset-creds-");
		const root = realpathSync(env.dir);
		const homesRoot = join(root, "homes");
		mkdirSync(homesRoot);
		const conns = [
			{ id: "preset-chat", runtime: "anthropic", auth: { apiKeyEnvVar: "PRESET_CHAT_KEY" } },
			{ id: "pin-chat", runtime: "openai", auth: { apiKeyEnvVar: "PIN_CHAT_KEY" } },
			{ id: "worker-gw", runtime: "litellm", auth: { apiKeyEnvVar: "WORKER_KEY" } },
			{ id: "unrelated", runtime: "openai", auth: { apiKeyEnvVar: "UNRELATED_KEY" } },
		];
		const fromSettings = routeSetConnectionsFromSettings({
			...DEFAULT_SETTINGS,
			connections: conns,
			routes: { main: "unrelated/fallback-model" },
			routeSets: {
				hybrid: { main: "preset-chat/opus", agents: "worker-gw/qwen" },
				"shared-chat": { main: "preset-chat/opus", "agents.fast": "preset-chat/haiku", agents: "worker-gw/qwen" },
			},
		});
		const makeH = (routeSetConnections: typeof fromSettings) =>
			harness(t, {
				ceilings: { maxCostUsd: null },
				launch: { file: "node", args: ["/pancode.js"] },
				sourceEnv: { PATH: "/bin", PRESET_CHAT_KEY: "pc", PIN_CHAT_KEY: "pin", WORKER_KEY: "wk", UNRELATED_KEY: "un" },
				envPolicy: { connections: conns, passEnv: [], defaultConnection: "unrelated", routeSetConnections },
				resolvePlace: () => ({ cwd: root, workspaceRoot: root }),
				homes: {
					writeRoots: [homesRoot],
					env: () => ({}),
					digest: () => {
						throw new Error("unused");
					},
				},
				spawn: okSpawn,
			});
		const ph = makeH(fromSettings);
		for (const [req, argsSlice, expectedEnv] of [
			[{ ...go, routeSet: "hybrid" }, [4, 6, ["--routes", "hybrid"]], ["pc", "wk", undefined, undefined]],
			[
				{ ...go, connection: "pin-chat", model: "m", routeSet: "hybrid" },
				[4, 8, ["--routes", "hybrid", "--route", "main=pin-chat/m"]],
				[undefined, "wk", "pin", undefined],
			],
			[{ ...go, connection: "pin-chat", model: "m", routeSet: "shared-chat" }, null, ["pc", "wk", "pin", undefined]],
		] as const) {
			await ph.service.wait((await ph.service.start(req)).id);
			const c = ph.calls.at(-1) as Call;
			if (argsSlice) deepStrictEqual(c.args.slice(argsSlice[0], argsSlice[1]), argsSlice[2]);
			deepStrictEqual(
				[
					c.options.env?.PRESET_CHAT_KEY,
					c.options.env?.WORKER_KEY,
					c.options.env?.PIN_CHAT_KEY,
					c.options.env?.UNRELATED_KEY,
				],
				[...expectedEnv],
			);
		}
		const plainMap = { hybrid: { chat: "preset-chat", other: ["worker-gw"] } };
		for (const cand of [ph, makeH(plainMap)]) {
			for (const name of ["missing-preset", "toString", "valueOf", "hasOwnProperty"]) {
				const home = join(homesRoot, `rejected-${name}`);
				await rejects(
					cand.service.start({ ...go, routeSet: name, answers: "answers: []\n", home }),
					runError("invalid", /is not defined/u),
				);
				equal(existsSync(home), false);
				deepStrictEqual(readdirSync(cand.tempRoot), []);
			}
		}
		equal(ph.calls.length, 3);
	});
});

describe("a runtime that declares worktrees", () => {
	it("reads its own worktrees but no other extension's, and learns the PanCode version", async (t) => {
		const env = await extEnv(t, "ext-own-worktrees-");
		mkdirSync(join(env.dir, "repo"));
		const repo = realpathSync(join(env.dir, "repo"));
		gitInit(repo, "f.txt");
		const other = join(repo, ".pancode", "worktrees", "ext-other");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "secret.txt"), "no\n");
		installExt(
			env.dir,
			repo,
			"wt-read",
			{ commands: [{ name: "read", description: "read" }], services: { worktrees: true } },
			`import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default (api) => api.handle("read", async (_a, ctx) => {
	const wt = await ctx.worktrees.create({ base: "HEAD", keep: true });
	const own = readFileSync(join(wt.path, "f.txt"), "utf8").trim();
	let other = "read", wrote = "wrote";
	try { readFileSync(${JSON.stringify(join(other, "secret.txt"))}, "utf8"); } catch (e) { other = e.code; }
	try { writeFileSync(join(wt.path, "nope.txt"), "x"); } catch (e) { wrote = e.code; }
	return { text: JSON.stringify({ own, other, wrote, wtPath: wt.path, version: ctx.snapshot.pancodeVersion }) };
});`,
		);
		installExt(
			env.dir,
			repo,
			"wt-noservice",
			{ permissions: { fs: { read: ["workspace"] } }, commands: [{ name: "peek", description: "peek" }] },
			`import { readFileSync } from "node:fs";
export default (api) => api.handle("peek", (args) => { try { return { text: "leaked:" + readFileSync(args, "utf8").trim() }; } catch (e) { return { text: "blocked:" + e.code }; } });`,
		);
		process.chdir(repo);
		const operator = env.operator(repo, "attended");
		equal((await operator.reload("startup")).status, "committed");
		const read = JSON.parse(
			(await operator.invoke(extensionInvocation("wt-read", "read"), "", [], live())).text ?? "{}",
		) as {
			own: string;
			other: string;
			wrote: string;
			wtPath: string;
			version: string;
		};
		deepStrictEqual([read.own, read.other, read.wrote], ["hello", "ERR_ACCESS_DENIED", "ERR_ACCESS_DENIED"]);
		match(read.version, /^\d+\.\d+\.\d+/u);
		const peek = await operator.invoke(
			extensionInvocation("wt-noservice", "peek"),
			join(read.wtPath, "f.txt"),
			[],
			live(),
		);
		match(peek.text, /^blocked:/u, `wt-noservice unexpectedly read wt-read's worktree: ${peek.text}`);

		await operator.dispose();
		rmSync(join(repo, ".pancode", "worktrees", "ext-wt-read"), { recursive: true, force: true });
		symlinkSync(tmpdir(), join(repo, ".pancode", "worktrees", "ext-wt-read"));
		const parent = extensionWorktreeParent(repo, "wt-read");
		ok(parent !== undefined);
		throws(() => assertPlainWorktreeParent(parent), /not a plain directory/u);
		const badReader = env.operator(repo, "ro", { onlyId: "wt-read", readOnly: () => true });
		await badReader.reload("startup");
		await rejects(
			() => badReader.invoke(extensionInvocation("wt-read", "read"), "", [], live()),
			/not a plain directory/u,
		);
	});
});

describe("a run home's digest", () => {
	const toolResult = (toolName: string, details: Record<string, unknown>, isError = false): SessionEntry =>
		({
			kind: "message",
			role: "tool_result",
			turnId: `t-${Math.random()}`,
			parentTurnId: null,
			timestamp: "2026-11-16T00:00:00.000Z",
			payload: { toolCallId: "c", toolName, isError, result: { content: [], details } },
		}) as SessionEntry;
	const journalRec = (k: string, data: Record<string, unknown>): TelemetryRecord =>
		({ k, t: "2026-11-16T00:00:00.000Z", ctx: { sessionId: "s1" }, data }) as unknown as TelemetryRecord;

	it("folds ledger/journal digests, parked interview checkpoints, and operator SDK resolution", async (t) => {
		const digest = foldRunDigest(
			"s1",
			[
				toolResult("gateway", {
					capability: "extension_wtfp__gate",
					interview: { outcome: "done", checkpoints: ["plan-introduction"] },
				}),
				toolResult(
					"extension_wtfp__gate",
					{ interview: { outcome: "cancelled", reason: "unscripted", checkpoints: ["results-acceptance"] } },
					true,
				),
				toolResult("gateway", { capability: "extension_wtfp__record" }, true),
				{
					...toolResult("gateway", {}, true),
					payload: { toolName: "gateway", isError: true, owner: { kind: "extension", id: "wtfp" }, result: { details: {} } },
				} as SessionEntry,
				toolResult("gateway", { capability: "data" }, true),
			],
			[
				journalRec("hook.ran", { origin: "extension", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRec("hook.ran", { origin: "user", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRec("middleware.fired", { ruleId: "guard.loop", effects: ["block_tool"], hook: "before_tool" }),
				journalRec("middleware.fired", { ruleId: "guard.loop", effects: ["annotate_tool_result"], hook: "after_tool" }),
			],
			null,
		);
		deepStrictEqual(digest.gates, {
			reached: ["plan-introduction", "results-acceptance"],
			interviews: 2,
			answered: 1,
			unscripted: 1,
			unanswered: 0,
		});
		deepStrictEqual(digest.refusals, { hookBlocks: 1, toolRefusals: 2 });
		deepStrictEqual([digest.loopGuardBlocks, digest.tokens], [1, null]);

		const interview: Interview = {
			id: "gate",
			title: "Gates",
			step: {
				key: "gate.one",
				questions: [
					{
						id: "choice",
						label: "Approve the plan?",
						kind: "single",
						checkpoint: "plan-introduction",
						options: [{ value: "approve", label: "Approve" }],
					},
				],
			},
		};
		const parked = await runParkedInterview(
			{ ask: async () => ({ answers: [{ question: "Approve the plan?", answer: "Approve", options: ["Approve"] }] }) },
			interview,
			{ extensionId: "desk", title: "Desk" },
			async () => ({ done: true, text: "sealed" }),
		);
		deepStrictEqual(parked.checkpoints, ["plan-introduction"]);

		const env = await isolatePancodeEnvForTest(t, "pancode-run-home-components-");
		delete process.env.PANCODE_CLAUDE_SDK_DIR;
		process.env.PANCODE_DATA_DIR = join(env.dir, "operator-data");
		resetXdgCache();
		const operatorComponents = join(env.dir, "operator-data", "components");
		const sdk = join(operatorComponents, "copilot-sdk", COPILOT_SDK_VERSION, "node_modules", COPILOT_SDK_PACKAGE);
		mkdirSync(sdk, { recursive: true });
		writeFileSync(
			join(sdk, "package.json"),
			JSON.stringify({ name: COPILOT_SDK_PACKAGE, version: COPILOT_SDK_VERSION, type: "module", exports: "./sdk.mjs" }),
		);
		writeFileSync(join(sdk, "sdk.mjs"), "export class CopilotClient {}\n");
		const config = process.env.PANCODE_CONFIG_DIR;
		const home = join(env.dir, "out", "01-luna", "home");
		Object.assign(process.env, (await runHomes()).env(home));
		resetXdgCache();
		equal(process.env.PANCODE_CONFIG_DIR, config);
		const entry = resolveCopilotSdkEntry();
		ok(entry !== null);
		equal(realpathSync(entry), realpathSync(join(sdk, "sdk.mjs")));
		for (const [error, dir] of [
			[new CopilotSdkUnavailableError(), join(operatorComponents, "copilot-sdk", COPILOT_SDK_VERSION)],
			[new ClaudeAgentSdkUnavailableError(), join(operatorComponents, "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION)],
		] as const) {
			ok(error.message.includes(`separate component at ${dir};`), error.message);
			ok(!error.message.includes(home), error.message);
		}
		deepStrictEqual(readdirSync(operatorComponents), ["copilot-sdk"]);
		deepStrictEqual(
			[existsSync(join(home, "data", "components")), existsSync(join(home, "data", "tools"))],
			[false, false],
		);
	});
});
