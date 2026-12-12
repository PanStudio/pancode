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
}

/** The client a session action is attributed to. */
export interface AttachActor {
	clientId: string;
	role: AttachRole;
	label?: string;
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
	sessionId(): string | null;
	/** The transcript on the active path, oldest first. */
	transcript(): ReadonlyArray<AttachBlock>;
	status(): AttachStatus;
	/** Approval cards waiting for an answer, the one on screen first. */
	pendingApprovals(): ReadonlyArray<AttachApprovalView>;
	/**
	 * Take one synchronous snapshot of the owner (active branch with stable ledger keys, current turn/phase,
	 * sanitized currently pending approvals and questions), flushing any unsent live blocks to existing clients first.
	 */
	snapshot?(): AttachSessionSnapshot;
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
	/** Put one line in front of the host operator. */
	notice(level: "info" | "warn", text: string): void;
	newClientId?: () => string;
	/** Epoch ms for page timestamps and expiry, which travel to another process. */
	now?: () => number;
}

export interface AttachHost {
	connect(connection: AttachConnection): AttachChannel;
	publish(event: AttachLiveEvent): void;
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

export function createAttachHost(deps: AttachHostDeps): AttachHost {
	let sequence = 0;
	let pageSequence = 0;
	const newClientId = deps.newClientId ?? ((): string => `c${++sequence}`);
	const now = deps.now ?? Date.now;
	const clients = new Map<string, Client>();
	/** Unacked pages, oldest first. In memory only: attach does not outlive this process either. */
	let pendingPages: AttachPage[] = [];
	let closed = false;

	const encodeForClient = (client: Client, event: AttachEventBody): AttachEventBody => {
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
	};
	const send = (client: Client, event: AttachEventBody): void => {
		if (client.gone || !attachEventReaches(event.type, client.version)) return;
		try {
			client.connection.send(JSON.stringify({ v: client.version, ...encodeForClient(client, event) }));
		} catch {
			drop(client, null);
		}
	};
	const error = (client: Client, code: AttachErrorCode, message: string, command?: string, id?: string): void => {
		send(client, {
			type: "error",
			code,
			message,
			...(command !== undefined ? { command } : {}),
			...(id !== undefined ? { id } : {}),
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
				: [{ clientId: client.id, role: client.role, ...(client.label !== undefined ? { label: client.label } : {}) }],
		);
	const broadcastPresence = (): void => {
		const event: AttachEventBody = { type: "presence", clients: presence() };
		for (const client of clients.values()) if (client.role !== null) send(client, event);
	};
	/** End one client. `reason` null means the client went away by itself; nothing is sent to it. */
	function drop(client: Client, reason: string | null): void {
		if (client.gone) return;
		if (reason !== null) send(client, { type: "bye", reason });
		client.gone = true;
		client.asking?.abort();
		client.talking?.abort.abort();
		clients.delete(client.id);
		try {
			client.connection.close();
		} catch {
			// The stream is already gone; there is nothing more to release.
		}
		if (client.role !== null) {
			deps.notice("info", `${who(client)} left${reason !== null ? `: ${reason}` : ""}`);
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
		const snap: AttachSessionSnapshot = deps.session.snapshot
			? deps.session.snapshot()
			: {
					sessionId: deps.session.sessionId(),
					blocks: deps.session.transcript().map((block, index) => ({ key: `idx:${index}`, block })),
					status: deps.session.status(),
					pendingApprovals: deps.session.pendingApprovals(),
					pendingQuestions: deps.session.pendingQuestions?.() ?? [],
				};
		client.asked = command.role;
		client.role = role;
		send(client, {
			type: "hello",
			clientId: client.id,
			sessionId: snap.sessionId,
			role,
			...manifest(client, role),
		});
		replayPages(client);
		const tail = snap.blocks.slice(-REPLAY_TAIL);
		send(client, {
			type: "replay",
			blocks: tail.map((item) => attachBlock(item.block)),
			omitted: snap.blocks.length - tail.length,
			keys: tail.map((item) => item.key),
		});
		send(client, { type: "status", status: snap.status });
		for (const request of snap.pendingApprovals) send(client, { type: "approval.open", request });
		for (const request of snap.pendingQuestions) send(client, { type: "question.open", request });
		const narrowed = role !== command.role ? ` (asked for ${command.role})` : "";
		deps.notice("info", `${who(client)} joined as ${role}${narrowed}`);
		broadcastPresence();
		if (canTalk()) deps.session.warmTalk?.();
	};

	const answer = (client: Client, actor: AttachActor, command: Extract<AttachCommand, { type: "approve" | "deny" }>) => {
		const card = deps.session.pendingApprovals().find((request) => request.requestId === command.requestId);
		const verb = command.type === "approve" ? "approved" : "denied";
		// Only a card the session lists as waiting can be answered; the port is the last word on whether it still is.
		const outcome =
			card === undefined
				? { status: "stale" as const }
				: deps.session.resolveApproval(command.requestId, command.type, actor);
		if (outcome.status === "stale" || card === undefined) {
			error(client, "stale", `request ${command.requestId} is not waiting for an answer`, command.type);
			deps.notice("info", `${who(client)} tried to answer request ${command.requestId}, which is not pending`);
			return;
		}
		send(client, { type: "ok", command: command.type, requestId: command.requestId, detail: verb });
		const origin = card.origin.kind === "worker" ? `${card.origin.agentId}'s ` : "";
		deps.notice(
			command.type === "approve" ? "warn" : "info",
			`${who(client)} ${verb} ${origin}${card.tool} call (request ${card.requestId})`,
		);
	};

	const reply = (client: Client, actor: AttachActor, command: Extract<AttachCommand, { type: "reply" }>) => {
		const pending = deps.session.pendingQuestions?.().find((request) => request.requestId === command.requestId);
		const outcome: AttachQuestionOutcome =
			pending === undefined || deps.session.answerQuestion === undefined
				? { status: "stale" }
				: deps.session.answerQuestion(command.requestId, command.answers, actor);
		if (outcome.status === "stale") {
			error(client, "stale", `question ${command.requestId} is not waiting for an answer`, "reply");
			deps.notice("info", `${who(client)} tried to answer question ${command.requestId}, which is not pending`);
			return;
		}
		if (outcome.status === "refused") {
			error(client, "refused", outcome.detail, "reply");
			deps.notice("info", `${who(client)} reply to question ${command.requestId} not taken: ${outcome.detail}`);
			return;
		}
		send(client, { type: "ok", command: "reply", requestId: command.requestId, detail: "answered" });
		deps.notice("info", `${who(client)} answered question ${command.requestId}: ${oneLine(outcome.answers.join(" | "))}`);
	};

	const settle = (
		client: Client,
		command: "say" | "interrupt",
		outcome: AttachSayOutcome,
		done: (via: string) => string,
	): void => {
		if (outcome.status === "refused") {
			error(client, "refused", outcome.detail, command);
			deps.notice("info", `${who(client)} ${command} not taken: ${outcome.detail}`);
			return;
		}
		send(client, { type: "ok", command, detail: outcome.via });
		deps.notice(command === "interrupt" ? "warn" : "info", `${who(client)} ${done(outcome.via)}`);
	};

	const say = (client: Client, actor: AttachActor, text: string): void => {
		const settled = (outcome: AttachSayOutcome) =>
			settle(client, "say", outcome, (via) => `said (${via}): ${oneLine(text)}`);
		const outcome = deps.session.say(text, actor);
		if (!(outcome instanceof Promise)) {
			settled(outcome);
			return;
		}
		outcome.then(settled, (thrown: unknown) =>
			error(client, "internal", thrown instanceof Error ? thrown.message : String(thrown), "say"),
		);
	};

	const ask = (client: Client, actor: AttachActor, question: string): void => {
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
	};

	const talk = (client: Client, command: Extract<AttachCommand, { type: "talk" }>): void => {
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
		const actor: AttachActor = {
			clientId: client.id,
			// Read live at steer time so a demotion or drop while the reply streams cannot still steer.
			get role(): AttachRole {
				return client.gone || client.role === null ? "observer" : client.role;
			},
			...(client.label !== undefined ? { label: client.label } : {}),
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
	};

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
		if (!attachRoleAllows(client.role, command.type)) {
			refuse(client, "forbidden", `role ${client.role} cannot ${command.type}`, command.type, talkId);
			const what =
				command.type === "approve" || command.type === "deny"
					? `${command.type} request ${command.requestId}`
					: command.type === "reply"
						? `answer question ${command.requestId}`
						: command.type === "say"
							? "send a message"
							: command.type;
			deps.notice("warn", `${who(client)} (${client.role}) tried to ${what}; refused`);
			return;
		}
		const actor: AttachActor = {
			clientId: client.id,
			role: client.role,
			...(client.label !== undefined ? { label: client.label } : {}),
		};
		switch (command.type) {
			case "say":
				say(client, actor, command.text);
				return;
			case "ask":
				ask(client, actor, command.question);
				return;
			case "interrupt":
				settle(client, "interrupt", deps.session.interrupt(actor), () => "interrupted the run");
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
			client.role = role;
			if (!attachRoleAllows(role, "ask")) {
				client.asking?.abort();
				client.talking?.abort.abort();
			}
			send(client, { type: "role", role, ...manifest(client, role) });
			// A client raised into pair or approver is the "next such client" the queue waits for.
			if (!receivedPages) replayPages(client);
			deps.notice("info", `${who(client)} is now ${role}`);
		}
		broadcastPresence();
	};
	const unsubscribe = deps.consent.subscribe(reconsider);

	return {
		connect(connection) {
			const client: Client = {
				id: newClientId(),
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
			let sent: AttachEventBody;
			if (event.type === "block") {
				sent = { ...event, block: attachBlock(event.block) };
			} else if (event.type === "replay") {
				const sliceStart = Math.max(0, event.blocks.length - REPLAY_TAIL);
				const blocks = event.blocks.slice(sliceStart).map(attachBlock);
				const omitted = event.omitted + sliceStart;
				const keys = event.keys !== undefined ? event.keys.slice(sliceStart) : undefined;
				sent = { type: "replay", blocks, omitted, ...(keys !== undefined ? { keys } : {}) };
			} else {
				sent = event;
			}
			for (const client of clients.values()) if (client.role !== null) send(client, sent);
		},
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
