// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A plugin and the extension that serves it are separate packages. This is the
 * one place that says how they relate: which extension a plugin has, which
 * plugin an extension names, whether each is installed, and whether the plugin
 * is in effect, which is the only condition under which a takeover applies.
 * The browser, the lifecycle plan and the CLI all read the same answer.
 */

import type { HubRequirementRef } from "../plugins/hub-types.js";
import type { PluginScope } from "../plugins/types.js";
import { discoverHub, type HubEntry } from "./hub.js";
import { type HubCopyState, hubCopyState } from "./hub-inventory.js";
import { type HubInstalledPack, listInstalledHubPacks } from "./hub-packs.js";

/** The other half of a pair, seen from one side. */
export interface HubPair {
	/** `extension:<id>` when seen from a plugin, `plugin:<name>` when seen from an extension. */
	ref: HubRequirementRef;
	role: "plugin" | "extension";
	name: string;
	/** A catalog row (or a registered local package) describes it, so it can be installed. */
	inCatalog: boolean;
	copies: Array<{ scope: PluginScope; state: HubCopyState }>;
	/** Plugin partner only: an effective, enabled copy exists, so a takeover applies. */
	inEffect: boolean;
}

export type HubPairs = ReadonlyMap<HubRequirementRef, HubPair[]>;

function pluginPair(
	plugin: string,
	catalog: ReadonlyArray<Pick<HubEntry, "kind" | "name" | "plugin">>,
	installed: ReadonlyArray<HubInstalledPack>,
): HubPair {
	const copies = installed.filter((item) => (item.kind ?? "plugin") === "plugin" && item.id === plugin);
	return {
		ref: `plugin:${plugin}`,
		role: "plugin",
		name: plugin,
		inCatalog: catalog.some((entry) => entry.kind === "plugin" && entry.name === plugin),
		copies: copies.map((item) => ({ scope: item.scope, state: hubCopyState(item) })),
		inEffect: copies.some((item) => item.effective && item.enabled),
	};
}

function extensionPair(
	extension: string,
	plugin: string,
	catalog: ReadonlyArray<Pick<HubEntry, "kind" | "name" | "plugin">>,
	installed: ReadonlyArray<HubInstalledPack>,
): HubPair {
	return {
		ref: `extension:${extension}`,
		role: "extension",
		name: extension,
		inCatalog: catalog.some((entry) => entry.kind === "extension" && entry.name === extension),
		copies: installed
			.filter((item) => item.kind === "extension" && item.id === extension && item.plugin === plugin)
			.map((item) => ({ scope: item.scope, state: hubCopyState(item) })),
		inEffect: false,
	};
}

/**
 * Partner facts for one specific copy (using its own observed `plugin` field)
 * or catalog entry, keeping catalog membership distinct from installed state.
 */
export function pairsForTarget(
	target: Pick<HubEntry, "kind" | "name" | "plugin">,
	catalog: ReadonlyArray<Pick<HubEntry, "kind" | "name" | "plugin">>,
	installed: ReadonlyArray<HubInstalledPack>,
	includeCatalogLinks: boolean,
): HubPair[] {
	if (target.kind === "extension") return target.plugin ? [pluginPair(target.plugin, catalog, installed)] : [];
	if (target.kind !== "plugin") return [];
	const extensions = new Set<string>();
	for (const item of installed) if (item.kind === "extension" && item.plugin === target.name) extensions.add(item.id);
	if (includeCatalogLinks)
		for (const entry of catalog)
			if (entry.kind === "extension" && entry.plugin === target.name) extensions.add(entry.name);
	return [...extensions].sort().map((extension) => extensionPair(extension, target.name, catalog, installed));
}

/**
 * Pairs for every plugin and extension the catalog or this machine knows. A row
 * appears under both ends of its pair, so either side finds the other by ref.
 */
function hubPairsFrom(
	catalog: ReadonlyArray<Pick<HubEntry, "kind" | "name" | "plugin">>,
	installed: ReadonlyArray<HubInstalledPack>,
): HubPairs {
	const serving = new Map<string, Set<string>>();
	const link = (extension: string, plugin: string | undefined): void => {
		if (!plugin) return;
		const set = serving.get(plugin) ?? new Set<string>();
		set.add(extension);
		serving.set(plugin, set);
	};
	for (const entry of catalog) if (entry.kind === "extension") link(entry.name, entry.plugin);
	for (const item of installed) if (item.kind === "extension") link(item.id, item.plugin);
	const pairs = new Map<HubRequirementRef, HubPair[]>();
	const add = (ref: HubRequirementRef, pair: HubPair): void => {
		pairs.set(ref, [...(pairs.get(ref) ?? []), pair]);
	};
	for (const [plugin, extensions] of serving) {
		const target = pluginPair(plugin, catalog, installed);
		for (const extension of [...extensions].sort()) {
			add(`plugin:${plugin}`, extensionPair(extension, plugin, catalog, installed));
			add(`extension:${extension}`, target);
		}
	}
	return pairs;
}

/** Read the catalog and this machine's installs once and pair them. */
export function readHubPairs(options: { cwd?: string; catalog?: string } = {}): HubPairs {
	const cwd = options.cwd ?? process.cwd();
	const discovery = discoverHub({ cwd, ...(options.catalog ? { catalog: options.catalog } : {}) });
	return hubPairsFrom(discovery.entries, listInstalledHubPacks(cwd, { all: true }));
}

function where(pair: HubPair): string {
	return pair.copies.map((copy) => `${copy.scope} ${copy.state}`).join(", ");
}

/**
 * One sentence about a pair, for the browser's detail pane and the install
 * plan. It names the next step instead of assuming one: installing a plugin
 * never installs its extension.
 */
export function describeHubPair(self: Pick<HubEntry, "kind" | "name">, pair: HubPair): string {
	if (self.kind === "plugin") {
		if (pair.copies.length > 0)
			return `Served by extension ${pair.name}, installed (${where(pair)}). It answers /${self.name}:* prompts locally while both are in effect.`;
		return pair.inCatalog
			? `Served by extension ${pair.name}, available in the hub and not installed. Installing a plugin never installs its extension; install ${pair.ref} separately to add its commands and workspace.`
			: `Served by extension ${pair.name}, which is neither installed nor in the hub.`;
	}
	if (pair.inEffect)
		return `Serves plugin ${pair.name}, installed and in effect (${where(pair)}); this extension answers /${pair.name}:* prompts locally.`;
	if (pair.copies.length > 0)
		return `Serves plugin ${pair.name}, installed but not in effect (${where(pair)}). No /${pair.name}:* takeover applies until that plugin is enabled and effective; the extension's own /ext:${self.name}:* commands still work.`;
	return pair.inCatalog
		? `Serves plugin ${pair.name}, available in the hub and not installed. No /${pair.name}:* takeover applies until it is installed; the extension's own /ext:${self.name}:* commands still work.`
		: `Serves plugin ${pair.name}, which is not installed and not in the hub. No takeover applies; the extension's own /ext:${self.name}:* commands still work.`;
}
