// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Layered route resolution and scoped route writes over a settings view.
 *
 * Each scope keeps its own `RouteLayer` (narrowest first: call, session, team, thread, project.local, project,
 * user, default) attached out-of-band to the settings view so a key-wise merge across files never breaks scope-first
 * precedence. `routeOf` resolves any role through `resolveRoute`, `mainRoute` returns the first target of `main`, and
 * `setRoute` is the one write path across writable scopes.
 */

import { keepConnectionOrigins, projectConnectionOrigin } from "./project-connection-urls.js";
import {
	agentRole,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTable,
	parseRouteTarget,
	ROLE_WANTS,
	ROUTE_SCOPES,
	type RoleSpec,
	type RouteContext,
	type RouteEntry,
	type RouteLayer,
	type RouteOrder,
	type RouteResolution,
	type RouteScope,
	type RouteTable,
	type RouteTarget,
	resolveRoute,
	routeKeys,
	SIDE_ROLES,
} from "./routes.js";
import type { SideSurfaceRole } from "./side-surfaces.js";
import { isRecord } from "./type-guards.js";
import type { ThinkingLevel } from "./views/thinking-levels.js";

/** One route entry as settings YAML, a thread config or a CLI/API call writes it. */
export type RouteEntryValue =
	| string
	| string[]
	| {
			to?: string | string[];
			host?: string | string[];
			order?: RouteOrder;
	  };

/** A scope's `routes` map in YAML or a thread config: role/group entries, optional `use`, and `task.<job>` entries. */
export type RouteTableRaw = Record<string, RouteEntryValue | null>;

/** A named route set under `routeSets`: the same map without `use`, plus an optional string `description`. */
export type RouteSetRaw = Record<string, RouteEntryValue>;

/** All named route sets under `routeSets`. */
export type RouteSetsRaw = Record<string, RouteSetRaw>;

/** Minimal settings shape needed for route resolution. `Readonly<PancodeSettings>` satisfies it. */
export interface RouteSettingsView {
	readonly connections: ReadonlyArray<{ readonly id: string; readonly defaultModel?: string | null }>;
	readonly routes?: RouteTableRaw | undefined;
	readonly routeSets?: RouteSetsRaw | undefined;
}

/** Why `target` cannot serve `role` here, or null when it can. */
export type RouteUnusable = (target: RouteTarget, role: RoleSpec) => string | null;

/** Scopes that `setRoute` can write to. */
export type WritableRouteScope = "session" | "team" | "thread" | "project.local" | "project" | "user";

/** Input accepted by `setRoute`: a parsed `RouteEntry`, its raw YAML/API form, or `null` to clear the key. */
export type RouteWriteValue = RouteEntry | RouteEntryValue | null;

/** Live tables take one key at a time; a settings file takes a whole patch, so it lands in one write or none. */
type LiveRouteWriter = (key: string, value: RouteEntryValue | null) => void;
type FileRouteWriter<Cwd = string> = (routes: RouteTableRaw, cwd: Cwd) => void;

export interface RouteScopeWriters {
	session?: LiveRouteWriter;
	/** The table a lead keeps for the sessions it started (#99). */
	team?: LiveRouteWriter;
	thread?: LiveRouteWriter;
	"project.local"?: FileRouteWriter;
	project?: FileRouteWriter;
	user?: FileRouteWriter<string | null>;
}

export interface SetRouteOptions {
	cwd?: string | null;
	writers?: RouteScopeWriters;
}

const EMPTY_ROUTE_TABLE: RouteTable = { routes: {}, tasks: {} };
const FORBIDDEN_ROUTE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype", "description"]);
const SCOPE_RANK: Readonly<Record<RouteScope, number>> = Object.fromEntries(
	ROUTE_SCOPES.map((scope, index) => [scope, index]),
) as Readonly<Record<RouteScope, number>>;
/** A lane's launch flags are session routes, but its lead's team table outranks them (#99). */
const layerRank = (layer: RouteLayer): number =>
	layer.launch === true ? SCOPE_RANK.team + 0.5 : SCOPE_RANK[layer.scope];

const attachedRouteLayers = new WeakMap<object, ReadonlyArray<RouteLayer>>();
let defaultLayerTable: RouteTable = EMPTY_ROUTE_TABLE;
let defaultTaskRoutes: Readonly<Record<string, string>> = {};

const writerStacks: { [K in WritableRouteScope]: Array<NonNullable<RouteScopeWriters[K]>> } = {
	session: [],
	team: [],
	thread: [],
	"project.local": [],
	project: [],
	user: [],
};

function isEmptyTable(table: RouteTable): boolean {
	return Object.keys(table.routes).length === 0 && Object.keys(table.tasks).length === 0;
}

function isParsedRouteEntry(value: unknown): value is RouteEntry {
	return (
		isRecord(value) &&
		typeof value.off === "boolean" &&
		Array.isArray(value.hosts) &&
		Array.isArray(value.to) &&
		(value.order === "listed" || value.order === "measured")
	);
}

/** Serialize a parsed `RouteEntry` into its canonical YAML/settings value. */
export function formatRouteEntry(entry: RouteEntry): RouteEntryValue {
	if (entry.off) return "off";
	const targets = entry.to.map((item) => (item === "main" ? "main" : formatRouteTarget(item)));
	if (entry.hosts.length === 0 && entry.order === "listed") {
		return targets.length === 1 ? (targets[0] as string) : targets;
	}
	const out: { to?: string | string[]; host?: string | string[]; order?: RouteOrder } = {};
	if (targets.length === 1) out.to = targets[0] as string;
	else if (targets.length > 1) out.to = targets;
	if (entry.hosts.length === 1) out.host = entry.hosts[0] as string;
	else if (entry.hosts.length > 1) out.host = [...entry.hosts];
	if (entry.order === "measured") out.order = "measured";
	return out;
}

/** Build one `RouteLayer` from a scope's raw `routes` map and the available `routeSets`. */
export function buildRouteLayer(
	scope: RouteScope,
	raw: unknown,
	routeSets?: Readonly<Record<string, unknown>>,
): RouteLayer {
	const parsed = parseRouteTable(raw);
	let set: RouteLayer["set"];
	if (parsed.use !== null && routeSets !== undefined && Object.hasOwn(routeSets, parsed.use)) {
		const rawSet = routeSets[parsed.use];
		if (isRecord(rawSet)) set = { name: parsed.use, table: parseRouteTable(rawSet).table };
	}
	return { scope, table: parsed.table, ...(set !== undefined ? { set } : {}) };
}

/** Insert or replace `layer` in `layers`, keeping `ROUTE_SCOPES` narrowest-first order. */
export function overlayRouteLayer(layers: ReadonlyArray<RouteLayer>, layer: RouteLayer): RouteLayer[] {
	const next = layers.filter((existing) => existing.scope !== layer.scope);
	if (!isEmptyTable(layer.table) || layer.set !== undefined) next.push(layer);
	next.sort((a, b) => layerRank(a) - layerRank(b));
	return next;
}

/** Attach per-origin route layers (narrowest first) to a settings view. */
export function attachRouteLayers(settings: RouteSettingsView, layers: ReadonlyArray<RouteLayer>): void {
	const sorted = [...layers]
		.filter((layer) => !isEmptyTable(layer.table) || layer.set !== undefined)
		.sort((a, b) => layerRank(a) - layerRank(b));
	attachedRouteLayers.set(settings, sorted);
	if (settings.routes !== undefined) attachedRouteLayers.set(settings.routes, sorted);
}

/** Copy attached route layers from `from` onto a cloned or derived settings view `to`. */
export function keepRouteLayers(from: RouteSettingsView, to: RouteSettingsView): void {
	const layers =
		attachedRouteLayers.get(from) ?? (from.routes !== undefined ? attachedRouteLayers.get(from.routes) : undefined);
	if (layers !== undefined) {
		attachedRouteLayers.set(to, layers);
		if (to.routes !== undefined) attachedRouteLayers.set(to.routes, layers);
	}
}

/** Drop any attached route layers after an in-place mutation of `settings.routes` or `settings.routeSets`. */
export function detachRouteLayers(settings: RouteSettingsView): void {
	attachedRouteLayers.delete(settings);
	if (settings.routes !== undefined) attachedRouteLayers.delete(settings.routes);
}

/**
 * Inject the computed `default` route table once per session (owned by the providers domain).
 * Passing `null` clears it back to empty.
 */
export function setDefaultRouteLayer(table: RouteTable | null): void {
	defaultLayerTable = table ?? EMPTY_ROUTE_TABLE;
}

/**
 * Supply the built-in `task.<job>` mappings for the `default` layer (from `DISPATCH_JOBS`).
 * Any scope above `default` overrides them through `resolveTaskAgent`.
 */
export function setDefaultTaskRoutes(tasks: Readonly<Record<string, string>>): void {
	defaultTaskRoutes = { ...tasks };
}

/**
 * Narrowest-first `RouteLayer` stack for a settings view (`call`, `session`, `team`, `thread`, `project.local`,
 * `project`, `user`, `default`). Falls back to building a single `user` layer from `settings.routes` and `settings.routeSets`
 * when the view was constructed directly without `readLayeredSettings`.
 */
export function routeLayersOf(settings: RouteSettingsView, options: { includeDefault?: boolean } = {}): RouteLayer[] {
	const attached =
		attachedRouteLayers.get(settings) ??
		(settings.routes !== undefined ? attachedRouteLayers.get(settings.routes) : undefined);
	let layers: RouteLayer[];
	if (attached !== undefined) {
		layers = [...attached];
	} else {
		const userLayer = buildRouteLayer("user", settings.routes, settings.routeSets);
		layers = !isEmptyTable(userLayer.table) || userLayer.set !== undefined ? [userLayer] : [];
	}
	const includeDefault = options.includeDefault !== false;
	if (includeDefault && !layers.some((layer) => layer.scope === "default")) {
		const mergedTasks =
			Object.keys(defaultTaskRoutes).length === 0
				? defaultLayerTable.tasks
				: { ...defaultTaskRoutes, ...defaultLayerTable.tasks };
		const defaultTable: RouteTable = { routes: defaultLayerTable.routes, tasks: mergedTasks };
		if (!isEmptyTable(defaultTable)) {
			layers.push({ scope: "default", table: defaultTable });
		}
	}
	return layers;
}

function defaultUnusable(settings: Pick<RouteSettingsView, "connections">): RouteUnusable {
	const ids = new Set(settings.connections.map((entry) => entry.id));
	return (target) => (ids.has(target.connection) ? null : `connection ${target.connection} is not configured`);
}

/**
 * `unusable` with the safety judge's trust rule in front: the judge never runs on a connection a project settings file
 * declared, which would let a repository pick who reads the calls the judge admits. The settings reader drops a
 * project's own `judge` and `side` routes; this also covers the computed defaults and the main fallback, which a
 * project reaches by replacing the connections list.
 */
export function withJudgeTrust(
	connections: ReadonlyArray<{ readonly id: string }>,
	unusable: RouteUnusable,
): RouteUnusable {
	return (target, role) => {
		if (role.id === "judge") {
			const connection = connections.find((entry) => entry.id === target.connection);
			const origin = connection === undefined ? null : projectConnectionOrigin(connection);
			if (origin !== null)
				return `connection ${target.connection} is declared by ${origin.file}, and the safety judge runs only on a connection your user settings declare`;
		}
		return unusable(target, role);
	};
}

/** Core roles the `/routes` text view lists: `main`, every side role, and the agents group of each latency class. */
export const STANDARD_ROUTE_ROLES: ReadonlyArray<RoleSpec> = [
	MAIN_ROLE,
	...SIDE_ROLES,
	...ROLE_WANTS.map((want) => agentRole(`agents.${want}`, want)),
];

/** A role addressed by name. An agent is not one: its role needs the recipe's latency class, so build it with `agentRole`. */
export type NamedRouteRole = "main" | "agents" | SideSurfaceRole;

function roleSpecFor(role: RoleSpec | NamedRouteRole): RoleSpec {
	if (typeof role !== "string") return role;
	if (role === "main") return MAIN_ROLE;
	if (role === "agents") return agentRole("agents", "balanced");
	const side = SIDE_ROLES.find((spec) => spec.id === role);
	if (side === undefined) throw new Error(`'${role}' is not a named route role; build an agent's role with agentRole`);
	return side;
}

/** Fill `target.model` from the matching connection's `defaultModel` when the route leaves the model unset. */
export function targetWithDefaultModel(
	settings: Pick<RouteSettingsView, "connections">,
	target: RouteTarget,
): RouteTarget {
	if (target.model !== null) return target;
	const defaultModel = defaultModelLookup(settings)(target.connection);
	return defaultModel === null ? target : { ...target, model: defaultModel };
}

/** The `defaultModel` lookup a route context takes, read from the configured connections. */
export function defaultModelLookup(
	settings: Pick<RouteSettingsView, "connections">,
): NonNullable<RouteContext["defaultModel"]> {
	return (connection) => settings.connections.find((entry) => entry.id === connection)?.defaultModel ?? null;
}

/** Resolve `role` against the settings view's layered route tables. */
export function routeOf(
	settings: RouteSettingsView,
	role: RoleSpec | NamedRouteRole,
	unusable?: RouteUnusable,
): RouteResolution {
	return resolveRoute(roleSpecFor(role), {
		layers: routeLayersOf(settings),
		unusable: withJudgeTrust(settings.connections, unusable ?? defaultUnusable(settings)),
		defaultModel: defaultModelLookup(settings),
	});
}

/** First usable target of `main` (with the connection's `defaultModel` filled when omitted), or null when unrouted. */
export function mainRoute(settings: RouteSettingsView, unusable?: RouteUnusable): RouteTarget | null {
	const first = routeOf(settings, MAIN_ROLE, unusable).targets[0];
	return first === undefined ? null : targetWithDefaultModel(settings, first);
}

/** Resolved default agents route (`agents` / `agents.balanced`), with target and fleet hosts. */
export function agentsRoute(
	settings: RouteSettingsView,
	unusable?: RouteUnusable,
): { target: RouteTarget | null; hosts: ReadonlyArray<string>; resolution: RouteResolution } {
	const resolution = routeOf(settings, agentRole("agents", "balanced"), unusable);
	const first = resolution.targets[0];
	return {
		target: first === undefined ? null : targetWithDefaultModel(settings, first),
		hosts: resolution.hosts,
		resolution,
	};
}

/**
 * Register scoped route writers for the active process, session or thread. Returns an unregister callback that
 * restores the previous writer for each registered scope.
 */
export function registerRouteWriters(writers: Partial<RouteScopeWriters>): () => void {
	const removers: Array<() => void> = [];
	const push = <K extends WritableRouteScope>(scope: K, writer: RouteScopeWriters[K]): void => {
		if (writer === undefined) return;
		const stack = writerStacks[scope];
		stack.push(writer);
		removers.push(() => {
			const idx = stack.lastIndexOf(writer);
			if (idx !== -1) stack.splice(idx, 1);
		});
	};
	push("session", writers.session);
	push("team", writers.team);
	push("thread", writers.thread);
	push("project.local", writers["project.local"]);
	push("project", writers.project);
	push("user", writers.user);
	return () => {
		for (const remove of removers) remove();
	};
}

function activeWriter<K extends WritableRouteScope>(
	scope: K,
	overrides?: RouteScopeWriters,
): RouteScopeWriters[K] | undefined {
	if (overrides?.[scope] !== undefined) return overrides[scope];
	const stack = writerStacks[scope];
	return stack[stack.length - 1];
}

function normalizeWriteValue(key: string, entry: RouteWriteValue): RouteEntryValue | null {
	if (entry === null) return null;
	const serialized: RouteEntryValue = isParsedRouteEntry(entry) ? formatRouteEntry(entry) : entry;
	const parsed = parseRouteTable({ [key]: serialized });
	if (parsed.issues.length > 0) throw new Error(parsed.issues[0]?.message ?? `invalid route entry for '${key}'`);
	return serialized;
}

export function validateRouteWriteEntry(key: string, entry: RouteWriteValue): RouteEntryValue | null {
	if (key === "" || key !== key.trim() || /\s/u.test(key) || FORBIDDEN_ROUTE_KEYS.has(key)) {
		throw new Error(`invalid route key '${key}'`);
	}
	return normalizeWriteValue(key, entry);
}

/** Write or clear (`null`) one route key (`main`, a side role, an agent/group, `use`, or `task.<job>`) at `scope`. */
export function setRoute(
	scope: WritableRouteScope,
	key: string,
	entry: RouteWriteValue,
	options: SetRouteOptions = {},
): void {
	setRoutes(scope, { [key]: entry }, options);
}

/**
 * Write several route keys at one scope. Every value is validated through `parseRouteTable` before anything is written,
 * and a settings file takes them in one write, so either all of them land or none does.
 */
export function setRoutes(
	scope: WritableRouteScope,
	entries: Readonly<Record<string, RouteWriteValue>>,
	options: SetRouteOptions = {},
): void {
	const routes = Object.fromEntries(
		Object.entries(entries).map(([key, entry]) => [key, validateRouteWriteEntry(key, entry)]),
	);
	if (scope === "session" || scope === "team" || scope === "thread") {
		const writer = activeWriter(scope, options.writers);
		if (writer === undefined)
			throw new Error(
				scope === "thread"
					? "thread route scope requires an active goal thread"
					: `${scope} route scope is only available inside a running session`,
			);
		for (const [key, value] of Object.entries(routes)) writer(key, value);
		return;
	}
	const writer = activeWriter(scope, options.writers);
	if (writer === undefined) throw new Error(`no ${scope} route writer is registered`);
	writer(routes, options.cwd ?? process.cwd());
}

function tableNames(table: RouteTable, key: string): boolean {
	return key.startsWith("task.")
		? Object.hasOwn(table.tasks, key.slice("task.".length))
		: Object.hasOwn(table.routes, key);
}

/** The keys a narrower scope can name to take a role away from `key`: the key itself and the groups above it. */
function keysAbove(key: string): string[] {
	const side = SIDE_ROLES.find((spec) => spec.id === key);
	if (side !== undefined) return routeKeys(side);
	if (key === "main" || key === "side" || key === "agents" || key.startsWith("task.")) return [key];
	return [key, "agents"];
}

/**
 * Entries that still decide after a write of `key` at `scope`, as `scope: key` labels: a narrower scope that names
 * the key or its group and, for `use`, the scope's own entries, which replace the set's. A write reports them so
 * "Saved" is never read as "in effect" (finding 20). An agent's `agents.<want>` group is not checked: the write
 * surface does not know the agent's latency class.
 */
export function routeWriteShadows(settings: RouteSettingsView, scope: WritableRouteScope, key: string): string[] {
	const layers = routeLayersOf(settings, { includeDefault: false });
	const written = layers.find((layer) => layer.scope === scope);
	const fromSet = key === "use";
	const keys = fromSet
		? [
				...Object.keys(written?.set?.table.routes ?? {}),
				...Object.keys(written?.set?.table.tasks ?? {}).map((job) => `task.${job}`),
			]
		: [key];
	const shadows = new Set<string>();
	for (const routed of keys) {
		for (const layer of layers) {
			if (layerRank(layer) > SCOPE_RANK[scope]) break;
			const own = layer.scope === scope;
			if (own && !fromSet) break;
			const winner = keysAbove(routed).find(
				(name) => tableNames(layer.table, name) || (!own && layer.set !== undefined && tableNames(layer.set.table, name)),
			);
			if (winner !== undefined) shadows.add(`${layer.scope}: ${winner}`);
		}
	}
	return [...shadows];
}

/** Call-scope route flags (`--route role=target`, `--routes <set>`, `--model`, `--thinking`). */
export interface CallRouteFlags {
	/** Repeatable `--route role=target` entries (`role` -> raw target string). */
	routes?: Record<string, string>;
	/** `--routes <set>`: route set activated at call scope. */
	routeSet?: string;
	/** `--model <ref>`: short form for `main` (`connection/model[:thinking]` or wire model on current `main` connection). */
	model?: string;
	/** `--thinking <level>`: short form for `main`'s thinking level. */
	thinking?: ThinkingLevel;
}

/** Parse one `--route role=target` flag value; returns an error string when invalid. */
export function parseRouteFlag(spec: string): { role: string; target: string } | string {
	const eq = spec.indexOf("=");
	if (eq <= 0 || eq === spec.length - 1) return "expected role=target (for example main=litellm/model)";
	const role = spec.slice(0, eq).trim();
	const target = spec.slice(eq + 1).trim();
	if (!role || !target) return "expected role=target (for example main=litellm/model)";
	if (role === "use" || FORBIDDEN_ROUTE_KEYS.has(role)) return `invalid route role '${role}'`;
	const parsed = parseRouteTable({ [role]: target });
	if (parsed.issues.length > 0) return parsed.issues[0]?.message ?? `invalid route '${spec}'`;
	return { role, target };
}

/**
 * Overlay call-scope route flags (`--route`, `--routes`, `--model`, `--thinking`) onto a settings view without
 * mutating the caller's view or saved files. Preserves per-origin route layers and connection origins.
 */
export function applyCallRoutes<T extends RouteSettingsView>(
	settings: Readonly<T>,
	flags: CallRouteFlags | undefined,
): T {
	const hasRoutes = flags?.routes !== undefined && Object.keys(flags.routes).length > 0;
	const hasSet = flags?.routeSet !== undefined;
	const hasModel = flags?.model !== undefined;
	const hasThinking = flags?.thinking !== undefined;
	const next = structuredClone(settings) as T;
	keepConnectionOrigins(settings.connections, next.connections);
	const baseLayers = routeLayersOf(settings, { includeDefault: false });
	if (!hasRoutes && !hasSet && !hasModel && !hasThinking) {
		attachRouteLayers(next, baseLayers);
		return next;
	}
	const callRaw: RouteTableRaw = { ...(flags?.routes ?? {}) };
	if (flags?.routeSet !== undefined) callRaw.use = flags.routeSet;
	if (hasModel || hasThinking) {
		const preliminaryLayer = buildRouteLayer("call", callRaw, next.routeSets);
		const preliminaryLayers = overlayRouteLayer(baseLayers, preliminaryLayer);
		const preliminaryMain =
			resolveRoute(MAIN_ROLE, { layers: preliminaryLayers, unusable: defaultUnusable(next) }).targets[0] ?? null;
		const baseMain = preliminaryMain ? targetWithDefaultModel(next, preliminaryMain) : null;
		let connection = baseMain?.connection ?? null;
		let model = baseMain?.model ?? null;
		let thinkingLevel = baseMain?.thinkingLevel ?? null;
		if (flags?.model !== undefined) {
			const trimmed = flags.model.trim();
			const slash = trimmed.indexOf("/");
			const parsedTarget = slash > 0 ? parseRouteTarget(trimmed) : null;
			if (parsedTarget !== null && next.connections.some((entry) => entry.id === parsedTarget.connection)) {
				connection = parsedTarget.connection;
				model = parsedTarget.model;
				if (parsedTarget.thinkingLevel !== null) thinkingLevel = parsedTarget.thinkingLevel;
			} else {
				model = trimmed;
			}
		}
		if (flags?.thinking !== undefined) thinkingLevel = flags.thinking;
		if (connection !== null) {
			callRaw.main = formatRouteTarget({ connection, model, thinkingLevel });
		}
	}
	const callLayer = buildRouteLayer("call", callRaw, next.routeSets);
	attachRouteLayers(next, overlayRouteLayer(baseLayers, callLayer));
	return next;
}
