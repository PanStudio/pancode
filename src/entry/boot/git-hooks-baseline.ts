// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { SHARE_ENV, Worker } from "node:worker_threads";
import {
	createGitHooksFingerprinter,
	emptyGitHooksMemory,
	type GitHooksFingerprint,
	type GitHooksMemory,
} from "../../core/sandbox/git-hooks-fingerprint.js";
import { sourceWorkerUrl } from "../../domains/context/source-worker-url.js";

/** The hooks git could run when the session started, and the listings behind that answer, still keyed by stat. */
export interface GitHooksBaseline {
	fingerprint: GitHooksFingerprint;
	memory: GitHooksMemory;
}

/** Impure: walks the workspace, and lists each repository's git config, on the calling thread. */
export function takeGitHooksBaseline(workspace: string): GitHooksBaseline {
	const memory = emptyGitHooksMemory();
	return { fingerprint: createGitHooksFingerprinter(workspace, memory).fingerprint(), memory };
}

function workerUrl(): URL {
	if (!import.meta.url.endsWith(".ts")) return new URL("./boot/git-hooks-baseline-worker.js", import.meta.url);
	return sourceWorkerUrl(new URL("./git-hooks-baseline-worker.ts", import.meta.url));
}

/**
 * Take the baseline on a worker thread while boot loads its domains: it reads every directory of the workspace and
 * runs git once per repository, which held the terminal's keys for 230 ms and more in a checkout with task worktrees.
 * A worker that fails leaves the walk to this thread, so no session starts without a baseline.
 */
export function startGitHooksBaseline(workspace: string): Promise<GitHooksBaseline> {
	return new Promise<GitHooksBaseline>((resolve, reject) => {
		// A worker's own copy of the environment is case-sensitive on Windows, where `Path` would then hide git from it.
		const worker = new Worker(workerUrl(), { workerData: workspace, execArgv: [], env: SHARE_ENV });
		worker.once("message", resolve);
		worker.once("error", reject);
		worker.once("exit", () => reject(new Error("the git hooks baseline worker ended without an answer")));
	}).catch(() => takeGitHooksBaseline(workspace));
}
