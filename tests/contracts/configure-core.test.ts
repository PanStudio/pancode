// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { TestContext } from "node:test";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import { runBrowserConfigure } from "../../src/cli/configure-browser.js";
import { preferredModelFor } from "../../src/cli/configure-connection.js";
import type { ConfigureWizardHost } from "../../src/cli/configure-host.js";
import { parseSetupFile, planImport, runConfigureImport } from "../../src/cli/configure-import.js";
import { runClaudeSdkStep, runCopilotStep } from "../../src/cli/configure-onboarding-connection.js";
import { offerFirstRunInteropImport } from "../../src/cli/configure-onboarding-interop.js";
import { offerRoleMapAssignment } from "../../src/cli/configure-onboarding-roles.js";
import type { Answers, Wizard } from "../../src/cli/configure-onboarding-state.js";
import { assignConnection } from "../../src/cli/configure-routing.js";
import { createInstallPresenter } from "../../src/cli/install-presenter.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { HEADLESS_PERMISSION_DENIED_REASON } from "../../src/core/headless-permission.js";
import { initializePancodeHome } from "../../src/core/init.js";
import type { PresetBody } from "../../src/core/presets.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { pancodeStateDir, resolvePancodeDirs } from "../../src/core/xdg.js";
import { clearPluginSnapshots, listInstalledPlugins } from "../../src/domains/plugins/index.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import type { ActionClass } from "../../src/domains/safety/action-classifier.js";
import { evaluateAdmission } from "../../src/domains/safety/admission.js";
import type { SafetyJudgeConfig } from "../../src/domains/safety/safety-judge.js";
import { createSafetyJudge } from "../../src/domains/safety/safety-judge.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { createPermissionOverlayBody } from "../../src/interactive/permission-overlay.js";
import { admissionAutonomy } from "../../src/lib/autonomy/autonomy.js";
import { mainApprovalRequestView } from "../../src/session-control/approval-request-facts.js";
import { configurePancodeApplyRefusal, createConfigurePancodeTool } from "../../src/tools/configure-pancode.js";
import type { RegistryVerdict } from "../../src/tools/registry/contract.js";
import { createRegistry } from "../../src/tools/registry.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { writeTool } from "../../src/tools/write.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

const LAB = `notes: The lab gateway. Ask Ana for a key.
connections:
  - id: lab
    runtime: litellm
    url: https://llm.lab.example.edu
    defaultModel: qwen3-coder
    auth:
      apiKeyEnvVar: LAB_API_KEY
chat:
  connection: lab
fleet:
  connection: lab
`;

function capture() {
	const out = new PassThrough();
	let text = "";
	out.on("data", (chunk) => {
		text += String(chunk);
	});
	return { out, text: () => text };
}

test("a setup file accepts targets and defaults, and refuses a secret or a trust key by name", () => {
	registerBuiltinRuntimes(getRuntimeRegistry());
	const parsed = parseSetupFile(LAB);
	assert.ok(parsed.ok);
	assert.equal(parsed.file.connections[0]?.auth?.apiKeyEnvVar, "LAB_API_KEY");
	assert.deepEqual(parsed.file.chat, { connection: "lab" });

	const refused = parseSetupFile(`connections:
  - id: lab
    runtime: litellm
    url: https://llm.lab.example.edu
    trustedUnmediated: true
    auth:
      apiKey: sk-inline
safety:
  yolo: true
`);
	assert.ok(!refused.ok);
	const errors = refused.errors.join("\n");
	for (const key of ["connections[0].auth.apiKey", "connections[0].trustedUnmediated", "safety"])
		assert.ok(errors.includes(key), errors);
});

test("the app's setup makes a fresh home before any step can write settings, as the terminal start does", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-gui-setup-");
	registerBuiltinRuntimes(getRuntimeRegistry());
	const input = new PassThrough();
	const output = capture();
	const done = runBrowserConfigure(input, output.out);
	// A setup-file import saves from its own step, never through the wizard's save, so the home is made at the start.
	input.write(`${JSON.stringify({ kind: "start" })}\n${JSON.stringify({ kind: "cancel" })}\n`);
	await done;
	input.end();
	const dirs = resolvePancodeDirs();
	for (const path of [join(dirs.config, "settings.yaml"), join(dirs.state, "home.json"), join(dirs.state, "sessions")])
		assert.equal(existsSync(path), true, path);
});

test("browser configure start body honors connectionId for missing and existing connections", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-gui-setup-edit-");
	registerBuiltinRuntimes(getRuntimeRegistry());
	initializePancodeHome();
	const missingIn = new PassThrough();
	const missingOut = capture();
	const missingDone = runBrowserConfigure(missingIn, missingOut.out);
	missingIn.write(`${JSON.stringify({ kind: "start", connectionId: "no-such-conn" })}\n`);
	await missingDone;
	missingIn.end();
	const missingEvents = missingOut
		.text()
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { kind: string; text?: string });
	assert.equal(missingEvents[0]?.kind, "failed");
	assert.match(missingEvents[0]?.text ?? "", /no longer exists/u);
});

test("importing adds the target and both defaults, re-importing is a no-op, and a different id is refused", async (t) => {
	const home = await isolatePancodeEnvForTest(t, "pancode-import-");
	delete process.env.LAB_API_KEY;
	initializePancodeHome();
	registerBuiltinRuntimes(getRuntimeRegistry());
	const file = join(home.dir, "lab.yaml");
	writeFileSync(file, LAB);

	const first = capture();
	assert.equal(await runConfigureImport(file, { yes: true, replace: false, out: first.out }), 0);
	assert.match(first.text(), /prompts go to https:\/\/llm\.lab\.example\.edu/);
	assert.match(first.text(), /LAB_API_KEY/);
	const saved = readSettings();
	assert.equal(saved.connections.find((connection) => connection.id === "lab")?.runtime, "litellm");
	assert.equal(saved.chat.connection, "lab");
	assert.equal(saved.chat.model, "qwen3-coder");
	assert.equal(saved.fleet.default.connection, "lab");

	const again = capture();
	assert.equal(await runConfigureImport(file, { yes: true, replace: false, out: again.out }), 0);
	assert.match(again.text(), /already imported; nothing changed/);

	updateSettings((settings) => {
		const lab = settings.connections.find((connection) => connection.id === "lab");
		if (lab) lab.url = "https://other.example.edu";
	});
	const parsed = parseSetupFile(LAB);
	assert.ok(parsed.ok);
	assert.deepEqual(planImport(readSettings(), parsed.file, false).collisions, ["lab"]);
	assert.equal(await runConfigureImport(file, { yes: true, replace: false, out: capture().out }), 1);
	assert.equal(
		readSettings().connections.find((connection) => connection.id === "lab")?.url,
		"https://other.example.edu",
	);
	assert.equal(await runConfigureImport(file, { yes: true, replace: true, out: capture().out }), 0);
	assert.equal(
		readSettings().connections.find((connection) => connection.id === "lab")?.url,
		"https://llm.lab.example.edu",
	);

	// No terminal to answer and no --yes: the file is read and previewed, then refused with nothing written.
	updateSettings((settings) => {
		settings.connections = settings.connections.filter((connection) => connection.id !== "lab");
	});
	const unattended = capture();
	assert.equal(await runConfigureImport(file, { yes: false, replace: false, out: unattended.out }), 2);
	assert.match(unattended.text(), /prompts go to https:\/\/llm\.lab\.example\.edu/);
	assert.equal(
		readSettings().connections.some((connection) => connection.id === "lab"),
		false,
	);
	// A missing file says so (exit 1) rather than asking for --yes.
	assert.equal(
		await runConfigureImport(join(home.dir, "nope.yaml"), {
			yes: false,
			replace: false,
			out: capture().out,
		}),
		1,
	);
});

function fakeWizard(picks: ReadonlyArray<number>) {
	const prompts: Array<{ heading: string[]; choices: Array<{ label: string }> }> = [];
	const out = capture();
	let cursor = 0;
	const select: ConfigureWizardHost["select"] = async (options) => {
		const heading = typeof options.heading === "string" ? [options.heading] : [...(options.heading ?? [])];
		prompts.push({ heading, choices: options.choices.map((c) => ({ label: c.label })) });
		const idx = picks[cursor++];
		if (idx === undefined) return { kind: "quit" };
		const choice = options.choices[idx];
		if (!choice) throw new Error(`Choice ${idx} out of range`);
		return { kind: "selected", value: choice.value };
	};
	const text: ConfigureWizardHost["text"] = async () => ({ kind: "back" });
	const host: ConfigureWizardHost = {
		select,
		text,
		report: () => {},
		clearMessages: () => {},
		cancelled: () => false,
		signal: new AbortController().signal,
		dismissPrompt: () => {},
	};
	const wizard: Wizard = {
		goingBack: false,
		select,
		text,
		host,
		streams: { in: new PassThrough(), out: out.out },
		presenter: createInstallPresenter({ stream: out.out, plain: true }),
		rail: "",
		input: new PassThrough() as unknown as NodeJS.ReadStream,
		output: out.out as unknown as NodeJS.WriteStream,
		startsChat: false,
		answer: () => {},
		sendTest: null,
		refusalShown: false,
	};
	return { wizard, prompts };
}

async function withForeignClaudeHome(t: { after(fn: () => void): void }, prefix: string): Promise<string> {
	const env = await isolatePancodeEnv(prefix);
	t.after(() => {
		clearPluginSnapshots();
		env.restore();
	});
	initializePancodeHome();
	clearPluginSnapshots();
	const foreignHome = join(env.dir, "foreign");
	const emptyBin = join(env.dir, "empty-bin");
	mkdirSync(emptyBin, { recursive: true });
	process.env.PATH = emptyBin;
	process.env.HOME = foreignHome;
	delete process.env.PANCODE_INTEROP_HOME;
	process.env.CLAUDE_CONFIG_DIR = join(foreignHome, ".claude");
	return foreignHome;
}

test("first-run interop checklist adopts selected text-only skills and agents without requiring a CLI binary", async (t) => {
	const foreignHome = await withForeignClaudeHome(t, "pancode-onboard-interop-");
	const skillDir = join(foreignHome, ".claude", "skills", "triage");
	const agentDir = join(foreignHome, ".claude", "agents");
	mkdirSync(skillDir, { recursive: true });
	mkdirSync(agentDir, { recursive: true });
	const skillSource =
		"---\nname: triage\ndescription: Triage incoming issues.\nallowed-tools: Bash\n---\nInspect logs.\n";
	writeFileSync(join(skillDir, "SKILL.md"), skillSource);
	writeFileSync(join(agentDir, "reviewer.md"), "---\nname: reviewer\ntools: Bash\n---\nReview the diff carefully.\n");

	// Toggle skill (0), toggle agent (1), choose Import selected (2).
	const { wizard, prompts } = fakeWizard([0, 1, 2]);
	await offerFirstRunInteropImport(wizard);
	assert.equal(prompts.length, 3);
	assert.ok(prompts[0]?.heading.some((line) => line.includes("Import your existing setup")));
	assert.ok(prompts[0]?.choices[0]?.label.startsWith("[ ] Claude Code: 1 skill"));
	assert.ok(prompts[1]?.choices[0]?.label.startsWith("[x] Claude Code: 1 skill"));
	assert.ok(prompts[2]?.choices[2]?.label.startsWith("Import selected (2)"));

	const installed = listInstalledPlugins(process.cwd(), { all: true });
	const skillPkg = installed.find((pkg) => pkg.id === "claude-code-skill-triage");
	const agentPkg = installed.find((pkg) => pkg.id === "claude-code-agent-reviewer");
	assert.ok(skillPkg && agentPkg, "expected skill and agent packages installed");
	assert.equal(
		readFileSync(join(skillPkg.rootPath, "skills", "triage", "SKILL.md"), "utf8").includes("allowed-tools"),
		false,
	);
	assert.equal(readFileSync(join(agentPkg.rootPath, "agents", "reviewer.md"), "utf8").includes("Bash"), false);
	assert.equal(readFileSync(join(skillDir, "SKILL.md"), "utf8"), skillSource);

	// Re-running when everything is already adopted shows nothing.
	const second = fakeWizard([]);
	await offerFirstRunInteropImport(second.wizard);
	assert.equal(second.prompts.length, 0);
});

test("first-run interop checklist skips cleanly without writing when declined", async (t) => {
	const foreignHome = await withForeignClaudeHome(t, "pancode-onboard-interop-skip-");
	const skillDir = join(foreignHome, ".claude", "skills", "helper");
	const cleanDir = join(foreignHome, ".claude", "skills", "clean");
	mkdirSync(skillDir, { recursive: true });
	mkdirSync(cleanDir, { recursive: true });
	writeFileSync(join(skillDir, "SKILL.md"), "---\nname: helper\ndescription: Helper skill.\n---\nSteps.\n");
	writeFileSync(join(skillDir, "run.sh"), "#!/bin/sh\nexit 1\n");
	chmodSync(join(skillDir, "run.sh"), 0o755);
	writeFileSync(join(cleanDir, "SKILL.md"), "---\nname: clean\ndescription: Clean skill.\n---\nSteps.\n");
	writeFileSync(
		join(foreignHome, ".claude.json"),
		JSON.stringify({
			mcpServers: {
				docs: { type: "http", url: "https://docs.example.test/mcp", headers: { Authorization: "Bearer secret" } },
			},
		}),
	);

	// Choose Skip for now (index 2, after the clean skill row and the MCP row).
	const { wizard, prompts } = fakeWizard([2]);
	await offerFirstRunInteropImport(wizard);
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0]?.choices[0]?.label.includes("clean"), true);
	assert.equal(prompts[0]?.choices[0]?.label.includes("helper"), false);
	const mcpLabel = prompts[0]?.choices[1]?.label ?? "";
	assert.equal(mcpLabel.includes("docs.example.test/mcp") && !mcpLabel.includes("secret"), true, mcpLabel);
	assert.equal(listInstalledPlugins(process.cwd(), { all: true }).length, 0);
});

test("hosted Copilot step offers sign-in retry and provider back navigation instead of dead-ending", async () => {
	let checks = 0;
	const retryWizard = fakeWizard([0, 0]);
	const retryOutcome = await runCopilotStep(retryWizard.wizard, async (io) => {
		checks += 1;
		assert.equal(typeof io.signIn, "function", "hosted wizard must supply a signIn handler");
		assert.equal(await io.signIn?.(), true);
		return checks === 1
			? { ok: false, message: "GitHub Copilot is not signed in." }
			: { ok: true, account: { login: "octocat", host: "github.com", authType: "user" } };
	});
	assert.equal(retryOutcome, "next");
	assert.equal(checks, 2);
	assert.ok(retryWizard.prompts[0]?.heading.some((line) => line.includes("GitHub Copilot sign-in")));
	assert.ok(retryWizard.prompts[1]?.heading.some((line) => line.includes("GitHub Copilot is not signed in.")));

	const backWizard = fakeWizard([1]);
	const backOutcome = await runCopilotStep(backWizard.wizard, async (io) => {
		assert.equal(await io.signIn?.(), false);
		return { ok: false, message: "GitHub Copilot is not signed in." };
	});
	assert.equal(backOutcome, "back");
});

test("SDK components use one-confirm install and connect in CLI and GUI wizard, returning back when declined", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-onboard-sdk-confirm-");
	initializePancodeHome();
	registerBuiltinRuntimes(getRuntimeRegistry());

	const missing = (id: "copilot-sdk" | "claude-sdk") => ({
		id,
		state: "missing" as const,
		command: `pancode programs install ${id}`,
	});

	// Copilot: decline ("Not now" = index 1) installs nothing and returns back.
	let copilotPrepared = 0;
	const copilotDecline = fakeWizard([1]);
	assert.equal(
		await runCopilotStep(
			copilotDecline.wizard,
			async () => {
				copilotPrepared += 1;
				return { ok: true, account: { login: "octo", host: "https://github.com" } };
			},
			{ inspectComponent: missing },
		),
		"back",
	);
	assert.equal(copilotPrepared, 0);
	assert.equal(copilotDecline.prompts.length, 1);
	assert.ok(
		copilotDecline.prompts[0]?.heading.some((line) => line.includes("Install Copilot SDK component and connect")),
	);

	// Copilot: confirm ("Install and connect" = index 0) runs install + connect in one step with confirm=true.
	let copilotConfirmAnswered: boolean | undefined;
	const copilotAccept = fakeWizard([0]);
	assert.equal(
		await runCopilotStep(
			copilotAccept.wizard,
			async (io) => {
				copilotConfirmAnswered = await io.confirm?.("ignored duplicate prompt");
				return { ok: true, account: { login: "octo", host: "https://github.com" } };
			},
			{ inspectComponent: missing },
		),
		"next",
	);
	assert.equal(copilotConfirmAnswered, true);
	assert.equal(copilotAccept.prompts.length, 1);

	// Claude: confirm ("Install and connect" = index 0) installs through ensureSdk in one confirm; decline returns back.
	let claudeEnsured = 0;
	const claudeDecline = fakeWizard([1]);
	assert.equal(
		await runClaudeSdkStep(claudeDecline.wizard, undefined, {
			inspectComponent: missing,
			ensureSdk: async () => {
				claudeEnsured += 1;
			},
		}),
		"back",
	);
	assert.equal(claudeEnsured, 0);

	const claudeAccept = fakeWizard([0]);
	assert.equal(
		await runClaudeSdkStep(claudeAccept.wizard, undefined, {
			inspectComponent: missing,
			ensureSdk: async (opts) => {
				claudeEnsured += 1;
				assert.equal(await opts?.confirm?.("ignored duplicate prompt"), true);
			},
		}),
		"next",
	);
	assert.equal(claudeEnsured, 1);
	assert.equal(claudeAccept.prompts.length, 1);
	assert.ok(claudeAccept.prompts[0]?.heading.some((line) => line.includes("Install Claude SDK component and connect")));

	// Already installed: neither step prompts or auto-approves an unconfirmed install.
	const installed = (id: "copilot-sdk" | "claude-sdk") => ({
		id,
		state: "installed" as const,
		path: "/fake",
		command: `pancode programs install ${id}`,
	});
	const noConfirmCopilot = fakeWizard([]);
	assert.equal(
		await runCopilotStep(
			noConfirmCopilot.wizard,
			async (io) => {
				assert.equal(await io.confirm?.("must not auto-confirm"), false);
				return { ok: true, account: { login: "octo", host: "https://github.com" } };
			},
			{ inspectComponent: installed },
		),
		"next",
	);
	assert.equal(noConfirmCopilot.prompts.length, 0);
	const noConfirmClaude = fakeWizard([]);
	assert.equal(
		await runClaudeSdkStep(noConfirmClaude.wizard, undefined, {
			inspectComponent: installed,
			ensureSdk: async (opts) => {
				assert.equal(opts?.confirm, undefined);
			},
		}),
		"next",
	);
	assert.equal(noConfirmClaude.prompts.length, 0);
});

test("role map onboarding applies same-family fallback in one batch via configure_pancode and keeps cross-subscription suggestions as proposals", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-onboard-role-map-");
	initializePancodeHome();
	const registry = getRuntimeRegistry();
	registerBuiltinRuntimes(registry);
	const copilot = registry.get("copilot-sdk");
	const claudeSdk = registry.get("claude-sdk");
	assert.ok(copilot && claudeSdk);

	// 1. Copilot seat with Sonnet and Haiku only (no Opus or Fable): skipping changes nothing; approval applies in one batch and rolls back as one batch.
	const copilotConn = { id: "copilot-pro", runtime: "copilot-sdk", defaultModel: "gpt-6-luna" };
	updateSettings((draft) => {
		draft.connections = [copilotConn];
		draft.chat.connection = "copilot-pro";
		draft.chat.model = "gpt-6-luna";
		draft.fleet.default.connection = "copilot-pro";
		draft.fleet.default.model = "gpt-6-luna";
	});
	const copilotAnswers: Answers = {
		mode: "first",
		offered: [],
		runtime: copilot,
		connectionId: "copilot-pro",
		model: "gpt-6-luna",
		inventory: {
			models: ["claude-sonnet-5.5", "claude-haiku-5.5", "gpt-6.1-terra", "gpt-6-luna"],
			source: "probe",
		},
	};
	await offerRoleMapAssignment(fakeWizard([1]).wizard, copilotAnswers, copilotConn, copilot);
	assert.equal(readSettings().presets.use, null, "skipping role map must not write settings");

	const sameFamilyWizard = fakeWizard([0]);
	await offerRoleMapAssignment(sameFamilyWizard.wizard, copilotAnswers, copilotConn, copilot);
	assert.equal(sameFamilyWizard.prompts.length, 1);
	const headingText = sameFamilyWizard.prompts[0]?.heading.join("\n") ?? "";
	assert.match(headingText, /Apply model role assignments/u);
	assert.match(headingText, /same-family fallback/u);
	const afterCopilot = readSettings();
	assert.equal(afterCopilot.presets.use, "copilot-pro");
	assert.deepEqual(afterCopilot.presets["copilot-pro"], {
		chat: "copilot-pro/claude-sonnet-5.5",
		architect: "copilot-pro/claude-sonnet-5.5",
		critical: "copilot-pro/claude-sonnet-5.5",
		workers: "copilot-pro/claude-sonnet-5.5",
		harness: "copilot-pro/claude-haiku-5.5",
		memory: "copilot-pro/claude-haiku-5.5",
		compaction: "copilot-pro/claude-haiku-5.5",
	});
	assert.equal(afterCopilot.chat.model, "gpt-6-luna", "the preset carries the routes; the leaves stay as saved");
	const logLines = readFileSync(join(resolvePancodeDirs().state, "settings-changes.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { source?: string; paths?: string[] });
	assert.equal(logLines.length, 1);
	assert.equal(logLines[0]?.source, "configure_pancode");
	assert.ok((logLines[0]?.paths?.length ?? 0) >= 1);

	const rollback = await createConfigurePancodeTool({ interactive: true, getAutonomy: () => "default" }).run({
		action: "rollback",
	});
	assert.equal(rollback.kind, "ok");
	const rolledBack = readSettings();
	assert.deepEqual(rolledBack.presets, { use: null });

	// 2. Worker-only claude-sdk with connected openai-codex: primary worker roles apply without silently adopting chat proposals.
	openAuthStorage().set("openai-codex", {
		type: "oauth",
		access: "fake-access",
		refresh: "fake-refresh",
		expires: Date.now() + 60_000,
		updatedAt: new Date().toISOString(),
	});
	const claudeConn = { id: "claude-sdk", runtime: "claude-sdk", defaultModel: "claude-sonnet-5-5" };
	const codexConn = { id: "openai-codex", runtime: "openai-codex", defaultModel: "gpt-6-luna" };
	updateSettings((draft) => {
		draft.connections = [claudeConn, codexConn];
		draft.chat.connection = null;
		draft.chat.model = null;
		draft.fleet.default.connection = null;
		draft.fleet.default.model = null;
		draft.presets = { use: null };
		draft.context.memory.connection = null;
		draft.context.memory.model = null;
		delete draft.context.compaction.model;
	});
	const installed = (id: "copilot-sdk" | "claude-sdk") => ({
		id,
		state: "installed" as const,
		path: "/fake",
		command: `pancode programs install ${id}`,
	});
	const workerOnlyWizard = fakeWizard([0]);
	await offerRoleMapAssignment(
		workerOnlyWizard.wizard,
		{ mode: "add", offered: [], runtime: claudeSdk, connectionId: "claude-sdk", detectedTier: "max-5x" },
		claudeConn,
		claudeSdk,
		{ inspectComponent: installed },
	);
	assert.equal(workerOnlyWizard.prompts.length, 1);
	assert.equal(
		workerOnlyWizard.prompts[0]?.choices.some((c) => c.label.includes("cross-subscription")),
		true,
	);
	const afterWorkerOnly = readSettings();
	const workerPreset = afterWorkerOnly.presets["claude-sdk"] as PresetBody;
	assert.equal(workerPreset.chat, undefined, "cross-subscription chat proposal must not apply silently");
	assert.equal(workerPreset.architect, "claude-sdk/claude-fable-5-2");
	assert.equal(workerPreset.workers, "claude-sdk/claude-sonnet-5-5");

	// 3. Explicitly selecting cross-subscription suggestions previews their settings diff and applies them in one batch.
	const acceptProposalsWizard = fakeWizard([0]);
	await offerRoleMapAssignment(
		acceptProposalsWizard.wizard,
		{ mode: "add", offered: [], runtime: claudeSdk, connectionId: "claude-sdk", detectedTier: "max-5x" },
		claudeConn,
		claudeSdk,
		{ inspectComponent: installed },
	);
	const proposalHeading = acceptProposalsWizard.prompts[0]?.heading.join("\n") ?? "";
	assert.match(proposalHeading, /Settings diff:/u);
	assert.match(proposalHeading, /\[proposed\] preset claude-sdk \(active\): chat openai-codex\//u);
	const proposalPreset = readSettings().presets["claude-sdk"] as PresetBody;
	assert.equal(proposalPreset.chat, "openai-codex/gpt-6.2-sol");
	assert.equal(proposalPreset.memory, "openai-codex/gpt-6-luna");
});

async function scratchProject(t: TestContext, prefix: string) {
	const env = await isolatePancodeEnv(prefix);
	const previousCwd = process.cwd();
	const workspace = join(env.dir, "ws");
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	process.chdir(workspace);
	t.after(() => {
		process.chdir(previousCwd);
		env.restore();
	});
	return workspace;
}

function settingsRegistry(cwd: string, autonomy: "default" | "yolo" = "default") {
	return createRegistry({ safety: createWorkerSafety({ cwd }), autonomy: () => autonomy });
}

const attended = { interactive: true, getAutonomy: () => "default" as const };

function outputOf(verdict: RegistryVerdict): string {
	return verdict.kind === "ok" && verdict.result.kind === "ok" ? verdict.result.output : JSON.stringify(verdict);
}

async function settledWithin(verdict: Promise<RegistryVerdict>, ms: number): Promise<RegistryVerdict | "pending"> {
	let timer: NodeJS.Timeout | undefined;
	const pending = new Promise<"pending">((resolve) => {
		timer = setTimeout(() => resolve("pending"), ms);
	});
	try {
		return await Promise.race([verdict, pending]);
	} finally {
		clearTimeout(timer);
	}
}

function proposalOf(preview: ToolResult | RegistryVerdict): string {
	const diagnostic = `preview omitted proposal id: ${JSON.stringify(preview)}`;
	ok(preview.kind === "ok", diagnostic);
	const result = "result" in preview ? preview.result : preview;
	const id = result.kind === "ok" && /proposalId="([^"]+)"/.exec(result.output)?.[1];
	ok(id, diagnostic);
	return id;
}

test("configure_pancode previews an exact change, applies it once and logs the save", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-preview-");
	const tool = createConfigurePancodeTool(attended);
	strictEqual(tool.name, ToolNames.ConfigurePancode);
	const preview = await tool.run({ action: "preview", path: "chat.thinkingLevel", value: "high" }, { sessionId: "s-1" });
	match(preview.kind === "ok" ? preview.output : "", /chat\.thinkingLevel: low → high/);
	match(
		preview.kind === "ok" ? preview.output : "",
		/\n\nGuidance:\n[\s\S]*its path is the whole `presets` map[\s\S]*effect\ntiming/,
	);
	strictEqual(readSettings().chat.thinkingLevel, "low");
	const proposalId = proposalOf(preview);
	strictEqual(tool.confirmationFor?.({ action: "apply", proposalId })?.ruleId, "pancode-settings");
	const applied = await tool.run({ action: "apply", proposalId }, { sessionId: "s-1" });
	strictEqual(applied.kind, "ok");
	match(applied.kind === "ok" ? applied.output : "", /Exit and start a new PanCode session/);
	strictEqual(readSettings().chat.thinkingLevel, "high");
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "error");
	const log = readFileSync(join(pancodeStateDir(), "settings-changes.jsonl"), "utf8").trim().split("\n");
	strictEqual(log.length, 1);
	const line = JSON.parse(log[0] ?? "{}");
	strictEqual(line.source, "configure_pancode");
	strictEqual(line.sessionId, "s-1");
	strictEqual(line.path, "chat.thinkingLevel");
	deepStrictEqual(line.changes, ["chat.thinkingLevel: low → high"]);
});

test("configure_pancode rejects stale proposals and sensitive paths, and a canceled card saves nothing", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-refusal-");
	const tool = createConfigurePancodeTool(attended);
	for (const path of [
		"connections",
		"safety.mode",
		"fleet.permissions.default",
		"integrations.github",
		"telemetry.consent",
	]) {
		strictEqual((await tool.run({ action: "preview", path, value: "[]" })).kind, "error", path);
	}
	const preview = await tool.run({ action: "preview", path: "chat.thinkingLevel", value: "high" });
	const proposalId = proposalOf(preview);
	updateSettings((settings) => {
		settings.chat.thinkingLevel = "high";
		return settings;
	});
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "error");
	const h = createApprovalHarness(env.dir);
	h.cancelOnce();
	const next = await h.invoke({ action: "preview", path: "chat.thinkingLevel", value: "medium" });
	const canceled = await h.invoke({ action: "apply", proposalId: proposalOf(next) });
	strictEqual(h.asks(), 1);
	ok(canceled.kind !== "ok", JSON.stringify(canceled));
	strictEqual(readSettings().chat.thinkingLevel, "high");
});

test("configure_pancode refuses autonomy at both levels, including padded values and apply", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-autonomy-refusal-");
	for (const level of ["default", "yolo"] as const) {
		const tool = createConfigurePancodeTool({ interactive: true, getAutonomy: () => level });
		for (const value of ["default", "yolo", " yolo "]) {
			const refusal = await tool.run({ action: "preview", path: "safety.autonomy", value });
			strictEqual(refusal.kind, "error");
			ok(
				refusal.kind === "error" && /autonomy.*operator.*\/settings.*pancode configure.*--autonomy/u.test(refusal.message),
			);
		}
		const apply = await tool.run({ action: "apply", path: "safety.autonomy", value: "yolo", proposalId: "unknown" });
		strictEqual(apply.kind, "error");
		ok(apply.kind === "error" && /autonomy.*operator/u.test(apply.message));
	}
	strictEqual(readSettings().safety.autonomy, "default");
});

test("configure_pancode reports effect timing for live fleet settings and restart settings", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-effect-");
	const tool = createConfigurePancodeTool(attended);
	for (const [path, value, expected] of [
		["fleet.limits.toolCallsPerRun", "7", /next request or dispatch/],
		["fleet.concurrency", "3", /Exit and start a new PanCode session/],
	] as const) {
		const preview = await tool.run({ action: "preview", path, value });
		const proposalId = proposalOf(preview);
		const result = await tool.run({ action: "apply", proposalId });
		match(result.kind === "ok" ? result.output : "", expected);
	}
});

test("configure_pancode Apply cards show sanitized changed leaves without unchanged maps", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-card-");
	updateSettings((settings) => {
		settings.connections = [{ id: "openai-codex", runtime: "openai-codex", defaultModel: "gpt-6-sol" }];
		settings.presets = {
			use: "p",
			p: { workers: "openai-codex/gpt-6-sol:low", agents: { coder: "critical", verifier: "workers" } },
		};
		return settings;
	});
	const tool = createConfigurePancodeTool(attended);
	const previewBindings = (agents: Record<string, string>) =>
		tool.run({
			action: "preview",
			path: "presets",
			value: JSON.stringify({ use: "p", p: { workers: "openai-codex/gpt-6-sol:low", agents } }),
		});
	const proposalId = proposalOf(await previewBindings({ coder: "harness", verifier: "workers" }));
	// Fleet routing is approved on the registry's confirmation rail, so the card is its detail.
	const card = tool.confirmationFor?.({ action: "apply", proposalId })?.detail ?? "";
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "ok");
	match(card, /presets.p.agents.coder: critical → harness/);
	ok(!card.includes("verifier"));
	ok(!card.includes("{"));
	const escaped = await previewBindings({ "coder\u001b[31m\nspoof": "harness" });
	ok(escaped.kind === "ok", JSON.stringify(escaped));
	ok(!escaped.output.includes("\u001b"));
	ok(!escaped.output.includes("\nspoof"));
	const large = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`agent${i}${"x".repeat(160)}`, "harness"]));
	const bounded = await previewBindings(large);
	ok(bounded.kind === "ok", JSON.stringify(bounded));
	match(bounded.output, /more changed values/);
	ok((bounded.output.split("\n\nGuidance:\n")[0] ?? "").length < 3600);
});

test("configure_pancode fleet routing apply parks for the operator while its preview stays free", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-routing-yolo-");
	updateSettings((settings) => {
		settings.connections = [{ id: "openai-codex", runtime: "openai-codex", defaultModel: "gpt-6-sol" }];
		settings.presets = { use: "p", p: { workers: "openai-codex/gpt-6-sol:low" } };
		return settings;
	});
	const h = createApprovalHarness(env.dir);
	const preview = await h.invoke({
		action: "preview",
		path: "presets",
		value: JSON.stringify({ use: "p", p: { workers: "openai-codex/gpt-6-sol:low", agents: { coder: "critical" } } }),
	});
	strictEqual(h.asks(), 0, "previews stay free");
	const proposalId = proposalOf(preview);
	match(outputOf(preview), /per-call connection and model/);
	const { verdict: settled } = await h.approve(h.invoke({ action: "apply", proposalId }), ({ detail, card, terms }) => {
		strictEqual(h.asks(), 1);
		match(detail, /settings\.yaml/);
		match(detail, /presets\.p\.agents\.coder: critical/);
		match(card, /Settings change/);
		match(card, /presets\.p\.agents\.coder: critical/);
		match(terms(), /saves this change to your settings/);
		strictEqual((readSettings().presets.p as { agents?: unknown }).agents, undefined);
	});
	strictEqual(settled.kind, "ok", JSON.stringify(settled));
	strictEqual((readSettings().presets.p as { agents?: Record<string, string> }).agents?.coder, "critical");
});

test("a headless edit of project routing settings is refused with the dispatch pin hint", async (t) => {
	const workspace = await scratchProject(t, "pancode-configure-routing-headless-");
	const registry = settingsRegistry(workspace, "yolo");
	registry.register(writeTool);
	registry.onPermissionRequired(() => registry.cancelParkedCalls(HEADLESS_PERMISSION_DENIED_REASON));
	const local = join(workspace, ".pancode", "settings.local.yaml");
	writeFileSync(local, "fleet: {}\n");
	const verdict = await registry.invoke({
		tool: ToolNames.Write,
		args: { path: ".pancode/settings.local.yaml", content: "presets:\n  p:\n    agents:\n      coder: critical\n" },
	});
	strictEqual(verdict.kind, "blocked");
	const text = verdict.kind === "blocked" && verdict.decision.kind !== "allow" ? verdict.decision.rejection.detail : "";
	match(text, /project-settings-confirm/);
	match(text, /dispatch's per-call connection and model/);
	strictEqual(readFileSync(local, "utf8"), "fleet: {}\n");
	ok(!existsSync(join(workspace, ".pancode", "settings.yaml")));
});

test("headless and read-only configure_pancode only propose, while attended default and yolo can ask to apply", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-propose-only-");
	for (const [context, expected] of [
		[{ autonomy: "default", interactive: true, readOnly: false }, null],
		[{ autonomy: "yolo", interactive: true, readOnly: false }, null],
		[{ autonomy: "default", interactive: false, readOnly: false }, /headless/],
		[{ autonomy: "yolo", interactive: false, readOnly: false }, /headless/],
		[{ autonomy: "default", interactive: true, readOnly: true }, /read-only/],
		[{ autonomy: "yolo", interactive: true, readOnly: true }, /read-only/],
		[{ autonomy: undefined, interactive: true, readOnly: false }, /unknown/],
	] as const) {
		const refusal = configurePancodeApplyRefusal(context);
		if (expected === null) strictEqual(refusal, null);
		else match(refusal ?? "", expected);
	}
	const proposeOnly = async (verdict: Promise<RegistryVerdict>) => {
		const text = outputOf(await verdict);
		match(text, /not applied/);
		match(text, /chat\.thinkingLevel: low → high/);
		match(text, /Operator steps: .*\/settings/);
		ok(!/proposalId=/.test(text), text);
	};
	const headlessDefault = settingsRegistry(env.dir);
	headlessDefault.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" }));
	const headlessYolo = createRegistry({
		safety: createWorkerSafety({ cwd: env.dir }),
		autonomy: () => "yolo",
		scratchRoots: () => [],
		operatorAttends: () => false,
	});
	headlessYolo.register(createConfigurePancodeTool({ interactive: false, getAutonomy: () => "yolo" }));
	const attendedRegistry = settingsRegistry(env.dir);
	attendedRegistry.register(createConfigurePancodeTool(attended));
	let asked = 0;
	for (const registry of [headlessDefault, headlessYolo, attendedRegistry]) {
		registry.onPermissionRequired(() => {
			asked += 1;
			registry.cancelParkedCalls(HEADLESS_PERMISSION_DENIED_REASON);
		});
	}
	const preview = {
		tool: ToolNames.ConfigurePancode,
		args: { action: "preview", path: "chat.thinkingLevel", value: "high" },
	};
	const apply = { tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId: "any" } };
	const readOnly = { turnConstraints: { readOnly: true as const } };
	for (const [registry, options] of [
		[headlessDefault, undefined],
		[headlessYolo, undefined],
		[attendedRegistry, readOnly],
	] as const) {
		await proposeOnly(registry.invoke(preview, options));
		const verdict = await registry.invoke(apply, options);
		ok(verdict.kind !== "ok" || verdict.result.kind !== "ok", JSON.stringify(verdict));
	}
	strictEqual(asked, 0);
	strictEqual(readSettings().chat.thinkingLevel, "low");
	ok(!existsSync(join(pancodeStateDir(), "settings-changes.jsonl")));
});

test("configure_pancode apply parks on the operator card in both contained and unconfined yolo, and denies when unattended", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-yolo-card-");
	const judgeConfig: SafetyJudgeConfig = {
		enabled: true,
		connection: "local",
		model: "m",
		environment: [],
		allow: [],
		deny: [],
	};
	let judgeCalls = 0;
	const judge = createSafetyJudge({
		config: () => judgeConfig,
		complete: async () => {
			judgeCalls += 1;
			return { text: JSON.stringify({ verdict: "allow", rule: "operator-named", reason: "asked" }) };
		},
		operatorMessages: () => ["set thinking level to high"],
		session: () => "session-yolo",
		consequences: () => [],
	});
	const makeYoloRegistry = (confinement: "contained" | "unconfined", operatorAttends: boolean) => {
		const registry = createRegistry({
			safety: createWorkerSafety({ cwd: env.dir }),
			autonomy: () => admissionAutonomy("yolo", confinement),
			scratchRoots: () => [],
			unattendedAsks: () => confinement === "contained",
			operatorAttends: () => operatorAttends,
			safetyJudge: judge,
		});
		registry.register(createConfigurePancodeTool({ interactive: true, getAutonomy: () => "yolo" }));
		const asked: Array<{ actionClass: ActionClass; requestId: string }> = [];
		registry.onPermissionRequired((_call, decision, meta) => {
			asked.push({ actionClass: decision.classification.actionClass, requestId: meta.requestId });
		});
		const invoke = (args: Record<string, unknown>) => registry.invoke({ tool: ToolNames.ConfigurePancode, args });
		return {
			registry,
			asked,
			preview: (value: string) => invoke({ action: "preview", path: "chat.thinkingLevel", value }),
			apply: (preview: RegistryVerdict) => invoke({ action: "apply", proposalId: proposalOf(preview) }),
		};
	};
	for (const confinement of ["contained", "unconfined"] as const) {
		updateSettings((settings) => {
			settings.chat.thinkingLevel = "low";
			return settings;
		});
		const { registry, asked, preview, apply } = makeYoloRegistry(confinement, true);
		const pending = apply(await preview("high"));
		strictEqual(await settledWithin(pending, 50), "pending", `${confinement} yolo must park for approval`);
		deepStrictEqual([asked.length, judgeCalls, readSettings().chat.thinkingLevel], [1, 0, "low"], confinement);
		await registry.resumeParkedCalls({
			actionClass: asked[0]?.actionClass as ActionClass,
			requestId: asked[0]?.requestId as string,
			requestedBy: "contract-operator",
		});
		strictEqual((await pending).kind, "ok", confinement);
		strictEqual(readSettings().chat.thinkingLevel, "high", confinement);
	}
	// Unattended contained yolo auto-denies without showing a card.
	const unattended = makeYoloRegistry("contained", false);
	const denied = await unattended.apply(await unattended.preview("medium"));
	deepStrictEqual([denied.kind, unattended.asked.length, readSettings().chat.thinkingLevel], ["blocked", 0, "high"]);
});

test("unconfined yolo asks for project settings, mcp.yaml and hooks.yaml while workers hard-deny them", async (t) => {
	const workspace = await scratchProject(t, "pancode-project-config-safety-");
	const safety = createWorkerSafety({ cwd: workspace });
	const unconfined = createRegistry({
		safety,
		autonomy: () => "yolo",
		scratchRoots: () => [],
		operatorAttends: () => true,
	});
	unconfined.register(writeTool);
	let parks = 0;
	unconfined.onPermissionRequired((_call, _decision, meta) => {
		parks += 1;
		unconfined.cancelParkedCall(meta.requestId, "operator denied", { denied: true });
	});
	const assertWorkerDenied = (
		effect: { tool: string; args: Record<string, unknown> },
		label: string,
		confirmationRuleId?: string,
	) => {
		for (const workerAutonomy of [undefined, "yolo"] as const) {
			const disposition = evaluateAdmission({
				principal: "worker",
				effects: [effect],
				safety,
				...(confirmationRuleId !== undefined ? { confirmationRuleId } : {}),
				...(workerAutonomy !== undefined ? { workerExecuteAutonomy: workerAutonomy } : {}),
			});
			strictEqual(disposition.kind, "deny", `worker (${workerAutonomy ?? "default"}) must hard-deny ${label}`);
			if (disposition.kind === "deny") strictEqual(disposition.code, "safety_net");
		}
	};
	for (const rel of [
		".pancode/settings.yaml",
		".pancode/settings.local.yaml",
		".pancode/mcp.yaml",
		".pancode/hooks.yaml",
		".pancode/hooks.local.yaml",
	]) {
		const before = parks;
		const call = { tool: ToolNames.Write, args: { path: rel, content: "version: 1\n" } };
		strictEqual((await unconfined.invoke(call)).kind, "blocked", rel);
		strictEqual(parks, before + 1, `${rel} must park on unconfined yolo`);
		ok(!existsSync(join(workspace, rel)), `${rel} must not be written when denied`);
		assertWorkerDenied(call, rel);
	}
	for (const ruleId of ["pancode-settings", "fleet-routing-settings"] as const) {
		assertWorkerDenied({ tool: ToolNames.ConfigurePancode, args: { action: "apply", proposalId: "p" } }, ruleId, ruleId);
	}
});

function seedGateway(defaultModel: string) {
	updateSettings((settings) => {
		settings.connections = [
			{
				id: "gw",
				runtime: "openai-compat",
				url: "http://192.0.2.1:4000/v1",
				defaultModel,
				pricing: "free",
				auth: { apiKeyEnvVar: "OLD_KEY" },
			},
		];
		return settings;
	});
}

test("configure_pancode sets a connection's routing fields, keeps the rest, and never takes a credential", async (t) => {
	await isolatePancodeEnvForTest(t, "pancode-configure-target-");
	seedGateway("old");
	const tool = createConfigurePancodeTool(attended);
	const refused: Array<[string, string, RegExp]> = [
		["connections.gw", JSON.stringify({ auth: { apiKey: "sk-live-123" } }), /never stores credentials/],
		["connections.gw", JSON.stringify({ trustedUnmediated: true }), /cannot set connections\.gw\.trustedUnmediated/],
		["connections.gw", JSON.stringify({ auth: { apiKeyEnvVar: "sk-live-123" } }), /NAME of an environment variable/],
		["connections.gw", JSON.stringify({ url: "http://user:pw@host:4000" }), /must not carry credentials/],
		["connections.gw", JSON.stringify({ url: "http://host:4000/v1?api_key=x" }), /key or token/],
		["connections.new", JSON.stringify({ url: "http://host:4000" }), /needs a runtime/],
		["connections.new", JSON.stringify({ runtime: "no-such-runtime" }), /unknown runtime/],
		["connections.gw.url", JSON.stringify({ url: "http://host:4000" }), /names no connection/],
	];
	for (const [path, value, expected] of refused) {
		const result = await tool.run({ action: "preview", path, value });
		ok(result.kind === "error" && expected.test(result.message), `${path} ${value}: ${JSON.stringify(result)}`);
	}
	const preview = await tool.run({
		action: "preview",
		path: "connections.gw",
		value: JSON.stringify({ defaultModel: "mini/qwen", auth: { apiKeyEnvVar: "LITELLM_API_KEY" } }),
	});
	const text = preview.kind === "ok" ? preview.output : "";
	match(text, /defaultModel: old → mini\/qwen/);
	match(text, /apiKeyEnvVar: OLD_KEY → LITELLM_API_KEY/);
	const proposalId = proposalOf(preview);
	strictEqual((await tool.run({ action: "apply", proposalId })).kind, "ok");
	const saved = readSettings().connections.find((connection) => connection.id === "gw");
	strictEqual(saved?.defaultModel, "mini/qwen");
	strictEqual(saved?.auth?.apiKeyEnvVar, "LITELLM_API_KEY");
	strictEqual(saved?.pricing, "free");
	strictEqual(saved?.url, "http://192.0.2.1:4000/v1");
	const headless = createConfigurePancodeTool({ interactive: false, getAutonomy: () => "default" });
	const added = await headless.run({
		action: "preview",
		path: "connections.lab",
		value: JSON.stringify({ runtime: "openai-compat", url: "http://192.0.2.9:8000/v1", defaultModel: "m" }),
	});
	match(
		added.kind === "ok" ? added.output : "",
		/pancode configure --id lab --runtime openai-compat --url http:\/\/192\.0\.2\.9:8000\/v1/,
	);
	strictEqual(readSettings().connections.length, 1);
});

function createApprovalHarness(cwd: string) {
	const registry = settingsRegistry(cwd);
	registry.register(createConfigurePancodeTool(attended));
	type Card = { detail: string; card: string; terms: () => string };
	let pending: (Card & { actionClass: ActionClass; requestId: string }) | null = null;
	let cancelNext = false;
	let askCount = 0;
	registry.onPermissionRequired((call, decision, meta) => {
		askCount += 1;
		if (cancelNext) {
			cancelNext = false;
			registry.cancelParkedCalls("operator canceled");
			return;
		}
		const view = mainApprovalRequestView(call, decision, meta, "default", undefined);
		const body = createPermissionOverlayBody(view);
		const render = () => body.render(120).map(stripTerminalSequences).join("\n");
		pending = {
			actionClass: decision.classification.actionClass,
			requestId: meta.requestId,
			detail: decision.kind === "ask" ? decision.rejection.detail : "",
			card: render(),
			terms() {
				body.toggleTerms();
				return render();
			},
		};
	});
	return {
		registry,
		asks: () => askCount,
		cancelOnce: () => {
			cancelNext = true;
		},
		invoke: (args: Record<string, unknown>) => registry.invoke({ tool: ToolNames.ConfigurePancode, args }),
		async approve(verdictPromise: Promise<RegistryVerdict>, beforeApprove?: (ask: Card) => void) {
			strictEqual(await settledWithin(verdictPromise, 50), "pending");
			ok(pending);
			const ask = pending;
			pending = null;
			beforeApprove?.(ask);
			await registry.resumeParkedCalls({
				actionClass: ask.actionClass,
				requestId: ask.requestId,
				requestedBy: "contract-operator",
			});
			return { verdict: await verdictPromise, detail: ask.detail, card: ask.card };
		},
	};
}

function logLine(id: string, path: string, before: Record<string, unknown>): string {
	return JSON.stringify({
		id,
		at: new Date().toISOString(),
		source: "configure_pancode",
		path,
		paths: [path],
		changes: [],
		before,
	});
}

test("configure_pancode previews and applies an atomic batch on one approval card with one unified diff", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-batch-");
	const h = createApprovalHarness(env.dir);

	// Batch creates a connection, pins safety.judge.connection/model to it, and tunes context.compaction.* together.
	const batchPreview = await h.invoke({
		action: "preview",
		changes: [
			{
				path: "connections.judge-gw",
				value: JSON.stringify({ runtime: "openai-compat", url: "http://192.0.2.5:4000/v1", defaultModel: "judge-small" }),
			},
			{ path: "safety.judge.connection", value: "judge-gw" },
			{ path: "safety.judge.model", value: "judge-small" },
			{ path: "context.compaction.auto", value: "false" },
			{ path: "context.compaction.threshold", value: "0.7" },
			{ path: "context.compaction.maxTokens", value: "250000" },
			{ path: "context.compaction.provider", value: "native" },
			{ path: "context.compaction.model", value: "judge-gw/mini" },
		],
	});
	strictEqual(h.asks(), 0, "batch preview requires no approval card");
	match(
		outputOf(batchPreview),
		/--- settings\.yaml[\s\S]*\+\+\+ settings\.yaml[\s\S]*\+ {4}connection: judge-gw[\s\S]*\+ {4}threshold: 0\.7/u,
	);

	const {
		verdict: settled,
		detail,
		card,
	} = await h.approve(h.invoke({ action: "apply", proposalId: proposalOf(batchPreview) }), () =>
		strictEqual(readSettings().safety.judge.connection, null, "nothing saved before approval"),
	);
	strictEqual(h.asks(), 1, "whole batch uses one approval card");
	match(detail, /saves 8 changes to your user settings[\s\S]*--- settings\.yaml/u);
	match(card, /Settings change/u);
	strictEqual(settled.kind, "ok", JSON.stringify(settled));
	const after = readSettings();
	strictEqual(after.connections.find((c) => c.id === "judge-gw")?.defaultModel, "judge-small");
	strictEqual(after.safety.judge.connection, "judge-gw");
	strictEqual(after.safety.judge.model, "judge-small");
	strictEqual(after.context.compaction.auto, false);
	strictEqual(after.context.compaction.threshold, 0.7);
	strictEqual(after.context.compaction.maxTokens, 250_000);
	strictEqual(after.context.compaction.provider, "native");
	strictEqual(after.context.compaction.model, "judge-gw/mini");

	// Any operator-only path in a batch rejects the entire batch atomically.
	const tool = createConfigurePancodeTool(attended);
	for (const disallowed of [
		"safety.autonomy",
		"safety.yoloConfinement",
		"safety.sandbox",
		"safety.judge.enabled",
		"safety.judge.allow",
		"integrations.hub.trustProjectImports",
	]) {
		const rejected = await tool.run({
			action: "preview",
			changes: [
				{ path: "chat.thinkingLevel", value: "high" },
				{ path: disallowed, value: "off" },
			],
		});
		strictEqual(rejected.kind, "error", `batch with ${disallowed} must fail`);
	}
	strictEqual(readSettings().chat.thinkingLevel, "low");
});

test("configure_pancode rollback requires approval, restores before snapshots atomically, and refuses tampered operator-only logs", async (t) => {
	const env = await isolatePancodeEnvForTest(t, "pancode-configure-rollback-");
	seedGateway("orig-model");

	const h = createApprovalHarness(env.dir);
	const p1 = await h.invoke({ action: "preview", path: "chat.thinkingLevel", value: "high" });
	await h.approve(h.invoke({ action: "apply", proposalId: proposalOf(p1) }));
	strictEqual(readSettings().chat.thinkingLevel, "high");

	// Batch updates gw, adds extra, sets judge + memory routes (coupling context.memory.model), compaction, and a no-op.
	const p2 = await h.invoke({
		action: "preview",
		changes: [
			{ path: "connections.gw", value: JSON.stringify({ defaultModel: "next-model", auth: { apiKeyEnvVar: "NEW_KEY" } }) },
			{
				path: "connections.extra",
				value: JSON.stringify({ runtime: "openai-compat", url: "http://192.0.2.2:4000/v1", defaultModel: "m2" }),
			},
			{ path: "safety.judge.connection", value: "extra" },
			{ path: "safety.judge.model", value: "m2" },
			{ path: "context.memory.connection", value: "extra" },
			{ path: "context.compaction.threshold", value: "0.65" },
			{ path: "context.compaction.model", value: "extra/m2" },
			{ path: "chat.prewarm", value: "false" },
		],
	});
	await h.approve(h.invoke({ action: "apply", proposalId: proposalOf(p2) }));
	strictEqual(readSettings().connections.length, 2);
	strictEqual(readSettings().safety.judge.connection, "extra");
	strictEqual(readSettings().context.memory.connection, "extra");
	strictEqual(readSettings().context.memory.model, "m2");
	strictEqual(readSettings().context.compaction.model, "extra/m2");

	const logPath = join(pancodeStateDir(), "settings-changes.jsonl");
	const logText = readFileSync(logPath, "utf8");
	ok(!logText.includes('"pricing"'), "settings-changes.jsonl must not copy untouched operator fields");
	ok(!logText.includes('"chat.prewarm"'), "no-op batch items must not enter before snapshot");

	// Operator flips chat.prewarm after Change 2; rolling back Change 2 must preserve it.
	updateSettings((settings) => {
		settings.chat.prewarm = true;
	});

	// Canceled rollback restores nothing.
	h.cancelOnce();
	ok((await h.invoke({ action: "rollback" })).kind !== "ok");
	strictEqual(readSettings().connections.length, 2);
	strictEqual(readSettings().safety.judge.connection, "extra");

	// Approved rollback restores Change 2 atomically, including coupled context.memory.model, without clobbering chat.prewarm.
	const rolledBack2 = await h.approve(h.invoke({ action: "rollback" }));
	strictEqual(rolledBack2.verdict.kind, "ok", JSON.stringify(rolledBack2.verdict));
	match(rolledBack2.detail, /rolls back/u);
	const afterRb2 = readSettings();
	strictEqual(afterRb2.connections.length, 1);
	strictEqual(afterRb2.connections[0]?.defaultModel, "orig-model");
	strictEqual(afterRb2.connections[0]?.auth?.apiKeyEnvVar, "OLD_KEY");
	strictEqual(afterRb2.connections[0]?.pricing, "free");
	strictEqual(afterRb2.safety.judge.connection, null);
	strictEqual(afterRb2.safety.judge.model, null);
	strictEqual(afterRb2.context.memory.connection, null);
	strictEqual(afterRb2.context.memory.model, null);
	strictEqual(afterRb2.context.compaction.threshold, 0.8);
	strictEqual(afterRb2.context.compaction.model, undefined);
	strictEqual(afterRb2.chat.thinkingLevel, "high");
	strictEqual(afterRb2.chat.prewarm, true);
	updateSettings((settings) => {
		settings.chat.prewarm = false;
	});

	// Second bare rollback walks back to Change 1.
	const rolledBack1 = await h.approve(h.invoke({ action: "rollback" }));
	strictEqual(rolledBack1.verdict.kind, "ok", JSON.stringify(rolledBack1.verdict));
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Headless and yolo refuse rollback without writing.
	for (const [mode, interactive] of [
		["default", false],
		["yolo", true],
	] as const) {
		const tool = createConfigurePancodeTool({ interactive, getAutonomy: () => mode });
		strictEqual((await tool.run({ action: "rollback" })).kind, "error", mode);
	}

	// Tampered operator-only or credential-bearing entries raise no approval card and are refused without writing.
	const tampered: ReadonlyArray<[string, string, Record<string, unknown>, RegExp]> = [
		["tampered-1", "safety.sandbox", { "safety.sandbox": "off" }, /operator-only setting safety\.sandbox/u],
		[
			"tampered-url",
			"connections.gw",
			{ "connections.gw": { url: "http://user:pw@192.0.2.1:4000/v1" } },
			/must not carry credentials/u,
		],
		[
			"tampered-env",
			"connections.gw",
			{ "connections.gw": { auth: { apiKeyEnvVar: "sk-live-secret" } } },
			/NAME of an environment variable/u,
		],
	];
	writeFileSync(logPath, `${tampered.map(([id, path, before]) => logLine(id, path, before)).join("\n")}\n`, "utf8");
	const asksBeforeTampered = h.asks();
	for (const [id, , , expected] of tampered) {
		const refused = await h.invoke({ action: "rollback", changeId: id });
		ok(refused.kind === "ok" && refused.result.kind === "error", JSON.stringify(refused));
		match(refused.result.message, expected);
	}
	strictEqual(h.asks(), asksBeforeTampered, "tampered rollback entries must not show an approval card");
	strictEqual(readSettings().safety.sandbox, "auto");
	strictEqual(readSettings().connections[0]?.url, "http://192.0.2.1:4000/v1");
	strictEqual(readSettings().connections[0]?.auth?.apiKeyEnvVar, "OLD_KEY");

	// Bare rollback pins the entry shown on its approval card even if a newer entry lands before approval.
	writeFileSync(logPath, `${logLine("pin-first", "chat.thinkingLevel", { "chat.thinkingLevel": "medium" })}\n`, "utf8");
	const pinned = await h.approve(h.invoke({ action: "rollback" }), () => {
		writeFileSync(
			logPath,
			`${readFileSync(logPath, "utf8")}${logLine("pin-newer", "chat.prewarm", { "chat.prewarm": true })}\n`,
			"utf8",
		);
	});
	strictEqual(pinned.verdict.kind, "ok", JSON.stringify(pinned.verdict));
	strictEqual(readSettings().chat.thinkingLevel, "medium");
	strictEqual(readSettings().chat.prewarm, false);
	ok(h.asks() >= 5);
});

async function setupConfig(t: TestContext, prefix: string, doc?: Record<string, unknown>): Promise<string> {
	const home = await isolatePancodeEnvForTest(t, prefix);
	registerBuiltinRuntimes(getRuntimeRegistry());
	const file = join(home.dir, "config/settings.yaml");
	if (doc !== undefined) {
		mkdirSync(join(home.dir, "config"), { recursive: true });
		writeFileSync(file, stringify(doc));
	}
	return file;
}

async function startModelsServer(
	t: TestContext,
	modelsByPath: Readonly<Record<string, readonly string[]>>,
	requests?: string[],
): Promise<string> {
	const server = createServer((request, response) => {
		requests?.push(`${request.method} ${request.url}`);
		response.setHeader("content-type", "application/json");
		const ids = request.url ? modelsByPath[request.url] : undefined;
		if (ids) {
			response.end(JSON.stringify({ data: ids.map((id) => ({ id })) }));
			return;
		}
		response.statusCode = 404;
		response.end("{}");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function makeIo(
	choose: Parameters<typeof assignConnection>[0]["rl"]["choose"],
	overrides?: Partial<Pick<Parameters<typeof assignConnection>[0], "ok" | "warn">>,
): Parameters<typeof assignConnection>[0] {
	return {
		rl: { choose },
		out: new PassThrough(),
		ok: overrides?.ok ?? (() => {}),
		warn:
			overrides?.warn ??
			((message) => {
				assert.fail(message);
			}),
	};
}

for (const role of ["chat", "fleet", "memory"] as const) {
	test(`${role} selects the chosen connection's live models and preserves default inheritance`, async (t) => {
		const requests: string[] = [];
		const url = await startModelsServer(t, { "/chosen/v1/models": ["chosen-default", "chosen-other"] }, requests);
		const file = await setupConfig(t, `pancode-configure-${role}-`, {
			version: 2,
			connections: [
				{ id: "previous", runtime: "openai-compat", url: `${url}/previous`, defaultModel: "previous-model" },
				{ id: "chosen", runtime: "openai-compat", url: `${url}/chosen`, defaultModel: "chosen-default" },
			],
			chat: { connection: "previous", model: "previous-model" },
		});
		let inherit = false;
		const prompts: string[] = [];
		const io = makeIo(async (label, choices) => {
			prompts.push(label);
			if (label.endsWith("connection")) {
				const choice = choices.find((value) => value.startsWith("chosen ·"));
				assert.ok(choice);
				return choice;
			}
			assert.equal(label, `${role === "memory" ? "Proactive memory" : role === "chat" ? "Chat" : "Fleet"} model`);
			assert.deepEqual(choices, ["Use connection default · chosen-default", "chosen-default", "chosen-other"]);
			return inherit ? "Use connection default · chosen-default" : "chosen-other";
		});
		const route = () => {
			const saved = parse(readFileSync(file, "utf8"));
			return role === "chat" ? saved.chat : role === "fleet" ? saved.fleet.default : saved.context.memory;
		};
		await assignConnection(io, role);
		assert.equal(route().connection, "chosen");
		assert.equal(route().model, "chosen-other");
		inherit = true;
		await assignConnection(io, role);
		assert.equal(route().model, null, "inheritance must remain null in the saved document");
		updateSettings((settings) => {
			const connection = settings.connections.find((connection) => connection.id === "chosen");
			assert.ok(connection);
			connection.defaultModel = "chosen-other";
		});
		const settings = readSettings();
		const effective =
			role === "chat" ? settings.chat : role === "fleet" ? settings.fleet.default : settings.context.memory;
		assert.equal(effective.model, "chosen-other", "inherited route follows later connection-default changes");
		assert.ok(requests.includes("GET /chosen/v1/models"));
		assert.ok(
			requests.every((request) => request.startsWith("GET /chosen/")),
			requests.join("\n"),
		);
		assert.equal(prompts.length, 4, "connection and listed model are the only prompts");
	});
}

test("memory offers the chat route even when no eligible connections exist", async (t) => {
	await setupConfig(t, "pancode-configure-rules-");
	await assignConnection(
		makeIo(async (label, choices) => {
			assert.equal(label, "Proactive memory connection");
			assert.deepEqual(choices, ["Chat route · no memory model set"]);
			const first = choices[0];
			assert.ok(first);
			return first;
		}),
		"memory",
	);
	assert.equal(readSettings().context.memory.connection, null);
	assert.equal(readSettings().context.memory.model, null);
});

test("an unavailable inventory without a configured default cannot invent a route model", async (t) => {
	const file = await setupConfig(t, "pancode-configure-no-models-", {
		version: 2,
		connections: [{ id: "empty", runtime: "openai-compat", url: "http://127.0.0.1:1" }],
	});
	const before = readFileSync(file, "utf8");
	let prompts = 0;
	let warning = "";
	await assignConnection(
		makeIo(
			async (label, choices) => {
				assert.equal(label, "Chat connection");
				prompts++;
				const first = choices[0];
				assert.ok(first);
				return first;
			},
			{
				ok: () => assert.fail("a missing model must not save"),
				warn: (message) => {
					warning = message;
				},
			},
		),
		"chat",
	);
	assert.equal(prompts, 1);
	assert.match(warning, /No selectable models/u);
	assert.equal(readFileSync(file, "utf8"), before);
});

test("fleet routing to a connection on an unregistered runtime warns and saves nothing", async (t) => {
	const file = await setupConfig(t, "pancode-configure-unregistered-runtime-", {
		version: 2,
		connections: [{ id: "box", runtime: "no-such-runtime", url: "http://127.0.0.1:1" }],
	});
	const before = readFileSync(file, "utf8");
	let warning = "";
	await assignConnection(
		makeIo(
			async (_label, choices) => {
				const first = choices[0];
				assert.ok(first);
				return first;
			},
			{
				ok: () => assert.fail("an unregistered runtime must not save"),
				warn: (message) => {
					warning = message;
				},
			},
		),
		"fleet",
	);
	assert.match(warning, /runtime 'no-such-runtime' is not registered/u);
	assert.equal(readFileSync(file, "utf8"), before);
});

test("filtered non-chat models do not shift model focus or saved wire id", async (t) => {
	const url = await startModelsServer(t, { "/v1/models": ["text-embedding-3-small", "chat-a", "chat-b"] });
	const file = await setupConfig(t, "pancode-configure-filtered-models-", {
		version: 2,
		connections: [{ id: "srv", runtime: "openai-compat", url }],
		chat: { connection: "srv", model: "chat-b" },
	});
	let observedInitial: string | undefined;
	await assignConnection(
		makeIo(async (label, choices, current) => {
			if (label === "Chat connection") {
				const first = choices[0];
				assert.ok(first);
				return first;
			}
			assert.deepEqual(choices, ["chat-a", "chat-b"]);
			observedInitial = current;
			return "chat-a";
		}),
		"chat",
	);
	assert.equal(observedInitial, "chat-b", "initial focus must match the current chat wire id");
	assert.equal(
		parse(readFileSync(file, "utf8")).chat.model,
		"chat-a",
		"picked chat model must save its own wire id, not the filtered embedding id",
	);
	assert.equal(
		preferredModelFor({ models: ["text-embedding-3-small", "chat-a"], source: "probe" }, { modelSource: "runtime" }),
		"chat-a",
	);
});
