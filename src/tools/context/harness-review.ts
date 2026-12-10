// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Harness-computed read-only views for `context`:
 *   - `scope="plan"`: R4's `planRoutes()` defaults table with reasons, metered proposals and unrouted roles.
 *   - `scope="review"`: one harness-computed list of suboptimal settings, routes, connections and orphans, each
 *     carrying a concrete route entry or action fix so Panos reports findings and never invents them.
 *   - `scope="keys"`: shared surface-agnostic projection shape for the effective keymap (registry plus overrides).
 */

import type { PancodeSettings } from "../../core/config.js";
import {
	formatRouteEntry,
	mainRoute,
	overlayRouteLayer,
	type RouteEntryValue,
	routeLayersOf,
	targetWithDefaultModel,
} from "../../core/route-layers.js";
import { formatRouteTarget, type RouteResolution, type RouteTarget, resolveRoute } from "../../core/routes.js";
import {
	routeRoleSpecsFor,
	type SettingsAwarenessAgent,
	type SettingsInventoryConnection,
} from "../../core/settings-awareness.js";
import type { AgentListing } from "../../domains/agentives/index.js";
import type { RouteBreakerView } from "../../domains/dispatch/contract.js";
import type { DoctorFinding } from "../../domains/install/doctor.js";
import {
	findSingleModelSwapWarnings,
	type RouteInventory,
	type RoutePlan,
	routeUnusableForInventory,
} from "../../domains/providers/index.js";
import type { UsageSnapshot } from "../../domains/quota/types.js";

/** One effective keybinding row as shown by `/help`, free of interactive renderer imports. */
export interface KeymapEntryView {
	readonly id: string;
	readonly label: string;
	readonly keys: string;
	readonly directKeys: ReadonlyArray<string>;
	readonly actionLabel: string;
	readonly description: string;
	readonly command?: string;
	readonly source: "default" | "user";
	readonly disabled: boolean;
}

/** Effective keymap projection (registry plus operator overrides) served by `context(scope="keys")`. */
export interface KeymapView {
	readonly leader: string;
	readonly hostHint: string | null;
	readonly overrideCount: number;
	readonly keys: ReadonlyArray<KeymapEntryView>;
	readonly conflicts: ReadonlyArray<{ readonly key: string; readonly keybindings: ReadonlyArray<string> }>;
	readonly invalidBindings: ReadonlyArray<{ readonly id: string; readonly keys: ReadonlyArray<string> }>;
	readonly platformWarnings: ReadonlyArray<{
		readonly id: string;
		readonly keys: ReadonlyArray<string>;
		readonly terminal: string;
		readonly reason: string;
		readonly source: "default" | "user";
	}>;
}

export type ReviewFindingSource =
	| "differs-from-plan"
	| "metered-proposal"
	| "shares-main"
	| "unrouted"
	| "role-off"
	| "target-cold"
	| "target-cooling"
	| "target-quota"
	| "single-model-swap"
	| "doctor-connection"
	| "doctor-route"
	| "orphan-session";

export type ReviewFix =
	| {
			readonly kind: "route";
			readonly key: string;
			readonly value: RouteEntryValue | null;
			readonly scope?: "session" | "project" | "user";
	  }
	| {
			readonly kind: "action";
			readonly action: string;
			readonly detail: string;
	  };

export interface HarnessReviewFinding {
	readonly id: string;
	readonly source: ReviewFindingSource;
	readonly severity: "error" | "warn" | "info";
	readonly role?: string;
	readonly message: string;
	readonly fix: ReviewFix;
}

export interface HarnessReviewInput {
	readonly settings: Readonly<PancodeSettings>;
	readonly plan: RoutePlan;
	readonly agents?: ReadonlyArray<SettingsAwarenessAgent>;
	readonly routeBreakers?: ReadonlyArray<RouteBreakerView>;
	readonly quotaSnapshots?: ReadonlyArray<UsageSnapshot>;
	readonly doctorFindings?: ReadonlyArray<DoctorFinding>;
	readonly agentListings?: ReadonlyArray<AgentListing>;
}

const OPTIONAL_UNROUTED_ROLES = new Set(["decide", "embed", "vision"]);

/** Project R4's `RouteInventory` to the allowlisted shape exposed by `context(scope="settings")` and `scope="plan"`. */
export function projectRouteInventory(inventory: RouteInventory): SettingsInventoryConnection[] {
	return inventory.connections.map((conn) => ({
		id: conn.id,
		runtime: conn.runtimeId,
		pricing: conn.pricing,
		available: conn.available,
		verbs: [...conn.verbs],
		models: conn.models.map((model) => ({
			id: model.id,
			tier: model.tier,
			residency: model.residency,
			verbs: [...model.verbs],
			tools: model.tools,
			images: model.images,
			singleModelEndpoint: model.singleModelEndpoint,
		})),
	}));
}

/** Read-only view of R4's `planRoutes()` for `context(scope="plan")`. */
export function buildRoutePlanView(plan: RoutePlan) {
	const pendingKeys = new Set(plan.pendingProposals.map((p) => `${p.role}\0${formatRouteTarget(p.target)}`));
	const defaults: Record<string, { route: RouteEntryValue; reason: string }> = {};
	for (const [role, entry] of Object.entries(plan.table.routes).sort(([a], [b]) => a.localeCompare(b))) {
		defaults[role] = {
			route: formatRouteEntry(entry),
			reason: plan.reasons[role] ?? "",
		};
	}
	return {
		main: plan.main ? formatRouteTarget(plan.main) : null,
		defaults,
		proposals: plan.proposals.map((p) => ({
			role: p.role,
			target: formatRouteTarget(p.target),
			reason: p.reason,
			pending: pendingKeys.has(`${p.role}\0${formatRouteTarget(p.target)}`),
		})),
		unrouted: plan.unrouted.map((u) => ({ role: u.role, reason: u.reason })),
		inventory: projectRouteInventory(plan.inventory),
	};
}

function sameResolvedTarget(
	settings: Readonly<PancodeSettings>,
	a: RouteTarget | undefined,
	b: RouteTarget | undefined,
): boolean {
	if (!a || !b) return false;
	const left = targetWithDefaultModel(settings, a);
	const right = targetWithDefaultModel(settings, b);
	return left.connection === right.connection && left.model === right.model;
}

function plannedTargetForRole(
	plan: RoutePlan,
	roleId: string,
	group: "main" | "side" | "agents",
	wants: string,
): RouteTarget | null {
	const keys = group === "main" ? ["main"] : group === "side" ? [roleId, "side"] : [roleId, `agents.${wants}`, "agents"];
	for (const key of keys) {
		const entry = plan.table.routes[key];
		const first = entry?.to[0];
		if (first && first !== "main") return first;
	}
	return null;
}

function isQuotaExhausted(snapshot: UsageSnapshot): boolean {
	if (snapshot.access === "denied") return true;
	if (snapshot.overage === "permitted") return false;
	return snapshot.windows.some((w) => w.access === "denied" || w.usedPct >= 100);
}

function quotaMatchForConnection(
	runtimeId: string,
	snapshots: ReadonlyArray<UsageSnapshot>,
): UsageSnapshot | undefined {
	return snapshots.find(
		(s) =>
			isQuotaExhausted(s) &&
			(s.providerId === runtimeId ||
				(runtimeId === "claude-sdk" && s.providerId === "anthropic-max") ||
				(runtimeId === "claude-code" && s.providerId === "anthropic-max") ||
				(runtimeId === "codex-cli" && s.providerId === "openai-codex")),
	);
}

function findLoadedAlternative(
	plan: RoutePlan,
	roleGroup: "main" | "side" | "agents",
	needTools: boolean,
	needImages: boolean,
	verbs: ReadonlyArray<string>,
	exclude: RouteTarget,
): RouteTarget | null {
	for (const conn of plan.inventory.connections) {
		if (!conn.available) continue;
		if (roleGroup === "agents" && !conn.agentEligible) continue;
		if (roleGroup === "side" && verbs.includes("chat") && !conn.chatEligible) continue;
		for (const model of conn.models) {
			if (model.residency !== "loaded") continue;
			if (conn.id === exclude.connection && model.id === exclude.model) continue;
			if (verbs.length > 0 && !verbs.some((v) => model.verbs.includes(v as "chat" | "decide" | "embed"))) continue;
			if (needTools && !model.tools) continue;
			if (needImages && !model.images) continue;
			return { connection: conn.id, model: model.id, thinkingLevel: null };
		}
	}
	return null;
}

function isOrphanListing(listing: AgentListing): boolean {
	const extended = listing as unknown as { orphaned?: boolean; relation?: string };
	return extended.orphaned === true || extended.relation === "orphan";
}

/**
 * Compute every setup finding strictly from harness state (plan diff, shares main, unrouted/off,
 * cold/cooling/quota-exhausted first target, single-model swap warnings, doctor connection/route rows,
 * and orphaned sessions). Never invents findings outside those seven sources.
 */
export function buildHarnessReview(input: HarnessReviewInput): {
	findings: HarnessReviewFinding[];
	summary: { total: number; errors: number; warnings: number; info: number };
} {
	const { settings, plan } = input;
	const unusable = routeUnusableForInventory(plan.inventory);
	const effectiveLayers = overlayRouteLayer(routeLayersOf(settings, { includeDefault: false }), {
		scope: "default",
		table: plan.table,
	});
	const roleSpecs = routeRoleSpecsFor(settings, input.agents);
	const explicitOrPlannedAgents = new Set<string>(Object.keys(plan.table.routes));
	for (const layer of routeLayersOf(settings, { includeDefault: false })) {
		for (const table of [layer.table, ...(layer.set ? [layer.set.table] : [])]) {
			for (const key of Object.keys(table.routes)) explicitOrPlannedAgents.add(key);
		}
	}
	const reviewSpecs = roleSpecs.filter(
		(spec) => spec.group !== "agents" || spec.id.startsWith("agents.") || explicitOrPlannedAgents.has(spec.id),
	);
	const resolutions = new Map<string, RouteResolution>();
	for (const spec of reviewSpecs) {
		resolutions.set(spec.id, resolveRoute(spec, { layers: effectiveLayers, unusable }));
	}

	const mainRes = resolutions.get("main");
	const mainFirst = mainRes?.targets[0] ? targetWithDefaultModel(settings, mainRes.targets[0]) : mainRoute(settings);
	const connById = new Map(plan.inventory.connections.map((c) => [c.id, c]));
	const breakers = input.routeBreakers ?? [];
	const quotas = input.quotaSnapshots ?? [];
	const findings: HarnessReviewFinding[] = [];
	const activeResolved: Array<{ role: string; target: RouteTarget }> = [];
	const unroutedRoles = new Set<string>();

	// Sources 1–4: per-role checks against effective table, planRoutes(), main model, residency, breakers, and quota.
	for (const spec of reviewSpecs) {
		const res = resolutions.get(spec.id);
		if (!res) continue;

		// Source 3: unrouted or off roles.
		if (res.status === "unrouted") {
			unroutedRoles.add(spec.id);
			const proposal = plan.proposals.find((p) => p.role === spec.id);
			const unroutedReason = plan.unrouted.find((u) => u.role === spec.id)?.reason;
			findings.push({
				id: `unrouted:${spec.id}`,
				source: "unrouted",
				severity: spec.id === "main" ? "error" : OPTIONAL_UNROUTED_ROLES.has(spec.id) ? "info" : "warn",
				role: spec.id,
				message: `${spec.id} is unrouted${unroutedReason ? `: ${unroutedReason}` : ""}.`,
				fix: proposal
					? { kind: "route", key: spec.id, value: formatRouteTarget(proposal.target), scope: "user" }
					: { kind: "action", action: "configure_pancode", detail: `configure a capable connection and route ${spec.id}` },
			});
			continue;
		}
		if (res.status === "off") {
			const planned = plannedTargetForRole(plan, spec.id, spec.group, spec.wants);
			const origin = res.steps.find((s) => s.skipped === null);
			findings.push({
				id: `off:${spec.id}`,
				source: "role-off",
				severity: "info",
				role: spec.id,
				message: `${spec.id} is turned off${origin ? ` (${origin.scope}: ${origin.key})` : ""}.`,
				fix: planned
					? { kind: "route", key: spec.id, value: formatRouteTarget(planned) }
					: { kind: "route", key: spec.id, value: null },
			});
			continue;
		}

		const firstRaw = res.targets[0];
		if (!firstRaw) continue;
		const first = targetWithDefaultModel(settings, firstRaw);
		activeResolved.push({ role: spec.id, target: first });
		const planned = plannedTargetForRole(plan, spec.id, spec.group, spec.wants);
		const plannedNorm = planned ? targetWithDefaultModel(settings, planned) : null;

		// Source 2: non-main role resolving to the main model.
		const sharesMain = spec.group !== "main" && mainFirst !== null && sameResolvedTarget(settings, first, mainFirst);
		if (sharesMain) {
			const offMainPlan = plannedNorm && !sameResolvedTarget(settings, plannedNorm, mainFirst) ? plannedNorm : null;
			findings.push({
				id: `shares-main:${spec.id}`,
				source: "shares-main",
				severity: "warn",
				role: spec.id,
				message: `${spec.id} resolves to main's model (${formatRouteTarget(first)}).`,
				fix: offMainPlan
					? { kind: "route", key: spec.id, value: formatRouteTarget(offMainPlan) }
					: {
							kind: "action",
							action: "configure_pancode",
							detail: `route ${spec.id} to a secondary model or connection off main`,
						},
			});
		}

		// Source 1: difference between the effective table and planRoutes().
		if (
			!sharesMain &&
			spec.group !== "main" &&
			plannedNorm !== null &&
			!sameResolvedTarget(settings, first, plannedNorm)
		) {
			const reason =
				plan.reasons[spec.id] ??
				(spec.group === "side" ? plan.reasons.side : plan.reasons[`agents.${spec.wants}`]) ??
				"planned default";
			findings.push({
				id: `plan-diff:${spec.id}`,
				source: "differs-from-plan",
				severity: "info",
				role: spec.id,
				message: `${spec.id} uses ${formatRouteTarget(first)}, while planRoutes() recommends ${formatRouteTarget(plannedNorm)} (${reason}).`,
				fix: { kind: "route", key: spec.id, value: formatRouteTarget(plannedNorm) },
			});
		}

		// Source 4a: cold (unloaded) first target.
		const conn = connById.get(first.connection);
		const model = first.model !== null ? conn?.models.find((m) => m.id === first.model) : undefined;
		if (model?.residency === "unloaded") {
			const loadedAlt = findLoadedAlternative(plan, spec.group, spec.tools, spec.images, spec.verbs, first);
			findings.push({
				id: `cold:${spec.id}`,
				source: "target-cold",
				severity: "info",
				role: spec.id,
				message: `${spec.id}'s first target ${formatRouteTarget(first)} is currently unloaded (cold).`,
				fix: loadedAlt
					? { kind: "route", key: spec.id, value: formatRouteTarget(loadedAlt), scope: "session" }
					: {
							kind: "action",
							action: "keep-or-reroute",
							detail: "accept a cold load on first call or route this role to an already-loaded model",
						},
			});
		}

		// Source 4b: cooling (circuit breaker open/probing/half-open).
		const breaker = breakers.find(
			(b) =>
				b.state !== "closed" &&
				b.connectionId === first.connection &&
				(first.model === null || b.wireModelId === first.model),
		);
		if (breaker) {
			const fallback = res.targets[1] ? targetWithDefaultModel(settings, res.targets[1]) : plannedNorm;
			const usableFallback = fallback && !sameResolvedTarget(settings, fallback, first) ? fallback : null;
			findings.push({
				id: `cooling:${spec.id}`,
				source: "target-cooling",
				severity: "warn",
				role: spec.id,
				message: `${spec.id}'s first target ${formatRouteTarget(first)} is ${breaker.state} (${Math.ceil(breaker.remainingMs / 1000)}s remaining; ${breaker.reason}).`,
				fix: usableFallback
					? { kind: "route", key: spec.id, value: formatRouteTarget(usableFallback), scope: "session" }
					: { kind: "action", action: "wait-cooldown", detail: "wait for cooldown or switch this role for the session" },
			});
		}

		// Source 4c: out of quota.
		if (conn) {
			const exhausted = quotaMatchForConnection(conn.runtimeId, quotas);
			if (exhausted) {
				const fallback = res.targets[1] ? targetWithDefaultModel(settings, res.targets[1]) : plannedNorm;
				const usableFallback = fallback && !sameResolvedTarget(settings, fallback, first) ? fallback : null;
				findings.push({
					id: `quota:${spec.id}`,
					source: "target-quota",
					severity: "warn",
					role: spec.id,
					message: `${spec.id}'s first target ${formatRouteTarget(first)} is out of quota on ${exhausted.displayName}.`,
					fix: usableFallback
						? { kind: "route", key: spec.id, value: formatRouteTarget(usableFallback), scope: "session" }
						: { kind: "action", action: "switch-route", detail: "route this role to a connection with remaining quota" },
				});
			}
		}
	}

	// Source 1b: pending metered proposals from planRoutes() for roles not already listed as unrouted with that proposal.
	for (const proposal of plan.pendingProposals) {
		if (unroutedRoles.has(proposal.role)) continue;
		findings.push({
			id: `proposal:${proposal.role}`,
			source: "metered-proposal",
			severity: "info",
			role: proposal.role,
			message: `planRoutes() proposes ${formatRouteTarget(proposal.target)} for ${proposal.role}: ${proposal.reason}.`,
			fix: { kind: "route", key: proposal.role, value: formatRouteTarget(proposal.target), scope: "user" },
		});
	}

	// Source 5: R4's single-model endpoint swap warnings.
	for (const warning of findSingleModelSwapWarnings(activeResolved, plan.inventory)) {
		const target = warning.routes[0]?.target;
		findings.push({
			id: `swap:${warning.endpoint}`,
			source: "single-model-swap",
			severity: "warn",
			message: warning.message,
			fix: target
				? { kind: "route", key: "side", value: formatRouteTarget(target) }
				: {
						kind: "action",
						action: "share-single-model-endpoint",
						detail: "point concurrent roles on this single-model endpoint at one shared model",
					},
		});
	}

	// Source 6: doctor's connection and route rows (warnings and errors only, avoiding swap duplicates).
	for (const row of input.doctorFindings ?? []) {
		if (row.ok && row.level !== "warn") continue;
		if (row.name === "route swap") continue;
		const isRoute = row.name.startsWith("route ");
		const isConnection =
			row.name.startsWith("connection ") || row.name.startsWith("model ") || row.name === "project connections";
		if (!isRoute && !isConnection) continue;
		const role = isRoute ? row.name.slice("route ".length).trim() : undefined;
		if (role !== undefined && unroutedRoles.has(role)) continue;
		findings.push({
			id: `doctor:${row.name}`,
			source: isRoute ? "doctor-route" : "doctor-connection",
			severity: row.ok ? "warn" : "error",
			...(role !== undefined ? { role } : {}),
			message: `${row.name}: ${row.detail}`,
			fix: {
				kind: "action",
				action: "pancode doctor",
				detail: "inspect with `pancode doctor` (or `pancode doctor --fix` where proposed) or adjust the route",
			},
		});
	}

	// Source 7: orphaned sessions from the agents list.
	for (const listing of input.agentListings ?? []) {
		if (!isOrphanListing(listing)) continue;
		findings.push({
			id: `orphan:${listing.address}`,
			source: "orphan-session",
			severity: "warn",
			message: `Orphaned session ${listing.address}${listing.name ? ` ("${listing.name}")` : ""} has no live boss.`,
			fix: {
				kind: "action",
				action: "operator-rail",
				detail: "Surface this orphaned session to the operator; only the operator focuses or closes it from the rail.",
			},
		});
	}

	const errors = findings.filter((f) => f.severity === "error").length;
	const warnings = findings.filter((f) => f.severity === "warn").length;
	const info = findings.length - errors - warnings;
	return { findings, summary: { total: findings.length, errors, warnings, info } };
}
