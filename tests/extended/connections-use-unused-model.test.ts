// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual, throws } from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { runConnectionsCommand } from "../../src/cli/connections.js";
import { ConnectionUseRefusal, updateSettings, useConnectionInSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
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
