// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared attach host controller, owned by the chat loop under `session-control`.
 *
 * Nothing listens until the operator uses `--attach` or `/attach`; the word sets
 * the highest role this host admits, and `/attach off` closes the socket and drops
 * every client. The ceiling lives in this process only and is not a setting. It
 * follows the host across session switches (`/resume`, `/new`, a fork), dropping
 * clients of the session left and opening the socket again for the next session
 * once it has an id.
 *
 * Screen-specific surfaces (the terminal's overlays, notices, and shown turns)
 * plug in through thin injected ports (`AttachScreenPorts`) so `session-control`
 * stays free of interactive rendering code while keeping one authoritative
 * snapshot and live event stream for terminal, ACP, GUI, and voice clients.
 */

import { projectAsideAnswer } from "../acp/aside.js";
import { projectSessionBoard } from "../acp/board.js";
import { dispatchIdentity, jobEventPayload, runEndPayload } from "../acp/server-event-frames.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { DispatchCompletedPayload, DispatchFailedPayload } from "../core/telemetry/live-events.js";
import { type AttachBriefLastTurn, composeAttachBrief } from "../domains/attach/brief.js";
import { createCommsManager } from "../domains/attach/comms.js";
import type {
	AttachActor,
	AttachHost,
	AttachKeyedBlock,
	AttachOperations,
	AttachQuestionOutcome,
	AttachSayOutcome,
	AttachSessionPort,
	AttachSessionSnapshot,
	AttachTransport,
} from "../domains/attach/host.js";
import { attachActorName, createAttachHost } from "../domains/attach/host.js";
import type { AttachPagePort } from "../domains/attach/index.js";
import type {
	AttachBlock,
	AttachQuestionAnswer,
	AttachQuestionView,
	AttachRole,
	AttachStatus,
} from "../domains/attach/protocol.js";
import {
	attachApprovalView,
	attachQuestionView,
	attachRegister,
	attachRoleAllows,
	looksLikeSlashCommand,
} from "../domains/attach/protocol.js";
import { createUnixSocketTransport } from "../domains/attach/socket.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { withVoiceRegister } from "../domains/prompts/index.js";
import type { SessionContract } from "../domains/session/contract.js";
import { OPERATOR_PAGE_ENTRY } from "../domains/session/entries.js";
import type { TaskBoardSnapshot } from "../domains/session/task-board.js";
import { transcriptBlocks } from "../domains/session/transcript-export.js";
import type { UserTasksStore } from "../domains/user-tasks/store.js";
import type { JobOperations } from "../tools/job-types.js";
import type { ApprovalRequestView } from "./approval-request-view.js";
import type { ChatLoop } from "./chat-loop.js";
import type { TurnSummary } from "./status-types.js";

/** Backstop for blocks recorded between status changes; status changes are the fast path. */
const REFRESH_MS = 1_000;

/** Thin approval-card port injected by an attended surface (no interactive imports below TUI). */
export interface AttachApprovalScreenPort {
	cardOnScreen(): ApprovalRequestView | null;
	answerOnScreen(requestId: string, decision: "approve" | "deny", by: { decidedBy: string; name: string }): boolean;
	onCardShown(listener: (view: ApprovalRequestView) => void): () => void;
}

/** Thin ask_user interview port injected by an attended surface. */
export interface AttachQuestionScreenPort {
	questionOnScreen(): AttachQuestionView | null;
	answerOnScreen(
		requestId: string,
		answers: ReadonlyArray<AttachQuestionAnswer>,
		by: { answeredBy: string },
	): AttachQuestionOutcome;
	onQuestionOpened(listener: (view: AttachQuestionView) => void): () => void;
	onQuestionClosed(
		listener: (event: { requestId: string; status: "answered" | "cancelled" | "expired"; answeredBy?: string }) => void,
	): () => void;
}

/** Optional surface ports bound into the loop's attach host for notices, shown turns, cards, interviews and briefs. */
export interface AttachScreenPorts {
	cards?: () => AttachApprovalScreenPort;
	questions?: () => AttachQuestionScreenPort;
	notice?: (level: "info" | "warn", text: string) => void;
	showTurn?: (text: string, origin: string) => void;
	dispatch?: Pick<DispatchContract, "snapshot">;
	jobs?: Pick<JobOperations, "list" | "spend">;
	getTaskBoard?: () => TaskBoardSnapshot | null;
	userTasks?: Pick<UserTasksStore, "snapshot">;
	getLastTurnSummary?: () => Pick<TurnSummary, "stopReason" | "toolCount"> | null;
	recallForComms?: (words: string) => string | null;
	now?: () => number;
	transport?: (sessionId: string) => AttachTransport;
}

export interface AttachControllerDeps extends AttachScreenPorts {
	bus: Pick<TelemetryHub, "subscribe">;
	chat: Pick<
		ChatLoop,
		| "submit"
		| "steer"
		| "isStreaming"
		| "turnPreparation"
		| "getSessionId"
		| "onSessionReset"
		| "askSideQuestion"
		| "interruptRefusal"
		| "cancel"
		| "activeTurnId"
	> &
		Partial<Pick<ChatLoop, "commsRound">>;
	session?: Pick<SessionContract, "readEntries" | "leafId" | "current" | "reserveId" | "pendingCreate"> &
		Partial<Pick<SessionContract, "appendEntry">>;
}

export interface AttachController extends AttachOperations {
	/** What `page_operator` pages through; it can page only while attach is open up to pair or approver. */
	readonly pagePort: AttachPagePort;
	/** Take one synchronous bounded snapshot of the owner's active branch, phase/turn, and pending requests. */
	snapshot(): AttachSessionSnapshot;
	/** Bind an attended surface's thin ports into this controller; returns an unbind callback. */
	bindScreen(ports: AttachScreenPorts): () => void;
	dispose(): void;
}

interface Open {
	sessionId: string;
	host: AttachHost;
	address: string;
	close(): void;
	timer: ReturnType<typeof setInterval>;
	unsubscribeScreen: () => void;
}

const ROLE_WORD: Readonly<Record<AttachRole, string>> = { observer: "observe", approver: "approve", pair: "pair" };

/** The v2 manifest's instruction: how a voice front-agent speaks for Panos. PanCode decides what is said. */
const VOICE_INSTRUCTION =
	"You are the voice of Panos, the agent running this PanCode session. Relay, do not answer for it: " +
	"speak its answers and briefs as given, in the first person, and add nothing about the work yourself. " +
	"For a status question send brief; for any other question send ask; to tell Panos to do something send say; " +
	"to stop the run send interrupt. Read an approval card's tool and action class aloud before answering it. " +
	"When a question opens, read its questions and options aloud and send reply with one answer per question.";

/**
 * Last non-empty assistant response from the most recent completed turn on the active branch.
 * While a new turn is streaming, skips the trailing turn so a failed turn with no reply never
 * quotes an earlier turn and a streaming turn quotes the turn before it.
 */
function lastCompletedResponseText(blocks: ReadonlyArray<AttachBlock>, skipTrailingTurn: boolean): string | null {
	let skipping = skipTrailingTurn;
	for (let i = blocks.length - 1; i >= 0; i -= 1) {
		const block = blocks[i];
		if (block?.kind === "request") {
			if (!skipping) return null;
			skipping = false;
		} else if (!skipping && block?.kind === "response" && block.text.trim().length > 0) {
			return block.text;
		}
	}
	return null;
}

function attachJoinCommand(id: string, role: AttachRole): string {
	return `pancode session attach ${id}${role === "observer" ? "" : ` --role ${role}`}`;
}

function readKeyedSessionBlocks(session: AttachControllerDeps["session"], id: string | null): AttachKeyedBlock[] {
	if (id === null || session === undefined || !session.current()) return [];
	const { blocks, keys } = transcriptBlocks({
		sessionId: id,
		exportedAt: "",
		entries: session.readEntries(),
		leafTurnId: session.leafId(),
	});
	const kept: AttachKeyedBlock[] = [];
	for (let i = 0; i < blocks.length; i += 1) {
		const block = blocks[i] as AttachBlock;
		if (block.kind === "response" && block.text.trim().length === 0 && !block.reasoning) continue;
		kept.push({ key: keys[i] as string, block });
	}
	return kept;
}

function composeControllerBrief(input: {
	sessionId: string | null;
	session: AttachControllerDeps["session"];
	screen: AttachScreenPorts;
	lastPhase: string;
	phaseSinceAt: number | null;
	isStreaming: boolean;
	blocks: () => AttachBlock[];
	now: () => number;
}): string {
	const board = projectSessionBoard({
		operatorTasks: input.screen.userTasks?.snapshot() ?? [],
		plan: input.screen.getTaskBoard?.() ?? null,
		decisions: [],
		memory: null,
	});
	const card = input.screen.cards?.().cardOnScreen() ?? null;
	const question = input.screen.questions?.().questionOnScreen() ?? null;
	let since = input.phaseSinceAt;
	if (since === null && (input.lastPhase === "idle" || input.lastPhase === "ended")) {
		const meta = input.session?.current();
		const leafId = meta ? input.session?.leafId() : null;
		const entries = input.session?.readEntries() ?? [];
		const iso =
			(leafId !== null ? entries.find((entry) => entry.turnId === leafId)?.timestamp : undefined) ??
			entries.at(-1)?.timestamp ??
			meta?.lastActivityAt ??
			meta?.createdAt;
		const parsed = iso !== undefined ? Date.parse(iso) : Number.NaN;
		if (Number.isFinite(parsed)) since = parsed;
	}
	const summary = input.screen.getLastTurnSummary?.() ?? null;
	const lastResponse = summary !== null ? lastCompletedResponseText(input.blocks(), input.isStreaming) : null;
	const lastTurn: AttachBriefLastTurn | null =
		summary === null
			? null
			: {
					stopReason: summary.stopReason,
					toolCount: summary.toolCount,
					...(lastResponse !== null ? { lastResponse } : {}),
				};
	return composeAttachBrief({
		phase: input.lastPhase,
		phaseDurationMs: since !== null ? Math.max(0, input.now() - since) : null,
		lastTurn,
		plan: board.plan,
		operatorTasks: board.operatorTasks,
		workers: input.screen.dispatch?.snapshot().running ?? [],
		jobs: (input.screen.jobs?.list() ?? [])
			.filter((job) => job.owner.sessionId === input.sessionId)
			.map((job) => ({ state: job.state })),
		approval: card === null ? null : attachApprovalView(card),
		question: question === null ? null : attachQuestionView(question),
	});
}

function formatAttachStatus(ceiling: AttachRole | null, open: Open | null): string {
	if (ceiling !== null && open === null)
		return `attach admits up to ${ceiling} and opens once this session has an id (after its first message). /attach off stops it`;
	if (open === null || ceiling === null)
		return "attach is off. /attach observe, /attach approve or /attach pair opens it for this terminal";
	const clients = open.host.presence();
	const listing =
		clients.length === 0
			? "nobody attached"
			: clients
					.map((client) => `${client.clientId}${client.label !== undefined ? ` (${client.label})` : ""} ${client.role}`)
					.join(", ");
	return `attach open (/attach ${ROLE_WORD[ceiling]}) at ${open.address}: ${listing}. Join with: ${attachJoinCommand(open.sessionId, ceiling)}`;
}

function recordOperatorPageEntry(session: AttachControllerDeps["session"], text: string): void {
	try {
		if (!session?.current()) return;
		session.appendEntry?.({
			kind: "custom",
			customType: OPERATOR_PAGE_ENTRY,
			parentTurnId: session.leafId() ?? null,
			display: true,
			data: { text },
		});
	} catch {
		// Best effort; the live notice already rendered.
	}
}

function bindAttachScreenListeners(
	screen: AttachScreenPorts,
	host: AttachHost,
	isHostCurrent: () => boolean,
	openCards: Set<string>,
	openQuestions: Set<string>,
): () => void {
	const cardsPort = screen.cards?.();
	const currentCard = cardsPort?.cardOnScreen() ?? null;
	if (currentCard !== null) openCards.add(currentCard.requestId);
	const questionsPort = screen.questions?.();
	const currentQuestion = questionsPort?.questionOnScreen() ?? null;
	if (currentQuestion !== null) openQuestions.add(currentQuestion.requestId);
	const offCards = cardsPort?.onCardShown((view) => {
		if (!isHostCurrent()) return;
		openCards.add(view.requestId);
		host.publish({ type: "approval.open", request: attachApprovalView(view) });
	});
	const offQuestionOpened = questionsPort?.onQuestionOpened((view) => {
		if (!isHostCurrent()) return;
		openQuestions.add(view.requestId);
		host.publish({ type: "question.open", request: attachQuestionView(view) });
	});
	const offQuestionClosed = questionsPort?.onQuestionClosed((event) => {
		if (!isHostCurrent() || !openQuestions.delete(event.requestId)) return;
		host.publish({
			type: "question.closed",
			requestId: event.requestId,
			status: event.status,
			...(event.answeredBy !== undefined ? { answeredBy: event.answeredBy } : {}),
		});
	});
	return () => {
		offCards?.();
		offQuestionOpened?.();
		offQuestionClosed?.();
	};
}

export function createAttachController(deps: AttachControllerDeps): AttachController {
	let screen: AttachScreenPorts = deps;
	let ceiling: AttachRole | null = null;
	const consentListeners = new Set<() => void>();
	let pagingChanged = (): void => {};
	let open: Open | null = null;
	let opening = false;
	let disposed = false;
	let lastPhase = "idle";
	/** Epoch ms the current phase (idle spell, wait, or run) began, set on `agent.status_changed`. */
	let phaseSinceAt: number | null = null;
	/** Stable ledger keys of blocks on the active branch that attached clients already have. */
	let sentKeys = new Set<string>();
	/** Cards published as open and not yet published as closed. */
	const openCards = new Set<string>();
	/** Question rounds published as open and not yet published as closed. */
	const openQuestions = new Set<string>();
	/** One side question at a time, as ACP's `_pancode/aside/ask` allows. */
	let asking = false;

	const now = (): number => (screen.now ?? Date.now)();
	const notify = (level: "info" | "warn", text: string): void => {
		screen.notice?.(level, text);
	};
	const sessionId = (): string | null => deps.chat.getSessionId() ?? deps.session?.current()?.id ?? null;
	const running = (): boolean => deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle";
	const currentStatus = (): AttachStatus => ({
		phase: lastPhase,
		turnId: deps.chat.activeTurnId(),
		leafTurnId: deps.session?.current() ? deps.session.leafId() : null,
	});
	const readKeyedBlocks = (): AttachKeyedBlock[] => readKeyedSessionBlocks(deps.session, sessionId());
	const readBlocks = (): AttachBlock[] => readKeyedBlocks().map((item) => item.block);

	/** Publish what the ledger recorded since the last look, and return the active branch with stable keys. */
	const refresh = (): AttachKeyedBlock[] => {
		if (sessionId() === null || deps.session === undefined) return [];
		const items = readKeyedBlocks();
		const nextKeys = new Set<string>();
		const fresh: AttachKeyedBlock[] = [];
		for (const item of items) {
			nextKeys.add(item.key);
			if (!sentKeys.has(item.key)) fresh.push(item);
		}
		let branchDiverged = false;
		for (const priorKey of sentKeys) {
			if (!nextKeys.has(priorKey)) {
				branchDiverged = true;
				break;
			}
		}
		// Keep only keys still on the active branch and advance before publishing so a re-entrant refresh never duplicates.
		sentKeys = nextKeys;
		if (open !== null) {
			if (branchDiverged) {
				open.host.publish({
					type: "replay",
					blocks: items.map((item) => item.block),
					omitted: 0,
					keys: items.map((item) => item.key),
				});
			} else {
				for (const item of fresh) open.host.publish({ type: "block", key: item.key, block: item.block });
			}
		}
		return items;
	};

	const takeSnapshot = (): AttachSessionSnapshot => {
		const items = refresh();
		const card = screen.cards?.().cardOnScreen() ?? null;
		const question = screen.questions?.().questionOnScreen() ?? null;
		if (card !== null) openCards.add(card.requestId);
		if (question !== null) openQuestions.add(question.requestId);
		return {
			sessionId: open?.sessionId ?? sessionId(),
			blocks: items,
			status: currentStatus(),
			pendingApprovals: card === null ? [] : [attachApprovalView(card)],
			pendingQuestions: question === null ? [] : [attachQuestionView(question)],
		};
	};

	const bindOpenScreen = (host: AttachHost): (() => void) =>
		bindAttachScreenListeners(screen, host, () => open?.host === host, openCards, openQuestions);

	/** A pair's words into the session: a steer while a run is going, a turn when idle, refused while a card is open. */
	const say = (text: string, by: AttachActor, voice: boolean): AttachSayOutcome | Promise<AttachSayOutcome> => {
		if (by.role !== "pair") return { status: "refused", detail: "only a pair client can message the session" };
		const origin = `attach pair ${by.clientId}${by.label !== undefined ? ` (${by.label})` : ""}`;
		if ((screen.cards?.().cardOnScreen() ?? null) !== null)
			return { status: "refused", detail: "an approval card is open on the host; it is answered first" };
		if ((screen.questions?.().questionOnScreen() ?? null) !== null)
			return { status: "refused", detail: "a question is open on the host; it is answered first" };
		if (lastPhase === "tool_blocked")
			return { status: "refused", detail: "an approval card is open on the host; it is answered first" };
		const sent = voice ? withVoiceRegister(text) : text;
		const taken = (via: string): AttachSayOutcome => {
			const turnId = deps.chat.activeTurnId() ?? (deps.session?.current() ? deps.session.leafId() : null);
			return { status: "accepted", via, ...(turnId !== null ? { turnId } : {}) };
		};
		if (running()) {
			return deps.chat.steer(sent, { text, note: origin }, origin, { operatorAuthored: true })
				? taken("steer")
				: { status: "refused", detail: "the session is between runs; send it again in a moment" };
		}
		const at = open;
		return new Promise((resolve) => {
			let settled = false;
			const settle = (outcome: AttachSayOutcome) => {
				if (settled) return;
				settled = true;
				resolve(outcome);
			};
			deps.chat
				.submit(sent, {
					display: { text, note: origin },
					origin,
					operatorAuthored: true,
					isAdmissionCurrent: () => open === at && !disposed,
					onAdmitted: () => {
						if (settled) return;
						screen.showTurn?.(text, origin);
						settle(taken("turn"));
					},
				})
				.then(
					() => settle({ status: "refused", detail: "the session's admission declined the turn" }),
					(error: unknown) =>
						settle({
							status: "refused",
							detail: `the turn was not admitted: ${error instanceof Error ? error.message : String(error)}`,
						}),
				);
		});
	};

	const composeBrief = (): string =>
		composeControllerBrief({
			sessionId: sessionId(),
			session: deps.session,
			screen,
			lastPhase,
			phaseSinceAt,
			isStreaming: deps.chat.isStreaming(),
			blocks: readBlocks,
			now,
		});

	const port: AttachSessionPort = {
		sessionId: () => open?.sessionId ?? sessionId(),
		transcript: () => refresh().map((item) => item.block),
		status: currentStatus,
		snapshot: takeSnapshot,
		pendingApprovals: () => {
			const card = screen.cards?.().cardOnScreen() ?? null;
			return card === null ? [] : [attachApprovalView(card)];
		},
		resolveApproval: (requestId, decision, by) =>
			screen.cards?.().answerOnScreen(requestId, decision, {
				decidedBy: `attach:${by.clientId}`,
				name: attachActorName(by),
			})
				? { status: "resolved" }
				: { status: "stale" },
		pendingQuestions: () => {
			const question = screen.questions?.().questionOnScreen() ?? null;
			return question === null ? [] : [attachQuestionView(question)];
		},
		answerQuestion: (requestId, answers, by) =>
			screen.questions?.().answerOnScreen(requestId, answers, { answeredBy: `attach:${by.clientId}` }) ?? {
				status: "stale",
			},
		say: (text, by) => say(text, by, attachRegister("say", by.label) === "voice"),
		ask: async (question, by, signal) => {
			if (asking) return { status: "refused", reason: "a side question is already being answered; ask again in a moment" };
			asking = true;
			try {
				const text = attachRegister("ask", by.label) === "voice" ? withVoiceRegister(question) : question;
				const answer = await deps.chat.askSideQuestion(text, { signal, thinkingLevel: "off" });
				return projectAsideAnswer(answer, (line) => notify("warn", line));
			} finally {
				asking = false;
			}
		},
		interrupt: (by) => {
			if (!running()) return { status: "refused", detail: "no run is active" };
			const refusal = deps.chat.interruptRefusal();
			if (refusal !== null) return { status: "refused", detail: refusal };
			deps.chat.cancel({ reason: `interrupted by ${attachActorName(by)}` });
			return { status: "accepted", via: "cancelled" };
		},
		brief: composeBrief,
		instruction: () => VOICE_INSTRUCTION,
		onPageAcked: (page) => {
			const text = `Paged the operator: ${page.text}`;
			notify("info", text);
			// The notice is the live row; the entry is the same row after /resume, and never model context.
			recordOperatorPageEntry(deps.session, text);
		},
	};

	const commsRound = deps.chat.commsRound;
	const comms =
		commsRound === undefined
			? null
			: createCommsManager({
					round: (request) => commsRound(request),
					blocks: readBlocks,
					brief: port.brief,
					recall: (words) => screen.recallForComms?.(words) ?? null,
					steer: (instruction, by, channel) =>
						by.role !== "pair"
							? { status: "refused", detail: "only a pair client can hand work to the session" }
							: looksLikeSlashCommand(instruction)
								? { status: "refused", detail: "slash commands stay with the host operator" }
								: say(instruction, by, channel === "voice" || attachRegister("say", by.label) === "voice"),
				});
	if (comms !== null) {
		port.talk = comms.talk;
		port.warmTalk = comms.warm;
	}

	const stop = (reason: string): void => {
		const current = open;
		if (current === null) return;
		open = null;
		pagingChanged();
		clearInterval(current.timer);
		current.unsubscribeScreen();
		current.host.close(reason);
		current.close();
		comms?.reset();
		sentKeys.clear();
		openCards.clear();
		openQuestions.clear();
	};

	/** The session the socket last served; the ceiling follows the host to the next one. */
	let left: string | null = null;
	const follow = (target?: string): void => {
		const id = target ?? sessionId();
		if (ceiling === null || open !== null || opening || disposed || id === null || id === left) return;
		left = null;
		void openFor(ceiling, id).then((outcome) => notify(outcome.level === "error" ? "warn" : "info", outcome.text));
	};
	const sessionLeft = (): void => {
		phaseSinceAt = null;
		if (open !== null) {
			left = open.sessionId;
			stop("the host moved to another session; attach to that one");
		}
		follow();
	};
	const sessionEntered = ({ sessionId: nextId }: { sessionId: string }): void => {
		if (open?.sessionId === nextId || nextId !== sessionId()) return;
		phaseSinceAt = null;
		stop("the host moved to another session; attach to that one");
		left = null;
		follow(nextId);
	};

	const runEnded =
		(kind: "run.completed" | "run.failed") =>
		(payload: DispatchCompletedPayload | DispatchFailedPayload, context?: { sessionId?: string | null }): void => {
			const owner = payload.sessionId ?? context?.sessionId;
			const identity = dispatchIdentity(payload);
			if (open === null || identity === null || (owner != null && owner !== open.sessionId)) return;
			open.host.publish({ type: "event", kind, payload: runEndPayload(kind, identity, payload) });
		};

	const unsubscribers = [
		deps.bus.subscribe("agent.status_changed", (payload) => {
			const prevPhase = lastPhase;
			lastPhase = payload.phase;
			if (payload.phase === "idle" || payload.phase === "ended") {
				if ((prevPhase !== "idle" && prevPhase !== "ended") || phaseSinceAt === null) phaseSinceAt = payload.at;
			} else if (payload.phase === "tool_blocked") {
				if (prevPhase !== "tool_blocked" || phaseSinceAt === null) phaseSinceAt = payload.at;
			} else {
				phaseSinceAt = payload.at - Math.max(0, payload.elapsedFromStart);
			}
			if (open === null) {
				follow();
				return;
			}
			refresh();
			open.host.publish({ type: "status", status: currentStatus() });
			if (lastPhase !== "idle" && lastPhase !== "ended") return;
			if (open.host.canTalk() && comms?.hasTalked() && (lastPhase === "ended" || !running())) comms.warm();
			const onScreen = screen.cards?.().cardOnScreen()?.requestId;
			for (const requestId of [...openCards]) {
				if (requestId === onScreen) continue;
				openCards.delete(requestId);
				open.host.publish({ type: "approval.closed", requestId, status: "expired" });
			}
			const onScreenQuestion = screen.questions?.().questionOnScreen()?.requestId;
			for (const requestId of [...openQuestions]) {
				if (requestId === onScreenQuestion) continue;
				openQuestions.delete(requestId);
				open.host.publish({ type: "question.closed", requestId, status: "expired" });
			}
		}),
		deps.bus.subscribe("approval.resolved", (payload) => {
			if (open === null || typeof payload.requestId !== "string" || !openCards.delete(payload.requestId)) return;
			open.host.publish({
				type: "approval.closed",
				requestId: payload.requestId,
				status: payload.status,
				...(payload.decidedBy !== undefined ? { decidedBy: payload.decidedBy } : {}),
			});
		}),
		deps.bus.subscribe("session.turn_switched", () => {
			if (open === null) return;
			refresh();
			open.host.publish({ type: "status", status: currentStatus() });
		}),
		deps.bus.subscribe("run.completed", runEnded("run.completed")),
		deps.bus.subscribe("run.failed", runEnded("run.failed")),
		deps.bus.subscribe("job.changed", ({ job, complete }) => {
			if (open === null || job?.owner.sessionId !== open.sessionId) return;
			const payload = jobEventPayload(job, complete === true, false, screen.jobs?.spend?.(job.id) ?? null);
			if (payload !== null) open.host.publish({ type: "event", kind: "job.changed", payload: { ...payload } });
		}),
		deps.bus.subscribe("session.parked", sessionLeft),
		deps.bus.subscribe("session.reattached", sessionEntered),
		deps.bus.subscribe("session.created", sessionEntered),
	];
	const unsubscribeReset = deps.chat.onSessionReset?.(() => {
		if (open?.sessionId !== sessionId()) sessionLeft();
	});
	if (unsubscribeReset) unsubscribers.push(unsubscribeReset);

	async function openFor(role: AttachRole, id: string): Promise<{ level: "info" | "warn" | "error"; text: string }> {
		if (opening) return { level: "warn", text: "attach is still opening; run /attach again in a moment" };
		ceiling = role;
		if (open !== null) {
			for (const listener of consentListeners) listener();
			pagingChanged();
			return {
				level: "info",
				text: `attach now admits up to ${role}; ${open.host.presence().length} attached. Join with: ${attachJoinCommand(id, role)}`,
			};
		}
		opening = true;
		const host = createAttachHost({
			session: port,
			consent: {
				ceiling: () => ceiling,
				subscribe: (listener) => {
					consentListeners.add(listener);
					return () => consentListeners.delete(listener);
				},
			},
			notice: notify,
			now,
		});
		try {
			const transport = (screen.transport ?? createUnixSocketTransport)(id);
			const listener = await transport.listen((connection) => host.connect(connection));
			const current = sessionId();
			if (disposed || ceiling === null || (current !== null && current !== id)) {
				host.close("the host stopped admitting attach clients");
				listener.close();
				if (!disposed && ceiling !== null && current !== null) {
					opening = false;
					return await openFor(ceiling, current);
				}
				return { level: "info", text: "attach off" };
			}
			sentKeys = new Set(readKeyedBlocks().map((item) => item.key));
			const timer = setInterval(() => {
				if (open !== null && open.host.presence().length > 0) refresh();
			}, REFRESH_MS);
			timer.unref?.();
			const unsubscribeScreen = bindOpenScreen(host);
			open = {
				sessionId: id,
				host,
				address: listener.address,
				close: listener.close,
				timer,
				unsubscribeScreen,
			};
			pagingChanged();
			return {
				level: role === "observer" ? "info" : "warn",
				text: `attach open, up to ${role}, at ${listener.address}. Join from another terminal on this host or over ssh: ${attachJoinCommand(id, role)}. /attach off closes it`,
			};
		} catch (error) {
			host.close("the host could not open attach");
			ceiling = null;
			return {
				level: "error",
				text: `attach could not open: ${error instanceof Error ? error.message : String(error)}`,
			};
		} finally {
			opening = false;
		}
	}

	const pagePort: AttachPagePort = {
		canPage: () => open !== null && ceiling !== null && attachRoleAllows(ceiling, "page.ack"),
		page: (request) => (pagePort.canPage() ? (open?.host.page(request) ?? null) : null),
		watch: (listener) => {
			pagingChanged = listener;
		},
	};

	return {
		pagePort,
		snapshot: takeSnapshot,
		bindScreen(ports) {
			const bound: AttachScreenPorts = { ...ports };
			screen = bound;
			if (open !== null) {
				open.unsubscribeScreen();
				open.unsubscribeScreen = bindOpenScreen(open.host);
			}
			return () => {
				if (screen !== bound) return;
				screen = deps;
				if (open !== null) {
					open.unsubscribeScreen();
					open.unsubscribeScreen = bindOpenScreen(open.host);
				}
			};
		},
		async admit(role) {
			if (disposed) return { level: "error", text: "attach is unavailable while the terminal shuts down" };
			if (role === null) {
				ceiling = null;
				left = null;
				if (open === null) return { level: "info", text: "attach is already off" };
				stop("the host stopped admitting attach clients");
				return { level: "info", text: "attach off: the socket is closed and every client was dropped" };
			}
			try {
				const pending = deps.session?.pendingCreate();
				if (pending) await pending;
				if (disposed) return { level: "error", text: "attach is unavailable while the terminal shuts down" };
				const id = sessionId() ?? deps.session?.reserveId?.();
				if (!id) return { level: "error", text: "attach requires the session service" };
				return openFor(role, id);
			} catch (error) {
				return { level: "error", text: `attach could not open: ${error instanceof Error ? error.message : String(error)}` };
			}
		},
		status() {
			return formatAttachStatus(ceiling, open);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			stop("the host terminal is exiting");
			for (const unsubscribe of unsubscribers) unsubscribe();
			consentListeners.clear();
		},
	};
}
