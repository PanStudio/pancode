// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attach wire: what a second terminal attached to a running PanCode
 * session receives, and the few commands it may send back.
 *
 * Every message is one JSON object on one line, `{ v: 2, type, ... }`. The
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

/**
 * The client label PanVoice attaches with. Its `say` turns are answered in
 * Panos's voice register, as every `ask` is; `brief` is written for the ear
 * whoever asks.
 */
const ATTACH_VOICE_LABEL = "panvoice";
export type AttachRegister = "voice" | "text";

/** The register Panos answers a client's `say` or `ask` in. */
export function attachRegister(command: "say" | "ask", label: string | undefined): AttachRegister {
	return command === "ask" || label === ATTACH_VOICE_LABEL ? "voice" : "text";
}

/** observer watches; approver also answers the approval card; pair also speaks into the session. */
export const ATTACH_ROLES = ["observer", "approver", "pair"] as const;
export type AttachRole = (typeof ATTACH_ROLES)[number];

export const ATTACH_CEILING = { observe: "observer", approve: "approver", pair: "pair" } as const;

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
		case "control.reclaim":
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
	"control.stop",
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

/** The commands `role` may send, in a stable order. */
export function attachRoleCommands(role: AttachRole): AttachCommandType[] {
	return COMMAND_ORDER.filter((command) => attachRoleAllows(role, command));
}

/** One transcript block as a client sees it, the shape the session's transcript export lays out. */
export type AttachBlock =
	/** `heading` says where a message came from that is not the person's own request; absent, it is theirs. */
	| { kind: "request"; text: string; heading?: string }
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

/** One question's answer inside a `reply` command; maps 1:1 onto AskUserAnswer.options and value. */
export interface AttachQuestionAnswer {
	options?: ReadonlyArray<string>;
	text?: string;
}

/** One spoken push alert from Panos to the operator, delivered to approver and pair clients. */
export interface AttachPage {
	pageId: string;
	text: string;
	urgency: AttachPageUrgency;
	ts: number;
	expiresAt: number;
	runId?: string;
}

export interface AttachActiveTool {
	tool: string;
	startedAt: number;
	lastOutputAt: number | null;
	bytes: number | null;
	others: number;
}

export interface AttachMailTaskDetail {
	taskId: string;
	title: string;
	state: string;
	assigner: string;
	assignee: string;
	dependsOn: string[];
	deadlineAt?: string;
	note?: string;
	assignmentNote?: string;
	acceptance?: string;
	role?: string;
	updatedAt: string;
}

export interface AttachPlanTaskDetail {
	id?: string;
	title: string;
	status: string;
	origin?: string;
	reason: string | null;
}

export interface AttachOperatorTaskDetail {
	id?: string;
	title: string;
	status: string;
	blockedReason?: string | null;
	evidence?: string | null;
	expectedOutputs?: string[];
	verificationChecks?: number;
}

export interface AttachTasks {
	assigned?: AttachMailTaskDetail[];
	held?: AttachMailTaskDetail[];
	activeTool?: AttachActiveTool | null;
	plan?: { title: string; tasks: AttachPlanTaskDetail[] } | null;
	operatorTasks?: AttachOperatorTaskDetail[];
}

export interface AttachStatus {
	/** The agent status machine's phase (`idle`, `streaming`, `tool_blocked`, ...). */
	phase: string;
	/** Active turn id when running, or null between turns. */
	turnId?: string | null;
	/** Active branch leaf turn id on the ledger, or null when none yet. */
	leafTurnId?: string | null;
	/** Structured task and active-tool details when available. */
	tasks?: AttachTasks;
}

export interface AttachPresenceEntry {
	clientId: string;
	linkId?: string;
	role: AttachRole;
	label?: string;
}

/**
 * What a hello (and a role change) tells the client: the commands its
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

/** The live kinds forwarded to every client, named exactly as `_pancode/event` names them. */
const ATTACH_EVENT_KINDS = ["run.completed", "run.failed", "job.changed"] as const;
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
 * An event without its version; the host stamps `v: ATTACH_PROTOCOL_VERSION` on the
 * way out. `replay` and `block` carry the transcript; the rest are state.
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
	| { type: "brief"; text: string; tasks?: AttachTasks }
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
				| "control.reclaim"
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
export type AttachServerEvent = { v: typeof ATTACH_PROTOCOL_VERSION } & AttachEventBody;

/** Live events the host session publishes to every attached client. */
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

/**
 * Commands a client sends. Nothing else is accepted. Includes `ask` (a side
 * question that never enters the transcript; approver and pair), `talk` (the
 * operator's words to the comms manager, which answers beside the main loop or
 * steers it; approver and pair) and `talk.cancel` (stops that reply; a finished
 * or unknown id is ignored), `reply` (answers an open `ask_user` question;
 * approver and pair), `page.ack` (acknowledges a pending `page`; approver and
 * pair), `interrupt` (the terminal's interrupt, refused where it refuses; pair)
 * and `brief` (a short spoken status; every role).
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
	| { type: "control.reclaim"; cmdId?: string }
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

/** Parse one client line at attach protocol v2. Every failure is an answer, never a throw. */
export function parseAttachCommand(line: string): AttachParse<AttachCommand> {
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
	if (value.v !== ATTACH_PROTOCOL_VERSION)
		return fail("unsupported-version", `this host speaks attach protocol v${ATTACH_PROTOCOL_VERSION}`);
	return parseCommand(value, fail);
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
			if (!onlyKeys(value, ["cmdId"])) return malformed("unknown field");
			return { ok: true, value: { type: value.type, ...cmdExtra } };
		case "control.rescue":
			// Headless rescue was removed; refuse legacy callers explicitly without advertising the command.
			return fail("refused", "headless rescue is not supported");
		case "control.view":
		case "brief":
		case "bye":
			if (!onlyKeys(value, [])) return malformed("unknown field");
			return { ok: true, value: { type: value.type } };
		default:
			return fail(
				"unknown-type",
				"commands are hello, approve, deny, reply, page.ack, talk, talk.cancel, say, ask, interrupt, brief, control.view, control.handover, control.reclaim, control.stop and bye",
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
			return {
				kind: "request",
				text: clip(block.text.replace(LEADING_REMINDERS, "")),
				...(block.heading === undefined ? {} : { heading: clip(block.heading) }),
			};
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

const ATTACH_TASKS_MAX_BYTES = 512 * 1024;
const ATTACH_TASK_ID_MAX = 128;
const ATTACH_TASK_TITLE_MAX = 256;
const ATTACH_TASK_SHORT_TEXT_MAX = 1_024;
const ATTACH_TASK_NOTE_MAX = 4_000;
const ATTACH_TASK_DATE_MAX = 64;
const ATTACH_TASK_DEPENDS_MAX = 16;
const ATTACH_TASK_OUTPUTS_MAX = 16;
const ATTACH_TASK_MAIL_ROWS_MAX = 128;
const ATTACH_TASK_BOARD_ROWS_MAX = 100;

const ATTACH_TASKS_KEYS: ReadonlySet<string> = new Set(["assigned", "held", "activeTool", "plan", "operatorTasks"]);
const ATTACH_ACTIVE_TOOL_KEYS: ReadonlySet<string> = new Set(["tool", "startedAt", "lastOutputAt", "bytes", "others"]);
const ATTACH_MAIL_TASK_KEYS: ReadonlySet<string> = new Set([
	"taskId",
	"title",
	"state",
	"assigner",
	"assignee",
	"dependsOn",
	"deadlineAt",
	"note",
	"assignmentNote",
	"acceptance",
	"role",
	"updatedAt",
]);
const ATTACH_PLAN_KEYS: ReadonlySet<string> = new Set(["title", "tasks"]);
const ATTACH_PLAN_TASK_KEYS: ReadonlySet<string> = new Set(["id", "title", "status", "origin", "reason"]);
const ATTACH_OPERATOR_TASK_KEYS: ReadonlySet<string> = new Set([
	"id",
	"title",
	"status",
	"blockedReason",
	"evidence",
	"expectedOutputs",
	"verificationChecks",
]);

function hasOnlyAllowedKeys(record: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
	for (const key of Object.keys(record)) {
		if (!allowed.has(key)) return false;
	}
	return true;
}

function clipTaskText(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

function sanitizeActiveTool(tool: AttachActiveTool | null | undefined): AttachActiveTool | null {
	if (tool == null) return null;
	if (typeof tool.tool !== "string" || tool.tool.trim().length === 0) return null;
	if (typeof tool.startedAt !== "number" || !Number.isSafeInteger(tool.startedAt) || tool.startedAt <= 0) return null;
	if (typeof tool.others !== "number" || !Number.isSafeInteger(tool.others) || tool.others < 0) return null;
	let bytes: number | null = null;
	let lastOutputAt: number | null = null;
	if (tool.bytes !== null) {
		if (typeof tool.bytes !== "number" || !Number.isSafeInteger(tool.bytes) || tool.bytes < 0) return null;
		bytes = tool.bytes;
		if (bytes > 0) {
			if (
				typeof tool.lastOutputAt !== "number" ||
				!Number.isSafeInteger(tool.lastOutputAt) ||
				tool.lastOutputAt < tool.startedAt
			)
				return null;
			lastOutputAt = tool.lastOutputAt;
		}
	}
	return {
		tool: clipTaskText(tool.tool.trim(), ATTACH_TASK_ID_MAX),
		startedAt: tool.startedAt,
		lastOutputAt,
		bytes,
		others: tool.others,
	};
}

function sanitizeMailTasks(rows: ReadonlyArray<AttachMailTaskDetail> | undefined): AttachMailTaskDetail[] | undefined {
	if (rows === undefined || rows.length === 0) return undefined;
	const out: AttachMailTaskDetail[] = [];
	for (const row of rows) {
		if (out.length >= ATTACH_TASK_MAIL_ROWS_MAX) break;
		const taskId = clipTaskText(row.taskId, ATTACH_TASK_ID_MAX);
		const title = clipTaskText(row.title, ATTACH_TASK_TITLE_MAX);
		const state = clipTaskText(row.state, ATTACH_TASK_ID_MAX);
		const assigner = clipTaskText(row.assigner, ATTACH_TASK_ID_MAX);
		const assignee = clipTaskText(row.assignee, ATTACH_TASK_ID_MAX);
		const updatedAt = clipTaskText(row.updatedAt, ATTACH_TASK_DATE_MAX);
		if (!taskId || !title || !state || !assigner || !assignee || !updatedAt) continue;
		const dependsOn: string[] = [];
		for (const dep of row.dependsOn) {
			if (dependsOn.length >= ATTACH_TASK_DEPENDS_MAX) break;
			const clipped = clipTaskText(dep, ATTACH_TASK_ID_MAX);
			if (clipped.length > 0) dependsOn.push(clipped);
		}
		const deadlineAt =
			row.deadlineAt !== undefined && row.deadlineAt.length > 0
				? clipTaskText(row.deadlineAt, ATTACH_TASK_DATE_MAX)
				: undefined;
		const note = row.note !== undefined ? clipTaskText(row.note, ATTACH_TASK_NOTE_MAX) : undefined;
		const assignmentNote =
			row.assignmentNote !== undefined ? clipTaskText(row.assignmentNote, ATTACH_TASK_NOTE_MAX) : undefined;
		const acceptance =
			row.acceptance !== undefined ? clipTaskText(row.acceptance, ATTACH_TASK_SHORT_TEXT_MAX) : undefined;
		const role = row.role !== undefined && row.role.length > 0 ? clipTaskText(row.role, ATTACH_TASK_ID_MAX) : undefined;
		out.push({
			taskId,
			title,
			state,
			assigner,
			assignee,
			dependsOn,
			...(deadlineAt !== undefined ? { deadlineAt } : {}),
			...(note !== undefined ? { note } : {}),
			...(assignmentNote !== undefined ? { assignmentNote } : {}),
			...(acceptance !== undefined ? { acceptance } : {}),
			...(role !== undefined ? { role } : {}),
			updatedAt,
		});
	}
	return out.length > 0 ? out : undefined;
}

function sanitizePlan(
	plan: { title: string; tasks: ReadonlyArray<AttachPlanTaskDetail> } | null | undefined,
): { title: string; tasks: AttachPlanTaskDetail[] } | undefined {
	if (plan == null) return undefined;
	const title = clipTaskText(plan.title, ATTACH_TASK_TITLE_MAX);
	const tasks: AttachPlanTaskDetail[] = [];
	for (const task of plan.tasks) {
		if (tasks.length >= ATTACH_TASK_BOARD_ROWS_MAX) break;
		const status = clipTaskText(task.status, ATTACH_TASK_ID_MAX);
		if (!status) continue;
		const id = task.id !== undefined && task.id.length > 0 ? clipTaskText(task.id, ATTACH_TASK_ID_MAX) : undefined;
		const origin =
			task.origin !== undefined && task.origin.length > 0 ? clipTaskText(task.origin, ATTACH_TASK_ID_MAX) : undefined;
		const reason = task.reason === null ? null : clipTaskText(task.reason, ATTACH_TASK_SHORT_TEXT_MAX);
		tasks.push({
			...(id !== undefined ? { id } : {}),
			title: clipTaskText(task.title, ATTACH_TASK_TITLE_MAX),
			status,
			...(origin !== undefined ? { origin } : {}),
			reason,
		});
	}
	if (tasks.length === 0 && title.trim().length === 0) return undefined;
	return { title, tasks };
}

function sanitizeOperatorTasks(
	rows: ReadonlyArray<AttachOperatorTaskDetail> | undefined,
): AttachOperatorTaskDetail[] | undefined {
	if (rows === undefined || rows.length === 0) return undefined;
	const out: AttachOperatorTaskDetail[] = [];
	for (const task of rows) {
		if (out.length >= ATTACH_TASK_BOARD_ROWS_MAX) break;
		const status = clipTaskText(task.status, ATTACH_TASK_ID_MAX);
		if (!status) continue;
		const id = task.id !== undefined && task.id.length > 0 ? clipTaskText(task.id, ATTACH_TASK_ID_MAX) : undefined;
		const blockedReason =
			task.blockedReason === undefined
				? undefined
				: task.blockedReason === null
					? null
					: clipTaskText(task.blockedReason, ATTACH_TASK_SHORT_TEXT_MAX);
		const evidence =
			task.evidence === undefined
				? undefined
				: task.evidence === null
					? null
					: clipTaskText(task.evidence, ATTACH_TASK_SHORT_TEXT_MAX);
		const expectedOutputs =
			task.expectedOutputs === undefined
				? undefined
				: task.expectedOutputs
						.slice(0, ATTACH_TASK_OUTPUTS_MAX)
						.map((entry) => clipTaskText(entry, ATTACH_TASK_SHORT_TEXT_MAX));
		const verificationChecks =
			typeof task.verificationChecks === "number" &&
			Number.isSafeInteger(task.verificationChecks) &&
			task.verificationChecks >= 0
				? task.verificationChecks
				: undefined;
		out.push({
			...(id !== undefined ? { id } : {}),
			title: clipTaskText(task.title, ATTACH_TASK_TITLE_MAX),
			status,
			...(blockedReason !== undefined ? { blockedReason } : {}),
			...(evidence !== undefined ? { evidence } : {}),
			...(expectedOutputs !== undefined ? { expectedOutputs } : {}),
			...(verificationChecks !== undefined ? { verificationChecks } : {}),
		});
	}
	return out.length > 0 ? out : undefined;
}

function trimAttachTasksToBudget(input: {
	assigned?: AttachMailTaskDetail[];
	held?: AttachMailTaskDetail[];
	activeTool?: AttachActiveTool;
	plan?: { title: string; tasks: AttachPlanTaskDetail[] };
	operatorTasks?: AttachOperatorTaskDetail[];
}): AttachTasks | null {
	let assigned = input.assigned;
	let held = input.held;
	const activeTool = input.activeTool;
	let plan = input.plan;
	let operatorTasks = input.operatorTasks;
	const build = (): AttachTasks => ({
		...(assigned !== undefined ? { assigned } : {}),
		...(held !== undefined ? { held } : {}),
		...(activeTool !== undefined ? { activeTool } : {}),
		...(plan !== undefined ? { plan } : {}),
		...(operatorTasks !== undefined ? { operatorTasks } : {}),
	});
	let current = build();
	while (Buffer.byteLength(JSON.stringify(current), "utf8") > ATTACH_TASKS_MAX_BYTES) {
		const lengths: Array<{ kind: "assigned" | "held" | "operatorTasks" | "plan"; len: number }> = [
			{ kind: "assigned", len: assigned?.length ?? 0 },
			{ kind: "held", len: held?.length ?? 0 },
			{ kind: "operatorTasks", len: operatorTasks?.length ?? 0 },
			{ kind: "plan", len: plan?.tasks.length ?? 0 },
		];
		lengths.sort((a, b) => b.len - a.len);
		const largest = lengths[0];
		if (largest === undefined || largest.len === 0) break;
		const nextLen = Math.floor(largest.len / 2);
		if (largest.kind === "assigned") {
			assigned = nextLen === 0 ? undefined : assigned?.slice(0, nextLen);
		} else if (largest.kind === "held") {
			held = nextLen === 0 ? undefined : held?.slice(0, nextLen);
		} else if (largest.kind === "operatorTasks") {
			operatorTasks = nextLen === 0 ? undefined : operatorTasks?.slice(0, nextLen);
		} else if (plan !== undefined) {
			const nextTasks = plan.tasks.slice(0, nextLen);
			plan =
				nextTasks.length === 0 && plan.title.trim().length === 0 ? undefined : { title: plan.title, tasks: nextTasks };
		}
		current = build();
	}
	const hasAny =
		(assigned?.length ?? 0) > 0 ||
		(held?.length ?? 0) > 0 ||
		activeTool !== undefined ||
		plan !== undefined ||
		(operatorTasks?.length ?? 0) > 0;
	return hasAny ? current : null;
}

/** Bound, sanitize, and compact an `AttachTasks` snapshot so wire frames stay well below `ATTACH_SERVER_LINE_MAX_BYTES`. */
export function sanitizeAttachTasks(input: AttachTasks | null | undefined): AttachTasks | null {
	if (input == null) return null;
	const assigned = sanitizeMailTasks(input.assigned);
	const held = sanitizeMailTasks(input.held);
	const activeTool = sanitizeActiveTool(input.activeTool);
	const plan = sanitizePlan(input.plan);
	const operatorTasks = sanitizeOperatorTasks(input.operatorTasks);
	return trimAttachTasksToBudget({
		...(assigned !== undefined ? { assigned } : {}),
		...(held !== undefined ? { held } : {}),
		...(activeTool !== null ? { activeTool } : {}),
		...(plan !== undefined ? { plan } : {}),
		...(operatorTasks !== undefined ? { operatorTasks } : {}),
	});
}

/** Merge two optional `AttachTasks` views (overlay fields take precedence when populated) and sanitize the result. */
export function mergeAttachTasks(
	base: AttachTasks | null | undefined,
	overlay: AttachTasks | null | undefined,
): AttachTasks | null {
	if (base == null && overlay == null) return null;
	const assigned = overlay?.assigned !== undefined && overlay.assigned.length > 0 ? overlay.assigned : base?.assigned;
	const held = overlay?.held !== undefined && overlay.held.length > 0 ? overlay.held : base?.held;
	const activeTool = overlay?.activeTool != null ? overlay.activeTool : base?.activeTool;
	const plan = overlay?.plan != null ? overlay.plan : base?.plan;
	const operatorTasks =
		overlay?.operatorTasks !== undefined && overlay.operatorTasks.length > 0
			? overlay.operatorTasks
			: base?.operatorTasks;
	return sanitizeAttachTasks({
		...(assigned !== undefined ? { assigned } : {}),
		...(held !== undefined ? { held } : {}),
		...(activeTool !== undefined ? { activeTool } : {}),
		...(plan !== undefined ? { plan } : {}),
		...(operatorTasks !== undefined ? { operatorTasks } : {}),
	});
}

function isValidAttachActiveTool(value: unknown): value is AttachActiveTool {
	if (!isRecord(value) || !hasOnlyAllowedKeys(value, ATTACH_ACTIVE_TOOL_KEYS)) return false;
	if (typeof value.tool !== "string" || value.tool.length === 0 || value.tool.length > ATTACH_TASK_ID_MAX) return false;
	if (typeof value.startedAt !== "number" || !Number.isSafeInteger(value.startedAt) || value.startedAt <= 0)
		return false;
	if (typeof value.others !== "number" || !Number.isSafeInteger(value.others) || value.others < 0) return false;
	if (value.bytes === null) return value.lastOutputAt === null;
	if (typeof value.bytes !== "number" || !Number.isSafeInteger(value.bytes) || value.bytes < 0) return false;
	if (value.bytes === 0) return value.lastOutputAt === null;
	return (
		typeof value.lastOutputAt === "number" &&
		Number.isSafeInteger(value.lastOutputAt) &&
		value.lastOutputAt >= value.startedAt
	);
}

function isValidAttachMailTaskDetail(value: unknown): value is AttachMailTaskDetail {
	if (!isRecord(value) || !hasOnlyAllowedKeys(value, ATTACH_MAIL_TASK_KEYS)) return false;
	if (typeof value.taskId !== "string" || value.taskId.length === 0 || value.taskId.length > ATTACH_TASK_ID_MAX)
		return false;
	if (typeof value.title !== "string" || value.title.length === 0 || value.title.length > ATTACH_TASK_TITLE_MAX)
		return false;
	if (typeof value.state !== "string" || value.state.length === 0 || value.state.length > ATTACH_TASK_ID_MAX)
		return false;
	if (typeof value.assigner !== "string" || value.assigner.length === 0 || value.assigner.length > ATTACH_TASK_ID_MAX)
		return false;
	if (typeof value.assignee !== "string" || value.assignee.length === 0 || value.assignee.length > ATTACH_TASK_ID_MAX)
		return false;
	if (
		!Array.isArray(value.dependsOn) ||
		value.dependsOn.length > ATTACH_TASK_DEPENDS_MAX ||
		!value.dependsOn.every((dep) => typeof dep === "string" && dep.length > 0 && dep.length <= ATTACH_TASK_ID_MAX)
	)
		return false;
	if (
		value.deadlineAt !== undefined &&
		(typeof value.deadlineAt !== "string" ||
			value.deadlineAt.length === 0 ||
			value.deadlineAt.length > ATTACH_TASK_DATE_MAX)
	)
		return false;
	if (value.note !== undefined && (typeof value.note !== "string" || value.note.length > ATTACH_TASK_NOTE_MAX))
		return false;
	if (
		value.assignmentNote !== undefined &&
		(typeof value.assignmentNote !== "string" || value.assignmentNote.length > ATTACH_TASK_NOTE_MAX)
	)
		return false;
	if (
		value.acceptance !== undefined &&
		(typeof value.acceptance !== "string" || value.acceptance.length > ATTACH_TASK_SHORT_TEXT_MAX)
	)
		return false;
	if (
		value.role !== undefined &&
		(typeof value.role !== "string" || value.role.length === 0 || value.role.length > ATTACH_TASK_ID_MAX)
	)
		return false;
	if (
		typeof value.updatedAt !== "string" ||
		value.updatedAt.length === 0 ||
		value.updatedAt.length > ATTACH_TASK_DATE_MAX
	)
		return false;
	return true;
}

function isValidAttachPlanTaskDetail(value: unknown): value is AttachPlanTaskDetail {
	if (!isRecord(value) || !hasOnlyAllowedKeys(value, ATTACH_PLAN_TASK_KEYS)) return false;
	if (
		value.id !== undefined &&
		(typeof value.id !== "string" || value.id.length === 0 || value.id.length > ATTACH_TASK_ID_MAX)
	)
		return false;
	if (typeof value.title !== "string" || value.title.length > ATTACH_TASK_TITLE_MAX) return false;
	if (typeof value.status !== "string" || value.status.length === 0 || value.status.length > ATTACH_TASK_ID_MAX)
		return false;
	if (
		value.origin !== undefined &&
		(typeof value.origin !== "string" || value.origin.length === 0 || value.origin.length > ATTACH_TASK_ID_MAX)
	)
		return false;
	if (value.reason !== null && (typeof value.reason !== "string" || value.reason.length > ATTACH_TASK_SHORT_TEXT_MAX))
		return false;
	return true;
}

function isValidAttachOperatorTaskDetail(value: unknown): value is AttachOperatorTaskDetail {
	if (!isRecord(value) || !hasOnlyAllowedKeys(value, ATTACH_OPERATOR_TASK_KEYS)) return false;
	if (
		value.id !== undefined &&
		(typeof value.id !== "string" || value.id.length === 0 || value.id.length > ATTACH_TASK_ID_MAX)
	)
		return false;
	if (typeof value.title !== "string" || value.title.length > ATTACH_TASK_TITLE_MAX) return false;
	if (typeof value.status !== "string" || value.status.length === 0 || value.status.length > ATTACH_TASK_ID_MAX)
		return false;
	if (
		value.blockedReason !== undefined &&
		value.blockedReason !== null &&
		(typeof value.blockedReason !== "string" || value.blockedReason.length > ATTACH_TASK_SHORT_TEXT_MAX)
	)
		return false;
	if (
		value.evidence !== undefined &&
		value.evidence !== null &&
		(typeof value.evidence !== "string" || value.evidence.length > ATTACH_TASK_SHORT_TEXT_MAX)
	)
		return false;
	if (
		value.expectedOutputs !== undefined &&
		(!Array.isArray(value.expectedOutputs) ||
			value.expectedOutputs.length > ATTACH_TASK_OUTPUTS_MAX ||
			!value.expectedOutputs.every((item) => typeof item === "string" && item.length <= ATTACH_TASK_SHORT_TEXT_MAX))
	)
		return false;
	if (
		value.verificationChecks !== undefined &&
		(typeof value.verificationChecks !== "number" ||
			!Number.isSafeInteger(value.verificationChecks) ||
			value.verificationChecks < 0)
	)
		return false;
	return true;
}

function isValidAttachTasks(value: unknown): value is AttachTasks {
	if (!isRecord(value) || !hasOnlyAllowedKeys(value, ATTACH_TASKS_KEYS)) return false;
	if (
		value.assigned !== undefined &&
		(!Array.isArray(value.assigned) ||
			value.assigned.length > ATTACH_TASK_MAIL_ROWS_MAX ||
			!value.assigned.every(isValidAttachMailTaskDetail))
	)
		return false;
	if (
		value.held !== undefined &&
		(!Array.isArray(value.held) ||
			value.held.length > ATTACH_TASK_MAIL_ROWS_MAX ||
			!value.held.every(isValidAttachMailTaskDetail))
	)
		return false;
	if (value.activeTool !== undefined && value.activeTool !== null && !isValidAttachActiveTool(value.activeTool))
		return false;
	if (value.plan !== undefined && value.plan !== null) {
		if (!isRecord(value.plan) || !hasOnlyAllowedKeys(value.plan, ATTACH_PLAN_KEYS)) return false;
		if (typeof value.plan.title !== "string" || value.plan.title.length > ATTACH_TASK_TITLE_MAX) return false;
		if (
			!Array.isArray(value.plan.tasks) ||
			value.plan.tasks.length > ATTACH_TASK_BOARD_ROWS_MAX ||
			!value.plan.tasks.every(isValidAttachPlanTaskDetail)
		)
			return false;
	}
	if (
		value.operatorTasks !== undefined &&
		(!Array.isArray(value.operatorTasks) ||
			value.operatorTasks.length > ATTACH_TASK_BOARD_ROWS_MAX ||
			!value.operatorTasks.every(isValidAttachOperatorTaskDetail))
	)
		return false;
	return true;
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
	if (!isRecord(value) || value.v !== ATTACH_PROTOCOL_VERSION || typeof value.type !== "string") return null;
	if (!SERVER_TYPES.has(value.type)) return null;
	switch (value.type) {
		case "hello":
		case "role":
			if (!isAttachRole(value.role)) return null;
			break;
		case "control":
			if (!isRecord(value.control) || typeof value.control.sessionId !== "string" || typeof value.control.seq !== "number")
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
			if (value.status.tasks !== undefined && !isValidAttachTasks(value.status.tasks)) return null;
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
			if (value.tasks !== undefined && !isValidAttachTasks(value.tasks)) return null;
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
