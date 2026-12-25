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
import { beforeEach, describe, it, test } from "node:test";
import { projectAsideAnswer, projectDraftOutcome } from "../../src/acp/aside.js";
import { servePancodeAcpAgent } from "../../src/acp/server.js";
import type { AcpJsonRpcPeerTransport } from "../../src/acp/transport.js";
import { ACP_MAX_STRING_BYTES } from "../../src/acp/types.js";
import { mcpCommandOutput } from "../../src/cli/mcp.js";
import { prefixHeadlessFailure } from "../../src/cli/modes/headless-run-verdict.js";
import {
	createHeadlessJsonProjector,
	createJsonCredentialScrub,
	projectDispatchJsonEvent,
} from "../../src/cli/modes/json-stream.js";
import { runHeadlessMainAgent } from "../../src/cli/modes/print.js";
import { withRunResultV2, writeRunDiagnostic } from "../../src/cli/run-failure.js";
import { formatDispatchHumanOutput } from "../../src/cli/run-output.js";
import { combineLiveBashOutput, runBashCommand } from "../../src/core/bash-exec.js";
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
import { pancodeStateDir } from "../../src/core/xdg.js";
import { drainDeferredWritesSync } from "../../src/domains/dispatch/deferred-writes.js";
import type { RunEventJournalBody } from "../../src/domains/dispatch/run-event-journal.js";
import { attachRunEventJournalBridge } from "../../src/domains/dispatch/run-event-journal-bridge.js";
import { appendRunFeed, holdBack, runFeedPath } from "../../src/domains/dispatch/run-feed.js";
import { MCP_USER_CONFIG_FILENAME } from "../../src/domains/mcp/config.js";
import { createSafetyPolicyEngine } from "../../src/domains/safety/policy-engine.js";
import {
	createWorkerProgressFold,
	WORKER_LIVE_TAIL_MAX_BYTES,
	WORKER_PROGRESS_WINDOW_BYTES,
	WORKER_PROGRESS_WINDOW_MS,
} from "../../src/domains/telemetry/worker-progress.js";
import { stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import { describeWorkerRefusal } from "../../src/engine/worker-refusals.js";
import { createWorkerSafety } from "../../src/engine/worker-tools.js";
import { type ChatPanel, createChatPanel } from "../../src/interactive/chat-panel.js";
import { rehydrateChatPanelFromTurns } from "../../src/interactive/chat-renderer.js";
import { openThinkingRailForTesting } from "../../src/interactive/chat-thinking-rail.js";
import { formatDraftOverlayBody } from "../../src/interactive/overlays/draft.js";
import {
	SideQuestionOverlayBody,
	type SideQuestionOverlayPhase,
} from "../../src/interactive/overlays/side-question.js";
import { LiveToolView } from "../../src/interactive/renderers/live-tool-view.js";
import { renderNoticeRow } from "../../src/interactive/renderers/notice.js";
import { renderBashTranscriptExecution } from "../../src/interactive/renderers/tool-execution.js";
import {
	liveWorkerAnswerText,
	safeWorkerAnswerText,
	WorkerAnswerProjection,
} from "../../src/interactive/renderers/worker-answer.js";
import { renderWorkerEntryLines } from "../../src/interactive/renderers/worker-entry.js";
import {
	createRedactionTally,
	redactCommandOutputSecrets,
	redactSecretSegments,
	redactSecretsText,
} from "../../src/lib/secrets/redact.js";
import {
	cutHeadGuard,
	dropShortCutHead,
	endsInOpenCredential,
	headGuardAfter,
	holdUnresolvedStrings,
	holdUnresolvedUserinfo,
	RedactedStringProjection,
	redactFinalUrlCredentials,
	redactSecretString,
	redactStreamingSecretString,
	redactStreamingUrlCredentials,
	redactUrlCredentials,
	UrlCredentialStreamFilter,
} from "../../src/lib/secrets/redaction.js";
import {
	HOME_SECRET_RELATIVE_PATHS,
	WORKSPACE_SECRET_PATHS,
	workerSecretPaths,
} from "../../src/lib/secrets/secret-paths.js";
import { createWorkerStream } from "../../src/session-control/worker-stream.js";
import {
	BASH_DEFAULT_RESULT_DISPOSITION,
	BASH_DISPLAY_MAX_BYTES,
	bashOutputCapResult,
	bashTool,
	shapeBashProgress,
} from "../../src/tools/bash.js";
import { builtin } from "../../src/tools/builtin-tool-catalog.js";
import { createRegistry } from "../../src/tools/registry.js";
import { deterministicDiagnosticSummary } from "../../src/tools/result-disposition.js";
import { shapeToolResult } from "../../src/tools/result-shaping.js";
import { verifyTool } from "../../src/tools/verify/index.js";
import { writeTool } from "../../src/tools/write.js";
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
			`trap 'echo got-term > ${marker}; exit 0' TERM; echo ready; while :; do sleep 0.05; done`;
		const timedOut = await runBashCommand(command(join(cwd, "timeout.txt")), { cwd, shellSandbox, timeoutMs: 450 });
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
		registry.register(builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" }));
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
		registry.register(
			builtin(
				{
					...writeTool,
					run: async () => {
						writeFileSync(join(root, "sub", "x.pem"), FAKE_PRIVATE_KEY);
						return { kind: "ok", output: "wrote" };
					},
				},
				{ path: "src/tools/write.ts", scope: "core" },
			),
		);
		const verdict = await registry.invoke({ tool: ToolNames.Write, args: { path: "sub/notes.txt", content: "x" } });
		strictEqual(verdict.kind, "ok", verdict.kind === "blocked" ? verdict.reason : "");
		deepStrictEqual(
			discoverSecretMasks({ workspaceRoots: [root] }, [], t0 + 1_000).masks.map((mask) =>
				mask.path.slice(root.length + 1),
			),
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
		registry.register(builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" }));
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
		const settings = {
			safety: { sandboxPassEnv: [], liveCheckConnections: ["seat", "local"] },
			connections: connections,
		};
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
// One sweep offset in this many runs by default, rotating per case so the cases together still reach every offset. Set it
// to 1 for the deep sweep, which also restores the wide display-tail range.
const OFFSET_STRIDE: number = 5;
const sweptOffset = (offset: number, sweep: number): boolean => (Math.abs(offset) + sweep + SEED) % OFFSET_STRIDE === 0;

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

function proseFrame(panel: ChatPanel): string {
	return JSON.stringify(panel.renderRegions(200)).replace(/\\u001b\[[0-9;:]*m/gu, "");
}

const delta = (text: string) => ({
	type: "message_update",
	assistantMessageEvent: { type: "text_delta", delta: text },
});

function liveCard(fold: ReturnType<typeof createWorkerProgressFold>): string {
	return liveWorkerAnswerText(fold.snapshot().tailText, false);
}

const liveBashRows = (raw: string) =>
	new LiveToolView()
		.outputRows((shapeBashProgress(raw, raw.length, "bounded") as { output: string }).output, 5, 400, {
			rail: "",
			railWidth: 0,
		})
		.join("\n");

function addThinking(panel: ChatPanel, delta: string, partialThinking = "x") {
	panel.applyEvent({ type: "thinking_delta", contentIndex: 0, delta, partialThinking });
}

function openThinkingPanel(text: string, style?: "detailed"): ChatPanel {
	const panel = assistantPanel(style);
	addThinking(panel, text);
	return panel;
}

// One-line samples of every pattern family redactStreamingSecretString applies, the rail's equivalence corpus (Astra r10-1).
// A rule that can match across a line break, or that reads past the lines around its match, belongs here, and
// certifiedThinkingBreak or streamThinkingRail in chat-panel.ts must account for it.
const RAIL_FAMILIES: Record<string, readonly string[]> = {
	SECRET_STRING_RE: [
		"https://alice:ZQXJZQXJ@db.example/x",
		"see //alice:ZQXJ@h now",
		'{"u":"https:\\/\\/alice:ZQXJ@h"}',
		"ssh://u:ZQ/XJ@h/p",
	],
	PERCENT_USERINFO_RE: ["redirect=https%3A%2F%2Falice%3AZQXJZQXJ%40h&x=1"],
	JDBC_ORACLE_USERINFO_RE: ["jdbc:oracle:thin:scott/ZQXJZQXJ@//db:1521/svc"],
	URL_USERNAME_TOKEN_RE: ["https://zqxj1zqxjzqxjzqxjzqxj@github.com/r", "https://ghp_zqxjzqxjzq:x@github.com/r"],
	SECRET_URL_PARAM: [
		"https://h/cb?access_token=ZQXJZQXJ&x=1",
		"jdbc:sqlserver://db:1433;user=sa;password=ZQXJZQXJ;",
		"https://h/#access_token=ZQXJ",
	],
	SECRET_ASSIGNMENT_RE: ["API_KEY=ZQXJZQXJ", "export DB_PASSWORD=ZQXJ;"],
	SECRET_FLAG: ["deploy --api-key ZQXJZQXJ now", "--password=ZQXJZQXJ", "run --token ZQXJ"],
	GIT_TOKEN_SHAPES: [
		"ghp_ZQXJZQXJZQXJZQXJZQXJZQXJ",
		"github_pat_ZQXJZQXJZQXJZQXJZQXJ",
		`glpat-${"ZQXJ".repeat(5)}`,
		"gldt-ZQXJZQXJZQXJZQXJZQXJ.01.zqxj",
	],
	AUTHORIZATION_SHAPE: [
		"Authorization: Bearer ZQXJ1ZQXJ",
		"use bearer ZQXJ1ZQXJ9 here",
		"authorization = 'token ZQXJZQXJ1'",
		"Authorization: token ZQXJZQXJ1",
	],
	CREDENTIAL_LEAD_SHAPES: [
		"curl -s -u alice:ZQXJZQXJ https://h",
		"curl example.com -u alice:ZQXJZQXJ",
		"Cookie: session=ZQXJZQXJZQXJ",
		"sshpass -p ZQXJZQXJ ssh h",
		"docker login -u me -p ZQXJZQXJ reg",
	],
	QUOTED_SECRET: [
		'PASSWORD="ZQXJ ZQXJ"',
		"--token 'ZQXJ ZQXJ'",
		'"Authorization: Basic ZQXJ ZQXJ"',
		'{"token": "ZQXJ ZQXJ"}',
		`curl -d '{"secret":"ZQXJ"}'`,
		'Proxy-Authorization "Basic ZQXJ ZQXJ"',
		"sig: 'ZQXJ ZQXJ'",
	],
	HOLD: [
		'password: "ZQXJ ZQ',
		"the password\n: 'ZQXJ ZQ",
		"https://u:ZQXJ",
		"ghp_ZQXJ",
		"jdbc:oracle:thin:scott/ZQXJ",
		"x=https%3A%2F%2Fu%3AZQXJ",
	],
	MARKUP: ["**bold** _it_ *x* `code span` ~~gone~~", "\u001b[31mred\u001b[0m \u0007 \u0000", "e\u0301 日本語 😀\tcell"],
};

// A step of 1 tries for a break on every frame, so each split below meets the certification as soon as it can.
const RAIL_STEP = 1;
const RAIL_DOCUMENT_CHARS = 600;
const RAIL_BREAKS = ["\n", "\n", "\r\n", "\n\n", " \n", "\n  ", "\u2028"];
const RAIL_WORDS =
	"the parser reads each row and checks a cache before it wraps state for the model frame author keys".split(" ");

/** Every way one line break can part a sample: in place of each whitespace, and on each side of a `:`, `=` or quote. */
function railSplits(sample: string): Array<readonly [string, string]> {
	const splits: Array<readonly [string, string]> = [];
	for (let at = 1; at < sample.length; at += 1) {
		if (/\s/u.test(sample.charAt(at))) splits.push([sample.slice(0, at), sample.slice(at + 1)]);
		else if (/[:="']/u.test(sample.charAt(at)) || /[:="']/u.test(sample.charAt(at - 1)))
			splits.push([sample.slice(0, at), sample.slice(at)]);
	}
	return splits;
}

interface CapturedJournalRow {
	detail?: string;
	reason?: string;
	stopReason?: string;
}

function journalBridge(rows?: CapturedJournalRow[]) {
	const handlers = new Map<string, (payload: unknown) => void>();
	const bus = {
		subscribe(name: string, handler: (payload: unknown) => void) {
			handlers.set(name, handler);
			return () => {};
		},
		emit() {},
	};
	const journal = {
		open() {},
		append(_id: string, entry: CapturedJournalRow) {
			rows?.push(entry);
		},
		result() {},
		terminal() {},
	};
	const bridge = attachRunEventJournalBridge(bus as never, {
		nowMs: () => 0,
		...(rows ? { journal: journal as never } : {}),
	});
	const send = (name: string, payload: unknown) => handlers.get(name)?.(payload);
	const progress = (runId: string, event: unknown) => send("run.progressed", { runId, agentId: "a", event });
	return { bridge, progress, send };
}

const CUT_OFF = ["aborted", "error", "length", undefined] as const;
const KILLED_STATUS =
	"bash: command aborted after 1s of its 5m time limit. The host ended the run and recorded no cause.";
const plainRows = (panel: ChatPanel) => panel.render(400).map(stripTerminalSequences).join("\n");
const viewOf = async (panel: ChatPanel) => {
	const shown: string[] = [];
	for (const artifact of panel.inspectionArtifacts()) shown.push(artifact.title, ...(await artifact.load()).lines);
	return shown.join("\n");
};
const message = (content: unknown[], stopReason?: string) => ({
	type: "message_end",
	message: { role: "assistant", content, ...(stopReason === undefined ? {} : { stopReason }) },
});

function thinkingPanel(text: string, stopReason: string | undefined, streamed: boolean): ChatPanel {
	const panel = assistantPanel("detailed");
	if (streamed) addThinking(panel, text, text);
	panel.applyEvent(message([{ type: "thinking", thinking: text }], stopReason) as never);
	return panel;
}

function finishedToolPanel(
	toolName: string,
	text: string,
	options: { details?: unknown; isError: boolean; args?: object; panel?: ChatPanel },
): ChatPanel {
	const { details, isError, args = {}, panel = assistantPanel("detailed") } = options;
	const call = { toolName, toolCallId: "c" };
	panel.applyEvent({ type: "tool_execution_start", ...call, args } as never);
	const result = { content: [{ type: "text", text }], ...(details === undefined ? {} : { details }) };
	panel.applyEvent({ type: "tool_execution_end", ...call, isError, result } as never);
	return panel;
}

function killedBashPanel(output: string, details: Record<string, unknown> | undefined): ChatPanel {
	const isError = details?.outcome !== "success";
	return finishedToolPanel("bash", isError ? `${output}\n\n${KILLED_STATUS}` : output, {
		details,
		isError,
		args: { command: "run" },
	});
}

const nonzero = (exitCode: number) => ({
	outcome: "nonzero",
	aborted: false,
	timedOut: false,
	exitCode,
	signal: null,
	outputEndsOpen: true,
});
const bashTranscript = (output: string, execution: object) =>
	renderBashTranscriptExecution({ command: "run", output, ...execution } as never, 400).join("\n");

function workerStreamFixture(connectionId: string, runtimeId: string) {
	const stream = createWorkerStream({ readResult: () => null });
	const worker = {
		assignmentId: "w",
		requestOrigin: "user",
		agentId: "coder",
		connectionId,
		wireModelId: "m",
		runtimeId,
		runtimeKind: "http",
		pid: 1,
	};
	return {
		stream,
		start: (runId: string, attempt: number) => stream.started({ ...worker, runId, attempt } as never),
		progress: (runId: string, event: unknown) => stream.progress({ runId, agentId: "coder", event }),
		frame: () => {
			const entry = stream.get("w");
			ok(entry !== undefined);
			return renderWorkerEntryLines(entry, 200, { unbounded: true }).map(stripTerminalSequences).join("\n");
		},
	};
}

const WARNING: RunEventJournalBody = { kind: "event", type: "route_warning", detail: "late" };
const MESSAGE_STOP: RunEventJournalBody = { kind: "event", type: "message_end", stopReason: "stop" };

/** Feed a run through the writer and read back its rows' text in order, an event row showing as its type in brackets. */
function feedRows(runId: string, ...items: (string | RunEventJournalBody)[]): string {
	for (const item of items) {
		appendRunFeed(runId, typeof item === "string" ? { kind: "event", type: "text", detail: item } : item);
	}
	drainDeferredWritesSync();
	return readFileSync(runFeedPath(runId, pancodeStateDir()), "utf8")
		.trim()
		.split("\n")
		.map((raw) => {
			const row = JSON.parse(raw) as { kind: string; type?: string; detail?: string };
			return row.type === "text" ? (row.detail ?? "") : `[${row.type ?? row.kind}]`;
		})
		.join("");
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

	test("a headless answer hides URL credentials and keeps prose the wider rule would blank", () => {
		const unknown = { kind: "unknown", reason: "not-observed" };
		const receipt = {
			runId: "r",
			agentId: "a",
			exitCode: 0,
			connectionId: "t",
			wireModelId: "m",
			startedAt: "2026-01-01T00:00:00Z",
			endedAt: "2026-01-01T00:00:01Z",
			spend: { totalTokens: unknown, usage: { reasoning: unknown } },
		} as never;
		const human = formatDispatchHumanOutput(
			"clone https://u:ZQXJ@h/r and postgres://u:ZQXJ@h/db\nBASE_TOKENS=100, pass --token to it",
			receipt,
		);
		ok(
			human.startsWith(
				"clone https://u:[redacted]@h/r and postgres://u:[redacted]@h/db\nBASE_TOKENS=100, pass --token to it\n",
			),
			human,
		);
	});

	test("a side question hides URL credentials while it streams and when it ends", () => {
		const shown = (phase: SideQuestionOverlayPhase): string => {
			const body = new SideQuestionOverlayBody("q", () => 0);
			body.set(phase);
			return stripTerminalSequences(body.render(120).join("\n"));
		};
		strictEqual(leaked(shown({ kind: "streaming", text: "clone https://u:ZQXJ" }), "").join(""), "");
		strictEqual(leaked(shown({ kind: "aborted", text: "clone https://u:ZQXJ" }), "").join(""), "");
		const answered = shown({ kind: "answered", text: "clone postgres://u:ZQXJ@h/db and BASE_TOKENS=100" });
		strictEqual(leaked(answered, "").join(""), "");
		ok(answered.includes("postgres://u:[redacted]@h/db") && answered.includes("BASE_TOKENS=100"), answered);
		ok(shown({ kind: "answered", text: "open http://h:8080" }).includes("http://h:8080"));
	});

	test("what an append-only stream sends joins to the one-shot output and never shows a secret early", () => {
		const next = random(SEED);
		const inputs = [
			...CORPUS,
			"日本語の文章は空白がないまま続く",
			...Array.from({ length: DOCUMENTS }, () => document(next)),
		];
		for (const text of inputs) {
			const oneShot = redactUrlCredentials(text);
			for (let chunking = 0; chunking <= CHUNKINGS; chunking += 1) {
				const points =
					chunking === 0 ? Array.from({ length: text.length }, (_, index) => index + 1) : cuts(next, text.length);
				const filter = new UrlCredentialStreamFilter();
				const cutOff = new UrlCredentialStreamFilter();
				let sent = "";
				let at = 0;
				for (const point of points) {
					const piece = filter.push(text.slice(at, point));
					cutOff.push(text.slice(at, point));
					sent += piece;
					at = point;
					strictEqual(leaked(sent, oneShot).join(""), "", `at ${point} of ${JSON.stringify(text)}`);
				}
				strictEqual(sent + filter.end(true), oneShot, JSON.stringify(text));
				strictEqual(leaked(sent + cutOff.end(false), oneShot).join(""), "", JSON.stringify(text));
			}
		}
		const prose = new UrlCredentialStreamFilter();
		strictEqual(prose.push("日本語の文章"), "日本語の文章");
		strictEqual(prose.push("https"), "https");
		strictEqual(prose.push("://u:ZQ"), "");
		strictEqual(prose.push("XJ@h "), "://u:[redacted]@h ");
	});

	test("a JSON stream sends no URL credential in a delta, a message or a result", () => {
		const scrub = createJsonCredentialScrub();
		const frames = [
			{ type: "text_delta", contentIndex: 0, delta: "clone https://u:ZQ" },
			{ type: "text_delta", contentIndex: 0, delta: "XJ@h/r and http://h" },
			{
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", delta: "ok ", partial: { text: "https://u:ZQ" } },
			},
			{ type: "message_end", message: { stopReason: "stop", content: [{ type: "text", text: "https://u:ZQXJ@h" }] } },
			{ type: "text_delta", contentIndex: 0, delta: "cut https://u:ZQ" },
			{ type: "message_end", message: { stopReason: "aborted", content: [{ type: "text", text: "cut https://u:ZQ" }] } },
			{ type: "result", result: { output: { text: "postgres://u:ZQXJ@h/db" } } },
		].flatMap((frame) => scrub.scrub<unknown>(frame));
		const wire = JSON.stringify(frames);
		strictEqual(leaked(wire, "").join(""), "", wire);
		const deltas = frames.flatMap((frame) => {
			const row = frame as { type?: string; delta?: string };
			return row.type === "text_delta" ? [row.delta ?? ""] : [];
		});
		strictEqual(deltas.join(""), "clone https://u:[redacted]@h/r and http://hcut https://u:");
		ok(wire.includes("postgres://u:[redacted]@h/db"), wire);
	});

	test("main prose hides URL credentials while it streams and keeps other text whole", () => {
		const panel = assistantPanel();
		const text = "clone https://u:ZQXJ@h/r and postgres://u:ZQ/XJ@h/db\nBASE_TOKENS=100 and --token to pass it";
		for (let at = 0; at < text.length; at += 3) {
			panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: text.slice(at, at + 3), partialText: "" });
			strictEqual(leaked(proseFrame(panel), "").join(""), "", `after ${at}`);
		}
		const message = { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] };
		panel.applyEvent({ type: "message_end", message } as never);
		const done = proseFrame(panel);
		strictEqual(leaked(done, "").join(""), "");
		ok(
			done.includes("https://u:[redacted]@h/r") && done.includes("BASE_TOKENS=100") && done.includes("--token to pass"),
			done,
		);
	});

	test("main prose cut off inside a URL keeps what it held", () => {
		for (const stopReason of ["length", "error", "aborted"]) {
			const panel = assistantPanel();
			panel.applyEvent({ type: "text_delta", contentIndex: 0, delta: "clone https://u:ZQXJ", partialText: "" });
			const message = { role: "assistant", stopReason, content: [{ type: "text", text: "clone https://u:ZQXJ" }] };
			panel.applyEvent({ type: "message_end", message } as never);
			strictEqual(leaked(proseFrame(panel), "").join(""), "", stopReason);
		}
	});

	test("an ordinary name or host stays readable beside a username token", () => {
		for (const text of [
			"https://alice@github.com/r",
			"https://first.last@corp.example.com/r",
			"ssh://git@github.com/o/r.git",
			"http://my-service-12345-abcdefghij:8080/health",
			"http://localhost:4873/@scope/pkg",
			"http://[::1]:8080/a@b",
			"https://abcdefghijklmnopqrstuvwxyz.example.com/",
			"redis://localhost:6379/0",
			"sqlite:///a:b/c@d",
			"file:///C:/x@y",
			"ssh://git@github.com:22/o/r.git",
		]) {
			strictEqual(redactSecretString(text), text);
			strictEqual(redactStreamingSecretString(text), text);
		}
	});

	test("the hold and the pattern stay linear on a token full of URLs", () => {
		for (const text of ["x://".repeat(80_000), "a://b:c/".repeat(40_000), `https://${"a:".repeat(160_000)}`]) {
			const started = performance.now();
			redactStreamingSecretString(text);
			ok(performance.now() - started < 1_000, text.slice(0, 16));
		}
	});

	test("a run that never ends gains a marker past the limit and never shows what it holds", () => {
		const run = `https://u:${"Z".repeat(5000)}`;
		strictEqual(redactStreamingSecretString(run), "https://u:[held]");
		strictEqual(redactStreamingSecretString(`${run}@h`), "https://u:[redacted]@");
		strictEqual(redactStreamingSecretString(`${run}@h/`), "https://u:[redacted]@h/");
		strictEqual(redactStreamingSecretString(run, true), run);
	});

	test("forming tool arguments hold every string they carry", () => {
		deepStrictEqual(holdUnresolvedStrings({ command: "curl https://u:ZQ", count: 1, urls: ["https://h:1", "plain"] }), {
			command: "curl https://u:",
			count: 1,
			urls: ["https://h:", "plain"],
		});
	});

	test("no frame of a rolling worker tail shows a secret, wherever a byte cut or a refused chunk lands", () => {
		const next = random(SEED);
		const fillers = [
			(size: number) => "x".repeat(size),
			(size: number) => "xy ".repeat(Math.ceil(size / 3)).slice(0, size),
			(size: number) => "line\n".repeat(Math.ceil(size / 5)).slice(0, size),
		];
		let sweep = 0;
		for (const text of CORPUS) {
			const oneShot = redactSecretString(text);
			for (const fill of fillers) {
				sweep += 1;
				for (let offset = 0; offset <= text.length + 2; offset += 1) {
					if (!sweptOffset(offset, sweep)) continue;
					const stream = `${fill(WORKER_LIVE_TAIL_MAX_BYTES - offset)}${text} tail words here\nand a line after`;
					const fold = createWorkerProgressFold();
					let now = 1000;
					let at = 0;
					const where = `seed ${SEED} offset ${offset} of ${JSON.stringify(text)}`;
					for (const point of cuts(next, stream.length)) {
						// One chunk in six falls in a spent rate window and is refused.
						if (next() < 1 / 6) fold.observe(delta("w".repeat(WORKER_PROGRESS_WINDOW_BYTES + 1)), now);
						fold.observe(delta(stream.slice(at, point)), now);
						strictEqual(leaked(liveCard(fold), oneShot).join(""), "", where);
						at = point;
						now += next() < 0.5 ? 1 : WORKER_PROGRESS_WINDOW_MS;
					}
				}
			}
		}
	});

	test("the tail guard outlives the delta that emptied the tail", () => {
		const fold = createWorkerProgressFold();
		fold.observe(delta(`${"x".repeat(5000)}https://u:ZQ`), 0);
		strictEqual(fold.snapshot().tailText, "");
		fold.observe(delta("XJ@host/repo.git next words and more"), 1);
		strictEqual(fold.snapshot().tailText, "words and more");
		const spent = createWorkerProgressFold();
		spent.observe(delta("w ".repeat(WORKER_PROGRESS_WINDOW_BYTES / 2)), 0);
		spent.observe(delta("see https://user:"), 1);
		spent.observe(delta("ZQXJ@host/x done now"), WORKER_PROGRESS_WINDOW_MS + 1);
		strictEqual(liveCard(spent).match(SECRET_LETTERS), null);
		const hole = createWorkerProgressFold();
		hole.observe(delta("see https://user:ZQ"), 0);
		hole.observe(delta("w".repeat(WORKER_PROGRESS_WINDOW_BYTES + 1)), 1);
		hole.observe(delta("XJ/path more words here now"), WORKER_PROGRESS_WINDOW_MS + 1);
		strictEqual(liveCard(hole), "see words here now");
	});

	test("no frame of the bash live tail shows a secret, and a finished line past the cap releases", () => {
		const shown = liveBashRows;
		const cap = 16 * 1024;
		let sweep = 0;
		for (const text of CORPUS) {
			const oneShot = redactSecretString(text);
			sweep += 1;
			for (let offset = 0; offset <= text.length + 2; offset += 1) {
				if (!sweptOffset(offset, sweep)) continue;
				const where = `offset ${offset} of ${JSON.stringify(text)}`;
				strictEqual(leaked(shown(`${text} ${"z".repeat(cap - text.length - 1 + offset)}`), oneShot).join(""), "", where);
				const words = `${text} ${"zz ".repeat(Math.ceil((cap + offset) / 3))}`;
				strictEqual(leaked(shown(words.slice(0, cap + offset)), oneShot).join(""), "", `words ${where}`);
			}
		}
		strictEqual(leaked(shown(`--token\nZQXJ\n${"line\n".repeat(cap / 5)}`), "").join(""), "");
		const summary = shapeBashProgress("Local: http://localhost:5173\n", 29, "summary") as { output: string };
		strictEqual(
			new LiveToolView().outputRows(summary.output, 5, 400, { rail: "", railWidth: 0 }).join(""),
			"Local: http://localhost:5173",
		);
		const hyphens = shown("well-known ".repeat(4000));
		strictEqual(hyphens.startsWith("well-known"), true);
		const dashes = createWorkerProgressFold();
		dashes.observe(delta("well-known ".repeat(1000)), 0);
		strictEqual(dashes.snapshot().tailText.startsWith("well-known"), true);
		const dev = shown(`${"line\n".repeat(cap / 4)}Local: http://localhost:5173\n`);
		strictEqual(dev.split("\n").at(-1), "Local: http://localhost:5173");
		strictEqual(
			shown(`${"line\n".repeat(cap / 4)}Local: http://localhost:5173`)
				.split("\n")
				.at(-1),
			"Local: http://localhost:",
		);
	});

	test("the hard-cap preview cannot cut a scheme off a password", () => {
		const budget = BASH_DISPLAY_MAX_BYTES - 2048;
		const secret = "clone https://user:ZQXJ@host/r.git ";
		for (let cut = 1; cut < secret.length; cut += 1) {
			const stdout = `${secret}${"z ".repeat(budget)}`.slice(0, budget + cut);
			const capped = bashOutputCapResult({ stdout, stderr: "", outputBytes: stdout.length } as never, "bounded") as {
				message: string;
			};
			const preview = capped.message.slice(0, capped.message.lastIndexOf("\n\n"));
			strictEqual(redactSecretString(preview).match(SECRET_LETTERS), null, `cut ${cut}`);
		}
	});

	test("/views holds open thinking the way the rail does", async () => {
		const panel = openThinkingPanel("clone https://user:ZQXJ");
		const open = panel.inspectionArtifacts().find((artifact) => artifact.title.startsWith("Thinking"));
		strictEqual(open?.title, "Thinking · clone https://user:");
		strictEqual((await open?.load())?.lines.join("\n"), "clone https://user:");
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

	test("an open thinking rail that reuses certified rows draws every frame as the whole text would", () => {
		for (const [family, members] of Object.entries(RAIL_FAMILIES)) {
			if (family === "MARKUP") continue;
			for (const sample of members)
				ok(redactStreamingSecretString(sample) !== sample, `${family} sample ${JSON.stringify(sample)} redacts nothing`);
		}
		const parts = Object.values(RAIL_FAMILIES)
			.flat()
			.flatMap((sample) => [[sample, ""] as const, ...railSplits(sample)]);
		let compared = 0;
		for (const seed of [1, 2]) {
			const next = random(SEED + seed);
			const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
			// Each document carries the frame ends a split needs: just past the first whole token after its break, where that
			// break is the latest one a frame can certify.
			const documents: Array<{ text: string; ends: number[] }> = [];
			let text = "";
			let ends: number[] = [];
			for (const [before, after] of parts) {
				const words = Array.from({ length: 2 + Math.floor(next() * 8) }, () => pick(RAIL_WORDS));
				text += `${words.join(" ")}\n${before}`;
				if (after !== "") {
					text += pick(RAIL_BREAKS);
					ends.push(text.length + (/^\s*\S+\s/u.exec(after)?.[0].length ?? after.length + 1));
				}
				text += `${after}${pick(["\n", " ", " and "])}`;
				if (text.length < RAIL_DOCUMENT_CHARS) continue;
				documents.push({ text, ends });
				text = "";
				ends = [];
			}
			documents.push({ text, ends });
			for (const [index, document] of documents.entries()) {
				const rail = openThinkingRailForTesting(pick([48, 60, 120]), pick([4, 8, 16]), RAIL_STEP);
				for (let end = 0; end < document.text.length; ) {
					end = Math.min(document.text.length, end + 1 + Math.floor(next() * 32));
					document.ends.push(end);
				}
				for (const end of [...new Set(document.ends)].sort((a, b) => a - b)) {
					const frame = rail(document.text.slice(0, end));
					// Until a break is certified the rail is the whole text's.
					if (frame.head === 0) continue;
					compared += 1;
					const where = `seed ${seed} document ${index} at ${end} of ${JSON.stringify(document.text.slice(0, end))}`;
					deepStrictEqual(frame.streamed, frame.whole(), where);
				}
			}
		}
		ok(compared > 1000, `only ${compared} frames reused certified rows`);
	});

	test("a settled result's cuts leave no piece of a secret, in the model context or the display tail", () => {
		const cases = [
			"https://user:ZQXJZQXJ@host/repo.git",
			`https://user:ZQXJZQXJ@host/${"y".repeat(400)}`,
			["AKIA", "ZQXJZQXJZQXJZQXJ"].join(""),
			"password: ZQXJZQXJ",
			"password = ZQXJZQXJ",
			"Authorization: Bearer ZQXJ1ZQXJ",
			"--token ZQXJZQXJ",
			'"Authorization": "Bearer ZQXJ1ZQXJ"',
			"'Authorization': 'Basic ZQXJ1ZQXJ'",
		];
		const marker = "\n[… omitted …]\n";
		const bashSpec = builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" });
		const shape = (output: string) =>
			shapeToolResult(bashSpec, { kind: "ok", output }, undefined, BASH_DEFAULT_RESULT_DISPOSITION) as {
				output: string;
				modelContext: string;
			};
		// The header's retrieve path is a random temp directory, so only the excerpt is read.
		const excerpt = (output: string) => {
			const context = shape(output).modelContext;
			return context.slice(context.indexOf("\n", context.indexOf("followUp=")) + 1);
		};
		const shown = (text: string) => redactSecretString(redactSecretsText(text, createRedactionTally()));
		const filler = (size: number, unit: string) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
		const edges = excerpt(`${filler(40_000, "q ")}\n${filler(40_000, "w ")}\n`);
		const headBytes = edges.indexOf(marker);
		const tailBytes = edges.length - headBytes - marker.length;
		let sweep = 0;
		for (const secret of cases) {
			sweep += 1;
			for (let offset = -secret.length - 8; offset < 8; offset += 1) {
				if (!sweptOffset(offset, sweep)) continue;
				const where = `offset ${offset} of ${secret}`;
				const atHead = `${filler(headBytes + offset, "q ")} ${secret} ${filler(40_000, "w ")}`;
				strictEqual(shown(excerpt(atHead)).match(SECRET_LETTERS), null, `head ${where}`);
				const atTail = `${filler(40_000, "q ")}${secret} ${filler(tailBytes + offset, "w ")}`;
				strictEqual(shown(excerpt(atTail)).match(SECRET_LETTERS), null, `tail ${where}`);
			}
		}
		const display = (tail: number) =>
			shape(`${filler(120_000, "q ")}https://user:ZQXJZQXJ@host/repo.git ${filler(tail, "w ")}`).output;
		const [firstTail, lastTail, tailStep] = OFFSET_STRIDE === 1 ? [64_500, 65_600, 11] : [64_950, 65_010, 5];
		for (let tail = firstTail; tail < lastTail; tail += tailStep) {
			const output = display(tail);
			strictEqual(shown(output.slice(0, output.lastIndexOf("\n\n"))).match(SECRET_LETTERS), null, `display tail ${tail}`);
		}
		// Routine long tokens keep the plain cut's bytes for the model and the display, and the live row stays as it was.
		for (const [first, last] of [
			[filler(40_000, "q"), filler(40_000, "w")],
			[filler(40_000, '{"a":1,'), filler(40_000, '"b":2,')],
		] as const) {
			const output = `${first}\n${last}\n`;
			const body = excerpt(output);
			strictEqual(body.slice(0, 32), first.slice(0, 32));
			strictEqual(body.indexOf(marker) > 7000, true);
			strictEqual(body.trimEnd().slice(-32), last.slice(-32));
			strictEqual(body.length - body.indexOf(marker) - marker.length > 7900, true);
			strictEqual(shape(`${first}${last}`).output.includes(last.slice(-64)), true);
		}
		// A word before the long token must not pull the head back to it.
		const afterWord = excerpt(`a ${filler(40_000, "q")}\n${filler(40_000, "w")}\n`);
		strictEqual(afterWord.indexOf(marker) > 7000, true);
		const live = shapeBashProgress(filler(40_000, "q"), 40_000, "bounded") as { output: string };
		strictEqual(live.output, "");
	});

	test("the trim's bound keeps a key with its value and never leaves nothing", () => {
		for (const lead of ["password:", "--token"]) {
			for (let remainder = 470; remainder < 522; remainder += 1) {
				const kept = dropShortCutHead(`${"x".repeat(remainder)} ${lead} ZQXJZQXJ tail words a b c`, cutHeadGuard());
				strictEqual(kept.startsWith("ZQXJ"), false, `${lead} remainder ${remainder}`);
			}
		}
		strictEqual(dropShortCutHead("a b ", cutHeadGuard()), "a b ");
		const tiny = shapeToolResult(
			builtin(bashTool, { path: "src/tools/bash.ts", scope: "core" }),
			{ kind: "ok", output: "x".repeat(2_000) },
			undefined,
			{
				...BASH_DEFAULT_RESULT_DISPOSITION,
				context: { mode: "bounded", maxBytes: 900 },
			},
		) as { modelContext: string };
		const marker = tiny.modelContext.indexOf("\n[… omitted …]\n");
		strictEqual(tiny.modelContext.slice(marker - 8, marker), "xxxxxxxx");
		strictEqual(tiny.modelContext.slice(-8), "xxxxxxxx");
	});

	test("run feed row fields are redacted before their bound cuts them", () => {
		const rows: CapturedJournalRow[] = [];
		const { bridge, progress } = journalBridge(rows);
		const secret = "https://user:ZQXJZQXJZQXJ@host/x";
		for (let offset = 0; offset < 40; offset += 1) {
			const text = `${"x".repeat(580 - offset)} ${secret} more`;
			const usage = { input: 1, output: 1, totalTokens: 2 };
			progress(`end${offset}`, {
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text }], usage },
			});
			progress(`reason${offset}`, {
				type: "pancode_tool_finish",
				payload: { tool: "bash", toolCallId: "c", outcome: "error", reason: `${"y".repeat(220 - offset)} ${secret} more` },
			});
		}
		bridge.stop();
		strictEqual(rows.length, 80);
		strictEqual(
			rows
				.map((row) => `${row.detail ?? ""}${row.reason ?? ""}`)
				.join("")
				.match(SECRET_LETTERS),
			null,
		);
	});

	test("a stream cut off at any offset shows no secret part in any frame, and a completed one equals one-shot", async () => {
		for (const text of CORPUS) {
			const oneShot = redactSecretString(text);
			const hidden = (frame: string, where: string) =>
				strictEqual(leaked(frame, oneShot).join(""), "", `${where} of ${JSON.stringify(text)}`);
			for (let at = 1; at <= text.length; at += 1) {
				const prefix = text.slice(0, at);
				const where = `offset ${at}`;
				for (const stopReason of CUT_OFF) {
					const fold = createWorkerProgressFold();
					fold.observe(delta(prefix), 0);
					const open = liveWorkerAnswerText(fold.snapshot().tailText, false);
					fold.observe(message([{ type: "text", text: prefix }], stopReason), 1);
					fold.observe({ type: "agent_end" }, 2);
					const snapshot = fold.snapshot();
					strictEqual(liveWorkerAnswerText(snapshot.tailText, snapshot.completed === true), open, `${stopReason} ${where}`);
					hidden(open, `${stopReason} ${where}`);
				}
				if (!sweptOffset(at, text.length)) continue;
				hidden(plainRows(thinkingPanel(prefix, "aborted", true)), `thinking ${where}`);
				hidden(await viewOf(thinkingPanel(prefix, "aborted", true)), `thinking view ${where}`);
				const killed = killedBashPanel(prefix, { outcome: "abort", aborted: true, outputEndsOpen: true });
				hidden(plainRows(killed), `killed ${where}`);
				// /views redacts a tool's rows one at a time, so a flag and its value on two lines is a gap with or without an abort.
				if (!text.includes("\n")) hidden(await viewOf(killed), `killed view ${where}`);
			}
			const fold = createWorkerProgressFold();
			fold.observe(delta(text), 0);
			fold.observe(message([{ type: "text", text }], "stop"), 1);
			fold.observe({ type: "agent_end" }, 2);
			strictEqual(fold.snapshot().completed, true);
			strictEqual(liveWorkerAnswerText(fold.snapshot().tailText, true), safeWorkerAnswerText(text), `completed ${text}`);
		}
	});

	test("what ended a stream decides whether its last URL shows", async () => {
		const url = "http://localhost:8080";
		const done = "see http://localhost:8080";
		for (const stopReason of ["stop", "toolUse"])
			strictEqual(plainRows(thinkingPanel(done, stopReason, true)).includes(url), true);
		for (const stopReason of CUT_OFF) strictEqual(plainRows(thinkingPanel(done, stopReason, true)).includes(url), false);
		const success = killedBashPanel(done, { outcome: "success", outputEndsOpen: true });
		strictEqual(plainRows(success).includes(url), true);
		strictEqual((await viewOf(success)).includes(url), true);
		const failed = killedBashPanel(done, nonzero(1));
		strictEqual(plainRows(failed).includes(url), true);
		for (const details of [
			{ outcome: "abort", outputEndsOpen: true },
			{ outcome: "timeout", outputEndsOpen: true },
			{ outcome: "output-cap", outputEndsOpen: true },
			{ outcome: "nonzero", aborted: false, timedOut: false, signal: "SIGKILL", outputEndsOpen: true },
		]) {
			const panel = killedBashPanel(done, details);
			strictEqual(plainRows(panel).includes(url), false, details.outcome);
			strictEqual((await viewOf(panel)).includes(url), false, details.outcome);
		}
		// A finished line is finished, however the process ended.
		strictEqual(plainRows(killedBashPanel(done, { outcome: "abort", outputEndsOpen: false })).includes(url), true);
		const local = (execution: object) => bashTranscript(done, execution);
		strictEqual(local({ exitCode: 0 }).includes(url), true);
		strictEqual(local({ cancelled: true }).includes(url), false);
		strictEqual(local({ exitCode: null }).includes(url), false);
		const fold = createWorkerProgressFold();
		fold.observe(delta(done), 0);
		fold.observe(message([{ type: "text", text: done }], "stop"), 1);
		fold.observe({ type: "agent_end" }, 2);
		strictEqual(fold.snapshot().completed, true);
		fold.settle(undefined, false);
		strictEqual(fold.snapshot().completed, false);
		const resumed = createWorkerProgressFold();
		resumed.observe(message([{ type: "text", text: "first" }], "stop"), 0);
		resumed.observe(delta(" https://user:ZQ"), 1);
		resumed.observe({ type: "agent_end" }, 2);
		strictEqual(resumed.snapshot().completed, false);
		const formingCall = (id: string) => {
			const panel = assistantPanel("detailed");
			const toolCall = { type: "toolCall", id, name: "bash", arguments: { command: "curl https://u:ZQXJ" } };
			panel.applyEvent({
				type: "message_update",
				assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, partial: { content: [toolCall] } },
			} as never);
			return panel;
		};
		const died = formingCall("d");
		died.applyEvent({ type: "agent_end", messages: [] } as never);
		strictEqual(plainRows(died).match(SECRET_LETTERS), null);
		const openThought = openThinkingPanel("see https://user:ZQXJ", "detailed");
		openThought.applyEvent({ type: "agent_end", messages: [] } as never);
		strictEqual(plainRows(openThought).match(SECRET_LETTERS), null);
		const worker = (settle: (stream: ReturnType<typeof createWorkerStream>) => void) => {
			const { stream, start, progress, frame } = workerStreamFixture("local", "openai");
			strictEqual(start("r", 0) !== null, true);
			progress("r", delta(done));
			settle(stream);
			return frame();
		};
		const terminal = { runId: "r", outcomeCode: null, outcomeDetail: null };
		strictEqual(worker((stream) => stream.aborted({ runId: "r" } as never)).includes(url), false);
		strictEqual(worker((stream) => stream.failed({ ...terminal, outcome: "failed" } as never)).includes(url), false);
		strictEqual(worker((stream) => stream.completed({ ...terminal, outcome: "succeeded" } as never)).includes(url), true);
		const forming = formingCall("c");
		forming.applyEvent(message([], "aborted") as never);
		forming.applyEvent({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] } as never);
		strictEqual(plainRows(forming).match(SECRET_LETTERS), null);
		strictEqual((await viewOf(forming)).match(SECRET_LETTERS), null);
	});

	test("a settled or aborted call's arguments are redacted once, not on every frame", () => {
		for (const settle of ["result", "aborted"] as const) {
			let reads = 0;
			const args = {
				get command() {
					reads += 1;
					return "curl https://u:ZQXJ@h/r";
				},
			};
			const panel = assistantPanel();
			panel.applyEvent({ type: "tool_execution_start", toolName: "bash", toolCallId: "c", args } as never);
			if (settle === "result") {
				const result = { content: [{ type: "text", text: "ok" }] };
				panel.applyEvent({
					type: "tool_execution_end",
					toolName: "bash",
					toolCallId: "c",
					isError: false,
					result,
				} as never);
			} else panel.applyEvent({ type: "agent_end", messages: [{ role: "assistant", stopReason: "aborted" }] } as never);
			// More layouts than an entry keeps, so the rows are laid out again on every frame.
			const widths = [120, 110, 100, 90];
			for (const width of widths) panel.renderRegions(width);
			const settled = reads;
			for (let frame = 0; frame < 24; frame += 1) panel.renderRegions(widths[frame % widths.length] as number);
			strictEqual(reads, settled, settle);
			strictEqual(plainRows(panel).match(SECRET_LETTERS), null, settle);
		}
	});

	test("later text cannot close what a cut-off stream was holding", () => {
		for (const stopReason of CUT_OFF) {
			const next = createWorkerProgressFold();
			next.observe(delta("clone https://user:ZQXJ"), 0);
			next.observe(message([{ type: "text", text: "clone https://user:ZQXJ" }], stopReason), 1);
			next.observe(delta("next message text"), 2);
			strictEqual(next.snapshot().tailText, "clone https://user:\n\nnext message text", String(stopReason));
			const failover = createWorkerProgressFold();
			failover.observe(delta("clone https://user:ZQXJ"), 0);
			failover.observe(message([{ type: "text", text: "clone https://user:ZQXJ" }], stopReason), 1);
			failover.restart();
			failover.observe(delta("second attempt words"), 2);
			strictEqual(failover.snapshot().tailText.match(SECRET_LETTERS), null, String(stopReason));
		}
		const noEnd = createWorkerProgressFold();
		noEnd.observe(delta("clone https://user:ZQXJ"), 0);
		noEnd.restart();
		noEnd.observe(delta("second attempt words"), 1);
		strictEqual(noEnd.snapshot().tailText, "clone https://user:\n\nsecond attempt words");
		const kept = createWorkerProgressFold();
		kept.observe(delta("see http://localhost:8080"), 0);
		kept.observe(message([{ type: "text", text: "see http://localhost:8080" }], "stop"), 1);
		kept.restart();
		strictEqual(kept.snapshot().tailText, "see http://localhost:8080");
		const { stream, start, progress, frame } = workerStreamFixture("t", "o");
		start("r1", 0);
		progress("r1", delta("clone https://user:ZQXJ"));
		progress("r1", message([{ type: "text", text: "x" }], "error"));
		start("r2", 1);
		progress("r2", delta("second attempt words"));
		strictEqual(frame().match(SECRET_LETTERS), null);
		stream.completed({ runId: "r2", outcome: "succeeded", outcomeCode: null, outcomeDetail: null } as never);
		strictEqual(frame().match(SECRET_LETTERS), null);
	});

	test("every killed tool result holds each stream's tail, and exit codes tell a kill from a failure", async () => {
		const url = "http://localhost:8080";
		const panelOf = (name: string, text: string, details: object) =>
			finishedToolPanel(name, text, { details, isError: true });
		const script = (stdout: string, stderr: string) =>
			`run_script aborted: python3 s.py\n--- stdout tail ---\n${stdout}\n--- stderr tail ---\n${stderr}\nthe run was cancelled; the logs end where the script was stopped`;
		for (const details of [
			{ outcome: "aborted", aborted: true },
			{ outcome: "timed-out", timedOut: true },
			{ outcome: "failed", aborted: false, timedOut: false, exitCode: 137 },
		]) {
			for (const [stdout, stderr] of [
				["clone https://user:ZQXJ", "(empty)"],
				["(empty)", "clone https://user:ZQXJ"],
			] as const) {
				const panel = panelOf("run_script", script(stdout, stderr), details);
				strictEqual(plainRows(panel).match(SECRET_LETTERS), null, JSON.stringify(details));
				strictEqual((await viewOf(panel)).match(SECRET_LETTERS), null, JSON.stringify(details));
			}
		}
		for (const [label, stdout, details] of [
			["complete line on abort", `see ${url}\n`, { outcome: "aborted", aborted: true }],
			["open line on success", `see ${url}`, { outcome: "succeeded", exitCode: 0 }],
		] as const) {
			const panel = panelOf("run_script", script(stdout, "(empty)"), details);
			strictEqual(plainRows(panel).includes(url), true, label);
		}
		const verified = panelOf("verify", "verify: command exited with code 137 before judgement: clone https://user:ZQXJ", {
			aborted: true,
			timedOut: false,
			exitCode: 137,
		});
		strictEqual(plainRows(verified).match(SECRET_LETTERS), null);
		const running = panelOf("run_script", "x", {});
		running.applyEvent({ type: "tool_execution_start", toolCallId: "d", toolName: "run_script", args: {} } as never);
		running.applyEvent({
			type: "tool_execution_update",
			toolCallId: "d",
			toolName: "run_script",
			args: {},
			partialResult: {
				content: [{ type: "text", text: script("clone https://user:ZQXJ", "(no output yet)") }],
				details: { progress: { elapsedMs: 1 } },
			},
		} as never);
		strictEqual(plainRows(running).match(SECRET_LETTERS), null);
		const failed = (exitCode: number) => `see https://user:ZQXJ\n\nbash: command failed (exit ${exitCode})`;
		for (const exitCode of [124, 128, 137, 143]) {
			const panel = killedBashPanel("see https://user:ZQXJ", nonzero(exitCode));
			strictEqual(plainRows(panel).match(SECRET_LETTERS), null, String(exitCode));
			strictEqual((await viewOf(panel)).match(SECRET_LETTERS), null, String(exitCode));
			strictEqual(plainRows(panelOf("bash", failed(exitCode), {})).match(SECRET_LETTERS), null, `no details ${exitCode}`);
			const shell = bashTranscript("see https://user:ZQXJ", { exitCode });
			strictEqual(shell.match(SECRET_LETTERS), null, `operator ${exitCode}`);
		}
		for (const exitCode of [1, 2, 127]) {
			const panel = killedBashPanel(`see ${url}`, nonzero(exitCode));
			strictEqual(plainRows(panel).includes(url), true, String(exitCode));
			strictEqual(bashTranscript(`see ${url}`, { exitCode }).includes(url), true, `operator ${exitCode}`);
		}
		const cancelled = (output: string) => {
			const panel = createChatPanel({ now: () => 1_000, getOutputStyle: () => "detailed" });
			rehydrateChatPanelFromTurns(panel, [
				{
					kind: "bashExecution",
					turnId: "b",
					parentTurnId: null,
					timestamp: "2026-01-01T00:00:00.000Z",
					command: "run",
					output,
					exitCode: null,
					cancelled: true,
					truncated: false,
					excludeFromContext: false,
				},
			] as never);
			return plainRows(panel);
		};
		strictEqual(cancelled("Local: http://localhost:5173\n").includes("http://localhost:5173"), true);
		strictEqual(cancelled("Local: http://localhost:5173").includes("http://localhost:5173"), false);
	});

	test("what finished stays shown: an earlier message, a finished stderr line, a tool's own timeout", () => {
		const url = "http://localhost:8080";
		for (const stopReason of CUT_OFF) {
			const fold = createWorkerProgressFold();
			fold.observe(delta(`Server at ${url}`), 0);
			fold.observe(message([{ type: "text", text: `Server at ${url}` }], "toolUse"), 1);
			fold.observe(message([], stopReason), 2);
			strictEqual(fold.snapshot().tailText, `Server at ${url}`, String(stopReason));
			fold.restart();
			strictEqual(fold.snapshot().tailText, `Server at ${url}`, `restart ${stopReason}`);
		}
		const running = (stdout: string, stderr: string) => {
			const text = `run_script: running\n--- stdout tail ---\n${stdout}\n--- stderr tail ---\n${stderr}`;
			const panel = assistantPanel("detailed");
			const call = { toolCallId: "c", toolName: "run_script", args: {} };
			panel.applyEvent({ type: "tool_execution_start", ...call } as never);
			panel.applyEvent({
				type: "tool_execution_update",
				...call,
				isError: false,
				partialResult: { content: [{ type: "text", text }], details: { progress: { elapsedMs: 1 } } },
			} as never);
			return plainRows(panel);
		};
		const empty = "(no output yet)";
		const line = `Listening on ${url}\n`;
		for (const [label, stdout, stderr] of [
			["finished stderr", empty, line],
			["multiline stderr", empty, `${line}next line\n`],
			["finished stdout", line, empty],
		] as const)
			strictEqual(running(stdout, stderr).includes(url), true, label);
		const open = "clone https://user:ZQXJ";
		strictEqual(running(empty, open).match(SECRET_LETTERS), null, "open stderr");
		strictEqual(running(open, empty).match(SECRET_LETTERS), null, "open stdout");
		const collect = `worker r1 said: Server at ${url}\n\ncollect waited 5ms; the runs keep running normally.`;
		for (const [tool, text, details] of [
			["monitor", collect, { timedOut: true, waitedMs: 5 }],
			["monitor", collect, { outcome: "failed", exitCode: 137, timedOut: true, waitedMs: 5 }],
		] as const)
			strictEqual(
				plainRows(finishedToolPanel(tool, text, { details, isError: false })).includes(url),
				true,
				JSON.stringify(details),
			);
	});

	test("replay and /resume hide what the live view hid", async () => {
		const entry = (turnId: string, role: string, payload: unknown, parentTurnId: string | null) => ({
			kind: "message",
			turnId,
			parentTurnId,
			// Mid-month at noon renders "May 15" in every time zone; a January date prints "Jan", whose J is a secret letter.
			timestamp: "2026-05-15T12:00:00.000Z",
			role,
			payload,
		});
		const replay = (...entries: unknown[]) => {
			const panel = createChatPanel({ now: () => 1_000, getOutputStyle: () => "detailed" });
			rehydrateChatPanelFromTurns(panel, entries as never);
			return panel;
		};
		const thinking = (stopReason?: string) => [
			entry("u", "user", { text: "go" }, null),
			entry(
				"a",
				"assistant",
				{
					content: [{ type: "thinking", thinking: "see https://user:ZQXJ" }],
					...(stopReason === undefined ? {} : { stopReason }),
				},
				"u",
			),
		];
		for (const stopReason of ["aborted", "error", "length", undefined]) {
			const panel = replay(...thinking(stopReason));
			strictEqual(plainRows(panel).includes("https://user:"), true, String(stopReason));
			strictEqual(plainRows(panel).match(SECRET_LETTERS), null, String(stopReason));
			strictEqual((await viewOf(panel)).match(SECRET_LETTERS), null, String(stopReason));
		}
		strictEqual(plainRows(replay(...thinking("stop"))).includes("ZQXJ"), true);
		const tool = (details: unknown) => [
			entry("u", "user", { text: "go" }, null),
			entry(
				"a",
				"assistant",
				{ content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command: "x" } }], stopReason: "toolUse" },
				"u",
			),
			entry("tc", "tool_call", { toolCallId: "c", name: "bash", args: { command: "x" } }, "a"),
			entry(
				"tr",
				"tool_result",
				{
					toolCallId: "c",
					outcome: "error",
					result: {
						content: [{ type: "text", text: `see https://user:ZQXJ\n\n${KILLED_STATUS}` }],
						...(details === undefined ? {} : { details }),
					},
				},
				"tc",
			),
		];
		for (const details of [{ outcome: "abort", aborted: true }, undefined]) {
			const panel = replay(...tool(details));
			strictEqual(plainRows(panel).includes("https://user:"), true, JSON.stringify(details));
			strictEqual(plainRows(panel).match(SECRET_LETTERS), null, JSON.stringify(details));
			strictEqual((await viewOf(panel)).match(SECRET_LETTERS), null, JSON.stringify(details));
		}
	});

	test("live command output holds only an open last line", () => {
		const options = { rail: "", railWidth: 0 };
		const rows = (text: string) => new LiveToolView().outputRows(text, 5, 200, options).join("\n");
		strictEqual(rows("clone https://u:ZQ"), "clone https://u:");
		strictEqual(rows("listening on http://h:8080\n"), "listening on http://h:8080");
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

	test("userinfo redaction counts once, survives a second pass and spans display frames", () => {
		const tally = createRedactionTally();
		const once = redactSecretsText("clone https://u:ZQXJ@h/r", tally);
		strictEqual(once, "clone https://u:[redacted:url-userinfo]@h/r");
		strictEqual(redactSecretsText(once, tally), once);
		strictEqual(redactSecretsText(redactSecretString("https://u:ZQXJ@h"), tally), "https://u:[redacted]@h");
		strictEqual(redactSecretString(once), once);
		const deeper = redactSecretsText("https://a:b:ZQ@h", tally);
		strictEqual(deeper, "https://a:[redacted:url-userinfo]@h");
		strictEqual(redactSecretsText(deeper, tally), deeper);
		strictEqual(redactSecretString("https://u:ZQ[redacted:abc]@h"), "https://u:[redacted]@h");
		strictEqual(tally.count, 2);
		deepStrictEqual(redactSecretSegments(["clone https://u:ZQ", "XJ@h/r"], createRedactionTally()), [
			"clone https://u:[redacted:url-userinfo]",
			"[redacted:url-userinfo]@h/r",
		]);
		const summary = deterministicDiagnosticSummary("fatal: https://u:ZQXJ@h/r\n", 1024);
		deepStrictEqual(summary, { text: "fatal: https://u:[redacted:url-userinfo]@h/r", redactions: 1, complete: false });
	});

	test("redacting a styled worker row keeps its escapes whole and its width on budget", () => {
		const reset = "\u001b[0m";
		const muted = "\u001b[38;2;137;128;113m";
		const styled = `does not govern auth-token ${reset}${muted} · ≥5,770,768 · 119 calls${reset}`;
		const row = redactSecretString(styled);
		strictEqual(row.includes(`${muted}`), true);
		strictEqual(stripTerminalSequences(row).includes(";2;137"), false);
		const hidden = redactSecretString(`--token ${muted}ZQXJSECRET${reset} next`);
		strictEqual(stripTerminalSequences(hidden), "--token [redacted] next");
		strictEqual(hidden.endsWith(`${muted}${reset} next`), true);
		const split = stripTerminalSequences(redactSecretString(`API_TO${muted}KEN=ZQXJSECRET${reset}`));
		strictEqual(split, "API_TOKEN=[redacted]");
		const link = redactSecretString("\u001b]8;;https://h/a?token=ZQXJSECRET\u0007site\u001b]8;;\u0007");
		strictEqual(link.includes("ZQXJSECRET"), false);
		strictEqual(stripTerminalSequences(link), "site");

		const text =
			"The new per-target timeout is only for model requests and it does not govern auth-token x refresh or login";
		const telemetry = {
			row: { tokens: { display: "≥5,770,768 (1 call unknown)" } },
			activity: { toolCalls: { display: "119" }, elapsed: { display: "30m" } },
		};
		const entry = {
			runId: "r",
			agentId: "architect",
			task: "t",
			text,
			pending: true,
			runtime: {},
			progress: { phase: "writing" },
		};
		for (let width = 40; width <= 180; width += 1) {
			for (const line of renderWorkerEntryLines(entry as never, width, { telemetry: telemetry as never })) {
				strictEqual(stripTerminalSequences(line).includes(";2;"), false, `width ${width}: ${JSON.stringify(line)}`);
				strictEqual(visibleWidth(line) <= width, true, `width ${width}: ${visibleWidth(line)} ${JSON.stringify(line)}`);
			}
		}
	});

	test("no secret survives redaction wherever a styled line holds it, and every SGR sequence stays whole", () => {
		const secret = "ZQXJSECRET";
		const sgr = "\u001b[38;2;137;128;113m";
		const reset = "\u001b[0m";
		const end = "\u001b\\";
		const cases = {
			plain: `--token ${secret} next`,
			"styled on both sides": `${sgr}--token ${reset}${sgr}${secret}${reset} next`,
			"split by SGR": `--token ZQXJ${sgr}SECRET${reset} next`,
			"OSC payload": `\u001b]8;;https://h/a?token=${secret}\u0007site\u001b]8;;\u0007 ${sgr}x${reset}`,
			"DCS payload": `\u001bPq;token=${secret}${end} ${sgr}x${reset}`,
			"SOS payload": `\u001bXtoken=${secret}${end} ${sgr}x${reset}`,
			"PM payload": `\u001b^token=${secret}${end} ${sgr}x${reset}`,
			"APC payload": `\u001b_token=${secret}${end} ${sgr}x${reset}`,
			"named outside an APC payload": `--token \u001b_${secret}${end} ${sgr}x${reset}`,
			"twice in one line": `--token ${secret} ${sgr}mid${reset} API_KEY=${secret}`,
		};
		// biome-ignore lint/suspicious/noControlCharactersInRegex: an SGR escape is what this test counts.
		const sgrOf = (text: string) => text.match(/\u001b\[[0-9;]*m/gu) ?? [];
		for (const [name, line] of Object.entries(cases)) {
			const out = redactSecretString(line);
			strictEqual(/ZQXJ|SECRET/u.test(out), false, `${name}: ${JSON.stringify(out)}`);
			strictEqual(/ZQXJ|SECRET/u.test(stripTerminalSequences(out)), false, `${name}: stripped`);
			deepStrictEqual(sgrOf(out), sgrOf(line), name);
		}
	});

	test("a /views row whose redaction outgrows it is fitted to its width again", async () => {
		const text = "it does not govern auth-token x refresh or login in any code path that exists and auth-token y";
		const panel = finishedToolPanel("bash", text, { isError: false, args: { command: "run" }, panel: assistantPanel() });
		for (const artifact of panel.inspectionArtifacts()) {
			const { render } = await artifact.load();
			for (let width = 20; width <= 120 && render !== undefined; width += 1) {
				for (const row of render(width)) strictEqual(visibleWidth(row) <= width, true, `${width}: ${JSON.stringify(row)}`);
			}
		}
	});

	test("a run feed releases held text only at a message that stopped on purpose", () => {
		const open = "clone https://user:ZQXJ";
		for (const stopReason of ["stop", "toolUse"]) {
			const end: RunEventJournalBody = { kind: "event", type: "message_end", stopReason };
			strictEqual(feedRows(`done-${stopReason}`, "well ", open, end), `well ${open}[message_end]`);
		}
		strictEqual(
			feedRows("dev-server", "see http://localhost:8080", MESSAGE_STOP, "next message "),
			"see http://localhost:8080[message_end]",
		);
		for (const stopReason of ["length", "error", "aborted", "unknown"]) {
			const end: RunEventJournalBody = { kind: "event", type: "message_end", stopReason };
			strictEqual(
				feedRows(`cut-${stopReason}`, open, end, "the next message is whole ", MESSAGE_STOP),
				"clone https://user:[message_end]the next message is whole [message_end]",
			);
		}
		const attempt: RunEventJournalBody = { kind: "event", type: "attempt_start", detail: "retry" };
		strictEqual(
			feedRows("retried", open, attempt, "second try ", MESSAGE_STOP),
			"clone https://user:[attempt_start]second try [message_end]",
		);
		strictEqual(
			feedRows("died", open, { kind: "result", outcome: "failed", exitCode: 1 }, { kind: "terminal", outcome: "failed" }),
			"clone https://user:[result][terminal]",
		);
	});

	test("a row arriving mid-text splits nothing and loses nothing on a completed run", () => {
		const cases = [
			"https://user:ZQXJZQXJ@host/repo",
			"password: ZQXJZQXJ",
			"password = ZQXJZQXJ",
			"password=ZQXJZQXJ",
			"Authorization: Bearer ZQXJZQXJ",
		];
		let run = 0;
		for (const secret of cases) {
			const text = `before words ${secret} after words here now`;
			for (let offset = 1; offset < text.length; offset += 1) {
				run += 1;
				const rows = feedRows(`mid-${run}`, text.slice(0, offset), WARNING, text.slice(offset), MESSAGE_STOP);
				const where = `offset ${offset} of ${text}`;
				strictEqual(rows.match(SECRET_LETTERS), null, where);
				const shown = rows.replace("[route_warning]", "").replace("[message_end]", "");
				strictEqual(shown, redactSecretsText(text, createRedactionTally()), where);
			}
		}
	});

	test("the end of a text block releases the carry in order, for a runtime whose tools run inside one message", () => {
		const tool: RunEventJournalBody = { kind: "event", type: "pancode_tool_start", tool: "bash" };
		strictEqual(
			feedRows("in-order", "let me check the file", tool, "it looks fine", MESSAGE_STOP),
			"let me check the file[pancode_tool_start]it looks fine[message_end]",
		);
	});

	test("the run feed's bound never splits a password across rows and keeps what a long harmless token cannot hide", () => {
		const long = "q".repeat(4100);
		const rest = " words here now ";
		const bound = feedRows("bound", `${long}https://user:ZQXJ`, "ZQXJ@host/x next", rest, MESSAGE_STOP);
		strictEqual(bound, `${long}https://user:[redacted:url-userinfo]@host/x next words here now [message_end]`);
		const oversized = feedRows("over", `https://user:${"Z".repeat(5000)}`, "ZQ@host/x next", rest, MESSAGE_STOP);
		strictEqual(oversized.match(SECRET_LETTERS), null);
		strictEqual(oversized.endsWith(`words here now [message_end]`), true);
		const name = feedRows("name", `${long} https://user`, ":ZQXJ@host/x next", rest, MESSAGE_STOP);
		strictEqual(name.match(SECRET_LETTERS), null);
		const scheme = feedRows("scheme", `${long} https:/`, "/user:ZQXJ@host/x next", rest, MESSAGE_STOP);
		strictEqual(scheme.match(SECRET_LETTERS), null);
		const key = feedRows("key", `${long}password:`, " ZQXJ next", rest, MESSAGE_STOP);
		strictEqual(key.match(SECRET_LETTERS), null);
		const url = `https://example.com/${"q".repeat(5000)}`;
		strictEqual(feedRows("plain", url, "/rest next", rest, MESSAGE_STOP), `${url}/rest next${rest}[message_end]`);
		const cut = feedRows("message", `${long}https://user:ZQXJ`, MESSAGE_STOP, "whole next message ", MESSAGE_STOP);
		// A message that stopped on purpose settled the URL with no `@`, with or without a bound in it, so it reads whole.
		strictEqual(cut, `${long}https://user:ZQXJ[message_end]whole next message [message_end]`);
	});

	test("writer eviction keeps a run's held text and its discard", () => {
		appendRunFeed("held", { kind: "event", type: "text", detail: "see https://user:ZQ" });
		appendRunFeed("guarded", { kind: "event", type: "text", detail: `${"q".repeat(4100)}https://user:ZQ` });
		for (let index = 0; index < 300; index += 1) feedRows(`other-${index}`, "some words", MESSAGE_STOP);
		const held = feedRows("held", "XJ@host/x next words", MESSAGE_STOP);
		strictEqual(held.match(SECRET_LETTERS), null);
		strictEqual(held, "see https://user:[redacted:url-userinfo]@host/x next words[message_end]");
		const guarded = feedRows("guarded", "XJ@host/x next words here now ", MESSAGE_STOP);
		strictEqual(guarded.match(SECRET_LETTERS), null);
		strictEqual(guarded.endsWith("words here now [message_end]"), true);
	});

	test("a cut-off message's text on its message_end row keeps its open URL back", () => {
		const rows: CapturedJournalRow[] = [];
		const { bridge, progress } = journalBridge(rows);
		const send = (runId: string, stopReason: string | undefined) =>
			progress(runId, {
				type: "message_end",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "clone https://user:ZQXJ" }],
					usage: { input: 1, output: 1, totalTokens: 2 },
					...(stopReason === undefined ? {} : { stopReason }),
				},
			});
		for (const stopReason of ["length", "aborted", "error", undefined]) send(`cut-${stopReason}`, stopReason);
		send("done", "stop");
		bridge.stop();
		deepStrictEqual(
			rows.map((row) => [row.detail, row.stopReason]),
			[
				["clone https://user:", "length"],
				// An aborted or failed message projects no text of its own.
				[undefined, "aborted"],
				[undefined, "error"],
				["clone https://user:", "unknown"],
				["clone https://user:ZQXJ", "stop"],
			],
		);
	});

	test("live command output keeps stdout's open URL back past stderr, and a finished line still releases", () => {
		const shown = (stdout: string, stderr: string) => liveBashRows(combineLiveBashOutput({ stdout, stderr }));
		strictEqual(shown("curl https://user:ZQXJ", "retrying\n"), "curl https://user:\nretrying");
		strictEqual(shown("curl https://user:ZQXJ", "retrying"), "curl https://user:\nretrying");
		strictEqual(shown("curl https://user:ZQXJ@host/x\n", "retrying\n"), "curl https://user:[redacted]@host/x\nretrying");
		strictEqual(shown("listening on http://h:8080\n", "retrying\n"), "listening on http://h:8080\nretrying");
		strictEqual(shown("listening on http://h:8080/x", "retrying\n"), "listening on http://h:8080/x\nretrying");
		strictEqual(shown("", "curl https://user:ZQXJ"), "curl https://user:");
		strictEqual(shown("curl https://user:ZQXJ", ""), "curl https://user:");
	});

	test("a worker's stream reaches the feed file held when it dies and whole when it stops", () => {
		const { bridge, progress, send } = journalBridge();
		const end = (stopReason: string) => ({
			type: "message_end",
			message: { role: "assistant", content: [], usage: { input: 1, output: 1, totalTokens: 2 }, stopReason },
		});
		const open = "clone https://user:ZQXJ";
		progress("stopped", { type: "text_delta", delta: open });
		progress("stopped", end("stop"));
		send("run.completed", { runId: "stopped", agentId: "a", outcome: "completed", outcomeDetail: null });
		progress("aborted", { type: "text_delta", delta: open });
		progress("aborted", end("aborted"));
		send("run.failed", { runId: "aborted", agentId: "a", outcome: "failed", outcomeDetail: null });
		progress("killed", { type: "text_delta", delta: open });
		send("run.failed", { runId: "killed", agentId: "a", outcome: "failed", outcomeDetail: null });
		bridge.stop();
		const text = (runId: string) => feedRows(runId).replace(/^\[open\]/u, "");
		strictEqual(text("stopped"), `${open}[message_end][result][terminal]`);
		strictEqual(text("aborted"), "clone https://user:[message_end][result][terminal]");
		strictEqual(text("killed"), "clone https://user:[result][terminal]");
	});

	test("a quoted secret that holds spaces stays hidden one-shot, in every frame and across appends", () => {
		const words = /firstpart|midpart|secondpart/u;
		for (const quote of ['"', "'"]) {
			for (const text of [
				`PASSWORD=${quote}firstpart secondpart${quote} ./sync`,
				`deploy --token=${quote}firstpart secondpart${quote} now`,
				`curl -H ${quote}Authorization: Basic firstpart secondpart${quote} x`,
				`db:\n  password: ${quote}firstpart midpart secondpart${quote}\n  host: h`,
			]) {
				const oneShot = redactSecretString(text);
				ok(!words.test(oneShot), oneShot);
				for (let at = 1; at <= text.length; at += 1) {
					const frame = redactStreamingSecretString(text.slice(0, at));
					ok(!words.test(frame), frame);
					const projection = new RedactedStringProjection();
					const shown = `${projection.project(text.slice(0, at))}\n${projection.project(text)}`;
					ok(!words.test(shown), shown);
					strictEqual(projection.project(text, true), oneShot);
				}
			}
		}
		strictEqual(redactSecretString('author: "Jane Doe"'), 'author: "Jane Doe"');
		strictEqual(redactSecretString('token: "$GITHUB_TOKEN"'), 'token: "$GITHUB_TOKEN"');
	});

	test("the quoted-secret pass stays linear on 64 KB runs of name characters and spaces", () => {
		// Quadratic before the bounds: about 8 s for the name runs and 1.5 s for the space run. The generous bound keeps a
		// loaded host from flaking.
		for (const text of [
			`password="x" ${"-".repeat(65_536)}`,
			`'token' ${"a-".repeat(32_768)}`,
			`"key:${" ".repeat(262_144)}`,
		]) {
			const started = performance.now();
			redactSecretString(text);
			ok(performance.now() - started < 1_000, text.slice(0, 16));
		}
	});
});

// Secrets draw on letters nothing else here uses, so one leaked character is enough to fail.
const ASCII_SECRET_LETTERS = /[ZQXJ]/u;

/** Feed a run through the writer and read back the text of its rows. */
function feedText(runId: string, ...items: (string | RunEventJournalBody)[]): string[] {
	for (const item of items) {
		appendRunFeed(runId, typeof item === "string" ? { kind: "event", type: "text", detail: item } : item);
	}
	drainDeferredWritesSync();
	return readFileSync(runFeedPath(runId, pancodeStateDir()), "utf8")
		.trim()
		.split("\n")
		.map((raw) => JSON.parse(raw) as { type?: string; detail?: string })
		.filter((row) => row.type === "text")
		.map((row) => row.detail ?? "");
}

function filterChunks(chunks: Iterable<string>, completed: boolean): string {
	const filter = new UrlCredentialStreamFilter();
	let sent = "";
	for (const chunk of chunks) sent += filter.push(chunk);
	return sent + filter.end(completed);
}

const updateFrame = (inner: object): unknown =>
	projectDispatchJsonEvent({ type: "message_update", assistantMessageEvent: inner });
const innerOf = (frames: unknown[]): Record<string, unknown>[] =>
	frames.map((frame) => (frame as { assistantMessageEvent: Record<string, unknown> }).assistantMessageEvent);

function humanAnswer(answer: string, fields: object): string {
	const unknown = { kind: "unknown", reason: "not-observed" };
	return formatDispatchHumanOutput(answer, {
		runId: "r",
		agentId: "a",
		exitCode: 1,
		connectionId: "t",
		wireModelId: "m",
		startedAt: "2026-01-01T00:00:00Z",
		endedAt: "2026-01-01T00:00:01Z",
		spend: { totalTokens: unknown, usage: { reasoning: unknown } },
		quality: {},
		...fields,
	} as never);
}

const CREDENTIAL_URL = "https://alice:hunter2@git.example.com/r.git";
const SAFE_URL = "https://alice:[redacted]@git.example.com/r.git";

/** Run a headless turn over a stub chat that settles one message, and read what reached stdout. */
async function headlessStdout(
	mode: "text" | "json",
	message: object,
	events: object[] = [],
	stderr: string[] = [],
): Promise<string> {
	let handler: (event: unknown) => void = () => {};
	const stub: Record<string, unknown> = {
		onEvent: (next: (event: unknown) => void) => {
			handler = next;
			return () => {};
		},
		getSessionId: () => null,
		submit: async () => {
			handler({ type: "agent_start" });
			for (const event of events) handler(event);
			handler({ type: "message_end", message });
			handler({ type: "turn_end", message, toolResults: [] });
			handler({ type: "agent_end", messages: [message] });
		},
		whenIdle: async () => {},
		lastRunSnapshot: () => null,
		isStreaming: () => false,
	};
	const chat = new Proxy(stub, { get: (target, key) => (key in target ? target[key as string] : undefined) });
	return captureOutput(
		() =>
			runHeadlessMainAgent(
				chat as never,
				{
					prompt: "x",
					mode,
					shutdown: { onDrain() {}, getExitCode: () => 0, isShuttingDown: () => false },
				} as never,
			),
		stderr,
	);
}

/** Without a separate stderr sink, retain the order of writes to both streams. */
async function captureOutput(run: () => Promise<unknown>, stderr?: string[]): Promise<string> {
	const written: string[] = [];
	const write = process.stdout.write;
	const writeError = process.stderr.write;
	process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]): boolean => {
		written.push(String(chunk));
		for (const argument of rest) if (typeof argument === "function") argument();
		return true;
	}) as typeof process.stdout.write;
	process.stderr.write = stderr
		? (((chunk: string | Uint8Array): boolean => {
				stderr.push(String(chunk));
				return true;
			}) as typeof process.stderr.write)
		: process.stdout.write;
	try {
		await run();
	} finally {
		process.stdout.write = write;
		process.stderr.write = writeError;
	}
	return written.join("");
}

const assistantAnswer = (text: string, stopReason = "stop"): object => ({
	role: "assistant",
	stopReason,
	content: [{ type: "text", text }],
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
});

interface AcpFake {
	transport: AcpJsonRpcPeerTransport;
	updates: () => Record<string, unknown>[];
	call: (method: string, params: unknown) => Promise<unknown>;
}

function acpFake(): AcpFake {
	const handlers = new Map<string, (params: unknown) => unknown>();
	const updates: Record<string, unknown>[] = [];
	const closers: (() => void)[] = [];
	const transport: AcpJsonRpcPeerTransport = {
		closed: false,
		request: async () => ({}) as never,
		notify: (method, params) => {
			if (method === "session/update") updates.push((params as { update: Record<string, unknown> }).update);
		},
		onRequest: (name, handler) => {
			handlers.set(name, handler);
			return () => handlers.delete(name);
		},
		onNotification: () => () => {},
		onClose: (handler) => {
			closers.push(handler);
			return () => {};
		},
		close: () => {
			for (const closer of closers) closer();
		},
	};
	return {
		transport,
		updates: () => updates,
		call: async (method, params) => await handlers.get(method)?.(params),
	};
}

async function livePromptUpdates(events: object[]): Promise<Record<string, unknown>[]> {
	const live = acpFake();
	let emit: (event: unknown) => void = () => {};
	const served = servePancodeAcpAgent({
		transport: live.transport,
		cwd: process.cwd(),
		chat: {
			submit: async () => {
				for (const event of events) emit(event);
				emit({ type: "message_end", message: assistantAnswer("done") });
			},
			cancel: () => {},
			onEvent: (handler: (event: unknown) => void) => {
				emit = handler;
				return () => {};
			},
			isStreaming: () => false,
			getSessionId: () => null,
		},
	} as never);
	try {
		await live.call("initialize", { protocolVersion: 1 });
		const created = (await live.call("session/new", { cwd: process.cwd(), mcpServers: [] })) as { sessionId: string };
		await live.call("session/prompt", { sessionId: created.sessionId, prompt: [{ type: "text", text: "go" }] });
	} finally {
		live.transport.close();
		await served;
	}
	return live.updates();
}

const sessionMeta = (id: string, cwd: string) => ({
	id,
	cwd,
	cwdHash: "hash",
	createdAt: "2026-11-04T00:00:00.000Z",
	endedAt: null,
	model: null,
	connection: null,
});

function serveStoredSession(
	meta: ReturnType<typeof sessionMeta>,
	storage: object,
	readSessionEntries: () => object[] = () => [],
) {
	const live = acpFake();
	const session = {
		current: () => meta,
		create: () => meta,
		resume: () => meta,
		checkpoint: async () => {},
		flushAppends: () => {},
		tree: () => ({ leafId: null }),
		leafId: () => null,
		...storage,
	};
	const served = servePancodeAcpAgent({
		transport: live.transport,
		session,
		cwd: meta.cwd,
		autonomy: () => "default",
		chat: {
			submit: async () => {},
			whenSettled: async () => {},
			cancel: () => {},
			onEvent: () => () => {},
			isStreaming: () => false,
			getSessionId: () => meta.id,
			resetForSession: () => {},
		},
		labelOperatorCommand: () => null,
		readSessionEntries,
		buildReplayMessages: () => [],
	} as never);
	return { live, served };
}

const FAILED_FETCH = "fetch failed for https://alice:hunter2@proxy.example/v1, BASE_TOKENS=100 and --token to pass";
const SAFE_FETCH = "fetch failed for https://alice:[redacted]@proxy.example/v1, BASE_TOKENS=100 and --token to pass";

const OPAQUE = "clone https://abcdef0123456789abcdef0123456789";

const PARAM_SECRET = "hunter2XY";
const BOUND_LEAD = "x".repeat(4090);

/** Put each split across the feed's carry bound in a distinct run. */
function* boundSplits(run: string, text: string) {
	for (let cut = 0; cut <= text.length; cut += 1) {
		const rows = feedText(`${run}-${cut}`, BOUND_LEAD + text.slice(0, cut), text.slice(cut), MESSAGE_STOP);
		yield { cut, shown: rows.join("") };
	}
}

// The shapes #446 left showing: a fragment, a JSON-escaped URL, a percent-encoded one, a scheme-relative one and two JDBC forms.
const ESCAPED_SHAPES: ReadonlyArray<readonly [string, string]> = [
	["https://h/cb#access_token=ZQXJ", "https://h/cb#access_token=[redacted]"],
	["https:\\/\\/alice:ZQXJ@h\\/r", "https:\\/\\/alice:[redacted]@h\\/r"],
	["https%3A%2F%2Falice%3AZQ%40XJ%40h", "https%3A%2F%2Falice%3A[redacted]%40h"],
	["//alice:ZQXJ@h/x", "//alice:[redacted]@h/x"],
	["jdbc:oracle:thin:scott/ZQXJ@//db:1521/svc", "jdbc:oracle:thin:scott/[redacted]@//db:1521/svc"],
	["jdbc:sqlserver://db:1433;password=ZQ@XJ;", "jdbc:sqlserver://db:1433;password=[redacted];"],
	["https:\\/\\/ghp_ZQXJ0123456789ZQXJ@h\\/r", "https:\\/\\/[redacted]@h\\/r"],
	["//ghp_ZQXJ0123456789ZQXJ@h/x", "//[redacted]@h/x"],
	["https%3A%2F%2Fghp_ZQXJ0123456789ZQXJ%40h", "https%3A%2F%2F[redacted]%40h"],
];

const PLAIN = (lines: string[]): string =>
	// biome-ignore lint/suspicious/noControlCharactersInRegex: this strips the rows' own styling to read their text
	lines.join(" ").replace(/\u001b\[[0-9;:]*[A-Za-z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, "");

describe("URL credential surfaces", () => {
	test("one-shot redaction leaves compact JSON valid and untouched when it holds no credential", () => {
		for (const text of [
			'{"url":"https://example.com","email":"a@b.com"}',
			'{"a":"http://h:8080","b":"me@corp.com"}',
			'{"a":"https://h:abc/def","b":"me@corp.com"}',
			'["https://example.com:443","me@corp.com"]',
			'{"a":"https://example.com"}@x',
			'{\\"a\\":\\"http://h:8080\\",\\"b\\":\\"me@corp.com\\"}',
			'<a href="https://example.com:443">me@corp.com</a>',
			'f("https://example.com",me@corp.com)',
		]) {
			strictEqual(redactUrlCredentials(text), text);
			strictEqual(redactSecretString(text), text);
		}
	});

	test("one-shot redaction hides a credential in compact JSON and the JSON still parses", () => {
		for (const [text, redacted] of [
			['{"a":"https://u:ZQ@h/x","b":"me@corp.com"}', '{"a":"https://u:[redacted]@h/x","b":"me@corp.com"}'],
			['{"u":"https://h/?token=ZQ","e":"a@b.com"}', '{"u":"https://h/?token=[redacted]","e":"a@b.com"}'],
			['{"u":"https://me@corp.com:ZQ@h/","e":"a@b.com"}', '{"u":"https://me@corp.com:[redacted]@h/","e":"a@b.com"}'],
		] as const) {
			strictEqual(redactUrlCredentials(text), redacted);
			deepStrictEqual(Object.keys(JSON.parse(redacted)).length, 2);
		}
		// A quote with no structure after it is still password, so the rule cannot be used to show one.
		for (const text of ['https://u:Z"Q@h', 'https://u:Z"$Q@h', 'https://u:ZQ"@h', 'https://h/?token="ZQ"']) {
			ok(!ASCII_SECRET_LETTERS.test(redactUrlCredentials(text)), text);
		}
	});

	test("one-shot redaction survives a run of millions of quotes", () => {
		const quotes = '"a'.repeat(8_000_000);
		for (const text of [`a://x:${quotes}`, `?token=${quotes}`, `a://${quotes}`])
			ok(redactUrlCredentials(text).length > 0);
	});

	test("one-shot redaction reads an @ in the name, and a name with an @ has no reach past the path", () => {
		strictEqual(redactUrlCredentials("https://me@corp.com:hunter2@host/"), "https://me@corp.com:[redacted]@host/");
		for (const text of [
			"ssh://git@github.com:org/repo.git@v1",
			"ssh://git@host:2222/path@tag",
			"https://me@corp.com:8080/a@b",
			"https://me@corp.com/a:b@c",
		]) {
			strictEqual(redactUrlCredentials(text), text);
		}
	});

	test("a frame releases what a closing quote settled and still holds what a quote cannot settle", () => {
		const settled = '{"u":"https://x.io:80","d":"ppp';
		strictEqual(holdUnresolvedUserinfo(settled), settled);
		strictEqual(holdUnresolvedUserinfo('{"u":"https://u:hun"'), '{"u":"https://u:');
		strictEqual(holdUnresolvedUserinfo('https://u:Z"Q'), "https://u:");
		strictEqual(holdUnresolvedUserinfo("https://me@corp.com:hunter"), "https://me@corp.com:");
		strictEqual(holdUnresolvedUserinfo("https://me@corp.com:8080/x"), "https://me@corp.com:8080/x");
		strictEqual(holdUnresolvedUserinfo("https://me@corp.com:hunter2@ho"), "https://me@corp.com:hunter2@");
	});

	test("a run feed keeps every word of compact JSON longer than its carry", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-feed-");
		const body = "p".repeat(3000);
		const head = `{"u":"https://x.io","d":"${body}`;
		const tail = '","e":1} and the next words follow ';
		strictEqual(feedText("compact", head, body, tail, MESSAGE_STOP).join(""), head + body + tail);
		const credential = `{"u":"https://u:ZQXJ@h/x","d":"${body}`;
		const rows = feedText("compact-secret", credential, body, tail, MESSAGE_STOP).join("");
		ok(!ASCII_SECRET_LETTERS.test(rows), rows.slice(0, 80));
		ok(rows.endsWith(body + tail), rows.slice(-60));
	});

	test("a run feed bound never leaves a secret query value without its name", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-feed-");
		const long = "a".repeat(4090);
		const rows = feedText(
			"query",
			`https://h/?x=${long}&token=ZQXJZQXJ`,
			"ZQXJZQXJ&y=1 and the rest follows here ",
			MESSAGE_STOP,
		);
		ok(!rows.join("\n").match(ASCII_SECRET_LETTERS), JSON.stringify(rows.map((row) => row.slice(-40))));
		ok(rows.join("").endsWith("&y=1 and the rest follows here "), rows.join("").slice(-60));
		ok(rows.join("").includes(long));
		const value = feedText(
			"long-value",
			`https://h/?token=ZQ${"X".repeat(5000)}`,
			"ZQXJZQXJ more words to follow ",
			MESSAGE_STOP,
		);
		ok(!value.join("\n").match(ASCII_SECRET_LETTERS), JSON.stringify(value.map((row) => row.slice(0, 60))));
	});

	test("a feed's hold back checks each word of repeated secret names a bounded number of times", () => {
		for (const unit of ["password: ", "token "]) {
			const text = unit.repeat(3000);
			let checks = 0;
			const counted = (removed: string) => {
				checks += 1;
				return headGuardAfter(removed);
			};
			let carry = "";
			let guarded = 0;
			let deltas = 0;
			for (let at = 0; at < text.length; at += 8) {
				const held = holdBack(carry + text.slice(at, at + 8), guarded, counted);
				// Every word names a secret, so none of the run can leave without the value that would follow it.
				strictEqual(held.head, "");
				carry = held.tail;
				guarded = held.guardedThrough;
				deltas += 1;
			}
			strictEqual(carry, text);
			// Rescanning the carry per delta made these checks grow with the square of the run: 3.5 ms per delta at 138 KB (#448).
			ok(checks <= 4 * deltas, `${unit}: ${checks} checks for ${deltas} deltas`);
		}
	});

	test("an append-only stream waits on a long token in linear time and joins to the one-shot output", () => {
		for (const head of ["https://example.com/", "a&&b", "x:"]) {
			const filter = new UrlCredentialStreamFilter();
			const delta = "abcdefgh";
			let sent = filter.push(head);
			const count = 400_000 / delta.length;
			for (let index = 0; index < count; index += 1) sent += filter.push(delta);
			sent += filter.push(" tail ");
			sent += filter.end(true);
			strictEqual(sent, redactUrlCredentials(`${head}${delta.repeat(count)} tail `));
		}
		// A short run ahead of the wait can still resolve, so the wait must not begin before it is certain.
		const colon = new UrlCredentialStreamFilter();
		strictEqual(colon.push("see a:"), "see a");
		strictEqual(colon.push("/"), "");
		strictEqual(colon.push("b"), ":/b");
		const open = new UrlCredentialStreamFilter();
		strictEqual(open.push("a:"), "a");
		strictEqual(open.push("/"), "");
		strictEqual(open.push("/u:ZQ"), "");
		strictEqual(open.push("@h next "), "://u:[redacted]@h next ");
	});

	test("a stream cut off inside an opaque username sends none of it", () => {
		const opaque = "https://abcdef0123456789abcdef0123456789";
		strictEqual(filterChunks([`clone ${opaque}`], false), "clone https://");
		strictEqual(filterChunks(["see https://example.com"], false), "see https://example.com");
		strictEqual(filterChunks([opaque], true), opaque);
	});

	test("--json tool progress holds an open URL and leaves complete args alone", () => {
		const progress = {
			type: "tool_execution_update",
			toolCallId: "t",
			toolName: "bash",
			args: { url: "postgres://db:5432" },
			partialResult: { content: [{ type: "text", text: "cloning https://u:hunter" }] },
		};
		const [frame] = createHeadlessJsonProjector().project(progress as never) as unknown as (typeof progress)[];
		strictEqual(frame?.partialResult.content[0]?.text, "cloning https://u:");
		strictEqual(frame?.args.url, "postgres://db:5432");
	});

	test("--json dispatch tool-call fragments reassemble with the password gone, per call", () => {
		const scrub = createJsonCredentialScrub();
		const toolDelta = (contentIndex: number, delta: string): unknown =>
			updateFrame({ type: "toolcall_delta", contentIndex, delta });
		const frames = [
			...scrub.scrub(toolDelta(1, '{"url":"https://u:hun')),
			...scrub.scrub(toolDelta(2, '{"url":"https://v:ZQ')),
			...scrub.scrub(toolDelta(1, 'ter2@host/x"}')),
			...scrub.scrub(toolDelta(2, 'XJ@host/y"}')),
			...scrub.scrub(updateFrame({ type: "toolcall_end", contentIndex: 1, toolCall: { name: "bash" } })),
			...scrub.scrub(updateFrame({ type: "toolcall_end", contentIndex: 2, toolCall: { name: "bash" } })),
			...scrub.finish(true),
		];
		const deltas = (index: number): string =>
			innerOf(frames)
				.filter((inner) => inner.contentIndex === index && inner.type === "toolcall_delta")
				.map((inner) => inner.delta)
				.join("");
		strictEqual(deltas(1) + deltas(2), "");
		strictEqual(String(innerOf(frames).flatMap((inner) => inner.deltaLength ?? [])), "21,20,13,11");
	});

	test("a tool call cut off inside a URL sends none of the password", () => {
		const scrub = createJsonCredentialScrub();
		const frames = [
			...scrub.scrub(updateFrame({ type: "toolcall_delta", contentIndex: 0, delta: '{"url":"https://u:hunter' })),
			...scrub.finish(false),
		];
		ok(!JSON.stringify(frames).includes("hunter"), JSON.stringify(frames));
	});

	test("completed --json streams keep ports in tool results, user messages and finished blocks", () => {
		const projector = createHeadlessJsonProjector();
		const toolResult = {
			role: "toolResult",
			toolCallId: "t",
			toolName: "bash",
			content: [{ type: "text", text: "Server at http://localhost:8080" }],
		};
		const user = { role: "user", content: [{ type: "text", text: "connect to postgres://db.internal:5432" }] };
		for (const type of ["message_start", "message_end"]) {
			deepStrictEqual(projector.project({ type, message: toolResult } as never), [{ type, message: toolResult }]);
			deepStrictEqual(projector.project({ type, message: user } as never), [{ type, message: user }]);
		}
		const finished = (inner: object): Record<string, unknown> | undefined => {
			const scrub = createJsonCredentialScrub();
			const stop = { role: "assistant", stopReason: "stop", content: [] };
			const frames = [...scrub.scrub(updateFrame(inner)), ...scrub.scrub({ type: "message_end", message: stop })];
			return innerOf(frames.filter((frame) => (frame as { type?: string }).type === "message_update"))[0];
		};
		const toolCall = { type: "toolCall", id: "c", name: "bash", arguments: { url: "postgres://db:5432" } };
		deepStrictEqual(finished({ type: "toolcall_end", contentIndex: 1, toolCall })?.toolCall, toolCall);
		const text = "see http://localhost:8080";
		strictEqual(finished({ type: "text_end", contentIndex: 0, content: text })?.content, text);
		strictEqual(finished({ type: "thinking_end", contentIndex: 0, content: text })?.content, text);
		// A finished block still loses a password, and a cut-off assistant message still holds.
		strictEqual(
			finished({ type: "text_end", contentIndex: 0, content: "https://u:ZQXJ@h/x" })?.content,
			"https://u:[redacted]@h/x",
		);
		const scrub = createJsonCredentialScrub();
		const cut = {
			role: "assistant",
			stopReason: "aborted",
			content: [{ type: "toolCall", arguments: { u: "https://u:ZQXJ" } }],
		};
		ok(!ASCII_SECRET_LETTERS.test(JSON.stringify(scrub.scrub({ type: "message_end", message: cut }))));
	});

	test("a finished block with nothing open goes out at once, and an open one waits for its message's stop reason", () => {
		const closed = createJsonCredentialScrub();
		strictEqual(closed.scrub(updateFrame({ type: "text_end", contentIndex: 0, content: "done here" })).length, 1);
		const end = updateFrame({ type: "text_end", contentIndex: 0, content: "open https://u:hun" });
		const delta = updateFrame({ type: "text_delta", contentIndex: 0, delta: "open https://u:hun" });
		// Providers end the open block before a message the token limit stopped, so a block end alone says nothing.
		const stopped = (stopReason: string): string => {
			const scrub = createJsonCredentialScrub();
			const message = { role: "assistant", stopReason, content: [] };
			const before = [...scrub.scrub(delta), ...scrub.scrub(end)];
			ok(!JSON.stringify(before).includes("hun"), JSON.stringify(before));
			return JSON.stringify([...before, ...scrub.scrub({ type: "message_end", message })]);
		};
		ok(stopped("stop").includes('"content":"open https://u:hun"'));
		ok(!stopped("length").includes("hun"), stopped("length"));
		ok(stopped("length").includes('"content":"open https://u:"'), stopped("length"));
		const dead = createJsonCredentialScrub();
		const frames = [...dead.scrub(delta), ...dead.scrub(end), ...dead.finish(false)];
		ok(!JSON.stringify(frames).includes("hun"), JSON.stringify(frames));
		strictEqual(innerOf(frames).at(-1)?.type, "text_end");
	});

	test("a new attempt, or any message start, closes an open URL as cut off", () => {
		const textDelta = (delta: string): unknown => updateFrame({ type: "text_delta", contentIndex: 0, delta });
		const textOf = (frames: unknown[]): string =>
			innerOf(frames.filter((frame) => (frame as { type?: string }).type === "message_update"))
				.map((inner) => inner.delta)
				.join("");
		const failover = createJsonCredentialScrub();
		strictEqual(
			textOf([
				...failover.scrub(textDelta("see https://u:hun")),
				...failover.scrub(projectDispatchJsonEvent({ type: "attempt_start", runId: "r2" })),
				...failover.scrub(textDelta("Hello there ")),
			]),
			"see https://u:Hello there ",
		);
		for (const message of [
			{ role: "assistant", stopReason: "stop", content: [] },
			{ role: "user", content: [{ type: "text", text: "task" }] },
		]) {
			const scrub = createJsonCredentialScrub();
			const frames = [
				...scrub.scrub(textDelta("see https://u:hun")),
				...scrub.scrub(projectDispatchJsonEvent({ type: "message_start", message })),
			];
			strictEqual(textOf(frames), "see https://u:");
		}
	});

	test("a --json result frame holds partial output and keeps final output whole", () => {
		const scrub = createJsonCredentialScrub();
		const output = (state: string, text: string): unknown => {
			const [frame] = scrub.scrub({ type: "result", result: { exitCode: 1, output: { state, text } } });
			return (frame as { result: { output: { text: string } } }).result.output.text;
		};
		strictEqual(output("partial", "see https://u:hunter"), "see https://u:");
		strictEqual(output("final", "see http://localhost:8080"), "see http://localhost:8080");
		strictEqual(output("final", "see https://u:ZQ@h/"), "see https://u:[redacted]@h/");
	});

	test("the human answer of a run that was cut off holds an open URL", () => {
		const first = (answer: string, fields: object) => humanAnswer(answer, fields).split("\n")[0] ?? "";
		strictEqual(first("see https://u:hunter", { output: { state: "partial", text: "x" } }), "see https://u:");
		strictEqual(first("see https://u:hunter", {}), "see https://u:");
		strictEqual(first("see http://h:8080", { exitCode: 0 }), "see http://h:8080");
		strictEqual(first("see http://h:8080", { output: { state: "final", text: "x" } }), "see http://h:8080");
	});

	test("a headless main-agent answer hides URL credentials at both exits", async (t) => {
		const answer = `Use ${CREDENTIAL_URL} to clone, BASE_TOKENS=100 and --token to pass`;
		const shown = `Use ${SAFE_URL} to clone, BASE_TOKENS=100 and --token to pass`;
		await isolatePancodeEnvForTest(t, "url-surfaces-headless-");
		for (const mode of ["text", "json"] as const) {
			const output = await headlessStdout(mode, assistantAnswer(answer));
			ok(!output.includes("hunter2"), `${mode}: ${output}`);
			ok(output.includes(shown), `${mode}: ${output}`);
		}
		const whole = await headlessStdout("text", assistantAnswer("open http://localhost:8080"));
		ok(whole.includes("open http://localhost:8080"), whole);
		for (const mode of ["text", "json"] as const) {
			const cut = await headlessStdout(mode, assistantAnswer("see https://u:hunter", "length"));
			ok(!cut.includes("hunter"), `${mode}: ${cut}`);
		}
	});

	test("ACP raw records carry no URL password on a live call", async () => {
		const url = CREDENTIAL_URL;
		const bashEnd = {
			content: [{ type: "text", text: `fatal: ${url}` }],
			details: { stderr: `fatal: ${url}`, nested: [{ deep: url }] },
		};
		const updates = await livePromptUpdates([
			{ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: `git clone ${url}` } },
			{ type: "tool_execution_end", toolCallId: "c", toolName: "bash", result: bashEnd, isError: true },
		]);
		const wire = JSON.stringify(updates);
		ok(!wire.includes("hunter2"), wire);
		const start = updates.find((update) => update.sessionUpdate === "tool_call");
		deepStrictEqual(start?.rawInput, { command: `git clone ${SAFE_URL}` });
		const settled = updates.find((update) => update.sessionUpdate === "tool_call_update");
		ok(JSON.stringify(settled?.rawOutput).includes(`fatal: ${SAFE_URL}`), JSON.stringify(settled?.rawOutput));
	});

	test("an ACP raw record redacts ahead of its bound, so a cut cannot strip a password's scheme", async () => {
		const long = `${"x".repeat(ACP_MAX_STRING_BYTES - 64)} https://u:hunter2@h/ ${"y".repeat(64)}`;
		const updates = await livePromptUpdates([
			{ type: "tool_execution_start", toolCallId: "c", toolName: "bash", args: { command: long } },
		]);
		const start = updates.find((update) => update.sessionUpdate === "tool_call");
		ok(!JSON.stringify(start?.rawInput).includes("hunter"), "the raw input holds a piece of the password");
	});

	test("an ACP shell line hides URL passwords in its echo, its live output and its settled output", async () => {
		const env = await isolatePancodeEnv("url-surfaces-shell-");
		const meta = sessionMeta("acp-shell-446", env.dir);
		const { live, served } = serveStoredSession(meta, {
			appendEntry: (entry: object) => ({ ...entry, turnId: "shell" }),
			history: () => [],
			list: () => [],
		});
		const progressFrames = () =>
			live
				.updates()
				.filter((update) => update.status === "in_progress" && update.content !== undefined)
				.map((update) => JSON.stringify(update.content));
		try {
			await live.call("initialize", {
				protocolVersion: 1,
				clientCapabilities: { _meta: { "pancode/toolProgress": { version: 1 } } },
			});
			await live.call("session/new", { cwd: env.dir, mcpServers: [] });
			const result = (await live.call("_pancode/session/shell", {
				sessionId: meta.id,
				command: `echo ${CREDENTIAL_URL}`,
			})) as { output: string };
			const wire = JSON.stringify(live.updates());
			ok(!wire.includes("hunter2"), wire);
			ok(!result.output.includes("hunter2"), result.output);
			// Shell output passes the command-output mask, whose marker names the kind it hid.
			ok(result.output.includes("https://alice:[redacted:url-userinfo]@git.example.com/r.git"), result.output);
			const started = live.updates().find((update) => update.sessionUpdate === "tool_call");
			deepStrictEqual(started?.rawInput, { command: `echo ${SAFE_URL}`, excludeFromContext: false });
			strictEqual(started?.title, `echo ${SAFE_URL}`);
			// Written so the command's own echo holds no whole password. Only a held frame can keep this off the wire.
			const held = (await live.call("_pancode/session/shell", {
				sessionId: meta.id,
				command: "printf 'https://u:hun'; printf 'ter'; sleep 1; printf '2@h/ done\\n'",
			})) as { output: string };
			strictEqual(held.output.trim(), "https://u:[redacted:url-userinfo]@h/ done");
			const frames = progressFrames();
			ok(frames.length > 0, "no live frame reached the client");
			ok(!frames.some((frame) => frame.includes("hun")), JSON.stringify(frames));
			// Stderr's newline closes no URL on stdout, which is still growing behind it.
			await live.call("_pancode/session/shell", {
				sessionId: meta.id,
				command: "printf 'https://alice:hunter2'; printf 'warn\\n' >&2; sleep 1; printf '@h/ done\\n'",
			});
			const merged = progressFrames();
			ok(
				merged.some((frame) => frame.includes("warn")),
				JSON.stringify(merged),
			);
			ok(!merged.some((frame) => frame.includes("hunter2")), JSON.stringify(merged));
		} finally {
			live.transport.close();
			await served;
			env.restore();
		}
	});

	test("a provider's error reaches no headless surface with its URL password, in any mode", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-error-");
		const failed = { role: "assistant", stopReason: "error", errorMessage: FAILED_FETCH, content: [] };
		for (const mode of ["text", "json"] as const) {
			const stderr: string[] = [];
			const stdout = await headlessStdout(mode, failed, [], stderr);
			const where = mode;
			ok(!stdout.includes("hunter2"), `${where} stdout: ${stdout}`);
			ok(!stderr.join("").includes("hunter2"), `${where} stderr: ${stderr.join("")}`);
			ok(stderr.join("").includes(SAFE_FETCH), `${where} stderr: ${stderr.join("")}`);
			// The JSON stream's run_end, which the schema v2 writer reads, carries the error.
			if (mode === "json") {
				const end = stdout.trim().split("\n").at(-1) ?? "";
				strictEqual((JSON.parse(end) as { error?: string }).error, SAFE_FETCH);
			}
		}
	});

	test("a run that fails before its output carries no URL password on stderr or its schema v2 envelope", async () => {
		const output = await captureOutput(async () => {
			strictEqual(
				await withRunResultV2({ format: "json", mode: "main", verify: [] }, async () => {
					writeRunDiagnostic(`pancode run failed: ${FAILED_FETCH}\n`);
					return 1;
				}),
				1,
			);
			await withRunResultV2({ format: "json", mode: "main", verify: [] }, async () => {
				throw new Error(FAILED_FETCH);
			}).catch(() => {});
		});
		ok(!output.includes("hunter2"), output);
		ok(output.includes(SAFE_FETCH), output);
	});

	test("a blocked call's reason and a transcript notice carry no URL password on a headless run", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-blocked-");
		const blocked = {
			type: "tool_execution_end",
			toolCallId: "c",
			toolName: "bash",
			isError: true,
			outcome: "blocked",
			blockReason: `refused ${CREDENTIAL_URL}, BASE_TOKENS=100`,
			result: { content: [] },
		};
		const notice = { type: "notice", surface: "transcript", text: "retry https://alice:hunter2@h.example/r" };
		const terminal = await headlessStdout("json", assistantAnswer("done"), [blocked, notice]);
		ok(!terminal.includes("hunter2"), terminal);
		const end = JSON.parse(terminal.trim().split("\n").at(-1) ?? "") as {
			safety: { blockedAttempts: { reason?: string }[] };
		};
		strictEqual(end.safety.blockedAttempts[0]?.reason, `refused ${SAFE_URL}, BASE_TOKENS=100`);
		const stderr: string[] = [];
		const text = await headlessStdout("text", assistantAnswer("done"), [notice], stderr);
		ok(!`${text}${stderr.join("")}`.includes("hunter2"), stderr.join(""));
		ok(stderr.join("").includes("retry https://alice:[redacted]@h.example/r"), stderr.join(""));
	});

	test("every ACP client string holds no URL password: notice, locations, tool name and raw record key", async () => {
		const updates = await livePromptUpdates([
			{ type: "notice", surface: "transcript", text: "retry https://alice:hunter2@h.example/r" },
			{
				type: "tool_execution_start",
				toolCallId: "c",
				toolName: "read",
				args: { path: CREDENTIAL_URL, [CREDENTIAL_URL]: "value" },
			},
			{
				type: "tool_execution_start",
				toolCallId: "d",
				toolName: `tool ${CREDENTIAL_URL}`,
				args: {},
			},
			{
				type: "tool_execution_end",
				toolCallId: "e",
				toolName: `tool ${CREDENTIAL_URL}`,
				result: {},
				isError: true,
			},
		]);
		const wire = JSON.stringify(updates);
		ok(!wire.includes("hunter2"), wire);
		ok(wire.includes("retry https://alice:[redacted]@h.example/r"), wire);
		const read = updates.find((update) => update.sessionUpdate === "tool_call") as {
			locations?: { path: string }[];
			rawInput: Record<string, unknown>;
		};
		ok(read.locations?.[0]?.path.includes("alice:[redacted]@git.example.com"), JSON.stringify(read.locations));
		strictEqual(read.rawInput[SAFE_URL], "value");
	});

	test("ACP replay holds what a stored message that stopped short left open, and keeps what one that stopped finished", async () => {
		const env = await isolatePancodeEnv("url-surfaces-replay-");
		const meta = sessionMeta("acp-replay-446", env.dir);
		const stamp = meta.createdAt;
		const turn = (id: string, stopReason: string, text: string, parent: string | null): object[] => [
			{ kind: "message", role: "user", turnId: `u-${id}`, parentTurnId: parent, timestamp: stamp, payload: "go" },
			{
				kind: "message",
				role: "assistant",
				turnId: `a-${id}`,
				parentTurnId: `u-${id}`,
				timestamp: stamp,
				payload: { stopReason, content: [{ type: "text", text }] },
			},
		];
		const { live, served } = serveStoredSession(
			meta,
			{
				appendEntry: (entry: object) => entry,
				history: () => [meta],
				list: () => [meta],
				close: async () => {},
			},
			() => [
				...turn("1", "length", "see https://u:hunter", null),
				...turn("2", "length", "clone https://abcdef0123456789abcdef0123456789", "a-1"),
				...turn("3", "stop", "serve http://localhost:8080", "a-2"),
			],
		);
		try {
			await live.call("initialize", { protocolVersion: 1 });
			await live.call("session/load", { sessionId: meta.id, cwd: env.dir, mcpServers: [] });
			const wire = JSON.stringify(live.updates());
			ok(!wire.includes("hunter"), wire);
			ok(!wire.includes("abcdef0123456789"), wire);
			ok(wire.includes("see https://u:"), wire);
			ok(wire.includes("serve http://localhost:8080"), wire);
		} finally {
			live.transport.close();
			await served;
			env.restore();
		}
	});

	test("a journal hides a short secret query value as the display rule does", async (t) => {
		const url = "https://h/?password=hunter2&token=abc1234";
		const shown = "https://h/?password=[redacted:url-param]&token=[redacted:url-param]";
		strictEqual(redactSecretsText(url, createRedactionTally()), shown);
		const tally = createRedactionTally();
		redactSecretsText(url, tally);
		strictEqual(tally.count, 2);
		const segments = redactSecretSegments(["https://h/?password=hun", "ter2&token=abc1234"], createRedactionTally()).join(
			"",
		);
		ok(!segments.includes("hunter2") && !segments.includes("ter2") && !segments.includes("abc1234"), segments);
		// A variable's name and an earlier pass's marker stay what they are, and a long value keeps its own marker.
		strictEqual(redactSecretsText("https://h/?token=$TOK", createRedactionTally()), "https://h/?token=$TOK");
		strictEqual(
			redactSecretsText("https://h/?token=abcdefghijkl", createRedactionTally()),
			"https://h/?token=[redacted:assignment]",
		);
		strictEqual(
			redactSecretsText("pass BASE_TOKENS=100 or a&b?c", createRedactionTally()),
			"pass BASE_TOKENS=100 or a&b?c",
		);
		await isolatePancodeEnvForTest(t, "url-surfaces-journal-");
		const rows = feedText("short-secret", "get https://h/?password=hunter2&x=1 now", MESSAGE_STOP).join("");
		ok(!rows.includes("hunter2"), rows);
		ok(rows.includes("password=[redacted:url-param]&x=1 now"), rows);
	});

	test("a run feed's bound loses nothing of a run ending in a colon, whatever that colon ends", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-colon-");
		const tail = " and then more words follow";
		for (const name of ["key", "token"]) {
			const json = `{${Array.from({ length: 4700 }, (_, i) => `"${name}${i}":${i}`).join(",")}}`;
			const whole = redactSecretsText(json + tail, createRedactionTally());
			const at = json.indexOf(`"${name}332":`) + `"${name}332":`.length;
			strictEqual(feedText(`json-${name}`, json.slice(0, at), json.slice(at) + tail, MESSAGE_STOP).join(""), whole);
			// In deltas every bound falls wherever it falls, on a key, a value or a comma.
			const deltas = [...(json.match(/.{1,64}/gu) ?? []), tail];
			strictEqual(feedText(`json-deltas-${name}`, ...deltas, MESSAGE_STOP).join(""), whole);
		}
		const minified = `function f(a){return{a:a,b:${"x".repeat(4100)}:`;
		const code = feedText("minified", minified, "rest();} next word here more", MESSAGE_STOP).join("");
		strictEqual(code, `${minified}rest();} next word here more`);
		// A scheme kept back with what completes it still redacts, and a pathless URL is whole on a completed stream.
		const long = "q".repeat(4100);
		const scheme = feedText("scheme-split", `${long} https:`, "//alice:hunter2@h/x rest of it", MESSAGE_STOP).join("");
		strictEqual(scheme, `${long} https://alice:[redacted:url-userinfo]@h/x rest of it`);
		const assigned = feedText("equals-split", `${long},password=`, "hunter2hunter2,b rest of it", MESSAGE_STOP).join("");
		ok(!assigned.includes("hunter2"), assigned);
		const named = feedText("name-split", `${long}"token":`, '"hunter2hunter2","b":1 rest of it', MESSAGE_STOP).join("");
		ok(!named.includes("hunter2"), named);
		ok(named.endsWith('"b":1 rest of it'), named);
		const pathless = feedText("pathless", `${long},"u":"https://x.io`, '","b":2 rest of it', MESSAGE_STOP).join("");
		strictEqual(pathless, `${long},"u":"https://x.io","b":2 rest of it`);
	});

	test("a reply cut off inside an opaque token shows none of it at any headless or dispatch exit", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-opaque-");
		const answer = assistantAnswer(OPAQUE, "length");
		const text = await headlessStdout("text", answer);
		ok(!text.includes("abcdef0123"), text);
		ok(text.includes("clone https://"), text);
		const terminal = await headlessStdout("json", answer);
		ok(!terminal.includes("abcdef0123"), terminal);
		const finished = await headlessStdout("text", assistantAnswer(OPAQUE));
		ok(finished.includes(OPAQUE), finished);

		const flushBlock = (stopReason: string, content: object[]) => {
			const scrub = createJsonCredentialScrub();
			const held = scrub.scrub(updateFrame({ type: "text_end", contentIndex: 0, content: OPAQUE }));
			deepStrictEqual(held, [], stopReason);
			const end = projectDispatchJsonEvent({ type: "message_end", message: { role: "assistant", stopReason, content } });
			return JSON.stringify(scrub.scrub(end));
		};
		const ended = flushBlock("length", [{ type: "text", text: OPAQUE }]);
		ok(!ended.includes("abcdef0123"), ended);
		ok(ended.includes("clone https://"), ended);
		const whole = flushBlock("stop", []);
		ok(whole.includes(OPAQUE), whole);

		const partial = createJsonCredentialScrub().scrub({
			type: "result",
			result: { exitCode: 1, output: { state: "partial", text: OPAQUE } },
		});
		ok(!JSON.stringify(partial).includes("abcdef0123"), JSON.stringify(partial));

		const human = humanAnswer(OPAQUE, { output: { state: "partial", text: OPAQUE } });
		ok(!human.includes("abcdef0123"), human);

		const rows = feedText("opaque-cut", `${OPAQUE} `.trimEnd(), {
			kind: "event",
			type: "message_end",
			stopReason: "length",
		}).join("");
		ok(!rows.includes("abcdef0123"), rows);
		// An open frame still reads it as a host until its `@`, by decision.
		strictEqual(holdUnresolvedUserinfo(OPAQUE), OPAQUE);
	});

	test("a headless failure hides the password in the target URL it names", () => {
		const url = "https://alice:hunter2XY@127.0.0.1:9/v1";
		const chat = {
			lastRunSnapshot: () => ({ connectionId: "mock-chat", runtimeId: "openai-compat", connectionUrl: url }),
		} as never;
		strictEqual(
			prefixHeadlessFailure(chat, "Connection error"),
			"connection 'mock-chat' (openai-compat https://alice:[redacted]@127.0.0.1:9/v1): Connection error",
		);
		ok(!prefixHeadlessFailure(chat, `fetch failed for ${url}`).includes("hunter2"));
	});

	test("an ACP aside round hides URL credentials in its text and its reasons", () => {
		const url = "https://alice:hunter2@h.example/r";
		const shown = "https://alice:[redacted]@h.example/r";
		const lines: string[] = [];
		const diagnostics = (line: string): void => void lines.push(line);
		deepStrictEqual(projectAsideAnswer({ status: "answered", text: `Use ${url} to clone` }), {
			status: "answered",
			text: `Use ${shown} to clone`,
			truncated: false,
		});
		strictEqual(projectAsideAnswer({ status: "refused", reason: `no ${url}` }).reason, `no ${shown}`);
		projectAsideAnswer({ status: "failed", reason: `boom ${url}` }, diagnostics);
		const drafted = projectDraftOutcome(
			{
				status: "drafted",
				aborted: false,
				candidates: [
					{ status: "drafted", text: `Use ${url} to clone` },
					{ status: "failed", reason: `boom ${url}` },
				],
			},
			diagnostics,
		);
		strictEqual(JSON.stringify(drafted).includes("hunter2"), false, JSON.stringify(drafted));
		ok(JSON.stringify(drafted).includes(shown));
		strictEqual(
			(projectDraftOutcome({ status: "refused", reason: `no ${url}` }) as { reason: string }).reason,
			`no ${shown}`,
		);
		strictEqual(lines.length, 2);
		ok(!lines.join("\n").includes("hunter2"), lines.join("\n"));
		ok(lines.every((line) => line.includes(shown)));
	});

	test("an aborted ACP aside round stopped short, so an open URL and an opaque name stay hidden", () => {
		const open = "see https://alice:hunter2";
		const opaque = "see https://abcdef0123456789abcdef0123456789";
		deepStrictEqual(projectAsideAnswer({ status: "aborted", text: open }), {
			status: "aborted",
			text: "see https://alice:",
			truncated: false,
		});
		strictEqual((projectAsideAnswer({ status: "aborted", text: opaque }) as { text: string }).text, "see https://");
		const aborted = projectDraftOutcome({
			status: "drafted",
			aborted: true,
			candidates: [
				{ status: "drafted", text: open },
				{ status: "drafted", text: opaque },
			],
		});
		strictEqual(JSON.stringify(aborted).includes("hunter2"), false);
		strictEqual(JSON.stringify(aborted).includes("abcdef0123"), false);
		// A round that finished can end on a host, and its text is whole.
		strictEqual(
			(projectAsideAnswer({ status: "answered", text: "at http://localhost:8080" }) as { text: string }).text,
			"at http://localhost:8080",
		);
	});

	test("a feed bound keeps a scheme's last character with the :// that follows it", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-bound-");
		for (const scheme of ["https", "postgres"]) {
			const head = `${"x".repeat(4100)}${scheme}`;
			const rows = feedText(`bound-scheme-${scheme}`, head, "://alice:hunter2XY@h/ next words", MESSAGE_STOP);
			ok(!rows.join("\n").includes("hunter2"), rows.join("\n").slice(-80));
			strictEqual(rows.join(""), `${head}://alice:[redacted:url-userinfo]@h/ next words`);
		}
	});

	test("a feed bound inside a URL with no credential loses nothing of a completed stream", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-bound-free-");
		const shapes = [
			"http://localhost:8080/x next words",
			"http://localhost:8080?a=1&b=2 next words",
			"http://localhost:PORT/x next words",
			'{"http://localhost:8080":1} next words',
			"see-http://a.example,http://localhost:8080 next words",
		];
		for (const [index, shape] of shapes.entries()) {
			for (const { cut, shown } of boundSplits(`bound-free-${index}`, shape)) {
				strictEqual(shown, BOUND_LEAD + shape, `${shape} cut at ${cut}`);
			}
		}
		const json = JSON.stringify(
			Array.from({ length: 150 }, (_, i) => ({ name: `svc${i}`, url: `http://localhost:${8000 + i}/x`, ok: true })),
		);
		for (let shift = 0; shift < 8; shift += 1) {
			const text = "x".repeat(shift) + json;
			const deltas = text.match(/.{1,8}/gu) ?? [];
			strictEqual(feedText(`bound-free-json-${shift}`, ...deltas, MESSAGE_STOP).join(""), text);
		}
	});

	test("a feed bound holds a password back whatever the URL around it, in every split", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-bound-secret-");
		for (const [index, shape] of [
			`https://alice:${PARAM_SECRET}@h/ next words`,
			`https://alice:${PARAM_SECRET}?x@h/ next words`,
			`https://h?token=${PARAM_SECRET}&x=1 next words`,
			`jdbc:sqlserver://db:1433;user=sa;password=${PARAM_SECRET}; next words`,
		].entries()) {
			for (const { cut, shown } of boundSplits(`bound-secret-${index}`, shape)) {
				ok(!shown.includes("hunter"), `${shape} cut at ${cut}: ${shown.slice(-60)}`);
			}
		}
		// Past the keep nothing tells a password from a host, so the run's tail goes and none of the password shows.
		const long = `https://alice:${"p".repeat(5000)}${PARAM_SECRET}@h/ next words`;
		const rows = feedText("bound-secret-long", BOUND_LEAD + long.slice(0, 3000), long.slice(3000), MESSAGE_STOP);
		ok(!rows.join("").includes("pp"), rows.join("").slice(-60));
		ok(!rows.join("").includes("hunter"), rows.join("").slice(-60));
	});

	test("the URL rule hides a value by what its whole parameter name means", () => {
		for (const name of [
			"password",
			"db_password",
			"dbPassword",
			"pwd",
			"pass",
			"passwd",
			"secret",
			"client_secret",
			"clientSecret",
			"token",
			"access_token",
			"accessToken",
			"refresh_token",
			"oauth_token",
			"X-Amz-Security-Token",
			"auth",
			"authorization",
			"api_key",
			"apiKey",
			"apikey",
			"credential",
		]) {
			for (const lead of ["?", "?a=1&"]) {
				const text = `https://h.example/p${lead}${name}=${PARAM_SECRET}&next=1 words`;
				strictEqual(redactUrlCredentials(text), `https://h.example/p${lead}${name}=[redacted]&next=1 words`);
				ok(!redactSecretsText(text, createRedactionTally()).includes(PARAM_SECRET), name);
			}
		}
		strictEqual(
			redactUrlCredentials(`jdbc:sqlserver://db:1433;user=sa;password=${PARAM_SECRET};encrypt=true`),
			"jdbc:sqlserver://db:1433;user=sa;password=[redacted];encrypt=true",
		);
		strictEqual(redactUrlCredentials("https://h?token=$TOKEN"), "https://h?token=$TOKEN");
	});

	test("a secret word hides a value from anywhere in its parameter name, as a whole word", () => {
		for (const name of [
			"password_confirmation",
			"passwordConfirmation",
			"password1",
			"token2",
			"secret_value",
			"auth[password]",
			"token[]",
			"sslpassword",
			"dbpass",
			"pass_word",
			"page_token",
			"pageToken",
			"max_token",
			"token_type",
			"APIToken",
		]) {
			strictEqual(
				redactUrlCredentials(`https://h.example/p?${name}=${PARAM_SECRET}&next=1 words`),
				`https://h.example/p?${name}=[redacted]&next=1 words`,
			);
		}
		for (const text of [
			"https://h/?author=alice",
			"https://h/?tokens=100",
			"https://h/?authenticated=true",
			"https://h/?credentials=include",
			"https://h/?no_auth=1&authorId=7&compass=n",
			"BASE_TOKENS=100 and --token in prose",
		]) {
			strictEqual(redactUrlCredentials(text), text);
		}
	});

	test("a name that only starts with a secret word keeps its value, so a completed stream loses nothing", () => {
		for (const text of [
			"see https://github.com/o/r/commits?author=alice for it",
			"https://h/usage?tokens=100&max_tokens=200",
			"https://h/?authenticated=true",
			"fetch('https://h/', ?credentials=include)",
			"https://h/?authority=x&secrets=y&passwords=z&bypass=w",
			"https://h/?token&x=1",
			// Semicolons divide parameters only inside a URL, so code keeps its statements.
			"let a=1;token=next();password=b",
			'{"u":"https://h/a","v":"x;token=1"}',
		]) {
			strictEqual(redactUrlCredentials(text), text);
			strictEqual(redactFinalUrlCredentials(text, true), text);
			const chunks: string[] = [];
			for (let at = 0; at < text.length; at += 3) chunks.push(text.slice(at, at + 3));
			strictEqual(filterChunks(chunks, true), text, "three code units per delta");
		}
		ok(!endsInOpenCredential("https://h/?author=ali"));
		ok(endsInOpenCredential("https://h/?a=1&pwd=hun"));
		ok(endsInOpenCredential("https://h/?pwd="));
		ok(endsInOpenCredential("jdbc:sqlserver://db;password=hun"));
		strictEqual(redactUrlCredentials("BASE_TOKENS=100 and --token to pass"), "BASE_TOKENS=100 and --token to pass");
	});

	test("a long run of parameter delimiters stays linear", () => {
		for (const unit of ["&token", "?a", ";b=", "&", "://;"]) {
			const started = performance.now();
			redactUrlCredentials(unit.repeat(Math.ceil(320_000 / unit.length)));
			ok(performance.now() - started < 1_000, unit);
		}
	});

	test("an opaque username token hides behind every opener, and a stream cut off inside one sends none of it", () => {
		const token = "ZQXJ0123456789ZQXJ0123";
		for (const [opener, at] of [
			["https:\\/\\/", "@"],
			["//", "@"],
			["https%3A%2F%2F", "%40"],
		] as const) {
			strictEqual(redactUrlCredentials(`see ${opener}${token}${at}h x`), `see ${opener}[redacted]${at}h x`);
			ok(!ASCII_SECRET_LETTERS.test(redactSecretsText(`see ${opener}${token}${at}h x`, createRedactionTally())), opener);
			strictEqual(redactFinalUrlCredentials(`see ${opener}${token}`, false), `see ${opener}`);
		}
	});

	test("the URL rule hides a fragment token, an escaped or scheme-relative URL and a JDBC password", () => {
		for (const [shape, redacted] of ESCAPED_SHAPES) {
			for (const [text, expected] of [
				[shape, redacted],
				[`see ${shape} now`, `see ${redacted} now`],
				[`{"u":"${shape}","v":1}`, `{"u":"${redacted}","v":1}`],
			] as const) {
				strictEqual(redactUrlCredentials(text), expected);
				strictEqual(redactStreamingUrlCredentials(text, true), expected);
				ok(!ASCII_SECRET_LETTERS.test(redactSecretsText(text, createRedactionTally())), text);
			}
		}
	});

	test("no split of an escaped or JDBC shape shows its password on a streaming surface", async (t) => {
		await isolatePancodeEnvForTest(t, "url-surfaces-escaped-");
		for (const [index, [shape, redacted]] of ESCAPED_SHAPES.entries()) {
			const text = `see ${shape} next words`;
			for (let cut = 0; cut <= text.length; cut += 1) {
				const head = text.slice(0, cut);
				ok(!ASCII_SECRET_LETTERS.test(redactStreamingUrlCredentials(head)), `frame ${head}`);
				ok(!ASCII_SECRET_LETTERS.test(redactFinalUrlCredentials(head, false)), `cut off ${head}`);
				const sent = filterChunks([head, text.slice(cut)], true);
				strictEqual(sent, `see ${redacted} next words`, `append-only split at ${cut}`);
				const segments = redactSecretSegments([head, text.slice(cut)], createRedactionTally());
				ok(!ASCII_SECRET_LETTERS.test(segments.join("")), `segments split at ${cut}`);
			}
			strictEqual(filterChunks(text, true), `see ${redacted} next words`, "one character per delta");
			// A feed bound can land anywhere in the shape, which a quote sets apart from the run ahead of it.
			const bounded = `"${shape}" next words`;
			for (const { cut, shown } of boundSplits(`escaped-${index}`, bounded)) {
				ok(!ASCII_SECRET_LETTERS.test(shown), `${shape} bound split at ${cut}: ${shown.slice(-60)}`);
			}
		}
	});

	test("ordinary URLs and prose near the escaped shapes stay whole on every surface", () => {
		for (const text of [
			"see //cdn.example.com/x.js now",
			"a // comment: here and a//b:c@d",
			'{"a":"http:\\/\\/h:8080\\/x","b":"me@corp.com"}',
			"url https%3A%2F%2Fexample.com%3A443%2Fp ok",
			"jdbc:oracle:thin:@db:1521:orcl",
			"jdbc:postgresql://host:5432/db?user=app",
			"https://h/#/route?x=1 and issue #448",
			"100% done, path/to//file, ratio 3/4@home",
			"BASE_TOKENS=100 and --token to pass",
		]) {
			strictEqual(redactUrlCredentials(text), text);
			strictEqual(holdUnresolvedUserinfo(text), text);
			strictEqual(filterChunks(text, true), text, "one character per delta");
		}
	});

	test("a TUI error shows no password, since Node's own fetch error quotes the whole URL", () => {
		const reason =
			"Request cannot be constructed from a URL that includes credentials: https://alice:hunter2@h.example/v1";
		const shown = "https://alice:[redacted]@h.example/v1";
		const side = new SideQuestionOverlayBody("q", () => 0);
		side.set({ kind: "error", reason });
		const failed = PLAIN(
			formatDraftOverlayBody({ request: "r", selected: 0, scroll: 0, candidates: [{ kind: "failed", reason }] }, 200, 10),
		);
		const refused = PLAIN(
			formatDraftOverlayBody({ request: "r", selected: 0, scroll: 0, candidates: [], refused: reason }, 200, 10),
		);
		for (const text of [PLAIN(side.render(200)), failed, refused, PLAIN(renderNoticeRow(reason, "error", 200))]) {
			ok(!text.includes("hunter2"), text);
			ok(text.includes(shown), text);
		}
	});

	test("an aborted side question stopped short, so an opaque name stays hidden while a frame's stays", () => {
		const opaque = "see https://abcdef0123456789abcdef0123456789";
		const aborted = new SideQuestionOverlayBody("q", () => 0);
		aborted.set({ kind: "aborted", text: opaque });
		ok(!PLAIN(aborted.render(200)).includes("abcdef0123"), PLAIN(aborted.render(200)));
		const streaming = new SideQuestionOverlayBody("q", () => 0);
		streaming.set({ kind: "streaming", text: opaque });
		ok(PLAIN(streaming.render(200)).includes("abcdef0123"));
	});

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

	test("a git token arriving in short deltas never paints any of its characters", () => {
		const token = `ghp_${"Ab1".repeat(12)}`;
		const text = `run with ${token} now`;
		for (let end = 8; end <= text.length; end += 8) {
			const frame = redactStreamingSecretString(text.slice(0, end));
			ok(!frame.includes("ghp_") && !frame.includes("Ab1"), frame);
		}
		ok(!redactStreamingSecretString(text, true).includes("Ab1"));
	});

	test("a quoted secret is redacted as one whole value and counted", () => {
		for (const redact of [redactCommandOutputSecrets, redactSecretsText]) {
			for (const [input, leaks] of [
				['TOKEN="a b c"', ["a b c", " b ", 'c"']],
				["--password 'a b'", ["a b", " b'"]],
			] as const) {
				const tally = createRedactionTally();
				const out = redact(input, tally);
				for (const leak of leaks) ok(!out.includes(leak), `${redact.name}: ${out}`);
				ok(tally.count >= 1, `${redact.name} counted nothing for ${input}`);
			}
			const masked = "Authorization: ******";
			strictEqual(redact(masked, createRedactionTally()), masked);
		}
	});
});

describe("MCP and extension secret masks", () => {
	it("mcp list never displays an mcp.yaml env token value", async () => {
		const isolated = await isolatePancodeEnv("pancode-mcp-secret-mask-");
		const project = join(isolated.dir, "project");
		const config = join(isolated.dir, "config");
		mkdirSync(project, { recursive: true });
		mkdirSync(config, { recursive: true });
		const token = `ghp_maskme${"0".repeat(32)}`;
		writeFileSync(
			join(config, MCP_USER_CONFIG_FILENAME),
			`version: 1\nservers:\n  - id: personal\n    command: node\n    env:\n      GITHUB_TOKEN: ${token}\n      PLAIN_SETTING: also-hidden-value\n`,
		);
		try {
			const result = mcpCommandOutput(["list"], { cwd: project, configDir: config });
			strictEqual(result.code, 0, result.text);
			const shown = `${result.text}\n${JSON.stringify(result.data)}`;
			ok(!shown.includes(token), "the env token value is displayed");
			ok(!shown.includes("also-hidden-value"), "an env value is displayed");
			ok(shown.includes("GITHUB_TOKEN"), "the env key names stay visible");
		} finally {
			isolated.restore();
		}
	});
});
