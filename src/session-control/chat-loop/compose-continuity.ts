// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { effectiveToolCall } from "../../core/tool-surface.js";
import { requestFits } from "../../domains/context/budget/request-fit.js";
import { estimateAgentMessageTokens } from "../../domains/session/context-accounting.js";
import { createContinuityPersistencePorts } from "../../domains/session/continuity/ports.js";
import { continuityReplayText } from "../../domains/session/continuity/projection.js";
import type { SessionEntry } from "../../domains/session/entries.js";
import { activePath } from "../../domains/session/tree/active-path.js";
import { isGatewayChain } from "../../tools/gateway-display.js";
import { ContinuityController } from "../continuity-controller.js";
import type { TurnContext } from "../turn-context.js";
import type { ChatLoopCompositionState } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";

function isSameRunTurn(
	entries: ReadonlyArray<SessionEntry>,
	activeTurnId: string | null,
	originTurnId: string,
): boolean {
	if (activeTurnId === originTurnId) return true;
	if (activeTurnId === null) return false;
	const byId = new Map(entries.map((entry) => [entry.turnId, entry]));
	const visited = new Set<string>();
	let cursor: string | null = activeTurnId;
	while (cursor !== null && cursor !== originTurnId && !visited.has(cursor)) {
		visited.add(cursor);
		const entry = byId.get(cursor);
		if (!entry) return false;
		if (entry.kind === "message" && entry.role === "user") {
			const queued =
				entry.payload && typeof entry.payload === "object" ? (entry.payload as { queued?: unknown }).queued : undefined;
			if (queued !== "steer" && queued !== "follow-up") return false;
		}
		cursor = entry.parentTurnId;
	}
	return cursor === originTurnId;
}

/** The chat loop's continuity controller over the turn context. */
export function createChatLoopContinuity(
	loop: ChatLoopScope,
	state: ChatLoopCompositionState,
	context: TurnContext,
): ContinuityController {
	const { deps, emitNotice } = loop;
	let continuityReplayInstalled = false;
	return new ContinuityController({
		captureOrigin: () => {
			continuityReplayInstalled = false;
			const session = deps.session;
			const meta = session?.current();
			const runtime = state.runtime;
			const leaf = state.lastTurnId;
			const operator = state.activeUserTurnId;
			if (!session || !meta || !runtime || !leaf || !operator || context.inspectLiveBudget().status !== "available") {
				throw new Error("Self-compaction requires a native runtime and a persisted operator turn.");
			}
			const revision = context.navigationRevision();
			const route = `${deps.getSettings().chat.connection}/${deps.getSettings().chat.model}`;
			return {
				sessionId: meta.id,
				leafTurnId: leaf,
				initiatingTurnId: operator,
				sourceRevision: context.refreshLiveBudget().revision,
				ports: createContinuityPersistencePorts({
					session,
					origin: {
						sessionId: meta.id,
						cwdHash: meta.cwdHash,
						stillCurrent: () =>
							context.navigationRevision() === revision &&
							state.runtime === runtime &&
							isSameRunTurn(deps.readSessionEntries?.() ?? [], state.activeUserTurnId, operator) &&
							`${deps.getSettings().chat.connection}/${deps.getSettings().chat.model}` === route,
					},
				}),
			};
		},
		entries: () => activePath(deps.readSessionEntries?.() ?? [], state.lastTurnId ?? undefined),
		leaf: () => state.lastTurnId,
		admitNote: (accepted) => {
			const view = context.refreshLiveBudget();
			if (!view.breakdown || view.historical) return false;
			const messages = state.runtime?.agent.state.messages ?? [];
			const operator = [...messages].reverse().find((message) => message.role === "user");
			const note = continuityReplayText({
				note: accepted.note,
				handoffId: "pending",
				commitId: "pending",
				originSessionId: view.sessionId ?? "",
				phase: "prepared",
				authority: "execution",
			});
			// Include the complete skill messages and tool receipts already in the
			// protected suffix. The final guard still prices the actual replay.
			// A chain that loaded a skill carries that load's instructions too; it
			// is identified by its activation stamp, never named a context call.
			const protectedSkills = messages
				.filter(
					(message) =>
						message.role === "toolResult" &&
						(effectiveToolCall(message.toolName, undefined, message.details).toolName === "context" ||
							(isGatewayChain(message.toolName, undefined, message.details) &&
								(message.details as { capability?: unknown } | undefined)?.capability === "context")),
				)
				.reduce((sum, message) => sum + estimateAgentMessageTokens(message), 0);
			const floor =
				view.breakdown.systemPromptTokens +
				view.breakdown.toolSchemaTokens +
				protectedSkills +
				(operator ? estimateAgentMessageTokens(operator) : 0) +
				estimateAgentMessageTokens({ role: "assistant", content: [{ type: "text", text: note }] }) +
				512;
			return view.effectiveWindow === null || requestFits(floor, view.outputReserveTokens, view.effectiveWindow);
		},
		fits: () => {
			const view = context.refreshLiveBudget();
			return (
				view.effectiveWindow === null || requestFits(view.inputTokens, view.outputReserveTokens, view.effectiveWindow)
			);
		},
		inputTokens: () => context.refreshLiveBudget().inputTokens ?? 0,
		reduce: async (hooks, signal) => {
			if (!state.runtime) throw new Error("Native runtime was detached.");
			continuityReplayInstalled = await context.runAutoCompact(
				state.runtime,
				true,
				undefined,
				"overflow",
				undefined,
				undefined,
				signal,
				hooks,
			);
		},
		installReplay: () => {
			if (state.runtime && !continuityReplayInstalled) {
				context.refreshAgentMessagesFromSession(state.runtime);
				continuityReplayInstalled = true;
			}
		},
		onCommit: (commitId, outcome) => context.notifyMemoryCommit(commitId, "continuity", outcome),
		notice: emitNotice,
	});
}
