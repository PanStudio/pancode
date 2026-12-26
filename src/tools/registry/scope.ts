// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ToolName } from "../../core/tool-names.js";
import type { MiddlewareEffect, MiddlewareHookInput, ToolCallLanding } from "../../domains/middleware/types.js";
import type { ClassifierCall } from "../../domains/safety/action-classifier.js";
import type { AdmissionAskSource, AdmissionDisposition, ApprovalAuthority } from "../../domains/safety/admission.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import type { GitHookDriftReport } from "../../domains/safety/hook-drift.js";
import type { DispatchPlanView } from "../dispatch-plan.js";
import type { ToolSpec } from "../tool-spec.js";
import type { createRegistryAdmission } from "./admission.js";
import type { createRegistryAsk } from "./ask.js";
import type { createRegistryAttempts } from "./attempts.js";
import type {
	AdmissionReviewEvent,
	PermissionRequiredMeta,
	RegistryDeps,
	RegistryVerdict,
	ToolBoundaryReminder,
	ToolInvokeOptions,
} from "./contract.js";
import type { createRegistryDenials } from "./denials.js";
import type { createFlowGates } from "./flow.js";
import type { createRegistryHooks } from "./hooks.js";
import type { createShellEgress, OperatorAskQueue } from "./operator-asks.js";
import type { createOperatorScopes } from "./operator-scope.js";
import type { createRegistryPark } from "./park.js";
import type { createRegistryRun } from "./run.js";
import type { createSnapshotGate } from "./snapshot.js";

export interface ParkedCall {
	/** Set on an outside read-root ask: one read per root, each admitted again when the operator approves. */
	readRoots?: ReadonlyArray<ClassifierCall>;
	call: ClassifierCall;
	decision: SafetyDecision;
	meta: PermissionRequiredMeta;
	resolve: (verdict: RegistryVerdict) => void;
	/**
	 * Seals the park at the instant the operator's decision lands, before the
	 * admitted body runs. Idempotent, so the resolve paths that never reach a
	 * body still report exactly one park.
	 */
	closePark: () => void;
	options?: ToolInvokeOptions;
	abortCleanup?: () => void;
	/** The hook drift a `git-hooks-changed` park showed the operator. */
	hookDrift?: GitHookDriftReport;
	/** Set when a before_tool hook's `request_approval` parked the call: what its hook stage decided. */
	settledHookEffects?: ReadonlyArray<MiddlewareEffect>;
	/**
	 * Physical path landing captured at admission so a symlink swap while parked cannot move the target (SAF-3). A
	 * place on another computer is captured by its text (`placeElsewhere`).
	 */
	admittedLanding?: ToolCallLanding | string;
	/** Settles an operator-only ask once the operator approves it (a contained command's egress ask). */
	approve?: (requestedBy: string | undefined) => void;
	/** Settles an operator-only ask as unasked (not remembered as a denial) when its turn ends. */
	cancelUnasked?: () => void;
}

export type ContainedRoots = NonNullable<NonNullable<SafetyDecision["policy"]>["shellSandbox"]>;

/**
 * How each command of an admitted job runs, by effect index: the sandbox its direct bash call was admitted in (null
 * for none), and whether that command was admitted to run uncontained. Keyed by the admitted decision, registry-private.
 */
export interface JobEffectPlan {
	sandboxes: ReadonlyArray<ContainedRoots | null>;
	uncontainedAllowed: ReadonlyArray<boolean>;
}

/** One job command whose direct bash call asks, which only the safety judge may still admit. */
export interface PendingJobEffectAsk {
	index: number;
	label: string;
	/** The direct bash call the command stands for: its command and cwd, never `unsandboxed`. */
	directCall: ClassifierCall;
	admission: Extract<AdmissionDisposition, { kind: "ask" }>;
}

export type AdmitOutcome =
	| { kind: "terminal"; verdict: RegistryVerdict }
	| { kind: "execute"; spec: ToolSpec; decision: SafetyDecision }
	| {
			kind: "judge_host_effects";
			spec: ToolSpec;
			decision: SafetyDecision;
			asks: ReadonlyArray<PendingJobEffectAsk>;
			sandboxes: ReadonlyArray<ContainedRoots | null>;
			uncontainedAllowed: ReadonlyArray<boolean>;
	  }
	| {
			kind: "park";
			decision: SafetyDecision;
			axis: string;
			approvalAuthority: ApprovalAuthority;
			dispatchPlan?: DispatchPlanView;
			/** Which admission step asked, for the safety judge's operator-only check. */
			source?: AdmissionAskSource;
			/** A plan-scale dispatch, whose body runs only under an operator approval or yolo. */
			planScale?: true;
			/** The hook drift a `git-hooks-changed` ask names; an operator's allow accepts it. */
			hookDrift?: GitHookDriftReport;
	  };

/** The session's test-runner consent ask, the only obstacle among a call's host effects. */
export type SessionConsentObstacle = { kind: "session-consent"; label: string; decision: SafetyDecision };

/**
 * What createRegistry shares with the factories in this directory. Its collections are plain fields, fixed before
 * any factory runs. Each factory's functions are getters over createRegistry's consts, so a read before one exists
 * throws as it did when they were closures of one function.
 */
export interface RegistryScope {
	readonly deps: RegistryDeps;
	readonly tools: Map<ToolName, ToolSpec>;
	readonly hookSettled: WeakMap<ToolInvokeOptions, ReadonlyArray<MiddlewareEffect>>;
	/** The per-command plan of a job decision admission or the safety judge admitted; nothing else can key it. */
	readonly jobEffectPlans: WeakMap<SafetyDecision, JobEffectPlan>;
	readonly parked: ParkedCall[];
	readonly permissionListeners: Set<
		(call: ClassifierCall, decision: SafetyDecision, meta: PermissionRequiredMeta) => void
	>;
	readonly askQueue: OperatorAskQueue;
	readonly shellEgress: ReturnType<typeof createShellEgress>;
	readonly admissionReviewListeners: Set<(event: AdmissionReviewEvent) => void>;
	readonly bodyStartListeners: Set<(toolCallId: string) => void>;
	readonly boundaryReminderListeners: Set<
		(reminders: ReadonlyArray<ToolBoundaryReminder>, input: MiddlewareHookInput) => void
	>;
	readonly operatorYoloScope: ReturnType<typeof createOperatorScopes>["operatorYoloScope"];
	readonly withOperatorScope: ReturnType<typeof createOperatorScopes>["withOperatorScope"];
	readonly hostEffectScope: ReturnType<typeof createOperatorScopes>["hostEffectScope"];
	readonly admitHostEffect: ReturnType<typeof createOperatorScopes>["admitHostEffect"];
	readonly evaluateJobCommands: ReturnType<typeof createOperatorScopes>["evaluateJobCommands"];
	readonly jobNeedsContainment: ReturnType<typeof createOperatorScopes>["jobNeedsContainment"];
	readonly shellSandboxPolicy: ReturnType<typeof createOperatorScopes>["shellSandboxPolicy"];
	readonly trueYolo: ReturnType<typeof createOperatorScopes>["trueYolo"];
	readonly outboundFlowViolation: ReturnType<typeof createFlowGates>["outboundFlowViolation"];
	readonly fileTargetFlowViolation: ReturnType<typeof createFlowGates>["fileTargetFlowViolation"];
	readonly sourceAdmissionRefusal: ReturnType<typeof createFlowGates>["sourceAdmissionRefusal"];
	readonly snapshotBeforeBody: ReturnType<typeof createSnapshotGate>["snapshotBeforeBody"];
	readonly recordRegistryDisposition: ReturnType<typeof createRegistryAttempts>["recordRegistryDisposition"];
	readonly observeBlockedAttempt: ReturnType<typeof createRegistryAttempts>["observeBlockedAttempt"];
	readonly observeRejectedAttempt: ReturnType<typeof createRegistryAttempts>["observeRejectedAttempt"];
	readonly guardOverrideForRejectedAttempt: ReturnType<typeof createRegistryAttempts>["guardOverrideForRejectedAttempt"];
	readonly guardBlocked: ReturnType<typeof createRegistryAttempts>["guardBlocked"];
	readonly withDenial: ReturnType<typeof createRegistryDenials>["withDenial"];
	readonly parkDenial: ReturnType<typeof createRegistryDenials>["parkDenial"];
	readonly escapeAnswerable: ReturnType<typeof createRegistryDenials>["escapeAnswerable"];
	readonly firstEscapeRefusal: ReturnType<typeof createRegistryDenials>["firstEscapeRefusal"];
	readonly deniedCalls: ReturnType<typeof createRegistryDenials>["deniedCalls"];
	readonly hookApprovalOutcome: ReturnType<typeof createRegistryHooks>["hookApprovalOutcome"];
	readonly runToolHook: ReturnType<typeof createRegistryHooks>["runToolHook"];
	readonly admitRewrite: ReturnType<typeof createRegistryHooks>["admitRewrite"];
	readonly judgeRewrite: ReturnType<typeof createRegistryHooks>["judgeRewrite"];
	readonly runAwaitedToolHook: ReturnType<typeof createRegistryHooks>["runAwaitedToolHook"];
	readonly admit: ReturnType<typeof createRegistryAdmission>["admit"];
	readonly approvalRailOf: ReturnType<typeof createRegistryPark>["approvalRailOf"];
	readonly cleanupParkedEntry: ReturnType<typeof createRegistryPark>["cleanupParkedEntry"];
	readonly reparkEntry: ReturnType<typeof createRegistryPark>["reparkEntry"];
	readonly notifyAdmissionReview: ReturnType<typeof createRegistryPark>["notifyAdmissionReview"];
	readonly observeUnattendedRefusal: ReturnType<typeof createRegistryPark>["observeUnattendedRefusal"];
	readonly nextApprovalRequestId: ReturnType<typeof createRegistryPark>["nextApprovalRequestId"];
	readonly notifyPermissionRequired: ReturnType<typeof createRegistryPark>["notifyPermissionRequired"];
	readonly cancelParkedCallById: ReturnType<typeof createRegistryPark>["cancelParkedCallById"];
	readonly refreshHooksAfterGitControlWrite: ReturnType<typeof createRegistryPark>["refreshHooksAfterGitControlWrite"];
	readonly judgeParkedCall: ReturnType<typeof createRegistryPark>["judgeParkedCall"];
	readonly routeAsk: ReturnType<typeof createRegistryAsk>["routeAsk"];
	readonly judgeJobHostEffects: ReturnType<typeof createRegistryAsk>["judgeJobHostEffects"];
	readonly runSpec: ReturnType<typeof createRegistryRun>["runSpec"];
	readonly invokeAdmitted: ReturnType<typeof createRegistryRun>["invokeAdmitted"];
}
