// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { answerSeparateGitDir } from "../../core/sandbox/worktree-git.js";
import type { ToolName } from "../../core/tool-names.js";
import { DISPATCH_READ_ROOTS_RULE_ID, SESSION_CODE_CONSENT_RULE_ID } from "../../core/views/approval-words.js";
import { evaluateAdmission } from "../../domains/safety/admission.js";
import { SEPARATE_GIT_DIR_RULE_ID } from "../../domains/safety/hook-drift.js";
import { disposeAdmissionArgs } from "./call-prep.js";
import type { OneShotGrant, ToolInvokeOptions } from "./contract.js";
import { withRegistryScope } from "./nested-calls.js";
import type { ParkedCall, RegistryScope } from "./scope.js";

/** The workspace whose separate git dir `entry` waits for the operator's answer on. */
function separateGitDirAsked(entry: ParkedCall | undefined): string | undefined {
	const decision = entry?.decision;
	const asked = decision?.kind === "ask" && decision.confirmationRuleId === SEPARATE_GIT_DIR_RULE_ID;
	return asked ? decision.policy?.shellSandbox?.workspace : undefined;
}

/**
 * Resuming parked calls once the operator answers: the grant's call or the whole queue re-admitted, run, refused or
 * parked again.
 */
export function createRegistryResume(reg: RegistryScope) {
	const { deps, tools, hookSettled, parked } = reg;
	const resumeParkedCalls = async (grant?: OneShotGrant, requestId = grant?.requestId): Promise<void> => {
		// A grant, session consent included, changes what admission answers.
		if (grant !== undefined) reg.deniedCalls.clear();
		if (parked.length === 0) return;
		const pending: Array<{ entry: ParkedCall; reparkIndex?: number }> = [];
		if (grant === undefined && requestId === undefined) {
			pending.push(...parked.splice(0, parked.length).map((entry) => ({ entry })));
		} else if (requestId !== undefined) {
			const index = parked.findIndex((entry) => entry.meta.requestId === requestId);
			if (index === -1) {
				grant?.onExecution?.({ phase: "not_executed", reason: "the parked call is no longer waiting" });
				const next = parked[0];
				if (next) reg.notifyPermissionRequired(next.call, next.decision, next.meta);
				return;
			}
			const [entry] = parked.splice(index, 1);
			if (entry) pending.push({ entry, reparkIndex: index });
		} else {
			const [entry] = parked.splice(0, 1);
			if (entry) pending.push({ entry });
		}
		for (const { entry, reparkIndex } of pending) {
			await withRegistryScope(entry.options, async () => {
				if (entry.approve !== undefined || entry.readRoots !== undefined) {
					if (grant === undefined || grant.actionClass !== "read" || (grant.issuer ?? "operator") !== "operator") {
						reg.reparkEntry(entry, reparkIndex);
						return;
					}
					reg.cleanupParkedEntry(entry);
					if (entry.approve !== undefined) return entry.approve(grant.requestedBy);
					const disposition = evaluateAdmission({
						principal: "main",
						effects: entry.readRoots ?? [],
						safety: deps.safety,
						autonomy: "default",
						authorization: { actionClass: "read", issuer: "operator" },
					});
					entry.closePark();
					if (disposition.kind !== "allow") {
						reg.recordRegistryDisposition(entry.call, disposition.decision, "blocked", {
							requestId: entry.meta.requestId,
						});
						entry.resolve({
							kind: "blocked",
							reason: disposition.reason,
							decision: disposition.decision,
						});
						return;
					}
					reg.recordRegistryDisposition(entry.call, disposition.decision, "allowed", {
						requestId: entry.meta.requestId,
						reasonCode: `confirmation:${DISPATCH_READ_ROOTS_RULE_ID}`,
					});
					entry.resolve({
						kind: "ok",
						decision: disposition.decision,
						result: {
							kind: "ok",
							output: "External read approved for this dispatch.",
							details: { requestId: entry.meta.requestId, requestedBy: grant.requestedBy },
						},
					});
					return;
				}
				// A hook asked the operator, so only an operator's grant releases the call; a re-admission sweep leaves it waiting.
				if (entry.settledHookEffects !== undefined && grant === undefined) {
					reg.reparkEntry(entry, reparkIndex);
					return;
				}
				// A one-shot grant covers only the parked call it selected. Calls
				// that parked while the overlay was already open remain queued and
				// need their own confirmation, so a concurrent privileged call
				// cannot ride along on a grant approved for another call.
				const observed = grant?.requestId !== undefined && grant.requestId === entry.meta.requestId;
				if (grant !== undefined && entry.decision.classification.actionClass !== grant.actionClass) {
					if (observed) grant?.onExecution?.({ phase: "not_executed", reason: "the grant names another action class" });
					reg.reparkEntry(entry, reparkIndex);
					return;
				}
				// The operator approved the session's test-runner consent ask; the
				// consent covers every later test runner this session. It is given
				// before re-admission, because a dispatch or job that parked on it
				// re-admits its host checks afresh and must find it given.
				if (
					grant !== undefined &&
					(grant.issuer ?? "operator") === "operator" &&
					entry.decision.kind === "ask" &&
					entry.decision.confirmationRuleId === SESSION_CODE_CONSENT_RULE_ID
				) {
					deps.sessionCodeConsent?.grant();
				}
				// The operator picked the parked escape's session option: the scope it showed is granted before
				// re-admission, so this call and later ones inside it no longer ask (M-7).
				let escapeScopeGranted = false;
				if (
					grant?.sessionScope === true &&
					(grant.issuer ?? "operator") === "operator" &&
					entry.meta.escapeScope !== undefined
				) {
					escapeScopeGranted =
						deps.escapeScopes?.grant(
							entry.meta.escapeScope,
							grant.requestedBy === "acp-client" ? "acp-client" : "approval-card",
						) ?? false;
				}
				// The operator allowed a git-hooks-changed ask: the files the card
				// named join the baseline before re-admission, so a file changed
				// after the card was drawn still asks.
				if (grant !== undefined && (grant.issuer ?? "operator") === "operator" && entry.hookDrift !== undefined) {
					deps.hookDrift?.accept(entry.hookDrift);
				}
				const asked = separateGitDirAsked(entry);
				if (asked !== undefined && grant !== undefined && (grant.issuer ?? "operator") === "operator") {
					answerSeparateGitDir(asked, true);
				}
				// Directory consent grants no other confirmation, even for the same action class.
				const commandGrant = asked === undefined ? grant : undefined;
				const outcome = reg.admit(entry.call, commandGrant, entry.options);
				if (outcome.kind === "park") {
					if (observed) {
						grant?.onExecution?.({ phase: "not_executed", reason: "admission still requires another approval" });
					}
					if (asked !== undefined) {
						// An answer still in flight for the directory must not release the next question.
						entry.decision = outcome.decision;
						const { gateReason, gateBuild, escapeScope, dispatchPlan, ...meta } = entry.meta;
						entry.meta = {
							...meta,
							requestId: reg.nextApprovalRequestId(),
							axis: outcome.axis,
							approvalAuthority: outcome.approvalAuthority,
							...(outcome.dispatchPlan !== undefined ? { dispatchPlan: outcome.dispatchPlan } : {}),
						};
						if (outcome.hookDrift !== undefined) entry.hookDrift = outcome.hookDrift;
						else delete entry.hookDrift;
						reg.recordRegistryDisposition(entry.call, entry.decision, "permission_requested", {
							requestId: entry.meta.requestId,
						});
					}
					reg.reparkEntry(entry, reparkIndex);
					return;
				}
				reg.cleanupParkedEntry(entry);
				if (outcome.kind === "terminal") {
					disposeAdmissionArgs(tools.get(entry.call.tool as ToolName), entry.call.args ?? {});
					if (observed) {
						grant?.onExecution?.({
							phase: "not_executed",
							reason: "reason" in outcome.verdict ? outcome.verdict.reason : "admission refused the call",
						});
					}
					entry.resolve(reg.observeBlockedAttempt(entry.call, outcome.verdict, entry.options) ?? outcome.verdict);
					return;
				}
				const approvedOptions: ToolInvokeOptions | undefined =
					commandGrant === undefined
						? entry.options
						: {
								...(entry.options ?? {}),
								approval: {
									requestId: entry.meta.requestId,
									requestedBy: commandGrant.requestedBy,
									actionClass: commandGrant.actionClass,
									...(commandGrant.issuer !== undefined ? { issuer: commandGrant.issuer } : {}),
								},
							};
				// The approved call runs on what its hook stage decided, without running the hooks again.
				if (entry.settledHookEffects !== undefined && approvedOptions !== undefined)
					hookSettled.set(approvedOptions, entry.settledHookEffects);
				// Seal the park before the body runs. Everything after this line is
				// the tool working, and the caller charges that to the tool.
				entry.closePark();
				// An operator's approval turns the safety judge's review back on after it
				// handed calls to the operator.
				if (commandGrant !== undefined && (commandGrant.issuer ?? "operator") === "operator")
					deps.safetyJudge?.operatorApproved();
				if (observed) grant?.onExecution?.({ phase: "start" });
				// A grant is invisible in the result otherwise, and the model reported
				// a confirmed call as one that never asked. Pass the approval note into
				// `runSpec` so scoped results fit it inside their byte bound and keep their
				// WeakMap sizing identity for single-call gateway delegation (#66).
				const approvalNoteInput =
					commandGrant !== undefined
						? {
								actionClass: commandGrant.actionClass,
								requestedBy: commandGrant.requestedBy,
								ruleId: reg.approvalRailOf(entry.decision),
								gateReason: entry.meta.gateReason,
								escapeScopeGranted,
							}
						: undefined;
				const verdict = await reg.runSpec(
					outcome.spec,
					entry.call,
					outcome.decision,
					approvedOptions,
					entry.admittedLanding,
					approvalNoteInput,
				);
				if (commandGrant !== undefined && (commandGrant.issuer ?? "operator") === "operator") {
					reg.refreshHooksAfterGitControlWrite(entry.call, entry.decision, verdict);
				}
				if (observed) {
					grant?.onExecution?.({
						phase: "end",
						outcome: verdict.kind !== "ok" ? "blocked" : verdict.result.kind === "error" ? "error" : "ok",
					});
				}
				entry.resolve(verdict);
			});
		}
		const next = parked[0];
		if (next) reg.notifyPermissionRequired(next.call, next.decision, next.meta);
	};
	/** A no to the separate git dir is about that folder, so its call runs with it read-only. False for any other ask. */
	const declineSeparateGitDir = (requestId: string): boolean => {
		const entry = parked.find((candidate) => candidate.meta.requestId === requestId);
		const asked = entry?.settledHookEffects === undefined ? separateGitDirAsked(entry) : undefined;
		if (asked === undefined) return false;
		answerSeparateGitDir(asked, false);
		void resumeParkedCalls(undefined, requestId);
		return true;
	};
	return { resumeParkedCalls, declineSeparateGitDir };
}
