// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { resetXdgCache } from "../../../../src/core/xdg.js";
import type { RunEnvelope } from "../../../../src/domains/dispatch/types.js";
import type { SessionEntry } from "../../../../src/domains/session/entries.js";

const CLI_HANG_GUARD_MS = 30_000;

let envLock: Promise<void> = Promise.resolve();

/** Serializes in-process scratch env swaps and resets the XDG path cache around each seed call. */
async function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => Promise<T> | T): Promise<T> {
	let release!: () => void;
	const next = new Promise<void>((resolve) => {
		release = resolve;
	});
	const prev = envLock;
	envLock = next;
	await prev;
	const saved: NodeJS.ProcessEnv = { ...process.env };
	try {
		for (const key of Object.keys(process.env)) {
			if (!(key in env)) Reflect.deleteProperty(process.env, key);
		}
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) Reflect.deleteProperty(process.env, key);
			else process.env[key] = value;
		}
		resetXdgCache();
		return await fn();
	} finally {
		for (const key of Object.keys(process.env)) {
			if (!(key in saved)) Reflect.deleteProperty(process.env, key);
		}
		for (const [key, value] of Object.entries(saved)) {
			if (value !== undefined) process.env[key] = value;
		}
		resetXdgCache();
		release();
	}
}

export async function seedHub(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
	await withEnv(env, async () => {
		const [{ initializePancodeHome }, { installExtension }] = await Promise.all([
			import("../../../../src/core/init.js"),
			import("../../../../src/domains/extensions/state.js"),
		]);
		assert.ok(cwd);
		initializePancodeHome();
		const config = process.env.PANCODE_CONFIG_DIR;
		assert.ok(config);
		const prompt = join(config, "prompts");
		mkdirSync(prompt, { recursive: true });
		writeFileSync(
			join(prompt, "fixture-welcome.md"),
			"---\ndescription: Explain a project in plain language.\n---\nDescribe this project for someone learning to build.\n",
		);
		const skill = join(config, "skills", "fixture-skill");
		mkdirSync(skill, { recursive: true });
		writeFileSync(
			join(skill, "SKILL.md"),
			"---\nname: fixture-skill\ndescription: A small hub fixture.\n---\nExplain the next step.\n",
		);
		const source = join(cwd, "extension-source");
		mkdirSync(source, { recursive: true });
		writeFileSync(
			join(source, "pancode-extension.yaml"),
			JSON.stringify({
				id: "fixture-extension",
				name: "Fixture extension",
				version: "1.0.0",
				description: "Read-only discovery fixture.",
				compatibility: { pancode: ">=0.0.0" },
			}),
		);
		// Project copies stay unloaded until the workspace trusts them, so the loadable fixture is a user copy.
		const result = installExtension(source, { cwd, scope: "user" });
		assert.ok(result.extension, JSON.stringify(result.diagnostics));
		mkdirSync(join(cwd, ".pancode"), { recursive: true });
		writeFileSync(
			join(cwd, "package.json"),
			JSON.stringify({
				name: "hub-fixture",
				private: true,
				scripts: { test: `node -e "require('fs').writeFileSync('check-ran','yes')"` },
			}),
		);
	});
}

export async function seedReports(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
	await withEnv(env, async () => {
		const [{ telemetrySessionDirectory }, { pancodeStateDir }, { openCallJournal }, { cwdHash }, { telemetryCall }] =
			await Promise.all([
				import("../../../../src/core/telemetry/paths.js"),
				import("../../../../src/core/xdg.js"),
				import("../../../../src/domains/telemetry/call-journal.js"),
				import("../../../../src/engine/session.js"),
				import("../../../../tests/harness/telemetry-view.js"),
			]);
		const base = { parentTurnId: null, timestamp: new Date(Date.now() - 1000).toISOString() };
		const entries: SessionEntry[] = [
			{
				...base,
				kind: "modelChange",
				turnId: "model",
				connection: "fixture-target",
				provider: "fixture-target",
				modelId: "fixture-model",
			},
			...[1, 2].map((index) => ({
				...base,
				kind: "message" as const,
				role: "assistant" as const,
				turnId: `turn-${index}`,
				payload: { stopReason: "stop" },
			})),
		];
		const sessions = join(cwd, "state/sessions", cwdHash(cwd), "usage-fixture");
		await mkdir(sessions, { recursive: true });
		await writeFile(join(sessions, "current.jsonl"), `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);

		const sessionId = "usage-fixture";
		const journal = await openCallJournal({
			directory: telemetrySessionDirectory(pancodeStateDir(), sessionId),
			context: { sessionId, agent: { role: "main", id: sessionId } },
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		try {
			for (const index of [1, 2]) {
				for (const record of telemetryCall(sessionId, {
					turnId: `turn-${index}`,
					connectionId: "fixture-target",
					at: base.timestamp,
					usage: { input: 7, output: 5, cacheRead: 10, cacheWrite: 0, reasoning: 2 },
					usd: 0.01,
					pricedBy: "catalog",
				})) {
					if (record.k !== "call.started" && record.k !== "call.settled") throw new Error("unexpected fixture event");
					journal.enqueue({
						kind: record.k,
						data: record.data,
						ctx: record.ctx,
						wallMs: Date.parse(record.t),
						mono: record.mono,
					} as Parameters<typeof journal.enqueue>[0]);
				}
			}
		} finally {
			await journal.close();
		}
	});
}

export async function seedEvidence(cwd: string, _env: NodeJS.ProcessEnv, count = 40) {
	const [{ fixtureEnvelope, fixtureReceiptDraft }, { writeSettledRun }] = await Promise.all([
		import("../../../../tests/harness/receipt.js"),
		import("../../../../tests/harness/settled-run.js"),
	]);
	const stateDir = join(cwd, "state");
	await mkdir(stateDir, { recursive: true });
	let existing: unknown[] = [];
	try {
		existing = JSON.parse(await readFile(join(stateDir, "runs.json"), "utf8"));
	} catch {
		/* First seed. */
	}
	const envelopes = Array.from({ length: count }, (_, i) => {
		const at = Date.UTC(2026, 8, 1, 0, i);
		return {
			...fixtureEnvelope(`evidence-${String(i).padStart(3, "0")}`),
			cwd,
			sessionId: null,
			startedAt: new Date(at - 5_000).toISOString(),
			endedAt: new Date(at).toISOString(),
			pipeline: { fromRunId: "earlier-run", position: 2, inputBytes: 12, inputTruncated: false },
		};
	});
	await writeFile(join(stateDir, "runs.json"), JSON.stringify([...existing, ...envelopes]));
	// The second-newest run sealed intact but its observed check failed, so the inventory holds one compromised run.
	const compromisedId = count >= 2 ? `evidence-${String(count - 2).padStart(3, "0")}` : "";
	const failedCheck = { sourceId: "command:npm test", validatorDigest: "0".repeat(64), passed: false };
	await Promise.all(
		envelopes.map((envelope) => {
			const draft = fixtureReceiptDraft(envelope);
			const quality =
				envelope.id === compromisedId ? { ...draft.quality, typedValidations: [failedCheck] } : draft.quality;
			return writeSettledRun(stateDir, { ...draft, quality, pipeline: envelope.pipeline });
		}),
	);
	return { count, runId: "evidence-000" };
}

export async function seedFleet(cwd: string, env: NodeJS.ProcessEnv, count = 150) {
	return withEnv(env, async () => {
		const [
			{ telemetryRunDirectory },
			{ materializePendingGateDecision, stagePendingGateDecision },
			{ writeFleetRun },
			{ openCallJournal },
			{ fixtureReceiptDraft, measuredRunSpend },
			{ writeSettledRun },
		] = await Promise.all([
			import("../../../../src/core/telemetry/paths.js"),
			import("../../../../src/domains/dispatch/gate-decisions.js"),
			import("../../../../src/domains/dispatch/state.js"),
			import("../../../../src/domains/telemetry/call-journal.js"),
			import("../../../../tests/harness/receipt.js"),
			import("../../../../tests/harness/settled-run.js"),
		]);
		const state = process.env.PANCODE_STATE_DIR;
		assert.ok(state);
		mkdirSync(join(state, "fleet-runs"), { recursive: true });
		const stamp = (i: number) => new Date(Date.UTC(2026, 8, 10, 12, Math.floor(i / 2))).toISOString();
		await Promise.all(
			Array.from({ length: count }, (_, i) =>
				writeFleetRun({
					version: 1,
					id: `fleet-${String(i).padStart(3, "0")}`,
					cwd,
					fleet: "Fixture verification",
					planHash: "a".repeat(64),
					planIdentityHash: "a".repeat(64),
					startedAt: stamp(i),
					endedAt: stamp(i + 2),
					resumedFrom: null,
					stepIds: ["review"],
					planSteps: [],
					vars: {},
					steps: [
						{
							stepId: "review",
							result: {
								stepId: "review",
								assignmentId: "fixture-assignment",
								terminalRunId: "member-two",
								runDigest: "b".repeat(64),
								output: "Fixture step passed.",
								succeeded: true,
								integrityValid: true,
							},
						},
					],
				}),
			),
		);
		writeFileSync(join(state, "fleet-runs/corrupt.json"), "{broken");
		writeFileSync(join(state, "fleet-runs/wrong-shape.json"), JSON.stringify({ version: 1, id: "wrong-shape" }));
		const base: RunEnvelope = {
			version: 1,
			id: "member-one",
			agentId: "researcher",
			executionRole: "explorer",
			task: "Review fixture evidence",
			connectionId: "fixture-target",
			wireModelId: "fixture-model",
			runtimeId: "openai-compat",
			runtimeKind: "http",
			startedAt: stamp(1),
			endedAt: stamp(2),
			status: "completed",
			outcome: "succeeded",
			exitCode: 0,
			pid: null,
			heartbeatAt: null,
			sessionId: null,
			ledgerLocator: null,
			cwd,
			...measuredRunSpend({ input: 100, output: 25 }, 0),
			council: { group: "fixture-council", label: "reviewer", round: 1 },
		};
		const rows: RunEnvelope[] = [
			base,
			{
				...base,
				id: "member-two",
				startedAt: stamp(3),
				endedAt: stamp(4),
				council: { group: "fixture-council", label: "reviewer", round: 2 },
			},
			{
				...base,
				id: "council-report",
				agentId: "council-synthesis",
				task: "Council none synthesis",
				startedAt: stamp(5),
				endedAt: stamp(6),
				council: { group: "fixture-council", label: "synthesis", round: 2 },
			},
		];
		writeFileSync(join(state, "runs.json"), JSON.stringify(rows));
		const member = rows[1] as RunEnvelope;
		await writeSettledRun(state, {
			...fixtureReceiptDraft(member),
			agentId: member.agentId,
			executionRole: member.executionRole,
			output: { state: "final", text: "Fixture run output", bytes: 18, truncated: false },
		});
		const context = {
			sessionId: null,
			runId: "fixture-gate",
			agent: { role: "coordinator", id: "fixture-gate" },
		} as const;
		const journal = await openCallJournal({
			directory: telemetryRunDirectory(state, context.runId),
			context,
			writer: { pancodeVersion: "test", piVersion: "test" },
		});
		try {
			const decision = await materializePendingGateDecision(
				stagePendingGateDecision(
					{
						group: "fixture-gate",
						topology: "review",
						cycle: 1,
						outcome: "pass",
						subjects: [{ runId: "member-two", digest: "b".repeat(64) }],
						decider: { runId: "member-one", digest: "c".repeat(64) },
						correlation: {
							agent: false,
							connection: true,
							modelFamily: false,
							runtime: true,
							host: true,
							independent: true,
						},
						createdAt: stamp(7),
					},
					{ stateDir: state, telemetry: context },
				),
			);
			return { count, gateId: decision.artifact.id };
		} finally {
			await journal.close();
		}
	});
}

export async function seedSettings(cwd: string, env: NodeJS.ProcessEnv, connectionId = "fixture-target") {
	return withEnv(env, async () => {
		const [
			{ buildCustomizationGraph },
			{ initializePancodeHome },
			{ SETTING_CONTROLS },
			{ readLayeredSettings },
			{ captureProjectSurface, recordProjectSurfaceTrust },
			{ openAuthStorage },
		] = await Promise.all([
			import("../../../../src/cli/config-inspect.js"),
			import("../../../../src/core/init.js"),
			import("../../../../src/core/settings-controls.js"),
			import("../../../../src/core/settings-layers.js"),
			import("../../../../src/core/workspace-trust.js"),
			import("../../../../src/domains/providers/auth/index.js"),
		]);
		assert.ok(cwd);
		const config = process.env.PANCODE_CONFIG_DIR;
		assert.ok(config);
		initializePancodeHome();
		openAuthStorage().setApiKey("fixture-provider", "fixture-stored-credential-72bda09");
		writeFileSync(
			join(config, "settings.yaml"),
			JSON.stringify({
				version: 2,
				connections: [
					{
						id: connectionId,
						runtime: "openai-compat",
						url: "http://127.0.0.1:9",
						auth: { headers: { "X-Fixture": "fixture-header-secret" } },
					},
				],
				chat: { connection: connectionId, thinkingLevel: "high", model: "fixture-user-model" },
				integrations: {
					externalAgents: {
						entries: [
							{
								id: "fixture-external",
								command: "fixture-private-command",
								args: ["fixture-private-argument"],
								env: { API_KEY: "fixture-configured-environment-913ab" },
							},
						],
					},
				},
			}),
		);
		mkdirSync(join(cwd, ".pancode"), { recursive: true });
		writeFileSync(
			join(cwd, ".pancode/settings.yaml"),
			JSON.stringify({ chat: { model: "fixture-project-model" }, fleet: { concurrency: 2 } }),
		);
		writeFileSync(join(cwd, ".pancode/settings.local.yaml"), JSON.stringify({ chat: { model: "fixture-local-model" } }));
		writeFileSync(
			join(cwd, ".pancode/hooks.yaml"),
			JSON.stringify([
				{
					id: "fixture-hook",
					kind: "command",
					on: "before_tool",
					argv: ["fixture-hook-command", "fixture-hook-argument-private"],
				},
			]),
		);
		writeFileSync(join(cwd, "PANCODE.md"), "# Fixture workspace\n\nKeep fixture work isolated.\n");
		for (const surface of ["settings", "hooks"] as const) {
			const snapshot = captureProjectSurface(cwd, surface);
			assert.ok(snapshot.contentHash);
			recordProjectSurfaceTrust(cwd, surface, snapshot.contentHash);
		}
		const settings = readLayeredSettings(cwd);
		assert.deepEqual(settings.issues, []);
		function keys(value: unknown, prefix = ""): string[] {
			if (value && typeof value === "object" && Object.keys(value).length)
				return Object.entries(value).flatMap(([key, child]) => keys(child, prefix ? `${prefix}.${key}` : key));
			return [prefix];
		}
		const graph = buildCustomizationGraph(cwd);
		return {
			settingsKeys: keys(settings.settings).sort(),
			controlPaths: SETTING_CONTROLS.map((control) => control.path).sort(),
			categories: [...new Set(graph.entries.map((entry) => entry.category))].sort(),
		};
	});
}

/**
 * The CLI both sides of a hub comparison run: the server through `PANCODE_WEB_CLI`, the oracle directly.
 * Uses the built `dist/cli/index.js` when present to avoid tsx startup overhead, falling back to source.
 */
const builtCli = fileURLToPath(new URL("../../../../dist/cli/index.js", import.meta.url));
export const sourceCli = existsSync(builtCli)
	? builtCli
	: fileURLToPath(new URL("../fixtures/source-cli.mjs", import.meta.url));
export const sourceCliEnv = { PANCODE_WEB_CLI: sourceCli } as const;

export async function hubOracle(cwd: string, env: NodeJS.ProcessEnv) {
	const cli = sourceCli;
	const run = async (argv: string[]) =>
		JSON.parse(
			(
				await promisify(execFile)(process.execPath, [cli, ...argv], {
					cwd,
					env,
					timeout: CLI_HANG_GUARD_MS,
					maxBuffer: 8 * 1024 * 1024,
				})
			).stdout,
		);
	const [recipes, packages, agents, extensions, verifiers] = await Promise.all([
		run(["hub", "components", "--json"]),
		run(["hub", "list", "--json"]),
		run(["agents", "--json"]),
		run(["extensions", "list", "--all", "--json"]),
		run(["verifiers", "inspect", "--json"]),
	]);
	return { recipes, packages, agents, extensions, verifiers };
}
