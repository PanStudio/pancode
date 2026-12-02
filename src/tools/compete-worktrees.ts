// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Scratch git worktrees for the compete dispatch topology.
 *
 * Each candidate builds in its own worktree on its own branch
 * (`pancode/compete/<group>/<n>`), created from the repository HEAD under
 * `<root>/.pancode/worktrees/<group>/candidate-<n>`. The path sits inside the
 * project root because remote fleet nodes share the filesystem and doctor
 * preflight verifies path parity only for the project root; `.pancode/` is
 * ignored, so candidate churn never dirties the repository status.
 *
 * A group is claimed by a durable owner manifest before the first git
 * worktree mutation. Cleanup requires that exact claim and uses canonical,
 * segment-aware path checks. The claim also leases every admitted worker to
 * the coordinator process. On restart, a dead coordinator's exact worker
 * processes are terminated before its active group is made cleanup-ready;
 * live owners, preserved winners, and malformed claims are never inferred to
 * be abandoned.
 */

import { randomBytes } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withoutRepositoryEnv } from "../core/internal-git.js";
import { gitExecFileSync } from "../core/internal-git-run.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { relativePathEscapes } from "../core/path-containment.js";
import type { DispatchRequest, ResolvedVerificationCheck } from "../domains/dispatch/contract.js";
import type { MeasuredDiff } from "../domains/dispatch/evidence-packet.js";
import type { RunGateWorktreeProvenance, RunKind } from "../domains/dispatch/types.js";
import { captureWorkspaceCheckpoint, workspaceCheckpointRef } from "../domains/dispatch/workspace-checkpoint.js";
import { COMPETE_MAX_CANDIDATES, COMPETE_MAX_TEAM } from "./dispatch-admission/settings.js";
import {
	currentProcessLease,
	ownerIsAlive,
	type ProcessLease,
	processSnapshot,
	validProcessLease,
} from "./process-lease.js";
import {
	protectedPathsChangedByWorktreeBranch,
	worktreeBranchDiff,
	worktreeBranchDiffStat,
} from "./worktree-branch-diff.js";
import type { WorktreeCommit } from "./worktree-commit.js";
import { commitWorktreePath } from "./worktree-commit.js";
import { git, isCanonicalWorktreePathInside } from "./worktree-git.js";
import { mergeWorktreeBranch } from "./worktree-merge.js";

export interface CandidateWorktree {
	index: number;
	/** 1-based member ordinal within the team slot when a compete candidate is a team of k > 1. */
	member?: number;
	branch: string;
	path: string;
	provenance?: RunGateWorktreeProvenance;
}

export type CompeteGroupState = "active" | "cleanup-ready" | "winner-preserved";

/** Proof that this exact directory was claimed as one compete transaction. */
export interface CompeteGroupOwnership {
	root: string;
	group: string;
	directory: string;
	token: string;
	state: CompeteGroupState;
	winnerIndex?: number;
	winnerMember?: number;
}

export interface CompeteRecoveryResult {
	cleaned: string[];
	preserved: string[];
	failed: Array<{ group: string; message: string }>;
}

export interface CompeteRecoveryOptions {
	/** Keep these quiesced active groups until their pending judge output is resolved. */
	preserveActiveGroups?: ReadonlySet<string>;
	/** Fail-closed journal fallback: quiesce, but retain, every abandoned active group. */
	preserveAllActive?: boolean;
}

interface CompeteGroupManifest {
	version: 2;
	kind: string;
	root: string;
	group: string;
	token: string;
	state: CompeteGroupState;
	createdAt: string;
	updatedAt: string;
	winnerIndex?: number;
	winnerMember?: number;
	owner: ProcessLease;
	runs: CompeteRunLease[];
}

interface CompeteRunLease {
	runId: string;
	pid: number | null;
	birthToken: string | null;
	processGroup: boolean;
}

export interface CompeteRunAdmission {
	runId: string;
	pid: number | null;
	runtimeKind: RunKind;
}

const COMPETE_PARENT_SEGMENTS = [".pancode", "worktrees"] as const;
const COMPETE_MANIFEST_FILE = ".pancode-compete-owner.json";
const COMPETE_MANIFEST_KIND = "pancode-compete-group";
const COMPETE_COMMIT_IDENTITY = "pancode-compete";

const SAFE_GROUP = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PROCESS_EXIT_GRACE_MS = 750;
const PROCESS_POLL_MS = 25;

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

function validRunLease(value: unknown): value is CompeteRunLease {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const lease = value as Record<string, unknown>;
	return (
		typeof lease.runId === "string" &&
		lease.runId.length > 0 &&
		(lease.pid === null || (typeof lease.pid === "number" && Number.isSafeInteger(lease.pid) && lease.pid > 0)) &&
		(lease.birthToken === null || typeof lease.birthToken === "string") &&
		typeof lease.processGroup === "boolean"
	);
}

interface LeasedProcessExit {
	pid: number;
	birthToken: string;
}

function leasedProcessGone({ pid, birthToken }: LeasedProcessExit): boolean {
	const snapshot = processSnapshot(pid);
	return !snapshot.alive || snapshot.birthToken !== birthToken;
}

function waitForProcessExit(exit: LeasedProcessExit): boolean {
	const deadline = Date.now() + PROCESS_EXIT_GRACE_MS;
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	while (Date.now() < deadline) {
		if (leasedProcessGone(exit)) return true;
		Atomics.wait(sleeper, 0, 0, PROCESS_POLL_MS);
	}
	return leasedProcessGone(exit);
}

/** The same grace as waitForProcessExit, polled without holding the event loop. */
async function waitForProcessExitAsync(exit: LeasedProcessExit): Promise<boolean> {
	const deadline = Date.now() + PROCESS_EXIT_GRACE_MS;
	while (Date.now() < deadline) {
		if (leasedProcessGone(exit)) return true;
		await sleep(PROCESS_POLL_MS);
	}
	return leasedProcessGone(exit);
}

/**
 * Terminate only the exact process identity durably leased to this group:
 * SIGTERM, then SIGKILL. After each signal the step yields the process for its
 * driver to wait on and resumes with whether it exited.
 */
function* terminateRunLeaseSteps(lease: CompeteRunLease): Generator<LeasedProcessExit, boolean, boolean> {
	if (lease.pid === null) return true;
	const snapshot = processSnapshot(lease.pid);
	if (!snapshot.alive) return true;
	if (lease.birthToken === null || snapshot.birthToken === null) return false;
	if (lease.birthToken !== snapshot.birthToken) return true;

	const target = lease.processGroup && process.platform !== "win32" ? -lease.pid : lease.pid;
	for (const signal of ["SIGTERM", "SIGKILL"] as const) {
		try {
			process.kill(target, signal);
		} catch (err) {
			return (err as NodeJS.ErrnoException).code === "ESRCH";
		}
		if (yield { pid: lease.pid, birthToken: lease.birthToken }) return true;
	}
	return false;
}

function terminateRunLease(lease: CompeteRunLease): boolean {
	const steps = terminateRunLeaseSteps(lease);
	let step = steps.next();
	while (!step.done) step = steps.next(waitForProcessExit(step.value));
	return step.value;
}

async function terminateRunLeaseAsync(lease: CompeteRunLease): Promise<boolean> {
	const steps = terminateRunLeaseSteps(lease);
	let step = steps.next();
	while (!step.done) step = steps.next(await waitForProcessExitAsync(step.value));
	return step.value;
}

function validateGroup(group: string): void {
	if (!SAFE_GROUP.test(group) || group === "." || group === "..") {
		throw new Error(`invalid compete group '${group}'`);
	}
}

function canonicalRoot(root: string): string {
	return realpathSync(root);
}

function competeParent(root: string): string {
	return join(root, ...COMPETE_PARENT_SEGMENTS);
}

function groupDirectory(root: string, group: string): string {
	validateGroup(group);
	return join(competeParent(root), group);
}

function manifestPath(directory: string): string {
	return join(directory, COMPETE_MANIFEST_FILE);
}

function isPlainDirectory(path: string): boolean {
	try {
		const stat = lstatSync(path);
		return stat.isDirectory() && !stat.isSymbolicLink();
	} catch {
		return false;
	}
}

function isCanonicalDirectoryAt(path: string): boolean {
	if (!isPlainDirectory(path)) return false;
	try {
		return relative(realpathSync(path), resolve(path)) === "";
	} catch {
		return false;
	}
}

/**
 * Whether `candidate` is strictly below `parent` after canonical resolution.
 * `relative()` makes the decision by path segment, so `/group-a2` can never
 * be mistaken for a child of `/group-a` as it can with textual startsWith.
 */
function isCanonicalPathInside(parent: string, candidate: string): boolean {
	return isCanonicalWorktreePathInside(parent, candidate);
}

function manifestFromUnknown(value: unknown): CompeteGroupManifest | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const manifest = value as Record<string, unknown>;
	if (
		manifest.version !== 2 ||
		manifest.kind !== COMPETE_MANIFEST_KIND ||
		typeof manifest.root !== "string" ||
		typeof manifest.group !== "string" ||
		typeof manifest.token !== "string" ||
		manifest.token.length === 0 ||
		(manifest.state !== "active" && manifest.state !== "cleanup-ready" && manifest.state !== "winner-preserved") ||
		typeof manifest.createdAt !== "string" ||
		typeof manifest.updatedAt !== "string"
	) {
		return null;
	}
	if (
		!validProcessLease(manifest.owner) ||
		!Array.isArray(manifest.runs) ||
		!manifest.runs.every(validRunLease) ||
		new Set(manifest.runs.map((run) => run.runId)).size !== manifest.runs.length
	) {
		return null;
	}
	if (
		manifest.winnerIndex !== undefined &&
		(typeof manifest.winnerIndex !== "number" || !Number.isInteger(manifest.winnerIndex) || manifest.winnerIndex < 1)
	) {
		return null;
	}
	if (
		manifest.winnerMember !== undefined &&
		(typeof manifest.winnerMember !== "number" || !Number.isInteger(manifest.winnerMember) || manifest.winnerMember < 1)
	) {
		return null;
	}
	return manifest as unknown as CompeteGroupManifest;
}

function readManifest(root: string, group: string): CompeteGroupManifest | null {
	const canonical = canonicalRoot(root);
	const directory = groupDirectory(canonical, group);
	if (!isCanonicalDirectoryAt(directory)) return null;
	try {
		const parsed = JSON.parse(readFileSync(manifestPath(directory), "utf8")) as unknown;
		const manifest = manifestFromUnknown(parsed);
		if (manifest === null || manifest.root !== canonical || manifest.group !== group) return null;
		return manifest;
	} catch {
		return null;
	}
}

function ownershipFromManifest(manifest: CompeteGroupManifest): CompeteGroupOwnership {
	return {
		root: manifest.root,
		group: manifest.group,
		directory: groupDirectory(manifest.root, manifest.group),
		token: manifest.token,
		state: manifest.state,
		...(manifest.winnerIndex !== undefined ? { winnerIndex: manifest.winnerIndex } : {}),
		...(manifest.winnerMember !== undefined ? { winnerMember: manifest.winnerMember } : {}),
	};
}

function assertOwnership(ownership: CompeteGroupOwnership): CompeteGroupManifest {
	const manifest = readManifest(ownership.root, ownership.group);
	if (manifest === null || manifest.token !== ownership.token) {
		throw new Error(`compete group ${ownership.group} has no matching ownership manifest; refusing cleanup`);
	}
	if (resolve(ownership.directory) !== resolve(groupDirectory(manifest.root, manifest.group))) {
		throw new Error(`compete group ${ownership.group} ownership path changed; refusing cleanup`);
	}
	return manifest;
}

function replaceManifest(ownership: CompeteGroupOwnership, manifest: CompeteGroupManifest): void {
	assertOwnership(ownership);
	const destination = manifestPath(ownership.directory);
	const temporary = `${destination}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
		renameSync(temporary, destination);
	} finally {
		if (existsSync(temporary)) rmSync(temporary, { force: true });
	}
}

export function isGitRepository(root: string): boolean {
	try {
		return git(root, ["rev-parse", "--is-inside-work-tree"]) === "true";
	} catch {
		return false;
	}
}

export function competeCandidateTag(index: number, member?: number): string {
	if (!Number.isInteger(index) || index < 1) throw new Error(`invalid compete candidate index ${index}`);
	if (member !== undefined && (!Number.isInteger(member) || member < 1)) {
		throw new Error(`invalid compete candidate member ${member}`);
	}
	return member !== undefined ? `${index}.${member}` : `${index}`;
}

function candidateDirName(index: number, member?: number): string {
	competeCandidateTag(index, member);
	return member !== undefined ? `candidate-${index}-${member}` : `candidate-${index}`;
}

function parseCompeteCandidateSuffix(suffix: string): { index: number; member?: number } | null {
	const match = /^([1-9]\d*)(?:\.([1-9]\d*))?$/u.exec(suffix);
	if (match === null) return null;
	const index = Number.parseInt(match[1] ?? "", 10);
	const member = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
	return member !== undefined ? { index, member } : { index };
}

function parseCompeteCandidateDir(name: string): { index: number; member?: number } | null {
	const match = /^candidate-([1-9]\d*)(?:-([1-9]\d*))?$/u.exec(name);
	if (match === null) return null;
	const index = Number.parseInt(match[1] ?? "", 10);
	const member = match[2] !== undefined ? Number.parseInt(match[2], 10) : undefined;
	return member !== undefined ? { index, member } : { index };
}

/** Parse a `pancode/compete/<group>/<n>` or `pancode/compete/<group>/<slot>.<member>` branch name. */
export function parseCompeteBranch(branch: string): { group: string; index: number; member?: number } | null {
	const match = /^pancode\/compete\/([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/([1-9]\d*)(?:\.([1-9]\d*))?$/u.exec(branch);
	if (match === null) return null;
	const group = match[1] ?? "";
	const index = Number.parseInt(match[2] ?? "", 10);
	const member = match[3] !== undefined ? Number.parseInt(match[3], 10) : undefined;
	return member !== undefined ? { group, index, member } : { group, index };
}

function competeBranch(group: string, index: number, member?: number): string {
	validateGroup(group);
	return `pancode/compete/${group}/${competeCandidateTag(index, member)}`;
}

function competeBranchMatches(branch: string, group: string, index: number, member?: number): boolean {
	return branch === competeBranch(group, index, member);
}

/** Claim the group before creating a branch or candidate worktree. */
export function claimCompeteGroup(root: string, group: string): CompeteGroupOwnership {
	const canonical = canonicalRoot(root);
	const directory = groupDirectory(canonical, group);
	const parent = competeParent(canonical);
	makeDirectorySync(parent);
	if (!isCanonicalDirectoryAt(parent)) {
		throw new Error(`compete parent ${parent} is not a canonical local directory`);
	}
	mkdirSync(directory);
	if (!isCanonicalDirectoryAt(directory)) {
		throw new Error(`compete group directory ${directory} is not canonical`);
	}
	const now = new Date().toISOString();
	const manifest: CompeteGroupManifest = {
		version: 2,
		kind: COMPETE_MANIFEST_KIND,
		root: canonical,
		group,
		token: randomBytes(16).toString("hex"),
		state: "active",
		createdAt: now,
		updatedAt: now,
		owner: currentProcessLease(),
		runs: [],
	};
	try {
		writeFileSync(manifestPath(directory), `${JSON.stringify(manifest, null, 2)}\n`, {
			encoding: "utf8",
			flag: "wx",
		});
	} catch (err) {
		// mkdirSync above proved this invocation created the directory. Roll back
		// only that still-empty claim; never sweep a pre-existing directory.
		try {
			rmdirSync(directory);
		} catch {
			// A partial or externally modified claim is now unproven and is kept.
		}
		throw err;
	}
	return ownershipFromManifest(manifest);
}

/** Load an exact durable claim, or null when ownership cannot be proven. */
export function loadCompeteGroup(root: string, group: string): CompeteGroupOwnership | null {
	validateGroup(group);
	const manifest = readManifest(root, group);
	return manifest === null ? null : ownershipFromManifest(manifest);
}

/**
 * Durably attach an admitted dispatch process to its compete transaction.
 * The dispatch extension invokes this before returning the run handle, which
 * closes the coordinator-crash window between process admission and tool-side
 * bookkeeping.
 */
export function registerCompeteGroupRun(ownership: CompeteGroupOwnership, admission: CompeteRunAdmission): void {
	const current = assertOwnership(ownership);
	if (current.state !== "active") {
		throw new Error(`compete group ${ownership.group} is ${current.state}; refusing new run ${admission.runId}`);
	}
	if (admission.runId.length === 0) throw new Error("worktree transaction run id cannot be empty");
	if (admission.pid !== null && (!Number.isSafeInteger(admission.pid) || admission.pid <= 0)) {
		throw new Error(`worktree transaction run ${admission.runId} has invalid pid ${admission.pid}`);
	}
	const lease: CompeteRunLease = {
		runId: admission.runId,
		pid: admission.pid,
		birthToken: admission.pid === null ? null : processSnapshot(admission.pid).birthToken,
		processGroup: admission.runtimeKind === "acp-delegation" && process.platform !== "win32",
	};
	const next: CompeteGroupManifest = {
		...current,
		runs: [...current.runs.filter((run) => run.runId !== admission.runId), lease],
		updatedAt: new Date().toISOString(),
	};
	replaceManifest(ownership, next);
}

/** Mark one leased process settled; stale leases remain safe to probe after a crash. */
export function settleCompeteGroupRun(ownership: CompeteGroupOwnership, runId: string): void {
	const current = assertOwnership(ownership);
	if (current.state !== "active") return;
	if (!current.runs.some((run) => run.runId === runId)) return;
	const next: CompeteGroupManifest = {
		...current,
		runs: current.runs.filter((run) => run.runId !== runId),
		updatedAt: new Date().toISOString(),
	};
	replaceManifest(ownership, next);
}

export function markCompeteGroupCleanupReady(ownership: CompeteGroupOwnership): CompeteGroupOwnership {
	const current = assertOwnership(ownership);
	const next: CompeteGroupManifest = {
		...current,
		state: "cleanup-ready",
		updatedAt: new Date().toISOString(),
	};
	Reflect.deleteProperty(next, "winnerIndex");
	Reflect.deleteProperty(next, "winnerMember");
	replaceManifest(ownership, next);
	return ownershipFromManifest(next);
}

export function markCompeteGroupWinnerPreserved(
	ownership: CompeteGroupOwnership,
	winnerIndex: number,
	winnerMember?: number,
): CompeteGroupOwnership {
	competeBranch(ownership.group, winnerIndex, winnerMember);
	const current = assertOwnership(ownership);
	const next: CompeteGroupManifest = {
		...current,
		state: "winner-preserved",
		winnerIndex,
		...(winnerMember !== undefined ? { winnerMember } : {}),
		updatedAt: new Date().toISOString(),
	};
	if (winnerMember === undefined) Reflect.deleteProperty(next, "winnerMember");
	replaceManifest(ownership, next);
	return ownershipFromManifest(next);
}

/**
 * Create one worktree for `index` (and optional team `member`) from an explicit
 * baseline commit. The baseline is a parameter rather than HEAD so every
 * candidate in a compete transaction starts from the same approved state.
 */
export function createCandidateWorktree(
	ownership: CompeteGroupOwnership,
	index: number,
	baseline: string,
	member?: number,
): CandidateWorktree {
	assertOwnership(ownership);
	const branch = competeBranch(ownership.group, index, member);
	const path = join(ownership.directory, candidateDirName(index, member));
	if (!isCanonicalPathInside(ownership.directory, path)) {
		throw new Error(`candidate ${competeCandidateTag(index, member)} path escapes compete group ${ownership.group}`);
	}
	git(ownership.root, ["worktree", "add", "-b", branch, path, baseline]);
	return { index, ...(member !== undefined ? { member } : {}), branch, path, provenance: { path, branch } };
}

/**
 * Seal a candidate's work as one commit on its branch. `authoredPaths` is the
 * candidate run's host-observed write record, so its byproducts stay out of
 * what the judge compares; null when it has none, see `commitWorktreePath`.
 * `committed` is false when the builder changed nothing (an empty candidate is
 * a legitimate ranking fact), and `leftUncommitted` names the files kept out.
 */
export function commitCandidateWork(
	worktree: CandidateWorktree,
	message: string,
	authoredPaths: Iterable<string> | null,
	mergeRoots?: ReadonlyArray<string>,
): WorktreeCommit {
	// Context reads refresh these runtime files even in a read-only worker.
	// The caller's pending .gitignore update is not part of the candidate base;
	// exclude the exact files, while keeping operator-owned project assets.
	return commitWorktreePath(worktree.path, COMPETE_COMMIT_IDENTITY, message, {
		authoredPaths,
		...(mergeRoots !== undefined && mergeRoots.length > 0 ? { mergeRoots } : {}),
		excludedPaths: [".pancode/codemap.json", ".pancode/codewiki.json", ".pancode/state.json"],
	});
}

/** One-line stat summary of what a candidate branch changed relative to HEAD. */
export function candidateDiffStat(root: string, branch: string): string {
	return worktreeBranchDiffStat(root, branch);
}

/** A candidate branch's change against HEAD as the judge's evidence packet carries it (M10); null when unmeasured. */
export function candidateDiff(root: string, branch: string): MeasuredDiff | null {
	return worktreeBranchDiff(root, branch);
}

/** The given absolute paths under `root` that git ignores there; exit 1 means none is. */
function ignoredInCheckout(root: string, paths: ReadonlyArray<string>): Set<string> {
	if (paths.length === 0) return new Set();
	try {
		const out = gitExecFileSync(["-C", root, "check-ignore", "-z", "--stdin"], {
			encoding: "utf8",
			input: `${paths.join("\0")}\0`,
			stdio: ["pipe", "pipe", "pipe"],
			timeout: 30_000,
			env: withoutRepositoryEnv(),
		});
		return new Set(out.split("\0").filter((path) => path.length > 0));
	} catch (error) {
		if ((error as { status?: unknown }).status === 1) return new Set();
		throw error;
	}
}

/**
 * A candidate's host checks, moved from the checkout admission sealed them in to the candidate's own worktree, the
 * way a task worktree's checks move with its worker; a check left in the checkout would judge the operator's tree.
 * Every path the check reads that lies under the checkout follows it: the cwd, absolute argv words (`--opt=/path`
 * too), numeric inputs and provenance probes. A path outside the checkout stays as it is, and so does the tool a
 * check or probe runs when git ignores it there (argv[0], or a word under `node_modules`): installed dependencies a
 * candidate's worktree never has. An ignored operand or input moves: it is candidate output, and one the candidate
 * did not produce fails the check rather than reading the operator's copy. The sealed reference and
 * baseline stay where admission read them: they are the operator's yardstick, digest-checked, not candidate output.
 * The commit the worktree starts at is the base a failing check is compared against (M10a). A check whose cwd lies
 * outside the checkout cannot follow the candidate and is refused; compete builds every candidate's request before
 * admitting any, so that refusal starts no run.
 */
export function candidateVerification(
	root: string,
	worktree: CandidateWorktree,
	checks: ReadonlyArray<ResolvedVerificationCheck>,
): Required<Pick<DispatchRequest, "resolvedVerification" | "candidateWorktree">> {
	const underRoot = (path: string): boolean => !relativePathEscapes(relative(root, path));
	const pathValue = (arg: string): string => (isAbsolute(arg) ? arg : arg.slice(arg.indexOf("=") + 1));
	// The executable a command vector runs: its first word, or an installed dependency it names.
	const tool = (path: string, index: number): boolean => index === 0 || path.split(sep).includes("node_modules");
	const toolPaths = checks
		.flatMap((check) => [check.argv, ...(check.numeric?.provenance ?? [])])
		.flatMap((argv) => argv.map(pathValue).filter((path, index) => tool(path, index)));
	const ignored = ignoredInCheckout(
		root,
		toolPaths.filter((path) => isAbsolute(path) && path !== root && underRoot(path)),
	);
	const moved = (path: string, isTool = false): string =>
		underRoot(path) && !(isTool && ignored.has(path)) ? resolve(worktree.path, relative(root, path)) : path;
	const word = (arg: string, index: number): string => {
		const value = pathValue(arg);
		if (isAbsolute(arg)) return moved(arg, tool(arg, index));
		return arg.includes("=") && isAbsolute(value)
			? `${arg.slice(0, arg.length - value.length)}${moved(value, tool(value, index))}`
			: arg;
	};
	return {
		resolvedVerification: checks.map((check) => {
			const rel = relative(root, resolve(root, check.cwd));
			if (relativePathEscapes(rel)) {
				throw new Error(`dispatch: host verification check '${check.check}' runs outside the compete checkout`);
			}
			const numeric = check.numeric;
			return {
				...check,
				argv: check.argv.map(word),
				cwd: resolve(worktree.path, rel),
				...(numeric !== undefined
					? {
							numeric: {
								...numeric,
								...(numeric.inputs !== undefined ? { inputs: numeric.inputs.map((input) => moved(input)) } : {}),
								...(numeric.provenance !== undefined ? { provenance: numeric.provenance.map((probe) => probe.map(word)) } : {}),
							},
						}
					: {}),
			};
		}),
		candidateWorktree: {
			root,
			path: worktree.path,
			base: git(worktree.path, ["rev-parse", "--verify", "HEAD^{commit}"]),
		},
	};
}

/**
 * Return protected parent-checkout paths changed by a candidate branch. The
 * diff disables rename detection so both sides of a rename are considered;
 * path ownership is decided by canonical path segments, never text prefixes.
 */
export function protectedPathsChangedByCompeteBranch(
	root: string,
	branch: string,
	protectedPaths: ReadonlyArray<string>,
): string[] {
	return protectedPathsChangedByWorktreeBranch(root, branch, protectedPaths);
}

function registeredWorktreePaths(root: string): string[] {
	const listing = git(root, ["worktree", "list", "--porcelain", "-z"]);
	return listing
		.split("\0")
		.filter((entry) => entry.startsWith("worktree "))
		.map((entry) => entry.slice("worktree ".length))
		.filter((path): path is string => path !== undefined && path.length > 0);
}

function exactGroupBranches(root: string, group: string): string[] {
	return git(root, ["branch", "--list", "--format=%(refname:short)"])
		.split("\n")
		.filter((branch) => {
			const parts = branch.split("/");
			return (
				parts.length === 4 &&
				parts[0] === "pancode" &&
				parts[1] === "compete" &&
				parts[2] === group &&
				parseCompeteCandidateSuffix(parts[3] ?? "") !== null
			);
		});
}

/** The branch of a group's candidate (or team member). */
export function competeBranchForCandidate(_root: string, group: string, index: number, member?: number): string {
	return competeBranch(group, index, member);
}

function removeRegisteredWorktree(root: string, path: string): void {
	try {
		git(root, ["worktree", "remove", "--force", path]);
	} catch {
		if (existsSync(path)) rmSync(path, { recursive: true, force: true });
		git(root, ["worktree", "prune"]);
	}
}

/** Archive dirty work before removing the candidate. */
function preserveCandidateWorktree(
	ownership: CompeteGroupOwnership,
	path: string,
	index: number,
	member?: number,
): void {
	if (
		resolve(path) !== resolve(join(ownership.directory, candidateDirName(index, member))) ||
		!isCanonicalPathInside(ownership.directory, path)
	)
		throw new Error("candidate checkpoint path is outside its proven group");
	const tag = competeCandidateTag(index, member);
	const ref = workspaceCheckpointRef("compete", `${ownership.group}:${tag}`);
	if (existsSync(path)) captureWorkspaceCheckpoint(path, ref, `Compete ${ownership.group} candidate ${tag}`);
	else {
		const branch = competeBranchForCandidate(ownership.root, ownership.group, index, member);
		if (exactGroupBranches(ownership.root, ownership.group).includes(branch)) {
			try {
				git(ownership.root, ["rev-parse", "--verify", ref]);
			} catch {
				git(ownership.root, ["update-ref", ref, branch, ""]);
			}
		}
	}
}

export function removeCandidateWorktree(
	ownership: CompeteGroupOwnership,
	worktree: CandidateWorktree,
	deleteBranch: boolean,
): void {
	assertOwnership(ownership);
	const expectedPath = join(ownership.directory, candidateDirName(worktree.index, worktree.member));
	const tag = competeCandidateTag(worktree.index, worktree.member);
	if (
		resolve(worktree.path) !== resolve(expectedPath) ||
		!competeBranchMatches(worktree.branch, ownership.group, worktree.index, worktree.member) ||
		!isCanonicalPathInside(ownership.directory, worktree.path)
	) {
		throw new Error(`candidate ${tag} does not belong to compete group ${ownership.group}`);
	}
	preserveCandidateWorktree(ownership, worktree.path, worktree.index, worktree.member);
	removeRegisteredWorktree(ownership.root, worktree.path);
	if (deleteBranch && exactGroupBranches(ownership.root, ownership.group).includes(worktree.branch)) {
		git(ownership.root, ["branch", "-D", worktree.branch]);
	}
	const stillRegistered = registeredWorktreePaths(ownership.root).some(
		(path) => resolve(path) === resolve(worktree.path),
	);
	const branchRemains = deleteBranch && exactGroupBranches(ownership.root, ownership.group).includes(worktree.branch);
	if (stillRegistered || existsSync(worktree.path) || branchRemains) {
		throw new Error(`failed to remove candidate ${tag} from compete group ${ownership.group}`);
	}
}

/**
 * Merge the winning candidate branch into the current branch. Fast-forward
 * is impossible by construction (the candidate branched from HEAD and HEAD
 * may have moved), so a regular merge commit is created; a conflict aborts
 * the merge and reports failure so the operator decides.
 */
export function mergeWinnerBranch(root: string, branch: string): ReturnType<typeof mergeWorktreeBranch> {
	return mergeWorktreeBranch(root, branch, COMPETE_COMMIT_IDENTITY);
}

/**
 * Remove exactly one proven compete group. Registered worktrees are selected
 * by canonical segment containment and branches by parsed path segments;
 * neither operation uses a textual prefix or wildcard containing the group.
 * The owner manifest is removed last so an interrupted cleanup remains
 * recoverable.
 */
function cleanupWorktreeGroup(ownership: CompeteGroupOwnership): void {
	assertOwnership(ownership);
	for (const path of registeredWorktreePaths(ownership.root)) {
		if (!isCanonicalPathInside(ownership.directory, path)) continue;
		const parsed = parseCompeteCandidateDir(path.split(/[\\/]/).at(-1) ?? "");
		if (parsed !== null) preserveCandidateWorktree(ownership, path, parsed.index, parsed.member);
		removeRegisteredWorktree(ownership.root, path);
	}
	git(ownership.root, ["worktree", "prune"]);

	const registeredRemain = registeredWorktreePaths(ownership.root).filter((path) =>
		isCanonicalPathInside(ownership.directory, path),
	);
	if (registeredRemain.length > 0) {
		throw new Error(
			`failed to remove ${registeredRemain.length} registered worktree(s) for compete group ${ownership.group}`,
		);
	}

	for (const branch of exactGroupBranches(ownership.root, ownership.group)) {
		const parsed = parseCompeteCandidateSuffix(branch.split("/").at(-1) ?? "");
		const tag = parsed !== null ? competeCandidateTag(parsed.index, parsed.member) : (branch.split("/").at(-1) ?? "");
		const ref = workspaceCheckpointRef("compete", `${ownership.group}:${tag}`);
		try {
			git(ownership.root, ["rev-parse", "--verify", ref]);
		} catch {
			git(ownership.root, ["update-ref", ref, branch, ""]);
		}
		git(ownership.root, ["branch", "-D", branch]);
	}
	const branchesRemain = exactGroupBranches(ownership.root, ownership.group);
	if (branchesRemain.length > 0) {
		throw new Error(`failed to remove ${branchesRemain.length} branch(es) for compete group ${ownership.group}`);
	}

	// Re-verify the manifest immediately before deleting the exact directory.
	// Remove every other owned entry first, then unlink the manifest last. A
	// crash during recursive content removal therefore leaves recovery proof.
	assertOwnership(ownership);
	for (const entry of readdirSync(ownership.directory)) {
		if (entry === COMPETE_MANIFEST_FILE) continue;
		rmSync(join(ownership.directory, entry), { recursive: true, force: true });
	}
	assertOwnership(ownership);
	const unexpected = readdirSync(ownership.directory).filter((entry) => entry !== COMPETE_MANIFEST_FILE);
	if (unexpected.length > 0) {
		throw new Error(`compete group ${ownership.group} changed during cleanup; ownership is preserved`);
	}
	unlinkSync(manifestPath(ownership.directory));
	rmdirSync(ownership.directory);
	// Never recursively delete the shared parent: another process may claim a
	// new group between an emptiness check and removal.
	try {
		rmdirSync(competeParent(ownership.root));
	} catch {
		// Non-empty (another group) or already absent.
	}
}

export function cleanupCompeteGroup(ownership: CompeteGroupOwnership): void {
	cleanupWorktreeGroup(ownership);
}

function parseCompeteGroupRef(ref: string): string | null {
	const trimmed = ref.trim();
	if (SAFE_GROUP.test(trimmed) && trimmed.startsWith("compete-")) return trimmed;
	const parts = trimmed.split("/");
	if (parts.length === 4 && parts[0] === "pancode" && parts[1] === "compete" && SAFE_GROUP.test(parts[2] ?? "")) {
		return parts[2] ?? null;
	}
	return null;
}

export interface CompeteDiscardPlan {
	ownership: CompeteGroupOwnership;
	group: string;
	branches: string[];
	archiveRefs: string[];
}

/**
 * Inspect a compete group (by `<group>` or `pancode/compete/<group>/<n>`) for `fleet land --discard`.
 * Returns null when `ref` does not name an existing compete group in `root`.
 */
export function planCompeteGroupDiscard(root: string, ref: string): CompeteDiscardPlan | null {
	const group = parseCompeteGroupRef(ref);
	if (group === null) return null;
	const ownership = loadCompeteGroup(root, group);
	if (ownership === null) return null;
	const manifest = assertOwnership(ownership);
	if (manifest.state === "active" && ownerIsAlive(manifest.owner)) {
		throw new Error(`compete group ${group} still has a live coordinator; wait for it to finish before discarding`);
	}
	const branches = exactGroupBranches(ownership.root, group);
	const archiveRefs = branches.map((branch) => {
		const index = branch.split("/").at(-1) ?? "1";
		return workspaceCheckpointRef("compete", `${group}:${index}`);
	});
	return { ownership, group, branches, archiveRefs };
}

const COMPETE_CHECKPOINT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Prune `refs/pancode/compete/*` recovery refs whose commits are already merged into HEAD or whose
 * age exceeds the 14-day retention window while no active/preserved compete group still owns them (#170).
 */
export function pruneCompeteCheckpointRefs(root: string): string[] {
	let canonical: string;
	try {
		canonical = realpathSync(root);
	} catch {
		return [];
	}
	const cutoffSec = Math.floor((Date.now() - COMPETE_CHECKPOINT_MAX_AGE_MS) / 1000);
	const protectedRefs = new Set<string>();
	const parentDir = join(canonical, ...COMPETE_PARENT_SEGMENTS);
	try {
		for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
			if (!entry.isDirectory() || !SAFE_GROUP.test(entry.name)) continue;
			if (loadCompeteGroup(canonical, entry.name) === null) continue;
			for (let index = 1; index <= COMPETE_MAX_CANDIDATES; index++) {
				protectedRefs.add(workspaceCheckpointRef("compete", `${entry.name}:${index}`));
				for (let member = 1; member <= COMPETE_MAX_TEAM; member++) {
					protectedRefs.add(workspaceCheckpointRef("compete", `${entry.name}:${index}.${member}`));
				}
			}
		}
	} catch {
		// No worktrees directory yet.
	}
	let lines: string[];
	try {
		lines = git(canonical, ["for-each-ref", "--format=%(refname)\t%(committerdate:unix)", "refs/pancode/compete/"])
			.split("\n")
			.filter((line) => line.length > 0);
	} catch {
		return [];
	}
	const removed: string[] = [];
	for (const line of lines) {
		const [ref = "", stamp = ""] = line.split("\t");
		if (!/^refs\/pancode\/compete\/[a-f0-9]{64}$/u.test(ref) || protectedRefs.has(ref)) continue;
		const committerSec = Number.parseInt(stamp, 10);
		let merged = false;
		try {
			git(canonical, ["merge-base", "--is-ancestor", ref, "HEAD"]);
			merged = true;
		} catch {
			merged = false;
		}
		if (!merged && (!Number.isSafeInteger(committerSec) || committerSec >= cutoffSec)) continue;
		try {
			git(canonical, ["update-ref", "-d", ref]);
			removed.push(ref);
		} catch {
			// Best-effort retention pruning.
		}
	}
	return removed;
}

/**
 * Archive a preserved compete group's winner under `refs/pancode/compete/<sha>` (using the same
 * checkpoint capture and pruning rule as losing candidates) and remove its branch(es) and worktree.
 */
export function discardCompeteGroup(root: string, ref: string): CompeteDiscardPlan {
	const plan = planCompeteGroupDiscard(root, ref);
	if (plan === null) throw new Error(`compete group not found: ${ref}`);
	cleanupWorktreeGroup(plan.ownership);
	return plan;
}

/**
 * Finish an abandoned compete transaction after its pending judge output has
 * been authenticated and parsed. A recovered winner is preserved for an
 * operator rather than auto-merged: restart recovery restores evidence and a
 * safe decision point, but never invents authority for a Git mutation.
 */
export function settleRecoveredCompeteDecision(
	root: string,
	group: string,
	winnerIndex: number | null,
	winnerMember?: number,
): CompeteGroupOwnership | null {
	let ownership = loadCompeteGroup(root, group);
	if (ownership === null) return null;
	if (ownership.state === "cleanup-ready") {
		cleanupWorktreeGroup(ownership);
		return null;
	}
	if (ownership.state === "winner-preserved") {
		if (winnerIndex !== null && ownership.winnerIndex === winnerIndex && ownership.winnerMember === winnerMember) {
			return ownership;
		}
		throw new Error(`compete group ${group} was already preserved with a different winner`);
	}
	const manifest = assertOwnership(ownership);
	if (ownerIsAlive(manifest.owner)) {
		throw new Error(`compete group ${group} still has a live coordinator; refusing restart settlement`);
	}
	const unterminated = manifest.runs.filter((run) => !terminateRunLease(run));
	if (unterminated.length > 0) {
		throw new Error(`could not safely terminate ${unterminated.length} leased compete worker(s) for ${group}`);
	}

	if (winnerIndex === null) {
		ownership = markCompeteGroupCleanupReady(ownership);
		cleanupWorktreeGroup(ownership);
		return null;
	}
	const branches = exactGroupBranches(ownership.root, group);
	const winnerBranch = competeBranchForCandidate(ownership.root, group, winnerIndex, winnerMember);
	const winnerPath = join(ownership.directory, candidateDirName(winnerIndex, winnerMember));
	if (
		!branches.includes(winnerBranch) ||
		!registeredWorktreePaths(ownership.root).some((path) => resolve(path) === resolve(winnerPath))
	) {
		throw new Error(`recovered winner ${winnerBranch} has no intact candidate worktree`);
	}
	ownership = markCompeteGroupWinnerPreserved(ownership, winnerIndex, winnerMember);
	for (const branch of branches) {
		const parsed = parseCompeteCandidateSuffix(branch.split("/").at(-1) ?? "");
		if (parsed === null) continue;
		if (parsed.index === winnerIndex && parsed.member === winnerMember) continue;
		removeCandidateWorktree(
			ownership,
			{
				index: parsed.index,
				...(parsed.member !== undefined ? { member: parsed.member } : {}),
				branch,
				path: join(ownership.directory, candidateDirName(parsed.index, parsed.member)),
			},
			true,
		);
	}
	return ownership;
}

/** The last queued recovery of each canonical root. */
const recoveryTails = new Map<string, Promise<void>>();

/**
 * Recover restart leftovers without guessing ownership.
 *
 * - cleanup-ready groups are already proven quiescent and are swept;
 * - active groups whose coordinator lease is dead first terminate every
 *   exact, PID-reuse-checked worker lease, then transition and sweep;
 * - live/remote owners, preserved winners, and malformed entries remain
 *   untouched.
 *
 * This function is safe at orchestrator startup and before every compete
 * operation. A failed termination keeps the ownership proof and worktrees.
 * Termination waits without holding the event loop, and recoveries of one
 * root run one at a time, so a compete operation never sweeps a group that a
 * startup recovery is still terminating.
 */
export function recoverCleanupReadyCompeteGroups(
	root: string,
	options: CompeteRecoveryOptions = {},
): Promise<CompeteRecoveryResult> {
	let key: string;
	try {
		key = canonicalRoot(root);
	} catch (err) {
		return Promise.reject(err);
	}
	const run = (recoveryTails.get(key) ?? Promise.resolve()).then(() => recoverCompeteGroups(key, options));
	const tail = run.then(
		() => {},
		() => {},
	);
	recoveryTails.set(key, tail);
	void tail.then(() => {
		if (recoveryTails.get(key) === tail) recoveryTails.delete(key);
	});
	return run;
}

async function recoverCompeteGroups(root: string, options: CompeteRecoveryOptions): Promise<CompeteRecoveryResult> {
	const canonical = canonicalRoot(root);
	const parent = competeParent(canonical);
	const result: CompeteRecoveryResult = { cleaned: [], preserved: [], failed: [] };
	if (!isPlainDirectory(parent)) return result;
	for (const entry of readdirSync(parent, { withFileTypes: true })) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) {
			result.preserved.push(entry.name);
			continue;
		}
		let ownership: CompeteGroupOwnership | null = null;
		let manifest: CompeteGroupManifest | null = null;
		try {
			manifest = readManifest(canonical, entry.name);
			ownership = manifest === null ? null : ownershipFromManifest(manifest);
		} catch {
			// Invalid directory names and malformed claims are unproven.
		}
		if (ownership === null || manifest === null) {
			result.preserved.push(entry.name);
			continue;
		}
		if (ownership.state === "winner-preserved") {
			result.preserved.push(entry.name);
			continue;
		}
		if (ownership.state === "active") {
			if (ownerIsAlive(manifest.owner)) {
				result.preserved.push(entry.name);
				continue;
			}
			const unterminated: CompeteRunLease[] = [];
			for (const run of manifest.runs) if (!(await terminateRunLeaseAsync(run))) unterminated.push(run);
			if (unterminated.length > 0) {
				result.failed.push({
					group: entry.name,
					message: `could not safely terminate ${unterminated.length} leased compete worker(s)`,
				});
				continue;
			}
			if (options.preserveAllActive === true || options.preserveActiveGroups?.has(entry.name) === true) {
				result.preserved.push(entry.name);
				continue;
			}
			try {
				ownership = markCompeteGroupCleanupReady(ownership);
			} catch (err) {
				result.failed.push({ group: entry.name, message: errorMessage(err) });
				continue;
			}
		}
		try {
			cleanupWorktreeGroup(ownership);
			result.cleaned.push(entry.name);
		} catch (err) {
			result.failed.push({ group: entry.name, message: errorMessage(err) });
		}
	}
	return result;
}
