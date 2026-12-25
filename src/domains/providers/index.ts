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
export { AGENT_ROLE_TOOLS_REQUIRED_REASON, supportsAgentRoleTools } from "./capabilities.js";
export { calculatePricingCostUsd, type EffectivePricing, resolveEffectivePricing } from "./catalog.js";
export {
	assertSideTargetAvailable,
	coldRouteDecision,
	connectionImplementsDecide,
	modelLoadAllowanceMs,
	type ResolvedSideTarget,
	refuseStoppedSlot,
	resolveSideRoute,
	type SideRouteResolution,
	walkSideRouteChain,
} from "./cold-route.js";
export { connectionCatalogRow, pinConnectionCatalogRow } from "./connection-catalog-rows.js";
export { recordConnectionCheck, recordedRouteFacts } from "./connection-check-record.js";
export {
	hasConfirmedLiveListing,
	readConnectionModelSnapshot,
	recordConnectionModelSnapshot,
	recordProbedModelSnapshot,
} from "./connection-model-cache.js";
export type { ConnectionHealth, ConnectionHealthStatus, ConnectionStatus, ProvidersContract } from "./contract.js";
export {
	acpAgentServesRecipeClass,
	isConnectionEligibleRuntime,
	isFleetDefaultEligibleRuntime,
	isOrchestratorEligibleRuntime,
} from "./eligibility.js";
export {
	backgroundMemoryAdmissionLimit,
	backgroundSlotKey,
	backgroundStreamUsage,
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
export { connectionFundingEvidence } from "./funding-evidence.js";
export {
	acceptsImageInput,
	supportsVisionSidecarRuntime,
	visionSidecarRuntimeRefusal,
} from "./image-input.js";
export {
	applyModelCapabilityPatch,
	probeCapabilitiesForModel,
	requestCapabilities,
	resolveModelCapabilities,
} from "./model-capabilities.js";
export {
	canonicalizeWireModelId,
	chatModelCandidatesForStatus,
	hasLiveModelCatalog,
	listRulesOutModel,
	modelCandidatesForStatus,
	modelIdsForStatus,
	modelListNoteForStatus,
	modelOfferForStatus,
	modelResidencyForStatus,
	offeredAsChatModel,
	type ProviderModelSource,
	probedModelOffer,
	runtimeListsModelsLive,
	type SelectableModelEntry,
	type SelectableModelInventory,
	type SelectableModelInventorySource,
	type SelectConnectionModelInventoryInput,
	selectConnectionModelInventory,
	unverifiedModelListNote,
} from "./model-discovery.js";
export { modelLineage } from "./model-lineage.js";
export { newerModelNotice } from "./model-recency.js";
export { isModelRoutedRuntime } from "./model-routed-provider.js";
export {
	type AppliedThinking,
	type ResolvedThinkingCapability,
	resolveModelRuntimeCapabilitiesForModel,
	thinkingEffectNote,
	thinkingLevelDisplayWord,
} from "./model-runtime-capabilities.js";
export type { PickerEntry, PickerRowsInput } from "./picker-rows.js";
export {
	buildPickerEntries,
	type JobPickerRows,
	pickerEntries,
	pickerRows,
	pickerRowsForJobs,
	warmPickerRows,
} from "./picker-rows.js";
export type { PassiveLocalCandidate } from "./probe/passive-local.js";
export { readModelListJson, readPassiveLocalModels } from "./probe/passive-local.js";
export { probeOpenAICompatReasoningControl } from "./probe/reasoning.js";
export {} from "./probe/reasoning-cache.js";
export { getRuntimeRegistry } from "./registry.js";
export {
	type ResolvedModelRef,
	resolveModelReference,
} from "./resolver.js";
export {
	currentRoutePlan,
	findSingleModelSwapWarnings,
	modelFitFor,
	noModelWords,
	planRoutes,
	type RouteInventory,
	type RouteInventoryAgent,
	type RoutePlan,
	type RouteProposal,
	type RouteStatusSnapshot,
	resolveMeteredProposals,
	routeTableOptions,
	routeUnusableForInventory,
} from "./route-defaults.js";
export {
	type RouteProbeEvidence,
	type RouteReasoningCapabilityRecord,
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
	resolveModelRuntimeCapabilitiesForProviders,
	resolveRouteLimits,
	resolveRuntimeConnection,
	runtimeConnectionSnapshot,
	runtimeResolutionWarnings,
	runtimeResolutionWarningsBesideThinkingNotice,
	synthesizeConnectionModel,
} from "./runtime-resolution.js";
export { ollamaModelIds } from "./runtimes/common/ollama-model-ids.js";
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
export type { ConnectionDescriptor } from "./types/connection-descriptor.js";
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
