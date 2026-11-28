// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { runPancodeRun } from "../../src/cli/run.js";
import { updateSettings } from "../../src/core/config.js";
import { loadDomains } from "../../src/core/domain-loader.js";
import { configureGuardrails } from "../../src/core/guardrails.js";
import { telemetryHub } from "../../src/core/telemetry/hub.js";
import { telemetryRunDirectory, telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { createAgentsDomainModule } from "../../src/domains/agents/module.js";
import type { ConfigContract } from "../../src/domains/config/index.js";
import { ConfigDomainModule } from "../../src/domains/config/module.js";
import { createContextDomainModule } from "../../src/domains/context/module.js";
import { renderFleetInventory } from "../../src/domains/dispatch/fleet-inventory.js";
import { createDispatchDomainModule } from "../../src/domains/dispatch/module.js";
import type { RunRegistry } from "../../src/domains/dispatch/state.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { createExtensionsDomainModule } from "../../src/domains/extensions/module.js";
import { HubDomainModule } from "../../src/domains/hub/module.js";
import { loadSkills } from "../../src/domains/hub/skills/loader.js";
import { ensurePancodeState } from "../../src/domains/install/index.js";
import { InteropDomainModule } from "../../src/domains/interop/module.js";
import { createMiddlewareDomain } from "../../src/domains/middleware/module.js";
import { readServedPlugins } from "../../src/domains/plugins/index.js";
import { PluginsDomainModule } from "../../src/domains/plugins/module.js";
import { createPromptsDomainModule } from "../../src/domains/prompts/module.js";
import { ProvidersDomainModule } from "../../src/domains/providers/module.js";
import { SafetyDomainModule } from "../../src/domains/safety/module.js";
import { SchedulingDomainModule } from "../../src/domains/scheduling/module.js";
import { SessionDomainModule } from "../../src/domains/session/module.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { TelemetryDomainModule } from "../../src/domains/telemetry/module.js";
import { readTelemetryScopeFiles, verifyTelemetryScope } from "../../src/domains/telemetry/seal.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let scratch: IsolatedPancodeEnv;
let originalCwd: string;
beforeEach(async () => {
	scratch = await isolatePancodeEnv("pancode-retention-settings-");
	originalCwd = process.cwd();
	const cwd = join(scratch.dir, "workspace");
	mkdirSync(cwd);
	process.chdir(cwd);
	ensurePancodeState();
});
afterEach(() => {
	configureGuardrails(undefined);
	process.chdir(originalCwd);
	scratch.restore();
});

function addRun(ledger: RunRegistry, id: string, finished = true): void {
	const run = ledger.create({
		id,
		agentId: "coder",
		executionRole: "builder",
		task: "retention fixture",
		connectionId: "local",
		wireModelId: "fixture",
		runtimeId: "openai",
		runtimeKind: "http",
		sessionId: null,
		cwd: process.cwd(),
	});
	if (finished) ledger.update(run.id, { status: "completed", endedAt: new Date().toISOString(), exitCode: 0 });
}

test("headless CLI retention honors saved settings even when dispatch is rejected", async () => {
	updateSettings((settings) => {
		settings.fleet.history.maxRuns = 2;
	});
	const seed = openRunRegistry({ maxRuns: 10 });
	for (const id of ["first", "second", "third"]) addRun(seed, id);
	await seed.persist();
	strictEqual(await runPancodeRun(["--agent", "missing-fixture", "audit"], { noContextFiles: true }), 2);
	strictEqual(openRunRegistry().list().length, 2);
});

test("an open dispatch ledger follows config updates and effective session overrides", async () => {
	let override: ReturnType<ConfigContract["get"]> | undefined;
	const loaded = await loadDomains([
		ConfigDomainModule,
		createExtensionsDomainModule({ servedPlugins: readServedPlugins }),
		PluginsDomainModule,
		InteropDomainModule,
		HubDomainModule,
		createContextDomainModule({ memoryCount: () => 0, noContextFiles: true }),
		ProvidersDomainModule,
		SafetyDomainModule,
		createAgentsDomainModule({ loadSkills }),
		createPromptsDomainModule({ fleetInventory: renderFleetInventory, noContextFiles: true }),
		createMiddlewareDomain().module,
		SessionDomainModule,
		TelemetryDomainModule,
		SchedulingDomainModule,
		createDispatchDomainModule({ getSettings: () => override }),
	]);
	try {
		const config = loaded.getContract("config");
		const dispatch = loaded.getContract("dispatch");
		ok(config?.update && dispatch);
		const seed = openRunRegistry({ maxRuns: 10 });
		for (const id of ["first", "second", "third"]) addRun(seed, id);
		await seed.persist();
		config.update((settings) => {
			settings.fleet.history.maxRuns = 2;
		}, "settings-ui");
		await dispatch.drain();
		strictEqual(openRunRegistry().list().length, 2);
		override = structuredClone(config.get());
		override.fleet.history.maxRuns = 1;
		await dispatch.drain();
		strictEqual(openRunRegistry().list().length, 1);
	} finally {
		await loaded.stop();
	}
});

test("default ledger limits remain live while explicit limits and live-run protection hold", async () => {
	configureGuardrails({ maxDispatchRuns: 1 });
	const ledger = openRunRegistry();
	addRun(ledger, "first");
	addRun(ledger, "second");
	addRun(ledger, "live", false);
	configureGuardrails({ maxDispatchRuns: 3 });
	await ledger.persist();
	strictEqual(openRunRegistry().list().length, 3);
	const fixed = openRunRegistry({ maxRuns: 3 });
	configureGuardrails({ maxDispatchRuns: 1 });
	await fixed.persist();
	strictEqual(openRunRegistry().list().length, 3, "an explicit numeric limit remains authoritative");
	await ledger.persist();
	deepStrictEqual(
		openRunRegistry()
			.list()
			.map((run) => run.id),
		["live"],
	);
});

test("dispatch ring eviction preserves a sealed run referenced by a retained session", async () => {
	const stateDir = pancodeStateDir();
	const ledger = openRunRegistry({ maxRuns: 1 });
	addRun(ledger, "referenced");
	ledger.update("referenced", { startedAt: "2026-01-01T00:00:00.000Z" });
	await ledger.persist();
	const directory = telemetryRunDirectory(stateDir, "referenced");
	const run = await openCallJournal({
		directory,
		context: { sessionId: "retained", runId: "referenced", agent: { role: "worker", id: "referenced" } },
		writer: { pancodeVersion: "test", piVersion: "test" },
	});
	ok(await run.sealAndClose());
	const context = { sessionId: "retained", agent: { role: "main" as const, id: "retained" } };
	const session = await openCallJournal({
		directory: telemetrySessionDirectory(stateDir, "retained"),
		context,
		writer: { pancodeVersion: "test", piVersion: "test" },
	});
	ok(telemetryHub().emit("run.linked", { runId: "referenced" }, context));
	ok(await session.sealAndClose());
	addRun(ledger, "newer");
	await ledger.persist();
	strictEqual(ledger.get("referenced"), null);
	strictEqual(verifyTelemetryScope(await readTelemetryScopeFiles(directory)).status, "verified");
});
