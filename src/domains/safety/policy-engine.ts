// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { bashSearchPath } from "../../core/bash-exec.js";
import { resolvePathBoundary } from "../../core/path-boundary.js";
import {
	canonicalizeExistingPath,
	canonicalizePath,
	canonicalizeRawPath,
	createPathWalkMemo,
} from "../../core/path-canonical.js";
import { mainSandboxWritableRoots, type YoloScriptSandboxState } from "../../core/sandbox/main-session.js";
import { shellJoin } from "../../core/shell-quote.js";
import { ToolNames } from "../../core/tool-names.js";
import { effectiveScratchRoots } from "../../lib/scratch-roots/scratch-roots.js";
import { resolveProjectVerifierExecutionCwd } from "../../tools/verify/catalog.js";
import { resolveVerifyCall, verifyResolutionArgv } from "../../tools/verify/resolve.js";
import { prepareVerifyArguments } from "../../tools/verify/surface.js";
import {
	type ActionClass,
	type Classification,
	type ClassifierCall,
	classify,
	normalizeCallPaths,
} from "./action-classifier.js";
import { declaredWrapperReadings } from "./check-prefix.js";
import { type OutwardPlaces, SCRATCH_DISPOSABLE_REASON_CODE, SNAPSHOT_RECOVERABLE_REASON_CODE } from "./containment.js";
import { CONFIRMED_POSTURE } from "./contract.js";
import type { DamageControlMatch, DamageControlRule } from "./damage-control.js";
import type { GitHookDriftGuard } from "./hook-drift.js";
import type { FlowRestrictionSet, InformationFlowPolicy } from "./information-flow.js";
import { flowRestrictionsForCall } from "./information-flow.js";
import { evaluatePathPolicy } from "./path-policy.js";
import { createEngineAuthority } from "./policy/authority.js";
import { baseDecision, gateDecision } from "./policy/decisions.js";
import { createEngineFloor } from "./policy/floor.js";
import { compileEngineInformationFlow } from "./policy/flow.js";
import { createEngineNet } from "./policy/net.js";
import { createEnginePathPolicies } from "./policy/paths.js";
import { createEngineResort, WORKER_SANDBOX_CONTAINED_RULE_ID } from "./policy/resort.js";
import type { PolicyEngineScope } from "./policy/scope.js";
import { HIDDEN_CONTENT_RULE_ID } from "./policy-bash-net.js";
import { flowSourceCallFor, pathPolicyTargets } from "./policy-bash-paths.js";
import { commandArg, cwdArg } from "./policy-call-args.js";
import { containedShellCall, reachesOutward, runsProjectCommand, yoloRequiredSandbox } from "./policy-damage-resort.js";
import { MAX_PATH_SEGMENTS, OVERSIZED_PATH_RULE_ID, oversizedPathToken, rulePackHash } from "./policy-damage-scans.js";
import {
	holdsAtYolo,
	LOGIN_PATH_PENDING_RULE_ID,
	LOGIN_PATH_PENDING_YOLO_HOLD,
	SCRIPT_UNPLACEABLE_RULE_ID,
	YOLO_ADMITTED_REASON_PREFIX,
	YOLO_SANDBOX_NOT_LEFT,
	YOLO_SANDBOX_REFUSED,
	YOLO_SANDBOX_REFUSED_OUTWARD,
	YOLO_SANDBOX_REQUIRED_RULE_ID,
} from "./policy-floor-scripts.js";
import { pancodeOwnedTrees } from "./policy-pancode-trees.js";
import {
	createGitControlChecker,
	createStartupPathChecker,
	EXECUTION_TOOLS,
	mayRewriteGitConfig,
	startupPathPolicyInput,
	WRITE_ROOT_TOOLS,
	writeRootViolation,
} from "./policy-write-landing.js";
import { type LoadedProjectSafetyPolicy, loadProjectSafetyPolicy } from "./project-policy.js";
import {
	fetchCouldCarryLocalData,
	isOutboundWebTool,
	isSecretBearingPath,
	SECRET_READ_THEN_FETCH_RULE_ID,
} from "./read-fetch-taint.js";
import { readScopeExemptRoots } from "./read-scope.js";
import type { RejectionMessage } from "./rejection-feedback.js";
import { getCachedBaseRuleset } from "./rule-pack-loader.js";
import type { SettingsHomeScope } from "./settings-authority.js";
import { activePancodeSkillRoots, mutationCandidates } from "./skill-authority.js";
import { gateProjectSafetyPolicy } from "./workspace-trust.js";
import { YOLO_FLOOR_RULE_IDS } from "./yolo-floor.js";

export type SafetyPolicySource =
	| "damage-control:base"
	| "mcp-trust"
	| "project-policy"
	| "project-policy-invalid"
	| "builtin-command-allowlist"
	| "builtin-classifier"
	| "none";

export interface SafetyPolicyDecision {
	/**
	 * Net verdict (sd-01 §2.2): `block` is final, and `ask` is a net rail
	 * demanding operator confirmation at the current level. Under the
	 * operator's yolo scope only the floor, operator-authored rules and the
	 * run's ceilings block and nothing asks (#407). Under the operator's
	 * default scope only the floor, path and authority rails and the run's
	 * ceilings block, and former damage-control blocks ask. An `allow` means
	 * the net passed; the autonomy mapping decides what happens next at the
	 * admission seam (tools/registry.ts, acp/tool-mediator.ts).
	 */
	kind: "allow" | "ask" | "block";
	classification: Classification;
	tool: string;
	actionClass: ActionClass;
	reasons: ReadonlyArray<string>;
	ruleId?: string;
	reasonCode: string;
	command?: string;
	cwd: string;
	posture?: string;
	policySource: SafetyPolicySource;
	policyHash?: string;
	projectPolicyPath?: string;
	match?: DamageControlMatch;
	rejection?: RejectionMessage;
	/**
	 * Why a yolo floor rule blocked a call when the call's action class played no part, as with the raw-text
	 * reading. The model's refusal line states it in place of the class (bt-12 #1).
	 */
	floorBasis?: string;
	/**
	 * Execute-class passes only: whether the command is in the no-prompt set
	 * (built-in allowlist, project policy command, typed execution tool). The
	 * autonomy mapping asks for unrecognized execution in default mode.
	 */
	execRecognition?: "recognized" | "unrecognized";
	/**
	 * Set when a built-in test runner is recognized, alone, behind a workspace
	 * PYTHONPATH, or as one step of a recognized chain. The runner executes
	 * repository code whoever wrote it, so an attended main session at default
	 * asks once per session before its first test runner, and a headless run
	 * keeps #377's allow (#377 follow-up).
	 */
	runsWorkspaceCode?: true;
	/**
	 * Set on an allowed read, ls, grep, or find whose path resolves outside the
	 * workspace and outside PanCode's own readable roots. The net passed; the
	 * autonomy mapping asks for it in default mode. The operator's default
	 * scope never sets it: its reads of non-secret paths run anywhere.
	 */
	readScope?: "outside-workspace";
	/**
	 * Set on a decision whose call runs in the main-session sandbox
	 * (`src/core/sandbox/main-session.ts`), which may write only the canonical
	 * workspace, these scratch roots, the package caches and the repository's
	 * git dirs: a contained bash or run_script call of the operator's session
	 * at default, or a script under the operator's yolo with
	 * `safety.sandbox: required` (#419). `readOnly` marks a call of a read-only
	 * main session, which runs in the read-only sandbox instead and writes
	 * nothing the operator owns.
	 */
	shellSandbox?: { workspace: string; scratchRoots: ReadonlyArray<string>; readOnly?: true };
	/**
	 * Set when the operator's default admits a destructive call because the
	 * workspace snapshot taken right before it can undo it: a worktree discard,
	 * a stash drop, or a delete inside the workspace or a scratch root. The
	 * registry snapshots before the body and refuses the call when that
	 * snapshot cannot be taken.
	 */
	recoverable?: true;
	/**
	 * Set on an allowed typed file mutation outside the operator's own scopes
	 * that lands on a git control path (a hooks directory, the core.hooksPath
	 * directory, a config or commondir file, a `.git` pointer) of this
	 * engine's repository or, by name, of any repository. Admission asks
	 * the main agent for it when a worker at autonomy default makes the call.
	 */
	gitControl?: string;
}

export interface SafetyPolicyMetadata {
	version: 1;
	rulePackHash: string;
	rulePackVersion: number;
	activeRuleIds: ReadonlyArray<string>;
	projectPolicyPath: string | null;
	projectPolicyHash: string | null;
	projectPolicyValid: boolean;
	projectPolicyErrors: ReadonlyArray<string>;
	disableDefaultPathPolicy?: boolean;
	workspaceTrustVerdict?: "trusted" | "untrusted" | "changed";
	cwd: string;
}

/**
 * The operator's yolo (#407, #419). With a scope the engine judges a call the
 * skip-permissions way: only the yolo floor, operator-authored rules and the
 * run's ceilings (write roots, a required sandbox the host lacks) block, and
 * nothing asks. Admission passes it for a call the operator's session
 * registry makes at yolo, which includes the turns that scheduled `main` jobs
 * and `main_turn` deliveries run in that session, and for a worker whose
 * permit inherited the operator's yolo. A worker grant and a scheduled
 * command job never get it; `posture` still says "yolo" for them and keeps
 * the rails.
 */
export interface OperatorYoloScope {
	level?: "yolo";
	/** `safety.scratchRoots` from the operator's own settings, unvalidated here. */
	scratchRoots: ReadonlyArray<string>;
	/** True when a dispatched worker inherits yolo; keeps protected startup paths hard-denied. */
	worker?: boolean;
	/**
	 * How a command runs on this host under the operator's yolo; absent reads
	 * as `unsandboxed`. `sandboxed` and `refused` come from `safety.sandbox:
	 * required` and cover every command the default contains plus every script.
	 */
	scriptSandbox?: YoloScriptSandboxState;
	/**
	 * The main session's git hook drift guard. Under a required sandbox an
	 * outward git or gh line leaves it only while no hook file or executable
	 * git config value changed since the operator's baseline: git would run
	 * them outside, with the credentials the line keeps.
	 */
	hookDrift?: Pick<GitHookDriftGuard, "check">;
}

/**
 * The operator's own session at autonomy default: containment first,
 * judgment second, asking last. Only the main session's registry passes it,
 * so workers, grants and scheduled command jobs keep today's rails. Under it
 * the yolo floor blocks first, then the path, authority and ceiling rails
 * still block; a contained bash, run_script or verify call needs no ask for what its
 * command text hides; a damage-control hit a workspace snapshot can undo
 * runs; every other former damage-control block asks, so the safety judge
 * decides it with the operator's intent; a typed write or edit inside a
 * scratch root runs like one inside the workspace; and reads outside the
 * workspace run.
 */
export interface OperatorDefaultScope {
	level: "default";
	/** `safety.scratchRoots` from the operator's own settings, unvalidated here. */
	scratchRoots: ReadonlyArray<string>;
	/** True when this session's bash, run_script and verify commands run in the main-session sandbox on this host. */
	sandbox: boolean;
	/** True when a workspace snapshot is taken before a destructive call runs (a git work tree, `safety.snapshots` on). */
	snapshots: boolean;
	/**
	 * A read-only main session at either level: a contained call runs in the
	 * read-only sandbox, which `sandbox` then says is available on this host.
	 */
	readOnly?: true;
}

/** The scope the operator's own session hands the engine at its autonomy level. */
export type OperatorScope = OperatorYoloScope | OperatorDefaultScope;

export interface SafetyPolicyEngine {
	evaluate(call: ClassifierCall, posture?: string, scope?: OperatorScope): SafetyPolicyDecision;
	/**
	 * False when a zero-access entry covers the path. The per-entry filter of a
	 * listing or a search asks this about every result, so it runs the path
	 * policy alone instead of a whole admission.
	 */
	readablePath(target: string): boolean;
	/**
	 * Block reason when a write would land outside this run's write roots, or
	 * null. The typed mutation seam asks again right before it publishes, so a
	 * link swapped in after admission is still caught (F3).
	 */
	writeTargetViolation(target: string): string | null;
	metadata(posture?: string): SafetyPolicyMetadata;
	/** Compiled, trust-gated information-flow rules of the project policy. */
	informationFlow(): InformationFlowPolicy;
	/**
	 * Restrictions the result of this call will carry, judged by the path or
	 * tool name before the call runs. Null for an unrestricted source.
	 */
	flowRestrictionsFor(call: ClassifierCall): FlowRestrictionSet | null;
}

export interface SafetyPolicyEngineOptions {
	cwd?: string;
	projectPolicy?: LoadedProjectSafetyPolicy;
	/**
	 * Absolute path boundaries a write-class tool call is confined to for this run.
	 * Exact files omit a trailing slash and subtrees retain one.
	 * When present and non-empty, a write/edit target outside every root is a
	 * final BLOCK (reason code "write-root"). Empty or absent disables the check.
	 * Enforced at the worker safety seam so both the native worker registry and
	 * the Claude SDK hook path inherit it.
	 */
	writeRoots?: ReadonlyArray<string>;
	/**
	 * True when the OS sandbox confines every command this run spawns to the
	 * same write roots (a dispatched worker under bubblewrap). Execute-class
	 * tools then stay admissible under write roots; dispatch still escapes.
	 */
	writeRootsOsConfined?: boolean;
	/**
	 * True when every command this worker spawns runs in an OS sandbox that confines its writes to the worker's own
	 * roots (`workerSandboxConfinesWrites()`). Bash's hidden-content ask (variables, scripts, interpreter source) then
	 * yields to that sandbox, as main bash's does at default (row 371), and so does an unrecognized command main bash's
	 * sandbox would hold (M-49); every other rail and the floor still apply.
	 */
	workerSandboxConfinesWrites?: boolean;
	/**
	 * Extra trees read-class tools may read outside the workspace, judged by
	 * real path like the built-in exempt roots. A sandboxed worker passes its
	 * sandbox's readable roots, which its own shell can already read.
	 */
	readExemptRoots?: ReadonlyArray<string>;
}

/** A former hard block the operator's default turns into an ask, kept until the other rails have spoken. */
export type DeferredAsk = Omit<
	SafetyPolicyDecision,
	"kind" | "classification" | "tool" | "actionClass" | "cwd" | "posture" | "command"
>;

export interface SourcedRule {
	rule: DamageControlRule;
	source: SafetyPolicySource;
}

export function createSafetyPolicyEngine(options: SafetyPolicyEngineOptions = {}): SafetyPolicyEngine {
	const cwd = canonicalizeExistingPath(path.resolve(options.cwd ?? process.cwd()));
	// Write targets resolve relative to the cwd the tools use, un-canonicalized,
	// and both targets and roots are walked physically at each check (F3).
	const writeRootCwd = path.resolve(options.cwd ?? process.cwd());
	const writeRoots = (options.writeRoots ?? []).map((root) => resolvePathBoundary(writeRootCwd, root));
	const writeRootsOsConfined = options.writeRootsOsConfined === true;
	const workerSandboxContained = options.workerSandboxConfinesWrites === true;
	const gitControls = createGitControlChecker(cwd);
	const startupPathHit = createStartupPathChecker(cwd);
	/** First secret-bearing path an admitted call read, or null; taints later outbound fetches. */
	let secretRead: string | null = null;
	const secretBearingReadOf = (rawCall: ClassifierCall): string | null => {
		if (rawCall.tool === ToolNames.Read || rawCall.tool === ToolNames.Grep) {
			const target = rawCall.args?.path;
			return typeof target === "string" && isSecretBearingPath(target) ? target : null;
		}
		if (rawCall.tool !== ToolNames.Bash) return null;
		const tokens = flowSourceCallFor(rawCall, cwd).readTokens ?? [];
		return tokens.find((token) => isSecretBearingPath(token)) ?? null;
	};
	const skillRoots = activePancodeSkillRoots(cwd);
	// PanCode's own trees are the operator's real directories, captured once when the session's engine is built; a HOME or
	// PANCODE_* value a command assigns never adds to them (M-1).
	const ownedTrees = pancodeOwnedTrees(cwd);
	/** Where a settings launch may relocate PanCode's trees: the workspace and its scratch roots, never these trees. */
	const settingsHomes = (scratchRoots: ReadonlyArray<string>): SettingsHomeScope => ({
		ownTrees: ownedTrees.roots,
		writableRoots: [cwd, ...scratchRoots],
	});
	const readExemptRoots = [
		...readScopeExemptRoots(cwd),
		...(options.readExemptRoots ?? []).map((root) => ({ path: root, operatorOwned: false })),
	];
	const baseRules = getCachedBaseRuleset();
	const projectPolicy = options.projectPolicy ?? gateProjectSafetyPolicy(cwd, loadProjectSafetyPolicy(cwd));
	const projectPolicyRoot =
		projectPolicy.path === null ? cwd : path.dirname(path.dirname(path.resolve(projectPolicy.path)));
	// Base pack rules apply at every posture, so they are sourced once at
	// construction. Building the array inside evaluate() re-allocated it on
	// every admission for no behavioral gain.
	const sourcedRules: SourcedRule[] = baseRules.rules.map((rule) => ({ rule, source: "damage-control:base" }));
	const scope: PolicyEngineScope = {
		cwd,
		writeRootCwd,
		writeRoots,
		writeRootsOsConfined,
		workerSandboxContained,
		gitControls,
		startupPathHit,
		skillRoots,
		ownedTrees,
		settingsHomes,
		readExemptRoots,
		projectPolicy,
		projectPolicyRoot,
		sourcedRules,
	};
	const paths = createEnginePathPolicies(scope);
	const informationFlow = compileEngineInformationFlow(scope);
	const { floorBlock } = createEngineFloor(scope);
	const { authorityBlock, operatorRuleBlock } = createEngineAuthority(scope, paths);
	const { resortDamageControl, workerContainedUnrecognized, settleDefault } = createEngineResort(scope);
	const { evaluateCall } = createEngineNet(scope, paths, {
		authorityBlock,
		resortDamageControl,
		workerContainedUnrecognized,
		settleDefault,
	});

	/** The command a call runs and the directory it runs from, as the floor and the net judge them. */
	const commandUnderJudgment = (call: ClassifierCall): { callCwd: string; judgedCommand: string | null } => {
		const command = commandArg(call.args);
		const verifyArgs = call.tool === ToolNames.Verify ? prepareVerifyArguments(call.args ?? {}) : null;
		const verifyResolution = verifyArgs === null ? null : resolveVerifyCall(cwd, verifyArgs);
		const verifyCommand =
			verifyResolution === null || verifyArgs === null
				? null
				: (() => {
						const argv = verifyResolutionArgv(verifyResolution, verifyArgs, cwd);
						return argv === null ? null : shellJoin(argv);
					})();
		const checkCwd =
			verifyResolution?.kind === "catalog" || verifyResolution?.kind === "toolchain" || verifyResolution?.kind === "task"
				? resolveProjectVerifierExecutionCwd(verifyResolution.check.cwd, cwd)
				: null;
		return {
			callCwd: typeof checkCwd === "string" ? checkCwd : cwdArg(call.args, cwd),
			judgedCommand: call.tool === ToolNames.Bash ? command : verifyCommand,
		};
	};

	/**
	 * Where an outward line of a call run from `callCwd` would run, and every tree the main-session sandbox
	 * lets a contained command write, as written and with links resolved.
	 */
	const outwardPlaces = (scope: OperatorYoloScope, callCwd: string): OutwardPlaces => {
		const workspace = canonicalizePath(cwd) ?? cwd;
		const roots = mainSandboxWritableRoots(workspace, effectiveScratchRoots(scope.scratchRoots, cwd));
		return {
			workspace,
			fileRoots: [...new Set(roots.flatMap((root) => [root, canonicalizePath(root) ?? root]))],
			cwd: canonicalizePath(callCwd) ?? callCwd,
			searchPath: bashSearchPath(),
		};
	};

	/**
	 * A call under the operator's yolo, judged the skip-permissions way (#407).
	 * What holds: the run's ceilings (write roots, an invalid approved policy,
	 * a required sandbox the host lacks), the yolo floor and operator-authored
	 * rules. Every other ask and block the net would raise is admitted, and the
	 * allow keeps the rail it passed over in its reasons for the audit.
	 */
	const evaluateTrueYolo = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorYoloScope,
	): SafetyPolicyDecision => {
		const call = normalizeCallPaths(rawCall);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		const base = baseDecision(call, classify(call), callCwd, posture, judgedCommand);
		const homes = settingsHomes(effectiveScratchRoots(scope.scratchRoots, cwd));
		const scanned = floorBlock(call, callCwd, judgedCommand, false, homes);
		// Unconfined yolo has no judge, and a script the floor cannot place or read is never refused outright (row 215), so
		// it runs as it did before.
		const floor = scanned?.ruleId === SCRIPT_UNPLACEABLE_RULE_ID ? null : scanned;
		// Unconfined yolo has no judge and admits every ask, so a call whose sourced file is unknown yet is held instead.
		if (floor?.ruleId === LOGIN_PATH_PENDING_RULE_ID)
			return gateDecision("block", base, { ...floor, reasons: [...floor.reasons, LOGIN_PATH_PENDING_YOLO_HOLD] });
		if (floor !== null) return gateDecision("block", base, floor);
		if (scope.worker === true && !EXECUTION_TOOLS.has(call.tool) && call.tool !== ToolNames.RunScript) {
			const targets = pathPolicyTargets(call, callCwd);
			const hit = startupPathHit(call, mutationCandidates(targets, callCwd, null, createPathWalkMemo()));
			if (hit !== null) return gateDecision("block", base, startupPathPolicyInput(hit));
		}
		const held: string[] = [];
		const required = yoloRequiredSandbox(rawCall, call, base.classification, judgedCommand, scope, () => ({
			...outwardPlaces(scope, callCwd),
			held,
		}));
		if (required === "refused" || required === "unsandboxed") {
			return gateDecision("block", base, {
				ruleId: YOLO_SANDBOX_REQUIRED_RULE_ID,
				reasonCode: YOLO_SANDBOX_REQUIRED_RULE_ID,
				reasons: [
					required === "unsandboxed"
						? YOLO_SANDBOX_NOT_LEFT
						: reachesOutward(call, base.classification, judgedCommand)
							? `${YOLO_SANDBOX_REFUSED_OUTWARD}${held.length > 0 ? `; this one stays inside because ${held.join("; ")}` : ""}`
							: YOLO_SANDBOX_REFUSED,
				],
				policySource: "builtin-classifier",
			});
		}
		const normal = evaluateCall(rawCall, posture, undefined, homes);
		if (normal.kind === "allow" || holdsAtYolo(normal)) return normal;
		const operator = operatorRuleBlock(call, callCwd, judgedCommand);
		if (operator !== null)
			return gateDecision(
				"block",
				{ ...base, classification: normal.classification, actionClass: normal.actionClass },
				operator,
			);
		const { rejection: _rejection, match: _match, ...rest } = normal;
		return {
			...rest,
			kind: "allow",
			reasonCode: `${YOLO_ADMITTED_REASON_PREFIX}${normal.reasonCode}`,
			reasons: [
				...normal.reasons,
				`yolo admits this call: ${normal.ruleId ?? normal.reasonCode} would ${normal.kind} at default and does not hold at yolo`,
			],
			// What the net could not read through is what System One's yolo gate records.
			...(normal.actionClass === "execute" ? { execRecognition: "unrecognized" as const } : {}),
		};
	};

	/**
	 * A call of the operator's own session at autonomy default (Phase 2c): the
	 * yolo floor first, then the net with damage control re-sorted and, for a
	 * contained call, the rails that exist only because PanCode cannot see what a
	 * command does left to the sandbox.
	 */
	const evaluateOperatorDefault = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorDefaultScope,
	): SafetyPolicyDecision => {
		const call = normalizeCallPaths(rawCall);
		const classification = classify(call);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		const floor = floorBlock(
			call,
			callCwd,
			judgedCommand,
			false,
			settingsHomes(effectiveScratchRoots(scope.scratchRoots, cwd)),
		);
		const pending =
			floor?.ruleId === LOGIN_PATH_PENDING_RULE_ID || floor?.ruleId === SCRIPT_UNPLACEABLE_RULE_ID ? floor : null;
		if (floor !== null && pending === null)
			return gateDecision("block", baseDecision(call, classification, callCwd, posture, judgedCommand), floor);
		const leavesSandbox = scope.sandbox && call.args?.unsandboxed === true && runsProjectCommand(call, judgedCommand);
		const normal = evaluateCall(rawCall, posture, {
			scratchRoots: effectiveScratchRoots(scope.scratchRoots, cwd),
			contained: scope.sandbox && containedShellCall(call, classification, judgedCommand),
			snapshots: scope.snapshots,
			...(scope.readOnly === true ? { readOnly: true as const } : {}),
			...(leavesSandbox ? { leavesSandbox: true as const } : {}),
		});
		// The floor could not place the sourced file yet, or could not place or read a script the call runs: whatever the net
		// would block stays blocked, an ask the net raises keeps its rule (leaving the sandbox, an operator-only change, a
		// damage-control finding) with this reason added, and an allow asks, so the safety judge decides it rather than the
		// launching PATH or an unread script. An operator's approval of this exact call already answered it. A contained
		// call stays contained if it runs.
		if (pending === null || normal.kind === "block") return normal;
		if (normal.kind === "ask" || posture === CONFIRMED_POSTURE)
			return { ...normal, reasons: [...normal.reasons, ...pending.reasons] };
		const { rejection: _rejection, match: _match, ...rest } = normal;
		return gateDecision("ask", rest, {
			...pending,
			...(normal.shellSandbox !== undefined ? { shellSandbox: normal.shellSandbox } : {}),
		});
	};

	/**
	 * The workspace `.git` floor rule (row 261) holds at every level, so a call judged without the operator's scope (a
	 * worker, a grant, a bare evaluation) meets it too; a call that already blocks keeps its own reason.
	 */
	const unscopedWorkspaceGit = (
		rawCall: ClassifierCall,
		normal: SafetyPolicyDecision,
		posture: string | undefined,
	): SafetyPolicyDecision => {
		if (normal.kind === "block" || (rawCall.tool !== ToolNames.Bash && rawCall.tool !== ToolNames.RunScript))
			return normal;
		const call = normalizeCallPaths(rawCall);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		// The scoped floor's own reading, the scripts the call runs included, narrowed to the `.git` rule.
		const floor = floorBlock(call, callCwd, judgedCommand, true);
		if (floor === null || floor.ruleId !== YOLO_FLOOR_RULE_IDS.workspaceGit) return normal;
		return gateDecision("block", baseDecision(call, normal.classification, callCwd, posture, judgedCommand), floor);
	};

	const evaluateScoped = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorScope | undefined,
	): SafetyPolicyDecision => {
		const decision = evaluateScopedReading(rawCall, posture, scope);
		const command = rawCall.tool === ToolNames.Bash ? commandArg(rawCall.args) : null;
		if (command === null || decision.kind === "block") return decision;
		// FX-46: a declared validation wrapper runs the rest of its line, so what it runs is judged as if written bare,
		// and the strictest reading stands; readings at the same verdict merge. An undeclared script stays opaque.
		const { callCwd } = commandUnderJudgment(normalizeCallPaths(rawCall));
		let result = decision;
		for (const inner of declaredWrapperReadings(command, callCwd)) {
			const through = evaluateScopedReading({ ...rawCall, args: { ...rawCall.args, command: inner } }, posture, scope);
			result = mergedWrapperReading(result, through, inner);
			if (result.kind === "block") break;
		}
		return result;
	};

	/**
	 * The call as judged so far (`current`, the command as written first) merged with a wrapper-stripped reading, never
	 * looser than either (row 261): the stricter verdict names the call (its rule, reason code and match). On a tie the
	 * reading already standing keeps its classification, and a stripped reading names the call only by a rule the standing
	 * one lacks, never by a code admission treats more kindly (`snapshot-recoverable`). Reasons are the union; a snapshot requirement and an unrecognized command from
	 * either reading stay, as does a test runner's consent. The sandbox is the standing reading's on a tie, since one
	 * added to an allow would let admission run it unasked, and on an escalation the stricter reading's, or the standing
	 * one's when it names none, the read-only box first.
	 */
	const mergedWrapperReading = (
		current: SafetyPolicyDecision,
		through: SafetyPolicyDecision,
		inner: string,
	): SafetyPolicyDecision => {
		const rank = (kind: SafetyPolicyDecision["kind"]) => (kind === "block" ? 2 : kind === "ask" ? 1 : 0);
		const escalates = rank(through.kind) > rank(current.kind);
		const own = escalates ? through : current;
		const other = escalates ? current : through;
		const note = `a declared validation wrapper runs the rest of its line, judged as ${inner.trim()}`;
		const reasons = [...new Set([...(escalates ? [note] : []), ...own.reasons, ...other.reasons])];
		const boxes = escalates ? [through.shellSandbox, current.shellSandbox] : [current.shellSandbox];
		const present = boxes.filter((box) => box !== undefined);
		const shellSandbox = present.find((box) => box.readOnly === true) ?? present[0];
		const rest: SafetyPolicyDecision = { ...own };
		delete rest.shellSandbox;
		delete rest.execRecognition;
		// On a tie the standing reading keeps its classification; the stripped one names the call only when it names a
		// rule the standing one does not (a damage-control or path match), or the standing code is one admission runs
		// unasked, and never with such a code itself.
		const kindly = (reading: SafetyPolicyDecision) =>
			reading.reasonCode === SNAPSHOT_RECOVERABLE_REASON_CODE || reading.reasonCode === SCRATCH_DISPOSABLE_REASON_CODE;
		const specific = (reading: SafetyPolicyDecision) =>
			reading.match !== undefined || reading.reasonCode.includes("damage-control:");
		const renames =
			!escalates &&
			through.kind === current.kind &&
			!kindly(through) &&
			(kindly(current) || (specific(through) && !specific(current)));
		if (renames) {
			delete rest.ruleId;
			delete rest.match;
			rest.reasonCode = through.reasonCode;
			if (through.ruleId !== undefined) rest.ruleId = through.ruleId;
			if (through.match !== undefined) rest.match = through.match;
		}
		const execRecognition =
			current.execRecognition === "unrecognized" || through.execRecognition === "unrecognized"
				? ("unrecognized" as const)
				: own.execRecognition;
		return {
			...rest,
			...(shellSandbox !== undefined ? { shellSandbox } : {}),
			...(execRecognition !== undefined ? { execRecognition } : {}),
			...(current.command !== undefined ? { command: current.command } : {}),
			...(current.recoverable === true || through.recoverable === true ? { recoverable: true as const } : {}),
			...(current.runsWorkspaceCode === true || through.runsWorkspaceCode === true
				? { runsWorkspaceCode: true as const }
				: {}),
			reasons,
		};
	};

	const evaluateScopedReading = (
		rawCall: ClassifierCall,
		posture: string | undefined,
		scope: OperatorScope | undefined,
	): SafetyPolicyDecision => {
		if (scope?.level === "default") return evaluateOperatorDefault(rawCall, posture, scope);
		const decision =
			scope === undefined
				? unscopedWorkspaceGit(rawCall, evaluateCall(rawCall, posture), posture)
				: evaluateTrueYolo(rawCall, posture, scope);
		// A command the operator's yolo admitted under `safety.sandbox: required`
		// runs in the main-session sandbox, whatever stage allowed it (#419, #407).
		if (decision.kind !== "allow" || scope?.scriptSandbox !== "sandboxed") return decision;
		const call = normalizeCallPaths(rawCall);
		const { callCwd, judgedCommand } = commandUnderJudgment(call);
		const places = () => outwardPlaces(scope, callCwd);
		if (yoloRequiredSandbox(rawCall, call, classify(call), judgedCommand, scope, places) !== "sandboxed") return decision;
		const shellSandbox = {
			workspace: canonicalizePath(cwd) ?? cwd,
			scratchRoots: effectiveScratchRoots(scope.scratchRoots, cwd),
		};
		return { ...decision, shellSandbox };
	};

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

	const engine: SafetyPolicyEngine = {
		evaluate(rawCall, posture, scope) {
			if (!WRITE_ROOT_TOOLS.has(rawCall.tool)) paths.refreshConfigSecrets();
			const oversized = oversizedPathToken(rawCall.args);
			if (oversized !== null) {
				return gateDecision("block", baseDecision(rawCall, classify(rawCall), cwd, posture, commandArg(rawCall.args)), {
					ruleId: OVERSIZED_PATH_RULE_ID,
					reasonCode: OVERSIZED_PATH_RULE_ID,
					reasons: [
						`an argument holds a path of more than ${MAX_PATH_SEGMENTS} segments, longer than any path the system can open; it is refused unexamined`,
					],
					policySource: "builtin-classifier",
				});
			}
			const gate = rawCall.tool === ToolNames.Verify ? taskGateUnderJudgment(rawCall) : null;
			const decision =
				gate === null ? evaluateScoped(rawCall, posture, scope) : evaluateTaskGate(rawCall, gate, posture, scope);
			// A judge's allow runs the asked call without a second admission, so an
			// ask counts as well as an allow; the refresh waits for the next typed write.
			if (decision.kind !== "block" && mayRewriteGitConfig(rawCall, decision, cwd)) gitControls.markStale();
			if (
				secretRead &&
				decision.kind === "allow" &&
				isOutboundWebTool(rawCall.tool) &&
				fetchCouldCarryLocalData(rawCall.args)
			) {
				return gateDecision("ask", decision, {
					ruleId: SECRET_READ_THEN_FETCH_RULE_ID,
					reasonCode: SECRET_READ_THEN_FETCH_RULE_ID,
					reasons: [
						`a secret-bearing file (${secretRead}) was read earlier in this session, and this fetch has headers, a body, a query, fragment, userinfo, or an opaque path segment or host label that could carry its contents outward`,
					],
					policySource: "builtin-classifier",
				});
			}
			// An ask counts: a judge's allow runs the read without a second admission.
			if (decision.kind !== "block" && secretRead === null) secretRead = secretBearingReadOf(rawCall);
			return decision;
		},
		writeTargetViolation(target) {
			if (writeRoots.length === 0) return null;
			const memo = createPathWalkMemo();
			return writeRootViolation(writeRoots, target, canonicalizeRawPath(target, writeRootCwd, memo), memo);
		},
		readablePath(target) {
			paths.refreshConfigSecrets();
			return evaluatePathPolicy(paths.zeroAccessPolicy, "read", target, cwd).kind === "allow";
		},
		informationFlow: () => informationFlow,
		flowRestrictionsFor(rawCall) {
			// Runs on every tool call. With no rules there is nothing to label, and the
			// cwd canonicalization below is a filesystem walk the call must not pay for.
			if (informationFlow.rules.length === 0) return null;
			return flowRestrictionsForCall(informationFlow, flowSourceCallFor(rawCall, cwd));
		},
		metadata() {
			return {
				version: 1,
				rulePackHash: rulePackHash(baseRules.rules),
				rulePackVersion: baseRules.version,
				activeRuleIds: sourcedRules.map((entry) => entry.rule.id),
				projectPolicyPath: projectPolicy.path,
				projectPolicyHash: projectPolicy.hash,
				projectPolicyValid: projectPolicy.valid,
				projectPolicyErrors: [...projectPolicy.errors, ...paths.pathPolicy.diagnostics],
				disableDefaultPathPolicy: projectPolicy.disableDefaultPathPolicy,
				workspaceTrustVerdict: projectPolicy.trustVerdict ?? "trusted",
				cwd,
			};
		},
	};
	return engine;
}

interface TaskGateUnderJudgment {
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
