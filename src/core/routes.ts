// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Routes: which model answers each role. A role is anything that makes model calls: `main`, a side role such as
 * `memory` or `judge`, or an agent. A route pairs a role, or one of its groups, with an ordered list of targets, and
 * the same table shape exists at every scope. `resolveRoute` is the one resolver: it walks the scopes narrowest first
 * and returns the targets together with every step it took, so a caller can always say why a call went where it went.
 * Pure: the caller supplies the layers and the test of whether a target can serve a role here.
 */

import { isRecord } from "./type-guards.js";
import type { ThinkingLevel } from "./views/thinking-levels.js";
import { THINKING_LEVELS } from "./views/thinking-levels.js";

/** A parsed `connection[/model][:thinking]`. */
export interface RouteTarget {
	connection: string;
	/** Null takes the connection's default model. */
	model: string | null;
	/** Null when the route names none; the consumer keeps its own level. */
	thinkingLevel: ThinkingLevel | null;
}

/** `listed` tries an entry's targets as written; `measured` lets run history reorder them. */
export type RouteOrder = "listed" | "measured";

/** One route as a settings file, a thread, a session or a call writes it. */
export interface RouteEntry {
	/** The route first, then its fallbacks; `main` follows the main route. Empty for an entry that only places or turns off. */
	to: ReadonlyArray<RouteTarget | "main">;
	/** The role makes no calls. */
	off: boolean;
	/** Fleet hosts an agent may run on, preferred first. Empty leaves placement to a wider entry. */
	hosts: ReadonlyArray<string>;
	order: RouteOrder;
}

export interface RouteTable {
	/** Keyed by a role id or a group: `main`, `side`, `agents`, `agents.fast`, `memory`, `coder`. */
	routes: Readonly<Record<string, RouteEntry>>;
	/** `task.<job>` entries: the agent a job dispatches. */
	tasks: Readonly<Record<string, string>>;
}

/** Narrowest first. `default` is the table the defaults policy computes from the connections. */
export const ROUTE_SCOPES = [
	"call",
	"session",
	"team",
	"thread",
	"project.local",
	"project",
	"user",
	"default",
] as const;
export type RouteScope = (typeof ROUTE_SCOPES)[number];
/** Scopes that choose the running session's `main`: an unusable one fails loudly and never falls through to a saved route. */
export const LIVE_MAIN_SCOPES: ReadonlySet<RouteScope> = new Set(["call", "session", "team"]);

export interface RouteLayer {
	scope: RouteScope;
	table: RouteTable;
	/** The route set this scope names with `use`. The scope's own entry for a key replaces the set's. */
	set?: { name: string; table: RouteTable };
	/** A lane's routes that its launch flags gave and nobody changed since; they rank below its lead's `team` (#99). */
	launch?: true;
	/** A lane's copy of its lead's `team` table, which only the lead can change (#99). */
	received?: true;
	/** The one target a single attempt was given, which nobody named; the routes behind it may still take over. */
	pinned?: true;
}

export const ROLE_WANTS = ["fast", "balanced", "deep"] as const;
/** How much model a role needs; an agent's is its recipe's `latencyClass`. */
export type RoleWant = (typeof ROLE_WANTS)[number];
/** The request a role sends: a chat completion, a typed decision or an embedding. */
export type RoleVerb = "chat" | "decide" | "embed";

export interface RoleSpec {
	id: string;
	group: "main" | "side" | "agents";
	wants: RoleWant;
	/** A target serves the role when its runtime implements one of these, preferred first. */
	verbs: ReadonlyArray<RoleVerb>;
	tools: boolean;
	images: boolean;
	/**
	 * The main turn waits on this role's answer, so a failed route falls back to the main route once, announced. A role
	 * that runs beside the main turn stops instead, since a fallback would take the main model's slot.
	 */
	fallsBackToMain: boolean;
}

const role = (
	id: string,
	group: RoleSpec["group"],
	wants: RoleWant,
	verbs: ReadonlyArray<RoleVerb>,
	flags: Partial<Pick<RoleSpec, "tools" | "images" | "fallsBackToMain">> = {},
): RoleSpec => ({ id, group, wants, verbs, tools: false, images: false, fallsBackToMain: false, ...flags });

export const MAIN_ROLE: RoleSpec = role("main", "main", "deep", ["chat"], { tools: true });

/** Every role PanCode itself runs beside the main turn. Agents are roles too; theirs come from `agentRole`. */
export const SIDE_ROLES: ReadonlyArray<RoleSpec> = [
	role("memory", "side", "fast", ["chat"]),
	role("compaction", "side", "fast", ["chat"], { fallsBackToMain: true }),
	role("judge", "side", "fast", ["chat"], { fallsBackToMain: true }),
	role("triage", "side", "fast", ["decide", "chat"]),
	role("title", "side", "fast", ["chat"]),
	role("suggest", "side", "fast", ["chat"]),
	role("vision", "side", "fast", ["chat"], { images: true }),
	role("decide", "side", "fast", ["decide", "chat"]),
	role("embed", "side", "fast", ["embed"]),
	role("comms", "side", "fast", ["chat"], { tools: true }),
];

/** Names a route table gives a meaning to, so no agent or connection may take one as its id. */
export const RESERVED_ROUTE_NAMES: ReadonlySet<string> = new Set([
	"main",
	"off",
	"use",
	"description",
	"side",
	"agents",
	"task",
	...ROLE_WANTS.map((want) => `agents.${want}`),
	...SIDE_ROLES.map((spec) => spec.id),
]);

/** `routes.<key>`: one entry of `routes` (a role, group, `use`, or `task.<job>`), the single-route edit configure_pancode offers. */
export function routeKeyOf(path: string): string | null {
	if (!path.startsWith("routes.")) return null;
	const key = path.slice("routes.".length);
	if (
		!key ||
		key !== key.trim() ||
		/\s/u.test(key) ||
		key === "__proto__" ||
		key === "constructor" ||
		key === "prototype"
	)
		return null;
	return key;
}

/** The role a dispatched agent holds. */
export function agentRole(id: string, wants: RoleWant): RoleSpec {
	return role(id, "agents", wants, ["chat"], { tools: true });
}

/**
 * The table keys that can route a role, most specific first. `embed` and `decide` answer only to their own name: `side`
 * names a chat model, which cannot embed and would make every typed decision a model call.
 */
export function routeKeys(spec: RoleSpec): string[] {
	if (spec.group === "main") return ["main"];
	if (spec.id === "embed" || spec.id === "decide") return [spec.id];
	if (spec.group === "side") return [spec.id, "side"];
	return [spec.id, `agents.${spec.wants}`, "agents"];
}

/**
 * Strip an optional `:thinkingLevel` suffix. Only the known levels are recognised; anything else is part of the model
 * id, which can legitimately contain colons (OpenRouter's `model:exacto`).
 */
export function splitThinkingSuffix(pattern: string): { base: string; thinkingLevel?: ThinkingLevel } {
	const idx = pattern.lastIndexOf(":");
	if (idx === -1) return { base: pattern };
	const suffix = pattern.slice(idx + 1).trim();
	if (!(THINKING_LEVELS as ReadonlyArray<string>).includes(suffix)) return { base: pattern };
	const base = pattern.slice(0, idx).trim();
	return base ? { base, thinkingLevel: suffix as ThinkingLevel } : { base: pattern };
}

/** Parse `connection[/model][:thinking]`; null for an empty connection. The model keeps every later slash. */
export function parseRouteTarget(text: string): RouteTarget | null {
	const { base, thinkingLevel } = splitThinkingSuffix(text.trim());
	const slash = base.indexOf("/");
	const connection = (slash === -1 ? base : base.slice(0, slash)).trim();
	const model = slash === -1 ? "" : base.slice(slash + 1).trim();
	if (!connection) return null;
	return { connection, model: model || null, thinkingLevel: thinkingLevel ?? null };
}

export function formatRouteTarget(target: RouteTarget): string {
	return `${target.connection}${target.model ? `/${target.model}` : ""}${target.thinkingLevel ? `:${target.thinkingLevel}` : ""}`;
}

export interface RouteIssue {
	key: string;
	message: string;
}

const strings = (value: unknown): string[] | null =>
	typeof value === "string"
		? [value]
		: Array.isArray(value) && value.every((item) => typeof item === "string")
			? (value as string[])
			: null;

/** One entry from its settings value: a target, a list of targets, or `{ to, host, order }`. A string is why it is not one. */
function parseRouteEntry(value: unknown): RouteEntry | string {
	const record = isRecord(value) ? value : { to: value };
	for (const key of Object.keys(record))
		if (key !== "to" && key !== "host" && key !== "order")
			return `unknown key '${key}'; a route takes to, host and order`;
	const texts = record.to === undefined ? [] : strings(record.to);
	const hosts = record.host === undefined ? [] : strings(record.host);
	if (texts === null) return "to is a target or a list of targets";
	if (hosts === null || hosts.some((host) => host.trim() === "")) return "host is a fleet host id or a list of them";
	if (record.order !== undefined && record.order !== "listed" && record.order !== "measured")
		return "order is listed or measured";
	const off = texts.some((text) => text.trim() === "off");
	if (off && (texts.length > 1 || hosts.length > 0)) return "off stands alone";
	const to: Array<RouteTarget | "main"> = [];
	for (const text of off ? [] : texts) {
		const target = text.trim() === "main" ? "main" : parseRouteTarget(text);
		if (target === null) return `'${text}' is not connection[/model][:thinking], main or off`;
		to.push(target);
	}
	if (!off && to.length === 0 && hosts.length === 0) return "a route names a target, a host or off";
	return {
		to,
		off,
		hosts: hosts.map((host) => host.trim()),
		order: record.order === "measured" ? "measured" : "listed",
	};
}

/**
 * A `routes` map or named route set. `use` selects a set, `description` describes one, and `task.<job>` names
 * the agent a job dispatches. An entry that does not parse is reported and left out so wider scopes still apply.
 */
export function parseRouteTable(raw: unknown): {
	table: RouteTable;
	use: string | null;
	description: string | null;
	issues: RouteIssue[];
} {
	const routes: Record<string, RouteEntry> = {};
	const tasks: Record<string, string> = {};
	const issues: RouteIssue[] = [];
	let use: string | null = null;
	let description: string | null = null;
	if (raw !== undefined && raw !== null && !isRecord(raw)) issues.push({ key: "(root)", message: "routes is a map" });
	for (const [key, value] of Object.entries(isRecord(raw) ? raw : {})) {
		// YAML keeps these as own keys, and a role lookup must never reach Object.prototype.
		if (key === "__proto__" || key === "constructor" || key === "prototype") {
			issues.push({ key, message: "not a role name" });
		} else if (key === "use") {
			if (typeof value === "string" && value.trim() !== "") use = value.trim();
			else if (value !== null) issues.push({ key, message: "use names a route set" });
		} else if (key === "description") {
			if (typeof value === "string") description = value.trim() || null;
			else if (value !== null) issues.push({ key, message: "description must be a string" });
		} else if (key.startsWith("task.")) {
			if (typeof value === "string" && value.trim() !== "" && key.length > "task.".length)
				tasks[key.slice("task.".length)] = value.trim();
			else issues.push({ key, message: "a task route names an agent" });
		} else {
			const entry = parseRouteEntry(value);
			if (typeof entry === "string") issues.push({ key, message: entry });
			else routes[key] = entry;
		}
	}
	return { table: { routes, tasks }, use, description, issues };
}

export interface RouteContext {
	/** Narrowest first, ending with the computed defaults. */
	layers: ReadonlyArray<RouteLayer>;
	/** Why `target` cannot serve `role` here (its connection is absent, its runtime lacks the verb), or null when it can. */
	unusable(target: RouteTarget, role: RoleSpec, origin?: RouteOrigin): string | null;
	/**
	 * The model a connection serves when a target names none. With it `litellm` and `litellm/<its default>` are one
	 * slot, so a chain never lists the slot that just failed as its own fallback.
	 */
	defaultModel?(connection: string): string | null;
}

/** Where an entry was found. */
export interface RouteOrigin {
	scope: RouteScope;
	key: string;
	/** The route set that supplied the entry, when the scope's `use` did. */
	set?: string;
}

/** One target the resolver looked at. */
export interface RouteStep extends RouteOrigin {
	/** The target as written: a route, `main` or `off`. */
	target: string;
	/** Why it was passed over; null when it was taken. */
	skipped: string | null;
	/** The main route a waited-on role falls back to, which the entry itself does not list. */
	implicit?: true;
}

/** Reserved prefix marking a live-fact ordering clause carried in `RouteResolution.reasons`. */
export const LIVE_ROUTE_REASON_PREFIX = "Live: ";
/** Delimiter joining a live-fact clause with a target's measured history reason. */
const LIVE_ROUTE_REASON_SEPARATOR = " | ";

/** Split one `RouteResolution.reasons` entry into its optional live clause and optional history text. */
export function splitRouteReason(reason: string): { live: string | null; history: string | null } {
	if (!reason.startsWith(LIVE_ROUTE_REASON_PREFIX)) return { live: null, history: reason };
	const sep = reason.indexOf(LIVE_ROUTE_REASON_SEPARATOR);
	if (sep === -1) return { live: reason, history: null };
	const live = reason.slice(0, sep);
	const history = reason.slice(sep + LIVE_ROUTE_REASON_SEPARATOR.length);
	return { live, history: history.length > 0 ? history : null };
}

/** Combine a live clause with an optional measured history reason on the same target entry. */
export function combineRouteReason(live: string, history?: string | null): string {
	return history !== undefined && history !== null && history.length > 0
		? `${live}${LIVE_ROUTE_REASON_SEPARATOR}${history}`
		: live;
}

/** A role's route and the whole account of how it was reached. Carried on the call record and shown by every surface. */
export interface RouteResolution {
	role: string;
	/** `unrouted`: no scope, the defaults included, names a target that can serve the role. The caller fails loudly. */
	status: "routed" | "off" | "unrouted";
	/** The route first, then its fallbacks in the order to try them. */
	targets: ReadonlyArray<RouteTarget>;
	order: RouteOrder;
	/**
	 * Ordering reasons: per-target history reasons aligned with `targets` when `order === "measured"` (with any live
	 * move prefixed onto index 0 via `LIVE_ROUTE_REASON_SEPARATOR`), or a single `Live:` clause when `order === "listed"`
	 * was reordered by live facts.
	 */
	reasons?: ReadonlyArray<string>;
	hosts: ReadonlyArray<string>;
	/** Where `hosts` came from; null when no entry places the role. */
	placedBy: RouteOrigin | null;
	steps: ReadonlyArray<RouteStep>;
}

export function* entriesFor(keys: ReadonlyArray<string>, layers: ReadonlyArray<RouteLayer>) {
	for (const layer of layers) {
		for (const key of keys) {
			const own = Object.hasOwn(layer.table.routes, key) ? layer.table.routes[key] : undefined;
			const shared =
				own === undefined && layer.set !== undefined && Object.hasOwn(layer.set.table.routes, key)
					? layer.set.table.routes[key]
					: undefined;
			const entry = own ?? shared;
			if (entry === undefined) continue;
			const origin: RouteOrigin = {
				scope: layer.scope,
				key,
				...(shared !== undefined && layer.set !== undefined ? { set: layer.set.name } : {}),
			};
			yield { entry, origin, pinned: layer.pinned === true };
		}
	}
}

/**
 * The route of a role. The narrowest scope that names the role or one of its groups wins, and inside a scope the role's
 * own name beats its group. An entry none of whose targets can serve the role here is skipped with the reason, so a
 * settings file shared across machines still routes on each. Placement resolves the same way, on its own: the first
 * entry that names hosts places the role, whichever entry routes it.
 */
export function resolveRoute(spec: RoleSpec, context: RouteContext): RouteResolution {
	const keys = routeKeys(spec);
	const modelOf = (target: RouteTarget) => target.model ?? context.defaultModel?.(target.connection) ?? null;
	const sameTarget = (a: RouteTarget, b: RouteTarget): boolean =>
		a.connection === b.connection && modelOf(a) === modelOf(b);
	const main = spec.group === "main" ? null : (resolveRoute(MAIN_ROLE, context).targets[0] ?? null);
	const steps: RouteStep[] = [];
	let hosts: ReadonlyArray<string> = [];
	let placedBy: RouteOrigin | null = null;
	for (const { entry, origin } of entriesFor(keys, context.layers)) {
		if (entry.hosts.length > 0) {
			hosts = entry.hosts;
			placedBy = origin;
			break;
		}
	}
	const resolved = (
		status: RouteResolution["status"],
		targets: RouteTarget[] = [],
		order: RouteOrder = "listed",
	): RouteResolution => ({ role: spec.id, status, targets, order, hosts, placedBy, steps });
	for (const { entry, origin, pinned } of entriesFor(keys, context.layers)) {
		if (entry.off) {
			steps.push({ ...origin, target: "off", skipped: null });
			return resolved("off");
		}
		const targets: RouteTarget[] = [];
		for (const ref of entry.to) {
			const target = ref === "main" ? main : ref;
			const skipped =
				target === null
					? spec.group === "main"
						? "main cannot follow itself"
						: "main has no route"
					: targets.some((taken) => sameTarget(taken, target))
						? "listed twice"
						: context.unusable(target, spec, origin);
			steps.push({ ...origin, target: ref === "main" ? "main" : formatRouteTarget(ref), skipped });
			if (skipped === null && target !== null) targets.push(target);
		}
		if (targets.length === 0) {
			// An agent's route named for this call never hands the task to a connection the user did not name.
			const named =
				spec.group === "main"
					? LIVE_MAIN_SCOPES.has(origin.scope)
					: spec.group === "agents" && origin.scope === "call" && origin.set === undefined && !pinned;
			if (named && entry.to.length > 0) {
				return resolved("unrouted");
			}
			continue;
		}
		if (spec.fallsBackToMain && main !== null && !targets.some((taken) => sameTarget(taken, main))) {
			const skipped = context.unusable(main, spec);
			steps.push({ ...origin, target: "main", skipped, implicit: true });
			// The role named no thinking level, so it keeps its own instead of taking main's. A written `main` follows main.
			if (skipped === null) targets.push({ ...main, thinkingLevel: null });
		}
		return resolved("routed", targets, spec.group === "agents" ? entry.order : "listed");
	}
	return resolved("unrouted");
}

/** The agent a job dispatches: the narrowest scope's `task.<job>`, or null when no scope names one. */
export function resolveTaskAgent(
	job: string,
	layers: ReadonlyArray<RouteLayer>,
): (RouteOrigin & { agent: string }) | null {
	for (const layer of layers) {
		const own = Object.hasOwn(layer.table.tasks, job) ? layer.table.tasks[job] : undefined;
		const shared =
			own === undefined && layer.set !== undefined && Object.hasOwn(layer.set.table.tasks, job)
				? layer.set.table.tasks[job]
				: undefined;
		const agent = own ?? shared;
		if (agent === undefined) continue;
		return {
			agent,
			scope: layer.scope,
			key: `task.${job}`,
			...(shared !== undefined && layer.set !== undefined ? { set: layer.set.name } : {}),
		};
	}
	return null;
}

const originText = (origin: RouteOrigin): string =>
	`${origin.scope}: ${origin.key}${origin.set !== undefined ? ` in set ${origin.set}` : ""}`;

const skippedLines = (resolution: RouteResolution): string[] =>
	resolution.steps
		.filter((step) => step.skipped !== null)
		.map((step) => `  skipped ${originText(step)} -> ${step.target} (${step.skipped})`);

/** The account of a resolution in words, one line each: the route and where it came from, its fallbacks, what was skipped. */
export function explainRoute(resolution: RouteResolution): string[] {
	const head = resolution.steps.find((step) => step.skipped === null);
	const [route, ...fallbacks] = resolution.targets;
	if (head === undefined || resolution.status === "unrouted")
		return [`${resolution.role} has no route: no scope names a target that can serve it`, ...skippedLines(resolution)];
	if (route === undefined) return [`${resolution.role} is off [${originText(head)}]`];
	const waited = resolution.steps.some((step) => step.implicit === true && step.skipped === null);
	const lines = [`${resolution.role} -> ${formatRouteTarget(route)} [${originText(head)}]`];
	fallbacks.forEach((target, index) => {
		const last = index === fallbacks.length - 1;
		lines.push(`  then ${formatRouteTarget(target)}${waited && last ? " (the main turn waits on this role)" : ""}`);
	});
	const reasons = resolution.reasons ?? [];
	const seenLive = new Set<string>();
	for (const reason of reasons) {
		const { live } = splitRouteReason(reason);
		if (live !== null && !seenLive.has(live)) {
			seenLive.add(live);
			lines.push(`  ${live}`);
		}
	}
	if (resolution.order === "measured") {
		lines.push("  order follows run history");
		for (const [index, reason] of reasons.entries()) {
			const { history } = splitRouteReason(reason);
			if (history === null) continue;
			const target = resolution.targets[index];
			lines.push(target !== undefined ? `    ${formatRouteTarget(target)}: ${history}` : `    ${history}`);
		}
	}
	if (resolution.placedBy !== null)
		lines.push(`  host ${resolution.hosts.join(", then ")} [${originText(resolution.placedBy)}]`);
	return [...lines, ...skippedLines(resolution)];
}
