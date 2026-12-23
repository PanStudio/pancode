// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub's status words and closed browse taxonomy, said once for the terminal hub, CLI and GUI catalog:
 * installable kinds, component kinds, primary browse domains, editorial lineage, copy states, and byte origin.
 * Browser-safe: no imports at all.
 */

/** The three installable package kinds PanHub distributes. */
export const HUB_ENTRY_KINDS = ["skill", "plugin", "extension"] as const;
export type HubEntryKind = (typeof HUB_ENTRY_KINDS)[number];

/** The four component kinds a plugin carries. A plugin owns components; it is never a fifth invocable kind. */
export const HUB_COMPONENT_KINDS = ["skill", "agent", "prompt", "playbook"] as const;
export type HubComponentKind = (typeof HUB_COMPONENT_KINDS)[number];

/** Primary browse domains carried in each official index row's `category` field, in browse order. */
export const HUB_DOMAINS = [
	"developer-tools",
	"planning-and-teamwork",
	"science-and-data",
	"documents-and-knowledge",
	"papers-and-writing",
	"communications",
] as const;
export type HubDomain = (typeof HUB_DOMAINS)[number];

export const HUB_DOMAIN_LABELS: Readonly<Record<HubDomain, string>> = {
	"developer-tools": "Developer tools",
	"planning-and-teamwork": "Planning, teamwork and learning",
	"science-and-data": "Science and data",
	"documents-and-knowledge": "Documents and knowledge",
	"papers-and-writing": "Papers, citations and writing",
	communications: "Communications",
};

export function isHubDomain(value: unknown): value is HubDomain {
	return typeof value === "string" && (HUB_DOMAINS as readonly string[]).includes(value);
}

export function hubDomainLabel(domain: string): string {
	return isHubDomain(domain) ? HUB_DOMAIN_LABELS[domain] : domain;
}

/** Editorial provenance badges, independent of byte origin and review tier. */
export const HUB_LINEAGE_KINDS = ["native", "curated", "synthesized", "community"] as const;
export type HubLineageKind = (typeof HUB_LINEAGE_KINDS)[number];

export const HUB_LINEAGE_LABELS: Readonly<Record<HubLineageKind, string>> = {
	native: "Native",
	curated: "Curated by Panmorphic",
	synthesized: "Synthesized by Panmorphic",
	community: "Community",
};

/**
 * Authorship and adaptation evidence carried on official catalog rows.
 * Operator and private indexes cannot confer an official badge.
 */
export type HubLineage =
	| { kind: "native" }
	| {
			kind: "curated";
			upstream: string;
			revision: string;
			license: string;
			adaptation: string;
	  }
	| {
			kind: "synthesized";
			/** Credited upstream sources when named; empty when not individually attributed (never invented). */
			upstreams: string[];
			/** Panmorphic's cross-model synthesis and contribution. */
			contribution: string;
	  }
	| {
			kind: "community";
			publisher: string;
			source: string;
	  };

export function hubLineageLabel(lineage: Pick<HubLineage, "kind"> | HubLineageKind | undefined): string {
	if (lineage === undefined) return "Unclassified";
	const kind = typeof lineage === "string" ? lineage : lineage.kind;
	return HUB_LINEAGE_LABELS[kind];
}

/** A copy state in words: "loadable" was the loader's term, not what the operator sees happen. */
export function hubCopyStateWords(state: string): string {
	switch (state) {
		case "loadable":
			return "active";
		case "shadowed":
			return "overridden";
		case "incompatible":
			return "needs another PanCode version";
		case "untrusted":
			return "not trusted";
		default:
			return state;
	}
}

/** The origin facts a label needs; the terminal's `HubOrigin` and the catalog's wire record both carry them. */
export interface HubOriginShape {
	readonly kind?: string;
	readonly agent?: string;
}

/**
 * Where the bytes came from, in words. Origin is evidence about location and adoption; format, trust, scope and
 * availability are other facts, which is why none of them is folded into this string.
 */
export function hubOriginLabel(origin: HubOriginShape): string {
	switch (origin.kind) {
		case "bundled":
			return "Bundled with PanCode";
		case "remote":
			return "Remote";
		case "local":
			return "Local";
		case "imported":
			return `Imported from ${origin.agent ?? "another agent"}`;
		case "core":
			return "Core";
		default:
			return "Unknown origin";
	}
}
