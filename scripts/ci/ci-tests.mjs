#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { pinGateEnv } from "./gate-env.mjs";
import { fileBoundMs } from "./test-file-bound.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

/** Every workspace package's own tests, packages/<name>/tests/*.test.ts, gated in the core tier as they appear. */
function packageTestFiles() {
	const packages = join(root, "packages");
	if (!existsSync(packages)) return [];
	return readdirSync(packages, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && existsSync(join(packages, entry.name, "tests")))
		.map((entry) => entry.name)
		.sort()
		.flatMap((name) =>
			readdirSync(join(packages, name, "tests"))
				.filter((file) => file.endsWith(".test.ts"))
				.sort()
				.map((file) => `packages/${name}/tests/${file}`),
		);
}

/** The `*.test.ts` files directly in `dir`, sorted. */
function testFilesIn(dir) {
	return readdirSync(join(root, dir))
		.filter((name) => name.endsWith(".test.ts"))
		.sort()
		.map((name) => `${dir}/${name}`);
}

// Measured slowest files, scheduled first (LPT) so heavy files never land at the tail of a worker queue
// and round-robin sharding balances evenly.
const SLOW_FIRST = [
	"tests/smoke/installed-package.test.ts",
	"tests/contracts/read-only-user-files.test.ts",
	"tests/contracts/campaign-pack.test.ts",
	"tests/contracts/yolo-sandbox.test.ts",
	"tests/contracts/secret-containment.test.ts",
	"tests/contracts/compaction-core.test.ts",
	"tests/contracts/dispatch-lifecycle.test.ts",
	"tests/contracts/bootstrap-grounding.test.ts",
	"tests/contracts/copilot-sdk-route.test.ts",
	"tests/contracts/safety-gates.test.ts",
	"tests/contracts/acp-protocol.test.ts",
	"tests/contracts/store-core.test.ts",
	"tests/contracts/extensions-host.test.ts",
	"tests/contracts/bash-and-tools.test.ts",
	"tests/contracts/turn-and-session.test.ts",
	"tests/contracts/mcp-core.test.ts",
	"tests/contracts/receipt-verify-latest-outcome.test.ts",
	"tests/contracts/cli-leaf-help.test.ts",
	"tests/session-controls.test.ts",
	"tests/settings-and-system-http.test.ts",
	"tests/artifact-window.test.ts",
	"tests/ops-and-review-http.test.ts",
	"tests/worker-rpc.test.ts",
	"tests/idle-exit.test.ts",
	"tests/sessions-http.test.ts",
	"tests/kill-parent.test.ts",
	"tests/extended/dogfood-doctor-readonly.test.ts",
	"tests/smoke/native-call-timing.test.ts",
	"tests/client-auth.test.ts",
	"tests/telemetry-http.test.ts",
];
const SLOW_RANK = new Map(SLOW_FIRST.map((file, index) => [file, index]));

/** Longest-first ordering using CI-measured weights, with deterministic alphabetical tie-breaking. */
function orderTestFiles(files) {
	return [...files].sort((left, right) => {
		const a = SLOW_RANK.get(left) ?? Number.POSITIVE_INFINITY;
		const b = SLOW_RANK.get(right) ?? Number.POSITIVE_INFINITY;
		return a !== b ? a - b : left.localeCompare(right);
	});
}

// The directory is the tier. tests/contracts is the development gate, small and
// source-only; tests/extended (slower regressions) and tests/smoke (the built
// CLI) run only in test:full. Package and platform checks keep their own commands.
export const coreTests = orderTestFiles([
	...testFilesIn("tests/contracts"),
	// The issue labeler runs on untrusted report bodies in GitHub Actions.
	".github/scripts/report-labels.test.mjs",
	...packageTestFiles(),
]);

// Every top-level GUI test file. tests/real drives a real browser or a live agent and keeps its own commands.
export const guiTests = orderTestFiles(
	readdirSync(join(root, "apps/pancode-gui/tests"))
		.filter((name) => /\.test\.tsx?$/u.test(name))
		.sort()
		.map((name) => `tests/${name}`),
);

export const packageTests = orderTestFiles(
	[
		"tests/smoke/installed-package.test.ts",
		"tests/smoke/native-call-timing.test.ts",
		"tests/extended/instant-shell-import-graph.test.ts",
		"tests/extended/dogfood-doctor-readonly.test.ts",
	].filter((file) => existsSync(join(root, file))),
);

export const fullTests = orderTestFiles(["tests/contracts", "tests/extended", "tests/smoke"].flatMap(testFilesIn));

const tierFiles = { core: coreTests, gui: guiTests, package: packageTests, full: fullTests };

/** Select all files for `tier`, or one round-robin shard (`"1/2"`, `"2/2"`, ...) over the LPT-ordered list. */
export function selectTestFiles(tier, shard) {
	const files = tierFiles[tier];
	if (!files) throw new Error(`Unknown test tier: ${tier}`);
	if (!shard) return files;
	const match = /^(\d+)\/(\d+)$/u.exec(shard);
	const index = Number(match?.[1]);
	const total = Number(match?.[2]);
	if (!match || total < 1 || index < 1 || index > total)
		throw new Error(`Invalid shard "${shard}": expected <index>/<total> with 1 <= index <= total`);
	return files.filter((_, position) => position % total === index - 1);
}

// Local workstations scale up cleanly with consolidated suites; small hosted CI runners (<=4 vCPU) stay at 2.
const cpus = availableParallelism();
const envConcurrency = Number(process.env.PANCODE_TEST_CONCURRENCY);
const rootConcurrency =
	Number.isInteger(envConcurrency) && envConcurrency > 0 ? envConcurrency : cpus >= 16 ? 12 : cpus >= 8 ? 6 : 2;
const guiConcurrency =
	Number.isInteger(envConcurrency) && envConcurrency > 0 ? envConcurrency : cpus >= 16 ? 8 : cpus >= 8 ? 4 : 2;

/** `skipped`, when given, receives the tier's skipped-test count: skips are how a missing tool or sandbox hides. */
export async function runTests(tier, { skipped, shard } = {}) {
	const gui = tier === "gui";
	const cwd = gui ? join(root, "apps/pancode-gui") : root;
	const files = selectTestFiles(tier, shard);
	// Headless-run contracts spawn the built CLI and dispatched workers start dist/worker/entry.js, so a checkout that
	// was never built fails them; qualification extracts dist/ from the candidate before it gets here. The code-map
	// contracts do not need it: tree-sitter.ts falls back to the grammar devDependencies.
	if (
		(tier === "core" || tier === "full") &&
		!["dist/cli/index.js", "dist/worker/entry.js"].every((file) => existsSync(join(root, file)))
	)
		throw new Error(
			`${tier} tests spawn dist/cli/index.js and dist/worker/entry.js; run \`pnpm run build\` once in this checkout first`,
		);
	const preloads = [join(root, "tests/harness/tmp-root.ts"), ...(gui ? ["./tests/harness/no-network.ts"] : [])];
	// GUI tests that launch the server use the client build the tier already has: the app's own build, or the package's
	// dist/gui/client that qualification extracts from the tarball. With neither, the tier supplies one static fixture for
	// its whole run, so no test process creates or removes a shared client directory under another.
	const fixtureClient =
		gui && !["apps/pancode-gui/dist/client", "dist/gui/client"].some((dir) => existsSync(join(root, dir, "index.html")))
			? join(cwd, "dist/client")
			: null;
	if (fixtureClient) {
		mkdirSync(fixtureClient, { recursive: true });
		writeFileSync(join(fixtureClient, "index.html"), "<h1>Fixture client</h1>");
	}
	const compileCache = process.env.NODE_COMPILE_CACHE
		? null
		: mkdtempSync(join(tmpdir(), "pancode-node-compile-cache-"));
	const started = performance.now();
	const results = await runFiles(files, {
		cwd,
		preloads,
		concurrency: tier === "core" || tier === "full" ? rootConcurrency : gui ? guiConcurrency : 2,
		compileCache: compileCache ?? process.env.NODE_COMPILE_CACHE,
	}).finally(() => {
		if (fixtureClient) rmSync(fixtureClient, { recursive: true, force: true });
		if (compileCache) rmSync(compileCache, { recursive: true, force: true });
	});
	const total = Object.fromEntries(summaryFields.map((name) => [name, 0]));
	for (const result of results) for (const name of summaryFields) total[name] += result.summary[name] ?? 0;
	const failed = results.filter((result) => result.code !== 0);
	if (failed.length) {
		console.log(`\n✖ ${failed.length} failing ${failed.length === 1 ? "file" : "files"}:`);
		for (const result of failed)
			console.log(result.overrun ? `${result.file}: killed after the ${fileBoundMs} ms file bound` : result.file);
	}
	for (const name of summaryFields) console.log(`ℹ ${name} ${total[name]}`);
	console.log(`ℹ duration_ms ${Math.round(performance.now() - started)}`);
	const count = total.tests;
	if (count < 1) throw new Error(`Missing ${tier} test count`);
	const skips = total.skipped;
	if (skipped) skipped[tier] = skips;
	if (process.env.PANCODE_TEST_SUMMARY)
		appendFileSync(
			process.env.PANCODE_TEST_SUMMARY,
			`${JSON.stringify({ tier, tests: count, skipped: skips, passed: failed.length === 0, files: files.length })}\n`,
		);
	if (failed.length) throw new Error(`${tier} tests failed (${failed.length} of ${files.length} files)`);
	return count;
}

const summaryFields = ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"];
// Each file runs as its own `node --test` in its own process group; one still running past the file bound
// (`test-file-bound.mjs`) is killed with everything it started and failed, and the tier goes on.
const liveGroups = new Set();
const killGroup = (pid) => {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {}
};
// Each file's group is its own, so a terminal's Ctrl-C never reaches it: the runner passes it on.
const interrupted = (signal) => {
	for (const pid of liveGroups) killGroup(pid);
	process.exit(128 + (signal === "SIGINT" ? 2 : 15));
};

/** Runs each file in its own process group, `concurrency` at a time, printing each file's report whole as it ends. */
async function runFiles(files, { cwd, preloads, concurrency, compileCache }) {
	const queue = [...files],
		results = [];
	const worker = async () => {
		for (let file = queue.shift(); file !== undefined; file = queue.shift())
			results.push(await runFile(file, { cwd, preloads, compileCache }));
	};
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, interrupted);
	try {
		await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
	} finally {
		for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, interrupted);
	}
	return results;
}

function runFile(file, { cwd, preloads, compileCache }) {
	return new Promise((resolve, reject) => {
		const started = performance.now();
		const child = spawn(
			process.execPath,
			["--import", "tsx", ...preloads.flatMap((preload) => ["--import", preload]), "--test", "--test-reporter=spec", file],
			// A test child's default locale is fixed when it starts, so the runner that spawns it starts pinned.
			{
				cwd,
				detached: true,
				stdio: ["ignore", "pipe", "pipe"],
				env: pinGateEnv({ ...process.env, ...(compileCache ? { NODE_COMPILE_CACHE: compileCache } : {}) }),
			},
		);
		liveGroups.add(child.pid);
		let transcript = "",
			overrun = false;
		const bound = setTimeout(() => {
			overrun = true;
			killGroup(child.pid);
		}, fileBoundMs);
		for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (transcript += chunk));
		child.once("error", reject);
		child.once("close", (status) => {
			clearTimeout(bound);
			// Whatever the file left behind in its group goes with it.
			killGroup(child.pid);
			liveGroups.delete(child.pid);
			const seconds = ((performance.now() - started) / 1000).toFixed(1);
			process.stdout.write(`\n${file} (${seconds} s)\n${transcript}`);
			if (overrun) process.stdout.write(`✖ ${file} still running after the ${fileBoundMs} ms file bound; killed\n`);
			const plain = stripVTControlCharacters(transcript);
			// The file's own summary is its last one. A contract that starts a nested `node --test` prints a
			// summary too, and reading the first one recorded the core tier as 1 test instead of its 1762.
			const summary = Object.fromEntries(
				summaryFields.map((name) => [
					name,
					Number([...plain.matchAll(new RegExp(`(?:ℹ|#) ${name} (\\d+)`, "gu"))].at(-1)?.[1] ?? 0),
				]),
			);
			const code = overrun ? 1 : (status ?? 1);
			resolve({ file, code, overrun, summary });
		});
	});
}

/**
 * Runs a tier in one multi-file `node --test` process with Node's native V8 coverage collector so line, branch and
 * function coverage aggregate cleanly across all files under `src/**`.
 */
export async function runCoverage(tier = "core") {
	if (tier !== "core" && tier !== "full") throw new Error(`Coverage supports tier "core" or "full", not "${tier}"`);
	if (!["dist/cli/index.js", "dist/worker/entry.js"].every((file) => existsSync(join(root, file))))
		throw new Error(
			`${tier} coverage spawns dist/cli/index.js and dist/worker/entry.js; run \`pnpm run build\` once in this checkout first`,
		);
	const files = selectTestFiles(tier);
	const started = performance.now();
	const args = [
		"--import",
		"tsx",
		"--import",
		join(root, "tests/harness/tmp-root.ts"),
		"--test",
		"--experimental-test-coverage",
		"--test-coverage-include=src/**/*.ts",
		"--test-coverage-exclude=tests/**",
		"--test-coverage-exclude=scripts/**",
		"--test-coverage-exclude=apps/**",
		`--test-concurrency=${rootConcurrency}`,
		"--test-reporter=spec",
		...files,
	];
	const code = await new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, {
			cwd: root,
			stdio: "inherit",
			env: pinGateEnv({ ...process.env }),
		});
		child.once("error", reject);
		child.once("close", (status) => resolve(status ?? 1));
	});
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(`ℹ coverage_tier ${tier} (${files.length} files) in ${seconds} s`);
	if (code !== 0) throw new Error(`coverage (${tier}) failed with exit code ${code}`);
}

/** Runs the full local developer suite (core + gui + package) with a single summary. */
export async function runLocalSuite() {
	const started = performance.now();
	const skipped = {};
	const counts = {};
	for (const tier of ["core", "gui", "package"]) {
		console.log(`\n══ local suite: ${tier} ══`);
		counts[tier] = await runTests(tier, { skipped });
	}
	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(`\nLOCAL SUITE PASSED in ${seconds} s: ${JSON.stringify(counts)}, skipped ${JSON.stringify(skipped)}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const args = process.argv.slice(2);
		const shardFlag = args.indexOf("--shard");
		let shard;
		if (shardFlag >= 0) {
			shard = args[shardFlag + 1];
			if (!shard || shard.startsWith("-")) throw new Error("--shard requires a value (e.g. --shard 1/2)");
		}
		const positional = shardFlag >= 0 ? args.filter((_, index) => index !== shardFlag && index !== shardFlag + 1) : args;
		if (positional[0] === "coverage") {
			await runCoverage(positional[1] ?? "core");
		} else if (positional[0] === "local") {
			await runLocalSuite();
		} else if (positional[0] === "list") {
			if (positional[1]) {
				for (const file of selectTestFiles(positional[1], shard)) console.log(file);
			} else {
				if (shard !== undefined) throw new Error("--shard requires a tier (e.g. list core --shard 1/2)");
				// guiTests is every top-level GUI test file, so the GUI tier has no full-only files to list.
				for (const [tier, selected, candidates] of [
					["core", coreTests, fullTests],
					["gui", guiTests.map((path) => `apps/pancode-gui/${path}`), []],
				]) {
					console.log(`\n${tier}: default behavior checks\n${selected.join("\n")}`);
					const omitted = candidates.filter((name) => !selected.includes(name));
					console.log(`\n${tier}: full investigation only\n${omitted.join("\n")}`);
				}
			}
		} else {
			if (shard !== undefined && !positional[0]) throw new Error("--shard requires a tier");
			await runTests(positional[0], { shard });
		}
	} catch (error) {
		console.error(`ci-tests: ${error.message}`);
		process.exitCode = 1;
	}
}
