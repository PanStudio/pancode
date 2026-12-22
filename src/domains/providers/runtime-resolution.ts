// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { defaultModelTier, type ModelTier } from "../../core/model-tier.js";
import { runOverrides } from "../../core/run-overrides.js";
import { pricingBasisFields } from "../../core/telemetry/pricing.js";
import { connectionRequiresAuth } from "./auth/index.js";
import { ignoredCapabilityRaises } from "./capabilities.js";
import type { EffectivePricing } from "./catalog.js";
import { getCatalogModelForRuntime, resolveEffectivePricing } from "./catalog.js";
import { resolveConnectionCatalogModelId } from "./connection-catalog-rows.js";
import type { ConnectionStatus, ProvidersContract } from "./contract.js";
import { isConnectionEligibleRuntime, isOrchestratorEligibleRuntime } from "./eligibility.js";
import {
	applyModelCapabilityPatch,
	probeCapabilitiesForModel,
	resolveModelCapabilities,
} from "./model-capabilities.js";
import {
	contextSlotsForModel,
	hasLiveModelCatalog,
	liveCatalogListsModel,
	loadedContextWindowForModel,
} from "./model-discovery.js";
import {
	type ReasoningClass,
	type ResolvedModelRuntimeCapabilities,
	reasoningClassForMechanism,
	resolveConnectionRuntimeCapabilities,
} from "./model-runtime-capabilities.js";
import { runtimeNotRegistered } from "./runtime-not-registered.js";
import type { CapabilityFlags, ThinkingLevel } from "./types/capability-flags.js";
import { THINKING_LEVELS } from "./types/capability-flags.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { ContextWindowSlots } from "./types/context-window-slots.js";
import type { KnowledgeBase } from "./types/knowledge-base.js";
import type {
	RuntimeApiFamily,
	RuntimeAuth,
	RuntimeDescriptor,
	RuntimeKind,
	RuntimeTier,
} from "./types/runtime-descriptor.js";

/**
 * The layer that answered `effectiveContextWindow`, most authoritative first.
 * `loaded` is the window a backend reports having this model open at; `probe` is
 * a route or model limit the connection reported without resident instance state.
 * `descriptor-default` remains for historical snapshots.
 */
export type ContextWindowSource =
	| "catalog"
	| "probe"
	| "loaded"
	| "connection-override"
	| "model-hint"
	| "descriptor-default"
	| "unknown";

type ResolvedFieldKind = "serving-limit" | "model-maximum" | "default" | "request-choice" | "unknown";

/** A positive serving limit is distinct from a model's declared maximum. */
export interface ResolvedNumericField {
	value: number | null;
	source: ContextWindowSource;
	kind: ResolvedFieldKind;
	observedAt: string | null;
}

export interface ContextWindowDetails {
	/** Best static knowledge of the model's maximum; zero when none is known. */
	declaredContextWindow: number;
	modelMaximum: ResolvedNumericField;
	servingLimit: ResolvedNumericField;
	/** Raw probe result, when the connection was probed. */
	probedContextWindow: number | null;
	/** Context the backend reports this model loaded at; only some runtimes report it. */
	loadedContextWindow: number | null;
	/** The serving limit for new snapshots; zero means unknown. */
	desiredContextWindow: number;
	/** What the connection actually offers; zero means unknown. */
	effectiveContextWindow: number;
	/** Where `effectiveContextWindow` came from. */
	contextWindowSource: ContextWindowSource;
	/**
	 * Present when the probed window is a per-request share of the server's
	 * KV budget (llama.cpp `--ctx-size` over `--parallel` slots), so the
	 * operator surfaces can render `196,608 (786,432 / 4 slots)`.
	 */
	contextWindowSlots: ContextWindowSlots | null;
	/** Actionable guidance when the serving window is unknown. */
	provenanceNotice: string | null;
}

type RuntimeResolutionUse = "orchestrator" | "print" | "dispatch";
export type RuntimeResolutionSeverity = "info" | "warning" | "error";

export interface RuntimeResolutionDiagnostic {
	severity: RuntimeResolutionSeverity;
	code: string;
	message: string;
}

export interface RuntimeCapabilityDecision {
	chat: boolean;
	tools: boolean;
	reasoning: boolean;
	vision: boolean;
	streaming: boolean;
	contextWindow: number;
	maxTokens: number;
}

export interface ResolvedRuntimeConnection {
	connectionId: string;
	connection: ConnectionDescriptor;
	runtime: RuntimeDescriptor;
	runtimeId: string;
	runtimeKind: RuntimeKind;
	apiFamily: RuntimeApiFamily;
	auth: RuntimeAuth;
	authRequired: boolean;
	wireModelId: string;
	pricedBy: EffectivePricing["pricedBy"];
	/** The free rule when `pricedBy` is `free` (`resolveEffectivePricing`). */
	freeRule?: EffectivePricing["freeRule"];
	requestedThinkingLevel: ThinkingLevel;
	thinkingLevelExplicit?: boolean;
	effectiveThinkingLevel: ThinkingLevel;
	capabilities: CapabilityFlags;
	capabilityDecisions: RuntimeCapabilityDecision;
	modelRuntime: ResolvedModelRuntimeCapabilities;
	/** True when live probe/detection data should beat synthesized model hints for reasoning. */
	modelReasoningAuthoritative: boolean;
	diagnostics: RuntimeResolutionDiagnostic[];
	runtimeTier?: RuntimeTier;
	/** See `resolvedModelTier`; fixed for the process once a model first resolves (WTF-P 0.8.3 C1). */
	modelTier?: ModelTier;
	/** False only when the route turns prompt caching off; see `promptCachingFor`. */
	promptCaching?: boolean;
	contextWindowDetails: ContextWindowDetails;
	maxOutputTokensField: ResolvedNumericField;
	/**
	 * Provenance of the `tools` decision when a live tool-call probe ran against
	 * this exact model. Absent when `tools` is a declared or default capability.
	 */
	toolsVerification?: ToolsVerification;
}

export interface ToolsVerification {
	source: "probe";
	status: "verified" | "failed";
	/** Epoch ms when the probe finished. */
	checkedAt: number;
	error?: string;
}

export interface RuntimeConnectionSnapshot {
	connectionId: string;
	runtimeId: string;
	runtimeKind: RuntimeKind;
	apiFamily: RuntimeApiFamily;
	auth: RuntimeAuth;
	authRequired: boolean;
	wireModelId: string;
	requestedThinkingLevel: ThinkingLevel;
	effectiveThinkingLevel: ThinkingLevel;
	capabilities: RuntimeCapabilityDecision;
	contextWindowField: ResolvedNumericField;
	modelMaximumField: ResolvedNumericField;
	maxOutputTokensField: ResolvedNumericField;
	thinking: {
		mechanism: ResolvedModelRuntimeCapabilities["thinking"]["mechanism"];
		/** Derived reasoning class: never | switchable | always. */
		class: ReasoningClass;
		display: string;
		supportedLevels: ReadonlyArray<ThinkingLevel>;
		budgetEnforcement: ResolvedModelRuntimeCapabilities["thinking"]["budgetEnforcement"];
		noticeKind: ResolvedModelRuntimeCapabilities["thinking"]["noticeKind"];
		notice: string;
	};
	request: ResolvedModelRuntimeCapabilities["request"];
	response: ResolvedModelRuntimeCapabilities["response"];
	diagnostics: RuntimeResolutionDiagnostic[];
	runtimeTier?: RuntimeTier;
	/** The orchestrator's tier for this model, so a worker reports and renders by its own model. */
	modelTier?: ModelTier;
	promptCaching?: boolean;
	toolsVerification?: ToolsVerification;
}

type RuntimeConnectionResolution =
	| { ok: true; connection: ResolvedRuntimeConnection; diagnostics: RuntimeResolutionDiagnostic[] }
	| { ok: false; diagnostics: RuntimeResolutionDiagnostic[] };

interface ResolveRuntimeConnectionInput {
	connectionId?: string | null;
	wireModelId?: string | null;
	requestedThinkingLevel?: ThinkingLevel;
	/** False when `requestedThinkingLevel` came from an implicit default rather than explicit operator configuration. */
	thinkingLevelExplicit?: boolean;
	requiredCapabilities?: ReadonlyArray<string>;
	use?: RuntimeResolutionUse;
	requireTools?: boolean;
	requireStreaming?: boolean;
	requireOutputBudget?: boolean;
}

function diagnostic(severity: RuntimeResolutionSeverity, code: string, message: string): RuntimeResolutionDiagnostic {
	return { severity, code, message };
}

function hasError(diagnostics: ReadonlyArray<RuntimeResolutionDiagnostic>): boolean {
	return diagnostics.some((entry) => entry.severity === "error");
}

function statusFor(
	providers: ProvidersContract,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	_wireModelId: string,
): ConnectionStatus {
	const existing = providers.list().find((entry) => entry.connection.id === connection.id);
	if (existing) return existing;
	const capabilities: CapabilityFlags = { ...runtime.defaultCapabilities, ...(connection.capabilities ?? {}) };
	return {
		connection,
		runtime,
		available: true,
		reason: "synthetic-status",
		health: { status: "unknown", lastCheckAt: null, lastError: null, latencyMs: null },
		capabilities,
		probeCapabilities: null,
		probeModelCapabilities: null,
		probeModelId: null,
		discoveredModels: runtime.knownModels ?? [],
	};
}

function requiredCapabilitySupported(capabilities: CapabilityFlags, name: string): boolean {
	const value = (capabilities as unknown as Record<string, unknown>)[name];
	return value !== undefined && value !== false && value !== 0 && value !== "";
}

function streamingDecision(runtime: RuntimeDescriptor): boolean {
	// HTTP/native runtimes stream through pi-ai and PanCode's loop. The sanctioned
	// Claude Code worker runtimes stream through their SDK/CLI worker runners.
	return isConnectionEligibleRuntime(runtime);
}

function runtimeSupportsUse(runtime: RuntimeDescriptor, use: RuntimeResolutionUse): boolean {
	if (use === "dispatch") return isConnectionEligibleRuntime(runtime);
	return isOrchestratorEligibleRuntime(runtime);
}

function capabilityDecisions(runtime: RuntimeDescriptor, capabilities: CapabilityFlags): RuntimeCapabilityDecision {
	return {
		chat: capabilities.chat,
		tools: capabilities.tools,
		reasoning: capabilities.reasoning,
		vision: capabilities.vision,
		streaming: streamingDecision(runtime),
		contextWindow: capabilities.contextWindow,
		maxTokens: capabilities.maxTokens,
	};
}

function appendCapabilityDiagnostics(
	diagnostics: RuntimeResolutionDiagnostic[],
	input: ResolveRuntimeConnectionInput,
	capabilities: CapabilityFlags,
	decisions: RuntimeCapabilityDecision,
	connectionId: string,
): void {
	if (!decisions.chat) {
		diagnostics.push(
			diagnostic("error", "chat-unsupported", `connection '${connectionId}' does not advertise chat support`),
		);
	}
	if (input.requireTools === true && !decisions.tools) {
		diagnostics.push(
			diagnostic("warning", "tools-unsupported", `connection '${connectionId}' does not support tool calls`),
		);
	}
	if (input.requireStreaming === true && !decisions.streaming) {
		diagnostics.push(
			diagnostic("error", "streaming-unsupported", `connection '${connectionId}' cannot stream responses`),
		);
	}
	if (input.requireOutputBudget === true && decisions.maxTokens <= 0) {
		// Unknown is a normal state: no server or profile named a cap, so the configured request
		// budget applies and the server enforces its own. Info keeps it out of every start-up notice.
		diagnostics.push(
			diagnostic(
				"info",
				"output-budget-unknown",
				`connection '${connectionId}' does not report an output limit; the request budget applies and the server enforces its own`,
			),
		);
	}
	for (const capability of input.requiredCapabilities ?? []) {
		if (!requiredCapabilitySupported(capabilities, capability)) {
			diagnostics.push(
				diagnostic(
					"error",
					"required-capability-missing",
					`connection '${connectionId}' does not satisfy required capability '${capability}'`,
				),
			);
		}
	}
}

function appendThinkingDiagnostics(
	diagnostics: RuntimeResolutionDiagnostic[],
	resolved: ResolvedModelRuntimeCapabilities,
	requested: ThinkingLevel,
	explicit = true,
): void {
	const thinking = resolved.thinking;
	if (thinking.effectiveLevel !== requested) {
		// A profile that lacks the requested rung and carries a higher one maps up to it (a
		// route that rejects `high` and serves `xhigh`). The operator cannot act on that, so it
		// stays info and out of start-up notices; a mapping down or to a switch still warns.
		// An explicit `off` mapped to an always-on level warns, whereas an implicit default `off` stays info.
		const order: ReadonlyArray<ThinkingLevel> = THINKING_LEVELS;
		const mappedUp = order.indexOf(thinking.effectiveLevel) > order.indexOf(requested);
		const informational = mappedUp && (requested !== "off" || !explicit);
		diagnostics.push(
			diagnostic(
				informational ? "info" : "warning",
				"thinking-coerced",
				`thinking ${requested} resolved to ${thinking.display} for ${resolved.runtimeId}/${resolved.modelId}` +
					(mappedUp ? `; the model profile supports ${thinking.supportedLevels.join(", ")}` : ""),
			),
		);
	}
	if (thinking.notice.length === 0) return;
	const severity: RuntimeResolutionSeverity =
		thinking.noticeKind === "unsupported" ||
		thinking.noticeKind === "always-on" ||
		thinking.noticeKind === "ignored-on-off"
			? "warning"
			: "info";
	diagnostics.push(diagnostic(severity, `thinking-${thinking.noticeKind}`, thinking.notice));
}

const CHAT_TEMPLATE_KWARGS_UNDELIVERABLE = "chat-template-kwargs-undeliverable";

/**
 * One warning when the family declares chat-template kwargs the runtime
 * cannot carry (#268). LM Studio ignores `chat_template_kwargs` for every
 * family measured, so a Nemotron 3.5 connection on that runtime runs without the
 * `force_nonempty_content` its card asks for; the operator sees that once per
 * connection and model rather than finding the key silently missing from the wire.
 */
function appendChatTemplateKwargsDiagnostics(
	diagnostics: RuntimeResolutionDiagnostic[],
	resolved: ResolvedModelRuntimeCapabilities,
): void {
	const undeliverable = resolved.request.undeliverableChatTemplateKwargs;
	if (!undeliverable || undeliverable.keys.length === 0) return;
	const keys = undeliverable.keys.join(", ");
	const declared = undeliverable.declaredUnsupported
		? "its family entry marks them unsupported there"
		: "its family entry does not say so";
	diagnostics.push(
		diagnostic(
			"warning",
			CHAT_TEMPLATE_KWARGS_UNDELIVERABLE,
			`chat-template kwargs ${keys} cannot reach ${resolved.runtimeId}, which ignores chat_template_kwargs; ${resolved.modelId} runs without them and ${declared}`,
		),
	);
}

function nonNegativeFiniteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

interface ModelCapabilitiesResolution {
	capabilities: CapabilityFlags;
	reasoningAuthoritative: boolean;
}

function probeReasoningApplies(status: ConnectionStatus, wireModelId: string): boolean {
	return probeCapabilitiesForModel(status, wireModelId)?.reasoning !== undefined;
}

/**
 * Warn instead of silently passing a model id the connection does not advertise.
 * The id still resolves (local servers accept ids they never listed), but a
 * typo or a stale settings entry surfaces here instead of at stream time.
 * Silent only when there is no basis to judge: no configured wireModels and
 * no live catalog yet.
 */
function unknownModelDiagnostic(
	connection: ConnectionDescriptor,
	status: ConnectionStatus,
	wireModelId: string,
): RuntimeResolutionDiagnostic | null {
	const configured = (connection.wireModels ?? []).map((id) => id.trim()).filter((id) => id.length > 0);
	const probed = hasLiveModelCatalog(status);
	const live = probed ? status.discoveredModels : null;
	if (configured.length === 0 && live === null) return null;
	if (configured.includes(wireModelId) || (probed && liveCatalogListsModel(status, wireModelId))) return null;
	// `discoveredModelsSource === "probe"` with `[]` is a confirmed zero-model
	// listing; an unavailable or unreadable listing stays `"none"` (or `"cache"`)
	// and never enters `live`.
	if (live !== null && live.length === 0 && configured.length === 0) {
		return diagnostic(
			"warning",
			"model-catalog-empty",
			`connection '${connection.id}' confirmed an empty live model catalog, so '${wireModelId}' is not currently advertised there; requests will send the id as-is. Load or expose the model on the server, or re-probe with: pancode connections --probe`,
		);
	}
	const sources = [
		...(configured.length > 0 ? ["configured wireModels"] : []),
		...(live !== null ? [live.length > 0 ? "live model catalog" : "confirmed empty live model catalog"] : []),
	];
	return diagnostic(
		"warning",
		"model-not-in-catalog",
		`model '${wireModelId}' is not in connection '${connection.id}' ${sources.join(" or ")}; requests will send the id as-is. Fix the settings entry or add the model to the server if this is unintended.`,
	);
}

function modelCapabilitiesFor(
	providers: ProvidersContract,
	status: ConnectionStatus,
	wireModelId: string,
): ModelCapabilitiesResolution {
	const detectedReasoning = providers.getDetectedReasoning(status.connection.id, wireModelId);
	return {
		capabilities: resolveModelCapabilities(status, wireModelId, providers.knowledgeBase, { detectedReasoning }),
		reasoningAuthoritative: detectedReasoning !== null || probeReasoningApplies(status, wireModelId),
	};
}

export function resolveRuntimeConnection(
	providers: ProvidersContract,
	input: ResolveRuntimeConnectionInput,
): RuntimeConnectionResolution {
	const diagnostics: RuntimeResolutionDiagnostic[] = [];
	const connectionId = input.connectionId?.trim();
	if (!connectionId) {
		return {
			ok: false,
			diagnostics: [diagnostic("error", "connection-not-configured", "no connection is configured")],
		};
	}

	const connection = providers.getConnection(connectionId);
	if (!connection) {
		return {
			ok: false,
			diagnostics: [
				diagnostic("error", "connection-not-found", `connection '${connectionId}' not found in settings.connections`),
			],
		};
	}

	const runtime = providers.getRuntime(connection.runtime);
	if (!runtime) {
		return {
			ok: false,
			diagnostics: [diagnostic("error", "runtime-not-registered", runtimeNotRegistered(connection.runtime))],
		};
	}

	if (!isConnectionEligibleRuntime(runtime)) {
		return {
			ok: false,
			diagnostics: [
				diagnostic(
					"error",
					"runtime-connection-unsupported",
					`connection '${connectionId}' uses runtime '${runtime.id}' (${runtime.kind}); PanCode cannot drive this runtime as a connection`,
				),
			],
		};
	}

	const resolutionUse = input.use ?? "orchestrator";
	if (!runtimeSupportsUse(runtime, resolutionUse)) {
		return {
			ok: false,
			diagnostics: [
				diagnostic(
					"error",
					"runtime-use-unsupported",
					`connection '${connectionId}' uses runtime '${runtime.id}' (${runtime.kind}); this runtime is only supported for worker dispatch`,
				),
			],
		};
	}

	const wireModelId = input.wireModelId?.trim() || connection.defaultModel?.trim();
	if (!wireModelId) {
		return {
			ok: false,
			diagnostics: [diagnostic("error", "model-not-configured", `connection '${connectionId}' has no model configured`)],
		};
	}

	const status = statusFor(providers, connection, runtime, wireModelId);
	const unknownModel = unknownModelDiagnostic(connection, status, wireModelId);
	if (unknownModel) diagnostics.push(unknownModel);

	const requestedThinkingLevel = input.requestedThinkingLevel ?? "off";
	const capabilityResolution = modelCapabilitiesFor(providers, status, wireModelId);
	const capabilities: CapabilityFlags = { ...capabilityResolution.capabilities };
	const modelProbe = probeCapabilitiesForModel(status, wireModelId);
	const probedContextWindow = modelProbe?.contextWindow ?? null;
	// Discovery's per-model loaded window, which the probe capabilities cannot
	// carry: `probeCapabilitiesForModel` answers for the connection's default model
	// and reports a window without saying whether it is the one being served.
	const observedLoadedContextWindow = loadedContextWindowForModel(status, wireModelId);
	const loadedContextWindow = observedLoadedContextWindow;
	const contextWindowDetails = resolveContextWindowDetails(
		connection,
		runtime,
		wireModelId,
		providers.knowledgeBase,
		probedContextWindow,
		loadedContextWindow,
		undefined,
		contextSlotsForModel(status, wireModelId),
		modelProbe?.contextWindow !== undefined ? (status.health?.lastCheckAt ?? null) : null,
		observedLoadedContextWindow !== null ? (status.health?.lastCheckAt ?? null) : null,
		status.discoveredModelStates?.[wireModelId]?.modelMaxContextLength ?? null,
		status.health?.lastCheckAt ?? null,
	);
	capabilities.contextWindow = contextWindowDetails.effectiveContextWindow;
	const maxOutputTokensField = resolveMaxOutputTokensField(
		connection,
		runtime,
		wireModelId,
		providers.knowledgeBase,
		modelProbe?.maxTokens,
		status.health?.lastCheckAt ?? null,
	);
	capabilities.maxTokens = maxOutputTokensField.value ?? 0;
	if (contextWindowDetails.provenanceNotice) {
		// Keep the unknown state visible during execution: the server will be
		// the first authority to reject a request that exceeds its limit.
		diagnostics.push(diagnostic("warning", "context-window-unverified", contextWindowDetails.provenanceNotice));
	}
	// The server's report stands over an operator claim; say so where the resolved capabilities are shown.
	for (const flag of ignoredCapabilityRaises(modelProbe, connection.capabilities)) {
		diagnostics.push(
			diagnostic(
				"info",
				"capability-override-ignored",
				`connection '${connectionId}' sets ${flag}: true, but the server reports ${flag} unsupported for '${wireModelId}'; the report stands`,
			),
		);
	}

	const modelRuntime = resolveConnectionRuntimeCapabilities(
		connection,
		runtime,
		wireModelId,
		capabilities,
		providers.knowledgeBase,
		requestedThinkingLevel,
	);
	const decisions = capabilityDecisions(runtime, capabilities);
	appendCapabilityDiagnostics(diagnostics, input, capabilities, decisions, connectionId);
	appendThinkingDiagnostics(diagnostics, modelRuntime, requestedThinkingLevel, input.thinkingLevelExplicit !== false);
	appendChatTemplateKwargsDiagnostics(diagnostics, modelRuntime);
	const toolsVerification = toolsVerificationFor(status, wireModelId);
	if (toolsVerification?.status === "failed") {
		diagnostics.push(
			diagnostic(
				"warning",
				"tools-probe-failed",
				`connection '${connectionId}' model '${wireModelId}' failed the live tool-call probe: ${toolsVerification.error ?? "unknown error"}`,
			),
		);
	}

	if (hasError(diagnostics)) return { ok: false, diagnostics };

	const resolved: ResolvedRuntimeConnection = {
		connectionId: connection.id,
		connection,
		runtime,
		runtimeId: runtime.id,
		runtimeKind: runtime.kind,
		apiFamily: runtime.apiFamily,
		auth: runtime.auth,
		authRequired: connectionRequiresAuth(connection, runtime),
		wireModelId,
		...pricingBasisFields(resolveEffectivePricing(connection, runtime, wireModelId)),
		requestedThinkingLevel,
		...(input.thinkingLevelExplicit !== undefined ? { thinkingLevelExplicit: input.thinkingLevelExplicit } : {}),
		effectiveThinkingLevel: modelRuntime.thinking.effectiveLevel,
		capabilities,
		capabilityDecisions: decisions,
		modelRuntime,
		modelReasoningAuthoritative: capabilityResolution.reasoningAuthoritative,
		diagnostics,
		contextWindowDetails,
		maxOutputTokensField,
	};
	if (runtime.tier !== undefined) resolved.runtimeTier = runtime.tier;
	resolved.modelTier = resolvedModelTier(providers, resolved);
	resolved.promptCaching = promptCachingFor(connection, runtime);
	if (toolsVerification) resolved.toolsVerification = toolsVerification;
	return { ok: true, connection: resolved, diagnostics };
}

/**
 * Tiers this process already settled, by connection, runtime, model and the
 * catalog model the id names. A later probe that reports a different window must
 * not move a tier, or it would switch a template's variant mid-session. An alias
 * (`opus` on claude-sdk) settles again only when a listing first says which model
 * it names, or names another one; an expired listing keeps the last answer.
 * A model switch resolves a different key, and a restart starts empty.
 */
const settledModelTiers = new Map<string, ModelTier>();

/** The operator's `models.<id>.tier` when set, otherwise `defaultModelTier` over what resolution knows. */
function resolvedModelTier(
	providers: ProvidersContract,
	resolved: Pick<
		ResolvedRuntimeConnection,
		"connectionId" | "connection" | "runtimeId" | "wireModelId" | "contextWindowDetails" | "runtimeTier"
	>,
): ModelTier {
	const catalogModelId = resolveConnectionCatalogModelId(resolved.connection, resolved.wireModelId);
	const key = `${resolved.connectionId}\u0000${resolved.runtimeId}\u0000${resolved.wireModelId}\u0000${catalogModelId}`;
	const settled = settledModelTiers.get(key);
	if (settled !== undefined) return settled;
	const tier =
		providers.modelTierOverride?.(resolved.wireModelId) ??
		defaultModelTier({
			modelId: catalogModelId,
			contextWindow: resolved.contextWindowDetails.effectiveContextWindow,
			...(resolved.runtimeTier !== undefined ? { runtimeTier: resolved.runtimeTier } : {}),
			inCatalog: getCatalogModelForRuntime(resolved.runtimeId, resolved.wireModelId, resolved.connection) !== undefined,
		});
	settledModelTiers.set(key, tier);
	return tier;
}

/**
 * Whether requests on this route may use the provider's prompt cache: false
 * when the connection sets `cache.retention: none`, or when an Anthropic route
 * leaves retention to `PANCODE_ANTHROPIC_CACHE_RETENTION` and that says
 * none, the same order `effectiveCacheRetention` applies per request.
 */
function promptCachingFor(connection: ConnectionDescriptor, runtime: RuntimeDescriptor): boolean {
	const retention = connection.cache?.retention;
	if (retention !== undefined) return retention !== "none";
	return !(runtime.apiFamily === "anthropic-messages" && process.env.PANCODE_ANTHROPIC_CACHE_RETENTION === "none");
}

/** The live tool-call probe's answer for this exact model, when one ran and was not skipped. */
function toolsVerificationFor(status: ConnectionStatus, wireModelId: string): ToolsVerification | null {
	const probe = status.toolProbe;
	if (!probe || probe.modelId !== wireModelId || probe.status === "skipped") return null;
	const out: ToolsVerification = { source: "probe", status: probe.status, checkedAt: probe.checkedAt };
	if (probe.error !== undefined) out.error = probe.error;
	return out;
}

function modelHintPatch(connection: ResolvedRuntimeConnection, model: unknown): Partial<CapabilityFlags> {
	if (!model || typeof model !== "object") return {};
	const record = model as Record<string, unknown>;
	const patch: Partial<CapabilityFlags> = {};
	if (
		!connection.modelReasoningAuthoritative &&
		typeof record.reasoning === "boolean" &&
		record.reasoning !== connection.capabilities.reasoning
	) {
		patch.reasoning = record.reasoning;
	}
	// No vision patch: a synthesized model's input list comes from the runtime defaults, catalog and
	// knowledge base without the live probe, so it can only discard what the resolution already knows.
	return patch;
}

function withoutStaleRuntimeDiagnostics(
	diagnostics: ReadonlyArray<RuntimeResolutionDiagnostic>,
	decisions: RuntimeCapabilityDecision,
): RuntimeResolutionDiagnostic[] {
	return diagnostics.filter((entry) => {
		if (entry.code.startsWith("thinking-")) return false;
		if (entry.code === CHAT_TEMPLATE_KWARGS_UNDELIVERABLE) return false;
		if (entry.code === "context-window-unverified" && decisions.contextWindow > 0) return false;
		if (entry.code === "output-budget-unknown" && decisions.maxTokens > 0) return false;
		if (entry.code === "tools-unsupported" && decisions.tools) return false;
		return true;
	});
}

/** The model a runtime builds for this route, and the resolution its hints refine: one synthesis for a live agent and a preview. */
export function synthesizeConnectionModel(
	connection: ResolvedRuntimeConnection,
	knowledgeBase?: KnowledgeBase | null,
): {
	model: ReturnType<ResolvedRuntimeConnection["runtime"]["synthesizeModel"]>;
	runtimeResolution: ResolvedRuntimeConnection;
} {
	const kbHit = knowledgeBase?.lookup(connection.wireModelId, connection.runtime.id) ?? null;
	const model = connection.runtime.synthesizeModel(connection.connection, connection.wireModelId, kbHit);
	const runtimeResolution = refineRuntimeConnectionWithModelHints(connection, model, knowledgeBase);
	applyModelCapabilityPatch(model, runtimeResolution.capabilities);
	return { model, runtimeResolution };
}

export function refineRuntimeConnectionWithModelHints(
	connection: ResolvedRuntimeConnection,
	model: unknown,
	knowledgeBase?: KnowledgeBase | null,
): ResolvedRuntimeConnection {
	const patch = modelHintPatch(connection, model);
	const hintRecord = model && typeof model === "object" ? (model as Record<string, unknown>) : undefined;
	// Pi's cloud catalog is a labeled model maximum. A synthesized local model
	// repeats runtime defaults and cannot establish a serving window.
	const cloudHintAllowed =
		connection.runtime.tier === "cloud" && typeof connection.runtime.probeServingWindows !== "function";
	const hasConfiguredContextWindow = positiveWindow(connection.connection.capabilities?.contextWindow) !== undefined;
	const modelHintContextWindow =
		cloudHintAllowed && !hasConfiguredContextWindow ? nonNegativeFiniteNumber(hintRecord?.contextWindow) : undefined;
	const modelHintMaxOutputTokens = cloudHintAllowed
		? positiveWindow(nonNegativeFiniteNumber(hintRecord?.maxTokens))
		: undefined;
	const windowHintFillsUnknown =
		connection.contextWindowDetails.modelMaximum.value === null &&
		modelHintContextWindow !== undefined &&
		modelHintContextWindow > 0;
	const maxOutputHintFillsUnknown =
		connection.maxOutputTokensField.value === null && modelHintMaxOutputTokens !== undefined;
	if (Object.keys(patch).length === 0 && !windowHintFillsUnknown && !maxOutputHintFillsUnknown) return connection;
	const capabilities: CapabilityFlags = { ...connection.capabilities, ...patch };
	const maxOutputTokensField: ResolvedNumericField = maxOutputHintFillsUnknown
		? { value: modelHintMaxOutputTokens, source: "model-hint", kind: "model-maximum", observedAt: null }
		: connection.maxOutputTokensField;
	capabilities.maxTokens = maxOutputTokensField.value ?? 0;
	const contextWindowDetails = resolveContextWindowDetails(
		connection.connection,
		connection.runtime,
		connection.wireModelId,
		knowledgeBase ?? null,
		connection.contextWindowDetails.probedContextWindow,
		// A synthesized model hint carries the model's declared window, never the
		// one the backend has open. Re-resolving without the loaded number would
		// hand the planner the declared window back on the first refinement.
		connection.contextWindowDetails.loadedContextWindow,
		modelHintContextWindow,
		connection.contextWindowDetails.contextWindowSlots,
		connection.contextWindowDetails.servingLimit.observedAt,
		connection.contextWindowDetails.contextWindowSource === "loaded"
			? connection.contextWindowDetails.servingLimit.observedAt
			: null,
		connection.contextWindowDetails.modelMaximum.source === "probe"
			? connection.contextWindowDetails.modelMaximum.value
			: null,
		connection.contextWindowDetails.modelMaximum.observedAt,
	);
	capabilities.contextWindow = contextWindowDetails.effectiveContextWindow;

	const modelRuntime = resolveConnectionRuntimeCapabilities(
		connection.connection,
		connection.runtime,
		connection.wireModelId,
		capabilities,
		knowledgeBase ?? null,
		connection.requestedThinkingLevel,
		{
			...(model !== undefined ? { model } : {}),
			...(connection.modelRuntime.quirks ? { fallbackQuirks: connection.modelRuntime.quirks } : {}),
			...(connection.modelRuntime.family ? { fallbackFamily: connection.modelRuntime.family } : {}),
		},
	);
	const decisions = capabilityDecisions(connection.runtime, capabilities);
	const diagnostics = withoutStaleRuntimeDiagnostics(connection.diagnostics, decisions);
	appendThinkingDiagnostics(
		diagnostics,
		modelRuntime,
		connection.requestedThinkingLevel,
		connection.thinkingLevelExplicit !== false,
	);
	appendChatTemplateKwargsDiagnostics(diagnostics, modelRuntime);
	return {
		...connection,
		capabilities,
		capabilityDecisions: decisions,
		modelRuntime,
		effectiveThinkingLevel: modelRuntime.thinking.effectiveLevel,
		diagnostics,
		contextWindowDetails,
		maxOutputTokensField,
	};
}

export function runtimeConnectionSnapshot(connection: ResolvedRuntimeConnection): RuntimeConnectionSnapshot {
	const snapshot: RuntimeConnectionSnapshot = {
		connectionId: connection.connectionId,
		runtimeId: connection.runtimeId,
		runtimeKind: connection.runtimeKind,
		apiFamily: connection.apiFamily,
		auth: connection.auth,
		authRequired: connection.authRequired,
		wireModelId: connection.wireModelId,
		requestedThinkingLevel: connection.requestedThinkingLevel,
		effectiveThinkingLevel: connection.effectiveThinkingLevel,
		capabilities: { ...connection.capabilityDecisions },
		contextWindowField: { ...connection.contextWindowDetails.servingLimit },
		modelMaximumField: { ...connection.contextWindowDetails.modelMaximum },
		maxOutputTokensField: { ...connection.maxOutputTokensField },
		thinking: {
			mechanism: connection.modelRuntime.thinking.mechanism,
			class: reasoningClassForMechanism(connection.modelRuntime.thinking.mechanism),
			display: connection.modelRuntime.thinking.display,
			supportedLevels: [...connection.modelRuntime.thinking.supportedLevels],
			budgetEnforcement: connection.modelRuntime.thinking.budgetEnforcement,
			noticeKind: connection.modelRuntime.thinking.noticeKind,
			notice: connection.modelRuntime.thinking.notice,
		},
		request: { ...connection.modelRuntime.request },
		response: { ...connection.modelRuntime.response },
		diagnostics: connection.diagnostics.map((entry) => ({ ...entry })),
	};
	if (connection.runtimeTier !== undefined) snapshot.runtimeTier = connection.runtimeTier;
	if (connection.modelTier !== undefined) snapshot.modelTier = connection.modelTier;
	if (connection.promptCaching !== undefined) snapshot.promptCaching = connection.promptCaching;
	if (connection.toolsVerification !== undefined) snapshot.toolsVerification = { ...connection.toolsVerification };
	return snapshot;
}

export function firstRuntimeResolutionError(diagnostics: ReadonlyArray<RuntimeResolutionDiagnostic>): string | null {
	return diagnostics.find((entry) => entry.severity === "error")?.message ?? null;
}

/**
 * The warnings a successful resolution still carries. A resolution that
 * succeeded is not a resolution that was clean: an unadvertised model id or a
 * thinking level the runtime ignores resolves fine and still changes what the
 * run does, so the caller has something to report rather than discard.
 */
export function runtimeResolutionWarnings(diagnostics: ReadonlyArray<RuntimeResolutionDiagnostic>): string[] {
	return diagnostics.filter((entry) => entry.severity === "warning").map((entry) => entry.message);
}

/**
 * The warnings a surface that prints its own thinking-clamp line should
 * announce. `thinking-coerced` and `thinking-<kind>` are the two halves of
 * that one line, so when the resolved thinking carries a notice they are
 * dropped here: an always-on model printed three lines saying one thing
 * (issue #191). With no notice, a bare coercion is still worth a line.
 */
export function runtimeResolutionWarningsBesideThinkingNotice(
	diagnostics: ReadonlyArray<RuntimeResolutionDiagnostic>,
	thinkingNotice: string,
): string[] {
	if (thinkingNotice.trim().length === 0) return runtimeResolutionWarnings(diagnostics);
	return runtimeResolutionWarnings(diagnostics.filter((entry) => !entry.code.startsWith("thinking-")));
}

export function positiveWindow(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function resolveMaxOutputTokensField(
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	modelId: string,
	knowledgeBase: KnowledgeBase | null,
	probedMaxTokens: number | undefined,
	observedAt: string | null,
): ResolvedNumericField {
	const live = positiveWindow(probedMaxTokens);
	const configured = positiveWindow(connection.capabilities?.maxTokens);
	const modelMaximum =
		positiveWindow(knowledgeBase?.lookup(modelId, runtime.id)?.entry.modelMaxOutput) ??
		positiveWindow(getCatalogModelForRuntime(runtime.id, modelId, connection)?.maxTokens);
	if (live !== undefined) {
		return configured !== undefined && configured < live
			? { value: configured, source: "connection-override", kind: "request-choice", observedAt: null }
			: { value: live, source: "probe", kind: "serving-limit", observedAt };
	}
	if (configured !== undefined) {
		return { value: configured, source: "connection-override", kind: "request-choice", observedAt: null };
	}
	if (modelMaximum !== undefined) {
		return { value: modelMaximum, source: "catalog", kind: "model-maximum", observedAt: null };
	}
	return { value: null, source: "unknown", kind: "unknown", observedAt: null };
}

/** Keep a declared model maximum apart from the window this route serves. */
export function resolveContextWindowDetails(
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	wireModelId: string,
	knowledgeBase: KnowledgeBase | null,
	probedContextWindow: number | null,
	loadedContextWindow: number | null = null,
	modelHintContextWindow?: number,
	probedContextSlots: ContextWindowSlots | null = null,
	probeObservedAt: string | null = null,
	loadedObservedAt: string | null = null,
	reportedModelMaximum: number | null = null,
	modelMaximumObservedAt: string | null = null,
): ContextWindowDetails {
	const catalogModel = getCatalogModelForRuntime(runtime.id, wireModelId, connection);
	const kbHit = knowledgeBase?.lookup(wireModelId, runtime.id) ?? null;

	// Model-specific knowledge, most live first. A profile's ceiling and Pi's catalog
	// row are declared maxima, so neither becomes the window this route serves.
	let modelDeclared: number | undefined;
	let modelDeclaredSource: ContextWindowDetails["contextWindowSource"] = "unknown";
	const hintWindow = positiveWindow(modelHintContextWindow);
	const reportedMaximum = positiveWindow(reportedModelMaximum);
	const kbWindow = positiveWindow(kbHit?.entry.modelMaxContext);
	const catalogWindow = positiveWindow(catalogModel?.contextWindow);
	if (reportedMaximum !== undefined) {
		modelDeclared = reportedMaximum;
		modelDeclaredSource = "probe";
	} else if (kbWindow !== undefined) {
		modelDeclared = kbWindow;
		modelDeclaredSource = "catalog";
	} else if (catalogWindow !== undefined) {
		modelDeclared = catalogWindow;
		modelDeclaredSource = "catalog";
	} else if (hintWindow !== undefined) {
		modelDeclared = hintWindow;
		modelDeclaredSource = "model-hint";
	}

	const declaredContextWindow = modelDeclared ?? 0;
	const modelMaximum: ResolvedNumericField = {
		value: modelDeclared ?? null,
		source: modelDeclaredSource,
		kind: modelDeclared === undefined ? "unknown" : "model-maximum",
		observedAt: modelDeclaredSource === "probe" ? modelMaximumObservedAt : null,
	};

	const loadedWindow = positiveWindow(loadedContextWindow);
	const probeWindow = positiveWindow(probedContextWindow);
	const overrideWindow = positiveWindow(connection.capabilities?.contextWindow);
	const requestedWindow = positiveWindow(runtime.requestedContextWindow?.(connection));
	// Only a model maximum is capped here. A loaded window, an override, and a
	// requested window each name what the server serves, and none of them is cold.
	const coldCap = (maximum: number): number =>
		Math.min(maximum, positiveWindow(runtime.coldContextWindowCap) ?? maximum);
	let effective = 0;
	let source: ContextWindowSource = "unknown";
	let kind: ResolvedFieldKind = "unknown";
	if (requestedWindow !== undefined) {
		// The window every request asks for (Ollama `num_ctx`) is the one the
		// server will reload the model at, so a smaller loaded window is about to
		// stop being true. A smaller override or model maximum still caps it.
		effective = Math.min(requestedWindow, overrideWindow ?? requestedWindow, probeWindow ?? requestedWindow);
		source = probeWindow === effective && effective < requestedWindow ? "probe" : "connection-override";
		kind = source === "probe" ? "serving-limit" : "request-choice";
	} else if (loadedWindow !== undefined && (overrideWindow === undefined || loadedWindow <= overrideWindow)) {
		effective = loadedWindow;
		source = "loaded";
		kind = "serving-limit";
	} else if (overrideWindow !== undefined) {
		// A declaration cannot enlarge an observed server limit, including a
		// conservative limit retained after resident-state discovery failed.
		effective = Math.min(overrideWindow, probeWindow ?? overrideWindow);
		source = probeWindow !== undefined && probeWindow < overrideWindow ? "probe" : "connection-override";
		kind = source === "probe" ? "serving-limit" : "request-choice";
	} else if (probeWindow !== undefined) {
		effective = coldCap(probeWindow);
		// Not "loaded": a probed window is what the connection reported for the
		// model, and only a runtime that names its resident instance's window
		// has said anything about what is serving right now.
		source = "probe";
		kind = "serving-limit";
	} else if (
		runtime.tier === "cloud" &&
		typeof runtime.probeServingWindows !== "function" &&
		modelDeclared !== undefined
	) {
		// A hosted provider with no window endpoint keeps working through Pi's catalog
		// row, labeled an estimate so it is never read as a server report. A provider
		// that does have a window read stays unknown until it answers, and a local route never gets here.
		effective = modelDeclared;
		source = "catalog";
		kind = "default";
	} else if (
		runtime.tier === "subscription" &&
		typeof runtime.probeServingWindows !== "function" &&
		catalogWindow !== undefined
	) {
		// A subscription runtime with no window endpoint uses only a real catalog row
		// for that model, never a profile maximum or runtime default.
		effective = reportedMaximum !== undefined ? Math.min(catalogWindow, reportedMaximum) : catalogWindow;
		source = "catalog";
		kind = "default";
	}

	// One-run CLI override (pancode run --max-context-tokens), delivered over the
	// run-overrides transport; see core/run-overrides.ts.
	const connectionContextWindow = effective;
	const overrideMaxContextTokens = runOverrides().maxContextTokens;
	if (overrideMaxContextTokens !== undefined && (effective === 0 || overrideMaxContextTokens < effective)) {
		effective = overrideMaxContextTokens;
		source = "connection-override";
		kind = "request-choice";
	}
	const provenanceNotice =
		effective === 0
			? "This model's context window is unknown, so PanCode compacts at its token budget instead. pancode configure can set the window."
			: null;
	const servingLimit: ResolvedNumericField = {
		value: effective > 0 ? effective : null,
		source,
		kind,
		observedAt: source === "probe" ? probeObservedAt : source === "loaded" ? loadedObservedAt : null,
	};

	// The split explains the probed number and nothing else: once an override
	// or a loaded window decides the figure, `786,432 / 4 slots` no longer
	// describes it.
	const contextWindowSlots =
		source === "probe" &&
		probedContextSlots !== null &&
		Math.floor(probedContextSlots.totalContextSize / probedContextSlots.slots) === effective
			? probedContextSlots
			: null;

	return {
		declaredContextWindow,
		modelMaximum,
		servingLimit,
		probedContextWindow,
		loadedContextWindow: loadedWindow ?? null,
		desiredContextWindow: connectionContextWindow,
		effectiveContextWindow: effective,
		contextWindowSource: source,
		contextWindowSlots,
		provenanceNotice,
	};
}
