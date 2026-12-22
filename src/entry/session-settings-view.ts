// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The live session's effective settings: saved settings under this process's
 * startup overrides, the conversation's "for this session only" overrides and
 * the session routing state, plus every mutation that moves one of those
 * layers or writes through to a saved one.
 *
 * The composition root builds it once, after the routing state is seeded,
 * then publishes `getCurrentSettings` as the late-bound settings slot before
 * `start` runs the first projection and subscribes to session and config
 * changes.
 */

import type { AcpSafeSettingsSnapshot } from "../acp/server-options.js";
import type { AcpSafeSettingsPatch } from "../acp/types-settings.js";
import type { PancodeSettings, SettingsMutator } from "../core/config.js";
import { configureGitCommitAttribution } from "../core/git-commit-attribution.js";
import { configureGuardrails, guardrailValuesFromSettings } from "../core/guardrails.js";
import {
	mainRoute,
	type RouteEntryValue,
	type RouteTableRaw,
	registerRouteWriters,
	routeWriteShadows,
	setDefaultRouteLayer,
	setRoutes,
} from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import {
	applyOverrides,
	applyRoutingPatch,
	applySessionRouting,
	commitRoutingPatch,
	createRoutingGestures,
	getAtPath,
	isRoutingPath,
	type RoutingPatch,
	reconcileExternalMainRoute,
	type SessionOverrides,
	type SessionRoutingState,
	setAtPath,
	type TeamRouting,
} from "../core/session-routing.js";
import {
	effectiveSettings,
	type SettingsOrigin,
	settingsSourceFor,
	updateLayeredSettings,
	updateProjectLocalSettings,
	writeProjectLocalRoutes,
	writeUserRoutes,
} from "../core/settings-layers.js";
import { liveRouteProblem } from "../core/settings-validate.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { ConfigChangeSource } from "../core/telemetry/live-events.js";
import { type HostSettingOrigin, hostInterfaceValues } from "../core/terminal-host.js";
import { mailHost } from "../domains/agentives/index.js";
import type { ConfigContract } from "../domains/config/contract.js";
import { diffSettings } from "../domains/config/index.js";
import { configureRunEventJournal } from "../domains/dispatch/run-event-journal.js";
import type { ProvidersContract, ThinkingLevel } from "../domains/providers/index.js";
import {
	isOrchestratorEligibleRuntime,
	modelOfferForStatus,
	resolveModelRuntimeCapabilitiesForProviders,
	resolveRuntimeConnection,
	THINKING_LEVELS,
} from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { registerBuiltinRuntimes } from "../domains/providers/runtimes/builtins.js";
import type { SessionContract } from "../domains/session/contract.js";
import { restoreResumedSessionRoute } from "../domains/session/resumed-route.js";
import { appendSessionThinkingLevel } from "../domains/session/thinking-route.js";
import type { clampThinkingLevel, selectModel } from "../session-control/index.js";

type SettingsScope = "session" | "project" | "global";

interface SessionSettingsViewDeps {
	config: ConfigContract | undefined;
	providers: ProvidersContract;
	session: SessionContract | undefined;
	bus: TelemetryHub;
	/** Process-wide overrides from the command line; the root may still add to it before the first read. */
	startupOverrides: SessionOverrides;
	sessionRouting: SessionRoutingState;
	/** Route flags on this process's command line, which outrank a resumed session's recorded route. */
	routePins?: { route?: boolean; thinking?: boolean };
	/** Session-control's model decisions, passed in so this module stays off the Stage 0 seam. */
	selectModel: typeof selectModel;
	clampThinkingLevel: typeof clampThinkingLevel;
}

function advanceThinkingLevel(current: ThinkingLevel, available: ReadonlyArray<ThinkingLevel>): ThinkingLevel {
	const levels = available.length > 0 ? available : THINKING_LEVELS;
	if (!levels.includes(current)) return levels[0] ?? "off";
	const idx = levels.indexOf(current);
	return levels[(idx + 1) % levels.length] ?? "off";
}

/**
 * Scoped model cycle actions step the orchestrator through the `scope` list of connection
 * ids or connection/model refs. Absent scope is a no-op so unconfigured users feel nothing.
 */
function advanceScopedConnection(
	settings: Readonly<PancodeSettings>,
	direction: "forward" | "backward",
): { connection: string; model: string | null } | null {
	const scope = settings.chat.modelPicker.cycleSet ?? [];
	if (scope.length === 0) return null;
	const registry = getRuntimeRegistry();
	if (registry.list().length === 0) registerBuiltinRuntimes(registry);
	const filteredScope = scope.filter((entry) => {
		const [connectionId] = entry.split("/");
		const connection = settings.connections.find((e) => e.id === connectionId);
		if (!connection) return false;
		const runtime = registry.get(connection.runtime);
		return runtime !== null && isOrchestratorEligibleRuntime(runtime);
	});
	if (filteredScope.length === 0) return null;
	const active = mainRoute(settings);
	const activeConnection = active?.connection ?? "";
	const activeModel = active?.model ?? "";
	const activeCombinedRef =
		activeConnection.length > 0 && activeModel.length > 0 ? `${activeConnection}/${activeModel}` : "";
	const idx = filteredScope.findIndex((entry) => entry === activeCombinedRef || entry === activeConnection);
	const base = idx === -1 ? 0 : idx + (direction === "forward" ? 1 : filteredScope.length - 1);
	const next = filteredScope[base % filteredScope.length];
	if (!next) return null;
	const [connectionId, ...modelParts] = next.split("/");
	if (!connectionId) return null;
	if (modelParts.length > 0) {
		return { connection: connectionId, model: modelParts.join("/") };
	}
	if (activeConnection === connectionId) {
		return { connection: connectionId, model: activeModel || null };
	}
	const descriptor = settings.connections.find((entry) => entry.id === connectionId);
	return { connection: connectionId, model: descriptor?.defaultModel ?? null };
}

function applyRoutesPatchToSaved(saved: PancodeSettings, patch: RoutingPatch): void {
	if (patch.routes !== undefined) {
		for (const [key, value] of Object.entries(patch.routes)) {
			if (value === null) delete saved.routes[key];
			else saved.routes[key] = value;
		}
	}
	if (patch.scope !== undefined) saved.chat.modelPicker.cycleSet = [...patch.scope];
}

function routesPatchEditsMain(
	routes: Record<string, RouteEntryValue | null> | undefined,
	routeSets: Readonly<PancodeSettings["routeSets"]>,
): boolean {
	return (
		routes !== undefined &&
		(Object.hasOwn(routes, "main") ||
			(typeof routes.use === "string" && Object.hasOwn(routeSets[routes.use] ?? {}, "main")))
	);
}

interface MainChoice {
	connection: string;
	model: string;
	thinkingLevel?: ThinkingLevel | undefined;
	/** Other jobs the same pick is for, written with main in one go. */
	routes?: RouteTableRaw | undefined;
}

/** Put a pick on main at a scope, after checking that its connection can run the main chat. */
function selectMain(
	deps: Pick<SessionSettingsViewDeps, "providers" | "selectModel">,
	current: Readonly<PancodeSettings>,
	choice: MainChoice,
	scope: SettingsScope,
): void {
	const { connection, model } = choice;
	const thinkingLevel = choice.thinkingLevel ?? mainRoute(current)?.thinkingLevel ?? "low";
	deps.selectModel(
		deps.providers,
		{ connection, model, thinkingLevel },
		(selected) => {
			const routes = { ...choice.routes, main: formatRouteTarget(selected) };
			if (scope === "session") {
				setRoutes("session", routes);
				return;
			}
			setRoutes(scope === "global" ? "user" : "project.local", routes);
			// A wider save ends this session's own pins for the same keys, so the choice is in effect.
			setRoutes("session", Object.fromEntries(Object.keys(routes).map((key) => [key, null])));
		},
		current.chat.modelPicker.recentLimit,
	);
}

/** A resumed lane is back on the route it last ran. When that is its team's, it is no pin of the lane's own (#99). */
function releaseResumedMain(
	deps: SessionSettingsViewDeps,
	saved: Readonly<PancodeSettings>,
	kept: ReturnType<typeof mainRoute>,
): void {
	const { sessionRouting: routing, providers } = deps;
	const { main: _resumed, ...routes } = routing.routes;
	const main = mainRoute(applySessionRouting(saved, { ...routing, routes }));
	if (!main || main.connection !== kept?.connection || main.model !== kept.model) return;
	// The ledger keeps the level the model ran at, which can be lower than the one the team's route asks for.
	const [level, keptLevel] = [main, kept].map((route) =>
		deps.clampThinkingLevel(providers, route.connection, route.model, route.thinkingLevel ?? "off"),
	);
	if (level === keptLevel) routing.routes = routes;
}

const TOP_LEVEL_SKIP_KEYS: ReadonlySet<string> = new Set(["routes"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const proto = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

function settingsDeepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (Number.isNaN(a) && Number.isNaN(b)) return true;
	if (Array.isArray(a) || Array.isArray(b)) {
		if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
		return a.every((entry, idx) => settingsDeepEqual(entry, b[idx]));
	}
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	const aKeys = Object.keys(a).filter((key) => a[key] !== undefined);
	const bKeys = Object.keys(b).filter((key) => b[key] !== undefined);
	if (aKeys.length !== bKeys.length) return false;
	return aKeys.every((key) => Object.hasOwn(b, key) && settingsDeepEqual(a[key], b[key]));
}

/**
 * Apply only the fields that changed between `current` and `next` onto `target`
 * (cloned from `fresh`), leaving untouched leaves (including values inherited
 * from project, host, or concurrent user layers) at `fresh`'s values.
 */
function patchSettingsDelta(
	target: Record<string, unknown>,
	current: Record<string, unknown>,
	next: Record<string, unknown>,
	skipKeys?: ReadonlySet<string>,
): void {
	const keys = new Set([...Object.keys(current), ...Object.keys(next)]);
	for (const key of keys) {
		if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
		if (skipKeys?.has(key)) continue;
		const prevVal = current[key];
		const nextVal = next[key];
		if (settingsDeepEqual(prevVal, nextVal)) continue;
		if (nextVal === undefined) {
			delete target[key];
			continue;
		}
		const targetVal = target[key];
		// A group the saved settings lack is written whole, so a required sibling is never left out.
		if (isPlainObject(prevVal) && isPlainObject(nextVal) && isPlainObject(targetVal)) {
			patchSettingsDelta(targetVal, prevVal, nextVal);
			continue;
		}
		target[key] = structuredClone(nextVal);
	}
}

function mergeChangedSettingsBlob(
	fresh: PancodeSettings,
	current: PancodeSettings,
	next: PancodeSettings,
	scopeChanged: boolean,
	overridePaths: ReadonlyArray<string>,
): PancodeSettings {
	const persisted = structuredClone(fresh);
	patchSettingsDelta(
		persisted as unknown as Record<string, unknown>,
		current as unknown as Record<string, unknown>,
		next as unknown as Record<string, unknown>,
		TOP_LEVEL_SKIP_KEYS,
	);
	persisted.chat.modelPicker.cycleSet = scopeChanged
		? [...next.chat.modelPicker.cycleSet]
		: [...fresh.chat.modelPicker.cycleSet];
	for (const path of overridePaths) {
		setAtPath(persisted, path, structuredClone(getAtPath(fresh, path)));
	}
	return persisted;
}

interface SessionCommitOps {
	sessionRouting: SessionRoutingState;
	getSessionOverrides(): SessionOverrides;
	getCurrentSettings(): PancodeSettings;
	bumpSessionState(): void;
	clearPreservedMain(
		routes: Record<string, RouteEntryValue | null> | undefined,
		routeSets: PancodeSettings["routeSets"],
	): void;
	withExplicitMainSave(editsMain: boolean, run: () => void): void;
	applyRoutingAtScope(patch: RoutingPatch, scope: SettingsScope, source: ConfigChangeSource): void;
	publishSessionSettingsChange(previous: PancodeSettings, source: ConfigChangeSource): void;
	persistCurrentThinkingLevel(): void;
	persistForScope(scope: "project" | "global"): (mutator: SettingsMutator, source: ConfigChangeSource) => void;
}

function clearedRoutingPatch(patch: RoutingPatch): RoutingPatch {
	return {
		...(patch.routes !== undefined
			? { routes: Object.fromEntries(Object.keys(patch.routes).map((key) => [key, null])) }
			: {}),
		...(patch.scope !== undefined ? { scope: patch.scope } : {}),
	};
}

function commitSingleSetting(
	ops: SessionCommitOps,
	id: string,
	next: PancodeSettings,
	scope: SettingsScope,
	source: ConfigChangeSource,
): void {
	if (id === "chat.modelPicker.cycleSet") {
		ops.applyRoutingAtScope({ scope: [...next.chat.modelPicker.cycleSet] }, scope, source);
		return;
	}
	if (id === "routes" || id.startsWith("routes.")) {
		const key = id === "routes" ? null : id.slice("routes.".length);
		if (key !== null) {
			const value = (next.routes[key] ?? null) as RouteEntryValue | null;
			ops.applyRoutingAtScope({ routes: { [key]: value } }, scope, source);
			return;
		}
		const patchRoutes: Record<string, RouteEntryValue | null> = {};
		for (const [k, v] of Object.entries(next.routes)) patchRoutes[k] = v;
		ops.applyRoutingAtScope({ routes: patchRoutes }, scope, source);
		return;
	}
	const previous = ops.getCurrentSettings();
	const value = getAtPath(next, id);
	const overrides = ops.getSessionOverrides();
	if (scope === "session") {
		overrides.set(id, value);
		ops.bumpSessionState();
		ops.publishSessionSettingsChange(previous, source);
		return;
	}
	const hadOverride = overrides.has(id);
	const priorOverride = overrides.get(id);
	overrides.delete(id);
	ops.bumpSessionState();
	try {
		ops.persistForScope(scope)((saved) => setAtPath(saved, id, value), source);
	} catch (error) {
		if (hadOverride) ops.getSessionOverrides().set(id, priorOverride);
		ops.bumpSessionState();
		throw error;
	}
}

function commitSettingsBatch(
	ops: SessionCommitOps,
	ids: ReadonlyArray<string>,
	next: PancodeSettings,
	scope: SettingsScope,
	source: ConfigChangeSource,
): void {
	const first = ids[0];
	if (first === undefined) return;
	if (ids.length === 1) {
		commitSingleSetting(ops, first, next, scope, source);
		return;
	}
	let patchRoutes: Record<string, RouteEntryValue | null> | undefined;
	let patchScope: string[] | undefined;
	const nonRouting: Array<{ id: string; value: unknown }> = [];
	for (const id of ids) {
		if (id === "chat.modelPicker.cycleSet") {
			patchScope = [...next.chat.modelPicker.cycleSet];
		} else if (id === "routes") {
			patchRoutes ??= {};
			for (const [k, v] of Object.entries(next.routes)) patchRoutes[k] = v;
		} else if (id.startsWith("routes.")) {
			const key = id.slice("routes.".length);
			patchRoutes ??= {};
			patchRoutes[key] = (next.routes[key] ?? null) as RouteEntryValue | null;
		} else {
			nonRouting.push({ id, value: getAtPath(next, id) });
		}
	}
	const hasRouting = patchRoutes !== undefined || patchScope !== undefined;
	const routingPatch: RoutingPatch = {
		...(patchRoutes !== undefined ? { routes: patchRoutes } : {}),
		...(patchScope !== undefined ? { scope: patchScope } : {}),
	};
	if (scope === "session") {
		const previous = ops.getCurrentSettings();
		if (hasRouting) {
			ops.clearPreservedMain(routingPatch.routes, previous.routeSets);
			applyRoutingPatch(ops.sessionRouting, routingPatch);
		}
		const overrides = ops.getSessionOverrides();
		for (const { id, value } of nonRouting) overrides.set(id, value);
		ops.bumpSessionState();
		ops.publishSessionSettingsChange(previous, source);
		if (hasRouting) ops.persistCurrentThinkingLevel();
		return;
	}
	const current = ops.getCurrentSettings();
	const editsMain = hasRouting && routesPatchEditsMain(routingPatch.routes, current.routeSets);
	const overrides = ops.getSessionOverrides();
	const priorOverrides = new Map<string, { had: boolean; value: unknown }>();
	for (const { id } of nonRouting) {
		if (!priorOverrides.has(id)) {
			priorOverrides.set(id, { had: overrides.has(id), value: overrides.get(id) });
		}
	}
	for (const id of priorOverrides.keys()) overrides.delete(id);
	const persist = ops.persistForScope(scope);
	const runPersist = (): void =>
		persist((saved) => {
			if (hasRouting) applyRoutesPatchToSaved(saved, routingPatch);
			for (const { id, value } of nonRouting) setAtPath(saved, id, value);
		}, source);
	try {
		if (hasRouting) {
			ops.withExplicitMainSave(editsMain, () =>
				commitRoutingPatch(ops.sessionRouting, clearedRoutingPatch(routingPatch), runPersist, ops.bumpSessionState),
			);
		} else {
			ops.bumpSessionState();
			runPersist();
		}
	} catch (error) {
		if (priorOverrides.size > 0) {
			const liveOverrides = ops.getSessionOverrides();
			for (const [id, prior] of priorOverrides) {
				if (prior.had) liveOverrides.set(id, prior.value);
				else liveOverrides.delete(id);
			}
			ops.bumpSessionState();
		}
		throw error;
	}
	if (hasRouting) ops.persistCurrentThinkingLevel();
}

export function createSessionSettingsView(deps: SessionSettingsViewDeps) {
	const { config, providers, session, bus, startupOverrides, sessionRouting } = deps;
	const conversationOverrides = new Map<string, SessionOverrides>();
	let overrideSessionId = session?.current()?.id ?? null;
	let sessionOverrides: SessionOverrides = new Map();
	let forkParentId: string | null = null;
	let loadingSessionId: string | null = null;
	const syncConversationOverrides = (resumedId: string | null = loadingSessionId): boolean => {
		const incomingId = session?.current()?.id ?? null;
		if (incomingId === overrideSessionId) return false;
		if (overrideSessionId !== null) {
			conversationOverrides.set(overrideSessionId, sessionOverrides);
			// A team table belongs to one session; the next one's mail host brings its own (#99).
			delete sessionRouting.team;
		}
		let incomingOverrides = incomingId === null ? undefined : conversationOverrides.get(incomingId);
		if (incomingOverrides === undefined && incomingId !== null && incomingId !== resumedId) {
			if (overrideSessionId === null) incomingOverrides = sessionOverrides;
			else if (forkParentId === overrideSessionId) incomingOverrides = new Map(sessionOverrides);
		}
		overrideSessionId = incomingId;
		sessionOverrides = incomingOverrides ?? new Map();
		forkParentId = null;
		loadingSessionId = null;
		return true;
	};
	// Session route pins belong to the session they were made in. A later new session starts from the invocation's
	// own route flags again; the first session keeps a pick made before it existed, and a fork keeps its parent's.
	const bootRoutes = structuredClone(sessionRouting.routes);
	let hadSession = session?.current() != null;
	let preservedMainByDivergence = false;
	let suppressMainPreservation = false;
	let resumedMain = false;
	const withoutMainPreservation = (fn: () => void): void => {
		const prev = suppressMainPreservation;
		suppressMainPreservation = true;
		try {
			fn();
		} finally {
			suppressMainPreservation = prev;
		}
	};
	const reloadWithoutPreservation = (): void =>
		withoutMainPreservation(() => {
			config?.reload?.();
			bumpSessionState();
		});
	const clearPreservedMain = (
		routes: Record<string, RouteEntryValue | null> | undefined,
		routeSets: PancodeSettings["routeSets"],
	) => {
		if (!routesPatchEditsMain(routes, routeSets)) return;
		resumedMain = false;
		if (preservedMainByDivergence) delete sessionRouting.routes.main;
		preservedMainByDivergence = false;
	};
	const withExplicitMainSave = (editsMain: boolean, run: () => void): void => {
		if (!editsMain) {
			run();
			return;
		}
		const priorMain = sessionRouting.routes.main;
		const priorPreserved = preservedMainByDivergence;
		if (preservedMainByDivergence) {
			delete sessionRouting.routes.main;
			preservedMainByDivergence = false;
		}
		try {
			withoutMainPreservation(run);
		} catch (error) {
			if (priorPreserved) {
				if (priorMain !== undefined) sessionRouting.routes.main = priorMain;
				preservedMainByDivergence = true;
				cachedSettingsView = null;
			}
			throw error;
		}
	};
	const dropPriorSessionRoutes = (): void => {
		if (!hadSession) return;
		sessionRouting.routes = structuredClone(bootRoutes);
		sessionRouting.launch = new Set(Object.keys(bootRoutes));
		preservedMainByDivergence = false;
		bumpSessionState();
	};
	let sessionStateGeneration = 0;
	let cachedSettingsBase: Readonly<PancodeSettings> | null = null;
	let cachedSettingsGeneration = -1;
	let cachedSettingsView: PancodeSettings | null = null;
	const bumpSessionState = (): void => {
		sessionStateGeneration += 1;
		const settings = getCurrentSettings();
		configureGuardrails(guardrailValuesFromSettings(settings));
		configureRunEventJournal(settings.fleet.history.journal);
		configureGitCommitAttribution(settings.integrations.git);
	};
	const getCurrentSettings = (): PancodeSettings => {
		if (syncConversationOverrides()) bumpSessionState();
		const base = config?.get();
		if (base === undefined) {
			return applySessionRouting(
				applyOverrides(effectiveSettings(), new Map([...startupOverrides, ...sessionOverrides])),
				sessionRouting,
			);
		}
		if (
			cachedSettingsView !== null &&
			cachedSettingsBase === base &&
			cachedSettingsGeneration === sessionStateGeneration
		) {
			return cachedSettingsView;
		}
		const baseWithOverrides = applyOverrides(base, new Map([...startupOverrides, ...sessionOverrides]));
		const reconciled =
			cachedSettingsView !== null &&
			cachedSettingsBase !== null &&
			cachedSettingsBase !== base &&
			!suppressMainPreservation
				? reconcileExternalMainRoute(cachedSettingsView, baseWithOverrides, sessionRouting, preservedMainByDivergence)
				: null;
		const view = reconciled ? reconciled.view : applySessionRouting(baseWithOverrides, sessionRouting);
		if (reconciled) preservedMainByDivergence = reconciled.preservedByDivergence;
		cachedSettingsBase = base;
		cachedSettingsGeneration = sessionStateGeneration;
		cachedSettingsView = view;
		return view;
	};
	const currentThinkingLevelInput = (
		settings: PancodeSettings = getCurrentSettings(),
	): { level: string; effectiveLevel?: string } => {
		const main = mainRoute(settings);
		const level = main?.thinkingLevel ?? "off";
		const resolved =
			main?.connection && main.model
				? resolveRuntimeConnection(providers, {
						connectionId: main.connection,
						wireModelId: main.model,
						requestedThinkingLevel: level,
						use: "orchestrator",
						requireTools: false,
					})
				: null;
		const effectiveLevel = resolved?.ok ? resolved.connection.effectiveThinkingLevel : undefined;
		return { level, ...(effectiveLevel !== undefined ? { effectiveLevel } : {}) };
	};
	const persistCurrentThinkingLevel = (): void => {
		const meta = session?.current();
		if (!session || !meta) return;
		const { level, effectiveLevel } = currentThinkingLevelInput();
		appendSessionThinkingLevel(session, level, session.leafId(meta.id), effectiveLevel);
	};
	const settingOrigin = (path: string): SettingsOrigin | "session" | HostSettingOrigin => {
		if (path === "routes" && Object.keys(sessionRouting.routes).length > 0) return "session";
		if (path.startsWith("routes.") && Object.hasOwn(sessionRouting.routes, path.slice("routes.".length)))
			return "session";
		if (
			isRoutingPath(path) &&
			JSON.stringify(getAtPath(getCurrentSettings(), path)) !== JSON.stringify(getAtPath(effectiveSettings(config), path))
		) {
			return "session";
		}
		if (sessionOverrides.has(path)) return "session";
		const sources = config?.sources?.() ?? {};
		const origin = settingsSourceFor(sources, path);
		if (
			origin === "built-in" &&
			Object.hasOwn(
				hostInterfaceValues((key) => sources[key] !== undefined),
				path,
			)
		) {
			return "panterm";
		}
		return origin;
	};
	const persistSavedMutation = (mutator: SettingsMutator, source: ConfigChangeSource): void => {
		if (config?.update) config.update(mutator, source);
		else updateLayeredSettings(process.cwd(), mutator);
		bumpSessionState();
	};
	const persistProjectMutation = (mutator: SettingsMutator, source: ConfigChangeSource): void => {
		if (config?.updateProject) config.updateProject(mutator, source);
		else updateProjectLocalSettings(process.cwd(), mutator);
		bumpSessionState();
	};
	/**
	 * Save routes into one settings file as they are named. The merged-view save (`config.update`) refuses a key the
	 * folder also sets; a route save lands anyway, and the caller says which narrower level still decides.
	 */
	const writeSavedRoutes = (write: typeof writeProjectLocalRoutes, routes: RouteTableRaw): void =>
		withExplicitMainSave(routesPatchEditsMain(routes, getCurrentSettings().routeSets), () => {
			write(
				Object.entries(routes).map(([key, value]) => ({ key, value })),
				process.cwd(),
			);
			config?.reload?.();
			bumpSessionState();
		});
	const publishSessionSettingsChange = (previous: PancodeSettings, source: ConfigChangeSource): void => {
		const sessionId = session?.current()?.id;
		if (!sessionId) return;
		const settings = getCurrentSettings();
		const diff = diffSettings(previous, settings);
		if (diff.hotReload.length + diff.nextTurn.length + diff.restartRequired.length === 0) return;
		bus.emit("config.session_changed", { sessionId, diff, settings, previous, source, scope: "session" });
	};
	const start = (onDrain: (hook: () => void) => void): void => {
		bumpSessionState();
		const unregisterRouteWriters = registerRouteWriters({
			session(key, value) {
				const previous = getCurrentSettings();
				clearPreservedMain({ [key]: value }, previous.routeSets);
				applyRoutingPatch(sessionRouting, { routes: { [key]: value } });
				if (key === "main" && value === null) reloadWithoutPreservation();
				else bumpSessionState();
				publishSessionSettingsChange(previous, "slash-command");
				if (key === "main" || key === "use") persistCurrentThinkingLevel();
			},
			team(key, value) {
				const host = mailHost(session?.current()?.id ?? "");
				if (host === undefined) throw new Error("team routes need a running session with agent mail");
				host.setTeamRoute(key, value);
			},
			user: (routes) => writeSavedRoutes(writeUserRoutes, routes),
			"project.local": (routes) => writeSavedRoutes(writeProjectLocalRoutes, routes),
		});
		onDrain(() => {
			unregisterRouteWriters();
			setDefaultRouteLayer(null);
		});
		const unsubscribeConversationOverrides = [
			bus.subscribe("session.resume_started", ({ sessionId }) => {
				loadingSessionId = sessionId;
				queueMicrotask(() => {
					if (loadingSessionId === sessionId) loadingSessionId = null;
				});
			}),
			bus.subscribe("session.reattached", ({ sessionId }) => {
				hadSession = true;
				syncConversationOverrides(sessionId);
				reloadWithoutPreservation();
			}),
			bus.subscribe("session.parked", ({ sessionId, reason }) => {
				forkParentId = reason === "fork" ? sessionId : null;
				queueMicrotask(() => getCurrentSettings());
			}),
			bus.subscribe("session.created", () => {
				const isFork = Boolean(session?.current()?.parentSessionId);
				if (!isFork) dropPriorSessionRoutes();
				hadSession = true;
				if (!isFork) reloadWithoutPreservation();
				else {
					config?.reload?.();
					bumpSessionState();
				}
			}),
		];
		onDrain(() => {
			for (const unsubscribe of unsubscribeConversationOverrides) unsubscribe();
		});
		const unsubscribeSettingsProjectionSync = (["config.hot_reloaded", "config.next_turn_scheduled"] as const).map(
			(channel) =>
				bus.subscribe(channel, (payload) => withExplicitMainSave(Boolean(payload.localMainEdit), bumpSessionState)),
		);
		onDrain(() => {
			for (const unsubscribe of unsubscribeSettingsProjectionSync) unsubscribe();
		});
	};
	const applyRoutingAtScope = (patch: RoutingPatch, scope: SettingsScope, source: ConfigChangeSource): void => {
		if (scope === "global" || scope === "project") {
			const persist = scope === "global" ? persistSavedMutation : persistProjectMutation;
			const cleared = clearedRoutingPatch(patch);
			withExplicitMainSave(routesPatchEditsMain(patch.routes, getCurrentSettings().routeSets), () =>
				commitRoutingPatch(
					sessionRouting,
					cleared,
					() => persist((saved) => applyRoutesPatchToSaved(saved, patch), source),
					bumpSessionState,
				),
			);
			persistCurrentThinkingLevel();
			return;
		}
		const previous = getCurrentSettings();
		clearPreservedMain(patch.routes, previous.routeSets);
		applyRoutingPatch(sessionRouting, patch);
		bumpSessionState();
		publishSessionSettingsChange(previous, source);
		persistCurrentThinkingLevel();
	};
	/** Put a session's team tables in force, or say why the one its lead sent cannot be (#99). */
	const takeTeamRoutes = (team: TeamRouting): { refusal: string } | { mainMoved: boolean } => {
		const previous = getCurrentSettings();
		const received = team.received?.routes;
		const refusal = received === undefined ? null : liveRouteProblem(previous, received);
		if (refusal !== null) return { refusal };
		sessionRouting.team = team;
		if (received !== undefined && resumedMain) {
			releaseResumedMain(deps, config?.get() ?? effectiveSettings(), mainRoute(previous));
			resumedMain = false;
		}
		clearPreservedMain(received, previous.routeSets);
		applyRoutingAtScope({}, "session", "slash-command");
		return { mainMoved: JSON.stringify(mainRoute(previous)) !== JSON.stringify(mainRoute(getCurrentSettings())) };
	};
	const teamPins = (): string[] =>
		Object.keys(sessionRouting.team?.received?.routes ?? {}).filter((key) =>
			routeWriteShadows(getCurrentSettings(), "team", key).some((by) => !by.startsWith("team:")),
		);
	const selectAtScope = (choice: MainChoice, scope: SettingsScope): void =>
		selectMain(deps, getCurrentSettings(), choice, scope);
	const clampAtScope = (
		patch: { connection?: string; model?: string; thinkingLevel?: ThinkingLevel },
		scope: SettingsScope,
		source: ConfigChangeSource,
	): void => {
		const current = getCurrentSettings();
		const activeMain = mainRoute(current);
		const connection = patch.connection ?? activeMain?.connection ?? null;
		if (connection === null) return;
		const model = patch.model ?? activeMain?.model ?? null;
		const thinkingLevel = deps.clampThinkingLevel(
			providers,
			connection,
			model,
			patch.thinkingLevel ?? activeMain?.thinkingLevel ?? "off",
		);
		const target = formatRouteTarget({ connection, model, thinkingLevel });
		applyRoutingAtScope({ routes: { main: target } }, scope, source);
	};
	const readAcpSafeSettings = (): AcpSafeSettingsSnapshot => {
		const settings = getCurrentSettings();
		const main = mainRoute(settings);
		return {
			connection: main?.connection ?? null,
			model: main?.model ?? null,
			thinkingLevel: main?.thinkingLevel ?? "off",
			autonomy: settings.safety.autonomy,
			containment: { sandbox: settings.safety.sandbox, judgeEnabled: settings.safety.judge.enabled },
		};
	};
	const commitAcpSafeSettings = (patch: AcpSafeSettingsPatch, source: "acp" | "gui"): AcpSafeSettingsSnapshot => {
		persistSavedMutation((saved) => {
			if (patch["safety.autonomy"] !== undefined) saved.safety.autonomy = patch["safety.autonomy"];
		}, source);
		return readAcpSafeSettings();
	};
	const applySettingsBlob = (next: PancodeSettings, source: ConfigChangeSource, previous?: PancodeSettings): void => {
		const baseline = previous ?? getCurrentSettings();
		const scopeChanged = !settingsDeepEqual(baseline.chat.modelPicker.cycleSet, next.chat.modelPicker.cycleSet);
		const patch: RoutingPatch = scopeChanged ? { scope: [...next.chat.modelPicker.cycleSet] } : {};
		const overridePaths = [...startupOverrides.keys(), ...sessionOverrides.keys()];
		commitRoutingPatch(
			sessionRouting,
			patch,
			() =>
				persistSavedMutation(
					(fresh) => mergeChangedSettingsBlob(fresh, baseline, next, scopeChanged, overridePaths),
					source,
				),
			bumpSessionState,
		);
		persistCurrentThinkingLevel();
	};
	const commitOps: SessionCommitOps = {
		sessionRouting,
		getSessionOverrides: () => sessionOverrides,
		getCurrentSettings,
		bumpSessionState,
		clearPreservedMain,
		withExplicitMainSave,
		applyRoutingAtScope,
		publishSessionSettingsChange,
		persistCurrentThinkingLevel,
		persistForScope: (s) => (s === "project" ? persistProjectMutation : persistSavedMutation),
	};
	const commitSetting = (id: string, next: PancodeSettings, scope: SettingsScope, source: ConfigChangeSource): void =>
		commitSingleSetting(commitOps, id, next, scope, source);
	const commitSettings = (
		ids: ReadonlyArray<string>,
		next: PancodeSettings,
		scope: SettingsScope,
		source: ConfigChangeSource,
	): void => commitSettingsBatch(commitOps, ids, next, scope, source);
	const routingGestures = createRoutingGestures({
		currentMain: () => mainRoute(getCurrentSettings()),
		nextThinkingLevel: () => {
			const current = getCurrentSettings();
			const main = mainRoute(current);
			const thinking = resolveModelRuntimeCapabilitiesForProviders(
				providers,
				main?.connection ?? null,
				main?.model ?? null,
				main?.thinkingLevel ?? "off",
			)?.thinking;
			const effectiveAvailable = thinking?.supportedLevels ?? (["off"] as ThinkingLevel[]);
			return advanceThinkingLevel(thinking?.effectiveLevel ?? main?.thinkingLevel ?? "off", effectiveAvailable);
		},
		nextScopedConnection: (direction) => advanceScopedConnection(getCurrentSettings(), direction),
		apply: (patch, scope) => applyRoutingAtScope(patch, scope, "keybinding"),
	});
	const restoreResumedRoute = (pinned?: { route?: boolean; thinking?: boolean }): string | null => {
		return restoreResumedSessionRoute(
			{
				session: session ?? null,
				currentSettings: getCurrentSettings,
				defaultThinkingLevel: () => mainRoute(effectiveSettings(config))?.thinkingLevel ?? "off",
				applyPatch: (patch, asLaunched) => {
					if (patch.routes && Object.hasOwn(patch.routes, "main")) {
						preservedMainByDivergence = false;
						resumedMain = true;
					}
					applyRoutingPatch(sessionRouting, patch);
					if (asLaunched) sessionRouting.launch?.add("main");
					bumpSessionState();
				},
				persistThinkingLevel: persistCurrentThinkingLevel,
				configuredChatRoute: () => {
					const main = mainRoute(effectiveSettings(config));
					return { connection: main?.connection ?? null, model: main?.model ?? null };
				},
				isModelNotOffered: (connectionId, modelId) =>
					modelOfferForStatus(
						providers.list().find((entry) => entry.connection.id === connectionId),
						modelId,
					).kind === "not-offered",
			},
			pinned,
		);
	};
	const routedSessionInput = () => {
		// Build the new header from the reset route view: async `/new` reads this before `session.created` resets
		// `sessionRouting.routes`, so reading `getCurrentSettings()` would persist the previous session's pin.
		const settings = hadSession
			? applySessionRouting(applyOverrides(config?.get() ?? effectiveSettings(), new Map(startupOverrides)), {
					routes: structuredClone(bootRoutes),
					scope: sessionRouting.scope,
				})
			: getCurrentSettings();
		const main = mainRoute(settings);
		return {
			cwd: process.cwd(),
			...(main?.connection ? { connection: main.connection } : {}),
			...(main?.model ? { model: main.model } : {}),
			thinkingLevel: currentThinkingLevelInput(settings),
		};
	};
	const createRoutedSession = (input?: { threadId?: string }): void => {
		// Before the input is read, so the new session records the route it will actually run on.
		dropPriorSessionRoutes();
		session?.create({
			...routedSessionInput(),
			...(input?.threadId !== undefined ? { threadId: input.threadId } : {}),
		});
	};
	return {
		getCurrentSettings,
		bump: bumpSessionState,
		start,
		persistCurrentThinkingLevel,
		settingOrigin,
		persistSavedMutation,
		reloadSavedRoutes: reloadWithoutPreservation,
		applyRoutingAtScope,
		teamRoutes: { take: takeTeamRoutes, pins: teamPins },
		selectAtScope,
		clampAtScope,
		readAcpSafeSettings,
		commitAcpSafeSettings,
		applySettingsBlob,
		commitSetting,
		commitSettings,
		routingGestures,
		restoreResumedRoute,
		createRoutedSession,
		routedSessionInput,
	};
}
