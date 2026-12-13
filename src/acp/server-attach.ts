// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * ACP live attach observer (`_pancode/attach/join`, `_pancode/attach/leave`,
 * `_pancode/attach/action`, `_pancode/attach/update`) and host-authoritative
 * session control methods (`_pancode/control/*`).
 *
 * Passive `_pancode/attach/join` connects strictly as `role: "observer"` to an
 * already-admitted local live session's Unix attach socket after validating
 * initialization, canonical workspace membership, and the shared live listing.
 * Watched writes carry the caller's original host-issued `grantId` and a unique
 * `cmdId` so stale grants after holder round trips and late replies after ack
 * timeouts are rejected cleanly without disconnecting the viewer.
 *
 * Locally-owned ACP sessions (including GUI-owned sessions with multiple
 * browser clients) register per-client viewer links directly on the host's
 * `ChatLoop.attach` control machine. Opened links default to distinct,
 * least-privilege viewers; owner binding requires the host-issued per-incarnation
 * `ownerToken`. Pending approvals and interviews settle through the real ACP
 * bridges so refusals leave the exact same pending request ID open.
 */

import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import type { SessionControlLinkConfig } from "../core/session-control-machine.js";
import { isRecord } from "../core/type-guards.js";
import {
	foldSessionControlView,
	type SessionControlView,
	type SessionLinkSurface,
	type SessionPrincipalKind,
} from "../core/views/session-control.js";
import { applyAttachEvent, attachReplayBlocks, createAttachClientView } from "../domains/attach/client.js";
import {
	ATTACH_PROTOCOL_VERSION,
	type AttachCommand,
	type AttachQuestionAnswer,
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
import type { AttachControlSurface } from "../session-control/attach-host.js";
import { AcpRequestError } from "./errors.js";
import { requireBoundedClientString } from "./server-bounds.js";
import { assertParamKeys, sessionIdOf } from "./server-guards.js";
import { ACP_PERMISSION_OPTION_IDS, type AcpPermissionOptionId } from "./server-permissions.js";
import type { AcpServerScope } from "./server-scope.js";
import {
	ACP_ATTACH_ACTION_METHOD,
	ACP_ATTACH_JOIN_METHOD,
	ACP_ATTACH_LEAVE_METHOD,
	ACP_ATTACH_UPDATE_NOTIFICATION,
	ACP_CONTROL_ANSWER_ELICITATION_METHOD,
	ACP_CONTROL_ANSWER_INTERVIEW_METHOD,
	ACP_CONTROL_DECIDE_PERMISSION_METHOD,
	ACP_CONTROL_ELIGIBILITY_METHOD,
	ACP_CONTROL_HANDOVER_METHOD,
	ACP_CONTROL_LINK_CLOSE_METHOD,
	ACP_CONTROL_LINK_OPEN_METHOD,
	ACP_CONTROL_RECLAIM_METHOD,
	ACP_CONTROL_RESCUE_METHOD,
	ACP_CONTROL_STATE_METHOD,
	ACP_CONTROL_STOP_METHOD,
	ACP_CONTROL_UPDATE_NOTIFICATION,
	type AcpAttachActionResult,
	type AcpAttachEvent,
	type AcpAttachJoinResult,
	type AcpAttachLeaveResult,
	type AcpAttachUpdateNotification,
	type AcpControlActionResult,
	type AcpControlDecisionResult,
	type AcpControlLinkCloseResult,
	type AcpControlLinkOpenResult,
	type AcpControlStateResult,
	type AcpSessionControlView,
} from "./types.js";

const JOIN_TIMEOUT_MS = 5_000;
const ACTION_TIMEOUT_MS = 10_000;
const MAX_ACTIVE_WATCHES = 4;

type WatchCommandAck =
	| { readonly ok: true; readonly detail: string; readonly requestId?: string }
	| { readonly ok: false; readonly code: string; readonly reason: string };

interface PendingWatchAck {
	readonly cmdId: string;
	readonly command: string;
	readonly resolve: (ack: WatchCommandAck) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface ActiveWatch {
	readonly watchId: string;
	readonly sessionId: string;
	clientId: string | null;
	linkId: string | null;
	control: SessionControlView | null;
	pendingAck: PendingWatchAck | null;
	closed: boolean;
	sendCommand(command: AttachCommand): Promise<WatchCommandAck>;
	tearDown(sendBye: boolean): void;
}

function attachError(code: string, message: string, rpcCode = -32002): AcpRequestError {
	return new AcpRequestError(rpcCode, message, { code });
}

function toAcpControl(view: SessionControlView): AcpSessionControlView {
	return {
		seq: view.seq,
		sessionId: view.sessionId,
		mode: view.mode,
		work: view.work,
		grantState: view.grantState,
		holder: view.holder === null ? null : { ...view.holder },
		lostHolderPrincipalId: view.lostHolderPrincipalId,
		you: view.you === null ? null : { ...view.you },
		...(view.yourGrantId !== undefined ? { yourGrantId: view.yourGrantId } : {}),
		links: view.links.map((link) => ({ ...link })),
		transferTargets: [...view.transferTargets],
		permitted: { ...view.permitted },
	};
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
		case "control":
			return { type: "control", control: toAcpControl(event.control) };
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

function parseWatchAction(raw: unknown, grantId: string): AttachCommand {
	if (!isRecord(raw) || typeof raw.type !== "string") {
		throw new AcpRequestError(-32602, "action must be an object with a type", { code: "invalid_params" });
	}
	switch (raw.type) {
		case "say": {
			const text = requireBoundedClientString(raw.text, "action.text", 8_192);
			return { type: "say", text, grantId };
		}
		case "interrupt":
			return { type: "interrupt", grantId };
		case "approve":
		case "deny": {
			const requestId = requireBoundedClientString(raw.requestId, "action.requestId", 128);
			return { type: raw.type, requestId, grantId };
		}
		case "reply": {
			const requestId = requireBoundedClientString(raw.requestId, "action.requestId", 128);
			if (!Array.isArray(raw.answers) || raw.answers.length === 0 || raw.answers.length > 16) {
				throw new AcpRequestError(-32602, "action.answers must be a non-empty array", { code: "invalid_params" });
			}
			const answers: AttachQuestionAnswer[] = raw.answers.map((entry) => {
				if (!isRecord(entry)) {
					throw new AcpRequestError(-32602, "each answer must be an object", { code: "invalid_params" });
				}
				const options =
					entry.options === undefined
						? undefined
						: Array.isArray(entry.options) && entry.options.every((o) => typeof o === "string")
							? entry.options
							: (() => {
									throw new AcpRequestError(-32602, "answer.options must be an array of strings", {
										code: "invalid_params",
									});
								})();
				const text = entry.text === undefined ? undefined : requireBoundedClientString(entry.text, "answer.text", 8_192);
				if (options === undefined && text === undefined) {
					throw new AcpRequestError(-32602, "each answer needs options or text", { code: "invalid_params" });
				}
				return {
					...(options !== undefined ? { options } : {}),
					...(text !== undefined ? { text } : {}),
				};
			});
			return { type: "reply", requestId, answers, grantId };
		}
		default:
			throw new AcpRequestError(-32602, "action.type must be say, interrupt, reply, approve or deny", {
				code: "invalid_params",
			});
	}
}

function parseOptionalSurface(raw: unknown): SessionLinkSurface {
	if (raw === undefined) return "gui";
	if (raw === "tui" || raw === "attach" || raw === "acp" || raw === "gui" || raw === "headless" || raw === "voice") {
		return raw;
	}
	throw new AcpRequestError(-32602, "invalid link surface", { code: "invalid_params" });
}

function parseOptionalPrincipalKind(raw: unknown): SessionPrincipalKind {
	if (raw === undefined) return "human";
	if (raw === "human" || raw === "panos-agent") return raw;
	throw new AcpRequestError(-32602, "principalKind must be human or panos-agent", { code: "invalid_params" });
}

function requireOwnedAttach(scope: AcpServerScope, sessionId: string): AttachControlSurface {
	if (!scope.sessions.has(sessionId)) {
		throw new AcpRequestError(-32002, `session ${sessionId} is not owned by this ACP process`, {
			code: "session_not_found",
		});
	}
	const attach = scope.options.chat.attach;
	if (attach === undefined) {
		throw new AcpRequestError(-32002, "host session control is unavailable on this ACP server", {
			code: "control_unavailable",
		});
	}
	return attach;
}

function requireBoundWatch(watches: ReadonlyMap<string, ActiveWatch>, watchId: string, sessionId: string): ActiveWatch {
	const watch = watches.get(watchId);
	if (watch === undefined || watch.closed || watch.sessionId !== sessionId) {
		throw new AcpRequestError(-32002, `watch ${watchId} is not active for session ${sessionId}`, {
			code: "stale_watch",
		});
	}
	return watch;
}

function settlePendingAck(watch: ActiveWatch, ack: WatchCommandAck): void {
	const pending = watch.pendingAck;
	if (pending === null) return;
	watch.pendingAck = null;
	clearTimeout(pending.timer);
	pending.resolve(ack);
}

function resolveOwnedLinkAndGrant(
	attach: AttachControlSurface,
	rawLinkId: unknown,
	rawGrantId: unknown,
): { readonly linkId: string; readonly grantId: string | null } {
	const hasExplicitLink = rawLinkId !== undefined;
	const linkId = hasExplicitLink ? requireBoundedClientString(rawLinkId, "linkId", 128) : attach.localLinkId();
	const grantId =
		rawGrantId !== undefined
			? requireBoundedClientString(rawGrantId, "grantId", 128)
			: hasExplicitLink
				? null
				: attach.localGrantId();
	return { linkId, grantId };
}

function registerControlRpcHandlers(scope: AcpServerScope, watches: ReadonlyMap<string, ActiveWatch>): void {
	const { options } = scope;
	let nextViewerSeq = 0;
	const ownerTokens = new Map<string, string>();
	const ownerTokenFor = (attach: AttachControlSurface): string => {
		const incarnation = attach.controlMachine().incarnation;
		let token = ownerTokens.get(incarnation);
		if (token === undefined) {
			token = `own-${randomUUID()}`;
			ownerTokens.set(incarnation, token);
		}
		return token;
	};

	options.transport.onRequest(ACP_CONTROL_STATE_METHOD, (params): AcpControlStateResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId", "linkId"]));
		const sessionId = sessionIdOf(request);
		if (request.watchId !== undefined) {
			const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
			const watch = requireBoundWatch(watches, watchId, sessionId);
			if (watch.control === null) {
				throw new AcpRequestError(-32002, `control state is unavailable for watch ${watchId}`, {
					code: "control_unavailable",
				});
			}
			return { sessionId, watchId, control: toAcpControl(watch.control) };
		}
		const attach = requireOwnedAttach(scope, sessionId);
		const isStarterQuery = request.linkId === undefined;
		const linkId = isStarterQuery ? attach.localLinkId() : requireBoundedClientString(request.linkId, "linkId", 128);
		const control = attach.controlView(linkId);
		const grantId = attach.controlMachine().grantFor(linkId);
		return {
			sessionId,
			control: toAcpControl(control),
			...(grantId !== null ? { grantId } : {}),
			...(isStarterQuery ? { ownerToken: ownerTokenFor(attach) } : {}),
		};
	});

	options.transport.onRequest(ACP_CONTROL_LINK_OPEN_METHOD, (params): AcpControlLinkOpenResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(
			params,
			new Set([
				"sessionId",
				"label",
				"principalId",
				"ownerToken",
				"principalKind",
				"surface",
				"inputEligible",
				"canApprove",
				"canAnswerOperatorOnly",
				"canStop",
			]),
		);
		const sessionId = sessionIdOf(request);
		const attach = requireOwnedAttach(scope, sessionId);
		const principalKind = parseOptionalPrincipalKind(request.principalKind);
		const surface = parseOptionalSurface(request.surface);
		const label = request.label !== undefined ? requireBoundedClientString(request.label, "label", 64) : undefined;
		const expectedOwnerToken = ownerTokenFor(attach);
		let principalId: string;
		if (request.ownerToken !== undefined) {
			const suppliedToken = requireBoundedClientString(request.ownerToken, "ownerToken", 128);
			if (suppliedToken !== expectedOwnerToken) {
				throw new AcpRequestError(-32002, "invalid owner binding token for this host incarnation", {
					code: "not-owner",
				});
			}
			principalId = "host-owner";
		} else if (request.principalId !== undefined) {
			const requestedPrincipal = requireBoundedClientString(request.principalId, "principalId", 128);
			if (requestedPrincipal === "host-owner") {
				throw new AcpRequestError(-32002, "binding as session owner requires the host-issued ownerToken", {
					code: "not-owner",
				});
			}
			principalId = requestedPrincipal;
		} else {
			principalId = `viewer:${++nextViewerSeq}`;
		}
		// Distinct viewers start least-privilege unless explicitly granted by the trusted host caller.
		const config: SessionControlLinkConfig = {
			principalId,
			principalKind,
			surface,
			...(label !== undefined ? { label } : {}),
			inputEligible: request.inputEligible === true,
			canApprove: request.canApprove === true,
			canAnswerOperatorOnly: principalKind === "human" && request.canAnswerOperatorOnly === true,
			canRescueHeadless: false,
			canStop: request.canStop === true,
		};
		const opened = attach.openLink(config);
		if (!opened.ok) throw new AcpRequestError(-32002, opened.reason, { code: opened.code });
		return { sessionId, linkId: opened.linkId, control: toAcpControl(opened.control) };
	});

	options.transport.onRequest(ACP_CONTROL_LINK_CLOSE_METHOD, (params): AcpControlLinkCloseResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "linkId", "reason"]));
		const sessionId = sessionIdOf(request);
		const attach = requireOwnedAttach(scope, sessionId);
		const linkId = requireBoundedClientString(request.linkId, "linkId", 128);
		const reason = request.reason !== undefined ? requireBoundedClientString(request.reason, "reason", 256) : undefined;
		const closed = attach.closeLink(linkId, reason);
		return {
			sessionId,
			closed: closed.ok,
			wasHolder: closed.ok ? closed.wasHolder : false,
			control: toAcpControl(attach.controlView()),
		};
	});

	options.transport.onRequest(ACP_CONTROL_ELIGIBILITY_METHOD, async (params): Promise<AcpControlActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(
			params,
			new Set(["sessionId", "watchId", "targetLinkId", "inputEligible", "fromLinkId", "grantId"]),
		);
		const sessionId = sessionIdOf(request);
		const targetLinkId = requireBoundedClientString(request.targetLinkId, "targetLinkId", 128);
		if (typeof request.inputEligible !== "boolean") {
			throw new AcpRequestError(-32602, "inputEligible must be a boolean", { code: "invalid_params" });
		}
		if (request.watchId !== undefined) {
			const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
			const watch = requireBoundWatch(watches, watchId, sessionId);
			const currentControl = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (request.grantId === undefined) {
				return {
					ok: false,
					code: "not-holder",
					reason: "grantId from your current control view is required to change link eligibility",
					...(currentControl !== undefined ? { control: currentControl } : {}),
				};
			}
			const grantId = requireBoundedClientString(request.grantId, "grantId", 128);
			const ack = await watch.sendCommand({
				type: "control.eligibility",
				targetLinkId,
				inputEligible: request.inputEligible,
				grantId,
			});
			const control = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (!ack.ok) {
				return { ok: false, code: ack.code, reason: ack.reason, ...(control !== undefined ? { control } : {}) };
			}
			if (control === undefined) {
				throw new AcpRequestError(-32002, "watch has no control view after eligibility update", {
					code: "control_unavailable",
				});
			}
			return { ok: true, control };
		}
		const attach = requireOwnedAttach(scope, sessionId);
		const { linkId, grantId } = resolveOwnedLinkAndGrant(attach, request.fromLinkId, request.grantId);
		if (grantId === null) {
			return {
				ok: false,
				code: "not-holder",
				reason: "a valid current holder grantId is required to change link eligibility",
				control: toAcpControl(attach.controlView(linkId)),
			};
		}
		const held = attach.checkInputGrant(linkId, grantId);
		if (!held.ok) {
			return { ok: false, code: held.code, reason: held.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		const res = attach.grantEligibility(targetLinkId, request.inputEligible);
		if (!res.ok) {
			return { ok: false, code: res.code, reason: res.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		return { ok: true, control: toAcpControl(attach.controlView(linkId)) };
	});

	options.transport.onRequest(ACP_CONTROL_HANDOVER_METHOD, async (params): Promise<AcpControlActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId", "fromLinkId", "grantId", "targetLinkId"]));
		const sessionId = sessionIdOf(request);
		const targetLinkId = requireBoundedClientString(request.targetLinkId, "targetLinkId", 128);
		if (request.watchId !== undefined) {
			const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
			const watch = requireBoundWatch(watches, watchId, sessionId);
			const currentControl = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (request.grantId === undefined) {
				return {
					ok: false,
					code: "not-holder",
					reason: "grantId from your current control view is required to hand over control",
					...(currentControl !== undefined ? { control: currentControl } : {}),
				};
			}
			const grantId = requireBoundedClientString(request.grantId, "grantId", 128);
			const ack = await watch.sendCommand({ type: "control.handover", targetLinkId, grantId });
			const control = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (!ack.ok) {
				return { ok: false, code: ack.code, reason: ack.reason, ...(control !== undefined ? { control } : {}) };
			}
			if (control === undefined) {
				throw new AcpRequestError(-32002, "watch has no control view after handover", {
					code: "control_unavailable",
				});
			}
			return { ok: true, control, holderLinkId: targetLinkId };
		}
		const attach = requireOwnedAttach(scope, sessionId);
		const { linkId: fromLinkId, grantId } = resolveOwnedLinkAndGrant(attach, request.fromLinkId, request.grantId);
		if (grantId === null) {
			return {
				ok: false,
				code: "not-holder",
				reason: "a valid current grantId is required to hand over control",
				control: toAcpControl(attach.controlView(fromLinkId)),
			};
		}
		const res = attach.handoverControl(fromLinkId, grantId, targetLinkId);
		if (!res.ok) {
			return { ok: false, code: res.code, reason: res.reason, control: toAcpControl(attach.controlView(fromLinkId)) };
		}
		return {
			ok: true,
			grantId: res.grantId,
			holderLinkId: res.holderLinkId,
			control: toAcpControl(res.control),
		};
	});

	options.transport.onRequest(ACP_CONTROL_RECLAIM_METHOD, async (params): Promise<AcpControlActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId", "linkId"]));
		const sessionId = sessionIdOf(request);
		if (request.watchId !== undefined) {
			const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
			const watch = requireBoundWatch(watches, watchId, sessionId);
			const ack = await watch.sendCommand({ type: "control.reclaim" });
			const control = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (!ack.ok) {
				return { ok: false, code: ack.code, reason: ack.reason, ...(control !== undefined ? { control } : {}) };
			}
			if (control === undefined) {
				throw new AcpRequestError(-32002, "watch has no control view after reclaim", {
					code: "control_unavailable",
				});
			}
			return { ok: true, control, ...(watch.linkId !== null ? { holderLinkId: watch.linkId } : {}) };
		}
		const attach = requireOwnedAttach(scope, sessionId);
		const linkId =
			request.linkId !== undefined ? requireBoundedClientString(request.linkId, "linkId", 128) : attach.localLinkId();
		const res = attach.reclaimControl(linkId);
		if (!res.ok) {
			return { ok: false, code: res.code, reason: res.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		return {
			ok: true,
			grantId: res.grantId,
			holderLinkId: res.holderLinkId,
			control: toAcpControl(res.control),
		};
	});

	options.transport.onRequest(ACP_CONTROL_RESCUE_METHOD, async (params): Promise<AcpControlActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId"]));
		const sessionId = sessionIdOf(request);
		const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
		const watch = requireBoundWatch(watches, watchId, sessionId);
		const ack = await watch.sendCommand({ type: "control.rescue" });
		const control = watch.control !== null ? toAcpControl(watch.control) : undefined;
		if (!ack.ok) {
			return { ok: false, code: ack.code, reason: ack.reason, ...(control !== undefined ? { control } : {}) };
		}
		if (control === undefined) {
			throw new AcpRequestError(-32002, "watch has no control view after rescue", {
				code: "control_unavailable",
			});
		}
		return { ok: true, control, ...(watch.linkId !== null ? { holderLinkId: watch.linkId } : {}) };
	});

	options.transport.onRequest(ACP_CONTROL_STOP_METHOD, async (params): Promise<AcpControlActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId", "linkId", "grantId", "reason"]));
		const sessionId = sessionIdOf(request);
		const reason = request.reason !== undefined ? requireBoundedClientString(request.reason, "reason", 256) : undefined;
		if (request.watchId !== undefined) {
			const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
			const watch = requireBoundWatch(watches, watchId, sessionId);
			const currentControl = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (request.grantId === undefined) {
				return {
					ok: false,
					code: "not-holder",
					reason: "grantId from your current control view is required to stop this session",
					...(currentControl !== undefined ? { control: currentControl } : {}),
				};
			}
			const grantId = requireBoundedClientString(request.grantId, "grantId", 128);
			const ack = await watch.sendCommand({
				type: "control.stop",
				grantId,
				...(reason !== undefined ? { reason } : {}),
			});
			const control = watch.control !== null ? toAcpControl(watch.control) : undefined;
			if (!ack.ok) {
				return { ok: false, code: ack.code, reason: ack.reason, ...(control !== undefined ? { control } : {}) };
			}
			if (control === undefined) {
				throw new AcpRequestError(-32002, "watch has no control view after stop", {
					code: "control_unavailable",
				});
			}
			return { ok: true, control };
		}
		const attach = requireOwnedAttach(scope, sessionId);
		const { linkId, grantId } = resolveOwnedLinkAndGrant(attach, request.linkId, request.grantId);
		if (grantId === null) {
			return {
				ok: false,
				code: "not-holder",
				reason: "a valid current grantId is required to stop this session",
				control: toAcpControl(attach.controlView(linkId)),
			};
		}
		const res = attach.stopSession({ linkId, grantId, ...(reason !== undefined ? { reason } : {}) });
		if (!res.ok) {
			return { ok: false, code: res.code, reason: res.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		const session = scope.sessions.get(sessionId);
		if (session !== undefined) scope.control.cancelSession(session, reason ?? "session stopped");
		return { ok: true, control: toAcpControl(attach.controlView(linkId)) };
	});

	options.transport.onRequest(ACP_CONTROL_DECIDE_PERMISSION_METHOD, (params): AcpControlDecisionResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "requestId", "optionId", "linkId", "grantId"]));
		const sessionId = sessionIdOf(request);
		const attach = requireOwnedAttach(scope, sessionId);
		const requestId = requireBoundedClientString(request.requestId, "requestId", 128);
		if (
			typeof request.optionId !== "string" ||
			!(ACP_PERMISSION_OPTION_IDS as ReadonlyArray<string>).includes(request.optionId)
		) {
			throw new AcpRequestError(-32602, "invalid permission optionId", { code: "invalid_params" });
		}
		const optionId = request.optionId as AcpPermissionOptionId;
		const { linkId, grantId } = resolveOwnedLinkAndGrant(attach, request.linkId, request.grantId);
		if (grantId === null) {
			return {
				ok: false,
				code: "not-holder",
				reason: "a valid current grantId is required to decide approvals",
				control: toAcpControl(attach.controlView(linkId)),
			};
		}
		const pending = scope.permission.pendingApprovals().find((item) => item.requestId === requestId);
		const auth = attach.authorizeApproval({
			linkId,
			grantId,
			...(pending?.operatorOnly === true ? { operatorOnly: true } : {}),
		});
		if (!auth.ok) {
			return { ok: false, code: auth.code, reason: auth.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		const decided = scope.permission.decidePending(requestId, optionId, {
			decidedBy: `acp:${linkId}`,
			name: `Link ${linkId}`,
		});
		if (!decided.ok) {
			return { ok: false, code: decided.code, reason: decided.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		return { ok: true, requestId, control: toAcpControl(attach.controlView(linkId)) };
	});

	options.transport.onRequest(ACP_CONTROL_ANSWER_INTERVIEW_METHOD, (params): AcpControlDecisionResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(
			params,
			new Set(["sessionId", "interviewId", "linkId", "grantId", "answers", "cancelled"]),
		);
		const sessionId = sessionIdOf(request);
		const attach = requireOwnedAttach(scope, sessionId);
		const interviewId = requireBoundedClientString(request.interviewId, "interviewId", 128);
		const { linkId, grantId } = resolveOwnedLinkAndGrant(attach, request.linkId, request.grantId);
		if (grantId === null) {
			return {
				ok: false,
				code: "not-holder",
				reason: "a valid current grantId is required to answer interviews",
				control: toAcpControl(attach.controlView(linkId)),
			};
		}
		const pending = options.interviews?.pendingQuestions?.().find((item) => item.requestId === interviewId);
		const auth = attach.authorizeQuestionAnswer({
			linkId,
			grantId,
			...(pending?.operatorOnly === true ? { operatorOnly: true } : {}),
		});
		if (!auth.ok) {
			return { ok: false, code: auth.code, reason: auth.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		if (options.interviews?.answerPending === undefined) {
			return {
				ok: false,
				code: "stale-request",
				reason: "interview settlement is unavailable on this host",
				control: toAcpControl(attach.controlView(linkId)),
			};
		}
		const submission: Record<string, unknown> = {};
		if (request.cancelled !== undefined) submission.cancelled = request.cancelled;
		if (request.answers !== undefined) submission.answers = request.answers;
		const settled = options.interviews.answerPending(interviewId, submission);
		if (!settled.ok) {
			return { ok: false, code: settled.code, reason: settled.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		return { ok: true, requestId: interviewId, control: toAcpControl(attach.controlView(linkId)) };
	});

	options.transport.onRequest(ACP_CONTROL_ANSWER_ELICITATION_METHOD, (params): AcpControlDecisionResult => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "elicitationId", "linkId", "grantId", "response"]));
		const sessionId = sessionIdOf(request);
		const attach = requireOwnedAttach(scope, sessionId);
		const elicitationId = requireBoundedClientString(request.elicitationId, "elicitationId", 128);
		const { linkId, grantId } = resolveOwnedLinkAndGrant(attach, request.linkId, request.grantId);
		if (grantId === null) {
			return {
				ok: false,
				code: "not-holder",
				reason: "a valid current grantId is required to answer elicitations",
				control: toAcpControl(attach.controlView(linkId)),
			};
		}
		const auth = attach.authorizeQuestionAnswer({ linkId, grantId });
		if (!auth.ok) {
			return { ok: false, code: auth.code, reason: auth.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		const holderView = attach.controlView(linkId);
		if (holderView.you?.principalKind !== "human") {
			return {
				ok: false,
				code: "not-authorized",
				reason: "only a human input holder may decide an MCP elicitation",
				control: toAcpControl(holderView),
			};
		}
		if (options.elicitation?.answerPending === undefined) {
			return {
				ok: false,
				code: "stale-request",
				reason: "elicitation settlement is unavailable on this host",
				control: toAcpControl(holderView),
			};
		}
		const settled = options.elicitation.answerPending(elicitationId, request.response);
		if (!settled.ok) {
			return { ok: false, code: settled.code, reason: settled.reason, control: toAcpControl(attach.controlView(linkId)) };
		}
		return { ok: true, requestId: elicitationId, control: toAcpControl(attach.controlView(linkId)) };
	});

	options.transport.onRequest(ACP_ATTACH_ACTION_METHOD, async (params): Promise<AcpAttachActionResult> => {
		scope.guards.requireInitialized();
		const request = assertParamKeys(params, new Set(["sessionId", "watchId", "grantId", "action"]));
		const sessionId = sessionIdOf(request);
		const watchId = requireBoundedClientString(request.watchId, "watchId", 128);
		const watch = requireBoundWatch(watches, watchId, sessionId);
		const currentControl = watch.control !== null ? toAcpControl(watch.control) : undefined;
		if (request.grantId === undefined) {
			return {
				ok: false,
				code: "not-holder",
				reason: "grantId from your current control view is required for watched actions",
				...(currentControl !== undefined ? { control: currentControl } : {}),
			};
		}
		const grantId = requireBoundedClientString(request.grantId, "grantId", 128);
		const command = parseWatchAction(request.action, grantId);
		const ack = await watch.sendCommand(command);
		const control = watch.control !== null ? toAcpControl(watch.control) : undefined;
		if (!ack.ok) {
			return { ok: false, code: ack.code, reason: ack.reason, ...(control !== undefined ? { control } : {}) };
		}
		return {
			ok: true,
			detail: ack.detail,
			...(ack.requestId !== undefined ? { requestId: ack.requestId } : {}),
			...(control !== undefined ? { control } : {}),
		};
	});
}

export function registerAcpServerAttach(scope: AcpServerScope): { dispose(): void } {
	const { options } = scope;
	const watches = new Map<string, ActiveWatch>();
	let nextWatchSeq = 0;
	let nextCmdSeq = 0;
	let disposed = false;

	const emitUpdate = (notification: AcpAttachUpdateNotification): void => {
		if (!disposed) options.transport.notify(ACP_ATTACH_UPDATE_NOTIFICATION, notification);
	};

	const unsubscribeLocalControl =
		options.chat.attach?.onControlChanged((control) => {
			if (disposed || !scope.sessions.has(control.sessionId)) return;
			options.transport.notify(ACP_CONTROL_UPDATE_NOTIFICATION, {
				sessionId: control.sessionId,
				control: toAcpControl(control),
			});
		}) ?? (() => {});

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
		if (request.cwd !== undefined) scope.guards.canonicalSessionCwd(request.cwd);
		let requestedRole: "observer" | "approver" | "pair" = "observer";
		if (request.role !== undefined) {
			if (request.role !== "observer" && request.role !== "approver" && request.role !== "pair") {
				throw new AcpRequestError(-32602, "role must be observer, approver, or pair", { code: "invalid_params" });
			}
			requestedRole = request.role;
		}
		const requestedLabel =
			request.label !== undefined
				? requireBoundedClientString(request.label, "label", 32)
				: requestedRole === "observer"
					? "acp-observer"
					: `acp-${requestedRole}`;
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
			let acceptedRole: "observer" | "approver" | "pair" = "observer";

			const cleanup = (sendBye: boolean, reason = "watch closed before host replied"): void => {
				if (watch.closed) return;
				watch.closed = true;
				socketEnded = true;
				clearTimeout(joinTimer);
				queuedLive.length = 0;
				watches.delete(watchId);
				settlePendingAck(watch, { ok: false, code: "stale-link", reason });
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
				cleanup(sendBye, message);
				reject(attachError(code, message));
			};

			const watch: ActiveWatch = {
				watchId,
				sessionId,
				clientId: null,
				linkId: null,
				control: null,
				pendingAck: null,
				closed: false,
				sendCommand: (command) =>
					new Promise<WatchCommandAck>((resolveAck) => {
						if (watch.closed || socket.destroyed) {
							resolveAck({ ok: false, code: "stale-link", reason: "watch is no longer connected" });
							return;
						}
						if (watch.pendingAck !== null) {
							resolveAck({ ok: false, code: "refused", reason: "another action is already awaiting host acknowledgement" });
							return;
						}
						const cmdId = `cmd-${++nextCmdSeq}`;
						const timer = setTimeout(() => {
							settlePendingAck(watch, {
								ok: false,
								code: "timeout",
								reason: `timed out waiting for host acknowledgement of ${command.type}`,
							});
						}, ACTION_TIMEOUT_MS);
						timer.unref?.();
						watch.pendingAck = { cmdId, command: command.type, resolve: resolveAck, timer };
						try {
							socket.write(`${JSON.stringify({ v: ATTACH_PROTOCOL_VERSION, ...command, cmdId })}\n`);
						} catch (error) {
							settlePendingAck(watch, {
								ok: false,
								code: "stale-link",
								reason: error instanceof Error ? error.message : String(error),
							});
						}
					}),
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
				settlePendingAck(watch, { ok: false, code: "stale-link", reason });
				socket.destroy();
				const ownerStopped = attachOwnerState(sessionId, ownerIdentity) === "stopped";
				emitOrQueue(() => {
					if (watch.closed) return;
					cleanup(false, reason);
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
				if (settled) {
					if (event.type === "ok") {
						const pending = watch.pendingAck;
						if (pending !== null && event.cmdId !== undefined && event.cmdId === pending.cmdId) {
							settlePendingAck(watch, {
								ok: true,
								detail: event.detail,
								...(event.requestId !== undefined ? { requestId: event.requestId } : {}),
							});
						}
						return;
					}
					// A refused action returns a structured refusal to the pending caller and NEVER disconnects a viewer.
					// Require exact cmdId correlation so a late/unrelated reply after timeout never settles a newer command.
					if (event.type === "error") {
						const pending = watch.pendingAck;
						if (pending !== null && event.cmdId !== undefined && event.cmdId === pending.cmdId) {
							settlePendingAck(watch, {
								ok: false,
								code: event.denialCode ?? event.code,
								reason: event.message,
							});
						}
						return;
					}
					if (event.type === "control") {
						watch.control = foldSessionControlView(watch.control, event.control, sessionId, watch.linkId);
						const folded = watch.control;
						if (folded !== null) {
							emitOrQueue(() => emitUpdate({ watchId, sessionId, event: { type: "control", control: toAcpControl(folded) } }));
						}
						return;
					}
					const mapped = mapLiveAttachEvent(event, () => `live:${view.nextSyntheticKey++}`);
					if (mapped !== null) emitOrQueue(() => emitUpdate({ watchId, sessionId, event: mapped }));
					return;
				}
				if (event.type === "error") {
					onDrop("attach_refused", event.message);
					return;
				}
				if (event.type === "hello") {
					if (event.sessionId !== sessionId) {
						failJoin(
							"attach_mismatch",
							`attach host answered for session ${event.sessionId ?? "(none)"} instead of ${sessionId}`,
						);
						return;
					}
					acceptedRole = event.role;
				}
				if (event.type === "presence") {
					if (view.clientId === null) {
						failJoin("attach_mismatch", "attach host did not send hello before presence");
						return;
					}
					applyAttachEvent(view, event);
					watch.clientId = view.clientId;
					watch.linkId = view.linkId;
					watch.control = view.control;
					settled = true;
					clearTimeout(joinTimer);
					resolve({
						watchId,
						sessionId,
						clientId: view.clientId,
						...(view.linkId !== null ? { linkId: view.linkId } : {}),
						role: acceptedRole,
						owner,
						snapshot: {
							blocks: view.blocks,
							omitted: view.omitted,
							status: view.status ?? { phase: "idle" },
							pendingApprovals: [...view.approvals.values()].map(attachApprovalView),
							pendingQuestions: [...view.questions.values()].map(attachQuestionView),
							...(view.control !== null ? { control: toAcpControl(view.control) } : {}),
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
					`${JSON.stringify({
						v: ATTACH_PROTOCOL_VERSION,
						type: "hello",
						role: requestedRole,
						label: requestedLabel,
					})}\n`,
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

	registerControlRpcHandlers(scope, watches);

	return {
		dispose() {
			if (disposed) return;
			disposed = true;
			unsubscribeLocalControl();
			for (const watch of [...watches.values()]) watch.tearDown(true);
			watches.clear();
		},
	};
}
