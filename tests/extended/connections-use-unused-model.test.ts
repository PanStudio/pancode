// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { runConnectionsCommand } from "../../src/cli/connections.js";
import { ConnectionUseRefusal, updateSettings, useConnectionInSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
beforeEach(async () => {
	env = await isolatePancodeEnv("pancode-targets-use-model-");
});
afterEach(() => env.restore());

function settings() {
	const value = structuredClone(DEFAULT_SETTINGS);
	value.connections = [
		{ id: "blade", runtime: "litellm", defaultModel: "dynamo/main" },
		{ id: "cloud", runtime: "openai-codex", defaultModel: "luna" },
	];
	value.chat.connection = "blade";
	value.chat.model = "dynamo/main";
	value.fleet.default = { connection: "blade", model: "dynamo/main", thinkingLevel: "low" };
	return value;
}

it("refuses --model when the fleet flags select fleet alone and name its model", () => {
	const value = settings();
	const before = structuredClone(value);
	throws(
		() =>
			useConnectionInSettings(value, "blade", { model: "dynamo/new", workerConnectionId: "cloud", workerModel: "sol" }),
		ConnectionUseRefusal,
	);
	deepStrictEqual(value, before);
});

it("keeps the scoped call working once --model is moved to --orchestrator-model", () => {
	const value = settings();
	const before = structuredClone(value);
	useConnectionInSettings(value, "blade", {
		orchestratorModel: "dynamo/new",
		workerConnectionId: "cloud",
		workerModel: "sol",
	});
	deepStrictEqual(value.chat, { ...before.chat, model: "dynamo/new" });
	deepStrictEqual(value.fleet.default, { ...before.fleet.default, connection: "cloud", model: "sol" });
});

it("exits 2 from the CLI, names the flag that sets chat, and writes nothing", async () => {
	const written: string[] = [];
	const original = process.stderr.write.bind(process.stderr);
	process.stderr.write = ((chunk: string | Uint8Array) => {
		written.push(String(chunk));
		return true;
	}) as typeof process.stderr.write;
	let code: number;
	try {
		code = await runConnectionsCommand([
			"use",
			"blade",
			"--model",
			"dynamo/new",
			"--fleet-connection",
			"cloud",
			"--fleet-model",
			"sol",
		]);
	} finally {
		process.stderr.write = original;
	}
	strictEqual(code, 2);
	const message = written.join("");
	match(message, /--model 'dynamo\/new' would not be used/u);
	match(message, /--orchestrator-model 'dynamo\/new'/u);
	match(message, /drop the role flags/u);
});

it("lists an agent binding kept only in trusted project-local settings", async () => {
	const workspace = join(env.dir, "workspace");
	mkdirSync(join(workspace, ".pancode"), { recursive: true });
	writeFileSync(
		join(workspace, ".pancode", "settings.local.yaml"),
		"fleet:\n  profiles:\n    local-fast:\n      connection: blade\n      model: dynamo/main\n      thinkingLevel: low\n  agentProfiles:\n    coder: local-fast\n",
	);
	const snapshot = captureProjectSurface(workspace, "settings");
	if (!snapshot.contentHash) throw new Error("missing project settings hash");
	recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
	const written: string[] = [];
	const cwd = process.cwd();
	const original = process.stdout.write.bind(process.stdout);
	let pending: Promise<number>;
	process.chdir(workspace);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		written.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		// The bindings listing writes synchronously, so stdout is restored before the await.
		pending = runConnectionsCommand(["profile", "bindings", "--json"]);
	} finally {
		process.stdout.write = original;
		process.chdir(cwd);
	}
	strictEqual(await pending, 0);
	const rows = JSON.parse(written.join("")) as Array<{ agentId: string; profile: string; source: string }>;
	const coder = rows.find((row) => row.agentId === "coder");
	strictEqual(coder?.profile, "local-fast");
	strictEqual(coder?.source, "project.local");
});

async function stdoutOf(args: string[]): Promise<{ code: number; output: string }> {
	const written: string[] = [];
	const original = process.stdout.write.bind(process.stdout);
	process.stdout.write = ((chunk: string | Uint8Array) => {
		written.push(String(chunk));
		return true;
	}) as typeof process.stdout.write;
	try {
		const code = await runConnectionsCommand(args);
		return { code, output: written.join("") };
	} finally {
		process.stdout.write = original;
	}
}

it("shows the fleet default that targets use --fleet-model sets, with no profiles configured", async () => {
	updateSettings((value) => {
		value.connections = [{ id: "blade", runtime: "litellm", url: "http://127.0.0.1:9", defaultModel: "dynamo/main" }];
	});
	const unset = await stdoutOf(["profile", "list"]);
	strictEqual(unset.code, 0);
	match(unset.output, /^fleet default: not set\. run `pancode connections use <id> --fleet-model <model>`/mu);

	updateSettings((value) => {
		value.fleet.default = { connection: "blade", model: "dynamo/fast", thinkingLevel: "off" };
	});
	const text = await stdoutOf(["profile", "list"]);
	match(text.output, /^fleet default: connection blade \(litellm\), model dynamo\/fast, thinking off, from user$/mu);
	match(text.output, /no fleet profiles configured/u);
	const json = JSON.parse((await stdoutOf(["profile", "list", "--json"])).output) as {
		default: { connection: string; model: string | null; source: string } | null;
		profiles: unknown[];
	};
	deepStrictEqual(
		{ connection: json.default?.connection, model: json.default?.model, source: json.default?.source },
		{ connection: "blade", model: "dynamo/fast", source: "user" },
	);
	deepStrictEqual(json.profiles, []);
});

it("names the Copilot sign-in as the auth of a copilot-sdk target", async () => {
	updateSettings((value) => {
		value.connections = [{ id: "copilot", runtime: "copilot-sdk", defaultModel: "gpt-6-luna" }];
	});
	const columns = process.env.COLUMNS;
	process.env.COLUMNS = "240";
	let listed: { code: number; output: string };
	try {
		listed = await stdoutOf([]);
	} finally {
		if (columns === undefined) delete process.env.COLUMNS;
		else process.env.COLUMNS = columns;
	}
	strictEqual(listed.code, 0);
	const row = listed.output.split("\n").find((line) => line.startsWith("copilot "));
	match(row ?? "", /copilot login/u);
	strictEqual(/\bnone\b/u.test(row ?? ""), false, row);
});
