// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import type { runCommandVector as RunCommandVector, SafeCommandResult } from "../../core/safe-exec.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import { pancodeDataDir } from "../../core/xdg.js";
import { findExecutableOnPath } from "../../lib/programs/resolve.js";
import { componentNpmEnv } from "./components.js";
import { inspectInstallation } from "./install-method.js";

/** The package's resolved entry under a private install prefix, or null when the prefix lacks it. */
export function resolvePackageInPrefix(prefix: string, packageName: string): string | null {
	if (!existsSync(join(prefix, "node_modules", packageName))) return null;
	// Once the package exists, bad exports, missing entry files and malformed metadata are broken installs.
	return createRequire(join(prefix, "package.json")).resolve(packageName);
}

/** Managed installations must use their paired npm; unmanaged Linux may supply npm elsewhere. */
export function resolveComponentNpmCommand(
	node: string,
	managed: boolean,
	preparedPrefixHint = "",
): { file: string; args: string[] } {
	const paired =
		process.platform === "win32"
			? join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js")
			: join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
	if (existsSync(paired)) return { file: node, args: [paired] };
	if (!managed && process.platform !== "win32") {
		const executable = findExecutableOnPath("npm");
		if (executable) {
			const entry = realpathSync(executable);
			// Distribution npm launchers commonly symlink directly to npm-cli.js.
			return entry.endsWith(".js") ? { file: node, args: [entry] } : { file: executable, args: [] };
		}
	}
	throw new Error(
		`No npm available for Node at ${node}${managed ? " in its managed runtime" : " beside Node or on PATH"}. Install npm through your system's supported method${managed ? " or repair the managed runtime" : " and put it on PATH"}${preparedPrefixHint}. PanCode will not download Node or npm.`,
	);
}

export interface StagedNpmContext {
	staging: string;
	node: string;
	env: Record<string, string>;
	runCommandVector: typeof RunCommandVector;
}

export interface StageNpmComponentOptions<T> {
	target: string;
	packageName: string;
	version: string;
	npmArgs?: ReadonlyArray<string>;
	preparedPrefixHint?: string;
	lockTimeoutMs: number;
	signal?: AbortSignal;
	extraEnv?: (staging: string) => Record<string, string>;
	onBeforeNpm?: () => void;
	resolveExisting: (target: string) => T | null;
	npmFailureMessage: (result: SafeCommandResult) => string;
	afterNpm: (context: StagedNpmContext) => Promise<void>;
	resolveInstalled: (target: string) => T;
}

/**
 * Lock a component target directory, skip when a usable install already sits
 * there, install the pinned npm package into a sibling staging directory, run
 * component-specific verification/post-install steps, and swap atomically.
 */
export async function stageNpmComponent<T>(options: StageNpmComponentOptions<T>): Promise<T> {
	options.signal?.throwIfAborted();
	const { target } = options;
	pancodeDataDir();
	makeDirectorySync(dirname(target));
	return withStateFileLock(
		target,
		async () => {
			let existing: T | null = null;
			try {
				existing = options.resolveExisting(target);
			} catch {
				// A broken install in this user's own component prefix is replaced from clean staging below.
			}
			if (existing !== null) return existing;
			const installation = inspectInstallation();
			const node = installation.installer?.node ?? process.execPath;
			const npm = resolveComponentNpmCommand(node, installation.installer !== undefined, options.preparedPrefixHint);
			const staging = mkdtempSync(join(dirname(target), `.${options.version}-`));
			const env = { ...componentNpmEnv(node), ...options.extraEnv?.(staging) };
			try {
				const { runCommandVector } = await import("../../core/safe-exec.js");
				options.onBeforeNpm?.();
				const result = await runCommandVector(
					npm.file,
					[
						...npm.args,
						"install",
						"--prefix",
						staging,
						"--save-exact",
						"--omit=dev",
						...(options.npmArgs ?? []),
						`${options.packageName}@${options.version}`,
					],
					{
						cwd: staging,
						workspaceRoot: staging,
						env,
						timeoutMs: 10 * 60_000,
						...(options.signal ? { signal: options.signal } : {}),
					},
				);
				options.signal?.throwIfAborted();
				if (result.exitCode !== 0) throw new Error(options.npmFailureMessage(result));
				await options.afterNpm({ staging, node, env, runCommandVector });
				options.signal?.throwIfAborted();
				rmSync(target, { recursive: true, force: true });
				renameSync(staging, target);
				return options.resolveInstalled(target);
			} finally {
				rmSync(staging, { recursive: true, force: true });
			}
		},
		{ timeoutMs: options.lockTimeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
	);
}
