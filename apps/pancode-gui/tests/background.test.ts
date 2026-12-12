// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { backgroundCapability } from "../contracts/launch-capability.js";
import {
	background,
	backgroundStatus,
	installBackground,
	startBackground,
	stopBackground,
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
import { launcherStatus } from "../server/launcher/install.js";
import {
	agentCopy,
	launchdCalls,
	launchdStatus,
	parseTaskSpec,
	taskScript,
	taskStatus,
	windowsArgument,
} from "../server/launcher/service-model.js";
import { serverOptions } from "../server/options.js";
import { type controlService, serviceCommand } from "../server/process-policy.js";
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
