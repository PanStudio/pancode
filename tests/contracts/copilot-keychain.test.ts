// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import * as realSdk from "@microsoft/copilot-sdk";
import { copilotSignInFinding } from "../../src/cli/doctor-copilot.js";
import { runPancodeCommand } from "../../src/cli/pancode.js";
import { COPILOT_HEADLESS_LOGIN_FIX, copilotKeychainAllowed } from "../../src/core/copilot-keychain.js";
import { resolvePancodeDirs } from "../../src/core/xdg.js";
import { runDoctorModelChecks } from "../../src/domains/install/doctor/connections.js";
import { CopilotLoginRequiredError, createCopilotClient } from "../../src/engine/copilot/client.js";
import type { CopilotSdkModule } from "../../src/engine/copilot/sdk-module.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
before(async () => {
	env = await isolatePancodeEnv("pancode-copilot-keychain-");
});
after(() => env.restore());

type RuntimeEnv = Record<string, string | undefined>;
const runtimeEnv = (client: unknown): RuntimeEnv => (client as { buildRuntimeEnv(): RuntimeEnv }).buildRuntimeEnv();

// The real pinned SDK, constructed but never started: buildRuntimeEnv is the environment its runtime child gets.
test("the runtime child's environment opens the keychain only when allowed and keeps every other empty-mode setting", () => {
	const closed = runtimeEnv(createCopilotClient(realSdk, false));
	const open = runtimeEnv(createCopilotClient(realSdk, true));
	strictEqual(closed.COPILOT_DISABLE_KEYTAR, "1");
	strictEqual("COPILOT_DISABLE_KEYTAR" in open, false);
	strictEqual(open.COPILOT_RUNTIME_PROCESS_FILE_LOGGING, undefined);
	const { COPILOT_DISABLE_KEYTAR: _, ...rest } = closed;
	deepStrictEqual(open, rest);
});

test("an SDK that moved the keychain switch fails loudly instead of silently keeping the keychain closed", () => {
	const withoutMethod = { CopilotClient: class {} } as unknown as CopilotSdkModule;
	throws(() => createCopilotClient(withoutMethod, true), /no longer has buildRuntimeEnv/);
	const unexpectedEnv = {
		CopilotClient: class {
			buildRuntimeEnv() {
				return {};
			}
		},
	} as unknown as CopilotSdkModule;
	const client = createCopilotClient(unexpectedEnv, true);
	throws(() => runtimeEnv(client), /no longer sets COPILOT_DISABLE_KEYTAR/);
	// Closed needs no override, so an SDK change cannot break headless runs.
	strictEqual(runtimeEnv(createCopilotClient(unexpectedEnv, false)).COPILOT_DISABLE_KEYTAR, undefined);
});

// Module state is process-wide and only ever opens, so the closed surface is checked first.
test("headless `run` keeps the keychain closed even under the interactive marker; ACP opens it", async () => {
	const marker = process.env.PANCODE_INTERACTIVE;
	process.env.PANCODE_INTERACTIVE = "1";
	try {
		const seen: boolean[] = [];
		const boot = async () => {
			seen.push(copilotKeychainAllowed());
			return { exitCode: 0, bootTimeMs: 0 };
		};
		await runPancodeCommand({ headless: { prompt: "fixture" } }, { bootOrchestrator: boot });
		await runPancodeCommand({ acp: {} }, { bootOrchestrator: boot });
		deepStrictEqual(seen, [false, true]);
	} finally {
		if (marker === undefined) delete process.env.PANCODE_INTERACTIVE;
		else process.env.PANCODE_INTERACTIVE = marker;
	}
});

test("a closed keychain's not-signed-in error and doctor's keychain-only row name the exact headless fix", () => {
	const closed = new CopilotLoginRequiredError("Not authenticated", true).message;
	ok(closed.includes(COPILOT_HEADLESS_LOGIN_FIX));
	match(closed, /`pancode run`, fleet workers/);
	strictEqual(new CopilotLoginRequiredError("Not authenticated").message.includes(COPILOT_HEADLESS_LOGIN_FIX), false);
	const row = copilotSignInFinding({ kind: "keychain-only", login: "octo" });
	strictEqual(row.level, "warn");
	ok(row.detail.includes(COPILOT_HEADLESS_LOGIN_FIX));
	strictEqual(copilotSignInFinding({ kind: "signed-in", login: "octo", authType: "gh-cli" }).ok, true);
	match(copilotSignInFinding({ kind: "not-signed-in", keychainChecked: false }).detail, /keychain was not checked/);
	strictEqual(copilotSignInFinding({ kind: "not-signed-in", keychainChecked: true }).ok, false);
	strictEqual(copilotSignInFinding({ kind: "not-signed-in", keychainChecked: true }, false).level, "warn");
});

/** A runtime that is never signed in, the way a keychain-only login looks with the keychain closed. */
const SIGNED_OUT_SDK = `
import { EventEmitter } from "node:events";
export class CopilotClient {
	constructor() {
		this.state = "disconnected";
		const handle = () => Object.assign(new EventEmitter(), { ref() {}, unref() {} });
		this.cliProcess = Object.assign(handle(), { stdin: handle(), stdout: handle(), stderr: handle() });
		this.cliStartTimeout = null;
	}
	async start() { this.state = "connected"; }
	async stop() { this.state = "disconnected"; return []; }
	async forceStop() { this.state = "disconnected"; }
	buildRuntimeEnv() { return { COPILOT_DISABLE_KEYTAR: "1" }; }
	async getAuthStatus() { return { isAuthenticated: false, statusMessage: "Not authenticated" }; }
	async listModels() { return []; }
}
`;

test("a keychain-only login turns the chat target's Copilot connection row into the sign-in row's warning", async () => {
	const sdkDir = join(
		resolvePancodeDirs().data,
		"components",
		"copilot-sdk",
		"2.0.8",
		"node_modules",
		"@microsoft",
		"copilot-sdk",
	);
	mkdirSync(sdkDir, { recursive: true });
	writeFileSync(
		join(sdkDir, "package.json"),
		JSON.stringify({ name: "@microsoft/copilot-sdk", type: "module", exports: "./index.js" }),
	);
	writeFileSync(join(sdkDir, "index.js"), SIGNED_OUT_SDK);
	mkdirSync(join(env.dir, "config"), { recursive: true });
	writeFileSync(
		join(env.dir, "config", "settings.yaml"),
		"version: 2\nconnections:\n  - { id: copilot, runtime: copilot-sdk, defaultModel: some-model }\nchat:\n  connection: copilot\n  model: some-model\n",
	);
	const connection = (rows: Awaited<ReturnType<typeof runDoctorModelChecks>>) =>
		rows.find((row) => row.name === "connection copilot");

	// No keychain login known: the active target's not-signed-in connection stays an error.
	const unknown = connection(await runDoctorModelChecks());
	strictEqual(unknown?.ok, false);
	match(unknown?.detail ?? "", /GitHub Copilot is not signed in/);

	const row = connection(await runDoctorModelChecks({ copilotKeychainLogin: "octo" }));
	strictEqual(row?.ok, true);
	strictEqual(row?.level, "warn");
	const signIn = copilotSignInFinding({ kind: "keychain-only", login: "octo" });
	ok(row?.detail.includes(signIn.detail), "the connection row says what the copilot sign-in row says");
});

// Runs after the signed-out SDK above is installed, so the passive check reaches no real runtime.
test("doctor reports a model the Copilot runtime serves unlisted as info and proposes no repair", async () => {
	writeFileSync(
		join(env.dir, "config", "settings.yaml"),
		"version: 2\nconnections:\n  - { id: copilot, runtime: copilot-sdk, wireModels: [claude-sonnet-5.5] }\nchat:\n  connection: copilot\n  model: gemini-3.8-flash\n",
	);
	let asked = 0;
	const rows = await runDoctorModelChecks({
		fix: true,
		confirm: async () => {
			asked++;
			return true;
		},
	});
	const row = rows.find((entry) => entry.name === "model copilot");
	strictEqual(row?.ok, true);
	strictEqual(row?.level, "info");
	match(row?.detail ?? "", /chat\.model 'gemini-3\.8-flash' not listed.*sends it as typed.*No repair proposed/u);
	strictEqual(asked, 0);
});
