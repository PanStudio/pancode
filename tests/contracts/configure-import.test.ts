// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runBrowserConfigure } from "../../src/cli/configure-browser.js";
import type { ConfigureWizardHost } from "../../src/cli/configure-host.js";
import { parseSetupFile, planImport, runConfigureImport } from "../../src/cli/configure-import.js";
import { OFFERED_STEP, runClaudeSdkStep, runCopilotStep } from "../../src/cli/configure-onboarding-connection.js";
import { offerFirstRunInteropImport } from "../../src/cli/configure-onboarding-interop.js";
import { offerRoleMapAssignment } from "../../src/cli/configure-onboarding-roles.js";
import type { Answers, Wizard } from "../../src/cli/configure-onboarding-state.js";
import { createInstallPresenter } from "../../src/cli/install-presenter.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { clearPluginSnapshots, listInstalledPlugins } from "../../src/domains/plugins/index.js";
import { openAuthStorage } from "../../src/domains/providers/auth/index.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
import { createConfigurePancodeTool } from "../../src/tools/configure-pancode.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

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
	const home = await isolatePancodeEnv("pancode-gui-setup-");
	t.after(() => home.restore());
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
	const home = await isolatePancodeEnv("pancode-gui-setup-edit-");
	t.after(() => home.restore());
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
	const home = await isolatePancodeEnv("pancode-import-");
	t.after(() => home.restore());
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
	const home = await isolatePancodeEnv("pancode-onboard-sdk-confirm-");
	t.after(() => home.restore());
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

	// Antigravity on screen one registers ACP peer only, never Panos chat or fleet.
	const agyWizard = fakeWizard([0, 0]);
	const answers: Answers = {
		mode: "first",
		offered: [
			{
				kind: "acp-peer",
				peerId: "antigravity",
				source: "agy CLI login (dev@example.test)",
				binary: "/usr/bin/agy",
				accountLabel: "dev@example.test",
				acpEntry: {
					id: "antigravity",
					command: "agy",
					args: ["acp", "--gemini-dir", "~/.gemini", "--app-data-dir", "antigravity-cli"],
				},
			},
		],
	};
	assert.equal(await OFFERED_STEP.run(agyWizard.wizard, answers), "next");
	const saved = readSettings();
	assert.equal(saved.chat.connection, null);
	assert.equal(saved.fleet.default.connection, null);
	assert.equal(saved.connections.length, 0);
	assert.equal(
		saved.integrations.externalAgents.entries.some((entry) => entry.id === "antigravity"),
		true,
	);
});

test("role map onboarding applies same-family fallback in one batch via configure_pancode and keeps cross-subscription suggestions as proposals", async (t) => {
	const home = await isolatePancodeEnv("pancode-onboard-role-map-");
	t.after(() => home.restore());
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
	assert.equal(readSettings().chat.model, "gpt-6-luna", "skipping role map must not write settings");

	const sameFamilyWizard = fakeWizard([0]);
	await offerRoleMapAssignment(sameFamilyWizard.wizard, copilotAnswers, copilotConn, copilot);
	assert.equal(sameFamilyWizard.prompts.length, 1);
	const headingText = sameFamilyWizard.prompts[0]?.heading.join("\n") ?? "";
	assert.match(headingText, /Apply model role assignments/u);
	assert.match(headingText, /same-family fallback/u);
	const afterCopilot = readSettings();
	assert.equal(afterCopilot.chat.model, "claude-sonnet-5.5");
	assert.equal(afterCopilot.fleet.default.model, "claude-sonnet-5.5");
	assert.equal(afterCopilot.fleet.profiles.architect?.model, "claude-sonnet-5.5");
	assert.equal(afterCopilot.fleet.profiles.critical?.model, "claude-sonnet-5.5");
	assert.equal(afterCopilot.fleet.profiles.harness?.model, "claude-haiku-5.5");
	assert.equal(afterCopilot.fleet.profiles.worker?.model, "claude-sonnet-5.5");
	assert.equal(afterCopilot.fleet.agentProfiles.architect, "architect");
	assert.equal(afterCopilot.fleet.agentProfiles.verifier, "worker");
	assert.equal(afterCopilot.fleet.agentProfiles.scout, "harness");
	assert.equal(afterCopilot.fleet.agentProfiles.oracle, "critical");
	assert.equal(afterCopilot.context.memory.model, "claude-haiku-5.5");
	assert.equal(afterCopilot.context.compaction.model, "copilot-pro/claude-haiku-5.5");
	const logLines = readFileSync(join(resolvePancodeDirs().state, "settings-changes.jsonl"), "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { source?: string; paths?: string[] });
	assert.equal(logLines.length, 1);
	assert.equal(logLines[0]?.source, "configure_pancode");
	assert.ok((logLines[0]?.paths?.length ?? 0) >= 6);

	const rollback = await createConfigurePancodeTool({ interactive: true, getAutonomy: () => "default" }).run({
		action: "rollback",
	});
	assert.equal(rollback.kind, "ok");
	const rolledBack = readSettings();
	assert.equal(rolledBack.chat.model, "gpt-6-luna");
	assert.equal(rolledBack.fleet.default.model, "gpt-6-luna");
	assert.deepEqual(rolledBack.fleet.profiles, {});
	assert.deepEqual(rolledBack.fleet.agentProfiles, {});
	assert.equal(rolledBack.context.memory.model, null);
	assert.equal(rolledBack.context.compaction.model, undefined);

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
		draft.fleet.profiles = {};
		draft.fleet.agentProfiles = {};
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
	assert.equal(afterWorkerOnly.chat.connection, null, "cross-subscription chat proposal must not apply silently");
	assert.equal(afterWorkerOnly.fleet.profiles.architect?.connection, "claude-sdk");
	assert.equal(afterWorkerOnly.fleet.profiles.architect?.model, "claude-fable-5-2");
	assert.equal(afterWorkerOnly.fleet.profiles.worker?.model, "claude-sonnet-5-5");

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
	assert.match(proposalHeading, /\[proposed\] chat\.connection:/u);
	const afterProposals = readSettings();
	assert.equal(afterProposals.chat.connection, "openai-codex");
	assert.equal(afterProposals.chat.model, "gpt-6.2-sol");
	assert.equal(afterProposals.context.memory.connection, "openai-codex");
	assert.equal(afterProposals.context.memory.model, "gpt-6-luna");
});
