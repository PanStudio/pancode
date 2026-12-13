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
import { componentNpmEnv, componentSearchDirs, usesOperatorComponents } from "./components.js";
import { inspectInstallation } from "./install-method.js";

/** The package's resolved entry under a private install prefix, or null when the prefix lacks it. */
export function resolvePackageInPrefix(prefix: string, packageName: string): string | null {
	if (!existsSync(join(prefix, "node_modules", packageName))) return null;
	// Once the package exists, bad exports, missing entry files and malformed metadata are broken installs.
	return createRequire(join(prefix, "package.json")).resolve(packageName);
}

/** Per-user component (this process's, then the operator's), then a package-local or development install. */
export function resolveNpmComponentEntry(componentId: string, version: string, packageName: string): string | null {
	for (const prefix of componentSearchDirs(componentId, version)) {
		const component = resolvePackageInPrefix(prefix, packageName);
		if (component) return component;
	}
	const require = createRequire(join(inspectInstallation().root, "package.json"));
	try {
		return require.resolve(packageName);
	} catch (error) {
		const installed = require.resolve.paths(packageName)?.some((dir) => existsSync(join(dir, packageName)));
		if (!installed && (error as NodeJS.ErrnoException).code === "MODULE_NOT_FOUND") return null;
		throw error;
	}
}

interface EnsureNpmComponentInput {
	target: () => string;
	resolveEntry: () => string | null;
	blocked?: () => boolean;
	confirmPrompt: string;
	unavailableError: () => Error;
	install: (options: { signal?: AbortSignal }) => Promise<string>;
	attempts: Map<string, Promise<void>>;
	options: { confirm?: (question: string) => Promise<boolean>; signal?: AbortSignal };
}

/** Single-flight component confirmation and install, shared across parallel callers for one target prefix. */
export async function ensureNpmComponent(input: EnsureNpmComponentInput): Promise<void> {
	input.options.signal?.throwIfAborted();
	if (input.resolveEntry()) return;
	const confirm = input.options.confirm;
	if (!confirm || input.blocked?.() || usesOperatorComponents()) throw input.unavailableError();
	const target = input.target();
	let attempt = input.attempts.get(target);
	if (!attempt) {
		let settled = false;
		const created = (async () => {
			try {
				if (!(await confirm(input.confirmPrompt))) throw input.unavailableError();
				await input.install(input.options);
			} finally {
				settled = true;
				if (input.attempts.get(target) === attempt) input.attempts.delete(target);
			}
		})();
		attempt = created;
		if (!settled) input.attempts.set(target, attempt);
	}
	await attempt;
	input.options.signal?.throwIfAborted();
}

/** Managed installations must use their paired npm; unmanaged Linux may supply npm elsewhere. */
function resolveComponentNpmCommand(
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

interface StagedNpmContext {
	staging: string;
	node: string;
	env: Record<string, string>;
	runCommandVector: typeof RunCommandVector;
}

interface StageNpmComponentOptions {
	target: string;
	packageName: string;
	version: string;
	npmArgs?: ReadonlyArray<string>;
	preparedPrefixHint?: string;
	lockTimeoutMs: number;
	signal?: AbortSignal;
	isInstalled: (target: string) => boolean;
	npmFailureMessage: (result: SafeCommandResult) => string;
	afterNpm: (context: StagedNpmContext) => Promise<void>;
}

/**
 * Lock a component target directory, skip when a usable install already sits
 * there, install the pinned npm package into a sibling staging directory, run
 * component-specific verification/post-install steps, and swap atomically.
 */
export async function stageNpmComponent(options: StageNpmComponentOptions): Promise<string> {
	options.signal?.throwIfAborted();
	const { target } = options;
	pancodeDataDir();
	makeDirectorySync(dirname(target));
	return withStateFileLock(
		target,
		async () => {
			let present = false;
			try {
				present = options.isInstalled(target);
			} catch {
				// A broken install in this user's own component prefix is replaced from clean staging below.
			}
			if (present) return target;
			const installation = inspectInstallation();
			const node = installation.installer?.node ?? process.execPath;
			const npm = resolveComponentNpmCommand(node, installation.installer !== undefined, options.preparedPrefixHint);
			const staging = mkdtempSync(join(dirname(target), `.${options.version}-`));
			const env = componentNpmEnv(node);
			try {
				const { runCommandVector } = await import("../../core/safe-exec.js");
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
				return target;
			} finally {
				rmSync(staging, { recursive: true, force: true });
			}
		},
		{ timeoutMs: options.lockTimeoutMs, ...(options.signal ? { signal: options.signal } : {}) },
	);
}
