// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared pure lineage helpers for the terminal hub and GUI catalog: structured
 * provenance facts, search terms, and receipt+pin verification before attributing
 * an official catalog row's lineage to an installed copy. Browser-safe.
 */

import { type HubLineage, hubLineageLabel } from "./hub-words.js";

export interface HubLineageFact {
	readonly label: string;
	readonly value: string;
	/** True for secondary credit lines beneath the primary Provenance badge row. */
	readonly secondary?: true;
}

export interface CopyLineageEvidence {
	readonly state: string;
	readonly version?: string | undefined;
	readonly origin: { readonly kind?: string; readonly url?: string; readonly host?: string };
	readonly recordedDigest?: string | undefined;
	readonly observedDigest?: string | undefined;
}

export interface CatalogLineageEvidence {
	readonly catalogOrigin: string;
	readonly lineage?: HubLineage | undefined;
	readonly sha256?: string | undefined;
	readonly sourceUrl: string;
	readonly version?: string | undefined;
}

/**
 * Structured provenance facts for any of the four editorial lineage kinds.
 * `compact` yields one summary row; default yields the badge row plus credits.
 */
export function hubLineageFacts(
	lineage: HubLineage | undefined,
	options: { compact?: boolean; join?: string } = {},
): HubLineageFact[] {
	if (!lineage) return [];
	const label = hubLineageLabel(lineage);
	const join = options.join ?? " · ";
	if (lineage.kind === "native") return [{ label: "Provenance", value: label }];
	if (lineage.kind === "curated") {
		if (options.compact) return [{ label: "Provenance", value: `${label} (${lineage.upstream})` }];
		return [
			{ label: "Provenance", value: label },
			{ label: "Upstream", value: `${lineage.upstream} (${lineage.revision})`, secondary: true },
			{ label: "Upstream license", value: lineage.license, secondary: true },
			{ label: "Adaptation", value: lineage.adaptation, secondary: true },
		];
	}
	if (lineage.kind === "synthesized") {
		const upstreams = lineage.upstreams.join(", ");
		if (options.compact) return [{ label: "Provenance", value: upstreams ? `${label} (${upstreams})` : label }];
		return [
			{ label: "Provenance", value: label },
			...(upstreams ? [{ label: "Upstreams", value: upstreams, secondary: true as const }] : []),
			{ label: "Contribution", value: lineage.contribution, secondary: true },
		];
	}
	if (options.compact) return [{ label: "Provenance", value: `${label} (${lineage.publisher})` }];
	return [
		{ label: "Provenance", value: label },
		{ label: "Community source", value: `${lineage.publisher}${join}${lineage.source}`, secondary: true },
	];
}

/** Searchable tokens contributed by a row's editorial lineage. */
export function hubLineageSearchTerms(lineage: HubLineage | undefined): string[] {
	if (!lineage) return [];
	const base = [lineage.kind, hubLineageLabel(lineage)];
	if (lineage.kind === "curated") return [...base, lineage.upstream, lineage.adaptation];
	if (lineage.kind === "synthesized") return [...base, ...lineage.upstreams, lineage.contribution];
	if (lineage.kind === "community") return [...base, lineage.publisher, lineage.source];
	return base;
}

/**
 * Whether an installed copy's own receipt and digest prove it came from an official catalog
 * row's reviewed bytes. Local, imported, drifted, delisted, or version/digest-mismatched
 * copies never inherit an official lineage badge or review tier by name collision alone.
 */
export function copySupportsCatalogLineage(
	copy: CopyLineageEvidence,
	catalog: CatalogLineageEvidence | undefined,
): boolean {
	if (!catalog || catalog.catalogOrigin === "installed" || !catalog.lineage || !catalog.sha256) return false;
	if (copy.state === "damaged" || !copy.recordedDigest || copy.recordedDigest !== catalog.sha256) return false;
	if (copy.observedDigest !== undefined && copy.observedDigest !== copy.recordedDigest) return false;
	if (catalog.version && copy.version && copy.version !== catalog.version) return false;
	if (copy.origin.kind === "bundled") return true;
	return copy.origin.kind === "remote" && !copy.origin.host && copy.origin.url === catalog.sourceUrl;
}
