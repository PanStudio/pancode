// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Watched headless job rescue lifetime separation.
 *
 * Separates the waiting CLI caller's lifetime from the real session host's
 * lifetime so an accepted rescue releases ONLY the waiting caller (exit 6,
 * one-line stderr notice naming the session ID, no inherited output pipes
 * keeping scripts open) while the same host process continues interactively
 * with the same session, limits, and active work.
 *
 * Ordinary completion, failure, timeout, and cancellation before rescue keep
 * their exact existing exit status and output and refuse any later rescue.
 */

import type { ChildProcess } from "node:child_process";
import type { HeadlessCallerExitEvent, SessionControlMachine } from "./session-control-machine.js";
import { formatHeadlessTakeoverNotice, HEADLESS_TAKEOVER_EXIT_CODE } from "./views/session-control.js";

export type HeadlessHostIpcMessage =
	| { readonly type: "stdout"; readonly chunk: string }
	| { readonly type: "stderr"; readonly chunk: string }
	| { readonly type: "settled"; readonly exitCode: number }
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

/** Minimal IPC child contract so callers can bind a detached Node child process without inheriting stdout/stderr pipes. */
export interface WatchedHeadlessChild {
	on(event: "message", listener: (msg: unknown) => void): unknown;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", listener: (err: Error) => void): unknown;
	off?(event: "message", listener: (msg: unknown) => void): unknown;
	off?(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	off?(event: "error", listener: (err: Error) => void): unknown;
	disconnect?(): void;
	unref?(): void;
	kill?(signal?: NodeJS.Signals | number): boolean;
}

export interface WatchedHeadlessCallerDeps {
	/** Spawn the independent host detached with `stdio: ["ignore", "ignore", "ignore", "ipc"]` (no inherited output pipes). */
	readonly spawnHost: () => WatchedHeadlessChild | ChildProcess;
	readonly writeStdout: (chunk: string) => void;
	readonly writeStderr: (chunk: string) => void;
	readonly onSignal?: (handler: (signal: NodeJS.Signals) => void) => () => void;
}

function isHeadlessIpcMessage(raw: unknown): raw is HeadlessHostIpcMessage {
	if (typeof raw !== "object" || raw === null) return false;
	const rec = raw as Record<string, unknown>;
	if (rec.type === "stdout" || rec.type === "stderr") return typeof rec.chunk === "string";
	if (rec.type === "settled") return typeof rec.exitCode === "number";
	if (rec.type === "rescued") {
		return typeof rec.sessionId === "string" && typeof rec.exitCode === "number" && typeof rec.notice === "string";
	}
	return false;
}

/**
 * Run a waiting headless caller attached only over a private IPC channel to a
 * detached independent host. On rescue, writes the single stderr notice,
 * disconnects IPC, unrefs the live host process, and resolves exit 6 once so
 * no inherited output pipes keep scripts open and no later host output reaches
 * this caller.
 */
export async function runWatchedHeadlessCaller(deps: WatchedHeadlessCallerDeps): Promise<number> {
	const child = deps.spawnHost();
	return await new Promise<number>((resolve) => {
		let finished = false;
		let unsubscribeSignals: (() => void) | undefined;

		const cleanup = (): void => {
			unsubscribeSignals?.();
			child.off?.("message", onMessage);
			child.off?.("exit", onExit);
			child.off?.("error", onError);
		};

		const finish = (exitCode: number, detachHost: boolean): void => {
			if (finished) return;
			finished = true;
			cleanup();
			if (detachHost) {
				try {
					child.disconnect?.();
				} catch {
					// IPC channel already closed by the host.
				}
				child.unref?.();
			}
			resolve(exitCode);
		};

		const onMessage = (raw: unknown): void => {
			if (finished || !isHeadlessIpcMessage(raw)) return;
			switch (raw.type) {
				case "stdout":
					deps.writeStdout(raw.chunk);
					return;
				case "stderr":
					deps.writeStderr(raw.chunk);
					return;
				case "settled":
					finish(raw.exitCode, false);
					return;
				case "rescued": {
					const notice = raw.notice.length > 0 ? raw.notice : formatHeadlessTakeoverNotice(raw.sessionId);
					deps.writeStderr(`${notice}\n`);
					finish(HEADLESS_TAKEOVER_EXIT_CODE, true);
					return;
				}
			}
		};

		const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
			if (finished) return;
			if (signal !== null) {
				const signalCode = signal === "SIGHUP" ? 129 : signal === "SIGINT" ? 130 : 143;
				finish(signalCode, false);
				return;
			}
			finish(code ?? 1, false);
		};

		const onError = (err: Error): void => {
			if (finished) return;
			deps.writeStderr(`pancode run: host failed: ${err.message}\n`);
			finish(1, false);
		};

		child.on("message", onMessage);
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
