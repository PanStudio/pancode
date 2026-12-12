// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What the app says about a saved task another process holds open. Pure, so it is testable without a browser.

import type { LiveElsewhere } from "../../contracts/sessions.js";
import type {
	AcpAttachApproval,
	AcpAttachBlock,
	AcpAttachJoinResult,
	AcpAttachKeyedBlock,
	AcpAttachQuestion,
	AcpAttachStatus,
	AcpAttachUpdateNotification,
} from "../../contracts/wire.js";

const WHERE: Readonly<Record<LiveElsewhere["surface"], string>> = {
	terminal: "Live in the terminal",
	headless: "Running headless",
	app: "Open in another app",
	process: "Open in another process",
};

/** "Live in the terminal since 10:02": `since` is already formatted for this machine. */
export function liveElsewhereLabel(live: LiveElsewhere, since: string): string {
	return `${WHERE[live.surface]} since ${since}`;
}

/** What Take over does to the holder, in the words the holder itself prints when it ends. */
export function takeOverExplanation(live: LiveElsewhere): string {
	if (!live.canTakeOver) return "It cannot be asked to end from here. Close it where it runs, then resume it here.";
	if (live.stale)
		return `Its heartbeat has stopped, so Take over releases it. If pid ${live.pid} on ${live.host} wakes, it finds the release and writes nothing more.`;
	return `Take over asks pid ${live.pid} on ${live.host} to end. It says it was taken over, writes nothing more, and this session resumes here.`;
}

export type LiveObserveConnection = "connecting" | "live" | "reconnecting" | "unavailable" | "ended";

export interface LiveObserveState {
	readonly connection: LiveObserveConnection;
	readonly watchId: string | null;
	readonly blocks: ReadonlyArray<AcpAttachKeyedBlock>;
	readonly omitted: number;
	readonly status: AcpAttachStatus | null;
	readonly pendingApprovals: ReadonlyArray<AcpAttachApproval>;
	readonly pendingQuestions: ReadonlyArray<AcpAttachQuestion>;
	readonly notice: string | null;
}

export function initialLiveObserveState(): LiveObserveState {
	return {
		connection: "connecting",
		watchId: null,
		blocks: [],
		omitted: 0,
		status: null,
		pendingApprovals: [],
		pendingQuestions: [],
		notice: null,
	};
}

/** Replace the entire observed state with one fresh snapshot (initial join or reconnect). Never appends. */
export function applyLiveObserveSnapshot(joined: AcpAttachJoinResult): LiveObserveState {
	return {
		connection: "live",
		watchId: joined.watchId,
		blocks: joined.snapshot.blocks,
		omitted: joined.snapshot.omitted,
		status: joined.snapshot.status,
		pendingApprovals: joined.snapshot.pendingApprovals,
		pendingQuestions: joined.snapshot.pendingQuestions,
		notice: null,
	};
}

function upsertByRequestId<T extends { requestId: string }>(items: ReadonlyArray<T>, next: T): T[] {
	return [...items.filter((item) => item.requestId !== next.requestId), next];
}

/** Fold one keyed live update into the active watch, ignoring any late frame from a prior subscription. */
export function applyLiveObserveUpdate(state: LiveObserveState, update: AcpAttachUpdateNotification): LiveObserveState {
	if (state.watchId === null || update.watchId !== state.watchId) return state;
	const { event } = update;
	switch (event.type) {
		case "block":
			return state.blocks.some((item) => item.key === event.key)
				? state
				: { ...state, blocks: [...state.blocks, { key: event.key, block: event.block }] };
		case "replay":
			return { ...state, blocks: event.blocks, omitted: event.omitted };
		case "status":
			return { ...state, status: event.status };
		case "approval.open":
			return { ...state, pendingApprovals: upsertByRequestId(state.pendingApprovals, event.request) };
		case "approval.closed":
			return { ...state, pendingApprovals: state.pendingApprovals.filter((item) => item.requestId !== event.requestId) };
		case "question.open":
			return { ...state, pendingQuestions: upsertByRequestId(state.pendingQuestions, event.request) };
		case "question.closed":
			return { ...state, pendingQuestions: state.pendingQuestions.filter((item) => item.requestId !== event.requestId) };
		case "detached":
			return { ...state, connection: event.ownerStopped ? "ended" : "reconnecting", notice: event.reason };
		case "event":
			return state;
	}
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
			return "User";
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
