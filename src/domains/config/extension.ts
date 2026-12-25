// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import {
	type PancodeSettings,
	type SettingsMutator,
	type SettingsReloadFailure,
	settingsReadPath,
	settingsReloadFailure,
} from "../../core/config.js";
import { writeDiagnostic } from "../../core/diagnostics.js";
import type { DomainBundle, DomainContext, DomainExtension } from "../../core/domain-loader.js";
import { configureGitCommitAttribution } from "../../core/git-commit-attribution.js";
import { configureGuardrails, guardrailValuesFromSettings } from "../../core/guardrails.js";
import { keepConnectionOrigins } from "../../core/project-connection-urls.js";
import {
	applyCallRoutes,
	attachRouteLayers,
	type CallRouteFlags,
	keepRouteLayers,
	routeLayersOf,
} from "../../core/route-layers.js";
import { pinRunSettings } from "../../core/run-overrides.js";
import { formatSettingsLayerWarning } from "../../core/settings-layer-diagnostics.js";
import {
	readLayeredSettings,
	readStrictLayeredSettings,
	type SettingsOrigin,
	settingsSourceFor,
	updateLayeredSettings,
	updateProjectLocalSettings,
} from "../../core/settings-layers.js";
import type { ChangeKind } from "../../core/settings-schema.js";
import {
	filterSnapshotKnownAgentRoutes,
	type SnapshotRouteBaseline,
	type SnapshotRouteNotice,
} from "../../core/settings-validate-sections.js";
import type { ConfigChangePayload, ConfigChangeScope, ConfigChangeSource } from "../../core/telemetry/live-events.js";
import { onHostInterfaceChange, withHostInterface } from "../../core/terminal-host.js";
import { assertAgentIdNamespace } from "./agent-namespace.js";
import { diffSettings } from "./classify.js";
import type { ConfigContract } from "./contract.js";
import { type ConfigWatcher, startConfigWatcher } from "./watcher.js";

type ChangeListener = (payload: ConfigChangePayload) => void;

export interface ConfigBundleOptions {
	/**
	 * Interactive boot turns the event loop between its phases, so a settings
	 * write can reach the watcher before the agents domain can validate it or
	 * any reload subscriber exists. While held, a watcher fire only marks a
	 * reload pending, and `releaseReloads()` runs it once with both in place.
	 */
	holdReloads?: boolean;
	/** Effective layer sources matching `initialSettings`, avoiding a second layered read on first `sources()`. */
	initialSources?: Record<string, SettingsOrigin>;
	/** Precomputed project-layer warning matching `initialSettings`; `null` means none. */
	initialProjectWarning?: string | null;
	/** Emit `initialProjectWarning` on start when the caller did not already print it. */
	emitInitialProjectWarning?: boolean;
	/** The routes this command's flags name. They hold for every snapshot, a reload's and a save's too, and are never saved. */
	callRoutes?: CallRouteFlags;
}

export function createConfigBundle(
	context: DomainContext,
	initialSettings?: Readonly<PancodeSettings>,
	options: ConfigBundleOptions = {},
): DomainBundle<ConfigContract> {
	let watcher: ConfigWatcher | null = null;
	let stopHostFollow: (() => void) | null = null;
	let snapshot: PancodeSettings | null = null;
	let routeBaseline: SnapshotRouteBaseline | null = null;
	let reloadFailure: string | null = null;
	let projectWarning: string | null = null;
	/** Unknown-agent routes a sync already named; a reload finds them again, now with their line, and stays silent. */
	const toldRoutes = new Set<string>();
	let reloadsHeld = options.holdReloads === true;
	let reloadPending = false;
	const sessionConnections = new Map<string, PancodeSettings["connections"][number]>();
	function retainSessionConnections(settings: PancodeSettings): PancodeSettings {
		for (const connection of sessionConnections.values()) {
			if (!settings.connections.some((saved) => saved.id === connection.id)) settings.connections.push(connection);
		}
		// `run --sandbox required` and the command's route flags hold for the run's snapshot across reloads and saves.
		return pinRunSettings(options.callRoutes === undefined ? settings : applyCallRoutes(settings, options.callRoutes));
	}
	let sourcesFor: { snapshot: PancodeSettings; sources: Record<string, SettingsOrigin> } | null = null;
	/**
	 * The snapshot a layered read becomes: session connections kept, run pins and the terminal host's interface values
	 * for keys no layer sets (terminal-host.ts), with the sources that decided which keys those are.
	 */
	function captureRouteBaseline(settings: Readonly<PancodeSettings>): SnapshotRouteBaseline {
		return {
			routes: structuredClone(settings.routes),
			routeSets: structuredClone(settings.routeSets),
			routeLayers: structuredClone(routeLayersOf(settings, { includeDefault: false })),
		};
	}

	function formatKnownAgentNotices(
		notices: ReadonlyArray<SnapshotRouteNotice>,
		sources: Readonly<Record<string, SettingsOrigin>> | undefined,
	): string | null {
		if (notices.length === 0) return null;
		const userFile = settingsReadPath();
		const originLabel = (notice: SnapshotRouteNotice): string => {
			const origin = notice.origin ?? (sources ? settingsSourceFor(sources, notice.path) : "user");
			if (origin === "call") return "--route";
			return origin === "user" || origin === "built-in" ? userFile : origin;
		};
		const detail = notices.map((n) => `${originLabel(n)}: ${n.path}: ${n.message}`).join("; ");
		return `[pancode:config] ${detail}; continuing with valid settings`;
	}

	function settle(settings: PancodeSettings, sources: Record<string, SettingsOrigin>): PancodeSettings {
		const settled = withHostInterface(retainSessionConnections(settings), (path) => sources[path] !== undefined);
		sourcesFor = { snapshot: settled, sources };
		return settled;
	}
	const listeners = new Map<ChangeKind, Set<ChangeListener>>([
		["hotReload", new Set()],
		["nextTurn", new Set()],
		["restartRequired", new Set()],
	]);

	function assertAgentNamespace(settings: Readonly<PancodeSettings>): void {
		const agents = context.getContract("agents");
		if (agents) assertAgentIdNamespace(agents.list(), settings.integrations.externalAgents.entries);
	}

	function dispatch(kind: ChangeKind, payload: ConfigChangePayload): void {
		const bus = context.bus;
		const channel =
			kind === "hotReload"
				? "config.hot_reloaded"
				: kind === "nextTurn"
					? "config.next_turn_scheduled"
					: "config.restart_required";
		bus.emit(channel, payload);
		for (const listener of listeners.get(kind) ?? []) {
			try {
				listener(payload);
			} catch (err) {
				writeDiagnostic(
					`[pancode:config] listener for ${kind} threw: ${err instanceof Error ? err.message : String(err)}`,
					"error",
				);
			}
		}
	}

	/** One payload object per change, so a listener on several kinds can tell one change from two. */
	function dispatchChange(
		previous: Readonly<PancodeSettings>,
		settings: Readonly<PancodeSettings>,
		source: ConfigChangeSource,
		scope?: ConfigChangeScope,
		localMainEdit?: boolean,
	): void {
		const diff = diffSettings(previous, settings);
		const payload: ConfigChangePayload = {
			diff,
			settings,
			previous,
			source,
			...(scope ? { scope } : {}),
			...(localMainEdit ? { localMainEdit: true } : {}),
		};
		if (diff.hotReload.length > 0) dispatch("hotReload", payload);
		if (diff.nextTurn.length > 0) dispatch("nextTurn", payload);
		if (diff.restartRequired.length > 0) dispatch("restartRequired", payload);
	}

	/**
	 * Publish the rejection as one operator line, on transitions only. It used
	 * to go to `console.error` with the raw error, which inside a running TUI
	 * printed a util.inspect dump and a dist-chunk stack trace straight over
	 * the live frame. The renderer subscribes and shows a normal notice; `null`
	 * clears it once a later reload succeeds.
	 */
	function publishReloadFailure(failure: SettingsReloadFailure | null): void {
		const message = failure?.message ?? null;
		if (reloadFailure === message) return;
		reloadFailure = message;
		context.bus.emit("config.reload_failed", failure ?? { message: null });
	}

	function onWatcherFire(): void {
		if (reloadsHeld) {
			reloadPending = true;
			return;
		}
		// Reconcile watched project roots before reading disk, so any nearer settings
		// layer read by an explicit or released reload is watched if removed next.
		watcher?.reconcile();
		let next: PancodeSettings;
		let nextSources: Record<string, SettingsOrigin>;
		try {
			// One file read keeps the strict user-settings gate while workspace
			// overlays retain their established best-effort diagnostics.
			const layered = readStrictLayeredSettings(process.cwd());
			const noticed = new Set(layered.issues.flatMap((issue) => (issue.notice === true ? [issue.path] : [])));
			for (const path of toldRoutes) if (!noticed.has(path)) toldRoutes.delete(path);
			const untold = layered.issues.filter((issue) => issue.notice !== true || !toldRoutes.has(issue.path));
			const warning = formatSettingsLayerWarning({ ...layered, issues: untold });
			if (warning !== null && warning !== projectWarning) writeDiagnostic(warning);
			projectWarning = warning;
			next = layered.settings;
			nextSources = layered.sources;
		} catch (err) {
			// The rejection is the whole effect: `snapshot` is untouched, so the
			// session keeps running on the last good settings.
			publishReloadFailure(settingsReloadFailure(err));
			return;
		}
		const prev = snapshot;
		try {
			assertAgentNamespace(next);
		} catch (err) {
			publishReloadFailure(settingsReloadFailure(err));
			return;
		}
		publishReloadFailure(null);
		snapshot = settle(next, nextSources);
		routeBaseline = captureRouteBaseline(snapshot);
		configureGitCommitAttribution(next.integrations.git);
		if (!prev) return;
		dispatchChange(prev, snapshot, "file");
	}

	function syncKnownAgents(): void {
		if (!snapshot || !routeBaseline) return;
		const externalAgentIds = new Set(snapshot.integrations.externalAgents.entries.map((entry) => entry.id));
		const filtered = filterSnapshotKnownAgentRoutes(routeBaseline, externalAgentIds);
		const currentSources = sourcesFor?.snapshot === snapshot ? sourcesFor.sources : undefined;
		const warning = formatKnownAgentNotices(
			filtered.notices.filter((notice) => !toldRoutes.has(notice.path)),
			currentSources,
		);
		if (warning !== null) writeDiagnostic(warning);
		for (const notice of filtered.notices) toldRoutes.add(notice.path);
		const nextSnapshot = structuredClone(snapshot);
		keepConnectionOrigins(snapshot.connections, nextSnapshot.connections);
		nextSnapshot.routes = filtered.routes;
		nextSnapshot.routeSets = filtered.routeSets;
		attachRouteLayers(nextSnapshot, filtered.routeLayers);
		snapshot = nextSnapshot;
		if (currentSources !== undefined) sourcesFor = { snapshot: nextSnapshot, sources: currentSources };
	}

	const extension: DomainExtension = {
		async start() {
			if (initialSettings) {
				const owned = structuredClone(initialSettings) as PancodeSettings;
				keepConnectionOrigins(initialSettings.connections, owned.connections);
				keepRouteLayers(initialSettings, owned);
				let sources = options.initialSources !== undefined ? { ...options.initialSources } : undefined;
				if (options.initialProjectWarning !== undefined) {
					projectWarning = options.initialProjectWarning;
					if (options.emitInitialProjectWarning === true && projectWarning !== null) writeDiagnostic(projectWarning);
				} else {
					const layered = readLayeredSettings(process.cwd());
					projectWarning = formatSettingsLayerWarning(layered);
					sources ??= layered.sources;
				}
				snapshot = settle(owned, sources ?? readLayeredSettings(process.cwd()).sources);
			} else {
				const layered = readStrictLayeredSettings(process.cwd());
				projectWarning = formatSettingsLayerWarning(layered);
				if (projectWarning !== null) writeDiagnostic(projectWarning);
				snapshot = settle(layered.settings, layered.sources);
			}
			routeBaseline = captureRouteBaseline(snapshot);
			configureGitCommitAttribution(snapshot.integrations.git);
			// A command that loads domains without the session composition root (fleet, init, the context wiki)
			// still honors the operator's limits; a session's effective view replaces this projection.
			configureGuardrails(guardrailValuesFromSettings(snapshot));
			watcher = startConfigWatcher(() => onWatcherFire());
			// A host value that moves (PanTerm reporting a new monitor refresh) re-settles like a file change.
			stopHostFollow = onHostInterfaceChange(() => onWatcherFire());
		},
		async stop() {
			watcher?.stop();
			watcher = null;
			stopHostFollow?.();
			stopHostFollow = null;
		},
	};

	function applyUpdate(mutate: SettingsMutator, source: ConfigChangeSource, scope: "user" | "project"): void {
		if (!snapshot) throw new Error("config domain not started");
		const previous = snapshot;
		let localMainEdit = false;
		const write = scope === "user" ? updateLayeredSettings : updateProjectLocalSettings;
		const mainSelection = (s: Readonly<PancodeSettings>) =>
			JSON.stringify([
				s.routes.main ?? null,
				typeof s.routes.use === "string" ? (s.routeSets[s.routes.use]?.main ?? null) : null,
			]);
		// Apply the effective-view delta under one lock, comparing raw before/after main selection on the fresh disk state
		// so an unrelated save that absorbs an external disk edit does not look like an intentional main route switch.
		const normalized = write(process.cwd(), (candidate) => {
			const before = mainSelection(candidate);
			const next = mutate(candidate) ?? candidate;
			if (mainSelection(next) !== before) localMainEdit = true;
			assertAgentNamespace(next);
			return next;
		});
		// Reconcile watched project roots before installing the new snapshot, so a nearer settings
		// layer written or absorbed by the save is watched if removed before the next poll.
		watcher?.reconcile();
		snapshot = settle(normalized, readLayeredSettings(process.cwd()).sources);
		routeBaseline = captureRouteBaseline(snapshot);
		configureGitCommitAttribution(normalized.integrations.git);
		dispatchChange(previous, snapshot, source, scope, localMainEdit);
	}

	const contract: ConfigContract = {
		reload: onWatcherFire,
		syncKnownAgents,
		holdReloads(connections = []) {
			for (const connection of connections) sessionConnections.set(connection.id, connection);
			reloadsHeld = true;
		},
		get() {
			if (!snapshot) throw new Error("config domain not started");
			return snapshot;
		},
		sources() {
			if (!snapshot) throw new Error("config domain not started");
			// Every reload and save swaps the snapshot, so its identity keys the attribution.
			if (sourcesFor?.snapshot !== snapshot)
				sourcesFor = { snapshot, sources: readLayeredSettings(process.cwd()).sources };
			return sourcesFor.sources;
		},
		update: (mutate, source) => applyUpdate(mutate, source, "user"),
		updateProject: (mutate, source) => applyUpdate(mutate, source, "project"),
		onChange(kind, listener) {
			listeners.get(kind)?.add(listener);
			return () => {
				listeners.get(kind)?.delete(listener);
			};
		},
		releaseReloads() {
			if (!reloadsHeld) return;
			reloadsHeld = false;
			if (!reloadPending) return;
			reloadPending = false;
			onWatcherFire();
		},
	};

	return { extension, contract };
}
