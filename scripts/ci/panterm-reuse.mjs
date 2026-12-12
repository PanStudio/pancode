#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * CI change classification and SHA-256-pinned PanTerm archive reuse:
 *
 *   node scripts/ci/panterm-reuse.mjs classify [--base <sha>]
 *       Emits `scope` (full | site-only | docs-only), `panterm_reuse` (true | false),
 *       and `panterm_tree` to stdout and GITHUB_OUTPUT.
 *
 *   node scripts/ci/panterm-reuse.mjs fetch <macos|linux-win> --out <dir>
 *       Downloads the pinned version-branch PanTerm archives (pinned run or pinned
 *       GitHub Release), verifies every file's SHA-256 against scripts/ci/panterm-pins.json
 *       (and its .sha256 sidecar), and fails closed on any mismatch or missing archive.
 *
 *   node scripts/ci/panterm-reuse.mjs check-glyphs [--cache-dir <dir>]
 *       Fetches the fonts pinned in apps/panterm/upstream.lock (verified by SHA-256)
 *       and runs apps/panterm/scripts/check-glyphs.py against src/ so reused PanTerm
 *       archives cannot ship a missing glyph added to src/.
 *
 *   node scripts/ci/panterm-reuse.mjs --check
 *       Validates panterm-pins.json against apps/panterm/upstream.lock.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readPantermLockVersion } from "../release/panterm.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const PINS_PATH = fileURLToPath(new URL("./panterm-pins.json", import.meta.url));
const LOCK_PATH = join(root, "apps/panterm/upstream.lock");
const SHA256_RE = /^[0-9a-f]{64}$/u;
const ZERO_SHA = /^0+$/u;

const git = (args) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const sha256File = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

function output(name, value) {
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
	console.log(`${name}=${value}`);
}

export function readPantermPins(path = PINS_PATH) {
	const pins = JSON.parse(readFileSync(path, "utf8"));
	if (pins.schema !== 1) throw new Error(`unsupported panterm-pins schema: ${pins.schema}`);
	if (typeof pins.pantermVersion !== "string" || !pins.pantermVersion) throw new Error("missing pantermVersion");
	if (typeof pins.treeSha !== "string" || !/^[0-9a-f]{40}$/u.test(pins.treeSha))
		throw new Error(`invalid treeSha: ${pins.treeSha}`);
	if (!Number.isSafeInteger(pins.sourceRunId) || pins.sourceRunId <= 0)
		throw new Error(`invalid sourceRunId: ${pins.sourceRunId}`);
	const required = ["darwin-arm64", "darwin-x64", "linux-x64", "win-x64"];
	for (const target of required) {
		const entry = pins.archives?.[target];
		if (!entry || typeof entry.file !== "string" || !SHA256_RE.test(entry.sha256 ?? ""))
			throw new Error(`invalid pin entry for ${target}`);
	}
	return pins;
}

/** Pure change classifier: only unambiguous site-only or docs-only diffs shorten CI; anything else is full. */
export function classifyChangedPaths(paths) {
	if (!Array.isArray(paths) || paths.length === 0) return "full";
	const clean = paths.map((p) => p.trim()).filter(Boolean);
	if (clean.length === 0) return "full";
	if (clean.every((p) => p.startsWith("site/"))) return "site-only";
	const isDoc = (p) => p.startsWith("docs/") || (/^[^/]+\.md$/u.test(p) && p !== "PANCODE.md" && p !== "PANCODE-DEV.md");
	if (clean.every(isDoc)) return "docs-only";
	return "full";
}

function changedPathsSince(base) {
	// No usable base (brand-new branch or force push): fall back to full CI rather than classifying HEAD~1 alone.
	if (!base || ZERO_SHA.test(base)) return [];
	try {
		return git(["diff", "--name-only", `${base}...HEAD`])
			.split("\n")
			.filter(Boolean);
	} catch {
		try {
			return git(["diff", "--name-only", base, "HEAD"]).split("\n").filter(Boolean);
		} catch {
			return [];
		}
	}
}

function currentPantermTreeSha() {
	return git(["rev-parse", "HEAD:apps/panterm"]);
}

function classify(base) {
	const pins = readPantermPins();
	const lockVersion = readPantermLockVersion();
	const treeSha = currentPantermTreeSha();
	const pantermReuse = treeSha === pins.treeSha && lockVersion === pins.pantermVersion;
	const changed = changedPathsSince(base);
	const scope = classifyChangedPaths(changed);
	output("scope", scope);
	output("panterm_reuse", pantermReuse ? "true" : "false");
	output("panterm_tree", treeSha);
	output("panterm_source_run", String(pins.sourceRunId));
	console.error(
		`classify: scope=${scope} (${changed.length} changed files), panterm_reuse=${pantermReuse} (tree=${treeSha.slice(0, 12)}, pin=${pins.treeSha.slice(0, 12)}, version=${lockVersion})`,
	);
}

function ghJson(apiPath) {
	return JSON.parse(execFileSync("gh", ["api", apiPath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
}

function hasUnexpiredPinnedArtifact(repo, artifactName, pins) {
	// Check only the pinned version-branch run; once it expires, go straight to the pinned GitHub Release
	// whose assets carry the exact SHA-256 digests in panterm-pins.json.
	try {
		const arts = ghJson(`repos/${repo}/actions/runs/${pins.sourceRunId}/artifacts?name=${artifactName}&per_page=20`);
		return (arts.artifacts ?? []).some((a) => a.name === artifactName && !a.expired);
	} catch {
		return false;
	}
}

function fetchGroup(group, outDir) {
	if (group !== "macos" && group !== "linux-win")
		throw new Error(`unknown PanTerm archive group "${group}": expected macos or linux-win`);
	const pins = readPantermPins();
	const lockVersion = readPantermLockVersion();
	const treeSha = currentPantermTreeSha();
	if (treeSha !== pins.treeSha || lockVersion !== pins.pantermVersion) {
		throw new Error(
			`refusing to reuse PanTerm archives: apps/panterm changed (HEAD=${treeSha}, pin=${pins.treeSha}, lock=${lockVersion}, pinVersion=${pins.pantermVersion})`,
		);
	}
	const repo = process.env.GITHUB_REPOSITORY;
	if (!repo) throw new Error("GITHUB_REPOSITORY is not set");
	const entries = Object.entries(pins.archives).filter(([, spec]) => spec.group === group);
	const artifactName = entries[0][1].artifact;
	const dest = resolve(outDir);
	rmSync(dest, { recursive: true, force: true });
	mkdirSync(dest, { recursive: true });

	if (hasUnexpiredPinnedArtifact(repo, artifactName, pins)) {
		console.log(`Downloading ${artifactName} from pinned run ${pins.sourceRunId} (tree ${pins.treeSha.slice(0, 12)})`);
		execFileSync(
			"gh",
			["run", "download", String(pins.sourceRunId), "--repo", repo, "--name", artifactName, "--dir", dest],
			{ stdio: "inherit" },
		);
	} else if (pins.sourceReleaseTag) {
		console.log(`Pinned Actions artifact unavailable; downloading ${group} assets from release ${pins.sourceReleaseTag}`);
		for (const [, spec] of entries) {
			execFileSync(
				"gh",
				["release", "download", pins.sourceReleaseTag, "--repo", repo, "--pattern", spec.file, "--dir", dest],
				{ stdio: "inherit" },
			);
		}
	} else {
		throw new Error(`no unexpired pinned artifact or release tag found for ${artifactName}`);
	}

	// Verify every expected archive byte-for-byte against its pinned SHA-256 and write exact .sha256 sidecars.
	for (const [target, spec] of entries) {
		const archivePath = join(dest, spec.file);
		if (!existsSync(archivePath)) throw new Error(`missing ${target} archive: ${archivePath}`);
		const actual = sha256File(archivePath);
		if (actual !== spec.sha256) {
			throw new Error(`SHA-256 mismatch for ${spec.file}: got ${actual}, expected pinned ${spec.sha256}`);
		}
		const sidecar = `${archivePath}.sha256`;
		if (existsSync(sidecar)) {
			const listed = readFileSync(sidecar, "utf8").trim().split(/\s+/u)[0]?.toLowerCase();
			if (listed !== spec.sha256) {
				throw new Error(`sidecar ${sidecar} lists ${listed}, expected pinned ${spec.sha256}`);
			}
		} else {
			writeFileSync(sidecar, `${spec.sha256}  ${spec.file}\n`);
		}
		console.log(`verified ${spec.file} sha256=${actual}`);
	}
}

function readPinnedFonts() {
	const raw = execFileSync(
		"python3",
		[
			"-S",
			"-c",
			"import json, sys, tomllib\nwith open(sys.argv[1], 'rb') as f:\n    print(json.dumps(tomllib.load(f)['fonts']))",
			LOCK_PATH,
		],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return JSON.parse(raw);
}

function ensurePinnedDownload(url, expectedSha256, destPath) {
	if (existsSync(destPath) && sha256File(destPath) === expectedSha256) return;
	const tmp = `${destPath}.tmp.${process.pid}`;
	rmSync(tmp, { force: true });
	execFileSync("curl", ["-fsSL", "--retry", "3", "-o", tmp, url], { stdio: "inherit" });
	const actual = sha256File(tmp);
	if (actual !== expectedSha256) {
		rmSync(tmp, { force: true });
		throw new Error(`SHA-256 mismatch for ${url}: got ${actual}, expected ${expectedSha256}`);
	}
	writeFileSync(destPath, readFileSync(tmp));
	rmSync(tmp, { force: true });
}

function extractVerifiedMember(tarFlag, archivePath, member, expectedSha256, outPath) {
	const bytes = execFileSync("tar", [tarFlag, archivePath, "-O", member], {
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "inherit"],
	});
	const actual = createHash("sha256").update(bytes).digest("hex");
	if (actual !== expectedSha256) {
		throw new Error(`SHA-256 mismatch for ${member}: got ${actual}, expected ${expectedSha256}`);
	}
	writeFileSync(outPath, bytes);
}

/** Verify src/ glyphs against the exact fonts pinned in apps/panterm/upstream.lock during archive reuse. */
function checkGlyphs(cacheDirArg) {
	const fonts = readPinnedFonts();
	const jb = fonts.jetbrains_mono;
	const dv = fonts.dejavu;
	const cacheDir = cacheDirArg ? resolve(cacheDirArg) : mkdtempSync(join(tmpdir(), "panterm-fonts-"));
	const ownCache = !cacheDirArg;
	const stageDir = mkdtempSync(join(tmpdir(), "panterm-glyph-stage-"));
	try {
		mkdirSync(cacheDir, { recursive: true });
		const jbArchive = join(cacheDir, `JetBrainsMono-${jb.version}.tar.xz`);
		const dvArchive = join(cacheDir, `dejavu-fonts-ttf-${dv.version}.tar.bz2`);
		ensurePinnedDownload(jb.url, jb.sha256, jbArchive);
		ensurePinnedDownload(dv.url, dv.sha256, dvArchive);

		const jbFont = join(stageDir, "JetBrainsMonoNerdFontMono-Regular.ttf");
		const dvMono = join(stageDir, "DejaVuSansMono.ttf");
		const dvSans = join(stageDir, "DejaVuSans.ttf");
		extractVerifiedMember("-xJf", jbArchive, jb.regular_member, jb.regular_sha256, jbFont);
		extractVerifiedMember("-xjf", dvArchive, dv.mono_member, dv.mono_sha256, dvMono);
		extractVerifiedMember("-xjf", dvArchive, dv.sans_member, dv.sans_sha256, dvSans);

		execFileSync(
			"python3",
			[
				"-S",
				join(root, "apps/panterm/scripts/check-glyphs.py"),
				"--repo",
				root,
				"--font",
				jbFont,
				"--font",
				dvMono,
				"--font",
				dvSans,
			],
			{ stdio: "inherit" },
		);
	} finally {
		rmSync(stageDir, { recursive: true, force: true });
		if (ownCache) rmSync(cacheDir, { recursive: true, force: true });
	}
}

function checkPins() {
	const pins = readPantermPins();
	const lockVersion = readPantermLockVersion();
	if (pins.pantermVersion !== lockVersion) {
		throw new Error(
			`scripts/ci/panterm-pins.json pantermVersion (${pins.pantermVersion}) does not match apps/panterm/upstream.lock (${lockVersion})`,
		);
	}
	console.log(`panterm-pins: ok (version ${pins.pantermVersion}, tree ${pins.treeSha.slice(0, 12)})`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const { values, positionals } = parseArgs({
			args: process.argv.slice(2),
			allowPositionals: true,
			options: {
				base: { type: "string" },
				out: { type: "string" },
				"cache-dir": { type: "string" },
				check: { type: "boolean", default: false },
			},
		});
		const [cmd, arg] = positionals;
		if (values.check || cmd === "check") checkPins();
		else if (cmd === "classify") classify(values.base);
		else if (cmd === "fetch" && arg && values.out) fetchGroup(arg, values.out);
		else if (cmd === "check-glyphs") checkGlyphs(values["cache-dir"]);
		else
			throw new Error(
				"usage: panterm-reuse.mjs classify [--base <sha>] | fetch <macos|linux-win> --out <dir> | check-glyphs [--cache-dir <dir>] | --check",
			);
	} catch (error) {
		console.error(`panterm-reuse: ${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	}
}
