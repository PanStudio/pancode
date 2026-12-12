// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { CliConnections, Routing } from "../contracts/connections-cli.js";
import { Meta } from "../contracts/meta.js";
import { Accepted, Operation } from "../contracts/operations.js";
import { Workspace } from "../contracts/sessions.js";
import { ConfigGraph, SettingsReport } from "../contracts/settings.js";
import { Interop, SystemReport } from "../contracts/system.js";
import { projectSettingsRows } from "./harness/adapter.js";
import { harness, json } from "./harness/app.js";
import { seedSettings } from "./harness/hub-fixture.js";

describe("settings, system and connections HTTP", { concurrency: 2 }, () => {
	describe("settings controls HTTP", { concurrency: false }, () => {
		test("a lowered turn limit holds the next turn as soon as the write is acknowledged", {
			timeout: 30000,
		}, async (t) => {
			const h = await harness({}, { scenario: "steer", lanes: true });
			t.after(h.close);
			const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), Workspace);
			assert.equal(h.supervisor.turnCapacity, 4);
			// The 200 waits on the re-read, so it is a request, never a background read that yields to others.
			const call = h.reads.call.bind(h.reads);
			const rereads: boolean[] = [];
			h.reads.call = ((method, params, options) => {
				if (method === "settings.controls") rereads.push(options?.background === true);
				return call(method, params, options);
			}) as typeof h.reads.call;
			const written = await h.request(`/api/settings/controls?workspace=${workspace.id}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
				body: JSON.stringify({ path: "interface.guiTurnCapacity", value: "1" }),
			});
			assert.equal(written.status, 200);
			assert.deepEqual(rereads, [false]);
			const first = await h.supervisor.open(workspace.id);
			const second = await h.supervisor.open(workspace.id);
			const a = h.supervisor.startTurn(first.id, "[hold] First");
			const b = h.supervisor.startTurn(second.id, "[hold] Second");
			assert.equal(h.supervisor.get(first.id).turns.at(-1)?.queued, undefined);
			assert.equal(h.supervisor.get(second.id).turns.at(-1)?.queued, true);
			await h.supervisor.cancel(second.id, b.turnId);
			await h.supervisor.cancel(first.id, a.turnId);
		});
	});

	describe("settings inspection", { concurrency: false }, () => {
		test("settings projection: redacts secret-suffix keys and scrubs credential shapes without hiding counts", () => {
			const rows = new Map(
				projectSettingsRows(
					{
						custom: {
							githubToken: "ghp_secret_value_1",
							clientSecret: "client-secret-2",
							awsSecretKey: "aws-secret-key-3",
							sshPassphrase: "passphrase-value-4",
							maxTokens: 4096,
							apiKeyEnvVar: "OPENAI_API_KEY",
							endpoint: "https://alice:hunter2@proxy.example.com/v1?api_key=leak",
							note: "use https://bob:topsecret@db.internal/app and TOKEN=plainsecretvalue123",
						},
					},
					{},
				).map((row) => [row.key, row]),
			);
			for (const key of ["custom.githubToken", "custom.clientSecret", "custom.awsSecretKey", "custom.sshPassphrase"]) {
				assert.equal(rows.get(key)?.redacted, true, key);
				assert.equal(rows.get(key)?.value, "[redacted]", key);
			}
			assert.equal(rows.get("custom.maxTokens")?.redacted, false);
			assert.equal(rows.get("custom.maxTokens")?.value, 4096);
			assert.equal(rows.get("custom.apiKeyEnvVar")?.redacted, false);
			assert.equal(rows.get("custom.apiKeyEnvVar")?.value, "OPENAI_API_KEY");
			assert.equal(rows.get("custom.endpoint")?.redacted, true);
			assert.equal(rows.get("custom.endpoint")?.value, "https://proxy.example.com/v1");
			assert.equal(rows.get("custom.note")?.redacted, true);
			const note = String(rows.get("custom.note")?.value ?? "");
			assert.doesNotMatch(note, /topsecret|plainsecretvalue123/);
			assert.match(note, /https:\/\/bob:\[redacted\]@db\.internal\/app/);
		});
	});

	describe("system HTTP", { concurrency: false }, () => {
		test("system exposes canonical versions and four roots; doctor cannot repair and parser details cannot leak credentials", async () => {
			const h = await harness({}, { lanes: "reads" });
			try {
				await mkdir(join(h.home.path, "config"), { recursive: true });
				const path = join(h.home.path, "config/settings.yaml"),
					content = "connections: [secret-fixture-setting\n";
				await writeFile(path, content);
				const report = await json(await h.request("/api/system"), SystemReport);
				assert.deepEqual(
					report.paths,
					Object.fromEntries(["config", "data", "state", "cache"].map((role) => [role, join(h.home.path, role)])),
				);
				assert.ok(report.findings.length > 4);
				assert.equal(report.findings.find((row) => row.name === "settings.yaml")?.detailRedacted, true);
				assert.ok(!JSON.stringify(report).includes("secret-fixture-setting"));
				assert.equal(await readFile(path, "utf8"), content);
				assert.equal((await h.request("/api/system?fix=true")).status, 422);
				assert.equal((await h.post("/api/system", { fix: true })).status, 405);
				const meta = await json(await h.request("/api/meta"), Meta);
				assert.equal(meta.node, process.version);
				assert.equal(meta.platform, `${process.platform}-${process.arch}`);
				const manifest = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8"));
				assert.equal(meta.piAi, manifest.dependencies["@earendil-works/pi-ai"]);
				assert.equal(meta.piTui, manifest.dependencies["@earendil-works/pi-tui"]);
			} finally {
				await h.close();
			}
		});
	});

	describe("connections HTTP", { concurrency: false }, () => {
		async function finished(h: Awaited<ReturnType<typeof harness>>, id: string) {
			const deadline = performance.now() + 30_000;
			while (performance.now() < deadline) {
				const op = await json(await h.request(`/api/operations/${id}`), Operation);
				if (op.status !== "queued" && op.status !== "running") return op;
				await setTimeout(30);
			}
			throw new Error("CLI operation did not finish within 30 seconds");
		}

		test("connections HTTP: real CLI use/remove, typed follow-up reads, redaction and offline routing parity", async () => {
			const h = await harness({}, { scenario: "markdown", env: { PANCODE_WEB_FIXTURE_ROUTE: "1" }, lanes: "reads" });
			try {
				await seedSettings(h.home.path, h.home.env);
				const configFile = join(h.home.path, "config/settings.yaml");
				const config = JSON.parse(await readFile(configFile, "utf8"));
				delete config.chat;
				delete config.presets;
				config.routes = { use: "local" };
				config.routeSets = { local: { agents: "fixture-target:high" } };
				await writeFile(configFile, JSON.stringify(config));
				const cwd = join(h.home.path, "isolated-workspace");
				await mkdir(cwd);
				const workspace = await json(await h.post("/api/workspaces", { path: cwd }), Workspace);
				const path = `/api/workspaces/${workspace.id}`;
				const listed = await json(await h.request(`${path}/connections`), CliConnections);
				assert.deepEqual(
					listed.connections.map((connection) => connection.id),
					["fixture", "fixture-target", "field-station"],
				);
				assert.equal(listed.connections[0]?.runtime, "openai-compatible");
				assert.equal(listed.connections[0]?.health, "unknown");
				assert.equal(listed.connections[0]?.url, null);
				assert.equal(listed.connections[0]?.builtIn, true);
				assert.equal(listed.connections.at(-1)?.url, null);
				assert.equal(listed.connections.at(-1)?.builtIn, false);
				assert.equal(listed.connections[0]?.defaultModel, null);
				assert.equal(listed.connections[0]?.contextWindow, null);
				assert.doesNotMatch(JSON.stringify(listed), /fixture-header-secret|must-be-stripped|apiKey/);
				const routing = await json(await h.request(`${path}/routing`), Routing);
				assert.equal(routing.activeSet, "local");
				assert.deepEqual(routing.routeSets, ["local"]);
				assert.equal(routing.hasSessionRoute, false);
				const agentsRow = routing.rows.find((row) => row.role === "coder");
				assert.equal(agentsRow?.target?.connection, "fixture-target");
				assert.equal(agentsRow?.target?.thinkingLevel, "high");
				assert.equal(agentsRow?.originText, "user: agents in set local");
				const cliModels = await h.cli.run({ kind: "routing.models" }, cwd);
				assert.ok(Array.isArray(cliModels));
				assert.equal(routing.models.length, cliModels.length);
				assert.ok(routing.models.every((model) => model.connection === "fixture-target"));
				for (const action of ["use", "remove"] as const) {
					const key = crypto.randomUUID();
					const admitted = await h.post(`${path}/connections/fixture-target/${action}`, {}, key);
					assert.equal(admitted.status, 202);
					const accepted = await json(admitted, Accepted);
					assert.deepEqual(
						await json(await h.post(`${path}/connections/fixture-target/${action}`, {}, key), Accepted),
						accepted,
					);
					const op = await finished(h, accepted.operationId);
					assert.equal(op.status, "succeeded", JSON.stringify(op));
					assert.ok(op.status === "succeeded" && "kind" in op.result && op.result.kind === "connections");
					assert.equal(op.result.exitCode, 0);
					assert.equal(op.cancellable, false);
					// `use` keeps the configured connections; `remove` deletes the one it names from the settings.
					assert.deepEqual(
						op.result.connections,
						action === "use"
							? listed
							: { ...listed, connections: listed.connections.filter((connection) => connection.id !== "fixture-target") },
					);
					const settings = await json(await h.request(`/api/settings?workspace=${workspace.id}`), SettingsReport);
					if (action === "use") assert.deepEqual(op.result.settings, settings);
					const routed = await json(await h.request(`${path}/routing`), Routing);
					const routedAgents = routed.rows.find((row) => row.role === "coder");
					assert.equal(routedAgents?.target?.connection ?? null, action === "use" ? "fixture-target" : null);
				}
				assert.equal((await h.request(`/api/workspaces/unknown/connections`)).status, 404);
				assert.equal((await h.post(`${path}/connections/--help/use`)).status, 422);
			} finally {
				await h.close();
			}
		});

		test("connections HTTP: connections, routing, the interop inventory and the config graph load with no workspace open", async () => {
			const h = await harness({}, { scenario: "markdown", env: { PANCODE_WEB_FIXTURE_ROUTE: "1" }, lanes: "reads" });
			try {
				await seedSettings(h.home.path, h.home.env);
				const listed = await json(await h.request("/api/connections"), CliConnections);
				assert.deepEqual(
					listed.connections.map((connection) => connection.id),
					["fixture", "fixture-target", "field-station"],
				);
				assert.doesNotMatch(JSON.stringify(listed), /fixture-header-secret|must-be-stripped|apiKey/);
				await json(await h.request("/api/routing"), Routing);
				const interop = await json(await h.request("/api/interop"), Interop);
				assert.ok(interop.agents.length > 0);
				const graph = await json(await h.request("/api/config-graph"), ConfigGraph);
				assert.ok(graph.categories.length > 0);
				assert.deepEqual(await h.workspaces.list(), [], "no route opened a workspace to answer");
			} finally {
				await h.close();
			}
		});
	});
});
