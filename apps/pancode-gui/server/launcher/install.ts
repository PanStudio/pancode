// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chmod, lstat, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import {
	findPanterm,
	makeDirectory,
	pantermConfigDir,
	pantermShell,
	resolvePancodeDirs,
	StateFileLockTimeoutError,
	withStateFileLock,
	writePantermConfig,
	xdgBaseDir,
} from "../pancode/http-shims.js";
import {
	desktopEntry,
	type LaunchPaths,
	launcherId,
	launcherUnsupported,
	matchesOwnedDesktopEntry,
} from "./desktop-entry.js";
import { missing, readBoundedFile, sha256Hex } from "./fs-util.js";
import { defaultMacosApplicationsDir, installMacosApp, macosAppStatus, uninstallMacosApp } from "./macos-app.js";
import { linuxDesktopEntryConfig, terminalCommand } from "./panterm.js";
import { RECENT_LAUNCHER_LIMIT } from "./recent-folders.js";

const names = { entry: `${launcherId}.desktop`, manifest: `${launcherId}.desktop.owner.json` };
const defaultMacosManifestDir = () => join(resolvePancodeDirs().state, "gui/background");

/** A file at a launcher path that is there but is not one PanCode may read: a symlink, a directory, a hard link, too large, or another user's. */
class UnsafeLauncherFile extends Error {}

interface FileSnapshot {
	bytes: Buffer;
	mode: number;
	dev: number;
	ino: number;
	sha256: string;
}

async function readFileSnapshot(path: string): Promise<FileSnapshot | null> {
	try {
		const data = await readBoundedFile(
			path,
			16_384,
			(info) => info.nlink === 1 && (!process.getuid || info.uid === process.getuid()),
			() => new UnsafeLauncherFile("Launcher file is not a small regular file owned by this user."),
		);
		const info = await lstat(path);
		if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()))
			throw new UnsafeLauncherFile("Launcher file is not a small regular file owned by this user.");
		return {
			bytes: data,
			mode: info.mode & 0o777,
			dev: info.dev,
			ino: info.ino,
			sha256: sha256Hex(data),
		};
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

function sameSnapshot(left: FileSnapshot | null, right: FileSnapshot | null): boolean {
	if (left === null || right === null) return left === right;
	return left.dev === right.dev && left.ino === right.ino && left.sha256 === right.sha256 && left.mode === right.mode;
}

/** Acquires exclusive file locks in canonical sorted order so concurrent installers/uninstallers serialize without deadlock. */
async function withLauncherLocks<T>(targets: readonly string[], fn: () => Promise<T>): Promise<T> {
	const ordered = [...new Set(targets)].sort();
	const run = async (index: number): Promise<T> => {
		const target = ordered[index];
		if (target === undefined) return fn();
		try {
			return await withStateFileLock(target, () => run(index + 1), {
				timeoutMs: 10_000,
				note: "updating the desktop launcher",
			});
		} catch (error) {
			if (error instanceof StateFileLockTimeoutError)
				throw new Error(
					"Another launcher installation is updating the desktop entry. Wait for it to finish, then retry or inspect launcher status.",
				);
			throw error;
		}
	};
	return run(0);
}

async function assertDirectoryNotSymlink(directory: string, label: string): Promise<void> {
	try {
		const info = await lstat(directory);
		if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label} must be a directory, not a symlink.`);
	} catch (error) {
		if (!missing(error)) throw error;
	}
}

export async function contents(path: string) {
	try {
		const data = await readBoundedFile(
			path,
			16_384,
			(info) => info.nlink === 1 && (!process.getuid || info.uid === process.getuid()),
			() => new UnsafeLauncherFile("Launcher file is not a small regular file owned by this user."),
		);
		return data.toString("utf8");
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

async function launcherFiles(prefix: string, platform: NodeJS.Platform = process.platform) {
	if (platform !== "linux") throw new Error(launcherUnsupported);
	if (!isAbsolute(prefix)) throw new Error("--prefix must be an absolute XDG data directory.");
	const directory = join(prefix, "applications");
	try {
		if (!(await lstat(directory)).isDirectory())
			throw new Error("Launcher applications path must be a directory, not a symlink.");
	} catch (error) {
		if (!missing(error)) throw error;
	}
	return { directory, entry: join(directory, names.entry), manifest: join(directory, names.manifest) };
}
export async function launcherStatus(
	prefix: string,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
) {
	if (platform === "darwin") {
		const state = await macosAppStatus(manifestDir ?? defaultMacosManifestDir(), prefix, platform);
		return {
			status: state.status === "unsupported" ? ("absent" as const) : state.status,
			directory: prefix,
			entry: state.appPath,
			manifest: state.manifest,
		};
	}
	const files = await launcherFiles(prefix, platform);
	// A symlink or other odd file there is never followed or removed; the person who put it there moves it.
	const read = (path: string) =>
		contents(path).catch((error: unknown) => {
			if (error instanceof UnsafeLauncherFile)
				throw new Error(
					`${path}: ${error.message} PanCode left it in place; move it out of ${files.directory}, then run this command again.`,
				);
			throw new Error(`PanCode could not read ${path}: ${error instanceof Error ? error.message : String(error)}`);
		});
	const entry = await read(files.entry),
		manifest = await read(files.manifest);
	if (entry === null && manifest === null) return { status: "absent" as const, ...files };
	let owned = false,
		available = false;
	try {
		const value = JSON.parse(manifest ?? "null");
		owned =
			entry !== null &&
			value?.version === 1 &&
			value?.owner === launcherId &&
			value?.sha256 === sha256Hex(entry) &&
			matchesOwnedDesktopEntry(value.launch, value.recentFolders, entry);
		if (owned && typeof value.launch?.pantermLauncher === "string" && typeof value.pantermLauncherSha256 === "string") {
			const launcherText = await read(value.launch.pantermLauncher);
			if (launcherText !== null && sha256Hex(launcherText) !== value.pantermLauncherSha256) owned = false;
		}
		if (owned) {
			await access(value.launch.node, constants.X_OK);
			if (value.launch.pantermLauncher) await access(value.launch.pantermLauncher, constants.X_OK);
			if (value.launch.panterm) await access(value.launch.panterm, constants.X_OK);
			for (const path of [
				value.launch.node,
				value.launch.entry,
				...(value.launch.loader ? [value.launch.loader] : []),
				...(value.launch.icon ? [value.launch.icon] : []),
				...(value.launch.pantermLauncher
					? [value.launch.pantermLauncher, join(dirname(value.launch.pantermLauncher), "config.toml")]
					: []),
				...(value.launch.panterm ? [value.launch.panterm, join(value.launch.pantermConfig, "config.toml")] : []),
			]) {
				await access(path, constants.R_OK);
				if (!(await stat(path)).isFile()) throw new Error("Launcher target is not a file.");
			}
			available = true;
		}
	} catch {
		/* A malformed manifest never grants ownership. */
	}
	return {
		status: owned ? (available ? ("installed" as const) : ("unavailable" as const)) : ("conflict" as const),
		...files,
	};
}
/**
 * Why launcher files at `prefix` stay in place, and what clears them: PanCode removes an entry it owns,
 * and a person moves aside a file PanCode cannot verify as its own.
 */
export async function launcherClash(state: Awaited<ReturnType<typeof launcherStatus>>, prefix: string) {
	if (state.status === "conflict") {
		const found = [];
		for (const path of [state.entry, state.manifest])
			if (
				await lstat(path).then(
					() => true,
					() => false,
				)
			)
				found.push(basename(path));
		return `The PanCode desktop entry in ${state.directory} is not one PanCode can verify as its own, so it was left in place. Move ${found.join(" and ")} out of ${state.directory}, then run this command again.`;
	}
	const uninstall = `pancode gui launcher uninstall --prefix '${prefix.replaceAll("'", "'\\''")}'`;
	const reason =
		state.status === "unavailable"
			? "starts PanCode files that are no longer installed"
			: "opens PanCode another way, from another installation or without the background app";
	return `The PanCode desktop entry at ${state.entry} ${reason}. Remove it with ${uninstall}, then run this command again.`;
}
export async function installLauncher(
	prefix: string,
	paths: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
	/** Writes files the entry names (PanCode's PanTerm configuration and launcher) once no other entry is in the way. */
	publishTargets?: () => void | Promise<void>,
	recentFoldersOption?: readonly string[],
) {
	if (platform === "darwin") {
		const dir = manifestDir ?? paths.background ?? defaultMacosManifestDir();
		await installMacosApp(dir, prefix, paths, platform, publishTargets ? () => void publishTargets() : undefined);
		return launcherStatus(prefix, platform, dir);
	}
	const resolvedRecent: string[] = [];
	if (recentFoldersOption?.length) {
		for (const folder of recentFoldersOption) {
			if (resolvedRecent.length >= RECENT_LAUNCHER_LIMIT) break;
			if (typeof folder !== "string" || !folder) continue;
			const canonical = await realpath(folder).catch(() => folder);
			if (!isAbsolute(canonical) || [...canonical].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
				continue;
			if (!resolvedRecent.includes(canonical)) resolvedRecent.push(canonical);
		}
	}
	const recentFolders = resolvedRecent.length > 0 ? resolvedRecent : undefined;
	const launch: LaunchPaths = {
		node: await realpath(paths.node),
		...(paths.loader ? { loader: await realpath(paths.loader) } : {}),
		...(paths.icon ? { icon: await realpath(paths.icon) } : {}),
		entry: await realpath(paths.entry),
		...(paths.background ? { background: await realpath(paths.background) } : {}),
		...(paths.pantermLauncher ? { pantermLauncher: paths.pantermLauncher } : {}),
		...(paths.panterm && paths.pantermConfig
			? { panterm: await realpath(paths.panterm), pantermConfig: paths.pantermConfig }
			: {}),
	};
	const entry = desktopEntry(launch, recentFolders ? { recentFolders } : undefined);
	const files = await launcherFiles(prefix, platform);
	if (launch.pantermLauncher) await assertDirectoryNotSymlink(dirname(launch.pantermLauncher), "Launcher directory");
	const lockTargets = [files.entry, ...(launch.pantermLauncher ? [launch.pantermLauncher] : [])];
	return withLauncherLocks(lockTargets, async () => {
		const state = await launcherStatus(prefix, platform);
		const existingEntrySnapshot = state.status === "installed" ? await readFileSnapshot(state.entry) : null;
		const existingEntry = existingEntrySnapshot?.bytes.toString("utf8") ?? null;
		const current = state.status === "installed" && existingEntry === entry;
		let refreshSameInstall = false;
		if (!current && state.status === "installed") {
			try {
				const recorded = (JSON.parse((await contents(state.manifest)) ?? "null") as { launch?: LaunchPaths } | null)
					?.launch;
				refreshSameInstall =
					recorded !== undefined &&
					recorded.node === launch.node &&
					recorded.entry === launch.entry &&
					recorded.loader === launch.loader &&
					recorded.icon === launch.icon &&
					recorded.background === launch.background &&
					recorded.pantermLauncher === launch.pantermLauncher &&
					recorded.panterm === launch.panterm &&
					recorded.pantermConfig === launch.pantermConfig;
			} catch {
				refreshSameInstall = false;
			}
		}
		if (!current && !refreshSameInstall && state.status !== "absent") throw new Error(await launcherClash(state, prefix));
		const replaceAtomic = async (target: string, payload: string | Buffer, mode: number, exactMode = false) => {
			const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
			let renamed = false;
			try {
				await writeFile(temp, payload, { flag: "wx", mode });
				if (exactMode) await chmod(temp, mode);
				await rename(temp, target);
				renamed = true;
			} catch (error) {
				if (!renamed) {
					try {
						await rm(temp, { force: true });
					} catch (cleanupError) {
						throw new Error("Desktop entry write failed (rollback also failed: could not remove temporary file)", {
							cause: new AggregateError([error, cleanupError], "Write and temporary file cleanup failed"),
						});
					}
				}
				throw error;
			}
		};
		const managesLauncher = launch.pantermLauncher !== undefined && publishTargets !== undefined;
		const priorLauncher =
			managesLauncher && launch.pantermLauncher ? await readFileSnapshot(launch.pantermLauncher) : null;
		let publishTargetsFinished = false;
		let publishedLauncher: FileSnapshot | null = null;
		let launcherMutatedByUs = false;
		let entryReplaced = false;
		let entryCreated = false;
		let writtenEntrySnapshot: FileSnapshot | null = null;
		try {
			await publishTargets?.();
			publishTargetsFinished = true;
			publishedLauncher = launch.pantermLauncher ? await readFileSnapshot(launch.pantermLauncher) : null;
			launcherMutatedByUs = managesLauncher && !sameSnapshot(priorLauncher, publishedLauncher);
			const pantermLauncherSha256 = publishedLauncher?.sha256;
			const manifestPayload = `${JSON.stringify({
				version: 1,
				owner: launcherId,
				sha256: sha256Hex(entry),
				...(pantermLauncherSha256 !== undefined ? { pantermLauncherSha256 } : {}),
				...(recentFolders && recentFolders.length > 0 ? { recentFolders } : {}),
				launch,
			})}\n`;
			if (current || refreshSameInstall) {
				if (refreshSameInstall) {
					await replaceAtomic(state.entry, entry, existingEntrySnapshot?.mode ?? 0o644, existingEntrySnapshot !== null);
					entryReplaced = true;
					writtenEntrySnapshot = await readFileSnapshot(state.entry);
				}
				const existingManifest = await contents(state.manifest);
				if (existingManifest !== manifestPayload) {
					await replaceAtomic(state.manifest, manifestPayload, 0o600);
				}
				return launcherStatus(prefix, platform);
			}
			await makeDirectory(state.directory);
			await launcherFiles(prefix, platform);
			try {
				await writeFile(state.entry, entry, { flag: "wx", mode: 0o644 });
				entryCreated = true;
				writtenEntrySnapshot = await readFileSnapshot(state.entry);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST")
					throw new Error(
						"Another launcher installation created the desktop entry. Wait for it to finish, then retry or inspect launcher status.",
					);
				throw error;
			}
			await writeFile(state.manifest, manifestPayload, {
				flag: "wx",
				mode: 0o600,
			});
			return launcherStatus(prefix, platform);
		} catch (error) {
			const rollbackErrors: unknown[] = [];
			if (entryReplaced && existingEntrySnapshot !== null) {
				try {
					const currentEntry = await readFileSnapshot(state.entry);
					if (writtenEntrySnapshot !== null && sameSnapshot(currentEntry, writtenEntrySnapshot)) {
						await replaceAtomic(state.entry, existingEntrySnapshot.bytes, existingEntrySnapshot.mode, true);
					}
				} catch (restoreError) {
					if (!(restoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(restoreError);
				}
			}
			if (entryCreated && writtenEntrySnapshot !== null) {
				try {
					const currentEntry = await readFileSnapshot(state.entry);
					if (sameSnapshot(currentEntry, writtenEntrySnapshot)) await unlink(state.entry);
				} catch (unlinkError) {
					if (!(unlinkError instanceof UnsafeLauncherFile)) rollbackErrors.push(unlinkError);
				}
			}
			if (managesLauncher && launch.pantermLauncher) {
				try {
					const currentLauncher = await readFileSnapshot(launch.pantermLauncher);
					if (publishTargetsFinished) {
						// Only roll back when this call actually mutated launch.sh and still owns the exact published inode/bytes.
						if (launcherMutatedByUs && sameSnapshot(currentLauncher, publishedLauncher)) {
							if (priorLauncher !== null) {
								await replaceAtomic(launch.pantermLauncher, priorLauncher.bytes, priorLauncher.mode, true);
							} else if (currentLauncher !== null) {
								await unlink(launch.pantermLauncher).catch((unlinkError: NodeJS.ErrnoException) => {
									if (!missing(unlinkError)) throw unlinkError;
								});
							}
						}
					} else if (!sameSnapshot(currentLauncher, priorLauncher)) {
						// publishTargets threw after mutating launch.sh under our exclusive lock.
						if (priorLauncher !== null) {
							await replaceAtomic(launch.pantermLauncher, priorLauncher.bytes, priorLauncher.mode, true);
						} else if (currentLauncher !== null) {
							await unlink(launch.pantermLauncher).catch((unlinkError: NodeJS.ErrnoException) => {
								if (!missing(unlinkError)) throw unlinkError;
							});
						}
					}
				} catch (launcherRestoreError) {
					if (!(launcherRestoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(launcherRestoreError);
				}
			}
			if (rollbackErrors.length > 0) {
				throw new Error("Desktop entry update failed (rollback also failed: could not restore launcher files)", {
					cause: new AggregateError([error, ...rollbackErrors], "Update and rollback failed"),
				});
			}
			throw error;
		}
	});
}
export async function uninstallLauncher(
	prefix: string,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
) {
	if (platform === "darwin") {
		const dir = manifestDir ?? defaultMacosManifestDir();
		const state = await launcherStatus(prefix, platform, dir);
		if (state.status === "conflict") throw new Error("Launcher ownership could not be verified; no files were removed.");
		await uninstallMacosApp(dir);
		return launcherStatus(prefix, platform, dir);
	}
	const files = await launcherFiles(prefix, platform);
	try {
		await lstat(files.directory);
	} catch (error) {
		if (missing(error)) return { status: "absent" as const, ...files };
		throw error;
	}
	const readRecordedLauncher = async (): Promise<{ script: string | null; hash: string | null }> => {
		try {
			const manifest = JSON.parse((await contents(files.manifest)) ?? "null") as {
				pantermLauncherSha256?: unknown;
				launch?: { pantermLauncher?: unknown };
			};
			return {
				script: typeof manifest?.launch?.pantermLauncher === "string" ? manifest.launch.pantermLauncher : null,
				hash: typeof manifest?.pantermLauncherSha256 === "string" ? manifest.pantermLauncherSha256 : null,
			};
		} catch {
			return { script: null, hash: null };
		}
	};
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const peeked = await readRecordedLauncher();
		let lockScript: string | null = null;
		if (peeked.script) {
			try {
				const dirInfo = await lstat(dirname(peeked.script));
				if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())
					throw new Error("Launcher directory must be a directory, not a symlink.");
				lockScript = peeked.script;
			} catch (error) {
				if (!missing(error)) throw error;
			}
		}
		const lockTargets = [files.entry, ...(lockScript ? [lockScript] : [])];
		const outcome = await withLauncherLocks(lockTargets, async () => {
			const state = await launcherStatus(prefix, platform);
			if (state.status === "conflict") throw new Error("Launcher ownership could not be verified; no files were removed.");
			if (state.status === "installed" || state.status === "unavailable") {
				const recorded = await readRecordedLauncher();
				if (recorded.script !== peeked.script && attempt === 0) return null;
				await unlink(state.entry);
				await unlink(state.manifest);
				if (recorded.script !== null && recorded.hash !== null) {
					const launcherText = await contents(recorded.script).catch(() => null);
					if (launcherText !== null && sha256Hex(launcherText) === recorded.hash) {
						await unlink(recorded.script).catch((error: NodeJS.ErrnoException) => {
							if (!missing(error)) throw error;
						});
					}
				}
			}
			return launcherStatus(prefix, platform);
		});
		if (outcome !== null) return outcome;
	}
	return launcherStatus(prefix, platform);
}

/**
 * An entry that opens PanTerm running the terminal app, and the step that writes PanCode's PanTerm configuration for it;
 * on Linux uses the stable launcher wrapper with default-terminal fallback whenever a terminal command exists.
 */
async function pantermEntry(
	paths: LaunchPaths,
	platform: NodeJS.Platform,
): Promise<{ paths: LaunchPaths; recentFolders?: readonly string[]; publish?: () => void | Promise<void> } | null> {
	if (platform === "linux") {
		const resolved = await linuxDesktopEntryConfig(paths);
		return resolved.paths.pantermLauncher ? resolved : null;
	}
	const panterm = findPanterm();
	if (panterm === null) return null;
	const command = await terminalCommand(paths);
	if (command === null) return null;
	const config = pantermConfigDir();
	return {
		paths: { ...paths, panterm, pantermConfig: config },
		publish: () => {
			writePantermConfig(config, pantermShell({ kind: "host", command }));
		},
	};
}

export async function launcher(args: string[], paths: LaunchPaths, platform: NodeJS.Platform = process.platform) {
	const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { prefix: { type: "string" } } });
	const command = positionals[0];
	if (positionals.length !== 1 || !["install", "status", "uninstall"].includes(command ?? ""))
		throw new Error(
			"Usage: pancode gui launcher install|status|uninstall [--prefix <absolute desktop applications directory>]",
		);
	const prefix =
		values.prefix ??
		(platform === "darwin"
			? defaultMacosApplicationsDir()
			: xdgBaseDir(process.env.XDG_DATA_HOME, join(homedir(), ".local/share")));
	const panterm =
		command === "install" && (platform === "linux" || platform === "darwin") ? await pantermEntry(paths, platform) : null;
	const result =
		command === "install"
			? await installLauncher(
					prefix,
					panterm?.paths ?? paths,
					platform,
					undefined,
					panterm?.publish,
					panterm?.recentFolders,
				)
			: command === "uninstall"
				? await uninstallLauncher(prefix, platform)
				: await launcherStatus(prefix, platform);
	console.log(JSON.stringify(result, null, 2));
	if (result.status === "conflict" || result.status === "unavailable") process.exitCode = 1;
}
