// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Pure projections and wording for the GUI hub catalog, domain grouping, shared lineage facts,
// companion pairing, installed copy inspection, bounded windowing, and reviewed lifecycle plans.

import type { Static } from "typebox";
import {
	copySupportsCatalogLineage,
	hubLineageFacts,
	hubLineageSearchTerms,
} from "../../../../src/core/views/hub-lineage.js";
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
export type HubCopy = Static<typeof HubInventory>["copies"][number];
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

export interface BrowseResult {
	pkg: HubPack;
	companions: HubPack[];
}

export interface DomainGroup {
	id: HubDomain | "other";
	label: string;
	results: BrowseResult[];
}

export interface CompanionIndex {
	readonly catalog: readonly HubPack[];
	readonly catalogByRef: ReadonlyMap<string, HubPack>;
	readonly pluginByName: ReadonlyMap<string, HubPack>;
	readonly extensionsByPlugin: ReadonlyMap<string, HubPack[]>;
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
export const copyKey = (copy: Pick<HubCopy, "ref" | "scope">): string => `${copy.ref}@${copy.scope}`;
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
export function lineageBadge(
	pkg: Pick<HubPack, "lineage"> | undefined,
): { kind: HubLineageKind; label: string } | null {
	if (!pkg?.lineage) return null;
	return { kind: pkg.lineage.kind, label: hubLineageLabel(pkg.lineage) };
}

/** Build the catalog and companion lookups once per render so rows never rescan the full catalog. */
export function buildCompanionIndex(packages: readonly HubPack[]): CompanionIndex {
	const catalog = packages.filter((pkg) => pkg.catalogOrigin !== "installed");
	const catalogByRef = new Map<string, HubPack>();
	const pluginByName = new Map<string, HubPack>();
	const extensionsByPlugin = new Map<string, HubPack[]>();
	for (const pkg of catalog) {
		catalogByRef.set(pkg.ref, pkg);
		if (pkg.kind === "plugin") pluginByName.set(pkg.name, pkg);
	}
	for (const pkg of catalog) {
		if (pkg.kind !== "extension" || !pkg.plugin) continue;
		const list = extensionsByPlugin.get(pkg.plugin);
		if (list) list.push(pkg);
		else extensionsByPlugin.set(pkg.plugin, [pkg]);
	}
	return { catalog, catalogByRef, pluginByName, extensionsByPlugin };
}

/** Total Browse discovery results after excluding delisted installed-only copies and folding explicit pairs. */
export function browseDiscoveryCount(packages: readonly HubPack[]): number {
	return browseDiscoveryResults(buildCompanionIndex(packages), "all").length;
}

/** Collapse explicit plugin+extension pairs in the same domain into one Browse discovery result unless filtering extensions. */
function browseDiscoveryResults(index: CompanionIndex, kind: string): BrowseResult[] {
	const folded = new Set<string>();
	const companionsByPluginRef = new Map<string, HubPack[]>();
	if (kind !== "extension") {
		for (const [pluginName, exts] of index.extensionsByPlugin.entries()) {
			const plugin = index.pluginByName.get(pluginName);
			if (!plugin) continue;
			const paired = exts.filter((ext) => ext.category === plugin.category);
			if (paired.length === 0) continue;
			companionsByPluginRef.set(plugin.ref, paired);
			for (const ext of paired) folded.add(ext.ref);
		}
	}
	return index.catalog
		.filter((pkg) => !folded.has(pkg.ref))
		.map((pkg) => ({
			pkg,
			companions: pkg.kind === "plugin" ? (companionsByPluginRef.get(pkg.ref) ?? []) : [],
		}));
}

/** O(1) companion note lookup using the prebuilt index. */
export function companionNotes(
	pkg: Pick<HubPack, "kind" | "name" | "plugin">,
	index: CompanionIndex,
): Array<{ ref: string; note: string }> {
	if (pkg.kind === "extension" && pkg.plugin) {
		const partner = index.pluginByName.get(pkg.plugin);
		const installed = partner?.copies.length
			? `installed (${partner.copies.map((c) => String(c.scope)).join(", ")})`
			: "not installed";
		return [{ ref: `plugin:${pkg.plugin}`, note: `Serves plugin:${pkg.plugin} (${installed}).` }];
	}
	if (pkg.kind === "plugin") {
		return (index.extensionsByPlugin.get(pkg.name) ?? []).map((ext) => {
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

/** Catalog row whose official lineage and tier are actually supported by this copy's receipt and digest. */
export function verifiedCatalogForCopy(copy: HubCopy, index: CompanionIndex): HubPack | undefined {
	const catalogRow = index.catalogByRef.get(copy.ref);
	if (!catalogRow) return undefined;
	const origin = copy.origin as { kind?: string; url?: string; host?: string };
	return copySupportsCatalogLineage({ ...copy, origin }, catalogRow) ? catalogRow : undefined;
}

export function copyOriginSentence(origin: Record<string, unknown>): string {
	return hubOriginLabel(origin as HubOriginShape);
}

export function originSentence(pkg: HubPack): string {
	const origin = pkg.origin as HubOriginShape;
	return origin.kind === undefined && pkg.catalogOrigin === "installed"
		? "Installed; no catalog row"
		: hubOriginLabel(origin);
}

export function packageDetailFacts(pkg: HubPack, pairs: ReadonlyArray<{ ref: string; note: string }>): PackageFact[] {
	return [
		{ label: "Reference", value: pkg.ref, code: true },
		...(pkg.category ? [{ label: "Domain", value: hubDomainLabel(pkg.category) }] : []),
		...hubLineageFacts(pkg.lineage).map((fact) => ({ label: fact.label, value: fact.value })),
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

export function copyDetailFacts(
	copy: HubCopy,
	verifiedCatalog: HubPack | undefined,
	pairs: ReadonlyArray<{ ref: string; note: string }>,
): PackageFact[] {
	const origin = copy.origin as { path?: string; url?: string; catalog?: string; detail?: string };
	const sourceDetail = [origin.url ?? origin.path, origin.catalog, origin.detail].filter(Boolean).join(" · ");
	const integrity = copy.recordedDigest
		? copy.observedDigest && copy.observedDigest !== copy.recordedDigest
			? `recorded ${copy.recordedDigest.slice(0, 16)}…, observed ${copy.observedDigest.slice(0, 16)}… (content changed)`
			: copy.recordedDigest
		: undefined;
	return [
		{ label: "Reference", value: copy.ref, code: true },
		{ label: "Scope", value: scopeCopy(copy.scope) },
		{ label: "State", value: copyState(copy.state).label },
		{ label: "Version", value: copy.version || "Unversioned" },
		{ label: "Trust", value: copy.trust },
		...(verifiedCatalog?.category ? [{ label: "Domain", value: hubDomainLabel(verifiedCatalog.category) }] : []),
		...hubLineageFacts(verifiedCatalog?.lineage).map((fact) => ({ label: fact.label, value: fact.value })),
		...(verifiedCatalog?.tier ? [{ label: "Review tier", value: verifiedCatalog.tier }] : []),
		{ label: "Byte origin", value: copyOriginSentence(copy.origin) },
		...(sourceDetail ? [{ label: "Source", value: sourceDetail, code: true as const }] : []),
		{ label: "Install root", value: copy.root, code: true },
		...(integrity ? [{ label: "Recorded digest", value: integrity, code: true as const }] : []),
		...(copy.installedAt ? [{ label: "Installed", value: copy.installedAt }] : []),
		...(copy.overriddenBy ? [{ label: "Overridden by", value: `${copy.overriddenBy} scope copy` }] : []),
		...(copy.update ? [{ label: "Update", value: `${copy.update.version} (${copy.update.reason})` }] : []),
		...pairs.map((pair) => ({ label: "Companion", value: pair.note })),
	];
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

export function copyTerminalSteps(copy: HubCopy): TerminalStep[] {
	return copyOperations(copy.state).map((operation) => ({
		label: `${verb(operation)} the ${copy.scope} copy`,
		command: `pancode hub ${operation} ${copy.ref} --${copy.scope}`,
	}));
}

function packSearchText(pkg: HubPack): string {
	const provided = (pkg.provides ?? []).map((item) => `${String(item.kind)} ${String(item.name)}`);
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
		...hubLineageSearchTerms(pkg.lineage),
		pkg.sourceUrl,
		originSentence(pkg),
		...(pkg.requires ?? []),
		...pkg.copies.map((copy) => `${String(copy.scope)} ${String(copy.state)}`),
		...provided,
	].join(" ");
}

function matchesResult(result: BrowseResult, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase("en-US");
	if (!needle) return true;
	return [packSearchText(result.pkg), ...result.companions.map(packSearchText)]
		.join(" ")
		.toLocaleLowerCase("en-US")
		.includes(needle);
}

function matchesCopy(copy: HubCopy, verifiedCatalog: HubPack | undefined, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase("en-US");
	if (!needle) return true;
	return [
		copy.ref,
		copy.kind,
		copy.name,
		copy.scope,
		copy.state,
		copyState(copy.state).label,
		copy.version,
		copy.trust,
		copy.root,
		copyOriginSentence(copy.origin),
		copy.recordedDigest ?? "",
		...copy.diagnostics,
		...(verifiedCatalog?.category ? [verifiedCatalog.category, hubDomainLabel(verifiedCatalog.category)] : []),
		...hubLineageSearchTerms(verifiedCatalog?.lineage),
	]
		.join(" ")
		.toLocaleLowerCase("en-US")
		.includes(needle);
}

function sortResults(results: readonly BrowseResult[]): BrowseResult[] {
	return [...results].sort(
		(a, b) => a.pkg.name.localeCompare(b.pkg.name) || (KIND_ORDER[a.pkg.kind] ?? 9) - (KIND_ORDER[b.pkg.kind] ?? 9),
	);
}

function groupResultsByDomain(results: readonly BrowseResult[]): DomainGroup[] {
	const groups: DomainGroup[] = [];
	for (const domain of HUB_DOMAINS) {
		const rows = sortResults(results.filter((entry) => entry.pkg.category === domain));
		if (rows.length > 0) groups.push({ id: domain, label: hubDomainLabel(domain), results: rows });
	}
	const other = sortResults(results.filter((entry) => !entry.pkg.category));
	if (other.length > 0) groups.push({ id: "other", label: "Other", results: other });
	return groups;
}

/** Re-group a bounded window while keeping a pinned selection's domain first when it fell past `limit`. */
function groupDisplayedResults(displayed: readonly BrowseResult[]): DomainGroup[] {
	const order: Array<HubDomain | "other"> = [];
	const byDomain = new Map<HubDomain | "other", BrowseResult[]>();
	for (const entry of displayed) {
		const id: HubDomain | "other" = entry.pkg.category ?? "other";
		const bucket = byDomain.get(id);
		if (bucket) bucket.push(entry);
		else {
			order.push(id);
			byDomain.set(id, [entry]);
		}
	}
	return order.map((id) => ({
		id,
		label: id === "other" ? "Other" : hubDomainLabel(id),
		results: byDomain.get(id) ?? [],
	}));
}

export function installedMatchesScope(copy: HubCopy, scopeFilter: InstalledFilter): boolean {
	if (scopeFilter === "all") return true;
	if (scopeFilter === "user" || scopeFilter === "project") return copy.scope === scopeFilter;
	return copy.state !== "loadable";
}

export function browseCatalogView(
	packages: readonly HubPack[],
	view: {
		domain: string;
		kind: string;
		lineage: string;
		filter: string;
		selected: string | null | undefined;
		limit: number;
	},
) {
	const index = buildCompanionIndex(packages);
	const allDiscovery = browseDiscoveryResults(index, "all");
	const results = view.kind === "extension" ? browseDiscoveryResults(index, "extension") : allDiscovery;
	const visible = results.filter(
		(entry) =>
			(view.domain === "all" || (view.domain === "other" ? !entry.pkg.category : entry.pkg.category === view.domain)) &&
			(view.kind === "all" || entry.pkg.kind === view.kind) &&
			(view.lineage === "all" ||
				entry.pkg.lineage?.kind === view.lineage ||
				entry.companions.some((ext) => ext.lineage?.kind === view.lineage)) &&
			matchesResult(entry, view.filter),
	);
	const ordered = groupResultsByDomain(visible).flatMap((group) => group.results);
	const selectedResult = ordered.find(
		(entry) => entry.pkg.ref === view.selected || entry.companions.some((ext) => ext.ref === view.selected),
	);
	let displayed = ordered.slice(0, view.limit);
	if (selectedResult && !displayed.includes(selectedResult)) {
		displayed = [selectedResult, ...ordered.slice(0, Math.max(0, view.limit - 1))];
	}
	const domainGroups = groupResultsByDomain(allDiscovery);
	const domains = [
		{ id: "all", label: "All domains", count: allDiscovery.length },
		...domainGroups.map((group) => ({ id: group.id, label: group.label, count: group.results.length })),
	];
	const presentKinds = ["skill", "plugin", "extension"].filter((k) => index.catalog.some((pkg) => pkg.kind === k));
	const kinds = [
		{ id: "all", label: "All kinds", count: allDiscovery.length },
		...presentKinds.map((k) => ({
			id: k,
			label: KIND_LABELS[k] ?? k,
			count: index.catalog.filter((pkg) => pkg.kind === k).length,
		})),
	];
	const presentLineages = HUB_LINEAGE_KINDS.filter((k) =>
		allDiscovery.some(
			(entry) => entry.pkg.lineage?.kind === k || entry.companions.some((ext) => ext.lineage?.kind === k),
		),
	);
	const lineages = [
		{ id: "all", label: "All provenance", count: allDiscovery.length },
		...presentLineages.map((k) => ({
			id: k,
			label: hubLineageLabel(k),
			count: allDiscovery.filter(
				(entry) => entry.pkg.lineage?.kind === k || entry.companions.some((ext) => ext.lineage?.kind === k),
			).length,
		})),
	];
	return {
		index,
		totalCatalog: allDiscovery.length,
		visible,
		displayedGroups: groupDisplayedResults(displayed),
		domains,
		kinds,
		lineages,
		installed: index.catalog.filter((pkg) => pkg.copies.length > 0).length,
		selectionHidden: !!view.selected && !selectedResult,
	};
}

export function installedCatalogView(
	copies: readonly HubCopy[],
	packages: readonly HubPack[],
	view: {
		scopeFilter: InstalledFilter;
		kind: string;
		filter: string;
		selected: string | null | undefined;
		limit: number;
	},
) {
	const index = buildCompanionIndex(packages);
	const sorted = [...copies].sort(
		(a, b) =>
			a.name.localeCompare(b.name) ||
			(KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) ||
			a.scope.localeCompare(b.scope),
	);
	const visible = sorted.filter(
		(copy) =>
			installedMatchesScope(copy, view.scopeFilter) &&
			(view.kind === "all" || copy.kind === view.kind) &&
			matchesCopy(copy, verifiedCatalogForCopy(copy, index), view.filter),
	);
	const selectedCopy = visible.find((copy) => copyKey(copy) === view.selected || copy.ref === view.selected);
	let displayed = visible.slice(0, view.limit);
	if (selectedCopy && !displayed.includes(selectedCopy)) {
		displayed = [selectedCopy, ...visible.slice(0, Math.max(0, view.limit - 1))];
	}
	const presentKinds = ["skill", "plugin", "extension"].filter((k) => copies.some((copy) => copy.kind === k));
	const kinds = [
		{ id: "all", label: "All kinds", count: copies.length },
		...presentKinds.map((k) => ({
			id: k,
			label: KIND_LABELS[k] ?? k,
			count: copies.filter((copy) => copy.kind === k).length,
		})),
	];
	return {
		index,
		visible,
		displayed,
		kinds,
		counts: {
			all: copies.length,
			user: copies.filter((copy) => copy.scope === "user").length,
			project: copies.filter((copy) => copy.scope === "project").length,
			issues: copies.filter((copy) => copy.state !== "loadable").length,
		},
		selectionHidden: !!view.selected && !selectedCopy,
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
