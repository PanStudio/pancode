// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import path from "node:path";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import {
	extensionBaseDir,
	type InstalledExtension,
	listInstalledExtensions,
	loadManifestFromRoot,
	readExtensionInstallRecord,
} from "../extensions/index.js";
import type { HubEntryKind } from "../plugins/hub-types.js";
import {
	type InstalledPlugin,
	listInstalledPlugins,
	observePluginCopy,
	type PluginCandidate,
	type PluginExpectedCopy,
	type PluginInstallRecord,
	type PluginListOptions,
	type PluginManifest,
	type PluginScope,
	pluginBaseDir,
	pluginContentDigest,
	readPluginInstallRecord,
	readPluginManifest,
	readServedPlugins,
	withPluginScopeLock,
} from "../plugins/index.js";

/** Hub-only projection: a standalone extension never acquires a plugin.json or plugin install record. */
function extensionManifest(entry: Pick<InstalledExtension, "id" | "version" | "description">): PluginManifest {
	return {
		$schema: "",
		name: entry.id,
		version: entry.version,
		description: entry.description,
		pancode: { manifestVersion: 1, kind: "extension", resources: {}, components: [] },
	};
}
export function readHubManifest(root: string): PluginCandidate {
	if (existsSync(path.join(root, "plugin.json"))) return readPluginManifest(root);
	const candidate = loadManifestFromRoot(root);
	// A root with neither manifest is not a broken extension, so the reader names both.
	if (candidate.manifestPath === undefined && !candidate.manifest)
		return {
			path: root,
			valid: false,
			diagnostics: [{ type: "error", message: "no plugin.json or pancode-extension.yaml found", path: root }],
		};
	const { manifest, ...details } = candidate;
	return {
		...details,
		...(manifest ? { manifest: extensionManifest(manifest) } : {}),
		...(candidate.valid ? { contentDigest: pluginContentDigest(root) } : {}),
	};
}
/** An installed package as the hub lists it; an extension copy also names the plugin it serves. */
export type HubInstalledPack = InstalledPlugin & { plugin?: string };

/** The hub lists installed packages; a dev package is a session overlay and never one of them. */
export function extensionHubCopy(entry: InstalledExtension): HubInstalledPack {
	if (entry.scope === "dev") throw new Error(`dev extension ${entry.id} is not a hub pack`);
	const { provenance, overriddenBy, ...rest } = entry;
	return {
		...rest,
		scope: entry.scope,
		...(provenance ? { provenance: { ...provenance, scope: entry.scope } } : {}),
		...(overriddenBy !== undefined && overriddenBy !== "dev" ? { overriddenBy } : {}),
		kind: "extension",
		resources: {},
		manifest: extensionManifest(entry),
		trust: "trusted",
	};
}
export function listInstalledHubPacks(cwd = process.cwd(), options: PluginListOptions = {}): HubInstalledPack[] {
	return [
		...listInstalledPlugins(cwd, options),
		...listInstalledExtensions(readServedPlugins, cwd, options)
			.filter((entry) => entry.scope !== "dev")
			.map(extensionHubCopy),
	];
}
/**
 * Plugin-format packages share one id space per scope; a standalone extension
 * has its own directory and never competes with a plugin of the same name.
 */
export function hubNamespace(kind: HubEntryKind | undefined): "extension" | "plugin" {
	return kind === "extension" ? "extension" : "plugin";
}
/** The source id the loaders and the inventory carry for a copy's own resources. */
export function hubCopySourceId(copy: { kind?: HubEntryKind | undefined; scope: PluginScope; name: string }): string {
	return `${hubNamespace(copy.kind)}:${copy.scope}:${copy.name}`;
}
/**
 * The installed copies a ref names, project scope first. `kind:name` is exact.
 * A bare name that both a plugin-format package and an extension carry is
 * refused with both refs, as install refuses an ambiguous catalog name.
 */
export function installedCopiesNamed<T extends Pick<HubInstalledPack, "id" | "kind" | "scope">>(
	copies: ReadonlyArray<T>,
	ref: string,
): T[] {
	const exact = ref.includes(":");
	const named = copies.filter((item) => (exact ? `${item.kind ?? "plugin"}:${item.id}` === ref : item.id === ref));
	if (!exact && new Set(named.map((item) => hubNamespace(item.kind))).size > 1) {
		const refs = [...new Set(named.map((item) => `${item.kind ?? "plugin"}:${item.id}`))].sort();
		throw new Error(`ambiguous pack: ${ref}; use ${refs.join(" or ")}`);
	}
	return named.sort((a, b) => Number(b.scope === "project") - Number(a.scope === "project"));
}
export function hubPackBaseDir(kind: HubEntryKind, scope: PluginScope, cwd: string): string {
	return kind === "extension" ? extensionBaseDir(scope, cwd) : pluginBaseDir(scope, cwd);
}
export function readHubInstallRecord(
	id: string,
	options: PluginListOptions,
	kind?: HubEntryKind,
): PluginInstallRecord | undefined {
	if (kind !== "extension") return readPluginInstallRecord(id, options);
	const saved = readExtensionInstallRecord(id, options);
	return saved?.contentDigest
		? {
				kind: "extension",
				installedAt: saved.installedAt,
				source: saved.source ?? "",
				...(saved.origin ? { origin: saved.origin } : {}),
				publisher: saved.publisher,
				contentDigest: saved.contentDigest,
			}
		: undefined;
}
export function observeHubCopy(scope: PluginScope, id: string, cwd: string, kind: HubEntryKind): PluginExpectedCopy {
	if (kind !== "extension") return observePluginCopy(scope, id, cwd);
	const root = path.join(extensionBaseDir(scope, cwd), id);
	const saved = readExtensionInstallRecord(id, { cwd, scope });
	const copy = listInstalledExtensions(readServedPlugins, cwd, { scope, all: true }).find((entry) => entry.id === id);
	return {
		scope,
		id,
		recorded: saved !== undefined,
		tree: existsSync(root) ? pluginContentDigest(root) : "absent",
		...(saved
			? { ...(saved.contentDigest ? { recordedDigest: saved.contentDigest } : {}), kind: "extension" as const }
			: {}),
		...(copy ? { enabled: copy.enabled, trust: "trusted" as const } : {}),
	};
}
export function withHubScopeLock<T>(kind: HubEntryKind, scope: PluginScope, cwd: string, operation: () => T): T {
	return kind === "extension"
		? withStateFileLockSync(path.join(extensionBaseDir(scope, cwd), "state.json"), operation)
		: withPluginScopeLock(scope, cwd, operation);
}
