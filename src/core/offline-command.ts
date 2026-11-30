// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * How PanCode runs a uv-based command with the network denied: `pancode prepare` proves a project offline this way,
 * and a pack's board view command runs this way after every turn. The main-session sandbox policy with the network
 * off, uv's own directories as late writable roots (uv locks its cache even for an offline read), and an environment
 * that keeps uv from trying the network it cannot reach.
 */

import { tmpdir } from "node:os";
import path from "node:path";
import { type OfflineNetworkIsolation, uvPassthroughEnv } from "./offline-readiness.js";
import { runCommandVector } from "./safe-exec.js";
import { sandboxAvailability, sandboxNetworkIsolation } from "./sandbox/availability.js";
import { type MainSandboxPolicy, resolveMainSandboxPolicy } from "./sandbox/main-session.js";
import { pancodeCachePath, pancodeConfigPath, pancodeDataPath, pancodeStatePath } from "./xdg.js";

export function offlineCommandEnv(
	source: NodeJS.ProcessEnv,
	existing: Readonly<Record<string, string>> = {},
): Record<string, string> {
	return {
		...uvPassthroughEnv(source, existing),
		UV_OFFLINE: "1",
		UV_PYTHON_DOWNLOADS: "never",
	};
}

/** The network-denied sandbox for `projectRoot`, or `env-only` when this host cannot deny a command the network. */
export function offlineCommandSandbox(
	projectRoot: string,
	writableDirs: ReadonlyArray<string>,
): { policy?: MainSandboxPolicy; isolation: OfflineNetworkIsolation } {
	const availability = sandboxAvailability();
	if (!availability.available || sandboxNetworkIsolation(availability) !== null) {
		return { isolation: "env-only" };
	}
	const extra = [...new Set(writableDirs.filter((dir) => dir.length > 0).map((dir) => path.resolve(dir)))];
	const base = resolveMainSandboxPolicy({
		workspace: projectRoot,
		scratchRoots: [tmpdir()],
		pancodeDirs: [pancodeConfigPath(), pancodeDataPath(), pancodeStatePath(), pancodeCachePath()],
	});
	return {
		isolation: "sandbox",
		policy: {
			...base,
			network: false,
			...(extra.length > 0 ? { lateWritableRoots: extra } : {}),
		},
	};
}

const UV_PROBE_TIMEOUT_MS = 15_000;

/**
 * One of uv's own directories (`uv cache dir`, `uv python dir`, `uv tool dir`), or null when uv cannot say. Asked with
 * `--no-config`: a project's pyproject.toml or uv.toml may name any `cache-dir`, and the answer becomes a writable root
 * of the network-denied sandbox, so only the operator's environment chooses it.
 */
export async function uvDirectory(
	uvBinary: string,
	subcommand: "cache" | "python" | "tool",
	projectRoot: string,
	env: Record<string, string>,
	signal: AbortSignal | undefined,
): Promise<string | null> {
	const result = await runCommandVector(uvBinary, [subcommand, "dir", "--no-config"], {
		cwd: projectRoot,
		workspaceRoot: projectRoot,
		env,
		timeoutMs: UV_PROBE_TIMEOUT_MS,
		...(signal !== undefined ? { signal } : {}),
	});
	if (result.exitCode !== 0) return null;
	const line = result.stdout
		.split(/\r?\n/u)
		.map((entry) => entry.trim())
		.find((entry) => entry.length > 0);
	return line ?? null;
}
