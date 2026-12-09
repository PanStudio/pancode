// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { CliConnections, Routing } from "../contracts/connections-cli.js";
import { Meta } from "../contracts/meta.js";
import { Accepted, Operation } from "../contracts/operations.js";
import { Workspace } from "../contracts/sessions.js";
import { ConfigGraph, SettingsReport } from "../contracts/settings.js";
import { SettingsControls, SettingWritten } from "../contracts/settings-controls.js";
import { STRUCTURED_SETTINGS } from "../contracts/structured-settings.js";
import { Interop, InteropDecided, SystemReport } from "../contracts/system.js";
import { projectSettingsRows } from "./harness/adapter.js";
import { harness, json } from "./harness/app.js";
import { seedSettings } from "./harness/hub-fixture.js";

describe("settings, system and connections HTTP", { concurrency: 2 }, () => {
	describe("settings controls HTTP", { concurrency: false }, () => {
		const HIDDEN = [
			"interface.smoothStreaming",
			"interface.mode",
			"interface.frameRate",
			"interface.fullscreenScrollbar",
			"interface.terminalProgress",
			"interface.keybindings",
			"safety.yoloAccepted",
			"safety.yoloUnconfinedAccepted",
		];

		test("settings controls derive from the engine registry, write only the user layer, and refuse what the policy withholds", async () => {
			const h = await harness({}, { lanes: true });
			try {
				const seeded = await seedSettings(h.home.path, h.home.env);
				const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), Workspace);
				const base = `/api/settings/controls?workspace=${workspace.id}`;
				const patch = (body: unknown) =>
					h.request(base, {
						method: "PATCH",
						headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
						body: JSON.stringify(body),
					});
				const report = await json(await h.request(base), SettingsControls);
				const byPath = new Map(report.controls.map((control) => [control.path, control]));

				// The surface is the registry minus the hidden set, with no hand-listed paths.
				assert.deepEqual(
					[...byPath.keys()].sort(),
					seeded.controlPaths.filter((path) => !HIDDEN.includes(path)),
				);
				assert.ok(report.controls.every((control) => control.access === "writable" || control.reason));
				assert.ok(report.controls.every((control) => report.sections.some((section) => section.id === control.section)));
				for (const control of report.controls.filter((candidate) => candidate.kind === "json")) {
					// Only a collection with a guided editor is writable and crosses as content.
					if (Object.hasOwn(STRUCTURED_SETTINGS, control.path)) {
						assert.equal(control.access, "writable", control.path);
						assert.doesNotThrow(() => JSON.parse(control.value), control.path);
						continue;
					}
					assert.equal(control.access, "read-only", control.path);
					// A nullable object such as store.s3 crosses as empty while unset.
					const size = control.optional ? /^(\d+ entr(y|ies))?$/ : /^\d+ entr(y|ies)$/;
					assert.match(control.value, size, "structured content never crosses");
				}
				assert.equal(byPath.get("integrations.hub.confirmedRemote")?.access, "read-only");
				assert.equal(byPath.get("fleet.permissions.mode")?.section, "safety");
				assert.equal(byPath.get("fleet.concurrency")?.timing, "restartRequired");
				assert.equal(byPath.get("safety.review.enabled")?.timing, "hotReload");
				assert.match(byPath.get("safety.review.enabled")?.note ?? "", /ACP runs never fire/);
				assert.deepEqual(byPath.get("chat.connection")?.suggestions, ["fixture-target"]);
				assert.ok(Object.keys(byPath.get("safety.autonomy")?.valueHelp ?? {}).includes("yolo"));

				// Autonomy comes from the operator layer, while project overrides still block user writes to their own controls.
				const autonomy = byPath.get("safety.autonomy");
				assert.equal(autonomy?.source, "built-in");
				assert.equal(autonomy?.access, "writable");
				assert.equal((await patch({ path: "safety.autonomy", value: "yolo" })).status, 200);
				assert.equal(byPath.get("fleet.concurrency")?.source, "project");
				assert.equal(byPath.get("fleet.concurrency")?.access, "read-only");
				assert.equal((await patch({ path: "fleet.concurrency", value: "3" })).status, 409);
				// With no workspace named there is no project layer: the same control is the user's own, and writable.
				const unscoped = (body?: unknown) =>
					h.request("/api/settings/controls", {
						...(body === undefined
							? {}
							: {
									method: "PATCH",
									headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
									body: JSON.stringify(body),
								}),
					});
				const userOnly = (await json(await unscoped(), SettingsControls)).controls.find(
					(control) => control.path === "fleet.concurrency",
				);
				assert.notEqual(userOnly?.source, "project");
				assert.equal(userOnly?.access, "writable");
				assert.equal((await unscoped({ path: "fleet.concurrency", value: "3" })).status, 200);
				assert.match(await readFile(join(h.home.path, "config/settings.yaml"), "utf8"), /concurrency: 3/);

				const thinking = byPath.get("chat.thinkingLevel");
				assert.equal(thinking?.value, "high");
				assert.equal(thinking?.access, "writable");
				assert.equal(thinking?.timing, "nextTurn");
				const written = await json(await patch({ path: "chat.thinkingLevel", value: "low" }), SettingWritten);
				assert.deepEqual(written.changed, [{ path: "chat.thinkingLevel", value: "low" }]);
				assert.equal(written.timing, "nextTurn");
				// The seeded user file is JSON, and the writer keeps the quoting of a key it rewrites in place.
				assert.match(await readFile(join(h.home.path, "config/settings.yaml"), "utf8"), /"thinkingLevel": "low"/);
				const reread = await json(await h.request(base), SettingsControls);
				assert.equal(reread.controls.find((control) => control.path === "chat.thinkingLevel")?.value, "low");

				// Engine validation, not a copy of it.
				const badChoice = await patch({ path: "chat.thinkingLevel", value: "extreme" });
				assert.equal(badChoice.status, 422);
				const badConnection = await patch({ path: "chat.connection", value: "no-such-connection" });
				assert.equal(badConnection.status, 422);
				assert.match(JSON.stringify(await badConnection.json()), /existing connection/);
				assert.equal((await patch({ path: "chat.retry.maxRetries", value: "many" })).status, 422);

				// A connection change clears the model override, and the response says so.
				const connection = await json(
					await patch({ path: "fleet.default.connection", value: "fixture-target" }),
					SettingWritten,
				);
				assert.equal(connection.changed[0]?.path, "fleet.default.connection");
				const model = await json(await patch({ path: "fleet.default.model", value: "fixture-model" }), SettingWritten);
				assert.deepEqual(model.changed, [{ path: "fleet.default.model", value: "fixture-model" }]);
				const cleared = await json(await patch({ path: "fleet.default.connection", value: "" }), SettingWritten);
				assert.deepEqual(cleared.changed.map((row) => row.path).sort(), [
					"fleet.default.connection",
					"fleet.default.model",
				]);

				// The app's own turn limit applies on write, bounded by the engine to 1..16.
				assert.equal(byPath.get("interface.guiTurnCapacity")?.value, "4");
				assert.equal(h.supervisor.turnCapacity, 4);
				assert.equal((await patch({ path: "interface.guiTurnCapacity", value: "1" })).status, 200);
				assert.equal(h.supervisor.turnCapacity, 1);
				assert.equal((await patch({ path: "interface.guiTurnCapacity", value: "17" })).status, 422);
				assert.equal((await patch({ path: "interface.guiTurnCapacity", value: "0" })).status, 422);
				assert.equal(h.supervisor.turnCapacity, 1);

				assert.equal((await patch({ path: "interface.mode", value: "fullscreen" })).status, 404);
				assert.equal((await patch({ path: "connections.0.url", value: "http://x" })).status, 422);
				assert.equal((await patch({ path: "integrations.externalAgents.entries", value: "[]" })).status, 409);
				assert.equal((await patch({ path: "integrations.hub.confirmedRemote", value: "x" })).status, 409);

				const unconfirmed = await patch({ path: "fleet.history.maxRuns", value: "10" });
				assert.equal(unconfirmed.status, 422);
				assert.match(JSON.stringify(await unconfirmed.json()), /event journal/);
				const confirmed = await json(
					await patch({ path: "fleet.history.maxRuns", value: "10", confirmed: true }),
					SettingWritten,
				);
				assert.deepEqual(confirmed.changed, [{ path: "fleet.history.maxRuns", value: "10" }]);

				// The yolo acknowledgements are recorded only by the terminal's one-time card.
				assert.ok(!byPath.has("safety.yoloAccepted"));
				assert.ok(!byPath.has("safety.yoloUnconfinedAccepted"));
				assert.equal((await patch({ path: "safety.yoloAccepted", value: "true" })).status, 404);
				assert.equal(byPath.get("safety.review.cadenceToolCalls")?.timingNote, "Terminal sessions only");
				// Only the unconfined value asks first, with the same refusal the other confirm rows use.
				const confinement = byPath.get("safety.yoloConfinement");
				assert.equal(confinement?.confirmValue, "unconfined");
				assert.match(confinement?.confirm ?? "", /outside the OS sandbox/);
				const unconfined = await patch({ path: "safety.yoloConfinement", value: "unconfined" });
				assert.equal(unconfined.status, 422);
				assert.match(JSON.stringify(await unconfined.json()), /needs confirmation/);
				const accepted = await json(
					await patch({ path: "safety.yoloConfinement", value: "unconfined", confirmed: true }),
					SettingWritten,
				);
				assert.deepEqual(accepted.changed, [{ path: "safety.yoloConfinement", value: "unconfined" }]);
				const contained = await json(await patch({ path: "safety.yoloConfinement", value: "contained" }), SettingWritten);
				assert.deepEqual(contained.changed, [{ path: "safety.yoloConfinement", value: "contained" }]);

				// safety.egress.upstreamProxy credentials are stored in user settings and redacted on every read and write response.
				const savedProxy = await json(
					await patch({ path: "safety.egress.upstreamProxy", value: "http://alice:first-secret@proxy.corp.test:3128" }),
					SettingWritten,
				);
				assert.deepEqual(savedProxy.changed, [
					{ path: "safety.egress.upstreamProxy", value: "http://***@proxy.corp.test:3128" },
				]);
				assert.equal(JSON.stringify(savedProxy).includes("first-secret"), false);
				const rotatedProxy = await json(
					await patch({ path: "safety.egress.upstreamProxy", value: "http://alice:second-secret@proxy.corp.test:3128" }),
					SettingWritten,
				);
				assert.deepEqual(rotatedProxy.changed, [
					{ path: "safety.egress.upstreamProxy", value: "http://***@proxy.corp.test:3128" },
				]);
				assert.equal(JSON.stringify(rotatedProxy).includes("second-secret"), false);
				const rereadProxy = await json(await h.request(base), SettingsControls);
				assert.equal(
					rereadProxy.controls.find((control) => control.path === "safety.egress.upstreamProxy")?.value,
					"http://***@proxy.corp.test:3128",
				);
			} finally {
				await h.close();
			}
		});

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

		test("settings: canonical layer origins, complete leaves, real credential store and environment redaction", async () => {
			const h = await harness({}, { env: { OPENAI_API_KEY: "fixture-process-environment-e3d26" }, lanes: "reads" });
			try {
				const seeded = await seedSettings(h.home.path, h.home.env);
				const configFiles = [
					"config/settings.yaml",
					".pancode/settings.yaml",
					".pancode/settings.local.yaml",
					".pancode/hooks.yaml",
				];
				const originalFiles = await Promise.all(configFiles.map((path) => readFile(join(h.home.path, path), "utf8")));
				const credentialFile = join(h.home.path, "config/credentials.yaml");
				const before = await readFile(credentialFile, "utf8");
				assert.ok(before.includes("fixture-stored-credential-72bda09"));
				const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), Workspace);
				const response = await h.request(`/api/settings?workspace=${workspace.id}`);
				assert.equal(response.status, 200);
				const report = await json(response, SettingsReport);
				const rows = new Map(report.rows.map((row) => [row.key, row]));
				assert.deepEqual(report.issues, []);
				assert.equal(rows.get("chat.thinkingLevel")?.source, "user");
				assert.equal(rows.get("chat.thinkingLevel")?.value, "high");
				assert.equal(rows.get("chat.model")?.source, "project.local");
				assert.equal(rows.get("chat.model")?.value, "fixture-local-model");
				assert.equal(rows.get("fleet.concurrency")?.source, "project");
				assert.equal(rows.get("fleet.concurrency")?.value, 2);
				// Project files cannot set autonomy since 20ffa1dd5, so the operator's own layers decide it.
				assert.equal(rows.get("safety.autonomy")?.source, "built-in");
				assert.equal(rows.get("safety.autonomy")?.value, "default");
				assert.equal(rows.get("interface.smoothStreaming")?.source, "built-in");
				assert.equal(
					rows.get("chat.maxOutputTokens")?.source,
					"built-in",
					"A partial object layer does not set absent default leaves",
				);
				assert.equal(
					rows.get("connections.0.runtime")?.source,
					"user",
					"Array replacement attributes its contained leaves",
				);
				assert.deepEqual(
					report.layers.map((layer) => layer.origin),
					["built-in", "user", "project", "project.local"],
				);
				// Every canonical leaf appears, or belongs to an explicitly redacted parent branch.
				for (const key of seeded.settingsKeys)
					assert.ok(rows.has(key) || report.rows.some((row) => row.redacted && key.startsWith(`${row.key}.`)), key);
				assert.ok(report.rows.some((row) => row.key.endsWith(".env") && row.redacted));
				const graphResponse = await h.request(`/api/workspaces/${workspace.id}/config-graph`);
				assert.equal(graphResponse.status, 200);
				const graph = await json(graphResponse, ConfigGraph);
				assert.deepEqual(graph.categories, seeded.categories);
				assert.ok(graph.entries.some((entry) => entry.category === "hook" && entry.id === "fixture-hook"));
				// With no workspace named, the installation's own directory is read; no project layer is counted there (gui-verify 8).
				assert.ok(graph.entries.some((entry) => entry.scope === "project"));
				const userGraph = await json(await h.request("/api/config-graph"), ConfigGraph);
				assert.ok(userGraph.entries.length > 0);
				assert.deepEqual(
					userGraph.entries.filter((entry) => entry.scope.startsWith("project")).map((entry) => entry.id),
					[],
				);
				assert.deepEqual(userGraph.categories, [...new Set(userGraph.entries.map((entry) => entry.category))].sort());
				for (const secret of [
					"fixture-stored-credential-72bda09",
					"fixture-process-environment-e3d26",
					"fixture-private-command",
					"fixture-private-argument",
					"fixture-configured-environment-913ab",
					"fixture-header-secret",
					"fixture-hook-command",
					"fixture-hook-argument-private",
				])
					assert.ok(!JSON.stringify({ report, graph }).includes(secret), "Sensitive fixture content escaped");
				assert.equal(await readFile(credentialFile, "utf8"), before, "Inspection must not change credentials");
				assert.deepEqual(
					await Promise.all(configFiles.map((path) => readFile(join(h.home.path, path), "utf8"))),
					originalFiles,
					"Inspection must not change configuration or hooks",
				);
				for (const path of [`/api/settings?workspace=${workspace.id}`, `/api/workspaces/${workspace.id}/config-graph`])
					assert.equal((await h.post(path)).status, 405);
			} finally {
				await h.close();
			}
		});

		test("config graph: configured deadline leaves HTTP responsive and later worker reads usable", async () => {
			const h = await harness({ fixtureGraphDelayMs: 250, configGraphDeadlineMs: 150 }, { lanes: "reads" });
			try {
				const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), Workspace);
				const start = performance.now();
				const pending = h.request(`/api/workspaces/${workspace.id}/config-graph`);
				await setTimeout(40);
				assert.equal((await h.request("/api/meta")).status, 200);
				assert.ok(performance.now() - start < 1000, "HTTP should not block on the graph worker");
				const expired = await pending;
				assert.equal(expired.status, 503);
				assert.equal((await expired.json()).code, "unavailable");
				assert.ok(
					performance.now() - start >= 130,
					`The graph owns its configured deadline; observed ${performance.now() - start} ms`,
				);
				assert.equal((await h.request("/api/programs")).status, 200, "A late graph result must not wedge later reads");
			} finally {
				await h.close();
			}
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

		test("interop lists all registered kinds, runs nothing until asked and then probes only version, keeps configuration values private and bounds a stalled probe", async () => {
			const bin = await mkdtemp(join(tmpdir(), "pancode-web-interop-"));
			const executable = join(bin, "codex");
			await writeFile(
				executable,
				'#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex 1.2.3 private-probe-prose"; else exit 9; fi\n',
			);
			await chmod(executable, 0o700);
			// The Codex ACP recipe launches through npx, and an agent whose launcher is not on PATH is not offered.
			await writeFile(join(bin, "npx"), "#!/bin/sh\nexit 9\n", { mode: 0o700 });
			const h = await harness({}, { env: { PATH: bin }, lanes: "reads" });
			try {
				const dir = join(h.home.path, ".codex");
				await mkdir(dir, { recursive: true });
				await writeFile(
					join(dir, "config.toml"),
					'[mcp_servers.fixture]\ncommand="private-command"\n[mcp_servers.fixture.env]\nSECRET="private-key-value"\n',
				);
				const workspace = await h.workspaces.open(h.home.path),
					path = `/api/workspaces/${workspace.id}/interop`;
				// Opening the page runs no foreign executable: the binary is found, and its version is not asked for.
				const opened = await json(await h.request(path), Interop);
				const unprobed = opened.agents.find((row) => row.kind === "codex");
				assert.deepEqual([unprobed?.presence, unprobed?.version, unprobed?.versionSource], ["present", null, null]);
				assert.equal((await h.request(`${path}?probe=everything`)).status, 422);
				const report = await json(await h.request(`${path}?probe=versions`), Interop);
				assert.deepEqual(report.agents.map((row) => row.kind).sort(), [
					"agents",
					"aider",
					"antigravity",
					"claude-code",
					"cline",
					"codex",
					"copilot",
					"cursor",
					"gemini",
					"opencode",
					"pi",
					"windsurf",
				]);
				const codex = report.agents.find((row) => row.kind === "codex");
				assert.equal(codex?.presence, "present");
				assert.deepEqual([codex?.version, codex?.versionSource], ["1.2.3", "probed"]);
				// Installed, speaks ACP, no delegation entry and no standing answer: the terminal review would offer it.
				assert.deepEqual(
					[codex?.wiring, codex?.decision, codex?.decidedAt, codex?.decisionStale],
					["proposed", null, null, false],
				);
				assert.equal(report.agents.find((row) => row.kind === "claude-code")?.wiring, "not-offered");
				assert.equal(report.agents.find((row) => row.kind === "agents")?.wiring, "not-acp");
				assert.ok(codex?.inventory.items.some((item) => item.kind === "mcp" && item.name === "fixture"));
				assert.equal(report.agents.find((row) => row.kind === "claude-code")?.presence, "absent");
				assert.ok(!JSON.stringify(report).includes("private-"));
				await writeFile(executable, "#!/bin/sh\nexec /bin/sleep 30\n");
				const started = Date.now();
				const stalled = await json(await h.request(`${path}?probe=versions`), Interop);
				assert.equal(stalled.agents.find((row) => row.kind === "codex")?.version, null);
				assert.ok(Date.now() - started < 7000, "Version probe must not wait for the process's 30-second sleep");
				assert.equal((await h.post(path, { accept: "codex" })).status, 405);
			} finally {
				await h.close();
				await rm(bin, { recursive: true, force: true });
			}
		});

		test("a proposed agent is accepted or declined through the terminal review's own decision, once", async () => {
			const bin = await mkdtemp(join(tmpdir(), "pancode-web-interop-"));
			const executable = join(bin, "codex");
			await writeFile(executable, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex 1.2.3"; else exit 9; fi\n');
			await chmod(executable, 0o700);
			await writeFile(join(bin, "npx"), "#!/bin/sh\nexit 9\n", { mode: 0o700 });
			try {
				await Promise.all(
					(["accept", "decline"] as const).map(async (decision) => {
						const h = await harness({}, { env: { PATH: bin }, lanes: true });
						try {
							const workspace = await h.workspaces.open(h.home.path);
							const path = `/api/workspaces/${workspace.id}/interop`;
							assert.equal(
								(await json(await h.request(path), Interop)).agents.find((row) => row.kind === "codex")?.wiring,
								"proposed",
							);
							assert.equal((await h.post(`${path}/decisions`, { kind: "codex", decision: "maybe" })).status, 422);
							const decided = await json(
								await h.post(`${path}/decisions`, { kind: "codex", decision }, `interop-${decision}`),
								InteropDecided,
							);
							assert.deepEqual(decided, {
								decided: ["codex"],
								wired: decision === "accept" ? ["codex"] : [],
								diagnostics: [],
							});
							const after = (await json(await h.request(path), Interop)).agents.find((row) => row.kind === "codex");
							assert.deepEqual(
								[after?.wiring, after?.decision],
								decision === "accept" ? ["configured", "accepted"] : ["decided", "declined"],
							);
							const settings = await readFile(join(h.home.path, "config/settings.yaml"), "utf8").catch(() => "");
							assert.equal(/id: codex/.test(settings), decision === "accept");
							// A second answer to an agent that is no longer offered is reported, not applied.
							const again = await json(
								await h.post(`${path}/decisions`, { kind: "codex", decision: "accept" }, `interop-again-${decision}`),
								InteropDecided,
							);
							assert.deepEqual(again, { decided: [], wired: [], diagnostics: ["codex is not a pending proposal"] });
						} finally {
							await h.close();
						}
					}),
				);
			} finally {
				await rm(bin, { recursive: true, force: true });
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
				config.chat = { connection: null, model: null };
				config.presets = { use: "local", local: { workers: "fixture-target:high" } };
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
				assert.equal(routing.preset, "local");
				assert.deepEqual(routing.slots, [
					{ slot: "workers", connection: "fixture-target", runtime: "openai-compat", model: null, thinkingLevel: "high" },
				]);
				assert.equal(routing.default, null);
				assert.deepEqual(
					routing.bindings.find((row) => row.agentId === "coder"),
					{ agentId: "coder", slot: "workers", connection: "fixture-target", model: null, resolved: true },
				);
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
					assert.equal(
						settings.rows.find((row) => row.key === "chat.connection")?.value,
						action === "use" ? "fixture-target" : null,
					);
					assert.equal(
						settings.rows.find((row) => row.key === "fleet.default.connection")?.value,
						action === "use" ? "fixture-target" : null,
					);
					if (action === "use") assert.deepEqual(op.result.settings, settings);
					// The fleet default crosses beside the named profiles, from the same `{ default, profiles }` listing.
					const routed = await json(await h.request(`${path}/routing`), Routing);
					assert.equal(routed.default?.connection ?? null, action === "use" ? "fixture-target" : null);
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

		test("connections HTTP: ACP probe reaps its child and failed administrative CLI exits expose only sanitized problems", async () => {
			await Promise.all(
				(["probe", "fail"] as const).map(async (scenario) => {
					const h = await harness(
						{},
						{
							scenario: "markdown",
							lanes: false,
							env: {
								PANCODE_WEB_FIXTURE_ROUTE: "1",
								PANCODE_WEB_CLI: fileURLToPath(new URL("./fixtures/cli-command-child.mjs", import.meta.url)),
								PANCODE_WEB_COMMAND_SCENARIO: scenario,
							},
						},
					);
					try {
						// The fixture's command log is relative to its canonical workspace.
						await writeFile(join(h.home.path, "record-commands"), "");
						const workspace = await json(await h.post("/api/workspaces", { path: h.home.path }), Workspace);
						const accepted = await json(
							await h.post(`/api/workspaces/${workspace.id}/connections/local/${scenario === "probe" ? "probe" : "remove"}`),
							Accepted,
						);
						if (scenario === "probe") {
							const op = await finished(h, accepted.operationId);
							assert.equal(op.status, "succeeded", JSON.stringify(op));
							assert.ok(op.status === "succeeded" && "kind" in op.result && op.result.kind === "connections");
							assert.equal(op.cancellable, true);
							assert.match(op.result.message, /reachable.*5 ms/);
							const frames = (await readFile(join(h.home.path, "acp.jsonl"), "utf8"))
								.split("\n")
								.filter(Boolean)
								.map((line) => JSON.parse(line));
							assert.ok(frames.some((frame) => frame.method === "_pancode/connections/probe"));
							assert.ok(frames.some((frame) => frame.method === "_pancode/connections/list"));
							assert.ok(!frames.some((frame) => frame.method === "session/new"));
							assert.deepEqual(await h.supervisor.children.rows(), []);
						} else {
							const op = await finished(h, accepted.operationId);
							assert.ok(op.status === "failed");
							assert.equal(op.problem.code, "operation_failed");
							assert.match(op.problem.detail, /exit code 7/);
							assert.ok(!JSON.stringify(op).includes("fixture-private-stderr-content"));
						}
					} finally {
						await h.close();
					}
				}),
			);
		});
	});
});
