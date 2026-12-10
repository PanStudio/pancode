// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

export { runtimeEnforcement } from "../../core/runtime-enforcement.js";
export type {
	AuthResolution,
	AuthStatus,
} from "./auth/index.js";
export {
	applyConnectionCredentialPlan,
	connectionRequiresAuth,
	planConnectionCredentialRemoval,
	resolveAuthConnection,
	resolveRuntimeAuthConnection,
} from "./auth/index.js";
export { prepareBackgroundModelMetadata } from "./background-model-metadata.js";
export {
	type CacheDeploymentObservation,
	observeCacheDeployment,
	type WarmableBackend,
	warmableBackend,
} from "./cache-deployment.js";
export { AGENT_ROLE_TOOLS_REQUIRED_REASON, mergeCapabilities, supportsAgentRoleTools } from "./capabilities.js";
export { resolveEffectivePricing } from "./catalog.js";
export { coldRouteDecision, modelLoadAllowanceMs, refuseStoppedSlot } from "./cold-route.js";
export { connectionCatalogRow, pinConnectionCatalogRow } from "./connection-catalog-rows.js";
export { recordConnectionCheck } from "./connection-check-record.js";
export {
	connectionModelSnapshotPath,
	readConnectionModelSnapshot,
	recordConnectionModelSnapshot,
	recordProbedModelSnapshot,
} from "./connection-model-cache.js";
export type { ConnectionHealth, ConnectionHealthStatus, ConnectionStatus, ProvidersContract } from "./contract.js";
export {
	isConnectionEligibleRuntime,
	isFleetDefaultEligibleRuntime,
	isOrchestratorEligibleRuntime,
} from "./eligibility.js";
export {
	backgroundMemoryAdmissionLimit,
	backgroundSlotKey,
	canonicalEndpointKey,
	type EndpointCapacity,
	endpointCapacitiesForStatuses,
	endpointCapacityFor,
	endpointCapacityForStatus,
	foregroundStreamUsage,
	modelEndpointKey,
	modelStreamUsage,
	registerBackgroundStream,
	registerForegroundStream,
	resolveEndpointCapacities,
	routerEndpointKey,
} from "./endpoint-capacity.js";
export { endpointThroughput, recordEndpointThroughput } from "./endpoint-throughput.js";
export { acceptsImageInput } from "./image-input.js";
export {
	applyModelCapabilityPatch,
	probeCapabilitiesForModel,
	resolveModelCapabilities,
} from "./model-capabilities.js";
export {
	canonicalizeWireModelId,
	chatModelCandidatesForStatus,
	hasLiveModelCatalog,
	modelCandidatesForStatus,
	modelIdsForStatus,
	modelListNoteForStatus,
	modelOfferForStatus,
	modelResidencyForStatus,
	offeredAsChatModel,
	type ProviderModelSource,
	probedModelOffer,
	runtimeListsModelsLive,
	unverifiedModelListNote,
} from "./model-discovery.js";
export { modelLineage } from "./model-lineage.js";
export { newerModelNotice } from "./model-recency.js";
export {
	type AppliedThinking,
	type ResolvedThinkingCapability,
	resolveModelRuntimeCapabilitiesForModel,
	resolveModelRuntimeCapabilitiesForProviders,
	thinkingEffectNote,
	thinkingLevelDisplayWord,
	thinkingLevelFromChoiceLabel,
} from "./model-runtime-capabilities.js";
export { formatPresetRoleRow, type PresetRoleRow, presetRoleRows } from "./preset-roles.js";
export {
	type PairedReasoningProbeOptions,
	type PairedReasoningProbeResult,
	probeOpenAICompatReasoningControl,
} from "./probe/reasoning.js";
export {
	type CachedReasoningProbeRecord,
	type PairedProbeLegObservation,
	type ProbePromptSensitivity,
	probeEvidenceFromCachedRecord,
	REASONING_PROBE_CACHE_TTL_MS,
	readCachedReasoningProbe,
	routeProbeVersionKey,
	writeCachedReasoningProbe,
} from "./probe/reasoning-cache.js";
export { getRuntimeRegistry } from "./registry.js";
export {
	type ResolvedModelRef,
	resolveModelReference,
} from "./resolver.js";
export {
	type BuildRouteInventoryInput,
	buildRouteInventory,
	type DefaultRoutesResult,
	defaultRoutes,
	findSingleModelSwapWarnings,
	isRouteProposalDeclined,
	type MeteredProposalOutcome,
	type MeteredProposalPromptOptions,
	type PlanRoutesOptions,
	parseModelParameterHintB,
	pendingMeteredProposals,
	planRoutes,
	ROLE_WANT_TO_MODEL_TIER,
	type RouteInventory,
	type RouteInventoryAgent,
	type RouteInventoryConnection,
	type RouteInventoryModel,
	type RouteModelLineage,
	type RouteModelResidency,
	type RoutePlan,
	type RoutePricingKind,
	type RouteProposal,
	readDeclinedRouteProposals,
	recordDeclinedRouteProposal,
	resolveMeteredProposals,
	routeProposalDeclinesPath,
	routeUnusableForInventory,
	type SingleModelSwapWarning,
	type UnroutedRole,
} from "./route-defaults.js";
export {
	buildRouteReasoningCapabilityRecord,
	type CanonicalReasoningIntent,
	needsReasoningAnswerHeadroom,
	type RouteProbeEvidence,
	type RouteReasoningCapabilityRecord,
	type RouteReasoningOffTranslation,
	type TranslatedReasoningIntent,
	translateReasoningIntent,
	translateThinkingOffForRoute,
} from "./route-reasoning-control.js";
export {
	type ContextWindowDetails,
	type ContextWindowSource,
	firstRuntimeResolutionError,
	type ResolvedRuntimeConnection,
	type RuntimeCapabilityDecision,
	type RuntimeConnectionSnapshot,
	type RuntimeResolutionDiagnostic,
	refineRuntimeConnectionWithModelHints,
	resolveRuntimeConnection,
	runtimeConnectionSnapshot,
	runtimeResolutionWarnings,
	runtimeResolutionWarningsBesideThinkingNotice,
	synthesizeConnectionModel,
} from "./runtime-resolution.js";
export { isCopilotTransientFailure } from "./runtimes/copilot/transient-failure.js";
export { LOCAL_API_KEY_FALLBACK, resolveSideCallAuth } from "./side-call-auth.js";
export {
	buildProviderSupportEntry,
	configuredConnectionsForRuntime,
	describeRuntimeModels,
	listKnownModelsForRuntime,
	listProviderSupportEntries,
	type ProviderSupportEntry,
	type ResolvedProviderReference,
	resolveProviderReference,
	supportGroupLabel,
} from "./support.js";
export { thinkingEffortFromMap, withReasoningRoom } from "./thinking-control-policy.js";
export type {
	CapabilityFlags,
	ThinkingLevel,
} from "./types/capability-flags.js";
export {
	EMPTY_CAPABILITIES,
	THINKING_LEVELS,
} from "./types/capability-flags.js";
export type { ConnectionDescriptor, CopilotModelContextWindows } from "./types/connection-descriptor.js";
export { copilotContextTierLabel, copilotContextTierOf } from "./types/connection-descriptor.js";
export { type ContextWindowSlots, formatContextWindowSlots } from "./types/context-window-slots.js";
export type {
	RuntimeApiFamily,
	RuntimeAuth,
	RuntimeDescriptor,
	RuntimeEnforcement,
	RuntimeKind,
	RuntimeTier,
} from "./types/runtime-descriptor.js";
