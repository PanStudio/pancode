#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/*
 * The gate, with one definition for a developer's machine and for CI (.github/workflows/ci.yml):
 *
 *   pnpm run ci                           check, build, test and install this checkout on this machine's Node
 *   node scripts/ci/ci.mjs check             typecheck, lint, GUI check, hub check
 *   node scripts/ci/ci.mjs test <release>    the test tiers and the npm install check against a built release
 *
 * A release is the directory scripts/release/build.mjs writes. The tests run against the dist/ inside its npm
 * tarball, so what passes here is what gets published.
 */
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildRelease } from "../release/build.mjs";
import { hostTarget } from "../release/bundle.mjs";
import { publishedWindows } from "../release/panterm.mjs";
import { checkPackedInstall } from "./check-packed-install.mjs";
import { runTests, selectTestFiles } from "./ci-tests.mjs";
import { ensureSearchTools, withSearchTools } from "./ci-tools.mjs";
import { pinGateEnv } from "./gate-env.mjs";
import { pnpmArgv } from "./pnpm.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
// lint holds the hub pins (check-hygiene runs `pin-hub.ts --check`).
// typecheck:compare runs authoritative tsc beside tsrs --fast in parallel.
const CHECKS = ["typecheck:compare", "lint", "check:gui"];

function pnpmScript(script) {
	return new Promise((done, fail) => {
		const [command, args] = pnpmArgv(["run", script]);
		const child = spawn(command, args, { cwd: root, stdio: "inherit" });
		child.once("error", fail);
		child.once("close", (code) => (code === 0 ? done() : fail(new Error(`${script} failed (exit ${code})`))));
	});
}

/** The checks read src/, tests/, apps/ and hub/ and never dist/, so they run beside each other and beside a build. */
async function check() {
	const failed = (await Promise.allSettled(CHECKS.map(pnpmScript))).filter((outcome) => outcome.status === "rejected");
	if (failed.length) throw new Error(failed.map((outcome) => outcome.reason.message).join("\n"));
}

async function test(directory, { tier, shard, packedInstall, withSmoke } = {}) {
	const release = JSON.parse(readFileSync(join(directory, "release.json"), "utf8"));
	const tarball = join(directory, "assets", release.tarball);
	rmSync(join(root, "dist"), { recursive: true, force: true });
	execFileSync("tar", ["-xzf", tarball, "--strip-components=1", "-C", root, "package/dist"]);
	writeFileSync(join(root, "dist", "metafile-esm.json"), readFileSync(join(directory, "metafile-esm.json")));
	process.env.PANCODE_RELEASE_TARBALL = tarball;
	// The same rg and fd on every machine: a missing one skips the search contracts without failing.
	const tools = await ensureSearchTools(join(tmpdir(), "pancode-search-tools"));
	process.env.PATH = withSearchTools(process.env, tools).PATH;
	const tiers = tier
		? tier
				.split(",")
				.map((entry) => entry.trim())
				.filter(Boolean)
		: ["core", "gui", "package"];
	const runPackedInstall = tier ? packedInstall === true : true;
	const skipped = {};
	const compileCache = process.env.NODE_COMPILE_CACHE
		? null
		: mkdtempSync(join(tmpdir(), "pancode-node-compile-cache-"));
	if (compileCache) process.env.NODE_COMPILE_CACHE = compileCache;
	const counts = {};
	const failures = [];
	const runTiers = async () => {
		await Promise.all(
			tiers.map(async (entry) => {
				try {
					counts[entry] = await runTests(entry, { skipped, ...(shard ? { shard } : {}) });
				} catch (error) {
					failures.push(error instanceof Error ? error.message : String(error));
				}
			}),
		);
	};
	const runInstall = async () => {
		if (!runPackedInstall) return;
		const scratch = mkdtempSync(join(tmpdir(), "pancode-ci-install-"));
		try {
			const report = await checkPackedInstall({ tarball, prefix: join(scratch, "prefix") });
			for (const line of report.lines) console.log(`check-packed-install: ${line}`);
		} catch (error) {
			failures.push(error instanceof Error ? error.message : String(error));
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	};
	const runSmoke = async () => {
		if (!withSmoke) return;
		await new Promise((done, fail) => {
			const child = spawn(process.execPath, [join(root, "scripts", "release", "smoke.mjs"), join(directory, "assets")], {
				cwd: root,
				stdio: "inherit",
			});
			child.once("error", fail);
			child.once("close", (code) => (code === 0 ? done() : fail(new Error(`release smoke failed (exit ${code})`))));
		}).catch((error) => {
			failures.push(error instanceof Error ? error.message : String(error));
		});
	};
	try {
		await Promise.all([runTiers(), runInstall(), runSmoke()]);
	} finally {
		if (compileCache) {
			delete process.env.NODE_COMPILE_CACHE;
			rmSync(compileCache, { recursive: true, force: true });
		}
	}
	if (failures.length > 0) throw new Error(failures.join("; "));
	// Skips are how an environment difference hides: compare this line between a local run and its CI job.
	console.log(
		`Tests: ${JSON.stringify(counts)}, skipped ${JSON.stringify(skipped)}, Node ${process.version}, rg ${tools.versions.rg}, fd ${tools.versions.fd} (${tools.source}), TZ ${process.env.TZ}`,
	);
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

async function all({ waitForWindow }) {
	const started = Date.now();
	const out = mkdtempSync(join(tmpdir(), "pancode-ci-"));
	try {
		// The checks overlap the build; either failing fails the gate once both have ended.
		const checking = check().then(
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
		await test(out, { withSmoke: installable });
		if (installable && !release.dirty) recordPass(release.commit);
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
	const { values, positionals } = parseArgs({
		args: process.argv.slice(2),
		allowPositionals: true,
		options: {
			tier: { type: "string" },
			shard: { type: "string" },
			"packed-install": { type: "boolean", default: false },
			"wait-for-window": { type: "boolean", default: false },
		},
	});
	const [mode, directory] = positionals;
	if (values.shard !== undefined) {
		if (values.shard.length === 0 || values.shard.startsWith("-"))
			throw new Error("--shard requires a value (e.g. --shard 1/2)");
		if (!values.tier) throw new Error("--shard requires --tier <tier>");
	}
	if (mode === undefined) await all({ waitForWindow: values["wait-for-window"] });
	else if (mode === "check") await check();
	else if (mode === "list") {
		const tiers = values.tier
			? values.tier
					.split(",")
					.map((entry) => entry.trim())
					.filter(Boolean)
			: ["core", "gui", "package"];
		for (const tier of tiers) {
			for (const file of selectTestFiles(tier, values.shard)) console.log(`${tier}:${file}`);
		}
	} else if (mode === "test" && directory)
		await test(resolve(directory), {
			tier: values.tier,
			shard: values.shard,
			packedInstall: values["packed-install"],
		});
	else
		throw new Error(
			"usage: ci.mjs [--wait-for-window | check | list [--tier <t>] [--shard i/n] | test <dir> [--tier <t>] [--shard i/n] [--packed-install]]",
		);
} catch (error) {
	console.error(`ci: ${error.message.split("\n")[0]}`);
	process.exitCode = 1;
}
