// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { type AddressInfo, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { backgroundCapability } from "../contracts/launch-capability.js";
import {
	background,
	backgroundStatus,
	inspectBackground,
	installBackground,
	preferBackground,
	restartBackground,
	restartBackgroundIfIdle,
	rotateBackgroundToken,
	startBackground,
	startCurrentBackground,
	stopBackground,
	ticketUrl,
	tryStartBackground,
	uninstallBackground,
} from "../server/launcher/background.js";
import {
	backgroundEnvironment,
	backgroundPaths,
	backgroundUnit,
	newBackgroundConfig,
	readBackgroundConfig,
	systemdArgument,
} from "../server/launcher/background-config.js";
import { desktopEntry } from "../server/launcher/desktop-entry.js";
import { launcherStatus } from "../server/launcher/install.js";
import { linuxDesktopEntryConfig } from "../server/launcher/panterm.js";
import {
	agentCopy,
	launchdCalls,
	launchdStatus,
	parseTaskSpec,
	taskScript,
	taskStatus,
	windowsArgument,
} from "../server/launcher/service-model.js";
import {
	installWindowsLauncher,
	windowsLauncherStatus,
	windowsMenuOwnedBySibling,
	windowsToWsl,
} from "../server/launcher/windows.js";
import { findLocalServer } from "../server/local-server.js";
import { serverOptions } from "../server/options.js";
import { ownerIdentity } from "../server/pancode/http-shims.js";
import { autoOpenBrowser, type controlService, serviceCommand } from "../server/process-policy.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "./harness/scratch-home.js";

let isolatedEnv: IsolatedPancodeEnv | null = null;

beforeEach(async () => {
	isolatedEnv = await isolatePancodeEnv("pancode-gui-background-");
});

afterEach(() => {
	isolatedEnv?.restore();
	isolatedEnv = null;
});

const launch = {
	node: process.execPath,
	loader: fileURLToPath(import.meta.resolve("tsx")),
	entry: fileURLToPath(new URL("../server/main.ts", import.meta.url)),
};

test("background setup preserves its stable identity, starts explicitly, and removes only verified owned files", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		prefix = join(root, "desktop"),
		files = backgroundPaths(directory);
	const config = await newBackgroundConfig(4317, launch, prefix, { PATH: "/usr/bin", EXAMPLE_SECRET: "never-copy" });
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active\nUnitFileState=enabled\nMainPID=123\n`;
	};
	const ready = async (port: number, token: string) => {
		assert.equal(port, 4317);
		assert.equal(token, config.token);
	};
	assert.equal((await backgroundStatus(directory, control)).status, "absent");
	assert.equal(await tryStartBackground(directory, config.packageRoot, control, ready), undefined);
	const installed = await installBackground(directory, config, control, ready);
	assert.equal(installed.status, "installed");
	assert.ok(!JSON.stringify(installed).includes(config.token));
	assert.equal((await stat(directory)).mode & 0o777, 0o700);
	assert.equal((await stat(files.config)).mode & 0o777, 0o600);
	assert.deepEqual(await readBackgroundConfig(files.config), config);
	const unit = await readFile(files.unitFile, "utf8");
	assert.equal(unit, backgroundUnit(config, directory));
	assert.ok(!unit.includes(config.token));
	assert.ok(!JSON.stringify(config).includes("never-copy"));
	assert.deepEqual(
		Object.keys(backgroundEnvironment(config)).sort(),
		["PATH", "PANCODE_PACKAGE_ROOT", ...["CONFIG", "DATA", "STATE", "CACHE"].map((role) => `PANCODE_${role}_DIR`)].sort(),
	);
	await installBackground(directory, { ...config, token: "z".repeat(43) }, control, ready);
	assert.equal((await readBackgroundConfig(files.config)).token, config.token);
	await assert.rejects(installBackground(directory, { ...config, port: 4318 }, control, ready), /stable port/);
	const state = await backgroundStatus(directory, control, async () => true);
	assert.equal(state.ready, true);
	assert.equal(state.desktop, "installed");
	assert.ok(!JSON.stringify(state).includes(config.token));
	assert.equal(await startBackground(directory, control, ready), `http://127.0.0.1:4317/`);
	assert.equal(await tryStartBackground(directory, config.packageRoot, control, ready), `http://127.0.0.1:4317/`);
	const beforeForeign = calls.length;
	await assert.rejects(tryStartBackground(directory, root, control, ready), /another installation/);
	assert.equal(calls.length, beforeForeign);
	await stopBackground(directory, control);
	await writeFile(join(directory, "keep.txt"), "keep");
	await writeFile(files.unitFile, `${unit}# user edit\n`);
	const before = calls.length;
	await assert.rejects(uninstallBackground(directory, control), (error: unknown) => {
		const message = error instanceof Error ? error.message : String(error);
		assert.match(message, /ownership/);
		assert.ok(message.includes(directory), message);
		return true;
	});
	await assert.rejects(tryStartBackground(directory, config.packageRoot, control, ready), /ownership/);
	assert.equal(calls.length, before);
	await writeFile(files.unitFile, unit);
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
	assert.deepEqual(await readdir(directory), ["keep.txt"]);
	assert.equal((await launcherStatus(prefix)).status, "absent");
	assert.ok(calls.includes("disable") && calls.includes("reload") && calls.includes("stop"));
});

test("background preparation is atomic and refuses foreign services, linked credentials and public state", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-ownership-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		config = await newBackgroundConfig(4317, launch, join(root, "desktop"));
	const foreign = join(root, "foreign.service");
	await writeFile(foreign, "keep");
	await assert.rejects(
		installBackground(
			directory,
			config,
			async () => `FragmentPath=${foreign}`,
			async () => {},
		),
		/different service/,
	);
	assert.deepEqual(await readdir(directory), []);
	await writeFile(join(directory, "keep.txt"), "keep");
	await assert.rejects(
		installBackground(
			directory,
			config,
			async () => "",
			async () => {},
		),
	);
	assert.deepEqual(await readdir(directory), ["keep.txt"]);
	assert.equal(
		(await readdir(root)).some((name) => name.startsWith(".pancode-background-")),
		false,
	);
	await rm(join(directory, "keep.txt"));
	await chmod(directory, 0o755);
	await assert.rejects(
		installBackground(
			directory,
			config,
			async () => "",
			async () => {},
		),
		/private/,
	);
	await chmod(directory, 0o700);
	await installBackground(
		directory,
		config,
		async () => "",
		async () => {},
	);
	const files = backgroundPaths(directory);
	await chmod(files.config, 0o644);
	await assert.rejects(readBackgroundConfig(files.config), /private/);
	await chmod(files.config, 0o600);
	await link(files.config, join(root, "linked"));
	await assert.rejects(readBackgroundConfig(files.config), /private/);
	await rm(join(root, "linked"));
	await symlink(files.config, join(root, "symlink"));
	await assert.rejects(readBackgroundConfig(join(root, "symlink")));
	await uninstallBackground(directory, async () => "");
	await mkdir(join(root, "real"), { mode: 0o700 });
	await symlink(join(root, "real"), directory);
	await assert.rejects(
		installBackground(
			directory,
			config,
			async () => "",
			async () => {},
		),
		/canonical/,
	);
});

test("background setup is a launchd agent on macOS and a logon task on Windows; other hosts report it unavailable", async (t) => {
	const lines: string[] = [];
	t.mock.method(console, "log", (line: string) => lines.push(line));
	const exitCode = process.exitCode;
	t.after(() => {
		process.exitCode = exitCode;
	});
	for (const [command, code] of [
		["status", undefined],
		["uninstall", undefined],
		["install", 2],
	] as const) {
		process.exitCode = undefined;
		await background([command], launch, "aix");
		assert.equal(process.exitCode, code, `aix ${command}`);
		const report = JSON.parse(lines.pop() ?? "{}");
		assert.equal(report.status, "unavailable");
		assert.match(report.reason, /launchd \(macOS\) or Task Scheduler \(Windows\), so it is not available on aix/);
	}
	assert.ok(backgroundCapability("darwin-arm64").available && backgroundCapability("win32-x64").available);
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: launch.entry }, "/desktop");
	// macOS: a LaunchAgent whose arguments are XML-escaped, never shell-parsed.
	const mac = backgroundPaths("/Users/a & b/background", "darwin");
	assert.match(mac.unit, /^dev\.pancode\.gui\.[a-f0-9]{12}$/);
	assert.equal(mac.unitFile, `/Users/a & b/background/${mac.unit}.plist`);
	const plist = backgroundUnit(config, mac.directory, "darwin");
	assert.ok(plist.includes(`<string>${mac.unit}</string>`));
	assert.ok(
		plist.includes(
			"<key>AssociatedBundleIdentifiers</key>\n\t<array>\n\t\t<string>dev.pancode.PanCode</string>\n\t</array>",
		),
	);
	assert.ok(plist.includes("<string>/Users/a &amp; b/background/server.json</string>"));
	assert.ok(plist.includes("<key>RunAtLoad</key>\n\t<true/>") && plist.includes("<integer>63</integer>"));
	assert.deepEqual(launchdCalls("stop", mac.unit, "/agent.plist", 501), [
		{ argv: ["bootout", `gui/501/${mac.unit}`], tolerate: true },
	]);
	assert.equal(agentCopy(plist, plist, mac.unit), "same");
	assert.equal(agentCopy(plist.replace("server.json", "old.json"), plist, mac.unit), "stale");
	assert.equal(agentCopy("<plist>someone else</plist>", plist, mac.unit), "different");
	assert.equal(
		launchdStatus("\tpath = /agent.plist\n\tstate = running\n\tpid = 812\n", "same", mac.unitFile, "/agent.plist"),
		`FragmentPath=${mac.unitFile}\nActiveState=active\nUnitFileState=enabled\nMainPID=812\n`,
	);
	assert.match(launchdStatus(null, "different", mac.unitFile, "/agent.plist"), /^FragmentPath=\/agent\.plist\n/);
	assert.match(launchdStatus(null, "absent", mac.unitFile, "/agent.plist"), /^FragmentPath=\nActiveState=inactive/);
	// Windows: a logon task whose command line follows CommandLineToArgvW quoting.
	assert.equal(windowsArgument("C:\\Program Files\\nodejs\\node.exe"), '"C:\\Program Files\\nodejs\\node.exe"');
	assert.equal(windowsArgument('say "hi" \\'), '"say \\"hi\\" \\\\"');
	assert.equal(windowsArgument("C:\\plain"), "C:\\plain");
	const win = backgroundPaths("/background", "win32");
	const spec = parseTaskSpec(backgroundUnit(config, win.directory, "win32"));
	assert.equal(spec.name, win.unit);
	assert.equal(spec.execute, "conhost.exe");
	assert.ok(spec.arguments.startsWith("--headless "));
	const shown = (state: number, execute = spec.execute) =>
		taskStatus(JSON.stringify({ state, enabled: true, execute, arguments: spec.arguments }), spec, win.unitFile);
	assert.equal(shown(4), `FragmentPath=${win.unitFile}\nActiveState=active\nUnitFileState=enabled\nMainPID=0\n`);
	assert.match(shown(3, "other.exe"), /^FragmentPath=task:\\PanCode\\pancode-gui-[a-f0-9]{12}\nActiveState=inactive/);
	assert.match(taskStatus("{}", spec, win.unitFile), /^FragmentPath=\nActiveState=inactive\nUnitFileState=disabled/);
	// Fresh Windows installs query Task Scheduler before unitFile exists on disk.
	assert.match(
		taskStatus("{}", null, win.unitFile, win.unit),
		/^FragmentPath=\nActiveState=inactive\nUnitFileState=disabled/,
	);
	assert.match(
		taskStatus(
			JSON.stringify({ state: 3, enabled: true, execute: "other.exe", arguments: "" }),
			null,
			win.unitFile,
			win.unit,
		),
		new RegExp(`^FragmentPath=task:\\\\PanCode\\\\${win.unit}\\n`),
	);
	assert.match(taskScript("restart"), /Stop-ScheduledTask[\s\S]*State -eq 4[\s\S]*Start-ScheduledTask/);
	assert.match(taskScript("disable"), /Stop-ScheduledTask[\s\S]*State -eq 4[\s\S]*Unregister-ScheduledTask/);
});

test("persistent mode cannot accidentally become transient and service control accepts only fixed PanCode units", () => {
	const persistent = ["--persistent", "/private/server.json"];
	for (const extra of [["--port", "0"], ["--token-stdin"], ["--idle-exit", "60000"], ["--open"], ["--fixture"]])
		assert.throws(() => serverOptions([...persistent, ...extra]), /cannot be combined/);
	assert.equal(serverOptions(persistent).idleMs, undefined);
	assert.equal(serverOptions([]).persistent, undefined);
	assert.throws(() => serverOptions(["--persistent", ""]));
	const { unit, unitFile } = backgroundPaths("/private/space and $variable %f");
	assert.deepEqual(serviceCommand("enable", unit, unitFile), ["--user", "enable", "--now", "--", unitFile]);
	assert.throws(() => serviceCommand("stop", "unrelated.service", "/tmp/unrelated.service"));
	assert.throws(() => systemdArgument("path\nExecStart=bad"));
	assert.equal(systemdArgument('a $var %f "quote" \\'), '"a $$var %%f \\"quote\\" \\\\"');
});

test("installed background configuration launches plain Node and preserves a branded desktop entry", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-installed-background-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const entry = join(root, "server.js"),
		icon = join(root, "icon.png"),
		directory = join(root, "background");
	await writeFile(entry, "export {};\n");
	await writeFile(icon, "test icon");
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry, icon }, join(root, "desktop"));
	assert.equal(config.launch.loader, undefined);
	assert.ok(!backgroundUnit(config, directory).includes("--import"));
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return "";
	};
	await installBackground(directory, config, control, async () => {});
	assert.deepEqual(await readBackgroundConfig(backgroundPaths(directory).config), config);
	const desktop = await launcherStatus(config.desktopPrefix);
	assert.equal(desktop.status, "installed");
	const text = await readFile(desktop.entry, "utf8");
	assert.equal(text, desktopEntry((await linuxDesktopEntryConfig({ ...config.launch, background: directory })).paths));
	assert.ok(text.includes(`Icon=${icon}`));
	assert.ok(!text.includes("--import"));
	const movedEntry = join(root, "moved-server.js"),
		packageAlias = join(root, "same-package-root");
	await writeFile(movedEntry, "export {};\n");
	await symlink(config.packageRoot, packageAlias);
	const current = await newBackgroundConfig(
		4317,
		{ node: process.execPath, entry: movedEntry, icon },
		config.desktopPrefix,
	);
	const moved = { ...current, packageRoot: packageAlias };
	await installBackground(directory, moved, control, async () => {}, { probe: async () => null });
	const repinned = await readBackgroundConfig(backgroundPaths(directory).config);
	assert.equal(repinned.token, config.token);
	assert.equal(repinned.launch.entry, movedEntry);
	assert.deepEqual(calls.slice(-3), ["reload", "enable", "restart"]);
	const movedDesktop = await launcherStatus(config.desktopPrefix);
	assert.equal(movedDesktop.status, "installed");
	assert.equal(
		await readFile(movedDesktop.entry, "utf8"),
		desktopEntry((await linuxDesktopEntryConfig({ ...repinned.launch, background: directory })).paths),
	);
	await assert.rejects(
		installBackground(directory, { ...moved, packageRoot: root }, control, async () => {}),
		/another installation/,
	);
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
	assert.equal(serverOptions(["--open", "--no-open"]).open, "never");
});

test("restart repins moved launch paths for the same installation before starting", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-repin-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		prefix = join(root, "desktop"),
		oldEntry = join(root, "old-server.js"),
		currentEntry = join(root, "current-server.js");
	await writeFile(oldEntry, "export {};\n");
	await writeFile(currentEntry, "export {};\n");
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: oldEntry }, prefix);
	const files = backgroundPaths(directory);
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active\n`;
	};
	const ready = async () => ({ pancode: "0.5.7", idle: true });
	await installBackground(directory, config, control, ready);
	const result = await restartBackgroundIfIdle(directory, control, ready, ready, {
		node: process.execPath,
		entry: currentEntry,
	});
	assert.deepEqual(result, { status: "restarted", running: "0.5.7" });
	assert.deepEqual(calls.slice(-3), ["reload", "show", "restart"]);
	const repinned = await readBackgroundConfig(files.config);
	assert.equal(repinned.token, config.token);
	assert.equal(repinned.launch.entry, currentEntry);
	assert.ok((await readFile(files.unitFile, "utf8")).includes(currentEntry));
	const desktop = await launcherStatus(prefix);
	assert.equal(desktop.status, "installed");
	assert.equal(
		await readFile(desktop.entry, "utf8"),
		desktopEntry((await linuxDesktopEntryConfig({ ...repinned.launch, background: directory })).paths),
	);
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
});

test("Linux background install selects stable embedded-terminal launcher (I-6 d) and survives removal with default-terminal fallback (I-6 e)", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-linux-bg-panterm-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.9");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "bin/node");
	const stableBin = join(root, "bin/pancode");
	const directory = join(root, "background");
	const prefix = join(root, "desktop");
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(serverEntry, "export {};\n");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(stableBin, "#!/bin/sh\n");
	await chmod(stableBin, 0o755);
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableBin,
		}),
	);
	const dataDir = process.env.PANCODE_DATA_DIR;
	assert.ok(dataDir, "PANCODE_DATA_DIR must be set to an isolated scratch directory");
	const vendoredPanterm = join(dataDir, "tools", "panterm", "0.5.32-1", "panterm");
	await mkdir(join(vendoredPanterm, ".."), { recursive: true });
	t.after(() => rm(join(dataDir, "tools", "panterm"), { recursive: true, force: true }));
	await writeFile(vendoredPanterm, '#!/bin/sh\nprintf \'panterm|%s\\n\' "$*" > "$LAUNCH_LOG"\n', { mode: 0o755 });
	await chmod(vendoredPanterm, 0o755);
	const fakeTerm = join(root, "bin", "xterm");
	await writeFile(fakeTerm, '#!/bin/sh\nprintf \'xterm|%s\\n\' "$*" > "$LAUNCH_LOG"\n', { mode: 0o755 });
	await chmod(fakeTerm, 0o755);

	const config = await newBackgroundConfig(4325, { node: process.execPath, entry: serverEntry }, prefix);
	const files = backgroundPaths(directory);
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active\nUnitFileState=enabled\nMainPID=123\n`;
	};
	await installBackground(directory, config, control, async () => ({ pancode: "0.9.9", idle: true }));
	const desktop = await launcherStatus(prefix, "linux");
	assert.equal(desktop.status, "installed");
	const entryText = await readFile(desktop.entry, "utf8");
	assert.match(entryText, /^Name=PanCode$/mu);
	assert.match(entryText, /^StartupWMClass=dev\.pancode\.PanCode$/mu);
	const manifest = JSON.parse(await readFile(desktop.manifest, "utf8")) as {
		launch: { pantermLauncher?: string };
	};
	const launcherPath = manifest.launch.pantermLauncher;
	if (!launcherPath) assert.fail("expected pantermLauncher in Linux desktop manifest");
	assert.ok(launcherPath.endsWith("/panterm/launch.sh"));
	assert.equal((await backgroundStatus(directory, control, async () => true)).desktop, "installed");

	const logFile = join(root, "launch.log");
	const { spawnSync } = await import("node:child_process");
	const runEnv = { ...process.env, PATH: `${join(root, "bin")}:/usr/bin:/bin`, TERMINAL: fakeTerm, LAUNCH_LOG: logFile };
	let run = spawnSync("/bin/sh", [launcherPath], { env: runEnv, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.match((await readFile(logFile, "utf8")).trim(), /^panterm\|--config-dir /u);

	// Removing PanTerm keeps the desktop entry healthy and falls back to the default terminal without reinstalling.
	await rm(vendoredPanterm);
	await rm(logFile);
	assert.equal((await launcherStatus(prefix, "linux")).status, "installed");
	run = spawnSync("/bin/sh", [launcherPath], { env: runEnv, encoding: "utf8" });
	assert.equal(run.status, 0, run.stderr);
	assert.equal((await readFile(logFile, "utf8")).trim(), `xterm|-e ${stableBin}`);

	assert.equal((await uninstallBackground(directory, control)).status, "absent");
	assert.equal((await launcherStatus(prefix, "linux")).status, "absent");
});

test("a bare launch reuses only this installation's verified background app and otherwise explains", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-prefer-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory);
	const config = await newBackgroundConfig(4317, launch, join(root, "desktop"), { PATH: "/usr/bin" });
	const calls: string[] = [];
	let failStart = false;
	const control: typeof controlService = async (action) => {
		calls.push(action);
		if (failStart && action === "start") throw new Error("Background service start failed.");
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active\n`;
	};
	const ready = async () => ({ pancode: "0.0.1-running" });
	assert.deepEqual(await preferBackground(directory, config.packageRoot, control, ready), { kind: "absent" });
	assert.deepEqual(calls, [], "An absent app is decided from files alone");
	await installBackground(directory, config, control, ready);
	assert.deepEqual(await preferBackground(directory, config.packageRoot, control, ready), {
		kind: "open",
		url: `http://127.0.0.1:4317/`,
		running: "0.0.1-running",
	});
	assert.equal(calls.at(-1), "start");
	// A readiness fake that reports nothing leaves the running version unknown rather than guessed.
	assert.equal(
		((await preferBackground(directory, config.packageRoot, control, async () => {})) as { running: unknown }).running,
		null,
	);
	const before = calls.length;
	const foreign = await preferBackground(directory, root, control, ready);
	assert.equal(foreign.kind, "unavailable");
	assert.match((foreign as { reason: string }).reason, /another PanCode installation/);
	assert.equal(calls.length, before, "Another installation's service is never touched");
	assert.deepEqual(await preferBackground(directory, config.packageRoot, control, ready, "aix"), { kind: "absent" });
	failStart = true;
	const failed = await preferBackground(directory, config.packageRoot, control, ready);
	assert.deepEqual(failed, { kind: "unavailable", reason: "Background service start failed." });
	failStart = false;
	const restarted = await restartBackground(directory, control, ready);
	assert.equal(calls.at(-1), "restart");
	assert.equal(restarted.running, "0.0.1-running");
	const unit = await readFile(files.unitFile, "utf8");
	await writeFile(files.unitFile, `${unit}# user edit\n`);
	const tampered = calls.length;
	const refused = await preferBackground(directory, config.packageRoot, control, ready);
	assert.equal(refused.kind, "unavailable");
	assert.match((refused as { reason: string }).reason, /could not be verified/);
	assert.equal(calls.length, tampered, "Unverifiable files are left alone");
	await writeFile(files.unitFile, unit);
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
});

test("launch options: bare reuses and opens on a desktop; any listener flag keeps a private server", () => {
	assert.deepEqual((({ open, reuse }) => ({ open, reuse }))(serverOptions([])), { open: "auto", reuse: "preferred" });
	assert.equal(serverOptions(["--path", "/docs"]).reuse, "preferred");
	for (const flags of [
		["--foreground"],
		["--port", "0"],
		["--idle-exit", "60000"],
		["--log-file", "/tmp/x"],
		["--fixture"],
	])
		assert.equal(serverOptions(flags).reuse, "never", flags.join(" "));
	assert.equal(serverOptions(["--reuse-background"]).reuse, "required");
	assert.throws(() => serverOptions(["--reuse-background", "--foreground"]), /opposite/);
	assert.equal(serverOptions(["--open"]).open, "always");
	assert.equal(serverOptions(["--no-open"]).open, "never");
	assert.equal(serverOptions(["--persistent", "/tmp/server.json"]).open, "never");
	assert.equal(autoOpenBrowser({ DISPLAY: ":0" }, "linux", false), false, "A pipe or a test never opens a browser");
	assert.equal(autoOpenBrowser({ DISPLAY: ":0" }, "linux", true), true);
	assert.equal(autoOpenBrowser({ WAYLAND_DISPLAY: "wayland-0" }, "linux", true), true);
	assert.equal(autoOpenBrowser({ WSL_DISTRO_NAME: "Ubuntu" }, "linux", true), true);
	assert.equal(
		autoOpenBrowser({ SSH_TTY: "/dev/pts/1", DISPLAY: ":0" }, "linux", true),
		false,
		"SSH never auto-opens a browser even with DISPLAY set",
	);
	assert.equal(autoOpenBrowser({ SSH_CONNECTION: "1 2 3 4" }, "darwin", true), false);
	assert.equal(autoOpenBrowser({ SSH_CONNECTION: "1 2 3 4" }, "win32", true), false);
	assert.equal(autoOpenBrowser({}, "darwin", true), true);
	assert.equal(autoOpenBrowser({}, "win32", true), true);
});

test("a bare launch restarts this installation's idle background app when it runs an older version, and only then", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-version-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory);
	const config = await newBackgroundConfig(4318, launch, join(root, "desktop"), { PATH: "/usr/bin" });
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active\n`;
	};
	// The running app answers with its version and whether anything is open in it; a restart loads the new one.
	let running = "0.5.6";
	let idle: boolean | undefined = true;
	const ready = async () => ({ pancode: running, ...(idle === undefined ? {} : { idle }) });
	await installBackground(directory, config, control, ready);
	const restartTo =
		(version: string): typeof controlService =>
		async (action, unit, unitFile) => {
			if (action === "restart") running = version;
			return control(action, unit, unitFile);
		};
	const upgraded = await preferBackground(directory, config.packageRoot, restartTo("0.5.7"), ready, "linux", "0.5.7");
	assert.deepEqual(upgraded, {
		kind: "open",
		url: `http://127.0.0.1:4318/`,
		running: "0.5.7",
		restartedFrom: "0.5.6",
	});
	assert.deepEqual(calls.slice(-2), ["show", "restart"]);
	// Something is open in it: the operator's work outlives the version check, and the caller says so.
	running = "0.5.6";
	idle = false;
	const busy = await preferBackground(directory, config.packageRoot, restartTo("0.5.7"), ready, "linux", "0.5.7");
	assert.deepEqual(busy, { kind: "open", url: `http://127.0.0.1:4318/`, running: "0.5.6" });
	assert.notEqual(calls.at(-1), "restart");
	// An older app that does not report idleness is treated as in use.
	idle = undefined;
	const unknown = await preferBackground(directory, config.packageRoot, restartTo("0.5.7"), ready, "linux", "0.5.7");
	assert.equal((unknown as { running: string }).running, "0.5.6");
	assert.notEqual(calls.at(-1), "restart");
	// The same version is never restarted.
	idle = true;
	running = "0.5.7";
	const same = await preferBackground(directory, config.packageRoot, restartTo("0.5.8"), ready, "linux", "0.5.7");
	assert.deepEqual(same, { kind: "open", url: `http://127.0.0.1:4318/`, running: "0.5.7" });
	assert.notEqual(calls.at(-1), "restart");
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
});

test("restart --if-idle restarts only an idle background app and says why it left a busy one", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-if-idle-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory);
	const config = await newBackgroundConfig(4319, launch, join(root, "desktop"), { PATH: "/usr/bin" });
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active\n`;
	};
	let idle: boolean | undefined = false;
	const ready = async () => ({ pancode: "0.5.6", ...(idle === undefined ? {} : { idle }) });
	const probe = async () => ({ pancode: "0.5.6", ...(idle === undefined ? {} : { idle }) });
	assert.deepEqual(await restartBackgroundIfIdle(directory, control, ready, probe), { status: "absent" });
	await installBackground(directory, config, control, ready);
	assert.deepEqual(await restartBackgroundIfIdle(directory, control, ready, probe), {
		status: "left",
		reason: "busy",
		running: "0.5.6",
	});
	assert.notEqual(calls.at(-1), "restart");
	idle = undefined;
	assert.deepEqual(await restartBackgroundIfIdle(directory, control, ready, probe), {
		status: "left",
		reason: "unknown",
		running: "0.5.6",
	});
	idle = true;
	assert.deepEqual(await restartBackgroundIfIdle(directory, control, ready, probe), {
		status: "restarted",
		running: "0.5.6",
	});
	assert.equal(calls.at(-1), "restart");
	// An active service whose app cannot prove the launch token is never stopped unproven.
	assert.deepEqual(await restartBackgroundIfIdle(directory, control, ready, async () => null), {
		status: "left",
		reason: "unproven",
		running: null,
	});
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
});

test("a unit file whose text drifts from the current rendering is rejected instead of tolerated", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-drift-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory);
	const config = await newBackgroundConfig(4321, launch, join(root, "desktop"), { PATH: "/usr/bin" });
	const calls: string[] = [];
	let enabled = false;
	const control: typeof controlService = async (action) => {
		calls.push(action);
		enabled ||= action === "enable";
		return `FragmentPath=${enabled ? files.unitFile : ""}\nActiveState=active\nUnitFileState=linked\nMainPID=123\n`;
	};
	const ready = async () => ({ pancode: "0.9.5", idle: true });
	await installBackground(directory, config, control, ready);
	const drifted = backgroundUnit(config, directory).replace("PanCode", "Pancode");
	await writeFile(files.unitFile, drifted, { mode: 0o600 });
	const owner = JSON.parse(await readFile(files.manifest, "utf8"));
	const blessed = { ...owner, unit: createHash("sha256").update(drifted).digest("hex") };
	await writeFile(files.manifest, JSON.stringify(blessed), { mode: 0o600 });
	await assert.rejects(
		backgroundStatus(directory, control, async () => true),
		/ownership/,
	);
	await assert.rejects(rotateBackgroundToken(files.config), /ownership/);
	await assert.rejects(installBackground(directory, config, control, ready), /ownership/);
	// Restoring the exact rendered unit and its hash restores ownership so uninstall cleans up.
	const exact = backgroundUnit(config, directory);
	await writeFile(files.unitFile, exact, { mode: 0o600 });
	await writeFile(files.manifest, JSON.stringify({ ...owner, unit: createHash("sha256").update(exact).digest("hex") }), {
		mode: 0o600,
	});
	assert.equal((await uninstallBackground(directory, control)).status, "absent");
});

function fakeService(unitFile: string) {
	const calls: string[] = [];
	let active = false;
	const control: typeof controlService = async (action) => {
		calls.push(action);
		if (action === "enable") active = true;
		if (action === "disable") active = false;
		return `FragmentPath=${active ? unitFile : ""}\nActiveState=${active ? "active" : "inactive"}\nUnitFileState=${active ? "enabled" : "disabled"}\nMainPID=${active ? 42 : 0}\n`;
	};
	return { calls, control, isActive: () => active };
}

test("macOS background lifecycle creates PanCode.app and LaunchAgent, refreshes on upgrade, removes cleanly and reinstalls", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-macos-background-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		appsDir = join(root, "Applications"),
		appPath = join(appsDir, "PanCode.app");
	const files = backgroundPaths(directory, "darwin");
	const config = await newBackgroundConfig(4317, launch, appsDir, {
		PATH: "/usr/bin",
	});
	const svc = fakeService(files.unitFile);
	const ready = async () => ({ pancode: "0.9.5", idle: true });
	const installed = await installBackground(directory, config, svc.control, ready, { platform: "darwin" });
	assert.equal(installed.status, "installed");
	assert.match(installed.unit, /^dev\.pancode\.gui\.[a-f0-9]{12}$/);
	const plistText = await readFile(files.unitFile, "utf8");
	assert.ok(plistText.includes("<key>AssociatedBundleIdentifiers</key>"));
	assert.ok(plistText.includes("<string>dev.pancode.PanCode</string>"));
	assert.ok((await readFile(join(appPath, "Contents/Info.plist"), "utf8")).includes("dev.pancode.PanCode"));
	assert.equal(
		(await readFile(join(appPath, "Contents/Resources/PanCode.icns"))).subarray(0, 4).toString("ascii"),
		"icns",
	);
	const macExec = await readFile(join(appPath, "Contents/MacOS/PanCode"), "utf8");
	assert.ok(macExec.includes("bundle.noindex/PanTerm.app/Contents/MacOS/panterm"), macExec);
	assert.ok(macExec.includes("--config-dir"), macExec);
	assert.ok(macExec.includes('-a Terminal "$cmd_file"'), macExec);
	assert.ok(!macExec.includes("/Applications/PanTerm.app"), "PanCode.app must not look in Applications for PanTerm.app");
	assert.ok(await readFile(join(directory, "macos-app.json"), "utf8"));
	const status = await backgroundStatus(directory, svc.control, ready, "darwin");
	assert.equal(status.status, "installed");
	assert.equal(status.desktop, "installed");
	let seq = 0;
	const mint = async (port: number, token: string) => {
		assert.equal(port, 4317);
		assert.equal(token, config.token);
		return `ticket_${String(++seq).padStart(36, "0")}`;
	};
	const [url1, url2] = await Promise.all([
		ticketUrl(directory, "http://127.0.0.1:4317/", mint, "darwin"),
		ticketUrl(directory, "http://127.0.0.1:4317/", mint, "darwin"),
	]);
	assert.notEqual(url1, url2);
	assert.match(url1, /^http:\/\/127\.0\.0\.1:4317\/#ticket=ticket_/);
	assert.ok(!url1.includes(config.token));
	const upgradedNode = join(root, "upgraded-node");
	await writeFile(upgradedNode, "#!/bin/sh\n", { mode: 0o755 });
	const upgradedEntry = join(root, "upgraded-server.js");
	await writeFile(upgradedEntry, "export {};\n");
	assert.equal(
		(
			await restartBackgroundIfIdle(
				directory,
				svc.control,
				ready,
				ready,
				{ node: upgradedNode, loader: launch.loader, entry: upgradedEntry },
				"darwin",
			)
		).status,
		"restarted",
	);
	assert.ok((await readFile(files.unitFile, "utf8")).includes(upgradedEntry));
	const upgradedManifest = JSON.parse(await readFile(join(directory, "macos-app.json"), "utf8")) as { entry: string };
	assert.equal(upgradedManifest.entry, upgradedEntry);
	const upgradedExec = await readFile(join(appPath, "Contents/MacOS/PanCode"), "utf8");
	assert.ok(upgradedExec.includes(`exec '${upgradedNode}'`), upgradedExec);
	assert.ok(upgradedExec.includes("bundle.noindex/PanTerm.app/Contents/MacOS/panterm"), upgradedExec);
	assert.ok(upgradedExec.includes('-a Terminal "$cmd_file"'), upgradedExec);
	assert.equal((await uninstallBackground(directory, svc.control, "darwin")).status, "absent");
	assert.ok(svc.calls.includes("disable"));
	await assert.rejects(stat(appPath), { code: "ENOENT" });
	await assert.rejects(stat(directory), { code: "ENOENT" });
	assert.equal(
		(await installBackground(directory, config, svc.control, ready, { platform: "darwin" })).status,
		"installed",
	);
	assert.equal((await uninstallBackground(directory, svc.control, "darwin")).status, "absent");
});

test("Windows background lifecycle creates Start Menu entry and scheduled task, removes cleanly and reinstalls", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-background-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		programs = join(root, "Programs"),
		shortcut = join(programs, "PanCode.lnk");
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const files = backgroundPaths(directory, "win32");
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: launch.entry, icon }, programs, {
		PATH: "/usr/bin",
	});
	const svc = fakeService(files.unitFile);
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH)
			await writeFile(
				values.PANCODE_WIN_MENU_PATH,
				JSON.stringify({
					target: values.PANCODE_WIN_TARGET,
					args: values.PANCODE_WIN_MENU_ARGS,
					icon: values.PANCODE_WIN_ICON,
				}),
			);
		return "";
	};
	const ready = async () => ({ pancode: "0.9.5", idle: true });
	const opts = {
		platform: "win32" as const,
		windowsFolders: [programs, "", join(root, "Local")] as const,
		runWindowsPowerShell: runPs,
	};
	await mkdir(programs, { recursive: true });
	await writeFile(shortcut, "foreign-shortcut");
	await assert.rejects(installBackground(directory, config, svc.control, ready, opts), /already exists/);
	assert.equal(svc.isActive(), false);
	await assert.rejects(stat(files.manifest), { code: "ENOENT" });
	await rm(shortcut);
	const installed = await installBackground(directory, config, svc.control, ready, opts);
	assert.equal(installed.status, "installed");
	assert.match(installed.unit, /^pancode-gui-[a-f0-9]{12}$/);
	const written = JSON.parse(await readFile(shortcut, "utf8")) as { target: string; args: string };
	assert.ok(written.target.endsWith("conhost.exe") && written.args.includes("background open --directory"));
	assert.equal((await backgroundStatus(directory, svc.control, ready, "win32")).desktop, "installed");
	const upgradedEntry = join(root, "upgraded-server.js");
	await writeFile(upgradedEntry, "export {};\n");
	assert.equal(
		(
			await restartBackgroundIfIdle(
				directory,
				svc.control,
				ready,
				ready,
				{ node: process.execPath, entry: upgradedEntry, icon },
				"win32",
				runPs,
			)
		).status,
		"restarted",
	);
	assert.ok(JSON.parse(await readFile(shortcut, "utf8")).args.includes(upgradedEntry));
	assert.equal((await uninstallBackground(directory, svc.control, "win32", runPs)).status, "absent");
	await assert.rejects(stat(shortcut), { code: "ENOENT" });
	await assert.rejects(stat(directory), { code: "ENOENT" });
	assert.equal((await installBackground(directory, config, svc.control, ready, opts)).status, "installed");
	assert.equal((await uninstallBackground(directory, svc.control, "win32", runPs)).status, "absent");
});

test("explicit handover preserves a verified service identity and refuses active work", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-handover-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background");
	const oldRoot = join(root, "old-checkout");
	const newRoot = join(root, "release");
	await mkdir(oldRoot);
	await mkdir(newRoot);
	await writeFile(join(newRoot, "server.js"), "export {};\n");
	const config = { ...(await newBackgroundConfig(4343, launch, join(root, "desktop"))), packageRoot: oldRoot };
	const files = backgroundPaths(directory);
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${calls.includes("enable") ? files.unitFile : ""}\nActiveState=active`;
	};
	const ready = async () => ({ pancode: "0.6.0", idle: true, port: 7373 });
	await installBackground(directory, config, control, ready);
	const proposed = { ...config, packageRoot: newRoot, launch: { ...launch, entry: join(newRoot, "server.js") } };
	await assert.rejects(installBackground(directory, proposed, control, ready), /--handover/);
	await assert.rejects(
		installBackground(directory, proposed, control, ready, {
			handover: true,
			probe: async () => ({ pancode: "0.6.0", idle: false }),
		}),
		/active work/,
	);
	assert.equal((await readBackgroundConfig(files.config)).packageRoot, oldRoot);
	const changed = await installBackground(directory, proposed, control, ready, { handover: true, probe: ready });
	assert.equal(changed.origin, "http://127.0.0.1:7373");
	const saved = await readBackgroundConfig(files.config);
	assert.equal(saved.packageRoot, newRoot);
	assert.equal(saved.token, config.token);
	assert.equal(saved.port, 4343);
	assert.ok(calls.includes("restart"));
	assert.ok((await readFile(files.unitFile, "utf8")).includes(newRoot));
	await uninstallBackground(directory, control);
	assert.equal((await launcherStatus(config.desktopPrefix)).status, "absent");
});

test("opening after activation repins the service and restarts only idle work, including same-version rebuilds", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-open-current-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory);
	const config = await newBackgroundConfig(4317, launch, join(root, "desktop"));
	const calls: string[] = [];
	const control: typeof controlService = async (action) => {
		calls.push(action);
		return `FragmentPath=${(await stat(files.unitFile).catch(() => null)) ? files.unitFile : ""}\nActiveState=active\n`;
	};
	await installBackground(directory, config, control, async () => {});
	const newEntry = join(root, "new-server.ts");
	await writeFile(newEntry, "export {};\n");
	let idle = false;
	let running = "0.6.0";
	const ready = async () => ({ pancode: running, idle });
	calls.length = 0;
	await startCurrentBackground(directory, { ...launch, entry: newEntry }, control, ready);
	assert.equal((await readBackgroundConfig(files.config)).launch.entry, launch.entry);
	assert.ok(!calls.includes("restart"), "busy app keeps its executable until idle");
	idle = true;
	running = (await import("../server/pancode/http-shims.js")).getVersionInfo().pancode;
	calls.length = 0;
	await startCurrentBackground(directory, { ...launch, entry: newEntry }, control, ready);
	assert.equal((await readBackgroundConfig(files.config)).launch.entry, newEntry);
	assert.ok(calls.includes("restart"), "same-version rebuild is selected once idle");
	calls.length = 0;
	await startCurrentBackground(directory, launch, control, ready);
	assert.equal((await readBackgroundConfig(files.config)).launch.entry, launch.entry);
	assert.ok(calls.includes("restart"), "rollback opening selects the restored executable once idle");
});

test("every start of the background app draws a new launch token, so an earlier copy opens nothing", {
	timeout: 90_000,
}, async (t) => {
	// The app's build or the package's dist/gui/client; a fixture only when neither exists.
	const clientDir = fileURLToPath(new URL("../dist/client/", import.meta.url));
	const packaged = fileURLToPath(new URL("../../../dist/gui/client/index.html", import.meta.url));
	if (!(await stat(join(clientDir, "index.html")).catch(() => null)) && !(await stat(packaged).catch(() => null))) {
		await mkdir(clientDir, { recursive: true });
		await writeFile(join(clientDir, "index.html"), "<h1>Fixture client</h1>");
		t.after(() => rm(clientDir, { recursive: true, force: true }));
	}
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-rotate-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory);
	const port = await new Promise<number>((resolve) => {
		const probe = createServer().listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as AddressInfo;
			probe.close(() => resolve(port));
		});
	});
	const config = await newBackgroundConfig(port, launch, join(root, "desktop"));
	// The service manager, played here: start and restart run the unit's own command line.
	let app: ChildProcess | null = null;
	const stopApp = async () => {
		if (app && app.exitCode === null) {
			const exited = new Promise((resolve) => app?.once("exit", resolve));
			app.kill("SIGTERM");
			await exited;
		}
		app = null;
	};
	t.after(() => app?.kill("SIGKILL"));
	let enabled = false;
	const control: typeof controlService = async (action) => {
		if (action === "enable") enabled = true;
		if (action === "restart" || action === "stop") await stopApp();
		if (action === "start" || action === "restart")
			app ??= spawn(launch.node, ["--import", launch.loader, launch.entry, "--persistent", files.config], {
				stdio: "ignore",
			});
		return `FragmentPath=${enabled ? files.unitFile : ""}\nActiveState=${app ? "active" : "inactive"}\nUnitFileState=enabled\nMainPID=0\n`;
	};
	await installBackground(directory, config, control, async () => {});
	const unit = await stat(files.unitFile);
	const seen = [config.token];
	for (const open of [
		() => startBackground(directory, control),
		async () => (await restartBackground(directory, control)).url,
	]) {
		// The launcher finds the app with no operator step although the app replaced the token it read.
		assert.equal(await open(), `http://127.0.0.1:${port}/`);
		const token = (await readBackgroundConfig(files.config)).token;
		assert.ok(!seen.includes(token), "this start drew a new launch token");
		for (const earlier of seen)
			assert.equal(await findLocalServer(port, earlier), null, "an earlier token opens nothing");
		assert.ok(await findLocalServer(port, token));
		assert.equal((await backgroundStatus(directory, control, findLocalServer)).ready, true);
		seen.push(token);
	}
	await stopApp();
	assert.equal((await stat(files.unitFile)).mtimeMs, unit.mtimeMs, "the unit file is left alone");
	assert.equal((await stat(files.config)).mode & 0o777, 0o600);
});

test("token rotation publishes under a lock, so concurrent starts leave one token its manifest blesses", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-race-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory),
		lock = join(root, ".background.publish.lock");
	const config = await newBackgroundConfig(4317, launch, join(root, "desktop"));
	let enabled = false;
	const control: typeof controlService = async (action) => {
		if (action === "enable") enabled = true;
		return `FragmentPath=${enabled ? files.unitFile : ""}\nActiveState=inactive\nUnitFileState=enabled\nMainPID=0\n`;
	};
	await installBackground(directory, config, control, async () => {});
	// Another live start holds the lock: this rotation waits instead of interleaving its renames with it.
	await writeFile(lock, `${JSON.stringify(ownerIdentity())}\n`, { mode: 0o600 });
	let settled = false;
	const waiting = rotateBackgroundToken(files.config).finally(() => {
		settled = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 200));
	assert.equal(settled, false);
	assert.equal((await readBackgroundConfig(files.config)).token, config.token);
	await rm(lock);
	const released = await waiting;
	assert.equal((await readBackgroundConfig(files.config)).token, released.token);
	// A lock whose holder exited is taken over.
	const exited = spawn(process.execPath, ["-e", ""]);
	await new Promise((resolve) => exited.once("exit", resolve));
	assert.ok(exited.pid);
	await writeFile(lock, `${JSON.stringify({ ...ownerIdentity(), pid: exited.pid, birthToken: null })}\n`, {
		mode: 0o600,
	});
	const rotated = await Promise.all(Array.from({ length: 6 }, () => rotateBackgroundToken(files.config)));
	assert.ok(rotated.some((next) => next.token === config.token) === false);
	// Ownership still verifies: the next start rotates instead of refusing the setup.
	assert.ok(await rotateBackgroundToken(files.config));
	assert.deepEqual(
		(await readdir(root)).filter((name) => name.startsWith(".")),
		[],
		"no staging or lock is left behind",
	);
});

test("concurrent restarts serialize on the restart lock so the second waits until the first finishes", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-web-background-restart-lock-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background"),
		files = backgroundPaths(directory),
		config = await newBackgroundConfig(4326, launch, join(root, "desktop")),
		svc = fakeService(files.unitFile),
		ready = async () => ({ pancode: "0.9.9", idle: true }),
		events: string[] = [];
	await installBackground(directory, config, svc.control, ready);
	let second: ReturnType<typeof restartBackgroundIfIdle> | undefined;
	let callsBeforeSecond = 0;
	const firstResult = await restartBackground(directory, svc.control, async () => {
		events.push("first:ready");
		callsBeforeSecond = svc.calls.length;
		second = restartBackgroundIfIdle(
			directory,
			svc.control,
			async () => {
				events.push("second:ready");
				return ready();
			},
			async () => {
				events.push("second:probe");
				return events.includes("first:done") ? ready() : null;
			},
		);
		await new Promise((resolve) => setTimeout(resolve, 150));
		assert.deepEqual(events, ["first:ready"]);
		assert.equal(svc.calls.length, callsBeforeSecond);
		assert.ok((await readdir(root)).includes(".background.restart.lock"));
		events.push("first:done");
		return ready();
	});
	assert.deepEqual(firstResult, { url: "http://127.0.0.1:4326/", running: "0.9.9" });
	assert.deepEqual(await second, { status: "restarted", running: "0.9.9" });
	assert.deepEqual(events, ["first:ready", "first:done", "second:probe", "second:ready"]);
	assert.deepEqual(svc.calls.slice(callsBeforeSecond), ["show", "restart"]);
	assert.deepEqual(
		(await readdir(root)).filter((name) => name.startsWith(".")),
		[],
	);
});

test("doctor --fix (inspectBackground) repairs deleted Linux launch.sh/config.toml and missing/invalid Windows launchers while refusing tampered files (Slice 4)", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-bg-repair-slice4-"));
	t.after(() => rm(root, { recursive: true, force: true }));

	// 1. Linux repair: deleting launch.sh or config.toml flags unavailable and inspectBackground(fix=true) restores both.
	const linuxInstallRoot = join(root, "linux-install");
	const linuxVersionDir = join(linuxInstallRoot, "versions/0.9.9");
	const linuxEntry = join(linuxVersionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const linuxNode = join(linuxVersionDir, "bin/node");
	const linuxBin = join(root, "linux-bin/pancode");
	for (const d of [
		join(linuxVersionDir, "lib/node_modules/pancode/dist/gui"),
		join(linuxVersionDir, "bin"),
		join(root, "linux-bin"),
	]) {
		await mkdir(d, { recursive: true });
	}
	await writeFile(linuxEntry, "export {};\n");
	await writeFile(linuxNode, "#!/bin/sh\n");
	await chmod(linuxNode, 0o755);
	await writeFile(linuxBin, "#!/bin/sh\n");
	await chmod(linuxBin, 0o755);
	await writeFile(
		join(linuxInstallRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: linuxVersionDir,
			node: linuxNode,
			launcher: linuxBin,
		}),
	);
	const linuxLaunch = { node: linuxNode, entry: linuxEntry };
	const linuxDir = join(root, "linux-bg");
	const linuxPrefix = join(root, "linux-desktop");
	const linuxConfig = await newBackgroundConfig(4326, linuxLaunch, linuxPrefix);
	const linuxFiles = backgroundPaths(linuxDir, "linux");
	const linuxSvc = fakeService(linuxFiles.unitFile);
	const ready = async () => ({ pancode: "0.9.9", idle: true });
	await installBackground(linuxDir, linuxConfig, linuxSvc.control, ready, { platform: "linux" });
	const desktop = await launcherStatus(linuxPrefix, "linux");
	assert.equal(desktop.status, "installed");
	const desktopManifest = JSON.parse(await readFile(desktop.manifest, "utf8")) as {
		launch: { pantermLauncher?: string };
	};
	const launcherScript = desktopManifest.launch.pantermLauncher;
	assert.ok(launcherScript, "expected Linux pantermLauncher");
	const pantermCfg = join(launcherScript, "..", "config.toml");

	await rm(pantermCfg);
	assert.equal((await backgroundStatus(linuxDir, linuxSvc.control, ready, "linux", false)).desktop, "unavailable");
	const beforeLinuxFix = await inspectBackground(linuxDir, linuxLaunch, false, "linux", {
		control: linuxSvc.control,
		ready,
		waitReady: ready,
		wslOptions: { wsl: false },
	});
	assert.equal(beforeLinuxFix.find((row) => row.name === "GUI background")?.level, "warn");
	const afterLinuxFix = await inspectBackground(linuxDir, linuxLaunch, true, "linux", {
		control: linuxSvc.control,
		ready,
		waitReady: ready,
		wslOptions: { wsl: false },
	});
	assert.equal(afterLinuxFix.find((row) => row.name === "GUI background")?.repaired, true);
	assert.equal((await launcherStatus(linuxPrefix, "linux")).status, "installed");
	assert.ok(await stat(pantermCfg));
	assert.ok(await stat(launcherScript));

	await rm(launcherScript);
	assert.equal((await backgroundStatus(linuxDir, linuxSvc.control, ready, "linux", false)).desktop, "unavailable");
	const afterScriptFix = await inspectBackground(linuxDir, linuxLaunch, true, "linux", {
		control: linuxSvc.control,
		ready,
		waitReady: ready,
		wslOptions: { wsl: false },
	});
	assert.equal(afterScriptFix.find((row) => row.name === "GUI background")?.repaired, true);
	assert.equal((await launcherStatus(linuxPrefix, "linux")).status, "installed");
	assert.ok(await stat(launcherScript));

	// 2. Native Windows repair: missing PanCode.lnk and invalid windows.json repair cleanly; tampered PanCode.lnk is left alone.
	const winDir = join(root, "win-bg");
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	await mkdir(programs, { recursive: true });
	await mkdir(local, { recursive: true });
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const winLaunch = { node: process.execPath, entry: launch.entry, icon };
	const winConfig = await newBackgroundConfig(4327, winLaunch, programs);
	const winFiles = backgroundPaths(winDir, "win32");
	const winSvc = fakeService(winFiles.unitFile);
	const winRunPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_SHORTCUT_PATH) return await readFile(values.PANCODE_WIN_SHORTCUT_PATH, "utf8");
		if (values.PANCODE_WIN_MENU_PATH) {
			await writeFile(
				values.PANCODE_WIN_MENU_PATH,
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_MENU_ARGS }),
			);
		}
		return "";
	};
	const winFolders = [programs, "", local] as const;
	await installBackground(winDir, winConfig, winSvc.control, ready, {
		platform: "win32",
		windowsFolders: winFolders,
		runWindowsPowerShell: winRunPs,
	});
	const menuPath = join(programs, "PanCode.lnk");
	await rm(menuPath);
	assert.equal((await backgroundStatus(winDir, winSvc.control, ready, "win32")).windows, "missing");
	const winMissingFix = await inspectBackground(winDir, winLaunch, true, "win32", {
		control: winSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: winRunPs,
		windowsFolders: winFolders,
	});
	assert.equal(winMissingFix.find((row) => row.name === "GUI background")?.repaired, true);
	assert.ok(await stat(menuPath));

	await writeFile(join(winDir, "windows.json"), "{corrupt");
	assert.equal((await backgroundStatus(winDir, winSvc.control, ready, "win32")).windows, "invalid");
	const winInvalidFix = await inspectBackground(winDir, winLaunch, true, "win32", {
		control: winSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: winRunPs,
		windowsFolders: winFolders,
	});
	assert.equal(winInvalidFix.find((row) => row.name === "GUI background")?.repaired, true);
	assert.equal((await backgroundStatus(winDir, winSvc.control, ready, "win32")).windows, "installed");

	// A native launcher keeps its earlier upgrade behavior: a missing file is doctor's to repair, with no upgrade warning.
	await rm(menuPath);
	const nativeUpgrade = await restartBackgroundIfIdle(
		winDir,
		winSvc.control,
		ready,
		ready,
		winLaunch,
		"win32",
		winRunPs,
	);
	assert.equal("warning" in nativeUpgrade ? nativeUpgrade.warning : undefined, undefined);

	// Tampered PanCode.lnk must warn and never be overwritten by doctor --fix.
	await writeFile(menuPath, "user-hand-edited-lnk");
	const winTampered = await inspectBackground(winDir, winLaunch, true, "win32", {
		control: winSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: winRunPs,
		windowsFolders: winFolders,
	});
	const tamperRow = winTampered.find((row) => row.name === "GUI background");
	assert.equal(tamperRow?.level, "warn");
	assert.match(tamperRow?.detail ?? "", /modified/i);
	assert.doesNotMatch(tamperRow?.detail ?? "", /panterm|herdr|\brio\b/iu);
	assert.equal(await readFile(menuPath, "utf8"), "user-hand-edited-lnk");

	// 3. WSL repair: deleting WSL PanCode.lnk or launch.ps1 repairs cleanly via inspectBackground(fix=true); tampered PanCode.lnk warns.
	const wslDir = join(root, "wsl-bg");
	const wslDesktop = join(root, "wsl-desktop");
	const mountRoot = join(root, "wsl-mnt");
	const wslPrograms = join(mountRoot, "c", "Users", "dev", "Programs");
	const wslStartup = join(mountRoot, "c", "Users", "dev", "Startup");
	const wslLocal = join(mountRoot, "c", "Users", "dev", "Local");
	const wslPtExe = join(wslLocal, "PanCode", "PanTerm", "panterm.exe");
	for (const d of [wslPrograms, wslStartup, wslLocal, join(wslLocal, "PanCode", "PanTerm")]) {
		await mkdir(d, { recursive: true });
	}
	await writeFile(wslPtExe, "MZ-panterm");
	const wslLaunch = { node: process.execPath, entry: launch.entry, icon };
	const wslConfig = await newBackgroundConfig(4328, wslLaunch, wslDesktop);
	const wslFiles = backgroundPaths(wslDir, "linux");
	const wslSvc = fakeService(wslFiles.unitFile);
	const wslFolders = ["C:\\Users\\dev\\Programs", "C:\\Users\\dev\\Startup", "C:\\Users\\dev\\Local", ""] as const;
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	const resolveWsl = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	const wslRunPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_SHORTCUT_PATH) return await readFile(resolveWsl(values.PANCODE_WIN_SHORTCUT_PATH), "utf8");
		if (values.PANCODE_WIN_MENU_PATH) {
			await writeFile(
				resolveWsl(values.PANCODE_WIN_MENU_PATH),
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_MENU_ARGS }),
			);
		}
		if (values.PANCODE_WIN_STARTUP_PATH) {
			await writeFile(
				resolveWsl(values.PANCODE_WIN_STARTUP_PATH),
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_STARTUP_ARGS }),
			);
		}
		return "";
	};
	await installBackground(wslDir, wslConfig, wslSvc.control, ready, { platform: "linux" });
	await installWindowsLauncher(wslDir, { ...wslLaunch, background: wslDir }, wslFolders, "linux", wslRunPs, wslEnv, {
		mountRoot,
		wsl: true,
	});
	const wslMenu = join(wslPrograms, "PanCode.lnk");
	await rm(wslMenu);
	assert.equal((await backgroundStatus(wslDir, wslSvc.control, ready, "linux")).windows, "missing");
	const wslRepaired = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	assert.equal(wslRepaired.find((row) => row.name === "GUI background")?.repaired, true);
	assert.ok(await stat(wslMenu));
	assert.equal((await backgroundStatus(wslDir, wslSvc.control, ready, "linux")).windows, "installed");
	await writeFile(wslMenu, "tampered-wsl-lnk");
	const wslTampered = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	assert.equal(wslTampered.find((row) => row.name === "GUI background")?.level, "warn");
	assert.equal(await readFile(wslMenu, "utf8"), "tampered-wsl-lnk");
});

test("doctor --fix (inspectBackground) still repairs Linux config.toml when Windows PanCode.lnk is modified, handed to a live sibling, or windows.json is unreadable", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-bg-decoupled-repair-"));
	const windowsJsonPath = join(root, "wsl-bg", "windows.json");
	t.after(async () => {
		await chmod(windowsJsonPath, 0o600).catch(() => {});
		await rm(root, { recursive: true, force: true });
	});

	// Build an installer-backed Linux launch so linuxDesktopEntryConfig writes launch.sh + panterm/config.toml.
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.9");
	const entry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const nodeBin = join(versionDir, "bin/node");
	const launcherBin = join(root, "bin/pancode");
	for (const d of [join(versionDir, "lib/node_modules/pancode/dist/gui"), join(versionDir, "bin"), join(root, "bin")]) {
		await mkdir(d, { recursive: true });
	}
	await writeFile(entry, "export {};\n");
	await writeFile(nodeBin, "#!/bin/sh\n");
	await chmod(nodeBin, 0o755);
	await writeFile(launcherBin, "#!/bin/sh\n");
	await chmod(launcherBin, 0o755);
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: nodeBin,
			launcher: launcherBin,
		}),
	);

	const mountRoot = join(root, "mnt");
	const wslPrograms = join(mountRoot, "c", "Users", "dev", "Programs");
	const wslStartup = join(mountRoot, "c", "Users", "dev", "Startup");
	const wslLocal = join(mountRoot, "c", "Users", "dev", "Local");
	for (const d of [wslPrograms, wslStartup, wslLocal, join(wslLocal, "PanCode", "PanTerm")]) {
		await mkdir(d, { recursive: true });
	}
	await writeFile(join(wslLocal, "PanCode", "PanTerm", "panterm.exe"), "MZ-panterm");

	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const wslLaunch = { node: nodeBin, entry, icon };
	const wslDir = join(root, "wsl-bg");
	const wslDesktop = join(root, "wsl-desktop");
	const wslConfig = await newBackgroundConfig(4331, wslLaunch, wslDesktop);
	const wslFiles = backgroundPaths(wslDir, "linux");
	const wslSvc = fakeService(wslFiles.unitFile);
	const ready = async () => ({ pancode: "0.9.9", idle: true });
	const wslFolders = ["C:\\Users\\dev\\Programs", "C:\\Users\\dev\\Startup", "C:\\Users\\dev\\Local", ""] as const;
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	const resolveWsl = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	let psCalls = 0;
	const wslRunPs = async (_script: string, values: Record<string, string> = {}) => {
		psCalls += 1;
		if (values.PANCODE_WIN_SHORTCUT_PATH) return await readFile(resolveWsl(values.PANCODE_WIN_SHORTCUT_PATH), "utf8");
		if (values.PANCODE_WIN_MENU_PATH) {
			await writeFile(
				resolveWsl(values.PANCODE_WIN_MENU_PATH),
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_MENU_ARGS }),
			);
		}
		if (values.PANCODE_WIN_STARTUP_PATH) {
			await writeFile(
				resolveWsl(values.PANCODE_WIN_STARTUP_PATH),
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_STARTUP_ARGS }),
			);
		}
		return "";
	};

	await installBackground(wslDir, wslConfig, wslSvc.control, ready, { platform: "linux" });
	await installWindowsLauncher(wslDir, { ...wslLaunch, background: wslDir }, wslFolders, "linux", wslRunPs, wslEnv, {
		mountRoot,
		wsl: true,
	});
	const desktopBefore = await launcherStatus(wslDesktop, "linux");
	assert.equal(desktopBefore.status, "installed");
	const desktopManifest = JSON.parse(await readFile(desktopBefore.manifest, "utf8")) as {
		launch: { pantermLauncher?: string };
	};
	assert.ok(desktopManifest.launch.pantermLauncher);
	const linuxPantermCfg = join(desktopManifest.launch.pantermLauncher, "..", "config.toml");
	const wslMenu = join(wslPrograms, "PanCode.lnk");
	const originalMenuBytes = await readFile(wslMenu);
	const originalOwnerPath = join(wslLocal, "pancode", "gui", "menu-owner.json");
	const originalOwnerBytes = await readFile(originalOwnerPath);

	// 1. Modified PanCode.lnk + missing Linux config.toml: Linux config.toml is repaired, tampered .lnk is untouched.
	await writeFile(wslMenu, "user-hand-edited-lnk");
	await rm(linuxPantermCfg);
	const callsBeforeModified = psCalls;
	const modifiedRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	const modifiedRow = modifiedRows.find((row) => row.name === "GUI background");
	assert.equal(modifiedRow?.repaired, true);
	assert.equal(modifiedRow?.level, "warn");
	assert.match(modifiedRow?.detail ?? "", /modified/i);
	assert.doesNotMatch(modifiedRow?.detail ?? "", /panterm|herdr|\brio\b/iu);
	assert.equal((await launcherStatus(wslDesktop, "linux")).status, "installed");
	assert.ok(await stat(linuxPantermCfg), "Linux panterm config.toml should be restored");
	assert.equal(await readFile(wslMenu, "utf8"), "user-hand-edited-lnk", "modified PanCode.lnk must stay untouched");
	assert.equal(psCalls, callsBeforeModified, "Windows launcher write must be skipped when modified");

	// 2. Start Menu shortcut handed to a live sibling install + missing Linux config.toml: repairs Linux without stealing PanCode.lnk.
	const siblingId = "0011223344556677";
	const siblingDir = join(wslLocal, "pancode", "gui", siblingId);
	await mkdir(siblingDir, { recursive: true });
	await writeFile(join(siblingDir, "open.ps1"), "# live sibling\n");
	const siblingMenuBytes = Buffer.from("sibling-owned-panCode-lnk");
	await writeFile(wslMenu, siblingMenuBytes);
	const siblingOwner = `${JSON.stringify(
		{
			v: 1,
			owner: "pancode-gui-windows",
			id: siblingId,
			mode: "wsl",
			menuSha256: createHash("sha256").update(siblingMenuBytes).digest("hex"),
		},
		null,
		2,
	)}\n`;
	await writeFile(originalOwnerPath, siblingOwner);
	await rm(linuxPantermCfg);
	// Also delete a WSL launcher script so status.windows is "missing" — proving the live-sibling guard itself stops takeover.
	const wslManifest = JSON.parse(await readFile(windowsJsonPath, "utf8")) as { appLocalDirectory?: string };
	assert.ok(wslManifest.appLocalDirectory);
	await rm(join(wslManifest.appLocalDirectory, "launch.ps1"));
	const callsBeforeSibling = psCalls;
	const siblingRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	const siblingRow = siblingRows.find((row) => row.name === "GUI background");
	assert.equal(siblingRow?.repaired, true);
	assert.equal(siblingRow?.level, undefined);
	assert.ok(await stat(linuxPantermCfg), "Linux config.toml should be restored while sibling owns PanCode.lnk");
	assert.deepEqual(await readFile(wslMenu), siblingMenuBytes, "sibling PanCode.lnk must stay untouched");
	assert.equal(await readFile(originalOwnerPath, "utf8"), siblingOwner, "menu-owner.json must remain owned by sibling");
	assert.equal(psCalls, callsBeforeSibling, "installWindowsLauncher must not run when shortcut belongs to live sibling");

	// 2b. Invalid windows.json while live sibling still claims PanCode.lnk: Linux repair skips installWindowsLauncher via direct menu-owner check.
	const savedValidManifest = await readFile(windowsJsonPath, "utf8");
	await writeFile(windowsJsonPath, "{corrupt");
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "invalid");
	await rm(linuxPantermCfg);
	const callsBeforeInvalidSibling = psCalls;
	const invalidSiblingRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	assert.equal(invalidSiblingRows.find((row) => row.name === "GUI background")?.repaired, true);
	assert.ok(
		await stat(linuxPantermCfg),
		"Linux config.toml should be repaired when windows.json is invalid under sibling",
	);
	assert.deepEqual(
		await readFile(wslMenu),
		siblingMenuBytes,
		"sibling PanCode.lnk must stay untouched with invalid windows.json",
	);
	assert.equal(await readFile(originalOwnerPath, "utf8"), siblingOwner);
	assert.equal(
		psCalls,
		callsBeforeInvalidSibling,
		"invalid windows.json must not call installWindowsLauncher under live sibling",
	);

	// 2c. Invalid windows.json when PowerShell folder lookup fails: ownership is unknown, so Linux repair skips installWindowsLauncher.
	let failedFolderCalls = 0;
	const failingFoldersPs = async () => {
		failedFolderCalls += 1;
		throw new Error("powershell folder lookup failed");
	};
	assert.equal(
		await windowsMenuOwnedBySibling(wslDir, {
			platform: "linux",
			runPs: failingFoldersPs,
			env: wslEnv,
			wslOptions: { mountRoot, wsl: true },
		}),
		"unknown",
	);
	failedFolderCalls = 0;
	await rm(linuxPantermCfg);
	const unknownOwnerRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: failingFoldersPs,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	const unknownOwnerRow = unknownOwnerRows.find((row) => row.name === "GUI background");
	assert.equal(unknownOwnerRow?.repaired, true);
	assert.equal(unknownOwnerRow?.level, "warn");
	assert.match(unknownOwnerRow?.detail ?? "", /ownership could not be checked/i);
	assert.doesNotMatch(unknownOwnerRow?.detail ?? "", /panterm|herdr|\brio\b/iu);
	assert.equal(failedFolderCalls, 1, "must only attempt the folder check, never installWindowsLauncher");
	assert.ok(await stat(linuxPantermCfg), "Linux config.toml should still be repaired when Windows owner is unknown");
	assert.deepEqual(await readFile(wslMenu), siblingMenuBytes);
	assert.equal(await readFile(originalOwnerPath, "utf8"), siblingOwner);

	await writeFile(windowsJsonPath, savedValidManifest);

	// 3. Unreadable windows.json (EACCES, symlink, oversized): doctor reports warning without throwing and never repairs windows.json, while still repairing Linux config.toml.
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		await writeFile(wslMenu, originalMenuBytes);
		await writeFile(originalOwnerPath, originalOwnerBytes);
		const savedWindowsJson = await readFile(windowsJsonPath, "utf8");
		await chmod(windowsJsonPath, 0o000);
		await rm(linuxPantermCfg);
		const callsBeforeEacces = psCalls;
		const eaccesRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
			control: wslSvc.control,
			ready,
			waitReady: ready,
			runWindowsPowerShell: wslRunPs,
			windowsFolders: wslFolders,
			env: wslEnv,
			wslOptions: { mountRoot, wsl: true },
		});
		const eaccesRow = eaccesRows.find((row) => row.name === "GUI background");
		assert.equal(eaccesRow?.repaired, true);
		assert.equal(eaccesRow?.level, "warn");
		assert.match(eaccesRow?.detail ?? "", /unreadable/i);
		assert.doesNotMatch(eaccesRow?.detail ?? "", /panterm|herdr|\brio\b/iu);
		assert.ok(await stat(linuxPantermCfg), "Linux config.toml should still be repaired when windows.json is unreadable");
		assert.equal(psCalls, callsBeforeEacces, "unreadable windows.json must not trigger Windows launcher repair");
		await chmod(windowsJsonPath, 0o600);
		assert.equal(
			await readFile(windowsJsonPath, "utf8"),
			savedWindowsJson,
			"unreadable windows.json must not be modified",
		);
	}

	// 3b. Symlinked and oversized (> 1 MiB) windows.json are also classified as unreadable (never crash doctor, never overwrite).
	const decoyTarget = join(root, "decoy-windows.json");
	await writeFile(decoyTarget, savedValidManifest);
	await rm(windowsJsonPath);
	await symlink(decoyTarget, windowsJsonPath);
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "unreadable");
	await writeFile(wslMenu, siblingMenuBytes);
	await writeFile(originalOwnerPath, siblingOwner);
	assert.equal(
		await windowsMenuOwnedBySibling(wslDir, {
			platform: "linux",
			folders: wslFolders,
			runPs: wslRunPs,
			env: wslEnv,
			wslOptions: { mountRoot, wsl: true },
		}),
		"sibling",
		"direct menu-owner check still sees live sibling when windows.json is unreadable",
	);
	await rm(linuxPantermCfg);
	const callsBeforeSymlink = psCalls;
	const symlinkRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	const symlinkRow = symlinkRows.find((row) => row.name === "GUI background");
	assert.equal(symlinkRow?.repaired, true);
	assert.equal(symlinkRow?.level, "warn");
	assert.match(symlinkRow?.detail ?? "", /unreadable/i);
	assert.ok(await stat(linuxPantermCfg));
	assert.equal(psCalls, callsBeforeSymlink);

	await rm(windowsJsonPath);
	await writeFile(windowsJsonPath, Buffer.alloc(1_048_577, 0x20));
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "unreadable");
	await rm(linuxPantermCfg);
	const callsBeforeOversized = psCalls;
	const oversizedRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	const oversizedRow = oversizedRows.find((row) => row.name === "GUI background");
	assert.equal(oversizedRow?.repaired, true);
	assert.equal(oversizedRow?.level, "warn");
	assert.match(oversizedRow?.detail ?? "", /unreadable/i);
	assert.ok(await stat(linuxPantermCfg));
	assert.equal(psCalls, callsBeforeOversized);

	// 3c. Valid windows.json + unreadable menu-owner.json (symlink) reports unreadable instead of throwing, and still repairs Linux config.toml.
	await writeFile(windowsJsonPath, savedValidManifest);
	await writeFile(wslMenu, originalMenuBytes);
	const ownerDecoy = join(root, "decoy-menu-owner.json");
	await writeFile(ownerDecoy, originalOwnerBytes);
	await rm(originalOwnerPath);
	await symlink(ownerDecoy, originalOwnerPath);
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "unreadable");
	await rm(linuxPantermCfg);
	const callsBeforeUnreadableOwner = psCalls;
	const unreadableOwnerRows = await inspectBackground(wslDir, wslLaunch, true, "linux", {
		control: wslSvc.control,
		ready,
		waitReady: ready,
		runWindowsPowerShell: wslRunPs,
		windowsFolders: wslFolders,
		env: wslEnv,
		wslOptions: { mountRoot, wsl: true },
	});
	const unreadableOwnerRow = unreadableOwnerRows.find((row) => row.name === "GUI background");
	assert.equal(unreadableOwnerRow?.repaired, true);
	assert.equal(unreadableOwnerRow?.level, "warn");
	assert.match(unreadableOwnerRow?.detail ?? "", /unreadable/i);
	assert.doesNotMatch(unreadableOwnerRow?.detail ?? "", /panterm|herdr|\brio\b/iu);
	assert.ok(await stat(linuxPantermCfg));
	assert.equal(psCalls, callsBeforeUnreadableOwner);
});

test("upgrade and doctor --fix rewrite a WSL Start Menu launcher this build would write differently and leave a current one alone", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-bg-win-current-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const versionDir = join(root, "install", "versions/0.9.9");
	const entry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const nodeBin = join(versionDir, "bin/node");
	const launcherBin = join(root, "bin/pancode");
	for (const d of [join(versionDir, "lib/node_modules/pancode/dist/gui"), join(versionDir, "bin"), join(root, "bin")])
		await mkdir(d, { recursive: true });
	await writeFile(entry, "export {};\n");
	for (const bin of [nodeBin, launcherBin]) {
		await writeFile(bin, "#!/bin/sh\n");
		await chmod(bin, 0o755);
	}
	await writeFile(
		join(root, "install", "install.json"),
		JSON.stringify({ schema: 3, kind: "pancode-installer", current: versionDir, node: nodeBin, launcher: launcherBin }),
	);
	const mountRoot = join(root, "mnt");
	const user = join(mountRoot, "c", "Users", "dev");
	for (const d of ["Programs", "Startup", join("Local", "PanCode", "PanTerm")])
		await mkdir(join(user, d), { recursive: true });
	await writeFile(join(user, "Local", "PanCode", "PanTerm", "panterm.exe"), "MZ-panterm");
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const wslLaunch = { node: nodeBin, entry, icon };
	const wslDir = join(root, "wsl-bg");
	const wslConfig = await newBackgroundConfig(4332, wslLaunch, join(root, "wsl-desktop"));
	const wslSvc = fakeService(backgroundPaths(wslDir, "linux").unitFile);
	const ready = async () => ({ pancode: "0.9.9", idle: true });
	const wslFolders = ["C:\\Users\\dev\\Programs", "C:\\Users\\dev\\Startup", "C:\\Users\\dev\\Local", ""] as const;
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	const resolveWsl = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	// Stands in for WScript.Shell: a shortcut file holds the fields PowerShell was given.
	const wslRunPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) {
			const { PANCODE_WIN_TARGET: target, PANCODE_WIN_MENU_ARGS: args, PANCODE_WIN_MENU_STYLE: style } = values;
			const fields = { target, args, style, appId: values.PANCODE_WIN_APP_ID, icon: values.PANCODE_WIN_ICON };
			await writeFile(resolveWsl(values.PANCODE_WIN_MENU_PATH), JSON.stringify(fields));
		}
		if (values.PANCODE_WIN_STARTUP_PATH) await writeFile(resolveWsl(values.PANCODE_WIN_STARTUP_PATH), "startup");
		return "";
	};
	const launch = { ...wslConfig.launch, background: wslDir };
	await installBackground(wslDir, wslConfig, wslSvc.control, ready, { platform: "linux" });
	await installWindowsLauncher(wslDir, launch, wslFolders, "linux", wslRunPs, wslEnv, { mountRoot, wsl: true });

	const manifestPath = join(wslDir, "windows.json");
	type Manifest = { appDirectory: string; appLocalDirectory: string; files: Array<{ path: string; sha256: string }> };
	const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
	const menu = join(user, "Programs", "PanCode.lnk");
	const cfg = join(manifest.appLocalDirectory, "panterm", "config.toml");
	const launchScript = join(manifest.appLocalDirectory, "launch.ps1");
	const currentCfg = await readFile(cfg, "utf8");
	const currentLaunchScript = await readFile(launchScript, "utf8");
	const status = () => windowsLauncherStatus(wslDir, "linux", true, launch, wslEnv);
	const upgrade = (runPs = wslRunPs) =>
		restartBackgroundIfIdle(wslDir, wslSvc.control, ready, ready, wslLaunch, "linux", runPs, wslFolders, wslEnv, {
			mountRoot,
			wsl: true,
		});
	const doctor = async (fix: boolean) =>
		(
			await inspectBackground(wslDir, wslLaunch, fix, "linux", {
				control: wslSvc.control,
				ready,
				waitReady: ready,
				runWindowsPowerShell: wslRunPs,
				windowsFolders: wslFolders,
				env: wslEnv,
				wslOptions: { mountRoot, wsl: true },
			})
		).find((row) => row.name === "GUI background");
	const warningOf = (result: object) =>
		"warning" in result && typeof result.warning === "string" ? result.warning : undefined;
	const menuFile = async () => (await stat(menu)).ino;
	/** Leave the owned, hash-verified launcher as an earlier build wrote it. */
	const earlierBuild = async (change: { file: string; text: string } | { launch: unknown }) => {
		const record = JSON.parse(await readFile(manifestPath, "utf8")) as Manifest;
		if ("launch" in change) {
			await writeFile(manifestPath, JSON.stringify({ ...record, launch: change.launch }));
			return;
		}
		await writeFile(change.file, change.text);
		const sha256 = createHash("sha256").update(change.text).digest("hex");
		const files = record.files.map((file) => (file.path === change.file ? { ...file, sha256 } : file));
		await writeFile(manifestPath, JSON.stringify({ ...record, files }));
	};
	const assertCurrent = async () => {
		const shortcut = JSON.parse(await readFile(menu, "utf8")) as Record<string, string>;
		assert.equal(shortcut.target, "C:\\Users\\dev\\Local\\PanCode\\PanTerm\\panterm.exe");
		assert.equal(shortcut.args?.replaceAll('"', ""), `--config-dir ${manifest.appDirectory}\\panterm`);
		assert.equal(shortcut.style, "1");
		assert.equal(shortcut.appId, "dev.pancode.PanCode");
		assert.match(shortcut.icon ?? "", /^C:\\Users\\dev\\Local\\pancode\\gui\\[a-f0-9]{16}\\pancode-[a-f0-9]{8}\.ico,0$/u);
		assert.equal(await readFile(cfg, "utf8"), currentCfg);
		assert.equal(await readFile(launchScript, "utf8"), currentLaunchScript);
		assert.equal(await status(), "installed");
	};
	assert.match(currentCfg, /PANCODE_LAUNCHER_WINDOW=1/u);
	await assertCurrent();

	// A current launcher: neither an upgrade nor doctor --fix replaces the shortcut.
	const written = await menuFile();
	assert.equal(warningOf(await upgrade()), undefined);
	assert.equal((await doctor(true))?.repaired, undefined);
	assert.equal(await menuFile(), written);

	// A shortcut an earlier template wrote (another description, style or app id) reads stale and is rewritten.
	await earlierBuild({ launch: "0".repeat(64) });
	assert.equal(await status(), "stale");
	assert.equal(warningOf(await upgrade()), undefined);
	assert.notEqual(await menuFile(), written);
	await assertCurrent();

	// The operator's 12-07 launcher: PanTerm settings without PANCODE_LAUNCHER_WINDOW=1.
	const earlierCfg = currentCfg.replace('"PANCODE_LAUNCHER_WINDOW=1", ', "");
	assert.notEqual(earlierCfg, currentCfg);
	await earlierBuild({ file: cfg, text: earlierCfg });
	assert.equal(await status(), "stale");
	assert.match((await doctor(false))?.detail ?? "", /run `pancode doctor --fix`/u);
	// A refresh that fails is a warning, rolls its writes back and stays stale for the next try.
	const failed = await upgrade(async () => {
		throw new Error("powershell unavailable");
	});
	assert.match(warningOf(failed) ?? "", /powershell unavailable/u);
	assert.equal(await readFile(cfg, "utf8"), earlierCfg);
	assert.equal(await status(), "stale");
	assert.equal((await doctor(true))?.repaired, true);
	await assertCurrent();

	// With the Windows drive unmounted the upgrade and doctor --fix warn instead of skipping in silence or throwing.
	await rename(join(mountRoot, "c"), join(mountRoot, "unmounted"));
	assert.match(warningOf(await upgrade()) ?? "", /not mounted/u);
	const unmounted = await doctor(true);
	assert.match(unmounted?.detail ?? "", /not mounted/u);
	assert.equal(unmounted?.repaired, undefined);
	await rename(join(mountRoot, "unmounted"), join(mountRoot, "c"));
	await assertCurrent();

	// A file the user edited stays theirs.
	const edited = `${currentCfg}# mine\n`;
	await writeFile(cfg, edited);
	assert.equal(await status(), "modified");
	await upgrade();
	assert.equal((await doctor(true))?.level, "warn");
	assert.equal(await readFile(cfg, "utf8"), edited);
	// A record whose launch key is missing or malformed is still held to its file hashes.
	await earlierBuild({ launch: 42 });
	assert.equal(await status(), "modified");
	await doctor(true);
	assert.equal(await readFile(cfg, "utf8"), edited);
});
