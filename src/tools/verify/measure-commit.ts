// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Measure a committed tree in a clean, detached, sandboxed worktree with the check's own files held to the baseline
 * commit. Shared by compete score selection, batch settlement select, and mid-run submit so measurements never read
 * the operator's live checkout, uncommitted worktree byproducts, or a candidate-rewritten scoring script.
 */
import { randomBytes } from "node:crypto";
import { readdirSync, realpathSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { sha256Hex } from "../../core/hash.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { processAlive } from "../../core/process-identity.js";
import { hostVerificationSandbox } from "../../core/sandbox/host-verification-sandbox.js";
import type { MainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { shareWorktreeDependencies } from "../task-worktree-dependencies.js";
import { protectedPathsChangedBetween } from "../worktree-branch-diff.js";
import { git, gitAsync, isCanonicalWorktreePathInside } from "../worktree-git.js";
import { diskWorktreeParent } from "../worktree-root.js";
import { type DeclaredCheck, pathsNamedByCheck, resolveProjectVerifierExecutionCwd } from "./catalog.js";
import {
	type MeasureDeclaredCheckOutcome,
	measureDeclaredCheck,
	type RestoredScorerClosureSummary,
	validateMeasureMetric,
} from "./measure.js";
import { resolveScorerClosure } from "./scorer-closure.js";

interface MeasureCommitOptions {
	root: string;
	commit: string;
	check: DeclaredCheck;
	metric: string;
	baseline: string;
	settings: Readonly<Pick<PancodeSettings, "safety" | "connections">>;
	signal?: AbortSignal;
}

function toPosix(rel: string): string {
	return rel.replaceAll("\\", "/");
}

function pathsPresentInCommit(
	root: string,
	ref: string,
	candidates: ReadonlyArray<string>,
): { ok: true; paths: Set<string> } | { ok: false; reason: string } {
	if (candidates.length === 0) return { ok: true, paths: new Set() };
	try {
		const out = git(root, ["--literal-pathspecs", "ls-tree", "-r", "-t", "--name-only", "-z", ref, "--", ...candidates]);
		return { ok: true, paths: new Set(out.split("\0").filter((entry) => entry.length > 0)) };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `could not inspect check paths in ${ref.slice(0, 12)}: ${detail}` };
	}
}

/**
 * Every repository path named by `check` (argv entries, numeric reference/inputs, perf baseline, reproduce pins,
 * browser steps) that exists in either `baseline` or `commit`. `check.cwd` is checked for existence in `commit`
 * rather than protected, so legitimate edits inside a package directory are measured, not ruled out.
 */
function resolveCheckOwnPaths(
	canonicalRoot: string,
	check: DeclaredCheck,
	baseline: string,
	commit: string,
): { ok: true; allAbsPaths: string[]; baselinePaths: string[]; relCwd: string } | { ok: false; reason: string } {
	const execCwd = resolveProjectVerifierExecutionCwd(check.cwd, canonicalRoot);
	if (execCwd instanceof Error) return { ok: false, reason: execCwd.message };
	const relCwd = toPosix(relative(canonicalRoot, execCwd));
	const normalizedCwd = relCwd === "." ? "" : relCwd;
	const candidates = pathsNamedByCheck(check, canonicalRoot);
	const cwdCheck = normalizedCwd.length > 0 && !relativePathEscapes(normalizedCwd) ? [normalizedCwd] : [];
	const inBaseline = pathsPresentInCommit(canonicalRoot, baseline, candidates);
	if (!inBaseline.ok) return inBaseline;
	const inCommit = pathsPresentInCommit(canonicalRoot, commit, [...candidates, ...cwdCheck]);
	if (!inCommit.ok) return inCommit;
	if (cwdCheck.length > 0 && !inCommit.paths.has(normalizedCwd)) {
		return { ok: false, reason: `check cwd '${normalizedCwd}' does not exist in commit` };
	}
	const present = candidates.filter((rel) => inBaseline.paths.has(rel) || inCommit.paths.has(rel));
	return {
		ok: true,
		allAbsPaths: present.map((rel) => resolve(canonicalRoot, rel)),
		baselinePaths: present.filter((rel) => inBaseline.paths.has(rel)),
		relCwd: normalizedCwd,
	};
}

/** Disable repository-configured git filter drivers so candidate .gitattributes cannot run filters during checkout. */
function disabledFilterConfigArgs(canonicalRoot: string): string[] {
	const out = git(canonicalRoot, ["config", "--null", "--name-only", "--list"]);
	const args: string[] = [];
	for (const key of out.split("\0")) {
		if (/^filter\..*\.(?:smudge|clean|process|required)$/u.test(key)) {
			args.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
		}
	}
	return args;
}

/** Remap absolute repository paths in `command` into `checkoutPath`, leaving installed dependency dirs intact. */
function remapCheckCommand(
	canonicalRoot: string,
	checkoutPath: string,
	command: ReadonlyArray<string>,
): string[] | undefined {
	let changed = false;
	const move = (value: string): string => {
		if (!isAbsolute(value)) return value;
		const rel = relative(canonicalRoot, resolve(value));
		if (rel.length === 0 || relativePathEscapes(rel)) return value;
		const segments = toPosix(rel).split("/");
		if (segments.includes("node_modules") || segments.includes(".venv")) return value;
		changed = true;
		return resolve(checkoutPath, rel);
	};
	const remapped = command.map((arg) => {
		if (isAbsolute(arg)) return move(arg);
		const eq = arg.indexOf("=");
		if (eq >= 0) {
			const value = arg.slice(eq + 1);
			if (isAbsolute(value)) return `${arg.slice(0, eq + 1)}${move(value)}`;
		}
		return arg;
	});
	return changed ? remapped : undefined;
}

async function removeCleanCheckout(canonicalRoot: string, checkoutPath: string): Promise<void> {
	try {
		await gitAsync(canonicalRoot, ["worktree", "remove", "--force", checkoutPath]);
	} catch {
		// Fall back to direct removal and prune when git worktree remove fails after an aborted or partial checkout.
		rmSync(checkoutPath, { recursive: true, force: true });
		try {
			await gitAsync(canonicalRoot, ["worktree", "prune"]);
		} catch {
			// Best-effort cleanup; preserve the caller's measurement outcome.
		}
	}
}

const HOST_TAG = sha256Hex(hostname()).slice(0, 8);

/** Remove stale `measure-*` scratch checkouts left behind by dead processes on this host. */
async function sweepStaleMeasureCheckouts(canonicalRoot: string, parent: string): Promise<void> {
	let entries: string[];
	try {
		entries = readdirSync(parent);
	} catch {
		return;
	}
	let swept = false;
	for (const name of entries) {
		const match = /^measure-h([0-9a-f]{8})-p(\d+)-/u.exec(name);
		if (match === null || match[1] !== HOST_TAG) continue;
		const ownerPid = Number.parseInt(match[2] as string, 10);
		if (ownerPid === process.pid || processAlive(ownerPid)) continue;
		const target = join(parent, name);
		if (!isCanonicalWorktreePathInside(parent, target)) continue;
		await removeCleanCheckout(canonicalRoot, target);
		swept = true;
	}
	if (swept) {
		try {
			await gitAsync(canonicalRoot, ["worktree", "prune"]);
		} catch {
			// Best-effort prune after sweeping crashed checkouts.
		}
	}
}

interface CleanCommitCheckout {
	canonicalRoot: string;
	path: string;
	shellSandbox?: MainSandboxPolicy;
	env?: Record<string, string>;
}

/**
 * Check out `commit` detached into a scratch worktree under `diskWorktreeParent`, share project dependencies,
 * build `hostVerificationSandbox(settings, ...)`, run `fn`, and always remove the checkout afterward.
 */
export async function withCleanCommitCheckout<T>(
	options: {
		root: string;
		commit: string;
		settings: Readonly<Pick<PancodeSettings, "safety" | "connections">>;
		baseline?: string;
		restorePaths?: ReadonlyArray<string>;
		restoreDirs?: ReadonlyArray<string>;
		removeFiles?: ReadonlyArray<string>;
	},
	fn: (checkout: CleanCommitCheckout) => Promise<T>,
): Promise<T> {
	const canonicalRoot = realpathSync(options.root);
	const parent = diskWorktreeParent(canonicalRoot);
	makeDirectorySync(parent, 0o700);
	await sweepStaleMeasureCheckouts(canonicalRoot, parent);
	const checkoutPath = join(
		parent,
		`measure-h${HOST_TAG}-p${process.pid}-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`,
	);
	if (!isCanonicalWorktreePathInside(parent, checkoutPath)) {
		throw new Error("measurement checkout path escapes worktree root");
	}
	const filterDisable = disabledFilterConfigArgs(canonicalRoot);
	try {
		await gitAsync(canonicalRoot, [...filterDisable, "worktree", "add", "--detach", checkoutPath, options.commit]);
		if (options.baseline !== undefined) {
			const toRestore = [...new Set([...(options.restorePaths ?? []), ...(options.restoreDirs ?? [])])];
			if (toRestore.length > 0) {
				await gitAsync(checkoutPath, [
					...filterDisable,
					"--literal-pathspecs",
					"checkout",
					options.baseline,
					"--",
					...toRestore,
				]);
			}
			const dirs = options.restoreDirs ?? [];
			if (dirs.length > 0) {
				const added = await gitAsync(canonicalRoot, [
					"--literal-pathspecs",
					"diff",
					"--no-renames",
					"--name-only",
					"-z",
					"--diff-filter=A",
					options.baseline,
					options.commit,
					"--",
					...dirs,
				]);
				for (const rel of added.split("\0")) {
					if (rel.length === 0) continue;
					const target = join(checkoutPath, rel);
					if (isCanonicalWorktreePathInside(checkoutPath, target)) rmSync(target, { recursive: true, force: true });
				}
			}
			for (const rel of options.removeFiles ?? []) {
				const target = join(checkoutPath, rel);
				if (isCanonicalWorktreePathInside(checkoutPath, target)) rmSync(target, { recursive: true, force: true });
			}
		}
		const sharedDeps = shareWorktreeDependencies({ root: canonicalRoot, path: checkoutPath });
		const baseSandbox = hostVerificationSandbox(options.settings, { path: checkoutPath, root: canonicalRoot });
		const shellSandbox: MainSandboxPolicy | undefined =
			baseSandbox === undefined || sharedDeps.readOnlyRoots.length === 0
				? baseSandbox
				: {
						...baseSandbox,
						readOnlyPaths: [...new Set([...baseSandbox.readOnlyPaths, ...sharedDeps.readOnlyRoots])],
						extraReadableRoots: [...new Set([...(baseSandbox.extraReadableRoots ?? []), ...sharedDeps.readOnlyRoots])],
					};
		const env = sharedDeps.sharedVenv ? { UV_OFFLINE: "1", UV_NO_SYNC: "1" } : undefined;
		return await fn({
			canonicalRoot,
			path: checkoutPath,
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
			...(env !== undefined ? { env } : {}),
		});
	} finally {
		await removeCleanCheckout(canonicalRoot, checkoutPath);
	}
}

/**
 * Measure `commit` in a clean, detached scratch checkout under `hostVerificationSandbox(settings, ...)`,
 * ruling out any commit whose diff from `baseline` modifies the check's own files and restoring those files
 * from `baseline` in the scratch checkout before running the check.
 */
export async function measureCommitInCleanCheckout(
	options: MeasureCommitOptions,
): Promise<MeasureDeclaredCheckOutcome> {
	const { root, commit, check, metric, baseline, settings, signal } = options;
	const metricError = validateMeasureMetric(metric);
	if (metricError !== null) return { ok: false, ran: false, reason: metricError };
	if (signal?.aborted) return { ok: false, ran: false, reason: "aborted" };
	const canonicalRoot = realpathSync(root);
	const ownPaths = resolveCheckOwnPaths(canonicalRoot, check, baseline, commit);
	if (!ownPaths.ok) return { ok: false, ran: false, reason: ownPaths.reason };
	const touched = protectedPathsChangedBetween(canonicalRoot, baseline, commit, ownPaths.allAbsPaths);
	if (touched.length > 0) {
		const names = touched.map((path) => toPosix(relative(canonicalRoot, path)));
		return { ok: false, ran: false, reason: `commit modifies check path(s): ${names.join(", ")}` };
	}
	const closureResult = resolveScorerClosure({
		root: canonicalRoot,
		baseline,
		commit,
		check,
		ownBaselinePaths: ownPaths.baselinePaths,
		relCwd: ownPaths.relCwd,
	});
	if (!closureResult.ok) return { ok: false, ran: false, reason: closureResult.reason };
	const closure = closureResult.closure;
	const restoreFiles = [...new Set([...ownPaths.baselinePaths, ...closure.files])].sort();
	const allRestored = [
		...new Set([...restoreFiles, ...closure.dirs.map((d) => `${d}/`), ...closure.removeFiles]),
	].sort();
	const restoredClosure: RestoredScorerClosureSummary | undefined =
		allRestored.length > 0 || closure.truncated
			? {
					count: allRestored.length,
					sample: allRestored.slice(0, 5),
					...(closure.truncated ? { truncated: true as const } : {}),
				}
			: undefined;
	try {
		const outcome = await withCleanCommitCheckout(
			{
				root: canonicalRoot,
				commit,
				settings,
				baseline,
				restorePaths: restoreFiles,
				restoreDirs: closure.dirs,
				removeFiles: closure.removeFiles,
			},
			async (checkout) => {
				const execCommand = remapCheckCommand(checkout.canonicalRoot, checkout.path, check.command);
				return await measureDeclaredCheck({
					cwd: checkout.path,
					check,
					...(execCommand !== undefined ? { execCommand } : {}),
					metric,
					commit,
					...(signal !== undefined ? { signal } : {}),
					...(checkout.shellSandbox !== undefined ? { shellSandbox: checkout.shellSandbox } : {}),
					...(checkout.env !== undefined ? { env: checkout.env } : {}),
				});
			},
		);
		return outcome.ran && restoredClosure !== undefined ? { ...outcome, restoredClosure } : outcome;
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, ran: false, reason: `clean checkout setup failed: ${detail}` };
	}
}
