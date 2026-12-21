// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { readRunLanding, recordRunLanding } from "../../src/domains/dispatch/run-directory-records.js";
import { executeTaskLand, planTaskLand } from "../../src/tools/task-land.js";
import { applyTaskWorktree, createTaskWorktree, settleTaskWorktree } from "../../src/tools/task-worktree.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let env: IsolatedPancodeEnv;
beforeEach(async () => {
	env = await isolatePancodeEnv("landing-receipt-");
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterEach(() => env.restore());

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function repository(): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-landing-")));
	execFileSync("git", ["init", "-q", "-b", "main", root]);
	git(root, "config", "user.name", "t");
	git(root, "config", "user.email", "t@t");
	writeFileSync(join(root, "a.txt"), "one\n");
	git(root, "add", "a.txt");
	git(root, "commit", "-qm", "init");
	return root;
}

test("a landing's receipt names the full source, before and after commits and says when nothing changed (#105)", async () => {
	const root = repository();
	const base = git(root, "rev-parse", "HEAD");
	const idle = await createTaskWorktree(root, "run-idle");
	const nothing = await applyTaskWorktree({ worktree: idle, apply: "merge", authoredPaths: null });
	strictEqual(nothing.applied, true);
	deepStrictEqual(nothing.landing, {
		version: 1,
		source: base,
		before: base,
		after: base,
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: false,
	});

	const merged = await createTaskWorktree(root, "run-merged");
	writeFileSync(join(merged.path, "a.txt"), "two\n");
	const applied = await applyTaskWorktree({ worktree: merged, apply: "merge", authoredPaths: null });
	deepStrictEqual(applied.landing, {
		version: 1,
		source: applied.commit,
		before: base,
		after: git(root, "rev-parse", "HEAD"),
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: true,
	});

	// The other merge path: a kept branch landed after its run sealed, over a destination that moved on.
	const kept = await createTaskWorktree(root, "run-kept");
	writeFileSync(join(kept.path, "b.txt"), "b\n");
	await applyTaskWorktree({ worktree: kept, apply: "preserve", authoredPaths: null });
	settleTaskWorktree(kept);
	const source = git(kept.path, "rev-parse", "HEAD");
	writeFileSync(join(root, "c.txt"), "c\n");
	git(root, "add", "c.txt");
	git(root, "commit", "-qm", "moved on");
	const before = git(root, "rev-parse", "HEAD");
	const land = async () => executeTaskLand(planTaskLand({ root, ref: "run-kept", mode: "merge" }), { keep: true });
	const { landing } = await land();
	deepStrictEqual(landing, {
		version: 1,
		source,
		before,
		after: git(root, "rev-parse", "HEAD"),
		tree: git(root, "rev-parse", "HEAD^{tree}"),
		changed: true,
	});
	recordRunLanding("run-kept", landing);
	const again = (await land()).landing;
	strictEqual(again?.changed, false);
	recordRunLanding("run-kept", again);
	deepStrictEqual(readRunLanding(pancodeStateDir(), "run-kept"), landing);
});
