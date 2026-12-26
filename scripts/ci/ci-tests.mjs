#!/usr/bin/env node
// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// The directory is the tier. tests/contracts is the development gate, small and
// source-only; tests/extended (slower regressions) and tests/smoke (the built
// CLI) run only in test:full. Package and platform checks keep their own commands.
export const coreTests = [
	...testFilesIn("tests/contracts"),
	// The issue labeler runs on untrusted report bodies in GitHub Actions.
	".github/scripts/report-labels.test.mjs",
	...packageTestFiles(),
];

// Every top-level GUI test file.
export const guiTests = readdirSync(join(root, "apps/pancode-gui/tests"))
	.filter((name) => /\.test\.tsx?$/u.test(name))
	.sort()
	.map((name) => `tests/${name}`);

export const packageTests = [
	"tests/smoke/installed-package.test.ts",
	"tests/smoke/native-call-timing.test.ts",
	"tests/extended/instant-shell-import-graph.test.ts",
	"tests/extended/dogfood-doctor-readonly.test.ts",
];

const fullTests = ["tests/contracts", "tests/extended", "tests/smoke"].flatMap(testFilesIn);

// Each tier's files, and how many run at once on 16 CPUs and more, on 8 and more, and on a small hosted runner.
const TIERS = {
	core: { files: coreTests, slots: [12, 6, 2] },
	gui: { files: guiTests, slots: [8, 4, 2] },
	package: { files: packageTests, slots: [2, 2, 2] },
	full: { files: fullTests, slots: [12, 6, 2] },
};

function selectTier(name) {
	const tier = TIERS[name];
	if (!tier) throw new Error(`Unknown test tier: ${name}`);
	return tier;
}

const cpus = availableParallelism();
const envConcurrency = Number(process.env.PANCODE_TEST_CONCURRENCY);
const slotsFor = (tiers) =>
	Number.isInteger(envConcurrency) && envConcurrency > 0
		? envConcurrency
		: tiers.reduce((sum, name) => sum + selectTier(name).slots[cpus >= 16 ? 0 : cpus >= 8 ? 1 : 2], 0);

/** How long each file took when it last ran here. A long file that starts last holds up the whole run. */
const timesFile = join(tmpdir(), "pancode-test-seconds.json");
function lastTimes() {
	try {
		return JSON.parse(readFileSync(timesFile, "utf8"));
	} catch {
		// The first run in this temp directory knows no times and keeps the files' own order.
		return {};
	}
}

/**
 * Runs the files of every named tier from one queue, longest first, so no tier's slots stand empty while another still
 * has files waiting. `mine(index)` picks this machine's share by a file's place in the fixed list, never by its time:
 * two machines that know other times would both leave out the same file. Returns each tier's test count and skipped
 * count: skips are how a missing tool or sandbox hides.
 */
export async function runTests(tiers, mine = () => true) {
	const plans = tiers.map(planTier);
	const known = lastTimes();
	const queue = plans
		.flatMap((plan) => plan.jobs)
		.filter((_, index) => mine(index))
		.sort((a, b) => (known[b.label] ?? Infinity) - (known[a.label] ?? Infinity));
	const compileCache = process.env.NODE_COMPILE_CACHE
		? null
		: mkdtempSync(join(tmpdir(), "pancode-node-compile-cache-"));
	const started = performance.now();
	await runFiles(queue, slotsFor(tiers), compileCache ?? process.env.NODE_COMPILE_CACHE).finally(() => {
		for (const plan of plans) if (plan.fixtureClient) rmSync(plan.fixtureClient, { recursive: true, force: true });
		if (compileCache) rmSync(compileCache, { recursive: true, force: true });
	});
	writeFileSync(
		timesFile,
		JSON.stringify({ ...known, ...Object.fromEntries(queue.map((job) => [job.label, job.seconds])) }),
	);
	const counts = {};
	const skipped = {};
	const failures = [];
	for (const tier of tiers) {
		const jobs = queue.filter((job) => job.tier === tier);
		const failed = jobs.filter((job) => job.code !== 0);
		console.log(`\n══ ${tier} ══`);
		if (failed.length) {
			console.log(`✖ ${failed.length} failing ${failed.length === 1 ? "file" : "files"}:`);
			for (const job of failed)
				console.log(job.overrun ? `${job.file}: killed after the ${fileBoundMs} ms file bound` : job.file);
			failures.push(`${tier} tests failed (${failed.length} of ${jobs.length} files)`);
		}
		const total = (name) => jobs.reduce((sum, job) => sum + (job.summary[name] ?? 0), 0);
		for (const name of summaryFields) console.log(`ℹ ${name} ${total(name)}`);
		counts[tier] = total("tests");
		skipped[tier] = total("skipped");
		if (counts[tier] < 1) failures.push(`Missing ${tier} test count`);
	}
	console.log(`ℹ duration_ms ${Math.round(performance.now() - started)}`);
	if (failures.length) throw new Error(failures.join("; "));
	return { counts, skipped };
}

/** Checks what a tier needs, and returns one job per file. */
function planTier(tier) {
	const gui = tier === "gui";
	const cwd = gui ? join(root, "apps/pancode-gui") : root;
	const { files } = selectTier(tier);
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
	const jobs = files.map((file) => ({ tier, file, cwd, preloads, label: gui ? `apps/pancode-gui/${file}` : file }));
	return { jobs, fixtureClient };
}

const summaryFields = ["tests", "suites", "pass", "fail", "cancelled", "skipped", "todo"];
// Each file runs as its own `node --test` in its own process group; one still running past the file bound
// (`test-file-bound.mjs`) is killed with everything it started and failed, and the tier goes on.
const liveGroups = new Set();
const killGroup = (pid) => {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// Process group may already have exited; ignore ESRCH.
	}
};
// Each file's group is its own, so a terminal's Ctrl-C never reaches it: the runner passes it on.
const interrupted = (signal) => {
	for (const pid of liveGroups) killGroup(pid);
	process.exit(128 + (signal === "SIGINT" ? 2 : 15));
};

/** Runs each job's file in its own process group, `concurrency` at a time, printing each file's report whole as it ends. */
async function runFiles(jobs, concurrency, compileCache) {
	const queue = [...jobs];
	const worker = async () => {
		for (let job = queue.shift(); job !== undefined; job = queue.shift())
			Object.assign(job, await runFile(job, compileCache));
	};
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, interrupted);
	try {
		await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
	} finally {
		for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, interrupted);
	}
}

/** Resolves with the file's exit code, whether it overran its bound, its seconds and its test counts. */
function runFile({ file, cwd, preloads }, compileCache) {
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
			const seconds = Math.round((performance.now() - started) / 100) / 10;
			process.stdout.write(`\n${file} (${seconds.toFixed(1)} s)\n${transcript}`);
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
			resolve({ code, overrun, seconds, summary });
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
	const { files } = selectTier(tier);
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
		`--test-concurrency=${slotsFor([tier])}`,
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

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	try {
		const args = process.argv.slice(2);
		if (args[0] === "coverage") {
			await runCoverage(args[1] ?? "core");
		} else if (args[0] === "local") {
			await runTests(["core", "gui", "package"]);
		} else if (args[0] === "list") {
			if (args[1]) {
				for (const file of selectTier(args[1]).files) console.log(file);
			} else {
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
			await runTests([args[0]]);
		}
	} catch (error) {
		console.error(`ci-tests: ${error.message}`);
		process.exitCode = 1;
	}
}
