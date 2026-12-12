// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What the app says about a saved task another process holds open. Pure, so it is testable without a browser.

import type { LiveElsewhere } from "../../contracts/sessions.js";
import type {
	AcpAttachApproval,
	AcpAttachBlock,
	AcpAttachJoinResult,
	AcpAttachKeyedBlock,
	AcpAttachOwner,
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
	readonly clientId: string | null;
	readonly owner: AcpAttachOwner | null;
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
		clientId: null,
		owner: null,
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
		clientId: joined.clientId,
		owner: joined.owner,
		blocks: joined.snapshot.blocks,
		omitted: joined.snapshot.omitted,
		status: joined.snapshot.status,
		pendingApprovals: joined.snapshot.pendingApprovals,
		pendingQuestions: joined.snapshot.pendingQuestions,
		notice: null,
	};
}

/** Fold one keyed live update into the active watch, ignoring any late frame from a prior subscription. */
export function applyLiveObserveUpdate(state: LiveObserveState, update: AcpAttachUpdateNotification): LiveObserveState {
	if (state.watchId === null || update.watchId !== state.watchId) return state;
	const { event } = update;
	switch (event.type) {
		case "block": {
			if (state.blocks.some((item) => item.key === event.key)) return state;
			return { ...state, blocks: [...state.blocks, { key: event.key, block: event.block }] };
		}
		case "replay":
			return { ...state, blocks: event.blocks, omitted: event.omitted };
		case "status":
			return { ...state, status: event.status };
		case "approval.open": {
			const rest = state.pendingApprovals.filter((item) => item.requestId !== event.request.requestId);
			return { ...state, pendingApprovals: [...rest, event.request] };
		}
		case "approval.closed":
			return {
				...state,
				pendingApprovals: state.pendingApprovals.filter((item) => item.requestId !== event.requestId),
			};
		case "question.open": {
			const rest = state.pendingQuestions.filter((item) => item.requestId !== event.request.requestId);
			return { ...state, pendingQuestions: [...rest, event.request] };
		}
		case "question.closed":
			return {
				...state,
				pendingQuestions: state.pendingQuestions.filter((item) => item.requestId !== event.requestId),
			};
		case "detached":
			return {
				...state,
				connection: event.ownerStopped ? "ended" : "reconnecting",
				notice: event.reason,
			};
		case "event":
			return state;
	}
}

export function applyLiveObserveUnavailable(state: LiveObserveState, message: string): LiveObserveState {
	return { ...state, connection: "unavailable", notice: message };
}

export function applyLiveObserveReconnecting(state: LiveObserveState, message: string): LiveObserveState {
	return { ...state, connection: "reconnecting", notice: message };
}

export function observePhaseLabel(phase: string | undefined): string {
	switch (phase) {
		case "idle":
			return "Idle";
		case "streaming":
			return "Responding";
		case "thinking":
			return "Thinking";
		case "tool_running":
			return "Running tool";
		case "tool_blocked":
			return "Waiting for approval";
		case "ended":
			return "Ended";
		default:
			return phase ? phase.replace(/_/g, " ") : "Live";
	}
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
