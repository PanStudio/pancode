// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Measure a committed tree in a clean, detached, sandboxed worktree with the check's own files held to the baseline
 * commit. Shared by compete score selection, batch settlement select, and mid-run submit so measurements never read
 * the operator's live checkout, uncommitted worktree byproducts, or a candidate-rewritten scoring script.
 */
import { randomBytes } from "node:crypto";
import { realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { hostVerificationSandbox } from "../../core/sandbox/host-verification-sandbox.js";
import type { MainSandboxPolicy } from "../../core/sandbox/main-session.js";
import { shareWorktreeDependencies } from "../task-worktree-dependencies.js";
import { protectedPathsChangedBetween } from "../worktree-branch-diff.js";
import { git, isCanonicalWorktreePathInside } from "../worktree-git.js";
import { diskWorktreeParent } from "../worktree-root.js";
import { type DeclaredCheck, pathsNamedByCheck, resolveProjectVerifierExecutionCwd } from "./catalog.js";
import { type MeasureDeclaredCheckOutcome, measureDeclaredCheck, validateMeasureMetric } from "./measure.js";

export interface MeasureCommitOptions {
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

function existsInCommit(root: string, ref: string, relPosix: string): boolean {
	try {
		git(root, ["cat-file", "-e", `${ref}:${relPosix}`]);
		return true;
	} catch {
		return false;
	}
}

/**
 * Every repository path named by `check` (argv entries, numeric reference/inputs, perf baseline, reproduce pins,
 * browser steps, plus a non-root `check.cwd`) that exists in either `baseline` or `commit`.
 */
function resolveCheckOwnPaths(
	canonicalRoot: string,
	check: DeclaredCheck,
	baseline: string,
	commit: string,
): { ok: true; allAbsPaths: string[]; baselinePaths: string[] } | { ok: false; reason: string } {
	const execCwd = resolveProjectVerifierExecutionCwd(check.cwd, canonicalRoot);
	if (execCwd instanceof Error) return { ok: false, reason: execCwd.message };
	const relCwd = toPosix(relative(canonicalRoot, execCwd));
	const candidates = new Set(pathsNamedByCheck(check, canonicalRoot));
	if (relCwd.length > 0 && relCwd !== "." && !relativePathEscapes(relCwd)) candidates.add(relCwd);
	const present = [...candidates]
		.filter((rel) => existsInCommit(canonicalRoot, baseline, rel) || existsInCommit(canonicalRoot, commit, rel))
		.sort();
	return {
		ok: true,
		allAbsPaths: present.map((rel) => resolve(canonicalRoot, rel)),
		baselinePaths: present.filter((rel) => existsInCommit(canonicalRoot, baseline, rel)),
	};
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

function sharedVenvEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) env[key] = value;
	}
	env.UV_OFFLINE = "1";
	env.UV_NO_SYNC = "1";
	return env;
}

function removeCleanCheckout(canonicalRoot: string, checkoutPath: string): void {
	try {
		git(canonicalRoot, ["worktree", "remove", "--force", checkoutPath]);
	} catch {
		// Fall back to direct removal and prune when git worktree remove fails after an aborted or partial checkout.
		rmSync(checkoutPath, { recursive: true, force: true });
		try {
			git(canonicalRoot, ["worktree", "prune"]);
		} catch {
			// Best-effort cleanup; preserve the caller's measurement outcome.
		}
	}
}

export interface CleanCommitCheckout {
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
	},
	fn: (checkout: CleanCommitCheckout) => Promise<T>,
): Promise<T> {
	const canonicalRoot = realpathSync(options.root);
	const parent = diskWorktreeParent(canonicalRoot);
	makeDirectorySync(parent, 0o700);
	const checkoutPath = join(parent, `measure-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);
	if (!isCanonicalWorktreePathInside(parent, checkoutPath)) {
		throw new Error("measurement checkout path escapes worktree root");
	}
	git(canonicalRoot, ["worktree", "add", "--detach", checkoutPath, options.commit]);
	try {
		if (options.baseline !== undefined && options.restorePaths !== undefined && options.restorePaths.length > 0) {
			git(checkoutPath, ["checkout", options.baseline, "--", ...options.restorePaths]);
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
		const env = sharedDeps.sharedVenv ? sharedVenvEnv() : undefined;
		return await fn({
			canonicalRoot,
			path: checkoutPath,
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
			...(env !== undefined ? { env } : {}),
		});
	} finally {
		removeCleanCheckout(canonicalRoot, checkoutPath);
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
	return await withCleanCommitCheckout(
		{ root: canonicalRoot, commit, settings, baseline, restorePaths: ownPaths.baselinePaths },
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
}
