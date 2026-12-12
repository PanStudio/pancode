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
export const REMOTE_LANE_MAX_SEND_CHARS = 200;

const REMOTE_LANE_MAX_CWD_BYTES = 4096;
const REMOTE_LANE_MAX_TICKET_BYTES = 256;

const SAFE_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_HANDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const SAFE_DESTINATION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u;
const WINDOWS_ABS_PATH_RE = /^[A-Za-z]:[\\/]/u;
const VALID_OUTCOMES: ReadonlySet<PantermLaneOutcome> = new Set(["opened", "allowed", "denied", "failed"]);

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

export type RemoteLaneHostToLocalMessage = RemoteLaneBridgeReadyMessage | RemoteLaneRequestMessage;
export type RemoteLaneLocalToHostMessage = RemoteLaneResponseMessage | RemoteLaneInvalidateMessage;

export function isValidRemoteLaneHandle(handle: string): boolean {
	return SAFE_HANDLE_RE.test(handle);
}

export function isValidRemoteLaneTicket(ticket: string): boolean {
	return ticket.length === 0 || (Buffer.byteLength(ticket, "utf8") <= REMOTE_LANE_MAX_TICKET_BYTES && isSafeId(ticket));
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
			if (
				typeof rec.text !== "string" ||
				rec.text.length === 0 ||
				rec.text.length > REMOTE_LANE_MAX_SEND_CHARS ||
				rec.text.includes("\0")
			) {
				return null;
			}
			return { op: "send", handle: rec.handle, text: rec.text };
		}
		default:
			return null;
	}
}

export function parseRemoteLaneHostMessage(line: string): RemoteLaneHostToLocalMessage | null {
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
	return null;
}

export function parseRemoteLaneLocalMessage(line: string): RemoteLaneLocalToHostMessage | null {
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
	return null;
}
