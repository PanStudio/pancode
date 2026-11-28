// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { shellJoin } from "../../../core/shell-quote.js";
import { ToolNames } from "../../../core/tool-names.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../../tools/verify/resolve.js";
import { prepareVerifyArguments } from "../../../tools/verify/surface.js";
import type { ClassifierCall } from "../action-classifier.js";
import { HIDDEN_CONTENT_RULE_ID } from "../policy-bash-net.js";
import type { OperatorScope, SafetyPolicyDecision } from "../policy-engine.js";
import { gateDecision } from "./decisions.js";
import { WORKER_SANDBOX_CONTAINED_RULE_ID } from "./resort.js";
import type { PolicyEngineScope } from "./scope.js";
import type { createEngineScoped } from "./scoped.js";

export interface TaskGateUnderJudgment {
	command: string;
	/** The worker's OS sandbox writes nothing. */
	confined: boolean;
	/** The worker could run the gate in the main-session sandbox. */
	containable: boolean;
}

/** Rule id of a verifier's task gate the scan passed, run in a sandbox that writes nothing. */
export const TASK_GATE_RULE_ID = "verify-task-gate";

/** Rule id of a task gate refused because bash would have asked for the same argv. */
export const TASK_GATE_REFUSED_RULE_ID = "verify-task-gate-asks";

export interface EngineTaskGateDeps {
	evaluateScoped: ReturnType<typeof createEngineScoped>["evaluateScoped"];
	evaluateOperatorDefault: ReturnType<typeof createEngineScoped>["evaluateOperatorDefault"];
}

export function createEngineTaskGate(engineScope: PolicyEngineScope, deps: EngineTaskGateDeps) {
	const { cwd } = engineScope;
	const { evaluateScoped, evaluateOperatorDefault } = deps;

	const taskGateUnderJudgment = (call: ClassifierCall): TaskGateUnderJudgment | null => {
		const args = prepareVerifyArguments(call.args ?? {});
		const resolution = resolveVerifyCall(cwd, args);
		if (resolution.kind !== "task") return null;
		const argv = verifyResolutionArgv(resolution, args, cwd);
		return argv === null
			? null
			: { command: shellJoin(argv), confined: resolution.confined, containable: resolution.containable };
	};

	/**
	 * A verifier's task gate is judged as the bash call of its argv, through
	 * every rail bash meets, so task text never buys an argv more authority than
	 * bash has. A gate never asks: whoever would answer sees only a check id.
	 */
	const evaluateTaskGate = (
		rawCall: ClassifierCall,
		gate: TaskGateUnderJudgment,
		posture: string | undefined,
		scope: OperatorScope | undefined,
	): SafetyPolicyDecision => {
		const callCwd = typeof rawCall.args?.cwd === "string" ? { cwd: rawCall.args.cwd } : {};
		const bashCall: ClassifierCall = { tool: ToolNames.Bash, args: { command: gate.command, ...callCwd } };
		const bash = evaluateScoped(bashCall, posture, scope);
		const named = { ...bash, tool: ToolNames.Verify, command: gate.command };
		if (bash.kind === "allow") {
			if (gate.confined) return taskGatePolicy(named, true);
			// Main bash at default runs an unrecognized command unasked when the
			// main-session sandbox contains it; the gate gets that verdict and,
			// through the decision's shellSandbox, runs in that same sandbox.
			if (bash.execRecognition === "unrecognized" && gate.containable && posture === undefined && scope === undefined) {
				const contained = evaluateOperatorDefault(bashCall, posture, {
					level: "default",
					scratchRoots: [],
					sandbox: true,
					snapshots: false,
				});
				if (contained.kind === "allow" && contained.shellSandbox !== undefined) {
					return { ...contained, tool: ToolNames.Verify, command: gate.command };
				}
			}
			return named;
		}
		if (bash.kind === "block") return named;
		// Interpreter source (`python3 -c ...`) hides its paths from the scan, the one ask main bash at default leaves
		// to its sandbox. A gate in a worker sandbox that confines writes to the worker's own roots takes that contained
		// verdict, so a checker can run the command its task names (M-42); every other ask still refuses the gate.
		if (gate.confined && bash.ruleId === HIDDEN_CONTENT_RULE_ID) {
			const contained = evaluateOperatorDefault(bashCall, posture, {
				level: "default",
				scratchRoots: [],
				sandbox: true,
				snapshots: false,
			});
			if (contained.kind === "allow") {
				const { shellSandbox: _ownSandbox, ...inWorkerSandbox } = contained;
				return taskGatePolicy({ ...inWorkerSandbox, tool: ToolNames.Verify, command: gate.command }, true);
			}
		}
		const { rejection: _rejection, ...rest } = named;
		return gateDecision("block", rest, {
			...rest,
			ruleId: TASK_GATE_REFUSED_RULE_ID,
			reasonCode: TASK_GATE_REFUSED_RULE_ID,
			reasons: [
				`task gate \`${gate.command}\` would ask as bash (${bash.ruleId ?? bash.reasonCode}); a task gate never asks, so it does not run: report it unverified with this reason`,
				...bash.reasons,
			],
		});
	};

	return { taskGateUnderJudgment, evaluateTaskGate };
}

/**
 * A gate the verifier's dispatched task names. The scan's rails still block or
 * ask; what it passed as unrecognized becomes recognized only when the worker
 * runs it under bubblewrap confined to its own write roots, as main bash at
 * default runs it contained. Anywhere else a gate gets exactly the admission bash would give the
 * same argv, so task text cannot carry an unrecognized command past an ask. A gate whose bash verdict a write-confined
 * worker sandbox already contained (row 371) is the same gate: it keeps the task-gate attribution, with the same
 * admission (M-48).
 */
function taskGatePolicy<T extends Pick<SafetyPolicyDecision, "kind" | "execRecognition" | "reasons" | "ruleId">>(
	bash: T,
	confined: boolean,
): T {
	const contained = bash.execRecognition === "unrecognized" || bash.ruleId === WORKER_SANDBOX_CONTAINED_RULE_ID;
	if (bash.kind !== "allow" || !contained || !confined) return bash;
	return {
		...bash,
		ruleId: TASK_GATE_RULE_ID,
		reasonCode: TASK_GATE_RULE_ID,
		reasons: [
			"a gate the dispatched verifier task names, run as plain argv inside the worker's OS sandbox",
			...bash.reasons,
		],
		execRecognition: "recognized",
	};
}
