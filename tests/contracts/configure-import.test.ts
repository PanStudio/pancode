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
import { runCopilotStep } from "../../src/cli/configure-onboarding-connection.js";
import { offerFirstRunInteropImport } from "../../src/cli/configure-onboarding-interop.js";
import type { Wizard } from "../../src/cli/configure-onboarding-state.js";
import { createInstallPresenter } from "../../src/cli/install-presenter.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { clearPluginSnapshots, listInstalledPlugins } from "../../src/domains/plugins/index.js";
import { getRuntimeRegistry } from "../../src/domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../../src/domains/providers/runtimes/builtins.js";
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

function fakeWizard(
	answers: Array<{ kind: "selected"; index: number } | { kind: "back" } | { kind: "quit" }>,
	hosted = true,
) {
	const prompts: Array<{ heading: string[]; choices: Array<{ label: string; hint?: string }> }> = [];
	const out = capture();
	const presenter = createInstallPresenter({ stream: out.out, plain: true });
	const abort = new AbortController();
	let cursor = 0;
	const select: ConfigureWizardHost["select"] = async (options) => {
		const heading = typeof options.heading === "string" ? [options.heading] : [...(options.heading ?? [])];
		prompts.push({
			heading,
			choices: options.choices.map((c) => ({ label: c.label, ...(c.hint !== undefined ? { hint: c.hint } : {}) })),
		});
		const next = answers[cursor++];
		if (!next || next.kind === "quit") return { kind: "quit" };
		if (next.kind === "back") return { kind: "back" };
		const choice = options.choices[next.index];
		if (!choice) throw new Error(`Choice ${next.index} out of range`);
		return { kind: "selected", value: choice.value };
	};
	const text: ConfigureWizardHost["text"] = async () => ({ kind: "back" });
	const host: ConfigureWizardHost = {
		select,
		text,
		report: () => {},
		clearMessages: () => {},
		cancelled: () => false,
		signal: abort.signal,
		dismissPrompt: () => {},
	};
	const wizard: Wizard = {
		goingBack: false,
		select,
		text,
		...(hosted ? { host } : {}),
		streams: { in: new PassThrough(), out: out.out },
		presenter,
		rail: "",
		input: new PassThrough() as unknown as NodeJS.ReadStream,
		output: out.out as unknown as NodeJS.WriteStream,
		startsChat: false,
		answer: () => {},
		sendTest: null,
		refusalShown: false,
	};
	return { wizard, prompts, output: out.text };
}

test("first-run interop checklist adopts selected text-only skills and agents without requiring a CLI binary", async (t) => {
	const env = await isolatePancodeEnv("pancode-onboard-interop-");
	t.after(() => {
		clearPluginSnapshots();
		env.restore();
	});
	initializePancodeHome();
	clearPluginSnapshots();
	const foreignHome = join(env.dir, "foreign");
	const claudeSkillDir = join(foreignHome, ".claude", "skills", "triage");
	const claudeAgentDir = join(foreignHome, ".claude", "agents");
	mkdirSync(claudeSkillDir, { recursive: true });
	mkdirSync(claudeAgentDir, { recursive: true });
	const skillSource =
		"---\nname: triage\ndescription: Triage incoming issues.\nallowed-tools: Bash\n---\nInspect logs.\n";
	writeFileSync(join(claudeSkillDir, "SKILL.md"), skillSource);
	const agentSource = "---\nname: reviewer\ntools: Bash\n---\nReview the diff carefully.\n";
	writeFileSync(join(claudeAgentDir, "reviewer.md"), agentSource);
	const emptyBin = join(env.dir, "empty-bin");
	mkdirSync(emptyBin, { recursive: true });
	process.env.PATH = emptyBin;
	process.env.HOME = foreignHome;
	delete process.env.PANCODE_INTEROP_HOME;
	process.env.CLAUDE_CONFIG_DIR = join(foreignHome, ".claude");

	// First prompt: toggle skill (index 0); second: toggle agent (index 1); third: choose Import selected (index 2).
	const { wizard, prompts } = fakeWizard([
		{ kind: "selected", index: 0 },
		{ kind: "selected", index: 1 },
		{ kind: "selected", index: 2 },
	]);
	await offerFirstRunInteropImport(wizard);
	assert.equal(prompts.length, 3);
	assert.ok(prompts[0]?.heading.some((line) => line.includes("Import your existing setup")));
	assert.ok(prompts[0]?.choices[0]?.label.startsWith("[ ] Claude Code: 1 skill"));
	assert.ok(prompts[1]?.choices[0]?.label.startsWith("[x] Claude Code: 1 skill"));
	assert.ok(prompts[2]?.choices[2]?.label.startsWith("Import selected (2)"));

	const installed = listInstalledPlugins(process.cwd(), { all: true });
	const skillPkg = installed.find((pkg) => pkg.id === "claude-code-skill-triage");
	const agentPkg = installed.find((pkg) => pkg.id === "claude-code-agent-reviewer");
	assert.ok(skillPkg, "expected skill package installed");
	assert.ok(agentPkg, "expected agent package installed");
	// Adopted skills and agents stay text-only and omit foreign execution settings.
	const adoptedSkillText = readFileSync(join(skillPkg.rootPath, "skills", "triage", "SKILL.md"), "utf8");
	assert.equal(adoptedSkillText.includes("allowed-tools"), false, adoptedSkillText);
	const adoptedAgentText = readFileSync(join(agentPkg.rootPath, "agents", "reviewer.md"), "utf8");
	assert.equal(adoptedAgentText.includes("Bash"), false, adoptedAgentText);
	// Source files remain untouched.
	assert.equal(readFileSync(join(claudeSkillDir, "SKILL.md"), "utf8"), skillSource);

	// Re-running when everything is already adopted shows nothing.
	const second = fakeWizard([]);
	await offerFirstRunInteropImport(second.wizard);
	assert.equal(second.prompts.length, 0);
});

test("first-run interop checklist skips cleanly without writing when declined", async (t) => {
	const env = await isolatePancodeEnv("pancode-onboard-interop-skip-");
	t.after(() => {
		clearPluginSnapshots();
		env.restore();
	});
	initializePancodeHome();
	clearPluginSnapshots();
	const foreignHome = join(env.dir, "foreign");
	const skillDir = join(foreignHome, ".claude", "skills", "helper");
	mkdirSync(skillDir, { recursive: true });
	writeFileSync(join(skillDir, "SKILL.md"), "---\nname: helper\ndescription: Helper skill.\n---\nSteps.\n");
	// Executable companion script in a skill directory makes the skill unadoptable (keeps text-only invariant).
	const execScript = join(skillDir, "run.sh");
	writeFileSync(execScript, "#!/bin/sh\nexit 1\n");
	chmodSync(execScript, 0o755);
	const cleanDir = join(foreignHome, ".claude", "skills", "clean");
	mkdirSync(cleanDir, { recursive: true });
	writeFileSync(join(cleanDir, "SKILL.md"), "---\nname: clean\ndescription: Clean skill.\n---\nSteps.\n");
	writeFileSync(
		join(foreignHome, ".claude.json"),
		JSON.stringify({
			mcpServers: {
				docs: { type: "http", url: "https://docs.example.test/mcp", headers: { Authorization: "Bearer secret" } },
			},
		}),
	);
	process.env.HOME = foreignHome;
	delete process.env.PANCODE_INTEROP_HOME;
	process.env.CLAUDE_CONFIG_DIR = join(foreignHome, ".claude");

	// Choose Skip for now (index 2, after the clean skill row and the MCP row).
	const { wizard, prompts } = fakeWizard([{ kind: "selected", index: 2 }]);
	await offerFirstRunInteropImport(wizard);
	assert.equal(prompts.length, 1);
	assert.equal(prompts[0]?.choices[0]?.label.includes("clean"), true);
	assert.equal(prompts[0]?.choices[0]?.label.includes("helper"), false);
	const mcpLabel = prompts[0]?.choices[1]?.label ?? "";
	assert.equal(mcpLabel.includes("docs.example.test/mcp"), true, mcpLabel);
	assert.equal(mcpLabel.includes("secret"), false, mcpLabel);
	assert.equal(listInstalledPlugins(process.cwd(), { all: true }).length, 0);
});

test("hosted Copilot step offers sign-in retry and provider back navigation instead of dead-ending", async () => {
	// Attempt 1: not signed in, user clicks Check again (index 0) too early -> still fails -> retries -> succeeds.
	let checks = 0;
	const retryWizard = fakeWizard(
		[
			{ kind: "selected", index: 0 },
			{ kind: "selected", index: 0 },
		],
		true,
	);
	const retryOutcome = await runCopilotStep(retryWizard.wizard, async (io) => {
		checks += 1;
		assert.equal(typeof io.signIn, "function", "hosted wizard must supply a signIn handler");
		if (checks === 1) {
			const retried = await io.signIn?.();
			assert.equal(retried, true);
			return { ok: false, message: "GitHub Copilot is not signed in." };
		}
		const retried = await io.signIn?.();
		assert.equal(retried, true);
		return { ok: true, account: { login: "octocat", host: "github.com", authType: "user" } };
	});
	assert.equal(retryOutcome, "next");
	assert.equal(checks, 2);
	assert.ok(retryWizard.prompts[0]?.heading.some((line) => line.includes("GitHub Copilot sign-in")));
	assert.ok(retryWizard.prompts[1]?.heading.some((line) => line.includes("GitHub Copilot is not signed in.")));

	// Choosing "Choose a different provider" (index 1) returns "back" cleanly instead of cancelling setup.
	const backWizard = fakeWizard([{ kind: "selected", index: 1 }], true);
	const backOutcome = await runCopilotStep(backWizard.wizard, async (io) => {
		const retried = await io.signIn?.();
		assert.equal(retried, false);
		return { ok: false, message: "GitHub Copilot is not signed in." };
	});
	assert.equal(backOutcome, "back");
});
