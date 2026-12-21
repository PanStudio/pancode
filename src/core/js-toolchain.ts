// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure JavaScript package-manager resolution, argv construction, PATH overlay,
 * and availability checks. Shared by workspace orientation, `verify`, and host
 * verification so every surface agrees on which manager runs and distinguishes
 * an unavailable JS toolchain from a failed check.
 */
import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { scrubSandboxEnv } from "./sandbox/env-scrub.js";
import { type MainSandboxPolicy, planMainSandboxSpawn } from "./sandbox/main-session.js";
import { isValidSemVerRange, parseSemVer, satisfiesSemVerRange } from "./semver.js";

export type JsPackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface ToolchainUnavailable {
	executable: string;
	reason: string;
	remedy: string;
}

export interface JsManifestMetadata {
	packageManager?: string;
	enginesNode?: string;
}

const MANIFEST_CAP_BYTES = 1024 * 1024;
const NODE_VERSION_PROBE_TIMEOUT_MS = 2_000;
const NODE_VERSION_PROBE_MAX_BUFFER = 64 * 1024;

export const TOOLCHAIN_UNAVAILABLE_MAX_EXECUTABLE_CHARS = 128;
export const TOOLCHAIN_UNAVAILABLE_MAX_REASON_CHARS = 512;
export const TOOLCHAIN_UNAVAILABLE_MAX_REMEDY_CHARS = 512;
const MAX_DECLARED_MANAGER_PREVIEW_CHARS = 64;

function clipUnavailableText(value: string, maxLength: number, fallback: string): string {
	const normalized = value.trim();
	if (normalized.length === 0) return fallback.slice(0, maxLength);
	if (normalized.length <= maxLength) return normalized;
	return maxLength > 1 ? `${normalized.slice(0, maxLength - 1)}…` : normalized.slice(0, maxLength);
}

/** Enforce persisted telemetry schema bounds (`minLength: 1`, `maxLength: 128/512/512`) on `ToolchainUnavailable`. */
export function boundToolchainUnavailable(unavailable: ToolchainUnavailable): ToolchainUnavailable {
	return {
		executable: clipUnavailableText(unavailable.executable, TOOLCHAIN_UNAVAILABLE_MAX_EXECUTABLE_CHARS, "toolchain"),
		reason: clipUnavailableText(
			unavailable.reason,
			TOOLCHAIN_UNAVAILABLE_MAX_REASON_CHARS,
			"required toolchain is unavailable",
		),
		remedy: clipUnavailableText(
			unavailable.remedy,
			TOOLCHAIN_UNAVAILABLE_MAX_REMEDY_CHARS,
			"Install the required toolchain and ensure it is on PATH.",
		),
	};
}

export function isJsPackageManager(value: string): value is JsPackageManager {
	return value === "npm" || value === "pnpm" || value === "yarn" || value === "bun";
}

function parsePackageManagerField(value: unknown): JsPackageManager | null {
	if (typeof value !== "string") return null;
	const name = value.trim().split("@")[0];
	return name !== undefined && isJsPackageManager(name) ? name : null;
}

export function isDeclaredPackageManagerFor(
	declaredPackageManager: string | undefined,
	manager: JsPackageManager,
): boolean {
	return parsePackageManagerField(declaredPackageManager) === manager;
}

export function jsPackageManagerForArgv(argv: ReadonlyArray<string>): JsPackageManager | null {
	const rawExecutable = argv[0];
	if (rawExecutable === undefined || rawExecutable.length === 0) return null;
	const base = path
		.basename(rawExecutable)
		.toLowerCase()
		.replace(/\.(?:exe|cmd|bat|com)$/u, "");
	return isJsPackageManager(base) ? base : null;
}

export function parseJsManifestMetadata(rawJson: string): JsManifestMetadata | null {
	try {
		const parsed: unknown = JSON.parse(rawJson);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
		const record = parsed as Record<string, unknown>;
		const packageManager = typeof record.packageManager === "string" ? record.packageManager : undefined;
		const engines =
			record.engines !== null && typeof record.engines === "object" && !Array.isArray(record.engines)
				? (record.engines as Record<string, unknown>)
				: undefined;
		const enginesNode = typeof engines?.node === "string" ? engines.node : undefined;
		return {
			...(packageManager !== undefined ? { packageManager } : {}),
			...(enginesNode !== undefined ? { enginesNode } : {}),
		};
	} catch {
		return null;
	}
}

function containedRegularFile(filePath: string, realRoot: string): string | null {
	try {
		const realFile = realpathSync(filePath);
		const rel = path.relative(realRoot, realFile);
		if (rel === "" || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
		return statSync(realFile).isFile() ? realFile : null;
	} catch {
		return null;
	}
}

function lockfileManagerInDir(dir: string, realRoot: string): JsPackageManager | null {
	if (containedRegularFile(path.join(dir, "pnpm-lock.yaml"), realRoot) !== null) return "pnpm";
	if (containedRegularFile(path.join(dir, "yarn.lock"), realRoot) !== null) return "yarn";
	if (
		containedRegularFile(path.join(dir, "bun.lock"), realRoot) !== null ||
		containedRegularFile(path.join(dir, "bun.lockb"), realRoot) !== null
	) {
		return "bun";
	}
	if (containedRegularFile(path.join(dir, "package-lock.json"), realRoot) !== null) return "npm";
	return null;
}

function readContainedManifest(dir: string, realRoot: string): JsManifestMetadata | null {
	const file = containedRegularFile(path.join(dir, "package.json"), realRoot);
	if (file === null) return null;
	let fd: number | undefined;
	try {
		fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > MANIFEST_CAP_BYTES) return null;
		return parseJsManifestMetadata(readFileSync(fd, "utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close on an already-failed descriptor.
			}
		}
	}
}

/**
 * Resolve the JS package manager for `cwd`.
 * Precedence:
 * 1. Allowlisted `packageManager` field (`npm|pnpm|yarn|bun` before `@`) — never substituted.
 * 2. Contained lockfile in `cwd` (`pnpm-lock.yaml`, `yarn.lock`, `bun.lock`/`bun.lockb`, `package-lock.json`).
 * 3. Ancestor directories up to `containmentRoot` when `cwd` is a nested workspace package.
 * 4. Default `"npm"`.
 *
 * Pass `declaredPackageManager: null` when the caller already parsed `cwd/package.json` and found no
 * `packageManager` field, or omit/`undefined` to read `cwd/package.json` here.
 */
export function resolveJsPackageManager(
	cwd: string,
	declaredPackageManager?: unknown,
	containmentRoot: string = cwd,
): JsPackageManager {
	const declared = parsePackageManagerField(declaredPackageManager);
	if (declared !== null) return declared;
	let realRoot: string;
	let realCwd: string;
	try {
		realRoot = realpathSync(containmentRoot);
		realCwd = realpathSync(cwd);
	} catch {
		return "npm";
	}
	if (declaredPackageManager === undefined) {
		const localManifest = readContainedManifest(realCwd, realRoot);
		const localDeclared = parsePackageManagerField(localManifest?.packageManager);
		if (localDeclared !== null) return localDeclared;
	}
	const localLock = lockfileManagerInDir(realCwd, realRoot);
	if (localLock !== null) return localLock;
	let current = realCwd;
	for (;;) {
		if (current === realRoot) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		const rel = path.relative(realRoot, parent);
		if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) break;
		const manifest = readContainedManifest(parent, realRoot);
		const parentDeclared = parsePackageManagerField(manifest?.packageManager);
		if (parentDeclared !== null) return parentDeclared;
		const parentLock = lockfileManagerInDir(parent, realRoot);
		if (parentLock !== null) return parentLock;
		current = parent;
	}
	return "npm";
}

/**
 * Build the canonical argv for running a package.json script with `manager`.
 * Only `npm` inserts `--` before forwarded script arguments; `pnpm`, `yarn`, and `bun` forward them directly.
 */
export function buildJsScriptArgv(
	manager: JsPackageManager,
	scriptId: string,
	extraArgs: ReadonlyArray<string> = [],
): string[] {
	if (extraArgs.length === 0) return [manager, "run", scriptId];
	return manager === "npm" ? [manager, "run", scriptId, "--", ...extraArgs] : [manager, "run", scriptId, ...extraArgs];
}

function sameDirectory(left: string, right: string, platform: NodeJS.Platform, cwd?: string): boolean {
	if (cwd === undefined && (!path.isAbsolute(left) || !path.isAbsolute(right))) return false;
	const a = cwd !== undefined ? path.resolve(cwd, left) : path.resolve(left);
	const b = cwd !== undefined ? path.resolve(cwd, right) : path.resolve(right);
	return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Return an env overlay placing `path.dirname(execPath)` ahead of `env.PATH` when absent,
 * preserving every existing PATH entry without adding mounts, network, or provisioning.
 */
export function jsToolchainEnvOverlay(
	env: NodeJS.ProcessEnv = process.env,
	execPath: string = process.execPath,
	platform: NodeJS.Platform = process.platform,
	cwd?: string,
): Record<string, string> {
	const execDir = path.dirname(execPath);
	if (execDir.length === 0) return {};
	const currentPath = env.PATH ?? (platform === "win32" ? env.Path : undefined) ?? "";
	const entries = currentPath.split(path.delimiter).filter((entry) => entry.length > 0);
	if (entries.some((entry) => sameDirectory(entry, execDir, platform, cwd))) return {};
	const nextPath = entries.length > 0 ? `${execDir}${path.delimiter}${currentPath}` : execDir;
	return { PATH: nextPath };
}

function executableCandidates(name: string, platform: NodeJS.Platform): string[] {
	if (platform !== "win32") return [name];
	if (/\.(?:exe|cmd|bat|com)$/iu.test(name)) return [name];
	return [`${name}.cmd`, `${name}.exe`, `${name}.bat`, name];
}

function isExecutableFile(candidate: string): boolean {
	try {
		if (!statSync(candidate).isFile()) return false;
		accessSync(candidate, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function resolveExecutableOnPath(
	executable: string,
	env: NodeJS.ProcessEnv,
	cwd: string,
	platform: NodeJS.Platform = process.platform,
): string | null {
	if (executable.length === 0) return null;
	const hasSeparator = executable.includes("/") || (platform === "win32" && executable.includes("\\"));
	if (hasSeparator) {
		for (const candidate of executableCandidates(executable, platform)) {
			const resolved = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
			if (isExecutableFile(resolved)) return resolved;
		}
		return null;
	}
	const pathValue = env.PATH ?? (platform === "win32" ? env.Path : undefined) ?? "";
	for (const rawDir of pathValue.split(path.delimiter)) {
		const dir = rawDir.trim();
		if (dir.length === 0) continue;
		const resolvedDir = path.isAbsolute(dir) ? dir : path.resolve(cwd, dir);
		for (const name of executableCandidates(executable, platform)) {
			const candidate = path.join(resolvedDir, name);
			if (isExecutableFile(candidate)) return candidate;
		}
	}
	return null;
}

function sameResolvedBinary(left: string, right: string, platform: NodeJS.Platform): boolean {
	try {
		const a = realpathSync(left);
		const b = realpathSync(right);
		return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
	} catch {
		return false;
	}
}

export type NodeVersionProbeRunner = (
	resolvedNode: string,
	env: NodeJS.ProcessEnv,
) => { ok: true; stdout: string } | { ok: false; detail: string };

type NodeVersionProbe = { ok: true; version: string } | { ok: false; unavailable: ToolchainUnavailable };

function parseProbedNodeOutput(resolvedNode: string, rawOutput: string): NodeVersionProbe {
	const raw = rawOutput.trim();
	if (parseSemVer(raw) === null) {
		return {
			ok: false,
			unavailable: boundToolchainUnavailable({
				executable: "node",
				reason: `node at '${resolvedNode}' returned unreadable version output${raw.length > 0 ? ` (${JSON.stringify(raw.slice(0, 64))})` : " (empty output)"}`,
				remedy: "Ensure a working Node.js binary is ahead on PATH.",
			}),
		};
	}
	return { ok: true, version: raw.replace(/^v/iu, "") };
}

function probeResolvedNodeVersion(
	resolvedNode: string,
	cwd: string,
	env: NodeJS.ProcessEnv,
	execPath: string,
	hostNodeVersion: string,
	platform: NodeJS.Platform,
	shellSandbox?: MainSandboxPolicy,
	probeNodeVersion?: NodeVersionProbeRunner,
): NodeVersionProbe {
	// Fast path: when resolved `node` is the exact host binary running PanCode (via realpath),
	// use `process.versions.node` directly with zero subprocess spawn.
	if (sameResolvedBinary(resolvedNode, execPath, platform)) {
		return { ok: true, version: hostNodeVersion };
	}
	// Non-host `node` binary: execute `--version` only within the check's cwd and exact effective env
	// (and inside the sandbox when confined). Never silently substitute `process.versions.node` on failure.
	if (probeNodeVersion !== undefined) {
		const outcome = probeNodeVersion(resolvedNode, env);
		if (!outcome.ok) {
			return {
				ok: false,
				unavailable: boundToolchainUnavailable({
					executable: "node",
					reason: `node at '${resolvedNode}' failed '--version' check: ${outcome.detail}`,
					remedy: "Ensure a working Node.js binary is ahead on PATH.",
				}),
			};
		}
		return parseProbedNodeOutput(resolvedNode, outcome.stdout);
	}
	let spawnFile = resolvedNode;
	let spawnArgs = ["--version"];
	let spawnEnv = env;
	let afterExit: (() => void) | undefined;
	if (shellSandbox !== undefined) {
		const planned = planMainSandboxSpawn(shellSandbox, { argv: [resolvedNode, "--version"] }, cwd);
		if (planned.kind === "refused") {
			return {
				ok: false,
				unavailable: boundToolchainUnavailable({
					executable: "node",
					reason: `node at '${resolvedNode}' could not be probed in the verification sandbox: ${planned.message}`,
					remedy: "Ensure a compatible Node.js binary is accessible inside the verification sandbox on PATH.",
				}),
			};
		}
		spawnFile = planned.file;
		spawnArgs = planned.args;
		spawnEnv = scrubSandboxEnv(env, planned.env).env;
		afterExit = planned.afterExit;
	}
	try {
		const raw = execFileSync(spawnFile, spawnArgs, {
			cwd,
			encoding: "utf8",
			timeout: NODE_VERSION_PROBE_TIMEOUT_MS,
			maxBuffer: NODE_VERSION_PROBE_MAX_BUFFER,
			stdio: ["ignore", "pipe", "ignore"],
			env: spawnEnv,
		});
		return parseProbedNodeOutput(resolvedNode, raw);
	} catch (error) {
		const detail = error instanceof Error ? (error.message.split(/\r?\n/u)[0] ?? "probe failed") : String(error);
		return {
			ok: false,
			unavailable: boundToolchainUnavailable({
				executable: "node",
				reason: `node at '${resolvedNode}' failed '--version' check: ${detail}`,
				remedy: "Ensure a working Node.js binary is ahead on PATH.",
			}),
		};
	} finally {
		afterExit?.();
	}
}

function managerInstallRemedy(manager: JsPackageManager): string {
	switch (manager) {
		case "pnpm":
			return "Install pnpm (for example via `corepack enable` or `npm install -g pnpm`) and ensure it is on PATH.";
		case "yarn":
			return "Install yarn (for example via `corepack enable` or `npm install -g yarn`) and ensure it is on PATH.";
		case "bun":
			return "Install bun and ensure it is on PATH.";
		case "npm":
			return "Install Node.js/npm and ensure npm is on PATH.";
	}
}

export interface JsToolchainCheckInput {
	manager: JsPackageManager;
	/** Check working directory; relative PATH entries and non-host node probes run against this cwd. */
	cwd?: string;
	declaredPackageManager?: string;
	enginesNode?: string;
	env?: NodeJS.ProcessEnv;
	execPath?: string;
	nodeVersion?: string;
	platform?: NodeJS.Platform;
	/** Optional sandbox policy when the check executes confined; probes a non-host node inside it. */
	shellSandbox?: MainSandboxPolicy;
	/** Optional custom confined probe runner for a non-host node binary (e.g. bwrap base archive). */
	probeNodeVersion?: NodeVersionProbeRunner;
}

/**
 * Preflight check for a JS package-manager invocation on the resolved PATH (with `jsToolchainEnvOverlay` applied).
 * Returns `null` when the manager and (for non-bun managers) a compatible `node` are available; otherwise a
 * structured `ToolchainUnavailable` triple naming the missing/unsupported executable, reason, and remedy.
 */
export function checkJsToolchainAvailability(input: JsToolchainCheckInput): ToolchainUnavailable | null {
	const platform = input.platform ?? process.platform;
	const execPath = input.execPath ?? process.execPath;
	const cwd = input.cwd ?? process.cwd();
	const baseEnv = input.env ?? process.env;
	const overlay = jsToolchainEnvOverlay(baseEnv, execPath, platform, cwd);
	const effectiveEnv: NodeJS.ProcessEnv = Object.keys(overlay).length > 0 ? { ...baseEnv, ...overlay } : baseEnv;

	const managerPath = resolveExecutableOnPath(input.manager, effectiveEnv, cwd, platform);
	if (managerPath === null) {
		const declaredPreview =
			input.declaredPackageManager !== undefined
				? clipUnavailableText(input.declaredPackageManager, MAX_DECLARED_MANAGER_PREVIEW_CHARS, input.manager)
				: undefined;
		const declared = declaredPreview !== undefined ? ` (declared by packageManager '${declaredPreview}')` : "";
		return boundToolchainUnavailable({
			executable: input.manager,
			reason: `${input.manager}${declared} was not found on PATH`,
			remedy: managerInstallRemedy(input.manager),
		});
	}

	if (input.manager !== "bun") {
		const nodePath = resolveExecutableOnPath("node", effectiveEnv, cwd, platform);
		if (nodePath === null) {
			return boundToolchainUnavailable({
				executable: "node",
				reason: `node is required to run ${input.manager} scripts but was not found on PATH`,
				remedy: "Install Node.js and ensure node is on PATH.",
			});
		}
		const enginesNode = input.enginesNode?.trim();
		if (enginesNode !== undefined && enginesNode.length > 0 && isValidSemVerRange(enginesNode)) {
			const probed = probeResolvedNodeVersion(
				nodePath,
				cwd,
				effectiveEnv,
				execPath,
				input.nodeVersion ?? process.versions.node,
				platform,
				input.shellSandbox,
				input.probeNodeVersion,
			);
			if (!probed.ok) return probed.unavailable;
			if (!satisfiesSemVerRange(probed.version, enginesNode)) {
				return boundToolchainUnavailable({
					executable: "node",
					reason: `Node.js ${probed.version} does not satisfy package.json engines.node '${enginesNode}'`,
					remedy: `Install a Node.js version satisfying '${enginesNode}' and place it ahead on PATH.`,
				});
			}
		}
	}

	return null;
}

/**
 * Read `packageManager` and `engines.node` from `cwd/package.json` (contained within `containmentRoot`) when `argv`
 * invokes an allowlisted JS package manager (`npm|pnpm|yarn|bun`), or return null for non-JS commands.
 */
export function jsToolchainSpecForArgv(
	argv: ReadonlyArray<string>,
	cwd: string,
	containmentRoot: string = cwd,
): { manager: JsPackageManager; declaredPackageManager?: string; enginesNode?: string } | null {
	const manager = jsPackageManagerForArgv(argv);
	if (manager === null) return null;
	let manifest: JsManifestMetadata | null = null;
	try {
		manifest = readContainedManifest(realpathSync(cwd), realpathSync(containmentRoot));
	} catch {
		manifest = null;
	}
	return {
		manager,
		...(manifest?.packageManager !== undefined && isDeclaredPackageManagerFor(manifest.packageManager, manager)
			? { declaredPackageManager: manifest.packageManager }
			: {}),
		...(manifest?.enginesNode !== undefined ? { enginesNode: manifest.enginesNode } : {}),
	};
}

export interface JsToolchainLaunchFailureContext {
	/** Process exit code from the execution result, when known. */
	exitCode?: number | null;
	/** Raw stdout captured separately from stderr, when available. */
	stdout?: string;
	/** Raw stderr captured separately from stdout, when available. */
	stderr?: string;
	/** True only when the command ran inside a sandbox wrapper (e.g. bwrap / pancode-sandbox). */
	sandboxed?: boolean;
}

/**
 * Classify a post-spawn launch failure of a JS package manager command.
 *
 * Only classifies genuine pre-exec launch failures:
 * - `!launched` with a spawn error (`ENOENT`, `EACCES`, `No such file or directory`, `Permission denied`), or
 * - a sandbox wrapper (`sandboxed: true`) exiting 127/126 before exec with empty stdout and pure launcher stderr
 *   (`bwrap: execvp`, `pancode-sandbox: ... not found`, `base-check: ... not found`, or `/usr/bin/env: node: ...`).
 *
 * Never classifies a running script (`launched === true` outside a pre-exec wrapper exit 127/126) that happens to
 * print launcher-like text and exit non-zero.
 */
export function detectJsToolchainLaunchFailure(
	argv: ReadonlyArray<string>,
	launched: boolean,
	diagnostic: string,
	context?: JsToolchainLaunchFailureContext,
): ToolchainUnavailable | null {
	const base = jsPackageManagerForArgv(argv);
	if (base === null) return null;

	const rawStderr = (context?.stderr !== undefined ? context.stderr : diagnostic).trim();
	const rawStdout = (context?.stdout ?? "").trim();
	const escaped = base.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

	if (!launched) {
		const spawnMissingNode =
			/(?:spawn\s+(?:\S*[\\/])?node\s+(?:ENOENT|EACCES)|(?:^|\n)(?:\/usr\/bin\/|\/bin\/)?env:\s*['"\u2018\u2019\u201c\u201d]?node['"\u2018\u2019\u201c\u201d]?:\s*(?:No such file or directory|Permission denied))/u;
		if (spawnMissingNode.test(rawStderr)) {
			return boundToolchainUnavailable({
				executable: "node",
				reason: `node was not found on PATH when launching ${base}`,
				remedy: "Install Node.js and ensure node is on PATH.",
			});
		}
		if (/(?:ENOENT|EACCES|No such file or directory|Permission denied)/u.test(rawStderr)) {
			return boundToolchainUnavailable({
				executable: base,
				reason: `${base} could not be launched: ${rawStderr.split(/\r?\n/u)[0] ?? "spawn failed"}`,
				remedy: managerInstallRemedy(base),
			});
		}
		return null;
	}

	// When a child process was actually spawned (`launched === true`), only a sandbox wrapper
	// failing before exec (exit 127/126, empty stdout, and pure single-line launcher stderr)
	// represents a toolchain launch failure; any running script output is a real check failure.
	if (context?.sandboxed !== true) return null;
	if (context.exitCode !== 127 && context.exitCode !== 126) return null;
	if (rawStdout.length > 0 || rawStderr.length === 0) return null;

	const wrapperNodeMissingRe =
		/^(?:bwrap:\s*execvp\s+(?:\S*[\\/])?node:\s*(?:No such file or directory|Permission denied)|sandbox-exec:\s*(?:\S*[\\/])?node:\s*(?:No such file or directory|Permission denied)|(?:pancode-sandbox|base-check):\s*(?:(?:line\s+)?\d+:\s*)?(?:exec:\s*)?(?:\S*[\\/])?node:\s*(?:not found|command not found|No such file or directory|Permission denied|cannot execute(?::\s*Permission denied)?)|(?:\/usr\/bin\/|\/bin\/)?env:\s*['"\u2018\u2019\u201c\u201d]?node['"\u2018\u2019\u201c\u201d]?:\s*(?:No such file or directory|Permission denied))$/u;
	if (wrapperNodeMissingRe.test(rawStderr)) {
		return boundToolchainUnavailable({
			executable: "node",
			reason: `node could not be launched in the verification environment when starting ${base}`,
			remedy: "Install Node.js and ensure node is accessible on PATH.",
		});
	}

	const wrapperManagerMissingRe = new RegExp(
		`^(?:bwrap:\\s*execvp\\s+(?:\\S*[\\\\/])?${escaped}:\\s*(?:No such file or directory|Permission denied)|sandbox-exec:\\s*(?:\\S*[\\\\/])?${escaped}:\\s*(?:No such file or directory|Permission denied)|(?:pancode-sandbox|base-check):\\s*(?:(?:line\\s+)?\\d+:\\s*)?(?:exec:\\s*)?(?:\\S*[\\\\/])?${escaped}:\\s*(?:not found|command not found|No such file or directory|Permission denied|cannot execute(?::\\s*Permission denied)?)|(?:\\/usr\\/bin\\/|\\/bin\\/)?env:\\s*['"\\u2018\\u2019\\u201c\\u201d]?${escaped}['"\\u2018\\u2019\\u201c\\u201d]?:\\s*(?:No such file or directory|Permission denied))$`,
		"u",
	);
	if (wrapperManagerMissingRe.test(rawStderr)) {
		return boundToolchainUnavailable({
			executable: base,
			reason: `${base} was not found on PATH in the verification environment`,
			remedy: managerInstallRemedy(base),
		});
	}

	return null;
}
