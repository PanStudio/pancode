// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import type { PancodeSettings } from "../../core/config.js";
import { writeDiagnostic } from "../../core/diagnostics.js";
import type { DomainBundle, DomainContext, DomainExtension } from "../../core/domain-loader.js";
import { runtimeModelInfo } from "../../core/model-tier.js";
import { keepConnectionOrigins } from "../../core/project-connection-urls.js";
import { mainRoute, setDefaultRouteLayer } from "../../core/route-layers.js";
import { effectiveSettings } from "../../core/settings-layers.js";
import { ensurePiAiRegistered } from "../../engine/ai.js";
import { registerPancodeApiProviders, setGlobalDefaultMaxOutputTokens } from "../../engine/apis/index.js";
import { releaseModelsLoadedDuring, releaseScopeFor } from "../../engine/apis/residency.js";

import { authNotRequiredStatus, connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "./auth/index.js";
import { hintCapabilities, mergeCapabilities } from "./capabilities.js";
import { capabilitiesFromCatalogModel, getCatalogModelForRuntime } from "./catalog.js";
import { releaseResidentColdRoutes } from "./cold-route.js";
import { readConnectionCheck } from "./connection-check-record.js";
import {
	type ConnectionModelSnapshot,
	freshConnectionModelObservedMs,
	hasConfirmedLiveListing,
	readConnectionModelSnapshot,
	recordProbedModelSnapshot,
} from "./connection-model-cache.js";
import {
	type ConnectionHealth,
	type ConnectionStatus,
	type ContextWindowProvenance,
	type LiveProbeOptions,
	PROVIDER_PROBE_TIMEOUT_MS,
	type ProvidersContract,
	type ToolCallVerification,
} from "./contract.js";
import { credentialsPresent } from "./credentials.js";
import { recordEndpointSlotsFromStatus } from "./endpoint-capacity.js";
import { probeCapabilitiesForModel, withholdUnreportedServingWindow } from "./model-capabilities.js";
import { uniqueModels } from "./model-discovery.js";
import { compareConfiguredModelProfiles } from "./model-profiles.js";
import { isModelRoutedRuntime } from "./model-routed-provider.js";
import { loadPluginRuntimes } from "./plugins.js";
import { probeToolCall } from "./probe/tool-call.js";
import { createProfileKnowledgeBase } from "./profile-knowledge.js";
import { getRuntimeRegistry } from "./registry.js";
import { planRoutes as computeRoutePlan, type RoutePlan } from "./route-defaults.js";
import { runtimeNotRegistered } from "./runtime-not-registered.js";
import { positiveWindow, resolveRuntimeConnection } from "./runtime-resolution.js";
import { registerBuiltinRuntimes } from "./runtimes/builtins.js";
// The key a turn sends to a connection that needs none, so the tool probe's request is the turn's.
import { LOCAL_API_KEY_FALLBACK } from "./side-call-auth.js";
import type { CapabilityFlags } from "./types/capability-flags.js";
import { EMPTY_CAPABILITIES } from "./types/capability-flags.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { KnowledgeBase } from "./types/knowledge-base.js";
import type { ProbeContext, ProbeResult, RuntimeDescriptor } from "./types/runtime-descriptor.js";

/** The tool probe generates, so it can pay for a cold load of a large local model. */
const DEFAULT_TOOL_PROBE_TIMEOUT_MS = 120_000;

/** Only some runtimes flag a refused credential; the rest report the bare status of the shared HTTP probe. */
const REFUSED_CREDENTIAL = /\bHTTP (?:401|403)\b/u;

function probeRefusedCredential(probe: ProbeResult): boolean {
	return (
		probe.authFailed === true || probe.failureKind === "authentication" || REFUSED_CREDENTIAL.test(probe.error ?? "")
	);
}

function emptyHealth(): ConnectionHealth {
	return { status: "unknown", lastCheckAt: null, lastError: null, latencyMs: null };
}

/** Before any probe, a request setup sent to this connection's default model and saw answered is a passed check. */
function startingHealth(connection: ConnectionDescriptor): ConnectionHealth {
	const check = connection.defaultModel ? readConnectionCheck(connection) : null;
	if (check === null || check.model !== connection.defaultModel) return emptyHealth();
	return { status: "healthy", lastCheckAt: check.answeredAt, lastError: null, latencyMs: check.latencyMs };
}

function availabilityFor(
	desc: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	authStatusFor: (
		connection: ConnectionDescriptor,
		runtime: RuntimeDescriptor,
	) => { available: boolean; reason: string },
): { available: boolean; reason: string } {
	if (desc.auth === "api-key" || desc.auth === "oauth") {
		return authStatusFor(connection, desc);
	}
	return { available: true, reason: desc.auth };
}

interface MergedCapabilities {
	capabilities: CapabilityFlags;
	contextWindowProvenance: ContextWindowProvenance;
}

/**
 * Merge the four capability layers for a connection's own default model and record
 * which of them answered the context window.
 *
 * The probe layer is selected by `probeCapabilitiesForModel`, the one exact-id
 * selector every other consumer already uses. A router that serves several
 * models publishes a `/v1/models` row per model, and only the row keyed to this
 * connection's wire model may answer for it; a sibling model's window is another
 * model's fact. Reading that row also means a router whose `/props` reports
 * `n_ctx: 0` still discovers the window it did publish, instead of silently
 * falling back to the runtime descriptor's placeholder.
 */
function capabilitiesFor(
	desc: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	probe: ProbeMerge,
	kb: KnowledgeBase,
): MergedCapabilities {
	const kbHit = connection.defaultModel ? kb.lookup(connection.defaultModel, desc.id) : null;
	const catalogModel = connection.defaultModel
		? getCatalogModelForRuntime(desc.id, connection.defaultModel, connection)
		: undefined;
	const base = capabilitiesFromCatalogModel(desc.defaultCapabilities, catalogModel);
	const probeCaps = probeCapabilitiesForModel({ connection, ...probe }, connection.defaultModel);
	const userOverride = connection.capabilities ?? null;
	const merged = mergeCapabilities(base, hintCapabilities(kbHit?.entry), probeCaps, userOverride);
	const { capabilities, withheld } = withholdUnreportedServingWindow(desc, merged, probeCaps, userOverride);
	return {
		capabilities,
		// A withheld window has no source to name; `runtime-default` is the label for "nothing answered".
		contextWindowProvenance: withheld
			? "runtime-default"
			: contextWindowProvenanceOf(catalogModel, probeCaps, userOverride),
	};
}

function contextWindowProvenanceOf(
	catalogModel: ReturnType<typeof getCatalogModelForRuntime>,
	probeCaps: Partial<CapabilityFlags> | null,
	userOverride: Partial<CapabilityFlags> | null,
): ContextWindowProvenance {
	if (positiveWindow(userOverride?.contextWindow) !== undefined) return "configured";
	if (positiveWindow(probeCaps?.contextWindow) !== undefined) return "discovered";
	if (positiveWindow(catalogModel?.contextWindow) !== undefined) return "catalog";
	return "runtime-default";
}

function usableCatalogProbe(probe: ProbeResult | null): ProbeResult | null {
	return hasConfirmedLiveListing(probe) ? probe : null;
}

function usableCachedCatalogProbe(probe: ProbeResult | null): ProbeResult | null {
	if (!probe?.ok || probe.modelsSource !== "cache" || probe.models === undefined) return null;
	return uniqueModels(probe.models).length > 0 ? probe : null;
}

function discoveredModelsSource(
	catalogProbe: ProbeResult | null,
	previousHasListing: boolean,
	cachedSnapshot: ConnectionModelSnapshot | null,
	cachedProbe: ProbeResult | null,
	desc: RuntimeDescriptor,
): "probe" | "cache" | "runtime" | "none" {
	if (catalogProbe !== null) return "probe";
	// Preserve a prior verified listing (including empty `[]`) as cached across failure or health-only probes (#66).
	if (previousHasListing) return "cache";
	// Carry snapshot presence rather than `models.length` so a fresh valid empty snapshot reads back as `cache` (#66).
	if (cachedSnapshot !== null || cachedProbe !== null) return "cache";
	if (desc.knownModels && desc.knownModels.length > 0) return "runtime";
	return "none";
}

function sameProbeIdentity(previous: ConnectionDescriptor, next: ConnectionDescriptor): boolean {
	return (
		previous.id === next.id &&
		previous.runtime === next.runtime &&
		(previous.url ?? "") === (next.url ?? "") &&
		(previous.defaultModel ?? "") === (next.defaultModel ?? "")
	);
}

interface ProbeMerge {
	discoveredModels: string[];
	discoveredModelLabels: Readonly<Record<string, string>>;
	discoveredModelCreatedAt?: Readonly<Record<string, string>>;
	discoveredModelsSource: "probe" | "cache" | "runtime" | "none";
	discoveredModelsObservedAt?: string;
	discoveredModelStates: NonNullable<ConnectionStatus["discoveredModelStates"]> | null;
	discoveredModelEndpoints: NonNullable<ConnectionStatus["discoveredModelEndpoints"]> | null;
	probeCapabilities: NonNullable<ConnectionStatus["probeCapabilities"]> | null;
	probeModelCapabilities: NonNullable<ConnectionStatus["probeModelCapabilities"]> | null;
	probeModelContextWindows?: NonNullable<ConnectionStatus["probeModelContextWindows"]> | null;
	probeModelId: NonNullable<ConnectionStatus["probeModelId"]> | null;
	probeNotes?: ReadonlyArray<string>;
	probeSurfaces?: NonNullable<ConnectionStatus["probeSurfaces"]>;
}

/**
 * Merge a fresh probe result with the previous known status. A probe that was
 * not attempted (`probe === null`), failed (`probe.ok === false`), or returned
 * health-only (`modelsSource: "none"`) must not discard the last verified catalog
 * for an unchanged connection while it remains within the cache TTL. Failed and
 * health-only probes clear resident state; a transient outage keeps models as
 * `cache` (including a verified empty `[]`), while health and availability
 * reflect the probe. A newer valid disk snapshot (or an SDK cache probe carrying
 * it) supersedes an older retained status, while an unwritten live listing stands
 * over an older, missing, or undated SDK cache until it ages out. A confirmed live
 * listing (`modelsSource: "probe"`, even empty `[]`, or nonempty legacy output)
 * replaces earlier list-specific metadata completely instead of rejoining stale
 * rows (#66).
 */
function mergeProbeResult(
	desc: RuntimeDescriptor,
	connection: ConnectionDescriptor,
	probe: ProbeResult | null,
	previous: ConnectionStatus | undefined,
	cachedSnapshot: ConnectionModelSnapshot | null = null,
	nowMs = Date.now(),
): ProbeMerge {
	const preserveCatalog = previous !== undefined && sameProbeIdentity(previous.connection, connection);
	// Explicit `modelsSource: "probe"` certifies even `[]`; legacy bare `[]` without it remains unknown (#66).
	const catalogProbe = usableCatalogProbe(probe);
	const cachedProbe = catalogProbe === null ? usableCachedCatalogProbe(probe) : null;
	const previousHadListing =
		preserveCatalog && (previous.discoveredModelsSource === "probe" || previous.discoveredModelsSource === "cache");
	const previousObservedMs = previousHadListing
		? freshConnectionModelObservedMs(previous?.discoveredModelsObservedAt, nowMs)
		: null;
	const snapshotObservedMs =
		cachedSnapshot !== null ? freshConnectionModelObservedMs(cachedSnapshot.observedAt, nowMs) : null;
	// An SDK cache probe only borrows the disk snapshot's observation time when it carries that same listing;
	// an unmatched SDK disk cache has no observation time and is treated as older than any dated listing (#66).
	const matchedCachedSnapshot =
		cachedProbe !== null &&
		cachedSnapshot !== null &&
		snapshotObservedMs !== null &&
		sameStringArray(uniqueModels(cachedProbe.models ?? []), uniqueModels(cachedSnapshot.models))
			? { observedAt: cachedSnapshot.observedAt, observedMs: snapshotObservedMs }
			: null;
	const cachedProbeObservedAt = matchedCachedSnapshot?.observedAt;
	const cachedProbeObservedMs = matchedCachedSnapshot?.observedMs ?? null;
	// Expire retained in-memory listings at the cache TTL, prefer a strictly newer valid disk snapshot
	// (or an SDK cache probe carrying it), and keep an unwritten live listing over an older, missing,
	// or undated SDK cache until it ages out (#66).
	const preferCachedProbe =
		catalogProbe === null &&
		cachedProbe !== null &&
		(cachedProbeObservedMs !== null
			? previousObservedMs === null || cachedProbeObservedMs > previousObservedMs
			: previousObservedMs === null && snapshotObservedMs === null);
	const preferSnapshot =
		catalogProbe === null &&
		!preferCachedProbe &&
		cachedSnapshot !== null &&
		snapshotObservedMs !== null &&
		(previousObservedMs === null || snapshotObservedMs > previousObservedMs);
	const retainedCachedProbe = preferCachedProbe ? cachedProbe : null;
	const retainedSnapshot = preferSnapshot ? cachedSnapshot : null;
	const retainedPrevious =
		catalogProbe === null &&
		retainedCachedProbe === null &&
		retainedSnapshot === null &&
		previousObservedMs !== null &&
		previous !== undefined
			? previous
			: null;
	const chosenProbe = catalogProbe ?? retainedCachedProbe;
	// A rejected SDK cache probe must not overwrite live metadata or clear retained state.
	const activeProbe = probe?.modelsSource === "cache" ? retainedCachedProbe : probe;
	const probeSucceeded = activeProbe?.ok ?? false;
	// Successful metadata replaces the factual snapshot, including absent fields.
	// Only a prior verified listing survives a failed or health-only probe (#66).
	const preservePrevious = !probeSucceeded && preserveCatalog;
	const keepPreviousListMetadata =
		preservePrevious &&
		retainedSnapshot === null &&
		retainedCachedProbe === null &&
		(!previousHadListing || retainedPrevious !== null);
	const cachedModelCapabilities = desc.listsModelCapabilities ? retainedSnapshot?.modelCapabilities : undefined;
	const cachedModelContextWindows = desc.listsModelCapabilities ? retainedSnapshot?.modelContextWindows : undefined;
	let probeCapabilities =
		activeProbe?.discoveredCapabilities ?? (preservePrevious ? previous.probeCapabilities : null) ?? null;
	// A confirmed listing replaces list-specific metadata completely instead of rejoining stale rows (#66).
	let probeModelCapabilities: Readonly<Record<string, Partial<CapabilityFlags>>> | null =
		chosenProbe !== null
			? (chosenProbe.modelCapabilities ?? null)
			: (activeProbe?.modelCapabilities ??
				(keepPreviousListMetadata ? (previous?.probeModelCapabilities ?? null) : null) ??
				(cachedModelCapabilities ? { ...cachedModelCapabilities } : null) ??
				null);
	const discoveredModelEndpoints =
		chosenProbe !== null
			? (chosenProbe.modelEndpoints ?? null)
			: (activeProbe?.modelEndpoints ??
				retainedPrevious?.discoveredModelEndpoints ??
				(retainedSnapshot?.modelEndpoints ? { ...retainedSnapshot.modelEndpoints } : null) ??
				null);
	const probeModelContextWindows =
		chosenProbe !== null
			? (chosenProbe.modelContextWindows ?? null)
			: (activeProbe?.modelContextWindows ??
				retainedPrevious?.probeModelContextWindows ??
				(cachedModelContextWindows ? { ...cachedModelContextWindows } : null) ??
				null);
	const probeModelId =
		activeProbe?.discoveredCapabilities !== undefined
			? (activeProbe.capabilityModelId ?? null)
			: ((preservePrevious ? previous.probeModelId : null) ?? null);
	let probeNotes =
		activeProbe?.notes && activeProbe.notes.length > 0
			? activeProbe.notes
			: preservePrevious
				? previous.probeNotes
				: undefined;
	const probeSurfaces = activeProbe?.surfaces ?? (preservePrevious ? previous.probeSurfaces : undefined);
	const discoveredModels = uniqueModels(
		chosenProbe?.models ?? retainedPrevious?.discoveredModels ?? retainedSnapshot?.models ?? desc.knownModels ?? [],
	);
	const discoveredModelStates =
		activeProbe === null
			? keepPreviousListMetadata
				? (previous?.discoveredModelStates ?? null)
				: null
			: activeProbe.ok
				? (activeProbe.modelStates ?? null)
				: null;
	// A hosted account window does not move with a network blip, and dropping it
	// disables threshold compaction for the turn (p6/U1: `36.2K/unknown` on a
	// 272K catalog model, 272K again one turn later). A hosted runtime that
	// reports windows therefore keeps the last reported one through a failed or
	// windowless read; a local server can restart at another window, so it
	// still goes unknown.
	const keepsReportedWindow = preserveCatalog && desc.tier === "cloud" && typeof desc.probeServingWindows === "function";
	if (keepsReportedWindow && activeProbe?.ok === true && previous !== undefined) {
		const reported = (caps: Partial<CapabilityFlags> | undefined): number | undefined =>
			typeof caps?.contextWindow === "number" && caps.contextWindow > 0 ? caps.contextWindow : undefined;
		if (previous.probeModelCapabilities) {
			const carried: Record<string, Partial<CapabilityFlags>> = { ...(probeModelCapabilities ?? {}) };
			for (const [modelId, caps] of Object.entries(previous.probeModelCapabilities)) {
				if (chosenProbe !== null && !discoveredModels.includes(modelId)) continue;
				const window = reported(caps);
				if (window !== undefined && reported(carried[modelId]) === undefined) {
					carried[modelId] = { ...(carried[modelId] ?? {}), contextWindow: window };
				}
			}
			if (Object.keys(carried).length > 0) probeModelCapabilities = carried;
		}
		const previousWindow = reported(previous.probeCapabilities ?? undefined);
		if (previousWindow !== undefined && reported(probeCapabilities ?? undefined) === undefined) {
			probeCapabilities = { ...(probeCapabilities ?? {}), contextWindow: previousWindow };
		}
	}
	if (activeProbe?.ok === false && !keepsReportedWindow) {
		// A failed refresh cannot renew live serving windows or slots. Slot priors have their own expiry.
		if (probeCapabilities) {
			const { contextWindow: _staleWindow, parallelSlots: _staleSlots, ...rest } = probeCapabilities;
			probeCapabilities = rest;
		}
		if (probeModelCapabilities) {
			probeModelCapabilities = Object.fromEntries(
				Object.entries(probeModelCapabilities).map(([modelId, caps]) => {
					const { contextWindow: _staleWindow, parallelSlots: _staleSlots, ...rest } = caps;
					return [modelId, rest];
				}),
			);
		}
		probeNotes = [
			...new Set([
				...(probeNotes ?? []),
				"Current model residency and serving context window are unknown after the failed probe.",
			]),
		];
	}
	const discoveredModelLabels =
		chosenProbe !== null
			? (chosenProbe.modelLabels ?? {})
			: (retainedPrevious?.discoveredModelLabels ?? retainedSnapshot?.modelLabels ?? {});
	const discoveredModelsObservedAt =
		catalogProbe !== null
			? new Date(nowMs).toISOString()
			: retainedCachedProbe !== null
				? cachedProbeObservedAt
				: (retainedPrevious?.discoveredModelsObservedAt ?? retainedSnapshot?.observedAt);
	const merge: ProbeMerge = {
		discoveredModels,
		discoveredModelLabels,
		discoveredModelsSource: discoveredModelsSource(
			catalogProbe,
			retainedPrevious !== null,
			retainedSnapshot,
			retainedCachedProbe,
			desc,
		),
		...(discoveredModelsObservedAt !== undefined ? { discoveredModelsObservedAt } : {}),
		discoveredModelStates,
		discoveredModelEndpoints,
		probeCapabilities,
		probeModelCapabilities,
		...(probeModelContextWindows !== null ? { probeModelContextWindows } : {}),
		probeModelId,
	};
	const discoveredModelCreatedAt =
		chosenProbe !== null
			? chosenProbe.modelCreatedAt
			: (retainedPrevious?.discoveredModelCreatedAt ?? retainedSnapshot?.modelCreatedAt);
	if (discoveredModelCreatedAt !== undefined) merge.discoveredModelCreatedAt = discoveredModelCreatedAt;
	if (probeNotes && probeNotes.length > 0) merge.probeNotes = probeNotes;
	if (probeSurfaces && Object.keys(probeSurfaces).length > 0) merge.probeSurfaces = probeSurfaces;
	return merge;
}

/**
 * Whether a reachable connection can serve the model it is configured to serve by
 * default. Reachability alone was the whole of `health`, so a connection whose
 * `defaultModel` the server had never heard of printed `healthy` until the
 * first turn. This is judged only from a live list. A live list replaces the
 * static catalog, so it judges a cloud runtime's default too: a Gemini key that
 * cannot call its default model is degraded before the first turn fails. A
 * cached or descriptor-supplied list says nothing about the server in front of
 * us. Returns the reason when the default is not served, null when it is or
 * when there is no live evidence either way.
 */
function unservedDefaultModelReason(
	connection: Pick<ConnectionDescriptor, "defaultModel">,
	merge: Pick<ProbeMerge, "discoveredModels" | "discoveredModelsSource" | "discoveredModelStates">,
): string | null {
	const model = connection.defaultModel;
	if (!model) return null;
	if (merge.discoveredModelsSource !== "probe" || merge.discoveredModels.length === 0) return null;
	if (merge.discoveredModels.includes(model)) return null;
	// LM Studio lists a loaded model under its instance id and keeps the model
	// key in the state map; the request path resolves either.
	if (merge.discoveredModelStates && model in merge.discoveredModelStates) return null;
	return `default model '${model}' is not advertised by the connection`;
}

export interface ProvidersBundleOptions {
	/**
	 * The composition root's effective settings view, where a session's own
	 * route overlays the shared snapshot. Only the live inference probe reads
	 * it: probing the model settings.yaml names would load a model another
	 * session saved rather than the one this session talks to. Absent, or
	 * returning undefined before the session exists, the shared snapshot answers.
	 */
	getSettings?: () => Readonly<PancodeSettings> | undefined;
}

type AuthStore = ReturnType<typeof openAuthStorage>;

function reasoningCacheKey(connectionId: string, modelId: string): string {
	return `${connectionId}:${modelId}`;
}

function authStatusFor(
	authStore: AuthStore,
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
): { available: boolean; reason: string } {
	const authConnection = resolveAuthConnection(connection, runtime);
	if (!connectionRequiresAuth(connection, runtime)) {
		return { available: true, reason: "auth:not-required" };
	}
	const status = authStore.statusForConnection(authConnection, { includeFallback: false });
	if (status.available) {
		switch (status.source) {
			case "runtime-override":
				return { available: true, reason: `override:${authConnection.providerId}` };
			case "stored-api-key":
				return { available: true, reason: `store:api_key:${authConnection.providerId}` };
			case "stored-oauth":
				return { available: true, reason: `store:oauth:${authConnection.providerId}` };
			case "environment":
				return { available: true, reason: status.detail ? `env:${status.detail}` : `env:${authConnection.providerId}` };
			case "fallback":
				return { available: true, reason: `fallback:${authConnection.providerId}` };
			default:
				return { available: true, reason: authConnection.providerId };
		}
	}
	const envHint = authConnection.explicitEnvVar ? `${authConnection.explicitEnvVar} or ` : "";
	if (status.refused && status.detail) return { available: false, reason: status.detail };
	return { available: false, reason: `missing auth (${envHint}store:${authConnection.providerId})` };
}

async function buildProbeContextForConnection(
	authStore: AuthStore,
	connection: ConnectionDescriptor,
	desc: RuntimeDescriptor,
	signal?: AbortSignal,
	fresh?: boolean,
): Promise<ProbeContext> {
	const probeCtx: ProbeContext = {
		credentialsPresent: credentialsPresent(),
		httpTimeoutMs: PROVIDER_PROBE_TIMEOUT_MS,
		...(signal ? { signal } : {}),
		...(fresh === true ? { fresh: true as const } : {}),
	};
	const authConnection = resolveAuthConnection(connection, desc);
	// The runtime probes read the environment for any name listed in credentialsPresent; a refused connection gets none.
	const authStatus = authStore.statusForConnection(authConnection, { includeFallback: false });
	// The variable a trusted project named is unset: its URL gets no request at all, discovery included.
	if (authStatus.refused && authConnection.projectKeyEnvVar) throw new Error(authStatus.detail ?? "key variable unset");
	if (authStatus.refused) {
		probeCtx.credentialsPresent = new Set();
		probeCtx.credentialRefused = true;
		return probeCtx;
	}
	if (!connectionRequiresAuth(connection, desc)) return probeCtx;
	try {
		const resolution = await authStore.resolveForConnection(authConnection, {
			includeFallback: false,
			...(signal ? { signal } : {}),
		});
		if (resolution.apiKey) probeCtx.authToken = resolution.apiKey;
	} catch {
		// Authenticated probes should still return a runtime-specific missing-auth error.
	}
	return probeCtx;
}

/**
 * Digest-only key for coalescing identical concurrent passive probes. Active (`reasoning`/`tools`) and signal-bearing
 * probes never join and are never joined (`null`). Hashing the full tuple keeps `auth.headers`, tokens and env values
 * out of `probesInFlight` keys.
 */
function probeJoinKey(
	connection: ConnectionDescriptor,
	selectedModelId: string | null,
	options: LiveProbeOptions | undefined,
	ctx: ProbeContext,
): string | null {
	if (options?.signal || ctx.signal || options?.reasoning === true || options?.tools === true) return null;
	const extraEnv: string[] = [];
	if (connection.auth?.apiKeyEnvVar) extraEnv.push(connection.auth.apiKeyEnvVar);
	if (connection.runtime === "google") extraEnv.push("GEMINI_API_KEY");
	if (connection.runtime === "codex-cli") extraEnv.push("CODEX_HOME");
	const envNames = ctx.credentialRefused === true ? [] : [...new Set([...ctx.credentialsPresent, ...extraEnv])].sort();
	const envValues = envNames.map((name) => [name, process.env[name] ?? null] as const);
	return createHash("sha256")
		.update(
			JSON.stringify([
				connection,
				selectedModelId,
				options?.fresh === true,
				ctx.authToken ?? null,
				ctx.credentialRefused === true,
				envValues,
			]),
		)
		.digest("hex");
}

function buildConnectionStatus(
	authStore: AuthStore,
	kb: KnowledgeBase,
	connection: ConnectionDescriptor,
	desc: RuntimeDescriptor | null,
	probe: ProbeResult | null,
	previous?: ConnectionStatus,
	nowMs = Date.now(),
): ConnectionStatus {
	if (previous && !sameProbeIdentity(previous.connection, connection)) previous = undefined;
	if (!desc) {
		const previousHadListing =
			previous !== undefined &&
			(previous.discoveredModelsSource === "probe" || previous.discoveredModelsSource === "cache");
		const keepListing =
			!previousHadListing || freshConnectionModelObservedMs(previous?.discoveredModelsObservedAt, nowMs) !== null;
		const out: ConnectionStatus = {
			connection,
			runtime: null,
			available: false,
			reason: runtimeNotRegistered(connection.runtime),
			health: previous?.health ?? emptyHealth(),
			capabilities: previous?.capabilities ?? EMPTY_CAPABILITIES,
			probeCapabilities: previous?.probeCapabilities ?? null,
			probeModelCapabilities: keepListing ? (previous?.probeModelCapabilities ?? null) : null,
			...(keepListing && previous?.probeModelContextWindows
				? { probeModelContextWindows: previous.probeModelContextWindows }
				: {}),
			probeModelId: previous?.probeModelId ?? null,
			discoveredModels: keepListing ? (previous?.discoveredModels ?? []) : [],
			discoveredModelsSource: keepListing ? (previous?.discoveredModelsSource ?? "none") : "none",
			...(keepListing && previous?.discoveredModelsObservedAt !== undefined
				? { discoveredModelsObservedAt: previous.discoveredModelsObservedAt }
				: {}),
			discoveredModelStates: keepListing ? (previous?.discoveredModelStates ?? null) : null,
		};
		if (previous?.probeNotes && previous.probeNotes.length > 0) out.probeNotes = previous.probeNotes;
		if (previous?.probeSurfaces) out.probeSurfaces = previous.probeSurfaces;
		if (previous?.toolProbe) out.toolProbe = previous.toolProbe;
		return out;
	}
	const availability = availabilityFor(desc, connection, (t, r) => authStatusFor(authStore, t, r));
	const catalogProbe = usableCatalogProbe(probe);
	const cachedSnapshot = catalogProbe !== null ? null : readConnectionModelSnapshot(connection, { nowMs });
	const merge = mergeProbeResult(desc, connection, probe, previous, cachedSnapshot, nowMs);
	const { capabilities, contextWindowProvenance } = capabilitiesFor(desc, connection, merge, kb);
	const healthProbe = probe?.modelsSource === "cache" ? null : probe;
	const healthy = healthProbe !== null ? healthProbe.ok : null;
	const unservedDefault = healthProbe?.ok ? unservedDefaultModelReason(connection, merge) : null;
	// A failed probe is still failed health evidence. Separately, permit a
	// configured HTTP inference attempt; the inference endpoint can differ.
	const allowHttpInferenceAttempt =
		desc.kind === "http" &&
		Boolean(connection.url?.trim()) &&
		!probe?.authFailed &&
		probe?.failureKind !== "authentication" &&
		probe?.failureKind !== "missing";
	const catalogOnlyFailure = probe?.failureKind === "catalog-unavailable";
	const health: ConnectionHealth =
		healthProbe === null
			? (previous?.health ?? startingHealth(connection))
			: {
					status: healthy ? (unservedDefault === null ? "healthy" : "degraded") : catalogOnlyFailure ? "degraded" : "down",
					lastCheckAt: new Date(nowMs).toISOString(),
					lastError: healthProbe.error ?? unservedDefault,
					latencyMs: healthProbe.latencyMs ?? null,
					...(!healthProbe.ok && probeRefusedCredential(healthProbe) ? { credentialRefused: true } : {}),
				};
	const available = availability.available && (probe === null || probe.ok || allowHttpInferenceAttempt);
	const reason = probe !== null && !probe.ok ? (probe.error ?? "probe failed") : availability.reason;
	const out: ConnectionStatus = {
		connection,
		runtime: desc,
		available,
		reason,
		health,
		capabilities,
		contextWindowProvenance,
		probeCapabilities: merge.probeCapabilities,
		probeModelCapabilities: merge.probeModelCapabilities,
		...(merge.discoveredModelEndpoints ? { discoveredModelEndpoints: merge.discoveredModelEndpoints } : {}),
		...(merge.probeModelContextWindows ? { probeModelContextWindows: merge.probeModelContextWindows } : {}),
		probeModelId: merge.probeModelId,
		discoveredModels: merge.discoveredModels,
		discoveredModelLabels: merge.discoveredModelLabels,
		discoveredModelsSource: merge.discoveredModelsSource,
		...(merge.discoveredModelsObservedAt !== undefined
			? { discoveredModelsObservedAt: merge.discoveredModelsObservedAt }
			: {}),
		discoveredModelStates: merge.discoveredModelStates,
	};
	if (merge.probeNotes && merge.probeNotes.length > 0) out.probeNotes = merge.probeNotes;
	if (merge.discoveredModelCreatedAt !== undefined) out.discoveredModelCreatedAt = merge.discoveredModelCreatedAt;
	if (merge.probeSurfaces) out.probeSurfaces = merge.probeSurfaces;
	if (previous?.toolProbe) out.toolProbe = previous.toolProbe;
	return out;
}

async function runToolProbeForConnection(
	kb: KnowledgeBase,
	modelId: string | null,
	connection: ConnectionDescriptor,
	desc: RuntimeDescriptor,
	probeCtx: ProbeContext,
	timeoutMs: number,
): Promise<ToolCallVerification> {
	const skipped = (error: string): ToolCallVerification => ({
		status: "skipped",
		modelId,
		streamed: false,
		frames: null,
		toolCall: false,
		argumentsValid: false,
		latencyMs: null,
		checkedAt: Date.now(),
		error,
	});
	if (desc.defaultCapabilities.decisions && !desc.defaultCapabilities.chat) {
		return skipped("not applicable: decision-engine connections do not call tools");
	}
	if (!modelId) return skipped("no chat or default model is set for this connection");
	// SDK and subprocess runtimes stream through their own worker runners,
	// not the engine request path this probe exercises.
	if (desc.kind !== "http") return skipped(`runtime kind '${desc.kind}' does not stream through the engine`);
	let model: ReturnType<RuntimeDescriptor["synthesizeModel"]>;
	try {
		model = desc.synthesizeModel(connection, modelId, kb.lookup(modelId, desc.id));
	} catch (err) {
		return skipped(`model synthesis failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	const apiKey = connectionRequiresAuth(connection, desc) ? probeCtx.authToken : LOCAL_API_KEY_FALLBACK;
	// The probe can load and pin a cold model, and `connections` never runs the
	// orchestrator's release on exit, so the release happens here for every
	// caller, on success, failure, and abort. It is scoped to this server and
	// this model: in-session `/doctor deep` shares the process with chat turns,
	// and a model a concurrent turn loaded belongs to that turn.
	const result = await releaseModelsLoadedDuring(
		() =>
			probeToolCall({
				model,
				timeoutMs,
				...(apiKey !== undefined ? { apiKey } : {}),
				...(probeCtx.signal ? { signal: probeCtx.signal } : {}),
			}),
		releaseScopeFor([connection.url, model.baseUrl], [modelId, model.id]),
	);
	const out: ToolCallVerification = {
		status: result.ok ? "verified" : "failed",
		modelId,
		streamed: result.streamed,
		frames: result.frames,
		toolCall: result.toolCall,
		argumentsValid: result.argumentsValid,
		latencyMs: result.latencyMs,
		checkedAt: Date.now(),
	};
	if (result.error !== undefined) out.error = result.error;
	if (result.harmony !== undefined) out.harmony = result.harmony;
	return out;
}

function sameStringArray(a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function connectionStatusDiffers(previous: ConnectionStatus | undefined, next: ConnectionStatus): boolean {
	if (previous === undefined) return true;
	if (
		previous.runtime !== next.runtime ||
		previous.available !== next.available ||
		previous.reason !== next.reason ||
		previous.contextWindowProvenance !== next.contextWindowProvenance ||
		previous.discoveredModelsSource !== next.discoveredModelsSource ||
		previous.discoveredModelsObservedAt !== next.discoveredModelsObservedAt ||
		previous.health.status !== next.health.status ||
		previous.health.lastCheckAt !== next.health.lastCheckAt ||
		previous.health.lastError !== next.health.lastError ||
		previous.health.latencyMs !== next.health.latencyMs ||
		previous.health.credentialRefused !== next.health.credentialRefused
	) {
		return true;
	}
	if (!sameStringArray(previous.discoveredModels, next.discoveredModels)) return true;
	return (
		JSON.stringify(previous.connection) !== JSON.stringify(next.connection) ||
		JSON.stringify(previous.capabilities) !== JSON.stringify(next.capabilities) ||
		JSON.stringify(previous.discoveredModelLabels ?? null) !== JSON.stringify(next.discoveredModelLabels ?? null) ||
		JSON.stringify(previous.discoveredModelCreatedAt ?? null) !== JSON.stringify(next.discoveredModelCreatedAt ?? null) ||
		JSON.stringify(previous.probeNotes ?? null) !== JSON.stringify(next.probeNotes ?? null)
	);
}

function createAuthContract(authStore: AuthStore, onAuthChanged?: () => void): ProvidersContract["auth"] {
	return {
		statusForConnection(connection, runtime) {
			if (!connectionRequiresAuth(connection, runtime)) {
				return authNotRequiredStatus(resolveAuthConnection(connection, runtime).providerId);
			}
			return authStore.statusForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false });
		},
		resolveForConnection(connection, runtime, options) {
			if (!connectionRequiresAuth(connection, runtime)) {
				return Promise.resolve(authNotRequiredStatus(resolveAuthConnection(connection, runtime).providerId));
			}
			return authStore.resolveForConnection(resolveAuthConnection(connection, runtime), {
				includeFallback: false,
				...(options?.signal ? { signal: options.signal } : {}),
				...(options?.rejectedApiKey !== undefined ? { rejectedApiKey: options.rejectedApiKey } : {}),
			});
		},
		getStored(providerId) {
			return authStore.get(providerId) ?? null;
		},
		listStored() {
			return authStore.listStored();
		},
		setApiKey(providerId, key) {
			authStore.setApiKey(providerId, key);
			onAuthChanged?.();
		},
		remove(providerId) {
			authStore.remove(providerId);
			onAuthChanged?.();
		},
		async login(providerId, callbacks) {
			await authStore.login(providerId, callbacks);
			onAuthChanged?.();
		},
		logout(providerId) {
			authStore.logout(providerId);
			onAuthChanged?.();
		},
		damageReason() {
			return authStore.damageReason();
		},
		getOAuthProviders() {
			return authStore.getOAuthProviders();
		},
		setRuntimeOverrideForConnection(connection, _runtime, key) {
			authStore.setRuntimeOverride(connection.id, key);
			onAuthChanged?.();
		},
	};
}

export function createProvidersBundle(
	context: DomainContext,
	options: ProvidersBundleOptions = {},
): DomainBundle<ProvidersContract> {
	const registry = getRuntimeRegistry();
	const authStore = openAuthStorage();
	const profileKb = createProfileKnowledgeBase({
		onError: (message) => writeDiagnostic(`[providers:profiles] ${message}`),
	});
	const kb: KnowledgeBase = profileKb;
	let lastProfileComparison: string | null = null;
	const statuses = new Map<string, ConnectionStatus>();
	// Incremented whenever `statuses` or cached per-model reasoning changes so picker row memos invalidate (#61).
	let catalogRevision = 0;
	const reasoningCache = new Map<string, true>();
	const probesInFlight = new Map<
		string,
		{ previous: ConnectionStatus | undefined; promise: Promise<ConnectionStatus | null> }
	>();
	const unsubscribeConfigListeners: Array<() => void> = [];
	let stopped = false;
	let sessionRoutePlan: RoutePlan | null = null;
	let plannedConnectionKey: string | null = null;

	function connectionSetKey(settings: Readonly<PancodeSettings>): string {
		return JSON.stringify(settings.connections.map((entry) => entry.id).sort());
	}

	function computeAndInjectDefaultRoutes(): RoutePlan {
		const settings = options.getSettings?.() ?? readConfig();
		const plan = computeRoutePlan({
			settings,
			statuses: Array.from(statuses.values()),
			runtimeFor: (id) => registry.get(id),
			knowledgeBase: kb,
		});
		sessionRoutePlan = plan;
		plannedConnectionKey = connectionSetKey(settings);
		setDefaultRouteLayer(plan.table);
		return plan;
	}

	function readConfig(): Readonly<PancodeSettings> {
		return effectiveSettings(context.getContract("config"));
	}

	function currentProbeConnection(probed: ConnectionDescriptor): ConnectionDescriptor | undefined {
		if (stopped) return undefined;
		return readConfig().connections.find((connection) => sameProbeIdentity(probed, connection));
	}

	function buildStatus(
		connection: ConnectionDescriptor,
		desc: RuntimeDescriptor | null,
		probe: ProbeResult | null,
		previous?: ConnectionStatus,
		nowMs?: number,
	): ConnectionStatus {
		return buildConnectionStatus(authStore, kb, connection, desc, probe, previous, nowMs);
	}

	async function probeConnectionInternal(
		connection: ConnectionDescriptor,
		live: boolean,
		options?: LiveProbeOptions,
	): Promise<ConnectionStatus | null> {
		options?.signal?.throwIfAborted();
		if (stopped) return null;
		// A probe owns the descriptor it started with across asynchronous I/O.
		const owned = structuredClone(connection);
		keepConnectionOrigins([connection], [owned]);
		connection = owned;
		const previous = statuses.get(connection.id);
		const desc = registry.get(connection.runtime);
		if (!desc) {
			const status = buildStatus(connection, null, null, previous);
			statuses.set(connection.id, status);
			catalogRevision++;
			context.bus.emit("provider.health_changed", { id: connection.id, status });
			return status;
		}
		// A runtime with no probe may still report serving windows. That source is
		// supplementary, so its failure below never marks the connection down.
		const probeRuntime = desc.probe ?? desc.probeServingWindows;
		if (!live || typeof probeRuntime !== "function") {
			const status = buildStatus(connection, desc, null, previous);
			statuses.set(connection.id, status);
			if (connectionStatusDiffers(previous, status)) catalogRevision++;
			// A runtime with nothing to probe still answers whether the connection is reachable (its credential, say).
			releaseResidentColdRoutes(status);
			return status;
		}
		let probeCtx: ProbeContext;
		try {
			probeCtx = await buildProbeContextForConnection(authStore, connection, desc, options?.signal, options?.fresh);
		} catch (err) {
			options?.signal?.throwIfAborted();
			if (!currentProbeConnection(connection)) return null;
			const status = buildStatus(
				connection,
				desc,
				{ ok: false, error: err instanceof Error ? err.message : String(err) },
				previous,
			);
			statuses.set(connection.id, status);
			catalogRevision++;
			context.bus.emit("provider.health_changed", { id: connection.id, status });
			return status;
		}
		// Only passive, signal-free probes join in flight, and only when the caller started from the same `previous`
		// status snapshot (so an intervening toolProbe or status publication is never lost). The key is a SHA-256 digest
		// of the full tuple; the entry leaves on settlement or stop and nothing is cached afterward.
		const joinKey = probeJoinKey(connection, probeCandidateModelId(connection), options, probeCtx);
		const inFlight = joinKey === null ? undefined : probesInFlight.get(joinKey);
		if (inFlight && inFlight.previous === previous) return inFlight.promise;
		const remote = (async (): Promise<ConnectionStatus | null> => {
			options?.signal?.throwIfAborted();
			if (!currentProbeConnection(connection)) return null;
			let probeResult: ProbeResult;
			try {
				probeResult = await probeRuntime.call(desc, connection, probeCtx);
			} catch (err) {
				probeResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
			}
			if (desc.probe === undefined && !probeResult.ok) {
				probeResult = {
					ok: true,
					...(probeResult.latencyMs !== undefined ? { latencyMs: probeResult.latencyMs } : {}),
					notes: [`Serving window unknown: ${probeResult.error ?? "the provider reported no window metadata"}.`],
				};
			}
			// The capability rows describe the model the chat role runs on this connection, not just its default.
			const selectedModelId = probeResult.ok ? probeCandidateModelId(connection) : null;
			const selectedCapabilities = selectedModelId ? probeResult.modelCapabilities?.[selectedModelId] : undefined;
			if (selectedModelId && selectedCapabilities && probeResult.capabilityModelId !== selectedModelId) {
				// A router's selected deployment cannot set a bound for its siblings.
				const { parallelSlots = probeResult.discoveredCapabilities?.parallelSlots, ...caps } = selectedCapabilities;
				probeResult = {
					...probeResult,
					capabilityModelId: selectedModelId,
					discoveredCapabilities:
						parallelSlots === undefined || isModelRoutedRuntime(connection.runtime) ? caps : { ...caps, parallelSlots },
				};
			}
			options?.signal?.throwIfAborted();
			if (!currentProbeConnection(connection)) return null;
			// Never retry an explicit listing outcome (`probe`, `cache`, or `none`) via `probeModels` (#66).
			if (
				probeResult.ok &&
				probeResult.modelsSource === undefined &&
				probeResult.models === undefined &&
				typeof desc.probeModels === "function"
			) {
				try {
					const ids = await desc.probeModels(connection, probeCtx);
					// A bare `[]` from `probeModels` cannot distinguish empty from failure; keep only nonempty legacy lists (#66).
					if (ids.length > 0) probeResult = { ...probeResult, models: ids };
				} catch {
					// model discovery is best-effort; keep probe as-is.
				}
			}
			options?.signal?.throwIfAborted();
			if (!currentProbeConnection(connection)) return null;
			if (options?.reasoning === true) {
				const note = (outcome: string): void => {
					probeResult = { ...probeResult, notes: [...(probeResult.notes ?? []), outcome] };
				};
				const candidateModelId = probeCandidateModelId(connection);
				if (!probeResult.ok) {
					note("Reasoning qualification not run: metadata probe failed.");
				} else if (typeof desc.probeReasoning !== "function") {
					note("Reasoning qualification not run: runtime has no reasoning qualification probe.");
				} else if (!candidateModelId) {
					note("Reasoning qualification not run: no chat or default model is configured.");
				} else {
					try {
						const result = await desc.probeReasoning(connection, candidateModelId, probeCtx);
						options?.signal?.throwIfAborted();
						if (!currentProbeConnection(connection)) return null;
						if (result.reasoning === true && !result.error) {
							note(`Reasoning qualification observed reasoning output for '${candidateModelId}'.`);
							const key = reasoningCacheKey(connection.id, candidateModelId);
							if (!reasoningCache.has(key)) {
								reasoningCache.set(key, true);
								catalogRevision++;
							}
							const capabilityModelId = probeResult.capabilityModelId ?? null;
							if (capabilityModelId === null || capabilityModelId === candidateModelId) {
								probeResult = {
									...probeResult,
									discoveredCapabilities: { ...(probeResult.discoveredCapabilities ?? {}), reasoning: result.reasoning },
									modelCapabilities: {
										...(probeResult.modelCapabilities ?? {}),
										[candidateModelId]: {
											...(probeResult.modelCapabilities?.[candidateModelId] ?? {}),
											reasoning: result.reasoning,
										},
									},
									capabilityModelId: capabilityModelId ?? candidateModelId,
								};
							}
						} else {
							note(
								result.error
									? `Reasoning qualification error for '${candidateModelId}': ${result.error}; support remains unqualified by this check.`
									: `Reasoning qualification inconclusive for '${candidateModelId}': no reasoning output observed; this does not establish lack of support.`,
							);
						}
					} catch (err) {
						note(
							`Reasoning qualification error for '${candidateModelId}': ${err instanceof Error ? err.message : String(err)}; support remains unqualified by this check.`,
						);
					}
				}
			}
			let toolProbe: ToolCallVerification | null = null;
			if (probeResult.ok && options?.tools === true) {
				toolProbe = await runToolProbeForConnection(
					kb,
					probeCandidateModelId(connection),
					connection,
					desc,
					probeCtx,
					options.toolsTimeoutMs ?? DEFAULT_TOOL_PROBE_TIMEOUT_MS,
				);
				options.signal?.throwIfAborted();
				if (!currentProbeConnection(connection)) return null;
				const modelId = toolProbe.modelId;
				const capabilityModelId = probeResult.capabilityModelId ?? null;
				if (toolProbe.status === "verified" && modelId && (capabilityModelId === null || capabilityModelId === modelId)) {
					probeResult = {
						...probeResult,
						discoveredCapabilities: { ...(probeResult.discoveredCapabilities ?? {}), tools: true },
						modelCapabilities: {
							...(probeResult.modelCapabilities ?? {}),
							[modelId]: { ...(probeResult.modelCapabilities?.[modelId] ?? {}), tools: true },
						},
						capabilityModelId: capabilityModelId ?? modelId,
					};
				}
			}
			// Cancellation, connection edits/removal, and shutdown revoke publication.
			options?.signal?.throwIfAborted();
			const current = currentProbeConnection(connection);
			if (!current) return null;
			const nowMs = Date.now();
			const latest = statuses.get(connection.id) ?? previous;
			const prior = latest && sameProbeIdentity(latest.connection, current) ? latest : undefined;
			const status = buildStatus(current, desc, probeResult, prior, nowMs);
			if (toolProbe) status.toolProbe = toolProbe;
			statuses.set(connection.id, status);
			catalogRevision++;
			if (hasConfirmedLiveListing(probeResult) && !recordProbedModelSnapshot(connection, desc, probeResult, { nowMs })) {
				writeDiagnostic(
					`[providers:cache] failed to persist model snapshot for connection '${connection.id}'; live view is updated, stale disk cache may remain (#66)`,
				);
			}
			// The residency probe is what resumes a role a cold slot stopped (cold-route.ts).
			releaseResidentColdRoutes(status);
			// Durable so the next process resolves this endpoint's real slot count
			// instead of the conservative default. Fire and forget: the probe's answer
			// is already in `statuses`, and a failed write must not fail the probe.
			if (probeResult.ok && probeResult.modelsSource !== "cache") void recordEndpointSlotsFromStatus(status);
			context.bus.emit("provider.health_changed", { id: connection.id, status });
			return status;
		})();
		if (joinKey === null) return remote;
		const entry = { previous, promise: remote };
		probesInFlight.set(joinKey, entry);
		try {
			return await remote;
		} finally {
			if (probesInFlight.get(joinKey) === entry) probesInFlight.delete(joinKey);
		}
	}

	/** The only models an inference probe may touch: the chat model on this connection, else its default. */
	function probeCandidateModelId(connection: ConnectionDescriptor): string | null {
		const settings = options.getSettings?.() ?? readConfig();
		const main = mainRoute(settings);
		const orchestratorModel = main?.connection === connection.id ? main.model : null;
		return orchestratorModel ?? connection.defaultModel ?? null;
	}

	async function probeReasoningForModelInternal(
		connectionId: string,
		modelId: string,
		options?: { active?: boolean; signal?: AbortSignal },
	): Promise<boolean | null> {
		if (stopped) return null;
		const settings = readConfig();
		const configuredConnection = settings.connections.find((ep) => ep.id === connectionId);
		if (!configuredConnection) return null;
		const connection = structuredClone(configuredConnection);
		keepConnectionOrigins([configuredConnection], [connection]);
		const desc = registry.get(connection.runtime);
		if (!desc || typeof desc.probeReasoning !== "function") return null;
		const cached = reasoningCache.get(reasoningCacheKey(connectionId, modelId)) ?? null;
		if (options?.active !== true) return cached;
		options.signal?.throwIfAborted();
		const probeCtx = await buildProbeContextForConnection(authStore, connection, desc, options.signal);
		if (!currentProbeConnection(connection)) return null;
		try {
			const result = await desc.probeReasoning(connection, modelId, probeCtx);
			if (!currentProbeConnection(connection) || options.signal?.aborted) return null;
			if (result.reasoning === true && !result.error) {
				const key = reasoningCacheKey(connectionId, modelId);
				if (!reasoningCache.has(key)) {
					reasoningCache.set(key, true);
					catalogRevision++;
				}
				return true;
			}
			return cached;
		} catch {
			return null;
		}
	}

	async function probeAll(): Promise<void> {
		const settings = readConfig();
		const profiles = profileKb.profiles();
		// Prints only on request: unmatched cloud routes are expected, so it never warns on every probe.
		if (profiles && process.env.PANCODE_PROFILE_COMPARE === "1") {
			try {
				const comparison = compareConfiguredModelProfiles(options.getSettings?.() ?? settings, profiles, {
					lookup: (modelId) => profileKb.fallbackLookup(modelId),
				});
				const signature = JSON.stringify(comparison);
				if (signature !== lastProfileComparison) {
					lastProfileComparison = signature;
					for (const row of comparison) {
						if (!row.profileId) {
							writeDiagnostic(
								`[providers:profiles:compare] unmatched connection=${row.connectionId} runtime=${row.runtimeId} model=${row.modelId ?? "(unset)"} fallback=${row.fallbackFamily ?? "none"}`,
							);
						} else if (row.differentFields.length > 0) {
							writeDiagnostic(
								`[providers:profiles:compare] differs connection=${row.connectionId} model=${row.modelId} profile=${row.profileId} fields=${row.differentFields.join(",")}`,
							);
						}
					}
				}
			} catch (err) {
				writeDiagnostic(`[providers:profiles:compare] failed: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		const next = new Map<string, ConnectionStatus>();
		for (const previous of statuses.values()) {
			const current = settings.connections.find((connection) => connection.id === previous.connection.id);
			if (!current || !sameProbeIdentity(previous.connection, current)) {
				for (const key of reasoningCache.keys()) {
					if (key.startsWith(`${previous.connection.id}:`)) reasoningCache.delete(key);
				}
			}
		}
		for (const connection of settings.connections) {
			const desc = registry.get(connection.runtime);
			const status = buildStatus(connection, desc, null, statuses.get(connection.id));
			next.set(connection.id, status);
		}
		statuses.clear();
		for (const [id, status] of next) {
			statuses.set(id, status);
		}
		catalogRevision++;
	}

	async function probeAllLive(options?: LiveProbeOptions): Promise<void> {
		const settings = readConfig();
		const activeIds = new Set(settings.connections.map((ep) => ep.id));
		let removed = false;
		for (const id of Array.from(statuses.keys())) {
			if (!activeIds.has(id)) {
				statuses.delete(id);
				removed = true;
			}
		}
		if (removed) catalogRevision++;
		await Promise.all(settings.connections.map((ep) => probeConnectionInternal(ep, true, options)));
		if (!stopped) computeAndInjectDefaultRoutes();
	}

	const extension: DomainExtension = {
		async start() {
			stopped = false;
			ensurePiAiRegistered();
			registerPancodeApiProviders();
			registerBuiltinRuntimes(registry);
			const settings = readConfig();
			setGlobalDefaultMaxOutputTokens(settings.chat.maxOutputTokens);
			await loadPluginRuntimes(registry, settings);
			await probeAll();
			computeAndInjectDefaultRoutes();
			const config = context.getContract("config");
			if (config) {
				for (const kind of ["hotReload", "nextTurn", "restartRequired"] as const) {
					unsubscribeConfigListeners.push(
						config.onChange(kind, () => {
							void probeAll().then(() => {
								if (stopped) return;
								const currentKey = connectionSetKey(options.getSettings?.() ?? readConfig());
								if (currentKey !== plannedConnectionKey) computeAndInjectDefaultRoutes();
							});
						}),
					);
				}
			}
		},
		async stop() {
			stopped = true;
			sessionRoutePlan = null;
			plannedConnectionKey = null;
			setDefaultRouteLayer(null);
			probesInFlight.clear();
			for (const unsubscribe of unsubscribeConfigListeners.splice(0)) unsubscribe();
		},
	};

	const contract: ProvidersContract = {
		list() {
			return Array.from(statuses.values());
		},
		catalogRevision() {
			return catalogRevision;
		},
		getConnection(id) {
			const settings = readConfig();
			return settings.connections.find((ep) => ep.id === id) ?? null;
		},
		getRuntime(id) {
			return registry.get(id);
		},
		probeAllLive,
		async probeConnection(id, options) {
			const settings = readConfig();
			const connection = settings.connections.find((ep) => ep.id === id);
			if (!connection) return null;
			return probeConnectionInternal(connection, true, options);
		},
		getDetectedReasoning(connectionId, modelId) {
			const cached = reasoningCache.get(reasoningCacheKey(connectionId, modelId));
			return cached ?? null;
		},
		probeReasoningForModel(connectionId, modelId, options) {
			return probeReasoningForModelInternal(connectionId, modelId, options);
		},
		auth: createAuthContract(authStore, () => {
			catalogRevision++;
		}),
		knowledgeBase: kb,
		modelTierOverride(wireModelId) {
			return (options.getSettings?.() ?? readConfig()).models?.[wireModelId]?.tier ?? null;
		},
		chatModel() {
			// The session's own route, the one its chat loop resolves, not the one settings.yaml saved.
			const main = mainRoute(options.getSettings?.() ?? readConfig());
			if (!main) return null;
			const resolved = resolveRuntimeConnection(contract, {
				connectionId: main.connection,
				...(main.model ? { wireModelId: main.model } : {}),
				requestedThinkingLevel: main.thinkingLevel ?? "off",
				use: "orchestrator",
				requireTools: false,
			});
			return resolved.ok ? runtimeModelInfo(resolved.connection) : null;
		},
		planRoutes(planOptions) {
			if (planOptions?.recompute === true || sessionRoutePlan === null) {
				return computeAndInjectDefaultRoutes();
			}
			// The defaults stay as injected at boot; `main` is the session's own route, which a later pin moves (#99).
			return { ...sessionRoutePlan, main: mainRoute(options.getSettings?.() ?? readConfig()) };
		},
	};

	return { extension, contract };
}
