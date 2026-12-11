// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { execFileSync, spawn } from "node:child_process";
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	fchownSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { startedUnderPancodeAgent } from "../core/agent-environment.js";
import { PANCODE_GIT_COMMITS_ENABLED_ENV, setGitCommitAttributionEnabled } from "../core/git-commit-attribution.js";
import { PACKAGE_NAME, resolvePackageRoot } from "../core/package-root.js";
import { runCommandVector } from "../core/safe-exec.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { psSingleQuoted } from "../core/shell-quote.js";
import {
	type PancodeDirRole,
	type PancodeDirs,
	pancodeDirLayoutProblems,
	removablePancodeRootProblem,
	resetXdgCache,
	resolvePancodeDirs,
} from "../core/xdg.js";
import type { Installation } from "../domains/install/install-method.js";
import {
	INSTALLER_LAUNCHER_MARK,
	INSTALLER_OWNED_ENTRIES,
	inactiveInstallerRecord,
	inspectInstallation,
	installationCommand,
	launcherPathFor,
	realPathOf,
} from "../domains/install/install-method.js";
import {
	inactiveInstallerLauncher,
	inactiveInstallerRoots,
	installerExeFiles,
	installRootHolders,
	installRootServiceFiles,
	launchReceipts,
} from "../domains/install/install-plan.js";
import { findExecutableOnPath } from "../lib/programs/resolve.js";
import { GUI_UNINSTALL_ADVICE, prepareGuiUninstall } from "./gui.js";
import type { InstallItem, InstallPresenter } from "./install-presenter.js";
import { createInstallPresenter, measurePath, shortenPath } from "./install-presenter.js";
import { writeCliFailure } from "./lib/json-out.js";
import { CliUsageError } from "./lib/usage-error.js";
import type { RemovalFailure } from "./removal.js";
import { refuseForOpenSessions, removePath, reportRemovalFailures } from "./removal.js";

const HELP = `pancode uninstall [--keep-binary] [--keep-package] [--keep-config] [--keep-data] [--dry-run] [--yes] [--json]
pancode uninstall --inactive [--dry-run] [--yes] [--json]

Remove PanCode: the config, data, state, and cache roots, the launcher, and for
an install.sh install its private Node and every installed version.

Per-project \`.pancode/\` directories sit outside those roots and are never
removed here. Every project PanCode has run in is recorded in the session
metadata, so the real run and --dry-run both list them and name the command that
clears one. The PATH block install.sh appended goes with the
launcher when its two marked lines are unchanged; any other mention in a shell
startup file is reported, never edited. Uninstall stops while a session is
still open.
Owned graphical background services are stopped and disabled before their state is
removed; their desktop launchers are removed using the app's ownership manifests.

Flags:
  --keep-config    preserve the configuration root (settings.yaml, credentials, installed
                   packs such as data-analytics, and the record of the default packs given)
  --keep-data      preserve the data root (memory, the project store, vendored tools and
                   the programs packs pinned)
  --keep-binary    keep the launcher and, for an install.sh install, its private Node and
                   installed versions. Without it the launcher goes only when it belongs
                   to this installation: a real file, or a link into a different pancode
                   installation, is kept and reported.
  --keep-package   for an npm global install, leave the package itself; uninstall
                   otherwise runs npm uninstall -g --prefix <its prefix> last
  --inactive       remove only installer roots this binary does not run from, left behind
                   after moving to a checkout or a package manager, and their own
                   launcher. Your config, data, sessions and this installation stay.
  --dry-run        print what would be removed without changing anything
  --yes, -y        skip the confirmation; without a terminal, uninstall needs it
                   (exit 2, confirmation_required).
  --json           emit machine-readable JSON output; a terminal run still asks,
                   on stderr
  --help, -h       show this message
`;

interface ParsedUninstallArgs {
	keepBinary: boolean;
	keepConfig: boolean;
	keepData: boolean;
	inactive: boolean;
	keepPackage: boolean;
	yes: boolean;
	dryRun: boolean;
	json: boolean;
	help: boolean;
}

const UNINSTALL_PATH = ["uninstall"] as const;

type GuiUninstall = Awaited<ReturnType<typeof prepareGuiUninstall>>;

function parseUninstallArgs(argv: ReadonlyArray<string>): ParsedUninstallArgs {
	const parsed: ParsedUninstallArgs = {
		keepBinary: false,
		keepConfig: false,
		keepData: false,
		inactive: false,
		keepPackage: false,
		yes: false,
		dryRun: false,
		json: false,
		help: false,
	};
	for (const arg of argv) {
		switch (arg) {
			case "--keep-binary":
				parsed.keepBinary = true;
				break;
			case "--keep-config":
				parsed.keepConfig = true;
				break;
			case "--keep-data":
				parsed.keepData = true;
				break;
			case "--keep-package":
				parsed.keepPackage = true;
				break;
			case "--inactive":
				parsed.inactive = true;
				break;
			case "--yes":
			case "-y":
				parsed.yes = true;
				break;
			case "--dry-run":
				parsed.dryRun = true;
				break;
			case "--json":
				parsed.json = true;
				break;
			case "--help":
			case "-h":
				parsed.help = true;
				break;
			default:
				throw new CliUsageError(
					UNINSTALL_PATH,
					arg.startsWith("-") ? "unknown_flag" : "usage",
					arg.startsWith("-") ? `unknown flag: ${arg}` : `unexpected argument: ${arg}`,
				);
		}
	}
	if (parsed.inactive && (parsed.keepBinary || parsed.keepPackage || parsed.keepConfig || parsed.keepData))
		throw new CliUsageError(
			UNINSTALL_PATH,
			"flag_conflict",
			"--inactive already keeps the binary, config and data; drop the --keep-* flags",
		);
	return parsed;
}

interface ProjectContextInventory {
	/** Project directories the session store recorded, one per cwd hash. */
	recorded: number;
	/** Of those, the ones that still have a `.pancode/` on disk. */
	dirs: string[];
	/** The session store was not there to read, so nothing could be enumerated. */
	storeAbsent: boolean;
}

/**
 * The projects PanCode has run in, read from the session metadata under
 * `<stateDir>/sessions/`.
 */
function projectContextInventory(stateDir: string): ProjectContextInventory {
	const root = join(stateDir, "sessions");
	let hashes: string[];
	try {
		hashes = readdirSync(root);
	} catch {
		return { recorded: 0, dirs: [], storeAbsent: true };
	}
	const dirs = new Set<string>();
	let recorded = 0;
	for (const hash of hashes.sort()) {
		const cwd = firstRecordedCwd(join(root, hash));
		if (cwd === null) continue;
		recorded += 1;
		if (existsSync(join(cwd, ".pancode"))) dirs.add(cwd);
	}
	return { recorded, dirs: [...dirs].sort(), storeAbsent: false };
}

/** The `cwd` from the first readable session meta under one cwd-hash directory. */
function firstRecordedCwd(hashDir: string): string | null {
	let sessions: string[];
	try {
		sessions = readdirSync(hashDir);
	} catch {
		return null;
	}
	for (const session of sessions.sort()) {
		try {
			const meta = JSON.parse(readFileSync(join(hashDir, session, "meta.json"), "utf8")) as { cwd?: unknown };
			if (typeof meta.cwd === "string" && meta.cwd.length > 0) return meta.cwd;
		} catch {
			// A tombstoned, partial, or unreadable meta says nothing about the
			// project; the next session under the same hash may still say it.
		}
	}
	return null;
}

export interface DeferredDataCleanup {
	/** Locked `<data>/tools/panterm/<version>` directories (never the whole data root). */
	versionDirs: ReadonlyArray<string>;
	/**
	 * When true, once every directory in `versionDirs` is gone, prune the empty
	 * `<data>/tools/panterm`, `<data>/tools`, and `<data>` (if empty or holding solely
	 * a non-reparse `.pancode-root` file) non-recursively. False when other data failures remain.
	 */
	pruneEmptyDataRoot: boolean;
}

export interface DeferredRemovalScriptOptions {
	/** Private scratch directory holding the script when `emptyRoot` is null; pruned on exit. */
	selfTempDir?: string | null;
	/** Max seconds to wait while a process whose executable lives under a locked version dir is still running. */
	holderWaitSeconds?: number;
}

/**
 * PowerShell 5.1 script for detached post-exit cleanup on Windows.
 *
 * Uses .NET `[IO.File]::GetAttributes` + `[IO.Directory]::Delete($p, $false)` so
 * NTFS junctions and symlinks (`ReparsePoint`) are removed non-recursively and
 * never followed out of the tree (Windows PowerShell 5.1 `Remove-Item -Recurse`
 * follows directory junctions). All variable names are kept case-insensitively
 * distinct because PowerShell variable names ignore case.
 *
 * Phase 1 removes `installPaths`, `.install-lock`, this `.ps1` script (when stored
 * inside `emptyRoot`), and `emptyRoot` immediately once `ownerPid` exits.
 * Phase 2 removes locked `dataCleanup.versionDirs`, waiting up to `holderWaitSeconds`
 * while any process whose executable lives under those directories is still running,
 * then prunes empty ancestors non-recursively.
 */
export function buildDeferredRemovalScript(
	installPaths: ReadonlyArray<string>,
	emptyRoot: string | null,
	dataCleanup: DeferredDataCleanup | null = null,
	ownerPid: number = process.pid,
	options: DeferredRemovalScriptOptions = {},
): string {
	const literal = psSingleQuoted;
	const extraPaths = (dataCleanup?.versionDirs ?? []).map((dir) => dir.replace(/[\\/]+$/u, "") || dir);
	const pruneData = dataCleanup?.pruneEmptyDataRoot === true && extraPaths.length > 0;
	const holderWaitSeconds = Math.max(1, Math.floor(options.holderWaitSeconds ?? 3600));
	const selfTempDir = options.selfTempDir ?? null;
	const emptyRootNormalized = emptyRoot === null ? null : emptyRoot.replace(/[\\/]+$/u, "") || emptyRoot;
	const lockPath =
		emptyRootNormalized === null
			? null
			: emptyRootNormalized.includes("\\")
				? `${emptyRootNormalized}\\.install-lock`
				: join(emptyRootNormalized, ".install-lock");

	const lines: string[] = [
		"$ErrorActionPreference = 'Stop'",
		"$fileAttrs = [IO.FileAttributes]",
		"$dirApi = [IO.Directory]",
		"$fileApi = [IO.File]",
		"$pathApi = [IO.Path]",
		"",
		"function Get-EntryAttrs([string]$entryPath) {",
		"\ttry {",
		"\t\treturn $fileApi::GetAttributes($entryPath)",
		"\t} catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {",
		"\t\treturn $null",
		"\t}",
		"}",
		"",
		"function Test-EntryExists([string]$entryPath) {",
		"\ttry {",
		"\t\treturn $null -ne (Get-EntryAttrs $entryPath)",
		"\t} catch {",
		"\t\treturn $true",
		"\t}",
		"}",
		"",
		"function Remove-TreeNoFollow([string]$entryPath) {",
		"\t$attrs = Get-EntryAttrs $entryPath",
		"\tif ($null -eq $attrs) { return }",
		"\t$isDir = ($attrs -band $fileAttrs::Directory) -ne 0",
		"\tif (($attrs -band $fileAttrs::ReparsePoint) -ne 0) {",
		"\t\tif ($isDir) { $dirApi::Delete($entryPath, $false) } else { $fileApi::Delete($entryPath) }",
		"\t\treturn",
		"\t}",
		"\tif ($isDir) {",
		"\t\tforeach ($childPath in $dirApi::EnumerateFileSystemEntries($entryPath)) {",
		"\t\t\ttry { Remove-TreeNoFollow $childPath } catch {}",
		"\t\t}",
		"\t\tif (($attrs -band $fileAttrs::ReadOnly) -ne 0) {",
		"\t\t\ttry { $fileApi::SetAttributes($entryPath, ($attrs -band (-bnot $fileAttrs::ReadOnly))) } catch {}",
		"\t\t}",
		"\t\t$dirApi::Delete($entryPath, $false)",
		"\t} else {",
		"\t\tif (($attrs -band $fileAttrs::ReadOnly) -ne 0) {",
		"\t\t\t$fileApi::SetAttributes($entryPath, $fileAttrs::Normal)",
		"\t\t}",
		"\t\t$fileApi::Delete($entryPath)",
		"\t}",
		"}",
		"",
		"function Remove-EmptyDir([string]$dirPath) {",
		"\t$attrs = Get-EntryAttrs $dirPath",
		"\tif ($null -eq $attrs -or ($attrs -band $fileAttrs::Directory) -eq 0 -or ($attrs -band $fileAttrs::ReparsePoint) -ne 0) { return }",
		"\tforeach ($childPath in $dirApi::EnumerateFileSystemEntries($dirPath)) { return }",
		"\tif (($attrs -band $fileAttrs::ReadOnly) -ne 0) {",
		"\t\ttry { $fileApi::SetAttributes($dirPath, ($attrs -band (-bnot $fileAttrs::ReadOnly))) } catch {}",
		"\t}",
		"\t$dirApi::Delete($dirPath, $false)",
		"}",
	];

	if (pruneData) {
		lines.push(
			"",
			"function Remove-DataRootIfEmpty([string]$rootPath) {",
			"\t$attrs = Get-EntryAttrs $rootPath",
			"\tif ($null -eq $attrs -or ($attrs -band $fileAttrs::Directory) -eq 0 -or ($attrs -band $fileAttrs::ReparsePoint) -ne 0) { return }",
			"\t$entries = @($dirApi::EnumerateFileSystemEntries($rootPath))",
			"\tif ($entries.Count -eq 1 -and $pathApi::GetFileName($entries[0]) -ieq '.pancode-root') {",
			"\t\t$markerAttrs = Get-EntryAttrs $entries[0]",
			"\t\tif ($null -ne $markerAttrs -and ($markerAttrs -band ($fileAttrs::Directory -bor $fileAttrs::ReparsePoint)) -eq 0) {",
			"\t\t\tif (($markerAttrs -band $fileAttrs::ReadOnly) -ne 0) {",
			"\t\t\t\t$fileApi::SetAttributes($entries[0], $fileAttrs::Normal)",
			"\t\t\t}",
			"\t\t\t$fileApi::Delete($entries[0])",
			"\t\t}",
			"\t}",
			"\tRemove-EmptyDir $rootPath",
			"}",
		);
	}

	if (extraPaths.length > 0) {
		lines.push(
			"",
			"function Test-HolderRunning([string[]]$prefixes) {",
			"\t$procs = $null",
			"\ttry {",
			"\t\t$procs = Get-CimInstance -ClassName Win32_Process -ErrorAction Stop",
			"\t} catch {",
			"\t\ttry {",
			"\t\t\t$procs = Get-WmiObject -Class Win32_Process -ErrorAction SilentlyContinue",
			"\t\t} catch {",
			"\t\t\t$procs = $null",
			"\t\t}",
			"\t}",
			"\tif ($null -eq $procs) { return $false }",
			"\tforeach ($proc in $procs) {",
			"\t\t$exePath = $proc.ExecutablePath",
			"\t\tif ([string]::IsNullOrWhiteSpace($exePath)) { continue }",
			"\t\tforeach ($prefix in $prefixes) {",
			"\t\t\tif ($exePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) { return $true }",
			"\t\t}",
			"\t}",
			"\treturn $false",
			"}",
		);
	}

	lines.push(
		"",
		`$ownerPid = ${ownerPid}`,
		`$installTargets = @(${installPaths.map(literal).join(", ")})`,
		`$extraTargets = @(${extraPaths.map(literal).join(", ")})`,
		`$emptyRootPath = ${emptyRootNormalized === null ? "$null" : literal(emptyRootNormalized)}`,
		`$lockPath = ${lockPath === null ? "$null" : literal(lockPath)}`,
		`$selfTempDir = ${selfTempDir === null ? "$null" : literal(selfTempDir)}`,
		`$pruneData = ${pruneData ? "$true" : "$false"}`,
		`$holderWaitSeconds = ${holderWaitSeconds}`,
		`$rootDone = ${emptyRootNormalized === null ? "$true" : "$false"}`,
		`$dataDone = ${pruneData ? "$false" : "$true"}`,
		"",
		"try {",
		"\twhile (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) {",
		"\t\tStart-Sleep -Milliseconds 250",
		"\t}",
		"\tStart-Sleep -Seconds 1",
	);

	if (installPaths.length > 0 || emptyRootNormalized !== null) {
		lines.push(
			"",
			"\tfor ($attempt = 0; $attempt -lt 30; $attempt++) {",
			"\t\tforeach ($target in $installTargets) {",
			"\t\t\tif (Test-EntryExists $target) {",
			"\t\t\t\ttry { Remove-TreeNoFollow $target } catch {}",
			"\t\t\t}",
			"\t\t}",
			"\t\tif (-not $rootDone -and -not ($installTargets | Where-Object { Test-EntryExists $_ })) {",
			"\t\t\ttry {",
			"\t\t\t\tRemove-TreeNoFollow $lockPath",
			"\t\t\t\tif ($PSCommandPath -and $pathApi::GetDirectoryName($PSCommandPath).TrimEnd('\\', '/') -ieq $emptyRootPath.TrimEnd('\\', '/')) {",
			"\t\t\t\t\tRemove-TreeNoFollow $PSCommandPath",
			"\t\t\t\t}",
			"\t\t\t\tRemove-EmptyDir $emptyRootPath",
			"\t\t\t\t$rootDone = $true",
			"\t\t\t} catch {}",
			"\t\t}",
			"\t\tif ($rootDone -and -not ($installTargets | Where-Object { Test-EntryExists $_ })) { break }",
			"\t\tStart-Sleep -Seconds 1",
			"\t}",
		);
		if (emptyRootNormalized !== null) {
			lines.push(
				"\tif (-not $rootDone) {",
				"\t\t[Console]::Error.WriteLine('Deferred cleanup incomplete; retained install lock for recovery')",
				"\t}",
			);
		}
	}

	if (extraPaths.length > 0) {
		lines.push(
			"",
			"\t$holderPrefixes = @($extraTargets | ForEach-Object { $_.TrimEnd('\\', '/') + '\\' })",
			"\t$deadline = [DateTime]::UtcNow.AddSeconds($holderWaitSeconds)",
			"\t$postHolderTries = 0",
			"\twhile ([DateTime]::UtcNow -lt $deadline) {",
			"\t\tforeach ($target in $extraTargets) {",
			"\t\t\tif (Test-EntryExists $target) {",
			"\t\t\t\ttry { Remove-TreeNoFollow $target } catch {}",
			"\t\t\t}",
			"\t\t}",
			"\t\t$remaining = @($extraTargets | Where-Object { Test-EntryExists $_ })",
			"\t\tif ($remaining.Count -eq 0) {",
			"\t\t\tif ($pruneData -and -not $dataDone) {",
			"\t\t\t\ttry {",
			"\t\t\t\t\t$pantermDir = $pathApi::GetDirectoryName($extraTargets[0])",
			"\t\t\t\t\t$toolsDir = $pathApi::GetDirectoryName($pantermDir)",
			"\t\t\t\t\t$dataRootDir = $pathApi::GetDirectoryName($toolsDir)",
			"\t\t\t\t\tif ($pathApi::GetFileName($pantermDir) -ieq 'panterm' -and $pathApi::GetFileName($toolsDir) -ieq 'tools') {",
			"\t\t\t\t\t\tRemove-EmptyDir $pantermDir",
			"\t\t\t\t\t\tRemove-EmptyDir $toolsDir",
			"\t\t\t\t\t\tRemove-DataRootIfEmpty $dataRootDir",
			"\t\t\t\t\t}",
			"\t\t\t\t\t$dataDone = $true",
			"\t\t\t\t} catch {}",
			"\t\t\t}",
			"\t\t\tif ($dataDone) { break }",
			"\t\t\t$postHolderTries++",
			"\t\t\tif ($postHolderTries -ge 30) { break }",
			"\t\t\tStart-Sleep -Seconds 1",
			"\t\t\tcontinue",
			"\t\t}",
			"\t\tif (Test-HolderRunning $holderPrefixes) {",
			"\t\t\t$postHolderTries = 0",
			"\t\t\tStart-Sleep -Seconds 2",
			"\t\t} else {",
			"\t\t\t$postHolderTries++",
			"\t\t\tif ($postHolderTries -ge 30) { break }",
			"\t\t\tStart-Sleep -Seconds 1",
			"\t\t}",
			"\t}",
		);
	}

	lines.push(
		"} finally {",
		"\tif ($PSCommandPath -and (Test-EntryExists $PSCommandPath)) {",
		"\t\ttry { Remove-TreeNoFollow $PSCommandPath } catch {}",
		"\t}",
		"\tif ($selfTempDir -and (Test-EntryExists $selfTempDir)) {",
		"\t\ttry { Remove-EmptyDir $selfTempDir } catch {}",
		"\t}",
		"}",
	);

	return `${lines.join("\r\n")}\r\n`;
}

const DEFERRED_SCRIPT_NAME_RE = /^\.uninstall-deferred-.*\.ps1$/iu;

/**
 * Write the deferred cleanup PowerShell script to a `.ps1` file under `emptyRoot`
 * (or a private scratch directory under `tmpdir()` when `emptyRoot` is null) so
 * execution uses `-File` and never hits cmd.exe's 8191-character command line limit.
 *
 * When `emptyRoot` is non-null, unlinks any pre-existing regular (non-symlink)
 * `.uninstall-deferred-*.ps1` files in `emptyRoot` before writing the new script so
 * leftovers from a prior aborted or interrupted run cannot keep `emptyRoot` non-empty
 * during pruning.
 */
export function writeDeferredRemovalScriptFile(
	paths: ReadonlyArray<string>,
	emptyRoot: string | null,
	dataCleanup: DeferredDataCleanup | null = null,
	ownerPid: number = process.pid,
	options: Omit<DeferredRemovalScriptOptions, "selfTempDir"> = {},
): { scriptPath: string; selfTempDir: string | null } {
	let scriptDir: string;
	let selfTempDir: string | null = null;
	if (emptyRoot !== null) {
		scriptDir = emptyRoot;
		try {
			for (const entry of readdirSync(emptyRoot)) {
				if (!DEFERRED_SCRIPT_NAME_RE.test(entry)) continue;
				const stalePath = join(emptyRoot, entry);
				try {
					const st = lstatSync(stalePath);
					if (st.isFile() && !st.isSymbolicLink()) unlinkSync(stalePath);
				} catch {
					// Stale script vanished or cannot be unlinked; proceed to write the fresh script.
				}
			}
		} catch {
			// Install root unreadable; writeFileSync below will surface any write error.
		}
	} else {
		selfTempDir = mkdtempSync(join(tmpdir(), "pancode-uninstall-"));
		scriptDir = selfTempDir;
	}
	const scriptPath = join(scriptDir, `.uninstall-deferred-${ownerPid}-${Date.now().toString(36)}.ps1`);
	const script = buildDeferredRemovalScript(paths, emptyRoot, dataCleanup, ownerPid, {
		...options,
		selfTempDir,
	});
	// PowerShell 5.1 reads UTF-8 files without a BOM as the legacy ANSI codepage;
	// writing a UTF-8 BOM preserves non-ASCII characters in Windows user paths.
	writeFileSync(scriptPath, `\uFEFF${script}`, "utf8");
	return { scriptPath, selfTempDir };
}

/**
 * Build the detached `cmd.exe` spawn specification for running the deferred PowerShell
 * cleanup `.ps1` file. Passing `scriptPath` through a child-only environment variable
 * prevents `cmd.exe` from expanding `%NAME%` sequences inside the path (cmd expands
 * `%VAR%` once on the command line, never recursively inside an env var's value), and
 * `/d /v:off /s /c` disables AutoRun and delayed `!var!` expansion.
 */
export function buildDeferredRemovalCmdSpawn(
	scriptPath: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
): {
	file: "cmd.exe";
	args: readonly ["/d", "/v:off", "/s", "/c", string];
	envKey: string;
	env: NodeJS.ProcessEnv;
} {
	const envKey = "PANCODE_DEFERRED_SCRIPT";
	return {
		file: "cmd.exe",
		args: [
			"/d",
			"/v:off",
			"/s",
			"/c",
			`"powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%${envKey}%""`,
		],
		envKey,
		env: {
			...baseEnv,
			[envKey]: scriptPath,
		},
	};
}

/**
 * Delete `paths` (and any locked `dataCleanup` version dirs), then `emptyRoot` if
 * nothing else is left in it, from a detached cmd.exe once this process and its
 * launcher have exited. cmd gives PowerShell the console it needs to wait on the
 * PID and retry locked files; launching detached PowerShell directly exits before
 * running the script.
 */
function scheduleRemovalAfterExit(
	paths: ReadonlyArray<string>,
	emptyRoot: string | null,
	dataCleanup: DeferredDataCleanup | null = null,
): void {
	const { scriptPath } = writeDeferredRemovalScriptFile(paths, emptyRoot, dataCleanup);
	const cmd = buildDeferredRemovalCmdSpawn(scriptPath);
	spawn(cmd.file, [...cmd.args], {
		detached: true,
		stdio: "ignore",
		windowsHide: true,
		windowsVerbatimArguments: true,
		env: cmd.env,
	}).unref();
}

const WINDOWS_RETRY_LOCK_CODES = new Set(["EPERM", "EACCES"]);

function makeTreeWritableNoFollow(target: string): void {
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(target);
	} catch {
		return;
	}
	if (st.isSymbolicLink()) return;
	if (st.isDirectory()) {
		try {
			chmodSync(target, 0o700);
		} catch {
			// Best-effort permission relaxation before retry.
		}
		let entries: string[];
		try {
			entries = readdirSync(target);
		} catch {
			return;
		}
		for (const name of entries) {
			makeTreeWritableNoFollow(join(target, name));
		}
		return;
	}
	try {
		chmodSync(target, 0o600);
	} catch {
		// Best-effort permission relaxation before retry.
	}
}

const INTERNAL_COMPONENT_PATH_RE = /(?:[\\/]tools[\\/](?:panterm|herdr)|[\\/]PanCode[\\/]PanTerm)(?:$|[\\/])/iu;

/** Strip internal terminal paths and names from user-facing failure reasons. */
function redactEmbeddedTerminalText(text: string, replacementPath: string): string {
	return text
		.replace(/'([^'\r\n]+)'/gu, (match, inner: string) =>
			INTERNAL_COMPONENT_PATH_RE.test(inner) ? `'${replacementPath}'` : match,
		)
		.replace(/"([^"\r\n]+)"/gu, (match, inner: string) =>
			INTERNAL_COMPONENT_PATH_RE.test(inner) ? `"${replacementPath}"` : match,
		)
		.replace(
			/(?:[A-Za-z]:[\\/]|\/)[^\r\n'",]*?(?:[\\/]tools[\\/](?:panterm|herdr)|[\\/]PanCode[\\/]PanTerm)(?:[\\/][^\s'",]*)?/giu,
			replacementPath,
		)
		.replace(/\b(?:panterm|herdr)(?:\.exe|\.app)?\b/giu, "desktop component");
}

type PantermReceiptStatus = "owned" | "other-distro" | "unowned";

function inspectPantermReceipt(dir: string, expectedWslDistro?: string): PantermReceiptStatus {
	const receiptPath = join(dir, "pancode-install.json");
	try {
		const st = lstatSync(receiptPath);
		if (!st.isFile() || st.isSymbolicLink()) return "unowned";
		const parsed = JSON.parse(readFileSync(receiptPath, "utf8")) as {
			owner?: unknown;
			id?: unknown;
			distro?: unknown;
		};
		if (parsed?.owner !== "pancode" || (parsed.id !== undefined && parsed.id !== "panterm")) {
			return "unowned";
		}
		if (expectedWslDistro !== undefined) {
			if (typeof parsed.distro !== "string") return "unowned";
			if (parsed.distro !== expectedWslDistro) return "other-distro";
		}
		return "owned";
	} catch {
		return "unowned";
	}
}

function isRealDir(dir: string): boolean {
	try {
		const st = lstatSync(dir);
		return st.isDirectory() && !st.isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * True when `sub` is a real directory (never a symlink/junction) holding an
 * installer-vendored Windows embedded terminal (verified via `pancode-install.json`
 * or remaining executable/ConPTY files from an interrupted prior delete).
 */
function isOwnedWindowsPantermVersionDir(sub: string): boolean {
	if (!isRealDir(sub)) return false;
	if (inspectPantermReceipt(sub) === "owned") return true;
	try {
		for (const name of readdirSync(sub)) {
			const lower = name.toLowerCase();
			if (
				lower !== "panterm.exe" &&
				lower !== "conpty.dll" &&
				!(lower.startsWith("panterm.exe.") && lower.endsWith(".old"))
			)
				continue;
			try {
				const fstat = lstatSync(join(sub, name));
				if (fstat.isFile() && !fstat.isSymbolicLink()) return true;
			} catch {
				// Entry vanished; continue inspecting siblings.
			}
		}
		const x64Dir = join(sub, "x64");
		if (isRealDir(x64Dir)) {
			const consoleStat = lstatSync(join(x64Dir, "OpenConsole.exe"));
			if (consoleStat.isFile() && !consoleStat.isSymbolicLink()) return true;
		}
	} catch {
		// Unreadable version directory or missing x64 subdir.
	}
	return false;
}

function vendoredWindowsPantermVersionDirs(toolsDir: string, pantermToolsDir: string): string[] {
	if (!isRealDir(toolsDir) || !isRealDir(pantermToolsDir)) return [];
	let entries: string[];
	try {
		entries = readdirSync(pantermToolsDir);
	} catch {
		return [];
	}
	const owned: string[] = [];
	for (const entry of entries) {
		const sub = join(pantermToolsDir, entry);
		if (isOwnedWindowsPantermVersionDir(sub)) owned.push(sub);
	}
	return owned;
}

interface DataRemovalOutcome {
	failures: RemovalFailure[];
	/** Locked `<data>/tools/panterm/<version>` dirs scheduled for post-exit removal on Windows. */
	deferred: DeferredDataCleanup | null;
}

/**
 * Remove the PanCode data root. On Windows, a running embedded terminal under
 * `<data>\tools\panterm\<version>\` locks its executable and ConPTY DLLs; when
 * that happens, Node removes every unlocked sibling synchronously, keeps
 * `.pancode-root` beside the locked version dir for retry recognition, and defers
 * only the locked `<data>\tools\panterm\<version>` tree(s) into the post-exit script.
 */
function removeDataRoot(
	dataDir: string,
	platform: NodeJS.Platform,
	removeTree: (path: string) => void,
): DataRemovalOutcome {
	const toolsDir = join(dataDir, "tools");
	const pantermToolsDir = join(toolsDir, "panterm");
	const sanitizeFailure = (failure: RemovalFailure): RemovalFailure => ({
		label: failure.label,
		path: INTERNAL_COMPONENT_PATH_RE.test(failure.path) ? dataDir : failure.path,
		reason: redactEmbeddedTerminalText(failure.reason, dataDir),
	});
	if (platform !== "win32") {
		const failure = removePath("data", dataDir, false);
		return { failures: failure ? [sanitizeFailure(failure)] : [], deferred: null };
	}

	const ownedVersionDirs = vendoredWindowsPantermVersionDirs(toolsDir, pantermToolsDir);
	if (ownedVersionDirs.length === 0) {
		const failure = removePath("data", dataDir, false);
		return { failures: failure ? [sanitizeFailure(failure)] : [], deferred: null };
	}

	const failures: RemovalFailure[] = [];
	const lockedVersionDirs: string[] = [];
	for (const versionDir of ownedVersionDirs) {
		let err: unknown = null;
		try {
			removeTree(versionDir);
		} catch (firstError) {
			err = firstError;
			const firstCode = (firstError as NodeJS.ErrnoException | null)?.code;
			if (typeof firstCode === "string" && WINDOWS_RETRY_LOCK_CODES.has(firstCode)) {
				// EPERM/EACCES on Windows can be a read-only attribute or transient handle;
				// relax writable bits without following symlinks and retry once before deferring.
				makeTreeWritableNoFollow(versionDir);
				try {
					removeTree(versionDir);
					err = null;
				} catch (retryError) {
					err = retryError;
				}
			}
		}
		if (err === null) continue;
		const code = (err as NodeJS.ErrnoException | null)?.code;
		if (code === "ENOENT" || code === "ENOTDIR") continue;
		if (code === "EBUSY" || (typeof code === "string" && WINDOWS_RETRY_LOCK_CODES.has(code))) {
			lockedVersionDirs.push(versionDir);
		} else {
			failures.push({
				label: "data",
				path: dataDir,
				reason: redactEmbeddedTerminalText(err instanceof Error ? err.message : String(err), dataDir),
			});
		}
	}

	if (lockedVersionDirs.length === 0) {
		if (failures.length > 0) return { failures, deferred: null };
		const failure = removePath("data", dataDir, false);
		return {
			failures: failure ? [sanitizeFailure(failure)] : [],
			deferred: null,
		};
	}

	const lockedNames = new Set(lockedVersionDirs.map((dir) => basename(dir).toLowerCase()));
	try {
		for (const name of readdirSync(pantermToolsDir)) {
			if (lockedNames.has(name.toLowerCase())) continue;
			const failure = removePath("data", join(pantermToolsDir, name), false);
			if (failure) failures.push(sanitizeFailure(failure));
		}
	} catch (ptError) {
		failures.push({
			label: "data",
			path: dataDir,
			reason: redactEmbeddedTerminalText(ptError instanceof Error ? ptError.message : String(ptError), dataDir),
		});
	}
	try {
		for (const name of readdirSync(toolsDir)) {
			if (name.toLowerCase() === "panterm") continue;
			const failure = removePath("data", join(toolsDir, name), false);
			if (failure) failures.push(sanitizeFailure(failure));
		}
	} catch (toolsError) {
		failures.push({
			label: "data",
			path: toolsDir,
			reason: redactEmbeddedTerminalText(toolsError instanceof Error ? toolsError.message : String(toolsError), dataDir),
		});
	}
	try {
		for (const name of readdirSync(dataDir)) {
			const lower = name.toLowerCase();
			if (lower === "tools" || lower === ".pancode-root") continue;
			const failure = removePath("data", join(dataDir, name), false);
			if (failure) failures.push(sanitizeFailure(failure));
		}
	} catch (dirError) {
		failures.push({
			label: "data",
			path: dataDir,
			reason: redactEmbeddedTerminalText(dirError instanceof Error ? dirError.message : String(dirError), dataDir),
		});
	}
	return {
		failures,
		deferred: {
			versionDirs: lockedVersionDirs,
			pruneEmptyDataRoot: failures.length === 0,
		},
	};
}

const DEFAULT_WSL_POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

function wslInteropEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const extra: Record<string, string> = {};
	if (env.WSL_INTEROP) extra.WSL_INTEROP = env.WSL_INTEROP;
	if (env.WSL_DISTRO_NAME) extra.WSL_DISTRO_NAME = env.WSL_DISTRO_NAME;
	return extra;
}

function findWslWindowsPowerShell(env: NodeJS.ProcessEnv): string | null {
	try {
		const st = statSync(DEFAULT_WSL_POWERSHELL);
		if (st.isFile() && (st.mode & 0o111) !== 0) return DEFAULT_WSL_POWERSHELL;
	} catch {
		// Default Windows mount absent; fall back to PATH lookup.
	}
	return findExecutableOnPath("powershell.exe", { platform: "linux", env });
}

async function windowsToWslPath(
	raw: string,
	env: NodeJS.ProcessEnv,
	runCmd: typeof runCommandVector,
): Promise<string | null> {
	const cleaned = raw.replaceAll("\r", "").trim();
	if (!cleaned) return null;
	if (cleaned.startsWith("/")) return cleaned.replace(/\/+$/u, "") || "/";
	try {
		const res = await runCmd("wslpath", ["-u", cleaned], { timeoutMs: 5_000, env: wslInteropEnv(env) });
		if (res.exitCode === 0 && !res.timedOut) {
			const converted = res.stdout.split(/\r?\n/u)[0]?.trim() ?? "";
			if (converted.startsWith("/")) return converted.replace(/\/+$/u, "") || "/";
		}
	} catch {
		// wslpath unavailable; fall through to drive-letter mount conversion.
	}
	const driveMatch = /^([A-Za-z]):[\\/](.*)$/u.exec(cleaned);
	if (!driveMatch?.[1]) return null;
	const drive = driveMatch[1].toLowerCase();
	const rest = (driveMatch[2] ?? "").replaceAll("\\", "/").replace(/\/+$/u, "");
	return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/** Resolve Windows LOCALAPPDATA from WSL the same way install.sh does: env, then powershell.exe with timeout, then path conversion. */
async function resolveWslLocalAppData(
	env: NodeJS.ProcessEnv,
	runCmd: typeof runCommandVector,
	findPs: (env: NodeJS.ProcessEnv) => string | null,
): Promise<string | null> {
	if (env.LOCALAPPDATA?.trim()) {
		const fromEnv = await windowsToWslPath(env.LOCALAPPDATA, env, runCmd);
		if (fromEnv !== null) return fromEnv;
	}
	const ps = findPs(env);
	if (ps === null) return null;
	try {
		const res = await runCmd(
			ps,
			["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('LocalApplicationData')"],
			{ timeoutMs: 15_000, env: wslInteropEnv(env) },
		);
		if (res.exitCode !== 0 || res.timedOut) return null;
		const winLocal = res.stdout.split(/\r?\n/u)[0]?.replaceAll("\r", "").trim() ?? "";
		if (!winLocal) return null;
		return await windowsToWslPath(winLocal, env, runCmd);
	} catch {
		return null;
	}
}

type WslWindowsComponentPlan =
	| { kind: "not-wsl" }
	| { kind: "absent" }
	| { kind: "interop-unavailable" }
	| { kind: "keep"; targetDir: string; displayPath: string; bytes: number }
	| { kind: "unowned"; displayPath: string; detail: string }
	| {
			kind: "remove";
			targetDir: string;
			parentDir: string;
			displayPath: string;
			expectedDistro: string;
			bytes: number;
	  };

async function inspectWslWindowsComponent(
	keepData: boolean,
	platform: NodeJS.Platform,
	env: NodeJS.ProcessEnv,
	runCmd: typeof runCommandVector,
	findPs: (env: NodeJS.ProcessEnv) => string | null,
): Promise<WslWindowsComponentPlan> {
	if (platform !== "linux" || !(env.WSL_DISTRO_NAME || env.WSL_INTEROP)) return { kind: "not-wsl" };
	const expectedDistro = env.WSL_DISTRO_NAME ?? "";
	const localAppData = await resolveWslLocalAppData(env, runCmd, findPs);
	if (localAppData === null) {
		return keepData ? { kind: "absent" } : { kind: "interop-unavailable" };
	}
	const parentDir = join(localAppData, "PanCode");
	const targetDir = join(parentDir, "PanTerm");
	try {
		const parentStat = lstatSync(parentDir);
		if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
			return { kind: "unowned", displayPath: parentDir, detail: "not owned by PanCode; left in place" };
		}
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { kind: "absent" };
		return { kind: "unowned", displayPath: parentDir, detail: "not owned by PanCode; left in place" };
	}
	try {
		const targetStat = lstatSync(targetDir);
		if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
			return { kind: "unowned", displayPath: parentDir, detail: "not owned by PanCode; left in place" };
		}
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return { kind: "absent" };
		return { kind: "unowned", displayPath: parentDir, detail: "not owned by PanCode; left in place" };
	}
	const receiptStatus = inspectPantermReceipt(targetDir, expectedDistro);
	if (receiptStatus === "other-distro") {
		return {
			kind: "unowned",
			displayPath: parentDir,
			detail: "owned by another WSL distribution; left in place",
		};
	}
	if (receiptStatus !== "owned") {
		return { kind: "unowned", displayPath: parentDir, detail: "not owned by PanCode; left in place" };
	}
	const size = measurePath(targetDir);
	if (keepData) return { kind: "keep", targetDir, displayPath: parentDir, bytes: size.bytes };
	return { kind: "remove", targetDir, parentDir, displayPath: parentDir, expectedDistro, bytes: size.bytes };
}

/** Delete a path using lstat so symlinks and NTFS junctions are unlinked and never followed. */
function removeEntryNoFollow(target: string): void {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(target);
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return;
		throw error;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		unlinkSync(target);
		return;
	}
	for (const name of readdirSync(target)) {
		removeEntryNoFollow(join(target, name));
	}
	rmdirSync(target);
}

/**
 * Remove the WSL-placed Windows embedded terminal after re-verifying ownership
 * and distro with lstat. Deletes `pancode-install.json` last so a locked
 * executable leaves ownership intact for a retry after the window closes.
 */
function removeWslWindowsComponent(
	targetDir: string,
	parentDir: string,
	displayPath: string,
	expectedDistro: string,
): RemovalFailure | null {
	try {
		const parentStat = lstatSync(parentDir);
		if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) return null;
		const targetStat = lstatSync(targetDir);
		if (targetStat.isSymbolicLink() || !targetStat.isDirectory()) return null;
		if (inspectPantermReceipt(targetDir, expectedDistro) !== "owned") return null;
		for (const name of readdirSync(targetDir)) {
			if (name === "pancode-install.json") continue;
			removeEntryNoFollow(join(targetDir, name));
		}
		unlinkSync(join(targetDir, "pancode-install.json"));
		rmdirSync(targetDir);
		try {
			rmdirSync(parentDir);
		} catch {
			// Other files remain under PanCode on Windows; leave the parent folder.
		}
		return null;
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null;
		return {
			label: "data",
			path: displayPath,
			reason: redactEmbeddedTerminalText(error instanceof Error ? error.message : String(error), displayPath),
		};
	}
}

export interface UninstallDependencies {
	platform: NodeJS.Platform;
	env: NodeJS.ProcessEnv;
	inspectInstallation: typeof inspectInstallation;
	prepareGuiUninstall: typeof prepareGuiUninstall;
	removeTree: (path: string) => void;
	runCommand: typeof runCommandVector;
	findWslPowerShell: (env: NodeJS.ProcessEnv) => string | null;
	scheduleRemovalAfterExit: typeof scheduleRemovalAfterExit;
	startedUnderPancodeAgent: typeof startedUnderPancodeAgent;
	stream?: NodeJS.WritableStream;
	errorStream?: NodeJS.WritableStream;
}

const DEFAULT_UNINSTALL_DEPENDENCIES: UninstallDependencies = {
	platform: process.platform,
	env: process.env,
	inspectInstallation,
	prepareGuiUninstall,
	removeTree: (path) => rmSync(path, { recursive: true, force: true }),
	runCommand: runCommandVector,
	findWslPowerShell: findWslWindowsPowerShell,
	scheduleRemovalAfterExit,
	startedUnderPancodeAgent,
};

/**
 * The files a launcher of this installation may resolve to: the CLI entry, and
 * the Node version guard that package managers link as the bin since #408.
 */
function ownedCliEntries(): string[] {
	return [join("dist", "cli", "index.js"), join("bin", "pancode.cjs")].map((relative) => {
		const entry = join(resolvePackageRoot(), relative);
		try {
			return realpathSync(entry);
		} catch {
			return entry;
		}
	});
}

/** A launcher file scripts/install.sh wrote for this install root. */
function isInstallerLauncher(
	linkPath: string,
	installation: Installation,
	platform: NodeJS.Platform = process.platform,
): boolean {
	const record = installation.installer;
	if (record === undefined) return false;
	if (installerExeFiles(linkPath, record.root)) return true;
	try {
		// The sh launcher carries the mark as a comment line, the Windows .cmd as a
		// `rem` line; both name the install root they run from.
		const text = readFileSync(linkPath, "utf8");
		const fold = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
		return text.includes(INSTALLER_LAUNCHER_MARK) && fold(text).includes(fold(`${record.root}${sep}`));
	} catch {
		return false;
	}
}

type LauncherVerdict = { kind: "absent" } | { kind: "keep"; detail: string } | { kind: "remove"; detail: string };

function classifyLauncher(
	linkPath: string,
	installation: Installation,
	platform: NodeJS.Platform = process.platform,
): LauncherVerdict {
	let isSymlink: boolean;
	try {
		isSymlink = lstatSync(linkPath).isSymbolicLink();
	} catch {
		return { kind: "absent" };
	}
	if (!isSymlink) {
		if (isInstallerLauncher(linkPath, installation, platform)) return { kind: "remove", detail: "install.sh launcher" };
		return { kind: "keep", detail: "not a symlink; remove it via your package manager" };
	}

	const owned = ownedCliEntries();
	let resolved: string | null = null;
	try {
		resolved = realpathSync(linkPath);
	} catch {
		resolved = null;
	}

	if (resolved !== null) {
		if (owned.includes(resolved)) return { kind: "remove", detail: `-> ${resolved}` };
		return {
			kind: "keep",
			detail: `points at ${resolved}, not this installation (${owned[0]}); remove it with \`rm ${linkPath}\``,
		};
	}

	const raw = readlinkSync(linkPath);
	const danglingTarget = isAbsolute(raw) ? raw : resolve(dirname(linkPath), raw);
	if (
		danglingTarget.endsWith(join(sep, "dist", "cli", "index.js")) ||
		danglingTarget.endsWith(join(sep, "bin", "pancode.cjs"))
	) {
		return { kind: "remove", detail: `-> ${danglingTarget} (dangling; that installation is already gone)` };
	}
	return {
		kind: "keep",
		detail: `dangling link to ${danglingTarget}, which is not a pancode entry; remove it with \`rm ${linkPath}\``,
	};
}

function findPancodeOnPath(): string | null {
	const names = process.platform === "win32" ? ["pancode.cmd", "pancode.ps1", "pancode.exe", "pancode"] : ["pancode"];
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!dir) continue;
		for (const name of names) {
			const candidate = join(dir, name);
			if (existsSync(candidate)) return candidate;
		}
	}
	return null;
}

function otherPancodeOnPath(pathPancode: string | null, localLink: string): string | null {
	if (pathPancode === null) return null;
	if (pathPancode === localLink) return null;
	const resolve = (path: string): string | null => {
		try {
			return realpathSync(path);
		} catch {
			return null;
		}
	};
	const resolvedPathPancode = resolve(pathPancode);
	if (resolvedPathPancode !== null && resolvedPathPancode === resolve(localLink)) return null;
	return pathPancode;
}

/**
 * Shell startup files that mention PanCode. Uninstall reports them and never edits
 * them: a login file is the user's own, an installer is not the only thing that
 * writes `pancode` into one, and a wrong automated edit costs a working
 * shell. Naming the file and leaving the edit to the operator is the honest
 * trade, so these rows are listed as kept rather than as removals.
 */
const PATH_BLOCK_MARK = "# added by pancode install.sh";

const candidateBinDirs = (binDir: string): string[] => [...new Set([binDir, realPathOf(binDir)])];

/**
 * The 0-based index of the mark line of the block `install.sh`
 * appended for `binDir`, when both of its lines are still exactly as written.
 */
function markedPathBlock(text: ReadonlyArray<string>, binDirs: ReadonlyArray<string>): number | null {
	const written = binDirs.flatMap((dir) => [`export PATH="${dir}:$PATH"`, `fish_add_path "${dir}"`]);
	const index = text.findIndex((line, at) => line === PATH_BLOCK_MARK && written.includes(text[at + 1] ?? ""));
	return index < 0 ? null : index;
}

/**
 * The block `install.sh` appends to bash and zsh startup files with PanTerm (`panterm_folder_block`), so a plain
 * shell in a PanTerm pane reports its folder at every prompt. Removed only while every line is as written.
 */
const PANTERM_FOLDER_BLOCK = [
	"# >>> pancode: window folder report >>>",
	`if [ -n "\${PANTERM_PANE:-}" ]; then`,
	`\t__pancode_window_folder() { local __rc=$?; printf '\\033]7;kitty-shell-cwd://%s%s\\033\\\\' "\${HOSTNAME:-\${HOST:-}}" "$PWD"; return "$__rc"; }`,
	`\tif [ -n "\${ZSH_VERSION:-}" ]; then`,
	"\t\tautoload -Uz add-zsh-hook && add-zsh-hook precmd __pancode_window_folder",
	`\telif [ -n "\${BASH_VERSION:-}" ]; then`,
	`\t\tcase ";\${PROMPT_COMMAND:-};" in`,
	'\t\t\t*";__pancode_window_folder;"*) ;;',
	`\t\t\t*) PROMPT_COMMAND="__pancode_window_folder\${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;`,
	"\t\tesac",
	"\tfi",
	"fi",
	"# <<< pancode: window folder report <<<",
] as const;

/** Exact pre-rename folder-report block written by earlier 0.9.9 pre-release builds before commit 4744044566. */
const PREVIOUS_PANTERM_FOLDER_BLOCK = [
	"# >>> pancode: PanTerm folder report >>>",
	`if [ -n "\${PANTERM_PANE:-}" ]; then`,
	`\t__pancode_panterm_folder() { local __rc=$?; printf '\\033]7;kitty-shell-cwd://%s%s\\033\\\\' "\${HOSTNAME:-\${HOST:-}}" "$PWD"; return "$__rc"; }`,
	`\tif [ -n "\${ZSH_VERSION:-}" ]; then`,
	"\t\tautoload -Uz add-zsh-hook && add-zsh-hook precmd __pancode_panterm_folder",
	`\telif [ -n "\${BASH_VERSION:-}" ]; then`,
	`\t\tcase ";\${PROMPT_COMMAND:-};" in`,
	'\t\t\t*";__pancode_panterm_folder;"*) ;;',
	`\t\t\t*) PROMPT_COMMAND="__pancode_panterm_folder\${PROMPT_COMMAND:+;$PROMPT_COMMAND}" ;;`,
	"\t\tesac",
	"\tfi",
	"fi",
	"# <<< pancode: PanTerm folder report <<<",
] as const;

const FOLDER_BLOCKS: ReadonlyArray<ReadonlyArray<string>> = [PANTERM_FOLDER_BLOCK, PREVIOUS_PANTERM_FOLDER_BLOCK];

/** All 0-based start indexes and lengths of unchanged folder-report blocks in `text`. */
function markedFolderBlocks(text: ReadonlyArray<string>): Array<{ index: number; length: number }> {
	const found: Array<{ index: number; length: number }> = [];
	for (const block of FOLDER_BLOCKS) {
		const first = block[0];
		if (first === undefined) continue;
		let searchFrom = 0;
		while (searchFrom < text.length) {
			const index = text.indexOf(first, searchFrom);
			if (index < 0) break;
			if (block.every((line, at) => text[index + at] === line)) {
				found.push({ index, length: block.length });
				searchFrom = index + block.length;
			} else {
				searchFrom = index + 1;
			}
		}
	}
	return found.sort((a, b) => a.index - b.index);
}

/** The 0-based index of the first unchanged folder-report block, or null. */
function markedFolderBlock(text: ReadonlyArray<string>): number | null {
	return markedFolderBlocks(text)[0]?.index ?? null;
}

/**
 * Remove a marked block, `length` lines from the index `locate` finds, and the blank line install.sh put before it.
 * True when the file changed. The edit is byte-exact (latin1 maps each byte to one code unit, so bytes outside the
 * block, valid UTF-8 or not, are written back unchanged), and lands by renaming a synced copy over the resolved file:
 * a full disk or a kill leaves the original as it was.
 */
function removeMarkedBlock(
	file: string,
	length: number,
	locate: (text: ReadonlyArray<string>) => number | null,
): boolean {
	const real = realpathSync(file);
	const original = readFileSync(real);
	const text = original.toString("latin1").split("\n");
	const index = locate(text);
	if (index === null) return false;
	const start = index > 0 && text[index - 1] === "" ? index - 1 : index;
	text.splice(start, index + length - start);
	const stat = statSync(real);
	const temp = join(dirname(real), `.${basename(real)}.pancode-${process.pid}.tmp`);
	let fd: number | null = null;
	try {
		fd = openSync(temp, "wx", stat.mode & 0o7777);
		writeFileSync(fd, Buffer.from(text.join("\n"), "latin1"));
		fchmodSync(fd, stat.mode & 0o7777);
		if (process.platform !== "win32" && (stat.uid !== process.getuid?.() || stat.gid !== process.getgid?.()))
			fchownSync(fd, stat.uid, stat.gid);
		fsyncSync(fd);
		closeSync(fd);
		fd = null;
		renameSync(temp, real);
	} catch (error) {
		if (fd !== null) closeSync(fd);
		rmSync(temp, { force: true });
		throw error;
	}
	return true;
}

function removePathBlock(file: string, binDir: string): boolean {
	const binDirs = candidateBinDirs(binDir).map((dir) => Buffer.from(dir, "utf8").toString("latin1"));
	return removeMarkedBlock(file, 2, (text) => markedPathBlock(text, binDirs));
}

/** What else lives in the launcher's directory, the installation's own launcher files aside. */
function otherBinEntries(
	binDir: string,
	owned: ReadonlyArray<string>,
	platform: NodeJS.Platform = process.platform,
): string[] {
	const fold = (name: string) => (platform === "win32" ? name.toLowerCase() : name);
	const names = new Set(owned.map((file) => fold(basename(file))));
	try {
		return readdirSync(binDir).filter((name) => !names.has(fold(name)));
	} catch {
		return [];
	}
}

function sharedBinReason(launcher: string): string {
	return `other programs in ${shortenPath(dirname(launcher))} rely on it`;
}

interface ShellRcEdits {
	file: string;
	lines: number[];
	/** Holds the PATH block install.sh wrote. */
	block: boolean;
	/** Holds the PanTerm folder block install.sh wrote. */
	folderBlock: boolean;
}

function detectShellRcEdits(binDir: string): ShellRcEdits[] {
	const home = homedir();
	const zdotdir = process.env.ZDOTDIR?.trim();
	const xdgConfig = process.env.XDG_CONFIG_HOME?.trim();
	// The same files scripts/install.sh appends to, ZDOTDIR and fish included.
	const candidates = [
		join(home, ".bashrc"),
		join(home, ".zshrc"),
		...(zdotdir && isAbsolute(zdotdir) ? [join(zdotdir, ".zshrc")] : []),
		join(home, ".profile"),
		join(home, ".config", "fish", "config.fish"),
		...(xdgConfig && isAbsolute(xdgConfig) ? [join(xdgConfig, "fish", "config.fish")] : []),
	];
	const binDirs = candidateBinDirs(binDir);
	const results: ShellRcEdits[] = [];
	const seen = new Set<string>();
	for (const file of new Set(candidates)) {
		try {
			const real = realpathSync(file);
			if (seen.has(real)) continue;
			seen.add(real);
			const content = readFileSync(real, "utf8");
			const text = content.split("\n");
			const block = markedPathBlock(text, binDirs);
			const folders = markedFolderBlocks(text);
			const lines = text.flatMap((line, index) => {
				if (index === block || index === (block ?? -2) + 1) return [];
				if (folders.some((entry) => index >= entry.index && index < entry.index + entry.length)) return [];
				if (
					line.includes("pancode") ||
					line.includes("PANCODE") ||
					text[index - 1]?.includes("# added by pancode install.sh")
				)
					return [index + 1];
				return [];
			});
			if (lines.length || block !== null || folders.length > 0)
				results.push({ file, lines, block: block !== null, folderBlock: folders.length > 0 });
		} catch {
			// Absent or unreadable says nothing to report.
		}
	}
	return results;
}

/**
 * The one fact worth a line after the roots are gone: a second pancode that
 * this uninstall did not touch is still first on PATH, so the next `pancode`
 * runs it and the operator would conclude the uninstall failed.
 */
function survivingPancodeOnPath(localLink: string): string | null {
	return otherPancodeOnPath(findPancodeOnPath(), localLink);
}

/**
 * How the launcher row reads. Uninstall unlinks only a
 * symlink into this installation; every other shape is kept, and saying so on
 * the inventory is the difference between an operator who knows a launcher
 * survived and one who finds out from the next `pancode`.
 */
function launcherItemStatus(verdict: LauncherVerdict, removeRequested: boolean): InstallItem["status"] {
	if (verdict.kind === "absent") return "absent";
	if (verdict.kind === "keep") return "skip";
	return removeRequested ? "remove" : "skip";
}

function launcherItemDetail(verdict: LauncherVerdict, removeRequested: boolean): string | undefined {
	if (verdict.kind === "absent") return undefined;
	if (verdict.kind === "keep") return verdict.detail;
	return removeRequested ? undefined : "kept by --keep-binary";
}

/** The removal command that matches how this installation was put on disk. */
function binaryRemovalAdvice(installation: Installation, linkPath: string): { lead: string; command: string } {
	if (installation.kind === "installer")
		return {
			lead: "To remove the private Node, the installed versions and the launcher, run:",
			command: `${installationCommand(installation, "uninstall")}${process.platform === "win32" ? "" : "\nhash -r"}`,
		};
	if (installation.kind === "source")
		return { lead: "To finish removing the launcher, run:", command: `rm "${linkPath}"\nhash -r` };
	return {
		lead: "To remove the package with its original package manager, run:",
		command: `${installationCommand(installation, "uninstall")}${process.platform === "win32" ? "" : "\nhash -r"}`,
	};
}

/** The launcher an inactive root wrote, when it still runs that root and nothing else replaced it. */
/**
 * `uninstall --inactive`: only installer roots left behind by a move to another
 * install method. Homes, the running installation and the desktop app stay.
 */
async function uninstallInactive(
	installation: Installation,
	args: ParsedUninstallArgs,
	presenter: InstallPresenter,
): Promise<number> {
	presenter.header("Remove inactive installs", "uninstall");
	const roots = inactiveInstallerRoots(installation);
	if (roots.length === 0) {
		presenter.note("No installer root other than the one this binary runs from.");
		presenter.done("Done");
		return 0;
	}
	const items: InstallItem[] = [];
	const launchers = new Map<string, string[]>();
	for (const record of roots) {
		const size = measurePath(record.root);
		items.push({
			label: "Inactive install",
			path: record.root,
			bytes: size.bytes,
			status: "remove",
			detail: "installer root this binary does not run from",
		});
		const launcher = inactiveInstallerLauncher(record);
		launchers.set(record.root, launcher ? [launcher, ...(installerExeFiles(launcher, record.root) ?? [])] : []);
		if (launcher)
			items.push({ label: "Its launcher", path: launcher, status: "remove", detail: "install.sh launcher for it" });
	}
	presenter.listItems("The following will be removed", items);
	presenter.note("Config, data, sessions, this installation and the desktop app stay.");
	const holders = roots.flatMap((record) =>
		installRootHolders(record.root).map((holder) => `${holder} holds ${shortenPath(record.root)}`),
	);
	if (holders.length > 0) {
		presenter.fail("Processes still run from an inactive install");
		for (const holder of holders) presenter.note(holder);
		presenter.commandAdvice(
			"Close them (for a PanCode session: pancode session list, then pancode session terminate <id>) and retry:",
			"pancode uninstall --inactive",
		);
		presenter.finish();
		return 1;
	}
	const services = roots.flatMap((record) => installRootServiceFiles(record.root));
	if (services.length > 0) {
		presenter.fail("The graphical app is still installed from an inactive install");
		for (const file of services) presenter.note(`${shortenPath(file)} starts it from there`);
		presenter.commandAdvice(
			"Move it to this installation once its work is finished, then retry:",
			"pancode gui background install --handover",
		);
		presenter.finish();
		return 1;
	}
	if (args.dryRun) {
		presenter.warn("Dry run: no changes made");
		presenter.done("Done");
		return 0;
	}
	if (!args.yes && !(await presenter.confirm("Remove these inactive installs?", false))) {
		presenter.warn("Canceled");
		presenter.done("Canceled");
		return 0;
	}
	const failures: RemovalFailure[] = [];
	for (const record of roots) {
		const lock = join(record.root, ".install-lock");
		try {
			mkdirSync(lock);
			safeResourceWrite(join(lock, "pid"), `${process.pid}\n`);
			safeResourceWrite(join(lock, "host"), `${installLockHost()}\n`);
			safeResourceWrite(join(lock, "uninstall"), "1\n");
		} catch (error) {
			presenter.fail(
				`${shortenPath(record.root)} is locked by an installer; retry after it exits`,
				error instanceof Error ? error.message : String(error),
			);
			presenter.finish();
			return 1;
		}
		try {
			// A launch that raced the check above is caught by its receipt.
			const late = [...installRootHolders(record.root), ...installRootServiceFiles(record.root)];
			if (late.length > 0) {
				presenter.fail(`Processes started from ${shortenPath(record.root)}`);
				for (const holder of late) presenter.note(holder);
				presenter.finish();
				return 1;
			}
			const targets = INSTALLER_OWNED_ENTRIES.map((name) => join(record.root, name));
			targets.push(...(launchers.get(record.root) ?? []));
			const failed = targets.flatMap((target) => removePath("inactive install", target, false) ?? []);
			failures.push(...failed);
			if (failed.length === 0) presenter.completedStep(`Removed ${shortenPath(record.root)}`);
		} finally {
			rmSync(lock, { recursive: true, force: true });
			try {
				rmdirSync(record.root);
			} catch {
				/* Other files in a shared install root are preserved. */
			}
		}
	}
	if (failures.length > 0) {
		presenter.fail("uninstall --inactive did not remove everything");
		reportRemovalFailures("pancode uninstall --inactive --yes", failures);
		presenter.finish();
		return 1;
	}
	presenter.done("Done");
	return 0;
}

/**
 * What a run would remove, keep and skip, measured and classified before anything is touched: the listing the dry
 * run prints and the real run then works through.
 */
function planUninstall(
	args: ParsedUninstallArgs,
	dirs: PancodeDirs,
	installation: Installation,
	web: GuiUninstall,
	wslComponent: WslWindowsComponentPlan,
	platform: NodeJS.Platform = process.platform,
) {
	const method = installation.kind;
	const configSize = measurePath(dirs.config);
	const dataSize = measurePath(dirs.data);
	const stateSize = measurePath(dirs.state);
	const cacheSize = measurePath(dirs.cache);
	const installerRecord = method === "installer" ? installation.installer : undefined;
	const linkPath = launcherPathFor(installation);
	const inactiveInstall = inactiveInstallerRecord(installation);
	const inactiveSize = inactiveInstall ? measurePath(inactiveInstall.root) : null;
	const linkSize = measurePath(linkPath);
	const launcher = classifyLauncher(linkPath, installation, platform);
	const launcherFiles =
		launcher.kind === "remove" && installerRecord ? (installerExeFiles(linkPath, installerRecord.root) ?? []) : [];
	const runtimeSize = installerRecord ? measurePath(installerRecord.root) : null;
	const shellEdits = detectShellRcEdits(dirname(linkPath));
	const npmPrefix = method === "npm" && platform !== "win32" ? installation.prefix : null;
	const removePackage = npmPrefix !== null && !args.keepBinary && !args.keepPackage;
	// A root that is not provably PanCode's is never deleted recursively; it is kept and named.
	const notPancode = (role: PancodeDirRole, exists: boolean): string | null => {
		const problem = exists ? removablePancodeRootProblem(role, dirs[role]) : null;
		return problem ? `not a PanCode-only directory (${problem}); remove PanCode's files inside it by hand` : null;
	};
	const refused = {
		data: args.keepData ? null : notPancode("data", dataSize.exists),
		cache: notPancode("cache", cacheSize.exists),
		config: args.keepConfig ? null : notPancode("config", configSize.exists),
		state: notPancode("state", stateSize.exists),
	};

	const wslComponentItems: InstallItem[] =
		wslComponent.kind === "remove"
			? [
					{
						label: "Windows component",
						path: wslComponent.displayPath,
						bytes: wslComponent.bytes,
						status: "remove",
						detail: "Windows desktop terminal component",
					},
				]
			: wslComponent.kind === "keep"
				? [
						{
							label: "Windows component",
							path: wslComponent.displayPath,
							bytes: wslComponent.bytes,
							status: "keep",
							detail: "kept by --keep-data",
						},
					]
				: wslComponent.kind === "interop-unavailable"
					? [
							{
								label: "Windows component",
								path: "%LOCALAPPDATA%\\PanCode",
								status: "skip",
								detail: "Windows interop unavailable; delete %LOCALAPPDATA%\\PanCode from Windows if present",
							},
						]
					: wslComponent.kind === "unowned"
						? [
								{
									label: "Windows component",
									path: wslComponent.displayPath,
									status: "skip",
									detail: wslComponent.detail,
								},
							]
						: [];

	// The state root's own children (telemetry, sessions) are inside the State row
	// and go with it; listing them again as separate removals double-counted the
	// bytes and promised per-child results that one recursive delete never
	// produces.
	const items: InstallItem[] = [
		{
			label: "Data",
			path: dirs.data,
			bytes: dataSize.bytes,
			status: args.keepData ? "keep" : refused.data ? "skip" : dataSize.exists ? "remove" : "absent",
			detail: args.keepData ? "kept by --keep-data" : (refused.data ?? undefined),
		},
		...wslComponentItems,
		{
			label: "Cache",
			path: dirs.cache,
			bytes: cacheSize.bytes,
			status: refused.cache ? "skip" : cacheSize.exists ? "remove" : "absent",
			detail: refused.cache ?? undefined,
		},
		{
			label: "Config",
			path: dirs.config,
			bytes: configSize.bytes,
			status: args.keepConfig ? "keep" : refused.config ? "skip" : configSize.exists ? "remove" : "absent",
			detail: args.keepConfig ? "kept by --keep-config" : (refused.config ?? undefined),
		},
		{
			label: "State",
			path: dirs.state,
			bytes: stateSize.bytes,
			status: refused.state ? "skip" : stateSize.exists ? "remove" : "absent",
			detail: refused.state ?? (stateSize.exists ? "sessions, telemetry" : undefined),
		},
		{
			label: "Launcher",
			path: linkPath,
			bytes: linkSize.bytes,
			status: launcherItemStatus(launcher, !args.keepBinary),
			detail: launcherItemDetail(launcher, !args.keepBinary),
		},
		...launcherFiles.map(
			(file): InstallItem => ({
				label: "Launcher file",
				path: file,
				bytes: measurePath(file).bytes,
				status: args.keepBinary ? "keep" : "remove",
				detail: args.keepBinary ? "kept by --keep-binary" : undefined,
			}),
		),
	];
	if (installerRecord && runtimeSize) {
		items.push({
			label: "Runtime and versions",
			path: installerRecord.root,
			bytes: runtimeSize.bytes,
			status: !runtimeSize.exists ? "absent" : !args.keepBinary ? "remove" : "skip",
			detail: !args.keepBinary ? `Node v${installerRecord.nodeVersion} and installed versions` : "kept by --keep-binary",
		});
	}
	if (inactiveInstall && inactiveSize) {
		items.push({
			label: "Inactive install",
			path: inactiveInstall.root,
			bytes: inactiveSize.bytes,
			status: args.keepBinary ? "skip" : "remove",
			detail: args.keepBinary ? "kept by --keep-binary" : "installer root this binary does not run from",
		});
	}
	for (const item of web.items) items.push({ ...item, status: "remove", detail: "verified app ownership" });
	for (const item of web.unmanaged)
		items.push({ ...item, status: "skip", detail: "this build has no graphical application to remove it with" });
	for (const item of web.foreign)
		items.push({ ...item, status: "skip", detail: "belongs to another installation; kept" });
	// The background service reads its configuration from state/gui. Deleting that would strand the
	// service with nothing left to uninstall it by, so state/gui stays whenever anything is unmanaged or
	// another installation's launcher may start it.
	const keepGuiState = (web.unmanaged.length > 0 || web.foreign.length > 0) && existsSync(join(dirs.state, "gui"));
	if (keepGuiState) {
		const state = items.find((item) => item.label === "State");
		if (state && !refused.state) state.detail = "sessions, telemetry; gui is kept";
	}

	if (npmPrefix !== null)
		items.push({
			label: "npm package",
			path: installation.root,
			status: removePackage ? "remove" : "skip",
			detail: removePackage
				? `npm uninstall -g --prefix ${shortenPath(npmPrefix)}, run last`
				: `kept by ${args.keepPackage ? "--keep-package" : "--keep-binary"}`,
		});
	// Only the exact block install.sh wrote is removed, and only with the launcher it
	// points at; any other mention is reported and never edited.
	// The block put a shared directory on PATH, and other tools (pipx, uv, pip --user)
	// rely on it once they install there, so it goes only when the launcher was alone.
	const binShared = otherBinEntries(dirname(linkPath), [linkPath, ...launcherFiles], platform).length > 0;
	const removePathBlocks = !args.keepBinary && launcher.kind !== "keep" && !binShared;
	const pathBlockKept =
		args.keepBinary || launcher.kind === "keep" ? "kept with the launcher" : sharedBinReason(linkPath);
	const normWin = (value: string) => (value.replace(/[\\/]+$/u, "") || value).toLowerCase().replaceAll("/", "\\");
	const windowsPathEntry =
		platform === "win32" &&
		installerRecord?.pathAdded === true &&
		installerRecord.pathEntry &&
		normWin(installerRecord.pathEntry) === normWin(dirname(installerRecord.launcher))
			? installerRecord.pathEntry
			: null;
	if (windowsPathEntry !== null)
		items.push({
			label: "User PATH",
			path: windowsPathEntry,
			status: removePathBlocks ? "remove" : "skip",
			detail: removePathBlocks ? "the user PATH entry install.ps1 added" : pathBlockKept,
		});
	// The prompt hook serves PanTerm panes running this PanCode, so it goes with the launcher.
	const removeFolderBlocks = !args.keepBinary && launcher.kind !== "keep";
	for (const { file, lines, block, folderBlock } of shellEdits) {
		if (folderBlock)
			items.push({
				label: "Window folder report",
				path: file,
				status: removeFolderBlocks ? "remove" : "skip",
				detail: removeFolderBlocks
					? `the lines from "${PANTERM_FOLDER_BLOCK[0]}" to "${PANTERM_FOLDER_BLOCK[PANTERM_FOLDER_BLOCK.length - 1]}"`
					: "kept with the launcher",
			});
		if (block)
			items.push({
				label: "PATH block",
				path: file,
				status: removePathBlocks ? "remove" : "skip",
				detail: removePathBlocks ? `the two lines marked "${PATH_BLOCK_MARK}"` : pathBlockKept,
			});
		if (lines.length)
			items.push({
				label: "Shell config",
				path: file,
				status: "skip",
				detail: `mentions pancode on lines ${lines.join(", ")}; edit it by hand`,
			});
	}

	return {
		configSize,
		dataSize,
		stateSize,
		cacheSize,
		installerRecord,
		linkPath,
		inactiveInstall,
		launcher,
		launcherFiles,
		runtimeSize,
		shellEdits,
		npmPrefix,
		removePackage,
		refused,
		items,
		keepGuiState,
		removePathBlocks,
		removeFolderBlocks,
		windowsPathEntry,
	};
}

export async function runUninstallCommand(
	argv: ReadonlyArray<string>,
	dependencies: Partial<UninstallDependencies> = {},
): Promise<number> {
	const deps: UninstallDependencies = { ...DEFAULT_UNINSTALL_DEPENDENCIES, ...dependencies };
	let args: ParsedUninstallArgs;
	try {
		args = parseUninstallArgs(argv);
	} catch (error) {
		// One diagnostic and a pointer at the help (C3), never the help itself;
		// under --json the failure document is the one thing on stdout (C6).
		const usage = error instanceof CliUsageError ? error : new CliUsageError(UNINSTALL_PATH, "usage", String(error));
		writeCliFailure({ path: UNINSTALL_PATH, slug: usage.slug, message: usage.message, json: argv.includes("--json") });
		return 2;
	}
	if (args.help) {
		process.stdout.write(HELP);
		return 0;
	}
	if (!args.dryRun && deps.startedUnderPancodeAgent()) {
		writeCliFailure({
			path: UNINSTALL_PATH,
			slug: "admission_refused",
			message:
				"pancode uninstall is operator-only and cannot run from a process started under a PanCode agent; ask the operator to run it directly",
			json: args.json,
		});
		return 1;
	}

	// One sentence on stderr, and nothing on stdout but the --json failure
	// document: a caller that piped this run is parsing stdout.
	const isInteractive = Boolean(process.stdin.isTTY);
	if (!args.dryRun && !args.yes && !isInteractive) {
		writeCliFailure({
			path: UNINSTALL_PATH,
			slug: "confirmation_required",
			message: "needs a terminal to confirm; pass --yes to skip the prompt",
			json: args.json,
		});
		return 2;
	}

	const dirs = resolvePancodeDirs();
	const layoutProblems = pancodeDirLayoutProblems(dirs);
	if (layoutProblems.length > 0) {
		writeCliFailure({
			path: UNINSTALL_PATH,
			slug: "not_configured",
			message:
				`refused an unsafe directory layout: ${layoutProblems.join("; ")}. ` +
				"Run `pancode doctor` after setting four absolute, distinct, non-nesting roots.",
			json: args.json,
		});
		return 2;
	}
	const installation = deps.inspectInstallation();
	const method = installation.kind;
	const presenter = createInstallPresenter({
		json: args.json,
		dryRun: args.dryRun,
		...(deps.stream !== undefined ? { stream: deps.stream } : {}),
	});
	if (args.inactive) return uninstallInactive(installation, args, presenter);

	presenter.header("Uninstall PanCode", "uninstall");
	presenter.step(
		`Installation method: ${method === "source" ? "source symlink" : method === "npm" ? "npm global" : method === "installer" ? "installer" : method}`,
	);

	let web: GuiUninstall;
	try {
		const desktopPrefix =
			deps.platform === "darwin"
				? join(homedir(), "Applications")
				: process.env.XDG_DATA_HOME && isAbsolute(process.env.XDG_DATA_HOME)
					? process.env.XDG_DATA_HOME
					: join(homedir(), ".local/share");
		web = await deps.prepareGuiUninstall({ stateDir: dirs.state, desktopPrefix });
	} catch (error) {
		presenter.fail(error instanceof Error ? error.message : "Web installation ownership could not be checked.");
		presenter.finish();
		return 1;
	}

	const wslComponent = await inspectWslWindowsComponent(
		args.keepData,
		deps.platform,
		deps.env,
		deps.runCommand,
		deps.findWslPowerShell,
	);

	const {
		configSize,
		dataSize,
		stateSize,
		cacheSize,
		installerRecord,
		linkPath,
		inactiveInstall,
		launcher,
		launcherFiles,
		runtimeSize,
		shellEdits,
		npmPrefix,
		removePackage,
		refused,
		items,
		keepGuiState,
		removePathBlocks,
		removeFolderBlocks,
		windowsPathEntry,
	} = planUninstall(args, dirs, installation, web, wslComponent, deps.platform);

	presenter.listItems("The following will be removed", items);
	if (web.unmanaged.length > 0) {
		presenter.warn(
			`Graphical application files stay in place${keepGuiState ? `, with ${shortenPath(join(dirs.state, "gui"))}` : ""}`,
		);
		presenter.commandAdvice(GUI_UNINSTALL_ADVICE.lead, GUI_UNINSTALL_ADVICE.command);
	}

	const projectInv = projectContextInventory(dirs.state);
	if (projectInv.dirs.length > 0) {
		presenter.note("Per-project context, which uninstall does not remove:");
		for (const dir of projectInv.dirs) {
			presenter.substep(shortenPath(join(dir, ".pancode")), "–");
		}
		presenter.commandAdvice("To clear one, run inside that project:", "pancode context reset --all");
	}

	// The same guidance on the dry run and on the real run, so the preview is the
	// listing the run produces and nothing more.
	const survivor = survivingPancodeOnPath(linkPath);
	const advice = binaryRemovalAdvice(installation, linkPath);

	if (refuseForOpenSessions(dirs.state, presenter, args.dryRun)) {
		presenter.finish();
		return 1;
	}

	if (args.dryRun) {
		presenter.warn("Dry run: no changes made");
		if (
			!(method === "installer" && !args.keepBinary) &&
			(method !== "source" || (launcher.kind !== "absent" && (args.keepBinary || launcher.kind === "keep")))
		)
			presenter.commandAdvice(advice.lead, advice.command);
		if (survivor !== null) presenter.warn(`Another pancode stays on your PATH at ${survivor}; it is a separate install`);
		presenter.done("Done");
		return 0;
	}

	if (!args.yes) {
		const confirmed = await presenter.confirm("Are you sure you want to uninstall?", false);
		if (!confirmed) {
			presenter.warn("Uninstall canceled");
			presenter.done("Canceled");
			return 0;
		}
	}

	let installLock: string | null = null;
	let deferredLock = false;
	const removedInstall = installerRecord ?? (args.keepBinary ? null : inactiveInstall);
	if (removedInstall) {
		installLock = join(removedInstall.root, ".install-lock");
		try {
			mkdirSync(installLock);
			safeResourceWrite(join(installLock, "pid"), `${process.pid}\n`);
			safeResourceWrite(join(installLock, "host"), `${installLockHost()}\n`);
			safeResourceWrite(join(installLock, "uninstall"), "1\n");
		} catch (error) {
			presenter.fail(
				"Native installation is locked; retry after the installer exits",
				error instanceof Error ? error.message : String(error),
			);
			presenter.finish();
			return 1;
		}
	}
	try {
		if (removedInstall) {
			const own = new Set([process.pid, Number(process.env.PANCODE_LAUNCHER_PID)]);
			for (const { pid } of launchReceipts(removedInstall.root)) {
				if (own.has(pid)) continue;
				let live = true;
				try {
					process.kill(pid, 0);
				} catch (error) {
					live = !(error instanceof Error && "code" in error && error.code === "ESRCH");
				}
				if (live) {
					presenter.fail(`Another native session (pid ${pid}) is still running; close it before uninstalling`);
					presenter.finish();
					return 1;
				}
			}
		}
		const failures: RemovalFailure[] = [];
		const kept: string[] = [];
		const stayed = new Set<string>();
		try {
			await web.remove();
			for (const item of web.items) presenter.completedStep(`Removed ${item.label}`);
		} catch (error) {
			presenter.fail(
				error instanceof Error ? error.message : "Could not stop the graphical installation; PanCode state was preserved.",
			);
			presenter.finish();
			return 1;
		}

		if (cacheSize.exists && !refused.cache) {
			const failure = removePath("cache", dirs.cache, false);
			if (failure) failures.push(failure);
			else presenter.completedStep("Removed Cache");
		}

		let deferredData: DeferredDataCleanup | null = null;
		if (!args.keepData && dataSize.exists && !refused.data) {
			const dataResult = removeDataRoot(dirs.data, deps.platform, deps.removeTree);
			failures.push(...dataResult.failures);
			deferredData = dataResult.deferred;
			if (dataResult.failures.length === 0) {
				presenter.completedStep(
					dataResult.deferred !== null
						? "Data will be removed once this command and any open PanCode terminal window exit"
						: "Removed Data",
				);
			}
		}

		if (wslComponent.kind === "interop-unavailable") {
			presenter.warn(
				"Skipped Windows desktop component removal (Windows interop unavailable); delete %LOCALAPPDATA%\\PanCode from Windows if present",
			);
		} else if (!args.keepData && wslComponent.kind === "remove") {
			const failure = removeWslWindowsComponent(
				wslComponent.targetDir,
				wslComponent.parentDir,
				wslComponent.displayPath,
				wslComponent.expectedDistro,
			);
			if (failure) failures.push(failure);
			else presenter.completedStep("Removed Windows desktop component");
		}

		if (!args.keepConfig && configSize.exists && !refused.config) {
			const failure = removePath("config", dirs.config, false);
			if (failure) failures.push(failure);
			else presenter.completedStep("Removed Config");
		}

		if (stateSize.exists && !refused.state) {
			const targets = keepGuiState
				? readdirSync(dirs.state)
						.filter((name) => name !== "gui")
						.map((name) => join(dirs.state, name))
				: [dirs.state];
			const failed = targets.flatMap((path) => removePath("state", path, false) ?? []);
			failures.push(...failed);
			if (!failed.length) presenter.completedStep(keepGuiState ? "Removed State, except gui" : "Removed State");
		}

		// Only a symlink into this installation is ever unlinked. Reporting the
		// removal from the request alone announced one for a launcher the
		// classifier had already decided to keep.
		let launcherRemoved = false;
		// Windows keeps a running node.exe locked, and cmd.exe rereads the .cmd
		// launcher after Node exits. Both go once this process and its launcher exit.
		const deferToExit = deps.platform === "win32" && installerRecord !== undefined && !args.keepBinary;
		const deferredInstall: string[] = [];
		// The re-run the failure report advises needs the launcher and the Node it runs; both stay until everything
		// before them is gone and the launchers themselves could be removed.
		const removesRuntime = !args.keepBinary && installerRecord !== undefined && runtimeSize?.exists === true;
		const keptToRerun: string[] = [];
		if ((removesRuntime || deferToExit) && failures.length > 0) {
			if (launcher.kind === "remove") keptToRerun.push(linkPath, ...launcherFiles);
			if (removesRuntime && installerRecord) keptToRerun.push(installerRecord.root);
		} else if (deferToExit && launcher.kind === "remove") {
			deferredInstall.push(linkPath, ...launcherFiles);
			presenter.completedStep("Launcher will be removed when this command exits");
			launcherRemoved = true;
		} else if (!args.keepBinary && launcher.kind === "remove") {
			const failed = [linkPath, ...launcherFiles].flatMap((file) => removePath("launcher", file, false) ?? []);
			failures.push(...failed);
			if (failed.length === 0) {
				presenter.completedStep("Removed launcher");
				launcherRemoved = true;
			} else if (removesRuntime) keptToRerun.push(installerRecord.root);
		}

		const sharedNow =
			removePathBlocks && otherBinEntries(dirname(linkPath), [linkPath, ...launcherFiles], deps.platform).length > 0;
		if (windowsPathEntry !== null && removePathBlocks) {
			if (sharedNow) {
				stayed.add(`User PATH|${windowsPathEntry}`);
				kept.push(`User PATH: ${shortenPath(windowsPathEntry)} (${sharedBinReason(linkPath)})`);
			} else if (keptToRerun.length === 0 && failures.length === 0) {
				const script = `$ErrorActionPreference='Stop'; $target=${psSingleQuoted(windowsPathEntry)}.Trim().TrimEnd('\\'); $key=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true); if ($key -and ($key.GetValueNames() -contains 'Path')) { try { $raw=[string]$key.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $kind=$key.GetValueKind('Path'); $parts=@($raw -split ';' | Where-Object { $_.Trim().TrimEnd('\\') -ine $target }); $next=$parts -join ';'; if ($next -cne $raw) { $key.SetValue('Path',$next,$kind); [Environment]::SetEnvironmentVariable('PANCODE_PATH_REFRESH',$null,'User') } } finally { $key.Dispose() } }`;
				const result = await runCommandVector(
					"powershell.exe",
					[
						"-NoProfile",
						"-NonInteractive",
						"-ExecutionPolicy",
						"Bypass",
						"-EncodedCommand",
						Buffer.from(script, "utf16le").toString("base64"),
					],
					{ timeoutMs: 30_000 },
				);
				if (result.exitCode !== 0) {
					stayed.add(`User PATH|${windowsPathEntry}`);
					kept.push(
						`User PATH: ${shortenPath(windowsPathEntry)} (${result.stderr.trim() || `exit ${result.exitCode ?? "unknown"}`})`,
					);
				} else presenter.completedStep("Removed only the PATH entry the installer added");
			}
		}
		if (sharedNow)
			for (const { file, block } of shellEdits) {
				if (!block) continue;
				stayed.add(`PATH block|${file}`);
				kept.push(`PATH block: ${shortenPath(file)} (${sharedBinReason(linkPath)})`);
			}
		else if (removePathBlocks && keptToRerun.length === 0 && failures.length === 0)
			for (const { file, block } of shellEdits) {
				if (!block) continue;
				try {
					if (removePathBlock(file, dirname(linkPath)))
						presenter.completedStep(`Removed the PATH block from ${shortenPath(file)}`);
					else {
						stayed.add(`PATH block|${file}`);
						kept.push(`PATH block: ${shortenPath(file)} (it changed since the listing, so it was left alone)`);
					}
				} catch (error) {
					stayed.add(`PATH block|${file}`);
					kept.push(`PATH block: ${shortenPath(file)} (${error instanceof Error ? error.message : String(error)})`);
				}
			}
		if (removeFolderBlocks && keptToRerun.length === 0 && failures.length === 0)
			for (const { file, folderBlock } of shellEdits) {
				if (!folderBlock) continue;
				try {
					let removedAny = false;
					for (let pass = 0; pass < 4; pass += 1) {
						if (!removeMarkedBlock(file, PANTERM_FOLDER_BLOCK.length, markedFolderBlock)) break;
						removedAny = true;
					}
					if (removedAny) presenter.completedStep(`Removed the window folder report from ${shortenPath(file)}`);
					else {
						stayed.add(`Window folder report|${file}`);
						kept.push(`Window folder report: ${shortenPath(file)} (it changed since the listing, so it was left alone)`);
					}
				} catch (error) {
					stayed.add(`Window folder report|${file}`);
					kept.push(
						`Window folder report: ${shortenPath(file)} (${error instanceof Error ? error.message : String(error)})`,
					);
				}
			}

		// The running Node and package live under this root. Unlinking them is safe
		// on Linux and macOS: the open files stay readable until this process exits.
		let runtimeRemoved = false;
		if (deferToExit && installerRecord && runtimeSize?.exists && failures.length === 0 && keptToRerun.length === 0) {
			deferredInstall.push(...INSTALLER_OWNED_ENTRIES.map((name) => join(installerRecord.root, name)));
			deps.scheduleRemovalAfterExit(deferredInstall, installerRecord.root, deferredData);
			deferredLock = true;
			presenter.completedStep("Runtime and installed versions will be removed when this command exits");
			runtimeRemoved = true;
		} else if (deferredInstall.length > 0 || deferredData !== null) {
			deps.scheduleRemovalAfterExit(deferredInstall, null, deferredData);
		} else if (!deferToExit && removesRuntime && installerRecord && keptToRerun.length === 0) {
			// Only what install.sh creates is removed, then the root if it is left
			// empty: --install-dir may have named a directory that holds other files.
			const failed = INSTALLER_OWNED_ENTRIES.flatMap(
				(name) => removePath("runtime", join(installerRecord.root, name), false) ?? [],
			);
			failures.push(...failed);
			if (failed.length === 0) {
				try {
					rmdirSync(installerRecord.root);
				} catch {
					// Other files remain in a shared --install-dir; they are not ours to remove.
				}
				presenter.completedStep("Removed runtime and installed versions");
				runtimeRemoved = true;
			}
		}

		if (inactiveInstall && !args.keepBinary) {
			const failed = INSTALLER_OWNED_ENTRIES.flatMap(
				(name) => removePath("inactive install", join(inactiveInstall.root, name), false) ?? [],
			);
			failures.push(...failed);
			if (failed.length === 0) presenter.completedStep("Removed the inactive install");
		}

		resetXdgCache();

		// Last: npm deletes the package this process runs from, which POSIX allows.
		let packageRemoved = false;
		if (removePackage && npmPrefix !== null && failures.length === 0) {
			const besideNode = join(dirname(process.execPath), "npm");
			// Commit attribution would reinstall its git hooks under the state root just removed.
			const attributionWas = process.env[PANCODE_GIT_COMMITS_ENABLED_ENV];
			setGitCommitAttributionEnabled(false);
			const result = await runCommandVector(
				existsSync(besideNode) ? besideNode : "npm",
				["uninstall", "-g", "--prefix", npmPrefix, PACKAGE_NAME],
				{ timeoutMs: 120_000 },
			).finally(() => {
				if (attributionWas === undefined) delete process.env[PANCODE_GIT_COMMITS_ENABLED_ENV];
				else process.env[PANCODE_GIT_COMMITS_ENABLED_ENV] = attributionWas;
			});
			if (result.exitCode === 0) {
				presenter.completedStep(`Removed the npm package from ${shortenPath(npmPrefix)}`);
				packageRemoved = true;
			} else {
				stayed.add(`npm package|${installation.root}`);
				kept.push(`npm package: npm uninstall exited ${result.exitCode ?? "on a signal"}`);
			}
		}

		if (failures.length > 0) {
			presenter.fail("uninstall did not remove everything");
			reportRemovalFailures(
				`pancode uninstall${args.keepBinary ? " --keep-binary" : ""}${args.keepConfig ? " --keep-config" : ""}${args.keepData ? " --keep-data" : ""} --yes`,
				failures,
				keptToRerun,
				deps.errorStream,
			);
			presenter.finish();
			return 1;
		}

		const installerGone = method === "installer" && runtimeRemoved && launcher.kind !== "keep";
		if (!installerGone && !packageRemoved && (method !== "source" || (launcher.kind !== "absent" && !launcherRemoved)))
			presenter.commandAdvice(advice.lead, advice.command);
		presenter.outcome(
			items
				.filter((item) => item.status === "remove" && !stayed.has(`${item.label}|${item.path}`))
				.map((item) => `${item.label}: ${shortenPath(item.path)}`),
			[
				...items
					.filter((item) => item.status === "keep" || item.status === "skip")
					.map((item) => `${item.label}: ${shortenPath(item.path)}${item.detail ? ` (${item.detail})` : ""}`),
				...kept,
			],
		);
		if (survivor !== null) presenter.warn(`Another pancode stays on your PATH at ${survivor}; it is a separate install`);
		if (Object.values(refused).some((reason) => reason !== null)) {
			presenter.fail("uninstall kept a root that is not PanCode's own; see Kept, and why");
			presenter.finish();
			return 1;
		}

		presenter.message("Thank you for using PanCode.");
		presenter.done("Done");
		return 0;
	} finally {
		if (installLock && !deferredLock) {
			rmSync(installLock, { recursive: true, force: true });
			if (removedInstall) {
				try {
					rmdirSync(removedInstall.root);
				} catch {
					/* Other files in a shared install root are preserved. */
				}
			}
		}
	}
}

/** The host id install.sh records in `.install-lock/host`, so it can reclaim a lock this process leaves behind. */
function installLockHost(): string {
	for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
		try {
			const id = readFileSync(file, "utf8").replace(/[ \n]/gu, "");
			if (id) return withPidNamespace(id);
		} catch {}
	}
	if (process.platform === "darwin") {
		try {
			const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8" });
			const id = /"IOPlatformUUID" = "([^"]+)"/u.exec(out)?.[1];
			if (id) return withPidNamespace(id);
		} catch {}
	}
	return withPidNamespace(hostname());
}

/** install.sh appends the pid namespace, so a container sharing the machine id never reclaims the host's lock. */
function withPidNamespace(id: string): string {
	try {
		return `${id}/${readlinkSync("/proc/self/ns/pid")}`;
	} catch {
		return id;
	}
}
