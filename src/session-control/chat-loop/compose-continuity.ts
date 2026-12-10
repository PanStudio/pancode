// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { mainRoute } from "../../core/route-layers.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { requestFits } from "../../domains/context/budget/request-fit.js";
import { estimateAgentMessageTokens } from "../../domains/session/context-accounting.js";
import { reachesTurnWithinRun } from "../../domains/session/continuity/evidence.js";
import { createContinuityPersistencePorts } from "../../domains/session/continuity/ports.js";
import { continuityReplayText } from "../../domains/session/continuity/projection.js";
import { activePath } from "../../domains/session/tree/active-path.js";
import { isGatewayChain } from "../../tools/gateway-display.js";
import { ContinuityController } from "../continuity-controller.js";
import type { TurnContext } from "../turn-context.js";
import type { ChatLoopCompositionState } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";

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
			const main = mainRoute(deps.getSettings());
			const route = `${main?.connection ?? null}/${main?.model ?? null}`;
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
							(state.activeUserTurnId === operator ||
								(state.activeUserTurnId !== null &&
									reachesTurnWithinRun(
										new Map((deps.readSessionEntries?.() ?? []).map((entry) => [entry.turnId, entry])),
										state.activeUserTurnId,
										operator,
									))) &&
							(() => {
								const liveMain = mainRoute(deps.getSettings());
								return `${liveMain?.connection ?? null}/${liveMain?.model ?? null}` === route;
							})(),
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
