// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitCommitAttributionEnabled, landCommitAttribution } from "../core/git-commit-attribution.js";
import { withoutRepositoryEnv } from "../core/internal-git.js";
import type { LandingReceipt } from "../core/telemetry/run-schemas.js";
import {
	captureWikiLandingAfter,
	captureWikiLandingBefore,
	scheduleWikiLandingOffer,
} from "../domains/context/index.js";
import { WORKTREE_DESTINATION_BUSY } from "./task-worktree-reasons.js";
import { hostCommitIdentity, nullDelimitedPaths } from "./worktree-commit.js";
import { git, gitBytes, gitErrorOutput, gitFailureReason } from "./worktree-git.js";

const PUT_BACK_BATCH = 256;

function onDisk(path: string): boolean {
	try {
		// Not `existsSync`: a dangling symlink is the operator's too.
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Git checks every path of a merge before it writes one, but a write that then fails (a folder the operator may not
 * write, a full disk) stops it halfway: HEAD stays, and the files it had replaced read as the operator's own edits,
 * which every later landing refuses over. Call this before the merge. The step it returns puts exactly those files
 * back and answers "", or a clause naming the ones it could not.
 */
export function undoHalfMerge(root: string, target: string): () => string {
	const top = git(root, ["rev-parse", "--show-toplevel"]);
	const head = git(top, ["rev-parse", "HEAD"]);
	const changed = (range: string): string[] =>
		nullDelimitedPaths(
			gitBytes(top, ["diff", "--name-only", "--no-renames", "-z", range], { maxBuffer: 64 * 1024 * 1024 }),
		);
	const incoming = new Set(changed(`${head}...${target}`));
	const edited = new Set(changed(head));
	// The outermost path that is not there yet for each file the merge adds, so a folder it made goes too.
	const added = new Set<string>();
	for (const entry of incoming) {
		if (onDisk(join(top, entry))) continue;
		let path = entry;
		while (dirname(path) !== "." && !onDisk(join(top, dirname(path)))) path = dirname(path);
		added.add(path);
	}
	const replaced = (): string[] => changed(head).filter((entry) => incoming.has(entry) && !edited.has(entry));
	return () => {
		try {
			if (git(top, ["rev-parse", "HEAD"]) !== head) return "";
			for (const path of added) rmSync(join(top, path), { recursive: true, force: true });
			const paths = replaced();
			// From the index, which a stopped merge never wrote; `checkout` would need to lock it on the same full disk.
			for (let index = 0; index < paths.length; index += PUT_BACK_BATCH)
				git(top, ["checkout-index", "-f", "--", ...paths.slice(index, index + PUT_BACK_BATCH)]);
		} catch {
			// What is still changed is read and named below.
		}
		const left = [...[...added].filter((path) => onDisk(join(top, path))), ...replaced()].sort();
		if (left.length === 0) return "";
		return `Git stopped halfway and could not put back ${left.slice(0, 10).join(", ")}${left.length > 10 ? ` and ${left.length - 10} more` : ""} in ${top}, which hold the branch's version`;
	};
}

/**
 * The receipt of a landing that moved the destination from `before` to `landed`, the same commit when nothing merged.
 * Undefined when Git cannot say: the destination has already moved, so an unreadable receipt never fails the landing.
 */
export function landingReceipt(
	root: string,
	source: string,
	before: string,
	landed: string,
): LandingReceipt | undefined {
	try {
		const [from, after, treeBefore, tree] = git(root, [
			"rev-parse",
			before,
			landed,
			`${before}^{tree}`,
			`${landed}^{tree}`,
		]).split("\n");
		if (!from || !after || !tree) return undefined;
		return { version: 1, source, before: from, after, tree, changed: treeBefore !== tree };
	} catch {
		return undefined;
	}
}

export function mergeWorktreeBranch(
	root: string,
	branch: string,
	identity: string,
	/** Merge commit message; git's default names `branch`, which reads badly when it is a commit id. */
	message?: string,
	/** Recipe id of the agent that materially authored the merged branch, when known. */
	agentId?: string,
): { ok: true; landing?: LandingReceipt } | { ok: false; reason: string; code?: typeof WORKTREE_DESTINATION_BUSY } {
	let mergeAttempted = false;
	let targetCommit: string | undefined;
	let mergeHeadPath: string | undefined;
	let undo: (() => string) | undefined;
	// Conflict-path reporting parses Git diagnostics, so merge subprocesses need a stable locale.
	const { authorship, message: attributed } = landCommitAttribution(
		root,
		message ?? `Merge branch '${branch}'`,
		agentId === undefined ? {} : { agentId },
	);
	const mergeEnv = { ...withoutRepositoryEnv(), ...authorship?.env, LC_ALL: "C", LANGUAGE: "" };
	const mergeMessage = gitCommitAttributionEnabled() ? attributed : message;
	try {
		targetCommit = git(root, ["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`]);
		const gitDir = git(root, ["rev-parse", "--absolute-git-dir"]);
		mergeHeadPath = join(gitDir, "MERGE_HEAD");
		// A task must not interrupt the operator's partially completed Git operation.
		const operation = gitOperationInProgress(gitDir);
		if (operation !== null) {
			return {
				ok: false,
				code: WORKTREE_DESTINATION_BUSY,
				reason: `Cannot merge: a ${operation} is already in progress in the destination checkout.`,
			};
		}
		const landingBefore = captureWikiLandingBefore(root);
		// The wiki capture is null on a detached HEAD, which a merge still moves.
		const headBefore = landingBefore?.before ?? git(root, ["rev-parse", "HEAD"]);
		undo = undoHalfMerge(root, targetCommit);
		mergeAttempted = true;
		git(
			root,
			[
				...hostCommitIdentity(root, identity),
				// An autostash merges over the operator's WIP, exits 0 and leaves the restore conflicted; refuse instead.
				"-c",
				"merge.autoStash=false",
				"merge",
				"--no-edit",
				"--no-verify",
				...(mergeMessage !== undefined ? ["-m", mergeMessage] : []),
				branch,
			],
			{ env: mergeEnv },
		);
		scheduleWikiLandingOffer(captureWikiLandingAfter(root, landingBefore, { kind: "ff-or-merge", target: targetCommit }));
		const landing = landingReceipt(root, targetCommit, headBefore, "HEAD");
		return { ok: true, ...(landing !== undefined ? { landing } : {}) };
	} catch (error) {
		const stdout = gitErrorOutput(error, "stdout");
		const conflictLines = stdout.split(/\r?\n/).filter((line) => line.startsWith("CONFLICT "));
		const status = error !== null && typeof error === "object" && "status" in error ? error.status : undefined;
		const reportsConflict = mergeAttempted && status === 1 && conflictLines.length > 0;
		let mergeLeftInProgress = false;
		// Exit 128 refuses an operator's merge, including a same-oid merge with unresolved index entries.
		// Only exit 1 can own cleanup, and the pin protects a branch moved before Git runs.
		if (mergeAttempted && targetCommit !== undefined && mergeHeadPath !== undefined) {
			try {
				if (existsSync(mergeHeadPath)) {
					if (status === 128) {
						return {
							ok: false,
							code: WORKTREE_DESTINATION_BUSY,
							reason: gitFailureReason(error, "Cannot merge: a merge is already in progress in the destination checkout."),
						};
					}
					if (status === 1 && readFileSync(mergeHeadPath, "utf8").trim() === targetCommit) {
						git(root, ["merge", "--abort"], { env: mergeEnv });
					} else {
						mergeLeftInProgress = true;
					}
				}
			} catch {
				return {
					ok: false,
					reason: `Git left this task merge in progress; run git merge --abort in ${root}`,
				};
			}
		}
		const left = mergeLeftInProgress ? "" : (undo?.() ?? "");
		const reason = reportsConflict
			? `Merge conflict: ${conflictLines.join(" ")}`
			: gitFailureReason(error, "Git could not merge the branch.");
		return {
			ok: false,
			reason: `${reason}${mergeLeftInProgress ? ` ; this task merge was left in progress; run git merge --abort in ${root}` : left.length > 0 ? `; ${left}` : ""}`,
		};
	}
}

/** The Git operation an operator left in progress in `gitDir`, or null when none is. */
export function gitOperationInProgress(gitDir: string): string | null {
	for (const [marker, operation] of [
		["MERGE_HEAD", "merge"],
		["CHERRY_PICK_HEAD", "cherry-pick"],
		["REVERT_HEAD", "revert"],
		["rebase-merge", "rebase"],
		["rebase-apply", "rebase"],
		["sequencer", "cherry-pick or revert sequence"],
	] as const) {
		if (existsSync(join(gitDir, marker))) return operation;
	}
	return null;
}
