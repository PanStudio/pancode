// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Resolves the connection a dispatch runs on through the shared route table (`resolveRoute`), with the call-scope
 * entry on top and an `unusable` gate carrying connection availability, runtime eligibility, requested runtime, model
 * resolution, and required capabilities.
 */

import {
	buildRouteLayer,
	overlayRouteLayer,
	type RouteEntryValue,
	type RouteSettingsView,
	routeLayersOf,
} from "../../core/route-layers.js";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	type RoleSpec,
	type RoleWant,
	type RouteLayer,
	type RouteResolution,
	type RouteTarget,
	resolveRoute,
} from "../../core/routes.js";
import { acpFleetDefaultRefusal } from "../../core/runtime-vocabulary.js";
import type { AgentRecipe } from "../agents/recipe.js";
import type { ConfigContract } from "../config/contract.js";
import { type EffectivePricing, resolveEffectivePricing } from "../providers/catalog.js";
import {
	type CapabilityFlags,
	type ConnectionDescriptor,
	type ConnectionStatus,
	canonicalizeWireModelId,
	firstRuntimeResolutionError,
	isConnectionEligibleRuntime,
	type ProvidersContract,
	probeCapabilitiesForModel,
	type ResolvedRuntimeConnection,
	type RuntimeApiFamily,
	type RuntimeDescriptor,
	resolveModelCapabilities,
	resolveRuntimeConnection,
	runtimeResolutionWarnings,
	synthesizeConnectionModel,
	type ThinkingLevel,
} from "../providers/index.js";
import { runtimeNotRegistered } from "../providers/runtime-not-registered.js";
import type { DispatchRequest } from "./contract.js";
import type { RouteSampleKey } from "./durable-quality-sources.js";
import { orderTargets } from "./route-order.js";
import type { RouteObservation } from "./route-policy.js";

/** Measured ordering context supplied by admission, preview, and retry chain walks. */
export interface MeasuredRouteContext {
	hostId: string;
	samplesFor: (key: RouteSampleKey) => ReadonlyArray<RouteObservation>;
}

/** Evaluated native candidate projection passed to optional live-fact route ordering. */
export interface LiveRouteCandidate {
	readonly target: RouteTarget;
	readonly connection: ConnectionDescriptor;
	readonly runtime: RuntimeDescriptor;
	readonly wireModelId: string;
	readonly thinkingLevel: ThinkingLevel;
	readonly modelCapabilities: CapabilityFlags | null;
	readonly effectivePricing: EffectivePricing;
}

/** Optional live-fact ordering callback supplied by dispatch preview, admission, and metadata replay. */
export interface LiveRouteContext {
	order: (input: {
		spec: RoleSpec;
		resolution: RouteResolution;
		candidates: ReadonlyArray<LiveRouteCandidate>;
	}) => RouteResolution;
}

/**
 * Exact initial-selection guard for live route reordering, evaluated on the real dispatch request before any
 * `ignoreSinglePin` relaxation: native worker agents only, excluding main, ACP, continuations, retries, carried
 * plans, reservations, and explicit single-route or model pins.
 */
export function isLiveSelectionEligibleRequest(
	spec: RoleSpec,
	resolution: RouteResolution,
	req: DispatchRequest,
): boolean {
	return (
		spec.group === "agents" &&
		spec.id !== "main" &&
		resolution.status === "routed" &&
		req.delegationAgentId === undefined &&
		req.continueRunId === undefined &&
		req.lineage === undefined &&
		req.connection === undefined &&
		req.routeResolution === undefined &&
		req.reservation === undefined &&
		!(typeof req.route === "string" || (Array.isArray(req.route) && req.route.length === 1)) &&
		!(req.route === undefined && req.model !== undefined)
	);
}

export interface ResolvedConnection {
	connection: ConnectionDescriptor;
	runtime: RuntimeDescriptor;
	wireModelId: string;
	thinkingLevel: ThinkingLevel;
	capabilities: CapabilityFlags | null;
	modelCapabilities: CapabilityFlags | null;
	/**
	 * What actually answered the tool-support question for this wire model: the
	 * server's live report (an operator false may lower it), else the operator's
	 * own connection override, else the knowledge-base entry, else null when nothing
	 * named it. The merged `modelCapabilities` cannot express this,
	 * because a runtime default of `tools: false` is indistinguishable there
	 * from a measurement, and a knowledge-base miss on a local model id is
	 * routine rather than an answer. See {@link connectionToolCapability}.
	 */
	toolsCapabilityExplicit: boolean | null;
	runtimeResolution: ResolvedRuntimeConnection;
	effectivePricing: EffectivePricing;
	/** Full resolution record (winning target, fallbacks, hosts, skipped steps). */
	resolution: RouteResolution;
	/** `<scope>:<key>` origin of the winning target (e.g. `user:agents`, `call:scout`). */
	routeFrom: string;
	/** Steps skipped before the winning target was taken. */
	routeSkipped: ReadonlyArray<{ target: string; reason: string }>;
	/** Why the route this run got is not the route it asked for. Belongs in the outcome. */
	routeWarning?: string;
	/** First `explainRoute` line, shown on the plan card's `route:` row. */
	routeSource?: string;
	/**
	 * What a successful resolution still warned about, such as a model id the
	 * connection never advertised. It is reported to the operator but never merged
	 * into the outcome detail: it says something about the route, not about why
	 * the run ended.
	 */
	resolutionWarnings?: string[];
}

function capabilityInfoForConnection(providers: ProvidersContract, connectionId: string): CapabilityFlags | null {
	return providers.list().find((entry) => entry.connection.id === connectionId)?.capabilities ?? null;
}

function capabilityInfoForStatusModel(
	providers: ProvidersContract,
	status: ConnectionStatus,
	wireModelId: string | null | undefined,
): CapabilityFlags | null {
	const modelId = wireModelId ?? status.connection.defaultModel ?? null;
	const detectedReasoning = modelId ? providers.getDetectedReasoning(status.connection.id, modelId) : null;
	return resolveModelCapabilities(status, modelId, providers.knowledgeBase, { detectedReasoning });
}

export function capabilityInfoForModel(
	providers: ProvidersContract,
	connectionId: string,
	wireModelId: string | null | undefined,
): CapabilityFlags | null {
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	if (!status) return null;
	return capabilityInfoForStatusModel(providers, status, wireModelId);
}

/**
 * API families whose wire protocol carries tool calls. Membership is a property
 * of the protocol, not of any one model: every server speaking one of these can
 * express a tool call, so a model served over it is presumed able to take one
 * until something says otherwise. The excluded families (`embeddings-http`,
 * `rerank-http`) have no tool surface to offer at all.
 */
const TOOL_CARRYING_API_FAMILIES: ReadonlySet<RuntimeApiFamily> = new Set([
	"openai-completions",
	"openai-responses",
	"openai-codex-responses",
	"anthropic-messages",
	"google-generative-ai",
	"google-vertex",
	"mistral-conversations",
	"ollama-native",
	"claude-agent-sdk",
	"claude-code-subprocess",
]);

/**
 * Whether this run may be offered tools at all.
 *
 * An answer decides: the server's live report first (an operator false may
 * lower it, an operator true never raises it), then the operator's own connection
 * override, then a knowledge-base entry that names the model. The chat path
 * resolves the same order, so a llama.cpp or LM Studio model the server reports
 * without tool support gets no worker tools even though the runtime default is
 * `tools: true`. Only when nothing answered does the runtime default apply.
 */
export function connectionToolCapability(
	connection: Pick<ResolvedConnection, "toolsCapabilityExplicit" | "modelCapabilities"> & {
		runtime: Pick<RuntimeDescriptor, "defaultCapabilities" | "apiFamily">;
	},
): boolean {
	if (connection.toolsCapabilityExplicit !== null) return connection.toolsCapabilityExplicit;
	if (connection.modelCapabilities?.tools === true) return true;
	if (connection.runtime.defaultCapabilities.tools === true) return true;
	return TOOL_CARRYING_API_FAMILIES.has(connection.runtime.apiFamily);
}

/**
 * The sources that can actually answer "does this model take tools": the
 * server's live report for the wire model, the operator's own connection override,
 * and the knowledge-base entry. Null means nothing named it, which is the common
 * case for a local model id the catalog has never seen.
 */
function explicitToolCapability(
	providers: Pick<ProvidersContract, "knowledgeBase">,
	connection: ConnectionDescriptor,
	wireModelId: string,
	status: ConnectionStatus | undefined,
): boolean | null {
	const operator = typeof connection.capabilities?.tools === "boolean" ? connection.capabilities.tools : undefined;
	const live = status ? probeCapabilitiesForModel(status, wireModelId)?.tools : undefined;
	if (typeof live === "boolean") return live && operator === false ? false : live;
	if (operator !== undefined) return operator;
	const hit = providers.knowledgeBase?.lookup(wireModelId, connection.runtime) ?? null;
	const fromKnowledgeBase = hit?.entry.capabilities?.tools;
	return typeof fromKnowledgeBase === "boolean" ? fromKnowledgeBase : null;
}

export function connectionUsabilityProblem(status: ConnectionStatus | null | undefined): string | null {
	if (!status) return null;
	if (!status.runtime) return runtimeNotRegistered(status.connection.runtime);
	if (!isConnectionEligibleRuntime(status.runtime))
		return `runtime '${status.runtime.id}' is not a fleet-dispatch connection`;
	if (!status.available) return status.reason.trim() || "unavailable";
	if (status.health.status === "down") {
		return status.health.lastError ? `health down: ${status.health.lastError}` : "health down";
	}
	return null;
}

function requiredCapabilityFailureDetail(
	connectionId: string,
	capabilities: CapabilityFlags | null,
	required: ReadonlyArray<string> | undefined,
): string | null {
	if (!required || required.length === 0) return null;
	if (!capabilities) return `capability info unavailable for connection '${connectionId}'`;
	const caps = capabilities as unknown as Record<string, unknown>;
	for (const name of required) {
		const value = caps[name];
		if (value === undefined || value === false || value === 0 || value === "") {
			return `capability '${name}' not supported by connection '${connectionId}'`;
		}
	}
	return null;
}

/**
 * Build the `call`-scope route layer from a dispatch request's `route`/`hosts` (or internal single-target
 * `connection`/`model`/`thinkingLevel`/`host` pin). `ignoreSinglePin` skips an internal single-attempt
 * `connection`/`model`/`host` pin so retry chain walking reads the original declared targets and hosts.
 */
function callRouteLayerForRequest(
	req: Pick<DispatchRequest, "agentId" | "route" | "connection" | "model" | "thinkingLevel" | "host" | "hosts">,
	routeSets?: Readonly<Record<string, unknown>>,
	options: { ignoreSinglePin?: boolean } = {},
): RouteLayer | null {
	const singleTo =
		!options.ignoreSinglePin && req.connection !== undefined
			? formatRouteTarget({
					connection: req.connection,
					model: req.model ?? null,
					thinkingLevel: req.thinkingLevel ?? null,
				})
			: undefined;
	const to =
		singleTo ?? (req.route === undefined ? undefined : typeof req.route === "string" ? req.route : [...req.route]);
	const singleHost =
		!options.ignoreSinglePin && req.host !== undefined && req.host.trim().length > 0 ? [req.host.trim()] : undefined;
	const hosts = singleHost ?? (req.hosts !== undefined && req.hosts.length > 0 ? [...req.hosts] : undefined);
	if (to === undefined && hosts === undefined) return null;
	const entry: RouteEntryValue =
		hosts !== undefined
			? { ...(to !== undefined ? { to } : {}), host: hosts.length === 1 ? (hosts[0] as string) : hosts }
			: (to as string | string[]);
	return buildRouteLayer("call", { [req.agentId]: entry }, routeSets);
}

/** Narrowest-first layers for a dispatch request: call layer (if any) overlaid on top of settings layers. */
export function dispatchRouteLayers(
	req: Pick<DispatchRequest, "agentId" | "route" | "connection" | "model" | "thinkingLevel" | "host" | "hosts">,
	settings: RouteSettingsView | undefined,
	options: { ignoreSinglePin?: boolean } = {},
): RouteLayer[] {
	const base = settings ? routeLayersOf(settings) : [];
	const callLayer = callRouteLayerForRequest(req, settings?.routeSets, options);
	return callLayer === null ? base : overlayRouteLayer(base, callLayer);
}

interface TargetEvaluation {
	connection: ConnectionDescriptor;
	runtime: RuntimeDescriptor;
	wireModelId: string;
	thinkingLevel: ThinkingLevel;
	capabilities: CapabilityFlags | null;
	modelCapabilities: CapabilityFlags | null;
	toolsCapabilityExplicit: boolean | null;
	runtimeResolution: ResolvedRuntimeConnection;
	effectivePricing: EffectivePricing;
	resolutionWarnings: string[];
}

function evaluateNativeTarget(
	target: RouteTarget,
	req: Pick<DispatchRequest, "model" | "thinkingLevel" | "workerRuntime" | "requiredCapabilities">,
	providers: ProvidersContract,
	options: { applyRequestModelOverrides?: boolean } = {},
): { ok: true; value: TargetEvaluation } | { ok: false; reason: string } {
	const connectionId = target.connection;
	if (connectionId.startsWith("acp:")) {
		return { ok: false, reason: `connection '${connectionId}' runs its own agent over ACP, not a native worker` };
	}
	const connection = providers.getConnection(connectionId);
	if (!connection) {
		return { ok: false, reason: `connection '${connectionId}' not found` };
	}
	const runtime = providers.getRuntime(connection.runtime);
	if (!runtime) {
		return { ok: false, reason: runtimeNotRegistered(connection.runtime) };
	}
	if (!isConnectionEligibleRuntime(runtime)) {
		return { ok: false, reason: `runtime '${runtime.id}' is not a fleet-dispatch connection` };
	}
	if (runtime.kind === "acp") {
		return { ok: false, reason: acpFleetDefaultRefusal(connectionId) };
	}
	if (req.workerRuntime && runtime.id !== req.workerRuntime && connection.runtime !== req.workerRuntime) {
		return {
			ok: false,
			reason: `connection '${connectionId}' uses runtime '${runtime.id}', not requested runtime '${req.workerRuntime}'`,
		};
	}
	const status = providers.list().find((entry) => entry.connection.id === connection.id);
	const statusProblem = connectionUsabilityProblem(status);
	if (statusProblem !== null) {
		return { ok: false, reason: statusProblem };
	}
	const requestedWireModelId =
		(options.applyRequestModelOverrides ? req.model : undefined) ?? target.model ?? connection.defaultModel;
	if (!requestedWireModelId) {
		return { ok: false, reason: `no model for connection '${connectionId}'` };
	}
	const wireModelId = status ? canonicalizeWireModelId(status, requestedWireModelId) : requestedWireModelId;
	const rawThinking = (options.applyRequestModelOverrides ? req.thinkingLevel : undefined) ?? target.thinkingLevel;
	const thinkingLevel = (rawThinking ?? "off") as ThinkingLevel;
	const thinkingLevelExplicit = rawThinking !== null && rawThinking !== undefined && rawThinking !== "off";
	const resolved = resolveRuntimeConnection(providers, {
		connectionId,
		wireModelId,
		requestedThinkingLevel: thinkingLevel,
		thinkingLevelExplicit,
		use: "dispatch",
		requireOutputBudget: true,
	});
	if (!resolved.ok) {
		const detail =
			firstRuntimeResolutionError(resolved.diagnostics) ?? resolved.diagnostics.map((entry) => entry.message).join("; ");
		return { ok: false, reason: detail };
	}
	let runtimeResolution = resolved.connection;
	if (
		runtimeResolution.runtime.tier === "cloud" &&
		typeof runtimeResolution.runtime.probeServingWindows !== "function" &&
		typeof runtimeResolution.runtime.synthesizeModel === "function" &&
		(runtimeResolution.capabilities.contextWindow === 0 || runtimeResolution.capabilities.maxTokens === 0)
	) {
		runtimeResolution = synthesizeConnectionModel(runtimeResolution, providers.knowledgeBase).runtimeResolution;
	}
	const modelCapabilities = runtimeResolution.capabilities;
	const capabilityFailure = requiredCapabilityFailureDetail(connectionId, modelCapabilities, req.requiredCapabilities);
	if (capabilityFailure !== null) {
		return { ok: false, reason: capabilityFailure };
	}
	return {
		ok: true,
		value: {
			connection,
			runtime,
			wireModelId,
			thinkingLevel: runtimeResolution.effectiveThinkingLevel,
			capabilities: capabilityInfoForConnection(providers, connection.id),
			modelCapabilities,
			toolsCapabilityExplicit: explicitToolCapability(providers, connection, wireModelId, status),
			runtimeResolution,
			effectivePricing: resolveEffectivePricing(connection, runtime, wireModelId),
			resolutionWarnings: runtimeResolutionWarnings(runtimeResolution.diagnostics),
		},
	};
}

/** Same native-target usability check `resolveDispatchRoute` runs, for the ACP delegation pre-check. */
export function nativeTargetUsabilityProblem(
	target: RouteTarget,
	req: Pick<DispatchRequest, "model" | "thinkingLevel" | "workerRuntime" | "requiredCapabilities">,
	providers: ProvidersContract,
	options: { applyRequestModelOverrides?: boolean } = {},
): string | null {
	const result = evaluateNativeTarget(target, req, providers, options);
	return result.ok ? null : result.reason;
}

/**
 * Resolve the full `RouteResolution` for a dispatch request's agent role (including its ordered usable `targets`,
 * ordered `hosts`, and skipped steps). Used both by native admission and by retry/failover chain walking.
 */
export function resolveDispatchRoute(
	req: Pick<
		DispatchRequest,
		| "agentId"
		| "route"
		| "connection"
		| "model"
		| "thinkingLevel"
		| "host"
		| "hosts"
		| "workerRuntime"
		| "requiredCapabilities"
	>,
	wants: RoleWant,
	settings: ReturnType<ConfigContract["get"]> | undefined,
	providers: ProvidersContract,
	options: { ignoreSinglePin?: boolean; measured?: MeasuredRouteContext; live?: LiveRouteContext } = {},
): { resolution: RouteResolution; evaluated: Map<string, TargetEvaluation> } {
	const role = agentRole(req.agentId, wants);
	const layers = dispatchRouteLayers(req, settings, options);
	const evaluated = new Map<string, TargetEvaluation>();
	const applyRequestModelOverrides = !options.ignoreSinglePin && req.route === undefined && req.connection === undefined;
	const rawResolution = resolveRoute(role, {
		layers,
		unusable(target) {
			const key = formatRouteTarget(target);
			const result = evaluateNativeTarget(target, req, providers, { applyRequestModelOverrides });
			if (!result.ok) return result.reason;
			evaluated.set(key, result.value);
			return null;
		},
	});
	let resolution = rawResolution;
	if (resolution.status === "routed" && resolution.order === "measured" && options.measured !== undefined) {
		const { hostId, samplesFor } = options.measured;
		const ordered = orderTargets(resolution.targets, (target) => {
			const evalResult = evaluated.get(formatRouteTarget(target));
			return samplesFor({
				role: req.agentId,
				connection: evalResult?.connection.id ?? target.connection,
				model: evalResult?.wireModelId ?? target.model,
				thinkingLevel: evalResult?.thinkingLevel ?? target.thinkingLevel ?? "off",
				host: hostId,
			});
		});
		resolution = { ...resolution, targets: ordered.targets, reasons: ordered.reasons };
	}
	if (resolution.status === "routed" && options.live !== undefined && resolution.targets.length > 0) {
		const candidates: LiveRouteCandidate[] = [];
		let allEvaluated = true;
		for (const target of resolution.targets) {
			const evalResult = evaluated.get(formatRouteTarget(target));
			if (evalResult === undefined) {
				allEvaluated = false;
				break;
			}
			candidates.push({
				target,
				connection: evalResult.connection,
				runtime: evalResult.runtime,
				wireModelId: evalResult.wireModelId,
				thinkingLevel: evalResult.thinkingLevel,
				modelCapabilities: evalResult.modelCapabilities,
				effectivePricing: evalResult.effectivePricing,
			});
		}
		if (allEvaluated) {
			resolution = options.live.order({ spec: role, resolution, candidates });
		}
	}
	return { resolution, evaluated };
}

export function resolveDispatchConnection(
	req: DispatchRequest,
	recipe: AgentRecipe,
	settings: ReturnType<ConfigContract["get"]> | undefined,
	providers: ProvidersContract,
	options: { measured?: MeasuredRouteContext; live?: LiveRouteContext } = {},
): ResolvedConnection {
	const { resolution, evaluated } = resolveDispatchRoute(req, recipe.latencyClass, settings, providers, options);
	const [first] = resolution.targets;
	if (resolution.status !== "routed" || first === undefined) {
		throw new Error(`dispatch: ${explainRoute(resolution).join("\n")}`);
	}
	const evalResult = evaluated.get(formatRouteTarget(first));
	if (evalResult === undefined) {
		throw new Error(`dispatch: ${explainRoute(resolution).join("\n")}`);
	}
	const head = resolution.steps.find((step) => step.skipped === null);
	const computedFrom = head !== undefined ? `${head.scope}:${head.key}` : `call:${req.agentId}`;
	// Plan pinning stamps `req.connection` while preserving the original `routeFrom` and `routeSkipped`
	// from preview resolution so receipts still attribute the true winning scope (e.g. `user:agents`) and any skipped step.
	const routeFrom = req.routeFrom ?? computedFrom;
	const computedSkipped = resolution.steps
		.filter((step) => step.skipped !== null)
		.map((step) => ({ target: step.target, reason: step.skipped as string }));
	const routeSkipped =
		req.routeSkipped !== undefined && req.routeSkipped.length > 0 && computedSkipped.length === 0
			? req.routeSkipped
			: computedSkipped;
	const routeSource = explainRoute(resolution)[0];
	const resolvedConnection: ResolvedConnection = {
		connection: evalResult.connection,
		runtime: evalResult.runtime,
		wireModelId: evalResult.wireModelId,
		thinkingLevel: evalResult.thinkingLevel,
		capabilities: evalResult.capabilities,
		modelCapabilities: evalResult.modelCapabilities,
		toolsCapabilityExplicit: evalResult.toolsCapabilityExplicit,
		runtimeResolution: evalResult.runtimeResolution,
		effectivePricing: evalResult.effectivePricing,
		resolution,
		routeFrom,
		routeSkipped,
		...(routeSource !== undefined ? { routeSource } : {}),
	};
	if (evalResult.resolutionWarnings.length > 0) resolvedConnection.resolutionWarnings = evalResult.resolutionWarnings;
	return resolvedConnection;
}

export function enforceCapabilityGate(
	connectionId: string,
	capabilities: CapabilityFlags | null,
	required: ReadonlyArray<string> | undefined,
): void {
	const detail = requiredCapabilityFailureDetail(connectionId, capabilities, required);
	if (detail !== null) throw new Error(`dispatch: admission denied: ${detail}`);
}
