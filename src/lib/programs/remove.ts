// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	type Stats,
} from "node:fs";
import { join, normalize, relative, resolve } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import { programsRoot, statOrNull } from "./paths.js";
import { findPinnedProgram } from "./registry.js";
import type { PinnedProgram, PinnedProgramDownload, ProgramPlatform } from "./types.js";

/**
 * Deleting vendored installs, pruning superseded versions, and verifying PanCode-owned
 * program directories under `<data>/tools/<id>/`.
 *
 * Every deletion and launch verification resolves the tool root once by realpath under
 * PanCode's real data directory (or an explicit root), rejects symlinks and junctions,
 * and requires a regular `pancode-install.json` receipt opened with `O_NOFOLLOW`.
 *
 * Both explicit `removeProgram` and automatic pruning delete only real version and stale
 * staging directories carrying PanCode's own receipt, moved into a sibling quarantine
 * directory and re-verified before recursive deletion. Unowned, malformed, symlinked,
 * and non-version entries are preserved.
 */

interface ProgramRemoveOptions {
	/** Vendor root override. Defaults to the data root's `tools` directory. */
	root?: string;
	/**
	 * Re-verified immediately before moving or deleting each candidate so an automatic
	 * prune never deletes older versions if the kept pin disappeared or stopped verifying mid-sweep.
	 */
	verifyKeep?: () => boolean;
}

/**
 * How long a staging directory may sit before a sweep treats it as dead.
 *
 * `installPinnedProgram` downloads and verifies every asset before creating the
 * staging directory, so its whole life is local writes and renames. Age is the
 * one portable liveness cutoff across shared filesystems and reused pids.
 */
const STALE_STAGING_MS = 3_600_000;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** `.<version>.incomplete-<pid>-<t>` and `.<version>.replaced-<pid>-<t>`. */
const STAGING_NAME = /^\.[^/]+\.(?:incomplete|replaced)-\d+-[a-z0-9]+$/;

/** What one sweep of a tool's directory deleted, and what it could not. */
interface ProgramRemoveResult {
	ok: boolean;
	id: string;
	/** `<root>/<id>`, whether or not it exists. */
	dir: string;
	/** Version directories this sweep deleted, oldest name first. */
	removed: string[];
	/** Entries that survived a delete attempt or blocked safe inspection, with the reason. */
	failed: ReadonlyArray<{ version: string; error: string }>;
	/** Version directories kept because they hold no valid PanCode receipt. */
	preserved: string[];
	/** Abandoned staging directories this sweep collected, by name. */
	staleStaging: string[];
	/** True when `verifyKeep` returned false before or during a sweep. */
	keepUnverified?: boolean;
	message: string;
}

type TrustedToolDirResult =
	| { kind: "ok"; realRoot: string; realToolDir: string }
	| { kind: "missing" }
	| { kind: "untrusted"; error: string };

function errCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | null)?.code;
}

function errMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function lstatOrNull(target: string): Stats | null {
	try {
		return lstatSync(target);
	} catch {
		return null;
	}
}

function stringMap(value: unknown): Record<string, string> | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
		if (typeof v !== "string") return null;
		out[k] = v;
	}
	return out;
}

function executableFilename(name: string, platform: ProgramPlatform | NodeJS.Platform): string {
	return platform.startsWith("win32") ? `${name}.exe` : name;
}

/**
 * Resolve `<root>/<id>` once by realpath and verify that no component at `<data>`, `<data>/tools`, or
 * `<id>` is a symlink or junction redirecting outside PanCode's real data directory (or an explicit
 * root). Returns `"missing"` only on ENOENT; any symlink, junction, containment escape, or non-ENOENT
 * inspection failure returns `"untrusted"`.
 */
export function resolveTrustedToolDir(id: string, options: { root?: string } = {}): TrustedToolDirResult {
	const segments = id.split(/[\\/]/u);
	if (segments.length === 0 || segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
		return { kind: "untrusted", error: `invalid tool id: ${id}` };
	}
	const defaultRoot = programsRoot();
	const usingDefaultRoot = options.root === undefined || resolve(options.root) === resolve(defaultRoot);
	const root = options.root ?? defaultRoot;

	let realRoot: string;
	if (usingDefaultRoot) {
		const dataDir = resolvePancodeDirs().data;
		let dataStat: Stats;
		try {
			dataStat = lstatSync(dataDir);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot inspect PanCode data directory: ${errMessage(error)}` };
		}
		if (!dataStat.isDirectory()) {
			return { kind: "untrusted", error: "PanCode data directory is not a real directory" };
		}
		let realData: string;
		try {
			realData = realpathSync(dataDir);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot resolve PanCode data directory: ${errMessage(error)}` };
		}
		let rootStat: Stats;
		try {
			rootStat = lstatSync(root);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot inspect programs root: ${errMessage(error)}` };
		}
		if (!rootStat.isDirectory()) {
			return { kind: "untrusted", error: "programs root is not a real directory" };
		}
		try {
			realRoot = realpathSync(root);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot resolve programs root: ${errMessage(error)}` };
		}
		const expectedRealRoot = join(realData, "tools");
		if (realRoot !== expectedRealRoot || relativePathEscapes(relative(realData, realRoot))) {
			return { kind: "untrusted", error: "programs root escapes PanCode's data directory" };
		}
	} else {
		let rootStat: Stats;
		try {
			rootStat = lstatSync(root);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot inspect programs root: ${errMessage(error)}` };
		}
		if (!rootStat.isDirectory()) {
			return { kind: "untrusted", error: "programs root is not a real directory" };
		}
		try {
			realRoot = realpathSync(root);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot resolve programs root: ${errMessage(error)}` };
		}
	}

	let current = realRoot;
	for (const segment of segments) {
		const next = join(current, segment);
		let stat: Stats;
		try {
			stat = lstatSync(next);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot inspect ${id} directory: ${errMessage(error)}` };
		}
		if (!stat.isDirectory()) {
			return { kind: "untrusted", error: `${id} directory is not a real directory` };
		}
		let realNext: string;
		try {
			realNext = realpathSync(next);
		} catch (error) {
			if (errCode(error) === "ENOENT") return { kind: "missing" };
			return { kind: "untrusted", error: `cannot resolve ${id} directory: ${errMessage(error)}` };
		}
		if (realNext !== next || relativePathEscapes(relative(realRoot, realNext))) {
			return { kind: "untrusted", error: `${id} directory escapes programs root` };
		}
		current = realNext;
	}
	return { kind: "ok", realRoot, realToolDir: current };
}

/**
 * Resolve one direct child directory under an already-trusted `realToolDir`, rejecting symlinks,
 * junctions, and path traversal.
 */
export function resolveTrustedChildDir(realToolDir: string, name: string): string | null {
	if (name === "" || name === "." || name === ".." || name.includes("/") || name.includes("\\")) return null;
	const candidate = join(realToolDir, name);
	try {
		if (!lstatSync(candidate).isDirectory()) return null;
		const realCandidate = realpathSync(candidate);
		return realCandidate === candidate ? realCandidate : null;
	} catch {
		return null;
	}
}

/**
 * Create an exclusive PanCode-owned quarantine directory directly under an already-trusted
 * `realToolDir`, so owned candidates can be atomically detached and re-verified before recursive delete.
 */
export function createPruneQuarantineDir(realToolDir: string): string {
	const dir = mkdtempSync(join(realToolDir, `.pancode-quarantine-${process.pid}-`));
	if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== dir) {
		throw new Error("quarantine directory failed containment check");
	}
	return dir;
}

/**
 * Read `<realDir>/pancode-install.json` without following symlinks and require a JSON object whose `id`
 * matches `id` and whose `version` matches `version` (or is a non-empty string when `version` is null,
 * for verifying an owned staging/retired directory).
 */
export function readOwnedReceiptInDir(
	realDir: string,
	id: string,
	version: string | null,
): Record<string, unknown> | null {
	let fd: number | null = null;
	try {
		if (!lstatSync(realDir).isDirectory() || realpathSync(realDir) !== realDir) return null;
		const receiptPath = join(realDir, "pancode-install.json");
		if (!lstatSync(receiptPath).isFile() || realpathSync(receiptPath) !== receiptPath) return null;
		fd = openSync(receiptPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		if (!fstatSync(fd).isFile()) return null;
		const parsed: unknown = JSON.parse(readFileSync(fd, "utf8"));
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
		const record = parsed as Record<string, unknown>;
		if (record.id !== id) return null;
		if (version !== null) return record.version === version ? record : null;
		return typeof record.version === "string" && record.version.length > 0 ? record : null;
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close on an already-read descriptor.
			}
		}
	}
}

/**
 * Read `<root>/<id>/<version>/pancode-install.json` only when PanCode's data root, programs root, tool
 * directory, and version directory are real directories without symlink/junction redirection and the
 * receipt itself is a regular file holding matching `id` and `version`.
 */
export function readOwnedProgramReceipt(
	id: string,
	version: string,
	options: { root?: string } = {},
): Record<string, unknown> | null {
	const trusted = resolveTrustedToolDir(id, options);
	if (trusted.kind !== "ok") return null;
	const realChild = resolveTrustedChildDir(trusted.realToolDir, version);
	if (realChild === null) return null;
	return readOwnedReceiptInDir(realChild, id, version);
}

/**
 * Verify that `relPath` under `realDir` traverses only real directories, resolves to a non-empty regular
 * non-symlink file opened with `O_NOFOLLOW`, has execute permissions when `requireExecutable` holds on
 * POSIX, and hashes to `expectedSha256`.
 */
function verifyFileSha256NoFollow(
	realDir: string,
	relPath: string,
	expectedSha256: string,
	requireExecutable: boolean,
): boolean {
	if (!SHA256_HEX.test(expectedSha256)) return false;
	const clean = normalize(relPath);
	if (relativePathEscapes(clean)) return false;
	const segments = clean.split(/[\\/]/u).filter((seg) => seg.length > 0 && seg !== ".");
	if (segments.length === 0 || segments.some((seg) => seg === "..")) return false;

	let current = realDir;
	for (let i = 0; i < segments.length - 1; i += 1) {
		const next = join(current, segments[i] as string);
		try {
			if (!lstatSync(next).isDirectory()) return false;
			if (realpathSync(next) !== next) return false;
		} catch {
			return false;
		}
		current = next;
	}

	const filePath = join(current, segments[segments.length - 1] as string);
	let fd: number | null = null;
	try {
		if (!lstatSync(filePath).isFile()) return false;
		if (realpathSync(filePath) !== filePath) return false;
		fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size === 0) return false;
		if (requireExecutable && process.platform !== "win32") {
			if ((stat.mode & 0o111) === 0) return false;
			accessSync(filePath, constants.X_OK);
		}
		return sha256Hex(readFileSync(fd)) === expectedSha256;
	} catch {
		return false;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close on an already-read descriptor.
			}
		}
	}
}

/**
 * Verify a complete install directory (either a live `<id>/<version>` or a staging directory before swap):
 * regular PanCode receipt matching id/version/platform/archive sha256, and every binary (with execute
 * permission) and runtime member verified by sha256 without following symlinks.
 */
export function verifyDirectoryInstall(
	realDir: string,
	entry: PinnedProgram,
	platform: ProgramPlatform,
	download: PinnedProgramDownload,
): boolean {
	const receipt = readOwnedReceiptInDir(realDir, entry.id, entry.version);
	if (receipt === null) return false;
	if (receipt.sha256 !== download.sha256 || receipt.platform !== platform) return false;
	const binaryHashes = stringMap(receipt.binarySha256);
	if (binaryHashes === null) return false;
	for (const name of Object.keys(download.binaryMembers)) {
		const execName = executableFilename(name, platform);
		const expected = binaryHashes[execName];
		if (expected === undefined || !verifyFileSha256NoFollow(realDir, execName, expected, true)) return false;
	}
	const runtimeMembers = download.runtimeMembers ?? [];
	if (runtimeMembers.length > 0) {
		const runtimeHashes = stringMap(receipt.runtimeSha256);
		if (runtimeHashes === null) return false;
		for (const memberPath of runtimeMembers) {
			const expected = runtimeHashes[memberPath];
			if (expected === undefined || !verifyFileSha256NoFollow(realDir, memberPath, expected, false)) return false;
		}
	}
	return true;
}

/**
 * Verify one vendored executable before launch or resolution: realpath-contained tool and version dir,
 * valid PanCode receipt matching id/version/platform/archive sha256, runtime members verified when
 * declared, and the executable itself non-empty, executable, and matching `receipt.binarySha256`.
 */
export function verifyVendoredEntryBinary(
	root: string,
	entry: PinnedProgram,
	binary: string,
	platform: ProgramPlatform | null,
): string | null {
	const trusted = resolveTrustedToolDir(entry.id, { root });
	if (trusted.kind !== "ok") return null;
	const realVersionDir = resolveTrustedChildDir(trusted.realToolDir, entry.version);
	if (realVersionDir === null) return null;
	const receipt = readOwnedReceiptInDir(realVersionDir, entry.id, entry.version);
	if (receipt === null) return null;
	const download = platform !== null ? entry.downloads[platform] : undefined;
	if (platform !== null && download !== undefined) {
		if (receipt.platform !== platform || receipt.sha256 !== download.sha256) return null;
		const runtimeMembers = download.runtimeMembers ?? [];
		if (runtimeMembers.length > 0) {
			const runtimeHashes = stringMap(receipt.runtimeSha256);
			if (runtimeHashes === null) return null;
			for (const memberPath of runtimeMembers) {
				const expected = runtimeHashes[memberPath];
				if (expected === undefined || !verifyFileSha256NoFollow(realVersionDir, memberPath, expected, false)) {
					return null;
				}
			}
		}
	}
	const execName = executableFilename(binary, process.platform);
	const binaryHashes = stringMap(receipt.binarySha256);
	const expected = binaryHashes?.[execName];
	if (expected === undefined || !verifyFileSha256NoFollow(realVersionDir, execName, expected, true)) return null;
	return join(realVersionDir, execName);
}

/** Version directories currently installed for a tool, sorted. */
export function installedProgramVersions(id: string, options: ProgramRemoveOptions = {}): string[] {
	const dir = join(options.root ?? programsRoot(), id);
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		// A tool nobody ever installed has no directory, which is not an error:
		// the answer to "which versions are installed" is none.
		return [];
	}
	return names
		.filter((name) => !name.startsWith(".") && isDirectory(join(dir, name)))
		.sort((a, b) => a.localeCompare(b));
}

function listToolDirEntries(
	dir: string,
): { kind: "ok"; names: string[] } | { kind: "missing" } | { kind: "error"; error: string } {
	try {
		return { kind: "ok", names: readdirSync(dir).sort((a, b) => a.localeCompare(b)) };
	} catch (error) {
		if (errCode(error) === "ENOENT") return { kind: "missing" };
		return { kind: "error", error: errMessage(error) };
	}
}

/**
 * Delete every PanCode-owned vendored version of a tool, then the tool's own directory if empty.
 *
 * A tool with nothing installed is a no-op that reports success: the operator
 * asked for a state ("this tool is not vendored") that already holds, and
 * failing them for it would make the verb unusable in a script.
 *
 * Only real version and stale staging directories holding PanCode's own receipt
 * are deleted; unowned, malformed, symlinked, and non-version entries are preserved.
 */
export function removeProgram(id: string, options: ProgramRemoveOptions = {}): ProgramRemoveResult {
	const entry = findPinnedProgram(id);
	if (entry === null) {
		const dir = join(options.root ?? programsRoot(), id);
		return {
			ok: false,
			id,
			dir,
			removed: [],
			failed: [],
			preserved: [],
			staleStaging: [],
			message: `unknown tool: ${id}`,
		};
	}
	return removeVersions(id, null, options);
}

/**
 * Delete every PanCode-owned vendored version of a tool except `keep` (every owned version when
 * `keep` is null), plus PanCode-owned stale staging directories. Unowned, malformed, symlinked,
 * and unknown non-version entries are always preserved.
 */
export function removeVersions(id: string, keep: string | null, options: ProgramRemoveOptions): ProgramRemoveResult {
	const root = options.root ?? programsRoot();
	const dir = join(root, id);
	const trusted = resolveTrustedToolDir(id, options.root !== undefined ? { root: options.root } : {});
	if (trusted.kind === "missing") {
		return {
			ok: true,
			id,
			dir,
			removed: [],
			failed: [],
			preserved: [],
			staleStaging: [],
			message: describeRemoval(id, dir, keep, [], [], [], []),
		};
	}
	if (trusted.kind === "untrusted") {
		const failed = [{ version: "*", error: trusted.error }];
		return {
			ok: false,
			id,
			dir,
			removed: [],
			failed,
			preserved: [],
			staleStaging: [],
			message: describeRemoval(id, dir, keep, [], failed, [], []),
		};
	}

	const listed = listToolDirEntries(trusted.realToolDir);
	if (listed.kind === "missing") {
		return {
			ok: true,
			id,
			dir,
			removed: [],
			failed: [],
			preserved: [],
			staleStaging: [],
			message: describeRemoval(id, dir, keep, [], [], [], []),
		};
	}
	if (listed.kind === "error") {
		const failed = [{ version: "*", error: `could not read directory: ${listed.error}` }];
		return {
			ok: false,
			id,
			dir,
			removed: [],
			failed,
			preserved: [],
			staleStaging: [],
			message: describeRemoval(id, dir, keep, [], failed, [], []),
		};
	}

	const realToolDir = trusted.realToolDir;
	const candidates = listed.names.filter((name) => {
		if (name.startsWith(".") || name === keep) return false;
		const full = join(realToolDir, name);
		const ls = lstatOrNull(full);
		return ls !== null && (ls.isDirectory() || (ls.isSymbolicLink() && isDirectory(full)));
	});

	return removeOwnedVersions(id, dir, realToolDir, keep, listed.names, candidates, options.verifyKeep);
}

function removeOwnedVersions(
	id: string,
	displayDir: string,
	realToolDir: string,
	keep: string | null,
	allNames: ReadonlyArray<string>,
	candidates: ReadonlyArray<string>,
	verifyKeep?: () => boolean,
): ProgramRemoveResult {
	const preserved: string[] = [];
	const ownedVersions: string[] = [];
	for (const version of candidates) {
		const realChild = resolveTrustedChildDir(realToolDir, version);
		if (realChild !== null && readOwnedReceiptInDir(realChild, id, version) !== null) {
			ownedVersions.push(version);
		} else {
			preserved.push(version);
		}
	}

	const cutoff = Date.now() - STALE_STAGING_MS;
	const ownedStaleStaging: string[] = [];
	for (const name of allNames) {
		if (!STAGING_NAME.test(name)) continue;
		const realChild = resolveTrustedChildDir(realToolDir, name);
		if (realChild === null) continue;
		const stat = lstatOrNull(realChild);
		if (stat === null || !stat.isDirectory() || stat.mtimeMs > cutoff) continue;
		if (readOwnedReceiptInDir(realChild, id, null) !== null) {
			ownedStaleStaging.push(name);
		}
	}

	const removed: string[] = [];
	const failed: { version: string; error: string }[] = [];
	const staleStaging: string[] = [];
	let keepUnverified = false;

	if (ownedVersions.length > 0 || ownedStaleStaging.length > 0) {
		if (verifyKeep && !verifyKeep()) {
			keepUnverified = true;
		} else {
			let quarantineDir: string | null = null;
			try {
				quarantineDir = createPruneQuarantineDir(realToolDir);
			} catch (error) {
				failed.push({ version: "*", error: `could not create prune quarantine: ${errMessage(error)}` });
			}
			if (quarantineDir !== null) {
				try {
					for (const version of ownedVersions) {
						if (verifyKeep && !verifyKeep()) {
							keepUnverified = true;
							break;
						}
						const src = resolveTrustedChildDir(realToolDir, version);
						if (src === null) {
							if (lstatOrNull(join(realToolDir, version)) !== null) preserved.push(version);
							continue;
						}
						const quarantined = join(quarantineDir, version);
						try {
							renameSync(src, quarantined);
							if (
								!lstatSync(quarantined).isDirectory() ||
								realpathSync(quarantined) !== quarantined ||
								readOwnedReceiptInDir(quarantined, id, version) === null
							) {
								try {
									renameSync(quarantined, src);
									preserved.push(version);
								} catch (restoreError) {
									failed.push({
										version,
										error: `raced entry failed receipt re-check and could not be restored: ${errMessage(restoreError)}`,
									});
								}
								continue;
							}
							rmSync(quarantined, { recursive: true, force: true });
							removed.push(version);
						} catch (error) {
							failed.push({ version, error: errMessage(error) });
							if (lstatOrNull(quarantined) !== null && lstatOrNull(src) === null) {
								try {
									renameSync(quarantined, src);
								} catch {
									// Best-effort restore so a locked entry is not stranded in quarantine.
								}
							}
						}
					}

					if (!keepUnverified) {
						for (const stagingName of ownedStaleStaging) {
							if (verifyKeep && !verifyKeep()) {
								keepUnverified = true;
								break;
							}
							const src = resolveTrustedChildDir(realToolDir, stagingName);
							if (src === null) continue;
							const quarantined = join(quarantineDir, stagingName);
							try {
								renameSync(src, quarantined);
								if (
									!lstatSync(quarantined).isDirectory() ||
									realpathSync(quarantined) !== quarantined ||
									readOwnedReceiptInDir(quarantined, id, null) === null
								) {
									try {
										renameSync(quarantined, src);
									} catch (restoreError) {
										failed.push({
											version: stagingName,
											error: `raced staging entry failed receipt re-check and could not be restored: ${errMessage(restoreError)}`,
										});
									}
									continue;
								}
								rmSync(quarantined, { recursive: true, force: true });
								staleStaging.push(stagingName);
							} catch (error) {
								failed.push({ version: stagingName, error: errMessage(error) });
								if (lstatOrNull(quarantined) !== null && lstatOrNull(src) === null) {
									try {
										renameSync(quarantined, src);
									} catch {
										// Best-effort restore so a locked entry is not stranded in quarantine.
									}
								}
							}
						}
					}
				} finally {
					try {
						rmdirSync(quarantineDir);
					} catch {
						// Quarantine is only removed when empty.
					}
				}
			}
		}
	}

	preserved.sort((a, b) => a.localeCompare(b));
	if (keep === null && failed.length === 0 && preserved.length === 0) {
		try {
			rmdirSync(realToolDir);
		} catch {
			// Either already gone or something still lives in it (e.g. a non-version file).
		}
	}
	return {
		ok: failed.length === 0,
		id,
		dir: displayDir,
		removed,
		failed,
		preserved,
		staleStaging,
		...(keepUnverified ? { keepUnverified: true } : {}),
		message: describeRemoval(id, displayDir, keep, removed, failed, staleStaging, preserved),
	};
}

function describeRemoval(
	id: string,
	dir: string,
	keep: string | null,
	removed: ReadonlyArray<string>,
	failed: ReadonlyArray<{ version: string; error: string }>,
	staleStaging: ReadonlyArray<string>,
	preserved: ReadonlyArray<string>,
): string {
	// Reported as a suffix rather than as the headline: an abandoned staging
	// directory is housekeeping, and the operator asked about versions.
	const sweptNote =
		staleStaging.length === 0
			? ""
			: `; swept ${staleStaging.length} abandoned install ${staleStaging.length === 1 ? "directory" : "directories"}`;
	const swept =
		preserved.length === 0 ? sweptNote : `${sweptNote}; kept ${preserved.join(", ")} (no PanCode install receipt)`;
	const trouble = failed.map((entry) => `${entry.version} (${entry.error})`).join(", ");
	if (failed.length > 0) {
		const done = removed.length > 0 ? `removed ${removed.join(", ")}; ` : "";
		return `${done}could not remove ${id} ${trouble} under ${dir}${swept}`;
	}
	if (removed.length === 0) {
		return keep === null
			? `${id} is not installed under ${dir}; nothing to remove${swept}`
			: `${id} has no superseded versions under ${dir}${swept}`;
	}
	return `removed ${id} ${removed.join(", ")} under ${dir}${swept}`;
}

function isDirectory(path: string): boolean {
	return statOrNull(path)?.isDirectory() === true;
}
