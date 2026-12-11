// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { resolvePackageRoot } from "../../core/package-root.js";
import { isSameOrDescendant } from "../../core/path-containment.js";
import { withStateFileLockSync } from "../../core/state-file-lock.js";
import {
	extensionBaseDir,
	type InstalledExtension,
	listExtensionEntries,
	listInstalledExtensions,
	loadManifestFromRoot,
	readExtensionInstallRecord,
} from "../extensions/index.js";
import type { HubEntryKind, HubPackEntry, HubRequirementRef } from "../plugins/hub-types.js";
import {
	bundledPluginCatalog,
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
	withPluginDiscoveryPass,
	withPluginScopeLock,
} from "../plugins/index.js";
import type { ForeignPackFormat } from "../plugins/types.js";
import {
	type HubCopy,
	type HubCopyState,
	type HubCopyUpdate,
	type HubOrigin,
	hubCopyState,
	inactiveCopyRemedy,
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
	return [
		...listInstalledPlugins(cwd, options),
		...listExtensionEntries(cwd, options)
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
	const copy = listExtensionEntries(cwd, { scope, all: true }).find((entry) => entry.id === id);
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

// ---------------------------------------------------------------------------
// Unbounded operator listings and receipt-aware drift enumeration
// ---------------------------------------------------------------------------

const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;
const REMOTE_URL_RE = /^[a-z][a-z0-9+.-]*:\/\//iu;

function isNewerSemVer(candidate: string, current: string): boolean {
	const [a, b] = [SEMVER_RE.exec(candidate), SEMVER_RE.exec(current)];
	if (!a || !b) return false;
	for (let i = 1; i <= 3; i += 1) if (a[i] !== b[i]) return Number(a[i]) > Number(b[i]);
	if (!a[4] || !b[4]) return !a[4] && !!b[4];
	const [ap, bp] = [a[4].split("."), b[4].split(".")];
	for (let i = 0; i < Math.max(ap.length, bp.length); i += 1) {
		const [x, y] = [ap[i], bp[i]];
		if (x === y) continue;
		if (x === undefined || y === undefined) return y === undefined;
		const [xn, yn] = [/^\d+$/u.test(x), /^\d+$/u.test(y)];
		return xn && yn ? Number(x) > Number(y) : xn !== yn ? !xn : x > y;
	}
	return false;
}

function canonicalExisting(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		return path.resolve(target);
	}
}

function sourceOrigin(
	source: string,
	catalog?: string,
	remote?: boolean,
): { origin: HubOrigin; format: ForeignPackFormat } {
	let root: string | undefined;
	try {
		root = path.join(resolvePackageRoot(), "hub");
	} catch {
		root = undefined;
	}
	const bundledIndex = root ? path.join(root, "index.yaml") : undefined;
	if (catalog && bundledIndex && canonicalExisting(catalog) === canonicalExisting(bundledIndex))
		return { origin: { kind: "bundled", catalog }, format: "portable" };
	if (remote || REMOTE_URL_RE.test(source))
		return { origin: { kind: "remote", url: source, ...(catalog ? { catalog } : {}) }, format: "portable" };
	if (root && path.isAbsolute(source) && isSameOrDescendant(canonicalExisting(source), canonicalExisting(root)))
		return { origin: { kind: "bundled", catalog: bundledIndex ?? source }, format: "portable" };
	return { origin: { kind: "local", path: source, ...(catalog ? { catalog } : {}) }, format: "portable" };
}

/** Origin classification for a catalog row, matching hub-inventory without capping. */
export function classifyCatalogOrigin(entry: HubPackEntry): { origin: HubOrigin; format?: ForeignPackFormat } {
	return entry.origin === "installed"
		? { origin: { kind: "unknown", detail: "no catalog row" } }
		: sourceOrigin(entry.sourceUrl, entry.index, entry.source !== undefined);
}

function classifyRecordOrigin(record: PluginInstallRecord | undefined): {
	origin: HubOrigin;
	format?: ForeignPackFormat;
} {
	if (!record) return { origin: { kind: "unknown", detail: "install record unavailable" } };
	const o = record.origin;
	if (o === undefined || typeof o === "string") {
		const src = o ?? record.source;
		return REMOTE_URL_RE.test(src) || path.isAbsolute(src)
			? sourceOrigin(src)
			: { origin: { kind: "unknown", detail: `unclassified source: ${src}` } };
	}
	if (o.kind === "catalog" || o.kind === "github" || o.kind === "local")
		return sourceOrigin(o.source, undefined, o.kind === "github");
	if (o.kind === "interop")
		return {
			origin: {
				kind: "imported",
				agent: o.host,
				path: o.source,
				...(o.marketplace ? { marketplace: o.marketplace } : {}),
			},
			format: o.format ?? "portable",
		};
	if (o.kind === "import")
		return {
			origin:
				o.transport === "github"
					? { kind: "remote", url: o.source, ...(o.host ? { host: o.host } : {}) }
					: { kind: "local", path: o.source, ...(o.host ? { host: o.host } : {}) },
			format: o.format,
		};
	return { origin: { kind: "unknown", detail: "unrecognized origin record" } };
}

/** Operator remedy for an inactive or untrusted copy; distinguishes `config trust extensions` from `plugins`. */
function operatorCopyRemedy(copy: {
	ref: HubRequirementRef;
	kind: HubEntryKind;
	scope: PluginScope;
	state: HubCopyState;
	trustBlocked?: boolean;
}): string | undefined {
	if (copy.trustBlocked || copy.state === "untrusted")
		return copy.kind === "extension"
			? "approve with /trust in a session, or pancode config trust extensions and then /reload"
			: "approve with /trust in a session, or pancode config trust plugins and then /reload hub";
	return copy.state === "loadable" || copy.state === "shadowed" ? undefined : inactiveCopyRemedy(copy);
}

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

function copyUpdateOf(
	ref: string,
	version: string,
	record: PluginInstallRecord | undefined,
	catalogEntry: HubPackEntry | undefined,
	bundledByRef: ReadonlyMap<string, HubPackEntry>,
): HubCopyUpdate | undefined {
	const fromCatalog = typeof record?.origin === "object" && record.origin.kind === "catalog";
	if (fromCatalog && catalogEntry && catalogEntry.origin !== "installed" && catalogEntry.version) {
		if (isNewerSemVer(catalogEntry.version, version)) return { version: catalogEntry.version, reason: "newer-version" };
		if (
			catalogEntry.version === version &&
			catalogEntry.sha256 &&
			record?.contentDigest &&
			catalogEntry.sha256 !== record.contentDigest
		)
			return { version: catalogEntry.version, reason: "changed-content" };
	}
	const bundled = bundledByRef.get(ref);
	return bundled?.version && isNewerSemVer(bundled.version, version)
		? { version: bundled.version, reason: fromCatalog ? "newer-version" : "behind-bundled" }
		: undefined;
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
		const bundledByRef = options.catalogByRef
			? new Map(bundledPluginCatalog([]).map((entry) => [`${entry.kind}:${entry.name}`, entry]))
			: undefined;
		const packs: Array<{ pack: HubInstalledPack; ext?: InstalledExtension }> = [
			...(options.kind === "extension" ? [] : listInstalledPlugins(options.cwd, { all: true }).map((pack) => ({ pack }))),
			...(!options.kind || options.kind === "extension"
				? listInstalledExtensions(readServedPlugins, options.cwd, { all: true })
						.filter((ext) => ext.scope !== "dev")
						.map((ext) => ({ pack: extensionHubCopy(ext), ext }))
				: []),
		];
		const copies: OperatorHubCopy[] = [];
		for (const { pack, ext } of packs) {
			const kind = pack.kind ?? "plugin";
			if ((options.kind && kind !== options.kind) || (options.scope && pack.scope !== options.scope)) continue;
			if (!options.all && !options.scope && !pack.effective && !pack.trustBlocked && pack.valid && pack.compatible)
				continue;
			let record: PluginInstallRecord | undefined;
			try {
				record = readHubInstallRecord(pack.id, { cwd: options.cwd, scope: pack.scope }, kind);
			} catch {
				// Damaged state is reported via copy diagnostics; listing stays readable.
			}
			const ref: HubRequirementRef = `${kind}:${pack.id}`;
			const state = hubCopyState(pack);
			const trustBlocked = pack.trustBlocked === true;
			const classified = classifyRecordOrigin(record);
			const tools = ext
				? [
						...new Set([
							...(ext.capabilities?.tools.map((t) => t.name) ?? []),
							...(ext.runtimeV2?.tools.map((t) => t.name) ?? []),
						]),
					]
				: [];
			const update = bundledByRef
				? copyUpdateOf(ref, pack.version, record, options.catalogByRef?.get(ref), bundledByRef)
				: undefined;
			const remedy = operatorCopyRemedy({ ref, kind, scope: pack.scope, state, trustBlocked });
			copies.push({
				ref,
				kind,
				name: pack.id,
				scope: pack.scope,
				root: pack.rootPath,
				version: pack.version,
				description: ext?.description ?? pack.description,
				state,
				enabled: pack.enabled,
				valid: pack.valid,
				compatible: pack.compatible,
				effective: pack.effective,
				loadable: pack.loadable,
				trust: trustBlocked ? "untrusted" : (pack.trust ?? "trusted"),
				...(trustBlocked ? { trustBlocked: true } : {}),
				...(pack.overriddenBy ? { overriddenBy: pack.overriddenBy } : {}),
				origin: classified.origin,
				...(classified.format ? { format: classified.format } : {}),
				...(record?.publisher ? { publisher: record.publisher } : {}),
				...(record?.contentDigest ? { recordedDigest: record.contentDigest } : {}),
				...(pack.observedContentDigest ? { observedDigest: pack.observedContentDigest } : {}),
				...(record?.installedAt ? { installedAt: record.installedAt } : {}),
				...(ext?.plugin ? { plugin: ext.plugin } : {}),
				...(tools.length > 0 ? { tools } : {}),
				...(ext?.pluginPrompts ? { pluginPrompts: ext.pluginPrompts } : {}),
				...(ext?.pluginSource ? { pluginSource: ext.pluginSource } : {}),
				...(update ? { update } : {}),
				...(remedy ? { remedy } : {}),
				diagnostics: (ext ?? pack).diagnostics.map((d) => (d.path ? `${d.message}: ${d.path}` : d.message)),
				pack,
				...(record ? { record } : {}),
			});
		}
		return copies.sort((a, b) => a.ref.localeCompare(b.ref) || a.scope.localeCompare(b.scope));
	});
}

function recordedIds(stateFile: string): string[] {
	try {
		const stat = lstatSync(stateFile);
		if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) return [];
		const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as { installed?: unknown };
		return parsed?.installed && typeof parsed.installed === "object" && !Array.isArray(parsed.installed)
			? Object.keys(parsed.installed)
			: [];
	} catch {
		return [];
	}
}

/** Every installed tree AND every valid install receipt, so drift catches missing directories too. */
export function listHubDriftTargets(
	cwd: string,
	scope?: PluginScope,
): Array<{ id: string; kind: HubEntryKind; scope: PluginScope }> {
	const byKey = new Map<string, { id: string; kind: HubEntryKind; scope: PluginScope }>();
	const add = (id: string, kind: HubEntryKind, itemScope: PluginScope) =>
		byKey.set(`${kind}:${id}@${itemScope}`, { id, kind, scope: itemScope });
	for (const item of listInstalledHubPacks(cwd, { ...(scope ? { scope } : {}), all: true }))
		add(item.id, item.kind ?? "plugin", item.scope);
	for (const s of scope ? [scope] : (["user", "project"] as const)) {
		for (const id of recordedIds(path.join(pluginBaseDir(s, cwd), "state.json"))) {
			try {
				const rec = readPluginInstallRecord(id, { cwd, scope: s });
				if (rec) add(id, rec.kind ?? "plugin", s);
			} catch {
				// Corrupt plugin state is reported by doctor/listing; skip unreadable entries.
			}
		}
		for (const id of recordedIds(path.join(extensionBaseDir(s, cwd), "state.json"))) {
			try {
				if (readExtensionInstallRecord(id, { cwd, scope: s })) add(id, "extension", s);
			} catch {
				// Corrupt extension state is reported by doctor/listing; skip unreadable entries.
			}
		}
	}
	return [...byKey.values()].sort(
		(a, b) => `${a.kind}:${a.id}`.localeCompare(`${b.kind}:${b.id}`) || a.scope.localeCompare(b.scope),
	);
}
