// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	installWindowsLauncher,
	nativeWindowsLaunchArguments,
	uninstallWindowsLauncher,
	visibleWslArguments,
	visibleWslScript,
	windowsArgument,
	windowsLauncherStatus,
	windowsToWsl,
	wslLaunchArguments,
} from "../server/launcher/windows.js";
import { windowsAppScript } from "../server/launcher/windows-app.js";
import { findWindowsPanterm } from "../server/pancode/http-shims.js";
import { isWsl, runWindowsPowerShell } from "../server/process-policy.js";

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
	const [ownedIcon] = await readdir(f.appDirectory);
	assert.ok(ownedIcon);
	assert.match(ownedIcon, /^pancode-[0-9a-f]{8}\.ico$/);
	const ownedBytes = await readFile(join(f.appDirectory, ownedIcon));
	await assert.rejects(
		installWindowsLauncher(f.directory, { ...f.launch, icon: f.icon2 }, f.folders, "win32", f.throwingPs, f.env),
		/powershell exploded/,
	);
	assert.deepEqual(await readdir(f.appDirectory), [ownedIcon], "only the new icon is removed");
	assert.deepEqual(await readFile(join(f.appDirectory, ownedIcon)), ownedBytes);
	assert.equal(await readFile(join(f.directory, "windows.json"), "utf8"), record);
	assert.equal(await windowsLauncherStatus(f.directory, "win32"), "installed");
});

test("native Windows refresh failure with the same icon preserves the owned icon", async (t) => {
	const f = await nativeFailureFixture(t);
	await installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.writingPs, f.env);
	const [ownedIcon] = await readdir(f.appDirectory);
	assert.ok(ownedIcon);
	assert.match(ownedIcon, /^pancode-[0-9a-f]{8}\.ico$/);
	const ownedBytes = await readFile(join(f.appDirectory, ownedIcon));
	await assert.rejects(
		installWindowsLauncher(f.directory, f.launch, f.folders, "win32", f.throwingPs, f.env),
		/powershell exploded/,
	);
	assert.deepEqual(await readdir(f.appDirectory), [ownedIcon]);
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

	// Seed a 0.9.8 native shortcut ("PanCode (Windows).lnk") with an invalid manifest to exercise repair + migration.
	const legacyMenu = join(programs, "PanCode (Windows).lnk");
	const legacyTarget = "C:\\Windows\\System32\\conhost.exe";
	const legacyArgs = nativeWindowsLaunchArguments(launch, directory, stableLauncher);
	await writeFile(legacyMenu, "legacy-lnk");
	await writeFile(join(directory, "windows.json"), "corrupt-098-manifest");

	// PATH PanTerm is used as fallback when the contract binary is absent; WSL2 distro probe returns null -> native PanCode.
	const pathPanterm = join(pathBin, "panterm.exe");
	await writeFile(pathPanterm, "pe-path");
	const env = { SystemRoot: "C:\\Windows", PATH: pathBin, PATHEXT: ".EXE" };
	let wslProbeReply = "";
	const runPs = async (script: string, values: Record<string, string> = {}) => {
		if (values.PANCODE_WIN_SHORTCUT_PATH === legacyMenu)
			return JSON.stringify({ target: legacyTarget, args: legacyArgs });
		if (script.includes("--list --verbose")) return wslProbeReply;
		if (values.PANCODE_WIN_MENU_PATH) await writeFile(values.PANCODE_WIN_MENU_PATH, JSON.stringify(values));
		return "";
	};

	await installWindowsLauncher(directory, launch, folders, "win32", runPs, env);
	const menuPath = join(programs, "PanCode.lnk");
	assert.deepEqual(await readdir(programs), ["PanCode.lnk"], "0.9.8 PanCode (Windows).lnk is removed with no duplicate");
	const shortcut1 = JSON.parse(await readFile(menuPath, "utf8")) as Record<string, string>;
	assert.equal(shortcut1.PANCODE_WIN_TARGET, pathPanterm);
	assert.equal(shortcut1.PANCODE_WIN_APP_ID, "dev.pancode.PanCode");
	assert.equal(shortcut1.PANCODE_WIN_PIN_FOLDER, pinFolder);
	assert.equal(shortcut1.PANCODE_WIN_PREVIOUS_TARGET, legacyTarget);
	assert.equal(shortcut1.PANCODE_WIN_PREVIOUS_ARGS, legacyArgs);
	const manifest1 = JSON.parse(await readFile(join(directory, "windows.json"), "utf8")) as { appDirectory: string };
	const cfg1 = await readFile(join(manifest1.appDirectory, "panterm", "config.toml"), "utf8");
	assert.ok(cfg1.includes(stableLauncher.replaceAll("\\", "\\\\")), "native fallback runs native PanCode");

	// Place PanTerm at the install-location contract and report a WSL2 distro with PanCode installed.
	const contractPanterm = join(local, "PanCode", "PanTerm", "panterm.exe");
	await mkdir(join(local, "PanCode", "PanTerm"), { recursive: true });
	await writeFile(contractPanterm, "pe-contract");
	wslProbeReply = JSON.stringify({ distro: "Ubuntu-24.04", user: "dev", command: "/home/dev/.local/bin/pancode" });

	await installWindowsLauncher(directory, launch, folders, "win32", runPs, env);
	assert.deepEqual(await readdir(programs), ["PanCode.lnk"]);
	const shortcut2 = JSON.parse(await readFile(menuPath, "utf8")) as Record<string, string>;
	assert.equal(shortcut2.PANCODE_WIN_TARGET, contractPanterm, "contract PanTerm wins over PATH fallback");
	assert.equal(shortcut2.PANCODE_WIN_PREVIOUS_TARGET, pathPanterm, "pin migration tracks target change to contract");
	const cfg2 = await readFile(join(manifest1.appDirectory, "panterm", "config.toml"), "utf8");
	assert.match(cfg2, /program = "wsl\.exe"/);
	assert.ok(cfg2.includes('"-d", "Ubuntu-24.04", "-u", "dev"'));
	assert.ok(cfg2.includes('"/home/dev/.local/bin/pancode"'));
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
