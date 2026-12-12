// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, rmdir, unlink, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, win32 } from "node:path";
import {
	deriveWslMountRoot,
	makeDirectory,
	pantermConfigFiles,
	pantermShell,
	psSingleQuoted,
	readPantermVersion,
	readUserWindowSettings,
	resolvePancodeDirs,
	StateFileLockTimeoutError,
	withStateFileLock,
	writePantermConfig,
} from "../pancode/http-shims.js";
import { isWsl, runWindowsPowerShell } from "../process-policy.js";
import { type LaunchPaths, launcherId } from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";
import { resolveStableLauncher, START_MAXIMIZED_MARKER, syncStartMaximizedMarker } from "./macos-app.js";
import { terminalCommand } from "./panterm.js";
import {
	formatFolderActionLabel,
	linkedLauncherFolders,
	RECENT_LAUNCHER_LIMIT,
	recentProjectFolders,
} from "./recent-folders.js";
import { windowsAppScript, windowsIdentitySource } from "./windows-app.js";

/**
 * Windows entry points for a background app on native Windows and under WSL.
 * Native Windows gets a Start Menu shortcut (Task Scheduler already starts the service at sign-in).
 * WSL gets a Start Menu shortcut that wakes WSL, starts the service and opens the managed app window,
 * plus a Startup shortcut that wakes WSL at sign-in. Ownership is recorded beside the background files
 * and only files whose recorded hash still matches are ever removed.
 */
const owner = "pancode-gui-windows";
const menuName = "PanCode.lnk";
const startupName = "PanCode (background).lnk";
const manifestName = "windows.json";
const menuOwnerFileName = "menu-owner.json";
/** The Startup folder entry `interface.openAtLogin` adds; native and WSL launchers claim it as they claim PanCode.lnk. */
const loginShortcutName = "PanCode.lnk";
const loginOwnerFileName = "login-owner.json";
const jumpListFileName = "jump-list.json";
/** WScript.Shell window style 7, minimized without focus, for a shortcut whose target is a hidden script host. */
const hiddenHostStyle = "7";

export type RunWindowsPowerShell = typeof runWindowsPowerShell;

const utf8ConsolePrefix = "[Console]::OutputEncoding=(New-Object Text.UTF8Encoding($false))";
const foldersScript = `${utf8ConsolePrefix}; $ErrorActionPreference='Stop'; [Environment]::GetFolderPath('Programs'); [Environment]::GetFolderPath('Startup'); [Environment]::GetFolderPath('LocalApplicationData'); Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'`;
const readShortcutScript = `${utf8ConsolePrefix}; $ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; $a=$s.CreateShortcut($env:PANCODE_WIN_SHORTCUT_PATH); [Console]::Write((ConvertTo-Json -Compress @{ target=[string]$a.TargetPath; args=[string]$a.Arguments }))`;
const readPinTargetsScript = [
	utf8ConsolePrefix,
	"$ErrorActionPreference='Stop'",
	"$s=New-Object -ComObject WScript.Shell",
	"$items=@()",
	"if ($env:PANCODE_WIN_PIN_INSPECT_FOLDER -and (Test-Path -LiteralPath $env:PANCODE_WIN_PIN_INSPECT_FOLDER)) { Get-ChildItem -LiteralPath $env:PANCODE_WIN_PIN_INSPECT_FOLDER -Filter '*.lnk' | ForEach-Object { try { $c=$s.CreateShortcut($_.FullName); $items += [pscustomobject]@{ name=[string]$_.Name; target=[string]$c.TargetPath; args=[string]$c.Arguments } } catch {} } }",
	"[Console]::Write((ConvertTo-Json -Compress -InputObject @($items)))",
].join("; ");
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
/**
 * The native Start Menu entry carries PanCode's app id so Windows groups windows, notifications, and the Jump List
 * under one entry. It is written to a staged path and moved into place only after the app id is set, so a failure
 * leaves no half-made shortcut.
 */
const nativePantermShortcutScript = [
	...menuShortcutLines,
	"Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE",
	"[PancodeIdentity]::SetShortcut($env:PANCODE_WIN_MENU_PATH,$env:PANCODE_WIN_APP_ID)",
].join("; ");
/** Runs in a second PowerShell call only after the staged Start Menu shortcut has been moved into place. */
const pinUpdateScript = [
	utf8ConsolePrefix,
	"$ErrorActionPreference='Stop'",
	"$updated=@(); $err=''",
	"try { $s=New-Object -ComObject WScript.Shell; if ($env:PANCODE_WIN_APP_ID -and $env:PANCODE_WIN_IDENTITY_SOURCE) { Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE }; if ($env:PANCODE_WIN_PIN_FOLDER -and (Test-Path -LiteralPath $env:PANCODE_WIN_PIN_FOLDER)) { foreach ($item in @(Get-ChildItem -LiteralPath $env:PANCODE_WIN_PIN_FOLDER -Filter '*.lnk')) { $c=$s.CreateShortcut($item.FullName); $matchesCurrent=$c.TargetPath -eq $env:PANCODE_WIN_TARGET -and $c.Arguments -eq $env:PANCODE_WIN_MENU_ARGS; $matchesPrev=$env:PANCODE_WIN_PREVIOUS_TARGET -and $c.TargetPath -eq $env:PANCODE_WIN_PREVIOUS_TARGET -and $c.Arguments -eq $env:PANCODE_WIN_PREVIOUS_ARGS; if ($matchesCurrent -or $matchesPrev) { $c.TargetPath=$env:PANCODE_WIN_TARGET; $c.Arguments=$env:PANCODE_WIN_MENU_ARGS; $c.WindowStyle=[int]$env:PANCODE_WIN_MENU_STYLE; $c.IconLocation=$env:PANCODE_WIN_ICON; $updated += [string]$item.Name; $c.Save(); if ($env:PANCODE_WIN_APP_ID -and $env:PANCODE_WIN_IDENTITY_SOURCE) { [PancodeIdentity]::SetShortcut($item.FullName,$env:PANCODE_WIN_APP_ID) } } } } } catch { $err=$_.Exception.Message }",
	"[Console]::Write((ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ updated=@($updated); error=[string]$err })))",
].join("; ");
/** Writes the staged WSL Start Menu shortcut (with app id) and the Startup shortcut; pins rewrite after rename. */
const wslShortcutScript = [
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
].join("; ");
/** Registers the PanCode Jump List for `appId` from the hash-verified UTF-8 `jump-list.json` file. */
export const windowsJumpListScript = [
	"$ErrorActionPreference='Stop'",
	"Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE",
	"$spec=([IO.File]::ReadAllText($env:PANCODE_WIN_JUMP_LIST_PATH,[Text.Encoding]::UTF8) | ConvertFrom-Json)",
	"$tasks=@($spec.tasks)",
	"$recent=@($spec.recent)",
	"[PancodeIdentity]::SetJumpList([string]$spec.appId,[string[]]@($tasks | ForEach-Object { [string]$_.title }),[string[]]@($tasks | ForEach-Object { [string]$_.target }),[string[]]@($tasks | ForEach-Object { [string]$_.args }),[string[]]@($tasks | ForEach-Object { [string]$_.description }),[string[]]@($tasks | ForEach-Object { [string]$_.icon }),[string[]]@($recent | ForEach-Object { [string]$_.title }),[string[]]@($recent | ForEach-Object { [string]$_.target }),[string[]]@($recent | ForEach-Object { [string]$_.args }),[string[]]@($recent | ForEach-Object { [string]$_.description }),[string[]]@($recent | ForEach-Object { [string]$_.icon }))",
].join("; ");
/** Deletes the registered PanCode Jump List on uninstall (falls back to embedded source if `identity.cs` is missing). */
export const windowsDeleteJumpListScript = [
	"$ErrorActionPreference='Stop'",
	"if ($env:PANCODE_WIN_IDENTITY_SOURCE) { Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE } else { Add-Type -TypeDefinition $env:PANCODE_WIN_IDENTITY_CODE }",
	"[PancodeIdentity]::DeleteJumpList($env:PANCODE_WIN_APP_ID)",
].join("; ");

type Owned = { path: string; sha256: string };
export type WindowsFolders = readonly [string, string, string, string?];
type JumpListRecord = {
	appId: string;
	file: string;
	taskCount: number;
	recentCount: number;
};
type BaseManifest = {
	v: 1;
	owner: typeof owner;
	/** Decides freshness only: a missing or malformed key reads stale, never invalid, so file hashes still guard writes. */
	launch?: unknown;
	files: Owned[];
	menuPath: string;
	target: string;
	menuArgs: string;
	appDirectory: string;
	jumpList?: JumpListRecord;
};
type NativeManifest = BaseManifest & { mode: "win32"; pinFolder?: string };
type WslManifest = BaseManifest & {
	mode: "wsl";
	distro: string;
	pinFolder: string;
	appId: string;
	folders: WindowsFolders;
	appLocalDirectory?: string;
};
type PreferredLauncherTarget = {
	id: string;
	mode: "win32" | "wsl";
	launchSha256: string;
};
type MenuOwnerRecord = {
	v: 1;
	owner: typeof owner;
	id: string;
	mode: "win32" | "wsl";
	menuSha256: string;
	manifestPath?: string;
	preferred?: PreferredLauncherTarget;
};
type Manifest = NativeManifest | WslManifest;
export type WindowsLauncherState =
	| "unsupported"
	| "absent"
	| "installed"
	| "stale"
	| "missing"
	| "invalid"
	| "unreadable"
	| "modified";

function rollbackRoleForPath(filePath: string): string {
	const base = basename(filePath).toLowerCase();
	const normalized = filePath.replaceAll("\\", "/").toLowerCase();
	if (base === "config.toml") return "terminal settings";
	if (base.endsWith(".toml") && normalized.includes("/themes/")) return "terminal theme";
	if (base === menuName.toLowerCase()) return "Start Menu shortcut";
	if (base === startupName.toLowerCase()) return "Startup shortcut";
	if (base === menuOwnerFileName.toLowerCase()) return "launcher ownership record";
	if (base === jumpListFileName.toLowerCase()) return "Jump List record";
	if (base.endsWith(".ico")) return "launcher icon";
	if (base.endsWith(".ps1")) return "launcher script";
	if (base === "identity.cs" || base === "app-id") return "launcher identity file";
	if (base.endsWith(".lnk")) return "launcher shortcut";
	return "launcher file";
}

function rollbackFailure(
	action: "restore" | "remove" | "verify",
	role: string,
	rawPath: string,
	error: unknown,
): Error {
	const rawDetail = error instanceof Error ? error.message : String(error);
	return new Error(`could not ${action} ${role}`, {
		cause: new Error(`could not ${action} ${role} (${rawPath}): ${rawDetail}`, { cause: error }),
	});
}

async function cleanupEmptyDirs(dirs: readonly { path: string; label: string }[]): Promise<Error[]> {
	const failures: Error[] = [];
	for (const { path: folder, label } of dirs) {
		try {
			await rmdir(folder);
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | null)?.code;
			if (!missing(error) && code !== "ENOTEMPTY" && code !== "EEXIST") {
				failures.push(rollbackFailure("remove", label, folder, error));
			}
		}
	}
	return failures;
}

async function publish(path: string, value: string | Buffer, mode = 0o600, exactMode = false) {
	const temp = `${path}.${randomUUID()}.tmp`;
	let renamed = false;
	try {
		await writeFile(temp, value, { flag: "wx", mode });
		if (exactMode) await chmod(temp, mode);
		await rename(temp, path);
		renamed = true;
	} catch (error) {
		if (!renamed) {
			try {
				await rm(temp, { force: true });
			} catch (cleanupError) {
				throw combineRollbackError(
					error,
					[rollbackFailure("remove", "temporary file", temp, cleanupError)],
					`could not update ${rollbackRoleForPath(path)}`,
				);
			}
		}
		throw error;
	}
}

interface CapturedFile {
	bytes: Buffer;
	mode: number;
}

async function captureFile(path: string): Promise<CapturedFile | null> {
	const data = await bytes(path);
	if (data === null) return null;
	const info = await lstat(path);
	return { bytes: data, mode: info.mode & 0o777 };
}

interface RollbackEntry {
	prior: CapturedFile | null;
	/** True when an external step may have modified the file; restore checks whether disk bytes actually changed. */
	verifyChanged: boolean;
	label: string;
}

interface FileRollback {
	capture(path: string): Promise<CapturedFile | null>;
	recordMutation(path: string, prior: CapturedFile | null, label?: string): void;
	recordMaybeMutated(path: string, prior: CapturedFile | null, label?: string): void;
	publish(path: string, value: string | Buffer, mode?: number, label?: string): Promise<void>;
	restore(emptyDirs?: readonly { path: string; label: string }[]): Promise<Error[]>;
}

function createFileRollback(): FileRollback {
	const entries = new Map<string, RollbackEntry>();
	const capture = async (path: string) => {
		const existing = entries.get(path);
		if (existing !== undefined) return existing.prior;
		return captureFile(path);
	};
	const record = (path: string, prior: CapturedFile | null, verifyChanged: boolean, label?: string) => {
		const existing = entries.get(path);
		if (existing !== undefined) {
			if (!verifyChanged) existing.verifyChanged = false;
			if (label !== undefined) existing.label = label;
			return;
		}
		entries.set(path, { prior, verifyChanged, label: label ?? rollbackRoleForPath(path) });
	};
	return {
		capture,
		recordMutation(path, prior, label) {
			record(path, prior, false, label);
		},
		recordMaybeMutated(path, prior, label) {
			record(path, prior, true, label);
		},
		async publish(path, value, mode = 0o600, label) {
			const prior = await capture(path);
			const next = Buffer.isBuffer(value) ? value : Buffer.from(value);
			if (prior?.bytes.equals(next)) return;
			await publish(path, next, mode);
			record(path, prior, false, label);
		},
		async restore(emptyDirs = []) {
			const failures: Error[] = [];
			for (const [path, { prior, verifyChanged, label }] of [...entries.entries()].reverse()) {
				if (verifyChanged) {
					let current: CapturedFile | null;
					try {
						current = await captureFile(path);
					} catch (error) {
						failures.push(rollbackFailure("verify", label, path, error));
						continue;
					}
					if (prior === null && current === null) continue;
					if (prior !== null && current?.bytes.equals(prior.bytes) && current.mode === prior.mode) continue;
				}
				if (prior !== null) {
					try {
						await publish(path, prior.bytes, prior.mode, true);
					} catch (error) {
						failures.push(rollbackFailure("restore", label, path, error));
					}
				} else {
					try {
						await unlink(path);
					} catch (error) {
						if (!missing(error)) {
							failures.push(rollbackFailure("remove", label, path, error));
						}
					}
				}
			}
			failures.push(...(await cleanupEmptyDirs(emptyDirs)));
			return failures;
		},
	};
}

class RollbackAggregateError extends Error {
	readonly primary: unknown;
	readonly primaryRole: string;
	readonly rollbackErrors: readonly Error[];
	constructor(primary: unknown, rollbackErrors: readonly Error[], primaryRole = "Windows launcher update failed") {
		const detail = rollbackErrors.map((entry) => entry.message).join("; ");
		super(`${primaryRole} (rollback also failed: ${detail})`, {
			cause: new AggregateError([primary, ...rollbackErrors], "Install and rollback failed"),
		});
		this.primary = primary;
		this.primaryRole = primaryRole;
		this.rollbackErrors = rollbackErrors;
	}
}

function combineRollbackError(
	error: unknown,
	rollbackErrors: readonly Error[],
	primaryRole = "Windows launcher update failed",
): unknown {
	if (rollbackErrors.length === 0) return error;
	if (error instanceof RollbackAggregateError) {
		return new RollbackAggregateError(error.primary, [...error.rollbackErrors, ...rollbackErrors], error.primaryRole);
	}
	return new RollbackAggregateError(error, rollbackErrors, primaryRole);
}

async function writeTrackedPantermConfig(
	dir: string,
	shell: ReturnType<typeof pantermShell>,
	rollback: FileRollback,
): Promise<string[]> {
	// Windows PanTerm, even when this config is generated elsewhere (tests on Linux), gets the Windows key bindings.
	const planned = Object.entries(pantermConfigFiles(shell, { platform: "win32" }));
	const pending: Array<{ path: string; prior: CapturedFile | null; label: string }> = [];
	for (const [relative, content] of planned) {
		const path = join(dir, relative);
		const prior = await rollback.capture(path);
		const next = Buffer.from(content);
		if (prior === null || !prior.bytes.equals(next)) {
			pending.push({ path, prior, label: rollbackRoleForPath(path) });
		}
	}
	let completed = false;
	try {
		const written = writePantermConfig(dir, shell, { skipUnchanged: true, platform: "win32" });
		completed = true;
		return written;
	} finally {
		for (const { path, prior, label } of pending) {
			if (completed) rollback.recordMutation(path, prior, label);
			else rollback.recordMaybeMutated(path, prior, label);
		}
	}
}

function pinMatchesTarget(
	actual: { target: string; args: string },
	candidates: readonly { target: string; args: string }[],
): boolean {
	const actualTarget = actual.target.toLowerCase();
	const actualArgs = actual.args.toLowerCase();
	return candidates.some(
		(candidate) =>
			candidate.target.length > 0 &&
			actualTarget === candidate.target.toLowerCase() &&
			actualArgs === candidate.args.toLowerCase(),
	);
}

type PinSnapshotResult =
	| { ok: true; pins: Map<string, { path: string; prior: CapturedFile }> }
	| { ok: false; reason: string };

async function snapshotMatchingPins(
	pinFolderLocal: string,
	pinFolderDisplay: string,
	matchTargets: readonly { target: string; args: string }[],
	runPs: RunWindowsPowerShell,
): Promise<PinSnapshotResult> {
	let names: string[];
	try {
		names = await readdir(pinFolderLocal);
	} catch (error) {
		if (missing(error)) return { ok: true, pins: new Map() };
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	const localByLower = new Map<string, string>();
	for (const name of names) {
		if (name.toLowerCase().endsWith(".lnk")) localByLower.set(name.toLowerCase(), name);
	}
	if (localByLower.size === 0) return { ok: true, pins: new Map() };
	let parsed: unknown;
	try {
		const raw = (await runPs(readPinTargetsScript, { PANCODE_WIN_PIN_INSPECT_FOLDER: pinFolderDisplay })).trim();
		if (!raw) return { ok: false, reason: "empty pin inspection output" };
		parsed = JSON.parse(raw) as unknown;
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
	if (!Array.isArray(parsed)) return { ok: false, reason: "malformed pin inspection output" };
	const pins = new Map<string, { path: string; prior: CapturedFile }>();
	for (const entry of parsed) {
		if (entry === null || typeof entry !== "object") return { ok: false, reason: "malformed pin inspection entry" };
		const row = entry as { name?: unknown; target?: unknown; args?: unknown };
		if (typeof row.name !== "string" || typeof row.target !== "string" || typeof row.args !== "string") {
			return { ok: false, reason: "malformed pin inspection entry" };
		}
		const key = row.name.toLowerCase();
		const localName = localByLower.get(key);
		if (localName === undefined || pins.has(key)) continue;
		if (!pinMatchesTarget({ target: row.target, args: row.args }, matchTargets)) continue;
		const full = join(pinFolderLocal, localName);
		try {
			const prior = await captureFile(full);
			if (prior !== null) pins.set(key, { path: full, prior });
		} catch (error) {
			return { ok: false, reason: error instanceof Error ? error.message : String(error) };
		}
	}
	return { ok: true, pins };
}

class PinUpdateScriptError extends Error {}

async function runTrackedPinUpdate(
	pinFolderLocal: string,
	pinFolderDisplay: string,
	matchTargets: readonly { target: string; args: string }[],
	values: Record<string, string>,
	runPs: RunWindowsPowerShell,
	rollback: FileRollback,
): Promise<string | undefined> {
	const snapshot = await snapshotMatchingPins(pinFolderLocal, pinFolderDisplay, matchTargets, runPs);
	if (!snapshot.ok) {
		return "Taskbar pins were not updated because the pin folder could not be inspected.";
	}
	try {
		const raw = (await runPs(pinUpdateScript, values)).trim();
		let updatedNames: string[] = [];
		let scriptError = "";
		if (raw.length > 0) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(raw) as unknown;
			} catch (parseErr) {
				for (const { path, prior } of snapshot.pins.values()) rollback.recordMaybeMutated(path, prior, "taskbar pin");
				throw new PinUpdateScriptError("Taskbar pin updater returned unreadable output.", { cause: parseErr });
			}
			if (parsed !== null && typeof parsed === "object") {
				const row = parsed as { updated?: unknown; error?: unknown };
				if (Array.isArray(row.updated)) {
					updatedNames = row.updated.filter((item): item is string => typeof item === "string");
				} else if (typeof row.updated === "string" && row.updated.length > 0) {
					updatedNames = [row.updated];
				}
				if (typeof row.error === "string") scriptError = row.error.trim();
			}
		}
		// Journal only pins the updater reported it actually wrote so pins replaced by Explorer stay untouched.
		for (const name of updatedNames) {
			const snapped = snapshot.pins.get(name.toLowerCase());
			if (snapped !== undefined) rollback.recordMaybeMutated(snapped.path, snapped.prior, "taskbar pin");
		}
		if (scriptError.length > 0) {
			throw new PinUpdateScriptError(`Taskbar pin update failed: ${scriptError}`);
		}
		return undefined;
	} catch (error) {
		if (!(error instanceof PinUpdateScriptError)) {
			// Process-level failure before pinUpdateScript could emit its updated list: fall back to matched snapshots only.
			for (const { path, prior } of snapshot.pins.values()) rollback.recordMaybeMutated(path, prior, "taskbar pin");
		}
		throw error;
	}
}

class UnreadableLauncherFileError extends Error {}
class UnreadableMenuOwnerError extends UnreadableLauncherFileError {}

function isUnreadableLauncherError(error: unknown): boolean {
	if (error instanceof UnreadableLauncherFileError) return true;
	const code = (error as NodeJS.ErrnoException | null)?.code;
	return code === "EACCES" || code === "EPERM";
}

async function bytes(path: string) {
	try {
		return await readBoundedFile(
			path,
			1_048_576,
			() => true,
			() => new UnreadableLauncherFileError("A Windows launcher file is not a small regular file."),
		);
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}
/** `C:\Users\me\x` is `/mnt/c/Users/me/x` under WSL's default automount root. */
export function windowsToWsl(path: string, mountRoot = "/mnt") {
	const match = /^([A-Za-z]):\\(.*)$/.exec(path);
	if (!match) throw new Error("Windows returned a path outside a drive letter.");
	const root = mountRoot.replace(/\/+$/u, "");
	return `${root}/${match[1]?.toLowerCase()}/${match[2]?.replace(/\\/g, "/")}`;
}
/** One argument in Windows command-line syntax, as the shortcut's Arguments field is parsed. */
export function windowsArgument(value: string) {
	if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
		throw new Error("Launcher paths cannot contain control characters.");
	if (/^[\w@%+=:,./~-]+$/.test(value)) return value;
	return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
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
	const script = [
		"$ErrorActionPreference='Stop'",
		`try { $wslArgs=${psSingleQuoted(args)}; if ($NewWindow) { $wslArgs += ' --new-window' }; $p=New-Object System.Diagnostics.Process; $p.StartInfo.FileName=Join-Path $env:WINDIR 'System32\\wsl.exe'`,
		"$p.StartInfo.Arguments=$wslArgs",
		"$p.StartInfo.UseShellExecute=$false; $p.StartInfo.CreateNoWindow=$true; $p.StartInfo.RedirectStandardOutput=$true; $p.StartInfo.RedirectStandardError=$true",
		"[void]$p.Start(); $out=$p.StandardOutput.ReadToEndAsync(); $err=$p.StandardError.ReadToEndAsync()",
		"if (-not $p.WaitForExit(60000)) { $p.Kill(); throw 'WSL did not finish launching PanCode within 60 seconds.' }",
		"$text=$out.Result + $err.Result; if ($p.ExitCode -ne 0) { throw ('WSL exited with code ' + $p.ExitCode + ': ' + $text) }",
		"} catch { Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show(('PanCode could not open.' + [Environment]::NewLine + $_.Exception.Message + [Environment]::NewLine + 'Open your WSL terminal and run: pancode doctor --fix'), 'PanCode launch failed', 'OK', 'Error'); exit 1 }",
	].join("; ");
	return `\uFEFFparam([switch]$NewWindow)\n${script}\n`;
}

export function visibleWslArguments(scriptPath: string, scriptArgs: readonly string[] = []) {
	const suffix = scriptArgs.length > 0 ? ` ${scriptArgs.map(windowsArgument).join(" ")}` : "";
	const args = `-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ${windowsArgument(scriptPath)}${suffix}`;
	if (args.length >= 1024) throw new Error("Windows shortcut arguments exceed the shell's 1023-character limit.");
	return args;
}

/**
 * Launches a PowerShell launcher script under `conhost.exe --headless` so Start Menu and Jump List activations
 * allocate no visible console window or Windows Terminal flash on Windows 10/11 (I-10).
 */
export function headlessPowerShellArguments(
	scriptPath: string,
	env: NodeJS.ProcessEnv = {},
	scriptArgs: readonly string[] = [],
	options: { sta?: boolean } = {},
) {
	const args = [
		"--headless",
		nativeWindowsPowerShellTarget(env),
		"-NoProfile",
		"-NonInteractive",
		...(options.sta ? ["-STA"] : []),
		"-ExecutionPolicy",
		"Bypass",
		"-File",
		scriptPath,
		...scriptArgs,
	]
		.map(windowsArgument)
		.join(" ");
	if (args.length >= 1024) throw new Error("Windows shortcut arguments exceed the shell's 1023-character limit.");
	return args;
}

export interface WindowsJumpListItem {
	title: string;
	target: string;
	args: string;
	description: string;
	icon: string;
}

export interface WindowsJumpListSpec {
	v: 1;
	owner: typeof owner;
	appId: string;
	tasks: WindowsJumpListItem[];
	recent: WindowsJumpListItem[];
}

/**
 * Builds the PanCode Jump List payload registered for `appId` (Start Menu entry and pinned taskbar icon):
 * "New PanCode window", "Open a folder…", plus up to five recent project folders and up to five linked folders
 * (`interface.linkedFolders`) not already among them.
 */
export function windowsJumpListSpec(options: {
	appId: string;
	target: string;
	iconWin: string;
	launchScriptWin: string;
	recentFolders?: readonly string[];
	linkedFolders?: readonly string[];
	env?: NodeJS.ProcessEnv;
}): WindowsJumpListSpec {
	const env = options.env ?? {};
	const tasks: WindowsJumpListItem[] = [
		{
			title: "New PanCode window",
			target: options.target,
			args: headlessPowerShellArguments(options.launchScriptWin, env, ["-NewWindow"]),
			description: "Open a new PanCode window",
			icon: options.iconWin,
		},
		{
			title: "Open a folder\u2026",
			target: options.target,
			args: headlessPowerShellArguments(options.launchScriptWin, env, ["-PickFolder"], { sta: true }),
			description: "Choose a folder to open in PanCode",
			icon: options.iconWin,
		},
	];
	const validRecent: Array<{ folder: string; args: string }> = [];
	for (const folders of [options.recentFolders ?? [], options.linkedFolders ?? []]) {
		const limit = validRecent.length + RECENT_LAUNCHER_LIMIT;
		for (const folder of folders) {
			if (validRecent.length >= limit) break;
			if (!folder || validRecent.some((entry) => entry.folder === folder)) continue;
			try {
				const args = headlessPowerShellArguments(options.launchScriptWin, env, ["-Directory", folder]);
				validRecent.push({ folder, args });
			} catch {
				/* Skip folders with control characters or paths that exceed the 1023-char Windows shortcut limit. */
			}
		}
	}
	const folderList = validRecent.map((entry) => entry.folder);
	const recent: WindowsJumpListItem[] = validRecent.map(({ folder, args }) => ({
		title: formatFolderActionLabel(folder, folderList),
		target: options.target,
		args,
		description: folder,
		icon: options.iconWin,
	}));
	return { v: 1, owner, appId: options.appId, tasks, recent };
}

export type WindowsEmbeddedLaunchSpec = {
	mode: "win32" | "wsl";
	pantermDir: string;
	localAppData: string;
	dataToolsDir?: string;
	systemRoot?: string;
	fallbackCommand: readonly string[];
	/** Set when the launched PanCode runs inside a WSL2 distribution so `-Directory` / `-PickFolder` pass `--cd`. */
	wslShell?: { distro: string; user: string; command: readonly string[] };
};

/**
 * Stable Windows PowerShell 5.1 launcher script that `PanCode.lnk` and Jump List items invoke so a PanTerm prune or
 * removal never breaks the Start Menu entry, pinned taskbar shortcuts, or right-click actions (I-7 / I-6 e). Accepts
 * optional `-NewWindow`, `-PickFolder`, and `-Directory <path>` parameters, resolves `panterm.exe` at launch time in
 * contract precedence, and falls back to `conhost.exe` running PanCode. `-NewWindow` passes this process's directory
 * as `--working-dir`, which makes a running PanTerm open a new window instead of showing its existing ones
 * (0009-tray.patch).
 */
export function windowsEmbeddedLaunchScript(spec: WindowsEmbeddedLaunchSpec): string {
	const literal = (value: string) => {
		if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
			throw new Error("Launcher paths cannot contain control characters.");
		return psSingleQuoted(value);
	};
	if (spec.fallbackCommand.length === 0) throw new Error("The PanCode launcher needs a fallback command.");
	const sysRoot = spec.systemRoot ?? "C:\\Windows";
	const firstFallback = spec.fallbackCommand[0] ?? "";
	const fallbackArgv = /\.(?:cmd|bat)$/iu.test(firstFallback)
		? [win32.join(sysRoot, "System32", "cmd.exe"), "/c", ...spec.fallbackCommand]
		: [...spec.fallbackCommand];
	const ptArgs = nativePantermArguments(spec.pantermDir);
	const fallbackArgs = fallbackArgv.map(windowsArgument).join(" ");
	const pantermVersion = readPantermVersion();
	const resolveLines = [
		"$pt=Find-InRoot $env:PANCODE_PROGRAMS_DIR",
		...(spec.mode === "win32"
			? [
					"if(-not $pt -and $env:PANCODE_DATA_DIR){$pt=Find-InRoot (Join-Path $env:PANCODE_DATA_DIR 'tools')}",
					...(spec.dataToolsDir ? [`if(-not $pt){$pt=Find-InRoot ${literal(spec.dataToolsDir)}}`] : []),
				]
			: []),
		"if(-not $pt){$pt=Find-AtContract $env:LOCALAPPDATA}",
		`if(-not $pt){$pt=Find-AtContract ${literal(spec.localAppData)}}`,
	];
	const wslExeWin = win32.join(sysRoot, "System32", "wsl.exe");
	const dirLines = spec.wslShell
		? [
				"$runPtArgs=$ptArgs",
				"$runFallbackArgs=$fallbackArgs",
				"$workDir=$null",
				"if($targetDir){",
				`  $wslDistro=${literal(spec.wslShell.distro)}`,
				`  $wslUser=${literal(spec.wslShell.user)}`,
				`  $wslCmd=@(${spec.wslShell.command.map(literal).join(",")})`,
				"  $wslDir=$targetDir",
				"  if($wslDir -match '^\\\\\\\\(?:wsl\\.localhost|wsl\\$)\\\\([^\\\\]+)(?:\\\\(.*))?$'){ if($Matches[1] -ieq $wslDistro){ $sub=if($Matches[2]){$Matches[2].Replace('\\','/')}else{''}; $wslDir='/' + $sub.TrimStart('/') } }",
				"  $wslArgv=$null",
				"  if($wslDir.StartsWith('/')){",
				`    $wslArgv=@(${literal(wslExeWin)},'-d',$wslDistro,'-u',$wslUser,'--cd','~','--exec','/bin/sh','-c','cd "$1" 2>/dev/null || { msg="Folder no longer exists: $1 -- opening PanCode in your home folder."; printf "%s\\n" "$msg" >&2; export PANCODE_LAUNCHER_NOTICE="$msg"; cd "$HOME"; }; shift; exec "$@"','_',$wslDir) + $wslCmd`,
				"  } elseif(Test-Path -LiteralPath $wslDir -PathType Container){",
				`    $wslArgv=@(${literal(wslExeWin)},'-d',$wslDistro,'-u',$wslUser,'--cd',$wslDir,'--exec') + $wslCmd`,
				"  } else {",
				"    $notice='Folder no longer exists: ' + $targetDir + ' -- opening PanCode in your home folder.'",
				"    [Console]::Error.WriteLine($notice)",
				"    $env:PANCODE_LAUNCHER_NOTICE=$notice",
				"    Add-WslEnv 'PANCODE_LAUNCHER_NOTICE/u'",
				"  }",
				"  if($null -ne $wslArgv){",
				"    # PanTerm receives argv and quotes it for ConPTY itself.",
				"    $runFallbackArgs=(($wslArgv | ForEach-Object { Quote-WinArg $_ }) -join ' ')",
				"    $runPtArgs=$ptArgs + ' -e ' + $runFallbackArgs",
				"  }",
				"}",
			]
		: [
				"$runPtArgs=$ptArgs",
				"$runFallbackArgs=$fallbackArgs",
				"$workDir=[Environment]::GetFolderPath('UserProfile')",
				"if($targetDir){ if(Test-Path -LiteralPath $targetDir -PathType Container){ $workDir=$targetDir; $runPtArgs=$ptArgs + ' --working-dir ' + (Quote-WinArg $targetDir) } else { $notice='Folder no longer exists: ' + $targetDir + ' -- opening PanCode in your default folder.'; [Console]::Error.WriteLine($notice); $env:PANCODE_LAUNCHER_NOTICE=$notice } }",
			];
	const ownLabel = launcherModeLabel(spec.mode);
	const routeLines = [
		"if(-not $Routed){",
		"  Remove-Item Env:PANCODE_LAUNCHER_NOTICE -ErrorAction Ignore",
		"  if($PSScriptRoot){",
		"    $guiRoot=Split-Path -Parent $PSScriptRoot",
		"    $selfId=Split-Path -Leaf $PSScriptRoot",
		`    $ownerFile=Join-Path $guiRoot ${literal(menuOwnerFileName)}`,
		"    if((Test-SafeDir $guiRoot) -and (Test-SafeFile $ownerFile)){",
		"      $pref=$null",
		"      try {",
		"        $j=([IO.File]::ReadAllText($ownerFile,[Text.Encoding]::UTF8) | ConvertFrom-Json)",
		`        if($j.v -eq 1 -and $j.owner -ceq ${literal(owner)} -and $null -ne $j.preferred){`,
		"          $p=$j.preferred",
		"          if(($p.id -is [string]) -and ($p.id -cmatch '^[a-f0-9]{16}$') -and ($p.mode -ceq 'win32' -or $p.mode -ceq 'wsl') -and ($p.launchSha256 -is [string]) -and ($p.launchSha256 -cmatch '^[0-9a-f]{64}$')){ $pref=$p }",
		"        }",
		"      } catch {}",
		"      if($null -ne $pref -and $pref.id -cne $selfId){",
		"        $sibDir=Join-Path $guiRoot $pref.id",
		"        $sibLaunch=Join-Path $sibDir 'launch.ps1'",
		"        $ok=$false",
		"        if((Test-SafeDir $sibDir) -and (Test-SafeFile $sibLaunch)){",
		"          $sha=[System.Security.Cryptography.SHA256]::Create()",
		"          try {",
		"            $hex=([BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($sibLaunch))).Replace('-','').ToLowerInvariant())",
		"            $ok=($hex -ceq $pref.launchSha256)",
		"          } catch { $ok=$false } finally { $sha.Dispose() }",
		"        }",
		"        if($ok){",
		"          $fwd=@{ Routed=$true }",
		"          if($NewWindow){ $fwd.NewWindow=$true }",
		"          if($PickFolder){ $fwd.PickFolder=$true }",
		"          if($Minimized){ $fwd.Minimized=$true }",
		"          if($Directory){ $fwd.Directory=$Directory }",
		"          & $sibLaunch @fwd",
		"          exit $LASTEXITCODE",
		"        } else {",
		"          $miss=if($pref.mode -ceq 'wsl'){'PanCode in WSL'}else{'PanCode on Windows'}",
		`          $notice='Your chosen ' + $miss + ' launcher is unavailable; opening ' + ${literal(ownLabel)} + ' instead.'`,
		"          [Console]::Error.WriteLine($notice)",
		"          $env:PANCODE_LAUNCHER_NOTICE=$notice",
		...(spec.wslShell ? ["          Add-WslEnv 'PANCODE_LAUNCHER_NOTICE/u'"] : []),
		"        }",
		"      }",
		"    }",
		"  }",
		"}",
	];
	const script = [
		"param([switch]$NewWindow,[switch]$PickFolder,[switch]$Minimized,[string]$Directory='',[switch]$Routed)",
		"$ErrorActionPreference='Stop'",
		"function Test-SafeDir([string]$d){ if(-not $d -or -not (Test-Path -LiteralPath $d -PathType Container)){return $false}; $it=Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue; return ($null -ne $it -and (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0)) }",
		"function Test-SafeFile([string]$f){ if(-not $f -or -not (Test-Path -LiteralPath $f -PathType Leaf)){return $false}; $it=Get-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue; return ($null -ne $it -and (($it.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) -and $it.Length -gt 0 -and $it.Length -le 1048576) }",
		"function Test-Exe([string]$p){ if(-not $p -or -not (Test-Path -LiteralPath $p -PathType Leaf)){return $false}; $it=Get-Item -LiteralPath $p -ErrorAction SilentlyContinue; return ($null -ne $it -and $it.Length -gt 0) }",
		...(spec.wslShell
			? [
					"function Add-WslEnv([string]$e){ if(-not $env:WSLENV){$env:WSLENV=$e} elseif(-not (($env:WSLENV -split ':') -contains $e)){$env:WSLENV=$env:WSLENV.TrimEnd(':') + ':' + $e} }",
				]
			: []),
		"function Quote-WinArg([string]$v){ if($v -eq ''){return '\"\"'}; if($v -match '^[\\w@%+=:,./~-]+$'){return $v}; $e=[regex]::Replace($v,'(\\\\*)\\\"','$1$1\\\"'); $e=[regex]::Replace($e,'(\\\\+)$','$1$1'); return '\"' + $e + '\"' }",
		`function Find-InRoot([string]$r){ if(-not $r -or -not [IO.Path]::IsPathRooted($r)){return $null}; $c=Join-Path $r ${literal(`panterm\\${pantermVersion}\\panterm.exe`)}; if(Test-Exe $c){return $c}; return $null }`,
		`function Find-AtContract([string]$l){ if(-not $l -or -not [IO.Path]::IsPathRooted($l)){return $null}; $d=Join-Path $l 'PanCode\\PanTerm'; $c=Join-Path $d 'panterm.exe'; $r=Join-Path $d 'pancode-install.json'; if(-not (Test-Exe $c) -or -not (Test-Path -LiteralPath $r -PathType Leaf)){return $null}; if(((Get-Item -LiteralPath $r -Force -ErrorAction SilentlyContinue).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0){return $null}; try { $j=Get-Content -LiteralPath $r -Raw -Encoding UTF8 | ConvertFrom-Json; if($j.owner -eq 'pancode' -and $j.id -eq 'panterm' -and $j.version -eq ${literal(pantermVersion)}){return $c} } catch {}; return $null }`,
		"try {",
		...routeLines,
		"$targetDir=$Directory",
		"if($PickFolder){ Add-Type -AssemblyName System.Windows.Forms; $owner=New-Object System.Windows.Forms.Form; $owner.TopMost=$true; $owner.ShowInTaskbar=$false; $dialog=New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description='Open a folder in PanCode'; $dialog.ShowNewFolderButton=$true; $res=$dialog.ShowDialog($owner); $owner.Dispose(); if($res -ne [System.Windows.Forms.DialogResult]::OK -or -not $dialog.SelectedPath){ exit 0 }; $targetDir=$dialog.SelectedPath }",
		`$cfgDir=${literal(spec.pantermDir)}`,
		`$ptArgs=${literal(ptArgs)}`,
		`$fallbackArgs=${literal(fallbackArgs)}`,
		...dirLines,
		...resolveLines,
		"$launched=$false; $winStyle=if($Minimized){[System.Diagnostics.ProcessWindowStyle]::Minimized}else{[System.Diagnostics.ProcessWindowStyle]::Normal}",
		"if($pt -and (Test-Path -LiteralPath (Join-Path $cfgDir 'config.toml') -PathType Leaf)){ " +
			`$sm=Join-Path $cfgDir '${START_MAXIMIZED_MARKER}'; $st=Join-Path $cfgDir 'window-state.toml'; if((Test-Path -LiteralPath $sm -PathType Leaf) -and (Test-Path -LiteralPath $st -PathType Leaf) -and (((Get-Item -LiteralPath $st -Force -ErrorAction SilentlyContinue).Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0)){ try { $t=[IO.File]::ReadAllText($st); $n=[regex]::Replace($t,'(?m)^maximized\\s*=\\s*false(?=\\r?$)','maximized = true'); if($n -ne $t){ [IO.File]::WriteAllText($st,$n) } } catch {} }; ` +
			"if($runPtArgs -eq $ptArgs){ $env:PANCODE_LAUNCHER_WINDOW='1'; if($NewWindow){ $runPtArgs+=' --working-dir ' + (Quote-WinArg ([Environment]::CurrentDirectory)) } } else { Remove-Item Env:PANCODE_LAUNCHER_WINDOW -ErrorAction Ignore }; try { $psi=New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName=$pt; $psi.Arguments=$runPtArgs; if($workDir){$psi.WorkingDirectory=$workDir}; $psi.UseShellExecute=$true; $psi.WindowStyle=$winStyle; $proc=[System.Diagnostics.Process]::Start($psi); if($null -ne $proc){ if($Minimized){ try { $idCs=Join-Path $PSScriptRoot 'identity.cs'; if(Test-Path -LiteralPath $idCs -PathType Leaf){ Add-Type -Path $idCs; for($i=0;$i -lt 25 -and -not $proc.HasExited;$i++){ $proc.Refresh(); if($proc.MainWindowHandle -ne [IntPtr]::Zero){ [PancodeIdentity]::Minimize($proc.MainWindowHandle.ToInt64()); break }; Start-Sleep -Milliseconds 200 } } } catch {} }; if($proc.WaitForExit(1500)){ $launched=($proc.ExitCode -eq 0) } else { $launched=$true } } } catch { $launched=$false } finally { Remove-Item Env:PANCODE_LAUNCHER_WINDOW -ErrorAction Ignore } }",
		`if(-not $launched){ if($runPtArgs -eq $ptArgs){ $env:PANCODE_LAUNCHER_WINDOW='1'${spec.wslShell ? "; Add-WslEnv 'PANCODE_LAUNCHER_WINDOW/u'" : ""} } else { Remove-Item Env:PANCODE_LAUNCHER_WINDOW -ErrorAction Ignore }; try { $sysRoot=if($env:SystemRoot){$env:SystemRoot}else{'C:\\Windows'}; $psi=New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName=Join-Path $sysRoot 'System32\\conhost.exe'; $psi.Arguments=$runFallbackArgs; if($workDir){$psi.WorkingDirectory=$workDir}; $psi.UseShellExecute=$true; $psi.WindowStyle=$winStyle; [void][System.Diagnostics.Process]::Start($psi) } finally { Remove-Item Env:PANCODE_LAUNCHER_WINDOW -ErrorAction Ignore } }`,
		"} catch { Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.MessageBox]::Show(('PanCode could not open.' + [Environment]::NewLine + $_.Exception.Message + [Environment]::NewLine + 'Run: pancode doctor --fix'), 'PanCode launch failed', 'OK', 'Error'); exit 1 }",
	].join("\n");
	return `\uFEFF${script}\n`;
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

function isPancodeAppId(value: string): boolean {
	return value === launcherId || /^dev\.pancode\.PanCode\.[a-f0-9]{16}$/u.test(value);
}

function isValidJumpListRecord(value: unknown): value is JumpListRecord {
	if (value === null || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.appId === "string" &&
		isPancodeAppId(record.appId) &&
		typeof record.file === "string" &&
		record.file.length > 0 &&
		typeof record.taskCount === "number" &&
		Number.isInteger(record.taskCount) &&
		record.taskCount >= 0 &&
		typeof record.recentCount === "number" &&
		Number.isInteger(record.recentCount) &&
		record.recentCount >= 0
	);
}

type ManifestRead =
	| { kind: "absent" }
	| { kind: "valid"; manifest: Manifest }
	| { kind: "invalid"; file: string }
	| { kind: "unreadable"; file: string; error: unknown };

async function readManifestStateAt(file: string): Promise<ManifestRead> {
	let text: Buffer | null;
	try {
		text = await bytes(file);
	} catch (error) {
		if (isUnreadableLauncherError(error)) return { kind: "unreadable", file, error };
		throw error;
	}
	if (text === null) return { kind: "absent" };
	try {
		const value = JSON.parse(text.toString("utf8")) as Record<string, unknown>;
		if (
			value?.v === 1 &&
			value.owner === owner &&
			typeof value.menuPath === "string" &&
			typeof value.target === "string" &&
			typeof value.menuArgs === "string" &&
			typeof value.appDirectory === "string" &&
			isOwnedList(value.files) &&
			(value.jumpList === undefined || isValidJumpListRecord(value.jumpList))
		) {
			if (value.mode === "win32") {
				if (value.jumpList !== undefined && (value.jumpList as JumpListRecord).appId !== launcherId)
					return { kind: "invalid", file };
				return { kind: "valid", manifest: value as unknown as NativeManifest };
			}
			if (
				value.mode === "wsl" &&
				typeof value.distro === "string" &&
				typeof value.pinFolder === "string" &&
				typeof value.appId === "string" &&
				Array.isArray(value.folders) &&
				value.folders.length >= 3
			) {
				const selfId = win32.basename(value.appDirectory);
				if (!/^[a-f0-9]{16}$/u.test(selfId) || value.appId !== `${launcherId}.${selfId}`) {
					return { kind: "invalid", file };
				}
				if (
					value.appLocalDirectory !== undefined &&
					(typeof value.appLocalDirectory !== "string" || basename(value.appLocalDirectory) !== selfId)
				) {
					return { kind: "invalid", file };
				}
				if (
					value.jumpList !== undefined &&
					(value.jumpList as JumpListRecord).appId !== launcherId &&
					(value.jumpList as JumpListRecord).appId !== value.appId
				)
					return { kind: "invalid", file };
				return { kind: "valid", manifest: value as unknown as WslManifest };
			}
		}
	} catch {
		/* A malformed record never grants ownership. */
	}
	return { kind: "invalid", file };
}

async function readManifestState(directory: string): Promise<ManifestRead> {
	return readManifestStateAt(join(directory, manifestName));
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
	if (state.kind === "unreadable") throw state.error;
	throw invalidManifestError(state.file);
}

function manifestLocalAppDir(manifest: Manifest): string {
	return manifest.mode === "wsl"
		? (manifest.appLocalDirectory ?? windowsToWsl(manifest.appDirectory))
		: manifest.appDirectory;
}

async function tryCreateDirAtomically(dir: string): Promise<boolean> {
	try {
		await mkdir(dir);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException | null)?.code === "EEXIST") return false;
		if (missing(error)) {
			await makeDirectory(dirname(dir));
			try {
				await mkdir(dir);
				return true;
			} catch (retryError) {
				if ((retryError as NodeJS.ErrnoException | null)?.code === "EEXIST") return false;
				throw retryError;
			}
		}
		throw error;
	}
}

async function withMenuOwnerLock<T>(
	guiRoot: string,
	fn: () => Promise<T>,
	options: { primaryRole?: string; isCommitted?: () => boolean } = {},
): Promise<T> {
	const pancodeRoot = dirname(guiRoot);
	const createdPancodeRoot = await tryCreateDirAtomically(pancodeRoot);
	let createdGuiRoot = false;
	const target = join(guiRoot, menuOwnerFileName);
	try {
		createdGuiRoot = await tryCreateDirAtomically(guiRoot);
		return await withStateFileLock(target, fn, {
			timeoutMs: 20_000,
			foreignExpiresMs: 30_000,
			note: "updating Start Menu shortcut ownership",
		});
	} catch (error) {
		const reported =
			error instanceof StateFileLockTimeoutError
				? new Error(`Another process is updating the Start Menu shortcut (${target}.lock). No files were changed.`)
				: error;
		if (!options.isCommitted?.()) {
			const outerErrors = await cleanupEmptyDirs([
				...(createdGuiRoot ? [{ path: guiRoot, label: "launcher folder" }] : []),
				...(createdPancodeRoot ? [{ path: pancodeRoot, label: "launcher folder" }] : []),
			]);
			throw combineRollbackError(reported, outerErrors, options.primaryRole);
		}
		throw reported;
	}
}

function launcherModeLabel(mode: "win32" | "wsl"): string {
	return mode === "wsl" ? "PanCode in WSL" : "PanCode on Windows";
}

function parsePreferredTarget(raw: unknown): PreferredLauncherTarget | undefined {
	if (raw === null || typeof raw !== "object") return undefined;
	const value = raw as Record<string, unknown>;
	if (
		typeof value.id === "string" &&
		/^[a-f0-9]{16}$/.test(value.id) &&
		(value.mode === "win32" || value.mode === "wsl") &&
		typeof value.launchSha256 === "string" &&
		/^[0-9a-f]{64}$/.test(value.launchSha256)
	) {
		return { id: value.id, mode: value.mode, launchSha256: value.launchSha256 };
	}
	return undefined;
}

async function readMenuOwner(guiRoot: string, file = menuOwnerFileName): Promise<MenuOwnerRecord | null> {
	let text: Buffer | null;
	try {
		text = await bytes(join(guiRoot, file));
	} catch (error) {
		if (isUnreadableLauncherError(error)) {
			throw new UnreadableMenuOwnerError(
				`Windows launcher ownership record could not be read: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
		throw error;
	}
	if (text === null) return null;
	try {
		const value = JSON.parse(text.toString("utf8")) as Record<string, unknown>;
		if (
			value?.v === 1 &&
			value.owner === owner &&
			typeof value.id === "string" &&
			/^[a-f0-9]{16}$/.test(value.id) &&
			(value.mode === "win32" || value.mode === "wsl") &&
			typeof value.menuSha256 === "string" &&
			/^[0-9a-f]{64}$/.test(value.menuSha256)
		) {
			const manifestPath =
				typeof value.manifestPath === "string" && value.manifestPath.length > 0 ? value.manifestPath : undefined;
			const preferred = parsePreferredTarget(value.preferred);
			return {
				v: 1,
				owner,
				id: value.id,
				mode: value.mode,
				menuSha256: value.menuSha256,
				...(manifestPath !== undefined ? { manifestPath } : {}),
				...(preferred !== undefined ? { preferred } : {}),
			};
		}
	} catch {
		/* Malformed ownership claim never grants adoption or waives tamper detection. */
	}
	return null;
}

async function isDirectoryPresent(dir: string): Promise<boolean> {
	try {
		return (await lstat(dir)).isDirectory();
	} catch {
		return false;
	}
}

function toLocalWindowsPath(value: string, mountRoot: string): string {
	return process.platform !== "win32" && /^[A-Za-z]:\\/u.test(value) ? windowsToWsl(value, mountRoot) : value;
}

/**
 * A sibling launcher directory under `<local>/pancode/gui/<16-hex>` is live only when its `open.ps1` (WSL) or its
 * valid `windows.json` manifest (native Windows or WSL) exists. A directory left behind solely for PanTerm's
 * `window-state.toml` after uninstall is not live.
 */
async function isSiblingLive(guiRoot: string, claim: MenuOwnerRecord, mountRoot = "/mnt"): Promise<boolean> {
	const siblingDir = join(guiRoot, claim.id);
	if (!(await isDirectoryPresent(siblingDir))) return false;
	try {
		if ((await bytes(join(siblingDir, "open.ps1"))) !== null) return true;
	} catch (error) {
		if (!isUnreadableLauncherError(error)) throw error;
	}
	if (claim.manifestPath) {
		const state = await readManifestStateAt(toLocalWindowsPath(claim.manifestPath, mountRoot));
		if (state.kind === "valid") return true;
	}
	return false;
}

/**
 * True when `PanCode.lnk` currently holds bytes claimed in `menu-owner.json` by a different, live PanCode launcher
 * directory under `<local>/pancode/gui/<16-hex>`. Never matches a hand-edited, uninstalled, or foreign shortcut.
 */
async function isOwnedBySiblingPancodeLauncher(
	menuLocalPath: string,
	guiRoot: string,
	selfId: string,
	mountRoot = "/mnt",
): Promise<boolean> {
	const claim = await readMenuOwner(guiRoot);
	if (claim === null || claim.id === selfId) return false;
	const current = await bytes(menuLocalPath);
	if (current === null || sha256Hex(current) !== claim.menuSha256) return false;
	return isSiblingLive(guiRoot, claim, mountRoot);
}

/**
 * True when `menu-owner.json` and `PanCode.lnk` match this launcher's own id and recorded sha256 (for example after a
 * crash between writing the shortcut + claim and publishing `windows.json`).
 */
async function isSelfMenuClaim(menuLocalPath: string, guiRoot: string, selfId: string): Promise<boolean> {
	const claim = await readMenuOwner(guiRoot);
	if (claim === null || claim.id !== selfId) return false;
	const current = await bytes(menuLocalPath);
	return current !== null && sha256Hex(current) === claim.menuSha256;
}

async function resolvePreservedPreferred(
	guiRoot: string,
	selfId: string,
	mode: "win32" | "wsl",
	launchSha256: string,
): Promise<PreferredLauncherTarget | undefined> {
	const prior = await readMenuOwner(guiRoot);
	const preferred = prior?.preferred;
	if (preferred === undefined) return undefined;
	if (preferred.id === selfId && preferred.mode === mode) {
		return { id: selfId, mode, launchSha256 };
	}
	return preferred;
}

async function writeMenuOwner(
	guiRoot: string,
	id: string,
	mode: "win32" | "wsl",
	menuSha256: string,
	manifestPath: string,
	rollback: FileRollback,
	preferred?: PreferredLauncherTarget,
): Promise<void> {
	const record: MenuOwnerRecord = {
		v: 1,
		owner,
		id,
		mode,
		menuSha256,
		manifestPath,
		...(preferred !== undefined ? { preferred } : {}),
	};
	await rollback.publish(join(guiRoot, menuOwnerFileName), `${JSON.stringify(record, null, 2)}\n`);
}

async function clearMenuOwnerIfSelf(guiRoot: string, selfId: string): Promise<void> {
	const claim = await readMenuOwner(guiRoot);
	if (claim?.id !== selfId) return;
	await unlink(join(guiRoot, menuOwnerFileName)).catch((error) => {
		if (!missing(error)) throw error;
	});
}

async function inspectManifest(manifest: Manifest) {
	const mountRoot =
		manifest.mode === "wsl" ? deriveWslMountRoot(manifest.appDirectory, manifest.appLocalDirectory) : "/mnt";
	const localAppDir = manifestLocalAppDir(manifest);
	const guiRoot = dirname(localAppDir);
	const selfId = basename(localAppDir);
	const canonicalMenuPath = join(dirname(manifest.menuPath), menuName);
	const menuHandedToSibling = await isOwnedBySiblingPancodeLauncher(canonicalMenuPath, guiRoot, selfId, mountRoot);
	const menuSelfClaimed = !menuHandedToSibling && (await isSelfMenuClaim(manifest.menuPath, guiRoot, selfId));
	let changed = false,
		missingAny = false;
	for (const file of manifest.files) {
		if (menuHandedToSibling && file.path === manifest.menuPath) continue;
		const current = await bytes(file.path);
		if (current === null) missingAny = true;
		else if (sha256Hex(current) !== file.sha256 && !(menuSelfClaimed && file.path === manifest.menuPath)) changed = true;
	}
	return { changed, missing: missingAny, menuHandedToSibling };
}

/** Whether a WSL launcher holds what this build would write for these launch paths; no PowerShell call. */
async function wslLauncherCurrent(
	directory: string,
	manifest: WslManifest,
	launch: LaunchPaths,
	env: NodeJS.ProcessEnv,
): Promise<boolean> {
	const appDir = manifestLocalAppDir(manifest);
	let content: Awaited<ReturnType<typeof wslLauncherContent>>;
	try {
		content = await wslLauncherContent(
			directory,
			launch,
			{
				distro: manifest.distro,
				user: userInfo().username,
				windowsDirectory: manifest.appDirectory,
				local: manifest.folders[2],
				startup: manifest.folders[1],
			},
			env,
		);
	} catch {
		// What this build would write cannot be worked out (an unreadable icon or launcher), so it is not current.
		return false;
	}
	const recorded = new Map(manifest.files.map((file) => [file.path, file.sha256]));
	const panterm = pantermConfigFiles(content.pantermShell, { platform: "win32" });
	const expected = [
		...Object.entries(content.scripts).map(([name, text]) => [join(appDir, name), text] as const),
		...Object.entries(panterm).map(([relative, text]) => [join(appDir, "panterm", relative), text] as const),
	];
	return (
		manifest.launch === content.launchKey && expected.every(([path, text]) => recorded.get(path) === sha256Hex(text))
	);
}

/** Whether a WSL launcher's Windows drive is unavailable: its mount directory is absent or empty. */
export async function windowsDriveUnmounted(directory: string): Promise<boolean> {
	const state = await readManifestState(directory);
	if (state.kind !== "valid" || state.manifest.mode !== "wsl") return false;
	const { appDirectory, appLocalDirectory } = state.manifest;
	const drive = join(deriveWslMountRoot(appDirectory, appLocalDirectory), appDirectory.slice(0, 1).toLowerCase());
	return (await readdir(drive).catch(() => [])).length === 0;
}

/**
 * With `launch`, a WSL launcher this build would write differently (scripts, PanTerm settings or shortcut fields)
 * reads `stale`, so upgrade and doctor --fix rewrite it. A native launcher is not compared.
 */
export async function windowsLauncherStatus(
	directory: string,
	platform: NodeJS.Platform = process.platform,
	wsl = isWsl(),
	launch?: LaunchPaths,
	env: NodeJS.ProcessEnv = process.env,
): Promise<WindowsLauncherState> {
	const state = await readManifestState(directory);
	if (state.kind === "absent") return platform === "win32" || (platform === "linux" && wsl) ? "absent" : "unsupported";
	if (state.kind === "unreadable") return "unreadable";
	if (state.kind === "invalid") return "invalid";
	try {
		const { changed, missing: gone, menuHandedToSibling } = await inspectManifest(state.manifest);
		if (changed) return "modified";
		if (gone) return "missing";
		// A Start Menu entry a sibling launcher took over is that launcher's to refresh.
		const manifest = state.manifest;
		if (launch && manifest.mode === "wsl" && !menuHandedToSibling)
			return (await wslLauncherCurrent(directory, manifest, launch, env)) ? "installed" : "stale";
		return "installed";
	} catch (error) {
		if (error instanceof UnreadableMenuOwnerError) return "unreadable";
		throw error;
	}
}

/**
 * Reports whether the Start Menu shortcut (`PanCode.lnk`) is claimed in `menu-owner.json` by another live PanCode
 * launcher (`"sibling"`), confirmed not owned by a sibling (`"none"`), or could not be checked (`"unknown"`, for
 * example when Windows folder lookup fails or the claim/shortcut cannot be read).
 */
export async function windowsMenuOwnedBySibling(
	directory: string,
	options: {
		platform?: NodeJS.Platform;
		folders?: WindowsFolders;
		runPs?: RunWindowsPowerShell;
		env?: NodeJS.ProcessEnv;
		wslOptions?: { mountRoot?: string; wsl?: boolean };
	} = {},
): Promise<"sibling" | "none" | "unknown"> {
	const state = await readManifestState(directory);
	if (state.kind === "valid") {
		try {
			return (await inspectManifest(state.manifest)).menuHandedToSibling ? "sibling" : "none";
		} catch (error) {
			if (isUnreadableLauncherError(error)) return "unknown";
			throw error;
		}
	}
	const platform = options.platform ?? process.platform;
	const env = options.env ?? process.env;
	if (platform !== "linux" || !(options.wslOptions?.wsl ?? isWsl(env, platform))) return "none";
	const mountRoot = options.wslOptions?.mountRoot ?? "/mnt";
	let programs = options.folders?.[0];
	let local = options.folders?.[2];
	if (!programs || !local) {
		try {
			const parts = (await (options.runPs ?? runWindowsPowerShell)(foldersScript)).trim().split(/\r?\n/u);
			programs ??= parts[0];
			local ??= parts[2];
		} catch {
			return "unknown";
		}
	}
	if (!programs || !local) return "unknown";
	let guiRoot: string;
	let menuLocalPath: string;
	try {
		guiRoot = join(windowsToWsl(local, mountRoot), "pancode", "gui");
		menuLocalPath = join(windowsToWsl(programs, mountRoot), menuName);
	} catch {
		return "unknown";
	}
	const distro = env.WSL_DISTRO_NAME ?? "";
	const user = userInfo().username;
	const selfId = sha256Hex(`${distro}\n${user}\n${directory}`).slice(0, 16);
	try {
		return (await isOwnedBySiblingPancodeLauncher(menuLocalPath, guiRoot, selfId, mountRoot)) ? "sibling" : "none";
	} catch (error) {
		if (isUnreadableLauncherError(error)) return "unknown";
		throw error;
	}
}

function nativeWindowsFolders(folders: WindowsFolders | undefined, existing: Manifest | null, env: NodeJS.ProcessEnv) {
	const home = env.USERPROFILE || env.HOME || homedir();
	const appData = env.APPDATA || join(home, "AppData", "Roaming");
	const programs =
		folders?.[0] ||
		(existing?.mode === "win32" ? dirname(existing.menuPath) : undefined) ||
		join(appData, "Microsoft", "Windows", "Start Menu", "Programs");
	const local = folders?.[2] || env.LOCALAPPDATA || join(home, "AppData", "Local");
	const pinFolder =
		folders !== undefined
			? (folders[3] ?? "")
			: ((existing?.mode === "win32" ? existing.pinFolder : undefined) ??
				join(appData, "Microsoft", "Internet Explorer", "Quick Launch", "User Pinned", "TaskBar"));
	return { programs, local, pinFolder };
}

type InstallManifest = { manifest: Manifest; repairing: false } | { manifest: null; repairing: boolean };

/** An invalid record is repaired in place by gui background install instead of trapping upgrades in a refusal loop. */
async function loadInstallManifest(directory: string): Promise<InstallManifest> {
	const state = await readManifestState(directory);
	if (state.kind === "invalid") return { manifest: null, repairing: true };
	if (state.kind === "unreadable") throw state.error;
	if (state.kind === "absent") return { manifest: null, repairing: false };
	if ((await inspectManifest(state.manifest)).changed)
		throw new Error("Windows launcher files were changed; they will not be replaced. Remove them or restore them first.");
	return { manifest: state.manifest, repairing: false };
}

async function windowsIcon(iconPath: string | undefined) {
	if (!iconPath) throw new Error("The app icon path is required for the Windows launcher.");
	const icoBytes = icoFromPng(await readFile(iconPath));
	// Content-hashed icon name busts Windows Start Menu and Explorer icon caches on icon updates.
	return { icoBytes, iconName: `pancode-${sha256Hex(icoBytes).slice(0, 8)}.ico` };
}

async function writeWindowsIcon(iconDir: string, iconPath: string | undefined, rollback: FileRollback) {
	const { icoBytes, iconName } = await windowsIcon(iconPath);
	const icon = join(iconDir, iconName);
	const prior = await rollback.capture(icon);
	if (prior?.bytes.equals(icoBytes)) return { icon, iconName };
	await makeDirectory(iconDir);
	await publish(icon, icoBytes);
	rollback.recordMutation(icon, prior, "launcher icon");
	return { icon, iconName };
}

async function recordOwnedFiles(
	paths: readonly string[],
	existing: Manifest | null,
	rollback: FileRollback,
): Promise<Owned[]> {
	const files: Owned[] = [];
	for (const path of paths) {
		const written = await bytes(path);
		if (written === null) throw new Error("Windows did not create the launcher shortcut.");
		files.push({ path, sha256: sha256Hex(written) });
	}
	for (const old of existing?.files ?? []) {
		if (!files.some((file) => file.path === old.path)) {
			const prior = await rollback.capture(old.path);
			let removed = false;
			await unlink(old.path).then(
				() => {
					removed = true;
				},
				(error) => {
					if (!missing(error)) throw error;
				},
			);
			if (removed && prior !== null) rollback.recordMutation(old.path, prior);
		}
	}
	return files;
}

function nativeWindowsHostTarget(env: NodeJS.ProcessEnv): string {
	return win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows", "System32", "conhost.exe");
}

function nativeWindowsPowerShellTarget(env: NodeJS.ProcessEnv): string {
	return win32.join(
		env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows",
		"System32",
		"WindowsPowerShell",
		"v1.0",
		"powershell.exe",
	);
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

/** Matches the Start Menu entry written by this native Windows installation (`conhost.exe --headless ... launch.ps1`). */
function nativeMenuMatcher(appDirectory: string, env: NodeJS.ProcessEnv): RepairShortcutMatcher {
	const host = nativeWindowsHostTarget(env).toLowerCase();
	const headlessLaunchArgs = headlessPowerShellArguments(join(appDirectory, "launch.ps1"), env);
	return (actual) => actual.target.toLowerCase() === host && actual.args === headlessLaunchArgs;
}

/** Matches the Start Menu entry written by this WSL installation (`conhost.exe --headless ... launch.ps1`). */
function wslMenuMatcher(windowsDirectory: string, env: NodeJS.ProcessEnv = {}): RepairShortcutMatcher {
	const host = nativeWindowsHostTarget(env).toLowerCase();
	const headlessLaunchArgs = headlessPowerShellArguments(`${windowsDirectory}\\launch.ps1`, env);
	return (actual) => actual.target.toLowerCase() === host && actual.args === headlessLaunchArgs;
}

async function readShortcutTarget(
	windowsPath: string,
	runPs: RunWindowsPowerShell,
): Promise<{ target: string; args: string } | null> {
	try {
		const parsed = JSON.parse((await runPs(readShortcutScript, { PANCODE_WIN_SHORTCUT_PATH: windowsPath })).trim()) as {
			target?: unknown;
			args?: unknown;
		};
		if (typeof parsed.target === "string" && typeof parsed.args === "string")
			return { target: parsed.target, args: parsed.args };
	} catch {
		// Unreadable shortcut or non-JSON reply never proves PanCode ownership.
	}
	return null;
}

async function assertRepairableShortcut(
	localPath: string,
	windowsPath: string,
	matches: RepairShortcutMatcher,
	runPs: RunWindowsPowerShell,
): Promise<void> {
	if ((await bytes(localPath)) === null) return;
	const actual = await readShortcutTarget(windowsPath, runPs);
	if (actual === null || !matches(actual)) throw unverifiedShortcutError(windowsPath);
}

/** Sibling `<16-hex>` WSL launcher directories under `<local>/pancode/gui` that currently have `open.ps1`. */
async function liveWslSiblingIds(guiRoot: string, selfId: string): Promise<string[]> {
	let entries: string[];
	try {
		entries = await readdir(guiRoot);
	} catch {
		return [];
	}
	const ids: string[] = [];
	for (const entry of entries) {
		if (entry === selfId || !/^[a-f0-9]{16}$/.test(entry)) continue;
		if ((await bytes(join(guiRoot, entry, "open.ps1"))) !== null) ids.push(entry);
	}
	return ids;
}

/**
 * Checks whether an existing `PanCode.lnk` belongs to another live PanCode launcher (WSL or native Windows), so this
 * launcher can adopt the single `PanCode.lnk` entry and migrate user taskbar pins without leaving two shortcuts or
 * throwing an ownership error. Returns `{ actual }` when owned by a live sibling PanCode launcher, else `null`.
 */
async function checkSiblingPancodeShortcut(
	menuLocalPath: string,
	menuDisplayPath: string,
	guiRoot: string,
	selfId: string,
	runPs: RunWindowsPowerShell,
	mountRoot = "/mnt",
): Promise<{ actual: { target: string; args: string } | null } | null> {
	if (await isOwnedBySiblingPancodeLauncher(menuLocalPath, guiRoot, selfId, mountRoot)) {
		return { actual: await readShortcutTarget(menuDisplayPath, runPs) };
	}
	const actual = await readShortcutTarget(menuDisplayPath, runPs);
	if (actual === null) return null;
	const targetBase = win32.basename(actual.target).toLowerCase();
	const argsLower = actual.args.replaceAll("/", "\\").toLowerCase();
	const wslSiblingIds = await liveWslSiblingIds(guiRoot, selfId);
	const matchesWslSibling = wslSiblingIds.some((id) => {
		const token = `\\pancode\\gui\\${id}\\`;
		return targetBase === "conhost.exe" && argsLower.includes("--headless") && argsLower.includes(`${token}launch.ps1`);
	});
	if (matchesWslSibling) return { actual };
	return null;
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
	const menu = join(programs, menuName);
	const appDirectory = nativeAppDirectory(existing, folders, local, directory);
	const guiRoot = dirname(appDirectory);
	const selfId = basename(appDirectory);
	if (existing) {
		if (!existing.files.some((file) => file.path === menu) && (await bytes(menu)) !== null) {
			if (!(await isSelfMenuClaim(menu, guiRoot, selfId))) {
				const sibling = await checkSiblingPancodeShortcut(menu, menu, guiRoot, selfId, runPs);
				if (sibling === null) throw unverifiedShortcutError(menu);
			}
		}
		return;
	}
	if (repairing) {
		if ((await bytes(menu)) !== null && !(await isSelfMenuClaim(menu, guiRoot, selfId))) {
			const sibling = await checkSiblingPancodeShortcut(menu, menu, guiRoot, selfId, runPs);
			if (sibling === null) await assertRepairableShortcut(menu, menu, nativeMenuMatcher(appDirectory, env), runPs);
		}
		return;
	}
	if ((await bytes(menu)) !== null && !(await isSelfMenuClaim(menu, guiRoot, selfId))) {
		const sibling = await checkSiblingPancodeShortcut(menu, menu, guiRoot, selfId, runPs);
		if (sibling === null) throw unverifiedShortcutError(menu);
	}
}

async function installNativeWindowsLauncher(
	directory: string,
	launch: LaunchPaths,
	folders: WindowsFolders | undefined,
	runPs: RunWindowsPowerShell,
	env: NodeJS.ProcessEnv,
	recentFoldersOption?: readonly string[],
) {
	const { manifest: existing, repairing } = await loadInstallManifest(directory);
	const { programs, local, pinFolder } = nativeWindowsFolders(folders, existing, env);
	const menu = join(programs, menuName);
	const appDirectory = nativeAppDirectory(existing, folders, local, directory);
	const guiRoot = dirname(appDirectory);
	const selfId = basename(appDirectory);
	const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
	// The Start Menu entry always points at `conhost.exe --headless` running `launch.ps1`, which opens this native
	// Windows build's shipped window when installed and falls back to `conhost.exe` running native terminal PanCode
	// when the exact window is missing.
	const pantermDirectory = join(appDirectory, "panterm");
	const launchScript = join(appDirectory, "launch.ps1");
	const menuTarget = nativeWindowsHostTarget(env);
	const menuArgs = headlessPowerShellArguments(launchScript, env);
	const matcher = nativeMenuMatcher(appDirectory, env);
	const manifestFile = join(directory, manifestName);
	let committed = false;
	const installed = await withMenuOwnerLock(
		guiRoot,
		async () => {
			const fallbackCommand = await terminalCommand(launch);
			if (fallbackCommand === null) {
				throw new Error("PanCode CLI binary not found; cannot create a terminal launcher.");
			}
			const shell = pantermShell({ kind: "host", command: fallbackCommand });
			const appDirectoryExisted = await isDirectoryPresent(appDirectory);
			const pantermDirectoryExisted = await isDirectoryPresent(pantermDirectory);
			const pantermThemesExisted = await isDirectoryPresent(join(pantermDirectory, "themes"));
			await makeDirectory(dirname(menu));
			const ownsMenu = existing?.files.some((file) => file.path === menu) ?? false;
			const existingMenuPresent = (await bytes(menu)) !== null;
			let adoptedSibling: { target: string; args: string } | null = null;
			if (!ownsMenu && existingMenuPresent) {
				if (await isSelfMenuClaim(menu, guiRoot, selfId)) {
					adoptedSibling = await readShortcutTarget(menu, runPs);
				} else {
					const sibling = await checkSiblingPancodeShortcut(menu, menu, guiRoot, selfId, runPs);
					if (sibling !== null) adoptedSibling = sibling.actual;
					else if (!repairing) throw unverifiedShortcutError(menu);
				}
			}
			if (repairing && adoptedSibling === null && !(await isSelfMenuClaim(menu, guiRoot, selfId))) {
				await assertRepairableShortcut(menu, menu, matcher, runPs);
			}
			const rollback = createFileRollback();
			const identitySource = join(appDirectory, "identity.cs");
			const jumpListFile = join(appDirectory, jumpListFileName);
			try {
				const { icon } = await writeWindowsIcon(appDirectory, launch.icon, rollback);
				const ownsIcon = existing?.files.some((file) => file.path === icon) ?? false;
				const dataToolsDir = env.PANCODE_DATA_DIR?.trim()
					? join(env.PANCODE_DATA_DIR.trim(), "tools")
					: join(resolvePancodeDirs().data, "tools");
				const stateDirFromEnv = env.PANCODE_STATE_DIR?.trim()
					? env.PANCODE_STATE_DIR.trim()
					: env.PANCODE_HOME?.trim()
						? join(env.PANCODE_HOME.trim(), "state")
						: undefined;
				const resolvedRecent =
					recentFoldersOption ?? (await recentProjectFolders(stateDirFromEnv ? { stateDir: stateDirFromEnv } : undefined));
				const jumpListPayload = windowsJumpListSpec({
					appId: launcherId,
					target: menuTarget,
					iconWin: icon,
					launchScriptWin: launchScript,
					recentFolders: resolvedRecent,
					linkedFolders: linkedLauncherFolders(env),
					env,
				});
				const extraFiles: string[] = [identitySource, jumpListFile, launchScript];
				await rollback.publish(identitySource, windowsIdentitySource);
				extraFiles.push(...(await writeTrackedPantermConfig(pantermDirectory, shell, rollback)));
				const launchScriptText = windowsEmbeddedLaunchScript({
					mode: "win32",
					pantermDir: pantermDirectory,
					localAppData: local,
					dataToolsDir,
					systemRoot,
					fallbackCommand,
				});
				await rollback.publish(launchScript, launchScriptText);
				await rollback.publish(jumpListFile, `${JSON.stringify(jumpListPayload, null, 2)}\n`);
				const jumpListRecord: JumpListRecord = {
					appId: launcherId,
					file: jumpListFile,
					taskCount: jumpListPayload.tasks.length,
					recentCount: jumpListPayload.recent.length,
				};
				const existingPrevious =
					existing?.mode === "win32" && (existing.target !== menuTarget || existing.menuArgs !== menuArgs)
						? { target: existing.target, args: existing.menuArgs }
						: null;
				const previousTarget = existingPrevious ?? adoptedSibling;
				// WScript.Shell names a shortcut by its .lnk extension, so the staged entry keeps it.
				const staged = join(dirname(menu), `${basename(menu, ".lnk")}.${randomUUID()}.lnk`);
				try {
					await runPs(nativePantermShortcutScript, {
						PANCODE_WIN_MENU_PATH: staged,
						PANCODE_WIN_TARGET: menuTarget,
						PANCODE_WIN_MENU_STYLE: hiddenHostStyle,
						PANCODE_WIN_MENU_ARGS: menuArgs,
						PANCODE_WIN_ICON: `${icon},0`,
						PANCODE_WIN_IDENTITY_SOURCE: identitySource,
						PANCODE_WIN_APP_ID: launcherId,
					});
				} finally {
					rollback.recordMaybeMutated(staged, null, "staged Start Menu shortcut");
				}
				const stagedBytes = await bytes(staged);
				if (stagedBytes === null) throw new Error("Windows did not create the launcher shortcut.");
				const preferred = await resolvePreservedPreferred(guiRoot, selfId, "win32", sha256Hex(launchScriptText));
				await writeMenuOwner(guiRoot, selfId, "win32", sha256Hex(stagedBytes), manifestFile, rollback, preferred);
				const priorMenu = await rollback.capture(menu);
				await rename(staged, menu);
				rollback.recordMutation(menu, priorMenu, "Start Menu shortcut");
				// Rewrite owned taskbar pins only after the staged Start Menu shortcut is atomically in place and only when needed.
				const needsPinUpdate =
					Boolean(pinFolder) &&
					(existing === null ||
						existing.mode !== "win32" ||
						existing.target !== menuTarget ||
						existing.menuArgs !== menuArgs ||
						!ownsIcon ||
						previousTarget !== null);
				const warnings: string[] = [];
				if (needsPinUpdate) {
					const pinWarning = await runTrackedPinUpdate(
						pinFolder,
						pinFolder,
						[{ target: menuTarget, args: menuArgs }, ...(previousTarget ? [previousTarget] : [])],
						{
							PANCODE_WIN_TARGET: menuTarget,
							PANCODE_WIN_MENU_STYLE: hiddenHostStyle,
							PANCODE_WIN_MENU_ARGS: menuArgs,
							PANCODE_WIN_ICON: `${icon},0`,
							PANCODE_WIN_PIN_FOLDER: pinFolder,
							...(previousTarget
								? { PANCODE_WIN_PREVIOUS_TARGET: previousTarget.target, PANCODE_WIN_PREVIOUS_ARGS: previousTarget.args }
								: {}),
							PANCODE_WIN_IDENTITY_SOURCE: identitySource,
							PANCODE_WIN_APP_ID: launcherId,
						},
						runPs,
						rollback,
					);
					if (pinWarning) warnings.push(pinWarning);
				}
				const files = await recordOwnedFiles([menu, icon, ...extraFiles], existing, rollback);
				const record: NativeManifest = {
					v: 1,
					owner,
					mode: "win32",
					launch: sha256Hex(`${menuTarget}\n${menuArgs}`),
					files,
					menuPath: menu,
					...(pinFolder ? { pinFolder } : {}),
					target: menuTarget,
					menuArgs,
					appDirectory,
					jumpList: jumpListRecord,
				};
				await publish(manifestFile, `${JSON.stringify(record, null, 2)}\n`);
				committed = true;
				// Jump List registration is best-effort: keep the committed launcher and surface a warning on COM/PS failure.
				try {
					await runPs(windowsJumpListScript, {
						PANCODE_WIN_IDENTITY_SOURCE: identitySource,
						PANCODE_WIN_JUMP_LIST_PATH: jumpListFile,
					});
				} catch {
					warnings.push("Windows Jump List could not be updated.");
				}
				const warning = warnings.length > 0 ? warnings.join(" ") : undefined;
				return { status: "installed" as const, files: files.map((file) => file.path), ...(warning ? { warning } : {}) };
			} catch (error) {
				if (!committed) {
					const rollbackErrors = await rollback.restore([
						...(!pantermThemesExisted ? [{ path: join(pantermDirectory, "themes"), label: "terminal theme folder" }] : []),
						...(!pantermDirectoryExisted ? [{ path: pantermDirectory, label: "terminal settings folder" }] : []),
						...(appDirectoryExisted ? [] : [{ path: appDirectory, label: "launcher folder" }]),
					]);
					throw combineRollbackError(error, rollbackErrors);
				}
				throw error;
			}
		},
		{ isCommitted: () => committed },
	);
	return syncWindowsLoginAfterInstall(installed, directory, runPs, env, folders?.[1]);
}

/**
 * What the WSL installer writes for these launch paths: its scripts, the PanTerm shell its settings render from, and the
 * shortcut fields. The launch key hashes the shortcut script with every field it is given, so a changed template,
 * target, style, app id or icon changes it. The installer writes from this and the launcher status compares with it.
 */
async function wslLauncherContent(
	directory: string,
	launch: LaunchPaths,
	place: { distro: string; user: string; windowsDirectory: string; local: string; startup: string },
	env: NodeJS.ProcessEnv,
) {
	const { distro, user, windowsDirectory, local, startup } = place;
	const launcher = await resolveStableLauncher(launch.entry);
	const { iconName } = await windowsIcon(launch.icon);
	const appId = `${launcherId}.${win32.basename(windowsDirectory)}`;
	const psTarget = nativeWindowsPowerShellTarget(env);
	const menuTarget = nativeWindowsHostTarget(env);
	const terminal = await terminalCommand(launch);
	if (terminal === null) {
		throw new Error("PanCode CLI binary not found; cannot create a terminal launcher.");
	}
	const pantermDir = `${windowsDirectory}\\panterm`;
	const launchScriptWin = `${windowsDirectory}\\launch.ps1`;
	// The Start Menu entry always points at `conhost.exe --headless` running `launch.ps1`, which resolves this build's
	// shipped `panterm.exe` at launch time and falls back to `conhost.exe` running WSL terminal PanCode when absent.
	// Sign-in only wakes WSL and starts the background app; `interface.openAtLogin` manages `Startup\PanCode.lnk`.
	const scripts: Record<string, string> = {
		"open.ps1": visibleWslScript(wslLaunchArguments(distro, user, launch, directory, "open", launcher)),
		"start.ps1": visibleWslScript(wslLaunchArguments(distro, user, launch, directory, "start", launcher)),
		"launch.ps1": windowsEmbeddedLaunchScript({
			mode: "wsl",
			pantermDir,
			localAppData: local,
			fallbackCommand: ["C:\\Windows\\System32\\wsl.exe", "-d", distro, "-u", user, "--cd", "~", "--exec", ...terminal],
			wslShell: { distro, user, command: terminal },
		}),
		"identity.cs": windowsIdentitySource,
		"app.ps1": `\uFEFF${windowsAppScript}`,
		"app-id": appId,
	};
	const shortcut = {
		PANCODE_WIN_STARTUP_PATH: `${startup}\\${startupName}`,
		PANCODE_WIN_TARGET: menuTarget,
		PANCODE_WIN_MENU_STYLE: hiddenHostStyle,
		PANCODE_WIN_STARTUP_TARGET: psTarget,
		PANCODE_WIN_IDENTITY_SOURCE: `${windowsDirectory}\\identity.cs`,
		PANCODE_WIN_APP_ID: launcherId,
		PANCODE_WIN_MENU_ARGS: headlessPowerShellArguments(launchScriptWin, env),
		PANCODE_WIN_STARTUP_ARGS: visibleWslArguments(`${windowsDirectory}\\start.ps1`),
		PANCODE_WIN_ICON: `${windowsDirectory}\\${iconName},0`,
	};
	return {
		appId,
		scripts,
		pantermShell: pantermShell({ kind: "wsl", distro, user, command: terminal }),
		shortcut,
		launchKey: sha256Hex(JSON.stringify([wslShortcutScript, shortcut])),
	};
}

export async function installWindowsLauncher(
	directory: string,
	launch: LaunchPaths,
	folders?: WindowsFolders,
	platform: NodeJS.Platform = process.platform,
	runPs: RunWindowsPowerShell = runWindowsPowerShell,
	env: NodeJS.ProcessEnv = process.env,
	/** `refresh`: an automatic rewrite of a stale launcher, which leaves an entry a sibling launcher claimed alone. */
	wslOptions?: { mountRoot?: string; wsl?: boolean; recentFolders?: readonly string[]; refresh?: boolean },
) {
	if (platform === "win32")
		return installNativeWindowsLauncher(directory, launch, folders, runPs, env, wslOptions?.recentFolders);
	const mountRoot = wslOptions?.mountRoot ?? "/mnt";
	if (platform !== "linux" || !(wslOptions?.wsl ?? isWsl(env, platform))) return { status: "unsupported" as const };
	const distro = env.WSL_DISTRO_NAME ?? "",
		user = userInfo().username;
	const { manifest: existing, repairing } = await loadInstallManifest(directory);
	const [programs, startup, local, pinFolder] =
		folders ??
		(existing?.mode === "wsl" ? existing.folders : undefined) ??
		(await runPs(foldersScript)).trim().split("\n");
	if (!programs || !startup || !local) throw new Error("Windows did not report its shortcut folders.");
	const selfId = sha256Hex(`${distro}\n${user}\n${directory}`).slice(0, 16);
	const windowsDirectory = `${local}\\pancode\\gui\\${selfId}`;
	const localAppDirectory = windowsToWsl(windowsDirectory, mountRoot);
	const guiRoot = dirname(localAppDirectory);
	const relaunch = `C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoP -W Hidden -EP Bypass -File "${windowsDirectory}\\open.ps1"`;
	if (relaunch.length >= 260)
		throw new Error(
			"The Windows app path is too long for the shell relaunch command; use a shorter Windows profile path.",
		);
	const content = await wslLauncherContent(directory, launch, { distro, user, windowsDirectory, local, startup }, env);
	const { shortcut, appId, pantermShell: wslPantermShell } = content;
	const {
		PANCODE_WIN_TARGET: menuTarget,
		PANCODE_WIN_MENU_ARGS: menuArgs,
		PANCODE_WIN_MENU_STYLE: menuStyle,
		PANCODE_WIN_STARTUP_TARGET: target,
		PANCODE_WIN_STARTUP_ARGS: startupArgs,
		PANCODE_WIN_APP_ID: jumpListAppId,
	} = shortcut;
	const pantermDirectory = `${windowsDirectory}\\panterm`;
	const menu = join(windowsToWsl(programs, mountRoot), menuName),
		boot = join(windowsToWsl(startup, mountRoot), startupName);
	const manifestFile = join(directory, manifestName);
	const localPantermDirectory = windowsToWsl(pantermDirectory, mountRoot);
	let committed = false;
	const installed = await withMenuOwnerLock(
		guiRoot,
		async () => {
			// Under the lock, so a sibling that claimed the entry since the status read keeps it.
			if (wslOptions?.refresh && (await isOwnedBySiblingPancodeLauncher(menu, guiRoot, selfId, mountRoot)))
				return { status: "sibling" as const };
			const localAppDirectoryExisted = await isDirectoryPresent(localAppDirectory);
			const localPantermDirectoryExisted = await isDirectoryPresent(localPantermDirectory);
			const localPantermThemesExisted = await isDirectoryPresent(join(localPantermDirectory, "themes"));
			await makeDirectory(dirname(menu));
			await makeDirectory(dirname(boot));
			const ownsMenu = existing?.files.some((file) => file.path === menu) ?? false;
			let adoptedSibling: { target: string; args: string } | null = null;
			if (!ownsMenu && (await bytes(menu)) !== null) {
				if (await isSelfMenuClaim(menu, guiRoot, selfId)) {
					adoptedSibling = await readShortcutTarget(`${programs}\\${menuName}`, runPs);
				} else {
					const sibling = await checkSiblingPancodeShortcut(
						menu,
						`${programs}\\${menuName}`,
						guiRoot,
						selfId,
						runPs,
						mountRoot,
					);
					if (sibling !== null) adoptedSibling = sibling.actual;
					else if (!repairing) throw unverifiedShortcutError(`${programs}\\${menuName}`);
				}
			}
			if (!existing && !repairing && (await bytes(boot)) !== null)
				throw unverifiedShortcutError(`${startup}\\${startupName}`);
			const wslMatcher = wslMenuMatcher(windowsDirectory, env);
			if (repairing) {
				const matchesStartup: RepairShortcutMatcher = (actual) =>
					actual.target.toLowerCase() === target.toLowerCase() && actual.args === startupArgs;
				if (adoptedSibling === null && !(await isSelfMenuClaim(menu, guiRoot, selfId)))
					await assertRepairableShortcut(menu, `${programs}\\${menuName}`, wslMatcher, runPs);
				await assertRepairableShortcut(boot, `${startup}\\${startupName}`, matchesStartup, runPs);
			}
			const rollback = createFileRollback();
			const jumpListFile = join(localAppDirectory, jumpListFileName);
			try {
				const { icon, iconName } = await writeWindowsIcon(localAppDirectory, launch.icon, rollback);
				const scriptFiles = Object.keys(content.scripts).map((name) => join(localAppDirectory, name));
				for (const [name, text] of Object.entries(content.scripts))
					await rollback.publish(join(localAppDirectory, name), text);
				const stateDirFromEnv = env.PANCODE_STATE_DIR?.trim()
					? env.PANCODE_STATE_DIR.trim()
					: env.PANCODE_HOME?.trim()
						? join(env.PANCODE_HOME.trim(), "state")
						: undefined;
				const resolvedRecent =
					wslOptions?.recentFolders ??
					(await recentProjectFolders(stateDirFromEnv ? { stateDir: stateDirFromEnv } : undefined));
				const jumpListPayload = windowsJumpListSpec({
					appId: jumpListAppId,
					target: menuTarget,
					iconWin: `${windowsDirectory}\\${iconName}`,
					launchScriptWin: `${windowsDirectory}\\launch.ps1`,
					recentFolders: resolvedRecent,
					linkedFolders: linkedLauncherFolders(env),
					env,
				});
				const extraFiles: string[] = [
					jumpListFile,
					...(await writeTrackedPantermConfig(localPantermDirectory, wslPantermShell, rollback)),
				];
				await rollback.publish(jumpListFile, `${JSON.stringify(jumpListPayload, null, 2)}\n`);
				const jumpListRecord: JumpListRecord = {
					appId: jumpListAppId,
					file: jumpListFile,
					taskCount: jumpListPayload.tasks.length,
					recentCount: jumpListPayload.recent.length,
				};
				const existingPrevious =
					existing?.mode === "wsl" && (existing.target !== menuTarget || existing.menuArgs !== menuArgs)
						? { target: existing.target, args: existing.menuArgs }
						: null;
				const previousTarget = existingPrevious ?? adoptedSibling;
				const stagedName = `${basename(menuName, ".lnk")}.${randomUUID()}.lnk`;
				const stagedWin = `${programs}\\${stagedName}`;
				const stagedLocal = join(dirname(menu), stagedName);
				const priorBoot = await rollback.capture(boot);
				try {
					await runPs(wslShortcutScript, { PANCODE_WIN_MENU_PATH: stagedWin, ...shortcut });
				} finally {
					rollback.recordMaybeMutated(stagedLocal, null, "staged Start Menu shortcut");
					rollback.recordMaybeMutated(boot, priorBoot, "Startup shortcut");
				}
				const stagedBytes = await bytes(stagedLocal);
				if (stagedBytes === null) throw new Error("Windows did not create the launcher shortcut.");
				const preferred = await resolvePreservedPreferred(
					guiRoot,
					selfId,
					"wsl",
					sha256Hex(content.scripts["launch.ps1"] ?? ""),
				);
				await writeMenuOwner(guiRoot, selfId, "wsl", sha256Hex(stagedBytes), manifestFile, rollback, preferred);
				const priorMenu = await rollback.capture(menu);
				await rename(stagedLocal, menu);
				rollback.recordMutation(menu, priorMenu, "Start Menu shortcut");
				const warnings: string[] = [];
				if (pinFolder) {
					const pinWarning = await runTrackedPinUpdate(
						windowsToWsl(pinFolder, mountRoot),
						pinFolder,
						[{ target: menuTarget, args: menuArgs }, ...(previousTarget ? [previousTarget] : [])],
						{
							PANCODE_WIN_TARGET: menuTarget,
							PANCODE_WIN_MENU_STYLE: menuStyle,
							PANCODE_WIN_MENU_ARGS: menuArgs,
							PANCODE_WIN_ICON: `${windowsDirectory}\\${iconName},0`,
							PANCODE_WIN_PIN_FOLDER: pinFolder,
							PANCODE_WIN_IDENTITY_SOURCE: `${windowsDirectory}\\identity.cs`,
							PANCODE_WIN_APP_ID: jumpListAppId,
							...(previousTarget
								? { PANCODE_WIN_PREVIOUS_TARGET: previousTarget.target, PANCODE_WIN_PREVIOUS_ARGS: previousTarget.args }
								: {}),
						},
						runPs,
						rollback,
					);
					if (pinWarning) warnings.push(pinWarning);
				}
				const files = await recordOwnedFiles([menu, boot, icon, ...scriptFiles, ...extraFiles], existing, rollback);
				const record: WslManifest = {
					v: 1,
					owner,
					mode: "wsl",
					distro,
					launch: content.launchKey,
					files,
					menuPath: menu,
					pinFolder: pinFolder ?? "",
					target: menuTarget,
					menuArgs,
					appDirectory: windowsDirectory,
					appLocalDirectory: localAppDirectory,
					appId,
					folders: [programs, startup, local, pinFolder ?? ""],
					jumpList: jumpListRecord,
				};
				await publish(manifestFile, `${JSON.stringify(record, null, 2)}\n`);
				committed = true;
				// Jump List registration is best-effort: keep the committed launcher and surface a warning on COM/PS failure.
				try {
					await runPs(windowsJumpListScript, {
						PANCODE_WIN_IDENTITY_SOURCE: `${windowsDirectory}\\identity.cs`,
						PANCODE_WIN_JUMP_LIST_PATH: `${windowsDirectory}\\${jumpListFileName}`,
					});
					if (existing?.jumpList && existing.jumpList.appId !== jumpListAppId) {
						const oldAppId = existing.jumpList.appId === appId ? appId : launcherId;
						await runPs(windowsDeleteJumpListScript, {
							PANCODE_WIN_IDENTITY_SOURCE: `${windowsDirectory}\\identity.cs`,
							PANCODE_WIN_APP_ID: oldAppId,
						}).catch(() => {
							/* Best-effort cleanup of superseded PanCode Jump List id. */
						});
					}
				} catch {
					warnings.push("Windows Jump List could not be updated.");
				}
				const warning = warnings.length > 0 ? warnings.join(" ") : undefined;
				return { status: "installed" as const, files: files.map((file) => file.path), ...(warning ? { warning } : {}) };
			} catch (error) {
				if (!committed) {
					const rollbackErrors = await rollback.restore([
						...(!localPantermThemesExisted
							? [{ path: join(localPantermDirectory, "themes"), label: "terminal theme folder" }]
							: []),
						...(!localPantermDirectoryExisted ? [{ path: localPantermDirectory, label: "terminal settings folder" }] : []),
						...(localAppDirectoryExisted ? [] : [{ path: localAppDirectory, label: "launcher folder" }]),
					]);
					throw combineRollbackError(error, rollbackErrors);
				}
				throw error;
			}
		},
		{ isCommitted: () => committed },
	);
	return installed.status === "installed" ? syncWindowsLoginAfterInstall(installed, directory, runPs, env) : installed;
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
	newWindow = false,
): Promise<false | "focused" | "opened"> {
	if (!isWsl()) return false;
	const manifest = await readManifest(directory);
	if (manifest?.mode !== "wsl") return false;
	if ((await inspectManifest(manifest)).changed)
		throw new Error("Windows launcher files were changed; run pancode doctor --fix.");
	const iconFile = manifest.files.find((file) => basename(file.path).endsWith(".ico"));
	if (!iconFile) throw new Error("Windows launcher record is missing its icon file; run pancode doctor --fix.");
	const output = await runPs("$ErrorActionPreference='Stop'; & $env:PANCODE_WIN_APP_SCRIPT", {
		PANCODE_WIN_APP_SCRIPT: `${manifest.appDirectory}\\app.ps1`,
		PANCODE_WIN_URL: url,
		PANCODE_WIN_LIVE: live ? "1" : "0",
		...(newWindow ? { PANCODE_WIN_NEW_WINDOW: "1" } : {}),
		PANCODE_WIN_ICON: `${manifest.appDirectory}\\${basename(iconFile.path)},0`,
	});
	// A launch that does not report `focused` counts as opened.
	return output.trim().endsWith("focused") ? "focused" : "opened";
}

/** Removes only what this installation recorded, and only while the recorded bytes are still there. */
export async function uninstallWindowsLauncher(
	directory: string,
	runPs: RunWindowsPowerShell = runWindowsPowerShell,
	options?: { onWarning?: (warning: string) => void },
) {
	const manifest = await readManifest(directory);
	if (manifest === null) return "absent" as const;
	const base = manifestLocalAppDir(manifest);
	const guiRoot = dirname(base);
	const selfId = basename(base);
	await withMenuOwnerLock(
		guiRoot,
		async () => {
			const { changed, menuHandedToSibling } = await inspectManifest(manifest);
			if (changed) throw new Error("Windows launcher files were changed; they will not be removed.");
			let verifiedWslAppId = false;
			if (manifest.mode === "wsl") {
				const identity = join(base, "app-id");
				const recordedAppId = manifest.files.find((file) => file.path === identity);
				const appIdBytes = recordedAppId !== undefined ? await bytes(identity) : null;
				if (
					recordedAppId === undefined ||
					appIdBytes === null ||
					sha256Hex(appIdBytes) !== recordedAppId.sha256 ||
					appIdBytes.toString("utf8").trim() !== manifest.appId
				) {
					throw new Error("Windows desktop profile ownership could not be verified.");
				}
				verifiedWslAppId = true;
			}
			const identityLocal = join(base, "identity.cs");
			const recordedIdentity = manifest.files.find((file) => file.path === identityLocal);
			const identityBytes = recordedIdentity !== undefined ? await bytes(identityLocal) : null;
			const verifiedIdentityOnDisk =
				recordedIdentity !== undefined && identityBytes !== null && sha256Hex(identityBytes) === recordedIdentity.sha256;
			const identityWin =
				manifest.mode === "wsl" ? `${manifest.appDirectory}\\identity.cs` : join(manifest.appDirectory, "identity.cs");
			const identityEnv = verifiedIdentityOnDisk
				? { PANCODE_WIN_IDENTITY_SOURCE: identityWin }
				: { PANCODE_WIN_IDENTITY_CODE: windowsIdentitySource };
			if (!menuHandedToSibling && manifest.pinFolder) {
				await runPs(
					"$ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; if (Test-Path -LiteralPath $env:PANCODE_WIN_PIN_FOLDER) { Get-ChildItem -LiteralPath $env:PANCODE_WIN_PIN_FOLDER -Filter '*.lnk' | ForEach-Object { $c=$s.CreateShortcut($_.FullName); if ($c.TargetPath -eq $env:PANCODE_WIN_TARGET -and $c.Arguments -eq $env:PANCODE_WIN_MENU_ARGS) { Remove-Item -LiteralPath $_.FullName -Force } } }",
					{
						PANCODE_WIN_PIN_FOLDER: manifest.pinFolder,
						PANCODE_WIN_TARGET: manifest.target,
						PANCODE_WIN_MENU_ARGS: manifest.menuArgs,
					},
				);
			}
			if (!menuHandedToSibling && manifest.jumpList) {
				const deleteAppId =
					manifest.mode === "wsl" && verifiedWslAppId && manifest.jumpList.appId === manifest.appId
						? manifest.appId
						: launcherId;
				// Jump List cleanup is best-effort: warn on COM/Add-Type failure and still remove files and ownership record.
				try {
					await runPs(windowsDeleteJumpListScript, {
						...identityEnv,
						PANCODE_WIN_APP_ID: deleteAppId,
					});
				} catch {
					const warning = "Windows Jump List could not be cleared.";
					if (options?.onWarning) options.onWarning(warning);
					else console.warn(`Warning: ${warning}`);
				}
			}
			if (manifest.mode === "wsl") {
				const browserDir = join(base, "browser");
				if (await isDirectoryPresent(browserDir)) {
					// Close only browser processes using the profile this launcher created; personal profiles are untouched.
					await runPs(
						"$ErrorActionPreference='Stop'; if ($env:PANCODE_WIN_IDENTITY_SOURCE) { Add-Type -Path $env:PANCODE_WIN_IDENTITY_SOURCE } else { Add-Type -TypeDefinition $env:PANCODE_WIN_IDENTITY_CODE }; Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','msedge.exe') -and [PancodeIdentity]::UsesProfile($_.CommandLine,$env:PANCODE_WIN_PROFILE) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
						{
							PANCODE_WIN_PROFILE: `${manifest.appDirectory}\\browser`,
							...identityEnv,
						},
					);
				}
				await rm(browserDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
				await rm(join(base, "last-link"), { force: true });
				await rm(join(base, "last-window-mode"), { force: true });
			}
			for (const file of manifest.files) {
				if (menuHandedToSibling && file.path === manifest.menuPath) continue;
				await unlink(file.path).catch((error: NodeJS.ErrnoException) => {
					if (!missing(error)) throw error;
				});
			}
			if (!menuHandedToSibling) await clearMenuOwnerIfSelf(guiRoot, selfId);
			await removeOwnedLoginShortcutLocked(manifest, guiRoot, selfId, runPs);
			await unlink(join(base, "panterm", START_MAXIMIZED_MARKER)).catch((error: NodeJS.ErrnoException) => {
				if (!missing(error)) throw error;
			});
			await unlink(join(directory, manifestName));
		},
		{ primaryRole: "Windows launcher removal failed" },
	);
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
	if (state.kind === "unreadable") throw state.error;
	if (state.kind === "invalid") {
		if (options.allowInvalid) return null;
		throw invalidManifestError(state.file);
	}
	const { changed, menuHandedToSibling } = await inspectManifest(state.manifest);
	if (changed) throw new Error("Windows launcher files were changed; they will not be removed.");
	if (menuHandedToSibling) return null;
	return (await bytes(state.manifest.menuPath)) !== null ? state.manifest.menuPath : null;
}

const loginShortcutScript =
	"$ErrorActionPreference='Stop'; $s=New-Object -ComObject WScript.Shell; $l=$s.CreateShortcut($env:PANCODE_WIN_LOGIN_PATH); $l.TargetPath=$env:PANCODE_WIN_TARGET; $l.Arguments=$env:PANCODE_WIN_MENU_ARGS; if($env:PANCODE_WIN_ICON){$l.IconLocation=$env:PANCODE_WIN_ICON}; $l.Description='Opens PanCode minimized when you sign in'; $l.WindowStyle=7; $l.Save()";

async function loginShortcutTarget(manifest: Manifest, runPs: RunWindowsPowerShell, startupHint?: string) {
	const mountRoot =
		manifest.mode === "wsl" ? deriveWslMountRoot(manifest.appDirectory, manifest.appLocalDirectory) : "/mnt";
	const startup =
		manifest.mode === "wsl"
			? manifest.folders[1]
			: startupHint || (await runPs(foldersScript)).trim().split(/\r?\n/u)[1]?.trim();
	if (!startup) throw new Error("Windows did not report the Startup folder.");
	const winJoin = manifest.mode === "wsl" ? win32.join : join;
	const path = winJoin(startup, loginShortcutName);
	return { mountRoot, winJoin, path, local: toLocalWindowsPath(path, mountRoot) };
}

async function inspectLoginClaim(local: string, guiRoot: string, selfId: string, mountRoot: string) {
	let current: Buffer | null;
	try {
		current = await bytes(local);
	} catch (error) {
		if (isUnreadableLauncherError(error)) return "other" as const;
		throw error;
	}
	if (current === null) return "absent" as const;
	const claim = await readMenuOwner(guiRoot, loginOwnerFileName).catch((error) => {
		if (isUnreadableLauncherError(error)) return null;
		throw error;
	});
	if (claim === null || sha256Hex(current) !== claim.menuSha256) return "other" as const;
	if (claim.id === selfId) return "own" as const;
	return (await isSiblingLive(guiRoot, claim, mountRoot)) ? ("sibling" as const) : ("other" as const);
}

async function removeOwnedLoginShortcutLocked(
	manifest: Manifest,
	guiRoot: string,
	selfId: string,
	runPs: RunWindowsPowerShell,
): Promise<void> {
	const claim = await readMenuOwner(guiRoot, loginOwnerFileName).catch(() => null);
	if (claim?.id !== selfId) return;
	const target = await loginShortcutTarget(manifest, runPs).catch(() => null);
	if (target === null) return;
	const state = await inspectLoginClaim(target.local, guiRoot, selfId, target.mountRoot).catch(() => "other" as const);
	if (state === "own") {
		await unlink(target.local).catch((error: NodeJS.ErrnoException) => {
			if (!missing(error)) throw error;
		});
	}
	if (state === "own" || state === "absent") {
		await unlink(join(guiRoot, loginOwnerFileName)).catch((error: NodeJS.ErrnoException) => {
			if (!missing(error)) throw error;
		});
	}
}

/**
 * Inspects or updates `Startup\PanCode.lnk` (`interface.openAtLogin`) for the launcher in `directory`, using
 * `login-owner.json` for verified native/WSL handoff. Unverified or unreadable files are never changed.
 */
export async function windowsLoginShortcut(
	directory: string,
	want?: boolean,
	runPs: RunWindowsPowerShell = runWindowsPowerShell,
	env: NodeJS.ProcessEnv = process.env,
	startupHint?: string,
): Promise<{ path: string | null; state: "absent" | "own" | "sibling" | "other" }> {
	const state = await readManifestState(directory);
	if (state.kind !== "valid") return { path: null, state: "absent" };
	const manifest = state.manifest;
	const localAppDir = manifestLocalAppDir(manifest);
	const guiRoot = dirname(localAppDir);
	const selfId = basename(localAppDir);
	const { mountRoot, winJoin, path, local } = await loginShortcutTarget(manifest, runPs, startupHint);
	if (want === undefined) return { path, state: await inspectLoginClaim(local, guiRoot, selfId, mountRoot) };
	return withMenuOwnerLock(guiRoot, async () => {
		const found = await inspectLoginClaim(local, guiRoot, selfId, mountRoot);
		if (found === "other" || (!want && found !== "own")) return { path, state: found };
		if (!want) {
			await unlink(local);
			await unlink(join(guiRoot, loginOwnerFileName)).catch((error: NodeJS.ErrnoException) => {
				if (!missing(error)) throw error;
			});
			return { path, state: "absent" as const };
		}
		const icon = manifest.files.find((file) => file.path.endsWith(".ico"));
		await makeDirectory(dirname(local));
		await runPs(loginShortcutScript, {
			PANCODE_WIN_LOGIN_PATH: path,
			PANCODE_WIN_TARGET: nativeWindowsHostTarget(env),
			PANCODE_WIN_MENU_ARGS: headlessPowerShellArguments(winJoin(manifest.appDirectory, "launch.ps1"), env, [
				"-Minimized",
			]),
			PANCODE_WIN_ICON: icon ? `${winJoin(manifest.appDirectory, basename(icon.path))},0` : "",
		});
		const written = await bytes(local);
		if (written === null) throw new Error("Windows did not create the sign-in shortcut.");
		const record: MenuOwnerRecord = {
			v: 1,
			owner,
			id: selfId,
			mode: manifest.mode,
			menuSha256: sha256Hex(written),
			manifestPath: join(directory, manifestName),
		};
		await publish(join(guiRoot, loginOwnerFileName), `${JSON.stringify(record, null, 2)}\n`);
		return { path, state: "own" as const };
	});
}

/** Local PanTerm config directory for the Windows/WSL launcher recorded in `directory`, or null. */
export async function windowsPantermConfigDir(directory: string): Promise<string | null> {
	const state = await readManifestState(directory);
	return state.kind === "valid" ? join(manifestLocalAppDir(state.manifest), "panterm") : null;
}

async function syncWindowsLoginAfterInstall<T extends { status: "installed"; warning?: string }>(
	installed: T,
	directory: string,
	runPs: RunWindowsPowerShell,
	env: NodeJS.ProcessEnv,
	startupHint?: string,
): Promise<T> {
	const configDir =
		env.PANCODE_CONFIG_DIR?.trim() || (env.PANCODE_HOME?.trim() ? join(env.PANCODE_HOME.trim(), "config") : undefined);
	const settings = readUserWindowSettings(configDir);
	const pantermDir = await windowsPantermConfigDir(directory);
	if (pantermDir !== null) {
		await syncStartMaximizedMarker(pantermDir, settings.windowStartState === "maximized").catch(() => undefined);
	}
	if (!settings.openAtLogin) return installed;
	try {
		const res = await windowsLoginShortcut(directory, true, runPs, env, startupHint);
		if (res.state === "other" && res.path !== null) {
			const note = `PanCode left ${res.path} alone because it did not write it; move it aside to let PanCode manage the sign-in entry.`;
			return { ...installed, warning: installed.warning ? `${installed.warning} ${note}` : note };
		}
	} catch {
		const note = "Windows sign-in shortcut could not be updated.";
		return { ...installed, warning: installed.warning ? `${installed.warning} ${note}` : note };
	}
	return installed;
}

export interface WindowsLauncherChoicePrompt {
	heading: string[];
	choices: Array<{ label: string; hint?: string; value: "keep" | "switch" }>;
	initialIndex: number;
	backLabel: string;
	clearOnExit: boolean;
}

export type WindowsLauncherChoiceSelect = (
	options: WindowsLauncherChoicePrompt,
) => Promise<{ kind: "selected"; value: "keep" | "switch" } | { kind: "back" } | { kind: "quit"; cancelled?: boolean }>;

export interface OfferWindowsLauncherChoiceOptions {
	directory: string;
	select: WindowsLauncherChoiceSelect;
	onResult?: (message: string) => void;
}

export type OfferWindowsLauncherChoiceResult =
	| { status: "skipped"; reason: string }
	| { status: "already-chosen"; preferred: PreferredLauncherTarget }
	| { status: "deferred" }
	| { status: "saved"; choice: "keep" | "switch"; preferred: PreferredLauncherTarget };

async function verifySiblingLauncher(
	guiRoot: string,
	id: string,
	expectedMode: "win32" | "wsl",
	ownerRecord: MenuOwnerRecord,
): Promise<PreferredLauncherTarget | null> {
	if (!/^[a-f0-9]{16}$/.test(id)) return null;
	if (ownerRecord.id === id && ownerRecord.mode !== expectedMode) return null;
	const dir = join(guiRoot, id);
	if (!(await isDirectoryPresent(dir))) return null;
	try {
		const [launchBytes, jumpBytes, openBytes, appIdBytes, identityBytes] = await Promise.all([
			bytes(join(dir, "launch.ps1")),
			bytes(join(dir, jumpListFileName)),
			bytes(join(dir, "open.ps1")),
			bytes(join(dir, "app-id")),
			bytes(join(dir, "identity.cs")),
		]);
		if (launchBytes === null || jumpBytes === null) return null;
		if (expectedMode === "wsl") {
			if (openBytes === null || appIdBytes === null || appIdBytes.toString("utf8").trim() !== `${launcherId}.${id}`) {
				return null;
			}
		} else {
			if (openBytes !== null || appIdBytes !== null || identityBytes === null) return null;
		}
		const jump = JSON.parse(jumpBytes.toString("utf8")) as Record<string, unknown>;
		const token = `\\pancode\\gui\\${id}\\launch.ps1`;
		const tasks = Array.isArray(jump.tasks) ? jump.tasks : [];
		const matchesTask = tasks.some(
			(item) =>
				item !== null &&
				typeof item === "object" &&
				typeof (item as Record<string, unknown>).args === "string" &&
				((item as Record<string, unknown>).args as string).replaceAll("/", "\\").toLowerCase().includes(token),
		);
		const validAppId =
			typeof jump.appId === "string" &&
			(expectedMode === "win32" ? jump.appId === launcherId : isPancodeAppId(jump.appId));
		if (jump.v !== 1 || jump.owner !== owner || !validAppId || !matchesTask) return null;
		return { id, mode: expectedMode, launchSha256: sha256Hex(launchBytes) };
	} catch {
		// Unreadable, symlinked, oversized or malformed sibling files are never offered as a target.
		return null;
	}
}

async function findOtherManagedLauncher(
	guiRoot: string,
	selfId: string,
	otherMode: "win32" | "wsl",
	ownerRecord: MenuOwnerRecord,
): Promise<PreferredLauncherTarget | null> {
	if (ownerRecord.id !== selfId && ownerRecord.mode === otherMode) {
		const owned = await verifySiblingLauncher(guiRoot, ownerRecord.id, otherMode, ownerRecord);
		if (owned !== null) return owned;
	}
	let entries: string[];
	try {
		entries = (await readdir(guiRoot)).sort();
	} catch {
		return null;
	}
	for (const entry of entries) {
		if (entry === selfId || entry === ownerRecord.id || !/^[a-f0-9]{16}$/.test(entry)) continue;
		const candidate = await verifySiblingLauncher(guiRoot, entry, otherMode, ownerRecord);
		if (candidate !== null) return candidate;
	}
	return null;
}

/**
 * On first interactive start from a Windows/WSL Start Menu launcher when both native Windows and WSL installs share
 * `<local>/pancode/gui`, ask once which one the Start Menu shortcut should open next time and persist the answer in
 * `menu-owner.json` without changing the current shortcut owner.
 */
export async function offerWindowsLauncherChoice(
	options: OfferWindowsLauncherChoiceOptions,
): Promise<OfferWindowsLauncherChoiceResult> {
	let state: ManifestRead;
	try {
		state = await readManifestState(options.directory);
	} catch {
		return { status: "skipped", reason: "unreadable-manifest" };
	}
	if (state.kind !== "valid") return { status: "skipped", reason: "no-manifest" };
	const manifest = state.manifest;
	const selfMode = manifest.mode;
	const otherMode: "win32" | "wsl" = selfMode === "win32" ? "wsl" : "win32";
	const localAppDir = manifestLocalAppDir(manifest);
	const guiRoot = dirname(localAppDir);
	const selfId = basename(localAppDir);
	if (!/^[a-f0-9]{16}$/.test(selfId)) return { status: "skipped", reason: "invalid-self" };
	const selfLaunchPath = join(localAppDir, "launch.ps1");
	const recordedSelfLaunch = manifest.files.find((file) => file.path === selfLaunchPath);
	const canonicalMenuPath = join(dirname(manifest.menuPath), menuName);
	let ownerRecord: MenuOwnerRecord | null;
	let menuBytes: Buffer | null;
	let selfLaunchBytes: Buffer | null;
	try {
		[ownerRecord, menuBytes, selfLaunchBytes] = await Promise.all([
			readMenuOwner(guiRoot),
			bytes(canonicalMenuPath),
			bytes(selfLaunchPath),
		]);
	} catch {
		return { status: "skipped", reason: "unreadable-owner" };
	}
	if (
		ownerRecord === null ||
		menuBytes === null ||
		sha256Hex(menuBytes) !== ownerRecord.menuSha256 ||
		selfLaunchBytes === null ||
		recordedSelfLaunch === undefined ||
		sha256Hex(selfLaunchBytes) !== recordedSelfLaunch.sha256
	) {
		return { status: "skipped", reason: "unverified-menu" };
	}
	if (ownerRecord.preferred !== undefined) {
		return { status: "already-chosen", preferred: ownerRecord.preferred };
	}
	const selfLaunchSha256 = recordedSelfLaunch.sha256;
	const candidate = await findOtherManagedLauncher(guiRoot, selfId, otherMode, ownerRecord);
	if (candidate === null) return { status: "skipped", reason: "no-sibling" };
	const currentLabel = launcherModeLabel(selfMode);
	const otherLabel = launcherModeLabel(otherMode);
	const answer = await options.select({
		heading: [
			`PanCode is installed as both ${currentLabel} and ${otherLabel}.`,
			"This window stays open here. Which should the Start Menu shortcut open next time?",
			"Each install keeps its own sign-ins and conversations.",
		],
		choices: [
			{ label: `Keep ${currentLabel}`, hint: "current install", value: "keep" },
			{ label: `Switch to ${otherLabel}`, hint: "used next time you open PanCode", value: "switch" },
		],
		initialIndex: 0,
		backLabel: "decide later",
		clearOnExit: true,
	});
	if (answer.kind !== "selected") return { status: "deferred" };
	return withMenuOwnerLock(guiRoot, async () => {
		const [currentOwner, currentMenu] = await Promise.all([readMenuOwner(guiRoot), bytes(canonicalMenuPath)]);
		if (currentOwner === null || currentMenu === null || sha256Hex(currentMenu) !== currentOwner.menuSha256) {
			return { status: "skipped", reason: "owner-changed" };
		}
		if (currentOwner.preferred !== undefined) {
			return { status: "already-chosen", preferred: currentOwner.preferred };
		}
		let chosen: PreferredLauncherTarget;
		if (answer.value === "keep") {
			const freshSelf = await bytes(selfLaunchPath);
			if (freshSelf === null || sha256Hex(freshSelf) !== selfLaunchSha256) {
				return { status: "skipped", reason: "self-changed" };
			}
			chosen = { id: selfId, mode: selfMode, launchSha256: selfLaunchSha256 };
		} else {
			const freshSibling = await verifySiblingLauncher(guiRoot, candidate.id, otherMode, currentOwner);
			if (freshSibling === null) return { status: "skipped", reason: "candidate-gone" };
			chosen = freshSibling;
		}
		const nextRecord: MenuOwnerRecord = { ...currentOwner, preferred: chosen };
		await publish(join(guiRoot, menuOwnerFileName), `${JSON.stringify(nextRecord, null, 2)}\n`);
		options.onResult?.(
			answer.value === "switch"
				? `Next time you open PanCode from the Start Menu, it will open ${otherLabel}.`
				: `The Start Menu shortcut will keep opening ${currentLabel}.`,
		);
		return { status: "saved", choice: answer.value, preferred: chosen };
	});
}
