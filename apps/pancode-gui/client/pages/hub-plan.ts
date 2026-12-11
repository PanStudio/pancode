// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Pure projections and wording for the GUI hub catalog, domain grouping, shared lineage/discovery,
// installed copy inspection, bounded windowing, and reviewed lifecycle plans.

import type { Static } from "typebox";
import {
	buildHubDiscovery,
	type HubDiscoveryEntry,
	type HubDiscoveryIndex,
	hubCompanionNotes,
	hubLineageFacts,
	hubLineageSearchTerms,
	verifiedCatalogForCopy,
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

export { buildHubDiscovery, hubCompanionNotes, verifiedCatalogForCopy };

export type HubPack = Static<typeof HubInventory>["packages"][number];
export type HubCopy = Static<typeof HubInventory>["copies"][number];
export type Plan = Static<typeof HubPlan>;
export type PlanStep = Plan["steps"][number];
export type Applied = Static<typeof HubApplyResult>;
export type Outcome = Applied["outcomes"][number];
export type Operation = Plan["operation"];
export type Scope = "user" | "project";
export type InstalledFilter = "all" | "user" | "project" | "issues";
export type BrowseResult = HubDiscoveryEntry<HubPack>;
export type CompanionIndex = HubDiscoveryIndex<HubPack>;

export interface TerminalStep {
	label: string;
	command: string;
}

export interface PackageFact {
	label: string;
	value: string;
	code?: true;
	notes?: readonly string[];
}

export interface DomainGroup {
	id: HubDomain | "other";
	label: string;
	total: number;
	results: BrowseResult[];
}

export interface InstalledCopyEntry {
	copy: HubCopy;
	verified: HubPack | undefined;
	catalogAlternative: HubPack | undefined;
}

export const PACKAGE_KINDS = ["skill", "plugin"] as const;
export const TERMINAL_NOTE =
	"Extensions are reviewed and changed in the terminal, where their capability envelope is shown for approval. Run one of these, or open /hub in PanCode.";

const KIND_ORDER: Readonly<Record<string, number>> = { plugin: 0, skill: 1, extension: 2 };
const KIND_LABELS: Readonly<Record<string, string>> = { plugin: "Plugins", skill: "Skills", extension: "Extensions" };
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
export const originLabel = (origin: Record<string, unknown>): string => hubOriginLabel(origin as HubOriginShape);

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
	return pkg?.lineage ? { kind: pkg.lineage.kind, label: hubLineageLabel(pkg.lineage) } : null;
}

export function packageDetailFacts(pkg: HubPack, pairs: ReadonlyArray<{ ref: string; note: string }>): PackageFact[] {
	return [
		{ label: "Reference", value: pkg.ref, code: true },
		...(pkg.category ? [{ label: "Domain", value: hubDomainLabel(pkg.category) }] : []),
		...hubLineageFacts(pkg.lineage).map((fact) => ({ label: fact.label, value: fact.value })),
		...(pkg.tier ? [{ label: "Review tier", value: pkg.tier }] : []),
		...(pkg.publisher ? [{ label: "Publisher", value: pkg.publisher }] : []),
		...(pkg.license ? [{ label: "License", value: pkg.license }] : []),
		{ label: "Byte origin", value: originLabel(pkg.origin) },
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
	entry: InstalledCopyEntry,
	pairs: ReadonlyArray<{ ref: string; note: string }>,
): PackageFact[] {
	const { copy, verified, catalogAlternative } = entry;
	const origin = copy.origin as { path?: string; url?: string; catalog?: string; detail?: string };
	const sourceDetail = [origin.url ?? origin.path, origin.catalog, origin.detail].filter(Boolean).join(" · ");
	const integrity = copy.recordedDigest
		? copy.observedDigest
			? copy.observedDigest !== copy.recordedDigest
				? `recorded ${copy.recordedDigest.slice(0, 16)}…, observed ${copy.observedDigest.slice(0, 16)}… (content changed)`
				: copy.recordedDigest
			: `recorded ${copy.recordedDigest.slice(0, 16)}… (current bytes unverified)`
		: undefined;
	return [
		{ label: "Reference", value: copy.ref, code: true },
		{ label: "Scope", value: scopeCopy(copy.scope) },
		{ label: "State", value: copyState(copy.state).label },
		{ label: "Version", value: copy.version || "Unversioned" },
		{ label: "Trust", value: copy.trust },
		...(verified?.category ? [{ label: "Domain", value: hubDomainLabel(verified.category) }] : []),
		...hubLineageFacts(verified?.lineage).map((fact) => ({ label: fact.label, value: fact.value })),
		...(verified?.tier ? [{ label: "Review tier", value: verified.tier }] : []),
		{ label: "Byte origin", value: originLabel(copy.origin) },
		...(sourceDetail ? [{ label: "Source", value: sourceDetail, code: true as const }] : []),
		{ label: "Install root", value: copy.root, code: true },
		...(integrity ? [{ label: "Recorded digest", value: integrity, code: true as const }] : []),
		...(copy.installedAt ? [{ label: "Installed", value: copy.installedAt }] : []),
		...(copy.overriddenBy ? [{ label: "Overridden by", value: `${copy.overriddenBy} scope copy` }] : []),
		...(copy.update ? [{ label: "Update", value: `${copy.update.version} (${copy.update.reason})` }] : []),
		...(catalogAlternative
			? [
					{
						label: "Catalog alternative",
						value: `${catalogAlternative.ref}${catalogAlternative.version ? ` v${catalogAlternative.version}` : ""}${catalogAlternative.lineage ? ` (${hubLineageLabel(catalogAlternative.lineage)})` : ""} is a separate catalog offer; this copy did not come from it.`,
					},
				]
			: []),
		...pairs.map((pair) => ({ label: "Companion", value: pair.note })),
	];
}

export function copyTerminalSteps(copy: Pick<HubCopy, "ref" | "scope" | "state">): TerminalStep[] {
	return copyOperations(copy.state).map((operation) => ({
		label: `${verb(operation)} the ${copy.scope} copy`,
		command: `pancode hub ${operation} ${copy.ref} --${copy.scope}`,
	}));
}

export function terminalSteps(pkg: HubPack, workspace = true): TerminalStep[] {
	return [
		...pkg.copies.flatMap((copy) =>
			copyTerminalSteps({ ref: pkg.ref, scope: copy.scope as Scope, state: String(copy.state) }),
		),
		...missingScopes(pkg, workspace).map((scope) =>
			scope === "user"
				? { label: "Install for me", command: `pancode hub install ${pkg.ref}` }
				: { label: "Install in this project", command: `pancode hub install ${pkg.ref} --project` },
		),
	];
}

export function planStepFacts(step: PlanStep): PackageFact[] {
	const versions = step.versions;
	const versionValue =
		versions?.from && versions.to && versions.from !== versions.to
			? `${versions.from} → ${versions.to}`
			: (versions?.to ?? versions?.from);
	const sourceNotes = step.source
		? [
				step.source.sha256
					? `${step.source.staged ? "Staged and verified" : "Not fetched"} · sha256 ${step.source.sha256.slice(0, 16)}…${step.source.commit ? ` · commit ${step.source.commit.slice(0, 12)}` : ""}`
					: null,
				[
					step.source.publisher ? `publisher ${step.source.publisher}` : null,
					step.source.tier ? `tier ${step.source.tier}` : null,
					step.source.license ?? null,
				]
					.filter(Boolean)
					.join(" · ") || null,
			].filter((line): line is string => line !== null)
		: [];
	const depNotes = [
		step.dependencies.missing.length ? `Not installed: ${step.dependencies.missing.join(", ")}` : null,
		step.dependencies.inactive.length ? `Installed but inactive: ${step.dependencies.inactive.join(", ")}` : null,
	].filter((line): line is string => line !== null);
	const formatBreaks = (items: PlanStep["dependents"]["preexisting"]) =>
		items.map((item) => `${item.ref} (${item.scope}): ${item.missing.join(", ")}`).join("; ");
	return [
		...(versionValue ? [{ label: "Version", value: versionValue }] : []),
		{ label: "Writes to", value: step.destination, code: true },
		...(step.source
			? [
					{
						label: "Source",
						value: step.source.sourceUrl,
						code: true as const,
						...(sourceNotes.length ? { notes: sourceNotes } : {}),
					},
				]
			: []),
		...(step.content
			? [
					{
						label: "Provides",
						value: step.content.resources.length
							? step.content.resources.map((item) => `${item.kind} ${item.name}${item.valid ? "" : " (invalid)"}`).join(", ")
							: "No components",
						...(!step.content.valid ? { notes: ["The package did not validate."] } : {}),
					},
				]
			: []),
		...(step.requiredBy?.length ? [{ label: "Required by", value: step.requiredBy.join(", ") }] : []),
		...(step.dependencies.requires.length
			? [
					{
						label: "Requires",
						value: step.dependencies.requires.join(", "),
						...(depNotes.length ? { notes: depNotes } : {}),
					},
				]
			: []),
		...(step.dependents.preexisting.length
			? [{ label: "Already affected", value: formatBreaks(step.dependents.preexisting) }]
			: []),
		...(step.dependents.newlyBroken.length
			? [{ label: "Would break", value: formatBreaks(step.dependents.newlyBroken) }]
			: []),
		{ label: "Recovery", value: step.recovery },
	];
}

function packSearchText(pkg: HubPack): string {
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
		originLabel(pkg.origin),
		...(pkg.requires ?? []),
		...pkg.copies.map((copy) => `${String(copy.scope)} ${String(copy.state)}`),
		...(pkg.provides ?? []).map((item) => `${String(item.kind)} ${String(item.name)}`),
	].join(" ");
}

function matchesCopy(entry: InstalledCopyEntry, query: string): boolean {
	const needle = query.trim().toLocaleLowerCase("en-US");
	if (!needle) return true;
	const { copy, verified } = entry;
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
		originLabel(copy.origin),
		copy.recordedDigest ?? "",
		...copy.diagnostics,
		...(verified?.category ? [verified.category, hubDomainLabel(verified.category)] : []),
		...hubLineageSearchTerms(verified?.lineage),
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
		if (rows.length > 0) groups.push({ id: domain, label: hubDomainLabel(domain), total: rows.length, results: rows });
	}
	const other = sortResults(results.filter((entry) => !entry.pkg.category));
	if (other.length > 0) groups.push({ id: "other", label: "Other", total: other.length, results: other });
	return groups;
}

/** Re-group a bounded window using Map insertion order while keeping each domain's full filtered total. */
function groupDisplayedResults(
	displayed: readonly BrowseResult[],
	totals: ReadonlyMap<HubDomain | "other", number>,
): DomainGroup[] {
	const byDomain = new Map<HubDomain | "other", BrowseResult[]>();
	for (const entry of displayed) {
		const id: HubDomain | "other" = entry.pkg.category ?? "other";
		const bucket = byDomain.get(id);
		if (bucket) bucket.push(entry);
		else byDomain.set(id, [entry]);
	}
	return [...byDomain.entries()].map(([id, results]) => ({
		id,
		label: id === "other" ? "Other" : hubDomainLabel(id),
		total: totals.get(id) ?? results.length,
		results,
	}));
}

function windowPinned<T>(items: readonly T[], limit: number, matchSelected: (item: T) => boolean) {
	const selectedItem = items.find(matchSelected);
	let displayed = items.slice(0, limit);
	if (selectedItem && !displayed.includes(selectedItem)) {
		displayed = [selectedItem, ...items.slice(0, Math.max(0, limit - 1))];
	}
	return { displayed, selectedItem };
}

function buildKindFacets(items: ReadonlyArray<{ kind: string }>, totalAll: number) {
	return [
		{ id: "all", label: "All kinds", count: totalAll },
		...["skill", "plugin", "extension"].flatMap((k) => {
			const count = items.filter((item) => item.kind === k).length;
			return count > 0 ? [{ id: k, label: KIND_LABELS[k] ?? k, count }] : [];
		}),
	];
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
	prebuilt?: CompanionIndex,
) {
	const index = prebuilt ?? buildHubDiscovery(packages);
	const allDiscovery = index.allResults;
	const results = view.kind === "extension" ? index.extensionResults : allDiscovery;
	const needle = view.filter.trim().toLocaleLowerCase("en-US");
	const visible = results.filter(
		(entry) =>
			(view.domain === "all" || (view.domain === "other" ? !entry.pkg.category : entry.pkg.category === view.domain)) &&
			(view.kind === "all" || entry.pkg.kind === view.kind) &&
			(view.lineage === "all" ||
				entry.pkg.lineage?.kind === view.lineage ||
				entry.companions.some((ext) => ext.lineage?.kind === view.lineage)) &&
			(!needle ||
				[packSearchText(entry.pkg), ...entry.companions.map(packSearchText)]
					.join(" ")
					.toLocaleLowerCase("en-US")
					.includes(needle)),
	);
	const filteredGroups = groupResultsByDomain(visible);
	const totals = new Map(filteredGroups.map((group) => [group.id, group.total] as const));
	const ordered = filteredGroups.flatMap((group) => group.results);
	const { displayed, selectedItem } = windowPinned(
		ordered,
		view.limit,
		(entry) => entry.pkg.ref === view.selected || entry.companions.some((ext) => ext.ref === view.selected),
	);
	const domains = [
		{ id: "all", label: "All domains", count: allDiscovery.length },
		...groupResultsByDomain(allDiscovery).map((group) => ({ id: group.id, label: group.label, count: group.total })),
	];
	const lineages = [
		{ id: "all", label: "All provenance", count: allDiscovery.length },
		...HUB_LINEAGE_KINDS.flatMap((k) => {
			const count = allDiscovery.filter(
				(entry) => entry.pkg.lineage?.kind === k || entry.companions.some((ext) => ext.lineage?.kind === k),
			).length;
			return count > 0 ? [{ id: k, label: hubLineageLabel(k), count }] : [];
		}),
	];
	return {
		index,
		totalCatalog: allDiscovery.length,
		visible,
		displayedGroups: groupDisplayedResults(displayed, totals),
		domains,
		kinds: buildKindFacets(index.catalog, allDiscovery.length),
		lineages,
		installed: index.catalog.filter((pkg) => pkg.copies.length > 0).length,
		selectionHidden: !!view.selected && !selectedItem,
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
	prebuilt?: CompanionIndex,
) {
	const index = prebuilt ?? buildHubDiscovery(packages);
	const entries: InstalledCopyEntry[] = [...copies]
		.sort(
			(a, b) =>
				a.name.localeCompare(b.name) ||
				(KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9) ||
				a.scope.localeCompare(b.scope),
		)
		.map((copy) => {
			const verified = verifiedCatalogForCopy(copy, index.catalogByRef);
			return { copy, verified, catalogAlternative: verified ? undefined : index.catalogByRef.get(copy.ref) };
		});
	const visible = entries.filter((entry) => {
		const { copy } = entry;
		if (view.scopeFilter === "user" || view.scopeFilter === "project") {
			if (copy.scope !== view.scopeFilter) return false;
		} else if (view.scopeFilter === "issues" && copy.state === "loadable") {
			return false;
		}
		return (view.kind === "all" || copy.kind === view.kind) && matchesCopy(entry, view.filter);
	});
	const { displayed, selectedItem } = windowPinned(
		visible,
		view.limit,
		({ copy }) => copyKey(copy) === view.selected || copy.ref === view.selected,
	);
	return {
		index,
		visible,
		displayed,
		kinds: buildKindFacets(copies, copies.length),
		counts: {
			all: copies.length,
			user: copies.filter((copy) => copy.scope === "user").length,
			project: copies.filter((copy) => copy.scope === "project").length,
			issues: copies.filter((copy) => copy.state !== "loadable").length,
		},
		selectionHidden: !!view.selected && !selectedItem,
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
