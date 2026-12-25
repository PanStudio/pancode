// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Shared route row view model and snapshot builder for TUI `/routes`, CLI `pancode routes`, ACP, and GUI. */

import { type DataClassFact, type DataDeclaration, dataClassOf } from "./data-class.js";
import {
	formatRouteEntry,
	mainRoute,
	type RouteSettingsView,
	type RouteUnusable,
	routeLayersOf,
	routeOf,
	targetWithDefaultModel,
} from "./route-layers.js";
import {
	agentRole,
	explainRoute,
	formatRouteTarget,
	MAIN_ROLE,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RoleSpec,
	type RoleVerb,
	type RoleWant,
	type RouteEntry,
	type RouteOrder,
	type RouteOrigin,
	type RouteResolution,
	type RouteScope,
	type RouteTable,
	type RouteTarget,
	SIDE_ROLES,
} from "./routes.js";

export type RouteProbeState = "resident" | "cold" | "cooling" | "quota" | "unavailable";

export interface RouteRowOrigin {
	readonly scope: RouteScope;
	readonly key: string;
	readonly set?: string;
}

export interface RouteRow {
	readonly role: string;
	readonly group: RoleSpec["group"];
	readonly wants: RoleWant;
	readonly status: RouteResolution["status"];
	readonly target: RouteTarget | null;
	readonly targetText: string;
	readonly dataClass?: DataClassFact;
	readonly origin: RouteRowOrigin | null;
	readonly originText: string;
	readonly fallbacks: string[];
	readonly hosts: string[];
	readonly placedBy: RouteRowOrigin | null;
	readonly order: RouteOrder;
	readonly state: RouteProbeState | null;
	readonly explanation: string[];
}

export interface RouteAgentDescriptor {
	readonly id: string;
	readonly wants: RoleWant;
}

export interface RouteProbeConnection {
	readonly id: string;
	readonly available?: boolean;
	readonly healthStatus?: string;
	readonly modelStates?: Readonly<Record<string, { readonly state?: string }>> | null;
	readonly models?: ReadonlyArray<string>;
	readonly modelsSource?: "probe" | "cache" | "runtime" | "none";
}

export interface RouteProbeBreaker {
	readonly connectionId: string;
	readonly wireModelId?: string;
	readonly state: string;
}

export interface RouteProbeSnapshot {
	/** Whether a fresh quota reading says the account refuses this route now. */
	readonly quotaDenied?: (connectionId: string, model: string) => boolean;
	readonly connections?: ReadonlyArray<RouteProbeConnection>;
	readonly breakers?: ReadonlyArray<RouteProbeBreaker>;
}

export type MeasureRouteOrder = (
	spec: RoleSpec,
	targets: ReadonlyArray<RouteTarget>,
	hosts: ReadonlyArray<string>,
) => { targets: ReadonlyArray<RouteTarget>; reasons: ReadonlyArray<string> };

export type LiveRouteOrder = (spec: RoleSpec, resolution: RouteResolution) => RouteResolution;

interface RouteConnectionInfo {
	readonly runtime: string;
	readonly url?: string;
	readonly data?: DataDeclaration;
	readonly runtimeTier?: string;
	readonly wireModels?: ReadonlyArray<string>;
	readonly defaultModel?: string | null;
}

export interface BuildRouteRowsOptions {
	readonly agents?: ReadonlyArray<RouteAgentDescriptor>;
	readonly probes?: RouteProbeSnapshot;
	readonly unusable?: RouteUnusable;
	readonly orderMeasured?: MeasureRouteOrder;
	readonly orderLive?: LiveRouteOrder;
	/** Lookup for connection metadata and runtime tier so core computes data class without importing a domain (#50). */
	readonly connectionFor?: (connectionId: string) => RouteConnectionInfo | null | undefined;
	/** Optional wire-id canonicalizer matching dispatch when live probes are absent. */
	readonly canonicalizeModel?: (connectionId: string, model: string) => string;
}

export interface RouteTableSnapshot {
	readonly activeSet: string | null;
	readonly routeSets: string[];
	readonly hasSessionRoute: boolean;
	readonly rows: RouteRow[];
}

const WANT_RANK: Readonly<Record<RoleWant, number>> = Object.fromEntries(
	ROLE_WANTS.map((want, index) => [want, index]),
) as Readonly<Record<RoleWant, number>>;

const COOLING_STATES = new Set(["open", "half-open", "probing", "cooling"]);

function toRowOrigin(origin: RouteOrigin | null | undefined): RouteRowOrigin | null {
	return origin
		? { scope: origin.scope, key: origin.key, ...(origin.set !== undefined ? { set: origin.set } : {}) }
		: null;
}

function probeStateFor(target: RouteTarget | null, probes?: RouteProbeSnapshot): RouteProbeState | null {
	if (target === null || probes === undefined) return null;
	const conn = probes.connections?.find((item) => item.id === target.connection);
	if (conn?.available === false || conn?.healthStatus === "down") return "unavailable";
	if (target.model !== null && probes.quotaDenied?.(target.connection, target.model)) return "quota";
	const cooling = probes.breakers?.some(
		(b) =>
			b.connectionId === target.connection &&
			(b.wireModelId === undefined || target.model === null || b.wireModelId === target.model) &&
			COOLING_STATES.has(b.state),
	);
	if (cooling) return "cooling";
	const ms = target.model !== null ? conn?.modelStates?.[target.model]?.state : undefined;
	if (ms === "loaded" || ms === "resident") return "resident";
	if (ms === "unloaded" || ms === "loading" || ms === "cold") return "cold";
	if (ms === "failed" || ms === "unavailable") return "unavailable";
	return null;
}

/** Every role to resolve: main, every side role, the three agent groups, known agents, and explicit agent keys. */
export function collectAllRouteRoles(
	settings: RouteSettingsView,
	agents?: ReadonlyArray<RouteAgentDescriptor>,
	extraTable?: RouteTable,
): RoleSpec[] {
	const byId = new Map<string, RoleSpec>();
	for (const agent of agents ?? []) {
		const id = agent.id.trim();
		if (id && !RESERVED_ROUTE_NAMES.has(id)) byId.set(id, agentRole(id, agent.wants));
	}
	const tables = [
		...routeLayersOf(settings).flatMap((layer) => (layer.set ? [layer.table, layer.set.table] : [layer.table])),
		...(extraTable ? [extraTable] : []),
	];
	for (const table of tables) {
		for (const key of Object.keys(table.routes)) {
			if (!RESERVED_ROUTE_NAMES.has(key) && !byId.has(key)) byId.set(key, agentRole(key, "balanced"));
		}
	}
	return [
		MAIN_ROLE,
		...SIDE_ROLES,
		...ROLE_WANTS.map((want) => agentRole(`agents.${want}`, want)),
		...[...byId.values()].sort((a, b) => a.id.localeCompare(b.id)),
	];
}

function collectRouteRoles(settings: RouteSettingsView, agents?: ReadonlyArray<RouteAgentDescriptor>): RoleSpec[] {
	const all = collectAllRouteRoles(settings, agents);
	const namedAgents = all
		.filter((spec) => spec.group === "agents" && !RESERVED_ROUTE_NAMES.has(spec.id))
		.sort((a, b) => WANT_RANK[a.wants] - WANT_RANK[b.wants] || a.id.localeCompare(b.id));
	// With no agent known, keep one row per latency class: a single `agents` row would only ever show the balanced route.
	if (namedAgents.length > 0) return [...all.filter((spec) => spec.group !== "agents"), ...namedAgents];
	return all;
}

/** The Setup (a named route set) in use, by what it decides rather than by who names it. */
export interface SetupInUse {
	/** Null when a level names a Setup that decides no row. */
	readonly name: string | null;
	/** True when another level or a pin decides some rows instead. */
	readonly changed: boolean;
}

/**
 * A Setup is in use only when it decides at least one row; the narrowest one that does is named. Rows the computed
 * defaults fill are no change to it, since nobody chose them.
 */
export function setupInUse(settings: RouteSettingsView, rows: ReadonlyArray<RouteRow>): SetupInUse | null {
	const layers = routeLayersOf(settings).filter((layer) => layer.set !== undefined);
	if (layers.length === 0) return null;
	const name =
		layers.find((layer) => rows.some((row) => row.origin?.scope === layer.scope && row.origin.set === layer.set?.name))
			?.set?.name ?? null;
	return {
		name,
		changed: rows.some((row) => row.origin !== null && row.origin.scope !== "default" && row.origin.set !== name),
	};
}

export function setupWords(setup: SetupInUse): string {
	if (setup.name === null) return "custom";
	return setup.changed ? `${setup.name}, changed here` : setup.name;
}

export function findRoleSpec(role: string, agents?: ReadonlyArray<RouteAgentDescriptor>): RoleSpec {
	if (role === "main") return MAIN_ROLE;
	const side = SIDE_ROLES.find((spec) => spec.id === role);
	if (side !== undefined) return side;
	return agentRole(role, agents?.find((item) => item.id === role)?.wants ?? "balanced");
}

export function formatRouteEntryText(entry: RouteEntry): string {
	const value = formatRouteEntry(entry);
	return typeof value === "string" ? value : Array.isArray(value) ? value.join(", ") : JSON.stringify(value);
}

export function formatRowTarget(row: Pick<RouteRow, "targetText" | "fallbacks">): string {
	return row.fallbacks.length > 0 ? `${row.targetText} (+${row.fallbacks.length})` : row.targetText;
}

export function formatRowOrigin(row: Pick<RouteRow, "originText" | "hosts">): string {
	return row.hosts.length > 0 ? `${row.originText} [${row.hosts.join(",")}]` : row.originText;
}

export interface PlanMainInventoryModel {
	readonly id: string;
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly tools: boolean;
}

export interface PlanMainInventoryConnection {
	readonly id: string;
	readonly available: boolean;
	readonly chatEligible: boolean;
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly models: ReadonlyArray<PlanMainInventoryModel>;
}

export interface PlanMainInventory {
	readonly connections: ReadonlyArray<PlanMainInventoryConnection>;
}

/**
 * Infer a `main` target for `planRoutes()` when `routes.main` is unset, picking the first available
 * chat-eligible connection with a selectable model that satisfies `MAIN_ROLE` (`chat` + `tools`).
 */
function inferPlanMain(settings: RouteSettingsView, inventory: PlanMainInventory): RouteTarget | null {
	const existing = mainRoute(settings);
	if (existing !== null) return existing;
	const defaultModelById = new Map(
		settings.connections.map((conn) => [conn.id, conn.defaultModel?.trim() || null] as const),
	);
	for (const conn of inventory.connections) {
		if (!conn.available || !conn.chatEligible || !conn.verbs.includes("chat")) continue;
		const eligible = conn.models.filter((model) => model.verbs.includes("chat") && (!MAIN_ROLE.tools || model.tools));
		if (eligible.length === 0) continue;
		const defaultModel = defaultModelById.get(conn.id) ?? null;
		const chosen =
			defaultModel !== null && eligible.some((model) => model.id === defaultModel)
				? defaultModel
				: (eligible[0]?.id ?? null);
		if (chosen !== null) return { connection: conn.id, model: chosen, thinkingLevel: null };
	}
	return null;
}

/**
 * Plan routes with an explicitly configured `main` kept as-is, or an inferred `main` drawn from the
 * planner's own eligible inventory when `routes.main` is unset.
 */
export function planWithInferredMain<TPlan extends { readonly inventory: PlanMainInventory }>(
	settings: RouteSettingsView,
	buildPlan: (main: RouteTarget | null) => TPlan,
): TPlan {
	const explicit = mainRoute(settings);
	const initial = buildPlan(explicit);
	if (explicit !== null) return initial;
	const inferred = inferPlanMain(settings, initial.inventory);
	return inferred !== null ? buildPlan(inferred) : initial;
}

const MODEL_CANONICAL_SEPARATORS = ["-", ":", ".", "/"] as const;

function uniqueTrimmedModels(ids: ReadonlyArray<string | null | undefined>): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const id of ids) {
		const trimmed = id?.trim() ?? "";
		if (trimmed.length === 0 || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

/** Match dispatch's single-candidate wire-id canonicalization (`canonicalizeWireModelId`). */
export function canonicalizeRouteModelId(
	requested: string,
	rawCandidates: ReadonlyArray<string | null | undefined>,
	rawExactPins: ReadonlyArray<string | null | undefined> = [],
): string {
	const trimmed = requested.trim();
	if (trimmed.length === 0) return requested;
	const candidates = uniqueTrimmedModels(rawCandidates);
	if (candidates.includes(trimmed)) return trimmed;
	// Preserve exact configured pins before alias/prefix expansion against a listing (#66).
	if (uniqueTrimmedModels(rawExactPins).includes(trimmed)) return trimmed;
	const lower = trimmed.toLowerCase();
	const matches = candidates.filter((candidate) => {
		if (candidate.toLowerCase() === lower) return true;
		return MODEL_CANONICAL_SEPARATORS.some((separator) => candidate.startsWith(`${trimmed}${separator}`));
	});
	return matches.length === 1 ? (matches[0] ?? requested) : requested;
}

function canonicalizeRouteModel(
	conn: RouteConnectionInfo,
	probeConn: RouteProbeConnection | undefined,
	requested: string,
): string {
	const live =
		probeConn?.models !== undefined &&
		(probeConn.modelsSource === "probe" || (probeConn.modelsSource === undefined && probeConn.models.length > 0));
	const configured = [...(conn.wireModels ?? []), conn.defaultModel];
	const candidates = live || probeConn?.modelsSource === "cache" ? (probeConn?.models ?? []) : configured;
	return canonicalizeRouteModelId(requested, candidates, configured);
}

export function routeConnectionLookup(
	connections: ReadonlyArray<{
		readonly id: string;
		readonly runtime: string;
		readonly url?: string;
		readonly data?: DataDeclaration;
		readonly wireModels?: ReadonlyArray<string>;
		readonly defaultModel?: string | null;
	}>,
	runtimeTierFor: (runtimeId: string) => string | undefined,
): NonNullable<BuildRouteRowsOptions["connectionFor"]> {
	const byId = new Map(connections.map((c) => [c.id, c]));
	return (connectionId) => {
		const conn = byId.get(connectionId);
		if (conn === undefined) return null;
		const runtimeTier = runtimeTierFor(conn.runtime);
		return {
			runtime: conn.runtime,
			...(conn.url !== undefined ? { url: conn.url } : {}),
			...(conn.data !== undefined ? { data: conn.data } : {}),
			...(runtimeTier !== undefined ? { runtimeTier } : {}),
			...(conn.wireModels !== undefined ? { wireModels: conn.wireModels } : {}),
			...(conn.defaultModel !== undefined ? { defaultModel: conn.defaultModel } : {}),
		};
	};
}

export function routeProbeSnapshot(
	statuses: ReadonlyArray<{
		readonly connection: { readonly id: string };
		readonly available: boolean;
		readonly health: { readonly status: string };
		readonly discoveredModels?: ReadonlyArray<string> | undefined;
		readonly discoveredModelsSource?: "probe" | "cache" | "runtime" | "none" | undefined;
		readonly discoveredModelStates?: Readonly<Record<string, { readonly state?: string }>> | null | undefined;
	}>,
	breakers?: ReadonlyArray<RouteProbeBreaker>,
	quotaDenied?: RouteProbeSnapshot["quotaDenied"],
): RouteProbeSnapshot {
	return {
		...(quotaDenied !== undefined ? { quotaDenied } : {}),
		connections: statuses.map((s) => ({
			id: s.connection.id,
			available: s.available,
			healthStatus: s.health.status,
			modelStates: s.discoveredModelStates ?? null,
			...(s.discoveredModels !== undefined ? { models: s.discoveredModels } : {}),
			...(s.discoveredModelsSource !== undefined ? { modelsSource: s.discoveredModelsSource } : {}),
		})),
		...(breakers !== undefined
			? {
					breakers: breakers.map(({ connectionId, wireModelId, state }) => ({
						connectionId,
						...(wireModelId !== undefined ? { wireModelId } : {}),
						state,
					})),
				}
			: {}),
	};
}

export function buildRouteRow(
	settings: RouteSettingsView,
	spec: RoleSpec,
	options: {
		probes?: RouteProbeSnapshot;
		unusable?: RouteUnusable;
		orderMeasured?: MeasureRouteOrder;
		orderLive?: LiveRouteOrder;
		connectionFor?: BuildRouteRowsOptions["connectionFor"];
		canonicalizeModel?: BuildRouteRowsOptions["canonicalizeModel"];
	} = {},
): RouteRow {
	let resolution = routeOf(settings, spec, options.unusable);
	if (resolution.status === "routed" && resolution.order === "measured" && options.orderMeasured !== undefined) {
		const resolvedTargets = resolution.targets.map((item) => targetWithDefaultModel(settings, item));
		const ordered = options.orderMeasured(spec, resolvedTargets, resolution.hosts);
		resolution = { ...resolution, targets: ordered.targets, reasons: ordered.reasons };
	}
	if (resolution.status === "routed" && spec.group === "agents" && options.orderLive !== undefined) {
		resolution = options.orderLive(spec, resolution);
	}
	const head = resolution.steps.find((step) => step.skipped === null);
	const firstRaw = resolution.targets[0];
	const target = firstRaw === undefined ? null : targetWithDefaultModel(settings, firstRaw);
	const conn = resolution.status === "routed" && target !== null ? options.connectionFor?.(target.connection) : null;
	const probeConn =
		target !== null ? options.probes?.connections?.find((item) => item.id === target.connection) : undefined;
	// Classify the wire model dispatch will actually send after catalog canonicalization.
	const modelForClass =
		target !== null && conn != null && target.model !== null
			? (options.canonicalizeModel?.(target.connection, target.model) ??
				canonicalizeRouteModel(conn, probeConn, target.model))
			: (target?.model ?? null);
	const dataClass = target !== null && conn != null ? dataClassOf(conn, modelForClass, conn.runtimeTier) : undefined;
	const origin = toRowOrigin(head);
	return {
		role: spec.id,
		group: spec.group,
		wants: spec.wants,
		status: resolution.status,
		target,
		targetText: resolution.status === "off" ? "off" : target === null ? "(unrouted)" : formatRouteTarget(target),
		...(dataClass !== undefined ? { dataClass } : {}),
		origin,
		originText: origin === null ? "" : `${origin.scope}: ${origin.key}${origin.set ? ` in set ${origin.set}` : ""}`,
		fallbacks: resolution.targets.slice(1).map((item) => formatRouteTarget(targetWithDefaultModel(settings, item))),
		hosts: [...resolution.hosts],
		placedBy: toRowOrigin(resolution.placedBy),
		order: resolution.order,
		state:
			resolution.status === "routed"
				? probeStateFor(target, options.probes)
				: resolution.status === "unrouted" && resolution.steps.some((step) => step.skipped !== null)
					? "unavailable"
					: null,
		explanation: explainRoute(resolution),
	};
}

export function buildRouteRows(settings: RouteSettingsView, options: BuildRouteRowsOptions = {}): RouteRow[] {
	const rowOptions = {
		...(options.probes !== undefined ? { probes: options.probes } : {}),
		...(options.unusable !== undefined ? { unusable: options.unusable } : {}),
		...(options.orderMeasured !== undefined ? { orderMeasured: options.orderMeasured } : {}),
		...(options.orderLive !== undefined ? { orderLive: options.orderLive } : {}),
		...(options.connectionFor !== undefined ? { connectionFor: options.connectionFor } : {}),
		...(options.canonicalizeModel !== undefined ? { canonicalizeModel: options.canonicalizeModel } : {}),
	};
	return collectRouteRoles(settings, options.agents).map((spec) => buildRouteRow(settings, spec, rowOptions));
}

export function hasSessionOnlyRoute(
	settings: RouteSettingsView,
	options: { agents?: ReadonlyArray<RouteAgentDescriptor>; unusable?: RouteUnusable } = {},
): boolean {
	const sessionLayer = routeLayersOf(settings, { includeDefault: false }).find((layer) => layer.scope === "session");
	if (sessionLayer === undefined) return false;
	if (Object.keys(sessionLayer.table.tasks).length > 0) return true;
	for (const spec of collectAllRouteRoles(settings, options.agents)) {
		const res = routeOf(settings, spec, options.unusable);
		const head = res.steps.find((step) => step.skipped === null);
		if (head?.scope === "session" || res.placedBy?.scope === "session") return true;
	}
	return false;
}

export function buildRouteTableSnapshot(
	settings: RouteSettingsView,
	options: BuildRouteRowsOptions = {},
): RouteTableSnapshot {
	const rows = buildRouteRows(settings, options);
	return {
		activeSet: setupInUse(settings, rows)?.name ?? null,
		routeSets: Object.keys(settings.routeSets ?? {}),
		hasSessionRoute: hasSessionOnlyRoute(settings, {
			...(options.agents !== undefined ? { agents: options.agents } : {}),
			...(options.unusable !== undefined ? { unusable: options.unusable } : {}),
		}),
		rows,
	};
}
