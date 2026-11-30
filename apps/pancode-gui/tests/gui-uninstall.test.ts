// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { installBackground } from "../server/launcher/background.js";
import { backgroundPaths, newBackgroundConfig } from "../server/launcher/background-config.js";
import { installLauncher, launcherStatus } from "../server/launcher/install.js";
import { prepareGuiUninstall } from "../server/launcher/uninstall.js";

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

test("macOS uninstall and reset remove LaunchAgent and hash-verified PanCode.app so reinstall succeeds", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-macos-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state");
	const appsDir = join(root, "Applications");
	const directory = join(stateDir, "gui/background");
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: launch.entry }, appsDir);
	const files = backgroundPaths(directory, "darwin");
	const calls: string[] = [];
	let loaded = false;
	const control = async (action: string) => {
		calls.push(action);
		if (action === "enable") loaded = true;
		if (action === "disable") loaded = false;
		return `FragmentPath=${loaded ? files.unitFile : ""}\nActiveState=${loaded ? "active" : "inactive"}\n`;
	};
	await installBackground(directory, config, control, async () => {}, { platform: "darwin" });
	const appPath = join(appsDir, "PanCode.app");
	const options = { stateDir, desktopPrefix: appsDir, packageRoot: config.packageRoot };
	const plan = await prepareGuiUninstall(options, control, "darwin");
	assert.deepEqual(plan.items, [
		{ label: "Background service", path: directory },
		{ label: "Desktop launcher", path: appPath },
	]);
	// A modified .app stops removal before anything is mutated.
	const scriptPath = join(appPath, "Contents/MacOS/PanCode");
	const originalScript = await readFile(scriptPath, "utf8");
	await writeFile(scriptPath, `${originalScript}# edited\n`);
	await assert.rejects(plan.remove(), /ownership/);
	assert.equal(loaded, true);
	await writeFile(scriptPath, originalScript);
	await plan.remove();
	assert.equal(loaded, false);
	await assert.rejects(readFile(scriptPath), { code: "ENOENT" });
	await assert.rejects(readFile(files.manifest), { code: "ENOENT" });
	assert.deepEqual((await prepareGuiUninstall(options, control, "darwin")).items, []);
	// Reinstall and reset (--state / backgroundOnly) also remove both LaunchAgent and PanCode.app.
	await installBackground(directory, config, control, async () => {}, { platform: "darwin" });
	const resetPlan = await prepareGuiUninstall({ ...options, backgroundOnly: true }, control, "darwin");
	assert.deepEqual(resetPlan.items, [
		{ label: "Background service", path: directory },
		{ label: "Desktop launcher", path: appPath },
	]);
	await resetPlan.remove();
	assert.equal(loaded, false);
	await assert.rejects(readFile(scriptPath), { code: "ENOENT" });
	// A standalone PanCode.app whose manifest lives in stateDir is also removed on reset (not orphaned), and refused if foreign.
	await installLauncher(appsDir, { node: process.execPath, entry: launch.entry }, "darwin", directory);
	await assert.rejects(
		prepareGuiUninstall({ stateDir, desktopPrefix: root, packageRoot: root, backgroundOnly: true }, control, "darwin"),
		/another installation/,
	);
	const standaloneReset = await prepareGuiUninstall({ ...options, backgroundOnly: true }, control, "darwin");
	assert.deepEqual(standaloneReset.items, [{ label: "Desktop launcher", path: appPath }]);
	await standaloneReset.remove();
	await assert.rejects(readFile(scriptPath), { code: "ENOENT" });
});

test("Windows uninstall removes Task Scheduler task and hash-verified Start Menu shortcut", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-gui-uninstall-win-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const stateDir = join(root, "state");
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	const directory = join(stateDir, "gui/background");
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const config = await newBackgroundConfig(4317, { node: process.execPath, entry: launch.entry, icon }, programs);
	const files = backgroundPaths(directory, "win32");
	let registered = false;
	const control = async (action: string) => {
		if (action === "enable") registered = true;
		if (action === "disable") registered = false;
		return `FragmentPath=${registered ? files.unitFile : ""}\nActiveState=${registered ? "active" : "inactive"}\n`;
	};
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, "shortcut-bytes");
		return "";
	};
	await installBackground(directory, config, control, async () => {}, {
		platform: "win32",
		windowsFolders: [programs, "", local],
		runWindowsPowerShell: runPs,
	});
	const shortcut = join(programs, "PanCode.lnk");
	const options = { stateDir, desktopPrefix: programs, packageRoot: config.packageRoot };
	const plan = await prepareGuiUninstall(options, control, "win32", runPs);
	assert.deepEqual(plan.items, [
		{ label: "Background service", path: directory },
		{ label: "Desktop launcher", path: shortcut },
	]);
	await writeFile(shortcut, "tampered");
	await assert.rejects(plan.remove(), /changed/);
	assert.equal(registered, true);
	await writeFile(shortcut, "shortcut-bytes");
	await plan.remove();
	assert.equal(registered, false);
	await assert.rejects(readFile(shortcut), { code: "ENOENT" });
	await assert.rejects(readFile(files.manifest), { code: "ENOENT" });
});
