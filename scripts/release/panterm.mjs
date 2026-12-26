// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * Local-directory PanTerm archive ingestion for release builds.
 *
 * Scans one or more directories (--panterm-dir / PANCODE_PANTERM_DIR) for
 * PanTerm archives matching the 0.9.9 asset contract:
 *   panterm-<version>-linux-x64.tar.gz       (panterm/panterm, LICENSE, README.md)
 *   panterm-<version>-win-x64.zip            (panterm/panterm.exe, LICENSE, README.md)
 *   panterm-<version>-darwin-arm64.tar.gz    (PanTerm.app/...)
 *
 * Verifies any sibling .sha256 / SHA256SUMS files, checks archive structure,
 * traversal/symlink safety and executable magic bytes, enforces a single
 * PanTerm version across all targets, and copies the verified bytes into the
 * release's assets/ directory without modifying source files.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, posix, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";

const PANTERM_LOCK_PATH = fileURLToPath(new URL("../../apps/panterm/upstream.lock", import.meta.url));

/** Read `[panterm].version` from `apps/panterm/upstream.lock`, the single tracked source of truth. */
export function readPantermLockVersion(lockPath = PANTERM_LOCK_PATH) {
	const text = readFileSync(lockPath, "utf8");
	const version = /^\[panterm\]\r?\n(?:(?!\[)[^\r\n]*\r?\n)*version\s*=\s*"([^"]+)"/mu.exec(text)?.[1]?.trim();
	if (!version) throw new Error(`Missing [panterm].version in ${lockPath}`);
	return version;
}

const PANTERM_ARCHIVE_SPECS = {
	"linux-x64": { format: "tar.gz", root: "panterm", binary: "panterm/panterm", magic: "elf" },
	"win-x64": { format: "zip", root: "panterm", binary: "panterm/panterm.exe", magic: "pe" },
	"darwin-arm64": {
		format: "tar.gz",
		root: "PanTerm.app",
		binary: "PanTerm.app/Contents/MacOS/panterm",
		magic: "macho",
	},
};

const PANTERM_FILENAME =
	/^panterm-([0-9A-Za-z][0-9A-Za-z._-]*)-(linux-x64\.tar\.gz|win-x64\.zip|darwin-arm64\.tar\.gz)$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;

const sha256Buffer = (buf) => createHash("sha256").update(buf).digest("hex");

/** Parse a contract-conforming PanTerm archive filename, or null for any other file. */
export function parsePantermArchiveName(filename) {
	const match = PANTERM_FILENAME.exec(filename);
	if (!match) return null;
	const [, version, suffix] = match;
	if (!version || version.includes("..")) return null;
	const target = suffix.endsWith(".tar.gz") ? suffix.slice(0, -".tar.gz".length) : suffix.slice(0, -".zip".length);
	return { filename, version, target };
}

const gh = (...args) => execFileSync("gh", [...args, "--repo", "panmorphic/pancode"], { encoding: "utf8" });

/** The release of its own that holds the Linux and Windows archives of a window version no PanCode release has shipped yet. */
export const windowTag = (version) => `window-${version}`;

/**
 * Where each window archive of `version` is published, as target -> { tag, file }. An unchanged window comes from the
 * latest PanCode release and a changed one from its window release. A Mac takes the newest archive there is, because
 * only x.y.0 builds one.
 */
export function publishedWindows(version = readPantermLockVersion()) {
	const releases = JSON.parse(gh("release", "list", "--limit", "20", "--json", "tagName,isLatest,isDraft"));
	const tags = [windowTag(version), releases.find((entry) => entry.isLatest)?.tagName];
	const found = {};
	for (const tag of tags.filter((name) => releases.some((entry) => entry.tagName === name && !entry.isDraft)))
		for (const { name } of JSON.parse(gh("release", "view", tag, "--json", "assets")).assets) {
			const parsed = parsePantermArchiveName(name);
			if (parsed && (parsed.version === version || parsed.target === "darwin-arm64"))
				found[parsed.target] ??= { tag, file: name, version: parsed.version };
		}
	return found;
}

/**
 * Downloads the published archives of this window into `out`, one directory per release beside its SHA256SUMS, and
 * returns the directories. release.mjs builds a changed window while the release builds, so this waits for it.
 */
export async function fetchPublishedWindows(out, skip, signal) {
	const deadline = Date.now() + 20 * 60_000;
	let found = publishedWindows();
	while (["linux-x64", "win-x64"].some((target) => !found[target] && !skip.includes(target))) {
		if (Date.now() > deadline)
			throw new Error(`no release holds window ${readPantermLockVersion()} for Linux and Windows`);
		await setTimeout(10_000, undefined, { signal });
		found = publishedWindows();
	}
	const wanted = Object.entries(found).filter(([target]) => !skip.includes(target));
	const dirs = [...new Set(wanted.map(([, { tag }]) => tag))].map((tag) => {
		const files = wanted.filter(([, entry]) => entry.tag === tag).map(([, { file }]) => file);
		const dir = join(out, tag);
		gh("release", "download", tag, "--dir", dir, ...[...files, "SHA256SUMS"].flatMap((name) => ["--pattern", name]));
		console.log(`window archives from ${tag}: ${files.join(", ")}`);
		return dir;
	});
	return dirs;
}

/** Combine repeatable CLI --panterm-dir flags with PANCODE_PANTERM_DIR (delimiter-separated). */
export function resolvePantermDirs({ cliDirs = [], env = process.env } = {}) {
	const raw = [...cliDirs, ...(env.PANCODE_PANTERM_DIR ? env.PANCODE_PANTERM_DIR.split(delimiter) : [])];
	const seen = new Set();
	const dirs = [];
	for (const entry of raw) {
		const trimmed = entry.trim();
		if (!trimmed) continue;
		const resolved = resolve(trimmed);
		if (seen.has(resolved)) continue;
		seen.add(resolved);
		dirs.push(resolved);
	}
	return dirs;
}

/**
 * Which PanTerm targets must be present for the requested PanCode bundle targets: one per bundle. A linux-x64
 * bundle also serves WSL2 x64, which installs Windows PanTerm, so it requires win-x64 whatever host builds the
 * release.
 */
export function requiredPantermTargets(bundleTargets) {
	const required = new Set(bundleTargets);
	if (required.has("linux-x64")) required.add("win-x64");
	return [...required].sort();
}

function parseChecksumLines(content, sourceLabel) {
	const map = new Map();
	for (const rawLine of content.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line) continue;
		const match = /^([0-9A-Fa-f]{64})\s+\*?(.+)$/u.exec(line);
		if (!match) throw new Error(`malformed checksum line in ${sourceLabel}: ${line}`);
		const digest = match[1].toLowerCase();
		const name = match[2].trim();
		const previous = map.get(name);
		if (previous && previous !== digest) {
			throw new Error(`conflicting checksums for ${name} in ${sourceLabel}`);
		}
		map.set(name, digest);
	}
	return map;
}

function verifySidecarChecksums(dir, filename, actualSha, dirSums) {
	const sidecar = join(dir, `${filename}.sha256`);
	if (existsSync(sidecar)) {
		const text = readFileSync(sidecar, "utf8").trim();
		const parts = text.split(/\s+/u);
		const digest = (parts[0] ?? "").toLowerCase();
		if (!SHA256_HEX.test(digest)) {
			throw new Error(`malformed SHA-256 in ${sidecar}: ${text}`);
		}
		const listedName = (parts[1] ?? "").replace(/^\*/u, "");
		if (listedName && listedName !== filename) {
			throw new Error(`${sidecar} names ${listedName}, expected ${filename}`);
		}
		if (digest !== actualSha) {
			throw new Error(`${filename} has SHA-256 ${actualSha}, but ${sidecar} lists ${digest}`);
		}
	}
	const listed = dirSums.get(filename);
	if (listed && listed !== actualSha) {
		throw new Error(`${filename} has SHA-256 ${actualSha}, but ${join(dir, "SHA256SUMS")} lists ${listed}`);
	}
}

function normalizeMemberPath(raw, expectedRoot, archiveLabel) {
	if (!raw || raw.includes("\0") || raw.includes("\\")) {
		throw new Error(`${archiveLabel}: unsafe archive member ${JSON.stringify(raw)}`);
	}
	const trimmed = raw.replace(/^\.\//u, "").replace(/\/+$/u, "");
	if (!trimmed || trimmed === ".") return null;
	if (trimmed.startsWith("/") || /^[A-Za-z]:/u.test(trimmed)) {
		throw new Error(`${archiveLabel}: absolute archive member ${raw}`);
	}
	const parts = trimmed.split("/");
	if (parts.some((p) => p === "" || p === "." || p === "..")) {
		throw new Error(`${archiveLabel}: path traversal member ${raw}`);
	}
	if (parts[0] !== expectedRoot) {
		throw new Error(`${archiveLabel}: unexpected archive root (expected ${expectedRoot}/): ${raw}`);
	}
	return trimmed;
}

function checkMagicBytes(buf, kind, label) {
	if (buf.length < 4) throw new Error(`${label}: binary is too small (${buf.length} bytes)`);
	if (kind === "elf") {
		if (buf[0] !== 0x7f || buf[1] !== 0x45 || buf[2] !== 0x4c || buf[3] !== 0x46) {
			throw new Error(`${label}: expected ELF magic header`);
		}
		return;
	}
	if (kind === "pe") {
		if (buf[0] !== 0x4d || buf[1] !== 0x5a) {
			throw new Error(`${label}: expected MZ/PE magic header`);
		}
		return;
	}
	if (kind === "macho") {
		const magic = buf.readUInt32BE(0);
		// Mach-O 64-bit little/big endian or universal fat binary (32/64-bit).
		const valid = new Set([0xcffaedfe, 0xfeedfacf, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
		if (!valid.has(magic)) {
			throw new Error(`${label}: expected Mach-O magic header, got 0x${magic.toString(16)}`);
		}
	}
}

function parseTarNumber(buf, start, length) {
	if ((buf[start] & 0x80) !== 0) {
		// GNU base-256 big-endian integer.
		let value = 0;
		for (let i = start + 1; i < start + length; i += 1) value = value * 256 + buf[i];
		return value;
	}
	const text = buf
		.subarray(start, start + length)
		.toString("ascii")
		.replace(/\0.*$/u, "")
		.trim();
	if (!text) return 0;
	const parsed = Number.parseInt(text, 8);
	if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`invalid tar octal field: ${JSON.stringify(text)}`);
	return parsed;
}

function parsePaxRecords(data) {
	const out = {};
	const text = data.toString("utf8");
	let pos = 0;
	while (pos < text.length) {
		const space = text.indexOf(" ", pos);
		if (space < 0) break;
		const len = Number.parseInt(text.slice(pos, space), 10);
		if (!Number.isFinite(len) || len <= 0 || pos + len > text.length) break;
		const record = text.slice(space + 1, pos + len - 1);
		const eq = record.indexOf("=");
		if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
		pos += len;
	}
	return out;
}

function readTarGzEntries(archiveBytes, spec, archiveLabel) {
	const raw = gunzipSync(archiveBytes);
	const files = new Map();
	let pendingLongName = null;
	let pendingLongLink = null;
	let pendingPax = null;
	const allowSymlink = spec.root === "PanTerm.app";

	let offset = 0;
	while (offset + 512 <= raw.length) {
		const header = raw.subarray(offset, offset + 512);
		let allZero = true;
		for (let i = 0; i < 512; i += 1) {
			if (header[i] !== 0) {
				allZero = false;
				break;
			}
		}
		if (allZero) break;

		const recordedSum = parseTarNumber(header, 148, 8);
		let computedSum = 0;
		for (let i = 0; i < 512; i += 1) computedSum += i >= 148 && i < 156 ? 32 : header[i];
		if (computedSum !== recordedSum) {
			throw new Error(`${archiveLabel}: corrupt tar header checksum at offset ${offset}`);
		}

		const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
		const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
		const linkName = header.subarray(157, 257).toString("utf8").replace(/\0.*$/u, "");
		const mode = parseTarNumber(header, 100, 8);
		const typeflag = String.fromCharCode(header[156]);
		const isMeta = typeflag === "L" || typeflag === "K" || typeflag === "x" || typeflag === "g";
		const headerSize = parseTarNumber(header, 124, 12);
		const size = !isMeta && pendingPax?.size !== undefined ? Number.parseInt(pendingPax.size, 10) : headerSize;
		if (!Number.isFinite(size) || size < 0) {
			throw new Error(`${archiveLabel}: invalid tar entry size for ${rawName}`);
		}
		const dataStart = offset + 512;
		const fullBlocks = Math.ceil(size / 512) * 512;
		if (dataStart + size > raw.length) {
			throw new Error(`${archiveLabel}: truncated tar entry ${rawName}`);
		}
		const payload = raw.subarray(dataStart, dataStart + size);
		offset = dataStart + fullBlocks;

		if (typeflag === "L") {
			pendingLongName = payload.toString("utf8").replace(/\0.*$/u, "");
			continue;
		}
		if (typeflag === "K") {
			pendingLongLink = payload.toString("utf8").replace(/\0.*$/u, "");
			continue;
		}
		if (typeflag === "x") {
			pendingPax = parsePaxRecords(payload);
			continue;
		}
		if (typeflag === "g") continue;

		const fullName = pendingPax?.path ?? pendingLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
		const fullLink = pendingPax?.linkpath ?? pendingLongLink ?? linkName;
		pendingLongName = null;
		pendingLongLink = null;
		pendingPax = null;

		const norm = normalizeMemberPath(fullName, spec.root, archiveLabel);
		if (norm === null) continue;

		if (typeflag === "5") continue;
		if (typeflag === "2") {
			if (!allowSymlink) throw new Error(`${archiveLabel}: symlink entry refused: ${fullName}`);
			if (!fullLink || fullLink.startsWith("/") || fullLink.includes("\0") || fullLink.includes("\\")) {
				throw new Error(`${archiveLabel}: unsafe symlink target ${fullName} -> ${fullLink}`);
			}
			const resolvedTarget = posix.normalize(posix.join(posix.dirname(norm), fullLink));
			if (resolvedTarget !== spec.root && !resolvedTarget.startsWith(`${spec.root}/`)) {
				throw new Error(`${archiveLabel}: symlink escapes ${spec.root}/: ${fullName} -> ${fullLink}`);
			}
			continue;
		}
		if (typeflag !== "0" && typeflag !== "\0") {
			throw new Error(`${archiveLabel}: unsupported tar entry type '${typeflag}' for ${fullName}`);
		}
		if (files.has(norm)) throw new Error(`${archiveLabel}: duplicate archive member ${norm}`);
		files.set(norm, { data: payload, mode });
	}
	return files;
}

function readZipEntries(buf, spec, archiveLabel) {
	const minEnd = Math.max(0, buf.length - 22 - 65535);
	let eocd = -1;
	for (let i = buf.length - 22; i >= minEnd; i -= 1) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			const commentLen = buf.readUInt16LE(i + 20);
			if (i + 22 + commentLen === buf.length) {
				eocd = i;
				break;
			}
		}
	}
	if (eocd < 0) throw new Error(`${archiveLabel}: invalid zip archive (missing EOCD)`);
	const entryCount = buf.readUInt16LE(eocd + 10);
	const cdSize = buf.readUInt32LE(eocd + 12);
	const cdOffset = buf.readUInt32LE(eocd + 16);
	if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		throw new Error(`${archiveLabel}: ZIP64 archives are not supported`);
	}
	const files = new Map();
	let pos = cdOffset;
	for (let i = 0; i < entryCount; i += 1) {
		if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
			throw new Error(`${archiveLabel}: corrupt zip central directory`);
		}
		const flags = buf.readUInt16LE(pos + 8);
		const method = buf.readUInt16LE(pos + 10);
		const crc = buf.readUInt32LE(pos + 16);
		const compSize = buf.readUInt32LE(pos + 20);
		const uncompSize = buf.readUInt32LE(pos + 24);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const extAttr = buf.readUInt32LE(pos + 38);
		const localOffset = buf.readUInt32LE(pos + 42);
		const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
		pos += 46 + nameLen + extraLen + commentLen;

		if ((flags & 1) !== 0) throw new Error(`${archiveLabel}: encrypted zip entry refused: ${rawName}`);
		const unixType = (extAttr >>> 16) & 0o170000;
		if (unixType === 0o120000) throw new Error(`${archiveLabel}: symlink entry refused in zip: ${rawName}`);

		const norm = normalizeMemberPath(rawName, spec.root, archiveLabel);
		if (rawName.endsWith("/") || norm === null) continue;
		if (files.has(norm)) throw new Error(`${archiveLabel}: duplicate archive member ${norm}`);
		if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
			throw new Error(`${archiveLabel}: corrupt zip local header for ${rawName}`);
		}
		const lNameLen = buf.readUInt16LE(localOffset + 26);
		const lExtraLen = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lNameLen + lExtraLen;
		if (dataStart + compSize > buf.length) throw new Error(`${archiveLabel}: truncated zip entry ${rawName}`);
		const comp = buf.subarray(dataStart, dataStart + compSize);
		let data;
		if (method === 0) data = comp;
		else if (method === 8) data = inflateRawSync(comp);
		else throw new Error(`${archiveLabel}: unsupported zip compression method ${method} for ${rawName}`);
		if (data.length !== uncompSize) throw new Error(`${archiveLabel}: size mismatch for ${rawName}`);
		if (crc32(data) >>> 0 !== crc) throw new Error(`${archiveLabel}: CRC32 mismatch for ${rawName}`);
		files.set(norm, { data, mode: (extAttr >>> 16) & 0o7777 });
	}
	return files;
}

function verifyLinuxBinaryVersion(binBytes, expectedVersion, archiveLabel) {
	if (process.platform !== "linux" || process.arch !== "x64") return;
	const probeDir = mkdtempSync(join(tmpdir(), "pancode-panterm-ver-"));
	try {
		const binPath = join(probeDir, "panterm");
		writeFileSync(binPath, binBytes, { mode: 0o700 });
		const res = spawnSync(binPath, ["--version"], { encoding: "utf8", timeout: 10_000 });
		if (res.error) {
			throw new Error(`${archiveLabel}: failed to execute panterm --version: ${res.error.message}`);
		}
		if (res.status !== 0) {
			const detail = (res.stderr || res.stdout || "").trim();
			throw new Error(`${archiveLabel}: panterm --version exited ${res.status}${detail ? `: ${detail}` : ""}`);
		}
		const line = (res.stdout ?? "").split(/\r?\n/u)[0]?.trim() ?? "";
		const reported = /^panterm\s+(\S+)$/u.exec(line)?.[1];
		if (reported !== expectedVersion) {
			throw new Error(
				`${archiveLabel}: panterm --version reported ${reported ?? JSON.stringify(line)}, expected ${expectedVersion}`,
			);
		}
	} finally {
		rmSync(probeDir, { recursive: true, force: true });
	}
}

function validatePantermArchive(bytes, target, archiveLabel) {
	const spec = PANTERM_ARCHIVE_SPECS[target];
	const files =
		spec.format === "zip" ? readZipEntries(bytes, spec, archiveLabel) : readTarGzEntries(bytes, spec, archiveLabel);
	const bin = files.get(spec.binary);
	if (!bin || bin.data.length === 0) {
		throw new Error(`${archiveLabel}: missing required binary ${spec.binary}`);
	}
	if (spec.format === "tar.gz" && (bin.mode & 0o111) === 0) {
		throw new Error(`${archiveLabel}: ${spec.binary} is not executable (mode 0${bin.mode.toString(8)})`);
	}
	checkMagicBytes(bin.data, spec.magic, `${archiveLabel} (${spec.binary})`);
	const requiredFiles =
		spec.root === "panterm" ? ["panterm/LICENSE", "panterm/README.md"] : ["PanTerm.app/Contents/Info.plist"];
	for (const required of requiredFiles) {
		if (!files.has(required)) throw new Error(`${archiveLabel}: missing required file ${required}`);
	}
	return { binarySha256: sha256Buffer(bin.data), binaryData: bin.data };
}

/**
 * Ingest verified PanTerm archives from local directories into `assetsDir`.
 * Returns null when no PanTerm targets are required and none were found.
 */
export function ingestPantermAssets({
	pantermDirs,
	bundleTargets,
	assetsDir,
	expectedVersion = readPantermLockVersion(),
	verifyBinary = true,
}) {
	const required = requiredPantermTargets(bundleTargets);
	const found = new Map();

	for (const dir of pantermDirs) {
		if (!existsSync(dir) || !statSync(dir).isDirectory()) {
			throw new Error(`PanTerm directory does not exist or is not a directory: ${dir}`);
		}
		const sumsPath = join(dir, "SHA256SUMS");
		const dirSums = existsSync(sumsPath) ? parseChecksumLines(readFileSync(sumsPath, "utf8"), sumsPath) : new Map();

		for (const entry of readdirSync(dir).sort()) {
			const parsed = parsePantermArchiveName(entry);
			if (!parsed) continue;
			const fullPath = join(dir, entry);
			if (!statSync(fullPath).isFile()) continue;
			if (found.has(parsed.target)) {
				const prev = found.get(parsed.target);
				throw new Error(`multiple PanTerm archives supplied for ${parsed.target}: ${prev.sourcePath} and ${fullPath}`);
			}
			const bytes = readFileSync(fullPath);
			const sha256 = sha256Buffer(bytes);
			verifySidecarChecksums(dir, entry, sha256, dirSums);
			const { binarySha256, binaryData } = validatePantermArchive(bytes, parsed.target, fullPath);
			found.set(parsed.target, {
				...parsed,
				sourcePath: fullPath,
				bytes,
				sha256,
				binarySha256,
				binaryData,
			});
		}
	}

	const missing = required.filter((target) => !found.has(target));
	if (missing.length > 0) {
		const where =
			pantermDirs.length > 0
				? `searched ${pantermDirs.join(", ")}`
				: "pass --panterm-dir <dir> or set PANCODE_PANTERM_DIR";
		throw new Error(`missing required PanTerm release archive(s) for ${missing.join(", ")} (${where})`);
	}
	if (found.size === 0) return null;

	// A Mac may get the window of an earlier release: only x.y.0 builds a new one.
	const versions = new Set([...found.values()].filter((i) => i.target !== "darwin-arm64").map((i) => i.version));
	if (versions.size === 0) versions.add(found.get("darwin-arm64").version);
	if (versions.size > 1) {
		const detail = [...found.values()].map((item) => `${item.target}=${item.version}`).join(", ");
		throw new Error(`PanTerm release archives disagree on version: ${detail}`);
	}
	const [version] = versions;
	if (expectedVersion && version !== expectedVersion) {
		throw new Error(`PanTerm release archives have version ${version}, expected ${expectedVersion}`);
	}
	const linuxItem = found.get("linux-x64");
	if (linuxItem && verifyBinary && expectedVersion) {
		verifyLinuxBinaryVersion(linuxItem.binaryData, expectedVersion, linuxItem.sourcePath);
	}

	const assets = {};
	const files = [];
	for (const target of [...found.keys()].sort()) {
		const item = found.get(target);
		const dest = join(assetsDir, item.filename);
		const tmp = `${dest}.${process.pid}.tmp`;
		try {
			writeFileSync(tmp, item.bytes);
			renameSync(tmp, dest);
		} catch (error) {
			rmSync(tmp, { force: true });
			throw error;
		}
		assets[target] = {
			file: item.filename,
			sha256: item.sha256,
			binarySha256: item.binarySha256,
		};
		files.push(item.filename);
	}
	files.sort();
	return { version, assets, files };
}
