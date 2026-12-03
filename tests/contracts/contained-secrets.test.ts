// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runBashCommand } from "../../src/core/bash-exec.js";
import { pdeathsigHelperPath, sandboxAvailability } from "../../src/core/sandbox/availability.js";
import { buildBwrapInvocation } from "../../src/core/sandbox/bwrap.js";
import {
	holdsNamedCredential,
	mainSandboxEnvPolicy,
	sandboxEnvPolicy,
	scrubSandboxEnv,
} from "../../src/core/sandbox/env-scrub.js";
import { mainSandboxPolicy, planMainSandboxSpawn } from "../../src/core/sandbox/main-session.js";
import { withMountAliases } from "../../src/core/sandbox/mount-aliases.js";
import {
	discoverSecretMasks,
	invalidateWorkspaceSecretScans,
	isSecretPath,
} from "../../src/core/sandbox/secret-files.js";
import { signalSandboxPayload } from "../../src/core/sandbox/signal.js";
import { resolveWorkerSandboxSpec } from "../../src/core/sandbox/worker-policy.js";
import {
	composeWorkerSandboxInvocation,
	planAncestorWorktreeRestriction,
	workerSandboxMasks,
	workerSpawnMasks,
} from "../../src/core/sandbox/worker-process.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import {
	HOME_SECRET_RELATIVE_PATHS,
	WORKSPACE_SECRET_PATHS,
	workerSecretPaths,
} from "../../src/lib/secrets/secret-paths.js";
import { bashTool } from "../../src/tools/bash.js";
import { createRegistry } from "../../src/tools/registry.js";
import { verifyTool } from "../../src/tools/verify/index.js";
import { writeTool } from "../../src/tools/write.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

// Every value below is a fake the test sets itself, built from parts so secret scanners do not read it as a leak.
const PEM_LABEL = ["PRIVATE", "KEY"].join(" ");
const FAKE_PRIVATE_KEY = `-----BEGIN ${PEM_LABEL}-----\nZmFrZQ==\n-----END ${PEM_LABEL}-----\n`;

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
		["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "fixture"],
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

test("a secret an enclosing sandbox already bound /dev/null over gains no aliases, so /dev/null stays writable", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-mount-aliases-")));
	mkdirSync(join(root, "b"));
	writeFileSync(join(root, "b", "secret"), "");
	// /dev/zero stands in for a secret path that a nested launch sees as the enclosing sandbox's devtmpfs /null bind.
	const mountinfo = join(root, "mountinfo");
	writeFileSync(
		mountinfo,
		[
			"20 1 0:6 / /dev rw - devtmpfs none rw",
			"21 20 0:6 /null /dev/null rw - devtmpfs none rw",
			"22 20 0:6 /null /dev/zero rw - devtmpfs none rw",
			`30 1 8:1 /x ${join(root, "a")} rw - ext4 /dev/sda rw`,
			`31 1 8:1 /x ${join(root, "b")} rw - ext4 /dev/sda rw`,
		].join("\n"),
	);
	const masks = [
		{ path: "/dev/zero", kind: "file" as const },
		{ path: join(root, "a", "secret"), kind: "file" as const },
	];
	// The real file's second mount is still an alias; the device's other binds are not.
	deepStrictEqual(withMountAliases(masks, mountinfo), [...masks, { path: join(root, "b", "secret"), kind: "file" }]);
});

// C-38: on WSL2 every home secret also had a /dev/null bind under /mnt/wslg/distro, a second mount of the root.
test("a second mount of the root holding no run root is masked once as a directory instead of per secret", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-mount-rootview-")));
	const distro = join(root, "distro");
	mkdirSync(join(distro, "home", "u"), { recursive: true });
	const mountinfo = join(root, "mountinfo");
	writeFileSync(
		mountinfo,
		["1 0 8:48 / / rw - ext4 /dev/sdd rw", `40 1 8:48 / ${distro} rw - ext4 /dev/sdd rw`].join("\n"),
	);
	const secret = join(root, "secret.json");
	writeFileSync(secret, "{}");
	mkdirSync(join(distro, root), { recursive: true });
	writeFileSync(join(distro, secret), "{}");
	const masks = [{ path: secret, kind: "file" as const }];
	deepStrictEqual(withMountAliases(masks, mountinfo, ["/w"]), [...masks, { path: distro, kind: "directory" }]);
	// A view that holds a run root stays visible, and each secret in it keeps its own mask.
	deepStrictEqual(withMountAliases(masks, mountinfo, [join(distro, "home", "u")]), [
		...masks,
		{ path: join(distro, secret), kind: "file" },
	]);
});

test("deleted bind-mount aliases ending in //deleted are skipped while live directories named deleted stay masked", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-mount-deleted-")));
	const home = join(root, "home");
	const deletedMount = join(root, "mnt-gone");
	const liveMount = join(root, "mnt-live");
	mkdirSync(home);
	mkdirSync(deletedMount);
	mkdirSync(liveMount);
	const mountinfo = join(root, "mountinfo");
	writeFileSync(
		mountinfo,
		[
			"1 0 8:48 / / rw - ext4 /dev/sdd rw",
			`332 1 8:48 ${home}/gone//deleted ${deletedMount} rw - ext4 /dev/sdd rw`,
			`333 1 8:48 ${home}/deleted ${liveMount} rw - ext4 /dev/sdd rw`,
		].join("\n"),
	);
	const masks = [{ path: home, kind: "directory" as const }];
	deepStrictEqual(withMountAliases(masks, mountinfo), [...masks, { path: liveMount, kind: "directory" }]);
});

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

test("a masked launch's command group sits one level below the launcher when /bin/sh is bash", async (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-bwrap-depth-")));
	const fake = fakeBwrap(root);
	const ready = join(root, "ready");
	const script = `trap 'echo got-term > ${root}/term; exit 0' TERM; echo $$ > ${ready}; while :; do sleep 0.05; done`;
	const { args } = buildBwrapInvocation(fakeSpec(root, script), fake);
	// bash run as sh keeps a forked process for a command substitution unless the launcher execs bwrap there.
	const child = spawn("/bin/bash", args, { argv0: "sh", stdio: "ignore", env: { ...process.env, MODE: "signal" } });
	const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
	t.after(() => {
		try {
			process.kill(-Number(readFileSync(ready, "utf8")), "SIGKILL");
		} catch {}
		child.kill("SIGKILL");
	});
	for (let i = 0; i < 400 && !existsSync(ready); i++) await new Promise((resolve) => setTimeout(resolve, 25));
	ok(existsSync(ready), "the command started");
	ok(child.pid !== undefined && signalSandboxPayload(child.pid, "SIGTERM"), "the command's group was found");
	strictEqual(await exited, 0);
	strictEqual(readFileSync(join(root, "term"), "utf8"), "got-term\n");
});

test("under bwrap a masked launch's timeout and abort still reach the command through the launcher shell", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const isolated = await isolatePancodeEnv("pancode-masked-launch-signal-");
	t.after(() => isolated.restore());
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-masked-launch-")));
	writeFileSync(join(cwd, ".env"), "API=fake\n");
	const shellSandbox = mainSandboxPolicy({ workspace: cwd, scratchRoots: [] });
	const plan = planMainSandboxSpawn(shellSandbox, { argv: ["/bin/true"] }, cwd);
	ok(plan.kind === "sandboxed" && plan.file === "/bin/sh", "a launch with masks goes through the launcher");
	const command = (marker: string) =>
		`trap 'echo got-term > ${marker}; exit 0' TERM; echo ready; while :; do sleep 0.1; done`;
	const timedOut = await runBashCommand(command(join(cwd, "timeout.txt")), { cwd, shellSandbox, timeoutMs: 3000 });
	strictEqual(timedOut.timedOut, true);
	ok(existsSync(join(cwd, "timeout.txt")), "the timeout's SIGTERM reached the command");
	const controller = new AbortController();
	const aborted = await runBashCommand(command(join(cwd, "abort.txt")), {
		cwd,
		shellSandbox,
		signal: controller.signal,
		onOutput: (_target, text) => {
			if (text.includes("ready")) controller.abort();
		},
	});
	strictEqual(aborted.aborted, true);
	ok(existsSync(join(cwd, "abort.txt")), "the abort's SIGTERM reached the command");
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

test("a root inside another root still walks its untracked directories for secrets", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-enclosed-")));
	const root = join(scratch, "ws");
	mkdirSync(join(root, "config"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "config", ".env"), "API=fake\n");

	const scan = discoverSecretMasks({ workspaceRoots: [root], scratchRoots: [scratch] });
	deepStrictEqual(
		scan.masks.map((mask) => mask.path),
		[join(root, "config", ".env")],
	);
});

test("task worktrees nested in a checkout past the walk budget leave its .env and their own secrets masked", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-worktrees-")));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
	git("init", "-q");
	for (let dir = 0; dir < 1_050; dir++) {
		mkdirSync(join(root, "src", `d${dir}`), { recursive: true });
		writeFileSync(join(root, "src", `d${dir}`, "f.txt"), "x\n");
	}
	writeFileSync(join(root, ".gitignore"), ".env\n.pancode/\n");
	git("add", "-A");
	git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
	// Two checkouts of 1,050 directories under `.pancode/` exceed one root's 2,000-directory walk.
	for (const run of ["run-a", "run-b"]) git("worktree", "add", "-q", join(root, ".pancode", "worktrees", run), "HEAD");
	writeFileSync(join(root, ".env"), "API=fake\n");
	writeFileSync(join(root, ".pancode", "worktrees", "run-b", ".env"), "API=fake\n");

	const scan = discoverSecretMasks({ workspaceRoots: [root] });
	strictEqual(scan.capped, false);
	deepStrictEqual(scan.masks.map((mask) => mask.path.slice(root.length + 1)).sort(), [
		".env",
		".pancode/worktrees/run-b/.env",
	]);
});

test("each scan reads a repository's linked worktrees afresh and once for all its roots", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-linked-")));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
	git("init", "-q");
	git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-qm", "b");
	// Past `root`'s walk depth, so only a scan with the tree as a root of its own masks the secret.
	const addTree = (run: string): string => {
		const dir = join(root, ".pancode", "worktrees", run);
		git("worktree", "add", "-q", dir, "HEAD");
		mkdirSync(join(dir, "a", "b", "c"), { recursive: true });
		writeFileSync(join(dir, "a", "b", "c", ".env"), "API=fake\n");
		return join(dir, "a", "b", "c", ".env");
	};
	const expected = [addTree("run-a"), addTree("run-b")];
	// run-a reads the list first, and `root` still takes run-b from it; run-c, added between scans, is in the next.
	const roots = [join(root, ".pancode", "worktrees", "run-a"), root];
	const masked = () => discoverSecretMasks({ workspaceRoots: roots }).masks.map((mask) => mask.path);
	deepStrictEqual(masked().sort(), expected.sort());
	expected.push(addTree("run-c"));
	deepStrictEqual(masked().sort(), expected.sort());
});

test("a scratch root's flat cache directory of 25,000 files is read whole and the secrets beside it stay masked", () => {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-busy-")));
	mkdirSync(join(scratch, "tsx-1000"));
	for (let file = 0; file < 25_000; file++) writeFileSync(join(scratch, "tsx-1000", `${file}`), "");
	for (const run of ["run-a", "run-b"]) {
		mkdirSync(join(scratch, run, "config"), { recursive: true });
		writeFileSync(join(scratch, run, "config", "credentials.json"), "{}\n");
	}

	const scan = discoverSecretMasks({ workspaceRoots: [], scratchRoots: [scratch] });
	deepStrictEqual(scan.cappedRoots, []);
	deepStrictEqual(scan.masks.map((mask) => mask.path.slice(scratch.length + 1)).sort(), [
		"run-a/config/credentials.json",
		"run-b/config/credentials.json",
	]);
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

test("a workspace scan is reused past 10 s while the git index is unchanged, and redone once it changes", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-index-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "sub"));
	writeFileSync(join(root, "sub", "a.txt"), "a\n");
	execFileSync("git", ["add", "sub/a.txt"], { cwd: root });
	const t0 = 1_000_000;
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0).masks.length, 0);
	// A deep untracked secret leaves the top directory and the index alone.
	writeFileSync(join(root, "sub", "x.pem"), FAKE_PRIVATE_KEY);
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 20_000).masks.length, 0);
	writeFileSync(join(root, "sub", "b.txt"), "b\n");
	execFileSync("git", ["add", "sub/b.txt"], { cwd: root });
	deepStrictEqual(
		discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 21_000).masks.map((mask) =>
			mask.path.slice(root.length + 1),
		),
		["sub/x.pem"],
	);
	// Past the stable-index ceiling the scan is redone anyway.
	writeFileSync(join(root, "sub", "y.pem"), FAKE_PRIVATE_KEY);
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 82_000).masks.length, 2);
});

test("scoped secret scan invalidation clears own and nested roots while siblings keep their cache", () => {
	const [own, sibling] = ["own", "sib"].map((tag) => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), `pancode-secret-${tag}-`)));
		execFileSync("git", ["init", "-q"], { cwd: dir });
		execFileSync("git", ["config", "user.email", "t@t"], { cwd: dir });
		execFileSync("git", ["config", "user.name", "t"], { cwd: dir });
		mkdirSync(join(dir, "sub"));
		writeFileSync(join(dir, "sub", "a.txt"), "a\n");
		execFileSync("git", ["add", "sub/a.txt"], { cwd: dir });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
		return dir;
	}) as [string, string];
	const nested = join(own, ".pancode", "worktrees", "t1");
	mkdirSync(join(own, ".pancode", "worktrees"), { recursive: true });
	execFileSync("git", ["worktree", "add", "-q", "-b", "t1", nested], { cwd: own });
	const t0 = 1_500_000;
	strictEqual(discoverSecretMasks({ workspaceRoots: [own, sibling] }, [], t0).masks.length, 0);
	writeFileSync(join(own, "sub", "own.pem"), FAKE_PRIVATE_KEY);
	writeFileSync(join(nested, "sub", "nested.pem"), FAKE_PRIVATE_KEY);
	writeFileSync(join(sibling, "sub", "sib.pem"), FAKE_PRIVATE_KEY);
	invalidateWorkspaceSecretScans([own]);
	deepStrictEqual(
		discoverSecretMasks({ workspaceRoots: [own, sibling] }, [], t0 + 1_000)
			.masks.map((m) => m.path)
			.sort(),
		[join(nested, "sub", "nested.pem"), join(own, "sub", "own.pem")].sort(),
	);
});

test("workerSpawnMasks hides disjoint siblings whole without scanning them, hides ancestor mainWorkTree via readRestriction, and keeps strict own-root scanning", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-worker-bounds-")));
	const mainRepo = join(root, "main");
	mkdirSync(mainRepo, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: mainRepo });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd: mainRepo });
	execFileSync("git", ["config", "user.name", "t"], { cwd: mainRepo });
	writeFileSync(join(mainRepo, "README.md"), "ok\n");
	execFileSync("git", ["add", "README.md"], { cwd: mainRepo });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
	writeFileSync(join(mainRepo, ".env"), "MAIN_SECRET=main\n");

	const wt = join(root, "wt-outside");
	const wtSibling = join(root, "wt-sibling");
	const wtNested = join(mainRepo, ".pancode", "worktrees", "nested");
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt", wt], { cwd: mainRepo });
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-sibling", wtSibling], { cwd: mainRepo });
	mkdirSync(join(mainRepo, ".pancode", "worktrees"), { recursive: true });
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-nested", wtNested], { cwd: mainRepo });
	writeFileSync(join(wt, ".env"), "OWN_SECRET=wt\n");
	writeFileSync(join(wtNested, ".env"), "NESTED_SECRET=nested\n");
	// Populate >512 secrets in the disjoint sibling; it is masked whole in O(1) without scanning.
	for (let i = 0; i < 600; i += 1) {
		mkdirSync(join(wtSibling, `s${i}`), { recursive: true });
		writeFileSync(join(wtSibling, `s${i}`, ".env"), `S=${i}\n`);
	}

	const wtSpec = resolveWorkerSandboxSpec({
		mode: "auto",
		cwd: wt,
		taskWorktree: { path: wt, branch: "wt" },
		readOnly: false,
		writeBoundaries: [],
		network: false,
	});
	ok(wtSpec !== undefined);
	const commonDir = join(mainRepo, ".git");

	// (a) Disjoint unrelated sibling worktrees are masked whole as read-only directory masks in O(1)
	// without secret-scanning them (even when git ls-files would fail in sibling/main checkouts).
	const shimDir = join(root, "shim");
	const scanLog = join(root, "git-ls-files.log");
	mkdirSync(shimDir);
	const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
	writeFileSync(
		join(shimDir, "git"),
		[
			"#!/bin/sh",
			'case "$*" in *ls-files*)',
			`	printf '%s\\n' "$PWD" >> ${JSON.stringify(scanLog)}`,
			`	if [ "$PWD" = ${JSON.stringify(wtSibling)} ] || [ "$PWD" = ${JSON.stringify(mainRepo)} ] || [ "$PWD" = ${JSON.stringify(wtNested)} ]; then`,
			'		echo "dubious ownership" >&2; exit 128',
			"	fi",
			"	;; esac",
			`exec ${JSON.stringify(realGit)} "$@"`,
		].join("\n"),
		{ mode: 0o755 },
	);
	const prevPath = process.env.PATH ?? "";
	process.env.PATH = `${shimDir}:${prevPath}`;
	try {
		invalidateWorkspaceSecretScans();
		const masks = workerSpawnMasks(wtSpec, "bwrap", wt);
		deepStrictEqual(
			masks.filter((m) => m.path === wtSibling),
			[{ path: wtSibling, kind: "directory", readOnly: true }],
		);
		deepStrictEqual(
			masks.filter((m) => m.path === wtNested),
			[{ path: wtNested, kind: "directory", readOnly: true }],
		);
		strictEqual(
			masks.filter((m) => m.path.startsWith(`${wtSibling}/`)).length,
			0,
			"disjoint sibling is not secret-scanned file-by-file",
		);
		strictEqual(
			masks.filter((m) => m.path.startsWith(`${wtNested}/`)).length,
			0,
			"disjoint nested sibling is not secret-scanned file-by-file",
		);
		strictEqual(
			masks.filter((m) => m.path === mainRepo || (m.path.startsWith(`${mainRepo}/`) && m.path !== wtNested)).length,
			0,
			"ancestor mainWorkTree is neither secret-scanned nor masked whole as a disjoint mask",
		);
		ok(
			masks.some((m) => m.path === join(wt, ".env") && m.kind === "file"),
			"own worktree secrets remain masked",
		);
		const scannedDirs = readFileSync(scanLog, "utf8").trim().split("\n").filter(Boolean);
		ok(scannedDirs.includes(wt), "own worktree was scanned");
		ok(!scannedDirs.includes(wtSibling), "disjoint sibling was not scanned");
		ok(!scannedDirs.includes(wtNested), "disjoint nested sibling was not scanned");
		ok(!scannedDirs.includes(mainRepo), "ancestor mainWorkTree was not scanned");
	} finally {
		process.env.PATH = prevPath;
	}

	// (b) Ancestor mainWorkTree containing commonDir (or both commonDir and a nested worktree) is hidden
	// via composeWorkerSandboxInvocation readRestriction.hidden with kept subtrees in readRestriction.exposed.
	const seatbeltAvail = {
		available: true,
		backend: "seatbelt" as const,
		executable: "/usr/bin/sandbox-exec",
		reason: null,
	};
	const bwrapAvail = { available: true, backend: "bwrap" as const, executable: "/usr/bin/bwrap", reason: null };
	const outsideSeatbelt = composeWorkerSandboxInvocation(wtSpec, { argv: ["/bin/true"] }, wt, seatbeltAvail, []);
	ok(outsideSeatbelt !== null);
	ok(outsideSeatbelt.args.includes(`HIDDEN_DIR_0=${mainRepo}`), outsideSeatbelt.args.join(" "));
	ok(
		outsideSeatbelt.args.some((arg) => arg.startsWith("SHOWN_ROOT_") && arg.endsWith(`=${commonDir}`)),
		"commonDir is exposed when mainWorkTree is hidden",
	);

	const nestedSpec = resolveWorkerSandboxSpec({
		mode: "auto",
		cwd: wtNested,
		taskWorktree: { path: wtNested, branch: "wt-nested" },
		readOnly: false,
		writeBoundaries: [],
		network: false,
	});
	ok(nestedSpec !== undefined);
	const nestedSeatbelt = composeWorkerSandboxInvocation(
		nestedSpec,
		{ argv: ["/bin/true"] },
		wtNested,
		seatbeltAvail,
		[],
	);
	ok(nestedSeatbelt !== null);
	ok(nestedSeatbelt.args.includes(`HIDDEN_DIR_0=${mainRepo}`), nestedSeatbelt.args.join(" "));
	ok(
		nestedSeatbelt.args.some((arg) => arg.startsWith("SHOWN_ROOT_") && arg.endsWith(`=${commonDir}`)),
		"commonDir is exposed for a nested worktree",
	);
	ok(
		nestedSeatbelt.args.some((arg) => arg.startsWith("SHOWN_ROOT_") && arg.endsWith(`=${wtNested}`)),
		"nested worktree is exposed inside hidden mainWorkTree",
	);

	if (process.platform === "linux") {
		const hasFlagPair = (args: ReadonlyArray<string>, flag: string, value: string): boolean =>
			args.some((arg, idx) => arg === flag && args[idx + 1] === value);
		const hasRoBind = (args: ReadonlyArray<string>, target: string): boolean =>
			args.some((arg, idx) => arg === "--ro-bind-try" && args[idx + 1] === target && args[idx + 2] === target);

		const outsideBwrap = composeWorkerSandboxInvocation(wtSpec, { argv: ["/bin/true"] }, wt, bwrapAvail, []);
		ok(outsideBwrap !== null);
		ok(hasFlagPair(outsideBwrap.args, "--tmpfs", mainRepo), "bwrap hides ancestor mainWorkTree");
		ok(hasRoBind(outsideBwrap.args, commonDir), "bwrap exposes commonDir inside hidden mainWorkTree");
		ok(hasFlagPair(outsideBwrap.args, "--remount-ro", mainRepo), "bwrap remounts hidden mainWorkTree read-only");

		const nestedBwrap = composeWorkerSandboxInvocation(nestedSpec, { argv: ["/bin/true"] }, wtNested, bwrapAvail, []);
		ok(nestedBwrap !== null);
		ok(hasFlagPair(nestedBwrap.args, "--tmpfs", mainRepo), "bwrap hides ancestor mainWorkTree for nested worktree");
		ok(hasRoBind(nestedBwrap.args, commonDir), "bwrap exposes commonDir for nested worktree");
		ok(hasRoBind(nestedBwrap.args, wtNested), "bwrap exposes nested worktree inside hidden mainWorkTree");
		ok(hasFlagPair(nestedBwrap.args, "--remount-ro", mainRepo), "bwrap remounts hidden mainWorkTree read-only");
	}

	// (c) Own-root secret scanning still works strictly (including >512 cap parity).
	const own600 = join(root, "own600");
	for (let i = 0; i < 600; i += 1) {
		mkdirSync(join(own600, `p${i}`), { recursive: true });
		writeFileSync(join(own600, `p${i}`, ".env"), `K=${i}\n`);
	}
	const ownSpec = resolveWorkerSandboxSpec({
		mode: "auto",
		cwd: own600,
		readOnly: false,
		writeBoundaries: [],
		network: false,
	});
	ok(ownSpec !== undefined);
	invalidateWorkspaceSecretScans();
	const ownMasks = workerSpawnMasks(ownSpec, "bwrap", own600);
	strictEqual(ownMasks.filter((m) => m.path.startsWith(`${own600}/`)).length, 512);
});

test("sibling or ancestor worktrees equal to a kept non-own root stay reachable and secret-scanned, and exposed kept subtrees inside hidden ancestors stay secret-scanned", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-kept-non-own-")));
	const mainRepo = join(root, "main");
	mkdirSync(mainRepo, { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: mainRepo });
	execFileSync("git", ["config", "user.email", "t@t"], { cwd: mainRepo });
	execFileSync("git", ["config", "user.name", "t"], { cwd: mainRepo });
	writeFileSync(join(mainRepo, "README.md"), "ok\n");
	execFileSync("git", ["add", "README.md"], { cwd: mainRepo });
	execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: mainRepo });
	writeFileSync(join(mainRepo, ".env"), "MAIN_SECRET=main\n");

	const exposedSubdir = join(mainRepo, "packages", "runtime");
	mkdirSync(exposedSubdir, { recursive: true });
	writeFileSync(join(exposedSubdir, ".env"), "SUBDIR_SECRET=sub\n");

	const wt = join(root, "wt-own");
	const wtPkg = join(root, "wt-pkg");
	const wtDisjoint = join(root, "wt-disjoint");
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-own", wt], { cwd: mainRepo });
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-pkg", wtPkg], { cwd: mainRepo });
	execFileSync("git", ["worktree", "add", "-q", "-b", "wt-disjoint", wtDisjoint], { cwd: mainRepo });
	writeFileSync(join(wt, ".env"), "OWN_SECRET=wt\n");
	writeFileSync(join(wtPkg, "runtime.js"), "export const ok = true;\n");
	writeFileSync(join(wtPkg, ".env"), "PKG_SECRET=pkg\n");
	writeFileSync(join(wtDisjoint, ".env"), "DISJOINT_SECRET=disjoint\n");

	const wtSpec = resolveWorkerSandboxSpec({
		mode: "auto",
		cwd: wt,
		taskWorktree: { path: wt, branch: "wt-own" },
		readOnly: false,
		writeBoundaries: [],
		network: false,
	});
	ok(wtSpec !== undefined);
	const commonDir = join(mainRepo, ".git");

	// (a) Sibling worktree equal to a kept non-own root (e.g. PanCode's package root / extraKept):
	// not masked whole (runtime files remain reachable), its .env is secret-masked, while an ordinary
	// disjoint sibling is masked whole and an ordinary ancestor mainWorkTree still goes into readRestriction.hidden.
	invalidateWorkspaceSecretScans();
	const siblingKeptMasks = workerSpawnMasks(wtSpec, "bwrap", wt, [wtPkg]);
	deepStrictEqual(
		siblingKeptMasks.filter((m) => m.path === wtPkg),
		[],
		"kept non-own sibling is not masked whole",
	);
	ok(
		siblingKeptMasks.some((m) => m.path === join(wtPkg, ".env") && m.kind === "file"),
		"kept non-own sibling .env is secret-masked",
	);
	ok(
		siblingKeptMasks.some((m) => m.path === join(wt, ".env") && m.kind === "file"),
		"own worktree .env stays secret-masked",
	);
	deepStrictEqual(
		siblingKeptMasks.filter((m) => m.path === wtDisjoint),
		[{ path: wtDisjoint, kind: "directory", readOnly: true }],
		"ordinary disjoint sibling stays masked whole",
	);
	strictEqual(
		siblingKeptMasks.filter((m) => m.path === mainRepo || m.path.startsWith(`${mainRepo}/`)).length,
		0,
		"ordinary ancestor mainWorkTree is neither masked whole nor individually scanned",
	);

	const ordinaryAncestorPlan = planAncestorWorktreeRestriction(wtSpec, wt, "seatbelt", { extraKept: [wtPkg] });
	ok(ordinaryAncestorPlan.restriction !== undefined, "ordinary ancestor mainWorkTree is restricted");
	deepStrictEqual(ordinaryAncestorPlan.restriction.hidden, [mainRepo]);
	deepStrictEqual(ordinaryAncestorPlan.restriction.exposed, [commonDir]);

	// (b) Ancestor mainWorkTree equal to a kept non-own root:
	// not hidden in planAncestorWorktreeRestriction, not masked whole, and secret-scanned instead.
	const keptMainPlan = planAncestorWorktreeRestriction(wtSpec, wt, "seatbelt", { extraKept: [mainRepo] });
	strictEqual(keptMainPlan.restriction, undefined, "kept non-own mainWorkTree is not hidden in readRestriction");
	invalidateWorkspaceSecretScans();
	const keptMainMasks = workerSpawnMasks(wtSpec, "bwrap", wt, [mainRepo]);
	deepStrictEqual(
		keptMainMasks.filter((m) => m.path === mainRepo),
		[],
		"kept non-own mainWorkTree is not masked whole",
	);
	ok(
		keptMainMasks.some((m) => m.path === join(mainRepo, ".env") && m.kind === "file"),
		"kept non-own mainWorkTree .env is secret-masked",
	);
	deepStrictEqual(
		keptMainMasks.filter((m) => m.path === wtPkg),
		[{ path: wtPkg, kind: "directory", readOnly: true }],
		"unkept sibling is masked whole when only mainWorkTree is kept",
	);

	// (c) Hidden ancestor mainWorkTree exposing a kept non-own directory subtree:
	// ancestor stays hidden with commonDir and the kept subtree exposed, and the exposed subtree is secret-scanned.
	const exposedSubdirPlan = planAncestorWorktreeRestriction(wtSpec, wt, "seatbelt", { extraKept: [exposedSubdir] });
	ok(exposedSubdirPlan.restriction !== undefined, "ancestor mainWorkTree remains hidden when only a subtree is kept");
	deepStrictEqual(exposedSubdirPlan.restriction.hidden, [mainRepo]);
	deepStrictEqual([...exposedSubdirPlan.restriction.exposed].sort(), [commonDir, exposedSubdir].sort());
	invalidateWorkspaceSecretScans();
	const exposedSubdirMasks = workerSpawnMasks(wtSpec, "bwrap", wt, [exposedSubdir]);
	ok(
		exposedSubdirMasks.some((m) => m.path === join(exposedSubdir, ".env") && m.kind === "file"),
		"secrets inside an exposed kept subtree of a hidden ancestor are secret-masked",
	);
	strictEqual(
		exposedSubdirMasks.some((m) => m.path === join(mainRepo, ".env")),
		false,
		"secrets outside the exposed subtree stay hidden under the ancestor without scanning the whole ancestor",
	);
});

test("startup-path mount churn reuses the workspace secret scan, while fresh and rename-over top-level secrets invalidate it immediately", () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-toplevel-")));
	const outside = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-outside-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "sub"));
	writeFileSync(join(root, "sub", "a.txt"), "a\n");
	writeFileSync(join(root, ".npmrc"), "registry=https://registry.npmjs.org/\n");
	execFileSync("git", ["add", "sub/a.txt", ".npmrc"], { cwd: root });
	const t0 = 2_000_000;
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0).masks.length, 0);

	// Deep untracked secret reveals whether the cache hit or rescanned.
	writeFileSync(join(root, "sub", "deep.pem"), FAKE_PRIVATE_KEY);
	// Startup-path mkdir/rmdir moves root mtime without changing any real top-level entry.
	mkdirSync(join(root, ".vscode"));
	rmdirSync(join(root, ".vscode"));
	const bumped = new Date(statSync(root).mtimeMs + 2_000);
	utimesSync(root, bumped, bumped);
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 1_000).masks.length, 0);

	// Fresh top-level .env invalidates immediately and is masked on the very next call.
	writeFileSync(join(root, ".env"), "API=fake\n");
	deepStrictEqual(
		discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 2_000)
			.masks.map((mask) => mask.path.slice(root.length + 1))
			.sort(),
		[".env", "sub/deep.pem"],
	);

	// Atomic rename-over of an existing top-level name (.npmrc) changes its inode and invalidates immediately.
	const stagedNpmrc = join(outside, "npmrc-staged");
	writeFileSync(stagedNpmrc, "_authToken=fake-token\n");
	renameSync(stagedNpmrc, join(root, ".npmrc"));
	deepStrictEqual(
		discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 3_000)
			.masks.map((mask) => mask.path.slice(root.length + 1))
			.sort(),
		[".env", ".npmrc", "sub/deep.pem"],
	);

	// Atomic rename-over creating a fresh top-level .env on a clean cached root is masked on the very next call.
	const root2 = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-rename-env-")));
	execFileSync("git", ["init", "-q"], { cwd: root2 });
	writeFileSync(join(root2, "README.md"), "ok\n");
	execFileSync("git", ["add", "README.md"], { cwd: root2 });
	strictEqual(discoverSecretMasks({ workspaceRoots: [root2] }, [], t0).masks.length, 0);
	const stagedEnv = join(outside, "env-staged");
	writeFileSync(stagedEnv, "API=fake\n");
	renameSync(stagedEnv, join(root2, ".env"));
	deepStrictEqual(
		discoverSecretMasks({ workspaceRoots: [root2] }, [], t0 + 1_000).masks.map((mask) =>
			mask.path.slice(root2.length + 1),
		),
		[".env"],
	);
});

test("read-only bash keeps the cached workspace secret scan while mutating bash and git checkout invalidate it", async (t) => {
	const isolated = await isolatePancodeEnv("pancode-secret-bash-inv-");
	t.after(() => isolated.restore());
	process.env.HOME = isolated.dir;
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-bash-inv-ws-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "sub"));
	writeFileSync(join(root, "a"), "SECRET=fake\n");
	writeFileSync(join(root, "sub", "note.txt"), "hello\n");
	execFileSync("git", ["add", "a", "sub/note.txt"], { cwd: root });
	execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], { cwd: root });
	const saved = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(saved));

	const baseSafety = createWorkerSafety({ cwd: root });
	const registry = createRegistry({
		safety: {
			...baseSafety,
			evaluate: (call, posture, scope) => {
				const d = baseSafety.evaluate(call, posture, scope);
				return { ...d, outcome: "allowed" };
			},
		},
		autonomy: () => "yolo",
		scratchRoots: () => [],
	});
	registry.register(bashTool);
	const runBash = async (command: string) => {
		const verdict = await registry.invoke({ tool: ToolNames.Bash, args: { command } });
		strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
	};

	const t0 = Date.now();
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0).masks.length, 0);
	// Deep untracked secret outside top-level/index detects whether the cache survived.
	writeFileSync(join(root, "sub", "probe.pem"), FAKE_PRIVATE_KEY);
	for (const cmd of ["ls", "cat sub/note.txt", "rg hello sub/note.txt"]) {
		await runBash(cmd);
		strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 500).masks.length, 0, cmd);
	}
	// Clean probe.pem before testing each mutating command individually.
	execFileSync("rm", ["-f", join(root, "sub", "probe.pem")]);

	const expectMasked = async (command: string, expectedRel: string, at: number) => {
		strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], at).masks.length, 0, `seed before ${command}`);
		await runBash(command);
		const found = discoverSecretMasks({ workspaceRoots: [root] }, [], at + 500).masks.map((m) =>
			m.path.slice(root.length + 1),
		);
		ok(found.includes(expectedRel), `${command} should mask ${expectedRel}, got ${JSON.stringify(found)}`);
		execFileSync("rm", ["-rf", join(root, expectedRel)]);
		// Force clean cache reset after removing test file.
		await runBash("mkdir -p .tmp-reset && rmdir .tmp-reset");
	};

	await expectMasked("echo k > sub/.env", "sub/.env", t0 + 1_000);
	await expectMasked("cp a sub/.env", "sub/.env", t0 + 3_000);
	await expectMasked("mkdir -p d && touch d/.env", "d/.env", t0 + 5_000);

	// git checkout invalidates even when the command reads like a git call (gitHelpersConfigured=true fails closed).
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 7_000).masks.length, 0);
	writeFileSync(join(root, "sub", "probe2.pem"), FAKE_PRIVATE_KEY);
	await runBash("git checkout -- sub/note.txt");
	const afterCheckout = discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 7_500).masks.map((m) =>
		m.path.slice(root.length + 1),
	);
	ok(
		afterCheckout.includes("sub/probe2.pem"),
		`git checkout should invalidate scan, got ${JSON.stringify(afterCheckout)}`,
	);
});

test("a secret the write tool creates is masked on the next scan inside the reuse window", async (t) => {
	const isolated = await isolatePancodeEnv("pancode-secret-write-");
	t.after(() => isolated.restore());
	process.env.HOME = isolated.dir;
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-write-ws-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "sub"));
	const saved = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(saved));
	const t0 = Date.now();
	strictEqual(discoverSecretMasks({ workspaceRoots: [root] }, [], t0).masks.length, 0);
	const registry = createRegistry({ safety: createWorkerSafety({ cwd: root }), autonomy: () => "default" });
	// Path policy refuses a typed write to a key file, so the body stands in for any write the tool name covers.
	registry.register({
		...writeTool,
		run: async () => {
			writeFileSync(join(root, "sub", "x.pem"), FAKE_PRIVATE_KEY);
			return { kind: "ok", output: "wrote" };
		},
	} as typeof writeTool);
	const verdict = await registry.invoke({ tool: ToolNames.Write, args: { path: "sub/notes.txt", content: "x" } });
	strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
	deepStrictEqual(
		discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 1_000).masks.map((mask) => mask.path.slice(root.length + 1)),
		["sub/x.pem"],
	);
});

test("under bwrap a secret whose parent a verify script renamed is masked at its new path in the next command", async (t) => {
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const isolated = await isolatePancodeEnv("pancode-secret-rename-");
	t.after(() => isolated.restore());
	// bwrap masks home credential files by path, and a host agent renaming one over mid-launch fails the launch.
	process.env.HOME = isolated.dir;
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-secret-rename-ws-")));
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, ".gitignore"), ".env.local\n");
	mkdirSync(join(root, "apps", "web"), { recursive: true });
	writeFileSync(join(root, "apps", "web", ".env.local"), "FAKE_DEEP=fake-deep-value\n");
	// The script renames the secret's parent from inside verify's own launch, which leaves the cached scan in place.
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "p", private: true, scripts: { lint: "mv apps/web apps/w2 && echo lint-ok" } }),
	);
	const saved = process.cwd();
	process.chdir(root);
	t.after(() => process.chdir(saved));
	const policy = mainSandboxPolicy({ workspace: root, scratchRoots: [] });

	const verified = await verifyTool.run({ check: "lint" }, { shellSandbox: policy });
	strictEqual(verified.kind, "ok", verified.kind === "error" ? verified.message : "");
	const plan = planMainSandboxSpawn(policy, { argv: ["cat", "apps/w2/.env.local"] }, root);
	strictEqual(plan.kind, "sandboxed");
	const read = plan.kind === "sandboxed" ? spawnSync(plan.file, plan.args, { encoding: "utf8" }) : undefined;
	ok(!`${read?.stdout}`.includes("fake-deep-value"), read?.stdout);
	match(`${read?.stderr}`, /Permission denied/u);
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

test("a live-check target's login file reads through the main sandbox, and nothing else nor a worker policy does (M-5)", async (t) => {
	const connections = [
		{ id: "seat", runtime: "copilot-sdk", auth: {} },
		{ id: "local", runtime: "openai-compat", auth: {} },
	];
	const validated = validateSettings({ connections: [], safety: { liveCheckConnections: ["seat"] } });
	ok(
		validated.issues.some((issue) => issue.path === "safety.liveCheckConnections"),
		JSON.stringify(validated.issues),
	);
	const availability = sandboxAvailability();
	if (!availability.available || availability.backend !== "bwrap") {
		t.skip(`bubblewrap sandbox unavailable: ${availability.reason ?? "unsupported platform"}`);
		return;
	}
	const isolated = await isolatePancodeEnv("pancode-live-check-login-");
	t.after(() => isolated.restore());
	process.env.HOME = isolated.dir;
	delete process.env.COPILOT_HOME;
	mkdirSync(join(isolated.dir, ".copilot"), { recursive: true });
	mkdirSync(join(isolated.dir, ".codex"), { recursive: true });
	writeFileSync(join(isolated.dir, ".copilot", "config.json"), '{"fake":"seat-login-value"}\n');
	writeFileSync(join(isolated.dir, ".codex", "auth.json"), '{"fake":"codex-login-value"}\n');
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pancode-live-check-ws-")));
	const settings = { safety: { sandboxPassEnv: [], liveCheckConnections: ["seat", "local"] }, connections: connections };
	const read = (env: ReturnType<typeof sandboxEnvPolicy>): string => {
		const plan = planMainSandboxSpawn(
			mainSandboxPolicy({ workspace: cwd, scratchRoots: [], env }),
			{ argv: ["/bin/sh", "-c", "cat .copilot/config.json; cat .codex/auth.json"] },
			isolated.dir,
		);
		strictEqual(plan.kind, "sandboxed");
		return plan.kind === "sandboxed" ? spawnSync(plan.file, plan.args, { encoding: "utf8" }).stdout : "";
	};
	const main = read(mainSandboxEnvPolicy(settings, {}, isolated.dir));
	match(main, /seat-login-value/u);
	ok(!main.includes("codex-login-value"), main);
	// Workers and host verification build their policy from sandboxEnvPolicy, which reveals nothing.
	ok(!read(sandboxEnvPolicy(settings)).includes("seat-login-value"));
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
	writeFileSync(mcp, 'version: 1\nservers:\n  - id: gh\n    command: gh-mcp\n    args: ["--token", "MCP_ARG_MARKER"]\n');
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
