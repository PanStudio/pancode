// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import {
	findPanterm,
	findWindowsPanterm,
	makeDirectory,
	pantermShell,
	writePantermConfig,
} from "../pancode/http-shims.js";
import { isWsl, runWindowsPowerShell } from "../process-policy.js";
import { type LaunchPaths, launcherId } from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";
import { resolveStableLauncher } from "./macos-app.js";
import { terminalCommand } from "./panterm.js";
import { windowsAppScript, windowsIdentitySource } from "./windows-app.js";

/**
 * Windows entry points for a background app on native Windows and under WSL.
 * Native Windows gets a Start Menu shortcut (Task Scheduler already starts the service at sign-in).
 * WSL gets a Start Menu shortcut that wakes WSL, starts the service and opens the managed app window,
 * plus a Startup shortcut that wakes WSL at sign-in. Ownership is recorded beside the background files
 * and only files whose recorded hash still matches are ever removed.
 */
const owner = "pancode-gui-windows";
const wslMenuName = "PanCode.lnk";
const nativeMenuName = "PanCode (Windows).lnk";
const startupName = "PanCode (background).lnk";
const manifestName = "windows.json";
/** WScript.Shell window style 7, minimized without focus, for a shortcut whose target is a hidden script host. */
const hiddenHostStyle = "7";

export type RunWindowsPowerShell = typeof runWindowsPowerShell;

const foldersScript =
	"$ErrorActionPreference='Stop'; [Environment]::GetFolderPath('Programs'); [Environment]::GetFolderPath('Startup'); [Environment]::GetFolderPath('LocalApplicationData'); Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'";
const readShortcutScript =
	"$ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; $a=$s.CreateShortcut($env:PANCODE_WIN_SHORTCUT_PATH); [Console]::Write((ConvertTo-Json -Compress @{ target=[string]$a.TargetPath; args=[string]$a.Arguments }))";
const menuShortcutLines = [
	"$ErrorActionPreference='Stop'",
	"$s=New-Object -ComObject WScript.Shell",
	"$a=$s.CreateShortcut($env:PANCODE_WIN_MENU_PATH)",
	"$a.TargetPath=$env:PANCODE_WIN_TARGET",
	"$a.Arguments=$env:PANCODE_WIN_MENU_ARGS",
	"$a.IconLocation=$env:PANCODE_WIN_ICON",
	"$a.Description='Build and explore with PanCode'",
	"$a.WindowStyle=[int]$env:PANCODE_WIN_MENU_STYLE",
	"$a.Save()",
];
const nativeShortcutScript = menuShortcutLines.join("; ");
/**
 * The native entry that opens PanTerm also carries the app id PanTerm's windows and notifications use. It is written
 * to a staged path and moved into place only after the app id is set, so a failure leaves no half-made shortcut.
 */
const nativePantermShortcutScript = [
	...menuShortcutLines,
	"Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE",
	"[PancodeIdentity]::SetShortcut($env:PANCODE_WIN_MENU_PATH,$env:PANCODE_WIN_APP_ID)",
].join("; ");
const shortcutScript = [
	...menuShortcutLines,
	"Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE",
	"[PancodeIdentity]::SetShortcut($env:PANCODE_WIN_MENU_PATH,$env:PANCODE_WIN_APP_ID)",
	"$b=$s.CreateShortcut($env:PANCODE_WIN_STARTUP_PATH)",
	"$b.TargetPath=$env:PANCODE_WIN_STARTUP_TARGET",
	"$b.Arguments=$env:PANCODE_WIN_STARTUP_ARGS",
	"$b.IconLocation=$env:PANCODE_WIN_ICON",
	"$b.Description='Starts the PanCode background app when you sign in'",
	"$b.WindowStyle=7",
	"$b.Save()",
	"if ($env:PANCODE_WIN_PIN_FOLDER -and (Test-Path -LiteralPath $env:PANCODE_WIN_PIN_FOLDER)) { Get-ChildItem -LiteralPath $env:PANCODE_WIN_PIN_FOLDER -Filter '*.lnk' | ForEach-Object { $c=$s.CreateShortcut($_.FullName); if ($c.TargetPath -eq $env:PANCODE_WIN_TARGET -and $c.Arguments -eq $env:PANCODE_WIN_MENU_ARGS) { $c.IconLocation=$env:PANCODE_WIN_ICON; $c.Save(); [PancodeIdentity]::SetShortcut($_.FullName,$env:PANCODE_WIN_APP_ID) } } }",
].join("; ");
/** A taskbar pin of the previous Start Menu entry is moved to the new one when the entry switches to or from PanTerm. */
const migratePinsScript = `${shortcutScript}; if ($env:PANCODE_WIN_PIN_FOLDER -and (Test-Path -LiteralPath $env:PANCODE_WIN_PIN_FOLDER)) { Get-ChildItem -LiteralPath $env:PANCODE_WIN_PIN_FOLDER -Filter '*.lnk' | ForEach-Object { $c=$s.CreateShortcut($_.FullName); if ($c.TargetPath -eq $env:PANCODE_WIN_PREVIOUS_TARGET -and $c.Arguments -eq $env:PANCODE_WIN_PREVIOUS_ARGS) { $c.TargetPath=$env:PANCODE_WIN_TARGET; $c.Arguments=$env:PANCODE_WIN_MENU_ARGS; $c.WindowStyle=[int]$env:PANCODE_WIN_MENU_STYLE; $c.IconLocation=$env:PANCODE_WIN_ICON; $c.Save(); [PancodeIdentity]::SetShortcut($_.FullName,$env:PANCODE_WIN_APP_ID) } } }`;

type Owned = { path: string; sha256: string };
export type WindowsFolders = readonly [string, string, string, string?];
type BaseManifest = {
	v: 1;
	owner: typeof owner;
	launch: string;
	files: Owned[];
	menuPath: string;
	target: string;
	menuArgs: string;
	appDirectory: string;
};
type NativeManifest = BaseManifest & { mode: "win32" };
type WslManifest = BaseManifest & {
	mode: "wsl";
	distro: string;
	pinFolder: string;
	appId: string;
	folders: WindowsFolders;
};
type Manifest = NativeManifest | WslManifest;
export type WindowsLauncherState = "unsupported" | "absent" | "installed" | "modified";

async function publish(path: string, value: string | Buffer) {
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, value, { flag: "wx", mode: 0o600 });
		await rename(temp, path);
	} finally {
		await rm(temp, { force: true });
	}
}

async function bytes(path: string) {
	try {
		return await readBoundedFile(
			path,
			1_048_576,
			() => true,
			() => new Error("A Windows launcher file is not a small regular file."),
		);
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}
/** `C:\Users\me\x` is `/mnt/c/Users/me/x` under WSL's default automount root. */
export function windowsToWsl(path: string) {
	const match = /^([A-Za-z]):\\(.*)$/.exec(path);
	if (!match) throw new Error("Windows returned a path outside a drive letter.");
	return `/mnt/${match[1]?.toLowerCase()}/${match[2]?.replace(/\\/g, "/")}`;
}
/** One argument in Windows command-line syntax, as the shortcut's Arguments field is parsed. */
export function windowsArgument(value: string) {
	if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
		throw new Error("Launcher paths cannot contain control characters.");
	if (/^[\w@%+=:,./~-]+$/.test(value)) return value;
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}
export function nativeWindowsLaunchArguments(launch: LaunchPaths, directory: string, launcher: string | null = null) {
	return [
		"--headless",
		...(launcher
			? [launcher, "gui"]
			: [launch.node, ...(launch.loader ? ["--import", launch.loader] : []), launch.entry]),
		"background",
		"open",
		"--directory",
		directory,
	]
		.map(windowsArgument)
		.join(" ");
}
export function wslLaunchArguments(
	distro: string,
	user: string,
	launch: LaunchPaths,
	directory: string,
	verb: "open" | "start",
	launcher: string | null = null,
) {
	if (!/^[\w.-]{1,64}$/.test(distro) || !/^[\w.-]{1,64}$/.test(user))
		throw new Error("Unsupported WSL distribution or user name.");
	return [
		"-d",
		distro,
		"-u",
		user,
		"--cd",
		"~",
		"--",
		...(launcher
			? [launcher, "gui"]
			: [launch.node, ...(launch.loader ? ["--import", launch.loader] : []), launch.entry]),
		"background",
		verb,
		"--directory",
		directory,
	]
		.map(windowsArgument)
		.join(" ");
}
/** A Windows host captures WSL's failure, including failure to start the distribution itself. */
export function visibleWslScript(args: string) {
	const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
	const script = [
		"$ErrorActionPreference='Stop'",
		"try { $p=New-Object System.Diagnostics.Process; $p.StartInfo.FileName=Join-Path $env:WINDIR 'System32\\wsl.exe'",
		`$p.StartInfo.Arguments=${literal(args)}`,
		"$p.StartInfo.UseShellExecute=$false; $p.StartInfo.CreateNoWindow=$true; $p.StartInfo.RedirectStandardOutput=$true; $p.StartInfo.RedirectStandardError=$true",
		"[void]$p.Start(); $out=$p.StandardOutput.ReadToEndAsync(); $err=$p.StandardError.ReadToEndAsync()",
		"if (-not $p.WaitForExit(60000)) { $p.Kill(); throw 'WSL did not finish launching PanCode within 60 seconds.' }",
		"$text=$out.Result + $err.Result; if ($p.ExitCode -ne 0) { throw ('WSL exited with code ' + $p.ExitCode + ': ' + $text) }",
		"} catch { Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show(('PanCode could not open.' + [Environment]::NewLine + $_.Exception.Message + [Environment]::NewLine + 'Open your WSL terminal and run: pancode doctor --fix'), 'PanCode launch failed', 'OK', 'Error'); exit 1 }",
	].join("; ");
	return `\uFEFF${script}\n`;
}

export function visibleWslArguments(scriptPath: string) {
	const args = `-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ${windowsArgument(scriptPath)}`;
	if (args.length >= 1024) throw new Error("Windows shortcut arguments exceed the shell's 1023-character limit.");
	return args;
}

/** A PNG wrapped as a Windows icon; the format has carried PNG frames since Vista. */
function icoFromPng(png: Buffer) {
	if (png.length < 24 || png.toString("latin1", 1, 4) !== "PNG") throw new Error("The app icon is not a PNG.");
	const width = png.readUInt32BE(16),
		height = png.readUInt32BE(20);
	if (width < 1 || width > 256 || height < 1 || height > 256)
		throw new Error("The app icon must be at most 256 pixels.");
	const header = Buffer.alloc(22);
	header.writeUInt16LE(1, 2);
	header.writeUInt16LE(1, 4);
	header.writeUInt8(width === 256 ? 0 : width, 6);
	header.writeUInt8(height === 256 ? 0 : height, 7);
	header.writeUInt16LE(1, 10);
	header.writeUInt16LE(32, 12);
	header.writeUInt32LE(png.length, 14);
	header.writeUInt32LE(22, 18);
	return Buffer.concat([header, png]);
}

function isOwnedList(value: unknown): value is Owned[] {
	return (
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(file) =>
				file !== null &&
				typeof file === "object" &&
				typeof (file as Owned).path === "string" &&
				typeof (file as Owned).sha256 === "string" &&
				/^[0-9a-f]{64}$/.test((file as Owned).sha256),
		)
	);
}

type ManifestRead = { kind: "absent" } | { kind: "valid"; manifest: Manifest } | { kind: "invalid"; file: string };

async function readManifestState(directory: string): Promise<ManifestRead> {
	const file = join(directory, manifestName);
	const text = await bytes(file);
	if (text === null) return { kind: "absent" };
	try {
		const value = JSON.parse(text.toString("utf8")) as Record<string, unknown>;
		if (
			value?.v === 1 &&
			value.owner === owner &&
			typeof value.launch === "string" &&
			typeof value.menuPath === "string" &&
			typeof value.target === "string" &&
			typeof value.menuArgs === "string" &&
			typeof value.appDirectory === "string" &&
			isOwnedList(value.files)
		) {
			if (value.mode === "win32") return { kind: "valid", manifest: value as unknown as NativeManifest };
			if (
				value.mode === "wsl" &&
				typeof value.distro === "string" &&
				typeof value.pinFolder === "string" &&
				typeof value.appId === "string" &&
				Array.isArray(value.folders) &&
				value.folders.length >= 3
			)
				return { kind: "valid", manifest: value as unknown as WslManifest };
		}
	} catch {
		/* A malformed record never grants ownership. */
	}
	return { kind: "invalid", file };
}

function invalidManifestError(file: string): Error {
	return new Error(
		`Windows launcher record at ${file} is invalid; no Windows files were changed. Run pancode gui background install to repair it.`,
	);
}

async function readManifest(directory: string): Promise<Manifest | null> {
	const state = await readManifestState(directory);
	if (state.kind === "absent") return null;
	if (state.kind === "valid") return state.manifest;
	throw invalidManifestError(state.file);
}

async function inspect(files: Owned[]) {
	let changed = false,
		missingAny = false;
	for (const file of files) {
		const current = await bytes(file.path);
		if (current === null) missingAny = true;
		else if (sha256Hex(current) !== file.sha256) changed = true;
	}
	return { changed, missing: missingAny };
}

export async function windowsLauncherStatus(
	directory: string,
	platform: NodeJS.Platform = process.platform,
): Promise<WindowsLauncherState> {
	const manifest = await readManifest(directory);
	if (manifest === null) return platform === "win32" || (platform === "linux" && isWsl()) ? "absent" : "unsupported";
	const { changed, missing: gone } = await inspect(manifest.files);
	return changed || gone ? "modified" : "installed";
}

function nativeWindowsFolders(folders: WindowsFolders | undefined, existing: Manifest | null, env: NodeJS.ProcessEnv) {
	const home = env.USERPROFILE || env.HOME || homedir();
	const programs =
		folders?.[0] ||
		(existing?.mode === "win32" ? dirname(existing.menuPath) : undefined) ||
		join(env.APPDATA || join(home, "AppData", "Roaming"), "Microsoft", "Windows", "Start Menu", "Programs");
	const local = folders?.[2] || env.LOCALAPPDATA || join(home, "AppData", "Local");
	return { programs, local };
}

type InstallManifest = { manifest: Manifest; repairing: false } | { manifest: null; repairing: boolean };

/** An invalid record is repaired in place by gui background install instead of trapping upgrades in a refusal loop. */
async function loadInstallManifest(directory: string): Promise<InstallManifest> {
	const state = await readManifestState(directory);
	if (state.kind === "invalid") return { manifest: null, repairing: true };
	if (state.kind === "absent") return { manifest: null, repairing: false };
	if ((await inspect(state.manifest.files)).changed)
		throw new Error("Windows launcher files were changed; they will not be replaced. Remove them or restore them first.");
	return { manifest: state.manifest, repairing: false };
}

async function writeWindowsIcon(iconDir: string, iconPath: string | undefined) {
	if (!iconPath) throw new Error("The app icon path is required for the Windows launcher.");
	const icoBytes = icoFromPng(await readFile(iconPath));
	// Content-hashed icon name busts Windows Start Menu and Explorer icon caches on icon updates.
	const iconName = `pancode-${sha256Hex(icoBytes).slice(0, 8)}.ico`;
	const icon = join(iconDir, iconName);
	const created = (await bytes(icon)) === null;
	await makeDirectory(iconDir);
	await publish(icon, icoBytes);
	return { icon, iconName, created };
}

async function recordOwnedFiles(paths: readonly string[], existing: Manifest | null): Promise<Owned[]> {
	const files: Owned[] = [];
	for (const path of paths) {
		const written = await bytes(path);
		if (written === null) throw new Error("Windows did not create the launcher shortcut.");
		files.push({ path, sha256: sha256Hex(written) });
	}
	for (const old of existing?.files ?? []) {
		if (!files.some((file) => file.path === old.path))
			await unlink(old.path).catch((error) => {
				if (!missing(error)) throw error;
			});
	}
	return files;
}

function nativeBackgroundOpenTail(directory: string): string {
	return ` ${["background", "open", "--directory", directory].map(windowsArgument).join(" ")}`;
}

function nativeWindowsHostTarget(env: NodeJS.ProcessEnv): string {
	return win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32", "conhost.exe");
}

function unverifiedShortcutError(path: string): Error {
	return new Error(`A shortcut at ${path} already exists and cannot be verified as PanCode's; it was left alone.`);
}

type RepairShortcutMatcher = (actual: { target: string; args: string }) => boolean;

function nativeAppDirectory(
	existing: Manifest | null,
	folders: WindowsFolders | undefined,
	local: string,
	directory: string,
) {
	return existing?.mode === "win32" && !folders?.[2]
		? existing.appDirectory
		: join(local, "pancode", "gui", sha256Hex(directory).slice(0, 16));
}

function nativePantermArguments(pantermDirectory: string) {
	return `--config-dir ${windowsArgument(pantermDirectory)}`;
}

/**
 * A Start Menu entry this installation wrote: the console host opening this background app, or the PanTerm found now
 * with this installation's own `--config-dir`. Install preflight and repair both use it.
 */
function nativeMenuMatcher(
	directory: string,
	pantermDirectory: string,
	panterm: string | null,
	env: NodeJS.ProcessEnv,
): RepairShortcutMatcher {
	const host = nativeWindowsHostTarget(env).toLowerCase();
	const tail = nativeBackgroundOpenTail(directory);
	const pantermTarget = panterm?.toLowerCase() ?? null;
	const pantermArgs = panterm === null ? null : nativePantermArguments(pantermDirectory);
	return (actual) => {
		const target = actual.target.toLowerCase();
		return (
			(target === host && actual.args.endsWith(tail)) ||
			(pantermTarget !== null && target === pantermTarget && actual.args === pantermArgs)
		);
	};
}

async function assertRepairableShortcut(
	localPath: string,
	windowsPath: string,
	matches: RepairShortcutMatcher,
	runPs: RunWindowsPowerShell,
): Promise<void> {
	if ((await bytes(localPath)) === null) return;
	let actual: { target: string; args: string } | null = null;
	try {
		const parsed = JSON.parse((await runPs(readShortcutScript, { PANCODE_WIN_SHORTCUT_PATH: windowsPath })).trim()) as {
			target?: unknown;
			args?: unknown;
		};
		if (typeof parsed.target === "string" && typeof parsed.args === "string")
			actual = { target: parsed.target, args: parsed.args };
	} catch {
		// Unreadable shortcut or non-JSON reply never proves PanCode ownership.
	}
	if (actual === null || !matches(actual)) throw unverifiedShortcutError(windowsPath);
}

/** Checked before native Windows background install mutates the service or task. */
export async function assertWindowsLauncherInstallable(
	directory: string,
	folders?: WindowsFolders,
	env: NodeJS.ProcessEnv = process.env,
	runPs: RunWindowsPowerShell = runWindowsPowerShell,
) {
	const { manifest: existing, repairing } = await loadInstallManifest(directory);
	const { programs, local } = nativeWindowsFolders(folders, existing, env);
	const menu = join(programs, nativeMenuName);
	if (existing) {
		if (!existing.files.some((file) => file.path === menu) && (await bytes(menu)) !== null)
			throw unverifiedShortcutError(menu);
		return;
	}
	if (repairing) {
		const pantermDirectory = join(nativeAppDirectory(existing, folders, local, directory), "panterm");
		await assertRepairableShortcut(menu, menu, nativeMenuMatcher(directory, pantermDirectory, findPanterm(), env), runPs);
		return;
	}
	if ((await bytes(menu)) !== null) throw unverifiedShortcutError(menu);
}

async function installNativeWindowsLauncher(
	directory: string,
	launch: LaunchPaths,
	folders: WindowsFolders | undefined,
	runPs: RunWindowsPowerShell,
	env: NodeJS.ProcessEnv,
) {
	const { manifest: existing, repairing } = await loadInstallManifest(directory);
	const { programs, local } = nativeWindowsFolders(folders, existing, env);
	const menu = join(programs, nativeMenuName);
	await makeDirectory(dirname(menu));
	const ownsMenu = existing?.files.some((file) => file.path === menu) ?? false;
	if (!ownsMenu && !repairing && (await bytes(menu)) !== null) throw unverifiedShortcutError(menu);
	const target = nativeWindowsHostTarget(env);
	const launcher = await resolveStableLauncher(launch.entry);
	const appDirectory = nativeAppDirectory(existing, folders, local, directory);
	// With PanTerm installed, the Start Menu entry opens PanTerm running PanCode's terminal app under the app id
	// PanTerm's windows and notifications carry; otherwise a headless console host opens the background app.
	const panterm = findPanterm();
	const terminal = panterm === null ? null : await terminalCommand(launch);
	const viaPanterm = panterm !== null && terminal !== null ? { panterm, terminal } : null;
	const pantermDirectory = join(appDirectory, "panterm");
	const menuTarget = viaPanterm?.panterm ?? target;
	const menuArgs =
		viaPanterm === null
			? nativeWindowsLaunchArguments(launch, directory, launcher)
			: nativePantermArguments(pantermDirectory);
	if (menuArgs.length >= 1024) throw new Error("Windows shortcut arguments exceed the shell's 1023-character limit.");
	if (repairing)
		await assertRepairableShortcut(menu, menu, nativeMenuMatcher(directory, pantermDirectory, panterm, env), runPs);
	const { icon, created } = await writeWindowsIcon(appDirectory, launch.icon);
	const ownsIcon = existing?.files.some((file) => file.path === icon) ?? false;
	const identitySource = join(appDirectory, "identity.cs");
	const pantermFiles =
		viaPanterm === null
			? []
			: [
					...writePantermConfig(pantermDirectory, pantermShell({ kind: "host", command: viaPanterm.terminal })),
					identitySource,
				];
	if (viaPanterm !== null) await publish(identitySource, windowsIdentitySource);
	// WScript.Shell names a shortcut by its .lnk extension, so the staged entry keeps it.
	const staged = viaPanterm === null ? menu : join(dirname(menu), `PanCode (Windows).${randomUUID()}.lnk`);
	try {
		await runPs(viaPanterm === null ? nativeShortcutScript : nativePantermShortcutScript, {
			PANCODE_WIN_MENU_PATH: staged,
			PANCODE_WIN_TARGET: menuTarget,
			PANCODE_WIN_MENU_STYLE: viaPanterm === null ? hiddenHostStyle : "1",
			PANCODE_WIN_MENU_ARGS: menuArgs,
			PANCODE_WIN_ICON: `${icon},0`,
			...(viaPanterm === null ? {} : { PANCODE_WIN_IDENTITY_SOURCE: identitySource, PANCODE_WIN_APP_ID: launcherId }),
		});
		if (staged !== menu) await rename(staged, menu);
	} catch (error) {
		if (staged !== menu)
			await rm(staged, { force: true }).catch(() => {
				/* Best-effort cleanup; keep the original shortcut error. */
			});
		for (const file of pantermFiles)
			if (!existing?.files.some((owned) => owned.path === file))
				await unlink(file).catch(() => {
					/* Best-effort cleanup; keep the original shortcut error. */
				});
		for (const folder of [join(pantermDirectory, "themes"), pantermDirectory])
			await rmdir(folder).catch(() => {
				/* Best-effort cleanup; a directory PanTerm keeps state in stays. */
			});
		if (created && !ownsIcon) {
			await unlink(icon).catch(() => {
				/* Best-effort cleanup; keep the original shortcut error. */
			});
			for (const folder of [appDirectory, dirname(appDirectory), dirname(dirname(appDirectory))]) {
				await rmdir(folder).catch(() => {
					/* Best-effort cleanup; non-empty and missing parent directories stay untouched. */
				});
			}
		}
		throw error;
	}
	const files = await recordOwnedFiles([menu, icon, ...pantermFiles], existing);
	const record: NativeManifest = {
		v: 1,
		owner,
		mode: "win32",
		launch: sha256Hex(`${menuTarget}\n${menuArgs}`),
		files,
		menuPath: menu,
		target: menuTarget,
		menuArgs,
		appDirectory,
	};
	await publish(join(directory, manifestName), `${JSON.stringify(record, null, 2)}\n`);
	return { status: "installed" as const, files: files.map((file) => file.path) };
}

export async function installWindowsLauncher(
	directory: string,
	launch: LaunchPaths,
	folders?: WindowsFolders,
	platform: NodeJS.Platform = process.platform,
	runPs: RunWindowsPowerShell = runWindowsPowerShell,
	env: NodeJS.ProcessEnv = process.env,
) {
	if (platform === "win32") return installNativeWindowsLauncher(directory, launch, folders, runPs, env);
	if (platform !== "linux" || !isWsl()) return { status: "unsupported" as const };
	const distro = env.WSL_DISTRO_NAME ?? "",
		user = userInfo().username;
	const launcher = await resolveStableLauncher(launch.entry);
	const rawMenuArgs = wslLaunchArguments(distro, user, launch, directory, "open", launcher),
		rawStartupArgs = wslLaunchArguments(distro, user, launch, directory, "start", launcher);
	const { manifest: existing, repairing } = await loadInstallManifest(directory);
	const [programs, startup, local, pinFolder] =
		folders ??
		(existing?.mode === "wsl" ? existing.folders : undefined) ??
		(await runPs(foldersScript)).trim().split("\n");
	if (!programs || !startup || !local) throw new Error("Windows did not report its shortcut folders.");
	const windowsDirectory = `${local}\\pancode\\gui\\${sha256Hex(`${distro}\n${user}\n${directory}`).slice(0, 16)}`;
	const relaunch = `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoP -W Hidden -EP Bypass -File "${windowsDirectory}\\open.ps1"`;
	if (relaunch.length >= 260)
		throw new Error(
			"The Windows app path is too long for the shell relaunch command; use a shorter Windows profile path.",
		);
	const target = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
	// With PanTerm on the Windows PATH, the Start Menu entry opens PanTerm running PanCode's terminal app in this
	// distribution, under the app id PanTerm's windows and notifications carry; the Startup entry still wakes WSL for
	// the background app.
	const panterm = findWindowsPanterm(env);
	const terminal = panterm === null ? null : await terminalCommand(launch);
	const viaPanterm = panterm !== null && terminal !== null ? { panterm, terminal } : null;
	const pantermDirectory = `${windowsDirectory}\\panterm`;
	const menuTarget = viaPanterm?.panterm ?? target;
	const menuArgs =
			viaPanterm === null
				? visibleWslArguments(`${windowsDirectory}\\open.ps1`)
				: `--config-dir ${windowsArgument(pantermDirectory)}`,
		startupArgs = visibleWslArguments(`${windowsDirectory}\\start.ps1`);
	const launchKey = sha256Hex(`${menuTarget}\n${menuArgs}\n${startupArgs}`);
	const menu = join(windowsToWsl(programs), wslMenuName),
		boot = join(windowsToWsl(startup), startupName);
	await makeDirectory(dirname(menu));
	await makeDirectory(dirname(boot));
	if (!existing && !repairing)
		for (const [localPath, displayPath] of [
			[menu, `${programs}\\${wslMenuName}`],
			[boot, `${startup}\\${startupName}`],
		] as const)
			if ((await bytes(localPath)) !== null) throw unverifiedShortcutError(displayPath);
	if (repairing) {
		const matchesShortcut =
			(shortcutTarget: string, args: string): RepairShortcutMatcher =>
			(actual) =>
				actual.target.toLowerCase() === shortcutTarget.toLowerCase() && actual.args === args;
		await assertRepairableShortcut(menu, `${programs}\\${wslMenuName}`, matchesShortcut(menuTarget, menuArgs), runPs);
		await assertRepairableShortcut(boot, `${startup}\\${startupName}`, matchesShortcut(target, startupArgs), runPs);
	}
	const { icon, iconName } = await writeWindowsIcon(windowsToWsl(windowsDirectory), launch.icon);
	const openScript = join(dirname(icon), "open.ps1"),
		startScript = join(dirname(icon), "start.ps1");
	await publish(openScript, visibleWslScript(rawMenuArgs));
	await publish(startScript, visibleWslScript(rawStartupArgs));
	const identitySource = join(dirname(icon), "identity.cs"),
		appScript = join(dirname(icon), "app.ps1"),
		identityFile = join(dirname(icon), "app-id");
	const appId = `dev.pancode.PanCode.${sha256Hex(`${distro}\n${user}\n${directory}`).slice(0, 16)}`;
	await publish(identitySource, windowsIdentitySource);
	await publish(appScript, `\uFEFF${windowsAppScript}`);
	await publish(identityFile, appId);
	const pantermFiles =
		viaPanterm === null
			? []
			: writePantermConfig(
					windowsToWsl(pantermDirectory),
					pantermShell({ kind: "wsl", distro, user, command: viaPanterm.terminal }),
				);
	// Switching the entry to or from PanTerm moves the user's taskbar pin of the previous entry along with it.
	const previous =
		existing?.mode === "wsl" &&
		(existing.target !== menuTarget || existing.menuArgs !== menuArgs) &&
		(viaPanterm !== null || existing.target.toLowerCase() !== target.toLowerCase())
			? { PANCODE_WIN_PREVIOUS_TARGET: existing.target, PANCODE_WIN_PREVIOUS_ARGS: existing.menuArgs }
			: null;
	await runPs(previous === null ? shortcutScript : migratePinsScript, {
		PANCODE_WIN_MENU_PATH: `${programs}\\${wslMenuName}`,
		PANCODE_WIN_STARTUP_PATH: `${startup}\\${startupName}`,
		PANCODE_WIN_TARGET: menuTarget,
		// PanTerm opens its own window where it last was (maximized the first time); a script host starts minimized.
		PANCODE_WIN_MENU_STYLE: viaPanterm === null ? hiddenHostStyle : "1",
		PANCODE_WIN_STARTUP_TARGET: target,
		PANCODE_WIN_IDENTITY_SOURCE: `${windowsDirectory}\\identity.cs`,
		PANCODE_WIN_APP_ID: viaPanterm === null ? appId : launcherId,
		PANCODE_WIN_PIN_FOLDER: pinFolder ?? "",
		PANCODE_WIN_MENU_ARGS: menuArgs,
		PANCODE_WIN_STARTUP_ARGS: startupArgs,
		PANCODE_WIN_ICON: `${windowsDirectory}\\${iconName},0`,
		...previous,
	});
	const files = await recordOwnedFiles(
		[menu, boot, icon, openScript, startScript, identitySource, appScript, identityFile, ...pantermFiles],
		existing,
	);
	const record: WslManifest = {
		v: 1,
		owner,
		mode: "wsl",
		distro,
		launch: launchKey,
		files,
		menuPath: menu,
		pinFolder: pinFolder ?? "",
		target: menuTarget,
		menuArgs,
		appDirectory: windowsDirectory,
		appId,
		folders: [programs, startup, local, pinFolder ?? ""],
	};
	await publish(join(directory, manifestName), `${JSON.stringify(record, null, 2)}\n`);
	return { status: "installed" as const, files: files.map((file) => file.path) };
}

/**
 * The managed profile hosts the installed PWA; the shortcut still starts and verifies its local server.
 * `live` says the app has a window that can hear it, so the open window on this address is focused, not replaced.
 * Says whether the window was focused or the link opened, or false when there is no managed app to open.
 */
export async function openManagedWindowsApp(
	url: string,
	directory: string,
	live = false,
	runPs: RunWindowsPowerShell = runWindowsPowerShell,
): Promise<false | "focused" | "opened"> {
	if (!isWsl()) return false;
	const manifest = await readManifest(directory);
	if (manifest?.mode !== "wsl") return false;
	if ((await inspect(manifest.files)).changed)
		throw new Error("Windows launcher files were changed; run pancode doctor --fix.");
	const iconFile = manifest.files.find((file) => basename(file.path).endsWith(".ico"));
	if (!iconFile) throw new Error("Windows launcher record is missing its icon file; run pancode doctor --fix.");
	const output = await runPs("$ErrorActionPreference='Stop'; & $env:PANCODE_WIN_APP_SCRIPT", {
		PANCODE_WIN_APP_SCRIPT: `${manifest.appDirectory}\\app.ps1`,
		PANCODE_WIN_URL: url,
		PANCODE_WIN_LIVE: live ? "1" : "0",
		PANCODE_WIN_ICON: `${manifest.appDirectory}\\${basename(iconFile.path)},0`,
	});
	// A launch that does not report `focused` counts as opened.
	return output.trim().endsWith("focused") ? "focused" : "opened";
}

/** Removes only what this installation recorded, and only while the recorded bytes are still there. */
export async function uninstallWindowsLauncher(directory: string, runPs: RunWindowsPowerShell = runWindowsPowerShell) {
	const manifest = await readManifest(directory);
	if (manifest === null) return "absent" as const;
	if ((await inspect(manifest.files)).changed)
		throw new Error("Windows launcher files were changed; they will not be removed.");
	if (manifest.mode === "wsl") {
		if (manifest.pinFolder) {
			await runPs(
				"$ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; if (Test-Path -LiteralPath $env:PANCODE_WIN_PIN_FOLDER) { Get-ChildItem -LiteralPath $env:PANCODE_WIN_PIN_FOLDER -Filter '*.lnk' | ForEach-Object { $c=$s.CreateShortcut($_.FullName); if ($c.TargetPath -eq $env:PANCODE_WIN_TARGET -and $c.Arguments -eq $env:PANCODE_WIN_MENU_ARGS) { Remove-Item -LiteralPath $_.FullName -Force } } }",
				{
					PANCODE_WIN_PIN_FOLDER: manifest.pinFolder,
					PANCODE_WIN_TARGET: manifest.target,
					PANCODE_WIN_MENU_ARGS: manifest.menuArgs,
				},
			);
		}
		const base = windowsToWsl(manifest.appDirectory);
		const identity = join(base, "app-id");
		if (
			!manifest.files.some((file) => file.path === identity) ||
			(await readFile(identity, "utf8")).trim() !== manifest.appId
		)
			throw new Error("Windows desktop profile ownership could not be verified.");
		// Close only browser processes using the profile this launcher created; personal profiles are untouched.
		await runPs(
			"$ErrorActionPreference='Stop'; Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE; Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and [PancodeIdentity]::UsesProfile($_.CommandLine,$env:PANCODE_WIN_PROFILE) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
			{
				PANCODE_WIN_PROFILE: `${manifest.appDirectory}\\browser`,
				PANCODE_WIN_IDENTITY_SOURCE: `${manifest.appDirectory}\\identity.cs`,
			},
		);
		await rm(join(base, "browser"), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
		await rm(join(base, "last-link"), { force: true });
		await rm(join(base, "last-window-mode"), { force: true });
	}
	for (const file of manifest.files)
		await unlink(file.path).catch((error: NodeJS.ErrnoException) => {
			if (!missing(error)) throw error;
		});
	await unlink(join(directory, manifestName));
	const base = manifest.mode === "wsl" ? windowsToWsl(manifest.appDirectory) : manifest.appDirectory;
	// PanTerm keeps its own window state beside PanCode's PanTerm files, so its directory stays when that state is there.
	for (const folder of [
		join(base, "panterm", "themes"),
		join(base, "panterm"),
		base,
		dirname(base),
		dirname(dirname(base)),
	]) {
		await rmdir(folder).catch((error: NodeJS.ErrnoException) => {
			if (!missing(error) && error.code !== "ENOTEMPTY") throw error;
		});
	}
	return "absent" as const;
}

/** Checked before an uninstall or handover changes anything, so a modified shortcut stops the operation. */
export async function assertWindowsLauncherRemovable(
	directory: string,
	options: { allowInvalid?: boolean } = {},
): Promise<string | null> {
	const state = await readManifestState(directory);
	if (state.kind === "absent") return null;
	if (state.kind === "invalid") {
		if (options.allowInvalid) return null;
		throw invalidManifestError(state.file);
	}
	const { changed } = await inspect(state.manifest.files);
	if (changed) throw new Error("Windows launcher files were changed; they will not be removed.");
	return (await bytes(state.manifest.menuPath)) !== null ? state.manifest.menuPath : null;
}
