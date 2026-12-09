// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { CampaignResult } from "../../hub/packs/extensions/campaign/runtime/types.ts";
import { sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { installExtension } from "../../src/domains/extensions/state.js";
import { type HeadlessScratch, headlessScratch, runCli } from "../harness/headless-run.js";
import {
	closeServer,
	hasToolExchange,
	type OpenAICompatFixture,
	seedOpenAICompatToolOrchestrator,
	startOpenAICompatFixture,
} from "../harness/openai-compat-fixture.js";
import { scratchPancodeEnvVars } from "../harness/scratch-env.js";

const CAMPAIGN_PACK = fileURLToPath(new URL("../../hub/packs/extensions/campaign", import.meta.url));

const DESK_MANIFEST = {
	id: "desk",
	name: "desk",
	version: "1.0.0",
	description: "A desk with one gate",
	runtime: {
		api: 2,
		entrypoint: "extension.mjs",
		tools: [
			{ name: "gate", description: "Ask the author a gate", actionClass: "execute", inputSchema: { type: "object" } },
		],
		ui: ["interview"],
	},
};
const DESK_SOURCE = `export default (api) => {
	api.tool("gate", () => ({ text: "asking", interview: { id: "gate", title: "Gate", step: { key: "s1", questions: [
		{ id: "choice", label: "Approve the introduction plan?", kind: "single", checkpoint: "plan-introduction",
			options: [{ value: "approve", label: "Approve" }, { value: "keep", label: "Keep" }] } ] } } }));
	api.interview("gate", () => ({ done: true, text: "sealed" }));
};
`;

/** Synchronous env swap for in-process extension install (no await inside, matching initializeScratchHome). */
function withScratchEnv(root: string, fn: () => void): void {
	const homeEnv = scratchPancodeEnvVars(root, { requireHomePrefix: true });
	const previous = new Map(Object.keys(homeEnv).map((key) => [key, process.env[key]]));
	try {
		Object.assign(process.env, homeEnv);
		resetXdgCache();
		fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		resetXdgCache();
	}
}

describe("the campaign pack folds one fixture across a roster", { timeout: 300_000 }, () => {
	let scratch: HeadlessScratch;
	let chat: OpenAICompatFixture;
	let fixture: string;

	before(async () => {
		scratch = headlessScratch("pancode-campaign-");
		// The model asks the desk's gate once, then answers; the answers file approves it.
		chat = await startOpenAICompatFixture("Done.", {
			toolCall: (request) =>
				hasToolExchange(request)
					? null
					: { name: "gateway", arguments: { op: "call", capability: "extension_desk__gate", args: {} } },
		});
		seedOpenAICompatToolOrchestrator(scratch.configDir, chat.url);
		const desk = join(scratch.root, "desk");
		mkdirSync(desk);
		writeFileSync(join(desk, "pancode-extension.json"), JSON.stringify(DESK_MANIFEST));
		writeFileSync(join(desk, "extension.mjs"), DESK_SOURCE);
		withScratchEnv(scratch.root, () => {
			for (const source of [desk, CAMPAIGN_PACK]) {
				const installed = installExtension(source, { cwd: scratch.root, scope: "user" });
				ok(installed.extension?.loadable, JSON.stringify(installed.diagnostics));
			}
		});
		fixture = join(scratch.root, "fixture");
		mkdirSync(join(fixture, ".planning"), { recursive: true });
		writeFileSync(join(fixture, ".planning", "state.json"), '{"phase":"outline"}\n');
		writeFileSync(join(fixture, "README.md"), "# paper\n");
		writeFileSync(join(fixture, ".env"), "FIXTURE_SECRET=hunter2\n");
		writeFileSync(
			join(scratch.root, "roster.yaml"),
			"roster:\n  - connection: mock-chat\n    model: mock-model\n    label: mock\n  - connection: absent-target\n    model: nope\n    thinking: low\n",
		);
		writeFileSync(join(scratch.root, "answers.yaml"), "answers:\n  - id: plan-introduction\n    choice: Approve\n");
	});

	after(async () => {
		await closeServer(chat.server);
		scratch.cleanup();
	});

	it("reports a row per entry with every metric field, a failing entry as failed, and leaves the fixture alone", async () => {
		const out = join(scratch.root, "out");
		const credentialsFile = join(scratch.configDir, "credentials.yaml");
		const readCredentials = () => (existsSync(credentialsFile) ? readFileSync(credentialsFile, "utf8") : null);
		const credentials = readCredentials();
		const result = await runCli(
			[
				"campaign",
				"run",
				"--fixture",
				fixture,
				"--roster",
				join(scratch.root, "roster.yaml"),
				"--answers",
				join(scratch.root, "answers.yaml"),
				"--prompt",
				"say done",
				"--out",
				out,
				"--timeout",
				"120",
				"--json",
			],
			{ env: scratch.env, cwd: scratch.root, timeoutMs: 120_000 },
		);
		strictEqual(result.code, 0, `stdout=${result.stdout}\nstderr=${result.stderr}`);
		const campaign = JSON.parse(result.stdout) as CampaignResult & {
			completion: { state: string };
			verdict: { aggregate: string; entries: Array<{ label: string; status: string }> };
		};
		strictEqual(campaign.entries.length, 2);
		deepStrictEqual([campaign.completion.state, campaign.verdict.aggregate], ["completed", "partial"]);
		deepStrictEqual(
			campaign.verdict.entries.map((entry) => entry.status),
			["completed", "failed"],
		);
		const [mock, broken] = campaign.entries;
		ok(mock && broken);

		strictEqual(mock.label, "mock");
		strictEqual(mock.status, "completed", JSON.stringify(mock));
		strictEqual(mock.exitCode, 0);
		ok(typeof mock.metrics.sessionId === "string", "the completed entry names its session");
		ok(mock.metrics.tokens !== null, "the completed entry carries C2's totals");
		ok(mock.metrics.tokens.calls >= 1);
		deepStrictEqual(mock.metrics.gates, {
			reached: ["plan-introduction"],
			interviews: 1,
			answered: 1,
			unscripted: 0,
			unanswered: 0,
		});
		ok(typeof mock.metrics.tokens.output === "number");
		// The mock model never calls finish: an undeclared claim the host assesses as unknown, on a run that succeeded.
		deepStrictEqual(mock.completion, { claimed: null, assessed: "unknown", facts: [] });
		deepStrictEqual(mock.verification, { outcome: "succeeded", outcomeDetail: null, causes: [], checks: [] });

		strictEqual(broken.label, "absent-target/nope@low");
		strictEqual(broken.status, "failed");
		ok(broken.exitCode !== 0 && broken.exitCode !== null);
		ok(broken.error !== null, "a failed entry says why");

		for (const entry of campaign.entries) {
			deepStrictEqual(Object.keys(entry.metrics).sort(), ["gates", "loopGuardBlocks", "refusals", "sessionId", "tokens"]);
			ok(Array.isArray(entry.metrics.gates.reached));
			strictEqual(typeof entry.metrics.refusals.hookBlocks, "number");
			strictEqual(typeof entry.metrics.refusals.toolRefusals, "number");
			strictEqual(typeof entry.metrics.loopGuardBlocks, "number");
			strictEqual(typeof entry.wallMs, "number");
			const saved = JSON.parse(readFileSync(join(entry.dir, "entry.json"), "utf8")) as CampaignResult["entries"][number];
			deepStrictEqual([saved.label, saved.status, saved.connection], [entry.label, entry.status, entry.connection]);
			ok(existsSync(join(entry.dir, "project", "README.md")), "each entry works in its own fixture copy");
			// Under an OS sandbox the pack reads a secret file as masked, and copies it empty.
			strictEqual(
				readFileSync(join(entry.dir, "project", ".env"), "utf8"),
				sandboxAvailability().available ? "" : "FIXTURE_SECRET=hunter2\n",
			);
			ok(!existsSync(join(entry.dir, "home", "config")), "no copy of the operator's config is kept under --out");
		}
		deepStrictEqual(readdirSync(out).sort(), ["01-mock", "02-absent-target-nope-low"]);
		deepStrictEqual(readdirSync(fixture).sort(), [".env", ".planning", "README.md"]);
		strictEqual(readCredentials(), credentials);
		const operatorSessions = existsSync(join(scratch.stateDir, "sessions"))
			? readdirSync(join(scratch.stateDir, "sessions"), { recursive: true }).filter((name) =>
					String(name).endsWith("meta.json"),
				)
			: [];
		deepStrictEqual(operatorSessions, [], "no entry wrote a session into the operator's state");
	});
});
