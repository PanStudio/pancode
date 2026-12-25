// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { UNTRUSTED_CONTENT_BANNER } from "../core/untrusted-content.js";
import { runRecordEnded } from "../core/views/run-lifecycle.js";
import {
	type ActiveToolSnapshot,
	type AgentListing,
	type MailHost,
	type MailSendResult,
	type MailTaskView,
	type MailWithdrawResult,
	mailHost,
	parseHostSelector,
	type RemoteListResult,
	type RemoteSessionCard,
	type RemoteWatchResult,
	type SessionView,
	type TaskView,
	treeOrder,
} from "../domains/agentives/index.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { dispatchOwnerOf, dispatchOwnership } from "../domains/dispatch/ownership.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { addressedWorker, isWorkerAddress, TASK_TIMEOUT_MAX_MS } from "../lib/mailbox/envelope.js";
import { AGENTS_ACTIONS, AGENTS_RECEIPT_STATES, AGENTS_REPORT_STATES, agentsToolSurface } from "./agents-surface.js";
import type { BuiltinToolSurface } from "./builtin-tool-catalog.js";
import type { ToolInvokeOptions } from "./registry/contract.js";
import type { ToolResult } from "./tool-spec.js";

/**
 * The agents tool: cross-session comms for this session's direct creator, direct children, running workers, and
 * same-workspace peer sessions. `send` and `reply` reach your direct creator, direct children, running workers, and
 * live peer sessions in the same canonical workspace; task control (`assign`, task receipts, `close`, and foreground
 * command interrupt) stays strictly one hop (direct creator and direct children only), and sessions in other
 * workspaces remain read-only. `list` shows the full creation tree on this machine (including grandchildren and
 * orphaned sessions whose creator ended). Sessions are reached through their mailbox; a worker through its
 * dispatcher's worker channel, as a steer at its next turn boundary. `inbox` reads the mail that would otherwise reach
 * this session when its turn ends. `withdraw` takes back a message or reply its recipient's model has not read yet,
 * and `replaces` on a send or reply does that for the mail the new one supersedes. The operator's taskboard is not
 * reachable here.
 */

const ACTIONS = AGENTS_ACTIONS;
const REPORT_STATES = AGENTS_REPORT_STATES;
const RECEIPT_STATES = AGENTS_RECEIPT_STATES;

interface AgentsToolDeps {
	dispatch?: DispatchContract;
}

const NO_HOST =
	"agents: agent mail is not running for this session yet (it starts with the session); try again after this turn";

function text(args: Record<string, unknown>, key: string): string | undefined {
	const value = args[key];
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function strings(args: Record<string, unknown>, key: string): string[] | undefined {
	const value = args[key];
	const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	const list = raw.filter((entry): entry is string => typeof entry === "string").map((entry) => entry.trim());
	const kept = list.filter((entry) => entry.length > 0);
	return kept.length === 0 ? undefined : kept;
}

function quotedUntrusted(value: string): string {
	return JSON.stringify(value.replace(/[\u007f-\u009f]/gu, "")).replaceAll("</", "<\\/");
}

function displayTarget(target: string, hostId?: string): string {
	if (hostId === undefined || hostId.length === 0 || target.includes("@")) return target;
	return `${target}@${hostId}`;
}

function sendResult(verb: string, result: MailSendResult): ToolResult {
	const to = displayTarget(result.to, result.hostId);
	const hostDetail = result.hostId === undefined ? {} : { hostId: result.hostId };
	if (result.status === "refused")
		return {
			kind: "error",
			message: `agents: ${verb} to ${to} refused: ${result.reason}`,
			details: {
				status: "refused",
				to: result.to,
				...hostDetail,
				...(result.id === null ? {} : { id: result.id }),
			},
		};
	const tail =
		result.status === "accepted"
			? `accepted by ${to} (mail ${result.id})`
			: `in ${to}'s mailbox, not answered yet (mail ${result.id}): ${result.reason}`;
	return {
		kind: "ok",
		output: `${verb}: ${tail}`,
		details: { status: result.status, to: result.to, ...hostDetail, id: result.id },
	};
}

type WithdrawAnswer = Exclude<MailWithdrawResult, { status: "refused" }>;

/** What a withdraw came to, in one line; "already delivered" is an answer, not a failure. */
function withdrawLine(result: WithdrawAnswer): string {
	const to = displayTarget(result.to, result.hostId);
	if (result.status === "pending")
		return `withdraw: in ${to}'s mailbox, not answered yet (mail ${result.mailId}): ${result.reason}`;
	if (result.status === "withdrawn") return `withdraw: withdrawn from ${to} (mail ${result.mailId})`;
	return `withdraw: mail ${result.mailId} was already delivered to ${to}; nothing changed`;
}

async function withdraw(host: MailHost, args: Record<string, unknown>): Promise<ToolResult> {
	const mailId = text(args, "mailId") ?? text(args, "replaces");
	if (mailId === undefined)
		return { kind: "error", message: "agents: withdraw needs mailId (the mail id your send or reply returned)" };
	const result = await host.withdraw({ mailId });
	const hostDetail = result.hostId === undefined ? {} : { hostId: result.hostId };
	if (result.status === "refused") {
		const targetSuffix =
			result.hostId !== undefined
				? ` (${result.to !== null ? displayTarget(result.to, result.hostId) : `@${result.hostId}`})`
				: "";
		return {
			kind: "error",
			message: `agents: withdraw of mail ${mailId}${targetSuffix} refused: ${result.reason}`,
			details: {
				status: "refused",
				mailId,
				...(result.to === null ? {} : { to: result.to }),
				...hostDetail,
			},
		};
	}
	return {
		kind: "ok",
		output: withdrawLine(result),
		details: { status: result.status, to: result.to, ...hostDetail, mailId },
	};
}

/**
 * A send or reply that names the mail it `replaces`: that one is withdrawn first, then the new one is sent, and the
 * result says what each came to. The new mail goes even when the old one was already read. A refused withdraw sends
 * nothing: the id was not this session's to withdraw, so the call is the model's to correct.
 */
async function sendReplacing(
	host: MailHost,
	verb: string,
	replaces: string | undefined,
	send: () => Promise<MailSendResult>,
): Promise<ToolResult> {
	if (replaces === undefined) return sendResult(verb, await send());
	const taken = await host.withdraw({ mailId: replaces });
	if (taken.status === "refused")
		return {
			kind: "error",
			message: `agents: ${verb} not sent: replaces ${replaces} refused: ${taken.reason}`,
			details: {
				status: "refused",
				replaces: {
					mailId: replaces,
					status: "refused",
					...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
				},
			},
		};
	const sent = sendResult(verb, await send());
	const replaced = {
		mailId: replaces,
		status: taken.status,
		...(taken.hostId === undefined ? {} : { hostId: taken.hostId }),
	};
	if (sent.kind === "error")
		return {
			kind: "error",
			message: `${sent.message}. Before that: ${withdrawLine(taken)}`,
			details: { ...sent.details, replaces: replaced },
		};
	if (sent.kind !== "ok") return sent;
	const lines = [withdrawLine(taken), sent.output];
	if (taken.status === "delivered")
		lines.push(`mail ${replaces} was already read, so ${displayTarget(taken.to, taken.hostId)} has it and the new mail`);
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: { ...sent.details, replaces: replaced },
	};
}

const ACTIVE_TOOL_LABEL_MAX_CHARS = 24;
const ACTIVE_TOOL_SILENCE_WARNING_SEC = 120;

function sanitizeToolLabel(raw: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escapes and control chars from rendered labels.
	const stripped = raw.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, "").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");
	const trimmed = stripped.trim().slice(0, ACTIVE_TOOL_LABEL_MAX_CHARS);
	return trimmed.length > 0 ? trimmed : "tool";
}

function formatActiveBytes(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function formatActiveToolSummary(active: ActiveToolSnapshot, now: number): string {
	const tool = sanitizeToolLabel(active.tool);
	const elapsedSec = Math.max(0, Math.floor((now - active.startedAt) / 1000));
	const silentSec = Math.max(0, Math.floor((now - (active.lastOutputAt ?? active.startedAt)) / 1000));
	const parts: string[] = [];
	if (active.bytes === null) {
		parts.push(`${tool} ${elapsedSec}s`, "output unknown");
	} else if (active.bytes > 0 && active.lastOutputAt !== null) {
		parts.push(`${tool} ${elapsedSec}s`, formatActiveBytes(active.bytes), `silent ${silentSec}s`);
	} else {
		parts.push(`${tool} ${elapsedSec}s`, `no output yet (${elapsedSec}s)`);
	}
	if (active.bytes !== null && silentSec >= ACTIVE_TOOL_SILENCE_WARNING_SEC) {
		parts.push("check progress");
	}
	if (active.others > 0) {
		parts.push(`+${active.others} other ${active.others === 1 ? "call" : "calls"}`);
	}
	return parts.join(" · ");
}

function listingLine(entry: AgentListing, depth: number, now: number): string {
	const address = displayTarget(entry.address, entry.remoteHostId);
	const name = entry.name === undefined ? "" : ` ${quotedUntrusted(entry.name)}`;
	const task = entry.task === undefined ? undefined : `task ${entry.task.id} ${entry.task.state}`;
	const role =
		entry.relation === "foreign"
			? "read-only"
			: entry.relation === "team"
				? "workspace-peer (message only)"
				: entry.relation;
	const orphan = entry.orphaned === true ? "orphaned (creator ended; operator acts from rail)" : undefined;
	const active = entry.activeTool === undefined ? undefined : formatActiveToolSummary(entry.activeTool, now);
	const routes = entry.teamRoutes === undefined ? undefined : `team routes ${entry.teamRoutes}`;
	const facts = [role, orphan, entry.state, entry.surface, entry.cwd, task, routes, active].filter(
		(fact) => fact !== undefined,
	);
	return `${"  ".repeat(depth)}- ${address}${name} ${facts.join(" ")}`;
}

type TreeSelf = { address: string; createdBy?: string };

/** Each listing under its creator, indented by depth; `self` is this session's own line. */
function treeLines(entries: readonly AgentListing[], self: TreeSelf | undefined, now: number): string[] {
	const nodes: Array<AgentListing | TreeSelf> = self === undefined ? [...entries] : [self, ...entries];
	return treeOrder(
		nodes,
		(entry) => entry.address,
		(entry) => entry.createdBy,
	).map(({ node, depth }) =>
		node === self
			? `${"  ".repeat(depth)}- ${node.address} (this session)`
			: listingLine(node as AgentListing, depth, now),
	);
}

function taskLine(
	task: MailTaskView,
	side: "assigned" | "held",
	remoteHostByAddress: ReadonlyMap<string, string>,
): string {
	const assignee = displayTarget(task.assignee, remoteHostByAddress.get(task.assignee));
	const assigner = displayTarget(task.assigner, remoteHostByAddress.get(task.assigner));
	const who = side === "assigned" ? `to ${assignee}` : `from ${assigner}`;
	const role = task.role === undefined ? "" : ` role=${task.role}`;
	const deps = task.dependsOn.length === 0 ? "" : ` after ${task.dependsOn.join(",")}`;
	const deadline = task.deadlineAt === undefined ? "" : ` deadline ${task.deadlineAt}`;
	const acceptance = task.acceptance === undefined ? "" : ` acceptance=${quotedUntrusted(task.acceptance)}`;
	let notePart = "";
	if (task.note !== undefined && task.assignmentNote !== undefined && task.note !== task.assignmentNote) {
		notePart = `: ${quotedUntrusted(task.note)} (brief: ${quotedUntrusted(task.assignmentNote)})`;
	} else {
		const effectiveNote = task.note ?? task.assignmentNote;
		if (effectiveNote !== undefined) notePart = `: ${quotedUntrusted(effectiveNote)}`;
	}
	return `- ${task.taskId} ${task.state} ${who}${role}${deps}${deadline} ${quotedUntrusted(task.title)}${acceptance}${notePart}`;
}

/** Workers this session dispatched that are still queued or running, as addresses. */
function ownedWorkers(dispatch: DispatchContract | undefined, sessionId: string): RunEnvelope[] {
	if (dispatch === undefined) return [];
	const ownership = dispatchOwnership(dispatchOwnerOf(dispatch, sessionId));
	return dispatch.listRuns(undefined, (run) => !runRecordEnded(run) && ownership.ownsRun(run)).slice(0, 64);
}

/** A worker address to the run it names: the run itself, or the seat `/<m>` of that run's collective. */
function workerRun(dispatch: DispatchContract | undefined, sessionId: string, to: string): RunEnvelope | string {
	if (dispatch === undefined) return "this session cannot reach workers: it has no dispatch";
	const { runId, seat } = addressedWorker(to as `worker:${string}`);
	const ownership = dispatchOwnership(dispatchOwnerOf(dispatch, sessionId));
	const named = dispatch.getRun(runId);
	if (named === null || !ownership.ownsRun(named))
		return `run ${runId} is not a running worker this session dispatched; only its dispatcher can message it`;
	if (seat === undefined) {
		if (runRecordEnded(named))
			return `run ${runId} is not a running worker this session dispatched; only its dispatcher can message it`;
		return named;
	}
	const collective = named.ledgerLocator;
	if (collective === undefined || collective === null)
		return `run ${runId} is not part of a collective with seat ${seat}`;
	const member = dispatch
		.listRuns(undefined, (run) => !runRecordEnded(run) && ownership.ownsRun(run))
		.find(
			(run) =>
				run.ledgerLocator?.ledger === collective.ledger &&
				run.ledgerLocator?.collective === collective.collective &&
				run.ledgerLocator?.member === seat,
		);
	return member ?? `seat ${seat} of run ${runId} has no running worker this session dispatched`;
}

function sendToWorker(deps: AgentsToolDeps, sessionId: string, to: string, message: string): ToolResult {
	const run = workerRun(deps.dispatch, sessionId, to);
	if (typeof run === "string") return { kind: "error", message: `agents: send to ${to} refused: ${run}` };
	try {
		deps.dispatch?.steer(run.id, message);
	} catch (error) {
		return {
			kind: "error",
			message: `agents: send to ${to} refused: ${error instanceof Error ? error.message : String(error)}`,
		};
	}
	return {
		kind: "ok",
		output: `send: queued for worker:${run.id}; it reads the message at its next turn boundary and answers on its board or in its report.`,
		details: { status: "accepted", to: `worker:${run.id}` },
	};
}

function remoteCardLine(card: RemoteSessionCard, hostId: string): string {
	const address = displayTarget(card.address, hostId);
	const name = card.name === undefined ? "" : ` ${quotedUntrusted(card.name)}`;
	const role = card.relation === "peer" ? "workspace-peer (message only)" : card.relation;
	const facts = [role, card.state, card.surface].filter((fact) => fact !== undefined);
	return `- ${address}${name} ${facts.join(" ")}`;
}

function renderRemoteList(result: RemoteListResult): ToolResult {
	if (!result.ok) {
		return {
			kind: "error",
			message: `agents: list @${result.hostId} failed: ${result.reason}`,
			details: { hostId: result.hostId, reason: result.reason },
		};
	}
	const header = `Allowed sessions on fleet host @${result.hostId} (address as session:<id>@${result.hostId}; direct children support task control and status watching, same-workspace peers support send/reply only):`;
	const rows =
		result.sessions.length === 0
			? ["- none reachable"]
			: result.sessions.map((card) => remoteCardLine(card, result.hostId));
	const output = [header, UNTRUSTED_CONTENT_BANNER, "<remote-sessions>", ...rows, "</remote-sessions>"].join("\n");
	return {
		kind: "ok",
		output,
		details: {
			hostId: result.hostId,
			count: result.sessions.length,
			sessions: result.sessions.map((card) => ({
				address: displayTarget(card.address, result.hostId),
				sessionAddress: card.address,
				hostId: result.hostId,
				relation: card.relation,
				state: card.state,
				...(card.surface !== undefined ? { surface: card.surface } : {}),
				...(card.name !== undefined ? { name: card.name } : {}),
			})),
		},
	};
}

async function listRemote(host: MailHost, rawTo: string, signal?: AbortSignal): Promise<ToolResult> {
	if (!rawTo.startsWith("@")) {
		return {
			kind: "error",
			message: `agents: list takes an optional remote host selector to="@<hostId>" (got ${JSON.stringify(rawTo)}); omit \`to\` to list local and known routed sessions`,
		};
	}
	const parsed = parseHostSelector(rawTo);
	if (!parsed.ok) return { kind: "error", message: `agents: ${parsed.reason}` };
	const result = await host.listRemote(parsed.hostId, signal);
	return renderRemoteList(result);
}

function listLocal(host: MailHost, deps: AgentsToolDeps, sessionId: string): ToolResult {
	const now = Date.now();
	const entries = host.list();
	const creator = host.creator();
	const self: TreeSelf = { address: `session:${sessionId}`, ...(creator !== null ? { createdBy: creator } : {}) };
	const workers: AgentListing[] = ownedWorkers(deps.dispatch, sessionId).map((run) => ({
		address: `worker:${run.id}`,
		relation: "worker",
		reachable: run.status === "running",
		createdBy: `session:${sessionId}`,
		name: run.agentId,
		state: run.status === "queued" ? "idle" : "working",
		surface: "worker",
		...(run.host?.kind === "ssh" && run.host.host !== undefined ? { cwd: `ssh ${run.host.host}` } : {}),
	}));
	const all = [...entries, ...workers];
	const reachable = all.filter((entry) => entry.reachable).length;
	const foreign = entries.filter((entry) => entry.relation === "foreign").length;
	const registeredHosts = host.registeredHosts();
	const lines = [
		`The creation tree around session:${sessionId} (send/reply reach your direct creator, direct children, running workers, and same-workspace peer sessions; assign, task receipts, close, and foreground command interrupt stay strictly one hop to direct children or creator; other-workspace sessions are read-only):`,
		...(all.length === 0 ? ["- none yet"] : treeLines(all, self, now)),
		...(registeredHosts.length === 0
			? []
			: [
					`Registered fleet hosts (${registeredHosts.join(", ")}): discover remote sessions with action="list", to="@<hostId>".`,
				]),
	];
	return {
		kind: "ok",
		output: lines.join("\n"),
		details: {
			reachable,
			foreign,
			...(registeredHosts.length === 0 ? {} : { registeredHosts }),
		},
	};
}

function localStatus(host: MailHost): ToolResult {
	const { assigned, held } = host.tasks();
	const now = Date.now();
	const listings = host.list();
	const remoteHostByAddress = new Map<string, string>();
	for (const entry of listings) {
		if (entry.remoteHostId !== undefined) remoteHostByAddress.set(entry.address, entry.remoteHostId);
	}
	const activeChildren = listings.filter((entry) => entry.activeTool !== undefined);
	const lines = [
		"Tasks this session assigned:",
		...(assigned.length === 0 ? ["- none"] : assigned.map((task) => taskLine(task, "assigned", remoteHostByAddress))),
		"Tasks this session holds:",
		...(held.length === 0 ? ["- none"] : held.map((task) => taskLine(task, "held", remoteHostByAddress))),
		...(activeChildren.length === 0
			? []
			: [
					"Active child tools:",
					...activeChildren.map(
						(entry) =>
							`- ${displayTarget(entry.address, entry.remoteHostId)} ${formatActiveToolSummary(entry.activeTool as ActiveToolSnapshot, now)}`,
					),
				]),
	];
	return { kind: "ok", output: lines.join("\n"), details: { assigned: assigned.length, held: held.length } };
}

function watchSecondsArg(args: Record<string, unknown>): number | string {
	const raw = args.timeoutSeconds;
	if (raw === undefined) return 0;
	if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 60 || (raw > 0 && raw < 1)) {
		return "timeoutSeconds for status watch must be 0 (one-shot) or from 1 to 60 seconds";
	}
	return Math.floor(raw);
}

function formatWatchTaskLines(task: TaskView, hostId: string): string[] {
	const lines = [
		`- taskId=${task.taskId} state=${task.state} title=${quotedUntrusted(task.title)}`,
		`  assigner=${task.assigner} assignee=${displayTarget(task.assignee, hostId)} updatedAt=${task.updatedAt}`,
		`  note=${quotedUntrusted(task.note)}`,
		`  assignmentNote=${quotedUntrusted(task.assignmentNote)}`,
	];
	if (task.acceptance !== undefined) lines.push(`  acceptance=${quotedUntrusted(task.acceptance)}`);
	if (task.role !== undefined) lines.push(`  role=${task.role}`);
	lines.push(`  dependsOn=${task.dependsOn.length === 0 ? "none" : task.dependsOn.join(", ")}`);
	if (task.deadlineAt !== undefined) lines.push(`  deadlineAt=${task.deadlineAt}`);
	return lines;
}

function formatWatchView(
	view: SessionView,
	hostId: string,
	now: number,
	meta?: { stale?: boolean; endCode?: string },
): string {
	const target = displayTarget(view.address, hostId);
	const namePart = view.name === undefined ? "" : ` ${quotedUntrusted(view.name)}`;
	const summaryParts = [
		view.state,
		view.surface,
		meta?.stale === true ? "stale (reconnecting)" : undefined,
		meta?.endCode !== undefined ? `end=${meta.endCode}` : undefined,
	].filter((part) => part !== undefined);
	const activeToolText = view.activeTool === undefined ? "none" : formatActiveToolSummary(view.activeTool, now);
	const taskLines =
		view.tasks.length === 0 ? ["- none"] : view.tasks.flatMap((task) => formatWatchTaskLines(task, hostId));
	const lines = [
		`Remote status for ${target}${namePart} (${summaryParts.join(", ")}):`,
		UNTRUSTED_CONTENT_BANNER,
		"<remote-status>",
		`session: ${target}${namePart} state=${view.state}${view.surface === undefined ? "" : ` surface=${view.surface}`}`,
		`activeTool: ${activeToolText}`,
		`tasks (${view.tasks.length}):`,
		...taskLines,
		"</remote-status>",
	];
	return lines.join("\n");
}

function formatWatchResult(result: RemoteWatchResult, now: number): ToolResult {
	if (!result.ok) {
		const target = displayTarget(result.target, result.hostId);
		return {
			kind: "error",
			message: `agents: status for ${target} failed: ${result.reason}`,
			details: {
				target: result.target,
				...(result.hostId === undefined ? {} : { hostId: result.hostId }),
				reason: result.reason,
			},
		};
	}
	const output = formatWatchView(result.view, result.hostId, now, {
		...(result.stale === true ? { stale: true } : {}),
		...(result.endCode === undefined ? {} : { endCode: result.endCode }),
	});
	return {
		kind: "ok",
		output,
		details: {
			hostId: result.hostId,
			target: displayTarget(result.target, result.hostId),
			sessionAddress: result.target,
			state: result.view.state,
			...(result.view.name === undefined ? {} : { name: result.view.name }),
			...(result.view.surface === undefined ? {} : { surface: result.view.surface }),
			...(result.view.activeTool === undefined ? {} : { activeTool: result.view.activeTool }),
			tasks: result.view.tasks,
			...(result.stale === true ? { stale: true } : {}),
			...(result.endCode === undefined ? {} : { endCode: result.endCode }),
		},
	};
}

async function watchRemoteStatus(
	host: MailHost,
	to: string,
	args: Record<string, unknown>,
	options?: ToolInvokeOptions,
): Promise<ToolResult> {
	const seconds = watchSecondsArg(args);
	if (typeof seconds === "string") return { kind: "error", message: `agents: ${seconds}` };
	const onUpdate = options?.onUpdate;
	const finalResult = await host.watchRemote(
		to,
		seconds,
		onUpdate === undefined
			? undefined
			: (snapshot) => {
					if (snapshot.ok) onUpdate(formatWatchResult(snapshot, Date.now()));
				},
		options?.signal,
	);
	return formatWatchResult(finalResult, Date.now());
}

/** The mail waiting for the turn boundary, in full; reading it here is its delivery. */
function inbox(host: MailHost): ToolResult {
	const mails = host.inbox();
	return {
		kind: "ok",
		output: mails.length === 0 ? "No mail is waiting." : mails.map((mail) => mail.text).join("\n\n"),
		details: { mails: mails.length },
	};
}

function timeoutArg(args: Record<string, unknown>): number | undefined | string {
	const seconds = args.timeoutSeconds;
	if (seconds === undefined) return undefined;
	if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 1 || seconds * 1000 > TASK_TIMEOUT_MAX_MS)
		return `timeoutSeconds must be a number of seconds from 1 to ${TASK_TIMEOUT_MAX_MS / 1000}`;
	return Math.round(seconds * 1000);
}

async function assign(host: MailHost, args: Record<string, unknown>): Promise<ToolResult> {
	const to = text(args, "to");
	const title = text(args, "title");
	if (to === undefined || title === undefined)
		return {
			kind: "error",
			message: 'agents: assign needs to (a session) and title, e.g. to="session:<id>", title="..."',
		};
	if (isWorkerAddress(to))
		return {
			kind: "error",
			message: `agents: assign goes to a session; message a worker with action="send", or assign the task to a session that dispatches a worker for it (role)`,
		};
	const timeoutMs = timeoutArg(args);
	if (typeof timeoutMs === "string") return { kind: "error", message: `agents: ${timeoutMs}` };
	const deadlineAt = text(args, "deadlineAt");
	if (deadlineAt !== undefined && timeoutMs !== undefined)
		return { kind: "error", message: "agents: pass deadlineAt or timeoutSeconds, not both" };
	const deadline = deadlineAt === undefined ? undefined : new Date(deadlineAt);
	if (deadline !== undefined && Number.isNaN(deadline.getTime()))
		return { kind: "error", message: `agents: deadlineAt ${deadlineAt} is not a date and time` };
	const notifyOn = strings(args, "notifyOn");
	const unknownState = notifyOn?.find((state) => !(RECEIPT_STATES as readonly string[]).includes(state));
	if (unknownState !== undefined)
		return { kind: "error", message: `agents: notifyOn takes ${RECEIPT_STATES.join(", ")}; got ${unknownState}` };
	const optional = {
		taskId: text(args, "taskId"),
		acceptance: text(args, "acceptance"),
		role: text(args, "role"),
		dependsOn: strings(args, "dependsOn"),
		reportTo: text(args, "reportTo"),
	};
	const result = await host.assign({
		to,
		title,
		note: text(args, "note") ?? title,
		...Object.fromEntries(Object.entries(optional).filter(([, value]) => value !== undefined)),
		...(deadline === undefined ? {} : { deadlineAt: deadline.toISOString() }),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
		...(notifyOn === undefined ? {} : { notifyOn: notifyOn as (typeof RECEIPT_STATES)[number][] }),
	});
	return sendResult("assign", result);
}

async function report(host: MailHost, args: Record<string, unknown>, state: string): Promise<ToolResult> {
	const taskId = text(args, "taskId");
	if (taskId === undefined) return { kind: "error", message: "agents: status with a state needs taskId" };
	if (!(REPORT_STATES as readonly string[]).includes(state))
		return { kind: "error", message: `agents: state takes ${REPORT_STATES.join(", ")}; got ${state}` };
	const assigner = text(args, "assigner");
	const note = text(args, "note");
	const reported = await host.report({
		taskId,
		state: state as (typeof REPORT_STATES)[number],
		...(assigner === undefined ? {} : { assigner }),
		...(note === undefined ? {} : { note }),
	});
	if (reported.reason !== null) return { kind: "error", message: `agents: ${reported.reason}` };
	if (reported.receipt === null)
		return {
			kind: "ok",
			output: `task ${taskId} is ${state}; its assigner did not ask for a ${state} receipt`,
			details: { taskId, state },
		};
	return sendResult(`task ${taskId} ${state} receipt`, reported.receipt);
}

export function createAgentsTool(deps: AgentsToolDeps): BuiltinToolSurface {
	return {
		...agentsToolSurface,
		async run(args, options): Promise<ToolResult> {
			const action = typeof args.action === "string" ? args.action : "";
			if (!(ACTIONS as readonly string[]).includes(action))
				return { kind: "error", message: `agents: action must be one of ${ACTIONS.join(", ")}; got '${action}'` };
			const sessionId = options?.sessionId;
			const host = sessionId === undefined ? undefined : mailHost(sessionId);
			if (sessionId === undefined || host === undefined) return { kind: "error", message: NO_HOST };
			switch (action) {
				case "list": {
					const to = text(args, "to");
					return to === undefined ? listLocal(host, deps, sessionId) : listRemote(host, to, options?.signal);
				}
				case "send": {
					const to = text(args, "to");
					const message = text(args, "text");
					if (to === undefined || message === undefined)
						return { kind: "error", message: 'agents: send needs to and text, e.g. to="creator", text="..."' };
					const replaces = text(args, "replaces");
					if (isWorkerAddress(to)) {
						// A worker takes a message as a steer through its dispatcher, which no mailbox holds to take back.
						if (replaces !== undefined)
							return {
								kind: "error",
								message: `agents: send to ${to} refused: replaces withdraws session mail, and a message to a worker cannot be withdrawn; send without replaces`,
							};
						return sendToWorker(deps, sessionId, to, message);
					}
					return sendReplacing(host, "send", replaces, () => host.send({ to, text: message, urgent: args.urgent === true }));
				}
				case "assign":
					return assign(host, args);
				case "status": {
					const state = text(args, "state");
					const to = text(args, "to");
					if (state !== undefined) {
						if (to !== undefined) {
							return {
								kind: "error",
								message:
									"agents: status with `state` reports a local held task and cannot be combined with `to`; omit `to` to report a held task, or omit `state` to watch a remote child",
							};
						}
						return report(host, args, state);
					}
					return to === undefined ? localStatus(host) : watchRemoteStatus(host, to, args, options);
				}
				case "inbox":
					return inbox(host);
				case "withdraw":
					return withdraw(host, args);
				default: {
					const inReplyTo = text(args, "inReplyTo");
					const message = text(args, "text");
					if (inReplyTo === undefined || message === undefined)
						return { kind: "error", message: "agents: reply needs inReplyTo (the mail id) and text" };
					return sendReplacing(host, "reply", text(args, "replaces"), () =>
						host.reply({ inReplyTo, text: message, urgent: args.urgent === true }),
					);
				}
			}
		},
	};
}
