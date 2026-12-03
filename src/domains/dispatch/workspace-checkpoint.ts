// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mkdtempSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileAsync, gitExecFileSync } from "../../core/internal-git-run.js";
import { buildSafeToolEnv } from "../../core/safe-exec.js";

/** Stable recovery namespace; labels never enter Git's ref grammar unchecked. */
export function workspaceCheckpointRef(kind: "loop" | "compete", identity: string): string {
	return `refs/pancode/${kind}/${sha256Hex(identity)}`;
}

export interface WorkspaceCommitSnapshot {
	commit: string;
	tree: string;
}

function checkpointEnv(directory: string) {
	return buildSafeToolEnv({
		GIT_INDEX_FILE: join(directory, "index"),
		GIT_AUTHOR_NAME: "PanCode checkpoint",
		GIT_AUTHOR_EMAIL: "checkpoint@pancode.invalid",
		GIT_COMMITTER_NAME: "PanCode checkpoint",
		GIT_COMMITTER_EMAIL: "checkpoint@pancode.invalid",
	});
}

/**
 * Automatic preservation must not run repository-configured filter commands.
 * Names stay argv values; Git's ordinary text normalization still applies.
 */
function appendDisabledFilterConfig(config: string[], configOutput: string): void {
	for (const key of configOutput.split("\0")) {
		if (/^filter\..*\.(?:clean|process|required)$/.test(key)) {
			config.push("-c", `${key}=${key.endsWith(".required") ? "false" : ""}`);
		}
	}
}

/**
 * Capture tracked and nonignored untracked state into a commit without modifying HEAD or the user's index.
 * When `ref` is supplied, pins the commit at that ref (idempotent if the ref already exists).
 */
function captureCommitSnapshot(cwd: string, message: string, ref?: string): WorkspaceCommitSnapshot {
	const directory = mkdtempSync(join(tmpdir(), "pancode-checkpoint-index-"));
	const env = checkpointEnv(directory);
	const config = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
	const git = (args: string[]) =>
		gitExecFileSync(["-C", cwd, ...config, ...args], {
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
			timeout: 30000,
			maxBuffer: 1024 * 1024,
		}).trim();
	try {
		if (ref !== undefined) {
			try {
				const existing = git(["rev-parse", "--verify", `${ref}^{commit}`]);
				const existingTree = git(["rev-parse", "--verify", `${existing}^{tree}`]);
				return { commit: existing, tree: existingTree };
			} catch {
				/* First capture owns this immutable reference. */
			}
		}
		// A repository with no commits checkpoints as a parentless commit from an
		// empty index rather than failing on rev-parse (D4).
		let head: string | null;
		try {
			head = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		} catch {
			head = null;
		}
		appendDisabledFilterConfig(config, git(["config", "--null", "--name-only", "--list"]));
		git(head === null ? ["read-tree", "--empty"] : ["read-tree", head]);
		git(["add", "-A", "--", "."]);
		const tree = git(["write-tree"]);
		const commit = git(["commit-tree", "--no-gpg-sign", tree, ...(head === null ? [] : ["-p", head]), "-m", message]);
		if (ref !== undefined) git(["update-ref", ref, commit, ""]);
		return { commit, tree };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

/** Async variant of {@link captureCommitSnapshot} so mid-run submits do not block the orchestrator event loop. */
export async function captureCommitSnapshotAsync(
	cwd: string,
	message: string,
	ref?: string,
): Promise<WorkspaceCommitSnapshot> {
	const directory = await mkdtemp(join(tmpdir(), "pancode-checkpoint-index-"));
	const env = checkpointEnv(directory);
	const config = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
	const git = async (args: string[]) =>
		(
			await gitExecFileAsync(["-C", cwd, ...config, ...args], {
				env,
				encoding: "utf8",
				timeout: 30000,
				maxBuffer: 1024 * 1024,
			})
		).stdout.trim();
	try {
		if (ref !== undefined) {
			try {
				const existing = await git(["rev-parse", "--verify", `${ref}^{commit}`]);
				const existingTree = await git(["rev-parse", "--verify", `${existing}^{tree}`]);
				return { commit: existing, tree: existingTree };
			} catch {
				/* First capture owns this immutable reference. */
			}
		}
		// A repository with no commits checkpoints as a parentless commit from an
		// empty index rather than failing on rev-parse (D4).
		let head: string | null;
		try {
			head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
		} catch {
			head = null;
		}
		appendDisabledFilterConfig(config, await git(["config", "--null", "--name-only", "--list"]));
		await git(head === null ? ["read-tree", "--empty"] : ["read-tree", head]);
		await git(["add", "-A", "--", "."]);
		const tree = await git(["write-tree"]);
		const commit = await git([
			"commit-tree",
			"--no-gpg-sign",
			tree,
			...(head === null ? [] : ["-p", head]),
			"-m",
			message,
		]);
		if (ref !== undefined) await git(["update-ref", ref, commit, ""]);
		return { commit, tree };
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}

/** Capture tracked and nonignored untracked state without modifying HEAD or the user's index.
 * The immutable ref makes retries idempotent and keeps the object alive across GC. */
export function captureWorkspaceCheckpoint(cwd: string, ref: string, message: string): string {
	if (!/^refs\/pancode\/(loop|compete)\/[a-f0-9]{64}$/.test(ref)) throw new Error("invalid workspace checkpoint ref");
	captureCommitSnapshot(cwd, message, ref);
	return ref;
}
