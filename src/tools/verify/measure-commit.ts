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
import { type DeclaredCheck, resolveProjectVerifierExecutionCwd } from "./catalog.js";
import { type MeasureDeclaredCheckOutcome, measureDeclaredCheck } from "./measure.js";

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
 * Every repository path named in `check.command` and its non-root `check.cwd` that exists in either `baseline` or
 * `commit`. `baselinePaths` is the subset present in `baseline` for clean-checkout restoration.
 */
function resolveCheckOwnPaths(
	canonicalRoot: string,
	check: DeclaredCheck,
	baseline: string,
	commit: string,
): { ok: true; allAbsPaths: string[]; baselinePaths: string[] } | { ok: false; reason: string } {
	const execCwd = resolveProjectVerifierExecutionCwd(check.cwd, canonicalRoot);
	if (execCwd instanceof Error) return { ok: false, reason: execCwd.message };
	const relPaths = new Set<string>();
	const relCwd = toPosix(relative(canonicalRoot, execCwd));
	if (
		relCwd.length > 0 &&
		relCwd !== "." &&
		!relativePathEscapes(relCwd) &&
		(existsInCommit(canonicalRoot, baseline, relCwd) || existsInCommit(canonicalRoot, commit, relCwd))
	) {
		relPaths.add(relCwd);
	}
	for (const arg of check.command) {
		const eq = arg.indexOf("=");
		const tokens = eq >= 0 ? [arg, arg.slice(eq + 1)] : [arg];
		for (const token of tokens) {
			if (token.length === 0 || /[\0\r\n]/u.test(token)) continue;
			const abs = isAbsolute(token) ? resolve(token) : resolve(execCwd, token);
			const rel = toPosix(relative(canonicalRoot, abs));
			if (rel.length === 0 || rel === "." || relativePathEscapes(rel)) continue;
			if (existsInCommit(canonicalRoot, baseline, rel) || existsInCommit(canonicalRoot, commit, rel)) {
				relPaths.add(rel);
			}
		}
	}
	const sorted = [...relPaths].sort();
	return {
		ok: true,
		allAbsPaths: sorted.map((rel) => resolve(canonicalRoot, rel)),
		baselinePaths: sorted.filter((rel) => existsInCommit(canonicalRoot, baseline, rel)),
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

/**
 * Measure `commit` in a clean, detached scratch checkout under `hostVerificationSandbox(settings, ...)`,
 * ruling out any commit whose diff from `baseline` modifies the check's own files and restoring those files
 * from `baseline` in the scratch checkout before running the check.
 */
export async function measureCommitInCleanCheckout(
	options: MeasureCommitOptions,
): Promise<MeasureDeclaredCheckOutcome> {
	const { root, commit, check, metric, baseline, settings, signal } = options;
	if (metric.length === 0 || metric.length > 200) {
		return { ok: false, ran: false, reason: "a metric is a non-empty key" };
	}
	if (signal?.aborted) return { ok: false, ran: false, reason: "aborted" };
	const canonicalRoot = realpathSync(root);
	const ownPaths = resolveCheckOwnPaths(canonicalRoot, check, baseline, commit);
	if (!ownPaths.ok) return { ok: false, ran: false, reason: ownPaths.reason };
	const touched = protectedPathsChangedBetween(canonicalRoot, baseline, commit, ownPaths.allAbsPaths);
	if (touched.length > 0) {
		const names = touched.map((path) => toPosix(relative(canonicalRoot, path)));
		return { ok: false, ran: false, reason: `commit modifies check path(s): ${names.join(", ")}` };
	}
	const parent = diskWorktreeParent(canonicalRoot);
	makeDirectorySync(parent, 0o700);
	const checkoutPath = join(parent, `measure-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`);
	if (!isCanonicalWorktreePathInside(parent, checkoutPath)) {
		return { ok: false, ran: false, reason: "measurement checkout path escapes worktree root" };
	}
	git(canonicalRoot, ["worktree", "add", "--detach", checkoutPath, commit]);
	try {
		if (ownPaths.baselinePaths.length > 0) {
			git(checkoutPath, ["checkout", baseline, "--", ...ownPaths.baselinePaths]);
		}
		const baseSandbox = hostVerificationSandbox(settings, { path: checkoutPath, root: canonicalRoot });
		let effectiveSandbox: MainSandboxPolicy | undefined = baseSandbox;
		let env: Record<string, string> | undefined;
		if (baseSandbox !== undefined) {
			const sharedDeps = shareWorktreeDependencies({ root: canonicalRoot, path: checkoutPath });
			if (sharedDeps.readOnlyRoots.length > 0) {
				effectiveSandbox = {
					...baseSandbox,
					readOnlyPaths: [...new Set([...baseSandbox.readOnlyPaths, ...sharedDeps.readOnlyRoots])],
					extraReadableRoots: [...new Set([...(baseSandbox.extraReadableRoots ?? []), ...sharedDeps.readOnlyRoots])],
				};
			}
			if (sharedDeps.sharedVenv) env = sharedVenvEnv();
		}
		const execCommand = remapCheckCommand(canonicalRoot, checkoutPath, check.command);
		return await measureDeclaredCheck({
			cwd: checkoutPath,
			check,
			...(execCommand !== undefined ? { execCommand } : {}),
			metric,
			commit,
			...(signal !== undefined ? { signal } : {}),
			...(effectiveSandbox !== undefined ? { shellSandbox: effectiveSandbox } : {}),
			...(env !== undefined ? { env } : {}),
		});
	} finally {
		removeCleanCheckout(canonicalRoot, checkoutPath);
	}
}
