// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import path from "node:path";
import { resolvePathBoundary } from "../../core/path-boundary.js";
import { canonicalizeExistingPath, canonicalizeRawPath, createPathWalkMemo } from "../../core/path-canonical.js";
import type { YoloScriptSandboxState } from "../../core/sandbox/main-session.js";
import { ToolNames } from "../../core/tool-names.js";
import type { ActionClass, Classification, ClassifierCall } from "./action-classifier.js";
import { classify } from "./action-classifier.js";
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
import { createEngineResort } from "./policy/resort.js";
import { createEngineScoped } from "./policy/scoped.js";
import { createEngineTaskGate } from "./policy/task-gate.js";
import { flowSourceCallFor } from "./policy-bash-paths.js";
import { commandArg } from "./policy-call-args.js";
import { MAX_PATH_SEGMENTS, OVERSIZED_PATH_RULE_ID, oversizedPathToken, rulePackHash } from "./policy-damage-scans.js";
import { pancodeOwnedTrees } from "./policy-pancode-trees.js";
import {
	createGitControlChecker,
	createStartupPathChecker,
	mayRewriteGitConfig,
	WRITE_ROOT_TOOLS,
	writeRootViolation,
} from "./policy-write-landing.js";
import type { LoadedProjectSafetyPolicy } from "./project-policy.js";
import { loadProjectSafetyPolicy } from "./project-policy.js";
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
import { activePancodeSkillRoots } from "./skill-authority.js";
import { gateProjectSafetyPolicy } from "./workspace-trust.js";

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

const POLICY_EVALUATION_ERROR_RULE_ID = "policy-evaluation-error";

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
	const paths = createEnginePathPolicies(projectPolicy, projectPolicyRoot);
	const informationFlow = compileEngineInformationFlow(cwd, projectPolicy, projectPolicyRoot);
	const { floorBlock } = createEngineFloor(cwd, ownedTrees, sourcedRules);
	const { authorityBlock, ownedResourceBlock, operatorRuleBlock } = createEngineAuthority(
		skillRoots,
		projectPolicy,
		paths,
	);
	const { resortDamageControl, workerContainedUnrecognized, settleDefault } = createEngineResort(
		cwd,
		workerSandboxContained,
		sourcedRules,
	);
	const { evaluateCall, yoloHeldDecision } = createEngineNet({
		cwd,
		writeRootCwd,
		writeRoots,
		writeRootsOsConfined,
		workerSandboxContained,
		gitControls,
		startupPathHit,
		settingsHomes,
		readExemptRoots,
		projectPolicy,
		sourcedRules,
		paths,
		authorityBlock,
		ownedResourceBlock,
		resortDamageControl,
		workerContainedUnrecognized,
		settleDefault,
	});
	const { evaluateScoped, evaluateOperatorDefault } = createEngineScoped({
		cwd,
		startupPathHit,
		settingsHomes,
		floorBlock,
		operatorRuleBlock,
		evaluateCall,
		yoloHeldDecision,
	});
	const { taskGateUnderJudgment, evaluateTaskGate } = createEngineTaskGate(cwd, {
		evaluateScoped,
		evaluateOperatorDefault,
	});

	const loggedEvaluationErrors = new Set<string>();
	const evaluateUnguarded: SafetyPolicyEngine["evaluate"] = (rawCall, posture, scope) => {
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
	};

	const engine: SafetyPolicyEngine = {
		evaluate(rawCall, posture, scope) {
			try {
				return evaluateUnguarded(rawCall, posture, scope);
			} catch (error) {
				const detail = error instanceof Error ? error.message : String(error);
				const key = `${rawCall.tool}:${detail}`;
				if (!loggedEvaluationErrors.has(key)) {
					loggedEvaluationErrors.add(key);
					process.stderr.write(`[pancode:safety] policy evaluation failed closed (${rawCall.tool}): ${detail}\n`);
				}
				return gateDecision(
					"block",
					baseDecision(
						rawCall,
						{
							actionClass: rawCall.tool === ToolNames.Bash ? "execute" : "unknown",
							reasons: [POLICY_EVALUATION_ERROR_RULE_ID],
						},
						cwd,
						posture,
						null,
					),
					{
						ruleId: POLICY_EVALUATION_ERROR_RULE_ID,
						reasonCode: POLICY_EVALUATION_ERROR_RULE_ID,
						reasons: [`safety policy evaluation failed closed (${detail}); the call was refused unexamined`],
						policySource: "builtin-classifier",
					},
				);
			}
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
