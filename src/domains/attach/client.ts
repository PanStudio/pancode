// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The attached terminal's side: what it keeps of the stream, how it prints
 * each event, and how a line the person types becomes a command.
 *
 * The client renders plain text, one event at a time, and needs no TUI. Lines
 * the person types are messages for the session (sent only by a pair client);
 * a line that starts with `:` is a client command: `:approve [id]`, `:deny
 * [id]`, `:reply [id] <answer>`, `:brief`, `:ask <question>`, `:interrupt`,
 * `:quit`. With exactly one card or question open the id may be left out. The
 * host refuses what the role may not send.
 */

import {
	type AttachApprovalView,
	type AttachBlock,
	type AttachCommand,
	type AttachQuestionAnswer,
	type AttachQuestionItem,
	type AttachQuestionView,
	type AttachRole,
	type AttachServerEvent,
	attachRoleAllows,
	looksLikeSlashCommand,
} from "./protocol.js";

interface AttachClientView {
	clientId: string | null;
	sessionId: string | null;
	role: AttachRole | null;
	/** Cards waiting for an answer, in the order the host opened them. */
	approvals: Map<string, AttachApprovalView>;
	/** Open `ask_user` rounds waiting for an answer, in the order the host opened them. */
	questions: Map<string, AttachQuestionView>;
}

export function createAttachClientView(): AttachClientView {
	return { clientId: null, sessionId: null, role: null, approvals: new Map(), questions: new Map() };
}

/** Fold one event into the view. */
export function applyAttachEvent(view: AttachClientView, event: AttachServerEvent): void {
	switch (event.type) {
		case "hello":
			view.clientId = event.clientId;
			view.sessionId = event.sessionId;
			view.role = event.role;
			break;
		case "role":
			view.role = event.role;
			break;
		case "approval.open":
			view.approvals.set(event.request.requestId, event.request);
			break;
		case "approval.closed":
			view.approvals.delete(event.requestId);
			break;
		case "question.open":
			view.questions.set(event.request.requestId, event.request);
			break;
		case "question.closed":
			view.questions.delete(event.requestId);
			break;
	}
}

function indent(text: string, prefix = "  "): string[] {
	return text.split("\n").map((line) => `${prefix}${line}`);
}

function blockLines(block: AttachBlock): string[] {
	switch (block.kind) {
		case "request":
			return ["> user", ...indent(block.text)];
		case "response":
			return [
				`< assistant${block.model !== null ? ` (${block.model})` : ""}${block.reasoning ? " [reasoned]" : ""}`,
				...(block.text.length > 0 ? indent(block.text) : []),
			];
		case "tool":
			return [`* ${block.name}${block.viaGateway ? " via gateway" : ""}`, ...indent(block.args)];
		case "result":
			return [`= ${block.name} ${block.failed ? "failed" : "done"}`, ...indent(block.text)];
		case "note":
			return [`# ${block.title}`, ...indent(block.text)];
	}
}

function approvalLines(request: AttachApprovalView): string[] {
	const origin = request.origin.kind === "worker" ? ` from ${request.origin.agentId} (run ${request.origin.runId})` : "";
	return [
		`! approval ${request.requestId}: ${request.tool} (${request.actionClass})${origin}`,
		...(request.target !== undefined ? [`  target: ${request.target}`] : []),
		...(request.consequence ?? []).map((line) => `  ${line}`),
		...(request.mutation !== undefined
			? [
					`  ${request.mutation.kind}: ${request.mutation.bytes} bytes, ${request.mutation.replacements} replacement(s), digest ${request.mutation.digest}`,
				]
			: []),
		`  reason: ${request.reason}`,
	];
}

function questionItemLines(item: AttachQuestionItem, prefix: string): string[] {
	const header = item.header !== undefined ? ` (${item.header})` : "";
	const multi = item.multiSelect === true ? " [multi-select]" : "";
	return [
		`${prefix}${header}${multi}: ${item.question}`,
		...(item.options ?? []).map(
			(option, index) =>
				`  ${index + 1}. ${option.label}${option.description !== undefined ? `: ${option.description}` : ""}`,
		),
		...(!item.allowFreeText ? ["  choose from the options above"] : []),
	];
}

function questionLines(request: AttachQuestionView): string[] {
	if (request.questions.length === 1 && request.questions[0] !== undefined)
		return questionItemLines(request.questions[0], `? question ${request.requestId}`);
	return [
		`? question ${request.requestId} (${request.questions.length} questions)`,
		...request.questions.flatMap((item, index) => questionItemLines(item, `  Q${index + 1}`)),
	];
}

/** The lines one event prints. `view` is the state after the event was applied. */
export function renderAttachEvent(event: AttachServerEvent, view: AttachClientView): string[] {
	switch (event.type) {
		case "hello": {
			const hint =
				event.role === "observer"
					? "watching; :brief for a status; :quit leaves"
					: event.role === "approver"
						? ":approve / :deny answer a card; :reply answers a question; :brief, :ask <question>; :quit leaves"
						: "type to message the session; :approve / :deny answer a card; :reply answers a question; :brief, :ask, :interrupt; :quit leaves";
			return [`attached to session ${event.sessionId ?? "(none yet)"} as ${event.clientId}, ${event.role}: ${hint}`];
		}
		case "role":
			return [`the host changed your role to ${event.role}`];
		case "presence":
			return [
				`attached: ${event.clients.map((client) => `${client.clientId}${client.label !== undefined ? ` (${client.label})` : ""} ${client.role}`).join(", ")}`,
			];
		case "replay":
			return [
				...(event.omitted > 0 ? [`(${event.omitted} earlier blocks not shown)`] : []),
				...event.blocks.flatMap(blockLines),
			];
		case "block":
			return blockLines(event.block);
		case "status":
			return [`status: ${event.status.phase}`];
		case "approval.open":
			return [
				...approvalLines(event.request),
				...(view.role === "approver" || view.role === "pair"
					? [`  answer with :approve ${event.request.requestId} or :deny ${event.request.requestId}`]
					: []),
			];
		case "approval.closed":
			return [
				`! approval ${event.requestId} ${event.status}${event.decidedBy !== undefined ? ` by ${event.decidedBy}` : ""}`,
			];
		case "question.open":
			return [
				...questionLines(event.request),
				...(view.role !== null && attachRoleAllows(view.role, "reply")
					? [
							event.request.questions.length > 1
								? `  answer with :reply ${event.request.requestId} <answer 1> | <answer 2>`
								: `  answer with :reply ${event.request.requestId} <choice or text>`,
						]
					: []),
			];
		case "question.closed":
			return [
				`? question ${event.requestId} ${event.status}${event.answeredBy !== undefined ? ` by ${event.answeredBy}` : ""}`,
			];
		case "ok":
			return [
				event.command === "say"
					? `sent (${event.detail})`
					: `${event.detail} ${event.requestId !== undefined ? `request ${event.requestId}` : ""}`.trim(),
			];
		case "answer":
			return "text" in event
				? [`answer${event.status === "aborted" ? " (stopped)" : ""}:`, ...indent(event.text)]
				: [`ask ${event.status}: ${event.reason}`];
		case "brief":
			return [`brief: ${event.text}`];
		case "event":
			return [
				`${event.kind}: ${String(event.payload.agentId ?? event.payload.jobId ?? "")} ${String(event.payload.outcome ?? event.payload.state ?? "")}`.trimEnd(),
			];
		case "error":
			return [`error ${event.code}${event.command !== undefined ? ` (${event.command})` : ""}: ${event.message}`];
		case "bye":
			return [`detached: ${event.reason}`];
	}
}

type AttachInput = { command: AttachCommand } | { quit: true } | { problem: string } | { nothing: true };

function matchOption(token: string, item: AttachQuestionItem | undefined): string | null {
	const options = item?.options ?? [];
	if (options.length === 0) return null;
	const numbered = /^[1-9]\d*$/u.test(token) ? Number(token) : Number.NaN;
	const byNumber = Number.isInteger(numbered) ? options[numbered - 1] : undefined;
	if (byNumber !== undefined) return byNumber.label;
	const exact = options.find((option) => option.label === token);
	if (exact !== undefined) return exact.label;
	const needle = token.toLowerCase();
	const folded = options.filter((option) => option.label.trim().toLowerCase() === needle);
	return folded.length === 1 && folded[0] !== undefined ? folded[0].label : null;
}

function toQuestionAnswer(part: string, item: AttachQuestionItem | undefined): AttachQuestionAnswer {
	if (item?.multiSelect === true && (item.options?.length ?? 0) > 0) {
		const tokens = part
			.split(",")
			.map((token) => token.trim())
			.filter((token) => token.length > 0);
		if (tokens.length > 0) {
			const matched = tokens.map((token) => matchOption(token, item));
			if (matched.every((label): label is string => label !== null)) return { options: matched };
		}
	}
	const single = matchOption(part, item);
	return single !== null ? { options: [single] } : { text: part };
}

function replyCommand(body: string, view: AttachClientView): AttachInput {
	if (view.role === null || !attachRoleAllows(view.role, "reply"))
		return { problem: `${view.role ?? "a client not yet attached"} cannot reply` };
	if (body.length === 0) return { problem: ":reply takes an answer (or <requestId> <answer>)" };
	const firstMatch = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(body);
	const first = firstMatch?.[1] ?? "";
	const tail = (firstMatch?.[2] ?? "").trim();
	let requestId: string;
	let answerBody: string;
	if (view.questions.has(first)) {
		requestId = first;
		answerBody = tail;
	} else if (view.questions.size === 1) {
		const single = [...view.questions.keys()][0];
		if (single === undefined) return { problem: "no question is open" };
		requestId = single;
		answerBody = body;
	} else if (view.questions.size === 0) {
		if (tail.length === 0) return { problem: "no question is open" };
		requestId = first;
		answerBody = tail;
	} else {
		return { problem: `${view.questions.size} questions are open; name one by id` };
	}
	if (answerBody.length === 0) return { problem: ":reply takes an answer" };
	const questions = view.questions.get(requestId)?.questions;
	const parts =
		questions !== undefined && questions.length > 1 ? answerBody.split("|").map((part) => part.trim()) : [answerBody];
	if (parts.some((part) => part.length === 0)) return { problem: "every question in the round needs an answer" };
	return {
		command: {
			type: "reply",
			requestId,
			answers: parts.map((part, index) => toQuestionAnswer(part, questions?.[index])),
		},
	};
}

/** What one typed line means for this client. Nothing a client may not send is turned into a command. */
export function attachInputCommand(line: string, view: AttachClientView): AttachInput {
	const text = line.replace(/\r$/u, "");
	if (text.trim().length === 0) return { nothing: true };
	if (!text.startsWith(":")) {
		if (view.role !== "pair")
			return { problem: `${view.role ?? "a client not yet attached"} cannot message the session` };
		if (looksLikeSlashCommand(text)) return { problem: "slash commands stay with the host operator; send plain text" };
		return { command: { type: "say", text } };
	}
	const trimmed = text.slice(1).trim();
	const [verb = "", id, ...rest] = trimmed.split(/\s+/u);
	if (verb === "quit" || verb === "q") return { quit: true };
	if (verb === "brief" || verb === "interrupt") {
		if (id !== undefined) return { problem: `:${verb} takes no arguments` };
		if (view.role === null || !attachRoleAllows(view.role, verb))
			return { problem: `${view.role ?? "a client not yet attached"} cannot ${verb}` };
		return { command: { type: verb } };
	}
	if (verb === "ask") {
		if (view.role === null || !attachRoleAllows(view.role, "ask"))
			return { problem: `${view.role ?? "a client not yet attached"} cannot ask` };
		const question = trimmed.slice(verb.length).trim();
		return question.length > 0 ? { command: { type: "ask", question } } : { problem: ":ask takes a question" };
	}
	if (verb === "reply") return replyCommand(trimmed.slice(verb.length).trim(), view);
	if (verb !== "approve" && verb !== "deny")
		return {
			problem:
				"client commands are :approve [id], :deny [id], :reply [id] <answer>, :brief, :ask <question>, :interrupt, :quit",
		};
	if (rest.length > 0) return { problem: `:${verb} takes one request id` };
	if (view.role !== "approver" && view.role !== "pair")
		return { problem: `${view.role ?? "a client not yet attached"} cannot answer a card` };
	if (id !== undefined) return { command: { type: verb, requestId: id } };
	const open = [...view.approvals.keys()];
	if (open.length === 1 && open[0] !== undefined) return { command: { type: verb, requestId: open[0] } };
	return { problem: open.length === 0 ? "no card is open" : `${open.length} cards are open; name one by id` };
}
