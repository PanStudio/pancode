// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { installBackground } from "../server/launcher/background.js";
import { backgroundPaths, newBackgroundConfig } from "../server/launcher/background-config.js";
import { installLauncher, launcherStatus } from "../server/launcher/install.js";
import { ownedLoginEntry, syncWindowSettings } from "../server/launcher/login-entry.js";
import { prepareGuiUninstall } from "../server/launcher/uninstall.js";
import { installWindowsLauncher, windowsToWsl } from "../server/launcher/windows.js";
import { isolatePancodeEnvForTest } from "./harness/scratch-home.js";

beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-gui-uninstall-"));

const launch = {
	node: process.execPath,
	loader: fileURLToPath(import.meta.resolve("tsx")),
	entry: fileURLToPath(new URL("../server/main.ts", import.meta.url)),
};

test("root cleanup previews without mutation and stops the owned service before removing its identity", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state"),
		desktopPrefix = join(root, "desktop"),
		directory = join(stateDir, "gui/background");
	const config = await newBackgroundConfig(4317, launch, desktopPrefix);
	const files = backgroundPaths(directory),
		calls: string[] = [];
	let failDisable = false;
	const control = async (action: string) => {
		calls.push(action);
		if (action === "disable") {
			assert.ok(await readFile(files.config));
			if (failDisable) throw new Error("fixture stop failure");
		}
		return "";
	};
	await installBackground(directory, config, control, async () => {});
	const options = { stateDir, desktopPrefix, packageRoot: config.packageRoot };
	const start = calls.length;
	const plan = await prepareGuiUninstall(options, control);
	assert.deepEqual(
		plan.items.map((item) => item.label),
		["Background service", "Desktop launcher"],
	);
	assert.ok(calls.slice(start).every((action) => action === "show"));
	const unit = await readFile(files.unitFile, "utf8");
	await writeFile(files.unitFile, `${unit}# operator change\n`);
	await assert.rejects(plan.remove(), /ownership/);
	await writeFile(files.unitFile, unit);
	failDisable = true;
	await assert.rejects(plan.remove(), /fixture stop failure/);
	assert.ok(await readFile(files.config));
	assert.equal((await launcherStatus(desktopPrefix)).status, "installed");
	failDisable = false;
	await plan.remove();
	assert.equal((await launcherStatus(desktopPrefix)).status, "absent");
	await assert.rejects(readFile(files.manifest), { code: "ENOENT" });
	assert.deepEqual((await prepareGuiUninstall(options, control)).items, []);
});

test("root cleanup preserves changed and foreign desktop entries, and discovers a custom background directory", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-custom-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const desktopPrefix = join(root, "desktop"),
		directory = join(root, "custom-background");
	const config = await newBackgroundConfig(4317, launch, desktopPrefix);
	const options = { stateDir: join(root, "state"), desktopPrefix, packageRoot: config.packageRoot };
	await installLauncher(desktopPrefix, launch);
	const desktop = await launcherStatus(desktopPrefix),
		entry = await readFile(desktop.entry, "utf8");
	await writeFile(desktop.entry, `${entry}# custom\n`);
	await assert.rejects(prepareGuiUninstall(options), /ownership/);
	await writeFile(desktop.entry, entry);
	const foreign = await prepareGuiUninstall({ ...options, packageRoot: root });
	assert.deepEqual(foreign.foreign, [{ label: "Desktop launcher", path: desktop.entry }]);
	assert.ok(!foreign.items.some((item) => item.label === "Desktop launcher"));
	await foreign.remove();
	assert.equal(await readFile(desktop.entry, "utf8"), entry);
	await (await prepareGuiUninstall(options)).remove();
	await installBackground(
		directory,
		config,
		async () => "",
		async () => {},
	);
	const plan = await prepareGuiUninstall(options, async () => "");
	assert.ok(plan.items.some((item) => item.path === directory));
	await plan.remove();
	assert.equal((await launcherStatus(desktopPrefix)).status, "absent");
});

test("state reset preserves an independent desktop launcher", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-reset-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const desktopPrefix = join(root, "desktop");
	await installLauncher(desktopPrefix, launch);
	const before = await launcherStatus(desktopPrefix);
	const content = await readFile(before.entry, "utf8");
	const plan = await prepareGuiUninstall({
		stateDir: join(root, "state"),
		desktopPrefix,
		packageRoot: root,
		backgroundOnly: true,
	});
	assert.deepEqual(plan.items, []);
	await plan.remove();
	assert.equal((await launcherStatus(desktopPrefix)).status, "installed");
	assert.equal(await readFile(before.entry, "utf8"), content);
});

function fakeService(unitFile: string) {
	let active = false;
	const control = async (action: string) => {
		if (action === "enable") active = true;
		if (action === "disable") active = false;
		return `FragmentPath=${active ? unitFile : ""}\nActiveState=${active ? "active" : "inactive"}\n`;
	};
	return { control, isActive: () => active };
}

test("macOS uninstall and reset remove LaunchAgent and hash-verified PanCode.app so reinstall succeeds", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-macos-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state"),
		appsDir = join(root, "Applications"),
		directory = join(stateDir, "gui/background"),
		appPath = join(appsDir, "PanCode.app");
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: launch.entry }, appsDir);
	const files = backgroundPaths(directory, "darwin");
	const svc = fakeService(files.unitFile);
	await installBackground(directory, config, svc.control, async () => {}, { platform: "darwin" });
	const options = { stateDir, desktopPrefix: appsDir, packageRoot: config.packageRoot };
	const expected = [
		{ label: "Background service", path: directory },
		{ label: "Desktop launcher", path: appPath },
	];
	const plan = await prepareGuiUninstall(options, svc.control, "darwin");
	assert.deepEqual(plan.items, expected);
	const scriptPath = join(appPath, "Contents/MacOS/PanCode");
	const originalScript = await readFile(scriptPath, "utf8");
	await writeFile(scriptPath, `${originalScript}# edited\n`);
	await assert.rejects(plan.remove(), /ownership/);
	assert.equal(svc.isActive(), true);
	await writeFile(scriptPath, originalScript);
	await plan.remove();
	assert.equal(svc.isActive(), false);
	await assert.rejects(readFile(scriptPath), { code: "ENOENT" });
	await assert.rejects(readFile(files.manifest), { code: "ENOENT" });
	assert.deepEqual((await prepareGuiUninstall(options, svc.control, "darwin")).items, []);
	await installBackground(directory, config, svc.control, async () => {}, { platform: "darwin" });
	const resetPlan = await prepareGuiUninstall({ ...options, backgroundOnly: true }, svc.control, "darwin");
	assert.deepEqual(resetPlan.items, expected);
	await resetPlan.remove();
	assert.equal(svc.isActive(), false);
	await assert.rejects(readFile(scriptPath), { code: "ENOENT" });
	await installLauncher(appsDir, { node: process.execPath, entry: launch.entry }, "darwin", directory);
	await assert.rejects(
		prepareGuiUninstall(
			{ stateDir, desktopPrefix: root, packageRoot: root, backgroundOnly: true },
			svc.control,
			"darwin",
		),
		/another installation/,
	);
	const standaloneReset = await prepareGuiUninstall({ ...options, backgroundOnly: true }, svc.control, "darwin");
	assert.deepEqual(standaloneReset.items, [{ label: "Desktop launcher", path: appPath }]);
	await standaloneReset.remove();
	await assert.rejects(readFile(scriptPath), { code: "ENOENT" });
});

test("Windows uninstall removes Task Scheduler task and hash-verified Start Menu shortcut", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-win-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state"),
		programs = join(root, "Programs"),
		directory = join(stateDir, "gui/background"),
		shortcut = join(programs, "PanCode.lnk");
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: launch.entry, icon }, programs);
	const files = backgroundPaths(directory, "win32");
	const svc = fakeService(files.unitFile);
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, "shortcut-bytes");
		return "";
	};
	await installBackground(directory, config, svc.control, async () => {}, {
		platform: "win32",
		windowsFolders: [programs, "", join(root, "Local")],
		runWindowsPowerShell: runPs,
	});
	const plan = await prepareGuiUninstall(
		{ stateDir, desktopPrefix: programs, packageRoot: config.packageRoot },
		svc.control,
		"win32",
		runPs,
	);
	assert.deepEqual(plan.items, [
		{ label: "Background service", path: directory },
		{ label: "Desktop launcher", path: shortcut },
	]);
	await writeFile(shortcut, "tampered");
	await assert.rejects(plan.remove(), /changed/);
	assert.equal(svc.isActive(), true);
	await writeFile(shortcut, "shortcut-bytes");
	await plan.remove();
	assert.equal(svc.isActive(), false);
	await assert.rejects(readFile(shortcut), { code: "ENOENT" });
	await assert.rejects(readFile(files.manifest), { code: "ENOENT" });
});

test("WSL GUI uninstall previews and removes Start Menu shortcut while leaving Windows embedded terminal copy to CLI uninstall", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-wsl-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state");
	const desktopPrefix = join(root, "desktop");
	const directory = join(stateDir, "gui/background");
	const mountRoot = join(root, "mnt");
	const winDrive = join(mountRoot, "c");
	const programsLocal = join(winDrive, "Users", "dev", "Programs");
	const startupLocal = join(winDrive, "Users", "dev", "Startup");
	const localLocal = join(winDrive, "Users", "dev", "Local");
	const ptDir = join(localLocal, "PanCode", "PanTerm");
	for (const d of [programsLocal, startupLocal, localLocal, ptDir]) await mkdir(d, { recursive: true });
	await writeFile(join(ptDir, "panterm.exe"), Buffer.from("MZ-panterm-wsl"));

	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const wslLaunch = { ...launch, icon };
	const config = await newBackgroundConfig(4317, wslLaunch, desktopPrefix);
	const files = backgroundPaths(directory, "linux");
	const svc = fakeService(files.unitFile);
	const resolvePath = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(resolvePath(values.PANCODE_WIN_MENU_PATH), "wsl-menu-lnk");
		if (values.PANCODE_WIN_STARTUP_PATH) await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "wsl-startup-lnk");
		return "";
	};
	await installBackground(directory, config, svc.control, async () => {}, { platform: "linux" });
	await installWindowsLauncher(
		directory,
		{ ...wslLaunch, background: directory },
		["C:\\Users\\dev\\Programs", "C:\\Users\\dev\\Startup", "C:\\Users\\dev\\Local", ""],
		"linux",
		runPs,
		{ WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" },
		{ mountRoot, wsl: true },
	);

	const options = { stateDir, desktopPrefix, packageRoot: config.packageRoot };
	const plan = await prepareGuiUninstall(options, svc.control, "linux", runPs);
	assert.deepEqual(
		plan.items.map((item) => item.label),
		["Background service", "Windows Start Menu launcher", "Desktop launcher"],
	);
	for (const item of plan.items) {
		assert.doesNotMatch(item.label, /panterm|herdr|\brio\b/iu);
	}
	await plan.remove();
	await assert.rejects(stat(join(programsLocal, "PanCode.lnk")), { code: "ENOENT" });
	// Windows embedded terminal copy stays untouched for CLI uninstall (`src/cli/uninstall.ts`).
	assert.ok(await stat(join(ptDir, "panterm.exe")));
	assert.equal((await launcherStatus(desktopPrefix, "linux")).status, "absent");
	assert.deepEqual((await prepareGuiUninstall(options, svc.control, "linux", runPs)).items, []);
});

test("a login entry PanCode did not write is never changed or removed on Linux, macOS, and Windows/WSL", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-foreign-login-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const configDir = join(root, "config");
	const stateDir = join(root, "state");
	const xdgConfig = join(home, ".config");
	await mkdir(configDir, { recursive: true });
	const setLogin = (on: boolean) =>
		writeFile(join(configDir, "settings.yaml"), `version: 2\ninterface:\n  openAtLogin: ${on}\n`);
	const assertPreserved = async (file: string, content: string, opts: Parameters<typeof syncWindowSettings>[0]) => {
		await mkdir(join(file, ".."), { recursive: true });
		await writeFile(file, content);
		for (const on of [true, false]) {
			await setLogin(on);
			const notice = await syncWindowSettings({ ...opts, only: "openAtLogin" });
			assert.match(notice ?? "", /did not write it/u);
			assert.equal(await readFile(file, "utf8"), content);
		}
		assert.equal(await ownedLoginEntry(opts), null);
		assert.equal(await readFile(file, "utf8"), content);
	};

	// Linux XDG autostart
	await assertPreserved(
		join(xdgConfig, "autostart", "dev.pancode.PanCode.desktop"),
		"[Desktop Entry]\nName=Other\nExec=/bin/true\n",
		{ platform: "linux", env: { HOME: home, PANCODE_CONFIG_DIR: configDir, XDG_CONFIG_HOME: xdgConfig }, stateDir },
	);

	// macOS LaunchAgent
	await assertPreserved(
		join(home, "Library", "LaunchAgents", "dev.pancode.PanCode.login.plist"),
		"<plist>foreign</plist>\n",
		{ platform: "darwin", env: { HOME: home, PANCODE_CONFIG_DIR: configDir }, stateDir },
	);

	// Windows/WSL Startup\PanCode.lnk
	const mountRoot = join(root, "mnt");
	const winBase = join(mountRoot, "c", "Users", "dev");
	for (const d of ["Programs", "Startup", "Local"]) await mkdir(join(winBase, d), { recursive: true });
	const bgDir = join(stateDir, "gui/background");
	await mkdir(bgDir, { recursive: true });
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		for (const key of ["PANCODE_WIN_MENU_PATH", "PANCODE_WIN_STARTUP_PATH", "PANCODE_WIN_LOGIN_PATH"]) {
			if (values[key]) await writeFile(windowsToWsl(values[key], mountRoot), "stub");
		}
		return "";
	};
	const wslEnv = { HOME: home, PANCODE_CONFIG_DIR: configDir, WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	await installWindowsLauncher(
		bgDir,
		{ ...launch, icon: fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url)) },
		["C:\\Users\\dev\\Programs", "C:\\Users\\dev\\Startup", "C:\\Users\\dev\\Local", ""],
		"linux",
		runPs,
		wslEnv,
		{ mountRoot, wsl: true },
	);
	await assertPreserved(join(winBase, "Startup", "PanCode.lnk"), "foreign-shortcut", {
		platform: "linux",
		env: wslEnv,
		stateDir,
		runPs,
	});
});
