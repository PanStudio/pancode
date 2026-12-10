// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared route row view model for every operator surface (TUI `/routes`, CLI `pancode routes`, ACP, GUI).
 * Pure and browser-safe: takes types only from `src/core/` and performs zero Node/runtime imports.
 */

import type {
	RoleSpec,
	RoleWant,
	RouteOrder,
	RouteOrigin,
	RouteResolution,
	RouteScope,
	RouteTarget,
} from "../routes.js";

/** State word derived from the last provider probe, dispatch breaker, and account quota snapshots. */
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
	/** First resolved target (with connection defaultModel filled when omitted), or null when off/unrouted. */
	readonly target: RouteTarget | null;
	/** Display form of the primary target: `connection/model[:thinking]`, `off`, or `(unrouted)`. */
	readonly targetText: string;
	/** Where the winning route entry came from, or null when unrouted. */
	readonly origin: RouteRowOrigin | null;
	/** Formatted origin (`scope: key` or `scope: key in set <name>`), empty when unrouted. */
	readonly originText: string;
	/** Remaining fallback targets in resolution order. */
	readonly fallbacks: ReadonlyArray<string>;
	/** Fleet host placement order. */
	readonly hosts: ReadonlyArray<string>;
	/** Where `hosts` came from, if any. */
	readonly placedBy: RouteRowOrigin | null;
	readonly order: RouteOrder;
	/** Probe/breaker/quota state word for the primary target, or null when nothing notable is known. */
	readonly state: RouteProbeState | null;
	/** Full `explainRoute(resolution)` lines. */
	readonly explanation: ReadonlyArray<string>;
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
	readonly quotaExhausted?: boolean;
}

export interface RouteProbeBreaker {
	readonly connectionId: string;
	readonly wireModelId?: string;
	readonly state: string;
}

export interface RouteProbeSnapshot {
	readonly connections?: ReadonlyArray<RouteProbeConnection>;
	readonly breakers?: ReadonlyArray<RouteProbeBreaker>;
}

function formatTarget(target: RouteTarget): string {
	return `${target.connection}${target.model ? `/${target.model}` : ""}${target.thinkingLevel ? `:${target.thinkingLevel}` : ""}`;
}

function formatOrigin(origin: RouteOrigin | RouteRowOrigin): string {
	return `${origin.scope}: ${origin.key}${origin.set !== undefined ? ` in set ${origin.set}` : ""}`;
}

function probeStateFor(target: RouteTarget | null, probes?: RouteProbeSnapshot): RouteProbeState | null {
	if (target === null || probes === undefined) return null;
	const conn = probes.connections?.find((item) => item.id === target.connection);
	if (conn !== undefined) {
		if (conn.available === false || conn.healthStatus === "down") return "unavailable";
		if (conn.quotaExhausted === true) return "quota";
	}
	const cooling = probes.breakers?.some(
		(breaker) =>
			breaker.connectionId === target.connection &&
			(breaker.wireModelId === undefined || target.model === null || breaker.wireModelId === target.model) &&
			(breaker.state === "open" ||
				breaker.state === "half-open" ||
				breaker.state === "probing" ||
				breaker.state === "cooling"),
	);
	if (cooling === true) return "cooling";
	if (conn?.modelStates && target.model !== null) {
		const modelState = conn.modelStates[target.model]?.state;
		if (modelState === "loaded" || modelState === "resident") return "resident";
		if (modelState === "unloaded" || modelState === "loading" || modelState === "cold") return "cold";
		if (modelState === "failed" || modelState === "unavailable") return "unavailable";
	}
	return null;
}

/** Project one resolved role (`routeOf` + `explainRoute`) into a surface-agnostic `RouteRow`. */
export function projectRouteRow(
	spec: RoleSpec,
	resolution: RouteResolution,
	explanation: ReadonlyArray<string>,
	withDefaultModel: (target: RouteTarget) => RouteTarget,
	probes?: RouteProbeSnapshot,
): RouteRow {
	const head = resolution.steps.find((step) => step.skipped === null);
	const firstRaw = resolution.targets[0];
	const target = firstRaw === undefined ? null : withDefaultModel(firstRaw);
	const targetText = resolution.status === "off" ? "off" : target === null ? "(unrouted)" : formatTarget(target);
	const origin: RouteRowOrigin | null =
		head === undefined
			? null
			: { scope: head.scope, key: head.key, ...(head.set !== undefined ? { set: head.set } : {}) };
	const fallbacks = resolution.targets.slice(1).map((item) => formatTarget(withDefaultModel(item)));
	const placedBy: RouteRowOrigin | null =
		resolution.placedBy === null
			? null
			: {
					scope: resolution.placedBy.scope,
					key: resolution.placedBy.key,
					...(resolution.placedBy.set !== undefined ? { set: resolution.placedBy.set } : {}),
				};
	return {
		role: spec.id,
		group: spec.group,
		wants: spec.wants,
		status: resolution.status,
		target,
		targetText,
		origin,
		originText: origin === null ? "" : formatOrigin(origin),
		fallbacks,
		hosts: resolution.hosts,
		placedBy,
		order: resolution.order,
		state: resolution.status === "routed" ? probeStateFor(target, probes) : null,
		explanation,
	};
}
