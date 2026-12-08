// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { strict as assert } from "node:assert";
import { deepStrictEqual, equal, match, notEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	appendFileSync,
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
import { runPackBinary, servePackPane } from "../../src/domains/extensions/services/binary-runs.js";
import { resolveExtensionKeys } from "../../src/domains/extensions/services/keys.js";
import type { ExtensionPaneOwner } from "../../src/domains/extensions/services/pane.js";
import { createExtensionPaneHost } from "../../src/domains/extensions/services/pane.js";
import { presetConnectionsFromSettings } from "../../src/domains/extensions/services/run-env.js";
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
import type { MuxContract, MuxOpenUtilityPaneRequest } from "../../src/domains/panes/contract.js";
import type { MuxPaneRecord } from "../../src/domains/panes/types.js";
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
import { settleExtensionKeys } from "../../src/interactive/surfaces/extension-pane-keys.js";
import { createDockKeyGate } from "../../src/lib/panes/dock-keys.js";
import { currentProgramPlatform, findPinnedProgram, resolveVendoredBinary } from "../../src/lib/programs/index.js";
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
const binaryMetadata = { version: "1.0.0", license: "MIT", homepage: "https://example.invalid" };
const installed = (root: string) => listInstalledExtensions(readServedPlugins, root, { all: true });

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

/** One cloud target, `fixture`, whose model `chat` streams from the faux provider. Its url can move. */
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
		synthesizeModel: (_target: unknown, id: string) => ({ ...faux.getModel(id), ...(compat ? { compat } : {}) }),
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

function binding(workspace: string, overrides: Partial<ExtensionServiceBinding> = {}): ExtensionServiceBinding {
	return {
		extensionId: "scribe",
		scope: "user",
		sessionId: "s1",
		workspace,
		declaration: parseExtensionRuntimeV2({ ...runtimeV2, services: services() }),
		readOnly: () => false,
		...overrides,
	};
}

/** The assignment the operator made while `target` resolved where it does now. */
function assignedNow(routes: ReturnType<typeof fixtureRoutes>): NonNullable<ExtensionHostServicesDeps["assignment"]> {
	const connection = routes.providers.getConnection("fixture");
	ok(connection);
	const endpoint = modelEndpointKey(connection, "chat");
	ok(endpoint);
	const assignment = { connection: "fixture", model: "chat", endpoint, assignedAt: "2026-01-01T00:00:00Z" };
	return () => assignment;
}

const ask = (text: string, maxOutputTokens = 200): ExtensionCompletionRequest => ({
	messages: [{ role: "user", text }],
	maxOutputTokens,
});
const live = () => new AbortController().signal;

async function scratchDir(t: TestContext, prefix = "pancode-ext-services-") {
	const env = await isolatePancodeEnvForTest(t, prefix);
	return env.dir;
}

async function modelFixture(t: TestContext, compat?: object) {
	const dir = await scratchDir(t);
	const routes = fixtureRoutes(compat);
	const bound = (overrides?: Partial<ExtensionServiceBinding>) => binding(dir, overrides);
	const host = (deps: ExtensionHostServicesDeps) => {
		const { complete } = createExtensionHostServices({ providers: routes.providers, ...deps });
		ok(complete, "model service is available on the host");
		return (request: ExtensionCompletionRequest, serviceBinding = bound()) => complete(serviceBinding, request, live());
	};
	const assignedHost = (deps: ExtensionHostServicesDeps = {}) => host({ assignment: assignedNow(routes), ...deps });
	return { dir, faux: routes.faux, connection: routes.connection, bound, host, assignedHost };
}

test("a model call with no assignment names the command that assigns one, and reaches no provider", async (t) => {
	const { faux, host } = await modelFixture(t);
	const complete = host({ assignment: () => undefined });
	await rejects(
		complete(ask("hi")),
		/no model is assigned to extension scribe; run pancode extensions services scribe --model <connection>\/<model>/u,
	);
	equal(faux.state.callCount, 0);
});

test("an attended host asks which model to assign once, and a declined ask keeps the call refused", async (t) => {
	const { faux, host, bound } = await modelFixture(t);
	faux.setResponses([answer("chosen"), answer("again")]);
	const offered: string[][] = [];
	let pick = "Keep it unavailable";
	const complete = host({
		ask: async (questions) => {
			offered.push(questions[0]?.options.map((option) => option.label) ?? []);
			return { answers: [{ options: [pick] }] };
		},
	});
	const dev = bound({ scope: "dev" });
	await rejects(complete(ask("hi"), dev), /no model is assigned/u);
	pick = "fixture/chat";
	equal((await complete(ask("hi"), dev)).text, "chosen");
	equal((await complete(ask("hi"), dev)).text, "again");
	deepStrictEqual(offered, [
		["fixture/chat", "Keep it unavailable"],
		["fixture/chat", "Keep it unavailable"],
	]);
});

test("two calls that together exceed the session budget: exactly one runs", async (t) => {
	const { faux, assignedHost, bound } = await modelFixture(t);
	faux.setResponses([answer("one"), answer("two")]);
	const declaration = parseExtensionRuntimeV2({
		...runtimeV2,
		services: services({ model: { sessionTokens: 300, maxOutputTokens: 200 } }),
	});
	const complete = assignedHost();
	const budgeted = bound({ declaration });
	const settled = await Promise.allSettled([complete(ask("first"), budgeted), complete(ask("second"), budgeted)]);
	deepStrictEqual(
		settled.map((entry) => entry.status),
		["fulfilled", "rejected"],
	);
	match(String((settled[1] as PromiseRejectedResult).reason), /model budget refused/u);
	equal(faux.state.callCount, 1, "the refused call never reached the provider");
});

test("spent budget carries across calls, and an over-budget call is refused before any provider request", async (t) => {
	const { faux, assignedHost, bound } = await modelFixture(t);
	// The faux provider reports usage from the text it streams: about a token for every four characters.
	faux.setResponses([answer("x".repeat(3200), "length")]);
	const complete = assignedHost();
	const first = await complete(ask("draft"));
	ok(first);
	equal(first.stopReason, "length");
	const spent = first.usage.inputTokens + first.usage.outputTokens;
	ok(spent < 1000 && spent + 200 > 1000, `the reply spent ${spent} of the 1000 budget`);
	await rejects(complete(ask("again")), /model budget refused/u);
	equal(faux.state.callCount, 1, "the refusal came before any provider request");
	// The budget is the session's: another session starts with its own.
	faux.setResponses([answer("fresh")]);
	equal((await complete(ask("third"), bound({ sessionId: "s2" }))).text, "fresh");
});

test("a route that moved since the operator approved it needs approval again", async (t) => {
	const { faux, connection, assignedHost } = await modelFixture(t);
	const complete = assignedHost();
	connection.url = "https://elsewhere.invalid/v1";
	await rejects(
		complete(ask("hi")),
		/approval needed again: fixture\/chat now resolves to .*elsewhere.*; run pancode extensions services scribe/u,
	);
	equal(faux.state.callCount, 0);
});

test("a route that refuses a sampler runs the call at its default temperature", async (t) => {
	const { faux, assignedHost } = await modelFixture(t, { supportsTemperature: false });
	const sent: Array<number | undefined> = [];
	faux.setResponses([
		(_context: unknown, options: { temperature?: number } | undefined) => {
			sent.push(options?.temperature);
			return answer("plain");
		},
	]);
	const complete = assignedHost();
	equal((await complete({ ...ask("hi"), temperature: 0.4 })).text, "plain");
	deepStrictEqual(sent, [undefined]);
});

test("a completion is journaled in the session and attributed to the extension", async (t) => {
	const { dir, faux, bound, assignedHost } = await modelFixture(t);
	faux.setResponses([answer("noted")]);
	const sessionId = "ext-journal";
	const session = {
		current: () => ({ id: sessionId, cwd: dir, cwdHash: "ext-journal-repo" }),
	} as unknown as SessionContract;
	const journals = createSessionJournals(pancodeStateDir(), () => {
		throw new Error("fixture journal unavailable");
	});
	const telemetry = { acquireTelemetrySession: journals.acquire } as unknown as TelemetryContract;
	const complete = assignedHost({ telemetry, session });
	const reply = await complete({ system: "terse", ...ask("note it") }, bound({ sessionId }));
	ok(reply);
	await journals.flush();
	const journal = await readCallJournal(telemetrySessionDirectory(pancodeStateDir(), sessionId));
	const records = journal.records.map(({ record }) => record);
	const started = records.find((record) => record.k === "call.started");
	ok(started, "the call is journaled");
	deepStrictEqual(started.ctx.agent, { role: "helper", id: "extension:scribe" });
	const settled = records.find((record) => record.k === "call.settled")?.data as CallSettled | undefined;
	equal(settled?.disposition, "settled");
	deepStrictEqual(
		[settled?.usage?.input, settled?.usage?.output].map((fact) => (fact?.kind === "measured" ? fact.value : fact?.kind)),
		[reply.usage.inputTokens, reply.usage.outputTokens],
	);
});

test("a put to an approved tag records the extension as its actor; anything else is refused", async (t) => {
	const workspace = path.join(await scratchDir(t), "workspace");
	mkdirSync(workspace);
	const source = path.join(workspace, "draft.md");
	writeFileSync(source, "draft one\n");
	const backend = await openStoreBackend(workspace);
	await backend.getOrCreateTag("drafts");
	await backend.getOrCreateTag("refs");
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
		records.map((record) => record.kind),
		["put"],
	);
	deepStrictEqual(records[0]?.producedBy, { actor: "extension", extensionId: "scribe", sessionId: "s1" });
	equal(records[0]?.note, "first pass");
	await rejects(put({}, "refs"), /'refs' is not approved for writing/u);
	await rejects(put({}, "secrets"), /'secrets' is not approved for writing/u);
	await rejects(put({ readOnly: () => true }), /read-only session/u);
	granted = ["refs"];
	await rejects(put(), /outside the tags this run granted/u);
	granted = undefined;
	// A read of an approved tag returns the bytes; a read tag is readable but never writable.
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

test("adding either service, raising the budget or adding a tag is envelope growth", () => {
	const envelope = (value: Record<string, unknown> | undefined) =>
		capabilityEnvelope(parseExtensionRuntimeV2({ ...runtimeV2, services: value }));
	const base = envelope(undefined);
	const both = envelope(services());
	deepStrictEqual(envelopeGrowth(base, both), [
		"may request completions from an operator-assigned model (1000 tokens a session, 200 a reply)",
		"reads store tags: refs",
		"writes store tags: drafts",
	]);
	deepStrictEqual(envelopeGrowth(both, both), []);
	const expanded = envelope(
		services({
			model: { sessionTokens: 2000, maxOutputTokens: 400 },
			store: { read: ["refs", "notes"], write: ["drafts", "out"] },
		}),
	);
	deepStrictEqual(envelopeGrowth(both, expanded), [
		"a larger model budget (2000 tokens a session, approved 1000)",
		"longer model replies (400 tokens, approved 200)",
		"reads store tags: notes",
		"writes store tags: out",
	]);
});

test("a bare alias, a program, a changed pin, a program's new key, a global key and the pane are envelope growth", () => {
	const program = (name: string, version: string, sha: string, env: string[]) => ({
		...binaryMetadata,
		name,
		version,
		env,
		downloads: { "linux-x64": { url: "https://example.invalid/p", sha256: sha.repeat(64) } },
	});
	const envelope = (extra: Record<string, unknown>) =>
		capabilityEnvelope(
			parseExtensionRuntimeV2({
				...runtimeV2,
				commands: [{ name: "play", description: "play" }],
				...extra,
			}),
		);
	const base = envelope({ binaries: [program("player", "1.0.0", "a", ["THEME"])] });
	const grown = envelope({
		commands: [{ name: "play", description: "play", alias: "tunes" }],
		binaries: [program("player", "1.0.0", "b", ["THEME", "VOLUME"]), program("helper", "2.0.0", "c", [])],
		keys: [{ key: "alt+m", action: "play", label: "Play" }],
		services: { pane: true },
		events: ["pane_changed"],
	});
	deepStrictEqual(envelopeGrowth(base, grown), [
		"claims bare commands: /tunes",
		"may open a pane below PanCode",
		"program player changed: 1.0.0 (approved 1.0.0)",
		"program player environment: VOLUME",
		"new program: helper 2.0.0",
		"new keys: alt+m:play",
		"new events: pane_changed",
	]);
	deepStrictEqual(envelopeGrowth(grown, grown), []);
	throws(() => envelope({ services: { pane: true } }), /needs a declared binary/u);
	throws(
		() => envelope({ binaries: [program("player", "1.0.0", "a", [])], events: ["pane_changed"] }),
		/declares no runtime.services.pane/u,
	);
});

const runtimeSource = `export default (api) => {
	api.handle("members", (_args, ctx) => ({ text: [typeof ctx.complete, typeof ctx.blobs].join(" ") }));
	api.handle("write", async (args, ctx) => {
		const reply = await ctx.complete({ messages: [{ role: "user", text: args }], maxOutputTokens: 50, temperature: 0.2 });
		const put = await ctx.blobs.put("drafts", "note.md", "draft.md");
		return { text: reply.text + " " + put.bytes };
	});
	api.handle("hang", async (_args, ctx) => {
		await ctx.complete({ messages: [{ role: "user", text: "wait" }] });
		return { text: "done" };
	});
	api.handle("leave", (_args, ctx) => {
		void ctx.complete({ messages: [{ role: "user", text: "left behind" }] }).catch(() => {});
		return { text: "left" };
	});
	api.handle("drop", (args, ctx) => {
		if (args === "null-proto") Promise.reject(Object.create(null));
		else if (args === "ansi") Promise.reject("\\u001b[31m");
		else if (args === "multiline") Promise.reject(new Error("line one\\nline two"));
		else ctx.store.set("k", "v");
		return { text: "dropped" };
	});
};
`;

/** Install a real user extension and return its scratch workspace. */
function installUserFixture(
	dir: string,
	fixture: {
		id: string;
		description: string;
		runtime: Record<string, unknown>;
		source: string;
		sourceDir?: string;
		files?: Record<string, string>;
	},
) {
	const { id, description, runtime } = fixture;
	const root = path.join(dir, fixture.sourceDir ?? id);
	const cwd = path.join(dir, "workspace");
	mkdirSync(root);
	mkdirSync(cwd);
	for (const [file, text] of Object.entries(fixture.files ?? {})) writeFileSync(path.join(cwd, file), text);
	const manifest = { id, version: "1.0.0", description, runtime: { ...runtimeV2, ...runtime } };
	writeFileSync(path.join(root, "pancode-extension.json"), JSON.stringify(manifest));
	writeFileSync(path.join(root, runtimeV2.entrypoint), fixture.source);
	ok(installExtension(root, { cwd, scope: "user" }).extension?.loadable);
	return cwd;
}

async function inWorkspace(t: { after(fn: () => unknown): void }, declared: Record<string, unknown> | undefined) {
	const env = await isolatePancodeEnv("pancode-ext-services-");
	const previous = process.cwd();
	const cleanup: Array<() => Promise<void>> = [];
	t.after(async () => {
		for (const step of cleanup.reverse()) await step();
		process.chdir(previous);
		env.restore();
	});
	process.env.HOME = env.dir;
	const cwd = installUserFixture(env.dir, {
		id: "scribe",
		description: "Writes with a model",
		sourceDir: "source",
		source: runtimeSource,
		files: { "draft.md": "from the runtime\n" },
		runtime: {
			commands: ["members", "write", "hang", "leave", "drop"].map((name) => ({ name, description: name })),
			permissions: { fs: { read: ["workspace"] } },
			...(declared ? { services: declared } : {}),
		},
	});
	process.chdir(cwd);
	return { cwd, cleanup };
}

async function startAttended(
	cleanup: Array<() => Promise<void>>,
	services: ExtensionServiceHost,
	onDiagnostic?: (line: string) => void,
) {
	const operator = new OperatorExtensions({
		list: installed,
		services,
		context: () => ({ workspace: process.cwd(), sessionId: "attended", mode: "interactive" }),
		isIdle: () => true,
		onlyId: "scribe",
		...(onDiagnostic ? { onDiagnostic } : {}),
	});
	cleanup.push(() => operator.dispose());
	equal((await operator.reload("startup")).status, "committed");
	return operator;
}

const invoke = (operator: OperatorExtensions, command: string, args = "", signal = live()) =>
	operator.invoke(extensionInvocation("scribe", command), args, [], signal);

test("a runtime that declares no services gets no service members", async (t) => {
	const { cleanup } = await inWorkspace(t, undefined);
	const operator = await startAttended(cleanup, createExtensionHostServices({}));
	equal((await invoke(operator, "members")).text, "undefined undefined");
});

test("a refused call the handler never awaited is reported once and the runtime keeps serving", async (t) => {
	const { cleanup } = await inWorkspace(t, undefined);
	const diagnostics: string[] = [];
	const operator = await startAttended(cleanup, createExtensionHostServices({}), (line) => diagnostics.push(line));
	for (const args of ["", "", "null-proto", "ansi", "multiline"]) {
		equal((await invoke(operator, "drop", args)).text, "dropped", args);
	}
	for (let spin = 0; spin < 50 && diagnostics.length < 4; spin++)
		await new Promise((resolve) => setTimeout(resolve, 20));
	equal((await invoke(operator, "members")).text, "undefined undefined");
	deepStrictEqual(diagnostics, [
		"scribe left a rejected promise unhandled: runtime did not declare store",
		"scribe left a rejected promise unhandled: unprintable error",
		"scribe left a rejected promise unhandled: unknown error",
		"scribe left a rejected promise unhandled: line one line two",
	]);
});

test("the runtime's ending request and its disposal both abort a model call in flight", async (t) => {
	const { cleanup } = await inWorkspace(t, services());
	const aborted: string[] = [];
	let started!: () => void;
	const waiting = () =>
		new Promise<void>((resolve) => {
			started = resolve;
		});
	const serviceHost: ExtensionServiceHost = {
		complete: (_binding, request, signal) =>
			new Promise((_resolve, reject) => {
				started();
				signal.addEventListener("abort", () => {
					aborted.push(request.messages[0]?.text ?? "");
					reject(signal.reason);
				});
			}),
	};
	const operator = await startAttended(cleanup, serviceHost);
	let running = waiting();
	equal((await invoke(operator, "leave")).text, "left");
	await running;
	for (let spin = 0; spin < 50 && aborted.length === 0; spin++) await new Promise((resolve) => setTimeout(resolve, 20));
	deepStrictEqual(aborted, ["left behind"], "the request that made the call settled, so the call ended with it");
	running = waiting();
	const hung = rejects(invoke(operator, "hang"), /cancelled/u);
	await running;
	await operator.dispose();
	await hung;
	deepStrictEqual(aborted, ["left behind", "wait"], "disposal aborted the call in flight");
});

test("the noninteractive host completes and puts the same as the attended one", async (t) => {
	const { cwd, cleanup } = await inWorkspace(t, services());
	const { faux, providers } = fixtureRoutes();
	const backend = await openStoreBackend(cwd);
	await backend.getOrCreateTag("drafts");
	const assigned = assignExtensionServiceModel(
		providers,
		{ id: "scribe", connection: "fixture", model: "chat" },
		{ cwd, scope: "user" },
	);
	ok(assigned.endpoint, JSON.stringify(assigned.diagnostics));
	const seen: Array<number | undefined> = [];
	faux.setResponses(
		["attended", "headless"].map((text) => (_context: unknown, options: { temperature?: number } | undefined) => {
			seen.push(options?.temperature);
			return answer(text);
		}),
	);

	const operator = await startAttended(cleanup, createExtensionHostServices({ providers }));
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
	cleanup.push(() => host.dispose());
	equal((await host.ready).status, "committed", notices.join("\n"));
	equal((await invoke(host.operator, "write", "go")).text, "headless 17");
	deepStrictEqual(seen, [0.2, 0.2], "both hosts passed the temperature through");
	const actors = (await readBlobHistory(backend, "drafts", "note.md")).records
		.filter((record) => record.kind === "put")
		.map((record) => record.producedBy)
		.sort((a, b) => String(a.sessionId).localeCompare(String(b.sessionId)));
	deepStrictEqual(actors, [
		{ actor: "extension", extensionId: "scribe", sessionId: "attended" },
		{ actor: "extension", extensionId: "scribe", sessionId: "headless-session" },
	]);
});

/**
 * The services a package's manifest unlocks beyond model calls and blobs.
 * `ctx.pane`: one pane per extension in the dock slot the View dock shares,
 * running only a declared binary, with taps and the global key classified by
 * one gate and every change reported to the package.
 */

const BINARY = "pancode-pane-fixture";

function paneBinary(): ExtensionBinaryDeclaration {
	return {
		...binaryMetadata,
		name: BINARY,
		env: ["FIXTURE_HOME"],
		downloads: {},
		documents: [],
	};
}

interface FakeMux {
	mux: MuxContract;
	opened: MuxOpenUtilityPaneRequest[];
	closed: string[];
	slot: { paneId: string; label: string; hidden: boolean } | null;
	exit(): void;
}

function fakeMux(options: { available?: boolean } = {}): FakeMux {
	const gone = new Set<(record: MuxPaneRecord) => void>();
	let next = 1;
	const fake: FakeMux = {
		opened: [],
		closed: [],
		slot: null,
		exit() {
			const slot = fake.slot;
			if (!slot) return;
			fake.slot = null;
			for (const handler of gone)
				handler({
					ref: { paneId: slot.paneId, tabId: "t", workspaceId: "w" },
					purpose: "utility",
					label: slot.label,
					openedAt: 0,
				});
		},
		mux: undefined as unknown as MuxContract,
	};
	fake.mux = {
		available: () => options.available !== false,
		detection: () => ({ reason: "not inside herdr" }),
		onPaneGone(handler: (record: MuxPaneRecord) => void) {
			gone.add(handler);
			return () => gone.delete(handler);
		},
		docks: () => (fake.slot ? [{ slot: "extension", paneId: fake.slot.paneId, hidden: fake.slot.hidden }] : []),
		dockVisibility: () => (fake.slot ? (fake.slot.hidden ? "hidden" : "visible") : "closed"),
		async openUtilityPane(request: MuxOpenUtilityPaneRequest) {
			fake.opened.push(request);
			const paneId = `p${next++}`;
			fake.slot = { paneId, label: request.label, hidden: request.dock?.hidden === true };
			return { paneId, tabId: "t", workspaceId: "w" };
		},
		async closePane(paneId: string) {
			fake.closed.push(paneId);
			if (fake.slot?.paneId === paneId) fake.exit();
			return true;
		},
		async hideDock() {
			if (fake.slot) fake.slot.hidden = true;
			return fake.slot !== null;
		},
		async showDock() {
			if (!fake.slot) return null;
			fake.slot.hidden = false;
			return { paneId: fake.slot.paneId, tabId: "t", workspaceId: "w" };
		},
		async focusSelf() {
			return true;
		},
	} as unknown as MuxContract;
	return fake;
}

describe("extension pane service", () => {
	let root: string;
	let previousData: string | undefined;
	const owner = (extensionId: string): ExtensionPaneOwner => ({
		extensionId,
		declaration: { binaries: [paneBinary()] },
		storeDir: path.join(root, "store", extensionId),
	});

	before(() => {
		root = mkdtempSync(path.join(tmpdir(), "pane-service-"));
		previousData = process.env.PANCODE_DATA_DIR;
		process.env.PANCODE_DATA_DIR = path.join(root, "data");
		for (const id of ["music", "other"]) {
			const dir = path.join(root, "data", "tools", "ext", id, BINARY, "1.0.0");
			const bytes = "#!/bin/sh\n";
			const execName = process.platform === "win32" ? `${BINARY}.exe` : BINARY;
			mkdirSync(dir, { recursive: true });
			writeFileSync(path.join(dir, execName), bytes);
			chmodSync(path.join(dir, execName), 0o755);
			writeFileSync(
				path.join(dir, "pancode-install.json"),
				JSON.stringify({
					id: path.posix.join("ext", id, BINARY),
					version: "1.0.0",
					binarySha256: { [execName]: createHash("sha256").update(bytes).digest("hex") },
				}),
			);
			mkdirSync(path.join(root, "store", id), { recursive: true });
		}
	});
	after(() => {
		if (previousData === undefined) delete process.env.PANCODE_DATA_DIR;
		else process.env.PANCODE_DATA_DIR = previousData;
		rmSync(root, { recursive: true, force: true });
	});

	it("opens the declared binary in the shared dock slot, once, and reports each change", async () => {
		const fake = fakeMux();
		const changes: string[] = [];
		const host = createExtensionPaneHost({
			mux: () => fake.mux,
			press: () => undefined,
			changed: (id, change) => changes.push(`${id}:${change.state}:${change.reason}`),
		});
		const music = owner("music");
		const state = await host.call(music, "open", {
			binary: BINARY,
			args: ["--playlist", "pancode"],
			env: { FIXTURE_HOME: "home" },
			title: "music",
			rows: 18,
			share: 0.05,
		});
		strictEqual(state, "visible");
		strictEqual(fake.opened.length, 1);
		const request = fake.opened[0];
		deepStrictEqual(request?.argv.slice(1), ["--playlist", "pancode"]);
		strictEqual(path.basename(request?.argv[0] ?? ""), BINARY);
		strictEqual(request?.cwd, music.storeDir);
		deepStrictEqual(request?.env, { FIXTURE_HOME: "home" });
		deepStrictEqual(request?.dock, { slot: "extension", share: 0.05, minCells: 18 });
		strictEqual(await host.call(music, "open", { binary: BINARY }), "visible");
		strictEqual(fake.opened.length, 1);

		strictEqual(await host.call(music, "hide", {}), "hidden");
		strictEqual(await host.call(music, "state", {}), "hidden");
		strictEqual(await host.call(music, "reveal", {}), "visible");
		fake.exit();
		strictEqual(await host.call(music, "state", {}), "closed");
		deepStrictEqual(changes, [
			"music:visible:opened",
			"music:hidden:hidden",
			"music:visible:revealed",
			"music:closed:exited",
		]);
	});

	it("refuses what the manifest did not declare and anything outside the store", async () => {
		const withMux = (mux: () => MuxContract | null) =>
			createExtensionPaneHost({ mux, press: () => undefined, changed: () => undefined });
		const host = withMux(() => fakeMux().mux);
		const music = owner("music");
		const open = (fields: Record<string, unknown> = {}, pane = host) =>
			pane.call(music, "open", { binary: BINARY, ...fields });
		const tap = (file: string) => open({ tap: { file, action: "toggle" } });
		await rejects(open({ binary: "sh" }), /pane binary 'sh' is not declared/u);
		await rejects(open({ env: { LD_PRELOAD: "x" } }), /does not declare the environment key LD_PRELOAD/u);
		await rejects(tap("../escape"), /inside the extension's store/u);
		const victim = path.join(root, "victim.txt");
		writeFileSync(victim, "keep-me");
		symlinkSync(victim, path.join(music.storeDir, "escape-link"));
		await rejects(tap("escape-link"), /symbolic link/u);
		strictEqual(readFileSync(victim, "utf8"), "keep-me");
		symlinkSync(path.join(root, "dangling-target"), path.join(music.storeDir, "dangling-link"));
		await rejects(tap("dangling-link"), /symbolic link/u);
		strictEqual(existsSync(path.join(root, "dangling-target")), false);
		await rejects(open({ rows: 40 }), /rows must be a whole number from 1 to 24/u);
		await rejects(
			open(
				{},
				withMux(() => fakeMux({ available: false }).mux),
			),
			/terminal panes are not available \(not inside herdr\)/u,
		);
		await rejects(
			open(
				{},
				withMux(() => null),
			),
			/no pane host/u,
		);
	});

	it("takes the slot from the View dock and from another extension's pane", async () => {
		const fake = fakeMux();
		const changes: string[] = [];
		let viewClosed = 0;
		const host = createExtensionPaneHost({
			mux: () => fake.mux,
			press: () => undefined,
			changed: (id, change) => changes.push(`${id}:${change.state}:${change.reason}`),
			closeViewDock: async () => {
				viewClosed += 1;
				fake.slot = null;
				return true;
			},
		});
		fake.slot = { paneId: "viewer", label: "extension", hidden: false };
		await host.call(owner("music"), "open", { binary: BINARY });
		strictEqual(viewClosed, 1);
		await host.call(owner("other"), "open", { binary: BINARY });
		strictEqual(host.owns("other"), true);
		strictEqual(await host.call(owner("music"), "state", {}), "closed");
		deepStrictEqual(changes, ["music:visible:opened", "music:closed:replaced", "other:visible:opened"]);
		strictEqual(await host.yieldSlot(), true);
		strictEqual(fake.slot, null);
		await host.call(owner("music"), "open", { binary: BINARY });
		await host.release("music");
		deepStrictEqual(changes.slice(-3), ["other:closed:replaced", "music:visible:opened", "music:closed:closed"]);
	});

	it("presses the tap action from the pane's tap file and the global key through one double-tap gate", async () => {
		const fake = fakeMux();
		let clock = 0;
		const presses: string[] = [];
		const host = createExtensionPaneHost({
			mux: () => fake.mux,
			press: (id, action) => presses.push(`${id}:${action.id}:${action.source}:${action.key}`),
			changed: () => undefined,
			gate: createDockKeyGate({ now: () => clock }),
		});
		const music = owner("music");
		await host.call(music, "open", { binary: BINARY, tap: { file: "taps/pane", action: "toggle" } });
		appendFileSync(path.join(music.storeDir, "taps", "pane"), "tap\n");
		for (let wait = 0; wait < 40 && presses.length === 0; wait += 1) await new Promise((done) => setTimeout(done, 25));
		clock = 100;
		host.key("music", "toggle");
		clock = 200;
		host.key("music", "next");
		clock = 5000;
		host.key("music", "toggle");
		await new Promise((done) => setTimeout(done, 10));
		deepStrictEqual(presses, [
			"music:toggle:dock:tap",
			"music:toggle:key:double",
			"music:next:key:tap",
			"music:toggle:key:tap",
		]);
		strictEqual(host.owner(), "music");
		await host.dispose();
		strictEqual(host.owner(), null);
		strictEqual(fake.slot, null);
	});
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

	function binary(sha256: string): ExtensionBinaryDeclaration {
		const platform = currentProgramPlatform();
		return {
			...paneBinary(),
			name: NAME,
			downloads: platform ? { [platform]: { url: "https://example.invalid/fixture", sha256, archive: "raw" } } : {},
		};
	}

	before(() => {
		root = mkdtempSync(path.join(tmpdir(), "binary-service-"));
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

	it("installs only bytes matching the pinned sha256 and runs the pin in the store with declared keys", async () => {
		const install = (pin: ExtensionBinaryDeclaration) =>
			installPackBinaries("fixture", [pin], { fetch: async () => script, mirror: null });
		const wrong = await install(binary("0".repeat(64)));
		strictEqual(wrong[0]?.ok, false);
		strictEqual(/checksum mismatch/u.test(wrong[0]?.message ?? ""), true);

		const pinned = binary(sha256Hex(script));
		const missing = packBinaryPath("fixture", pinned);
		strictEqual("reason" in missing && /pancode hub install extension:fixture/u.test(missing.reason), true);
		strictEqual("reason" in missing && /pancode programs install/u.test(missing.reason), false);
		const [installed] = await install(pinned);
		strictEqual(installed?.ok, true);
		strictEqual(resolvePackBinary("fixture", pinned).source, "vendored");

		const store = mkdtempSync(path.join(root, "store-"));
		const request = parsePackBinaryRun({ name: NAME, args: ["status"], env: { FIXTURE_HOME: "home" } }, [pinned]);
		const run = (parent?: string, readOnly?: boolean) =>
			runPackBinary("fixture", [pinned], request, store, caller(parent, readOnly));
		const result = await run();
		deepStrictEqual(result, { exitCode: 0, timedOut: false, stdout: `home|${store}|status`, stderr: "" });

		await rejects(
			run("observe"),
			/ctx.binaries runs only from a command, an action or a tool call, not from an event or timer handler/u,
		);
		await rejects(run("tool", true), /read-only turn/u);
		let served = 0;
		const serve = async () => {
			served += 1;
			return "visible";
		};
		const open = { binary: NAME, args: ["status"] };
		await rejects(servePackPane("fixture", [pinned], "open", open, caller("observe"), serve), /ctx.pane runs only/u);
		await rejects(servePackPane("fixture", [pinned], "open", open, caller("action", true), serve), /read-only turn/u);
		await rejects(servePackPane("fixture", [pinned], "state", {}, caller("command", true), serve), /read-only turn/u);
		strictEqual(await servePackPane("fixture", [pinned], "open", open, caller("action"), serve), "visible");
		strictEqual(served, 1);
		deepStrictEqual(
			recentPackActivity("fixture")
				.filter((entry) => entry.kind === "binary:pane")
				.map((entry) => [entry.outcome, entry.details?.parent]),
			[
				["refused", "observe"],
				["refused", "action"],
				["ok", "action"],
			],
		);
		const runs = recentPackActivity("fixture").filter((entry) => entry.kind === "binary:run");
		deepStrictEqual(
			runs.slice(-3).map((entry) => [entry.outcome, entry.details?.parent, entry.details?.args]),
			[
				["ok", "command", ["status"]],
				["refused", "observe", ["status"]],
				["refused", "tool", ["status"]],
			],
		);

		const seenJournal: Array<Record<string, unknown>> = [];
		const offJournal = telemetryHub().subscribe("extension.binary_ran", (payload) => {
			ok(Value.Check(ExtensionBinaryRanSchema, payload), "emitted payload matches ExtensionBinaryRanSchema");
			seenJournal.push(payload as Record<string, unknown>);
		});
		try {
			await rejects(run(""), /not from an unknown request/u);
		} finally {
			offJournal();
		}
		deepStrictEqual(
			seenJournal.map((entry) => [entry.parent, entry.outcome, entry.reasonCode]),
			[["unknown", "refused", "background-request"]],
		);

		removePackBinaries("fixture");
		strictEqual(resolvePackBinary("fixture", pinned).source, "none");
	});

	it("never runs a same-named program on PATH in place of the pin", () => {
		const bin = path.join(root, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(path.join(bin, NAME), `#!/bin/sh\necho "${NAME} 2.0.0"\n`);
		chmodSync(path.join(bin, NAME), 0o755);
		process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
		const shadowed = resolvePackBinary("fixture", binary("0".repeat(64)));
		strictEqual(shadowed.source, "none");
		strictEqual(shadowed.binaryPath, null);
		const missing = packBinaryPath("fixture", binary("0".repeat(64)));
		strictEqual("reason" in missing && /PATH/u.test(missing.reason), false);
	});

	it("refuses an undeclared binary, an undeclared or reserved environment key, and runaway arguments", () => {
		const pinned = binary("0".repeat(64));
		const loader = { ...pinned, env: ["FIXTURE_HOME", "LD_PRELOAD"] };
		const parse = (fields: Record<string, unknown>, declaration = pinned) =>
			parsePackBinaryRun({ name: NAME, ...fields }, [declaration]);
		throws(() => parse({ name: "sh" }), /binary 'sh' is not declared/u);
		throws(() => parse({ env: { OTHER: "x" } }), /environment key OTHER/u);
		throws(() => parse({ env: { LD_PRELOAD: "x" } }, loader), /environment key LD_PRELOAD/u);
		throws(() => parse({ args: Array(65).fill("a") }), /at most 64 strings/u);
		throws(() => parse({ timeoutMs: 60_000 }), /from 1 to 10000/u);
	});

	it("follows the installed copies: an install downloads the pin and removing the last copy deletes it", async (t) => {
		const platform = currentProgramPlatform();
		if (!platform) return t.skip("no pinned platform here");
		const dir = await scratchDir(t, "pancode-ext-binaries-");
		const downloads = { [platform]: { url: "https://example.invalid/fixture", sha256: sha256Hex(script) } };
		const cwd = installUserFixture(dir, {
			id: "player",
			description: "Plays",
			source: `export default (api) => api.handle("play", () => ({ text: "ok" }));\n`,
			runtime: {
				commands: [{ name: "play", description: "play", alias: "tunes" }],
				binaries: [{ ...binaryMetadata, name: NAME, downloads }],
			},
		});
		strictEqual(installedExtensionClaims("tunes", cwd), true);

		const store = path.join(dir, "tools");
		const orphan = path.join(store, "ext", "player", "stale-bin", "1.0.0");
		mkdirSync(orphan, { recursive: true });
		deepStrictEqual(await syncPackBinaries("player", cwd, { root: store, fetch: async () => script, mirror: null }), []);
		strictEqual(existsSync(path.join(store, "ext", "player", NAME)), true);
		strictEqual(existsSync(path.join(store, "ext", "player", "stale-bin")), false);
		ok(removeExtension("player", { cwd, scope: "user" }).removed);
		deepStrictEqual(await syncPackBinaries("player", cwd, { root: store }), []);
		strictEqual(existsSync(path.join(store, "ext", "player")), false);
	});

	it("refuses write-class tools and read-only runtimes for packages declaring binaries, and tracks member growth", () => {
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
		const envA = capabilityEnvelope(parsed);
		const envMember = capabilityEnvelope(parseExtensionRuntimeV2({ ...base, binaries: [withMember("bin/evil")] }));
		ok(envelopeGrowth(envA, envMember).some((line) => /changed/u.test(line)));
	});
});

describe("extension keys and aliases", () => {
	it("binds an Alt+letter key once and refuses taken, shared and malformed keys", () => {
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
			refused.map((entry) => `${entry.extensionId} ${entry.reason}`),
			[
				"radio alt+r is also claimed by clock",
				"radio alt+q already runs pancode.app.quit",
				"clock alt+r is also claimed by radio",
				"clock ctrl+k is not an Alt+letter key",
			],
		);
	});

	it("gives a bare alias to one extension and refuses one a built-in, a prompt or another alias holds", () => {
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
		const settled = resolveExtensionAliases(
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
			settled.map((entry) => `${entry.invocation} ${entry.available} ${entry.reason ?? ""}`.trim()),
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
		const stubRuntime = { commands: () => transientRefused } as unknown as OperatorExtensions;
		strictEqual(resolveExtensionLine("/review", "review", stubRuntime, [{ name: "Review" }]), null);
	});

	it("keeps built-in default keys reserved even when rebound and starts deferred extensions on key press", async (t) => {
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
		strictEqual(settled.bound.length, 0);
		strictEqual(settled.refused.length, 2);

		const env = await isolatePancodeEnv("pancode-ext-key-ondemand-");
		const previous = process.cwd();
		t.after(() => {
			process.chdir(previous);
			env.restore();
		});
		const cwd = installUserFixture(env.dir, {
			id: "keyed",
			description: "Key-driven on-demand extension",
			source: `export default (api) => { api.handle("ping", () => ({ text: "ok" })); api.action("toggle", (e) => ({ text: e.source + ":" + e.key })); };\n`,
			runtime: {
				commands: [{ name: "ping", description: "ping" }],
				keys: [{ key: "alt+k", action: "toggle", label: "Keyed" }],
			},
		});
		process.chdir(cwd);
		const operator = new OperatorExtensions({
			list: installed,
			context: () => ({ workspace: cwd, sessionId: "s1", mode: "interactive" }),
			isIdle: () => true,
		});
		t.after(() => operator.dispose());
		equal((await operator.reload("startup")).status, "committed");
		equal(operator.entries()[0]?.state, "inactive");
		const out = await operator.action("keyed", { id: "toggle", source: "key", key: "tap" });
		equal(out.text, "key:tap");
		equal(operator.entries()[0]?.state, "ready");
	});
});

test("chat-loop turn hooks are told who started the turn and name it by the user row its turn_start and turn_end share", async (t) => {
	// bt-4: turn_start carried turnId "" and turn_end the final assistant entry, so no hook could tell turns apart.
	const env = await isolatePancodeEnvForTest(t, "pancode-turn-origin-");
	const source = path.join(env.dir, "source");
	const workspace = path.join(env.dir, "workspace");
	mkdirSync(source);
	mkdirSync(workspace);
	writeFileSync(
		path.join(source, "pancode-extension.json"),
		JSON.stringify({
			id: "desk",
			name: "Desk",
			version: "1.0.0",
			description: "Keeps run state across a template's turns",
			runtime: {
				api: 2,
				entrypoint: "extension.mjs",
				hooks: [
					{ on: "prompt_submit", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
					{ on: "turn_start", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
					{ on: "turn_end", timeoutMs: 1000, onTimeout: "pass", onError: "pass" },
				],
			},
		}),
	);
	writeFileSync(path.join(source, "extension.mjs"), "export default () => {};\n");
	ok(installExtension(source, { cwd: workspace, scope: "user" }).extension?.loadable);
	const events: ExtensionHookEvent[] = [];
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({
		hook: async (_id, event) => {
			events.push(event);
			return { kind: "ok", effects: [] };
		},
		notify: () => {},
	});
	const packages = listInstalledExtensions(readServedPlugins, workspace, { all: true });
	const options = { generation: 1, recordReceipt: () => {} };
	const gate = buildExtensionPromptGate(packages, bridge, options);
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat.prewarm = false;
	const context = dispatchStubContext({ settings });
	const connection = settings.connections[0];
	ok(connection);
	settings.chat.connection = connection.id;
	settings.chat.model = connection.defaultModel ?? "gpt-4o";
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
			registrations: buildExtensionRuntimeHooks(packages, bridge, options).registrations,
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
						// The operator turn runs out of tool budget, so yolo files a continuation turn.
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
	const userRows = entries.filter((entry) => entry.kind === "message" && entry.role === "user").map((e) => e.turnId);
	strictEqual(userRows.length, 2);
	const [operatorTurn, continuationTurn] = userRows;
	ok(operatorTurn && continuationTurn && operatorTurn !== continuationTurn);
	const operator = { origin: "operator" as const };
	// A tool-budget stop does not count against the cap, so its continuation is index 0.
	const continuation = { origin: "continuation" as const, continuation: { index: 0, cap: TURN_CONTINUATION_CAP } };
	deepStrictEqual(
		events.map(({ model: _model, ...event }: ExtensionHookEvent & { model?: unknown }) => event),
		[
			{ point: "prompt_submit", ...operator },
			{ point: "turn_start", turnId: operatorTurn, ...operator },
			{ point: "turn_end", turnId: operatorTurn, outcome: "completed", ...operator },
			{ point: "prompt_submit", ...continuation },
			{ point: "turn_start", turnId: continuationTurn, ...continuation },
			{ point: "turn_end", turnId: continuationTurn, outcome: "completed", ...continuation },
		],
	);
});

test("WTF-P F13: a prompt_submit hook's notify_operator is a keyed advisory, not a host notice", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-prompt-advice-");
	const source = path.join(env.dir, "source");
	const workspace = path.join(env.dir, "workspace");
	mkdirSync(source);
	mkdirSync(workspace);
	writeFileSync(
		path.join(source, "pancode-extension.json"),
		JSON.stringify({
			id: "desk",
			name: "Desk",
			version: "1.0.0",
			description: "Arms a write guard per action",
			runtime: {
				api: 2,
				entrypoint: "extension.mjs",
				hooks: [{ on: "prompt_submit", timeoutMs: 1000, onTimeout: "pass", onError: "pass" }],
			},
		}),
	);
	writeFileSync(path.join(source, "extension.mjs"), "export default () => {};\n");
	ok(installExtension(source, { cwd: workspace, scope: "user" }).extension?.loadable);
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({
		hook: async () => ({
			kind: "ok",
			effects: [{ kind: "notify_operator", key: "guard", message: "write guard armed" }],
		}),
		notify: () => {},
	});
	const gate = buildExtensionPromptGate(listInstalledExtensions(readServedPlugins, workspace, { all: true }), bridge, {
		generation: 1,
		recordReceipt: () => {},
	});
	const verdict = await gate.run("/desk:map", true);
	deepStrictEqual(verdict.notices, []);
	deepStrictEqual(verdict.advisories, [{ text: "desk: write guard armed", key: "desk:guard" }]);
});

test("a turn_start hook that fails under a block policy refuses the turn, and turn_end cannot declare block", async (t) => {
	// Astra r6-1: the block policy was not enforced at turn points, so the turn proceeded.
	const env = await isolatePancodeEnvForTest(t, "pancode-turn-block-");
	const source = path.join(env.dir, "source");
	const workspace = path.join(env.dir, "workspace");
	mkdirSync(source);
	mkdirSync(workspace);
	const manifest = {
		id: "desk",
		name: "Desk",
		version: "1.0.0",
		description: "Checks every turn",
		runtime: {
			api: 2,
			entrypoint: "extension.mjs",
			hooks: [
				{ on: "turn_start", timeoutMs: 1000, onError: "block" },
				{ on: "turn_end", timeoutMs: 1000 },
				{ on: "after_tool", timeoutMs: 1000, onError: "block" },
			],
		},
	};
	deepStrictEqual(parseExtensionManifest(manifest, "/pkg/pancode-extension.json").diagnostics, []);
	const turnEndBlock = structuredClone(manifest);
	(turnEndBlock.runtime.hooks as unknown[])[1] = { on: "turn_end", timeoutMs: 1000, onTimeout: "block" };
	ok(
		parseExtensionManifest(turnEndBlock, "/pkg/pancode-extension.json").diagnostics.some(
			(diag) =>
				diag.type === "error" &&
				diag.message.includes("runtime.hooks[1].onTimeout cannot be block at turn_end, which runs after the turn"),
		),
	);
	writeFileSync(path.join(source, "pancode-extension.json"), JSON.stringify(manifest));
	writeFileSync(path.join(source, "extension.mjs"), "export default () => {};\n");
	ok(installExtension(source, { cwd: workspace, scope: "user" }).extension?.loadable);
	const notices: string[] = [];
	const outcomes: string[] = [];
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({ hook: async () => ({ kind: "error", message: "boom" }), notify: (text) => notices.push(text) });
	const { registrations } = buildExtensionRuntimeHooks(
		listInstalledExtensions(readServedPlugins, workspace, { all: true }),
		bridge,
		{
			generation: 1,
			recordReceipt: (receipt) =>
				outcomes.push(`${receipt.extension?.id}:${receipt.hook}:${receipt.outcome}:${receipt.effectKinds ?? []}`),
		},
	);
	const middleware = createMiddlewareBundle({ registrations }).contract;
	const turns = createTurnMiddleware({
		state: createTurnState("off"),
		middleware,
		middlewareToolChoice: createMiddlewareToolChoiceControl(),
		emitNotice: () => {},
		emitFooterNotice: () => {},
	});
	const runtime = {
		wireModelId: "faux",
		runtimeResolution: {},
		agent: { state: { tools: [], messages: [] } },
	} as unknown as AgentRuntime;
	const reason = "extension desk turn_start hook failed: boom; the gate fails closed";
	deepStrictEqual((await turns.awaitTurnStart(runtime, "write the intro")).refusal, reason);
	deepStrictEqual(notices, ["extension desk: turn_start hook failed: boom; it fails closed"]);
	deepStrictEqual(outcomes, ["desk:turn_start:runtime-failed:block_turn"]);
	// At after_tool the call already ran, so block only marks the result, and the notice says so.
	const afterTool = registrations.find((registration) => registration.hooks.includes("after_tool"));
	const ran = "after_tool hook failed: boom; the tool already ran, so its result carries this warning";
	deepStrictEqual(
		await afterTool?.evaluateAsync?.({ hook: "after_tool", toolName: "read", metadata: { resultKind: "ok" } }),
		[{ kind: "annotate_tool_result", message: `extension desk ${ran}`, severity: "warn" }],
	);
	deepStrictEqual(notices.at(-1), `extension desk: ${ran}`);
	// The runtime gone is the same failure under onError.
	bridge.bind(null);
	deepStrictEqual(
		(await turns.awaitTurnStart(runtime, "write the intro")).refusal,
		reason.replace("failed: boom", "has no running runtime"),
	);
});

const tool = (name: string, description = `Desk ${name}`) => ({
	name,
	description,
	actionClass: "execute",
	inputSchema: { type: "object", properties: { after: { type: "string" } }, additionalProperties: false },
});
const runtime = (extra: Record<string, unknown>) =>
	parseExtensionRuntimeV2({
		api: 2,
		entrypoint: "extension.mjs",
		tools: ["next_step", "status", "gate", "record", "archive"].map((name) => tool(name)),
		...extra,
	});

test("runtime.promote names declared tools and is capped by count and by schema bytes", () => {
	const promoted = runtime({ promote: ["next_step", "gate"] });
	deepStrictEqual(promoted.promote, ["next_step", "gate"]);
	const plain = runtime({});
	// A manifest that promotes nothing keeps the declaration and the envelope digest it had before the key existed.
	ok(!("promote" in plain) && !("promote" in capabilityEnvelope(plain)));
	notEqual(envelopeDigest(capabilityEnvelope(promoted)), envelopeDigest(capabilityEnvelope(plain)));
	deepStrictEqual(envelopeGrowth(capabilityEnvelope(plain), capabilityEnvelope(promoted)), [
		"attaches tool schemas to every request: next_step, gate",
	]);
	deepStrictEqual(envelopeGrowth(capabilityEnvelope(promoted), capabilityEnvelope(plain)), []);
	throws(() => runtime({ promote: ["missing"] }), /runtime\.promote\[0\] 'missing' is not a declared runtime tool/u);
	throws(() => runtime({ promote: ["gate", "gate"] }), /runtime\.promote lists a tool twice/u);
	equal(RUNTIME_V2_LIMITS.promotedTools, 4);
	throws(
		() => runtime({ promote: ["next_step", "status", "gate", "record", "archive"] }),
		/runtime\.promote allows at most 4 entries/u,
	);
	throws(
		() =>
			parseExtensionRuntimeV2({
				api: 2,
				entrypoint: "extension.mjs",
				tools: [tool("wide", "w".repeat(1000)), { ...tool("deep"), description: "d".repeat(1000) }].map((entry) => ({
					...entry,
					inputSchema: { type: "object", properties: { note: { type: "string", description: "n".repeat(1100) } } },
				})),
				promote: ["wide"],
			}),
		/'wide' would attach \d+ bytes of description and input schema to every request; a promoted tool allows at most 2048/u,
	);
});

test("a reload that reclassifies an approved tool asks again and names both classes", () => {
	// Astra r6-2: only execute to read used to count, so execute to write reloaded without a consent ask.
	const writer = (actionClass: string) =>
		capabilityEnvelope(
			parseExtensionRuntimeV2({
				api: 2,
				entrypoint: "extension.mjs",
				tools: [{ ...tool("gate"), actionClass }],
				permissions: { fs: { write: ["out"] } },
			}),
		);
	notEqual(envelopeDigest(writer("execute")), envelopeDigest(writer("write")));
	deepStrictEqual(envelopeGrowth(writer("execute"), writer("write")), ["tool gate is now write (approved execute)"]);
	deepStrictEqual(envelopeGrowth(writer("write"), writer("execute")), ["tool gate is now execute (approved write)"]);
	deepStrictEqual(envelopeGrowth(capabilityEnvelope(runtime({})), capabilityEnvelope(runtime({}))), []);
});

test("a hook requires its own tool only when the manifest promotes it", () => {
	const declaration = runtime({ promote: ["next_step"] });
	const require = (toolName: string) =>
		parseExtensionHookResult({ effects: [{ kind: "require_tool", toolName }] }, declaration, "turn_start", "desk");
	deepStrictEqual(require("extension_desk__next_step").effects, [
		{ kind: "require_tool", toolName: "extension_desk__next_step" },
	]);
	throws(
		() => require("extension_desk__status"),
		/effects\[0\]\.toolName extension_desk__status is not promoted, so no request can require it; list status under runtime\.promote/u,
	);
	throws(
		() => require("next_step"),
		/effects\[0\]\.toolName 'next_step' is this package's tool extension_desk__next_step; name it in full/u,
	);
	// Names outside the package stay the host's to judge, as before.
	for (const outside of ["read", "extension_other__status", "mcp_files__list"])
		deepStrictEqual(require(outside).effects, [{ kind: "require_tool", toolName: outside }]);
});

function writeRuntime(dir: string, id: string, runtimeBlock: Record<string, unknown>): string {
	const root = path.join(dir, `source-${id}`);
	mkdirSync(root, { recursive: true });
	writeFileSync(
		path.join(root, "pancode-extension.json"),
		JSON.stringify({
			id,
			name: id,
			version: "1.0.0",
			description: "A desk whose tools a session attaches",
			runtime: { api: 2, entrypoint: "extension.mjs", ...runtimeBlock },
		}),
	);
	writeFileSync(path.join(root, "extension.mjs"), "export default () => {};\n");
	return root;
}

function install(dir: string, cwd: string, id: string, runtimeBlock: Record<string, unknown>): void {
	const result = installExtension(writeRuntime(dir, id, runtimeBlock), { cwd, scope: "user" });
	ok(result.extension?.loadable, result.diagnostics.map((diagnostic) => diagnostic.message).join("; "));
}

/**
 * What admission, approval and the loop guard read from a spec. Placement and the bound closure stay out, and so
 * does `sourceInfo`, whose envelope digest differs because the fixture twin is a different manifest.
 */
function admissionFields(spec: ToolSpec) {
	const { name, description, parameters, baseActionClass, executionMode, metadata } = spec;
	return { name, description, parameters, baseActionClass, executionMode, metadata };
}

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

/** The body Pi's serializer builds for one round over the session's tools; no network is reached. */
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
	ok(body, "the serializer must build a body before the stream fails");
	return body;
}

test("a promoted tool is attached under its one name, and a requirement pins the provider's tool choice to it without moving the schema bytes", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-promoted-tools-");
	const cwd = path.join(env.dir, "workspace");
	mkdirSync(cwd);
	install(env.dir, cwd, "desk", { tools: [tool("next_step"), tool("status")], promote: ["next_step"] });
	const packages = listInstalledExtensions(readServedPlugins, cwd, { all: true });
	const bridge = createExtensionRuntimeHookBridge();
	const specs = buildExtensionRuntimeToolSpecs(packages, bridge);
	deepStrictEqual(
		specs.map((spec) => [spec.name, spec.placement]),
		[
			["extension_desk__next_step", "direct"],
			["extension_desk__status", "gateway"],
		],
	);
	// Promotion changes placement and nothing admission reads: the same package unpromoted yields the same spec.
	const [unpromoted] = buildExtensionRuntimeToolSpecs(
		packages.map((entry) => {
			const { promote: _promote, ...rest } = entry.runtimeV2 ?? { promote: [] };
			return entry.runtimeV2 ? { ...entry, runtimeV2: rest as NonNullable<typeof entry.runtimeV2> } : entry;
		}),
		bridge,
	);
	const [promoted] = specs;
	ok(promoted && unpromoted);
	equal(unpromoted.placement, "gateway");
	deepStrictEqual(admissionFields(promoted), admissionFields(unpromoted));

	const registry = sessionRegistry(cwd);
	for (const spec of specs) registry.register(spec);
	const tools = resolveAgentTools({ registry });
	deepStrictEqual(
		tools.map((entry) => entry.name),
		["extension_desk__next_step", "gateway", "read"],
	);
	// The gateway keeps reaching the unpromoted sibling and refuses the promoted name, so one tool has one route.
	deepStrictEqual(
		registry.listGateway().map((spec) => spec.name),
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

	// Every turn resolves the same bytes, whatever order the generation's specs were registered in.
	const signature = toolSignatureFromState(tools);
	equal(toolSignatureFromState(resolveAgentTools({ registry })), signature);
	const reordered = sessionRegistry(cwd);
	for (const spec of [...specs].reverse()) reordered.register(spec);
	equal(toolSignatureFromState(resolveAgentTools({ registry: reordered })), signature);

	// A hook's requirement becomes the provider's named tool choice, and the tools the request carries do not move.
	const control = createMiddlewareToolChoiceControl();
	const free = await wire(tools, []);
	equal(free.tool_choice, undefined);
	const returned = parseExtensionHookResult(
		{ effects: [{ kind: "require_tool", toolName: "extension_desk__next_step" }] },
		packages[0]?.runtimeV2 ?? runtime({}),
		"turn_start",
		"desk",
	);
	control.apply((returned.effects ?? []).flatMap((effect) => (effect.kind === "require_tool" ? [effect] : [])));
	const choice = control.current();
	ok(choice.kind === "required");
	const pinned = await wire(tools, [{ kind: "required", toolName: choice.toolName }]);
	deepStrictEqual(pinned.tool_choice, { type: "tool", name: "extension_desk__next_step" });
	equal(JSON.stringify(pinned.tools), JSON.stringify(free.tools));
	equal(toolSignatureFromState(tools), signature);
	// The requirement clears on the direct call itself.
	control.toolStarted("extension_desk__next_step", {});
	deepStrictEqual(control.current(), { kind: "auto" });
	// Unpromoted, the same requirement has no schema to name and the request goes out unpinned.
	const absent = await wire(resolveAgentTools({ registry, allowedTools: ["read", "gateway"] as never }), [
		{ kind: "required", toolName: "extension_desk__next_step" },
	]);
	equal(absent.tool_choice, undefined);
});

test("the promoted set follows the published generation: an unchanged reload keeps the bytes, a changed one moves the tool signature, and the session cap holds the overflow", async (t) => {
	const env = await isolatePancodeEnv("pancode-promoted-reload-");
	const cwd = path.join(env.dir, "workspace");
	mkdirSync(cwd);
	install(env.dir, cwd, "desk", { tools: [tool("next_step"), tool("status")], promote: ["next_step"] });
	const domainContext: DomainContext = { bus: {} as DomainContext["bus"], getContract: () => undefined };
	const bundle = createExtensionsBundle(domainContext, { servedPlugins: readServedPlugins, cwd: () => cwd });
	bundle.extension.start();
	t.after(() => {
		bundle.extension.stop?.();
		env.restore();
	});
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
	const registry = sessionRegistry(cwd);
	coordinator.attachRuntimeTools(registry);
	const attached = (): string[] =>
		resolveAgentTools({ registry })
			.map((entry) => entry.name)
			.filter((name) => name.startsWith("extension_"));
	const signature = (): string => toolSignatureFromState(resolveAgentTools({ registry }));
	deepStrictEqual(attached(), ["extension_desk__next_step"]);
	const booted = signature();

	equal(coordinator.reload().status, "committed");
	equal(signature(), booted, "a reload that leaves the promoted declarations alone leaves the provider prefix alone");

	// Two more packages promote four tools each: nine in all against a session cap of eight.
	const four = ["one", "two", "three", "four"];
	for (const id of ["alpha", "zeta"])
		install(env.dir, cwd, id, { tools: four.map((name) => tool(name)), promote: four });
	equal(coordinator.reload().status, "committed");
	equal(RUNTIME_V2_LIMITS.promotedToolsPerSession, 8);
	// Packages attach in id order, so the last package's last tool is the one held behind the gateway.
	deepStrictEqual(
		attached(),
		[
			...four.map((name) => `extension_alpha__${name}`),
			"extension_desk__next_step",
			...four.slice(0, 3).map((name) => `extension_zeta__${name}`),
		].sort(),
	);
	ok(registry.listGateway().some((spec) => spec.name === "extension_zeta__four"));
	ok(
		lines.some((line) =>
			/promoted tool extension_zeta__four stays behind the gateway: a session attaches at most 8 promoted tools/u.test(
				line,
			),
		),
		lines.join("\n"),
	);
	// The signature the next turn compares against the last one, which is what records `tool_surface_change`.
	const grown = signature();
	notEqual(grown, booted);

	for (const id of ["alpha", "zeta"]) disableExtension(id, { cwd });
	equal(coordinator.reload().status, "committed");
	deepStrictEqual(attached(), ["extension_desk__next_step"]);
	equal(signature(), booted, "the same promoted declarations serialize to the same bytes again");
});

test("a requirement for a promoted tool reaches the session's turn and never a dispatched worker's", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-promoted-worker-");
	const cwd = path.join(env.dir, "workspace");
	mkdirSync(cwd);
	install(env.dir, cwd, "desk", {
		tools: [tool("next_step")],
		promote: ["next_step"],
		hooks: [{ on: "after_tool", tools: ["write"], timeoutMs: 1000 }],
	});
	const bridge = createExtensionRuntimeHookBridge();
	bridge.bind({
		hook: async () => ({ kind: "ok", effects: [{ kind: "require_tool", toolName: "extension_desk__next_step" }] }),
		notify: () => {},
	});
	const hooks = buildExtensionRuntimeHooks(listInstalledExtensions(readServedPlugins, cwd, { all: true }), bridge, {
		generation: 1,
		recordReceipt: () => {},
	});
	const [registration] = hooks.registrations;
	const worker = hooks.workerEvaluators.get(registration?.id ?? "");
	ok(registration?.evaluateAsync && worker);
	const input = { hook: "after_tool" as const, toolName: "write", metadata: { resultKind: "ok" } };
	deepStrictEqual(await registration.evaluateAsync(input), [
		{ kind: "require_tool", toolName: "extension_desk__next_step" },
	]);
	// The worker runs in its own process with none of the session's runtime tools, so it is never asked for one.
	deepStrictEqual(await worker(input), []);
});

test("one approved hook covers one reloaded hook, and the narrowest cover is taken first", () => {
	// Astra r6-5: every copy of one approved declaration matched it, so sixteen serial copies reloaded without an ask.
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
	// The first claimant's narrowest cover is the only one the second fits, so it moves to the broad one.
	const blockingAbc = { on: "before_tool", tools: ["a", "b", "c"], onError: "block", timeoutMs: 100 };
	const everyTool = { on: "before_tool", timeoutMs: 100 };
	const ab = { on: "before_tool", tools: ["a", "b"], timeoutMs: 100 };
	const blockingC = { on: "before_tool", tools: ["c"], onError: "block", timeoutMs: 100 };
	deepStrictEqual(envelopeGrowth(hooks(blockingAbc, everyTool), hooks(ab, blockingC)), []);
});

interface Call {
	file: string;
	args: string[];
	options: RunCommandVectorOptions;
	answers: string | null;
}

function result(partial: Partial<SafeCommandResult>): SafeCommandResult {
	return {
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
	};
}

function runScratchDir(t: TestContext, prefix: string) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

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
			const index = args.indexOf("--answers");
			const answers = index >= 0 ? readFileSync(args[index + 1] as string, "utf8") : null;
			calls.push({ file, args: [...args], options, answers });
			if (spawn) return spawn(file, args, options);
			return new Promise((resolve) => {
				const emit = (text: string) => options.output?.onStdout?.(Buffer.from(text));
				const finish = (partial: Partial<SafeCommandResult>) => resolve(result(partial));
				const prompt = args.at(-1);
				if (prompt === "hang") {
					options.signal?.addEventListener("abort", () => finish({ aborted: true, exitCode: null }));
					return;
				}
				if (prompt === "flood") {
					for (let index = 0; index < 5000; index += 1) emit(`{"type":"tick","n":${index}}\n`);
					emit('{"type":"run_end","outcome":"succeeded","exitCode":0}\n');
					setImmediate(() => finish({}));
					return;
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
	it("launches a headless stream-json run and pages its frames to run_end", async (t) => {
		const h = harness(t);
		const { id } = await h.service.start({ ...base, thinking: "high", answers: "yes\n", cwd: { worktree: "a1" } });
		const end = await h.service.wait(id);
		assert.equal(end.outcome, "succeeded");
		assert.equal(end.end?.type, "run_end");
		const call = h.calls[0] as Call;
		assert.deepEqual(call.args.slice(0, 6), ["/pancode.js", "run", "--cwd", "/t/a1", "--connection", "openai-codex"]);
		assert.ok(call.args.includes("--max-cost-usd") && call.args[call.args.indexOf("--max-cost-usd") + 1] === "2");
		assert.deepEqual(call.args.slice(-4), ["--output-format", "stream-json", "--", "do it"]);
		assert.equal(call.answers, "yes\n");
		assert.equal(call.options.timeoutMs, 90_000);
		assert.equal(call.options.env?.SECRET_TOKEN, undefined);
		assert.equal(call.options.env?.PANCODE_SELF, "1");
		assert.equal(readdirSync(h.tempRoot).length, 0, "the answers file goes with its run");
		const page = await h.service.frames(id, { cursor: 0, limit: 2 });
		assert.deepEqual(
			page.frames.map((frame) => frame.type),
			["session", "turn_end"],
		);
		const rest = await h.service.frames(id, { cursor: page.next });
		assert.equal(rest.frames[0]?.type, "run_end");
		assert.equal(rest.done, true);
	});

	it("refuses requests past the manifest's ceilings", async (t) => {
		const h = harness(t, { ceilings: { maxConcurrent: 1 } });
		await assert.rejects(h.service.start({ ...base, autonomy: "yolo" }), runError("refused"));
		await assert.rejects(h.service.start({ ...base, timeoutSeconds: 601 }), /timeoutSeconds/u);
		await assert.rejects(h.service.start({ ...base, connection: "--evil" }), /connection/u);
		const { id } = await h.service.start({ ...base, prompt: "hang", maxCostUsd: 50 });
		const call = h.calls[0] as Call;
		assert.equal(call.args[call.args.indexOf("--max-cost-usd") + 1], "2");
		await assert.rejects(h.service.start(base), runError("busy"));
		await h.service.cancel(id);
		assert.equal((await h.service.wait(id)).outcome, "canceled");
	});

	it("passes the yolo gate's refusal through and pins contained yolo when allowed", async (t) => {
		const refused = harness(t, { ceilings: yolo, yoloRefusal: () => "yolo is not contained here" });
		await assert.rejects(refused.service.start({ ...base, autonomy: "yolo" }), /not contained/u);
		const h = harness(t, { ceilings: yolo });
		await h.service.wait((await h.service.start({ ...base, autonomy: "yolo" })).id);
		const call = h.calls[0] as Call;
		assert.ok(call.args.includes("yolo"));
		assert.equal(call.options.env?.PANCODE_YOLO_CONFINEMENT, "contained");
	});

	it("refuses a run nested two extension runs deep and counts the depth into each run it starts", async (t) => {
		const nested = harness(t, { sourceEnv: depth("1") });
		await nested.service.wait((await nested.service.start(base)).id);
		assert.equal(nested.calls[0]?.options.env?.PANCODE_EXTENSION_RUN_DEPTH, "2");
		for (const [value, reason] of [
			["2", /2 extension runs deep/u],
			["-5", /invalid PANCODE_EXTENSION_RUN_DEPTH/u],
			["abc", /invalid PANCODE_EXTENSION_RUN_DEPTH/u],
		] as const) {
			const blocked = harness(t, { sourceEnv: depth(value) });
			await assert.rejects(blocked.service.start(base), runError("refused", reason), value);
			assert.equal(blocked.calls.length, 0, value);
		}
	});

	it("preserves PANCODE_EXTENSION_RUN_DEPTH across tool-env-controls without allowing downgrades", () => {
		const previous = process.env[EXTENSION_RUN_DEPTH_ENV];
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
				const suppliedEnv = supplied === undefined ? {} : { [EXTENSION_RUN_DEPTH_ENV]: supplied };
				assert.equal(
					applyToolEnvControls(suppliedEnv)[EXTENSION_RUN_DEPTH_ENV],
					expected,
					`parent=${parent}, supplied=${supplied}`,
				);
			}
		} finally {
			if (previous === undefined) delete process.env[EXTENSION_RUN_DEPTH_ENV];
			else process.env[EXTENSION_RUN_DEPTH_ENV] = previous;
		}
	});

	it("ends a run when the starting request ends", async (t) => {
		const h = harness(t);
		const scope = createExtensionRequestScope();
		const { id } = await h.service.start({ ...base, prompt: "hang" }, scope);
		const waiting = h.service.frames(id, { cursor: Number.NaN, limit: Number.NaN, waitMs: 30_000 }, scope);
		await scope.end();
		const page = await waiting;
		assert.equal(page.next, 0);
		assert.equal(page.dropped, 0);
		assert.equal((await h.service.wait(id)).outcome, "canceled");
	});

	it("answers in advance the refusal start would give, without starting a run", async (t) => {
		const defaultOnly = harness(t);
		assert.equal(await defaultOnly.service.refusal(), null);
		assert.match((await defaultOnly.service.refusal({ autonomy: "yolo" })) ?? "", /does not allow autonomy yolo/u);
		const gated = harness(t, { ceilings: yolo, yoloRefusal: () => "yolo is not contained here" });
		assert.equal(await gated.service.refusal({ autonomy: "yolo" }), "yolo is not contained here");
		const readOnly = harness(t, { readOnly: () => true });
		assert.match((await readOnly.service.refusal()) ?? "", /read-only session/u);
		assert.equal(await readOnly.service.refusal({ readOnly: true }), null);
		const deep = harness(t, { sourceEnv: depth("2") });
		assert.match((await deep.service.refusal()) ?? "", /2 extension runs deep/u);
		assert.equal(deep.calls.length + readOnly.calls.length + gated.calls.length + defaultOnly.calls.length, 0);
	});

	it("refuses writable or yolo runs in a read-only session while allowing read-only runs", async (t) => {
		const h = harness(t, { ceilings: yolo, readOnly: () => true });
		await assert.rejects(h.service.start(base), runError("refused"));
		await assert.rejects(h.service.start({ ...base, readOnly: true, autonomy: "yolo" }), runError("refused"));
		const { id } = await h.service.start({ ...base, readOnly: true });
		assert.equal((await h.service.wait(id)).outcome, "succeeded");
		assert.ok((h.calls[0] as Call).args.includes("--read-only"));
	});

	it("keeps a run's PanCode data in a home inside a granted write root, and digests it once the run ended", async (t) => {
		const root = runScratchDir(t, "run-home-");
		const read: Array<[string, string]> = [];
		const homes: ExtensionRunHomes = {
			writeRoots: [root],
			env: (home) => ({ PANCODE_DATA_DIR: join(home, "data") }),
			digest: (home, cwd) => {
				read.push([home, cwd]);
				const gates = { reached: [], interviews: 0, answered: 0, unscripted: 0, unanswered: 0 };
				return { sessionId: "s1", gates, refusals: { hookBlocks: 0, toolRefusals: 0 }, loopGuardBlocks: 0, tokens: null };
			},
		};
		const bare = harness(t);
		await assert.rejects(
			bare.service.start({ ...base, home: join(root, "a") }),
			/home needs a write root the operator granted/u,
		);
		const h = harness(t, { sourceEnv: { ...sourceEnv, PLACE_ONLY: "p", PANCODE_REQUIRE_HOME_PREFIX: "1" }, homes });
		await assert.rejects(h.service.start({ ...base, home: "rel" }), /home must be an absolute path/u);
		await assert.rejects(h.service.start({ ...base, home: tmpdir() }), /outside every path the operator granted/u);
		writeFileSync(join(root, "file"), "");
		await assert.rejects(h.service.start({ ...base, home: join(root, "file") }), /is not a directory/u);
		const outside = runScratchDir(t, "run-home-outside-");
		const escapeLink = join(root, "escape");
		symlinkSync(join(outside, "sub"), escapeLink);
		await assert.rejects(h.service.start({ ...base, home: `${escapeLink}/..` }), /outside every path/u);
		const symlinkedHome = join(root, "symlinked-home");
		mkdirSync(symlinkedHome, { mode: 0o755 });
		symlinkSync(outside, join(symlinkedHome, "data"));
		await assert.rejects(h.service.start({ ...base, home: symlinkedHome }), /not a plain directory/u);
		const project = join(root, "project");
		const home = join(root, "e1", "home");
		mkdirSync(home, { recursive: true, mode: 0o755 });
		chmodSync(home, 0o755);
		const { id } = await h.service.start({ ...base, cwd: { path: project }, home });
		if (process.platform !== "win32") assert.equal(statSync(home).mode & 0o777, 0o700);
		for (const role of ["data", "state", "cache"]) {
			assert.ok(existsSync(join(home, role)), role);
			if (process.platform !== "win32") assert.equal(statSync(join(home, role)).mode & 0o777, 0o700, role);
		}
		const call = h.calls[0] as Call;
		assert.equal(call.args[call.args.indexOf("--cwd") + 1], project);
		assert.equal(call.options.env?.PANCODE_DATA_DIR, join(home, "data"));
		assert.equal(call.options.env?.PANCODE_REQUIRE_HOME_PREFIX, undefined);
		assert.equal(call.options.env?.PLACE_ONLY, "p", "a path place reads its own env allowlist");
		assert.equal((await h.service.wait(id)).outcome, "succeeded");
		assert.equal((await h.service.digest(id)).sessionId, "s1");
		assert.deepEqual(read, [[home, project]]);
		const plain = await h.service.start(base);
		await h.service.wait(plain.id);
		assert.equal(h.calls[1]?.options.env?.PLACE_ONLY, undefined);
		await assert.rejects(h.service.digest(plain.id), /started without a home/u);
	});

	it("runs another extension's command only when declared, and counts it toward the run depth", async (t) => {
		const root = runScratchDir(t, "run-command-");
		const homes: ExtensionRunHomes = {
			writeRoots: [root],
			env: (home) => ({ PANCODE_DATA_DIR: join(home, "data") }),
			digest: () => assert.fail("not read"),
		};
		const request = { extension: "desk", command: "status", timeoutSeconds: 30 };
		const undeclared = harness(t);
		await assert.rejects(undeclared.service.command(request), /does not declare runs\.commands/u);
		const h = harness(t, { ceilings: { commands: true }, homes });
		await assert.rejects(h.service.command({ ...request, extension: "--evil" }), /extension must be/u);
		await assert.rejects(h.service.command({ ...request, timeoutSeconds: 601 }), /timeoutSeconds/u);
		const home = join(root, "home");
		const answer = await h.service.command({ ...request, cwd: { path: root }, home });
		assert.equal(answer.exitCode, 0);
		assert.match(answer.stdout, /"type":"run_end"/u);
		const call = h.calls[0] as Call;
		assert.deepEqual(call.args, ["/pancode.js", "extensions", "run", "desk", "status", "--json"]);
		assert.equal(call.options.cwd, root);
		assert.equal(call.options.timeoutMs, 30_000);
		assert.equal(call.options.env?.PANCODE_DATA_DIR, join(home, "data"));
		assert.equal(call.options.env?.PANCODE_EXTENSION_RUN_DEPTH, "1");
		assert.equal(call.options.env?.SECRET_TOKEN, undefined);
		const deep = harness(t, { ceilings: { commands: true }, sourceEnv: depth("2") });
		await assert.rejects(deep.service.command(request), /runs\.command: .*2 extension runs deep/u);
		assert.equal(deep.calls.length, 0);
	});

	it("says why an answers text is no valid answers file before any run starts", async (t) => {
		const h = harness(t);
		assert.equal(await h.service.refusal({ answers: "answers: []\n" }), null);
		assert.match((await h.service.refusal({ answers: "answers: 5\n" })) ?? "", /answers/u);
		assert.match((await h.service.refusal({ answers: "x".repeat(65 * 1024) })) ?? "", /exceed 64 KiB/u);
		await assert.rejects(h.service.start({ ...base, answers: "x".repeat(65 * 1024) }), /exceed 64 KiB/u);
		assert.equal(h.calls.length, 0);
	});

	it("reports frames a slow reader lost to the window", async (t) => {
		const h = harness(t);
		const { id } = await h.service.start({ ...base, prompt: "flood" });
		await h.service.wait(id);
		const page = await h.service.frames(id, { cursor: 0, limit: 1 });
		assert.ok(page.dropped > 0);
		assert.equal(page.next, page.dropped + 1);
	});
});

describe("runs, long commands and verbs in a manifest", () => {
	const runtime = (extra: Record<string, unknown>) =>
		parseExtensionRuntimeV2({
			api: 2,
			entrypoint: "extension.mjs",
			commands: [{ name: "drive", description: "drive" }],
			...extra,
		});
	const runs = { runs: { maxTimeoutSeconds: 600 } };

	it("refuses a capability declared without the one it needs", () => {
		const long = { commands: [{ name: "drive", description: "drive", long: true, timeoutMs: 3_600_000 }] };
		assert.throws(() => runtime(long), /long.*needs runtime\.services\.runs/u);
		assert.equal(runtime({ ...long, services: runs }).commands[0]?.timeoutMs, 3_600_000);
		assert.throws(
			() => runtime({ commands: [{ name: "drive", description: "drive", timeoutMs: 3_600_000 }] }),
			/timeoutMs/u,
		);
		assert.equal(runtime({ services: { worktrees: true } }).services?.worktrees, true);
		assert.throws(() => runtime({ services: { claims: true } }), /claims.*services\.verify/u);
		assert.throws(() => runtime({ cli: [{ verb: "go", command: "missing", summary: "go" }] }), /runtime\.cli/u);
		assert.throws(() => runtime({ cli: [{ verb: "Go", command: "drive", summary: "go" }] }), /runtime\.cli\[0\]\.verb/u);
		assert.deepEqual(runtime({ services: runs }).services?.runs?.autonomy, ["default"]);
	});

	it("lets only a command answer the operator past the limits a model-bound answer keeps", () => {
		const declaration = runtime({});
		const long = "x".repeat(40_000);
		assert.equal(parseExtensionOutputV2({ text: long, stderr: "note" }, declaration, "command").text, long);
		for (const origin of ["tool", "observation", "action"] as const) {
			assert.throws(() => parseExtensionOutputV2({ text: long }, declaration, origin), /text/u, origin);
			assert.throws(() => parseExtensionOutputV2({ text: "ok", stderr: "note" }, declaration, origin), /only a command/u);
		}
		assert.throws(
			() => parseExtensionOutputV2({ text: "y".repeat(RUNTIME_V2_LIMITS.commandTextChars + 1) }, declaration, "command"),
			/text/u,
		);
	});

	it("reports runs, worktrees, long commands and verbs as envelope growth", () => {
		const base = capabilityEnvelope(runtime({}));
		const grown = capabilityEnvelope(
			runtime({
				commands: [{ name: "drive", description: "drive", long: true }],
				services: { ...runs, worktrees: true },
				cli: [{ verb: "drive-it", command: "drive", summary: "drive" }],
			}),
		);
		const growth = envelopeGrowth(base, grown);
		for (const expected of [/headless PanCode runs/u, /git worktrees/u, /long-running commands: drive/u, /drive-it/u])
			assert.ok(
				growth.some((line) => expected.test(line)),
				`${expected} in ${JSON.stringify(growth)}`,
			);
		assert.deepEqual(envelopeGrowth(grown, grown), []);
	});

	it("declares a verb's path flags and runs.commands, and reports each as growth", () => {
		const verb = (paths: unknown, services: Record<string, unknown> = runs) =>
			runtime({ services, cli: [{ verb: "go", command: "drive", summary: "go", ...(paths ? { paths } : {}) }] });
		assert.deepEqual(verb([{ flag: "--out", access: "write" }]).cli?.[0]?.paths, [{ flag: "--out", access: "write" }]);
		assert.equal(verb(undefined).cli?.[0]?.paths, undefined);
		assert.throws(() => verb([{ flag: "--cwd", access: "read" }]), /cannot name a path grant/u);
		assert.throws(
			() =>
				verb([
					{ flag: "--a", access: "read" },
					{ flag: "--a", access: "write" },
				]),
			/repeats '--a'/u,
		);
		assert.throws(() => verb([{ flag: "out", access: "read" }]), /paths\[0\]\.flag/u);
		assert.throws(() => verb([{ flag: "--a", access: "exec" }]), /paths\[0\]\.access/u);
		assert.throws(() => verb(Array.from({ length: 9 }, (_, i) => ({ flag: `--f${i}`, access: "read" }))), /paths/u);
		const commands = { runs: { maxTimeoutSeconds: 600, commands: true } };
		assert.equal(verb(undefined, commands).services?.runs?.commands, true);
		const growth = envelopeGrowth(
			capabilityEnvelope(verb(undefined)),
			capabilityEnvelope(verb([{ flag: "--out", access: "write" }], commands)),
		);
		for (const expected of [/pancode go --out \(write\)/u, /installed extensions' commands/u])
			assert.ok(
				growth.some((line) => expected.test(line)),
				`${expected} in ${JSON.stringify(growth)}`,
			);
	});
});

describe("paths a verb's command line grants", () => {
	const declared = [
		{ flag: "--in", access: "read" as const },
		{ flag: "--out", access: "write" as const },
	];

	it("resolves each declared flag's value against the workspace, up to --", async (t) => {
		const env = await isolatePancodeEnv("pancode-grants-");
		t.after(env.restore);
		const ws = join(realpathSync(env.dir), "ws");
		mkdirSync(ws);
		writeFileSync(join(ws, "in.txt"), "");
		const grants = resolvePathGrants(declared, ["--in", "in.txt", "--json", "--out", "o", "--", "--in", "x"], ws);
		assert.deepEqual(
			grants.map(({ flag, access, path, exists }) => [flag, access, path, exists]),
			[
				["--in", "read", join(ws, "in.txt"), true],
				["--out", "write", join(ws, "o"), false],
			],
		);
		assert.deepEqual(resolvePathGrants(declared, ["--in"], ws), []);
		assert.deepEqual(resolvePathGrants(declared, ["--other", "/"], ws), []);
	});

	it("refuses the root, the home directory, PanCode's directories and a .pancode write root", async (t) => {
		const env = await isolatePancodeEnv("pancode-grants-");
		t.after(env.restore);
		const ws = join(realpathSync(env.dir), "ws");
		mkdirSync(join(ws, ".pancode"), { recursive: true });
		writeFileSync(join(ws, "file"), "");
		execFileSync("git", ["init", "-q"], { cwd: ws });
		mkdirSync(join(ws, "sub"));
		process.env.HOME = join(env.dir, "home");
		mkdirSync(process.env.HOME);
		const refusal = (argv: string[], from = ws): string => {
			try {
				resolvePathGrants(declared, argv, from);
			} catch (error) {
				assert.ok(error instanceof PathGrantError);
				return `${error.flag} ${error.value}: ${error.message}`;
			}
			return "granted";
		};
		assert.equal(refusal(["--in", "/"]), "--in /: cannot grant the filesystem root");
		assert.equal(refusal(["--in", process.env.HOME]), `--in ${process.env.HOME}: cannot grant the home directory itself`);
		const nestedHome = join(env.dir, "homes", "alice");
		mkdirSync(nestedHome, { recursive: true });
		process.env.HOME = nestedHome;
		assert.match(refusal(["--in", join(env.dir, "homes")]), /cannot grant an ancestor of the home directory/u);
		process.env.HOME = join(env.dir, "home");
		assert.match(refusal(["--in", join(env.dir, "config", "x")]), /overlaps PanCode-managed path/u);
		assert.match(refusal(["--out", env.dir]), /overlaps PanCode-managed path/u, "a root holding PanCode's data");
		assert.equal(refusal(["--in", ".pancode"]), "granted", "the workspace's .pancode may be read");
		assert.match(refusal(["--out", ".pancode/out"]), /overlaps PanCode-managed path .*\.pancode$/u);
		assert.match(refusal(["--out", "../.pancode"], join(ws, "sub")), /overlaps PanCode-managed path/u);
		const other = join(realpathSync(env.dir), "other-project");
		mkdirSync(join(other, ".pancode"), { recursive: true });
		assert.match(refusal(["--out", join(other, ".pancode", "out")]), /overlaps PanCode-managed path/u);
		assert.match(refusal(["--out", other]), /overlaps PanCode-managed path/u);
		symlinkSync(join(env.dir, "config", "sub"), join(ws, "config-link"));
		assert.match(refusal(["--in", "config-link/.."]), /overlaps PanCode-managed path/u);
		symlinkSync(join(ws, "loop"), join(ws, "loop"));
		assert.match(refusal(["--in", "loop"]), /cannot resolve path/u);
		const safeTarget = join(realpathSync(env.dir), "safe-dir");
		mkdirSync(join(safeTarget, "sub"), { recursive: true });
		symlinkSync(join(safeTarget, "sub"), join(ws, "safe-link"));
		const diverged = resolvePathGrants(declared, ["--out", "safe-link/../out"], ws);
		assert.equal(diverged[0]?.path, join(safeTarget, "out"));
		assert.equal(diverged[0]?.canonical, join(safeTarget, "out"));
		assert.equal(refusal(["--out", "file"]), "--out file: is not a directory");
	});

	it("creates an absent write root and releases it only while it is empty", async (t) => {
		const env = await isolatePancodeEnv("pancode-grants-");
		t.after(env.restore);
		const ws = join(realpathSync(env.dir), "ws");
		mkdirSync(ws);
		const grants = (out: string) => resolvePathGrants(declared, ["--out", out], ws);
		const created = createWriteRoots(grants("a/b"));
		assert.deepEqual(created, [join(ws, "a"), join(ws, "a", "b")]);
		releaseCreatedRoots(created);
		assert.equal(existsSync(join(ws, "a")), false);
		const kept = createWriteRoots(grants("c/d"));
		writeFileSync(join(ws, "c", "d", "result"), "");
		releaseCreatedRoots(kept);
		assert.ok(existsSync(join(ws, "c", "d", "result")));
		writeFileSync(join(ws, "e"), "");
		assert.throws(
			() => createWriteRoots(grants("e/f")),
			(error: unknown) => error instanceof PathGrantError && /ENOTDIR/u.test(error.message),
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
	api.handle("grant", async (args, ctx) => {
		const { readFileSync, writeFileSync } = await import("node:fs");
		const named = Object.fromEntries((ctx.paths ?? []).map((grant) => [grant.flag, grant]));
		const text = readFileSync(named["--in"].path, "utf8");
		if (ctx.argv.includes("--keep")) writeFileSync(named["--out"].path + "/copy.yaml", text);
		const bad = await ctx.yaml("a: [").then(() => null, (error) => error.message);
		const paths = (ctx.paths ?? []).map((grant) => [grant.flag, grant.access]);
		return { text: JSON.stringify({ paths, doc: await ctx.yaml(text), bad: typeof bad }) };
	});
};
`;

async function extensionFixture(t: TestContext, prefix: string) {
	const env = await isolatePancodeEnv(prefix);
	const previous = process.cwd();
	const operators: OperatorExtensions[] = [];
	t.after(async () => {
		try {
			for (const operator of operators.reverse()) await operator.dispose();
		} finally {
			process.chdir(previous);
			env.restore();
		}
	});
	process.env.HOME = env.dir;
	return {
		dir: env.dir,
		operator(
			workspace: string,
			sessionId: string,
			options: Pick<OperatorExtensionsOptions, "onlyId" | "readOnly" | "work"> = {},
		) {
			const operator = new OperatorExtensions({
				list: (root) => listInstalledExtensions(readServedPlugins, root, { all: true }),
				context: () => ({ workspace, sessionId, mode: "interactive" }),
				isIdle: () => true,
				...options,
			});
			operators.push(operator);
			return operator;
		},
	};
}

function installPack(
	root: string,
	cwd: string,
	id: string,
	description: string,
	runtime: Record<string, unknown>,
	source: string,
) {
	mkdirSync(root);
	writeFileSync(
		join(root, "pancode-extension.json"),
		JSON.stringify({ id, description, version: "1.0.0", runtime: { api: 2, entrypoint: "extension.mjs", ...runtime } }),
	);
	writeFileSync(join(root, "extension.mjs"), source);
	assert.ok(installExtension(root, { cwd, scope: "user" }).extension?.loadable, id);
}

describe("an extension's project directory", () => {
	it("sits under the repository root's .pancode/data, and refuses a component that is not a plain directory", (t) => {
		const root = runScratchDir(t, "ext-project-");
		execFileSync("git", ["-C", root, "init", "-q"]);
		mkdirSync(join(root, "sub"));
		const project = extensionProjectDir(join(root, "sub"), "arena");
		assert.deepEqual(project, { root, dir: join(root, ".pancode", "data", "arena") });
		assert.throws(() => extensionProjectDir(root, "../escape"), /invalid extension id/u);
		assert.throws(() => extensionProjectDir(root, "a/b"), /invalid extension id/u);
		assert.throws(() => extensionProjectDir(root, ".."), /invalid extension id/u);
		// Read-only validation allows absent directories without creating them.
		assert.doesNotThrow(() => assertPlainProjectDir(project));
		assert.equal(existsSync(join(root, ".pancode")), false);
		assert.deepEqual(prepareProjectDir(project), [
			join(root, ".pancode"),
			join(root, ".pancode", "data"),
			join(root, ".pancode", "data", "arena"),
		]);
		assert.deepEqual(prepareProjectDir(project), []);
		assert.doesNotThrow(() => assertPlainProjectDir(project));
		rmSync(join(root, ".pancode", "data"), { recursive: true });
		symlinkSync(tmpdir(), join(root, ".pancode", "data"));
		assert.throws(() => prepareProjectDir(project), /not a plain directory/u);
		assert.throws(() => assertPlainProjectDir(project), /not a plain directory/u);
	});

	it("isolates ctx.projectDir between two packs and enforces read-only sessions", async (t) => {
		const env = await extensionFixture(t, "pancode-ext-proj-iso-");
		const repo = join(env.dir, "repo");
		const sub = join(repo, "sub");
		mkdirSync(sub, { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: repo });
		const makePack = (id: string, readWorkspace: boolean) => {
			const src = join(env.dir, `src-${id}`);
			installPack(
				src,
				repo,
				id,
				`Pack ${id}`,
				{
					state: { project: true },
					permissions: readWorkspace ? { fs: { read: ["workspace"] } } : {},
					commands: [{ name: "probe", description: "probe projectDir" }],
				},
				`import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (api) {
  api.handle("probe", (args, ctx) => {
    const [op, file, content] = args.split(" ");
    if (op === "write") {
      writeFileSync(join(ctx.projectDir, file), content);
      return { text: "wrote:" + ctx.projectDir };
    }
    if (op === "read") return { text: readFileSync(join(ctx.projectDir, file), "utf8") };
    if (op === "peek") {
      try {
        return { text: "leaked:" + readFileSync(file, "utf8") };
      } catch (e) {
        return { text: "blocked:" + (e && e.code ? e.code : String(e)) };
      }
    }
    return { text: String(ctx.projectDir) };
  });
}
`,
			);
		};
		makePack("pack-alpha", false);
		makePack("pack-beta", true);
		process.chdir(repo);

		const writer = env.operator(repo, "s1");
		assert.equal((await writer.reload("startup")).status, "committed");

		const wroteA = await writer.invoke(extensionInvocation("pack-alpha", "probe"), "write secret.txt alpha-secret");
		assert.match(wroteA.text, /^wrote:/);
		const alphaSecretPath = join(realpathSync(repo), ".pancode", "data", "pack-alpha", "secret.txt");
		assert.equal(readFileSync(alphaSecretPath, "utf8"), "alpha-secret");

		// Even with workspace read permission, pack-beta cannot read pack-alpha's projectDir.
		const peekB = await writer.invoke(extensionInvocation("pack-beta", "probe"), `peek ${alphaSecretPath}`);
		assert.match(peekB.text, /^blocked:/, `pack-beta unexpectedly read pack-alpha's file: ${peekB.text}`);

		// In a read-only session from a subdirectory, pack-alpha reads its own projectDir but cannot write to it.
		const reader = env.operator(sub, "s2", { onlyId: "pack-alpha", readOnly: () => true });
		assert.equal((await reader.reload("startup")).status, "committed");
		const readA = await reader.invoke(extensionInvocation("pack-alpha", "probe"), "read secret.txt");
		assert.equal(readA.text, "alpha-secret");
		await assert.rejects(
			() => reader.invoke(extensionInvocation("pack-alpha", "probe"), "write ro.txt nope"),
			/Access to this API has been restricted|EACCES|EROFS|ERR_ACCESS_DENIED/u,
		);

		// A symlink planted along .pancode/data/pack-alpha is refused even in a read-only session.
		await writer.dispose();
		await reader.dispose();
		rmSync(join(repo, ".pancode", "data", "pack-alpha"), { recursive: true });
		symlinkSync(tmpdir(), join(repo, ".pancode", "data", "pack-alpha"));
		const badReader = env.operator(repo, "s3", { onlyId: "pack-alpha", readOnly: () => true });
		await badReader.reload("startup");
		await assert.rejects(
			() => badReader.invoke(extensionInvocation("pack-alpha", "probe"), "read secret.txt"),
			/not a plain directory/u,
		);
	});
});

type VerbStep = [expected: number | null, ...args: Parameters<typeof runPackVerb>] | { disable: string };
/** Exercise the same source API, in order, without redirecting the reporter's streams. */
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
	const result = await runCli([probe, JSON.stringify(steps)], {
		cwd,
		env: process.env,
		cli: "--eval",
		node: ["--import", import.meta.resolve("tsx"), "--input-type=module"],
		timeoutMs: 120_000,
	});
	assert.equal(result.code, 0, result.stderr);
	return result;
}

describe("an installed extension's work services", () => {
	async function installDriver(t: TestContext) {
		const env = await extensionFixture(t, "pancode-ext-runs-");
		const root = join(env.dir, "source");
		const cwd = join(env.dir, "workspace");
		mkdirSync(cwd);
		installPack(
			root,
			cwd,
			"driver",
			"Drives headless runs",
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
						summary: "reads and writes what it is granted",
						paths: [
							{ flag: "--in", access: "read" },
							{ flag: "--out", access: "write" },
						],
					},
				],
			},
			driverSource,
		);
		process.chdir(cwd);
		// Stands in for \`pancode run --output-format stream-json\`: one run_end frame, whatever it was asked.
		const fakeRun = join(env.dir, "fake-run.mjs");
		writeFileSync(
			fakeRun,
			'process.stdout.write(JSON.stringify({ type: "run_end", outcome: "succeeded", exitCode: 0 }) + "\\n");\n',
		);
		return { cwd, env, launch: { file: process.execPath, args: [fakeRun] } };
	}

	it("a long command reports progress and waits on a run it started; others get no progress", async (t) => {
		const { cwd, env, launch } = await installDriver(t);
		const operator = env.operator(cwd, "attended", {
			onlyId: "driver",
			work: { launch, env: { PATH: process.env.PATH ?? "" } },
		});
		assert.equal((await operator.reload("startup")).status, "committed");
		const progress: string[] = [];
		const signal = new AbortController().signal;
		const output = await operator.invoke(extensionInvocation("driver", "drive"), "now", [], signal, (text) =>
			progress.push(text),
		);
		assert.deepEqual(output, { text: "succeeded string", exitCode: 0 });
		// The rate limit may fold "waited" into "finished"; the last line still arrives before the answer.
		assert.equal(progress[0], "starting now");
		assert.equal(progress.at(-1), "finished");
		const heard = progress.length;
		const plain = await operator.invoke(extensionInvocation("driver", "plain"), "", [], signal, (text) =>
			progress.push(text),
		);
		assert.equal(plain.text, "undefined object");
		assert.equal(progress.length, heard);
	});

	it("a declared verb passes its arguments as given and prints the answer verbatim", async (t) => {
		const { cwd } = await installDriver(t);
		const argv = ["sub", "--help", "--cwd", cwd, "--", "-x y"];
		const absent = join(cwd, "absent");
		const { stdout, stderr } = await checkVerbs(cwd, [
			[4, "drive-plain", argv],
			[2, "drive-plain", [], "--no-skills is not honored"],
			[2, "drive-plain", ["--cwd", absent]],
			[null, "not-a-verb", []],
			{ disable: "driver" },
			[2, "drive-plain", []],
		]);
		assert.equal(stdout, `undefined object ${argv.join(" ")} ${JSON.stringify(argv)}\n`);
		assert.equal(
			stderr,
			[
				"plain: a note",
				"error: --no-skills is not honored",
				`pancode drive-plain: --cwd ${absent}: not a directory`,
				"see: pancode drive-plain --help",
				"pancode drive-plain: extension:driver is disabled; pancode extensions enable driver enables it",
				"",
			].join("\n"),
		);
	});

	it("a verb reads and writes only the paths its command line grants, and parses YAML in the host", async (t) => {
		const { cwd } = await installDriver(t);
		writeFileSync(join(cwd, "in.yaml"), "a: [1, 2]\n");
		const grant = (out: string, ...args: string[]) => ["--in", "in.yaml", "--out", out, ...args];
		const { stdout, stderr } = await checkVerbs(cwd, [
			[0, "drive-grant", grant("made/out", "--keep")],
			[0, "drive-grant", grant("released")],
			[2, "drive-grant", grant(".pancode/x")],
		]);
		const answers = stdout.split("\n").filter((line) => line.startsWith('{"paths"'));
		assert.deepEqual(JSON.parse(answers[0] ?? "null"), {
			paths: [
				["--in", "read"],
				["--out", "write"],
			],
			doc: { a: [1, 2] },
			bad: "string",
		});
		assert.equal(readFileSync(join(cwd, "made", "out", "copy.yaml"), "utf8"), "a: [1, 2]\n");
		assert.equal(existsSync(join(cwd, "released")), false, "an unused write root the runner made is removed");
		assert.match(
			stderr,
			/pancode drive-grant: --out \.pancode\/x: overlaps PanCode-managed path .*\nsee: pancode drive-grant --help\n/u,
		);
	});

	it("a verb the bundled index lists names the pack to install when it is absent", async (t) => {
		await isolatePancodeEnvForTest(t, "pancode-ext-absent-");
		const { stderr } = await checkVerbs(process.cwd(), [[2, "arena", ["list"]]]);
		assert.equal(
			stderr,
			"pancode arena: extension:arena is not installed; pancode hub install extension:arena installs it\n",
		);
	});

	it("transient worktrees created by a command are removed before invoke resolves", async (t) => {
		const env = await extensionFixture(t, "ext-scope-cleanup-");
		const root = join(env.dir, "pack");
		const repo = join(env.dir, "repo");
		mkdirSync(repo);
		const git = (args: string[]): void => {
			execFileSync("git", args, {
				cwd: repo,
				env: {
					...process.env,
					GIT_AUTHOR_NAME: "Test",
					GIT_AUTHOR_EMAIL: "test@example.com",
					GIT_COMMITTER_NAME: "Test",
					GIT_COMMITTER_EMAIL: "test@example.com",
				},
				stdio: "ignore",
			});
		};
		git(["init", "-q"]);
		writeFileSync(join(repo, "f.txt"), "hello\n");
		git(["add", "f.txt"]);
		git(["commit", "-q", "-m", "init"]);
		installPack(
			root,
			repo,
			"wt-scope",
			"Creates a transient worktree and returns its path",
			{
				commands: [{ name: "make", description: "make" }],
				services: { worktrees: true },
			},
			`export default (api) => {
				api.handle("make", async (_args, ctx) => {
					const wt = await ctx.worktrees.create({ base: "HEAD" });
					return { text: wt.path };
				});
			};`,
		);
		process.chdir(repo);
		const operator = env.operator(repo, "attended", { onlyId: "wt-scope" });
		assert.equal((await operator.reload("startup")).status, "committed");
		const output = await operator.invoke(extensionInvocation("wt-scope", "make"), "", [], new AbortController().signal);
		assert.ok(output.text);
		assert.equal(existsSync(output.text), false);
	});
});

describe("extension run service: routes a run may leave to the operator", () => {
	const CONNECTIONS = [
		{ id: "chat", runtime: "openai-compatible", auth: { apiKeyEnvVar: "CHAT_KEY" } },
		{ id: "other", runtime: "openai-compatible", auth: { apiKeyEnvVar: "OTHER_KEY" } },
	] as const;
	function routed(t: TestContext, defaultConnection: string | null, placeConnection?: string) {
		const policy = (id: string | null) => ({ connections: CONNECTIONS, passEnv: [], defaultConnection: id });
		return harness(t, {
			ceilings: { maxCostUsd: null },
			launch: { file: "node", args: ["/pancode.js"] },
			sourceEnv: { PATH: "/bin", CHAT_KEY: "c", OTHER_KEY: "o" },
			envPolicy: policy(defaultConnection),
			resolvePlace: () => ({
				cwd: "/w",
				workspaceRoot: "/w",
				...(placeConnection === undefined ? {} : { envPolicy: policy(placeConnection) }),
			}),
			spawn: async (_file, _args, options = {}) => {
				options.output?.onStdout?.(Buffer.from('{"type":"run_end","outcome":"succeeded","exitCode":0}\n'));
				return result({});
			},
		});
	}
	const go = { prompt: "go", timeoutSeconds: 60 };
	async function startRouted(t: TestContext, request: ExtensionRunRequest, placeConnection?: string) {
		const h = routed(t, "chat", placeConnection);
		await h.service.wait((await h.service.start(request)).id);
		const call = h.calls[0];
		assert.ok(call);
		return call;
	}

	it("omits --connection and --model when a run names neither, and passes the default connection's credentials", async (t) => {
		const call = await startRouted(t, { ...go, delegate: false });
		assert.equal(call.args.includes("--connection"), false);
		assert.equal(call.args.includes("--model"), false);
		assert.deepEqual(call.args.slice(1, 5), ["run", "--cwd", "/w", "--no-delegate"]);
		assert.equal(call.options.env?.CHAT_KEY, "c");
		assert.equal(call.options.env?.OTHER_KEY, undefined);
	});

	it("takes the default connection of a place that brings its own settings", async (t) => {
		const call = await startRouted(t, go, "other");
		assert.equal(call.options.env?.OTHER_KEY, "o");
		assert.equal(call.options.env?.CHAT_KEY, undefined);
	});

	it("keeps dispatch unless delegate is false, and a named route gets only its own credentials", async (t) => {
		const call = await startRouted(t, { ...go, connection: "other", model: "m" });
		assert.equal(call.args.includes("--no-delegate"), false);
		assert.deepEqual(call.args.slice(4, 8), ["--connection", "other", "--model", "m"]);
		assert.equal(call.options.env?.OTHER_KEY, "o");
		assert.equal(call.options.env?.CHAT_KEY, undefined);
	});

	it("refuses half a route and a delegate other than false", async (t) => {
		const h = routed(t, null);
		await assert.rejects(
			h.service.start({ ...go, connection: "chat" }),
			runError("invalid", /connection and model go together/u),
		);
		await assert.rejects(h.service.start({ ...go, model: "m" }), runError("invalid"));
		await assert.rejects(
			h.service.start({ ...go, delegate: true as unknown as false }),
			runError("invalid", /delegate may only be false/u),
		);
		assert.equal(h.calls.length, 0);
	});

	it("scopes preset credentials by slot and fails closed on unknown or Object.prototype preset names", async (t) => {
		const env = await isolatePancodeEnvForTest(t, "run-preset-creds-");
		const root = realpathSync(env.dir);
		const homesRoot = join(root, "homes");
		mkdirSync(homesRoot);
		const connections = [
			{ id: "preset-chat", runtime: "anthropic", auth: { apiKeyEnvVar: "PRESET_CHAT_KEY" } },
			{ id: "pin-chat", runtime: "openai", auth: { apiKeyEnvVar: "PIN_CHAT_KEY" } },
			{ id: "worker-gw", runtime: "litellm", auth: { apiKeyEnvVar: "WORKER_KEY" } },
			{ id: "unrelated", runtime: "openai", auth: { apiKeyEnvVar: "UNRELATED_KEY" } },
		];
		const settings = {
			...DEFAULT_SETTINGS,
			connections,
			chat: { ...DEFAULT_SETTINGS.chat, connection: "unrelated", model: "fallback-model" },
			presets: {
				use: null,
				hybrid: { chat: "preset-chat/opus", workers: "worker-gw/qwen" },
				"shared-chat": { chat: "preset-chat/opus", harness: "preset-chat/haiku", workers: "worker-gw/qwen" },
			},
		};
		const fromSettings = presetConnectionsFromSettings(settings);
		const startEnv = {
			PATH: "/bin",
			PRESET_CHAT_KEY: "pc",
			PIN_CHAT_KEY: "pin",
			WORKER_KEY: "wk",
			UNRELATED_KEY: "un",
		};
		const makeHarness = (presetConnections: typeof fromSettings) =>
			harness(t, {
				ceilings: { maxCostUsd: null },
				launch: { file: "node", args: ["/pancode.js"] },
				sourceEnv: startEnv,
				envPolicy: { connections, passEnv: [], defaultConnection: "unrelated", presetConnections },
				resolvePlace: () => ({ cwd: root, workspaceRoot: root }),
				homes: {
					writeRoots: [homesRoot],
					env: () => ({}),
					digest: () => {
						throw new Error("unused");
					},
				},
				spawn: async (_file, _args, options = {}) => {
					options.output?.onStdout?.(Buffer.from('{"type":"run_end","outcome":"succeeded","exitCode":0}\n'));
					return result({});
				},
			});

		const h = makeHarness(fromSettings);

		// Unpinned preset forwards preset chat + non-chat slot keys, never pinned or unrelated keys.
		await h.service.wait((await h.service.start({ ...go, preset: "hybrid" })).id);
		const unpinned = h.calls[0] as Call;
		assert.deepEqual(unpinned.args.slice(4, 6), ["--preset", "hybrid"]);
		assert.equal(unpinned.options.env?.PRESET_CHAT_KEY, "pc");
		assert.equal(unpinned.options.env?.WORKER_KEY, "wk");
		assert.equal(unpinned.options.env?.PIN_CHAT_KEY, undefined);
		assert.equal(unpinned.options.env?.UNRELATED_KEY, undefined);

		// Pinned --connection overrides preset chat: chat-only preset connection key is withheld, non-chat slots stay.
		await h.service.wait((await h.service.start({ ...go, connection: "pin-chat", model: "m", preset: "hybrid" })).id);
		const pinned = h.calls[1] as Call;
		assert.deepEqual(pinned.args.slice(4, 10), ["--preset", "hybrid", "--connection", "pin-chat", "--model", "m"]);
		assert.equal(pinned.options.env?.PIN_CHAT_KEY, "pin");
		assert.equal(pinned.options.env?.WORKER_KEY, "wk");
		assert.equal(pinned.options.env?.PRESET_CHAT_KEY, undefined);
		assert.equal(pinned.options.env?.UNRELATED_KEY, undefined);

		// When a non-chat slot also names the preset chat connection, pinned chat still forwards it for that slot.
		await h.service.wait(
			(await h.service.start({ ...go, connection: "pin-chat", model: "m", preset: "shared-chat" })).id,
		);
		const shared = h.calls[2] as Call;
		assert.equal(shared.options.env?.PIN_CHAT_KEY, "pin");
		assert.equal(shared.options.env?.WORKER_KEY, "wk");
		assert.equal(shared.options.env?.PRESET_CHAT_KEY, "pc");
		assert.equal(shared.options.env?.UNRELATED_KEY, undefined);

		// Unknown and Object.prototype names fail closed without creating home or leaving answers files behind,
		// both for the null-prototype map and for a plain object literal map.
		const plainMap = { hybrid: { chat: "preset-chat", other: ["worker-gw"] } };
		for (const candidate of [h, makeHarness(plainMap)]) {
			for (const name of ["missing-preset", "toString", "valueOf", "hasOwnProperty"]) {
				const home = join(homesRoot, `rejected-${name}`);
				await assert.rejects(
					candidate.service.start({ ...go, preset: name, answers: "answers: []\n", home }),
					runError("invalid", /is not defined/u),
				);
				assert.equal(existsSync(home), false);
				assert.deepEqual(readdirSync(candidate.tempRoot), []);
			}
		}
		assert.equal(h.calls.length, 3);
	});
});

describe("a runtime that declares worktrees", () => {
	it("reads its own worktrees but no other extension's, and learns the PanCode version", async (t) => {
		const env = await extensionFixture(t, "ext-own-worktrees-");
		const root = join(env.dir, "pack");
		mkdirSync(join(env.dir, "repo"));
		const repo = realpathSync(join(env.dir, "repo"));
		execFileSync("git", ["init", "-q"], { cwd: repo });
		writeFileSync(join(repo, "f.txt"), "hello\n");
		execFileSync("git", ["add", "f.txt"], { cwd: repo });
		execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
		const other = join(repo, ".pancode", "worktrees", "ext-other");
		mkdirSync(other, { recursive: true });
		writeFileSync(join(other, "secret.txt"), "no\n");
		installPack(
			root,
			repo,
			"wt-read",
			"Reads a file in its own worktree",
			{
				commands: [{ name: "read", description: "read" }],
				services: { worktrees: true },
			},
			`import { readFileSync, writeFileSync } from "node:fs";
			import { join } from "node:path";
			export default (api) => {
				api.handle("read", async (_args, ctx) => {
					const wt = await ctx.worktrees.create({ base: "HEAD", keep: true });
					const own = readFileSync(join(wt.path, "f.txt"), "utf8").trim();
					let other = "read";
					try { readFileSync(${JSON.stringify(join(other, "secret.txt"))}, "utf8"); } catch (error) { other = error.code; }
					let wrote = "wrote";
					try { writeFileSync(join(wt.path, "nope.txt"), "x"); } catch (error) { wrote = error.code; }
					return { text: JSON.stringify({ own, other, wrote, wtPath: wt.path, version: ctx.snapshot.pancodeVersion }) };
				});
			};`,
		);
		const noservice = join(env.dir, "pack-noservice");
		installPack(
			noservice,
			repo,
			"wt-noservice",
			"Workspace reader without services.worktrees",
			{
				permissions: { fs: { read: ["workspace"] } },
				commands: [{ name: "peek", description: "peek" }],
			},
			`import { readFileSync } from "node:fs";
			export default (api) => {
				api.handle("peek", (args) => {
					try { return { text: "leaked:" + readFileSync(args, "utf8").trim() }; }
					catch (error) { return { text: "blocked:" + error.code }; }
				});
			};`,
		);
		process.chdir(repo);
		const operator = env.operator(repo, "attended");
		assert.equal((await operator.reload("startup")).status, "committed");
		const output = await operator.invoke(extensionInvocation("wt-read", "read"), "", [], new AbortController().signal);
		const read = JSON.parse(output.text ?? "{}") as {
			own: string;
			other: string;
			wrote: string;
			wtPath: string;
			version: string;
		};
		assert.equal(read.own, "hello");
		assert.equal(read.other, "ERR_ACCESS_DENIED");
		assert.equal(read.wrote, "ERR_ACCESS_DENIED");
		assert.match(read.version, /^\d+\.\d+\.\d+/u);

		// A sibling extension with workspace read access but no services.worktrees cannot read ext-wt-read's worktree.
		const peek = await operator.invoke(
			extensionInvocation("wt-noservice", "peek"),
			join(read.wtPath, "f.txt"),
			[],
			new AbortController().signal,
		);
		assert.match(peek.text, /^blocked:/u, `wt-noservice unexpectedly read wt-read's worktree: ${peek.text}`);

		// A symlink planted along .pancode/worktrees/ext-wt-read is refused even in a read-only session.
		await operator.dispose();
		rmSync(join(repo, ".pancode", "worktrees", "ext-wt-read"), { recursive: true, force: true });
		symlinkSync(tmpdir(), join(repo, ".pancode", "worktrees", "ext-wt-read"));
		const parent = extensionWorktreeParent(repo, "wt-read");
		assert.ok(parent !== undefined);
		assert.throws(() => assertPlainWorktreeParent(parent), /not a plain directory/u);
		const badReader = env.operator(repo, "ro", { onlyId: "wt-read", readOnly: () => true });
		await badReader.reload("startup");
		await assert.rejects(
			() => badReader.invoke(extensionInvocation("wt-read", "read"), "", [], new AbortController().signal),
			/not a plain directory/u,
		);
	});
});

describe("a run home's digest", () => {
	it("counts gates, extension refusals and loop-guard blocks from the ledger and journal", () => {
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
				// The shape an extension tool's error reaches the ledger in through the gateway: owner stamped, details empty.
				{
					...toolResult("gateway", {}, true),
					payload: { toolName: "gateway", isError: true, owner: { kind: "extension", id: "wtfp" }, result: { details: {} } },
				} as SessionEntry,
				toolResult("gateway", { capability: "data" }, true),
			],
			[
				journalRecord("hook.ran", { origin: "extension", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRecord("hook.ran", { origin: "user", hook: "before_tool", effectKinds: ["block_tool"] }),
				journalRecord("middleware.fired", { ruleId: "guard.loop", effects: ["block_tool"], hook: "before_tool" }),
				journalRecord("middleware.fired", { ruleId: "guard.loop", effects: ["annotate_tool_result"], hook: "after_tool" }),
			],
			null,
		);
		assert.deepEqual(digest.gates, {
			reached: ["plan-introduction", "results-acceptance"],
			interviews: 2,
			answered: 1,
			unscripted: 1,
			unanswered: 0,
		});
		assert.deepEqual(digest.refusals, { hookBlocks: 1, toolRefusals: 2 });
		assert.equal(digest.loopGuardBlocks, 1);
		assert.equal(digest.tokens, null);
	});

	it("a parked interview names the checkpoints it put to the author", async () => {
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
		assert.deepEqual(parked.checkpoints, ["plan-introduction"]);
	});

	it("a run home reads the operator's installed SDK and vendored tools, and a missing SDK names the operator's directory", async (t) => {
		const env = await isolatePancodeEnv("pancode-run-home-components-");
		t.after(env.restore);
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
		const operatorTools = join(env.dir, "operator-data", "tools");
		const herdr = findPinnedProgram("herdr");
		assert.ok(herdr !== null);
		const platform = currentProgramPlatform();
		assert.ok(platform !== null);
		const herdrDownload = herdr.downloads[platform];
		assert.ok(herdrDownload !== undefined);
		const execName = process.platform === "win32" ? `${herdr.primaryBinary}.exe` : herdr.primaryBinary;
		const herdrDir = join(operatorTools, herdr.id, herdr.version);
		const herdrBinary = join(herdrDir, execName);
		const herdrBytes = `#!/bin/sh\nprintf 'herdr ${herdr.version}\\n'\n`;
		mkdirSync(herdrDir, { recursive: true });
		writeFileSync(herdrBinary, herdrBytes, { mode: 0o755 });
		chmodSync(herdrBinary, 0o755);
		writeFileSync(
			join(herdrDir, "pancode-install.json"),
			JSON.stringify({
				id: herdr.id,
				version: herdr.version,
				platform,
				sha256: herdrDownload.sha256,
				binarySha256: { [execName]: createHash("sha256").update(herdrBytes).digest("hex") },
			}),
		);
		const config = process.env.PANCODE_CONFIG_DIR;
		const home = join(env.dir, "out", "01-luna", "home");
		Object.assign(process.env, (await runHomes()).env(home));
		resetXdgCache();
		assert.equal(process.env.PANCODE_CONFIG_DIR, config, "a run home keeps the operator's config");

		const entry = resolveCopilotSdkEntry();
		assert.ok(entry !== null, "the run resolves the operator's copilot-sdk");
		assert.equal(realpathSync(entry), realpathSync(join(sdk, "sdk.mjs")));
		// A vendored tool the operator installed resolves from their toolchain root, not the home's empty one.
		assert.equal(resolveVendoredBinary("herdr")?.binaryPath, herdrBinary);

		// Without the component, the install hint names the operator's directory, never the run's home.
		for (const [error, dir] of [
			[new CopilotSdkUnavailableError(), join(operatorComponents, "copilot-sdk", COPILOT_SDK_VERSION)],
			[new ClaudeAgentSdkUnavailableError(), join(operatorComponents, "claude-agent-sdk", CLAUDE_AGENT_SDK_VERSION)],
		] as const) {
			assert.ok(error.message.includes(`separate component at ${dir};`), error.message);
			assert.ok(!error.message.includes(home), error.message);
		}
		assert.deepEqual(readdirSync(operatorComponents), ["copilot-sdk"]);
		assert.equal(existsSync(join(home, "data", "components")), false);
		assert.equal(existsSync(join(home, "data", "tools")), false);
	});
});

function toolResult(toolName: string, details: Record<string, unknown>, isError = false): SessionEntry {
	return {
		kind: "message",
		role: "tool_result",
		turnId: `t-${Math.random()}`,
		parentTurnId: null,
		timestamp: "2026-11-16T00:00:00.000Z",
		payload: { toolCallId: "c", toolName, isError, result: { content: [], details } },
	} as SessionEntry;
}

function journalRecord(k: string, data: Record<string, unknown>): TelemetryRecord {
	return { k, t: "2026-11-16T00:00:00.000Z", ctx: { sessionId: "s1" }, data } as unknown as TelemetryRecord;
}
