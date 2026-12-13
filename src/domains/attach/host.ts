// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The host side of an attach: one hub per running session that admits
 * clients, hands each the stream its role may see, and routes the commands its
 * role may send to the session.
 *
 * Three things are deliberately not decided here, each behind its own
 * interface: how bytes travel (`AttachTransport`, which hands the hub one
 * `AttachConnection` per client), who may hold which role (`AttachConsent`,
 * the ceiling the host admits for a client), and what the session does with
 * an answer or a pair message (`AttachSessionPort`). The hub owns only the
 * rules every choice of those shares: the role a client holds is the lower of
 * what it asked for and the ceiling; a command its role does not allow is
 * refused before the session sees it; and every client action, admitted or
 * refused, is put in front of the host as a notice that names the client.
 *
 * Nothing a client sends can throw into the host: a parse failure, a refused
 * command and a session port that throws all end as an `error` event to that
 * client.
 */

import type {
	SessionControlLinkConfig,
	SessionControlMachine,
	SessionControlResult,
} from "../../core/session-control-machine.js";
import type { SessionControlDenialCode, SessionControlView } from "../../core/views/session-control.js";
import {
	ATTACH_PAGE_QUEUE_MAX,
	ATTACH_PAGE_TTL_MS,
	type AttachAnswer,
	type AttachApprovalView,
	type AttachBlock,
	type AttachCommand,
	type AttachErrorCode,
	type AttachEventBody,
	type AttachLiveEvent,
	type AttachPage,
	type AttachPresenceEntry,
	type AttachProtocolVersion,
	type AttachQuestionAnswer,
	type AttachQuestionView,
	type AttachRole,
	type AttachStatus,
	type AttachTalkChannel,
	type AttachTalkOutcome,
	attachBlock,
	attachEventReaches,
	attachRoleAllows,
	attachRoleCommands,
	effectiveAttachRole,
	parseAttachCommand,
} from "./protocol.js";

/** Blocks a joining client is replayed; older ones are counted, not sent. */
const REPLAY_TAIL = 200;
/** Refused or malformed commands a client may send before it is dropped. */
const REFUSAL_LIMIT = 8;
const NOTICE_TEXT_MAX = 120;

/** One attached client's byte stream, already split into lines by the transport. */
export interface AttachConnection {
	/** Send one line (no trailing newline). A throw is treated as the client gone. */
	send(line: string): void;
	close(): void;
}

/** What the transport calls for each line a client sends and when the client goes away. */
export interface AttachChannel {
	receive(line: string): void;
	disconnected(): void;
}

/** A listening transport. It opens when the host admits clients and closes when the host stops. */
export interface AttachTransport {
	listen(accept: (connection: AttachConnection) => AttachChannel): Promise<{ address: string; close(): void }>;
}

/** Who may hold which role. `ceiling` is read at hello and again whenever `subscribe` fires. */
interface AttachConsent {
	ceiling(clientId: string): AttachRole | null;
	subscribe(listener: () => void): () => void;
	/** Optional host-verified link rights override; never derived from a client-supplied label. */
	linkRights?(clientId: string, role: AttachRole): Partial<SessionControlLinkConfig>;
}

/** The client a session action is attributed to. */
export interface AttachActor {
	clientId: string;
	role: AttachRole;
	label?: string;
	linkId?: string;
	grantId?: string;
}

export type AttachApprovalOutcome = { status: "resolved" } | { status: "stale" };
export type AttachQuestionOutcome =
	| { status: "resolved"; answers: ReadonlyArray<string> }
	| { status: "stale" }
	| { status: "refused"; detail: string };
/** `turnId` is the session turn that took the text: the one it started, or the running one it steered. */
export type AttachSayOutcome =
	| { status: "accepted"; via: string; turnId?: string }
	| { status: "refused"; detail: string };

export interface AttachKeyedBlock {
	key: string;
	block: AttachBlock;
}

/** One synchronous, consistent snapshot of the session owner taken before a client joins live updates. */
export interface AttachSessionSnapshot {
	sessionId: string | null;
	blocks: ReadonlyArray<AttachKeyedBlock>;
	status: AttachStatus;
	pendingApprovals: ReadonlyArray<AttachApprovalView>;
	pendingQuestions: ReadonlyArray<AttachQuestionView>;
}

/** The running session, as the hub needs it. */
export interface AttachSessionPort {
	/**
	 * Take one synchronous snapshot of the owner (active branch with stable ledger keys, current turn/phase,
	 * sanitized currently pending approvals and questions), flushing any unsent live blocks to existing clients first.
	 */
	snapshot(): AttachSessionSnapshot;
	/** Approval cards waiting for an answer, the one on screen first. */
	pendingApprovals(): ReadonlyArray<AttachApprovalView>;
	/** Answer one card by id. A card already answered, or never shown, is stale. */
	resolveApproval(requestId: string, decision: "approve" | "deny", by: AttachActor): AttachApprovalOutcome;
	/** Open `ask_user` question rounds waiting for an answer, the active one first. */
	pendingQuestions?(): ReadonlyArray<AttachQuestionView>;
	/** Answer one open `ask_user` round by id (all-or-nothing). A round already answered or gone is stale. */
	answerQuestion?(
		requestId: string,
		answers: ReadonlyArray<AttachQuestionAnswer>,
		by: AttachActor,
	): AttachQuestionOutcome;
	/** Settles once the session took the text or declined it; a fresh turn settles at admission. */
	say(text: string, by: AttachActor): AttachSayOutcome | Promise<AttachSayOutcome>;
	/** A side question answered beside the session, never a turn or a transcript entry; `signal` ends it. */
	ask(question: string, by: AttachActor, signal: AbortSignal): Promise<AttachAnswer>;
	/**
	 * The comms manager's reply to the operator's words, beside the session. `delta` takes each completed clause;
	 * once `signal` aborts it takes none and the outcome is what was streamed. A reply that fails rejects.
	 */
	talk?(
		request: { text: string; channel: AttachTalkChannel },
		by: AttachActor,
		signal: AbortSignal,
		delta: (text: string) => void,
	): Promise<AttachTalkOutcome>;
	/** A client that may talk said hello: have the comms manager's prompt cached before its first words. */
	warmTalk?(): void;
	/** The terminal's interrupt of the running turn, refused where the terminal refuses it. */
	interrupt(by: AttachActor): AttachSayOutcome;
	/** A short status written for the ear. */
	brief(): string;
	/** How a voice front-agent speaks for Panos in this session (the v2 manifest's instruction). */
	instruction(): string;
	/** The first ack of a queued page; later acks of it never reach here. */
	onPageAcked?(page: AttachPage): void;
}

export type AttachPageRequest = Pick<AttachPage, "text" | "urgency" | "runId">;

export interface AttachPageReceipt {
	pageId: string;
	/** Clients that got the page live; at 0 it only waits in the queue for the next pair or approver. */
	deliveredTo: number;
}

interface AttachHostDeps {
	session: AttachSessionPort;
	consent: AttachConsent;
	/** Shared host control machine; when set, all input/decision/transfer actions enforce single-holder grants. */
	control?: SessionControlMachine;
	/** Invoked after an authorized holder executes `control.stop`. */
	onSessionStopped?: (reason?: string) => void;
	/** Put one line in front of the host operator. */
	notice(level: "info" | "warn", text: string): void;
	newClientId?: () => string;
	/** Epoch ms for page timestamps and expiry, which travel to another process. */
	now?: () => number;
}

export interface AttachHost {
	connect(connection: AttachConnection): AttachChannel;
	publish(event: AttachLiveEvent): void;
	/** Broadcast each connected v2 client's current scoped `control` view. */
	broadcastControl(): void;
	/** Explicitly grant or revoke input eligibility for one live link without widening the global role ceiling. */
	grantEligibility(
		linkId: string,
		inputEligible: boolean,
	): SessionControlResult<{ readonly control: SessionControlView }> | null;
	/** Send a page to every v2 pair or approver client and queue it until its first ack or its expiry. */
	page(request: AttachPageRequest): AttachPageReceipt;
	presence(): AttachPresenceEntry[];
	/** Whether a client that may `talk` is attached. */
	canTalk(): boolean;
	/** Drop every client with `reason`; the hub admits no one after this. */
	close(reason: string): void;
}

/** What `/attach` asks of the terminal that hosts a session. */
export interface AttachOperations {
	/** Admit clients up to `ceiling`, opening the socket if it is closed; null stops admitting and closes it. */
	admit(ceiling: AttachRole | null): Promise<{ level: "info" | "warn" | "error"; text: string }>;
	status(): string;
}

interface Client {
	id: string;
	linkId: string | null;
	explicitInputEligible: boolean | null;
	connection: AttachConnection;
	/** The version the client's hello was sent at; every event to it carries this `v`. */
	version: AttachProtocolVersion;
	asked: AttachRole | null;
	role: AttachRole | null;
	label?: string;
	refusals: number;
	gone: boolean;
	/** Ends the client's side question when it leaves. */
	asking: AbortController | null;
	/** The talk being answered; aborting it ends the reply as a `talk.cancel` does. */
	talking: { id: string; abort: AbortController } | null;
}

function denialToAttachError(code: SessionControlDenialCode): AttachErrorCode {
	if (code === "stale-request" || code === "stale-grant" || code === "stale-link") return "stale";
	if (
		code === "not-holder" ||
		code === "not-eligible" ||
		code === "not-owner" ||
		code === "not-authorized" ||
		code === "operator-only" ||
		code === "not-admitted"
	)
		return "forbidden";
	return "refused";
}

function attachLinkConfigFor(
	client: Pick<Client, "id" | "label" | "explicitInputEligible">,
	role: AttachRole,
	override?: Partial<SessionControlLinkConfig>,
	hostMode?: "interactive" | "headless" | "ended",
): SessionControlLinkConfig {
	const roleEligible = role === "pair";
	const roleApprove = role === "approver" || role === "pair";
	return {
		principalId: override?.principalId ?? `attach:${client.id}`,
		principalKind: override?.principalKind ?? "human",
		surface: override?.surface ?? "attach",
		...(client.label !== undefined ? { label: client.label } : {}),
		inputEligible: override?.inputEligible ?? client.explicitInputEligible ?? roleEligible,
		canApprove: override?.canApprove ?? roleApprove,
		canAnswerOperatorOnly: override?.canAnswerOperatorOnly ?? false,
		canRescueHeadless: override?.canRescueHeadless ?? roleEligible,
		// Only a pair client on a watched headless job can stop the rescued host; interactive hosts keep host-owner stop.
		canStop: override?.canStop ?? (hostMode === "headless" && roleEligible),
	};
}

function executeControlCommand(
	control: SessionControlMachine,
	client: Pick<Client, "id" | "linkId" | "label">,
	command: Extract<
		AttachCommand,
		{
			type:
				| "control.view"
				| "control.handover"
				| "control.eligibility"
				| "control.reclaim"
				| "control.rescue"
				| "control.stop";
		}
	>,
	callbacks: {
		sendControl: () => void;
		broadcastControl: () => void;
		grantEligibility: (
			linkId: string,
			inputEligible: boolean,
		) => SessionControlResult<{ readonly control: SessionControlView }> | null;
		onSessionStopped?: (reason?: string) => void;
		ok: (
			cmd: "control.handover" | "control.eligibility" | "control.reclaim" | "control.rescue" | "control.stop",
			detail: string,
			cmdId?: string,
		) => void;
		deny: (code: SessionControlDenialCode, message: string, cmd: string, cmdId?: string) => void;
		notice: (level: "info" | "warn", text: string) => void;
	},
): void {
	const cmdId = "cmdId" in command ? command.cmdId : undefined;
	if (client.linkId === null) {
		callbacks.deny("stale-link", "this link is not bound to host control", command.type, cmdId);
		return;
	}
	if (command.type === "control.view") {
		callbacks.sendControl();
		return;
	}
	if (command.type === "control.handover") {
		// Never substitute `control.grantFor` at delivery; the holder must present the grant it captured.
		const grantId = command.grantId;
		if (grantId === undefined) {
			const code: SessionControlDenialCode = control.grantFor(client.linkId) !== null ? "stale-grant" : "not-holder";
			callbacks.deny(code, "control.handover requires the holder's current grantId", command.type, cmdId);
			return;
		}
		const res = control.handoverControl({
			sessionId: control.sessionId,
			fromLinkId: client.linkId,
			grantId,
			toLinkId: command.targetLinkId,
		});
		if (!res.ok) {
			callbacks.deny(res.code, res.reason, command.type, cmdId);
			return;
		}
		callbacks.broadcastControl();
		callbacks.ok("control.handover", `handed input control to ${res.holderLinkId}`, cmdId);
		callbacks.notice("info", `${who(client)} handed input control to ${res.holderLinkId}`);
		return;
	}
	if (command.type === "control.eligibility") {
		const grantId = command.grantId;
		if (grantId === undefined) {
			const code: SessionControlDenialCode = control.grantFor(client.linkId) !== null ? "stale-grant" : "not-holder";
			callbacks.deny(code, "control.eligibility requires the holder's current grantId", command.type, cmdId);
			return;
		}
		const held = control.checkInputGrant({ sessionId: control.sessionId, linkId: client.linkId, grantId });
		if (!held.ok) {
			callbacks.deny(held.code, held.reason, command.type, cmdId);
			return;
		}
		const res = callbacks.grantEligibility(command.targetLinkId, command.inputEligible);
		if (res === null) {
			callbacks.deny("stale-link", `link ${command.targetLinkId} is not live`, command.type, cmdId);
			return;
		}
		if (!res.ok) {
			callbacks.deny(res.code, res.reason, command.type, cmdId);
			return;
		}
		callbacks.ok(
			"control.eligibility",
			`${command.inputEligible ? "granted" : "revoked"} eligibility for ${command.targetLinkId}`,
			cmdId,
		);
		return;
	}
	if (command.type === "control.stop") {
		const grantId = command.grantId;
		if (grantId === undefined) {
			const code: SessionControlDenialCode = control.grantFor(client.linkId) !== null ? "stale-grant" : "not-holder";
			callbacks.deny(code, "control.stop requires the holder's current grantId", command.type, cmdId);
			return;
		}
		const res = control.stopSession({
			sessionId: control.sessionId,
			linkId: client.linkId,
			grantId,
			...(command.reason !== undefined ? { reason: command.reason } : {}),
		});
		if (!res.ok) {
			callbacks.deny(res.code, res.reason, command.type, cmdId);
			return;
		}
		callbacks.broadcastControl();
		callbacks.ok("control.stop", `stopped session ${control.sessionId}`, cmdId);
		callbacks.notice("warn", `${who(client)} stopped session ${control.sessionId}`);
		callbacks.onSessionStopped?.(command.reason);
		return;
	}
	if (command.type === "control.reclaim") {
		const res = control.reclaimControl({ sessionId: control.sessionId, linkId: client.linkId });
		if (!res.ok) {
			callbacks.deny(res.code, res.reason, command.type, cmdId);
			return;
		}
		callbacks.broadcastControl();
		callbacks.ok("control.reclaim", "reclaimed input control", cmdId);
		callbacks.notice("info", `${who(client)} reclaimed input control`);
		return;
	}
	const res = control.rescueHeadless({ sessionId: control.sessionId, linkId: client.linkId });
	if (!res.ok) {
		callbacks.deny(res.code, res.reason, command.type, cmdId);
		return;
	}
	callbacks.broadcastControl();
	callbacks.ok("control.rescue", `rescued session ${control.sessionId}`, cmdId);
	callbacks.notice("warn", `${who(client)} rescued headless session ${control.sessionId}`);
}

/** How a host notice and a transcript row name an attached client: `attach c2 (apr)`. */
export function attachActorName(actor: Pick<AttachActor, "clientId" | "label">): string {
	return `attach ${actor.clientId}${actor.label !== undefined ? ` (${actor.label})` : ""}`;
}

function who(client: Pick<Client, "id" | "label">): string {
	return attachActorName({ clientId: client.id, ...(client.label !== undefined ? { label: client.label } : {}) });
}

function oneLine(text: string): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	return flat.length <= NOTICE_TEXT_MAX ? flat : `${flat.slice(0, NOTICE_TEXT_MAX - 1)}…`;
}

function encodeForClient(client: Pick<Client, "version">, event: AttachEventBody): AttachEventBody {
	if (client.version >= 2) return event;
	switch (event.type) {
		case "replay":
			return { type: "replay", blocks: event.blocks, omitted: event.omitted };
		case "block":
			return { type: "block", block: event.block };
		case "status":
			return { type: "status", status: { phase: event.status.phase } };
		default:
			return event;
	}
}

function handleApprovalCommand(
	deps: AttachHostDeps,
	client: Client,
	actor: AttachActor,
	command: Extract<AttachCommand, { type: "approve" | "deny" }>,
	send: (client: Client, event: AttachEventBody) => void,
	error: (
		client: Client,
		code: AttachErrorCode,
		message: string,
		command?: string,
		id?: string,
		denialCode?: SessionControlDenialCode,
		cmdId?: string,
	) => void,
): void {
	const card = deps.session.pendingApprovals().find((request) => request.requestId === command.requestId);
	if (deps.control !== undefined) {
		if (client.linkId === null || actor.grantId === undefined) {
			error(
				client,
				"forbidden",
				"only the current input holder with approval rights can decide approvals",
				command.type,
				undefined,
				"not-holder",
				command.cmdId,
			);
			return;
		}
		const check = deps.control.authorizeApproval({
			sessionId: deps.control.sessionId,
			linkId: client.linkId,
			grantId: actor.grantId,
			...(card?.operatorOnly === true ? { operatorOnly: true } : {}),
		});
		if (!check.ok) {
			error(client, denialToAttachError(check.code), check.reason, command.type, undefined, check.code, command.cmdId);
			return;
		}
	}
	const verb = command.type === "approve" ? "approved" : "denied";
	// Only a card the session lists as waiting can be answered; the port is the last word on whether it still is.
	const outcome =
		card === undefined
			? { status: "stale" as const }
			: deps.session.resolveApproval(command.requestId, command.type, actor);
	if (outcome.status === "stale" || card === undefined) {
		error(
			client,
			"stale",
			`request ${command.requestId} is not waiting for an answer`,
			command.type,
			undefined,
			"stale-request",
			command.cmdId,
		);
		deps.notice("info", `${who(client)} tried to answer request ${command.requestId}, which is not pending`);
		return;
	}
	send(client, {
		type: "ok",
		command: command.type,
		requestId: command.requestId,
		detail: verb,
		...(command.cmdId !== undefined ? { cmdId: command.cmdId } : {}),
	});
	const origin = card.origin.kind === "worker" ? `${card.origin.agentId}'s ` : "";
	deps.notice(
		command.type === "approve" ? "warn" : "info",
		`${who(client)} ${verb} ${origin}${card.tool} call (request ${card.requestId})`,
	);
}

function handleReplyCommand(
	deps: AttachHostDeps,
	client: Client,
	actor: AttachActor,
	command: Extract<AttachCommand, { type: "reply" }>,
	send: (client: Client, event: AttachEventBody) => void,
	error: (
		client: Client,
		code: AttachErrorCode,
		message: string,
		command?: string,
		id?: string,
		denialCode?: SessionControlDenialCode,
		cmdId?: string,
	) => void,
): void {
	const pending = deps.session.pendingQuestions?.().find((request) => request.requestId === command.requestId);
	if (deps.control !== undefined) {
		if (client.linkId === null || actor.grantId === undefined) {
			error(
				client,
				"forbidden",
				"only the current input holder can answer a pending question",
				"reply",
				undefined,
				"not-holder",
				command.cmdId,
			);
			return;
		}
		const check = deps.control.authorizeQuestionAnswer({
			sessionId: deps.control.sessionId,
			linkId: client.linkId,
			grantId: actor.grantId,
			...(pending?.operatorOnly === true ? { operatorOnly: true } : {}),
		});
		if (!check.ok) {
			error(client, denialToAttachError(check.code), check.reason, "reply", undefined, check.code, command.cmdId);
			return;
		}
	}
	const outcome: AttachQuestionOutcome =
		pending === undefined || deps.session.answerQuestion === undefined
			? { status: "stale" }
			: deps.session.answerQuestion(command.requestId, command.answers, actor);
	if (outcome.status === "stale") {
		error(
			client,
			"stale",
			`question ${command.requestId} is not waiting for an answer`,
			"reply",
			undefined,
			"stale-request",
			command.cmdId,
		);
		deps.notice("info", `${who(client)} tried to answer question ${command.requestId}, which is not pending`);
		return;
	}
	if (outcome.status === "refused") {
		error(client, "refused", outcome.detail, "reply", undefined, undefined, command.cmdId);
		deps.notice("info", `${who(client)} reply to question ${command.requestId} not taken: ${outcome.detail}`);
		return;
	}
	send(client, {
		type: "ok",
		command: "reply",
		requestId: command.requestId,
		detail: "answered",
		...(command.cmdId !== undefined ? { cmdId: command.cmdId } : {}),
	});
	deps.notice("info", `${who(client)} answered question ${command.requestId}: ${oneLine(outcome.answers.join(" | "))}`);
}

function handleAskCommand(
	deps: AttachHostDeps,
	client: Client,
	actor: AttachActor,
	question: string,
	send: (client: Client, event: AttachEventBody) => void,
	refuse: (client: Client, code: AttachErrorCode, message: string, command?: string, id?: string) => void,
): void {
	if (client.asking !== null) {
		refuse(client, "refused", "this client's side question is still being answered", "ask");
		return;
	}
	const abort = new AbortController();
	client.asking = abort;
	deps.notice("info", `${who(client)} asked: ${oneLine(question)}`);
	const answered = (answer: AttachAnswer): void => {
		if (client.asking === abort) client.asking = null;
		send(client, { type: "answer", ...answer });
	};
	deps.session
		.ask(question, actor, abort.signal)
		.then(answered, (thrown: unknown) =>
			answered({ status: "failed", reason: thrown instanceof Error ? thrown.message : String(thrown) }),
		);
}

function handleTalkCommand(
	deps: AttachHostDeps,
	client: Client,
	command: Extract<AttachCommand, { type: "talk" }>,
	send: (client: Client, event: AttachEventBody) => void,
	error: (
		client: Client,
		code: AttachErrorCode,
		message: string,
		command?: string,
		id?: string,
		denialCode?: SessionControlDenialCode,
	) => void,
	refuse: (client: Client, code: AttachErrorCode, message: string, command?: string, id?: string) => void,
): void {
	const { id } = command;
	if (deps.session.talk === undefined) {
		error(client, "refused", "this host has no comms manager; send say", "talk", id);
		return;
	}
	if (client.talking !== null) {
		if (client.talking.id === id) {
			// No id on this error: the talk it names is still being answered and ends with its own event.
			refuse(client, "refused", `talk ${id} is still being answered`, "talk");
		} else {
			refuse(client, "refused", "this client's talk is still being answered", "talk", id);
		}
		return;
	}
	const talking = { id, abort: new AbortController() };
	client.talking = talking;
	// Preserve caller-supplied grantId; never synthesize a fresh grant at delivery time.
	const capturedLinkId = client.linkId;
	const capturedGrantId = command.grantId ?? null;
	const actor: AttachActor = {
		clientId: client.id,
		// Read live at steer time so a demotion or drop while the reply streams cannot still steer.
		get role(): AttachRole {
			return client.gone || client.role === null ? "observer" : client.role;
		},
		...(client.label !== undefined ? { label: client.label } : {}),
		...(capturedLinkId !== null ? { linkId: capturedLinkId } : {}),
		...(capturedGrantId !== null ? { grantId: capturedGrantId } : {}),
	};
	deps.notice("info", `${who(client)} said on ${command.channel}: ${oneLine(command.text)}`);
	const clear = (): void => {
		if (client.talking === talking) client.talking = null;
	};
	deps.session
		.talk({ text: command.text, channel: command.channel }, actor, talking.abort.signal, (text) =>
			send(client, { type: "talk.delta", id, text }),
		)
		.then(
			(outcome) => {
				clear();
				send(client, { type: "talk.done", id, ...outcome });
			},
			(thrown: unknown) => {
				clear();
				error(client, "internal", thrown instanceof Error ? thrown.message : String(thrown), "talk", id);
			},
		);
}

function authorizeIncomingCommand(
	deps: AttachHostDeps,
	client: Client & { role: AttachRole },
	command: AttachCommand,
	talkId: string | undefined,
	cmdId: string | undefined,
	error: (
		client: Client,
		code: AttachErrorCode,
		message: string,
		command?: string,
		id?: string,
		denialCode?: SessionControlDenialCode,
		cmdId?: string,
	) => void,
): AttachActor | null {
	const suppliedGrantId = "grantId" in command ? command.grantId : undefined;
	const controlledInputAction =
		deps.control !== undefined &&
		client.linkId !== null &&
		(command.type === "say" || command.type === "interrupt" || command.type === "reply");
	const controlledDecisionAction =
		deps.control !== undefined && client.linkId !== null && (command.type === "approve" || command.type === "deny");
	// Never substitute `control.grantFor` at delivery when omitted; the caller must carry its captured grantId.
	const activeGrantId = suppliedGrantId ?? null;
	const grantValid =
		deps.control !== undefined && client.linkId !== null && activeGrantId !== null
			? deps.control.checkInputGrant({
					sessionId: deps.control.sessionId,
					linkId: client.linkId,
					grantId: activeGrantId,
				})
			: null;
	if (!attachRoleAllows(client.role, command.type) && !(controlledInputAction && grantValid?.ok === true)) {
		const isCurrentHolderWithoutToken =
			(controlledInputAction || controlledDecisionAction) &&
			suppliedGrantId === undefined &&
			deps.control !== undefined &&
			client.linkId !== null &&
			deps.control.grantFor(client.linkId) !== null;
		const denialCode: SessionControlDenialCode | undefined =
			controlledInputAction || controlledDecisionAction
				? grantValid !== null && !grantValid.ok
					? grantValid.code
					: isCurrentHolderWithoutToken
						? "stale-grant"
						: "not-holder"
				: undefined;
		const msg =
			(controlledInputAction || controlledDecisionAction) && grantValid !== null && !grantValid.ok
				? grantValid.reason
				: isCurrentHolderWithoutToken
					? `${command.type} requires the holder's current grantId`
					: `role ${client.role} cannot ${command.type}`;
		// Semantic action refusals never disconnect a watching client; protocol errors still use `refuse`.
		error(
			client,
			denialCode !== undefined ? denialToAttachError(denialCode) : "forbidden",
			msg,
			command.type,
			talkId,
			denialCode,
			cmdId,
		);
		const what =
			command.type === "approve" || command.type === "deny"
				? `${command.type} request ${command.requestId}`
				: command.type === "reply"
					? `answer question ${command.requestId}`
					: command.type === "say"
						? "send a message"
						: command.type;
		deps.notice("warn", `${who(client)} (${client.role}) tried to ${what}; refused`);
		return null;
	}
	if ((controlledInputAction || controlledDecisionAction) && (grantValid === null || !grantValid.ok)) {
		const isCurrentHolderWithoutToken =
			suppliedGrantId === undefined &&
			deps.control !== undefined &&
			client.linkId !== null &&
			deps.control.grantFor(client.linkId) !== null;
		const code: SessionControlDenialCode =
			grantValid !== null && !grantValid.ok ? grantValid.code : isCurrentHolderWithoutToken ? "stale-grant" : "not-holder";
		const reason =
			grantValid !== null && !grantValid.ok
				? grantValid.reason
				: isCurrentHolderWithoutToken
					? `${command.type} requires the holder's current grantId`
					: `only the current input holder can ${command.type}`;
		error(client, denialToAttachError(code), reason, command.type, talkId, code, cmdId);
		return null;
	}
	return {
		clientId: client.id,
		role: client.role,
		...(client.label !== undefined ? { label: client.label } : {}),
		...(client.linkId !== null ? { linkId: client.linkId } : {}),
		...(activeGrantId !== null ? { grantId: activeGrantId } : {}),
	};
}

export function createAttachHost(deps: AttachHostDeps): AttachHost {
	let sequence = 0;
	let pageSequence = 0;
	const newClientId = deps.newClientId ?? ((): string => `c${++sequence}`);
	const now = deps.now ?? Date.now;
	const clients = new Map<string, Client>();
	/** Unacked pages, oldest first. In memory only: attach does not outlive this process either. */
	let pendingPages: AttachPage[] = [];
	let closed = false;

	const boundedReplay = (
		blocks: ReadonlyArray<AttachBlock>,
		omitted: number,
		keys?: ReadonlyArray<string>,
	): Extract<AttachEventBody, { type: "replay" }> => {
		const start = Math.max(0, blocks.length - REPLAY_TAIL);
		return {
			type: "replay",
			blocks: blocks.slice(start).map(attachBlock),
			omitted: omitted + start,
			...(keys !== undefined ? { keys: keys.slice(start) } : {}),
		};
	};
	const send = (client: Client, event: AttachEventBody): void => {
		if (client.gone || !attachEventReaches(event.type, client.version)) return;
		try {
			client.connection.send(JSON.stringify({ v: client.version, ...encodeForClient(client, event) }));
		} catch {
			drop(client, null);
		}
	};
	const error = (
		client: Client,
		code: AttachErrorCode,
		message: string,
		command?: string,
		id?: string,
		denialCode?: SessionControlDenialCode,
		cmdId?: string,
	): void => {
		send(client, {
			type: "error",
			code,
			...(denialCode !== undefined ? { denialCode } : {}),
			message,
			...(command !== undefined ? { command } : {}),
			...(id !== undefined ? { id } : {}),
			...(cmdId !== undefined ? { cmdId } : {}),
		});
	};
	const canTalk = (): boolean =>
		[...clients.values()].some(
			(client) => client.role !== null && client.version >= 2 && attachRoleAllows(client.role, "talk"),
		);
	/** The unacked, unexpired pages: an expired page is never sent, replayed or acked. */
	const livePages = (): AttachPage[] => {
		pendingPages = pendingPages.filter((page) => page.expiresAt > now());
		return pendingPages;
	};
	const receivesPages = (client: Client): boolean =>
		!client.gone && client.version >= 2 && client.role !== null && attachRoleAllows(client.role, "page.ack");
	const replayPages = (client: Client): void => {
		if (receivesPages(client)) for (const page of livePages()) send(client, { type: "page", ...page });
	};
	const manifest = (client: Client, role: AttachRole) =>
		client.version >= 2
			? { manifest: { commands: attachRoleCommands(role, client.version), instruction: deps.session.instruction() } }
			: {};
	const presence = (): AttachPresenceEntry[] =>
		[...clients.values()].flatMap((client) =>
			client.role === null
				? []
				: [
						{
							clientId: client.id,
							...(client.linkId !== null ? { linkId: client.linkId } : {}),
							role: client.role,
							...(client.label !== undefined ? { label: client.label } : {}),
						},
					],
		);
	const broadcastPresence = (): void => {
		const event: AttachEventBody = { type: "presence", clients: presence() };
		for (const client of clients.values()) if (client.role !== null) send(client, event);
	};
	const sendControlTo = (client: Client): void => {
		if (deps.control === undefined || client.linkId === null || client.role === null) return;
		send(client, { type: "control", control: deps.control.controlView(client.linkId) });
	};
	const broadcastControl = (): void => {
		if (deps.control === undefined) return;
		for (const client of clients.values()) sendControlTo(client);
	};
	/** End one client. `reason` null means the client went away by itself; nothing is sent to it. */
	function drop(client: Client, reason: string | null): void {
		if (client.gone) return;
		if (reason !== null) send(client, { type: "bye", reason });
		client.gone = true;
		const lostLinkId = client.linkId;
		client.linkId = null;
		client.asking?.abort();
		client.talking?.abort.abort();
		clients.delete(client.id);
		if (deps.control !== undefined && lostLinkId !== null) {
			deps.control.loseLink({
				sessionId: deps.control.sessionId,
				linkId: lostLinkId,
				...(reason !== null ? { reason } : {}),
			});
		}
		try {
			client.connection.close();
		} catch {
			// The stream is already gone; there is nothing more to release.
		}
		if (client.role !== null) {
			deps.notice("info", `${who(client)} left${reason !== null ? `: ${reason}` : ""}`);
			broadcastControl();
			broadcastPresence();
		}
	}
	const refuse = (client: Client, code: AttachErrorCode, message: string, command?: string, id?: string): void => {
		error(client, code, message, command, id);
		client.refusals += 1;
		if (client.refusals >= REFUSAL_LIMIT) drop(client, "too many refused commands");
	};

	const hello = (client: Client, command: Extract<AttachCommand, { type: "hello" }>): void => {
		if (command.label !== undefined) client.label = command.label;
		const role = effectiveAttachRole(command.role, deps.consent.ceiling(client.id));
		if (role === null) {
			error(client, "not-admitted", "the host admits no attach clients right now", "hello");
			deps.notice("warn", `${who(client)} asked to attach as ${command.role}; refused, the host admits no clients`);
			drop(client, "not admitted");
			return;
		}
		// Take ONE synchronous snapshot before the client counts as attached: a port that publishes blocks it has not
		// sent yet does so to clients already here, and this client gets the exact snapshot once, then ordered live deltas.
		const snap = deps.session.snapshot();
		client.asked = command.role;
		client.role = role;
		if (deps.control !== undefined) {
			const linkCfg = attachLinkConfigFor(
				client,
				role,
				deps.consent.linkRights?.(client.id, role),
				deps.control.state().mode,
			);
			const admitted = deps.control.admitLink({ sessionId: deps.control.sessionId, ...linkCfg });
			if (!admitted.ok) {
				error(client, denialToAttachError(admitted.code), admitted.reason, "hello", undefined, admitted.code);
				drop(client, admitted.reason);
				return;
			}
			client.linkId = admitted.linkId;
		}
		send(client, {
			type: "hello",
			clientId: client.id,
			...(client.linkId !== null ? { linkId: client.linkId } : {}),
			sessionId: snap.sessionId,
			role,
			...manifest(client, role),
		});
		replayPages(client);
		send(
			client,
			boundedReplay(
				snap.blocks.map((item) => item.block),
				0,
				snap.blocks.map((item) => item.key),
			),
		);
		send(client, { type: "status", status: snap.status });
		for (const request of snap.pendingApprovals) send(client, { type: "approval.open", request });
		for (const request of snap.pendingQuestions) send(client, { type: "question.open", request });
		broadcastControl();
		const narrowed = role !== command.role ? ` (asked for ${command.role})` : "";
		deps.notice("info", `${who(client)} joined as ${role}${narrowed}`);
		broadcastPresence();
		if (canTalk()) deps.session.warmTalk?.();
	};

	const answer = (client: Client, actor: AttachActor, command: Extract<AttachCommand, { type: "approve" | "deny" }>) =>
		handleApprovalCommand(deps, client, actor, command, send, error);

	const reply = (client: Client, actor: AttachActor, command: Extract<AttachCommand, { type: "reply" }>) =>
		handleReplyCommand(deps, client, actor, command, send, error);

	const settle = (
		client: Client,
		command: "say" | "interrupt",
		outcome: AttachSayOutcome,
		done: (via: string) => string,
		cmdId?: string,
	): void => {
		if (outcome.status === "refused") {
			error(client, "refused", outcome.detail, command, undefined, undefined, cmdId);
			deps.notice("info", `${who(client)} ${command} not taken: ${outcome.detail}`);
			return;
		}
		send(client, { type: "ok", command, detail: outcome.via, ...(cmdId !== undefined ? { cmdId } : {}) });
		deps.notice(command === "interrupt" ? "warn" : "info", `${who(client)} ${done(outcome.via)}`);
	};

	const say = (client: Client, actor: AttachActor, text: string, cmdId?: string): void => {
		const settled = (outcome: AttachSayOutcome) =>
			settle(client, "say", outcome, (via) => `said (${via}): ${oneLine(text)}`, cmdId);
		const outcome = deps.session.say(text, actor);
		if (!(outcome instanceof Promise)) {
			settled(outcome);
			return;
		}
		outcome.then(settled, (thrown: unknown) =>
			error(
				client,
				"internal",
				thrown instanceof Error ? thrown.message : String(thrown),
				"say",
				undefined,
				undefined,
				cmdId,
			),
		);
	};

	const ask = (client: Client, actor: AttachActor, question: string): void =>
		handleAskCommand(deps, client, actor, question, send, refuse);

	const talk = (client: Client, command: Extract<AttachCommand, { type: "talk" }>): void =>
		handleTalkCommand(deps, client, command, send, error, refuse);

	const ackPage = (pageId: string): void => {
		const acked = livePages().find((page) => page.pageId === pageId);
		// Several clients hold the same page, so an ack for one already settled is expected and gets no error.
		if (acked === undefined) return;
		pendingPages = pendingPages.filter((page) => page !== acked);
		deps.session.onPageAcked?.(acked);
	};

	const receive = (client: Client, line: string): void => {
		if (client.gone) return;
		const parsed = parseAttachCommand(line);
		if (!parsed.ok) {
			refuse(client, parsed.code, parsed.message);
			return;
		}
		const { version, command } = parsed.value;
		if (command.type === "bye") {
			drop(client, null);
			return;
		}
		// A talk refused here was never taken, so this error is its one terminal event and names it.
		const talkId = command.type === "talk" ? command.id : undefined;
		if (client.role === null) {
			if (command.type === "hello") {
				client.version = version;
				hello(client, command);
			} else refuse(client, "not-ready", "send hello first", command.type, talkId);
			return;
		}
		if (version !== client.version) {
			refuse(client, "unsupported-version", `this client said hello at v${client.version}`, command.type, talkId);
			return;
		}
		if (command.type === "hello") {
			refuse(client, "already-ready", "this client already said hello", "hello");
			return;
		}
		const cmdId = "cmdId" in command ? command.cmdId : undefined;
		const actor = authorizeIncomingCommand(deps, client as Client & { role: AttachRole }, command, talkId, cmdId, error);
		if (actor === null) return;
		switch (command.type) {
			case "control.view":
			case "control.handover":
			case "control.eligibility":
			case "control.reclaim":
			case "control.rescue":
			case "control.stop":
				if (deps.control === undefined) {
					error(client, "refused", "host control is unavailable on this session", command.type, undefined, undefined, cmdId);
					return;
				}
				executeControlCommand(deps.control, client, command, {
					sendControl: () => sendControlTo(client),
					broadcastControl,
					grantEligibility: (targetLinkId, inputEligible) => applyEligibility(targetLinkId, inputEligible),
					...(deps.onSessionStopped !== undefined ? { onSessionStopped: deps.onSessionStopped } : {}),
					ok: (cmd, detail, replyCmdId) =>
						send(client, { type: "ok", command: cmd, detail, ...(replyCmdId !== undefined ? { cmdId: replyCmdId } : {}) }),
					deny: (code, message, cmd, replyCmdId) =>
						error(client, denialToAttachError(code), message, cmd, undefined, code, replyCmdId),
					notice: deps.notice,
				});
				return;
			case "say":
				say(client, actor, command.text, cmdId);
				return;
			case "ask":
				ask(client, actor, command.question);
				return;
			case "interrupt":
				settle(client, "interrupt", deps.session.interrupt(actor), () => "interrupted the run", cmdId);
				return;
			case "brief":
				send(client, { type: "brief", text: deps.session.brief() });
				return;
			case "reply":
				reply(client, actor, command);
				return;
			case "talk":
				talk(client, command);
				return;
			case "talk.cancel":
				// A finished or unknown id is ignored: the cancel raced the reply's own end.
				if (client.talking?.id === command.id) client.talking.abort.abort();
				return;
			case "page.ack":
				ackPage(command.pageId);
				return;
			case "approve":
			case "deny":
				answer(client, actor, command);
		}
	};

	/** Consent changed: every client holds the role the new ceiling admits, or leaves. */
	const reconsider = (): void => {
		for (const client of [...clients.values()]) {
			if (client.role === null || client.asked === null) continue;
			const receivedPages = receivesPages(client);
			const role = effectiveAttachRole(client.asked, deps.consent.ceiling(client.id));
			if (role === null) {
				drop(client, "the host stopped admitting attach clients");
				continue;
			}
			if (role === client.role) continue;
			const prevRole = client.role;
			client.role = role;
			if (deps.control !== undefined && client.linkId !== null) {
				// Lowering the consent ceiling clears prior explicit eligibility so demotions take effect immediately.
				if (role !== "pair" && prevRole === "pair") client.explicitInputEligible = null;
				const cfg = attachLinkConfigFor(
					client,
					role,
					deps.consent.linkRights?.(client.id, role),
					deps.control.state().mode,
				);
				deps.control.updateLinkRights({
					sessionId: deps.control.sessionId,
					linkId: client.linkId,
					inputEligible: cfg.inputEligible,
					canApprove: cfg.canApprove,
					canRescueHeadless: cfg.canRescueHeadless,
					canStop: cfg.canStop,
				});
			}
			if (!attachRoleAllows(role, "ask")) {
				client.asking?.abort();
				client.talking?.abort.abort();
			}
			send(client, { type: "role", role, ...manifest(client, role) });
			// A client raised into pair or approver is the "next such client" the queue waits for.
			if (!receivedPages) replayPages(client);
			deps.notice("info", `${who(client)} is now ${role}`);
		}
		broadcastControl();
		broadcastPresence();
	};
	const applyEligibility = (
		linkId: string,
		inputEligible: boolean,
	): SessionControlResult<{ readonly control: SessionControlView }> | null => {
		if (deps.control === undefined) return null;
		for (const client of clients.values()) {
			if (client.linkId === linkId) client.explicitInputEligible = inputEligible;
		}
		const res = deps.control.updateLinkRights({
			sessionId: deps.control.sessionId,
			linkId,
			inputEligible,
		});
		if (res.ok) broadcastControl();
		return res;
	};
	const unsubscribe = deps.consent.subscribe(reconsider);

	return {
		connect(connection) {
			const client: Client = {
				id: newClientId(),
				linkId: null,
				explicitInputEligible: null,
				connection,
				// Until its hello says otherwise, a client is answered in the version every client reads.
				version: 1,
				asked: null,
				role: null,
				refusals: 0,
				gone: false,
				asking: null,
				talking: null,
			};
			if (closed) {
				client.gone = true;
				try {
					connection.send(JSON.stringify({ v: 1, type: "bye", reason: "the host has stopped" }));
					connection.close();
				} catch {
					// Nothing to release on a stream that is already gone.
				}
			} else clients.set(client.id, client);
			return {
				receive: (line) => {
					try {
						receive(client, line);
					} catch (thrown) {
						// A session port that throws is answered, never carried into the host loop.
						error(client, "internal", thrown instanceof Error ? thrown.message : String(thrown));
					}
				},
				disconnected: () => drop(client, null),
			};
		},
		publish(event) {
			if (closed) return;
			const sent: AttachEventBody =
				event.type === "block"
					? { ...event, block: attachBlock(event.block) }
					: event.type === "replay"
						? boundedReplay(event.blocks, event.omitted, event.keys)
						: event;
			for (const client of clients.values()) if (client.role !== null) send(client, sent);
		},
		broadcastControl,
		grantEligibility: applyEligibility,
		page(request) {
			const ts = now();
			// Keys in the order PanVoice's spec writes them, so a wire log reads like the spec.
			const page: AttachPage = {
				// The timestamp keeps ids apart across hosts: a client that remembers the pages it handled must not
				// take the first page after `/attach off` and on, or after a restart, for one it already has.
				pageId: `pg${ts.toString(36)}-${++pageSequence}`,
				text: request.text,
				urgency: request.urgency,
				ts,
				expiresAt: ts + ATTACH_PAGE_TTL_MS,
				...(request.runId !== undefined ? { runId: request.runId } : {}),
			};
			pendingPages = [...livePages(), page].slice(-ATTACH_PAGE_QUEUE_MAX);
			let deliveredTo = 0;
			// A failed send drops its client, so walk a copy and count only the ones still here.
			for (const client of [...clients.values()]) {
				if (!receivesPages(client)) continue;
				send(client, { type: "page", ...page });
				if (!client.gone) deliveredTo += 1;
			}
			return { pageId: page.pageId, deliveredTo };
		},
		presence,
		canTalk,
		close(reason) {
			if (closed) return;
			closed = true;
			unsubscribe();
			for (const client of [...clients.values()]) drop(client, reason);
		},
	};
}
