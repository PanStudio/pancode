// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Computed default routes across every connection mix (local AI, subscriptions, API keys, diffusion, decision APIs).
 *
 * `defaultRoutes(inventory, main)` is pure and deterministic: it never touches disk, network or model loading.
 * It computes the `default` scope layer of the universal route table together with one reason per entry, metered
 * cross-provider proposals that require explicit confirmation, and roles left unrouted with why.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type FundingDefinitions, isLocalFundedRoute, isSubscriptionFundedRoute } from "../../core/funding-config.js";
import { defaultModelTier, type ModelTier } from "../../core/model-tier.js";
import {
	mainRoute,
	type RouteSettingsView,
	type RouteUnusable,
	type SetRouteOptions,
	setRoute,
} from "../../core/route-layers.js";
import {
	formatRouteTarget,
	type RoleSpec,
	type RoleVerb,
	type RoleWant,
	type RouteEntry,
	type RouteTable,
	type RouteTarget,
} from "../../core/routes.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { pancodeStateDir, pancodeStatePath } from "../../core/xdg.js";
import { connectionRequiresAuth, openAuthStorage, resolveAuthConnection } from "./auth/index.js";
import { mergeCapabilities } from "./capabilities.js";
import {
	capabilitiesFromCatalogModel,
	getCatalogModelForRuntime,
	listCatalogModelsForRuntime,
	resolveEffectivePricing,
} from "./catalog.js";
import { readConnectionModelSnapshot } from "./connection-model-cache.js";
import type { ConnectionStatus } from "./contract.js";
import { isFleetDefaultEligibleRuntime, isOrchestratorEligibleRuntime } from "./eligibility.js";
import { canonicalEndpointKey } from "./endpoint-capacity.js";
import { acceptsImageInput } from "./image-input.js";
import { offeredAsChatModel } from "./model-discovery.js";
import { modelLineage } from "./model-lineage.js";
import {
	listTierModels,
	type SubscriptionVendor,
	servesFleetWorkersOnly,
	subscriptionVendorForRuntime,
} from "./model-role-map.js";
import { getRuntimeRegistry } from "./registry.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";
import type { RuntimeDescriptor, RuntimeTier } from "./types/runtime-descriptor.js";

/** Flat-rate providers (local, subscription, free) auto-route across providers; metered keys yield proposals. */
export type RoutePricingKind = "flat-rate" | "metered";

/** Probed residency state of a model on its serving endpoint. */
export type RouteModelResidency = "loaded" | "unloaded" | "unknown";

/** Training family returned by `modelLineage`. */
export type RouteModelLineage = ReturnType<typeof modelLineage>;

export interface RouteInventoryModel {
	/** Wire model id on this connection. */
	readonly id: string;
	readonly tier: ModelTier;
	readonly lineage: RouteModelLineage;
	/** Verbs this model can serve on this connection. */
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly tools: boolean;
	readonly images: boolean;
	/**
	 * Endpoint identity: for a LiteLLM alias the canonicalized upstream `api_base`, else the connection's
	 * `canonicalEndpointKey`. Null when the connection has no endpoint URL/key.
	 */
	readonly endpoint: string | null;
	/** True when `endpoint` holds one model loaded at a time (LM Studio, llama.cpp, llama-swap, single-model Ollama). */
	readonly singleModelEndpoint: boolean;
	/** Probed residency state; `"unknown"` when not probed or not reported. */
	readonly residency: RouteModelResidency;
	/** Largest `<n>b` parameter hint parsed from the model id, when known. */
	readonly parameterHintB?: number | null;
	/** Context window in tokens, when known. */
	readonly contextWindow?: number | null;
	/** Subscription product line (e.g. `fable`, `opus`, `sonnet`, `haiku`, `sol`, `terra`, `luna`) when known. */
	readonly subscriptionLine?: string | null;
	/** Relative generation rank within a subscription line/tier (higher is newer), when known. */
	readonly subscriptionRank?: number | null;
}

export interface RouteInventoryConnection {
	readonly id: string;
	readonly runtimeId: string;
	readonly runtimeTier: RuntimeTier | "unknown";
	readonly pricing: RoutePricingKind;
	/** True when this connection can serve Panos chat and side roles (false for worker-only or ACP-only runtimes). */
	readonly chatEligible: boolean;
	/** True when this connection can serve general dispatched agents (false for workspace-edit-only ACP runtimes). */
	readonly agentEligible: boolean;
	readonly available: boolean;
	readonly subscriptionVendor?: SubscriptionVendor | null;
	/** Verbs the connection's runtime implements. */
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly models: ReadonlyArray<RouteInventoryModel>;
}

export interface RouteInventoryAgent {
	readonly id: string;
	readonly wants: RoleWant;
	readonly capabilityClass:
		| "verification"
		| "workspace-edit"
		| "read-only"
		| "artifact-write"
		| "orchestration"
		| "internal";
}

export interface RouteInventory {
	readonly connections: ReadonlyArray<RouteInventoryConnection>;
	/**
	 * Agents inspected for per-agent default rules (rule f: verification-class agents).
	 * Defaults to the three shipped verification builtins (`debugger`, `reviewer`, `verifier`) when omitted.
	 */
	readonly agents?: ReadonlyArray<RouteInventoryAgent>;
}

/** A cross-provider metered suggestion that `defaultRoutes` never applies automatically. */
export interface RouteProposal {
	readonly role: string;
	readonly target: RouteTarget;
	readonly reason: string;
}

/** A role that `defaultRoutes` did not assign an entry for, with why. */
export interface UnroutedRole {
	readonly role: string;
	readonly reason: string;
}

export interface DefaultRoutesResult {
	readonly table: RouteTable;
	/** One human-readable reason per key present in `table.routes`. */
	readonly reasons: Readonly<Record<string, string>>;
	/** Metered cross-provider proposals never written into `table.routes`. */
	readonly proposals: ReadonlyArray<RouteProposal>;
	/** Roles left unrouted, with why. */
	readonly unrouted: ReadonlyArray<UnroutedRole>;
}

/**
 * The one mapping from `RoleWant` to `ModelTier`, owned exclusively by this file.
 * `side` and `agents.fast` want `fast` (`small`), `agents.balanced` wants `standard`, `agents.deep` wants `frontier`.
 */
export const ROLE_WANT_TO_MODEL_TIER: Readonly<Record<RoleWant, ModelTier>> = {
	fast: "small",
	balanced: "standard",
	deep: "frontier",
};

const TIER_PREFERENCE: Readonly<Record<RoleWant, readonly [ModelTier, ModelTier, ModelTier]>> = {
	fast: ["small", "standard", "frontier"],
	balanced: ["standard", "small", "frontier"],
	deep: ["frontier", "standard", "small"],
};

const DEFAULT_VERIFICATION_AGENTS: ReadonlyArray<RouteInventoryAgent> = [
	{ id: "debugger", wants: "balanced", capabilityClass: "verification" },
	{ id: "reviewer", wants: "balanced", capabilityClass: "verification" },
	{ id: "verifier", wants: "fast", capabilityClass: "verification" },
];

const PARAMETER_HINT = /(?:^|[^a-z0-9.])(\d+(?:\.\d+)?)b(?![a-z0-9])/gu;

/** Parse the largest `<n>b` total parameter count from a model id, ignoring MoE active hints like `a3b`. */
export function parseModelParameterHintB(modelId: string): number | null {
	let largest: number | null = null;
	for (const match of modelId.toLowerCase().matchAll(PARAMETER_HINT)) {
		const value = Number(match[1]);
		if (Number.isFinite(value) && value > 0 && (largest === null || value > largest)) largest = value;
	}
	return largest;
}

const SUBSCRIPTION_LINE_PATTERNS: ReadonlyArray<
	readonly [RegExp, (match: RegExpExecArray) => { line: string; rank: number }]
> = [
	[
		/^claude-(fable|opus|sonnet|haiku)-(\d+)(?:[.-](\d{1,2})(?=$|[-.]))?(?:[-.]([\w.-]+))?$/u,
		(m) => ({ line: m[1] ?? "", rank: parseVersionRank(m[2], m[3], Boolean(m[4])) }),
	],
	[
		/^claude-(\d+)(?:[.-](\d{1,2}))?-(opus|sonnet|haiku)(?:[-.]([\w.-]+))?$/u,
		(m) => ({ line: m[3] ?? "", rank: parseVersionRank(m[1], m[2], Boolean(m[4])) }),
	],
	[
		/^gpt-(\d+)(?:\.(\d{1,2})(?=$|[-.]))?-(astra|sol|terra|luna|codex|mini|nano)(?:[-.]([\w.-]+))?$/u,
		(m) => {
			const rawLine = m[3] ?? "";
			const suffix = m[4];
			const miniCodex = rawLine === "codex" && suffix !== undefined && /(?:^|[-.])(mini|nano)(?:$|[-.])/u.test(suffix);
			return { line: miniCodex ? "mini" : rawLine, rank: parseVersionRank(m[1], m[2], Boolean(suffix)) };
		},
	],
	[
		/^gemini-(\d+)(?:\.(\d{1,2})(?=$|[-.]))?-(carbon|neon|argon|hydrogen|pro|flash)(?:[-.]([\w.-]+))?$/u,
		(m) => ({ line: m[3] ?? "", rank: parseVersionRank(m[1], m[2], Boolean(m[4])) }),
	],
];

function parseVersionRank(majorText: string | undefined, minorText: string | undefined, hasSuffix: boolean): number {
	const major = Number(majorText ?? "0");
	const minor = Number(minorText ?? "0");
	if (!Number.isFinite(major) || !Number.isFinite(minor)) return 0;
	return major * 1000 + minor - (hasSuffix ? 0.5 : 0);
}

function inferSubscriptionLineAndRank(modelId: string): { line: string | null; rank: number | null } {
	const rawLast = modelId.trim().toLowerCase().split("/").at(-1) ?? "";
	const bracket = /^(.+)\[\d+[km]\]$/u.exec(rawLast);
	const lower = bracket?.[1] ?? rawLast;
	if (lower === "fable" || lower === "opus" || lower === "sonnet" || lower === "haiku") {
		return { line: lower, rank: bracket !== null ? 0.5 : 1 };
	}
	for (const [pattern, extract] of SUBSCRIPTION_LINE_PATTERNS) {
		const match = pattern.exec(lower);
		if (match) {
			const { line, rank } = extract(match);
			return { line, rank: bracket !== null ? rank - 0.25 : rank };
		}
	}
	return { line: null, rank: null };
}

interface Candidate {
	readonly conn: RouteInventoryConnection;
	readonly model: RouteInventoryModel;
	readonly paramB: number | null;
	readonly subLine: string | null;
	readonly subRank: number | null;
}

interface MainFacts {
	readonly target: RouteTarget | null;
	readonly conn: RouteInventoryConnection | null;
	readonly model: RouteInventoryModel | null;
	readonly endpoint: string | null;
	readonly lineage: RouteModelLineage;
	readonly subLine: string | null;
	readonly subRank: number | null;
	readonly isLocal: boolean;
}

function toCandidate(conn: RouteInventoryConnection, model: RouteInventoryModel): Candidate {
	const inferred =
		model.subscriptionLine === undefined || model.subscriptionRank === undefined
			? inferSubscriptionLineAndRank(model.id)
			: { line: model.subscriptionLine, rank: model.subscriptionRank };
	return {
		conn,
		model,
		paramB: model.parameterHintB !== undefined ? model.parameterHintB : parseModelParameterHintB(model.id),
		subLine: model.subscriptionLine !== undefined ? model.subscriptionLine : inferred.line,
		subRank: model.subscriptionRank !== undefined ? model.subscriptionRank : inferred.rank,
	};
}

function resolveMainFacts(inventory: RouteInventory, main: RouteTarget | null): MainFacts {
	if (main === null) {
		return {
			target: null,
			conn: null,
			model: null,
			endpoint: null,
			lineage: "unknown",
			subLine: null,
			subRank: null,
			isLocal: false,
		};
	}
	const conn = inventory.connections.find((entry) => entry.id === main.connection) ?? null;
	const model =
		conn !== null
			? ((main.model !== null ? conn.models.find((entry) => entry.id === main.model) : conn.models[0]) ?? null)
			: null;
	const endpoint = model?.endpoint ?? conn?.models[0]?.endpoint ?? null;
	const lineage = model?.lineage ?? modelLineage(main.model);
	const inferred = main.model ? inferSubscriptionLineAndRank(main.model) : { line: null, rank: null };
	const subLine = model?.subscriptionLine !== undefined ? model.subscriptionLine : inferred.line;
	const subRank = model?.subscriptionRank !== undefined ? model.subscriptionRank : inferred.rank;
	const isLocal = conn?.runtimeTier === "local-native" || conn?.runtimeTier === "protocol";
	return { target: main, conn, model, endpoint, lineage, subLine, subRank, isLocal };
}

function isMainModel(candidate: Candidate, main: MainFacts): boolean {
	if (main.target === null) return false;
	if (candidate.conn.id !== main.target.connection) return false;
	return main.target.model === null || candidate.model.id === main.target.model;
}

function isMainEndpoint(candidate: Candidate, main: MainFacts): boolean {
	if (main.target === null) return false;
	if (main.endpoint !== null && candidate.model.endpoint !== null) {
		return candidate.model.endpoint === main.endpoint;
	}
	return candidate.conn.id === main.target.connection;
}

function isAutoEligible(conn: RouteInventoryConnection, main: MainFacts): boolean {
	if (!conn.available) return false;
	if (conn.pricing === "flat-rate") return true;
	return main.target !== null && conn.id === main.target.connection;
}

function isMeteredProposalCandidate(conn: RouteInventoryConnection, main: MainFacts): boolean {
	if (!conn.available) return false;
	return conn.pricing === "metered" && (main.target === null || conn.id !== main.target.connection);
}

function isOlderSameSubscriptionLine(candidate: Candidate, main: MainFacts): boolean {
	if (main.target === null || main.subLine === null || candidate.subLine === null) return false;
	if (candidate.conn.id !== main.target.connection) return false;
	if (candidate.model.lineage !== main.lineage || candidate.subLine !== main.subLine) return false;
	if (isMainModel(candidate, main)) return false;
	if (main.subRank !== null && candidate.subRank !== null) return candidate.subRank <= main.subRank;
	return true;
}

function tierDistance(want: RoleWant, tier: ModelTier): number {
	return TIER_PREFERENCE[want].indexOf(tier);
}

function targetOf(candidate: Candidate): RouteTarget {
	return { connection: candidate.conn.id, model: candidate.model.id, thinkingLevel: null };
}

function entryFor(target: RouteTarget): RouteEntry {
	return { to: [target], off: false, hosts: [], order: "listed" };
}

function compareLex(a: Candidate, b: Candidate): number {
	return a.conn.id.localeCompare(b.conn.id) || a.model.id.localeCompare(b.model.id);
}

/**
 * Rule d: on an endpoint that holds one model at a time, elect one shared model so every defaulted role landing on
 * that endpoint shares it without swapping. When main lives on that endpoint, main's model holds the slot so side
 * roles never evict main; otherwise prefer a tool-capable resident model, then smallest capable model.
 */
function electSingleModelEndpointWinners(
	candidates: ReadonlyArray<Candidate>,
	main: MainFacts,
): Map<string, Candidate> {
	const byEndpoint = new Map<string, Candidate[]>();
	for (const candidate of candidates) {
		const endpoint = candidate.model.endpoint;
		if (!candidate.model.singleModelEndpoint || endpoint === null) continue;
		if (!candidate.model.verbs.includes("chat")) continue;
		if (!candidate.conn.chatEligible && !candidate.conn.agentEligible) continue;
		const list = byEndpoint.get(endpoint) ?? [];
		list.push(candidate);
		byEndpoint.set(endpoint, list);
	}
	const winners = new Map<string, Candidate>();
	for (const [endpoint, group] of byEndpoint) {
		if (main.endpoint !== null && endpoint === main.endpoint) {
			const mainHere = group.find((candidate) => isMainModel(candidate, main));
			if (mainHere !== undefined) {
				winners.set(endpoint, mainHere);
				continue;
			}
		}
		const nonMain = group.filter((candidate) => !isMainModel(candidate, main));
		const pool = nonMain.length > 0 ? nonMain : group;
		const anyToolCapable = pool.some((candidate) => candidate.model.tools && candidate.conn.agentEligible);
		const sorted = [...pool].sort((a, b) => {
			if (anyToolCapable) {
				const aTool = a.model.tools && a.conn.agentEligible ? 0 : 1;
				const bTool = b.model.tools && b.conn.agentEligible ? 0 : 1;
				if (aTool !== bTool) return aTool - bTool;
			}
			const aLoaded = a.model.residency === "loaded" ? 0 : 1;
			const bLoaded = b.model.residency === "loaded" ? 0 : 1;
			if (aLoaded !== bLoaded) return aLoaded - bLoaded;
			const aChat = a.conn.chatEligible ? 0 : 1;
			const bChat = b.conn.chatEligible ? 0 : 1;
			if (aChat !== bChat) return aChat - bChat;
			const tierDiff = tierDistance("fast", a.model.tier) - tierDistance("fast", b.model.tier);
			if (tierDiff !== 0) return tierDiff;
			if (a.paramB !== null && b.paramB !== null && a.paramB !== b.paramB) return a.paramB - b.paramB;
			if (a.subRank !== null && b.subRank !== null && a.subRank !== b.subRank) return b.subRank - a.subRank;
			return compareLex(a, b);
		});
		const chosen = sorted[0];
		if (chosen !== undefined) winners.set(endpoint, chosen);
	}
	return winners;
}

function applySingleModelCollapse(
	candidates: ReadonlyArray<Candidate>,
	winners: ReadonlyMap<string, Candidate>,
): Candidate[] {
	return candidates.filter((candidate) => {
		const endpoint = candidate.model.endpoint;
		if (!candidate.model.singleModelEndpoint || endpoint === null) return true;
		const winner = winners.get(endpoint);
		if (winner === undefined) return true;
		return winner.conn.id === candidate.conn.id && winner.model.id === candidate.model.id;
	});
}

function compareCandidatesForWant(a: Candidate, b: Candidate, want: RoleWant, main: MainFacts): number {
	// Rule b: prefer a model that is not main's.
	const aMain = isMainModel(a, main) ? 1 : 0;
	const bMain = isMainModel(b, main) ? 1 : 0;
	if (aMain !== bMain) return aMain - bMain;

	// Rule e: inside one subscription family, step down from main rather than picking an older release of main's line.
	const aOlder = isOlderSameSubscriptionLine(a, main) ? 1 : 0;
	const bOlder = isOlderSameSubscriptionLine(b, main) ? 1 : 0;
	if (aOlder !== bOlder) return aOlder - bOlder;

	const aMainEp = isMainEndpoint(a, main) ? 1 : 0;
	const bMainEp = isMainEndpoint(b, main) ? 1 : 0;
	const aTier = tierDistance(want, a.model.tier);
	const bTier = tierDistance(want, b.model.tier);

	// Local main endpoints (or two single-model endpoints) prioritize moving secondary load off main's endpoint and using
	// an already-loaded model (avoiding cold loads and swaps) before tier distance; hosted main prioritizes tier match
	// first (so deep/balanced never drops to a small local 8B) and breaks ties off main's endpoint.
	const aLoaded = a.model.residency === "loaded" ? 0 : 1;
	const bLoaded = b.model.residency === "loaded" ? 0 : 1;
	if (main.isLocal || (a.model.singleModelEndpoint && b.model.singleModelEndpoint)) {
		if (aMainEp !== bMainEp) return aMainEp - bMainEp;
		if (aLoaded !== bLoaded) return aLoaded - bLoaded;
		if (aTier !== bTier) return aTier - bTier;
	} else {
		if (aTier !== bTier) return aTier - bTier;
		if (aMainEp !== bMainEp) return aMainEp - bMainEp;
		if (aLoaded !== bLoaded) return aLoaded - bLoaded;
	}

	// Newer release within the same subscription line/tier.
	if (a.subRank !== null && b.subRank !== null && a.subRank !== b.subRank) return b.subRank - a.subRank;

	// Parameter count tie-break: smallest for fast, largest for balanced/deep.
	if (a.paramB !== null && b.paramB !== null && a.paramB !== b.paramB) {
		return want === "fast" ? a.paramB - b.paramB : b.paramB - a.paramB;
	}

	return compareLex(a, b);
}

function buildRoleReason(role: string, want: RoleWant, chosen: Candidate, main: MainFacts): string {
	const desiredTier = ROLE_WANT_TO_MODEL_TIER[want];
	const parts: string[] = [];
	if (isMainModel(chosen, main)) {
		if (chosen.model.singleModelEndpoint && chosen.model.endpoint !== null) {
			return `shared with main on single-model endpoint ${chosen.model.endpoint} to avoid swaps`;
		}
		return `only capable model available for ${role}`;
	}
	if (chosen.model.singleModelEndpoint && chosen.model.endpoint !== null) {
		const residencyNote = chosen.model.residency === "loaded" ? "already loaded" : "selected once";
		parts.push(`${residencyNote} on single-model endpoint ${chosen.model.endpoint} (shared to avoid swaps)`);
	} else {
		if (!isMainEndpoint(chosen, main) && main.target !== null) parts.push("off main's endpoint");
		else if (main.target !== null && chosen.conn.subscriptionVendor) parts.push("stepped down from main");
		else if (main.target !== null) parts.push("off main model");
		if (chosen.model.tier === desiredTier) parts.push(`${desiredTier} tier for ${want}`);
		else parts.push(`${chosen.model.tier} tier (closest to ${desiredTier})`);
		if (chosen.model.residency === "loaded") parts.push("loaded");
	}
	return parts.join("; ");
}

function pickVerbCandidate(
	connections: ReadonlyArray<RouteInventoryConnection>,
	verb: "decide" | "embed",
	main: MainFacts,
	predicate: (conn: RouteInventoryConnection) => boolean,
): { target: RouteTarget; conn: RouteInventoryConnection; model: RouteInventoryModel | null } | null {
	const candidates: Array<{
		conn: RouteInventoryConnection;
		model: RouteInventoryModel | null;
		target: RouteTarget;
	}> = [];
	for (const conn of connections) {
		if (!predicate(conn)) continue;
		const verbModels = conn.models.filter((model) => model.verbs.includes(verb));
		if (verbModels.length > 0) {
			for (const model of verbModels) {
				candidates.push({ conn, model, target: { connection: conn.id, model: model.id, thinkingLevel: null } });
			}
		} else if (conn.verbs.includes(verb)) {
			candidates.push({ conn, model: null, target: { connection: conn.id, model: null, thinkingLevel: null } });
		}
	}
	if (candidates.length === 0) return null;
	candidates.sort((a, b) => {
		const aMain =
			main.target !== null &&
			a.conn.id === main.target.connection &&
			(a.target.model === main.target.model || a.target.model === null)
				? 1
				: 0;
		const bMain =
			main.target !== null &&
			b.conn.id === main.target.connection &&
			(b.target.model === main.target.model || b.target.model === null)
				? 1
				: 0;
		if (aMain !== bMain) return aMain - bMain;
		const aLoaded = a.model?.residency === "loaded" ? 0 : 1;
		const bLoaded = b.model?.residency === "loaded" ? 0 : 1;
		if (aLoaded !== bLoaded) return aLoaded - bLoaded;
		const aTier = a.model ? tierDistance("fast", a.model.tier) : 0;
		const bTier = b.model ? tierDistance("fast", b.model.tier) : 0;
		if (aTier !== bTier) return aTier - bTier;
		return a.conn.id.localeCompare(b.conn.id) || (a.target.model ?? "").localeCompare(b.target.model ?? "");
	});
	return candidates[0] ?? null;
}

/**
 * Pure, deterministic default route table from a connection/model inventory and the operator's chosen `main` target.
 * Applies rules (a) through (g) in order and never loads a model or mutates external state.
 */
export function defaultRoutes(inventory: RouteInventory, main: RouteTarget | null): DefaultRoutesResult {
	const mainFacts = resolveMainFacts(inventory, main);
	const routes: Record<string, RouteEntry> = {};
	const reasons: Record<string, string> = {};
	const proposals: RouteProposal[] = [];
	const unrouted: UnroutedRole[] = [];

	// Rule a: `main` is never defaulted here; it is the operator's choice.
	if (main === null) {
		unrouted.push({ role: "main", reason: "operator choice; not defaulted" });
	}

	const autoCandidates: Candidate[] = [];
	const meteredCandidates: Candidate[] = [];
	for (const conn of inventory.connections) {
		if (isAutoEligible(conn, mainFacts)) {
			for (const model of conn.models) autoCandidates.push(toCandidate(conn, model));
		} else if (isMeteredProposalCandidate(conn, mainFacts)) {
			for (const model of conn.models) meteredCandidates.push(toCandidate(conn, model));
		}
	}

	// Rule d: collapse each single-model endpoint to one shared model before picking any role.
	const singleModelWinners = electSingleModelEndpointWinners(autoCandidates, mainFacts);
	const collapsedAuto = applySingleModelCollapse(autoCandidates, singleModelWinners);

	const pickFrom = (pool: ReadonlyArray<Candidate>, want: RoleWant): Candidate | null => {
		if (pool.length === 0) return null;
		return [...pool].sort((a, b) => compareCandidatesForWant(a, b, want, mainFacts))[0] ?? null;
	};

	// Side group (`side`, wants `fast` -> `small`).
	const chatPool = collapsedAuto.filter((c) => c.conn.chatEligible && c.model.verbs.includes("chat"));
	const sideChoice = pickFrom(chatPool, "fast");
	if (sideChoice !== null) {
		routes.side = entryFor(targetOf(sideChoice));
		reasons.side = buildRoleReason("side", "fast", sideChoice, mainFacts);
	} else {
		unrouted.push({ role: "side", reason: "no available chat-capable model in auto-eligible connections" });
	}

	// Vision (`images: true`): inherits `side` when `side` already supports images; otherwise pick a vision-capable model
	// without causing swaps on a single-model endpoint.
	if (sideChoice === null || !sideChoice.model.images) {
		const visionPool = chatPool.filter((c) => c.model.images);
		const visionChoice = pickFrom(visionPool, "fast");
		if (visionChoice !== null) {
			routes.vision = entryFor(targetOf(visionChoice));
			reasons.vision = `vision-capable model (${buildRoleReason("vision", "fast", visionChoice, mainFacts)})`;
		} else {
			const meteredVisionPool = meteredCandidates.filter(
				(c) => c.conn.chatEligible && c.model.verbs.includes("chat") && c.model.images,
			);
			const meteredVision = pickFrom(meteredVisionPool, "fast");
			if (meteredVision !== null) {
				proposals.push({
					role: "vision",
					target: targetOf(meteredVision),
					reason: `metered provider ${meteredVision.conn.id} supports image input`,
				});
				unrouted.push({
					role: "vision",
					reason: `only metered provider ${meteredVision.conn.id} supports image input; proposed for confirmation`,
				});
			} else {
				unrouted.push({ role: "vision", reason: "no available model supports image input" });
			}
		}
	}

	// Agent tiers: `agents.fast`, `agents.balanced`, `agents.deep`.
	const agentPool = collapsedAuto.filter((c) => c.conn.agentEligible && c.model.verbs.includes("chat") && c.model.tools);
	const agentGroupChoices: Partial<Record<RoleWant, Candidate>> = {};
	for (const want of ["fast", "balanced", "deep"] as const) {
		const key = `agents.${want}`;
		const choice = pickFrom(agentPool, want);
		if (choice !== null) {
			agentGroupChoices[want] = choice;
			routes[key] = entryFor(targetOf(choice));
			reasons[key] = buildRoleReason(key, want, choice, mainFacts);
		} else {
			unrouted.push({ role: key, reason: "no available tool-capable model in auto-eligible connections" });
		}
	}

	// Rule f: with a second flat-rate provider, verification-class agents default to a lineage other than the builder's.
	// A metered provider yields a proposal, never an entry.
	const builderChoice = agentGroupChoices.balanced ?? null;
	const builderConnId = builderChoice?.conn.id ?? mainFacts.conn?.id ?? null;
	const builderLineage = builderChoice?.model.lineage ?? mainFacts.lineage;
	if (builderLineage !== "unknown") {
		const verificationAgents = [...(inventory.agents ?? DEFAULT_VERIFICATION_AGENTS)]
			.filter((agent) => agent.capabilityClass === "verification")
			.sort((a, b) => a.id.localeCompare(b.id));

		const flatRateIndependent = agentPool.filter(
			(c) =>
				c.conn.pricing === "flat-rate" &&
				c.conn.id !== builderConnId &&
				c.model.lineage !== "unknown" &&
				c.model.lineage !== builderLineage,
		);
		const meteredIndependent = meteredCandidates.filter(
			(c) =>
				c.conn.agentEligible &&
				c.model.verbs.includes("chat") &&
				c.model.tools &&
				c.conn.id !== builderConnId &&
				c.model.lineage !== "unknown" &&
				c.model.lineage !== builderLineage,
		);

		for (const agent of verificationAgents) {
			const inherited = agentGroupChoices[agent.wants] ?? null;
			if (inherited !== null && inherited.model.lineage !== "unknown" && inherited.model.lineage !== builderLineage) {
				// Inherited group route already gives this verification agent an independent lineage.
				continue;
			}
			const flatPick = pickFrom(flatRateIndependent, agent.wants);
			if (flatPick !== null) {
				routes[agent.id] = entryFor(targetOf(flatPick));
				reasons[agent.id] =
					`independent lineage (${flatPick.model.lineage} vs builder ${builderLineage}) on flat-rate provider ${flatPick.conn.id}`;
				continue;
			}
			const meteredPick = pickFrom(meteredIndependent, agent.wants);
			if (meteredPick !== null) {
				proposals.push({
					role: agent.id,
					target: targetOf(meteredPick),
					reason: `metered provider ${meteredPick.conn.id} offers independent lineage (${meteredPick.model.lineage} vs builder ${builderLineage}) for verification`,
				});
			}
		}
	}

	// Rule g: `decide` and `embed` default to a connection whose runtime implements the verb, else stay unrouted.
	for (const verb of ["decide", "embed"] as const) {
		const autoPick = pickVerbCandidate(inventory.connections, verb, mainFacts, (conn) => isAutoEligible(conn, mainFacts));
		if (autoPick !== null) {
			routes[verb] = entryFor(autoPick.target);
			reasons[verb] = `connection ${autoPick.conn.id} (${autoPick.conn.runtimeId}) implements ${verb}`;
			continue;
		}
		const meteredPick = pickVerbCandidate(inventory.connections, verb, mainFacts, (conn) =>
			isMeteredProposalCandidate(conn, mainFacts),
		);
		if (meteredPick !== null) {
			proposals.push({
				role: verb,
				target: meteredPick.target,
				reason: `metered connection ${meteredPick.conn.id} (${meteredPick.conn.runtimeId}) implements ${verb}`,
			});
			unrouted.push({
				role: verb,
				reason: `only metered connection ${meteredPick.conn.id} implements ${verb}; proposed for confirmation`,
			});
		} else {
			unrouted.push({ role: verb, reason: `no configured connection implements ${verb}` });
		}
	}

	return {
		table: { routes, tasks: {} },
		reasons,
		proposals,
		unrouted,
	};
}

/** Warning raised when concurrent roles route to different models on one single-model endpoint. */
export interface SingleModelSwapWarning {
	readonly endpoint: string;
	readonly routes: ReadonlyArray<{ readonly role: string; readonly target: RouteTarget }>;
	readonly message: string;
}

/**
 * Detect concurrent roles routed to different models on the same single-model endpoint (each call would swap).
 * Pure: consumes resolved `(role, target)` pairs and the current `RouteInventory`.
 */
export function findSingleModelSwapWarnings(
	resolvedRoles: ReadonlyArray<{ readonly role: string; readonly target: RouteTarget }>,
	inventory: RouteInventory,
): SingleModelSwapWarning[] {
	const modelIndex = new Map<string, RouteInventoryModel>();
	const connSingleEndpoint = new Map<string, string>();
	for (const conn of inventory.connections) {
		for (const model of conn.models) {
			modelIndex.set(`${conn.id}\0${model.id}`, model);
			if (model.singleModelEndpoint && model.endpoint !== null && !connSingleEndpoint.has(conn.id)) {
				connSingleEndpoint.set(conn.id, model.endpoint);
			}
		}
	}

	const byEndpoint = new Map<string, Array<{ role: string; target: RouteTarget }>>();
	for (const item of resolvedRoles) {
		const model =
			item.target.model !== null ? modelIndex.get(`${item.target.connection}\0${item.target.model}`) : undefined;
		const endpoint =
			model?.singleModelEndpoint && model.endpoint !== null
				? model.endpoint
				: model === undefined
					? (connSingleEndpoint.get(item.target.connection) ?? null)
					: null;
		if (endpoint === null) continue;
		const list = byEndpoint.get(endpoint) ?? [];
		list.push({ role: item.role, target: item.target });
		byEndpoint.set(endpoint, list);
	}

	const warnings: SingleModelSwapWarning[] = [];
	for (const [endpoint, entries] of [...byEndpoint.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		const distinctModels = new Set(entries.map((entry) => entry.target.model ?? `${entry.target.connection}/default`));
		if (distinctModels.size < 2) continue;
		const sorted = [...entries].sort((a, b) => a.role.localeCompare(b.role));
		const pairs = sorted.map((entry) => `${entry.role}=${formatRouteTarget(entry.target)}`).join(", ");
		warnings.push({
			endpoint,
			routes: sorted,
			message: `Single-model endpoint ${endpoint} is shared by concurrent roles with different models (${pairs}); each call will swap`,
		});
	}
	return warnings;
}

// ---------------------------------------------------------------------------
// Metered proposal decline state (`<state>/route-proposal-declines.json`)
// ---------------------------------------------------------------------------

const ROUTE_PROPOSAL_DECLINES_VERSION = 1;
const ROUTE_PROPOSAL_DECLINES_FILE = "route-proposal-declines.json";

interface DeclinedProposalStore {
	version: 1;
	/** Map from `<role>\0<target>` key to ISO timestamp when the operator declined it. */
	declined: Record<string, string>;
}

function proposalDeclineKey(role: string, target: RouteTarget): string {
	return `${role}\0${formatRouteTarget({ connection: target.connection, model: target.model, thinkingLevel: null })}`;
}

export function routeProposalDeclinesPath(stateDir = pancodeStatePath()): string {
	return join(stateDir, ROUTE_PROPOSAL_DECLINES_FILE);
}

/** Read the persisted set of declined metered route proposals without creating the state dir. */
export function readDeclinedRouteProposals(stateDir = pancodeStatePath()): ReadonlySet<string> {
	const file = routeProposalDeclinesPath(stateDir);
	if (!existsSync(file)) return new Set();
	try {
		const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DeclinedProposalStore>;
		if (raw?.version !== ROUTE_PROPOSAL_DECLINES_VERSION || typeof raw.declined !== "object" || raw.declined === null) {
			return new Set();
		}
		return new Set(Object.keys(raw.declined));
	} catch {
		// Corrupted or unreadable decline state degrades safely to no declines.
		return new Set();
	}
}

export function isRouteProposalDeclined(role: string, target: RouteTarget, stateDir = pancodeStatePath()): boolean {
	return readDeclinedRouteProposals(stateDir).has(proposalDeclineKey(role, target));
}

/** Record an operator's "no" for a metered `(role, target)` proposal so attended surfaces do not ask again. */
export function recordDeclinedRouteProposal(
	role: string,
	target: RouteTarget,
	options: { stateDir?: string; nowIso?: string } = {},
): void {
	const stateDir = options.stateDir ?? pancodeStateDir();
	const file = routeProposalDeclinesPath(stateDir);
	const existing: Record<string, string> = {};
	if (existsSync(file)) {
		try {
			const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DeclinedProposalStore>;
			if (raw?.version === ROUTE_PROPOSAL_DECLINES_VERSION && typeof raw.declined === "object" && raw.declined !== null) {
				for (const [key, value] of Object.entries(raw.declined)) {
					if (typeof value === "string") existing[key] = value;
				}
			}
		} catch {
			// Start fresh if the existing file is unreadable.
		}
	}
	existing[proposalDeclineKey(role, target)] = options.nowIso ?? new Date().toISOString();
	const payload: DeclinedProposalStore = { version: ROUTE_PROPOSAL_DECLINES_VERSION, declined: existing };
	safeResourceWrite(file, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

/** Filter metered proposals to those not already declined by the operator. */
export function pendingMeteredProposals(
	proposals: ReadonlyArray<RouteProposal>,
	stateDir = pancodeStatePath(),
): RouteProposal[] {
	const declined = readDeclinedRouteProposals(stateDir);
	return proposals.filter((proposal) => !declined.has(proposalDeclineKey(proposal.role, proposal.target)));
}

// ---------------------------------------------------------------------------
// Live/cached inventory builder (never triggers network probes or model loads)
// ---------------------------------------------------------------------------

const SINGLE_MODEL_RUNTIMES: ReadonlySet<string> = new Set([
	"lmstudio",
	"llamacpp",
	"llamacpp-anthropic",
	"ollama",
	"lemonade",
	"lemonade-openai",
	"lemonade-anthropic",
]);

const SUBSCRIPTION_LINE_TO_TIER: Readonly<Record<string, ModelTier>> = {
	haiku: "small",
	luna: "small",
	mini: "small",
	nano: "small",
	hydrogen: "small",
	flash: "small",
	sonnet: "standard",
	terra: "standard",
	codex: "standard",
	argon: "standard",
	pro: "standard",
	opus: "frontier",
	fable: "frontier",
	sol: "frontier",
	astra: "frontier",
	carbon: "frontier",
	neon: "frontier",
};

function isLocalOrPrivateEndpoint(endpoint: string): boolean {
	try {
		const { hostname } = new URL(endpoint);
		const lower = hostname.toLowerCase();
		if (lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]") return true;
		if (lower.endsWith(".local") || lower.endsWith(".internal") || lower.endsWith(".lan") || lower.endsWith(".ts.net"))
			return true;
		if (!lower.includes(".") && !lower.includes(":")) return true;
		const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(lower);
		if (ipv4) {
			const a = Number(ipv4[1]);
			const b = Number(ipv4[2]);
			if (a === 10 || a === 127) return true;
			if (a === 172 && b >= 16 && b <= 31) return true;
			if (a === 192 && b === 168) return true;
			if (a === 100 && b >= 64 && b <= 127) return true;
		}
		return false;
	} catch {
		return false;
	}
}

function defaultSubscriptionTierForVendor(vendor: SubscriptionVendor): string {
	return vendor === "codex" ? "plus" : "pro";
}

function connectionPricingKind(
	connection: ConnectionDescriptor,
	runtime: RuntimeDescriptor | null,
	fundingDefinitions: Readonly<FundingDefinitions> | undefined,
	sampleModelId: string | undefined,
): RoutePricingKind {
	if (runtime?.tier === "local-native") return "flat-rate";
	if (
		isSubscriptionFundedRoute({
			runtime: runtime ?? connection.runtime,
			...(fundingDefinitions !== undefined ? { definitions: fundingDefinitions } : {}),
			...(connection.funding !== undefined ? { binding: connection.funding } : {}),
		})
	) {
		return "flat-rate";
	}
	if (
		isLocalFundedRoute({
			runtime: runtime ?? connection.runtime,
			...(fundingDefinitions !== undefined ? { definitions: fundingDefinitions } : {}),
			...(connection.funding !== undefined ? { binding: connection.funding } : {}),
		})
	) {
		return "flat-rate";
	}
	if (connection.pricing === "free") return "flat-rate";
	if (runtime !== null) {
		const effective = resolveEffectivePricing(connection, runtime, sampleModelId ?? connection.defaultModel ?? "");
		if (effective.pricedBy === "free") return "flat-rate";
		if (effective.pricedBy === "connection-rates" || effective.pricedBy === "catalog") return "metered";
		if (runtime.reportsCallCost === true || runtime.tier === "cloud") return "metered";
		if (runtime.tier === "protocol") return "flat-rate";
	}
	return "metered";
}

function runtimeVerbs(runtime: RuntimeDescriptor | null): RoleVerb[] {
	if (runtime === null) return [];
	const verbs: RoleVerb[] = [];
	if (runtime.defaultCapabilities.chat !== false) verbs.push("chat");
	if (runtime.decide !== undefined || runtime.defaultCapabilities.decisions === true) verbs.push("decide");
	if (runtime.embed !== undefined || runtime.defaultCapabilities.embeddings === true) verbs.push("embed");
	return verbs;
}

export interface BuildRouteInventoryInput {
	readonly connections: ReadonlyArray<ConnectionDescriptor>;
	/** Live/cached connection statuses from the providers domain, when available. */
	readonly statuses?: ReadonlyArray<ConnectionStatus>;
	/** Runtime lookup; defaults to the global runtime registry. */
	readonly runtimeFor?: (runtimeId: string) => RuntimeDescriptor | null;
	/** Operator funding pool definitions (`settings.funding`). */
	readonly fundingDefinitions?: Readonly<FundingDefinitions>;
	/** Operator per-model tier overrides (`settings.models`). */
	readonly modelTierOverrides?: Readonly<Record<string, { readonly tier?: ModelTier }>>;
	/** Known agents (including custom verification agents); defaults to shipped verification builtins when omitted. */
	readonly agents?: ReadonlyArray<RouteInventoryAgent>;
	/** Override auth availability check (for tests). */
	readonly authAvailable?: (connection: ConnectionDescriptor, runtime: RuntimeDescriptor) => boolean;
	/** Override cache directory for reading connection model snapshots (for tests). */
	readonly cacheDir?: string;
}

/**
 * Assemble a `RouteInventory` from configured connections, the connection model cache, and last-known probe statuses.
 * Never performs network I/O or loads a model.
 */
export function buildRouteInventory(input: BuildRouteInventoryInput): RouteInventory {
	const registry = input.runtimeFor ? null : getRuntimeRegistry();
	const runtimeFor = input.runtimeFor ?? ((id: string) => registry?.get(id) ?? null);
	const statusById = new Map<string, ConnectionStatus>();
	for (const status of input.statuses ?? []) statusById.set(status.connection.id, status);
	let lazyAuth: ReturnType<typeof openAuthStorage> | null = null;
	const checkAuth = (connection: ConnectionDescriptor, runtime: RuntimeDescriptor): boolean => {
		if (input.authAvailable) return input.authAvailable(connection, runtime);
		if (!connectionRequiresAuth(connection, runtime)) return true;
		lazyAuth ??= openAuthStorage();
		return lazyAuth.statusForConnection(resolveAuthConnection(connection, runtime), { includeFallback: false }).available;
	};

	const connections: RouteInventoryConnection[] = [];
	for (const connection of input.connections) {
		const runtime = runtimeFor(connection.runtime);
		const status = statusById.get(connection.id);
		const available =
			status !== undefined
				? status.available && status.health.status !== "down"
				: runtime !== null && checkAuth(connection, runtime);
		const vendor = runtime !== null ? subscriptionVendorForRuntime(runtime.id) : null;
		const fleetWorkersOnly = vendor !== null && servesFleetWorkersOnly(vendor);
		const chatEligible = runtime !== null && isOrchestratorEligibleRuntime(runtime) && !fleetWorkersOnly;
		const agentEligible = runtime !== null && isFleetDefaultEligibleRuntime(runtime) && !fleetWorkersOnly;
		const connVerbs = runtimeVerbs(runtime);
		const snapshot = readConnectionModelSnapshot(
			connection,
			input.cacheDir !== undefined ? { cacheDir: input.cacheDir } : {},
		);

		const modelIdSet = new Set<string>();
		const addIds = (ids: ReadonlyArray<string> | undefined): void => {
			if (!ids) return;
			for (const id of ids) {
				const trimmed = id.trim();
				if (trimmed.length > 0) modelIdSet.add(trimmed);
			}
		};
		if (status !== undefined && status.discoveredModels.length > 0) addIds(status.discoveredModels);
		else if (snapshot !== null && snapshot.models.length > 0) addIds(snapshot.models);
		addIds(connection.wireModels);
		if (connection.defaultModel) addIds([connection.defaultModel]);
		if (modelIdSet.size === 0 && vendor !== null) {
			addIds(listTierModels(vendor, defaultSubscriptionTierForVendor(vendor)).map((entry) => entry.id));
		}
		if (modelIdSet.size === 0 && runtime !== null) {
			addIds(runtime.knownModels);
			if (modelIdSet.size === 0) addIds(listCatalogModelsForRuntime(runtime.id).map((model) => model.id));
		}

		const modelIds = [...modelIdSet];
		const pricing = connectionPricingKind(connection, runtime, input.fundingDefinitions, modelIds[0]);
		const baseEndpoint = canonicalEndpointKey(connection);
		const models: RouteInventoryModel[] = [];

		for (const modelId of modelIds) {
			const catalogModel = runtime !== null ? getCatalogModelForRuntime(runtime.id, modelId) : undefined;
			const baseCaps =
				runtime !== null ? capabilitiesFromCatalogModel(runtime.defaultCapabilities, catalogModel, runtime.id) : null;
			const probeCaps = status?.probeModelCapabilities?.[modelId] ?? snapshot?.modelCapabilities?.[modelId] ?? null;
			const caps =
				baseCaps !== null ? mergeCapabilities(baseCaps, null, probeCaps, connection.capabilities ?? null) : null;

			const verbs: RoleVerb[] = [];
			const supportsChat =
				caps !== null
					? caps.chat !== false && offeredAsChatModel(modelId, caps)
					: connVerbs.includes("chat") && offeredAsChatModel(modelId);
			if (supportsChat && connVerbs.includes("chat")) verbs.push("chat");
			// Rule g: a model only advertises `decide` or `embed` when its connection's runtime implements that verb.
			if (connVerbs.includes("decide")) verbs.push("decide");
			if (connVerbs.includes("embed") && (caps?.embeddings === true || !supportsChat)) {
				verbs.push("embed");
			}

			const modelEndpoint =
				status?.discoveredModelEndpoints?.[modelId] ?? snapshot?.modelEndpoints?.[modelId] ?? baseEndpoint;
			const modelState = status?.discoveredModelStates?.[modelId];
			const residency: RouteModelResidency =
				modelState?.state === "loaded" ? "loaded" : modelState?.state === "unloaded" ? "unloaded" : "unknown";
			const controlRuntime = caps?.thinkingControlRuntime;
			const singleModelEndpoint =
				(runtime !== null && SINGLE_MODEL_RUNTIMES.has(runtime.id)) ||
				controlRuntime === "lmstudio" ||
				controlRuntime === "llamacpp" ||
				controlRuntime === "flm" ||
				modelState !== undefined ||
				(runtime?.id === "litellm" &&
					modelEndpoint !== null &&
					modelEndpoint !== baseEndpoint &&
					isLocalOrPrivateEndpoint(modelEndpoint));

			const inferred = inferSubscriptionLineAndRank(modelId);
			const overrideTier = input.modelTierOverrides?.[modelId]?.tier;
			const lineupTier = inferred.line !== null ? SUBSCRIPTION_LINE_TO_TIER[inferred.line] : undefined;
			const tier: ModelTier =
				overrideTier ??
				lineupTier ??
				defaultModelTier({
					modelId,
					contextWindow: caps?.contextWindow ?? 0,
					...(runtime?.tier !== undefined ? { runtimeTier: runtime.tier } : {}),
					inCatalog: catalogModel !== undefined,
				});

			const images = acceptsImageInput({
				vision: caps?.vision,
				modelInput: catalogModel?.input,
				runtimeId: runtime?.id ?? connection.runtime,
			});

			models.push({
				id: modelId,
				tier,
				lineage: modelLineage(modelId),
				verbs,
				tools: supportsChat && (caps?.tools ?? true),
				images: supportsChat && images,
				endpoint: modelEndpoint,
				singleModelEndpoint,
				residency,
				parameterHintB: parseModelParameterHintB(modelId),
				contextWindow: caps?.contextWindow ?? null,
				subscriptionLine: inferred.line,
				subscriptionRank: inferred.rank,
			});
		}

		connections.push({
			id: connection.id,
			runtimeId: connection.runtime,
			runtimeTier: runtime?.tier ?? "unknown",
			pricing,
			chatEligible,
			agentEligible,
			available,
			subscriptionVendor: vendor,
			verbs: connVerbs,
			models,
		});
	}

	return {
		connections,
		...(input.agents !== undefined ? { agents: input.agents } : {}),
	};
}

/**
 * Build a `RouteUnusable` predicate from a `RouteInventory` so `resolveRoute`/`routeOf` enforces connection
 * availability, runtime verbs, tools, image input and chat/agent eligibility consistently across doctor, Panos and TUI.
 */
export function routeUnusableForInventory(inventory: RouteInventory): RouteUnusable {
	const byId = new Map<string, RouteInventoryConnection>();
	for (const conn of inventory.connections) byId.set(conn.id, conn);
	return (target: RouteTarget, role: RoleSpec): string | null => {
		const conn = byId.get(target.connection);
		if (conn === undefined) return `connection ${target.connection} is not configured`;
		if (!conn.available) return `connection ${target.connection} is unavailable`;
		if (role.verbs.length > 0 && !role.verbs.some((verb) => conn.verbs.includes(verb))) {
			return `connection ${target.connection} (${conn.runtimeId}) does not implement ${role.verbs.join(" or ")}`;
		}
		if (role.group === "side" && role.verbs.every((verb) => verb === "chat") && !conn.chatEligible) {
			return `connection ${target.connection} cannot serve side role ${role.id}`;
		}
		if (role.group === "agents" && !conn.agentEligible) {
			return `connection ${target.connection} cannot serve agent ${role.id}`;
		}
		if (target.model !== null) {
			const model = conn.models.find((entry) => entry.id === target.model);
			if (model !== undefined) {
				if (role.verbs.length > 0 && !role.verbs.some((verb) => model.verbs.includes(verb))) {
					return `model ${model.id} does not support ${role.verbs.join(" or ")}`;
				}
				if (role.tools && !model.tools) return `model ${model.id} does not support tools`;
				if (role.images && !model.images) return `model ${model.id} does not support image input`;
			}
		}
		return null;
	};
}

export interface PlanRoutesOptions {
	/** Effective settings view (connections, routes, routeSets, optional funding and model tier overrides). */
	readonly settings: RouteSettingsView & {
		readonly connections: ReadonlyArray<ConnectionDescriptor>;
		readonly funding?: Readonly<FundingDefinitions>;
		readonly models?: Readonly<Record<string, { readonly tier?: ModelTier }>>;
	};
	/** Explicit main route override; defaults to `mainRoute(settings)`. */
	readonly main?: RouteTarget | null;
	/** Live/cached provider statuses when running inside a booted session. */
	readonly statuses?: ReadonlyArray<ConnectionStatus>;
	/** Runtime lookup; defaults to the global runtime registry. */
	readonly runtimeFor?: (runtimeId: string) => RuntimeDescriptor | null;
	/** Known agents; defaults to shipped verification builtins when omitted. */
	readonly agents?: ReadonlyArray<RouteInventoryAgent>;
	/** Override auth availability check (for tests). */
	readonly authAvailable?: (connection: ConnectionDescriptor, runtime: RuntimeDescriptor) => boolean;
	/** Override cache directory (for tests). */
	readonly cacheDir?: string;
	/** Override state directory for checking declined metered proposals (for tests). */
	readonly stateDir?: string;
}

export interface RoutePlan extends DefaultRoutesResult {
	readonly main: RouteTarget | null;
	readonly inventory: RouteInventory;
	/** Metered proposals that the operator has not previously declined. */
	readonly pendingProposals: ReadonlyArray<RouteProposal>;
}

/**
 * Compute the complete route plan from settings, connection model cache and last probes:
 * the defaults table with reasons, metered proposals (and un-declined pending subset), unrouted roles with why,
 * and the underlying `RouteInventory`.
 */
export function planRoutes(options: PlanRoutesOptions): RoutePlan {
	const inventory = buildRouteInventory({
		connections: options.settings.connections,
		...(options.statuses !== undefined ? { statuses: options.statuses } : {}),
		...(options.runtimeFor !== undefined ? { runtimeFor: options.runtimeFor } : {}),
		...(options.settings.funding !== undefined ? { fundingDefinitions: options.settings.funding } : {}),
		...(options.settings.models !== undefined ? { modelTierOverrides: options.settings.models } : {}),
		...(options.agents !== undefined ? { agents: options.agents } : {}),
		...(options.authAvailable !== undefined ? { authAvailable: options.authAvailable } : {}),
		...(options.cacheDir !== undefined ? { cacheDir: options.cacheDir } : {}),
	});
	const resolvedMain = options.main !== undefined ? options.main : mainRoute(options.settings);
	const result = defaultRoutes(inventory, resolvedMain);
	const pendingProposals = pendingMeteredProposals(result.proposals, options.stateDir);
	return {
		...result,
		main: resolvedMain,
		inventory,
		pendingProposals,
	};
}

export interface MeteredProposalPromptOptions {
	/** True for interactive attended surfaces; headless skips asking and applies nothing. */
	readonly attended: boolean;
	/** Ask the operator yes/no for one metered `(role, target)` proposal. */
	readonly confirm?: (proposal: RouteProposal) => Promise<boolean>;
	/** Options forwarded to `setRoute("user", ...)` on approval. */
	readonly setRouteOptions?: SetRouteOptions;
	/** Override state dir for reading/recording declined proposals (for tests). */
	readonly stateDir?: string;
}

export interface MeteredProposalOutcome {
	readonly applied: ReadonlyArray<RouteProposal>;
	readonly declined: ReadonlyArray<RouteProposal>;
	readonly skipped: ReadonlyArray<RouteProposal>;
}

/**
 * Step 3 coordinator for metered cross-provider proposals.
 * Attended surfaces ask once per `(role, target)`: yes writes the entry to user `routes` through `setRoute`;
 * no is persisted in `route-proposal-declines.json` under the state root. Headless never asks and never applies.
 */
export async function resolveMeteredProposals(
	proposals: ReadonlyArray<RouteProposal>,
	options: MeteredProposalPromptOptions,
): Promise<MeteredProposalOutcome> {
	if (!options.attended || !options.confirm) {
		return { applied: [], declined: [], skipped: [...proposals] };
	}
	const pending = pendingMeteredProposals(proposals, options.stateDir);
	const pendingSet = new Set(pending);
	const skipped = proposals.filter((proposal) => !pendingSet.has(proposal));
	const applied: RouteProposal[] = [];
	const declined: RouteProposal[] = [];
	for (const proposal of pending) {
		const accepted = await options.confirm(proposal);
		if (accepted) {
			setRoute("user", proposal.role, entryFor(proposal.target), options.setRouteOptions);
			applied.push(proposal);
		} else {
			recordDeclinedRouteProposal(
				proposal.role,
				proposal.target,
				options.stateDir !== undefined ? { stateDir: options.stateDir } : {},
			);
			declined.push(proposal);
		}
	}
	return { applied, declined, skipped };
}
