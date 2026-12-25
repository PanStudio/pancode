// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { isPluginId } from "../../core/plugin-id.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import {
	extensionBaseDir,
	type InstalledExtension,
	listExtensionEntries,
	listInstalledExtensions,
	loadManifestFromRoot,
	readExtensionInstallRecord,
	readExtensionInstallState,
} from "../extensions/index.js";
import type { HubEntryKind, HubPackEntry } from "../plugins/hub-types.js";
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
	passDerived,
	pluginBaseDir,
	pluginContentDigest,
	readPluginInstallRecord,
	readPluginInstallState,
	readPluginManifest,
	readServedPlugins,
	withPluginDiscoveryPass,
	withPluginScopeLock,
} from "../plugins/index.js";
import {
	copyAvailableUpdate,
	delistedHubCopyNotice,
	type HubCopy,
	inactiveCopyRemedy,
	projectHubCopyBase,
} from "./hub-inventory.js";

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
	const extensions = passDerived(`hub-extensions\0${cwd}\0${JSON.stringify(options)}`, () =>
		listExtensionEntries(cwd, options).map(extensionHubCopy),
	);
	return [...listInstalledPlugins(cwd, options), ...extensions];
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
function extensionRecordToPluginRecord(
	saved: ReturnType<typeof readExtensionInstallRecord>,
): PluginInstallRecord | undefined {
	return saved
		? {
				kind: "extension",
				trust: "trusted",
				installedAt: saved.installedAt,
				source: saved.source,
				origin: saved.origin,
				publisher: saved.publisher,
				contentDigest: saved.contentDigest,
			}
		: undefined;
}

export function readHubInstallRecord(
	id: string,
	options: PluginListOptions,
	kind?: HubEntryKind,
): PluginInstallRecord | undefined {
	if (kind !== "extension") return readPluginInstallRecord(id, options);
	return extensionRecordToPluginRecord(readExtensionInstallRecord(id, options));
}

/** One validated ledger read per requested scope and namespace, shared across list, inspect, inventory and drift. */
export function readHubInstallLedgers(cwd: string, options: { scope?: PluginScope; kind?: HubEntryKind } = {}) {
	const plugin: Partial<Record<PluginScope, ReturnType<typeof readPluginInstallState>>> = {};
	const extension: Partial<Record<PluginScope, ReturnType<typeof readExtensionInstallState>>> = {};
	const corrupt: string[] = [];
	const invalid: string[] = [];
	const note = <T extends ReturnType<typeof readPluginInstallState> | ReturnType<typeof readExtensionInstallState>>(
		s: PluginScope,
		label: "plugin" | "extension",
		read: T,
	): T => {
		if (read.status === "corrupt") corrupt.push(`${s} ${label} install state unreadable: ${read.message}`);
		else
			for (const bad of read.invalid) invalid.push(`${s} ${label} install record ${bad.pack} is invalid: ${bad.reason}`);
		return read;
	};
	for (const s of options.scope ? [options.scope] : (["user", "project"] as const)) {
		if (options.kind !== "extension") plugin[s] = note(s, "plugin", readPluginInstallState(s, cwd));
		if (!options.kind || options.kind === "extension")
			extension[s] = note(s, "extension", readExtensionInstallState(s, cwd));
	}
	return {
		plugin,
		extension,
		corrupt,
		invalid,
		record: (scope: PluginScope, kind: HubEntryKind, id: string) =>
			kind === "extension"
				? extensionRecordToPluginRecord(extension[scope]?.state.installed[id])
				: plugin[scope]?.state.installed[id],
	};
}
export function observeHubCopy(scope: PluginScope, id: string, cwd: string, kind: HubEntryKind): PluginExpectedCopy {
	if (kind !== "extension") return observePluginCopy(scope, id, cwd);
	const root = path.join(extensionBaseDir(scope, cwd), id);
	const saved = readExtensionInstallRecord(id, { cwd, scope });
	const copy = listExtensionEntries(cwd, { scope, all: true }).find((entry) => entry.id === id);
	return {
		scope,
		id,
		recorded: saved !== undefined,
		tree: existsSync(root) ? pluginContentDigest(root) : "absent",
		...(saved ? { recordedDigest: saved.contentDigest, kind: "extension" as const } : {}),
		...(copy ? { enabled: copy.enabled, trust: "trusted" as const } : {}),
	};
}
export function withHubScopeLock<T>(kind: HubEntryKind, scope: PluginScope, cwd: string, operation: () => T): T {
	return kind === "extension"
		? withStateFileLockSync(path.join(extensionBaseDir(scope, cwd), "state.json"), operation)
		: withPluginScopeLock(scope, cwd, operation);
}

// ---------------------------------------------------------------------------
// Unbounded operator listings and receipt-aware drift enumeration
// ---------------------------------------------------------------------------

/** Complete unbounded operator view of one installed copy, built in one discovery pass. */
export interface OperatorHubCopy extends Omit<HubCopy, "trust"> {
	description: string;
	trust: "trusted" | "foreign" | "untrusted";
	trustBlocked?: true;
	publisher?: string;
	plugin?: string;
	tools?: string[];
	pluginPrompts?: readonly string[];
	pluginSource?: string;
	remedy?: string;
	pack: HubInstalledPack;
	record?: PluginInstallRecord;
}

/** Enumerate every installed copy for operator commands in one discovery pass, with no row cap. */
export function listOperatorCopies(options: {
	cwd: string;
	kind?: HubEntryKind;
	scope?: PluginScope;
	all?: boolean;
	catalogByRef?: ReadonlyMap<string, HubPackEntry>;
}): OperatorHubCopy[] {
	return withPluginDiscoveryPass(() => {
		const packs: Array<{ pack: HubInstalledPack; ext?: InstalledExtension }> = [
			...(options.kind === "extension" ? [] : listInstalledPlugins(options.cwd, { all: true }).map((pack) => ({ pack }))),
			...(!options.kind || options.kind === "extension"
				? listInstalledExtensions(readServedPlugins, options.cwd, { all: true }).map((ext) => ({
						pack: extensionHubCopy(ext),
						ext,
					}))
				: []),
		];
		const ledgers =
			packs.length > 0
				? readHubInstallLedgers(options.cwd, {
						...(options.scope ? { scope: options.scope } : {}),
						...(options.kind ? { kind: options.kind } : {}),
					})
				: undefined;
		const catalogEntries = options.catalogByRef ? [...options.catalogByRef.values()] : undefined;
		const copies: OperatorHubCopy[] = [];
		for (const { pack, ext } of packs) {
			const kind = pack.kind ?? "plugin";
			if ((options.kind && kind !== options.kind) || (options.scope && pack.scope !== options.scope)) continue;
			if (!options.all && !options.scope && !pack.effective && !pack.trustBlocked && pack.valid && pack.compatible)
				continue;
			const record = ledgers?.record(pack.scope, kind, pack.id);
			const base = projectHubCopyBase(
				pack,
				record,
				pack.diagnostics.map((d) => (d.path ? `${d.message}: ${d.path}` : d.message)),
			);
			const trustBlocked = pack.trustBlocked === true;
			const tools = ext
				? [...new Set([...(ext.capabilities?.tools ?? []), ...(ext.runtimeV2?.tools ?? [])].map((t) => t.name))]
				: [];
			const catalogEntry = options.catalogByRef?.get(base.ref);
			const update = options.catalogByRef
				? copyAvailableUpdate(base, catalogEntry, record?.origin.kind === "catalog")
				: undefined;
			const delisted =
				catalogEntries && (!catalogEntry || catalogEntry.origin === "installed")
					? delistedHubCopyNotice(base, record, catalogEntries)
					: undefined;
			if (delisted && !base.diagnostics.includes(delisted)) base.diagnostics.push(delisted);
			const remedy = trustBlocked
				? inactiveCopyRemedy({ ref: base.ref, scope: base.scope, state: "untrusted" })
				: base.state === "loadable" || base.state === "shadowed"
					? undefined
					: inactiveCopyRemedy(base);
			copies.push({
				...base,
				description: pack.description,
				trust: trustBlocked ? "untrusted" : base.trust,
				...(trustBlocked ? { trustBlocked: true } : {}),
				...(record?.publisher ? { publisher: record.publisher } : {}),
				...(ext?.plugin ? { plugin: ext.plugin } : {}),
				...(tools.length > 0 ? { tools } : {}),
				...(ext?.pluginPrompts ? { pluginPrompts: ext.pluginPrompts } : {}),
				...(ext?.pluginSource ? { pluginSource: ext.pluginSource } : {}),
				...(update ? { update } : {}),
				...(remedy ? { remedy } : {}),
				pack,
				...(record ? { record } : {}),
			});
		}
		return copies.sort((a, b) => a.ref.localeCompare(b.ref) || a.scope.localeCompare(b.scope));
	});
}

/** One directory enumeration and one validated ledger read per scope/namespace for drift checks. */
export function listHubDriftTargets(cwd: string, scope?: PluginScope) {
	const ledgers = readHubInstallLedgers(cwd, scope ? { scope } : {});
	const diagnostics = [...ledgers.corrupt, ...ledgers.invalid];
	const targets: Array<{
		id: string;
		kind: HubEntryKind;
		scope: PluginScope;
		root: string;
		record?: PluginInstallRecord;
	}> = [];
	for (const s of scope ? [scope] : (["user", "project"] as const)) {
		for (const ns of ["plugin", "extension"] as const) {
			const read = ns === "extension" ? ledgers.extension[s] : ledgers.plugin[s];
			// A managed-path refusal (or unreadable state before any bytes were read) stands before any traversal.
			if (read?.status === "corrupt" && read.bytes === undefined) continue;
			const base = hubPackBaseDir(ns, s, cwd);
			const ids = new Set(Object.keys(read?.state.installed ?? {}));
			if (existsSync(base)) {
				try {
					for (const e of readdirSync(base, { withFileTypes: true }))
						if (ns === "extension" ? e.isDirectory() && !e.name.startsWith(".") : isPluginId(e.name)) ids.add(e.name);
				} catch (error) {
					diagnostics.push(`${s} ${ns} directory unreadable: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			for (const id of ids) {
				const record = ledgers.record(s, ns, id);
				const root = path.join(base, id);
				const kind =
					ns === "extension"
						? "extension"
						: (record?.kind ?? (existsSync(root) ? readPluginManifest(root).manifest?.pancode.kind : undefined) ?? "plugin");
				targets.push({ id, kind, scope: s, root, ...(record ? { record } : {}) });
			}
		}
	}
	return {
		targets: targets.sort(
			(a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`) || a.scope.localeCompare(b.scope),
		),
		diagnostics,
	};
}
