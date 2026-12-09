// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Resolves the connection a dispatch runs on: worker connections and preset slots from settings, capability info and
 * capability gates, tool-call capability, best-available and capability-matched picks, and the resolved connection.
 */

import type { PresetSettings, PresetSlot } from "../../core/presets.js";
import { agentSlot, isPresetSlot, PRESET_SLOTS, presetRoute, WORKER_SLOTS } from "../../core/presets.js";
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
	type ThinkingLevel,
} from "../providers/index.js";
import { runtimeNotRegistered } from "../providers/runtime-not-registered.js";
import type { DispatchRequest } from "./contract.js";
import { compactDiagnosticText } from "./run-outcome-detail.js";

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
	/** Why the route this run got is not the route it asked for. Belongs in the outcome. */
	routeWarning?: string;
	/**
	 * Which setting chose this route (`fleet default`, a preset slot, a connection named in the call), so a plan card can
	 * say why a worker does not run on the session's model. Absent where no dispatch selection ran.
	 */
	routeSource?: string;
	/**
	 * What a successful resolution still warned about, such as a model id the
	 * connection never advertised. It is reported to the operator but never merged
	 * into the outcome detail: it says something about the route, not about why
	 * the run ended.
	 */
	resolutionWarnings?: string[];
}

interface WorkerConnectionConfig {
	connection: string | null;
	model: string | null;
	thinkingLevel: ThinkingLevel;
	thinkingLevelExplicit?: boolean;
}

type SlotRouteMap = Partial<Record<PresetSlot, WorkerConnectionConfig>>;

interface WorkerConnections {
	workerDefault: WorkerConnectionConfig | null;
	/** The active preset's routed slots. */
	slotRoutes: SlotRouteMap;
	presets: Readonly<PresetSettings>;
	connectionOrder: string[];
}

interface SlotBinding {
	slot: PresetSlot;
	connection: string;
	model: string | null;
}

interface ConnectionResolutionSuccess {
	ok: true;
	connection: ResolvedConnection;
}

interface ConnectionResolutionFailure {
	ok: false;
	reason: string;
	message: string;
}

type ConnectionResolutionAttempt = ConnectionResolutionSuccess | ConnectionResolutionFailure;

interface RouteSelection {
	label: string;
	connectionId: string | null;
	selectedWorkerConnection: WorkerConnectionConfig | null;
	problem: string | null;
}

interface BestAvailableWorker {
	workerConnection: WorkerConnectionConfig;
	status: ConnectionStatus;
	order: number;
	healthRank: number;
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

function runsThroughAcpAgent(providers: ProvidersContract, connectionId: string): boolean {
	const connection = providers.getConnection(connectionId);
	return connection !== null && providers.getRuntime(connection.runtime)?.kind === "acp";
}

function runtimeIdForConnection(providers: ProvidersContract, connectionId: string): string | null {
	return providers.getConnection(connectionId)?.runtime ?? null;
}

function supportsRequiredCapabilities(
	capabilities: CapabilityFlags | null,
	required: ReadonlyArray<string> | undefined,
): boolean {
	if (!required || required.length === 0) return true;
	if (!capabilities) return false;
	const caps = capabilities as unknown as Record<string, unknown>;
	for (const name of required) {
		const value = caps[name];
		if (value === undefined || value === false || value === 0 || value === "") return false;
	}
	return true;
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
 *
 * A runtime default of `tools: false` on a protocol runtime is a placeholder,
 * not a measurement: the generic `openai-compat` descriptor cannot know what an
 * arbitrary local server has loaded. A knowledge-base miss on a local model id
 * is routine (a new quant, a renamed GGUF, a model newer than the catalog), so
 * reading that miss as "no tools" denied every dispatch against every unlisted
 * local model while the same connection answered tool calls fine on the chat path.
 * An unanswered question lets a tool-carrying protocol try and surface a real
 * provider error if the server genuinely cannot.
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

function readWorkerConnectionConfig(entry: {
	connection?: string | null;
	model?: string | null;
	thinkingLevel?: string;
}): WorkerConnectionConfig {
	return {
		connection: entry.connection ?? null,
		model: entry.model ?? null,
		thinkingLevel: (entry.thinkingLevel ?? "off") as ThinkingLevel,
		// `off` is the built-in default merged into effective settings and preset slots without a level;
		// treat it as implicit unless the dispatch request itself passes thinkingLevel.
		thinkingLevelExplicit: entry.thinkingLevel !== undefined && entry.thinkingLevel !== "off",
	};
}

export function readWorkerConnections(settings: ReturnType<ConfigContract["get"]> | undefined): WorkerConnections {
	const workerDefault = settings?.fleet?.default ? readWorkerConnectionConfig(settings.fleet.default) : null;
	const slotRoutes: SlotRouteMap = {};
	for (const slot of PRESET_SLOTS) {
		const route = settings ? presetRoute(settings, slot) : null;
		if (route) slotRoutes[slot] = readWorkerConnectionConfig({ ...route, thinkingLevel: route.thinkingLevel ?? "off" });
	}
	const connectionOrder = settings?.connections?.map((connection) => connection.id) ?? [];
	return { workerDefault, slotRoutes, presets: settings?.presets ?? { use: null }, connectionOrder };
}

/**
 * The preset slot a dispatch request routes by and its route: `req.slot` when the call names one, else the agent's
 * slot under the active preset. Null when that slot is unset, so the request falls back to the fleet default.
 */
export function resolveSlotBinding(
	req: Pick<DispatchRequest, "agentId" | "slot">,
	settings: ReturnType<ConfigContract["get"]> | undefined,
	workerConnections: WorkerConnections = readWorkerConnections(settings),
): SlotBinding | null {
	const named = req.slot?.trim();
	const slot = named ? named : agentSlot(workerConnections, req.agentId);
	const route = isPresetSlot(slot) ? workerConnections.slotRoutes[slot] : undefined;
	if (!isPresetSlot(slot) || !route?.connection) return null;
	return { slot, connection: route.connection, model: route.model };
}

/**
 * Identify side-role/utility connections that general dispatch failover and best-available fallback must not pick:
 * connections wired to `context.memory`, `context.semantic`, `context.compaction`, `chat.steering.triage`,
 * `safety.judge`, `safety.review`, or `systemOne.engines`, as well as connections routed by another worker slot of the
 * active preset. `fleet.default.connection` and the request's own slot connection are never excluded.
 */
export function sideRoleConnectionIds(
	settings: ReturnType<ConfigContract["get"]> | undefined,
	ownSlot?: SlotBinding | null,
	workerConnections: WorkerConnections = readWorkerConnections(settings),
): ReadonlySet<string> {
	const excluded = new Set<string>();
	const add = (id: string | null | undefined): void => {
		const trimmed = id?.trim();
		if (trimmed) excluded.add(trimmed);
	};

	if (settings) {
		add(settings.context?.memory?.connection);
		add(settings.context?.semantic?.connection);
		const compactionModel = settings.context?.compaction?.model?.trim();
		if (compactionModel) {
			const slash = compactionModel.indexOf("/");
			if (slash > 0) add(compactionModel.slice(0, slash));
			else if (workerConnections.connectionOrder.includes(compactionModel)) add(compactionModel);
		}
		const triage = presetRoute(settings, "triage");
		if (triage) add(triage.connection);
		const judge = presetRoute(settings, "judge");
		if (judge) add(judge.connection);
		add(settings.safety?.review?.connection);
		for (const engine of Object.values(settings.systemOne?.engines ?? {})) {
			add(engine?.connection);
		}
	}

	for (const slot of WORKER_SLOTS) {
		if (slot !== ownSlot?.slot) add(workerConnections.slotRoutes[slot]?.connection);
	}

	const defaultConn = workerConnections.workerDefault?.connection?.trim();
	if (defaultConn) excluded.delete(defaultConn);
	const ownConn = ownSlot?.connection?.trim();
	if (ownConn) excluded.delete(ownConn);

	return excluded;
}

function pickCapabilityMatchedWorker(
	required: ReadonlyArray<string> | undefined,
	runtimeId: string | undefined,
	workerDefault: WorkerConnectionConfig | null,
	slotRoutes: SlotRouteMap,
	providers: ProvidersContract,
): WorkerConnectionConfig | null {
	if ((!required || required.length === 0) && !runtimeId) return null;
	if (
		workerDefault?.connection &&
		!runsThroughAcpAgent(providers, workerDefault.connection) &&
		(!runtimeId || runtimeIdForConnection(providers, workerDefault.connection) === runtimeId) &&
		supportsRequiredCapabilities(
			capabilityInfoForModel(providers, workerDefault.connection, workerDefault.model),
			required,
		)
	) {
		return workerDefault;
	}
	for (const route of WORKER_SLOTS.flatMap((slot) => slotRoutes[slot] ?? [])) {
		if (!route.connection) continue;
		if (runsThroughAcpAgent(providers, route.connection)) continue;
		if (runtimeId && runtimeIdForConnection(providers, route.connection) !== runtimeId) continue;
		if (supportsRequiredCapabilities(capabilityInfoForModel(providers, route.connection, route.model), required)) {
			return route;
		}
	}
	return null;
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

function healthRankForBestAvailable(status: ConnectionStatus): number {
	if (status.health.status === "healthy") return 0;
	if (status.health.status === "unknown") return 1;
	return 2;
}

export function requiredCapabilityFailureDetail(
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

function pickBestAvailableWorker(
	providers: ProvidersContract,
	connectionOrder: ReadonlyArray<string>,
	required: ReadonlyArray<string> | undefined,
	runtimeId: string | undefined,
	selectedModel: string | null,
	selectedThinkingLevel: ThinkingLevel,
	selectedThinkingLevelExplicit = false,
	excludedConnections?: ReadonlySet<string>,
): BestAvailableWorker | null {
	const orderById = new Map(connectionOrder.map((id, index) => [id, index]));
	const statuses = providers.list();
	const candidates: BestAvailableWorker[] = [];
	for (const [index, status] of statuses.entries()) {
		if (excludedConnections?.has(status.connection.id)) continue;
		if (connectionUsabilityProblem(status) !== null) continue;
		if (!status.runtime || status.runtime.kind === "acp") continue;
		if (runtimeId && status.runtime.id !== runtimeId && status.connection.runtime !== runtimeId) continue;
		const requestedModel = selectedModel ?? status.connection.defaultModel ?? null;
		if (!requestedModel) continue;
		const wireModelId = canonicalizeWireModelId(status, requestedModel);
		const capabilities = capabilityInfoForStatusModel(providers, status, wireModelId);
		if (capabilities?.chat !== true) continue;
		if (!supportsRequiredCapabilities(capabilities, required)) continue;
		candidates.push({
			workerConnection: {
				connection: status.connection.id,
				model: wireModelId,
				thinkingLevel: selectedThinkingLevel,
				...(selectedThinkingLevelExplicit ? { thinkingLevelExplicit: true } : {}),
			},
			status,
			order: orderById.get(status.connection.id) ?? connectionOrder.length + index,
			healthRank: healthRankForBestAvailable(status),
		});
	}
	candidates.sort((a, b) => a.healthRank - b.healthRank || a.order - b.order);
	return candidates[0] ?? null;
}

function compactRouteReason(reason: string | null | undefined): string {
	const compact = reason ? compactDiagnosticText(reason) : "";
	return compact.length > 0 ? compact : "no usable connection";
}

function resolveSelectedDispatchConnection(
	req: DispatchRequest,
	workerDefault: WorkerConnectionConfig | null,
	selectedWorkerConnection: WorkerConnectionConfig | null,
	providers: ProvidersContract,
	connectionId: string,
	routeWarning?: string,
): ConnectionResolutionAttempt {
	const connection = providers.getConnection(connectionId);
	if (!connection) {
		return {
			ok: false,
			reason: `connection '${connectionId}' not found`,
			message: `dispatch: connection '${connectionId}' not found`,
		};
	}
	const runtime = providers.getRuntime(connection.runtime);
	if (!runtime) {
		return {
			ok: false,
			reason: runtimeNotRegistered(connection.runtime),
			message: `dispatch: ${runtimeNotRegistered(connection.runtime)}`,
		};
	}
	if (!isConnectionEligibleRuntime(runtime)) {
		return {
			ok: false,
			reason: `runtime '${runtime.id}' is not a fleet-dispatch connection`,
			message: `dispatch: connection '${connectionId}' uses runtime '${runtime.id}' (${runtime.kind}); this runtime is not a fleet-dispatch connection`,
		};
	}
	// An ACP agent connection runs through ACP delegation, which admission routes before this native resolver.
	if (runtime.kind === "acp") {
		return {
			ok: false,
			reason: `connection '${connectionId}' runs its own agent over ACP, not a native worker`,
			message: `dispatch: ${acpFleetDefaultRefusal(connectionId)}`,
		};
	}
	const status = providers.list().find((entry) => entry.connection.id === connection.id);
	const statusProblem = connectionUsabilityProblem(status);
	if (statusProblem !== null) {
		return {
			ok: false,
			reason: statusProblem,
			message: `dispatch: connection '${connectionId}' unavailable: ${statusProblem}`,
		};
	}
	const matchingDefault = workerDefault?.connection === connectionId ? workerDefault : null;
	const fallbackWorkerConnection = selectedWorkerConnection ?? matchingDefault;
	const requestedWireModelId = req.model ?? fallbackWorkerConnection?.model ?? connection.defaultModel;
	if (!requestedWireModelId) {
		return {
			ok: false,
			reason: `no model for connection '${connectionId}'`,
			message: `dispatch: no model for connection '${connectionId}' (set a model on the preset slot or connection.defaultModel)`,
		};
	}
	const wireModelId = status ? canonicalizeWireModelId(status, requestedWireModelId) : requestedWireModelId;
	const thinkingLevel = (req.thinkingLevel ?? fallbackWorkerConnection?.thinkingLevel ?? "off") as ThinkingLevel;
	const thinkingLevelExplicit =
		req.thinkingLevel !== undefined || fallbackWorkerConnection?.thinkingLevelExplicit === true;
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
		return {
			ok: false,
			reason: detail,
			message: `dispatch: connection resolution failed: ${detail}`,
		};
	}
	const modelCapabilities = resolved.connection.capabilities;
	const capabilityFailure = requiredCapabilityFailureDetail(connectionId, modelCapabilities, req.requiredCapabilities);
	if (capabilityFailure !== null) {
		return {
			ok: false,
			reason: capabilityFailure,
			message: `dispatch: admission denied: ${capabilityFailure}`,
		};
	}
	const resolvedConnection: ResolvedConnection = {
		connection,
		runtime,
		wireModelId,
		thinkingLevel: resolved.connection.effectiveThinkingLevel,
		capabilities: capabilityInfoForConnection(providers, connection.id),
		modelCapabilities,
		toolsCapabilityExplicit: explicitToolCapability(providers, connection, wireModelId, status),
		runtimeResolution: resolved.connection,
		effectivePricing: resolveEffectivePricing(connection, runtime, wireModelId),
	};
	if (routeWarning) resolvedConnection.routeWarning = routeWarning;
	const resolutionWarnings = runtimeResolutionWarnings(resolved.diagnostics);
	if (resolutionWarnings.length > 0) resolvedConnection.resolutionWarnings = resolutionWarnings;
	return { ok: true, connection: resolvedConnection };
}

export function resolveDispatchConnection(
	req: DispatchRequest,
	_recipe: AgentRecipe,
	settings: ReturnType<ConfigContract["get"]> | undefined,
	providers: ProvidersContract,
	workerConnections: WorkerConnections = readWorkerConnections(settings),
): ResolvedConnection {
	const { workerDefault, slotRoutes, connectionOrder } = workerConnections;
	const slotBinding = resolveSlotBinding(req, settings, workerConnections);
	const explicitConnection = req.connection ?? null;
	if (explicitConnection) {
		// A call naming the route of the slot it would use anyway (an active route decision previews each candidate by
		// connection and model) keeps that slot's thinking level; another route takes only the fleet default's (pc-rc2).
		const status = providers.list().find((entry) => entry.connection.id === explicitConnection);
		const slotWireModel =
			slotBinding?.model != null
				? status
					? canonicalizeWireModelId(status, slotBinding.model)
					: slotBinding.model
				: null;
		const reqWireModel =
			req.model !== undefined ? (status ? canonicalizeWireModelId(status, req.model) : req.model) : null;
		const modelMatches =
			req.model === undefined ||
			slotBinding?.model === null ||
			slotBinding?.model === req.model ||
			(slotWireModel !== null && reqWireModel !== null && slotWireModel === reqWireModel);
		const routeSlot =
			slotBinding !== null && slotBinding.connection === explicitConnection && modelMatches
				? (slotRoutes[slotBinding.slot] ?? null)
				: null;
		const attempt = resolveSelectedDispatchConnection(req, workerDefault, routeSlot, providers, explicitConnection);
		if (attempt.ok) return { ...attempt.connection, routeSource: "connection named in the call" };
		throw new Error(attempt.message);
	}

	// A slot the call names but the active preset leaves unset is a configuration error, not an unavailable route:
	// falling back would run the worker somewhere the operator never chose.
	if (req.slot && slotBinding === null) {
		const preset = workerConnections.presets.use;
		throw new Error(
			`dispatch: route admission refused: slot '${req.slot}' named in the call ${isPresetSlot(req.slot) ? `is not set by ${preset === null ? "any active preset" : `preset '${preset}'`}` : `is not one of ${PRESET_SLOTS.join(", ")}`}`,
		);
	}
	let selection: RouteSelection | null = null;
	let source = "fleet default";
	if (slotBinding !== null) {
		selection = {
			label: `agent ${req.agentId} slot ${slotBinding.slot}`,
			connectionId: slotBinding.connection,
			selectedWorkerConnection: slotRoutes[slotBinding.slot] ?? null,
			problem: null,
		};
		source = req.slot ? `preset slot ${slotBinding.slot} named in the call` : `preset slot ${slotBinding.slot}`;
	}

	if (!selection) {
		const capabilityMatchedWorker = pickCapabilityMatchedWorker(
			req.requiredCapabilities,
			req.workerRuntime,
			workerDefault,
			slotRoutes,
			providers,
		);
		if (capabilityMatchedWorker?.connection) {
			selection = {
				label: `capability/runtime matched connection ${capabilityMatchedWorker.connection}`,
				connectionId: capabilityMatchedWorker.connection,
				selectedWorkerConnection: capabilityMatchedWorker,
				problem: null,
			};
			source = "fleet connection matching the required capabilities";
		}
	}

	if (!selection) {
		selection = {
			label: "fleet default",
			connectionId: workerDefault?.connection ?? null,
			selectedWorkerConnection: workerDefault,
			problem: workerDefault?.connection ? null : "not configured",
		};
	}

	if (selection.label === "fleet default" && req.workerRuntime && selection.connectionId) {
		const defaultRuntime = runtimeIdForConnection(providers, selection.connectionId);
		if (defaultRuntime !== null && defaultRuntime !== req.workerRuntime) {
			selection = {
				...selection,
				connectionId: null,
				problem: `fleet default connection '${selection.connectionId}' does not use requested runtime '${req.workerRuntime}'`,
			};
		}
	}

	if (selection.connectionId) {
		const attempt = resolveSelectedDispatchConnection(
			req,
			workerDefault,
			selection.selectedWorkerConnection,
			providers,
			selection.connectionId,
		);
		if (attempt.ok) return { ...attempt.connection, routeSource: source };
		selection = { ...selection, problem: attempt.reason };
	}

	const selectedModel = req.model ?? selection.selectedWorkerConnection?.model ?? null;
	const selectedThinkingLevel = (selection.selectedWorkerConnection?.thinkingLevel ?? "off") as ThinkingLevel;
	const selectedThinkingLevelExplicit = selection.selectedWorkerConnection?.thinkingLevelExplicit === true;
	const excludedConnections = sideRoleConnectionIds(settings, slotBinding, workerConnections);
	const fallback = pickBestAvailableWorker(
		providers,
		connectionOrder,
		req.requiredCapabilities,
		req.workerRuntime,
		selectedModel,
		selectedThinkingLevel,
		selectedThinkingLevelExplicit,
		excludedConnections,
	);
	if (fallback) {
		const reason = compactRouteReason(selection.problem);
		const warning = `dispatch: ${selection.label} unavailable (${reason}); using best-available connection ${fallback.status.connection.id}`;
		const attempt = resolveSelectedDispatchConnection(
			req,
			workerDefault,
			fallback.workerConnection,
			providers,
			fallback.status.connection.id,
			warning,
		);
		if (attempt.ok)
			return {
				...attempt.connection,
				routeSource: `best-available connection; ${selection.label} unavailable (${reason})`,
			};
		throw new Error(`${warning}; fallback failed (${compactRouteReason(attempt.reason)})`);
	}

	const runtimeSuffix = req.workerRuntime ? ` for runtime '${req.workerRuntime}'` : "";
	const base = `dispatch: ${selection.label} unavailable (${compactRouteReason(selection.problem)}); no best-available dispatch connection found${runtimeSuffix}`;
	if (selection.label === "fleet default" && selection.problem === "not configured") {
		throw new Error(`${base} (set the fleet default, a preset's workers slot, or pass connection)`);
	}
	throw new Error(base);
}

export function enforceCapabilityGate(
	connectionId: string,
	capabilities: CapabilityFlags | null,
	required: ReadonlyArray<string> | undefined,
): void {
	if (!required || required.length === 0) return;
	if (!capabilities) {
		throw new Error(`dispatch: admission denied: capability info unavailable for connection '${connectionId}'`);
	}
	const caps = capabilities as unknown as Record<string, unknown>;
	for (const name of required) {
		const value = caps[name];
		if (value === undefined || value === false || value === 0 || value === "") {
			throw new Error(`dispatch: admission denied: capability '${name}' not supported by connection '${connectionId}'`);
		}
	}
}
