// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared NDJSON wire protocol for remote-tab lane IPC.
 *
 * Carries strictly scoped lane operations (`open`, `split`, `close`, `send`) between the remote PanCode session, the
 * remote host NDJSON bridge (`pancode remote-tab lane-bridge <ref>`), and the local PanTerm launcher coordinator.
 * Never carries PanTerm v2 verbs, capabilities, arbitrary commands, environment variables, or global window state.
 */

import { isSafeId } from "../../core/safe-id.js";
import { asRecord } from "../../core/type-guards.js";
import { hasControlChars, isSafeRemoteTabRef } from "../herdr/remote-tab-host.js";
import type { PantermLaneOutcome, PantermSplitDirection } from "./control-types.js";

export const REMOTE_LANE_PROTOCOL_VERSION = 1 as const;
export const REMOTE_LANE_MAX_FRAME_BYTES = 65_536;

const REMOTE_LANE_MAX_SEND_CHARS = 200;
const REMOTE_LANE_MAX_CWD_BYTES = 4096;
const REMOTE_LANE_MAX_TICKET_BYTES = 256;

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_DESTINATION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const SAFE_INCARNATION_RE = /^[0-9a-f]{16,64}$/u;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/u;
const MAX_ORIGIN_LABEL_CHARS = 128;
const MAX_DELIVERY_REASON_CHARS = 256;
const VALID_OUTCOMES: ReadonlySet<PantermLaneOutcome> = new Set(["opened", "allowed", "denied", "failed"]);
const VALID_DELIVERY_VIAS: ReadonlySet<"follow-up" | "idle-queue"> = new Set(["follow-up", "idle-queue"]);

export type RemoteLaneActionPayload =
	| {
			readonly op: "open";
			/** Target host: `""` means the origin remote host, `"local"` means local PanTerm, else a fleet host id. */
			readonly destination: string;
			readonly cwd: string;
			/** Optional one-use same-host `PANCODE_MAIL_LAUNCH` token; never allowed cross-host. */
			readonly ticket: string;
	  }
	| {
			readonly op: "split";
			/** Owned opaque handle, or `""` for self; always same-host. */
			readonly handle: string;
			readonly direction: PantermSplitDirection;
			readonly cwd: string;
			readonly ticket: string;
	  }
	| {
			readonly op: "close";
			readonly handle: string;
	  }
	| {
			readonly op: "send";
			readonly handle: string;
			readonly text: string;
	  };

export interface RemoteLaneRequestMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "lane.request";
	readonly requestId: string;
	readonly payload: RemoteLaneActionPayload;
}

export interface RemoteLaneResponseMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "lane.response";
	readonly requestId: string;
	readonly outcome: PantermLaneOutcome;
	/** New opaque handle on `opened`, empty on `allowed`, plain reason on `denied`/`failed`. */
	readonly value: string;
}

export interface RemoteLaneInvalidateMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "lane.invalidate";
	readonly reason: string;
}

export interface RemoteLaneBridgeReadyMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "bridge.ready";
	readonly ref: string;
	readonly pancodeVersion: string;
	readonly buildId: string | null;
}

export type RemoteLaneDeliveryVia = "follow-up" | "idle-queue";

/** Target TUI owner -> host bridge registration over ref-private Unix socket only. */
export interface RemoteLaneOwnerRegisterMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "owner.register";
	readonly ref: string;
	readonly incarnation: string;
	readonly sessionId: string;
	readonly ownerPid: number;
	readonly ownerBirthToken: string | null;
	readonly ownerAuthToken?: string;
}

/** Target TUI owner -> host bridge invalidation when session resets, parks, or disposes. */
export interface RemoteLaneOwnerUnreadyMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "owner.unready";
	readonly ref: string;
	readonly reason: string;
}

/** Target TUI owner -> host bridge queue-acceptance acknowledgement. */
export interface RemoteLaneOwnerDeliverAckMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "owner.deliver.ack";
	readonly deliveryId: string;
	readonly accepted: boolean;
	readonly via?: RemoteLaneDeliveryVia;
	readonly reason?: string;
}

/** Host bridge -> local child launcher verified target-owner readiness report. */
export interface RemoteLaneTargetReadyMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "target.ready";
	readonly ref: string;
	readonly incarnation: string;
	readonly sessionId: string;
	readonly viewerPid: number | null;
	readonly fencingSeq: number | null;
}

/** Host bridge -> local child launcher target-owner unready notification. */
export interface RemoteLaneTargetUnreadyMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "target.unready";
	readonly ref: string;
	readonly reason: string;
}

/** Local child launcher -> host bridge -> verified target TUI owner single-use delivery request. */
export interface RemoteLaneDeliverMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "lane.deliver";
	readonly deliveryId: string;
	readonly incarnation: string;
	readonly sessionId: string;
	readonly expectedViewerPid: number;
	readonly expectedFencingSeq: number;
	readonly origin: string;
	readonly text: string;
	readonly deadlineMs: number;
}

/** Local child launcher -> host bridge -> verified target TUI owner correlated cancellation for one deliveryId. */
export interface RemoteLaneDeliverCancelMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "lane.deliver.cancel";
	readonly deliveryId: string;
	readonly reason: string;
}

/** Host bridge -> local child launcher delivery acknowledgement correlated by `deliveryId`. */
export interface RemoteLaneDeliverAckMessage {
	readonly v: typeof REMOTE_LANE_PROTOCOL_VERSION;
	readonly type: "lane.deliver.ack";
	readonly deliveryId: string;
	readonly accepted: boolean;
	readonly via?: RemoteLaneDeliveryVia;
	readonly outcome?: "denied" | "failed";
	readonly reason?: string;
}

export type RemoteLaneOwnerToBridgeMessage =
	| RemoteLaneOwnerRegisterMessage
	| RemoteLaneOwnerUnreadyMessage
	| RemoteLaneOwnerDeliverAckMessage;

export type RemoteLaneHostToLocalMessage =
	| RemoteLaneBridgeReadyMessage
	| RemoteLaneRequestMessage
	| RemoteLaneTargetReadyMessage
	| RemoteLaneTargetUnreadyMessage
	| RemoteLaneDeliverAckMessage;

export type RemoteLaneLocalToHostMessage =
	| RemoteLaneResponseMessage
	| RemoteLaneInvalidateMessage
	| RemoteLaneDeliverMessage
	| RemoteLaneDeliverCancelMessage;

export function isValidRemoteLaneHandle(handle: string): boolean {
	return SAFE_HANDLE_RE.test(handle);
}

export function isValidRemoteLaneTicket(ticket: string): boolean {
	return ticket.length === 0 || (Buffer.byteLength(ticket, "utf8") <= REMOTE_LANE_MAX_TICKET_BYTES && isSafeId(ticket));
}

/** Validate remote send plain text without trimming or rewriting: rejects empty, whitespace-only, controls, >200. */
export function isValidRemoteLaneSendText(text: string): boolean {
	return (
		text.length > 0 && text.length <= REMOTE_LANE_MAX_SEND_CHARS && text.trim().length > 0 && !hasControlChars(text)
	);
}

function isValidLaneCwd(cwd: string, allowWindowsLocal: boolean): boolean {
	if (cwd.length === 0) return true;
	if (Buffer.byteLength(cwd, "utf8") > REMOTE_LANE_MAX_CWD_BYTES || hasControlChars(cwd)) return false;
	return cwd.startsWith("/") || (allowWindowsLocal && WINDOWS_ABS_PATH_RE.test(cwd));
}

function isValidLaneDestination(destination: string): boolean {
	return destination.length === 0 || destination === "local" || SAFE_DESTINATION_RE.test(destination);
}

function validateRemoteLanePayload(raw: unknown): RemoteLaneActionPayload | null {
	const rec = asRecord(raw);
	if (rec === null || typeof rec.op !== "string") return null;
	switch (rec.op) {
		case "open": {
			const destination = rec.destination;
			const cwd = rec.cwd;
			const ticket = rec.ticket;
			if (typeof destination !== "string" || typeof cwd !== "string" || typeof ticket !== "string") {
				return null;
			}
			if (
				!isValidLaneDestination(destination) ||
				!isValidLaneCwd(cwd, destination === "local") ||
				!isValidRemoteLaneTicket(ticket)
			) {
				return null;
			}
			return { op: "open", destination, cwd, ticket };
		}
		case "split": {
			const handle = rec.handle;
			const direction = rec.direction;
			const cwd = rec.cwd;
			const ticket = rec.ticket;
			if (
				typeof handle !== "string" ||
				typeof cwd !== "string" ||
				typeof ticket !== "string" ||
				(direction !== "right" && direction !== "down")
			) {
				return null;
			}
			if (
				(handle.length > 0 && !isValidRemoteLaneHandle(handle)) ||
				!isValidLaneCwd(cwd, false) ||
				!isValidRemoteLaneTicket(ticket)
			) {
				return null;
			}
			return { op: "split", handle, direction, cwd, ticket };
		}
		case "close": {
			if (typeof rec.handle !== "string" || !isValidRemoteLaneHandle(rec.handle)) return null;
			return { op: "close", handle: rec.handle };
		}
		case "send": {
			if (typeof rec.handle !== "string" || !isValidRemoteLaneHandle(rec.handle)) return null;
			if (typeof rec.text !== "string" || !isValidRemoteLaneSendText(rec.text)) {
				return null;
			}
			return { op: "send", handle: rec.handle, text: rec.text };
		}
		default:
			return null;
	}
}

function isPositiveSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseVersionedRecord(line: string): Record<string, unknown> | null {
	if (Buffer.byteLength(line, "utf8") > REMOTE_LANE_MAX_FRAME_BYTES) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		// Malformed JSON on the NDJSON stream is rejected by callers.
		return null;
	}
	const rec = asRecord(parsed);
	if (rec === null || rec.v !== REMOTE_LANE_PROTOCOL_VERSION || typeof rec.type !== "string") return null;
	return rec;
}

interface DeliverAckFields {
	readonly deliveryId: string;
	readonly accepted: boolean;
	readonly via?: RemoteLaneDeliveryVia;
	readonly outcome?: "denied" | "failed";
	readonly reason?: string;
}

const OWNER_AUTH_TOKEN_RE = /^[0-9a-f]{64}$/u;

function parseDeliverAckFields(rec: Record<string, unknown>): DeliverAckFields | null {
	const deliveryId = rec.deliveryId;
	const accepted = rec.accepted;
	const via = rec.via;
	const outcome = rec.outcome;
	const reason = rec.reason;
	if (typeof deliveryId !== "string" || !SAFE_REQUEST_ID_RE.test(deliveryId) || typeof accepted !== "boolean") {
		return null;
	}
	if (accepted) {
		if (typeof via !== "string" || !VALID_DELIVERY_VIAS.has(via as RemoteLaneDeliveryVia)) return null;
		return { deliveryId, accepted: true, via: via as RemoteLaneDeliveryVia };
	}
	if (outcome !== undefined && outcome !== "denied" && outcome !== "failed") {
		return null;
	}
	if (
		reason !== undefined &&
		(typeof reason !== "string" || reason.length > MAX_DELIVERY_REASON_CHARS || hasControlChars(reason))
	) {
		return null;
	}
	return {
		deliveryId,
		accepted: false,
		...(outcome !== undefined ? { outcome } : {}),
		...(reason !== undefined ? { reason } : {}),
	};
}

export function parseRemoteLaneOwnerMessage(line: string): RemoteLaneOwnerToBridgeMessage | null {
	const rec = parseVersionedRecord(line);
	if (rec === null) return null;
	if (rec.type === "owner.register") {
		const ref = rec.ref;
		const incarnation = rec.incarnation;
		const sessionId = rec.sessionId;
		const ownerPid = rec.ownerPid;
		const ownerBirthToken = rec.ownerBirthToken;
		const ownerAuthToken = rec.ownerAuthToken;
		if (
			typeof ref !== "string" ||
			!isSafeRemoteTabRef(ref) ||
			typeof incarnation !== "string" ||
			!SAFE_INCARNATION_RE.test(incarnation) ||
			typeof sessionId !== "string" ||
			!isSafeId(sessionId) ||
			!isPositiveSafeInt(ownerPid) ||
			(ownerBirthToken !== null && (typeof ownerBirthToken !== "string" || hasControlChars(ownerBirthToken))) ||
			(ownerAuthToken !== undefined && (typeof ownerAuthToken !== "string" || !OWNER_AUTH_TOKEN_RE.test(ownerAuthToken)))
		) {
			return null;
		}
		return {
			v: REMOTE_LANE_PROTOCOL_VERSION,
			type: "owner.register",
			ref,
			incarnation,
			sessionId,
			ownerPid,
			ownerBirthToken,
			...(ownerAuthToken !== undefined ? { ownerAuthToken } : {}),
		};
	}
	if (rec.type === "owner.unready") {
		const ref = rec.ref;
		const reason = rec.reason;
		if (
			typeof ref !== "string" ||
			!isSafeRemoteTabRef(ref) ||
			typeof reason !== "string" ||
			reason.length === 0 ||
			reason.length > MAX_DELIVERY_REASON_CHARS ||
			hasControlChars(reason)
		) {
			return null;
		}
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "owner.unready", ref, reason };
	}
	if (rec.type === "owner.deliver.ack") {
		const ack = parseDeliverAckFields(rec);
		if (ack === null) return null;
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "owner.deliver.ack", ...ack };
	}
	return null;
}

export function parseRemoteLaneHostMessage(line: string): RemoteLaneHostToLocalMessage | null {
	const rec = parseVersionedRecord(line);
	if (rec === null) return null;
	if (rec.type === "bridge.ready") {
		if (
			typeof rec.ref !== "string" ||
			!isSafeRemoteTabRef(rec.ref) ||
			typeof rec.pancodeVersion !== "string" ||
			rec.pancodeVersion.length === 0 ||
			(rec.buildId !== null && typeof rec.buildId !== "string")
		) {
			return null;
		}
		return {
			v: REMOTE_LANE_PROTOCOL_VERSION,
			type: "bridge.ready",
			ref: rec.ref,
			pancodeVersion: rec.pancodeVersion,
			buildId: rec.buildId,
		};
	}
	if (rec.type === "lane.request") {
		if (typeof rec.requestId !== "string" || !SAFE_REQUEST_ID_RE.test(rec.requestId)) return null;
		const payload = validateRemoteLanePayload(rec.payload);
		if (payload === null) return null;
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.request", requestId: rec.requestId, payload };
	}
	if (rec.type === "target.ready") {
		const ref = rec.ref;
		const incarnation = rec.incarnation;
		const sessionId = rec.sessionId;
		const viewerPid = rec.viewerPid;
		const fencingSeq = rec.fencingSeq;
		if (
			typeof ref !== "string" ||
			!isSafeRemoteTabRef(ref) ||
			typeof incarnation !== "string" ||
			!SAFE_INCARNATION_RE.test(incarnation) ||
			typeof sessionId !== "string" ||
			!isSafeId(sessionId) ||
			(viewerPid !== null && !isPositiveSafeInt(viewerPid)) ||
			(fencingSeq !== null && !isPositiveSafeInt(fencingSeq))
		) {
			return null;
		}
		return {
			v: REMOTE_LANE_PROTOCOL_VERSION,
			type: "target.ready",
			ref,
			incarnation,
			sessionId,
			viewerPid,
			fencingSeq,
		};
	}
	if (rec.type === "target.unready") {
		const ref = rec.ref;
		const reason = rec.reason;
		if (
			typeof ref !== "string" ||
			!isSafeRemoteTabRef(ref) ||
			typeof reason !== "string" ||
			reason.length === 0 ||
			reason.length > MAX_DELIVERY_REASON_CHARS ||
			hasControlChars(reason)
		) {
			return null;
		}
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "target.unready", ref, reason };
	}
	if (rec.type === "lane.deliver.ack") {
		const ack = parseDeliverAckFields(rec);
		if (ack === null) return null;
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.deliver.ack", ...ack };
	}
	return null;
}

export function parseRemoteLaneLocalMessage(line: string): RemoteLaneLocalToHostMessage | null {
	const rec = parseVersionedRecord(line);
	if (rec === null) return null;
	if (rec.type === "lane.invalidate") {
		if (typeof rec.reason !== "string" || rec.reason.length === 0 || hasControlChars(rec.reason)) return null;
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.invalidate", reason: rec.reason };
	}
	if (rec.type === "lane.response") {
		if (
			typeof rec.requestId !== "string" ||
			!SAFE_REQUEST_ID_RE.test(rec.requestId) ||
			typeof rec.outcome !== "string" ||
			!VALID_OUTCOMES.has(rec.outcome as PantermLaneOutcome) ||
			typeof rec.value !== "string" ||
			rec.value.includes("\0")
		) {
			return null;
		}
		const outcome = rec.outcome as PantermLaneOutcome;
		if (outcome === "opened" && !isValidRemoteLaneHandle(rec.value)) return null;
		if (outcome === "allowed" && rec.value.length !== 0) return null;
		return {
			v: REMOTE_LANE_PROTOCOL_VERSION,
			type: "lane.response",
			requestId: rec.requestId,
			outcome,
			value: rec.value,
		};
	}
	if (rec.type === "lane.deliver") {
		const deliveryId = rec.deliveryId;
		const incarnation = rec.incarnation;
		const sessionId = rec.sessionId;
		const expectedViewerPid = rec.expectedViewerPid;
		const expectedFencingSeq = rec.expectedFencingSeq;
		const origin = rec.origin;
		const text = rec.text;
		const deadlineMs = rec.deadlineMs;
		if (
			typeof deliveryId !== "string" ||
			!SAFE_REQUEST_ID_RE.test(deliveryId) ||
			typeof incarnation !== "string" ||
			!SAFE_INCARNATION_RE.test(incarnation) ||
			typeof sessionId !== "string" ||
			!isSafeId(sessionId) ||
			!isPositiveSafeInt(expectedViewerPid) ||
			!isPositiveSafeInt(expectedFencingSeq) ||
			typeof origin !== "string" ||
			origin.length === 0 ||
			origin.length > MAX_ORIGIN_LABEL_CHARS ||
			hasControlChars(origin) ||
			typeof text !== "string" ||
			!isValidRemoteLaneSendText(text) ||
			!isPositiveSafeInt(deadlineMs)
		) {
			return null;
		}
		return {
			v: REMOTE_LANE_PROTOCOL_VERSION,
			type: "lane.deliver",
			deliveryId,
			incarnation,
			sessionId,
			expectedViewerPid,
			expectedFencingSeq,
			origin,
			text,
			deadlineMs,
		};
	}
	if (rec.type === "lane.deliver.cancel") {
		const deliveryId = rec.deliveryId;
		const reason = rec.reason;
		if (
			typeof deliveryId !== "string" ||
			!SAFE_REQUEST_ID_RE.test(deliveryId) ||
			typeof reason !== "string" ||
			reason.length === 0 ||
			reason.length > MAX_DELIVERY_REASON_CHARS ||
			hasControlChars(reason)
		) {
			return null;
		}
		return { v: REMOTE_LANE_PROTOCOL_VERSION, type: "lane.deliver.cancel", deliveryId, reason };
	}
	return null;
}
