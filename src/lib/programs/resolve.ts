// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { programRoots, programVersionDir, statOrNull } from "./paths.js";
import {
	currentProgramPlatform,
	findPinnedProgram,
	findPinnedProgramByBinary,
	normalizeProgramBinaryName,
	PINNED_PROGRAMS,
} from "./registry.js";
import { installedProgramVersions, verifyVendoredEntryBinary } from "./remove.js";
import type { PinnedProgram, ProgramPathCandidate, ProgramResolution, ProgramStatus } from "./types.js";
import { probeBinaryVersion, satisfiesMinimum } from "./version.js";

/**
 * The shared resolution ladder: PATH, then the vendored pin, then nothing. A
 * row marked `pinnedOnly` (the files pane's yazi and ya) resolves only its
 * vendored pin, so the pane, doctor and profile lookups never run a PATH copy.
 *
 * PATH comes first because a tool the operator installed themselves is the one
 * they maintain, and PanCode downloading a second copy of a program already on the
 * machine is a surprise. It only wins when its version clears the registry's
 * floor, because the alternative is PanCode driving a surface that release does not
 * have and reporting the resulting failure as a bug in the feature.
 *
 * Nothing here downloads, spawns a server, or writes to disk. It is safe on the
 * interactive startup path and inside doctor, both of which promise to create
 * nothing.
 */

export interface PathLookupHost {
	platform?: NodeJS.Platform;
	env?: NodeJS.ProcessEnv;
}

const DEFAULT_WIN32_PATHEXT = [".com", ".exe", ".bat", ".cmd"];

function envLookup(env: NodeJS.ProcessEnv, key: string): string | undefined {
	if (env[key] !== undefined) return env[key];
	const upper = key.toUpperCase();
	const match = Object.keys(env).find((candidate) => candidate.toUpperCase() === upper);
	return match === undefined ? undefined : env[match];
}

const WIN32_PYTHON_STORE_STUB = /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/iu;

function isInWindowsApps(filePath: string): boolean {
	return filePath.replaceAll("/", "\\").toLowerCase().includes("\\microsoft\\windowsapps\\");
}

/**
 * Windows ships Microsoft Store redirect stubs for python/python3 under Microsoft\WindowsApps. Real Store
 * App Execution Aliases (pwsh.exe, winget.exe, wt.exe) live in the same folder and stay resolvable.
 */
export function isWindowsAppsPythonStub(filePath: string): boolean {
	if (!isInWindowsApps(filePath)) return false;
	const normalized = filePath.replaceAll("/", "\\");
	const base = normalized.slice(normalized.lastIndexOf("\\") + 1);
	return WIN32_PYTHON_STORE_STUB.test(base);
}

/** Non-Python App Execution Aliases under Microsoft\WindowsApps fail statSync with EACCES yet lstat as reparse links and spawn. */
export function isWindowsAppExecAlias(filePath: string): boolean {
	if (!isInWindowsApps(filePath) || isWindowsAppsPythonStub(filePath)) return false;
	try {
		return lstatSync(filePath).isSymbolicLink();
	} catch {
		return false;
	}
}

/** Windows executable filenames for `name`, honoring PATHEXT order without matching extensionless POSIX shims. */
export function win32ExecutableCandidates(name: string, pathext: string | undefined = process.env.PATHEXT): string[] {
	const raw = (pathext ?? "")
		.split(";")
		.map((ext) => ext.trim().toLowerCase())
		.filter((ext) => ext.startsWith(".") && ext.length > 1);
	const exts = raw.length > 0 ? [...new Set(raw)] : DEFAULT_WIN32_PATHEXT;
	const lower = name.toLowerCase();
	if (exts.some((ext) => lower.endsWith(ext))) return [name];
	return exts.map((ext) => `${name}${ext}`);
}

/** First executable named `name` on PATH, or null. */
export function findExecutableOnPath(name: string, host?: PathLookupHost): string | null {
	const platform = host?.platform ?? process.platform;
	const env = host?.env ?? process.env;
	const pathEnv = envLookup(env, "PATH");
	if (!pathEnv) return null;
	const sep = platform === "win32" ? ";" : ":";
	const candidates = platform === "win32" ? win32ExecutableCandidates(name, envLookup(env, "PATHEXT")) : [name];
	for (const rawDir of pathEnv.split(sep)) {
		const dir = platform === "win32" ? rawDir.trim().replace(/^"(.*)"$/u, "$1") : rawDir;
		if (!dir) continue;
		for (const candidate of candidates) {
			const full = join(dir, candidate);
			if (platform === "win32" && isWindowsAppsPythonStub(full)) continue;
			const stat = statOrNull(full);
			if (stat?.isFile() && (platform === "win32" ? stat.size > 0 : (stat.mode & 0o111) !== 0)) return full;
			if (platform === "win32" && stat === null && isWindowsAppExecAlias(full)) return full;
		}
	}
	return null;
}

/**
 * Resolve a Python 3 command vector on PATH. POSIX uses `python3`; Windows installs `python.exe` or the
 * Python Launcher (`py.exe -3`) while `WindowsApps\python3.exe` is an App Execution Alias stub.
 */
export function resolvePython3Command(host?: PathLookupHost): { file: string; prefixArgs: string[] } | null {
	const platform = host?.platform ?? process.platform;
	const direct = findExecutableOnPath("python3", host);
	if (direct !== null) return { file: direct, prefixArgs: [] };
	if (platform !== "win32") return null;
	const python = findExecutableOnPath("python", host);
	if (python !== null) return { file: python, prefixArgs: [] };
	const launcher = findExecutableOnPath("py", host);
	if (launcher !== null) return { file: launcher, prefixArgs: ["-3"] };
	return null;
}

/**
 * Programs provisioned directly by PanCode's release installers under `<data>/tools/<id>/<version>/`
 * without a `PINNED_PROGRAMS` registry row (their integrity is anchored by the release's `SHA256SUMS`
 * rather than a per-platform URL table in source).
 */
const RELEASE_VENDORED_PROGRAMS = new Set(["panterm"]);

function parseVendoredVersion(version: string): { nums: [number, number, number]; rev: number } | null {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:-(\d+))?$/u.exec(version);
	if (!match) return null;
	return {
		nums: [Number(match[1]), Number(match[2]), Number(match[3])],
		rev: match[4] === undefined ? 0 : Number(match[4]),
	};
}

/** Descending order so a newer installed release wins if an older version directory survived beside it. */
function compareVendoredVersionDesc(a: string, b: string): number {
	const left = parseVendoredVersion(a);
	const right = parseVendoredVersion(b);
	if (left !== null && right !== null) {
		for (let i = 0; i < 3; i += 1) {
			const diff = (right.nums[i] ?? 0) - (left.nums[i] ?? 0);
			if (diff !== 0) return diff;
		}
		if (right.rev !== left.rev) return right.rev - left.rev;
	} else if (left !== null) {
		return -1;
	} else if (right !== null) {
		return 1;
	}
	return b.localeCompare(a);
}

/** First runnable installer-vendored binary for an allow-listed release program, own data root before operator's. */
function findReleaseVendoredBinary(name: string): { binaryPath: string; version: string } | null {
	const bare = (process.platform === "win32" ? name.toLowerCase() : name).replace(/\.exe$/u, "");
	if (!RELEASE_VENDORED_PROGRAMS.has(bare)) return null;
	const file = process.platform === "win32" ? `${bare}.exe` : bare;
	for (const root of programRoots()) {
		const versions = installedProgramVersions(bare, { root }).sort(compareVendoredVersionDesc);
		for (const version of versions) {
			const candidate = join(root, bare, version, file);
			const stat = statOrNull(candidate);
			if (stat?.isFile() && (process.platform === "win32" ? stat.size > 0 : (stat.mode & 0o111) !== 0)) {
				return { binaryPath: candidate, version };
			}
		}
	}
	return null;
}

/**
 * Resolve one executable name through the ladder.
 *
 * A name that is not in the registry gets a PATH lookup first; release-vendored
 * programs such as `panterm` then fall back to `<data>/tools/<id>/<version>/`.
 */
export function resolveProgramBinary(name: string): ProgramResolution {
	const normalized = normalizeProgramBinaryName(name);
	const foldedPinned = PINNED_PROGRAMS.find((row) => row.pinnedOnly === true && row.id === normalized) ?? null;
	const entry = findPinnedProgramByBinary(name) ?? findPinnedProgram(name) ?? foldedPinned;
	if (entry === null) {
		const found = findExecutableOnPath(name);
		const vendored = findReleaseVendoredBinary(name);
		if (found !== null) {
			return {
				source: "path",
				binaryPath: found,
				version: null,
				entry: null,
				pathCandidate: { path: found, version: null, satisfiesMinimum: true },
				vendoredPath: vendored?.binaryPath ?? null,
			};
		}
		if (vendored !== null) {
			return {
				source: "vendored",
				binaryPath: vendored.binaryPath,
				version: vendored.version,
				entry: null,
				pathCandidate: null,
				vendoredPath: vendored.binaryPath,
			};
		}
		return {
			source: "none",
			binaryPath: null,
			version: null,
			entry: null,
			pathCandidate: null,
			vendoredPath: null,
		};
	}
	// An entry asked for by tool id resolves its primary binary; asked for by
	// binary name it resolves that binary, so `ya` does not silently become `yazi`.
	const binary =
		entry.binaries.find((bin) => (entry.pinnedOnly === true ? bin.toLowerCase() === normalized : bin === name)) ??
		entry.primaryBinary;
	return resolveEntryBinary(entry, binary);
}

/**
 * The first receipt- and digest-verified vendored copy of `binary` at this pin, this process's own
 * before the operator's; null when none passes containment, receipt, execute-bit, and sha256 checks.
 */
function findVendoredBinary(entry: PinnedProgram, binary: string): string | null {
	const platform = currentProgramPlatform();
	for (const root of programRoots()) {
		const verified = verifyVendoredEntryBinary(root, entry, binary, platform);
		if (verified !== null) return verified;
	}
	return null;
}

/** The ladder for a known registry row and one of its binaries; a `pinnedOnly` row skips PATH entirely. */
function resolveEntryBinary(entry: PinnedProgram, binary: string): ProgramResolution {
	if (entry.pinnedOnly === true) return resolvePinnedEntryBinary(entry, binary);
	const pathCandidate = probePathCandidate(entry, binary);
	const vendoredPath = findVendoredBinary(entry, binary);

	if (pathCandidate?.satisfiesMinimum) {
		return {
			source: "path",
			binaryPath: pathCandidate.path,
			version: pathCandidate.version,
			entry,
			pathCandidate,
			vendoredPath,
		};
	}
	if (vendoredPath !== null) {
		return {
			source: "vendored",
			binaryPath: vendoredPath,
			version: entry.version,
			entry,
			pathCandidate,
			vendoredPath,
		};
	}
	return { source: "none", binaryPath: null, version: null, entry, pathCandidate, vendoredPath: null };
}

/**
 * The vendored pin of a registry tool and nothing else: no PATH lookup, no
 * version probe. This is what PanCode runs when the tool is part of PanCode itself
 * rather than something it borrows from the operator, which is the case for
 * herdr hosting PanCode's own private panes: an operator's herdr is their
 * program, at their version, with their config, and hosting on it would break
 * the isolation the private host exists for. Null when the pin is not installed
 * or fails receipt/digest verification.
 */
export function resolveVendoredBinary(id: string): { binaryPath: string; version: string } | null {
	const entry = findPinnedProgram(id);
	if (entry === null) return null;
	const path = findVendoredBinary(entry, entry.primaryBinary);
	return path !== null ? { binaryPath: path, version: entry.version } : null;
}

/**
 * One binary of a row at its pin and nothing else: no PATH lookup, no version probe. A program an extension
 * declares resolves only here, so a same-named program on PATH never runs in place of the bytes the operator approved.
 */
export function resolvePinnedEntryBinary(entry: PinnedProgram, binary: string): ProgramResolution {
	const vendoredPath = findVendoredBinary(entry, binary);
	return {
		source: vendoredPath === null ? "none" : "vendored",
		binaryPath: vendoredPath,
		version: vendoredPath === null ? null : entry.version,
		entry,
		pathCandidate: null,
		vendoredPath,
	};
}

/** Whether this platform has a pinned build of `id` that this home has not installed, the gap its install command closes. */
export function pinnedProgramMissing(id: string): boolean {
	const entry = findPinnedProgram(id);
	const platform = currentProgramPlatform();
	if (entry === null || platform === null || entry.downloads[platform] === undefined) return false;
	return resolveVendoredBinary(id) === null;
}

/** Per-entry state for the CLI and doctor. */
export function programStatus(entry: PinnedProgram): ProgramStatus {
	const platform = currentProgramPlatform();
	const supported = platform !== null && entry.downloads[platform] !== undefined;
	const missingVendored = entry.binaries.filter((bin) => findVendoredBinary(entry, bin) === null);
	const installed = missingVendored.length === 0;
	const incomplete =
		entry.pinnedOnly === true && missingVendored.length > 0 && missingVendored.length < entry.binaries.length;
	const rawResolution = resolveEntryBinary(entry, entry.primaryBinary);
	// A pinned-only multi-binary tool (e.g. yazi + ya) is only healthy when every pinned binary is present.
	const resolution: ProgramResolution =
		entry.pinnedOnly === true && !installed
			? { source: "none", binaryPath: null, version: null, entry, pathCandidate: null, vendoredPath: null }
			: rawResolution;
	return {
		id: entry.id,
		version: entry.version,
		license: entry.license,
		platform,
		supported,
		installed,
		installDir: programVersionDir(entry.id, entry.version),
		resolution,
		...(incomplete ? { missingBinaries: missingVendored } : {}),
	};
}

/** Per-entry state for every row, in registry order. */
export function programStatuses(): ProgramStatus[] {
	return PINNED_PROGRAMS.map((entry) => programStatus(entry));
}

/** The one command that fixes a tool PanCode cannot resolve. */
export function installRemedy(id: string): string {
	return id === "yazi" ? "pancode panes install" : `pancode programs install ${id}`;
}

/**
 * What a rejected PATH copy was, and which floor it failed. Null when there is
 * no PATH copy or when the one there was accepted.
 *
 * The floors are deliberately conservative: they sit at the pin for herdr and
 * yazi because PanCode drives socket and plugin surfaces verified against only
 * that release. That is a defensible choice and a costly one, since it rejects
 * binaries an operator installed themselves and that mostly work. The cost is
 * only payable if the rejection is legible, so every renderer of a rejection
 * names the path, the version found, and the floor it missed, and never reports
 * a rejected copy as an absent one.
 */
export function describeFloorRejection(status: ProgramStatus): string | null {
	const candidate = status.resolution.pathCandidate;
	if (candidate === null || candidate.satisfiesMinimum) return null;
	const floor = status.resolution.entry?.minimumVersion ?? status.version;
	const found = candidate.version === null ? "an unreadable version" : candidate.version;
	return `PATH copy ${candidate.path} is ${found}, below the ${floor} floor`;
}

/**
 * One sentence describing where a tool resolved and how its version compares to
 * the pin. Shared by `pancode programs status` and the doctor rows so the two
 * cannot drift into describing the same machine differently.
 */
export function describeResolution(status: ProgramStatus): string {
	const { resolution } = status;
	const entry = resolution.entry;
	if (entry?.pinnedOnly === true) {
		const label = entry.displayName ?? status.id;
		if (resolution.source === "vendored") {
			return `${label} ${status.version} (PanCode's pinned copy) at ${resolution.binaryPath}`;
		}
		if (!status.supported) {
			const platform = status.platform ?? `${process.platform}-${process.arch}`;
			return `the ${label} is not available on this platform (${platform})`;
		}
		if (status.missingBinaries && status.missingBinaries.length > 0) {
			return `${label} ${status.version} is incomplete (missing ${status.missingBinaries.join(", ")}); run \`${installRemedy(status.id)} --force\``;
		}
		const superseded = installedProgramVersions(status.id).filter((version) => version !== status.version);
		if (superseded.length > 0) {
			return `${label} ${superseded.join(", ")} is superseded by ${status.version}; run \`${installRemedy(status.id)}\``;
		}
		return `${label} ${status.version} is not installed; run \`${installRemedy(status.id)}\``;
	}
	const rejection = describeFloorRejection(status);
	if (resolution.source === "path") {
		const version = resolution.version ?? "unreadable version";
		return `PATH ${resolution.binaryPath} (${version}, pin ${status.version})`;
	}
	if (resolution.source === "vendored") {
		// The remedy is deliberately absent here. The rejection cost the operator
		// nothing: PanCode has a copy at the pin and is running it, and printing an
		// install command that would change nothing is its own kind of dishonesty.
		const rejected = rejection === null ? "" : `; ${rejection}, so PanCode runs the vendored copy`;
		return `vendored ${resolution.binaryPath} (${status.version})${rejected}`;
	}
	if (!status.supported) {
		const platform = status.platform ?? `${process.platform}-${process.arch}`;
		// No remedy either: there is no asset to install on this machine, so the
		// rejection is the whole story and naming a command would be a dead end.
		const rejected = rejection === null ? "" : `; ${rejection}`;
		return `not installed and no pinned asset for this platform (${platform})${rejected}`;
	}
	// A PanCode upgrade that moves a pin leaves the old vendored copy behind. That is
	// an update to run, not a tool that was never installed.
	const superseded = installedProgramVersions(status.id).filter((version) => version !== status.version);
	if (superseded.length > 0) {
		const rejected = rejection === null ? "" : `; ${rejection}`;
		return `vendored ${superseded.join(", ")} is superseded by the ${status.version} pin${rejected} (update with \`${installRemedy(status.id)}\`)`;
	}
	if (rejection !== null) {
		return `${rejection}, and nothing is vendored (install with \`${installRemedy(status.id)}\`)`;
	}
	return `not found (install with \`${installRemedy(status.id)}\`)`;
}

function probePathCandidate(entry: PinnedProgram, binary: string): ProgramPathCandidate | null {
	const found = findExecutableOnPath(binary);
	if (found === null) return null;
	// The floor is a property of the tool, and only the primary binary is asked
	// for its version, so a secondary binary inherits the primary's verdict from
	// the same install root rather than being probed with flags it may not have.
	const probeTarget = binary === entry.primaryBinary ? found : (findExecutableOnPath(entry.primaryBinary) ?? found);
	const version = probeBinaryVersion(probeTarget, entry.versionArgs);
	return { path: found, version, satisfiesMinimum: satisfiesMinimum(version, entry.minimumVersion) };
}
