// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Loading for user-defined middleware hooks and the production command
 * runner. Hooks live in dedicated, secrets-free files so they stay out of the
 * strict settings schema:
 *
 *   - `<config>/hooks.yaml`           the operator's own hooks (origin "user"),
 *     trusted by authorship like the user `mcp.yaml`,
 *   - `.pancode/hooks.yaml`        committed project hooks (origin "project"),
 *   - `.pancode/hooks.local.yaml`  gitignored local hooks (origin "project.local"),
 *   - `<extensionRoot>/hooks.yaml`  hooks shipped by an installed extension.
 *
 * Project files are read from disk here. Extension declarations are never
 * read here: they arrive already parsed as a captured source set that the
 * composition root adapts from the extension snapshot, which captured the
 * bytes during install-digest verification, so a hooks.yaml rewritten after
 * verification cannot be admitted until the next generation re-verifies the
 * tree. Middleware never sees extension-domain types.
 *
 * Reads are best-effort: a missing file is skipped silently, and a malformed
 * file is reported as an issue without aborting anything.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import {
	gitCommitAttributionEnabled,
	reportCommitAttributionDiagnostic,
	withManagedGitCommitAttributionEnvironment,
} from "../../core/git-commit-attribution.js";
import { buildSafeToolEnv } from "../../core/safe-exec.js";
import { type HostLaunchLabel, hostAuthorityLabel } from "../../core/sandbox/host-launch.js";
import { settleHostLaunch } from "../../core/sandbox/host-launch-record.js";
import {
	confinedIntegrationPolicy,
	type MainSandboxPolicy,
	optInLaunch,
	planMainSandboxSpawn,
} from "../../core/sandbox/main-session.js";
import { layeredConfineList, layeredMainHomeReads } from "../../core/settings-layers.js";
import { utf8ConsoleStart } from "../../core/win32-console.js";
import { killWin32ProcessTree } from "../../core/win32-taskkill.js";
import {
	captureProjectSurface,
	type ProjectSurfaceSnapshot,
	projectSurfaceTrustNotice,
} from "../../core/workspace-trust.js";
import { pancodeConfigDir } from "../../core/xdg.js";
import { effectiveScratchRoots } from "../../lib/scratch-roots/scratch-roots.js";
import {
	type HookReceiptSink,
	loadUserHooks,
	type UserHookCommandResult,
	type UserHookCommandRunner,
	type UserHookDeclarationBatch,
	type UserHookLoadResult,
	type UserHookOrigin,
	type UserHookPackageProvenance,
	type UserHookSource,
	userHookToRegistration,
} from "./hooks.js";
import type { MiddlewareHookRegistration } from "./runtime.js";

const COMMAND_OUTPUT_MAX_BYTES = 1024 * 1024;
/** The operator's own hooks file in PanCode's config directory. */
export const USER_HOOKS_FILENAME = "hooks.yaml";

export interface HookFileIssue {
	source: UserHookSource;
	message: string;
	/** The file is present but not trusted; a standing condition, not a parse fault. */
	trust?: true;
}

interface ReadHookSourcesResult {
	batches: UserHookDeclarationBatch[];
	fileIssues: HookFileIssue[];
	projectSurface: ProjectSurfaceSnapshot;
}

/** One package's hook declarations, captured by the supplier from verified bytes. */
export interface CapturedHookDeclarations {
	provenance: UserHookPackageProvenance;
	/** SHA-256 of the captured hooks.yaml bytes. */
	declarationsDigest: string;
	/** Parsed declarations, or an empty list when parsing failed. */
	declarations: unknown;
	parseError?: string;
}

/** The captured declarations of one supplier generation. */
export interface CapturedHookSourceSet {
	/** 0 for an ephemeral (uncommitted) build. */
	generation: number;
	sources: ReadonlyArray<CapturedHookDeclarations>;
}

interface ReadHookSourcesOptions {
	cwd: string;
	/** Captured extension declarations; absent means no extension hooks. */
	capturedSources?: CapturedHookSourceSet;
	/** Directory holding the user `hooks.yaml`; PanCode's config directory when unset. */
	configDir?: string;
}

function readBatch(
	source: UserHookSource,
	filePath: string,
	text: string,
	fileIssues: HookFileIssue[],
): UserHookDeclarationBatch | null {
	try {
		const parsed = parseYaml(text) as unknown;
		return { source, declarations: parsed ?? [] };
	} catch (err) {
		fileIssues.push({
			source,
			message: `failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
		});
		return null;
	}
}

/**
 * Gather hook declaration batches from extensions and the project, in
 * precedence order. The returned batches feed {@link loadUserHooks}.
 */
export function readHookSources(options: ReadHookSourcesOptions): ReadHookSourcesResult {
	const fileIssues: HookFileIssue[] = [];
	const batches: UserHookDeclarationBatch[] = [];

	const captured = options.capturedSources;
	for (const entry of captured?.sources ?? []) {
		const source: UserHookSource = {
			origin: "extension",
			sourcePath: `${entry.provenance.id}:hooks.yaml`,
			sourceId: entry.provenance.id,
			extension: {
				provenance: entry.provenance,
				generation: captured?.generation ?? 0,
				declarationsDigest: entry.declarationsDigest,
			},
		};
		if (entry.parseError !== undefined) {
			fileIssues.push({ source, message: `failed to parse ${source.sourcePath}: ${entry.parseError}` });
			continue;
		}
		batches.push({ source, declarations: entry.declarations });
	}

	const userFile = path.join(options.configDir ?? pancodeConfigDir(), USER_HOOKS_FILENAME);
	let userText: string | null = null;
	try {
		userText = readFileSync(userFile, "utf8");
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT")
			fileIssues.push({
				source: { origin: "user", sourcePath: userFile },
				message: `failed to read ${userFile}: ${err instanceof Error ? err.message : String(err)}`,
			});
	}
	if (userText !== null) {
		const batch = readBatch({ origin: "user", sourcePath: userFile }, userFile, userText, fileIssues);
		if (batch) batches.push(batch);
	}

	const projectSurface = captureProjectSurface(options.cwd, "hooks");
	for (const [index, file] of projectSurface.files.entries()) {
		const source: UserHookSource = {
			origin: index === 0 ? "project" : "project.local",
			sourcePath: index === 0 ? ".pancode/hooks.yaml" : ".pancode/hooks.local.yaml",
		};
		if (file.error !== undefined) fileIssues.push({ source, message: file.error });
		if (file.text === null) continue;
		if (projectSurface.verdict !== "trusted") {
			fileIssues.push({ source, message: projectSurfaceTrustNotice(projectSurface, file.path), trust: true });
			continue;
		}
		const batch = readBatch(source, file.path, file.text, fileIssues);
		if (batch) batches.push(batch);
	}
	return { batches, fileIssues, projectSurface };
}

interface BuildUserHookRegistrationsOptions {
	cwd: string;
	/** Absolute workspace root a command `cwd` must resolve under; defaults to `cwd`. */
	workspaceRoot?: string;
	capturedSources?: CapturedHookSourceSet;
	recordReceipt: HookReceiptSink;
	/** A test runner override; production runs every command hook through the async runner. */
	runCommand?: UserHookCommandRunner;
	now?: () => number;
	sessionId?: () => string | undefined;
	/** Operator notice when an already published project's trust changes. */
	report?: (line: string) => void;
}

export interface BuildUserHookRegistrationsResult extends UserHookLoadResult {
	fileIssues: HookFileIssue[];
	/** One registration per admitted hook, in merged precedence order. Nothing is registered here. */
	registrations: MiddlewareHookRegistration[];
}

/**
 * Read project files, merge them with the captured extension declarations,
 * normalize, and build one registration per admitted hook. Pure with respect
 * to the middleware contract: the caller decides when the set is published,
 * which is what lets extension and hook state publish on one stack. The
 * returned hooks and issues feed `pancode config inspect`. Best-effort
 * throughout: a malformed file or hook is reported, never thrown.
 */
export function buildUserHookRegistrations(
	options: BuildUserHookRegistrationsOptions,
): BuildUserHookRegistrationsResult {
	const workspaceRoot = options.workspaceRoot ?? options.cwd;
	const readOptions: ReadHookSourcesOptions = { cwd: options.cwd };
	if (options.capturedSources !== undefined) readOptions.capturedSources = options.capturedSources;
	const { batches, fileIssues, projectSurface } = readHookSources(readOptions);
	const loaded = loadUserHooks(batches, { workspaceRoot });
	const runCommand = options.runCommand ?? spawnAsyncCommandRunner(workspaceRoot);
	let reportedUntrusted = false;
	const projectStillTrusted = (): boolean => {
		const current = captureProjectSurface(options.cwd, "hooks");
		if (current.verdict === "trusted" && current.contentHash === projectSurface.contentHash) return true;
		if (!reportedUntrusted) {
			reportedUntrusted = true;
			options.report?.(
				`[pancode:hooks] project hooks changed or trust was revoked; hooks skipped. Review with pancode config trust hooks, then reload extensions.`,
			);
		}
		return false;
	};
	const registrations = loaded.hooks.map((hook) =>
		userHookToRegistration(hook, {
			recordReceipt: options.recordReceipt,
			runCommand,
			...(hook.source.origin === "project" || hook.source.origin === "project.local"
				? { isTrusted: projectStillTrusted }
				: {}),
			...(options.now !== undefined ? { now: options.now } : {}),
			...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
		}),
	);
	return { ...loaded, fileIssues, registrations };
}

/** Where one command hook runs (P8): its label, and the policy when it runs in the sandbox; or why it may not start. */
type HookLaunch = { label: HostLaunchLabel; policy?: MainSandboxPolicy } | { refused: string };

/**
 * Where a command hook runs. The operator's own hooks.yaml is operator
 * authority and runs on the host. Project and extension hooks run in the
 * main-session sandbox, network off, when `safety.confine` names `hooks`;
 * otherwise on the host, as before, and labelled so.
 */
function hookLaunch(
	origin: UserHookOrigin | undefined,
	workspaceRoot: string,
	confine: ReadonlyArray<string>,
): HookLaunch {
	if (origin === "user") return { label: hostAuthorityLabel("yaml-hook") };
	const decided = optInLaunch("yaml-hook", "hooks", confine);
	if ("refused" in decided || !decided.confined) return "refused" in decided ? decided : { label: decided.label };
	return {
		label: decided.label,
		policy: confinedIntegrationPolicy({
			workspace: workspaceRoot,
			scratchRoots: effectiveScratchRoots([], workspaceRoot),
			stateDirs: [],
			network: "off",
			homeReads: layeredMainHomeReads(workspaceRoot),
		}),
	};
}

const ASYNC_HOOK_KILL_GRACE_MS = 200;

type PreparedHookSpawn =
	| { immediate: UserHookCommandResult }
	| {
			launch: Extract<HookLaunch, { label: HostLaunchLabel }>;
			planned: Extract<ReturnType<typeof planMainSandboxSpawn>, { kind: "sandboxed" }> | undefined;
			command: string;
			args: string[];
			cwd: string | undefined;
			env: NodeJS.ProcessEnv;
	  };

function prepareHookSpawn(
	argv: string[],
	options: { cwd?: string; origin?: UserHookOrigin },
	workspaceRoot: string,
	confine: () => ReadonlyArray<string>,
): PreparedHookSpawn {
	const launch = hookLaunch(options.origin, workspaceRoot, options.origin === "user" ? [] : confine());
	if ("refused" in launch) return { immediate: { code: null, timedOut: false, stdout: "", stderr: launch.refused } };
	const cwd = options.cwd ?? process.cwd();
	const planned = launch.policy !== undefined ? planMainSandboxSpawn(launch.policy, { argv }, cwd) : undefined;
	if (planned?.kind === "refused") {
		const record = settleHostLaunch(launch.label, { outcome: "refused" }, planned.launch);
		return { immediate: { code: null, timedOut: false, stdout: "", stderr: planned.message, launch: record } };
	}
	const [command, ...args] = planned !== undefined ? [planned.file, ...planned.args] : argv;
	// A user hook is operator automation, not PanCode work: the environment is
	// normalized so a nested seam sees consistent state, but no role is claimed.
	const attribution = withManagedGitCommitAttributionEnvironment(buildSafeToolEnv(), {
		cwd,
		enabled: gitCommitAttributionEnabled(process.env),
		evidence: {},
		author: "human",
	});
	reportCommitAttributionDiagnostic(attribution.diagnostic);
	return { launch, planned, command: command ?? "", args, cwd: options.cwd, env: attribution.env };
}

interface ActiveAsyncHookChild {
	terminate(): Promise<void>;
	killSync(): void;
}

const activeAsyncHookChildren = new Set<ActiveAsyncHookChild>();
let exitCleanupRegistered = false;

function cleanupActiveHookGroupsOnExit(): void {
	for (const entry of activeAsyncHookChildren) entry.killSync();
}

function registerActiveHookChild(entry: ActiveAsyncHookChild): () => void {
	activeAsyncHookChildren.add(entry);
	if (!exitCleanupRegistered) {
		exitCleanupRegistered = true;
		process.on("exit", cleanupActiveHookGroupsOnExit);
	}
	return () => {
		activeAsyncHookChildren.delete(entry);
		if (activeAsyncHookChildren.size === 0 && exitCleanupRegistered) {
			exitCleanupRegistered = false;
			process.off("exit", cleanupActiveHookGroupsOnExit);
		}
	};
}

/** Terminate any in-flight async hook process groups and wait for them to settle before shutdown. */
export async function drainActiveHookCommands(): Promise<void> {
	if (activeAsyncHookChildren.size === 0) return;
	await Promise.allSettled([...activeAsyncHookChildren].map((entry) => entry.terminate()));
}

/**
 * Asynchronous production command runner for user middleware hooks.
 * Runs the argv with no shell, a wall-clock timeout, bounded stdout/stderr buffers,
 * sandbox confinement and environment hygiene without blocking the event loop.
 */
export function spawnAsyncCommandRunner(
	workspaceRoot: string = process.cwd(),
	confine: () => ReadonlyArray<string> = () => layeredConfineList(workspaceRoot),
): UserHookCommandRunner {
	return (argv, options): Promise<UserHookCommandResult> => {
		const prepared = prepareHookSpawn(argv, options, workspaceRoot, confine);
		if ("immediate" in prepared) return Promise.resolve(prepared.immediate);
		const { launch, planned, command, args, cwd, env } = prepared;
		return new Promise<UserHookCommandResult>((resolve) => {
			let settled = false;
			let timedOut = false;
			let stdoutBytes = 0;
			let stderrBytes = 0;
			const stdoutChunks: Buffer[] = [];
			const stderrChunks: Buffer[] = [];
			let spawnError: Error | null = null;
			let killGraceTimer: ReturnType<typeof setTimeout> | undefined;
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			let resolveDone!: () => void;
			const done = new Promise<void>((res) => {
				resolveDone = res;
			});
			let releaseActive: (() => void) | undefined;

			let child: ChildProcess;
			try {
				const { file, args: startArgs, ...startOptions } = utf8ConsoleStart(command, args, env);
				child = spawn(file, startArgs, {
					...startOptions,
					...(cwd !== undefined ? { cwd } : {}),
					shell: false,
					env,
					detached: process.platform !== "win32",
					windowsHide: true,
					stdio: [options.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
				});
			} catch (err) {
				planned?.afterExit();
				const record = settleHostLaunch(launch.label, { outcome: "launch-failed", exitCode: null }, planned?.launch);
				resolveDone();
				resolve({
					code: null,
					timedOut: false,
					stdout: "",
					stderr: err instanceof Error ? err.message : String(err),
					launch: record,
				});
				return;
			}

			const killGroup = (signal: NodeJS.Signals): void => {
				try {
					if (process.platform !== "win32" && child.pid !== undefined) {
						process.kill(-child.pid, signal);
						return;
					}
				} catch {
					// Fall back to signaling the direct child if group signaling fails.
				}
				try {
					if (process.platform === "win32") void killWin32ProcessTree(child, signal);
					else child.kill(signal);
				} catch {
					// Already exited.
				}
			};

			const maybeRelease = (): void => {
				if (!settled || killGraceTimer !== undefined) return;
				releaseActive?.();
				releaseActive = undefined;
				resolveDone();
			};

			const finish = (exitCode: number | null, launched: boolean): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timeoutTimer);
				// Keep a running SIGKILL escalation alive after the direct child exits so surviving
				// grandchildren in the same POSIX process group are still killed on timeout or shutdown.
				const keepGroupEscalation =
					killGraceTimer !== undefined && process.platform !== "win32" && child.pid !== undefined && child.pid > 0;
				if (!keepGroupEscalation && killGraceTimer !== undefined) {
					clearTimeout(killGraceTimer);
					killGraceTimer = undefined;
				}
				if (settleTimer !== undefined) clearTimeout(settleTimer);
				maybeRelease();
				planned?.afterExit();
				const record = settleHostLaunch(
					launch.label,
					{ outcome: launched ? "ran" : "launch-failed", exitCode },
					planned?.launch,
				);
				const stdout = Buffer.concat(stdoutChunks).toString("utf8");
				const stderrText = Buffer.concat(stderrChunks).toString("utf8");
				const stderr = stderrText.length > 0 ? stderrText : (spawnError?.message ?? "");
				resolve({ code: exitCode, timedOut, stdout, stderr, launch: record });
			};

			const escalateKill = (): void => {
				if (settled) return;
				timedOut = true;
				clearTimeout(timeoutTimer);
				if (killGraceTimer !== undefined) return;
				killGroup("SIGTERM");
				killGraceTimer = setTimeout(() => {
					killGraceTimer = undefined;
					killGroup("SIGKILL");
					if (settled) {
						maybeRelease();
						return;
					}
					child.stdout?.destroy();
					child.stderr?.destroy();
					settleTimer = setTimeout(() => finish(null, child.pid !== undefined && child.pid > 0), ASYNC_HOOK_KILL_GRACE_MS);
				}, ASYNC_HOOK_KILL_GRACE_MS);
			};

			const timeoutTimer = setTimeout(escalateKill, options.timeoutMs);
			releaseActive = registerActiveHookChild({
				terminate: () => {
					escalateKill();
					return done;
				},
				killSync: () => killGroup("SIGKILL"),
			});

			child.stdout?.on("data", (chunk: Buffer) => {
				if (stdoutBytes >= COMMAND_OUTPUT_MAX_BYTES) return;
				const remaining = COMMAND_OUTPUT_MAX_BYTES - stdoutBytes;
				const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
				stdoutChunks.push(slice);
				stdoutBytes += slice.length;
			});
			child.stderr?.on("data", (chunk: Buffer) => {
				if (stderrBytes >= COMMAND_OUTPUT_MAX_BYTES) return;
				const remaining = COMMAND_OUTPUT_MAX_BYTES - stderrBytes;
				const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
				stderrChunks.push(slice);
				stderrBytes += slice.length;
			});
			if (child.stdin !== null && options.input !== undefined) {
				child.stdin.on("error", () => {});
				child.stdin.end(options.input);
			}
			child.once("error", (err) => {
				spawnError = err;
				finish(null, false);
			});
			child.once("close", (code) => {
				finish(code, child.pid !== undefined && child.pid > 0);
			});
		});
	};
}
