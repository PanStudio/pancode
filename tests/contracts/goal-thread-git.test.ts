// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { type EvidenceCommandRunner, readThreadEvidence } from "../../src/domains/dispatch/thread-evidence.js";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import type { Evidence, Thread, ThreadLinks } from "../../src/domains/session/thread-contract.js";
import { projectThread } from "../../src/domains/session/thread-projection.js";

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

it("reads only the linked PR or issue through a stubbed gh, and unknown never reads as success", async () => {
	const calls: string[][] = [];
	const stub =
		(view: object | null, exitCode = 0): EvidenceCommandRunner =>
		async (_file, args) => {
			calls.push([...args]);
			return { exitCode, stdout: view === null ? "" : JSON.stringify(view) };
		};
	const pr = { host: "github.com", owner: "o", repo: "r", kind: "pr", number: 12 } as const;
	const read = async (forge: NonNullable<ThreadLinks["forge"]>, run: EvidenceCommandRunner) =>
		(await evidence({ forge }, { run, findGh: () => "/bin/gh", env: {} })).git;

	strictEqual(await read(pr, stub({ state: "MERGED", mergedAt: "2026-12-01T00:00:00Z" })), "shipped");
	deepStrictEqual(calls[0], [
		"pr",
		"view",
		"12",
		"--repo",
		"github.com/o/r",
		"--json",
		"state,mergedAt,isDraft,reviewDecision,reviewRequests",
	]);
	strictEqual(await read(pr, stub({ state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED" })), "review");
	strictEqual(await read(pr, stub({ state: "OPEN", isDraft: true, reviewDecision: "REVIEW_REQUIRED" })), "neutral");
	strictEqual(await read(pr, stub({ state: "OPEN", isDraft: false, reviewDecision: "APPROVED" })), "neutral");
	strictEqual(await read(pr, stub({ state: "CLOSED", mergedAt: null })), "neutral");
	strictEqual(await read(pr, stub(null, 1)), "unknown", "missing auth or network is unknown");
	const issue = { ...pr, kind: "issue" } as const;
	strictEqual(await read(issue, stub({ state: "CLOSED", stateReason: "COMPLETED" })), "shipped");
	strictEqual(await read(issue, stub({ state: "CLOSED", stateReason: "NOT_PLANNED" })), "neutral");
	const before = calls.length;
	strictEqual(await read({ ...pr, host: "forge.example.invalid" }, stub({ state: "MERGED" })), "unknown");
	strictEqual(calls.length, before, "an unlisted host is never asked");
	strictEqual((await evidence({ forge: pr }, { findGh: () => null })).git, "unknown");
});

it("a PR awaiting review needs the operator; a shipped link settles; neither overrides an outstanding request", () => {
	const project = (git: Evidence["git"], waiting: string[] = []) =>
		projectThread(thread({}), [member], {
			currentId: null,
			live: new Set(),
			waiting: new Set(waiting),
			runs: [],
			evidence: { plan: "unknown", git, reasons: git === "unknown" ? [] : [`PR o/r#12 ${git}`] },
		});
	deepStrictEqual(
		["review", "shipped", "neutral", "unknown"].map((git) => project(git as Evidence["git"]).state),
		["Needs you", "Settled", "Parked", "Parked"],
	);
	strictEqual(project("shipped").reason, "Settled: PR o/r#12 shipped");
	strictEqual(project("shipped", ["s1"]).reason, "Needs you: 1 session waiting");
});
