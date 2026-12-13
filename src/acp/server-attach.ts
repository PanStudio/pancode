// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only ACP attach observer (`_pancode/attach/join`, `_pancode/attach/leave`,
 * `_pancode/attach/update`).
 *
 * Connects as a strictly read-only `observer` to an already-admitted local live
 * session's Unix attach socket after validating initialization, canonical
 * workspace membership, and the shared live session listing (not saved history
 * alone, so fresh live sessions with no saved turns are observable too).
 *
 * Binds no ACP-owned session, never touches `session/load` or `session/resume`,
 * relaxes no foreign-owner checks, and exposes no remote action channel.
 */

import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { applyAttachEvent, attachReplayBlocks, createAttachClientView } from "../domains/attach/client.js";
import {
	ATTACH_PROTOCOL_VERSION,
	type AttachServerEvent,
	attachApprovalView,
	attachQuestionView,
	parseAttachEvent,
} from "../domains/attach/protocol.js";
import {
	type AttachOwnerIdentity,
	attachClientLineReader,
	attachOwnerState,
	attachSocketReady,
	connectAttachSocket,
} from "../domains/attach/socket.js";
import { listLiveSessions, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import { AcpRequestError } from "./errors.js";
import { requireBoundedClientString } from "./server-bounds.js";
import { assertParamKeys, sessionIdOf } from "./server-guards.js";
import type { AcpServerScope } from "./server-scope.js";
import {
	ACP_ATTACH_JOIN_METHOD,
	ACP_ATTACH_LEAVE_METHOD,
	ACP_ATTACH_UPDATE_NOTIFICATION,
	type AcpAttachEvent,
	type AcpAttachJoinResult,
	type AcpAttachLeaveResult,
	type AcpAttachUpdateNotification,
} from "./types.js";

const JOIN_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_WATCHES = 4;

interface WatchEntry {
	readonly watchId: string;
	readonly sessionId: string;
	closed: boolean;
	tearDown(sendBye: boolean): void;
}

function attachError(code: string, message: string, rpcCode = -32002): AcpRequestError {
	return new AcpRequestError(rpcCode, message, { code });
}

function mapLiveAttachEvent(event: AttachServerEvent, nextKey: () => string): AcpAttachEvent | null {
	switch (event.type) {
		case "block":
			return { type: "block", key: event.key ?? nextKey(), block: event.block };
		case "replay":
			return {
				type: "replay",
				blocks: attachReplayBlocks(event.blocks, event.omitted, event.keys),
				omitted: event.omitted,
			};
		case "approval.open":
			return { type: "approval.open", request: attachApprovalView(event.request) };
		case "question.open":
			return { type: "question.open", request: attachQuestionView(event.request) };
		case "status":
		case "approval.closed":
		case "question.closed": {
			const { v: _v, ...body } = event;
			return body;
		}
		case "event":
			return { type: "event", kind: event.kind, payload: { ...event.payload } };
		default:
			return null;
	}
}

export function registerAcpServerAttach(scope: AcpServerScope): { dispose(): void } {
	const { options } = scope;
	const watches = new Map<string, WatchEntry>();
	let nextWatchSeq = 0;
	let disposed = false;

	const emitUpdate = (notification: AcpAttachUpdateNotification): void => {
		if (!disposed) options.transport.notify(ACP_ATTACH_UPDATE_NOTIFICATION, notification);
	};

	const findLiveLocalOwner = (sessionId: string) => {
		const live = listLiveSessions().sessions.find((entry) => entry.record.id === sessionId);
		if (live === undefined) throw attachError("session_not_live", `session ${sessionId} is not live on this host`);
		let liveCwd: string | null = null;
		try {
			liveCwd = realpathSync(resolvePath(live.record.cwd));
		} catch {
			// Unreadable path fails the canonical workspace check below.
		}
		if (liveCwd !== scope.canonicalCwd) {
			throw attachError(
				"session_cwd_mismatch",
				`session cwd does not match bound workspace root ${scope.canonicalCwd}`,
				-32602,
			);
		}
		const ownerState = ownerOnThisHost(live);
		if (ownerState === "foreign") {
			throw attachError("session_foreign_owner", `session ${sessionId} runs on another host (${live.record.host})`);
		}
		if (ownerState !== "alive" || live.terminateRequested) {
			throw attachError("session_not_live", `session ${sessionId} is no longer live on this host`);
		}
		if (!attachSocketReady(sessionId)) {
			throw attachError("attach_unavailable", `session ${sessionId} is not open for attach on this host`);
		}
		return live;
	};

	options.transport.onRequest(ACP_ATTACH_JOIN_METHOD, async (params): Promise<AcpAttachJoinResult> => {
		scope.guards.requireInitialized();
		if (disposed) throw attachError("attach_unavailable", "ACP transport is closing");
		const request = assertParamKeys(params, new Set(["sessionId", "cwd"]));
		const sessionId = sessionIdOf(request);
		if (request.cwd !== undefined) scope.guards.canonicalSessionCwd(request.cwd);
		if (scope.sessions.has(sessionId)) {
			throw attachError("session_already_bound", `session ${sessionId} is already owned by this ACP process`, -32602);
		}
		const live = findLiveLocalOwner(sessionId);

		// Replace any prior active or in-flight watch for the same session before opening the new one.
		for (const existing of [...watches.values()]) {
			if (existing.sessionId === sessionId) existing.tearDown(true);
		}
		if (watches.size >= MAX_ACTIVE_WATCHES) {
			throw attachError("attach_limit", `at most ${MAX_ACTIVE_WATCHES} live attach observers are allowed per connection`);
		}

		const watchId = `watch-${++nextWatchSeq}`;
		const ownerIdentity: AttachOwnerIdentity = {
			host: live.record.host,
			pid: live.record.pid,
			birth: live.record.birth,
		};
		const owner = {
			pid: live.record.pid,
			host: live.record.host,
			surface: live.record.surface,
			startedAt: live.record.startedAt,
		};

		return await new Promise<AcpAttachJoinResult>((resolve, reject) => {
			const socket = connectAttachSocket(sessionId);
			const view = createAttachClientView();
			const queuedLive: Array<() => void> = [];
			let settled = false;
			let readyToEmit = false;
			let socketEnded = false;

			const cleanup = (sendBye: boolean): void => {
				if (watch.closed) return;
				watch.closed = true;
				socketEnded = true;
				clearTimeout(joinTimer);
				queuedLive.length = 0;
				watches.delete(watchId);
				if (sendBye && !socket.destroyed) {
					try {
						socket.write(`${JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "bye" })}\n`);
					} catch {
						// The peer socket already closed.
					}
				}
				socket.destroy();
			};

			const failJoin = (code: string, message: string, sendBye = false): void => {
				if (settled) return;
				settled = true;
				cleanup(sendBye);
				reject(attachError(code, message));
			};

			const watch: WatchEntry = {
				watchId,
				sessionId,
				closed: false,
				tearDown: (sendBye) => {
					if (!settled)
						failJoin("attach_unavailable", disposed ? "ACP transport closed" : "attach watch cancelled", sendBye);
					else cleanup(sendBye);
				},
			};
			watches.set(watchId, watch);

			const emitOrQueue = (fn: () => void): void => {
				if (watch.closed || disposed) return;
				if (readyToEmit) fn();
				else queuedLive.push(fn);
			};

			const onDrop = (code: string, reason: string): void => {
				if (!settled) {
					failJoin(code, reason);
					return;
				}
				if (watch.closed || socketEnded) return;
				socketEnded = true;
				socket.destroy();
				const ownerStopped = attachOwnerState(sessionId, ownerIdentity) === "stopped";
				emitOrQueue(() => {
					if (watch.closed) return;
					cleanup(false);
					emitUpdate({
						watchId,
						sessionId,
						event: { type: "detached", reason: reason.slice(0, 512), ownerStopped },
					});
				});
			};

			const joinTimer = setTimeout(() => {
				failJoin("attach_timeout", `timed out waiting for attach snapshot from session ${sessionId}`);
			}, JOIN_TIMEOUT_MS);
			joinTimer.unref?.();

			const handleLine = (line: string): void => {
				if (watch.closed || disposed) {
					watch.tearDown(true);
					return;
				}
				const event = parseAttachEvent(line);
				if (event === null) return;
				if (event.type === "bye" || event.type === "error") {
					onDrop("attach_refused", event.type === "bye" ? event.reason : event.message);
					return;
				}
				if (settled) {
					const mapped = mapLiveAttachEvent(event, () => `live:${view.nextSyntheticKey++}`);
					if (mapped !== null) emitOrQueue(() => emitUpdate({ watchId, sessionId, event: mapped }));
					return;
				}
				if (event.type === "hello" && (event.sessionId !== sessionId || event.role !== "observer")) {
					failJoin(
						"attach_mismatch",
						`attach host answered for session ${event.sessionId ?? "(none)"} with role ${event.role}`,
					);
					return;
				}
				if (event.type === "presence") {
					if (view.clientId === null) {
						failJoin("attach_mismatch", "attach host did not send hello before presence");
						return;
					}
					applyAttachEvent(view, event);
					settled = true;
					clearTimeout(joinTimer);
					resolve({
						watchId,
						sessionId,
						clientId: view.clientId,
						role: "observer",
						owner,
						snapshot: {
							blocks: view.blocks,
							omitted: view.omitted,
							status: view.status ?? { phase: "idle" },
							pendingApprovals: [...view.approvals.values()].map(attachApprovalView),
							pendingQuestions: [...view.questions.values()].map(attachQuestionView),
						},
					});
					// Flush live frames arriving in the same read after the transport writes the join response.
					setImmediate(() => {
						if (watch.closed || disposed) return;
						readyToEmit = true;
						for (const run of queuedLive.splice(0)) run();
					});
					return;
				}
				applyAttachEvent(view, event);
			};

			socket.on("connect", () => {
				if (watch.closed || disposed || settled) {
					socket.destroy();
					return;
				}
				socket.write(
					`${JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "hello", role: "observer", label: "acp-observer" })}\n`,
				);
			});
			socket.on(
				"data",
				attachClientLineReader(handleLine, () => onDrop("attach_overflow", "attach host frame exceeded size bound")),
			);
			socket.on("error", (error: NodeJS.ErrnoException) => onDrop("attach_unavailable", error.message));
			socket.on("close", () => onDrop("attach_unavailable", `attach socket closed for session ${sessionId}`));
		});
	});

	options.transport.onRequest(ACP_ATTACH_LEAVE_METHOD, (params): AcpAttachLeaveResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["watchId", "sessionId"]));
		const watchId =
			request.watchId !== undefined ? requireBoundedClientString(request.watchId, "watchId", 128) : undefined;
		const sessionId = request.sessionId !== undefined ? sessionIdOf(request) : undefined;
		if (watchId === undefined && sessionId === undefined) {
			throw attachError("invalid_params", "watchId or sessionId is required", -32602);
		}
		let left = false;
		for (const watch of [...watches.values()]) {
			if (
				(watchId === undefined || watch.watchId === watchId) &&
				(sessionId === undefined || watch.sessionId === sessionId)
			) {
				watch.tearDown(true);
				left = true;
			}
		}
		return { left };
	});

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			for (const watch of [...watches.values()]) watch.tearDown(true);
			watches.clear();
		},
	};
}
