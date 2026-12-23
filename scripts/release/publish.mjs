#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * Publishes what scripts/release/build.mjs wrote. The two release jobs of .github/workflows/ci.yml run it:
 *
 *   publish.mjs <dir> --npm publish|stage   the tarball to npm under `latest`. "stage" leaves it hidden until the
 *                                           maintainer confirms it on npmjs.com
 *   publish.mjs <dir>                       1. GitHub: the tag and a Latest release holding every asset
 *                                           2. main: fast-forwarded to the released commit
 *                                           3. gh-pages: the website and the channel file (`channel/latest`)
 *
 * npm goes first because it scans a version for 12 to 25 minutes before it serves it. The channel file moves after
 * the release holds its bundles, so no installer or update check is told about a version it cannot download.
 * Every step first reads what is already published: a rerun after a failure completes the open steps, and bytes
 * that differ from what an earlier run published stop it.
 *
 * `--remote <local repository>` rehearses the second form without its GitHub release, which only GitHub can hold;
 * `--npm publish --dry-run` rehearses the first.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sha256File } from "../build/pinned-zig.mjs";
import { releaseVersionErrors } from "./release-version-policy.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const REPOSITORY = "panmorphic/pancode";
const REGISTRY = "https://registry.npmjs.org/";
/** The pancode-agent App's bot; matches `PANCODE_COMMIT_IDENTITY` in src/core/commit-attribution.ts. */
const COMMITTER = { name: "PanCode", email: "361236557+pancode-agent[bot]@users.noreply.github.com" };

function capture(command, args, options = {}) {
	return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

/** The command's output, or null when it fails with `absent` in its error text. Any other failure throws. */
function captureUnless(absent, command, args, options) {
	try {
		return capture(command, args, options);
	} catch (error) {
		if (absent.test(`${error.stderr ?? ""}${error.stdout ?? ""}`)) return null;
		throw new Error(`${command} ${args.join(" ")} failed: ${(error.stderr || error.message).trim()}`);
	}
}

/** The release in `directory`, refused unless it is publishable; `commit` is the commit the caller's run checked out. */
export function readRelease(directory, commit, changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8")) {
	const release = JSON.parse(readFileSync(join(directory, "release.json"), "utf8"));
	const problems = [];
	if (release.channel === null)
		problems.push(`${release.version} is a development version; only x.y.z and x.y.z-rc.N are published`);
	else if (release.channel !== "latest")
		problems.push(`unexpected release channel ${JSON.stringify(release.channel)}; every publishable release uses latest`);
	if (release.dirty) problems.push("the release was built from a checkout with uncommitted changes");
	if (commit && commit !== release.commit)
		problems.push(`the release was built from ${release.commit}, not this run's commit ${commit}`);
	problems.push(
		...releaseVersionErrors({
			version: release.version,
			changelog,
			releaseContext: true,
		}),
	);
	const sums = new Map(
		readFileSync(join(directory, "assets", "SHA256SUMS"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => line.split(/\s+/u).reverse()),
	);
	for (const name of release.assets.filter((asset) => asset !== "SHA256SUMS"))
		if (sums.get(name) !== sha256File(join(directory, "assets", name)))
			problems.push(`${name} does not match SHA256SUMS`);
	if (release.panterm?.assets) {
		for (const [target, entry] of Object.entries(release.panterm.assets)) {
			if (!release.assets.includes(entry.file))
				problems.push(`PanTerm ${target} asset ${entry.file} is missing from release.assets`);
			else if (sums.get(entry.file) !== entry.sha256)
				problems.push(`PanTerm ${target} asset ${entry.file} does not match release.panterm sha256`);
		}
	}
	const integrity = `sha512-${createHash("sha512")
		.update(readFileSync(join(directory, "assets", release.tarball)))
		.digest("base64")}`;
	if (integrity !== release.integrity)
		problems.push(`${release.tarball} does not match the integrity release.json records`);
	if (problems.length) throw new Error(`Not publishable:\n  ${problems.join("\n  ")}`);
	return { ...release, sums };
}

/** Whether npm serves this release. Other bytes under its version stop the release. */
function servedByNpm(release) {
	const spec = `${release.name}@${release.version}`;
	const served = captureUnless(/E404|404 Not Found/u, "npm", ["view", spec, "dist.integrity", "--registry", REGISTRY]);
	if (served && served !== release.integrity)
		throw new Error(`npm serves ${spec} with integrity ${served}, not the ${release.integrity} built here`);
	return Boolean(served);
}

function publishNpm(release, directory, mode, dryRun) {
	const spec = `${release.name}@${release.version}`;
	if (servedByNpm(release)) return console.log(`npm: ${spec} is already published with these bytes`);
	const args = [
		join(directory, "assets", release.tarball),
		"--tag",
		"latest",
		"--access",
		"public",
		"--registry",
		REGISTRY,
	];
	// A rerun while npm still scans finds the version accepted and not yet listed.
	const accepted = captureUnless(/EPUBLISHCONFLICT|cannot publish over|previously (?:published|staged)/iu, "npm", [
		...(mode === "stage" ? ["stage"] : []),
		"publish",
		...args,
		...(dryRun ? ["--dry-run"] : []),
	]);
	const done =
		mode === "stage" ? "staged, waiting for the maintainer on npmjs.com" : "accepted, served once npm has scanned it";
	console.log(`npm: ${spec} ${accepted === null ? "was handed over by an earlier run" : done}`);
}

function publishGitHubRelease(release, directory) {
	const tag = `v${release.version}`;
	const gh = (...args) => capture("gh", args, { cwd: root });
	const existing = JSON.parse(gh("api", `repos/${REPOSITORY}/releases`, "--paginate", "--slurp"))
		.flat()
		.find((entry) => entry.tag_name === tag);
	if (existing && !existing.draft) {
		const published = new Map(existing.assets.map((asset) => [asset.name, asset.digest]));
		for (const name of release.assets) {
			const digest = name === "SHA256SUMS" ? sha256File(join(directory, "assets", name)) : release.sums.get(name);
			const expected = `sha256:${digest}`;
			if (published.get(name) !== expected)
				throw new Error(
					`GitHub release ${tag} holds ${name} as ${published.get(name) ?? "nothing"}, not the ${expected} built here`,
				);
		}
		return console.log(`GitHub: release ${tag} is already published with these assets`);
	}
	if (!existing)
		gh(
			"release",
			"create",
			tag,
			"--repo",
			REPOSITORY,
			"--draft",
			"--target",
			release.commit,
			"--title",
			`PanCode ${release.version}`,
			"--notes-file",
			join(directory, "release-notes.md"),
			"--latest",
		);
	gh(
		"release",
		"upload",
		tag,
		"--repo",
		REPOSITORY,
		"--clobber",
		...release.assets.map((name) => join(directory, "assets", name)),
	);
	// Publishing the draft creates the tag at the target commit and, with release immutability on, seals the assets.
	// A draft an earlier run left names that run's commit and notes.
	const own = ["--target", release.commit, "--notes-file", join(directory, "release-notes.md")];
	gh("release", "edit", tag, "--repo", REPOSITORY, ...own, "--draft=false", "--latest");
	const tagged = JSON.parse(gh("api", `repos/${REPOSITORY}/git/ref/tags/${tag}`)).object.sha;
	if (tagged !== release.commit)
		throw new Error(`tag ${tag} is at ${tagged}, not the released commit ${release.commit}`);
	console.log(`GitHub: published release ${tag} with ${release.assets.length} assets`);
}

function promoteMain(release, remote) {
	const main = capture("git", ["ls-remote", remote, "refs/heads/main"], { cwd: root }).split(/\s/u)[0];
	if (main === release.commit) return console.log("main: already at the released commit");
	// A plain push: git refuses anything but a fast-forward.
	execFileSync("git", ["push", remote, `${release.commit}:refs/heads/main`], { cwd: root, stdio: "inherit" });
	console.log(`main: fast-forwarded to ${release.commit.slice(0, 12)}`);
}

/**
 * gh-pages holds the website, `channel/latest` (one line naming a version) and `hub-index/`
 * (the signed hub index hub-index.yml publishes). Every release replaces the site, keeps `hub-index/`
 * and moves `channel/latest`.
 */
function deployPages(release, directory, remote) {
	const scratch = mkdtempSync(join(tmpdir(), "pancode-pages-"));
	const git = (...args) => capture("git", ["-C", scratch, ...args]);
	try {
		git("init", "--quiet", "--initial-branch=gh-pages");
		if (capture("git", ["ls-remote", remote, "refs/heads/gh-pages"], { cwd: root })) {
			git("fetch", "--quiet", "--depth=1", remote, "gh-pages");
			git("reset", "--quiet", "--hard", "FETCH_HEAD");
		}
		for (const name of readdirSync(scratch))
			if (name !== ".git" && name !== "hub-index") rmSync(join(scratch, name), { recursive: true, force: true });
		cpSync(join(directory, "site"), scratch, { recursive: true });
		mkdirSync(join(scratch, "channel"), { recursive: true });
		writeFileSync(join(scratch, "channel", "latest"), `${release.version}\n`);
		git("add", "--all");
		if (!git("status", "--porcelain")) return console.log("gh-pages: already serves this release");
		git(
			"-c",
			`user.name=${COMMITTER.name}`,
			"-c",
			`user.email=${COMMITTER.email}`,
			"commit",
			"--quiet",
			"-m",
			`deploy: PanCode ${release.version} from ${release.commit.slice(0, 12)}`,
		);
		execFileSync("git", ["-C", scratch, "push", "--quiet", remote, "HEAD:refs/heads/gh-pages"], { stdio: "inherit" });
		console.log(`gh-pages: deployed the website and moved channel latest to ${release.version}`);
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const { values, positionals } = parseArgs({
		options: { npm: { type: "string" }, "dry-run": { type: "boolean", default: false }, remote: { type: "string" } },
		allowPositionals: true,
	});
	try {
		if (!positionals[0] || !["publish", "stage", undefined].includes(values.npm) || (values["dry-run"] && !values.npm))
			throw new Error("usage: publish.mjs <release dir> [--npm publish|stage [--dry-run] | --remote <local repository>]");
		if (values.remote && !existsSync(values.remote))
			throw new Error(`--remote ${values.remote} is not a local repository`);
		const directory = resolve(positionals[0]);
		const release = readRelease(directory, process.env.GITHUB_SHA);
		if (values.npm) publishNpm(release, directory, values.npm, values["dry-run"]);
		else {
			servedByNpm(release);
			if (values.remote) console.log(`GitHub: skipped in a rehearsal (${release.assets.length} assets)`);
			else publishGitHubRelease(release, directory);
			const remote = values.remote ? resolve(values.remote) : `https://github.com/${REPOSITORY}.git`;
			promoteMain(release, remote);
			deployPages(release, directory, remote);
			console.log(`Published PanCode ${release.version}.`);
		}
	} catch (error) {
		console.error(`publish: ${error.message}`);
		process.exitCode = 1;
	}
}
