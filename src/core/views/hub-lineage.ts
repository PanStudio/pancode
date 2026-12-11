// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** Browser-safe hub projections shared by terminal and desktop: lineage facts, receipt verification, and discovery pairing. */

import { type HubDomain, type HubEntryKind, type HubLineage, hubLineageLabel } from "./hub-words.js";

export interface HubLineageFact {
	readonly label: string;
	readonly value: string;
	readonly secondary?: true;
}

export interface CopyLineageEvidence {
	readonly ref: string;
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
	readonly copies: ReadonlyArray<{ readonly scope?: unknown }>;
}

export interface HubDiscoveryEntry<T extends HubDiscoveryPackage> {
	readonly pkg: T;
	readonly companions: readonly T[];
}

export interface HubDiscoveryIndex<T extends HubDiscoveryPackage> {
	readonly catalog: readonly T[];
	readonly catalogByRef: ReadonlyMap<string, T>;
	readonly pluginByName: ReadonlyMap<string, T>;
	readonly extensionsByPlugin: ReadonlyMap<string, T[]>;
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

/**
 * Return the official catalog row ONLY when the installed copy's receipt origin, version,
 * recorded digest, AND positively observed current-byte digest match that row.
 */
export function verifiedCatalogForCopy<T extends CatalogLineageEvidence>(
	copy: CopyLineageEvidence,
	catalogByRef: ReadonlyMap<string, T>,
): T | undefined {
	const catalog = catalogByRef.get(copy.ref);
	if (!catalog || catalog.catalogOrigin === "installed" || !catalog.lineage || !catalog.sha256) return undefined;
	if (copy.state === "damaged" || copy.state === "invalid" || !copy.recordedDigest || !copy.observedDigest)
		return undefined;
	if (copy.recordedDigest !== catalog.sha256 || copy.observedDigest !== copy.recordedDigest) return undefined;
	if (catalog.version && copy.version && copy.version !== catalog.version) return undefined;
	const origin = copy.origin as { kind?: unknown; url?: unknown; host?: unknown };
	if (origin.kind === "bundled") return catalog;
	return origin.kind === "remote" && !origin.host && origin.url === catalog.sourceUrl ? catalog : undefined;
}

export function buildHubDiscovery<T extends HubDiscoveryPackage>(packages: readonly T[]): HubDiscoveryIndex<T> {
	const catalog = packages.filter((pkg) => pkg.catalogOrigin !== "installed");
	const catalogByRef = new Map<string, T>();
	const pluginByName = new Map<string, T>();
	const extensionsByPlugin = new Map<string, T[]>();
	for (const pkg of catalog) {
		catalogByRef.set(pkg.ref, pkg);
		if (pkg.kind === "plugin") pluginByName.set(pkg.name, pkg);
	}
	const folded = new Set<string>();
	const companionsByPluginRef = new Map<string, T[]>();
	for (const pkg of catalog) {
		if (pkg.kind !== "extension" || !pkg.plugin) continue;
		const list = extensionsByPlugin.get(pkg.plugin);
		if (list) list.push(pkg);
		else extensionsByPlugin.set(pkg.plugin, [pkg]);
		const partner = pluginByName.get(pkg.plugin);
		if (partner && partner.category === pkg.category) {
			const paired = companionsByPluginRef.get(partner.ref);
			if (paired) paired.push(pkg);
			else companionsByPluginRef.set(partner.ref, [pkg]);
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
	return { catalog, catalogByRef, pluginByName, extensionsByPlugin, allResults, extensionResults };
}

export function hubCompanionNotes<T extends HubDiscoveryPackage>(
	pkg: Pick<T, "kind" | "name" | "plugin">,
	index: Pick<HubDiscoveryIndex<T>, "pluginByName" | "extensionsByPlugin">,
): Array<{ ref: string; note: string }> {
	if (pkg.kind === "extension" && pkg.plugin) {
		const partner = index.pluginByName.get(pkg.plugin);
		const where = partner?.copies.length
			? `installed (${partner.copies.map((c) => String(c.scope)).join(", ")})`
			: "not installed";
		return [{ ref: `plugin:${pkg.plugin}`, note: `Serves plugin:${pkg.plugin} (${where}).` }];
	}
	if (pkg.kind !== "plugin") return [];
	return (index.extensionsByPlugin.get(pkg.name) ?? []).map((ext) => ({
		ref: ext.ref,
		note: `Optional companion ${ext.ref} (${ext.copies.length ? `installed (${ext.copies.map((c) => String(c.scope)).join(", ")})` : "optional, not installed"}). Installing this plugin never installs its extension.`,
	}));
}
