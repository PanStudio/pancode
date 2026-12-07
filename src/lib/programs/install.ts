// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync, realpathSync, rmdirSync, type Stats } from "node:fs";
import { chmod, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../../core/hash.js";
import { makeDirectory } from "../../core/make-directory.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { type ArchiveEntry, readTarGzEntries, readZipEntries } from "./archive.js";
import { ensureProgramsRoot } from "./paths.js";
import { currentProgramPlatform, findPinnedProgram } from "./registry.js";
import {
	createPruneQuarantineDir,
	readOwnedProgramReceipt,
	readOwnedReceiptInDir,
	removeVersions,
	resolveTrustedChildDir,
	resolveTrustedToolDir,
	verifyDirectoryInstall,
} from "./remove.js";
import type { PinnedProgram, PinnedProgramDownload, ProgramPlatform } from "./types.js";
import { probeBinaryRunnable } from "./version.js";

/**
 * Install a pinned tool into the vendor root.
 *
 * Three rules shape this file. Nothing downloads unless an operator, the
 * installer, or post-install upgrade asked for it; the one startup path that
 * reaches it is the launcher re-provisioning an already-installed pane host on
 * a pin bump (src/cli/workspace-launch.ts). Nothing is written until the
 * asset's checksum matches the pin, and a mismatch leaves the disk unchanged.
 * Every version directory is staged, verified (receipt, binary/runtime sha256,
 * execute permissions, and runnable probe on the host platform) BEFORE touching
 * any existing live install, then swapped atomically with guaranteed rollback
 * if post-swap verification fails.
 *
 * A successful install then prunes only PanCode-owned superseded versions (real
 * directories carrying PanCode's receipt, quarantined and re-verified) after
 * confirming the kept pin verifies.
 *
 * `PANCODE_PROGRAMS_MIRROR` points every download at a mirror instead of
 * upstream, for airgapped and proxied machines: a base URL or a local directory
 * that holds the upstream assets under `<tool id>/<version>/<upstream name>`.
 * Every byte it serves is checked against the same pinned sha256 as upstream's.
 */

/** How a URL becomes bytes. Injectable so the contract tests never touch the network. */
export type ProgramFetcher = (url: string) => Promise<Buffer>;

interface ProgramInstallOptions {
	/** Re-download and replace an already-installed version. */
	force?: boolean;
	/** Install the asset for a platform other than the running one. */
	platform?: ProgramPlatform;
	/** Vendor root override. Defaults to the data root's `tools` directory. */
	root?: string;
	fetch?: ProgramFetcher;
	/**
	 * Base URL or local directory serving the pinned assets under
	 * `<id>/<version>/<upstream basename>`.
	 * Defaults to `PANCODE_PROGRAMS_MIRROR`; null forces upstream.
	 */
	mirror?: string | null;
	/** Per-asset download timeout. Defaults to five minutes. */
	timeoutMs?: number;
	onProgress?: (message: string) => void;
}

type ProgramInstallFailureKind = "offline" | "checksum" | "disk" | "unsupported" | "other";

export interface ProgramInstallResult {
	ok: boolean;
	id: string;
	version: string;
	/** Where the version directory is, whether or not this run created it. */
	dir: string;
	/** Absolute paths of the installed executables. */
	binaries: string[];
	/** Absolute paths of the license and notice files placed beside them. */
	documents: string[];
	/** True when the version was already installed and nothing was downloaded. */
	skipped: boolean;
	/** Superseded versions of the same tool this install deleted. */
	pruned: string[];
	/** Superseded or retired entries this install tried and failed to delete, with reasons; the install itself still succeeded. */
	pruneFailed: ReadonlyArray<{ version: string; error: string }>;
	/** Path-free failure category for callers that do not display raw program details. */
	failureKind?: ProgramInstallFailureKind;
	message: string;
}

/** Path-free wording for a failed install of a PanCode component, named by `subject` ("pane host", "files pane"). */
export function describePaneHostInstallFailure(
	kind: ProgramInstallFailureKind | undefined,
	subject = "pane host",
): string {
	switch (kind) {
		case "offline":
			return "download failed (offline, unreachable, or timed out)";
		case "checksum":
			return "download verification failed (checksum mismatch)";
		case "disk":
			return "disk is full, the install directory is not writable, or a file blocks it";
		case "unsupported":
			return `no ${subject} build is available for this platform`;
		default:
			return `${subject} setup failed`;
	}
}

function classifyDiskError(error: unknown): ProgramInstallFailureKind {
	const code = (error as NodeJS.ErrnoException | null)?.code;
	if (code && ["ENOSPC", "EDQUOT", "EACCES", "EPERM", "EROFS", "ENOTDIR", "EEXIST", "EISDIR"].includes(code)) {
		return "disk";
	}
	return "other";
}

/** How long one asset download may take. */
const DOWNLOAD_TIMEOUT_MS = 300_000;

function lstatOrNull(target: string): Stats | null {
	try {
		return lstatSync(target);
	} catch {
		return null;
	}
}

function verifyInstalledBinariesRunnable(
	realDir: string,
	entry: PinnedProgram,
	platform: ProgramPlatform,
	download: PinnedProgramDownload,
): boolean {
	if (platform !== currentProgramPlatform() || entry.versionArgs.length === 0) return true;
	for (const name of Object.keys(download.binaryMembers)) {
		const binaryPath = join(realDir, executableName(name, platform));
		if (!probeBinaryRunnable(binaryPath, entry.versionArgs)) return false;
	}
	return true;
}

/**
 * Whether `<root>/<id>/<version>` is a complete, PanCode-owned install of the current pin: real
 * directories under PanCode's real data root (or explicit root), regular receipt matching
 * id/version/platform/sha256, every binary executable and sha256-verified without following symlinks,
 * and (when `probeRunnable` is true on the host platform) runnable via `entry.versionArgs`.
 */
function isVerifiedPinInstall(
	rootOpt: { root?: string },
	entry: PinnedProgram,
	platform: ProgramPlatform,
	download: PinnedProgramDownload,
	options: { probeRunnable?: boolean } = {},
): boolean {
	const trusted = resolveTrustedToolDir(entry.id, rootOpt);
	if (trusted.kind !== "ok") return false;
	const realVersionDir = resolveTrustedChildDir(trusted.realToolDir, entry.version);
	if (realVersionDir === null) return false;
	if (!verifyDirectoryInstall(realVersionDir, entry, platform, download)) return false;
	if (options.probeRunnable !== false && !verifyInstalledBinariesRunnable(realVersionDir, entry, platform, download)) {
		return false;
	}
	return true;
}

/**
 * Whether `id` currently has a complete, PanCode-owned, runnable install of its pinned version on disk
 * whose receipt, archive digest, platform, execute permissions, and binary/runtime sha256 digests all
 * verify without following symlinks.
 */
export function isVerifiedProgramPin(id: string, options: { root?: string; platform?: ProgramPlatform } = {}): boolean {
	const entry = findPinnedProgram(id);
	const platform = options.platform ?? currentProgramPlatform();
	if (entry === null || platform === null) return false;
	const download = entry.downloads[platform];
	if (download === undefined) return false;
	const rootOpt = options.root !== undefined ? { root: options.root } : {};
	return isVerifiedPinInstall(rootOpt, entry, platform, download, { probeRunnable: true });
}

/** Install by registry id. */
export async function installProgram(id: string, options: ProgramInstallOptions = {}): Promise<ProgramInstallResult> {
	const entry = findPinnedProgram(id);
	if (entry === null) {
		return failure(id, "unknown", "", `unknown tool: ${id}`);
	}
	return installPinnedProgram(entry, options);
}

/** Install a registry row. Exported so tests can drive a fabricated entry. */
export async function installPinnedProgram(
	entry: PinnedProgram,
	options: ProgramInstallOptions = {},
): Promise<ProgramInstallResult> {
	const explicitRootOpt = options.root !== undefined ? { root: options.root } : {};
	let root: string;
	try {
		root = options.root ?? ensureProgramsRoot();
	} catch (error) {
		return failure(
			entry.id,
			entry.version,
			"",
			`could not prepare install directory: ${messageOf(error)}`,
			classifyDiskError(error),
		);
	}
	const dir = join(root, entry.id, entry.version);
	const platform = options.platform ?? currentProgramPlatform();
	const progress = options.onProgress ?? (() => undefined);

	if (platform === null) {
		return failure(
			entry.id,
			entry.version,
			dir,
			`no pinned asset for ${process.platform}-${process.arch}`,
			"unsupported",
		);
	}
	const download = entry.downloads[platform];
	if (download === undefined) {
		return failure(entry.id, entry.version, dir, `no pinned asset for ${platform}`, "unsupported");
	}

	const installedBinaries = Object.keys(download.binaryMembers).map((name) => join(dir, executableName(name, platform)));

	const initialTrust = resolveTrustedToolDir(entry.id, explicitRootOpt);
	if (initialTrust.kind === "untrusted") {
		return failure(
			entry.id,
			entry.version,
			dir,
			`refusing to install into untrusted root: ${initialTrust.error}`,
			"disk",
		);
	}
	if (!options.force && isVerifiedPinInstall(explicitRootOpt, entry, platform, download, { probeRunnable: true })) {
		const swept = prune(explicitRootOpt, entry, platform, download, []);
		return {
			ok: true,
			id: entry.id,
			version: entry.version,
			dir,
			binaries: installedBinaries,
			documents: [],
			skipped: true,
			pruned: swept.pruned,
			pruneFailed: swept.pruneFailed,
			message: `${entry.id} ${entry.version} is already installed at ${dir}${swept.note}`,
		};
	}
	// Preserve an existing unowned, malformed or symlinked entry at the target pin unless --force is passed.
	// A PanCode-owned dir that failed verification (stale/corrupt receipt, tampered/missing/non-exec/unrunnable
	// binary) falls through and repairs without --force.
	if (
		!options.force &&
		lstatOrNull(dir) !== null &&
		readOwnedProgramReceipt(entry.id, entry.version, explicitRootOpt) === null
	) {
		return failure(
			entry.id,
			entry.version,
			dir,
			`${dir} already exists without a valid PanCode install receipt; move it aside or rerun with --force`,
			"disk",
		);
	}

	const mirror = options.mirror === undefined ? toolchainMirror() : options.mirror;
	let assetSources: string[];
	const docSources = new Map<string, string[]>();
	try {
		const sources = (url: string): string[] => (mirror ? mirroredSources(url, mirror, entry.id, entry.version) : [url]);
		assetSources = sources(download.url);
		for (const doc of entry.documents) {
			docSources.set(doc.name, sources(doc.url));
		}
	} catch (error) {
		return failure(entry.id, entry.version, dir, `invalid mirror configuration: ${messageOf(error)}`, "offline");
	}
	const timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
	const fetcher = options.fetch ?? ((url: string) => fetchAsset(url, timeoutMs));

	const asset = await fetchVerified(assetSources, download.sha256, fetcher, progress);
	if (!asset.ok) {
		const message = asset.mismatch ? asset.message : `download failed: ${asset.message}`;
		return failure(entry.id, entry.version, dir, message, asset.mismatch ? "checksum" : "offline");
	}
	const assetBytes = asset.bytes;
	progress(`checksum verified (${download.sha256})`);

	const documentBytes = new Map<string, Buffer>();
	for (const doc of entry.documents) {
		const fetched = await fetchVerified(docSources.get(doc.name) ?? [doc.url], doc.sha256, fetcher, progress);
		if (!fetched.ok) {
			const message = fetched.mismatch ? fetched.message : `download failed for ${doc.name}: ${fetched.message}`;
			return failure(entry.id, entry.version, dir, message, fetched.mismatch ? "checksum" : "offline");
		}
		documentBytes.set(doc.name, fetched.bytes);
	}

	let members: Map<string, ArchiveEntry>;
	try {
		members = unpack(assetBytes, download);
	} catch (error) {
		return failure(entry.id, entry.version, dir, `could not unpack the asset: ${messageOf(error)}`);
	}

	for (const memberPath of Object.values(download.binaryMembers)) {
		if (!members.has(memberPath)) {
			return failure(entry.id, entry.version, dir, `the asset does not contain ${memberPath || entry.primaryBinary}`);
		}
	}
	for (const memberPath of [...download.documentMembers, ...(download.runtimeMembers ?? [])]) {
		if (!members.has(memberPath)) {
			return failure(entry.id, entry.version, dir, `the asset does not contain ${memberPath}`);
		}
	}
	for (const memberPath of download.runtimeMembers ?? []) {
		// The registry is trusted input, but a relative path is written under the
		// version directory verbatim, so one that climbs out is refused here.
		const clean = normalize(memberPath);
		if (relativePathEscapes(clean)) {
			return failure(entry.id, entry.version, dir, `runtime member ${memberPath} escapes the install directory`);
		}
	}

	const staging = join(root, entry.id, `.${entry.version}.incomplete-${process.pid}-${Date.now().toString(36)}`);
	let retired = "";
	let quarantineDir: string | null = null;
	let realTarget: string | null = null;
	let retiredOld = false;
	let swappedIn = false;
	const binaries: string[] = [];
	const documents: string[] = [];
	const binarySha256: Record<string, string> = {};
	const runtimeSha256: Record<string, string> = {};
	try {
		await makeDirectory(staging);
		const trusted = resolveTrustedToolDir(entry.id, explicitRootOpt);
		if (trusted.kind !== "ok") {
			throw new Error(
				trusted.kind === "untrusted"
					? `refusing to install into untrusted root: ${trusted.error}`
					: "tool directory vanished before install staging",
			);
		}
		const realStaging = resolveTrustedChildDir(trusted.realToolDir, basename(staging));
		if (realStaging === null) {
			throw new Error("staging directory failed containment check");
		}
		for (const [name, memberPath] of Object.entries(download.binaryMembers)) {
			const member = members.get(memberPath);
			if (member === undefined) continue;
			const execName = executableName(name, platform);
			const target = join(realStaging, execName);
			await writeFile(target, member.data);
			await chmod(target, 0o755);
			binarySha256[execName] = sha256Hex(member.data);
			binaries.push(join(dir, execName));
		}
		for (const memberPath of download.documentMembers) {
			const member = members.get(memberPath);
			if (member === undefined) continue;
			const target = join(realStaging, basename(memberPath));
			await writeFile(target, member.data, { mode: 0o644 });
			documents.push(join(dir, basename(memberPath)));
		}
		for (const memberPath of download.runtimeMembers ?? []) {
			const member = members.get(memberPath);
			if (member === undefined) continue;
			const target = join(realStaging, memberPath);
			await makeDirectory(dirname(target));
			await writeFile(target, member.data, { mode: 0o755 });
			runtimeSha256[memberPath] = sha256Hex(member.data);
		}
		for (const [name, bytes] of documentBytes) {
			await writeFile(join(realStaging, name), bytes, { mode: 0o644 });
			documents.push(join(dir, name));
		}
		if (entry.notice !== undefined) {
			safeResourceWrite(join(realStaging, "NOTICE"), `${entry.notice}\n`, { mode: 0o644 });
			documents.push(join(dir, "NOTICE"));
		}
		await writeFile(
			join(realStaging, "pancode-install.json"),
			`${JSON.stringify(
				{
					id: entry.id,
					version: entry.version,
					platform,
					license: entry.license,
					homepage: entry.homepage,
					url: download.url,
					sha256: download.sha256,
					binarySha256,
					...(Object.keys(runtimeSha256).length > 0 ? { runtimeSha256 } : {}),
					installedAt: new Date().toISOString(),
				},
				null,
				2,
			)}\n`,
			{ mode: 0o644 },
		);

		// Verify staged files, digests, execute permissions, and runnable probe BEFORE touching any live install.
		if (
			!verifyDirectoryInstall(realStaging, entry, platform, download) ||
			!verifyInstalledBinariesRunnable(realStaging, entry, platform, download)
		) {
			throw new Error("staged version failed executable verification before install");
		}

		realTarget = join(trusted.realToolDir, entry.version);
		if (lstatOrNull(realTarget) !== null) {
			if (!options.force && readOwnedProgramReceipt(entry.id, entry.version, explicitRootOpt) === null) {
				throw new Error(`${dir} already exists without a valid PanCode install receipt`);
			}
			quarantineDir = createPruneQuarantineDir(trusted.realToolDir);
			retired = join(quarantineDir, entry.version);
			await rename(realTarget, retired);
			retiredOld = true;
		}
		await rename(realStaging, realTarget);
		swappedIn = true;
		// Verify the newly placed pin BEFORE deleting any retired copy or pruning older versions.
		if (!isVerifiedPinInstall(explicitRootOpt, entry, platform, download, { probeRunnable: true })) {
			throw new Error("installed version failed post-install verification");
		}
	} catch (error) {
		// A read-only or inaccessible root can also refuse cleanup. Report the original install failure.
		await rm(staging, { recursive: true, force: true }).catch(() => undefined);
		// Guarantee rollback of the previous working copy if a swap was attempted: move any failed
		// replacement aside by rename first (succeeds even when files inside resist recursive rm),
		// then restore the retired copy to the exact realTarget path.
		let rollbackError: string | null = null;
		if (retiredOld && realTarget !== null && lstatOrNull(retired) !== null) {
			let failedCopy: string | null = null;
			if (swappedIn && lstatOrNull(realTarget) !== null) {
				if (quarantineDir !== null) {
					const aside = join(quarantineDir, `.failed-${process.pid}-${Date.now().toString(36)}`);
					try {
						await rename(realTarget, aside);
						failedCopy = aside;
					} catch {
						await rm(realTarget, { recursive: true, force: true }).catch(() => undefined);
					}
				} else {
					await rm(realTarget, { recursive: true, force: true }).catch(() => undefined);
				}
			}
			if (lstatOrNull(realTarget) === null) {
				try {
					await rename(retired, realTarget);
					retiredOld = false;
				} catch (restoreError) {
					rollbackError = `could not restore previous copy from ${retired}: ${messageOf(restoreError)}`;
				}
			} else {
				rollbackError = `could not vacate ${realTarget} to restore previous copy from ${retired}`;
			}
			if (failedCopy !== null) {
				await rm(failedCopy, { recursive: true, force: true }).catch(() => undefined);
			}
		}
		if (quarantineDir !== null && !retiredOld) {
			try {
				rmdirSync(quarantineDir);
			} catch {
				// Best-effort removal of empty quarantine directory.
			}
		}
		// A rename losing to a concurrent installer is not a failure: the version
		// directory the caller asked for exists and passes full verification.
		if (!options.force && isVerifiedPinInstall(explicitRootOpt, entry, platform, download, { probeRunnable: true })) {
			const concurrentRetireFailed: Array<{ version: string; error: string }> = [];
			if (retiredOld) {
				if (
					readOwnedReceiptInDir(retired, entry.id, entry.version) !== null &&
					lstatOrNull(retired)?.isDirectory() === true &&
					realpathOrNull(retired) === retired
				) {
					try {
						await rm(retired, { recursive: true, force: true });
					} catch (retireError) {
						concurrentRetireFailed.push({
							version: `${entry.version} (previous copy)`,
							error: messageOf(retireError),
						});
					}
				} else {
					concurrentRetireFailed.push({
						version: `${entry.version} (previous copy)`,
						error: "retired directory failed ownership re-check in quarantine",
					});
				}
				if (quarantineDir !== null) {
					try {
						rmdirSync(quarantineDir);
					} catch {
						// Best-effort removal of empty quarantine directory.
					}
				}
			}
			const swept = prune(explicitRootOpt, entry, platform, download, concurrentRetireFailed);
			return {
				ok: true,
				id: entry.id,
				version: entry.version,
				dir,
				binaries: installedBinaries,
				documents: [],
				skipped: true,
				pruned: swept.pruned,
				pruneFailed: swept.pruneFailed,
				message: `${entry.id} ${entry.version} was installed concurrently at ${dir}${swept.note}`,
			};
		}
		const rollbackNote = rollbackError === null ? "" : `; ${rollbackError}`;
		return failure(
			entry.id,
			entry.version,
			dir,
			`install failed: ${messageOf(error)}${rollbackNote}`,
			classifyDiskError(error),
		);
	}

	// Delete the retired previous copy LAST (after the replacement is in place and verified).
	// A failed cleanup never fails the install and is never dropped: it reports in pruneFailed.
	const retireFailed: Array<{ version: string; error: string }> = [];
	if (retiredOld) {
		const safeToDelete =
			(options.force || readOwnedReceiptInDir(retired, entry.id, entry.version) !== null) &&
			lstatOrNull(retired)?.isDirectory() === true &&
			realpathOrNull(retired) === retired;
		if (!safeToDelete) {
			retireFailed.push({
				version: `${entry.version} (previous copy)`,
				error: "retired directory failed ownership re-check in quarantine",
			});
		} else {
			try {
				await rm(retired, { recursive: true, force: true });
			} catch (error) {
				retireFailed.push({ version: `${entry.version} (previous copy)`, error: messageOf(error) });
			}
		}
	}
	if (quarantineDir !== null) {
		try {
			rmdirSync(quarantineDir);
		} catch {
			// Best-effort removal of empty quarantine directory.
		}
	}

	const swept = prune(explicitRootOpt, entry, platform, download, retireFailed);
	return {
		ok: true,
		id: entry.id,
		version: entry.version,
		dir,
		binaries,
		documents,
		skipped: false,
		pruned: swept.pruned,
		pruneFailed: swept.pruneFailed,
		message: `installed ${entry.id} ${entry.version} (${entry.license}) at ${dir}${swept.note}`,
	};
}

function realpathOrNull(target: string): string | null {
	try {
		return realpathSync(target);
	} catch {
		return null;
	}
}

/**
 * Delete the PanCode-owned versions this pin supersedes, and say what happened.
 *
 * A prune that cannot delete something never fails the install: the version the
 * operator asked for is in place and verified, and a directory that resisted
 * `rm` is reported in `pruneFailed` and named in the message.
 *
 * Pruning runs only once the kept pin passes full verification (receipt, archive
 * and binary/runtime sha256, execute bits, and runnable probe), and re-checks the
 * kept pin immediately before sweeping each candidate. Only directories carrying
 * PanCode's own receipt are deleted after quarantine re-check.
 */
function prune(
	rootOpt: { root?: string },
	entry: PinnedProgram,
	platform: ProgramPlatform,
	download: PinnedProgramDownload,
	extraFailed: ReadonlyArray<{ version: string; error: string }>,
): { pruned: string[]; pruneFailed: ReadonlyArray<{ version: string; error: string }>; note: string } {
	if (!isVerifiedPinInstall(rootOpt, entry, platform, download, { probeRunnable: true })) {
		const parts = ["kept older versions because the installed pin is not verified"];
		if (extraFailed.length > 0) {
			parts.push(`could not prune ${extraFailed.map((item) => `${item.version} (${item.error})`).join(", ")}`);
		}
		return { pruned: [], pruneFailed: [...extraFailed], note: `; ${parts.join("; ")}` };
	}
	const verifyKeep = () => isVerifiedPinInstall(rootOpt, entry, platform, download, { probeRunnable: false });
	const outcome = removeVersions(entry.id, entry.version, {
		...rootOpt,
		verifyKeep,
	});
	const allFailed = [...extraFailed, ...outcome.failed];
	const parts: string[] = [];
	if (outcome.removed.length > 0) parts.push(`pruned ${outcome.removed.join(", ")}`);
	if (outcome.keepUnverified) parts.push("kept older versions because the installed pin is not verified");
	if (outcome.preserved.length > 0) parts.push(`kept ${outcome.preserved.join(", ")} (no PanCode install receipt)`);
	if (outcome.staleStaging.length > 0) {
		const count = outcome.staleStaging.length;
		parts.push(`swept ${count} abandoned install ${count === 1 ? "directory" : "directories"}`);
	}
	if (allFailed.length > 0) {
		parts.push(`could not prune ${allFailed.map((item) => `${item.version} (${item.error})`).join(", ")}`);
	}
	return {
		pruned: outcome.removed,
		pruneFailed: allFailed,
		note: parts.length === 0 ? "" : `; ${parts.join("; ")}`,
	};
}

function unpack(bytes: Buffer, download: PinnedProgramDownload): Map<string, ArchiveEntry> {
	if (download.archive === "raw") {
		// The asset is the binary. The registry names it with an empty member
		// path, so the synthetic map key matches what the caller looks up.
		return new Map([["", { path: "", data: bytes, mode: 0o755 }]]);
	}
	if (download.archive === "zip") return readZipEntries(bytes);
	return readTarGzEntries(bytes);
}

/** The configured mirror, or null for upstream. */
function toolchainMirror(): string | null {
	const value = process.env.PANCODE_PROGRAMS_MIRROR?.trim();
	return value ? value : null;
}

/**
 * Where a pinned URL's asset lives on a mirror:
 * `<mirror>/<id>/<version>/<name>`, where `<name>` is the URL's last path segment. The namespace keeps tools whose
 * assets share a name (every `LICENSE`) from colliding. A mirror that is a URL
 * stays a URL; anything else is a local directory and becomes a file path.
 */
export function mirroredSources(url: string, mirror: string, id: string, version: string): string[] {
	const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
	if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(mirror) && !mirror.startsWith("file:")) {
		const base = mirror.replace(/\/+$/u, "");
		const leaf = encodeURIComponent(name);
		return [`${base}/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${leaf}`];
	}
	const dir = mirror.startsWith("file:") ? fileURLToPath(mirror) : mirror;
	return [join(dir, id, version, name)];
}

type VerifiedFetch = { ok: true; bytes: Buffer } | { ok: false; mismatch: boolean; message: string };

/**
 * The first candidate whose bytes match the pinned sha256. A candidate that
 * cannot be fetched or hashes wrong is skipped, and nothing is written unless
 * a candidate verifies.
 */
async function fetchVerified(
	candidates: string[],
	expected: string,
	fetcher: ProgramFetcher,
	progress: (message: string) => void,
): Promise<VerifiedFetch> {
	const mismatches: string[] = [];
	const errors: string[] = [];
	for (const source of candidates) {
		let bytes: Buffer;
		try {
			progress(`downloading ${source}`);
			bytes = await fetcher(source);
		} catch (error) {
			errors.push(candidates.length === 1 ? messageOf(error) : `${source}: ${messageOf(error)}`);
			continue;
		}
		const actual = sha256Hex(bytes);
		if (actual === expected) return { ok: true, bytes };
		mismatches.push(`checksum mismatch for ${source}: expected ${expected}, got ${actual}`);
	}
	if (mismatches.length === 0) return { ok: false, mismatch: false, message: errors.join("; ") };
	return { ok: false, mismatch: true, message: `${[...mismatches, ...errors].join("; ")}. Nothing was written.` };
}

async function fetchAsset(url: string, timeoutMs: number): Promise<Buffer> {
	if (!/^https?:\/\//iu.test(url)) return readFile(url);
	const response = await fetch(url, {
		redirect: "follow",
		signal: AbortSignal.timeout(timeoutMs),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
	return Buffer.from(await response.arrayBuffer());
}

/**
 * What a binary is called once installed, for the platform being installed.
 *
 * Keyed off the target rather than `process.platform`, because `--platform`
 * exists: installing the win32 asset from Linux has to write `herdr.exe`, and
 * writing `herdr` there would produce a directory Windows could never run and
 * that the resolution ladder on Windows would report as not installed.
 */
function executableName(name: string, platform: ProgramPlatform): string {
	return platform.startsWith("win32") ? `${name}.exe` : name;
}

function failure(
	id: string,
	version: string,
	dir: string,
	message: string,
	failureKind: ProgramInstallFailureKind = "other",
): ProgramInstallResult {
	return {
		ok: false,
		id,
		version,
		dir,
		binaries: [],
		documents: [],
		skipped: false,
		pruned: [],
		pruneFailed: [],
		failureKind,
		message,
	};
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
