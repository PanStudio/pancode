// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Asynchronous session titler wired to the `memory` role model (`operatorMemory.modelClient()`).
 *
 * - Runs strictly off the critical chat path; never calls the chat model.
 * - Immediately emits a deterministic fallback title on Turn 1 so the footer, OSC tab title,
 *   and GUI header never wait on a network round-trip.
 * - Debounces LLM refreshes (15 s per session) and skips unchanged input hashes.
 * - Never overwrites a session name explicitly set by the operator (`/rename`).
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import {
	fallbackSemanticTitle,
	generateSemanticSessionTitle,
	type SemanticSessionTitle,
} from "../domains/memory/index.js";
import type { SessionContract } from "../domains/session/index.js";
import type { OperatorMemoryStorePort } from "./operator-memory.js";

const TITLE_REFRESH_DEBOUNCE_MS = 15_000;
const TITLE_CALL_TIMEOUT_MS = 10_000;

export interface SemanticSessionTitleDeps {
	readonly store?: OperatorMemoryStorePort | undefined;
	readonly session?: SessionContract | undefined;
	readonly bus?: TelemetryHub | undefined;
	readonly headless?: boolean;
	readonly getActiveTasks?: () => readonly string[];
	readonly now?: () => number;
}

export interface SemanticSessionTitleController {
	onOperatorTurn(prompt: string): void;
	dispose(): void;
}

export function createSemanticSessionTitleController(deps: SemanticSessionTitleDeps): SemanticSessionTitleController {
	const now = deps.now ?? (() => Date.now());
	/** Last auto-generated title written to `session.setName` per session, so manual `/rename` is never clobbered. */
	const autoNamed = new Map<string, string>();
	const lastHash = new Map<string, string>();
	const lastModelCallAt = new Map<string, number>();
	let inFlight: AbortController | null = null;
	let disposed = false;

	const publish = (sessionId: string, next: SemanticSessionTitle): void => {
		if (disposed) return;
		const currentMeta = deps.session?.current();
		if (currentMeta && currentMeta.id === sessionId) {
			const existing = currentMeta.name?.trim() ?? "";
			const prevAuto = autoNamed.get(sessionId);
			// Respect operator-set names: persist only when unnamed or still holding our own auto-title.
			if (existing.length === 0 || (prevAuto !== undefined && existing === prevAuto)) {
				try {
					deps.session?.setName(next.title, sessionId);
					autoNamed.set(sessionId, next.title);
				} catch {
					// Persistence failure never blocks UI publication.
				}
			} else {
				// Operator renamed this session explicitly: keep their title, surface only optional state.
				deps.bus?.emit("session.title_changed", {
					sessionId,
					title: existing,
					...(next.state !== undefined ? { state: next.state } : {}),
					source: next.source,
				});
				return;
			}
		}
		deps.bus?.emit("session.title_changed", {
			sessionId,
			title: next.title,
			...(next.state !== undefined ? { state: next.state } : {}),
			source: next.source,
		});
	};

	const onOperatorTurn = (prompt: string): void => {
		if (disposed || deps.headless === true) return;
		const meta = deps.session?.current();
		const sessionId = meta?.id;
		if (!sessionId) return;
		const trimmed = prompt.trim();
		if (trimmed.length === 0) return;

		const activeTasks = deps.getActiveTasks?.() ?? [];
		const currentName = meta?.name?.trim() ?? "";
		const operatorOwnsName = currentName.length > 0 && autoNamed.get(sessionId) !== currentName;

		// 1. Instant deterministic fallback on Turn 1 when the session has no name yet.
		if (currentName.length === 0) {
			const fallback = fallbackSemanticTitle(trimmed, activeTasks);
			if (fallback !== null) publish(sessionId, fallback);
		}

		// 2. Debounced, deduplicated async refresh on the `memory` role route.
		const hash = `${trimmed.slice(0, 240)}|${activeTasks.slice(0, 3).join("|")}`;
		if (lastHash.get(sessionId) === hash) return;
		const prevAt = lastModelCallAt.get(sessionId) ?? 0;
		const currentTime = now();
		if (prevAt > 0 && currentTime - prevAt < TITLE_REFRESH_DEBOUNCE_MS) return;

		const client = deps.store?.modelClient?.() ?? null;
		if (client === null) return;

		lastHash.set(sessionId, hash);
		lastModelCallAt.set(sessionId, currentTime);
		inFlight?.abort();
		const controller = new AbortController();
		inFlight = controller;
		const timer = setTimeout(() => controller.abort(), TITLE_CALL_TIMEOUT_MS);
		timer.unref?.();

		void generateSemanticSessionTitle(
			client,
			{
				prompt: trimmed,
				activeTasks,
				currentTitle: operatorOwnsName ? currentName : (autoNamed.get(sessionId) ?? null),
			},
			controller.signal,
		)
			.then((generated) => {
				if (disposed || controller.signal.aborted || generated === null) return;
				if (deps.session?.current()?.id !== sessionId) return;
				publish(sessionId, generated);
			})
			.catch(() => {
				// Best-effort background titler: never surfaces errors onto the chat loop.
			})
			.finally(() => {
				clearTimeout(timer);
				if (inFlight === controller) inFlight = null;
			});
	};

	const dispose = (): void => {
		disposed = true;
		inFlight?.abort();
		inFlight = null;
	};

	return { onOperatorTurn, dispose };
}
