// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Session-owned live routing state.
 *
 * Saved settings (settings.yaml) are defaults shared by every PanCode process.
 * Live routing for a running session — active orchestrator connection/model/
 * thinking, the fleet default used by /run, and the configured model-cycle scope list —
 * is owned by the process that is running the session. Each process seeds its
 * routing from saved settings at boot and afterwards reads everything through
 * an effective view: the shared snapshot (connections, theme, safety, retry, …)
 * with the session's routing fields overlaid.
 *
 * Interactive routing changes update the session state first (immediate
 * effect in this session) and write through to saved settings so new sessions
 * inherit them. External writes to settings.yaml — another PanCode session, the
 * CLI, an editor — update the shared snapshot and therefore the defaults, but
 * never redirect a running session's routing.
 */

import type { PancodeSettings } from "./config.js";
import { keepConnectionOrigins } from "./project-connection-urls.js";
import {
	attachRouteLayers,
	buildRouteLayer,
	formatRouteEntry,
	keepRouteLayers,
	mainRoute,
	overlayRouteLayer,
	type RouteEntryValue,
	type RouteTableRaw,
	routeLayersOf,
	routeOf,
} from "./route-layers.js";
import { formatRouteTarget, parseRouteTarget, type RouteTarget } from "./routes.js";
import type { ThinkingLevel } from "./views/thinking-levels.js";

export interface SessionRoutingState {
	/** Session-scoped route table (narrower than thread/project/user). */
	routes: RouteTableRaw;
	/** Model-picker quick-switch cycle list for this session. */
	scope: string[];
}

/**
 * Partial session routing update. A `null` entry in `routes` clears that role/key from session scope so narrower
 * layers below take over again.
 */
export interface RoutingPatch {
	routes?: Record<string, RouteEntryValue | null>;
	scope?: string[];
}

/** Seed the session route table from any boot-time `call` layer, plus the saved model-cycle list. */
export function seedSessionRouting(saved: Readonly<PancodeSettings>): SessionRoutingState {
	const routes: RouteTableRaw = {};
	const callLayer = routeLayersOf(saved, { includeDefault: false }).find((layer) => layer.scope === "call");
	if (callLayer !== undefined) {
		if (callLayer.set !== undefined) routes.use = callLayer.set.name;
		for (const [key, entry] of Object.entries(callLayer.table.routes)) routes[key] = formatRouteEntry(entry);
		for (const [job, agent] of Object.entries(callLayer.table.tasks)) routes[`task.${job}`] = agent;
	}
	return {
		routes,
		scope: [...saved.chat.modelPicker.cycleSet],
	};
}

/**
 * Effective settings view: the shared snapshot with the session's route layer overlaid on top of its per-origin file
 * layers. Everything that resolves a route, and every UI surface that displays routing, reads through this view.
 */
export function applySessionRouting(saved: Readonly<PancodeSettings>, routing: SessionRoutingState): PancodeSettings {
	const view = structuredClone(saved) as PancodeSettings;
	keepConnectionOrigins(saved.connections, view.connections);
	const baseLayers = routeLayersOf(saved, { includeDefault: false });
	const sessionLayer = buildRouteLayer("session", routing.routes, view.routeSets);
	attachRouteLayers(view, overlayRouteLayer(baseLayers, sessionLayer));
	view.chat.modelPicker.cycleSet = [...routing.scope];
	return view;
}

export function applyRoutingPatch(routing: SessionRoutingState, patch: RoutingPatch): void {
	if (patch.routes !== undefined) {
		for (const [key, value] of Object.entries(patch.routes)) {
			if (value === null) delete routing.routes[key];
			else routing.routes[key] = value;
		}
	}
	if (patch.scope !== undefined) routing.scope = [...patch.scope];
}

/**
 * Move the live route, then persist it; a persist that throws puts the route
 * back before rethrowing. `onChange` runs after each move so derived
 * projections follow both the change and its rollback.
 */
export function commitRoutingPatch(
	routing: SessionRoutingState,
	patch: RoutingPatch,
	persist: () => void,
	onChange: () => void,
): void {
	const prior = structuredClone(routing);
	applyRoutingPatch(routing, patch);
	onChange();
	try {
		persist();
	} catch (error) {
		routing.routes = prior.routes;
		routing.scope = prior.scope;
		onChange();
		throw error;
	}
}

interface RoutingGestureDeps {
	/** Current main route (connection, model, thinkingLevel) so gestures preserve untouched parts. */
	currentMain(): { connection: string; model: string | null; thinkingLevel: ThinkingLevel | null } | null;
	/** The level Shift+Tab steps to from the active main route's current one. */
	nextThinkingLevel(): ThinkingLevel;
	/** The next entry of the scoped model cycle, or null when the cycle is empty. */
	nextScopedConnection(direction: "forward" | "backward"): { connection: string; model: string | null } | null;
	apply(patch: RoutingPatch, scope: "session" | "global"): void;
}

interface RoutingGestures {
	cycleThinking(): void;
	cycleScopedModel(direction: "forward" | "backward"): boolean;
}

/**
 * Keyboard routing gestures (the Shift+Tab thinking cycle and the scoped model
 * cycle) write `main` at session scope only, leaving saved settings untouched.
 */
export function createRoutingGestures(deps: RoutingGestureDeps): RoutingGestures {
	return {
		cycleThinking(): void {
			const current = deps.currentMain();
			if (!current) return;
			const target = formatRouteTarget({
				connection: current.connection,
				model: current.model,
				thinkingLevel: deps.nextThinkingLevel(),
			});
			deps.apply({ routes: { main: target } }, "session");
		},
		cycleScopedModel(direction): boolean {
			const next = deps.nextScopedConnection(direction);
			if (!next) return false;
			const current = deps.currentMain();
			const target = formatRouteTarget({
				connection: next.connection,
				model: next.model,
				thinkingLevel: current?.thinkingLevel ?? null,
			});
			deps.apply({ routes: { main: target } }, "session");
			return true;
		},
	};
}

/** The route a session last recorded running on; see domains/session/resumed-route.ts. */
export interface ResumedRoute {
	connection: string | null;
	model: string | null;
	/** Present when the session recorded its initial thinking level or a change. */
	thinkingLevel?: ThinkingLevel;
	/** The selection the route clamped to `thinkingLevel`, when the newest thinking row recorded one (bt-37). */
	thinkingSelection?: ThinkingLevel;
}

interface ResumedRoutingPlan {
	/** Session-scoped patch that puts `main` back on the session's own; null when nothing moves. */
	patch: RoutingPatch | null;
	/** Operator-facing line when the recorded route can no longer be restored. */
	notice: string | null;
}

/**
 * Plan the session-scope `main` change that resuming a session implies. Restores the session's recorded route at
 * session scope: `pinned.route` and `pinned.thinking` mark what an explicit CLI flag already chose, and a recorded
 * connection that is no longer configured keeps the current route and says so rather than failing the turn.
 */
export function planResumedRouting(
	route: ResumedRoute,
	settings: Readonly<PancodeSettings>,
	pinned: { route?: boolean; thinking?: boolean } = {},
	defaultThinkingLevel: ThinkingLevel = mainRoute(settings)?.thinkingLevel ?? "off",
): ResumedRoutingPlan {
	const current = mainRoute(settings);
	let connection = current?.connection ?? null;
	let model = current?.model ?? null;
	let thinkingLevel: ThinkingLevel | null = current?.thinkingLevel ?? null;
	let changed = false;
	let notice: string | null = null;

	if (pinned.route !== true && route.connection !== null && route.model !== null) {
		if (!settings.connections.some((entry) => entry.id === route.connection)) {
			const kept = current === null ? "the current route" : `${current.connection}/${current.model ?? "(no model)"}`;
			notice = `resumed session ran on ${route.connection}/${route.model}, which is no longer configured; continuing on ${kept}.`;
		} else if (route.connection !== current?.connection || route.model !== current?.model) {
			connection = route.connection;
			model = route.model;
			changed = true;
		}
	}

	const recordedThinking = route.thinkingLevel ?? defaultThinkingLevel;
	const liveThinking = current?.thinkingLevel ?? "off";
	if (pinned.thinking !== true && recordedThinking !== liveThinking && route.thinkingSelection !== liveThinking) {
		thinkingLevel = recordedThinking;
		changed = true;
	}

	if (!changed || connection === null) return { patch: null, notice };
	return {
		patch: { routes: { main: formatRouteTarget({ connection, model, thinkingLevel }) } },
		notice,
	};
}

/**
 * Session-local overrides for the non-routing settings surface (autonomy,
 * budget, compaction, retry, …).
 */
export type SessionOverrides = Map<string, unknown>;

/** True for the dotted paths owned by the session routing state (never overrides). */
export function isRoutingPath(path: string): boolean {
	return path === "routes" || path.startsWith("routes.") || path === "chat.modelPicker.cycleSet";
}

/** Read a leaf from a settings blob by dotted object path. Missing ⇒ undefined. */
export function getAtPath(source: Readonly<PancodeSettings>, path: string): unknown {
	let cursor: unknown = source;
	for (const key of path.split(".")) {
		if (cursor === null || typeof cursor !== "object") return undefined;
		cursor = (cursor as Record<string, unknown>)[key];
	}
	return cursor;
}

/**
 * Set (or, when `value === undefined`, delete) a leaf on a settings blob by
 * dotted object path. Intermediate objects must already exist.
 */
export function setAtPath(target: PancodeSettings, path: string, value: unknown): void {
	const keys = path.split(".");
	const last = keys.pop();
	if (last === undefined) return;
	let cursor: Record<string, unknown> = target as unknown as Record<string, unknown>;
	for (const key of keys) {
		const nextCursor = cursor[key];
		if (nextCursor === null || typeof nextCursor !== "object") return;
		cursor = nextCursor as Record<string, unknown>;
	}
	if (value === undefined) delete cursor[last];
	else cursor[last] = value;
}

/**
 * Effective non-routing view: the shared snapshot with the session's overrides
 * applied. Returns the base untouched when there are no overrides.
 */
export function applyOverrides(base: Readonly<PancodeSettings>, overrides: SessionOverrides): PancodeSettings {
	if (overrides.size === 0) return base as PancodeSettings;
	const view = structuredClone(base) as PancodeSettings;
	keepConnectionOrigins(base.connections, view.connections);
	keepRouteLayers(base, view);
	for (const [path, value] of overrides) setAtPath(view, path, value);
	return view;
}

function sameMainTarget(a: RouteTarget | null, b: RouteTarget | null): boolean {
	return (
		(a?.connection ?? null) === (b?.connection ?? null) &&
		(a?.model ?? null) === (b?.model ?? null) &&
		(a?.thinkingLevel ?? null) === (b?.thinkingLevel ?? null)
	);
}

/**
 * Preserve a running session's effective concrete `main` target when an external settings snapshot diverges underneath
 * it, and release an auto-preserved `main` once the saved layers converge back to that exact target.
 */
export function reconcileExternalMainRoute(
	previousView: Readonly<PancodeSettings>,
	nextBase: Readonly<PancodeSettings>,
	routing: SessionRoutingState,
	preservedByDivergence: boolean,
): { view: PancodeSettings; preservedByDivergence: boolean } {
	const candidate = applySessionRouting(nextBase, routing);
	if (preservedByDivergence) {
		const keptMain = mainRoute(candidate);
		if (keptMain !== null) {
			const { main: _dropped, ...otherRoutes } = routing.routes;
			const unpinned = applySessionRouting(nextBase, { ...routing, routes: otherRoutes });
			if (sameMainTarget(keptMain, mainRoute(unpinned))) {
				delete routing.routes.main;
				return { view: unpinned, preservedByDivergence: false };
			}
		}
		return { view: candidate, preservedByDivergence: true };
	}
	const prevMain = mainRoute(previousView);
	if (prevMain === null || sameMainTarget(prevMain, mainRoute(candidate))) {
		return { view: candidate, preservedByDivergence: false };
	}
	const hadExplicitMain = Object.hasOwn(routing.routes, "main");
	routing.routes.main = formatRouteTarget(prevMain);
	return {
		view: applySessionRouting(nextBase, routing),
		preservedByDivergence: !hadExplicitMain,
	};
}

interface RoutingChangeNotice {
	kind: "external-divergence" | "active-connection-removed";
	level: "info" | "warning";
	text: string;
}

function activeMainConnection(effective: Readonly<PancodeSettings>): string | null {
	const live = mainRoute(effective)?.connection ?? null;
	if (live !== null) return live;
	const skipped = routeOf(effective, "main").steps.find(
		(entry) => (entry.scope === "session" || entry.scope === "call") && entry.target !== "main" && entry.target !== "off",
	);
	return skipped ? (parseRouteTarget(skipped.target)?.connection ?? null) : null;
}

/**
 * The two advisory notices a running session emits when an external writer
 * moves settings.yaml underneath it.
 */
function routingChangeNotices(
	changedPaths: ReadonlyArray<string>,
	saved: Readonly<PancodeSettings>,
	effective: Readonly<PancodeSettings>,
	options?: { commandHints?: boolean },
): RoutingChangeNotice[] {
	const notices: RoutingChangeNotice[] = [];
	const diverged: string[] = [];
	const connectionsTouched = changedPaths.some((path) => path === "connections" || path.startsWith("connections."));
	const routesTouched =
		connectionsTouched ||
		changedPaths.some(
			(path) => path === "routes" || path.startsWith("routes.") || path === "routeSets" || path.startsWith("routeSets."),
		);
	const effectiveMain = mainRoute(effective);
	const activeConnection = activeMainConnection(effective);
	const activeConnectionRemoved =
		activeConnection !== null && connectionsTouched && !saved.connections.some((entry) => entry.id === activeConnection);
	if (routesTouched && effectiveMain !== null && !activeConnectionRemoved) {
		if (!sameMainTarget(mainRoute(saved), effectiveMain)) diverged.push("main route");
	}
	if (
		changedPaths.some((path) => path === "chat.modelPicker.cycleSet") &&
		saved.chat.modelPicker.cycleSet.join(",") !== effective.chat.modelPicker.cycleSet.join(",")
	) {
		diverged.push("Scoped model cycle set");
	}
	if (diverged.length > 0) {
		const hint = options?.commandHints ? " Change live routing via /routes or /model." : "";
		notices.push({
			kind: "external-divergence",
			level: "info",
			text: `settings.yaml changed (${diverged.join(", ")}). This session keeps its routing; new sessions use the saved defaults.${hint}`,
		});
	}
	if (activeConnectionRemoved) {
		const hint = options?.commandHints ? " (/model)" : "";
		notices.push({
			kind: "active-connection-removed",
			level: "warning",
			text: `active connection '${activeConnection}' was removed from settings.yaml; chat turns will fail until you pick a new connection${hint}.`,
		});
	}
	return notices;
}

/** Deduplicate routing notices per session across repeated reloads (for example edit then re-trust). */
export function createRoutingNoticeGate() {
	const announced = new Map<RoutingChangeNotice["kind"], string>();
	return {
		reset(): void {
			announced.clear();
		},
		next(
			changedPaths: ReadonlyArray<string>,
			saved: Readonly<PancodeSettings>,
			effective: Readonly<PancodeSettings>,
			options?: { commandHints?: boolean },
		): { emit: RoutingChangeNotice[]; cleared: RoutingChangeNotice["kind"][] } {
			const notices = routingChangeNotices(changedPaths, saved, effective, options);
			const cleared: RoutingChangeNotice["kind"][] = [];
			const effectiveMain = mainRoute(effective);
			const activeConnection = activeMainConnection(effective);
			if (
				announced.has("external-divergence") &&
				effectiveMain !== null &&
				sameMainTarget(mainRoute(saved), effectiveMain) &&
				saved.chat.modelPicker.cycleSet.join(",") === effective.chat.modelPicker.cycleSet.join(",")
			) {
				announced.delete("external-divergence");
				cleared.push("external-divergence");
			}
			if (
				announced.has("active-connection-removed") &&
				(activeConnection === null || saved.connections.some((entry) => entry.id === activeConnection))
			) {
				announced.delete("active-connection-removed");
				cleared.push("active-connection-removed");
			}
			const emit: RoutingChangeNotice[] = [];
			for (const notice of notices) {
				if (announced.get(notice.kind) === notice.text) continue;
				announced.set(notice.kind, notice.text);
				emit.push(notice);
			}
			return { emit, cleared };
		},
	};
}
