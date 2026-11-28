// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { settingsPath, updateSettings } from "../../src/core/config.js";
import { loadDomains } from "../../src/core/domain-loader.js";
import { readStrictLayeredSettings } from "../../src/core/settings-layers.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import { createAgentsDomainModule } from "../../src/domains/agents/module.js";
import { ConfigDomainModule, createConfigDomainModule } from "../../src/domains/config/module.js";
import { createExtensionsDomainModule } from "../../src/domains/extensions/module.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { ensurePancodeState } from "../../src/domains/install/index.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import { PluginsDomainModule } from "../../src/domains/plugins/module.js";
import { SafetyDomainModule } from "../../src/domains/safety/module.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

test("config validates the actual mutation result before publishing or writing it", async () => {
	const scratch = await isolatePancodeEnv("pancode-config-admission-");
	const originalCwd = process.cwd();
	try {
		const cwd = join(scratch.dir, "workspace");
		mkdirSync(cwd);
		process.chdir(cwd);
		ensurePancodeState();
		const loaded = await loadDomains([
			ConfigDomainModule,
			SafetyDomainModule,
			createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
			PluginsDomainModule,
			createAgentsDomainModule({ loadSkills }),
		]);
		try {
			const config = loaded.getContract("config");
			ok(config?.update);
			const initial = structuredClone(config.get());
			const initialDocument = readFileSync(settingsPath(), "utf8");
			let publications = 0;
			const unsubscribe = config.onChange("nextTurn", () => publications++);
			try {
				const collision = structuredClone(initial);
				collision.integrations.externalAgents.entries = [{ id: "coder", command: "unstarted-fixture", args: [] }];
				for (const mode of ["in-place", "replacement"] as const) {
					throws(() => {
						config.update?.((settings) => {
							if (mode === "replacement") return collision;
							settings.integrations.externalAgents.entries = collision.integrations.externalAgents.entries;
							return undefined;
						}, "settings-ui");
					}, /agent id collision/u);
					deepStrictEqual(config.get(), initial, mode);
					strictEqual(readFileSync(settingsPath(), "utf8"), initialDocument, mode);
					strictEqual(publications, 0, mode);
				}

				// A sibling writer has advanced the document; the domain watcher has
				// not run yet. The mutator must see this value on its only invocation.
				updateSettings((settings) => {
					settings.fleet.history.maxRuns = 37;
				});
				let invocations = 0;
				config.update((settings) => {
					invocations++;
					strictEqual(settings.fleet.history.maxRuns, 37);
					const replacement = structuredClone(settings);
					replacement.integrations.externalAgents.entries = [
						{ id: "valid-fixture", command: "unstarted-fixture", args: [] },
					];
					return replacement;
				}, "settings-ui");
				strictEqual(invocations, 1);
				strictEqual(publications, 1);
				strictEqual(config.get().fleet.history.maxRuns, 37);
				strictEqual(config.get().integrations.externalAgents.entries[0]?.id, "valid-fixture");
			} finally {
				unsubscribe();
			}
		} finally {
			await loaded.stop();
		}
	} finally {
		process.chdir(originalCwd);
		scratch.restore();
	}
});

test("a boot-time hold keeps a watched settings write until the agents namespace can admit it", async () => {
	const scratch = await isolatePancodeEnv("pancode-config-hold-");
	const originalCwd = process.cwd();
	const bus = telemetryHub();
	const failures: unknown[] = [];
	const unsubscribe = bus.subscribe("config.reload_failed", (payload) => {
		failures.push(payload);
	});
	try {
		const cwd = join(scratch.dir, "workspace");
		mkdirSync(cwd);
		process.chdir(cwd);
		ensurePancodeState();
		const startup = readStrictLayeredSettings(cwd).settings;
		// Interactive boot turns the event loop between domain starts. A sibling
		// write that names an external agent after a builtin recipe reaches the
		// watcher before the agents domain exists to refuse it.
		const loaded = await loadDomains(
			[
				createConfigDomainModule(startup, { holdReloads: true }),
				SafetyDomainModule,
				createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
				PluginsDomainModule,
				createAgentsDomainModule({ loadSkills }),
			],
			{
				async beforeEach() {
					if (!existsSync(settingsPath())) return;
					updateSettings((settings) => {
						settings.integrations.externalAgents.entries = [{ id: "coder", command: "unstarted-fixture", args: [] }];
					});
					// Longer than the watcher's debounce, so the fire lands inside the hold.
					await new Promise((settle) => setTimeout(settle, 400));
				},
			},
		);
		try {
			const config = loaded.getContract("config");
			ok(config?.releaseReloads);
			deepStrictEqual(config.get().integrations.externalAgents.entries, [], "a held write is not applied");
			deepStrictEqual(failures, []);
			config.releaseReloads();
			const deadline = Date.now() + 5_000;
			while (failures.length === 0 && Date.now() < deadline) await new Promise((settle) => setTimeout(settle, 20));
			match(JSON.stringify(failures), /agent id collision/u, "released, the write meets the agents namespace");
			deepStrictEqual(config.get().integrations.externalAgents.entries, [], "the refused write never lands");
		} finally {
			await loaded.stop();
		}
	} finally {
		unsubscribe();
		process.chdir(originalCwd);
		scratch.restore();
	}
});
