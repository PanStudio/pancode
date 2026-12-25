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
import {
	createSessionControlMachine,
	type SessionControlLinkConfig,
	type SessionControlMachine,
	type SessionControlResult,
	type SessionControlRuntimeFacts,
} from "../core/session-control-machine.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { DispatchCompletedPayload, DispatchFailedPayload } from "../core/telemetry/live-events.js";
import { WORKER_RESULT_ORIGIN } from "../core/turn-origin.js";
import type { SessionControlView } from "../core/views/session-control.js";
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
	AttachQuestionViewInput,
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
import { userRowOrigin } from "../domains/session/listing-scan.js";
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
	answerOnScreen(
		requestId: string,
		decision: "approve" | "deny",
		by: { decidedBy: string; name: string },
	): boolean | Promise<boolean>;
	onCardShown(listener: (view: ApprovalRequestView) => void): () => void;
}

/** Thin ask_user interview port injected by an attended surface. */
export interface AttachQuestionScreenPort {
	questionOnScreen(): AttachQuestionViewInput | null;
	answerOnScreen(
		requestId: string,
		answers: ReadonlyArray<AttachQuestionAnswer>,
		by: { answeredBy: string },
	): AttachQuestionOutcome;
	onQuestionOpened(listener: (view: AttachQuestionViewInput) => void): () => void;
	onQuestionClosed(
		listener: (event: { requestId: string; status: "answered" | "cancelled" | "expired"; answeredBy?: string }) => void,
	): () => void;
}

/** Optional surface ports bound into the loop's attach host for notices, shown turns, cards, interviews and briefs. */
export interface AttachScreenPorts {
	runPairTurn?: (text: string, grant: { linkId: string; grantId: string }, submit: () => Promise<void>) => Promise<void>;
	cancelTurn?: (reason: string) => void;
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
	surface?: "headless" | "acp" | "tui";
	bus: Pick<TelemetryHub, "subscribe">;
	chat: Pick<
		ChatLoop,
		| "submit"
		| "steer"
		| "isStreaming"
		| "turnPhase"
		| "onTurnPhase"
		| "getSessionId"
		| "onEvent"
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

export interface HostDecisionSource {
	pendingQuestions(): ReadonlyArray<{ readonly requestId: string; readonly operatorOnly?: boolean }>;
	pendingApprovals(): ReadonlyArray<{ readonly requestId: string; readonly operatorOnly?: boolean }>;
}

export interface AttachControlSurface {
	/** Register an additional live decision source (e.g. ACP permission/interview bridges) with zero duplication. */
	setDecisionSource(source: HostDecisionSource | null): void;
	/** Bump control view sequence and notify observers when runtime work/decision facts changed. */
	bumpControlView(): void;
	/** Current host-authoritative control machine for this session. */
	controlMachine(): SessionControlMachine;
	/** Current host-authoritative control view scoped to `forLinkId` (defaults to the host's local link). */
	controlView(forLinkId?: string): SessionControlView;
	/** The host's own initial local link ID (e.g. TUI terminal or ACP connection starter). */
	localLinkId(): string;
	/** Current grant ID if the host's own local link holds input; otherwise null. */
	localGrantId(): string | null;
	/** Admit an authenticated per-client link on this host (e.g. a GUI client on a GUI-owned ACP session). */
	openLink(
		config: SessionControlLinkConfig,
	): SessionControlResult<{ readonly linkId: string; readonly control: SessionControlView }>;
	/** Disconnect a per-client host link; holder loss moves the grant to reserved. */
	closeLink(linkId: string, reason?: string): SessionControlResult<{ readonly wasHolder: boolean }>;
	/** Explicitly hand over input control from the current holder to a different live eligible link. */
	handoverControl(
		fromLinkId: string,
		grantId: string,
		targetLinkId: string,
	): SessionControlResult<{
		readonly grantId: string;
		readonly holderLinkId: string;
		readonly control: SessionControlView;
	}>;
	/** Verified owner reclaim after confirmed holder loss (`grantState === "reserved"`). */
	reclaimControl(linkId: string): SessionControlResult<{
		readonly grantId: string;
		readonly holderLinkId: string;
		readonly control: SessionControlView;
	}>;
	/** Re-check a captured `(linkId, grantId)` against the live host control machine. */
	checkInputGrant(
		linkId: string,
		grantId: string,
	): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	/** Check whether the host's local link currently holds input control. */
	checkLocalInputGrant(): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeInput(input: {
		readonly linkId: string;
		readonly grantId: string;
		readonly kind: "message" | "steer" | "interrupt";
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeQuestionAnswer(input: {
		readonly linkId: string;
		readonly grantId: string;
		readonly operatorOnly?: boolean;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	authorizeApproval(input: {
		readonly linkId: string;
		readonly grantId: string;
		readonly operatorOnly?: boolean;
	}): SessionControlResult<{ readonly linkId: string; readonly grantId: string }>;
	stopSession(input: {
		readonly linkId: string;
		readonly grantId: string;
		readonly reason?: string;
	}): SessionControlResult;
	/** End and clear the active session's control machine when the host closes that session. */
	closeSession?(reason?: string): void;
	/** Subscribe to local host control view updates (emitted whenever links, grants, or work state change). */
	onControlChanged(listener: (control: SessionControlView) => void): () => void;
}

/** Structured live attach state for surfaces that inspect the line without parsing `status()` prose. */
export interface AttachHostState {
	readonly state: "off" | "armed" | "open";
	readonly role?: AttachRole;
	readonly detail?: string;
}

export interface AttachController extends AttachOperations, AttachControlSurface {
	/** What `page_operator` pages through; it can page only while attach is open up to pair or approver. */
	readonly pagePort: AttachPagePort;
	/** Take one synchronous bounded snapshot of the owner's active branch, phase/turn, and pending requests. */
	snapshot(): AttachSessionSnapshot;
	/** Structured live attach state alongside `status()`. */
	state(): AttachHostState;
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
	const entries = session.readEntries();
	const { blocks, keys } = transcriptBlocks({
		sessionId: id,
		exportedAt: "",
		entries,
		leafTurnId: session.leafId(),
	});
	const results = new Set(
		entries.flatMap((entry) =>
			entry.kind === "message" && userRowOrigin(entry.payload) === WORKER_RESULT_ORIGIN ? [`${entry.turnId}:request`] : [],
		),
	);
	const kept: AttachKeyedBlock[] = [];
	for (let i = 0; i < blocks.length; i += 1) {
		const block = blocks[i] as AttachBlock;
		if (block.kind === "response" && block.text.trim().length === 0 && !block.reasoning) continue;
		// The person passed a worker's result on, and the words are the worker's.
		if (block.kind === "request" && results.has(keys[i] as string))
			block.heading = "Worker result, shared by the operator";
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

function formatControlSummary(view: SessionControlView): string {
	const holder = view.holder;
	const holderDesc = view.you?.holdsInput
		? `this host (${view.you.linkId})`
		: view.grantState === "reserved"
			? "reserved after holder loss (/attach reclaim)"
			: `${holder?.label ?? holder?.linkId ?? "none"} (${holder?.linkId ?? "-"})`;
	const links = view.links
		.map(
			(link) =>
				`${link.linkId}${link.label ? ` (${link.label})` : ""}[${link.holdsInput ? "holder" : link.inputEligible ? "eligible" : "watcher"}]`,
		)
		.join(", ");
	return `control: ${holderDesc}; links: ${links || "none"}`;
}

function formatAttachPresence(open: Open): string {
	const clients = open.host.presence();
	return clients.length === 0
		? "nobody attached"
		: clients
				.map((client) => `${client.clientId}${client.label !== undefined ? ` (${client.label})` : ""} ${client.role}`)
				.join(", ");
}

function readAttachState(ceiling: AttachRole | null, open: Open | null): AttachHostState {
	if (ceiling !== null && open === null) return { state: "armed", role: ceiling };
	if (open === null || ceiling === null) return { state: "off" };
	return { state: "open", role: ceiling, detail: formatAttachPresence(open) };
}

function formatAttachStatus(ceiling: AttachRole | null, open: Open | null, control: SessionControlView): string {
	const summary = formatControlSummary(control);
	if (ceiling !== null && open === null)
		return `attach admits up to ${ceiling} and opens once this session has an id (after its first message). ${summary}. /attach off stops it`;
	if (open === null || ceiling === null)
		return `attach is off (${summary}). /attach observe, /attach approve or /attach pair opens it for this terminal`;
	return `attach open (/attach ${ROLE_WORD[ceiling]}) at ${open.address}: ${formatAttachPresence(open)}. ${summary}. Join with: ${attachJoinCommand(open.sessionId, ceiling)}`;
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

const HOST_OWNER_PRINCIPAL = "host-owner";

function buildHostControlMachine(input: {
	surface: AttachControllerDeps["surface"];
	sessionId: string;
	readFacts: () => SessionControlRuntimeFacts;
	onChange: () => void;
}): SessionControlMachine {
	const starter: SessionControlLinkConfig = {
		principalId: HOST_OWNER_PRINCIPAL,
		principalKind: input.surface === "headless" ? "headless-job" : "human",
		surface: input.surface ?? "tui",
		label: input.surface ?? "tui",
		inputEligible: true,
		canApprove: true,
		canAnswerOperatorOnly: true,
		canRescueHeadless: false,
		canStop: true,
	};
	return createSessionControlMachine({
		sessionId: input.sessionId,
		ownerPrincipalId: HOST_OWNER_PRINCIPAL,
		initialMode: "interactive",
		starter,
		readFacts: input.readFacts,
		onChange: input.onChange,
	});
}

function createHostControlFacade(input: {
	surface: AttachControllerDeps["surface"];
	sessionId: () => string | null;
	readFacts: () => SessionControlRuntimeFacts;
	getOpenHost: () => AttachHost | null;
}): AttachControlSurface & {
	ensure: () => SessionControlMachine;
	closeSession: (reason?: string) => void;
	notifyChanged: () => void;
	dispose: () => void;
} {
	let decisionSource: HostDecisionSource | null = null;
	let machine: SessionControlMachine | null = null;
	const listeners = new Set<(control: SessionControlView) => void>();

	const readCombinedFacts = (): SessionControlRuntimeFacts => {
		const base = input.readFacts();
		if (decisionSource === null) return base;
		const extraQ = decisionSource.pendingQuestions();
		const extraA = decisionSource.pendingApprovals();
		if (extraQ.length === 0 && extraA.length === 0) return base;
		const pendingQuestions = [
			...base.pendingQuestions,
			...extraQ.filter((q) => !base.pendingQuestions.some((item) => item.requestId === q.requestId)),
		];
		const pendingApprovals = [
			...base.pendingApprovals,
			...extraA.filter((a) => !base.pendingApprovals.some((item) => item.requestId === a.requestId)),
		];
		return {
			work: "waiting-decision",
			pendingQuestions,
			pendingApprovals,
		};
	};

	const notifyChanged = (): void => {
		input.getOpenHost()?.broadcastControl();
		if (machine === null || listeners.size === 0) return;
		const view = machine.controlView(machine.initialLinkId);
		for (const listener of listeners) {
			try {
				listener(view);
			} catch {
				// A broken control observer never disrupts host state or other listeners.
			}
		}
	};

	const ensure = (): SessionControlMachine => {
		const id = input.sessionId() ?? "pending";
		if (machine !== null && machine.sessionId === id) return machine;
		// The first submit of a fresh session captures the pending machine's link and grant before the session exists;
		// rebuilding here made that grant stale and the first prompt was recorded but never sent.
		if (machine !== null && id !== "pending" && machine.adoptSessionId(id)) return machine;
		if (machine !== null && machine.sessionId !== "pending") machine.endSession("session switched");
		machine = buildHostControlMachine({
			surface: input.surface,
			sessionId: id,
			readFacts: readCombinedFacts,
			onChange: notifyChanged,
		});
		return machine;
	};

	return {
		ensure,
		notifyChanged,
		setDecisionSource: (source) => {
			decisionSource = source;
			if (machine !== null) machine.bumpViewSeq();
		},
		bumpControlView: () => {
			if (machine !== null) machine.bumpViewSeq();
			else notifyChanged();
		},
		controlMachine: () => ensure(),
		controlView: (forLinkId) => {
			const m = ensure();
			return m.controlView(forLinkId ?? m.initialLinkId);
		},
		localLinkId: () => ensure().initialLinkId,
		localGrantId: () => {
			const m = ensure();
			return m.grantFor(m.initialLinkId);
		},
		openLink: (config) => {
			const m = ensure();
			return m.admitLink({ sessionId: m.sessionId, ...config });
		},
		closeLink: (linkId, reason) => {
			const m = ensure();
			return m.loseLink({ sessionId: m.sessionId, linkId, ...(reason !== undefined ? { reason } : {}) });
		},
		handoverControl: (fromLinkId, grantId, targetLinkId) => {
			const m = ensure();
			const res = m.handoverControl({ sessionId: m.sessionId, fromLinkId, grantId, toLinkId: targetLinkId });
			return res.ok ? { ...res, control: m.controlView(fromLinkId) } : res;
		},
		reclaimControl: (linkId) => {
			const m = ensure();
			const res = m.reclaimControl({ sessionId: m.sessionId, linkId });
			return res.ok ? { ...res, control: m.controlView(linkId) } : res;
		},
		checkInputGrant: (linkId, grantId) => {
			const m = ensure();
			return m.checkInputGrant({ sessionId: m.sessionId, linkId, grantId });
		},
		checkLocalInputGrant: () => {
			const m = ensure();
			const grantId = m.grantFor(m.initialLinkId);
			if (grantId === null) {
				return { ok: false, code: "not-holder", reason: "local host link does not currently hold input control" };
			}
			return m.checkInputGrant({ sessionId: m.sessionId, linkId: m.initialLinkId, grantId });
		},
		authorizeInput: (req) => {
			const m = ensure();
			return m.authorizeInput({ sessionId: m.sessionId, ...req });
		},
		authorizeQuestionAnswer: (req) => {
			const m = ensure();
			return m.authorizeQuestionAnswer({ sessionId: m.sessionId, ...req });
		},
		authorizeApproval: (req) => {
			const m = ensure();
			return m.authorizeApproval({ sessionId: m.sessionId, ...req });
		},
		stopSession: (req) => {
			const m = ensure();
			return m.stopSession({ sessionId: m.sessionId, ...req });
		},
		closeSession: (reason = "session closed") => {
			machine?.endSession(reason);
			machine = null;
		},
		onControlChanged: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: () => {
			machine?.endSession("host disposed");
			machine = null;
			listeners.clear();
		},
	};
}

function bindAttachScreenListeners(
	screen: AttachScreenPorts,
	host: AttachHost,
	isHostCurrent: () => boolean,
	openCards: Set<string>,
	openQuestions: Set<string>,
	notifyControl: () => void,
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
		notifyControl();
	});
	const offQuestionOpened = questionsPort?.onQuestionOpened((view) => {
		if (!isHostCurrent()) return;
		openQuestions.add(view.requestId);
		host.publish({ type: "question.open", request: attachQuestionView(view) });
		notifyControl();
	});
	const offQuestionClosed = questionsPort?.onQuestionClosed((event) => {
		if (!isHostCurrent() || !openQuestions.delete(event.requestId)) return;
		host.publish({
			type: "question.closed",
			requestId: event.requestId,
			status: event.status,
			...(event.answeredBy !== undefined ? { answeredBy: event.answeredBy } : {}),
		});
		notifyControl();
	});
	return () => {
		offCards?.();
		offQuestionOpened?.();
		offQuestionClosed?.();
	};
}

function executeAttachSay(input: {
	text: string;
	by: AttachActor;
	voice: boolean;
	deps: AttachControllerDeps;
	screen: AttachScreenPorts;
	lastPhase: string;
	getOpen: () => Open | null;
	isDisposed: () => boolean;
	machine: SessionControlMachine;
	currentMachine: () => SessionControlMachine;
}): AttachSayOutcome | Promise<AttachSayOutcome> {
	const { text, by, voice, deps, screen, lastPhase, machine } = input;
	const capturedLinkId = by.linkId;
	const capturedGrantId = by.grantId;
	if (capturedLinkId === undefined || capturedGrantId === undefined) {
		return { status: "refused", detail: "only the current input holder can message the session" };
	}
	const grantCheck = machine.checkInputGrant({
		sessionId: machine.sessionId,
		linkId: capturedLinkId,
		grantId: capturedGrantId,
	});
	if (!grantCheck.ok) return { status: "refused", detail: grantCheck.reason };
	const origin = `attach ${by.role} ${by.clientId}${by.label !== undefined ? ` (${by.label})` : ""}`;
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
	// A countdown and a settling turn have nothing to steer: the message goes out as the next turn, which replaces a
	// waiting continuation as the operator's own prompt does.
	if (["streaming", "preparing"].includes(deps.chat.turnPhase().kind)) {
		const liveCheck = machine.checkInputGrant({
			sessionId: machine.sessionId,
			linkId: capturedLinkId,
			grantId: capturedGrantId,
		});
		if (!liveCheck.ok) return { status: "refused", detail: liveCheck.reason };
		return deps.chat.steer(sent, { text, note: origin }, origin, { operatorAuthored: true })
			? taken("steer")
			: { status: "refused", detail: "the session is between runs; send it again in a moment" };
	}
	if (deps.surface === "headless")
		return { status: "refused", detail: "a headless run only accepts steering during its turn" };
	const at = input.getOpen();
	return new Promise((resolve) => {
		let settled = false;
		const settle = (outcome: AttachSayOutcome) => {
			if (settled) return;
			settled = true;
			resolve(outcome);
		};
		const submit = () =>
			deps.chat.submit(sent, {
				display: { text, note: origin },
				origin,
				operatorAuthored: true,
				isAdmissionCurrent: () =>
					input.getOpen() === at &&
					!input.isDisposed() &&
					input.currentMachine() === machine &&
					machine.checkInputGrant({
						sessionId: machine.sessionId,
						linkId: capturedLinkId,
						grantId: capturedGrantId,
					}).ok,
				onAdmitted: () => {
					if (settled) return;
					screen.showTurn?.(text, origin);
					settle(taken("turn"));
				},
			});
		const turn = screen.runPairTurn ? screen.runPairTurn(sent, grantCheck, submit) : submit();
		turn.then(
			() => settle({ status: "refused", detail: "the session's admission declined the turn" }),
			(error: unknown) =>
				settle({
					status: "refused",
					detail: `the turn was not admitted: ${error instanceof Error ? error.message : String(error)}`,
				}),
		);
	});
}

function buildAttachSessionPort(input: {
	deps: AttachControllerDeps;
	getScreen: () => AttachScreenPorts;
	takeSnapshot: () => AttachSessionSnapshot;
	say: (text: string, by: AttachActor, voice: boolean) => AttachSayOutcome | Promise<AttachSayOutcome>;
	notify: (level: "info" | "warn", text: string) => void;
	running: () => boolean;
	ensureControl: () => SessionControlMachine;
	composeBrief: () => string;
}): AttachSessionPort {
	let asking = false;
	return {
		snapshot: input.takeSnapshot,
		pendingApprovals: () => {
			const card = input.getScreen().cards?.().cardOnScreen() ?? null;
			return card === null ? [] : [attachApprovalView(card)];
		},
		resolveApproval: (requestId, decision, by) => {
			const result = input
				.getScreen()
				.cards?.()
				.answerOnScreen(requestId, decision, {
					decidedBy: `attach:${by.clientId}`,
					name: attachActorName(by),
				});
			const outcome = (ok = false) => (ok ? { status: "resolved" as const } : { status: "stale" as const });
			return result instanceof Promise ? result.then(outcome) : outcome(result);
		},
		pendingQuestions: () => {
			const question = input.getScreen().questions?.().questionOnScreen() ?? null;
			return question === null ? [] : [attachQuestionView(question)];
		},
		answerQuestion: (requestId, answers, by) =>
			input
				.getScreen()
				.questions?.()
				.answerOnScreen(requestId, answers, { answeredBy: `attach:${by.clientId}` }) ?? {
				status: "stale",
			},
		say: (text, by) => input.say(text, by, attachRegister("say", by.label) === "voice"),
		ask: async (question, by, signal) => {
			if (asking) return { status: "refused", reason: "a side question is already being answered; ask again in a moment" };
			asking = true;
			try {
				const text = attachRegister("ask", by.label) === "voice" ? withVoiceRegister(question) : question;
				const answer = await input.deps.chat.askSideQuestion(text, { signal, thinkingLevel: "off" });
				return projectAsideAnswer(answer, (line) => input.notify("warn", line));
			} finally {
				asking = false;
			}
		},
		interrupt: (by) => {
			const machine = input.ensureControl();
			if (by.linkId === undefined || by.grantId === undefined) {
				return { status: "refused", detail: "only the current input holder can interrupt the run" };
			}
			const check = machine.authorizeInput({
				sessionId: machine.sessionId,
				linkId: by.linkId,
				grantId: by.grantId,
				kind: "interrupt",
			});
			if (!check.ok) return { status: "refused", detail: check.reason };
			if (!input.running()) return { status: "refused", detail: "no run is active" };
			const refusal = input.deps.chat.interruptRefusal();
			if (refusal !== null) return { status: "refused", detail: refusal };
			const reason = `interrupted by ${attachActorName(by)}`;
			const cancelTurn = input.getScreen().cancelTurn;
			if (cancelTurn !== undefined) cancelTurn(reason);
			else input.deps.chat.cancel({ reason });
			return { status: "accepted", via: "cancelled" };
		},
		brief: input.composeBrief,
		instruction: () => VOICE_INSTRUCTION,
		onPageAcked: (page) => {
			const text = `Paged the operator: ${page.text}`;
			input.notify("info", text);
			recordOperatorPageEntry(input.deps.session, text);
		},
	};
}

function bindControlScreenPorts(ports: AttachScreenPorts, bump: () => void): () => void {
	const offCards = ports.cards?.().onCardShown(bump);
	const offOpened = ports.questions?.().onQuestionOpened(bump);
	const offClosed = ports.questions?.().onQuestionClosed(bump);
	return () => {
		offCards?.();
		offOpened?.();
		offClosed?.();
	};
}

function sweepClosedAttachDecisions(
	open: Open | null,
	screen: AttachScreenPorts,
	openCards: Set<string>,
	openQuestions: Set<string>,
): void {
	if (open === null) return;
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
}

function createAttachComms(input: {
	commsRound: ChatLoop["commsRound"] | undefined;
	blocks: () => AttachBlock[];
	brief: () => string;
	recall: (words: string) => string | null;
	ensureControl: () => SessionControlMachine;
	say: (text: string, by: AttachActor, voice: boolean) => AttachSayOutcome | Promise<AttachSayOutcome>;
}) {
	const commsRound = input.commsRound;
	if (commsRound === undefined) return null;
	return createCommsManager({
		round: (request) => commsRound(request),
		blocks: input.blocks,
		brief: input.brief,
		recall: input.recall,
		steer: (instruction, by, channel) => {
			const machine = input.ensureControl();
			if (by.linkId === undefined || by.grantId === undefined) {
				return { status: "refused", detail: "only the current input holder can hand work to the session" };
			}
			const check = machine.checkInputGrant({
				sessionId: machine.sessionId,
				linkId: by.linkId,
				grantId: by.grantId,
			});
			if (!check.ok) return { status: "refused", detail: check.reason };
			return looksLikeSlashCommand(instruction)
				? { status: "refused", detail: "slash commands stay with the host operator" }
				: input.say(instruction, by, channel === "voice" || attachRegister("say", by.label) === "voice");
		},
	});
}

export function createAttachController(deps: AttachControllerDeps): AttachController {
	const surface = deps.surface ?? "tui";
	let screen: AttachScreenPorts = deps;
	let ceiling: AttachRole | null = null;
	const consentListeners = new Set<() => void>();
	let pagingChanged = (): void => {};
	let open: Open | null = null;
	let opening: Promise<unknown> | null = null;
	let admissionGeneration = 0;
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

	const now = (): number => (screen.now ?? Date.now)();
	const notify = (level: "info" | "warn", text: string): void => {
		screen.notice?.(level, text);
	};
	const sessionId = (): string | null => deps.chat.getSessionId() ?? deps.session?.current()?.id ?? null;
	const running = (): boolean => deps.chat.turnPhase().kind !== "idle";
	const controlFacade = createHostControlFacade({
		surface,
		sessionId: () => open?.sessionId ?? sessionId(),
		getOpenHost: () => open?.host ?? null,
		readFacts: () => {
			const card = screen.cards?.().cardOnScreen() ?? null;
			const question = screen.questions?.().questionOnScreen() ?? null;
			const pendingApprovals = card === null ? [] : [{ requestId: card.requestId }];
			const pendingQuestions =
				question === null
					? []
					: [{ requestId: question.requestId, ...(question.operatorOnly === true ? { operatorOnly: true } : {}) }];
			const work =
				pendingApprovals.length > 0 || pendingQuestions.length > 0 || lastPhase === "tool_blocked"
					? "waiting-decision"
					: running()
						? "running"
						: "idle";
			return { work, pendingQuestions, pendingApprovals };
		},
	});
	const currentStatus = (): AttachStatus => ({
		phase: lastPhase,
		turnId: deps.chat.activeTurnId(),
		leafTurnId: deps.session?.current() ? deps.session.leafId() : null,
	});
	const readKeyedBlocks = (): AttachKeyedBlock[] => readKeyedSessionBlocks(deps.session, sessionId());
	const readBlocks = (): AttachBlock[] => readKeyedBlocks().map((item) => item.block);
	const pendingApprovals = () => {
		const card = screen.cards?.().cardOnScreen() ?? null;
		return card === null ? [] : [attachApprovalView(card)];
	};
	const pendingQuestions = () => {
		const question = screen.questions?.().questionOnScreen() ?? null;
		return question === null ? [] : [attachQuestionView(question)];
	};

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
		const branchDiverged = [...sentKeys].some((priorKey) => !nextKeys.has(priorKey));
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
		const approvals = pendingApprovals();
		const questions = pendingQuestions();
		for (const item of approvals) openCards.add(item.requestId);
		for (const item of questions) openQuestions.add(item.requestId);
		return {
			sessionId: open?.sessionId ?? sessionId(),
			blocks: items,
			status: currentStatus(),
			pendingApprovals: approvals,
			pendingQuestions: questions,
		};
	};

	let unbindLocalScreen = bindControlScreenPorts(screen, controlFacade.bumpControlView);

	/** A holder's words into the session: a steer while a run is going, a turn when idle, refused while a decision is open. */
	const say = (text: string, by: AttachActor, voice: boolean): AttachSayOutcome | Promise<AttachSayOutcome> =>
		executeAttachSay({
			text,
			by,
			voice,
			deps,
			screen,
			lastPhase,
			getOpen: () => open,
			isDisposed: () => disposed,
			machine: controlFacade.ensure(),
			currentMachine: () => controlFacade.controlMachine(),
		});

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

	const port: AttachSessionPort = buildAttachSessionPort({
		deps,
		getScreen: () => screen,
		takeSnapshot,
		say,
		notify,
		running,
		ensureControl: () => controlFacade.ensure(),
		composeBrief,
	});

	const comms = createAttachComms({
		commsRound: deps.chat.commsRound,
		blocks: readBlocks,
		brief: port.brief,
		recall: (words) => screen.recallForComms?.(words) ?? null,
		ensureControl: () => controlFacade.ensure(),
		say,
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

	const sweepClosedDecisions = (): void => sweepClosedAttachDecisions(open, screen, openCards, openQuestions);

	/** Publish the phase just entered; null when no client is served, which is when a held-open ceiling follows the session. */
	const publishPhase = (): Open | null => {
		if (open === null) follow();
		else {
			refresh();
			open.host.publish({ type: "status", status: currentStatus() });
		}
		controlFacade.bumpControlView();
		return open;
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
			const current = publishPhase();
			if (current === null || (lastPhase !== "idle" && lastPhase !== "ended")) return;
			if (current.host.canTalk() && comms?.hasTalked() && (lastPhase === "ended" || !running())) comms.warm();
			sweepClosedDecisions();
		}),
		deps.bus.subscribe("approval.resolved", (payload) => {
			if (open !== null && typeof payload.requestId === "string" && openCards.delete(payload.requestId)) {
				open.host.publish({
					type: "approval.closed",
					requestId: payload.requestId,
					status: payload.status,
					...(payload.decidedBy !== undefined ? { decidedBy: payload.decidedBy } : {}),
				});
			}
			controlFacade.bumpControlView();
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
	// Only the TUI emits agent.status_changed. A run can exit before the next ledger poll (#72).
	if (surface !== "tui") {
		const enter = (phase: "thinking" | "retrying" | "ended"): void => {
			lastPhase = phase;
			phaseSinceAt = now();
			if (publishPhase() !== null && phase === "ended") sweepClosedDecisions();
		};
		unsubscribers.push(
			deps.chat.onEvent((event) => {
				if (event.type === "agent_start") enter("thinking");
				else if (event.type === "retry_status" && event.status.phase === "scheduled") enter("retrying");
			}),
			// An `agent_end` closes one attempt, and a retry, a compaction or a continuation may follow it.
			deps.chat.onTurnPhase(({ kind }) => {
				if (kind === "idle" && lastPhase !== "idle" && lastPhase !== "ended") enter("ended");
			}),
		);
	}
	const unsubscribeReset = deps.chat.onSessionReset?.(() => {
		if (open?.sessionId !== sessionId()) sessionLeft();
	});
	if (unsubscribeReset) unsubscribers.push(unsubscribeReset);

	async function openFor(
		role: AttachRole,
		id: string,
		generation = admissionGeneration,
	): Promise<{ level: "info" | "warn" | "error"; text: string }> {
		if (opening !== null) return { level: "warn", text: "attach is still opening; run /attach again in a moment" };
		ceiling = role;
		if (open !== null) {
			for (const listener of consentListeners) listener();
			pagingChanged();
			return {
				level: "info",
				text: `attach now admits up to ${role}; ${open.host.presence().length} attached. Join with: ${attachJoinCommand(id, role)}`,
			};
		}
		const host = createAttachHost({
			session: port,
			// Never the reserved id: until the session exists the next `ensure` would end that machine under the open host.
			control: controlFacade.ensure(),
			onSessionStopped: (reason?: string) => {
				const stopReason = reason ?? "stopped by attach";
				if (screen.cancelTurn !== undefined) screen.cancelTurn(stopReason);
				else deps.chat.cancel({ reason: stopReason });
				admissionGeneration++;
				ceiling = null;
				stop("the session was stopped");
			},
			consent: {
				ceiling: () => ceiling,
				...(surface === "headless"
					? {
							linkRights: (_id: string, role: AttachRole) => {
								const rescue = attachRoleAllows(role, "say");
								return { inputEligible: rescue, canApprove: false, canRescueHeadless: rescue, canStop: rescue };
							},
						}
					: {}),
				subscribe: (listener) => {
					consentListeners.add(listener);
					return () => consentListeners.delete(listener);
				},
			},
			notice: notify,
			now,
		});
		const attempt = (async (): Promise<{ level: "info" | "warn" | "error"; text: string }> => {
			try {
				const transport = (screen.transport ?? createUnixSocketTransport)(id);
				const listener = await transport.listen((connection) => host.connect(connection));
				const current = sessionId();
				if (disposed || ceiling === null || generation !== admissionGeneration || (current !== null && current !== id)) {
					host.close("the host stopped admitting attach clients");
					listener.close();
					if (!disposed && ceiling !== null && generation === admissionGeneration && current !== null) {
						opening = null;
						return await openFor(ceiling, current, generation);
					}
					return { level: "info", text: "attach off" };
				}
				sentKeys = new Set(readKeyedBlocks().map((item) => item.key));
				const timer = setInterval(() => {
					if (open !== null && open.host.presence().length > 0) refresh();
				}, REFRESH_MS);
				timer.unref?.();
				const unsubscribeScreen = bindAttachScreenListeners(
					screen,
					host,
					() => open?.host === host,
					openCards,
					openQuestions,
					controlFacade.bumpControlView,
				);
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
				if (generation === admissionGeneration) ceiling = null;
				return {
					level: "error",
					text: `attach could not open: ${error instanceof Error ? error.message : String(error)}`,
				};
			}
		})();
		opening = attempt;
		return attempt.finally(() => {
			if (opening === attempt) opening = null;
		});
	}

	const pagePort: AttachPagePort = {
		canPage: () => open !== null && ceiling !== null && attachRoleAllows(ceiling, "page.ack"),
		page: (request) => (pagePort.canPage() ? (open?.host.page(request) ?? null) : null),
		watch: (listener) => {
			pagingChanged = listener;
		},
	};

	const rebindScreen = (next: AttachScreenPorts): void => {
		screen = next;
		unbindLocalScreen();
		unbindLocalScreen = bindControlScreenPorts(screen, controlFacade.bumpControlView);
		const activeOpen = open;
		if (activeOpen !== null) {
			activeOpen.unsubscribeScreen();
			activeOpen.unsubscribeScreen = bindAttachScreenListeners(
				screen,
				activeOpen.host,
				() => open?.host === activeOpen.host,
				openCards,
				openQuestions,
				controlFacade.bumpControlView,
			);
		}
		controlFacade.bumpControlView();
	};

	return {
		pagePort,
		snapshot: takeSnapshot,
		setDecisionSource: controlFacade.setDecisionSource,
		bumpControlView: controlFacade.bumpControlView,
		controlMachine: controlFacade.controlMachine,
		controlView: controlFacade.controlView,
		localLinkId: controlFacade.localLinkId,
		localGrantId: controlFacade.localGrantId,
		openLink: controlFacade.openLink,
		closeLink: controlFacade.closeLink,
		handoverControl: controlFacade.handoverControl,
		reclaimControl: controlFacade.reclaimControl,
		checkInputGrant: controlFacade.checkInputGrant,
		checkLocalInputGrant: controlFacade.checkLocalInputGrant,
		authorizeInput: controlFacade.authorizeInput,
		authorizeQuestionAnswer: controlFacade.authorizeQuestionAnswer,
		authorizeApproval: controlFacade.authorizeApproval,
		stopSession(req) {
			const res = controlFacade.stopSession(req);
			if (res.ok) {
				admissionGeneration++;
				ceiling = null;
				stop("the session was stopped");
			}
			return res;
		},
		closeSession: controlFacade.closeSession,
		onControlChanged: controlFacade.onControlChanged,
		bindScreen(ports) {
			const bound: AttachScreenPorts = { ...deps, ...ports };
			rebindScreen(bound);
			return () => {
				if (screen === bound) rebindScreen(deps);
			};
		},
		async admit(role) {
			if (disposed) return { level: "error", text: "attach is unavailable while the terminal shuts down" };
			if (role === null) {
				const generation = ++admissionGeneration;
				ceiling = null;
				left = null;
				while (opening !== null) {
					await opening;
					if (generation !== admissionGeneration) return { level: "info", text: "attach off" };
				}
				if (open === null) return { level: "info", text: "attach is already off" };
				stop("the host stopped admitting attach clients");
				return { level: "info", text: "attach off: the socket is closed and every client was dropped" };
			}
			try {
				const generation = ++admissionGeneration;
				while (opening !== null) {
					await opening;
					if (generation !== admissionGeneration || disposed) return { level: "info", text: "attach off" };
				}
				const pending = deps.session?.pendingCreate();
				if (pending) await pending;
				if (generation !== admissionGeneration) return { level: "info", text: "attach off" };
				if (disposed) return { level: "error", text: "attach is unavailable while the terminal shuts down" };
				const id = sessionId() ?? deps.session?.reserveId?.();
				if (!id) return { level: "error", text: "attach requires the session service" };
				return openFor(role, id, generation);
			} catch (error) {
				return { level: "error", text: `attach could not open: ${error instanceof Error ? error.message : String(error)}` };
			}
		},
		status() {
			return formatAttachStatus(ceiling, open, controlFacade.controlView());
		},
		state() {
			return readAttachState(ceiling, open);
		},
		dispose() {
			if (disposed) return;
			disposed = true;
			unbindLocalScreen();
			if (open !== null && surface !== "tui") refresh();
			stop("the host is exiting");
			controlFacade.dispose();
			for (const unsubscribe of unsubscribers) unsubscribe();
			consentListeners.clear();
		},
	};
}
