// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { access, readFile, realpath, stat, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { Worker } from "node:worker_threads";
import { backgroundCapabilityReason } from "../contracts/launch-capability.js";
import { APP_TITLE } from "../contracts/meta.js";
import { type CliCommand, commandPlan } from "./cli-commands.js";
import {
	agentCopy,
	isServiceName,
	launchdCalls,
	launchdJob,
	launchdStatus,
	parseTaskSpec,
	type ServiceAction,
	serviceHost,
	taskScript,
	taskStatus,
} from "./launcher/service-model.js";
import {
	type FocusTool,
	focusTools,
	isAppWindowTitle,
	SWAY_APP_CRITERIA,
	wmctrlAppWindow,
} from "./launcher/window-focus.js";
import {
	createStdioTransport,
	isSshSession,
	LONG_LIVED_NODE_FLAGS,
	longLivedProcessEnv,
	makeDirectory,
	processAlive,
	processBirthToken,
	processIsZombie,
	resolvePackageRoot,
	resolvePancodeDirs,
	urlOpener,
	windowsDriveMounts,
} from "./pancode/http-shims.js";
import { AppProblem } from "./services/problem.js";
import { type SshEndpoint, sshCommandArgs, sshForwardArgs } from "./ssh-model.js";
import type { WorkerKind, WorkerSettings } from "./worker/protocol.js";

/** All application-owned process/thread creation enters here. Root seams own their internal probes. */
export function startDomainWorker(
	kind: WorkerKind,
	settings: WorkerSettings = {},
	env: NodeJS.ProcessEnv = process.env,
	compiledDirectory?: URL,
): Worker {
	const entry = compiledDirectory
		? new URL(kind === "reads" ? "reads-worker.js" : "ops-worker.js", compiledDirectory)
		: new URL("./worker/source-entry.mjs", import.meta.url);
	return new Worker(entry, { workerData: { ...settings, kind }, env });
}

/** Fixed ACP command: the workspace path is already canonicalized by WorkspaceService. */
export async function startAcpChild(cwd: string, env: NodeJS.ProcessEnv = process.env) {
	const command = await resolvePancodeCommand(env);
	return createStdioTransport(command.file, [...command.prefix, "acp", "--cwd", cwd, "--permission-timeout", "605s"], {
		cwd,
		outlivesParent: true,
		env: Object.fromEntries(
			Object.entries(longLivedProcessEnv(env)).filter((entry): entry is [string, string] => entry[1] !== undefined),
		),
	});
}
async function resolvePancodeCommand(
	env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; prefix: string[] }> {
	const override = env.PANCODE_WEB_CLI;
	if (override) {
		if (!isAbsolute(override)) throw new AppProblem("validation", "PANCODE_WEB_CLI must be an absolute path.");
		const file = await realpath(override).catch(() => {
			throw new AppProblem("unavailable", "The configured pancode command cannot be found.");
		});
		if (!(await stat(file)).isFile())
			throw new AppProblem("validation", "The configured pancode command must be a file.");
		return /\.[cm]?js$/.test(file)
			? { file: process.execPath, prefix: [...LONG_LIVED_NODE_FLAGS, file] }
			: { file, prefix: [] };
	}
	const checkout = join(resolvePackageRoot(), "dist/cli/index.js");
	if (existsSync(checkout))
		return { file: process.execPath, prefix: [...LONG_LIVED_NODE_FLAGS, await realpath(checkout)] };
	for (const directory of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
		const file = join(directory, process.platform === "win32" ? "pancode.cmd" : "pancode");
		try {
			await access(file, constants.X_OK);
			if ((await stat(file)).isFile()) return { file: await realpath(file), prefix: [] };
		} catch {
			/* next PATH entry */
		}
	}
	throw new AppProblem(
		"unavailable",
		"Build PanCode in this checkout with pnpm run build, or set PANCODE_WEB_CLI to the absolute path of a pancode command.",
	);
}
export function signalRecordedChild(pid: number, birthToken: string, signal: "SIGTERM" | "SIGKILL") {
	if (
		!Number.isSafeInteger(pid) ||
		pid <= 0 ||
		birthToken.startsWith("pid-") ||
		processBirthToken(pid) !== birthToken ||
		!processAlive(pid)
	)
		return false;
	try {
		process.kill(process.platform === "win32" ? pid : -pid, signal);
		return true;
	} catch {
		return false;
	}
}
export async function childRunning(pid: number) {
	return processAlive(pid) && !processIsZombie(pid);
}

/** Fixed-argv CLI children are owned process groups, independently of ACP sessions. */
export async function runPancodeCommand(command: CliCommand, cwd: string, env: NodeJS.ProcessEnv = process.env) {
	const plan = commandPlan(command, cwd);
	if (!isAbsolute(cwd) || (await realpath(cwd)) !== cwd || !(await stat(cwd)).isDirectory())
		throw new AppProblem("validation", "CLI workspace must be an existing canonical absolute directory.");
	const executable = await resolvePancodeCommand(env);
	const child = spawn(executable.file, [...executable.prefix, ...plan.argv], {
		cwd,
		env,
		shell: false,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	const birthToken = child.pid ? processBirthToken(child.pid) : "";
	return { child, birthToken };
}

/** One fixed interactive configure child; prompt replies travel on stdin, never argv. */
/**
 * What `commit` changes against `base`, as a patch or a count, up to 1 MiB; null when git cannot say, because a commit
 * nothing kept is gone. No program the repository's configuration names runs.
 */
export async function gitDiff(
	cwd: string,
	base: string,
	commit: string,
	form: "patch" | "shortstat",
): Promise<{ text: string; truncated: boolean } | null> {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
	const args = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", `--${form}`, base, commit, "--"];
	const child = spawn("git", args, {
		cwd,
		env,
		stdio: ["ignore", "pipe", "ignore"],
		timeout: 30_000,
		windowsHide: true,
	});
	const chunks: Buffer[] = [];
	let bytes = 0;
	child.stdout.on("data", (chunk: Buffer) => {
		if (bytes < DIFF_BYTES) chunks.push(chunk.subarray(0, DIFF_BYTES - bytes));
		bytes += chunk.length;
	});
	const code = await new Promise((settle) => child.on("error", () => settle(null)).on("close", settle));
	return code === 0 ? { text: Buffer.concat(chunks).toString("utf8"), truncated: bytes > DIFF_BYTES } : null;
}
const DIFF_BYTES = 1024 * 1024;

export async function startConfigureChild(env: NodeJS.ProcessEnv = process.env) {
	const executable = await resolvePancodeCommand(env);
	const child = spawn(executable.file, [...executable.prefix, "configure", "--gui-host"], {
		env,
		shell: false,
		detached: process.platform !== "win32",
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	return { child, birthToken: child.pid ? processBirthToken(child.pid) : "" };
}

/**
 * The command channel to a fleet host's own GUI: a fixed ssh argv in its own process group, the
 * launch token written to its stdin and the ready line read from its stdout. The ssh client is the
 * operator's own, found on PATH like every other tool this app runs.
 */
export function startSshCommand(endpoint: SshEndpoint, remoteCommand: string, env: NodeJS.ProcessEnv = process.env) {
	const child = spawn("ssh", sshCommandArgs(endpoint, remoteCommand), {
		env,
		shell: false,
		detached: process.platform !== "win32",
		stdio: ["pipe", "pipe", "pipe"],
		windowsHide: true,
	});
	return { child, birthToken: child.pid ? processBirthToken(child.pid) : "" };
}

/** The forward that carries proxied traffic to the host's GUI; it runs no remote command. */
export function startSshForward(
	endpoint: SshEndpoint,
	localPort: number,
	remotePort: number,
	env: NodeJS.ProcessEnv = process.env,
) {
	const child = spawn("ssh", sshForwardArgs(endpoint, localPort, remotePort), {
		env,
		shell: false,
		detached: process.platform !== "win32",
		stdio: ["ignore", "pipe", "pipe"],
		windowsHide: true,
	});
	return { child, birthToken: child.pid ? processBirthToken(child.pid) : "" };
}

/** Parent-owned private GUI server: reads its launch token on stdin and shuts down on parent stdin EOF. */
export function startPrivateGui(entry: string, pagePath: string, token: string, env: NodeJS.ProcessEnv = process.env) {
	const child = spawn(
		process.execPath,
		[...LONG_LIVED_NODE_FLAGS, entry, "--foreground", "--no-open", "--port", "0", "--token-stdin", "--path", pagePath],
		{ env, shell: false, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
	);
	child.stdin.on("error", () => {});
	child.stdin.write(`${token}\n`);
	return child;
}

/**
 * Tiny watchdog that owns the foreground `tailscale serve` child and tears down its process group
 * immediately when the parent server stops or dies (even after SIGKILL, which closes the stdin pipe).
 */
const TAILSCALE_SERVE_WATCHDOG = [
	'const { spawn } = require("node:child_process");',
	"const [exe, servePort, localPort] = process.argv.slice(1);",
	"const posix = process.platform !== 'win32';",
	'const child = spawn(exe, ["serve", "--https=" + servePort, "http://127.0.0.1:" + localPort], {',
	'  shell: false, detached: posix, stdio: ["ignore", "inherit", "inherit"], windowsHide: true,',
	"});",
	"let stopping = false;",
	"const killChild = (sig) => {",
	"  if (!child.pid) return;",
	"  try { if (posix) process.kill(-child.pid, sig); else child.kill(sig); } catch {}",
	"};",
	"const stop = () => {",
	"  if (stopping) return;",
	"  stopping = true;",
	'  killChild("SIGTERM");',
	'  const hard = setTimeout(() => killChild("SIGKILL"), 500);',
	"  hard.unref();",
	"};",
	'child.once("error", (err) => { process.stderr.write(err.message + "\\n"); process.exit(1); });',
	'child.once("exit", (code, sig) => { process.exit(stopping ? 0 : (code ?? (sig ? 1 : 0))); });',
	'process.stdin.once("end", stop);',
	'process.stdin.once("close", stop);',
	"process.stdin.resume();",
	'process.on("SIGTERM", stop);',
	'process.on("SIGINT", stop);',
	'process.on("SIGHUP", stop);',
].join("\n");

/** Start foreground `tailscale serve` bound to the parent's lifetime (including parent SIGKILL). */
export function startTailscaleServe(
	executable: string,
	servePort: 443 | 8443,
	localPort: number,
	env: NodeJS.ProcessEnv = process.env,
) {
	if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535)
		throw new Error("Tailscale serve requires a valid loopback port.");
	const child = spawn(
		process.execPath,
		["-e", TAILSCALE_SERVE_WATCHDOG, "--", executable, String(servePort), String(localPort)],
		{ env, shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
	);
	child.stdin.on("error", () => {
		// Parent teardown may close stdin as the watchdog exits.
	});
	// Only the watchdog signals the publisher. Killing the watchdog (notably on Windows) strands its child.
	const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
	return {
		child,
		stop() {
			child.stdin.end();
			return closed;
		},
	};
}

/**
 * Asks an upgraded PanCode to restart the idle background app it now owns. The child is detached so it
 * outlives the server it restarts, and drops the old PANCODE_PACKAGE_ROOT so it runs from its own package.
 */
export function spawnBackgroundRestart(
	node: string,
	entry: string,
	directory: string,
	env: NodeJS.ProcessEnv = process.env,
): ChildProcess {
	if (!isAbsolute(node) || !isAbsolute(entry) || !isAbsolute(directory))
		throw new Error("A background restart needs absolute node, entry and directory paths.");
	const cleanEnv: NodeJS.ProcessEnv = { ...env, PANCODE_GUI_WATCH_RESTART: "1" };
	delete cleanEnv.PANCODE_PACKAGE_ROOT;
	const restartArgs = [entry, "gui", "background", "restart", "--if-idle", "--directory", directory];
	// Inside a systemd service (KillMode=control-group), spawning in a transient scope keeps
	// `systemctl --user restart` from killing this helper mid-restart and dropping the restart lock early.
	const systemdRun =
		process.platform === "linux" && env.INVOCATION_ID
			? (env.PATH ?? "/usr/bin:/bin")
					.split(delimiter)
					.filter(Boolean)
					.map((dir) => join(dir, "systemd-run"))
					.find((candidate) => executableExists(candidate, existsSync))
			: undefined;
	const file = systemdRun ?? node;
	const argv = systemdRun ? ["--user", "--scope", "--quiet", "--", node, ...restartArgs] : restartArgs;
	const child = spawn(file, argv, {
		env: cleanEnv,
		shell: false,
		detached: true,
		stdio: "ignore",
		windowsHide: true,
	});
	child.on("error", () => undefined);
	child.unref();
	return child;
}

export function stopPancodeCommand(child: ChildProcess, birthToken: string | null, signal: "SIGTERM" | "SIGKILL") {
	if (!child.pid || child.exitCode !== null || child.signalCode !== null) return false;
	if (birthToken && !birthToken.startsWith("pid-") && process.platform !== "win32")
		return signalRecordedChild(child.pid, birthToken, signal);
	// A live Node ChildProcess handle still owns the unreaped child; this is not a persisted PID lookup.
	return child.kill(signal);
}

export function browserCommand(
	url: string,
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
) {
	const parsed = new URL(url);
	if (
		parsed.protocol !== "http:" ||
		parsed.hostname !== "127.0.0.1" ||
		!parsed.port ||
		parsed.username ||
		parsed.password
	)
		throw new Error("The browser can only open PanCode's loopback HTTP URL.");
	// The same choice as the CLI and TUI: the operator's BROWSER (released, as it may be the browser itself),
	// else the platform opener. Windows opens through the system rundll32 by absolute path, never cmd.exe.
	const opener = urlOpener(url, env, platform);
	if (opener?.fromBrowserEnv) return { file: opener.command, argv: opener.args, detached: true };
	if (platform !== "linux" && platform !== "darwin" && platform !== "win32")
		throw new Error(
			"Automatic browser opening is supported on Linux, macOS and Windows. Open the printed URL in your browser.",
		);
	if (!opener) throw new Error("SystemRoot is not an absolute Windows path. Open the printed URL in your browser.");
	// wslview starts from / so a deep Linux directory cannot break Windows interop, as in core.
	return opener.command === "wslview"
		? { file: opener.command, argv: opener.args, cwd: "/" }
		: { file: opener.command, argv: opener.args };
}

export { isSshSession };

/**
 * Whether a bare launch should open the desktop app or browser without being asked. Only a person at a
 * local interactive terminal with a desktop gets one: a pipe, script, test or SSH session prints the link instead.
 */
export function autoOpenBrowser(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	interactive = process.stdout.isTTY === true,
) {
	if (!interactive || isSshSession(env)) return false;
	if (platform === "darwin" || platform === "win32") return true;
	if (platform !== "linux") return false;
	return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY || env.WSL_DISTRO_NAME || env.WSL_INTEROP);
}

let cachedWslMountRoot: string | null = null;

/**
 * WSL's active drive automount root from `/proc/self/mountinfo`, falling back to `"/mnt"`.
 * Computed once per process because `/etc/wsl.conf` `[automount] root` is fixed for a WSL instance.
 */
export function wslMountRoot(): string {
	if (cachedWslMountRoot !== null) return cachedWslMountRoot;
	const mounts = windowsDriveMounts();
	if (!(mounts instanceof Error)) {
		const cDrive = mounts.find((mount) => posix.basename(mount).toLowerCase() === "c");
		const drive = cDrive ?? mounts.find((mount) => /^[a-z]$/iu.test(posix.basename(mount)));
		if (drive !== undefined) {
			cachedWslMountRoot = posix.dirname(drive);
			return cachedWslMountRoot;
		}
	}
	cachedWslMountRoot = "/mnt";
	return cachedWslMountRoot;
}

function wslDriveRoot(): string {
	return wslMountRoot().replace(/\/+$/u, "");
}

/** Windows PowerShell as WSL interop reaches it; the shortcut and folder scripts below are the only users. */
function wslPowerShell(): string {
	return `${wslDriveRoot()}/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe`;
}

function wslWindowsDir(): string {
	return `${wslDriveRoot()}/c/Windows`;
}

/** Browsers that can show the app in its own window, in the order a person would expect them. */
function wslAppBrowsers(): readonly string[] {
	const root = wslDriveRoot();
	return [
		`${root}/c/Program Files/Google/Chrome/Application/chrome.exe`,
		`${root}/c/Program Files (x86)/Google/Chrome/Application/chrome.exe`,
		`${root}/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`,
		`${root}/c/Program Files/Microsoft/Edge/Application/msedge.exe`,
	];
}

/** WSL with Windows interop. Linux's own opener would reach a Windows tab, never an app window. */
export function isWsl(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
) {
	return platform === "linux" && Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP) && exists(wslPowerShell());
}

/** Chromium derives an installed PWA app id by hashing its manifest id (`${origin}/`) twice with SHA-256. */
export function chromiumPwaId(origin: string): string {
	const first = createHash("sha256").update(`${origin}/`).digest();
	const digest = createHash("sha256").update(first).digest();
	let id = "";
	for (let i = 0; i < 16; i += 1) {
		const byte = digest[i] ?? 0;
		id += String.fromCharCode(97 + (byte >> 4), 97 + (byte & 0x0f));
	}
	return id;
}

/**
 * On native Windows and WSL, opens the app in a standalone Chrome or Edge window (preferring an installed
 * PanCode PWA on native Windows). The URL stays one literal argument; nothing is interpreted by a shell.
 */
export function windowsAppCommand(
	url: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
	options: { newWindow?: boolean } = {},
): { file: string; argv: string[]; cwd?: string } | null {
	browserCommand(url, platform, env);
	const newWindowArgs = options.newWindow ? ["--new-window"] : [];
	if (platform === "win32") {
		const programFiles = env.ProgramFiles || "C:\\Program Files";
		const programFilesX86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
		const localAppData = env.LOCALAPPDATA;
		const families = [
			{
				executables: [
					win32.join(programFiles, "Google\\Chrome\\Application\\chrome.exe"),
					win32.join(programFilesX86, "Google\\Chrome\\Application\\chrome.exe"),
					...(localAppData ? [win32.join(localAppData, "Google\\Chrome\\Application\\chrome.exe")] : []),
				],
				userData: localAppData ? win32.join(localAppData, "Google\\Chrome\\User Data") : null,
			},
			{
				executables: [
					win32.join(programFilesX86, "Microsoft\\Edge\\Application\\msedge.exe"),
					win32.join(programFiles, "Microsoft\\Edge\\Application\\msedge.exe"),
					...(localAppData ? [win32.join(localAppData, "Microsoft\\Edge\\Application\\msedge.exe")] : []),
				],
				userData: localAppData ? win32.join(localAppData, "Microsoft\\Edge\\User Data") : null,
			},
		];
		const parsed = new URL(url);
		const pwaId = chromiumPwaId(parsed.origin);
		let fallbackFile: string | null = null;
		for (const family of families) {
			const file = family.executables.find((candidate) => exists(candidate));
			if (!file) continue;
			fallbackFile ??= file;
			if (family.userData) {
				const pwaDir = win32.join(family.userData, "Default", "Web Applications", `_crx_${pwaId}`);
				if (exists(win32.join(pwaDir, "PanCode.ico")) || exists(pwaDir))
					return {
						file,
						argv: [
							...newWindowArgs,
							"--profile-directory=Default",
							`--app-id=${pwaId}`,
							`--app-launch-url-for-shortcuts-menu-item=${parsed.href}`,
						],
					};
			}
		}
		return fallbackFile ? { file: fallbackFile, argv: [...newWindowArgs, `--app=${parsed.href}`] } : null;
	}
	if (!isWsl(env, platform, exists)) return null;
	const file = wslAppBrowsers().find((candidate) => exists(candidate));
	return file ? { file, argv: [...newWindowArgs, `--app=${url}`], cwd: wslWindowsDir() } : null;
}

/** macOS browsers that can show PanCode in a chromeless app window, checked in order. */
const MACOS_APP_BROWSER_BUNDLES = [
	"Google Chrome.app/Contents/MacOS/Google Chrome",
	"Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
	"Chromium.app/Contents/MacOS/Chromium",
] as const;

/**
 * On macOS, opens the app in a chromeless window through an installed Chrome, Edge or Chromium with
 * `--app=<url>`, falling back to the default browser when none is installed.
 */
export function macosAppCommand(
	url: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
	options: { newWindow?: boolean } = {},
): { file: string; argv: string[] } | null {
	browserCommand(url, platform, env);
	if (platform !== "darwin") return null;
	const home = env.HOME || homedir();
	const candidates = MACOS_APP_BROWSER_BUNDLES.flatMap((bundle) => [
		`/Applications/${bundle}`,
		join(home, "Applications", bundle),
	]);
	const file = candidates.find((candidate) => exists(candidate));
	const newWindowArgs = options.newWindow ? ["--new-window"] : [];
	return file ? { file, argv: [...newWindowArgs, `--app=${new URL(url).href}`] } : null;
}

/** Known browser executables that accept `--new-window` to open a separate window. */
const CHROMIUM_NEW_WINDOW_BINARIES = [
	"google-chrome",
	"google-chrome-stable",
	"chromium",
	"chromium-browser",
	"microsoft-edge",
	"microsoft-edge-stable",
	"brave-browser",
	"brave",
] as const;

const FIREFOX_NEW_WINDOW_BINARIES = ["firefox", "firefox-esr", "librewolf"] as const;

const KNOWN_NEW_WINDOW_BROWSERS = new Set<string>([
	...CHROMIUM_NEW_WINDOW_BINARIES,
	...FIREFOX_NEW_WINDOW_BINARIES,
	"vivaldi",
	"waterfox",
]);

function executableExists(candidate: string, exists: (path: string) => boolean): boolean {
	if (exists !== existsSync) return exists(candidate);
	try {
		accessSync(candidate, constants.X_OK);
		return statSync(candidate).isFile();
	} catch {
		return false;
	}
}

/**
 * On native Linux when a separate window is explicitly requested and BROWSER is unset, finds an installed
 * Chromium-family or Firefox-family browser that supports `--new-window` (instead of `xdg-open`, which cannot
 * promise a new window).
 */
function linuxNewWindowCommand(
	url: string,
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	exists: (path: string) => boolean,
): { file: string; argv: string[] } | null {
	if (platform !== "linux" || isWsl(env, platform, exists) || env.BROWSER?.trim()) return null;
	browserCommand(url, platform, env);
	const href = new URL(url).href;
	const dirs = env.PATH === undefined ? ["/usr/bin", "/bin"] : env.PATH.split(delimiter).filter((dir) => dir.length > 0);
	for (const binary of CHROMIUM_NEW_WINDOW_BINARIES) {
		for (const dir of dirs) {
			const candidate = join(dir, binary);
			if (executableExists(candidate, exists)) return { file: candidate, argv: ["--new-window", `--app=${href}`] };
		}
	}
	for (const binary of FIREFOX_NEW_WINDOW_BINARIES) {
		for (const dir of dirs) {
			const candidate = join(dir, binary);
			if (executableExists(candidate, exists)) return { file: candidate, argv: ["--new-window", href] };
		}
	}
	return null;
}

/** One way {@link openApp} may open the app; `managed` may decline, and the first other step ends the walk. */
export type AppOpenStep =
	| { kind: "managed" }
	| { kind: "app"; file: string; argv: string[]; cwd?: string }
	| { kind: "tab"; command: ReturnType<typeof browserCommand>; newWindowUnsupported?: true };

/**
 * The order {@link openApp} tries, kept free of processes: on WSL the installed PanCode app first, then a
 * Chrome, Edge or Chromium app window on Windows, WSL or macOS (and Chrome/Chromium/Edge/Firefox on Linux when
 * `options.newWindow` is requested), else a browser tab. A set BROWSER replaces only the tab's OS opener, never
 * the app. When `options.newWindow` falls back to a generic opener or unknown BROWSER that cannot promise a
 * separate window, the step sets `newWindowUnsupported: true`.
 */
export function appOpenSteps(
	url: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
	exists: (path: string) => boolean = existsSync,
	options: { newWindow?: boolean } = {},
): AppOpenStep[] {
	const steps: AppOpenStep[] = isWsl(env, platform, exists) ? [{ kind: "managed" }] : [];
	const app =
		platform === "darwin"
			? macosAppCommand(url, env, platform, exists, options)
			: (windowsAppCommand(url, env, platform, exists, options) ??
				(options.newWindow ? linuxNewWindowCommand(url, env, platform, exists) : null));
	if (app) {
		steps.push({ kind: "app", ...app });
		return steps;
	}
	const tab = browserCommand(url, platform, env);
	if (!options.newWindow) {
		steps.push({ kind: "tab", command: tab });
		return steps;
	}
	if (env.BROWSER?.trim()) {
		if (tab.argv.some((arg) => arg === "--new-window" || arg === "-new-window")) {
			steps.push({ kind: "tab", command: tab });
			return steps;
		}
		const binary = basename(tab.file)
			.toLowerCase()
			.replace(/\.exe$/u, "");
		if (KNOWN_NEW_WINDOW_BROWSERS.has(binary)) {
			steps.push({ kind: "tab", command: { ...tab, argv: ["--new-window", ...tab.argv] } });
			return steps;
		}
	}
	steps.push({ kind: "tab", command: tab, newWindowUnsupported: true });
	return steps;
}

/** One short window-tool call: its exit code and stdout, bounded in time and size. Rejects when the tool is missing. */
function runWindowTool(file: string, argv: string[], env: NodeJS.ProcessEnv) {
	const child = spawn(file, argv, { env, shell: false, stdio: ["ignore", "pipe", "ignore"] });
	return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
		let stdout = "";
		const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
			if (stdout.length > 262_144) child.kill("SIGKILL");
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code, stdout });
		});
	});
}
async function focusWith(tool: FocusTool, env: NodeJS.ProcessEnv) {
	if (tool === "swaymsg") return (await runWindowTool("swaymsg", [SWAY_APP_CRITERIA, "focus"], env)).code === 0;
	if (tool === "wmctrl") {
		const listing = await runWindowTool("wmctrl", ["-l"], env);
		const id = listing.code === 0 ? wmctrlAppWindow(listing.stdout) : null;
		return id !== null && (await runWindowTool("wmctrl", ["-i", "-a", id], env)).code === 0;
	}
	const found = await runWindowTool("xdotool", ["search", "--onlyvisible", "--name", APP_TITLE], env);
	for (const id of found.stdout.split("\n").filter((line) => /^\d+$/.test(line))) {
		const name = await runWindowTool("xdotool", ["getwindowname", id], env);
		if (name.code === 0 && isAppWindowTitle(name.stdout.trim()))
			return (await runWindowTool("xdotool", ["windowactivate", id], env)).code === 0;
	}
	return false;
}

/**
 * Brings an open app window forward on a native Linux desktop and says whether one was found. A missing
 * tool, no matching window or a tool that fails counts as none, so the launch opens a tab instead. WSL is
 * excluded because its managed Windows launcher already focuses the app window it owns.
 */
export async function focusAppWindow(
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
) {
	if (platform !== "linux" || isWsl(env, platform)) return false;
	for (const tool of focusTools(env)) {
		try {
			if (await focusWith(tool, env)) return true;
		} catch {
			// The tool is not installed or could not start; the next one, or a new tab, still serves the launch.
		}
	}
	return false;
}

/**
 * Opens the PanCode desktop app. On native Windows and WSL that is the installed PanCode PWA or a standalone
 * Chrome or Edge app window; everywhere else, and when no such browser is installed, it opens a browser tab,
 * where a set BROWSER replaces the OS opener (BROWSER=true then opens no tab). {@link appOpenSteps} decides the order.
 *
 * Each launch delivers a fresh local link, so a window left on a retired port or token can reconnect.
 */
export async function openApp(
	url: string,
	env: NodeJS.ProcessEnv = process.env,
	directory = join(resolvePancodeDirs().state, "gui/background"),
	reuse = false,
	options: { newWindow?: boolean } = {},
): Promise<"focused" | "opened" | "handed-off"> {
	for (const step of appOpenSteps(url, env, undefined, undefined, options)) {
		if (step.kind === "managed") {
			const { openManagedWindowsApp } = await import("./launcher/windows.js");
			const managed = await openManagedWindowsApp(url, directory, reuse, undefined, options.newWindow === true);
			if (managed) return managed;
			continue;
		}
		if (step.kind === "tab") {
			await runBrowserCommand(step.command, env);
			return step.newWindowUnsupported ? "handed-off" : "opened";
		}
		// A title cannot prove that a window has the current origin or token. Always deliver the launch link.
		// A first launch keeps this process alive for the browser's whole life, so it is released, not awaited.
		const child = spawn(step.file, step.argv, {
			...(step.cwd ? { cwd: step.cwd } : {}),
			env,
			shell: false,
			detached: true,
			stdio: "ignore",
		});
		await new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.once("spawn", resolve);
		});
		child.unref();
		return "opened";
	}
	throw new Error("appOpenSteps always ends in an app window or a tab.");
}

/** The OS opener owns the browser. Reap only our short-lived opener, never the user's browser; BROWSER may be that browser, so it is released. */
export async function openBrowser(url: string, env: NodeJS.ProcessEnv = process.env) {
	await runBrowserCommand(browserCommand(url, process.platform, env), env);
}

async function runBrowserCommand(command: ReturnType<typeof browserCommand>, env: NodeJS.ProcessEnv) {
	if ("detached" in command) {
		const child = spawn(command.file, command.argv, { env, shell: false, stdio: "ignore", detached: true });
		await new Promise<void>((resolve, reject) => {
			child.once("error", reject);
			child.once("spawn", resolve);
		});
		child.unref();
		return;
	}
	const child = spawn(command.file, command.argv, {
		...("cwd" in command ? { cwd: command.cwd } : {}),
		env,
		shell: false,
		stdio: "ignore",
	});
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
		}, 10_000);
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code === 0) resolve();
			else reject(new Error("The desktop could not open a browser. Open the printed URL manually."));
		});
	});
}

export function serviceCommand(
	action: "show" | "enable" | "start" | "restart" | "stop" | "disable" | "reload",
	unit: string,
	unitFile: string,
) {
	if (!isServiceName("systemd", unit) || !isAbsolute(unitFile) || !unitFile.endsWith(`/${unit}`))
		throw new Error("Invalid PanCode background service identity.");
	if (action === "reload") return ["--user", "daemon-reload"];
	if (action === "show")
		return ["--user", "show", unit, "--property=FragmentPath,ActiveState,UnitFileState,MainPID,Result"];
	if (action === "enable") return ["--user", "enable", "--now", "--", unitFile];
	if (action === "disable") return ["--user", "disable", "--now", "--", unit];
	return ["--user", action, "--", unit];
}
function isTemporaryUnitFile(unitFile: string): boolean {
	const roots = [tmpdir(), "/tmp", "/var/tmp"].map((root) => resolve(root));
	const target = resolve(unitFile);
	return roots.some((root) => target.startsWith(`${root}/`) || target.startsWith(`${root}\\`));
}

/** One service-manager call, bounded in time and output. Resolves with its exit code and standard output. */
function runServiceTool(file: string, argv: readonly string[], env: NodeJS.ProcessEnv, missing: string) {
	const child = spawn(file, argv, { env, shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
	return new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
		const output: Buffer[] = [];
		let bytes = 0,
			exceeded = false;
		const timer = setTimeout(() => {
			exceeded = true;
			child.kill("SIGKILL");
		}, 20_000);
		const collect = (chunk: Buffer, stdout: boolean) => {
			bytes += chunk.length;
			if (bytes > 65_536) {
				exceeded = true;
				child.kill("SIGKILL");
			} else if (stdout) output.push(chunk);
		};
		child.stdout.on("data", (chunk: Buffer) => collect(chunk, true));
		child.stderr.on("data", (chunk: Buffer) => collect(chunk, false));
		child.once("error", () => {
			clearTimeout(timer);
			reject(new Error(missing));
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			resolve({ code: exceeded ? null : code, stdout: Buffer.concat(output).toString("utf8") });
		});
	});
}

/**
 * Drives the background app's user service: a systemd user unit on Linux, a launchd LaunchAgent on macOS and a
 * Task Scheduler logon task on Windows. `show` answers in systemd's property vocabulary on every host.
 */
export async function controlService(
	action: ServiceAction,
	unit: string,
	unitFile: string,
	env: NodeJS.ProcessEnv = process.env,
	platform: NodeJS.Platform = process.platform,
) {
	const host = serviceHost(platform);
	if (host === null) throw new Error(backgroundCapabilityReason(platform));
	if (!isServiceName(host, unit) || !isAbsolute(unitFile))
		throw new Error("Invalid PanCode background service identity.");
	// Enabling links or registers the service with the user's real login session, which no environment override
	// redirects. A unit file in a temp directory is a test fixture, and enabling one once left real login units
	// pointing at deleted scratch paths.
	if (action === "enable" && isTemporaryUnitFile(unitFile) && env.PANCODE_REAL_SYSTEMD !== "1")
		throw new Error("Refusing to enable a background service whose unit file lives in a temporary directory.");
	if (host === "launchd") return controlLaunchd(action, unit, unitFile, env);
	if (host === "task-scheduler") return controlTask(action, unit, unitFile, env);
	const result = await runServiceTool(
		"systemctl",
		serviceCommand(action, unit, unitFile),
		env,
		"systemctl is unavailable. Background setup requires a running Linux systemd user session.",
	);
	if (result.code === 0) return result.stdout;
	throw new Error(`Background service ${action} failed. Check the user service manager and journal for ${unit}.`);
}

async function controlLaunchd(action: ServiceAction, label: string, unitFile: string, env: NodeJS.ProcessEnv) {
	const uid = process.getuid?.();
	if (uid === undefined) throw new Error("launchd needs a user id.");
	const agentFile = join(env.HOME || homedir(), "Library", "LaunchAgents", `${label}.plist`);
	const owned = await readFile(unitFile, "utf8").catch(() => null);
	const agent = agentCopy(await readFile(agentFile, "utf8").catch(() => null), owned, label);
	const launchctl = (argv: readonly string[]) =>
		runServiceTool("launchctl", argv, env, "launchctl is unavailable. Background setup on macOS needs launchd.");
	if (action === "show") {
		const printed = await launchctl(["print", launchdJob(uid, label)]);
		return launchdStatus(printed.code === 0 ? printed.stdout : null, agent, unitFile, agentFile);
	}
	if ((action === "enable" || action === "reload") && agent === "different")
		throw new Error(`${agentFile} belongs to another program; it will not be replaced.`);
	// launchd reads only the copy in LaunchAgents, so enable puts it there and reload refreshes one already there.
	if (action === "enable" || (action === "reload" && agent === "stale" && owned !== null)) {
		if (owned === null) throw new Error("The background service definition is missing.");
		await makeDirectory(dirname(agentFile));
		await writeFile(agentFile, owned, { mode: 0o644 });
	}
	for (const call of launchdCalls(action, label, agentFile, uid)) {
		const result = await launchctl(call.argv);
		if (result.code !== 0 && !call.tolerate)
			throw new Error(`Background service ${action} failed. Check: launchctl print ${launchdJob(uid, label)}`);
		// launchctl bootout tears down asynchronously; wait briefly until the job leaves the domain so
		// an immediate bootstrap (restart/reinstall) or post-uninstall check does not race it.
		if (call.argv[0] === "bootout" && result.code === 0) {
			for (let attempt = 0; attempt < 25; attempt += 1) {
				const remaining = await launchctl(["print", launchdJob(uid, label)]);
				if (remaining.code !== 0) break;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		}
	}
	if (action === "disable" && (agent === "same" || agent === "stale")) await unlink(agentFile).catch(() => undefined);
	return "";
}

async function controlTask(action: ServiceAction, name: string, unitFile: string, env: NodeJS.ProcessEnv) {
	const text = await readFile(unitFile, "utf8").catch(() => null);
	// Uninstall reloads after it removed the definition; the task itself is already gone by then.
	if (text === null && action === "reload") return "";
	let spec: ReturnType<typeof parseTaskSpec> | null = null;
	if (text !== null) {
		spec = parseTaskSpec(text);
		if (spec.name !== name) throw new Error("Invalid PanCode background service identity.");
	} else if (action !== "show" && action !== "disable") {
		throw new Error("The background service definition is missing.");
	}
	const result = await runServiceTool(
		"powershell.exe",
		["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", taskScript(action)],
		{
			...env,
			PANCODE_TASK_NAME: name,
			...(spec ? { PANCODE_TASK_EXECUTE: spec.execute, PANCODE_TASK_ARGUMENTS: spec.arguments } : {}),
		},
		"PowerShell is unavailable. Background setup on Windows needs Task Scheduler and PowerShell.",
	);
	if (result.code !== 0)
		throw new Error(`Background service ${action} failed. Check the task \\PanCode\\${name} in Task Scheduler.`);
	return action === "show" ? taskStatus(result.stdout.trim(), spec, unitFile, name) : result.stdout;
}

/**
 * Runs one fixed PowerShell script on Windows or from WSL. Values travel only as environment variables
 * (forwarded through WSLENV under WSL), so no path or argument is ever parsed as PowerShell.
 */
export async function runWindowsPowerShell(script: string, values: Record<string, string> = {}, timeoutMs = 30_000) {
	for (const name of Object.keys(values))
		if (!/^PANCODE_WIN_[A-Z0-9_]+$/.test(name)) throw new Error("Invalid Windows script variable name.");
	const nativeWin = process.platform === "win32";
	if (!nativeWin && !isWsl())
		throw new Error("Windows integration requires native Windows or WSL with Windows interop.");
	const file = nativeWin
		? win32.join(
				process.env.SystemRoot ?? process.env.SYSTEMROOT ?? "C:\\Windows",
				"System32",
				"WindowsPowerShell",
				"v1.0",
				"powershell.exe",
			)
		: wslPowerShell();
	const env: NodeJS.ProcessEnv = nativeWin
		? { ...process.env, ...values }
		: {
				...process.env,
				...values,
				WSLENV: [...(process.env.WSLENV ? [process.env.WSLENV] : []), ...Object.keys(values)].join(":"),
			};
	// Force BOM-less UTF-8 stdout so PowerShell JSON/path output matches Node's UTF-8 decoding across all Windows locales.
	const utf8Script = `[Console]::OutputEncoding=(New-Object Text.UTF8Encoding($false)); ${script}`;
	const child = spawn(file, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", utf8Script], {
		...(nativeWin ? { windowsHide: true } : { cwd: wslWindowsDir() }),
		env,
		shell: false,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return new Promise<string>((resolve, reject) => {
		const output: Buffer[] = [];
		let bytes = 0,
			stderr = "",
			exceeded = false;
		const timer = setTimeout(() => {
			exceeded = true;
			child.kill("SIGKILL");
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 65_536) {
				exceeded = true;
				child.kill("SIGKILL");
			} else output.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 400) stderr += chunk.toString("utf8");
		});
		child.once("error", (error) => {
			clearTimeout(timer);
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			if (code === 0 && !exceeded) resolve(Buffer.concat(output).toString("utf8").replace(/\r/g, ""));
			else
				reject(new Error(`Windows PowerShell failed${stderr ? `: ${stderr.trim().split("\n")[0]?.slice(0, 200)}` : "."}`));
		});
	});
}

/** What a folder dialog run produced. `raw` is the dialog's own spelling, Windows paths included. */
export type FolderPickerResult =
	| { status: "picked"; raw: string; windows: boolean }
	| { status: "cancelled" }
	| { status: "unavailable"; reason: string };
export type FolderPickerPlan =
	| { file: string; argv: string[]; cwd?: string; windows: boolean; cancelCodes: number[] }
	| { unavailable: string };

// The dialog is owned by a hidden topmost form so it opens in front of the browser rather than behind it.
// Exit 3 is this script's cancel; output is UTF-8 so non-ASCII folder names survive the pipe.
const FOLDER_DIALOG_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
	"Add-Type -AssemblyName System.Windows.Forms",
	"$owner = New-Object System.Windows.Forms.Form",
	"$owner.TopMost = $true",
	"$owner.ShowInTaskbar = $false",
	"$dialog = New-Object System.Windows.Forms.FolderBrowserDialog",
	"$dialog.Description = 'Open workspace'",
	"$dialog.ShowNewFolderButton = $true",
	"$result = $dialog.ShowDialog($owner)",
	"$owner.Dispose()",
	"if ($result -eq [System.Windows.Forms.DialogResult]::OK -and $dialog.SelectedPath) { [Console]::Out.Write($dialog.SelectedPath); exit 0 }",
	"exit 3",
].join("; ");
const powershellArgs = ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-Command"];

function onPath(name: string, env: NodeJS.ProcessEnv, exists: (path: string) => boolean) {
	for (const directory of (env.PATH ?? "").split(delimiter).filter((entry) => isAbsolute(entry))) {
		const file = join(directory, name);
		if (exists(file)) return file;
	}
	return null;
}

/**
 * The fixed native folder dialog for this host. Only the home directory reaches argv, as one literal
 * argument; the PowerShell script is a constant. WSL prefers the Windows dialog over a WSLg one, because
 * that is the desktop the person is looking at.
 */
function folderPickerCommand(
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = process.env,
	home = homedir(),
	exists: (path: string) => boolean = existsSync,
): FolderPickerPlan {
	if (platform === "win32") {
		const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
		if (!win32.isAbsolute(root)) return { unavailable: "SystemRoot is not an absolute Windows path." };
		return {
			file: win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			argv: [...powershellArgs, FOLDER_DIALOG_SCRIPT],
			windows: true,
			cancelCodes: [3],
		};
	}
	if (platform === "darwin")
		return {
			file: "/usr/bin/osascript",
			argv: ["-e", 'POSIX path of (choose folder with prompt "Open workspace")'],
			windows: false,
			// osascript exits 1 with "User canceled. (-128)"; it is told apart from failure by stderr.
			cancelCodes: [],
		};
	if (platform !== "linux") return { unavailable: "No native folder dialog is supported on this platform." };
	if (isWsl(env, platform, exists))
		return {
			file: wslPowerShell(),
			argv: [...powershellArgs, FOLDER_DIALOG_SCRIPT],
			cwd: wslWindowsDir(),
			windows: true,
			cancelCodes: [3],
		};
	if (!env.DISPLAY && !env.WAYLAND_DISPLAY)
		return { unavailable: "No desktop display is available to show a folder dialog. Type the path instead." };
	const zenity = onPath("zenity", env, exists);
	if (zenity)
		return {
			file: zenity,
			argv: ["--file-selection", "--directory", "--title=Open workspace", `--filename=${home.replace(/\/?$/, "/")}`],
			windows: false,
			cancelCodes: [1, 5],
		};
	const kdialog = onPath("kdialog", env, exists);
	if (kdialog)
		return {
			file: kdialog,
			argv: ["--title", "Open workspace", "--getexistingdirectory", home],
			windows: false,
			cancelCodes: [1],
		};
	return { unavailable: "Install zenity or kdialog to browse folders, or type the path instead." };
}

/** Runs the native folder dialog once. The dialog is killed on abort or after `timeoutMs`. */
export async function runFolderPicker(
	signal?: AbortSignal,
	timeoutMs = 300_000,
	plan: FolderPickerPlan = folderPickerCommand(),
	env: NodeJS.ProcessEnv = process.env,
): Promise<FolderPickerResult> {
	if ("unavailable" in plan) return { status: "unavailable", reason: plan.unavailable };
	if (signal?.aborted) return { status: "cancelled" };
	const child = spawn(plan.file, plan.argv, {
		...(plan.cwd !== undefined ? { cwd: plan.cwd } : {}),
		env,
		shell: false,
		stdio: ["ignore", "pipe", "pipe"],
	});
	return new Promise<FolderPickerResult>((resolve) => {
		const output: Buffer[] = [];
		let bytes = 0,
			stderr = "",
			ended: "timeout" | "abort" | "overflow" | null = null;
		const stop = (reason: NonNullable<typeof ended>) => {
			ended ??= reason;
			child.kill("SIGKILL");
		};
		const timer = setTimeout(() => stop("timeout"), timeoutMs);
		const onAbort = () => stop("abort");
		signal?.addEventListener("abort", onAbort, { once: true });
		const finish = (result: FolderPickerResult) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			resolve(result);
		};
		child.stdout.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
			if (bytes > 65_536) stop("overflow");
			else output.push(chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			if (stderr.length < 400) stderr += chunk.toString("utf8");
		});
		child.once("error", (error) =>
			finish({
				status: "unavailable",
				reason: `The folder dialog could not start: ${error instanceof Error ? error.message : String(error)}`,
			}),
		);
		child.once("close", (code) => {
			if (ended === "abort") return finish({ status: "cancelled" });
			if (ended === "timeout") return finish({ status: "unavailable", reason: "The folder dialog timed out." });
			if (ended === "overflow")
				return finish({ status: "unavailable", reason: "The folder dialog returned an oversized answer." });
			const raw = Buffer.concat(output)
				.toString("utf8")
				.replace(/\r?\n$/, "")
				.replace(/\r/g, "");
			if (code === 0 && raw) return finish({ status: "picked", raw, windows: plan.windows });
			if ((code !== null && plan.cancelCodes.includes(code)) || /User canceled|\(-128\)/.test(stderr))
				return finish({ status: "cancelled" });
			finish({
				status: "unavailable",
				reason: `The folder dialog failed${stderr ? `: ${stderr.trim().split("\n")[0]?.slice(0, 200)}` : "."}`,
			});
		});
	});
}
