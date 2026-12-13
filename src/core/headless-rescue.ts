// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Watched headless job rescue lifetime separation.
 *
 * Separates the waiting CLI caller's lifetime from the real session host's
 * lifetime so an accepted rescue releases ONLY the waiting caller (exit 6,
 * one-line stderr notice naming the session ID, private child pipes closed so
 * outer script pipelines never hang) while the same host process continues
 * interactively with the same session, limits, and active work.
 *
 * Ordinary completion, failure, timeout, and cancellation before rescue stream
 * the child's real fd 1/fd 2 pipes until `"close"` and preserve exact output,
 * JSON envelopes written at `exit`, exit-code remapping, and piped stdin bytes
 * without replacing global `process.stdout.write` across awaits.
 */

import type { ChildProcess } from "node:child_process";
import type { HeadlessCallerExitEvent, SessionControlMachine } from "./session-control-machine.js";
import { formatHeadlessTakeoverNotice, HEADLESS_TAKEOVER_EXIT_CODE } from "./views/session-control.js";

export type HeadlessHostIpcMessage =
	| { readonly type: "watched-host-hello"; readonly protocol: 1 }
	| { readonly type: "watched-host-ack"; readonly independent: true }
	| { readonly type: "rescued"; readonly sessionId: string; readonly exitCode: number; readonly notice: string };

export interface HeadlessHostLifetimeDeps {
	readonly control: SessionControlMachine;
	readonly disarmDeadline?: () => void;
	readonly subscribeShutdown?: (listener: () => void) => () => void;
	readonly onRescued?: (event: HeadlessCallerExitEvent) => void;
	readonly onCallerSettled?: (event: HeadlessCallerExitEvent) => void;
}

export interface HeadlessHostLifetime {
	/** True once an authorized watched rescue switched this host to interactive mode. */
	wasRescued(): boolean;
	/** Called by the headless host when the initial run finishes without rescue; settles the caller once. */
	settleOrdinary(
		reason: "completed" | "failed" | "timed_out" | "canceled",
		exitCode: number,
	): HeadlessCallerExitEvent | null;
	/** Invoked by `SessionControlMachine.onHeadlessCallerExit` so rescue or settlement triggers once. */
	handleCallerExit(event: HeadlessCallerExitEvent): void;
	/** Wait until a rescued interactive host receives an authorized stop or shutdown signal. */
	waitUntilInteractiveEnd(): Promise<number>;
	/** Notify that the rescued interactive host should now end with `exitCode`. */
	endInteractive(exitCode?: number): void;
	dispose(): void;
}

export function createHeadlessHostLifetime(deps: HeadlessHostLifetimeDeps): HeadlessHostLifetime {
	let rescued = false;
	let callerExitSeen = false;
	let interactiveEnded = false;
	let resolveInteractiveEnd: ((code: number) => void) | null = null;
	const interactiveDone = new Promise<number>((resolve) => {
		resolveInteractiveEnd = resolve;
	});

	const endInteractive = (exitCode = 0): void => {
		if (interactiveEnded) return;
		interactiveEnded = true;
		resolveInteractiveEnd?.(exitCode);
	};

	const unsubscribeShutdown = deps.subscribeShutdown?.(() => {
		endInteractive(0);
	});

	return {
		wasRescued: () => rescued,
		handleCallerExit(event) {
			if (callerExitSeen) return;
			callerExitSeen = true;
			if (event.reason === "rescued") {
				rescued = true;
				deps.disarmDeadline?.();
				deps.onRescued?.(event);
				return;
			}
			deps.onCallerSettled?.(event);
		},
		settleOrdinary(reason, exitCode) {
			if (rescued) return null;
			const settled = deps.control.settleHeadlessCaller({ reason, exitCode });
			return settled.ok ? settled.callerExit : null;
		},
		waitUntilInteractiveEnd: () => interactiveDone,
		endInteractive,
		dispose() {
			unsubscribeShutdown?.();
			endInteractive(0);
		},
	};
}

/**
 * Prove over an explicit IPC handshake that this process was spawned as the
 * detached watched-headless host by `runWatchedHeadlessCaller`. An arbitrary
 * IPC parent (for example a test runner using `child_process.fork`) will not
 * answer this handshake and is never mistaken for an independent host.
 */
export async function negotiateWatchedHostHandshake(timeoutMs = 150): Promise<boolean> {
	if (typeof process.send !== "function" || !process.connected) return false;
	return await new Promise<boolean>((resolve) => {
		let settled = false;
		const finish = (ok: boolean): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			process.off("message", onMessage);
			process.off("disconnect", onDisconnect);
			resolve(ok);
		};
		const onMessage = (raw: unknown): void => {
			if (isHeadlessIpcMessage(raw) && raw.type === "watched-host-ack" && raw.independent === true) {
				finish(true);
			}
		};
		const onDisconnect = (): void => finish(false);
		const timer = setTimeout(() => finish(false), timeoutMs);
		timer.unref?.();
		process.on("message", onMessage);
		process.once("disconnect", onDisconnect);
		try {
			process.send?.({ type: "watched-host-hello", protocol: 1 });
		} catch {
			finish(false);
		}
	});
}

interface DestroyableStream {
	destroy?: () => void;
	end?: () => void;
	on?: (event: string, listener: (...args: never[]) => void) => unknown;
	off?: (event: string, listener: (...args: never[]) => void) => unknown;
	removeListener?: (event: string, listener: (...args: never[]) => void) => unknown;
}

/** Minimal IPC + pipe child contract so callers own private pipes and release them cleanly on rescue. */
export interface WatchedHeadlessChild {
	readonly stdin?: (NodeJS.WritableStream & DestroyableStream) | null;
	readonly stdout?: (NodeJS.ReadableStream & DestroyableStream) | null;
	readonly stderr?: (NodeJS.ReadableStream & DestroyableStream) | null;
	on(event: "message", listener: (msg: unknown) => void): unknown;
	on(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", listener: (err: Error) => void): unknown;
	off?(event: "message", listener: (msg: unknown) => void): unknown;
	off?(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	off?(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	off?(event: "error", listener: (err: Error) => void): unknown;
	send?(message: unknown): boolean;
	disconnect?(): void;
	unref?(): void;
	kill?(signal?: NodeJS.Signals | number): boolean;
}

export interface WatchedHeadlessCallerDeps {
	/** Spawn the independent host detached with `stdio: ["pipe", "pipe", "pipe", "ipc"]` (private pipes owned by caller). */
	readonly spawnHost: () => WatchedHeadlessChild | ChildProcess;
	/** Optional piped stdin stream forwarded verbatim as bytes to the child's stdin. */
	readonly stdin?: NodeJS.ReadableStream;
	readonly writeStdout: (chunk: Buffer | string) => void;
	readonly writeStderr: (chunk: Buffer | string) => void;
	readonly onSignal?: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

function isHeadlessIpcMessage(raw: unknown): raw is HeadlessHostIpcMessage {
	if (typeof raw !== "object" || raw === null) return false;
	const rec = raw as Record<string, unknown>;
	if (rec.type === "watched-host-hello") return rec.protocol === 1;
	if (rec.type === "watched-host-ack") return rec.independent === true;
	if (rec.type === "rescued") {
		return typeof rec.sessionId === "string" && typeof rec.exitCode === "number" && typeof rec.notice === "string";
	}
	return false;
}

function signalExitCode(signal: NodeJS.Signals): number {
	return signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143;
}

/**
 * Run a waiting headless caller connected to a detached independent host over
 * private stdio pipes + a private IPC channel.
 *
 * - Normal completion/failure/timeout/cancellation: forwards exact stdout and
 *   stderr bytes (including synchronous `exit`-hook envelopes) until `"close"`
 *   and returns the child's exact final exit code.
 * - Rescue: immediately stops forwarding, closes its own private pipes and IPC,
 *   unrefs the live host, prints the single stderr notice, and exits 6 so outer
 *   shell pipelines never hang and no later host output reaches this caller.
 */
export async function runWatchedHeadlessCaller(deps: WatchedHeadlessCallerDeps): Promise<number> {
	const child = deps.spawnHost();
	const hasPipes = child.stdout != null || child.stderr != null;
	return await new Promise<number>((resolve) => {
		let finished = false;
		let unsubscribeSignals: (() => void) | undefined;

		const onStdout = (chunk: Buffer | string): void => {
			if (!finished) deps.writeStdout(chunk);
		};
		const onStderr = (chunk: Buffer | string): void => {
			if (!finished) deps.writeStderr(chunk);
		};
		const ignorePipeError = (): void => {
			// Child exited or detached before stdin drained.
		};

		const cleanup = (detachHost: boolean): void => {
			unsubscribeSignals?.();
			child.off?.("message", onMessage);
			child.off?.("close", onClose);
			child.off?.("exit", onExit);
			child.off?.("error", onError);
			child.stdout?.removeListener?.("data", onStdout);
			child.stderr?.removeListener?.("data", onStderr);
			if (deps.stdin !== undefined && child.stdin != null) {
				try {
					deps.stdin.unpipe(child.stdin);
				} catch {
					// Already unpiped.
				}
			}
			if (detachHost) {
				try {
					child.stdin?.destroy?.();
				} catch {
					// Pipe already closed.
				}
				try {
					child.stdout?.destroy?.();
				} catch {
					// Pipe already closed.
				}
				try {
					child.stderr?.destroy?.();
				} catch {
					// Pipe already closed.
				}
				try {
					child.disconnect?.();
				} catch {
					// IPC channel already closed by the host.
				}
				child.unref?.();
			}
		};

		const finish = (exitCode: number, detachHost: boolean): void => {
			if (finished) return;
			finished = true;
			cleanup(detachHost);
			resolve(exitCode);
		};

		const onMessage = (raw: unknown): void => {
			if (finished || !isHeadlessIpcMessage(raw)) return;
			if (raw.type === "watched-host-hello") {
				try {
					child.send?.({ type: "watched-host-ack", independent: true });
				} catch {
					// Child disconnected before ack.
				}
				return;
			}
			if (raw.type === "rescued") {
				const notice = raw.notice.length > 0 ? raw.notice : formatHeadlessTakeoverNotice(raw.sessionId);
				// Detach before writing the single caller notice so zero post-rescue pipe bytes can interleave.
				finished = true;
				cleanup(true);
				deps.writeStderr(`${notice}\n`);
				resolve(HEADLESS_TAKEOVER_EXIT_CODE);
			}
		};

		const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (finished) return;
			finish(signal !== null ? signalExitCode(signal) : (code ?? 1), false);
		};

		const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (finished || hasPipes) return;
			finish(signal !== null ? signalExitCode(signal) : (code ?? 1), false);
		};

		const onError = (err: Error): void => {
			if (finished) return;
			deps.writeStderr(`pancode run: host failed: ${err.message}\n`);
			finish(1, false);
		};

		if (child.stdout != null) child.stdout.on("data", onStdout);
		if (child.stderr != null) child.stderr.on("data", onStderr);
		if (child.stdin != null) {
			child.stdin.on("error", ignorePipeError);
			if (deps.stdin !== undefined) {
				deps.stdin.pipe(child.stdin);
			} else {
				child.stdin.end();
			}
		}

		child.on("message", onMessage);
		child.on("close", onClose);
		child.on("exit", onExit);
		child.on("error", onError);
		unsubscribeSignals = deps.onSignal?.((signal) => {
			if (finished) return;
			try {
				child.kill?.(signal);
			} catch {
				// Host already exited.
			}
		});
	});
}
