// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { type ToolName, ToolNames } from "../../core/tool-names.js";
import { TERMINAL_SURFACE_RULE_ID } from "../../core/views/approval-words.js";
import type { MiddlewareEffect, ToolCallLanding } from "../../domains/middleware/types.js";
import type { ClassifierCall } from "../../domains/safety/action-classifier.js";
import { mainCallExposure } from "../../domains/safety/call-consequence.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import { isSettingsConfirmationRule } from "../../domains/safety/routing-settings.js";
import {
	OPERATOR_NAMED_RULE,
	SAFETY_JUDGE_ALLOW_REASON_CODE,
	type SafetyJudgeOutcome,
} from "../../domains/safety/safety-judge.js";
import { DEFAULT_AUTONOMY_LEVEL } from "../../lib/autonomy/autonomy.js";
import { approvalConsequencesOf, disposeAdmissionArgs } from "./call-prep.js";
import type { PermissionRequiredMeta, RegistryVerdict, ToolInvokeOptions } from "./contract.js";
import type { AdmitOutcome, ParkedCall, RegistryScope } from "./scope.js";
import {
	blockDecision,
	CONTAINED_YOLO_ALLOWED_BY,
	CONTAINED_YOLO_ESCAPE_REASON,
	CONTAINED_YOLO_REASON,
	CONTAINED_YOLO_REASON_CODE,
	containedOutwardReason,
	ESCAPE_SCOPE_ALLOW_REASON_CODE,
	escapeNoScopeLine,
	escapeScopeAllowedDecision,
	escapeScopeAskHint,
	NO_PARK_LISTENER_REASON,
	NO_PARK_LISTENER_REASON_CODE,
	PARK_ABORT_REASON,
	parkAnsweredBlockedVerdict,
	SAFETY_JUDGE_REASON_PREFIX,
	SAFETY_JUDGE_SKIP,
	safetyJudgeAllowedDecision,
} from "./verdicts.js";

/**
 * One ask's route: the safety judge, the contained-yolo and no-listener refusals, then a park on the operator card.
 */
export function createRegistryAsk(reg: RegistryScope) {
	const { deps, tools, parked, permissionListeners } = reg;
	/**
	 * Route one ask: the safety judge, the contained-yolo and no-listener
	 * refusals, then a park on the operator card. Admission asks and a before_tool
	 * hook's `request_approval` take the same route; `hookEffects` is that hook
	 * stage's result, which already observed the attempt and which the call
	 * reuses when it runs.
	 */
	const routeAsk = async (
		admissionCall: ClassifierCall,
		factCall: ClassifierCall,
		outcome: Extract<AdmitOutcome, { kind: "park" }>,
		options: ToolInvokeOptions | undefined,
		hookEffects?: ReadonlyArray<MiddlewareEffect>,
		admittedLanding?: ToolCallLanding | string,
	): Promise<RegistryVerdict> => {
		// The hook stage already showed the loop guard this attempt; running it again would count it twice.
		const rejected = (): string | null =>
			hookEffects !== undefined ? null : reg.observeRejectedAttempt(admissionCall, outcome.decision, options);
		// A sandbox escape inside a scope the operator approved for this session (M-7) runs as an approved card does.
		const mainAsk = deps.principal !== "worker";
		const scopeGrant = mainAsk ? (deps.escapeScopes?.covering(admissionCall, outcome.decision) ?? null) : null;
		const scopedSpec = scopeGrant === null ? undefined : tools.get(admissionCall.tool as ToolName);
		if (scopedSpec !== undefined) {
			const allowed = escapeScopeAllowedDecision(outcome.decision);
			reg.recordRegistryDisposition(admissionCall, allowed, "allowed", { reasonCode: ESCAPE_SCOPE_ALLOW_REASON_CODE });
			// Pass the reused-scope approval note into `runSpec` so scoped results fit it inside their
			// byte bound and retain their WeakMap sizing identity for gateway delegation (#66).
			return reg.runSpec(scopedSpec, admissionCall, allowed, options, admittedLanding, { reusedEscapeScope: true });
		}
		// The scope a session option would offer for this escape: on the card, or to contained yolo's next ask_user.
		const offeredScope = mainAsk ? (deps.escapeScopes?.scopeFor(admissionCall, outcome.decision) ?? null) : null;
		// The safety judge reviews the ask before anyone is asked. An allow runs
		// the call, a block refuses it back to the model, and anything else parks
		// exactly as before, with the judge's reason on the card when it had one.
		// The judge reads the admission facts, so a store put's replace marker is admission's, never the model's.
		const pendingJudgement = reg.judgeParkedCall(factCall, outcome, options);
		const judged = pendingJudgement instanceof Promise ? await pendingJudgement : pendingJudgement;
		const judgedSpec = tools.get(admissionCall.tool as ToolName);
		// Operator-only settings and terminal-surface confirmations always reach an attended operator as
		// a card in contained yolo too; when no operator attends, they auto-deny.
		const askRule =
			outcome.decision.kind === "ask"
				? (outcome.decision.confirmationRuleId ?? outcome.decision.policy?.ruleId ?? outcome.decision.match?.ruleId)
				: undefined;
		const operatorCardConfirmation = isSettingsConfirmationRule(askRule) || askRule === TERMINAL_SURFACE_RULE_ID;
		const unattended =
			deps.principal !== "worker" &&
			deps.unattendedAsks?.() === true &&
			!(operatorCardConfirmation && deps.operatorAttends?.() === true);
		// Contained yolo cannot raise the card, so the scope goes to the next ask_user question about the escape.
		if (unattended && offeredScope !== null) deps.escapeScopes?.offer(offeredScope);
		const scopeHint = unattended && offeredScope !== null ? escapeScopeAskHint(offeredScope) : null;
		// An escape with no session option says why none exists, so the agent does not look for one (row 328).
		const noScope =
			unattended && offeredScope === null
				? (deps.escapeScopes?.noScopeReason(admissionCall, outcome.decision) ?? null)
				: null;
		const noScopeLine = noScope === null ? null : escapeNoScopeLine(noScope);
		// Contained yolo publishes only what the operator's own words name: an
		// outward call the judge allowed under any other rule is refused.
		const outwardUnnamed =
			unattended &&
			judged.kind === "allow" &&
			judged.rule !== OPERATOR_NAMED_RULE &&
			mainCallExposure(admissionCall, outcome.decision) === "outward";
		if (judged.kind === "allow" && judgedSpec !== undefined && !outwardUnnamed) {
			// The code names the judge's rule, so a run's record says why an ask ran without anyone answering it.
			const reasonCode = `${SAFETY_JUDGE_ALLOW_REASON_CODE}:${judged.rule}`;
			const allowed = safetyJudgeAllowedDecision(outcome.decision, reasonCode);
			reg.recordRegistryDisposition(admissionCall, allowed, "allowed", { reasonCode });
			reg.notifyAdmissionReview(options, "admitted");
			// Only an operator-issued grant in resume.ts refreshes the hook drift baseline,
			// so the operator-only `git-hooks-changed` confirmation still fires before git
			// runs the hook outside the sandbox.
			return reg.runSpec(judgedSpec, admissionCall, allowed, options, admittedLanding);
		}
		if (judged.kind === "block") {
			disposeAdmissionArgs(judgedSpec, admissionCall.args ?? {});
			const reasonCode = `${SAFETY_JUDGE_REASON_PREFIX}${judged.rule}`;
			const judgeReason = judged.refusal;
			const blocked = blockDecision(
				outcome.decision,
				{
					short: `${admissionCall.tool} blocked by the safety judge (rule ${judged.rule})`,
					detail: judgeReason,
					hints: [],
				},
				{ kind: "block", reasonCode },
			);
			reg.recordRegistryDisposition(admissionCall, blocked, "blocked", { reasonCode });
			if (unattended) reg.observeUnattendedRefusal(admissionCall, outcome.decision, "judge-block", judged.rule);
			const verdict = reg.withDenial(
				{
					kind: "blocked",
					reason: judgeReason,
					decision: blocked,
				},
				"pancode_policy",
				judged.allowedBy,
				reasonCode,
			);
			return (hookEffects !== undefined ? null : reg.observeBlockedAttempt(admissionCall, verdict, options)) ?? verdict;
		}
		const judgeGate = judged.kind === "park" ? { gateReason: judged.gateReason, gateBuild: judged.build } : {};
		if (unattended) {
			disposeAdmissionArgs(judgedSpec, admissionCall.args ?? {});
			reg.recordRegistryDisposition(admissionCall, outcome.decision, "denied", {
				reasonCode: CONTAINED_YOLO_REASON_CODE,
			});
			if (outwardUnnamed) reg.observeUnattendedRefusal(admissionCall, outcome.decision, "outward-unnamed", judged.rule);
			else if (judged.kind === "park")
				reg.observeUnattendedRefusal(admissionCall, outcome.decision, "no-verdict", judged.cause);
			else reg.observeUnattendedRefusal(admissionCall, outcome.decision, "operator-only");
			const loopReason = scopeHint !== null && reg.firstEscapeRefusal(admissionCall, options) ? null : rejected();
			const refused =
				reg.guardOverrideForRejectedAttempt(admissionCall, outcome.decision, loopReason) ??
				reg.parkDenial(
					outcome.decision,
					parkAnsweredBlockedVerdict(
						outcome.decision,
						admissionCall.tool,
						loopReason ??
							(scopeHint !== null
								? `${CONTAINED_YOLO_ESCAPE_REASON}\n${scopeHint}`
								: noScopeLine !== null
									? `${CONTAINED_YOLO_REASON}\n${noScopeLine}`
									: CONTAINED_YOLO_REASON),
						judged.kind === "park" ? judged.gateReason : outwardUnnamed ? containedOutwardReason(judged.rule) : undefined,
					),
					CONTAINED_YOLO_REASON,
				);
			return scopeHint === null || loopReason !== null ? refused : reg.escapeAnswerable(refused);
		}
		// A park settles only through a listener's answer, so with no listener
		// the promise would never resolve. Refuse the call instead, fail closed.
		if (permissionListeners.size === 0) {
			disposeAdmissionArgs(tools.get(admissionCall.tool as ToolName), admissionCall.args ?? {});
			reg.recordRegistryDisposition(admissionCall, outcome.decision, "denied", {
				reasonCode: NO_PARK_LISTENER_REASON_CODE,
			});
			const loopReason = rejected();
			return (
				reg.guardOverrideForRejectedAttempt(admissionCall, outcome.decision, loopReason) ??
				reg.parkDenial(
					outcome.decision,
					parkAnsweredBlockedVerdict(outcome.decision, admissionCall.tool, loopReason ?? NO_PARK_LISTENER_REASON),
					NO_PARK_LISTENER_REASON,
				)
			);
		}
		const abortReason = PARK_ABORT_REASON;
		if (options?.signal?.aborted) {
			disposeAdmissionArgs(tools.get(admissionCall.tool as ToolName), admissionCall.args ?? {});
			const loopReason = rejected();
			return { kind: "blocked", reason: loopReason ?? abortReason, decision: outcome.decision };
		}
		const consequence = approvalConsequencesOf(tools.get(admissionCall.tool as ToolName), admissionCall.args);
		const operatorTask =
			options?.operatorStarted === true &&
			admissionCall.tool === ToolNames.Dispatch &&
			typeof admissionCall.args?.task === "string" &&
			admissionCall.args.task.trim().length > 0
				? admissionCall.args.task
				: undefined;
		return new Promise<RegistryVerdict>((resolve) => {
			const meta: PermissionRequiredMeta = {
				requestId: reg.nextApprovalRequestId(),
				axis: outcome.axis,
				approvalAuthority: outcome.approvalAuthority,
				...(consequence.length > 0 ? { consequence } : {}),
				...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
				...(options?.turnId !== undefined ? { turnId: options.turnId } : {}),
				...(options?.toolCallId !== undefined && options.toolCallId.length > 0 ? { toolCallId: options.toolCallId } : {}),
				...(outcome.dispatchPlan !== undefined ? { dispatchPlan: outcome.dispatchPlan } : {}),
				...(operatorTask !== undefined ? { operatorTask } : {}),
				...(offeredScope !== null ? { escapeScope: offeredScope } : {}),
				...judgeGate,
			};
			// A worker's host handoff decides whether an ask is delivered or refused locally (#434).
			if (deps.principal !== "worker")
				reg.recordRegistryDisposition(admissionCall, outcome.decision, "permission_requested", {
					requestId: meta.requestId,
					...(outcome.decision.kind === "ask" && outcome.decision.confirmationRuleId !== undefined
						? { reasonCode: `confirmation:${outcome.decision.confirmationRuleId}` }
						: {}),
				});
			// The park ends when the operator decides, not when the verdict
			// resolves: an approved call runs its body inside the resume pass,
			// so measuring to the resolve would fold the tool's own execution
			// into the park and the caller would subtract it. A dispatch that
			// fanned out for 224.8s settled as a 15ms line that way (issue #82).
			// closePark seals it at the decision; settle covers every path that
			// ends a park without reaching a body, including one added later,
			// because they all resolve the entry through this function.
			const parkedAtClock = performance.now();
			let parkReported = false;
			const closePark = (): void => {
				if (parkReported) return;
				parkReported = true;
				options?.onParked?.(Math.round(performance.now() - parkedAtClock));
			};
			const settle = (verdict: RegistryVerdict): void => {
				closePark();
				resolve(verdict);
			};
			const parkedCall: ParkedCall = {
				call: admissionCall,
				decision: outcome.decision,
				meta,
				resolve: settle,
				closePark,
				...(outcome.hookDrift !== undefined ? { hookDrift: outcome.hookDrift } : {}),
				...(hookEffects !== undefined ? { settledHookEffects: hookEffects } : {}),
				...(admittedLanding !== undefined ? { admittedLanding } : {}),
			};
			if (options !== undefined) parkedCall.options = options;
			if (options?.signal) {
				const onAbort = (): void => {
					reg.cancelParkedCallById(parkedCall.meta.requestId, abortReason);
				};
				options.signal.addEventListener("abort", onAbort, { once: true });
				parkedCall.abortCleanup = () => {
					options.signal?.removeEventListener("abort", onAbort);
				};
			}
			parked.push(parkedCall);
			reg.notifyPermissionRequired(admissionCall, outcome.decision, meta);
		});
	};
	/**
	 * A job whose commands' direct bash calls ask what only the safety judge may still answer: each ask is reviewed as
	 * that direct call. The job runs when the judge allows every one, with each command contained as its direct call
	 * would be; anything else refuses, because a command job never waits on an operator card.
	 */
	const judgeJobHostEffects = async (
		admissionCall: ClassifierCall,
		outcome: Extract<AdmitOutcome, { kind: "judge_host_effects" }>,
		options: ToolInvokeOptions | undefined,
	): Promise<RegistryVerdict> => {
		const judge = deps.safetyJudge;
		const isUnattended = (): boolean => deps.principal !== "worker" && deps.unattendedAsks?.() === true;
		const cancelled = (): boolean => options?.signal?.aborted === true;
		const abortReview = (): RegistryVerdict => {
			disposeAdmissionArgs(outcome.spec, admissionCall.args ?? {});
			return { kind: "blocked", reason: PARK_ABORT_REASON, decision: outcome.decision };
		};
		const refuseUnadmitted = (
			label: string,
			admissionReason: string,
			unattended: boolean,
			reasonCode: string,
			hard = false,
		): RegistryVerdict => {
			disposeAdmissionArgs(outcome.spec, admissionCall.args ?? {});
			reg.recordRegistryDisposition(admissionCall, outcome.decision, hard ? "blocked" : "denied", { reasonCode });
			const reason = `${admissionCall.tool} refused: ${label} would not be admitted as a direct call (${admissionReason}), and the safety judge did not admit it. A command job never waits for an approval; run the command yourself, where the session's approval rules apply.`;
			const blocked = blockDecision(
				outcome.decision,
				{ short: reason, detail: reason, hints: ["Approving the job does not approve the command it runs."] },
				{ ...(hard ? { kind: "block" as const } : {}), reasonCode },
			);
			const verdict = reg.withDenial(
				{ kind: "blocked", reason, decision: blocked },
				"pancode_policy",
				unattended
					? CONTAINED_YOLO_ALLOWED_BY
					: "running the command directly, where the operator can approve it; a job never parks for approval.",
				reasonCode,
			);
			return reg.observeBlockedAttempt(admissionCall, verdict, options) ?? verdict;
		};
		const judgedAllows = new Map<number, { rule: string; ask: (typeof outcome.asks)[number] }>();
		let lastAllowRule = "";
		for (const ask of outcome.asks) {
			if (cancelled()) return abortReview();
			let judged: SafetyJudgeOutcome;
			if (judge === undefined) judged = SAFETY_JUDGE_SKIP;
			else {
				try {
					const pending = judge.review({
						tool: ask.directCall.tool,
						args: ask.directCall.args,
						decision: ask.admission.decision,
						...(ask.admission.source !== undefined ? { source: ask.admission.source } : {}),
						approvalAuthority: ask.admission.approvalAuthority,
						...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
						...(options?.turnId !== undefined ? { turnId: options.turnId } : {}),
						...(options?.toolCallId !== undefined ? { toolCallId: options.toolCallId } : {}),
						...(options?.signal !== undefined ? { signal: options.signal } : {}),
					});
					if (pending instanceof Promise) reg.notifyAdmissionReview(options, "judging");
					judged = pending instanceof Promise ? await pending : pending;
				} catch {
					// The judge's own failure is no verdict, and a job without one does not run.
					judged = SAFETY_JUDGE_SKIP;
				}
				if (cancelled()) return abortReview();
				if (judged.kind !== "skip" && judged.latencyMs > 0) options?.onParked?.(judged.latencyMs);
			}
			// Read live unattended mode after awaiting the judge, as direct bash does in routeAsk.
			const unattended = isUnattended();
			const outwardUnnamed =
				unattended &&
				judged.kind === "allow" &&
				judged.rule !== OPERATOR_NAMED_RULE &&
				mainCallExposure(ask.directCall, ask.admission.decision) === "outward";
			if (judged.kind === "allow" && !outwardUnnamed) {
				judgedAllows.set(ask.index, { rule: judged.rule, ask });
				lastAllowRule = judged.rule;
				continue;
			}
			if (judged.kind === "block") {
				disposeAdmissionArgs(outcome.spec, admissionCall.args ?? {});
				const reasonCode = `${SAFETY_JUDGE_REASON_PREFIX}${judged.rule}`;
				const blocked = blockDecision(
					outcome.decision,
					{
						short: `${admissionCall.tool} blocked by the safety judge (rule ${judged.rule}): ${ask.label}`,
						detail: judged.refusal,
						hints: [],
					},
					{ kind: "block", reasonCode },
				);
				reg.recordRegistryDisposition(admissionCall, blocked, "blocked", { reasonCode });
				if (unattended) reg.observeUnattendedRefusal(ask.directCall, ask.admission.decision, "judge-block", judged.rule);
				const verdict = reg.withDenial(
					{ kind: "blocked", reason: judged.refusal, decision: blocked },
					"pancode_policy",
					judged.allowedBy,
					reasonCode,
				);
				return reg.observeBlockedAttempt(admissionCall, verdict, options) ?? verdict;
			}
			const reasonCode = unattended ? CONTAINED_YOLO_REASON_CODE : "host_effect_not_admitted";
			if (unattended) {
				if (outwardUnnamed && judged.kind === "allow")
					reg.observeUnattendedRefusal(ask.directCall, ask.admission.decision, "outward-unnamed", judged.rule);
				else if (judged.kind === "park")
					reg.observeUnattendedRefusal(ask.directCall, ask.admission.decision, "no-verdict", judged.cause);
				else reg.observeUnattendedRefusal(ask.directCall, ask.admission.decision, "operator-only");
			}
			return refuseUnadmitted(ask.label, ask.admission.reason, unattended, reasonCode);
		}
		if (cancelled()) return abortReview();
		// Re-read live autonomy, unattended mode, and sandbox containment after all judge awaits so
		// mid-wait policy or sandbox changes apply to the actual launch plan instead of reusing pre-wait plans.
		const liveLevel = deps.autonomy?.() ?? DEFAULT_AUTONOMY_LEVEL;
		const liveUnattended = isUnattended();
		const effects = outcome.spec.hostEffectCalls?.(admissionCall.args ?? {}) ?? [];
		const live = reg.evaluateJobCommands(effects, liveLevel, options?.turnConstraints);
		const liveRefused = live.hard ?? live.soft ?? live.consent;
		if (liveRefused !== null) {
			return refuseUnadmitted(
				liveRefused.label,
				liveRefused.cause,
				liveUnattended,
				live.hard !== null ? "host_effect_blocked" : "host_effect_not_admitted",
				live.hard !== null,
			);
		}
		const liveUncontainedAllowed = [...live.uncontainedAllowed];
		for (const liveAsk of live.judgeableAsks) {
			const prior = judgedAllows.get(liveAsk.index);
			const sameAsk =
				prior !== undefined &&
				liveAsk.admission.source === prior.ask.admission.source &&
				liveAsk.admission.decision.policy?.ruleId === prior.ask.admission.decision.policy?.ruleId &&
				liveAsk.admission.decision.policy?.reasonCode === prior.ask.admission.decision.policy?.reasonCode;
			if (!sameAsk) {
				return refuseUnadmitted(
					liveAsk.label,
					liveAsk.admission.reason,
					liveUnattended,
					liveUnattended ? CONTAINED_YOLO_REASON_CODE : "host_effect_not_admitted",
				);
			}
			const outwardUnnamed =
				liveUnattended &&
				prior.rule !== OPERATOR_NAMED_RULE &&
				mainCallExposure(liveAsk.directCall, liveAsk.admission.decision) === "outward";
			if (outwardUnnamed) {
				reg.observeUnattendedRefusal(liveAsk.directCall, liveAsk.admission.decision, "outward-unnamed", prior.rule);
				return refuseUnadmitted(liveAsk.label, liveAsk.admission.reason, true, CONTAINED_YOLO_REASON_CODE);
			}
			if (live.sandboxes[liveAsk.index] === null) liveUncontainedAllowed[liveAsk.index] = true;
		}
		const reasonCode = `${SAFETY_JUDGE_ALLOW_REASON_CODE}:${lastAllowRule}`;
		const judgedDecision = safetyJudgeAllowedDecision(outcome.decision, reasonCode);
		const head = live.sandboxes[0];
		const allowedDecision: SafetyDecision =
			head !== undefined &&
			head !== null &&
			judgedDecision.policy !== undefined &&
			live.sandboxes.every((roots) => roots !== null)
				? { ...judgedDecision, policy: { ...judgedDecision.policy, shellSandbox: head } }
				: judgedDecision;
		reg.jobEffectPlans.set(allowedDecision, { sandboxes: live.sandboxes, uncontainedAllowed: liveUncontainedAllowed });
		reg.recordRegistryDisposition(admissionCall, allowedDecision, "allowed", { reasonCode });
		reg.notifyAdmissionReview(options, "admitted");
		return reg.runSpec(outcome.spec, admissionCall, allowedDecision, options);
	};
	return { routeAsk, judgeJobHostEffects };
}
