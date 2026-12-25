// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Computed default routes for every connection mix (local AI, subscriptions, API keys, diffusion, decision APIs).
 * `defaultRoutes(inventory, main)` is pure and deterministic: it never touches disk, network or model loading.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PancodeSettings } from "../../core/config.js";
import { type DataClass, dataClassOf, isSessionModel } from "../../core/data-class.js";
import {
	type FundingDefinitions,
	isLocalFundedRoute,
	isSubscriptionFundedRoute,
	resolveFundingBinding,
} from "../../core/funding-config.js";
import { defaultModelTier, type ModelTier } from "../../core/model-tier.js";
import { cannotDoJob, lacksVerbWords, type ModelFit } from "../../core/route-jobs.js";
import {
	mainRoute,
	type RouteSettingsView,
	type RouteUnusable,
	type SetRouteOptions,
	setRoute,
	withJudgeTrust,
} from "../../core/route-layers.js";
import {
	canonicalizeRouteModelId,
	planWithInferredMain,
	type RouteProbeSnapshot,
	routeProbeSnapshot,
} from "../../core/route-rows.js";
import {
	formatRouteTarget,
	RESERVED_ROUTE_NAMES,
	type RoleSpec,
	type RoleVerb,
	type RoleWant,
	type RouteEntry,
	type RouteTable,
	type RouteTarget,
	routeKeys,
} from "../../core/routes.js";
import { acpFleetDefaultRefusal } from "../../core/runtime-vocabulary.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { pancodeStateDir, pancodeStatePath } from "../../core/xdg.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "./auth/index.js";
import { hintCapabilities, mergeCapabilities } from "./capabilities.js";
import { capabilitiesFromCatalogModel, getCatalogModelForRuntime, resolveEffectivePricing } from "./catalog.js";
import { resolveConnectionCatalogModelId } from "./connection-catalog-rows.js";
import { readConnectionModelSnapshot } from "./connection-model-cache.js";
import type { ConnectionStatus, ProvidersContract } from "./contract.js";
import {
	acpAgentServesRecipeClass,
	isFleetDefaultEligibleRuntime,
	isOrchestratorEligibleRuntime,
} from "./eligibility.js";
import { canonicalEndpointKey } from "./endpoint-capacity.js";
import { connectionFundingEvidence } from "./funding-evidence.js";
import { acceptsImageInput, supportsVisionSidecarRuntime, visionSidecarRuntimeRefusal } from "./image-input.js";
import type { SelectableModelInventorySource } from "./model-discovery.js";
import { offeredAsChatModel, runtimeListsModelsLive, selectConnectionModelInventory } from "./model-discovery.js";
import { modelLineage } from "./model-lineage.js";
import {
	type ClassifiedModel,
	classifyModelId,
	type SubscriptionVendor,
	servesFleetWorkersOnly,
	subscriptionVendorForRuntime,
} from "./model-role-map.js";
import { isModelRoutedRuntime } from "./model-routed-provider.js";
import { getRuntimeRegistry } from "./registry.js";
import { ollamaModelIds } from "./runtimes/common/ollama-model-ids.js";
import type { CapabilityFlags } from "./types/capability-flags.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { KnowledgeBase } from "./types/knowledge-base.js";
import type { RuntimeDescriptor, RuntimeTier } from "./types/runtime-descriptor.js";

export type RoutePricingKind = "flat-rate" | "metered";
export type RouteModelResidency = "loaded" | "unloaded" | "unknown";

export interface RouteInventoryModel {
	readonly id: string;
	readonly tier: ModelTier;
	readonly lineage: ReturnType<typeof modelLineage>;
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly tools: boolean;
	readonly images: boolean;
	/** Upstream `api_base` for a LiteLLM alias, else `canonicalEndpointKey`. */
	readonly endpoint: string | null;
	readonly singleModelEndpoint: boolean;
	readonly residency: RouteModelResidency;
	readonly dataClass: DataClass;
}

export interface RouteInventoryConnection {
	readonly id: string;
	readonly runtimeId: string;
	readonly runtimeTier: RuntimeTier | "unknown";
	readonly modelRouter?: boolean;
	readonly pricing: RoutePricingKind;
	readonly chatEligible: boolean;
	readonly agentEligible: boolean;
	readonly available: boolean;
	readonly subscriptionVendor?: SubscriptionVendor | null;
	readonly verbs: ReadonlyArray<RoleVerb>;
	/** Source that produced `models`; used to keep verified empty listings from falling back (#66). */
	readonly modelSource?: SelectableModelInventorySource;
	readonly models: ReadonlyArray<RouteInventoryModel>;
}

export interface RouteInventoryAgent {
	readonly id: string;
	readonly wants: RoleWant;
	readonly capabilityClass: string;
}

export interface RouteInventory {
	readonly connections: ReadonlyArray<RouteInventoryConnection>;
	readonly agents?: ReadonlyArray<RouteInventoryAgent>;
}

export interface RouteProposal {
	readonly role: string;
	readonly target: RouteTarget;
	readonly reason: string;
}

export interface UnroutedRole {
	readonly role: string;
	readonly reason: string;
}

export interface DefaultRoutesResult {
	readonly table: RouteTable;
	readonly reasons: Readonly<Record<string, string>>;
	readonly proposals: ReadonlyArray<RouteProposal>;
	readonly unrouted: ReadonlyArray<UnroutedRole>;
}

export interface SingleModelSwapWarning {
	readonly endpoint: string;
	readonly routes: ReadonlyArray<{ readonly role: string; readonly target: RouteTarget }>;
	readonly message: string;
}

/** Narrow probe/cache snapshot consumed by `planRoutes`; `ConnectionStatus` satisfies it structurally. */
export interface RouteStatusSnapshot {
	readonly connection: { readonly id: string };
	readonly available: boolean;
	readonly health: { readonly status: string };
	readonly discoveredModels: ReadonlyArray<string>;
	readonly discoveredModelsSource?: ConnectionStatus["discoveredModelsSource"];
	readonly probeModelCapabilities?: Readonly<Record<string, Partial<CapabilityFlags>>> | null;
	readonly discoveredModelEndpoints?: Readonly<Record<string, string>> | null;
	readonly discoveredModelStates?: ConnectionStatus["discoveredModelStates"];
}

export interface PlanRoutesOptions {
	readonly settings: Omit<RouteSettingsView, "connections"> & {
		readonly connections: ReadonlyArray<ConnectionDescriptor>;
		readonly funding?: Readonly<FundingDefinitions>;
		readonly models?: Readonly<Record<string, { readonly tier?: ModelTier }>>;
	};
	readonly main?: RouteTarget | null;
	readonly statuses?: ReadonlyArray<RouteStatusSnapshot>;
	readonly runtimeFor?: (runtimeId: string) => RuntimeDescriptor | null;
	readonly agents?: ReadonlyArray<RouteInventoryAgent>;
	readonly knowledgeBase?: KnowledgeBase | null;
	readonly stateDir?: string;
	/** Take a confirmed login as still there instead of reading the credential store for it. */
	readonly assumeKeys?: boolean;
}

export interface RoutePlan extends DefaultRoutesResult {
	readonly main: RouteTarget | null;
	readonly inventory: RouteInventory;
	readonly pendingProposals: ReadonlyArray<RouteProposal>;
}

export interface MeteredProposalPromptOptions {
	readonly attended: boolean;
	readonly confirm?: (proposal: RouteProposal) => Promise<boolean>;
	readonly setRouteOptions?: SetRouteOptions;
	readonly stateDir?: string;
}

export interface MeteredProposalOutcome {
	readonly applied: ReadonlyArray<RouteProposal>;
	readonly declined: ReadonlyArray<RouteProposal>;
	readonly skipped: ReadonlyArray<RouteProposal>;
}

/** The one mapping from `RoleWant` to `ModelTier`, owned exclusively by this file. */
export const ROLE_WANT_TO_MODEL_TIER: Readonly<Record<RoleWant, ModelTier>> = {
	fast: "small",
	balanced: "standard",
	deep: "frontier",
};

const TIER_INDEX: Readonly<Record<ModelTier, number>> = { small: 0, standard: 1, frontier: 2 };
const DEFAULT_VERIFIERS: ReadonlyArray<RouteInventoryAgent> = [
	{ id: "debugger", wants: "balanced", capabilityClass: "verification" },
	{ id: "reviewer", wants: "balanced", capabilityClass: "verification" },
	{ id: "verifier", wants: "fast", capabilityClass: "verification" },
];
const SINGLE_MODEL_RUNTIMES = new Set(["lmstudio", "llamacpp", "llamacpp-anthropic", "ollama"]);
const PARAMETER_HINT = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/gu;
const DECLINES_FILE = "route-proposal-declines.json";

/**
 * Per-connection explicit target lookup attached by `buildRouteInventory` (#66).
 * Keeps unlisted configured pins addressable for route validation and `main` inspection
 * without polluting `conn.models` (automatic selectable inventory) or breaking plain-data equality.
 */
const explicitModelResolvers = new WeakMap<
	RouteInventoryConnection,
	(requestedModelId: string | null) => RouteInventoryModel | null
>();

function lookupExplicitInventoryModel(
	conn: RouteInventoryConnection,
	requestedModelId: string | null,
): RouteInventoryModel | null {
	if (requestedModelId !== null) {
		const listed = conn.models.find((m) => m.id === requestedModelId);
		if (listed) return listed;
	}
	return explicitModelResolvers.get(conn)?.(requestedModelId) ?? null;
}

interface Candidate {
	readonly conn: RouteInventoryConnection;
	readonly model: RouteInventoryModel;
	readonly paramB: number | null;
	readonly sub: ClassifiedModel | null;
}

const entryFor = (target: RouteTarget): RouteEntry => ({ to: [target], off: false, hosts: [], order: "listed" });
const targetOf = (c: Candidate): RouteTarget => ({ connection: c.conn.id, model: c.model.id, thinkingLevel: null });
const cmpLex = (a: Candidate, b: Candidate): number =>
	a.conn.id.localeCompare(b.conn.id) || a.model.id.localeCompare(b.model.id);

function parseParamHintB(modelId: string): number | null {
	let largest: number | null = null;
	for (const match of modelId.toLowerCase().matchAll(PARAMETER_HINT)) {
		const n = Number(match[1]);
		if (Number.isFinite(n) && n > 0 && (largest === null || n > largest)) largest = n;
	}
	return largest;
}

/** Distance from `ROLE_WANT_TO_MODEL_TIER[want]`, breaking ties by stepping down rather than up. */
function tierDistance(want: RoleWant, tier: ModelTier): number {
	const ti = TIER_INDEX[tier];
	const di = TIER_INDEX[ROLE_WANT_TO_MODEL_TIER[want]];
	return Math.abs(ti - di) * 2 + (ti > di ? 1 : 0);
}

/** Pure, deterministic default route table from an inventory and `main` target, applying rules (a) through (g). */
export function defaultRoutes(inventory: RouteInventory, main: RouteTarget | null): DefaultRoutesResult {
	const routes: Record<string, RouteEntry> = {};
	const reasons: Record<string, string> = {};
	const proposals: RouteProposal[] = [];
	const unrouted: UnroutedRole[] = [];
	const set = (role: string, target: RouteTarget, reason: string): void => {
		routes[role] = entryFor(target);
		reasons[role] = reason;
	};

	// Rule a: `main` is never defaulted here; it is the operator's choice.
	if (main === null) unrouted.push({ role: "main", reason: "operator choice; not defaulted" });

	const mainConn = main !== null ? (inventory.connections.find((c) => c.id === main.connection) ?? null) : null;
	// Explicit `main` lookup keeps an unlisted pin's endpoint/lineage/verbs visible without adding it to `auto` (#66).
	const mainModel =
		mainConn !== null && main !== null
			? main.model !== null
				? lookupExplicitInventoryModel(mainConn, main.model)
				: (lookupExplicitInventoryModel(mainConn, null) ?? mainConn.models[0] ?? null)
			: null;
	const mainEndpoint = mainModel?.endpoint ?? null;
	const mainLineage = mainModel?.lineage ?? modelLineage(main?.model);
	const mainSub = main?.model ? classifyModelId(main.model) : null;
	const mainOnModelServer = mainConn?.runtimeTier === "local-native" || mainConn?.runtimeTier === "protocol";

	const isMainModel = (c: Candidate): boolean =>
		main !== null && c.conn.id === main.connection && (main.model === null || c.model.id === main.model);
	const isMainEndpoint = (c: Candidate): boolean =>
		main !== null &&
		(mainEndpoint !== null && c.model.endpoint !== null
			? c.model.endpoint === mainEndpoint
			: c.conn.id === main.connection);
	const isAutoConn = (c: RouteInventoryConnection): boolean =>
		c.available && (c.pricing === "flat-rate" || (main !== null && c.id === main.connection));
	const isMeteredConn = (c: RouteInventoryConnection): boolean =>
		c.available && c.pricing === "metered" && (main === null || c.id !== main.connection);

	const auto: Candidate[] = [];
	const metered: Candidate[] = [];
	for (const conn of inventory.connections) {
		const bucket = isAutoConn(conn) ? auto : isMeteredConn(conn) ? metered : null;
		if (!bucket) continue;
		for (const model of conn.models) {
			bucket.push({ conn, model, paramB: parseParamHintB(model.id), sub: classifyModelId(model.id) });
		}
	}

	// Rule d: elect one shared model per single-model endpoint so defaulted roles never swap.
	const singleGroups = new Map<string, Candidate[]>();
	for (const c of auto) {
		if (!c.model.singleModelEndpoint || c.model.endpoint === null || !c.model.verbs.includes("chat")) continue;
		if (!c.conn.chatEligible && !c.conn.agentEligible) continue;
		const group = singleGroups.get(c.model.endpoint);
		if (group) group.push(c);
		else singleGroups.set(c.model.endpoint, [c]);
	}
	const singleWinner = new Map<string, Candidate>();
	for (const [ep, group] of singleGroups) {
		const mainHere = mainEndpoint === ep ? group.find(isMainModel) : undefined;
		if (mainHere) {
			singleWinner.set(ep, mainHere);
			continue;
		}
		const nonMain = group.filter((c) => !isMainModel(c));
		const pool = nonMain.length > 0 ? nonMain : group;
		const needTools = pool.some((c) => c.model.tools && c.conn.agentEligible);
		pool.sort(
			(a, b) =>
				(needTools
					? Number(!(a.model.tools && a.conn.agentEligible)) - Number(!(b.model.tools && b.conn.agentEligible))
					: 0) ||
				Number(a.model.residency !== "loaded") - Number(b.model.residency !== "loaded") ||
				Number(!a.conn.chatEligible) - Number(!b.conn.chatEligible) ||
				tierDistance("fast", a.model.tier) - tierDistance("fast", b.model.tier) ||
				(a.paramB !== null && b.paramB !== null ? a.paramB - b.paramB : 0) ||
				(a.sub && b.sub ? b.sub.rank - a.sub.rank : 0) ||
				cmpLex(a, b),
		);
		if (pool[0]) singleWinner.set(ep, pool[0]);
	}
	const collapsed = auto.filter((c) => {
		const w = c.model.singleModelEndpoint && c.model.endpoint !== null ? singleWinner.get(c.model.endpoint) : undefined;
		return !w || (w.conn.id === c.conn.id && w.model.id === c.model.id);
	});

	// Rules b, c, e: non-main model, step down within a subscription family, off main's endpoint and tier match.
	const isOlderSameLine = (c: Candidate): boolean =>
		main !== null &&
		mainSub !== null &&
		c.sub !== null &&
		c.conn.id === main.connection &&
		c.model.lineage === mainLineage &&
		c.sub.line === mainSub.line &&
		!isMainModel(c) &&
		c.sub.rank <= mainSub.rank;

	const pick = (pool: ReadonlyArray<Candidate>, want: RoleWant): Candidate | null =>
		[...pool].sort((a, b) => {
			const ep = Number(isMainEndpoint(a)) - Number(isMainEndpoint(b));
			const loaded = Number(a.model.residency !== "loaded") - Number(b.model.residency !== "loaded");
			const tier = tierDistance(want, a.model.tier) - tierDistance(want, b.model.tier);
			return (
				Number(isMainModel(a)) - Number(isMainModel(b)) ||
				Number(isOlderSameLine(a)) - Number(isOlderSameLine(b)) ||
				(mainOnModelServer || (a.model.singleModelEndpoint && b.model.singleModelEndpoint)
					? ep || loaded || tier
					: tier || ep || loaded) ||
				(a.sub && b.sub ? b.sub.rank - a.sub.rank : 0) ||
				(a.paramB !== null && b.paramB !== null ? (want === "fast" ? a.paramB - b.paramB : b.paramB - a.paramB) : 0) ||
				cmpLex(a, b)
			);
		})[0] ?? null;

	const reasonFor = (role: string, want: RoleWant, chosen: Candidate): string => {
		if (isMainModel(chosen)) {
			return chosen.model.singleModelEndpoint && chosen.model.endpoint !== null
				? `shared with main on single-model endpoint ${chosen.model.endpoint} to avoid swaps`
				: `only capable model available for ${role}`;
		}
		if (chosen.model.singleModelEndpoint && chosen.model.endpoint !== null) {
			return `${chosen.model.residency === "loaded" ? "already loaded" : "selected once"} on single-model endpoint ${chosen.model.endpoint} (shared to avoid swaps)`;
		}
		const desired = ROLE_WANT_TO_MODEL_TIER[want];
		const parts: string[] = [];
		if (main !== null) {
			parts.push(
				!isMainEndpoint(chosen)
					? "off main's endpoint"
					: chosen.conn.subscriptionVendor
						? "stepped down from main"
						: "off main model",
			);
		}
		parts.push(
			chosen.model.tier === desired ? `${desired} tier for ${want}` : `${chosen.model.tier} tier (closest to ${desired})`,
		);
		if (chosen.model.residency === "loaded") parts.push("loaded");
		return parts.join("; ");
	};

	// Side group (`side`, wants `fast`) and `vision` (inherits `side` when `side` already accepts images).
	// Auto-pick only candidates the background gate admits by default; propose a better Hosted candidate (#50).
	const chatPool = collapsed.filter((c) => c.conn.chatEligible && c.model.verbs.includes("chat"));
	const sideAllowed = (c: Candidate): boolean =>
		isSessionModel(
			{ connectionId: c.conn.id, model: c.model.id },
			main,
			Boolean(c.conn.modelRouter) || isModelRoutedRuntime(c.conn.runtimeId),
		) ||
		c.model.dataClass === "yours" ||
		c.model.dataClass === "no-retention";
	const bestSide = pick(chatPool, "fast");
	if (bestSide !== null && !sideAllowed(bestSide)) {
		proposals.push({
			role: "side",
			target: targetOf(bestSide),
			reason: `${bestSide.conn.id} is Hosted; proposed for confirmation`,
		});
	}
	// Automatic `side` fallback to `main` requires an eligible selectable model in `mainConn.models` (#66).
	const mainSelectableModel =
		mainConn !== null && main !== null && mainModel !== null
			? (mainConn.models.find((m) => m.id === mainModel.id) ?? null)
			: null;
	const mainCanServeSide =
		mainConn?.available === true && mainConn.chatEligible && mainSelectableModel?.verbs.includes("chat") === true;
	const side = pick(chatPool.filter(sideAllowed), "fast");
	if (side) set("side", targetOf(side), reasonFor("side", "fast", side));
	else if (main !== null && mainCanServeSide) set("side", main, "session's own model; other candidates are Hosted");
	else unrouted.push({ role: "side", reason: "no available chat-capable model in auto-eligible connections" });

	// `comms` speaks as Panos, so it follows `main` until the operator routes it.
	if (main !== null) {
		routes.comms = { to: ["main"], off: false, hosts: [], order: "listed" };
		reasons.comms = "follows main, the model the operator is talking to";
	}

	const canServeVision = (c: Candidate): boolean => supportsVisionSidecarRuntime(c.conn.runtimeId) && c.model.images;
	if (!(side && canServeVision(side))) {
		const vision = pick(chatPool.filter(canServeVision), "fast");
		if (vision) {
			set("vision", targetOf(vision), `vision-capable model (${reasonFor("vision", "fast", vision)})`);
		} else {
			const mv = pick(
				metered.filter((c) => c.conn.chatEligible && c.model.verbs.includes("chat") && canServeVision(c)),
				"fast",
			);
			if (mv) {
				proposals.push({
					role: "vision",
					target: targetOf(mv),
					reason: `metered provider ${mv.conn.id} supports image input`,
				});
				unrouted.push({
					role: "vision",
					reason: `only metered provider ${mv.conn.id} supports image input; proposed for confirmation`,
				});
			} else {
				unrouted.push({ role: "vision", reason: "no available OpenAI-compatible model supports image input" });
			}
		}
	}

	// Agent tiers: `agents.fast`, `agents.balanced`, `agents.deep`.
	const agentPool = collapsed.filter((c) => c.conn.agentEligible && c.model.verbs.includes("chat") && c.model.tools);
	const agentChoices: Partial<Record<RoleWant, Candidate>> = {};
	for (const want of ["fast", "balanced", "deep"] as const) {
		const choice = pick(agentPool, want);
		if (choice) {
			agentChoices[want] = choice;
			set(`agents.${want}`, targetOf(choice), reasonFor(`agents.${want}`, want, choice));
		} else {
			unrouted.push({ role: `agents.${want}`, reason: "no available tool-capable model in auto-eligible connections" });
		}
	}

	// Rule f: second flat-rate provider gives verification agents an independent lineage; metered yields a proposal.
	const builderConnId = agentChoices.balanced?.conn.id ?? mainConn?.id ?? null;
	const builderLineage = agentChoices.balanced?.model.lineage ?? mainLineage;
	if (builderLineage !== "unknown") {
		const diverse = (c: Candidate): boolean =>
			c.conn.id !== builderConnId && c.model.lineage !== "unknown" && c.model.lineage !== builderLineage;
		const flatDiverse = agentPool.filter((c) => c.conn.pricing === "flat-rate" && diverse(c));
		const meteredDiverse = metered.filter(
			(c) => c.conn.agentEligible && c.model.verbs.includes("chat") && c.model.tools && diverse(c),
		);
		for (const agent of [...(inventory.agents ?? DEFAULT_VERIFIERS)]
			.filter((a) => a.capabilityClass === "verification")
			.sort((a, b) => a.id.localeCompare(b.id))) {
			const inherited = agentChoices[agent.wants];
			if (inherited && inherited.model.lineage !== "unknown" && inherited.model.lineage !== builderLineage) continue;
			const fp = pick(flatDiverse, agent.wants);
			if (fp) {
				set(
					agent.id,
					targetOf(fp),
					`independent lineage (${fp.model.lineage} vs builder ${builderLineage}) on flat-rate provider ${fp.conn.id}`,
				);
				continue;
			}
			const mp = pick(meteredDiverse, agent.wants);
			if (mp) {
				proposals.push({
					role: agent.id,
					target: targetOf(mp),
					reason: `metered provider ${mp.conn.id} offers independent lineage (${mp.model.lineage} vs builder ${builderLineage}) for verification`,
				});
			}
		}
	}

	// Rule g: `decide` and `embed` default to a connection whose runtime implements the verb, else stay unrouted.
	const pickVerb = (verb: "decide" | "embed", allow: (c: RouteInventoryConnection) => boolean) => {
		const hits = inventory.connections.filter(allow).flatMap((conn) => {
			const ms = conn.models.filter((m) => m.verbs.includes(verb));
			if (ms.length > 0)
				return ms.map((model) => ({
					conn,
					model,
					target: { connection: conn.id, model: model.id, thinkingLevel: null } as RouteTarget,
				}));
			const hasAuthoritativeListing = conn.modelSource === "probe" || conn.modelSource === "cache";
			// Never auto-pick a model-less fallback over an authoritative (possibly empty) listing or when enumerated
			// models lack the verb; preserve genuinely listless verb endpoints (#66).
			return conn.verbs.includes(verb) && !hasAuthoritativeListing && conn.models.length === 0
				? [
						{
							conn,
							model: null as RouteInventoryModel | null,
							target: { connection: conn.id, model: null, thinkingLevel: null } as RouteTarget,
						},
					]
				: [];
		});
		const onMain = (h: (typeof hits)[number]) =>
			main !== null && h.conn.id === main.connection && (h.target.model === main.model || h.target.model === null);
		return (
			hits.sort(
				(a, b) =>
					Number(onMain(a)) - Number(onMain(b)) ||
					Number(a.model?.residency !== "loaded") - Number(b.model?.residency !== "loaded") ||
					(a.model ? tierDistance("fast", a.model.tier) : 0) - (b.model ? tierDistance("fast", b.model.tier) : 0) ||
					a.conn.id.localeCompare(b.conn.id) ||
					(a.target.model ?? "").localeCompare(b.target.model ?? ""),
			)[0] ?? null
		);
	};
	for (const verb of ["decide", "embed"] as const) {
		const autoHit = pickVerb(verb, isAutoConn);
		if (autoHit) {
			set(verb, autoHit.target, `connection ${autoHit.conn.id} (${autoHit.conn.runtimeId}) implements ${verb}`);
			continue;
		}
		const meteredHit = pickVerb(verb, isMeteredConn);
		if (meteredHit) {
			proposals.push({
				role: verb,
				target: meteredHit.target,
				reason: `metered connection ${meteredHit.conn.id} (${meteredHit.conn.runtimeId}) implements ${verb}`,
			});
			unrouted.push({
				role: verb,
				reason: `only metered connection ${meteredHit.conn.id} implements ${verb}; proposed for confirmation`,
			});
		} else {
			unrouted.push({ role: verb, reason: `no configured connection implements ${verb}` });
		}
	}

	return { table: { routes, tasks: {} }, reasons, proposals, unrouted };
}

/** Detect concurrent roles routed to different models on the same single-model endpoint. */
export function findSingleModelSwapWarnings(
	resolvedRoles: ReadonlyArray<{ readonly role: string; readonly target: RouteTarget }>,
	inventory: RouteInventory,
): SingleModelSwapWarning[] {
	const modelEp = new Map<string, string | null>();
	const connById = new Map<string, RouteInventoryConnection>();
	const connRuntime = new Map<string, string>();
	for (const conn of inventory.connections) {
		connById.set(conn.id, conn);
		connRuntime.set(conn.id, conn.runtimeId);
		for (const m of conn.models) {
			const ep = m.singleModelEndpoint ? m.endpoint : null;
			if (conn.runtimeId === "ollama") {
				for (const alias of ollamaModelIds(m.id)) modelEp.set(`${conn.id}\0${alias}`, ep);
			} else {
				modelEp.set(`${conn.id}\0${m.id}`, ep);
			}
		}
	}
	const canonicalModelForSwap = (target: RouteTarget): string => {
		if (target.model === null) return `${target.connection}/default`;
		if (connRuntime.get(target.connection) !== "ollama") return target.model;
		// Ollama treats an untagged name as `:latest`, so `qwen3` and `qwen3:latest` are one loaded model.
		return ollamaModelIds(target.model).find((alias) => alias.endsWith(":latest")) ?? target.model;
	};
	const byEp = new Map<string, Array<{ role: string; target: RouteTarget }>>();
	for (const item of resolvedRoles) {
		const conn = connById.get(item.target.connection);
		const key = item.target.model !== null ? `${item.target.connection}\0${item.target.model}` : null;
		let ep: string | null = null;
		if (key !== null && modelEp.has(key)) {
			ep = modelEp.get(key) ?? null;
		} else if (conn !== undefined) {
			// Resolve explicit unlisted or connection-default targets directly; never borrow a sibling model's endpoint (#66).
			const explicit = lookupExplicitInventoryModel(conn, item.target.model);
			if (explicit !== null) {
				if (explicit.singleModelEndpoint && explicit.endpoint !== null) {
					ep = explicit.endpoint;
				} else if (conn.runtimeId === "ollama") {
					ep = modelEp.get(`${conn.id}\0${explicit.id}`) ?? null;
				}
			}
		}
		if (ep === null) continue;
		const list = byEp.get(ep) ?? [];
		list.push({ role: item.role, target: item.target });
		byEp.set(ep, list);
	}
	const warnings: SingleModelSwapWarning[] = [];
	for (const [endpoint, entries] of [...byEp.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		if (new Set(entries.map((e) => canonicalModelForSwap(e.target))).size < 2) continue;
		const sorted = [...entries].sort((a, b) => a.role.localeCompare(b.role));
		warnings.push({
			endpoint,
			routes: sorted,
			message: `Single-model endpoint ${endpoint} is shared by concurrent roles with different models (${sorted.map((e) => `${e.role}=${formatRouteTarget(e.target)}`).join(", ")}); each call will swap`,
		});
	}
	return warnings;
}

/** `RouteUnusable` predicate backed by a `RouteInventory`. */
export function routeUnusableForInventory(inventory: RouteInventory): RouteUnusable {
	const byId = new Map(inventory.connections.map((c) => [c.id, c]));
	const recipeClasses = new Map((inventory.agents ?? []).map((a) => [a.id, a.capabilityClass]));
	return (target: RouteTarget, role: RoleSpec): string | null => {
		const conn = byId.get(target.connection);
		if (!conn) return `connection ${target.connection} is not configured`;
		if (!conn.available) return `connection ${target.connection} is unavailable`;
		if (role.verbs.length > 0 && !role.verbs.some((v) => conn.verbs.includes(v))) {
			return `connection ${target.connection} (${conn.runtimeId}) ${lacksVerbWords(role)}`;
		}
		if (role.group === "side" && role.verbs.every((v) => v === "chat") && !conn.chatEligible) {
			return `connection ${target.connection} (${conn.runtimeId}) runs coding agents only, not single model calls`;
		}
		if (role.group === "agents" && !conn.agentEligible) {
			if (conn.subscriptionVendor == null || !servesFleetWorkersOnly(conn.subscriptionVendor)) {
				return `connection ${target.connection} (${conn.runtimeId}) cannot run agents`;
			}
			// Never the fleet default, yet it runs the recipes dispatch admits on it by name; a role with no listed
			// recipe is left to admission (#42).
			if (RESERVED_ROUTE_NAMES.has(role.id)) return acpFleetDefaultRefusal(target.connection);
			const recipeClass = recipeClasses.get(role.id);
			if (recipeClass !== undefined && !acpAgentServesRecipeClass(recipeClass)) {
				return `connection ${target.connection} runs its own agent and serves workspace-edit and read-only recipes only; ${role.id} is a ${recipeClass} recipe, so route it to another connection`;
			}
		}
		if (role.images && !supportsVisionSidecarRuntime(conn.runtimeId)) {
			return visionSidecarRuntimeRefusal(target.connection, conn.runtimeId);
		}
		// Explicit target lookup validates unlisted pins and connection defaults without adding them to selectable inventory (#66).
		const model = lookupExplicitInventoryModel(conn, target.model);
		if (model) {
			if (role.verbs.length > 0 && !role.verbs.some((v) => model.verbs.includes(v))) {
				return `model ${model.id} ${lacksVerbWords(role)}`;
			}
			if (role.tools && !model.tools) return `model ${model.id} does not support tools`;
			if (role.images && !model.images) return `model ${model.id} does not support image input`;
		}
		return null;
	};
}

/**
 * Row options for the route table an operator surface shows. CLI, TUI, ACP and GUI all take them from here, so each
 * tests a target against the same inventory and reads the same probe states (finding 21).
 */
export function routeTableOptions(
	options: Pick<PlanRoutesOptions, "settings" | "statuses" | "agents" | "knowledgeBase">,
	breakers?: Parameters<typeof routeProbeSnapshot>[1],
	quotaDenied?: RouteProbeSnapshot["quotaDenied"],
): {
	agents?: ReadonlyArray<RouteInventoryAgent>;
	probes?: RouteProbeSnapshot;
	unusable: RouteUnusable;
	canonicalizeModel?: (connectionId: string, model: string) => string;
} {
	const probes =
		options.statuses !== undefined ? routeProbeSnapshot(options.statuses, breakers, quotaDenied) : undefined;
	// Without live probes, mirror `canonicalizeWireModelId`: a fresh cache snapshot (including `[]`) is exclusive (#66).
	const registry = probes === undefined ? getRuntimeRegistry() : null;
	const cachedById =
		probes === undefined
			? new Map(
					options.settings.connections.map((conn) => {
						const rt = registry?.get(conn.runtime) ?? null;
						const snap = !rt || runtimeListsModelsLive(rt) ? readConnectionModelSnapshot(conn) : null;
						const configured = [...(conn.wireModels ?? []), conn.defaultModel];
						const candidates = snap !== null ? snap.models : configured;
						return [conn.id, { candidates, configured }] as const;
					}),
				)
			: null;
	return {
		...(options.agents !== undefined ? { agents: options.agents } : {}),
		...(probes !== undefined ? { probes } : {}),
		unusable: routeUnusableForInventory(buildRouteInventory(options)),
		...(cachedById !== null
			? {
					canonicalizeModel: (connectionId: string, model: string): string => {
						const entry = cachedById.get(connectionId);
						return entry !== undefined ? canonicalizeRouteModelId(model, entry.candidates, entry.configured) : model;
					},
				}
			: {}),
	};
}

const declineKey = (role: string, target: RouteTarget): string =>
	`${role}\0${formatRouteTarget({ connection: target.connection, model: target.model, thinkingLevel: null })}`;

function readDeclines(stateDir: string): Record<string, string> {
	const out: Record<string, string> = Object.create(null);
	const file = join(stateDir, DECLINES_FILE);
	if (!existsSync(file)) return out;
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as { version?: unknown; declined?: unknown };
		if (raw?.version !== 1 || typeof raw.declined !== "object" || raw.declined === null) return out;
		for (const [k, v] of Object.entries(raw.declined)) {
			if (typeof v === "string" && k !== "__proto__" && k !== "constructor" && k !== "prototype") out[k] = v;
		}
	} catch {
		// Unreadable decline state degrades safely to no recorded declines.
	}
	return out;
}

function recordDecline(role: string, target: RouteTarget, stateDir?: string): void {
	const dir = stateDir ?? pancodeStateDir();
	const declined = readDeclines(dir);
	declined[declineKey(role, target)] = new Date().toISOString();
	safeResourceWrite(join(dir, DECLINES_FILE), `${JSON.stringify({ version: 1, declined }, null, 2)}\n`, {
		encoding: "utf8",
		mode: 0o600,
	});
}

function isLocalOrPrivateEndpoint(endpoint: string): boolean {
	try {
		const h = new URL(endpoint).hostname.toLowerCase();
		return (
			h === "localhost" ||
			h === "::1" ||
			h === "[::1]" ||
			!/[.:]/u.test(h) ||
			/\.(?:local|internal|lan|ts\.net)$/u.test(h) ||
			/^(?:10\.|127\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/u.test(h)
		);
	} catch {
		// Non-URL endpoints are treated as non-local.
		return false;
	}
}

function connectionPricing(
	conn: ConnectionDescriptor,
	rt: RuntimeDescriptor | null,
	defs?: Readonly<FundingDefinitions>,
	assumeKeys = false,
): RoutePricingKind {
	// Price comes from declared pricing, funding or resolved rates for the connection/default path, never from
	// a discovered list's first row so reversing returned models cannot change pricing classification (#50, #66).
	if (conn.pricing === "free") return "flat-rate";
	const observation =
		defs && conn.funding && Object.hasOwn(defs, conn.funding.pool) && defs[conn.funding.pool]?.scheme === "detected"
			? assumeKeys
				? conn.funding.detection
				: connectionFundingEvidence(conn, rt ?? undefined).observation
			: undefined;
	const funding = defs ? resolveFundingBinding(defs, conn.funding, observation) : null;
	const f = { runtime: rt ?? conn.runtime, funding };
	if (isSubscriptionFundedRoute(f) || isLocalFundedRoute(f)) return "flat-rate";
	if (!rt) return "metered";
	const { pricedBy } = resolveEffectivePricing(conn, rt, conn.defaultModel ?? "");
	return pricedBy === "free" ||
		(pricedBy !== "connection-rates" && pricedBy !== "catalog" && !rt.reportsCallCost && rt.tier === "protocol")
		? "flat-rate"
		: "metered";
}

function buildRouteInventory(options: PlanRoutesOptions): RouteInventory {
	const registry = options.runtimeFor ? null : getRuntimeRegistry();
	const runtimeFor = options.runtimeFor ?? ((id: string) => registry?.get(id) ?? null);
	const statusById = new Map((options.statuses ?? []).map((s) => [s.connection.id, s]));
	let lazyAuth: ReturnType<typeof openAuthStorage> | null = null;
	const hasAuth = (conn: ConnectionDescriptor, rt: RuntimeDescriptor): boolean => {
		if (!connectionRequiresAuth(conn, rt)) return true;
		lazyAuth ??= openAuthStorage();
		return lazyAuth.statusForConnection(resolveAuthConnection(conn, rt), { includeFallback: false }).available;
	};

	const connections: RouteInventoryConnection[] = options.settings.connections.map((conn) => {
		const rt = runtimeFor(conn.runtime);
		const status = statusById.get(conn.id);
		const available = status ? status.available && status.health.status !== "down" : rt !== null && hasAuth(conn, rt);
		const vendor = rt ? subscriptionVendorForRuntime(rt.id) : null;
		const workerOnly = vendor !== null && servesFleetWorkersOnly(vendor);
		const connVerbs: RoleVerb[] = [];
		if (rt) {
			if (rt.defaultCapabilities.chat !== false) connVerbs.push("chat");
			if (rt.decide !== undefined || rt.defaultCapabilities.decisions === true) connVerbs.push("decide");
			if (rt.embed !== undefined || rt.defaultCapabilities.embeddings === true) connVerbs.push("embed");
		}

		// Feed the shared source selector: explicit `probe`/`cache` listings (including `[]`) are exclusive (#66).
		// Preserve legacy/synthetic `RouteStatusSnapshot` inputs that omit `discoveredModelsSource` with nonempty models.
		const probeModels =
			status?.discoveredModelsSource === "probe" ||
			(status !== undefined && status.discoveredModelsSource === undefined && status.discoveredModels.length > 0)
				? status.discoveredModels
				: null;
		const statusCachedModels = status?.discoveredModelsSource === "cache" ? status.discoveredModels : null;
		const snap = probeModels === null && (!rt || runtimeListsModelsLive(rt)) ? readConnectionModelSnapshot(conn) : null;
		const cachedModels = statusCachedModels ?? (snap !== null ? snap.models : null);
		const selected = selectConnectionModelInventory({
			runtimeId: conn.runtime,
			runtime: rt,
			connection: conn,
			probeModels,
			cachedModels,
			preferSubscriptionTierHints: true,
		});

		const baseEp = canonicalEndpointKey(conn);
		// Rejoin cached per-model metadata only when the active source is `cache`, and residency only when `probe` (#66).
		const cacheSnap = selected.source === "cache" ? snap : null;
		const buildInventoryModel = (modelId: string): RouteInventoryModel => {
			const catalogModel = rt ? getCatalogModelForRuntime(rt.id, modelId, conn) : undefined;
			const baseCaps = rt ? capabilitiesFromCatalogModel(rt.defaultCapabilities, catalogModel, rt.id) : null;
			const kbHit = rt && options.knowledgeBase ? options.knowledgeBase.lookup(modelId, rt.id) : null;
			const probeCaps =
				(selected.source === "probe" || selected.source === "cache"
					? status?.probeModelCapabilities?.[modelId]
					: undefined) ??
				cacheSnap?.modelCapabilities?.[modelId] ??
				null;
			const caps = baseCaps
				? mergeCapabilities(baseCaps, hintCapabilities(kbHit?.entry), probeCaps, conn.capabilities ?? null)
				: null;
			// Pass model-level probe metadata to offeredAsChatModel, not merged runtime defaults whose `chat: true` masks unnamed embedding/rerank models.
			const supportsChat =
				(caps ? caps.chat !== false && caps.embeddings !== true && caps.rerank !== true : connVerbs.includes("chat")) &&
				offeredAsChatModel(modelId, probeCaps);
			const verbs: RoleVerb[] = [];
			if (supportsChat && connVerbs.includes("chat")) verbs.push("chat");
			if (connVerbs.includes("decide")) verbs.push("decide");
			if (connVerbs.includes("embed") && (caps?.embeddings === true || !supportsChat)) verbs.push("embed");

			const endpoint =
				(selected.source === "probe" || selected.source === "cache"
					? status?.discoveredModelEndpoints?.[modelId]
					: undefined) ??
				cacheSnap?.modelEndpoints?.[modelId] ??
				baseEp;
			const modelState = selected.source === "probe" ? status?.discoveredModelStates?.[modelId] : undefined;
			const ctrl = caps?.thinkingControlRuntime;
			const singleModelEndpoint =
				(rt !== null && SINGLE_MODEL_RUNTIMES.has(rt.id)) ||
				ctrl === "lmstudio" ||
				ctrl === "llamacpp" ||
				modelState !== undefined ||
				(rt?.id === "litellm" && endpoint !== null && endpoint !== baseEp && isLocalOrPrivateEndpoint(endpoint));
			const catalogModelId = resolveConnectionCatalogModelId(conn, modelId);
			return {
				id: modelId,
				tier:
					options.settings.models?.[modelId]?.tier ??
					classifyModelId(catalogModelId)?.tier ??
					defaultModelTier({
						modelId: catalogModelId,
						contextWindow: caps?.contextWindow ?? 0,
						...(rt?.tier !== undefined ? { runtimeTier: rt.tier } : {}),
						inCatalog: catalogModel !== undefined,
					}),
				lineage: modelLineage(modelId),
				verbs,
				tools: supportsChat && (caps?.tools ?? true),
				images:
					supportsChat &&
					acceptsImageInput({ vision: caps?.vision, modelInput: catalogModel?.input, runtimeId: rt?.id ?? conn.runtime }),
				endpoint,
				singleModelEndpoint,
				residency: modelState?.state === "loaded" ? "loaded" : modelState?.state === "unloaded" ? "unloaded" : "unknown",
				dataClass: dataClassOf(conn, modelId, rt?.tier).class,
			};
		};

		const models: RouteInventoryModel[] = selected.models.map(buildInventoryModel);
		const invConn: RouteInventoryConnection = {
			id: conn.id,
			runtimeId: conn.runtime,
			runtimeTier: rt?.tier ?? "unknown",
			...(conn.modelRouter !== undefined ? { modelRouter: conn.modelRouter } : {}),
			pricing: connectionPricing(conn, rt, options.settings.funding, options.assumeKeys),
			chatEligible: rt !== null && isOrchestratorEligibleRuntime(rt) && !workerOnly,
			agentEligible: rt !== null && isFleetDefaultEligibleRuntime(rt) && !workerOnly,
			available,
			subscriptionVendor: vendor,
			verbs: connVerbs,
			modelSource: selected.source,
			models,
		};
		const explicitCache = new Map<string, RouteInventoryModel>(models.map((m) => [m.id, m]));
		explicitModelResolvers.set(invConn, (requestedModelId) => {
			const effectiveId = requestedModelId?.trim() || conn.defaultModel?.trim() || "";
			if (effectiveId.length === 0) return null;
			const cached = explicitCache.get(effectiveId);
			if (cached) return cached;
			const built = buildInventoryModel(effectiveId);
			explicitCache.set(effectiveId, built);
			return built;
		});
		return invConn;
	});

	return { connections, ...(options.agents !== undefined ? { agents: options.agents } : {}) };
}

/** Compute the route plan from settings, connection model cache and last probes. */
export function planRoutes(options: PlanRoutesOptions): RoutePlan {
	const inventory = buildRouteInventory(options);
	const resolvedMain = options.main !== undefined ? options.main : mainRoute(options.settings);
	const result = defaultRoutes(inventory, resolvedMain);
	const declined = readDeclines(options.stateDir ?? pancodeStatePath());
	const pendingProposals = result.proposals.filter((p) => !Object.hasOwn(declined, declineKey(p.role, p.target)));
	return { ...result, main: resolvedMain, inventory, pendingProposals };
}

/** What PanCode would pick for a running process, with the inventory it picks from. */
export function currentRoutePlan(input: {
	readonly settings: Readonly<PancodeSettings>;
	readonly providers: ProvidersContract;
	readonly agents: ReadonlyArray<RouteInventoryAgent>;
}): RoutePlan {
	const { settings, providers, agents } = input;
	const registry = getRuntimeRegistry();
	return planWithInferredMain(settings, (main) =>
		planRoutes({
			settings,
			main,
			statuses: providers.list(),
			runtimeFor: (id) => providers.getRuntime(id) ?? registry.get(id),
			...(agents.length > 0 ? { agents } : {}),
			knowledgeBase: providers.knowledgeBase,
		}),
	);
}

const TIER_WORDS: Readonly<Record<ModelTier, string>> = {
	small: "small model",
	standard: "mid-size model",
	frontier: "top-class model",
};

/** Said over a list where no model can do the job: what is missing, and the kind of connection that has it. */
export function noModelWords(roles: ReadonlyArray<RoleSpec>): string {
	if (roles.some((role) => role.images))
		return "No model here reads images. In /settings, add an OpenAI-compatible connection, such as LM Studio or vLLM, whose model does.";
	if (roles.some((role) => role.verbs.includes("embed")))
		return "No model here makes embeddings. In /settings, add a llama.cpp (embeddings) connection.";
	const tools = roles.some((role) => role.tools) ? " that calls tools" : "";
	return `No model here can do this job. In /settings, add a connection with a chat model${tools}.`;
}

/**
 * How each model suits the roles of one job, from the inventory and the picks `plan` already holds. A job of several
 * roles takes a model only when all of them can run on it.
 */
export function modelFitFor(
	plan: RoutePlan,
	roles: ReadonlyArray<RoleSpec>,
	settings: Pick<RouteSettingsView, "connections">,
): (target: RouteTarget) => ModelFit {
	const unusable = withJudgeTrust(settings.connections, routeUnusableForInventory(plan.inventory));
	const byId = new Map(plan.inventory.connections.map((conn) => [conn.id, conn]));
	const role = roles[0];
	const pickKey = role && routeKeys(role).find((key) => plan.table.routes[key] !== undefined);
	const pick = pickKey === undefined ? undefined : plan.table.routes[pickKey]?.to[0];
	return (target) => {
		for (const spec of roles) {
			const refusal = unusable(target, spec);
			if (refusal !== null) return cannotDoJob(refusal);
		}
		const conn = byId.get(target.connection);
		const model = conn === undefined ? null : lookupExplicitInventoryModel(conn, target.model);
		if (role === undefined || model === null) return { refusal: null, reason: "", rank: 99 };
		const step = TIER_INDEX[model.tier] - TIER_INDEX[ROLE_WANT_TO_MODEL_TIER[role.wants]];
		const special = role.images ? "reads images" : role.verbs.includes("embed") ? "makes embeddings" : null;
		const size = step === 0 ? "right size" : step > 0 ? "larger than it needs" : "smaller than it wants";
		const chosen =
			typeof pick === "object" && pick.connection === target.connection && (pick.model ?? model.id) === model.id;
		return {
			refusal: null,
			reason: [
				...(chosen ? ["PanCode's pick"] : []),
				...(plan.main?.connection === target.connection && plan.main.model === model.id && role.group !== "main"
					? ["same as Main chat"]
					: []),
				special ?? `${TIER_WORDS[model.tier]}, ${size}`,
				...(model.residency === "loaded" ? ["loaded now"] : []),
			].join(", "),
			rank: chosen
				? 0
				: 1 + (special === null ? tierDistance(role.wants, model.tier) * 2 : 0) + (model.residency === "loaded" ? 0 : 1),
		};
	};
}

/**
 * Attended surfaces ask once per metered `(role, target)` proposal: yes writes user `routes` through `setRoute`,
 * no persists to `<state>/route-proposal-declines.json`. Headless never asks and never applies.
 */
export async function resolveMeteredProposals(
	proposals: ReadonlyArray<RouteProposal>,
	options: MeteredProposalPromptOptions,
): Promise<MeteredProposalOutcome> {
	if (!options.attended || !options.confirm) return { applied: [], declined: [], skipped: [...proposals] };
	const declinedMap = readDeclines(options.stateDir ?? pancodeStatePath());
	const applied: RouteProposal[] = [];
	const declined: RouteProposal[] = [];
	const skipped: RouteProposal[] = [];
	for (const proposal of proposals) {
		if (Object.hasOwn(declinedMap, declineKey(proposal.role, proposal.target))) {
			skipped.push(proposal);
			continue;
		}
		if (await options.confirm(proposal)) {
			setRoute("user", proposal.role, entryFor(proposal.target), options.setRouteOptions);
			applied.push(proposal);
		} else {
			recordDecline(proposal.role, proposal.target, options.stateDir);
			declined.push(proposal);
		}
	}
	return { applied, declined, skipped };
}
