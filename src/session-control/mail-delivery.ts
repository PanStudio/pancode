// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Where agent mail meets the turn engine: the one seam the TUI, headless run and ACP share. It keeps the current
 * session's mail host open (`src/domains/agentives/mail-host.ts`) and hands what that host admitted to the model:
 *
 *   idle   a fresh turn, through the machine-turn door a scheduled job uses, so an attended host projects it
 *   busy   the follow-up queue, which the run takes at its next turn boundary
 *   urgent the steering queue, which the run takes at its next steering slot: mail its sender marked urgent, a task
 *          receipt for its assigner, and a reply
 *
 * Mail that waits in the follow-up queue announces itself: one short notice at the next steering slot names what is
 * waiting and the `agents` inbox action that reads it now. While that notice is still queued a later arrival replaces
 * it instead of adding a second; once the run took it, the next arrival gets a fresh one. The inbox action takes every
 * mail still waiting for the turn boundary (queued follow-ups, and deliveries no queue has taken yet) out of the queue
 * and returns it as the tool's result, so it does not arrive a second time; a task read that way counts as injected
 * and is settled from the run in flight. Everything this seam steers also wakes a tool that is only waiting (a monitor
 * wait, a job wait, an attached dispatch), as an operator's steer does. Its follow-ups never do.
 *
 * A sender can take a message or reply back while the model has not read it. The host asks this seam, which gives the
 * mail up from wherever it still waits: its own list of deliveries no queue has taken, the follow-up queue or the
 * steering queue. The queue entry goes, the waiting-mail notice is brought in line, and the transcript says the sender
 * withdrew it. A mail a run or turn already took, or `inbox` handed over, stays delivered and the sender is told so.
 *
 * Every path is PanCode's own queue or turn admission. Nothing is typed into a terminal, and nothing reaches an
 * approval card: a card answers only the operator's key handler, and the queues are deaf to it. A headless run never
 * starts a turn of its own; mail that finds it idle waits for a run that never comes, and a task it held fails with
 * a receipt when the session closes.
 *
 * A task carried by a turn or run that ends without the model reporting it is settled from how that turn ended.
 *
 * A held task's deadline stops the work on it. A task still waiting in the queue is withdrawn unrun, and a mail turn
 * still being prepared is stopped through its own signal; one a run carries is stopped through the loop's cancel, the
 * path Esc takes, so the running tool call dies with the turn. Once that run settles the model gets the deadline
 * notice as mail. A headless run takes the same cancel and, never starting a turn of its own, keeps only the cancel's
 * reason in its transcript. Detached worker batches outlive a turn cancel; the timeout receipt names them. The other
 * tasks the stopped turn carried stay open: each is handed to the model again once that turn has settled.
 */
import { randomUUID } from "node:crypto";
import { JobClockExpired } from "../core/job-types.js";
import type { TeamRouting } from "../core/session-routing.js";
import { MAIL_HOST_ORIGIN } from "../core/turn-origin.js";
import { type MailDelivery, type MailHost, mailIdsIn, openMailHost } from "../domains/agentives/index.js";
import { setSessionLiveTeamRoutes } from "../lib/heartbeat/heartbeat.js";
import type { ChatLoop, ChatLoopEvent } from "./chat-loop.js";
import { type TurnPhase, turnIsOver } from "./turn-state.js";

/** How often the seam looks for a session change, and retries mail a busy or blocked loop could not take. */
const RECONCILE_MS = 1000;

/** How many waiting mails the notice names before it only counts the rest: it stays one line. */
const NOTICE_ITEMS = 4;

/** When this process started, for telling a session it created from one it resumed. */
const PROCESS_STARTED_MS = Date.now() - process.uptime() * 1000;

/** The session's live routes, as the mail host moves them for its lead (#99). */
export interface TeamRouteSeat {
	take(team: TeamRouting): { refusal: string } | { mainMoved: boolean };
	/** Keys the lead's table names that this session's own pins keep. */
	pins(): string[];
}

interface MailDeliveryDeps {
	teamRoutes?: TeamRouteSeat | undefined;
	sessionId(): string | null;
	/** The current session's `createdAt`. */
	sessionCreatedAt(): string | null;
	/** True when the current session has no prior model turns yet (excludes resumed transcripts). */
	sessionFresh?(): boolean;
	/** The current session's record. */
	readEntries(): ReadonlyArray<unknown>;
	/** Late-bound: the loop's API exists once composition returns. */
	api(): ChatLoop;
	isStreaming(): boolean;
	/** True from the moment a turn is being prepared, when its route may already be chosen, until it ends. */
	isTurnActive(): boolean;
	/** True while the active run is being cancelled (for example during a session switch settlement). */
	isCancelling?(): boolean;
	/** The queue entry's id, or null when the run could not take it (it ended in the same instant). */
	queueFollowUp(text: string, origin: string): string | null;
	steer(text: string, origin: string, interruptCommand?: boolean): string | null;
	headless: boolean;
	emitNotice(text: string): void;
}

type ActiveToolSnapshot = NonNullable<Parameters<NonNullable<MailHost["setActiveTool"]>>[0]>;
type ActiveToolName = ActiveToolSnapshot["tool"];

const KNOWN_ACTIVE_TOOLS: ReadonlySet<ActiveToolName> = new Set([
	"bash",
	"run_script",
	"verify",
	"monitor",
	"dispatch",
	"gateway",
]);

interface TrackedActiveTool {
	tool: ActiveToolName;
	rawToolName: string;
	foregroundCommand: boolean;
	startedAt: number;
	order: number;
	lastOutputAt: number | null;
	bytes: number | null;
}

function classifyActiveTool(toolName: string, args: unknown): ActiveToolName {
	if (toolName === "gateway") {
		if (args !== null && typeof args === "object" && !Array.isArray(args)) {
			const record = args as Record<string, unknown>;
			if (record.op === "call" && typeof record.capability === "string") {
				const capability = record.capability.trim();
				if (KNOWN_ACTIVE_TOOLS.has(capability as ActiveToolName)) return capability as ActiveToolName;
			}
		}
		return "gateway";
	}
	return KNOWN_ACTIVE_TOOLS.has(toolName as ActiveToolName) ? (toolName as ActiveToolName) : "tool";
}

function isBackgroundBashCall(toolName: string, args: unknown): boolean {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return false;
	const record = args as Record<string, unknown>;
	if (toolName === "bash") return record.background === true;
	if (toolName === "gateway" && record.op === "call" && record.capability === "bash") {
		const inner = record.args;
		return (
			inner !== null &&
			typeof inner === "object" &&
			!Array.isArray(inner) &&
			(inner as Record<string, unknown>).background === true
		);
	}
	return false;
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function extractProgressBytes(rawToolName: string, partialResult: unknown): number | null {
	if (partialResult === null || typeof partialResult !== "object") return null;
	const details = (partialResult as { details?: unknown }).details;
	if (details === null || typeof details !== "object") return null;
	const progress = (details as { progress?: unknown }).progress;
	if (progress === null || typeof progress !== "object") return null;
	const record = progress as Record<string, unknown>;
	if (rawToolName === "bash") {
		return isNonNegativeSafeInt(record.outputBytes) ? record.outputBytes : null;
	}
	if (rawToolName === "run_script") {
		if (!isNonNegativeSafeInt(record.stdoutBytes) || !isNonNegativeSafeInt(record.stderrBytes)) return null;
		const total = record.stdoutBytes + record.stderrBytes;
		return Number.isSafeInteger(total) && total >= 0 ? total : null;
	}
	return null;
}

function selectActiveTool(activeTools: ReadonlyMap<string, TrackedActiveTool>): ActiveToolSnapshot | null {
	if (activeTools.size === 0) return null;
	let chosen: TrackedActiveTool | null = null;
	for (const candidate of activeTools.values()) {
		if (chosen === null) {
			chosen = candidate;
			continue;
		}
		if (candidate.foregroundCommand !== chosen.foregroundCommand) {
			if (candidate.foregroundCommand) chosen = candidate;
			continue;
		}
		if (
			candidate.startedAt < chosen.startedAt ||
			(candidate.startedAt === chosen.startedAt && candidate.order < chosen.order)
		) {
			chosen = candidate;
		}
	}
	if (chosen === null) return null;
	return {
		tool: chosen.tool,
		startedAt: chosen.startedAt,
		lastOutputAt: chosen.lastOutputAt,
		bytes: chosen.bytes,
		others: activeTools.size - 1,
	};
}

function runFailureNote(event: Extract<ChatLoopEvent, { type: "agent_end" }>): string | null {
	const aborted = (event as { pancodeAbortReason?: unknown }).pancodeAbortReason;
	if (typeof aborted === "string" && aborted.trim().length > 0)
		return `the run that carried it was aborted: ${aborted.trim()}`;
	for (let index = event.messages.length - 1; index >= 0; index -= 1) {
		const message = event.messages[index];
		if (message?.role !== "assistant") continue;
		const stop = (message as { stopReason?: unknown }).stopReason;
		if (stop === "error" || stop === "aborted") {
			const error = (message as { errorMessage?: unknown }).errorMessage;
			return `the run that carried it ended with ${stop}${typeof error === "string" && error.length > 0 ? `: ${error}` : ""}`;
		}
		break;
	}
	return null;
}

/** This session's detached worker batches, which a turn cancel does not stop. */
async function detachedBatchesOf(sessionId: string): Promise<string[]> {
	try {
		const { listDetachedBatches } = await import("../domains/dispatch/detached-batches.js");
		return listDetachedBatches({ owner: { sessionId } })
			.filter((batch) => batch.sessionId === sessionId)
			.map((batch) => batch.id);
	} catch {
		// The receipt then names no batch; the cancel itself already happened.
		return [];
	}
}

function runCarriedText(event: Extract<ChatLoopEvent, { type: "agent_end" }>, text: string): boolean {
	return event.messages.some((message) => {
		if (message?.role !== "user") return false;
		if (typeof message.content === "string") return message.content === text;
		return (
			Array.isArray(message.content) &&
			message.content.some((part) => part !== null && typeof part === "object" && "text" in part && part.text === text)
		);
	});
}

interface QueuedTask {
	entry: string;
	text: string;
	phase: "queued" | "injected" | "resubmitting";
}

/** A delivery waiting in the follow-up queue for the turn boundary, and the queue entry that holds it. */
interface WaitingMail {
	delivery: MailDelivery;
	entry: string;
}

/** A mail one of the run's queues holds, by its envelope id. A task is not withdrawn this way, so none is recorded. */
interface QueuedMail {
	origin: string;
	entry: string;
	/** It waits in the follow-up queue, so the waiting-mail notice names it. */
	waits: boolean;
}

/** One line naming the waiting mail, and the call that reads it before the turn ends. */
function waitingNotice(waiting: readonly WaitingMail[]): string {
	const one = waiting.length === 1;
	// A label quotes its sender's words; kept on one line, they cannot pose as a line of their own in the notice.
	const named = waiting
		.slice(0, NOTICE_ITEMS)
		.map(({ delivery }) => (delivery.label ?? delivery.origin).replace(/\s+/g, " ").trim());
	const rest = waiting.length - named.length;
	return `[PanCode mail host] ${one ? "1 mail" : `${waiting.length} mails`} waiting: ${named.join(", ")}${rest > 0 ? `, and ${rest} more` : ""}. Read ${one ? "it" : "them"} now with gateway(op="call", capability="agents", args={action:"inbox"}), or ${one ? "it arrives" : "they arrive"} when this turn ends.`;
}

export function createMailDelivery(deps: MailDeliveryDeps): () => void {
	let sessionId: string | null = null;
	let host: MailHost | null = null;
	let disposed = false;
	let pending: MailDelivery[] = [];
	/** Tasks handed to the running run through a queue, with their entry and injection phase. */
	const inRun = new Map<string, QueuedTask>();
	/** Every non-urgent delivery this seam put in the follow-up queue; pruned to what is still queued when read. */
	let waiting: WaitingMail[] = [];
	/** The queue entry of the last waiting-mail notice; it is replaced only while the run has not taken it. */
	let noticeEntry: string | null = null;
	/** Messages, replies and receipts this seam queued, steered ones included, for a sender's withdraw to find. */
	const queuedMail = new Map<string, QueuedMail>();
	/** Tasks the machine turn in flight carries, and that turn's own stop. */
	const inTurn = new Set<string>();
	let turnStop: AbortController | null = null;
	/** Deadline notices for the model, held until the run their deadline cancelled has settled. */
	let afterCancel: MailDelivery[] = [];
	/** Tasks a deadline's stop caught in the same turn as the expired one: handed back when that turn ends, not failed. */
	const spared = new Set<string>();
	/** Session-scoped active tool calls keyed by `toolCallId`, reduced to safe metadata for the sidecar. */
	const activeTools = new Map<string, TrackedActiveTool>();
	let toolOrderSeq = 0;
	let turnInFlight = false;
	/** Whether the run in flight still ends on the route it had before the lead's table. */
	let oldRouteRuns = false;
	/**
	 * How the last attempt of the turn out ended, read once that turn is over. A sender must never hear a task failed
	 * while a retry, a compaction or a continuation can still carry it out; the end of each one replaces this.
	 */
	let lastEnd: Extract<ChatLoopEvent, { type: "agent_end" }> | null = null;
	let unsubscribers: ReadonlyArray<(() => void) | undefined> = [];

	const publishActiveTool = (): void => {
		if (disposed || host === null || deps.sessionId() !== host.sessionId) return;
		host.setActiveTool?.(selectActiveTool(activeTools));
	};
	const clearActiveTools = (): void => {
		if (activeTools.size === 0) return;
		activeTools.clear();
		publishActiveTool();
	};

	const takeTeamRoutes = (id: string, team: TeamRouting): string | null => {
		const seat = deps.teamRoutes;
		const taken = seat?.take(team) ?? { refusal: "this session has no live routes" };
		if ("refusal" in taken) return taken.refusal;
		const rev = team.received?.rev;
		if (seat === undefined || rev === undefined) return null;
		if (taken.mainMoved) {
			oldRouteRuns = deps.isTurnActive();
			const when = oldRouteRuns ? "; the running turn ends on the old one" : "";
			deps.emitNotice(`[PanCode] The session that started this one changed its main route${when}. /model pins your own.`);
		}
		setSessionLiveTeamRoutes(id, () => {
			const pinned = seat.pins();
			if (pinned.length > 0) return { rev, state: "pinned", pinned };
			return { rev, state: oldRouteRuns && deps.isTurnActive() ? "in flight" : "adopted" };
		});
		return null;
	};

	const taskIdOf = (task: string): string => task.slice(task.indexOf("\n") + 1);
	const spareSiblings = (expired: string): void => {
		for (const task of inTurn) if (task !== expired) spared.add(task);
		for (const [task, info] of inRun) if (task !== expired && info.phase === "injected") spared.add(task);
	};
	/** Settle a task whose turn ended, or hand a spared one back to the model as still open. */
	const settle = (owner: MailHost | null, task: string, outcome: "done" | "failed", note: string): void => {
		if (!spared.delete(task)) {
			owner?.settled(task, outcome, note);
			return;
		}
		pending.push({
			id: randomUUID(),
			text: `[PanCode mail host] Task ${taskIdOf(task)} is still open and still yours: PanCode stopped the turn working on it only because another task in that turn reached its deadline. Continue it and report its status.`,
			origin: MAIL_HOST_ORIGIN,
			urgent: false,
			task,
		});
	};

	/**
	 * Bring the waiting-mail notice in line with what still waits. A notice the run has not taken is withdrawn and, while
	 * mail waits, steered again with the current list, so notices never stack. `arrived`: mail was just queued, so a
	 * notice goes out even when the run already took the last one.
	 */
	const syncNotice = (arrived: boolean): void => {
		const api = deps.api();
		const queued = new Set(api.queueEntries().map((entry) => entry.id));
		waiting = waiting.filter((item) => queued.has(item.entry));
		const prior = noticeEntry !== null && queued.has(noticeEntry) ? noticeEntry : null;
		if (prior !== null) api.removeQueuedEntry(prior, "withdrawn");
		noticeEntry =
			waiting.length > 0 && (arrived || prior !== null) ? deps.steer(waitingNotice(waiting), MAIL_HOST_ORIGIN) : null;
	};

	/** The inbox action: every mail still waiting for the turn boundary, taken out of the queue and counted delivered. */
	const takeWaiting = (): MailDelivery[] => {
		const current = host;
		if (disposed || current === null || deps.sessionId() !== current.sessionId) return [];
		const api = deps.api();
		// An entry the run already took, or the operator deleted, is no longer this action's to hand over.
		const taken = waiting.flatMap((item) => (api.removeQueuedEntry(item.entry, "taken") === null ? [] : [item.delivery]));
		waiting = [];
		taken.push(...pending.filter((delivery) => delivery.task === undefined || current.taskOpen(delivery.task)));
		pending = [];
		for (const delivery of taken) {
			if (delivery.task === undefined) continue;
			const info = inRun.get(delivery.task);
			// The tool's result carries the task into the run in flight, so it settles with that run as an injected one.
			if (info !== undefined) info.phase = "injected";
			else {
				current.claimed(delivery.task);
				inRun.set(delivery.task, { entry: delivery.id, text: delivery.text, phase: "injected" });
			}
		}
		syncNotice(false);
		return taken;
	};

	/**
	 * A sender's withdraw. The mail is given up only while the model cannot have read it: still in this seam's own list,
	 * or still an entry of the queue. An entry the run took, a mail `inbox` handed over and a mail a machine turn carries
	 * are delivered, and nothing is touched.
	 */
	const withdrawMail = (mailId: string): "withdrawn" | "delivered" => {
		const before = pending.length;
		pending = pending.filter((delivery) => delivery.id !== mailId || delivery.task !== undefined);
		// The operator never saw a mail no queue had taken, so its going is not announced.
		if (pending.length < before) return "withdrawn";
		const held = queuedMail.get(mailId);
		if (held === undefined) return "delivered";
		queuedMail.delete(mailId);
		// Removed as "withdrawn", which retires nothing: the queue's own notice for a machine entry says it was dropped
		// unrun by PanCode or the operator, and neither is what happened. The line below says what did.
		if (deps.api().removeQueuedEntry(held.entry, "withdrawn") === null) return "delivered";
		if (held.waits) syncNotice(false);
		deps.emitNotice(`[PanCode] ${held.origin} was withdrawn by its sender before this session read it.`);
		return "withdrawn";
	};

	const interruptTask = async (task: string, notice: string): Promise<string> => {
		const before = pending.length;
		pending = pending.filter((delivery) => delivery.task !== task);
		if (pending.length < before) return "it was still waiting to start on the assignee and was withdrawn before it ran";
		const api = deps.api();
		const info = inRun.get(task);
		if (info !== undefined && api.queueEntries().some((queued) => queued.id === info.entry)) {
			if (api.removeQueuedEntry(info.entry, "cancelled") !== null) {
				inRun.delete(task);
				syncNotice(false);
				return "it was still queued on the assignee and was withdrawn before it ran";
			}
		}
		const taskId = taskIdOf(task);
		if (inTurn.has(task) && turnStop !== null) {
			const streaming = deps.isStreaming();
			spareSiblings(task);
			// Aborting the machine turn's signal cancels through `loop.api.cancel` while preserving queued successors.
			turnStop.abort(new JobClockExpired(`Task ${taskId} reached its deadline`));
			if (!streaming) return "the assignee stopped the turn it was starting for it";
		} else if ((info === undefined && !inTurn.has(task)) || !deps.isStreaming()) {
			return "no turn on the assignee was working on it";
		} else {
			spareSiblings(task);
			api.cancel({
				reason: `Task ${taskId} reached its deadline; PanCode stopped the turn working on it.`,
				source: "job_clock",
				auditReason: "agent mail task deadline passed",
			});
		}
		afterCancel.push({ id: randomUUID(), text: notice, origin: MAIL_HOST_ORIGIN, urgent: false });
		const owner = sessionId;
		const detached = owner === null ? [] : await detachedBatchesOf(owner);
		return detached.length === 0
			? "the assignee cancelled the turn working on it"
			: `the assignee cancelled the turn working on it; its detached worker batches ${detached.join(", ")} keep running, since a turn cancel does not reach them`;
	};

	const onEvent = (event: ChatLoopEvent): void => {
		if (event.type === "tool_execution_start") {
			if (typeof event.toolCallId !== "string" || event.toolCallId.length === 0) return;
			if (deps.sessionId() !== sessionId) reconcile();
			if (sessionId === null) return;
			const tool = classifyActiveTool(event.toolName, event.args);
			const backgroundBash = isBackgroundBashCall(event.toolName, event.args);
			const directForeground = (event.toolName === "bash" && !backgroundBash) || event.toolName === "run_script";
			const gatewayForeground =
				event.toolName === "gateway" && !backgroundBash && (tool === "bash" || tool === "run_script");
			activeTools.set(event.toolCallId, {
				tool,
				rawToolName: event.toolName,
				foregroundCommand: directForeground || gatewayForeground,
				startedAt: Date.now(),
				order: ++toolOrderSeq,
				lastOutputAt: null,
				bytes: directForeground ? 0 : null,
			});
			publishActiveTool();
			return;
		}
		if (event.type === "tool_execution_update") {
			const tracked = typeof event.toolCallId === "string" ? activeTools.get(event.toolCallId) : undefined;
			if (tracked === undefined || tracked.bytes === null) return;
			const nextBytes = extractProgressBytes(tracked.rawToolName, event.partialResult);
			if (nextBytes === null || nextBytes <= tracked.bytes) return;
			tracked.bytes = nextBytes;
			tracked.lastOutputAt = Math.max(tracked.startedAt, Date.now());
			publishActiveTool();
			return;
		}
		if (event.type === "tool_execution_end") {
			if (typeof event.toolCallId === "string" && activeTools.delete(event.toolCallId)) {
				publishActiveTool();
			}
			return;
		}
		if (event.type === "queued_user_turn") {
			for (const info of inRun.values()) {
				if (info.text === event.text && info.phase === "queued") {
					info.phase = deps.isStreaming() ? "injected" : "resubmitting";
					break;
				}
			}
			return;
		}
		if (event.type === "agent_start") {
			for (const info of inRun.values()) if (info.phase === "resubmitting") info.phase = "injected";
			if (!disposed && pending.length > 0) setImmediate(pump);
			return;
		}
		if (event.type !== "agent_end") return;
		clearActiveTools();
		lastEnd = event;
	};

	const onTurnPhase = (next: TurnPhase, prev: TurnPhase): void => {
		if (prev.kind === "streaming" && next.kind !== "streaming") oldRouteRuns = false;
		if (lastEnd === null || !turnIsOver(next, prev)) return;
		const event = lastEnd;
		lastEnd = null;
		if (host === null || deps.sessionId() !== host.sessionId) return;
		const failure = runFailureNote(event);
		const outcome = failure === null ? "done" : "failed";
		const note = (failure ?? "the run that carried it ended without a status report").slice(0, 2000);
		const unrunNote = (failure ?? "the task was removed from the queue before it ran").slice(0, 2000);
		const stillQueued = new Set(
			deps
				.api()
				.queueEntries()
				.map((entry) => entry.id),
		);
		for (const [task, info] of [...inRun]) {
			if (info.phase === "injected" || runCarriedText(event, info.text)) {
				inRun.delete(task);
				settle(host, task, outcome, note);
				continue;
			}
			if (stillQueued.has(info.entry)) {
				info.phase = "queued";
				continue;
			}
			if (info.phase !== "queued") continue;
			inRun.delete(task);
			settle(host, task, "failed", unrunNote);
		}
		pending.push(...afterCancel);
		afterCancel = [];
		setImmediate(pump);
	};

	const reconcile = (): void => {
		if (disposed) return;
		if (unsubscribers.length === 0) {
			try {
				const api = deps.api();
				unsubscribers = [
					api.onEvent(onEvent),
					api.onTurnPhase(onTurnPhase),
					api.onSessionReset?.(() => {
						clearActiveTools();
						reconcile();
					}),
				];
			} catch {
				// The API is bound once composition returns; the next tick subscribes.
			}
		}
		const current = deps.sessionId();
		if (current !== sessionId) {
			const closing = host;
			host = null;
			pending = [];
			afterCancel = [];
			waiting = [];
			noticeEntry = null;
			queuedMail.clear();
			spared.clear();
			activeTools.clear();
			inRun.clear();
			inTurn.clear();
			oldRouteRuns = false;
			lastEnd = null;
			sessionId = current;
			closing?.setActiveTool?.(null);
			void closing?.close();
			if (current !== null) {
				const createdAt = Date.parse(deps.sessionCreatedAt() ?? "");
				const fresh = Number.isFinite(createdAt) && createdAt >= PROCESS_STARTED_MS - 50 && (deps.sessionFresh?.() ?? true);
				openMailHost({
					sessionId: current,
					fresh,
					interruptTask: (task, notice) =>
						sessionId === current && !disposed
							? interruptTask(task, notice)
							: Promise.resolve("the assignee session was switched away"),
					takeWaiting: () => (sessionId === current && !disposed ? takeWaiting() : []),
					readMail: () => new Set(deps.readEntries().flatMap((entry) => mailIdsIn(JSON.stringify(entry)))),
					takeTeamRoutes: (team) =>
						sessionId === current && deps.sessionId() === current && !disposed
							? takeTeamRoutes(current, team)
							: "the session was switched away",
					withdraw: (mailId) => (sessionId === current && !disposed ? withdrawMail(mailId) : "delivered"),
					deliver: (delivery) => {
						if (sessionId !== current || disposed) return;
						pending.push(delivery);
						setImmediate(pump);
					},
				}).then(
					(opened) => {
						if (disposed || sessionId !== current) void opened.close();
						else {
							host = opened;
							if (deps.sessionId() === current && activeTools.size > 0) {
								opened.setActiveTool?.(selectActiveTool(activeTools));
							}
						}
						pump();
					},
					(error: unknown) =>
						deps.emitNotice(
							`[PanCode] agent mail is unavailable for this session: ${error instanceof Error ? error.message : String(error)}`,
						),
				);
			}
		}
		pump();
	};

	const pump = (): void => {
		const current = host;
		if (disposed || current === null) return;
		if (deps.sessionId() !== current.sessionId) {
			reconcile();
			return;
		}
		if (deps.isCancelling?.() === true) return;
		pending = pending.filter((delivery) => delivery.task === undefined || current.taskOpen(delivery.task));
		if (pending.length === 0) return;
		if (deps.isStreaming()) {
			let arrived = false;
			if (queuedMail.size > 0) {
				// What the run took, the operator deleted or `inbox` handed over is no longer a sender's to withdraw.
				const entries = deps.api().queueEntries();
				const queued = new Set(entries.map((entry) => entry.id));
				for (const [id, mail] of queuedMail) if (!queued.has(mail.entry)) queuedMail.delete(id);
			}
			pending = pending.filter((delivery) => {
				const entry = delivery.urgent
					? deps.steer(delivery.text, delivery.origin, delivery.interruptCommand === true)
					: deps.queueFollowUp(delivery.text, delivery.origin);
				if (entry !== null && !delivery.urgent) {
					waiting.push({ delivery, entry });
					arrived = true;
				}
				if (entry !== null && delivery.task === undefined && delivery.origin !== MAIL_HOST_ORIGIN)
					queuedMail.set(delivery.id, { origin: delivery.origin, entry, waits: !delivery.urgent });
				if (entry !== null && delivery.task !== undefined) {
					current.claimed(delivery.task);
					inRun.set(delivery.task, { entry, text: delivery.text, phase: "queued" });
				}
				return entry === null;
			});
			if (arrived) syncNotice(true);
			return;
		}
		if (deps.headless || turnInFlight) return;
		const api = deps.api();
		if (api.submitMachineTurn === undefined || api.machineTurnAvailable?.() !== true) return;
		const batch = pending;
		pending = [];
		const tasks = batch.flatMap((delivery) => (delivery.task === undefined ? [] : [delivery.task]));
		const origin = batch.length === 1 ? (batch[0] as MailDelivery).origin : `${batch.length} agent mails`;
		const owner = current.sessionId;
		const controller = new AbortController();
		turnStop = controller;
		turnInFlight = true;
		for (const task of tasks) inTurn.add(task);
		// A refused turn stays refused while YOLO is paused or the projection is deferred; the 1 s reconcile retries it
		// instead of an immediate re-pump that would spin.
		let refused = false;
		let expiredBeforeStart = false;
		void api
			.submitMachineTurn({
				jobId: "mail",
				executionId: randomUUID(),
				text: batch.map((delivery) => delivery.text).join("\n\n"),
				// The rendered mail quotes the sender's session name, which the titler would take for this session's.
				titleText: batch.flatMap((delivery) => delivery.subject ?? []).join("\n"),
				origin,
				sessionId: owner,
				signal: controller.signal,
				isAdmissionCurrent: () => !disposed && host === current && deps.sessionId() === owner,
				onStarting: () => {
					if (tasks.some((task) => !current.taskOpen(task))) {
						expiredBeforeStart = true;
						return false;
					}
					for (const task of tasks) current.claimed(task);
					return true;
				},
			})
			.then(
				(result) => {
					if (result.status === "refused") {
						refused = true;
						if (host === current) pending = [...batch, ...pending];
						return;
					}
					const outcome = result.status === "succeeded" ? "done" : "failed";
					const note =
						result.status === "succeeded"
							? "the turn that carried it ended without a status report"
							: `the turn that carried it ${result.status}${result.reason === undefined ? "" : `: ${result.reason}`}`;
					for (const task of tasks) settle(current, task, outcome, note.slice(0, 2000));
				},
				() => {
					refused = true;
					if (host === current) pending = [...batch, ...pending];
				},
			)
			.finally(() => {
				for (const task of tasks) {
					inTurn.delete(task);
					spared.delete(task);
				}
				if (turnStop === controller) turnStop = null;
				turnInFlight = false;
				if (!refused || expiredBeforeStart || controller.signal.aborted) setImmediate(pump);
			});
	};

	const timer = setInterval(reconcile, RECONCILE_MS);
	timer.unref();
	setImmediate(reconcile);
	return () => {
		if (disposed) return;
		disposed = true;
		clearInterval(timer);
		for (const stop of unsubscribers) stop?.();
		activeTools.clear();
		host?.setActiveTool?.(null);
		void host?.close();
		host = null;
	};
}
