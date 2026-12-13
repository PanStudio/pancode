// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import type { ThinkingLevel } from "../core/defaults.js";
import { formatCount } from "../core/format-time.js";
import { GLYPH } from "../core/glyphs.js";
import { mainRoute, routeWriteShadows, setRoute } from "../core/route-layers.js";
import type { RouteRow } from "../core/route-rows.js";
import { formatRouteTarget } from "../core/routes.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import type { RouteBreakerView } from "../domains/dispatch/contract.js";
import type { InteropProposal } from "../domains/interop/index.js";
import type { ProvidersContract, RouteInventoryAgent } from "../domains/providers/index.js";
import { resolveModelRuntimeCapabilitiesForProviders, warmPickerRows } from "../domains/providers/index.js";
import type { FleetHostSnapshot } from "../domains/scheduling/cluster.js";
import type { TUI } from "../engine/tui.js";
import type { RouteMoveFit, RouteMoveResult, RouteMoveWait } from "../session-control/chat-loop.js";
import type { FooterDashboardPanel } from "./footer/dashboard.js";
import { routeAppliedNoticeKey } from "./footer/notifications.js";
import type { OverlayTransitions } from "./overlay-transitions.js";
import {
	formatPendingModelScope,
	type ModelScopeChoice,
	openModelScopeOverlay,
	type PendingModelScope,
} from "./overlays/model-scope.js";
import { openModelOverlay } from "./overlays/model-selector.js";
import { modelResidencySentence, modelResidencyWord } from "./overlays/model-selector-model.js";
import { openRoutesOverlay, routeScopeToWritable } from "./overlays/routes.js";
import { openSettingsOverlay, type SettingsSectionId } from "./overlays/settings.js";
import type { SettingsCenterRowId } from "./overlays/settings-center-model.js";
import type { SettingValueOrigin } from "./overlays/settings-presentation.js";
import { thinkingNoteWords } from "./thinking-note.js";

interface OverlayModelSelectorsDeps {
	tui: TUI;
	transitions: Pick<OverlayTransitions, "state" | "handle">;
	providers: ProvidersContract;
	bus?: TelemetryHub;
	refreshFooter: Pick<FooterDashboardPanel, "refresh">["refresh"];
	notify: (level: NotificationLevel, text: string, key?: string) => void;
	closeOverlay: () => void;
	getSettings?: () => Readonly<PancodeSettings>;
	writeSettings?: (next: PancodeSettings, previous?: PancodeSettings) => void;
	commitSetting?: (id: string, next: PancodeSettings, scope: "session" | "project" | "global") => unknown;
	commitSettings?: (
		ids: ReadonlyArray<string>,
		next: PancodeSettings,
		scope: "session" | "project" | "global",
	) => unknown;
	/** Settings shows which layer set each value when the host can say. */
	settingOrigin?: (path: string) => SettingValueOrigin;
	onSelectModel?: (ref: { connection: string; model: string }, scope: "session" | "project" | "global") => void;
	/** Loaded user-visible agents for the `/routes` overlay table. */
	getRouteAgents?: () => ReadonlyArray<RouteInventoryAgent>;
	/** A pick made during a turn takes effect on the next one, which the confirmation has to say. */
	isTurnInFlight?: () => boolean;
	/** What the next request would resend of this session, null or zero when it has no history yet. */
	historyTokens?: () => number | null;
	routeLeavesCache?: (route: { connection: string; model: string }) => boolean;
	/** What the running turn is waiting on, read live: it decides whether a pick moves the request. */
	routeMoveWait?: () => RouteMoveWait;
	routeMoveFit?: (route: { connection: string; model: string }) => RouteMoveFit;
	/** Called once the pick is applied. Sends the waiting request to the new route if it can still go. */
	moveWaitingRequest?: () => RouteMoveResult;
	/** Applied with the chosen scope when the swap named a thinking level. */
	onSetThinkingLevel?: (level: ThinkingLevel, scope?: "session" | "project" | "global") => void;
	/** Settings → Fleet shows live host placement health when the scheduler exposes it. */
	getFleetHosts?: () => ReadonlyArray<FleetHostSnapshot>;
	/** Settings → Connections shows this process's dispatch breaker state per route. */
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	/** Settings → Connections "connect" runs the auth flow over the open settings overlay. */
	connectConnection?: (connectionId: string, options?: { replaceKey?: boolean }) => Promise<void> | void;
	/** Settings → Advanced offers detected agents on the delegation.agents row. */
	getInteropProposals?: () => ReadonlyArray<InteropProposal>;
	openModelOverlay?: typeof openModelOverlay;
	openModelScopeOverlay?: typeof openModelScopeOverlay;
	openSettingsOverlay?: typeof openSettingsOverlay;
	/** Settings' "Check setup" row: runs the doctor after settings closes. */
	checkSetup?: () => void;
	suspendTerminal?: <T>(run: () => T) => T;
}

interface OverlayModelSelectors {
	openModelOverlayState(): void;
	/** Apply a resolved swap for this session, as Enter in the picker does. */
	applyModelSessionState(ref: PendingModelScope): void;
	openRoutesOverlayState(initialRole?: string): void;
	openSettingsOverlayState(section?: SettingsSectionId, rowId?: SettingsCenterRowId): void;
	refreshSettingsOverlay(): void;
	dispose(): void;
}

/** Why a pick cannot reach this turn, for the dialog and the confirmation alike. */
function notThisTurn(wait: RouteMoveWait, fit?: RouteMoveFit): string {
	if (fit?.kind === "too-large")
		return `this conversation needs about ${formatCount(fit.neededTokens)} tokens and that model's window is ${formatCount(fit.window)}`;
	if (fit?.kind === "images") return "it cannot read this turn's images";
	if (fit?.kind === "unresolved") return "it cannot be used right now";
	if (wait === "output") return "output has started";
	if (wait === "tool") return "a tool is running";
	return "this request is not waiting on a model";
}

/** The line above the model list, before any route is chosen. */
function modelListTurnEffect(wait: RouteMoveWait): string | null {
	if (wait === "idle") return null;
	if (wait === "first-output") return "No output yet, so a pick moves the waiting request.";
	if (wait === "retry-wait") return "Waiting to retry, so a pick sends the request now.";
	return `A pick applies from the next turn, because ${notThisTurn(wait)}.`;
}

/** What a swap costs a session with history, in the words of its journal's `model_changed` cold reason. */
function routeSwitchCost(historyTokens: number | null | undefined, leavesCache: boolean): string | null {
	if (!leavesCache || !historyTokens || historyTokens <= 0) return null;
	return `A new model starts with no prompt cache, so the next turn re-reads this session's ${formatCount(historyTokens)} tokens.`;
}

/** The line in the scope dialog, once the route is known. */
function routeTurnEffect(wait: RouteMoveWait, fit: RouteMoveFit | undefined, model: string): string | null {
	if (wait === "idle" || fit?.kind === "same") return null;
	const movable = wait === "first-output" || wait === "retry-wait";
	if (movable && (fit === undefined || fit.kind === "fits")) {
		return wait === "first-output"
			? `No output yet, so this moves the waiting request to ${model} now.`
			: `Waiting to retry, so this sends the request to ${model} now.`;
	}
	return `Applies from the next turn, because ${notThisTurn(wait, movable ? fit : undefined)}.`;
}

/** The clause the confirmation ends on, from what actually happened at the Enter. */
function moveOutcomeClause(result: RouteMoveResult): string {
	if (result.kind === "moved") return ` ${GLYPH.sep} moved the waiting request`;
	if (result.kind !== "next-turn") return "";
	return result.fit
		? ` ${GLYPH.sep} from the next turn, because ${notThisTurn(result.wait, result.fit)}`
		: ` ${GLYPH.sep} from the next turn`;
}

export function createOverlayModelSelectors(deps: OverlayModelSelectorsDeps): OverlayModelSelectors {
	const openModel = deps.openModelOverlay ?? openModelOverlay;
	const openModelScope = deps.openModelScopeOverlay ?? openModelScopeOverlay;
	const openSettings = deps.openSettingsOverlay ?? openSettingsOverlay;
	let settingsOverlayRefresh: (() => void) | null = null;

	const warmCache = (): void => {
		const getSettings = deps.getSettings;
		if (!getSettings) return;
		// Refill the memoized picker rows off the open path; open pickers never subscribe (#61).
		warmPickerRows(() => ({
			settings: getSettings(),
			providers: deps.providers,
		}));
	};

	const refreshProvidersInBackground = (): void => {
		if (typeof deps.providers.probeAllLive !== "function") return;
		// Probe on close rather than open so health and catalogs refresh for the next open without moving rows (#61).
		void deps.providers.probeAllLive().catch(() => {
			// Background close-time probe is best-effort; cached rows stay usable until the next refresh (#61).
		});
	};

	const unsubscribers: Array<() => void> = [];
	if (typeof deps.bus?.subscribe === "function") {
		for (const channel of [
			"provider.health_changed",
			"config.hot_reloaded",
			"config.next_turn_scheduled",
			"config.session_changed",
		] as const) {
			unsubscribers.push(deps.bus.subscribe(channel, warmCache));
		}
	}

	/** Apply a resolved pick at a scope and say what landed, or why nothing did. */
	const applyModelScope = (ref: PendingModelScope, scope: ModelScopeChoice): void => {
		const role = ref.role ?? "main";
		const swap = formatPendingModelScope(ref);
		// A refused save (a project setting that outranks the user file, an
		// ineligible runtime) leaves the route where it was; say so here
		// rather than let the throw escape the key handler after the success
		// line was never shown.
		const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error));
		// A narrower scope that still names the role decides it, so a save is not reported as in effect (finding 20).
		const overridden = (): string => {
			const settings = deps.getSettings?.();
			const shadows = settings ? routeWriteShadows(settings, routeScopeToWritable(scope), role) : [];
			return shadows.length > 0 ? `, overridden here by ${shadows.join(", ")}` : "";
		};
		if (role !== "main" || scope === "thread") {
			const writableScope = routeScopeToWritable(scope);
			const target = formatRouteTarget({
				connection: ref.connection,
				model: ref.model,
				thinkingLevel: ref.thinkingLevel ?? null,
			});
			try {
				setRoute(writableScope, role, target);
				if (writableScope !== "session") {
					try {
						setRoute("session", role, null);
					} catch {
						// Session writer may be absent outside a running session.
					}
				}
			} catch (error) {
				deps.notify("error", `route ${role} unchanged: ${swap} was not applied: ${failure(error)}`);
				deps.refreshFooter();
				return;
			}
			const scopeNote =
				scope === "global"
					? "saved globally"
					: scope === "project"
						? "saved for this project"
						: scope === "thread"
							? "saved for this thread"
							: "active this session";
			const shadowed = overridden();
			deps.notify(shadowed === "" ? "success" : "warning", `${role} -> ${target} (${scopeNote}${shadowed})`);
			deps.refreshFooter();
			return;
		}
		try {
			deps.onSelectModel?.({ connection: ref.connection, model: ref.model }, scope);
		} catch (error) {
			deps.notify("error", `model unchanged: ${swap} was not applied: ${failure(error)}`);
			deps.refreshFooter();
			return;
		}
		try {
			if (ref.thinkingLevel) deps.onSetThinkingLevel?.(ref.thinkingLevel, scope);
		} catch (error) {
			deps.notify("warning", `model applied, thinking unchanged: ${failure(error)}`);
			deps.refreshFooter();
			return;
		}
		const timing = deps.moveWaitingRequest
			? moveOutcomeClause(deps.moveWaitingRequest())
			: deps.isTurnInFlight?.() === true
				? ` ${GLYPH.sep} from the next turn`
				: "";
		const shadowed = overridden();
		const active = shadowed === "" ? "active and " : "";
		const applied =
			scope === "global"
				? `${active}saved globally${shadowed}: ${swap}${timing}`
				: scope === "project"
					? `${active}saved for this project${shadowed}: ${swap}${timing}`
					: `active this session: ${swap}${timing}`;
		const down =
			deps.providers.list().find((status) => status.connection.id === ref.connection)?.health.status === "down";
		const liveSettings = deps.getSettings?.();
		const runtime = resolveModelRuntimeCapabilitiesForProviders(
			deps.providers,
			ref.connection,
			ref.model,
			(liveSettings ? mainRoute(liveSettings)?.thinkingLevel : null) ?? ref.thinkingLevel ?? "low",
		);
		const thinking = runtime?.thinking;
		// The rail's words for the same fact: `thinking on (medium runs as on)` made the reader decode a mapping (TY05).
		const note = thinking ? thinkingNoteWords({ ...thinking, model: runtime.modelId }) : null;
		const facts = [
			applied,
			down ? "this route is down, so turns fail until it answers; /model switches" : null,
			note !== null && thinking ? `thinking ${thinking.display} (${note})` : null,
		];
		deps.notify(
			down || shadowed !== "" ? "warning" : "success",
			facts.filter(Boolean).join(` ${GLYPH.sep} `),
			routeAppliedNoticeKey(ref.connection, ref.model),
		);
		deps.refreshFooter();
	};

	const openModelOverlayState = (initialSelection?: string): void => {
		if (deps.transitions.state !== "closed") return;
		const settings = deps.getSettings?.();
		if (!settings) return;
		deps.transitions.state = "model";
		// Sized once per open, as the card did: the detail renders every frame and the history does not grow under the picker.
		const history = deps.historyTokens?.();
		const switchCosts = new Map<string, string | null>();
		let refreshed = false;
		let skipCloseRefresh = false;
		const refreshOnceOnClose = (): void => {
			if (refreshed || skipCloseRefresh) return;
			refreshed = true;
			refreshProvidersInBackground();
		};
		const handle = openModel(deps.tui, {
			settings,
			...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
			...(deps.routeMoveWait ? { turnEffect: () => modelListTurnEffect(deps.routeMoveWait?.() ?? "idle") } : {}),
			providers: deps.providers,
			...(initialSelection ? { initialSelection } : {}),
			// Enter uses the pick for this session; `s` opens the card that saves it.
			onSelect: (ref) => {
				skipCloseRefresh = true;
				deps.closeOverlay();
				applyModelScope(ref, "session");
			},
			onSave: (ref) => {
				skipCloseRefresh = true;
				deps.closeOverlay();
				openModelScopeState(ref, () => openModelOverlayState(`${ref.connection}/${ref.model}`), true);
			},
			switchCost: (ref) => {
				const key = `${ref.connection}/${ref.model}`;
				if (!switchCosts.has(key)) switchCosts.set(key, routeSwitchCost(history, deps.routeLeavesCache?.(ref) ?? false));
				return switchCosts.get(key) ?? null;
			},
			onToggleFavorite: (ref, favorite) => {
				if (!deps.getSettings || (!deps.commitSetting && !deps.writeSettings)) return;
				const next = structuredClone(deps.getSettings()) as PancodeSettings;
				const value = `${ref.connection}/${ref.model}`;
				const current = new Set(next.chat.modelPicker.favorites);
				if (favorite) current.add(value);
				else current.delete(value);
				next.chat.modelPicker = {
					...next.chat.modelPicker,
					favorites: [...current],
				};
				if (deps.commitSetting) deps.commitSetting("chat.modelPicker.favorites", next, "global");
				else deps.writeSettings?.(next);
				warmCache();
				deps.refreshFooter();
			},
			onClose: () => {
				deps.closeOverlay();
				refreshOnceOnClose();
			},
		});
		deps.transitions.handle = {
			...handle,
			hide(): void {
				handle.hide();
				refreshOnceOnClose();
			},
		};
		deps.tui.requestRender();
	};

	const openModelScopeState = (
		ref: PendingModelScope,
		backToPicker?: () => void,
		saveOnly = false,
		onDone?: () => void,
	): void => {
		if (deps.transitions.state !== "closed") return;
		deps.transitions.state = "model-scope";
		// Sized once: nothing grows the context while a request waits, and the frame loop must not re-estimate it.
		const isMain = ref.role === undefined || ref.role === "main";
		const fit =
			isMain && deps.routeMoveWait?.() !== "idle"
				? deps.routeMoveFit?.({ connection: ref.connection, model: ref.model })
				: undefined;
		const switchCost = isMain
			? routeSwitchCost(
					deps.historyTokens?.(),
					deps.routeLeavesCache?.({ connection: ref.connection, model: ref.model }) ?? false,
				)
			: null;
		const status = deps.providers.list().find((entry) => entry.connection.id === ref.connection);
		const residency = status
			? modelResidencySentence(modelResidencyWord(status, ref.model), ref.model, ref.connection)
			: null;
		const liveSettings = deps.getSettings?.();
		const live = isMain && liveSettings ? mainRoute(liveSettings) : null;
		const liveConnection = live?.connection.trim() ?? "";
		const liveModel = live?.model?.trim() ?? "";
		const current =
			liveConnection.length === 0
				? null
				: liveModel.length === 0
					? liveConnection
					: `${liveConnection} ${GLYPH.sep} ${liveModel}`;
		deps.transitions.handle = openModelScope(deps.tui, {
			ref,
			...(saveOnly ? { saveOnly } : {}),
			...(current ? { current } : {}),
			...(residency ? { residency } : {}),
			...(switchCost ? { switchCost } : {}),
			...(isMain && deps.routeMoveWait
				? { turnEffect: () => routeTurnEffect(deps.routeMoveWait?.() ?? "idle", fit, ref.model) }
				: {}),
			onChoose: (scope) => {
				deps.closeOverlay();
				applyModelScope(ref, scope);
				onDone?.();
			},
			onCancel: () => {
				deps.closeOverlay();
				deps.notify("info", isMain ? "model unchanged" : `route ${ref.role} unchanged`);
				onDone?.();
			},
			...(backToPicker
				? {
						onBack: () => {
							deps.closeOverlay();
							backToPicker();
						},
					}
				: {}),
		});
		deps.tui.requestRender();
	};

	const openModelPickerForRoute = (row: RouteRow, initialSelection?: string): void => {
		if (deps.transitions.state !== "closed") return;
		const settings = deps.getSettings?.();
		if (!settings) return;
		deps.transitions.state = "model";
		const currentRef =
			initialSelection ?? (row.target?.model ? `${row.target.connection}/${row.target.model}` : undefined);
		let refreshed = false;
		let skipCloseRefresh = false;
		const refreshOnceOnClose = (): void => {
			if (refreshed || skipCloseRefresh) return;
			refreshed = true;
			refreshProvidersInBackground();
		};
		const handle = openModel(deps.tui, {
			settings,
			...(deps.getSettings ? { getSettings: deps.getSettings } : {}),
			providers: deps.providers,
			title: `Model for ${row.role}`,
			activeTarget: row.target,
			requireTools: row.group !== "side",
			allowAllRuntimes: row.group !== "main",
			...(currentRef ? { initialSelection: currentRef } : {}),
			onSelect: (ref) => {
				skipCloseRefresh = true;
				deps.closeOverlay();
				openModelScopeState(
					{ ...ref, role: row.role },
					() => openModelPickerForRoute(row, `${ref.connection}/${ref.model}`),
					false,
					() => openRoutesOverlayState(row.role),
				);
			},
			onClose: () => {
				deps.closeOverlay();
				refreshOnceOnClose();
				openRoutesOverlayState(row.role);
			},
		});
		deps.transitions.handle = {
			...handle,
			hide(): void {
				handle.hide();
				refreshOnceOnClose();
			},
		};
		deps.tui.requestRender();
	};

	const openRoutesOverlayState = (initialRole?: string): void => {
		if (deps.transitions.state !== "closed" || !deps.getSettings) return;
		deps.transitions.state = "routes";
		deps.transitions.handle = openRoutesOverlay(deps.tui, {
			getSettings: deps.getSettings,
			providers: deps.providers,
			...(deps.getRouteAgents ? { agents: deps.getRouteAgents } : {}),
			...(deps.getRouteBreakers ? { getRouteBreakers: deps.getRouteBreakers } : {}),
			...(initialRole ? { initialRole } : {}),
			onPickModel: (row) => {
				deps.closeOverlay();
				openModelPickerForRoute(row);
			},
			onChanged: (level, text) => {
				deps.notify(level, text);
				deps.refreshFooter();
			},
			onClose: deps.closeOverlay,
		});
		deps.tui.requestRender();
	};

	const openSettingsOverlayState = (section?: SettingsSectionId, rowId?: SettingsCenterRowId): void => {
		if (deps.transitions.state !== "closed" || !deps.getSettings || !deps.writeSettings) return;
		deps.transitions.state = "settings";
		const handle = openSettings(deps.tui, {
			getSettings: deps.getSettings,
			providers: deps.providers,
			...(section ? { section } : {}),
			...(rowId ? { rowId } : {}),
			...(deps.getFleetHosts ? { getFleetHosts: deps.getFleetHosts } : {}),
			...(deps.getRouteBreakers ? { getRouteBreakers: deps.getRouteBreakers } : {}),
			...(deps.connectConnection ? { connectConnection: deps.connectConnection } : {}),
			...(deps.getInteropProposals ? { getInteropProposals: deps.getInteropProposals } : {}),
			...(deps.settingOrigin ? { settingOrigin: deps.settingOrigin } : {}),
			writeSettings: (next, previous) => {
				deps.writeSettings?.(next, previous);
				deps.refreshFooter();
			},
			...(deps.commitSetting
				? {
						commitSetting: (id: string, next: PancodeSettings, scope: "session" | "project" | "global") => {
							const applied = deps.commitSetting?.(id, next, scope);
							deps.refreshFooter();
							return applied;
						},
					}
				: {}),
			...(deps.commitSettings
				? {
						commitSettings: (
							ids: ReadonlyArray<string>,
							next: PancodeSettings,
							scope: "session" | "project" | "global",
						) => {
							const applied = deps.commitSettings?.(ids, next, scope);
							deps.refreshFooter();
							return applied;
						},
					}
				: {}),
			notice: deps.notify,
			...(deps.checkSetup
				? {
						checkSetup: () => {
							settingsOverlayRefresh = null;
							deps.closeOverlay();
							deps.checkSetup?.();
						},
					}
				: {}),
			...(deps.suspendTerminal ? { suspendTerminal: deps.suspendTerminal } : {}),
			onClose: () => {
				settingsOverlayRefresh = null;
				deps.closeOverlay();
			},
		});
		deps.transitions.handle = handle;
		settingsOverlayRefresh = handle.refreshRows;
		void (async () => {
			try {
				await deps.providers.probeAllLive();
				if (deps.transitions.state === "settings") settingsOverlayRefresh?.();
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				deps.notify("warning", `settings model refresh failed: ${msg}`, "settings:model-refresh");
			}
		})();
		deps.tui.requestRender();
	};

	return {
		openModelOverlayState,
		applyModelSessionState: (ref) => applyModelScope(ref, "session"),
		openRoutesOverlayState,
		openSettingsOverlayState,
		refreshSettingsOverlay: () => settingsOverlayRefresh?.(),
		dispose: () => {
			for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
		},
	};
}
