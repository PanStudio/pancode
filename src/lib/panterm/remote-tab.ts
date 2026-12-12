// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Minimal typed launch and bounded auto-reattach seam for remote tabs (Phase 1).
 *
 * Phase 2 wires PanTerm window restoration, trust classes and lane actions into
 * these safe argument vectors and the reconnect loop. This module never accepts
 * remote-supplied commands or environment variables, never replays keystrokes on
 * reconnect, and never creates a duplicate session when a ref is stale, ended,
 * busy, or unknown.
 */

import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { isSafeId } from "../../core/safe-id.js";
import { shellJoin } from "../../core/shell-quote.js";
import {
	hasControlChars,
	isSafeRemoteTabRef,
	REMOTE_TAB_EXIT_CODES,
	type RemoteTabLifecycleState,
} from "../herdr/remote-tab-host.js";

const DEFAULT_SSH_CONNECT_TIMEOUT_SEC = 10;
const DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC = 15;
const DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX = 3;
const DEFAULT_RECONNECT_MAX_ATTEMPTS = 5;
const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 500;
const DEFAULT_RECONNECT_MAX_DELAY_MS = 5_000;
const DEFAULT_RECONNECT_BUDGET_MS = 30_000;
const DEFAULT_RECONNECT_HEALTHY_MS = 10_000;
const SAFE_REMOTE_PANCODE_RE = /^[A-Za-z0-9/._+@-]+$/u;

/** Structurally compatible with `SshHostEndpoint` from dispatch without cross-layer imports. */
export interface RemoteTabSshEndpoint {
	readonly id: string;
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly connectTimeoutSec?: number;
	/** Remote pancode binary path (default `pancode`); single safe executable token only. */
	readonly pancodeBinary?: string;
}

export type RemoteTabHostAction =
	| { readonly kind: "identity" }
	| { readonly kind: "create"; readonly cwd?: string; readonly memberId?: string; readonly ticketStdin?: boolean }
	| { readonly kind: "attach"; readonly ref: string }
	| { readonly kind: "status"; readonly ref: string }
	| { readonly kind: "detach"; readonly ref: string }
	| { readonly kind: "end"; readonly ref: string }
	| { readonly kind: "lane-bridge"; readonly ref: string }
	| { readonly kind: "list" }
	| { readonly kind: "cleanup" };

export type RemoteTabViewerState =
	| "attaching"
	| "attached"
	| "reconnecting"
	| "detached"
	| "disconnected"
	| "ended"
	| "busy"
	| "unknown";

export interface RemoteTabViewerRunResult {
	readonly outcome: "detached" | "ended" | "busy" | "unknown" | "disconnected";
	readonly attempts: number;
	readonly lastExitCode: number | null;
	readonly lastSignal: NodeJS.Signals | null;
}

export interface RemoteTabViewerSpawnSpec {
	readonly file: string;
	readonly args: readonly string[];
	readonly env?: NodeJS.ProcessEnv;
}

export type RemoteTabPrepareAttemptResult =
	| { readonly ok: true; readonly spawnSpec: RemoteTabViewerSpawnSpec }
	| { readonly ok: false; readonly retryable: boolean };

export interface RemoteTabViewerLoopOptions {
	readonly ref: string;
	readonly spawnSpec: RemoteTabViewerSpawnSpec;
	/**
	 * Optional per-attempt preparation hook returning fresh verified spawn arguments before each viewer launch.
	 * Returning `{ ok: false, retryable: true }` backs off within the existing reconnect budget without spawning
	 * stale arguments; `{ ok: false, retryable: false }` terminates retries immediately.
	 */
	readonly prepareAttempt?: (attempt: number) => Promise<RemoteTabPrepareAttemptResult>;
	/** Optional post-exit host status check to distinguish clean detach from ended. */
	readonly inspectStatus?: () => Promise<RemoteTabLifecycleState>;
	/** Optional hook run immediately after a retryable viewer drop to fence any orphaned viewer child before backoff. */
	readonly onViewerDrop?: () => Promise<void>;
	readonly maxAttempts?: number;
	readonly initialDelayMs?: number;
	readonly maxDelayMs?: number;
	readonly budgetMs?: number;
	/** Minimum healthy run duration after which a later drop receives a fresh recovery budget. */
	readonly healthyRunMs?: number;
	readonly signal?: AbortSignal;
	readonly onStateChange?: (state: RemoteTabViewerState, attempt: number) => void;
}

function assertSafeRef(ref: string): void {
	if (!isSafeRemoteTabRef(ref)) throw new Error(`unsafe remote-tab ref: ${ref}`);
}

/**
 * Safe fixed argument vector for invoking the internal host seam
 * (`pancode remote-tab <verb> ...`). Never accepts arbitrary commands or env.
 */
export function buildRemoteTabHostArgv(action: RemoteTabHostAction): string[] {
	switch (action.kind) {
		case "create": {
			const args = ["remote-tab", "create", "--json"];
			if (action.cwd !== undefined) {
				if (hasControlChars(action.cwd)) throw new Error("cwd must not contain control characters");
				args.push("--cwd", action.cwd);
			}
			if (action.memberId !== undefined) {
				if (hasControlChars(action.memberId)) throw new Error("memberId must not contain control characters");
				if (!isSafeId(action.memberId)) throw new Error(`unsafe session member id: ${action.memberId}`);
				args.push("--member", action.memberId);
			}
			if (action.ticketStdin === true) args.push("--ticket-stdin");
			return args;
		}
		case "attach":
			assertSafeRef(action.ref);
			return ["remote-tab", "attach", action.ref];
		case "lane-bridge":
			assertSafeRef(action.ref);
			return ["remote-tab", "lane-bridge", action.ref];
		case "status":
		case "detach":
		case "end":
			assertSafeRef(action.ref);
			return ["remote-tab", action.kind, action.ref, "--json"];
		case "identity":
		case "list":
		case "cleanup":
			return ["remote-tab", action.kind, "--json"];
	}
}

function remotePancodeBinary(endpoint: RemoteTabSshEndpoint): string {
	const bin = endpoint.pancodeBinary?.trim() || "pancode";
	if (!SAFE_REMOTE_PANCODE_RE.test(bin)) throw new Error(`unsafe remote pancode binary: ${bin}`);
	return bin;
}

/**
 * Fixed shell-quoted remote command string for one `pancode remote-tab` verb, shared by Phase 1's SSH builder and
 * Phase 2's trust-constrained SSH builder (`buildConstrainedRemoteTabSshArgs`).
 */
export function buildRemoteTabHostCommand(endpoint: RemoteTabSshEndpoint, action: RemoteTabHostAction): string {
	return shellJoin([remotePancodeBinary(endpoint), ...buildRemoteTabHostArgv(action)]);
}

/**
 * Safe OpenSSH argv for Phase 2 control (`-T`) or PTY viewer (`-tt`) legs.
 * Uses strict batch mode, no forwarding, no local env forwarding, and fixed
 * `pancode remote-tab` verbs only.
 */
export function buildRemoteTabSshArgs(endpoint: RemoteTabSshEndpoint, action: RemoteTabHostAction): string[] {
	if (endpoint.host.trim().length === 0 || hasControlChars(endpoint.host) || /\s/u.test(endpoint.host)) {
		throw new Error("ssh endpoint host must be non-empty without control characters or whitespace");
	}
	const connectTimeout = endpoint.connectTimeoutSec ?? DEFAULT_SSH_CONNECT_TIMEOUT_SEC;
	const args: string[] = [
		"-o",
		"BatchMode=yes",
		"-o",
		`ConnectTimeout=${connectTimeout}`,
		"-o",
		`ServerAliveInterval=${DEFAULT_SSH_SERVER_ALIVE_INTERVAL_SEC}`,
		"-o",
		`ServerAliveCountMax=${DEFAULT_SSH_SERVER_ALIVE_COUNT_MAX}`,
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ForwardX11=no",
		action.kind === "attach" ? "-tt" : "-T",
	];
	if (endpoint.port !== undefined) args.push("-p", String(endpoint.port));
	if (endpoint.identityFile) args.push("-i", endpoint.identityFile);
	if (endpoint.user) args.push("-l", endpoint.user);
	const remoteCommand = buildRemoteTabHostCommand(endpoint, action);
	// Terminate OpenSSH options before destination so host cannot be parsed as a flag and `--` is not sent to remote sh.
	args.push("--", endpoint.host, remoteCommand);
	return args;
}

interface TtyInputDiscarder {
	readonly start: () => void;
	readonly handoff: () => void;
	readonly restore: () => void;
}

function createTtyInputDiscarder(): TtyInputDiscarder {
	const stdin = process.stdin;
	let active = false;
	let rawChanged = false;
	let originalRaw = false;
	const discard = (): void => {
		// Drop bytes entered while disconnected or starting so the kernel PTY buffer never replays them on attach.
	};
	const detachReader = (): void => {
		if (!active) return;
		active = false;
		stdin.off("data", discard);
		stdin.pause();
		stdin.unref?.();
	};
	return {
		start: (): void => {
			if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return;
			if (!rawChanged) originalRaw = stdin.isRaw;
			try {
				// Always issue setRawMode(true) because a dead child viewer may have modified kernel termios outside Node's cache.
				stdin.setRawMode(true);
				rawChanged = true;
				if (!active) {
					active = true;
					stdin.on("data", discard);
					stdin.resume();
				}
			} catch {
				// Best-effort discard; leave stdin untouched if termios cannot be modified.
			}
		},
		handoff: detachReader,
		restore: (): void => {
			detachReader();
			if (!rawChanged) return;
			rawChanged = false;
			try {
				stdin.setRawMode(originalRaw);
			} catch {
				// Best-effort restore when leaving the supervisor or handing off without a probe.
			}
		},
	};
}

interface SpawnViewerOptions {
	readonly signal?: AbortSignal;
	readonly inspectStatus?: () => Promise<RemoteTabLifecycleState>;
	readonly firstProbeDelayMs?: number;
	readonly repeatProbeDelayMs?: number;
	readonly steadyRepeatProbeDelayMs?: number;
	readonly onAttached?: () => void;
}

function spawnViewerOnce(
	spec: RemoteTabViewerSpawnSpec,
	options: SpawnViewerOptions = {},
): Promise<{ code: number | null; signal: NodeJS.Signals | null; attachedObservedAt: number | null }> {
	return new Promise((resolveExit) => {
		if (options.signal?.aborted) {
			resolveExit({ code: 0, signal: null, attachedObservedAt: null });
			return;
		}
		const child = spawn(spec.file, [...spec.args], {
			stdio: "inherit",
			...(spec.env !== undefined ? { env: spec.env } : {}),
		});
		let exited = false;
		let attachedObservedAt: number | null = null;
		let probeTimer: ReturnType<typeof setTimeout> | null = null;
		let probeCount = 0;

		const clearProbeTimer = (): void => {
			if (probeTimer !== null) {
				clearTimeout(probeTimer);
				probeTimer = null;
			}
		};

		const scheduleProbe = (delayMs: number): void => {
			if (exited || attachedObservedAt !== null || options.inspectStatus === undefined) return;
			probeTimer = setTimeout(() => {
				probeTimer = null;
				if (exited || attachedObservedAt !== null || options.inspectStatus === undefined) return;
				probeCount += 1;
				const nextDelay =
					probeCount < 20
						? (options.repeatProbeDelayMs ?? 1_000)
						: Math.max(options.repeatProbeDelayMs ?? 1_000, options.steadyRepeatProbeDelayMs ?? 1_000);
				void options
					.inspectStatus()
					.then((status) => {
						if (exited || attachedObservedAt !== null) return;
						if (status === "attached") {
							attachedObservedAt = performance.now();
							options.onAttached?.();
							return;
						}
						scheduleProbe(nextDelay);
					})
					.catch(() => {
						if (!exited && attachedObservedAt === null) {
							scheduleProbe(nextDelay);
						}
					});
			}, delayMs);
			probeTimer.unref?.();
		};

		if (options.inspectStatus !== undefined) {
			scheduleProbe(options.firstProbeDelayMs ?? 500);
		}

		const finishChild = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
			if (exited) return;
			exited = true;
			clearProbeTimer();
			options.signal?.removeEventListener("abort", onAbort);
			resolveExit({ code, signal: exitSignal, attachedObservedAt });
		};

		const onAbort = (): void => {
			clearProbeTimer();
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", () => finishChild(REMOTE_TAB_EXIT_CODES.failed, null));
		child.once("exit", (code, exitSignal) => finishChild(code, exitSignal));
	});
}

function isRetryableViewerDrop(code: number | null, signal: NodeJS.Signals | null): boolean {
	return signal !== null || code === REMOTE_TAB_EXIT_CODES.viewerDropped || code === 129 || code === 255;
}

/**
 * Bounded auto-reattach supervisor for an existing remote-tab ref.
 *
 * Reattaches ONLY to the given ref on accidental viewer/link loss with capped
 * exponential backoff and total budget, never replaying input and never creating
 * a duplicate session. Stops immediately on clean detach, confirmed end, live
 * lease refusal (`busy`), or unknown ref.
 */
export async function runRemoteTabViewerLoop(options: RemoteTabViewerLoopOptions): Promise<RemoteTabViewerRunResult> {
	assertSafeRef(options.ref);
	const maxAttempts = Math.max(1, options.maxAttempts ?? DEFAULT_RECONNECT_MAX_ATTEMPTS);
	const initialDelayMs = Math.max(10, options.initialDelayMs ?? DEFAULT_RECONNECT_INITIAL_DELAY_MS);
	const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS);
	const budgetMs = Math.max(initialDelayMs, options.budgetMs ?? DEFAULT_RECONNECT_BUDGET_MS);
	const healthyRunMs = Math.max(10, options.healthyRunMs ?? DEFAULT_RECONNECT_HEALTHY_MS);

	let attempts = 0;
	let incidentAttempts = 0;
	let delayMs = initialDelayMs;
	let reconnectDeadline: number | null = null;
	let lastExitCode: number | null = null;
	let lastSignal: NodeJS.Signals | null = null;
	let preSpawnWasAttached = false;

	const finish = (outcome: RemoteTabViewerRunResult["outcome"]): RemoteTabViewerRunResult => {
		options.onStateChange?.(outcome, attempts);
		return { outcome, attempts, lastExitCode, lastSignal };
	};
	const ttyDiscarder = createTtyInputDiscarder();
	const fastProbeDelayMs = Math.max(10, Math.min(Math.floor(healthyRunMs / 5), 50));
	const steadyProbeDelayMs = Math.max(20, Math.min(Math.floor(healthyRunMs / 4), 2_000));

	try {
		for (;;) {
			if (options.signal?.aborted) return finish("detached");
			if (reconnectDeadline !== null && performance.now() >= reconnectDeadline) return finish("disconnected");
			if (preSpawnWasAttached && options.inspectStatus !== undefined) {
				const rechecked = await options.inspectStatus().catch(() => "unknown" as const);
				if (options.signal?.aborted) return finish("detached");
				if (rechecked === "ended") return finish("ended");
				const remaining = reconnectDeadline === null ? fastProbeDelayMs : reconnectDeadline - performance.now();
				if (remaining <= 0) return finish("disconnected");
				if (rechecked !== "detached") {
					try {
						const waitMs = Math.min(fastProbeDelayMs, remaining);
						await sleep(waitMs, undefined, options.signal ? { signal: options.signal } : undefined);
					} catch {
						return finish("detached");
					}
					continue;
				}
				preSpawnWasAttached = false;
			}
			attempts += 1;
			incidentAttempts += 1;
			const currentAttempt = attempts;
			const probeStartup = options.inspectStatus !== undefined;
			const attemptState: RemoteTabViewerState = currentAttempt === 1 ? "attaching" : "reconnecting";
			let activeSpawnSpec = options.spawnSpec;
			if (options.prepareAttempt !== undefined) {
				ttyDiscarder.start();
				options.onStateChange?.(attemptState, currentAttempt);
				const prepared = await options.prepareAttempt(currentAttempt);
				if (options.signal?.aborted) return finish("detached");
				if (!prepared.ok) {
					if (!prepared.retryable || incidentAttempts >= maxAttempts) return finish("disconnected");
					const now = performance.now();
					reconnectDeadline ??= now + budgetMs;
					const remaining = reconnectDeadline - now;
					if (remaining <= 0 || delayMs >= remaining) return finish("disconnected");
					try {
						await sleep(delayMs, undefined, options.signal ? { signal: options.signal } : undefined);
					} catch {
						return finish("detached");
					}
					if (performance.now() >= reconnectDeadline) return finish("disconnected");
					delayMs = Math.min(maxDelayMs, delayMs * 2);
					continue;
				}
				activeSpawnSpec = prepared.spawnSpec;
				if (!probeStartup) ttyDiscarder.restore();
			} else {
				if (probeStartup) ttyDiscarder.start();
				else ttyDiscarder.restore();
				options.onStateChange?.(attemptState, currentAttempt);
			}
			const viewerRun = await spawnViewerOnce(activeSpawnSpec, {
				...(options.signal !== undefined ? { signal: options.signal } : {}),
				...(probeStartup
					? {
							inspectStatus: options.inspectStatus,
							firstProbeDelayMs: fastProbeDelayMs,
							repeatProbeDelayMs: fastProbeDelayMs,
							steadyRepeatProbeDelayMs: steadyProbeDelayMs,
							onAttached: () => {
								ttyDiscarder.handoff();
								options.onStateChange?.("attached", currentAttempt);
							},
						}
					: {}),
			});
			const exitAt = performance.now();
			preSpawnWasAttached = false;
			lastExitCode = viewerRun.code;
			lastSignal = viewerRun.signal;

			if (options.signal?.aborted) return finish("detached");
			if (viewerRun.code === REMOTE_TAB_EXIT_CODES.unknown) return finish("unknown");
			if (viewerRun.code === REMOTE_TAB_EXIT_CODES.ended) return finish("ended");
			if (viewerRun.code === REMOTE_TAB_EXIT_CODES.busy) return finish("busy");
			if (viewerRun.code === REMOTE_TAB_EXIT_CODES.ok && viewerRun.signal === null) {
				if (!options.inspectStatus) return finish("detached");
				const finalState = await options.inspectStatus().catch(() => "unknown" as const);
				if (finalState === "ended") return finish("ended");
				if (finalState === "detached") return finish("detached");
				return finish("unknown");
			}
			if (!isRetryableViewerDrop(viewerRun.code, viewerRun.signal)) return finish("disconnected");

			// Only a demonstrably attached run lasting >= healthyRunMs earns a fresh recovery budget and backoff window.
			if (viewerRun.attachedObservedAt !== null && exitAt - viewerRun.attachedObservedAt >= healthyRunMs) {
				incidentAttempts = 1;
				reconnectDeadline = null;
				delayMs = initialDelayMs;
			}
			if (incidentAttempts >= maxAttempts) {
				if (options.inspectStatus) {
					const probed = await options.inspectStatus().catch(() => "unknown" as const);
					if (probed === "ended") return finish("ended");
				}
				return finish("disconnected");
			}

			ttyDiscarder.start();
			await options.onViewerDrop?.().catch(() => {
				// Best-effort fencing of orphaned viewer child before discarding input and backing off.
			});
			if (options.inspectStatus) {
				// Transient control loss (throw or unknown) must not abort reconnect; only confirmed ended is terminal.
				const probed = await options.inspectStatus().catch(() => "unknown" as const);
				if (probed === "ended") return finish("ended");
				preSpawnWasAttached = probed === "attached";
			}

			const now = performance.now();
			reconnectDeadline ??= now + budgetMs;
			const remaining = reconnectDeadline - now;
			if (remaining <= 0 || delayMs >= remaining) return finish("disconnected");

			options.onStateChange?.("reconnecting", currentAttempt);
			try {
				await sleep(delayMs, undefined, options.signal ? { signal: options.signal } : undefined);
			} catch {
				return finish("detached");
			}
			if (performance.now() >= reconnectDeadline) return finish("disconnected");
			delayMs = Math.min(maxDelayMs, delayMs * 2);
		}
	} finally {
		ttyDiscarder.restore();
	}
}
