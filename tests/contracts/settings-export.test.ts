// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { runConfigExportCommand } from "../../src/cli/config-export.js";
import { type ConfigImportOptions, runConfigImportCommand } from "../../src/cli/config-import.js";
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

function runExport(args: ReadonlyArray<string>, cwd: string) {
	let out = "";
	let err = "";
	const code = runConfigExportCommand(args, {
		cwd,
		stdout: { write: (chunk: string) => (out += chunk) },
		stderr: { write: (chunk: string) => (err += chunk) },
	});
	return { code, out, err };
}

async function runImport(args: ReadonlyArray<string>, options: Omit<ConfigImportOptions, "stdout" | "stderr">) {
	let out = "";
	let err = "";
	const code = await runConfigImportCommand(args, {
		...options,
		stdout: { write: (chunk: string) => (out += chunk) },
		stderr: { write: (chunk: string) => (err += chunk) },
	});
	return { code, out, err };
}

function leaf(obj: Record<string, unknown>, path: string): unknown {
	let cur: unknown = obj;
	for (const part of path.split(".")) {
		if (cur === null || typeof cur !== "object") return undefined;
		cur = (cur as Record<string, unknown>)[part];
	}
	return cur;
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
		funding: { lab: { scheme: "declared", payer: "sponsor" } },
		chat: {
			connection: "gw",
			model: "corp-private-model",
			thinkingLevel: "high",
			modelPicker: { cycleSet: ["gw/corp-private-model"], favorites: ["gw/corp-private-model"], recentLimit: 20 },
			steering: { triage: { enabled: true, connection: "gw", model: "corp-private-model" } },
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
			compaction: { auto: true, threshold: 0.75, model: "gw/mini", systemPrompt: "/home/alice/prompt.md" },
			memory: { enabled: true, connection: "gw", model: "corp-private-model" },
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
		systemOne: { use: "gw", engines: { local: { kind: "llm", connection: "gw" } } },
		safety: {
			sandbox: "required",
			scratchRoots: ["/var/tmp/alice-scratch"],
			sandboxPassEnv: ["CORP_SECRET_TOKEN"],
			egress: {
				main: { mode: "proxied", allow: ["internal.corp.local:443"], presets: ["github"] },
				workers: { mode: "off", allow: ["mirror.internal:8443"], presets: [] },
				upstreamProxy: "http://alice:hunter2@proxy.corp.local:8080",
			},
			homeReads: { main: "listed", workers: "listed", roots: ["/home/alice/repos"], toolchains: ["cargo"] },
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
		interface: { outputDetail: "compact", keybindings: { submit: "enter" } },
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

	const exp = runExport(["--name", "workstation", "--description", "Portable workstation toggles"], env.dir);
	strictEqual(exp.code, 0, exp.err);
	strictEqual(exp.err, "");
	const parsed = parsePortableSettingsExport(exp.out);
	ok(parsed.ok, parsed.ok ? "" : parsed.errors.join("; "));
	strictEqual(parsed.document.name, "workstation");
	strictEqual(parsed.document.description, "Portable workstation toggles");
	ok(parsed.document.pancodeVersion.length > 0);
	strictEqual(hasSecretShapedValue(parsed.document), false);

	const exported = parsed.document.settings;
	strictEqual(leaf(exported, "chat.thinkingLevel"), "high");
	strictEqual(leaf(exported, "fleet.concurrency"), 4);
	strictEqual(leaf(exported, "safety.sandbox"), "required");
	strictEqual(leaf(exported, "interface.outputDetail"), "compact");
	strictEqual(leaf(exported, "safety.review.cadenceToolCalls"), 12);
	deepStrictEqual(leaf(exported, "safety.egress.main.presets"), ["github"]);
	deepStrictEqual(leaf(exported, "safety.homeReads.toolchains"), ["cargo"]);
	strictEqual(leaf(exported, "fleet.worktrees"), undefined);

	const forbidden = [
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
	for (const snippet of forbidden) ok(!exp.out.includes(snippet), `exported YAML leaked: ${snippet}`);

	// Symbolic worktree modes survive export, and --out writes the file atomically.
	updateSettings((settings) => {
		settings.fleet.worktrees.root = "tmpfs";
	});
	const outFile = join(env.dir, "exported.yaml");
	const outRes = runExport(["--name", "tmpfs-export", "--out", outFile, "--json"], env.dir);
	strictEqual(outRes.code, 0, outRes.err);
	const outDoc = JSON.parse(outRes.out) as { version: number; file: string; allowlistCount: number };
	strictEqual(outDoc.version, 1);
	strictEqual(outDoc.file, outFile);
	strictEqual(outDoc.allowlistCount, PORTABLE_SETTING_LEAVES.size);
	const fileParsed = parsePortableSettingsExport(readFileSync(outFile, "utf8"));
	ok(fileParsed.ok);
	strictEqual(leaf(fileParsed.document.settings, "fleet.worktrees.root"), "tmpfs");

	const badMeta = runExport(["--name", "bad", "--description", "key ghp_1234567890abcdefghij1234567890"], env.dir);
	strictEqual(badMeta.code, 2);
	match(badMeta.err, /secret-shaped/u);
});

test("config import rejects every disallowed key, path, secret and schema error without writing", async (t) => {
	const env = await isolatePancodeEnv("pancode-settings-import-reject-");
	t.after(() => env.restore());
	updateSettings((settings) => {
		settings.chat.thinkingLevel = "medium";
	});
	const beforeText = readFileSync(settingsPath(), "utf8");
	const base = (settings: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
		name: "bad",
		description: "ok",
		pancodeVersion: "0.9.4",
		settings,
		...extra,
	});

	const nested = (path: string, value: unknown): Record<string, unknown> =>
		path.split(".").reduceRight<unknown>((acc, key) => ({ [key]: acc }), value) as Record<string, unknown>;
	const disallowed = (path: string, value: unknown, reported = path): [string, Record<string, unknown>, RegExp] => [
		path,
		base(nested(path, value)),
		new RegExp(`disallowed setting key: ${reported.replaceAll(".", "\\.")}`, "u"),
	];

	const cases: ReadonlyArray<[string, Record<string, unknown>, RegExp]> = [
		["top-level schema version", base({}, { version: 2 }), /unknown top-level key: version/u],
		disallowed("version", 2),
		disallowed("connections", [{ id: "gw", runtime: "openai-compat", url: "http://127.0.0.1:4000" }]),
		disallowed("funding", { lab: {} }),
		disallowed("fleet.nodes", [{ id: "n1", host: "10.0.0.1", maxWorkers: 2 }]),
		["worktrees path", base(nested("fleet.worktrees.root", "/mnt/worktrees")), /fleet\.worktrees\.root must be disk/u],
		disallowed("safety.scratchRoots", ["/var/tmp/x"]),
		disallowed("safety.egress.main.allow", ["example.com:443"]),
		disallowed("safety.egress.upstreamProxy", "http://proxy:8080"),
		disallowed("safety.homeReads.roots", ["/home/user/src"]),
		disallowed("safety.yoloAccepted", true),
		disallowed("safety.yoloUnconfinedAccepted", true),
		disallowed("integrations.hub.confirmedRemote", "https://example.com/hub"),
		disallowed("integrations.hub.trustProjectImports", true),
		disallowed("context.semantic.assetIdentity", "sha256:abc"),
		disallowed("context.semantic.inboxes", []),
		disallowed("store.roots", [], "store"),
		[
			"secret description",
			base({ chat: { thinkingLevel: "high" } }, { description: "sk_test_1234567890abcdef" }),
			/secret-shaped/u,
		],
		[
			"secret version",
			base({ chat: { thinkingLevel: "high" } }, { pancodeVersion: "ghp_1234567890abcdefghij1234567890" }),
			/secret-shaped/u,
		],
		["secret leaf", base(nested("chat.replyLanguage", "ghp_1234567890abcdefghij1234567890")), /secret-shaped/u],
		["schema violation", base(nested("context.compaction.threshold", 2.5)), /context\.compaction\.threshold/u],
	];

	for (const [index, [label, doc, expected]] of cases.entries()) {
		const file = join(env.dir, `bad-${index}.yaml`);
		writeFileSync(file, stringifyYaml(doc), "utf8");
		let asked = 0;
		const res = await runImport([file], {
			cwd: env.dir,
			interactive: true,
			ask: async () => {
				asked += 1;
				return "y";
			},
		});
		strictEqual(res.code, 2, `${label}: expected exit 2, got ${res.code}\nstderr=${res.err}`);
		strictEqual(asked, 0, `${label}: rejected import must never prompt`);
		match(res.err, expected, label);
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
	});

	const importFile = join(env.dir, "tweak.yaml");
	writeFileSync(
		importFile,
		stringifyYaml({
			name: "tweak",
			description: "Small portable tweak",
			pancodeVersion: "0.9.4",
			settings: { chat: { thinkingLevel: "high" }, interface: { outputDetail: "compact" } },
		}),
		"utf8",
	);

	// No --yes flag exists (never silent).
	const yesFlag = await runImport([importFile, "--yes"], { cwd: projectDir, interactive: true });
	strictEqual(yesFlag.code, 2);
	match(yesFlag.err, /unknown flag: --yes/u);

	// Unattended in default autonomy: prints unified diff and auto-denies without writing.
	const unattendedDefault = await runImport([importFile], { cwd: projectDir, interactive: false });
	strictEqual(unattendedDefault.code, 2);
	match(
		unattendedDefault.out,
		/--- settings\.yaml[\s\S]*\+\+\+ settings\.yaml[\s\S]*- {2}thinkingLevel: low[\s\S]*\+ {2}thinkingLevel: high/u,
	);
	match(unattendedDefault.err, /attended operator/u);
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Switch to yolo: unattended still auto-denies, attended still prompts.
	updateSettings((settings) => {
		settings.safety.autonomy = "yolo";
	});
	const unattendedYolo = await runImport([importFile, "--json"], { cwd: projectDir, interactive: false });
	strictEqual(unattendedYolo.code, 2);
	strictEqual(JSON.parse(unattendedYolo.out).error.code, "confirmation_required");
	strictEqual(readSettings().chat.thinkingLevel, "low");

	let prompts = 0;
	const reply = (text: string) => async () => {
		prompts += 1;
		return text;
	};
	const declinedYolo = await runImport([importFile], { cwd: projectDir, interactive: true, ask: reply("n") });
	strictEqual(declinedYolo.code, 1);
	strictEqual(prompts, 1);
	match(declinedYolo.err, /declined/u);
	strictEqual(readSettings().chat.thinkingLevel, "low");

	// Approving writes ONLY XDG user settings and preserves excluded keys and project settings.
	const approvedYolo = await runImport([importFile], { cwd: projectDir, interactive: true, ask: reply("yes") });
	strictEqual(approvedYolo.code, 0, approvedYolo.err);
	strictEqual(prompts, 2);
	match(approvedYolo.out, /Applied 2 setting change\(s\)/u);
	const after = readSettings();
	strictEqual(after.chat.thinkingLevel, "high");
	strictEqual(after.interface.outputDetail, "compact");
	strictEqual(after.connections[0]?.id, "gw");
	strictEqual(after.safety.yoloAccepted, true);
	strictEqual(readFileSync(projectSettingsFile, "utf8"), "chat:\n  thinkingLevel: high\n");

	// Re-importing the same file is a no-op and does not prompt.
	const noop = await runImport([importFile], { cwd: projectDir, interactive: false });
	strictEqual(noop.code, 0);
	match(noop.out, /No settings changed/u);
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
		if (preset === "everyday") deepStrictEqual(parsed.document.settings, extractPortableSettings(DEFAULT_SETTINGS));
	}

	const noop = await runImport(["everyday"], { cwd: env.dir, interactive: false });
	strictEqual(noop.code, 0);
	match(noop.out, /No settings changed/u);

	const applyPreset = async (name: string) => {
		const res = await runImport([name], { cwd: env.dir, interactive: true, ask: async () => "y" });
		strictEqual(res.code, 0, res.err);
		return readSettings();
	};

	const minimal = await applyPreset("minimal");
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

	const fleet = await applyPreset("fleet");
	strictEqual(fleet.fleet.worktrees.root, "auto");
	ok(fleet.fleet.adaptiveRouting.roles.length > 0);
	ok(fleet.fleet.adaptiveRouting.postures.length > 0);
	strictEqual(fleet.interface.panes.layout, "workers");
	strictEqual(fleet.interface.panes.notifications, "all");
	strictEqual(fleet.interface.desktopNotifications, true);
	strictEqual(fleet.interface.guiTurnCapacity, 8);
	deepStrictEqual(fleet.safety, DEFAULT_SETTINGS.safety);

	deepStrictEqual(await applyPreset("everyday"), DEFAULT_SETTINGS);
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
	const leaves = (JSON.parse(manifest.stdout) as { leaves: Array<{ path: string[] }> }).leaves.map((l) =>
		l.path.join(" "),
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
