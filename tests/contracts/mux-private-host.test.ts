// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, equal, match, notEqual, ok } from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { after, before, describe, it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { panesFindings, panesModeFinding } from "../../src/cli/doctor-panes.js";
import { programFindings } from "../../src/cli/doctor-programs.js";
import { pancodeArgv, workspaceEligibility, workspaceExitNotice } from "../../src/cli/workspace-launch.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { detectEditorTerminal, EDITOR_TERMINAL_PANES_SETTING } from "../../src/core/editor-terminal.js";
import { sha256Hex } from "../../src/core/hash.js";
import {
	APPROVED_WORKSPACE_ENV,
	disabledToolHerdrSocket,
	isInsidePancodePaneHost,
	isLaunchedInPancodePaneHost,
	isPancodeHostSocket,
	PANCODE_PRIVATE_HOST_ENV,
} from "../../src/core/pane-host-socket.js";
import { processBirthToken } from "../../src/core/process-identity.js";
import type { MainSandboxPolicy } from "../../src/core/sandbox/main-session.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { LAUNCHER_WINDOW_ENV } from "../../src/core/terminal-host.js";
import { resetXdgCache } from "../../src/core/xdg.js";
import { pancodePaneEnv } from "../../src/domains/panes/child-env.js";
import { createMuxRuntime, type MuxContract } from "../../src/domains/panes/contract.js";
import { loadOuterHerdrReporter } from "../../src/domains/panes/index.js";
import type { PanesOperations } from "../../src/domains/panes/operations.js";
import type { MuxClient } from "../../src/domains/panes/socket-client.js";
import type { MuxPane, MuxTab } from "../../src/domains/panes/types.js";
import {
	renderWorkspaceConfig,
	rerenderWorkspaceConfig,
	writeWorkspaceConfig,
} from "../../src/domains/panes/workspace/config.js";
import {
	captureFailureForLauncher,
	exitMarkerPath,
	markWorkspaceExit,
	pancodeHostSessionOf,
	readWorkspaceExitResult,
	workspacePidStem,
	workspaceSessionFor,
} from "../../src/domains/panes/workspace/exit-marker.js";
import { holdExitSummaryForLauncher } from "../../src/domains/panes/workspace/exit-summary-handoff.js";
import { launchWorkspace, type WorkspaceLaunchOptions } from "../../src/domains/panes/workspace/launch.js";
import {
	createPosixHostPlatform,
	noRuntimeDirMessage,
	posixRuntimeDirPlan,
	renderPosixShellShim,
} from "../../src/domains/panes/workspace/platform-posix.js";
import { inspectCurrentYaziProfile } from "../../src/domains/panes/yazi/profile.js";
import { createYaziSession, resolveYaziBinaries } from "../../src/domains/panes/yazi/session.js";
import { createCommandPaneOp } from "../../src/interactive/panes-runtime/command-pane.js";
import { createPanesPeerOperations, expandHomeDir } from "../../src/interactive/panes-runtime/peers.js";
import { createPanesRuntime } from "../../src/interactive/panes-runtime.js";
import { installPinnedProgram, mirroredSources } from "../../src/lib/programs/install.js";
import { currentProgramPlatform, findPinnedProgram } from "../../src/lib/programs/registry.js";
import { removeProgram, removeVersions } from "../../src/lib/programs/remove.js";
import { describeResolution, programStatus, resolveProgramBinary } from "../../src/lib/programs/resolve.js";
import type { PinnedProgram } from "../../src/lib/programs/types.js";
import { panesInactiveWords } from "../../src/session-control/slash-commands.js";
import { createPanesTool } from "../../src/tools/panes.js";
import { runSourceCli } from "../harness/headless-run.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv, scratchPancodeEnvVars } from "../harness/scratch-env.js";
import { makeShortSocketDir } from "../harness/short-socket-dir.js";

let isolatedEnv: IsolatedPancodeEnv | null = null;

before(async () => {
	isolatedEnv = await isolatePancodeEnv("pancode-mux-private-host-");
});

after(() => {
	isolatedEnv?.restore();
	isolatedEnv = null;
});

const SESSION = "pancode-0123456789ab";
const posixRuntimeDirCandidates = (...args: Parameters<typeof posixRuntimeDirPlan>): string[] =>
	posixRuntimeDirPlan(...args).candidates;
/** The hashed name the short fallbacks carry: the uid and PanCode's state root. */
const short = (uid: number, state = "") => createHash("sha256").update(`${uid}\0${state}`).digest("hex").slice(0, 8);
const shell = { defaultShell: "/state/mux/0123456789ab/pane-shell", shellMode: "non_login" } as const;

function scratchDir(t: TestContext, prefix: string) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

const linuxHost = (scratch: string) =>
	createPosixHostPlatform({ platform: "linux", stateDir: () => join(scratch, "state") });

describe("private pane host layout (POSIX)", () => {
	it("prefers the runtime dir and falls back to /tmp when the socket path would be too long", () => {
		deepStrictEqual(posixRuntimeDirCandidates({ XDG_RUNTIME_DIR: "/run/user/1000" }, SESSION, "linux", 1000), [
			"/run/user/1000/pancode",
			`/tmp/pancode-1000-${short(1000)}`,
		]);
		deepStrictEqual(posixRuntimeDirCandidates({ TMPDIR: "/var/folders/x/T/" }, SESSION, "darwin", 501), [
			"/var/folders/x/T/pancode",
			`/var/folders/x/T/c-${short(501)}`,
			`/tmp/pancode-501-${short(501)}`,
		]);
		deepStrictEqual(posixRuntimeDirCandidates({ XDG_RUNTIME_DIR: `/${"d".repeat(90)}` }, SESSION, "linux", 7), [
			"/run/user/7/pancode",
			`/tmp/pancode-7-${short(7)}`,
		]);
		deepStrictEqual(posixRuntimeDirCandidates({ XDG_RUNTIME_DIR: "relative" }, SESSION, "linux", 7), [
			"/run/user/7/pancode",
			`/tmp/pancode-7-${short(7)}`,
		]);
	});

	it("tries the operator's TMPDIR before the system temp root when XDG_RUNTIME_DIR is unusable", () => {
		const systemRoot = posixRuntimeDirCandidates({}, SESSION, "linux", 7);
		const longXdg = `/${"d".repeat(90)}`;
		const tmpTail = ["/run/user/7/pancode", `/home/me/t/c-${short(7)}`, `/tmp/pancode-7-${short(7)}`];
		deepStrictEqual(posixRuntimeDirCandidates({ XDG_RUNTIME_DIR: longXdg, TMPDIR: "/home/me/t" }, SESSION, "linux", 7), [
			"/home/me/t/pancode-7",
			...tmpTail,
		]);
		// A runtime dir that fits but cannot be made private falls through to TMPDIR, not straight to the system root.
		deepStrictEqual(
			posixRuntimeDirCandidates({ XDG_RUNTIME_DIR: "/run/user/7", TMPDIR: "/home/me/t" }, SESSION, "linux", 7),
			["/run/user/7/pancode", "/home/me/t/pancode-7", ...tmpTail.slice(1)],
		);
		deepStrictEqual(posixRuntimeDirCandidates({ TMPDIR: `/${"t".repeat(60)}` }, SESSION, "linux", 7), systemRoot);
		deepStrictEqual(posixRuntimeDirCandidates({ TMPDIR: "relative" }, SESSION, "linux", 7), systemRoot);
	});

	it("names each runtime dir skipped as too long, its length, the limit and the variable to shorten", () => {
		const xdg = `/${"d".repeat(60)}`;
		const tmp = `/${"t".repeat(60)}/`;
		const plan = posixRuntimeDirPlan({ XDG_RUNTIME_DIR: xdg, TMPDIR: tmp }, SESSION, "linux", 7, {
			state: `/${"s".repeat(70)}`,
		});
		deepStrictEqual(plan.candidates, ["/run/user/7/pancode", `/tmp/pancode-7-${short(7, `/${"s".repeat(70)}`)}`]);
		const message = noRuntimeDirMessage(plan.tooLong, "linux");
		ok(message.includes("socket path limit 100 bytes"), message);
		ok(message.endsWith("set a shorter XDG_RUNTIME_DIR of at most 59 bytes or TMPDIR of at most 57 bytes"), message);
		equal(message.includes(xdg), false, message);
		equal(message.includes(".sock"), false, message);
		// The advised lengths are exactly the ones that fit.
		deepStrictEqual(
			posixRuntimeDirCandidates(
				{ XDG_RUNTIME_DIR: `/${"d".repeat(58)}`, TMPDIR: `/${"t".repeat(56)}` },
				SESSION,
				"linux",
				7,
			),
			[`/${"d".repeat(58)}/pancode`, `/${"t".repeat(56)}/pancode-7`, "/run/user/7/pancode", `/tmp/pancode-7-${short(7)}`],
		);
		equal(
			noRuntimeDirMessage([], "linux"),
			"no writable runtime directory for the pane host; check permissions on XDG_RUNTIME_DIR or TMPDIR",
		);
	});

	it("falls back to short hashed dirs before failing when every preferred dir is too long", () => {
		// 55 bytes: too long for `pancode-1000` beside the client socket, short enough for `c-<hash>`.
		const tmp = `/${"t".repeat(54)}`;
		const state = `/${"s".repeat(70)}`;
		const plan = posixRuntimeDirPlan({ XDG_RUNTIME_DIR: `/${"d".repeat(60)}`, TMPDIR: tmp }, SESSION, "linux", 1000, {
			state,
		});
		deepStrictEqual(plan.candidates, [
			"/run/user/1000/pancode",
			`${tmp}/c-${short(1000, state)}`,
			`/tmp/pancode-1000-${short(1000, state)}`,
		]);
		equal(Buffer.byteLength(`${tmp}/c-${short(1000, state)}/${SESSION}-client.sock`), 99);
		equal(plan.tooLong.length, 3);
		// Each PanCode home gets its own /tmp directory, and so does each user.
		notEqual(short(1000, state), short(1000, "/other"));
		notEqual(short(1000, state), short(1001, state));
	});

	it("lays the socket out in TMPDIR when the runtime dir is too long for one", (t) => {
		const scratch = scratchDir(t, "h");
		const platform = linuxHost(scratch);
		const uid = process.getuid?.() ?? 0;
		const tmp = makeShortSocketDir("h-", Buffer.byteLength(`/pancode-${uid}/${SESSION}-client.sock`));
		t.after(() => rmSync(tmp, { recursive: true, force: true }));
		const candidates = posixRuntimeDirCandidates({ TMPDIR: tmp }, SESSION, "linux", uid);
		// The harness tmp root may itself be too long for a socket; then only the fallback case applies.
		if (candidates[0] !== join(tmp, `pancode-${uid}`)) {
			t.skip("tmp root too long for a socket path");
			return;
		}
		const layout = platform.hostLayout({
			session: SESSION,
			env: { XDG_RUNTIME_DIR: `/${"d".repeat(90)}`, TMPDIR: tmp },
		});
		equal(layout.socketPath, join(candidates[0], `${SESSION}.sock`));
		equal(statSync(candidates[0]).mode & 0o777, 0o700);
	});

	it("falls back to PanCode's state root when the runtime dir exists but cannot be written", (t) => {
		const uid = process.getuid?.() ?? 0;
		if (uid === 0) {
			t.skip("root ignores directory permissions");
			return;
		}
		const session = "pancode-c";
		const scratch = makeShortSocketDir("h", Buffer.byteLength(`/s/mux/run/${session}-client.sock`));
		const fenced = join(scratch, "run");
		mkdirSync(join(fenced, "pancode"), { recursive: true, mode: 0o700 });
		chmodSync(join(fenced, "pancode"), 0o500);
		t.after(() => {
			chmodSync(join(fenced, "pancode"), 0o700);
			rmSync(scratch, { recursive: true, force: true });
		});
		const state = join(scratch, "s");
		// The harness tmp root may be long enough that a PanCode root cannot hold the socket; apply the same budget.
		const fits = (dir: string) => Buffer.byteLength(join(dir, `${session}-client.sock`)) <= 100;
		const stateRun = join(state, "mux", "run");
		deepStrictEqual(posixRuntimeDirCandidates({}, session, "linux", uid, { state, cache: join(scratch, "c") }), [
			...[stateRun, join(scratch, "c", "run")].filter(fits),
			`/run/user/${uid}/pancode`,
			`/tmp/pancode-${uid}-${short(uid, state)}`,
		]);
		if (!fits(stateRun)) {
			t.skip("tmp root too long for a socket under the state root");
			return;
		}
		const layout = createPosixHostPlatform({ platform: "linux", stateDir: () => state }).hostLayout({
			session,
			env: { XDG_RUNTIME_DIR: fenced },
		});
		equal(layout.socketPath, join(stateRun, `${session}.sock`));
		equal(statSync(join(stateRun, "c")).mode & 0o777, 0o700);
	});

	it("drops a PanCode root whose socket path would be too long", () => {
		const session = "pancode-c";
		// "/mux/run/pancode-c-client.sock" is 30 bytes, so a 70-byte state root lands exactly on the 100-byte budget.
		const fitting = `/${"s".repeat(69)}`;
		const tooLong = `${fitting}x`;
		deepStrictEqual(posixRuntimeDirCandidates({}, session, "linux", 7, { state: fitting, cache: "/c" }), [
			join(fitting, "mux", "run"),
			"/c/run",
			"/run/user/7/pancode",
			`/tmp/pancode-7-${short(7, fitting)}`,
		]);
		deepStrictEqual(posixRuntimeDirCandidates({}, session, "linux", 7, { state: tooLong, cache: "/c" }), [
			"/c/run",
			"/run/user/7/pancode",
			`/tmp/pancode-7-${short(7, tooLong)}`,
		]);
	});

	it("lays out a private root, socket and shim, and hands the operator's XDG roots to the shim", (t) => {
		const scratch = scratchDir(t, "pancode-private-host-");
		// A short fixture session and runtime dir keep Unix sockets inside the test's own directory.
		const session = "pancode-a";
		const runtime = makeShortSocketDir("m-", Buffer.byteLength(`/pancode/${session}-client.sock`));
		t.after(() => rmSync(runtime, { recursive: true, force: true }));
		const platform = linuxHost(scratch);
		const layout = platform.hostLayout({
			session,
			env: { XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: "/home/me/.cfg" },
		});
		const root = join(scratch, "state", "mux", "a");
		equal(layout.socketPath, join(runtime, "pancode", `${session}.sock`));
		equal(statSync(join(runtime, "pancode")).mode & 0o777, 0o700);
		equal(layout.configPath, join(root, "config", "herdr", "config.toml"));
		deepStrictEqual(layout.hostEnv, {
			XDG_CONFIG_HOME: join(root, "config"),
			XDG_STATE_HOME: join(root, "state"),
			HERDR_SOCKET_PATH: layout.socketPath,
			PANCODE_PANE_XDG_CONFIG_HOME: "/home/me/.cfg",
		});
		deepStrictEqual(layout.shell, { defaultShell: join(root, "pane-shell"), shellMode: "non_login" });
		deepStrictEqual(layout.disposableDirs, [root, join(runtime, "pancode", "a")]);
		equal(layout.sessionFile, join(root, "config", "herdr", "session.json"));
		equal(layout.cleanupArgs, null);
		deepStrictEqual(layout.herdrArgs, []);
		equal(statSync(join(root, "pane-shell")).mode & 0o777, 0o755);
	});

	it("keeps one socket per root while it is live, whatever runtime dir a later launch sees", async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-private-host-"));
		const session = "pancode-b";
		const sockRoot = makeShortSocketDir("m-", Buffer.byteLength(`/b/pancode/${session}-client.sock`));
		const first = join(sockRoot, "a");
		const second = join(sockRoot, "b");
		mkdirSync(first);
		mkdirSync(second);
		const server = createServer();
		t.after(async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			for (const dir of [scratch, sockRoot]) rmSync(dir, { recursive: true, force: true });
		});
		const platform = linuxHost(scratch);
		const live = platform.hostLayout({ session, env: { XDG_RUNTIME_DIR: first } }).socketPath;
		equal(live, join(first, "pancode", `${session}.sock`));
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(live, () => {
				server.off("error", reject);
				resolve();
			});
		});
		equal(platform.hostLayout({ session, env: { XDG_RUNTIME_DIR: second } }).socketPath, live);
		await new Promise<void>((resolve) => server.close(() => resolve()));
		equal(
			platform.hostLayout({ session, env: { XDG_RUNTIME_DIR: second } }).socketPath,
			join(second, "pancode", `${session}.sock`),
		);
	});

	it("the shim restores set XDG roots, unsets unset ones, and execs the operator's shell", (t) => {
		const scratch = scratchDir(t, "pancode-shim-");
		const shim = join(scratch, "pane-shell");
		const fake = join(scratch, "fake-shell");
		writeFileSync(shim, renderPosixShellShim("linux"), { mode: 0o755 });
		writeFileSync(
			fake,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'#!/bin/sh\necho "cfg=${XDG_CONFIG_HOME-unset} state=${XDG_STATE_HOME-unset} saved=${PANCODE_PANE_XDG_CONFIG_HOME-unset} args=$*"\n',
			{ mode: 0o755 },
		);
		const run = spawnSync("/bin/sh", [shim], {
			encoding: "utf8",
			env: {
				PATH: "/usr/bin:/bin",
				SHELL: fake,
				XDG_CONFIG_HOME: "/private/config",
				XDG_STATE_HOME: "/private/state",
				PANCODE_PANE_XDG_CONFIG_HOME: "/home/me/.cfg",
			},
		});
		equal(run.stdout.trim(), "cfg=/home/me/.cfg state=unset saved=unset args=");
		match(renderPosixShellShim("darwin"), /bash\|zsh[^)]*\) exec "\$shell" -l ;;/u);
		ok(!/exec "\$shell" -l/u.test(renderPosixShellShim("linux")));
	});

	it("preserves the operator's runtime directory or its absence in user shells and inner PanCode", (t) => {
		const scratch = scratchDir(t, "pancode-runtime-env-");
		const fake = join(scratch, "fake-shell");
		const preload = join(scratch, "runtime.mjs");
		writeFileSync(
			fake,
			// biome-ignore lint/suspicious/noTemplateCurlyInString: shell parameter expansion
			'#!/bin/sh\nprintf "pane-runtime=%s\\n" "${XDG_RUNTIME_DIR-unset}"\nexec /bin/sh\n',
			{ mode: 0o755 },
		);
		writeFileSync(preload, 'console.log("pancode-runtime=" + (process.env.XDG_RUNTIME_DIR ?? "unset"));\n');
		const platform = linuxHost(scratch);
		const runtimeDir = makeShortSocketDir("m-", Buffer.byteLength(`/pancode-${process.getuid?.() ?? 0}/r-client.sock`));
		t.after(() => rmSync(runtimeDir, { recursive: true, force: true }));
		for (const runtime of [runtimeDir, undefined]) {
			const env: NodeJS.ProcessEnv = { HOME: scratch, PATH: "/usr/bin:/bin", SHELL: fake, TMPDIR: runtimeDir };
			if (runtime !== undefined) env.XDG_RUNTIME_DIR = runtime;
			const layout = platform.hostLayout({ session: "r", env });
			ok(layout.shell.defaultShell);
			const command = platform.paneLaunch([
				process.execPath,
				"--import",
				"tsx",
				"--import",
				preload,
				"src/cli/index.ts",
				"--version",
			]);
			equal(command.line, null);
			// The pane is created with the command in its environment: the shim starts PanCode, then the shell.
			const run = spawnSync("/bin/sh", [layout.shell.defaultShell], {
				encoding: "utf8",
				env: { ...env, ...layout.hostEnv, ...command.env },
				input: "",
			});
			equal(run.status, 0, run.stderr);
			const lines = run.stdout.split("\n");
			equal(lines[0], `pancode-runtime=${runtime ?? "unset"}`);
			ok(lines.includes(`pane-runtime=${runtime ?? "unset"}`), run.stdout);
		}
	});

	it("hands the PanCode command to the pane as one variable per word, with nothing to type", () => {
		deepStrictEqual(
			createPosixHostPlatform({ env: {} }).paneLaunch(["/usr/bin/node", "/opt/pancode coder/index.js", "it's"]),
			{
				env: {
					PANCODE_PANE_ARGC: "3",
					PANCODE_PANE_ARG_0: "/usr/bin/node",
					PANCODE_PANE_ARG_1: "/opt/pancode coder/index.js",
					PANCODE_PANE_ARG_2: "it's",
				},
				line: null,
			},
		);
	});

	it("types the PanCode command with a leading space when the operator asks for the shell launch", () => {
		deepStrictEqual(
			createPosixHostPlatform({ env: { PANCODE_PANE_LAUNCH: "shell" } }).paneLaunch([
				"/usr/bin/node",
				"/opt/pancode coder/index.js",
				"it's",
			]),
			{ env: {}, line: " /usr/bin/node '/opt/pancode coder/index.js' 'it'\\''s'" },
		);
	});

	it("the shim runs the handed command word for word, then the operator's shell, and leaves no launch variable", (t) => {
		const scratch = scratchDir(t, "pancode-shim-launch-");
		const shim = join(scratch, "pane-shell");
		const shell = join(scratch, "fake-shell");
		const pancode = join(scratch, "fake pancode");
		const leaked = '$(env | grep -c "^PANCODE_PANE_")';
		writeFileSync(shim, renderPosixShellShim("linux"), { mode: 0o755 });
		writeFileSync(shell, `#!/bin/sh\necho "shell args=$# leaked=${leaked}"\n`, { mode: 0o755 });
		writeFileSync(
			pancode,
			`#!/bin/sh\necho "pancode leaked=${leaked}"\nfor word in "$@"; do echo "word=[$word]"; done\nexit 7\n`,
			{ mode: 0o755 },
		);
		// Words a shell would split, expand or run if any of them were ever parsed as shell text.
		const words = ["it's", 'say "hi" $HOME `id`', "", "a b", "--flag=x;y"];
		const launch = createPosixHostPlatform({ env: {} }).paneLaunch([pancode, ...words]);
		const run = (env: Record<string, string>) =>
			spawnSync("/bin/sh", [shim], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", SHELL: shell, ...env } });
		const started = run(launch.env);
		deepStrictEqual(started.stdout.trim().split("\n"), [
			"pancode leaked=0",
			...words.map((word) => `word=[${word}]`),
			"shell args=0 leaked=0",
		]);
		equal(started.status, 0);
		// A pane created without the command, every split and dock, is the plain shell.
		equal(run({}).stdout.trim(), "shell args=0 leaked=0");
	});

	it("the shim records the status of a PanCode that ended without its exit marker, and keeps one PanCode wrote", (t) => {
		const scratch = scratchDir(t, "pancode-shim-marker-");
		const shim = join(scratch, "pane-shell");
		const pancode = join(scratch, "fake-pancode");
		const socket = join(scratch, `${SESSION}.sock`);
		const marker = exitMarkerPath(socket, "w1:p1");
		writeFileSync(shim, renderPosixShellShim("linux"), { mode: 0o755 });
		writeFileSync(
			pancode,
			'#!/bin/sh\n[ -z "$OWN" ] || printf "%s" "$OWN" >"$MARKER"\n[ "$1" = kill ] && kill -9 $$\nexit "$1"\n',
			{
				mode: 0o755,
			},
		);
		const run = (status: string, own = "") => {
			rmSync(marker, { force: true });
			const launch = createPosixHostPlatform({ env: {} }).paneLaunch([pancode, status]);
			spawnSync("/bin/sh", [shim], {
				env: {
					PATH: "/usr/bin:/bin",
					SHELL: "/bin/true",
					HERDR_PANE_ID: "w1:p1",
					HERDR_SOCKET_PATH: socket,
					MARKER: marker,
					OWN: own,
					...launch.env,
				},
			});
			return readWorkspaceExitResult(marker);
		};
		// A PanCode that failed before it registered its marker, or was killed, must not leave the launcher at the shell.
		deepStrictEqual(run("3"), { exitCode: 3, summary: null });
		deepStrictEqual(run("kill"), { exitCode: 137, summary: null });
		deepStrictEqual(run("0"), { exitCode: 0, summary: null });
		deepStrictEqual(run("5", "summary\n"), { exitCode: 0, summary: "summary\n" });
		deepStrictEqual(
			readdirSync(scratch).filter((name) => name.endsWith(".tmp")),
			[],
		);
	});

	it("replaces a changed shell shim without truncating an existing reader's inode", (t) => {
		const scratch = scratchDir(t, "host-atomic-");
		const runtime = makeShortSocketDir("m-", Buffer.byteLength("/pancode/pancode-atomic-client.sock"));
		t.after(() => rmSync(runtime, { recursive: true, force: true }));
		const platform = linuxHost(scratch);
		const input = { session: "pancode-atomic", env: { XDG_RUNTIME_DIR: runtime } };
		const layout = platform.hostLayout(input);
		const shim = layout.shell.defaultShell;
		ok(shim);
		writeFileSync(shim, "previous complete shim\n");
		const reader = openSync(shim, "r");
		try {
			platform.hostLayout(input);
			equal(readFileSync(reader, "utf8"), "previous complete shim\n");
			equal(readFileSync(shim, "utf8"), renderPosixShellShim("linux"));
			equal(statSync(shim).mode & 0o777, 0o755);
		} finally {
			closeSync(reader);
		}
	});
});

interface FixtureRequest {
	id: number;
	method: string;
	params: { workspace_id: string; pid: number; tokens: Record<string, string> & { pancode_workspace: string } };
}

function onRequest(socket: Socket, handle: (request: FixtureRequest) => void) {
	let pending = "";
	socket.on("data", (chunk) => {
		pending += chunk.toString();
		if (pending.includes("\n")) handle(JSON.parse(pending.trim()));
	});
}

/** Attached fake clients hold their socket open. Other RPCs return one reply and close. */
function attachedHost(
	t: TestContext,
	scratch: string,
	socketPath: string,
	handle: (request: FixtureRequest, reply: (result: unknown) => void, socket: Socket) => void,
) {
	const methods: string[] = [];
	/** `methods.length` when each fake client attached, so a test can read the requests sent before it. */
	const attachedAt: number[] = [];
	const attached = new Set<Socket>();
	const pids = new Set<number>();
	const connections = new Set<Socket>();
	const launches: ReturnType<typeof launchWorkspace>[] = [];
	const server = createServer((socket) => {
		connections.add(socket);
		socket.on("close", () => {
			connections.delete(socket);
			attached.delete(socket);
		});
		onRequest(socket, (request) => {
			if (request.method === "test.attach") {
				attached.add(socket);
				attachedAt.push(methods.length);
				pids.add(request.params.pid);
				return;
			}
			methods.push(request.method);
			handle(request, (result) => socket.end(`${JSON.stringify({ id: request.id, result })}\n`), socket);
		});
	});
	t.after(async () => {
		for (const pid of pids) {
			try {
				if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
			} catch {}
		}
		for (const socket of connections) socket.destroy();
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		await Promise.allSettled(launches);
		rmSync(socketPath, { force: true });
		rmSync(scratch, { recursive: true, force: true });
	});
	return {
		server,
		attached,
		attachedAt,
		methods,
		sawClient: () => pids.size > 0,
		listen: () =>
			new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(socketPath, resolve);
			}),
		launch(options: WorkspaceLaunchOptions) {
			const promise = launchWorkspace(options);
			launches.push(promise);
			return promise;
		},
	};
}

const ping = { version: "fixture", protocol: 21 };
const fakePane = (cwd: string, id: string, tokens: Record<string, string>) => ({
	pane_id: `${id}:p1`,
	tab_id: "t1",
	workspace_id: id,
	cwd,
	tokens,
});

function addedSignalHandler(signal: "SIGTERM" | "SIGHUP") {
	const before = new Set(process.listeners(signal));
	return () => process.listeners(signal).find((handler) => !before.has(handler));
}

function writeNodeProgram(binary: string, body: string) {
	const program = `${binary}.mjs`;
	writeFileSync(program, body);
	writeFileSync(
		binary,
		`#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${program.replaceAll("'", "'\\''")}' "$@"\n`,
		{ mode: 0o755 },
	);
}

/** Common launcher wiring; each fake server owns the state and transitions its test exercises. */
function hostOptions(
	cwd: string,
	socketPath: string,
	herdrPath: string,
	options: {
		version?: string | null;
		ssh?: boolean;
		layoutRoot?: string;
		hostEnv?: Record<string, string>;
		disposableDirs?: string[];
		line?: string | null;
		detach?: (child: ChildProcess) => void;
	} = {},
): WorkspaceLaunchOptions {
	const root = options.layoutRoot ?? cwd;
	return {
		herdrPath,
		herdrVersion: options.version === undefined ? "fixture" : options.version,
		...(options.ssh ? { ssh: true } : {}),
		outputStyle: "standard",
		cwd,
		pancodeArgv: ["unused"],
		platform: {
			hostLayout: () => ({
				socketPath,
				herdrArgs: [],
				hostEnv: options.hostEnv ?? { HERDR_SOCKET_PATH: socketPath },
				configPath: join(root, "config.toml"),
				shell: { defaultShell: null, shellMode: "non_login" },
				sessionFile: join(root, "session.json"),
				disposableDirs: options.disposableDirs ?? [],
				cleanupArgs: null,
			}),
			paneLaunch: () => ({ env: {}, line: options.line === undefined ? "" : options.line }),
			detach: options.detach ?? (() => {}),
			afterClientExit: () => {},
		},
	};
}

describe("private host startup cleanup", () => {
	it("reaps a spawned server that never becomes ready before falling back", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-start-"));
		const binary = join(scratch, "host");
		const pidFile = join(scratch, "server.pid");
		const layoutRoot = join(scratch, "layout");
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength("/start.sock"));
		const socketPath = join(sockDir, "start.sock");
		writeNodeProgram(
			binary,
			`import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidFile)}, String(process.pid));\nwriteFileSync(${JSON.stringify(socketPath)}, "");\nprocess.on("SIGTERM", () => {});\nsetInterval(() => {}, 1000);\n`,
		);
		t.after(() => {
			if (existsSync(pidFile)) {
				try {
					const pid = Number(readFileSync(pidFile, "utf8"));
					if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, "SIGKILL");
				} catch {}
			}
			rmSync(scratch, { recursive: true, force: true });
			rmSync(sockDir, { recursive: true, force: true });
		});
		const result = await launchWorkspace(
			hostOptions(scratch, socketPath, binary, {
				version: null,
				layoutRoot,
				hostEnv: {},
				disposableDirs: [layoutRoot],
			}),
		);
		equal(result.status, "fallback");
		const pid = Number(readFileSync(pidFile, "utf8"));
		let alive = true;
		try {
			process.kill(pid, 0);
		} catch {
			alive = false;
		}
		equal(alive, false, "the failed server must be reaped before fallback");
		equal(existsSync(layoutRoot), false);
		equal(existsSync(socketPath), false);
	});
});

describe("private host second terminal", () => {
	it("never joins a PanCode another live terminal still shows (#420)", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-second-"));
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
		const socketPath = join(sockDir, `${SESSION}.sock`);
		const methods: string[] = [];
		const holder = `${process.ppid}:${processBirthToken(process.ppid) ?? ""}`;
		const server = createServer((socket) => {
			socket.once("data", (chunk) => {
				const request = JSON.parse(chunk.toString().trim());
				methods.push(request.method);
				let result: unknown = {};
				if (request.method === "ping") result = ping;
				if (request.method === "workspace.list") result = { workspaces: [{ workspace_id: "w1" }] };
				if (request.method === "pane.list") {
					const tokens = { pancode_workspace: "00000000-0000-0000-0000-000000000000", pancode_launcher: holder };
					result = { panes: [fakePane(scratch, "w1", tokens)] };
				}
				socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
			});
		});
		t.after(async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(sockDir, { recursive: true, force: true });
			rmSync(scratch, { recursive: true, force: true });
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const result = await launchWorkspace(hostOptions(scratch, socketPath, join(scratch, "never-run")));
		equal(result.status, "fallback");
		if (result.status === "fallback") match(result.reason, new RegExp(`another terminal, pid ${process.ppid}`));
		for (const joins of ["pane.report_metadata", "workspace.focus", "workspace.create"])
			ok(!methods.includes(joins), joins);
	});
});

describe("private host attached-client shutdown", () => {
	for (const scenario of [
		"last workspace",
		"another workspace",
		"reused workspace",
		"reattached launcher",
		"terminal hangup",
		"ssh terminal hangup",
	] as const) {
		it(`handles launcher termination with a delayed co-attached client (${scenario})`, {
			skip: process.platform === "win32",
		}, async (t) => {
			const scratch = mkdtempSync(join(tmpdir(), "host-clients-"));
			const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
			const socketPath = join(sockDir, `${SESSION}.sock`);
			const binary = join(scratch, "client");
			writeNodeProgram(
				binary,
				[
					'import { createConnection } from "node:net";',
					'if (process.argv[2] === "pane") process.exit(0);',
					"const socket = createConnection(process.env.HERDR_SOCKET_PATH);",
					'socket.on("connect", () => socket.write(JSON.stringify({ method: "test.attach", params: { pid: process.pid } }) + "\\n"));',
					'socket.on("end", () => process.exit(0));',
					'socket.on("error", () => process.exit(1));',
					'process.on("SIGHUP", () => setTimeout(() => { socket.end(); process.exit(0); }, Number(process.env.DETACH_DELAY ?? 0)));',
				].join("\n"),
			);
			const detaches: Array<{ delay: number; marked: boolean }> = [];
			let replacements = 0;
			let stopped = false;
			let workspace = false;
			const other = scenario === "another workspace";
			let nonce = "";
			const pane = () => fakePane(scratch, "w1", { pancode_workspace: nonce });
			const { server, attached, methods, listen, launch } = attachedHost(t, scratch, socketPath, (request, reply) => {
				let result: unknown = {};
				if (request.method === "ping") result = ping;
				if (request.method === "workspace.list") {
					result = {
						workspaces: [...(workspace ? [{ workspace_id: "w1" }] : []), ...(other ? [{ workspace_id: "other" }] : [])],
					};
				}
				if (request.method === "pane.list") result = { panes: request.params.workspace_id === "w1" ? [pane()] : [] };
				if (request.method === "workspace.create") {
					workspace = true;
					result = { workspace: { workspace_id: "w1" }, root_pane: pane() };
				}
				if (request.method === "pane.report_metadata") nonce = request.params.tokens.pancode_workspace;
				if (request.method === "workspace.close") {
					workspace = false;
					if (!other && attached.size > 0) {
						replacements += 1;
						workspace = true;
						nonce = "replacement";
					}
				}
				reply(result);
				if (request.method === "server.stop") {
					stopped = true;
					workspace = false;
					server.close();
					for (const connection of attached) connection.end();
				}
			});
			t.after(() => rmSync(sockDir, { recursive: true, force: true }));
			await listen();
			const sshHangup = scenario === "ssh terminal hangup";
			const host = (delay: number) =>
				hostOptions(scratch, socketPath, binary, {
					ssh: sshHangup,
					hostEnv: { HERDR_SOCKET_PATH: socketPath, DETACH_DELAY: String(delay) },
					detach(child) {
						detaches.push({ delay, marked: existsSync(exitMarkerPath(socketPath, "w1:p1")) });
						child.kill("SIGHUP");
					},
				});
			const waitForClients = async (count: number): Promise<void> => {
				for (let attempt = 0; attempt < 400 && attached.size !== count; attempt++) await sleep(25);
				equal(attached.size, count, "fixture clients did not attach");
			};
			const creatorTerm = addedSignalHandler("SIGTERM");
			const creatorHup = addedSignalHandler("SIGHUP");
			const creator = launch(host(0));
			await waitForClients(1);
			const terminate = creatorTerm();
			ok(terminate);
			const hangup = creatorHup();
			ok(hangup, "a closed terminal must end the launch, not orphan its host");
			const followerTerm = addedSignalHandler("SIGTERM");
			const follower = launch(host(1_200));
			await waitForClients(2);
			if (scenario === "reused workspace") nonce = "00000000-0000-0000-0000-000000000000";
			const terminateFollower = followerTerm();
			ok(terminateFollower);
			const reattached = scenario === "reattached launcher";
			const hungUp = scenario === "terminal hangup" || sshHangup;
			if (hungUp) hangup("SIGHUP");
			else (reattached ? terminateFollower : terminate)("SIGTERM");
			const first = await (reattached ? follower : creator);
			equal(first.status, "closed");
			if (first.status === "closed") equal(first.exitCode, hungUp ? 129 : 143);
			if (scenario === "reused workspace" || reattached || sshHangup) {
				equal(stopped, false);
				equal(methods.includes("workspace.close"), false);
				equal(
					detaches.some((request) => request.marked),
					false,
				);
			} else {
				ok(detaches.some((request) => request.delay === 0 && request.marked));
				equal(replacements, 0, "closing the last workspace under an attached client must not create a replacement");
				equal(stopped, !other);
				equal(methods.includes("workspace.close"), other);
			}
			if (!reattached && !sshHangup) await follower;
		});
	}

	it("SSH relaunch detaches a live SSH or local holder to rejoin, local launch does not hijack it, stuck SSH refuses with kill -HUP, and SIGTERM stops hosted PanCode", {
		timeout: 15_000,
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-ssh-rejoin-"));
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
		const socketPath = join(sockDir, `${SESSION}.sock`);
		const binary = join(scratch, "client");
		writeNodeProgram(
			binary,
			[
				'import { createConnection } from "node:net";',
				'if (process.argv[2] === "pane") process.exit(0);',
				"const socket = createConnection(process.env.HERDR_SOCKET_PATH);",
				'socket.on("connect", () => socket.write(JSON.stringify({ method: "test.attach" }) + "\\n"));',
				'socket.on("end", () => process.exit(0));',
				'process.on("SIGHUP", () => { socket.end(); process.exit(0); });',
			].join("\n"),
		);
		let workspace = true;
		let tokens: Record<string, string> = { pancode_workspace: "00000000-0000-0000-0000-000000000000" };
		let stopped = false;
		let hostedExitedBeforeStop = false;
		let hostedRef: ReturnType<typeof spawn> | null = null;
		const server = createServer((socket) => {
			onRequest(socket, (request) => {
				if (request.method === "test.attach") return;
				let result: unknown = {};
				const pane = () => fakePane(scratch, "w1", { ...tokens });
				if (request.method === "ping") result = ping;
				if (request.method === "workspace.list") result = { workspaces: workspace ? [{ workspace_id: "w1" }] : [] };
				if (request.method === "pane.list") result = { panes: workspace ? [pane()] : [] };
				if (request.method === "workspace.create") {
					workspace = true;
					result = { workspace: { workspace_id: "w1" }, root_pane: pane() };
				}
				if (request.method === "pane.report_metadata") tokens = { ...tokens, ...request.params.tokens };
				if (request.method === "server.stop") {
					hostedExitedBeforeStop = hostedRef?.exitCode === 143;
					stopped = true;
					workspace = false;
					server.close();
				}
				socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
			});
		});
		const spawned: Array<ReturnType<typeof spawn>> = [];
		t.after(async () => {
			for (const child of spawned) {
				try {
					child.kill("SIGKILL");
				} catch {}
			}
			if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
			rmSync(sockDir, { recursive: true, force: true });
			rmSync(scratch, { recursive: true, force: true });
		});
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(socketPath, () => {
				server.off("error", reject);
				resolve();
			});
		});
		const opts = (ssh = false) =>
			hostOptions(scratch, socketPath, binary, { ssh, detach: (child) => child.kill("SIGHUP") });

		const signalChild = async (signal: "SIGHUP" | "SIGTERM" | "SIGUSR2", exitCode: number | null) => {
			const handler = exitCode === null ? "() => {}" : `() => process.exit(${exitCode})`;
			const child = spawn(process.execPath, ["-e", `process.on("${signal}", ${handler}); setInterval(() => {}, 1000);`], {
				stdio: "ignore",
			});
			spawned.push(child);
			await sleep(100);
			return child;
		};

		// 1. A local launch must NOT hijack an SSH-held session.
		const holder = await signalChild("SIGHUP", 129);
		tokens.pancode_launcher = `${holder.pid}:${processBirthToken(holder.pid) ?? ""}:ssh`;
		equal((await launchWorkspace(opts(false))).status, "fallback");
		equal(holder.exitCode, null, "local launch must not signal an SSH holder");

		// 2. An SSH relaunch detaches the live SSH holder via SIGHUP and rejoins.
		const rejoinHup = addedSignalHandler("SIGHUP");
		const rejoin = launchWorkspace(opts(true));
		equal(await new Promise((resolve) => holder.once("exit", resolve)), 129);
		while (!rejoinHup()) await sleep(20);
		rejoinHup()?.("SIGHUP");
		equal((await rejoin).status, "closed");
		equal(stopped, false);

		// 3. A stuck SSH holder that ignores SIGHUP refuses clearly with kill -HUP.
		const stuck = await signalChild("SIGHUP", null);
		tokens.pancode_launcher = `${stuck.pid}:${processBirthToken(stuck.pid) ?? ""}:ssh`;
		const refused = await launchWorkspace(opts(true));
		equal(refused.status, "refused");
		if (refused.status === "refused") match(refused.reason, new RegExp(`kill -HUP ${stuck.pid}`));

		// 4. An SSH relaunch detaches a local terminal's launcher via SIGUSR2 and rejoins; a local launch never signals it.
		const local = await signalChild("SIGUSR2", 0);
		tokens.pancode_launcher = `${local.pid}:${processBirthToken(local.pid) ?? ""}:local`;
		equal((await launchWorkspace(opts(false))).status, "fallback");
		equal(local.exitCode, null, "local launch must not signal a local holder");
		const takeoverHup = addedSignalHandler("SIGHUP");
		const takeover = launchWorkspace(opts(true));
		equal(await new Promise((resolve) => local.once("exit", resolve)), 0);
		while (!takeoverHup()) await sleep(20);
		takeoverHup()?.("SIGHUP");
		equal((await takeover).status, "closed");
		equal(stopped, false);

		// 5. Ending a created session (SIGTERM) stops the hosted PanCode PID before server.stop.
		workspace = false;
		tokens = {};
		hostedRef = await signalChild("SIGTERM", 143);
		writeFileSync(`${workspacePidStem(socketPath)}w1_p1`, `${hostedRef.pid}:${processBirthToken(hostedRef.pid) ?? ""}`);
		const launcherTerm = addedSignalHandler("SIGTERM");
		const endRun = launchWorkspace(opts(false));
		while (!launcherTerm()) await sleep(20);
		launcherTerm()?.("SIGTERM");
		await endRun;
		equal(stopped, true);
		equal(hostedExitedBeforeStop, true, "hosted PanCode must be stopped before server.stop");
	});
});

describe("private host after the PanCode pane's shell exits", () => {
	it("stops a host left holding only herdr's replacement workspace", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-replaced-"));
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
		const socketPath = join(sockDir, `${SESSION}.sock`);
		const binary = join(scratch, "client");
		writeNodeProgram(
			binary,
			[
				'import { createConnection } from "node:net";',
				"const socket = createConnection(process.env.HERDR_SOCKET_PATH);",
				'socket.on("connect", () => socket.write(JSON.stringify({ method: "test.attach", params: { pid: process.pid } }) + "\\n"));',
				'socket.on("end", () => process.exit(0));',
				'socket.on("error", () => process.exit(1));',
				'process.on("SIGHUP", () => { socket.end(); process.exit(0); });',
			].join("\n"),
		);
		let nonce = "";
		// The PanCode pane, until the operator ends its shell and herdr puts an untagged shell workspace in its place.
		let workspaces: Array<{ id: string; tokens: () => Record<string, string> }> = [];
		const host = attachedHost(t, scratch, socketPath, (request, reply) => {
			let result: unknown = {};
			if (request.method === "ping") result = ping;
			if (request.method === "workspace.list") result = { workspaces: workspaces.map((w) => ({ workspace_id: w.id })) };
			if (request.method === "pane.list") {
				const found = workspaces.find((w) => w.id === request.params.workspace_id);
				result = { panes: found ? [fakePane(scratch, found.id, found.tokens())] : [] };
			}
			if (request.method === "workspace.create") {
				workspaces = [{ id: "w1", tokens: () => ({ pancode_workspace: nonce }) }];
				result = { workspace: { workspace_id: "w1" }, root_pane: fakePane(scratch, "w1", {}) };
			}
			if (request.method === "pane.report_metadata") nonce = request.params.tokens.pancode_workspace;
			reply(result);
			if (request.method === "server.stop") host.server.close();
		});
		t.after(() => rmSync(sockDir, { recursive: true, force: true }));
		await host.listen();
		const launch = host.launch(
			hostOptions(scratch, socketPath, binary, { line: null, detach: (child) => child.kill("SIGHUP") }),
		);
		for (let attempt = 0; attempt < 400 && !host.sawClient(); attempt++) await sleep(25);
		ok(host.sawClient(), "fixture client did not attach");
		// PanCode was killed without its marker and the operator typed `exit` at the pane's shell.
		workspaces = [{ id: "w2", tokens: () => ({}) }];
		const result = await launch;
		equal(result.status, "closed");
		if (result.status === "closed") {
			equal(result.exitCode, 0);
			equal(result.workspaceLeftRunning, false);
		}
		ok(host.methods.includes("server.stop"), "the replacement workspace must not keep the host running");
		equal(host.methods.includes("workspace.close"), false);
	});
});

describe("private host launch round trips", () => {
	it("sends a fixed set of requests before the client attaches, cold and warm, and reloads the config before the pane starts", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-trips-"));
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
		const socketPath = join(sockDir, `${SESSION}.sock`);
		const binary = join(scratch, "herdr");
		const serverPid = join(scratch, "server.pid");
		// One fake herdr: `herdr server` only says it started and stays up while the fixture below answers its socket;
		// any other start is the client, which attaches and holds its socket.
		writeNodeProgram(
			binary,
			[
				'import { writeFileSync } from "node:fs";',
				'import { createConnection } from "node:net";',
				'if (process.argv.includes("server")) {',
				`\twriteFileSync(${JSON.stringify(serverPid)}, String(process.pid));`,
				"\tsetInterval(() => {}, 1000);",
				"} else {",
				"\tconst socket = createConnection(process.env.HERDR_SOCKET_PATH);",
				'\tsocket.on("connect", () => socket.write(JSON.stringify({ method: "test.attach", params: { pid: process.pid } }) + "\\n"));',
				'\tsocket.on("end", () => process.exit(0));',
				'\tsocket.on("error", () => process.exit(1));',
				'\tprocess.on("SIGHUP", () => { socket.end(); process.exit(0); });',
				"}",
			].join("\n"),
		);
		t.after(() => {
			try {
				process.kill(Number(readFileSync(serverPid, "utf8")), "SIGKILL");
			} catch {
				// The fake server never started or is already gone.
			}
			rmSync(sockDir, { recursive: true, force: true });
		});
		// Another folder's workspace keeps the host running after each launch closes its own.
		const kept = fakePane(join(scratch, "elsewhere"), "kept", {});
		let ours = false;
		let nonce = "";
		let failNextReload = false;
		const ourPane = () => fakePane(scratch, "w1", { pancode_workspace: nonce });
		const host = attachedHost(t, scratch, socketPath, (request, reply, socket) => {
			if (request.method === "server.reload_config" && failNextReload) {
				failNextReload = false;
				socket.end(`${JSON.stringify({ id: request.id, error: { code: "unknown", message: "reload busy" } })}\n`);
				return;
			}
			let result: unknown = {};
			if (request.method === "ping") result = ping;
			if (request.method === "session.snapshot") {
				result = { snapshot: { ...ping, panes: [kept, ...(ours ? [ourPane()] : [])], tabs: [] } };
			}
			if (request.method === "workspace.list") {
				result = { workspaces: [{ workspace_id: "kept" }, ...(ours ? [{ workspace_id: "w1" }] : [])] };
			}
			if (request.method === "pane.list") result = { panes: request.params.workspace_id === "w1" ? [ourPane()] : [kept] };
			if (request.method === "workspace.create") {
				ours = true;
				result = { workspace: { workspace_id: "w1" }, root_pane: fakePane(scratch, "w1", {}) };
			}
			if (request.method === "pane.report_metadata") nonce = request.params.tokens.pancode_workspace;
			if (request.method === "workspace.close" && request.params.workspace_id === "w1") ours = false;
			reply(result);
		});
		const options = hostOptions(scratch, socketPath, binary, { line: null, detach: (child) => child.kill("SIGHUP") });
		/** The requests a launch sent before its client attached, in order. */
		const launchAndQuit = async (launchOptions: WorkspaceLaunchOptions, whileLaunching = async () => {}) => {
			for (let attempt = 0; attempt < 400 && host.attached.size > 0; attempt++) await sleep(25);
			const from = host.methods.length;
			const attaches = host.attachedAt.length;
			const launch = host.launch(launchOptions);
			await whileLaunching();
			for (let attempt = 0; attempt < 400 && host.attachedAt.length === attaches; attempt++) await sleep(25);
			ok(host.attachedAt.length > attaches, "fixture client did not attach");
			const beforeAttach = host.methods.slice(from, host.attachedAt[attaches]);
			markWorkspaceExit({ HERDR_ENV: "1", HERDR_SOCKET_PATH: socketPath, HERDR_PANE_ID: "w1:p1" }, 0);
			equal((await launch).status, "closed");
			return beforeAttach;
		};
		// The tag and the tab name ride one server tick on two connections, so only their set is fixed.
		const tagged = (requests: string[], first: string[]) => {
			equal(requests.length, first.length + 2);
			deepStrictEqual(requests.slice(0, first.length), first);
			deepStrictEqual(requests.slice(first.length).sort(), ["pane.report_metadata", "tab.rename"]);
		};

		// Cold: nothing answers until the launcher has started `herdr server`, so its first request is the workspace,
		// sent once, on a server that read this launch's config at start.
		const cold = await launchAndQuit(options, async () => {
			for (let attempt = 0; attempt < 400 && !existsSync(serverPid); attempt++) await sleep(25);
			await host.listen();
		});
		tagged(cold, ["workspace.create"]);

		// Warm with the same config the cold start loaded: one snapshot replaces ping/list and skips reload.
		tagged(await launchAndQuit(options), ["session.snapshot", "workspace.create"]);

		// A launch that rewrites the config reloads it strictly before its pane starts.
		const configPath = join(scratch, "config.toml");
		const standard = readFileSync(configPath, "utf8");
		const restyled = await launchAndQuit({ ...options, outputStyle: "compact" });
		notEqual(readFileSync(configPath, "utf8"), standard);
		tagged(restyled, ["session.snapshot", "server.reload_config", "workspace.create"]);

		// A failed reload leaves the loaded-config record absent so the next identical launch retries before create,
		// and only a launch after that successful reload skips it again.
		failNextReload = true;
		tagged(await launchAndQuit({ ...options, outputStyle: "detailed" }), [
			"session.snapshot",
			"server.reload_config",
			"workspace.create",
		]);
		tagged(await launchAndQuit({ ...options, outputStyle: "detailed" }), [
			"session.snapshot",
			"server.reload_config",
			"workspace.create",
		]);
		tagged(await launchAndQuit({ ...options, outputStyle: "detailed" }), ["session.snapshot", "workspace.create"]);
		equal(host.methods.includes("server.stop"), false);
	});

	it("falls back to ping when snapshot disconnects or lacks a pane table so version and live-workspace checks still run", {
		skip: process.platform === "win32",
	}, async (t) => {
		for (const mode of ["disconnect", "missing-panes"] as const) {
			const scratch = mkdtempSync(join(tmpdir(), `host-snap-${mode}-`));
			const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
			const socketPath = join(sockDir, `${SESSION}.sock`);
			t.after(() => rmSync(sockDir, { recursive: true, force: true }));
			const host = attachedHost(t, scratch, socketPath, (request, reply, socket) => {
				if (request.method === "session.snapshot") {
					if (mode === "disconnect") {
						socket.destroy();
						return;
					}
					reply({ snapshot: { version: "0.9.5", protocol: 17 } });
					return;
				}
				if (request.method === "ping") {
					reply({ version: "0.8.0", protocol: 15 });
					return;
				}
				if (request.method === "workspace.list") {
					reply({ workspaces: [{ workspace_id: "kept" }] });
					return;
				}
				reply({});
			});
			await host.listen();
			const options = hostOptions(scratch, socketPath, join(scratch, "unused-herdr"), {
				line: null,
				detach: () => {},
			});
			const result = await host.launch({ ...options, herdrVersion: "0.9.5" });
			equal(result.status, "fallback");
			if (result.status === "fallback") match(result.reason, /0\.8\.0.*0\.9\.5/u);
			deepStrictEqual(host.methods, ["session.snapshot", "ping", "workspace.list"]);
		}
	});

	it("never retries cold workspace.create after a post-send disconnect", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-noretry-"));
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength(`/${SESSION}.sock`));
		const socketPath = join(sockDir, `${SESSION}.sock`);
		const binary = join(scratch, "herdr");
		const serverPid = join(scratch, "server.pid");
		writeNodeProgram(
			binary,
			[
				'import { writeFileSync } from "node:fs";',
				`\twriteFileSync(${JSON.stringify(serverPid)}, String(process.pid));`,
				"\tsetInterval(() => {}, 1000);",
			].join("\n"),
		);
		t.after(() => {
			try {
				process.kill(Number(readFileSync(serverPid, "utf8")), "SIGKILL");
			} catch {
				// Fake server already reaped by launchWorkspace.
			}
			rmSync(sockDir, { recursive: true, force: true });
		});
		const host = attachedHost(t, scratch, socketPath, (request, _reply, socket) => {
			if (request.method === "workspace.create") socket.destroy();
		});
		const options = hostOptions(scratch, socketPath, binary, { line: null, detach: () => {} });
		const launch = host.launch(options);
		for (let attempt = 0; attempt < 400 && !existsSync(serverPid); attempt++) await sleep(25);
		await host.listen();
		const result = await launch;
		equal(result.status, "fallback");
		deepStrictEqual(host.methods, ["workspace.create"]);
	});
});

describe("managed herdr config", () => {
	it("uses ctrl+b and unbinds herdr's own screens", () => {
		const plain = renderWorkspaceConfig({ shell, outputStyle: "standard" });
		match(plain, /^prefix = "ctrl\+b"$/mu);
		for (const key of ["help", "settings", "new_workspace", "workspace_picker", "goto", "reload_config"]) {
			match(plain, new RegExp(`^${key} = ""$`, "mu"));
		}
		match(plain, /^default_shell = ".*pane-shell"$/mu);
		match(plain, /^shell_mode = "non_login"$/mu);
		match(plain, /^version_check = false$/mu);
		match(plain, /^onboarding = false$/mu);
		match(plain, /^hide_tab_bar_when_single_tab = true$/mu);
	});

	it("follows the output style with its pane chrome", () => {
		const compact = renderWorkspaceConfig({ shell, outputStyle: "compact" });
		match(compact, /^pane_gaps = false$/mu);
		match(compact, /^pane_scrollbars = false$/mu);
		const detailed = renderWorkspaceConfig({ shell, outputStyle: "detailed" });
		match(detailed, /^pane_borders = "always"$/mu);
		match(detailed, /^pane_outer_borders = true$/mu);
	});

	it("re-renders for a new style when launch inputs exist, and refuses without them", (t) => {
		const scratch = scratchDir(t, "pancode-host-config-");
		const configPath = join(scratch, "herdr", "config.toml");
		equal(rerenderWorkspaceConfig(configPath, shell, "detailed"), false);
		writeWorkspaceConfig(configPath, { shell, outputStyle: "compact" });
		equal(rerenderWorkspaceConfig(configPath, shell, "detailed"), true);
		const text = readFileSync(configPath, "utf8");
		match(text, /^pane_borders = "always"$/mu);
		match(text, /^prefix = "ctrl\+b"$/mu);
	});
});

describe("host identity and exit markers", () => {
	it("does not reuse another PanCode state root's host for the same project", (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "host-identity-"));
		const saved = process.env.PANCODE_STATE_DIR;
		t.after(() => {
			if (saved === undefined) delete process.env.PANCODE_STATE_DIR;
			else process.env.PANCODE_STATE_DIR = saved;
			resetXdgCache();
			rmSync(scratch, { recursive: true, force: true });
		});
		const state = join(scratch, "state-a");
		mkdirSync(state);
		process.env.PANCODE_STATE_DIR = state;
		resetXdgCache();
		const first = workspaceSessionFor(scratch);
		notEqual(first.session, `pancode-${createHash("sha256").update(first.cwd).digest("hex").slice(0, 12)}`);
		process.env.PANCODE_STATE_DIR = join(scratch, "state-b");
		mkdirSync(process.env.PANCODE_STATE_DIR);
		resetXdgCache();
		const second = workspaceSessionFor(scratch);
		notEqual(first.session, second.session);
		process.env.PANCODE_STATE_DIR = state;
		resetXdgCache();
		deepStrictEqual(workspaceSessionFor(scratch), first);
		symlinkSync(state, join(scratch, "state-link"), "junction");
		symlinkSync(scratch, join(scratch, "project-link"), "junction");
		process.env.PANCODE_STATE_DIR = join(scratch, "state-link");
		resetXdgCache();
		deepStrictEqual(workspaceSessionFor(join(scratch, "project-link")), first);
	});

	it("recognises only PanCode's host sockets, in either layout", () => {
		equal(pancodeHostSessionOf(`/run/user/1/pancode/${SESSION}.sock`), SESSION);
		equal(pancodeHostSessionOf(`C:\\Users\\me\\AppData\\Roaming\\herdr\\sessions\\${SESSION}\\herdr.sock`), SESSION);
		equal(pancodeHostSessionOf("/home/me/.config/herdr/herdr.sock"), null);
		equal(pancodeHostSessionOf("/tmp/pancode.sock"), null);
		equal(isInsidePancodePaneHost({ HERDR_ENV: "1", HERDR_SOCKET_PATH: `/x/${SESSION}.sock` }), true);
		equal(isInsidePancodePaneHost({ HERDR_ENV: "1", HERDR_SOCKET_PATH: "/home/me/.config/herdr/herdr.sock" }), false);
		equal(isLaunchedInPancodePaneHost({ HERDR_ENV: "1", HERDR_SOCKET_PATH: `/x/${SESSION}.sock` }), false);
		equal(
			isLaunchedInPancodePaneHost({
				[PANCODE_PRIVATE_HOST_ENV]: "1",
				HERDR_ENV: "1",
				HERDR_SOCKET_PATH: `/x/${SESSION}.sock`,
			}),
			true,
		);
		equal(
			isLaunchedInPancodePaneHost({
				[PANCODE_PRIVATE_HOST_ENV]: "1",
				HERDR_ENV: "1",
				HERDR_SOCKET_PATH: "/home/me/.config/herdr/herdr.sock",
			}),
			false,
		);
		const posixDisabled = disabledToolHerdrSocket(`/run/user/1/pancode/${SESSION}.sock`);
		equal(posixDisabled, "/run/user/1/pancode/0123456789ab/none/tool.sock");
		equal(isPancodeHostSocket(posixDisabled), false);
		const winDisabled = disabledToolHerdrSocket(
			`C:\\Users\\me\\AppData\\Roaming\\herdr\\sessions\\${SESSION}\\herdr.sock`,
		);
		equal(winDisabled, `C:\\Users\\me\\AppData\\Roaming\\herdr\\sessions\\${SESSION}\\none\\tool.sock`);
		equal(isPancodeHostSocket(winDisabled), false);
	});

	it("names markers after the socket and sanitizes the pane id", () => {
		equal(exitMarkerPath(`/run/x/${SESSION}.sock`, "w1:p2"), `/run/x/${SESSION}.exit-w1_p2`);
	});

	it("carries the clean-exit summary to the launcher in the marker", (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-exit-marker-"));
		t.after(() => {
			holdExitSummaryForLauncher("");
			rmSync(scratch, { recursive: true, force: true });
		});
		const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: join(scratch, `${SESSION}.sock`), HERDR_PANE_ID: "w1:p2" };
		const marker = exitMarkerPath(env.HERDR_SOCKET_PATH, env.HERDR_PANE_ID);
		const summary = "PanCode · Session summary\n/resume 0123\n";
		holdExitSummaryForLauncher(summary);
		markWorkspaceExit(env);
		deepStrictEqual(readWorkspaceExitResult(marker), { exitCode: 0, summary });
		equal(statSync(marker).mode & 0o777, 0o600);
		deepStrictEqual(readdirSync(scratch), [basename(marker)]);
		// A quit with nothing to report still marks the exit, with no summary to print.
		holdExitSummaryForLauncher("");
		markWorkspaceExit(env);
		deepStrictEqual(readWorkspaceExitResult(marker), { exitCode: 0, summary: null });
		writeFileSync(marker, "x".repeat(256 * 1024 + 1));
		equal(readWorkspaceExitResult(marker), null);
		equal(readWorkspaceExitResult(join(scratch, "missing")), null);
		equal(readWorkspaceExitResult(scratch), null);
	});

	it("carries crash and signal exit status so the launcher can dispose the private host without masking failure", (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-exit-status-"));
		t.after(() => {
			holdExitSummaryForLauncher("");
			rmSync(scratch, { recursive: true, force: true });
		});
		const env = { HERDR_ENV: "1", HERDR_SOCKET_PATH: join(scratch, `${SESSION}.sock`), HERDR_PANE_ID: "w1:p2" };
		const marker = exitMarkerPath(env.HERDR_SOCKET_PATH, env.HERDR_PANE_ID);
		holdExitSummaryForLauncher("session ended\n");
		for (const exitCode of [1, 143]) {
			markWorkspaceExit(env, exitCode);
			deepStrictEqual(readWorkspaceExitResult(marker), { exitCode, summary: "session ended\n" });
		}
		// A pane that failed takes its stderr with it, so the marker carries the last lines and the launcher prints them.
		const pane = { write: (_chunk: string | Uint8Array): boolean => true };
		captureFailureForLauncher(pane);
		pane.write("[pancode:domain] load failed: dispatch: dispatch admission store has an invalid active reservation\n");
		pane.write("\u001b[31merror:\u001b[39m Domain 'dispatch' failed to load; the cause is printed above\n");
		markWorkspaceExit(env, 1);
		const failed = readWorkspaceExitResult(marker);
		equal(
			failed?.failure,
			"[pancode:domain] load failed: dispatch: dispatch admission store has an invalid active reservation\nerror: Domain 'dispatch' failed to load; the cause is printed above",
		);
		equal(failed?.summary, "session ended\n");
		match(
			workspaceExitNotice(1, failed?.failure),
			/exit code 1:\n {2}\[pancode:domain\] load failed: dispatch: .*\n {2}error: /u,
		);
		equal(
			workspaceExitNotice(1, undefined),
			"PanCode workspace ended with exit code 1. Its output closed with the pane.\n",
		);
		equal(workspaceExitNotice(143, undefined), "PanCode workspace ended with exit code 143.\n");
		markWorkspaceExit(env, 0);
		equal(readWorkspaceExitResult(marker)?.failure, undefined);
	});
});

describe("launcher eligibility", () => {
	const base = {
		options: {},
		env: { TERM: "xterm-256color" },
		stdinIsTTY: true,
		stdoutIsTTY: true,
		insidePancodeHost: false,
	};
	it("opens by default, stays plain inside the operator's herdr, and never nests inside its own host", () => {
		deepStrictEqual(workspaceEligibility(base), { kind: "open" });
		deepStrictEqual(workspaceEligibility({ ...base, env: { HERDR_ENV: "1" } }), {
			kind: "plain",
			reason: "already inside a terminal multiplexer",
		});
		equal(workspaceEligibility({ ...base, env: { HERDR_ENV: "1" }, insidePancodeHost: true }).kind, "plain");
	});
	it("stays plain for non-interactive runs, pipes, dumb terminals and other multiplexers", () => {
		equal(workspaceEligibility({ ...base, options: { headless: { task: "x" } as never } }).kind, "plain");
		equal(workspaceEligibility({ ...base, stdoutIsTTY: false }).kind, "plain");
		equal(workspaceEligibility({ ...base, env: { TERM: "dumb" } }).kind, "plain");
		equal(workspaceEligibility({ ...base, env: { TMUX: "/tmp/tmux" } }).kind, "plain");
	});
	it("doctor reports what a bare launch does, staying plain inside the operator's herdr", () => {
		const operatorHerdr = { HERDR_ENV: "1", HERDR_SOCKET_PATH: "/home/me/.config/herdr/herdr.sock" };
		const host = {
			socketPath: `/run/u/pancode/${SESSION}.sock`,
			reason: "connected to PanCode's pane host (0.9.5)",
		};
		const outer = panesModeFinding(operatorHerdr, null);
		equal(outer.ok, true);
		match(outer.detail, /^plain; bare `pancode` stays in this terminal \(already inside a terminal multiplexer\)/);
		const own = panesModeFinding({ HERDR_ENV: "1", HERDR_SOCKET_PATH: `/run/u/pancode/${SESSION}.sock` }, host);
		match(own.detail, /^active; bare `pancode` stays in this pane \(already inside PanCode's pane host\)/);
		const outside = panesModeFinding({ TERM: "xterm-256color" }, null);
		match(outside.detail, /^PanCode's private pane host opens with bare `pancode`/);
		match(
			panesModeFinding({ TMUX: "/x/tmux" }, null).detail,
			/^plain; bare `pancode` stays in this terminal \(already inside a terminal multiplexer \(TMUX\)\)/,
		);
	});
	it("resends a full report on retry after an ambiguous send error even when the turn settles back to idle", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const calls: Array<{ state: string; seq: number; resumeArgv?: ReadonlyArray<string> }> = [];
		let dropWorking = true;
		const bus = createTelemetryHub();
		const rep = (await loadOuterHerdrReporter())({
			bus,
			coords: { socketPath: "/x/h.sock", paneId: "p1" },
			getSessionId: () => "s1",
			client: {
				paneReportAgent: async (r) => {
					calls.push({ state: r.state, seq: r.seq ?? 0, ...(r.resumeArgv ? { resumeArgv: r.resumeArgv } : {}) });
					if (r.state === "working" && dropWorking) {
						dropWorking = false;
						throw new Error("reply lost");
					}
				},
				paneReportAgentSession: async () => {},
				paneReleaseAgent: async (r) => {
					calls.push({ state: "release", seq: r.seq ?? 0 });
				},
				close: async () => {},
			},
		});
		t.after(() => rep.dispose());
		const settle = async (ms = 0) => {
			if (ms) t.mock.timers.tick(ms);
			for (let i = 0; i < 6; i += 1) await Promise.resolve();
		};
		const ev = { runId: "s1", prevPhase: "idle" as const, at: 0, elapsedFromStart: 0, watchdogTier: 0 as const };
		await settle();
		bus.emit("agent.status_changed", { ...ev, phase: "thinking" });
		await settle();
		bus.emit("agent.status_changed", { ...ev, phase: "idle" });
		for (const ms of [250, 749]) {
			await settle(ms);
			equal(calls.length, 2);
		}
		await settle(1);
		deepStrictEqual(
			calls.map((c) => c.state),
			["idle", "working", "idle"],
		);
		deepStrictEqual(calls[2]?.resumeArgv, ["pancode", "--resume", "s1"]);
		await rep.release();
		equal(calls[3]?.state, "release");
		ok(calls.every((c, i) => i === 0 || c.seq > (calls[i - 1]?.seq ?? 0)));
	});
	it("detects editor terminals, stays plain by default, honors the setting override, and explains /view", () => {
		deepStrictEqual(detectEditorTerminal({ TERM_PROGRAM: "vscode" }), {
			id: "vscode",
			name: "VS Code",
			signal: "TERM_PROGRAM=vscode",
		});
		deepStrictEqual(detectEditorTerminal({ TERMINAL_EMULATOR: "JetBrains-JediTerm" }), {
			id: "jetbrains",
			name: "JetBrains",
			signal: "TERMINAL_EMULATOR=JetBrains-JediTerm",
		});
		deepStrictEqual(detectEditorTerminal({ ZED_TERM: "true" }), {
			id: "zed",
			name: "Zed",
			signal: "ZED_TERM",
		});
		equal(detectEditorTerminal({ ZED_TERM: "false" }), null);
		equal(detectEditorTerminal({ ZED_TERM: "0" }), null);
		equal(detectEditorTerminal({ TERM: "xterm-256color" }), null);

		for (const [env, name] of [
			[{ TERM_PROGRAM: "vscode" }, "VS Code"],
			[{ TERMINAL_EMULATOR: "JetBrains-JediTerm" }, "JetBrains"],
			[{ ZED_TERM: "true" }, "Zed"],
		] as const) {
			const plain = workspaceEligibility({ ...base, env });
			equal(plain.kind, "plain");
			match(plain.reason, new RegExp(name));
			deepStrictEqual(workspaceEligibility({ ...base, env, allowEditorTerminal: true }), { kind: "open" });

			const doctor = panesModeFinding(env, null);
			match(doctor.detail, new RegExp(`plain; bare \`pancode\` stays in this terminal \\(${name}`));
			ok(doctor.detail.includes(EDITOR_TERMINAL_PANES_SETTING), doctor.detail);
			ok(doctor.detail.includes("/view"), doctor.detail);

			const overridden = panesModeFinding(env, null, { allowEditorTerminal: true });
			match(
				overridden.detail,
				new RegExp(`enabled in ${name} integrated terminal by \`${EDITOR_TERMINAL_PANES_SETTING}\``),
			);

			const notice = panesInactiveWords("the files pane is inactive", env);
			ok(notice.includes(name), notice);
			ok(notice.includes(EDITOR_TERMINAL_PANES_SETTING), notice);
			ok(notice.includes("/view"), notice);
		}
	});
});

describe("doctor's panes binary row", () => {
	it("names the pinned herdr the launcher runs, not a herdr on PATH", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-panes-binary-"));
		const saved = { PATH: process.env.PATH, PANCODE_DATA_DIR: process.env.PANCODE_DATA_DIR };
		t.after(() => {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(scratch, { recursive: true, force: true });
		});
		const pin = findPinnedProgram("herdr");
		ok(pin);
		// A PATH herdr that meets the floor, which the private host still never runs.
		const bin = join(scratch, "bin");
		mkdirSync(bin);
		writeFileSync(join(bin, "herdr"), `#!/bin/sh\necho "herdr ${pin.version}"\n`);
		chmodSync(join(bin, "herdr"), 0o755);
		process.env.PATH = bin;
		process.env.PANCODE_DATA_DIR = join(scratch, "data");
		const env = {
			HERDR_ENV: "1",
			HERDR_SOCKET_PATH: join(scratch, `${SESSION}.sock`),
			XDG_CONFIG_HOME: join(scratch, "cfg"),
			HOME: scratch,
		};
		const row = async (): Promise<{ level?: string; detail: string } | undefined> =>
			(await panesFindings(env)).find((finding) => finding.name === "panes binary");

		const missing = await row();
		equal(missing?.level, "warn");
		match(missing?.detail ?? "", /pane host \S+ is not installed; run `pancode panes install`/);

		const pinPlatform = currentProgramPlatform();
		ok(pinPlatform);
		const pinDownload = pin.downloads[pinPlatform];
		ok(pinDownload);
		const vendoredDir = join(scratch, "data", "tools", "herdr", pin.version);
		const vendored = join(vendoredDir, "herdr");
		const herdrBytes = `#!/bin/sh\nprintf 'herdr ${pin.version}\\n'\n`;
		mkdirSync(vendoredDir, { recursive: true });
		writeFileSync(vendored, herdrBytes);
		// Without a valid PanCode receipt and execute permission, launch/doctor must not accept the binary.
		equal((await row())?.level, "warn");
		chmodSync(vendored, 0o755);
		writeFileSync(
			join(vendoredDir, "pancode-install.json"),
			JSON.stringify({
				id: "herdr",
				version: pin.version,
				platform: pinPlatform,
				sha256: pinDownload.sha256,
				binarySha256: { herdr: sha256Hex(herdrBytes) },
			}),
		);
		const present = await row();
		equal(present?.level, "ok");
		equal(present?.detail, `pane host ${pin.version} (PanCode's pinned copy) at ${vendored}`);
	});

	it("resolves yazi and ya only from PanCode's vendored pin, ignoring PATH and Windows case variants, and flags incomplete installs", {
		skip: process.platform === "win32",
	}, async (t) => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-yazi-pinned-only-"));
		const saved = {
			PATH: process.env.PATH,
			PANCODE_DATA_DIR: process.env.PANCODE_DATA_DIR,
			PANCODE_CACHE_DIR: process.env.PANCODE_CACHE_DIR,
			PANCODE_PROGRAMS_DIR: process.env.PANCODE_PROGRAMS_DIR,
		};
		t.after(() => {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			resetXdgCache();
			rmSync(scratch, { recursive: true, force: true });
		});
		const pin = findPinnedProgram("yazi");
		ok(pin);
		equal(pin.pinnedOnly, true);

		// A qualifying PATH yazi/ya and Windows-style case variants must never bypass the pin.
		const bin = join(scratch, "bin");
		mkdirSync(bin);
		for (const name of ["yazi", "ya", "Yazi.exe", "YA.EXE", "YAZI"]) {
			writeFileSync(join(bin, name), `#!/bin/sh\necho "Yazi ${pin.version}"\n`);
			chmodSync(join(bin, name), 0o755);
		}
		process.env.PATH = bin;
		process.env.PANCODE_DATA_DIR = join(scratch, "data");
		process.env.PANCODE_CACHE_DIR = join(scratch, "cache");
		process.env.PANCODE_PROGRAMS_DIR = join(scratch, "data", "tools");
		resetXdgCache();

		for (const lookup of ["yazi", "ya", "Yazi.exe", "YA.EXE", "YAZI", "Ya"]) {
			const res = resolveProgramBinary(lookup);
			equal(res.source, "none", `${lookup} must not resolve from PATH`);
			equal(res.pathCandidate, null, `${lookup} must not probe PATH`);
		}
		// Non-files rows keep exact lookups (no case-folding or .exe aliasing for unrelated programs).
		equal(resolveProgramBinary("ASCIINEMA").entry, null);
		equal(resolveProgramBinary("HERDR").entry, null);
		equal(resolveProgramBinary("ASCIINEMA.EXE").entry, null);
		equal(resolveProgramBinary("HERDR.EXE").entry, null);
		const missingStatus = programStatus(pin);
		equal(missingStatus.installed, false);
		equal(missingStatus.resolution.source, "none");
		match(describeResolution(missingStatus), /^files pane \S+ is not installed; run `pancode /u);
		const missingPane = resolveYaziBinaries();
		equal(missingPane.yaziPath, null);
		equal(missingPane.yaPath, null);
		equal(inspectCurrentYaziProfile().stamp.yaPath, "(unresolved)");
		const doctorMissing = programFindings({ filesEnabled: true }).find((f) => f.name === "files pane");
		ok(doctorMissing, "doctor row is named 'files pane'");
		equal(doctorMissing.level, "warn");
		equal(/PATH copy|not found/u.test(doctorMissing.detail), false, doctorMissing.detail);
		match(doctorMissing.detail, /^files pane \S+ is not installed; run `pancode /u);
		equal(
			programFindings({ filesEnabled: true }).some((f) => f.name === "external tool yazi"),
			false,
		);
		// Unsupported platform wording names the files pane cleanly.
		equal(
			describeResolution({ ...missingStatus, supported: false, platform: null }),
			`the files pane is not available on this platform (${process.platform}-${process.arch})`,
		);

		// Receiptless or non-executable files at the pinned path are never accepted for launch or status.
		const pinPlatform = currentProgramPlatform();
		ok(pinPlatform);
		const pinDownload = pin.downloads[pinPlatform];
		ok(pinDownload);
		const vendoredDir = join(scratch, "data", "tools", "yazi", pin.version);
		mkdirSync(vendoredDir, { recursive: true });
		const vendoredYazi = join(vendoredDir, "yazi");
		const vendoredYa = join(vendoredDir, "ya");
		const yaziBytes = `#!/bin/sh\nprintf 'Yazi ${pin.version}\\n'\n`;
		const yaBytes = `#!/bin/sh\nprintf 'Ya ${pin.version}\\n'\n`;
		writeFileSync(vendoredYazi, yaziBytes);
		chmodSync(vendoredYazi, 0o755);
		equal(resolveProgramBinary("yazi").source, "none");
		equal(resolveYaziBinaries().yaziPath, null);

		// Partial vendored pin (receipt-verified yazi present, ya missing) must read unhealthy across status
		// and doctor, while still letting the user-profile chooser resolve pinned yazi (ya is checked by managed mode).
		writeFileSync(
			join(vendoredDir, "pancode-install.json"),
			JSON.stringify({
				id: "yazi",
				version: pin.version,
				platform: pinPlatform,
				sha256: pinDownload.sha256,
				binarySha256: { yazi: sha256Hex(yaziBytes), ya: sha256Hex(yaBytes) },
			}),
		);
		const partialStatus = programStatus(pin);
		equal(partialStatus.installed, false);
		equal(partialStatus.resolution.source, "none");
		deepStrictEqual(partialStatus.missingBinaries, ["ya"]);
		match(describeResolution(partialStatus), /files pane \S+ is incomplete \(missing ya\); run `pancode .+ --force`/u);
		equal(resolveYaziBinaries().yaziPath, vendoredYazi);
		equal(resolveYaziBinaries().yaPath, null);
		const doctorPartial = programFindings({ filesEnabled: true }).find((f) => f.name === "files pane");
		equal(doctorPartial?.level, "warn");
		match(doctorPartial?.detail ?? "", /incomplete \(missing ya\)/u);

		// Once both vendored binaries exist with execute bits and matching digests, pane, doctor, profile and
		// Windows case lookups all resolve the pin.
		writeFileSync(vendoredYa, yaBytes);
		chmodSync(vendoredYa, 0o755);

		equal(resolveProgramBinary("yazi").source, "vendored");
		equal(resolveProgramBinary("yazi").binaryPath, vendoredYazi);
		equal(resolveProgramBinary("Yazi.exe").binaryPath, vendoredYazi);
		equal(resolveProgramBinary("ya").source, "vendored");
		equal(resolveProgramBinary("ya").binaryPath, vendoredYa);
		equal(resolveProgramBinary("YA.EXE").binaryPath, vendoredYa);
		const presentStatus = programStatus(pin);
		equal(presentStatus.installed, true);
		equal(presentStatus.missingBinaries, undefined);
		const presentPane = resolveYaziBinaries();
		equal(presentPane.yaziPath, vendoredYazi);
		equal(presentPane.yaPath, vendoredYa);
		equal(inspectCurrentYaziProfile().stamp.yaPath, vendoredYa);
		const doctorPresent = programFindings({ filesEnabled: true }).find((f) => f.name === "files pane");
		equal(doctorPresent?.level, "ok");
		equal(doctorPresent?.detail, `files pane ${pin.version} (PanCode's pinned copy) at ${vendoredYazi}`);

		// Tampering with the vendored binary invalidates launch resolution immediately.
		writeFileSync(vendoredYazi, "tampered");
		chmodSync(vendoredYazi, 0o755);
		equal(resolveProgramBinary("yazi").source, "none");
		equal(resolveYaziBinaries().yaziPath, null);

		// A files-pane transport directory failure or pane-host throw returns structured `unavailable` instead of rejecting.
		writeFileSync(vendoredYazi, yaziBytes);
		chmodSync(vendoredYazi, 0o755);
		const blockedCache = join(scratch, "blocked-cache-file");
		writeFileSync(blockedCache, "not a directory");
		const transportFail = await createYaziSession({
			mux: {
				available: () => true,
				detection: () => ({ backend: "herdr", socketPath: null, paneId: null, reason: "test" }),
				list: () => [],
				openUtilityPane: async () => null,
			} as unknown as MuxContract,
			mode: "companion",
			profileMode: "user",
			cwd: scratch,
			cacheDir: blockedCache,
			onEvent: () => undefined,
			onChooser: () => undefined,
		});
		equal(transportFail.status, "unavailable");
		match(transportFail.reason, /transport directory/u);

		const openThrow = await createYaziSession({
			mux: {
				available: () => true,
				detection: () => ({ backend: "herdr", socketPath: null, paneId: null, reason: "test" }),
				list: () => [],
				openUtilityPane: async () => {
					throw new Error("socket closed");
				},
			} as unknown as MuxContract,
			mode: "chooser",
			profileMode: "user",
			cwd: scratch,
			cacheDir: join(scratch, "ok-cache"),
			onEvent: () => undefined,
			onChooser: () => undefined,
		});
		equal(openThrow.status, "unavailable");
		match(openThrow.reason, /socket closed/u);
	});
});

describe("toolchain mirror", () => {
	it("maps a pinned URL onto a mirror directory, file URL or HTTP mirror, namespaced by tool and version", () => {
		const url = "https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-x86_64";
		deepStrictEqual(mirroredSources(url, "/srv/mirror", "herdr", "0.9.5"), [
			"/srv/mirror/herdr/0.9.5/herdr-linux-x86_64",
		]);
		deepStrictEqual(mirroredSources(url, "file:///srv/mirror", "herdr", "0.9.5"), [
			"/srv/mirror/herdr/0.9.5/herdr-linux-x86_64",
		]);
		deepStrictEqual(mirroredSources(url, "https://cache.example/herdr/", "herdr", "0.9.5"), [
			"https://cache.example/herdr/herdr/0.9.5/herdr-linux-x86_64",
		]);
		deepStrictEqual(
			mirroredSources("https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/LICENSE", "/srv/mirror", "herdr", "0.9.5"),
			["/srv/mirror/herdr/0.9.5/LICENSE"],
		);
	});

	it("installs tools whose same-named LICENSE files differ from one mirror and never reads a flat mirror", async (t) => {
		const scratch = scratchDir(t, "pancode-toolchain-mirror-");
		const fixture = (id: string, version: string, body?: string) => {
			const program = body ?? `#!/bin/sh\nprintf '${id} ${version}\\n'\n`;
			const license = `${id} license text`;
			return {
				program,
				license,
				entry: {
					id,
					version,
					summary: id,
					homepage: "https://fixture.invalid",
					license: "MIT",
					binaries: [id],
					primaryBinary: id,
					minimumVersion: version,
					versionArgs: ["--version"],
					downloads: {
						"linux-x64": {
							url: `https://fixture.invalid/${id}/releases/${id}-linux`,
							sha256: sha256Hex(program),
							archive: "raw" as const,
							binaryMembers: { [id]: "" },
							documentMembers: [],
						},
					},
					documents: [{ name: "LICENSE", url: `https://fixture.invalid/${id}/LICENSE`, sha256: sha256Hex(license) }],
				},
			};
		};
		const alpha = fixture("alpha", "1.0.0");
		const beta = fixture("beta", "2.0.0");
		const install = (entry: PinnedProgram, mirror: string, root: string, force = false) =>
			installPinnedProgram(entry, { root, platform: "linux-x64", mirror, force });

		const namespaced = join(scratch, "namespaced");
		for (const tool of [alpha, beta]) {
			const dir = join(namespaced, tool.entry.id, tool.entry.version);
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `${tool.entry.id}-linux`), tool.program);
			writeFileSync(join(dir, "LICENSE"), tool.license);
		}
		// A stale flat LICENSE from another tool must not shadow the namespaced copy.
		writeFileSync(join(namespaced, "LICENSE"), beta.license);
		for (const tool of [alpha, beta]) {
			const result = await install(tool.entry, namespaced, join(scratch, "tools-namespaced"));
			equal(result.ok, true, result.message);
			equal(readFileSync(join(result.dir, "LICENSE"), "utf8"), tool.license);
		}

		const flat = join(scratch, "flat");
		mkdirSync(flat, { recursive: true });
		writeFileSync(join(flat, "alpha-linux"), alpha.program);
		writeFileSync(join(flat, "LICENSE"), alpha.license);
		const refused = await install(alpha.entry, flat, join(scratch, "tools-flat"));
		equal(refused.ok, false);
		match(refused.message, /download failed/);
		equal(existsSync(refused.dir), false);

		// A pinnedOnly row prunes only real version directories holding its own regular receipt for that version.
		const trySymlink = (target: string, linkPath: string): boolean => {
			try {
				symlinkSync(target, linkPath);
				return true;
			} catch (error) {
				const code = (error as NodeJS.ErrnoException | null)?.code;
				if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) return false;
				throw error;
			}
		};
		const ownedRoot = join(scratch, "tools-owned");
		const toolDir = join(ownedRoot, "alpha");
		const seed = (dir: string, receipt?: string) => {
			mkdirSync(dir, { recursive: true });
			if (receipt !== undefined) writeFileSync(join(dir, "pancode-install.json"), receipt);
		};
		seed(join(toolDir, "0.8.0"), JSON.stringify({ id: "alpha", version: "0.8.0" }));
		seed(join(toolDir, "0.7.0"));
		seed(join(toolDir, "0.6.0"), "{not json");
		seed(join(toolDir, "0.5.0"), JSON.stringify({ id: "beta", version: "0.5.0" }));
		seed(join(toolDir, "0.4.0"), JSON.stringify({ id: "alpha", version: "0.3.0" }));
		mkdirSync(join(toolDir, "0.3.0", "pancode-install.json"), { recursive: true });
		const staleUnowned = join(toolDir, ".0.7.0.incomplete-1-old");
		const staleOwned = join(toolDir, ".0.8.0.replaced-1-old");
		seed(staleUnowned);
		seed(staleOwned, JSON.stringify({ id: "alpha", version: "0.8.0" }));
		const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
		utimesSync(staleUnowned, twoHoursAgo, twoHoursAgo);
		utimesSync(staleOwned, twoHoursAgo, twoHoursAgo);
		const linked = join(scratch, "linked-alpha");
		seed(linked, JSON.stringify({ id: "alpha", version: "0.2.0" }));
		const linkedDirCreated = trySymlink(linked, join(toolDir, "0.2.0"));
		const externalReceipt = join(scratch, "external-receipt.json");
		writeFileSync(externalReceipt, JSON.stringify({ id: "alpha", version: "0.1.0" }));
		mkdirSync(join(toolDir, "0.1.0"), { recursive: true });
		const linkedReceiptCreated = trySymlink(externalReceipt, join(toolDir, "0.1.0", "pancode-install.json"));
		const pinnedAlpha: PinnedProgram = { ...alpha.entry, pinnedOnly: true };
		const owned = await install(pinnedAlpha, namespaced, ownedRoot);
		equal(owned.ok, true, owned.message);
		deepStrictEqual(owned.pruned, ["0.8.0"]);
		deepStrictEqual(owned.pruneFailed, []);
		const expectedPreserved = [
			...(linkedReceiptCreated ? ["0.1.0"] : ["0.1.0"]),
			...(linkedDirCreated ? ["0.2.0"] : []),
			"0.3.0",
			"0.4.0",
			"0.5.0",
			"0.6.0",
			"0.7.0",
		];
		match(
			owned.message,
			new RegExp(
				`kept ${expectedPreserved.map((v) => v.replaceAll(".", "\\.")).join(", ")} \\(no PanCode install receipt\\)`,
			),
		);
		equal(existsSync(join(toolDir, "0.8.0")), false);
		equal(existsSync(staleOwned), false, "owned stale staging directory swept");
		equal(existsSync(staleUnowned), true, "unowned stale staging directory preserved");
		for (const version of expectedPreserved) {
			equal(existsSync(join(toolDir, version)), true, `${version} preserved`);
		}
		equal(existsSync(join(linked, "pancode-install.json")), true);

		// A verified pin records binarySha256 and skips re-download on repeat install.
		const receiptDoc = JSON.parse(readFileSync(join(toolDir, "1.0.0", "pancode-install.json"), "utf8")) as {
			binarySha256?: Record<string, string>;
		};
		equal(receiptDoc.binarySha256?.alpha, sha256Hex(Buffer.from(alpha.program)));
		const repeated = await install(pinnedAlpha, flat, ownedRoot);
		equal(repeated.ok, true, repeated.message);
		equal(repeated.skipped, true);

		// Tampering with an installed binary invalidates verification: install repairs instead of skipping.
		writeFileSync(join(toolDir, "1.0.0", "alpha"), "tampered bytes");
		const repairedTampered = await install(pinnedAlpha, namespaced, ownedRoot);
		equal(repairedTampered.ok, true, repairedTampered.message);
		equal(repairedTampered.skipped, false);
		equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program);

		// Removing execute bits invalidates verification: install repairs instead of skipping.
		if (process.platform !== "win32") {
			chmodSync(join(toolDir, "1.0.0", "alpha"), 0o644);
			const repairedNonExec = await install(pinnedAlpha, namespaced, ownedRoot);
			equal(repairedNonExec.ok, true, repairedNonExec.message);
			equal(repairedNonExec.skipped, false);
			equal((statSync(join(toolDir, "1.0.0", "alpha")).mode & 0o111) !== 0, true);
		}

		// A pin dir whose binaries are gone while its PanCode receipt remains repairs without --force (A-r2 #1).
		rmSync(join(toolDir, "1.0.0", "alpha"));
		const repairedReceiptOnly = await install(pinnedAlpha, namespaced, ownedRoot);
		equal(repairedReceiptOnly.ok, true, repairedReceiptOnly.message);
		equal(repairedReceiptOnly.skipped, false);
		equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program);

		// A non-runnable replacement fails verification BEFORE touching the live install or pruning older versions
		// (same-pin --force keeps the working copy intact and leaves no quarantine dirs behind).
		if (process.platform !== "win32") {
			const brokenAlpha = fixture("alpha", "1.0.0", "#!/bin/sh\nexit 1\n");
			const brokenMirror = join(scratch, "broken-mirror");
			mkdirSync(join(brokenMirror, "alpha", "1.0.0"), { recursive: true });
			writeFileSync(join(brokenMirror, "alpha", "1.0.0", "alpha-linux"), brokenAlpha.program);
			writeFileSync(join(brokenMirror, "alpha", "1.0.0", "LICENSE"), brokenAlpha.license);
			seed(join(toolDir, "0.8.5"), JSON.stringify({ id: "alpha", version: "0.8.5" }));
			const failedForce = await install({ ...brokenAlpha.entry, pinnedOnly: true }, brokenMirror, ownedRoot, true);
			equal(failedForce.ok, false);
			match(failedForce.message, /failed executable verification/);
			equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program, "working pin preserved");
			equal(existsSync(join(toolDir, "0.8.5")), true, "older version not pruned when replacement failed");
			equal(
				readdirSync(toolDir).some((name) => name.startsWith(".pancode-quarantine-")),
				false,
				"no quarantine dir left behind",
			);

			// Post-swap rollback: a replacement that passes staged verification (1st run) and fails post-swap
			// verification (2nd run) restores the retired working copy cleanly and preserves older versions.
			const markerFile = join(scratch, "post-swap-once.marker");
			const flakyAlpha = fixture(
				"alpha",
				"1.0.0",
				`#!/bin/sh\nif [ -f "${markerFile}" ]; then exit 1; fi\n: > "${markerFile}"\nprintf 'alpha 1.0.0\\n'\n`,
			);
			const flakyMirror = join(scratch, "flaky-mirror");
			mkdirSync(join(flakyMirror, "alpha", "1.0.0"), { recursive: true });
			writeFileSync(join(flakyMirror, "alpha", "1.0.0", "alpha-linux"), flakyAlpha.program);
			writeFileSync(join(flakyMirror, "alpha", "1.0.0", "LICENSE"), flakyAlpha.license);
			const failedPostSwap = await install({ ...flakyAlpha.entry, pinnedOnly: true }, flakyMirror, ownedRoot, true);
			equal(failedPostSwap.ok, false);
			match(failedPostSwap.message, /post-install verification/);
			equal(readFileSync(join(toolDir, "1.0.0", "alpha"), "utf8"), alpha.program, "working pin restored after swap");
			equal(existsSync(join(toolDir, "0.8.5")), true, "older version preserved after rollback");
			equal(
				readdirSync(toolDir).some((name) => name.startsWith(".pancode-quarantine-")),
				false,
				"no quarantine dir left behind after rollback",
			);
			rmSync(join(toolDir, "0.8.5"), { recursive: true, force: true });
		}

		// A symlink at the programs root or at <data>/tools is refused without touching its target.
		const outsideTarget = join(scratch, "outside-tools");
		seed(join(outsideTarget, "alpha", "0.8.0"), JSON.stringify({ id: "alpha", version: "0.8.0" }));
		const symlinkRoot = join(scratch, "symlink-tools");
		if (trySymlink(outsideTarget, symlinkRoot)) {
			const refusedRoot = await install(pinnedAlpha, namespaced, symlinkRoot);
			equal(refusedRoot.ok, false);
			equal(refusedRoot.failureKind, "disk");
			match(refusedRoot.message, /untrusted root/);
			equal(existsSync(join(outsideTarget, "alpha", "0.8.0")), true, "outside target untouched");
			// Same refusal when <data>/tools itself is a symlink and install uses the default programsRoot().
			const fakeData = join(scratch, "data-symlink-tools");
			mkdirSync(fakeData, { recursive: true });
			symlinkSync(outsideTarget, join(fakeData, "tools"));
			const prevData = process.env.PANCODE_DATA_DIR;
			process.env.PANCODE_DATA_DIR = fakeData;
			resetXdgCache();
			try {
				const refusedDefault = await installPinnedProgram(pinnedAlpha, {
					mirror: namespaced,
					platform: "linux-x64",
				});
				equal(refusedDefault.ok, false);
				equal(refusedDefault.failureKind, "disk");
				match(refusedDefault.message, /untrusted root/);
				equal(existsSync(join(outsideTarget, "alpha", "0.8.0")), true, "default root outside target untouched");
			} finally {
				if (prevData === undefined) delete process.env.PANCODE_DATA_DIR;
				else process.env.PANCODE_DATA_DIR = prevData;
				resetXdgCache();
			}
		}

		// Explicit `programs remove` deletes only PanCode-owned version dirs and preserves unowned entries.
		const explicitRoot = join(scratch, "tools-explicit-remove");
		seed(join(explicitRoot, "yazi", "26.8.15"), JSON.stringify({ id: "yazi", version: "26.8.15" }));
		seed(join(explicitRoot, "yazi", "custom"));
		const explicitRemoved = removeProgram("yazi", { root: explicitRoot });
		equal(explicitRemoved.ok, true, explicitRemoved.message);
		deepStrictEqual(explicitRemoved.removed, ["26.8.15"]);
		deepStrictEqual(explicitRemoved.preserved, ["custom"]);
		equal(existsSync(join(explicitRoot, "yazi", "26.8.15")), false);
		equal(existsSync(join(explicitRoot, "yazi", "custom")), true);

		// Binary presence alone without a valid pin receipt never short-circuits and never prunes older versions.
		const unverifiedRoot = join(scratch, "tools-unverified");
		const unverifiedDir = join(unverifiedRoot, "alpha");
		seed(join(unverifiedDir, "0.9.0"), JSON.stringify({ id: "alpha", version: "0.9.0" }));
		mkdirSync(join(unverifiedDir, "1.0.0"), { recursive: true });
		writeFileSync(join(unverifiedDir, "1.0.0", "alpha"), "stale binary without receipt");
		const blocked = await install(pinnedAlpha, namespaced, unverifiedRoot);
		equal(blocked.ok, false);
		equal(blocked.failureKind, "disk");
		match(blocked.message, /without a valid PanCode install receipt/);
		equal(existsSync(join(unverifiedDir, "0.9.0")), true, "older version kept while pin is unverified");

		// A PanCode-owned pin dir with a stale sha256 does not short-circuit: it repairs and then prunes.
		writeFileSync(
			join(unverifiedDir, "1.0.0", "pancode-install.json"),
			JSON.stringify({ id: "alpha", version: "1.0.0", platform: "linux-x64", sha256: "0".repeat(64) }),
		);
		const repaired = await install(pinnedAlpha, namespaced, unverifiedRoot);
		equal(repaired.ok, true, repaired.message);
		equal(repaired.skipped, false);
		deepStrictEqual(repaired.pruned, ["0.9.0"]);
		equal(existsSync(join(unverifiedDir, "0.9.0")), false);
		equal(readFileSync(join(unverifiedDir, "1.0.0", "alpha"), "utf8"), alpha.program);

		// Cleanup failures are reported in structured pruneFailed and message without failing the install.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const failRoot = join(scratch, "tools-prune-fail");
			const lockedOld = join(failRoot, "alpha", "0.8.0");
			seed(lockedOld, JSON.stringify({ id: "alpha", version: "0.8.0" }));
			chmodSync(lockedOld, 0o555);
			t.after(() => {
				try {
					chmodSync(lockedOld, 0o755);
				} catch {
					// Already removed or cleaned up.
				}
			});
			const withPruneErr = await install(pinnedAlpha, namespaced, failRoot);
			chmodSync(lockedOld, 0o755);
			equal(withPruneErr.ok, true, withPruneErr.message);
			deepStrictEqual(withPruneErr.pruned, []);
			equal(withPruneErr.pruneFailed.length, 1);
			equal(withPruneErr.pruneFailed[0]?.version, "0.8.0");
			ok((withPruneErr.pruneFailed[0]?.error.length ?? 0) > 0);
			match(withPruneErr.message, /could not prune 0\.8\.0/);

			// An unreadable tool directory listing fails visibly instead of looking empty.
			const unreadableRoot = join(scratch, "tools-unreadable");
			const unreadableTool = join(unreadableRoot, "alpha");
			seed(join(unreadableTool, "0.8.0"), JSON.stringify({ id: "alpha", version: "0.8.0" }));
			chmodSync(unreadableTool, 0o000);
			t.after(() => {
				try {
					chmodSync(unreadableTool, 0o755);
				} catch {
					// Already restored or cleaned up.
				}
			});
			const unreadableOutcome = removeVersions("alpha", "1.0.0", { root: unreadableRoot });
			chmodSync(unreadableTool, 0o755);
			equal(unreadableOutcome.ok, false);
			equal(unreadableOutcome.failed.length, 1);
			match(unreadableOutcome.failed[0]?.error ?? "", /could not read directory/);
		}
	});

	it("panes install provisions the files pane separately even when the pane host is already installed", {
		skip: process.platform === "win32",
	}, async (t) => {
		const platform = currentProgramPlatform();
		const herdrPin = findPinnedProgram("herdr");
		const yaziPin = findPinnedProgram("yazi");
		ok(platform);
		ok(herdrPin);
		ok(yaziPin);
		const herdrDownload = herdrPin.downloads[platform];
		const yaziDownload = yaziPin.downloads[platform];
		ok(herdrDownload);
		ok(yaziDownload);

		const scratch = scratchDir(t, "pancode-panes-install-");
		const dataDir = join(scratch, "data");
		const emptyMirror = join(scratch, "no-network");
		mkdirSync(emptyMirror, { recursive: true });
		const cliEnv: NodeJS.ProcessEnv = {
			...process.env,
			...scratchPancodeEnvVars(scratch),
			PANCODE_PROGRAMS_DIR: join(dataDir, "tools"),
			PANCODE_PROGRAMS_MIRROR: emptyMirror,
		};

		const runJson = async (envOverride: NodeJS.ProcessEnv = {}) => {
			const res = await runSourceCli(["panes", "install", "--json"], {
				env: { ...cliEnv, ...envOverride },
				cwd: scratch,
			});
			return { code: res.code, doc: JSON.parse(res.stdout) as Record<string, unknown> };
		};

		// When neither host nor files pane is installed, exit code reflects host failure (1) and both fields emit.
		const bothMissing = await runJson();
		equal(bothMissing.code, 1);
		equal(bothMissing.doc.ok, false);
		equal((bothMissing.doc.filesPane as Record<string, unknown>).ok, false);

		// A malformed file: mirror never crashes the command or drops either receipt.
		const malformedMirror = await runJson({ PANCODE_PROGRAMS_MIRROR: "file://invalid-host-name/bad" });
		equal(malformedMirror.code, 1);
		equal(malformedMirror.doc.ok, false);
		equal((malformedMirror.doc.filesPane as Record<string, unknown>).ok, false);

		// Pre-seed a verified runnable pane host install; files pane is missing and mirror is empty.
		// Explicit `panes install` exits non-zero when either component fails while reporting both outcomes.
		const herdrDir = join(dataDir, "tools", "herdr", herdrPin.version);
		const herdrBytes = `#!/bin/sh\nprintf 'herdr ${herdrPin.version}\\n'\n`;
		mkdirSync(herdrDir, { recursive: true });
		writeFileSync(join(herdrDir, "herdr"), herdrBytes);
		chmodSync(join(herdrDir, "herdr"), 0o755);
		writeFileSync(
			join(herdrDir, "pancode-install.json"),
			JSON.stringify({
				id: "herdr",
				version: herdrPin.version,
				platform,
				sha256: herdrDownload.sha256,
				binarySha256: { herdr: sha256Hex(herdrBytes) },
			}),
		);

		const hostReadyFilesMissing = await runJson();
		equal(hostReadyFilesMissing.code, 1);
		equal(hostReadyFilesMissing.doc.ok, true);
		equal(hostReadyFilesMissing.doc.skipped, true);
		deepStrictEqual(hostReadyFilesMissing.doc.pruneFailed, []);
		const filesMissing = hostReadyFilesMissing.doc.filesPane as Record<string, unknown>;
		equal(filesMissing.ok, false);
		equal(filesMissing.failureKind, "offline");
		match(String(filesMissing.message), /files pane could not be installed/);
		equal(/herdr|yazi|panterm|\brio\b/iu.test(String(hostReadyFilesMissing.doc.message)), false);
		equal(/herdr|yazi|panterm|\brio\b/iu.test(String(filesMissing.message)), false);

		// Seed verified runnable files pane + one owned superseded version + one unowned dir; confirm prune + preserve.
		const yaziDir = join(dataDir, "tools", "yazi", yaziPin.version);
		const yaziBytes = `#!/bin/sh\nprintf 'Yazi ${yaziPin.version}\\n'\n`;
		const yaBytes = `#!/bin/sh\nprintf 'Ya ${yaziPin.version}\\n'\n`;
		mkdirSync(yaziDir, { recursive: true });
		writeFileSync(join(yaziDir, "yazi"), yaziBytes);
		writeFileSync(join(yaziDir, "ya"), yaBytes);
		chmodSync(join(yaziDir, "yazi"), 0o755);
		chmodSync(join(yaziDir, "ya"), 0o755);
		writeFileSync(
			join(yaziDir, "pancode-install.json"),
			JSON.stringify({
				id: "yazi",
				version: yaziPin.version,
				platform,
				sha256: yaziDownload.sha256,
				binarySha256: {
					yazi: sha256Hex(yaziBytes),
					ya: sha256Hex(yaBytes),
				},
			}),
		);
		const oldOwned = join(dataDir, "tools", "yazi", "26.8.15");
		mkdirSync(oldOwned, { recursive: true });
		writeFileSync(join(oldOwned, "pancode-install.json"), JSON.stringify({ id: "yazi", version: "26.8.15" }));
		const unowned = join(dataDir, "tools", "yazi", "custom");
		mkdirSync(unowned, { recursive: true });

		const bothReady = await runJson();
		equal(bothReady.code, 0);
		equal(bothReady.doc.ok, true);
		const filesReady = bothReady.doc.filesPane as Record<string, unknown>;
		equal(filesReady.ok, true);
		equal(filesReady.skipped, true);
		deepStrictEqual(filesReady.pruned, ["26.8.15"]);
		deepStrictEqual(filesReady.pruneFailed, []);
		equal(existsSync(oldOwned), false);
		equal(existsSync(unowned), true);

		// Cleanup failure surfaces in filesPane.pruneFailed and message while filesPane.ok stays true.
		if (process.getuid?.() !== 0) {
			const lockedOld = join(dataDir, "tools", "yazi", "26.8.14");
			mkdirSync(lockedOld, { recursive: true });
			writeFileSync(join(lockedOld, "pancode-install.json"), JSON.stringify({ id: "yazi", version: "26.8.14" }));
			chmodSync(lockedOld, 0o555);
			t.after(() => {
				try {
					chmodSync(lockedOld, 0o755);
				} catch {
					// Already cleaned up.
				}
			});
			const withPruneErr = await runJson();
			chmodSync(lockedOld, 0o755);
			equal(withPruneErr.code, 0);
			const filesErr = withPruneErr.doc.filesPane as Record<string, unknown>;
			equal(filesErr.ok, true);
			deepStrictEqual(filesErr.pruneFailed, ["26.8.14"]);
			match(String(filesErr.message), /could not remove older files pane version 26\.8\.14/);
		}
	});

	it("pancodeArgv inserts --resume before -- and resolves relative path flags against launchCwd", () => {
		const launchCwd = "/tmp/original-launch";
		deepStrictEqual(
			pancodeArgv(
				{ resume: { kind: "id", id: "sess-123" } },
				["--session-file", "./lane.json", "--skill", "skills/demo", "--", "--resume", "ignored"],
				launchCwd,
				"/usr/bin/node",
				null,
			),
			[
				"/usr/bin/node",
				"--session-file",
				resolve(launchCwd, "./lane.json"),
				"--skill",
				resolve(launchCwd, "skills/demo"),
				"--resume",
				"sess-123",
				"--",
				"--resume",
				"ignored",
			],
		);
		// Existing --resume before -- is preserved without duplicating.
		deepStrictEqual(
			pancodeArgv(
				{ resume: { kind: "id", id: "sess-123" } },
				["--resume", "sess-existing", "--"],
				launchCwd,
				"/usr/bin/node",
				null,
			),
			["/usr/bin/node", "--resume", "sess-existing", "--"],
		);
		// Handover env cleanup: shell shim unsets PANCODE_APPROVED_WORKSPACE & PANCODE_LAUNCHER_WINDOW;
		// pancodePaneEnv strips those one-shot keys while preserving terminal handover vars for peer panes.
		const shim = renderPosixShellShim("linux");
		ok(shim.includes(APPROVED_WORKSPACE_ENV));
		ok(shim.includes(LAUNCHER_WINDOW_ENV));
		const forwarded = pancodePaneEnv(
			{
				[APPROVED_WORKSPACE_ENV]: "11111111-1111-1111-1111-111111111111",
				[LAUNCHER_WINDOW_ENV]: "1",
				PANCODE_TERMINAL_SIZE: "100x30",
				PANCODE_TERMINAL_BACKGROUND: "0e1113",
				PANCODE_HOME: "/tmp/h",
			},
			[],
		);
		equal(forwarded[APPROVED_WORKSPACE_ENV], undefined);
		equal(forwarded[LAUNCHER_WINDOW_ENV], undefined);
		equal(forwarded.PANCODE_TERMINAL_SIZE, "100x30");
		equal(forwarded.PANCODE_TERMINAL_BACKGROUND, "0e1113");
		equal(forwarded.PANCODE_HOME, "/tmp/h");
	});

	it("launchWorkspace with reattach=false skips a live detached PanCode pane instead of reattaching to it", async (t) => {
		const scratch = scratchDir(t, "pancode-mux-no-reattach-");
		const sockDir = makeShortSocketDir("m-", Buffer.byteLength("/s0.sock"));
		t.after(() => rmSync(sockDir, { recursive: true, force: true }));
		const socket0 = join(sockDir, "s0.sock");
		const socket1 = join(sockDir, "s1.sock");
		const detachedPane = fakePane(scratch, "w0", { pancode_workspace: "11111111-1111-1111-1111-111111111111" });
		const host0 = attachedHost(t, scratchDir(t, "pancode-mux-nr0-"), socket0, (request, reply) => {
			if (request.method === "ping") return reply(ping);
			if (request.method === "workspace.list") return reply({ workspaces: [{ workspace_id: "w0" }] });
			if (request.method === "pane.list") return reply({ panes: [detachedPane] });
			return reply({});
		});
		await host0.listen();

		// 1. When every slot holds a detached PanCode pane, reattach=false never focuses it and falls back cleanly.
		const fallbackResult = await host0.launch({
			...hostOptions(scratch, socket0, join(scratch, "never-run")),
			reattach: false,
			pancodeArgv: [process.execPath, "pancode.js", "--resume", "session-b"],
		});
		equal(fallbackResult.status, "fallback");
		equal(host0.methods.includes("workspace.focus"), false, "must never reattach to a different detached session");
		equal(host0.methods.includes("pane.report_metadata"), false, "must not re-tag the detached workspace");

		// 2. When slot 0 holds a detached PanCode pane and slot 1 is free, reattach=false skips slot 0 and launches in slot 1.
		let slot1Created = false;
		let slot1EnvArgv: string[] = [];
		const slot1Pane = fakePane(scratch, "w1", {});
		const host1 = attachedHost(t, scratchDir(t, "pancode-mux-nr1-"), socket1, (request, reply) => {
			if (request.method === "ping") return reply(ping);
			if (request.method === "workspace.list") {
				return reply({ workspaces: slot1Created ? [{ workspace_id: "w1" }] : [] });
			}
			if (request.method === "pane.list") return reply({ panes: slot1Created ? [slot1Pane] : [] });
			if (request.method === "workspace.create") {
				slot1Created = true;
				const params = request.params as Record<string, unknown>;
				const env = (params.env ?? {}) as Record<string, string>;
				slot1EnvArgv = JSON.parse(env.TEST_ARGV ?? "[]") as string[];
				return reply({ workspace: { workspace_id: "w1" }, root_pane: slot1Pane });
			}
			if (request.method === "pane.report_metadata") {
				slot1Pane.tokens = { ...slot1Pane.tokens, ...(request.params.tokens as Record<string, string>) };
				return reply({});
			}
			if (request.method === "server.stop") {
				slot1Created = false;
				return reply({});
			}
			return reply({});
		});
		await host1.listen();
		const slot0Session = workspaceSessionFor(scratch, 0).session;
		const exitZeroBin = join(scratch, "exit-zero");
		writeNodeProgram(exitZeroBin, "process.exit(0);\n");
		const base1 = hostOptions(scratch, socket1, exitZeroBin);
		const basePlatform = base1.platform;
		ok(basePlatform);
		const multiSlotResult = await host1.launch({
			...base1,
			reattach: false,
			pancodeArgv: [process.execPath, "pancode.js", "--resume", "session-b"],
			platform: {
				...basePlatform,
				hostLayout(input) {
					const socketPath = input.session === slot0Session ? socket0 : socket1;
					const layout = basePlatform.hostLayout(input);
					return { ...layout, socketPath, hostEnv: { ...layout.hostEnv, HERDR_SOCKET_PATH: socketPath } };
				},
				paneLaunch(argv) {
					return { env: { TEST_ARGV: JSON.stringify(argv) }, line: null };
				},
			},
		});
		equal(multiSlotResult.status, "closed", JSON.stringify(multiSlotResult));
		equal(host0.methods.includes("workspace.focus"), false, "slot 0 detached session must remain untouched");
		equal(host1.methods.includes("workspace.create"), true, "slot 1 must create a fresh workspace");
		deepStrictEqual(slot1EnvArgv, [process.execPath, "pancode.js", "--resume", "session-b"]);
	});
});

describe("handoff placement, repeat tabs, column floor and peer targeting (I-15)", () => {
	function createFakeMuxHarness(initialAnchorWidth: number, cwd: string) {
		let nextTab = 2;
		let nextPane = 2;
		const anchorPane: MuxPane = {
			paneId: "w1:p1",
			tabId: "w1:t1",
			workspaceId: "w1",
			focused: true,
			agentState: "unknown",
			revision: 1,
			label: "pancode",
			title: "pancode",
			cwd,
			agent: null,
			tokens: {},
		};
		const tabs: MuxTab[] = [
			{ tabId: "w1:t1", workspaceId: "w1", number: 1, label: "main", focused: true, paneCount: 1, agentState: "unknown" },
		];
		const panes: MuxPane[] = [anchorPane];
		const tabWidths = new Map<string, number>([["w1:t1", initialAnchorWidth]]);
		const tabCreates: Array<{ workspaceId?: string; label?: string; cwd?: string }> = [];
		const splits: Array<{ direction: "right" | "down"; targetPaneId?: string; ratio?: number }> = [];
		const serverInfo = { version: "0.9.5", protocol: 22 };
		const emptyFactSum = {
			measured: 0,
			estimated: 0,
			unknownCount: 0,
			absentCount: 0,
			coverage: { measured: 0, estimated: 0, unknown: 0 },
		};

		const paneFor = (paneId?: string): MuxPane => {
			const found = paneId ? panes.find((entry) => entry.paneId === paneId) : panes[0];
			if (!found) throw new Error(`missing pane ${paneId ?? "default"}`);
			return found;
		};

		const client: MuxClient = {
			socketPath: `/run/user/1/pancode/${SESSION}.sock`,
			connected: () => true,
			server: () => serverInfo,
			cachedSnapshot: () => null,
			async ping() {
				return serverInfo;
			},
			async snapshot() {
				return {
					server: serverInfo,
					focusedPaneId: "w1:p1",
					focusedTabId: "w1:t1",
					focusedWorkspaceId: "w1",
					tabs: tabs.map((tab) => ({ ...tab })),
					panes: panes.map((pane) => ({ ...pane })),
				};
			},
			async paneCurrent() {
				return anchorPane;
			},
			async paneList() {
				return panes.map((pane) => ({ ...pane }));
			},
			async paneSplit(request) {
				splits.push({
					direction: request.direction,
					...(request.targetPaneId !== undefined ? { targetPaneId: request.targetPaneId } : {}),
					...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
				});
				const target = paneFor(request.targetPaneId);
				const paneId = `w1:p${nextPane++}`;
				const created: MuxPane = {
					paneId,
					tabId: target.tabId,
					workspaceId: target.workspaceId,
					focused: false,
					agentState: "unknown",
					revision: 1,
					label: null,
					title: null,
					cwd: request.cwd ?? cwd,
					agent: null,
					tokens: {},
				};
				panes.push(created);
				const tab = tabs.find((entry) => entry.tabId === target.tabId);
				if (tab) tab.paneCount += 1;
				return created;
			},
			async paneRename(paneId, label) {
				const found = panes.find((entry) => entry.paneId === paneId);
				if (found) found.label = label;
			},
			async paneClose(paneId) {
				const index = panes.findIndex((entry) => entry.paneId === paneId);
				if (index >= 0) panes.splice(index, 1);
			},
			async paneMove() {
				throw new Error("unexpected paneMove");
			},
			async tabCreate(request) {
				tabCreates.push({
					...(request.workspaceId !== undefined ? { workspaceId: request.workspaceId } : {}),
					...(request.label !== undefined ? { label: request.label } : {}),
					...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
				});
				const tabNumber = nextTab++;
				const tabId = `w1:t${tabNumber}`;
				const paneId = `w1:p${nextPane++}`;
				const workspaceId = request.workspaceId ?? "w1";
				const tab: MuxTab = {
					tabId,
					workspaceId,
					number: tabNumber,
					label: request.label ?? "",
					focused: false,
					paneCount: 1,
					agentState: "unknown",
				};
				const rootPane: MuxPane = {
					paneId,
					tabId,
					workspaceId,
					focused: false,
					agentState: "unknown",
					revision: 1,
					label: null,
					title: null,
					cwd: request.cwd ?? cwd,
					agent: null,
					tokens: {},
				};
				tabs.push(tab);
				panes.push(rootPane);
				tabWidths.set(tabId, initialAnchorWidth);
				return { tab, rootPane };
			},
			async tabList() {
				return tabs.map((tab) => ({ ...tab }));
			},
			async tabFocus() {},
			async paneSwap() {
				return { changed: false, reason: null };
			},
			async paneLayout(paneId) {
				const target = paneFor(paneId);
				const tabPanes = panes.filter((entry) => entry.tabId === target.tabId);
				const width = tabWidths.get(target.tabId) ?? initialAnchorWidth;
				const paneWidth = Math.floor(width / Math.max(1, tabPanes.length));
				return {
					workspaceId: target.workspaceId,
					tabId: target.tabId,
					zoomed: false,
					focusedPaneId: tabPanes.find((entry) => entry.focused)?.paneId ?? null,
					area: { x: 0, y: 0, width, height: 30 },
					panes: tabPanes.map((entry, index) => ({
						paneId: entry.paneId,
						focused: entry.focused,
						rect: { x: index * paneWidth, y: 0, width: paneWidth, height: 30 },
					})),
					splits: [],
				};
			},
			async paneFocus() {},
			async paneZoom() {
				return { changed: false, focusChanged: false };
			},
			async layoutExport() {
				return {
					workspaceId: "w1",
					tabId: "w1:t1",
					zoomed: false,
					focusedPaneId: "w1:p1",
					root: { type: "pane", paneId: "w1:p1", label: "pancode" },
				};
			},
			async layoutSetSplitRatio() {
				return {
					workspaceId: "w1",
					tabId: "w1:t1",
					zoomed: false,
					focusedPaneId: "w1:p1",
					root: { type: "pane", paneId: "w1:p1", label: "pancode" },
				};
			},
			async paneResize() {
				return { changed: false };
			},
			async paneSendText() {},
			async paneSendKeys() {},
			async agentPrompt() {},
			async paneRead(request) {
				return { paneId: request.paneId, text: `pane:${request.paneId}`, truncated: false };
			},
			async paneWaitForOutput() {
				throw new Error("unexpected paneWaitForOutput");
			},
			async workspaceList() {
				return [{ workspaceId: "w1", label: "main", focused: true, paneCount: panes.length, agentState: "unknown" }];
			},
			async workspaceCreate() {
				throw new Error("unexpected workspaceCreate");
			},
			async workspaceFocus() {},
			async tabRename() {},
			async workspaceClose() {},
			async serverStop() {},
			async serverReloadConfig() {},
			async paneReportAgent() {},
			async paneReportAgentSession() {},
			async paneReleaseAgent() {},
			async paneReportMetadata() {},
			async subscribe() {
				return { close() {} };
			},
			async close() {},
		};

		const runtime = createMuxRuntime({
			detection: {
				reason: "connected to test pane host",
				socketPath: client.socketPath,
				self: { paneId: "w1:p1", tabId: "w1:t1", workspaceId: "w1" },
				server: serverInfo,
			},
			client,
		});
		const panesOps = createPanesRuntime({
			mux: runtime.contract,
			getSettings: () => DEFAULT_SETTINGS,
			getDispatchSnapshot: () => ({
				generatedAt: "2026-12-07T00:00:00.000Z",
				running: [],
				retrying: [],
				totals: { tokens: emptyFactSum, cost: { usd: emptyFactSum, free: true }, runtimeSeconds: 0 },
			}),
			getCwd: () => cwd,
			resolveBinaryPath: (binary) => `/usr/bin/${binary}`,
		});
		const panesTool = createPanesTool({ panes: panesOps });
		return { runtime, panesOps, panesTool, tabs, panes, tabWidths, tabCreates, splits };
	}

	it("opens a new same-window tab when beside hits the 60-col floor, disambiguates repeat opens without splitting, omits share on unsplit tabs, preserves trailing-space cwd, and enforces the floor on named-tab splits", async (t) => {
		const scratch = scratchDir(t, "pancode-handoff-tabs-");
		const projectsDir = join(scratch, "projects");
		const spacedDir = join(scratch, "folder ");
		mkdirSync(projectsDir, { recursive: true });
		mkdirSync(spacedDir, { recursive: true });

		const h = createFakeMuxHarness(108, scratch);
		await h.runtime.start();
		t.after(async () => {
			await h.runtime.stop();
		});

		// Narrow anchor (108 cols -> 54 < 60): default beside handoff refuses cleanly.
		const narrowRefused = await h.panesOps.handoff({ peer: "pancode", cwd: projectsDir });
		equal(narrowRefused.status, "refused");
		if (narrowRefused.status === "refused") match(narrowRefused.reason, /at least 60/u);
		equal(h.splits.length, 0);
		equal(h.tabCreates.length, 0);

		// New same-window tab succeeds on the same narrow window and omits share on the unsplit tab.
		const firstTool = await h.panesTool.run(
			{ action: "handoff", peer: "pancode", where: "tab", cwd: projectsDir, share: 0.4 },
			{},
		);
		equal(firstTool.kind, "ok");
		if (firstTool.kind === "ok") {
			match(firstTool.output, /in tab 'projects'/u);
			equal(firstTool.output.includes("% width"), false);
			const details = firstTool.details as Record<string, unknown>;
			equal(details.tab, "projects");
			equal(details.share, undefined);
		}
		equal(h.tabCreates.length, 1);
		equal(h.tabCreates[0]?.workspaceId, "w1");
		equal(h.tabCreates[0]?.label, "projects");
		equal(h.splits.length, 0);

		// Repeat request with the SAME explicit tab name opens a new tab instead of splitting the existing one.
		const repeatNamed = await h.panesOps.handoff({ peer: "pancode", where: "tab", tab: "projects", cwd: projectsDir });
		equal(repeatNamed.status, "opened");
		if (repeatNamed.status === "opened") equal(repeatNamed.tab, "projects-2");
		equal(h.tabCreates.length, 2);
		equal(h.splits.length, 0);

		// Repeat request omitting tab also opens a new tab without splitting.
		const repeatAuto = await h.panesOps.handoff({ peer: "pancode", where: "tab", cwd: projectsDir });
		equal(repeatAuto.status, "opened");
		if (repeatAuto.status === "opened") equal(repeatAuto.tab, "projects-3");
		equal(h.tabCreates.length, 3);
		equal(h.splits.length, 0);

		// Trailing spaces in cwd are preserved (only leading ~ is expanded).
		const spaced = await h.panesOps.handoff({ peer: "pancode", where: "tab", cwd: spacedDir });
		equal(spaced.status, "opened");
		if (spaced.status === "opened") equal(spaced.cwd?.endsWith("folder "), true);

		// Long folder name sliced at 48 chars across trailing spaces returns the validated, trimmed tab spelling.
		const paddedStem = "a".repeat(45);
		const paddedDir = join(scratch, `${paddedStem}   tail`);
		mkdirSync(paddedDir, { recursive: true });
		const padded = await h.panesOps.handoff({ peer: "pancode", where: "tab", cwd: paddedDir });
		equal(padded.status, "opened");
		if (padded.status === "opened") equal(padded.tab, paddedStem);

		// Background handoff opens parked on the narrow anchor without splitting, and refuses combining with tab.
		const bgRefused = await h.panesOps.handoff({
			peer: "pancode",
			where: "background",
			tab: "projects",
			cwd: projectsDir,
		});
		equal(bgRefused.status, "refused");
		const splitsBeforeBg = h.splits.length;
		const bgTool = await h.panesTool.run(
			{ action: "handoff", peer: "pancode", where: "background", cwd: projectsDir },
			{},
		);
		equal(bgTool.kind, "ok");
		if (bgTool.kind === "ok") {
			match(bgTool.output, /\(parked\)/u);
			const details = bgTool.details as Record<string, unknown>;
			equal(details.where, "background");
			equal(details.tab, undefined);
		}
		equal(h.splits.length, splitsBeforeBg);
		ok(h.tabs.some((tab) => tab.label === "pancode parked"));

		// expandHomeDir keeps ~// under home and restricts backslash separator to win32.
		equal(expandHomeDir("~", "linux"), homedir());
		equal(expandHomeDir("~//work", "linux"), resolve(homedir(), "work"));
		equal(expandHomeDir("~///", "linux"), homedir());
		equal(expandHomeDir("~\\work", "linux"), "~\\work");
		equal(expandHomeDir("~\\work", "win32"), resolve(homedir(), "work"));
		equal(expandHomeDir("~\\\\work", "win32"), resolve(homedir(), "work"));
		equal(expandHomeDir("folder ", "linux"), "folder ");

		// Explicit beside split into a narrow named tab (108 cols) enforces the 60-col floor.
		const narrowTabSplit = await h.panesOps.handoff({
			peer: "pancode",
			where: "beside",
			tab: "projects",
			cwd: projectsDir,
		});
		equal(narrowTabSplit.status, "refused");
		if (narrowTabSplit.status === "refused") match(narrowTabSplit.reason, /at least 60/u);
		equal(h.splits.length, 0);

		// `open` reusing a narrow existing tab with where="tab" also enforces the 60-col floor.
		const narrowOpenTabSplit = await h.panesOps.open({
			view: "shell",
			where: "tab",
			tab: "projects",
			name: "extra-shell",
		});
		equal(narrowOpenTabSplit.status, "refused");
		if (narrowOpenTabSplit.status === "refused") match(narrowOpenTabSplit.reason, /at least 60/u);
		equal(h.splits.length, 0);

		// Once that tab is wide enough (140 cols), an explicit beside split into it succeeds.
		const projectsTab = h.tabs.find((tab) => tab.label === "projects");
		ok(projectsTab);
		h.tabWidths.set(projectsTab.tabId, 140);
		const wideTabSplit = await h.panesOps.handoff({
			peer: "pancode",
			where: "beside",
			tab: "projects",
			cwd: projectsDir,
		});
		equal(wideTabSplit.status, "opened");
		equal(h.splits.length, 1);
	});

	it("keeps exact display-name precedence over canonical label and newest-wins within each tier", async (t) => {
		const scratch = scratchDir(t, "pancode-handoff-newest-");
		const projectsDir = join(scratch, "projects");
		mkdirSync(projectsDir, { recursive: true });
		const h = createFakeMuxHarness(380, scratch);
		await h.runtime.start();
		t.after(async () => {
			await h.runtime.stop();
		});

		const first = await h.panesOps.handoff({ peer: "claude-code", cwd: scratch });
		const second = await h.panesOps.handoff({ peer: "claude-code", cwd: scratch });
		const named = await h.panesOps.handoff({ peer: "claude-code", name: "reviewer", cwd: scratch });
		const tabbed = await h.panesOps.handoff({ peer: "claude-code", where: "tab", cwd: projectsDir });
		ok(
			first.status === "opened" && second.status === "opened" && named.status === "opened" && tabbed.status === "opened",
		);
		notEqual(first.paneId, second.paneId);
		equal(first.name, "claude-code handoff");
		equal(second.name, "claude-code handoff");

		// Exact display name beats newer panes that only share the canonical label; newest wins among exact matches.
		const readCanonical = await h.panesOps.read("claude-code handoff");
		equal(readCanonical.status, "read");
		if (readCanonical.status === "read") {
			equal(readCanonical.paneId, second.paneId);
			equal(readCanonical.text, `pane:${second.paneId}`);
		}
		const readNamed = await h.panesOps.read("reviewer");
		equal(readNamed.status, "read");
		if (readNamed.status === "read") equal(readNamed.paneId, named.paneId);
		const readTabbed = await h.panesOps.read("claude-code (projects)");
		equal(readTabbed.status, "read");
		if (readTabbed.status === "read") equal(readTabbed.paneId, tabbed.paneId);

		// When no peer has the canonical label as its display name, canonical label matches newest-first.
		const hNamed = createFakeMuxHarness(260, scratch);
		await hNamed.runtime.start();
		t.after(async () => {
			await hNamed.runtime.stop();
		});
		const alpha = await hNamed.panesOps.handoff({ peer: "claude-code", name: "alpha", cwd: scratch });
		const beta = await hNamed.panesOps.handoff({ peer: "claude-code", name: "beta", cwd: scratch });
		ok(alpha.status === "opened" && beta.status === "opened");
		const fallbackLatest = await hNamed.panesOps.read("claude-code handoff");
		equal(fallbackLatest.status, "read");
		if (fallbackLatest.status === "read") equal(fallbackLatest.paneId, beta.paneId);
	});
});

// u90: a long command runs in a command pane the operator watches while the model waits for its exit.
describe("panes tool wait on a command pane's exit", () => {
	const build = {
		ref: { paneId: "w1:p9", tabId: "w1:t1", workspaceId: "w1" },
		label: "build",
		name: "build",
		kind: "command",
	};
	function exitWait(exitCode: number) {
		let gone: ((record: typeof build) => void) | undefined;
		let moved: ((move: { previousPaneId: string; ref: typeof build.ref }) => void) | undefined;
		const mux = {
			available: () => true,
			list: () => [build],
			exitedPanes: () => [],
			onPaneGone(handler: (record: typeof build) => void) {
				gone = handler;
				return () => {
					gone = undefined;
				};
			},
			onPaneMoved(handler: (move: { previousPaneId: string; ref: typeof build.ref }) => void) {
				moved = handler;
				return () => {
					moved = undefined;
				};
			},
		};
		const panes = createPanesPeerOperations({
			mux: mux as unknown as MuxContract,
			getSettings: () => DEFAULT_SETTINGS,
			getCwd: () => process.cwd(),
			probe: () => null,
			unavailableReason: () => "no pane host",
			matchOwnedPane: () => null,
			serializeNamespace: (task) => task(),
			beginPendingOpen: () => "pending",
			endPendingOpen: () => {},
			openUtility: async () => null,
			// A command opened later under the same name ended with 7; a wait reports its own launch's exit.
			getExitedCommandSummary: () => ({ outcome: "ran", exitCode: 7, tail: "other\n" }),
			commandLaunchOf: (paneId) => (paneId === "w1:p9" ? "w1:p9" : undefined),
			getLaunchExitSummary: (launch) => (launch === "w1:p9" ? { outcome: "ran", exitCode, tail: "built\n" } : undefined),
		});
		const tool = createPanesTool({ panes: panes as unknown as PanesOperations });
		return {
			tool,
			move: (paneId: string) => moved?.({ previousPaneId: build.ref.paneId, ref: { ...build.ref, paneId } }),
			exit: (paneId: string) => gone?.({ ...build, ref: { ...build.ref, paneId } }),
			watching: () => gone !== undefined,
		};
	}

	it("waits without match or regex until the command exits and reports its exit code", async () => {
		const h = exitWait(3);
		const waited = h.tool.run({ action: "wait", target: "build", timeout_ms: 5_000 }, {});
		await sleep(0);
		ok(h.watching(), "the wait watches the pane instead of refusing it");
		// A park gives the pane a new id before its command exits.
		h.move("w1:p10");
		h.exit("w1:p10");
		const result = await waited;
		equal(result.kind, "error");
		if (result.kind === "error") match(result.message, /pane 'build' exited \(code 3\)[\s\S]*built/u);
		ok(!h.watching(), "the wait stops watching once it ends");
	});

	it("reports a command that exits with code 0 during the wait as success", async () => {
		const h = exitWait(0);
		const waited = h.tool.run({ action: "wait", target: "build", timeout_ms: 5_000 }, {});
		await sleep(0);
		h.exit("w1:p9");
		const result = await waited;
		equal(result.kind, "ok", result.kind === "error" ? result.message : "");
		if (result.kind === "ok") {
			match(result.output, /pane 'build' exited \(code 0\)/u);
			equal(result.details?.exitCode, 0);
		}
	});

	it("reports the exit code to a wait that starts before the pane's open returns", async (t) => {
		const scratch = scratchDir(t, "pancode-command-wait-");
		const live: Array<typeof build> = [];
		const goneHandlers = new Set<(record: typeof build) => void>();
		const mux = {
			available: () => true,
			list: () => live,
			exitedPanes: () => [],
			ownedTabs: () => [],
			parkedTabNames: () => [],
			liveSnapshot: async () => null,
			detection: () => ({ self: { tabId: null } }),
			onPaneGone(handler: (record: typeof build) => void) {
				goneHandlers.add(handler);
				return () => goneHandlers.delete(handler);
			},
		} as unknown as MuxContract;
		let published = (): void => {};
		const visible = new Promise<void>((resolve) => {
			published = resolve;
		});
		let release = (): void => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let recordPath = "";
		const commands = createCommandPaneOp({
			mux,
			getSettings: () => DEFAULT_SETTINGS,
			getCwd: () => scratch,
			resolveCommandSandboxPolicy: () => ({}) as MainSandboxPolicy,
			stateDir: () => scratch,
			unavailableReason: () => "no pane host",
			beginPendingOpen: () => "pending",
			endPendingOpen: () => {},
			openUtility: async (request) => {
				recordPath = (request.argv.find((arg) => arg.endsWith(".json")) ?? "").replace(/\.json$/u, ".record.json");
				request.onPublish?.(build.ref);
				live.push(build);
				published();
				// The host round-trips after the pane is listed (title, owner tag, exec) are still in flight.
				await held;
				return build.ref;
			},
		});
		const panes = createPanesPeerOperations({
			mux,
			getSettings: () => DEFAULT_SETTINGS,
			getCwd: () => scratch,
			probe: () => null,
			unavailableReason: () => "no pane host",
			matchOwnedPane: () => null,
			serializeNamespace: (task) => task(),
			beginPendingOpen: () => "pending",
			endPendingOpen: () => {},
			openUtility: async () => null,
			getExitedCommandSummary: commands.getExitedSummary,
			commandLaunchOf: commands.launchOf,
			getLaunchExitSummary: commands.getLaunchExitSummary,
		});
		const tool = createPanesTool({ panes: panes as unknown as PanesOperations });
		const opening = commands.openCommandPane({ command: "make" }, { cwd: scratch, name: "build" });
		await visible;
		const waited = tool.run({ action: "wait", target: "build", timeout_ms: 5_000 }, {});
		await sleep(0);
		// The command exits before its open returns.
		writeFileSync(recordPath, JSON.stringify({ outcome: "ran", exitCode: 3, tail: "built\n" }));
		live.length = 0;
		for (const handler of goneHandlers) handler(build);
		const result = await waited;
		release();
		equal((await opening).status, "opened");
		equal(result.kind, "error");
		if (result.kind === "error") match(result.message, /pane 'build' exited \(code 3\)[\s\S]*built/u);
	});
});
