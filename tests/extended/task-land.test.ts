// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, strictEqual, throws } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { resolveReviewSubject, taskBranchRefusal } from "../../src/cli/run-review.js";
import type { AskUserResult } from "../../src/tools/ask-user.js";
import {
	discardTaskLandResult,
	executeTaskLand,
	heldLandCardPin,
	landHeldTaskBranch,
	planTaskLand,
} from "../../src/tools/task-land.js";
import { applyTaskWorktree, createTaskWorktree, settleTaskWorktree } from "../../src/tools/task-worktree.js";
import { previewTaskWorktree } from "../../src/tools/task-worktree-preview.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";

describe("fleet land", () => {
	let root: string;

	function git(cwd: string, ...args: string[]): string {
		return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
	}

	/** A finished run that kept its worktree, as a withheld merge or apply mode preserve leaves it. */
	async function keptTask(runId: string, file: string, text: string, commit = true) {
		const task = await createTaskWorktree(root, runId, undefined, "preserve");
		writeFileSync(join(task.path, file), text);
		if (commit)
			applyTaskWorktree({
				worktree: task,
				apply: "preserve",
				commitMessage: `edit ${file}`,
				authoredPaths: [join(task.path, file)],
			});
		settleTaskWorktree(task);
		return task;
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-task-land-")));
		git(root, "init", "-q", "-b", "main");
		git(root, "config", "user.email", "t@local");
		git(root, "config", "user.name", "t");
		writeFileSync(join(root, ".gitignore"), ".pancode/\n");
		writeFileSync(join(root, "a.txt"), "a\n");
		writeFileSync(join(root, "b.txt"), "b\n");
		git(root, "add", ".");
		git(root, "commit", "-q", "-m", "init");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("merges a kept branch onto a moved destination and releases it, carrying unrelated local edits", async () => {
		const task = await keptTask("t1", "a.txt", "task\n");
		writeFileSync(join(root, "b.txt"), "operator\n");
		git(root, "commit", "-q", "-am", "operator commit");
		writeFileSync(join(root, "b.txt"), "uncommitted\n");
		const plan = planTaskLand({ root, ref: "pancode/task/t1", mode: "merge" });
		strictEqual(plan.refusal, null);
		strictEqual(plan.fastForward, false);
		const result = executeTaskLand(plan);
		strictEqual(git(root, "rev-parse", "HEAD"), result.landed);
		strictEqual(git(root, "show", "HEAD:a.txt"), "task");
		strictEqual(git(root, "rev-list", "--parents", "-1", "HEAD").split(" ").length, 3);
		strictEqual(git(root, "status", "--porcelain"), "M b.txt");
		strictEqual(existsSync(task.path), false);
		deepStrictEqual(git(root, "branch", "--list", "pancode/task/*"), "");
	});

	it("lands a held branch for the operator's Land card only on what the card showed", async () => {
		const task = await keptTask("t9", "a.txt", "task\n");
		const cardFor = (tip: string) => {
			const preview = previewTaskWorktree(task, tip);
			settleTaskWorktree(task, preview);
			const shown = heldLandCardPin(root, tip);
			if (shown === null) throw new Error("no pin");
			return { worktree: task, preview, shown, protectedPaths: [] };
		};
		const first = cardFor(git(root, "rev-parse", task.branch));
		writeFileSync(join(task.path, "a.txt"), "after the card\n");
		git(task.path, "commit", "-q", "-am", "moved after the card");
		throws(() => landHeldTaskBranch(first), /is now at/u);
		const tip = git(root, "rev-parse", task.branch);
		writeFileSync(join(task.path, "notes.txt"), "previewed\n");
		const card = cardFor(tip);
		git(root, "checkout", "-q", "-b", "twin");
		throws(() => landHeldTaskBranch(card), /on twin, not main/u);
		git(root, "checkout", "-q", "main");
		throws(
			() => landHeldTaskBranch({ ...card, protectedPaths: [join(root, "a.txt")] }),
			/changes protected path a\.txt/u,
		);
		rmSync(join(task.path, "notes.txt"));
		throws(() => landHeldTaskBranch(card), /since the card showed it/u);
		strictEqual(git(root, "show", "HEAD:a.txt"), "a");
		writeFileSync(join(task.path, "notes.txt"), "kept out\n");
		const landed = landHeldTaskBranch(cardFor(tip));
		deepStrictEqual(landed, { landed: git(root, "rev-parse", "HEAD"), destination: "main" });
		strictEqual(git(root, "show", "HEAD:a.txt"), "after the card");
		strictEqual(git(root, "ls-tree", "--name-only", "HEAD", "notes.txt"), "");
	});

	it("refuses a conflicting branch before changing the checkout", async () => {
		await keptTask("t2", "a.txt", "task\n");
		writeFileSync(join(root, "a.txt"), "operator\n");
		git(root, "commit", "-q", "-am", "operator rewrites a");
		const head = git(root, "rev-parse", "HEAD");
		const plan = planTaskLand({ root, ref: "t2", mode: "merge" });
		match(plan.refusal ?? "", /conflicts with main in a\.txt/u);
		throws(() => executeTaskLand(plan), /conflicts/u);
		strictEqual(git(root, "rev-parse", "HEAD"), head);
		strictEqual(git(root, "status", "--porcelain"), "");
	});

	it("discards a run it will not land, uncommitted work and conflicts included, leaving the checkout alone (R2-F17)", async () => {
		const task = await keptTask("t5", "a.txt", "task\n");
		writeFileSync(join(task.path, "scratch.txt"), "uncommitted\n");
		writeFileSync(join(root, "a.txt"), "operator\n");
		git(root, "commit", "-q", "-am", "operator commit");
		const head = git(root, "rev-parse", "HEAD");
		const plan = planTaskLand({ root, ref: "t5", mode: "merge" });
		match(plan.refusal ?? "", /conflicts/u);
		git(task.path, "commit", "-q", "--allow-empty", "-m", "moved after the preview");
		const moved = discardTaskLandResult(plan);
		strictEqual(moved.ok, false);
		if (!moved.ok) match(moved.reason, /moved since it was planned/u);
		const removed = discardTaskLandResult(planTaskLand({ root, ref: "t5", mode: "merge" }));
		strictEqual(removed.ok, true);
		if (removed.ok) match(removed.summary, /removed pancode\/task\/t5 and its worktree and claim/u);
		strictEqual(existsSync(task.path), false);
		strictEqual(git(root, "branch", "--list", "pancode/task/*"), "");
		strictEqual(git(root, "rev-parse", "HEAD"), head);
		strictEqual(git(root, "status", "--porcelain"), "");
	});

	it("squashes uncommitted work a kept worktree still holds, only when landing", async () => {
		const task = await keptTask("t3", "c.txt", "crashed run\n", false);
		const plan = planTaskLand({ root, ref: "t3", mode: "squash" });
		strictEqual(plan.uncommitted, 1);
		strictEqual(git(task.path, "status", "--porcelain"), "?? c.txt");
		executeTaskLand(plan, { message: "land the crashed run" });
		strictEqual(git(root, "log", "-1", "--format=%s"), "land the crashed run");
		strictEqual(git(root, "rev-list", "--count", "HEAD"), "2");
		strictEqual(git(root, "show", "HEAD:c.txt"), "crashed run");
	});

	it("lands a same-size edit made in the second the worktree's index was written", async () => {
		// Fixed stamps make the entry racily clean: its mtime equals the index's, and ctime is not compared.
		git(root, "config", "core.trustctime", "false");
		const task = await keptTask("t6", "a.txt", "a\n", false);
		const file = join(task.path, "a.txt");
		const stamp = 1_700_000_000;
		utimesSync(file, stamp, stamp);
		git(task.path, "update-index", "--refresh");
		utimesSync(git(task.path, "rev-parse", "--path-format=absolute", "--git-path", "index"), stamp, stamp);
		writeFileSync(file, "z\n");
		utimesSync(file, stamp, stamp);
		const plan = planTaskLand({ root, ref: "t6", mode: "squash" });
		strictEqual(plan.uncommitted, 1);
		strictEqual(plan.changed, "1 file changed, 1 insertion(+), 1 deletion(-)");
		executeTaskLand(plan, { message: "land the racy edit" });
		strictEqual(git(root, "show", "HEAD:a.txt"), "z");
	});

	it("resolves a kept task branch for run --review in its worktree and refuses a branch the reviewer cannot see", async () => {
		const base = git(root, "rev-parse", "HEAD");
		const task = await keptTask("t4", "a.txt", "task\n");
		const subject = resolveReviewSubject({ root, ref: "pancode/task/t4", agentId: "reviewer" });
		if ("refusal" in subject) throw new Error(subject.refusal);
		strictEqual(subject.worktree, task.path);
		match(subject.task, /task branch pancode\/task\/t4 of run t4/u);
		match(subject.task, new RegExp(`Base: ${base}`, "u"));
		match(subject.task, /Destination: main/u);
		match(subject.task, /edit a\.txt/u);
		git(root, "branch", "pancode/task/t5");
		const gone = resolveReviewSubject({ root, ref: "t5", agentId: "reviewer" });
		match("refusal" in gone ? gone.refusal : "", /no kept worktree.*git worktree add/u);
		match(taskBranchRefusal("review pancode/task/t4 against main", root, "reviewer") ?? "", /--review t4 /u);
		strictEqual(taskBranchRefusal("review pancode/task/t4.", task.path, "reviewer"), null);
	});

	it("squashes a partial:-tip branch through fleet land without losing or capturing staged work", async () => {
		const task = await createTaskWorktree(root, "t7");
		writeFileSync(join(task.path, "a.txt"), "partial-work\n");
		git(task.path, "add", "a.txt");
		git(task.path, "commit", "-q", "-m", "partial: finish parser cleanup");
		settleTaskWorktree(task);

		// Staged change to the same file must refuse without losing the staged content.
		writeFileSync(join(root, "a.txt"), "operator-staged\n");
		git(root, "add", "a.txt");
		const blockedPlan = planTaskLand({ root, ref: "t7", mode: "merge" });
		strictEqual(blockedPlan.mode, "squash");
		let threw = false;
		try {
			executeTaskLand(blockedPlan);
		} catch {
			threw = true;
		}
		strictEqual(threw, true);
		strictEqual(git(root, "show", ":a.txt"), "operator-staged");

		// Reset a.txt, stage an unrelated file b.txt: squash lands cleanly without sweeping b.txt into the commit.
		git(root, "reset", "--hard", "HEAD");
		writeFileSync(join(root, "b.txt"), "unrelated-staged\n");
		git(root, "add", "b.txt");
		const plan = planTaskLand({ root, ref: "t7", mode: "merge" });
		strictEqual(plan.mode, "squash");
		const result = executeTaskLand(plan);
		strictEqual(result.cleaned, true);
		strictEqual(git(root, "log", "-1", "--format=%s"), "finish parser cleanup");
		strictEqual(git(root, "show", "HEAD:a.txt"), "partial-work");
		strictEqual(git(root, "show", ":b.txt"), "unrelated-staged");
		strictEqual(git(root, "diff", "--cached", "--name-only"), "b.txt");
	});

	it("host dispatch discard deletes on Delete, blocks drift and non-PanCode branches, omits --yes, and reports partial deletion truthfully (78)", async () => {
		const del: AskUserResult = { answers: [{ question: "q", answer: "Delete", options: ["Delete"] }] };
		const runHost = async (refs: string[], ask?: (q: ReadonlyArray<{ question: string }>) => Promise<AskUserResult>) => {
			const bundle = makeDispatchBundle(dispatchStubContext(), {
				...(ask ? { operatorAsk: { available: () => true, ask: async (qs) => ask(qs) } } : {}),
			});
			await bundle.extension.start();
			try {
				const fn = bundle.contract.discardKeptTasks;
				if (!fn) throw new Error("missing discardKeptTasks");
				return await fn({ refs, cwd: root });
			} finally {
				await bundle.extension.stop?.();
			}
		};

		// 1. No operator -> refused without --yes.
		const noOp = await runHost(["t1"]);
		strictEqual(noOp.outcome, "refused");
		doesNotMatch(noOp.detail, /--yes/u);
		match(noOp.detail, /fleet land <run> --discard/u);

		// 2. Plain non-PanCode branch (no claim, no pancode-base) -> refused with no shell command.
		git(root, "branch", "pancode/task/mine");
		const foreign = await runHost(["mine"], async () => del);
		strictEqual(foreign.outcome, "refused");
		match(foreign.detail, /PanCode did not create/u);
		doesNotMatch(foreign.detail, /fleet land/u);
		strictEqual(git(root, "branch", "--list", "pancode/task/mine"), "pancode/task/mine");

		// 3. Commit on main while card is open does NOT trigger false drift; Delete discards cleanly.
		const tOk = await keptTask("d1", "a.txt", "task-d1\n");
		const okRes = await runHost(["d1"], async () => {
			writeFileSync(join(root, "a.txt"), "main-conflict\n");
			git(root, "add", "a.txt");
			git(root, "commit", "-qm", "operator commit on main");
			return del;
		});
		strictEqual(okRes.outcome, "discarded", okRes.detail);
		strictEqual(existsSync(tOk.path), false);
		strictEqual(git(root, "branch", "--list", tOk.branch), "");

		// 4. Commit on the task branch while card is open -> refused on pin drift, branch kept.
		const tDrift = await keptTask("d2", "b.txt", "task-d2\n");
		const driftRes = await runHost(["d2"], async () => {
			writeFileSync(join(tDrift.path, "b.txt"), "task-d2-v2\n");
			git(tDrift.path, "add", "b.txt");
			git(tDrift.path, "commit", "-qm", "late commit");
			return del;
		});
		strictEqual(driftRes.outcome, "refused");
		match(driftRes.detail, /moved while the card was open/u);
		doesNotMatch(driftRes.detail, /--yes/u);
		match(git(root, "branch", "--list", tDrift.branch), /pancode\/task\/d2/u);

		// 5. Must-fix 1: kept worktree detached or on another branch is refused before any card (precious work untouched).
		const tOff = await keptTask("d-off", "b.txt", "task-doff\n");
		git(tOff.path, "checkout", "-q", "--detach");
		writeFileSync(join(tOff.path, "precious.txt"), "keep me\n");
		const offRes = await runHost(["d-off"], async () => del);
		strictEqual(offRes.outcome, "refused", offRes.detail);
		match(offRes.detail, /detached HEAD/u);
		strictEqual(existsSync(join(tOff.path, "precious.txt")), true);

		// 6. Must-fix 2: batch [x1, x2, x3] with x2 branch checked out elsewhere -> partial, single-line detail naming removed x1, failed x2 error:, and untouched x3.
		await keptTask("x1", "a.txt", "task-x1\n");
		const tX2 = await keptTask("x2", "b.txt", "task-x2\n");
		const tX3 = await keptTask("x3", "b.txt", "task-x3\n");
		const blocker = join(root, "..", `blocker-${Date.now()}`);
		git(root, "worktree", "add", "--force", blocker, tX2.branch);
		try {
			const partRes = await runHost(["x1", "x2", "x3"], async () => del);
			strictEqual(partRes.outcome, "partial", partRes.detail);
			strictEqual(partRes.detail.includes("\n"), false, "partial detail must be single-line for failureExcerpt");
			match(partRes.detail, /discarded pancode\/task\/x1/u);
			match(partRes.detail, /failed on pancode\/task\/x2:.*error:/u);
			match(partRes.detail, /left pancode\/task\/x3 untouched/u);
			doesNotMatch(partRes.detail, /nothing discarded/u);
			doesNotMatch(partRes.detail, /--yes/u);
			strictEqual(existsSync(tX3.path), true);
		} finally {
			rmSync(blocker, { recursive: true, force: true });
		}

		// 7. Should #2 + #3: >20 commits count accurately with "not on <destination>" and gitignored files appear on the card.
		writeFileSync(join(root, ".gitignore"), ".pancode/\nsecret.env\n");
		git(root, "add", ".gitignore");
		git(root, "commit", "-qm", "ignore secret.env");
		const tMany = await keptTask("d-many", "b.txt", "c0\n");
		for (let i = 1; i < 25; i += 1) git(tMany.path, "commit", "-q", "--allow-empty", "-m", `c${i}`);
		writeFileSync(join(tMany.path, "secret.env"), "API_KEY=1\n");
		let cardText = "";
		const manyRes = await runHost(["d-many"], async (qs) => {
			cardText = qs[0]?.question ?? "";
			return del;
		});
		strictEqual(manyRes.outcome, "discarded", manyRes.detail);
		match(cardText, /25 commits not on main/u);
		match(cardText, /gitignored: 1 gitignored path \(secret\.env\)/u);

		// 8. Should #4: task branch checked out only in a worktree outside the allowed root is refused at plan time.
		const outside = join(root, "..", `outside-${Date.now()}`);
		git(root, "worktree", "add", "-q", "-b", "pancode/task/d-out", outside, "HEAD");
		git(root, "config", "branch.pancode/task/d-out.pancode-base", git(root, "rev-parse", "HEAD"));
		try {
			let cardAsked = false;
			const outRes = await runHost(["d-out"], async () => {
				cardAsked = true;
				return del;
			});
			strictEqual(outRes.outcome, "refused", outRes.detail);
			strictEqual(cardAsked, false);
			match(outRes.detail, /outside PanCode's allowed worktree root/u);
		} finally {
			git(root, "worktree", "remove", "--force", outside);
			git(root, "branch", "-D", "pancode/task/d-out");
		}
	});
});
