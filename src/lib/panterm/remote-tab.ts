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
	| { readonly kind: "create"; readonly cwd?: string; readonly memberId?: string }
	| { readonly kind: "attach"; readonly ref: string }
	| { readonly kind: "status"; readonly ref: string }
	| { readonly kind: "detach"; readonly ref: string }
	| { readonly kind: "end"; readonly ref: string }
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

export interface RemoteTabViewerLoopOptions {
	readonly ref: string;
	readonly spawnSpec: RemoteTabViewerSpawnSpec;
	/** Optional post-exit host status check to distinguish clean detach from ended. */
	readonly inspectStatus?: () => Promise<RemoteTabLifecycleState>;
	readonly maxAttempts?: number;
	readonly initialDelayMs?: number;
	readonly maxDelayMs?: number;
	readonly budgetMs?: number;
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
			return args;
		}
		case "attach":
			assertSafeRef(action.ref);
			return ["remote-tab", "attach", action.ref];
		case "status":
		case "detach":
		case "end":
			assertSafeRef(action.ref);
			return ["remote-tab", action.kind, action.ref, "--json"];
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
 * Safe OpenSSH argv for Phase 2 control (`-T`) or PTY viewer (`-tt`) legs.
 * Uses strict batch mode, no forwarding, no local env forwarding, and fixed
 * `pancode remote-tab` verbs only.
 */
export function buildRemoteTabSshArgs(endpoint: RemoteTabSshEndpoint, action: RemoteTabHostAction): string[] {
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
	const remoteCommand = shellJoin([remotePancodeBinary(endpoint), ...buildRemoteTabHostArgv(action)]);
	args.push(endpoint.host, "--", remoteCommand);
	return args;
}

function spawnViewerOnce(
	spec: RemoteTabViewerSpawnSpec,
	signal?: AbortSignal,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
	return new Promise((resolveExit) => {
		if (signal?.aborted) {
			resolveExit({ code: 0, signal: null });
			return;
		}
		const child = spawn(spec.file, [...spec.args], {
			stdio: "inherit",
			...(spec.env !== undefined ? { env: spec.env } : {}),
		});
		const onAbort = (): void => {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
		};
		signal?.addEventListener("abort", onAbort, { once: true });
		child.once("error", () => {
			signal?.removeEventListener("abort", onAbort);
			resolveExit({ code: REMOTE_TAB_EXIT_CODES.failed, signal: null });
		});
		child.once("exit", (code, exitSignal) => {
			signal?.removeEventListener("abort", onAbort);
			resolveExit({ code, signal: exitSignal });
		});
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

	let attempts = 0;
	let delayMs = initialDelayMs;
	let reconnectDeadline: number | null = null;
	let lastExitCode: number | null = null;
	let lastSignal: NodeJS.Signals | null = null;

	const finish = (outcome: RemoteTabViewerRunResult["outcome"]): RemoteTabViewerRunResult => {
		options.onStateChange?.(outcome, attempts);
		return { outcome, attempts, lastExitCode, lastSignal };
	};

	for (;;) {
		if (options.signal?.aborted) return finish("detached");
		attempts += 1;
		options.onStateChange?.(attempts === 1 ? "attaching" : "reconnecting", attempts);
		const exit = await spawnViewerOnce(options.spawnSpec, options.signal);
		lastExitCode = exit.code;
		lastSignal = exit.signal;

		if (options.signal?.aborted) return finish("detached");
		if (exit.code === REMOTE_TAB_EXIT_CODES.unknown) return finish("unknown");
		if (exit.code === REMOTE_TAB_EXIT_CODES.ended) return finish("ended");
		if (exit.code === REMOTE_TAB_EXIT_CODES.busy) return finish("busy");
		if (exit.code === REMOTE_TAB_EXIT_CODES.ok && exit.signal === null) {
			const finalState = options.inspectStatus
				? await options.inspectStatus().catch(() => "detached" as const)
				: "detached";
			return finish(finalState === "ended" ? "ended" : "detached");
		}
		if (!isRetryableViewerDrop(exit.code, exit.signal) || attempts >= maxAttempts) return finish("disconnected");

		if (options.inspectStatus) {
			const probed = await options.inspectStatus().catch(() => "unknown" as const);
			if (probed === "ended" || probed === "unknown") return finish(probed);
		}

		const now = performance.now();
		reconnectDeadline ??= now + budgetMs;
		const remaining = reconnectDeadline - now;
		if (remaining <= 0) return finish("disconnected");

		options.onStateChange?.("reconnecting", attempts);
		try {
			await sleep(Math.min(delayMs, remaining), undefined, options.signal ? { signal: options.signal } : undefined);
		} catch {
			return finish("detached");
		}
		delayMs = Math.min(maxDelayMs, delayMs * 2);
	}
}
