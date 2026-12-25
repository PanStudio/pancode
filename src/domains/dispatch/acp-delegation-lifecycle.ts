// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * ACP delegation admission and prompt staging: the refusals a peer target owes before it starts, and the
 * lifecycle stage (admission, path scope, bounded persona, opted-in project context, prompt hashes) the
 * delegated run seals. Lifted from createDispatchBundle; the bundle passes its agents, safety, project
 * context and ledger assignment reader.
 */

import { assertOwnerBoundAntigravity, isAntigravityAcp } from "../../core/antigravity-profile.js";
import { delegationAgentFor, isAntigravityConnection } from "../../core/delegation-agents.js";
import { sha256Hex } from "../../core/hash.js";
import { agentRole, type RoleWant, resolveRoute } from "../../core/routes.js";
import { DEFAULT_DELEGATION_TURN_TIMEOUT_MS } from "../../core/settings-schema.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import type { WorkerPromptMessage } from "../../lib/worker-wire/spec-contract.js";
import type { AgentsContract } from "../agents/contract.js";
import type { AgentProjectContextTier } from "../agents/spec.js";
import type { ConfigContract } from "../config/contract.js";
import type { ContextContract } from "../context/contract.js";
import { acpAgentServesRecipeClass, type ProvidersContract } from "../providers/index.js";
import type { SafetyContract } from "../safety/contract.js";
import { type DispatchAdmissionStage, requestOriginFor, resolveDelegationAdmissionStage } from "./admission-scope.js";
import type { LedgerAssignment } from "./agent-ledger.js";
import {
	connectionUsabilityProblem,
	dispatchRouteLayers,
	type MeasuredRouteContext,
	nativeTargetUsabilityProblem,
} from "./connection-resolution.js";
import type { DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { dispatchResultContract } from "./execution-role.js";
import { type DispatchPathScope, resolveDispatchPathScope } from "./path-scope.js";
import { routeResolutionSummary } from "./route-decision.js";
import { orderTargets } from "./route-order.js";
import { workerLimitsLine } from "./run-limits.js";
import { acpRuntimeLimitations } from "./runtime-enforceability.js";
import type {
	DispatchRequestOrigin,
	RunBriefingProvenance,
	RunPersonaOverride,
	RunPipelineProvenance,
	RunProjectContextProvenance,
} from "./types.js";
import {
	assertWorkerContextRequest,
	briefingProvenanceFor,
	buildDynamicPromptMessages,
	hasCallerPersonaOverride,
	personaOverrideFor,
	pipelineProvenanceFor,
	projectContextProvenanceFor,
	projectPortablePeerHandbook,
	promptCompositionHash,
	promptHash,
	readWorkspaceRootFacts,
	workerPersonaBody,
	workerProjectPrompt,
} from "./worker-dynamic-prompt.js";

interface AcpDelegationLifecycleStage {
	admission: DispatchAdmissionStage;
	pathScope: DispatchPathScope;
	agentConfig: ReturnType<ConfigContract["get"]>["integrations"]["externalAgents"]["entries"][number];
	cwd: string;
	systemPrompt: string;
	/** Null for a peer dispatched as itself, which has no recipe. */
	recipeRevisionHash: string | null;
	dynamicPromptMessages: ReadonlyArray<WorkerPromptMessage>;
	compiledPromptHash: string | null;
	staticCompositionHash: string | null;
	sessionShellHash: string | null;
	dynamicHash: string | null;
	promptSignature: string | null;
	/** External ACP tool inventory is not observable; null is an explicit unknown, never a synthetic empty surface. */
	toolSignature: null;
	runtimeLimitations: string[];
	requestOrigin: DispatchRequestOrigin;
	pipeline: RunPipelineProvenance | null;
	briefing: RunBriefingProvenance | null;
	personaOverride: RunPersonaOverride | null;
	/** Decision refs sealed on the request by the dispatch tool; null when the parent board was empty. */
	decisionRefs: ReadonlyArray<string> | null;
	projectContext: RunProjectContextProvenance;
	/** ACP delegation bypasses the worker prompt compiler entirely, so this is always []. */
	rulesApplied: string[];
	/** ACP delegation bypasses the worker prompt compiler entirely, so this is always false. */
	operatorProfileApplied: boolean;
	autonomy: AutonomyLevel;
	/** The run may change no user file: the request or its recipe says so, and the mediator denies every write and command. */
	readOnly: boolean;
}

interface AcpDelegationLifecycleScope {
	agents: AgentsContract;
	safety: SafetyContract;
	projectContext: ContextContract | undefined;
	ledgerAssignmentsFor: (req: DispatchRequest, scope: DispatchPathScope) => ReadonlyArray<LedgerAssignment>;
}

type DelegationRoute = Pick<
	DispatchRequest,
	"delegationAgentId" | "model" | "thinkingLevel" | "routeFrom" | "routeSkipped" | "routeResolution"
>;

function acpPeerIdFromConnection(connectionId: string): string | null {
	if (connectionId.startsWith("acp:")) return connectionId.slice("acp:".length);
	if (connectionId.startsWith("delegation:")) return connectionId.slice("delegation:".length);
	return null;
}

/**
 * The ACP peer a request runs on, settled before admission branches, or null for a native route.
 * A request naming a peer entry as its agent runs on that peer (still reading a matching `route` target for its model
 * and thinking level). Otherwise the agent's route resolves through the shared route table: a target whose connection
 * is `acp:<entry id>` (or a plan-pinned `delegation:<entry id>`, or an Antigravity connection) routes the agent to
 * that peer with the target's model and thinking level.
 */
function acpDelegationRoute(
	req: DispatchRequest,
	settings: EffectiveSettings,
	providers: ProvidersContract,
	wants: RoleWant = "balanced",
	measured?: MeasuredRouteContext,
): (DelegationRoute & { nativeRouteDropped?: true }) | null {
	if (req.delegationAgentId) return null;
	if (!settings) return null;
	const entries = settings.integrations.externalAgents?.entries ?? [];
	const directPeer = entries.some((entry) => entry.id === req.agentId);
	if (!directPeer && req.workerRuntime !== undefined) return null;
	const layers = dispatchRouteLayers(req, settings);
	const statuses = new Map(providers.list().map((status) => [status.connection.id, status]));
	const applyRequestOverrides = req.route === undefined && req.connection === undefined;
	let resolution = resolveRoute(agentRole(req.agentId, wants), {
		layers,
		unusable(target, _spec, origin) {
			const peerId = acpPeerIdFromConnection(target.connection);
			if (peerId !== null) {
				if (directPeer && peerId !== req.agentId) return `route targets '${peerId}', not '${req.agentId}'`;
				return peerId && delegationAgentFor(settings, peerId) !== undefined
					? null
					: `ACP delegation agent '${peerId}' not configured`;
			}
			if (directPeer) {
				return target.connection === req.agentId ? null : `route targets '${target.connection}', not '${req.agentId}'`;
			}
			if (isAntigravityConnection(settings, target.connection)) {
				return connectionUsabilityProblem(statuses.get(target.connection));
			}
			// A native target that cannot run must not head the chain, or a peer listed after it is never reached.
			return nativeTargetUsabilityProblem(target, req, providers, {
				applyRequestModelOverrides: applyRequestOverrides,
				namedForCall: origin?.scope === "call",
			});
		},
	});
	if (resolution.status === "routed" && resolution.order === "measured" && measured !== undefined) {
		const ordered = orderTargets(resolution.targets, (target) => {
			const peerId = acpPeerIdFromConnection(target.connection);
			if (peerId !== null) {
				return measured.samplesFor({
					role: req.agentId,
					connection: `delegation:${peerId}`,
					model: target.model ?? peerId,
					thinkingLevel: target.thinkingLevel ?? null,
					host: "local",
				});
			}
			const conn = settings.connections.find((entry) => entry.id === target.connection);
			return measured.samplesFor({
				role: req.agentId,
				connection: target.connection,
				model: target.model ?? conn?.defaultModel ?? null,
				thinkingLevel: target.thinkingLevel ?? "off",
				host: measured.hostId,
			});
		});
		resolution = { ...resolution, targets: ordered.targets, reasons: ordered.reasons };
	}
	const first = resolution.targets[0];
	if (first === undefined) return directPeer ? { delegationAgentId: req.agentId } : null;
	const peerFromPrefix = acpPeerIdFromConnection(first.connection);
	const antigravity = peerFromPrefix === null && isAntigravityConnection(settings, first.connection);
	const delegationAgentId = peerFromPrefix ?? (antigravity ? first.connection : directPeer ? req.agentId : null);
	if (delegationAgentId === null) return null;
	const head = resolution.steps.find((step) => step.skipped === null);
	const routeFrom = req.routeFrom ?? (head !== undefined ? `${head.scope}:${head.key}` : undefined);
	const routeSkipped = resolution.steps
		.filter((step) => step.skipped !== null)
		.map((step) => ({ target: step.target, reason: step.skipped as string }));
	const model =
		(applyRequestOverrides ? req.model : undefined) ??
		first.model ??
		(antigravity ? settings.connections.find((entry) => entry.id === first.connection)?.defaultModel : undefined);
	const rawThinking = (applyRequestOverrides ? req.thinkingLevel : undefined) ?? first.thinkingLevel;
	const thinkingLevel =
		rawThinking !== null && rawThinking !== undefined && rawThinking !== "off" ? rawThinking : undefined;
	const routeResolution =
		req.routeResolution ??
		routeResolutionSummary({
			role: req.agentId,
			resolution,
			connection: `delegation:${delegationAgentId}`,
			model: model ?? delegationAgentId,
			thinkingLevel: thinkingLevel ?? null,
			host: "local",
			position: 0,
		});
	return {
		delegationAgentId,
		...(model != null ? { model } : {}),
		...(thinkingLevel != null ? { thinkingLevel } : {}),
		...(routeFrom !== undefined ? { routeFrom } : {}),
		...(routeSkipped.length > 0 ? { routeSkipped } : {}),
		routeResolution,
		nativeRouteDropped: true,
	};
}

/** `req` with an ACP route applied; a route found through `route` or `connection` carries neither on. */
export function withAcpDelegationRoute(
	req: DispatchRequest,
	settings: EffectiveSettings,
	providers: ProvidersContract,
	wants?: RoleWant,
	measured?: MeasuredRouteContext,
): DispatchRequest {
	const route = acpDelegationRoute(req, settings, providers, wants, measured);
	if (route === null) return req;
	const { nativeRouteDropped, ...fields } = route;
	if (nativeRouteDropped !== true) return { ...req, ...fields };
	const { route: _route, connection: _connection, model: _model, thinkingLevel: _thinking, ...rest } = req;
	return { ...rest, ...fields };
}

export function resolveAcpDelegationLifecycle(
	{ agents, ledgerAssignmentsFor, projectContext, safety }: AcpDelegationLifecycleScope,
	req: DispatchRequest,
	settings: EffectiveSettings,
): AcpDelegationLifecycleStage {
	const agentId = req.delegationAgentId;
	if (!agentId) throw new Error("dispatch: missing delegationAgentId");
	if (hasCallerPersonaOverride(req)) {
		throw new Error(`dispatch: persona overrides are not allowed for ACP delegation agent '${agentId}'`);
	}
	if (req.workerRuntime !== undefined) {
		throw new Error(
			`dispatch: delegation admission refused: ACP delegation agent '${agentId}' runs its own route and cannot honour runtime '${req.workerRuntime}'; drop the flag or dispatch a native agent`,
		);
	}
	const spec = req.agentId ? agents.getSpec(req.agentId) : null;
	// A summary allowance on a recipe with no summary field fails here, before the external agent is started.
	if (req.agentId) dispatchResultContract(req, spec);
	assertWorkerContextRequest(req, false);
	if (req.storeTags !== undefined && req.storeTags.length > 0) {
		throw new Error(
			"dispatch: store tags cannot be granted to an ACP delegation connection; the external agent has no PanCode store tool. Dispatch to a native worker.",
		);
	}
	if (!settings) throw new Error("dispatch: effective settings required for ACP delegation");
	const configured = delegationAgentFor(settings, agentId);
	if (!configured) throw new Error(`dispatch: ACP delegation agent '${agentId}' not configured`);
	if (isAntigravityConnection(settings, agentId) && !isAntigravityAcp(configured)) {
		throw new Error(
			`dispatch: connection '${agentId}' runs Antigravity, but integrations.externalAgents entry '${agentId}' does not run \`agy acp\`; rename the entry or point it at agy`,
		);
	}
	const antigravity = isAntigravityAcp(configured);
	// A shadow or internal recipe is PanCode's own helper and stays off external agents, except a read-only shadow
	// recipe on agy, which the read-only gate below admits only where PanCode denies agy's writes and commands.
	const readOnlyShadow = spec?.audience === "shadow" && spec.capabilityClass === "read-only";
	if ((spec?.audience === "shadow" || spec?.audience === "internal") && !(antigravity && readOnlyShadow)) {
		throw new Error(`dispatch: shadow or internal agent '${req.agentId}' cannot run on external ACP agent '${agentId}'`);
	}
	if (antigravity && req.agentId !== agentId && spec && !acpAgentServesRecipeClass(spec.capabilityClass)) {
		throw new Error(
			`dispatch: '${req.agentId}' is a ${spec.capabilityClass} recipe and cannot run on Antigravity '${agentId}', which serves workspace-edit and read-only recipes only: agy runs its own tools, so the PanCode tools a ${spec.capabilityClass} run relies on never reach it; route '${req.agentId}' to a native connection`,
		);
	}
	if (antigravity) assertOwnerBoundAntigravity(configured, req.cwd ?? process.cwd());
	const toolGovernance = configured.toolGovernance ?? "pancode-policy";
	const readOnly = req.readOnly === true || spec?.capabilityClass === "read-only";
	// A peer asks only about the calls it chooses to, so read-only work goes to the one peer seen to ask before every
	// write and command: agy in its default mode (ten turns on agy 1.5.19: file write, edit, delete, shell command,
	// script, write outside the project, background command, subagent write, git commit, git status). The mediator
	// denies each of those under readOnly. agy's reads and its subagent start run unasked. agent-managed leaves agy in
	// its own mode and approves what it asks, so nothing is enforced there.
	if (readOnly && !(antigravity && toolGovernance !== "agent-managed")) {
		throw new Error(
			antigravity
				? `dispatch: Antigravity '${agentId}' cannot run read-only work under toolGovernance='agent-managed': agy approves its own calls there, so PanCode cannot deny its writes and commands; choose pancode-policy or deny-all governance`
				: `dispatch: ACP delegation agent '${agentId}' cannot run read-only work: a peer's permission requests cover only the calls it chooses to ask about, so PanCode cannot keep it from changing user files; choose a native, claude-sdk, codex-cli or Antigravity connection`,
		);
	}
	// Operator decision Q6: agent-managed governance approves every call the
	// peer asks about, so PanCode mediates nothing and the run needs the
	// operator's explicit trust.
	if (toolGovernance === "agent-managed" && configured.trustedUnmediated !== true) {
		throw new Error(
			`dispatch: ACP delegation agent '${agentId}' uses toolGovernance='agent-managed', so PanCode cannot mediate its tool calls and it is refused write-capable work; choose pancode-policy or deny-all governance, or set trustedUnmediated: true on integrations.externalAgents.entries '${agentId}' to accept the agent's own authority`,
		);
	}
	const admission = resolveDelegationAdmissionStage(req, safety);
	const autonomy = "default";
	const cwd = req.cwd ?? process.cwd();
	const pathScope = resolveDispatchPathScope(req);
	// A role routed to a peer carries its own persona; a peer dispatched as itself has no recipe to send.
	const roleRecipe = req.agentId !== agentId ? (agents.get(req.agentId) ?? null) : null;
	const roleSpec = req.agentId !== agentId ? spec : null;
	const personaBody = workerPersonaBody(req, roleRecipe, false);
	// ACP owns an unknown external tool inventory, so it receives the raw
	// bounded persona rather than a native PanCode schema-harness claim.
	const systemPrompt = personaBody;
	// ACP delegation defaults to no project context: repo conventions and
	// invariants never leave the machine unless this agent's config opts in
	// with projectContext: "bounded". Schematized handbooks use the portable
	// peer handbook projection over already-approved project sources only
	// (role/path filtered, PanCode-only and orchestrator rules stripped,
	// bounded in chars and UTF-8 bytes); ordinary prose preserves the bounded
	// authored preload fallback. No derived verification supplement is added,
	// rulesApplied stays empty, and the safety posture line still rides along.
	const tier: AgentProjectContextTier = configured.projectContext ?? "none";
	const projectPrompt =
		projectContext && tier === "bounded" ? workerProjectPrompt(projectContext, cwd, req.protectedArtifactRemap) : null;
	const peerHandbook =
		projectPrompt !== null
			? projectPortablePeerHandbook({
					handbookSources: projectPrompt.handbookSources,
					handbook: roleSpec?.handbook ?? null,
					capabilityClass: roleSpec?.capabilityClass ?? null,
					cwd,
					workingPaths: pathScope.workingContextPaths,
					recipeIds: agents.listSpecs().map((entry) => entry.id),
				})
			: undefined;
	const dynamicPromptMessages = buildDynamicPromptMessages(req, {
		ledgerAssignments: ledgerAssignmentsFor(req, pathScope),
		agentId,
		workingContextPaths: pathScope.workingContextPaths,
		cwd,
		projectContextTier: tier,
		autonomy,
		...(readOnly ? { readOnly: true } : {}),
		projectPrompt,
		...(peerHandbook !== undefined ? { peerHandbook } : {}),
		projectReadTools: null,
		projectExternalReadTools: true,
		workspace: readWorkspaceRootFacts(cwd, req.taskWorktree?.root),
		limitsLine: workerLimitsLine(req, {
			native: false,
			turnTimeoutMs: configured.turnTimeoutMs ?? DEFAULT_DELEGATION_TURN_TIMEOUT_MS,
		}),
	});
	const projectContextProvenance = projectContextProvenanceFor(tier, dynamicPromptMessages);
	const dynamicText = dynamicPromptMessages.map((message) => message.body).join("\n\n");
	const compiledPromptHash = promptCompositionHash([
		systemPrompt,
		dynamicText,
		...(req.contextSeed ? [req.contextSeed.provenance.contentHash] : []),
	]);
	const staticCompositionHash = promptHash(systemPrompt);
	const sessionShellHash = staticCompositionHash;
	const dynamicHash = dynamicPromptMessages.length > 0 ? sha256Hex(dynamicText) : sha256Hex("");
	const personaOverride = personaOverrideFor(req, staticCompositionHash);
	return {
		admission,
		pathScope,
		agentConfig: configured,
		cwd,
		systemPrompt,
		recipeRevisionHash: roleRecipe?.revisionHash ?? null,
		dynamicPromptMessages,
		compiledPromptHash,
		staticCompositionHash,
		sessionShellHash,
		dynamicHash,
		promptSignature: compiledPromptHash,
		toolSignature: null,
		requestOrigin: requestOriginFor(req),
		runtimeLimitations: acpRuntimeLimitations(),
		pipeline: pipelineProvenanceFor(req),
		briefing: briefingProvenanceFor(req),
		personaOverride,
		decisionRefs: req.decisionRefs ?? null,
		projectContext: projectContextProvenance,
		rulesApplied: [],
		operatorProfileApplied: false,
		autonomy,
		readOnly,
	};
}
