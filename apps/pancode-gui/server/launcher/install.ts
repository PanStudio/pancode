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
import { canonicalizePrefix, linuxDesktopEntryConfig, type PublishTargets, terminalCommand } from "./panterm.js";
import { RECENT_LAUNCHER_LIMIT } from "./recent-folders.js";

const names = { entry: `${launcherId}.desktop`, manifest: `${launcherId}.desktop.owner.json` };
const SHARED_OWNER_FILENAME = "launcher.owner.json";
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

interface SharedLauncherOwnerEntry {
	prefix: string;
	entry: string;
	manifest: string;
}

interface SharedLauncherOwnerRecord {
	version: 1;
	owner: typeof launcherId;
	script: string | null;
	entries: SharedLauncherOwnerEntry[];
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

async function replaceAtomic(target: string, payload: string | Buffer, mode: number, exactMode = false): Promise<void> {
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
}

function parseSharedOwnerRecord(raw: string): SharedLauncherOwnerRecord {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("The shared desktop launcher ownership record is unreadable; no files were changed.");
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		(parsed as { version?: unknown }).version !== 1 ||
		(parsed as { owner?: unknown }).owner !== launcherId
	) {
		throw new Error("The shared desktop launcher ownership record could not be verified; no files were changed.");
	}
	const scriptValue = (parsed as { script?: unknown }).script;
	if (scriptValue !== null && (typeof scriptValue !== "string" || !isAbsolute(scriptValue))) {
		throw new Error("The shared desktop launcher ownership record could not be verified; no files were changed.");
	}
	const rawEntries = (parsed as { entries?: unknown }).entries;
	if (!Array.isArray(rawEntries)) {
		throw new Error("The shared desktop launcher ownership record could not be verified; no files were changed.");
	}
	const entries: SharedLauncherOwnerEntry[] = [];
	for (const item of rawEntries) {
		if (
			typeof item !== "object" ||
			item === null ||
			typeof (item as { prefix?: unknown }).prefix !== "string" ||
			!isAbsolute((item as { prefix: string }).prefix) ||
			typeof (item as { entry?: unknown }).entry !== "string" ||
			!isAbsolute((item as { entry: string }).entry) ||
			typeof (item as { manifest?: unknown }).manifest !== "string" ||
			!isAbsolute((item as { manifest: string }).manifest)
		) {
			throw new Error("The shared desktop launcher ownership record could not be verified; no files were changed.");
		}
		entries.push({
			prefix: (item as { prefix: string }).prefix,
			entry: (item as { entry: string }).entry,
			manifest: (item as { manifest: string }).manifest,
		});
	}
	return { version: 1, owner: launcherId, script: scriptValue, entries };
}

async function isOwnerEntryLive(
	other: SharedLauncherOwnerEntry,
	expectedConfigDir: string,
	expectedScript: string | null,
): Promise<boolean> {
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
			if (expectedScript !== null && recordedScript !== null) {
				const canonicalRecordedScript = join(recordedConfigDir, basename(recordedScript));
				if (canonicalRecordedScript !== expectedScript) return false;
			}
		}
	} catch {
		// Conservatively keep unreadable, symlinked, or tampered entries protected as live owners.
		return true;
	}
	return true;
}

async function liveOtherSharedOwners(
	record: SharedLauncherOwnerRecord | null,
	selfCanonicalEntry: string,
	expectedConfigDir: string,
	expectedScript: string | null,
): Promise<SharedLauncherOwnerEntry[]> {
	if (record === null) return [];
	const live: SharedLauncherOwnerEntry[] = [];
	const seen = new Set<string>();
	for (const other of record.entries) {
		if (other.entry === selfCanonicalEntry || seen.has(other.entry)) continue;
		seen.add(other.entry);
		if (await isOwnerEntryLive(other, expectedConfigDir, expectedScript)) live.push(other);
	}
	return live;
}

function sharedOwnerConflictError(other: SharedLauncherOwnerEntry): string {
	const uninstall = `pancode gui launcher uninstall --prefix '${other.prefix.replaceAll("'", "'\\''")}'`;
	return `The shared PanCode desktop launcher files are already owned by ${other.entry}. Remove it with ${uninstall}, then run this command again.`;
}

async function ownerEntryHashesMatchOnDisk(
	other: SharedLauncherOwnerEntry,
	scriptPath: string | null,
	configPath: string,
	snapshots: ReadonlyMap<string, FileSnapshot | null>,
): Promise<boolean> {
	try {
		const raw = await contents(other.manifest);
		if (raw === null) return false;
		const parsed = JSON.parse(raw) as { pantermLauncherSha256?: unknown; pantermConfigSha256?: unknown } | null;
		if (scriptPath !== null && typeof parsed?.pantermLauncherSha256 === "string") {
			const scriptSnap = snapshots.get(scriptPath) ?? null;
			if (scriptSnap === null || scriptSnap.sha256 !== parsed.pantermLauncherSha256) return false;
		}
		if (typeof parsed?.pantermConfigSha256 === "string") {
			const cfgSnap = snapshots.get(configPath) ?? null;
			if (cfgSnap === null || cfgSnap.sha256 !== parsed.pantermConfigSha256) return false;
		}
		return true;
	} catch {
		return false;
	}
}

async function rollbackFileSnapshot(
	filePath: string,
	prior: FileSnapshot | null,
	published: FileSnapshot | null,
	publishFinished: boolean,
): Promise<void> {
	const current = await readFileSnapshot(filePath);
	if (publishFinished) {
		// Only roll back when this call actually mutated the file and still owns the exact published inode/bytes/mode.
		if (sameSnapshot(prior, published) || !sameSnapshot(current, published)) return;
	} else if (sameSnapshot(current, prior)) {
		return;
	}
	if (prior !== null) {
		await replaceAtomic(filePath, prior.bytes, prior.mode, true);
	} else if (current !== null) {
		await unlink(filePath).catch((unlinkError: NodeJS.ErrnoException) => {
			if (!missing(unlinkError)) throw unlinkError;
		});
	}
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
	const sharedOwnerPath = sharedConfigDir ? join(sharedConfigDir, SHARED_OWNER_FILENAME) : null;
	if (sharedConfigDir !== null) {
		await assertDirectoryNotSymlink(sharedConfigDir, "Launcher directory");
		await assertDirectoryNotSymlink(join(sharedConfigDir, "themes"), "Launcher themes directory");
	}
	const lockTargets = [canonicalEntry, ...(sharedOwnerPath ? [sharedOwnerPath] : [])];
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
		const priorOwnerSnapshot = sharedOwnerPath ? await readSafeSnapshot(sharedOwnerPath) : null;
		const priorOwnerRecord =
			priorOwnerSnapshot !== null ? parseSharedOwnerRecord(priorOwnerSnapshot.bytes.toString("utf8")) : null;
		if (priorOwnerRecord !== null && sharedConfigDir !== null && priorOwnerRecord.script !== canonicalLauncher) {
			const otherForPriorScript = await liveOtherSharedOwners(
				priorOwnerRecord,
				canonicalEntry,
				sharedConfigDir,
				priorOwnerRecord.script,
			);
			const conflictOwner = otherForPriorScript[0];
			if (conflictOwner !== undefined) throw new Error(sharedOwnerConflictError(conflictOwner));
		}
		const liveOtherOwners =
			sharedConfigDir !== null
				? await liveOtherSharedOwners(priorOwnerRecord, canonicalEntry, sharedConfigDir, canonicalLauncher)
				: [];

		let skipSharedPublish = false;
		if (sharedConfigDir !== null && liveOtherOwners.length > 0) {
			const firstOther = liveOtherOwners[0];
			if (firstOther === undefined) throw new Error("Unexpected empty shared owner list.");
			if (sharedConfigPath !== null) {
				// Never share or adopt files when any live owner's recorded hashes disagree with what is on disk.
				for (const other of liveOtherOwners) {
					const matches = await ownerEntryHashesMatchOnDisk(
						other,
						canonicalLauncher,
						sharedConfigPath,
						priorSharedSnapshots,
					);
					if (!matches) throw new Error(sharedOwnerConflictError(other));
				}
			}
			if (publishTargets !== undefined) {
				const declaredTargets = publishTargets.targets;
				if (!declaredTargets || declaredTargets.length === 0) {
					// An opaque publisher cannot prove pre-mutation that it leaves another prefix's shared files untouched.
					throw new Error(sharedOwnerConflictError(firstOther));
				}
				const allTargetsMatchOnDisk = declaredTargets.every((target) => {
					const snap = priorSharedSnapshots.get(target.path) ?? null;
					if (snap === null) return false;
					if (!snap.bytes.equals(Buffer.from(target.content))) return false;
					if (target.path === canonicalLauncher && (snap.mode & 0o111) === 0) return false;
					return true;
				});
				if (!allTargetsMatchOnDisk) throw new Error(sharedOwnerConflictError(firstOther));
				skipSharedPublish = true;
			}
		} else if (
			sharedConfigDir !== null &&
			priorOwnerRecord === null &&
			state.status === "absent" &&
			publishTargets !== undefined &&
			canonicalLauncher !== null &&
			(priorSharedSnapshots.get(canonicalLauncher) ?? null) !== null
		) {
			// Refuse to overwrite or adopt an existing unrecorded launch.sh that may belong to another prefix or user script.
			throw new Error(
				"An existing desktop launcher script has no ownership record and may belong to another desktop entry. Uninstall any existing PanCode desktop launcher first, then run this command again.",
			);
		}

		const managesSharedTargets = sharedConfigDir !== null && publishTargets !== undefined && !skipSharedPublish;
		let publishTargetsFinished = false;
		const publishedSharedSnapshots = new Map<string, FileSnapshot | null>();
		let entryReplaced = false;
		let entryCreated = false;
		let writtenEntrySnapshot: FileSnapshot | null = null;
		let manifestReplaced = false;
		let manifestCreated = false;
		let writtenManifestSnapshot: FileSnapshot | null = null;
		let ownerUpdated = false;
		let writtenOwnerSnapshot: FileSnapshot | null = null;
		try {
			if (managesSharedTargets) {
				await publishTargets?.();
				publishTargetsFinished = true;
			}
			for (const targetPath of sharedManagedPaths) {
				const snap = managesSharedTargets
					? await readFileSnapshot(targetPath)
					: (priorSharedSnapshots.get(targetPath) ?? null);
				publishedSharedSnapshots.set(targetPath, snap);
			}
			const pantermLauncherSha256 =
				canonicalLauncher !== null ? publishedSharedSnapshots.get(canonicalLauncher)?.sha256 : undefined;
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
			const nextOwnerPayload =
				sharedOwnerPath !== null
					? `${JSON.stringify({
							version: 1,
							owner: launcherId,
							script: canonicalLauncher,
							entries: [...liveOtherOwners, { prefix: canonicalPrefix, entry: canonicalEntry, manifest: canonicalManifest }],
						})}\n`
					: null;
			if (current || refreshSameInstall) {
				if (refreshSameInstall) {
					await replaceAtomic(state.entry, entry, existingEntrySnapshot?.mode ?? 0o644, existingEntrySnapshot !== null);
					entryReplaced = true;
					writtenEntrySnapshot = await readFileSnapshot(state.entry);
				}
				const existingManifest = existingManifestSnapshot?.bytes.toString("utf8") ?? null;
				if (existingManifest !== manifestPayload) {
					await replaceAtomic(state.manifest, manifestPayload, 0o600, true);
					manifestReplaced = true;
					writtenManifestSnapshot = await readFileSnapshot(state.manifest);
				}
			} else {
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
				manifestCreated = true;
				writtenManifestSnapshot = await readFileSnapshot(state.manifest);
			}
			if (sharedOwnerPath !== null && nextOwnerPayload !== null) {
				const existingOwnerText = priorOwnerSnapshot?.bytes.toString("utf8") ?? null;
				if (existingOwnerText !== nextOwnerPayload) {
					await makeDirectory(dirname(sharedOwnerPath));
					await replaceAtomic(sharedOwnerPath, nextOwnerPayload, 0o600, true);
					ownerUpdated = true;
					writtenOwnerSnapshot = await readFileSnapshot(sharedOwnerPath);
				}
			}
			return launcherStatus(prefix, platform);
		} catch (error) {
			const rollbackErrors: unknown[] = [];
			if (ownerUpdated && sharedOwnerPath !== null && writtenOwnerSnapshot !== null) {
				try {
					await rollbackFileSnapshot(sharedOwnerPath, priorOwnerSnapshot, writtenOwnerSnapshot, true);
				} catch (ownerRestoreError) {
					if (!(ownerRestoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(ownerRestoreError);
				}
			}
			if (manifestReplaced && existingManifestSnapshot !== null && writtenManifestSnapshot !== null) {
				try {
					await rollbackFileSnapshot(state.manifest, existingManifestSnapshot, writtenManifestSnapshot, true);
				} catch (manifestRestoreError) {
					if (!(manifestRestoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(manifestRestoreError);
				}
			}
			if (manifestCreated && writtenManifestSnapshot !== null) {
				try {
					await rollbackFileSnapshot(state.manifest, null, writtenManifestSnapshot, true);
				} catch (manifestUnlinkError) {
					if (!(manifestUnlinkError instanceof UnsafeLauncherFile)) rollbackErrors.push(manifestUnlinkError);
				}
			}
			if (entryReplaced && existingEntrySnapshot !== null && writtenEntrySnapshot !== null) {
				try {
					await rollbackFileSnapshot(state.entry, existingEntrySnapshot, writtenEntrySnapshot, true);
				} catch (restoreError) {
					if (!(restoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(restoreError);
				}
			}
			if (entryCreated && writtenEntrySnapshot !== null) {
				try {
					await rollbackFileSnapshot(state.entry, null, writtenEntrySnapshot, true);
				} catch (unlinkError) {
					if (!(unlinkError instanceof UnsafeLauncherFile)) rollbackErrors.push(unlinkError);
				}
			}
			if (managesSharedTargets) {
				for (const targetPath of sharedManagedPaths) {
					try {
						await rollbackFileSnapshot(
							targetPath,
							priorSharedSnapshots.get(targetPath) ?? null,
							publishedSharedSnapshots.get(targetPath) ?? null,
							publishTargetsFinished,
						);
					} catch (targetRestoreError) {
						if (!(targetRestoreError instanceof UnsafeLauncherFile)) rollbackErrors.push(targetRestoreError);
					}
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
	const canonicalPrefix = await canonicalizePrefix(prefix);
	const canonicalEntry = join(canonicalPrefix, "applications", names.entry);
	const readRecordedLauncher = async (): Promise<{
		script: string | null;
		configDir: string | null;
		hash: string | null;
	}> => {
		try {
			const manifest = JSON.parse((await contents(files.manifest)) ?? "null") as {
				pantermLauncherSha256?: unknown;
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
			};
		} catch {
			return { script: null, configDir: null, hash: null };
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
				lockOwnerPath = join(canonicalConfigDir, SHARED_OWNER_FILENAME);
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
				const ownerSnapshot = lockOwnerPath !== null ? await readSafeSnapshot(lockOwnerPath) : null;
				const ownerRecord = ownerSnapshot !== null ? parseSharedOwnerRecord(ownerSnapshot.bytes.toString("utf8")) : null;
				const ownerScript = ownerRecord?.script ?? canonicalScript;
				const remainingOwners =
					canonicalConfigDir !== null
						? await liveOtherSharedOwners(ownerRecord, canonicalEntry, canonicalConfigDir, ownerScript)
						: [];
				await unlink(state.entry);
				await unlink(state.manifest);
				if (remainingOwners.length > 0 && lockOwnerPath !== null && ownerRecord !== null) {
					const updatedOwnerPayload = `${JSON.stringify({
						version: 1,
						owner: launcherId,
						script: ownerRecord.script,
						entries: remainingOwners,
					})}\n`;
					await replaceAtomic(lockOwnerPath, updatedOwnerPayload, 0o600, true);
				} else {
					if (recorded.script !== null && recorded.hash !== null) {
						const launcherText = await contents(recorded.script).catch(() => null);
						if (launcherText !== null && sha256Hex(launcherText) === recorded.hash) {
							await unlink(recorded.script).catch((error: NodeJS.ErrnoException) => {
								if (!missing(error)) throw error;
							});
						}
					}
					if (ownerRecord !== null && lockOwnerPath !== null && ownerRecord.script === canonicalScript) {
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
 * on Linux uses the stable launcher wrapper with default-terminal fallback whenever a terminal command exists.
 */
async function pantermEntry(
	paths: LaunchPaths,
	platform: NodeJS.Platform,
): Promise<{ paths: LaunchPaths; recentFolders?: readonly string[]; publish?: PublishTargets } | null> {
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
