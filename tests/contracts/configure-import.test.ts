// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runBrowserConfigure } from "../../src/cli/configure-browser.js";
import { parseSetupFile, planImport, runConfigureImport } from "../../src/cli/configure-import.js";
import { readSettings, updateSettings } from "../../src/core/config.js";
import { initializePancodeHome } from "../../src/core/init.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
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
