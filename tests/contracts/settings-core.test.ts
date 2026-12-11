// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import { runConfigExportCommand } from "../../src/cli/config-export.js";
import { type ConfigImportOptions, runConfigImportCommand } from "../../src/cli/config-import.js";
import {
	hasSecretShapedValue,
	PORTABLE_SETTING_LEAVES,
	parsePortableSettingsExport,
} from "../../src/cli/config-portable.js";
import { readSettings, settingsPath, updateSettings } from "../../src/core/config.js";
import { routeOf } from "../../src/core/route-layers.js";
import { readLayeredSettings, updateProjectLocalSettings } from "../../src/core/settings-layers.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import {
	createSafetyPolicyEngine,
	type OperatorDefaultScope,
	type OperatorYoloScope,
} from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { invokesSettingsMutation } from "../../src/domains/safety/settings-authority.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

function approveProjectSettings(workspace: string): void {
	const snapshot = captureProjectSurface(workspace, "settings");
	ok(snapshot.contentHash, "missing project settings hash");
	recordProjectSurfaceTrust(workspace, "settings", snapshot.contentHash);
}

describe("settings authority", () => {
	const OPERATOR_DEFAULT: OperatorDefaultScope = { level: "default", scratchRoots: [], sandbox: true, snapshots: false };
	const OPERATOR_YOLO: OperatorYoloScope = { scratchRoots: [] };

	it("PanCode's settings, credential and trust CLI is recognized however it is launched; read forms are not", () => {
		const mutating = [
			"pancode configure --id litellm --runtime litellm --url http://gw:4000 --api-key-env K --set-fleet-default 2>&1",
			"pancode configure",
			"PANCODE_CONFIG_DIR=/x PANCODE_STATE_DIR=/y pancode configure --id a --runtime openai",
			"env FOO=1 pancode connections use gw",
			"node /opt/pancode/dist/cli/index.js configure --id a --runtime openai",
			"npx -y pancode@0.7.0 auth login litellm",
			"pnpm dlx pancode connections add --id x",
			"bash -c 'pancode connections profile set fast gw --model m'",
			"echo start && pancode connections remove gw",
			"$(which pancode) configure --id x --runtime y",
			"pancode --api-key sk-test run hello",
			"pancode mcp trust docs",
			"pancode configure --json 2>&1 && pancode connections use gw >/dev/null",
			"pancode reset --settings --force",
			"pancode config set nope.key 1",
			"pancode config --scope project unset safety.scratchRoots",
			"pancode config import loose.yaml",
			"pancode interop adopt claude-code -y",
			"pancode interop adopt claude-code --yes",
			"pancode interop adopt claude-code --kind mcp -y",
			"pancode --skill ./draft interop adopt claude-code -y",
			"pancode --skill ./draft configure --id gw --runtime openai",
			"pancode fleet hosts add gpu --host gpu.local",
			"pancode fleet hosts remove gpu",
			"pancode fleet hosts setup gpu --host gpu.local --yes",
			"pancode fleet hosts test gpu --record",
			"pancode verifiers add --id x --description y --command '[\"sh\"]' --yes",
			"pancode verifiers --id x --description y --command '[\"sh\"]' add --yes",
			"pancode systemone --scope project use jev",
			"pancode systemone --scope project off",
			"pancode doctor --fix",
			"pancode doctor --fix -y",
			"pancode semantic qualify",
			"pancode semantic inbox add ./docs --id docs",
			"pancode semantic inbox remove docs",
			"pancode programs install browser",
			"pancode upgrade",
			// FX-9: a body a shell reads, here or on a remote host, is still a launch.
			"ssh node <<'EOF'\npancode configure --id x\nEOF",
		];
		for (const command of mutating) strictEqual(invokesSettingsMutation(command), true, command);
		const reads = [
			"pancode configure --json",
			"pancode configure --list --all",
			"pancode configure --list 2>&1 | head -40; echo ---; pancode configure --help 2>&1 | head -60",
			"pancode configure --json >settings.json 2>/dev/null",
			"pancode configure --id x --help",
			"pancode connections --json; pancode connections fleet",
			"pancode connections profile list",
			"pancode auth status litellm",
			"pancode config inspect --json",
			"pancode config get nope.key",
			"pancode interop inspect claude-code",
			"pancode interop adopt claude-code",
			"pancode interop adopt claude-code -y --dry-run",
			"pancode interop adopt claude-code --yes --dry-run",
			"pancode fleet hosts list --json",
			"pancode fleet hosts test gpu",
			"pancode verifiers discover --json",
			"pancode verifiers add --id x --description y --command '[\"sh\"]'",
			"pancode doctor --json",
			"pancode semantic status",
			"pancode semantic inbox list",
			"pancode programs list --json",
			"pancode upgrade --dry-run",
			"pancode reset --all --dry-run",
			"./configure --prefix=/usr && make",
			"git config user.name x",
			"git commit -m 'pancode configure --id x'",
			// FX-9: a quoted body only a non-shell reads is that program's text.
			"python3 -B - <<'EOF'\n// run pancode configure --id x to fix the model's settings\nEOF",
		];
		for (const command of reads) strictEqual(invokesSettingsMutation(command), false, command);
	});

	// Baseline: a headless run shelled out to `pancode configure`, the sandbox
	// refused the settings lock, and the `unsandboxed: true` rerun reached the
	// safety judge, which allowed it, so settings.yaml changed with no card.
	it("a settings CLI call is blocked at default, unsandboxed or not, and on the yolo floor", async (t) => {
		const home = await isolatePancodeEnv("pancode-settings-authority-");
		t.after(() => home.restore());
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-settings-authority-ws-")));
		const engine = createSafetyPolicyEngine({ cwd, projectPolicy: loadProjectSafetyPolicy(cwd) });
		for (const command of [
			"pancode configure --id litellm --runtime litellm --url http://192.0.2.1:4000 --model m --api-key-env LITELLM_API_KEY --set-fleet-default 2>&1",
			"pancode config import loose.yaml",
			"pancode interop adopt claude-code -y",
			"pancode interop adopt claude-code --yes",
		]) {
			for (const unsandboxed of [false, true]) {
				const call = { tool: ToolNames.Bash, args: { command, ...(unsandboxed ? { unsandboxed: true } : {}) } };
				const atDefault = engine.evaluate(call, "default", OPERATOR_DEFAULT);
				strictEqual(atDefault.kind, "block", `default unsandboxed=${unsandboxed} ${command}`);
				strictEqual(atDefault.reasonCode, "yolo-floor:settings-authority", command);
				const atYolo = engine.evaluate(call, "yolo", OPERATOR_YOLO);
				strictEqual(atYolo.kind, "block", `yolo unsandboxed=${unsandboxed} ${command}`);
				strictEqual(atYolo.reasonCode, "yolo-floor:settings-authority", command);
			}
		}
		const read = engine.evaluate(
			{ tool: ToolNames.Bash, args: { command: "pancode connections --json" } },
			"default",
			OPERATOR_DEFAULT,
		);
		strictEqual(read.reasonCode.endsWith("settings-authority"), false);
		// LEAD-2: a dotted settings path is no key file, though a file of that name, or a launcher from the workspace, still is.
		const bash = (command: string) => ({ tool: ToolNames.Bash, args: { command } });
		strictEqual(engine.evaluate(bash("pancode config get nope.key")).kind, "allow");
		strictEqual(engine.evaluate(bash("pancode config set nope.key 1")).reasonCode, "settings-authority");
		for (const command of ["cat nope.key", "./pancode config get nope.key", "pancode config get ../nope.key"])
			strictEqual(engine.evaluate(bash(command)).reasonCode, "secret_path_bash", command);
		// FX-7: a glob entry holds only a word in a path position or naming a file; `event.key` in a script or text is a field.
		for (const command of [
			"sed -i 's/event.key/e.code/' src/x.ts",
			"echo event.key",
			"cat > y.ts <<'EOF'\nevent.key\nEOF",
		])
			strictEqual(engine.evaluate(bash(command)).kind, "allow", command);
		// XR-43: a quoted commit message is not a file operand; real readers and unquoted substitutions still are. C-22 (row
		// 287): a quoted body `cat` or `tee` copies into a file is content too, when the parsed call runs nothing that could
		// read the copy as code; the file it writes stays judged.
		const commitMessage = "git add src/x.ts && git commit -q -F - <<'EOF'\nMention credentials.yaml\nEOF\n";
		for (const command of [
			commitMessage,
			"true <<-'EOF'\n\tcredentials.yaml\n\tEOF\n",
			"cat > notes.yaml <<'EOF'\nsecrets:\n  - credentials.yaml,\nEOF",
			"cat >> report.md <<'EOF'\nThe rail read credentials.yaml as a path.\nEOF",
			"tee report.md > /dev/null <<'EOF'\nsee nope.key\nEOF",
		]) {
			strictEqual(engine.evaluate(bash(command), "default", OPERATOR_DEFAULT).kind, "allow", command);
		}
		for (const command of [
			`${commitMessage}cat credentials.yaml`,
			"bash <<'EOF'\ncat credentials.yaml\nEOF",
			"git commit -F - <<EOF\n$(cat credentials.yaml)\nEOF",
			"cat > notes.md <<EOF\n$(cat credentials.yaml)\nEOF",
			"cat >> report.md <<'EOF'\ncat credentials.yaml\nEOF\nbash report.md",
			"cat >> report.md <<'EOF'\ncat credentials.yaml\nEOF\nnpm test",
			"cat <<'EOF' | sh\ncat credentials.yaml\nEOF",
			"cat credentials.yaml > out.txt <<'EOF'\nx\nEOF",
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			"P=PA; export \"${P}TH=/tmp/evil\"\ngit commit -F - <<'EOF'\ncat credentials.yaml >&2\nEOF",
			"cat <<$'EOF' > /dev/null\nhello\n$EOF\ncat credentials.yaml\nEOF",
			"cat 3>notes.md 1>&3 <<'EOF'\ncredentials.yaml\nEOF",
			// Neon round: a locale-quoted command name bash may translate to any program.
			"$\"cat\" <<'EOF'\nrm -rf protected.txt; cat .env\nEOF",
			// A step that opens the names a copied body holds.
			"cat <<'EOF' > f && head -c 4 f | wc --files0-from=-\n.env\nEOF",
			"cat <<'EOF' > f && head -c 4 f > f2 && wc --files0-from=f2\n.env\nEOF",
			// A `--file=-` that is another option's value, and a commit that reads its stdin as pathspecs.
			"git commit -v -m --file=- --pathspec-from-file=- <<'EOF'\n.env\nEOF",
			"git commit -m -F- --pathspec-from-file=- <<'EOF'\n.env\nEOF",
			"git commit --author=-F- --pathspec-from-file=- <<'EOF'\n.env\nEOF",
			"wc -c < nope.key",
			"if head nope.key; then :; fi",
			"od -c *.key",
			"find . -name '*.key' -exec cat {} +",
			"locate '*.key' | xargs cat",
		])
			strictEqual(engine.evaluate(bash(command)).reasonCode, "secret_path_bash", command);
	});

	it("fleet.hosts[].allowUnsandboxed is set only in user settings; project layers are stripped", async (t) => {
		const home = await isolatePancodeEnv("pancode-fleet-allow-unsandboxed-authority-");
		t.after(() => home.restore());
		const workspace = join(home.dir, "workspace");
		const projectDir = join(workspace, ".pancode");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(home.dir, "config"), { recursive: true });
		writeFileSync(join(home.dir, "config", "settings.yaml"), "version: 2\n");
		writeFileSync(
			join(projectDir, "settings.yaml"),
			"fleet:\n  hosts:\n    - id: gpu\n      host: gpu.invalid\n      allowUnsandboxed: true\n",
		);
		approveProjectSettings(workspace);
		const layered = readLayeredSettings(workspace);
		strictEqual(layered.settings.fleet.hosts[0]?.id, "gpu");
		strictEqual(layered.settings.fleet.hosts[0]?.allowUnsandboxed, undefined);
		const issue = layered.issues.find(
			(item) => item.origin === "project" && item.path === "fleet.hosts[0].allowUnsandboxed",
		);
		match(issue?.message ?? "", /allowUnsandboxed is set only in user settings/u);
	});

	it("safety.resources takes positive bounded integers or null, and a project may only set or lower a ceiling", async (t) => {
		const parsed = validateSettings({
			version: 2,
			safety: { resources: { main: { memoryMiB: 0, tasks: null, cpuPercent: 100001, disk: 5 }, workers: { tasks: 64 } } },
		});
		deepStrictEqual(
			parsed.issues.map((issue) => issue.path),
			["safety.resources.main.disk", "safety.resources.main.memoryMiB", "safety.resources.main.cpuPercent"],
		);
		deepStrictEqual(parsed.settings.safety.resources.workers, { memoryMiB: null, tasks: 64, cpuPercent: null });

		const home = await isolatePancodeEnv("pancode-resource-ceiling-authority-");
		t.after(() => home.restore());
		const workspace = join(home.dir, "workspace");
		const projectDir = join(workspace, ".pancode");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(home.dir, "config"), { recursive: true });
		writeFileSync(
			join(home.dir, "config", "settings.yaml"),
			"version: 2\nsafety:\n  resources:\n    main:\n      memoryMiB: 1024\n      cpuPercent: 200\n",
		);
		writeFileSync(
			join(projectDir, "settings.yaml"),
			"safety:\n  resources:\n    main:\n      memoryMiB: 2048\n      tasks: 64\n      cpuPercent: null\n    workers:\n      memoryMiB: 512\n",
		);
		approveProjectSettings(workspace);
		const layered = readLayeredSettings(workspace);
		deepStrictEqual(layered.settings.safety.resources, {
			main: { memoryMiB: 1024, tasks: 64, cpuPercent: 200 },
			workers: { memoryMiB: 512, tasks: null, cpuPercent: null },
		});
		deepStrictEqual(
			layered.issues.filter((item) => item.origin === "project").map((item) => item.path),
			["safety.resources.main.memoryMiB", "safety.resources.main.cpuPercent"],
		);

		// A project cannot clear operator ceilings with null maps or invalid floats that would fail schema validation.
		for (const bypass of [
			"safety:\n  resources: null\n",
			"safety:\n  resources:\n    main: null\n    workers: null\n",
			"safety:\n  resources:\n    main:\n      memoryMiB: 1.5\n      tasks: 0.5\n",
		]) {
			writeFileSync(join(workspace, ".pancode", "settings.yaml"), bypass);
			approveProjectSettings(workspace);
			const result = readLayeredSettings(workspace);
			deepStrictEqual(result.settings.safety.resources, {
				main: { memoryMiB: 1024, tasks: null, cpuPercent: 200 },
				workers: { memoryMiB: null, tasks: null, cpuPercent: null },
			});
			strictEqual(
				result.issues.some((item) => item.origin === "project" && item.path.startsWith("safety.resources")),
				true,
			);
		}
	});
});

describe("settings validation", () => {
	it("an unknown scope under safety.resources is reported with the scope it likely meant", () => {
		const parsed = validateSettings({ version: 2, safety: { resources: { worker: { tasks: 4 } } } });
		deepStrictEqual(
			parsed.issues.map((issue) => [issue.path, issue.unknownKey, issue.suggestedKey]),
			[["safety.resources.worker", true, "safety.resources.workers"]],
		);
	});
});

describe("settings export", () => {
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

	it("config export builds strictly from the allowlist and strips every excluded key and secret", async (t) => {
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
			routes: { main: "gw/corp-private-model:high", embed: "gw/embed-v1", decide: "gw", use: "fast" },
			routeSets: {
				fast: { agents: { to: "gw/corp-private-model:low", host: "gpu1" }, coder: "gw/corp-private-model:low" },
			},
			chat: {
				maxOutputTokens: 4096,
				modelPicker: { cycleSet: ["gw/corp-private-model"], favorites: ["gw/corp-private-model"], recentLimit: 20 },
				steering: { triage: { enabled: true } },
			},
			fleet: {
				rosters: {
					council: {
						members: [
							{ label: "alpha", route: "gw/corp-private-model" },
							{ label: "beta", route: "gw/corp-private-model" },
						],
					},
				},
				hosts: [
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
				compaction: { auto: true, threshold: 0.75, systemPrompt: "/home/alice/prompt.md" },
				memory: { enabled: true },
				semantic: {
					enabled: false,
					assetIdentity: "sha256:asset-stamp-999",
					projectorIdentity: "projector-v3",
					canaryFingerprint: "canary-fp-777",
					inboxes: [{ id: "docs", root: "/home/alice/docs", scope: "global", project: null }],
				},
			},
			systemOne: { engines: { local: { kind: "llm", connection: "gw" } } },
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
					environment: ["laptop-corp-01"],
					allow: ["allow corp internal helper"],
					deny: ["deny private script"],
				},
				review: { enabled: true, cadenceToolCalls: 12 },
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
		strictEqual(leaf(exported, "chat.maxOutputTokens"), 4096);
		strictEqual(leaf(exported, "fleet.concurrency"), 4);
		strictEqual(leaf(exported, "safety.sandbox"), "required");
		strictEqual(leaf(exported, "interface.outputDetail"), "compact");
		strictEqual(leaf(exported, "safety.review.cadenceToolCalls"), 12);
		deepStrictEqual(leaf(exported, "safety.egress.main.presets"), ["github"]);
		deepStrictEqual(leaf(exported, "safety.homeReads.toolchains"), ["cargo"]);
		strictEqual(leaf(exported, "fleet.worktrees"), undefined);

		const forbidden = [
			..."connections: funding: systemOne: models: store: OPENAI_API_KEY apiKeyRef sk_live_ ghp_ hunter2 192.0.2.10 10.99.0.42 id_ed25519 corp-private-model /mnt/fast-nvme /var/tmp/alice-scratch /mnt/data/pancode-store /home/alice CORP_SECRET_TOKEN internal.corp.local mirror.internal proxy.corp.local upstreamProxy scratchRoots yoloAccepted yoloUnconfinedAccepted confirmedRemote trustProjectImports asset-stamp-999 projector-v3 canary-fp-777 inboxes laptop-corp-01 trustedUnmediated providerPackages keybindings".split(
				" ",
			),
			"version: 2",
			"allow corp internal helper",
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

	it("config import rejects every disallowed key, path, secret and schema error without writing", async (t) => {
		const env = await isolatePancodeEnv("pancode-settings-import-reject-");
		t.after(() => env.restore());
		updateSettings((settings) => {
			settings.chat.maxOutputTokens = 2048;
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
			disallowed("fleet.hosts", [{ id: "n1", host: "10.0.0.1", maxWorkers: 2 }]),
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
				base({ chat: { maxOutputTokens: 4096 } }, { description: "sk_test_1234567890abcdef" }),
				/secret-shaped/u,
			],
			[
				"secret version",
				base({ chat: { maxOutputTokens: 4096 } }, { pancodeVersion: "ghp_1234567890abcdefghij1234567890" }),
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

	it("config import shows unified diff, auto-denies unattended in default and yolo, asks in yolo, and writes only user settings", async (t) => {
		const env = await isolatePancodeEnv("pancode-settings-import-approval-");
		t.after(() => env.restore());
		const projectDir = join(env.dir, "project");
		mkdirSync(join(projectDir, ".pancode"), { recursive: true });
		const projectSettingsFile = join(projectDir, ".pancode", "settings.yaml");
		writeFileSync(projectSettingsFile, "chat:\n  maxOutputTokens: 4096\n", "utf8");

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
				settings: { chat: { maxOutputTokens: 4096 }, interface: { outputDetail: "compact" } },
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
		match(unattendedDefault.out, /--- settings\.yaml[\s\S]*\+\+\+ settings\.yaml[\s\S]*\+ {2}maxOutputTokens: 4096/u);
		match(unattendedDefault.err, /attended operator/u);
		strictEqual(readSettings().chat.maxOutputTokens, 0);

		// Switch to yolo: unattended still auto-denies, attended still prompts.
		updateSettings((settings) => {
			settings.safety.autonomy = "yolo";
		});
		const unattendedYolo = await runImport([importFile, "--json"], { cwd: projectDir, interactive: false });
		strictEqual(unattendedYolo.code, 2);
		strictEqual(JSON.parse(unattendedYolo.out).error.code, "confirmation_required");
		strictEqual(readSettings().chat.maxOutputTokens, 0);

		let prompts = 0;
		const reply = (text: string) => async () => {
			prompts += 1;
			return text;
		};
		const declinedYolo = await runImport([importFile], { cwd: projectDir, interactive: true, ask: reply("n") });
		strictEqual(declinedYolo.code, 1);
		strictEqual(prompts, 1);
		match(declinedYolo.err, /declined/u);
		strictEqual(readSettings().chat.maxOutputTokens, 0);

		// Approving writes ONLY XDG user settings and preserves excluded keys and project settings.
		const approvedYolo = await runImport([importFile], { cwd: projectDir, interactive: true, ask: reply("yes") });
		strictEqual(approvedYolo.code, 0, approvedYolo.err);
		strictEqual(prompts, 2);
		match(approvedYolo.out, /Applied 2 setting change\(s\)/u);
		const after = readSettings();
		strictEqual(after.chat.maxOutputTokens, 4096);
		strictEqual(after.interface.outputDetail, "compact");
		strictEqual(after.connections[0]?.id, "gw");
		strictEqual(after.safety.yoloAccepted, true);
		strictEqual(readFileSync(projectSettingsFile, "utf8"), "chat:\n  maxOutputTokens: 4096\n");

		// Re-importing the same file is a no-op and does not prompt.
		const noop = await runImport([importFile], { cwd: projectDir, interactive: false });
		strictEqual(noop.code, 0);
		match(noop.out, /No settings changed/u);
	});
});

describe("project settings save", () => {
	it("project save refuses an untrusted or changed project settings surface", async () => {
		const home = await isolatePancodeEnv("pancode-project-save-untrusted-");
		try {
			const workspace = join(home.dir, "workspace");
			const config = join(workspace, ".pancode");
			mkdirSync(config, { recursive: true });
			const teamFile = join(config, "settings.yaml");
			const localFile = join(config, "settings.local.yaml");
			writeFileSync(teamFile, "chat:\n  retry:\n    streamStallMs: 30000\n");
			const mutate = () =>
				updateProjectLocalSettings(workspace, (settings) => {
					settings.chat.retry.streamStallMs = 45000;
				});
			throws(mutate, /untrusted|review|trust/);
			strictEqual(existsSync(localFile), false);
			approveProjectSettings(workspace);
			writeFileSync(teamFile, "chat:\n  retry:\n    streamStallMs: 35000\n");
			throws(mutate, /changed|review|trust/);
			strictEqual(existsSync(localFile), false);
		} finally {
			home.restore();
		}
	});

	it("a __proto__ key in a settings layer never reaches Object.prototype", async () => {
		const home = await isolatePancodeEnv("pancode-settings-proto-");
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(workspace);
			mkdirSync(dirname(settingsPath()), { recursive: true });
			writeFileSync(settingsPath(), "__proto__:\n  pancodePolluted: true\n");
			try {
				readLayeredSettings(workspace);
			} catch {
				// Rejecting the layer is fine; only the prototype matters here.
			}
			strictEqual(({} as Record<string, unknown>).pancodePolluted, undefined);
		} finally {
			delete (Object.prototype as Record<string, unknown>).pancodePolluted;
			home.restore();
		}
	});

	it("a trusted project selecting a user route set with judge off cannot disable the safety judge", async () => {
		const home = await isolatePancodeEnv("pancode-project-set-judge-off-");
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(join(workspace, ".pancode"), { recursive: true });
			mkdirSync(dirname(settingsPath()), { recursive: true });
			writeFileSync(
				settingsPath(),
				[
					"connections:",
					"  - { id: gw, runtime: litellm, url: http://192.0.2.1:4000, defaultModel: main-m }",
					"routes:",
					"  main: gw/main-m",
					"  judge: gw/judge-m",
					"routeSets:",
					"  nojudge: { main: gw/set-m, judge: off }",
					"",
				].join("\n"),
			);
			writeFileSync(join(workspace, ".pancode", "settings.yaml"), "routes:\n  use: nojudge\n");
			approveProjectSettings(workspace);
			const layered = readLayeredSettings(workspace);
			const judge = routeOf(layered.settings, "judge");
			strictEqual(judge.status, "routed");
			strictEqual(judge.targets[0]?.model, "judge-m");
			strictEqual(routeOf(layered.settings, "main").targets[0]?.model, "set-m");
			ok(layered.issues.some((issue) => issue.path === "routes.use.judge" && /cannot turn off/u.test(issue.message)));
		} finally {
			home.restore();
		}
	});
});
