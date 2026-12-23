// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The zig release that builds PanCode's committed native binaries
// (assets/windows-launcher/ and assets/egress-setup/), pinned by SHA-256 per
// build host. One pin for both, so the two builds never drift apart.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";

export const ZIG_VERSION = "0.17.1";
const ZIG_RELEASES = {
	"linux-x64": ["x86_64-linux", "3581863e3cbcfd0fce0efc682ce7e9e93da96668a977791d356a26d2a7e9b17a"],
	"linux-arm64": ["aarch64-linux", "a1546d5646eb184437918d6635ca6b762a0e889eac09cef720ee7a1ed3fe7795"],
	"darwin-x64": ["x86_64-macos", "9af07b20319fbd0c92ee46ad23e81d6a782b1aaea2cfb8dcbff35f1d2c7ddbb7"],
	"darwin-arm64": ["aarch64-macos", "75f1bc7a1e9852f17ec9a0c1895f767c4ec56d46bc8a834920eece1d0359dd8d"],
};

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const sha256File = (file) => sha256(readFileSync(file));

class PermanentFetchError extends Error {}

/**
 * Downloads `url` to `dest` and verifies its SHA-256 against `digest`. Returns `dest` immediately when it already
 * exists with the pinned digest; otherwise streams to a `.part.<pid>` file, retries transient transport and 5xx
 * errors, fails immediately on a digest mismatch or 4xx response, and renames atomically into place on match.
 */
export async function pinnedFetch(url, digest, dest, { retries = 3, timeoutMs = 60_000, headers, label } = {}) {
	if (existsSync(dest) && sha256File(dest) === digest) return dest;
	mkdirSync(dirname(dest), { recursive: true });
	const tag = label ?? url;
	const part = `${dest}.part.${process.pid}`;
	const maxAttempts = Math.max(1, retries);
	let last;
	for (let attempt = 1; attempt <= maxAttempts; attempt++) {
		rmSync(part, { force: true });
		try {
			const response = await fetch(url, {
				signal: AbortSignal.timeout(timeoutMs),
				...(headers ? { headers } : {}),
			});
			if (!response.ok) {
				await response.body?.cancel().catch(() => {});
				const message = `${tag}: HTTP ${response.status}`;
				if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
					throw new PermanentFetchError(message);
				}
				throw new Error(message);
			}
			if (!response.body) throw new Error(`${tag}: empty response body`);
			const hash = createHash("sha256");
			await pipeline(
				response.body,
				async function* (source) {
					for await (const chunk of source) {
						hash.update(chunk);
						yield chunk;
					}
				},
				createWriteStream(part),
			);
			const actual = hash.digest("hex");
			if (actual !== digest) {
				rmSync(part, { force: true });
				throw new PermanentFetchError(`${tag} does not match its pinned SHA-256: got ${actual}, expected ${digest}`);
			}
			renameSync(part, dest);
			return dest;
		} catch (error) {
			rmSync(part, { force: true });
			if (error instanceof PermanentFetchError) throw new Error(error.message);
			last = error;
			if (attempt < maxAttempts) await new Promise((done) => setTimeout(done, attempt * 2000));
		}
	}
	throw new Error(`could not download ${tag}: ${last instanceof Error ? last.message : String(last)}`);
}

/**
 * The zig to build with: `explicit` when given (it must report ZIG_VERSION), otherwise the pinned release, unpacked
 * under $TMPDIR from an archive kept in $TMPDIR/pancode-zig-cache (the directory CI caches), which is checked against
 * its SHA-256 on every unpack and downloaded again when missing or different. `fail` reports and exits.
 */
export async function pinnedZig({ explicit, log, fail }) {
	const zig = explicit !== undefined ? resolve(explicit) : await downloadZig(log, fail);
	const version = execFileSync(zig, ["version"], { encoding: "utf8" }).trim();
	if (version !== ZIG_VERSION) fail(`zig ${version} found; the native binaries are pinned to zig ${ZIG_VERSION}`);
	return zig;
}

async function downloadZig(log, fail) {
	const release = ZIG_RELEASES[`${process.platform}-${process.arch}`];
	if (release === undefined) fail(`no pinned zig for ${process.platform}-${process.arch}; pass --zig <path>`);
	const [name, digest] = release;
	const directory = join(tmpdir(), `pancode-zig-${ZIG_VERSION}-${name}`);
	const zig = join(directory, `zig-${name}-${ZIG_VERSION}`, "zig");
	if (existsSync(zig)) return zig;
	const file = `zig-${name}-${ZIG_VERSION}.tar.xz`;
	const archive = join(tmpdir(), "pancode-zig-cache", file);
	if (!existsSync(archive) || sha256File(archive) !== digest) {
		const url = `https://ziglang.org/download/${ZIG_VERSION}/${file}`;
		log(`downloading ${url}`);
		try {
			// 57 MB, which ziglang.org has served at under 0.5 MB/s.
			await pinnedFetch(url, digest, archive, { timeoutMs: 240_000 });
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error));
		}
	}
	mkdirSync(directory, { recursive: true });
	execFileSync("tar", ["-xJf", archive, "-C", directory], { stdio: "inherit" });
	return zig;
}

/** Zig's environment for a build: its caches stay in scratch, never in the operator's home. */
export const zigEnv = (cache) => ({ ...process.env, ZIG_GLOBAL_CACHE_DIR: cache, ZIG_LOCAL_CACHE_DIR: cache });
