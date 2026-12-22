// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../core/config.js";
import type { ThinkingLevel } from "../core/defaults.js";
import { formatCount } from "../core/format-time.js";
import { GLYPH } from "../core/glyphs.js";
import { type JobLevel, type JobRow, jobRoles, jobSaveShadow, planJobSave } from "../core/route-jobs.js";
import { mainRoute, type RouteTableRaw, setRoutes } from "../core/route-layers.js";
import { formatRouteTarget } from "../core/routes.js";
import type { TelemetryHub } from "../core/telemetry/hub.js";
import type { NotificationLevel } from "../core/views/notice-words.js";
import type { RouteBreakerView } from "../domains/dispatch/contract.js";
import type { InteropProposal } from "../domains/interop/index.js";
import type { ProvidersContract, RouteInventoryAgent } from "../domains/providers/index.js";
import {
	modelFitFor,
	pickerEntries,
	resolveModelRuntimeCapabilitiesForProviders,
	warmPickerRows,
} from "../domains/providers/index.js";
import type { FleetHostSnapshot } from "../domains/scheduling/cluster.js";
import type { TUI } from "../engine/tui.js";
import type { RouteMoveFit, RouteMoveResult, RouteMoveWait } from "../session-control/chat-loop.js";
import type { FooterDashboardPanel } from "./footer/dashboard.js";
import { routeAppliedNoticeKey } from "./footer/notifications.js";
import type { OverlayTransitions } from "./overlay-transitions.js";
import { formatModelPick, type ModelPick, openJobCard } from "./overlays/job-card.js";
import { openModelOverlay } from "./overlays/model-selector.js";
import { modelResidencySentence, modelResidencyWord } from "./overlays/model-selector-model.js";
import { currentJobTable, currentRoutePlan, openRoutesOverlay, type RoutesNotice } from "./overlays/routes.js";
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
	onSelectModel?: (
		ref: { connection: string; model: string; thinkingLevel?: ThinkingLevel; routes?: RouteTableRaw },
		scope: "session" | "project" | "global",
	) => void;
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
	/** Settings → Fleet shows live host placement health when the scheduler exposes it. */
	getFleetHosts?: () => ReadonlyArray<FleetHostSnapshot>;
	/** Settings → Connections shows this process's dispatch breaker state per route. */
	getRouteBreakers?: () => ReadonlyArray<RouteBreakerView>;
	/** Settings → Connections "connect" runs the auth flow over the open settings overlay. */
	connectConnection?: (connectionId: string, options?: { replaceKey?: boolean }) => Promise<void> | void;
	/** Settings → Advanced offers detected agents on the delegation.agents row. */
	getInteropProposals?: () => ReadonlyArray<InteropProposal>;
	openModelOverlay?: typeof openModelOverlay;
	openJobCard?: typeof openJobCard;
	openSettingsOverlay?: typeof openSettingsOverlay;
	/** Settings' "Check setup" row: runs the doctor after settings closes. */
	checkSetup?: () => void;
	suspendTerminal?: <T>(run: () => T) => T;
}

interface OverlayModelSelectors {
	openModelOverlayState(): void;
	/** Apply a resolved swap for this session, as Enter in the picker does. */
	applyModelSessionState(ref: ModelPick): void;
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

/** The line on the job card, once the route is known. */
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
	const openCard = deps.openJobCard ?? openJobCard;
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

	/** The level a choice on `/routes` or its card lands at; each opening starts on this session. */
	let level: JobLevel = "session";
	const levelWords = (at: JobLevel): string =>
		at === "session" ? "for this session" : at === "user" ? "everywhere" : "for this folder";
	/** What the last write did, for the notice bar and for the list, which covers the bar while it is open. */
	let outcome: RoutesNotice | null = null;
	const report = (level: RoutesNotice["level"], text: string, key?: string): void => {
		outcome = { level, text };
		deps.notify(level, text, key);
		deps.refreshFooter();
	};
	const failure = (error: unknown): string => (error instanceof Error ? error.message : String(error));
	const routeSources = (getSettings: () => Readonly<PancodeSettings>) => ({
		getSettings,
		providers: deps.providers,
		agents: deps.getRouteAgents,
		getRouteBreakers: deps.getRouteBreakers,
	});

	/**
	 * Apply a pick to the main chat, with the other ticked jobs' routes in the same write, and say what landed. The return
	 * is why nothing did: a project setting that outranks the user file or an ineligible runtime leaves the route as it was.
	 */
	const applyMain = (
		ref: ModelPick,
		at: JobLevel,
		more?: { routes: RouteTableRaw; saved: string | null; shadow: () => string | null },
	): string | null => {
		const scope = at === "session" ? "session" : at === "user" ? "global" : "project";
		const swap = formatModelPick(ref);
		const routes = more?.routes ?? {};
		try {
			const { connection, model, thinkingLevel } = ref;
			deps.onSelectModel?.(
				{
					connection,
					model,
					...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
					...(Object.keys(routes).length > 0 ? { routes } : {}),
				},
				scope,
			);
		} catch (error) {
			return `model unchanged: ${swap} was not applied: ${failure(error)}`;
		}
		const timing = deps.moveWaitingRequest
			? moveOutcomeClause(deps.moveWaitingRequest())
			: deps.isTurnInFlight?.() === true
				? ` ${GLYPH.sep} from the next turn`
				: "";
		const liveSettings = deps.getSettings?.();
		// A narrower level that still names a job decides it, so a save is not reported as in effect (finding 20).
		const shadow = more?.shadow() ?? null;
		const applied =
			at === "session"
				? `active this session: ${swap}${timing}`
				: `${shadow === null ? "active and " : ""}saved ${levelWords(at)}: ${swap}${timing}`;
		const down =
			deps.providers.list().find((status) => status.connection.id === ref.connection)?.health.status === "down";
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
			shadow,
			applied,
			more?.saved,
			down ? "this route is down, so turns fail until it answers; /model switches" : null,
			note !== null && thinking ? `thinking ${thinking.display} (${note})` : null,
		];
		report(
			down || shadow !== null ? "warning" : "success",
			facts.filter(Boolean).join(` ${GLYPH.sep} `),
			routeAppliedNoticeKey(ref.connection, ref.model),
		);
		return null;
	};

	/** Write a pick for every ticked job at one level, whole or not at all. The return is why nothing was written. */
	const applyJobs = (ref: ModelPick, jobs: ReadonlyArray<JobRow>, at: JobLevel): string | null => {
		const getSettings = deps.getSettings;
		if (!getSettings) return "settings are not available here";
		const target = formatRouteTarget({
			connection: ref.connection,
			model: ref.model,
			thinkingLevel: ref.thinkingLevel ?? null,
		});
		const plan = planJobSave(getSettings(), jobs, target, at);
		const names = jobs.flatMap((job) => (job.id === "main" ? [] : [job.label])).join(", ");
		const pins = plan.replaced > 0 ? ` ${GLYPH.sep} replaced ${plan.replaced} pin${plan.replaced === 1 ? "" : "s"}` : "";
		const saved = names === "" ? null : `${names}: ${target} ${levelWords(at)}${pins}`;
		const shadow = (): string | null => jobSaveShadow(currentJobTable(routeSources(getSettings)), jobs, ref);
		if (jobs.some((job) => job.id === "main")) {
			const { main: _main, ...routes } = { ...plan.sessionClears, ...plan.routes };
			return applyMain(ref, at, { routes, saved, shadow });
		}
		try {
			setRoutes(at, plan.routes);
			if (Object.keys(plan.sessionClears).length > 0) setRoutes("session", plan.sessionClears);
		} catch (error) {
			return `nothing was saved: ${failure(error)}`;
		}
		const still = shadow();
		report(still === null ? "success" : "warning", still === null ? `${saved}` : `${still} ${GLYPH.sep} saved ${saved}`);
		return null;
	};

	/** A pick for the main chat this session, as Enter in the picker and a typed `/model` make it. */
	const applyPick = (ref: ModelPick): void => {
		const refused = applyMain(ref, "session");
		if (refused === null) return;
		deps.notify("error", refused);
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
			// Enter uses the pick for this session; `s` opens the card that gives it more jobs or keeps it for longer.
			onSelect: (ref) => {
				skipCloseRefresh = true;
				deps.closeOverlay();
				applyPick(ref);
			},
			onSave: (ref) => {
				skipCloseRefresh = true;
				deps.closeOverlay();
				level = "session";
				openJobCardState(ref, "main", () => openModelOverlayState(`${ref.connection}/${ref.model}`));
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

	const openJobCardState = (ref: ModelPick, ticked: string, onBack: () => void, onDone?: () => void): void => {
		const getSettings = deps.getSettings;
		if (deps.transitions.state !== "closed" || !getSettings) return;
		deps.transitions.state = "job-card";
		// Sized once: nothing grows the context while a request waits, and the frame loop must not re-estimate it.
		const route = { connection: ref.connection, model: ref.model };
		const fit = deps.routeMoveWait?.() !== "idle" ? deps.routeMoveFit?.(route) : undefined;
		const switchCost = routeSwitchCost(deps.historyTokens?.(), deps.routeLeavesCache?.(route) ?? false);
		const status = deps.providers.list().find((entry) => entry.connection.id === ref.connection);
		const residency = status
			? modelResidencySentence(modelResidencyWord(status, ref.model), ref.model, ref.connection)
			: null;
		const settings = getSettings();
		const sources = routeSources(getSettings);
		const table = currentJobTable(sources);
		const member = table.jobs.flatMap((job) => job.members).find((job) => job.id === ticked);
		const jobs = member ? [member, ...table.jobs] : table.jobs;
		const plan = currentRoutePlan(sources);
		const mainRow = pickerEntries({ settings, providers: deps.providers }).find(
			({ row }) => row.connection === ref.connection && row.model === ref.model,
		)?.row;
		const refusals = new Map(
			jobs.map((job) => [
				job.id,
				job.id === "main"
					? mainRow === undefined
						? `connection ${ref.connection} cannot run the main chat`
						: (mainRow.refusal ?? null)
					: modelFitFor(plan, jobRoles(job), settings)({ ...route, thinkingLevel: null }).refusal,
			]),
		);
		deps.transitions.handle = openCard(deps.tui, {
			ref,
			jobs,
			ticked,
			level,
			onLevel: (next) => {
				level = next;
			},
			refusal: (job) => refusals.get(job.id) ?? null,
			facts: (chosen, at) => {
				const save = planJobSave(getSettings(), chosen, "main", at);
				const count = (pins: number): string => `${pins} pin${pins === 1 ? "" : "s"}`;
				const ended = Object.keys(save.sessionClears).length;
				const isMain = chosen.some((job) => job.id === "main");
				return [
					save.replaced > 0 ? `Replaces ${count(save.replaced)} ${levelWords(at)}.` : null,
					ended > 0 ? `Ends ${count(ended)} for this session.` : null,
					isMain && deps.routeMoveWait ? routeTurnEffect(deps.routeMoveWait(), fit, ref.model) : null,
					residency,
					isMain ? switchCost : null,
				].filter((fact): fact is string => Boolean(fact));
			},
			onApply: (chosen, at) => {
				const refused = applyJobs(ref, chosen, at);
				if (refused !== null) return refused;
				deps.closeOverlay();
				onDone?.();
				return null;
			},
			onBack: () => {
				deps.closeOverlay();
				onBack();
			},
		});
		deps.tui.requestRender();
	};

	const openModelPickerForJob = (job: JobRow, initialSelection?: string): void => {
		const getSettings = deps.getSettings;
		if (deps.transitions.state !== "closed" || !getSettings) return;
		const settings = getSettings();
		deps.transitions.state = "model";
		const { target } = job.row;
		const currentRef = initialSelection ?? (target?.model ? `${target.connection}/${target.model}` : undefined);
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
			title: `Model for ${job.label}`,
			activeTarget: target,
			requireTools: false,
			allowAllRuntimes: job.id !== "main",
			fit: () => modelFitFor(currentRoutePlan(routeSources(getSettings)), jobRoles(job), getSettings()),
			...(currentRef ? { initialSelection: currentRef } : {}),
			onSelect: (ref) => {
				skipCloseRefresh = true;
				deps.closeOverlay();
				openJobCardState(
					ref,
					job.id,
					() => openModelPickerForJob(job, `${ref.connection}/${ref.model}`),
					() => openRoutesList(job.id, outcome),
				);
			},
			onClose: () => {
				deps.closeOverlay();
				refreshOnceOnClose();
				openRoutesList(job.id);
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

	const openRoutesList = (initialRole?: string, notice?: RoutesNotice | null): void => {
		if (deps.transitions.state !== "closed" || !deps.getSettings) return;
		deps.transitions.state = "routes";
		deps.transitions.handle = openRoutesOverlay(deps.tui, {
			...routeSources(deps.getSettings),
			level,
			onLevel: (next) => {
				level = next;
			},
			...(initialRole ? { initialRole } : {}),
			...(notice ? { notice } : {}),
			onPickModel: (job) => {
				deps.closeOverlay();
				openModelPickerForJob(job);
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
						commitSettings: (ids: ReadonlyArray<string>, next: PancodeSettings, scope: "session" | "project" | "global") => {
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
		applyModelSessionState: applyPick,
		openRoutesOverlayState: (initialRole) => {
			level = "session";
			openRoutesList(initialRole);
		},
		openSettingsOverlayState,
		refreshSettingsOverlay: () => settingsOverlayRefresh?.(),
		dispose: () => {
			for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
		},
	};
}
