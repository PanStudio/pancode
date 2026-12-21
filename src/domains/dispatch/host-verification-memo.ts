// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import { snapshotTree } from "../../tools/task-land.js";
import { PLAYBOOK_COMMAND_BASE_ENV, type PlaybookCommand } from "../agents/playbook-commands.js";
import { readVerifiedRun } from "../telemetry/run-record.js";
import type { RunHostVerificationCheck } from "./types.js";
import { captureWorkspaceSnapshot, checkOutputPaths } from "./write-boundary.js";

// Earlier passes could name the checkout from before the slot wait (#18).
const MEMO_VERSION = 4;

interface MemoEntry {
	key: string;
	runId: string;
	check: RunHostVerificationCheck;
}

interface MemoFile {
	version: typeof MEMO_VERSION;
	entries: MemoEntry[];
}

function repositoryRoot(cwd: string): string {
	return gitExecFileSync(["-C", cwd, "rev-parse", "--show-toplevel"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
	}).trim();
}

function listFiles(root: string, ...args: string[]): string {
	return gitExecFileSync(["-C", root, "ls-files", ...args], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
		maxBuffer: 64 * 1024 * 1024,
	});
}

/** Untracked files git does not ignore under `root`; undefined when git cannot list them. */
function untrackedPaths(root: string): Set<string> | undefined {
	try {
		const listed = listFiles(root, "--others", "--exclude-standard", "-z");
		return new Set(listed.split("\0").filter((entry) => entry.length > 0));
	} catch {
		return undefined;
	}
}

/** The untracked bytes a check's tree may hash; a workspace snapshot leaves out a file above the same size. */
const MAX_UNTRACKED_BYTES = 16 * 1024 * 1024;

/**
 * The tree id of what a checkout holds, untracked files included, written outside the repository's object store since
 * those may be secrets. Undefined when it could not name what the check read: too many untracked bytes, a file git was
 * told not to compare (assume-unchanged, skip-worktree), or a git failure.
 */
function contentTree(root: string, head: string, untracked: ReadonlySet<string>): string | undefined {
	try {
		if (/^[a-zS] /mu.test(listFiles(root, "-v"))) return undefined;
		const paths = [...untracked].map((path) => join(root, path));
		if (paths.reduce((bytes, path) => bytes + lstatSync(path).size, 0) > MAX_UNTRACKED_BYTES) return undefined;
		return snapshotTree(root, head, paths, true);
	} catch {
		return undefined;
	}
}

/**
 * The checkout a check judged: its root, HEAD, a digest of HEAD plus working-tree content, and how many untracked
 * files it held, which HEAD alone does not name. `withContent` adds the Git tree id of all of it (#105).
 */
export function checkedTree(cwd: string, withContent = false) {
	try {
		const snapshot = captureWorkspaceSnapshot(repositoryRoot(cwd));
		const fingerprint = sha256Hex(
			JSON.stringify({
				head: snapshot.head,
				entries: [...snapshot.entries.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
			}),
		);
		const untracked = untrackedPaths(snapshot.root);
		const content = withContent && untracked ? contentTree(snapshot.root, snapshot.head, untracked) : undefined;
		const tree = {
			root: snapshot.root,
			head: snapshot.head,
			fingerprint,
			...(untracked !== undefined ? { untracked: untracked.size } : {}),
			...(content !== undefined ? { content } : {}),
		};
		return { tree, snapshot, untracked };
	} catch {
		return null;
	}
}

function memoPath(stateDir: string): string {
	return join(stateDir, "dispatch-verification-memo.json");
}

export function readMemo(stateDir: string): MemoFile {
	const target = memoPath(stateDir);
	if (!existsSync(target)) return { version: MEMO_VERSION, entries: [] };
	try {
		const parsed = JSON.parse(readFileSync(target, "utf8")) as MemoFile;
		if (parsed.version === MEMO_VERSION && Array.isArray(parsed.entries)) return parsed;
	} catch {
		// A damaged cache is a miss. Receipts remain the authoritative evidence.
	}
	return { version: MEMO_VERSION, entries: [] };
}

function writeMemo(stateDir: string, memo: MemoFile): void {
	safeResourceWrite(memoPath(stateDir), JSON.stringify(memo, null, 2), { encoding: "utf8", durable: false });
}

export function storeMemoEntry(stateDir: string, entry: MemoEntry): void {
	const target = memoPath(stateDir);
	withStateFileLockSync(target, () => {
		const memo = readMemo(stateDir);
		memo.entries = [entry, ...memo.entries.filter((candidate) => candidate.key !== entry.key)].slice(0, 512);
		writeMemo(stateDir, memo);
	});
}

/** Caches a check leaves behind that hold no source: Python bytecode, test and linter caches, coverage data. */
const DERIVED_CACHE =
	/(?:^|\/)(?:__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.cache)\/|(?:^|\/)(?:\.coverage(?:\.[^/]*)?|\.eslintcache)$/u;

/** The repository-relative paths inside `root` that the argv names as a `--flag=path` value. */
function argvOutputPaths(argv: ReadonlyArray<string>, cwd: string, root: string): Set<string> {
	const paths = new Set<string>();
	for (const arg of argv) {
		const value = /^--[\w-]+=(.+)$/u.exec(arg)?.[1];
		if (value === undefined) continue;
		const rel = relative(root, resolve(cwd, value));
		if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
			paths.add(rel.split(sep).join("/"));
	}
	return paths;
}

/**
 * Whether every change a passing check made to its checkout is an untracked file that its own argv names as a
 * `--flag=path` value (`--junitxml=report.xml`) or a derived cache. Any other change, a new file included, may be
 * source the verdict never saw, so the pass is stale (#18).
 */
export function checkOnlyWroteOutputs(
	argv: ReadonlyArray<string>,
	cwd: string,
	before: NonNullable<ReturnType<typeof checkedTree>>,
	after: NonNullable<ReturnType<typeof checkedTree>>,
): boolean {
	const named = argvOutputPaths(argv, realpathSync(cwd), before.tree.root);
	const output = (path: string) => after.untracked?.has(path) === true && (named.has(path) || DERIVED_CACHE.test(path));
	const changed = checkOutputPaths(
		before.snapshot,
		after.snapshot,
		(path) => before.untracked?.has(path) === true && output(path),
	);
	return changed?.every(output) === true;
}

/**
 * Whether a memo entry's evidence run sealed an execution of this very check on this tree (D3-2). The memo file is
 * plain state any writer of the state directory can edit, so a hit counts only when `runId` names a run whose seal
 * verifies and whose sealed checks hold this check (same id, argv, cwd and tree fingerprint) passing with exit 0, run
 * there rather than reused. A forged or dangling entry, or one whose run has not sealed yet, is a miss and the check
 * runs.
 */
export function memoEvidenceSealed(stateDir: string, entry: MemoEntry, check: string, fingerprint: string): boolean {
	let run: ReturnType<typeof readVerifiedRun>;
	try {
		run = readVerifiedRun(stateDir, entry.runId);
	} catch {
		// An entry whose run id is not a safe id names no run.
		return false;
	}
	const sealed = run?.result?.state === "resolved" ? run.result.value.hostVerification?.checks : undefined;
	return (sealed ?? []).some(
		(candidate) =>
			candidate.check === check &&
			entry.check.check === check &&
			candidate.exitCode === 0 &&
			!candidate.memo &&
			candidate.evidenceRunId === null &&
			candidate.notRun === undefined &&
			candidate.cwd === entry.check.cwd &&
			candidate.argv.length === entry.check.argv.length &&
			candidate.argv.every((part, index) => part === entry.check.argv[index]) &&
			candidate.tree?.fingerprint === fingerprint,
	);
}

export function memoKey(
	command: PlaybookCommand,
	judgment: string,
	fingerprint: string,
	env: NodeJS.ProcessEnv,
): string {
	const names = [...PLAYBOOK_COMMAND_BASE_ENV, ...command.env];
	const values = Object.fromEntries(names.map((name) => [name, env[name] ?? null]));
	return sha256Hex(JSON.stringify({ fingerprint, judgment, env: values }));
}
