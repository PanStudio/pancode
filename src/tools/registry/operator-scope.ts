// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	type MainSandboxPolicy,
	mainSandboxPolicy,
	readOnlyMainSandboxPolicy,
	readOnlyScratchDir,
} from "../../core/sandbox/main-session.js";
import type { HomeReadList, SandboxEnvPolicy, UnixSocketMode } from "../../core/sandbox/types.js";
import { type ToolName, ToolNames } from "../../core/tool-names.js";
import type { TurnConstraints } from "../../core/turn-constraints.js";
import type { ClassifierCall } from "../../domains/safety/action-classifier.js";
import { type AdmissionDisposition, evaluateAdmission } from "../../domains/safety/admission.js";
import type { SafetyDecision } from "../../domains/safety/contract.js";
import type { OperatorDefaultScope, OperatorYoloScope } from "../../domains/safety/policy-engine.js";
import { operatorOnlyAsk } from "../../domains/safety/safety-judge.js";
import { type AutonomyLevel, DEFAULT_AUTONOMY_LEVEL } from "../../lib/autonomy/autonomy.js";
import { effectiveScratchRoots } from "../../lib/scratch-roots/scratch-roots.js";
import type { ToolSpec } from "../tool-spec.js";
import { applyRegisteredToolClassification } from "./call-prep.js";
import type { HostEffectCall, RegistryDeps, ToolInvokeOptions, ToolRegistry } from "./contract.js";
import type { ContainedRoots, PendingJobEffectAsk, RegistryScope } from "./scope.js";

/** Why one job command would not run as its direct call: which command, and the admission reason. */
type JobCommandRefusal = { label: string; cause: string };

/** Each command of a job, judged as the direct bash call it stands for. */
interface JobCommandEvaluation {
	/** A command its direct call would block outright. */
	hard: JobCommandRefusal | null;
	/** A command whose direct call would wait for the operator, which a job never does. */
	soft: JobCommandRefusal | null;
	/** A command that owes the session's test-runner consent. */
	consent: (JobCommandRefusal & { decision: SafetyDecision }) | null;
	/** Asks only the safety judge may still admit. */
	judgeableAsks: PendingJobEffectAsk[];
	/** By effect index: the sandbox the direct call runs in, or null for none. */
	sandboxes: (ContainedRoots | null)[];
	/** By effect index: whether the command was admitted to run uncontained. */
	uncontainedAllowed: boolean[];
}

/** The operator's sandbox environment, socket, and home-read choices a contained main shell command carries. */
function shellSandboxScope(deps: RegistryDeps): {
	env?: SandboxEnvPolicy;
	unixSockets?: UnixSocketMode;
	homeReads?: HomeReadList;
} {
	const homeReads = deps.sandboxHomeReads?.();
	return {
		...(deps.sandboxEnv !== undefined ? { env: deps.sandboxEnv() } : {}),
		...(deps.sandboxUnixSockets !== undefined ? { unixSockets: deps.sandboxUnixSockets() } : {}),
		...(homeReads !== undefined ? { homeReads } : {}),
	};
}

/**
 * The operator's scopes for a registry's calls: the yolo, default and read-only scopes admission runs under,
 * host effects judged as their direct calls, and the sandbox policy a contained main shell command carries.
 */
export function createOperatorScopes(reg: RegistryScope) {
	const { deps, tools, shellEgress } = reg;
	// The operator's own yolo exists only on the main session's registry (#419).
	const operatorYoloScope = (level: AutonomyLevel): OperatorYoloScope | undefined =>
		level === "yolo" && (deps.principal ?? "main") === "main" && deps.scratchRoots !== undefined
			? { scratchRoots: deps.scratchRoots() }
			: undefined;
	// The operator's own default exists only there too, beside its containment.
	const operatorDefaultScope = (level: AutonomyLevel): OperatorDefaultScope | undefined =>
		level === "default" &&
		(deps.principal ?? "main") === "main" &&
		deps.scratchRoots !== undefined &&
		deps.containment !== undefined
			? { level: "default", scratchRoots: deps.scratchRoots(), ...deps.containment() }
			: undefined;
	// A read-only main session at either level: its shell calls run in the
	// read-only sandbox where one exists, and never under the operator's yolo.
	const operatorReadOnlyScope = (): OperatorDefaultScope | undefined => {
		if ((deps.principal ?? "main") !== "main" || deps.scratchRoots === undefined || deps.containment === undefined)
			return undefined;
		return {
			level: "default",
			scratchRoots: deps.scratchRoots(),
			sandbox: deps.containment().readOnlySandbox === true,
			snapshots: false,
			readOnly: true,
		};
	};
	const withOperatorScope = (
		level: AutonomyLevel,
		readOnly = false,
	): { operatorYolo?: OperatorYoloScope; operatorDefault?: OperatorDefaultScope } => {
		if (readOnly) {
			const operatorDefault = operatorReadOnlyScope();
			return operatorDefault === undefined ? {} : { operatorDefault };
		}
		const yolo = operatorYoloScope(level);
		if (yolo !== undefined) return { operatorYolo: yolo };
		const operatorDefault = operatorDefaultScope(level);
		return operatorDefault === undefined ? {} : { operatorDefault };
	};
	/**
	 * A host effect that declares `unsandboxed: true` (a scheduled job's argv)
	 * runs outside the sandbox: it is not a model's request to escape one. It is
	 * judged as the uncontained call it is, as on a host without a sandbox, so it
	 * earns no containment relief and raises no escape ask. A job whose
	 * uncontained command would ask is judged again contained, below.
	 */
	const hostEffectScope = (
		effectCall: ClassifierCall,
		level: AutonomyLevel,
	): { operatorYolo?: OperatorYoloScope; operatorDefault?: OperatorDefaultScope } => {
		const scope = withOperatorScope(level);
		if (effectCall.args?.unsandboxed !== true || scope.operatorDefault === undefined) return scope;
		return { operatorDefault: { ...scope.operatorDefault, sandbox: false } };
	};
	/**
	 * Each host effect is admitted exactly as its direct call would be, by the
	 * same evaluator, and never under a one-shot grant for the calling tool.
	 */
	const admitHostEffect = (
		effectCall: ClassifierCall,
		level: AutonomyLevel,
		scope: { operatorYolo?: OperatorYoloScope; operatorDefault?: OperatorDefaultScope },
		constraints?: TurnConstraints,
	): AdmissionDisposition => {
		const effectSpec = tools.get(effectCall.tool as ToolName);
		return evaluateAdmission({
			principal: deps.principal ?? "main",
			effects: [effectCall],
			safety: deps.safety,
			autonomy: level,
			...scope,
			...(deps.workerExecuteAutonomy !== undefined ? { workerExecuteAutonomy: deps.workerExecuteAutonomy } : {}),
			...(effectSpec !== undefined
				? { normalize: (raw: SafetyDecision) => applyRegisteredToolClassification(raw, effectSpec) }
				: {}),
			// A host check that runs a test runner owes the same session consent
			// its direct verify call would ask for.
			...(deps.sessionCodeConsent?.pending() === true ? { sessionCodeConsentPending: true } : {}),
			// A git command a job runs meets the hook drift check its direct call would.
			...((deps.principal ?? "main") === "main" && deps.hookDrift !== undefined ? { hookDrift: deps.hookDrift } : {}),
			...(constraints !== undefined ? { constraints: { turnConstraints: constraints } } : {}),
		});
	};
	/**
	 * The operator's scope a job command is admitted under. A command job takes no workspace snapshot before it runs,
	 * so a destructive command a snapshot could undo earns no relief from one.
	 */
	const jobEffectScope = (
		level: AutonomyLevel,
	): { operatorYolo?: OperatorYoloScope; operatorDefault?: OperatorDefaultScope } => {
		const scope = withOperatorScope(level);
		return scope.operatorDefault === undefined
			? scope
			: { operatorDefault: { ...scope.operatorDefault, snapshots: false } };
	};
	/**
	 * Run a job if the same command would run directly: each command is admitted as the bash call it stands for, with
	 * that call's containment, and rechecked at each occurrence. An ask only the safety judge may answer waits for it; any
	 * other ask refuses, because a command job never parks for an operator card.
	 */
	const evaluateJobCommands = (
		effects: ReadonlyArray<HostEffectCall>,
		level: AutonomyLevel,
		constraints?: TurnConstraints,
	): JobCommandEvaluation => {
		const evaluation: JobCommandEvaluation = {
			hard: null,
			soft: null,
			consent: null,
			judgeableAsks: [],
			sandboxes: [],
			uncontainedAllowed: [],
		};
		const main = (deps.principal ?? "main") === "main";
		for (const [index, effect] of effects.entries()) {
			const { unsandboxed: _uncontained, ...args } = effect.call.args ?? {};
			const directCall: ClassifierCall = { ...effect.call, args };
			const admission = admitHostEffect(directCall, level, jobEffectScope(level), constraints);
			if (
				admission.kind === "deny" ||
				(admission.kind === "ask" && admission.decision.classification.actionClass === "git_destructive")
			) {
				evaluation.hard = { label: effect.label, cause: admission.reason };
				break;
			}
			const sandbox = admission.decision.policy?.shellSandbox ?? null;
			evaluation.sandboxes[index] = sandbox;
			if (admission.kind === "allow") {
				evaluation.uncontainedAllowed[index] = sandbox === null;
				continue;
			}
			evaluation.uncontainedAllowed[index] = false;
			if (admission.source === "session-consent") {
				evaluation.consent ??= { label: effect.label, cause: admission.reason, decision: admission.decision };
			} else if (
				deps.safetyJudge !== undefined &&
				main &&
				level === "default" &&
				operatorOnlyAsk({
					tool: directCall.tool,
					args: directCall.args,
					decision: admission.decision,
					...(admission.source !== undefined ? { source: admission.source } : {}),
					approvalAuthority: admission.approvalAuthority,
				}) === null
			) {
				evaluation.judgeableAsks.push({ index, label: effect.label, directCall, admission });
			} else evaluation.soft ??= { label: effect.label, cause: admission.reason };
		}
		return evaluation;
	};
	/** The host's check of a command job's effects, by the evaluation the registry admits the job call with. */
	const admitJobCommands: NonNullable<ToolRegistry["admitJobCommands"]> = (effects, constraints, launchContained) => {
		const evaluation = evaluateJobCommands(effects, deps.autonomy?.() ?? DEFAULT_AUTONOMY_LEVEL, constraints);
		const refused = evaluation.hard ?? evaluation.soft ?? evaluation.consent;
		if (refused !== null)
			return { kind: "deny", reason: `${refused.label} would not be admitted as a direct call (${refused.cause})` };
		if (launchContained !== undefined) {
			for (const [index, sandbox] of evaluation.sandboxes.entries()) {
				if (sandbox !== null && launchContained[index] !== true) {
					const label = effects[index]?.label ?? "scheduled command";
					return {
						kind: "deny",
						reason: `${label} now requires the sandbox, and this launch was prepared without it`,
					};
				}
			}
		}
		const pending = evaluation.judgeableAsks[0];
		return pending !== undefined ? { kind: "needs_judge", reason: pending.admission.reason } : { kind: "allow" };
	};
	/**
	 * Whether a job's commands, as the exact arguments that execute, would be
	 * refused uncontained, so they may run only in the sandbox admission put on
	 * the decision. A session-consent ask is not counted: approving it admits the
	 * uncontained command.
	 */
	const jobNeedsContainment = (spec: ToolSpec, call: ClassifierCall): boolean => {
		if (call.tool !== ToolNames.Job) return false;
		const level = deps.autonomy?.() ?? DEFAULT_AUTONOMY_LEVEL;
		for (const effect of spec.hostEffectCalls?.(call.args ?? {}) ?? []) {
			const admission = admitHostEffect(effect.call, level, hostEffectScope(effect.call, level));
			if (admission.kind === "deny" || (admission.kind === "ask" && admission.source !== "session-consent")) return true;
		}
		return false;
	};
	const shellSandboxPolicy = (
		roots: { workspace: string; scratchRoots: ReadonlyArray<string>; readOnly?: true },
		options: ToolInvokeOptions | undefined,
		sourceCall?: ClassifierCall,
	): MainSandboxPolicy => {
		const scope = { workspace: roots.workspace, scratchRoots: roots.scratchRoots, ...shellSandboxScope(deps) };
		return shellEgress.apply(
			roots.readOnly === true
				? readOnlyMainSandboxPolicy({
						...scope,
						scratchDir: readOnlyScratchDir(options?.sessionId ?? deps.currentSessionId?.()),
					})
				: mainSandboxPolicy(scope),
			options,
			sourceCall,
		);
	};
	const paneCommandSandboxPolicy = (
		workspace: string,
		options?: { readOnly?: boolean },
	): MainSandboxPolicy | { refused: string } => {
		const state = deps.sandboxState?.();
		if (state?.mode === "off") {
			return { refused: "command panes require the OS sandbox (safety.sandbox is off)" };
		}
		const readOnly = deps.readOnly === true || options?.readOnly === true;
		const containment = deps.containment?.();
		const hasSandbox = readOnly ? containment?.readOnlySandbox === true : containment?.sandbox === true;
		if (!hasSandbox) {
			return { refused: "command panes require the OS sandbox, which is not available on this host" };
		}
		return shellSandboxPolicy(
			{
				workspace,
				scratchRoots: effectiveScratchRoots(deps.scratchRoots?.() ?? [], workspace),
				...(readOnly ? { readOnly: true as const } : {}),
			},
			undefined,
		);
	};
	/**
	 * True yolo for this registry's calls (#407): the operator's session at
	 * yolo, or a worker whose permit inherited it. Admission decides the net;
	 * this tells the information-flow gate, which runs past admission, that its
	 * refusals do not hold either.
	 */
	const trueYolo = (): boolean =>
		(deps.principal ?? "main") === "worker"
			? deps.workerExecuteAutonomy === "yolo"
			: operatorYoloScope(deps.autonomy?.() ?? DEFAULT_AUTONOMY_LEVEL) !== undefined;
	return {
		operatorYoloScope,
		withOperatorScope,
		hostEffectScope,
		admitHostEffect,
		evaluateJobCommands,
		admitJobCommands,
		jobNeedsContainment,
		shellSandboxPolicy,
		paneCommandSandboxPolicy,
		trueYolo,
	};
}
