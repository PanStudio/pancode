#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * The gate, with one definition for a developer's machine and for CI (.github/workflows/ci.yml):
 *
 *   pnpm run ci    check, build, test and install this checkout on this machine's Node
 *
 * CI spreads the same steps over machines that run side by side: `--part checks`, `--part package`, which builds the
 * whole release and tests, installs and upgrades it, and `--part 1/4` to `4/4`, which each build `dist/` and run every
 * fourth of the other test files.
 *
 * It builds what scripts/release/build.mjs builds for a release, and the tests run against the dist/ inside that
 * npm tarball. release.mjs adds --wait-for-window, because it builds a changed window at the same time.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildRelease } from "../release/build.mjs";
import { hostTarget } from "../release/bundle.mjs";
import { publishedWindows } from "../release/panterm.mjs";
import { checkWindowGlyphs } from "./check-window-glyphs.mjs";
import { runTests } from "./ci-tests.mjs";
import { ensureSearchTools, withSearchTools } from "./ci-tools.mjs";
import { pinGateEnv } from "./gate-env.mjs";
import { pnpmArgv } from "./pnpm.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
// lint holds the hub pins (check-hygiene runs `pin-hub.ts --check`).
// typecheck:compare runs authoritative tsc beside tsrs --fast in parallel.
const CHECKS = ["typecheck:compare", "lint", "check:gui"];

/** Always a process of its own: the test runner's event loop starts the next test file, so nothing here may block it. */
function run(label, command, args, cwd = root) {
	return new Promise((done, fail) => {
		const child = spawn(command, args, { cwd, stdio: "inherit" });
		child.once("error", fail);
		child.once("close", (code) => (code === 0 ? done() : fail(new Error(`${label} failed (exit ${code})`))));
	});
}

const pnpmScript = (script) => run(script, ...pnpmArgv(["run", script]));

/** tsx keeps one compiled copy per tsconfig, and it takes the tsconfig of the directory a process starts in. */
const warmTsx = (directory) =>
	run("warm-tsx", process.execPath, ["--import", "tsx", join(root, "scripts/ci/warm-tsx.mjs")], join(root, directory));

/** The checks read src/, tests/, apps/ and hub/ and never dist/, so they run beside each other and beside a build. */
async function check() {
	await settled([...CHECKS.map(pnpmScript), checkWindowGlyphs()]);
}

const warm = () => settled([warmTsx(""), warmTsx("apps/pancode-gui")]);

async function settled(steps) {
	const failed = (await Promise.allSettled(steps)).filter((outcome) => outcome.status === "rejected");
	if (failed.length) throw new Error(failed.map((outcome) => outcome.reason.message).join("\n"));
}

/** The same rg and fd on every machine: a missing one skips the search contracts without failing. */
async function useSearchTools() {
	const tools = await ensureSearchTools(join(tmpdir(), "pancode-search-tools"));
	process.env.PATH = withSearchTools(process.env, tools).PATH;
	return tools;
}

/** Skips are how an environment difference hides: compare this line between a local run and its CI jobs. */
function report({ counts, skipped }, tools) {
	console.log(
		`Tests: ${JSON.stringify(counts)}, skipped ${JSON.stringify(skipped)}, Node ${process.version}, rg ${tools.versions.rg}, fd ${tools.versions.fd} (${tools.source}), TZ ${process.env.TZ}`,
	);
}

/** One machine's share of the tests that need only `dist/`, by a file's place in the fixed list. */
async function shard(number, shards) {
	// Only the package part downloads the window; no test runs with a token.
	delete process.env.GH_TOKEN;
	await settled([pnpmScript("build:release"), warm()]);
	const tools = await useSearchTools();
	report(await runTests(["core", "gui"], (index) => index % shards === number - 1), tools);
}

async function test(directory, { tiers, withSmoke }) {
	const release = JSON.parse(readFileSync(join(directory, "release.json"), "utf8"));
	const tarball = join(directory, "assets", release.tarball);
	rmSync(join(root, "dist"), { recursive: true, force: true });
	execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", root, "package/dist"]);
	writeFileSync(join(root, "dist", "metafile-esm.json"), readFileSync(join(directory, "metafile-esm.json")));
	process.env.PANCODE_RELEASE_TARBALL = tarball;
	const tools = await useSearchTools();
	const compileCache = process.env.NODE_COMPILE_CACHE
		? null
		: mkdtempSync(join(tmpdir(), "pancode-node-compile-cache-"));
	if (compileCache) process.env.NODE_COMPILE_CACHE = compileCache;
	const failures = [];
	const runTiers = () =>
		runTests(tiers).catch((error) => {
			failures.push(error.message);
		});
	const runScript = (label, ...args) =>
		run(label, process.execPath, args).catch((error) => {
			failures.push(error.message);
		});
	const runInstall = async () => {
		const scratch = mkdtempSync(join(tmpdir(), "pancode-ci-install-"));
		const args = ["--tarball", tarball, "--prefix", join(scratch, "prefix")];
		await runScript("check-packed-install", "scripts/ci/check-packed-install.mjs", ...args);
		rmSync(scratch, { recursive: true, force: true });
	};
	const runSmoke = async () => {
		if (withSmoke) await runScript("release smoke", "scripts/release/smoke.mjs", join(directory, "assets"));
	};
	let results;
	try {
		[results] = await Promise.all([runTiers(), runInstall(), runSmoke()]);
	} finally {
		if (compileCache) {
			delete process.env.NODE_COMPILE_CACHE;
			rmSync(compileCache, { recursive: true, force: true });
		}
	}
	if (failures.length > 0) throw new Error(failures.join("; "));
	report(results, tools);
}

/** Records the commit, so release.mjs does not test it again. */
function recordPass(commit) {
	const gitDir = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
		cwd: root,
		encoding: "utf8",
	});
	writeFileSync(join(gitDir.trim(), "pancode-gate-passed"), `${commit}\n`);
}

/** Whether a release already holds this commit's window for Linux and Windows. The installers refuse a release without it. */
function windowPublished() {
	try {
		const found = publishedWindows();
		return Boolean(found["linux-x64"] && found["win-x64"]);
	} catch (error) {
		console.log(`Published windows are unknown: ${error.message.split("\n")[0]}`);
		return false;
	}
}

/** Builds the release and tests it: everything, or with `packageOnly` just what needs the packed files. */
async function all({ waitForWindow, packageOnly }) {
	const started = Date.now();
	const out = mkdtempSync(join(tmpdir(), "pancode-ci-"));
	try {
		// The checks overlap the build; either failing fails the gate once both have ended.
		const checking = settled(packageOnly ? [] : [check(), warm()]).then(
			() => null,
			(error) => error,
		);
		const installable = waitForWindow || windowPublished();
		if (!installable) console.log("The install smoke is skipped: this commit's window is in no release yet.");
		const release = await buildRelease({ out, targets: [hostTarget()], site: true, fetchWindows: installable });
		// Only the window download needs it; the tests run without a token.
		delete process.env.GH_TOKEN;
		const checkFailure = await checking;
		if (checkFailure) throw checkFailure;
		await test(out, { tiers: packageOnly ? ["package"] : ["core", "gui", "package"], withSmoke: installable });
		if (installable && !release.dirty && !packageOnly) recordPass(release.commit);
		console.log(
			`PASSED ${release.commit.slice(0, 12)}${release.dirty ? " with uncommitted changes" : ""} on Node ${process.version} (${hostTarget()}) in ${Math.round((Date.now() - started) / 1000)} s`,
		);
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
}

// Checks, tests and the install smoke all run under one zone and locale, here and in CI.
pinGateEnv();
try {
	const { values } = parseArgs({
		options: { "wait-for-window": { type: "boolean", default: false }, part: { type: "string" } },
	});
	const [, number, shards] = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(values.part ?? "")?.map(Number) ?? [];
	if (values.part === "checks") await check();
	else if (number <= shards) await shard(number, shards);
	else if (values.part === undefined || values.part === "package")
		await all({ waitForWindow: values["wait-for-window"], packageOnly: values.part === "package" });
	else throw new Error(`unknown part ${values.part}; known: checks, package and shards such as 1/4`);
} catch (error) {
	console.error(`ci: ${error.message.split("\n")[0]}`);
	process.exitCode = 1;
}
