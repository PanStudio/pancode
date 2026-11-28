// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type * as net from "node:net";
import type { MuxEvent, MuxEventKind, MuxLog, MuxSnapshot } from "../types.js";
import { connectSocket, readJsonLines } from "./transport.js";

export interface MuxSubscription {
	close(): void;
}

export interface MuxSubscribeOptions {
	/** Called after a dropped stream reconnects, with a freshly taken snapshot. */
	onResync?: (snapshot: MuxSnapshot) => void;
}

export interface MuxSubscriberDeps {
	socketPath: string;
	connectTimeoutMs: number;
	log: MuxLog;
	isDisposed: () => boolean;
	delayFor: (failures: number) => number;
	snapshot: () => Promise<MuxSnapshot>;
	readEvent: (line: Record<string, unknown>) => MuxEvent | null;
}

export function createMuxSubscriber(
	deps: MuxSubscriberDeps,
): (
	kinds: ReadonlyArray<MuxEventKind>,
	handler: (event: MuxEvent) => void,
	subscribeOptions?: MuxSubscribeOptions,
) => Promise<MuxSubscription> {
	const { socketPath, connectTimeoutMs, log, isDisposed, delayFor, snapshot, readEvent } = deps;

	return async (
		kinds: ReadonlyArray<MuxEventKind>,
		handler: (event: MuxEvent) => void,
		subscribeOptions: MuxSubscribeOptions = {},
	): Promise<MuxSubscription> => {
		let closed = false;
		let socket: net.Socket | null = null;
		let retryTimer: NodeJS.Timeout | null = null;
		let failures = 0;

		const scheduleReopen = (): void => {
			if (closed || isDisposed()) return;
			failures += 1;
			const delay = delayFor(failures);
			retryTimer = setTimeout(() => {
				retryTimer = null;
				void open(true);
			}, delay);
			retryTimer.unref?.();
		};

		const open = async (isReconnect: boolean): Promise<void> => {
			if (closed || isDisposed()) return;
			let stream: net.Socket;
			try {
				stream = await connectSocket(socketPath, connectTimeoutMs);
			} catch (error) {
				log("debug", `mux event stream connect failed: ${error instanceof Error ? error.message : String(error)}`);
				scheduleReopen();
				return;
			}
			if (closed || isDisposed()) {
				stream.destroy();
				return;
			}
			socket = stream;
			let acknowledged = false;
			readJsonLines(
				stream,
				(line) => {
					if (!acknowledged && typeof line.id === "string") {
						acknowledged = true;
						if (isReconnect) {
							// Events dropped while the socket was down are gone. Take a
							// fresh snapshot and let the caller rebuild from it.
							void snapshot().then(
								(fresh) => subscribeOptions.onResync?.(fresh),
								(error) =>
									log("debug", `mux snapshot re-bootstrap failed: ${error instanceof Error ? error.message : String(error)}`),
							);
						}
						return;
					}
					const event = readEvent(line);
					if (!event) return;
					// Only a delivered event proves the stream works; an ack alone (or an error
					// reply) followed by a close must keep the reconnect backoff growing.
					failures = 0;
					handler(event);
				},
				() => stream.destroy(),
			);
			const onGone = (): void => {
				if (socket !== stream) return;
				socket = null;
				stream.destroy();
				scheduleReopen();
			};
			stream.on("error", onGone);
			stream.on("close", onGone);
			stream.write(
				`${JSON.stringify({
					id: `pancode-sub-${kinds.join("+")}`,
					method: "events.subscribe",
					params: { subscriptions: kinds.map((kind) => ({ type: kind })) },
				})}\n`,
			);
		};

		await open(false);

		return {
			close(): void {
				closed = true;
				if (retryTimer) clearTimeout(retryTimer);
				retryTimer = null;
				socket?.destroy();
				socket = null;
			},
		};
	};
}
