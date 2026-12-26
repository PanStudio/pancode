// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ToolName } from "../core/tool-names.js";
import { ToolNames } from "../core/tool-names.js";
import { toolSpecPlacement } from "../core/tool-surface.js";
import { SHELL_EGRESS_RULE_ID } from "../core/views/approval-words.js";
import type { MiddlewareEffect, MiddlewareHookInput } from "../domains/middleware/types.js";
import type { ClassifierCall } from "../domains/safety/action-classifier.js";
import type { SafetyDecision } from "../domains/safety/contract.js";
import {
	createReadFanOutBudget,
	joinReadFanOut,
	malformedReadPathsCall,
	READ_PATHS_MIN_SLICE_BYTES,
	type ReadFanOutEntry,
	readFanOut,
	readFanOutCapBytes,
	readFanOutText,
} from "./read-fan-out.js";
import { createRegistryAdmission } from "./registry/admission.js";
import { createRegistryAsk } from "./registry/ask.js";
import { createRegistryAttempts } from "./registry/attempts.js";
import type {
	AdmissionReviewEvent,
	PermissionRequiredMeta,
	RegistryDeps,
	ToolBoundaryReminder,
	ToolInvokeOptions,
	ToolRegistry,
} from "./registry/contract.js";
import { createRegistryDenials } from "./registry/denials.js";
import { createFlowGates } from "./registry/flow.js";
import { createRegistryHooks } from "./registry/hooks.js";
import { withRegistryScope } from "./registry/nested-calls.js";
import { createShellEgress, type OperatorAskQueue } from "./registry/operator-asks.js";
import { createOperatorScopes } from "./registry/operator-scope.js";
import { createRegistryPark } from "./registry/park.js";
import { createRegistryResume } from "./registry/resume.js";
import { createRegistryRun } from "./registry/run.js";
import type { JobEffectPlan, ParkedCall, RegistryScope } from "./registry/scope.js";
import { createSnapshotGate } from "./registry/snapshot.js";
import type { ToolSpec } from "./tool-spec.js";

/**
 * Tool registry. Admission point for every tool call. Delegates classification
 * and policy decisions to the safety domain, parks one-shot confirmation asks,
 * and runs admitted tool bodies. Never throws on safety rejections; the caller
 * surfaces the rejection message back to the model.
 */

export function createRegistry(deps: RegistryDeps): ToolRegistry {
	const tools = new Map<ToolName, ToolSpec>();
	/**
	 * The before_tool effects of a call a hook parked for approval, keyed by the
	 * options object the registry made for its park or its approved run, so the
	 * call runs on what its hooks decided without running them again. Private:
	 * no caller-built options object can be in it.
	 */
	const hookSettled = new WeakMap<ToolInvokeOptions, ReadonlyArray<MiddlewareEffect>>();
	/** The per-command plan of each job decision this registry admitted; private, so no caller can forge one. */
	const jobEffectPlans = new WeakMap<SafetyDecision, JobEffectPlan>();
	const parked: ParkedCall[] = [];
	const permissionListeners = new Set<
		(call: ClassifierCall, decision: SafetyDecision, meta: PermissionRequiredMeta) => void
	>();
	const askQueue: OperatorAskQueue = {
		parked,
		cardsRendered: () => permissionListeners.size > 0,
		nextRequestId: () => nextApprovalRequestId(),
		cancel: (requestId, reason) => cancelParkedCallById(requestId, reason),
		record: (call, decision, disposition, overrides) => recordRegistryDisposition(call, decision, disposition, overrides),
		notify: (call, decision, meta) => notifyPermissionRequired(call, decision, meta),
	};
	const shellEgress = createShellEgress(deps, askQueue);
	const admissionReviewListeners = new Set<(event: AdmissionReviewEvent) => void>();
	const bodyStartListeners = new Set<(toolCallId: string) => void>();
	const boundaryReminderListeners = new Set<
		(reminders: ReadonlyArray<ToolBoundaryReminder>, input: MiddlewareHookInput) => void
	>();
	const reg: RegistryScope = {
		deps,
		tools,
		hookSettled,
		jobEffectPlans,
		parked,
		permissionListeners,
		askQueue,
		shellEgress,
		admissionReviewListeners,
		bodyStartListeners,
		boundaryReminderListeners,

		get operatorYoloScope() {
			return operatorYoloScope;
		},
		get withOperatorScope() {
			return withOperatorScope;
		},
		get hostEffectScope() {
			return hostEffectScope;
		},
		get admitHostEffect() {
			return admitHostEffect;
		},
		get evaluateJobCommands() {
			return evaluateJobCommands;
		},
		get jobNeedsContainment() {
			return jobNeedsContainment;
		},
		get shellSandboxPolicy() {
			return shellSandboxPolicy;
		},
		get trueYolo() {
			return trueYolo;
		},

		get outboundFlowViolation() {
			return outboundFlowViolation;
		},
		get fileTargetFlowViolation() {
			return fileTargetFlowViolation;
		},
		get sourceAdmissionRefusal() {
			return sourceAdmissionRefusal;
		},

		get snapshotBeforeBody() {
			return snapshotBeforeBody;
		},

		get recordRegistryDisposition() {
			return recordRegistryDisposition;
		},
		get observeBlockedAttempt() {
			return observeBlockedAttempt;
		},
		get observeRejectedAttempt() {
			return observeRejectedAttempt;
		},
		get guardOverrideForRejectedAttempt() {
			return guardOverrideForRejectedAttempt;
		},
		get guardBlocked() {
			return guardBlocked;
		},
		get runToolHook() {
			return runToolHook;
		},

		get withDenial() {
			return withDenial;
		},
		get parkDenial() {
			return parkDenial;
		},
		get escapeAnswerable() {
			return escapeAnswerable;
		},
		get firstEscapeRefusal() {
			return firstEscapeRefusal;
		},
		get deniedCalls() {
			return deniedCalls;
		},
		get invokeAdmitted() {
			return invokeAdmitted;
		},

		get hookApprovalOutcome() {
			return hookApprovalOutcome;
		},
		get admitRewrite() {
			return admitRewrite;
		},
		get judgeRewrite() {
			return judgeRewrite;
		},
		get runAwaitedToolHook() {
			return runAwaitedToolHook;
		},
		get admit() {
			return admit;
		},

		get approvalRailOf() {
			return approvalRailOf;
		},
		get cleanupParkedEntry() {
			return cleanupParkedEntry;
		},
		get reparkEntry() {
			return reparkEntry;
		},
		get notifyAdmissionReview() {
			return notifyAdmissionReview;
		},
		get observeUnattendedRefusal() {
			return observeUnattendedRefusal;
		},
		get nextApprovalRequestId() {
			return nextApprovalRequestId;
		},
		get notifyPermissionRequired() {
			return notifyPermissionRequired;
		},
		get cancelParkedCallById() {
			return cancelParkedCallById;
		},
		get refreshHooksAfterGitControlWrite() {
			return refreshHooksAfterGitControlWrite;
		},
		get judgeParkedCall() {
			return judgeParkedCall;
		},

		get routeAsk() {
			return routeAsk;
		},
		get judgeJobHostEffects() {
			return judgeJobHostEffects;
		},
		get runSpec() {
			return runSpec;
		},
	};
	const {
		operatorYoloScope,
		withOperatorScope,
		hostEffectScope,
		admitHostEffect,
		evaluateJobCommands,
		admitJobCommands,
		jobNeedsContainment,
		shellSandboxPolicy,
		trueYolo,
	} = createOperatorScopes(reg);

	const {
		approvalRailOf,
		cleanupParkedEntry,
		resolveParkedAsBlocked,
		reparkEntry,
		notifyAdmissionReview,
		observeUnattendedRefusal,
		nextApprovalRequestId,
		notifyPermissionRequired,
		cancelParkedCallById,
		refreshHooksAfterGitControlWrite,
		judgeParkedCall,
		requestReadRootApproval,
	} = createRegistryPark(reg);

	const { outboundFlowViolation, fileTargetFlowViolation, sourceAdmissionRefusal } = createFlowGates(reg);

	const { snapshotBeforeBody, prepareSnapshot } = createSnapshotGate(reg);

	const { runSpec, invokeAdmitted } = createRegistryRun(reg);

	const { hookApprovalOutcome, runToolHook, admitRewrite, judgeRewrite, runAwaitedToolHook } = createRegistryHooks(reg);

	const { evaluateCallAdmission, admit, deniedVerdict } = createRegistryAdmission(reg);

	const { withDenial, parkDenial, escapeAnswerable, firstEscapeRefusal, deniedCalls, invokeSingle } =
		createRegistryDenials(reg);

	const {
		recordRegistryDisposition,
		observeBlockedAttempt,
		observeRejectedAttempt,
		guardOverrideForRejectedAttempt,
		guardBlocked,
		refusedCallBlock,
	} = createRegistryAttempts(reg);

	const { routeAsk, judgeJobHostEffects } = createRegistryAsk(reg);

	const { resumeParkedCalls, declineSeparateGitDir } = createRegistryResume(reg);

	return {
		register(spec) {
			tools.set(spec.name, spec);
		},
		unregister(name) {
			tools.delete(name);
		},
		listAll: () => Array.from(tools.values()),
		get: (name) => tools.get(name),
		listRegistered: () =>
			Array.from(tools.values())
				.filter((spec) => toolSpecPlacement(spec) === "direct")
				.map((spec) => spec.name),
		listVisible: () => Array.from(tools.values()).filter((spec) => toolSpecPlacement(spec) === "direct"),
		listGateway: () => Array.from(tools.values()).filter((spec) => toolSpecPlacement(spec) === "gateway"),
		readOnlyRefusal(call, options) {
			return withRegistryScope(options, () => {
				const spec = tools.get(call.tool as ToolName);
				if (spec === undefined) return null;
				const { admission } = evaluateCallAdmission(call, spec, undefined, options);
				if (admission.kind !== "deny" || admission.code !== "read_only") return null;
				return deniedVerdict(call, admission, options?.turnConstraints);
			});
		},
		expectWrite(call, options) {
			const spec = tools.get(call.tool as ToolName);
			const { foresee } = deps.safety;
			if (spec?.baseActionClass !== "write" || foresee === undefined) return;
			withRegistryScope(options, () => {
				const safety = { ...deps.safety, evaluate: foresee };
				const { admission } = evaluateCallAdmission(call, spec, undefined, options, safety);
				if (admission.kind === "allow") prepareSnapshot(call, admission.decision, options);
			});
		},
		refusedCallBlock,
		async invoke(call, options) {
			// A multi-path read is N single-path reads: each takes the single-call entry, so admission, the safety
			// policy, denial memory, hooks and the observation pool all see one path per call, as they always have.
			if (call.tool !== ToolNames.Read) return invokeSingle(call, options);
			// A malformed `paths` never travels on: admission and the loop middleware see a read with no path.
			const malformed = malformedReadPathsCall(call.args);
			if (malformed !== null) return invokeSingle({ tool: ToolNames.Read, args: malformed }, options);
			const fanOut = readFanOut(call.args);
			if (fanOut === null) return invokeSingle(call, options);
			const cap = readFanOutCapBytes();
			const budget = createReadFanOutBudget(fanOut.paths, cap);
			const batched = { ...options, batchSize: Math.max(options?.batchSize ?? 1, fanOut.paths.length) };
			const reads: ReadFanOutEntry[] = [];
			for (const path of fanOut.paths) {
				const room = budget.open(path);
				const verdict =
					(reads.length > 0 && room < READ_PATHS_MIN_SLICE_BYTES) || options?.signal?.aborted === true
						? null
						: await invokeSingle(
								{ tool: ToolNames.Read, args: { ...fanOut.shared, path } },
								{ ...batched, readCapBytes: Math.max(room, READ_PATHS_MIN_SLICE_BYTES) },
							);
				reads.push({ path, verdict, text: budget.settle(readFanOutText(verdict)) });
			}
			return joinReadFanOut(reads, cap);
		},
		requestReadRootApproval,
		hasParkedCalls: () => parked.length > 0,
		parkedCount: () => parked.length,
		renotifyHead() {
			const next = parked[0];
			if (next) notifyPermissionRequired(next.call, next.decision, next.meta);
		},
		resumeParkedCalls,
		forgetRefusals() {
			deniedCalls.clear();
		},
		admitJobCommands,
		cancelParkedCall(requestId, reason, cancelOptions) {
			const refused = cancelOptions?.denied === true && cancelOptions.unattended !== true;
			if (refused && declineSeparateGitDir(requestId)) return true;
			return cancelParkedCallById(requestId, reason, cancelOptions);
		},
		cancelParkedCalls(reason, cancelOptions) {
			if (parked.length === 0) return;
			const turnId = cancelOptions?.turnId;
			const unaskedEgress = cancelOptions?.unaskedEgress === true;
			if (turnId === undefined && !unaskedEgress) {
				const pending = parked.splice(0, parked.length);
				for (const entry of pending) {
					resolveParkedAsBlocked(entry, reason, cancelOptions);
				}
				return;
			}
			const previousHead = parked[0];
			const matching: ParkedCall[] = [];
			const remaining: ParkedCall[] = [];
			for (const entry of parked) {
				const matchTurn = turnId === undefined || entry.meta.turnId === turnId;
				const matchKind =
					!unaskedEgress || (entry.decision.kind === "ask" && entry.decision.confirmationRuleId === SHELL_EGRESS_RULE_ID);
				if (matchTurn && matchKind) matching.push(entry);
				else remaining.push(entry);
			}
			if (matching.length === 0) return;
			parked.splice(0, parked.length, ...remaining);
			for (const entry of matching) {
				resolveParkedAsBlocked(entry, reason, cancelOptions);
			}
			const next = parked[0];
			if (next !== undefined && next !== previousHead) {
				notifyPermissionRequired(next.call, next.decision, next.meta);
			}
		},
		isParked: (requestId) => parked.some((entry) => entry.meta.requestId === requestId),
		onPermissionRequired(listener) {
			permissionListeners.add(listener);
			return () => {
				permissionListeners.delete(listener);
			};
		},
		onAdmissionReview(listener) {
			admissionReviewListeners.add(listener);
			return () => {
				admissionReviewListeners.delete(listener);
			};
		},
		onToolBodyStart(listener) {
			bodyStartListeners.add(listener);
			return () => {
				bodyStartListeners.delete(listener);
			};
		},
		onToolBoundaryReminders(listener) {
			boundaryReminderListeners.add(listener);
			return () => {
				boundaryReminderListeners.delete(listener);
			};
		},
	};
}
