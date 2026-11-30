// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { classifyDefaultConnection } from "../../src/cli/default-connection.js";
import { chatReadinessFinding } from "../../src/cli/doctor.js";
import { runPancodeCommand } from "../../src/cli/pancode.js";
import { nextStepLines } from "../../src/cli/setup-next.js";
import { runUpgradeCommand } from "../../src/cli/upgrade.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { initializePancodeHome } from "../../src/core/init.js";
import type { RuntimeComponentId } from "../../src/domains/install/components.js";
import { runDoctorModelChecks } from "../../src/domains/install/doctor/connections.js";
import { inspectInstallation } from "../../src/domains/install/install-method.js";
import {
	type RuntimeComponentInspection,
	restoreConfiguredRuntimeComponents,
} from "../../src/domains/install/runtime-components.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const missingComponent = (id: RuntimeComponentId): RuntimeComponentInspection => ({
	id,
	state: "missing",
	command: `pancode programs install ${id}`,
});

function configureCopilotAndClaude(): void {
	initializePancodeHome();
	updateSettings((settings) => {
		settings.connections = [
			{ id: "claude-sub", runtime: "claude-sdk", defaultModel: "claude-sonnet-5" },
			{ id: "copilot", runtime: "copilot-sdk", defaultModel: "claude-haiku-5.5" },
		];
		settings.chat.connection = "copilot";
		settings.chat.model = "claude-haiku-5.5";
		settings.fleet.default.connection = "claude-sub";
		settings.fleet.default.model = "claude-sonnet-5";
	});
}

test("restoreConfiguredRuntimeComponents restores missing SDKs (chat first), honors dry-run, and warns on failure", async () => {
	const settings = {
		connections: [
			{ id: "claude-sub", runtime: "claude-sdk", defaultModel: "claude-sonnet-5" },
			{ id: "copilot", runtime: "copilot-sdk", defaultModel: "claude-haiku-5.5" },
		],
		chat: { connection: "copilot", model: "claude-haiku-5.5" },
	};
	const events: string[] = [];
	const out = {
		completedStep: (text: string) => events.push(`ok:${text}`),
		note: (text: string) => events.push(`note:${text}`),
		warn: (text: string) => events.push(`warn:${text}`),
		commandAdvice: (lead: string, command: string) => events.push(`advice:${lead}|${command}`),
	};

	const dryInstalled: RuntimeComponentId[] = [];
	const dry = await restoreConfiguredRuntimeComponents(out, {
		dryRun: true,
		settings,
		inspect: missingComponent,
		install: async (id) => {
			dryInstalled.push(id);
			return "/unused";
		},
		usesOperator: () => false,
	});
	assert.deepEqual(dryInstalled, []);
	assert.deepEqual(dry.restored, []);
	assert.deepEqual(
		dry.missing.map((entry) => entry.id),
		["copilot-sdk", "claude-sdk"],
	);
	assert.ok(events.some((line) => line.includes("Would restore missing component copilot-sdk")));
	assert.ok(events.some((line) => line.includes("Would restore missing component claude-sdk")));

	events.length = 0;
	const installed: RuntimeComponentId[] = [];
	const restored = await restoreConfiguredRuntimeComponents(out, {
		settings,
		inspect: missingComponent,
		install: async (id) => {
			installed.push(id);
			return `/components/${id}`;
		},
		usesOperator: () => false,
	});
	assert.deepEqual(installed, ["copilot-sdk", "claude-sdk"]);
	assert.deepEqual(restored.restored, ["copilot-sdk", "claude-sdk"]);
	assert.deepEqual(restored.missing, []);
	assert.ok(events.some((line) => line === "ok:Restored copilot-sdk component (needed by connection copilot)"));
	assert.ok(events.some((line) => line === "ok:Restored claude-sdk component (needed by connection claude-sub)"));

	events.length = 0;
	const failed = await restoreConfiguredRuntimeComponents(out, {
		settings,
		inspect: missingComponent,
		install: async () => {
			throw new Error("offline");
		},
		usesOperator: () => false,
	});
	assert.deepEqual(failed.restored, []);
	assert.deepEqual(
		failed.missing.map((entry) => entry.id),
		["copilot-sdk", "claude-sdk"],
	);
	assert.ok(
		events.some(
			(line) =>
				line.startsWith("warn:Could not restore copilot-sdk") && line.includes("pancode programs install copilot-sdk"),
		),
	);
	assert.ok(events.some((line) => line.endsWith("|pancode programs install claude-sdk")));

	events.length = 0;
	const prepared = await restoreConfiguredRuntimeComponents(out, {
		settings: { connections: [{ id: "claude-sub", runtime: "claude-sdk" }], chat: {} },
		inspect: (id) => ({ id, state: "missing", command: `pancode programs install ${id}`, preparedPrefix: "/opt/sdk" }),
		install: async () => {
			throw new Error("must not install into prepared prefix");
		},
		usesOperator: () => false,
	});
	assert.deepEqual(prepared.restored, []);
	assert.ok(events.some((line) => line.includes("PANCODE_CLAUDE_SDK_DIR (/opt/sdk)")));
});

test("bare pancode refuses a missing chat SDK component before boot, naming the install command", async (t) => {
	const home = await isolatePancodeEnv("pancode-missing-component-boot-");
	const previousInteractive = process.env.PANCODE_INTERACTIVE;
	const previousInstantShell = process.env.PANCODE_INSTANT_SHELL;
	t.after(() => {
		if (previousInteractive === undefined) delete process.env.PANCODE_INTERACTIVE;
		else process.env.PANCODE_INTERACTIVE = previousInteractive;
		if (previousInstantShell === undefined) delete process.env.PANCODE_INSTANT_SHELL;
		else process.env.PANCODE_INSTANT_SHELL = previousInstantShell;
		home.restore();
	});
	process.env.PANCODE_INSTANT_SHELL = "0";
	configureCopilotAndClaude();
	updateSettings((settings) => {
		settings.connections.push({
			id: "local-ok",
			runtime: "ollama",
			url: "http://127.0.0.1:11434",
			defaultModel: "llama3",
		});
	});
	const settings = readSettings();
	const verdict = classifyDefaultConnection(settings, missingComponent);
	assert.equal(verdict.kind, "missing-component");

	let stderr = "";
	const errMock = mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
		stderr += String(chunk);
		return true;
	});
	t.after(() => errMock.mock.restore());

	process.env.PANCODE_INTERACTIVE = "1";
	let booted = false;
	const code = await runPancodeCommand(
		{},
		{
			inspectRuntimeComponent: missingComponent,
			bootOrchestrator: async () => {
				booted = true;
				return { exitCode: 0, bootTimeMs: 0 };
			},
		},
	);
	assert.equal(code, 2);
	assert.equal(booted, false);
	assert.match(stderr, /copilot needs the copilot-sdk component.*Run: pancode programs install copilot-sdk/u);

	// An explicit route override to another usable connection still boots.
	const overrideCode = await runPancodeCommand(
		{ route: { connection: "local-ok", model: "llama3" } },
		{
			inspectRuntimeComponent: missingComponent,
			bootOrchestrator: async () => {
				booted = true;
				return { exitCode: 0, bootTimeMs: 0 };
			},
		},
	);
	assert.equal(overrideCode, 0);
	assert.equal(booted, true);

	// Non-TTY bare pancode also warns on stderr instead of staying silent.
	stderr = "";
	delete process.env.PANCODE_INTERACTIVE;
	const nonTtyCode = await runPancodeCommand(
		{},
		{
			inspectRuntimeComponent: missingComponent,
			bootOrchestrator: async () => ({ exitCode: 0, bootTimeMs: 0 }),
		},
	);
	assert.equal(nonTtyCode, 0);
	assert.match(stderr, /Run: pancode programs install copilot-sdk/u);
});

test("setup --next, upgrade --post-install, and doctor report missing copilot-sdk and claude-sdk with exact commands", async (t) => {
	const home = await isolatePancodeEnv("pancode-missing-component-surfaces-");
	const previousPrepared = process.env.PANCODE_CLAUDE_SDK_DIR;
	t.after(() => {
		if (previousPrepared === undefined) delete process.env.PANCODE_CLAUDE_SDK_DIR;
		else process.env.PANCODE_CLAUDE_SDK_DIR = previousPrepared;
		home.restore();
	});
	configureCopilotAndClaude();

	const next = await nextStepLines({}, "linux", missingComponent);
	const joinedNext = next.join("\n");
	assert.match(joinedNext, /copilot needs the copilot-sdk component.*Run: pancode programs install copilot-sdk/u);
	assert.match(
		joinedNext,
		/Configured connection claude-sub needs the claude-sdk component.*Run: pancode programs install claude-sdk/u,
	);
	assert.equal(
		joinedNext.match(/pancode programs install copilot-sdk/gu)?.length,
		1,
		"setup --next must not duplicate the install command",
	);

	// Real claude-sdk path via prepared prefix: doctor must flag the active fleet connection as broken.
	const emptyPrepared = join(home.dir, "empty-claude-sdk");
	mkdirSync(emptyPrepared, { recursive: true });
	process.env.PANCODE_CLAUDE_SDK_DIR = emptyPrepared;
	const modelFindings = await runDoctorModelChecks();
	const claudeRow = modelFindings.find((row) => row.name === "connection claude-sub");
	assert.ok(claudeRow, "doctor must report a configured claude-sdk connection");
	assert.equal(claudeRow.ok, false);
	assert.match(claudeRow.detail, /pancode programs install claude-sdk/u);
	assert.match(claudeRow.detail, /PANCODE_CLAUDE_SDK_DIR/u);

	// Upgrade --post-install calls restoreRuntimeComponents and surfaces its warnings under --json.
	let stdout = "";
	const forward = process.stdout.write.bind(process.stdout) as (chunk: string | Uint8Array) => boolean;
	const outMock = mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
		if (typeof chunk !== "string") return forward(chunk);
		stdout += chunk;
		return true;
	});
	t.after(() => outMock.mock.restore());

	const upgradeCode = await runUpgradeCommand(["--post-install", "--json"], {
		inspectInstallation: () => inspectInstallation(),
		runDoctorFixAfterInstall: async () => {},
		restoreRuntimeComponents: (presenter, opts) =>
			restoreConfiguredRuntimeComponents(presenter, {
				...opts,
				inspect: missingComponent,
				install: async () => {
					throw new Error("network down");
				},
				usesOperator: () => false,
			}),
	});
	assert.equal(upgradeCode, 0);
	const report = JSON.parse(stdout) as { warnings: string[]; advice: Array<{ command: string }> };
	assert.ok(report.warnings.some((line) => line.includes("pancode programs install copilot-sdk")));
	assert.ok(report.warnings.some((line) => line.includes("pancode programs install claude-sdk")));
	assert.ok(report.advice.some((item) => item.command === "pancode programs install copilot-sdk"));

	// chatReadinessFinding in doctor uses the same setup-status sentence when component is missing.
	const chatRow = chatReadinessFinding(false, [], missingComponent);
	assert.equal(chatRow.ok, false);
	assert.match(
		chatRow.detail,
		/connection 'copilot', model 'claude-haiku-5\.5';.*Run: pancode programs install copilot-sdk/u,
	);
});
