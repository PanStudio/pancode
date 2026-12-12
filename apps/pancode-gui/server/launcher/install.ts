// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { parseArgs } from "node:util";
import {
	findPanterm,
	makeDirectory,
	pantermConfigDir,
	pantermShell,
	readInstallerRecord,
	readUserWindowSettings,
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
import {
	defaultMacosApplicationsDir,
	installMacosApp,
	macosAppStatus,
	START_MAXIMIZED_MARKER,
	syncStartMaximizedMarker,
	uninstallMacosApp,
} from "./macos-app.js";
import {
	canonicalizePrefix,
	isPrivatePrefixLauncherDir,
	linuxDesktopEntryConfig,
	type PublishTargets,
	terminalCommand,
} from "./panterm.js";
import { RECENT_LAUNCHER_LIMIT } from "./recent-folders.js";

const names = { entry: `${launcherId}.desktop`, manifest: `${launcherId}.desktop.owner.json` };
const EXCLUSIVE_OWNER_FILENAME = "launcher.owner.json";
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

interface WrittenFileRecord {
	path: string;
	prior: FileSnapshot | null;
	written: FileSnapshot;
}

interface ExclusiveLauncherOwner {
	version: 1;
	owner: typeof launcherId;
	prefix: string;
	entry: string;
	manifest: string;
	script: string | null;
}

async function readFileSnapshot(path: string): Promise<FileSnapshot | null> {
	try {
		let info: { mode: number; dev: number; ino: number } | null = null;
		const data = await readBoundedFile(
			path,
			16_384,
			(st) => {
				if (st.nlink !== 1 || (process.getuid && st.uid !== process.getuid())) return false;
				info = { mode: st.mode & 0o777, dev: st.dev, ino: st.ino };
				return true;
			},
			() => new UnsafeLauncherFile("Launcher file is not a small regular file owned by this user."),
		);
		if (info === null) throw new UnsafeLauncherFile("Launcher file is not a small regular file owned by this user.");
		const { mode, dev, ino } = info;
		return { bytes: data, mode, dev, ino, sha256: sha256Hex(data) };
	} catch (error) {
		if (missing(error)) return null;
		throw error;
	}
}

async function readSafeSnapshot(path: string): Promise<FileSnapshot | null> {
	try {
		return await readFileSnapshot(path);
	} catch (error) {
		if (error instanceof UnsafeLauncherFile)
			throw new Error(
				`${path}: ${error.message} PanCode left it in place; move it out of ${dirname(path)}, then run this command again.`,
			);
		throw error;
	}
}

function sameSnapshot(left: FileSnapshot | null, right: FileSnapshot | null): boolean {
	if (left === null || right === null) return left === right;
	return left.dev === right.dev && left.ino === right.ino && left.sha256 === right.sha256 && left.mode === right.mode;
}

async function isExecutableByCurrentUser(path: string): Promise<boolean> {
	return access(path, constants.X_OK).then(
		() => true,
		() => false,
	);
}

async function unlinkIfSameIdentity(target: string, identity: { dev: number; ino: number }): Promise<void> {
	const current = await lstat(target).catch((error: unknown) => {
		if (missing(error)) return null;
		throw error;
	});
	if (
		current === null ||
		current.isSymbolicLink() ||
		!current.isFile() ||
		current.nlink !== 1 ||
		(process.getuid && current.uid !== process.getuid()) ||
		current.dev !== identity.dev ||
		current.ino !== identity.ino
	) {
		return;
	}
	await unlink(target).catch((error: NodeJS.ErrnoException) => {
		if (!missing(error)) throw error;
	});
}

async function writeExclusiveFile(
	target: string,
	payload: Buffer,
	mode: number,
	exactMode = false,
): Promise<FileSnapshot> {
	const handle = await open(target, "wx", mode);
	let created: { dev: number; ino: number } | null = null;
	let closed = false;
	try {
		const initial = await handle.stat();
		created = { dev: initial.dev, ino: initial.ino };
		await handle.writeFile(payload);
		if (exactMode) await handle.chmod(mode);
		const info = await handle.stat();
		closed = true;
		await handle.close();
		return {
			bytes: payload,
			mode: info.mode & 0o777,
			dev: info.dev,
			ino: info.ino,
			sha256: sha256Hex(payload),
		};
	} catch (error) {
		// Unlink only while the O_EXCL fd remains open (preventing inode reuse) and only if target still matches our created inode.
		if (!closed && created !== null) {
			await unlinkIfSameIdentity(target, created).catch(() => {
				/* Best-effort cleanup of our verified partial exclusive file. */
			});
		}
		if (!closed) {
			await handle.close().catch(() => {
				/* Best-effort close after exclusive write failure. */
			});
		}
		throw error;
	}
}

async function replaceAtomic(
	target: string,
	payload: string | Buffer,
	mode: number,
	exactMode = false,
): Promise<FileSnapshot> {
	const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
	const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
	let createdTemp: FileSnapshot | null = null;
	let renamed = false;
	try {
		createdTemp = await writeExclusiveFile(temp, bytes, mode, exactMode);
		await rename(temp, target);
		renamed = true;
		return createdTemp;
	} catch (error) {
		if (!renamed && createdTemp !== null) {
			try {
				const current = await readFileSnapshot(temp);
				if (sameSnapshot(current, createdTemp)) {
					await unlink(temp).catch((unlinkError: NodeJS.ErrnoException) => {
						if (!missing(unlinkError)) throw unlinkError;
					});
				}
			} catch (cleanupError) {
				if (!(cleanupError instanceof UnsafeLauncherFile)) {
					throw new Error("Desktop entry write failed (rollback also failed: could not remove temporary file)", {
						cause: new AggregateError([error, cleanupError], "Write and temporary file cleanup failed"),
					});
				}
			}
		}
		throw error;
	}
}

async function writeTrackedAtomic(
	writtenFiles: WrittenFileRecord[],
	target: string,
	payload: string | Buffer,
	mode: number,
	exactMode: boolean,
	prior: FileSnapshot | null,
): Promise<FileSnapshot> {
	await makeDirectory(dirname(target));
	const written = await replaceAtomic(target, payload, mode, exactMode);
	writtenFiles.push({ path: target, prior, written });
	return written;
}

function parseExclusiveOwner(raw: string): ExclusiveLauncherOwner {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("The desktop launcher ownership record is unreadable; no files were changed.");
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		(parsed as { version?: unknown }).version !== 1 ||
		(parsed as { owner?: unknown }).owner !== launcherId
	) {
		throw new Error("The desktop launcher ownership record could not be verified; no files were changed.");
	}
	const prefix = (parsed as { prefix?: unknown }).prefix;
	const entry = (parsed as { entry?: unknown }).entry;
	const manifest = (parsed as { manifest?: unknown }).manifest;
	const script = (parsed as { script?: unknown }).script;
	if (
		typeof prefix !== "string" ||
		!isAbsolute(prefix) ||
		typeof entry !== "string" ||
		!isAbsolute(entry) ||
		typeof manifest !== "string" ||
		!isAbsolute(manifest) ||
		(script !== null && (typeof script !== "string" || !isAbsolute(script)))
	) {
		throw new Error("The desktop launcher ownership record could not be verified; no files were changed.");
	}
	return { version: 1, owner: launcherId, prefix, entry, manifest, script };
}

async function isOwnerEntryLive(other: ExclusiveLauncherOwner, expectedConfigDir: string): Promise<boolean> {
	const entryPresent = await lstat(other.entry).then(
		() => true,
		(error: unknown) => !missing(error),
	);
	const manifestPresent = await lstat(other.manifest).then(
		() => true,
		(error: unknown) => !missing(error),
	);
	if (!entryPresent && !manifestPresent) return false;
	try {
		const raw = await contents(other.manifest);
		if (raw !== null) {
			const parsed = JSON.parse(raw) as {
				launch?: { pantermLauncher?: unknown; pantermConfig?: unknown };
			} | null;
			const recordedScript = typeof parsed?.launch?.pantermLauncher === "string" ? parsed.launch.pantermLauncher : null;
			const recordedConfigDir =
				recordedScript !== null
					? await canonicalizePrefix(dirname(recordedScript))
					: typeof parsed?.launch?.pantermConfig === "string"
						? await canonicalizePrefix(parsed.launch.pantermConfig)
						: null;
			if (recordedConfigDir !== expectedConfigDir) return false;
		}
	} catch {
		// Conservatively keep unreadable, symlinked, or tampered entries protected as live owners.
		return true;
	}
	return true;
}

function exclusiveOwnerConflictError(other: ExclusiveLauncherOwner): string {
	const uninstall = `pancode gui launcher uninstall --prefix '${other.prefix.replaceAll("'", "'\\''")}'`;
	return `The desktop launcher files are already owned by ${other.entry}. Remove it with ${uninstall}, then run this command again.`;
}

async function rollbackWrittenFiles(
	writtenFiles: readonly WrittenFileRecord[],
	originalError: unknown,
): Promise<never> {
	const rollbackErrors: unknown[] = [];
	for (let i = writtenFiles.length - 1; i >= 0; i -= 1) {
		const record = writtenFiles[i];
		if (record === undefined) continue;
		try {
			const current = await readFileSnapshot(record.path);
			// Restore or unlink only when the exact file this publish wrote is still in place.
			if (!sameSnapshot(current, record.written)) continue;
			if (record.prior !== null) {
				await replaceAtomic(record.path, record.prior.bytes, record.prior.mode, true);
			} else {
				await unlink(record.path).catch((unlinkError: NodeJS.ErrnoException) => {
					if (!missing(unlinkError)) throw unlinkError;
				});
			}
		} catch (restoreError) {
			if (!(restoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(restoreError);
		}
	}
	if (rollbackErrors.length > 0) {
		throw new Error("Desktop entry update failed (rollback also failed: could not restore launcher files)", {
			cause: new AggregateError([originalError, ...rollbackErrors], "Update and rollback failed"),
		});
	}
	throw originalError;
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
		if (owned && typeof value.pantermConfigSha256 === "string") {
			const configPath =
				typeof value.launch?.pantermLauncher === "string"
					? join(dirname(value.launch.pantermLauncher), "config.toml")
					: typeof value.launch?.pantermConfig === "string"
						? join(value.launch.pantermConfig, "config.toml")
						: null;
			if (configPath !== null) {
				const configText = await read(configPath);
				if (configText !== null && sha256Hex(configText) !== value.pantermConfigSha256) owned = false;
			}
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
const NATIVE_ENTRY_SUFFIX = join("lib", "node_modules", "pancode", "dist", "gui", "server.js");

/** Verified native installer root for a packaged GUI entry `<root>/versions/<ver>/lib/node_modules/pancode/dist/gui/server.js`, or null. */
function nativeInstallRootFromEntry(entryPath: string): string | null {
	if (!entryPath.endsWith(sep + NATIVE_ENTRY_SUFFIX)) return null;
	const versions = dirname(entryPath.slice(0, -(NATIVE_ENTRY_SUFFIX.length + 1)));
	if (basename(versions) !== "versions") return null;
	const root = dirname(versions);
	return readInstallerRecord(root) === null ? null : root;
}

async function sameLauncherInstall(recorded: LaunchPaths, launch: LaunchPaths): Promise<boolean> {
	if (recorded.background !== launch.background) return false;
	if (
		recorded.node === launch.node &&
		recorded.entry === launch.entry &&
		recorded.loader === launch.loader &&
		recorded.icon === launch.icon
	) {
		return true;
	}
	const [recordedEntry, launchEntry] = await Promise.all([
		realpath(recorded.entry).catch(() => null),
		realpath(launch.entry).catch(() => null),
	]);
	if (recordedEntry === null || launchEntry === null) return false;
	const recordedRoot = nativeInstallRootFromEntry(recordedEntry);
	return recordedRoot !== null && recordedRoot === nativeInstallRootFromEntry(launchEntry);
}

export async function installLauncher(
	prefix: string,
	paths: LaunchPaths,
	platform: NodeJS.Platform = process.platform,
	manifestDir?: string,
	/** Writes files the entry names (PanCode's PanTerm configuration and launcher) once no other entry is in the way. */
	publishTargets?: PublishTargets,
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
	await launcherFiles(prefix, platform);
	const canonicalPrefix = await canonicalizePrefix(prefix);
	const canonicalEntry = join(canonicalPrefix, "applications", names.entry);
	const canonicalManifest = join(canonicalPrefix, "applications", names.manifest);
	const sharedConfigDir = launch.pantermLauncher
		? await canonicalizePrefix(dirname(launch.pantermLauncher))
		: launch.pantermConfig
			? await canonicalizePrefix(launch.pantermConfig)
			: null;
	const canonicalLauncher =
		launch.pantermLauncher && sharedConfigDir ? join(sharedConfigDir, basename(launch.pantermLauncher)) : null;
	const isPrivatePrefix =
		sharedConfigDir !== null && (await isPrivatePrefixLauncherDir(sharedConfigDir, canonicalPrefix));
	const exclusiveOwnerPath =
		sharedConfigDir !== null && !isPrivatePrefix ? join(sharedConfigDir, EXCLUSIVE_OWNER_FILENAME) : null;
	const configLockTarget = sharedConfigDir !== null ? join(sharedConfigDir, EXCLUSIVE_OWNER_FILENAME) : null;
	if (sharedConfigDir !== null) {
		await assertDirectoryNotSymlink(sharedConfigDir, "Launcher directory");
		await assertDirectoryNotSymlink(join(sharedConfigDir, "themes"), "Launcher themes directory");
	}
	const lockTargets = [canonicalEntry, ...(configLockTarget ? [configLockTarget] : [])];
	return withLauncherLocks(lockTargets, async () => {
		const state = await launcherStatus(prefix, platform);
		const existingEntrySnapshot = state.status === "installed" ? await readFileSnapshot(state.entry) : null;
		const existingManifestSnapshot = state.status === "installed" ? await readFileSnapshot(state.manifest) : null;
		const existingEntry = existingEntrySnapshot?.bytes.toString("utf8") ?? null;
		const current = state.status === "installed" && existingEntry === entry;
		let refreshSameInstall = false;
		if (!current && state.status === "installed") {
			try {
				const recorded = (JSON.parse((await contents(state.manifest)) ?? "null") as { launch?: LaunchPaths } | null)
					?.launch;
				refreshSameInstall = recorded !== undefined && (await sameLauncherInstall(recorded, launch));
			} catch {
				refreshSameInstall = false;
			}
		}
		if (!current && !refreshSameInstall && state.status !== "absent") throw new Error(await launcherClash(state, prefix));

		const sharedConfigPath = sharedConfigDir ? join(sharedConfigDir, "config.toml") : null;
		const sharedManagedPaths = sharedConfigDir
			? [
					...new Set([
						...(canonicalLauncher ? [canonicalLauncher] : []),
						join(sharedConfigDir, "config.toml"),
						join(sharedConfigDir, "themes", "pancode-dark.toml"),
						join(sharedConfigDir, "themes", "pancode-light.toml"),
						...(publishTargets?.targets?.map((target) => target.path) ?? []),
					]),
				]
			: [];
		const priorSharedSnapshots = new Map<string, FileSnapshot | null>();
		for (const targetPath of sharedManagedPaths) {
			priorSharedSnapshots.set(targetPath, await readSafeSnapshot(targetPath));
		}
		const priorLauncher = canonicalLauncher !== null ? (priorSharedSnapshots.get(canonicalLauncher) ?? null) : null;
		const priorConfig = sharedConfigPath !== null ? (priorSharedSnapshots.get(sharedConfigPath) ?? null) : null;
		const hasExistingSharedArtifact = priorLauncher !== null || priorConfig !== null;
		const priorOwnerSnapshot = exclusiveOwnerPath !== null ? await readSafeSnapshot(exclusiveOwnerPath) : null;
		const parsedPriorOwner =
			priorOwnerSnapshot !== null ? parseExclusiveOwner(priorOwnerSnapshot.bytes.toString("utf8")) : null;
		let activePriorOwner: ExclusiveLauncherOwner | null = null;
		if (parsedPriorOwner !== null && sharedConfigDir !== null) {
			if (parsedPriorOwner.entry === canonicalEntry) {
				activePriorOwner = parsedPriorOwner;
			} else if (await isOwnerEntryLive(parsedPriorOwner, sharedConfigDir)) {
				throw new Error(exclusiveOwnerConflictError(parsedPriorOwner));
			}
		}

		let skipSharedPublish = false;
		if (
			sharedConfigDir !== null &&
			!isPrivatePrefix &&
			activePriorOwner === null &&
			hasExistingSharedArtifact &&
			publishTargets !== undefined
		) {
			if (state.status === "absent") {
				// Refuse to overwrite or adopt existing unrecorded launcher files that may belong to another desktop prefix.
				throw new Error(
					"Existing desktop launcher files have no exclusive ownership record and may be shared with another desktop entry. Uninstall any existing PanCode desktop launcher first, then run this command again.",
				);
			}
			// On refresh of a legacy unrecorded entry, avoid mutating a possibly shared script/config unless already identical.
			const declaredTargets = publishTargets.targets;
			if (!declaredTargets || declaredTargets.length === 0) {
				throw new Error(
					"The existing desktop launcher files have no exclusive ownership record and may be shared with another desktop entry. Uninstall and reinstall this desktop entry to move it to a private launcher directory.",
				);
			}
			let allTargetsMatchOnDisk = true;
			for (const target of declaredTargets) {
				const snap = priorSharedSnapshots.get(target.path) ?? null;
				if (snap === null || !snap.bytes.equals(Buffer.from(target.content))) {
					allTargetsMatchOnDisk = false;
					break;
				}
				if (target.path === canonicalLauncher && !(await isExecutableByCurrentUser(target.path))) {
					allTargetsMatchOnDisk = false;
					break;
				}
			}
			if (!allTargetsMatchOnDisk) {
				throw new Error(
					"The existing desktop launcher files have no exclusive ownership record and may be shared with another desktop entry. Uninstall and reinstall this desktop entry to move it to a private launcher directory.",
				);
			}
			skipSharedPublish = true;
		}

		const writtenFiles: WrittenFileRecord[] = [];
		const publishedSharedSnapshots = new Map<string, FileSnapshot | null>();
		try {
			if (sharedConfigDir !== null && publishTargets !== undefined && !skipSharedPublish) {
				if (publishTargets.targets && publishTargets.targets.length > 0) {
					for (const target of publishTargets.targets) {
						const prior = priorSharedSnapshots.get(target.path) ?? null;
						const nextBytes = Buffer.from(target.content);
						const alreadyMatches =
							prior?.bytes.equals(nextBytes) &&
							(!target.exactMode || prior.mode === target.mode) &&
							(target.path !== canonicalLauncher || (await isExecutableByCurrentUser(target.path)));
						if (alreadyMatches) {
							publishedSharedSnapshots.set(target.path, prior);
							continue;
						}
						const written = await writeTrackedAtomic(
							writtenFiles,
							target.path,
							nextBytes,
							target.mode,
							target.exactMode,
							prior,
						);
						publishedSharedSnapshots.set(target.path, written);
					}
				} else {
					await publishTargets();
				}
			}
			for (const targetPath of sharedManagedPaths) {
				if (!publishedSharedSnapshots.has(targetPath)) {
					const snap =
						publishTargets !== undefined && !skipSharedPublish && !publishTargets.targets
							? await readFileSnapshot(targetPath)
							: (priorSharedSnapshots.get(targetPath) ?? null);
					publishedSharedSnapshots.set(targetPath, snap);
				}
			}
			const publishedLauncher =
				canonicalLauncher !== null ? (publishedSharedSnapshots.get(canonicalLauncher) ?? null) : null;
			const pantermLauncherSha256 = publishedLauncher?.sha256;
			const pantermConfigSha256 =
				sharedConfigPath !== null ? publishedSharedSnapshots.get(sharedConfigPath)?.sha256 : undefined;
			const manifestPayload = `${JSON.stringify({
				version: 1,
				owner: launcherId,
				sha256: sha256Hex(entry),
				...(pantermLauncherSha256 !== undefined ? { pantermLauncherSha256 } : {}),
				...(pantermConfigSha256 !== undefined ? { pantermConfigSha256 } : {}),
				...(recentFolders && recentFolders.length > 0 ? { recentFolders } : {}),
				launch,
			})}\n`;
			if (current || refreshSameInstall) {
				if (refreshSameInstall) {
					await writeTrackedAtomic(
						writtenFiles,
						state.entry,
						entry,
						existingEntrySnapshot?.mode ?? 0o644,
						existingEntrySnapshot !== null,
						existingEntrySnapshot,
					);
				}
				const existingManifest = existingManifestSnapshot?.bytes.toString("utf8") ?? null;
				if (existingManifest !== manifestPayload) {
					await writeTrackedAtomic(writtenFiles, state.manifest, manifestPayload, 0o600, true, existingManifestSnapshot);
				}
			} else {
				await makeDirectory(state.directory);
				await launcherFiles(prefix, platform);
				try {
					const writtenEntry = await writeExclusiveFile(state.entry, Buffer.from(entry), 0o644);
					writtenFiles.push({ path: state.entry, prior: null, written: writtenEntry });
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EEXIST")
						throw new Error(
							"Another launcher installation created the desktop entry. Wait for it to finish, then retry or inspect launcher status.",
						);
					throw error;
				}
				const writtenManifest = await writeExclusiveFile(state.manifest, Buffer.from(manifestPayload), 0o600);
				writtenFiles.push({ path: state.manifest, prior: null, written: writtenManifest });
			}
			// Record exclusive single-owner proof only when creating shared launcher files from absent or already owning them.
			// Never claim exclusive ownership on a refresh of pre-existing unrecorded (possibly shared) files.
			const createdSharedFromAbsent =
				publishTargets !== undefined &&
				!skipSharedPublish &&
				!hasExistingSharedArtifact &&
				(publishedLauncher !== null ||
					(sharedConfigPath !== null && (publishedSharedSnapshots.get(sharedConfigPath) ?? null) !== null));
			const shouldWriteExclusiveOwner =
				exclusiveOwnerPath !== null &&
				(createdSharedFromAbsent || (activePriorOwner !== null && activePriorOwner.entry === canonicalEntry));
			if (shouldWriteExclusiveOwner && exclusiveOwnerPath !== null) {
				const nextOwnerPayload = `${JSON.stringify({
					version: 1,
					owner: launcherId,
					prefix: canonicalPrefix,
					entry: canonicalEntry,
					manifest: canonicalManifest,
					script: canonicalLauncher,
				})}\n`;
				const existingOwnerText = priorOwnerSnapshot?.bytes.toString("utf8") ?? null;
				if (existingOwnerText !== nextOwnerPayload) {
					await writeTrackedAtomic(writtenFiles, exclusiveOwnerPath, nextOwnerPayload, 0o600, true, priorOwnerSnapshot);
				}
			}
			const markerDir = launch.pantermLauncher ? dirname(launch.pantermLauncher) : launch.pantermConfig;
			if (markerDir !== undefined) {
				await syncStartMaximizedMarker(markerDir, readUserWindowSettings().windowStartState === "maximized").catch(
					() => undefined,
				);
			}
			return launcherStatus(prefix, platform);
		} catch (error) {
			return await rollbackWrittenFiles(writtenFiles, error);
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
	const canonicalPrefix = await canonicalizePrefix(prefix);
	const canonicalEntry = join(canonicalPrefix, "applications", names.entry);
	const readRecordedLauncher = async (): Promise<{
		script: string | null;
		configDir: string | null;
		hash: string | null;
		configHash: string | null;
	}> => {
		try {
			const manifest = JSON.parse((await contents(files.manifest)) ?? "null") as {
				pantermLauncherSha256?: unknown;
				pantermConfigSha256?: unknown;
				launch?: { pantermLauncher?: unknown; pantermConfig?: unknown };
			};
			const script = typeof manifest?.launch?.pantermLauncher === "string" ? manifest.launch.pantermLauncher : null;
			const configDir =
				script !== null
					? dirname(script)
					: typeof manifest?.launch?.pantermConfig === "string"
						? manifest.launch.pantermConfig
						: null;
			return {
				script,
				configDir,
				hash: typeof manifest?.pantermLauncherSha256 === "string" ? manifest.pantermLauncherSha256 : null,
				configHash: typeof manifest?.pantermConfigSha256 === "string" ? manifest.pantermConfigSha256 : null,
			};
		} catch {
			return { script: null, configDir: null, hash: null, configHash: null };
		}
	};
	for (let attempt = 0; attempt < 2; attempt += 1) {
		const peeked = await readRecordedLauncher();
		let lockOwnerPath: string | null = null;
		let canonicalConfigDir: string | null = null;
		if (peeked.configDir) {
			try {
				const dirInfo = await lstat(peeked.configDir);
				if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory())
					throw new Error("Launcher directory must be a directory, not a symlink.");
				canonicalConfigDir = await canonicalizePrefix(peeked.configDir);
				lockOwnerPath = join(canonicalConfigDir, EXCLUSIVE_OWNER_FILENAME);
			} catch (error) {
				if (!missing(error)) throw error;
			}
		}
		const lockTargets = [canonicalEntry, ...(lockOwnerPath ? [lockOwnerPath] : [])];
		const outcome = await withLauncherLocks(lockTargets, async () => {
			const state = await launcherStatus(prefix, platform);
			if (state.status === "conflict") throw new Error("Launcher ownership could not be verified; no files were removed.");
			if (state.status === "installed" || state.status === "unavailable") {
				const recorded = await readRecordedLauncher();
				const recordedConfigDirExists =
					recorded.configDir !== null &&
					(await lstat(recorded.configDir).then(
						(info) => info.isDirectory() && !info.isSymbolicLink(),
						() => false,
					));
				if (
					attempt === 0 &&
					(recorded.script !== peeked.script ||
						recorded.configDir !== peeked.configDir ||
						(recordedConfigDirExists && lockOwnerPath === null))
				) {
					return null;
				}
				const canonicalScript =
					recorded.script !== null && canonicalConfigDir !== null
						? join(canonicalConfigDir, basename(recorded.script))
						: null;
				const isPrivatePrefix =
					canonicalConfigDir !== null && (await isPrivatePrefixLauncherDir(canonicalConfigDir, canonicalPrefix));
				const ownerSnapshot = !isPrivatePrefix && lockOwnerPath !== null ? await readSafeSnapshot(lockOwnerPath) : null;
				const ownerRecord = ownerSnapshot !== null ? parseExclusiveOwner(ownerSnapshot.bytes.toString("utf8")) : null;
				const exclusivelyOwnedBySelf =
					isPrivatePrefix ||
					(ownerRecord !== null &&
						ownerRecord.entry === canonicalEntry &&
						(ownerRecord.script === null || ownerRecord.script === canonicalScript));
				await unlink(state.entry);
				await unlink(state.manifest);
				// Never delete possibly shared pre-existing files unless this prefix proves exclusive ownership.
				if (exclusivelyOwnedBySelf) {
					if (recorded.script !== null && recorded.hash !== null) {
						const launcherText = await contents(recorded.script).catch(() => null);
						if (launcherText !== null && sha256Hex(launcherText) === recorded.hash) {
							await unlink(recorded.script).catch((error: NodeJS.ErrnoException) => {
								if (!missing(error)) throw error;
							});
						}
					}
					if (recorded.configDir !== null && recorded.configHash !== null) {
						await unlink(join(recorded.configDir, START_MAXIMIZED_MARKER)).catch((error: NodeJS.ErrnoException) => {
							if (!missing(error)) throw error;
						});
						const configFile = join(recorded.configDir, "config.toml");
						const configText = await contents(configFile).catch(() => null);
						if (configText !== null && sha256Hex(configText) === recorded.configHash) {
							await unlink(configFile).catch((error: NodeJS.ErrnoException) => {
								if (!missing(error)) throw error;
							});
						}
					}
					if (!isPrivatePrefix && ownerRecord !== null && lockOwnerPath !== null) {
						await unlink(lockOwnerPath).catch((error: NodeJS.ErrnoException) => {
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
 * on Linux uses a per-prefix private launcher wrapper with default-terminal fallback whenever a terminal command exists.
 */
async function pantermEntry(
	paths: LaunchPaths,
	platform: NodeJS.Platform,
	prefix: string,
): Promise<{ paths: LaunchPaths; recentFolders?: readonly string[]; publish?: PublishTargets } | null> {
	if (platform === "linux") {
		const resolved = await linuxDesktopEntryConfig(paths, { prefix });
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
	// The sign-in entry and start-maximized marker follow the default window launcher.
	const sync = values.prefix === undefined ? await import("./login-entry.js") : null;
	if (command === "sync" && sync !== null && positionals.length <= 2) {
		const target = positionals[1];
		if (target !== undefined && target !== "openAtLogin" && target !== "windowStartState")
			throw new Error("Usage: pancode gui launcher sync [openAtLogin|windowStartState]");
		const notice = await sync.syncWindowSettings(target ? { only: target } : {});
		if (notice !== null) console.log(notice);
		return;
	}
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
		command === "install" && (platform === "linux" || platform === "darwin")
			? await pantermEntry(paths, platform, prefix)
			: null;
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
	else if (command === "install" && sync !== null) {
		const notice = await sync.syncWindowSettings();
		if (notice !== null) console.error(notice);
	} else if (command === "uninstall" && sync !== null) {
		await (await sync.ownedLoginEntry())?.remove();
	}
}
