// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { withOperatorSessionNotes } from "../../domains/memory/index.js";
import { resolveContinuityProjection } from "../../domains/session/continuity/projection.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { activePath } from "../../domains/session/tree/active-path.js";
import { coldCacheNoticeText } from "../cold-reasons.js";
import { isCancelledBeforeReduction } from "../continuity-controller.js";
import type { HostInserts } from "../host-inserts.js";
import type { createOperatorMemory } from "../operator-memory.js";
import type { TurnContext } from "../turn-context.js";
import { createTurnContext } from "../turn-context.js";
import type { TurnMiddleware } from "../turn-middleware.js";
import type { ChatLoopCompositionState } from "../turn-state.js";
import type { ChatLoopBase } from "./scope.js";

/** The chat loop's turn context, with the continuity fold its live-budget fields read. */
export function createChatLoopTurnContext(
	loop: ChatLoopBase,
	state: ChatLoopCompositionState,
	modules: {
		hostInserts: HostInserts;
		operatorMemory: ReturnType<typeof createOperatorMemory>;
		middleware: TurnMiddleware;
	},
): TurnContext {
	const { deps, emit, emitNotice } = loop;
	const { hostInserts, operatorMemory, middleware } = modules;
	/**
	 * The continuity fold both live-budget fields read. A publication asks for both at once, so they share one
	 * resolution at one clock reading; a branch that holds no handoff holds none at any clock reading, so that answer
	 * stands until the branch changes. `activePath` returns the same frozen branch until the ledger snapshot or the
	 * explicit leaf changes: a tree switch moves the leaf without appending (Astra r8-5).
	 */
	let budgetFold: {
		path: ReadonlyArray<SessionEntry>;
		sessionId: string;
		nowMs: number;
		current: ReturnType<typeof resolveContinuityProjection>["current"];
	} | null = null;
	const budgetContinuity = (): ReturnType<typeof resolveContinuityProjection>["current"] => {
		const sessionId = deps.session?.current()?.id;
		if (!sessionId) return null;
		const path = activePath(deps.readSessionEntries?.() ?? [], state.lastTurnId ?? undefined);
		const nowMs = Date.now();
		if (
			budgetFold?.path !== path ||
			budgetFold.sessionId !== sessionId ||
			(budgetFold.current !== null && budgetFold.nowMs !== nowMs)
		)
			budgetFold = {
				path,
				sessionId,
				nowMs,
				current: resolveContinuityProjection({ entries: path, sessionId, nowMs }).current,
			};
		return budgetFold.current;
	};
	return createTurnContext({
		hostInserts,
		isTurnActive: () => state.phase.submits > 0,
		turnSignal: () => state.submitOwner?.signal,
		standingTurnConstraints: () => state.sessionToolLimits,
		interactiveGuidance: deps.interactiveGuidance === true,
		operatorInterviews: deps.operatorInterviews === true,
		headless: deps.headless === true,
		...(deps.liveSteering === false ? { liveSteering: false } : {}),
		...(deps.sandboxAvailability ? { sandboxAvailability: deps.sandboxAvailability } : {}),
		state,
		getSettings: deps.getSettings,
		...(deps.getAutonomy ? { getAutonomy: deps.getAutonomy } : {}),
		providers: deps.providers,
		session: deps.session,
		prompts: deps.prompts,
		toolRegistry: deps.toolRegistry,
		telemetry: deps.telemetry,
		bus: deps.bus,
		readSessionEntries: deps.readSessionEntries,
		autoCompact: deps.autoCompact,
		// Notes the operator pinned to this session ride in the same `# Memory` section as stored records.
		getMemorySection: (request) =>
			withOperatorSessionNotes(deps.getMemorySection?.(request) ?? "", operatorMemory.sessionNotes()),
		...(deps.memoryEnabled ? { memoryEnabled: deps.memoryEnabled } : {}),
		getMemoryRecordStatuses: (ids) =>
			new Map([...(deps.getMemoryRecordStatuses?.(ids) ?? []), ...operatorMemory.noteStandings(ids)]),
		memoryCommitBridge: deps.memoryCommitBridge,
		getReadySkillCount: deps.getReadySkillCount,
		...(deps.pinnedContext ? { pinnedContext: deps.pinnedContext } : {}),
		runLimits: (runtime) => deps.runLimits?.(runtime.runtimeResolution, state.currentTurnConstraints) ?? "",
		...(deps.getRouteSources ? { getRouteSources: deps.getRouteSources } : {}),
		getPendingHandoff: () => {
			const fold = budgetContinuity();
			return fold?.identity && fold.phase !== "acknowledged" && !isCancelledBeforeReduction(fold)
				? {
						id: fold.identity.handoffId,
						preparedAt: fold.policy ? new Date(fold.policy.preparedAtMs).toISOString() : null,
						sourceRevision: fold.identity.sourceRevision,
					}
				: null;
		},
		getLastOutcome: () => {
			const fold = budgetContinuity();
			return fold?.identity ? { outcome: fold.phase, at: null, detail: fold.commit?.outcome ?? null } : null;
		},
		middleware,
		emitNotice,
		// #423: an estimate, not a fault, so it reads as one and ends when the call that answers it settles.
		emitCacheReuseNotice: (text) =>
			emit({ type: "notice", level: "info", surface: "footer", text, key: "context.cache.reuse-uncertain" }),
		emitCacheNotice: (reasons) =>
			emit({
				type: "notice",
				level: "info",
				surface: "footer",
				text: coldCacheNoticeText(reasons),
				key: "context.cache.cold",
				coldReasons: [...reasons],
			}),
	});
}
