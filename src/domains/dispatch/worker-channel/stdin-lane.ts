// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * The orchestrator's write side of the worker channel: every stdin frame goes
 * through one bounded queue, and every lane failure becomes one typed
 * `worker.channel_failed` fact.
 */

import type { EventPayload } from "../../../core/telemetry/events.js";
import { WORKER_STDOUT_FAILURES } from "../../../core/telemetry/run-vocabulary.js";
import { WORKER_STDIN_FRAME_MAX_BYTES, WORKER_STDIN_QUEUE_MAX_BYTES } from "../../../lib/worker-wire/protocol.js";
import { WorkerChannelFailure } from "../worker-protocol.js";
import type { WorkerChannelScope } from "./scope.js";

const FRAME_TYPE = /^[a-z][a-z0-9_]{0,63}$/;
const ERRNO = /^E[A-Z0-9]{1,31}$/;

export interface StdinLane {
	send(value: unknown): boolean;
	failChannel(
		operation: WorkerChannelFailure["operation"],
		detail: string,
		kind: EventPayload<"worker.channel_failed">["failure"],
		error?: unknown,
		frameType?: string,
	): false;
	reportStdoutFailure(json: string): void;
	/** True when every written frame has been flushed to the worker's pipe. */
	idle(): boolean;
	/** Called each time the queue drains to empty; one listener. */
	onIdle(listener: () => void): void;
}

export type StdinLaneScope = Pick<
	WorkerChannelScope,
	"child" | "opts" | "isAlive" | "leaderExit" | "closed" | "settled" | "abortStarted" | "channelFailure"
>;

export function createStdinLane(scope: StdinLaneScope): StdinLane {
	const { child, opts, isAlive } = scope;

	/**
	 * Bounded stdin queue. `stream.write` returning false means the kernel
	 * buffer is full, and Node keeps buffering in user space without limit, so
	 * the pending bytes are counted here and a write past the ceiling is a
	 * typed channel failure rather than unbounded growth.
	 */
	let queuedStdinBytes = 0;
	let idleListener: (() => void) | null = null;

	function reportChannel(fact: EventPayload<"worker.channel_failed">): void {
		try {
			opts?.onChannelFailure?.(fact);
		} catch {
			// A record of the failure never changes how the run ends (#425).
		}
	}

	/** The worker's own typed twin of its incomplete-output line; anything unreadable is an invalid frame. */
	function reportStdoutFailure(json: string): void {
		let value: { failure?: unknown; errno?: unknown; frameType?: unknown } = {};
		try {
			value = JSON.parse(json) as typeof value;
		} catch {
			// Reported below as an invalid frame.
		}
		const failure = WORKER_STDOUT_FAILURES.find((kind) => kind === value.failure) ?? "invalid-frame";
		reportChannel({
			lane: "stdout",
			frameType: typeof value.frameType === "string" && FRAME_TYPE.test(value.frameType) ? value.frameType : null,
			errno: typeof value.errno === "string" && ERRNO.test(value.errno) ? value.errno : null,
			afterExit: false,
			failure,
		});
	}

	function failChannel(
		operation: WorkerChannelFailure["operation"],
		detail: string,
		kind: EventPayload<"worker.channel_failed">["failure"],
		error?: unknown,
		frameType: string = operation,
	): false {
		const code = (error as { code?: unknown } | undefined)?.code;
		reportChannel({
			lane: "stdin",
			frameType: FRAME_TYPE.test(frameType) ? frameType : operation,
			errno: typeof code === "string" && ERRNO.test(code) ? code : null,
			afterExit: scope.leaderExit !== null || scope.closed,
			failure: kind,
		});
		if (!isAlive() || scope.settled || scope.abortStarted) return false;
		const failure = new WorkerChannelFailure(operation, detail);
		// A lost hook answer never hides the failure of a frame the run depends on.
		if (operation !== "hook_result" || scope.channelFailure === null) scope.channelFailure = failure;
		return false;
	}

	const send = (value: unknown): boolean => {
		const frameType = typeof value === "object" && value !== null ? (value as { type?: unknown }).type : undefined;
		const operation =
			frameType === "permission_decision"
				? "permission_decision"
				: frameType === "permission_hold"
					? "permission_hold"
					: frameType === "ledger_delta"
						? "ledger_delta"
						: frameType === "admit"
							? "admit"
							: frameType === "hook_result"
								? "hook_result"
								: "steer";
		// #425: receipt finalization can outlive process exit; late board updates are harmless no-ops.
		if (!isAlive() || scope.settled || scope.abortStarted || scope.leaderExit !== null) return false;
		const stdin = child.stdin;
		const written = typeof frameType === "string" ? frameType : operation;
		if (!stdin || stdin.destroyed || !stdin.writable)
			return failChannel(operation, "worker stdin is not writable", "write-failed", undefined, written);
		const line = `${JSON.stringify(value)}\n`;
		const bytes = Buffer.byteLength(line, "utf8");
		if (bytes > WORKER_STDIN_FRAME_MAX_BYTES) {
			return failChannel(
				operation,
				`frame of ${bytes} bytes exceeds the ${WORKER_STDIN_FRAME_MAX_BYTES} byte limit`,
				"oversize-frame",
				undefined,
				written,
			);
		}
		if (queuedStdinBytes + bytes > WORKER_STDIN_QUEUE_MAX_BYTES) {
			return failChannel(
				operation,
				`stdin queue is full (${queuedStdinBytes} of ${WORKER_STDIN_QUEUE_MAX_BYTES} bytes pending)`,
				"backlog-full",
				undefined,
				written,
			);
		}
		try {
			queuedStdinBytes += bytes;
			stdin.write(line, (error) => {
				queuedStdinBytes -= bytes;
				if (error) failChannel(operation, error.message, "write-failed", error, written);
				else if (queuedStdinBytes === 0) idleListener?.();
			});
			return true;
		} catch (error) {
			queuedStdinBytes -= bytes;
			return failChannel(
				operation,
				error instanceof Error ? error.message : String(error),
				"write-failed",
				error,
				written,
			);
		}
	};

	return {
		send,
		failChannel,
		reportStdoutFailure,
		idle: () => queuedStdinBytes === 0,
		onIdle(listener: () => void): void {
			idleListener = listener;
		},
	};
}
