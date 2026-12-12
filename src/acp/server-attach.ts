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
import type { Socket } from "node:net";
import { resolve as resolvePath } from "node:path";
import {
	ATTACH_PROTOCOL_VERSION,
	type AttachApprovalView,
	type AttachQuestionView,
	type AttachServerEvent,
	type AttachStatus,
	parseAttachEvent,
} from "../domains/attach/protocol.js";
import { attachClientLineReader, attachSocketReady, connectAttachSocket } from "../domains/attach/socket.js";
import { listLiveSessions, ownerOnThisHost } from "../lib/heartbeat/heartbeat.js";
import { AcpRequestError } from "./errors.js";
import { requireBoundedClientString } from "./server-bounds.js";
import { assertParamKeys, sessionIdOf } from "./server-guards.js";
import type { AcpServerScope } from "./server-scope.js";
import {
	ACP_ATTACH_JOIN_METHOD,
	ACP_ATTACH_LEAVE_METHOD,
	ACP_ATTACH_UPDATE_NOTIFICATION,
	type AcpAttachApproval,
	type AcpAttachEvent,
	type AcpAttachJoinResult,
	type AcpAttachKeyedBlock,
	type AcpAttachLeaveResult,
	type AcpAttachQuestion,
	type AcpAttachUpdateNotification,
} from "./types.js";

const JOIN_TIMEOUT_MS = 5_000;
const MAX_ACTIVE_WATCHES = 4;

interface ActiveWatch {
	readonly watchId: string;
	readonly sessionId: string;
	readonly socket: Socket;
	closed: boolean;
	tearDown(sendBye: boolean): void;
}

function ownerStoppedFor(sessionId: string): boolean {
	const live = listLiveSessions().sessions.find((view) => view.record.id === sessionId);
	if (live === undefined) return !attachSocketReady(sessionId);
	return ownerOnThisHost(live) !== "alive" || live.terminateRequested;
}

function toAcpApproval(view: AttachApprovalView): AcpAttachApproval {
	return {
		requestId: view.requestId,
		tool: view.tool,
		actionClass: view.actionClass,
		origin: view.origin,
		reason: view.reason,
		...(view.target !== undefined ? { target: view.target } : {}),
		...(view.consequence !== undefined ? { consequence: [...view.consequence] } : {}),
		...(view.mutation !== undefined ? { mutation: { ...view.mutation } } : {}),
	};
}

function toAcpQuestion(view: AttachQuestionView): AcpAttachQuestion {
	return {
		requestId: view.requestId,
		questions: view.questions.map((item) => ({
			question: item.question,
			allowFreeText: item.allowFreeText,
			...(item.header !== undefined ? { header: item.header } : {}),
			...(item.multiSelect !== undefined ? { multiSelect: item.multiSelect } : {}),
			...(item.options !== undefined
				? {
						options: item.options.map((opt) => ({
							label: opt.label,
							...(opt.description !== undefined ? { description: opt.description } : {}),
						})),
					}
				: {}),
		})),
	};
}

function keyedBlocksFromReplay(
	blocks: ReadonlyArray<AcpAttachKeyedBlock["block"]>,
	omitted: number,
	keys?: ReadonlyArray<string>,
): AcpAttachKeyedBlock[] {
	const out: AcpAttachKeyedBlock[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < blocks.length; i += 1) {
		const block = blocks[i];
		if (block === undefined) continue;
		const key = keys?.[i] ?? `replay:${omitted + i}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ key, block });
	}
	return out;
}

function mapLiveAttachEvent(event: AttachServerEvent, nextKey: () => string): AcpAttachEvent | null {
	switch (event.type) {
		case "block":
			return { type: "block", key: event.key ?? nextKey(), block: event.block };
		case "replay":
			return {
				type: "replay",
				blocks: keyedBlocksFromReplay(event.blocks, event.omitted, event.keys),
				omitted: event.omitted,
			};
		case "status":
			return { type: "status", status: event.status };
		case "approval.open":
			return { type: "approval.open", request: toAcpApproval(event.request) };
		case "approval.closed":
			return {
				type: "approval.closed",
				requestId: event.requestId,
				status: event.status,
				...(event.decidedBy !== undefined ? { decidedBy: event.decidedBy } : {}),
			};
		case "question.open":
			return { type: "question.open", request: toAcpQuestion(event.request) };
		case "question.closed":
			return {
				type: "question.closed",
				requestId: event.requestId,
				status: event.status,
				...(event.answeredBy !== undefined ? { answeredBy: event.answeredBy } : {}),
			};
		case "event":
			return { type: "event", kind: event.kind, payload: { ...event.payload } };
		default:
			return null;
	}
}

export function registerAcpServerAttach(scope: AcpServerScope): { dispose(): void } {
	const { options } = scope;
	const watches = new Map<string, ActiveWatch>();
	let nextWatchSeq = 0;
	let disposed = false;

	const emitUpdate = (notification: AcpAttachUpdateNotification): void => {
		if (disposed) return;
		options.transport.notify(ACP_ATTACH_UPDATE_NOTIFICATION, notification);
	};

	const closeWatch = (watch: ActiveWatch, sendBye: boolean): void => {
		if (watch.closed) return;
		watch.closed = true;
		watches.delete(watch.watchId);
		if (sendBye && !watch.socket.destroyed) {
			try {
				watch.socket.write(`${JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "bye" })}\n`);
			} catch {
				// The peer socket already closed.
			}
		}
		watch.socket.destroy();
	};

	const findLiveLocalOwner = (sessionId: string) => {
		const live = listLiveSessions().sessions.find((entry) => entry.record.id === sessionId);
		if (live === undefined) {
			throw new AcpRequestError(-32002, `session ${sessionId} is not live on this host`, {
				code: "session_not_live",
			});
		}
		let liveCwd: string | null = null;
		try {
			liveCwd = realpathSync(resolvePath(live.record.cwd));
		} catch {
			// Unreadable path fails the canonical workspace check below.
		}
		if (liveCwd !== scope.canonicalCwd) {
			throw new AcpRequestError(-32602, `session cwd does not match bound workspace root ${scope.canonicalCwd}`, {
				code: "session_cwd_mismatch",
			});
		}
		const ownerState = ownerOnThisHost(live);
		if (ownerState === "foreign") {
			throw new AcpRequestError(-32002, `session ${sessionId} runs on another host (${live.record.host})`, {
				code: "session_foreign_owner",
			});
		}
		if (ownerState !== "alive" || live.terminateRequested) {
			throw new AcpRequestError(-32002, `session ${sessionId} is no longer live on this host`, {
				code: "session_not_live",
			});
		}
		if (!attachSocketReady(sessionId)) {
			throw new AcpRequestError(-32002, `session ${sessionId} is not open for attach on this host`, {
				code: "attach_unavailable",
			});
		}
		return live;
	};

	options.transport.onRequest(ACP_ATTACH_JOIN_METHOD, async (params): Promise<AcpAttachJoinResult> => {
		scope.guards.requireInitialized();
		if (disposed) {
			throw new AcpRequestError(-32002, "ACP transport is closing", { code: "attach_unavailable" });
		}
		const request = assertParamKeys(params, new Set(["sessionId", "cwd"]));
		const sessionId = sessionIdOf(request);
		if (request.cwd !== undefined) scope.guards.canonicalSessionCwd(request.cwd);
		if (scope.sessions.has(sessionId)) {
			throw new AcpRequestError(-32602, `session ${sessionId} is already owned by this ACP process`, {
				code: "session_already_bound",
			});
		}
		const live = findLiveLocalOwner(sessionId);

		// Replace any prior observer watch for the same session on this ACP connection before opening the new one.
		for (const existing of [...watches.values()]) {
			if (existing.sessionId === sessionId) existing.tearDown(true);
		}
		if (watches.size >= MAX_ACTIVE_WATCHES) {
			throw new AcpRequestError(-32002, `at most ${MAX_ACTIVE_WATCHES} live attach observers are allowed per connection`, {
				code: "attach_limit",
			});
		}

		const watchId = `watch-${++nextWatchSeq}`;
		const owner = {
			pid: live.record.pid,
			host: live.record.host,
			surface: live.record.surface,
			startedAt: live.record.startedAt,
		};

		return await new Promise<AcpAttachJoinResult>((resolve, reject) => {
			const socket = connectAttachSocket(sessionId);
			let settled = false;
			let syntheticKey = 0;
			let clientId: string | null = null;
			let replayBlocks: AcpAttachKeyedBlock[] = [];
			let replayOmitted = 0;
			let status: AttachStatus = { phase: "idle" };
			const pendingApprovals = new Map<string, AcpAttachApproval>();
			const pendingQuestions = new Map<string, AcpAttachQuestion>();
			let watch: ActiveWatch | null = null;

			const failJoin = (code: string, message: string): void => {
				if (settled) return;
				settled = true;
				clearTimeout(joinTimer);
				socket.destroy();
				reject(new AcpRequestError(-32002, message, { code }));
			};

			const detachLive = (reason: string, ownerStopped: boolean): void => {
				if (watch === null || watch.closed) return;
				const current = watch;
				current.closed = true;
				watches.delete(current.watchId);
				current.socket.destroy();
				emitUpdate({
					watchId: current.watchId,
					sessionId,
					event: { type: "detached", reason: reason.slice(0, 512), ownerStopped },
				});
			};

			const joinTimer = setTimeout(() => {
				failJoin("attach_timeout", `timed out waiting for attach snapshot from session ${sessionId}`);
			}, JOIN_TIMEOUT_MS);
			joinTimer.unref?.();

			const forwardLive = (event: AttachServerEvent): void => {
				if (watch === null || watch.closed) return;
				if (event.type === "bye") {
					detachLive(event.reason, ownerStoppedFor(sessionId));
					return;
				}
				if (event.type === "error") {
					detachLive(event.message, ownerStoppedFor(sessionId));
					return;
				}
				const mapped = mapLiveAttachEvent(event, () => `live:${++syntheticKey}`);
				if (mapped !== null) emitUpdate({ watchId: watch.watchId, sessionId, event: mapped });
			};

			const handleLine = (line: string): void => {
				if (disposed) {
					if (!settled) failJoin("attach_unavailable", "ACP transport closed");
					else if (watch !== null) closeWatch(watch, true);
					return;
				}
				const event = parseAttachEvent(line);
				if (event === null) return;
				if (settled) {
					forwardLive(event);
					return;
				}
				switch (event.type) {
					case "hello":
						if (event.sessionId !== sessionId || event.role !== "observer") {
							failJoin(
								"attach_mismatch",
								`attach host answered for session ${event.sessionId ?? "(none)"} with role ${event.role}`,
							);
							return;
						}
						clientId = event.clientId;
						break;
					case "replay":
						replayBlocks = keyedBlocksFromReplay(event.blocks, event.omitted, event.keys);
						replayOmitted = event.omitted;
						break;
					case "status":
						status = event.status;
						break;
					case "approval.open":
						pendingApprovals.set(event.request.requestId, toAcpApproval(event.request));
						break;
					case "approval.closed":
						pendingApprovals.delete(event.requestId);
						break;
					case "question.open":
						pendingQuestions.set(event.request.requestId, toAcpQuestion(event.request));
						break;
					case "question.closed":
						pendingQuestions.delete(event.requestId);
						break;
					case "presence":
						if (clientId === null) {
							failJoin("attach_mismatch", "attach host did not send hello before presence");
							return;
						}
						settled = true;
						clearTimeout(joinTimer);
						watch = {
							watchId,
							sessionId,
							socket,
							closed: false,
							tearDown: (sendBye) => closeWatch(watch as ActiveWatch, sendBye),
						};
						watches.set(watchId, watch);
						resolve({
							watchId,
							sessionId,
							clientId,
							role: "observer",
							owner,
							snapshot: {
								blocks: replayBlocks,
								omitted: replayOmitted,
								status,
								pendingApprovals: [...pendingApprovals.values()],
								pendingQuestions: [...pendingQuestions.values()],
							},
						});
						break;
					case "error":
						failJoin("attach_refused", event.message);
						break;
					case "bye":
						failJoin("attach_refused", event.reason);
						break;
				}
			};

			socket.on("connect", () => {
				if (disposed || settled) {
					socket.destroy();
					return;
				}
				socket.write(
					`${JSON.stringify({
						v: ATTACH_PROTOCOL_VERSION,
						type: "hello",
						role: "observer",
						label: "acp-observer",
					})}\n`,
				);
			});

			socket.on(
				"data",
				attachClientLineReader(handleLine, () => {
					if (!settled) failJoin("attach_overflow", "attach host frame exceeded size bound");
					else detachLive("attach host frame exceeded size bound", ownerStoppedFor(sessionId));
				}),
			);

			socket.on("error", (error: NodeJS.ErrnoException) => {
				if (!settled) failJoin("attach_unavailable", error.message);
				else detachLive(error.message, ownerStoppedFor(sessionId));
			});

			socket.on("close", () => {
				if (!settled) failJoin("attach_unavailable", `attach socket closed for session ${sessionId}`);
				else detachLive("attach connection closed", ownerStoppedFor(sessionId));
			});
		});
	});

	options.transport.onRequest(ACP_ATTACH_LEAVE_METHOD, (params): AcpAttachLeaveResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["watchId", "sessionId"]));
		const watchId =
			request.watchId !== undefined ? requireBoundedClientString(request.watchId, "watchId", 128) : undefined;
		const sessionId = request.sessionId !== undefined ? sessionIdOf(request) : undefined;
		if (watchId === undefined && sessionId === undefined) {
			throw new AcpRequestError(-32602, "watchId or sessionId is required", { code: "invalid_params" });
		}
		let left = false;
		if (watchId !== undefined) {
			const watch = watches.get(watchId);
			if (watch !== undefined && (sessionId === undefined || watch.sessionId === sessionId)) {
				watch.tearDown(true);
				left = true;
			}
		} else if (sessionId !== undefined) {
			for (const watch of [...watches.values()]) {
				if (watch.sessionId === sessionId) {
					watch.tearDown(true);
					left = true;
				}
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
