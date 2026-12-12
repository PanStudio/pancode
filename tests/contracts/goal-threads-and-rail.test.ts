// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readThreadEvidence } from "../../src/domains/dispatch/thread-evidence.js";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import type { Thread, ThreadLinks } from "../../src/domains/session/thread-contract.js";

describe("goal-thread-git", () => {
	const member = { id: "s1", cwd: "/w", createdAt: "2026-12-09T00:00:00.000Z" } as SessionMeta;
	const thread = (links: ThreadLinks): Thread => ({
		version: 1,
		id: "t_s1",
		goal: "Ship uploads",
		title: null,
		titleSource: "provisional",
		disposition: "open",
		revision: 1,
		createdAt: member.createdAt,
		updatedAt: member.createdAt,
		links,
	});
	const evidence = (links: ThreadLinks, deps = {}) =>
		readThreadEvidence(thread(links), [member], new AbortController().signal, deps);

	it("a linked branch is shipped only when it advanced past its start and its tip reached the target", async (t) => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), "goal-git-")));
		t.after(() => rmSync(repo, { recursive: true, force: true }));
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		git("config", "user.email", "fixture@example.invalid");
		git("config", "user.name", "Fixture");
		git("commit", "-q", "--allow-empty", "-m", "base");
		const startOid = git("rev-parse", "HEAD");
		git("branch", "topic");
		const local = { worktree: repo, branch: "refs/heads/topic", targetRef: "refs/heads/main", startOid };

		deepStrictEqual((await evidence({ local })).git, "neutral", "equal at the baseline is no proof");
		git("checkout", "-q", "topic");
		git("commit", "-q", "--allow-empty", "-m", "work");
		git("checkout", "-q", "main");
		const unmerged = await evidence({ local });
		deepStrictEqual([unmerged.git, unmerged.reasons], ["neutral", ["branch topic not merged into main"]]);
		git("merge", "-q", "--ff-only", "topic");
		deepStrictEqual(await evidence({ local }), {
			plan: "unknown",
			git: "shipped",
			reasons: ["branch topic merged into main"],
		});
		git("branch", "-q", "-D", "topic");
		strictEqual((await evidence({ local })).git, "unknown", "a deleted topic is unknown, not shipped");
		strictEqual((await evidence({ local: { ...local, worktree: join(repo, "gone") } })).git, "unknown");
	});
});
