// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type ChildProcess, type StdioOptions, spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { AI_AGENT_NAME } from "./agent-environment.js";
import {
	gitCommitAttributionEnabled,
	reportCommitAttributionDiagnostic,
	withManagedGitCommitAttributionEnvironment,
} from "./git-commit-attribution.js";
import { goneProjectFolder } from "./make-directory.js";
import { relativePathEscapes } from "./path-containment.js";
import { bridgeEgress, type EgressReport, type EgressSession, egressStdio } from "./sandbox/egress/bridge.js";
import {
	launchFacts,
	type SandboxLaunchLabel,
	type SandboxLaunchRecord,
	type SandboxLaunchSettlement,
	sandboxLaunch,
	writeDeniedHint,
} from "./sandbox/launch-record.js";
import { type MainSandboxPolicy, planMainSandboxSpawn, sandboxWriteRefused } from "./sandbox/main-session.js";
import {
	forgetResourceScope,
	invalidateResourceCapabilityCache,
	launchResourceLimits,
	launchResourceRefusal,
	planResourceScope,
	type ResourceScopeSettlement,
	resourceLimitNote,
	scopeLaunchFailure,
	scopeLaunchFailureMessage,
	settleResourceScope,
	watchResourceScopeLeader,
} from "./sandbox/resource-limits.js";
import { signalSandboxPayload } from "./sandbox/signal.js";
import type { ResourceLimits, SandboxEnvPolicy } from "./sandbox/types.js";
import { planSandboxedSpawn } from "./sandbox/worker-process.js";
import { clampTimerDelayMs } from "./timers.js";
import { applyToolEnvControls } from "./tool-env-controls.js";
import { spawnProjectCommand } from "./win32-console.js";
import { killWin32ProcessTree, win32TreeAlive } from "./win32-taskkill.js";

// Defaults for an internal tool subprocess whose caller names no bound; every caller with a budget passes its own (#66).
export const SAFE_EXEC_DEFAULT_TIMEOUT_MS = 120_000;
export const SAFE_EXEC_DEFAULT_MAX_OUTPUT_BYTES = 600_000;

const ENV_ALLOWLIST = [
	"PATH",
	"HOME",
	"USER",
	"LOGNAME",
	"LANG",
	"LC_ALL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"CI",
	"NO_COLOR",
	// Platform/session location variables needed by installed local CLIs. These
	// locate operator-owned state; provider keys and PanCode gates are deliberately
	// absent from this allowlist.
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
	"XDG_STATE_HOME",
	"APPDATA",
	"LOCALAPPDATA",
	"SYSTEMROOT",
	"WINDIR",
	"COMSPEC",
	"PATHEXT",
	"PYTHONUTF8",
	"PYTHONIOENCODING",
] as const;

export interface SafeCommandResult {
	file: string;
	args: string[];
	cwd: string;
	/**
	 * Captured stdout. Without an output sink this is every byte up to the
	 * cap; with one it is the bounded head-and-tail rendering, and
	 * `stdoutRetained` says whether anything was omitted between them.
	 */
	stdout: string;
	stderr: string;
	/** Effective exit code; incomplete group cleanup or pipe draining converts leader exit 0 to 1. */
	exitCode: number | null;
	/** Actual leader outcome, or null if it had not exited at settlement. */
	leaderExit?: { code: number | null; signal: NodeJS.Signals | null } | null;
	signal: NodeJS.Signals | null;
	aborted: boolean;
	timedOut: boolean;
	outputCapped: boolean;
	durationMs: number;
	/** Wall-clock instant the child was spawned. Optional only so hand-built test doubles stay valid. */
	startedAt?: number;
	/**
	 * Whether a process was created. False when the sandbox refused the command or spawn failed (ENOENT, EACCES), so
	 * nothing ran and the exit code reports no run. runCommandVector always sets it; it is optional only so hand-built
	 * test doubles stay valid, and a reader that needs proof of a launch reads absence as no launch.
	 */
	launched?: boolean;
	/** Exact bytes the child wrote to stdout, whether or not they were all retained. */
	stdoutBytes?: number;
	stderrBytes?: number;
	/** True when `stdout` holds every byte the child wrote to it. */
	stdoutRetained?: boolean;
	stderrRetained?: boolean;
	/** The output sink threw; forwarding stopped there and the child was terminated. */
	sinkError?: string;
	/** Members of the child's process group outlived the leader and the runner had to signal them. */
	descendantsCleaned?: boolean;
	/** Group members were still present when the post-SIGKILL bound passed; the runner stopped waiting for them. */
	cleanupIncomplete?: boolean;
	/** Owned output pipes did not drain before the post-exit deadline or cancellation. */
	pipeDrainIncomplete?: boolean;
	/** Diagnostic for incomplete cleanup; the effective exit code also reports failure to existing callers. */
	failure?: string | null;
	/** A resource ceiling that ended the command (`safety.resources`), as one line for the caller to show. */
	resourceNote?: string;
	/** A proxied sandboxed command's network: the origins it tried and what its proxy answered. */
	egress?: EgressReport;
	/** What the sandbox policy decided for this launch and how it settled; absent when no policy applied. */
	sandbox?: SandboxLaunchRecord;
}

/**
 * Where a command's complete output goes when it must not live in memory. The
 * runner forwards every chunk in arrival order and keeps only a bounded head
 * and tail of each stream for the result. Returning a Promise from `onStdout`
 * or `onStderr` pauses that pipe until the Promise settles, applying
 * backpressure to the child; backpressure is best-effort after leader exit
 * because the post-exit pipe drain bound still applies. With a sink present the
 * output cap does not apply: the sink is the unbounded destination and the
 * retained windows are the memory bound.
 */
interface SafeCommandOutputSink {
	onStdout?(chunk: Buffer): void | Promise<void>;
	onStderr?(chunk: Buffer): void | Promise<void>;
	/** Leading bytes of each stream kept on the result (default 4096). */
	retainHeadBytes?: number;
	/** Trailing bytes of each stream kept on the result (default 16384). */
	retainTailBytes?: number;
}

const SAFE_EXEC_DEFAULT_RETAIN_HEAD_BYTES = 4096;
const SAFE_EXEC_DEFAULT_RETAIN_TAIL_BYTES = 16 * 1024;
/** Time the process group gets after SIGTERM before SIGKILL follows. */
export const SAFE_EXEC_DEFAULT_KILL_GRACE_MS = 3000;
/** After SIGKILL, how long the runner waits for the group to disappear before it gives up and says so. */
export const SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS = 1000;
/** Maximum time to drain inherited output pipes after leader exit. */
export const SAFE_EXEC_PIPE_DRAIN_BOUND_MS = 1000;
/** How often a cancelled command's process group is asked whether it is gone. */
export const GROUP_POLL_INTERVAL_MS = 25;

export interface RunCommandVectorOptions {
	/** A host-launched stdio server owns the three descriptors and receives the host's signals and plugin environment. */
	stdio?: "inherit";
	/** Input travels through a pipe, keeping credentials and payloads out of argv. */
	input?: string | Uint8Array;
	cwd?: string;
	workspaceRoot?: string;
	timeoutMs?: number;
	/** Combined stdout+stderr ceiling when no sink is given; crossing it kills the child. Ignored with a sink. */
	maxOutputBytes?: number;
	signal?: AbortSignal;
	env?: Record<string, string>;
	/** Replaces the allowlisted environment as the base `env` is laid over; for commands that need the operator's full environment. */
	baseEnv?: NodeJS.ProcessEnv;
	/** Trusted typed Git metadata writes for this invocation only (v060 review F1). */
	typedGitWritablePaths?: ReadonlyArray<string>;
	/** Set for a contained main-session call (run_script, verify): it runs in the main-session sandbox with this policy. */
	shellSandbox?: MainSandboxPolicy;
	/** Names what launched the command in its sandbox record; absent, the record says `command`. */
	launchLabel?: SandboxLaunchLabel;
	/** The main session's `safety.resources.main` ceilings for an agent command; a worker's come from its spec. */
	resourceLimits?: ResourceLimits;
	output?: SafeCommandOutputSink;
	/** A command the project or the user names; what that takes on Windows, see {@link spawnProjectCommand}. */
	projectCommand?: boolean;
	/**
	 * Milliseconds between SIGTERM and SIGKILL when the runner stops the
	 * process group (default 3000). Zero sends both at once.
	 */
	killGraceMs?: number;
}

/** Drop a trailing incomplete UTF-8 sequence so the bytes decode without a replacement character. */
function trimIncompleteUtf8Suffix(bytes: Buffer): Buffer {
	const length = bytes.byteLength;
	for (let back = 1; back <= 3 && back <= length; back += 1) {
		const byte = bytes[length - back] as number;
		if ((byte & 0xc0) === 0x80) continue;
		const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return expected > back ? bytes.subarray(0, length - back) : bytes;
	}
	return bytes;
}

/** Drop leading continuation bytes so a window that starts mid-character decodes cleanly. */
function trimLeadingUtf8Continuation(bytes: Buffer): Buffer {
	let start = 0;
	while (start < bytes.byteLength && start < 4 && ((bytes[start] as number) & 0xc0) === 0x80) start += 1;
	return start === 0 ? bytes : bytes.subarray(start);
}

interface RetainedStreamRendering {
	text: string;
	/** True when the text carries every byte the stream produced. */
	retained: boolean;
	totalBytes: number;
	omittedBytes: number;
}

/**
 * Bounded head-and-tail window over a byte stream. Memory stays at
 * head + tail + one chunk whatever the stream's length, and the rendering
 * names exactly how many bytes fell between the two windows.
 */
interface RetainedStreamWindow {
	append(chunk: Buffer): void;
	readonly totalBytes: number;
	render(): RetainedStreamRendering;
}

export function createRetainedStreamWindow(headCapBytes: number, tailCapBytes: number): RetainedStreamWindow {
	const headCap = Math.max(0, Math.floor(headCapBytes));
	const tailCap = Math.max(0, Math.floor(tailCapBytes));
	const head: Buffer[] = [];
	let headBytes = 0;
	const tail: Buffer[] = [];
	let tailBytes = 0;
	let total = 0;
	return {
		get totalBytes() {
			return total;
		},
		append(chunk) {
			total += chunk.byteLength;
			let rest = chunk;
			if (headBytes < headCap) {
				const take = Math.min(rest.byteLength, headCap - headBytes);
				head.push(rest.subarray(0, take));
				headBytes += take;
				if (take === rest.byteLength) return;
				rest = rest.subarray(take);
			}
			if (tailCap === 0) return;
			tail.push(rest);
			tailBytes += rest.byteLength;
			while (tailBytes > tailCap && tail.length > 0) {
				const first = tail[0] as Buffer;
				const excess = tailBytes - tailCap;
				if (first.byteLength <= excess) {
					tail.shift();
					tailBytes -= first.byteLength;
				} else {
					tail[0] = first.subarray(excess);
					tailBytes -= excess;
				}
			}
		},
		render() {
			if (total - headBytes - tailBytes <= 0) {
				const text = Buffer.concat([...head, ...tail]).toString("utf8");
				return { text, retained: true, totalBytes: total, omittedBytes: 0 };
			}
			// Bytes trimmed at a character boundary are absent from the text too,
			// so the marker counts them with the span between the windows.
			const headShown = trimIncompleteUtf8Suffix(Buffer.concat(head));
			const tailShown = trimLeadingUtf8Continuation(Buffer.concat(tail));
			const omitted = total - headShown.byteLength - tailShown.byteLength;
			const headText = headShown.toString("utf8");
			const tailText = tailShown.toString("utf8");
			const marker = `[... ${omitted} bytes omitted ...]`;
			const text = headText.length > 0 ? `${headText}\n${marker}\n${tailText}` : `${marker}\n${tailText}`;
			return { text, retained: false, totalBytes: total, omittedBytes: omitted };
		},
	};
}

export interface ProcessGroupCleanupStatus {
	/** The group still had members after the leader was reaped, and the runner signalled them. */
	descendantsCleaned: boolean;
	/** The teardown bound passed after SIGKILL with members still present; the runner stopped waiting. */
	incomplete: boolean;
}

export interface ProcessGroupCleanupScheduler {
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(handle: unknown): void;
}

interface ProcessGroupCleanupHooks {
	/** Existence probe (`kill(-pgid, 0)`): true while any member remains, false only on ESRCH. */
	probe(): boolean;
	/**
	 * Deliver one signal to the group. Called only right after a probe that
	 * reported members. Returns false when the group was already gone (ESRCH),
	 * which closes the window exactly as a probe reporting ESRCH would.
	 */
	signal(signalName: NodeJS.Signals): boolean;
	/** Called exactly once, when the window closes; nothing is probed or signalled afterwards. */
	onDone(status: ProcessGroupCleanupStatus): void;
	/** Milliseconds between SIGTERM and SIGKILL; zero sends both in one step. */
	graceMs: number;
	/** Milliseconds to wait for members after SIGKILL before giving up (default 1000). */
	teardownBoundMs?: number | undefined;
	pollIntervalMs?: number | undefined;
	scheduler?: ProcessGroupCleanupScheduler | undefined;
}

interface ProcessGroupCleanup {
	readonly done: boolean;
	readonly status: ProcessGroupCleanupStatus | null;
	/** A kill was requested (timeout, cancellation, cap, sink failure): open the window with SIGTERM now. */
	kill(): void;
	/** The leader was reaped: if members remain they are cleaned up on the same schedule until none are left. */
	leaderExited(): void;
	/** Stop without signalling and without `onDone`; for a child that never started. */
	dispose(): void;
}

const SYSTEM_CLEANUP_SCHEDULER: ProcessGroupCleanupScheduler = {
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Bounded cleanup of one process group. The window opens at kill time or at
 * leader exit, whichever comes first, and runs SIGTERM, grace, SIGKILL, then
 * a bounded wait for the group to disappear. Every signal follows an
 * existence probe in the same synchronous step, the first observation that
 * the group is gone (ESRCH from a probe or from a signal) closes the window
 * for good, and no path that runs after the window closed probes or signals
 * again.
 *
 * Residual hazard, accepted: Linux keeps a PGID reserved while any member of
 * the group lives, so a signal can only reach an unrelated group if every
 * member dies between the probe and the signal that immediately follows it.
 * `bash-exec.ts` and the ACP transport share this window; the gateway MCP
 * client follows the same rules.
 */
export function createProcessGroupCleanup(hooks: ProcessGroupCleanupHooks): ProcessGroupCleanup {
	const scheduler = hooks.scheduler ?? SYSTEM_CLEANUP_SCHEDULER;
	const graceMs = Math.max(0, hooks.graceMs);
	const teardownBoundMs = Math.max(0, hooks.teardownBoundMs ?? SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS);
	const pollIntervalMs = Math.max(1, hooks.pollIntervalMs ?? GROUP_POLL_INTERVAL_MS);
	let phase: "idle" | "terminating" | "killing" | "done" = "idle";
	let leaderGone = false;
	let descendantsCleaned = false;
	let status: ProcessGroupCleanupStatus | null = null;
	let graceTimer: unknown = null;
	let boundTimer: unknown = null;
	let pollTimer: unknown = null;

	const isDone = (): boolean => phase === "done";

	const clearTimers = (): void => {
		for (const handle of [graceTimer, boundTimer, pollTimer]) if (handle !== null) scheduler.clearTimeout(handle);
		graceTimer = null;
		boundTimer = null;
		pollTimer = null;
	};

	const complete = (incomplete: boolean): void => {
		if (phase === "done") return;
		phase = "done";
		clearTimers();
		status = { descendantsCleaned, incomplete };
		hooks.onDone(status);
	};

	/** One probe. A group that is gone closes the window here; nothing is sent after this returns false. */
	const membersRemain = (): boolean => {
		if (hooks.probe()) return true;
		complete(false);
		return false;
	};

	/** One signal. ESRCH at delivery is the same observation as ESRCH from a probe and closes the window too. */
	const deliver = (signalName: NodeJS.Signals): boolean => {
		if (hooks.signal(signalName)) return true;
		complete(false);
		return false;
	};

	const escalate = (): void => {
		graceTimer = null;
		if (phase === "done" || !membersRemain()) return;
		phase = "killing";
		if (!deliver("SIGKILL")) return;
		boundTimer = scheduler.setTimeout(() => {
			boundTimer = null;
			if (phase === "done") return;
			if (membersRemain()) complete(true);
		}, teardownBoundMs);
	};

	/** Open with SIGTERM. `probed` says the caller already saw members in this same synchronous step. */
	const openWindow = (probed: boolean): void => {
		if (phase !== "idle") return;
		if (!probed && !membersRemain()) return;
		phase = "terminating";
		if (!deliver("SIGTERM")) return;
		if (graceMs > 0) graceTimer = scheduler.setTimeout(escalate, graceMs);
		else escalate();
	};

	const poll = (): void => {
		pollTimer = scheduler.setTimeout(() => {
			pollTimer = null;
			if (phase === "done") return;
			if (membersRemain()) poll();
		}, pollIntervalMs);
	};

	return {
		get done() {
			return phase === "done";
		},
		get status() {
			return status;
		},
		kill() {
			if (phase === "done") return;
			openWindow(false);
		},
		leaderExited() {
			if (phase === "done" || leaderGone) return;
			leaderGone = true;
			if (!membersRemain()) return;
			// Only descendants can be left now: the leader was reaped before this call.
			descendantsCleaned = true;
			openWindow(true);
			if (!isDone()) poll();
		},
		dispose() {
			if (phase === "done") return;
			phase = "done";
			clearTimers();
		},
	};
}

function hasNonEmptyEnvKey(env: NodeJS.ProcessEnv, name: string): boolean {
	const upper = name.toUpperCase();
	return Object.keys(env).some((key) => {
		if (key.toUpperCase() !== upper) return false;
		const value = env[key];
		return typeof value === "string" && value.length > 0;
	});
}

/**
 * Piped Windows Python defaults to the ANSI codepage (cp1252/cp1253) while PanCode decodes child
 * stdout/stderr as UTF-8, crashing non-ASCII output. Enable UTF-8 mode unless the operator set an override.
 */
export function applyWin32PythonUtf8(
	env: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	if (platform !== "win32") return env;
	if (hasNonEmptyEnvKey(env, "PYTHONUTF8") || hasNonEmptyEnvKey(env, "PYTHONIOENCODING")) return env;
	return { ...env, PYTHONUTF8: "1" };
}

export function buildSafeToolEnv(
	extra: Record<string, string> = {},
	source: NodeJS.ProcessEnv = process.env,
	base?: NodeJS.ProcessEnv,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base };
	if (base === undefined)
		for (const key of ENV_ALLOWLIST) {
			const direct = source[key];
			const value =
				direct !== undefined
					? direct
					: platform === "win32"
						? source[Object.keys(source).find((candidate) => candidate.toUpperCase() === key.toUpperCase()) ?? ""]
						: undefined;
			if (value !== undefined) env[key] = value;
		}
	for (const [key, value] of Object.entries(extra)) {
		if (!/^[A-Z_][A-Z0-9_]*$/i.test(key)) continue;
		env[key] = value;
	}
	env.AI_AGENT = AI_AGENT_NAME;
	// Applied after the caller's keys so a run_script `env` or an MCP server's
	// config cannot set BASH_ENV past the script admission read, nor lift the
	// autonomy ceiling or contained-yolo pin a bash command would carry.
	return applyToolEnvControls(applyWin32PythonUtf8(env, platform));
}

interface LaunchDetachedOptions {
	/** Environment the allowlist reads from (default `process.env`). */
	source?: NodeJS.ProcessEnv;
	/** Further variables passed by name, such as the display session a browser needs. */
	passThrough?: ReadonlyArray<string>;
	/** Literal env entries merged after `passThrough` (e.g. `ELECTRON_RUN_AS_NODE=1`). */
	extraEnv?: Readonly<Record<string, string>>;
	/** Working directory for the detached child. */
	cwd?: string;
}

/**
 * Starts a program meant to outlive this call, such as a browser opener: the
 * allowlisted environment, no stdio, its own process group and no teardown.
 * runCommandVector signals whatever a leader leaves in its group, and what an
 * opener leaves there can be the browser. False when the spawn throws; a later
 * spawn error is ignored.
 */
export function launchDetached(
	file: string,
	args: ReadonlyArray<string>,
	options: LaunchDetachedOptions = {},
): boolean {
	const source = options.source ?? process.env;
	const extra: Record<string, string> = {};
	for (const key of options.passThrough ?? []) {
		const value = source[key];
		if (value !== undefined) extra[key] = value;
	}
	if (options.extraEnv !== undefined) {
		for (const [key, value] of Object.entries(options.extraEnv)) extra[key] = value;
	}
	try {
		const child = spawn(file, [...args], {
			env: buildSafeToolEnv(extra, source),
			stdio: "ignore",
			detached: true,
			windowsHide: true,
			...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		});
		child.on("error", () => {
			// Best effort only: the caller prints what it launched for.
		});
		child.unref();
		return true;
	} catch {
		return false;
	}
}

export function resolveSafeCwd(cwd: string | undefined, workspaceRoot: string = process.cwd()): string {
	const root = path.resolve(workspaceRoot);
	const resolved = cwd === undefined ? root : path.isAbsolute(cwd) ? path.resolve(cwd) : path.resolve(root, cwd);
	const rel = path.relative(root, resolved);
	if (!relativePathEscapes(rel)) return resolved;
	throw new Error(`cwd escapes workspace root: ${resolved}`);
}

interface ContainedLaunchInput {
	argv: readonly [string, ...string[]];
	cwd: string;
	defaultLabel: "shell" | "command";
	launchLabel?: SandboxLaunchLabel;
	shellSandbox?: MainSandboxPolicy;
	typedGitWritablePaths?: ReadonlyArray<string>;
	resourceLimits?: ResourceLimits;
	resolveEnv: (sandboxEnv: SandboxEnvPolicy | undefined) => NodeJS.ProcessEnv;
}

interface ContainedLaunchResultFields {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	stdoutBytes?: number;
	egress?: EgressReport;
	resourceNote?: string;
	sandbox?: SandboxLaunchRecord;
}

/**
 * Plan and manage the OS sandbox, egress bridge, resource scope, and launch-record
 * lifecycle shared by `runCommandVector` and `runBashCommand`.
 */
export function planContainedLaunch(input: ContainedLaunchInput) {
	// Node reports a missing cwd as a missing program (`spawn /bin/bash ENOENT`).
	const gone = goneProjectFolder(input.cwd);
	if (gone !== null) return { kind: "refused" as const, message: gone };
	// A set resource ceiling this host cannot enforce refuses before the sandbox is planned (D13).
	const resourceLaunch = launchResourceLimits(input.resourceLimits);
	const resourceRefusal = launchResourceRefusal(resourceLaunch);
	if (resourceRefusal !== null) return { kind: "refused" as const, message: resourceRefusal };
	// Inside a dispatched worker the command runs under the worker's OS sandbox (decision Q8), and a contained
	// main-session call runs under the main-session sandbox; everywhere else the plan is a direct spawn.
	const sandbox =
		(input.shellSandbox !== undefined
			? planMainSandboxSpawn(input.shellSandbox, { argv: input.argv }, input.cwd, undefined, { bridge: true })
			: undefined) ?? planSandboxedSpawn({ argv: input.argv }, input.cwd, input.typedGitWritablePaths, { bridge: true });
	const facts =
		sandbox.launch === undefined ? undefined : launchFacts(sandbox.launch, input.defaultLabel, input.launchLabel);
	const launch = sandboxLaunch(facts);
	const withRecord = <R extends { sandbox?: SandboxLaunchRecord }>(result: R, settled: SandboxLaunchSettlement): R => {
		const record = launch.settle(settled);
		return record === undefined ? result : { ...result, sandbox: record };
	};
	const refuse = (message: string) => {
		const record = launch.settle({ outcome: "refused" });
		return { kind: "refused" as const, message, ...(record !== undefined ? { sandbox: record } : {}) };
	};
	if (sandbox.kind === "refused") return refuse(sandbox.message);
	const env = input.resolveEnv(sandbox.kind === "sandboxed" ? sandbox.env : undefined);
	const plannedFile = sandbox.kind === "sandboxed" ? sandbox.file : input.argv[0];
	const plannedArgs = sandbox.kind === "sandboxed" ? sandbox.args : input.argv.slice(1);
	// A limited command starts in its own systemd scope, which execs the planned launch in place.
	const resources = planResourceScope(resourceLaunch, { file: plannedFile, args: plannedArgs, env });
	if (resources.kind === "refused") {
		if (sandbox.kind === "sandboxed") sandbox.afterExit();
		return refuse(resources.message);
	}
	const scope = resources.kind === "scoped" ? resources.scope : null;
	const egressPlan = sandbox.kind === "sandboxed" ? sandbox.egress : undefined;
	let egress: EgressSession | null = null;
	// The scope is settled once the leader exits, which also ends what the command left running; the result
	// waits for it and carries what a ceiling did.
	let settling: Promise<ResourceScopeSettlement> | null = null;
	const settleScope = (): Promise<ResourceScopeSettlement> | null => {
		if (scope === null) return null;
		settling ??= settleResourceScope(scope);
		return settling;
	};
	return {
		kind: "ready" as const,
		sandboxed: sandbox.kind === "sandboxed",
		spawnFile: scope?.file ?? plannedFile,
		spawnArgs: scope?.args ?? plannedArgs,
		spawnEnv: scope?.env ?? env,
		stdio: (base: readonly ("inherit" | "ignore" | "pipe")[]): StdioOptions =>
			egressPlan === undefined ? [...base] : egressStdio(base),
		attach: (child: ChildProcess): void => {
			// A proxied command's network is PanCode's proxy, served from here until the command exits.
			egress = egressPlan === undefined ? null : bridgeEgress(child, egressPlan);
			// The sandbox removes git config and commondir files its command planted, and the mount points of absent
			// startup paths, once the sandbox is gone, before the result resolves (#419).
			if (sandbox.kind === "sandboxed") child.once("exit", sandbox.afterExit);
			if (scope !== null) {
				watchResourceScopeLeader(scope, child.pid);
				child.once("exit", () => void settleScope());
			}
		},
		sampleEgressListeners: () => egress?.sampleListeners(),
		closeEgress: () => egress?.close(),
		cancelBeforeSpawn: <R extends { sandbox?: SandboxLaunchRecord }>(result: R): R => {
			if (scope !== null) forgetResourceScope(scope);
			if (sandbox.kind === "sandboxed") sandbox.afterExit();
			return withRecord(result, { outcome: "refused" });
		},
		scopedSpawnError: <R extends { sandbox?: SandboxLaunchRecord }>(
			errorMessage: string,
			onFailure: (message: string) => R,
		): R | null => {
			if (scope === null) return null;
			forgetResourceScope(scope);
			invalidateResourceCapabilityCache();
			if (sandbox.kind === "sandboxed") sandbox.afterExit();
			return withRecord(onFailure(scopeLaunchFailureMessage(scope, errorMessage)), { outcome: "launch-failed" });
		},
		settleAndDeliver: <R extends ContainedLaunchResultFields>(
			result: R,
			launchOutcome: { outcome: "ran" | "launch-failed"; exitCode?: number | null },
			onScopeLaunchFailure: (message: string) => R,
			deliver: (final: R) => void,
		): void => {
			const rawExitCode = launchOutcome.exitCode !== undefined ? launchOutcome.exitCode : result.exitCode;
			const report = egress === null ? undefined : egress.report(rawExitCode);
			const withEgress: R = report === undefined ? result : { ...result, egress: report };
			const settledLaunch: SandboxLaunchSettlement = {
				outcome: launchOutcome.outcome,
				exitCode: rawExitCode,
				...(report !== undefined ? { egress: report } : {}),
				hint:
					launchOutcome.outcome === "ran"
						? writeDeniedHint(facts, rawExitCode, () => `${result.stderr}\n${result.stdout}`, sandboxWriteRefused)
						: null,
			};
			const pending = settleScope();
			if (pending === null || scope === null) {
				deliver(withRecord(withEgress, settledLaunch));
				return;
			}
			void pending.then((settlement) => {
				const failure = settlement.launchUnconfirmed
					? scopeLaunchFailure({
							exitCode: withEgress.exitCode,
							stdoutBytes: withEgress.stdoutBytes ?? Buffer.byteLength(withEgress.stdout, "utf8"),
							stderr: withEgress.stderr,
						})
					: null;
				if (failure !== null) {
					invalidateResourceCapabilityCache();
					deliver(withRecord(onScopeLaunchFailure(scopeLaunchFailureMessage(scope, failure)), { outcome: "launch-failed" }));
					return;
				}
				const note = resourceLimitNote(scope, settlement);
				deliver(withRecord(note === null ? withEgress : { ...withEgress, resourceNote: note }, settledLaunch));
			});
		},
	};
}

export function runCommandVector(
	file: string,
	args: ReadonlyArray<string>,
	options: RunCommandVectorOptions = {},
): Promise<SafeCommandResult> {
	return new Promise((deliver) => {
		const startedAtClock = performance.now();
		const startedAt = Date.now();
		const cwd = resolveSafeCwd(options.cwd, options.workspaceRoot);
		const notLaunched = (message: string): SafeCommandResult => ({
			file,
			args: [...args],
			cwd,
			stdout: "",
			stderr: message,
			exitCode: 126,
			leaderExit: null,
			signal: null,
			aborted: false,
			timedOut: false,
			outputCapped: false,
			durationMs: 0,
			startedAt,
			launched: false,
			failure: message,
		});
		const inherit = options.stdio === "inherit";
		const contained = planContainedLaunch({
			argv: [file, ...args],
			cwd,
			defaultLabel: "command",
			...(options.launchLabel !== undefined ? { launchLabel: options.launchLabel } : {}),
			...(options.shellSandbox !== undefined ? { shellSandbox: options.shellSandbox } : {}),
			...(options.typedGitWritablePaths !== undefined ? { typedGitWritablePaths: options.typedGitWritablePaths } : {}),
			...(options.resourceLimits !== undefined ? { resourceLimits: options.resourceLimits } : {}),
			resolveEnv: () => {
				let env = buildSafeToolEnv(options.env, process.env, options.baseEnv);
				if (!inherit) {
					const attribution = withManagedGitCommitAttributionEnvironment(env, {
						cwd,
						enabled: gitCommitAttributionEnabled(process.env),
					});
					env = attribution.env;
					reportCommitAttributionDiagnostic(attribution.diagnostic);
				}
				return env;
			},
		});
		if (contained.kind === "refused") {
			deliver({
				...notLaunched(contained.message),
				...(contained.sandbox !== undefined ? { sandbox: contained.sandbox } : {}),
			});
			return;
		}
		const timeoutMs = clampTimerDelayMs(options.timeoutMs ?? SAFE_EXEC_DEFAULT_TIMEOUT_MS);
		const killGraceMs = clampTimerDelayMs(options.killGraceMs ?? SAFE_EXEC_DEFAULT_KILL_GRACE_MS);
		const maxOutputBytes = options.maxOutputBytes ?? SAFE_EXEC_DEFAULT_MAX_OUTPUT_BYTES;
		const sink = options.output;
		const stdoutWindow =
			sink === undefined
				? null
				: createRetainedStreamWindow(
						sink.retainHeadBytes ?? SAFE_EXEC_DEFAULT_RETAIN_HEAD_BYTES,
						sink.retainTailBytes ?? SAFE_EXEC_DEFAULT_RETAIN_TAIL_BYTES,
					);
		const stderrWindow =
			sink === undefined
				? null
				: createRetainedStreamWindow(
						sink.retainHeadBytes ?? SAFE_EXEC_DEFAULT_RETAIN_HEAD_BYTES,
						sink.retainTailBytes ?? SAFE_EXEC_DEFAULT_RETAIN_TAIL_BYTES,
					);
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let sinkError: string | null = null;
		let aborted = false;
		let timedOut = false;
		let outputCapped = false;
		let outputBytes = 0;
		let stdout = "";
		let stderr = "";
		let settled = false;
		const captured = (): Pick<
			SafeCommandResult,
			"stdout" | "stderr" | "stdoutBytes" | "stderrBytes" | "stdoutRetained" | "stderrRetained" | "sinkError"
		> => {
			if (stdoutWindow === null || stderrWindow === null) {
				return {
					stdout,
					stderr,
					stdoutBytes,
					stderrBytes,
					stdoutRetained: !outputCapped,
					stderrRetained: !outputCapped,
					...(sinkError === null ? {} : { sinkError }),
				};
			}
			const out = stdoutWindow.render();
			const err = stderrWindow.render();
			return {
				stdout: out.text,
				stderr: err.text,
				stdoutBytes,
				stderrBytes,
				stdoutRetained: out.retained,
				stderrRetained: err.retained,
				...(sinkError === null ? {} : { sinkError }),
			};
		};
		let timeoutId: ReturnType<typeof setTimeout> | null = null;
		let leaderExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
		let closed = false;
		let pipeDrainIncomplete = false;
		let drainTimer: ReturnType<typeof setTimeout> | null = null;

		const stdio: Array<"inherit" | "ignore" | "pipe"> = inherit
			? ["inherit", "inherit", "inherit"]
			: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"];
		const start = options.projectCommand ? spawnProjectCommand : spawn;
		let child: ChildProcess;
		try {
			child = start(contained.spawnFile, contained.spawnArgs, {
				cwd,
				env: contained.spawnEnv,
				detached: process.platform !== "win32",
				windowsHide: true,
				stdio: contained.stdio(stdio),
			});
		} catch (error) {
			// A command line the system refuses, such as one that is too long, throws instead of reporting through `error`.
			deliver(contained.cancelBeforeSpawn(notLaunched(error instanceof Error ? error.message : String(error))));
			return;
		}
		contained.attach(child);
		// A spawn that fails (ENOENT, EACCES) leaves no pid and reports through `error` later.
		const launched = child.pid !== undefined;

		const onAbort = (): void => {
			aborted = true;
			killChild();
			if (leaderExit !== null) stopDraining();
		};

		// Where process groups exist the child leads its own, and the probe and
		// the signals address the whole group. Elsewhere only the direct child
		// is reachable, and "members remain" means the leader is still running.
		const groupProbe = (): boolean => {
			const pid = child.pid;
			if (!pid) return false;
			if (process.platform === "win32") return win32TreeAlive(child);
			try {
				process.kill(-pid, 0);
				return true;
			} catch (error) {
				// ESRCH means no member is left. EPERM means one exists that this
				// process may not signal; it still counts as present.
				return (error as NodeJS.ErrnoException).code !== "ESRCH";
			}
		};

		const groupSignal = (signalName: NodeJS.Signals): boolean => {
			const pid = child.pid;
			if (process.platform === "win32") {
				void killWin32ProcessTree(child, signalName);
				return groupProbe();
			}
			if (pid) {
				// A sandboxed payload sits in its own session inside the sandbox, out of
				// the launcher's group. TERM goes to the payload alone so its own
				// handler runs and the launcher exits after it; KILL reaches both.
				const payloadSignalled = contained.sandboxed && signalSandboxPayload(pid, signalName);
				if (payloadSignalled && signalName !== "SIGKILL") return true;
				try {
					process.kill(-pid, signalName);
					return true;
				} catch (error) {
					// ESRCH: the group vanished between the probe and this signal, so
					// the window closes here. Anything else (EPERM) leaves members the
					// runner cannot reach; retain the bounded cleanup window so its
					// final probe reports what remains. Direct-child absence does not
					// establish group absence.
					if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
					return true;
				}
			}
			// Without a group only the direct child is addressable; once it has
			// exited there is nothing left to clean.
			return child.kill(signalName);
		};

		const cleanup = createProcessGroupCleanup({
			graceMs: killGraceMs,
			probe: groupProbe,
			signal: groupSignal,
			onDone: () => tryFinish(),
		});

		const signals: NodeJS.Signals[] = inherit ? ["SIGINT", "SIGTERM", "SIGHUP"] : [];
		const forward = (signal: NodeJS.Signals): void => {
			if (leaderExit === null && !cleanup.done && groupProbe()) groupSignal(signal);
		};
		for (const signal of signals) process.on(signal, forward);

		const killChild = (): void => {
			// A server the command started dies with it; note it while it still listens.
			contained.sampleEgressListeners();
			cleanup.kill();
		};

		const finish = (exitCode: number | null, signalName: NodeJS.Signals | null, spawnError?: Error): void => {
			if (settled) return;
			settled = true;
			if (drainTimer) clearTimeout(drainTimer);
			drainTimer = null;
			if (timeoutId) clearTimeout(timeoutId);
			timeoutId = null;
			cleanup.dispose();
			for (const signal of signals) process.off(signal, forward);
			options.signal?.removeEventListener("abort", onAbort);
			// Descendants may retain the write ends indefinitely. Release our read
			// ends and process handle even when settlement bypasses close.
			child.stdout?.destroy();
			child.stderr?.destroy();
			child.unref();
			contained.closeEgress();
			const durationMs = Math.round(performance.now() - startedAtClock);
			const scopedFailure =
				spawnError === undefined
					? null
					: contained.scopedSpawnError(spawnError.message, (message) => ({ ...notLaunched(message), durationMs }));
			if (scopedFailure !== null) {
				deliver(scopedFailure);
				return;
			}
			const output = captured();
			const outcome = spawnError !== undefined || !launched ? "launch-failed" : "ran";
			contained.settleAndDeliver(
				{
					file,
					args: [...args],
					cwd,
					...output,
					...(pipeDrainIncomplete ? { stdoutRetained: false, stderrRetained: false } : {}),
					stderr: output.stderr.length === 0 && spawnError !== undefined ? spawnError.message : output.stderr,
					exitCode: (cleanup.status?.incomplete === true || pipeDrainIncomplete) && exitCode === 0 ? 1 : exitCode,
					leaderExit,
					signal: signalName,
					aborted,
					timedOut,
					outputCapped,
					durationMs,
					startedAt,
					launched,
					descendantsCleaned: cleanup.status?.descendantsCleaned ?? false,
					cleanupIncomplete: cleanup.status?.incomplete ?? false,
					pipeDrainIncomplete,
					failure:
						cleanup.status?.incomplete === true
							? `process group cleanup incomplete: members were still present ${SAFE_EXEC_GROUP_TEARDOWN_BOUND_MS}ms after SIGKILL`
							: pipeDrainIncomplete
								? "output pipe draining incomplete after leader exit; logs may be incomplete and escaped processes are not contained"
								: null,
				},
				{ outcome, exitCode },
				(message) => ({ ...notLaunched(message), durationMs }),
				deliver,
			);
		};

		const stopDraining = (): void => {
			if (settled) return;
			if (!inherit && (!child.stdout?.readableEnded || !child.stderr?.readableEnded)) {
				pipeDrainIncomplete = true;
				child.stdout?.destroy();
				child.stderr?.destroy();
			}
			tryFinish();
		};

		/**
		 * Settlement normally waits for both closed streams and group cleanup.
		 * An incomplete group teardown or pipe-drain deadline permits bounded
		 * settlement with the bytes received so far and an unsuccessful result.
		 * Neither path reopens group access after ESRCH.
		 */
		function tryFinish(): void {
			if (settled || !cleanup.done) return;
			if (!closed && cleanup.status?.incomplete !== true && !pipeDrainIncomplete) return;
			finish(leaderExit?.code ?? null, leaderExit?.signal ?? null);
		}

		if (timeoutMs > 0) {
			timeoutId = setTimeout(() => {
				timedOut = true;
				killChild();
			}, timeoutMs);
		}
		if (options.signal?.aborted) onAbort();
		else options.signal?.addEventListener("abort", onAbort, { once: true });

		const appendChunk = (target: "stdout" | "stderr", chunk: Buffer): void => {
			if (settled) return;
			// Every byte the child wrote counts, whatever happens to it next: the
			// counters say what was received, the retained flags say what was kept.
			if (target === "stdout") stdoutBytes += chunk.byteLength;
			else stderrBytes += chunk.byteLength;
			if (sink !== undefined && stdoutWindow !== null && stderrWindow !== null) {
				// The bounded window keeps observing so the result's tail and the
				// retained flag stay honest; a failed sink receives nothing more.
				(target === "stdout" ? stdoutWindow : stderrWindow).append(chunk);
				if (sinkError !== null) return;
				const stream = target === "stdout" ? child.stdout : child.stderr;
				try {
					const pending = target === "stdout" ? sink.onStdout?.(chunk) : sink.onStderr?.(chunk);
					if (pending !== undefined && typeof (pending as PromiseLike<void>).then === "function") {
						stream?.pause();
						void Promise.resolve(pending).then(
							() => {
								if (!settled && !aborted && sinkError === null && !stream?.destroyed) stream?.resume();
							},
							(error: unknown) => {
								if (!settled && sinkError === null) {
									sinkError = error instanceof Error ? error.message : String(error);
									killChild();
									if (leaderExit !== null) stopDraining();
								}
							},
						);
					}
				} catch (error) {
					sinkError = error instanceof Error ? error.message : String(error);
					killChild();
					if (leaderExit !== null) stopDraining();
				}
				return;
			}
			if (outputCapped) return;
			const room = maxOutputBytes - outputBytes;
			outputBytes += chunk.byteLength;
			let kept = chunk;
			if (outputBytes > maxOutputBytes) {
				outputCapped = true;
				killChild();
				// Keep the part that fits, without a character the cap would split.
				kept = trimIncompleteUtf8Suffix(chunk.subarray(0, room));
			}
			if (target === "stdout") stdout += kept.toString("utf8");
			else stderr += kept.toString("utf8");
		};

		child.stdout?.on("data", (chunk: Buffer) => appendChunk("stdout", chunk));
		child.stderr?.on("data", (chunk: Buffer) => appendChunk("stderr", chunk));
		child.on("error", (error) => finish(null, null, error));
		child.on("exit", (code, signalName) => {
			if (settled || leaderExit !== null) return;
			leaderExit = { code, signal: signalName };
			// Execution timeout ends here, but cancellation remains active through
			// settlement. Escaped descendants can retain pipes after group ESRCH.
			if (timeoutId) clearTimeout(timeoutId);
			timeoutId = null;
			if (!inherit) drainTimer = setTimeout(stopDraining, SAFE_EXEC_PIPE_DRAIN_BOUND_MS);
			cleanup.leaderExited();
			if (aborted || (sinkError !== null && (child.stdout?.isPaused() || child.stderr?.isPaused()))) stopDraining();
		});
		child.on("close", () => {
			if (settled || closed) return;
			closed = true;
			tryFinish();
		});
		if (options.input !== undefined && child.stdin) {
			child.stdin.on("error", () => {
				// Early remote exit closes stdin; the command outcome reports that failure.
			});
			child.stdin.end(options.input);
		}
	});
}

interface StagingCommandOptions {
	cwd?: string;
	/** Added to the safe environment; the caller names only what the command needs. */
	env?: Record<string, string>;
	timeoutMs: number;
	maxOutputBytes?: number;
	/** Names what launched the command in its sandbox record; absent, the record says `staging`. */
	launchLabel?: SandboxLaunchLabel;
}

/**
 * Run one fixed-argv command whose output a plan needs before it can return,
 * such as the Git clone that stages a package source. It keeps what
 * `runCommandVector` guarantees: the safe environment, the worker sandbox when
 * one is configured, a timeout and a bounded buffer, and a process group of its
 * own that is signalled after the leader ends so a clone's helpers do not
 * outlive it. A synchronous call cannot take an abort signal, so the timeout is
 * its only cancellation bound. It runs without `safety.resources` ceilings
 * because settling a systemd scope is asynchronous. Throws with the command's
 * own stderr on failure.
 */
export function runStagingCommandSync(
	file: string,
	args: ReadonlyArray<string>,
	options: StagingCommandOptions,
): string {
	const cwd = resolveSafeCwd(options.cwd);
	const sandbox = planSandboxedSpawn({ argv: [file, ...args] }, cwd);
	const facts = sandbox.launch === undefined ? undefined : launchFacts(sandbox.launch, "staging", options.launchLabel);
	const launch = sandboxLaunch(facts);
	if (sandbox.kind === "refused") {
		launch.settle({ outcome: "refused" });
		throw new Error(sandbox.message);
	}
	// `detached` makes the child lead its own process group; Node honors it for spawnSync
	// although its typings omit it, so the options travel as a variable.
	const spawnOptions = {
		cwd,
		env: buildSafeToolEnv(options.env),
		detached: process.platform !== "win32",
		windowsHide: true,
		stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"],
		encoding: "utf8" as const,
		timeout: clampTimerDelayMs(options.timeoutMs),
		killSignal: "SIGKILL" as const,
		maxBuffer: options.maxOutputBytes ?? SAFE_EXEC_DEFAULT_MAX_OUTPUT_BYTES,
	};
	const result = spawnSync(
		sandbox.kind === "sandboxed" ? sandbox.file : file,
		sandbox.kind === "sandboxed" ? sandbox.args : [...args],
		spawnOptions,
	);
	if (sandbox.kind === "sandboxed") sandbox.afterExit();
	const spawnFailed = result.pid === undefined || result.pid <= 0;
	launch.settle({
		outcome: spawnFailed ? "launch-failed" : "ran",
		exitCode: result.status,
		hint: spawnFailed
			? null
			: writeDeniedHint(facts, result.status, () => `${result.stderr ?? ""}\n${result.stdout ?? ""}`, sandboxWriteRefused),
	});
	// The leader is reaped, so what is left in its group is only what it started; pid 0 means spawn failed.
	if (result.pid !== undefined && result.pid > 0 && process.platform !== "win32") {
		try {
			process.kill(-result.pid, 0);
			process.kill(-result.pid, "SIGKILL");
		} catch {
			// ESRCH: the group is empty, which is the outcome this sweep wants.
		}
	}
	if (result.error !== undefined) {
		const reason =
			(result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
				? `timed out after ${options.timeoutMs} ms`
				: result.error.message;
		throw new Error(`${file} ${args[0] ?? ""} failed: ${reason}`);
	}
	if (result.status !== 0) {
		const detail = (result.stderr ?? "").trim().split("\n").slice(-3).join(" ");
		throw new Error(
			`${file} ${args[0] ?? ""} failed${detail ? `: ${detail}` : ` with ${result.status ?? result.signal}`}`,
		);
	}
	return result.stdout ?? "";
}

export function combineSafeOutput(result: Pick<SafeCommandResult, "stdout" | "stderr">): string {
	const { stdout, stderr } = result;
	return stderr.length > 0 ? `${stdout}${stdout.endsWith("\n") || stdout.length === 0 ? "" : "\n"}${stderr}` : stdout;
}
