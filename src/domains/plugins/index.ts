// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
export { bundledPluginCatalog } from "./catalog.js";
export {
	PLUGIN_EXTENSION_KEY,
	PLUGIN_SCHEMA,
	parsePluginManifest,
	pluginResourcePath,
	readPluginManifest,
} from "./discovery.js";
export { passDerived, withPluginDiscoveryPass } from "./discovery-pass.js";
export {
	clipAtWord,
	HUB_DOMAIN_LABELS,
	HUB_DOMAINS,
	HUB_ENTRY_KINDS,
	HUB_INDEX_MAX_BYTES,
	HUB_LINEAGE_KINDS,
	HUB_LINEAGE_LABELS,
	type HubAuditState,
	type HubCategory,
	type HubComponentKind,
	type HubDomain,
	type HubEntryKind,
	type HubLineage,
	type HubLineageKind,
	type HubPackEntry,
	type HubProvidedResource,
	type HubRequirementRef,
	type HubTier,
	isHubAuditState,
	isHubComponentKind,
	isHubDomain,
	isHubKind,
} from "./hub-types.js";
export { pluginContentDigest } from "./integrity.js";
export { pluginBaseDir, pluginDataDir } from "./paths.js";
export {
	committedPluginResourceRoots,
	committedPluginSnapshot,
	enabledPluginResourceRoots,
	enabledPluginResourceRootsFor,
	pluginSnapshotFor,
	reloadPluginResources,
} from "./resources.js";
export { readServedPlugins } from "./served-plugins.js";
export { type OfferedStarter, offeredStarters } from "./starters.js";
export {
	auditPluginInstallRecords,
	disablePlugin,
	enablePlugin,
	installHubPack,
	installPlugin,
	listInstalledPlugins,
	newlyBrokenDependents,
	observePluginCopy,
	type PluginDependentBreak,
	PluginWriterRefusal,
	readPluginInstallRecord,
	readPluginInstallState,
	recordPluginEgressPresetsAdded,
	removePlugin,
	repairPluginInstallRecords,
	withPluginScopeLock,
} from "./state.js";
export type {
	InstalledPlugin,
	PluginCandidate,
	PluginDiagnostic,
	PluginExpectedCopy,
	PluginExpectedState,
	PluginInstallRecord,
	PluginListOptions,
	PluginManifest,
	PluginMutationResult,
	PluginResourceKind,
	PluginScope,
	PluginSnapshot,
} from "./types.js";
