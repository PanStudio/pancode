// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildDescriptor, DEFAULT_PORTS } from "../../src/cli/configure-connection.js";
import { classifyDefaultConnection } from "../../src/cli/default-connection.js";
import {
	collectOnboardingRoutes,
	collectSetupCandidates,
	detectChatRoutes,
	headlessChatRoute,
	readLoopbackJson,
	useDetectedChatRoute,
} from "../../src/cli/detect-chat-routes.js";
import { readSettings, settingsPath, updateSettings } from "../../src/core/config.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { COPILOT_SDK_PACKAGE, COPILOT_SDK_VERSION } from "../../src/domains/install/copilot-sdk-install.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

test("discovery orders settings, descriptor env keys, PanCode logins, then bounded loopback models", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-detect-");
	t.after(() => home.restore());
	const sdk = join(
		home.dir,
		"data",
		"components",
		"copilot-sdk",
		COPILOT_SDK_VERSION,
		"node_modules",
		COPILOT_SDK_PACKAGE,
	);
	mkdirSync(sdk, { recursive: true });
	writeFileSync(join(sdk, "package.json"), JSON.stringify({ type: "module", main: "./index.js" }));
	writeFileSync(
		join(sdk, "index.js"),
		`import { EventEmitter } from "node:events";
export class CopilotClient {
	cliProcess = new EventEmitter();
	cliStartTimeout = null;
	state = "connected";
	async start() {}
	async getAuthStatus() { return { isAuthenticated: false }; }
}`,
	);
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
	process.env.OPENAI_API_KEY = "fake-key";
	process.env.ANTHROPIC_API_KEY = "fake-key";
	openAuthStorage().setApiKey("openai", "fake-stored-key");
	openAuthStorage().set("openai-codex", {
		type: "oauth",
		access: "fake-access",
		refresh: "fake-refresh",
		expires: Date.now() + 60_000,
		updatedAt: new Date().toISOString(),
	});
	updateSettings((settings) => {
		settings.connections = [{ id: "mine", runtime: "openai", defaultModel: "gpt-6-luna" }];
	});
	const signals: AbortSignal[] = [];
	const readJson = async (input: string, signal: AbortSignal) => {
		const url = new URL(input);
		assert.equal(url.hostname, "127.0.0.1");
		assert.ok(Object.values(DEFAULT_PORTS).includes(Number(url.port)));
		signals.push(signal);
		if (url.port === "1234") return { data: [{ id: "first-served" }, { id: "second-served" }] };
		return new Promise<unknown>(() => {});
	};
	const routes = await detectChatRoutes(readSettings(), readJson);
	assert.deepEqual(
		routes.map((route) => route.source),
		[
			"settings (mine)",
			"ANTHROPIC_API_KEY",
			"OPENAI_API_KEY",
			"PanCode stored API key (openai)",
			"PanCode stored login (openai-codex)",
			"http://127.0.0.1:1234",
		],
	);
	assert.equal(routes.find((route) => route.runtime.id === "anthropic")?.model, "claude-sonnet-5-5");
	assert.equal(routes.at(-1)?.model, "first-served");
	assert.equal(routes.find((route) => route.source === "OPENAI_API_KEY")?.model, "gpt-6-luna");
	assert.ok(signals.length > 1 && signals.every((signal) => signal.aborted));
	// One entry per endpoint, best source first: the configured target absorbs the OpenAI key and stored key.
	const candidates = await collectSetupCandidates(readSettings(), { readJson });
	assert.deepEqual(
		candidates.map((candidate) => [candidate.source, candidate.label]),
		[
			["configured-connection", "settings (mine)"],
			["stored-login", "PanCode stored login (openai-codex)"],
			["env-key", "ANTHROPIC_API_KEY"],
			["local-server", "http://127.0.0.1:1234"],
		],
	);
});

test("a detected chat route saves configure's descriptor only when no chat choice is saved", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-preserve-");
	t.after(() => home.restore());
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const runtime = registry.get("openai");
	assert.ok(runtime);
	const connection = buildDescriptor(runtime, "openai", { model: "gpt-6-luna", apiKeyEnv: "OPENAI_API_KEY" });
	const route = { source: "OPENAI_API_KEY", runtime, connection, model: "gpt-6-luna" };
	const first = useDetectedChatRoute(readSettings(), route);
	assert.equal(first.persisted, true);
	assert.deepEqual(readSettings().connections, [connection]);
	assert.equal(readSettings().chat.model, route.model);
	delete process.env.ANTHROPIC_API_KEY;
	writeFileSync(
		settingsPath(),
		"version: 2\nconnections:\n  - { id: broken, runtime: anthropic, defaultModel: saved-model, auth: { apiKeyRef: missing } }\nchat: { connection: broken, model: saved-model }\n",
	);
	assert.equal(classifyDefaultConnection(readSettings()).kind, "missing-credential");
	for (const dangling of [false, true]) {
		if (dangling) writeFileSync(settingsPath(), "version: 2\nchat: { connection: deleted, model: saved-model }\n");
		const before = readFileSync(settingsPath(), "utf8");
		const fallback = useDetectedChatRoute(readSettings(), route);
		assert.equal(fallback.persisted, false);
		assert.equal(fallback.settings.chat.connection, "openai");
		assert.equal(readFileSync(settingsPath(), "utf8"), before);
	}
});

test("headless borrowing counts model-less keys and takes --model for the only one", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-headless-");
	t.after(() => home.restore());
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
	// Every built-in key provider has a curated model, so the model-less one is a copy of anthropic without one.
	const anthropic = registry.get("anthropic");
	assert.ok(anthropic);
	registry.register({ ...anthropic, id: "modelless", displayName: "Modelless", credentialsEnvVar: "MODELLESS_API_KEY" });
	t.after(() => {
		registry.clear();
		registerBuiltinRuntimes(registry);
	});
	const before = readFileSync(settingsPath(), "utf8");
	process.env.OPENAI_API_KEY = "fake-key";
	process.env.MODELLESS_API_KEY = "fake-key";
	t.after(() => {
		delete process.env.MODELLESS_API_KEY;
	});
	const several = await headlessChatRoute(readSettings());
	assert.equal(several.kind, "several");
	assert.deepEqual(several.kind === "several" ? several.routes.map((route) => route.connection.id).sort() : [], [
		"modelless",
		"openai",
	]);
	const picked = await headlessChatRoute(readSettings(), "openai");
	assert.equal(picked.kind === "one" ? picked.route.model : picked.kind, "gpt-6-luna");
	delete process.env.OPENAI_API_KEY;
	assert.equal((await headlessChatRoute(readSettings())).kind, "needs-model");
	const withModel = await headlessChatRoute(readSettings(), undefined, { model: "claude-haiku-5-5" });
	assert.equal(withModel.kind === "one" ? withModel.settings.chat.model : withModel.kind, "claude-haiku-5-5");
	assert.equal(readFileSync(settingsPath(), "utf8"), before);
});

test("a local server's first chat model is adopted, never an embedding model listed before it", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-embed-");
	t.after(() => home.restore());
	initializePancodeHome();
	const readJson = async (input: string) => {
		const url = new URL(input);
		if (url.pathname === "/api/tags") return { models: [{ name: "nomic-embed-text:latest" }, { name: "qwen3:8b" }] };
		throw new Error("absent");
	};
	const routes = await detectChatRoutes(readSettings(), readJson);
	assert.equal(routes.find((route) => route.runtime.id === "ollama")?.model, "qwen3:8b");
});

test("a probed listener's model id with terminal control or format characters is never offered, nor an oversized answer", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-control-");
	t.after(() => home.restore());
	initializePancodeHome();
	const readJson = async (input: string) => {
		const url = new URL(input);
		if (url.port === String(DEFAULT_PORTS.lmstudio))
			return { data: [{ id: "qwen\x1b[8m hidden" }, { id: "evil\u202egnp" }, { id: "zero\u200bwidth" }] };
		if (url.port === String(DEFAULT_PORTS.vllm)) return { data: [{ id: "bad\x9bname" }, { id: "org/Qwen 3:8b@q4.é" }] };
		throw new Error("absent");
	};
	const routes = await detectChatRoutes(readSettings(), readJson);
	assert.equal(
		routes.some((route) => route.source === `http://127.0.0.1:${DEFAULT_PORTS.lmstudio}`),
		false,
	);
	assert.equal(
		routes.find((route) => route.source === `http://127.0.0.1:${DEFAULT_PORTS.vllm}`)?.model,
		"org/Qwen 3:8b@q4.é",
	);

	const { createServer } = await import("node:http");
	const server = createServer((_request, response) => {
		response.writeHead(200, { "content-type": "application/json" });
		response.end(`{"data":[{"id":"m"}],"pad":"${"x".repeat(2 * 1024 * 1024)}"}`);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => server.close());
	const { port } = server.address() as { port: number };
	await assert.rejects(readLoopbackJson(`http://127.0.0.1:${port}/v1/models`, new AbortController().signal));
});

test("headless borrowing never takes a saved copilot target, whatever memory points at", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-headless-copilot-");
	t.after(() => home.restore());
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
	process.env.ROUTEFIX_LITELLM_KEY = "fake-key";
	t.after(() => {
		delete process.env.ROUTEFIX_LITELLM_KEY;
	});
	for (const memory of ["copilot", "litellm", "none"]) {
		writeFileSync(
			settingsPath(),
			`version: 2\nconnections:\n  - { id: copilot, runtime: copilot-sdk, defaultModel: claude-opus-5.5 }\n  - { id: litellm, runtime: litellm, url: "http://127.0.0.1:9", defaultModel: m1, auth: { apiKeyEnvVar: ROUTEFIX_LITELLM_KEY } }\ncontext:\n  memory: { connection: ${memory}, model: m1 }\n`,
		);
		const found = await headlessChatRoute(readSettings(), undefined, { model: "dynamo/x" });
		const ids =
			found.kind === "one"
				? [found.route.connection.id]
				: found.kind === "several"
					? found.routes.map((r) => r.connection.id)
					: [];
		assert.ok(!ids.includes("copilot"), `memory ${memory}: ${found.kind} ${ids.join(",")}`);
		if (memory !== "litellm") assert.equal(found.kind === "one" ? found.route.connection.id : found.kind, "litellm");
	}
});

test("headless borrowing names the memory target when it was the only usable one", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-headless-memory-");
	t.after(() => home.restore());
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];
	process.env.ROUTEFIX_LITELLM_KEY = "fake-key";
	t.after(() => {
		delete process.env.ROUTEFIX_LITELLM_KEY;
	});
	writeFileSync(
		settingsPath(),
		'version: 2\nconnections:\n  - { id: litellm, runtime: litellm, url: "http://127.0.0.1:9", defaultModel: m1, auth: { apiKeyEnvVar: ROUTEFIX_LITELLM_KEY } }\ncontext:\n  memory: { connection: litellm, model: m1 }\n',
	);
	assert.deepEqual(await headlessChatRoute(readSettings()), { kind: "none", reservedForMemory: "litellm" });
});

test("first-run onboarding detects installed copilot, claude, codex and agy binaries and logins before SDK components are installed", async (t) => {
	const home = await isolatePancodeEnv("pancode-route-cli-onboard-");
	t.after(() => home.restore());
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	for (const runtime of registry.list()) if (runtime.credentialsEnvVar) delete process.env[runtime.credentialsEnvVar];

	const foreignHome = join(home.dir, "foreign");
	const binDir = join(home.dir, "bin");
	mkdirSync(binDir, { recursive: true });
	const bareHome = join(home.dir, "bare");
	mkdirSync(bareHome, { recursive: true });
	for (const name of ["copilot", "claude", "codex", "agy"]) {
		const bin = join(binDir, name);
		// agy must never be executed during detection; codex status check must receive the isolated HOME.
		const script =
			name === "agy"
				? "#!/bin/sh\nexit 99\n"
				: name === "codex"
					? `#!/bin/sh\n[ "$HOME" = "${bareHome}" ] && exit 1\necho "Logged in"\nexit 0\n`
					: "#!/bin/sh\nexit 1\n";
		writeFileSync(bin, script);
		chmodSync(bin, 0o755);
	}
	mkdirSync(join(foreignHome, ".copilot"), { recursive: true });
	writeFileSync(
		join(foreignHome, ".copilot", "config.json"),
		JSON.stringify({ last_logged_in_user: { login: "octo", host: "https://github.com" } }),
	);
	mkdirSync(join(foreignHome, ".claude"), { recursive: true });
	writeFileSync(
		join(foreignHome, ".claude", ".credentials.json"),
		JSON.stringify({
			claudeAiOauth: {
				accessToken: "fake-access",
				refreshToken: "fake-refresh",
				expiresAt: Date.now() + 60_000,
				subscriptionType: "max",
			},
		}),
	);
	mkdirSync(join(foreignHome, ".codex"), { recursive: true });
	writeFileSync(join(foreignHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "fake-codex" } }));
	mkdirSync(join(foreignHome, ".gemini", "antigravity-cli"), { recursive: true });
	writeFileSync(join(foreignHome, ".gemini", "google_accounts.json"), JSON.stringify({ active: "dev@example.test" }));

	const env: NodeJS.ProcessEnv = {
		...process.env,
		HOME: foreignHome,
		PANCODE_INTEROP_HOME: foreignHome,
		PATH: binDir,
		COPILOT_HOME: join(foreignHome, ".copilot"),
		CLAUDE_CONFIG_DIR: join(foreignHome, ".claude"),
		CODEX_HOME: join(foreignHome, ".codex"),
		ANTIGRAVITY_HOME: join(foreignHome, ".gemini", "antigravity-cli"),
	};
	delete env.XDG_CONFIG_HOME;
	delete env.GH_CONFIG_DIR;
	const missingComponent = (id: "copilot-sdk" | "claude-sdk") => ({
		id,
		state: "missing" as const,
		command: `pancode programs install ${id}`,
	});
	const noLoopback = async () => Promise.reject(new Error("no loopback"));
	const routes = await collectOnboardingRoutes(readSettings(), {
		readJson: noLoopback,
		env,
		inspectComponent: missingComponent,
	});
	const copilot = routes.find((r) => r.kind !== "acp-peer" && r.runtime.id === "copilot-sdk");
	const claude = routes.find((r) => r.kind !== "acp-peer" && r.runtime.id === "claude-sdk");
	const codex = routes.find((r) => r.kind !== "acp-peer" && r.runtime.id === "codex-cli");
	const agy = routes.find((r) => r.kind === "acp-peer" && r.peerId === "antigravity");

	assert.ok(copilot && copilot.kind !== "acp-peer", "copilot detected before SDK install");
	assert.equal(copilot.needsComponent, "copilot-sdk");
	assert.equal(copilot.source, "copilot CLI login (octo)");

	assert.ok(claude && claude.kind !== "acp-peer", "claude detected before SDK install");
	assert.equal(claude.needsComponent, "claude-sdk");
	assert.equal(claude.detectedTier, "max-5x");

	assert.ok(codex && codex.kind !== "acp-peer", "codex detected from auth.json");
	assert.equal(codex.needsComponent, undefined);

	assert.ok(agy && agy.kind === "acp-peer", "antigravity detected as ACP peer only");
	assert.equal(agy.accountLabel, "dev@example.test");
	assert.equal(agy.acpEntry.command, "agy");

	// Binaries without existing logins are not offered (never start a login flow during detection).
	const bareEnv: NodeJS.ProcessEnv = {
		...process.env,
		HOME: bareHome,
		PANCODE_INTEROP_HOME: bareHome,
		PATH: binDir,
	};
	for (const key of [
		"XDG_CONFIG_HOME",
		"GH_CONFIG_DIR",
		"COPILOT_HOME",
		"CLAUDE_CONFIG_DIR",
		"CLAUDE_CODE_OAUTH_TOKEN",
		"CODEX_HOME",
		"ANTIGRAVITY_HOME",
	]) {
		delete bareEnv[key];
	}
	const bareRoutes = await collectOnboardingRoutes(readSettings(), {
		readJson: noLoopback,
		env: bareEnv,
		inspectComponent: missingComponent,
	});
	assert.deepEqual(bareRoutes, []);

	// Headless runs never probe vendor CLIs or offer SDK component installs.
	assert.deepEqual(
		await collectOnboardingRoutes(readSettings(), {
			headless: true,
			readJson: noLoopback,
			env,
			inspectComponent: missingComponent,
		}),
		[],
	);
});
