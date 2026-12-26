// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import path from "node:path";
import { artifactDefaultPath } from "../core/artifact-paths.js";
import { canonicalJson } from "../core/canonical-json.js";
import type { WorkerRecall } from "../domains/context/worker/recall.js";
import type { BudgetEconomicsPort } from "../domains/dispatch/contract.js";
import type { McpAttestedSkill } from "../domains/hub/skills/mcp-source.js";

/**
 * Worker-subprocess tool construction.
 *
 * The agent-tool adapter itself lives in `src/tools/agent-tools.ts` and is
 * shared with the orchestrator. This module owns only what is specific to a
 * worker subprocess: its own safety contract with per-run loop-detector state,
 * its registry factory, and the tool signature a worker attests.
 */

import { sha256Hex } from "../core/hash.js";
import { canonicalizePath, judgeByText } from "../core/path-canonical.js";
import { isSameOrDescendant } from "../core/path-containment.js";
import { writeBoundariesNameDist } from "../core/sandbox/worker-policy.js";
import {
	workerReadOnlyTargetViolation,
	workerSandboxConfinesWrites,
	workerSandboxWritesNothing,
} from "../core/sandbox/worker-process.js";
import { isHarnessExtensionToolName, type ToolName, ToolNames } from "../core/tool-names.js";
import { runtimeAttachesGateway } from "../core/tool-surface.js";
import type { MiddlewareHookRegistration, MiddlewareSnapshot } from "../domains/middleware/index.js";
import { createMiddlewareHostFromSnapshot } from "../domains/middleware/snapshot.js";
import { classify as classifyAction } from "../domains/safety/action-classifier.js";
import type { AdmissionGitContext } from "../domains/safety/admission.js";
import { type SafetyContract, toSafetyDecision } from "../domains/safety/contract.js";
import type { ToolDecisionInput } from "../domains/safety/decision-events.js";
import { recordToolDecision as emitToolDecision } from "../domains/safety/decision-events.js";
import type { WorkerFlowPolicyInput } from "../domains/safety/information-flow.js";
import { compileWorkerFlowPolicy, flowRestrictionsForCall } from "../domains/safety/information-flow.js";
import {
	createLoopState,
	type LoopDetectorState,
	observe as observeLoopState,
} from "../domains/safety/loop-detector.js";
import { flowSourceCallFor, pathPolicyTargets } from "../domains/safety/policy-bash-paths.js";
import { createSafetyPolicyEngine } from "../domains/safety/policy-engine.js";
import {
	type ProtectedArtifactState,
	protectedArtifactMutationBlockReason,
} from "../domains/safety/protected-artifacts.js";
import { isSubset, READONLY_SCOPE, WORKSPACE_SCOPE } from "../domains/safety/scope.js";
import { probeWorkspace } from "../domains/session/workspace/index.js";
import { DEFAULT_AUTONOMY_LEVEL } from "../lib/autonomy/autonomy.js";
import type { AgentLedgerPort } from "../lib/worker-wire/protocol.js";
import { envelopeSurfaceNames, wireParameterSchema } from "../tools/agent-tools.js";
import { assertRegisteredBuiltinTools, registerCoreTools } from "../tools/core-bootstrap.js";
import type { McpCapabilitySource } from "../tools/gateway/index.js";
import { registerHarnessExtensionTools } from "../tools/harness-extensions.js";
import { resolveMutationTarget } from "../tools/path-utils.js";
import type { RegistryDeps, ToolRegistry } from "../tools/registry/contract.js";
import { createRegistry } from "../tools/registry.js";

/** Host-owned terminal protocol, never an additional workspace capability. */
export const INTERNAL_HELPER_RESULT_TOOL = "pancode_submit_result";

/**
 * Build a worker-local SafetyContract that owns its own loop-detector state.
 * The state is per-worker-run (one subprocess per run) so two concurrent
 * workers do not share counts. The detector matches the orchestrator's
 * behaviour and forwards structural tool decisions to the run journal (#434).
 */
interface WorkerSafetyOptions {
	cwd?: string;
	/** Exact artifact required by the admitted architect contract; never a general write grant. */
	requiredArtifactPath?: string;
	writeRoots?: ReadonlyArray<string>;
	/** The worker's OS sandbox confines its commands to `writeRoots`. */
	writeRootsOsConfined?: boolean;
	/** Every command the worker spawns runs in an OS sandbox confining its writes to the worker's own roots. */
	sandboxConfinesWrites?: boolean;
	/** Trees the worker's sandbox lets it read outside its workspace. */
	readExemptRoots?: ReadonlyArray<string>;
	protectedArtifactState?: ProtectedArtifactState;
	flowPolicy?: WorkerFlowPolicyInput;
	taskWorktreeRoot?: string;
}

/**
 * An architect run's plan lives at its contract path. A plan artifact spelled elsewhere ("PLAN.md" because the task
 * said so) would fail the contract after the document was written, so it is refused up front; the caller moves the
 * plan if it wants it elsewhere (row 295).
 */
function architectPlanPathRefusal(
	required: { cwd: string; path: string } | undefined,
	tool: string,
	args: Readonly<Record<string, unknown>> | undefined,
): string | null {
	if (required === undefined || tool !== ToolNames.Artifact || args?.kind !== "plan") return null;
	const defaultPlanPath = artifactDefaultPath("plan");
	const spelled = typeof args.path === "string" ? args.path.trim() : "";
	const effective = spelled.length > 0 ? spelled : defaultPlanPath;
	const workspace = canonicalizePath(required.cwd);
	const pinned = workspace === null ? null : path.resolve(workspace, required.path);
	const requiredLanding = resolveMutationTarget(required.path, required.cwd).physical;
	if (workspace === null || pinned === null || !isSameOrDescendant(pinned, workspace) || requiredLanding !== pinned) {
		return `This architect run's plan contract path ${required.path} cannot be resolved cleanly inside the workspace, so the plan artifact call was refused.`;
	}
	const effectiveLanding = resolveMutationTarget(effective, required.cwd).physical;
	if (effectiveLanding === pinned) return null;
	const targetDescription = spelled.length > 0 ? spelled : `${defaultPlanPath} (the pathless default)`;
	if (required.path === defaultPlanPath) {
		return `This architect run's plan goes to its contract path ${required.path}, not ${targetDescription}. Call artifact with kind="plan" and no path (or path=${JSON.stringify(required.path)}).`;
	}
	return `This architect run's plan goes to its contract path ${required.path}, not ${targetDescription}. Call artifact with kind="plan" and path=${JSON.stringify(required.path)}.`;
}

export function createWorkerSafety(options: WorkerSafetyOptions = {}): SafetyContract {
	let loopState: LoopDetectorState = createLoopState();
	const recordToolDecision = (input: ToolDecisionInput): void => {
		emitToolDecision(input);
	};
	const policyEngine = createSafetyPolicyEngine({
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		...(options.writeRoots !== undefined ? { writeRoots: options.writeRoots } : {}),
		...(options.writeRootsOsConfined === true ? { writeRootsOsConfined: true } : {}),
		...(options.sandboxConfinesWrites === true ? { workerSandboxConfinesWrites: true } : {}),
		...(options.readExemptRoots !== undefined ? { readExemptRoots: options.readExemptRoots } : {}),
	});
	const informationFlow =
		options.flowPolicy === undefined
			? policyEngine.informationFlow()
			: compileWorkerFlowPolicy(options.flowPolicy, options.taskWorktreeRoot);
	const protectedArtifactState: ProtectedArtifactState = {
		artifacts: structuredClone(options.protectedArtifactState?.artifacts ?? []),
	};
	const workerCwd = options.cwd ?? process.cwd();
	const canonicalWriteRoots = (options.writeRoots ?? []).map((root) => {
		const resolved = path.resolve(workerCwd, root);
		const trimmed = resolved.length > 1 ? resolved.replace(/\/+$/u, "") : resolved;
		return canonicalizePath(trimmed) ?? trimmed;
	});
	const distTargetViolation = (target: string): string | null => {
		const base = canonicalizePath(workerCwd);
		const candidate = canonicalizePath(path.resolve(workerCwd, target));
		if (base === null || candidate === null) return null;
		const distDir = path.join(base, "dist");
		if (!isSameOrDescendant(candidate, distDir)) return null;
		if (writeBoundariesNameDist(distDir, canonicalWriteRoots, base)) return null;
		return `worker: '${target}' is inside dist/, which workers may not write unless write_roots names dist/ explicitly`;
	};
	const requiredArtifact =
		options.requiredArtifactPath === undefined ? undefined : { cwd: workerCwd, path: options.requiredArtifactPath };
	const safety: SafetyContract = {
		classify: (call) => classifyAction(call),
		evaluate(call, posture, scope) {
			const protectedReason = protectedArtifactMutationBlockReason(protectedArtifactState, call.tool, call.args);
			const planReason =
				protectedReason === null ? architectPlanPathRefusal(requiredArtifact, call.tool, call.args) : null;
			const distReason =
				protectedReason === null && planReason === null
					? (pathPolicyTargets(call, workerCwd)
							.filter((target) => target.operation === "write" || target.operation === "delete")
							.map((target) => distTargetViolation(target.path))
							.find((reason) => reason !== null) ?? null)
					: null;
			const blockReason = protectedReason ?? planReason ?? distReason;
			if (blockReason !== null) {
				const ruleId =
					protectedReason !== null
						? "protected-artifact"
						: planReason !== null
							? "architect-plan-path"
							: "worker-dist-readonly";
				const short =
					protectedReason !== null
						? "protected artifact blocked"
						: planReason !== null
							? "plan path refused"
							: "worker dist write refused";
				const classification = classifyAction(call);
				const rejection = {
					short,
					detail: blockReason,
					hints: [],
				};
				const metadata = policyEngine.metadata(posture);
				const policy = {
					kind: "block" as const,
					classification,
					tool: call.tool,
					actionClass: classification.actionClass,
					reasons: [...classification.reasons, blockReason],
					ruleId,
					reasonCode: ruleId,
					cwd: metadata.cwd,
					policySource: "builtin-classifier" as const,
					rejection,
					...(posture !== undefined ? { posture } : {}),
				};
				return { kind: "block", classification, rejection, policy };
			}
			// A permit that inherited the operator's yolo is judged the true yolo way (#407).
			return toSafetyDecision(policyEngine.evaluate(call, posture, scope));
		},
		observeLoop(key, now) {
			const [next, verdict] = observeLoopState(loopState, key, now ?? Date.now());
			loopState = next;
			return verdict;
		},
		scopes: { readonly: READONLY_SCOPE, workspace: WORKSPACE_SCOPE },
		isSubset,
		policy: {
			informationFlow: () => informationFlow,
			// With no rules there is nothing to label, and resolving the call's cwd
			// is a filesystem walk every worker edit and write would pay for.
			flowRestrictionsFor: (rawCall) =>
				informationFlow.rules.length === 0
					? null
					: flowRestrictionsForCall(informationFlow, flowSourceCallFor(rawCall, options.cwd ?? process.cwd())),
			metadata: (posture) => policyEngine.metadata(posture),
			writeTargetViolation: (target) =>
				workerReadOnlyTargetViolation(target) ?? distTargetViolation(target) ?? policyEngine.writeTargetViolation(target),
			...(requiredArtifact !== undefined
				? {
						artifactTargetViolation: (target: string) =>
							workerReadOnlyTargetViolation(target, requiredArtifact) ??
							distTargetViolation(target) ??
							policyEngine.writeTargetViolation(target),
					}
				: {}),
			allowsObservationPath: (path) => policyEngine.readablePath(path),
		},
		decisions: { recordToolCall: recordToolDecision },
	};
	return {
		...safety,
		// Another computer hears of a call after the user's yes, so all that judges it here takes a path by its text.
		evaluate: (call, posture, scope) => judgeByText(() => safety.evaluate(call, posture, scope)),
	};
}

export function createWorkerToolRegistry(
	middlewareSnapshot?: MiddlewareSnapshot,
	safety: SafetyContract = createWorkerSafety(),
	skillLoaderOptions?: {
		noSkills?: boolean;
		skillPaths?: string[];
		trustProjectCompatRoots?: boolean;
		/** The MCP skill manifests the run's admission attested; a worker lists no other MCP skill. */
		mcpSkills?: ReadonlyArray<McpAttestedSkill>;
	},
	hookRegistrations?: ReadonlyArray<MiddlewareHookRegistration>,
	readOnly?: boolean,
	onMiddlewareEffects?: RegistryDeps["onMiddlewareEffects"],
	agentLedger?: AgentLedgerPort,
	workerRecall?: WorkerRecall,
	/** The run's Git allowance and attested task worktree; absent means git inspect. */
	git?: AdmissionGitContext,
	executeAutonomy?: "yolo",
	/** The run's information-flow ledger; absent means an unrestricted run. */
	flow?: RegistryDeps["flow"],
	/** The worker-local MCP source, present only when the permit attests MCP capabilities. */
	mcpSource?: (registry: ToolRegistry) => McpCapabilitySource,
	/** Applies protect_path effects of awaited hooks, which run after the guard's own step. */
	absorbAwaitedEffects?: RegistryDeps["absorbAwaitedEffects"],
	/** The dispatch's store tag grant (M-31); absent leaves the store read-only. */
	storeGrant?: { tags: ReadonlyArray<string>; dispatchRunId?: string },
	/** The run's own economics view for context(scope=budget): its envelope, the session's facts withheld (S16). */
	budgetEconomics?: BudgetEconomicsPort,
): ToolRegistry {
	// A worker always gets a middleware contract, even without a snapshot from
	// the orchestrator, because the loop guard rides on it as a before_tool
	// registration. An empty snapshot evaluates no declarative rules, matching
	// the former no-middleware behavior.
	const { contract: middleware, registrar } = createMiddlewareHostFromSnapshot(
		middlewareSnapshot ?? { version: 1, rules: [] },
	);
	for (const registration of hookRegistrations ?? []) {
		registrar.registerHook(registration);
	}
	// Execute authority comes only from the host-bound permit; read-only still dominates.
	const registry = createRegistry({
		safety,
		middleware,
		principal: "worker",
		autonomy: () => DEFAULT_AUTONOMY_LEVEL,
		...(executeAutonomy !== undefined ? { workerExecuteAutonomy: executeAutonomy } : {}),
		workerShellConfined: workerSandboxConfinesWrites,
		...(readOnly === true ? { readOnly: true, readOnlyShellConfined: workerSandboxWritesNothing } : {}),
		...(onMiddlewareEffects ? { onMiddlewareEffects } : {}),
		...(git !== undefined ? { git } : {}),
		...(flow !== undefined ? { flow } : {}),
		...(absorbAwaitedEffects !== undefined ? { absorbAwaitedEffects } : {}),
	});
	// The ledger tool registers unconditionally. attestedToolNames reports the
	// names a bare registry produces, so a conditional registration would drift
	// the signature and fail admission; only the injected port varies, and a run
	// without one answers that it has no coordination ledger. The explicit flag
	// is what keeps that true now that the session registry omits the tool.
	const registration = registerCoreTools(registry, {
		...(mcpSource !== undefined ? { mcpCapabilities: mcpSource(registry) } : {}),
		includeLedgerTools: true,
		...(readOnly === true ? { readOnly: true } : {}),
		...(storeGrant !== undefined && storeGrant.tags.length > 0 ? { storeGrant } : {}),
		...(workerRecall ? { workerRecall } : {}),
		...(budgetEconomics ? { getBudgetEconomics: budgetEconomics } : {}),
		// A fresh probe of the worker's own cwd; nothing is saved into the dispatching session.
		workerWorkspace: () => probeWorkspace(process.cwd()),
		// The worker asks the window itself: under the default isolation only its commands are sandboxed.
		workerWindow: async () => (await import("../tools/window-map.js")).workerWindowView(),
		...(agentLedger ? { agentLedger } : {}),
		// A worker cannot install a skill or reach the operator who could, so
		// its skill listing carries installed (or bound) skills only; the
		// marketplace is the orchestrator's to offer.
		skillMarketplace: false,
		getSkillLoaderOptions: () => ({
			trustProjectCompatRoots: skillLoaderOptions?.trustProjectCompatRoots === true,
			disableDiscovery: skillLoaderOptions?.noSkills === true,
			...(skillLoaderOptions?.skillPaths && skillLoaderOptions.skillPaths.length > 0
				? { explicitSkillPaths: skillLoaderOptions.skillPaths }
				: {}),
			mcp: { attested: skillLoaderOptions?.mcpSkills ?? [] },
		}),
	});
	assertRegisteredBuiltinTools(registry, registration, false);
	registerHarnessExtensionTools(registry);
	return registry;
}

/**
 * A worker SafetyContract that compiles its policy on first use. The private registries behind the attested names and
 * schemas only project names and specs, so they keep canonical registration and extension verification without
 * compiling an unused policy; executable worker registries still construct their safety contract eagerly.
 */
function deferredWorkerSafety(): SafetyContract {
	let safety: SafetyContract | undefined;
	const resolveSafety = (): SafetyContract => (safety ??= createWorkerSafety());
	return {
		classify: (call) => resolveSafety().classify(call),
		evaluate: (call, posture, scope) => resolveSafety().evaluate(call, posture, scope),
		observeLoop: (key, now) => resolveSafety().observeLoop(key, now),
		get scopes() {
			return resolveSafety().scopes;
		},
		isSubset: (worker, orchestrator) => resolveSafety().isSubset(worker, orchestrator),
		get policy() {
			// biome-ignore lint/style/noNonNullAssertion: createWorkerSafety always sets policy; the optional member is the contract shape, not this value.
			return resolveSafety().policy!;
		},
		get decisions() {
			return resolveSafety().decisions;
		},
	};
}

/**
 * Native worker registries receive no DispatchContract, so no worker runtime
 * mediates nested PanCode dispatch. A constant, not a lookup: there is nothing to
 * vary by runtime, and a parameter would imply otherwise.
 */
interface AttestedToolIdentityInput {
	allowedTools: ReadonlyArray<ToolName>;
	helperResult?: true;
	/** False when the resolved runtime mediates no tool calls at all. */
	toolsSupported: boolean;
	agentId?: string;
	task?: string;
	/**
	 * The resolved runtime. Its tool loop decides whether `gateway` rides on
	 * the surface, the same rule dispatch admission applies. Absent means a
	 * native runtime, which attaches it.
	 */
	runtime?: { readonly kind: string; readonly id: string };
}

/**
 * The tool names a worker signs and announces before model execution, in the order the projection produced them. The
 * orchestrator compares the signature against the surface the plan approved, so a worker whose registry resolved a
 * different tool set is refused rather than run.
 */
export function attestedToolNames(input: AttestedToolIdentityInput): string[] {
	if (!input.toolsSupported || input.allowedTools.length === 0) {
		return input.helperResult === true && input.toolsSupported ? [INTERNAL_HELPER_RESULT_TOOL] : [];
	}
	// The envelope's names this build serves, as resolveAgentTools attaches them: no second narrowing (fleet M7).
	const names = envelopeSurfaceNames(bareWorkerToolRegistry(input.allowedTools), input.allowedTools);
	// The registry projection attaches `gateway` for any gateway-placed
	// capability it admits. An external agent loop is never offered it, and
	// dispatch admission leaves it off that surface, so the worker must too or
	// every such run is refused for tool surface drift (#449).
	const attachesGateway =
		input.runtime === undefined ||
		runtimeAttachesGateway(input.runtime) ||
		input.allowedTools.includes(ToolNames.Gateway);
	return [
		...(attachesGateway ? names : names.filter((name) => name !== ToolNames.Gateway)),
		...(input.helperResult === true && input.toolsSupported ? [INTERNAL_HELPER_RESULT_TOOL] : []),
	];
}

let bareRegistry: ToolRegistry | undefined;

/**
 * The registry both sides attest `names` from: one per process, which a worker builds before its spec arrives. The
 * operator can enable or update an extension at any time, so names with an extension tool among them get a fresh one.
 */
export function bareWorkerToolRegistry(names: ReadonlyArray<string> = []): ToolRegistry {
	if (names.some(isHarnessExtensionToolName)) return createWorkerToolRegistry(undefined, deferredWorkerSafety());
	bareRegistry ??= createWorkerToolRegistry(undefined, deferredWorkerSafety());
	return bareRegistry;
}

/**
 * Digest of the model-facing parameter schemas behind a signed name list. The name signature cannot see a tool whose
 * name stayed while its parameters changed (another build, or another version of an extension, on a fleet host), so the
 * worker announces this beside it and the orchestrator computes it for the names it approved. A name a bare registry
 * does not hold, such as the helper result tool or an MCP capability, hashes as null.
 */
export function attestedToolSchemaSignature(names: ReadonlyArray<string>): string {
	if (names.length === 0) return sha256Hex("pancode.toolSchemas:[]");
	const registry = bareWorkerToolRegistry(names);
	const entries = [...new Set(names)].sort().map((name) => {
		const spec = registry.get(name as ToolName);
		return { name, parameters: spec ? wireParameterSchema(spec.modelParameters ?? spec.parameters) : null };
	});
	return sha256Hex(`pancode.toolSchemas:${canonicalJson(entries)}`);
}
