// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * An agent build's tool gates: the run cap on a tool batch and the refusals a single call can meet before it runs (a
 * sibling of self-compaction or finish, or a finish with a named output missing).
 */

import { ToolNames } from "../../core/tool-names.js";
import { effectiveToolCall } from "../../core/tool-surface.js";
import { runCapStopCode } from "../../core/turn-constraints.js";
import { missingOutputRefusal } from "../../domains/session/output-obligations.js";
import { finishSiblingRefusal } from "../../tools/finish.js";
import { selfCompactSiblingRefusal } from "../continuity-controller.js";
import type { AgentBuildScope } from "./scope.js";
import type { TurnRuntimeDeps } from "./types.js";

type AgentHooks = Required<NonNullable<Parameters<TurnRuntimeDeps["createAgent"]>[0]>>;

export function createToolGates(scope: AgentBuildScope) {
	const { deps, state } = scope.rt;

	// M-4: the first finish(done) of an operator prompt while an output its session named is absent does not run.
	const missingOutputGate = (toolCall: { name: string; arguments: unknown }) => {
		if (state.finishOutputRefused) return undefined;
		const effective = effectiveToolCall(toolCall.name, toolCall.arguments);
		if (effective.toolName !== ToolNames.Finish || effective.args?.state !== "done") return undefined;
		const missing = deps.missingOutputs?.() ?? [];
		if (missing.length === 0) return undefined;
		state.finishOutputRefused = true;
		return { block: true as const, reason: missingOutputRefusal(missing) };
	};
	// Refused calls count toward the run's tool-call cap as executed ones do.
	const beforeToolBatch: AgentHooks["beforeToolBatch"] = ({ assistantMessage }) => {
		const calls = assistantMessage.content.filter((block) => block.type === "toolCall");
		const capRefusal = deps.runCaps?.admitToolCalls(calls.length);
		if (capRefusal === undefined) return undefined;
		// The engine refuses these calls before the registry, so no finish event says they were refused.
		const reasonCode = runCapStopCode(capRefusal);
		for (const call of calls)
			scope.rt.toolOutcomes.set(call.id, {
				outcome: "blocked",
				reason: capRefusal,
				durationMs: 0,
				...(reasonCode === undefined ? {} : { reasonCode }),
			});
		return { reason: capRefusal };
	};
	const beforeToolCall: AgentHooks["beforeToolCall"] = async ({ assistantMessage, toolCall }) => {
		scope.rt.protocolRetryCalls.delete(toolCall.id);
		const compactSibling = selfCompactSiblingRefusal(toolCall, assistantMessage);
		if (compactSibling !== undefined) return compactSibling;
		const finishSibling = finishSiblingRefusal(toolCall, assistantMessage);
		if (finishSibling !== undefined) {
			scope.rt.protocolRetryCalls.add(toolCall.id);
			return finishSibling;
		}
		return missingOutputGate(toolCall);
	};

	return { beforeToolBatch, beforeToolCall };
}
