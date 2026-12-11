// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Pure projections and wording for the GUI hub catalog, domain grouping, lineage badges, paired refs,
// installed copy filtering, and reviewed lifecycle plans.

import type { Static } from "typebox";
import {
	HUB_DOMAINS,
	HUB_LINEAGE_KINDS,
	type HubDomain,
	type HubLineageKind,
	type HubOriginShape,
	hubCopyStateWords,
	hubDomainLabel,
	hubLineageLabel,
	hubOriginLabel,
} from "../../../../src/core/views/hub-words.js";
import type { HubApplyResult, HubInventory, HubPlan } from "../../contracts/hub.js";
import type { StatusTone } from "../design/status.js";

export type HubPack = Static<typeof HubInventory>["packages"][number];
export type Plan = Static<typeof HubPlan>;
export type PlanStep = Plan["steps"][number];
export type Applied = Static<typeof HubApplyResult>;
export type Outcome = Applied["outcomes"][number];
export type Operation = Plan["operation"];
export type Scope = "user" | "project";
export type InstalledFilter = "all" | "user" | "project" | "issues";

export interface TerminalStep {
	label: string;
	command: string;
}

export interface PackageFact {
	label: string;
	value: string;
	code?: true;
}

export interface DomainGroup {
	id: HubDomain | "other";
	label: string;
	packages: HubPack[];
}

export const PACKAGE_KINDS = ["skill", "plugin"] as const;
export const TERMINAL_NOTE =
	"Extensions are reviewed and changed in the terminal, where their capability envelope is shown for approval. Run one of these, or open /hub in PanCode.";

const KIND_ORDER: Readonly<Record<string, number>> = { plugin: 0, skill: 1, extension: 2 };
const KIND_LABELS: Readonly<Record<string, string>> = {
	plugin: "Plugins",
	skill: "Skills",
	extension: "Extensions",
};
const VERB: Record<Operation, string> = {
	install: "Install",
	update: "Update",
	enable: "Enable",
	disable: "Disable",
	remove: "Remove",
};
const DONE: Record<Operation, string> = {
	install: "Installed",
	update: "Updated",
	enable: "Enabled",
	disable: "Disabled",
	remove: "Removed",
};
const COPY_TONES: Readonly<Record<string, StatusTone>> = {
	loadable: "success",
	disabled: "neutral",
	shadowed: "neutral",
	invalid: "fail",
	untrusted: "warn",
	incompatible: "fail",
	damaged: "fail",
};

export const verb = (operation: Operation) => VERB[operation];
const scopeHub = (scope: Scope) => (scope === "user" ? "your user packages" : "this project's packages");
export const scopeCopy = (scope: Scope) => (scope === "user" ? "User copy" : "Project copy");
export const desktopManaged = (pkg: Pick<HubPack, "kind">): boolean =>
	(PACKAGE_KINDS as readonly string[]).includes(pkg.kind);
export const applyLabel = (steps: number, pending: boolean): string =>
	pending ? "Applying…" : `Apply ${steps === 1 ? "this change" : `${steps} changes`}`;

export function copyState(state: string): { label: string; tone: StatusTone } {
	const tone = COPY_TONES[state];
	if (tone === undefined) return { label: state, tone: "unverified" };
	const words = hubCopyStateWords(state);
	return { label: `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`, tone };
}

export function copyOperations(state: string): Operation[] {
	if (state === "disabled") return ["enable", "update", "remove"];
	if (state === "loadable" || state === "shadowed") return ["update", "disable", "remove"];
	return ["update", "remove"];
}

export function missingScopes(pkg: HubPack, workspace = true): Scope[] {
	return (workspace ? (["user", "project"] as const) : (["user"] as const)).filter(
		(scope) => !pkg.copies.some((copy) => copy.scope === scope),
	);
}

/** Editorial provenance badge derived strictly from official `lineage`; absent for unclassified or local rows. */
export function lineageBadge(pkg: Pick<HubPack, "lineage">): { kind: HubLineageKind; label: string } | null {
	if (!pkg.lineage) return null;
	return { kind: pkg.lineage.kind, label: hubLineageLabel(pkg.lineage) };
}

/** Detailed authorship and adaptation facts for the selected package's `lineage`. */
export function lineageFacts(pkg: Pick<HubPack, "lineage">): PackageFact[] {
	const lineage = pkg.lineage;
	if (!lineage) return [];
	if (lineage.kind === "native") return [{ label: "Provenance", value: hubLineageLabel(lineage) }];
	if (lineage.kind === "curated") {
		return [
			{ label: "Provenance", value: hubLineageLabel(lineage) },
			{ label: "Upstream", value: `${lineage.upstream} (${lineage.revision})` },
			{ label: "Upstream license", value: lineage.license },
			{ label: "Adaptation", value: lineage.adaptation },
		];
	}
	if (lineage.kind === "synthesized") {
		return [
			{ label: "Provenance", value: hubLineageLabel(lineage) },
			...(lineage.upstreams.length > 0 ? [{ label: "Upstreams", value: lineage.upstreams.join(", ") }] : []),
			{ label: "Contribution", value: lineage.contribution },
		];
	}
	return [
		{ label: "Provenance", value: hubLineageLabel(lineage) },
		{ label: "Community source", value: `${lineage.publisher} · ${lineage.source}` },
	];
}

/** Complete detail facts for one package: provenance credits, tier, origin, companion, requirements, provides, digest. */
export function packageDetailFacts(pkg: HubPack, pairs: ReadonlyArray<{ ref: string; note: string }>): PackageFact[] {
	return [
		{ label: "Reference", value: pkg.ref, code: true },
		...(pkg.category ? [{ label: "Domain", value: hubDomainLabel(pkg.category) }] : []),
		...lineageFacts(pkg),
		...(pkg.tier ? [{ label: "Review tier", value: pkg.tier }] : []),
		...(pkg.publisher ? [{ label: "Publisher", value: pkg.publisher }] : []),
		...(pkg.license ? [{ label: "License", value: pkg.license }] : []),
		{ label: "Byte origin", value: originSentence(pkg) },
		{ label: "Source", value: pkg.sourceUrl, code: true },
		...(pkg.verbs?.length ? [{ label: "CLI verbs", value: pkg.verbs.map((name) => `pancode ${name}`).join(", ") }] : []),
		...pairs.map((pair) => ({ label: "Companion", value: pair.note })),
		{ label: "Requires", value: pkg.requires?.length ? pkg.requires.join(", ") : "None" },
		{
			label: "Provides",
			value: pkg.provides?.length
				? pkg.provides.map((item) => `${String(item.kind)} ${String(item.name)}`).join(", ")
				: "No components declared in the catalog",
		},
		...(pkg.sha256 ? [{ label: "Digest", value: pkg.sha256, code: true as const }] : []),
	];
}

/** Paired plugin or extension refs from the same catalog inventory; installing a plugin never installs its extension. */
export function pairedRefs(pkg: HubPack, allPackages: readonly HubPack[]): Array<{ ref: string; note: string }> {
	if (pkg.kind === "extension" && pkg.plugin) {
		const partner = allPackages.find((item) => item.kind === "plugin" && item.name === pkg.plugin);
		const installed = partner?.copies.length
			? `installed (${partner.copies.map((c) => String(c.scope)).join(", ")})`
			: "not installed";
		return [{ ref: `plugin:${pkg.plugin}`, note: `Serves plugin:${pkg.plugin} (${installed}).` }];
	}
	if (pkg.kind === "plugin") {
		return allPackages
			.filter((item) => item.kind === "extension" && item.plugin === pkg.name)
			.map((ext) => {
				const installed = ext.copies.length
					? `installed (${ext.copies.map((c) => String(c.scope)).join(", ")})`
					: "optional, not installed";
				return {
					ref: ext.ref,
					note: `Optional companion ${ext.ref} (${installed}). Installing this plugin never installs its extension.`,
				};
			});
	}
	return [];
}

export function terminalSteps(pkg: HubPack, workspace = true): TerminalStep[] {
	const steps: TerminalStep[] = [];
	for (const copy of pkg.copies) {
		const scope = copy.scope as Scope;
		for (const operation of copyOperations(String(copy.state))) {
			steps.push({
				label: `${verb(operation)} the ${scope} copy`,
				command: `pancode hub ${operation} ${pkg.ref} --${scope}`,
			});
		}
	}
	if (pkg.catalogOrigin !== "installed") {
		for (const scope of missingScopes(pkg, workspace)) {
			steps.push(
				scope === "user"
					? { label: "Install for me", command: `pancode hub install ${pkg.ref}` }
					: { label: "Install in this project", command: `pancode hub install ${pkg.ref} --project` },
			);
		}
	}
	return steps;
}

export function matchesHubPack(pkg: HubPack, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase("en-US");
	if (!needle) return true;
	const provided = (pkg.provides ?? []).map((item) => `${String(item.kind)} ${String(item.name)}`);
	const lineageTerms = pkg.lineage
		? [
				pkg.lineage.kind,
				hubLineageLabel(pkg.lineage),
				...(pkg.lineage.kind === "curated" ? [pkg.lineage.upstream, pkg.lineage.adaptation] : []),
				...(pkg.lineage.kind === "synthesized" ? [...pkg.lineage.upstreams, pkg.lineage.contribution] : []),
				...(pkg.lineage.kind === "community" ? [pkg.lineage.publisher, pkg.lineage.source] : []),
			]
		: [];
	return [
		pkg.ref,
		pkg.kind,
		pkg.name,
		pkg.description,
		pkg.category ? `${pkg.category} ${hubDomainLabel(pkg.category)}` : "",
		pkg.publisher ?? "",
		pkg.tier ?? "",
		pkg.plugin ?? "",
		...(pkg.verbs ?? []),
		...lineageTerms,
		pkg.sourceUrl,
		originSentence(pkg),
		...(pkg.requires ?? []),
		...pkg.copies.map((copy) => `${String(copy.scope)} ${String(copy.state)}`),
		...provided,
	]
		.join(" ")
		.toLocaleLowerCase("en-US")
		.includes(needle);
}

export function originSentence(pkg: HubPack): string {
	const origin = pkg.origin as HubOriginShape;
	return origin.kind === undefined && pkg.catalogOrigin === "installed"
		? "Installed; no catalog row"
		: hubOriginLabel(origin);
}

function sortPackages(packages: readonly HubPack[]): HubPack[] {
	return [...packages].sort(
		(a, b) => a.name.localeCompare(b.name) || (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9),
	);
}

/** Group packages by primary browse domain in canonical `HUB_DOMAINS` order, with unclassified rows under `Other`. */
export function groupPackagesByDomain(packages: readonly HubPack[]): DomainGroup[] {
	const groups: DomainGroup[] = [];
	for (const domain of HUB_DOMAINS) {
		const rows = sortPackages(packages.filter((pkg) => pkg.category === domain));
		if (rows.length > 0) groups.push({ id: domain, label: hubDomainLabel(domain), packages: rows });
	}
	const other = sortPackages(packages.filter((pkg) => !pkg.category));
	if (other.length > 0) groups.push({ id: "other", label: "Other", packages: other });
	return groups;
}

export function domainFacets(packages: readonly HubPack[]) {
	const groups = groupPackagesByDomain(packages);
	return [
		{ id: "all", label: "All domains", count: packages.length },
		...groups.map((group) => ({ id: group.id, label: group.label, count: group.packages.length })),
	];
}

export function kindFacets(packages: readonly HubPack[]) {
	const kinds = ["skill", "plugin", "extension"].filter((kind) => packages.some((pkg) => pkg.kind === kind));
	return [
		{ id: "all", label: "All kinds", count: packages.length },
		...kinds.map((kind) => ({
			id: kind,
			label: KIND_LABELS[kind] ?? kind,
			count: packages.filter((pkg) => pkg.kind === kind).length,
		})),
	];
}

export function lineageFacets(packages: readonly HubPack[]) {
	const present = HUB_LINEAGE_KINDS.filter((kind) => packages.some((pkg) => pkg.lineage?.kind === kind));
	return [
		{ id: "all", label: "All provenance", count: packages.length },
		...present.map((kind) => ({
			id: kind,
			label: hubLineageLabel(kind),
			count: packages.filter((pkg) => pkg.lineage?.kind === kind).length,
		})),
	];
}

export function installedMatchesScope(pkg: HubPack, scopeFilter: InstalledFilter): boolean {
	if (pkg.copies.length === 0) return false;
	if (scopeFilter === "all") return true;
	if (scopeFilter === "user" || scopeFilter === "project") return pkg.copies.some((copy) => copy.scope === scopeFilter);
	return pkg.copies.some((copy) => copy.state !== "loadable");
}

export function browseCatalogView(
	packages: readonly HubPack[],
	view: { domain: string; kind: string; lineage: string; filter: string; selected: string | null | undefined },
) {
	const visible = packages.filter(
		(pkg) =>
			(view.domain === "all" || (view.domain === "other" ? !pkg.category : pkg.category === view.domain)) &&
			(view.kind === "all" || pkg.kind === view.kind) &&
			(view.lineage === "all" || pkg.lineage?.kind === view.lineage) &&
			matchesHubPack(pkg, view.filter),
	);
	const groups = groupPackagesByDomain(visible);
	const selectedPackage = visible.find((pkg) => pkg.ref === view.selected);
	return {
		visible,
		groups,
		installed: packages.filter((pkg) => pkg.copies.length > 0).length,
		selectionHidden: !!view.selected && !selectedPackage,
	};
}

export function installedCatalogView(
	packages: readonly HubPack[],
	view: { scopeFilter: InstalledFilter; kind: string; filter: string; selected: string | null | undefined },
) {
	const installedAll = packages.filter((pkg) => pkg.copies.length > 0);
	const visible = sortPackages(
		installedAll.filter(
			(pkg) =>
				installedMatchesScope(pkg, view.scopeFilter) &&
				(view.kind === "all" || pkg.kind === view.kind) &&
				matchesHubPack(pkg, view.filter),
		),
	);
	const selectedPackage = visible.find((pkg) => pkg.ref === view.selected);
	return {
		installedAll,
		visible,
		counts: {
			all: installedAll.length,
			user: installedAll.filter((pkg) => installedMatchesScope(pkg, "user")).length,
			project: installedAll.filter((pkg) => installedMatchesScope(pkg, "project")).length,
			issues: installedAll.filter((pkg) => installedMatchesScope(pkg, "issues")).length,
		},
		selectionHidden: !!view.selected && !selectedPackage,
	};
}

export const stepTitle = (step: PlanStep) =>
	`${VERB[step.operation]} ${step.identity.ref} ${step.operation === "install" ? "into" : "in"} ${scopeHub(step.identity.scope)}`;

export function effectSentence(step: PlanStep): string {
	const note = step.fallbackNote ? `${step.fallbackNote[0]?.toUpperCase()}${step.fallbackNote.slice(1)}.` : "";
	const after = step.effectiveAfter;
	if (!after) return note;
	const words = hubCopyStateWords(after.state);
	const state = after.loadable
		? "PanCode can load it"
		: after.state === "incompatible"
			? `it ${words}`
			: `it is ${words}`;
	return `${note} Afterwards the ${after.scope} copy is the one in effect, and ${state}.`.trim();
}

export function diskSentence(outcome: Outcome): string {
	const v = outcome.verification;
	if (!v) return "Nothing was read back from disk.";
	if (v.tree === "present" && v.record === "recorded") return "The files are on disk and the install record matches.";
	if (v.tree === "absent" && v.record === "absent") return "The files and the install record are gone.";
	return `Files on disk: ${v.tree}. Install record: ${v.record}.`;
}

export function componentSentence(outcome: Outcome): string {
	const resources = outcome.verification?.resources ?? [];
	if (outcome.operation === "remove") return "Its components are no longer offered.";
	if (!resources.length) return "This package declares no components to admit.";
	const blocked = resources.filter((item) => !item.available);
	if (!blocked.length)
		return `${resources.length === 1 ? "Its component is" : `All ${resources.length} components are`} admitted: ${resources.map((item) => item.name).join(", ")}.`;
	return `${resources.length - blocked.length} of ${resources.length} components admitted. Held back: ${blocked
		.map((item) => `${item.name}${item.reason ? ` (${item.reason})` : ""}`)
		.join(", ")}.`;
}

export function outcomeHeadline(outcome: Outcome): { text: string; tone: StatusTone } {
	const where = `${outcome.identity.ref} in ${scopeHub(outcome.identity.scope)}`;
	if (outcome.status === "committed")
		return outcome.error
			? { text: `${DONE[outcome.operation]} ${where}, but verification disagrees`, tone: "warn" }
			: { text: `${DONE[outcome.operation]} ${where}`, tone: "success" };
	if (outcome.status === "failed")
		return { text: `Could not ${VERB[outcome.operation].toLowerCase()} ${where}`, tone: "fail" };
	return { text: `Did not attempt ${where}`, tone: "unverified" };
}
