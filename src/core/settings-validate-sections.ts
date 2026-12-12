// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Routes, external agents, fleet hosts, keybindings, and the systemOne, telemetry, prompts, models, report and store sections. */

import { isAbsolute } from "node:path";
import {
	STORE_DEFAULT_ROOT_NAME,
	STORE_TAG_CLASSES,
	validatePlacementRules,
	validateS3Prefix,
	validateStoreProjectId,
	validateStoreRoots,
} from "@pancode/store/paths";
import type { PancodeSettings } from "./config.js";
import { PROFILE_IDS, STORE_BACKEND_KINDS, type StoreS3Setting, type StoreSharedSetting } from "./defaults.js";
import { MODEL_TIERS } from "./model-tier.js";
import { formatRouteEntry, type RouteSetRaw, type RouteSetsRaw, type RouteTableRaw } from "./route-layers.js";
import {
	parseRouteTable,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RouteEntry,
	type RouteLayer,
	type RouteScope,
	type RouteTable,
	SIDE_ROLES,
} from "./routes.js";
import { parseEgressAllowEntry, upstreamProxyProblem } from "./sandbox/egress/policy.js";
import { homeReadRootProblem } from "./sandbox/home-read-roots.js";
import { EGRESS_MODES, EGRESS_PRESET_NAMES, HOME_READ_MODES, HOME_READ_TOOLCHAINS } from "./sandbox/types.js";
import {
	describe,
	expectBoolean,
	expectEnum,
	expectMap,
	expectString,
	expectStringArray,
	expectStringRecord,
	fieldReader,
	type Issues,
} from "./settings-issues.js";
import { TOOL_GOVERNANCE } from "./settings-validate-connection.js";
import { MAX_TIMER_DELAY_MS } from "./timers.js";
import { isRecord } from "./type-guards.js";

type ExternalAgentDefaults = PancodeSettings["integrations"]["externalAgents"]["defaults"];
export type ExternalAgent = PancodeSettings["integrations"]["externalAgents"]["entries"][number];
export type FleetHostConfig = PancodeSettings["fleet"]["hosts"][number];

const NON_AGENT_ROUTE_KEYS: ReadonlySet<string> = new Set(["main", "side", ...SIDE_ROLES.map((spec) => spec.id)]);
const AGENT_GROUP_ROUTE_KEYS: ReadonlySet<string> = new Set(["agents", ...ROLE_WANTS.map((want) => `agents.${want}`)]);
const RESERVED_SET_NAMES: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

let knownAgentsSource: (() => ReadonlySet<string>) | null = null;

/** Register the live known-agents provider (native recipes), used by route validation once the agents domain boots. */
export function registerKnownAgentsSource(source: (() => ReadonlySet<string>) | null): void {
	knownAgentsSource = source;
}

/** Cache fingerprint for the active known-agents provider, or null before the agents domain registers one. */
export function knownAgentsCacheKey(): string | null {
	const agents = knownAgentsSource?.();
	return agents === undefined ? null : [...agents].sort().join("\u0000");
}

function filterRouteTable(
	table: RouteTable,
	externalAgentIds: ReadonlySet<string>,
	prefix?: string,
	onUnknown?: (path: string, message: string) => void,
): RouteTable {
	const activeKnownAgents = knownAgentsSource?.();
	const isKnown = (agentId: string): boolean =>
		externalAgentIds.has(agentId) || activeKnownAgents === undefined || activeKnownAgents.has(agentId);
	const routes: Record<string, RouteEntry> = {};
	for (const [key, entry] of Object.entries(table.routes)) {
		if (!NON_AGENT_ROUTE_KEYS.has(key) && !AGENT_GROUP_ROUTE_KEYS.has(key)) {
			if (RESERVED_ROUTE_NAMES.has(key)) continue;
			if (!isKnown(key)) {
				if (prefix !== undefined && onUnknown !== undefined) {
					onUnknown(`${prefix}.${key}`, `unknown agent '${key}'; route skipped`);
				}
				continue;
			}
		}
		routes[key] = entry;
	}
	const tasks: Record<string, string> = {};
	for (const [job, agent] of Object.entries(table.tasks)) {
		if (RESERVED_ROUTE_NAMES.has(agent)) continue;
		if (!isKnown(agent)) {
			if (prefix !== undefined && onUnknown !== undefined) {
				onUnknown(`${prefix}.task.${job}`, `unknown agent '${agent}'; route skipped`);
			}
			continue;
		}
		tasks[job] = agent;
	}
	return { routes, tasks };
}

/** Drop route and task entries whose agent is unknown so a skipped line never leaks into a RouteLayer. */
export function filterKnownAgentRouteTable(table: RouteTable, externalAgentIds: ReadonlySet<string>): RouteTable {
	return filterRouteTable(table, externalAgentIds);
}

function serializeRouteTableRaw(table: RouteTable): RouteSetRaw {
	const out: RouteSetRaw = {};
	for (const [key, entry] of Object.entries(table.routes)) out[key] = formatRouteEntry(entry);
	for (const [job, agent] of Object.entries(table.tasks)) out[`task.${job}`] = agent;
	return out;
}

export interface SnapshotRouteBaseline {
	readonly routes: RouteTableRaw;
	readonly routeSets: RouteSetsRaw;
	readonly routeLayers: ReadonlyArray<RouteLayer>;
}

export interface SnapshotRouteNotice {
	readonly path: string;
	readonly message: string;
	readonly origin?: RouteScope;
}

export interface FilteredSnapshotRoutes {
	readonly routes: RouteTableRaw;
	readonly routeSets: RouteSetsRaw;
	readonly routeLayers: RouteLayer[];
	readonly notices: SnapshotRouteNotice[];
}

/**
 * Re-filter an active snapshot's pre-filter route tables and per-origin layers against the active known-agents
 * provider without touching disk or unrelated settings, collecting nonfatal unknown-agent notices.
 */
export function filterSnapshotKnownAgentRoutes(
	baseline: SnapshotRouteBaseline,
	externalAgentIds: ReadonlySet<string>,
): FilteredSnapshotRoutes {
	const notices: SnapshotRouteNotice[] = [];
	const seenByOrigin = new Set<string>();
	const seenPathMessages = new Set<string>();
	const recordNotice = (path: string, message: string, origin?: RouteScope): void => {
		const pathMessageKey = `${path}\u0000${message}`;
		if (origin === undefined) {
			if (seenPathMessages.has(pathMessageKey)) return;
			seenPathMessages.add(pathMessageKey);
			notices.push({ path, message });
			return;
		}
		const originKey = `${origin}\u0000${pathMessageKey}`;
		if (seenByOrigin.has(originKey)) return;
		seenByOrigin.add(originKey);
		seenPathMessages.add(pathMessageKey);
		notices.push({ path, message, origin });
	};

	const routeSets: RouteSetsRaw = {};
	for (const [name, body] of Object.entries(baseline.routeSets)) {
		const filtered = filterRouteTable(parseRouteTable(body).table, externalAgentIds, `routeSets.${name}`, recordNotice);
		routeSets[name] = serializeRouteTableRaw(filtered);
	}

	const routeLayers: RouteLayer[] = [];
	for (const layer of baseline.routeLayers) {
		const table = filterRouteTable(layer.table, externalAgentIds, "routes", (path, message) =>
			recordNotice(path, message, layer.scope),
		);
		const set =
			layer.set !== undefined
				? {
						name: layer.set.name,
						table: filterRouteTable(layer.set.table, externalAgentIds, `routeSets.${layer.set.name}`, recordNotice),
					}
				: undefined;
		if (Object.keys(table.routes).length > 0 || Object.keys(table.tasks).length > 0 || set !== undefined) {
			routeLayers.push({ scope: layer.scope, table, ...(set !== undefined ? { set } : {}) });
		}
	}

	const parsedRoutes = parseRouteTable(baseline.routes);
	const filteredRoutesTable = filterRouteTable(parsedRoutes.table, externalAgentIds, "routes", recordNotice);
	const routes: RouteTableRaw = { ...serializeRouteTableRaw(filteredRoutesTable) };
	if (parsedRoutes.use !== null) routes.use = parsedRoutes.use;

	return { routes, routeSets, routeLayers, notices };
}

export function normalizeModelRefs(
	refs: ReadonlyArray<string>,
	connections: ReadonlyArray<PancodeSettings["connections"][number]>,
): string[] {
	const connectionIds = new Set(connections.map((connection) => connection.id));
	return refs.filter((ref) => {
		const [connectionId, ...model] = ref.split("/");
		return Boolean(connectionId && connectionIds.has(connectionId) && model.join("/").trim());
	});
}

export function normalizeCycleSet(refs: ReadonlyArray<string>): string[] {
	return refs.filter((ref) => Boolean(ref.trim().split("/")[0]));
}

export function validateExternalAgent(
	issues: Issues,
	path: string,
	value: unknown,
	defaults: ExternalAgentDefaults,
	seen: Set<string>,
): ExternalAgent | null {
	const raw = expectMap(issues, path, value, [
		"id",
		"command",
		"args",
		"cwd",
		"env",
		"connectTimeoutMs",
		"turnTimeoutMs",
		"stallTimeoutMs",
		"toolGovernance",
		"trustedUnmediated",
		"projectContext",
	]);
	if (!raw) return null;
	const id = "id" in raw ? expectString(issues, `${path}.id`, raw.id) : undefined;
	const command = "command" in raw ? expectString(issues, `${path}.command`, raw.command) : undefined;
	if (!("id" in raw)) issues.add(`${path}.id`, "required");
	if (!("command" in raw)) issues.add(`${path}.command`, "required");
	if (id === undefined || command === undefined) return null;
	if (id === "auto") {
		issues.add(`${path}.id`, "'auto' is reserved for coordinator-owned agent selection");
		return null;
	}
	if (RESERVED_ROUTE_NAMES.has(id)) {
		issues.add(`${path}.id`, `'${id}' is a reserved route name and cannot name an agent`);
		return null;
	}
	if (seen.has(id)) {
		issues.add(`${path}.id`, `duplicate external agent id '${id}'`);
		return null;
	}
	seen.add(id);
	const agent: ExternalAgent = {
		id,
		command,
		args: [],
		connectTimeoutMs: defaults.connectTimeoutMs,
		turnTimeoutMs: defaults.turnTimeoutMs,
		toolGovernance: defaults.toolGovernance,
	};
	const read = fieldReader(issues, path, raw, agent);
	read.strArray("args");
	read.int("connectTimeoutMs", { min: 1, max: MAX_TIMER_DELAY_MS });
	read.int("turnTimeoutMs", { min: 0, max: MAX_TIMER_DELAY_MS });
	read.int("stallTimeoutMs");
	read.oneOf("toolGovernance", TOOL_GOVERNANCE);
	read.bool("trustedUnmediated");
	read.oneOf("projectContext", ["none", "bounded"] as const);
	read.str("cwd");
	if ("env" in raw) {
		const parsed = expectStringRecord(issues, `${path}.env`, raw.env);
		if (parsed !== undefined && Object.keys(parsed).length > 0) agent.env = parsed;
	}
	return agent;
}

export function validateFleetHost(
	issues: Issues,
	path: string,
	value: unknown,
	seen: Set<string>,
): FleetHostConfig | null {
	const raw = expectMap(issues, path, value, [
		"id",
		"host",
		"user",
		"port",
		"identityFile",
		"pancodeEntry",
		"pancodeVersionCommand",
		"labels",
		"maxWorkers",
		"residency",
		"allowUnsandboxed",
	]);
	if (!raw) return null;
	const id = "id" in raw ? expectString(issues, `${path}.id`, raw.id) : undefined;
	const sshHost = "host" in raw ? expectString(issues, `${path}.host`, raw.host) : undefined;
	if (!("id" in raw)) issues.add(`${path}.id`, "required");
	if (!("host" in raw)) issues.add(`${path}.host`, "required");
	if (id === undefined || sshHost === undefined) return null;
	if (id === "local") {
		issues.add(`${path}.id`, "'local' is reserved for the implicit local host");
		return null;
	}
	if (seen.has(id)) {
		issues.add(`${path}.id`, `duplicate fleet host id '${id}'`);
		return null;
	}
	seen.add(id);
	const host: FleetHostConfig = { id, host: sshHost, maxWorkers: 2 };
	const read = fieldReader(issues, path, raw, host);
	read.str("user", "identityFile", "pancodeEntry", "pancodeVersionCommand");
	read.int("port", { min: 1, max: 65535 });
	read.strArray("labels");
	read.int("maxWorkers", { min: 1 });
	read.oneOf("residency", ["observe", "manage"] as const);
	read.bool("allowUnsandboxed");
	return host;
}

export function validateKeybindings(issues: Issues, path: string, value: unknown): Record<string, string | string[]> {
	const raw = expectMap(issues, path, value);
	if (!raw) return {};
	const next: Record<string, string | string[]> = {};
	for (const [rawKey, rawValue] of Object.entries(raw)) {
		const id = rawKey.trim();
		if (!id) {
			issues.add(path, "empty keybinding id");
			continue;
		}
		if (typeof rawValue === "string") {
			const parsed = expectString(issues, `${path}.${id}`, rawValue);
			if (parsed !== undefined) next[id] = parsed;
		} else if (Array.isArray(rawValue)) {
			const parsed = expectStringArray(issues, `${path}.${id}`, rawValue);
			// An explicit empty list disables the binding rather than reverting to default.
			if (parsed !== undefined && (parsed.length > 0 || rawValue.length === 0)) next[id] = parsed;
		} else issues.add(`${path}.${id}`, `expected a string or list of strings, got ${describe(rawValue)}`);
	}
	return next;
}

const SYSTEM_ONE_ENGINE_KINDS = ["systemone", "llm"] as const;

/**
 * `systemOne` is a map keyed by operator-chosen names, and assigning a key
 * called `__proto__` onto a plain object rewrites its prototype instead of
 * adding an entry, so that one name is refused rather than stored.
 */
function acceptedMapKey(issues: Issues, path: string, key: string): boolean {
	if (key.trim().length === 0) {
		issues.add(path, "expected a non-empty name");
		return false;
	}
	if (key === "__proto__") {
		issues.add(`${path}.${key}`, "reserved name");
		return false;
	}
	return true;
}

/** `safety.homeReads`: per-caller home read modes and what `listed` shows back. */
export function validateHomeReads(issues: Issues, value: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "safety.homeReads", value, ["main", "workers", "roots", "toolchains"]);
	if (!raw) return;
	const next = settings.safety.homeReads;
	const read = fieldReader(issues, "safety.homeReads", raw, next);
	read.oneOf("main", HOME_READ_MODES);
	read.oneOf("workers", HOME_READ_MODES);
	if ("roots" in raw) {
		const parsed = expectStringArray(issues, "safety.homeReads.roots", raw.roots);
		if (parsed !== undefined) {
			next.roots = parsed.filter((root) => {
				const problem = homeReadRootProblem(root);
				if (problem !== null) issues.add("safety.homeReads.roots", `${root}: ${problem}`);
				return problem === null;
			});
		}
	}
	if ("toolchains" in raw) {
		const parsed = expectStringArray(issues, "safety.homeReads.toolchains", raw.toolchains);
		if (parsed !== undefined) {
			next.toolchains = parsed.filter((name): name is (typeof HOME_READ_TOOLCHAINS)[number] => {
				const known = (HOME_READ_TOOLCHAINS as readonly string[]).includes(name);
				if (!known)
					issues.add(
						"safety.homeReads.toolchains",
						`${name}: unknown toolchain (known: ${HOME_READ_TOOLCHAINS.join(", ")})`,
					);
				return known;
			});
		}
	}
}

/** `safety.egress`: per-caller shell egress and the upstream proxy. */
export function validateEgress(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "safety.egress", rawValue, ["main", "workers", "upstreamProxy"]);
	if (!raw) return;
	for (const caller of ["main", "workers"] as const) {
		if (!(caller in raw)) continue;
		const path = `safety.egress.${caller}`;
		const value = expectMap(issues, path, raw[caller], ["mode", "allow", "presets"]);
		if (!value) continue;
		const next = settings.safety.egress[caller];
		fieldReader(issues, path, value, next).oneOf("mode", EGRESS_MODES);
		if ("allow" in value) {
			const parsed = expectStringArray(issues, `${path}.allow`, value.allow);
			if (parsed !== undefined) {
				next.allow = parsed.filter((entry) => {
					const origin = parseEgressAllowEntry(entry);
					if (typeof origin === "string") issues.add(`${path}.allow`, `${JSON.stringify(entry)}: ${origin}`);
					return typeof origin !== "string";
				});
			}
		}
		if ("presets" in value) {
			const parsed = expectStringArray(issues, `${path}.presets`, value.presets);
			if (parsed !== undefined) {
				next.presets = parsed.filter((name): name is (typeof EGRESS_PRESET_NAMES)[number] => {
					const known = (EGRESS_PRESET_NAMES as readonly string[]).includes(name);
					if (!known) issues.add(`${path}.presets`, `${name}: unknown preset (known: ${EGRESS_PRESET_NAMES.join(", ")})`);
					return known;
				});
			}
		}
	}
	if ("upstreamProxy" in raw) {
		if (raw.upstreamProxy === null) settings.safety.egress.upstreamProxy = null;
		else {
			const parsed = expectString(issues, "safety.egress.upstreamProxy", raw.upstreamProxy);
			if (parsed !== undefined) {
				// The value may carry credentials, so the diagnostic never repeats it.
				const problem = upstreamProxyProblem(parsed);
				if (problem !== null) issues.add("safety.egress.upstreamProxy", problem);
				else settings.safety.egress.upstreamProxy = parsed;
			}
		}
	}
}

export function validateSystemOne(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "systemOne", rawValue, ["engines"]);
	if (!raw) return;
	const next = settings.systemOne;
	if ("engines" in raw) {
		const rawEngines = expectMap(issues, "systemOne.engines", raw.engines);
		if (rawEngines) {
			const engines: PancodeSettings["systemOne"]["engines"] = {};
			for (const [name, entry] of Object.entries(rawEngines)) {
				const path = `systemOne.engines.${name}`;
				if (!acceptedMapKey(issues, "systemOne.engines", name)) continue;
				const value = expectMap(issues, path, entry, ["kind", "connection", "model", "profile"]);
				if (!value) continue;
				const kind = expectEnum(issues, `${path}.kind`, value.kind, SYSTEM_ONE_ENGINE_KINDS);
				const connection = expectString(issues, `${path}.connection`, value.connection);
				if (kind === undefined || connection === undefined) continue;
				// A binding to a connection nobody configured would fail at the call site,
				// where nothing connects the failure back to this line.
				if (!settings.connections.some((entry) => entry.id === connection)) {
					issues.add(`${path}.connection`, `connection '${connection}' is not defined in connections`);
					continue;
				}
				const engine: PancodeSettings["systemOne"]["engines"][string] = { kind, connection: connection };
				fieldReader(issues, path, value, engine).str("model");
				if ("profile" in value) {
					// An unknown profile is refused rather than read as generic: it would ask
					// the model questions its contract was never checked against.
					const profile = expectEnum(issues, `${path}.profile`, value.profile, PROFILE_IDS);
					if (profile !== undefined && kind !== "systemone")
						issues.add(`${path}.profile`, "only a systemone engine has a capability profile");
					else if (profile !== undefined) engine.profile = profile;
				}
				engines[name] = engine;
			}
			next.engines = engines;
		}
	}
}

const TELEMETRY_CAPTURE_FLAGS = ["content", "deltas", "providerHeaders", "busTrace"] as const;

export function validateTelemetry(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "telemetry", rawValue, ["mode", "research"]);
	if (!raw) return;
	const next = settings.telemetry;
	fieldReader(issues, "telemetry", raw, next).oneOf("mode", ["standard", "research"] as const);
	if (!("research" in raw)) return;
	const research = expectMap(issues, "telemetry.research", raw.research, TELEMETRY_CAPTURE_FLAGS);
	if (research) fieldReader(issues, "telemetry.research", research, next.research).bool(...TELEMETRY_CAPTURE_FLAGS);
}

function validateRouteEntries(
	issues: Issues,
	prefix: string,
	rawValue: unknown,
	settings: PancodeSettings,
	allowUse: boolean,
	knownAgents?: ReadonlySet<string>,
): { entries: RouteSetRaw; use: string | null } {
	const parsed = parseRouteTable(rawValue);
	for (const issue of parsed.issues) {
		const path = issue.key === "(root)" ? prefix : `${prefix}.${issue.key}`;
		issues.add(path, issue.message);
	}
	const connectionIds = new Set(settings.connections.map((entry) => entry.id));
	const externalAgentIds = new Set(settings.integrations.externalAgents.entries.map((entry) => entry.id));
	const activeKnownAgents = knownAgents ?? knownAgentsSource?.();
	const isKnownAgent = (agentId: string): boolean =>
		externalAgentIds.has(agentId) || activeKnownAgents === undefined || activeKnownAgents.has(agentId);

	const entries: RouteSetRaw = {};
	for (const [key, entry] of Object.entries(parsed.table.routes)) {
		const path = `${prefix}.${key}`;
		const isNonAgent = NON_AGENT_ROUTE_KEYS.has(key);
		const isAgentGroup = AGENT_GROUP_ROUTE_KEYS.has(key);
		if (!isNonAgent && !isAgentGroup) {
			if (RESERVED_ROUTE_NAMES.has(key)) {
				issues.add(path, `'${key}' is a reserved route name and cannot be routed`);
				continue;
			}
			if (!isKnownAgent(key)) {
				issues.addNotice(path, `unknown agent '${key}'; route skipped`);
				continue;
			}
		}
		if (entry.order === "measured" && isNonAgent) {
			issues.add(path, "order: measured is only valid on agent roles");
			continue;
		}
		for (const target of entry.to) {
			if (target === "main") continue;
			if (target.connection.startsWith("acp:")) {
				const peerId = target.connection.slice("acp:".length);
				if (!peerId || !externalAgentIds.has(peerId)) {
					issues.add(path, `unknown external agent '${peerId}'`);
				}
				continue;
			}
			if (!connectionIds.has(target.connection)) {
				issues.add(path, `unknown connection '${target.connection}'`);
			}
		}
		entries[key] = formatRouteEntry(entry);
	}
	for (const [job, agent] of Object.entries(parsed.table.tasks)) {
		const path = `${prefix}.task.${job}`;
		if (RESERVED_ROUTE_NAMES.has(agent)) {
			issues.add(path, `'${agent}' is a reserved route name and cannot name a task agent`);
			continue;
		}
		if (!isKnownAgent(agent)) {
			issues.addNotice(path, `unknown agent '${agent}'; route skipped`);
			continue;
		}
		entries[`task.${job}`] = agent;
	}
	let use: string | null = null;
	if (!allowUse) {
		if (parsed.use !== null || (isRecord(rawValue) && Object.hasOwn(rawValue, "use"))) {
			issues.add(`${prefix}.use`, "a route set cannot contain 'use'");
		}
	} else if (parsed.use !== null) {
		if (Object.hasOwn(settings.routeSets, parsed.use)) use = parsed.use;
		else issues.add(`${prefix}.use`, `no route set named '${parsed.use}'`);
	}
	return { entries, use };
}

/** `routeSets`: named route tables with the same shape as `routes`, without `use`. */
export function validateRouteSets(
	issues: Issues,
	rawValue: unknown,
	settings: PancodeSettings,
	knownAgents?: ReadonlySet<string>,
): void {
	if (!isRecord(rawValue)) {
		issues.add("routeSets", `expected a map, got ${describe(rawValue)}`);
		return;
	}
	const out: RouteSetsRaw = {};
	for (const [rawName, rawBody] of Object.entries(rawValue)) {
		const name = rawName.trim();
		if (!name) {
			issues.add("routeSets", "empty route set name");
			continue;
		}
		if (RESERVED_SET_NAMES.has(name)) {
			issues.add("routeSets", `'${name}' is a reserved name and cannot name a route set`);
			continue;
		}
		const path = `routeSets.${name}`;
		if (!isRecord(rawBody)) {
			issues.add(path, `expected a map, got ${describe(rawBody)}`);
			continue;
		}
		out[name] = validateRouteEntries(issues, path, rawBody, settings, false, knownAgents).entries;
	}
	settings.routeSets = out;
}

/** `routes`: role/group entries, optional `use`, and `task.<job>` agent mappings, parsed through `parseRouteTable`. */
export function validateRoutes(
	issues: Issues,
	rawValue: unknown,
	settings: PancodeSettings,
	knownAgents?: ReadonlySet<string>,
): void {
	if (!isRecord(rawValue)) {
		issues.add("routes", `expected a map, got ${describe(rawValue)}`);
		return;
	}
	const { entries, use } = validateRouteEntries(issues, "routes", rawValue, settings, true, knownAgents);
	const out: RouteTableRaw = { ...entries };
	if (use !== null) out.use = use;
	settings.routes = out;
}

export function validatePrompts(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "prompts", rawValue, ["profile"]);
	if (raw) fieldReader(issues, "prompts", raw, settings.prompts).oneOf("profile", ["v1", "v2"] as const);
}

export function validateModels(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "models", rawValue);
	if (!raw) return;
	const models: PancodeSettings["models"] = {};
	for (const [modelId, rawEntry] of Object.entries(raw)) {
		const path = `models.${modelId}`;
		if (modelId.trim().length === 0) {
			issues.add("models", "empty model id");
			continue;
		}
		const entry = expectMap(issues, path, rawEntry, ["tier"]);
		if (!entry || !("tier" in entry)) continue;
		const tier = expectEnum(issues, `${path}.tier`, entry.tier, MODEL_TIERS);
		if (tier !== undefined) models[modelId] = { tier };
	}
	settings.models = models;
}

export function validateReport(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "report", rawValue, ["offers"]);
	if (raw) fieldReader(issues, "report", raw, settings.report).oneOf("offers", ["ask", "off"] as const);
}

function validateStoreS3(issues: Issues, rawValue: unknown): StoreS3Setting | null {
	const raw = expectMap(issues, "store.s3", rawValue, [
		"endpoint",
		"region",
		"bucket",
		"prefix",
		"accessKeyId",
		"pathStyle",
	]);
	if (!raw) return null;
	let endpoint = expectString(issues, "store.s3.endpoint", raw.endpoint);
	if (endpoint !== undefined) {
		let url: URL | null = null;
		try {
			url = new URL(endpoint);
		} catch {
			url = null;
		}
		if (
			url === null ||
			(url.protocol !== "http:" && url.protocol !== "https:") ||
			url.pathname !== "/" ||
			url.search !== "" ||
			url.hash !== "" ||
			url.username !== "" ||
			url.password !== ""
		) {
			issues.add("store.s3.endpoint", "expected http(s)://host[:port] with no credentials, path, query, or fragment");
			endpoint = undefined;
		}
	}
	const region = "region" in raw ? expectString(issues, "store.s3.region", raw.region) : "us-east-1";
	let bucket = expectString(issues, "store.s3.bucket", raw.bucket);
	if (bucket !== undefined && (!/^[A-Za-z0-9._-]+$/u.test(bucket) || bucket === "." || bucket === "..")) {
		issues.add("store.s3.bucket", "expected a bucket name of letters, digits, '.', '_' and '-'");
		bucket = undefined;
	}
	const accessKeyId = expectString(issues, "store.s3.accessKeyId", raw.accessKeyId);
	let prefix: string | undefined = "";
	if ("prefix" in raw) {
		if (typeof raw.prefix !== "string") {
			issues.add("store.s3.prefix", `expected a string, got ${describe(raw.prefix)}`);
			prefix = undefined;
		} else {
			const problem = validateS3Prefix(raw.prefix);
			if (problem !== null) {
				issues.add("store.s3.prefix", problem);
				prefix = undefined;
			} else prefix = raw.prefix;
		}
	}
	const pathStyle = "pathStyle" in raw ? expectBoolean(issues, "store.s3.pathStyle", raw.pathStyle) : false;
	if (
		endpoint === undefined ||
		region === undefined ||
		bucket === undefined ||
		accessKeyId === undefined ||
		prefix === undefined ||
		pathStyle === undefined
	)
		return null;
	return { endpoint: endpoint.replace(/\/$/u, ""), region, bucket, prefix, accessKeyId, pathStyle };
}

function validateStoreShared(issues: Issues, rawValue: unknown): StoreSharedSetting | null {
	const raw = expectMap(issues, "store.shared", rawValue, ["root"]);
	if (!raw) return null;
	const root = expectString(issues, "store.shared.root", raw.root);
	if (root === undefined) return null;
	if (!isAbsolute(root)) {
		issues.add("store.shared.root", `expected an absolute path, got ${root}`);
		return null;
	}
	return { root };
}

export function validateStore(issues: Issues, rawValue: unknown, settings: PancodeSettings): void {
	const raw = expectMap(issues, "store", rawValue, ["projectId", "backend", "shared", "s3", "roots", "placement"]);
	if (!raw) return;
	fieldReader(issues, "store", raw, settings.store).oneOf("backend", STORE_BACKEND_KINDS);
	if ("shared" in raw && raw.shared !== null) settings.store.shared = validateStoreShared(issues, raw.shared);
	if ("s3" in raw && raw.s3 !== null) settings.store.s3 = validateStoreS3(issues, raw.s3);
	const backend = settings.store.backend;
	if (backend === "shared" && settings.store.shared === null && !("shared" in raw && raw.shared !== null))
		issues.add("store.shared", "expected the shared folder's root when store.backend is shared");
	if (backend === "s3" && settings.store.s3 === null && !("s3" in raw && raw.s3 !== null))
		issues.add("store.s3", "expected the bucket's endpoint, region, bucket and accessKeyId when store.backend is s3");
	if (backend !== "local") {
		const placement = raw.placement;
		const placed =
			isRecord(placement) && Object.values(placement).some((rules) => isRecord(rules) && Object.keys(rules).length > 0);
		if (Array.isArray(raw.roots) && raw.roots.length > 0)
			issues.add("store.roots", `local store roots do not apply when store.backend is ${backend}`);
		if (placed) issues.add("store.placement", `store placement does not apply when store.backend is ${backend}`);
	}
	if ("projectId" in raw) {
		const id = expectString(issues, "store.projectId", raw.projectId);
		if (id !== undefined) {
			const problem = validateStoreProjectId(id);
			if (problem !== null) issues.add("store.projectId", problem);
			else settings.store.projectId = id;
		}
	}
	let rootsValid = true;
	if ("roots" in raw) {
		if (!Array.isArray(raw.roots)) {
			issues.add("store.roots", `expected a list, got ${describe(raw.roots)}`);
			rootsValid = false;
		} else {
			const roots: PancodeSettings["store"]["roots"] = [];
			raw.roots.forEach((rawEntry, index) => {
				const path = `store.roots[${index}]`;
				const entry = expectMap(issues, path, rawEntry, ["name", "path", "durable", "purge"]);
				if (!entry) {
					rootsValid = false;
					return;
				}
				const name = expectString(issues, `${path}.name`, entry.name);
				const dir = expectString(issues, `${path}.path`, entry.path);
				const durable = "durable" in entry ? expectBoolean(issues, `${path}.durable`, entry.durable) : true;
				let purge: string | null = null;
				if ("purge" in entry && entry.purge !== null) {
					const parsed = expectString(issues, `${path}.purge`, entry.purge);
					if (parsed === undefined) rootsValid = false;
					else purge = parsed;
				}
				if (name === undefined || dir === undefined || durable === undefined) {
					rootsValid = false;
					return;
				}
				roots.push({ name, path: dir, durable, purge });
			});
			if (rootsValid && roots.length > 0) {
				const problem = validateStoreRoots(roots);
				if (problem !== null) {
					issues.add("store.roots", problem);
					rootsValid = false;
				}
			}
			if (rootsValid) settings.store.roots = roots;
		}
	}
	if (!("placement" in raw)) return;
	const placement = expectMap(issues, "store.placement", raw.placement, ["byTag", "byClass"]);
	if (!placement) return;
	const byTag = "byTag" in placement ? expectStringRecord(issues, "store.placement.byTag", placement.byTag) : {};
	const byClassRaw =
		"byClass" in placement ? expectStringRecord(issues, "store.placement.byClass", placement.byClass) : {};
	if (byTag === undefined || byClassRaw === undefined || !rootsValid) return;
	const byClass: PancodeSettings["store"]["placement"]["byClass"] = {};
	for (const [tagClass, root] of Object.entries(byClassRaw)) {
		const known = STORE_TAG_CLASSES.find((candidate) => candidate === tagClass);
		if (known === undefined) {
			issues.add(`store.placement.byClass.${tagClass}`, `expected one of ${STORE_TAG_CLASSES.join(", ")}`);
			return;
		}
		byClass[known] = root;
	}
	const rootNames =
		settings.store.roots.length > 0 ? settings.store.roots.map((root) => root.name) : [STORE_DEFAULT_ROOT_NAME];
	const problem = validatePlacementRules({ byTag, byClass }, rootNames);
	if (problem !== null) {
		issues.add("store.placement", problem);
		return;
	}
	settings.store.placement = { byTag, byClass };
}
