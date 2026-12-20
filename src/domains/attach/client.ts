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

import { foldSessionControlView, type SessionControlView } from "../../core/views/session-control.js";
import type { AttachKeyedBlock } from "./host.js";
import {
	type AttachApprovalView,
	type AttachBlock,
	type AttachCommand,
	type AttachMailTaskDetail,
	type AttachQuestionAnswer,
	type AttachQuestionItem,
	type AttachQuestionView,
	type AttachRole,
	type AttachServerEvent,
	type AttachStatus,
	type AttachTasks,
	attachRoleAllows,
	looksLikeSlashCommand,
} from "./protocol.js";

/** Deduplicate a replay frame's blocks by stable ledger key. */
export function attachReplayBlocks(
	blocks: ReadonlyArray<AttachBlock>,
	omitted: number,
	keys?: ReadonlyArray<string>,
): AttachKeyedBlock[] {
	const out: AttachKeyedBlock[] = [];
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

function pruneAbsent(rendered: Set<string>, active: ReadonlyMap<string, unknown>): string[] {
	const cleared: string[] = [];
	for (const id of [...rendered]) {
		if (!active.has(id)) {
			rendered.delete(id);
			cleared.push(id);
		}
	}
	return cleared;
}

export interface AttachClientView {
	clientId: string | null;
	linkId: string | null;
	sessionId: string | null;
	role: AttachRole | null;
	control: SessionControlView | null;
	/** Active branch blocks from the latest snapshot plus ordered live blocks, keyed by stable ledger key. */
	blocks: Array<{ key: string; block: AttachBlock }>;
	blockKeys: Set<string>;
	omitted: number;
	status: AttachStatus | null;
	/** Latest structured task snapshot from `status` or `brief`, cleared on `hello` and `bye`. */
	tasks: AttachTasks | null;
	/** Cards waiting for an answer, in the order the host opened them. */
	approvals: Map<string, AttachApprovalView>;
	/** Open `ask_user` rounds waiting for an answer, in the order the host opened them. */
	questions: Map<string, AttachQuestionView>;
	/** Number of completed `hello` handshakes in this invocation (>1 means reconnected). */
	handshakes: number;
	/** True from `hello` until the snapshot-completing `presence` frame arrives. */
	hydrating: boolean;
	/** Keys already printed by an append-only terminal across transient reconnects. */
	renderedBlockKeys: Set<string>;
	/** Pending approval request IDs already printed by an append-only terminal. */
	renderedApprovals: Set<string>;
	/** Pending question request IDs already printed by an append-only terminal. */
	renderedQuestions: Set<string>;
	lastRenderedPhase: string | null;
	lastRenderedTasksDigest: string | null;
	/** True when the last applied `block` had a key already in the view. */
	lastBlockDuplicate: boolean;
	/** Pending request IDs rendered before a reconnect that are absent from the new snapshot. */
	lastCleared: { approvals: string[]; questions: string[] };
	nextSyntheticKey: number;
}

export function createAttachClientView(): AttachClientView {
	return {
		clientId: null,
		linkId: null,
		sessionId: null,
		role: null,
		control: null,
		blocks: [],
		blockKeys: new Set(),
		omitted: 0,
		status: null,
		tasks: null,
		approvals: new Map(),
		questions: new Map(),
		handshakes: 0,
		hydrating: false,
		renderedBlockKeys: new Set(),
		renderedApprovals: new Set(),
		renderedQuestions: new Set(),
		lastRenderedPhase: null,
		lastRenderedTasksDigest: null,
		lastBlockDuplicate: false,
		lastCleared: { approvals: [], questions: [] },
		nextSyntheticKey: 0,
	};
}

/** Fold one event into the view. A fresh `hello` + `replay` replaces state rather than appending. */
export function applyAttachEvent(view: AttachClientView, event: AttachServerEvent): void {
	view.lastBlockDuplicate = false;
	view.lastCleared = { approvals: [], questions: [] };
	switch (event.type) {
		case "hello":
			view.handshakes += 1;
			view.hydrating = true;
			view.clientId = event.clientId;
			view.linkId = event.linkId ?? null;
			view.sessionId = event.sessionId;
			view.role = event.role;
			view.control = null;
			view.tasks = null;
			view.lastRenderedTasksDigest = null;
			// Replace pending requests from the new snapshot rather than carrying stale ones across reconnects.
			view.approvals.clear();
			view.questions.clear();
			break;
		case "role":
			view.role = event.role;
			break;
		case "control":
			if (view.sessionId !== null) {
				view.control = foldSessionControlView(view.control, event.control, view.sessionId, view.linkId);
			}
			break;
		case "replay": {
			const nextBlocks = attachReplayBlocks(event.blocks, event.omitted, event.keys);
			view.blocks = nextBlocks;
			view.blockKeys = new Set(nextBlocks.map((item) => item.key));
			view.omitted = event.omitted;
			break;
		}
		case "block": {
			const key = event.key ?? `live:${view.nextSyntheticKey++}`;
			if (event.key !== undefined && view.blockKeys.has(key)) {
				view.lastBlockDuplicate = true;
				break;
			}
			view.blockKeys.add(key);
			view.blocks.push({ key, block: event.block });
			break;
		}
		case "status":
			view.status = event.status;
			if (event.status.tasks !== undefined) view.tasks = event.status.tasks;
			break;
		case "brief":
			if (event.tasks !== undefined) view.tasks = event.tasks;
			break;
		case "bye":
			view.tasks = null;
			view.lastRenderedTasksDigest = null;
			break;
		case "approval.open":
			view.approvals.set(event.request.requestId, event.request);
			break;
		case "approval.closed":
			view.approvals.delete(event.requestId);
			view.renderedApprovals.delete(event.requestId);
			break;
		case "question.open":
			view.questions.set(event.request.requestId, event.request);
			break;
		case "question.closed":
			view.questions.delete(event.requestId);
			view.renderedQuestions.delete(event.requestId);
			break;
		case "presence":
			if (view.hydrating) {
				view.hydrating = false;
				view.lastCleared = {
					approvals: pruneAbsent(view.renderedApprovals, view.approvals),
					questions: pruneAbsent(view.renderedQuestions, view.questions),
				};
			}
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

function questionLines(request: AttachQuestionView): string[] {
	const itemLines = (item: AttachQuestionItem, prefix: string): string[] => [
		`${prefix}${item.header ? ` (${item.header})` : ""}${item.multiSelect ? " [multi-select]" : ""}: ${item.question}`,
		...(item.options ?? []).map((o, i) => `  ${i + 1}. ${o.label}${o.description ? `: ${o.description}` : ""}`),
		...(!item.allowFreeText ? ["  choose from the options above"] : []),
	];
	if (request.questions.length === 1 && request.questions[0] !== undefined)
		return itemLines(request.questions[0], `? question ${request.requestId}`);
	return [
		`? question ${request.requestId} (${request.questions.length} questions)`,
		...request.questions.flatMap((item, i) => itemLines(item, `  Q${i + 1}`)),
	];
}

function escapeControl(text: string): string {
	let out = "";
	for (let i = 0; i < text.length; i += 1) {
		const code = text.charCodeAt(i);
		if (code === 0x0a) out += "\\n";
		else if (code === 0x0d) out += "\\r";
		else if (code === 0x09) out += "\\t";
		else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
			out += `\\x${code.toString(16).padStart(2, "0")}`;
		} else {
			out += text.charAt(i);
		}
	}
	return out;
}

function mailTaskLines(task: AttachMailTaskDetail): string[] {
	const meta: string[] = [];
	if (task.role !== undefined) meta.push(`role=${escapeControl(task.role)}`);
	if (task.deadlineAt !== undefined) meta.push(`deadline=${escapeControl(task.deadlineAt)}`);
	if (task.dependsOn.length > 0) meta.push(`deps=${task.dependsOn.map(escapeControl).join(",")}`);
	const metaPart = meta.length > 0 ? ` (${meta.join("; ")})` : "";
	const lines = [
		`    - ${escapeControl(task.taskId)} [${escapeControl(task.state)}] ${escapeControl(task.assigner)} -> ${escapeControl(task.assignee)}: ${escapeControl(task.title)}${metaPart}`,
	];
	if (task.note !== undefined && task.note.length > 0) lines.push(`      note: ${escapeControl(task.note)}`);
	if (task.assignmentNote !== undefined && task.assignmentNote.length > 0 && task.assignmentNote !== task.note) {
		lines.push(`      assignment: ${escapeControl(task.assignmentNote)}`);
	}
	if (task.acceptance !== undefined && task.acceptance.length > 0) {
		lines.push(`      acceptance: ${escapeControl(task.acceptance)}`);
	}
	return lines;
}

function taskDetailLines(tasks: AttachTasks): string[] {
	const lines: string[] = [];
	if (tasks.activeTool != null) {
		const tool = tasks.activeTool;
		const parts = [`tool: ${escapeControl(tool.tool)}`];
		if (tool.bytes !== null) parts.push(`${tool.bytes}B`);
		if (tool.lastOutputAt !== null) parts.push(`lastOutput=${new Date(tool.lastOutputAt).toISOString()}`);
		parts.push(`started=${new Date(tool.startedAt).toISOString()}`);
		if (tool.others > 0) parts.push(`+${tool.others} other`);
		lines.push(`  active ${parts.join(" ")}`);
	}
	if (tasks.plan != null) {
		lines.push(`  plan: ${escapeControl(tasks.plan.title)}`);
		for (const task of tasks.plan.tasks) {
			const idPart = task.id !== undefined ? `${escapeControl(task.id)} ` : "";
			const originPart = task.origin !== undefined ? ` (${escapeControl(task.origin)})` : "";
			const reasonPart = task.reason !== null ? ` — ${escapeControl(task.reason)}` : "";
			lines.push(`    - [${escapeControl(task.status)}] ${idPart}${escapeControl(task.title)}${originPart}${reasonPart}`);
		}
	}
	if (tasks.operatorTasks !== undefined && tasks.operatorTasks.length > 0) {
		lines.push("  operator tasks:");
		for (const task of tasks.operatorTasks) {
			const idPart = task.id !== undefined ? `${escapeControl(task.id)} ` : "";
			const blockedPart =
				task.blockedReason != null && task.blockedReason.length > 0
					? ` — blocked: ${escapeControl(task.blockedReason)}`
					: "";
			const extra: string[] = [];
			if (task.evidence != null && task.evidence.length > 0) extra.push(`evidence: ${escapeControl(task.evidence)}`);
			if (task.expectedOutputs !== undefined && task.expectedOutputs.length > 0)
				extra.push(`outputs: ${task.expectedOutputs.map(escapeControl).join(", ")}`);
			if (task.verificationChecks !== undefined && task.verificationChecks > 0)
				extra.push(`checks: ${task.verificationChecks}`);
			const extraPart = extra.length > 0 ? ` (${extra.join("; ")})` : "";
			lines.push(`    - [${escapeControl(task.status)}] ${idPart}${escapeControl(task.title)}${blockedPart}${extraPart}`);
		}
	}
	if (tasks.assigned !== undefined && tasks.assigned.length > 0) {
		lines.push("  mail assigned:");
		for (const task of tasks.assigned) lines.push(...mailTaskLines(task));
	}
	if (tasks.held !== undefined && tasks.held.length > 0) {
		lines.push("  mail held:");
		for (const task of tasks.held) lines.push(...mailTaskLines(task));
	}
	return lines;
}

/** The lines one event prints. `view` is the state after the event was applied. */
export function renderAttachEvent(event: AttachServerEvent, view: AttachClientView): string[] {
	switch (event.type) {
		case "hello": {
			const hint =
				event.role === "observer"
					? "watching; :brief for a status; :quit leaves"
					: event.role === "approver"
						? "once the host hands over input control: :approve / :deny answer a card, :reply answers a question; anytime: :brief, :ask <question>, :control; :quit leaves"
						: "once the host hands over input control: type to message, :approve / :deny, :reply, :interrupt; anytime: :brief, :ask, :control; :quit leaves";
			const verb = view.handshakes > 1 ? "reconnected" : "attached";
			return [`${verb} to session ${event.sessionId ?? "(none yet)"} as ${event.clientId}, ${event.role}: ${hint}`];
		}
		case "role":
			return [`the host changed your role to ${event.role}`];
		case "control": {
			const c = event.control;
			const holder = c.holder;
			const whoHolds = c.you?.holdsInput
				? "you hold input"
				: c.grantState === "reserved"
					? "input reserved after holder loss"
					: `held by ${holder?.label ?? holder?.linkId ?? "host"}`;
			const lines = [`control (${c.mode}, ${c.work}): ${whoHolds}`];
			if (c.links.length > 0) {
				const formatted = c.links.map(
					(link) =>
						`${link.linkId}${link.label ? ` (${link.label})` : ""}[${link.holdsInput ? "holder" : link.inputEligible ? "eligible" : "watcher"}${link.linkId === c.you?.linkId ? ",you" : ""}]`,
				);
				lines.push(`  links: ${formatted.join(", ")}`);
			}
			const hints: string[] = [];
			if (c.permitted.handover) hints.push(":handover <linkId>");
			if (c.permitted.reclaim) hints.push(":reclaim");
			if (c.permitted.stop) hints.push(":stop");
			if (hints.length > 0) lines.push(`  actions: ${hints.join(", ")}`);
			return lines;
		}
		case "presence":
			return [
				...view.lastCleared.approvals.map((id) => `! approval ${id} no longer pending`),
				...view.lastCleared.questions.map((id) => `? question ${id} no longer pending`),
				`attached: ${event.clients.map((client) => `${client.clientId}${client.label !== undefined ? ` (${client.label})` : ""} ${client.role}`).join(", ")}`,
			];
		case "replay": {
			const freshBlocks: AttachBlock[] = [];
			for (const item of view.blocks) {
				if (view.renderedBlockKeys.has(item.key)) continue;
				view.renderedBlockKeys.add(item.key);
				freshBlocks.push(item.block);
			}
			const showOmitted = view.handshakes <= 1 && event.omitted > 0;
			return [...(showOmitted ? [`(${event.omitted} earlier blocks not shown)`] : []), ...freshBlocks.flatMap(blockLines)];
		}
		case "block": {
			if (view.lastBlockDuplicate) return [];
			const key = event.key;
			if (key !== undefined) {
				if (view.renderedBlockKeys.has(key)) return [];
				view.renderedBlockKeys.add(key);
			}
			return blockLines(event.block);
		}
		case "status": {
			const phaseUnchanged = view.lastRenderedPhase === event.status.phase;
			if (event.status.tasks === undefined) {
				if (view.handshakes > 1 && phaseUnchanged) return [];
				view.lastRenderedPhase = event.status.phase;
				return [`status: ${event.status.phase}`];
			}
			const digest = JSON.stringify(event.status.tasks);
			const prevDigest = view.lastRenderedTasksDigest;
			const tasksChanged = prevDigest !== digest;
			const lines: string[] = [];
			if (!(view.handshakes > 1 && phaseUnchanged) && (!phaseUnchanged || !tasksChanged)) {
				lines.push(`status: ${event.status.phase}`);
			}
			view.lastRenderedPhase = event.status.phase;
			if (tasksChanged) {
				view.lastRenderedTasksDigest = digest;
				const details = taskDetailLines(event.status.tasks);
				if (details.length > 0) lines.push(...details);
				else if (prevDigest !== null && prevDigest !== "{}") lines.push("  tasks: (none)");
			}
			return lines;
		}
		case "approval.open":
			if (view.renderedApprovals.has(event.request.requestId)) return [];
			view.renderedApprovals.add(event.request.requestId);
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
		case "question.open": {
			if (view.renderedQuestions.has(event.request.requestId)) return [];
			view.renderedQuestions.add(event.request.requestId);
			const hint = event.request.questions.length > 1 ? "<answer 1> | <answer 2>" : "<choice or text>";
			return [
				...questionLines(event.request),
				...(view.role !== null && attachRoleAllows(view.role, "reply")
					? [`  answer with :reply ${event.request.requestId} ${hint}`]
					: []),
			];
		}
		case "question.closed":
			return [`? question ${event.requestId} ${event.status}${event.answeredBy ? ` by ${event.answeredBy}` : ""}`];
		case "page":
			return [`! page ${event.pageId} (${event.urgency}): ${event.text}`];
		// The reply is printed once, whole, when it ends.
		case "talk.delta":
			return [];
		case "talk.done":
			return [`talk${event.action === "steered" ? ` (steered turn ${event.turnId})` : ""}: ${event.text}`];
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
		case "brief": {
			const lines = [`brief: ${event.text}`];
			if (event.tasks !== undefined) {
				const details = taskDetailLines(event.tasks);
				if (details.length > 0) lines.push(...details);
			}
			return lines;
		}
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
	const options = item?.options;
	if (!options?.length) return null;
	const exact =
		(/^[1-9]\d*$/u.test(token) ? options[Number(token) - 1] : undefined) ?? options.find((o) => o.label === token);
	if (exact) return exact.label;
	const folded = options.filter((o) => o.label.trim().toLowerCase() === token.toLowerCase());
	return folded.length === 1 ? (folded[0]?.label ?? null) : null;
}

function toQuestionAnswer(part: string, item: AttachQuestionItem | undefined): AttachQuestionAnswer {
	if (item?.multiSelect && item.options?.length) {
		const matched = part
			.split(",")
			.map((t) => t.trim())
			.filter(Boolean)
			.map((t) => matchOption(t, item));
		if (matched.length > 0 && matched.every((label): label is string => label !== null)) return { options: matched };
	}
	const single = matchOption(part, item);
	return single !== null ? { options: [single] } : { text: part };
}

function holderGrantId(view: AttachClientView, action: string): { grantId?: string } | { problem: string } {
	if (view.control === null) return {};
	if (!view.control.you?.holdsInput || view.control.yourGrantId === undefined) {
		const holder = view.control.holder;
		const who = holder ? `${holder.label ?? holder.linkId}` : view.control.grantState;
		return { problem: `cannot ${action}: input control is currently ${who}` };
	}
	return { grantId: view.control.yourGrantId };
}

function replyCommand(body: string, view: AttachClientView): AttachInput {
	if (view.control !== null) {
		if (!view.control.permitted.answerQuestion) {
			return { problem: "only the current input holder can answer a pending question" };
		}
		if (view.control.yourGrantId === undefined) {
			return { problem: "no active holder grant; run :control to refresh" };
		}
	} else if (view.role === null || !attachRoleAllows(view.role, "reply")) {
		return { problem: `${view.role ?? "a client not yet attached"} cannot reply` };
	}
	const [, first = "", rawTail = ""] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(body) ?? [];
	const tail = rawTail.trim();
	if (!first) return { problem: ":reply takes an answer (or <requestId> <answer>)" };
	const explicit = view.questions.has(first) || (view.questions.size === 0 && tail.length > 0);
	const requestId = explicit ? first : view.questions.size === 1 ? [...view.questions.keys()][0] : undefined;
	if (requestId === undefined)
		return {
			problem:
				view.questions.size === 0 ? "no question is open" : `${view.questions.size} questions are open; name one by id`,
		};
	const answerBody = explicit ? tail : body;
	if (!answerBody) return { problem: ":reply takes an answer" };
	const questions = view.questions.get(requestId)?.questions;
	const parts = questions && questions.length > 1 ? answerBody.split("|").map((p) => p.trim()) : [answerBody];
	if (parts.some((p) => !p)) return { problem: "every question in the round needs an answer" };
	const grantId = view.control?.yourGrantId;
	return {
		command: {
			type: "reply",
			requestId,
			answers: parts.map((p, i) => toQuestionAnswer(p, questions?.[i])),
			...(grantId !== undefined ? { grantId } : {}),
		},
	};
}

/** What one typed line means for this client. Nothing a client may not send is turned into a command. */
export function attachInputCommand(line: string, view: AttachClientView): AttachInput {
	const text = line.replace(/\r$/u, "");
	if (text.trim().length === 0) return { nothing: true };
	if (!text.startsWith(":")) {
		if (view.role === null || !attachRoleAllows(view.role, "say"))
			return { problem: `${view.role ?? "a client not yet attached"} cannot message the session` };
		const held = holderGrantId(view, "message the session");
		if ("problem" in held) return held;
		if (looksLikeSlashCommand(text)) return { problem: "slash commands stay with the host operator; send plain text" };
		return { command: { type: "say", text, ...(held.grantId !== undefined ? { grantId: held.grantId } : {}) } };
	}
	const trimmed = text.slice(1).trim();
	const [verb = "", id, ...rest] = trimmed.split(/\s+/u);
	if (verb === "quit" || verb === "q") return { quit: true };
	if (verb === "control") {
		if (id !== undefined) return { problem: ":control takes no arguments" };
		return { command: { type: "control.view" } };
	}
	if (verb === "reclaim") {
		if (id !== undefined) return { problem: ":reclaim takes no arguments" };
		return { command: { type: "control.reclaim" } };
	}
	if (verb === "handover") {
		if (id === undefined || rest.length > 0) return { problem: ":handover takes one target linkId (see :control)" };
		const held = holderGrantId(view, "hand over control");
		if ("problem" in held) return held;
		return {
			command: {
				type: "control.handover",
				targetLinkId: id,
				...(held.grantId !== undefined ? { grantId: held.grantId } : {}),
			},
		};
	}
	if (verb === "stop") {
		if (id !== undefined) return { problem: ":stop takes no arguments" };
		if (view.control !== null && !view.control.permitted.stop) {
			return { problem: "this link is not authorized to stop the session" };
		}
		const held = holderGrantId(view, "stop the session");
		if ("problem" in held) return held;
		return { command: { type: "control.stop", ...(held.grantId !== undefined ? { grantId: held.grantId } : {}) } };
	}
	if (verb === "brief") {
		if (id !== undefined) return { problem: ":brief takes no arguments" };
		if (view.role === null || !attachRoleAllows(view.role, "brief"))
			return { problem: `${view.role ?? "a client not yet attached"} cannot brief` };
		return { command: { type: "brief" } };
	}
	if (verb === "interrupt") {
		if (id !== undefined) return { problem: ":interrupt takes no arguments" };
		if (view.role === null || !attachRoleAllows(view.role, "interrupt"))
			return { problem: `${view.role ?? "a client not yet attached"} cannot interrupt` };
		const held = holderGrantId(view, "interrupt");
		if ("problem" in held) return held;
		return { command: { type: "interrupt", ...(held.grantId !== undefined ? { grantId: held.grantId } : {}) } };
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
				"client commands are :approve [id], :deny [id], :reply [id] <answer>, :brief, :ask <question>, :interrupt, :control, :handover <linkId>, :reclaim, :stop, :quit",
		};
	if (rest.length > 0) return { problem: `:${verb} takes one request id` };
	if (view.control !== null) {
		if (!view.control.permitted.approve || view.control.yourGrantId === undefined)
			return { problem: "only the current input holder with approval rights can answer a card" };
	} else if (view.role !== "approver" && view.role !== "pair") {
		return { problem: `${view.role ?? "a client not yet attached"} cannot answer a card` };
	}
	const grantId = view.control?.yourGrantId;
	if (id !== undefined) return { command: { type: verb, requestId: id, ...(grantId !== undefined ? { grantId } : {}) } };
	const open = [...view.approvals.keys()];
	if (open.length === 1 && open[0] !== undefined)
		return { command: { type: verb, requestId: open[0], ...(grantId !== undefined ? { grantId } : {}) } };
	return { problem: open.length === 0 ? "no card is open" : `${open.length} cards are open; name one by id` };
}
