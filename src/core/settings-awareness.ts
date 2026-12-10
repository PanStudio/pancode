// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "./config.js";
import type { ModelTier } from "./model-tier.js";
import { type RouteUnusable, routeLayersOf, routeOf, targetWithDefaultModel } from "./route-layers.js";
import {
	agentRole,
	formatRouteTarget,
	MAIN_ROLE,
	RESERVED_ROUTE_NAMES,
	ROLE_WANTS,
	type RoleSpec,
	type RoleVerb,
	type RoleWant,
	type RouteOrigin,
	type RouteResolution,
	SIDE_ROLES,
} from "./routes.js";
import { getAtPath } from "./session-routing.js";
import { resolveSharedSettingsArea, settingsAreaForPath } from "./settings-areas.js";
import { SETTING_CONTROLS } from "./settings-controls.js";
import { renderUsdLimit } from "./telemetry/render.js";

/** One agent's routing needs, projected from its recipe without importing the agents domain. */
export interface SettingsAwarenessAgent {
	readonly id: string;
	readonly wants: RoleWant;
}

/** One model in R4's inventory as projected for `context(scope="settings")`. */
export interface SettingsInventoryModel {
	readonly id: string;
	readonly tier: ModelTier;
	readonly residency: "loaded" | "unloaded" | "unknown";
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly tools: boolean;
	readonly images: boolean;
	readonly singleModelEndpoint: boolean;
}

/** One connection in R4's inventory as projected for `context(scope="settings")`. */
export interface SettingsInventoryConnection {
	readonly id: string;
	readonly runtime: string;
	readonly pricing: "flat-rate" | "metered";
	readonly available: boolean;
	readonly verbs: ReadonlyArray<RoleVerb>;
	readonly models: ReadonlyArray<SettingsInventoryModel>;
}

export interface SettingsAwarenessOptions {
	readonly agents?: ReadonlyArray<SettingsAwarenessAgent>;
	readonly inventory?: ReadonlyArray<SettingsInventoryConnection>;
	readonly unusable?: RouteUnusable;
}

export interface RoleRouteProjection {
	readonly status: RouteResolution["status"];
	readonly target: string | null;
	readonly origin: RouteOrigin | null;
	readonly fallbacks: ReadonlyArray<string>;
	readonly hosts: ReadonlyArray<string>;
	readonly placedBy?: RouteOrigin;
	readonly order?: "measured";
	readonly skipped: ReadonlyArray<{
		readonly scope: RouteOrigin["scope"];
		readonly key: string;
		readonly set?: string;
		readonly target: string;
		readonly reason: string;
	}>;
}

export const AUTONOMY_HELP = {
	default:
		"Edit the workspace and scratch roots, read anywhere outside secret paths, run recognized checks, and delegate routine work without repeated approval. Changes outside the workspace and scratch roots, uncontained unfamiliar commands and declared outward actions go to the safety judge, which runs or refuses them against your own messages; larger dispatch plans ask you. Safety rules still apply.",
	yolo:
		"Run without ordinary approval prompts, including unfamiliar commands and outward actions. Damage-control rules and hard path protections still apply.",
} as const;

function describeSettingsPosture(settings: Readonly<PancodeSettings>): string {
	const worker =
		settings.fleet.permissions.mode === "escalate"
			? "Workers ask you when a call needs approval; unanswered requests follow the configured timeout and fallback."
			: settings.fleet.permissions.mode === "main"
				? "Native local workers route ordinary asks to the main agent, which grants them at yolo and forwards them to you otherwise; operator rails always come to you, and a request nobody can answer is denied."
				: settings.fleet.permissions.mode === "fail"
					? "Workers stop their run when a call needs approval."
					: settings.fleet.permissions.mode === "judge"
						? "At autonomy default the safety judge reviews a native local worker's ordinary asks against your own messages; an allow runs the call, a block or no verdict denies it, and operator rails come to you when you are attended."
						: "Workers follow their allowed tool and safety policy; a call needing approval is denied and the worker can continue with allowed work.";
	const budget =
		settings.safety.limits.sessionCostUsd === 0
			? "Tracked spending has no session ceiling."
			: `Tracked session spending is capped at ${renderUsdLimit(settings.safety.limits.sessionCostUsd)}; unknown provider prices are not a guaranteed dollar limit.`;
	return `${AUTONOMY_HELP[settings.safety.autonomy]} ${worker} ${budget}`;
}

const SAFE_STRING_VALUES = new Set(["fleet.concurrency"]);

/** Every role to project: main, every side role, the three agent groups, known agents, and explicit agent keys. */
export function routeRoleSpecsFor(
	settings: Readonly<PancodeSettings>,
	agents?: ReadonlyArray<SettingsAwarenessAgent>,
): RoleSpec[] {
	const agentWants = new Map<string, RoleWant>();
	for (const agent of agents ?? []) {
		if (!RESERVED_ROUTE_NAMES.has(agent.id)) agentWants.set(agent.id, agent.wants);
	}
	for (const layer of routeLayersOf(settings)) {
		for (const table of [layer.table, ...(layer.set ? [layer.set.table] : [])]) {
			for (const key of Object.keys(table.routes)) {
				if (!RESERVED_ROUTE_NAMES.has(key) && !agentWants.has(key)) agentWants.set(key, "balanced");
			}
		}
	}
	return [
		MAIN_ROLE,
		...SIDE_ROLES,
		...ROLE_WANTS.map((want) => agentRole(`agents.${want}`, want)),
		...[...agentWants.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, want]) => agentRole(id, want)),
	];
}

function projectResolution(settings: Readonly<PancodeSettings>, resolution: RouteResolution): RoleRouteProjection {
	const [first, ...rest] = resolution.targets;
	const target = first ? formatRouteTarget(targetWithDefaultModel(settings, first)) : null;
	const head = resolution.steps.find((step) => step.skipped === null);
	const origin: RouteOrigin | null = head
		? { scope: head.scope, key: head.key, ...(head.set !== undefined ? { set: head.set } : {}) }
		: null;
	const fallbacks = rest.map((entry) => formatRouteTarget(targetWithDefaultModel(settings, entry)));
	const skipped = resolution.steps
		.filter((step): step is typeof step & { skipped: string } => step.skipped !== null)
		.map((step) => ({
			scope: step.scope,
			key: step.key,
			...(step.set !== undefined ? { set: step.set } : {}),
			target: step.target,
			reason: step.skipped,
		}));
	return {
		status: resolution.status,
		target,
		origin,
		fallbacks,
		hosts: [...resolution.hosts],
		...(resolution.placedBy !== null ? { placedBy: resolution.placedBy } : {}),
		...(resolution.order === "measured" ? { order: "measured" as const } : {}),
		skipped,
	};
}

/** An allowlisted projection: never serialize connection entries, auth, URLs, external-agent commands, or arbitrary JSON. */
export function settingsAwareness(
	settings: Readonly<PancodeSettings>,
	query = "",
	offset = 0,
	limit = 12,
	options: SettingsAwarenessOptions = {},
) {
	const area = resolveSharedSettingsArea(query);
	const terms = query.toLowerCase().split(/\s+/).filter(Boolean);

	const controls = SETTING_CONTROLS.map((control, index) => {
		const text = `${control.path} ${control.label} ${control.description}`.toLowerCase();
		const score = terms.filter((term) => text.includes(term)).length;
		return { control, index, score };
	})
		.filter(({ control, score }) => (area ? settingsAreaForPath(control.path) === area : terms.length === 0 || score > 0))
		.sort((a, b) => (area ? a.index - b.index : b.score - a.score || a.index - b.index))
		.map(({ control }) => control);

	const rows = controls.slice(offset, offset + limit).map((control) => {
		const disclose =
			control.kind === "number" ||
			control.kind === "boolean" ||
			Boolean(control.choices) ||
			SAFE_STRING_VALUES.has(control.path);
		return {
			path: control.path,
			label: control.label,
			description: control.description,
			...(disclose
				? { value: getAtPath(settings, control.path) ?? null }
				: { valueOmitted: "Free-form or structured value; inspect through the user settings UI." }),
			...(control.choices ? { choices: control.choices } : {}),
			tui: control.menu
				? `/settings ${settingsAreaForPath(control.path)}`
				: "no /settings row; Edit settings file in /settings advanced",
			cli: `pancode configure --section ${settingsAreaForPath(control.path)}`,
		};
	});

	const roles: Record<string, RoleRouteProjection> = {};
	for (const spec of routeRoleSpecsFor(settings, options.agents)) {
		roles[spec.id] = projectResolution(settings, routeOf(settings, spec, options.unusable));
	}

	const inventory =
		options.inventory ??
		settings.connections.map((connection) => ({
			id: connection.id,
			runtime: connection.runtime,
			defaultModel: connection.defaultModel ?? null,
		}));

	return {
		scope: "effective settings for the running session; includes its overrides",
		routing: {
			roles,
			routeSets: structuredClone(settings.routeSets),
			inventory,
			note:
				'Every role above is resolved narrowest scope first (call, session, thread, project.local, project, user, default), specific role before its group. Call context(scope="plan") for computed defaults and context(scope="review") for harness findings.',
		},
		posture: describeSettingsPosture(settings),
		limits: {
			sessionCostUsd: settings.safety.limits.sessionCostUsd,
			chatToolCallsPerTurn: settings.safety.limits.chatToolCallsPerTurn,
			workerToolCallsPerRun: settings.fleet.limits.toolCallsPerRun,
			workerPermissionMode: settings.fleet.permissions.mode,
			concurrency: settings.fleet.concurrency,
		},
		note:
			"Answer current-configuration questions from this live snapshot; documentation describes behavior, not this session's configured values. For zero search matches, retry this settings scope with a short key or no query instead of reading whole guides. These are configured ceilings, not remaining budgets. This read changes nothing. When the user explicitly asks to change routes or settings, use configure_pancode with scope (session, thread, project, user) for routes.<key> or preview/apply for persistent edits; never edit settings files or run pancode configure, routes, connections or auth via bash to bypass approval, and never handle API keys.",
		rows,
		total: controls.length,
		nextOffset: offset + rows.length < controls.length ? offset + rows.length : null,
	};
}
