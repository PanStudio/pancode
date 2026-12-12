// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * `/attach` in the terminal: the host end of an attached second terminal.
 *
 * Nothing listens until the operator uses `--attach` or `/attach`; the
 * word sets the highest role this terminal admits, and `/attach off` closes the
 * socket and drops every client. The ceiling lives in this process only and is
 * not a setting. It is the terminal's, not one session's: a session change
 * (`/resume`, `/new`, a fork) drops the clients of the session left and opens
 * the socket again for the next session once it has an id, so a phone inbox
 * keeps every terminal its operator opened.
 *
 * What each role reaches here is what the operator at this terminal already
 * has, through the same doors:
 *
 * - observer: the transcript of the active branch (replayed, then each block as
 *   the ledger records it), the agent's status phase, and the approval card on
 *   screen as its sanitized view.
 * - approver: answers that card by request id, exactly as Enter or Escape would,
 *   recorded with `decidedBy: attach:<client>` on the approval journal. A card
 *   that is not on screen cannot be answered, so a stale id changes nothing.
 * - pair: also speaks. While a run is going the text is a steer for the next
 *   slot; when idle it starts a turn; while a card is open it is refused. It is
 *   plain text and never a slash command, and it is shown with who sent it.
 *   It may also interrupt the run, through the chat loop's own refusal check
 *   (`_pancode/session/interrupt` asks the same one).
 *
 * v2 adds, for a phone or voice client: `ask` (approver and pair), the `/btw`
 * round ACP's `_pancode/aside/ask` runs, answered to the asker alone; `brief`
 * (every role), a few spoken sentences composed here from the agent's phase,
 * the task board, the running workers, the `/loop` jobs and the open card,
 * with no model call; and the `run.completed`, `run.failed` and `job.changed`
 * kinds `_pancode/event` forwards, with the same payloads. A PanVoice `say`
 * and every `ask` carry Panos's voice register (`withVoiceRegister`).
 *
 * `talk` (approver and pair) reaches the comms manager (`domains/attach/comms.ts`):
 * a round on the `comms` route that answers beside the main loop and, for a
 * pair, hands real work to it through the `say` door above. Its prompt is sent
 * once when a client that may talk says hello, and again when a run settles
 * with a transcript that moved.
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
	AttachOperations,
	AttachSayOutcome,
	AttachSessionPort,
	AttachTransport,
} from "../domains/attach/host.js";
import { attachActorName, createAttachHost } from "../domains/attach/host.js";
import type { AttachPagePort } from "../domains/attach/index.js";
import type { AttachBlock, AttachRole } from "../domains/attach/protocol.js";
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
import type { ChatLoop } from "../session-control/chat-loop.js";
import type { TurnSummary } from "../session-control/status-types.js";
import type { JobOperations } from "../tools/job-types.js";
import type { OverlayAskUserLifecycle } from "./overlay-ask-user-lifecycle.js";
import type { OverlayPermissionLifecycle } from "./overlay-permission-lifecycle.js";

/** Backstop for blocks recorded between status changes; status changes are the fast path. */
const REFRESH_MS = 1_000;

export interface AttachControllerDeps {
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
	>;
	session?: Pick<SessionContract, "readEntries" | "leafId" | "current" | "reserveId" | "pendingCreate"> &
		Partial<Pick<SessionContract, "appendEntry">>;
	/** The approval card seam; read at each use, since the overlay controller is built after this. */
	cards(): Pick<OverlayPermissionLifecycle, "cardOnScreen" | "answerOnScreen" | "onCardShown">;
	/** The open `ask_user` interview seam; read at each use, like `cards`. */
	questions?(): Pick<
		OverlayAskUserLifecycle,
		"questionOnScreen" | "answerOnScreen" | "onQuestionOpened" | "onQuestionClosed"
	>;
	notice(level: "info" | "warn", text: string): void;
	/** Paint a pair message that started a turn, with who sent it. */
	showTurn(text: string, origin: string): void;
	/** What `brief` reads, each already held by the terminal. */
	dispatch?: Pick<DispatchContract, "snapshot">;
	jobs?: Pick<JobOperations, "list" | "spend">;
	getTaskBoard?: () => TaskBoardSnapshot | null;
	userTasks?: Pick<UserTasksStore, "snapshot">;
	/** Latest settled turn summary held by presentation (`harnessFacts.settlements().lastTurn`). */
	getLastTurnSummary: () => Pick<TurnSummary, "stopReason" | "toolCount"> | null;
	/** What `talk` needs beyond `say`. Without it the host has no comms manager and a client falls back to `say`. */
	comms?: {
		chat: Pick<ChatLoop, "commsRound" | "activeTurnId">;
		/** What memory holds about the operator's words, or null. */
		recall?: (words: string) => string | null;
	};
	/** Clock seam for brief durations; defaults to Date.now. */
	now?: () => number;
	transport?: (sessionId: string) => AttachTransport;
}

export interface AttachController extends AttachOperations {
	/** What `page_operator` pages through; it can page only while attach is open up to pair or approver. */
	readonly pagePort: AttachPagePort;
	dispose(): void;
}

interface Open {
	sessionId: string;
	host: AttachHost;
	address: string;
	close(): void;
	timer: ReturnType<typeof setInterval>;
	unsubscribeCards: () => void;
	unsubscribeQuestions: () => void;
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

export function createAttachController(deps: AttachControllerDeps): AttachController {
	const now = deps.now ?? Date.now;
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

	const sessionId = (): string | null => deps.chat.getSessionId() ?? deps.session?.current()?.id ?? null;
	const running = (): boolean => deps.chat.isStreaming() || deps.chat.turnPreparation().phase !== "idle";
	const readKeyedBlocks = (): Array<{ key: string; block: AttachBlock }> => {
		const id = sessionId();
		if (id === null || deps.session === undefined) return [];
		const { blocks, keys } = transcriptBlocks({
			sessionId: id,
			exportedAt: "",
			entries: deps.session.readEntries(),
			leafTurnId: deps.session.leafId(),
		});
		const kept: Array<{ key: string; block: AttachBlock }> = [];
		for (let i = 0; i < blocks.length; i += 1) {
			const block = blocks[i] as AttachBlock;
			if (block.kind === "response" && block.text.trim().length === 0 && !block.reasoning) continue;
			kept.push({ key: keys[i] as string, block });
		}
		return kept;
	};
	const readBlocks = (): AttachBlock[] => readKeyedBlocks().map((item) => item.block);
	/** Publish what the ledger recorded since the last look, and return the whole branch. */
	const refresh = (): AttachBlock[] => {
		if (sessionId() === null || deps.session === undefined) return [];
		const items = readKeyedBlocks();
		const nextKeys = new Set<string>();
		const fresh: AttachBlock[] = [];
		for (const item of items) {
			nextKeys.add(item.key);
			if (!sentKeys.has(item.key)) fresh.push(item.block);
		}
		// Keep only keys still on the active branch so compaction or a branch move drops pruned turns,
		// and advance before publishing so a re-entrant refresh never re-emits the same block.
		sentKeys = nextKeys;
		if (open !== null) {
			for (const block of fresh) open.host.publish({ type: "block", block });
		}
		return items.map((item) => item.block);
	};

	/** A pair's words into the session: a steer while a run is going, a turn when idle, refused while a card is open. */
	const say = (text: string, by: AttachActor, voice: boolean): AttachSayOutcome | Promise<AttachSayOutcome> => {
		if (by.role !== "pair") return { status: "refused", detail: "only a pair client can message the session" };
		const origin = `attach pair ${by.clientId}${by.label !== undefined ? ` (${by.label})` : ""}`;
		if (deps.cards().cardOnScreen() !== null)
			return { status: "refused", detail: "an approval card is open on the host; it is answered first" };
		if ((deps.questions?.().questionOnScreen() ?? null) !== null)
			return { status: "refused", detail: "a question is open on the host; it is answered first" };
		if (lastPhase === "tool_blocked")
			return { status: "refused", detail: "an approval card is open on the host; it is answered first" };
		const sent = voice ? withVoiceRegister(text) : text;
		/** The turn that took the text, read once the session has it. */
		const taken = (via: string): AttachSayOutcome => {
			const turnId = deps.comms?.chat.activeTurnId() ?? deps.session?.leafId() ?? null;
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
						deps.showTurn(text, origin);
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

	const port: AttachSessionPort = {
		sessionId: () => open?.sessionId ?? sessionId(),
		transcript: refresh,
		status: () => ({ phase: lastPhase }),
		pendingApprovals: () => {
			const card = deps.cards().cardOnScreen();
			return card === null ? [] : [attachApprovalView(card)];
		},
		resolveApproval: (requestId, decision, by) =>
			deps.cards().answerOnScreen(requestId, decision, { decidedBy: `attach:${by.clientId}`, name: attachActorName(by) })
				? { status: "resolved" }
				: { status: "stale" },
		pendingQuestions: () => {
			const question = deps.questions?.().questionOnScreen() ?? null;
			return question === null ? [] : [attachQuestionView(question)];
		},
		answerQuestion: (requestId, answers, by) =>
			deps.questions?.().answerOnScreen(requestId, answers, { answeredBy: `attach:${by.clientId}` }) ?? {
				status: "stale",
			},
		say: (text, by) => say(text, by, attachRegister("say", by.label) === "voice"),
		ask: async (question, by, signal) => {
			if (asking) return { status: "refused", reason: "a side question is already being answered; ask again in a moment" };
			asking = true;
			try {
				const text = attachRegister("ask", by.label) === "voice" ? withVoiceRegister(question) : question;
				const answer = await deps.chat.askSideQuestion(text, { signal, thinkingLevel: "off" });
				return projectAsideAnswer(answer, (line) => deps.notice("warn", line));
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
		brief: () => {
			const id = sessionId();
			const board = projectSessionBoard({
				operatorTasks: deps.userTasks?.snapshot() ?? [],
				plan: deps.getTaskBoard?.() ?? null,
				decisions: [],
				memory: null,
			});
			const card = deps.cards().cardOnScreen();
			const question = deps.questions?.().questionOnScreen() ?? null;
			let since = phaseSinceAt;
			if (since === null && (lastPhase === "idle" || lastPhase === "ended")) {
				const meta = deps.session?.current();
				const leafId = meta ? deps.session?.leafId() : null;
				const entries = deps.session?.readEntries() ?? [];
				const iso =
					(leafId !== null ? entries.find((entry) => entry.turnId === leafId)?.timestamp : undefined) ??
					entries.at(-1)?.timestamp ??
					meta?.lastActivityAt ??
					meta?.createdAt;
				const parsed = iso !== undefined ? Date.parse(iso) : Number.NaN;
				if (Number.isFinite(parsed)) since = parsed;
			}
			const summary = deps.getLastTurnSummary();
			const lastResponse = summary !== null ? lastCompletedResponseText(readBlocks(), deps.chat.isStreaming()) : null;
			const lastTurn: AttachBriefLastTurn | null =
				summary === null
					? null
					: {
							stopReason: summary.stopReason,
							toolCount: summary.toolCount,
							...(lastResponse !== null ? { lastResponse } : {}),
						};
			return composeAttachBrief({
				phase: lastPhase,
				phaseDurationMs: since !== null ? Math.max(0, now() - since) : null,
				lastTurn,
				plan: board.plan,
				operatorTasks: board.operatorTasks,
				workers: deps.dispatch?.snapshot().running ?? [],
				jobs: (deps.jobs?.list() ?? []).filter((job) => job.owner.sessionId === id).map((job) => ({ state: job.state })),
				approval: card === null ? null : attachApprovalView(card),
				question: question === null ? null : attachQuestionView(question),
			});
		},
		instruction: () => VOICE_INSTRUCTION,
		onPageAcked: (page) => {
			const text = `Paged the operator: ${page.text}`;
			deps.notice("info", text);
			// The notice is the live row; the entry is the same row after /resume, and never model context.
			try {
				if (!deps.session?.current()) return;
				deps.session.appendEntry?.({
					kind: "custom",
					customType: OPERATOR_PAGE_ENTRY,
					parentTurnId: deps.session.leafId() ?? null,
					display: true,
					data: { text },
				});
			} catch {
				// Best effort; the live notice already rendered.
			}
		},
	};
	const commsDeps = deps.comms;
	const comms =
		commsDeps === undefined
			? null
			: createCommsManager({
					round: (request) => commsDeps.chat.commsRound(request),
					blocks: readBlocks,
					brief: port.brief,
					...(commsDeps.recall ? { recall: commsDeps.recall } : {}),
					// The instruction goes through the door a pair's own `say` does, under the same refusals, and the turn
					// it starts answers in the voice register for a spoken call as it does for a PanVoice `say`.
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
		current.unsubscribeCards();
		current.unsubscribeQuestions();
		current.host.close(reason);
		current.close();
		comms?.reset();
		sentKeys.clear();
		openCards.clear();
		openQuestions.clear();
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
				// A session that had no id when the terminal moved to it has one once its first turn runs.
				follow();
				return;
			}
			refresh();
			open.host.publish({ type: "status", status: { phase: lastPhase } });
			if (lastPhase !== "idle" && lastPhase !== "ended") return;
			// The run settled: rebuild the comms prompt if this attach has actually talked and nothing competes.
			// A turn being admitted passes through idle too, and its first request is not what the warm should race.
			if (open.host.canTalk() && comms?.hasTalked() && (lastPhase === "ended" || !running())) comms.warm();
			// A run that ended took its parked calls with it; a card or question it left behind is gone.
			const onScreen = deps.cards().cardOnScreen()?.requestId;
			for (const requestId of [...openCards]) {
				if (requestId === onScreen) continue;
				openCards.delete(requestId);
				open.host.publish({ type: "approval.closed", requestId, status: "expired" });
			}
			const onScreenQuestion = deps.questions?.().questionOnScreen()?.requestId;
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
	];
	/** A run or job of this session ended or changed: the payload `_pancode/event` carries for that kind. */
	const runEnded =
		(kind: "run.completed" | "run.failed") =>
		(payload: DispatchCompletedPayload | DispatchFailedPayload, context?: { sessionId?: string | null }): void => {
			const owner = payload.sessionId ?? context?.sessionId;
			const identity = dispatchIdentity(payload);
			if (open === null || identity === null || (owner != null && owner !== open.sessionId)) return;
			open.host.publish({ type: "event", kind, payload: runEndPayload(kind, identity, payload) });
		};
	unsubscribers.push(
		deps.bus.subscribe("run.completed", runEnded("run.completed")),
		deps.bus.subscribe("run.failed", runEnded("run.failed")),
		deps.bus.subscribe("job.changed", ({ job, complete }) => {
			if (open === null || job?.owner.sessionId !== open.sessionId) return;
			const payload = jobEventPayload(job, complete === true, false, deps.jobs?.spend?.(job.id) ?? null);
			if (payload !== null) open.host.publish({ type: "event", kind: "job.changed", payload: { ...payload } });
		}),
	);
	/** The session the socket last served; the ceiling follows the terminal to the next one. */
	let left: string | null = null;
	const follow = (target?: string): void => {
		const id = target ?? sessionId();
		if (ceiling === null || open !== null || opening || disposed || id === null || id === left) return;
		left = null;
		void openFor(ceiling, id).then((outcome) => deps.notice(outcome.level === "error" ? "warn" : "info", outcome.text));
	};
	const sessionLeft = (): void => {
		phaseSinceAt = null;
		if (open !== null) {
			left = open.sessionId;
			stop("the host moved to another session; attach to that one");
		}
		follow();
	};
	unsubscribers.push(deps.bus.subscribe("session.parked", sessionLeft));
	const sessionEntered = ({ sessionId: nextId }: { sessionId: string }): void => {
		if (open?.sessionId === nextId || nextId !== sessionId()) return;
		phaseSinceAt = null;
		stop("the host moved to another session; attach to that one");
		left = null;
		follow(nextId);
	};
	unsubscribers.push(deps.bus.subscribe("session.reattached", sessionEntered));
	unsubscribers.push(deps.bus.subscribe("session.created", sessionEntered));
	const unsubscribeReset = deps.chat.onSessionReset?.(() => {
		if (open?.sessionId !== sessionId()) sessionLeft();
	});
	if (unsubscribeReset) unsubscribers.push(unsubscribeReset);

	const command = (id: string, role: AttachRole): string =>
		`pancode session attach ${id}${role === "observer" ? "" : ` --role ${role}`}`;

	async function openFor(role: AttachRole, id: string): Promise<{ level: "info" | "warn" | "error"; text: string }> {
		if (opening) return { level: "warn", text: "attach is still opening; run /attach again in a moment" };
		ceiling = role;
		if (open !== null) {
			for (const listener of consentListeners) listener();
			pagingChanged();
			return {
				level: "info",
				text: `attach now admits up to ${role}; ${open.host.presence().length} attached. Join with: ${command(id, role)}`,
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
			notice: deps.notice,
			now,
		});
		try {
			const transport = (deps.transport ?? createUnixSocketTransport)(id);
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
			const questionsPort = deps.questions?.();
			const currentQuestion = questionsPort?.questionOnScreen() ?? null;
			if (currentQuestion !== null) openQuestions.add(currentQuestion.requestId);
			const unsubscribeCards = deps.cards().onCardShown((view) => {
				if (open === null) return;
				openCards.add(view.requestId);
				open.host.publish({ type: "approval.open", request: attachApprovalView(view) });
			});
			const offQuestionOpened =
				questionsPort?.onQuestionOpened((view) => {
					if (open === null) return;
					openQuestions.add(view.requestId);
					open.host.publish({ type: "question.open", request: attachQuestionView(view) });
				}) ?? (() => undefined);
			const offQuestionClosed =
				questionsPort?.onQuestionClosed((event) => {
					if (open === null || !openQuestions.delete(event.requestId)) return;
					open.host.publish({
						type: "question.closed",
						requestId: event.requestId,
						status: event.status,
						...(event.answeredBy !== undefined ? { answeredBy: event.answeredBy } : {}),
					});
				}) ?? (() => undefined);
			const unsubscribeQuestions = () => {
				offQuestionOpened();
				offQuestionClosed();
			};
			open = {
				sessionId: id,
				host,
				address: listener.address,
				close: listener.close,
				timer,
				unsubscribeCards,
				unsubscribeQuestions,
			};
			pagingChanged();
			return {
				level: role === "observer" ? "info" : "warn",
				text: `attach open, up to ${role}, at ${listener.address}. Join from another terminal on this host or over ssh: ${command(id, role)}. /attach off closes it`,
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
			return `attach open (/attach ${ROLE_WORD[ceiling]}) at ${open.address}: ${listing}. Join with: ${command(open.sessionId, ceiling)}`;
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
