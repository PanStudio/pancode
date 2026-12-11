// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Browser-safe hub projections shared by terminal and desktop: lineage facts, receipt verification, and discovery pairing. */

import {
	type HubDomain,
	type HubEntryKind,
	type HubLineage,
	type HubOriginShape,
	hubCopyStateWords,
	hubLineageLabel,
	hubOriginLabel,
} from "./hub-words.js";

export type CatalogCopyMatch = "verified" | "changed" | "unverified" | "different";

export interface HubLineageFact {
	readonly label: string;
	readonly value: string;
	readonly secondary?: true;
}

export interface CopyLineageEvidence {
	readonly ref: string;
	readonly scope: string;
	readonly state: string;
	readonly version?: string | undefined;
	readonly origin: Record<string, unknown>;
	readonly recordedDigest?: string | undefined;
	readonly observedDigest?: string | undefined;
}

export interface CatalogLineageEvidence {
	readonly ref: string;
	readonly catalogOrigin: string;
	readonly lineage?: HubLineage | undefined;
	readonly sha256?: string | undefined;
	readonly sourceUrl: string;
	readonly version?: string | undefined;
}

export interface HubDiscoveryPackage extends CatalogLineageEvidence {
	readonly kind: HubEntryKind;
	readonly name: string;
	readonly category?: HubDomain | undefined;
	readonly plugin?: string | undefined;
	readonly copies: ReadonlyArray<{ readonly scope?: unknown; readonly state?: unknown }>;
}

export interface HubDiscoveryEntry<T extends HubDiscoveryPackage> {
	readonly pkg: T;
	readonly companions: readonly T[];
}

export interface HubOfferCopyStatus {
	readonly scope: string;
	readonly state: string;
	readonly match: CatalogCopyMatch;
	readonly summary: string;
	readonly note?: string | undefined;
}

export interface HubDiscoveryIndex<T extends HubDiscoveryPackage> {
	readonly catalog: readonly T[];
	readonly catalogByRef: ReadonlyMap<string, T>;
	readonly pluginByName: ReadonlyMap<string, T>;
	readonly extensionsByPlugin: ReadonlyMap<string, T[]>;
	readonly copyByKey: ReadonlyMap<string, CopyLineageEvidence>;
	readonly allResults: readonly HubDiscoveryEntry<T>[];
	readonly extensionResults: readonly HubDiscoveryEntry<T>[];
}

export function hubLineageFacts(
	lineage: HubLineage | undefined,
	options: { compact?: boolean; join?: string } = {},
): HubLineageFact[] {
	if (!lineage) return [];
	const label = hubLineageLabel(lineage);
	const join = options.join ?? " · ";
	if (lineage.kind === "native") return [{ label: "Provenance", value: label }];
	if (lineage.kind === "curated") {
		return options.compact
			? [{ label: "Provenance", value: `${label} (${lineage.upstream})` }]
			: [
					{ label: "Provenance", value: label },
					{ label: "Upstream", value: `${lineage.upstream} (${lineage.revision})`, secondary: true },
					{ label: "Upstream license", value: lineage.license, secondary: true },
					{ label: "Adaptation", value: lineage.adaptation, secondary: true },
				];
	}
	if (lineage.kind === "synthesized") {
		const upstreams = lineage.upstreams.join(", ");
		return options.compact
			? [{ label: "Provenance", value: upstreams ? `${label} (${upstreams})` : label }]
			: [
					{ label: "Provenance", value: label },
					...(upstreams ? [{ label: "Upstreams", value: upstreams, secondary: true as const }] : []),
					{ label: "Contribution", value: lineage.contribution, secondary: true },
				];
	}
	return options.compact
		? [{ label: "Provenance", value: `${label} (${lineage.publisher})` }]
		: [
				{ label: "Provenance", value: label },
				{ label: "Community source", value: `${lineage.publisher}${join}${lineage.source}`, secondary: true },
			];
}

export function hubLineageSearchTerms(lineage: HubLineage | undefined): string[] {
	if (!lineage) return [];
	const base = [lineage.kind, hubLineageLabel(lineage)];
	if (lineage.kind === "curated") return [...base, lineage.upstream, lineage.adaptation];
	if (lineage.kind === "synthesized") return [...base, ...lineage.upstreams, lineage.contribution];
	if (lineage.kind === "community") return [...base, lineage.publisher, lineage.source];
	return base;
}

function catalogCopyMatch(copy: CopyLineageEvidence, catalog: CatalogLineageEvidence): CatalogCopyMatch {
	if (catalog.catalogOrigin === "installed" || !catalog.sha256) return "different";
	const origin = copy.origin as { kind?: unknown; url?: unknown; host?: unknown; catalog?: unknown; ref?: unknown };
	const sameOrigin =
		catalog.catalogOrigin === "catalog"
			? origin.kind === "bundled" ||
				(origin.kind === "remote" && !origin.host && origin.catalog !== "operator" && origin.url === catalog.sourceUrl)
			: origin.catalog === "operator" &&
				((origin.kind === "local" && origin.ref === catalog.ref) ||
					(origin.kind === "remote" && !origin.host && origin.url === catalog.sourceUrl));
	if (!sameOrigin || copy.recordedDigest !== catalog.sha256) return "different";
	if (!copy.observedDigest) return "unverified";
	if (copy.observedDigest !== copy.recordedDigest || copy.state === "damaged") return "changed";
	if (copy.state === "invalid") return "unverified";
	if (catalog.version && copy.version && copy.version !== catalog.version) return "unverified";
	return "verified";
}

function catalogCopyNote(match: CatalogCopyMatch, copy: CopyLineageEvidence): string | undefined {
	if (match === "verified") return undefined;
	if (match === "changed") return "current bytes differ from catalog";
	if (match === "unverified") return "current bytes could not be verified";
	return `different source: ${hubOriginLabel(copy.origin as HubOriginShape)}${copy.version ? ` v${copy.version}` : ""}`;
}

export function verifiedCatalogForCopy<T extends CatalogLineageEvidence>(
	copy: CopyLineageEvidence,
	catalogByRef: ReadonlyMap<string, T>,
): T | undefined {
	const catalog = catalogByRef.get(copy.ref);
	return catalog?.lineage && catalogCopyMatch(copy, catalog) === "verified" ? catalog : undefined;
}

export function catalogOfferNotice(
	copy: CopyLineageEvidence,
	catalog: CatalogLineageEvidence | undefined,
): HubLineageFact | undefined {
	if (!catalog || catalog.catalogOrigin === "installed") return undefined;
	const match = catalogCopyMatch(copy, catalog);
	if (match === "verified") return undefined;
	const offer = `${catalog.ref}${catalog.version ? ` v${catalog.version}` : ""}${catalog.lineage ? ` (${hubLineageLabel(catalog.lineage)})` : ""}`;
	return match === "different"
		? {
				label: "Catalog alternative",
				value: `${offer} is a separate catalog offer; this copy did not come from it.`,
				secondary: true,
			}
		: {
				label: "Catalog offer",
				value: `Receipt matches ${offer}, but ${match === "changed" ? "current bytes differ from the recorded digest" : "current bytes could not be verified"}.`,
				secondary: true,
			};
}

export function buildHubDiscovery<T extends HubDiscoveryPackage>(
	packages: readonly T[],
	copies: readonly CopyLineageEvidence[],
): HubDiscoveryIndex<T> {
	const catalog = packages.filter((pkg) => pkg.catalogOrigin !== "installed");
	const catalogByRef = new Map<string, T>();
	const pluginByName = new Map<string, T>();
	const extensionsByPlugin = new Map<string, T[]>();
	const copyByKey = new Map(copies.map((copy) => [`${copy.ref}@${copy.scope}`, copy] as const));
	const pushTo = (map: Map<string, T[]>, key: string, value: T) => {
		const list = map.get(key);
		if (list) list.push(value);
		else map.set(key, [value]);
	};
	for (const pkg of catalog) {
		catalogByRef.set(pkg.ref, pkg);
		if (pkg.kind === "plugin") pluginByName.set(pkg.name, pkg);
	}
	const folded = new Set<string>();
	const companionsByPluginRef = new Map<string, T[]>();
	for (const pkg of catalog) {
		if (pkg.kind !== "extension" || !pkg.plugin) continue;
		pushTo(extensionsByPlugin, pkg.plugin, pkg);
		const partner = pluginByName.get(pkg.plugin);
		if (partner && partner.category === pkg.category) {
			pushTo(companionsByPluginRef, partner.ref, pkg);
			folded.add(pkg.ref);
		}
	}
	const allResults: HubDiscoveryEntry<T>[] = [];
	const extensionResults: HubDiscoveryEntry<T>[] = [];
	for (const pkg of catalog) {
		if (pkg.kind === "extension") extensionResults.push({ pkg, companions: [] });
		if (!folded.has(pkg.ref)) {
			allResults.push({ pkg, companions: pkg.kind === "plugin" ? (companionsByPluginRef.get(pkg.ref) ?? []) : [] });
		}
	}
	return { catalog, catalogByRef, pluginByName, extensionsByPlugin, copyByKey, allResults, extensionResults };
}

export function hubOfferCopies<T extends HubDiscoveryPackage>(
	pkg: T,
	index: Pick<HubDiscoveryIndex<T>, "copyByKey">,
): HubOfferCopyStatus[] {
	return pkg.copies.map((entry) => {
		const scope = String(entry.scope);
		const actual = index.copyByKey.get(`${pkg.ref}@${scope}`);
		const state = actual?.state ?? String(entry.state ?? "");
		const match: CatalogCopyMatch = actual ? catalogCopyMatch(actual, pkg) : "different";
		const note = actual ? catalogCopyNote(match, actual) : "unverified copy";
		const summary =
			match === "verified"
				? `${scope}: ${hubCopyStateWords(state)}`
				: match === "different"
					? `not installed (${scope} holds ${note})`
					: `${scope}: ${note}`;
		return { scope, state, match, summary, ...(note ? { note } : {}) };
	});
}

function partnerStatusPhrase(statuses: readonly HubOfferCopyStatus[], optional: boolean): string {
	const none = optional ? "optional, not installed" : "not installed";
	if (statuses.length === 0) return none;
	const verified = statuses.filter((s) => s.match === "verified").map((s) => s.scope);
	const notes = statuses.flatMap((s) =>
		s.match === "verified" ? [] : [s.match === "different" ? `${s.scope} holds ${s.note}` : `${s.scope} copy: ${s.note}`],
	);
	const parts = verified.length ? [`installed (${verified.join(", ")})`] : [];
	if (verified.length === 0 && statuses.every((s) => s.match === "different")) parts.push(none);
	return [...parts, ...notes].join("; ");
}

export function hubCompanionNotes<T extends HubDiscoveryPackage>(
	pkg: Pick<T, "kind" | "name" | "plugin">,
	index: Pick<HubDiscoveryIndex<T>, "pluginByName" | "extensionsByPlugin" | "copyByKey">,
): Array<{ ref: string; note: string }> {
	if (pkg.kind === "extension" && pkg.plugin) {
		const partner = index.pluginByName.get(pkg.plugin);
		const where = partner ? partnerStatusPhrase(hubOfferCopies(partner, index), false) : "not installed";
		return [{ ref: `plugin:${pkg.plugin}`, note: `Serves plugin:${pkg.plugin} (${where}).` }];
	}
	if (pkg.kind !== "plugin") return [];
	return (index.extensionsByPlugin.get(pkg.name) ?? []).map((ext) => ({
		ref: ext.ref,
		note: `Optional companion ${ext.ref} (${partnerStatusPhrase(hubOfferCopies(ext, index), true)}). Installing this plugin never installs its extension.`,
	}));
}
