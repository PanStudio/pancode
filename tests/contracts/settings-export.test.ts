// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { runConfigExportCommand } from "../../src/cli/config-export.js";
import { runConfigImportCommand } from "../../src/cli/config-import.js";
import {
	BUNDLED_SETTINGS_PRESETS,
	extractPortableSettings,
	hasSecretShapedValue,
	PORTABLE_SETTING_LEAVES,
	parsePortableSettingsExport,
	resolveBundledPresetPath,
} from "../../src/cli/config-portable.js";
import { readSettings, settingsPath, updateSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { runSourceCli } from "../harness/headless-run.js";
import { isolatePancodeEnv, makeScratchHome } from "../harness/scratch-env.js";

function captureStreams() {
	let stdout = "";
	let stderr = "";
	return {
		stdout: { write: (chunk: string) => (stdout += chunk) },
		stderr: { write: (chunk: string) => (stderr += chunk) },
		out: () => stdout,
		err: () => stderr,
	};
}

test("config export builds strictly from the allowlist and strips every excluded key and secret", async (t) => {
	const env = await isolatePancodeEnv("pancode-settings-export-allowlist-");
	t.after(() => env.restore());

	const rawSettings = {
		version: 2,
		connections: [
			{
				id: "gw",
				runtime: "openai-compat",
				url: "http://192.0.2.10:4000/v1",
				defaultModel: "corp-private-model",
				auth: {
					apiKeyEnvVar: "OPENAI_API_KEY",
					apiKeyRef: "cred:gw",
					headers: { Authorization: "Bearer sk_live_fixture-not-a-real-key" },
				},
			},
		],
		funding: {
			lab: { scheme: "declared", payer: "sponsor" },
		},
		chat: {
			connection: "gw",
			model: "corp-private-model",
			thinkingLevel: "high",
			modelPicker: {
				cycleSet: ["gw/corp-private-model"],
				favorites: ["gw/corp-private-model"],
				recentLimit: 20,
			},
			steering: {
				triage: { enabled: true, connection: "gw", model: "corp-private-model" },
			},
		},
		fleet: {
			defaultNode: "gpu1",
			default: { connection: "gw", model: "corp-private-model", thinkingLevel: "medium", node: "gpu1" },
			profiles: { fast: { connection: "gw", model: "corp-private-model", thinkingLevel: "low", node: "gpu1" } },
			rosters: {
				council: {
					members: [
						{ label: "alpha", connection: "gw", model: "corp-private-model" },
						{ label: "beta", connection: "gw", model: "corp-private-model" },
					],
				},
			},
			agentProfiles: { coder: "fast" },
			nodes: [
				{
					id: "gpu1",
					host: "10.99.0.42",
					user: "alice",
					port: 2222,
					identityFile: "/home/alice/.ssh/id_ed25519",
					maxWorkers: 4,
				},
			],
			worktrees: { root: "/mnt/fast-nvme/worktrees" },
			concurrency: 4,
		},
		context: {
			compaction: {
				auto: true,
				threshold: 0.75,
				model: "gw/mini",
				systemPrompt: "/home/alice/prompt.md",
			},
			memory: {
				enabled: true,
				connection: "gw",
				model: "corp-private-model",
			},
			semantic: {
				enabled: false,
				connection: "gw",
				model: "embed-v1",
				assetIdentity: "sha256:asset-stamp-999",
				projectorIdentity: "projector-v3",
				canaryFingerprint: "canary-fp-777",
				inboxes: [{ id: "docs", root: "/home/alice/docs", scope: "global", project: null }],
			},
		},
		systemOne: {
			use: "gw",
			engines: { local: { kind: "llm", connection: "gw" } },
		},
		safety: {
			sandbox: "required",
			scratchRoots: ["/var/tmp/alice-scratch"],
			sandboxPassEnv: ["CORP_SECRET_TOKEN"],
			egress: {
				main: { mode: "proxied", allow: ["internal.corp.local:443"], presets: ["github"] },
				workers: { mode: "off", allow: ["mirror.internal:8443"], presets: [] },
				upstreamProxy: "http://alice:hunter2@proxy.corp.local:8080",
			},
			homeReads: {
				main: "listed",
				workers: "listed",
				roots: ["/home/alice/repos"],
				toolchains: ["cargo"],
			},
			yoloAccepted: true,
			yoloUnconfinedAccepted: true,
			judge: {
				enabled: true,
				connection: "gw",
				model: "corp-private-model",
				environment: ["laptop-corp-01"],
				allow: ["allow corp internal helper"],
				deny: ["deny private script"],
			},
			review: { enabled: true, connection: "gw", cadenceToolCalls: 12 },
		},
		interface: {
			outputDetail: "compact",
			keybindings: { submit: "enter" },
		},
		integrations: {
			providerPackages: ["/home/alice/provider-pkg"],
			hub: {
				catalog: "/home/alice/hub-catalog",
				remote: "https://git.corp.local/hub.git",
				confirmedRemote: "https://git.corp.local/hub.git",
				index: "https://hub.corp.local/",
				sync: true,
				trustProjectImports: true,
			},
			externalAgents: {
				entries: [
					{
						id: "ext1",
						command: "/usr/local/bin/ext-agent",
						args: [],
						cwd: "/home/alice/workspace",
						env: { API_KEY: "ghp_1234567890abcdefghij1234567890" },
						trustedUnmediated: true,
					},
				],
			},
		},
		models: { "corp-private-model": { tier: "frontier" } },
		store: {
			backend: "local",
			roots: [{ name: "primary", path: "/mnt/data/pancode-store", durable: true, purge: null }],
			placement: { byTag: {}, byClass: {} },
		},
	};
	writeFileSync(settingsPath(), stringifyYaml(rawSettings), "utf8");

	const streams = captureStreams();
	const code = runConfigExportCommand(["--name", "workstation", "--description", "Portable workstation toggles"], {
		cwd: env.dir,
		stdout: streams.stdout,
		stderr: streams.stderr,
	});
	strictEqual(code, 0, streams.err());
	strictEqual(streams.err(), "");
	const yamlText = streams.out();

	const parsed = parsePortableSettingsExport(yamlText);
	ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
	strictEqual(parsed.document.name, "workstation");
	strictEqual(parsed.document.description, "Portable workstation toggles");
	ok(parsed.document.pancodeVersion.length > 0);
	strictEqual(hasSecretShapedValue(parsed.document), false);

	// Portable values survived.
	const exportedSettings = parsed.document.settings as Record<string, Record<string, unknown>>;
	strictEqual((exportedSettings.chat as Record<string, unknown>).thinkingLevel, "high");
	strictEqual((exportedSettings.fleet as Record<string, unknown>).concurrency, 4);
	strictEqual((exportedSettings.safety as Record<string, unknown>).sandbox, "required");
	strictEqual((exportedSettings.interface as Record<string, unknown>).outputDetail, "compact");
	strictEqual(
		((exportedSettings.safety as Record<string, Record<string, unknown>>).review as Record<string, unknown>)
			.cadenceToolCalls,
		12,
	);
	deepStrictEqual(
		(
			(exportedSettings.safety as Record<string, Record<string, Record<string, unknown>>>).egress?.main as Record<
				string,
				unknown
			>
		).presets,
		["github"],
	);
	deepStrictEqual((exportedSettings.safety as Record<string, Record<string, unknown>>).homeReads?.toolchains, ["cargo"]);
	// Absolute worktree root path was excluded by construction.
	strictEqual((exportedSettings.fleet as Record<string, unknown>).worktrees, undefined);

	// No excluded key, path, host, evidence stamp, trust grant or secret survives anywhere in the exported YAML.
	const forbiddenSnippets = [
		"connections:",
		"funding:",
		"systemOne:",
		"models:",
		"store:",
		"version: 2",
		"OPENAI_API_KEY",
		"apiKeyRef",
		"sk_live_",
		"ghp_",
		"hunter2",
		"192.0.2.10",
		"10.99.0.42",
		"id_ed25519",
		"corp-private-model",
		"/mnt/fast-nvme",
		"/var/tmp/alice-scratch",
		"/mnt/data/pancode-store",
		"/home/alice",
		"CORP_SECRET_TOKEN",
		"internal.corp.local",
		"mirror.internal",
		"proxy.corp.local",
		"upstreamProxy",
		"scratchRoots",
		"yoloAccepted",
		"yoloUnconfinedAccepted",
		"confirmedRemote",
		"trustProjectImports",
		"asset-stamp-999",
		"projector-v3",
		"canary-fp-777",
		"inboxes",
		"laptop-corp-01",
		"allow corp internal helper",
		"trustedUnmediated",
		"providerPackages",
		"keybindings",
	];
	for (const snippet of forbiddenSnippets) {
		ok(!yamlText.includes(snippet), `exported YAML leaked excluded snippet: ${snippet}`);
	}

	// Symbolic worktree modes survive export, and --out writes the file atomically.
	updateSettings((settings) => {
		settings.fleet.worktrees.root = "tmpfs";
		return settings;
	});
	const outFile = join(env.dir, "exported.yaml");
	const outStreams = captureStreams();
	strictEqual(
		runConfigExportCommand(["--name", "tmpfs-export", "--out", outFile, "--json"], {
			cwd: env.dir,
			stdout: outStreams.stdout,
			stderr: outStreams.stderr,
		}),
		0,
		outStreams.err(),
	);
	const outDoc = JSON.parse(outStreams.out()) as { version: number; file: string; allowlistCount: number };
	strictEqual(outDoc.version, 1);
	strictEqual(outDoc.file, outFile);
	strictEqual(outDoc.allowlistCount, PORTABLE_SETTING_LEAVES.size);
	const fileParsed = parsePortableSettingsExport(readFileSync(outFile, "utf8"));
	ok(fileParsed.ok);
	strictEqual(
		((fileParsed.document.settings.fleet as Record<string, Record<string, unknown>>).worktrees as Record<string, unknown>)
			.root,
		"tmpfs",
	);

	// Secret-shaped metadata on export is refused.
	const badMeta = captureStreams();
	strictEqual(
		runConfigExportCommand(["--name", "bad", "--description", "key ghp_1234567890abcdefghij1234567890"], {
			cwd: env.dir,
			stdout: badMeta.stdout,
			stderr: badMeta.stderr,
		}),
		2,
	);
	match(badMeta.err(), /secret-shaped/u);
});

test("config import rejects every disallowed key, path, secret and schema error without writing", async (t) => {
	const env = await isolatePancodeEnv("pancode-settings-import-reject-");
	t.after(() => env.restore());
	updateSettings((settings) => {
		settings.chat.thinkingLevel = "medium";
		return settings;
	});
	const beforeText = readFileSync(settingsPath(), "utf8");

	const cases: Array<{ label: string; doc: Record<string, unknown>; expected: RegExp }> = [
		{
			label: "top-level schema version",
			doc: { name: "bad", description: "x", pancodeVersion: "0.9.4", version: 2, settings: {} },
			expected: /unknown top-level key: version/u,
		},
		{
			label: "settings.version",
			doc: { name: "bad", description: "x", pancodeVersion: "0.9.4", settings: { version: 2 } },
			expected: /disallowed setting key: version/u,
		},
		{
			label: "connections",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { connections: [{ id: "gw", runtime: "openai-compat", url: "http://127.0.0.1:4000" }] },
			},
			expected: /disallowed setting key: connections/u,
		},
		{
			label: "funding",
			doc: { name: "bad", description: "x", pancodeVersion: "0.9.4", settings: { funding: { lab: {} } } },
			expected: /disallowed setting key: funding/u,
		},
		{
			label: "fleet.nodes",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { fleet: { nodes: [{ id: "n1", host: "10.0.0.1", maxWorkers: 2 }] } },
			},
			expected: /disallowed setting key: fleet\.nodes/u,
		},
		{
			label: "absolute worktree root path",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { fleet: { worktrees: { root: "/mnt/worktrees" } } },
			},
			expected: /fleet\.worktrees\.root must be disk, tmpfs or auto/u,
		},
		{
			label: "safety.scratchRoots",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { safety: { scratchRoots: ["/var/tmp/x"] } },
			},
			expected: /disallowed setting key: safety\.scratchRoots/u,
		},
		{
			label: "safety.egress.main.allow",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { safety: { egress: { main: { allow: ["example.com:443"] } } } },
			},
			expected: /disallowed setting key: safety\.egress\.main\.allow/u,
		},
		{
			label: "safety.egress.upstreamProxy",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { safety: { egress: { upstreamProxy: "http://proxy:8080" } } },
			},
			expected: /disallowed setting key: safety\.egress\.upstreamProxy/u,
		},
		{
			label: "safety.homeReads.roots",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { safety: { homeReads: { roots: ["/home/user/src"] } } },
			},
			expected: /disallowed setting key: safety\.homeReads\.roots/u,
		},
		{
			label: "safety.yoloAccepted",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { safety: { yoloAccepted: true } },
			},
			expected: /disallowed setting key: safety\.yoloAccepted/u,
		},
		{
			label: "safety.yoloUnconfinedAccepted",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { safety: { yoloUnconfinedAccepted: true } },
			},
			expected: /disallowed setting key: safety\.yoloUnconfinedAccepted/u,
		},
		{
			label: "integrations.hub.confirmedRemote",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { integrations: { hub: { confirmedRemote: "https://example.com/hub" } } },
			},
			expected: /disallowed setting key: integrations\.hub\.confirmedRemote/u,
		},
		{
			label: "integrations.hub.trustProjectImports",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { integrations: { hub: { trustProjectImports: true } } },
			},
			expected: /disallowed setting key: integrations\.hub\.trustProjectImports/u,
		},
		{
			label: "context.semantic.assetIdentity",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { context: { semantic: { assetIdentity: "sha256:abc" } } },
			},
			expected: /disallowed setting key: context\.semantic\.assetIdentity/u,
		},
		{
			label: "context.semantic.inboxes",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { context: { semantic: { inboxes: [] } } },
			},
			expected: /disallowed setting key: context\.semantic\.inboxes/u,
		},
		{
			label: "store.roots",
			doc: {
				name: "bad",
				description: "x",
				pancodeVersion: "0.9.4",
				settings: { store: { roots: [] } },
			},
			expected: /disallowed setting key: store/u,
		},
		{
			label: "secret-shaped description",
			doc: {
				name: "bad",
				description: "uses sk_test_1234567890abcdef",
				pancodeVersion: "0.9.4",
				settings: { chat: { thinkingLevel: "high" } },
			},
			expected: /secret-shaped/u,
		},
		{
			label: "secret-shaped pancodeVersion",
			doc: {
				name: "bad",
				description: "ok",
				pancodeVersion: "ghp_1234567890abcdefghij1234567890",
				settings: { chat: { thinkingLevel: "high" } },
			},
			expected: /secret-shaped/u,
		},
		{
			label: "secret-shaped leaf value",
			doc: {
				name: "bad",
				description: "ok",
				pancodeVersion: "0.9.4",
				settings: { chat: { replyLanguage: "ghp_1234567890abcdefghij1234567890" } },
			},
			expected: /secret-shaped/u,
		},
		{
			label: "schema violation",
			doc: {
				name: "bad",
				description: "ok",
				pancodeVersion: "0.9.4",
				settings: { context: { compaction: { threshold: 2.5 } } },
			},
			expected: /context\.compaction\.threshold/u,
		},
	];

	for (const [index, entry] of cases.entries()) {
		const file = join(env.dir, `bad-${index}.yaml`);
		writeFileSync(file, stringifyYaml(entry.doc), "utf8");
		let asked = 0;
		const streams = captureStreams();
		const code = await runConfigImportCommand([file], {
			cwd: env.dir,
			interactive: true,
			ask: async () => {
				asked += 1;
				return "y";
			},
			stdout: streams.stdout,
			stderr: streams.stderr,
		});
		strictEqual(code, 2, `${entry.label}: expected exit 2, got ${code}\nstderr=${streams.err()}`);
		strictEqual(asked, 0, `${entry.label}: rejected import must never prompt`);
		match(streams.err(), entry.expected, entry.label);
	}
	strictEqual(readFileSync(settingsPath(), "utf8"), beforeText);
});

test("config import shows unified diff, auto-denies unattended in default and yolo, asks in yolo, and writes only user settings", async (t) => {
	const env = await isolatePancodeEnv("pancode-settings-import-approval-");
	t.after(() => env.restore());
	const projectDir = join(env.dir, "project");
	mkdirSync(join(projectDir, ".pancode"), { recursive: true });
	const projectSettingsFile = join(projectDir, ".pancode", "settings.yaml");
	writeFileSync(projectSettingsFile, "chat:\n  thinkingLevel: high\n", "utf8");

	updateSettings((settings) => {
		settings.connections = [{ id: "gw", runtime: "openai-compat", url: "http://192.0.2.1:4000/v1" }];
		settings.safety.autonomy = "default";
		settings.safety.yoloAccepted = true;
		return settings;
	});

	const importFile = join(env.dir, "tweak.yaml");
	writeFileSync(
		importFile,
		stringifyYaml({
			name: "tweak",
			description: "Small portable tweak",
			pancodeVersion: "0.9.4",
			settings: {
				chat: { thinkingLevel: "high" },
				interface: { outputDetail: "compact" },
			},
		}),
		"utf8",
	);

	// No --yes flag exists (never silent).
	const yesFlag = captureStreams();
	strictEqual(
		await runConfigImportCommand([importFile, "--yes"], {
			cwd: projectDir,
			interactive: true,
			stdout: yesFlag.stdout,
			stderr: yesFlag.stderr,
		}),
		2,
	);
	match(yesFlag.err(), /unknown flag: --yes/u);

	// Unattended in default autonomy: prints unified diff and auto-denies without writing.
	const unattendedDefault = captureStreams();
	strictEqual(
		await runConfigImportCommand([importFile], {
			cwd: projectDir,
			interactive: false,
			stdout: unattendedDefault.stdout,
			stderr: unattendedDefault.stderr,
		}),
		2,
	);
	match(unattendedDefault.out(), /--- settings\.yaml/u);
	match(unattendedDefault.out(), /\+\+\+ settings\.yaml/u);
	match(unattendedDefault.out(), /- {2}thinkingLevel: low/u);
	match(unattendedDefault.out(), /\+ {2}thinkingLevel: high/u);
	match(unattendedDefault.err(), /attended operator/u);
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Switch user settings to yolo autonomy: unattended MUST STILL auto-deny.
	updateSettings((settings) => {
		settings.safety.autonomy = "yolo";
		return settings;
	});
	const unattendedYolo = captureStreams();
	strictEqual(
		await runConfigImportCommand([importFile, "--json"], {
			cwd: projectDir,
			interactive: false,
			stdout: unattendedYolo.stdout,
			stderr: unattendedYolo.stderr,
		}),
		2,
	);
	strictEqual(JSON.parse(unattendedYolo.out()).error.code, "confirmation_required");
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Attended in yolo autonomy: STILL prompts; declining writes nothing.
	let prompts = 0;
	const declinedYolo = captureStreams();
	strictEqual(
		await runConfigImportCommand([importFile], {
			cwd: projectDir,
			interactive: true,
			ask: async () => {
				prompts += 1;
				return "n";
			},
			stdout: declinedYolo.stdout,
			stderr: declinedYolo.stderr,
		}),
		1,
	);
	strictEqual(prompts, 1);
	match(declinedYolo.err(), /declined/u);
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Attended in yolo autonomy: approving writes ONLY XDG user settings and preserves excluded keys and project settings.
	const approvedYolo = captureStreams();
	strictEqual(
		await runConfigImportCommand([importFile], {
			cwd: projectDir,
			interactive: true,
			ask: async () => {
				prompts += 1;
				return "yes";
			},
			stdout: approvedYolo.stdout,
			stderr: approvedYolo.stderr,
		}),
		0,
		approvedYolo.err(),
	);
	strictEqual(prompts, 2);
	match(approvedYolo.out(), /Applied 2 setting change\(s\)/u);
	const after = readSettings();
	strictEqual(after.chat.thinkingLevel, "high");
	strictEqual(after.interface.outputDetail, "compact");
	strictEqual(after.connections[0]?.id, "gw");
	strictEqual(after.safety.yoloAccepted, true);
	strictEqual(readFileSync(projectSettingsFile, "utf8"), "chat:\n  thinkingLevel: high\n");

	// Re-importing the same file is a no-op and does not prompt.
	const noop = captureStreams();
	strictEqual(
		await runConfigImportCommand([importFile], {
			cwd: projectDir,
			interactive: false,
			stdout: noop.stdout,
			stderr: noop.stderr,
		}),
		0,
	);
	match(noop.out(), /No settings changed/u);
});

test("bundled minimal, everyday and fleet presets validate, match their contracts and import cleanly", async (t) => {
	const env = await isolatePancodeEnv("pancode-settings-presets-");
	t.after(() => env.restore());

	for (const preset of BUNDLED_SETTINGS_PRESETS) {
		const path = resolveBundledPresetPath(preset);
		ok(path !== null, `missing bundled preset ${preset}`);
		const parsed = parsePortableSettingsExport(readFileSync(path, "utf8"));
		ok(parsed.ok, `${preset}: ${parsed.ok ? "" : parsed.errors.join("; ")}`);
		strictEqual(parsed.document.name, preset);
		strictEqual(hasSecretShapedValue(parsed.document), false);
	}

	// everyday equals the shipped defaults on every allowlisted leaf.
	const everydayPath = resolveBundledPresetPath("everyday");
	ok(everydayPath);
	const everydayParsed = parsePortableSettingsExport(readFileSync(everydayPath, "utf8"));
	ok(everydayParsed.ok);
	deepStrictEqual(everydayParsed.document.settings, extractPortableSettings(DEFAULT_SETTINGS));

	// Importing everyday on fresh defaults is a clean no-op.
	const noopStreams = captureStreams();
	strictEqual(
		await runConfigImportCommand(["everyday"], {
			cwd: env.dir,
			interactive: false,
			stdout: noopStreams.stdout,
			stderr: noopStreams.stderr,
		}),
		0,
	);
	match(noopStreams.out(), /No settings changed/u);

	// minimal turns off delegation side-subsystems while keeping safety defaults intact.
	const minimalStreams = captureStreams();
	strictEqual(
		await runConfigImportCommand(["minimal"], {
			cwd: env.dir,
			interactive: true,
			ask: async () => "y",
			stdout: minimalStreams.stdout,
			stderr: minimalStreams.stderr,
		}),
		0,
		minimalStreams.err(),
	);
	const minimal = readSettings();
	deepStrictEqual(minimal.turnControl.hooks, []);
	strictEqual(minimal.context.memory.enabled, false);
	strictEqual(minimal.context.memory.surfaces.delivery, "off");
	strictEqual(minimal.context.memory.surfaces.lessons, "off");
	strictEqual(minimal.chat.steering.triage.enabled, false);
	strictEqual(minimal.interface.panes.layout, "off");
	strictEqual(minimal.interface.panes.notifications, "off");
	strictEqual(minimal.interface.panes.files.enabled, false);
	strictEqual(minimal.context.semantic.enabled, false);
	deepStrictEqual(minimal.safety, DEFAULT_SETTINGS.safety);

	// fleet enables fleet-facing defaults without machine-specific values.
	const fleetStreams = captureStreams();
	strictEqual(
		await runConfigImportCommand(["fleet"], {
			cwd: env.dir,
			interactive: true,
			ask: async () => "y",
			stdout: fleetStreams.stdout,
			stderr: fleetStreams.stderr,
		}),
		0,
		fleetStreams.err(),
	);
	const fleet = readSettings();
	strictEqual(fleet.fleet.worktrees.root, "auto");
	ok(fleet.fleet.adaptiveRouting.roles.length > 0);
	ok(fleet.fleet.adaptiveRouting.postures.length > 0);
	strictEqual(fleet.interface.panes.layout, "workers");
	strictEqual(fleet.interface.panes.notifications, "all");
	strictEqual(fleet.interface.desktopNotifications, true);
	strictEqual(fleet.interface.guiTurnCapacity, 8);
	deepStrictEqual(fleet.safety, DEFAULT_SETTINGS.safety);

	// Importing everyday reverts back to shipped defaults.
	const revertStreams = captureStreams();
	strictEqual(
		await runConfigImportCommand(["everyday"], {
			cwd: env.dir,
			interactive: true,
			ask: async () => "y",
			stdout: revertStreams.stdout,
			stderr: revertStreams.stderr,
		}),
		0,
		revertStreams.err(),
	);
	deepStrictEqual(readSettings(), DEFAULT_SETTINGS);
});

test("config export and config import answer --help, route through config CLI, and appear in help --json", async (t) => {
	const home = makeScratchHome("pancode-config-io-help-");
	t.after(() => home.cleanup());
	const cli = (args: ReadonlyArray<string>) =>
		runSourceCli(args, { cwd: home.dir, env: { ...process.env, ...home.env, NO_COLOR: "1" } });

	const [expHelp, impHelp, manifest, exported, unattendedImport] = await Promise.all([
		cli(["config", "export", "--help"]),
		cli(["config", "import", "--help"]),
		cli(["help", "--json"]),
		cli(["config", "export", "--name", "cli-smoke"]),
		cli(["config", "import", "minimal"]),
	]);
	strictEqual(expHelp.code, 0, expHelp.stderr);
	match(expHelp.stdout, /^pancode config export /u);
	strictEqual(impHelp.code, 0, impHelp.stderr);
	match(impHelp.stdout, /^pancode config import /u);
	strictEqual(manifest.code, 0, manifest.stderr);
	const leaves = (JSON.parse(manifest.stdout) as { leaves: Array<{ path: string[] }> }).leaves.map((leaf) =>
		leaf.path.join(" "),
	);
	ok(leaves.includes("config export"), "help --json includes config export");
	ok(leaves.includes("config import"), "help --json includes config import");
	strictEqual(exported.code, 0, exported.stderr);
	const parsedExport = parsePortableSettingsExport(exported.stdout);
	ok(parsedExport.ok, parsedExport.ok ? "" : parsedExport.errors.join("; "));
	strictEqual(parsedExport.document.name, "cli-smoke");
	strictEqual(unattendedImport.code, 2, unattendedImport.stderr);
	match(unattendedImport.stdout, /--- settings\.yaml/u);
	match(unattendedImport.stderr, /attended operator/u);
});
