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
import { agentRoute, isPresetSlot, presetAgentPin } from "../../core/presets.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import type { WorkerPromptMessage } from "../../lib/worker-wire/spec-contract.js";
import type { AgentsContract } from "../agents/contract.js";
import type { AgentProjectContextTier } from "../agents/spec.js";
import type { ConfigContract } from "../config/contract.js";
import type { ContextContract } from "../context/contract.js";
import type { SafetyContract } from "../safety/contract.js";
import { type DispatchAdmissionStage, requestOriginFor, resolveDelegationAdmissionStage } from "./admission-scope.js";
import type { LedgerAssignment } from "./agent-ledger.js";
import type { DispatchRequest } from "./contract.js";
import type { EffectiveSettings } from "./envelope-stage.js";
import { dispatchResultContract } from "./execution-role.js";
import { type DispatchPathScope, resolveDispatchPathScope } from "./path-scope.js";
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
}

interface AcpDelegationLifecycleScope {
	agents: AgentsContract;
	safety: SafetyContract;
	projectContext: ContextContract | undefined;
	ledgerAssignmentsFor: (req: DispatchRequest, scope: DispatchPathScope) => ReadonlyArray<LedgerAssignment>;
}

type DelegationRoute = Pick<DispatchRequest, "delegationAgentId" | "model" | "thinkingLevel">;

/**
 * The Antigravity connection a native-looking request lands on, found in the native resolver's order (the connection
 * the call names, the slot it names, then its agent's slot in the active preset) and returned as that connection's
 * delegation, or null when the route is not an Antigravity connection. The fleet default never routes to agy: it would
 * take every unrouted agent, and the native resolver refuses an ACP connection there. Thinking `off` leaves agy its
 * own default.
 */
function antigravityConnectionRoute(req: DispatchRequest, settings: EffectiveSettings): DelegationRoute | null {
	if (!settings || req.workerRuntime !== undefined) return null;
	const named = agentRoute(
		settings,
		req.agentId,
		req.slot !== undefined && isPresetSlot(req.slot) ? req.slot : undefined,
	).route;
	let connection: string | null | undefined;
	let route: { model?: string | null; thinkingLevel?: string | null } | undefined;
	if (req.connection !== undefined) {
		// A dispatch plan pins the preview's `delegation:<id>` connection.
		connection = req.connection.startsWith("delegation:") ? req.connection.slice("delegation:".length) : req.connection;
		route = named?.connection === connection ? named : undefined;
	} else if (named !== null) {
		connection = named.connection;
		route = named;
	}
	if (connection == null || !isAntigravityConnection(settings, connection)) return null;
	const model = req.model ?? route?.model ?? settings.connections.find((entry) => entry.id === connection)?.defaultModel;
	const thinkingLevel = req.thinkingLevel ?? (route?.thinkingLevel !== "off" ? route?.thinkingLevel : undefined);
	return {
		delegationAgentId: connection,
		...(model != null ? { model } : {}),
		...(thinkingLevel != null ? { thinkingLevel: thinkingLevel as NonNullable<DispatchRequest["thinkingLevel"]> } : {}),
	};
}

/**
 * The ACP peer a request runs on, settled before admission branches, or null for a native route. A request naming a
 * peer entry as its agent runs on that peer. A request whose native route is an Antigravity connection runs on that
 * connection's agy. A role an external agent entry lists under `roles` runs on that entry, taking the role's model and
 * thinking level where the request names none, unless the request names a native route (a connection, slot or
 * runtime) or the active preset pins the agent to a slot: the operator's native choice wins, except when the entry is
 * Antigravity or the slot routes to an Antigravity connection, where the two bindings disagree and the request is refused
 * before anything starts. The dispatch plan pins the
 * preview's `delegation:<id>` connection, which keeps a planned role on the same peer.
 */
function acpDelegationRoute(
	req: DispatchRequest,
	settings: EffectiveSettings,
): (DelegationRoute & { nativeRouteDropped?: true }) | null {
	if (req.delegationAgentId) return null;
	const entries = settings?.integrations.externalAgents?.entries ?? [];
	if (entries.some((entry) => entry.id === req.agentId)) return { delegationAgentId: req.agentId };
	const nativeNamed = req.slot !== undefined || req.workerRuntime !== undefined;
	const entry = nativeNamed ? undefined : entries.find((candidate) => candidate.roles?.[req.agentId] !== undefined);
	const role = entry?.roles?.[req.agentId];
	const bound = settings ? presetAgentPin(settings, req.agentId) : undefined;
	const connectionRoute = antigravityConnectionRoute(req, settings);
	// Two bindings for one agent, either of them Antigravity, name different routes; neither is chosen silently.
	if (
		entry !== undefined &&
		bound !== undefined &&
		req.connection === undefined &&
		(isAntigravityAcp(entry) || connectionRoute !== null)
	) {
		throw new Error(
			`dispatch: '${req.agentId}' is routed to ${isAntigravityAcp(entry) ? "Antigravity" : "an ACP peer"} by integrations.externalAgents entry '${entry.id}' roles and pinned to slot '${bound}' by the active preset's agents${connectionRoute !== null ? ` (Antigravity connection '${connectionRoute.delegationAgentId}')` : ""}; remove one binding so the route is not chosen silently`,
		);
	}
	if (connectionRoute !== null) return { ...connectionRoute, nativeRouteDropped: true };
	if (nativeNamed || entry === undefined || role === undefined) return null;
	if (bound !== undefined) return null;
	if (req.connection !== undefined && req.connection !== `delegation:${entry.id}`) return null;
	return {
		delegationAgentId: entry.id,
		...(req.model === undefined && role.model !== undefined ? { model: role.model } : {}),
		...(req.thinkingLevel === undefined && role.thinkingLevel !== undefined ? { thinkingLevel: role.thinkingLevel } : {}),
	};
}

/** `req` with an ACP route applied; a route found through a preset slot or connection carries neither on. */
export function withAcpDelegationRoute(req: DispatchRequest, settings: EffectiveSettings): DispatchRequest {
	const route = acpDelegationRoute(req, settings);
	if (route === null) return req;
	const { nativeRouteDropped, ...fields } = route;
	if (nativeRouteDropped !== true) return { ...req, ...fields };
	const { slot: _slot, connection: _connection, model: _model, thinkingLevel: _thinking, ...rest } = req;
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
	// Preset slots and worker runtimes route native workers; a peer runs its own route, so either would be dropped.
	const nativeRouting = [
		...(req.slot !== undefined ? [`slot '${req.slot}'`] : []),
		...(req.workerRuntime !== undefined ? [`agent runtime '${req.workerRuntime}'`] : []),
	];
	if (nativeRouting.length > 0) {
		throw new Error(
			`dispatch: delegation admission refused: ACP delegation agent '${agentId}' runs its own route and cannot honour ${nativeRouting.join(" or ")}; drop the flag or dispatch a native agent`,
		);
	}
	const spec = req.agentId ? agents.getSpec(req.agentId) : null;
	if (req.agentId) {
		if (spec && (spec.audience === "shadow" || spec.audience === "internal")) {
			throw new Error(`dispatch: shadow or internal agent '${req.agentId}' cannot run on external ACP agent '${agentId}'`);
		}
		// A summary allowance on a recipe with no summary field fails here,
		// before the external agent is started.
		dispatchResultContract(req, spec);
	}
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
	// agy serves recipes that edit the workspace. Verification needs PanCode's verify receipts, artifact-write its artifact
	// tool and orchestration its dispatch tools, none of which reach agy's own loop. Read-only is refused below for
	// every peer.
	if (
		antigravity &&
		req.agentId !== agentId &&
		spec &&
		spec.capabilityClass !== "workspace-edit" &&
		spec.capabilityClass !== "read-only"
	) {
		throw new Error(
			`dispatch: '${req.agentId}' is a ${spec.capabilityClass} recipe and cannot run on Antigravity '${agentId}', which serves workspace-edit recipes only: agy runs its own tools, so the PanCode tools a ${spec.capabilityClass} run relies on never reach it; pin '${req.agentId}' to a native preset slot`,
		);
	}
	if (antigravity) assertOwnerBoundAntigravity(configured, req.cwd ?? process.cwd());
	const toolGovernance = configured.toolGovernance ?? "pancode-policy";
	// A peer asks only about the calls it chooses to, under every governance,
	// so no ACP peer can keep a read-only run from changing user files.
	if (req.readOnly === true || spec?.capabilityClass === "read-only") {
		throw new Error(
			`dispatch: ACP delegation agent '${agentId}' cannot run read-only work: a peer's permission requests cover only the calls it chooses to ask about, so PanCode cannot keep it from changing user files; choose a native, claude-sdk or codex-cli connection`,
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
		projectPrompt,
		...(peerHandbook !== undefined ? { peerHandbook } : {}),
		projectReadTools: null,
		projectExternalReadTools: true,
		workspace: readWorkspaceRootFacts(cwd, req.taskWorktree?.root),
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
	};
}
