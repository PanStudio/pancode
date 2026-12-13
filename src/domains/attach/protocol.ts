// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attach wire: what a second terminal attached to a running PanCode
 * session receives, and the few commands it may send back.
 *
 * Every message is one JSON object on one line, `{ v, type, ... }`. A client
 * speaks the version its hello carried, and the host answers it in that
 * version: a v1 client never receives a v2-only event or a hello manifest, and
 * may not send a v2-only command. The
 * protocol is pure data and knows nothing about how the bytes travel or who
 * opened the door; the transport and the consent source sit behind their own
 * interfaces in host.ts. Anything a client sends that is not exactly one of the
 * commands below is refused with a structured error and never reaches the host
 * session.
 *
 * Roles are ordered. A client asks for one at hello and holds the lower of what
 * it asked for and what the host's consent admits for it, so a client can never
 * talk itself above the host's ceiling and the host can never push a role onto
 * a client that asked for less.
 */

import { isRecord } from "../../core/type-guards.js";
import type { SessionControlDenialCode, SessionControlView } from "../../core/views/session-control.js";

export const ATTACH_PROTOCOL_VERSION = 2;
/** Every version this host speaks; the newest is {@link ATTACH_PROTOCOL_VERSION}. */
export type AttachProtocolVersion = 1 | 2;
const V2_COMMANDS: ReadonlySet<string> = new Set([
	"ask",
	"interrupt",
	"brief",
	"reply",
	"page.ack",
	"talk",
	"talk.cancel",
	"control.view",
	"control.handover",
	"control.eligibility",
	"control.reclaim",
	"control.rescue",
	"control.stop",
]);
const V2_EVENTS: ReadonlySet<string> = new Set([
	"answer",
	"brief",
	"control",
	"event",
	"question.open",
	"question.closed",
	"page",
	"talk.delta",
	"talk.done",
]);

/**
 * The client label PanVoice attaches with. Its `say` turns are answered in
 * Panos's voice register, as every `ask` is; `brief` is written for the ear
 * whoever asks.
 */
export const ATTACH_VOICE_LABEL = "panvoice";
export type AttachRegister = "voice" | "text";

/** The register Panos answers a client's `say` or `ask` in. */
export function attachRegister(command: "say" | "ask", label: string | undefined): AttachRegister {
	return command === "ask" || label === ATTACH_VOICE_LABEL ? "voice" : "text";
}

/** observer watches; approver also answers the approval card; pair also speaks into the session. */
export const ATTACH_ROLES = ["observer", "approver", "pair"] as const;
export type AttachRole = (typeof ATTACH_ROLES)[number];

const ROLE_RANK: Readonly<Record<AttachRole, number>> = { observer: 0, approver: 1, pair: 2 };

/** A client line larger than this is refused unread; a pair message's own bound is below it. */
export const ATTACH_CLIENT_LINE_MAX_BYTES = 16_384;
/** A pair message's and an ask's size limit, the same one a peer prompt has. */
const ATTACH_SAY_MAX_BYTES = 8_192;
/** A transcript block's text as sent to a client; the host transcript keeps the whole of it. */
const ATTACH_BLOCK_TEXT_MAX = 2_000;
const REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/u;

export const ATTACH_PAGE_URGENCIES = ["low", "normal", "high"] as const;
export type AttachPageUrgency = (typeof ATTACH_PAGE_URGENCIES)[number];
/** Spoken body limit for a page event, enforced on both the tool and the wire. */
export const ATTACH_PAGE_TEXT_MAX = 200;
/** Default lifetime of a page event (1 hour). */
export const ATTACH_PAGE_TTL_MS = 60 * 60 * 1_000;
/** Maximum unacked pages retained per session for replay after hello. */
export const ATTACH_PAGE_QUEUE_MAX = 10;

/** How a `talk` reply is written: `voice` for a spoken call, `text` for a typed reply read on a phone screen. */
const ATTACH_TALK_CHANNELS = ["voice", "text"] as const;
export type AttachTalkChannel = (typeof ATTACH_TALK_CHANNELS)[number];

function isAttachRole(value: unknown): value is AttachRole {
	return typeof value === "string" && (ATTACH_ROLES as readonly string[]).includes(value);
}

function isAttachPageUrgency(value: unknown): value is AttachPageUrgency {
	return typeof value === "string" && (ATTACH_PAGE_URGENCIES as readonly string[]).includes(value);
}

function isAttachTalkChannel(value: unknown): value is AttachTalkChannel {
	return typeof value === "string" && (ATTACH_TALK_CHANNELS as readonly string[]).includes(value);
}

/** The role a client holds: the lower of what it asked for and the host's ceiling; null when the host admits none. */
export function effectiveAttachRole(asked: AttachRole, ceiling: AttachRole | null): AttachRole | null {
	if (ceiling === null) return null;
	return ROLE_RANK[asked] <= ROLE_RANK[ceiling] ? asked : ceiling;
}

/** Whether `role` may send `command`. Hello, bye, brief and control commands are gated by host control. */
export function attachRoleAllows(role: AttachRole, command: AttachCommandType): boolean {
	switch (command) {
		case "hello":
		case "bye":
		case "brief":
		case "control.view":
		case "control.handover":
		case "control.eligibility":
		case "control.reclaim":
		case "control.rescue":
		case "control.stop":
			return true;
		case "approve":
		case "deny":
		case "reply":
		case "ask":
		case "page.ack":
		case "talk":
		case "talk.cancel":
			return ROLE_RANK[role] >= ROLE_RANK.approver;
		case "say":
		case "interrupt":
			return role === "pair";
	}
}

const COMMAND_ORDER: ReadonlyArray<AttachCommandType> = [
	"hello",
	"brief",
	"control.view",
	"control.handover",
	"control.reclaim",
	"control.rescue",
	"ask",
	"talk",
	"talk.cancel",
	"approve",
	"deny",
	"reply",
	"page.ack",
	"say",
	"interrupt",
	"bye",
];

/** The commands `role` may send at `version`, in a stable order. */
export function attachRoleCommands(role: AttachRole, version: AttachProtocolVersion): AttachCommandType[] {
	return COMMAND_ORDER.filter(
		(command) => (version >= 2 || !V2_COMMANDS.has(command)) && attachRoleAllows(role, command),
	);
}

/** One transcript block as a client sees it, the shape the session's transcript export lays out. */
export type AttachBlock =
	| { kind: "request"; text: string }
	| { kind: "response"; text: string; reasoning: boolean; model: string | null }
	| { kind: "tool"; name: string; args: string; viaGateway: boolean }
	| { kind: "result"; name: string; text: string; failed: boolean; viaGateway: boolean }
	| { kind: "note"; title: string; text: string };

/**
 * The approval card's facts as they may leave the host process: the sanitized
 * view the card renders from, never the call's raw arguments or mutation text.
 */
export interface AttachApprovalView {
	requestId: string;
	tool: string;
	actionClass: string;
	origin: { kind: "main" } | { kind: "worker"; agentId: string; runId: string };
	reason: string;
	target?: string;
	consequence?: string[];
	mutation?: { kind: "write" | "edit"; bytes: number; replacements: number; digest: string };
	operatorOnly?: boolean;
}

export interface AttachQuestionOption {
	label: string;
	description?: string;
}

/** One question inside an open `ask_user` round. */
export interface AttachQuestionItem {
	question: string;
	header?: string;
	options?: AttachQuestionOption[];
	allowFreeText: boolean;
	multiSelect?: boolean;
}

/**
 * An open `ask_user` round as it may leave the host process: one stable request
 * id and the questions the round asks.
 */
export interface AttachQuestionView {
	requestId: string;
	questions: AttachQuestionItem[];
	operatorOnly?: boolean;
}

/** Readonly input accepted at the host screen boundary before projecting to wire `AttachQuestionView`. */
export interface AttachQuestionViewInput {
	requestId: string;
	questions: ReadonlyArray<{
		question: string;
		header?: string;
		options?: ReadonlyArray<AttachQuestionOption>;
		allowFreeText: boolean;
		multiSelect?: boolean;
	}>;
	operatorOnly?: boolean;
}

/** One question's answer inside a v2 `reply` command; maps 1:1 onto AskUserAnswer.options and value. */
export interface AttachQuestionAnswer {
	options?: ReadonlyArray<string>;
	text?: string;
}

/** One spoken push alert from Panos to the operator, delivered to v2 approver and pair clients. */
export interface AttachPage {
	pageId: string;
	text: string;
	urgency: AttachPageUrgency;
	ts: number;
	expiresAt: number;
	runId?: string;
}

export interface AttachStatus {
	/** The agent status machine's phase (`idle`, `streaming`, `tool_blocked`, ...). */
	phase: string;
	/** Active turn id when running, or null between turns (v2). */
	turnId?: string | null;
	/** Active branch leaf turn id on the ledger, or null when none yet (v2). */
	leafTurnId?: string | null;
}

export interface AttachPresenceEntry {
	clientId: string;
	linkId?: string;
	role: AttachRole;
	label?: string;
}

/**
 * What a v2 hello (and a v2 role change) tells the client: the commands its
 * role may send now, and how a voice front-agent speaks for Panos in this
 * session. The client needs nothing else about PanCode to drive it.
 */
export interface AttachManifest {
	commands: AttachCommandType[];
	instruction: string;
}

/** An `ask` answer: the ACP side question's projection, bounded and redacted the same way. */
export type AttachAnswer =
	| { status: "answered" | "aborted"; text: string; truncated: boolean }
	| { status: "refused" | "failed"; reason: string };

/** The live kinds forwarded to every v2 client, named exactly as `_pancode/event` names them. */
export const ATTACH_EVENT_KINDS = ["run.completed", "run.failed", "job.changed"] as const;
export type AttachEventKind = (typeof ATTACH_EVENT_KINDS)[number];

export type AttachErrorCode =
	| "malformed"
	| "unsupported-version"
	| "unknown-type"
	| "not-ready"
	| "already-ready"
	| "forbidden"
	| "not-admitted"
	| "stale"
	| "refused"
	| "internal";

/**
 * How one `talk` ended, as `talk.done` carries it. `text` is the whole reply and is authoritative: the `talk.delta`
 * texts of that id joined by single spaces, so it is empty for a talk cancelled before its first delta. `steered`
 * means the comms manager handed an instruction to the main loop as a pair `say` would; `turnId` is the session turn
 * that took it, the one it started or the running one it steered. A `talk.cancel` ends the talk with what was streamed
 * and the action as it stood, so a steer already handed over stays `steered`.
 */
export type AttachTalkOutcome =
	| { text: string; action: "answered" }
	| { text: string; action: "steered"; turnId: string };

/**
 * An event without its version; the host stamps each client's own `v` on the
 * way out. `replay` and `block` carry the transcript; the rest are state.
 * v2 only: `manifest` on hello and role, `question.open`, `question.closed`,
 * `page`, `talk.delta`, `talk.done`, `answer`, `brief` and `event`.
 * Every `talk` ends with exactly one terminal event, a `talk.done` or an `error` carrying the talk's `id`; nothing
 * more is sent for that id after it.
 */
export type AttachEventBody =
	| {
			type: "hello";
			clientId: string;
			linkId?: string;
			sessionId: string | null;
			role: AttachRole;
			manifest?: AttachManifest;
	  }
	| { type: "role"; role: AttachRole; manifest?: AttachManifest }
	| { type: "control"; control: SessionControlView }
	| { type: "presence"; clients: AttachPresenceEntry[] }
	| { type: "replay"; blocks: AttachBlock[]; omitted: number; keys?: string[] }
	| { type: "block"; block: AttachBlock; key?: string }
	| { type: "status"; status: AttachStatus }
	| { type: "approval.open"; request: AttachApprovalView }
	| { type: "approval.closed"; requestId: string; status: "granted" | "denied" | "expired"; decidedBy?: string }
	| { type: "question.open"; request: AttachQuestionView }
	| { type: "question.closed"; requestId: string; status: "answered" | "cancelled" | "expired"; answeredBy?: string }
	| ({ type: "page" } & AttachPage)
	/** One completed clause or sentence, trimmed; a client joins the deltas of an id with single spaces. */
	| { type: "talk.delta"; id: string; text: string }
	| ({ type: "talk.done"; id: string } & AttachTalkOutcome)
	| ({ type: "answer" } & AttachAnswer)
	| { type: "brief"; text: string }
	/** `payload` is the one `_pancode/event` carries for that kind. */
	| { type: "event"; kind: AttachEventKind; payload: Readonly<Record<string, unknown>> }
	| {
			type: "ok";
			command:
				| "approve"
				| "deny"
				| "reply"
				| "say"
				| "interrupt"
				| "control.handover"
				| "control.eligibility"
				| "control.reclaim"
				| "control.rescue"
				| "control.stop";
			detail: string;
			requestId?: string;
			cmdId?: string;
	  }
	| {
			type: "error";
			code: AttachErrorCode;
			denialCode?: SessionControlDenialCode;
			message: string;
			command?: string;
			id?: string;
			cmdId?: string;
	  }
	| { type: "bye"; reason: string };

/** Events the host sends, as they travel. */
export type AttachServerEvent = { v: AttachProtocolVersion } & AttachEventBody;

/** Live events the host session publishes to every attached client; `question.*` and `event` reach v2 clients only. */
export type AttachLiveEvent = Extract<
	AttachEventBody,
	{
		type:
			| "replay"
			| "block"
			| "status"
			| "approval.open"
			| "approval.closed"
			| "question.open"
			| "question.closed"
			| "event";
	}
>;

/** Whether a client at `version` receives an event of this type. */
export function attachEventReaches(type: AttachEventBody["type"], version: AttachProtocolVersion): boolean {
	return version >= 2 || !V2_EVENTS.has(type);
}

/**
 * Commands a client sends. Nothing else is accepted. v2 adds `ask` (a side
 * question that never enters the transcript; approver and pair), `talk` (the
 * operator's words to the comms manager, which answers beside the main loop or
 * steers it; approver and pair) and `talk.cancel` (stops that reply; a finished
 * or unknown id is ignored), `reply` (answers an open
 * `ask_user` question; approver and pair), `page.ack` (acknowledges a pending
 * `page`; approver and pair), `interrupt` (the terminal's interrupt, refused
 * where it refuses; pair) and `brief` (a short spoken status; every role).
 */
export type AttachCommand =
	| { type: "hello"; role: AttachRole; label?: string }
	| { type: "approve"; requestId: string; grantId?: string; cmdId?: string }
	| { type: "deny"; requestId: string; grantId?: string; cmdId?: string }
	| { type: "reply"; requestId: string; answers: ReadonlyArray<AttachQuestionAnswer>; grantId?: string; cmdId?: string }
	| { type: "page.ack"; pageId: string }
	| { type: "talk"; id: string; text: string; channel: AttachTalkChannel; grantId?: string }
	| { type: "talk.cancel"; id: string }
	| { type: "say"; text: string; grantId?: string; cmdId?: string }
	| { type: "ask"; question: string }
	| { type: "interrupt"; grantId?: string; cmdId?: string }
	| { type: "brief" }
	| { type: "control.view" }
	| { type: "control.handover"; targetLinkId: string; grantId?: string; cmdId?: string }
	| { type: "control.eligibility"; targetLinkId: string; inputEligible: boolean; grantId?: string; cmdId?: string }
	| { type: "control.reclaim"; cmdId?: string }
	| { type: "control.rescue"; cmdId?: string }
	| { type: "control.stop"; grantId?: string; reason?: string; cmdId?: string }
	| { type: "bye" };
export type AttachCommandType = AttachCommand["type"];

type AttachParse<T> = { ok: true; value: T } | { ok: false; code: AttachErrorCode; message: string };

/** A client-chosen name, for the host's notices: only the characters a pane id holds, bounded. */
function sanitizeLabel(value: string): string {
	return value.replace(/[^A-Za-z0-9_.:@%-]/g, "").slice(0, 32);
}

/**
 * Text that reads as a slash command (`/model x`, `/attach off`). A pair message is plain text for the model and is
 * never parsed as a command, so text shaped like one is refused instead of reaching the model looking like one. A
 * path such as `/tmp/x is full` is plain text.
 */
export function looksLikeSlashCommand(text: string): boolean {
	return /^\s*\/[A-Za-z][\w:-]*(?:\s|$)/u.test(text);
}

/** Non-empty, bounded, and free of control characters other than newline and tab. */
function validSayText(text: string): boolean {
	if (text.trim().length === 0 || Buffer.byteLength(text, "utf8") > ATTACH_SAY_MAX_BYTES) return false;
	for (const char of text) {
		const code = char.codePointAt(0) ?? 0;
		if ((code < 0x20 && code !== 0x0a && code !== 0x09) || code === 0x7f) return false;
	}
	return true;
}

function onlyKeys(record: Record<string, unknown>, allowed: ReadonlyArray<string>): boolean {
	return Object.keys(record).every((key) => key === "v" || key === "type" || allowed.includes(key));
}

/** Parse one client line, with the version it was sent at. Every failure is an answer, never a throw. */
export function parseAttachCommand(
	line: string,
): AttachParse<{ version: AttachProtocolVersion; command: AttachCommand }> {
	const fail = (code: AttachErrorCode, message: string): AttachParse<never> => ({ ok: false, code, message });
	if (Buffer.byteLength(line, "utf8") > ATTACH_CLIENT_LINE_MAX_BYTES)
		return fail("malformed", `a command line is at most ${ATTACH_CLIENT_LINE_MAX_BYTES} bytes`);
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return fail("malformed", "a command is one JSON object per line");
	}
	if (!isRecord(value)) return fail("malformed", "a command is one JSON object per line");
	const version = value.v;
	if (version !== 1 && version !== 2) return fail("unsupported-version", "this host speaks attach protocol v1 and v2");
	if (version < 2 && V2_COMMANDS.has(String(value.type)))
		return fail("unknown-type", `${String(value.type)} needs attach protocol v2; say hello with v: 2`);
	const command = parseCommand(value, fail);
	return command.ok ? { ok: true, value: { version, command: command.value } } : command;
}

function parseOptionalToken(
	value: Record<string, unknown>,
	key: "grantId" | "cmdId",
	malformed: (what: string) => AttachParse<never>,
): AttachParse<string | undefined> {
	const raw = value[key];
	if (raw === undefined) return { ok: true, value: undefined };
	if (typeof raw !== "string" || !REQUEST_ID.test(raw)) return malformed(`${key} must be a valid identifier`);
	return { ok: true, value: raw };
}

function parseCommand(
	value: Record<string, unknown>,
	fail: (code: AttachErrorCode, message: string) => AttachParse<never>,
): AttachParse<AttachCommand> {
	const malformed = (what: string) => fail("malformed", `${String(value.type)}: ${what}`);
	const cmdIdParsed = parseOptionalToken(value, "cmdId", malformed);
	if (!cmdIdParsed.ok) return cmdIdParsed;
	const grantIdParsed = parseOptionalToken(value, "grantId", malformed);
	if (!grantIdParsed.ok) return grantIdParsed;
	const extra = {
		...(grantIdParsed.value !== undefined ? { grantId: grantIdParsed.value } : {}),
		...(cmdIdParsed.value !== undefined ? { cmdId: cmdIdParsed.value } : {}),
	};
	const cmdExtra = cmdIdParsed.value !== undefined ? { cmdId: cmdIdParsed.value } : {};
	switch (value.type) {
		case "hello": {
			if (!onlyKeys(value, ["role", "label"])) return malformed("unknown field");
			if (!isAttachRole(value.role)) return malformed("role is observer, approver or pair");
			if (value.label !== undefined && typeof value.label !== "string") return malformed("label is a string");
			const label = typeof value.label === "string" ? sanitizeLabel(value.label) : "";
			return { ok: true, value: { type: "hello", role: value.role, ...(label.length > 0 ? { label } : {}) } };
		}
		case "approve":
		case "deny": {
			if (!onlyKeys(value, ["requestId", "grantId", "cmdId"])) return malformed("unknown field");
			if (typeof value.requestId !== "string" || !REQUEST_ID.test(value.requestId))
				return malformed("requestId names one pending approval");
			return { ok: true, value: { type: value.type, requestId: value.requestId, ...extra } };
		}
		case "reply": {
			if (!onlyKeys(value, ["requestId", "answers", "grantId", "cmdId"])) return malformed("unknown field");
			if (typeof value.requestId !== "string" || !REQUEST_ID.test(value.requestId))
				return malformed("requestId names one pending question round");
			if (!Array.isArray(value.answers) || value.answers.length === 0 || value.answers.length > 16)
				return malformed("answers is a non-empty array");
			const answers: AttachQuestionAnswer[] = [];
			for (const entry of value.answers) {
				if (!isRecord(entry)) return malformed("each answer is an object");
				if (!Object.keys(entry).every((key) => key === "options" || key === "text"))
					return malformed("unknown answer field");
				let options: string[] | undefined;
				if (entry.options !== undefined) {
					if (
						!Array.isArray(entry.options) ||
						entry.options.length === 0 ||
						!entry.options.every((label) => typeof label === "string" && validSayText(label))
					)
						return malformed(`options is a non-empty array of plain text labels of at most ${ATTACH_SAY_MAX_BYTES} bytes`);
					options = entry.options;
				}
				let text: string | undefined;
				if (entry.text !== undefined) {
					if (typeof entry.text !== "string" || !validSayText(entry.text))
						return malformed(`text is non-empty plain text of at most ${ATTACH_SAY_MAX_BYTES} bytes`);
					text = entry.text;
				}
				if (options === undefined && text === undefined) return malformed("each answer needs options or text");
				answers.push({
					...(options !== undefined ? { options } : {}),
					...(text !== undefined ? { text } : {}),
				});
			}
			return { ok: true, value: { type: "reply", requestId: value.requestId, answers, ...extra } };
		}
		case "page.ack": {
			if (!onlyKeys(value, ["pageId"])) return malformed("unknown field");
			if (typeof value.pageId !== "string" || !REQUEST_ID.test(value.pageId))
				return malformed("pageId names one pending page");
			return { ok: true, value: { type: "page.ack", pageId: value.pageId } };
		}
		case "talk": {
			if (!onlyKeys(value, ["id", "text", "channel", "grantId"])) return malformed("unknown field");
			if (typeof value.id !== "string" || !REQUEST_ID.test(value.id)) return malformed("id names this talk request");
			if (typeof value.text !== "string" || !validSayText(value.text))
				return malformed(`text is non-empty plain text of at most ${ATTACH_SAY_MAX_BYTES} bytes`);
			if (!isAttachTalkChannel(value.channel)) return malformed("channel is voice or text");
			return {
				ok: true,
				value: {
					type: "talk",
					id: value.id,
					text: value.text,
					channel: value.channel,
					...(grantIdParsed.value !== undefined ? { grantId: grantIdParsed.value } : {}),
				},
			};
		}
		case "talk.cancel": {
			if (!onlyKeys(value, ["id"])) return malformed("unknown field");
			if (typeof value.id !== "string" || !REQUEST_ID.test(value.id))
				return malformed("id names the talk request to cancel");
			return { ok: true, value: { type: "talk.cancel", id: value.id } };
		}
		case "say": {
			if (!onlyKeys(value, ["text", "grantId", "cmdId"])) return malformed("unknown field");
			if (typeof value.text !== "string" || !validSayText(value.text))
				return malformed(`text is non-empty plain text of at most ${ATTACH_SAY_MAX_BYTES} bytes`);
			if (looksLikeSlashCommand(value.text))
				return fail("refused", "slash commands stay with the host operator; a pair message is plain text");
			return { ok: true, value: { type: "say", text: value.text, ...extra } };
		}
		case "ask": {
			if (!onlyKeys(value, ["question"])) return malformed("unknown field");
			if (typeof value.question !== "string" || !validSayText(value.question))
				return malformed(`question is non-empty plain text of at most ${ATTACH_SAY_MAX_BYTES} bytes`);
			return { ok: true, value: { type: "ask", question: value.question } };
		}
		case "control.handover": {
			if (!onlyKeys(value, ["targetLinkId", "grantId", "cmdId"])) return malformed("unknown field");
			if (typeof value.targetLinkId !== "string" || !REQUEST_ID.test(value.targetLinkId))
				return malformed("targetLinkId names one live input-eligible target link");
			return { ok: true, value: { type: "control.handover", targetLinkId: value.targetLinkId, ...extra } };
		}
		case "control.eligibility": {
			if (!onlyKeys(value, ["targetLinkId", "inputEligible", "grantId", "cmdId"])) return malformed("unknown field");
			if (typeof value.targetLinkId !== "string" || !REQUEST_ID.test(value.targetLinkId))
				return malformed("targetLinkId names one live link");
			if (typeof value.inputEligible !== "boolean") return malformed("inputEligible is a boolean");
			return {
				ok: true,
				value: {
					type: "control.eligibility",
					targetLinkId: value.targetLinkId,
					inputEligible: value.inputEligible,
					...extra,
				},
			};
		}
		case "control.stop": {
			if (!onlyKeys(value, ["grantId", "reason", "cmdId"])) return malformed("unknown field");
			if (value.reason !== undefined && (typeof value.reason !== "string" || !validSayText(value.reason)))
				return malformed(`reason is non-empty plain text of at most ${ATTACH_SAY_MAX_BYTES} bytes`);
			return {
				ok: true,
				value: {
					type: "control.stop",
					...extra,
					...(typeof value.reason === "string" ? { reason: value.reason } : {}),
				},
			};
		}
		case "interrupt":
			if (!onlyKeys(value, ["grantId", "cmdId"])) return malformed("unknown field");
			return { ok: true, value: { type: "interrupt", ...extra } };
		case "control.reclaim":
		case "control.rescue":
			if (!onlyKeys(value, ["cmdId"])) return malformed("unknown field");
			return { ok: true, value: { type: value.type, ...cmdExtra } };
		case "control.view":
		case "brief":
		case "bye":
			if (!onlyKeys(value, [])) return malformed("unknown field");
			return { ok: true, value: { type: value.type } };
		default:
			return fail(
				"unknown-type",
				"commands are hello, approve, deny, reply, page.ack, talk, talk.cancel, say, ask, interrupt, brief, control.view, control.handover, control.eligibility, control.reclaim, control.rescue, control.stop and bye",
			);
	}
}

function clip(text: string): string {
	return text.length <= ATTACH_BLOCK_TEXT_MAX
		? text
		: `${text.slice(0, ATTACH_BLOCK_TEXT_MAX)}\n… ${text.length - ATTACH_BLOCK_TEXT_MAX} more characters`;
}

/** The host reminders a request opens with; the model reads them, an attached client reads the operator's words. */
const LEADING_REMINDERS = /^(?:<system-reminder>\n[\s\S]*?\n<\/system-reminder>(?:\n\n|$))+/u;

/** A transcript block bounded for the wire, stripped to its closed protocol fields. */
export function attachBlock(block: AttachBlock): AttachBlock {
	switch (block.kind) {
		case "tool":
			return { kind: "tool", name: block.name, args: clip(block.args), viaGateway: block.viaGateway };
		case "request":
			return { kind: "request", text: clip(block.text.replace(LEADING_REMINDERS, "")) };
		case "response":
			return { kind: "response", text: clip(block.text), reasoning: block.reasoning, model: block.model };
		case "result":
			return {
				kind: "result",
				name: block.name,
				text: clip(block.text),
				failed: block.failed,
				viaGateway: block.viaGateway,
			};
		case "note":
			return { kind: "note", title: block.title, text: clip(block.text) };
	}
}

/** The card's view reduced to the fields that may leave the host process. */
export function attachApprovalView(view: {
	requestId: string;
	tool: string;
	actionClass: string;
	origin: { kind: "main" } | { kind: "worker"; agentId: string; runId: string };
	reason: string;
	target?: string;
	consequence?: ReadonlyArray<string>;
	mutation?: { kind: "write" | "edit"; bytes: number; replacements: number; digest: string };
	operatorOnly?: boolean;
}): AttachApprovalView {
	const mutation = view.mutation;
	return {
		requestId: view.requestId,
		tool: view.tool,
		actionClass: view.actionClass,
		origin:
			view.origin.kind === "main"
				? { kind: "main" }
				: { kind: "worker", agentId: view.origin.agentId, runId: view.origin.runId },
		reason: view.reason,
		...(view.target !== undefined ? { target: view.target } : {}),
		...(view.consequence !== undefined ? { consequence: [...view.consequence] } : {}),
		...(mutation !== undefined
			? {
					mutation: {
						kind: mutation.kind,
						bytes: mutation.bytes,
						replacements: mutation.replacements,
						digest: mutation.digest,
					},
				}
			: {}),
		...(view.operatorOnly === true ? { operatorOnly: true } : {}),
	};
}

/** One open `ask_user` round reduced to the fields that may leave the host process. */
export function attachQuestionView(view: AttachQuestionViewInput): AttachQuestionView {
	return {
		requestId: view.requestId,
		...(view.operatorOnly === true ? { operatorOnly: true } : {}),
		questions: view.questions.map((item) => {
			const options = item.options?.length
				? item.options.map((o) => ({
						label: o.label,
						...(o.description !== undefined ? { description: clip(o.description) } : {}),
					}))
				: undefined;
			return {
				question: clip(item.question),
				...(item.header !== undefined ? { header: clip(item.header) } : {}),
				...(options !== undefined ? { options } : {}),
				allowFreeText: item.allowFreeText,
				...(item.multiSelect === true ? { multiSelect: true } : {}),
			};
		}),
	};
}

const SERVER_TYPES: ReadonlySet<string> = new Set([
	"hello",
	"role",
	"control",
	"presence",
	"replay",
	"block",
	"status",
	"approval.open",
	"approval.closed",
	"question.open",
	"question.closed",
	"page",
	"talk.delta",
	"talk.done",
	"answer",
	"brief",
	"event",
	"ok",
	"error",
	"bye",
]);

/** Parse one host line on the client side; null for anything this client does not understand. */
export function parseAttachEvent(line: string): AttachServerEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(line);
	} catch {
		return null;
	}
	if (!isRecord(value) || (value.v !== 1 && value.v !== 2) || typeof value.type !== "string") return null;
	if (!SERVER_TYPES.has(value.type)) return null;
	switch (value.type) {
		case "hello":
		case "role":
			if (!isAttachRole(value.role)) return null;
			break;
		case "control":
			if (
				value.v !== 2 ||
				!isRecord(value.control) ||
				typeof value.control.sessionId !== "string" ||
				typeof value.control.seq !== "number"
			)
				return null;
			break;
		case "replay":
			if (!Array.isArray(value.blocks)) return null;
			if (
				value.keys !== undefined &&
				(!Array.isArray(value.keys) ||
					value.keys.length !== value.blocks.length ||
					!value.keys.every((key) => typeof key === "string"))
			)
				return null;
			break;
		case "block":
			if (!isRecord(value.block)) return null;
			if (value.key !== undefined && typeof value.key !== "string") return null;
			break;
		case "status":
			if (!isRecord(value.status) || typeof value.status.phase !== "string") return null;
			break;
		case "approval.open": {
			const req = value.request;
			if (
				!isRecord(req) ||
				typeof req.requestId !== "string" ||
				req.requestId.length === 0 ||
				req.requestId.length > 128 ||
				typeof req.tool !== "string" ||
				req.tool.length === 0 ||
				req.tool.length > 128 ||
				typeof req.actionClass !== "string" ||
				req.actionClass.length === 0 ||
				req.actionClass.length > 128 ||
				typeof req.reason !== "string" ||
				!isRecord(req.origin) ||
				(req.origin.kind !== "main" &&
					(req.origin.kind !== "worker" ||
						typeof req.origin.agentId !== "string" ||
						typeof req.origin.runId !== "string")) ||
				(req.target !== undefined && typeof req.target !== "string") ||
				(req.consequence !== undefined &&
					(!Array.isArray(req.consequence) || !req.consequence.every((line) => typeof line === "string"))) ||
				(req.mutation !== undefined &&
					(!isRecord(req.mutation) ||
						(req.mutation.kind !== "write" && req.mutation.kind !== "edit") ||
						typeof req.mutation.bytes !== "number" ||
						!Number.isInteger(req.mutation.bytes) ||
						req.mutation.bytes < 0 ||
						typeof req.mutation.replacements !== "number" ||
						!Number.isInteger(req.mutation.replacements) ||
						req.mutation.replacements < 0 ||
						typeof req.mutation.digest !== "string"))
			)
				return null;
			break;
		}
		case "approval.closed":
			if (
				typeof value.requestId !== "string" ||
				value.requestId.length === 0 ||
				value.requestId.length > 128 ||
				(value.status !== "granted" && value.status !== "denied" && value.status !== "expired") ||
				(value.decidedBy !== undefined && typeof value.decidedBy !== "string")
			)
				return null;
			break;
		case "question.open":
			if (
				!isRecord(value.request) ||
				typeof value.request.requestId !== "string" ||
				!Array.isArray(value.request.questions) ||
				value.request.questions.length === 0 ||
				!value.request.questions.every(
					(item) =>
						isRecord(item) &&
						typeof item.question === "string" &&
						typeof item.allowFreeText === "boolean" &&
						(item.header === undefined || typeof item.header === "string") &&
						(item.multiSelect === undefined || typeof item.multiSelect === "boolean") &&
						(item.options === undefined ||
							(Array.isArray(item.options) &&
								item.options.every(
									(option) =>
										isRecord(option) &&
										typeof option.label === "string" &&
										(option.description === undefined || typeof option.description === "string"),
								))),
				)
			)
				return null;
			break;
		case "question.closed":
			if (
				typeof value.requestId !== "string" ||
				(value.status !== "answered" && value.status !== "cancelled" && value.status !== "expired") ||
				(value.answeredBy !== undefined && typeof value.answeredBy !== "string")
			)
				return null;
			break;
		case "page":
			if (
				value.v !== 2 ||
				typeof value.pageId !== "string" ||
				!REQUEST_ID.test(value.pageId) ||
				typeof value.text !== "string" ||
				value.text.trim().length === 0 ||
				value.text.length > ATTACH_PAGE_TEXT_MAX ||
				!isAttachPageUrgency(value.urgency) ||
				typeof value.ts !== "number" ||
				!Number.isFinite(value.ts) ||
				typeof value.expiresAt !== "number" ||
				!Number.isFinite(value.expiresAt) ||
				(value.runId !== undefined && (typeof value.runId !== "string" || value.runId.length === 0))
			)
				return null;
			break;
		case "talk.delta":
			if (
				value.v !== 2 ||
				typeof value.id !== "string" ||
				!REQUEST_ID.test(value.id) ||
				typeof value.text !== "string" ||
				value.text.length === 0 ||
				value.text !== value.text.trim()
			)
				return null;
			break;
		case "talk.done":
			if (
				value.v !== 2 ||
				typeof value.id !== "string" ||
				!REQUEST_ID.test(value.id) ||
				typeof value.text !== "string" ||
				(value.action === "answered"
					? value.turnId !== undefined
					: value.action !== "steered" || typeof value.turnId !== "string" || value.turnId.length === 0)
			)
				return null;
			break;
		case "brief":
			if (typeof value.text !== "string") return null;
			break;
		case "answer":
			if (
				value.status === "answered" || value.status === "aborted"
					? typeof value.text !== "string"
					: (value.status !== "refused" && value.status !== "failed") || typeof value.reason !== "string"
			)
				return null;
			break;
		case "event":
			if (typeof value.kind !== "string" || !isRecord(value.payload)) return null;
			break;
	}
	return value as unknown as AttachServerEvent;
}
