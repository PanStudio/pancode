// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { installInternalGitPolicy } from "../../src/core/internal-git.js";
import { createGitHooksFingerprinter } from "../../src/core/sandbox/git-hooks-fingerprint.js";
import { createGitHookDriftGuard } from "../../src/domains/safety/hook-drift.js";
import { createInternalGitPolicy, type InternalGitDriftRecord } from "../../src/domains/safety/internal-git-policy.js";
import { probeGit } from "../../src/domains/session/workspace/git-probe.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
beforeEach(async () => {
	env = await isolatePancodeEnv("internal-git-hooks-");
	// Inherited command-scope config must not shadow the fixture's live hooks.
	delete process.env.GIT_CONFIG_PARAMETERS;
	process.env.GIT_CONFIG_COUNT = "0";
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => env.restore());

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A repository with one commit, and a scratch directory beside it for markers. */
function repository(): { root: string; scratch: string } {
	const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pancode-internal-git-")));
	const root = join(scratch, "repo");
	strictEqual(spawnSync("git", ["init", "-q", root]).status, 0);
	writeFileSync(join(root, "a.txt"), "one\n");
	git(root, "add", "a.txt");
	git(root, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
	return { root, scratch };
}

/** An executable script that creates `marker` when it runs. */
function markerScript(file: string, marker: string, tail = ""): string {
	writeFileSync(file, `#!/bin/sh\ntouch '${marker}'\n${tail}`);
	chmodSync(file, 0o755);
	return file;
}

/** The orchestrator's wiring: a drift guard baselined now, and the policy installed over it. */
function session(root: string, scratch: string, autonomy: "default" | "yolo" = "default") {
	const fingerprinter = createGitHooksFingerprinter(root);
	const guard = createGitHookDriftGuard({
		workspace: root,
		fingerprint: () => fingerprinter.fingerprint(),
		config: (dir) => fingerprinter.config(dir),
	});
	const records: InternalGitDriftRecord[] = [];
	installInternalGitPolicy(
		createInternalGitPolicy({
			workspace: root,
			guard,
			autonomy: () => autonomy,
			emptyHooksDir: join(scratch, "no-hooks"),
			onDrift: (record) => records.push(record),
		}),
	);
	return { guard, records };
}

test("PanCode's status probe does not run a configured core.fsmonitor command", () => {
	const { root, scratch } = repository();
	const marker = join(scratch, "fsmonitor-ran");
	git(root, "config", "core.fsmonitor", markerScript(join(scratch, "fsmonitor.sh"), marker, "exit 1\n"));
	strictEqual(probeGit(root).isGit, true);
	strictEqual(existsSync(marker), false, "the internal status probe did not run it");
	spawnSync("git", ["-C", root, "status", "--porcelain"]);
	ok(existsSync(marker), "a plain git status runs it, so the fixture is live");
	rmSync(scratch, { recursive: true, force: true });
});

/** Maps a.txt to filter `name` and moves its mtime, so the next status passes it through the clean filter. */
function filtered(root: string, name: string): void {
	writeFileSync(join(root, ".git", "info", "attributes"), `a.txt filter=${name}\n`);
	const later = new Date(Date.now() + 10_000);
	utimesSync(join(root, "a.txt"), later, later);
}

test("a filter the repository's own config names does not run in PanCode's status probe, even at session start, and a global one does", (t) => {
	t.after(() => installInternalGitPolicy(null));
	const planted = repository();
	const late = join(planted.scratch, "planted-filter-ran");
	const drifted = session(planted.root, planted.scratch);
	git(planted.root, "config", "filter.x.clean", markerScript(join(planted.scratch, "clean.sh"), late, "cat\n"));
	filtered(planted.root, "x");
	strictEqual(probeGit(planted.root).isGit, true);
	strictEqual(existsSync(late), false, "the filter planted during the session did not run");
	strictEqual(drifted.records[0]?.outcome, "overridden");
	spawnSync("git", ["-C", planted.root, "status", "--porcelain"]);
	ok(existsSync(late), "a plain git status runs it, so the fixture is live");

	// A pre-seeded .git/config is no drift, and yolo trusts drift, but its filter still does not run.
	const seeded = repository();
	const early = join(seeded.scratch, "seeded-filter-ran");
	git(seeded.root, "config", "filter.x.clean", markerScript(join(seeded.scratch, "clean.sh"), early, "cat\n"));
	git(seeded.root, "config", "filter.x.required", "true");
	const quiet = session(seeded.root, seeded.scratch, "yolo");
	filtered(seeded.root, "x");
	strictEqual(probeGit(seeded.root).isGit, true);
	strictEqual(existsSync(early), false, "the filter the repository started with did not run");
	deepStrictEqual(quiet.records, []);
	spawnSync("git", ["-C", seeded.root, "status", "--porcelain"]);
	ok(existsSync(early), "a plain git status runs it, so the fixture is live");

	const global = repository();
	const lfs = join(global.scratch, "lfs-filter-ran");
	const globalConfig = join(global.scratch, "gitconfig");
	writeFileSync(
		globalConfig,
		`[filter "lfs"]\n\tclean = ${markerScript(join(global.scratch, "lfs.sh"), lfs, "cat\n")}\n\trequired = true\n`,
	);
	process.env.GIT_CONFIG_GLOBAL = globalConfig;
	const steady = session(global.root, global.scratch);
	filtered(global.root, "lfs");
	strictEqual(probeGit(global.root).isGit, true);
	ok(existsSync(lfs), "the operator's global filter ran");
	deepStrictEqual(steady.records, []);
	rmSync(planted.scratch, { recursive: true, force: true });
	rmSync(seeded.scratch, { recursive: true, force: true });
	rmSync(global.scratch, { recursive: true, force: true });
});
