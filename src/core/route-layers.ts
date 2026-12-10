// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Layered route resolution and scoped route writes over a settings view.
 *
 * Each scope keeps its own `RouteLayer` (narrowest first: call, session, thread, project.local, project, user,
 * default) attached out-of-band to the settings view so a key-wise merge across files never breaks scope-first
 * precedence. `routeOf` resolves any role through `resolveRoute`, `mainRoute` returns the first target of `main`, and
 * `setRoute` is the one write path across writable scopes.
 */

import {
	agentRole,
	formatRouteTarget,
	MAIN_ROLE,
	parseRouteTable,
	ROUTE_SCOPES,
	type RoleSpec,
	type RouteEntry,
	type RouteLayer,
	type RouteOrder,
	type RouteResolution,
	type RouteScope,
	type RouteTable,
	type RouteTarget,
	resolveRoute,
	SIDE_ROLES,
} from "./routes.js";
import { isRecord } from "./type-guards.js";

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

/** A named route set body under `routeSets` (the same map shape without `use`). */
export type RouteSetRaw = Record<string, RouteEntryValue>;

/** All named route sets under `routeSets`. */
export type RouteSetsRaw = Record<string, RouteSetRaw>;

/** Minimal settings shape needed for route resolution. `Readonly<PancodeSettings>` satisfies it. */
export interface RouteSettingsView {
	readonly connections: ReadonlyArray<{ readonly id: string; readonly defaultModel?: string | null }>;
	readonly routes?: RouteTableRaw;
	readonly routeSets?: RouteSetsRaw;
}

/** Why `target` cannot serve `role` here, or null when it can. */
export type RouteUnusable = (target: RouteTarget, role: RoleSpec) => string | null;

/** Scopes that `setRoute` can write to. */
export type WritableRouteScope = "session" | "thread" | "project.local" | "project" | "user";

/** Input accepted by `setRoute`: a parsed `RouteEntry`, its raw YAML/API form, or `null` to clear the key. */
export type RouteWriteValue = RouteEntry | RouteEntryValue | null;

export interface RouteScopeWriters {
	session?: (key: string, value: RouteEntryValue | null) => void;
	thread?: (key: string, value: RouteEntryValue | null) => void;
	"project.local"?: (key: string, value: RouteEntryValue | null, cwd: string) => void;
	project?: (key: string, value: RouteEntryValue | null, cwd: string) => void;
	user?: (key: string, value: RouteEntryValue | null, cwd: string | null) => void;
}

export interface SetRouteOptions {
	cwd?: string | null;
	writers?: RouteScopeWriters;
}

const EMPTY_ROUTE_TABLE: RouteTable = { routes: {}, tasks: {} };
const FORBIDDEN_ROUTE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
const SCOPE_RANK: Readonly<Record<RouteScope, number>> = Object.fromEntries(
	ROUTE_SCOPES.map((scope, index) => [scope, index]),
) as Readonly<Record<RouteScope, number>>;

const attachedRouteLayers = new WeakMap<object, ReadonlyArray<RouteLayer>>();
let defaultLayerTable: RouteTable = EMPTY_ROUTE_TABLE;

const writerStacks: { [K in WritableRouteScope]: Array<NonNullable<RouteScopeWriters[K]>> } = {
	session: [],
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
	next.sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
	return next;
}

/** Attach per-origin route layers (narrowest first) to a settings view. */
export function attachRouteLayers(settings: object, layers: ReadonlyArray<RouteLayer>): void {
	const sorted = [...layers]
		.filter((layer) => !isEmptyTable(layer.table) || layer.set !== undefined)
		.sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]);
	attachedRouteLayers.set(settings, sorted);
}

/** Copy attached route layers from `from` onto a cloned or derived settings view `to`. */
export function keepRouteLayers(from: object, to: object): void {
	const layers = attachedRouteLayers.get(from);
	if (layers !== undefined) attachedRouteLayers.set(to, layers);
}

/**
 * Inject the computed `default` route table once per session (owned by the providers domain).
 * Passing `null` clears it back to empty.
 */
export function setDefaultRouteLayer(table: RouteTable | null): void {
	defaultLayerTable = table ?? EMPTY_ROUTE_TABLE;
}

/**
 * Narrowest-first `RouteLayer` stack for a settings view (`call`, `session`, `thread`, `project.local`, `project`,
 * `user`, `default`). Falls back to building a single `user` layer from `settings.routes` and `settings.routeSets`
 * when the view was constructed directly without `readLayeredSettings`.
 */
export function routeLayersOf(settings: RouteSettingsView, options: { includeDefault?: boolean } = {}): RouteLayer[] {
	const attached = attachedRouteLayers.get(settings);
	let layers: RouteLayer[];
	if (attached !== undefined) {
		layers = [...attached];
	} else {
		const userLayer = buildRouteLayer("user", settings.routes, settings.routeSets);
		layers = !isEmptyTable(userLayer.table) || userLayer.set !== undefined ? [userLayer] : [];
	}
	const includeDefault = options.includeDefault !== false;
	if (includeDefault && !isEmptyTable(defaultLayerTable) && !layers.some((layer) => layer.scope === "default")) {
		layers.push({ scope: "default", table: defaultLayerTable });
	}
	return layers;
}

function defaultUnusable(settings: Pick<RouteSettingsView, "connections">): RouteUnusable {
	const ids = new Set(settings.connections.map((entry) => entry.id));
	return (target) => (ids.has(target.connection) ? null : `connection ${target.connection} is not configured`);
}

/** Resolve a role name or `RoleSpec` to its `RoleSpec`. */
export function roleSpecFor(role: RoleSpec | string): RoleSpec {
	if (typeof role !== "string") return role;
	if (role === "main") return MAIN_ROLE;
	const side = SIDE_ROLES.find((spec) => spec.id === role);
	if (side !== undefined) return side;
	return agentRole(role, "balanced");
}

/** Fill `target.model` from the matching connection's `defaultModel` when the route leaves the model unset. */
export function targetWithDefaultModel(
	settings: Pick<RouteSettingsView, "connections">,
	target: RouteTarget,
): RouteTarget {
	if (target.model !== null) return target;
	const defaultModel = settings.connections.find((entry) => entry.id === target.connection)?.defaultModel ?? null;
	return defaultModel === null ? target : { ...target, model: defaultModel };
}

/** Resolve `role` against the settings view's layered route tables. */
export function routeOf(
	settings: RouteSettingsView,
	role: RoleSpec | string,
	unusable?: RouteUnusable,
): RouteResolution {
	return resolveRoute(roleSpecFor(role), {
		layers: routeLayersOf(settings),
		unusable: unusable ?? defaultUnusable(settings),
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

/**
 * Write or clear (`null`) one route key (`main`, a side role, an agent/group, `use`, or `task.<job>`) at `scope`.
 * Validates every non-null value through `parseRouteTable` before delegating to the scope's writer.
 */
export function setRoute(
	scope: WritableRouteScope,
	key: string,
	entry: RouteWriteValue,
	options: SetRouteOptions = {},
): void {
	const trimmedKey = key.trim();
	if (trimmedKey === "" || FORBIDDEN_ROUTE_KEYS.has(trimmedKey)) {
		throw new Error(`invalid route key '${key}'`);
	}
	const value = normalizeWriteValue(trimmedKey, entry);
	if (scope === "session") {
		const writer = activeWriter("session", options.writers);
		if (writer === undefined) throw new Error("session route scope is only available inside a running session");
		writer(trimmedKey, value);
		return;
	}
	if (scope === "thread") {
		const writer = activeWriter("thread", options.writers);
		if (writer === undefined) throw new Error("thread route scope requires an active goal thread");
		writer(trimmedKey, value);
		return;
	}
	if (scope === "user") {
		const writer = activeWriter("user", options.writers);
		if (writer === undefined) throw new Error("no user route writer is registered");
		writer(trimmedKey, value, options.cwd ?? process.cwd());
		return;
	}
	const cwd = options.cwd ?? process.cwd();
	const writer =
		scope === "project"
			? (activeWriter("project", options.writers) ?? activeWriter("project.local", options.writers))
			: activeWriter("project.local", options.writers);
	if (writer === undefined) throw new Error(`no ${scope} route writer is registered`);
	writer(trimmedKey, value, cwd);
}
