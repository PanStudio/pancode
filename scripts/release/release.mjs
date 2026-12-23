#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * Releases HEAD from the maintainer's machine:
 *
 *   pnpm run release                tests the commit here while GitHub builds it, then publishes to npm, GitHub,
 *                                   main, the website and the hub index
 *   pnpm run release -- --prepare   stops before anything is public. npm scans the version meanwhile, hidden, so a
 *                                   later `pnpm run release` is live in minutes once the maintainer confirms it on npm
 *
 * Run it again after any failure: every step looks at what is already done, and a commit the gate passed on this
 * machine is not tested twice. It approves GitHub's `release` and `hub-signing` environments with the maintainer's
 * own login, the first only after the gate passed. A release dispatched any other way waits for the maintainer.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { releaseChannel } from "./build.mjs";
import { publishedWindows, readPantermLockVersion, windowTag } from "./panterm.mjs";
import { releaseVersionErrors } from "./release-version-policy.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const REPOSITORY = "panmorphic/pancode";
const started = Date.now();
const read = (command, ...args) => execFileSync(command, args, { cwd: root, encoding: "utf8" }).trim();
const api = (path, ...args) => JSON.parse(read("gh", "api", `repos/${REPOSITORY}/${path}`, ...args) || "null");
const pause = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
const say = (text) => {
	const seconds = Math.round((Date.now() - started) / 1000);
	console.log(`[${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}] ${text}`);
};

function run(command, args) {
	return new Promise((done, fail) => {
		const child = spawn(command, args, { cwd: root, stdio: "inherit" });
		process.once("exit", () => child.kill());
		child.once("error", fail);
		child.once("close", (code) => (code === 0 ? done() : fail(new Error(`${command} ${args.join(" ")} exited ${code}`))));
	});
}

/** What stops this commit from being a release, found before anything runs. */
function preflight() {
	const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const branch = read("git", "branch", "--show-current");
	const commit = read("git", "rev-parse", "HEAD");
	const problems = releaseVersionErrors({
		version,
		changelog: readFileSync(join(root, "CHANGELOG.md"), "utf8"),
		releaseContext: true,
	});
	if (!releaseChannel(version)) problems.push(`${version} is not a version that is published`);
	if (branch !== `v${version.split("-")[0].replaceAll(".", "")}`)
		problems.push(`${branch} is not the branch of ${version}`);
	if (read("git", "status", "--porcelain")) problems.push("the checkout has uncommitted changes");
	read("git", "fetch", "--quiet", "--tags", "origin");
	const tagged = read("git", "tag", "--list", `v${version}`) && read("git", "rev-parse", `v${version}^{commit}`);
	if (tagged && tagged !== commit) problems.push(`v${version} is already released from ${tagged}`);
	// A window that changed under the same version would ship the old one.
	const windowVersion = readPantermLockVersion();
	const last =
		read("git", "tag", "--list", windowTag(windowVersion)) ||
		read("gh", "release", "view", "--repo", REPOSITORY, "--json", "tagName", "--jq", ".tagName");
	const paths = ["apps/panterm", ":!apps/panterm/README.md"];
	const lockAt = (ref) => /^version = "([^"]+)"/mu.exec(read("git", "show", `${ref}:apps/panterm/upstream.lock`))?.[1];
	if (!tagged && lockAt(last) === windowVersion && read("git", "diff", "--name-only", last, commit, "--", ...paths))
		problems.push(`apps/panterm changed since ${last}; raise [panterm] version in apps/panterm/upstream.lock`);
	if (problems.length) throw new Error(`not releasable:\n  ${problems.join("\n  ")}`);
	return { name, version, branch, commit, windowVersion };
}

/** Builds a changed window here, where it takes a third of the time it takes on GitHub, and publishes its archives. */
async function publishChangedWindow({ windowVersion, commit }, found) {
	if (found["linux-x64"] && found["win-x64"]) return;
	say(`window ${windowVersion} is new: building it here`);
	const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "pancode-window-build");
	const targets = ["x86_64-unknown-linux-gnu", "x86_64-pc-windows-msvc"];
	const out = (target) => join(cache, target, "out");
	await Promise.all(
		targets.map((target) => {
			mkdirSync(join(cache, target), { recursive: true });
			const args = ["--target", target, "--work-dir", join(cache, target, "work"), "--out-dir", out(target)];
			// The maintainer accepts the Microsoft CRT and SDK licence for this repository's window builds.
			return run("apps/panterm/build.sh", target.includes("windows") ? [...args, "--accept-ms-crt-sdk-license"] : args);
		}),
	);
	const packed = join(cache, windowVersion);
	const inputs = targets.flatMap((target) => [
		"--target",
		target,
		"--input-dir",
		join(out(target), `panterm-${target}`),
	]);
	await run("python3", ["-S", "apps/panterm/scripts/pack-archive.py", ...inputs, "--out-dir", packed, "--write-sums"]);
	const files = [`panterm-${windowVersion}-linux-x64.tar.gz`, `panterm-${windowVersion}-win-x64.zip`, "SHA256SUMS"];
	const about = [
		"--title",
		`PanCode window ${windowVersion}`,
		"--notes",
		"Window archives for the next PanCode release.",
	];
	const create = [
		"release",
		"create",
		windowTag(windowVersion),
		"--repo",
		REPOSITORY,
		"--target",
		commit,
		"--prerelease",
	];
	await run("gh", [...create, "--latest=false", ...about, ...files.map((file) => join(packed, file))]);
	say(`window ${windowVersion} is published for the build`);
}

/** Every release run of the branch, newest first. */
const releaseRuns = (branch) =>
	api(`actions/workflows/ci.yml/runs?event=workflow_dispatch&branch=${branch}&per_page=30`).workflow_runs;
const jobsOf = (runId) => api(`actions/runs/${runId}/jobs?per_page=50`).jobs;

/** Ends the runs of earlier commits: one that waits for approval would hold this one back, one that reached npm stops it. */
function retireEarlierRuns({ version, branch, commit }) {
	for (const earlier of releaseRuns(branch).filter((entry) => entry.head_sha !== commit)) {
		if (JSON.parse(read("git", "show", `${earlier.head_sha}:package.json`)).version !== version) continue;
		if (jobsOf(earlier.id).some((job) => job.name === "npm" && job.conclusion === "success"))
			throw new Error(
				`npm already has ${version} from ${earlier.head_sha.slice(0, 12)}. Raise the version, or reject it on npmjs.com if it is only staged and then delete ${earlier.html_url}`,
			);
		if (earlier.status !== "completed") read("gh", "run", "cancel", String(earlier.id), "--repo", REPOSITORY);
	}
}

/** The release run of this commit: the one already there, or a new dispatch. A second build would have other bytes. */
async function releaseRun({ version, branch, commit }, npm, found) {
	const existing = () => releaseRuns(branch).find((entry) => entry.head_sha === commit);
	let current = existing();
	if (["failure", "cancelled"].includes(current?.conclusion)) {
		say(`restarting the failed jobs of ${current.html_url}`);
		read("gh", "run", "rerun", String(current.id), "--failed", "--repo", REPOSITORY);
		await pause(10);
	}
	if (!current) {
		await run("git", ["push", "origin", `${commit}:refs/heads/${branch}`]);
		const macReady = found["darwin-arm64"]?.version === readPantermLockVersion();
		const mac = !version.endsWith(".0") ? "none" : macReady ? "install" : "build";
		const inputs = ["-f", `npm=${npm}`, "-f", `mac=${mac}`];
		read("gh", "workflow", "run", "ci.yml", "--repo", REPOSITORY, "--ref", branch, ...inputs);
		while (!current) {
			await pause(3);
			current = existing();
		}
	}
	say(`GitHub builds ${version}: ${current.html_url}`);
	return current.id;
}

/** Waits for a job, approving `environment` when the run asks for it. Throws when the job fails. */
async function finished(runId, name, environment) {
	for (;;) {
		const job = jobsOf(runId).find((entry) => entry.name === name);
		if (job?.status === "completed") {
			if (job.conclusion === "success") return say(`${name}: done`);
			throw new Error(`${name} ended ${job.conclusion}: ${job.html_url}`);
		}
		// Only while this job itself waits: a later request for the same environment is the next job's, and after `npm`
		// that is `publish`, which `--prepare` must leave alone.
		const asked =
			job?.status === "waiting" &&
			api(`actions/runs/${runId}/pending_deployments`).find((e) => e.environment.name === environment);
		if (asked) {
			const body = [
				"-F",
				`environment_ids[]=${asked.environment.id}`,
				"-f",
				"state=approved",
				"-f",
				"comment=pnpm run release",
			];
			api(`actions/runs/${runId}/pending_deployments`, "-X", "POST", ...body);
			say(`${name}: approved`);
		}
		await pause(5);
	}
}

/**
 * Signs the hub index of the released commit, changed or not: its signature is valid for 30 days. A failed run is not
 * restarted: it would sign with its old sequence number, which clients refuse once they have seen a later one.
 */
async function hubIndex(commit) {
	const runs = api(`actions/workflows/hub-index.yml/runs?event=workflow_dispatch&head_sha=${commit}`).workflow_runs;
	const kept = runs.find((entry) => entry.status !== "completed" || entry.conclusion === "success");
	// `gh` prints the address of the run it started.
	const start = () => read("gh", "workflow", "run", "hub-index.yml", "--repo", REPOSITORY, "--ref", "main");
	await finished(kept?.id ?? start().split("/").pop(), "sign and publish hub index", "hub-signing");
}

async function main() {
	const { values } = parseArgs({
		args: process.argv.slice(2).filter((argument) => argument !== "--"),
		options: { prepare: { type: "boolean", default: false } },
	});
	const release = preflight();
	const { name, version, commit } = release;
	say(`${values.prepare ? "preparing" : "releasing"} ${version} at ${commit.slice(0, 12)}`);
	const found = publishedWindows(release.windowVersion);
	retireEarlierRuns(release);
	const runId = await releaseRun(release, values.prepare ? "stage" : "publish", found);

	const passed = join(read("git", "rev-parse", "--path-format=absolute", "--git-common-dir"), "pancode-gate-passed");
	const tested = existsSync(passed) && readFileSync(passed, "utf8").trim() === commit;
	if (tested) say("the gate already passed on this commit here");
	await Promise.all([
		tested
			? undefined
			: run(process.execPath, ["scripts/ci/ci.mjs", "--wait-for-window"]).then(() => say("the gate passed here")),
		publishChangedWindow(release, found),
		finished(runId, "build"),
	]);
	// npm refusing the package does not hold back GitHub and the installers.
	const refused = await finished(runId, "npm", "release").catch((error) => error);
	if (refused && values.prepare) throw refused;
	if (values.prepare) return say("prepared. `pnpm run release` publishes it");

	await finished(runId, "publish", "release");
	say(`LIVE on GitHub: https://github.com/${REPOSITORY}/releases/tag/v${version}`);
	await hubIndex(commit);
	if (refused) throw refused;
	const url = `https://registry.npmjs.org/${name}/${version}`;
	say(`waiting for npm to serve ${version}. If it was prepared ahead, confirm it on npmjs.com (Staged Packages)`);
	while (!(await fetch(url, { headers: { "cache-control": "no-cache" } }).catch(() => null))?.ok) await pause(10);
	say(`LIVE on npm: ${name}@${version}`);
	for (const job of jobsOf(runId).filter((entry) => entry.name.startsWith("install (")))
		say(`${job.name}: ${job.conclusion ?? job.status}`);
}

try {
	await main();
} catch (error) {
	say(`stopped: ${error instanceof Error ? error.message : String(error)}`);
	// The gate, a window build and the polling run beside each other: the first failure ends them all.
	process.exit(1);
}
