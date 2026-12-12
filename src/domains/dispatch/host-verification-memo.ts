// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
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
	outputs?: Record<string, string>;
}

function repositoryRoot(cwd: string): string {
	return gitExecFileSync(["-C", cwd, "rev-parse", "--show-toplevel"], {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 30_000,
	}).trim();
}

/** Untracked files git does not ignore under `root`; undefined when git cannot list them. */
function untrackedPaths(root: string): Set<string> | undefined {
	try {
		const listed = gitExecFileSync(["-C", root, "ls-files", "--others", "--exclude-standard", "-z"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 30_000,
			maxBuffer: 64 * 1024 * 1024,
		});
		return new Set(listed.split("\0").filter((entry) => entry.length > 0));
	} catch {
		return undefined;
	}
}

/**
 * The checkout a check judged: its root, HEAD, a digest of HEAD plus working-tree content, and how many untracked
 * files it held, which HEAD alone does not name.
 */
export function checkedTree(cwd: string) {
	try {
		const snapshot = captureWorkspaceSnapshot(repositoryRoot(cwd));
		const fingerprint = sha256Hex(
			JSON.stringify({
				head: snapshot.head,
				entries: [...snapshot.entries.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
			}),
		);
		const untracked = untrackedPaths(snapshot.root);
		const tree = {
			root: snapshot.root,
			head: snapshot.head,
			fingerprint,
			...(untracked !== undefined ? { untracked: untracked.size } : {}),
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

function recordCheckOutputs(
	stateDir: string,
	key: (path: string) => string,
	after: NonNullable<ReturnType<typeof checkedTree>>,
	outputs: ReadonlyArray<string>,
	onDiagnostic?: (error: unknown) => void,
): void {
	const fresh = new Map<string, string>();
	for (const path of outputs) {
		const token = after.snapshot.entries.get(path);
		if (after.untracked?.has(path) && token?.startsWith("blob:")) fresh.set(key(path), token);
	}
	if (fresh.size === 0) return;
	try {
		withStateFileLockSync(memoPath(stateDir), () => {
			const memo = readMemo(stateDir);
			const recent = new Map(Object.entries(memo.outputs ?? {}));
			for (const [id, token] of fresh) {
				recent.delete(id);
				recent.set(id, token);
			}
			memo.outputs = Object.fromEntries([...recent].slice(-512));
			writeMemo(stateDir, memo);
		});
	} catch (error) {
		onDiagnostic?.(error);
	}
}

function canonicalDir(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return resolve(target);
	}
}

function canonicalTarget(target: string): string {
	const resolved = resolve(target);
	try {
		return realpathSync(resolved);
	} catch {
		return join(canonicalDir(dirname(resolved)), basename(resolved));
	}
}

function repoRelativeWrittenPaths(root: string, writtenPaths: ReadonlySet<string> | undefined): Set<string> | null {
	if (writtenPaths === undefined) return null;
	const resolvedRoot = resolve(root);
	const realRoot = canonicalDir(resolvedRoot);
	const result = new Set<string>();
	for (const raw of writtenPaths) {
		const resolvedTarget = resolve(resolvedRoot, raw);
		for (const [base, target] of [
			[resolvedRoot, resolvedTarget],
			[realRoot, canonicalTarget(resolvedTarget)],
		] as const) {
			const rel = relative(base, target);
			if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
				result.add(rel.split(sep).join("/"));
			}
		}
	}
	return result;
}

type CheckOutputChange =
	| { kind: "matched" }
	| { kind: "retry_untracked"; outputs: ReadonlyMap<string, string> }
	| { kind: "changed" };

/**
 * Remember only bytes produced by this check, never a verdict. A worker edit breaks the match (#18).
 * Returns "matched" when every change is a new or previously recorded check output that no worker wrote with
 * edit or write, "retry_untracked" when retry is allowed and only untracked files not written by a worker
 * changed (keeping their post-run tokens in memory for the single rerun without persisting them yet), and
 * "changed" otherwise.
 */
export function checkOnlyWroteOutputs(
	stateDir: string,
	judgment: string,
	before: NonNullable<ReturnType<typeof checkedTree>>,
	after: NonNullable<ReturnType<typeof checkedTree>>,
	options: {
		onDiagnostic?: (error: unknown) => void;
		workerWrittenPaths?: ReadonlySet<string>;
		retryOutputs?: ReadonlyMap<string, string>;
		allowUntrackedRetry?: boolean;
	} = {},
): CheckOutputChange {
	const key = (path: string) => sha256Hex(JSON.stringify([judgment, before.tree.root, path]));
	const previous = readMemo(stateDir).outputs;
	const written = repoRelativeWrittenPaths(before.tree.root, options.workerWrittenPaths);
	const notWorkerWritten = (path: string) => written === null || !written.has(path);
	const matched = checkOutputPaths(
		before.snapshot,
		after.snapshot,
		(path, token) =>
			before.untracked?.has(path) === true &&
			after.untracked?.has(path) === true &&
			notWorkerWritten(path) &&
			(previous?.[key(path)] === token || (written !== null && options.retryOutputs?.get(path) === token)),
	);
	if (matched?.every(notWorkerWritten)) {
		recordCheckOutputs(stateDir, key, after, matched, options.onDiagnostic);
		return { kind: "matched" };
	}
	if (options.allowUntrackedRetry === true && written !== null) {
		const untracked = checkOutputPaths(
			before.snapshot,
			after.snapshot,
			(path) => before.untracked?.has(path) === true && after.untracked?.has(path) === true && !written.has(path),
		);
		if (
			untracked !== null &&
			untracked.length > 0 &&
			untracked.every((path) => after.untracked?.has(path) === true && !written.has(path))
		) {
			const outputs = new Map<string, string>();
			for (const path of untracked) {
				const token = after.snapshot.entries.get(path);
				if (token?.startsWith("blob:")) outputs.set(path, token);
			}
			if (outputs.size === untracked.length) return { kind: "retry_untracked", outputs };
		}
	}
	return { kind: "changed" };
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
