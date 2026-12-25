// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What the app says about a saved task another process holds open. Pure, so it is testable without a browser.

import { surfaceStateWords } from "../../../../src/core/views/surface-state.js";
import type { LiveElsewhere } from "../../contracts/sessions.js";
import type {
	AcpAttachApproval,
	AcpAttachBlock,
	AcpAttachJoinResult,
	AcpAttachKeyedBlock,
	AcpAttachQuestion,
	AcpAttachStatus,
	AcpAttachUpdateNotification,
	AcpSessionControlLink,
	AcpSessionControlView,
} from "../../contracts/wire.js";

const WHERE: Readonly<Record<LiveElsewhere["surface"], string>> = {
	terminal: "Live in the terminal",
	headless: "Running headless",
	app: "Open in another app",
	process: "Open in another process",
};

/** "Live in the terminal since 10:02": `since` is already formatted for this machine. */
export function liveElsewhereLabel(live: LiveElsewhere, since: string): string {
	return `${WHERE[live.surface]} since ${since}${live.activity ? ` · ${surfaceStateWords(live.activity)}` : ""}`;
}

/** Read-only explanation when another process holds this session open. */
export function liveElsewhereExplanation(live: LiveElsewhere, showingLive: boolean): string {
	return showingLive
		? `Watching live from pid ${live.pid} on ${live.host}.`
		: `Held by pid ${live.pid} on ${live.host}. Close it there to resume here.`;
}

export type LiveObserveConnection = "connecting" | "live" | "reconnecting" | "unavailable" | "ended";

export interface LiveObserveState {
	readonly connection: LiveObserveConnection;
	readonly subscriptionId: string | null;
	readonly watchId: string | null;
	readonly clientId: string | null;
	readonly linkId: string | null;
	readonly owner: AcpAttachJoinResult["owner"] | null;
	readonly control: AcpSessionControlView | null;
	readonly blocks: ReadonlyArray<AcpAttachKeyedBlock>;
	readonly omitted: number;
	readonly status: AcpAttachStatus | null;
	readonly pendingApprovals: ReadonlyArray<AcpAttachApproval>;
	readonly pendingQuestions: ReadonlyArray<AcpAttachQuestion>;
	readonly notice: string | null;
	readonly updatedAt: number;
}

export function initialLiveObserveState(): LiveObserveState {
	return {
		connection: "connecting",
		subscriptionId: null,
		watchId: null,
		clientId: null,
		linkId: null,
		owner: null,
		control: null,
		blocks: [],
		omitted: 0,
		status: null,
		pendingApprovals: [],
		pendingQuestions: [],
		notice: null,
		updatedAt: 0,
	};
}

/** Replace the entire observed state with one fresh snapshot (initial join or reconnect). Never appends. */
export function applyLiveObserveSnapshot(
	joined: AcpAttachJoinResult & { readonly subscriptionId?: string },
	now: number,
): LiveObserveState {
	return {
		connection: "live",
		subscriptionId: joined.subscriptionId ?? null,
		watchId: joined.watchId,
		clientId: joined.clientId,
		linkId: joined.linkId ?? null,
		owner: joined.owner,
		control: joined.snapshot.control ?? null,
		blocks: joined.snapshot.blocks,
		omitted: joined.snapshot.omitted,
		status: joined.snapshot.status,
		pendingApprovals: joined.snapshot.pendingApprovals,
		pendingQuestions: joined.snapshot.pendingQuestions,
		notice: null,
		updatedAt: now,
	};
}

function upsertByRequestId<T extends { requestId: string }>(items: ReadonlyArray<T>, next: T): T[] {
	return [...items.filter((item) => item.requestId !== next.requestId), next];
}

/** Fold one keyed live update into the active watch, ignoring any late frame from a prior subscription. */
export function applyLiveObserveUpdate(
	state: LiveObserveState,
	update: AcpAttachUpdateNotification,
	now: number,
): LiveObserveState {
	if (state.watchId === null || update.watchId !== state.watchId) return state;
	const { event } = update;
	switch (event.type) {
		case "block":
			return state.blocks.some((item) => item.key === event.key)
				? state
				: { ...state, blocks: [...state.blocks, { key: event.key, block: event.block }], updatedAt: now };
		case "replay":
			return { ...state, blocks: event.blocks, omitted: event.omitted, updatedAt: now };
		case "status":
			return { ...state, status: event.status, updatedAt: now };
		case "control": {
			const next = event.control;
			if (next.sessionId !== update.sessionId) return state;
			if (state.linkId !== null && next.you !== null && next.you.linkId !== state.linkId) return state;
			if (state.control !== null) {
				if (state.control.mode === "ended" && next.mode !== "ended") return state;
				if (next.seq <= state.control.seq) return state;
			}
			return { ...state, control: next, updatedAt: now };
		}
		case "approval.open":
			return { ...state, pendingApprovals: upsertByRequestId(state.pendingApprovals, event.request), updatedAt: now };
		case "approval.closed":
			return {
				...state,
				pendingApprovals: state.pendingApprovals.filter((item) => item.requestId !== event.requestId),
				updatedAt: now,
			};
		case "question.open":
			return { ...state, pendingQuestions: upsertByRequestId(state.pendingQuestions, event.request), updatedAt: now };
		case "question.closed":
			return {
				...state,
				pendingQuestions: state.pendingQuestions.filter((item) => item.requestId !== event.requestId),
				updatedAt: now,
			};
		case "detached":
			return {
				...state,
				connection: event.ownerStopped ? "ended" : "reconnecting",
				notice: event.reason,
				updatedAt: now,
			};
		case "event":
			return state;
	}
}

/**
 * Monotonically folds a control view returned by a watched action/transfer response.
 * Ignores late responses from a different subscription, old link, or stale/equal seq (`<=`).
 */
export function applyLiveObserveControlResult(
	state: LiveObserveState,
	incoming: AcpSessionControlView | undefined,
	subscriptionId: string,
	linkId: string | null,
): LiveObserveState {
	if (!incoming || state.subscriptionId !== subscriptionId || state.linkId !== linkId) return state;
	if (state.linkId !== null && incoming.you !== null && incoming.you.linkId !== state.linkId) return state;
	if (state.control !== null) {
		if (state.control.mode === "ended" && incoming.mode !== "ended") return state;
		if (incoming.seq <= state.control.seq) return state;
	}
	return { ...state, control: incoming };
}

export interface WatchedControlCapabilities {
	readonly holdsInput: boolean;
	/** Exact host-scoped `yourGrantId` only while this watch holds input; null for every passive observer. */
	readonly grantId: string | null;
	readonly canInput: boolean;
	readonly canInterrupt: boolean;
	readonly canApprove: boolean;
	readonly canAnswerQuestion: boolean;
	readonly canHandover: boolean;
	readonly canReclaim: boolean;
	/** Live named transfer targets reported by the host (never synthesized in the GUI). */
	readonly targets: ReadonlyArray<AcpSessionControlLink>;
}

/** Projects strictly host-permitted controls for a watched live session; passive observers never acquire rights. */
export function watchedControlCapabilities(state: LiveObserveState): WatchedControlCapabilities {
	const control = state.control;
	const active =
		state.connection === "live" && state.subscriptionId !== null && state.linkId !== null && control !== null;
	const holdsInput =
		active &&
		control.grantState === "held" &&
		control.you?.holdsInput === true &&
		typeof control.yourGrantId === "string" &&
		control.yourGrantId.length > 0;
	const grantId = holdsInput ? (control.yourGrantId ?? null) : null;
	const targets = active
		? control.transferTargets
				.map((id) => control.links.find((link) => link.linkId === id))
				.filter((link): link is AcpSessionControlLink => link !== undefined)
		: [];
	return {
		holdsInput,
		grantId,
		canInput: holdsInput && control.permitted.input,
		canInterrupt: holdsInput && control.permitted.interrupt,
		canApprove: holdsInput && control.permitted.approve,
		canAnswerQuestion: holdsInput && control.permitted.answerQuestion,
		canHandover: holdsInput && control.permitted.handover && targets.length > 0,
		canReclaim: active && control.permitted.reclaim,
		targets,
	};
}

export interface WatchedHandoverSelection {
	readonly subscriptionId: string;
	readonly grantId: string;
	readonly linkId: string;
}

/** Resolves a deliberately selected watched handover target only while subscription, grantId and target link still match. */
export function resolveWatchedHandoverTarget(
	selection: WatchedHandoverSelection | null,
	state: LiveObserveState,
	caps: WatchedControlCapabilities,
): AcpSessionControlLink | null {
	if (!selection || !caps.canHandover || caps.grantId === null || state.subscriptionId === null) return null;
	if (selection.subscriptionId !== state.subscriptionId || selection.grantId !== caps.grantId) return null;
	return caps.targets.find((target) => target.linkId === selection.linkId) ?? null;
}

export interface WatchedQuestionDraft {
	readonly selected: readonly string[];
	readonly text: string;
}

export type WatchedAttachQuestionItem = AcpAttachQuestion["questions"][number];

export function blankWatchedQuestionDrafts(round: AcpAttachQuestion): WatchedQuestionDraft[] {
	return round.questions.map(() => ({ selected: [], text: "" }));
}

/** Toggles one offered option label, honoring `multiSelect` and keeping labels in offered order. */
export function toggleWatchedQuestionOption(
	question: WatchedAttachQuestionItem,
	draft: WatchedQuestionDraft,
	label: string,
): WatchedQuestionDraft {
	const offered = question.options ?? [];
	if (!offered.some((opt) => opt.label === label)) return draft;
	if (draft.selected.includes(label)) {
		return { ...draft, selected: draft.selected.filter((item) => item !== label) };
	}
	if (!question.multiSelect) return { ...draft, selected: [label] };
	const chosen = new Set([...draft.selected, label]);
	return { ...draft, selected: offered.map((opt) => opt.label).filter((item) => chosen.has(item)) };
}

export function watchedQuestionReady(
	question: WatchedAttachQuestionItem,
	draft: WatchedQuestionDraft | undefined,
): boolean {
	if (!draft) return false;
	const offered = question.options ?? [];
	const validSelected =
		draft.selected.every((label) => offered.some((opt) => opt.label === label)) &&
		(question.multiSelect === true || draft.selected.length <= 1);
	if (!validSelected) return false;
	const hasText = question.allowFreeText && draft.text.trim().length > 0;
	return draft.selected.length > 0 || hasText;
}

/** Builds a host-valid `_pancode/attach/action` `reply.answers` payload, preserving both multiSelect options and free text. */
export function watchedQuestionSubmission(
	round: AcpAttachQuestion,
	drafts: readonly WatchedQuestionDraft[],
): Array<{ options?: string[]; text?: string }> | null {
	if (round.questions.length === 0 || drafts.length !== round.questions.length) return null;
	const answers: Array<{ options?: string[]; text?: string }> = [];
	for (let i = 0; i < round.questions.length; i += 1) {
		const question = round.questions[i];
		const draft = drafts[i];
		if (!question || !draft || !watchedQuestionReady(question, draft)) return null;
		const text = question.allowFreeText ? draft.text.trim() : "";
		answers.push({
			...(draft.selected.length > 0 ? { options: [...draft.selected] } : {}),
			...(text.length > 0 ? { text } : {}),
		});
	}
	return answers;
}

const OBSERVE_RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 6_000, 8_000] as const;

export function nextObserveReconnectDelay(attempt: number): number | undefined {
	return OBSERVE_RECONNECT_DELAYS_MS[attempt];
}

export function applyLiveObserveStatus(
	state: LiveObserveState,
	connection: "unavailable" | "reconnecting",
	notice: string,
): LiveObserveState {
	return { ...state, connection, notice };
}

export function observeDisplayState(state: LiveObserveState): { showingLive: boolean; useSavedFallback: boolean } {
	const showingLive =
		state.connection === "live" ||
		state.connection === "reconnecting" ||
		(state.connection === "ended" && state.blocks.length > 0);
	const useSavedFallback =
		state.connection === "unavailable" || (state.connection === "ended" && state.blocks.length === 0);
	return { showingLive, useSavedFallback };
}

const PHASE_LABELS: Readonly<Record<string, string>> = {
	idle: "Idle",
	streaming: "Responding",
	thinking: "Thinking",
	tool_running: "Running tool",
	tool_blocked: "Waiting for approval",
	ended: "Ended",
};

export function observePhaseLabel(phase: string | undefined): string {
	if (!phase) return "Live";
	return PHASE_LABELS[phase] ?? phase.replace(/_/g, " ");
}

export function observeBlockHeading(block: AcpAttachBlock): string {
	switch (block.kind) {
		case "request":
			return block.heading ?? "User";
		case "response":
			return block.model ? `Assistant · ${block.model}` : "Assistant";
		case "tool":
			return `Tool · ${block.name}${block.viaGateway ? " (gateway)" : ""}`;
		case "result":
			return `${block.name} · ${block.failed ? "failed" : "done"}`;
		case "note":
			return block.title;
	}
}
