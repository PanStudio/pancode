// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import type { Socket } from "node:net";
import { constants as osConstants } from "node:os";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { holdUnresolvedUserinfo, isSecretArgKey } from "../lib/secrets/redaction.js";
import { AI_AGENT_NAME } from "./agent-environment.js";
import { bashShellEnvironment, bashShellPath } from "./bash-shell.js";
import {
	gitCommitAttributionEnabled,
	pathEnvKey,
	reportCommitAttributionDiagnostic,
	stripManagedShimPath,
	withManagedGitCommitAttributionEnvironment,
} from "./git-commit-attribution.js";
import {
	applyWin32PythonUtf8,
	combineSafeOutput,
	GROUP_POLL_INTERVAL_MS,
	planContainedLaunch,
	SAFE_EXEC_PIPE_DRAIN_BOUND_MS,
} from "./safe-exec.js";
import type { EgressReport } from "./sandbox/egress/bridge.js";
import { holdsNamedCredential, knownSecretValues, scrubSandboxEnv } from "./sandbox/env-scrub.js";
import type { SandboxLaunchRecord } from "./sandbox/launch-record.js";
import type { MainSandboxPolicy } from "./sandbox/main-session.js";
import { killLiveResourceScopes } from "./sandbox/resource-limits.js";
import { signalSandboxPayload } from "./sandbox/signal.js";
import type { ResourceLimits, SandboxEnvPolicy } from "./sandbox/types.js";
import { clampTimerDelayMs } from "./timers.js";
import { applyToolEnvControls, GENERATED_TOOL_ENV_KEYS, prependSelfPancodeBin } from "./tool-env-controls.js";
import { watchWin32Command } from "./win32-command-watch.js";
import { killWin32Leftovers, killWin32ProcessTree, WIN32_COMMAND_ID, win32CommandPids } from "./win32-taskkill.js";

// Hard memory-safety ceiling for a single command's captured output. This is
// deliberately far above any display cap (see BASH_DISPLAY_MAX_BYTES in
// bash.ts, ~16 KB): output is retained and spilled to an offload file up to
// this bound, and only a runaway command that blows past it gets the child
// killed. Never truncate merely because the *display* cap was hit. The tail
// (failing assertion, compiler error, exit summary) must survive.
// A fixed memory-safety floor, not a tuning knob (#66): no setting may raise it past what one process can hold.
export const BASH_HARD_CAP_BYTES = 16 * 1024 * 1024;

/** The one default wall clock for a shell command that names none: the bash tool, `!` lines and ACP terminals (#66). */
export const BASH_DEFAULT_TIMEOUT_MS = 300_000;

export interface BashStreamByteCounts {
	observedStdoutBytes: number;
	observedStderrBytes: number;
	retainedStdoutBytes: number;
	retainedStderrBytes: number;
}

export interface BashCommandResult extends Partial<BashStreamByteCounts> {
	error: NodeJS.ErrnoException | null;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	aborted: boolean;
	timedOut: boolean;
	outputCapped: boolean;
	/** Exact bytes retained from stdout and stderr, never above the hard cap. */
	outputBytes: number;
	/**
	 * The limit that armed the timeout timer: the run's deadline or the call's `timeoutMs`, with its delay. `ms` is 0
	 * when the deadline had already passed before spawn, and then the command never started.
	 */
	timeoutLimit?: BashTimeoutLimit;
	/** Set when the shell exited before a timeout/idle deadline fired while descendants kept stdio pipes open. */
	shellExitedBeforeTimeout?: { exitCode: number; afterMs: number };
	/** A resource ceiling that ended the command (`safety.resources`), as one line for the tool result. */
	resourceNote?: string;
	/** A proxied sandboxed command's network: the origins it tried and what its proxy answered. */
	egress?: EgressReport;
	/** What the sandbox policy decided for this launch and how it settled; absent when no policy applied. */
	sandbox?: SandboxLaunchRecord;
}

export interface BashTimeoutLimit {
	/** `idle`: the command went `ms` with no output and under 1% of one core in its process tree (`idleMs`, FX-32). */
	by: "run-deadline" | "timeout" | "idle";
	ms: number;
}

export interface BashCommandProgress {
	/** Cumulative stdout captured so far. */
	stdout: string;
	/** Cumulative stderr captured so far. */
	stderr: string;
	/** Total bytes accepted from both streams so far. */
	outputBytes: number;
}

interface RunBashCommandOptions {
	cwd?: string;
	timeoutMs?: number;
	/**
	 * A `performance.now()` instant the command may not outlive: the timeout timer,
	 * armed after spawn preparation, fires at whichever of it and `timeoutMs` comes first.
	 * A deadline that has passed by then times the command out without spawning it.
	 */
	deadlineAt?: number;
	signal?: AbortSignal;
	/** Cumulative snapshots, throttled to keep terminal rendering responsive. */
	onUpdate?: (progress: BashCommandProgress) => void;
	/** Each decoded piece of accepted output, unthrottled, before any snapshot that includes it. */
	onOutput?: BashOutputListener;
	/** Set by the bash tool for a contained main-session call: it runs in the main-session sandbox with this policy. */
	shellSandbox?: MainSandboxPolicy;
	/** Called with the shell once it is spawned; off Windows its pid is also its process group id. */
	onSpawn?: (shell: ChildProcess) => void;
	/**
	 * Called once when the shell has exited and its process group runs on (`sleep 100 &`), with the result so far. The
	 * timeout is lifted and the group is the caller's to stop with `signal`; the returned promise settles once it is gone.
	 * Never called on Windows, which has no group a stop could still reach.
	 */
	onShellLeft?: (soFar: BashCommandResult) => void;
	/**
	 * Stop the command as timed out (`timeoutLimit.by` "idle") once it has gone this long with no output and, where
	 * `/proc` shows it, under 1% of one core in the shell's process tree. Absent or 0 is off (FX-32).
	 */
	idleMs?: number;
	/** The main session's `safety.resources.main` ceilings for an agent command; a worker's come from its spec. */
	resourceLimits?: ResourceLimits;
}

type BashOutputListener = (target: "stdout" | "stderr", text: string) => void;

const BASH_UPDATE_THROTTLE_MS = 100;

export interface BashProgressScheduler {
	now(): number;
	setTimeout(callback: () => void, delayMs: number): unknown;
	clearTimeout(timer: unknown): void;
}

interface BashOutputProgressController {
	/** Raw stream byte counts, independent of UTF-8 decoding and capture clipping. */
	byteCounts(): BashStreamByteCounts;
	/** Emit the initial empty cumulative snapshot, when a callback is configured. */
	start(): void;
	/** Accept one stream chunk. Returns true only when this chunk reaches the hard cap. */
	append(target: "stdout" | "stderr", chunk: Buffer): boolean;
	/** The output accepted so far. */
	snapshot(): BashCommandProgress;
	/** Seal output, cancel progress work, emit the final snapshot, and return the result fields. */
	settle(): Pick<BashCommandResult, "stdout" | "stderr" | "outputBytes" | "outputCapped">;
}

const SYSTEM_PROGRESS_SCHEDULER: BashProgressScheduler = {
	now: Date.now,
	setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
	clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Cumulative stdout/stderr fold shared by the child stream handlers and a
 * deterministic contract-test seam. Settlement is a phase, not just a final
 * boolean: once it starts, re-entrant or queued stream work is rejected while
 * the one final advisory snapshot is still allowed to publish.
 */
export function createBashOutputProgressController(
	onUpdate?: (progress: BashCommandProgress) => void,
	scheduler: BashProgressScheduler = SYSTEM_PROGRESS_SCHEDULER,
	onOutput?: BashOutputListener,
): BashOutputProgressController {
	let phase: "active" | "settling" | "settled" = "active";
	let stdout = "";
	let stderr = "";
	const stdoutDecoder = new StringDecoder("utf8");
	const stderrDecoder = new StringDecoder("utf8");
	const counts: BashStreamByteCounts = {
		observedStdoutBytes: 0,
		observedStderrBytes: 0,
		retainedStdoutBytes: 0,
		retainedStderrBytes: 0,
	};
	let outputBytes = 0;
	let outputCapped = false;
	let updateTimer: unknown = null;
	let updateDirty = false;
	let lastUpdateAt = 0;

	const snapshot = (): BashCommandProgress => ({ stdout, stderr, outputBytes });

	const emitUpdate = (final = false): void => {
		if (onUpdate === undefined || !updateDirty) return;
		if (phase !== "active" && !(final && phase === "settling")) return;
		updateDirty = false;
		lastUpdateAt = scheduler.now();
		try {
			onUpdate(snapshot());
		} catch {
			// Rendering progress is advisory and must never change command execution.
		}
	};

	const clearUpdateTimer = (): void => {
		if (updateTimer === null) return;
		scheduler.clearTimeout(updateTimer);
		updateTimer = null;
	};

	const scheduleUpdate = (): void => {
		if (onUpdate === undefined || phase !== "active") return;
		updateDirty = true;
		const delay = BASH_UPDATE_THROTTLE_MS - (scheduler.now() - lastUpdateAt);
		if (delay <= 0) {
			clearUpdateTimer();
			emitUpdate();
			return;
		}
		updateTimer ??= scheduler.setTimeout(() => {
			updateTimer = null;
			// A timer already queued by the event loop may still invoke its callback
			// after clearTimeout. The phase check makes that callback inert.
			emitUpdate();
		}, delay);
	};

	return {
		byteCounts: () => ({ ...counts }),
		snapshot,
		start(): void {
			if (phase !== "active" || onUpdate === undefined) return;
			updateDirty = true;
			emitUpdate();
		},
		append(target, chunk): boolean {
			if (phase !== "active") return false;
			if (target === "stdout") counts.observedStdoutBytes += chunk.byteLength;
			else counts.observedStderrBytes += chunk.byteLength;
			if (outputCapped) return false;
			const remaining = BASH_HARD_CAP_BYTES - outputBytes;
			const accepted = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, Math.max(0, remaining));
			outputBytes += accepted.byteLength;
			if (target === "stdout") counts.retainedStdoutBytes += accepted.byteLength;
			else counts.retainedStderrBytes += accepted.byteLength;
			if (accepted.byteLength > 0) {
				const decoded = target === "stdout" ? stdoutDecoder.write(accepted) : stderrDecoder.write(accepted);
				if (target === "stdout") stdout += decoded;
				else stderr += decoded;
				if (decoded.length > 0) onOutput?.(target, decoded);
			}
			if (accepted.byteLength < chunk.byteLength) outputCapped = true;
			scheduleUpdate();
			return outputCapped;
		},
		settle() {
			if (phase !== "active") return { ...snapshot(), outputCapped };
			phase = "settling";
			clearUpdateTimer();
			// A hard byte cap may bisect a multibyte code point. Discard the
			// decoder's incomplete suffix instead of manufacturing U+FFFD.
			if (!outputCapped) {
				for (const target of ["stdout", "stderr"] as const) {
					const rest = target === "stdout" ? stdoutDecoder.end() : stderrDecoder.end();
					if (rest.length === 0) continue;
					if (target === "stdout") stdout += rest;
					else stderr += rest;
					onOutput?.(target, rest);
				}
			}
			emitUpdate(true);
			phase = "settled";
			return { ...snapshot(), outputCapped };
		},
	};
}

/**
 * What every bash command's environment drops, sandboxed or not: exported functions, PanCode's control keys and a
 * parent PanCode's git shim, so admission resolves names on the PATH the command runs with.
 */
function baseToolEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const env = { ...source };
	stripManagedShimPath(env);
	for (const key of Object.keys(env)) if (key.startsWith("BASH_FUNC_")) Reflect.deleteProperty(env, key);
	// Bash commands have always run without ENV; safe-exec children keep it for the apps that read it.
	Reflect.deleteProperty(env, "ENV");
	env.AI_AGENT = AI_AGENT_NAME;
	return prependSelfPancodeBin(applyToolEnvControls(applyWin32PythonUtf8(env, process.platform)));
}

/**
 * PanCode's environment as a sandboxed bash command would get it, credentials scrubbed by the sandbox's rule
 * and `safety.sandboxPassEnv` honored. Scheduled job commands run with this, so cluster and toolchain
 * variables (`SLURM_CONF`, `LD_LIBRARY_PATH`, `MODULEPATH`, `VIRTUAL_ENV`) reach them.
 */
export function scrubbedCommandEnv(
	policy: SandboxEnvPolicy,
	source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
	const base = baseToolEnv(source);
	return scrubSandboxEnv(base, policy, base).env;
}

function buildToolEnv(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env = baseToolEnv(source);
	// The argument-key rule alone let bare `FOO_KEY`, `GH_PAT` and `PASSWD` through to every unsandboxed command;
	// the sandbox's name rule already counts them as credentials. A path under such a name is where one lives and stays.
	for (const [key, value] of Object.entries(env))
		if (isSecretArgKey(key) || holdsNamedCredential(key, value)) Reflect.deleteProperty(env, key);
	return env;
}

// Login-profile sourcing is the dominant per-call spawn overhead: `-l`
// re-reads /etc/profile and the user's profile chain on EVERY call (~10ms on
// a lean profile, hundreds of ms with nvm/conda in it). The profile exists to
// shape the environment, so capture that environment once per process and
// spawn every subsequent command as `bash -o pipefail -c` with the snapshot. Each
// call still gets a fresh shell. Only the env composition is cached, so
// there is no state bleed and cancellation semantics are untouched. When the
// capture fails (profile error, timeout, no PATH), every call falls back to
// the filtered non-login environment; failed capture must not source secrets again.
// The capture is one asynchronous run per process, shared: execution awaits it and admission, which is synchronous,
// reads its snapshot once it settled and says so while it is pending, so a profile with side effects runs once and
// nothing blocks the event loop on it.
const LOGIN_ENV_CAPTURE_TIMEOUT_MS = 10_000;

let loginEnvCapture: Promise<NodeJS.ProcessEnv | null> | null = null;
/** The settled login capture. Null when the capture failed, and meaningful only once {@link loginEnvSettled}. */
let loginEnvSnapshot: NodeJS.ProcessEnv | null = null;
let loginEnvSettled = false;

/** `pending` means the login profile has not been captured yet, so what it exports is unknown. */
type ToolEnvProbe = "set" | "unset" | "pending";

/**
 * Whether the environment a bash command will run with sets `key` to a non-empty value. The login profile can export
 * the key, so until the capture has settled an unset key reads `pending`; a probe starts the capture.
 */
export function probeToolEnv(key: string): ToolEnvProbe {
	const value = buildToolEnv({ ...process.env, ...loginEnvSnapshot })[key];
	if (value !== undefined && value !== "") return "set";
	if (loginEnvSettled) return "unset";
	void startLoginEnvCapture();
	return "pending";
}

/** NUL-delimited `env -0` output to an env map; null when unusable (no PATH). */
function parseNullDelimitedEnv(raw: string): NodeJS.ProcessEnv | null {
	const env: NodeJS.ProcessEnv = {};
	for (const entry of raw.split("\0")) {
		if (entry.length === 0) continue;
		const eq = entry.indexOf("=");
		if (eq <= 0) continue;
		env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return typeof env.PATH === "string" && env.PATH.length > 0 ? env : null;
}

/** Keeps the pending capture's child, pipe and timer alive in the event loop; null once nothing is pending. */
let holdLoginEnvCapture: (() => void) | null = null;

/**
 * A login bash prints its environment; null when it failed or timed out. Until a command waits on it the capture holds
 * no event-loop handle, so a run that ends first is not kept open by it, and a still-running child dies with the process.
 */
function captureLoginEnv(shell: string): Promise<NodeJS.ProcessEnv | null> {
	return new Promise<NodeJS.ProcessEnv | null>((resolve) => {
		let stdout = "";
		let settled = false;
		// The login profile is the operator's code: it runs in its own session, away from the TUI's terminal (M-12).
		const child = spawn(shell, ["-lc", "env -0"], {
			env: buildToolEnv(),
			stdio: ["ignore", "pipe", "ignore"],
			detached: true,
		});
		// A piped stdio stream is a socket, which can be unref'd like the child.
		const pipe = child.stdout as Socket | null;
		const killOnExit = (): void => {
			try {
				if (child.pid !== undefined) signalProcessGroup(child.pid, "SIGKILL");
			} catch {
				child.kill("SIGKILL");
			}
		};
		const finish = (value: NodeJS.ProcessEnv | null): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			process.off("exit", killOnExit);
			holdLoginEnvCapture = null;
			resolve(value);
		};
		const timer = setTimeout(() => {
			killOnExit();
			finish(null);
		}, LOGIN_ENV_CAPTURE_TIMEOUT_MS);
		timer.unref();
		child.unref();
		pipe?.unref();
		process.once("exit", killOnExit);
		holdLoginEnvCapture = () => {
			timer.ref();
			child.ref();
			pipe?.ref();
		};
		pipe?.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.on("error", () => finish(null));
		child.on("close", (code) => finish(code === 0 ? parseNullDelimitedEnv(stdout) : null));
	});
}

interface BashSpawnPlan {
	env: NodeJS.ProcessEnv;
	/** The same environment before any credential filter, which `safety.sandboxPassEnv` names are kept from. */
	source: NodeJS.ProcessEnv;
}

/**
 * Starts the process's one login capture, or returns the one already started; every reader shares it, so the profile
 * runs once. A session calls it as soon as its bash tool's environment controls are set; any first need starts it
 * otherwise. Where the capture does not run it settles at once as failed.
 */
export function startLoginEnvCapture(): Promise<NodeJS.ProcessEnv | null> {
	if (loginEnvCapture !== null) return loginEnvCapture;
	// Git Bash's login environment spells PATH and the other path lists the MSYS way, which the Windows-side env
	// PanCode hands every child cannot take, so there the capture does not run and reads as failed. Skip too when no
	// bash resolves on this host.
	const shell = process.platform === "win32" ? null : bashShellPath();
	if (shell === null) {
		loginEnvSettled = true;
		loginEnvCapture = Promise.resolve(null);
		return loginEnvCapture;
	}
	loginEnvCapture = captureLoginEnv(shell).then((env) => {
		// The capture ran with this moment's generated keys; the snapshot outlives that moment.
		if (env !== null) for (const key of GENERATED_TOOL_ENV_KEYS) Reflect.deleteProperty(env, key);
		loginEnvSnapshot = env;
		loginEnvSettled = true;
		return env;
	});
	return loginEnvCapture;
}

async function bashSpawnPlan(): Promise<BashSpawnPlan> {
	const capture = startLoginEnvCapture();
	// A command waits on it now, so the capture must keep the process alive until it settles.
	holdLoginEnvCapture?.();
	const captured = await capture;
	// Captured (login-transformed) values win; keys added to process.env after
	// the capture still flow through; the PanCode control keys are re-stripped
	// last so they never reach the child from either source.
	const merged = captured === null ? process.env : { ...process.env, ...captured };
	return { env: buildToolEnv(merged), source: baseToolEnv(merged) };
}

/**
 * The PATH a bash command runs with, read at once: the login profile's once its capture has settled, the process's
 * when that capture failed or does not run, and null while it is pending, which a read starts. A pending read has no
 * PATH to fall back on: the launching one is not what the command will run with.
 */
export function bashSearchPath(): string | null {
	if (!loginEnvSettled) {
		void startLoginEnvCapture();
		if (!loginEnvSettled) return null;
	}
	const env = buildToolEnv({ ...process.env, ...loginEnvSnapshot });
	return env[pathEnvKey(env)] ?? "";
}

/** The credential values a command run through {@link runBashCommand} could print, read from the environment it inherits. */
export async function bashSecretValues(secretNames?: Iterable<string>): Promise<string[]> {
	return knownSecretValues((await bashSpawnPlan()).source, secretNames);
}

/**
 * The merged output of a command still running. The merge writes the newline that keeps stderr off stdout's last line, and
 * stdout can still grow there, so `https://u:pw` followed by stderr must stay held while `http://h:8080\n` followed by the
 * same stderr has really ended. The two read the same once merged, which is why the hold comes first (#446).
 */
export function combineLiveBashOutput(progress: Pick<BashCommandResult, "stdout" | "stderr">): string {
	const { stdout, stderr } = progress;
	return combineSafeOutput({ stdout: stderr.length > 0 ? holdUnresolvedUserinfo(stdout) : stdout, stderr });
}

/** A `required` sandbox with no backend, or a host with no bash: the command never spawned. */
function notSpawnedResult(message: string): BashCommandResult {
	return {
		error: { name: "Error", message, code: 126 } as unknown as NodeJS.ErrnoException,
		stdout: "",
		stderr: message,
		exitCode: 126,
		signal: null,
		aborted: false,
		timedOut: false,
		outputCapped: false,
		outputBytes: Buffer.byteLength(message, "utf8"),
	};
}

/** A settled command's error: null for a clean exit, else its exit code or terminating signal. */
function exitError(code: number | null, signalName: NodeJS.Signals | null): NodeJS.ErrnoException | null {
	if (code === 0 && signalName === null) return null;
	return {
		name: "Error",
		message: signalName ? `command terminated by ${signalName}` : `command exited with code ${code ?? "?"}`,
		code: code ?? undefined,
		signal: signalName ?? undefined,
	} as NodeJS.ErrnoException;
}

/** The run's deadline passed during spawn preparation: the command times out without starting (XR-12). */
function deadlinePassedResult(): BashCommandResult {
	return {
		error: {
			name: "Error",
			message: "the run's deadline passed before the command started",
			code: "ETIMEDOUT",
		} as NodeJS.ErrnoException,
		stdout: "",
		stderr: "",
		exitCode: null,
		signal: null,
		aborted: false,
		timedOut: true,
		outputCapped: false,
		outputBytes: 0,
		timeoutLimit: { by: "run-deadline", ms: 0 },
	};
}

/**
 * The timer's delay and which limit sets it, measured now; null when no limit applies. Which limit wins is decided on
 * the unrounded time left, so a deadline a fraction of a millisecond short of `timeout` is still named as the cause.
 */
function armedTimeoutLimit(timeout: number, deadlineAt: number | undefined): BashTimeoutLimit | null {
	if (deadlineAt === undefined) return timeout > 0 ? { by: "timeout", ms: timeout } : null;
	const left = deadlineAt - performance.now();
	return timeout > 0 && timeout <= left
		? { by: "timeout", ms: timeout }
		: { by: "run-deadline", ms: Math.max(0, Math.ceil(left)) };
}

/**
 * Ownership record for a tracked command process group: maps each tracked member pid to its `/proc/<pid>/stat` start
 * time, or `null` when `/proc` start times are unavailable (e.g. macOS).
 */
interface LiveCommandGroup {
	members: Map<number, string> | null;
}

/** Process groups of commands this process started that may still hold members, keyed by leader pid. */
const liveCommandGroups = new Map<number, LiveCommandGroup>();

function readLinuxProcStartTime(pid: number): { start: string; pgid: number; zombie: boolean } | null {
	if (process.platform !== "linux") return null;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = stat.lastIndexOf(")");
		if (close === -1) return null;
		const fields = stat.slice(close + 2).split(" ");
		return { start: fields[19] ?? "", pgid: Number(fields[2]), zombie: fields[0] === "Z" };
	} catch {
		return null;
	}
}

function processGroupExists(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function readLinuxGroupMembers(groupId: number): Map<number, string> | null {
	if (process.platform !== "linux") return null;
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return null;
	}
	const members = new Map<number, string>();
	for (const name of names) {
		if (!/^\d+$/u.test(name)) continue;
		const pid = Number(name);
		const info = readLinuxProcStartTime(pid);
		if (info !== null && !info.zombie && info.pgid === groupId && info.start !== "") {
			members.set(pid, info.start);
		}
	}
	return members;
}

function captureSpawnCommandGroup(groupId: number): LiveCommandGroup {
	// Off Linux (e.g. macOS) /proc start times are unavailable, so keep signalling the recorded group.
	if (process.platform !== "linux") return { members: null };
	const leader = readLinuxProcStartTime(groupId);
	if (leader !== null && !leader.zombie && leader.start !== "") {
		return { members: new Map([[groupId, leader.start]]) };
	}
	return { members: readLinuxGroupMembers(groupId) };
}

function refreshLiveCommandGroup(groupId: number): void {
	if (!liveCommandGroups.has(groupId)) return;
	if (!processGroupExists(groupId)) {
		liveCommandGroups.delete(groupId);
		return;
	}
	if (process.platform !== "linux") return;
	const members = readLinuxGroupMembers(groupId);
	if (members === null) return;
	if (members.size === 0) {
		liveCommandGroups.delete(groupId);
		return;
	}
	liveCommandGroups.set(groupId, { members });
}

function liveCommandGroupStillOwned(pgid: number, record: LiveCommandGroup): boolean {
	// Off Linux (e.g. macOS) /proc start times are unavailable, so keep signalling the recorded group.
	if (record.members === null) return true;
	for (const [memberPid, expectedStart] of record.members) {
		const current = readLinuxProcStartTime(memberPid);
		if (current !== null && !current.zombie && current.start === expectedStart && current.pgid === pgid) {
			return true;
		}
	}
	return false;
}

/**
 * Walk `/proc` to find every live process belonging to a bash command: `rootPid`,
 * every process in `groupId`, all descendants by parent PID, and every previously
 * seen process in `known` whose `/proc/<pid>/stat` start time still matches (so
 * a `setsid` or `setpgid` descendant like GNU `timeout` stays tracked even after
 * the shell exits and is reparented, while PID reuse never matches an unrelated
 * process). Updates `known` in place to the live set. Returns null off Linux.
 */
function scanLinuxCommandProcesses(
	rootPid: number,
	groupId: number,
	known: Map<number, string>,
): { ticks: Map<number, number>; members: Map<number, string> } | null {
	// Off Linux only output counts, as documented; a /proc another OS mounts is not read.
	if (process.platform !== "linux") return null;
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return null;
	}
	const children = new Map<number, number[]>();
	const ticks = new Map<number, number>();
	const started = new Map<number, string>();
	const seeds: number[] = [];
	for (const name of names) {
		if (!/^\d+$/u.test(name)) continue;
		let stat: string;
		try {
			stat = readFileSync(`/proc/${name}/stat`, "utf8");
		} catch {
			continue;
		}
		// The command name sits in parentheses and may hold spaces; the fields after it are fixed.
		const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
		const pid = Number(name);
		const ppid = Number(fields[1]);
		const list = children.get(ppid);
		if (list === undefined) children.set(ppid, [pid]);
		else list.push(pid);
		// utime, stime, cutime, cstime. A short-lived child is seen only through the CPU its parent reaped into cutime and
		// cstime, so those count; a child sampled alive and then reaped is counted twice, which only errs toward busy and
		// delays an idle stop by at most one window.
		ticks.set(
			pid,
			[11, 12, 13, 14].reduce((sum, index) => sum + (Number(fields[index]) || 0), 0),
		);
		const start = fields[19] ?? "";
		started.set(pid, start);
		// A zombie spends no more CPU and is not a live member.
		if (fields[0] === "Z") continue;
		if (pid === rootPid || Number(fields[2]) === groupId || known.get(pid) === start) seeds.push(pid);
	}
	const memberTicks = new Map<number, number>();
	const members = new Map<number, string>();
	for (let pid = seeds.pop(); pid !== undefined; pid = seeds.pop()) {
		if (members.has(pid)) continue;
		const start = started.get(pid);
		if (start === undefined) continue;
		members.set(pid, start);
		memberTicks.set(pid, ticks.get(pid) ?? 0);
		seeds.push(...(children.get(pid) ?? []));
	}
	known.clear();
	for (const [pid, start] of members) known.set(pid, start);
	return { ticks: memberTicks, members };
}

/** Linux reports /proc CPU times in USER_HZ, which is 100 on the architectures Node supports (`getconf CLK_TCK`). */
const LINUX_TICKS_PER_SECOND = 100;
/**
 * The share of one core under which a silent command counts as idle. A hung test run is not tick-silent: its runner's
 * timers and its tsx service gained a tick every few seconds, about 0.2% of a core, where a busy command spends a
 * whole core (u90).
 */
const IDLE_CPU_SHARE = 0.01;

/** Whether the samples span at least `windowMs` and the command spent under `IDLE_CPU_SHARE` of one core's `windowMs`. */
function cpuIdleAcross(spent: ReadonlyArray<{ at: number; ticks: number }>, windowMs: number): boolean {
	const first = spent[0];
	const last = spent.at(-1);
	if (first === undefined || last === undefined || last.at - first.at < windowMs) return false;
	return last.ticks - first.ticks < (windowMs / 1000) * LINUX_TICKS_PER_SECOND * IDLE_CPU_SHARE;
}

/** Shells that wrap a backgrounded `setsid` pipeline (e.g. `(cd dir && setsid nohup ./srv > log 2>&1 < /dev/null &)`). */
const DETACHED_HOLDER_SHELLS = new Set(["sh", "bash", "dash", "zsh", "ksh", "ash", "mksh"]);
/** Short drain grace after the foreground shell exits before checking if only a `setsid` wrapper holds stdio open. */
const DETACHED_SETSID_PIPE_GRACE_MS = 250;

function readLinuxStdioTargets(pid: number): Set<string> {
	const targets = new Set<string>();
	for (const fd of ["1", "2"]) {
		try {
			targets.add(readlinkSync(`/proc/${pid}/fd/${fd}`));
		} catch {
			// fd closed or process exited.
		}
	}
	return targets;
}

/**
 * On Linux, returns true when the foreground shell has exited and every live
 * process remaining in `groupId` is a subshell waiting on a `setsid`-detached
 * child (a different session id) that redirected stdout/stderr away from the
 * subshell's pipe/socket handles. Destroying our pipe ends then returns the
 * foreground exit code immediately without touching the detached daemon, while
 * an unredirected `sleep 30 &` in the same session still waits until timeout.
 */
function onlyDetachedSetsidHolders(groupId: number): boolean {
	let names: string[];
	try {
		names = readdirSync("/proc");
	} catch {
		return false;
	}
	const procs = new Map<number, { comm: string; ppid: number; pgid: number; sid: number }>();
	for (const name of names) {
		if (!/^\d+$/u.test(name)) continue;
		try {
			const stat = readFileSync(`/proc/${name}/stat`, "utf8");
			const open = stat.indexOf("(");
			const close = stat.lastIndexOf(")");
			if (open === -1 || close === -1) continue;
			const comm = stat.slice(open + 1, close);
			const fields = stat.slice(close + 2).split(" ");
			if (fields[0] === "Z") continue;
			procs.set(Number(name), {
				comm,
				ppid: Number(fields[1]),
				pgid: Number(fields[2]),
				sid: Number(fields[3]),
			});
		} catch {
			// The process exited between readdir and read.
		}
	}
	const groupMembers = [...procs.entries()].filter(([, info]) => info.pgid === groupId);
	if (groupMembers.length === 0) return false;
	let sawDetachedChild = false;
	for (const [holderPid, info] of groupMembers) {
		if (!DETACHED_HOLDER_SHELLS.has(info.comm)) return false;
		const holderPipes = readLinuxStdioTargets(holderPid);
		const children = [...procs.entries()].filter(([, child]) => child.ppid === holderPid);
		if (children.length === 0) return false;
		for (const [childPid, childInfo] of children) {
			if (childInfo.sid === groupId) return false;
			sawDetachedChild = true;
			for (const target of readLinuxStdioTargets(childPid)) if (holderPipes.has(target)) return false;
		}
	}
	return sawDetachedChild;
}

/**
 * Signal a detached process group. On macOS, sending SIGKILL directly to a group
 * races with members mid-fork (a newly forked child can escape as an orphan);
 * stopping the group first freezes forkers before the terminal signal. For
 * SIGTERM, SIGCONT immediately resumes members so graceful handlers run rather
 * than sitting stopped until the SIGKILL grace timer fires.
 */
export function signalProcessGroup(
	pgid: number,
	signalName: NodeJS.Signals,
	platform: NodeJS.Platform = process.platform,
	killFn: (pid: number, signal?: NodeJS.Signals | number) => boolean = process.kill,
): void {
	if (platform === "darwin" && (signalName === "SIGKILL" || signalName === "SIGTERM")) {
		try {
			killFn(-pgid, "SIGSTOP");
		} catch {
			// Group may already be gone or unstoppable; still attempt the target signal below.
		}
		try {
			killFn(-pgid, signalName);
		} finally {
			if (signalName === "SIGTERM") {
				try {
					killFn(-pgid, "SIGCONT");
				} catch {
					// Already exited.
				}
			}
		}
		return;
	}
	killFn(-pgid, signalName);
}

/**
 * SIGKILL every command group this process started. A dispatched worker calls it when cancelled: each command runs in
 * its own group, so the parent's kill of the worker's group misses it, and the 5 s escalation timer below dies with
 * the worker.
 */
export function killLiveCommandGroups(): void {
	for (const [pgid, record] of liveCommandGroups) {
		if (!liveCommandGroupStillOwned(pgid, record)) continue;
		try {
			signalProcessGroup(pgid, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
	liveCommandGroups.clear();
	// A limited command's scope also holds what it moved out of its group.
	killLiveResourceScopes();
}

/** Starts the id of every command this process ran; null until the first. */
let win32CommandOwner: string | null = null;

/**
 * Ends what this process's commands left running on Windows, such as a server started with `&`. A session and a
 * dispatched worker call it at their end, where the sandbox or killLiveCommandGroups does it on Linux: a server would
 * keep its port, and a worker's its worktree's folder. The watcher does the same for a process that was killed.
 */
export async function endWin32CommandLeftovers(): Promise<void> {
	if (process.platform === "win32" && win32CommandOwner !== null) await killWin32Leftovers(win32CommandOwner);
}

/** The programs of commands that the last search on Windows found. */
let win32Running: number[] = [];

/**
 * Whether something this process's commands started still runs: a command in the background, or a server that a
 * finished one left with `&`. Windows is searched, about 0.2 s, only once nothing of the last search is left. A
 * search that failed counts as yes, because on a no the client may end this process and the server with it.
 */
export async function commandsStillRun(): Promise<boolean> {
	if (process.platform !== "win32")
		return [...liveCommandGroups].some(
			([pgid, record]) => processGroupExists(pgid) && liveCommandGroupStillOwned(pgid, record),
		);
	win32Running = win32Running.filter((pid) => {
		try {
			return process.kill(pid, 0);
		} catch {
			return false;
		}
	});
	if (win32Running.length > 0 || win32CommandOwner === null) return win32Running.length > 0;
	const found = await win32CommandPids(win32CommandOwner);
	win32Running = found ?? [];
	return found === null || found.length > 0;
}

/**
 * A Windows program such as cmd, PowerShell or a .NET tool writes a pipe in its console's code page, 437 or 850, where a
 * character the page lacks is lost before PanCode can decode it. The hidden console is this command's own, so it is set
 * to UTF-8 there, on the command's first line to keep Bash's line numbers.
 */
function withWindowsUtf8Console(command: string): string {
	return process.platform === "win32" ? `chcp.com 65001 >/dev/null 2>&1 || :; ${command}` : command;
}

export async function runBashCommand(command: string, options: RunBashCommandOptions = {}): Promise<BashCommandResult> {
	const shell = bashShellPath();
	if (shell === null) {
		return notSpawnedResult(
			process.platform === "win32"
				? "no bash was found on this host; install Git for Windows (Git Bash) or put its bash.exe on PATH (#421)"
				: "no bash was found on this host; install bash or put it on PATH",
		);
	}
	const plan = await bashSpawnPlan();
	const cwd = options.cwd ?? process.cwd();
	// Preserve an upstream failure through output filters such as tail, so
	// verification receipts cannot report success merely because the filter
	// succeeded. A caller can explicitly opt out with `set +o pipefail`.
	const shellArgv: [string, ...string[]] = [shell, "-o", "pipefail", "-c", withWindowsUtf8Console(command)];
	const contained = planContainedLaunch({
		argv: shellArgv,
		cwd,
		defaultLabel: "shell",
		...(options.shellSandbox !== undefined ? { shellSandbox: options.shellSandbox } : {}),
		typedGitWritablePaths: [],
		...(options.resourceLimits !== undefined ? { resourceLimits: options.resourceLimits } : {}),
		resolveEnv: (sandboxEnv) => {
			// A sandboxed command reaches the network without a judgment, so its
			// environment loses every credential variable before the sandbox starts;
			// the scrub covers the names the plain filter drops and more.
			const toolEnv = bashShellEnvironment(
				shell,
				sandboxEnv !== undefined ? scrubSandboxEnv(plan.source, sandboxEnv, plan.source).env : plan.env,
			);
			const attribution = withManagedGitCommitAttributionEnvironment(toolEnv, {
				cwd,
				enabled: gitCommitAttributionEnabled(process.env),
			});
			reportCommitAttributionDiagnostic(attribution.diagnostic);
			return attribution.env;
		},
	});
	if (contained.kind === "refused") {
		return {
			...notSpawnedResult(contained.message),
			...(contained.sandbox !== undefined ? { sandbox: contained.sandbox } : {}),
		};
	}
	if (win32CommandOwner === null) {
		win32CommandOwner = randomUUID();
		watchWin32Command(win32CommandOwner);
	}
	const commandId = `${win32CommandOwner}-${randomUUID()}`;
	return new Promise<BashCommandResult>((deliver) => {
		const timeout = clampTimerDelayMs(options.timeoutMs ?? BASH_DEFAULT_TIMEOUT_MS);
		let aborted = false;
		let timedOut = false;
		let idledOut = false;
		let settled = false;
		let timeoutId: ReturnType<typeof setTimeout> | null = null;
		let idleTimer: ReturnType<typeof setInterval> | null = null;
		let killGraceTimer: ReturnType<typeof setTimeout> | null = null;
		let drainTimer: ReturnType<typeof setTimeout> | null = null;
		let killSent = false;
		// Checked immediately before spawn: a run deadline spent by preparation starts no command (XR-12).
		if (armedTimeoutLimit(timeout, options.deadlineAt)?.ms === 0) {
			deliver(contained.cancelBeforeSpawn(deadlinePassedResult()));
			return;
		}
		const output = createBashOutputProgressController(options.onUpdate, undefined, options.onOutput);

		const child = spawn(contained.spawnFile, contained.spawnArgs, {
			...(options.cwd === undefined ? {} : { cwd: options.cwd }),
			env: process.platform === "win32" ? { ...contained.spawnEnv, [WIN32_COMMAND_ID]: commandId } : contained.spawnEnv,
			detached: process.platform !== "win32",
			windowsHide: true,
			stdio: contained.stdio(["ignore", "pipe", "pipe"]),
		});
		if (child.pid !== undefined) options.onSpawn?.(child);
		const groupId = process.platform !== "win32" ? child.pid : undefined;
		if (groupId !== undefined) liveCommandGroups.set(groupId, captureSpawnCommandGroup(groupId));
		const spawnedAt = performance.now();
		let shellExited: { exitCode: number | null; signal: NodeJS.Signals | null; afterMs: number } | undefined;
		let detachedPipeTimer: ReturnType<typeof setTimeout> | null = null;
		/** Watches a group that runs on with its output redirected, so no closing pipe says when it is gone. */
		let closedPoll: ReturnType<typeof setInterval> | null = null;
		child.once("exit", (code, signalName) => {
			shellExited = {
				exitCode: code,
				signal: signalName,
				afterMs: Math.max(0, Math.round(performance.now() - spawnedAt)),
			};
			// Output pipes can hold settlement open after the shell exits, so record the survivors (`sleep 60 &`) now:
			// the exit-time kill accepts only recorded members. An empty group costs one signal-0 probe and no scan.
			if (groupId !== undefined) refreshLiveCommandGroup(groupId);
			const { onShellLeft } = options;
			if (groupId !== undefined && (process.platform === "linux" || onShellLeft) && !settled && !killSent) {
				detachedPipeTimer = setTimeout(() => {
					detachedPipeTimer = null;
					if (settled || killSent || shellExited === undefined) return;
					if (!onlyDetachedSetsidHolders(groupId)) {
						// A process that left the group (`setsid`) is out of a stop's reach, so the line waits for it as before.
						if (onShellLeft === undefined || !hasOwnedProcesses()) return;
						if (timeoutId) clearTimeout(timeoutId);
						onShellLeft({
							error: exitError(shellExited.exitCode, shellExited.signal),
							...output.snapshot(),
							outputCapped: false,
							exitCode: shellExited.exitCode,
							signal: shellExited.signal,
							aborted: false,
							timedOut: false,
						});
					} else {
						// Drain and discard instead of destroying the read ends so a later writer
						// in the detached subshell (e.g. `(setsid x >log 2>&1; echo done; post) &`)
						// does not die of SIGPIPE; unref the pipe handles so they never pin Node exit.
						for (const stream of [child.stdout, child.stderr]) {
							if (!stream) continue;
							stream.removeAllListeners("data");
							stream.on("data", () => {});
							stream.resume();
							(stream as unknown as { unref?: () => void }).unref?.();
						}
						child.unref?.();
						settleExit(shellExited.exitCode, shellExited.signal);
					}
				}, DETACHED_SETSID_PIPE_GRACE_MS);
				detachedPipeTimer.unref?.();
			}
		});
		contained.attach(child);
		let exitedBeforeTimeout: typeof shellExited;

		output.start();

		const killKnown = new Map<number, string>();

		let win32Kill: Promise<void> | null = null;

		const sendSignal = (signalName: NodeJS.Signals): void => {
			const pid = child.pid;
			if (process.platform === "win32") {
				win32Kill = killWin32ProcessTree(child, signalName, commandId);
				return;
			}
			if (pid) {
				// On Linux, snapshot every live descendant (including children like GNU
				// `timeout` that call `setpgid(0, 0)` into their own process group) and
				// verify `/proc/<pid>/stat` start times so PID reuse never kills an
				// unrelated process.
				const linuxMembers =
					process.platform === "linux" ? scanLinuxCommandProcesses(pid, groupId ?? pid, killKnown)?.members : undefined;
				// A sandboxed payload sits in its own session inside the sandbox, out of
				// the launcher's group. TERM goes to the payload alone so its own
				// handler runs and the launcher exits after it; KILL reaches both.
				const payloadSignalled = contained.sandboxed && signalSandboxPayload(pid, signalName);
				if (payloadSignalled && signalName !== "SIGKILL") return;
				let groupSignalled = false;
				try {
					signalProcessGroup(pid, signalName);
					groupSignalled = true;
				} catch {
					// Group may already be gone while a setpgid descendant still runs.
				}
				if (linuxMembers !== undefined) {
					for (const [memberPid, expectedStart] of linuxMembers) {
						if (memberPid === pid) continue;
						const current = readLinuxProcStartTime(memberPid);
						if (current === null || current.zombie || current.start !== expectedStart) continue;
						try {
							process.kill(memberPid, signalName);
						} catch {
							// Process exited between scan and signal.
						}
					}
				}
				if (groupSignalled || (linuxMembers !== undefined && linuxMembers.size > 0)) return;
			}
			child.kill(signalName);
		};

		const hasOwnedProcesses = (): boolean => {
			const pid = child.pid;
			if (pid === undefined) return false;
			if (process.platform !== "win32") {
				try {
					process.kill(-pid, 0);
					return true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "EPERM") return true;
				}
				if (process.platform === "linux") {
					for (const [memberPid, expectedStart] of killKnown) {
						const current = readLinuxProcStartTime(memberPid);
						if (current !== null && !current.zombie && current.start === expectedStart) return true;
					}
				}
			}
			return child.exitCode === null && child.signalCode === null;
		};

		const resolveAfterCancellation = (result: BashCommandResult, outcome: "ran" | "launch-failed"): void => {
			// A TERM handler can exit while a same-group child ignores TERM and
			// holds no pipes. Keep the original result, but do not let close discard
			// the escalation that still owns that child's cancellation. A member that is
			// only slower to end, as bwrap's own init under load, costs that moment and
			// not the whole grace.
			if (killGraceTimer !== null && hasOwnedProcesses()) {
				setTimeout(resolveAfterCancellation, GROUP_POLL_INTERVAL_MS, result, outcome);
				return;
			}
			if (killGraceTimer !== null) {
				clearTimeout(killGraceTimer);
				killGraceTimer = null;
				if (groupId !== undefined) liveCommandGroups.delete(groupId);
			}
			const finish = () => contained.settleAndDeliver(result, { outcome }, notSpawnedResult, deliver);
			// PanCode may exit once this settles, and the kill of what outlived the shell would end with it.
			if (win32Kill !== null) void win32Kill.then(finish);
			else finish();
		};

		const killChild = (): void => {
			if (killSent) return;
			killSent = true;
			// A server the command started dies with it; note it while it still listens.
			contained.sampleEgressListeners();
			sendSignal("SIGTERM");
			killGraceTimer = setTimeout(() => {
				killGraceTimer = null;
				if (hasOwnedProcesses() || (process.platform === "win32" && !settled)) sendSignal("SIGKILL");
				if (groupId !== undefined) liveCommandGroups.delete(groupId);
				// A descendant outside the group (setsid; or a detached Windows grandchild
				// that survived taskkill /T) can hold the output pipes past the kill, and
				// without this `close` waits for it however long it runs, so neither an
				// abort nor a timeout settles (#445).
				if (settled) return;
				drainTimer = setTimeout(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
				}, SAFE_EXEC_PIPE_DRAIN_BOUND_MS);
			}, 5000);
		};

		function onAbort(): void {
			aborted = true;
			killChild();
		}

		// Measured now, after spawn preparation, so preparation cannot carry the wait past the deadline (XR-12).
		const armed = armedTimeoutLimit(timeout, options.deadlineAt);
		const limit = armed === null ? null : { ...armed, ms: Math.max(1, armed.ms) };
		if (limit !== null) {
			timeoutId = setTimeout(() => {
				timedOut = true;
				exitedBeforeTimeout ??= shellExited;
				killChild();
			}, limit.ms);
		}
		const limitField = limit === null ? {} : { timeoutLimit: limit };
		// The idle stop names itself as the limit that ended the command; otherwise the armed limit stands.
		const idleMs = clampTimerDelayMs(options.idleMs ?? 0);
		const stopLimitField = (): { timeoutLimit?: BashTimeoutLimit } =>
			idledOut ? { timeoutLimit: { by: "idle", ms: idleMs } } : limitField;
		let lastActivity = performance.now();
		if (idleMs > 0 && child.pid !== undefined) {
			const pid = child.pid;
			// CPU the tree has spent so far, by the time of each sample, back to the newest sample at least `idleMs` old. It grows
			// by each process's own ticks since the last sample, plus every tick of a process seen for the first time, so a
			// member that exits takes none of the survivors' new CPU with it.
			const spent: Array<{ at: number; ticks: number }> = [];
			let seen: Map<number, { start: string; ticks: number }> | null = null;
			let treeGone = false;
			const sampleCpu = (): ReturnType<typeof scanLinuxCommandProcesses> => {
				// Off Linux (no /proc) only output counts. With /proc, the command's processes are sampled by group and by
				// descent into `killKnown`, so both idle tracking and cancellation cover double-forked daemons seen while running.
				const sample = scanLinuxCommandProcesses(pid, groupId ?? pid, killKnown);
				if (sample === null || sample.members.size === 0) return sample;
				const now = performance.now();
				const previous = seen;
				let grown = 0;
				seen = new Map();
				for (const [member, start] of sample.members) {
					const ticks = sample.ticks.get(member) ?? 0;
					seen.set(member, { start, ticks });
					if (previous === null) continue;
					const before = previous.get(member);
					grown += before?.start === start ? Math.max(0, ticks - before.ticks) : ticks;
				}
				spent.push({ at: now, ticks: (spent.at(-1)?.ticks ?? 0) + grown });
				while (spent.length > 1 && now - (spent[1]?.at ?? now) >= idleMs) spent.shift();
				return sample;
			};
			// The shell has only just started, so the first sample is that shell with no CPU spent and walks no /proc.
			const shellStart = readLinuxProcStartTime(pid);
			if (shellStart !== null && !shellStart.zombie) {
				killKnown.set(pid, shellStart.start);
				seen = new Map([[pid, { start: shellStart.start, ticks: 0 }]]);
				spent.push({ at: performance.now(), ticks: 0 });
			}
			idleTimer = setInterval(
				() => {
					if (settled || killSent) return;
					const sample = sampleCpu();
					if (performance.now() - lastActivity < idleMs) return;
					if (sample !== null && sample.members.size === 0) {
						// Nothing could be sampled, yet the command's group still has a member: not proof of idleness.
						if (hasOwnedProcesses()) return;
						// The last process can exit during this tick, its output and `close` still unread: one more tick reads them.
						// A command still open after that has an untracked process holding its pipes.
						if (!treeGone) {
							treeGone = true;
							return;
						}
					}
					if (sample !== null && sample.members.size > 0 && !cpuIdleAcross(spent, idleMs)) return;
					idledOut = true;
					timedOut = true;
					exitedBeforeTimeout ??= shellExited;
					killChild();
				},
				Math.max(50, Math.min(5000, Math.floor(idleMs / 4))),
			);
			idleTimer.unref?.();
		}
		const clearTimers = (): void => {
			if (timeoutId) clearTimeout(timeoutId);
			if (idleTimer !== null) clearInterval(idleTimer);
			if (detachedPipeTimer !== null) clearTimeout(detachedPipeTimer);
			if (closedPoll !== null) clearInterval(closedPoll);
			if (drainTimer) clearTimeout(drainTimer);
		};

		if (options.signal?.aborted) {
			onAbort();
		} else {
			options.signal?.addEventListener("abort", onAbort, { once: true });
		}

		const appendChunk = (target: "stdout" | "stderr", chunk: Buffer): void => {
			lastActivity = performance.now();
			if (output.append(target, chunk)) killChild();
		};

		child.stdout?.on("data", (chunk: Buffer) => appendChunk("stdout", chunk));
		child.stderr?.on("data", (chunk: Buffer) => appendChunk("stderr", chunk));
		child.on("error", (error) => {
			if (settled) return;
			settled = true;
			clearTimers();
			contained.closeEgress();
			const finalOutput = output.settle();
			options.signal?.removeEventListener("abort", onAbort);
			const scopedFailure = contained.scopedSpawnError(error.message, notSpawnedResult);
			if (scopedFailure !== null) {
				deliver(scopedFailure);
				return;
			}
			resolveAfterCancellation(
				{
					error: error as NodeJS.ErrnoException,
					...finalOutput,
					...output.byteCounts(),
					exitCode: null,
					signal: null,
					aborted,
					timedOut,
					...stopLimitField(),
				},
				"launch-failed",
			);
		});
		const settleExit = (code: number | null, signalName: NodeJS.Signals | null): void => {
			if (groupId !== undefined) {
				if (!hasOwnedProcesses()) liveCommandGroups.delete(groupId);
				else refreshLiveCommandGroup(groupId);
			}
			if (settled) return;
			settled = true;
			clearTimers();
			const finalOutput = output.settle();
			options.signal?.removeEventListener("abort", onAbort);
			contained.closeEgress();
			const shellExitedBeforeTimeout =
				timedOut && exitedBeforeTimeout !== undefined
					? {
							exitCode:
								exitedBeforeTimeout.exitCode ??
								(exitedBeforeTimeout.signal ? 128 + (osConstants.signals[exitedBeforeTimeout.signal] ?? 0) : 1),
							afterMs: exitedBeforeTimeout.afterMs,
						}
					: undefined;
			resolveAfterCancellation(
				{
					error: exitError(code, signalName),
					...finalOutput,
					...output.byteCounts(),
					exitCode: code,
					signal: signalName,
					aborted,
					timedOut,
					...stopLimitField(),
					...(shellExitedBeforeTimeout === undefined ? {} : { shellExitedBeforeTimeout }),
				},
				"ran",
			);
		};
		child.on("close", (code, signalName) => {
			if (options.onShellLeft === undefined || groupId === undefined || !hasOwnedProcesses()) {
				settleExit(code, signalName);
				return;
			}
			closedPoll = setInterval(() => {
				if (!hasOwnedProcesses()) settleExit(code, signalName);
			}, DETACHED_SETSID_PIPE_GRACE_MS);
		});
	});
}
