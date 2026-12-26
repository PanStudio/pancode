// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ChildProcess } from "node:child_process";
import { gitExecFile, gitExecFileSync } from "../../../core/internal-git-run.js";

const TIMEOUT_MS = 1000;
/**
 * A gate question that ran out its first second is asked once more with this much room. Under load the one-second probe
 * timed out and the launchpad said `No Git repository` for a real repository: a timeout is not an answer.
 */
const GATE_RETRY_TIMEOUT_MS = 5000;
/** The most room the polled `git status` grows to after it ran out of time. */
const STATUS_MAX_TIMEOUT_MS = 8000;
/**
 * Room the polled `git status` gets, per workspace. In a large repository status can need more than a second; the
 * footer polls every five seconds, so a fixed budget killed it and started it over on every tick and never learned
 * the dirty state. Each timeout doubles the room up to the cap; an answer keeps the room it needed.
 */
const statusTimeouts = new Map<string, number>();

/** The status budget after one probe: doubled, up to the cap, when it ran out of time; unchanged otherwise. */
function nextStatusTimeout(current: number, ranOut: boolean): number {
	return ranOut ? Math.min(current * 2, STATUS_MAX_TIMEOUT_MS) : current;
}

/**
 * The footer polls every five seconds, and each Git subprocess is a fork of the whole session: 7 ms at 500 MB of
 * resident memory, on the event loop. Whether the workspace is a work tree, whether it is ignored, and its remote
 * rarely change, so a positive answer stands this long and a poll in between asks only for the status, which names
 * the branch too: one fork instead of four.
 */
const SETTLED_FACTS_MS = 60_000;
const settledFacts = new Map<string, { at: number; remoteUrl: string | null }>();

const BRANCH_HEAD = "# branch.head ";

/** What one `git status` tells: all of it null when it ran out of time. */
type StatusFacts = Pick<GitStatusProbeResult, "dirty" | "ahead" | "behind" | "changedFiles">;

/** The branch as `rev-parse --abbrev-ref HEAD` names it, `HEAD` while detached and none before the first commit. */
async function branchAndStatusAsync(cwd: string): Promise<{ branch: GateAnswer; facts: StatusFacts }> {
	const timeout = statusTimeouts.get(cwd) ?? TIMEOUT_MS;
	const answer = await askGit(cwd, ["status", "--porcelain=v2", "--branch", "--", "."], timeout);
	statusTimeouts.set(cwd, nextStatusTimeout(timeout, answer.timedOut));
	const [oid = "", head = "", ...changes] = (answer.out ?? "").split("\n");
	// A status that ran out of time says nothing about the branch, which Git names at once.
	if (!head.startsWith(BRANCH_HEAD))
		return {
			branch: await gateAsync(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
			facts: { dirty: null, ahead: null, behind: null, changedFiles: null },
		};
	const name = head.slice(BRANCH_HEAD.length);
	return {
		branch: { out: oid.endsWith(" (initial)") ? null : name === "(detached)" ? "HEAD" : name, timedOut: false },
		facts: {
			dirty: changes.some((line) => !line.startsWith("# ")),
			...aheadBehindFrom(
				/^# branch\.ab \+(\d+) -(\d+)$/mu
					.exec(answer.out ?? "")
					?.slice(1)
					.join(" ") ?? null,
			),
			// Untracked files are not counted: a new folder is one line here, however many files it holds.
			changedFiles: changes.filter((line) => /^[12u] /u.test(line)).length,
		},
	};
}

export interface GitProbeResult {
	isGit: boolean;
	branch: string | null;
	dirty: boolean | null;
	ahead: number | null;
	behind: number | null;
	recentCommits: ReadonlyArray<{ sha: string; subject: string }>;
	remoteUrl: string | null;
	/** HEAD names no branch (a tag checkout, a rebase in progress): the commit it sits on, abbreviated. */
	detachedAt?: string;
	/** Git did not answer whether this is a repository in time, so that is unknown rather than no. */
	undetermined?: true;
	/** Git confirmed cwd is outside any work tree (not a git-ignored directory inside a repository). */
	outsideWorkTree?: true;
}

/**
 * The subset a live status surface actually paints, all of it from one `git status`. Recent commits would cost one more
 * subprocess per probe and are only read by the workspace context tool, which probes once at session bind.
 */
export interface GitStatusProbeResult {
	isGit: boolean;
	branch: string | null;
	dirty: boolean | null;
	ahead: number | null;
	behind: number | null;
	/** Tracked files that differ from HEAD. */
	changedFiles: number | null;
	remoteUrl: string | null;
	/** HEAD names no branch (a tag checkout, a rebase in progress): the commit it sits on, abbreviated. */
	detachedAt?: string;
	/** Git did not answer whether this is a repository in time, so that is unknown rather than no. */
	undetermined?: true;
	/** Git confirmed cwd is outside any work tree (not a git-ignored directory inside a repository). */
	outsideWorkTree?: true;
}

const EMPTY_PROBE: GitProbeResult = {
	isGit: false,
	branch: null,
	dirty: null,
	ahead: null,
	behind: null,
	recentCommits: [],
	remoteUrl: null,
};

const EMPTY_STATUS_PROBE: GitStatusProbeResult = {
	isGit: false,
	branch: null,
	dirty: null,
	ahead: null,
	behind: null,
	changedFiles: null,
	remoteUrl: null,
};
const OUTSIDE_WORK_TREE_PROBE: GitProbeResult = { ...EMPTY_PROBE, outsideWorkTree: true };
const OUTSIDE_WORK_TREE_STATUS_PROBE: GitStatusProbeResult = { ...EMPTY_STATUS_PROBE, outsideWorkTree: true };
const UNDETERMINED_PROBE: GitProbeResult = { ...EMPTY_PROBE, undetermined: true };
const UNDETERMINED_STATUS_PROBE: GitStatusProbeResult = { ...EMPTY_STATUS_PROBE, undetermined: true };

/**
 * What a gate question got back: Git's answer, or nothing because it ran out of time. `printed` is what Git wrote
 * before it exited, whatever its status, for the one question that reads a failure's output.
 */
type GateAnswer = { out: string | null; timedOut: boolean; printed?: string };

/**
 * Whether Git gave no answer at all: it ran out of time, or the process could not start (`EAGAIN`, `EMFILE`, `ENOMEM`
 * under load carry a string code, where Git's own refusal carries its numeric exit status). Either is unknown, never no:
 * a spawn that failed under load left the footer reading `no Git branch` in a real repository.
 */
function timedOut(err: unknown): boolean {
	const error = err as { killed?: boolean; code?: unknown; signal?: unknown } | null;
	return (
		error?.killed === true ||
		error?.code === "ETIMEDOUT" ||
		error?.signal === "SIGTERM" ||
		(typeof error?.code === "string" && error.code !== "ENOENT")
	);
}

function gateSync(cwd: string, args: string[]): GateAnswer {
	for (const timeout of [TIMEOUT_MS, GATE_RETRY_TIMEOUT_MS]) {
		try {
			const out = gitExecFileSync(args, { cwd, timeout, stdio: ["ignore", "pipe", "ignore"] });
			return { out: out.toString().trim(), timedOut: false };
		} catch (err) {
			if (!timedOut(err)) return { out: null, timedOut: false };
		}
	}
	return { out: null, timedOut: true };
}

/**
 * One Git question off the loop, with PanCode's own timer instead of `execFile`'s. When the event loop stalls past the
 * timeout (a busy launch, a long synchronous render), `execFile` fires its timer after Git already exited, destroys
 * stdout unread, and then reports success with empty output: `rev-parse --is-inside-work-tree` answered `""`, the
 * probe read that as no repository, and session bind kept it. Here the timer only signals the child; output is never
 * cut, so an exit Git finished on its own keeps every byte, and a child that the timer actually stopped is unknown.
 */
function askGit(cwd: string, args: string[], timeout: number): Promise<GateAnswer> {
	return new Promise((resolve) => {
		let stopped = false;
		let child: ChildProcess;
		try {
			child = gitExecFile(args, { cwd, encoding: "utf8" }, (err, stdout) => {
				clearTimeout(timer);
				if (err === null) {
					resolve({ out: stdout.trim(), timedOut: false });
					return;
				}
				resolve({
					out: null,
					timedOut: (stopped && err.signal !== null) || timedOut(err),
					printed: typeof stdout === "string" ? stdout.trim() : "",
				});
			});
		} catch {
			resolve({ out: null, timedOut: false });
			return;
		}
		const timer = setTimeout(() => {
			stopped = child.exitCode === null && child.signalCode === null;
			if (stopped) child.kill("SIGTERM");
		}, timeout);
	});
}

async function gateAsync(cwd: string, args: string[]): Promise<GateAnswer> {
	for (const timeout of [TIMEOUT_MS, GATE_RETRY_TIMEOUT_MS]) {
		const answer = await askGit(cwd, args, timeout);
		if (!answer.timedOut) return answer;
	}
	return { out: null, timedOut: true };
}

function gitOk(cwd: string, args: string[]): string | null {
	try {
		const out = gitExecFileSync(args, {
			cwd,
			timeout: TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return out.toString().trim();
	} catch {
		return null;
	}
}

async function gitOkAsync(cwd: string, args: string[]): Promise<string | null> {
	return (await askGit(cwd, args, TIMEOUT_MS)).out;
}

function normalizeRemote(url: string): string {
	let out = url.trim();
	if (out.endsWith(".git")) out = out.slice(0, -4);
	const sshMatch = /^git@([^:]+):(.+)$/.exec(out);
	if (sshMatch) {
		const [, host, path] = sshMatch;
		return `https://${host}/${path}`;
	}
	return out;
}

function branchFrom(raw: string | null): string | null {
	return raw && raw !== "HEAD" ? raw : null;
}

/**
 * `rev-parse --abbrev-ref HEAD` answers `HEAD` when no branch is checked out. The footer said `no Git branch` then, so
 * a tag checked out during release qualification read as a checkout without Git while the session's context still
 * named the branch it had bound on.
 */
const DETACHED_SHA_ARGS = ["rev-parse", "--short", "HEAD"];

function detachedFrom(raw: string | null): { detachedAt: string } | Record<string, never> {
	return raw ? { detachedAt: raw } : {};
}

function dirtyFrom(status: string | null): boolean | null {
	return status === null ? null : status.length > 0;
}

function aheadBehindFrom(raw: string | null): { ahead: number | null; behind: number | null } {
	if (!raw) return { ahead: null, behind: null };
	const parts = raw.split(/\s+/);
	const a = Number.parseInt(parts[0] ?? "", 10);
	const b = Number.parseInt(parts[1] ?? "", 10);
	return { ahead: Number.isFinite(a) ? a : null, behind: Number.isFinite(b) ? b : null };
}

function recentCommitsFrom(log: string | null): ReadonlyArray<{ sha: string; subject: string }> {
	if (!log) return [];
	return log
		.split("\n")
		.map((line) => {
			const tab = line.indexOf("\t");
			if (tab < 0) return null;
			return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
		})
		.filter((commit): commit is { sha: string; subject: string } => commit !== null);
}

function remoteFrom(raw: string | null): string | null {
	return raw ? normalizeRemote(raw) : null;
}

export function probeGit(cwd: string): GitProbeResult {
	const inside = gateSync(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside.timedOut) return UNDETERMINED_PROBE;
	if (inside.out !== "true") return OUTSIDE_WORK_TREE_PROBE;
	const ignored = gateSync(cwd, ["check-ignore", "--quiet", "--", "."]);
	if (ignored.timedOut) return UNDETERMINED_PROBE;
	if (ignored.out !== null) return EMPTY_PROBE;
	const asked = gateSync(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
	if (asked.timedOut) return UNDETERMINED_PROBE;
	const branch = branchFrom(asked.out);
	const detached = asked.out === "HEAD" ? detachedFrom(gitOk(cwd, DETACHED_SHA_ARGS)) : {};
	const dirty = dirtyFrom(gitOk(cwd, ["status", "--porcelain", "--", "."]));
	const { ahead, behind } = aheadBehindFrom(gitOk(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]));
	const recentCommits = recentCommitsFrom(gitOk(cwd, ["log", "-5", "--format=%H%x09%s", "--", "."]));
	const remoteUrl = remoteFrom(gitOk(cwd, ["remote", "get-url", "origin"]));
	return { isGit: true, branch, dirty, ahead, behind, recentCommits, remoteUrl, ...detached };
}

/**
 * Whether the workspace is inside a work tree and, in the same launch, what HEAD names. Git prints the first answer
 * before it tries the second, so a repository with no commit yet exits 128 having printed `true`: inside, no branch.
 */
const WORK_TREE_AND_BRANCH_ARGS = ["rev-parse", "--is-inside-work-tree", "--abbrev-ref", "HEAD"];

/** Null outside a work tree (no repository, a bare one, inside `.git`); else the branch line, null when HEAD has none. */
function workTreeAndBranch(answer: GateAnswer): { branch: string | null } | null {
	const lines = (answer.out ?? answer.printed ?? "").split("\n");
	if (lines[0]?.trim() !== "true") return null;
	return { branch: answer.out === null ? null : (lines[1]?.trim() ?? null) };
}

/**
 * The full probe without blocking the event loop. One launch answers whether
 * the workspace is inside a work tree and its branch; then whether it is ignored
 * and the other four facts are independent and run concurrently. An ignored
 * workspace (rare) discards the facts; every other one saves two launches' worth
 * of round trips on the session prompt's path.
 */
export async function probeGitAsync(cwd: string): Promise<GitProbeResult> {
	const asked = await gateAsync(cwd, WORK_TREE_AND_BRANCH_ARGS);
	if (asked.timedOut) return UNDETERMINED_PROBE;
	const head = workTreeAndBranch(asked);
	if (head === null) return OUTSIDE_WORK_TREE_PROBE;
	const [ignored, status, aheadBehindRaw, log, remoteRaw] = await Promise.all([
		gateAsync(cwd, ["check-ignore", "--quiet", "--", "."]),
		gitOkAsync(cwd, ["status", "--porcelain", "--", "."]),
		gitOkAsync(cwd, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]),
		gitOkAsync(cwd, ["log", "-5", "--format=%H%x09%s", "--", "."]),
		gitOkAsync(cwd, ["remote", "get-url", "origin"]),
	]);
	if (ignored.timedOut) return UNDETERMINED_PROBE;
	if (ignored.out !== null) return EMPTY_PROBE;
	const detached = head.branch === "HEAD" ? detachedFrom(await gitOkAsync(cwd, DETACHED_SHA_ARGS)) : {};
	const { ahead, behind } = aheadBehindFrom(aheadBehindRaw);
	return {
		isGit: true,
		branch: branchFrom(head.branch),
		dirty: dirtyFrom(status),
		ahead,
		behind,
		recentCommits: recentCommitsFrom(log),
		remoteUrl: remoteFrom(remoteRaw),
		...detached,
	};
}

/**
 * Branch, status and remote only. After the work-tree and ignored-workspace
 * gates, the three fact probes run concurrently and off the loop. This is what
 * the interactive footer polls and re-reads at the end of every turn.
 */
export async function probeGitStatusAsync(cwd: string): Promise<GitStatusProbeResult> {
	const kept = settledFacts.get(cwd);
	const settled = kept !== undefined && performance.now() - kept.at < SETTLED_FACTS_MS ? kept : null;
	if (settled === null) {
		settledFacts.delete(cwd);
		const inside = await gateAsync(cwd, ["rev-parse", "--is-inside-work-tree"]);
		if (inside.timedOut) return UNDETERMINED_STATUS_PROBE;
		if (inside.out !== "true") return OUTSIDE_WORK_TREE_STATUS_PROBE;
		const ignored = await gateAsync(cwd, ["check-ignore", "--quiet", "--", "."]);
		if (ignored.timedOut) return UNDETERMINED_STATUS_PROBE;
		if (ignored.out !== null) return EMPTY_STATUS_PROBE;
	}
	const [{ branch, facts }, remoteRaw] = await Promise.all([
		branchAndStatusAsync(cwd),
		settled === null ? gitOkAsync(cwd, ["remote", "get-url", "origin"]) : null,
	]);
	if (branch.timedOut) return UNDETERMINED_STATUS_PROBE;
	if (settled !== null && branch.out === null) {
		// Git no longer names a branch here, which is also what a removed repository looks like: ask in full.
		settledFacts.delete(cwd);
		return probeGitStatusAsync(cwd);
	}
	const remoteUrl = settled === null ? remoteFrom(remoteRaw) : settled.remoteUrl;
	// Only a repository that answered is kept; "no repository" is asked again every time.
	if (settled === null && branch.out !== null) settledFacts.set(cwd, { at: performance.now(), remoteUrl });
	const detached = branch.out === "HEAD" ? detachedFrom(await gitOkAsync(cwd, DETACHED_SHA_ARGS)) : {};
	return {
		isGit: true,
		branch: branchFrom(branch.out),
		...facts,
		remoteUrl,
		...detached,
	};
}

export interface GitChanges {
	files: number;
	insertions: number;
	deletions: number;
}

/**
 * Working-tree changes against HEAD as `git diff --shortstat` counts them.
 * Null outside a work tree or when Git fails, never zeros: an unknown is not
 * an empty diff.
 */
export async function probeGitChangesAsync(cwd: string): Promise<GitChanges | null> {
	const inside = await gitOkAsync(cwd, ["rev-parse", "--is-inside-work-tree"]);
	if (inside !== "true") return null;
	const stat = await gitOkAsync(cwd, ["diff", "--shortstat", "HEAD", "--", "."]);
	if (stat === null) return null;
	const read = (pattern: RegExp): number => {
		const match = pattern.exec(stat);
		return match?.[1] ? Number.parseInt(match[1], 10) : 0;
	};
	return {
		files: read(/(\d+) files? changed/u),
		insertions: read(/(\d+) insertions?/u),
		deletions: read(/(\d+) deletions?/u),
	};
}
