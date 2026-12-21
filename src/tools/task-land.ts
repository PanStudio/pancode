// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `fleet land`: put a finished run's task branch onto the branch it was
 * dispatched from, after the run itself kept it (a withheld merge, apply mode
 * preserve, a conflict, a headless run, a crash recovery kept). The landing
 * commit is built with plumbing (`merge-tree --write-tree`, `commit-tree`), so
 * a conflict is found and reported before anything changes, and the only step
 * that touches the operator's checkout is `merge --ff-only`, which Git refuses
 * when it would overwrite a local change.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { writeDiagnostic } from "../core/diagnostics.js";
import { landCommitAttribution } from "../core/git-commit-attribution.js";
import { copyGitIndex } from "../core/git-index-copy.js";
import { sha256Hex } from "../core/hash.js";
import { withoutRepositoryEnv } from "../core/internal-git.js";
import { gitSpawnSync } from "../core/internal-git-run.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { SAFE_TASK_RUN_ID } from "../core/task-worktree-claim.js";
import { telemetryRunDirectory } from "../core/telemetry/paths.js";
import { dropHostTerminalEnv, TOOL_SESSION_SPAWN } from "../core/tool-env-controls.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	captureWikiLandingAfter,
	captureWikiLandingBefore,
	scheduleWikiLandingOffer,
	type WikiLandingCapture,
	type WikiLandingExpected,
} from "../domains/context/index.js";
import { readRunRecord } from "../domains/telemetry/index.js";
import {
	type CompeteDiscardPlan,
	cleanupCompeteGroup,
	planCompeteGroupDiscard,
	pruneCompeteCheckpointRefs,
} from "./compete-worktrees.js";
import {
	cleanupAccountedTaskWorktree,
	discardTaskWorktree,
	landedUntrackedPaths,
	leftOutOfLanding,
	recordTaskWorktreeAccounted,
	type TaskWorktree,
	type TaskWorktreeSettlement,
	type TaskWorktreeState,
	taskWorktreeSettlement,
} from "./task-worktree.js";
import { listPreservedTaskWorktrees, loadKeptTaskWorktree, pruneMergedTaskWorktrees } from "./task-worktree-claims.js";
import {
	destinationRefusal,
	keptTaskWorktreeDetail,
	mergeDestination,
	type TaskWorktreePreview,
	taskWorktreeChangedSincePreview,
} from "./task-worktree-preview.js";
import { protectedPathsChangedBetween, protectedPathsChangedByWorktreeBranch } from "./worktree-branch-diff.js";
import { COMMIT_IDENTITY, commitWorktreePath, hostCommitIdentity } from "./worktree-commit.js";
import { gitOperationInProgress } from "./worktree-merge.js";

export type TaskLandMode = "merge" | "squash";

export interface TaskLandPlan {
	root: string;
	runId: string;
	/** Actual settled attempt run id that produced the kept worktree (differs from `runId` after retries). */
	settledRunId: string;
	branch: string;
	/** The run's claimed worktree; null for a branch whose claim was already released. */
	worktree: TaskWorktree | null;
	/** Modified, staged or untracked paths in the kept worktree that landing commits onto the branch first. */
	uncommitted: number;
	/** Files the run's commit left out and that have not changed since, with their stamps: they do not land. */
	leftOut: ReadonlyMap<string, string>;
	/** Authored files ignore rules kept out of the run's commit: they never land and keep the worktree. */
	ignored: ReadonlyArray<string>;
	tip: string;
	/** Tree of the branch tip plus any uncommitted work: what the task contributes. */
	sourceTree: string;
	base: string;
	destination: string;
	destinationHead: string;
	mode: TaskLandMode;
	fastForward: boolean;
	/** Every change the task carries is already on the destination. */
	alreadyLanded: boolean;
	/** Tree the destination holds after landing. */
	tree: string;
	/** `<short> <subject>` for the branch's own commits, newest first, at most 20. */
	commits: string[];
	/** Total commit count in `base..tip` (unbounded by the 20-line preview). */
	commitCount: number;
	changed: string;
	/** Non-null when the kept worktree's HEAD is detached or on another branch. */
	offBranch: string | null;
	/** Digest of what the plan would land; `--plan` refuses a landing that drifted from it. */
	planId: string;
	refusal: string | null;
}

interface TaskLandResult {
	/** The commit the destination now points at; null when nothing new landed. */
	landed: string | null;
	cleaned: boolean;
	detail: string;
	/** Verified destination capture immediately around a successful landing, when available. */
	wikiLanding?: WikiLandingCapture | null;
}

interface GitResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

// merge-tree conflict lines and ff refusals are parsed or shown, so Git speaks one locale.
function run(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): GitResult {
	const result = gitSpawnSync(["-C", cwd, ...args], {
		encoding: "utf8",
		timeout: 60_000,
		maxBuffer: 16 * 1024 * 1024,
		// A merge or commit still runs the repository's filters and signing program: away from the TUI's terminal and its pane host (M-12).
		...TOOL_SESSION_SPAWN,
		env: { ...dropHostTerminalEnv(withoutRepositoryEnv()), LC_ALL: "C", LANGUAGE: "", ...env },
	});
	return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** First `error:` line when present, else first non-empty line, so multi-line git stderr never hides failure context. */
export function firstErrorLine(error: unknown): string {
	const text = error instanceof Error ? error.message : String(error);
	const lines = text
		.split(/\r?\n/u)
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.find((l) => /^error:/iu.test(l)) ?? lines[0] ?? "";
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
	const result = run(cwd, args, env);
	if (result.status !== 0) throw new Error(firstErrorLine(result.stderr) || `git ${args[0] ?? ""} failed`);
	return result.stdout.trim();
}

/** Git's refusal with the paths it names, which it prints on tab-indented lines after the message. */
function refusalText(stderr: string): string {
	const message = firstErrorLine(stderr)
		.replace(/^error: /u, "")
		.replace(/:$/u, "");
	const paths = stderr
		.split(/\r?\n/u)
		.filter((line) => line.startsWith("\t"))
		.map((line) => line.trim());
	return `${message || "unknown reason"}${paths.length > 0 ? ` (${paths.slice(0, 10).join(", ")})` : ""}`;
}

function succeeds(cwd: string, args: string[]): boolean {
	return run(cwd, args).status === 0;
}

function configured(root: string, key: string): string | null {
	const value = run(root, ["config", "--get", key]).stdout.trim();
	return value.length > 0 ? value : null;
}

/** Recorded base commit of a task worktree branch from git config, or null when unset. */
export function configuredBranchBase(root: string, branch: string): string | null {
	return configured(root, `branch.${branch}.pancode-base`);
}

const PATHSPEC_BATCH = 256;

/**
 * The tree the kept worktree would commit, written through a copy of its index
 * so neither the worktree's index nor its HEAD changes while only previewing.
 * The copy keeps what the worker staged, and the adds take tracked changes and
 * `untracked`, what `commitWorktreePath` takes for the same list. The copy
 * keeps the index's racily clean entries racy, so a same-size edit made in the
 * second the index was written is rehashed, not skipped.
 */
function snapshotTree(path: string, tip: string, untracked: ReadonlyArray<string>): string {
	const scratchRoot = join(pancodeStateDir(), "scratch", "land-index");
	makeDirectorySync(scratchRoot, 0o700);
	const directory = mkdtempSync(join(scratchRoot, "pancode-land-index-"));
	try {
		const env = { GIT_INDEX_FILE: join(directory, "index") };
		const gitPathIndex = git(path, ["rev-parse", "--git-path", "index"]);
		const index = isAbsolute(gitPathIndex) ? gitPathIndex : join(path, gitPathIndex);
		if (existsSync(index)) copyGitIndex(index, env.GIT_INDEX_FILE);
		else git(path, ["read-tree", tip], env);
		git(path, ["add", "-u", "--", "."], env);
		for (let index = 0; index < untracked.length; index += PATHSPEC_BATCH) {
			const batch = untracked.slice(index, index + PATHSPEC_BATCH);
			git(path, ["add", "--", ...batch.map((entry) => `:(top,literal)${relative(path, entry)}`)], env);
		}
		return git(path, ["write-tree"], env);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

export function planTaskLand(input: {
	root: string;
	ref: string;
	mode: TaskLandMode;
	allowedParents?: ReadonlyArray<string>;
	stateDir?: string;
	hostVerification?: HostLandVerification | null;
}): TaskLandPlan {
	const root = git(input.root, ["rev-parse", "--show-toplevel"]);
	const runId = input.ref.startsWith("pancode/task/") ? input.ref.slice("pancode/task/".length) : input.ref;
	if (!SAFE_TASK_RUN_ID.test(runId))
		throw new Error(`'${input.ref}' is not a task run id or pancode/task/<run id> branch`);
	const loaded = loadKeptTaskWorktree(root, runId, input.allowedParents);
	if (loaded?.kind === "running")
		throw new Error(`task ${runId} is still running; wait for it to settle or cancel it first`);
	const worktree = loaded?.worktree ?? null;
	const branch = worktree?.branch ?? `pancode/task/${runId}`;
	const tipLookup = run(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `refs/heads/${branch}^{commit}`]);
	if (tipLookup.status !== 0)
		throw new Error(`no branch ${branch} for task ${runId}; run 'pancode fleet status' to list runs`);
	const tip = tipLookup.stdout.trim();
	const destinationHead = git(root, ["rev-parse", "HEAD"]);
	const base = worktree?.base ?? configuredBranchBase(root, branch) ?? git(root, ["merge-base", "HEAD", tip]);
	const sourceBranch = worktree?.sourceBranch ?? configured(root, `branch.${branch}.pancode-source`) ?? undefined;
	const refusals: string[] = [];
	const settlement = taskWorktreeSettlement(root, runId);
	const settledRunId = resolveSettledAttemptRunId(root, runId, input.stateDir, settlement);
	const verificationRefusal =
		input.hostVerification !== undefined && input.hostVerification !== null
			? hostVerificationLandRefusal(branch, input.hostVerification)
			: hostVerificationLandRefusal(branch, storedHostVerificationForRun(settledRunId, input.stateDir, settlement));
	if (verificationRefusal !== null) refusals.push(verificationRefusal);

	let uncommitted = 0;
	let offBranch: string | null = null;
	let leftOut: ReadonlyMap<string, string> = new Map();
	let sourceTree = git(root, ["rev-parse", `${tip}^{tree}`]);
	if (worktree !== null && existsSync(worktree.path)) {
		const head = run(worktree.path, ["symbolic-ref", "-q", "HEAD"]).stdout.trim();
		if (head !== `refs/heads/${branch}`) {
			offBranch = `the kept worktree ${worktree.path} is on ${head || "a detached HEAD"}, not ${branch}; move its work onto ${branch} first`;
			refusals.push(offBranch);
		} else {
			const status = git(worktree.path, ["status", "--porcelain", "--untracked-files=all"]);
			leftOut = leftOutOfLanding(worktree.path, tip, loaded?.kind === "kept" ? loaded.accounted : undefined);
			uncommitted = (status.length > 0 ? status.split("\n").length : 0) - leftOut.size;
			if (uncommitted > 0) sourceTree = snapshotTree(worktree.path, tip, landedUntrackedPaths(worktree.path, leftOut));
		}
	}
	// Merge analysis needs a commit; this one is a dangling object, never a ref.
	const source =
		uncommitted > 0
			? git(root, [...hostCommitIdentity(root, COMMIT_IDENTITY), "commit-tree", sourceTree, "-p", tip, "-m", "snapshot"])
			: tip;

	const destination = mergeDestination(root);
	const operation = gitOperationInProgress(git(root, ["rev-parse", "--absolute-git-dir"]));
	if (operation !== null) refusals.push(`a ${operation} is in progress in ${root}; finish or abort it first`);
	const stranded = destinationRefusal(
		{ root, runId, path: worktree?.path ?? "", branch, base, ...(sourceBranch ? { sourceBranch } : {}), ownerToken: "" },
		destination,
	);
	if (stranded !== null) refusals.push(stranded);

	const headTree = git(root, ["rev-parse", "HEAD^{tree}"]);
	let alreadyLanded = succeeds(root, ["merge-base", "--is-ancestor", source, destinationHead]);
	const fastForward = !alreadyLanded && succeeds(root, ["merge-base", "--is-ancestor", destinationHead, source]);
	let tree = headTree;
	let conflicted = false;
	if (fastForward) tree = sourceTree;
	else if (!alreadyLanded) {
		const merged = run(root, ["merge-tree", "--write-tree", "--name-only", "--no-messages", destinationHead, source]);
		const lines = merged.stdout.split("\n").filter((line) => line.length > 0);
		if (merged.status === 1) {
			conflicted = true;
			const files = lines.slice(1);
			refusals.push(
				`it conflicts with ${destination} in ${files.slice(0, 10).join(", ")}${files.length > 10 ? ` and ${files.length - 10} more` : ""}; resolve the conflict on ${branch} or merge it by hand`,
			);
		} else if (merged.status !== 0 || lines[0] === undefined) {
			throw new Error(
				`git merge-tree --write-tree failed (Git 2.38 or newer is required): ${firstErrorLine(merged.stderr)}`,
			);
		}
		tree = lines[0] ?? headTree;
	}
	// A merge that would change nothing has already landed by other means.
	if (!alreadyLanded && refusals.length === 0 && tree === headTree) alreadyLanded = true;
	// A conflicted tree holds conflict markers, so its diff would overstate the task.
	const changed = alreadyLanded
		? "no changes"
		: conflicted
			? "unknown until the conflict is resolved"
			: git(root, ["diff", "--shortstat", destinationHead, tree]) || "no changes";
	const commits = git(root, ["log", "--format=%h %s", "-n", "20", `${base}..${tip}`])
		.split("\n")
		.filter((line) => line.length > 0);
	const commitCount = Number(git(root, ["rev-list", "--count", `${base}..${tip}`])) || 0;
	const tipSubject = git(root, ["log", "-1", "--format=%s", tip]);
	// Partial-work branches are squashed on landing so `partial:` checkpoints do not pollute the destination history.
	const effectiveMode: TaskLandMode = /^partial:\s*/iu.test(tipSubject) ? "squash" : input.mode;
	const planId = sha256Hex([tip, sourceTree, destinationHead, effectiveMode].join("\0")).slice(0, 12);
	return {
		root,
		runId,
		settledRunId,
		branch,
		worktree,
		uncommitted,
		leftOut,
		ignored: loaded?.kind === "kept" ? (loaded.accounted?.ignored ?? []) : [],
		tip,
		sourceTree,
		base,
		destination,
		destinationHead,
		mode: effectiveMode,
		fastForward,
		alreadyLanded,
		tree,
		commits,
		commitCount,
		changed,
		offBranch,
		planId,
		refusal: refusals.length > 0 ? refusals.join("; ") : null,
	};
}

function stripPartialPrefix(message: string, fallback: string): string {
	const newline = message.indexOf("\n");
	const first = newline === -1 ? message : message.slice(0, newline);
	if (!/^partial:\s*/iu.test(first)) return message;
	const cleaned = first.replace(/^partial:\s*/iu, "").trim() || fallback;
	return newline === -1 ? cleaned : `${cleaned}${message.slice(newline)}`;
}

/**
 * One commit keeps its own message and author, trailers included. Several
 * become one commit named after the newest, listing the rest.
 */
function squashCommit(plan: TaskLandPlan, source: string, message: string | undefined) {
	const shas = git(plan.root, ["rev-list", "--reverse", `${plan.base}..${source}`])
		.split("\n")
		.filter((sha) => sha.length > 0);
	if (message !== undefined) return { message, env: {} };
	const only = shas.length === 1 ? shas[0] : undefined;
	if (only !== undefined) {
		const [name, email, date] = git(plan.root, ["log", "-1", "--format=%an%x00%ae%x00%aI", only]).split("\0");
		return {
			message: stripPartialPrefix(git(plan.root, ["log", "-1", "--format=%B", only]), `PanCode task ${plan.runId}`),
			env: {
				...(name ? { GIT_AUTHOR_NAME: name } : {}),
				...(email ? { GIT_AUTHOR_EMAIL: email } : {}),
				...(date ? { GIT_AUTHOR_DATE: date } : {}),
			},
		};
	}
	const subjects = shas.map((sha) => git(plan.root, ["log", "-1", "--format=%s", sha]));
	const headline = stripPartialPrefix(subjects.at(-1) ?? `PanCode task ${plan.runId}`, `PanCode task ${plan.runId}`);
	return {
		message: `${headline}\n\nSquashes ${shas.length} commits from ${plan.branch}:\n${subjects.map((subject) => `- ${subject}`).join("\n")}\n\nPanCode task ${plan.runId}`,
		env: {},
	};
}

export async function executeTaskLand(
	plan: TaskLandPlan,
	options: {
		message?: string;
		keep?: boolean;
		agentId?: string;
		deferWikiOffer?: boolean;
		stateDir?: string;
		hostVerification?: HostLandVerification | null;
	} = {},
): Promise<TaskLandResult> {
	if (plan.refusal !== null) throw new Error(plan.refusal);
	const settlement = taskWorktreeSettlement(plan.root, plan.runId);
	const settledRunId = resolveSettledAttemptRunId(plan.root, plan.runId, options.stateDir, settlement);
	const verificationRefusal =
		options.hostVerification !== undefined && options.hostVerification !== null
			? hostVerificationLandRefusal(plan.branch, options.hostVerification)
			: hostVerificationLandRefusal(plan.branch, storedHostVerificationForRun(settledRunId, options.stateDir, settlement));
	if (verificationRefusal !== null) throw new Error(verificationRefusal);
	const tipNow = git(plan.root, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${plan.branch}^{commit}`]);
	if (tipNow !== plan.tip) throw new Error(`${plan.branch} moved since it was planned; plan again`);
	let source = plan.tip;
	if (plan.uncommitted > 0 && plan.worktree !== null) {
		await commitWorktreePath(plan.worktree.path, COMMIT_IDENTITY, `PanCode task ${plan.runId}`, {
			// Only what the run's commit left out stays out. The run journal keeps tool
			// outcomes without their paths, so a run that never reached that commit has
			// no record of what it wrote and every untracked file lands.
			authoredPaths: landedUntrackedPaths(plan.worktree.path, plan.leftOut),
			...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
		});
		source = git(plan.root, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${plan.branch}^{commit}`]);
		recordTaskWorktreeAccounted(plan.worktree, { commit: source, untracked: plan.leftOut, ignored: plan.ignored });
		if (git(plan.root, ["rev-parse", `${source}^{tree}`]) !== plan.sourceTree)
			throw new Error(
				`the worktree changed since it was planned; its work is now committed on ${plan.branch} and nothing landed`,
			);
	}
	let landed: string | null = null;
	let wikiLanding: WikiLandingCapture | null = null;
	if (!plan.alreadyLanded) {
		let landing = source;
		let expected: WikiLandingExpected = { kind: "ff-or-merge", target: source };
		if (plan.mode === "squash" || !plan.fastForward) {
			const parents = plan.mode === "merge" ? ["-p", plan.destinationHead, "-p", source] : ["-p", plan.destinationHead];
			const commit =
				plan.mode === "squash" ? squashCommit(plan, source, options.message) : { message: options.message, env: {} };
			// A single-commit squash keeps that commit's author and trailers; any other landing commit applies land attribution.
			const landingMessage = commit.message ?? `Merge branch '${plan.branch}'`;
			const { authorship, message } =
				Object.keys(commit.env).length > 0
					? { authorship: null, message: landingMessage }
					: landCommitAttribution(
							plan.root,
							landingMessage,
							options.agentId === undefined ? {} : { agentId: options.agentId },
						);
			landing = git(
				plan.root,
				[...hostCommitIdentity(plan.root, COMMIT_IDENTITY), "commit-tree", plan.tree, ...parents, "-m", message],
				authorship === null ? commit.env : { ...commit.env, ...authorship.env },
			);
			expected =
				plan.mode === "squash"
					? { kind: "squash", commit: landing }
					: { kind: "merge-commit", commit: landing, secondParent: source };
		}
		if (git(plan.root, ["rev-parse", "HEAD"]) !== plan.destinationHead)
			throw new Error(`${plan.destination} moved since it was planned; plan again`);
		const landingBefore = captureWikiLandingBefore(plan.root);
		const fastForwarded = run(plan.root, ["merge", "--ff-only", "--quiet", landing]);
		if (fastForwarded.status !== 0)
			throw new Error(
				`Git refused to fast-forward ${plan.destination}: ${refusalText(fastForwarded.stderr)}; nothing changed on ${plan.destination}${source !== plan.tip ? `, and the worktree's work is committed on ${plan.branch}` : ""}`,
			);
		landed = landing;
		wikiLanding = captureWikiLandingAfter(plan.root, landingBefore, expected);
		if (!options.deferWikiOffer) scheduleWikiLandingOffer(wikiLanding);
	}
	const landingField = wikiLanding !== null ? { wikiLanding } : {};
	// Current plan.worktree is handled below with its leftOut/ignored drift checks; prune other already-merged runs.
	for (const failure of await pruneMergedTaskWorktrees(plan.root, { excludeRunId: plan.runId })) {
		writeDiagnostic(`[dispatch] task worktree pruning preserved ${failure.runId}: ${failure.message}\n`);
	}
	pruneCompeteCheckpointRefs(plan.root);
	if (options.keep) {
		return {
			landed,
			cleaned: false,
			detail: `kept ${plan.branch}${plan.worktree !== null ? " and its worktree" : ""}`,
			...landingField,
		};
	}
	try {
		if (plan.worktree !== null) {
			// The landed commit and the files the plan said stay out permit removal; nothing else does.
			const drift = cleanupAccountedTaskWorktree(plan.worktree, {
				commit: source,
				untracked: plan.leftOut,
				ignored: plan.ignored,
			});
			if (drift !== null)
				return {
					landed,
					cleaned: false,
					detail: keptTaskWorktreeDetail(plan.worktree, source, drift),
					...landingField,
				};
		} else git(plan.root, ["branch", "-D", plan.branch]);
	} catch (error) {
		// The destination has already moved, so a failed cleanup is reported beside the landing, never as no landing.
		return {
			landed,
			cleaned: false,
			detail: `cleanup failed after the landing, so ${plan.branch}${plan.worktree !== null ? " or its worktree" : ""} may remain: ${error instanceof Error ? error.message : String(error)}`,
			...landingField,
		};
	}
	return {
		landed,
		cleaned: true,
		detail: `removed ${plan.branch}${plan.worktree !== null ? ", its worktree and its claim" : ""}`,
		...landingField,
	};
}

export type PlannedDiscardTarget =
	| { kind: "compete"; ref: string; plan: CompeteDiscardPlan; label: string; pin: string }
	| { kind: "task"; ref: string; plan: TaskLandPlan; label: string; pin: string; ignoredPaths: string[] };

type DiscardResult = { ok: true; summary: string } | { ok: false; partial: boolean; reason: string };

function foreignWorktreeForBranches(
	root: string,
	branches: ReadonlyArray<string>,
	allowedDir?: string,
): [string, string] | null {
	const wanted = new Set(branches);
	const allowed = allowedDir !== undefined && existsSync(allowedDir) ? realpathSync(allowedDir) : null;
	let currentPath: string | null = null;
	for (const line of run(root, ["worktree", "list", "--porcelain"]).stdout.split("\n")) {
		if (line.startsWith("worktree ")) currentPath = line.slice("worktree ".length);
		else if (line.startsWith("branch refs/heads/") && currentPath !== null) {
			const branch = line.slice("branch refs/heads/".length);
			if (!wanted.has(branch)) continue;
			const real = existsSync(currentPath) ? realpathSync(currentPath) : currentPath;
			if (allowed === null || (real !== allowed && !real.startsWith(`${allowed}${sep}`))) return [branch, currentPath];
		} else if (line.length === 0) currentPath = null;
	}
	return null;
}

/** Resolve one discard target, refusing non-PanCode, off-branch, or outside-root worktrees and pinning contents (#78). */
export function planDiscardTarget(
	root: string,
	ref: string,
	allowedParents?: ReadonlyArray<string>,
): PlannedDiscardTarget {
	const compete = planCompeteGroupDiscard(root, ref);
	if (compete !== null) {
		const foreign = foreignWorktreeForBranches(compete.ownership.root, compete.branches, compete.ownership.directory);
		if (foreign !== null)
			throw new Error(
				`${foreign[0]} is checked out in ${foreign[1]}, outside ${compete.ownership.directory}; remove that worktree first`,
			);
		const tips = git(compete.ownership.root, [
			"for-each-ref",
			"--format=%(refname:short)=%(objectname)",
			`refs/heads/pancode/compete/${compete.group}/`,
		]);
		return {
			kind: "compete",
			ref,
			plan: compete,
			label: compete.group,
			pin: `${compete.ownership.state}\0${compete.ownership.token}\0${tips}`,
		};
	}
	const task = planTaskLand({ root, ref, mode: "merge", ...(allowedParents ? { allowedParents } : {}) });
	if (!task.worktree) {
		if (!configuredBranchBase(task.root, task.branch))
			throw new Error(
				`${task.branch} has neither a PanCode worktree claim nor branch.${task.branch}.pancode-base config; refusing to discard a branch PanCode did not create`,
			);
		const foreign = foreignWorktreeForBranches(task.root, [task.branch]);
		if (foreign !== null)
			throw new Error(
				`${task.branch} is checked out in ${foreign[1]}, outside PanCode's allowed worktree root; remove that worktree first`,
			);
	}
	if (task.offBranch !== null) throw new Error(task.offBranch);
	const ignoredPaths =
		task.worktree && existsSync(task.worktree.path)
			? run(task.worktree.path, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory"])
					.stdout.split("\n")
					.map((entry) => entry.trim())
					.filter((entry) => entry.length > 0 && entry !== ".pancode" && !entry.startsWith(".pancode/"))
					.sort()
			: [];
	const leftOut = [...task.leftOut.entries()]
		.map(([f, s]) => `${f}=${s}`)
		.sort()
		.join("\0");
	return {
		kind: "task",
		ref,
		plan: task,
		label: task.branch,
		ignoredPaths,
		pin: `${task.tip}\0${task.sourceTree}\0${task.uncommitted}\0${leftOut}\0${ignoredPaths.join("\0")}`,
	};
}

/** Structured task discard so `dispatch discard` separates untouched refusals from partial deletions without string matching. */
export function discardTaskLandResult(plan: TaskLandPlan): DiscardResult {
	if (git(plan.root, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${plan.branch}^{commit}`]) !== plan.tip) {
		return { ok: false, partial: false, reason: `${plan.branch} moved since it was planned; plan again` };
	}
	if (!plan.worktree) {
		try {
			git(plan.root, ["branch", "-D", plan.branch]);
			return { ok: true, summary: `removed ${plan.branch}` };
		} catch (err) {
			return { ok: false, partial: false, reason: firstErrorLine(err) };
		}
	}
	const d = discardTaskWorktree(plan.worktree);
	if (d.outcome === "discarded")
		return {
			ok: true,
			summary: `removed ${plan.branch} and its worktree${d.claimReleased ? " and claim" : "; its claim file could not be removed"}`,
		};
	if (d.outcome === "branch_kept")
		return {
			ok: false,
			partial: true,
			reason: `removed the worktree ${plan.worktree.path} but not ${plan.branch}: ${firstErrorLine(d.error)}`,
		};
	return { ok: false, partial: false, reason: d.outcome === "changed" ? d.detail : firstErrorLine(d.error) };
}

/** Structured compete-group discard mirroring `discardTaskLandResult`. */
export async function discardCompeteResult(plan: CompeteDiscardPlan): Promise<DiscardResult> {
	try {
		await cleanupCompeteGroup(plan.ownership);
		return {
			ok: true,
			summary: `discarded ${plan.group} (${plan.branches.length} ${plan.branches.length === 1 ? "branch" : "branches"}, archived under refs/pancode/compete/)`,
		};
	} catch (err) {
		return { ok: false, partial: true, reason: firstErrorLine(err) };
	}
}

export interface HostLandVerificationCheck {
	check: string;
	notRun?: string;
	unavailable?: {
		executable: string;
		reason: string;
		remedy: string;
	};
}

export interface HostLandVerification {
	status?: string;
	reason?: string | null;
	unavailableCount?: number;
	checks?: ReadonlyArray<HostLandVerificationCheck>;
	/**
	 * True when required or held verification evidence could not be read from telemetry
	 * (missing run scope, corrupt/unreadable record, failed seal, or missing result object).
	 */
	evidenceUnreadable?: boolean;
}

interface RunEnvelopeVerificationHint {
	present: boolean;
	verificationIndicated: boolean;
	latestRetryRunId?: string;
}

function readRunsJsonEntries(stateDir: string): ReadonlyArray<Record<string, unknown>> | null {
	const runsPath = join(stateDir, "runs.json");
	if (!existsSync(runsPath)) return null;
	try {
		const parsed: unknown = JSON.parse(readFileSync(runsPath, "utf8"));
		if (!Array.isArray(parsed)) return null;
		return parsed.filter(
			(entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry),
		);
	} catch {
		return null;
	}
}

function envelopeIndicatesVerification(entry: Record<string, unknown>): boolean {
	if (entry.verificationRequired === true) return true;
	if (entry.outcomeCode === "merge_withheld" || entry.outcomeCode === "host_verification_rejected") return true;
	if (
		typeof entry.outcomeDetail === "string" &&
		/\b(?:host verification unavailable|required host verification|host verification)\b/iu.test(entry.outcomeDetail)
	) {
		return true;
	}
	return false;
}

function readRunEnvelopeHint(stateDir: string, runId: string): RunEnvelopeVerificationHint {
	const entries = readRunsJsonEntries(stateDir);
	if (entries === null) return { present: false, verificationIndicated: false };
	let present = false;
	let verificationIndicated = false;
	let latestAttempt = -1;
	let latestRetryRunId: string | undefined;
	for (const entry of entries) {
		if (entry.id === runId) {
			present = true;
			if (envelopeIndicatesVerification(entry)) verificationIndicated = true;
		}
		const lineage = entry.lineage;
		if (
			typeof entry.id === "string" &&
			SAFE_TASK_RUN_ID.test(entry.id) &&
			typeof lineage === "object" &&
			lineage !== null &&
			!Array.isArray(lineage) &&
			(lineage as { rootRunId?: unknown }).rootRunId === runId
		) {
			const attempt =
				typeof (lineage as { attempt?: unknown }).attempt === "number" ? (lineage as { attempt: number }).attempt : 0;
			if (attempt >= latestAttempt) {
				latestAttempt = attempt;
				latestRetryRunId = entry.id;
			}
		}
	}
	return {
		present,
		verificationIndicated,
		...(latestRetryRunId !== undefined ? { latestRetryRunId } : {}),
	};
}

/**
 * Resolve the actual settled attempt `runId` that produced a kept task worktree.
 * Retries reuse the original worktree with a fresh attempt `runId`, so the claim's `settledRunId`
 * (or, when the claim was released, the latest retry row under `runs.json`) takes precedence over
 * the branch's original `runId`.
 */
export function resolveSettledAttemptRunId(
	root: string,
	branchRunId: string,
	stateDir: string = pancodeStateDir(),
	settlement?: TaskWorktreeSettlement | null,
): string {
	const resolvedSettlement = settlement === undefined ? taskWorktreeSettlement(root, branchRunId) : settlement;
	if (resolvedSettlement?.settledRunId !== undefined && SAFE_TASK_RUN_ID.test(resolvedSettlement.settledRunId)) {
		return resolvedSettlement.settledRunId;
	}
	const hint = readRunEnvelopeHint(stateDir, branchRunId);
	if (hint.latestRetryRunId !== undefined) return hint.latestRetryRunId;
	return branchRunId;
}

/**
 * Read a finished run's stored host-verification record from telemetry so every landing path
 * (`dispatch land` and `pancode fleet land --yes`) enforces the unavailable-toolchain refusal
 * and fails closed whenever required or held verification evidence cannot be read.
 */
export function storedHostVerificationForRun(
	runId: string,
	stateDir: string = pancodeStateDir(),
	settlement?: TaskWorktreeSettlement | null,
): HostLandVerification | undefined {
	const claimRequired = settlement?.verificationRequired === true;
	const claimHeld = settlement?.verificationHold === true;
	const envelopeHint = readRunEnvelopeHint(stateDir, runId);
	const verificationRequiredOrHeld = claimRequired || claimHeld || envelopeHint.verificationIndicated;

	let record: ReturnType<typeof readRunRecord>;
	try {
		record = readRunRecord(stateDir, runId);
	} catch (error) {
		return {
			status: "unreadable",
			evidenceUnreadable: true,
			reason: `host verification telemetry for run ${runId} could not be read (${firstErrorLine(error) || "unreadable run record"})`,
			checks: [],
		};
	}

	if (record === null) {
		if (claimHeld) {
			return {
				status: "unavailable",
				evidenceUnreadable: true,
				reason:
					settlement?.verificationHoldReason ??
					`worktree claim records a host-verification hold for run ${runId}, but its telemetry record is missing`,
				checks: [],
			};
		}
		if (verificationRequiredOrHeld) {
			return {
				status: "unreadable",
				evidenceUnreadable: true,
				reason: `required host verification evidence for run ${runId} is missing from telemetry`,
				checks: [],
			};
		}
		if (existsSync(telemetryRunDirectory(stateDir, runId))) {
			return {
				status: "unreadable",
				evidenceUnreadable: true,
				reason: `host verification telemetry directory for run ${runId} exists but could not be read`,
				checks: [],
			};
		}
		return undefined;
	}

	const settledHost = record.settled?.hostVerification ?? null;
	const resultHost = record.result?.state === "resolved" ? record.result.value.hostVerification : null;
	const hasStoredHost = settledHost !== null || resultHost !== null;

	if (record.seal?.status === "failed" && (verificationRequiredOrHeld || hasStoredHost)) {
		return {
			status: "unreadable",
			evidenceUnreadable: true,
			reason: `telemetry seal verification failed for run ${runId}, so required host verification evidence cannot be trusted`,
			checks: [],
		};
	}

	if (record.settled === null) {
		if (verificationRequiredOrHeld) {
			return {
				status: "unreadable",
				evidenceUnreadable: true,
				reason: `run ${runId} has no settled telemetry record to confirm required host verification`,
				checks: [],
			};
		}
		return undefined;
	}

	if (!hasStoredHost) {
		if (claimHeld) {
			return {
				status: "unavailable",
				evidenceUnreadable: true,
				reason:
					settlement?.verificationHoldReason ??
					`worktree claim records a host-verification hold for run ${runId}, but stored telemetry has no host verification record`,
				checks: [],
			};
		}
		if (verificationRequiredOrHeld) {
			return {
				status: "unreadable",
				evidenceUnreadable: true,
				reason: `required host verification evidence for run ${runId} is absent from settled telemetry`,
				checks: [],
			};
		}
		return undefined;
	}

	const checks = (resultHost?.checks ?? []).map((check) => ({
		check: check.check,
		...(check.notRun !== undefined ? { notRun: check.notRun } : {}),
		...(check.unavailable !== undefined ? { unavailable: { ...check.unavailable } } : {}),
	}));
	const status =
		settledHost?.status ?? (checks.some((check) => check.notRun === "unavailable") ? "unavailable" : "skipped");
	const unavailableCount = settledHost?.unavailable;

	if (claimHeld && status !== "verified") {
		return {
			status: "unavailable",
			...(resultHost?.reason != null
				? { reason: resultHost.reason }
				: settlement?.verificationHoldReason !== undefined
					? { reason: settlement.verificationHoldReason }
					: {}),
			...(unavailableCount !== undefined ? { unavailableCount } : {}),
			checks,
		};
	}

	if (
		record.result?.state === "missing" &&
		verificationRequiredOrHeld &&
		(status !== "verified" || record.seal?.status !== "verified") &&
		status !== "unavailable" &&
		(unavailableCount ?? 0) === 0
	) {
		return {
			status: "unreadable",
			evidenceUnreadable: true,
			reason: `run result object for run ${runId} is missing, so required host verification details could not be read`,
			checks: [],
		};
	}

	return {
		status,
		...(resultHost?.reason != null ? { reason: resultHost.reason } : {}),
		...(unavailableCount !== undefined ? { unavailableCount } : {}),
		checks,
	};
}

/**
 * Refusal wording when a kept branch's stored host verification has unavailable required checks
 * or unreadable/missing verification evidence when verification was required/held.
 * Returns null when verification was genuinely unconfigured or passed without unavailability.
 */
export function hostVerificationLandRefusal(
	branch: string,
	hostVerification: HostLandVerification | null | undefined,
): string | null {
	if (hostVerification === null || hostVerification === undefined) return null;
	if (hostVerification.evidenceUnreadable === true || hostVerification.status === "unreadable") {
		const reason = hostVerification.reason?.trim();
		return `${branch} cannot land because required host verification evidence could not be read${reason ? `: ${reason}` : ""}; restore telemetry or rerun verification first`;
	}
	const unavailableChecks = (hostVerification.checks ?? []).filter((check) => check.notRun === "unavailable");
	const hasUnavailable =
		hostVerification.status === "unavailable" ||
		(hostVerification.unavailableCount ?? 0) > 0 ||
		unavailableChecks.length > 0;
	if (!hasUnavailable) return null;
	if (unavailableChecks.length > 0) {
		const listed = unavailableChecks
			.slice(0, 3)
			.map((check) =>
				check.unavailable !== undefined
					? `'${check.check}' (${check.unavailable.executable}: ${check.unavailable.reason}. ${check.unavailable.remedy})`
					: `'${check.check}' (required toolchain is unavailable)`,
			)
			.join("; ");
		const more = unavailableChecks.length > 3 ? `; and ${unavailableChecks.length - 3} more` : "";
		return `${branch} cannot land because required host verification could not run: ${listed}${more}`;
	}
	const reason = hostVerification.reason?.trim();
	return `${branch} cannot land because required host verification could not run${reason ? `: ${reason}` : " (required toolchain is unavailable)"}; install the required toolchain and rerun verification first`;
}

/**
 * The checks a Land the host carries out for the operator runs: every refusal
 * `fleet land` makes, unavailable required host verification, work no commit
 * accounts for, and the protected paths no merge ever lands, read on the branch
 * and on the exact tree that would land. Null when the plan may land.
 */
export function hostLandRefusal(
	plan: TaskLandPlan,
	protectedPaths: ReadonlyArray<string>,
	hostVerification?: HostLandVerification | null,
): string | null {
	const verificationRefusal = hostVerificationLandRefusal(plan.branch, hostVerification);
	if (verificationRefusal !== null) return verificationRefusal;
	if (plan.refusal !== null) return plan.refusal;
	if (plan.uncommitted > 0)
		return `its worktree holds ${plan.uncommitted} uncommitted ${plan.uncommitted === 1 ? "path" : "paths"} no commit accounts for; commit or remove them first`;
	const blocked = [
		...new Set([
			...protectedPathsChangedByWorktreeBranch(plan.root, plan.tip, protectedPaths),
			...protectedPathsChangedBetween(plan.root, plan.destinationHead, plan.tree, protectedPaths),
		]),
	]
		.sort()
		.map((path) => relative(plan.root, path) || path);
	if (blocked.length === 0) return null;
	return `${plan.branch} changes protected ${blocked.length === 1 ? "path" : "paths"} ${blocked.join(", ")}, which a merge never lands`;
}

/** What a Land card showed: the branch tip, and the destination branch and its head the operator agreed to. */
interface LandCardPin {
	tip: string;
	destination: string;
	destinationHead: string;
}

export function landCardPin(plan: TaskLandPlan): LandCardPin {
	return { tip: plan.tip, destination: plan.destination, destinationHead: plan.destinationHead };
}

/** The pin for a held branch's card, read when the card names its destination; null when Git cannot say. */
export function heldLandCardPin(root: string, tip: string): LandCardPin | null {
	const head = run(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	if (head.status !== 0) return null;
	return { tip, destination: mergeDestination(root), destinationHead: head.stdout.trim() };
}

/** Why `plan` is no longer what the card showed, or null when it still is. */
export function landCardPinDrift(plan: TaskLandPlan, shown: LandCardPin): string | null {
	if (plan.tip !== shown.tip)
		return `${plan.branch} moved from ${shown.tip.slice(0, 9)} to ${plan.tip.slice(0, 9)} after the card showed it`;
	if (plan.destination !== shown.destination)
		return `the checkout is on ${plan.destination}, not ${shown.destination} the card showed`;
	if (plan.destinationHead !== shown.destinationHead)
		return `${plan.destination} moved from ${shown.destinationHead.slice(0, 9)} to ${plan.destinationHead.slice(0, 9)} after the card showed it`;
	return null;
}

/**
 * Land a branch the merge gate held, for the operator who chose Land on its
 * card: fleet land's plan, checks and landing, pinned to the worktree, branch
 * tip and destination the card showed. Anything the card did not show (a
 * changed worktree, a moved tip, another destination) refuses rather than
 * lands. The caller settles the run's claim first, since a live claim reads as
 * a running task, and removes the worktree when it seals the receipt, so this
 * keeps it.
 */
export async function landHeldTaskBranch(input: {
	worktree: TaskWorktree;
	preview: TaskWorktreePreview;
	shown: LandCardPin;
	protectedPaths: ReadonlyArray<string>;
	hostVerification?: HostLandVerification | null;
	agentId?: string;
}): Promise<{ landed: string | null; destination: string }> {
	const drift = taskWorktreeChangedSincePreview(input.worktree, input.preview);
	if (drift !== null) throw new Error(`task worktree ${input.worktree.runId} ${drift} since the card showed it`);
	const plan = planTaskLand({
		root: input.worktree.root,
		ref: input.worktree.runId,
		mode: "merge",
		...(input.worktree.parent !== undefined ? { allowedParents: [input.worktree.parent] } : {}),
		...(input.hostVerification !== undefined ? { hostVerification: input.hostVerification } : {}),
	});
	if (plan.worktree === null) throw new Error(`the claim of task ${plan.runId} could not be read`);
	const moved = landCardPinDrift(plan, input.shown);
	if (moved !== null) throw new Error(moved);
	const refusal = hostLandRefusal(plan, input.protectedPaths, input.hostVerification);
	if (refusal !== null) throw new Error(refusal);
	return {
		landed: (
			await executeTaskLand(plan, {
				keep: true,
				...(input.agentId !== undefined ? { agentId: input.agentId } : {}),
				...(input.hostVerification !== undefined ? { hostVerification: input.hostVerification } : {}),
			})
		).landed,
		destination: plan.destination,
	};
}

interface LandableTask {
	runId: string;
	branch: string;
	/** `branch only` is a task branch whose claim was released. */
	state: TaskWorktreeState | "branch only";
	commits: number | null;
	worktreePresent: boolean;
	reason: string;
}

/** Task branches a finished run left behind, with or without their claims. */
export function listLandableTasks(root: string, allowedParents?: ReadonlyArray<string>): LandableTask[] {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const count = (base: string, branch: string): number | null => {
		const value = Number.parseInt(run(top, ["rev-list", "--count", `${base}..refs/heads/${branch}`]).stdout, 10);
		return Number.isSafeInteger(value) ? value : null;
	};
	const kept = listPreservedTaskWorktrees(top, allowedParents).filter((entry) => !entry.stale);
	const out: LandableTask[] = kept.map((entry) => ({
		runId: entry.runId,
		branch: entry.branch,
		state: entry.state,
		commits: count(entry.base, entry.branch),
		worktreePresent: existsSync(entry.path),
		reason: entry.reason,
	}));
	const claimed = new Set(kept.map((entry) => entry.branch));
	for (const branch of git(top, ["for-each-ref", "--format=%(refname:short)", "refs/heads/pancode/task/"])
		.split("\n")
		.filter((name) => name.length > 0 && !claimed.has(name))) {
		const runId = branch.slice("pancode/task/".length);
		// A live run's claim is not listed as kept; its branch is not landable either.
		if (!SAFE_TASK_RUN_ID.test(runId) || loadKeptTaskWorktree(top, runId, allowedParents)?.kind === "running") continue;
		const base = configuredBranchBase(top, branch) ?? run(top, ["merge-base", "HEAD", branch]).stdout.trim();
		out.push({
			runId,
			branch,
			state: "branch only",
			commits: base.length > 0 ? count(base, branch) : null,
			worktreePresent: false,
			reason: "its claim was released and the branch kept",
		});
	}
	return out;
}
