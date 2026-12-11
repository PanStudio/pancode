// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The hub browser's projection: one inventory read becomes the rows, the
 * status line and the detail panes the operator sees across two views:
 * domain-first Browse (installable packages) and Installed (installed copies
 * and usable components).
 */

import { readLifecycleReceipts } from "../../core/hub-receipts.js";
import { type PickerDetail, tierPolicy, tierRevision } from "../../core/presentation-tier.js";
import {
	buildHubDiscovery,
	type HubDiscoveryIndex,
	hubLineageFacts,
	hubLineageSearchTerms,
	verifiedCatalogForCopy,
} from "../../core/views/hub-lineage.js";
import {
	HUB_DOMAINS,
	HUB_ENTRY_KINDS,
	hubCopyStateWords,
	hubDomainLabel,
	hubLineageLabel,
	hubOriginLabel,
} from "../../core/views/hub-words.js";
import {
	describeHubPair,
	type HubCategory,
	type HubComponent,
	type HubComponentKind,
	type HubCopy,
	type HubCopyInspection,
	type HubCopyUpdate,
	type HubDomain,
	type HubEntryKind,
	type HubInventory,
	type HubLineage,
	type HubLineageKind,
	type HubOrigin,
	type HubPackRecord,
	type HubPairs,
} from "../../domains/hub/index.js";
import type { PluginScope } from "../../domains/plugins/types.js";
import { wrapTextWithAnsi } from "../../engine/tui.js";
import { sanitizeCallTargetText, sanitizeMultilineDisplayText } from "../../lib/call-target/call-target.js";
import { displaySafe } from "../display-safe.js";
import {
	chip,
	chipRows,
	dotSep,
	type Fact,
	factRows,
	fitUnits,
	GLYPH,
	keyCap,
	type PancodeTheme,
	pancodeTheme,
	type StatusKind,
	sectionRule,
	statusChip,
	statusSeverity,
	titleRow,
} from "../theme/index.js";
import { skinEpoch } from "../theme/tokens.js";
import { refWords } from "./hub-words.js";
import { type ListOverlayItem, markdownRows } from "./list-overlay-model.js";

/** Browse lists installable packages by domain; Installed lists copies on disk and usable components. */
export type HubMode = "browse" | "installed";

export interface HubView {
	mode: HubMode;
	scope: PluginScope;
	/** Optional direct selector: installable kind (`skill`, `plugin`, `extension`) or component kind. */
	selector?: HubCategory | undefined;
	/** Optional primary browse domain filter (Browse view). */
	domain?: HubDomain | undefined;
	/** Optional editorial provenance filter (Browse view). */
	lineage?: HubLineageKind | undefined;
	/** Set while drilled into one package's members. */
	member?: { ref: string; scope?: PluginScope } | undefined;
}

/** What one row is, so an action never has to re-parse a row id it printed. */
export type HubRowSubject =
	| { kind: "package"; record: HubPackRecord; companions?: readonly HubPackRecord[] }
	| { kind: "copy"; copy: HubCopy }
	| { kind: "component"; resource: HubComponent }
	| { kind: "member"; owner: HubCopy; member: HubCopyInspection["resources"][number] }
	| { kind: "notice"; message: string };

const HUB_GROUP_INSTALLED = "Installed packages";
const HUB_GROUP_MEMBERS = "Members";
const HUB_GROUP_OTHER_DOMAIN = "Other";
const HUB_GROUP_NOTICES = "Notices";

const COMPONENT_GROUPS: Readonly<Record<HubComponentKind, string>> = {
	skill: "Skills",
	agent: "Agents",
	prompt: "Prompts",
	playbook: "Playbooks",
};

const SELECTOR_LABELS: Readonly<Record<HubCategory, string>> = {
	skill: "skills",
	plugin: "plugins",
	extension: "extensions",
	agent: "agents",
	prompt: "prompts",
	playbook: "playbooks",
};

const KIND_ORDER: Readonly<Record<HubEntryKind, number>> = { plugin: 0, skill: 1, extension: 2 };
const FACT_OPTIONS = { labelRole: "fieldName" as const, stack: "never" as const };
const safe = sanitizeCallTargetText;
const FACT_JOIN = ` ${GLYPH.sep} `;

interface DetailRows {
	head: string[];
	rest: string[];
}

const isEntryKind = (value: HubCategory): value is HubEntryKind =>
	(HUB_ENTRY_KINDS as readonly string[]).includes(value);
const copyStateWords = (state: string): string => safe(hubCopyStateWords(state));
const copyPhrase = (scope: string, state: string): string => `${scope}: ${copyStateWords(state)}`;
const copyStateStatus = (state: string): StatusKind =>
	state === "loadable" ? "ok" : state === "disabled" ? "warning" : state === "shadowed" ? "cancelled" : "error";
const availabilityStatus = (availability: HubComponent["availability"]): StatusKind =>
	availability === "available"
		? "ok"
		: availability === "untrusted"
			? "warning"
			: availability === "shadowed"
				? "cancelled"
				: "error";

function hubOriginDetail(origin: HubOrigin): string | undefined {
	if (origin.kind === "bundled") return origin.catalog;
	if (origin.kind === "remote") return [origin.url, origin.catalog].filter(Boolean).join(FACT_JOIN);
	if (origin.kind === "local") return [origin.path, origin.catalog].filter(Boolean).join(FACT_JOIN);
	if (origin.kind === "imported") return [origin.path, origin.marketplace].filter(Boolean).join(FACT_JOIN);
	return origin.kind === "core" ? "src/domains/agents" : origin.detail;
}

const FORMAT_LABELS: Readonly<Record<string, string>> = {
	"claude-code": "Claude Code format",
	codex: "Codex format",
	portable: "Portable plugin format",
	"agent-skill": "Bare Agent Skills directory",
};
const hubFormatLabel = (format: string | undefined): string => (format && FORMAT_LABELS[format]) || "Format unknown";

function lineageChip(theme: PancodeTheme, lineage: HubLineage | undefined, prefix = ""): string | null {
	if (!lineage) return null;
	const label = prefix ? `${prefix}: ${hubLineageLabel(lineage)}` : hubLineageLabel(lineage);
	return chip(theme, label, lineage.kind === "curated" || lineage.kind === "synthesized" ? "info" : "muted");
}

function lineageFacts(lineage: HubLineage | undefined, detailed: boolean): Fact[] {
	return hubLineageFacts(lineage, { compact: !detailed, join: FACT_JOIN }).map((item) => ({
		label: item.label,
		value: safe(item.value),
		...(item.secondary ? { tone: "muted" as const } : {}),
	}));
}

/** Persistent status row: active view, filters, scope, notices, and shortcut caps. */
export function hubStatusLine(
	view: HubView,
	counts: { rows: number; notices: number; truncated: boolean },
	width: number,
): string {
	const theme = pancodeTheme();
	const mode = view.mode === "browse" ? "Browse" : "Installed";
	const scope = view.scope === "user" ? "User" : "Project";
	const unit = view.member ? "member" : view.mode === "browse" ? "package" : "entry";
	const total = `${counts.rows} ${counts.rows === 1 ? unit : unit === "entry" ? "entries" : `${unit}s`}`;
	const wide = width >= 96;
	const keyed = width >= 48;
	const notices =
		counts.notices > 0
			? `${keyCap(theme, "n")} ${theme.fg("warning", `${counts.notices} ${counts.notices === 1 ? "notice" : "notices"}`)}`
			: wide
				? null
				: `${keyCap(theme, "n")} ${theme.fg("annotation", "notices")}`;
	const activeFilters = [
		view.mode === "browse" && view.domain ? hubDomainLabel(view.domain) : null,
		view.selector ? SELECTOR_LABELS[view.selector] : null,
		view.mode === "browse" && view.lineage ? hubLineageLabel(view.lineage) : null,
	].filter((part): part is string => part !== null);
	const filterChip = activeFilters.length > 0 ? chip(theme, activeFilters.join(FACT_JOIN), "info") : null;
	const otherMode = view.mode === "browse" ? "Installed" : "Browse";
	const otherScope = view.scope === "user" ? "Project" : "User";
	const parts = keyed
		? [
				wide ? `${theme.fg("fieldValue", `${mode}:`)} ${theme.fg("annotation", total)}` : theme.fg("fieldValue", mode),
				filterChip,
				`${keyCap(theme, "b")} ${theme.fg("annotation", otherMode)}`,
				wide ? `${theme.fg("annotation", "Scope")} ${theme.fg("fieldValue", scope)}` : theme.fg("fieldValue", scope),
				notices,
				`${keyCap(theme, "s")} ${theme.fg("annotation", otherScope)}`,
				view.mode === "browse" ? `${keyCap(theme, "d")} ${theme.fg("annotation", "domain")}` : null,
				`${keyCap(theme, "f")} ${theme.fg("annotation", "filter")}`,
				view.mode === "browse" && wide ? `${keyCap(theme, "l")} ${theme.fg("annotation", "provenance")}` : null,
				wide ? null : theme.fg("annotation", total),
				counts.truncated ? statusChip(theme, "warning", wide ? "incomplete results" : "incomplete") : null,
				view.member && wide
					? theme.fg(
							"annotation",
							`members of ${safe(view.member.ref)}${view.member.scope ? ` (${view.member.scope})` : ""}`,
						)
					: null,
			]
		: [
				theme.fg("fieldValue", mode),
				filterChip,
				theme.fg("fieldValue", scope),
				notices,
				theme.fg("annotation", total),
				counts.truncated ? statusChip(theme, "warning", "incomplete") : null,
			];
	return fitUnits(
		theme,
		"",
		parts.filter((part): part is string => part !== null && part.length > 0),
		width,
	);
}

function hubUpdateLabel(update: HubCopyUpdate): string {
	if (update.reason === "newer-version") return `update ${update.version} available`;
	if (update.reason === "behind-bundled") return `bundled ${update.version} is newer`;
	return "changed content available";
}

/** The composer text a `use` on this component writes, or null when its use is another surface. */
export function hubUseInvocation(kind: HubComponentKind, name: string): string | null {
	if (kind === "skill") return `/skill ${name} `;
	if (kind === "agent") return `/run ${name} `;
	if (kind === "prompt") return `/${name} `;
	return null;
}

/** Which keys this row offers, and why the others are absent. */
export interface HubRowActions {
	install: boolean;
	remove: boolean;
	enable: boolean;
	update: boolean;
	use: boolean;
	open: boolean;
	/** Companion extension ref paired under this Browse discovery result, reviewed separately via `c`. */
	companion?: string | undefined;
	reasons: string[];
}

export function hubRowActions(subject: HubRowSubject, view: HubView): HubRowActions {
	const none: HubRowActions = {
		install: false,
		remove: false,
		enable: false,
		update: false,
		use: false,
		open: false,
		reasons: [],
	};
	if (subject.kind === "notice") return none;
	if (subject.kind === "package") {
		const here = subject.record.copies.find((copy) => copy.scope === view.scope);
		const delisted = subject.record.catalogOrigin === "installed";
		const reasons: string[] = [];
		if (subject.record.refusal) reasons.push(subject.record.refusal);
		if (!here)
			reasons.push(
				delisted
					? "This installed copy has no catalog offer; manage it from Installed."
					: `Not in ${view.scope} scope yet, so there is nothing to update or remove; s switches scope.`,
			);
		// Offer the single-key companion shortcut only when there is one unambiguous partner extension.
		const companion = subject.companions?.length === 1 ? subject.companions[0]?.ref : undefined;
		return {
			install: !here && !subject.record.refusal && !delisted,
			remove: !!here,
			enable: !!here,
			update: !!here,
			use: false,
			open: subject.record.copies.length > 0,
			...(companion ? { companion } : {}),
			reasons,
		};
	}
	if (subject.kind === "copy") {
		const selected = subject.copy.scope === view.scope;
		const reasons: string[] = [];
		if (!selected)
			reasons.push(
				`This copy is ${subject.copy.scope} scope and actions select ${view.scope}. Press s to select ${subject.copy.scope}.`,
			);
		return {
			install: false,
			remove: selected,
			enable: selected,
			update: selected,
			use: false,
			open: true,
			reasons,
		};
	}
	if (subject.kind === "member") {
		const selected = subject.owner.scope === view.scope;
		const reasons = [
			`Actions here identify the whole owner, the ${refWords(subject.owner.ref)}, in ${view.scope} scope.`,
		];
		if (!selected) reasons.push(`The inspected copy is ${subject.owner.scope}; press s to select it.`);
		if (!subject.member.valid) reasons.push("This member did not validate, so it has no use action.");
		return {
			install: false,
			remove: selected,
			enable: selected,
			update: selected,
			use: false,
			open: false,
			reasons,
		};
	}
	const resource = subject.resource;
	const owner = resource.owner;
	const usable = resource.availability === "available";
	const reasons: string[] = [];
	if (!usable) reasons.push(resource.reason ?? `This component is ${resource.availability} and cannot be used.`);
	if (!owner)
		reasons.push(
			resource.source.class === "core"
				? "Built-in components ship with PanCode and have no package to install, update or remove."
				: "This file was found directly in a resource root, not installed as a package, so package lifecycle does not apply.",
		);
	const selected = owner?.scope === view.scope;
	if (owner && !selected)
		reasons.push(`Owned by the ${refWords(owner.ref)} in ${owner.scope} scope; press s to select it.`);
	return {
		install: false,
		remove: !!owner && selected,
		enable: !!owner && selected,
		update: !!owner && selected,
		use: usable,
		open: false,
		reasons,
	};
}

function worstFirst(chips: ReadonlyArray<readonly [StatusKind, string] | undefined>): Array<() => string> {
	return chips
		.filter((entry): entry is readonly [StatusKind, string] => entry !== undefined)
		.sort((a, b) => statusSeverity(a[0]) - statusSeverity(b[0]))
		.map(
			([kind, text]) =>
				() =>
					statusChip(pancodeTheme(), kind, text),
		);
}

function pairFacts(subject: { kind: HubEntryKind; name: string; ref: string }, pairs: HubPairs | undefined): Fact[] {
	return (pairs?.get(subject.ref as `${HubEntryKind}:${string}`) ?? []).map((pair) => ({
		label: pair.role === "extension" ? "Extension" : "Plugin",
		value: safe(describeHubPair(subject, pair)),
	}));
}

function lastReceiptFact(id: string, scope: string, kind: string): Fact[] {
	const receipt = readLifecycleReceipts(id, scope, kind).at(-1);
	return receipt
		? [
				{
					label: "Last lifecycle",
					value: safe(
						`${receipt.operation} ${receipt.at} by ${receipt.actor}; ${receipt.id}@${receipt.version ?? "unversioned"}; digest ${receipt.contentDigest ?? "unavailable"}; operation ${receipt.operationId}`,
					),
					tone: "muted",
				},
			]
		: [];
}

function actionKeyChips(theme: PancodeTheme, actions: HubRowActions): string[] {
	const entry = (key: string, verb: string): string => `${keyCap(theme, key)} ${theme.fg("menuDescription", verb)}`;
	const reviews: Array<[string, string]> = [
		...(actions.install ? [["i", "install"] as [string, string]] : []),
		...(actions.enable ? [["e", "enable/disable"] as [string, string]] : []),
		...(actions.update ? [["u", "update"] as [string, string]] : []),
		...(actions.remove ? [["x", "remove"] as [string, string]] : []),
	];
	const reviewChips =
		reviews.length === 1
			? reviews.map(([key, verb]) => entry(key, `review ${verb}`))
			: reviews.map(([key, verb], index) =>
					index === 0 ? `${theme.fg("annotation", "review:")} ${entry(key, verb)}` : entry(key, verb),
				);
	return [
		...(actions.use ? [entry("v", "use")] : []),
		...(actions.open ? [entry("Enter", "members")] : []),
		...reviewChips,
		...(actions.companion ? [entry("c", `extension ${actions.companion}`)] : []),
	];
}

function noteRows(theme: PancodeTheme, reasons: ReadonlyArray<string>, width: number): string[] {
	return reasons.flatMap((reason) => wrapTextWithAnsi(theme.fg("annotation", safe(reason)), Math.max(1, width)));
}

function proseRows(text: string | undefined, width: number): string[] {
	if (!text) return [];
	return ["", ...markdownRows(sanitizeMultilineDisplayText(text).text, width)];
}

interface HubLookup {
	copy(ref: string, scope: PluginScope): HubCopy | undefined;
	components(ref: string, scope: PluginScope): HubComponent[];
	copyScopes(ref: string): PluginScope[];
	requires(ref: string): readonly string[];
	version(ref: string, scope: PluginScope): string | undefined;
}

function lookupOf(inventory: () => HubInventory): HubLookup {
	return {
		copy: (ref, scope) => inventory().copies.find((item) => item.ref === ref && item.scope === scope),
		components: (ref, scope) =>
			inventory().resources.filter((resource) => resource.owner?.ref === ref && resource.owner.scope === scope),
		copyScopes: (ref) => inventory().copies.flatMap((copy) => (copy.ref === ref ? [copy.scope] : [])),
		requires: (ref) => inventory().packages.find((record) => record.ref === ref)?.requires ?? [],
		version: (ref, scope) => inventory().copies.find((copy) => copy.ref === ref && copy.scope === scope)?.version,
	};
}

const warningRows = (theme: PancodeTheme, warnings: ReadonlyArray<string>, width: number): string[] =>
	warnings.flatMap((warning) => wrapTextWithAnsi(theme.fg("warning", safe(warning)), Math.max(1, width)));

const warningFacts = (warnings: ReadonlyArray<string>): Fact[] =>
	warnings.map((warning) => ({ label: "Warning", value: safe(warning), tone: "warning" as const }));

function statusRows(
	theme: PancodeTheme,
	name: string,
	chips: ReadonlyArray<string | null | undefined>,
	actions: HubRowActions,
	warnings: ReadonlyArray<string>,
	width: number,
): DetailRows {
	const units = [
		theme.style("fieldValue", name, { bold: true }),
		...chips.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
		...actionKeyChips(theme, actions),
	];
	return { head: [fitUnits(theme, "", units, width), ...warningRows(theme, warnings, width)], rest: [] };
}

function componentSection(
	theme: PancodeTheme,
	items: ReadonlyArray<{ kind: string; name: string; note?: string | undefined }>,
	source: string,
	width: number,
): string[] {
	if (items.length === 0) return [];
	const byKind = new Map<string, string[]>();
	for (const item of items)
		byKind.set(item.kind, [...(byKind.get(item.kind) ?? []), item.note ? `${item.name} (${item.note})` : item.name]);
	return [
		"",
		sectionRule(theme, width, "Provides", { meta: `${items.length} ${source}` }),
		...factRows(
			theme,
			[...byKind].map(([kind, names]) => ({ label: kind, value: names.map(safe).join(", ") })),
			width,
			FACT_OPTIONS,
		),
	];
}

function requirementSection(
	theme: PancodeTheme,
	requires: ReadonlyArray<string>,
	lookup: HubLookup,
	width: number,
): string[] {
	if (requires.length === 0) return [];
	return [
		"",
		sectionRule(theme, width, "Requirements", { meta: String(requires.length) }),
		...factRows(
			theme,
			requires.map((ref) => {
				const scopes = lookup.copyScopes(ref);
				return {
					label: safe(ref),
					value:
						scopes.length > 0
							? statusChip(theme, "ok", `installed (${scopes.join(", ")})`)
							: statusChip(theme, "warning", "not installed"),
				};
			}),
			width,
			FACT_OPTIONS,
		),
	];
}

function sourceWords(source: HubComponent["source"]): string {
	if (source.class === "core") return "core (built-in)";
	const id = source.id === source.class ? "" : ` (${safe(source.id)})`;
	const scope = source.scope === source.class ? "" : `, ${source.scope} scope`;
	return `${source.class}${id}${scope}`;
}

function loadedEntry(resource: HubComponent): { kind: string; name: string; note?: string } {
	return {
		kind: resource.kind,
		name: resource.name,
		...(resource.availability === "available" ? {} : { note: resource.availability }),
	};
}

function companionSection(
	theme: PancodeTheme,
	companions: ReadonlyArray<HubPackRecord>,
	view: HubView,
	width: number,
): string[] {
	if (companions.length === 0) return [];
	const single = companions.length === 1;
	const rows: string[] = [];
	for (const ext of companions) {
		const here = ext.copies.find((copy) => copy.scope === view.scope);
		const installedText =
			ext.copies.length === 0 ? "not installed" : ext.copies.map((copy) => copyPhrase(copy.scope, copy.state)).join(", ");
		const action = single
			? here
				? `Press c to manage ${safe(ext.ref)} in ${view.scope} scope (or /hub extensions).`
				: `Optional executable extension; installing this plugin never installs it. Press c to review ${safe(ext.ref)} separately.`
			: here
				? `Installed in ${view.scope} scope; run /hub inspect ${safe(ext.ref)} or open /hub extensions to manage it separately.`
				: `Optional executable extension; installing this plugin never installs it. Run /hub install ${safe(ext.ref)} or open /hub extensions.`;
		const facts: Fact[] = [
			{ label: "Ref", value: safe(ext.ref) },
			...(ext.version ? [{ label: "Version", value: safe(ext.version) }] : []),
			...lineageFacts(ext.lineage, false),
			...(ext.sha256 ? [{ label: "Digest", value: ext.sha256.slice(0, 12), tone: "muted" as const }] : []),
			{ label: "Installed", value: installedText },
			{ label: "Action", value: action, tone: "info" },
		];
		rows.push(
			"",
			sectionRule(theme, width, "Optional extension", { meta: safe(ext.ref) }),
			...proseRows(ext.description, width),
			"",
			...factRows(theme, facts, width, FACT_OPTIONS),
		);
	}
	return rows;
}

function copyMatchesCatalogOffer(
	copy: HubCopy | undefined,
	record: HubPackRecord,
	catalogByRef: ReadonlyMap<string, HubPackRecord>,
): boolean {
	if (!copy) return false;
	if (verifiedCatalogForCopy(copy, catalogByRef) !== undefined) return true;
	return (
		!record.lineage &&
		Boolean(record.sha256 && copy.recordedDigest === record.sha256 && copy.observedDigest === record.sha256)
	);
}

function packageDetail(
	record: HubPackRecord,
	companions: ReadonlyArray<HubPackRecord>,
	view: HubView,
	actions: HubRowActions,
	pairs: HubPairs | undefined,
	lookup: HubLookup,
	catalogByRef: ReadonlyMap<string, HubPackRecord>,
	pick: PickerDetail,
	width: number,
): DetailRows {
	const theme = pancodeTheme();
	const hints = record.provides ?? [];
	const here = record.copies.find((copy) => copy.scope === view.scope);
	const hereCopy = here ? lookup.copy(record.ref, here.scope) : undefined;
	const hereMatches = copyMatchesCatalogOffer(hereCopy, record, catalogByRef);
	const status = [
		here
			? hereMatches
				? statusChip(theme, copyStateStatus(here.state), `installed in ${here.scope} scope, ${copyStateWords(here.state)}`)
				: statusChip(
						theme,
						"warning",
						`different copy in ${here.scope} scope (${copyStateWords(here.state)}, ${hubOriginLabel(hereCopy?.origin ?? {})}${hereCopy?.version ? ` v${safe(hereCopy.version)}` : ""})`,
					)
			: chip(theme, `not installed in ${view.scope} scope`, "muted", GLYPH.phaseWaiting),
		lineageChip(theme, record.lineage, here && !hereMatches ? "catalog offer" : ""),
		...companions.map((ext) => chip(theme, `optional ${safe(ext.ref)}`, "info")),
		hereMatches && here?.update ? statusChip(theme, "warning", hubUpdateLabel(here.update)) : null,
		record.refusal ? statusChip(theme, "error", "cannot be installed") : null,
		record.requires?.length ? chip(theme, `needs ${record.requires.map(refWords).join(", ")}`, "warning") : null,
		record.copies.length > 0 && !here
			? chip(theme, record.copies.map((copy) => copyPhrase(copy.scope, copy.state)).join(", "), "muted")
			: null,
	];
	if (pick === "status")
		return statusRows(theme, safe(record.name), status, actions, record.refusal ? [record.refusal] : [], width);
	const loaded = here ? lookup.components(record.ref, here.scope) : [];
	const contents =
		loaded.length > 0
			? `${loaded.length} loaded ${loaded.length === 1 ? "component" : "components"}`
			: hints.length > 0
				? `${hints.length} catalog ${hints.length === 1 ? "hint" : "hints"}`
				: record.provides === undefined && record.copies.length === 0
					? "unknown until this package is inspected or installed"
					: "none listed";
	const copies: Fact = {
		label: "Installed copies",
		value:
			record.copies.length === 0
				? "none"
				: record.copies
						.map((copy) => {
							const actual = lookup.copy(record.ref, copy.scope);
							const matches = copyMatchesCatalogOffer(actual, record, catalogByRef);
							const extra =
								!matches && actual
									? `, different source: ${hubOriginLabel(actual.origin)}${actual.version ? ` v${safe(actual.version)}` : ""}`
									: copy.update
										? `, ${hubUpdateLabel(copy.update)}`
										: "";
							return `${copy.scope} (${copyStateWords(copy.state)}${extra})`;
						})
						.join(", "),
	};
	const head = [
		titleRow(theme, safe(record.name), width, {
			meta:
				hereMatches && here?.version
					? `v${safe(here.version)} installed${here.update && record.version ? `, v${safe(record.version)} available` : ""}`
					: record.version
						? `v${safe(record.version)} ${GLYPH.sep} ${record.kind}`
						: record.kind,
		}),
		...chipRows(theme, status, width),
		...chipRows(theme, actionKeyChips(theme, actions), width),
		...noteRows(theme, actions.reasons, width),
	];
	const origin: Fact = { label: "Origin", value: hubOriginLabel(record.origin) };
	const domainFact: Fact[] = record.category ? [{ label: "Domain", value: hubDomainLabel(record.category) }] : [];
	const contentsFact: Fact = { label: "Contents", value: contents };
	if (pick === "facts")
		return {
			head,
			rest: [
				...proseRows(record.description, width),
				"",
				...factRows(
					theme,
					[
						{ label: "Ref", value: safe(record.ref) },
						...domainFact,
						...lineageFacts(record.lineage, false),
						origin,
						copies,
						contentsFact,
						...(companions.length === 0 ? pairFacts(record, pairs) : []),
					],
					width,
					FACT_OPTIONS,
				),
				...companionSection(theme, companions, view, width),
			],
		};
	const facts: Fact[] = [
		{ label: "Ref", value: safe(record.ref) },
		{ label: "Kind", value: record.kind },
		...domainFact,
		...lineageFacts(record.lineage, true),
		...(record.tier ? [{ label: "Review tier", value: safe(record.tier) }] : []),
		...(record.publisher ? [{ label: "Publisher", value: safe(record.publisher) }] : []),
		...(record.license ? [{ label: "License", value: safe(record.license), tone: "muted" as const }] : []),
		origin,
	];
	const detail = hubOriginDetail(record.origin);
	if (detail) facts.push({ label: "Source", value: safe(detail) });
	facts.push({ label: "Format", value: hubFormatLabel(record.format) });
	if (record.version) facts.push({ label: "Version", value: safe(record.version) });
	if (record.sha256) facts.push({ label: "Recorded digest", value: record.sha256.slice(0, 12), tone: "muted" });
	if (record.verbs?.length)
		facts.push({ label: "CLI verbs", value: record.verbs.map((verb) => `pancode ${safe(verb)}`).join(", ") });
	facts.push(copies, contentsFact, { label: "Selected scope", value: view.scope });
	if (!record.requires?.length) facts.push({ label: "Requires", value: "none" });
	if (companions.length === 0) facts.push(...pairFacts(record, pairs));
	facts.push(...lastReceiptFact(record.name, view.scope, record.kind));
	return {
		head,
		rest: [
			...proseRows(record.description, width),
			"",
			...factRows(theme, facts, width, FACT_OPTIONS),
			...companionSection(theme, companions, view, width),
			...(loaded.length > 0
				? componentSection(theme, loaded.map(loadedEntry), "loaded", width)
				: componentSection(theme, hints, hints.length === 1 ? "catalog hint" : "catalog hints", width)),
			...requirementSection(theme, record.requires ?? [], lookup, width),
		],
	};
}

function copyWarnings(copy: HubCopy): string[] {
	return [
		...(copy.overriddenBy ? [`Overridden by the ${copy.overriddenBy} copy.`] : []),
		...(copy.recordedDigest && copy.observedDigest && copy.observedDigest !== copy.recordedDigest
			? [
					`Content changed since install: recorded ${copy.recordedDigest.slice(0, 12)}, observed ${copy.observedDigest.slice(0, 12)}.`,
				]
			: []),
		...copy.diagnostics,
	];
}

function copyDetail(
	copy: HubCopy,
	verifiedCatalog: HubPackRecord | undefined,
	catalogAlternative: HubPackRecord | undefined,
	view: HubView,
	actions: HubRowActions,
	pairs: HubPairs | undefined,
	lookup: HubLookup,
	pick: PickerDetail,
	width: number,
): DetailRows {
	const theme = pancodeTheme();
	const flag = (name: string, on: boolean): string => statusChip(theme, on ? "ok" : "error", name);
	const flags: Array<[string, boolean]> = [
		["enabled", copy.enabled],
		["valid", copy.valid],
		["compatible", copy.compatible],
		["effective", copy.effective],
	];
	const state = [
		statusChip(theme, copyStateStatus(copy.state), copyPhrase(copy.scope, copy.state)),
		lineageChip(theme, verifiedCatalog?.lineage),
		copy.update ? statusChip(theme, "warning", hubUpdateLabel(copy.update)) : null,
		copy.trust === "foreign" ? statusChip(theme, "warning", "foreign") : null,
	];
	const warnings = copyWarnings(copy);
	if (pick === "status")
		return statusRows(
			theme,
			safe(copy.name),
			[...state, ...flags.flatMap(([name, on]) => (on ? [] : [flag(name, false)]))],
			actions,
			warnings,
			width,
		);
	const head = [
		titleRow(theme, safe(copy.name), width, {
			meta: `${copy.scope} ${copy.kind}${copy.version ? `${FACT_JOIN}v${safe(copy.version)}` : ""}`,
		}),
		...chipRows(theme, state, width),
		...chipRows(
			theme,
			flags.map(([name, on]) => flag(name, on)),
			width,
		),
		...chipRows(theme, actionKeyChips(theme, actions), width),
		...noteRows(theme, actions.reasons, width),
	];
	const ref: Fact = { label: "Ref", value: safe(copy.ref) };
	const trust: Fact = {
		label: "Trust",
		value: safe(copy.trust),
		...(copy.trust === "foreign" ? { tone: "warning" as const } : {}),
	};
	const origin: Fact = { label: "Origin", value: hubOriginLabel(copy.origin) };
	const root: Fact = { label: "Root", value: safe(copy.root) };
	const alternativeFact: Fact[] = catalogAlternative
		? [
				{
					label: "Catalog alternative",
					value: safe(
						`${catalogAlternative.ref}${catalogAlternative.version ? ` v${catalogAlternative.version}` : ""}${catalogAlternative.lineage ? ` (${hubLineageLabel(catalogAlternative.lineage)})` : ""} is a separate catalog offer; this copy did not come from it.`,
					),
					tone: "muted",
				},
			]
		: [];
	if (pick === "facts")
		return {
			head,
			rest: [
				"",
				...factRows(
					theme,
					[
						ref,
						...lineageFacts(verifiedCatalog?.lineage, false),
						trust,
						origin,
						root,
						...alternativeFact,
						...warningFacts(warnings),
					],
					width,
					FACT_OPTIONS,
				),
			],
		};
	const facts: Fact[] = [
		ref,
		{ label: "Kind", value: `${copy.kind} copy` },
		...(verifiedCatalog?.category ? [{ label: "Domain", value: hubDomainLabel(verifiedCatalog.category) }] : []),
		...lineageFacts(verifiedCatalog?.lineage, true),
		...(verifiedCatalog?.tier ? [{ label: "Review tier", value: safe(verifiedCatalog.tier) }] : []),
		trust,
		origin,
	];
	const detail = hubOriginDetail(copy.origin);
	if (detail) facts.push({ label: "Source", value: safe(detail) });
	facts.push({ label: "Format", value: hubFormatLabel(copy.format) });
	facts.push(root);
	if (copy.overriddenBy) facts.push({ label: "Overridden by", value: `the ${copy.overriddenBy} copy`, tone: "warning" });
	if (copy.recordedDigest)
		facts.push({
			label: "Integrity",
			value: `recorded ${copy.recordedDigest.slice(0, 12)}${
				copy.observedDigest
					? copy.observedDigest === copy.recordedDigest
						? ", observed identical"
						: `, observed ${copy.observedDigest.slice(0, 12)} (content changed)`
					: ", current bytes unverified"
			}`,
			...(!copy.observedDigest || copy.observedDigest !== copy.recordedDigest ? { tone: "warning" as const } : {}),
		});
	if (copy.installedAt) facts.push({ label: "Installed", value: safe(copy.installedAt) });
	facts.push({ label: "Selected scope", value: view.scope });
	facts.push(...alternativeFact);
	if (verifiedCatalog) facts.push(...pairFacts(copy, pairs));
	facts.push(...lastReceiptFact(copy.name, copy.scope, copy.kind));
	for (const diagnostic of copy.diagnostics)
		facts.push({ label: "Diagnostic", value: statusChip(theme, "warning", safe(diagnostic)) });
	const requires = verifiedCatalog ? lookup.requires(copy.ref) : [];
	if (verifiedCatalog && requires.length === 0) facts.push({ label: "Requires", value: "none" });
	return {
		head,
		rest: [
			"",
			...factRows(theme, facts, width, FACT_OPTIONS),
			...componentSection(theme, lookup.components(copy.ref, copy.scope).map(loadedEntry), "loaded", width),
			...requirementSection(theme, requires, lookup, width),
		],
	};
}

function resourceDetail(
	resource: HubComponent,
	actions: HubRowActions,
	lookup: HubLookup,
	pick: PickerDetail,
	width: number,
): DetailRows {
	const theme = pancodeTheme();
	const state = [
		statusChip(theme, availabilityStatus(resource.availability), safe(resource.availability)),
		statusChip(theme, resource.trusted ? "ok" : "warning", resource.trusted ? "trusted" : "not trusted"),
		chip(theme, resource.owner ? `owned by ${safe(resource.owner.ref)}` : `${resource.source.class} component`, "muted"),
	];
	const warnings = [...(resource.reason ? [resource.reason] : []), ...resource.diagnostics];
	if (pick === "status")
		return statusRows(
			theme,
			safe(resource.name),
			[state[0], resource.trusted ? null : state[1]],
			actions,
			warnings,
			width,
		);
	const head = [
		titleRow(theme, safe(resource.name), width, { meta: resource.kind }),
		...chipRows(theme, state, width),
		...chipRows(theme, actionKeyChips(theme, actions), width),
		...noteRows(theme, actions.reasons, width),
	];
	const use: Fact = {
		label: "Use",
		value: resource.invocation ? theme.fg("inlineCode", safe(resource.invocation)) : "not invocable in this state",
	};
	const source: Fact = { label: "Source", value: sourceWords(resource.source) };
	const owner: Fact | undefined = resource.owner
		? {
				label: "Owner",
				value: `${safe(resource.owner.ref)} (${resource.owner.scope} scope)${
					resource.owner.componentId ? `, declared component ${safe(resource.owner.componentId)}` : ""
				}`,
			}
		: undefined;
	const path: Fact = { label: "Path", value: safe(resource.path) };
	if (pick === "facts")
		return {
			head,
			rest: [
				"",
				...factRows(
					theme,
					[
						use,
						source,
						owner ?? { label: "Origin", value: hubOriginLabel(resource.origin) },
						path,
						...warningFacts(warnings),
					],
					width,
					FACT_OPTIONS,
				),
				...proseRows(resource.description, width),
			],
		};
	const facts: Fact[] = [
		{ label: "Key", value: safe(resource.key) },
		{ label: "Kind", value: resource.kind },
		use,
		source,
		{ label: "Origin", value: hubOriginLabel(resource.origin) },
	];
	const detail = hubOriginDetail(resource.origin);
	if (detail) facts.push({ label: "Location", value: safe(detail) });
	if (resource.format) facts.push({ label: "Format", value: hubFormatLabel(resource.format) });
	if (owner) {
		facts.push(owner);
		const version = lookup.version(resource.owner?.ref ?? "", resource.owner?.scope ?? "user");
		if (version) facts.push({ label: "Owner version", value: safe(version) });
	}
	facts.push(path);
	if (resource.audience) facts.push({ label: "Audience", value: safe(resource.audience) });
	if (resource.reason) facts.push({ label: "Reason", value: safe(resource.reason), tone: "warning" });
	for (const diagnostic of resource.diagnostics)
		facts.push({ label: "Diagnostic", value: statusChip(theme, "warning", safe(diagnostic)) });
	return {
		head,
		rest: [
			"",
			...factRows(theme, facts, width, FACT_OPTIONS),
			...(resource.owner ? requirementSection(theme, lookup.requires(resource.owner.ref), lookup, width) : []),
			...proseRows(resource.description, width),
		],
	};
}

function memberDetail(
	subject: Extract<HubRowSubject, { kind: "member" }>,
	actions: HubRowActions,
	pick: PickerDetail,
	width: number,
): DetailRows {
	const theme = pancodeTheme();
	const state = [
		subject.member.valid ? statusChip(theme, "ok", "valid") : statusChip(theme, "error", "invalid"),
		statusChip(
			theme,
			copyStateStatus(subject.owner.state),
			`owner ${copyPhrase(subject.owner.scope, subject.owner.state)}`,
		),
	];
	if (pick === "status")
		return statusRows(theme, safe(subject.member.name), state, actions, subject.member.diagnostics, width);
	const head = [
		titleRow(theme, safe(subject.member.name), width, { meta: subject.member.kind }),
		...chipRows(theme, state, width),
		...chipRows(theme, actionKeyChips(theme, actions), width),
		...noteRows(theme, actions.reasons, width),
	];
	const kind: Fact = { label: "Kind", value: subject.member.kind };
	const owner: Fact = {
		label: "Owner",
		value: `${safe(subject.owner.ref)} (${subject.owner.scope} scope, ${copyStateWords(subject.owner.state)})`,
	};
	const path: Fact = { label: "Path", value: safe(subject.member.path) };
	if (pick === "facts")
		return {
			head,
			rest: [
				"",
				...factRows(theme, [kind, owner, path, ...warningFacts(subject.member.diagnostics)], width, FACT_OPTIONS),
				...proseRows(subject.member.description, width),
			],
		};
	const facts: Fact[] = [kind, owner];
	if (subject.member.componentId) facts.push({ label: "Declared component", value: safe(subject.member.componentId) });
	facts.push(path);
	facts.push({ label: "Origin", value: hubOriginLabel(subject.owner.origin) });
	if (subject.owner.version) facts.push({ label: "Owner version", value: safe(subject.owner.version) });
	for (const diagnostic of subject.member.diagnostics)
		facts.push({ label: "Diagnostic", value: statusChip(theme, "warning", safe(diagnostic)) });
	return {
		head,
		rest: ["", ...factRows(theme, facts, width, FACT_OPTIONS), ...proseRows(subject.member.description, width)],
	};
}

function noticeDetail(title: string, facts: Fact[], message: string, hubWide: boolean, width: number): DetailRows {
	const theme = pancodeTheme();
	return {
		head: [titleRow(theme, title, width)],
		rest: [
			...factRows(theme, facts, width, FACT_OPTIONS),
			...(facts.length > 0 ? [""] : []),
			theme.fg("body", safe(message)),
			"",
			...(hubWide ? [theme.fg("annotation", "Discovery notices cover the whole hub.")] : []),
			theme.fg(
				"annotation",
				"From browse focus, n returns to resources. Esc clears a filter or leaves search focus before returning to the parent browser.",
			),
		],
	};
}

export interface HubRowSet {
	items: ListOverlayItem[];
	subjects: Map<string, HubRowSubject>;
	notices: number;
	truncated: boolean;
}

interface RowColumns {
	lead: string;
	status: (withScope: boolean) => Array<() => string>;
	scope: string;
	version: string;
}

type RowSpec = Pick<ListOverlayItem, "label" | "meta" | "group" | "searchGroup"> & {
	columns?: RowColumns;
	detail: (pick: PickerDetail, width: number) => DetailRows;
};

function scopeColumns(): boolean {
	return tierPolicy().pickerDetail !== "status";
}

function push(set: HubRowSet, id: string, subject: HubRowSubject, item: RowSpec, widths: { scope: number }): void {
	set.subjects.set(id, subject);
	let memo: { width: number; epoch: number; tier: number; rows: DetailRows } | null = null;
	const rows = (width: number): DetailRows => {
		if (memo && memo.width === width && memo.epoch === skinEpoch() && memo.tier === tierRevision()) return memo.rows;
		memo = { width, epoch: skinEpoch(), tier: tierRevision(), rows: item.detail(tierPolicy().pickerDetail, width) };
		return memo.rows;
	};
	const label = subject.kind === "notice" ? pancodeTheme().fg("warning", safe(item.label)) : safe(item.label);
	const columns = item.columns;
	set.items.push({
		id,
		label,
		...(columns
			? {
					cells: {
						lead: safe(columns.lead),
						get text() {
							const theme = pancodeTheme();
							return columns
								.status(!scopeColumns())
								.map((part) => part())
								.join(dotSep(theme));
						},
					},
				}
			: {}),
		...(item.group !== undefined ? { group: item.group } : {}),
		...(item.searchGroup !== undefined ? { searchGroup: item.searchGroup } : {}),
		get meta() {
			if (!columns) return item.meta ?? "";
			if (!scopeColumns()) return "";
			const theme = pancodeTheme();
			const scope = widths.scope > 0 ? theme.fg("annotation", (columns.scope || GLYPH.none).padEnd(widths.scope)) : "";
			const version = columns.version ? theme.fg("annotation", columns.version) : "";
			return scope && version ? `${scope}${dotSep(theme)}${version}` : scope || version;
		},
		detailFormat: "rows",
		detail: (width) => {
			const built = rows(width);
			return [...built.head, ...built.rest];
		},
		detailHead: (width) => rows(width).head.length,
	});
	if (columns) widths.scope = Math.max(widths.scope, (columns.scope || GLYPH.none).length);
}

const safeRecords = new WeakMap<object, object>();

function safeRecord<T extends object>(record: T): T {
	const known = safeRecords.get(record);
	if (known !== undefined) return known as T;
	const made = displaySafe(record);
	safeRecords.set(record, made);
	return made;
}

function safeInventory(inventory: HubInventory): HubInventory {
	return {
		...displaySafe({ ...inventory, packages: [], copies: [], resources: [] }),
		packages: inventory.packages.map(safeRecord),
		copies: inventory.copies.map(safeRecord),
		resources: inventory.resources.map(safeRecord),
	};
}

function hubTruncationNotice(inventory: HubInventory): string | undefined {
	const capped = [
		inventory.truncated.packages ? "catalog packages" : undefined,
		inventory.truncated.copies ? "installed copies" : undefined,
		inventory.truncated.resources ? "components" : undefined,
	].filter((part): part is string => part !== undefined);
	if (capped.length === 0) return undefined;
	return `Incomplete results: ${capped.join(", ")} were capped, so an absent row does not prove a package is not installed. Narrow with / search, filter by domain or kind, or run pancode hub inspect <ref>.`;
}

function browsePackagesFor(discovery: HubDiscoveryIndex<HubPackRecord>, view: HubView) {
	const domainRank = (domain: HubDomain | undefined): number => {
		if (!domain) return HUB_DOMAINS.length;
		const index = HUB_DOMAINS.indexOf(domain);
		return index === -1 ? HUB_DOMAINS.length : index;
	};
	const base = view.selector === "extension" ? discovery.extensionResults : discovery.allResults;
	return base
		.filter(({ pkg, companions }) => {
			if (view.domain && pkg.category !== view.domain) return false;
			if (view.lineage && pkg.lineage?.kind !== view.lineage && !companions.some((e) => e.lineage?.kind === view.lineage))
				return false;
			if (!view.selector) return true;
			return isEntryKind(view.selector)
				? pkg.kind === view.selector
				: (pkg.provides ?? []).some((hint) => hint.kind === view.selector);
		})
		.sort(
			(a, b) =>
				domainRank(a.pkg.category) - domainRank(b.pkg.category) ||
				a.pkg.name.localeCompare(b.pkg.name) ||
				KIND_ORDER[a.pkg.kind] - KIND_ORDER[b.pkg.kind],
		);
}

export interface HubRowOptions {
	inventory: HubInventory;
	view: HubView;
	inspection?: HubCopyInspection | undefined;
	failure?: string | undefined;
	pairs?: HubPairs | undefined;
}

function copyStateChip(scope: string, state: string, withScope: boolean): readonly [StatusKind, string] {
	return [copyStateStatus(state), withScope ? copyPhrase(scope, state) : copyStateWords(state)];
}

function componentScope(resource: HubComponent): string {
	if (resource.owner) return resource.owner.scope;
	return resource.source.class === "core" ? "core" : resource.source.scope;
}

function packageSearchLabel(record: HubPackRecord): string {
	return [
		record.name,
		record.kind,
		record.ref,
		record.category ? hubDomainLabel(record.category) : undefined,
		...hubLineageSearchTerms(record.lineage),
		record.publisher,
		...(record.provides ?? []).map((hint) => hint.name),
		record.description,
	]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join(" ");
}

/** Build one view's rows: domain-first Browse or separate Installed view. */
export function buildHubRows(options: HubRowOptions): HubRowSet {
	const inventory = safeInventory(options.inventory);
	const inspection = options.inspection === undefined ? undefined : safeRecord(options.inspection);
	const pairs = options.pairs === undefined ? undefined : safeRecord(options.pairs);
	const failure = options.failure === undefined ? undefined : safe(options.failure);
	const { view } = options;
	const theme = pancodeTheme();
	const set: HubRowSet = { items: [], subjects: new Map(), notices: 0, truncated: false };
	const widths = { scope: 0 };
	const lookup = lookupOf(() => inventory);
	const discovery = buildHubDiscovery(inventory.packages);
	const version = (text: string | undefined): string => (text ? `v${text}` : "");

	if (view.member && inspection) {
		const owner = inspection.copy;
		const group = `${HUB_GROUP_MEMBERS} (${owner.scope}) of ${safe(owner.ref)}`;
		for (const member of inspection.resources) {
			const subject: HubRowSubject = { kind: "member", owner, member };
			const actions = hubRowActions(subject, view);
			push(
				set,
				`mem:${owner.ref}@${owner.scope}#${member.kind}:${member.name}`,
				subject,
				{
					label: `${member.name} ${member.kind}`,
					columns: {
						lead: member.name,
						status: () => worstFirst([member.valid ? ["ok", "valid"] : ["error", "invalid"]]),
						scope: owner.scope,
						version: version(owner.version),
					},
					group,
					searchGroup: false,
					detail: (pick, width) => memberDetail(subject, actions, pick, width),
				},
				widths,
			);
		}
		for (const item of inspection.ancillary) {
			const subject: HubRowSubject = {
				kind: "notice",
				message: `${item.kind} ${item.id} is declared package metadata, not a component. It runs only on an explicit request.`,
			};
			push(
				set,
				`note:ancillary:${item.kind}:${item.id}`,
				subject,
				{
					label: `${item.kind}: ${item.id}`,
					get meta() {
						return theme.fg("annotation", "companion file");
					},
					group: HUB_GROUP_NOTICES,
					detail: (_pick, width) =>
						noticeDetail(
							safe(item.id),
							[
								{ label: "Declared as", value: safe(item.kind) },
								{ label: "Path", value: safe(item.path) },
							],
							subject.message,
							false,
							width,
						),
				},
				widths,
			);
			set.notices += 1;
		}
		for (const diagnostic of inspection.diagnostics) {
			const subject: HubRowSubject = { kind: "notice", message: diagnostic };
			push(
				set,
				`note:member-diag:${set.notices}`,
				subject,
				{
					label: `${GLYPH.warnInline} ${diagnostic}`,
					get meta() {
						return theme.fg("annotation", "inspection");
					},
					group: HUB_GROUP_NOTICES,
					detail: (_pick, width) => noticeDetail("Inspection diagnostic", [], diagnostic, false, width),
				},
				widths,
			);
			set.notices += 1;
		}
	} else if (view.mode === "browse") {
		for (const { pkg: record, companions } of browsePackagesFor(discovery, view)) {
			const subject: HubRowSubject = { kind: "package", record, ...(companions.length ? { companions } : {}) };
			const actions = hubRowActions(subject, view);
			const here = record.copies.find((copy) => copy.scope === view.scope);
			const hereCopy = here ? lookup.copy(record.ref, here.scope) : undefined;
			const hereMatches = copyMatchesCatalogOffer(hereCopy, record, discovery.catalogByRef);
			push(
				set,
				`pkg:${record.ref}`,
				subject,
				{
					label: [packageSearchLabel(record), ...companions.map(packageSearchLabel)].join(" "),
					columns: {
						lead: companions.length > 0 ? `${record.name} [${record.kind} + ext]` : `${record.name} [${record.kind}]`,
						status: (withScope) => [
							...worstFirst([
								here && hereMatches ? copyStateChip(here.scope, here.state, withScope) : undefined,
								here && !hereMatches ? ["warning", `other copy (${copyStateWords(here.state)})`] : undefined,
								hereMatches && here?.update ? ["warning", hubUpdateLabel(here.update as HubCopyUpdate)] : undefined,
								record.refusal ? ["error", "refused"] : undefined,
							]),
							...(here
								? []
								: [
										() =>
											chip(pancodeTheme(), record.copies.length > 0 ? `not in ${view.scope} scope` : "not installed", "muted"),
									]),
							...(record.lineage
								? [() => lineageChip(pancodeTheme(), record.lineage, here && !hereMatches ? "offer" : "") ?? ""]
								: []),
							...companions.map((ext) => () => chip(pancodeTheme(), `optional ${safe(ext.ref)}`, "info")),
						],
						scope: [...new Set(record.copies.map((copy) => copy.scope))].join(", "),
						// Show the catalog offer version when the installed copy is from a different source.
						version: version(hereMatches ? (here?.version ?? record.version) : record.version),
					},
					group: record.category ? hubDomainLabel(record.category) : HUB_GROUP_OTHER_DOMAIN,
					detail: (pick, width) =>
						packageDetail(record, companions, view, actions, pairs, lookup, discovery.catalogByRef, pick, width),
				},
				widths,
			);
		}
	} else {
		const selector = view.selector;
		const copies = selector
			? isEntryKind(selector)
				? inventory.copies.filter((copy) => copy.kind === selector)
				: []
			: inventory.copies;
		const resources =
			selector === "plugin" || selector === "extension"
				? []
				: selector
					? inventory.resources.filter((resource) => resource.kind === selector)
					: inventory.resources;
		for (const copy of copies) {
			const subject: HubRowSubject = { kind: "copy", copy };
			const actions = hubRowActions(subject, view);
			const verifiedCatalog = verifiedCatalogForCopy(copy, discovery.catalogByRef);
			const catalogAlternative = verifiedCatalog ? undefined : discovery.catalogByRef.get(copy.ref);
			push(
				set,
				`copy:${copy.ref}@${copy.scope}`,
				subject,
				{
					label: [
						copy.name,
						copy.kind,
						copy.ref,
						copy.scope,
						copyStateWords(copy.state),
						hubOriginLabel(copy.origin),
						verifiedCatalog?.category ? hubDomainLabel(verifiedCatalog.category) : undefined,
						...hubLineageSearchTerms(verifiedCatalog?.lineage),
					]
						.filter(Boolean)
						.join(" "),
					columns: {
						lead: `${copy.name} [${copy.kind}]`,
						status: (withScope) => [
							...worstFirst([
								copyStateChip(copy.scope, copy.state, withScope),
								copy.update ? ["warning", hubUpdateLabel(copy.update as HubCopyUpdate)] : undefined,
								copy.trust === "foreign" ? ["warning", "foreign"] : undefined,
							]),
							...(verifiedCatalog?.lineage ? [() => lineageChip(pancodeTheme(), verifiedCatalog.lineage) ?? ""] : []),
						],
						scope: copy.scope,
						version: version(copy.version),
					},
					group: HUB_GROUP_INSTALLED,
					detail: (pick, width) =>
						copyDetail(copy, verifiedCatalog, catalogAlternative, view, actions, pairs, lookup, pick, width),
				},
				widths,
			);
		}
		for (const resource of resources) {
			const subject: HubRowSubject = { kind: "component", resource };
			const actions = hubRowActions(subject, view);
			const owner = resource.owner;
			push(
				set,
				`res:${resource.key}`,
				subject,
				{
					label: `${resource.name} ${resource.kind} ${owner ? owner.ref : resource.source.class} ${resource.description}`,
					columns: {
						lead: resource.name,
						status: () => [
							...worstFirst([
								[availabilityStatus(resource.availability), resource.availability],
								resource.trusted ? undefined : ["warning", "not trusted"],
							]),
							() =>
								chip(pancodeTheme(), owner ? owner.ref : resource.source.class === "core" ? "built-in" : "loose file", "muted"),
						],
						scope: componentScope(resource),
						get version() {
							return owner ? version(lookup.version(owner.ref, owner.scope)) : "";
						},
					},
					group: COMPONENT_GROUPS[resource.kind],
					detail: (pick, width) => resourceDetail(resource, actions, lookup, pick, width),
				},
				widths,
			);
		}
	}

	const truncation = hubTruncationNotice(inventory);
	set.truncated = truncation !== undefined;
	for (const message of [failure, truncation, ...inventory.diagnostics].filter(
		(entry): entry is string => entry !== undefined,
	)) {
		const subject: HubRowSubject = { kind: "notice", message };
		push(
			set,
			`note:${set.notices}`,
			subject,
			{
				label: `${GLYPH.warnInline} ${message}`,
				get meta() {
					return theme.fg("annotation", "Hub");
				},
				group: HUB_GROUP_NOTICES,
				detail: (_pick, width) => noticeDetail("Hub notice", [], message, true, width),
			},
			widths,
		);
		set.notices += 1;
	}
	return set;
}
