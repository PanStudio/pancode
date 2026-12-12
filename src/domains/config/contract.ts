// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings, SettingsMutator } from "../../core/config.js";
import type { ChangeKind } from "../../core/settings-change-kind.js";
import type { SettingsOrigin } from "../../core/settings-layers.js";
import type { ConfigChangeScope, ConfigChangeSource } from "../../core/telemetry/live-events.js";
import type { ConfigDiff } from "./classify.js";

/**
 * The ConfigDomain's external surface. Other domains import this through the contract
 * returned by the domain loader, never by reaching into extension.ts.
 */
export interface ConfigContract {
	get(): Readonly<PancodeSettings>;
	/** Reload through the same validation and change events as a file watcher. */
	reload?(): void;
	/** Defer setup's watcher events, retaining detected session-only connections in memory. */
	holdReloads?(sessionConnections?: ReadonlyArray<PancodeSettings["connections"][number]>): void;
	/** Layer that set each saved leaf of `get()`; a missing path is a built-in default. */
	sources?(): Readonly<Record<string, SettingsOrigin>>;
	/**
	 * Cross-process-safe read-modify-write: the mutator runs against the
	 * freshest on-disk settings while holding the advisory settings lock, so
	 * two processes patching different fields cannot drop each other's writes.
	 * Refreshes the in-memory snapshot and dispatches change events.
	 */
	update?(mutate: SettingsMutator, source: ConfigChangeSource): void;
	/** Save an explicit edit to this workspace's trusted private settings layer. */
	updateProject?(mutate: SettingsMutator, source: ConfigChangeSource): void;
	/** A change that touches several kinds reaches each with the same payload object. */
	onChange(
		kind: ChangeKind,
		listener: (payload: {
			diff: ConfigDiff;
			settings: Readonly<PancodeSettings>;
			previous?: Readonly<PancodeSettings>;
			source: ConfigChangeSource;
			scope?: ConfigChangeScope;
		}) => void,
	): () => void;
	/**
	 * Revalidate the active snapshot against the newly registered or updated known-agents source so cold-start
	 * route tables drop unknown agents and surface their notices without waiting for a manual reload.
	 */
	syncKnownAgents?(options?: { dispatch?: boolean }): void;
	/**
	 * End a boot-time hold on watcher reloads and run the one reload a held
	 * settings write left pending. A bundle created without a hold ignores it.
	 */
	releaseReloads?(): void;
}
