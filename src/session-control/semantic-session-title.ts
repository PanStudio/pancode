// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Asynchronous session titler wired strictly to a dedicated `memory` role route
 * (`operatorMemory.dedicatedModelClient()`).
 *
 * - Runs strictly off the critical chat path; never calls the chat model or falls back to chat.
 * - Immediately emits a deterministic zero-LLM fallback title on Turn 1 (persisting metadata off the submit call stack).
 * - Dedupes on the full cleaned & redacted model input, drops any superseded in-flight result,
 *   and schedules exactly one trailing refresh when changes arrive during the 15 s cooldown.
 * - Tracks explicit operator `/rename` ownership (and treats any pre-existing name as operator-owned across restarts),
 *   and invalidates all pending work on session park/switch via a session generation counter.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import {
	fallbackSemanticTitle,
	generateSemanticSessionTitle,
	prepareSemanticTitleInput,
	type SemanticSessionTitle,
	type SemanticTitleInput,
} from "../domains/memory/index.js";
import type { SessionContract } from "../domains/session/index.js";
import type { OperatorMemoryStorePort } from "./operator-memory.js";

const DEFAULT_REFRESH_DEBOUNCE_MS = 15_000;
const TITLE_CALL_TIMEOUT_MS = 10_000;

export interface SemanticSessionTitleDeps {
	readonly store?: OperatorMemoryStorePort | undefined;
	readonly session?: SessionContract | undefined;
	readonly bus?: TelemetryHub | undefined;
	readonly headless?: boolean;
	readonly getActiveTasks?: () => readonly string[];
	readonly getRecentTools?: () => readonly string[];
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
	readonly generation: number;
	readonly input: SemanticTitleInput;
	readonly inputKey: string;
}

export function createSemanticSessionTitleController(deps: SemanticSessionTitleDeps): SemanticSessionTitleController {
	const now = deps.now ?? (() => Date.now());
	const debounceMs = Math.max(0, deps.debounceMs ?? DEFAULT_REFRESH_DEBOUNCE_MS);
	/** Sessions whose name belongs explicitly to the operator (pre-existing on attach or renamed via `/rename`). */
	const operatorOwnedSessions = new Set<string>();
	/** Sessions already observed by this controller so pre-existing names are distinguished from our own auto-titles. */
	const seenSessions = new Set<string>();
	const lastDispatchedKey = new Map<string, string>();
	const lastModelCallAt = new Map<string, number>();
	let activeSessionId: string | null = deps.session?.current()?.id ?? null;
	let sessionGeneration = 0;
	let requestSeq = 0;
	let inFlight: AbortController | null = null;
	let trailingTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingRefresh: PendingRefresh | null = null;
	let disposed = false;

	const clearTrailing = (): void => {
		if (trailingTimer !== null) {
			clearTimeout(trailingTimer);
			trailingTimer = null;
		}
		pendingRefresh = null;
	};

	const abortInFlight = (): void => {
		requestSeq += 1;
		inFlight?.abort();
		inFlight = null;
	};

	const invalidateSession = (): void => {
		sessionGeneration += 1;
		abortInFlight();
		clearTrailing();
		activeSessionId = deps.session?.current()?.id ?? null;
	};

	const markOperatorRenamed = (sessionId: string): void => {
		if (!sessionId) return;
		seenSessions.add(sessionId);
		operatorOwnedSessions.add(sessionId);
		if (deps.session?.current()?.id === sessionId || pendingRefresh?.sessionId === sessionId) {
			abortInFlight();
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

	const persistNameAsync = (sessionId: string, generation: number, title: string): void => {
		const timer = setImmediate(() => {
			if (disposed || generation !== sessionGeneration || operatorOwnedSessions.has(sessionId)) return;
			if (deps.session?.current()?.id !== sessionId) return;
			try {
				deps.session?.setName(title, sessionId);
			} catch {
				// Persistence failure never blocks UI publication.
			}
		});
		timer.unref?.();
	};

	const publish = (sessionId: string, generation: number, next: SemanticSessionTitle): void => {
		if (disposed || generation !== sessionGeneration) return;
		const currentMeta = deps.session?.current();
		if (currentMeta && currentMeta.id !== sessionId) return;
		if (operatorOwnedSessions.has(sessionId)) {
			const existing = currentMeta?.name?.trim() ?? "";
			if (existing.length > 0) {
				deps.bus?.emit("session.title_changed", {
					sessionId,
					title: existing,
					...(next.state !== undefined ? { state: next.state } : {}),
					source: next.source,
				});
			}
			return;
		}
		deps.bus?.emit("session.title_changed", {
			sessionId,
			title: next.title,
			...(next.state !== undefined ? { state: next.state } : {}),
			source: next.source,
		});
		persistNameAsync(sessionId, generation, next.title);
	};

	const dispatchModelRefresh = (
		sessionId: string,
		generation: number,
		input: SemanticTitleInput,
		inputKey: string,
	): void => {
		if (disposed || generation !== sessionGeneration || operatorOwnedSessions.has(sessionId)) return;
		if (deps.session?.current()?.id !== sessionId) return;
		// Titles run ONLY on a dedicated non-chat memory route; never fall back to chat.
		const client = deps.store?.dedicatedModelClient?.() ?? null;
		if (client === null) return;

		lastDispatchedKey.set(sessionId, inputKey);
		lastModelCallAt.set(sessionId, now());
		abortInFlight();
		const seq = requestSeq;
		const controller = new AbortController();
		inFlight = controller;
		const timer = setTimeout(() => controller.abort(), TITLE_CALL_TIMEOUT_MS);
		timer.unref?.();

		void generateSemanticSessionTitle(client, input, controller.signal)
			.then((generated) => {
				if (disposed || controller.signal.aborted || generated === null) return;
				if (seq !== requestSeq || generation !== sessionGeneration) return;
				if (deps.session?.current()?.id !== sessionId) return;
				publish(sessionId, generation, generated);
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
				if (next.generation !== sessionGeneration) return;
				if (deps.session?.current()?.id !== next.sessionId) return;
				if (operatorOwnedSessions.has(next.sessionId)) return;
				if (lastDispatchedKey.get(next.sessionId) === next.inputKey) return;
				dispatchModelRefresh(next.sessionId, next.generation, next.input, next.inputKey);
			},
			Math.max(1, waitMs),
		);
		trailingTimer.unref?.();
	};

	const onOperatorTurn = (prompt: string): void => {
		if (disposed || deps.headless === true) return;
		const meta = deps.session?.current();
		const sessionId = meta?.id;
		if (!sessionId) return;
		if (activeSessionId !== null && activeSessionId !== sessionId) {
			invalidateSession();
		}
		activeSessionId = sessionId;

		const currentName = meta?.name?.trim() ?? "";
		if (!seenSessions.has(sessionId)) {
			seenSessions.add(sessionId);
			// Any name already present when first observed (e.g. resumed after restart) is treated as operator-owned.
			if (currentName.length > 0) operatorOwnedSessions.add(sessionId);
		}
		if (operatorOwnedSessions.has(sessionId)) return;

		const trimmed = prompt.trim();
		if (trimmed.length === 0) return;

		const activeTasks = deps.getActiveTasks?.() ?? [];
		const recentTools = deps.getRecentTools?.() ?? [];
		const generation = sessionGeneration;

		// 1. Instant deterministic zero-LLM fallback on Turn 1 when the session has no name yet.
		if (currentName.length === 0) {
			const fallback = fallbackSemanticTitle(trimmed, activeTasks);
			if (fallback !== null) publish(sessionId, generation, fallback);
		}

		// 2. Dedupe on the complete cleaned & redacted model input.
		const input: SemanticTitleInput = {
			prompt: trimmed,
			activeTasks,
			recentTools,
			currentTitle: currentName.length > 0 ? currentName : null,
		};
		const { inputKey } = prepareSemanticTitleInput(input);
		if (lastDispatchedKey.get(sessionId) === inputKey && pendingRefresh === null) return;

		// Supersede any in-flight request from an earlier turn immediately so stale results never land.
		abortInFlight();

		const prevAt = lastModelCallAt.get(sessionId) ?? 0;
		const elapsed = prevAt > 0 ? now() - prevAt : debounceMs;
		if (prevAt > 0 && elapsed < debounceMs) {
			// Record latest snapshot and schedule exactly one trailing refresh when the cooldown elapses.
			pendingRefresh = { sessionId, generation, input, inputKey };
			scheduleTrailingRefresh(debounceMs - elapsed);
			return;
		}

		clearTrailing();
		dispatchModelRefresh(sessionId, generation, input, inputKey);
	};

	const dispose = (): void => {
		disposed = true;
		sessionGeneration += 1;
		abortInFlight();
		clearTrailing();
		for (const off of unsubscribes.splice(0)) off();
	};

	return { onOperatorTurn, markOperatorRenamed, dispose };
}
