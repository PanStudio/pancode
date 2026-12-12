// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, test } from "node:test";
import { runBashCommand } from "../../src/core/bash-exec.js";
import { pdeathsigHelperPath, sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { buildBwrapInvocation } from "../../src/core/sandbox/bwrap.js";
import { holdsNamedCredential, scrubSandboxEnv } from "../../src/core/sandbox/env-scrub.js";
import { mainSandboxPolicy, planMainSandboxSpawn } from "../../src/core/sandbox/main-session.js";
import { withMountAliases } from "../../src/core/sandbox/mount-aliases.js";
import { discoverSecretMasks, isSecretPath } from "../../src/core/sandbox/secret-files.js";
import { workerSandboxMasks } from "../../src/core/sandbox/worker-process.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import { describeWorkerRefusal } from "../../src/engine/worker-refusals.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { type ChatPanel, createChatPanel } from "../../src/interactive/chat-panel.js";
import { safeWorkerAnswerText, WorkerAnswerProjection } from "../../src/interactive/renderers/worker-answer.js";
import { createRedactionTally, redactSecretsText } from "../../src/lib/secrets/redact.js";
import {
	RedactedStringProjection,
	redactSecretString,
	redactStreamingSecretString,
} from "../../src/lib/secrets/redaction.js";
import {
	HOME_SECRET_RELATIVE_PATHS,
	WORKSPACE_SECRET_PATHS,
	workerSecretPaths,
} from "../../src/lib/secrets/secret-paths.js";
import { bashTool } from "../../src/tools/bash.js";
import { createRegistry } from "../../src/tools/registry.js";
import { isolatePancodeEnv, isolatePancodeEnvForTest } from "../harness/scratch-env.js";

// Every value below is a fake the test sets itself, built from parts so secret scanners do not read it as a leak.
const PEM_LABEL = ["PRIVATE", "KEY"].join(" ");
const FAKE_PRIVATE_KEY = `-----BEGIN ${PEM_LABEL}-----\nZmFrZQ==\n-----END ${PEM_LABEL}-----\n`;

// Row 262: a host program renaming a file over a masked path while bwrap starts aborts the launch.
function fakeBwrap(root: string): string {
	const fake = join(root, "bwrap");
	// Stands in for bwrap: MODE picks the outcome, attempts are counted in a file, the command after "--" really runs.
	writeFileSync(
		fake,
		[
			"#!/bin/sh",
			`n=$(cat ${root}/count 2>/dev/null || echo 0); n=$((n + 1)); echo $n > ${root}/count`,
			'status() { if [ -e /proc/$$/fd/8 ]; then echo "$1" >&8; fi; }',
			'case $MODE in race*) if [ "$n" = 1 ]; then echo "bwrap: Can\'t bind mount /oldroot/dev/null on /newroot/x: Unable to find /newroot/x in mount table" >&2; exit 1; fi ;; esac',
			'if [ "$MODE" = chdir ]; then echo "bwrap: Can\'t chdir to /nope: No such file or directory" >&2; exit 1; fi',
			`status '{ "child-pid": 2 }'`,
			'while [ "$1" != -- ]; do shift; done; shift',
			'if [ "$MODE" = signal ]; then setsid "$@" 8>&- & wait $!; else "$@" 8>&-; fi',
			"code=$?",
			`status '{ "exit-code": '"$code"' }'`,
			"exit $code",
		].join("\n"),
		{ mode: 0o755 },
	);
	return fake;
}

const fakeSpec = (root: string, script: string, masked = true) => ({
	command: { argv: ["/bin/sh", "-c", script] },
	cwd: root,
	writableRoots: [],
	network: true,
	maskedPaths: masked ? [{ path: "/x", kind: "file" as const }] : [],
});

describe("contained secrets", () => {
	test("the sandbox scrub keeps ordinary variables and drops credential names, credential URLs and target keys", () => {
		const kept = {
			PATH: "/usr/bin:/bin",
			HOME: "/home/u",
			LANG: "C.UTF-8",
			TERM: "xterm-256color",
			HTTPS_PROXY: "http://proxy.example:3128",
			no_proxy: "localhost,127.0.0.1",
			CUDA_VISIBLE_DEVICES: "0,1",
			OMPI_MCA_btl: "self,vader",
			CONDA_PREFIX: "/opt/conda/envs/x",
			VIRTUAL_ENV: "/w/.venv",
			CC: "gcc",
			GIT_AUTHOR_NAME: "A Person",
			AWS_REGION: "us-east-1",
			TOKENIZERS_PARALLELISM: "false",
			UPSTREAM: "ssh://git@github.com/o/r.git",
		};
		const dropped = {
			GITHUB_TOKEN: "fake",
			GH_PAT: "fake",
			HF_TOKEN: "fake",
			OPENAI_API_KEY: "fake",
			AWS_SECRET_ACCESS_KEY: "fake",
			AWS_SESSION_TOKEN: "fake",
			AWS_CONFIG_FILE: "/home/u/.aws/config",
			DB_PASSWD: "fake",
			GPG_PASSPHRASE: "fake",
			NPM_CONFIG__AUTH: "fake",
			DOCKER_AUTH_CONFIG: "{}",
			KUBECONFIG: "/home/u/.kube/config",
			VAULT_ADDR: "https://vault.example",
			TWINE_USERNAME: "fake",
			STRIPE_KEY: "fake",
			SESSION_COOKIE: "fake",
			GIT_ASKPASS: "/usr/lib/git-core/askpass",
			DATABASE_URL: "postgres://user:fakepass@db.example/app",
			REDIS_URL: "redis://:fakepass@cache.example:6379",
			http_proxy: "http://user:fakepass@proxy.example:3128",
			SIGNING_MATERIAL: FAKE_PRIVATE_KEY,
			LLM_GATEWAY: "fake",
			SLURM_JWT: "fake",
			CI_JOB_JWT: "fake",
			ANTHROPIC_CUSTOM_HEADERS: "x-fake: fake",
			OTEL_EXPORTER_OTLP_HEADERS: "authorization=fake",
			MIRROR: `https://${["ghp", "FAKEfakeFAKEfake1234"].join("_")}@github.com/o/r.git`,
		};
		const { env, removed } = scrubSandboxEnv({ ...kept, ...dropped }, { passEnv: [], secretNames: ["LLM_GATEWAY"] });
		deepStrictEqual(env, kept);
		deepStrictEqual(removed.sort(), Object.keys(dropped).sort());
		// A scheduler client runs outside the sandbox and keeps the JWT a Slurm site authenticates it with.
		strictEqual(holdsNamedCredential("SLURM_JWT", "fake"), false);

		// The operator's pass list keeps a name, from the unfiltered source when an earlier filter dropped it.
		const passed = scrubSandboxEnv(
			{ PATH: "/bin", HF_TOKEN: "fake" },
			{ passEnv: ["HF_TOKEN", "GITHUB_TOKEN"], secretNames: [] },
			{
				PATH: "/bin",
				HF_TOKEN: "fake",
				GITHUB_TOKEN: "fake-gh",
			},
		);
		deepStrictEqual(passed.env, { PATH: "/bin", HF_TOKEN: "fake", GITHUB_TOKEN: "fake-gh" });
	});

	test("the sandbox scrub drops a credential by its value shape under any name, and a session or webhook name", () => {
		const env = {
			PATH: "/usr/bin",
			BW_SESSION: "c2Vzc2lvbmtleQ==",
			SLACK_WEBHOOK_URL: ["https://hooks.slack.com/services", "T000", "B000", "XXXXXXXXXXXX"].join("/"),
			MY_SETTING: `ghp_${"a".repeat(36)}`,
			OTHER: `sk_live_${"b".repeat(24)}`,
		};
		const { env: out, removed } = scrubSandboxEnv(env, { passEnv: [], secretNames: [] });
		deepStrictEqual(Object.keys(out), ["PATH"]);
		deepStrictEqual(removed.sort(), ["BW_SESSION", "MY_SETTING", "OTHER", "SLACK_WEBHOOK_URL"]);
	});

	test("secret discovery masks an ignored .env and a private key, not templates, public certificates, committed fixtures or a virtualenv", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-scan-")));
		execFileSync("git", ["init", "-q"], { cwd: root });
		// A committed fixture key stays readable: git objects hold it anyway, and masking it breaks `git add -A`.
		mkdirSync(join(root, "fixtures"));
		writeFileSync(join(root, "fixtures", "test.key"), "fake\n");
		execFileSync("git", ["add", "fixtures/test.key"], { cwd: root });
		execFileSync(
			"git",
			[
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.invalid",
				"-c",
				"commit.gpgsign=false",
				"commit",
				"-qm",
				"fixture",
			],
			{ cwd: root },
		);
		writeFileSync(join(root, ".gitignore"), ".env\nlocal-env/\n");
		writeFileSync(join(root, ".env"), "API=fake\n");
		writeFileSync(join(root, ".env.example"), "API=\n");
		mkdirSync(join(root, "certs"));
		writeFileSync(join(root, "certs", "x.pem"), FAKE_PRIVATE_KEY);
		writeFileSync(join(root, "certs", "ca.pem"), "-----BEGIN CERTIFICATE-----\nZmFrZQ==\n-----END CERTIFICATE-----\n");
		mkdirSync(join(root, "deploy", ".aws"), { recursive: true });
		writeFileSync(join(root, "deploy", ".aws", "credentials"), "[default]\n");
		// An ignored virtualenv under another name is skipped whole, even with a key file inside it.
		mkdirSync(join(root, "local-env"));
		writeFileSync(join(root, "local-env", "pyvenv.cfg"), "home = /usr/bin\n");
		writeFileSync(join(root, "local-env", "server.key"), "fake\n");

		const scan = discoverSecretMasks({ workspaceRoots: [root] });
		strictEqual(scan.capped, false);
		deepStrictEqual(scan.masks.map((mask) => `${mask.path.slice(root.length + 1)}:${mask.kind}`).sort(), [
			".env:file",
			"certs/x.pem:file",
			"deploy/.aws:directory",
		]);
	});

	test("a masked launch runs again once, silently, only when a mask mount failed before the command started", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-bwrap-retry-")));
		const fake = fakeBwrap(root);
		const script = "echo payload ran; echo payload-err >&2; case $MODE in *fail*) exit 1 ;; esac";
		const launch = (mode: string, masked = true) => {
			writeFileSync(join(root, "count"), "0");
			const { file, args } = buildBwrapInvocation(fakeSpec(root, script, masked), fake);
			const result = spawnSync(file, args, { encoding: "utf8", env: { ...process.env, MODE: mode } });
			return { ...result, attempts: readFileSync(join(root, "count"), "utf8").trim() };
		};
		// A recovered race shows the caller only the command's own output: no bwrap line, no notice.
		const race = launch("race");
		strictEqual(race.status, 0, race.stderr);
		strictEqual(race.attempts, "2");
		strictEqual(race.stdout, "payload ran\n");
		strictEqual(race.stderr, "payload-err\n");
		// A check that really fails after a recovered race reads as its own failure, never as "bwrap:" unavailability.
		const raceFail = launch("racefail");
		strictEqual(raceFail.status, 1);
		strictEqual(raceFail.stderr, "payload-err\n");
		// The command started and exited 1: bwrap's exit-code record says so, and it never runs twice.
		const fails = launch("fail");
		strictEqual(fails.status, 1);
		strictEqual(fails.attempts, "1");
		strictEqual(fails.stderr, "payload-err\n");
		// Any other setup failure is not the race: one attempt, bwrap's message passed on once.
		const chdir = launch("chdir");
		strictEqual(chdir.status, 1);
		strictEqual(chdir.attempts, "1");
		strictEqual(chdir.stderr, "bwrap: Can't chdir to /nope: No such file or directory\n");
		// Without a mask there is nothing to race, so bwrap runs alone and a setup failure stands.
		strictEqual(buildBwrapInvocation(fakeSpec(root, script, false), fake).file, fake);
		strictEqual(launch("race", false).status, 1);
	});

	test("under bwrap a masked launch dies when its parent is SIGKILLed and falls back cleanly without setpriv", async (t) => {
		const availability = sandboxAvailability();
		const helper = pdeathsigHelperPath();
		if (!availability.available || availability.backend !== "bwrap" || helper === null) {
			t.skip("requires Linux bwrap with setpriv --pdeathsig");
			return;
		}
		// Null helper (old util-linux / busybox setpriv) must still run masked launches without calling setpriv.
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-pdeathsig-")));
		const fake = fakeBwrap(root);
		const fallback = buildBwrapInvocation(fakeSpec(root, "echo ok"), fake, null);
		strictEqual(
			fallback.args.some((arg) => arg.includes("setpriv")),
			false,
		);
		strictEqual(spawnSync(fallback.file, fallback.args, { encoding: "utf8" }).stdout.trim(), "ok");

		// A pdeathsig-armed plan launched under another parent (e.g. herdr pane or keyctl wrapper) must still run.
		const armed = buildBwrapInvocation(fakeSpec(root, "echo child-ok"), fake, helper);
		const viaWrapper = spawnSync("/bin/sh", ["-c", '"$@"', "wrapper", armed.file, ...armed.args], { encoding: "utf8" });
		strictEqual(viaWrapper.status, 0, viaWrapper.stderr);
		strictEqual(viaWrapper.stdout.trim(), "child-ok");

		// Live kill -9 of a parent running a masked bwrap command kills sh, bwrap and the inner sleep.
		const cwd = join(root, "proj");
		mkdirSync(cwd, { recursive: true });
		writeFileSync(join(cwd, ".env"), "SECRET=1\n");
		const ready = join(cwd, "ready");
		const survived = join(cwd, "survived");
		const driver = join(root, "parent.mts");
		writeFileSync(
			driver,
			[
				`import { runBashCommand } from ${JSON.stringify(join(process.cwd(), "src/core/bash-exec.ts"))};`,
				`import { mainSandboxPolicy } from ${JSON.stringify(join(process.cwd(), "src/core/sandbox/main-session.ts"))};`,
				`const shellSandbox = mainSandboxPolicy({ workspace: ${JSON.stringify(cwd)}, scratchRoots: [] });`,
				`await runBashCommand("echo ready > ${ready}; sleep 6; echo yes > ${survived}", { cwd: ${JSON.stringify(cwd)}, shellSandbox, timeoutMs: 30000 });`,
			].join("\n"),
		);
		const parent = spawn(process.execPath, ["--import", "tsx", "--import", "./tests/harness/tmp-root.ts", driver], {
			stdio: "ignore",
		});
		t.after(() => {
			try {
				parent.kill("SIGKILL");
			} catch {}
		});
		for (let i = 0; i < 200 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 50));
		ok(existsSync(ready), "sandboxed command started");
		const shPid = Number(readFileSync(`/proc/${parent.pid}/task/${parent.pid}/children`, "utf8").trim().split(/\s+/u)[0]);
		const bwrapPid = Number(readFileSync(`/proc/${shPid}/task/${shPid}/children`, "utf8").trim().split(/\s+/u)[0]);
		parent.kill("SIGKILL");
		await new Promise((resolve) => parent.once("close", resolve));
		await new Promise((resolve) => setTimeout(resolve, 300));
		const alive = (pid: number): boolean => {
			if (!Number.isSafeInteger(pid) || pid <= 0) return false;
			try {
				process.kill(pid, 0);
				return true;
			} catch {
				return false;
			}
		};
		strictEqual(alive(shPid), false, "wrapper sh must die with SIGKILLed parent");
		strictEqual(alive(bwrapPid), false, "bwrap must die with wrapper sh");
		strictEqual(existsSync(survived), false, "inner command must not outlive parent");
	});

	test("a walked root masks every listed secret path, at its top and nested, as isSecretPath judges it", () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-names-")));
		const created: Array<{ relative: string; directory: boolean }> = [];
		for (const [index, entry] of [...WORKSPACE_SECRET_PATHS, ...HOME_SECRET_RELATIVE_PATHS].entries()) {
			const directory = entry.endsWith("/");
			const name = entry.replace(/\/+$/u, "").replaceAll("*", "x");
			for (const relative of [`e${index}/${name}`, `e${index}/nested/${name}`]) {
				const absolute = join(root, relative);
				mkdirSync(directory ? absolute : dirname(absolute), { recursive: true });
				if (!directory) writeFileSync(absolute, `${FAKE_PRIVATE_KEY}_authToken=fake\n`);
				created.push({ relative, directory });
			}
		}

		const scan = discoverSecretMasks({ workspaceRoots: [root] });
		strictEqual(scan.capped, false);
		const masked = (absolute: string): boolean =>
			scan.masks.some((mask) => absolute === mask.path || absolute.startsWith(`${mask.path}/`));
		for (const { relative, directory } of created) {
			const absolute = join(root, relative);
			strictEqual(isSecretPath(relative, absolute, directory), true, relative);
			strictEqual(masked(absolute), true, relative);
		}
	});

	test("under bwrap a contained command cannot read .env or credential variables, and an unsandboxed one still can", async (t) => {
		const availability = sandboxAvailability();
		if (!availability.available || availability.backend !== "bwrap") {
			t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
			return;
		}
		const isolated = await isolatePancodeEnv("pancode-contained-secrets-");
		t.after(() => isolated.restore());
		process.env.HOME = isolated.dir;
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-contained-secrets-ws-")));
		writeFileSync(join(cwd, ".env"), "FAKE_ENV_FILE=fake-file-value\n");
		// Admission refuses a literal `cat .env`; a script reads it where no command text names it.
		writeFileSync(
			join(cwd, "show.sh"),
			'cat .env; echo "token=$(printenv FAKE_TEST_TOKEN)"; echo "dsn=$(printenv FAKE_TEST_DSN)"\n',
		);
		process.env.FAKE_TEST_TOKEN = "fake-token-value";
		// The plain bash filter already drops names like *_TOKEN for every call; a
		// credential URL under an ordinary name is what only the sandbox scrub removes.
		process.env.FAKE_TEST_DSN = "postgres://fake:fake-dsn-pass@localhost/db";
		const saved = process.cwd();
		process.chdir(cwd);
		t.after(() => process.chdir(saved));
		const command = "bash show.sh";

		const registry = createRegistry({
			safety: createWorkerSafety({ cwd }),
			autonomy: () => "default",
			scratchRoots: () => [],
			containment: () => ({ sandbox: true, snapshots: false }),
		});
		registry.register(bashTool);
		const verdict = await registry.invoke({ tool: ToolNames.Bash, args: { command } });
		strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
		const contained = verdict.kind === "ok" ? JSON.stringify(verdict.result) : "";
		ok(!contained.includes("fake-file-value"), contained);
		ok(!contained.includes("fake-token-value"), contained);
		ok(!contained.includes("fake-dsn-pass"), contained);
		match(contained, /dsn=\\n/u);

		const unsandboxed = await runBashCommand(command, { cwd });
		match(unsandboxed.stdout, /fake-file-value/u);
		match(unsandboxed.stdout, /fake-dsn-pass/u);
	});

	test("typed read and grep refuse PanCode's settings and MCP files while they hold a secret, as the sandbox hides them", async (t) => {
		const isolated = await isolatePancodeEnv("pancode-config-secrets-");
		t.after(() => isolated.restore());
		process.env.HOME = isolated.dir;
		const config = join(isolated.dir, "config");
		mkdirSync(config, { recursive: true });
		const settings = join(config, "settings.yaml");
		const backup = join(config, "settings.yaml.bak");
		const mcp = join(config, "mcp.yaml");
		const secretSettings = "connections:\n  - id: lab\n    auth:\n      headers:\n        X-Api-Key: HEADER_MARKER\n";
		writeFileSync(settings, secretSettings);
		writeFileSync(backup, secretSettings);
		writeFileSync(
			mcp,
			"version: 1\nservers:\n  - id: gh\n    command: gh-mcp\n    env:\n      GITHUB_TOKEN: MCP_MARKER\n",
		);
		const workspace = realpathSync(mkdtempSync(join(tmpdir(), "pancode-config-secrets-ws-")));
		const engine = createSafetyPolicyEngine({ cwd: workspace });
		const scope = { level: "default", scratchRoots: [], sandbox: true, snapshots: true } as never;
		const verdicts = () =>
			[settings, backup, mcp].flatMap((file) => [
				engine.evaluate({ tool: ToolNames.Read, args: { path: file } }, "default", scope).kind,
				engine.evaluate({ tool: ToolNames.Grep, args: { pattern: "MARKER", path: file } }, "default", scope).kind,
			]);
		deepStrictEqual(verdicts(), ["block", "block", "block", "block", "block", "block"]);
		strictEqual(engine.readablePath(settings), false, "a listing withholds settings.yaml");
		// Without a header target or a server token the same engine reads both again, so an agent can help with them.
		writeFileSync(settings, "connections:\n  - id: lab\n    auth:\n      apiKeyEnvVar: LAB_KEY\n");
		writeFileSync(backup, "targets: []\n");
		writeFileSync(mcp, "version: 1\nservers:\n  - id: gh\n    command: gh-mcp\n");
		deepStrictEqual(verdicts(), ["allow", "allow", "allow", "allow", "allow", "allow"]);
		// A backup kept from when settings held a header target, and a token passed in a server's args, stay refused.
		writeFileSync(backup, secretSettings);
		writeFileSync(
			mcp,
			'version: 1\nservers:\n  - id: gh\n    command: gh-mcp\n    args: ["--token", "MCP_ARG_MARKER"]\n',
		);
		deepStrictEqual(verdicts(), ["allow", "allow", "block", "block", "block", "block"]);
	});

	test("relocating PANCODE_CONFIG_DIR still masks the default XDG credentials path and its mount aliases", async (t) => {
		const isolated = await isolatePancodeEnv("pancode-default-xdg-creds-");
		t.after(() => isolated.restore());
		const scratchHome = realpathSync(mkdtempSync(join(tmpdir(), "pancode-fake-home-")));
		const prevHome = process.env.HOME;
		const prevXdgConfig = process.env.XDG_CONFIG_HOME;
		process.env.HOME = scratchHome;
		delete process.env.XDG_CONFIG_HOME;
		t.after(() => {
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdgConfig;
		});
		// PANCODE_CONFIG_DIR points to isolated.dir/config while the default XDG store lives under scratchHome/.config/pancode.
		const defaultCreds =
			process.platform === "darwin"
				? join(scratchHome, "Library", "Application Support", "pancode", "config", "credentials.yaml")
				: process.platform === "win32"
					? join(scratchHome, "AppData", "Roaming", "pancode", "config", "credentials.yaml")
					: join(scratchHome, ".config", "pancode", "credentials.yaml");
		mkdirSync(join(defaultCreds, ".."), { recursive: true });
		writeFileSync(defaultCreds, "anthropic:\n  apiKey: CANARY_DEFAULT_XDG_SECRET\n", { mode: 0o600 });

		ok(workerSecretPaths(scratchHome).includes(defaultCreds), "workerSecretPaths includes default XDG credentials.yaml");
		const masks = workerSandboxMasks();
		ok(
			masks.some((m) => m.path === defaultCreds && m.kind === "file"),
			"workerSandboxMasks masks default XDG credentials.yaml",
		);

		// A second mount exposing the same default credentials path gains an alias mask too.
		const mirror = join(scratchHome, "mirror");
		const aliasedCreds = join(mirror, ".config", "pancode", "credentials.yaml");
		mkdirSync(join(aliasedCreds, ".."), { recursive: true });
		writeFileSync(aliasedCreds, "canary\n");
		const mountinfo = join(scratchHome, "mountinfo");
		writeFileSync(
			mountinfo,
			[`30 1 8:1 /x ${scratchHome} rw - ext4 /dev/sda rw`, `31 1 8:1 /x ${mirror} rw - ext4 /dev/sda rw`].join("\n"),
		);
		const aliased = withMountAliases(
			masks.filter((m) => m.path === defaultCreds),
			mountinfo,
			[mirror],
		);
		ok(!(aliased instanceof Error));
		if (!(aliased instanceof Error) && process.platform === "linux") {
			ok(
				aliased.some((m) => m.path === aliasedCreds && m.kind === "file"),
				"mount alias of default XDG credentials.yaml is also masked",
			);
		}

		const availability = sandboxAvailability();
		if (availability.available && availability.backend === "bwrap") {
			const workspace = realpathSync(mkdtempSync(join(tmpdir(), "pancode-default-xdg-ws-")));
			const plan = planMainSandboxSpawn(
				mainSandboxPolicy({ workspace, scratchRoots: [] }),
				{ argv: ["/bin/sh", "-c", `cat ${JSON.stringify(defaultCreds)}`] },
				workspace,
				availability,
			);
			strictEqual(plan.kind, "sandboxed");
			if (plan.kind === "sandboxed") {
				const maskIdx = plan.args.indexOf(defaultCreds);
				ok(
					maskIdx >= 2 && plan.args[maskIdx - 2] === "--ro-bind-try" && plan.args[maskIdx - 1] === "/dev/null",
					"bwrap binds /dev/null over the default XDG credentials.yaml",
				);
				const res = spawnSync(plan.file, plan.args, { encoding: "utf8" });
				ok(!res.stdout.includes("CANARY_DEFAULT_XDG_SECRET"), "canary must not leak from default XDG credentials.yaml");
				ok(
					(res.status === 0 && res.stdout === "") || (res.status !== 0 && /Permission denied/u.test(res.stderr)),
					`expected /dev/null mask (empty or EACCES on nodev), got status=${res.status} stdout=${JSON.stringify(res.stdout)} stderr=${JSON.stringify(res.stderr)}`,
				);
			}
		}
	});
});

const SEED = 0x5eed;
const DOCUMENTS = 60;
const CHUNKINGS = 6;

// Secrets draw on letters nothing else in the corpus uses, so one leaked character is enough to fail a frame.
const SECRET_LETTERS = /[ZQXJΩЖ😀]/gu;

const BOUNDARIES = [" ", "\n", "\t", "\r\n", "/", "@", "\u00a0", "\u3000", "\u2003"];

const CORPUS = [
	"https://user:ZQXJ@github.com/x",
	"http://u:ZQ:XJ@h",
	"https://u:ZQXJ:@h",
	"HTTPS://u:ZQXJ@h",
	"git+https://u:ZQXJ@h/r.git",
	'https://u:Z)Q,X"J@h',
	"https://u:ΩЖZ@h/p",
	"https://u:😀ZQ@h",
	"https://u:ZQ@XJ@h",
	"https://a:b,https://c:ZQXJ@h",
	"https://u:ZQXJ@h:8443/p",
	"https://u:ZQXJ",
	"--token\nZQXJ next",
	"deploy --token ZQXJsecret tail",
	"https://u:$TOKEN@h",
	"https://ghp_x@github.com/r",
	"https://ghp_x:ZQXJ@github.com/r",
	"https://ghp_ZQXJZQXJZQXJZQXJZQXJZQXJ@github.com/r",
	"https://glpat-ZQXJZQXJZQXJ:x-oauth@gitlab.com/r",
	"https://:ZQXJ@h",
	"https://u:ZQ/XJ@h",
	"ssh://u:ZQ/XJ@h/p",
	"postgres://u:ZQXJ@h/db",
	"redis://:ZQXJ@h:6379",
	"mongodb+srv://u:ZQXJ@c.example.net/db",
	"http://$HOST:$PORT/api tail",
	"redis://localhost:6379/0",
	"--token ZQXJ next",
	"--token=ZQXJ",
	"API_KEY=ZQXJ;x",
	"KEY=https://u:ZQXJ@h",
	"https://h/p?token=ZQXJ&y=1",
	"https://h:1?token=ZQXJ#f",
	"curl -u x https://a:ZQXJ@h/p -H y",
	"[link](https://u:ZQXJ@h/p)",
	"`https://u:ZQXJ@h`",
	"<https://u:ZQXJ@h>",
	'"https://u:ZQXJ@h"',
	"https://example.com/a/b?x=1#f",
	"http://localhost:8080/health",
	"http://localhost:8080",
	"http://[::1]:8080/",
	"https://h:443 next",
	"see https:// and http:// in prose",
	"scheme https: only",
	"a:b c:d",
	"time 10:30:45",
	"[l](http://h:80/x) after",
	"(http://h:80), then",
	"日本語 https://例え.jp:8080/パス 次",
	"https://例え.jp:8080。次の文",
	"# heading\n\n- **bold** text ok\n",
	'{"url":"https://example.com","email":"a@b.com"}',
	'{"a":"http://h:8080","b":"me@corp.com"}',
	'{"a":"https://u:ZQXJ@h/x","b":"me@corp.com"}',
	'{"a":"https://h/?token=ZQXJ","b":"me@corp.com"}',
	'{\\"a\\":\\"http://h:8080\\",\\"b\\":\\"me@corp.com\\"}',
	"https://me@corp.com:ZQXJ@host/",
	"https://me@corp.com:ZQ:XJ@host",
	"ssh://git@host:2222/path@tag",
	...BOUNDARIES.map((boundary) => `http://h:8080${boundary}tail`),
];

function random(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = state;
		mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

/**
 * The stated contract, written apart from the code. In the last token, the first URL that can still hold a password shows
 * through its first colon, or its last `@`. A numeric port ahead of `/`, an `@` that closed an authority, or a `"` closing a
 * string settles a URL.
 */
function expectedFrame(prefix: string): string {
	const token = /\S*$/u.exec(prefix)?.[0] ?? "";
	const base = prefix.length - token.length;
	for (const match of token.matchAll(/(?<=[a-z0-9+.-]):\/\//giu)) {
		const start = match.index + 3;
		const rest = token.slice(start);
		const cut = (end: number) => redactSecretString(prefix.slice(0, base + start + end));
		const lastAt = rest.lastIndexOf("@");
		if (/"[,:;}\])>\\]/u.test(rest)) continue;
		if (/^(?:gh[pousr]_|github_pat_|glpat-)[^/]*$/iu.test(rest)) return cut(lastAt + 1);
		if (/^[^/:[]*:[^/]*@[^/]*$/u.test(rest)) return cut(lastAt + 1);
		if (/^[^/:[]*:[^/@]*$/u.test(rest)) return cut(rest.indexOf(":") + 1);
		if (/^[^/@:[]*:(?!\d*\/)[^/@]*\//u.test(rest)) return cut(lastAt >= 0 ? lastAt + 1 : rest.indexOf(":") + 1);
	}
	return redactSecretString(prefix);
}

function leaked(frame: string, oneShot: string): string[] {
	const shown = new Set(oneShot.match(SECRET_LETTERS) ?? []);
	return (frame.match(SECRET_LETTERS) ?? []).filter((letter) => !shown.has(letter));
}

function cuts(next: () => number, length: number): number[] {
	const points = new Set<number>([length]);
	const count = Math.floor(next() * 12);
	for (let index = 0; index < count; index += 1) points.add(1 + Math.floor(next() * length));
	return [...points].sort((a, b) => a - b);
}

function document(next: () => number): string {
	const parts: string[] = [];
	const count = 1 + Math.floor(next() * 5);
	for (let index = 0; index < count; index += 1) {
		parts.push(CORPUS[Math.floor(next() * CORPUS.length)] ?? "");
		parts.push(["", " ", "\n", " and "][Math.floor(next() * 4)] ?? "");
	}
	return parts.join("");
}

function checkStream(text: string, points: readonly number[], context: string): void {
	const oneShot = redactSecretString(text);
	const projection = new RedactedStringProjection();
	const worker = new WorkerAnswerProjection();
	const workerOneShot = safeWorkerAnswerText(text);
	for (const point of points) {
		const prefix = text.slice(0, point);
		const frame = projection.project(prefix);
		const where = `${context} at ${point} of ${JSON.stringify(text)}`;
		strictEqual(frame, expectedFrame(prefix), where);
		strictEqual(redactStreamingSecretString(prefix), frame, where);
		strictEqual(leaked(frame, oneShot).join(""), "", where);
		strictEqual(leaked(worker.project(prefix, false), workerOneShot).join(""), "", `worker ${where}`);
	}
	strictEqual(projection.project(text, true), oneShot, `${context} final of ${JSON.stringify(text)}`);
	strictEqual(worker.project(text, true), workerOneShot, `worker ${context} final of ${JSON.stringify(text)}`);
}

function assistantPanel(style?: "detailed"): ChatPanel {
	const panel = createChatPanel({ now: () => 1_000, ...(style ? { getOutputStyle: () => style } : {}) });
	panel.applyEvent({ type: "message_start", message: { role: "assistant" } } as never);
	return panel;
}

function addThinking(panel: ChatPanel, delta: string, partialThinking = "x") {
	panel.applyEvent({ type: "thinking_delta", contentIndex: 0, delta, partialThinking });
}

function openThinkingPanel(text: string, style?: "detailed"): ChatPanel {
	const panel = assistantPanel(style);
	addThinking(panel, text);
	return panel;
}

describe("URL userinfo hold", () => {
	beforeEach(async (t) => {
		await isolatePancodeEnvForTest(t, "url-userinfo-hold-");
	});

	test("every chunking of the corpus streams to the one-shot output without showing a secret early", () => {
		const next = random(SEED);
		const inputs = [...CORPUS, ...Array.from({ length: DOCUMENTS }, () => document(next))];
		for (const text of inputs) {
			const everyUnit = Array.from({ length: text.length }, (_, index) => index + 1);
			checkStream(text, everyUnit, `seed ${SEED} one-unit`);
			for (let chunking = 0; chunking < CHUNKINGS; chunking += 1) {
				checkStream(text, cuts(next, text.length), `seed ${SEED} chunking ${chunking}`);
			}
		}
	});

	test("one-shot redaction hides the whole password of every userinfo shape", () => {
		for (const [text, redacted] of [
			["https://:ZQXJ@h", "https://:[redacted]@h"],
			["https://u:ZQ:XJ@h", "https://u:[redacted]@h"],
			["https://u:ZQ@XJ@h", "https://u:[redacted]@h"],
			["https://u:ZQ@XJ@h:8443/p", "https://u:[redacted]@h:8443/p"],
			["https://u:ZQ@h/a@b", "https://u:[redacted]@h/a@b"],
			["https://a:ZQ@h,https://b:XJ@h", "https://a:[redacted]@h,https://b:[redacted]@h"],
			["https://u:ZQ/XJ@h", "https://u:[redacted]@h"],
			["postgres://u:ZQ@h/db", "postgres://u:[redacted]@h/db"],
			["redis://:ZQ@h:6379", "redis://:[redacted]@h:6379"],
			["mongodb+srv://u:ZQ@c.example.net", "mongodb+srv://u:[redacted]@c.example.net"],
			["ssh://u:ZQ@h", "ssh://u:[redacted]@h"],
			["jdbc:mysql://u:ZQ@h:3306/db", "jdbc:mysql://u:[redacted]@h:3306/db"],
			["https://ZQXJ0ZQXJZQXJZQXJZQXJZ@github.com/r", "https://[redacted]@github.com/r"],
			["https://glpat-ZQXJZQXJZQXJ:ZQ@gitlab.com/r", "https://[redacted]:[redacted]@gitlab.com/r"],
			["https://me@corp.com:ZQXJ@host/", "https://me@corp.com:[redacted]@host/"],
			['https://u:Z)Q,X"J@h', "https://u:[redacted]@h"],
			['https://u:ZQ"@h', "https://u:[redacted]@h"],
		] as const) {
			strictEqual(redactSecretString(text), redacted);
			strictEqual(redactSecretString(redacted), redacted);
			const tally = createRedactionTally();
			const evidence = redactSecretsText(text, tally);
			strictEqual(leaked(evidence, "").join(""), "", text);
			strictEqual(redactSecretsText(evidence, tally), evidence);
		}
	});

	test("a long open thinking stream hides a secret a line break parts from its name in every frame", () => {
		const prose = "The parser reads each token and checks the cache before it wraps a row.\n";
		const leads = [
			"pass --token\nZQXJZQXJ more",
			"Authorization:\nBearer ZQXJ1ZQXJ next",
			"the cookie:\nZQXJZQXJZQXJ next",
			"curl -s https://h\n-u alice:ZQXJZQXJ next",
			"sshpass\n-p ZQXJZQXJ x",
		];
		const text = leads.map((lead) => `${prose.repeat(30)}${lead}\n`).join("");
		const streamed = openThinkingPanel("");
		for (let at = 0; at < text.length; at += 13) {
			addThinking(streamed, text.slice(at, at + 13));
			const rows = streamed.render(120);
			strictEqual(rows.map(stripTerminalSequences).join("\n").match(SECRET_LETTERS), null, `at ${at}`);
			// The rail reuses rows from earlier deltas, so it must match one drawn from the whole text at once.
			deepStrictEqual(rows, openThinkingPanel(text.slice(0, at + 13)).render(120), `at ${at}`);
		}
	});

	test("the evidence redactor hides the same URL text as display redaction", () => {
		const forms = [
			"https://user:ZQXJ@github.com/x",
			"HTTP://u:ZQ:XJ@h",
			"https://u:ZQXJ:@h",
			"git+https://u:Z)Q@h/r.git",
			"https://u:ZQ@XJ@h",
			"https://u:ΩЖ@h:8443/p",
			"https://u:$TOKEN@h",
			"https://ghp_x@github.com/r",
			"https://:ZQXJ@h",
			"https://u:ZQ/XJ@h",
			"http://localhost:8080/health",
			"postgres://u:ZQXJ@h",
		];
		for (const form of forms) {
			const shown = redactSecretsText(form, createRedactionTally());
			strictEqual(shown.replace("[redacted:url-userinfo]", "[redacted]"), redactSecretString(form), form);
		}
	});
});

describe("URL credential surfaces", () => {
	test("both redactors and worker refusals hide command, header and token credential shapes", () => {
		const awsKeyId = `ASIA${"A".repeat(16)}`;
		const cases = [
			"curl -u alice:Hunter2pass https://x",
			"curl -H 'Cookie: session=abc123def456ghi' https://x",
			"sshpass -p Hunter2pass ssh host",
			"docker login -u bob -p Hunter2pass reg",
			`echo npm_${"a".repeat(36)}`,
			`echo hf_${"a".repeat(34)}`,
			`echo sk_live_${"a".repeat(24)}`,
			`echo ${awsKeyId}`,
			"curl https://acct.blob.core.windows.net/c/b?sv=2020&sig=abcdEFGH1234xyz",
		];
		const secrets = ["Hunter2pass", "abc123def456ghi", "a".repeat(20), awsKeyId, "abcdEFGH1234xyz"];
		for (const text of cases) {
			// Display redaction leaves value shapes to evidence redaction; it hides the command, header and URL shapes.
			const display = /^curl|sshpass|docker/u.test(text) ? [redactSecretString(text)] : [];
			const shown = [
				...display,
				redactSecretsText(text, createRedactionTally()),
				describeWorkerRefusal({ tool: "bash", args: { command: "x" } }, {
					kind: "block",
					policy: { command: text },
				} as never).command,
			];
			for (const out of shown) for (const secret of secrets) ok(!out.includes(secret), `${out} leaks ${secret}`);
		}
	});
});
