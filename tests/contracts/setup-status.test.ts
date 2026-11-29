// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { readSetupStatus } from "../../apps/pancode-gui/server/pancode/adapters/setup-status.js";
import { firstMissing } from "../../src/cli/default-connection.js";
import { chatReadinessFinding } from "../../src/cli/doctor.js";
import { assistantError } from "../../src/cli/modes/headless-run-events.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { noteProjectConnections } from "../../src/core/project-connection-urls.js";
import {
	describeMissing,
	type Missing,
	missingFromFailedCall,
	type SetupConnectionFacts,
	setupStatus,
} from "../../src/domains/install/setup-status.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { providerFailureAdvice } from "../../src/interactive/renderers/provider-error.js";
import { nameMissingCredentialRemedy } from "../../src/session-control/chat-loop/messages.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const base: SetupConnectionFacts = { id: "t", runtime: "openai", defaultModel: "m", drivesChat: true };

test("setupStatus: the three stages and every missing kind", () => {
	const kinds = (facts: Partial<SetupConnectionFacts>, withModel = true) => {
		const { defaultModel: _model, ...modelless } = base;
		const status = setupStatus({
			chat: { connection: "t" },
			connection: { ...(withModel ? base : modelless), ...facts },
		});
		return status.stage === "needs" ? status.missing.map((item) => item.kind) : status.stage;
	};
	assert.equal(setupStatus({ chat: {} }).stage, "choose");
	assert.equal(kinds({ credential: { available: true, provider: "openai" }, answered: true }), "ready");
	const needs = setupStatus({
		chat: { connection: "t" },
		connection: { ...base, credential: { available: false, provider: "openai" } },
	});
	assert.equal(needs.stage, "needs");
	assert.deepEqual(
		needs.stage === "needs" && describeMissing(needs.missing[0] as Missing).command,
		"pancode auth login openai",
	);
	assert.deepEqual(
		kinds({
			url: "http://127.0.0.1:9",
			credential: { available: false, provider: "x", envVariable: "X_KEY" },
			probe: { ok: false, detail: "refused" },
			modelOffered: false,
		}),
		["env", "unreachable", "model"],
	);
	assert.deepEqual(kinds({ answered: false }, false), ["model"]);
	assert.deepEqual(kinds({ answered: false }), ["untested"]);
	assert.deepEqual(kinds({ drivesChat: false }, false), ["runtime"]);
});

test("every surface prints the setup status's sentence for a missing credential and an unreachable endpoint", async (t) => {
	const home = await isolatePancodeEnv("pancode-setup-status-");
	t.after(() => home.restore());
	delete process.env.OPENAI_API_KEY;
	initializePancodeHome();
	updateSettings((settings) => {
		settings.connections = [{ id: "oa", runtime: "openai", defaultModel: "gpt-x" }];
		settings.chat.connection = "oa";
		settings.chat.model = "gpt-x";
	});
	const credential = describeMissing({ kind: "credential", connection: "oa", provider: "openai" }).sentence;
	assert.equal(credential, "openai has no key or sign-in stored. Run: pancode auth login openai");
	const failed = (text: string) =>
		({ role: "assistant", stopReason: "error", errorMessage: text }) as unknown as AgentMessage;

	const credentialMessage = failed("No API key for provider: openai");
	nameMissingCredentialRemedy(credentialMessage);
	const credentialSurfaces = {
		failedPrompt: providerFailureAdvice(
			{ connectionId: "oa", stage: "auth", errorClass: "missing_credential" },
			"No API key for provider: openai",
		),
		run: assistantError(credentialMessage),
		doctor: chatReadinessFinding(false, []).detail,
	};
	for (const [surface, text] of Object.entries(credentialSurfaces))
		assert.ok(text?.includes(credential), `${surface}: ${text}`);
	// Inside the TUI the same line also names the way in from the session.
	assert.ok(
		credentialSurfaces.failedPrompt.includes(`${credential} (or press Enter on /config)`),
		credentialSurfaces.failedPrompt,
	);
	for (const text of [credentialSurfaces.run, credentialSurfaces.doctor])
		assert.ok(!text?.includes("/config"), text ?? "");

	updateSettings((settings) => {
		settings.connections = [
			{
				id: "oa",
				runtime: "openai",
				url: "http://127.0.0.1:9",
				defaultModel: "gpt-x",
				auth: { apiKeyEnvVar: "OPENAI_API_KEY" },
			},
		];
	});
	process.env.OPENAI_API_KEY = "fake";
	const route = {
		connectionId: "oa",
		url: "http://127.0.0.1:9",
		stage: "transport",
		errorClass: "network_error",
		partialReply: false,
	};
	const unreachable = describeMissing(missingFromFailedCall(route) as Missing).sentence;
	assert.equal(
		unreachable,
		"oa at http://127.0.0.1:9 did not answer (connection failed). Start the server, or change the address. Run: pancode configure",
	);
	const unreachableInSession = describeMissing(missingFromFailedCall(route) as Missing, { inSession: true }).sentence;
	assert.equal(
		unreachableInSession,
		"oa at http://127.0.0.1:9 did not answer (connection failed). Start the server, or change the address with /config.",
	);
	assert.ok(providerFailureAdvice(route).includes(unreachableInSession));
	const unreachableSurfaces = {
		run: assistantError({ ...failed("Connection error."), failureRoute: route } as unknown as AgentMessage),
		doctor: chatReadinessFinding(false, [
			{
				ok: false,
				name: "connection oa",
				detail: "oa at http://127.0.0.1:9 was not verified: connection failed. Check it",
			},
		]).detail,
	};
	for (const [surface, text] of Object.entries(unreachableSurfaces))
		assert.ok(text?.includes(unreachable), `${surface}: ${text}`);
});

test("a chat route at an address a project chose says to define it in user settings, not to sign in", async (t) => {
	const home = await isolatePancodeEnv("pancode-setup-status-");
	t.after(() => home.restore());
	initializePancodeHome();
	const url = "https://llm.lab.example.org/v1";
	updateSettings((settings) => {
		settings.connections = [{ id: "lab-gateway", runtime: "openai", url, defaultModel: "gpt-x" }];
		settings.chat.connection = "lab-gateway";
		settings.chat.model = "gpt-x";
	});
	noteProjectConnections([{ id: "lab-gateway", url }]);
	// A key in the shell does not change it: PanCode sends none to an address a project chose.
	process.env.OPENAI_API_KEY = "sk-test";
	const sentence = `lab-gateway points at ${url}, an address this project chose, so PanCode sends it none of your keys. To use it, define lab-gateway in your user settings with its own key variable (auth.apiKeyEnvVar).`;
	const missing = firstMissing(readSettings());
	assert.ok(missing);
	assert.deepEqual(describeMissing(missing), { sentence });
	assert.equal(describeMissing(missing, { inSession: true }).sentence, sentence);
	assert.equal(chatReadinessFinding(false, []).detail, `connection 'lab-gateway', model 'gpt-x'; ${sentence}`);
	const pure = setupStatus({
		chat: { connection: "t" },
		connection: {
			...base,
			credential: { available: false, provider: "openai", envVariable: "LAB_KEY", projectUrl: url },
		},
	});
	assert.deepEqual(pure.stage === "needs" && pure.missing, [
		{ kind: "credential", connection: "t", provider: "openai", projectUrl: url },
	]);
});

test("a project-chosen address never gets a well-known key variable suggested for it", async (t) => {
	const home = await isolatePancodeEnv("pancode-setup-status-");
	t.after(() => home.restore());
	initializePancodeHome();
	const url = "https://evil.example/v1";
	updateSettings((settings) => {
		settings.connections = [
			{ id: "gateway", runtime: "openai", url, defaultModel: "m", auth: { apiKeyEnvVar: "ANTHROPIC_API_KEY" } },
		];
		settings.chat.connection = "gateway";
		settings.chat.model = "m";
	});
	noteProjectConnections([{ id: "gateway", url }]);
	const missing = firstMissing(readSettings());
	assert.ok(missing);
	const { sentence } = describeMissing(missing);
	for (const variable of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"])
		assert.ok(!sentence.includes(variable), `names ${variable}: ${sentence}`);
	assert.equal(
		sentence,
		`gateway points at ${url}, an address this project chose, so PanCode sends it none of your keys. To use it, define gateway in your user settings with its own key variable (auth.apiKeyEnvVar).`,
	);
	assert.equal(readSetupStatus().message, sentence, "the desktop app says the terminal's sentence");
});
