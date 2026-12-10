// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Builders and validators for the `RouteResolutionSummary` record carried by `route.decided` and
 * `run.settled.routeResolution`.
 */

import { ROUTE_SCOPES, type RouteResolution, type RouteScope } from "../../core/routes.js";
import type { RouteResolutionSummary } from "../../core/telemetry/run-schemas.js";
import { isRecord } from "../../core/type-guards.js";

export type { RouteResolutionSummary };

const VALID_SCOPES: ReadonlySet<string> = new Set(ROUTE_SCOPES);

function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

/** Build the persisted resolution summary for one executed target of a `RouteResolution`. */
export function routeResolutionSummary(input: {
	role: string;
	resolution: RouteResolution;
	connection: string;
	model: string | null;
	thinkingLevel: string | null;
	host: string;
	/** Explicit 0-based position in the target list when already known (e.g. from retry chain walk). */
	position?: number;
}): RouteResolutionSummary {
	const head = input.resolution.steps.find((step) => step.skipped === null) ?? null;
	const foundPosition = input.resolution.targets.findIndex(
		(target) => target.connection === input.connection && (target.model === null || target.model === input.model),
	);
	const position = input.position ?? (foundPosition >= 0 ? foundPosition : 0);
	return {
		role: input.role,
		target: {
			connection: input.connection,
			model: input.model,
			thinkingLevel: input.thinkingLevel,
			host: input.host,
		},
		origin:
			head === null
				? null
				: {
						scope: head.scope,
						key: head.key,
						...(head.set !== undefined ? { set: head.set } : {}),
					},
		position,
		order: input.resolution.order,
		reasons: [...(input.resolution.reasons ?? [])],
	};
}

/** Strict runtime check for a `RouteResolutionSummary` carried on plan artifacts. */
export function isRouteResolutionSummary(value: unknown): value is RouteResolutionSummary {
	if (!isRecord(value)) return false;
	const keys = Object.keys(value);
	if (keys.length !== 6) return false;
	if (!isNonEmptyString(value.role)) return false;
	if (!isRecord(value.target)) return false;
	const target = value.target;
	if (
		Object.keys(target).length !== 4 ||
		!isNonEmptyString(target.connection) ||
		(target.model !== null && !isNonEmptyString(target.model)) ||
		(target.thinkingLevel !== null && !isNonEmptyString(target.thinkingLevel)) ||
		!isNonEmptyString(target.host)
	)
		return false;
	if (value.origin !== null) {
		if (!isRecord(value.origin)) return false;
		const originKeys = Object.keys(value.origin);
		if (originKeys.some((key) => key !== "scope" && key !== "key" && key !== "set")) return false;
		if (
			typeof value.origin.scope !== "string" ||
			!VALID_SCOPES.has(value.origin.scope) ||
			!isNonEmptyString(value.origin.key)
		)
			return false;
		if (value.origin.set !== undefined && !isNonEmptyString(value.origin.set)) return false;
	}
	if (typeof value.position !== "number" || !Number.isInteger(value.position) || value.position < 0) return false;
	if (value.order !== "listed" && value.order !== "measured") return false;
	return Array.isArray(value.reasons) && value.reasons.every((item) => typeof item === "string");
}

/** Clone a `RouteResolutionSummary` without sharing nested target, origin, or reasons arrays. */
export function cloneRouteResolutionSummary(summary: RouteResolutionSummary): RouteResolutionSummary {
	return {
		role: summary.role,
		target: { ...summary.target },
		origin: summary.origin === null ? null : { ...summary.origin },
		position: summary.position,
		order: summary.order,
		reasons: [...summary.reasons],
	};
}

/** Parse a `<scope>:<key>` string (e.g. `user:agents`) into a `RouteResolutionSummary["origin"]`, or null. */
export function parseRouteOriginString(routeFrom: string | undefined): RouteResolutionSummary["origin"] {
	if (!routeFrom) return null;
	const colon = routeFrom.indexOf(":");
	if (colon <= 0) return null;
	const scope = routeFrom.slice(0, colon);
	const key = routeFrom.slice(colon + 1);
	if (!VALID_SCOPES.has(scope) || key.length === 0) return null;
	return { scope: scope as RouteScope, key };
}
