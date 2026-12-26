// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Asynchronous session titler wired to role `title` (`operatorMemory.titleModelClient()`).
 *
 * - Never emits a prompt-derived fallback title: if role `title` is off/unrouted,
 *   or the call fails/times out/returns junk, nothing is emitted or saved.
 * - Runs completely off the submit path: `onOperatorTurn` only bumps the turn
 *   generation, aborts any in-flight call, and schedules one `setImmediate` callback.
 * - Supersession runs before dedup: every new turn invalidates any earlier in-flight
 *   request even when the input is identical. Dedup compares exact outbound prompt
 *   bytes against the last completed refresh to avoid redundant calls.
 * - Tracks explicit operator `/rename` ownership (across restarts a name is the operator's unless the
 *   goal records it as generated) and invalidates all pending work on park/switch.
 * - The same title names the session's goal while the session founded it and the operator has not named the goal.
 *   The goal and its revision are observed before the call; the store refuses the publish when the session moved or
 *   the goal changed meanwhile (an operator rename among them), so a late title touches neither goal.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import { timeoutAbortReason } from "../core/timeout-reason.js";
import {
	generateSemanticSessionTitle,
	prepareSemanticTitleInput,
	type SemanticSessionTitle,
	type SemanticTitleInput,
} from "../domains/memory/index.js";
import {
	editMemberGoal,
	effectiveThreadId,
	type MemberRef,
	type SessionContract,
	type SessionMeta,
	threadForMember,
} from "../domains/session/index.js";
import type { OperatorMemoryStorePort } from "./operator-memory.js";

const DEFAULT_REFRESH_DEBOUNCE_MS = 15_000;
const TITLE_CALL_TIMEOUT_MS = 10_000;

export interface SemanticTitleSnapshot {
	readonly activeTasks: readonly string[];
	readonly recentTools: readonly string[];
}

export interface SemanticSessionTitleDeps {
	readonly store?: OperatorMemoryStorePort | undefined;
	readonly session?: SessionContract | undefined;
	readonly bus?: TelemetryHub | undefined;
	readonly headless?: boolean;
	/** Read bounded task titles + recent tool names once per title attempt (no reconciliation). */
	readonly getTitleSnapshot?: () => SemanticTitleSnapshot;
	readonly debounceMs?: number;
	readonly now?: () => number;
}

export interface SemanticSessionTitleController {
	onOperatorTurn(prompt: string): void;
	markOperatorRenamed(sessionId: string): void;
	dispose(): void;
}

interface PendingRefresh {
	readonly sessionId: string;
	readonly sessionGeneration: number;
	readonly turnGeneration: number;
	readonly input: SemanticTitleInput;
	readonly inputKey: string;
}

/** The founder's goal as observed now, or null when this session cannot name it: the operator did, or it is not its own. */
function founderGoal(session: SessionContract | undefined, sessionId: string): MemberRef | null {
	const meta = session?.current();
	if (meta?.id !== sessionId) return null;
	const threadId = effectiveThreadId(meta);
	if (threadId !== `t_${sessionId}`) return null;
	try {
		const thread = threadForMember(meta);
		return thread.titleSource === "user" ? null : { sessionId, threadId, revision: thread.revision };
	} catch {
		// An unreadable goal header is reported by goal navigation; the session title still publishes.
		return null;
	}
}

/** A session records its name but not who gave it; its goal records both. */
function isGeneratedName(meta: SessionMeta, name: string): boolean {
	try {
		const { title, titleSource } = threadForMember(meta);
		return titleSource === "semantic" && title === name;
	} catch {
		// An unreadable goal header proves nothing, so the name stays the operator's.
		return false;
	}
}

export function createSemanticSessionTitleController(deps: SemanticSessionTitleDeps): SemanticSessionTitleController {
	const now = deps.now ?? (() => Date.now());
	const debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_REFRESH_DEBOUNCE_MS);
	/** Sessions whose name belongs explicitly to the operator (pre-existing on attach or renamed via `/rename`). */
	const operatorOwnedSessions = new Set<string>();
	/** Sessions already observed by this controller so pre-existing names are distinguished from our own auto-titles. */
	const seenSessions = new Set<string>();
	/** Last outbound `inputKey` that COMPLETED and published for each session (used only for dedup, never supersession). */
	const lastCompletedKey = new Map<string, string>();
	const lastModelCallAt = new Map<string, number>();

	let activeSessionId: string | null = deps.session?.current()?.id ?? null;
	let sessionGeneration = 0;
	let turnGeneration = 0;
	let inFlight: AbortController | null = null;
	let submitTimer: ReturnType<typeof setImmediate> | null = null;
	let pendingSubmit: { prompt: string; turnGeneration: number } | null = null;
	let trailingTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingRefresh: PendingRefresh | null = null;
	let disposed = false;

	const clearSubmit = (): void => {
		if (submitTimer !== null) {
			clearImmediate(submitTimer);
			submitTimer = null;
		}
		pendingSubmit = null;
	};

	const clearTrailing = (): void => {
		if (trailingTimer !== null) {
			clearTimeout(trailingTimer);
			trailingTimer = null;
		}
		pendingRefresh = null;
	};

	const abortInFlight = (): void => {
		inFlight?.abort();
		inFlight = null;
	};

	const invalidateSession = (): void => {
		sessionGeneration += 1;
		turnGeneration += 1;
		abortInFlight();
		clearSubmit();
		clearTrailing();
		activeSessionId = deps.session?.current()?.id ?? null;
	};

	const markOperatorRenamed = (sessionId: string): void => {
		if (!sessionId) return;
		seenSessions.add(sessionId);
		operatorOwnedSessions.add(sessionId);
		if (
			deps.session?.current()?.id === sessionId ||
			pendingRefresh?.sessionId === sessionId ||
			activeSessionId === sessionId
		) {
			turnGeneration += 1;
			abortInFlight();
			clearSubmit();
			clearTrailing();
		}
	};

	const unsubscribes: Array<() => void> = [];
	if (deps.bus) {
		unsubscribes.push(
			deps.bus.subscribe("session.parked", invalidateSession),
			deps.bus.subscribe("session.reattached", invalidateSession),
			deps.bus.subscribe("session.renamed", (payload) => {
				markOperatorRenamed(payload.sessionId);
			}),
		);
	}

	const publish = (
		sessionId: string,
		sGen: number,
		tGen: number,
		inputKey: string,
		next: SemanticSessionTitle,
		goal: MemberRef | null,
	): void => {
		if (disposed || sGen !== sessionGeneration || tGen !== turnGeneration) return;
		const currentMeta = deps.session?.current();
		if (currentMeta && currentMeta.id !== sessionId) return;
		if (operatorOwnedSessions.has(sessionId)) return;
		lastCompletedKey.set(sessionId, inputKey);
		try {
			deps.session?.setName(next.title, sessionId);
		} catch {
			// Persistence failure never blocks UI publication.
		}
		if (goal !== null) {
			try {
				editMemberGoal(goal, { kind: "semantic", title: next.title });
			} catch {
				// A moved session or a changed goal keeps the goal as it is; the session title still stands.
			}
		}
		deps.bus?.emit("session.title_changed", {
			sessionId,
			title: next.title,
			...(next.state !== undefined ? { state: next.state } : {}),
			source: "memory",
		});
	};

	const dispatchModelRefresh = (
		sessionId: string,
		sGen: number,
		tGen: number,
		input: SemanticTitleInput,
		inputKey: string,
	): void => {
		if (disposed || sGen !== sessionGeneration || tGen !== turnGeneration) return;
		if (operatorOwnedSessions.has(sessionId)) return;
		if (deps.session?.current()?.id !== sessionId) return;
		// Titles route through role `title` (`routes.title`, falling back to `side` / defaults); never fall back to main.
		const client = deps.store?.titleModelClient?.() ?? null;
		if (client === null) return;

		lastModelCallAt.set(sessionId, now());
		const goal = founderGoal(deps.session, sessionId);
		abortInFlight();
		const controller = new AbortController();
		inFlight = controller;
		const timeoutMs = TITLE_CALL_TIMEOUT_MS + (client.loadAllowanceMs?.() ?? 0);
		const timer = setTimeout(() => controller.abort(timeoutAbortReason("semantic session title", timeoutMs)), timeoutMs);
		timer.unref?.();

		void generateSemanticSessionTitle(client, input, controller.signal)
			.then((generated) => {
				if (disposed || controller.signal.aborted || generated === null) return;
				if (sGen !== sessionGeneration || tGen !== turnGeneration) return;
				if (deps.session?.current()?.id !== sessionId) return;
				publish(sessionId, sGen, tGen, inputKey, generated, goal);
			})
			.catch(() => {
				// Best-effort background titler: never surfaces errors onto the chat loop.
			})
			.finally(() => {
				clearTimeout(timer);
				if (inFlight === controller) inFlight = null;
			});
	};

	const scheduleTrailingRefresh = (waitMs: number): void => {
		if (trailingTimer !== null) return;
		trailingTimer = setTimeout(
			() => {
				trailingTimer = null;
				const next = pendingRefresh;
				pendingRefresh = null;
				if (disposed || next === null) return;
				if (next.sessionGeneration !== sessionGeneration || next.turnGeneration !== turnGeneration) return;
				if (deps.session?.current()?.id !== next.sessionId) return;
				if (operatorOwnedSessions.has(next.sessionId)) return;
				if (lastCompletedKey.get(next.sessionId) === next.inputKey) return;
				dispatchModelRefresh(next.sessionId, next.sessionGeneration, next.turnGeneration, next.input, next.inputKey);
			},
			Math.max(1, waitMs),
		);
		trailingTimer.unref?.();
	};

	const processDeferredTurn = (prompt: string, tGen: number): void => {
		if (disposed || tGen !== turnGeneration) return;
		const meta = deps.session?.current();
		const sessionId = meta?.id;
		if (!sessionId) return;
		if (activeSessionId !== null && activeSessionId !== sessionId) {
			sessionGeneration += 1;
			clearTrailing();
		}
		activeSessionId = sessionId;

		const currentName = meta?.name?.trim() ?? "";
		if (!seenSessions.has(sessionId)) {
			seenSessions.add(sessionId);
			// A name already present when first observed (e.g. resumed after restart) is the operator's, unless PanCode gave it.
			if (meta && currentName.length > 0 && !isGeneratedName(meta, currentName)) operatorOwnedSessions.add(sessionId);
		}
		if (operatorOwnedSessions.has(sessionId)) return;

		const trimmed = prompt.trim();
		if (trimmed.length === 0) return;

		// Single bounded snapshot read per title attempt (no reconciliation).
		const snapshot = deps.getTitleSnapshot?.() ?? { activeTasks: [], recentTools: [] };
		const input: SemanticTitleInput = {
			prompt: trimmed,
			activeTasks: snapshot.activeTasks,
			recentTools: snapshot.recentTools,
		};
		const { inputKey } = prepareSemanticTitleInput(input);

		// Dedup runs strictly AFTER supersession and only decides whether to start a new call.
		if (lastCompletedKey.get(sessionId) === inputKey) return;

		const sGen = sessionGeneration;
		const prevAt = lastModelCallAt.get(sessionId) ?? 0;
		const elapsed = prevAt > 0 ? now() - prevAt : debounceMs;
		if (prevAt > 0 && elapsed < debounceMs) {
			pendingRefresh = { sessionId, sessionGeneration: sGen, turnGeneration: tGen, input, inputKey };
			scheduleTrailingRefresh(debounceMs - elapsed);
			return;
		}

		clearTrailing();
		dispatchModelRefresh(sessionId, sGen, tGen, input, inputKey);
	};

	/**
	 * Cheap submit-path marker only: bumps turn generation, aborts any superseded in-flight call,
	 * and schedules all snapshot reading, redaction, route prep, and inference off the submit stack.
	 */
	const onOperatorTurn = (prompt: string): void => {
		if (disposed || deps.headless === true) return;
		turnGeneration += 1;
		abortInFlight();
		clearTrailing();
		const tGen = turnGeneration;
		pendingSubmit = { prompt, turnGeneration: tGen };
		if (submitTimer !== null) return;
		submitTimer = setImmediate(() => {
			submitTimer = null;
			const next = pendingSubmit;
			pendingSubmit = null;
			if (next !== null) processDeferredTurn(next.prompt, next.turnGeneration);
		});
		submitTimer.unref?.();
	};

	const dispose = (): void => {
		disposed = true;
		sessionGeneration += 1;
		turnGeneration += 1;
		abortInFlight();
		clearSubmit();
		clearTrailing();
		for (const off of unsubscribes.splice(0)) off();
	};

	return { onOperatorTurn, markOperatorRenamed, dispose };
}
