// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert, { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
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
import { saveControl } from "../../src/cli/configure-controls.js";
import { type PancodeSettings, readSettings, settingsPath, updateSettings } from "../../src/core/config.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { installDiagnosticSink } from "../../src/core/diagnostics.js";
import { mainRoute, routeOf, setRoute } from "../../src/core/route-layers.js";
import { applyOverrides, getAtPath } from "../../src/core/session-routing.js";
import { applyControlValue, orderAreaEntries, SETTING_CONTROLS } from "../../src/core/settings-controls.js";
import { SettingsValidationError } from "../../src/core/settings-issues.js";
import {
	readLayeredSettings,
	setThreadSettingsSource,
	updateProjectLocalSettings,
} from "../../src/core/settings-layers.js";
import {
	listUnknownSettingsKeys,
	removeUnknownProjectSettingsKeys,
	removeUnknownSettingsKeys,
} from "../../src/core/settings-repair.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { captureProjectSurface, recordProjectSurfaceTrust } from "../../src/core/workspace-trust.js";
import { renderYamlPreservingLayout } from "../../src/core/yaml-preserve.js";
import { startConfigWatcher } from "../../src/domains/config/watcher.js";
import { settingsRuntimeFacts } from "../../src/domains/providers/settings-facts.js";
import {
	createSafetyPolicyEngine,
	type OperatorDefaultScope,
	type OperatorYoloScope,
} from "../../src/domains/safety/policy-engine.js";
import { loadProjectSafetyPolicy } from "../../src/domains/safety/project-policy.js";
import { invokesSettingsMutation } from "../../src/domains/safety/settings-authority.js";
import { runOperatorShellLine } from "../../src/domains/session/operator-shell.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { SettingsCenter } from "../../src/interactive/overlays/settings.js";
import { buildSettingItems } from "../../src/interactive/overlays/settings-items.js";
import { buildSettingsSections } from "../../src/interactive/overlays/settings-sections.js";
import { runSourceCli } from "../harness/headless-run.js";
import { isolatePancodeEnv, makeScratchHome } from "../harness/scratch-env.js";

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

	// pc-rc2: a launch its own prefix points at a literal scratch home writes there, not into the session's settings.
	it("a settings CLI call relocated to a literal scratch home is path-policy work; any other home stays on the floor", async (t) => {
		const home = await isolatePancodeEnv("pancode-settings-relocated-");
		t.after(() => home.restore());
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-settings-relocated-ws-")));
		const engine = createSafetyPolicyEngine({ cwd, projectPolicy: loadProjectSafetyPolicy(cwd) });
		const dirs = (root: string) =>
			`PANCODE_CONFIG_DIR=${root}/config PANCODE_DATA_DIR=${root}/data PANCODE_STATE_DIR=${root}/state`;
		const configure = "pancode configure --id gw --runtime openai --url http://192.0.2.1:4000 --model m";
		const judge = (command: string) => {
			const call = { tool: ToolNames.Bash, args: { command } };
			return [engine.evaluate(call, "default", OPERATOR_DEFAULT), engine.evaluate(call, "yolo", OPERATOR_YOLO)];
		};
		for (const decision of judge(`${dirs(`${cwd}/scratch-home`)} ${configure}`))
			strictEqual(decision.reasonCode.endsWith("settings-authority"), false, decision.reasonCode);
		const refused = [
			configure,
			// The session's own PANCODE_CONFIG_DIR beats an assigned PANCODE_HOME in the child.
			`PANCODE_HOME=${cwd}/scratch-home ${configure}`,
			`export ${dirs(`${cwd}/scratch-home`)}; ${configure}`,
			`S=${cwd}/scratch-home; ${dirs("$S")} ${configure}`,
			`${dirs("$(mktemp -d)")} ${configure}`,
			`${dirs("scratch-home")} ${configure}`,
			`${dirs(home.dir)} ${configure}`,
			`${dirs(join(homedir(), ".pancode-scratch"))} ${configure}`,
			// An assignment whose value ends in `/pancode` is not the launcher.
			`PANCODE_HOME=$HOME/.local/share/pancode ${configure}`,
			// Nothing else on the line may run first: a link made there would move the home after it was judged.
			`ln -s ${home.dir}/config ${cwd}/scratch-home/config && ${dirs(`${cwd}/scratch-home`)} ${configure}`,
			`true; ${dirs(`${cwd}/scratch-home`)} ${configure}`,
			// Relocating the user home does not isolate project-scoped writes into the workspace's .pancode/.
			`${dirs(`${cwd}/scratch-home`)} pancode config --scope project set chat.model m`,
			`${dirs(`${cwd}/scratch-home`)} pancode interop adopt claude-code --project -y`,
			`${dirs(`${cwd}/scratch-home`)} pancode interop adopt claude-code --user -y`,
			`${dirs(`${cwd}/scratch-home`)} pancode mcp remove proj-srv`,
			`${dirs(`${cwd}/scratch-home`)} pancode systemone --scope project use jev`,
			`${dirs(`${cwd}/scratch-home`)} pancode verifiers add --id x --description y --command '["sh"]' --yes`,
			`${dirs(`${cwd}/scratch-home`)} pancode doctor --fix`,
		];
		for (const command of refused)
			for (const decision of judge(command)) strictEqual(decision.reasonCode, "yolo-floor:settings-authority", command);
	});

	// The floor binds model tool calls only: the operator's own `!` line is theirs to run.
	it("the operator's shell line runs PanCode's settings CLI unblocked", async (t) => {
		const home = await isolatePancodeEnv("pancode-settings-authority-operator-");
		const bin = join(home.dir, "bin");
		mkdirSync(bin, { recursive: true });
		writeFileSync(join(bin, "pancode"), '#!/bin/sh\necho "operator ran: $*"\n');
		chmodSync(join(bin, "pancode"), 0o755);
		t.after(() => home.restore());
		const command = `${join(bin, "pancode")} configure --id gw --runtime litellm --set-fleet-default`;
		strictEqual(invokesSettingsMutation(command), true);
		const run = await runOperatorShellLine({
			command,
			cwd: home.dir,
			excludeFromContext: true,
			parentTurnId: null,
			signal: new AbortController().signal,
		});
		strictEqual(run.result.exitCode, 0);
		match(run.entry.output, /operator ran: configure --id gw --runtime litellm --set-fleet-default/);
	});

	// Constructed settings files: a store.projectId in the user file, the private local file and, invalid, the tracked file.
	it("store.projectId is the tracked project file's alone: the user and local files are refused and an invalid id is an issue", async (t) => {
		const home = await isolatePancodeEnv("pancode-store-project-id-authority-");
		t.after(() => home.restore());
		const workspace = join(home.dir, "workspace");
		const projectDir = join(workspace, ".pancode");
		mkdirSync(projectDir, { recursive: true });
		mkdirSync(join(home.dir, "config"), { recursive: true });
		writeFileSync(join(home.dir, "config", "settings.yaml"), "version: 2\nstore:\n  projectId: from-user\n");
		writeFileSync(join(projectDir, "settings.yaml"), "store:\n  projectId: tracked-id\n");
		writeFileSync(join(projectDir, "settings.local.yaml"), "store:\n  projectId: from-local\n");
		approveProjectSettings(workspace);
		const layered = readLayeredSettings(workspace);
		strictEqual(layered.settings.store.projectId, "tracked-id");
		strictEqual(layered.sources["store.projectId"], "project");
		for (const origin of ["user", "project.local"]) {
			const issue = layered.issues.find((item) => item.origin === origin && item.path === "store.projectId");
			match(issue?.message ?? "", /set only in the project's tracked \.pancode\/settings\.yaml/u, origin);
		}
		writeFileSync(join(home.dir, "config", "settings.yaml"), "version: 2\n");
		writeFileSync(join(projectDir, "settings.local.yaml"), "");
		writeFileSync(join(projectDir, "settings.yaml"), "store:\n  projectId: Not_Valid\n");
		approveProjectSettings(workspace);
		const invalid = readLayeredSettings(workspace);
		strictEqual(invalid.settings.store.projectId, undefined);
		deepStrictEqual(
			invalid.issues.filter((item) => item.path === "store.projectId").map((item) => item.origin),
			["project"],
		);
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

	it("a goal thread's config layers above project local slot by slot in every preset, yolo needs acceptance, and none changes nothing", async (t) => {
		const home = await isolatePancodeEnv("pancode-thread-layer-");
		t.after(() => {
			setThreadSettingsSource(null);
			home.restore();
		});
		const workspace = join(home.dir, "workspace");
		mkdirSync(workspace, { recursive: true });
		mkdirSync(join(home.dir, "config"), { recursive: true });
		writeFileSync(
			join(home.dir, "config", "settings.yaml"),
			`version: 2\nconnections:\n  - { id: gw, runtime: litellm, url: http://192.0.2.1:4000, defaultModel: m }\nroutes:\n  use: p\nrouteSets:\n  p: { main: gw/a, memory: gw/b }\n  q: { main: gw/d }\nsafety:\n  autonomy: default\n  scratchRoots: [${home.dir}/scratch]\n`,
		);
		const before = readLayeredSettings(workspace);
		setThreadSettingsSource(() => null);
		deepStrictEqual(readLayeredSettings(workspace), before);

		const thread = { path: join(home.dir, "t_x.json"), config: {}, roots: [join(home.dir, "extra")] };
		setThreadSettingsSource(() => thread);
		Object.assign(thread, { config: { routes: { main: "gw/c:high" }, autonomy: "yolo" } });
		const layered = readLayeredSettings(workspace);
		const mainRes = routeOf(layered.settings, "main");
		const memRes = routeOf(layered.settings, "memory");
		deepStrictEqual(
			[mainRes.targets[0], memRes.targets[0]],
			[
				{ connection: "gw", model: "c", thinkingLevel: "high" },
				{ connection: "gw", model: "b", thinkingLevel: null },
			],
		);
		strictEqual(mainRes.steps.find((step) => step.skipped === null)?.scope, "thread");
		strictEqual(memRes.steps.find((step) => step.skipped === null)?.scope, "user");
		strictEqual(layered.sources["routes.main"], "thread");
		strictEqual(layered.settings.safety.autonomy, "default");
		ok(layered.issues.some((issue) => issue.origin === "thread" && issue.path === "safety.autonomy"));
		deepStrictEqual(layered.settings.safety.scratchRoots, [join(home.dir, "scratch"), join(home.dir, "extra")]);
		writeFileSync(
			join(home.dir, "config", "settings.yaml"),
			`${readFileSync(join(home.dir, "config", "settings.yaml"), "utf8")}  yoloAccepted: true\n`,
		);
		strictEqual(readLayeredSettings(workspace).settings.safety.autonomy, "yolo");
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

describe("settings controls", () => {
	function fixture() {
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.connections = [
			{ id: "first", runtime: "openai-compat", defaultModel: "first-model" },
			{ id: "second", runtime: "openai-compat", defaultModel: "second-model" },
		];
		settings.routes.main = "first/custom-model";
		return settings;
	}

	it("a control has a TUI row exactly when it is on the menu, and accepts its shipped value", () => {
		const rows = buildSettingItems(DEFAULT_SETTINGS);
		for (const control of SETTING_CONTROLS) {
			assert.equal(
				rows.some((row) => row.configPath === control.path),
				control.menu === true,
				control.path,
			);
			assert.notEqual(control.label, control.path, control.path);
			if (control.readOnly) continue;
			const value = getAtPath(DEFAULT_SETTINGS, control.path);
			const text =
				value == null
					? ""
					: control.kind === "list"
						? (value as string[]).join(", ")
						: typeof value === "object"
							? JSON.stringify(value)
							: String(value);
			const settings = structuredClone(DEFAULT_SETTINGS);
			assert.doesNotThrow(() => applyControlValue(settings, control.path, text, settingsRuntimeFacts()), control.path);
		}
	});

	it("invalid typed values, references, and cross-field edits leave the original intact", () => {
		for (const [path, input] of [
			["safety.autonomy", "unknown"],
			["fleet.concurrency", "1.5"],
			["chat.retry.maxRetries", "NaN"],
			["chat.retry.maxRetries", "-1"],
			["chat.prewarm", "yes"],
			["chat.replyLanguage", "not_a_tag"],
			["context.workingSet.target", "1"],
			["fleet.hosts", "{}"],
			["interface.keybindings", "{"],
			["routes.main", "typo/model"],
			["chat.modelPicker.favorites", "typo/model"],
			["routes", '{"main":"typo/model"}'],
			["routeSets", '{"p":{"use":"other"}}'],
			["integrations.hub.confirmedRemote", "https://example.com"],
		] as const) {
			const settings = fixture();
			const before = structuredClone(settings);
			assert.throws(() => applyControlValue(settings, path, input, settingsRuntimeFacts()), Error, path);
			assert.deepEqual(settings, before, path);
		}
		assert.equal(
			SETTING_CONTROLS.some((control) => control.path === "fleet.default.host"),
			false,
			"dead fleet.default.host control must not exist",
		);
		const deadHost = validateSettings({ version: 2, fleet: { default: { host: "local" } } });
		assert.ok(
			deadHost.issues.some((issue) => issue.path === "fleet.default"),
			"fleet.default must be rejected as an unknown key",
		);
	});

	it("a retired routing key's validation error ends with the route plan after the doctor repair", () => {
		const { issues } = validateSettings({ version: 2, systemOne: { use: "memory" } });
		assert.match(
			new SettingsValidationError(issues).message,
			/doctor --fix --yes[^\n]*\nThen run `pancode routes plan --apply`[^\n]*$/u,
		);
	});

	it("changing a route updates only that role and resolves its connection default model", () => {
		const settings = fixture();
		const before = structuredClone(settings);
		applyControlValue(settings, "routes.main", "second", settingsRuntimeFacts());
		assert.equal(settings.routes.main, "second");
		assert.deepEqual(mainRoute(settings), { connection: "second", model: "second-model", thinkingLevel: null });
		assert.deepEqual(settings.fleet, before.fleet);
		assert.deepEqual(settings.connections, before.connections);
	});

	it("saved edits preserve unrelated fields, explicit inheritance, and survive a fresh read", async (t) => {
		const env = await isolatePancodeEnv("pancode-settings-controls-");
		t.after(() => env.restore());
		updateSettings(() => fixture());
		saveControl("routes.main", "second");
		saveControl("safety.limits.sessionCostUsd", "7");
		saveControl("chat.modelPicker.favorites", "second/second-model");
		saveControl("context.compaction.systemPrompt", "/tmp/summary.md");
		saveControl("context.compaction.systemPrompt", "");
		const saved = parseYaml(readFileSync(join(env.dir, "config", "settings.yaml"), "utf8"));
		assert.equal(saved.routes.main, "second");
		assert.equal(saved.context?.compaction?.systemPrompt, undefined);
		const effective = readSettings();
		assert.equal(mainRoute(effective)?.model, "second-model");
		assert.equal(effective.safety.limits.sessionCostUsd, 7);
		assert.deepEqual(effective.chat.modelPicker.favorites, ["second/second-model"]);
		assert.equal(effective.connections.length, 2);
		const content = readFileSync(join(env.dir, "config", "settings.yaml"), "utf8");
		assert.throws(() => saveControl("routes.main", "missing/model"));
		assert.equal(readFileSync(join(env.dir, "config", "settings.yaml"), "utf8"), content);
	});

	it("numeric editors accept custom values, retain invalid drafts, and recover without closing settings", () => {
		const settings = fixture();
		const items = buildSettingItems(settings);
		let reviewed: string | undefined;
		const center = new SettingsCenter(items, {
			getBodyHeight: () => 24,
			prepareChange: (_item, value) => {
				reviewed = value;
				return null;
			},
			onApply: () => {},
			onCancel: () => {},
		});
		const rows = buildSettingsSections(items).find((section) => section.id === "models")?.items ?? [];
		const rowIndex = rows.findIndex((row) => row.configPath === "chat.maxOutputTokens");
		assert.notEqual(rowIndex, -1, "max output tokens lives in Models & Inference");
		center.setSelection("models", rowIndex);
		center.handleInput("\r");
		center.handleInput("\x05");
		center.handleInput("\x15");
		center.handleInput("invalid");
		center.handleInput("\r");
		assert.equal(reviewed, undefined);
		assert.equal(center.getSelection().submenuOpen, true);
		assert.match(center.render(120).join("\n"), /finite number/);
		center.handleInput("\x05");
		center.handleInput("\x15");
		center.handleInput("12345");
		center.handleInput("\r");
		assert.equal(reviewed, "12345");
	});

	it("saved edits keep the operator's comments, quoting and untouched lines", async (t) => {
		const env = await isolatePancodeEnv("pancode-settings-layout-");
		t.after(() => env.restore());
		updateSettings(() => fixture());
		const file = join(env.dir, "config", "settings.yaml");
		const original = `# operator comment\n${readFileSync(file, "utf8").replace("main: first/custom-model", "main: 'first/custom-model'")}`;
		writeFileSync(file, original);
		saveControl("safety.limits.sessionCostUsd", "7");
		const next = readFileSync(file, "utf8");
		assert.ok(next.startsWith("# operator comment\n"));
		assert.ok(next.includes("main: 'first/custom-model'"));
		assert.ok(/sessionCostUsd: 7\b/u.test(next));
		const before = new Set(original.split("\n"));
		const changed = next.split("\n").filter((line) => !before.has(line));
		assert.ok(changed.length <= 3, `only the saved leaf moves, got ${JSON.stringify(changed)}`);
	});

	it("layout-preserving YAML edits round-trip tagged values and structural changes", () => {
		const cases: Array<[string, unknown]> = [
			["a: !!str 1\n", { a: 2 }],
			["a: !!int 1\n", { a: "two" }],
			["a: !!timestamp 2001-01-01\n", { a: "two" }],
			["a: [{name: old, enabled: true}]\n", { a: [{ name: "012", enabled: null }, {}] }],
			["a: null\n", { a: {} }],
			["a: {b: 1}\n", { a: {} }],
			["a: 1\r\n# removed key\r\nb: 2\r\n", { a: "first\nsecond" }],
			["%YAML 1.1\n---\na: one\n", { a: "012", b: "on" }],
			["toString: old\na: 1\n", { a: 1 }],
		];
		for (const [existing, next] of cases) {
			assert.deepEqual(parseYaml(renderYamlPreservingLayout(existing, next)), next, existing);
		}
	});

	for (const [ms, shown] of [
		[600_000, "10 min"],
		[61_000, "61 sec"],
	] as const) {
		it(`worker response time renders ${ms} ms with a duration unit`, () => {
			const settings = fixture();
			settings.safety.limits.workerResponseTimeoutMs = ms;
			const items = buildSettingItems(settings);
			const section = buildSettingsSections(items).find((section) =>
				section.items.some((row) => row.configPath === "safety.limits.workerResponseTimeoutMs"),
			);
			assert.ok(section);
			const index = section.items.findIndex((row) => row.configPath === "safety.limits.workerResponseTimeoutMs");
			const center = new SettingsCenter(items, {
				getBodyHeight: () => 30,
				prepareChange: () => null,
				onApply: () => {},
				onCancel: () => {},
			});
			center.setSelection(section.id, index);
			const rows = center.render(180).map(stripTerminalSequences);
			assert.ok(
				rows.some((line) => line.includes("Worker response time") && line.includes(shown)),
				rows.join("\n"),
			);
		});
	}

	it("/settings ranks each row once to order an area and follows rows refreshed in place", () => {
		const rows = SETTING_CONTROLS.map((control) => ({ id: control.path, path: control.path }));
		let ranked = 0;
		const ordered = orderAreaEntries("advanced", rows, (row) => {
			ranked += 1;
			return row;
		});
		// Ranking inside the comparator cost every /settings frame about 110 ms.
		assert.equal(ranked, rows.length, "one rank per row, not two per comparison");
		assert.deepEqual(
			orderAreaEntries("advanced", [...rows].reverse(), (row) => row),
			ordered,
		);

		const items = buildSettingItems(fixture());
		const center = new SettingsCenter(items, {
			getBodyHeight: () => 30,
			prepareChange: () => null,
			onApply: () => {},
			onCancel: () => {},
		});
		center.render(180);
		const moved = items.find((item) => item.presentationKind === "setting" && item.section !== "advanced");
		assert.ok(moved);
		moved.section = "advanced";
		const advanced = buildSettingsSections(items).find((section) => section.id === "advanced");
		center.setSelection("advanced", advanced?.items.indexOf(moved) ?? -1);
		assert.equal(center.getSelection().rowId, moved.id, "a row moved in place reaches its new area");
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

	it("bundled minimal, everyday and fleet presets validate, match their contracts and import cleanly", async (t) => {
		const env = await isolatePancodeEnv("pancode-settings-presets-");
		t.after(() => env.restore());

		const fromDefaults = (overrides: Record<string, unknown>) =>
			applyOverrides(DEFAULT_SETTINGS, new Map(Object.entries(overrides)));
		const expectedPresets = {
			minimal: fromDefaults({
				"chat.steering.triage.autoInterrupt": false,
				"context.memory.enabled": false,
				"context.memory.surfaces.delivery": "off",
				"context.memory.surfaces.lessons": "off",
			}),
			everyday: DEFAULT_SETTINGS,
			fleet: fromDefaults({
				"fleet.worktrees.root": "auto",
				"interface.desktopNotifications": true,
				"interface.guiTurnCapacity": 8,
			}),
		} satisfies Record<(typeof BUNDLED_SETTINGS_PRESETS)[number], PancodeSettings>;

		for (const preset of BUNDLED_SETTINGS_PRESETS) {
			const path = resolveBundledPresetPath(preset);
			ok(path !== null, `missing bundled preset ${preset}`);
			const parsed = parsePortableSettingsExport(readFileSync(path, "utf8"));
			ok(parsed.ok, `${preset}: ${parsed.ok ? "" : parsed.errors.join("; ")}`);
			strictEqual(parsed.document.name, preset);
			strictEqual(hasSecretShapedValue(parsed.document), false);
			deepStrictEqual(parsed.document.settings, extractPortableSettings(expectedPresets[preset]));
		}

		const noop = await runImport(["everyday"], { cwd: env.dir, interactive: false });
		strictEqual(noop.code, 0);
		match(noop.out, /No settings changed/u);

		for (const preset of ["minimal", "fleet", "everyday"] as const) {
			const res = await runImport([preset], { cwd: env.dir, interactive: true, ask: async () => "y" });
			strictEqual(res.code, 0, res.err);
			deepStrictEqual(readSettings(), expectedPresets[preset]);
		}
	});

	it("config export and config import answer --help, route through config CLI, and appear in help --json", async (t) => {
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
});

describe("project settings save", () => {
	it("project save writes only the local layer and remains effective on the next read", async () => {
		const home = await isolatePancodeEnv("pancode-project-save-");
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(workspace);
			const userFile = join(home.dir, "config", "settings.yaml");
			const teamFile = join(workspace, ".pancode", "settings.yaml");
			const localFile = join(workspace, ".pancode", "settings.local.yaml");
			const saved = updateProjectLocalSettings(workspace, (settings) => {
				settings.chat.retry.streamStallMs = 45000;
			});
			strictEqual(saved.chat.retry.streamStallMs, 45000);
			strictEqual(existsSync(teamFile), false);
			strictEqual(existsSync(userFile), false);
			strictEqual(
				(parseYaml(readFileSync(localFile, "utf8")) as { chat: { retry: { streamStallMs: number } } }).chat.retry
					.streamStallMs,
				45000,
			);
			strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 45000);
		} finally {
			home.restore();
		}
	});

	it("project save preserves trusted team bytes and unrelated local keys", async () => {
		const home = await isolatePancodeEnv("pancode-project-save-trusted-");
		try {
			const workspace = join(home.dir, "workspace");
			const config = join(workspace, ".pancode");
			mkdirSync(config, { recursive: true });
			const teamFile = join(config, "settings.yaml");
			const localFile = join(config, "settings.local.yaml");
			const teamBytes = "chat:\n  retry:\n    streamStallMs: 30000\n";
			writeFileSync(teamFile, teamBytes);
			writeFileSync(localFile, "interface:\n  terminalProgress: true\n");
			approveProjectSettings(workspace);
			updateProjectLocalSettings(workspace, (settings) => {
				settings.chat.retry.streamStallMs = 45000;
			});
			strictEqual(readFileSync(teamFile, "utf8"), teamBytes);
			match(readFileSync(localFile, "utf8"), /terminalProgress: true/);
			strictEqual(readLayeredSettings(workspace).settings.chat.retry.streamStallMs, 45000);
		} finally {
			home.restore();
		}
	});

	it("a user route write naming a connection only the project declares is refused, and the local scope takes it", async () => {
		const home = await isolatePancodeEnv("pancode-user-route-stands-alone-");
		try {
			const workspace = join(home.dir, "workspace");
			const config = join(workspace, ".pancode");
			mkdirSync(config, { recursive: true });
			const lm = "{ id: lm, runtime: ollama, url: http://127.0.0.1:9, defaultModel: m1 }";
			const userBytes = `connections:\n  - ${lm}\nroutes:\n  main: lm/m1\n`;
			writeFileSync(settingsPath(), userBytes);
			const localFile = join(config, "settings.local.yaml");
			writeFileSync(
				localFile,
				`connections:\n  - ${lm}\n  - { id: projconn, runtime: ollama, url: http://127.0.0.1:11, defaultModel: pm }\n`,
			);
			approveProjectSettings(workspace);
			throws(() => setRoute("user", "memory", "projconn/pm", { cwd: workspace }), /--scope local/);
			strictEqual(readFileSync(settingsPath(), "utf8"), userBytes);
			setRoute("project.local", "memory", "projconn/pm", { cwd: workspace });
			match(readFileSync(localFile, "utf8"), /memory: projconn\/pm/);
		} finally {
			home.restore();
		}
	});

	it("trusted project layers cannot redefine user-owned funding pools", async () => {
		const home = await isolatePancodeEnv("pancode-project-funding-");
		try {
			const workspace = join(home.dir, "workspace");
			const config = join(workspace, ".pancode");
			mkdirSync(config, { recursive: true });
			writeFileSync(
				settingsPath(),
				"funding:\n  seat:\n    scheme: declared\n    fee: { amount: 20, currency: USD, period: month }\n",
			);
			writeFileSync(join(config, "settings.yaml"), "funding:\n  seat:\n    fee: { amount: 0 }\n");
			writeFileSync(join(config, "settings.local.yaml"), "funding:\n  another: { scheme: declared }\n");
			approveProjectSettings(workspace);
			const result = readLayeredSettings(workspace);
			strictEqual(result.settings.funding.seat?.fee?.amount, 20);
			strictEqual(result.settings.funding.another, undefined);
			strictEqual(result.sources["funding.seat.fee.amount"], "user");
			strictEqual(result.issues.filter((issue) => issue.path === "funding").length, 2);
		} finally {
			home.restore();
		}
	});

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

	it("a project save notifies other sessions even when the project settings directory is new", async () => {
		const home = await isolatePancodeEnv("pancode-project-save-watch-");
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(workspace);
			let fires = 0;
			const watcher = startConfigWatcher(() => {
				fires += 1;
			}, workspace);
			try {
				updateProjectLocalSettings(workspace, (settings) => {
					settings.chat.retry.streamStallMs = 45000;
				});
				for (let attempt = 0; fires === 0 && attempt < 30; attempt += 1) await delay(20);
				ok(fires > 0, "another session's watcher should see the project save");
			} finally {
				watcher.stop();
			}
		} finally {
			home.restore();
		}
	});

	it("a watcher that cannot start reports one line once per process, never a stack", async () => {
		const home = await isolatePancodeEnv("pancode-config-watch-emfile-");
		const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
		const realWatch = fs.watch;
		const configDir = existsSync(dirname(settingsPath()))
			? realpathSync(dirname(settingsPath()))
			: dirname(settingsPath());
		const watchMock = mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
			if (String(args[0]) === configDir) {
				throw Object.assign(new Error(`EMFILE: too many open files, watch '${String(args[0])}'`), { code: "EMFILE" });
			}
			return realWatch(...args);
		});
		syncBuiltinESMExports();
		const lines: string[] = [];
		const removeSink = installDiagnosticSink((text) => lines.push(text));
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(workspace);
			startConfigWatcher(() => {}, workspace).stop();
			startConfigWatcher(() => {}, workspace).stop();
			strictEqual(lines.length, 1);
			strictEqual(
				lines[0],
				"[pancode:config] settings hot reload unavailable: too many open files (EMFILE); restart to apply settings changes",
			);
		} finally {
			removeSink();
			watchMock.mock.restore();
			syncBuiltinESMExports();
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

	it("Edit settings file keeps a trusted project layer trusted and refuses an untrusted one", async () => {
		const { editSettingsFile } = await import("../../src/interactive/settings-file-edit.js");
		const home = await isolatePancodeEnv("pancode-project-edit-file-");
		try {
			const workspace = join(home.dir, "workspace");
			const config = join(workspace, ".pancode");
			mkdirSync(config, { recursive: true });
			const teamFile = join(config, "settings.yaml");
			writeFileSync(teamFile, "interface:\n  outputDetail: compact\n");
			const notices: string[] = [];
			const edit = (text: string): void =>
				editSettingsFile("project", {
					cwd: workspace,
					suspendTerminal: (run) => run(),
					notice: (level, line) => notices.push(`${level}: ${line}`),
					resolveEditor: () => "editor",
					editExternally: () => ({ ok: true, text }),
				});
			edit("interface:\n  outputDetail: compact\n  smoothStreaming: off");
			match(notices.at(-1) ?? "", /^warning: Project settings are untrusted/);
			strictEqual(readFileSync(teamFile, "utf8"), "interface:\n  outputDetail: compact\n");
			approveProjectSettings(workspace);
			edit("interface:\n  outputDetail: compact\n  smoothStreaming: off");
			match(notices.at(-1) ?? "", /^success: Saved/);
			strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");
			const effective = readLayeredSettings(workspace).settings;
			strictEqual(effective.interface.outputDetail, "compact");
			strictEqual(effective.interface.smoothStreaming, "off");
		} finally {
			home.restore();
		}
	});

	it("Edit settings file creates the project settings file when the project has none", async () => {
		const { editSettingsFile } = await import("../../src/interactive/settings-file-edit.js");
		const home = await isolatePancodeEnv("pancode-project-edit-new-");
		try {
			const workspace = join(home.dir, "workspace");
			mkdirSync(workspace, { recursive: true });
			const notices: string[] = [];
			editSettingsFile("project", {
				cwd: workspace,
				suspendTerminal: (run) => run(),
				notice: (level, line) => notices.push(`${level}: ${line}`),
				resolveEditor: () => "editor",
				editExternally: () => ({ ok: true, text: "interface:\n  smoothStreaming: off" }),
			});
			match(notices.at(-1) ?? "", /^success: Saved/);
			strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");
			strictEqual(readLayeredSettings(workspace).settings.interface.smoothStreaming, "off");
		} finally {
			home.restore();
		}
	});

	it("unknown-key repair never records trust for a project settings file replaced after trust was approved", async () => {
		const home = await isolatePancodeEnv("pancode-project-repair-trust-race-");
		try {
			const workspace = join(home.dir, "workspace");
			const configDir = join(workspace, ".pancode");
			mkdirSync(configDir, { recursive: true });
			const teamFile = join(configDir, "settings.yaml");
			writeFileSync(teamFile, "chat:\n  maxOutputTokens: 1024\nfleet:\n  bogusKey: local\n");
			approveProjectSettings(workspace);
			const trustedHash = captureProjectSurface(workspace, "settings").contentHash;
			strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");

			// Simulate an unreviewed replacement (such as git pull) before repair runs.
			writeFileSync(teamFile, "chat:\n  maxOutputTokens: 2048\nfleet:\n  bogusKey: local\n");
			const result = removeUnknownProjectSettingsKeys(workspace);
			strictEqual(result.removed.length, 1);
			strictEqual(result.removed[0]?.path, "fleet.bogusKey");

			const after = captureProjectSurface(workspace, "settings");
			strictEqual(after.verdict, "changed");
			ok(after.contentHash !== trustedHash);
			// Restoring settings A still reads as trusted, confirming the repair recorded no new trust hash.
			writeFileSync(teamFile, "chat:\n  maxOutputTokens: 1024\nfleet:\n  bogusKey: local\n");
			strictEqual(captureProjectSurface(workspace, "settings").verdict, "trusted");
		} finally {
			home.restore();
		}
	});

	it("explicit doctor fleet renames win over competing typo suggestions regardless of key order", async () => {
		const home = await isolatePancodeEnv("pancode-doctor-explicit-wins-typo-");
		try {
			const userFile = settingsPath();
			writeFileSync(
				userFile,
				["fleet:", "  hsts: []", "  nodes:", "    - id: node-a", "      host: node-a.lan", ""].join("\n"),
			);
			const listed = listUnknownSettingsKeys(userFile);
			const byPath = new Map(listed.keys.map((entry) => [entry.path, entry]));
			strictEqual(byPath.get("fleet.nodes")?.suggestedKey, "fleet.hosts");
			strictEqual(byPath.get("fleet.hsts")?.suggestedKey, undefined);

			const repaired = removeUnknownSettingsKeys(undefined, { renameSuggested: true });
			strictEqual(repaired.renamed?.length, 1);
			strictEqual(repaired.renamed?.[0]?.from, "fleet.nodes");
			strictEqual(repaired.renamed?.[0]?.to, "fleet.hosts");
			strictEqual(repaired.removed.length, 1);
			strictEqual(repaired.removed[0]?.path, "fleet.hsts");
			const after = readFileSync(userFile, "utf8");
			ok(after.includes("hosts:\n    - id: node-a\n      host: node-a.lan\n"), after);
			ok(!after.includes("hsts"), after);
		} finally {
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
