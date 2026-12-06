#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * ripgrep and fd for qualification, from pinned upstream release archives.
 *
 * CI used to `apt-get install ripgrep fd-find` in each test job. An Ubuntu mirror timeout failed
 * `ci (24)` before any test ran, and apt's versions (rg 14.1.0, fd 9.0.0 as `fdfind`) differed
 * from a developer's, while a machine without either tool skipped the search contracts silently.
 * Qualification now runs the same two binaries everywhere: each archive and each extracted binary
 * is checked against the SHA-256 recorded here, and the binaries are kept in a cache directory,
 * so only the first run after a pin change downloads anything.
 *
 * To move a pin: change the version, then record the SHA-256 of each archive (upstream publishes
 * them) and of the binary it contains.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const SEARCH_TOOL_PINS = {
	rg: {
		version: "16.0.0",
		url: (target) => `https://github.com/BurntSushi/ripgrep/releases/download/16.0.0/ripgrep-16.0.0-${target}.tar.gz`,
		member: (target) => `ripgrep-16.0.0-${target}/rg`,
		targets: {
			"linux-x64": {
				target: "x86_64-unknown-linux-musl",
				archive: "54268ab4643c00a290a29b0086066d64b3f56236dd805ec64629a86f9bd29fd0",
				binary: "a60f4ad2206cb0234c077d9789231fd8a0f9895ff2e2dbbb3d2c944dc14b2613",
			},
			"linux-arm64": {
				target: "aarch64-unknown-linux-gnu",
				archive: "0b0bddcfaf42be1f3c56bf929d70defd1a2d96f2577aecbd7029a3734ddb4740",
				binary: "f27e3e91d65cb9c31bbc607444a9d315ad5657ac4f2794991832d5d1f9e8b2f7",
			},
		},
	},
	fd: {
		version: "10.5.2",
		url: (target) => `https://github.com/sharkdp/fd/releases/download/v10.5.2/fd-v10.5.2-${target}.tar.gz`,
		member: (target) => `fd-v10.5.2-${target}/fd`,
		targets: {
			"linux-x64": {
				target: "x86_64-unknown-linux-musl",
				archive: "7e2d07fa2b8807642aaec67b7e2972a9fbe4db26fcb340a7372392db42b26694",
				binary: "bd664fa3c5c4919234adf2b489c4b7ec47282e8e926c012e3f67112cf9f8c182",
			},
			"linux-arm64": {
				target: "aarch64-unknown-linux-musl",
				archive: "63ea52cb31586e6d98efa2f06d73d542f16c7d0c4af0f07b579aaf9714cf907a",
				binary: "3f27a82f32ccbaef516abca257bc026ea5011ff4f25e2c20a31318be5e0f0dd7",
			},
		},
	},
};

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function download(url) {
	let last;
	for (let attempt = 1; attempt <= 3; attempt++) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
			if (!response.ok) throw new Error(`HTTP ${response.status}`);
			return Buffer.from(await response.arrayBuffer());
		} catch (error) {
			last = error;
			if (attempt < 3) await new Promise((done) => setTimeout(done, attempt * 2000));
		}
	}
	throw new Error(`could not download ${url}: ${last instanceof Error ? last.message : String(last)}`);
}

async function install(name, pin, spec, bin) {
	const path = join(bin, name);
	if (existsSync(path) && sha256(readFileSync(path)) === spec.binary) {
		// A copy restored from a CI artifact has the right bytes and no executable bit.
		chmodSync(path, 0o755);
		return path;
	}
	const archive = await download(pin.url(spec.target));
	if (sha256(archive) !== spec.archive)
		throw new Error(`${name} ${pin.version} archive does not match its pinned SHA-256; nothing was installed.`);
	// Extracted beside the destination and renamed into place, so two qualification legs
	// that install at once each see either no binary or a whole one.
	const scratch = mkdtempSync(join(bin, `.${name}-`));
	try {
		writeFileSync(join(scratch, "archive.tar.gz"), archive);
		const member = pin.member(spec.target);
		execFileSync("tar", ["-xzf", join(scratch, "archive.tar.gz"), "-C", scratch, member]);
		const extracted = join(scratch, member);
		if (sha256(readFileSync(extracted)) !== spec.binary)
			throw new Error(`${name} ${pin.version} binary does not match its pinned SHA-256; nothing was installed.`);
		chmodSync(extracted, 0o755);
		renameSync(extracted, path);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
	return path;
}

function onPath(name, env) {
	const probe = spawnSync(name, ["--version"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
	return probe.error === undefined && probe.status === 0 ? probe.stdout.split("\n")[0].trim() : null;
}

/**
 * Makes rg and fd available and returns `{ bin, source, versions }`. On a pinned platform `bin` is a
 * directory holding exactly the pinned binaries, to put first on PATH. Elsewhere there is no pin, so
 * both tools must already be on PATH (`bin` is null) and their versions are reported as found.
 */
export async function ensureSearchTools(
	cache,
	{ platform = `${process.platform}-${process.arch}`, env = process.env } = {},
) {
	const pinned = Object.values(SEARCH_TOOL_PINS).every((pin) => pin.targets[platform]);
	if (!pinned) {
		const versions = { rg: onPath("rg", env), fd: onPath("fd", env) ?? onPath("fdfind", env) };
		const missing = Object.keys(versions).filter((name) => !versions[name]);
		if (missing.length)
			throw new Error(
				`Qualification needs ${missing.join(" and ")} on PATH: ${platform} has no pinned build, and without them the search contracts skip.`,
			);
		return { bin: null, source: "PATH", versions };
	}
	const bin = join(cache, platform);
	mkdirSync(bin, { recursive: true });
	const versions = {};
	for (const [name, pin] of Object.entries(SEARCH_TOOL_PINS)) {
		await install(name, pin, pin.targets[platform], bin);
		versions[name] = pin.version;
	}
	return { bin, source: "pinned", versions };
}

/** `env` with the pinned tools first on PATH. */
export function withSearchTools(env, tools) {
	return tools.bin ? { ...env, PATH: `${tools.bin}${delimiter}${env.PATH ?? ""}` } : env;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const cache = process.argv[2];
		if (!cache) throw new Error("Usage: ci-tools.mjs <cache directory>");
		const tools = await ensureSearchTools(cache);
		console.log(
			`ci-tools: rg ${tools.versions.rg}, fd ${tools.versions.fd} (${tools.source}${tools.bin ? `, ${tools.bin}` : ""})`,
		);
	} catch (error) {
		console.error(`ci-tools: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
