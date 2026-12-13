// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { shellJoin } from "../../../core/shell-quote.js";
import { ToolNames } from "../../../core/tool-names.js";
import { resolveProjectVerifierExecutionCwd } from "../../../tools/verify/catalog.js";
import { declaredCheckRoot, resolveVerifyCall, verifyResolutionArgv } from "../../../tools/verify/resolve.js";
import { prepareVerifyArguments } from "../../../tools/verify/surface.js";
import type { Classification, ClassifierCall } from "../action-classifier.js";
import { cwdArg } from "../policy-call-args.js";
import type { DeferredAsk, SafetyPolicyDecision } from "../policy-engine.js";
import { formatRejection } from "../rejection-feedback.js";
import { YOLO_FLOOR_REASON_PREFIX } from "../yolo-floor.js";

export type DecisionBase = Pick<
	SafetyPolicyDecision,
	"classification" | "tool" | "actionClass" | "cwd" | "posture" | "command"
>;

/** Resolved execution directory and argv for a `verify` call, or the call's own cwd for any other tool. */
export function resolveVerifyJudgment(
	call: ClassifierCall,
	cwd: string,
): {
	callCwd: string;
	resolvedCheckCwd: string | Error | null;
	verifyArgv: string[] | null;
	verifyCommand: string | null;
} {
	const verifyArgs = call.tool === ToolNames.Verify ? prepareVerifyArguments(call.args ?? {}) : null;
	const verifyResolution = verifyArgs === null ? null : resolveVerifyCall(cwd, verifyArgs);
	const resolvedCheckCwd =
		verifyResolution?.kind === "catalog"
			? resolveProjectVerifierExecutionCwd(
					verifyResolution.check.cwd,
					declaredCheckRoot(cwd, verifyResolution.check),
				)
			: verifyResolution?.kind === "package"
				? verifyResolution.packageRoot
				: verifyResolution?.kind === "toolchain"
					? resolveProjectVerifierExecutionCwd(verifyResolution.check.cwd, verifyResolution.root ?? cwd)
					: verifyResolution?.kind === "task"
						? resolveProjectVerifierExecutionCwd(verifyResolution.check.cwd, cwd)
						: null;
	const verifyArgv =
		verifyResolution === null || verifyArgs === null ? null : verifyResolutionArgv(verifyResolution, verifyArgs, cwd);
	return {
		callCwd: typeof resolvedCheckCwd === "string" ? resolvedCheckCwd : cwdArg(call.args, cwd),
		resolvedCheckCwd,
		verifyArgv,
		verifyCommand: verifyArgv === null ? null : shellJoin(verifyArgv),
	};
}

export function baseDecision(
	call: ClassifierCall,
	classification: Classification,
	cwd: string,
	posture: string | undefined,
	command: string | null,
): DecisionBase {
	const out: DecisionBase = {
		classification,
		tool: call.tool,
		actionClass: classification.actionClass,
		cwd,
	};
	if (posture !== undefined) out.posture = posture;
	if (command !== null) out.command = command;
	return out;
}

export function allowDecision(base: DecisionBase, input: DeferredAsk): SafetyPolicyDecision {
	return { ...base, ...input, kind: "allow" };
}

export function gateDecision(kind: "ask" | "block", base: DecisionBase, input: DeferredAsk): SafetyPolicyDecision {
	const rejectionInput: Parameters<typeof formatRejection>[0] = {
		tool: base.tool,
		actionClass: base.classification.actionClass,
		reasons: input.reasons,
	};
	if (base.posture !== undefined) rejectionInput.posture = base.posture;
	if (input.ruleId !== undefined) rejectionInput.ruleId = input.ruleId;
	if (input.reasonCode.startsWith(YOLO_FLOOR_REASON_PREFIX)) rejectionInput.floor = true;
	const rejection = formatRejection(rejectionInput);
	return { ...base, ...input, kind, rejection };
}
