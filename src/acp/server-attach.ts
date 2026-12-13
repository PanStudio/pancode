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

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { isRecord } from "../core/type-guards.js";
import type { SessionControlView } from "../core/views/session-control.js";
import { applyAttachEvent, attachReplayBlocks, createAttachClientView } from "../domains/attach/client.js";
import {
	ATTACH_PROTOCOL_VERSION,
	type AttachRole,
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
	ACP_ATTACH_ACTION_METHOD,
	ACP_ATTACH_JOIN_METHOD,
	ACP_ATTACH_LEAVE_METHOD,
	ACP_ATTACH_UPDATE_NOTIFICATION,
	type AcpAttachActionResult,
	type AcpAttachEvent,
	type AcpAttachJoinResult,
	type AcpAttachLeaveResult,
	type AcpAttachUpdateNotification,
	type AcpControlActionResult,
	toWireControlView,
} from "./types.js";

const JOIN_TIMEOUT_MS = 5_000;
const COMMAND_TIMEOUT_MS = 10_000;
const MAX_ACTIVE_WATCHES = 4;

type WatchedCommandOutcome =
	| { readonly ok: true; readonly detail: string; readonly requestId?: string; readonly control?: SessionControlView }
	| { readonly ok: false; readonly code: string; readonly reason: string; readonly control?: SessionControlView };

interface PendingWatchCommand {
	readonly cmdId: string;
	readonly resolve: (outcome: WatchedCommandOutcome) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface WatchEntry {
	readonly watchId: string;
	readonly sessionId: string;
	closed: boolean;
	tearDown(sendBye: boolean): void;
	sendCommand(payload: Record<string, unknown>): Promise<WatchedCommandOutcome>;
	latestControl(): SessionControlView | null;
}

export interface AcpAttachObserverHandle {
	dispose(): void;
	watchedControlAction(
		watchId: string,
		sessionId: string,
		payload: Record<string, unknown>,
	): Promise<AcpControlActionResult>;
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
		case "control":
			return { type: "control", control: toWireControlView(event.control) };
		case "event":
			return { type: "event", kind: event.kind, payload: { ...event.payload } };
		default:
			return null;
	}
}

function parseAttachRole(value: unknown): AttachRole {
	if (value === undefined) return "observer";
	if (value === "observer" || value === "approver" || value === "pair") return value;
	throw attachError("invalid_params", "role must be observer, approver, or pair", -32602);
}

function buildAttachActionPayload(action: unknown, grantId: string): Record<string, unknown> {
	if (!isRecord(action) || typeof action.type !== "string") {
		throw attachError("invalid_params", "action must be an object with a type", -32602);
	}
	switch (action.type) {
		case "say": {
			const text = requireBoundedClientString(action.text, "action.text", 16 * 1024);
			return { type: "say", text, grantId };
		}
		case "interrupt":
			return { type: "interrupt", grantId };
		case "approve":
		case "deny": {
			const requestId = requireBoundedClientString(action.requestId, "action.requestId", 128);
			return { type: action.type, requestId, grantId };
		}
		case "reply": {
			const requestId = requireBoundedClientString(action.requestId, "action.requestId", 128);
			if (!Array.isArray(action.answers) || action.answers.length === 0 || action.answers.length > 16) {
				throw attachError("invalid_params", "reply requires 1 to 16 answers", -32602);
			}
			const answers = action.answers.map((entry) => {
				if (!isRecord(entry)) throw attachError("invalid_params", "each reply answer must be an object", -32602);
				const out: { options?: string[]; text?: string } = {};
				if (entry.options !== undefined) {
					if (!Array.isArray(entry.options) || entry.options.some((item) => typeof item !== "string")) {
						throw attachError("invalid_params", "answer options must be strings", -32602);
					}
					out.options = entry.options;
				}
				if (entry.text !== undefined) {
					if (typeof entry.text !== "string") {
						throw attachError("invalid_params", "answer text must be a string", -32602);
					}
					out.text = entry.text;
				}
				return out;
			});
			return { type: "reply", requestId, answers, grantId };
		}
		default:
			throw attachError("invalid_params", `unsupported attach action ${action.type}`, -32602);
	}
}

export function registerAcpServerAttach(scope: AcpServerScope): AcpAttachObserverHandle {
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
		const request = assertParamKeys(params, new Set(["sessionId", "cwd", "role", "label"]));
		const sessionId = sessionIdOf(request);
		const requestedRole = parseAttachRole(request.role);
		const label =
			request.label !== undefined ? requireBoundedClientString(request.label, "label", 64) : "acp-observer";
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
			const pendingCommands = new Map<string, PendingWatchCommand>();
			const queuedLive: Array<() => void> = [];
			let settled = false;
			let readyToEmit = false;
			let socketEnded = false;
			let acceptedRole: AttachRole = "observer";
			let acceptedLinkId: string | undefined;

			const failPendingCommands = (code: string, reason: string): void => {
				for (const pending of pendingCommands.values()) {
					clearTimeout(pending.timer);
					pending.resolve({ ok: false, code, reason, ...(view.control ? { control: view.control } : {}) });
				}
				pendingCommands.clear();
			};

			const cleanup = (sendBye: boolean): void => {
				if (watch.closed) return;
				watch.closed = true;
				socketEnded = true;
				clearTimeout(joinTimer);
				failPendingCommands("stale-link", "attach watch closed before command completed");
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
				latestControl: () => view.control,
				sendCommand: (payload) => {
					if (watch.closed || disposed || socket.destroyed || !settled) {
						return Promise.resolve({
							ok: false,
							code: "stale-link",
							reason: "attach watch is no longer connected",
							...(view.control ? { control: view.control } : {}),
						});
					}
					const cmdId = `cmd-${randomUUID()}`;
					return new Promise<WatchedCommandOutcome>((resolveCmd) => {
						const timer = setTimeout(() => {
							if (!pendingCommands.delete(cmdId)) return;
							resolveCmd({
								ok: false,
								code: "attach_timeout",
								reason: "timed out waiting for attach host command acknowledgement",
								...(view.control ? { control: view.control } : {}),
							});
						}, COMMAND_TIMEOUT_MS);
						timer.unref?.();
						pendingCommands.set(cmdId, { cmdId, resolve: resolveCmd, timer });
						try {
							socket.write(`${JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, ...payload, cmdId })}\n`);
						} catch (err) {
							clearTimeout(timer);
							pendingCommands.delete(cmdId);
							resolveCmd({
								ok: false,
								code: "stale-link",
								reason: err instanceof Error ? err.message : String(err),
								...(view.control ? { control: view.control } : {}),
							});
						}
					});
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
				if (event.type === "bye") {
					onDrop("attach_refused", event.reason);
					return;
				}
				if (event.type === "error") {
					if (!settled) {
						onDrop("attach_refused", event.message);
						return;
					}
					if (event.cmdId !== undefined) {
						const pending = pendingCommands.get(event.cmdId);
						if (pending !== undefined) {
							clearTimeout(pending.timer);
							pendingCommands.delete(event.cmdId);
							pending.resolve({
								ok: false,
								code: event.denialCode ?? event.code,
								reason: event.message,
								...(view.control ? { control: view.control } : {}),
							});
						}
					}
					return;
				}
				if (event.type === "ok") {
					if (event.cmdId !== undefined) {
						const pending = pendingCommands.get(event.cmdId);
						if (pending !== undefined) {
							clearTimeout(pending.timer);
							pendingCommands.delete(event.cmdId);
							pending.resolve({
								ok: true,
								detail: event.detail,
								...(event.requestId !== undefined ? { requestId: event.requestId } : {}),
								...(view.control ? { control: view.control } : {}),
							});
						}
					}
					return;
				}
				if (settled) {
					if (event.type === "control") applyAttachEvent(view, event);
					const mapped = mapLiveAttachEvent(event, () => `live:${view.nextSyntheticKey++}`);
					if (mapped !== null) emitOrQueue(() => emitUpdate({ watchId, sessionId, event: mapped }));
					return;
				}
				if (event.type === "hello") {
					if (
						event.sessionId !== sessionId ||
						(event.role !== "observer" && event.role !== "approver" && event.role !== "pair")
					) {
						failJoin(
							"attach_mismatch",
							`attach host answered for session ${event.sessionId ?? "(none)"} with role ${event.role}`,
						);
						return;
					}
					acceptedRole = event.role;
					acceptedLinkId = event.linkId;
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
						...(acceptedLinkId !== undefined ? { linkId: acceptedLinkId } : {}),
						role: acceptedRole,
						owner,
						snapshot: {
							blocks: view.blocks,
							omitted: view.omitted,
							status: view.status ?? { phase: "idle" },
							pendingApprovals: [...view.approvals.values()].map(attachApprovalView),
							pendingQuestions: [...view.questions.values()].map(attachQuestionView),
							...(view.control !== null ? { control: toWireControlView(view.control) } : {}),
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
					`${JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, type: "hello", role: requestedRole, label })}\n`,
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

	options.transport.onRequest(ACP_ATTACH_ACTION_METHOD, async (params): Promise<AcpAttachActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId", "grantId", "action"]));
		const sessionId = sessionIdOf(request);
		const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
		const grantId = requireBoundedClientString(request.grantId, "grantId", 128);
		const payload = buildAttachActionPayload(request.action, grantId);
		const watch = watches.get(watchId);
		if (!watch || watch.closed || watch.sessionId !== sessionId) {
			return { ok: false, code: "stale-link", reason: "attach watch is not active for this session" };
		}
		const outcome = await watch.sendCommand(payload);
		const control = outcome.control !== undefined ? { control: toWireControlView(outcome.control) } : {};
		return outcome.ok
			? {
					ok: true,
					detail: outcome.detail,
					...(outcome.requestId !== undefined ? { requestId: outcome.requestId } : {}),
					...control,
				}
			: { ok: false, code: outcome.code, reason: outcome.reason, ...control };
	});

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			for (const watch of [...watches.values()]) watch.tearDown(true);
			watches.clear();
		},
		async watchedControlAction(
			watchId: string,
			sessionId: string,
			payload: Record<string, unknown>,
		): Promise<AcpControlActionResult> {
			const watch = watches.get(watchId);
			if (!watch || watch.closed || watch.sessionId !== sessionId) {
				return { ok: false, code: "stale-link", reason: "attach watch is not active for this session" };
			}
			const outcome = await watch.sendCommand(payload);
			if (!outcome.ok) {
				return {
					ok: false,
					code: outcome.code,
					reason: outcome.reason,
					...(outcome.control !== undefined ? { control: toWireControlView(outcome.control) } : {}),
				};
			}
			const control = outcome.control ?? watch.latestControl();
			if (control === null) {
				return { ok: false, code: "stale-link", reason: "host control view is unavailable for this watch" };
			}
			return { ok: true, control: toWireControlView(control) };
		},
	};
}
