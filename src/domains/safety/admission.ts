// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { isAbsolute, resolve } from "node:path";
import { separateGitDir, separateGitDirText } from "../../core/sandbox/worktree-git.js";
import type { PendingSkillToolPolicy, SkillToolSurfaceViolation } from "../../core/skill-activation.js";
import { evaluateSkillToolSurface } from "../../core/skill-activation.js";
import { ToolNames } from "../../core/tool-names.js";
import type { TurnConstraints } from "../../core/turn-constraints.js";
import { turnAllowsTool } from "../../core/turn-constraints.js";
import {
	OTHER_COMPUTER_RULE_ID,
	SESSION_CODE_CONSENT_RULE_ID,
	TERMINAL_SURFACE_RULE_ID,
} from "../../core/views/approval-words.js";
import type { AutonomyExposure, AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import { autonomyAskRejection, DEFAULT_AUTONOMY_LEVEL, mapAutonomy } from "../../lib/autonomy/autonomy.js";
import { resolveVerifyCall } from "../../tools/verify/resolve.js";
import { prepareVerifyArguments } from "../../tools/verify/surface.js";
import { isTaskGateCall } from "../../tools/verify/task-gates.js";
import type { ActionClass, ClassifierCall } from "./action-classifier.js";
import { STEER_CANCEL_REASON } from "./action-classifier.js";
import { autonomyCallInputs } from "./autonomy-inputs.js";
import {
	GIT_CONTROL_FILE_RULE_ID,
	gitControlFileReason,
	SCRATCH_DISPOSABLE_REASON_CODE,
	SNAPSHOT_RECOVERABLE_REASON_CODE,
	STARTUP_PATH_RULE_ID,
} from "./containment.js";
import type { SafetyContract, SafetyDecision } from "./contract.js";
import { CONFIRMED_POSTURE, MAIN_GRANT_POSTURE } from "./contract.js";
import { classifyBashGit } from "./git-policy.js";
import {
	commandInvokesGit,
	GIT_HOOKS_CHANGED_RULE_ID,
	type GitHookDriftGuard,
	type GitHookDriftReport,
	runsGitHooksOutsideSandbox,
	SEPARATE_GIT_DIR_RULE_ID,
} from "./hook-drift.js";
import type { OperatorDefaultScope, OperatorYoloScope } from "./policy-engine.js";
import { isSettingsConfirmationRule } from "./routing-settings.js";
import { asksToLeaveSandbox } from "./sandbox-escape.js";
import type { WorkerGitAllowance } from "./worker-permit.js";

/**
 * The one admission evaluator (Codex review, "One shared admission
 * evaluator"). Native registry admission, the Claude SDK bridge and the ACP
 * mediator all decide a call here; each adapter only translates its transport
 * into an {@link AdmissionInput} and its answer back out. Parking, prompting,
 * audit rows and wire events stay in the adapters.
 *
 * Evaluation order, each step dominating every later one:
 *   1. the safety net over every effect: any hard block wins;
 *   2. hard permit limits: read-only, tool scope, skill surface, git_destructive;
 *   3. confirmation obligations the net or the tool raises;
 *   4. autonomy (main, with an attended session's test-runner consent) or the
 *      worker's standing allowance, Git included;
 *   5. a matching authorization, which clears only what it is allowed to clear.
 *
 * True yolo (#407) stops after step 2: its net holds only the floor,
 * operator-authored rules and the run's ceilings, so steps 3 to 5 never ask.
 *
 * The operator's own default (Phase 2c) runs every step, with three changes:
 * a contained call (its decision carries `shellSandbox`) is admitted by
 * autonomy whatever its command recognition and owes no test-runner consent;
 * a lone discard or delete a workspace snapshot undoes runs; and any other
 * destructive git asks instead of being refused, so the safety judge decides
 * it.
 */

export type AdmissionPrincipal = "main" | "worker";

/** Hard limits the run carries, independent of autonomy. */
interface AdmissionConstraints {
	/** Dispatch-owned read-only restriction. */
	readOnly?: boolean;
	/** Host-owned task scope. */
	turnConstraints?: TurnConstraints;
	/** The tool surface this run was admitted to, when narrower than the adapter's inventory. */
	allowedTools?: ReadonlyArray<string> | ReadonlySet<string>;
	/** Skill-declared tool narrowing armed for this session or run. */
	pendingSkillPolicy?: PendingSkillToolPolicy;
}

/**
 * Who may discharge an ask. Every safety-net rail and tool confirmation is
 * `operator`: only a person clears it. Only a worker's autonomy ask is `main`,
 * which means the main agent may answer it through the grant broker
 * (Phase D); the operator can always answer it too.
 */
export type ApprovalAuthority = "main" | "operator";

/**
 * A structured one-shot authorization for exactly one parked call. The issuer
 * is checked here, never inferred from free-form provenance text: a `main`
 * authorization evaluates the net without the operator `confirmed` posture, so
 * it cannot clear an operator rail.
 */
export interface AdmissionAuthorization {
	issuer: ApprovalAuthority;
	/** Action class the approver saw; a different class is not covered. */
	actionClass: ActionClass;
}

interface AdmissionInput {
	principal: AdmissionPrincipal;
	/**
	 * Executable effects of the call, each judged as the direct call it stands
	 * for. Must be non-empty: a call with no evaluable effect fails closed.
	 */
	effects: ReadonlyArray<ClassifierCall>;
	/**
	 * The public capability, when the effects are a trusted projection of it.
	 * Its own hard blocks and confirmation rails apply; autonomy maps the
	 * effects, which is what actually runs.
	 */
	capability?: ClassifierCall;
	/**
	 * Explicit execution cwd for command effects that do not name one. Never
	 * derived from the evaluating process; absent means the policy engine's own
	 * bound cwd.
	 */
	cwd?: string;
	safety: Pick<SafetyContract, "evaluate"> & Partial<Pick<SafetyContract, "policy">>;
	/** Operator autonomy. Read for the main principal only; workers never inherit it. */
	autonomy?: AutonomyLevel;
	/**
	 * The main session's own yolo (#407, #419). Only the session's registry
	 * passes it, and it reaches the net only for the main principal at yolo,
	 * where it makes admission true yolo: nothing asks, and only the floor,
	 * operator-authored rules and the run's ceilings refuse. Scheduled `main`
	 * jobs and `main_turn` deliveries are turns of the operator's own session
	 * through that registry, so they get it. A worker grant and a scheduled
	 * command job are judged as main without it and keep the rails.
	 */
	operatorYolo?: OperatorYoloScope;
	/**
	 * The main session's own default (Phase 2c). Only the session's registry
	 * passes it, beside its containment, and it reaches the net only for the
	 * main principal at default: the floor blocks first, contained shell calls
	 * run without the asks their command text would raise, damage control a
	 * snapshot undoes runs, and every other former damage-control block asks.
	 * Workers, grants and scheduled command jobs are judged without it.
	 */
	operatorDefault?: OperatorDefaultScope;
	/**
	 * A worker's shell commands run in an OS sandbox that confines its writes
	 * (bubblewrap, no writable root under a read-only permit), so a read-only
	 * run admits them. Host-owned; the main session uses `operatorDefault`.
	 */
	readOnlyShellConfined?: boolean;
	/** True when a worker's shell commands run in an OS sandbox that confines writes. */
	workerShellConfined?: boolean;
	/**
	 * The operator's yolo, bound by the host permit for every action class
	 * (#407) and independent of model fields. The permit field keeps its
	 * historical name `executeAutonomy`. A worker under it is admitted the true
	 * yolo way, still bounded by its dispatch scope (read-only, tool scope,
	 * write roots), its OS sandbox and the floor.
	 */
	workerExecuteAutonomy?: "yolo";
	constraints?: AdmissionConstraints;
	/** A tool-level confirmation rail required at every autonomy level. */
	confirmationRuleId?: string;
	/** What the confirmation rail tells the operator and a denied model; absent uses the generic confirmation wording. */
	confirmationText?: {
		detail: string;
		hints: ReadonlyArray<string>;
		mcpSkill?: { skill: string; server: string; digest: string };
	};
	authorization?: AdmissionAuthorization;
	/** Adapter translation of each net decision (a registered tool's base action class). */
	normalize?: (decision: SafetyDecision) => SafetyDecision;
	/** Autonomy inputs a tool declares for itself: ask_user exposure, plan-scale dispatch. */
	autonomyExtra?: { exposure?: AutonomyExposure; dispatchPlanScale?: boolean };
	/**
	 * Main principal at default only. True while the operator of an attended
	 * session has not consented to test runners, so a net-tagged test runner
	 * asks once instead of running. A headless run never sets it.
	 */
	sessionCodeConsentPending?: boolean;
	/**
	 * The main session's git hook drift guard, read only under the operator's
	 * own default. Before a call that can run a git hook outside the sandbox,
	 * a hook file added or changed since the operator's baseline makes the
	 * call an operator-only ask, however the file got there.
	 */
	hookDrift?: Pick<GitHookDriftGuard, "check">;
	/** Whether a person can answer now. Without one, a separate git dir stays read-only and the write hint says why. */
	operatorAnswers?: boolean;
	/**
	 * The worker's Git context (Phase C). Read for the worker principal only;
	 * absent means the permit's allowance is `inspect` and no task worktree is
	 * attested, so every Git mutation asks.
	 */
	git?: AdmissionGitContext;
}

/** Result of re-attesting a task worktree for one call. */
type TaskWorktreeAttestation = { ok: true } | { ok: false; detail: string };

/**
 * What the worker's standing Git allowance needs to know at call time. The
 * callbacks read the repository, so admission stays pure apart from them and
 * the policy engine's audit.
 */
export interface AdmissionGitContext {
	/** The permit's standing Git allowance. */
	allowance: WorkerGitAllowance;
	/**
	 * True when the permit's tools already execute arbitrary code (bash,
	 * run_script), so a repository hook adds no authority the worker lacks.
	 */
	executePermitted: boolean;
	/** Absolute run cwd for a command effect that names none. */
	cwd: string;
	/**
	 * Whether the hooks directory a Git mutation in `cwd` would run resolves
	 * inside that working tree, where the worker can author it. Unresolvable
	 * counts as inside.
	 */
	hooksInsideWorkingTree(cwd: string): boolean;
	/** The task worktree this run owns; absent when the run works in a shared checkout. */
	taskWorktree?: {
		/** Host-resolved metadata writes used only by the typed Git execution seam. */
		typedGitWritablePaths?: ReadonlyArray<string>;
		/** Re-checks ownership, the common Git directory and HEAD on the task branch for a command run in `cwd`. */
		attest(cwd: string): TaskWorktreeAttestation;
		/**
		 * Whether a package manifest or package-manager config (`package.json`,
		 * `.npmrc`, `pnpm-workspace.yaml`, at any depth) differs from the task
		 * base. Absent counts as changed.
		 */
		manifestsChanged?(): boolean;
	};
}

type AdmissionDenyCode =
	| "safety_net"
	| "context"
	| "no_effects"
	| "read_only"
	| "tool_scope"
	| "skills_disabled"
	| "skill_surface"
	| "git_destructive"
	| "task_gate";

export type AdmissionAskSource =
	| "safety-net"
	| "tool-confirmation"
	| "autonomy"
	| "git-policy"
	| "session-consent"
	/** A before_tool hook's `request_approval`, raised past admission. */
	| "hook";

export type AdmissionDisposition =
	| {
			kind: "allow";
			/** The net decision of the call that runs. */
			decision: SafetyDecision;
			/** True when a matching authorization, not policy, admitted the call. */
			authorized: boolean;
	  }
	| {
			kind: "deny";
			code: AdmissionDenyCode;
			reason: string;
			/** Hard denials never park and no authorization clears them. */
			hard: true;
			/** The net decision the denial was judged against. */
			decision: SafetyDecision;
			skillViolation?: SkillToolSurfaceViolation;
	  }
	| {
			kind: "ask";
			source: AdmissionAskSource;
			approvalAuthority: ApprovalAuthority;
			reason: string;
			/** The parked decision: the net rail, or an autonomy ask naming the level. */
			decision: SafetyDecision;
			/** The net decision behind an autonomy ask. */
			netDecision: SafetyDecision;
			level: AutonomyLevel;
			exposure: AutonomyExposure;
			readOutsideWorkspace: boolean;
			/** The drift a `git-hooks-changed` ask showed; the operator's allow accepts exactly these files. */
			hookDrift?: GitHookDriftReport;
	  };

/**
 * The scope a worker inherits with the operator's yolo (#407): no scratch
 * roots of its own, because its dispatch scope and its OS sandbox already
 * bound where it writes.
 */
const WORKER_YOLO_SCOPE: OperatorYoloScope = Object.freeze({
	scratchRoots: [],
	worker: true,
});

/** Classes a contained call is admitted at by autonomy default; the sandbox stands in for their asks. */
const CONTAINED_CLASSES: ReadonlySet<ActionClass> = new Set<ActionClass>(["execute", "system_modify", "destructive"]);

function deny(
	code: AdmissionDenyCode,
	reason: string,
	decision: SafetyDecision,
	extra: { skillViolation?: SkillToolSurfaceViolation } = {},
): AdmissionDisposition {
	return { kind: "deny", code, reason, hard: true, decision, ...extra };
}

function syntheticBlock(reason: string): SafetyDecision {
	return {
		kind: "block",
		classification: { actionClass: "unknown", reasons: [reason] },
		rejection: { short: reason, detail: reason, hints: [] },
	};
}

function withCwd(call: ClassifierCall, cwd: string | undefined): ClassifierCall {
	if (cwd === undefined || call.tool !== ToolNames.Bash) return call;
	const args = call.args ?? {};
	if (typeof args.cwd === "string" && args.cwd.length > 0) return call;
	return { ...call, args: { ...args, cwd } };
}

/**
 * What a read-only run admits: a read, a shell command or verify check that
 * runs where it can change no user file, a dispatch, whose workers inherit
 * the run's read-only constraint, or a steer cancel, which stops a worker and
 * writes nothing (the steer tool refuses a run this session did not dispatch).
 * For the main session the shell's place is
 * the read-only sandbox its admission chose; for a worker, the OS sandbox its
 * spawn confines writes with, which every verify check's command runs under.
 */
function readOnlyEffect(call: ClassifierCall, decision: SafetyDecision, workerConfined: boolean): boolean {
	// Only listing surfaces is read-only; opening a peer Panos or mutating tabs escapes a read-only run.
	if (call.tool === ToolNames.Terminal && call.args?.action !== "list") return false;
	const actionClass = decision.classification.actionClass;
	if (actionClass === "read") return true;
	if (actionClass === "git_destructive") return false;
	if (call.tool === ToolNames.Dispatch && actionClass === "dispatch") return true;
	if (
		call.tool === ToolNames.Steer &&
		actionClass === "dispatch" &&
		decision.classification.reasons.includes(STEER_CANCEL_REASON)
	) {
		return true;
	}
	if (decision.policy?.shellSandbox?.readOnly === true) return true;
	return (
		workerConfined &&
		(call.tool === ToolNames.Bash || call.tool === ToolNames.RunScript || call.tool === ToolNames.Verify) &&
		call.args?.unsandboxed !== true
	);
}

/**
 * A project's own check, run as a bare package script or test runner with plain
 * path arguments on one line: only spaces and tabs separate words, so a line
 * break cannot start a second command, and nothing after `--` may be an option.
 */
const WORKER_CHECK_COMMAND =
	/^(?:TMPDIR=[\w./-]+[ \t]+)?(?:pnpm|npm)[ \t]+(?:run[ \t]+)?(?:test|lint|check|typecheck|build)(?::[\w.-]+)?(?:[ \t]+--(?:[ \t]+[\w=./:][\w=./:-]*)+)?$/u;
const WORKER_CHECK_ID = /^(?:test|lint|check|typecheck|build)(?::[\w.-]+)?$/u;
/** A path-like argument; one that begins with `-` is an option (`--import`, `--require`, `--config`, `--prefix`) and is refused. */
const WORKER_CHECK_ARG = /^[\w=./:][\w=./:-]*$/u;
/**
 * A read-only verifier's argument: a plain one, or a single-token numeric option such as `--test-timeout=120000` (324).
 * A debugger port (`--inspect*`, `--debug*`) and every other option shape stay refused.
 */
const READ_ONLY_VERIFY_ARG = /^(?:[\w=./:][\w=./:-]*|--(?!inspect|debug)[a-z][\w-]*=\d+)$/u;

/**
 * A worker's bash call whose `system_modify` classification comes solely from `bash-cd-outside-workspace:`
 * reasons and runs inside the worker's write-confining OS sandbox is admitted like a main-session contained call
 * (item 75 reopened). Any unsandboxed call or any other `system_modify` reason still cards.
 */
function workerSandboxContainedCdOnly(
	effect: ClassifierCall,
	decision: SafetyDecision,
	input: AdmissionInput,
): boolean {
	if (input.workerShellConfined !== true && input.readOnlyShellConfined !== true) return false;
	if (effect.tool !== ToolNames.Bash || effect.args?.unsandboxed === true) return false;
	if (decision.classification.actionClass !== "system_modify") return false;
	const reasons = decision.classification.reasons;
	return reasons.length > 0 && reasons.every((reason) => reason.startsWith("bash-cd-outside-workspace:"));
}

function hasPlainVerifyArgs(args: Record<string, unknown>, argPattern = WORKER_CHECK_ARG): boolean {
	return (
		(args.unsandboxed === undefined || args.unsandboxed === false) &&
		args.path === undefined &&
		args.browser === undefined &&
		(args.args === undefined ||
			(Array.isArray(args.args) && args.args.every((a) => typeof a === "string" && argPattern.test(a))))
	);
}

/**
 * A dispatched worker's focused check inside the task worktree it owns is its
 * own authority: it runs the project's declared check under the worker's
 * sandbox, so nobody has to answer an ask for it. Arbitrary commands, a cwd
 * outside the attested worktree, `unsandboxed` and a changed manifest keep their asks.
 */
function workerOwnTaskCheck(effect: ClassifierCall, decision: SafetyDecision, input: AdmissionInput): boolean {
	if (decision.classification.actionClass !== "execute") return false;
	const git = input.git;
	const worktree = git?.taskWorktree;
	if (git === undefined || worktree === undefined) return false;
	const args = effect.args ?? {};
	if (effect.tool === ToolNames.Bash) {
		if (args.unsandboxed !== undefined && args.unsandboxed !== false) return false;
		if (typeof args.command !== "string" || /[\r\n]/u.test(args.command)) return false;
		if (!WORKER_CHECK_COMMAND.test(args.command.trim())) return false;
	} else if (effect.tool === ToolNames.Verify) {
		if (typeof args.check !== "string" || !WORKER_CHECK_ID.test(args.check)) return false;
		if (!hasPlainVerifyArgs(args)) return false;
	} else return false;
	const base = input.cwd ?? git.cwd;
	const cwd = typeof args.cwd === "string" && args.cwd.length > 0 ? resolve(base, args.cwd) : base;
	if (!worktree.attest(cwd).ok) return false;
	// The worker authors the scripts the check runs once it edits a manifest or
	// the package-manager config, so the bypass holds only while they match the base.
	return worktree.manifestsChanged !== undefined && !worktree.manifestsChanged();
}

/**
 * A read-only worker's confined `verify` of a declared project check runs inside its read-only bwrap sandbox, which
 * is the write and network boundary (the safety net sees only the wrapper command such as `npm run lint`). Admitted
 * like test runners instead of turning a default ask into `read_only` (item 236), excluding `browser` and `reproduce`
 * catalog checks (which spawn drivers or git worktrees outside the worker sandbox) and the `build` family (which
 * always fails EROFS on output dirs).
 */
function confinedReadOnlyVerifyCheck(effect: ClassifierCall, decision: SafetyDecision, input: AdmissionInput): boolean {
	if (!readOnlyRun(input) || input.readOnlyShellConfined !== true) return false;
	if (effect.tool !== ToolNames.Verify || isTaskGateCall(effect.tool, effect.args)) return false;
	if (typeof decision.policy?.command !== "string") return false;
	if (decision.classification.actionClass !== "execute" || decision.classification.exposure === "outward") return false;
	const args = prepareVerifyArguments(effect.args ?? {});
	if (!hasPlainVerifyArgs(args, READ_ONLY_VERIFY_ARG)) return false;
	const resolution = resolveVerifyCall(input.cwd ?? input.safety.policy?.metadata().cwd ?? process.cwd(), args);
	if (resolution.kind !== "package" && resolution.kind !== "toolchain" && resolution.kind !== "catalog") return false;
	if (resolution.kind === "catalog" && (resolution.check.kind === "browser" || resolution.check.kind === "reproduce")) {
		return false;
	}
	return !/^build(?:$|[:-])/u.test(resolution.check.id) && !resolution.check.tags?.includes("build");
}

function readOnlyRun(input: AdmissionInput): boolean {
	return input.constraints?.readOnly === true || input.constraints?.turnConstraints?.readOnly === true;
}

/**
 * Decide one call. Pure apart from the policy engine's own audit side effects.
 * A read-only run asks nobody: what would ask is refused, since an approval
 * cannot make a call leave every user file unchanged.
 */
export function evaluateAdmission(input: AdmissionInput): AdmissionDisposition {
	const disposition = admit(input);
	if (disposition.kind !== "ask") return disposition;
	const tool = input.capability?.tool ?? input.effects[0]?.tool ?? "unknown";
	if (readOnlyRun(input)) {
		return deny("read_only", `${tool} denied: this run is read-only (${disposition.reason})`, disposition.decision);
	}
	// Whoever answered would see a check id, not the argv the task wrote.
	if ([input.capability, ...input.effects].some((call) => call !== undefined && isTaskGateCall(call.tool, call.args))) {
		return deny(
			"task_gate",
			`${tool} task gate not run: ${disposition.reason}. A task gate never asks for approval; report it unverified with this reason`,
			disposition.decision,
		);
	}
	return disposition;
}

function admit(input: AdmissionInput): AdmissionDisposition {
	const principal = input.principal;
	const level: AutonomyLevel =
		principal === "main"
			? (input.autonomy ?? DEFAULT_AUTONOMY_LEVEL)
			: input.workerExecuteAutonomy === "yolo"
				? "yolo"
				: DEFAULT_AUTONOMY_LEVEL;
	const issuer = input.authorization?.issuer;
	// A read-only main session runs its contained calls in the read-only
	// sandbox at either level, and its yolo relaxes nothing.
	const readOnlyScope =
		principal === "main" && issuer !== "main" && input.operatorDefault?.readOnly === true
			? input.operatorDefault
			: undefined;
	const posture =
		issuer === "operator"
			? CONFIRMED_POSTURE
			: issuer === "main"
				? MAIN_GRANT_POSTURE
				: level === "yolo" && readOnlyScope === undefined
					? "yolo"
					: undefined;
	const normalize = input.normalize ?? ((decision: SafetyDecision) => decision);
	// True yolo (#407): the operator's session at yolo, or a worker whose permit
	// inherited it. Nothing parks under it, so no authorization ever arrives.
	const operatorYolo =
		level !== "yolo" || issuer !== undefined || readOnlyScope !== undefined
			? undefined
			: principal === "main"
				? input.operatorYolo
				: WORKER_YOLO_SCOPE;
	// The operator's default holds through an operator's own approval, so an
	// approved contained call still runs contained.
	const operatorDefault =
		readOnlyScope ??
		(level === "default" && principal === "main" && issuer !== "main" ? input.operatorDefault : undefined);
	const evaluate = (call: ClassifierCall): SafetyDecision =>
		normalize(input.safety.evaluate(withCwd(call, input.cwd), posture, operatorYolo ?? operatorDefault));
	if (input.cwd !== undefined && !isAbsolute(input.cwd)) {
		const reason = `admission cwd must be absolute: ${input.cwd}`;
		return deny("context", reason, syntheticBlock(reason));
	}

	// Step 1: the safety net over the capability and every effect. A hard block
	// anywhere dominates an ask or allow elsewhere, in any order.
	const capabilityDecision = input.capability !== undefined ? evaluate(input.capability) : undefined;
	if (capabilityDecision?.kind === "block") {
		return deny("safety_net", capabilityDecision.rejection.short, capabilityDecision);
	}
	const effectDecisions: SafetyDecision[] = [];
	for (const effect of input.effects) {
		const decision = evaluate(effect);
		if (decision.kind === "block") return deny("safety_net", decision.rejection.short, decision);
		effectDecisions.push(decision);
	}
	const primary = effectDecisions[0];
	if (primary === undefined) {
		const reason = "call has no policy-evaluable effects";
		return deny("no_effects", reason, syntheticBlock(reason));
	}
	const allDecisions = [capabilityDecision, ...effectDecisions];
	const isAsk = (candidate: SafetyDecision | undefined): candidate is Extract<SafetyDecision, { kind: "ask" }> =>
		candidate?.kind === "ask";
	const settingsAsk = allDecisions.find(
		(candidate): candidate is Extract<SafetyDecision, { kind: "ask" }> =>
			isAsk(candidate) &&
			isSettingsConfirmationRule(candidate.confirmationRuleId ?? candidate.policy?.ruleId ?? candidate.match?.ruleId),
	);
	// Never let a judgeable ask on the capability wrapper shadow an operator-only sandbox escape, startup-path or other-computer ask on an effect.
	const operatorNetAsk = allDecisions.find(
		(candidate): candidate is Extract<SafetyDecision, { kind: "ask" }> =>
			isAsk(candidate) &&
			(asksToLeaveSandbox(candidate) ||
				candidate.policy?.ruleId === STARTUP_PATH_RULE_ID ||
				candidate.policy?.ruleId === OTHER_COMPUTER_RULE_ID),
	);
	const rawNetAsk = settingsAsk ?? operatorNetAsk ?? allDecisions.find(isAsk);
	const call = input.capability ?? input.effects[0] ?? { tool: "unknown" };
	const containedWorkerCd =
		principal === "worker" &&
		settingsAsk === undefined &&
		!isSettingsConfirmationRule(input.confirmationRuleId) &&
		rawNetAsk !== undefined &&
		(rawNetAsk.confirmationRuleId ?? rawNetAsk.policy?.ruleId ?? rawNetAsk.match?.ruleId) === undefined &&
		capabilityDecision?.kind !== "ask" &&
		effectDecisions.every(
			(d, at) => d.kind !== "ask" || workerSandboxContainedCdOnly(input.effects[at] ?? call, d, input),
		);
	const netAsk = containedWorkerCd ? undefined : rawNetAsk;
	const decision = netAsk ?? primary;
	const actionClass = decision.classification.actionClass;
	const readOutside = effectDecisions.some((d) => d.policy?.readScope === "outside-workspace");

	// Step 2: hard permit limits. None of them parks and no approval clears them.
	const constraints = input.constraints ?? {};
	if (
		readOnlyRun(input) &&
		(effectDecisions.some(
			(d, at) => !readOnlyEffect(input.effects[at] ?? call, d, input.readOnlyShellConfined === true),
		) ||
			input.confirmationRuleId !== undefined ||
			readOutside ||
			netAsk !== undefined)
	) {
		return deny("read_only", `${call.tool} denied: this run is read-only`, decision);
	}
	if (
		!turnAllowsTool(constraints.turnConstraints, call.tool) ||
		(constraints.allowedTools !== undefined &&
			!turnAllowsTool(
				{ allowedTools: [...constraints.allowedTools] as NonNullable<TurnConstraints["allowedTools"]> },
				call.tool,
			))
	) {
		return deny("tool_scope", `${call.tool} is outside this task's admitted tool scope.`, decision);
	}
	if (
		constraints.turnConstraints?.skills === "disabled" &&
		call.tool === ToolNames.Context &&
		call.args?.scope === "skills"
	) {
		return deny("skills_disabled", "Skills are disabled for this task.", decision);
	}
	const surfaceViolation = evaluateSkillToolSurface(constraints.pendingSkillPolicy, call.tool);
	if (surfaceViolation) {
		return deny("skill_surface", `${call.tool} blocked: outside active skill tool surface`, decision, {
			skillViolation: surfaceViolation,
		});
	}
	const settingsConfirmation = settingsAsk !== undefined || isSettingsConfirmationRule(input.confirmationRuleId);
	// Dispatched workers never modify protected startup paths or PanCode settings
	// and configuration, even under escalate or yolo permits; the main session asks
	// the operator directly on an approval card.
	if (principal === "worker") {
		const startupDecision = allDecisions.find((candidate) => candidate?.policy?.ruleId === STARTUP_PATH_RULE_ID);
		if (startupDecision !== undefined) {
			const reason =
				startupDecision.kind === "ask"
					? startupDecision.rejection.short
					: (startupDecision.policy?.reasons[0] ?? `${call.tool} blocked: protected startup path`);
			const blocked: SafetyDecision =
				startupDecision.kind === "ask"
					? { ...startupDecision, kind: "block" }
					: { ...startupDecision, kind: "block", rejection: { short: reason, detail: reason, hints: [] } };
			return deny("safety_net", reason, blocked);
		}
		if (settingsConfirmation) {
			const reason =
				settingsAsk?.rejection.short ?? `${call.tool} blocked: workers cannot change PanCode settings or configuration`;
			const blocked: SafetyDecision =
				settingsAsk !== undefined
					? { ...settingsAsk, kind: "block" }
					: {
							kind: "block",
							classification: decision.classification,
							rejection: { short: reason, detail: reason, hints: [] },
							...(decision.policy !== undefined ? { policy: { ...decision.policy, kind: "block" } } : {}),
						};
			return deny("safety_net", reason, blocked);
		}
	}

	// Under true yolo the net already held only the floor, operator-authored
	// rules and the run's ceilings, and the hard limits above held the rest, so
	// no ordinary confirmation rail, Git allowance or autonomy mapping asks (#407).
	// Operator-only settings and terminal-surface confirmations still reach Step 3 and ask the operator.
	const operatorOnlyConfirmation = settingsConfirmation || input.confirmationRuleId === TERMINAL_SURFACE_RULE_ID;
	if (operatorYolo !== undefined && !operatorOnlyConfirmation) {
		return { kind: "allow", decision: primary, authorized: false };
	}

	// A git hook added or changed since the operator's baseline runs outside
	// the sandbox on this call, however it was planted, so only the operator
	// decides the call, before any rail the judge could clear. An operator
	// approval does not skip this: the host accepts the files the card named
	// before re-admission, and a file changed since then asks again.
	if (operatorDefault !== undefined && input.hookDrift !== undefined) {
		const index = input.effects.findIndex((effect, at) =>
			runsGitHooksOutsideSandbox(effect, effectDecisions[at]?.policy?.shellSandbox !== undefined),
		);
		const effect = input.effects[index];
		// Only the typed git tool names the folder its git starts in; a shell command can go anywhere.
		const typed = effect?.projection === "typed-git" && input.effects.length === 1;
		const cwd = resolve(input.cwd ?? process.cwd(), String(effect?.args?.cwd ?? ""));
		const drift = effect === undefined ? null : input.hookDrift.check(typed ? { runsIn: cwd } : {});
		if (drift !== null) return gitHooksChangedAsk(call.tool, drift, effectDecisions[index] ?? decision, level);
	}
	if (operatorDefault !== undefined && input.operatorAnswers === true) {
		for (const [at, effect] of input.effects.entries()) {
			const effectDecision = effectDecisions[at];
			const sandbox = effectDecision?.policy?.shellSandbox;
			const command = effect.args?.command;
			if (effectDecision === undefined || sandbox === undefined || sandbox.readOnly === true) continue;
			// The typed git tool runs outside the sandbox, so what that one may write is no question there.
			if (effect.projection === "typed-git" || typeof command !== "string" || !commandInvokesGit(command)) continue;
			const separate = separateGitDir(sandbox.workspace);
			if (separate !== null && separate.declined !== true)
				return separateGitDirAsk(call.tool, separateGitDirText(separate), effectDecision, level);
		}
	}

	const covers = input.authorization !== undefined && input.authorization.actionClass === actionClass;
	const authorized = covers && issuer === "operator";
	const mainAuthorized = covers && issuer === "main";

	// Step 3: confirmation obligations raised by the net or by the tool itself.
	if (netAsk !== undefined) {
		if (authorized) return { kind: "allow", decision, authorized: true };
		// Never let a judgeable net ask shadow the operator-only terminal-surface rail or drop its detail.
		if (input.confirmationRuleId === TERMINAL_SURFACE_RULE_ID) {
			const detail = input.confirmationText?.detail;
			const combined: Extract<SafetyDecision, { kind: "ask" }> = {
				...netAsk,
				confirmationRuleId: TERMINAL_SURFACE_RULE_ID,
				rejection: {
					...netAsk.rejection,
					...(detail !== undefined ? { detail } : {}),
				},
			};
			return askDisposition("safety-net", "operator", combined, combined, level, {
				readOutsideWorkspace: readOutside,
			});
		}
		return askDisposition("safety-net", "operator", netAsk, netAsk, level, { readOutsideWorkspace: readOutside });
	}
	if (input.confirmationRuleId !== undefined && !authorized) {
		const ask: Extract<SafetyDecision, { kind: "ask" }> = {
			kind: "ask",
			classification: decision.classification,
			confirmationRuleId: input.confirmationRuleId,
			...(input.confirmationText?.mcpSkill !== undefined ? { mcpSkill: input.confirmationText.mcpSkill } : {}),
			rejection: {
				short: `${call.tool} needs operator confirmation`,
				detail: input.confirmationText?.detail ?? `${call.tool} needs operator confirmation before it runs.`,
				hints: ["Approving resumes only this call.", ...(input.confirmationText?.hints ?? [])],
			},
			...(decision.policy !== undefined ? { policy: decision.policy } : {}),
		};
		return askDisposition("tool-confirmation", "operator", ask, decision, level, { readOutsideWorkspace: readOutside });
	}
	// An operator-confirmed rail (an authored git ask rule included) admits the
	// exact call it approved without re-entering the autonomy mapping.
	if (authorized) return { kind: "allow", decision, authorized: true };

	// Step 2, continued: a git_destructive class that reached here was not
	// admitted by any rail and stays hard-blocked on every runtime. The
	// operator's default runs one a workspace snapshot undoes and asks for any
	// other, so the safety judge decides it.
	const destructive = effectDecisions.find(
		(d) =>
			d.classification.actionClass === "git_destructive" &&
			!(operatorDefault !== undefined && d.policy?.reasonCode === SNAPSHOT_RECOVERABLE_REASON_CODE),
	);
	if (destructive !== undefined) {
		if (operatorDefault === undefined) {
			return deny("git_destructive", "action git_destructive is hard-blocked", destructive);
		}
		return askDisposition(
			"safety-net",
			"operator",
			{
				kind: "ask",
				classification: destructive.classification,
				rejection: {
					short: `${call.tool} needs approval: destructive git at autonomy default`,
					detail:
						"The command can rewrite or discard git history no workspace snapshot keeps. At autonomy default it is reviewed against the operator's request instead of being refused.",
					hints: ["Approving resumes only this call."],
				},
				...(destructive.policy !== undefined ? { policy: destructive.policy } : {}),
			},
			destructive,
			level,
		);
	}

	// Step 4: operator autonomy or the worker's bound standing allowance.
	// Every effect must be admitted; the first that is not decides. A
	// main agent's own ask goes to the operator; a worker's may go to the main.
	const autonomyAuthority: ApprovalAuthority = principal === "worker" ? "main" : "operator";
	for (let index = 0; index < effectDecisions.length; index += 1) {
		const effectDecision = effectDecisions[index] as SafetyDecision;
		const effect = input.effects[index] as ClassifierCall;
		// A worker's Git is decided by its standing Git allowance, not by command
		// recognition: a project policy that recognizes `git commit` does not
		// give a worker the right to commit.
		const git = principal === "worker" ? workerGitObligation(effect, input) : null;
		if (git?.kind === "deny") return deny("git_destructive", git.reason, effectDecision);
		if (git?.kind === "admit") continue;
		if (git?.kind === "ask") {
			if (git.authority === "main" && mainAuthorized) continue;
			// An ordinary Git ask is the worker's standing allowance, the same
			// step and authority as any other autonomy ask; only the hooks rail
			// the operator must decide is reported as its own source.
			return askDisposition(
				git.authority === "operator" ? "git-policy" : "autonomy",
				git.authority,
				{
					kind: "ask",
					classification: effectDecision.classification,
					rejection: {
						short: `${call.tool} needs approval: ${git.reason}`,
						detail: `${git.reason}. A worker's Git mutations are admitted by its permit's Git allowance: git worktree admits git add of literal paths and git commit -m on its own attested task branch; every other Git mutation needs approval.`,
						hints: [
							"Approving resumes only this call.",
							"In an owned task worktree under git worktree, stage and commit with the git tool: op add with paths, op commit with message.",
						],
					},
					...(effectDecision.policy !== undefined ? { policy: effectDecision.policy } : {}),
				},
				effectDecision,
				level,
				{ exposure: git.outward ? "outward" : "local" },
			);
		}
		// The operator's default: a contained call runs in the main-session
		// sandbox, which bounds what it writes and hides credentials, so neither
		// its recognition nor a test runner's consent asks; a lone discard or
		// delete the snapshot taken right before it undoes runs, as does a lone
		// delete confined to scratch roots, whose contents are disposable.
		if (operatorDefault !== undefined) {
			const reasonCode = effectDecision.policy?.reasonCode;
			if (reasonCode === SNAPSHOT_RECOVERABLE_REASON_CODE || reasonCode === SCRATCH_DISPOSABLE_REASON_CODE) continue;
			const actionClass = effectDecision.classification.actionClass;
			if (effectDecision.policy?.shellSandbox !== undefined && CONTAINED_CLASSES.has(actionClass)) continue;
		}
		// A verifier's task gate the net judged as main bash at default would,
		// contained: it runs in that same main-session sandbox.
		if (
			effectDecision.policy?.shellSandbox !== undefined &&
			effectDecision.classification.actionClass === "execute" &&
			isTaskGateCall(call.tool, call.args)
		) {
			continue;
		}
		// A worker's typed write to a git hook, config or git dir pointer plants
		// code that runs outside its sandbox on the operator's or the main
		// session's next git command, so at default it asks the main agent; a
		// main grant for the call discharges it.
		const gitControl = principal === "worker" && level === "default" ? effectDecision.policy?.gitControl : undefined;
		if (gitControl !== undefined && !mainAuthorized) {
			return workerGitControlAsk(call.tool, gitControl, effectDecision, level);
		}
		if (
			principal === "worker" &&
			level === "default" &&
			(workerOwnTaskCheck(effect, effectDecision, input) ||
				workerSandboxContainedCdOnly(effect, effectDecision, input) ||
				confinedReadOnlyVerifyCheck(effect, effectDecision, input))
		)
			continue;
		const inputs = autonomyCallInputs(effect, effectDecision, input.autonomyExtra ?? {});
		const disposition = mapAutonomy(level, effectDecision.classification.actionClass, inputs.options);
		if (disposition === "allow") {
			if (
				principal === "main" &&
				level === "default" &&
				input.sessionCodeConsentPending === true &&
				effectDecision.policy?.runsWorkspaceCode === true
			) {
				return sessionCodeConsentAsk(call.tool, effectDecision, level);
			}
			continue;
		}
		// Step 5 for a main grant: it discharges only the ordinary worker ask.
		if (disposition === "ask" && mainAuthorized && autonomyAuthority === "main") continue;
		return askDisposition(
			"autonomy",
			autonomyAuthority,
			{
				kind: "ask",
				classification: effectDecision.classification,
				rejection: autonomyAskRejection(
					level,
					call.tool,
					effectDecision.classification.actionClass,
					inputs.exposure,
					inputs.readOutsideWorkspace,
				),
				...(effectDecision.policy !== undefined ? { policy: effectDecision.policy } : {}),
			},
			effectDecision,
			level,
			{ exposure: inputs.exposure, readOutsideWorkspace: inputs.readOutsideWorkspace },
		);
	}
	return { kind: "allow", decision: primary, authorized: mainAuthorized };
}

function askDisposition(
	source: AdmissionAskSource,
	approvalAuthority: ApprovalAuthority,
	decision: Extract<SafetyDecision, { kind: "ask" }>,
	netDecision: SafetyDecision,
	level: AutonomyLevel,
	extra: { exposure?: AutonomyExposure; readOutsideWorkspace?: boolean; hookDrift?: GitHookDriftReport } = {},
): AdmissionDisposition {
	return {
		kind: "ask",
		source,
		approvalAuthority,
		reason: decision.rejection.short,
		decision,
		netDecision,
		level,
		exposure: extra.exposure ?? "local",
		readOutsideWorkspace: extra.readOutsideWorkspace ?? false,
		...(extra.hookDrift !== undefined ? { hookDrift: extra.hookDrift } : {}),
	};
}

function taggedPolicyAsk(
	netDecision: SafetyDecision,
	ruleId: string,
	policyReason: string,
	rejection: { short: string; detail: string; hints: ReadonlyArray<string> },
	includeConfirmationRuleId: boolean,
): Extract<SafetyDecision, { kind: "ask" }> {
	return {
		kind: "ask",
		classification: netDecision.classification,
		...(includeConfirmationRuleId ? { confirmationRuleId: ruleId } : {}),
		rejection,
		...(netDecision.policy !== undefined
			? {
					policy: {
						...netDecision.policy,
						kind: "ask" as const,
						ruleId,
						reasonCode: ruleId,
						reasons: [policyReason, ...netDecision.policy.reasons],
					},
				}
			: {}),
	};
}

/**
 * The once-per-session ask before a test runner runs repository code the
 * operator has not confirmed. It carries its own rail id and a policy in ask
 * form, so the card shows why it asks and the grant names the rail; an
 * operator approval re-admits the call at step 3 and the host records the
 * consent.
 */
function sessionCodeConsentAsk(tool: string, netDecision: SafetyDecision, level: AutonomyLevel): AdmissionDisposition {
	const detail =
		"This test command runs repository code, whoever wrote it: this session, an earlier one, a worker or a checkout. Approve once to allow test runners for the rest of this session.";
	return askDisposition(
		"session-consent",
		"operator",
		taggedPolicyAsk(
			netDecision,
			SESSION_CODE_CONSENT_RULE_ID,
			detail,
			{
				short: `${tool} needs approval: a test runner runs repository code this session has not confirmed`,
				detail,
				hints: [
					"Approving runs this call and lets test runners run without asking for the rest of this session.",
					"A denial leaves consent ungiven, so the next test runner asks again.",
				],
			},
			true,
		),
		netDecision,
		level,
	);
}

/**
 * The operator-only ask for a git command that would run hook files the
 * operator has not seen. The safety judge never reviews it, a headless run
 * denies it, and an unanswered card times out to a denial.
 */
function gitHooksChangedAsk(
	tool: string,
	drift: GitHookDriftReport,
	netDecision: SafetyDecision,
	level: AutonomyLevel,
): AdmissionDisposition {
	return askDisposition(
		"safety-net",
		"operator",
		taggedPolicyAsk(
			netDecision,
			GIT_HOOKS_CHANGED_RULE_ID,
			drift.summary,
			{
				short: `${tool} needs operator approval: it could run git hooks or executable git config you have not accepted`,
				detail: `${drift.summary}. A hook runs with the operator's privileges; only the operator can approve it.`,
				hints: [
					"Approving runs this call and accepts the hook files and config values named here until they change again.",
					"Do not rewrite the command to avoid git; ask the operator to review the changes instead.",
				],
			},
			true,
		),
		netDecision,
		level,
		{ hookDrift: drift },
	);
}

/**
 * The operator-only ask before a contained git command gets a git dir that
 * does not name the workspace back. The answer holds for the session, and after a no the call still runs.
 */
function separateGitDirAsk(
	tool: string,
	reason: string,
	netDecision: SafetyDecision,
	level: AutonomyLevel,
): AdmissionDisposition {
	return askDisposition(
		"safety-net",
		"operator",
		taggedPolicyAsk(
			netDecision,
			SEPARATE_GIT_DIR_RULE_ID,
			reason,
			{
				short: `${tool} needs operator approval: this folder's repository is kept in another folder`,
				detail: `${reason} Allow only if you set it up that way.`,
				hints: [
					"Approving lets commands in the sandbox write that git dir for the rest of this session.",
					"A no keeps that git dir read-only for the rest of this session without asking again. Other command approvals still apply. The git tool can still commit there outside the sandbox.",
				],
			},
			true,
		),
		netDecision,
		level,
	);
}

/** The main-authority ask for a worker's typed write to a git control path. */
function workerGitControlAsk(
	tool: string,
	controlPath: string,
	netDecision: SafetyDecision,
	level: AutonomyLevel,
): AdmissionDisposition {
	const detail = gitControlFileReason(controlPath);
	return askDisposition(
		"autonomy",
		"main",
		taggedPolicyAsk(
			netDecision,
			GIT_CONTROL_FILE_RULE_ID,
			detail,
			{
				short: `${tool} needs approval: it writes a git control file of the repository`,
				detail,
				hints: ["Approving resumes only this call."],
			},
			false,
		),
		netDecision,
		level,
	);
}

type WorkerGitObligation =
	| { kind: "admit" }
	| { kind: "deny"; reason: string }
	| { kind: "ask"; authority: ApprovalAuthority; reason: string; outward: boolean };

/**
 * The worker's standing Git allowance for one command effect (Codex review,
 * "Task-worktree Git contract"). Null when the effect runs no Git or only
 * inspects, so ordinary recognition decides it. Every Git mutation asks main
 * unless the typed Git tool projects a task mutation (add of literal paths,
 * commit -m) under `git: worktree` in the run's own task worktree, re-attested now. A mutation that
 * would run hooks the worker can author, by a worker with no execute
 * capability, asks the operator (operator decision Q5).
 */
function workerGitObligation(effect: ClassifierCall, input: AdmissionInput): WorkerGitObligation | null {
	if (effect.tool !== ToolNames.Bash) return null;
	const command = effect.args?.command;
	if (typeof command !== "string") return null;
	const verdict = classifyBashGit(command);
	if (verdict === null || verdict.class === "inspect") return null;
	if (verdict.class === "destructive") return { kind: "deny", reason: `${verdict.reason} is hard-blocked` };
	const context = input.git;
	const outward = verdict.class === "outward";
	const ask = (reason: string, authority: ApprovalAuthority = "main"): WorkerGitObligation => ({
		kind: "ask",
		authority,
		reason,
		outward,
	});
	const base = input.cwd ?? context?.cwd;
	const rawCwd = effect.args?.cwd;
	const cwd =
		typeof rawCwd === "string" && rawCwd.length > 0 ? (base !== undefined ? resolve(base, rawCwd) : rawCwd) : base;
	const subcommand = verdict.subcommand ?? "";
	if (context !== undefined && !context.executePermitted && (cwd === undefined || context.hooksInsideWorkingTree(cwd))) {
		return ask(
			`git ${subcommand} would run repository hooks from inside the working tree, which this worker can author, and its permit has no execute capability`,
			"operator",
		);
	}
	if (verdict.class !== "task-mutation") return ask(verdict.reason);
	if (input.capability?.tool !== ToolNames.Git) {
		return ask(`git ${subcommand} is allowed without approval only through the typed git tool`);
	}
	if (context?.allowance !== "worktree")
		return ask(`git ${subcommand} needs git worktree; this permit grants git inspect`);
	if (context.taskWorktree === undefined || cwd === undefined) {
		return ask(`git ${subcommand} is allowed only in this run's own task worktree, and this run has none`);
	}
	const attested = context.taskWorktree.attest(cwd);
	if (!attested.ok) return ask(attested.detail);
	return { kind: "admit" };
}
