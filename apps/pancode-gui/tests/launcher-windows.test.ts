// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { hostname, tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	detectWslPancodeScript,
	headlessPowerShellArguments,
	installWindowsLauncher,
	nativeWindowsLaunchArguments,
	uninstallWindowsLauncher,
	visibleWslArguments,
	visibleWslScript,
	WSL_PANCODE_PROBE_SH,
	WSL_PROBE_OUTER_TIMEOUT_MS,
	windowsArgument,
	windowsDeleteJumpListScript,
	windowsEmbeddedLaunchScript,
	windowsJumpListScript,
	windowsJumpListSpec,
	windowsLauncherStatus,
	windowsToWsl,
	wslLaunchArguments,
} from "../server/launcher/windows.js";
import { windowsAppScript } from "../server/launcher/windows-app.js";
import {
	findPanterm,
	findWindowsPanterm,
	pantermShell,
	readPantermVersion,
	withStateFileLock,
	writePantermConfig,
} from "../server/pancode/http-shims.js";
import { isWsl, runWindowsPowerShell } from "../server/process-policy.js";
import { isolatePancodeEnvForTest } from "./harness/scratch-home.js";

beforeEach((t) => isolatePancodeEnvForTest(t, "pancode-gui-launcher-windows-"));

test("Windows launch wrapper retains literal WSL arguments and reports exit failures with a timeout", () => {
	const raw = wslLaunchArguments(
		"Ubuntu-24.04",
		"user",
		{ node: "/node", entry: "/old/server.js" },
		"/home/user/a 'quoted' directory",
		"open",
		"/home/user/bin/pancode",
	);
	const script = visibleWslScript(raw);
	assert.match(script, /WaitForExit\(60000\)/);
	assert.match(script, /MessageBox\]::Show/);
	assert.match(script, /ExitCode -ne 0/);
	assert.ok(script.includes(raw.replaceAll("'", "''")));
	assert.ok(!script.includes("/old/server.js"));
	assert.ok(windowsAppScript.includes("SetWindow($w,$id,$relaunch,$env:PANCODE_WIN_ICON)"));
});

test("real Windows temporary shortcuts update an owned pin the user renamed, preserve other distros and uninstall", {
	skip: !isWsl() || process.env.PANCODE_TEST_WINDOWS_TEMP !== "1",
}, async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "pancode-win-shortcuts-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const win = (
		await runWindowsPowerShell(
			"$ErrorActionPreference='Stop'; $p=Join-Path ([IO.Path]::GetTempPath()) ('pancode-install-hardening-' + [guid]::NewGuid()); [void](New-Item -ItemType Directory -Path $p); [Console]::Write($p)",
		)
	).trim();
	t.after(() =>
		runWindowsPowerShell("Remove-Item -LiteralPath $env:PANCODE_WIN_TEST_ROOT -Recurse -Force", {
			PANCODE_WIN_TEST_ROOT: win,
		}).then(() => {}),
	);
	const folders = [`${win}\\Programs`, `${win}\\Startup`, `${win}\\Local`, `${win}\\TaskBar`] as const;
	await runWindowsPowerShell(
		"$ErrorActionPreference='Stop'; [void](New-Item -ItemType Directory -Path $env:PANCODE_WIN_TEST_PIN)",
		{ PANCODE_WIN_TEST_PIN: folders[3] },
	);
	const launch = {
		node: process.execPath,
		entry: join(directory, "server.js"),
		icon: fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url)),
	};
	await writeFile(launch.entry, "");
	await installWindowsLauncher(directory, launch, folders);
	assert.equal(await windowsLauncherStatus(directory), "installed");
	const readShortcut = async (shortcutPath: string) =>
		JSON.parse(
			await runWindowsPowerShell(
				"$s=New-Object -ComObject WScript.Shell; $a=$s.CreateShortcut($env:PANCODE_WIN_TEST_PATH); [Console]::Write((ConvertTo-Json -Compress @{ Arguments=$a.Arguments; IconLocation=$a.IconLocation }))",
				{ PANCODE_WIN_TEST_PATH: shortcutPath },
			),
		) as { Arguments: string; IconLocation: string };
	const manifest = JSON.parse(await readFile(join(directory, "windows.json"), "utf8"));
	await runWindowsPowerShell(
		"$ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; $a=$s.CreateShortcut($env:PANCODE_WIN_TEST_PIN + '\\Renamed PanCode.lnk'); $a.TargetPath=$env:PANCODE_WIN_TEST_TARGET; $a.Arguments=$env:PANCODE_WIN_TEST_ARGS; $a.Save(); $b=$s.CreateShortcut($env:PANCODE_WIN_TEST_PIN + '\\Foreign.lnk'); $b.TargetPath=$env:PANCODE_WIN_TEST_TARGET; $b.Arguments='-NoProfile -File C:\\other.ps1'; $b.Save()",
		{
			PANCODE_WIN_TEST_PIN: folders[3],
			PANCODE_WIN_TEST_TARGET: manifest.target,
			PANCODE_WIN_TEST_ARGS: manifest.menuArgs,
		},
	);
	const foreign = await readFile(join(windowsToWsl(folders[3]), "Foreign.lnk"));
	const firstIcon = (manifest.files as Array<{ path: string }>).find((file) => basename(file.path).endsWith(".ico"));
	assert.ok(firstIcon, "first install must record its icon file");
	const firstIconName = basename(firstIcon.path);
	assert.match(firstIconName, /^pancode-[0-9a-f]{8}\.ico$/);
	const firstIconLoc = `${manifest.appDirectory}\\${firstIconName},0`;
	assert.equal((await readShortcut(`${folders[0]}\\PanCode.lnk`)).IconLocation, firstIconLoc);
	assert.equal((await readShortcut(`${folders[1]}\\PanCode (background).lnk`)).IconLocation, firstIconLoc);
	assert.deepEqual(await readFile(join(windowsToWsl(folders[3]), "Foreign.lnk")), foreign);
	// Reconciliation (including upgrade with a new icon) retains the recorded folders, rotates the hashed .ico,
	// updates every shortcut's IconLocation, and deletes the superseded .ico.
	const secondIconSrc = fileURLToPath(new URL("../client/public/favicon.png", import.meta.url));
	await installWindowsLauncher(directory, { ...launch, icon: secondIconSrc });
	assert.equal(await windowsLauncherStatus(directory), "installed");
	const manifest2 = JSON.parse(await readFile(join(directory, "windows.json"), "utf8"));
	const secondIcon = (manifest2.files as Array<{ path: string }>).find((file) => basename(file.path).endsWith(".ico"));
	assert.ok(secondIcon, "second install must record its icon file");
	const secondIconName = basename(secondIcon.path);
	assert.match(secondIconName, /^pancode-[0-9a-f]{8}\.ico$/);
	assert.notEqual(secondIconName, firstIconName);
	await assert.rejects(readFile(firstIcon.path), { code: "ENOENT" });
	assert.ok((await readFile(secondIcon.path)).length > 0);
	const secondIconLoc = `${manifest2.appDirectory}\\${secondIconName},0`;
	const pin = await readShortcut(`${folders[3]}\\Renamed PanCode.lnk`);
	assert.equal(pin.Arguments, manifest2.menuArgs);
	assert.ok(pin.Arguments.length < 1024);
	assert.match(pin.Arguments, /-File /);
	assert.equal(pin.IconLocation, secondIconLoc);
	assert.equal((await readShortcut(`${folders[0]}\\PanCode.lnk`)).IconLocation, secondIconLoc);
	assert.equal((await readShortcut(`${folders[1]}\\PanCode (background).lnk`)).IconLocation, secondIconLoc);
	assert.equal((await readShortcut(`${folders[3]}\\Renamed PanCode.lnk`)).IconLocation, secondIconLoc);
	await uninstallWindowsLauncher(directory);
	assert.equal(await windowsLauncherStatus(directory), "absent");
	await assert.rejects(readFile(join(windowsToWsl(folders[3]), "Renamed PanCode.lnk")), { code: "ENOENT" });
	assert.deepEqual(await readFile(join(windowsToWsl(folders[3]), "Foreign.lnk")), foreign);
	// Exercise the same generated host script without displaying any dialog or opening a browser.
	const goodArgs = wslLaunchArguments(
		process.env.WSL_DISTRO_NAME ?? "",
		userInfo().username,
		{ node: "/bin/true", entry: "unused" },
		directory,
		"start",
	);
	const script = visibleWslScript(goodArgs);
	assert.equal(await runWindowsPowerShell(script), "");
	assert.ok(windowsArgument("space path").startsWith('"'));
	assert.throws(() => visibleWslArguments("x".repeat(1024)), /limit/);
});

test("native Windows launcher creates hash-verified Start Menu entry, rotates icons on refresh and refuses tampering", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-native-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background");
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	await mkdir(directory, { recursive: true });
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.5");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "node.exe");
	const stableLauncher = join(root, "bin/pancode.exe");
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(serverEntry, "");
	await writeFile(versionNode, "");
	await writeFile(stableLauncher, "");
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableLauncher,
		}),
	);
	const icon1 = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const icon2 = fileURLToPath(new URL("../client/public/favicon.png", import.meta.url));
	const seen: Array<Record<string, string>> = [];
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		seen.push(values);
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};
	const launch = { node: versionNode, entry: serverEntry, icon: icon1 };
	assert.equal(await windowsLauncherStatus(directory, "win32"), "absent");
	const first = await installWindowsLauncher(directory, launch, [programs, "", local], "win32", runPs);
	assert.equal(first.status, "installed");
	assert.equal(await windowsLauncherStatus(directory, "win32"), "installed");
	assert.equal(seen[0]?.PANCODE_WIN_MENU_ARGS, nativeWindowsLaunchArguments(launch, directory, stableLauncher));
	assert.ok(!seen[0]?.PANCODE_WIN_MENU_ARGS?.includes(versionDir));
	const manifest1 = JSON.parse(await readFile(join(directory, "windows.json"), "utf8"));
	assert.equal(manifest1.mode, "win32");
	const firstIcon = (manifest1.files as Array<{ path: string }>).find((file) => basename(file.path).endsWith(".ico"));
	assert.ok(firstIcon);
	// Refresh with a different icon rotates the hashed .ico and removes the superseded one.
	await installWindowsLauncher(directory, { ...launch, icon: icon2 }, [programs, "", local], "win32", runPs);
	await assert.rejects(readFile(firstIcon.path), { code: "ENOENT" });
	// Modifying any owned file is detected strictly and blocks both refresh and uninstall.
	const menuPath = join(programs, "PanCode.lnk");
	const menuBytes = await readFile(menuPath);
	await writeFile(menuPath, "edited by hand");
	assert.equal(await windowsLauncherStatus(directory, "win32"), "modified");
	await assert.rejects(uninstallWindowsLauncher(directory, runPs), /changed/);
	await assert.rejects(installWindowsLauncher(directory, launch, [programs, "", local], "win32", runPs), /changed/);
	await writeFile(menuPath, menuBytes);
	assert.equal(await uninstallWindowsLauncher(directory, runPs), "absent");
	await assert.rejects(readFile(menuPath), { code: "ENOENT" });
	await assert.rejects(readFile(join(directory, "windows.json")), { code: "ENOENT" });
});

test("managed Windows app uses its owned profile and shell identity and uninstall removes that profile", {
	skip: !isWsl() || process.env.PANCODE_TEST_WINDOWS_DESKTOP !== "1",
}, async (t) => {
	const { openManagedWindowsApp } = await import("../server/launcher/windows.js");
	const directory = await mkdtemp(join(tmpdir(), "pancode-win-desktop-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const win = (
		await runWindowsPowerShell(
			"$p=Join-Path ([IO.Path]::GetTempPath()) ('pancode-install-hardening-desktop-' + [guid]::NewGuid()); [void](New-Item -ItemType Directory -Path $p); [Console]::Write($p)",
		)
	).trim();
	t.after(() =>
		runWindowsPowerShell(
			"Remove-Item -LiteralPath $env:PANCODE_WIN_TEST_ROOT -Recurse -Force -ErrorAction SilentlyContinue",
			{ PANCODE_WIN_TEST_ROOT: win },
		).then(() => {}),
	);
	const launch = {
		node: process.execPath,
		entry: join(directory, "server.js"),
		icon: fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url)),
	};
	await writeFile(launch.entry, "");
	const folders = [`${win}\\Programs`, `${win}\\Startup`, `${win}\\Local`, `${win}\\TaskBar`] as const;
	await installWindowsLauncher(directory, launch, folders);
	t.after(() => uninstallWindowsLauncher(directory).then(() => {}));
	const manifest = JSON.parse(await readFile(join(directory, "windows.json"), "utf8"));
	// Every launch carries its own single-use ticket, as the real launcher's links do.
	let tickets = 0;
	const link = () =>
		`http://127.0.0.1:43981/#ticket=pancode_install_hardening_isolated_ticket_${String(++tickets).padStart(6, "0")}`;
	const handles = async () =>
		JSON.parse(
			await runWindowsPowerShell(
				"$ErrorActionPreference='Stop'; Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE; $h=@(); Get-CimInstance Win32_Process -Filter \"name='chrome.exe' OR name='msedge.exe'\" | Where-Object { [PancodeIdentity]::UsesProfile($_.CommandLine,$env:PANCODE_WIN_PROFILE) -and -not $_.CommandLine.Contains('--type=') } | ForEach-Object { foreach($w in [PancodeIdentity]::Windows($_.ProcessId)) { $h += $w } }; ConvertTo-Json -Compress -InputObject $h",
				{
					PANCODE_WIN_IDENTITY_SOURCE: `${manifest.appDirectory}\\identity.cs`,
					PANCODE_WIN_PROFILE: `${manifest.appDirectory}\\browser`,
				},
			),
		) as number[];
	assert.equal(await openManagedWindowsApp(link(), directory, false), "opened");
	const first = await handles();
	assert.equal(first.length, 1);
	// Two simultaneous relaunches while the app reports the window live must serialize and focus that window.
	assert.deepEqual(await Promise.all([0, 1].map(() => openManagedWindowsApp(link(), directory, true))), [
		"focused",
		"focused",
	]);
	assert.deepEqual(await handles(), first, "a live window must be focused, not replaced");
	// A window the app does not know (its server restarted) cannot reconnect, so it is replaced.
	await openManagedWindowsApp(link(), directory, false);
	const replaced = await handles();
	assert.equal(replaced.length, 1);
	assert.notDeepEqual(replaced, first, "a window the app does not know must be replaced");
	const result = await runWindowsPowerShell(
		"$ErrorActionPreference='Stop'; Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE; $ids=@(); Get-CimInstance Win32_Process -Filter \"name='chrome.exe' OR name='msedge.exe'\" | Where-Object { [PancodeIdentity]::UsesProfile($_.CommandLine,$env:PANCODE_WIN_PROFILE) } | ForEach-Object { foreach($w in [PancodeIdentity]::Windows($_.ProcessId)) { $ids += [PancodeIdentity]::WindowId($w) } }; ConvertTo-Json -Compress -InputObject $ids",
		{
			PANCODE_WIN_IDENTITY_SOURCE: `${manifest.appDirectory}\\identity.cs`,
			PANCODE_WIN_PROFILE: `${manifest.appDirectory}\\browser`,
		},
	);
	assert.deepEqual(JSON.parse(result), [manifest.appId], "repeated launches must keep exactly one app window");
	await uninstallWindowsLauncher(directory);
	await assert.rejects(readFile(join(windowsToWsl(manifest.appDirectory), "app-id")), { code: "ENOENT" });
	const { stat } = await import("node:fs/promises");
	await assert.rejects(stat(join(windowsToWsl(manifest.appDirectory), "browser")), { code: "ENOENT" });
});

async function nativeFailureFixture(t: { after: (fn: () => Promise<void>) => void }) {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-native-fail-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background");
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	await mkdir(directory, { recursive: true });
	const entry = join(root, "server.js");
	await writeFile(entry, "");
	const icon1 = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const icon2 = fileURLToPath(new URL("../client/public/favicon.png", import.meta.url));
	const appDirectory = join(local, "pancode", "gui", createHash("sha256").update(directory).digest("hex").slice(0, 16));
	const folders = [programs, "", local] as const;
	const env = { SystemRoot: "C:\\Windows" };
	const launch = { node: process.execPath, entry, icon: icon1 };
	const writingPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};
	const throwingPs = async () => {
		throw new Error("powershell exploded");
	};
	const exists = (path: string) =>
		stat(path).then(
			() => true,
			() => false,
		);
	return { directory, programs, local, appDirectory, folders, env, launch, icon1, icon2, writingPs, throwingPs, exists };
}

test("native Windows fresh install failure removes the new icon and empty pancode/gui folders", async (t) => {
	const f = await nativeFailureFixture(t);
	await assert.rejects(
		installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.throwingPs, f.env),
		/powershell exploded/,
	);
	assert.equal(await f.exists(f.appDirectory), false, "app directory must be removed");
	assert.equal(await f.exists(join(f.local, "pancode", "gui")), false, "empty gui folder must be removed");
	assert.equal(await f.exists(join(f.local, "pancode")), false, "empty pancode folder must be removed");
	assert.equal(await f.exists(join(f.directory, "windows.json")), false, "no record may be written");
	assert.equal(await f.exists(join(f.programs, "PanCode.lnk")), false);
	assert.equal(await windowsLauncherStatus(f.directory, "win32"), "absent");
});

test("native Windows fresh install failure leaves a sibling WSL launcher folder untouched", async (t) => {
	const f = await nativeFailureFixture(t);
	const sibling = join(f.local, "pancode", "gui", "0123456789abcdef");
	await mkdir(sibling, { recursive: true });
	await writeFile(join(sibling, "open.ps1"), "wsl");
	await assert.rejects(
		installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.throwingPs, f.env),
		/powershell exploded/,
	);
	assert.equal(await f.exists(f.appDirectory), false, "the native app directory must be removed");
	assert.deepEqual(await readdir(join(f.local, "pancode", "gui")), ["0123456789abcdef"]);
	assert.equal(await readFile(join(sibling, "open.ps1"), "utf8"), "wsl");
});

test("native Windows upgrade failure removes only the new icon and keeps the owned install", async (t) => {
	const f = await nativeFailureFixture(t);
	await installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.writingPs, f.env);
	const record = await readFile(join(f.directory, "windows.json"), "utf8");
	const priorEntries = (await readdir(f.appDirectory)).sort();
	const ownedIcon = priorEntries.find((name) => /^pancode-[0-9a-f]{8}\.ico$/.test(name));
	assert.ok(ownedIcon);
	const ownedBytes = await readFile(join(f.appDirectory, ownedIcon));
	await assert.rejects(
		installWindowsLauncher(f.directory, { ...f.launch, icon: f.icon2 }, f.folders, "win32", f.throwingPs, f.env),
		/powershell exploded/,
	);
	assert.deepEqual((await readdir(f.appDirectory)).sort(), priorEntries, "only the new icon is removed");
	assert.deepEqual(await readFile(join(f.appDirectory, ownedIcon)), ownedBytes);
	assert.equal(await readFile(join(f.directory, "windows.json"), "utf8"), record);
	assert.equal(await windowsLauncherStatus(f.directory, "win32"), "installed");
});

test("native Windows refresh failure with the same icon preserves the owned icon", async (t) => {
	const f = await nativeFailureFixture(t);
	await installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.writingPs, f.env);
	const priorEntries = (await readdir(f.appDirectory)).sort();
	const ownedIcon = priorEntries.find((name) => /^pancode-[0-9a-f]{8}\.ico$/.test(name));
	assert.ok(ownedIcon);
	const ownedBytes = await readFile(join(f.appDirectory, ownedIcon));
	await assert.rejects(
		installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.throwingPs, f.env),
		/powershell exploded/,
	);
	assert.deepEqual((await readdir(f.appDirectory)).sort(), priorEntries);
	assert.deepEqual(await readFile(join(f.appDirectory, ownedIcon)), ownedBytes);
	assert.equal(await windowsLauncherStatus(f.directory, "win32"), "installed");
});

test("native Windows Start Menu PanCode.lnk opens PanTerm (WSL2 if present, else native), resolves contract before PATH, and migrates 0.9.8 PanCode (Windows).lnk + pins", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-panterm-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const directory = join(root, "background");
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	const pinFolder = join(root, "TaskBar");
	const pathBin = join(root, "PathBin");
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.9");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "node.exe");
	const stableLauncher = join(root, "bin/pancode.exe");
	await mkdir(directory, { recursive: true });
	await mkdir(programs, { recursive: true });
	await mkdir(pinFolder, { recursive: true });
	await mkdir(pathBin, { recursive: true });
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(serverEntry, "");
	await writeFile(versionNode, "");
	await writeFile(stableLauncher, "exe");
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableLauncher,
		}),
	);
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const launch = { node: versionNode, entry: serverEntry, icon };
	const folders = [programs, "", local, pinFolder] as const;

	// Seed a hash-verified 0.9.8 native shortcut ("PanCode (Windows).lnk") + manifest to exercise 0.9.8 migration.
	const legacyMenu = join(programs, "PanCode (Windows).lnk");
	const legacyTarget = "C:\\Windows\\System32\\conhost.exe";
	const legacyArgs = nativeWindowsLaunchArguments(launch, directory, stableLauncher);
	const legacyBytes = Buffer.from("legacy-lnk");
	await writeFile(legacyMenu, legacyBytes);
	const legacyAppDir = join(local, "pancode", "gui", createHash("sha256").update(directory).digest("hex").slice(0, 16));
	await mkdir(legacyAppDir, { recursive: true });
	await writeFile(
		join(directory, "windows.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			mode: "win32",
			launch: createHash("sha256").update(`${legacyTarget}\n${legacyArgs}`).digest("hex"),
			files: [{ path: legacyMenu, sha256: createHash("sha256").update(legacyBytes).digest("hex") }],
			menuPath: legacyMenu,
			pinFolder,
			target: legacyTarget,
			menuArgs: legacyArgs,
			appDirectory: legacyAppDir,
		}),
	);

	// PATH PanTerm is used as fallback when the contract binary is absent; WSL2 distro probe returns null -> native PanCode.
	const pathPanterm = join(pathBin, "panterm.exe");
	await writeFile(pathPanterm, "pe-path");
	const env: NodeJS.ProcessEnv = { SystemRoot: "C:\\Windows", PATH: pathBin, PATHEXT: ".EXE" };
	let wslProbeReply = "";
	const pinCalls: Array<{ menuExisted: boolean; values: Record<string, string> }> = [];
	const wslProbeCalls: Array<{ script: string; values: Record<string, string>; timeoutMs: number | undefined }> = [];
	const runPs = async (script: string, values: Record<string, string> = {}, timeoutMs?: number) => {
		for (const key of Object.keys(values)) {
			assert.match(key, /^PANCODE_WIN_[A-Z0-9_]+$/, `runWindowsPowerShell rejects invalid var name ${key}`);
		}
		if (values.PANCODE_WIN_SHORTCUT_PATH === legacyMenu)
			return JSON.stringify({ target: legacyTarget, args: legacyArgs });
		if (script.includes("--list --verbose")) {
			wslProbeCalls.push({ script, values, timeoutMs });
			return wslProbeReply;
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		else if (values.PANCODE_WIN_PIN_FOLDER) {
			const menuExisted = await stat(join(programs, "PanCode.lnk"))
				.then(() => true)
				.catch(() => false);
			pinCalls.push({ menuExisted, values });
		}
		return "";
	};

	await installWindowsLauncher(directory, launch, folders, "win32", runPs, env);
	const menuPath = join(programs, "PanCode.lnk");
	assert.deepEqual(await readdir(programs), ["PanCode.lnk"], "0.9.8 PanCode (Windows).lnk is removed with no duplicate");
	const manifest1 = JSON.parse(await readFile(join(directory, "windows.json"), "utf8")) as {
		appDirectory: string;
		files: Array<{ path: string }>;
	};
	const launchScriptPath = join(manifest1.appDirectory, "launch.ps1");
	const shortcut1 = JSON.parse(await readFile(menuPath, "utf8")) as Record<string, string>;
	assert.equal(shortcut1.PANCODE_WIN_TARGET, "C:\\Windows\\System32\\conhost.exe");
	assert.equal(shortcut1.PANCODE_WIN_MENU_ARGS, headlessPowerShellArguments(launchScriptPath, env));
	assert.equal(shortcut1.PANCODE_WIN_APP_ID, "dev.pancode.PanCode");
	assert.equal(shortcut1.PANCODE_WIN_PIN_FOLDER, undefined, "shortcut creation does not rewrite pins before rename");
	assert.equal(pinCalls.length, 1);
	assert.equal(pinCalls[0]?.menuExisted, true, "pin rewrite runs after staged rename places PanCode.lnk");
	assert.equal(pinCalls[0]?.values.PANCODE_WIN_PIN_FOLDER, pinFolder);
	assert.equal(pinCalls[0]?.values.PANCODE_WIN_PREVIOUS_TARGET, legacyTarget);
	assert.equal(pinCalls[0]?.values.PANCODE_WIN_PREVIOUS_ARGS, legacyArgs);
	assert.ok(
		manifest1.files.some((file) => file.path === launchScriptPath),
		"launch.ps1 is hash-recorded",
	);
	const launchPs1 = await readFile(launchScriptPath, "utf8");
	const nativeOrder = [
		launchPs1.indexOf("Find-InRoot $env:PANCODE_PROGRAMS_DIR"),
		launchPs1.indexOf("Find-InRoot (Join-Path $env:PANCODE_DATA_DIR 'tools')"),
		launchPs1.indexOf("Find-AtContract $env:LOCALAPPDATA"),
		launchPs1.indexOf(`Find-AtContract '${local.replaceAll("'", "''")}'`),
		launchPs1.indexOf("Get-Command 'panterm.exe'"),
	];
	for (let i = 0; i < nativeOrder.length; i += 1) {
		assert.ok((nativeOrder[i] ?? -1) >= 0, `launch.ps1 missing lookup step ${i}`);
		if (i > 0) assert.ok((nativeOrder[i - 1] ?? -1) < (nativeOrder[i] ?? -1), `launch.ps1 lookup order at ${i}`);
	}
	assert.ok(launchPs1.includes("PanCode\\PanTerm\\panterm.exe"), "dynamic contract lookup");
	assert.ok(launchPs1.includes("$proc.WaitForExit(1500)"), "falls back on early nonzero exit");
	assert.ok(launchPs1.includes("$launched=($proc.ExitCode -eq 0)"), "nonzero exit triggers fallback");
	assert.ok(
		launchPs1.includes(
			"if($NewWindow){ $runPtArgs+=' --working-dir ' + (Quote-WinArg ([Environment]::CurrentDirectory)) }",
		),
		"-NewWindow asks a running PanTerm for a new window through the --working-dir handover",
	);
	assert.ok(launchPs1.includes("conhost.exe"), "native console fallback when embedded terminal is removed");
	assert.ok(launchPs1.includes(stableLauncher), "native fallback runs stable native PanCode");
	assert.doesNotMatch(launchPs1.split("MessageBox")[1] ?? "", /panterm|herdr|\brio\b/iu);
	const cfg1 = await readFile(join(manifest1.appDirectory, "panterm", "config.toml"), "utf8");
	assert.ok(cfg1.includes(stableLauncher.replaceAll("\\", "\\\\")), "native fallback runs native PanCode");
	assert.match(cfg1, /^\[navigation\]\r?\nhide-if-single = false$/mu, "keeps single-tab strip visible");
	assert.match(
		cfg1,
		/\{ key = "v", with = "control", action = "Paste" \}/u,
		"native Windows PanTerm pastes on Ctrl+V even when the config is generated on another host",
	);

	// Assert the WSL2 probe uses `wsl.exe -d <distro> --exec /bin/sh -s` with probe script on stdin (never `-- /bin/sh -c`),
	// passes a valid `PANCODE_WIN_*` var, gives the default distro a 25 s cold-boot budget, and sizes outer timeout above it.
	assert.ok(wslProbeCalls.length >= 1);
	assert.equal(wslProbeCalls[0]?.script, detectWslPancodeScript);
	assert.equal(wslProbeCalls[0]?.values.PANCODE_WIN_WSL_PROBE_SH, WSL_PANCODE_PROBE_SH);
	assert.equal(wslProbeCalls[0]?.timeoutMs, WSL_PROBE_OUTER_TIMEOUT_MS);
	assert.ok((wslProbeCalls[0]?.timeoutMs ?? 0) >= 65_000);
	assert.ok(detectWslPancodeScript.includes('$psi.Arguments="-d $($d.name) --exec /bin/sh -s"'));
	assert.ok(detectWslPancodeScript.includes("$p.StandardInput.Write($probe)"));
	assert.ok(detectWslPancodeScript.includes("$waitMs=if($idx -eq 0){25000}else{10000}"));
	assert.ok(detectWslPancodeScript.includes("$p.WaitForExit($waitMs)"));
	assert.ok(detectWslPancodeScript.includes("$lproc.WaitForExit(10000)"));
	assert.ok(!detectWslPancodeScript.includes("/bin/sh -c"));
	// Verify WSL_PANCODE_PROBE_SH executes cleanly under real POSIX `/bin/sh -s` on stdin.
	const fakeWslHome = join(root, "fake-wsl-home");
	await mkdir(join(fakeWslHome, ".local", "bin"), { recursive: true });
	const fakeWslPancode = join(fakeWslHome, ".local", "bin", "pancode");
	await writeFile(fakeWslPancode, "#!/bin/sh\nexit 0\n");
	await chmod(fakeWslPancode, 0o755);
	const probeRun = spawnSync("/bin/sh", ["-s"], {
		input: WSL_PANCODE_PROBE_SH,
		encoding: "utf8",
		env: { HOME: fakeWslHome, PATH: "/usr/bin:/bin" },
	});
	assert.equal(probeRun.status, 0, probeRun.stderr);
	assert.equal(probeRun.stdout.trim(), `__PANCODE_WSL__=${userInfo().username}\t${fakeWslPancode}`);

	// Place PanTerm at the install-location contract and report a WSL2 distro with PanCode installed.
	const contractPanterm = join(local, "PanCode", "PanTerm", "panterm.exe");
	await mkdir(join(local, "PanCode", "PanTerm"), { recursive: true });
	await writeFile(contractPanterm, "pe-contract");
	wslProbeReply = JSON.stringify({ distro: "Ubuntu-24.04", user: "dev", command: "/home/dev/.local/bin/pancode" });

	await installWindowsLauncher(directory, launch, folders, "win32", runPs, env);
	assert.deepEqual(await readdir(programs), ["PanCode.lnk"]);
	const shortcut2 = JSON.parse(await readFile(menuPath, "utf8")) as Record<string, string>;
	assert.equal(
		shortcut2.PANCODE_WIN_TARGET,
		shortcut1.PANCODE_WIN_TARGET,
		"Start Menu shortcut target stays stable across PanTerm location/version changes (I-7)",
	);
	assert.equal(shortcut2.PANCODE_WIN_MENU_ARGS, shortcut1.PANCODE_WIN_MENU_ARGS);
	assert.equal(pinCalls.length, 1, "re-install with unchanged shortcut target/args/icon does not rewrite pins");
	const launchPs2 = await readFile(launchScriptPath, "utf8");
	assert.ok(launchPs2.includes("wsl.exe"), "WSL fallback uses conhost -> wsl.exe when embedded terminal is removed");
	assert.ok(launchPs2.includes("-d Ubuntu-24.04 -u dev --cd ~ --exec /home/dev/.local/bin/pancode"));
	assert.ok(!launchPs2.includes("TERM_PROGRAM=PanTerm"), "console fallback must not claim embedded terminal host");
	const cfg2 = await readFile(join(manifest1.appDirectory, "panterm", "config.toml"), "utf8");
	assert.match(cfg2, /program = "wsl\.exe"/);
	assert.ok(cfg2.includes('"-d", "Ubuntu-24.04", "-u", "dev"'));
	assert.ok(cfg2.includes('"/home/dev/.local/bin/pancode"'));
	assert.match(cfg2, /^\[bindings\]$/mu, "WSL PanTerm on Windows keeps the Ctrl+V paste binding");

	// .cmd fallback wraps through cmd.exe /c so conhost.exe can launch npm/pnpm batch shims.
	const cmdLaunchPs = windowsEmbeddedLaunchScript({
		mode: "win32",
		pantermDir: "C:\\Users\\dev\\AppData\\Local\\pancode\\gui\\0123456789abcdef\\panterm",
		localAppData: "C:\\Users\\dev\\AppData\\Local",
		fallbackCommand: ["C:\\Users\\dev\\bin\\pancode.cmd"],
	});
	assert.ok(cmdLaunchPs.includes('cmd.exe" /c "C:\\Users\\dev\\bin\\pancode.cmd"'));

	// Explicit PANCODE_PROGRAMS_DIR ladder override ranks ahead of the %LOCALAPPDATA% contract.
	const overrideRoot = join(root, "programs-override");
	const overridePantermDir = join(overrideRoot, "panterm", readPantermVersion());
	const overridePanterm = join(overridePantermDir, "panterm.exe");
	await mkdir(overridePantermDir, { recursive: true });
	await writeFile(overridePanterm, "pe-override");
	assert.equal(
		findPanterm({ platform: "win32", env: { ...env, PANCODE_PROGRAMS_DIR: overrideRoot }, localAppData: local }),
		overridePanterm,
	);
	assert.equal(findPanterm({ platform: "win32", env, localAppData: local }), contractPanterm);

	// A 729aa7e0df manifest whose PanCode.lnk targeted panterm.exe directly migrates to conhost --headless launch.ps1
	// and hands the prior panterm.exe target/args to pin migration.
	const legacyPtDir = join(root, "bg-legacy-panterm");
	const legacyPtPrograms = join(root, "Programs-legacy-pt");
	const legacyPtPin = join(root, "TaskBar-legacy-pt");
	for (const d of [legacyPtDir, legacyPtPrograms, legacyPtPin]) await mkdir(d, { recursive: true });
	const legacyPtId = createHash("sha256").update(legacyPtDir).digest("hex").slice(0, 16);
	const legacyPtAppDir = join(local, "pancode", "gui", legacyPtId);
	const legacyPtMenu = join(legacyPtPrograms, "PanCode.lnk");
	const legacyPtArgs = `--config-dir ${windowsArgument(join(legacyPtAppDir, "panterm"))}`;
	await mkdir(join(legacyPtAppDir, "panterm"), { recursive: true });
	const legacyPtMenuBytes = Buffer.from(JSON.stringify({ target: contractPanterm, args: legacyPtArgs }));
	await writeFile(legacyPtMenu, legacyPtMenuBytes);
	await writeFile(
		join(legacyPtDir, "windows.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			mode: "win32",
			launch: "0".repeat(64),
			files: [{ path: legacyPtMenu, sha256: createHash("sha256").update(legacyPtMenuBytes).digest("hex") }],
			menuPath: legacyPtMenu,
			pinFolder: legacyPtPin,
			target: contractPanterm,
			menuArgs: legacyPtArgs,
			appDirectory: legacyPtAppDir,
		}),
	);
	const migratePins: Array<Record<string, string>> = [];
	const runMigratePs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		else if (values.PANCODE_WIN_PIN_FOLDER) migratePins.push(values);
		return "";
	};
	await installWindowsLauncher(
		legacyPtDir,
		launch,
		[legacyPtPrograms, "", local, legacyPtPin],
		"win32",
		runMigratePs,
		env,
	);
	const migratedShortcut = JSON.parse(await readFile(legacyPtMenu, "utf8")) as Record<string, string>;
	assert.equal(migratedShortcut.PANCODE_WIN_TARGET, "C:\\Windows\\System32\\conhost.exe");
	assert.equal(
		migratedShortcut.PANCODE_WIN_MENU_ARGS,
		headlessPowerShellArguments(join(legacyPtAppDir, "launch.ps1"), env),
	);
	assert.equal(migratePins.length, 1);
	assert.equal(migratePins[0]?.PANCODE_WIN_PREVIOUS_TARGET, contractPanterm);
	assert.equal(migratePins[0]?.PANCODE_WIN_PREVIOUS_ARGS, legacyPtArgs);

	// A native refresh that fails on pin update (after rewriting panterm/config.toml, launch.ps1, icon, PanCode.lnk and
	// a taskbar pin) rolls every changed file and owned taskbar pin back (preserving original file modes) without
	// rewriting untouched themes or overwriting/recreating unrelated pins Explorer edited or removed during the run.
	const ownedPin = join(legacyPtPin, "PanCode.lnk");
	const otherPin = join(legacyPtPin, "Other.lnk");
	const otherRemovedPin = join(legacyPtPin, "Removed.lnk");
	const priorOwnedPin = Buffer.from("owned-pin-before");
	const priorOtherPin = Buffer.from("other-pin-before");
	const explorerEditedOtherPin = Buffer.from("other-pin-edited-by-explorer");
	await writeFile(ownedPin, priorOwnedPin);
	await writeFile(otherPin, priorOtherPin);
	await writeFile(otherRemovedPin, "removed-pin-before");
	const nativeCfgPath = join(legacyPtAppDir, "panterm", "config.toml");
	if (process.platform !== "win32") {
		await chmod(nativeCfgPath, 0o640);
		await chmod(ownedPin, 0o640);
	}
	const oldStamp = new Date(Date.now() - 60_000);
	const darkThemePath = join(legacyPtAppDir, "panterm", "themes", "pancode-dark.toml");
	await utimes(darkThemePath, oldStamp, oldStamp);
	const darkThemeMtime = (await stat(darkThemePath)).mtimeMs;
	const priorNativeCfg = await readFile(nativeCfgPath, "utf8");
	const priorNativeLaunch = await readFile(join(legacyPtAppDir, "launch.ps1"), "utf8");
	const priorNativeMenu = await readFile(legacyPtMenu);
	const priorNativeOwner = await readFile(join(local, "pancode", "gui", "menu-owner.json"));
	const priorNativeEntries = (await readdir(legacyPtAppDir)).sort();
	const currentNativeTarget = "C:\\Windows\\System32\\conhost.exe";
	const currentNativeArgs = headlessPowerShellArguments(join(legacyPtAppDir, "launch.ps1"), env);
	const altIcon = fileURLToPath(new URL("../client/public/favicon.png", import.meta.url));
	const failingNativePinPs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose"))
			return JSON.stringify({ distro: "Ubuntu-24.04", user: "dev", command: "/home/dev/.local/bin/pancode" });
		if (values.PANCODE_WIN_PIN_INSPECT_FOLDER) {
			return JSON.stringify([
				{ name: "PanCode.lnk", target: currentNativeTarget, args: currentNativeArgs },
				{ name: "Other.lnk", target: "C:\\Windows\\notepad.exe", args: "" },
				{ name: "Removed.lnk", target: "C:\\Windows\\calc.exe", args: "" },
			]);
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		else if (values.PANCODE_WIN_PIN_FOLDER) {
			assert.notEqual(await readFile(nativeCfgPath, "utf8"), priorNativeCfg);
			await writeFile(ownedPin, "owned-pin-mutated-before-failure");
			await writeFile(otherPin, explorerEditedOtherPin);
			await rm(otherRemovedPin);
			throw new Error("native pin update exploded");
		}
		return "";
	};
	await assert.rejects(
		installWindowsLauncher(
			legacyPtDir,
			{ ...launch, icon: altIcon },
			[legacyPtPrograms, "", local, legacyPtPin],
			"win32",
			failingNativePinPs,
			env,
		),
		/native pin update exploded/,
	);
	assert.equal(await readFile(nativeCfgPath, "utf8"), priorNativeCfg);
	assert.equal(await readFile(join(legacyPtAppDir, "launch.ps1"), "utf8"), priorNativeLaunch);
	assert.deepEqual(await readFile(legacyPtMenu), priorNativeMenu);
	assert.deepEqual(await readFile(join(local, "pancode", "gui", "menu-owner.json")), priorNativeOwner);
	assert.deepEqual(await readFile(ownedPin), priorOwnedPin, "modified owned taskbar pin must roll back");
	assert.deepEqual(
		await readFile(otherPin),
		explorerEditedOtherPin,
		"unrelated taskbar pin edited during the run must stay untouched by rollback",
	);
	await assert.rejects(
		stat(otherRemovedPin),
		{ code: "ENOENT" },
		"unrelated taskbar pin removed during the run must not be recreated by rollback",
	);
	if (process.platform !== "win32") {
		assert.equal((await stat(nativeCfgPath)).mode & 0o777, 0o640, "rolled-back config must restore its original mode");
		assert.equal((await stat(ownedPin)).mode & 0o777, 0o640, "rolled-back pin must restore its original mode");
		await chmod(nativeCfgPath, 0o644);
		await chmod(ownedPin, 0o644);
	}
	assert.equal((await stat(darkThemePath)).mtimeMs, darkThemeMtime, "unchanged theme file must not be rewritten");
	assert.deepEqual((await readdir(legacyPtAppDir)).sort(), priorNativeEntries);
	assert.equal(await windowsLauncherStatus(legacyPtDir, "win32"), "installed");

	// Pre-existing empty terminal directories are preserved when a fresh install fails before creating them.
	const preDir = join(root, "bg-pre-existing-dirs");
	const prePrograms = join(root, "Programs-pre");
	await mkdir(preDir, { recursive: true });
	await mkdir(prePrograms, { recursive: true });
	const preAppDir = join(local, "pancode", "gui", createHash("sha256").update(preDir).digest("hex").slice(0, 16));
	const preThemesDir = join(preAppDir, "panterm", "themes");
	await mkdir(preThemesDir, { recursive: true });
	await assert.rejects(
		installWindowsLauncher(
			preDir,
			launch,
			[prePrograms, "", local],
			"win32",
			async (script) => {
				if (script.includes("--list --verbose")) return "";
				throw new Error("early shortcut boom");
			},
			env,
		),
		/early shortcut boom/,
	);
	assert.ok((await stat(preThemesDir)).isDirectory(), "pre-existing empty themes dir must not be removed");
	assert.ok(
		(await stat(join(preAppDir, "panterm"))).isDirectory(),
		"pre-existing empty panterm dir must not be removed",
	);

	// When rollback itself fails to restore a modified file, the rollback error is surfaced alongside the install error.
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const pantermDir = join(legacyPtAppDir, "panterm");
		const failingRollbackPs = async (script: string, values: Record<string, string> = {}) => {
			if (script.includes("--list --verbose"))
				return JSON.stringify({ distro: "Ubuntu-24.04", user: "dev", command: "/home/dev/.local/bin/pancode" });
			if (values.PANCODE_WIN_MENU_PATH) {
				await chmod(pantermDir, 0o500);
				throw new Error("shortcut write boom");
			}
			return "";
		};
		try {
			await assert.rejects(
				installWindowsLauncher(
					legacyPtDir,
					{ ...launch, icon: altIcon },
					[legacyPtPrograms, "", local, legacyPtPin],
					"win32",
					failingRollbackPs,
					env,
				),
				(err: unknown) => {
					assert.ok(err instanceof Error);
					assert.match(
						err.message,
						/^Windows launcher update failed \(rollback also failed: could not restore terminal settings\)$/,
					);
					assert.doesNotMatch(err.message, /panterm|config\.toml/i, "user-facing rollback error must use roles only");
					assert.ok(err.cause instanceof AggregateError);
					assert.ok(err.cause.errors.some((entry) => entry instanceof Error && /shortcut write boom/.test(entry.message)));
					const rollbackCause = err.cause.errors.find((entry) => entry instanceof Error && entry.cause instanceof Error) as
						| Error
						| undefined;
					assert.ok(rollbackCause?.cause instanceof Error);
					assert.match(rollbackCause.cause.message, /config\.toml/);
					return true;
				},
			);
		} finally {
			await chmod(pantermDir, 0o700);
		}
	}
});

test("WSL launcher with Windows PanTerm points PanCode.lnk at panterm.exe and keeps launch.ps1 for the Jump List and console fallback", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-wsl-stable-launch-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mountRoot = join(root, "mnt");
	const winDrive = join(mountRoot, "c");
	const programsLocal = join(winDrive, "Users", "dev", "Programs");
	const startupLocal = join(winDrive, "Users", "dev", "Startup");
	const localLocal = join(winDrive, "Users", "dev", "Local");
	const pinLocal = join(winDrive, "Users", "dev", "TaskBar");
	for (const d of [programsLocal, startupLocal, localLocal, pinLocal]) await mkdir(d, { recursive: true });
	const contractDir = join(localLocal, "PanCode", "PanTerm");
	await mkdir(contractDir, { recursive: true });
	await writeFile(join(contractDir, "panterm.exe"), "pe-contract");

	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions/0.9.9");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "bin/node");
	const stableLauncher = join(root, "bin/pancode");
	await mkdir(join(versionDir, "lib/node_modules/pancode/dist/gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(serverEntry, "");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(stableLauncher, "#!/bin/sh\n");
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableLauncher,
		}),
	);
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const bgDir = join(root, "bg-wsl");
	await mkdir(bgDir, { recursive: true });
	const resolvePath = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) {
			await writeFile(resolvePath(values.PANCODE_WIN_MENU_PATH), JSON.stringify(values));
		}
		if (values.PANCODE_WIN_STARTUP_PATH) {
			await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "startup");
		}
		return "";
	};
	const folders = [
		"C:\\Users\\dev\\Programs",
		"C:\\Users\\dev\\Startup",
		"C:\\Users\\dev\\Local",
		"C:\\Users\\dev\\TaskBar",
	] as const;
	await installWindowsLauncher(
		bgDir,
		{ node: process.execPath, entry: serverEntry, icon },
		folders,
		"linux",
		runPs,
		{ WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" },
		{ mountRoot, wsl: true },
	);
	const shortcut = JSON.parse(await readFile(join(programsLocal, "PanCode.lnk"), "utf8")) as Record<string, string>;
	const manifest = JSON.parse(await readFile(join(bgDir, "windows.json"), "utf8")) as {
		appDirectory: string;
		appLocalDirectory: string;
		target: string;
		menuArgs: string;
		files: Array<{ path: string }>;
	};
	assert.equal(shortcut.PANCODE_WIN_TARGET, "C:\\Users\\dev\\Local\\PanCode\\PanTerm\\panterm.exe");
	assert.equal(shortcut.PANCODE_WIN_MENU_ARGS, `--config-dir ${windowsArgument(`${manifest.appDirectory}\\panterm`)}`);
	assert.equal(shortcut.PANCODE_WIN_MENU_STYLE, "1");
	assert.equal(shortcut.PANCODE_WIN_APP_ID, "dev.pancode.PanCode");
	const launchPs = await readFile(join(manifest.appLocalDirectory, "launch.ps1"), "utf8");
	const wslOrder = [
		launchPs.indexOf("Find-InRoot $env:PANCODE_PROGRAMS_DIR"),
		launchPs.indexOf("Find-AtContract $env:LOCALAPPDATA"),
		launchPs.indexOf("Find-AtContract 'C:\\Users\\dev\\Local'"),
		launchPs.indexOf("Get-Command 'panterm.exe'"),
	];
	for (let i = 0; i < wslOrder.length; i += 1) {
		assert.ok((wslOrder[i] ?? -1) >= 0, `WSL launch.ps1 missing lookup step ${i}`);
		if (i > 0) assert.ok((wslOrder[i - 1] ?? -1) < (wslOrder[i] ?? -1), `WSL launch.ps1 lookup order at ${i}`);
	}
	assert.ok(launchPs.includes("PanCode\\PanTerm\\panterm.exe"));
	assert.ok(launchPs.includes("$proc.WaitForExit(1500)"));
	assert.ok(launchPs.includes("conhost.exe"));
	assert.ok(launchPs.includes(`-d Ubuntu-24.04 -u ${userInfo().username} --cd ~ --exec ${stableLauncher}`));
	assert.equal(await windowsLauncherStatus(bgDir, "linux"), "installed");

	// A WSL refresh that fails after writing panterm/config.toml and scripts (either at shortcut staging or pin update)
	// restores every changed PanCode-written file and owned taskbar pin without overwriting unrelated pins.
	const wslOwnedPin = join(pinLocal, "PanCode.lnk");
	const wslOtherPin = join(pinLocal, "Other.lnk");
	const priorWslPin = Buffer.from("wsl-pin-before");
	const explorerWslOtherPin = Buffer.from("wsl-other-pin-edited-by-explorer");
	await writeFile(wslOwnedPin, priorWslPin);
	await writeFile(wslOtherPin, "wsl-other-pin-before");
	const priorWslCfg = await readFile(join(manifest.appLocalDirectory, "panterm", "config.toml"), "utf8");
	const priorWslLaunch = await readFile(join(manifest.appLocalDirectory, "launch.ps1"), "utf8");
	const priorWslMenu = await readFile(join(programsLocal, "PanCode.lnk"));
	const priorWslBoot = await readFile(join(startupLocal, "PanCode (background).lnk"));
	const priorWslOwner = await readFile(join(localLocal, "pancode", "gui", "menu-owner.json"));
	const stableLauncher2 = join(root, "bin/pancode-v2");
	await writeFile(stableLauncher2, "#!/bin/sh\n");
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableLauncher2,
		}),
	);
	const bootPath = join(startupLocal, "PanCode (background).lnk");
	const bootOldStamp = new Date(Date.now() - 60_000);
	await utimes(bootPath, bootOldStamp, bootOldStamp);
	const bootMtimeBefore = (await stat(bootPath)).mtimeMs;
	await assert.rejects(
		installWindowsLauncher(
			bgDir,
			{ node: process.execPath, entry: serverEntry, icon },
			folders,
			"linux",
			async () => {
				throw new Error("wsl shortcut staging boom");
			},
			{ WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" },
			{ mountRoot, wsl: true },
		),
		/wsl shortcut staging boom/,
	);
	assert.equal(
		(await stat(bootPath)).mtimeMs,
		bootMtimeBefore,
		"untouched Startup shortcut must not be rewritten on early failure",
	);
	const failingWslPinPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_PIN_INSPECT_FOLDER) {
			return JSON.stringify([
				{ name: "PanCode.lnk", target: manifest.target, args: manifest.menuArgs },
				{ name: "Other.lnk", target: "C:\\Windows\\notepad.exe", args: "" },
			]);
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(resolvePath(values.PANCODE_WIN_MENU_PATH), JSON.stringify(values));
		if (values.PANCODE_WIN_STARTUP_PATH) await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "startup-v2");
		if (values.PANCODE_WIN_PIN_FOLDER) {
			assert.notEqual(await readFile(join(manifest.appLocalDirectory, "panterm", "config.toml"), "utf8"), priorWslCfg);
			await writeFile(wslOwnedPin, "wsl-pin-mutated");
			await writeFile(wslOtherPin, explorerWslOtherPin);
			throw new Error("wsl pin update exploded");
		}
		return "";
	};
	await assert.rejects(
		installWindowsLauncher(
			bgDir,
			{ node: process.execPath, entry: serverEntry, icon },
			folders,
			"linux",
			failingWslPinPs,
			{ WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" },
			{ mountRoot, wsl: true },
		),
		/wsl pin update exploded/,
	);
	assert.equal(await readFile(join(manifest.appLocalDirectory, "panterm", "config.toml"), "utf8"), priorWslCfg);
	assert.equal(await readFile(join(manifest.appLocalDirectory, "launch.ps1"), "utf8"), priorWslLaunch);
	assert.deepEqual(await readFile(join(programsLocal, "PanCode.lnk")), priorWslMenu);
	assert.deepEqual(await readFile(join(startupLocal, "PanCode (background).lnk")), priorWslBoot);
	assert.deepEqual(await readFile(join(localLocal, "pancode", "gui", "menu-owner.json")), priorWslOwner);
	assert.deepEqual(await readFile(wslOwnedPin), priorWslPin, "modified WSL taskbar pin must roll back");
	assert.deepEqual(
		await readFile(wslOtherPin),
		explorerWslOtherPin,
		"unrelated WSL taskbar pin edited during the run must stay untouched by rollback",
	);
	assert.equal(await windowsLauncherStatus(bgDir, "linux"), "installed");

	// Removing Windows PanTerm leaves PanCode.lnk pointing at a missing panterm.exe, so the launcher reads stale until an
	// upgrade or doctor --fix rewrites it to the console launcher.
	await rm(join(contractDir, "panterm.exe"));
	const wslLaunch = { node: process.execPath, entry: serverEntry, icon };
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	assert.equal(await windowsLauncherStatus(bgDir, "linux", true, wslLaunch, wslEnv), "stale");
	assert.equal(await uninstallWindowsLauncher(bgDir, runPs), "absent");
});

test("a WSL launcher written before Windows PanTerm existed reads stale once PanTerm appears and is rewritten to open it", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-wsl-panterm-appears-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mountRoot = join(root, "mnt");
	const winDrive = join(mountRoot, "c");
	const programsLocal = join(winDrive, "Users", "dev", "Programs");
	const localLocal = join(winDrive, "Users", "dev", "Local");
	for (const d of ["Programs", "Startup", "Local", "TaskBar"])
		await mkdir(join(winDrive, "Users", "dev", d), { recursive: true });
	const versionDir = join(root, "install", "versions/0.9.9");
	const serverEntry = join(versionDir, "lib/node_modules/pancode/dist/gui/server.js");
	const versionNode = join(versionDir, "bin/node");
	const stableLauncher = join(root, "bin/pancode");
	for (const d of [dirname(serverEntry), dirname(versionNode), dirname(stableLauncher)])
		await mkdir(d, { recursive: true });
	await writeFile(serverEntry, "");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(stableLauncher, "#!/bin/sh\n");
	await writeFile(
		join(root, "install", "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableLauncher,
		}),
	);
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const launch = { node: process.execPath, entry: serverEntry, icon };
	const bgDir = join(root, "bg");
	await mkdir(bgDir, { recursive: true });
	const resolvePath = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	const pins: Array<Record<string, string>> = [];
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(resolvePath(values.PANCODE_WIN_MENU_PATH), JSON.stringify(values));
		if (values.PANCODE_WIN_STARTUP_PATH) await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "startup");
		if (values.PANCODE_WIN_PIN_FOLDER) pins.push(values);
		return "";
	};
	const folders = [
		"C:\\Users\\dev\\Programs",
		"C:\\Users\\dev\\Startup",
		"C:\\Users\\dev\\Local",
		"C:\\Users\\dev\\TaskBar",
	] as const;
	const env = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	const menu = join(programsLocal, "PanCode.lnk");
	const status = () => windowsLauncherStatus(bgDir, "linux", true, launch, env);

	await installWindowsLauncher(bgDir, launch, folders, "linux", runPs, env, { mountRoot, wsl: true });
	const before = JSON.parse(await readFile(menu, "utf8")) as Record<string, string>;
	assert.match(
		before.PANCODE_WIN_TARGET ?? "",
		/powershell\.exe$/u,
		"without PanTerm the entry opens the console launcher",
	);
	assert.equal(before.PANCODE_WIN_MENU_STYLE, "7");
	assert.equal(await status(), "installed");
	const startScript = async () => {
		const record = JSON.parse(await readFile(join(bgDir, "windows.json"), "utf8")) as { appLocalDirectory: string };
		return await readFile(join(record.appLocalDirectory, "start.ps1"), "utf8");
	};
	assert.doesNotMatch(await startScript(), /--hidden/u, "without PanTerm sign-in only wakes WSL");

	const contractDir = join(localLocal, "PanCode", "PanTerm");
	await mkdir(contractDir, { recursive: true });
	await writeFile(join(contractDir, "panterm.exe"), "pe-contract");
	assert.equal(await status(), "stale");

	await installWindowsLauncher(bgDir, launch, folders, "linux", runPs, env, { mountRoot, wsl: true, refresh: true });
	const manifest = JSON.parse(await readFile(join(bgDir, "windows.json"), "utf8")) as { appDirectory: string };
	const after = JSON.parse(await readFile(menu, "utf8")) as Record<string, string>;
	assert.equal(after.PANCODE_WIN_TARGET, "C:\\Users\\dev\\Local\\PanCode\\PanTerm\\panterm.exe");
	assert.equal(after.PANCODE_WIN_MENU_ARGS, `--config-dir ${windowsArgument(`${manifest.appDirectory}\\panterm`)}`);
	assert.equal(after.PANCODE_WIN_MENU_STYLE, "1");
	// Sign-in also starts that PanTerm hidden in the tray, so Panos is at Home before the first click.
	assert.ok(
		(await startScript()).includes(
			`Start-Process -FilePath 'C:\\Users\\dev\\Local\\PanCode\\PanTerm\\panterm.exe' -ArgumentList '${after.PANCODE_WIN_MENU_ARGS} --hidden'`,
		),
	);
	assert.equal(
		pins[pins.length - 1]?.PANCODE_WIN_PREVIOUS_TARGET,
		before.PANCODE_WIN_TARGET,
		"pins that opened the console launcher follow the entry to PanTerm",
	);
	assert.equal(await status(), "installed");

	// Upgrading from a pre-tray deployment where PanTerm and PanCode.lnk are unchanged and only start.ps1 lacks
	// `--hidden` must still read stale and rewrite start.ps1 on refresh.
	const manifestPath = join(bgDir, "windows.json");
	const preTrayManifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
		appLocalDirectory: string;
		files: Array<{ path: string; sha256: string }>;
	};
	const startPs1Path = join(preTrayManifest.appLocalDirectory, "start.ps1");
	const preTrayStart = (await readFile(startPs1Path, "utf8"))
		.split("\n")
		.filter((line) => !line.includes("--hidden"))
		.join("\n");
	await writeFile(startPs1Path, preTrayStart);
	const startEntry = preTrayManifest.files.find((entry) => entry.path === startPs1Path);
	assert.ok(startEntry, "start.ps1 is tracked in windows.json");
	startEntry.sha256 = createHash("sha256").update(preTrayStart).digest("hex");
	await writeFile(manifestPath, JSON.stringify(preTrayManifest, null, 2));
	assert.equal(await status(), "stale", "a pre-tray start.ps1 without --hidden reads stale");

	await installWindowsLauncher(bgDir, launch, folders, "linux", runPs, env, { mountRoot, wsl: true, refresh: true });
	assert.ok(
		(await startScript()).includes(
			`Start-Process -FilePath 'C:\\Users\\dev\\Local\\PanCode\\PanTerm\\panterm.exe' -ArgumentList '${after.PANCODE_WIN_MENU_ARGS} --hidden'`,
		),
		"refresh rewrites start.ps1 to add --hidden",
	);
	assert.equal(await status(), "installed");
});

test("native and WSL launchers share one PanCode.lnk owner in both install orders without duplicates or false tamper", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-single-owner-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mountRoot = join(root, "mnt");
	const winDrive = join(mountRoot, "c");
	const programsLocal = join(winDrive, "Users", "dev", "Programs");
	const startupLocal = join(winDrive, "Users", "dev", "Startup");
	const localLocal = join(winDrive, "Users", "dev", "Local");
	const pinLocal = join(winDrive, "Users", "dev", "TaskBar");
	const programsWin = "C:\\Users\\dev\\Programs";
	const startupWin = "C:\\Users\\dev\\Startup";
	const localWin = "C:\\Users\\dev\\Local";
	const pinWin = "C:\\Users\\dev\\TaskBar";
	for (const d of [programsLocal, startupLocal, localLocal, pinLocal]) await mkdir(d, { recursive: true });
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const serverEntry = join(root, "server.js");
	await writeFile(serverEntry, "");
	const launch = { node: process.execPath, entry: serverEntry, icon };

	const resolvePath = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	const makePs =
		() =>
		async (script: string, values: Record<string, string> = {}) => {
			if (values.PANCODE_WIN_SHORTCUT_PATH) {
				const data = JSON.parse(await readFile(resolvePath(values.PANCODE_WIN_SHORTCUT_PATH), "utf8")) as {
					target: string;
					args: string;
				};
				return JSON.stringify(data);
			}
			if (script.includes("--list --verbose")) return "";
			if (values.PANCODE_WIN_MENU_PATH) {
				await writeFile(
					resolvePath(values.PANCODE_WIN_MENU_PATH),
					JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_MENU_ARGS }),
				);
			}
			if (values.PANCODE_WIN_STARTUP_PATH) {
				await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "startup-lnk");
			}
			return "";
		};
	const runPs = makePs();
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	const winEnv = { SystemRoot: "C:\\Windows", PATH: "" };

	// Order 1: WSL installs first, then native Windows adopts PanCode.lnk cleanly (1 entry, both healthy).
	const wslDir1 = join(root, "bg-wsl-1");
	const winDir1 = join(root, "bg-win-1");
	await mkdir(wslDir1, { recursive: true });
	await mkdir(winDir1, { recursive: true });
	await installWindowsLauncher(wslDir1, launch, [programsWin, startupWin, localWin, pinWin], "linux", runPs, wslEnv, {
		mountRoot,
		wsl: true,
	});
	await installWindowsLauncher(winDir1, launch, [programsLocal, "", localLocal, pinLocal], "win32", runPs, winEnv);
	assert.deepEqual(await readdir(programsLocal), ["PanCode.lnk"]);
	assert.equal(await windowsLauncherStatus(winDir1, "win32"), "installed");
	assert.equal(await windowsLauncherStatus(wslDir1, "linux"), "installed");
	// Uninstalling WSL preserves native's adopted PanCode.lnk.
	assert.equal(await uninstallWindowsLauncher(wslDir1, runPs), "absent");
	assert.deepEqual(await readdir(programsLocal), ["PanCode.lnk"]);
	assert.equal(await windowsLauncherStatus(winDir1, "win32"), "installed");
	assert.equal(await uninstallWindowsLauncher(winDir1, runPs), "absent");
	assert.deepEqual(await readdir(programsLocal), []);

	// Order 2: Native Windows installs first, then WSL adopts PanCode.lnk cleanly (1 entry, no unverifiedShortcutError).
	const winDir2 = join(root, "bg-win-2");
	const wslDir2 = join(root, "bg-wsl-2");
	await mkdir(winDir2, { recursive: true });
	await mkdir(wslDir2, { recursive: true });
	await installWindowsLauncher(winDir2, launch, [programsLocal, "", localLocal, pinLocal], "win32", runPs, winEnv);
	await installWindowsLauncher(wslDir2, launch, [programsWin, startupWin, localWin, pinWin], "linux", runPs, wslEnv, {
		mountRoot,
		wsl: true,
	});
	assert.deepEqual(await readdir(programsLocal), ["PanCode.lnk"]);
	assert.equal(await windowsLauncherStatus(wslDir2, "linux"), "installed");
	assert.equal(await windowsLauncherStatus(winDir2, "win32"), "installed");
	// Uninstalling native preserves WSL's adopted PanCode.lnk.
	assert.equal(await uninstallWindowsLauncher(winDir2, runPs), "absent");
	assert.deepEqual(await readdir(programsLocal), ["PanCode.lnk"]);
	assert.equal(await windowsLauncherStatus(wslDir2, "linux"), "installed");
	assert.equal(await uninstallWindowsLauncher(wslDir2, runPs), "absent");
	assert.deepEqual(await readdir(programsLocal), []);
});

test("findWindowsPanterm checks %LOCALAPPDATA%\\PanCode\\PanTerm\\panterm.exe before Windows PATH fallback", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-wsl-panterm-find-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mountRoot = join(root, "mnt");
	const pathDir = join(mountRoot, "c", "tools");
	const contractDir = join(mountRoot, "c", "Users", "alice", "AppData", "Local", "PanCode", "PanTerm");
	await mkdir(pathDir, { recursive: true });
	await writeFile(join(pathDir, "panterm.exe"), "pe-path");
	await chmod(join(pathDir, "panterm.exe"), 0o755);
	const env = { PATH: pathDir };
	const localAppData = "C:\\Users\\alice\\AppData\\Local";
	assert.equal(findWindowsPanterm(env, localAppData, mountRoot), "C:\\tools\\panterm.exe");
	await mkdir(contractDir, { recursive: true });
	await writeFile(join(contractDir, "panterm.exe"), "pe-contract");
	assert.equal(
		findWindowsPanterm(env, localAppData, mountRoot),
		"C:\\Users\\alice\\AppData\\Local\\PanCode\\PanTerm\\panterm.exe",
	);
	assert.equal(findWindowsPanterm({ PATH: "" }, undefined, mountRoot), null);
});

test("menu-owner.json accepts self-recorded pair after crash between writes and requires live manifest or open.ps1 for siblings (C)", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-owner-crash-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	const winDir = join(root, "bg-win");
	const otherWinDir = join(root, "bg-other");
	for (const d of [programs, local, winDir, otherWinDir]) await mkdir(d, { recursive: true });
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const serverEntry = join(root, "server.js");
	await writeFile(serverEntry, "");
	const launch = { node: process.execPath, entry: serverEntry, icon };
	const env = { SystemRoot: "C:\\Windows", PATH: "" };
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_MENU_PATH) {
			await writeFile(
				values.PANCODE_WIN_MENU_PATH,
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_MENU_ARGS }),
			);
		}
		return "";
	};

	await installWindowsLauncher(winDir, launch, [programs, "", local], "win32", runPs, env);
	const guiRoot = join(local, "pancode", "gui");
	const selfId = createHash("sha256").update(winDir).digest("hex").slice(0, 16);
	const menuPath = join(programs, "PanCode.lnk");

	// 1. Crash between writing PanCode.lnk + menu-owner.json and updating windows.json:
	//    PanCode.lnk and menu-owner.json agree on a new hash for selfId while windows.json still has the prior hash.
	const crashedBytes = Buffer.from('{"target":"conhost","args":"--crashed-self-write"}');
	await writeFile(menuPath, crashedBytes);
	await writeFile(
		join(guiRoot, "menu-owner.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			id: selfId,
			mode: "win32",
			menuSha256: createHash("sha256").update(crashedBytes).digest("hex"),
			manifestPath: join(winDir, "windows.json"),
		}),
	);
	assert.equal(await windowsLauncherStatus(winDir, "win32"), "installed", "self-claimed pair accepted after crash");
	await installWindowsLauncher(winDir, launch, [programs, "", local], "win32", runPs, env);
	assert.equal(await windowsLauncherStatus(winDir, "win32"), "installed");

	// Fresh-install crash recovery (no windows.json yet, but self-recorded menu-owner.json matches PanCode.lnk).
	await rm(join(winDir, "windows.json"));
	await installWindowsLauncher(winDir, launch, [programs, "", local], "win32", runPs, env);
	assert.equal(await windowsLauncherStatus(winDir, "win32"), "installed");

	// 2. A dead sibling directory (only leftover panterm/window-state.toml, no windows.json and no open.ps1)
	//    must NOT count as a live sibling owner.
	const deadSiblingId = "abcdef0123456789";
	await mkdir(join(guiRoot, deadSiblingId, "panterm"), { recursive: true });
	await writeFile(join(guiRoot, deadSiblingId, "panterm", "window-state.toml"), "width = 1200\n");
	const foreignBytes = Buffer.from("replaced-by-dead-sibling-or-tamper");
	await writeFile(menuPath, foreignBytes);
	await writeFile(
		join(guiRoot, "menu-owner.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			id: deadSiblingId,
			mode: "win32",
			menuSha256: createHash("sha256").update(foreignBytes).digest("hex"),
			manifestPath: join(otherWinDir, "windows.json"),
		}),
	);
	assert.equal(
		await windowsLauncherStatus(winDir, "win32"),
		"modified",
		"dead sibling without windows.json or open.ps1 never waives tamper detection",
	);
	await assert.rejects(uninstallWindowsLauncher(winDir, runPs), /changed/);
});

test("0.9.8 upgrade with both PanCode.lnk and PanCode (Windows).lnk removes hash-verified legacy entry from either side (D)", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-098-both-entries-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mountRoot = join(root, "mnt");
	const winDrive = join(mountRoot, "c");
	const programsLocal = join(winDrive, "Users", "dev", "Programs");
	const startupLocal = join(winDrive, "Users", "dev", "Startup");
	const localLocal = join(winDrive, "Users", "dev", "Local");
	const pinLocal = join(winDrive, "Users", "dev", "TaskBar");
	const nativeBgWin = "C:\\Users\\dev\\Local\\pancode\\state\\gui\\background";
	const nativeBgLocal = windowsToWsl(nativeBgWin, mountRoot);
	for (const d of [programsLocal, startupLocal, localLocal, pinLocal, nativeBgLocal])
		await mkdir(d, { recursive: true });

	const programsWin = "C:\\Users\\dev\\Programs";
	const startupWin = "C:\\Users\\dev\\Startup";
	const localWin = "C:\\Users\\dev\\Local";
	const pinWin = "C:\\Users\\dev\\TaskBar";
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const serverEntry = join(root, "server.js");
	await writeFile(serverEntry, "");
	const launch = { node: process.execPath, entry: serverEntry, icon };

	const resolvePath = (p: string) => (/^[A-Za-z]:\\/u.test(p) ? windowsToWsl(p, mountRoot) : p);
	const pinCalls: Array<Record<string, string>> = [];
	const runPs = async (script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_SHORTCUT_PATH) {
			const raw = await readFile(resolvePath(values.PANCODE_WIN_SHORTCUT_PATH), "utf8");
			return raw;
		}
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_MENU_PATH) {
			await writeFile(
				resolvePath(values.PANCODE_WIN_MENU_PATH),
				JSON.stringify({ target: values.PANCODE_WIN_TARGET, args: values.PANCODE_WIN_MENU_ARGS }),
			);
		} else if (values.PANCODE_WIN_PIN_FOLDER) {
			pinCalls.push(values);
		}
		if (values.PANCODE_WIN_STARTUP_PATH) {
			await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "startup-lnk");
		}
		return "";
	};

	const wslDir = join(root, "bg-wsl-098");
	await mkdir(wslDir, { recursive: true });
	const wslEnv = { WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" };
	const wslFolders = [programsWin, startupWin, localWin, pinWin] as const;

	// Seed 0.9.8 state: WSL owns PanCode.lnk, native Windows owns PanCode (Windows).lnk.
	await installWindowsLauncher(wslDir, launch, wslFolders, "linux", runPs, wslEnv, { mountRoot, wsl: true });
	const legacyMenuLocal = join(programsLocal, "PanCode (Windows).lnk");
	const legacyTarget = "C:\\Windows\\System32\\conhost.exe";
	const legacyArgs = `--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\app\\server.js" background open --directory "${nativeBgWin}"`;
	const legacyContent = Buffer.from(JSON.stringify({ target: legacyTarget, args: legacyArgs }));
	const legacySha = createHash("sha256").update(legacyContent).digest("hex");
	await writeFile(legacyMenuLocal, legacyContent);
	const nativeAppDir = join(
		localLocal,
		"pancode",
		"gui",
		createHash("sha256").update(nativeBgLocal).digest("hex").slice(0, 16),
	);
	await mkdir(nativeAppDir, { recursive: true });
	await writeFile(
		join(nativeBgLocal, "windows.json"),
		JSON.stringify({
			v: 1,
			owner: "pancode-gui-windows",
			mode: "win32",
			launch: createHash("sha256").update(`${legacyTarget}\n${legacyArgs}`).digest("hex"),
			files: [{ path: legacyMenuLocal, sha256: legacySha }],
			menuPath: legacyMenuLocal,
			pinFolder: pinLocal,
			target: legacyTarget,
			menuArgs: legacyArgs,
			appDirectory: nativeAppDir,
		}),
	);

	// 1. A tampered/unverified PanCode (Windows).lnk must NOT be removed by WSL upgrade.
	await writeFile(legacyMenuLocal, JSON.stringify({ target: legacyTarget, args: `${legacyArgs} --tampered` }));
	await installWindowsLauncher(wslDir, launch, wslFolders, "linux", runPs, wslEnv, { mountRoot, wsl: true });
	assert.deepEqual((await readdir(programsLocal)).sort(), ["PanCode (Windows).lnk", "PanCode.lnk"]);

	// 2. Restore hash-verified 0.9.8 PanCode (Windows).lnk: WSL-only upgrade removes it and migrates its pin.
	await writeFile(legacyMenuLocal, legacyContent);
	pinCalls.length = 0;
	await installWindowsLauncher(wslDir, launch, wslFolders, "linux", runPs, wslEnv, { mountRoot, wsl: true });
	assert.deepEqual(await readdir(programsLocal), ["PanCode.lnk"], "WSL-only 0.9.8 upgrade leaves only PanCode.lnk");
	assert.equal(pinCalls.length, 1);
	assert.equal(pinCalls[0]?.PANCODE_WIN_PREVIOUS_TARGET, legacyTarget);
	assert.equal(pinCalls[0]?.PANCODE_WIN_PREVIOUS_ARGS, legacyArgs);
	assert.equal(
		await windowsLauncherStatus(nativeBgLocal, "win32"),
		"installed",
		"native 0.9.8 manifest stays healthy after WSL supersedes PanCode (Windows).lnk with PanCode.lnk",
	);

	// 3. Seed both 0.9.8 entries again and upgrade from the native Windows side: leaves only PanCode.lnk.
	await writeFile(legacyMenuLocal, legacyContent);
	await installWindowsLauncher(nativeBgLocal, launch, [programsLocal, "", localLocal, pinLocal], "win32", runPs, {
		SystemRoot: "C:\\Windows",
		PATH: "",
	});
	assert.deepEqual(await readdir(programsLocal), ["PanCode.lnk"], "native 0.9.8 upgrade leaves only PanCode.lnk");
	assert.equal(await windowsLauncherStatus(nativeBgLocal, "win32"), "installed");
	assert.equal(await windowsLauncherStatus(wslDir, "linux"), "installed");
});

test("menu-owner lock defers to a live same-hostname lock from the other environment (WSL vs native) until release or lease expiry (I-12)", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-menu-lock-i12-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const programs = join(root, "Programs");
	const local = join(root, "Local");
	const bgDir = join(root, "bg");
	const guiRoot = join(local, "pancode", "gui");
	for (const d of [programs, guiRoot, bgDir]) await mkdir(d, { recursive: true });
	const icon = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const serverEntry = join(root, "server.js");
	await writeFile(serverEntry, "");
	const launch = { node: process.execPath, entry: serverEntry, icon };
	const menuOwnerTarget = join(guiRoot, "menu-owner.json");
	const lockPath = `${menuOwnerTarget}.lock`;
	const otherEnv = process.platform === "win32" ? "linux" : "win32";
	const deadLocalPid = 999_999_999;

	// Seed a live-looking lock from the other OS on the SAME computer hostname (WSL2 mirrors Windows hostname).
	const record = `${JSON.stringify({
		host: hostname(),
		env: otherEnv,
		pid: deadLocalPid,
		birthToken: `pid-${deadLocalPid}`,
		pidNs: null,
		bootId: null,
		at: new Date().toISOString(),
		note: "updating Start Menu shortcut ownership",
	})}\n`;
	await writeFile(lockPath, record);
	const fresh = new Date(Date.now() - 1_000);
	await utimes(lockPath, fresh, fresh);

	let psCalls = 0;
	let menuCalls = 0;
	const runPs = async (_script: string, values: Record<string, string> = {}) => {
		psCalls += 1;
		if (values.PANCODE_WIN_MENU_PATH) {
			menuCalls += 1;
			await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		}
		return "";
	};
	const env = { SystemRoot: "C:\\Windows", PATH: "" };
	const pendingInstall = installWindowsLauncher(bgDir, launch, [programs, "", local], "win32", runPs, env);

	// Contend through withStateFileLock on the same menu-owner.json path while installWindowsLauncher waits.
	const escapedHost = hostname().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	await assert.rejects(
		withStateFileLock(menuOwnerTarget, async () => "stolen", { timeoutMs: 80, foreignExpiresMs: 30_000 }),
		new RegExp(`on ${escapedHost} \\(${otherEnv}\\).*cannot be checked from here`),
	);
	assert.equal(psCalls, 0, "installWindowsLauncher must wait while cross-environment lock is fresh");
	assert.equal(
		await readFile(lockPath, "utf8"),
		record,
		"live cross-environment lock stays untouched despite dead local pid",
	);

	// Releasing the foreign lock lets the waiting installWindowsLauncher finish cleanly.
	await rm(lockPath);
	await pendingInstall;
	assert.equal(menuCalls, 1);
	assert.equal(await windowsLauncherStatus(bgDir, "win32"), "installed");
	await assert.rejects(stat(lockPath), { code: "ENOENT" });

	// Once the foreign holder stops refreshing past withMenuOwnerLock's 30 s lease, installWindowsLauncher reclaims it.
	await writeFile(lockPath, record);
	const expired = new Date(Date.now() - 45_000);
	await utimes(lockPath, expired, expired);
	await installWindowsLauncher(bgDir, launch, [programs, "", local], "win32", runPs, env);
	assert.equal(menuCalls, 2);
	await assert.rejects(stat(lockPath), { code: "ENOENT" });
});

test("Windows Jump List registers New PanCode window, Open a folder…, and recent folders for native and WSL launchers with hash verification, rollback, and sibling-safe uninstall", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-win-jumplist-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const mountRoot = join(root, "mnt");
	const programsLocal = join(mountRoot, "c", "Users", "dev", "Programs");
	const startupLocal = join(mountRoot, "c", "Users", "dev", "Startup");
	const localLocal = join(mountRoot, "c", "Users", "dev", "AppData", "Local");
	const pinLocal = join(mountRoot, "c", "Users", "dev", "TaskBar");
	const contractPanterm = join(localLocal, "PanCode", "PanTerm", "panterm.exe");
	const installRoot = join(root, "install");
	const versionDir = join(installRoot, "versions", "0.9.9");
	const serverEntry = join(versionDir, "lib", "node_modules", "pancode", "dist", "gui", "server.js");
	const versionNode = join(versionDir, "bin", "node");
	const stableLauncher = join(root, "bin", "pancode");
	const icon = fileURLToPath(new URL("../client/public/favicon.png", import.meta.url));
	await mkdir(programsLocal, { recursive: true });
	await mkdir(startupLocal, { recursive: true });
	await mkdir(pinLocal, { recursive: true });
	await mkdir(join(contractPanterm, ".."), { recursive: true });
	await mkdir(join(versionDir, "lib", "node_modules", "pancode", "dist", "gui"), { recursive: true });
	await mkdir(join(versionDir, "bin"), { recursive: true });
	await mkdir(join(root, "bin"), { recursive: true });
	await writeFile(contractPanterm, "MZ-panterm");
	await writeFile(serverEntry, "export {};\n");
	await writeFile(versionNode, "#!/bin/sh\n");
	await writeFile(stableLauncher, "#!/bin/sh\n");
	await writeFile(
		join(installRoot, "install.json"),
		JSON.stringify({
			schema: 3,
			kind: "pancode-installer",
			current: versionDir,
			node: versionNode,
			launcher: stableLauncher,
		}),
	);

	const programsWin = "C:\\Users\\dev\\Programs";
	const startupWin = "C:\\Users\\dev\\Startup";
	const localWin = "C:\\Users\\dev\\AppData\\Local";
	const pinWin = "C:\\Users\\dev\\TaskBar";
	const resolvePath = (value: string) => (/^[A-Za-z]:\\/.test(value) ? windowsToWsl(value, mountRoot) : value);

	const jumpListSets: Array<Record<string, string>> = [];
	const jumpListDeletes: Array<Record<string, string>> = [];
	const makePs =
		(opts: { failAfterJumpList?: boolean } = {}) =>
		async (script: string, values: Record<string, string> = {}) => {
			if (script.includes("--list --verbose")) return "";
			if (script === windowsJumpListScript) {
				jumpListSets.push(values);
				return "";
			}
			if (script === windowsDeleteJumpListScript) {
				jumpListDeletes.push(values);
				return "";
			}
			if (values.PANCODE_WIN_SHORTCUT_PATH) {
				const raw = await readFile(resolvePath(values.PANCODE_WIN_SHORTCUT_PATH), "utf8");
				const parsed = JSON.parse(raw) as Record<string, string>;
				return JSON.stringify({ target: parsed.PANCODE_WIN_TARGET ?? "", args: parsed.PANCODE_WIN_MENU_ARGS ?? "" });
			}
			if (values.PANCODE_WIN_MENU_PATH) {
				await writeFile(resolvePath(values.PANCODE_WIN_MENU_PATH), JSON.stringify(values));
			}
			if (values.PANCODE_WIN_STARTUP_PATH) {
				await writeFile(resolvePath(values.PANCODE_WIN_STARTUP_PATH), "startup-lnk");
			}
			if (opts.failAfterJumpList && values.PANCODE_WIN_PIN_FOLDER) {
				throw new Error("pin fail");
			}
			return "";
		};

	const launch = { node: versionNode, entry: serverEntry, icon };
	const wslDir = join(root, "bg-wsl");
	const winDir = join(root, "bg-win");
	await mkdir(wslDir, { recursive: true });
	await mkdir(winDir, { recursive: true });
	const wslRecent = ["/home/dev/work/api", "/home/dev/personal/api", "/home/dev/my project"];
	const runPs = makePs();

	// 1. WSL install writes hash-verified jump-list.json, registers Jump List on dev.pancode.PanCode, and enforces user-clean labels.
	await installWindowsLauncher(
		wslDir,
		launch,
		[programsWin, startupWin, localWin, pinWin],
		"linux",
		runPs,
		{ WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" },
		{ mountRoot, wsl: true, recentFolders: wslRecent },
	);
	assert.equal(jumpListSets.length, 1);
	const wslManifest = JSON.parse(await readFile(join(wslDir, "windows.json"), "utf8")) as {
		appDirectory: string;
		appLocalDirectory: string;
		files: Array<{ path: string; sha256: string }>;
		jumpList?: { appId: string; file: string; taskCount: number; recentCount: number };
	};
	assert.deepEqual(wslManifest.jumpList, {
		appId: "dev.pancode.PanCode",
		file: join(wslManifest.appLocalDirectory, "jump-list.json"),
		taskCount: 2,
		recentCount: 3,
	});
	assert.equal(jumpListSets[0]?.PANCODE_WIN_IDENTITY_SOURCE, `${wslManifest.appDirectory}\\identity.cs`);
	assert.equal(jumpListSets[0]?.PANCODE_WIN_JUMP_LIST_PATH, `${wslManifest.appDirectory}\\jump-list.json`);
	const jumpJsonPath = join(wslManifest.appLocalDirectory, "jump-list.json");
	assert.ok(wslManifest.files.some((file) => file.path === jumpJsonPath));
	const jumpPayload = JSON.parse(await readFile(jumpJsonPath, "utf8")) as ReturnType<typeof windowsJumpListSpec>;
	assert.equal(jumpPayload.appId, "dev.pancode.PanCode");
	assert.deepEqual(
		jumpPayload.tasks.map((item) => item.title),
		["New PanCode window", "Open a folder\u2026"],
	);
	assert.match(jumpPayload.tasks[0]?.args ?? "", /-NewWindow\b/);
	assert.match(jumpPayload.tasks[1]?.args ?? "", /-STA\b.*-PickFolder\b/);
	assert.deepEqual(
		jumpPayload.recent.map((item) => item.title),
		["api (work)", "api (personal)", "my project"],
	);
	assert.match(jumpPayload.recent[2]?.args ?? "", /-Directory "\/home\/dev\/my project"/);
	for (const item of [...jumpPayload.tasks, ...jumpPayload.recent]) {
		assert.doesNotMatch(item.title, /panterm|herdr|\brio\b/iu);
		assert.doesNotMatch(item.description, /panterm|herdr|\brio\b/iu);
	}

	// 2. Tampering jump-list.json is caught as modified and refuses uninstall; deleting it reports missing.
	const savedJumpBytes = await readFile(jumpJsonPath);
	await writeFile(jumpJsonPath, `${savedJumpBytes.toString("utf8")}// tampered\n`);
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "modified");
	await assert.rejects(uninstallWindowsLauncher(wslDir, runPs), /changed/);
	await rm(jumpJsonPath);
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "missing");
	await writeFile(jumpJsonPath, savedJumpBytes);
	assert.equal(await windowsLauncherStatus(wslDir, "linux", true), "installed");

	// 3. Native Windows install adopts PanCode.lnk and registers its own Jump List; uninstalling WSL sibling skips DeleteJumpList,
	//    while uninstalling the owning native launcher deletes the Jump List for dev.pancode.PanCode.
	const winRecent = ["C:\\Users\\dev\\work\\app", "C:\\Users\\dev\\personal\\app"];
	await installWindowsLauncher(
		winDir,
		launch,
		[programsLocal, "", localLocal, pinLocal],
		"win32",
		runPs,
		{ SystemRoot: "C:\\Windows", PATH: "" },
		{ recentFolders: winRecent },
	);
	assert.equal(jumpListSets.length, 2);
	const winManifest = JSON.parse(await readFile(join(winDir, "windows.json"), "utf8")) as {
		appDirectory: string;
		jumpList?: { appId: string; file: string; taskCount: number; recentCount: number };
	};
	assert.equal(winManifest.jumpList?.appId, "dev.pancode.PanCode");
	assert.equal(winManifest.jumpList?.recentCount, 2);
	const winJump = JSON.parse(await readFile(join(winManifest.appDirectory, "jump-list.json"), "utf8")) as ReturnType<
		typeof windowsJumpListSpec
	>;
	assert.deepEqual(
		winJump.recent.map((item) => item.title),
		["app (work)", "app (personal)"],
	);

	// WSL uninstall sees live native sibling owns PanCode.lnk -> must NOT delete shared Jump List.
	assert.equal(await uninstallWindowsLauncher(wslDir, runPs), "absent");
	assert.equal(jumpListDeletes.length, 0, "sibling uninstall must preserve shared Jump List");

	// Native uninstall owns PanCode.lnk -> MUST delete Jump List for dev.pancode.PanCode.
	assert.equal(await uninstallWindowsLauncher(winDir, runPs), "absent");
	assert.equal(jumpListDeletes.length, 1);
	assert.equal(jumpListDeletes[0]?.PANCODE_WIN_APP_ID, "dev.pancode.PanCode");
	await assert.rejects(stat(join(winManifest.appDirectory, "jump-list.json")), { code: "ENOENT" });

	// 4. Jump List COM/PowerShell failure is best-effort: keeps the committed launcher and returns a warning.
	const warnDir = join(root, "bg-jl-warn");
	await mkdir(warnDir, { recursive: true });
	const warnPs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (script === windowsJumpListScript) throw new Error("COM E_ACCESSDENIED");
		if (script === windowsDeleteJumpListScript) {
			jumpListDeletes.push(values);
			return "";
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};
	const warnResult = await installWindowsLauncher(
		warnDir,
		launch,
		[programsLocal, "", localLocal, pinLocal],
		"win32",
		warnPs,
		{ SystemRoot: "C:\\Windows", PATH: "" },
		{ recentFolders: winRecent },
	);
	assert.equal(warnResult.status, "installed");
	assert.ok("warning" in warnResult && typeof warnResult.warning === "string");
	assert.match(warnResult.warning, /Windows Jump List could not be updated\./);
	assert.equal(await windowsLauncherStatus(warnDir, "win32"), "installed");

	// 5. Missing identity.cs on uninstall still deletes the Jump List via embedded source and PanCode's own app id;
	//    a manifest claiming a foreign jumpList.appId is rejected as invalid.
	const warnManifestPath = join(warnDir, "windows.json");
	const warnManifestRaw = await readFile(warnManifestPath, "utf8");
	const warnManifest = JSON.parse(warnManifestRaw) as {
		appDirectory: string;
		jumpList: { appId: string; file: string; taskCount: number; recentCount: number };
	};
	await writeFile(
		warnManifestPath,
		JSON.stringify({ ...warnManifest, jumpList: { ...warnManifest.jumpList, appId: "Foreign.App" } }),
	);
	assert.equal(await windowsLauncherStatus(warnDir, "win32"), "invalid");
	await writeFile(warnManifestPath, warnManifestRaw);
	await rm(join(warnManifest.appDirectory, "identity.cs"));
	const deletesBeforeMissingIdentity = jumpListDeletes.length;
	assert.equal(await uninstallWindowsLauncher(warnDir, warnPs), "absent");
	assert.equal(jumpListDeletes.length, deletesBeforeMissingIdentity + 1);
	assert.equal(jumpListDeletes.at(-1)?.PANCODE_WIN_APP_ID, "dev.pancode.PanCode");
	assert.equal(jumpListDeletes.at(-1)?.PANCODE_WIN_IDENTITY_SOURCE, undefined);
	assert.ok(jumpListDeletes.at(-1)?.PANCODE_WIN_IDENTITY_CODE?.includes("DeleteJumpList"));

	// 6. Plain-console / GUI fallback launchers (without PanTerm) still register a Jump List with static actions
	//    (both native win32 and WSL), pure fallbackLaunch specs register "New PanCode window", and typographic single
	//    quotes (U+2018/U+2019) are escaped in generated PowerShell scripts.
	await rm(contractPanterm);
	const fallbackDir = join(root, "bg-fallback-jl");
	const bareEntry = join(root, "bare-server.js");
	await mkdir(fallbackDir, { recursive: true });
	await writeFile(bareEntry, "export {};\n");
	const setsBeforeFallback = jumpListSets.length;
	const fallbackRes = await installWindowsLauncher(
		fallbackDir,
		{ node: process.execPath, entry: bareEntry, icon },
		[programsLocal, "", localLocal, pinLocal],
		"win32",
		runPs,
		{ SystemRoot: "C:\\Windows", PATH: "" },
		{ recentFolders: winRecent },
	);
	assert.equal(fallbackRes.status, "installed");
	assert.equal(jumpListSets.length, setsBeforeFallback + 1);
	const fallbackManifest = JSON.parse(await readFile(join(fallbackDir, "windows.json"), "utf8")) as {
		appDirectory: string;
		jumpList?: { appId: string; taskCount: number; recentCount: number };
	};
	assert.equal(fallbackManifest.jumpList?.appId, "dev.pancode.PanCode");
	assert.equal(fallbackManifest.jumpList?.taskCount, 2);
	assert.equal(fallbackManifest.jumpList?.recentCount, 2);
	const fallbackSpec = JSON.parse(
		await readFile(join(fallbackManifest.appDirectory, "jump-list.json"), "utf8"),
	) as ReturnType<typeof windowsJumpListSpec>;
	assert.deepEqual(
		fallbackSpec.tasks.map((item) => item.title),
		["New PanCode window", "Open a folder\u2026"],
	);
	assert.match(fallbackSpec.tasks[0]?.args ?? "", /background open --directory/);
	assert.match(fallbackSpec.tasks[1]?.args ?? "", /-PickFolder/);
	assert.equal(await uninstallWindowsLauncher(fallbackDir, runPs), "absent");

	// 6b. Native fallback shortcut & pin updates stay pure WScript.Shell (no Add-Type inside the transaction),
	//     and a DeleteJumpList COM/Add-Type failure on uninstall warns without aborting file or ownership cleanup.
	const noAddTypeDir = join(root, "bg-no-addtype");
	await mkdir(noAddTypeDir, { recursive: true });
	const noAddTypePin = join(pinLocal, "PanCode.lnk");
	await writeFile(noAddTypePin, "existing-pin");
	const noAddTypePs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_PIN_INSPECT_FOLDER) {
			return JSON.stringify([{ name: "PanCode.lnk", target: "", args: "" }]);
		}
		if (values.PANCODE_WIN_PIN_FOLDER) {
			assert.equal(values.PANCODE_WIN_IDENTITY_SOURCE, undefined, "fallback pin update must not require Add-Type");
			assert.equal(values.PANCODE_WIN_APP_ID, undefined, "fallback pin update must not require Add-Type");
			return JSON.stringify({ updated: [], error: "" });
		}
		if (values.PANCODE_WIN_MENU_PATH) {
			assert.ok(!script.includes("Add-Type"), "native fallback shortcut must stay pure WScript.Shell without Add-Type");
			assert.equal(values.PANCODE_WIN_IDENTITY_SOURCE, undefined);
			assert.equal(values.PANCODE_WIN_APP_ID, undefined);
			await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
			return "";
		}
		if (script.includes("Add-Type")) throw new Error("Add-Type disallowed by host policy");
		return "";
	};
	const noAddTypeRes = await installWindowsLauncher(
		noAddTypeDir,
		{ node: process.execPath, entry: bareEntry, icon },
		[programsLocal, "", localLocal, pinLocal],
		"win32",
		noAddTypePs,
		{ SystemRoot: "C:\\Windows", PATH: "" },
		{ recentFolders: winRecent },
	);
	assert.equal(noAddTypeRes.status, "installed");
	assert.ok("warning" in noAddTypeRes && typeof noAddTypeRes.warning === "string");
	assert.match(noAddTypeRes.warning, /Windows Jump List could not be updated\./);
	assert.equal(await windowsLauncherStatus(noAddTypeDir, "win32"), "installed");
	const noAddTypeManifest = JSON.parse(await readFile(join(noAddTypeDir, "windows.json"), "utf8")) as {
		appDirectory: string;
		menuPath: string;
	};
	const deleteWarnings: string[] = [];
	assert.equal(
		await uninstallWindowsLauncher(noAddTypeDir, noAddTypePs, {
			onWarning: (warning) => {
				deleteWarnings.push(warning);
			},
		}),
		"absent",
	);
	assert.deepEqual(deleteWarnings, ["Windows Jump List could not be cleared."]);
	assert.doesNotMatch(deleteWarnings[0] ?? "", /panterm|herdr|\brio\b/iu);
	await assert.rejects(stat(noAddTypeManifest.menuPath), { code: "ENOENT" });
	await assert.rejects(stat(join(noAddTypeDir, "windows.json")), { code: "ENOENT" });
	await assert.rejects(stat(join(localLocal, "pancode", "gui", "menu-owner.json")), { code: "ENOENT" });
	await rm(noAddTypePin, { force: true });

	// WSL without PanTerm also registers a Jump List under its per-install app id.
	const wslFallbackDir = join(root, "bg-wsl-fallback-jl");
	await mkdir(wslFallbackDir, { recursive: true });
	const setsBeforeWslFallback = jumpListSets.length;
	const deletesBeforeWslFallback = jumpListDeletes.length;
	await installWindowsLauncher(
		wslFallbackDir,
		launch,
		[programsWin, startupWin, localWin, pinWin],
		"linux",
		runPs,
		{ WSL_DISTRO_NAME: "Ubuntu-24.04", PATH: "" },
		{ mountRoot, wsl: true, recentFolders: wslRecent },
	);
	assert.equal(jumpListSets.length, setsBeforeWslFallback + 1);
	const wslFallbackManifest = JSON.parse(await readFile(join(wslFallbackDir, "windows.json"), "utf8")) as {
		appId: string;
		jumpList?: { appId: string; taskCount: number; recentCount: number };
	};
	assert.equal(wslFallbackManifest.jumpList?.appId, wslFallbackManifest.appId);
	assert.equal(wslFallbackManifest.jumpList?.taskCount, 2);
	assert.equal(await uninstallWindowsLauncher(wslFallbackDir, runPs), "absent");
	assert.equal(jumpListDeletes.length, deletesBeforeWslFallback + 1);
	assert.equal(jumpListDeletes.at(-1)?.PANCODE_WIN_APP_ID, wslFallbackManifest.appId);

	// Pure GUI fallback spec without a launch script still exposes "New PanCode window".
	const guiOnlySpec = windowsJumpListSpec({
		appId: "dev.pancode.PanCode",
		target: "C:\\Windows\\System32\\conhost.exe",
		iconWin: "C:\\Users\\dev\\pancode.ico",
		fallbackLaunch: { target: "C:\\Windows\\System32\\conhost.exe", args: "--headless node server.js" },
	});
	assert.deepEqual(
		guiOnlySpec.tasks.map((item) => item.title),
		["New PanCode window"],
	);
	assert.deepEqual(guiOnlySpec.recent, []);

	const curlyScript = windowsEmbeddedLaunchScript({
		mode: "win32",
		pantermDir: "C:\\Users\\O\u2019Brien\\panterm",
		localAppData: "C:\\Users\\O\u2019Brien\\Local",
		fallbackCommand: ["C:\\Users\\O\u2019Brien\\pancode.exe"],
		wslShell: { distro: "Ubuntu", user: "dev", command: ["/home/dev/o\u2019brien/pancode"] },
	});
	assert.ok(curlyScript.includes("O\u2019\u2019Brien"), "U+2019 must be doubled in PowerShell single-quoted literals");
	assert.ok(curlyScript.includes("o\u2019\u2019brien"), "U+2019 must be doubled in WSL command literals");
	assert.ok(
		curlyScript.includes("Folder no longer exists:"),
		"vanished recent folder must emit a one-line notice before falling back",
	);
});

test("I-14 r2 follow-up: failed pin snapshot skips update with warning, only updater-written pins roll back, writePantermConfig preserves default mode, and apostrophe paths stay out of user rollback text", async (t) => {
	const root = await mkdtemp(join(tmpdir(), "pancode-i14-r2-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	const userRoot = join(root, "O'Brien");
	const programs = join(userRoot, "Programs");
	const local = join(userRoot, "Local");
	const pinFolder = join(userRoot, "TaskBar");
	const bgDir = join(userRoot, "bg");
	const contractPanterm = join(local, "PanCode", "PanTerm", "panterm.exe");
	const icon1 = fileURLToPath(new URL("../client/public/icon-192.png", import.meta.url));
	const icon2 = fileURLToPath(new URL("../client/public/favicon.png", import.meta.url));
	const serverEntry = join(root, "server.js");
	await mkdir(programs, { recursive: true });
	await mkdir(pinFolder, { recursive: true });
	await mkdir(bgDir, { recursive: true });
	await mkdir(join(contractPanterm, ".."), { recursive: true });
	await writeFile(contractPanterm, "MZ-panterm");
	await writeFile(serverEntry, "export {};\n");
	const launch = { node: process.execPath, entry: serverEntry, icon: icon1 };
	const env = { SystemRoot: "C:\\Windows", PATH: "" };

	// Initial install succeeds cleanly.
	const initialPs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};
	await installWindowsLauncher(bgDir, launch, [programs, "", local, pinFolder], "win32", initialPs, env);
	const manifest = JSON.parse(await readFile(join(bgDir, "windows.json"), "utf8")) as {
		appDirectory: string;
		target: string;
		menuArgs: string;
	};

	// 1 (BLOCKER): When pin snapshot fails or returns malformed output while pins exist, pinUpdateScript is skipped and a warning is reported.
	const pinA = join(pinFolder, "PinA.lnk");
	const pinB = join(pinFolder, "PinB.lnk");
	const pinABefore = Buffer.from("pin-a-original");
	const pinBBefore = Buffer.from("pin-b-original");
	await writeFile(pinA, pinABefore);
	await writeFile(pinB, pinBBefore);
	let pinUpdaterRuns = 0;
	const badSnapshotPs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_PIN_INSPECT_FOLDER) throw new Error("pin inspect timed out");
		if (values.PANCODE_WIN_PIN_FOLDER) {
			pinUpdaterRuns += 1;
			return JSON.stringify({ updated: ["PinA.lnk"], error: "" });
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};
	const skippedPinRes = await installWindowsLauncher(
		bgDir,
		{ ...launch, icon: icon2 },
		[programs, "", local, pinFolder],
		"win32",
		badSnapshotPs,
		env,
	);
	assert.equal(skippedPinRes.status, "installed");
	assert.equal(pinUpdaterRuns, 0, "pin updater must not run when snapshot fails");
	assert.ok("warning" in skippedPinRes && typeof skippedPinRes.warning === "string");
	assert.match(skippedPinRes.warning, /Taskbar pins were not updated/);
	assert.deepEqual(await readFile(pinA), pinABefore);

	// Malformed JSON from pin inspection also skips the pin updater and reports a warning.
	const malformedSnapshotPs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_PIN_INSPECT_FOLDER) return "not-json";
		if (values.PANCODE_WIN_PIN_FOLDER) {
			pinUpdaterRuns += 1;
			return "";
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};
	const malformedRes = await installWindowsLauncher(
		bgDir,
		launch,
		[programs, "", local, pinFolder],
		"win32",
		malformedSnapshotPs,
		env,
	);
	assert.equal(malformedRes.status, "installed");
	assert.equal(pinUpdaterRuns, 0, "pin updater must not run on malformed snapshot output");
	assert.ok("warning" in malformedRes && typeof malformedRes.warning === "string");
	assert.match(malformedRes.warning, /Taskbar pins were not updated/);

	// 2 (MAJOR): PinA and PinB both match at snapshot; Explorer replaces PinB before update; updater writes only PinA
	// and fails mid-loop returning { updated: ["PinA.lnk"], error: "locked" }. Rollback restores PinA (including mode-only
	// changes on verified files) and leaves Explorer's replacement PinB untouched.
	const explorerPinB = Buffer.from("explorer-replaced-pin-b");
	if (process.platform !== "win32") await chmod(pinA, 0o640);
	const partialUpdatePs = async (script: string, values: Record<string, string> = {}) => {
		if (script.includes("--list --verbose")) return "";
		if (values.PANCODE_WIN_PIN_INSPECT_FOLDER) {
			return JSON.stringify([
				{ name: "PinA.lnk", target: manifest.target, args: manifest.menuArgs },
				{ name: "PinB.lnk", target: manifest.target, args: manifest.menuArgs },
			]);
		}
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		if (values.PANCODE_WIN_PIN_FOLDER) {
			// Explorer replaces PinB between snapshot and update, so updater writes only PinA (mode-only or byte mutation) then errors.
			await writeFile(pinB, explorerPinB);
			if (process.platform !== "win32") await chmod(pinA, 0o600);
			return JSON.stringify({ updated: ["PinA.lnk"], error: "COM locked" });
		}
		return "";
	};
	await assert.rejects(
		installWindowsLauncher(
			bgDir,
			{ ...launch, icon: icon2 },
			[programs, "", local, pinFolder],
			"win32",
			partialUpdatePs,
			env,
		),
		/Taskbar pin update failed: COM locked/,
	);
	assert.deepEqual(await readFile(pinA), pinABefore);
	if (process.platform !== "win32") {
		assert.equal((await stat(pinA)).mode & 0o777, 0o640, "mode-only change on updated pin must roll back");
		await chmod(pinA, 0o644);
	}
	assert.deepEqual(
		await readFile(pinB),
		explorerPinB,
		"matched pin not reported written by updater (replaced by Explorer) must not be overwritten by rollback",
	);

	// 3 (MAJOR): default writePantermConfig rewrites equal-byte files (normalizing widened mode 0o666 back to the
	// default mode under the process umask) for Linux/macOS callers, while skipUnchanged preserves mtime for Windows.
	if (process.platform !== "win32") {
		const cfgDir = join(root, "cfg-mode-test");
		const shell = pantermShell({ kind: "host", command: [process.execPath] });
		const [cfgFile] = writePantermConfig(cfgDir, shell);
		assert.ok(cfgFile);
		const defaultMode = (await stat(cfgFile)).mode & 0o777;
		assert.equal(defaultMode & 0o022, 0, "default config mode must not be group/world writable");
		await chmod(cfgFile, 0o666);
		assert.equal((await stat(cfgFile)).mode & 0o777, 0o666);
		writePantermConfig(cfgDir, shell);
		assert.equal(
			(await stat(cfgFile)).mode & 0o777,
			defaultMode,
			"default writePantermConfig must rewrite equal-byte files and restore default mode",
		);
		const oldStamp = new Date(Date.now() - 60_000);
		await utimes(cfgFile, oldStamp, oldStamp);
		const beforeMtime = (await stat(cfgFile)).mtimeMs;
		writePantermConfig(cfgDir, shell, { skipUnchanged: true });
		assert.equal((await stat(cfgFile)).mtimeMs, beforeMtime, "skipUnchanged must avoid rewriting unchanged files");
	}

	// 4 (MAJOR): Rollback error under a path containing an ASCII apostrophe (O'Brien) and internal terminal dir never leaks
	// O'Brien, panterm, or primary.message in user-facing err.message; raw details stay strictly in cause.
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const pantermDir = join(manifest.appDirectory, "panterm");
		const apostropheFailPs = async (script: string, values: Record<string, string> = {}) => {
			if (script.includes("--list --verbose"))
				return JSON.stringify({ distro: "Ubuntu-24.04", user: "dev", command: "/home/dev/.local/bin/pancode" });
			if (values.PANCODE_WIN_MENU_PATH) {
				await chmod(pantermDir, 0o500);
				throw new Error(`EACCES: open '${join(pantermDir, "config.toml")}'`);
			}
			return "";
		};
		try {
			await assert.rejects(
				installWindowsLauncher(bgDir, launch, [programs, "", local, pinFolder], "win32", apostropheFailPs, env),
				(err: unknown) => {
					assert.ok(err instanceof Error);
					assert.equal(
						err.message,
						"Windows launcher update failed (rollback also failed: could not restore terminal settings)",
					);
					assert.doesNotMatch(err.message, /O'Brien|panterm|config\.toml/i);
					assert.ok(err.cause instanceof AggregateError);
					assert.ok(
						err.cause.errors.some((entry) => entry instanceof Error && entry.message.includes("O'Brien")),
						"raw primary error stays in cause",
					);
					return true;
				},
			);
		} finally {
			await chmod(pantermDir, 0o700);
		}
	}
});
