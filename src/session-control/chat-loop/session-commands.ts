// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { skillSurfaceNames, skillToolLimits } from "../../core/skill-activation.js";
import { narrowTurnConstraints, snapshotTurnConstraints } from "../../core/turn-constraints.js";
import type { WorkerContextParentPrefix, WorkerContextSnapshot } from "../../domains/context/worker/contract.js";
import { captureWorkerContext } from "../../domains/context/worker/snapshot.js";
import { engineInitialSystemPrompt, enginePinnedPrefix } from "../../engine/agent.js";
import type { ChatLoop } from "../chat-loop.js";
import type { ChatLoopSessionCommandsState } from "../turn-state.js";
import type { ChatLoopScope } from "./scope.js";

/**
 * The operator's session commands on the loop: resuming a paused yolo, clearing the skill surface, capturing
 * the worker context, and the tool ceiling with the job constraints it yields.
 */
export function createChatLoopSessionCommands(
	loop: Pick<ChatLoopScope, "late" | "armSkillSurface" | "deps" | "emitNotice" | "operatorToolLimits">,
	state: ChatLoopSessionCommandsState,
): Pick<
	ChatLoop,
	"resumeAutonomy" | "clearSkillSurface" | "captureWorkerContext" | "setToolCeiling" | "toolLimits" | "jobConstraints"
> {
	const { armSkillSurface, deps, emitNotice, operatorToolLimits } = loop;
	return {
		resumeAutonomy: () => {
			const autonomy = deps.autonomy;
			if (autonomy === undefined || autonomy.halted() === null) return false;
			if (state.disposed || state.phase.kind === "streaming" || state.activeUserTurnId !== null) return false;
			autonomy.operatorSpoke();
			void loop.late.api
				.submit(
					"[PanCode] The operator resumed yolo after it paused. Continue from where the previous turn stopped, and if the work is already finished, say so and stop.",
					{ origin: "yolo resume", yoloContinuation: true },
				)
				.catch((error: unknown) => {
					emitNotice(error instanceof Error ? error.message : String(error), "error");
				});
			return true;
		},
		clearSkillSurface: () => {
			const cleared = skillSurfaceNames(state.activeSkillSurface);
			armSkillSurface(undefined, undefined, true);
			return cleared;
		},
		captureWorkerContext(): WorkerContextSnapshot | null {
			const meta = deps.session?.current();
			if (!meta) return null;
			let parentPrefix: WorkerContextParentPrefix | undefined;
			if (state.runtime) {
				const systemPrompt = engineInitialSystemPrompt(state.runtime.agent);
				const tools = state.runtime.agent.state.tools.map((tool) => ({
					name: tool.name,
					description: tool.description,
					parameters: tool.parameters,
				}));
				if (systemPrompt.length > 0 && tools.length > 0) {
					const pinned = enginePinnedPrefix(state.runtime.agent);
					const modelApi = state.runtime.agent.state.model?.api;
					parentPrefix = {
						systemPrompt,
						...(pinned ? { pinnedPrefix: { chars: pinned.chars, sha256: pinned.hash } } : {}),
						tools,
						...(modelApi ? { modelApi } : {}),
						...(state.runtime.wireModelId ? { wireModelId: state.runtime.wireModelId } : {}),
						...(state.runtime.connectionId ? { connectionId: state.runtime.connectionId } : {}),
					};
				}
			}
			return captureWorkerContext(
				{
					sessionId: meta.id,
					leafTurnId: state.lastTurnId,
					cwd: meta.cwd,
					...(parentPrefix !== undefined ? { parentPrefix } : {}),
				},
				state.runtime?.agent.state.messages ?? state.replayedContextMessages,
				deps.readSessionEntries?.(),
			);
		},
		setToolCeiling(ceilings, lifetime = "session") {
			const limits = snapshotTurnConstraints(
				ceilings.reduce(narrowTurnConstraints, lifetime === "session" ? operatorToolLimits : state.sessionToolLimits),
			);
			if (lifetime === "session") state.sessionToolLimits = limits;
			state.promptToolLimits = limits;
			// A run in flight keeps the scope it was admitted under (#423).
			if (state.phase.kind !== "streaming") state.currentTurnConstraints = state.promptToolLimits;
			return limits;
		},
		toolLimits: () => state.promptToolLimits,
		jobConstraints: () => {
			const constraints = state.currentTurnConstraints;
			const policy = state.currentPendingSkillPolicy ?? state.activeSkillSurface;
			const limits = skillToolLimits(policy);
			if (!limits) return snapshotTurnConstraints(constraints);
			const source = {
				tools: limits.allowedTools ?? [],
				source: `active skill tool surface (${skillSurfaceNames(policy).join(", ")})`,
				remedy: "Recreate the job under the intended skill scope.",
			};
			return snapshotTurnConstraints({
				...constraints,
				...narrowTurnConstraints(constraints, {
					...limits,
					...(limits.deniedTools === undefined ? {} : { delegatedDeniedTools: limits.deniedTools }),
					...(limits.allowedTools === undefined ? {} : { toolSurfaceSources: [source] }),
				}),
			});
		},
	};
}
