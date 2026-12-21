// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Whether a workload would fit, judged from observations alone (#107).
 *
 * Everything here is a pure function of its input: no clock, file, process or network. A fact that is missing, stale or
 * was never measured answers `unknown` and is never rounded to `fits`. The answer is a preview: it reserves nothing and
 * grants no authority, and dispatch admission judges again, under its own lock, when work starts.
 */

import { formatElapsed } from "../../core/format-time.js";
import { type QuotaReading, quotaDenial } from "../quota/index.js";
import { windowAppliesToModel } from "./quota-denial.js";

export type CapacityVerdict = "fits" | "blocked" | "unknown";

/** Host and route observations count for a day, the bound a recorded fleet check already has. */
const OBSERVATION_MAX_AGE_MS = 24 * 60 * 60_000;

export const CAPACITY_NOTICE =
	"Preview from cached observations. It grants no authority and reserves nothing; dispatch admission decides again when work starts.";

/** What a host is asked for, in the order an answer lists them. */
export const HOST_RESOURCES = ["disk", "memory", "cpu", "gpu", "vram"] as const;
export type HostResource = (typeof HOST_RESOURCES)[number];
const BYTES: ReadonlySet<HostResource> = new Set<HostResource>(["disk", "memory", "vram"]);

export interface WorkloadNeed {
	/** Workers running at once. Each holds one worker slot and one inference request. */
	workers: number;
	/** Totals for the whole workload on one host: bytes for disk, memory and vram, a count for cpu and gpu. */
	resources: Partial<Record<HostResource, number>>;
}

/** Null is a quantity nobody measured. */
export interface Headroom {
	total: number | null;
	free: number | null;
}

/** `used` is null when the lease store could not be read. */
interface SlotUse {
	limit: number;
	used: number | null;
}

export interface HostObservation {
	id: string;
	/** When the project check and the resources were observed; null when this host was never checked. */
	observedAt: string | null;
	/** `eligible` is null when the evidence is not about this build, connection and project. */
	project: { eligible: boolean | null; reason: string | null };
	/** Dated apart from the check, because a host can go offline after it. */
	reachable: { value: boolean; at: string } | null;
	slots: SlotUse;
	resources: Record<HostResource, Headroom>;
}

export interface RouteObservation {
	connection: string;
	model: string | null;
	/** Why the route cannot serve as configured; null when nothing in the settings or credentials stops it. */
	refusal: string | null;
	/** The newest time the connection was seen to answer. */
	answeredAt: string | null;
	/** The login or account whose allowance the route spends; `own-server` spends none, null when nothing reports one. */
	allowance: { pool: string } | "own-server" | null;
	/** Null when PanCode sets no request limit there. `assumed` marks a limit no probe or setting stated. */
	endpoint: (SlotUse & { key: string; assumed: boolean }) | null;
}

export interface CapacityObservations {
	nowMs: number;
	project: string;
	/** The path whose volume the workload writes to. */
	target: string;
	need: WorkloadNeed;
	/** The hosts this workload may be placed on, in placement order. */
	placement: ReadonlyArray<string>;
	/** Slots of the whole fleet pool, and why admission is draining, if it is. */
	admission: SlotUse & { draining: string | null };
	hosts: ReadonlyArray<HostObservation>;
	routes: ReadonlyArray<RouteObservation>;
	/** Why `routes` is empty although a session could still find a route; null when nothing could serve. */
	unrouted: string | null;
	/** The newest reading of each pool, keyed by pool id. */
	readings: ReadonlyMap<string, QuotaReading>;
}

interface Answer {
	status: CapacityVerdict;
	reason: string;
}

export interface CapacityCheck extends Answer {
	requirement: "project" | "reachable" | "workers" | HostResource | "route" | "allowance" | "concurrency" | "inference";
}

type Allowance = "finite" | "unlimited" | "unknown";

interface PoolAnswer extends Answer {
	allowance: Allowance;
	usedPct: number | null;
	/** The provider's own refusal, while it is fresh. */
	denial: { observedAt: string; resetsAt: string | null } | null;
	resetsAt: string | null;
}

const RANK: Readonly<Record<CapacityVerdict, number>> = { fits: 0, unknown: 1, blocked: 2 };
const fits = (reason: string): Answer => ({ status: "fits", reason });
const blocked = (reason: string): Answer => ({ status: "blocked", reason });
const unknown = (reason: string): Answer => ({ status: "unknown", reason });

function worst(checks: ReadonlyArray<Answer>): CapacityVerdict {
	return checks.reduce<CapacityVerdict>((held, { status }) => (RANK[status] > RANK[held] ? status : held), "fits");
}

/** Null for a missing or unreadable time, and for one ahead of the clock, which proves nothing about freshness. */
function ageOf(at: string | null, nowMs: number): number | null {
	const age = at === null ? Number.NaN : nowMs - Date.parse(at);
	return age >= 0 ? age : null;
}

function withinDay(ageMs: number | null): boolean {
	return ageMs !== null && ageMs <= OBSERVATION_MAX_AGE_MS;
}

function amount(resource: HostResource, value: number): string {
	return BYTES.has(resource) ? `${(value / 1024 ** 3).toFixed(1)} GiB` : String(value);
}

function resourceAnswer(resource: HostResource, need: number, { total, free }: Headroom): Answer {
	const needs = `needs ${amount(resource, need)}`;
	if (free !== null)
		return (need <= free ? fits : blocked)(`${needs}; ${amount(resource, free)} ${resource} free on this host`);
	if (total === null) return unknown(`${needs}; ${resource} is not measured on this host`);
	const has = `this host has ${amount(resource, total)} ${resource} in all`;
	return need > total ? blocked(`${needs}; ${has}`) : unknown(`${needs}; ${has}, and how much is free is not measured`);
}

function freeSlots({ limit, used }: SlotUse): number | null {
	return used === null ? null : Math.max(0, limit - used);
}

function workersAnswer(need: number, host: SlotUse, admission: CapacityObservations["admission"]): Answer {
	if (admission.draining !== null) return blocked(admission.draining);
	const own = freeSlots(host);
	const fleet = freeSlots(admission);
	if (own === null || fleet === null) return unknown("the worker slots in use could not be read");
	const [free, limit, where] =
		fleet < own ? [fleet, admission.limit, "in the whole fleet"] : [own, host.limit, "on this host"];
	return (need <= free ? fits : blocked)(`needs ${need}; ${free} of ${limit} worker slots free ${where}`);
}

function hostAnswer(host: HostObservation, input: CapacityObservations) {
	const { nowMs, need, admission } = input;
	const ageMs = ageOf(host.observedAt, nowMs);
	const current = withinDay(ageMs);
	const stale =
		ageMs === null
			? "this host has no check for this project"
			: `last checked ${formatElapsed(ageMs)} ago, and a check counts for one day`;
	const project = !current
		? unknown(host.project.reason ?? stale)
		: host.project.eligible === null
			? unknown(host.project.reason ?? "this host's check does not cover this project")
			: host.project.eligible
				? fits("this host can run workers for this project")
				: blocked(host.project.reason ?? "this host cannot run workers for this project");
	const seen = host.reachable !== null && withinDay(ageOf(host.reachable.at, nowMs)) ? host.reachable : null;
	const reachable =
		seen === null
			? unknown(stale)
			: (seen.value ? fits : blocked)(`${seen.value ? "answered" : "did not answer"} at ${seen.at}`);
	const checks: CapacityCheck[] = [
		{ requirement: "project", ...project },
		{ requirement: "reachable", ...reachable },
		{ requirement: "workers", ...workersAnswer(need.workers, host.slots, admission) },
	];
	for (const resource of HOST_RESOURCES) {
		const wanted = need.resources[resource];
		if (wanted === undefined) continue;
		const answer = current ? resourceAnswer(resource, wanted, host.resources[resource]) : unknown(stale);
		checks.push({ requirement: resource, ...answer });
	}
	return {
		id: host.id,
		placeable: input.placement.includes(host.id),
		status: worst(checks),
		observedAt: host.observedAt,
		ageMs,
		slots: { ...host.slots, free: freeSlots(host.slots) },
		resources: host.resources,
		checks,
	};
}

/** What one pool's reading says for one model, or for the pool as a whole when no model is given. */
function allowanceAnswer(reading: QuotaReading | undefined, nowMs: number, model?: string): PoolAnswer {
	const none = { usedPct: null, denial: null, resetsAt: null };
	if (reading === undefined)
		return { ...unknown("no fresh quota reading for this login"), allowance: "unknown", ...none };
	const windows = reading.windows.filter((window) => model === undefined || windowAppliesToModel(window, model));
	const measured = windows.flatMap((window) =>
		window.usedPct.kind === "measured" ? [{ pct: window.usedPct.value, resetsAt: window.resetsAt ?? null }] : [],
	);
	const fullest = measured.reduce<(typeof measured)[number] | null>(
		(top, window) => (top === null || window.pct > top.pct ? window : top),
		null,
	);
	const unlimited = windows.length > 0 && windows.every((window) => window.unlimited === true);
	const facts = {
		allowance: (unlimited ? "unlimited" : fullest === null ? "unknown" : "finite") as Allowance,
		usedPct: fullest?.pct ?? null,
		denial: null,
		resetsAt: fullest?.resetsAt ?? reading.resetsAt ?? null,
	};
	const denial = quotaDenial(reading, nowMs);
	const lifted = denial?.resetsAt != null && Date.parse(denial.resetsAt) <= nowMs;
	const binds = denial?.window == null || windows.some((window) => window.key === denial.window?.key);
	if (denial?.fresh && !lifted && binds) {
		const until = denial.resetsAt === null ? "with no reset time given" : `until ${denial.resetsAt}`;
		return {
			...blocked(`the provider refused this account at ${denial.observedAt}, ${until}`),
			...facts,
			denial: { observedAt: denial.observedAt, resetsAt: denial.resetsAt },
			resetsAt: denial.resetsAt,
		};
	}
	const age = ageOf(reading.observedAt, nowMs);
	const fresh = age !== null && Date.parse(reading.validUntil ?? "") > nowMs && reading.stale !== true;
	if (!fresh || reading.status !== "ok")
		return {
			...unknown(
				fresh
					? `the last quota read answered ${reading.status}`
					: `the last quota reading, from ${reading.observedAt}, is stale`,
			),
			...facts,
		};
	if (unlimited && reading.access !== "denied")
		return { ...fits("the provider reports no limit for this account"), ...facts };
	const refusedWindow = windows.some((window) => window.access === "denied") || (reading.access === "denied" && binds);
	if (reading.access === "allowed" || (fullest !== null && fullest.pct < 100 && !refusedWindow))
		return {
			...fits(
				fullest === null
					? "the provider says this account may send"
					: `${fullest.pct}% of the fullest quota window is used`,
			),
			...facts,
		};
	return { ...unknown("the last quota reading does not say whether this account may still send"), ...facts };
}

function concurrencyAnswer(endpoint: RouteObservation["endpoint"]): Answer {
	if (endpoint === null) return fits("PanCode sets no limit on requests at once here");
	const free = freeSlots(endpoint);
	if (free === null) return unknown("the inference slots in use could not be read");
	if (endpoint.assumed) return unknown("nobody has measured how many requests this server takes at once");
	return (free > 0 ? fits : blocked)(`${free} of ${endpoint.limit} inference slots free`);
}

function routeAnswer(route: RouteObservation, { nowMs, readings }: CapacityObservations) {
	const pool = typeof route.allowance === "object" ? (route.allowance?.pool ?? null) : null;
	const spend: PoolAnswer =
		pool !== null
			? allowanceAnswer(readings.get(pool), nowMs, route.model ?? "")
			: {
					...(route.allowance === "own-server"
						? { ...fits("your own server has no allowance to spend"), allowance: "unlimited" as const }
						: { ...unknown("nothing reports this connection's allowance"), allowance: "unknown" as const }),
					usedPct: null,
					denial: null,
					resetsAt: null,
				};
	const answered = withinDay(ageOf(route.answeredAt, nowMs));
	const usable =
		route.refusal !== null
			? blocked(route.refusal)
			: answered
				? fits(`configured, and last seen to answer at ${route.answeredAt}`)
				: unknown("this connection has not been seen to answer in the last day");
	const checks: CapacityCheck[] = [
		{ requirement: "route", ...usable },
		{ requirement: "allowance", status: spend.status, reason: spend.reason },
		{ requirement: "concurrency", ...concurrencyAnswer(route.endpoint) },
	];
	return {
		connection: route.connection,
		model: route.model,
		status: worst(checks),
		allowance: spend.allowance,
		pool,
		denial: spend.denial,
		resetsAt: spend.resetsAt,
		concurrency: route.endpoint === null ? null : { ...route.endpoint, free: freeSlots(route.endpoint) },
		checks,
	};
}

type RouteRow = ReturnType<typeof routeAnswer>;

/** Routes that share a pool or an endpoint draw on one limit, so together they are one source and count once. */
function inferenceSources(routes: ReadonlyArray<RouteRow>): RouteRow[][] {
	let sources: Array<{ keys: ReadonlySet<string>; routes: RouteRow[] }> = [];
	for (const route of routes) {
		const keys = [route.pool, route.concurrency?.key].flatMap((key, kind) => (key == null ? [] : [`${kind} ${key}`]));
		const joined = sources.filter((source) => keys.some((key) => source.keys.has(key)));
		sources = [
			...sources.filter((source) => !joined.includes(source)),
			{
				keys: new Set([...keys, ...joined.flatMap((source) => [...source.keys])]),
				routes: [...joined.flatMap((source) => source.routes), route],
			},
		];
	}
	return sources.map((source) => source.routes);
}

/** Unbounded where no limit applies, and where the limit or its use is unknown, since nothing there rules a request out. */
function openRequests({ concurrency }: RouteRow): number {
	return concurrency === null || concurrency.assumed || concurrency.free === null
		? Number.POSITIVE_INFINITY
		: concurrency.free;
}

function inferenceAnswer(need: number, routes: ReadonlyArray<RouteRow>, unrouted: string | null): Answer {
	if (routes.length === 0) return unrouted === null ? blocked("no route serves workers here") : unknown(unrouted);
	const needs = `needs ${need} inference request${need === 1 ? "" : "s"} at once`;
	/** Requests at once the counted routes take, each source once: its aliases are ways to reach the same limit. */
	const room = (counts: (route: RouteRow) => boolean): number =>
		inferenceSources(routes).reduce((sum, source) => sum + Math.max(0, ...source.filter(counts).map(openRequests)), 0);
	const proven = room((route) => route.status === "fits");
	const say = (count: number) => (Number.isFinite(count) ? `${count} free` : "no request limit");
	if (need <= proven) return fits(`${needs}; ${say(proven)}`);
	const first = (status: CapacityVerdict) => {
		const route = routes.find((candidate) => candidate.status === status);
		return `${route?.connection}: ${route?.checks.find((check) => check.status === status)?.reason}`;
	};
	const possible = room((route) => route.status !== "blocked");
	if (need <= possible) return unknown(first("unknown"));
	return blocked(possible > 0 ? `${needs}; ${say(possible)}` : first("blocked"));
}

/**
 * The snapshot. A workload runs on one host, so the host part of `requirements` is one host's answers: the best
 * placeable one, never the disk of one host beside the GPU of another.
 */
export function evaluateCapacity(input: CapacityObservations) {
	const hosts = input.hosts.map((host) => hostAnswer(host, input));
	const routes = input.routes.map((route) => routeAnswer(route, input));
	const best = input.placement
		.flatMap((id) => hosts.find((host) => host.id === id) ?? [])
		.reduce<(typeof hosts)[number] | null>(
			(held, host) => (held === null || RANK[host.status] < RANK[held.status] ? host : held),
			null,
		);
	const inference = inferenceAnswer(input.need.workers, routes, input.unrouted);
	const requirements: Array<CapacityCheck & { host: string | null }> = [
		...(best === null
			? [{ requirement: "project" as const, ...blocked("no host is configured for this workload"), host: null }]
			: best.checks.map((check) => ({ ...check, host: best.id }))),
		{ requirement: "inference", ...inference, host: null },
	];
	const pools = [...new Set(routes.flatMap((route) => route.pool ?? []))].map((id) => {
		const reading = input.readings.get(id);
		return {
			id,
			provider: reading?.provider ?? null,
			connections: routes.filter((route) => route.pool === id).map((route) => route.connection),
			observedAt: reading?.observedAt ?? null,
			ageMs: ageOf(reading?.observedAt ?? null, input.nowMs),
			...allowanceAnswer(reading, input.nowMs),
		};
	});
	return {
		version: 1 as const,
		kind: "capacity" as const,
		grantsAuthority: false as const,
		notice: CAPACITY_NOTICE,
		generatedAt: new Date(input.nowMs).toISOString(),
		project: input.project,
		target: input.target,
		need: input.need,
		status: worst(requirements),
		requirements,
		admission: { ...input.admission, free: freeSlots(input.admission) },
		hosts,
		inference: { ...inference, routes, pools },
	};
}

export type CapacitySnapshot = ReturnType<typeof evaluateCapacity>;
