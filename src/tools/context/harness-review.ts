// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Harness-computed read-only views for `context` scopes `plan`, `review`, and `keys`. */

import type { PancodeSettings } from "../../core/config.js";
import {
	defaultModelLookup,
	formatRouteEntry,
	mainRoute,
	overlayRouteLayer,
	type RouteEntryValue,
	routeLayersOf,
	targetWithDefaultModel,
	withJudgeTrust,
} from "../../core/route-layers.js";
import {
	formatRouteTarget,
	MAIN_ROLE,
	type RoleSpec,
	type RouteResolution,
	type RouteTarget,
	resolveRoute,
} from "../../core/routes.js";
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
import { quotaProviderIdForRuntime } from "../../domains/quota/registry.js";
import type { UsageSnapshot } from "../../domains/quota/types.js";

/** Effective keymap projection (registry plus operator overrides) served by `context(scope="keys")`. */
export interface KeymapView {
	readonly leader: string;
	readonly hostHint: string | null;
	readonly overrideCount: number;
	readonly keys: ReadonlyArray<{
		readonly id: string;
		readonly label: string;
		readonly keys: string;
		readonly description: string;
		readonly command?: string;
		readonly source: "default" | "user";
		readonly disabled: boolean;
	}>;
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

type ReviewFix =
	| {
			readonly kind: "route";
			readonly key: string;
			readonly value: RouteEntryValue | null;
			readonly scope?: "session" | "project" | "user";
	  }
	| { readonly kind: "action"; readonly action: string; readonly detail: string };

export interface HarnessReviewFinding {
	readonly id: string;
	readonly source:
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

const OPTIONAL_UNROUTED = new Set(["decide", "embed", "vision"]);
const sameTarget = (a: RouteTarget, b: RouteTarget): boolean => a.connection === b.connection && a.model === b.model;
const isQuotaExhausted = (s: UsageSnapshot): boolean =>
	s.access === "denied" ||
	(s.overage !== "permitted" && s.windows.some((w) => w.access === "denied" || w.usedPct >= 100));
const routeFix = (key: string, value: RouteEntryValue | null, scope?: "session" | "project" | "user"): ReviewFix => ({
	kind: "route",
	key,
	value,
	...(scope !== undefined ? { scope } : {}),
});
const actionFix = (action: string, detail: string): ReviewFix => ({ kind: "action", action, detail });
const routeOrAction = (
	key: string,
	target: RouteTarget | null,
	action: string,
	detail: string,
	scope?: "session" | "project" | "user",
): ReviewFix => (target ? routeFix(key, formatRouteTarget(target), scope) : actionFix(action, detail));

/** Project R4's `RouteInventory` to the allowlisted shape exposed by `context(scope="settings")` and `scope="plan"`. */
export function projectRouteInventory(inventory: RouteInventory): SettingsInventoryConnection[] {
	return inventory.connections.map(({ id, runtimeId: runtime, pricing, available, verbs, models }) => ({
		id,
		runtime,
		pricing,
		available,
		verbs: [...verbs],
		models: models.map(({ id: modelId, tier, residency, verbs: mv, tools, images, singleModelEndpoint }) => ({
			id: modelId,
			tier,
			residency,
			verbs: [...mv],
			tools,
			images,
			singleModelEndpoint,
		})),
	}));
}

/** Read-only view of R4's `planRoutes()` for `context(scope="plan")`. */
export function buildRoutePlanView(plan: RoutePlan) {
	const pending = new Set(plan.pendingProposals.map((p) => `${p.role}\0${formatRouteTarget(p.target)}`));
	return {
		main: plan.main ? formatRouteTarget(plan.main) : null,
		defaults: Object.fromEntries(
			Object.entries(plan.table.routes)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([role, entry]) => [role, { route: formatRouteEntry(entry), reason: plan.reasons[role] ?? "" }]),
		),
		proposals: plan.proposals.map(({ role, target, reason }) => {
			const formatted = formatRouteTarget(target);
			return { role, target: formatted, reason, pending: pending.has(`${role}\0${formatted}`) };
		}),
		unrouted: plan.unrouted.map(({ role, reason }) => ({ role, reason })),
		inventory: projectRouteInventory(plan.inventory),
	};
}

/** Compute setup findings strictly from the seven harness sources; never invents findings. */
export function buildHarnessReview(input: HarnessReviewInput): {
	findings: HarnessReviewFinding[];
	summary: { total: number; errors: number; warnings: number; info: number };
} {
	const { settings, plan } = input;
	const unusable = withJudgeTrust(settings.connections, routeUnusableForInventory(plan.inventory));
	const userLayers = routeLayersOf(settings, { includeDefault: false });
	const planLayer = { scope: "default" as const, table: plan.table };
	const effectiveLayers = overlayRouteLayer(userLayers, planLayer);
	const explicitOrPlanned = new Set<string>([
		...Object.keys(plan.table.routes),
		...userLayers.flatMap((l) => [l.table, ...(l.set ? [l.set.table] : [])]).flatMap((t) => Object.keys(t.routes)),
	]);
	const reviewSpecs = routeRoleSpecsFor(settings, input.agents ?? plan.inventory.agents, plan.table).filter(
		(spec) => spec.group !== "agents" || spec.id.startsWith("agents.") || explicitOrPlanned.has(spec.id),
	);
	const norm = (t: RouteTarget): RouteTarget => targetWithDefaultModel(settings, t);
	const defaultModel = defaultModelLookup(settings);
	const mainRes = resolveRoute(MAIN_ROLE, { layers: effectiveLayers, unusable, defaultModel }).targets[0];
	const mainFirst = mainRes ? norm(mainRes) : mainRoute(settings);
	const connById = new Map(plan.inventory.connections.map((c) => [c.id, c]));
	const breakers = input.routeBreakers ?? [];
	const quotas = input.quotaSnapshots ?? [];
	const findings: HarnessReviewFinding[] = [];
	const activeResolved: Array<{ role: string; target: RouteTarget }> = [];
	const unroutedRoles = new Set<string>();

	const loadedAlternative = (spec: RoleSpec, exclude: RouteTarget): RouteTarget | null => {
		for (const conn of plan.inventory.connections) {
			for (const model of conn.models) {
				if (model.residency !== "loaded") continue;
				const candidate: RouteTarget = { connection: conn.id, model: model.id, thinkingLevel: null };
				if (!sameTarget(candidate, exclude) && unusable(candidate, spec) === null) return candidate;
			}
		}
		return null;
	};
	const sessionFallback = (
		res: RouteResolution,
		planned: RouteTarget | null,
		first: RouteTarget,
	): RouteTarget | null => {
		const alt = res.targets[1] ? norm(res.targets[1]) : planned;
		return alt && !sameTarget(alt, first) ? alt : null;
	};

	// Sources 1-4: per-role checks against effective table, planRoutes(), main, residency, breakers, and quota.
	for (const spec of reviewSpecs) {
		const res = resolveRoute(spec, { layers: effectiveLayers, unusable, defaultModel });
		const plannedRaw = resolveRoute(spec, { layers: [planLayer], unusable }).targets[0];
		const planned = plannedRaw ? norm(plannedRaw) : null;

		if (res.status === "unrouted") {
			unroutedRoles.add(spec.id);
			const proposal = plan.proposals.find((p) => p.role === spec.id)?.target ?? null;
			const reason = plan.unrouted.find((u) => u.role === spec.id)?.reason;
			findings.push({
				id: `unrouted:${spec.id}`,
				source: "unrouted",
				severity: spec.id === "main" ? "error" : OPTIONAL_UNROUTED.has(spec.id) ? "info" : "warn",
				role: spec.id,
				message: `${spec.id} is unrouted${reason ? `: ${reason}` : ""}.`,
				fix: routeOrAction(
					spec.id,
					proposal,
					"configure_pancode",
					`configure a capable connection and route ${spec.id}`,
					"user",
				),
			});
			continue;
		}
		if (res.status === "off") {
			const origin = res.steps.find((s) => s.skipped === null);
			findings.push({
				id: `off:${spec.id}`,
				source: "role-off",
				severity: "info",
				role: spec.id,
				message: `${spec.id} is turned off${origin ? ` (${origin.scope}: ${origin.key})` : ""}.`,
				fix: routeFix(spec.id, planned ? formatRouteTarget(planned) : null),
			});
			continue;
		}

		const firstRaw = res.targets[0];
		if (!firstRaw) continue;
		const first = norm(firstRaw);
		const firstText = formatRouteTarget(first);
		activeResolved.push({ role: spec.id, target: first });

		if (spec.group !== "main" && mainFirst !== null && sameTarget(first, mainFirst)) {
			const offMain = planned && !sameTarget(planned, mainFirst) ? planned : null;
			findings.push({
				id: `shares-main:${spec.id}`,
				source: "shares-main",
				severity: "warn",
				role: spec.id,
				message: `${spec.id} resolves to main's model (${firstText}).`,
				fix: routeOrAction(
					spec.id,
					offMain,
					"configure_pancode",
					`route ${spec.id} to a secondary model or connection off main`,
				),
			});
		} else if (spec.group !== "main" && planned !== null && !sameTarget(first, planned)) {
			const reason =
				plan.reasons[spec.id] ??
				(spec.group === "side" ? plan.reasons.side : plan.reasons[`agents.${spec.wants}`]) ??
				"planned default";
			const plannedText = formatRouteTarget(planned);
			findings.push({
				id: `plan-diff:${spec.id}`,
				source: "differs-from-plan",
				severity: "info",
				role: spec.id,
				message: `${spec.id} uses ${firstText}, while planRoutes() recommends ${plannedText} (${reason}).`,
				fix: routeFix(spec.id, plannedText),
			});
		}

		const conn = connById.get(first.connection);
		const model = first.model !== null ? conn?.models.find((m) => m.id === first.model) : undefined;
		if (model?.residency === "unloaded") {
			findings.push({
				id: `cold:${spec.id}`,
				source: "target-cold",
				severity: "info",
				role: spec.id,
				message: `${spec.id}'s first target ${firstText} is currently unloaded (cold).`,
				fix: routeOrAction(
					spec.id,
					loadedAlternative(spec, first),
					"keep-or-reroute",
					"accept a cold load on first call or route this role to an already-loaded model",
					"session",
				),
			});
		}

		const breaker = breakers.find(
			(b) =>
				b.state !== "closed" &&
				b.connectionId === first.connection &&
				(first.model === null || b.wireModelId === first.model),
		);
		if (breaker) {
			findings.push({
				id: `cooling:${spec.id}`,
				source: "target-cooling",
				severity: "warn",
				role: spec.id,
				message: `${spec.id}'s first target ${firstText} is ${breaker.state} (${Math.ceil(breaker.remainingMs / 1000)}s remaining; ${breaker.reason}).`,
				fix: routeOrAction(
					spec.id,
					sessionFallback(res, planned, first),
					"wait-cooldown",
					"wait for cooldown or switch this role for the session",
					"session",
				),
			});
		}

		const quotaId = conn ? quotaProviderIdForRuntime(conn.runtimeId) : null;
		const exhausted = quotaId ? quotas.find((s) => s.providerId === quotaId && isQuotaExhausted(s)) : undefined;
		if (exhausted) {
			findings.push({
				id: `quota:${spec.id}`,
				source: "target-quota",
				severity: "warn",
				role: spec.id,
				message: `${spec.id}'s first target ${firstText} is out of quota on ${exhausted.displayName}.`,
				fix: routeOrAction(
					spec.id,
					sessionFallback(res, planned, first),
					"switch-route",
					"route this role to a connection with remaining quota",
					"session",
				),
			});
		}
	}

	// Source 1b: pending metered proposals from planRoutes().
	for (const p of plan.pendingProposals) {
		if (unroutedRoles.has(p.role)) continue;
		const target = formatRouteTarget(p.target);
		findings.push({
			id: `proposal:${p.role}`,
			source: "metered-proposal",
			severity: "info",
			role: p.role,
			message: `planRoutes() proposes ${target} for ${p.role}: ${p.reason}.`,
			fix: routeFix(p.role, target, "user"),
		});
	}

	// Source 5: R4's single-model endpoint swap warnings.
	for (const w of findSingleModelSwapWarnings(activeResolved, plan.inventory)) {
		findings.push({
			id: `swap:${w.endpoint}`,
			source: "single-model-swap",
			severity: "warn",
			message: w.message,
			fix: routeOrAction(
				"side",
				w.routes[0]?.target ?? null,
				"share-single-model-endpoint",
				"point concurrent roles on this single-model endpoint at one shared model",
			),
		});
	}

	// Source 6: passive doctor connection and route rows.
	for (const row of input.doctorFindings ?? []) {
		if ((row.ok && row.level !== "warn") || row.name === "route swap") continue;
		const isRoute = row.name.startsWith("route ");
		if (
			!isRoute &&
			!row.name.startsWith("connection ") &&
			!row.name.startsWith("model ") &&
			row.name !== "project connections"
		)
			continue;
		const role = isRoute ? row.name.slice("route ".length).trim() : undefined;
		if (role !== undefined && unroutedRoles.has(role)) continue;
		findings.push({
			id: `doctor:${row.name}`,
			source: isRoute ? "doctor-route" : "doctor-connection",
			severity: row.ok ? "warn" : "error",
			...(role !== undefined ? { role } : {}),
			message: `${row.name}: ${row.detail}`,
			fix: actionFix(
				"pancode doctor",
				"inspect with `pancode doctor` (or `pancode doctor --fix` where proposed) or adjust the route",
			),
		});
	}

	// Source 7: orphaned sessions from the agents list.
	for (const listing of input.agentListings ?? []) {
		const ext = listing as unknown as { orphaned?: boolean; relation?: string };
		if (ext.orphaned !== true && ext.relation !== "orphan") continue;
		findings.push({
			id: `orphan:${listing.address}`,
			source: "orphan-session",
			severity: "warn",
			message: `Orphaned session ${listing.address}${listing.name ? ` ("${listing.name}")` : ""} has no live boss.`,
			fix: actionFix(
				"operator-rail",
				"Surface this orphaned session to the operator; only the operator focuses or closes it from the rail.",
			),
		});
	}

	const errors = findings.filter((f) => f.severity === "error").length;
	const warnings = findings.filter((f) => f.severity === "warn").length;
	return { findings, summary: { total: findings.length, errors, warnings, info: findings.length - errors - warnings } };
}
