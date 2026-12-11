// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { changelogSections } from "../core/changelog.js";
import { writeDiagnostic } from "../core/diagnostics.js";
import { GLYPH } from "../core/glyphs.js";
import { discoveryScore } from "../core/harness-discovery.js";
import { revokedHubDigests } from "../core/hub-revocations.js";
import {
	HUB_DOMAINS,
	HUB_LINEAGE_KINDS,
	type HubDomain,
	type HubLineage,
	type HubLineageKind,
	hubDomainLabel,
	hubLineageLabel,
	isHubDomain,
} from "../core/views/hub-words.js";
import { projectPackagesTrusted } from "../core/workspace-trust.js";
import { pancodeStateDir } from "../core/xdg.js";
import { ENVELOPE_SEAT_BELT, envelopeLines, reviewExtensionEnvelope } from "../domains/extensions/envelope-review.js";
import {
	type InstalledExtension,
	listInstalledExtensions,
	loadManifestFromRoot,
	readExtensionInstallRecord,
} from "../domains/extensions/index.js";
import {
	confirmHubRemote,
	discoverHub,
	type HubEntry,
	hubEntryDrift,
	hubEntryPublisher,
	hubEntryRef,
	registerHubPack,
	resolveHubPack,
	resolveInstalledHubEntry,
	syncHub,
} from "../domains/hub/hub.js";
import {
	applyHubAction,
	HUB_OPERATIONS,
	type HubActionPlan,
	type HubApplyResult,
	type HubOperation,
	planHubAction,
	releaseHubAction,
	syncHubPackBinaries,
} from "../domains/hub/hub-actions.js";
import { formatEgressPresetList, type HubEgressApproval } from "../domains/hub/hub-egress.js";
import {
	type HubComponentSourceClass,
	type HubCopyInspection,
	type HubCopyUpdate,
	type HubOrigin,
	type HubPackRecord,
	hubQueryMatches,
	inactiveCopyRemedy,
	inactiveHubCopies,
	inspectHubCopy,
	readHubInventory,
} from "../domains/hub/hub-inventory.js";
import { HUB_ROOT_PUBLIC_KEYS } from "../domains/hub/hub-keys.js";
import {
	installedCopiesNamed,
	listInstalledHubPacks as listInstalledPlugins,
	readHubManifest as readPluginManifest,
} from "../domains/hub/hub-packs.js";
import { describeHubPair, type HubPair, readHubPairs } from "../domains/hub/hub-pairing.js";
import {
	autoRefreshRemoteIndex,
	configuredHubIndexUrl,
	describeRefusal,
	readHubTrustRefusal,
	readHubTrustState,
	refreshRemoteIndex,
} from "../domains/hub/hub-trust.js";
import { type HubPackValidationResult, validateHubPack } from "../domains/hub/hub-validation.js";
import { bareSkillRemedy, isBareSkillDirectory, packageBareSkill } from "../domains/hub/skills/bare-skill.js";
import { knownSkillNames } from "../domains/hub/skills/marketplace.js";
import { HUB_VERIFIED_LICENSES, pluginLocalPath } from "../domains/plugins/catalog.js";
import {
	type HubComponentKind,
	type HubEntryKind,
	type HubProvidedResource,
	type HubTier,
	isHubComponentKind,
	isHubKind,
} from "../domains/plugins/hub-types.js";
import {
	type PluginCandidate,
	type PluginScope,
	readPluginInstallRecord,
	readServedPlugins,
} from "../domains/plugins/index.js";
import { createProcessJournal } from "../domains/telemetry/process-journal.js";
import { formatColumns, printError, printOk } from "./argv.js";
import { didYouMean } from "./lib/did-you-mean.js";
import { helpRequested } from "./lib/help.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import { leaves as hubLeaves } from "./specs/hub.js";
import { terminalColumns, truncate, wrapPlain } from "./text-layout.js";

const HELP = `pancode hub <command>

Package manager for skills, plugins, and extensions. A plugin can also carry
  agents, prompts, and playbooks.
Common: pancode hub search [query], pancode hub list, pancode hub install <ref>.

Commands:
${hubLeaves.map((leaf) => `  pancode ${leaf.usage}`).join("\n")}

Search: searches or browses the catalog (no query lists all catalog packages).
  --kind selects installable kind (skill, plugin, extension); --domain,
  --lineage, and --provides narrow by browse domain, provenance, or provided
  component kind. --from <index.yaml> or --user|--project reads without fetching.
List: lists installed copies, including those whose catalog row disappeared.
  --all includes shadowed copies; --kind extension shows served plugins, tools,
  trust, and diagnostics. Never fetches from the network.
Inspect: shows one ref or local path with its contents, domain, lineage,
  partner package, and review facts without fetching remote sources.
Scope: install and register default to user scope. Other changes pick the
  project copy when there is one; --user or --project picks exactly that copy.
  --force (alias -f) overwrites an existing copy or manifest on register,
  install, update, and package.
Plans: every change builds one reviewed plan, rechecks it under the scope lock,
  refuses to break enabled dependents, and reports each step's outcome;
  --dry-run prints the plan and writes nothing. Running sessions pick up
  changes after /reload hub (or /reload for extensions).
Requirements: install first installs, in the same scope, every package the
  manifest requires that this scope lacks, each from the same indexes and pins;
  a requirement no index holds, or a cycle, refuses the whole install.
Updates: a copy behind its catalog row says so; update --all brings every such
  copy forward except extensions, which are reviewed one at a time.
Import: reads a portable, Claude Code or Codex plugin, or a bare skill directory,
  from a path or GitHub tree URL into a foreign-trust package; it never activates
  hooks, MCP, LSP or scripts.
Drift: verifies installed copies against their recorded digests and sources,
  failing on any mismatch without altering pins.
Components: versioned, body-free rows for discovered skills, agents, prompts and
  playbooks with owner, origin, availability and invocation; --all adds internal
  diagnostic agents.
Inventory: reports skill admission (human table, --all for unmanaged and
  inactive copies); --json prints the bounded, body-free skill inventory.
Trust: rows show publisher, tier (core, verified, listed) and licence; a listed
  package installs with foreign trust. Refresh keeps an index only when its
  signatures verify against this build's root key; install, update and official
  search refresh first when the kept index is older than six hours.
Status: the kept index, its sequences, expiry and revocations.
Package: writes a plugin.json beside a bare skill's SKILL.md so an ordinary
  install keeps what it bundles; the skill's own files are not touched.
Sync: sync fast-forwards the hub catalog from its Git remote and push pushes
  to it; both need integrations.hub.sync on and a remote confirmed with
  hub remote confirm <url>.
`;
/** Publisher, tier and licence; a licence outside the verified allowlist is labelled so it reads as a fact to check. */
function trustLabel(facts: { publisher?: string; tier?: HubTier; license?: string }): string {
	const licence =
		facts.license === undefined
			? undefined
			: facts.tier !== "core" && !HUB_VERIFIED_LICENSES.has(facts.license)
				? `licence: ${facts.license}`
				: facts.license;
	return [facts.publisher ?? "local", facts.tier, licence].filter((part) => part !== undefined).join(" ");
}

/** One short operator label per origin; details stay in the JSON record. */
function originLabel(origin: HubOrigin): string {
	switch (origin.kind) {
		case "bundled":
			return "bundled";
		case "remote":
			return `remote ${origin.url}`;
		case "local":
			return origin.host ? `local (${origin.host}) ${origin.path}` : `local ${origin.path}`;
		case "imported":
			return `imported from ${origin.agent}${origin.marketplace ? ` (${origin.marketplace})` : ""} ${origin.path}`;
		case "core":
			return "core";
		default:
			return origin.detail ? `unknown: ${origin.detail}` : "unknown";
	}
}

function formatLineage(lineage: HubLineage | undefined): string | undefined {
	if (!lineage) return undefined;
	if (lineage.kind === "native") return hubLineageLabel(lineage);
	if (lineage.kind === "curated")
		return `${hubLineageLabel(lineage)} (upstream ${lineage.upstream}@${lineage.revision}, ${lineage.license}: ${lineage.adaptation})`;
	return `${hubLineageLabel(lineage)} (${lineage.publisher}, ${lineage.source})`;
}

function extensionTools(extension: InstalledExtension): string[] {
	return [
		...new Set([
			...(extension.capabilities?.tools.map((tool) => tool.name) ?? []),
			...(extension.runtimeV2?.tools.map((tool) => tool.name) ?? []),
		]),
	];
}

/** A copy keeps the publisher it was installed from, which may differ from the catalog row's. */
function copyPublisher(kind: HubEntryKind, name: string, scope: PluginScope, cwd: string): string | undefined {
	const lookup = { cwd, scope };
	try {
		return (kind === "extension" ? readExtensionInstallRecord(name, lookup) : readPluginInstallRecord(name, lookup))
			?.publisher;
	} catch {
		// Damaged state is the inventory's to report; the listing stays readable.
		return undefined;
	}
}

interface Parsed {
	command?: string;
	positional: string[];
	scope?: PluginScope;
	kind?: string;
	domain?: HubDomain;
	lineage?: HubLineageKind;
	provides?: HubComponentKind;
	source?: HubComponentSourceClass;
	from?: string;
	all: boolean;
	force: boolean;
	json: boolean;
	help: boolean;
	dryRun: boolean;
}
function parse(args: ReadonlyArray<string>): Parsed {
	const out: Parsed = {
		positional: [],
		all: false,
		force: false,
		json: false,
		help: false,
		dryRun: false,
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (!arg) continue;
		if (!out.command && !arg.startsWith("-")) out.command = arg;
		else if (arg === "--help" || arg === "-h") out.help = true;
		else if (arg === "--json") out.json = true;
		else if (arg === "--all") out.all = true;
		else if (arg === "--force" || arg === "-f") out.force = true;
		else if (arg === "--dry-run") out.dryRun = true;
		else if (arg === "--kind") {
			const value = args[++i];
			if (!value || value.startsWith("-")) throw new Error("--kind requires a value");
			out.kind = value;
		} else if (arg === "--domain") {
			const value = args[++i];
			if (!isHubDomain(value)) throw new Error(`--domain requires ${HUB_DOMAINS.join(", ")}`);
			out.domain = value;
		} else if (arg === "--lineage") {
			const value = args[++i];
			if (!value || !(HUB_LINEAGE_KINDS as readonly string[]).includes(value))
				throw new Error("--lineage requires native, curated, or community");
			out.lineage = value as HubLineageKind;
		} else if (arg === "--provides") {
			const value = args[++i];
			if (!isHubComponentKind(value)) throw new Error("--provides requires skill, agent, prompt, or playbook");
			out.provides = value;
		} else if (arg === "--source") {
			const value = args[++i];
			if (!value || !["core", "package", "user", "project", "compat"].includes(value))
				throw new Error("--source requires core, package, user, project, or compat");
			out.source = value as HubComponentSourceClass;
		} else if (arg === "--from") {
			const value = args[++i];
			if (!value || value.startsWith("-")) throw new Error("--from requires an index path");
			out.from = value;
		} else if (arg === "--user" || arg === "--project") {
			const scope = arg === "--user" ? "user" : "project";
			if (out.scope && out.scope !== scope) throw new Error("--user and --project are mutually exclusive");
			out.scope = scope;
		} else if (arg.startsWith("-")) throw new Error(`unknown flag: ${arg}`);
		else out.positional.push(arg);
	}
	return out;
}

function validateParsed(parsed: Parsed): void {
	const command = parsed.command;
	if (!command) return;
	if (parsed.kind !== undefined) {
		if (command === "components") {
			if (!isHubComponentKind(parsed.kind))
				throw new Error("hub components --kind requires skill, agent, prompt, or playbook");
		} else if (command === "list" || command === "search") {
			if (!isHubKind(parsed.kind)) throw new Error(`hub ${command} --kind requires skill, plugin, or extension`);
		} else {
			throw new Error("--kind applies to hub list, search, and components");
		}
	}
	if (parsed.domain && command !== "search") throw new Error("--domain applies to hub search");
	if (parsed.lineage && command !== "search") throw new Error("--lineage applies to hub search");
	if (parsed.provides && command !== "search") throw new Error("--provides applies to hub search");
	if (parsed.source && command !== "components") throw new Error("--source applies to hub components");
	if (parsed.all && !["list", "components", "update"].includes(command))
		throw new Error("--all applies to hub list, components, and update");
	if (parsed.dryRun && command !== "package" && !HUB_OPERATIONS.includes(command as HubOperation))
		throw new Error("--dry-run is supported only for hub install, update, enable, disable, remove and package");
}

/** Every `pancode hub` subcommand; `inventory` and `import` are routed before parsing. */
const HUB_COMMANDS: ReadonlyArray<string> = [
	...HUB_OPERATIONS,
	"components",
	"drift",
	"import",
	"inspect",
	"inventory",
	"list",
	"package",
	"push",
	"refresh",
	"register",
	"remote",
	"search",
	"status",
	"sync",
	"validate",
];

function verb(operation: HubOperation): string {
	return operation === "install" ? "installed" : operation === "update" ? "updated" : `${operation}d`;
}

function updateLabel(update: HubCopyUpdate): string {
	if (update.reason === "newer-version") return `update ${update.version} available`;
	if (update.reason === "behind-bundled") return `bundled ${update.version} is newer`;
	return "changed content available";
}

/** Existing JSON fields stay where old callers expect them; plan and apply are additive. */
function lifecycleJson(
	operation: HubOperation,
	plan: HubActionPlan,
	apply: HubApplyResult,
	ok: boolean,
	changelog: string | null,
) {
	const target = plan.steps.at(-1);
	const last = apply.outcomes.at(-1);
	const failure = apply.outcomes.find((item) => item.status === "failed" && item.error);
	const base = { ok, ...(failure ? { error: failure.error?.message } : {}), plan, apply };
	if (operation === "install" || operation === "update")
		return {
			...base,
			confirmed: !apply.dryRun && ok,
			writes: plan.steps.map((step) => ({
				ref: step.identity.ref,
				path: step.destination,
				...(step.source ? { sha256: step.source.sha256, sourceUrl: step.source.sourceUrl } : {}),
			})),
			results: apply.outcomes
				.filter((item) => item.status === "committed")
				.map((item) => (item.recovery ? { recovery: item.recovery } : {})),
			...(last?.recovery ? { recovery: last.recovery } : {}),
			id: target?.identity.name,
			path: target?.destination,
			...(target?.source ? { sha256: target.source.sha256 } : {}),
			...(operation === "update" ? { changelog } : {}),
		};
	if (operation === "remove")
		return {
			...base,
			...(last?.status === "committed" ? { removed: last.identity.ref } : {}),
			...(last?.recovery ? { recovery: last.recovery } : {}),
		};
	const plugin =
		last?.status === "committed"
			? listInstalledPlugins(plan.cwd, { scope: last.identity.scope, all: true }).find(
					(item) => item.id === last.identity.name && (item.kind ?? "plugin") === last.identity.kind,
				)
			: undefined;
	return { ...base, ...(plugin ? { plugin } : {}), diagnostics: last?.diagnostics ?? [] };
}

/**
 * What each reviewed step would be allowed to do and how it pairs, printed
 * before anything is committed so a plain run and a dry run show the same plan.
 */
function printStepReviews(plan: HubActionPlan): void {
	for (const step of plan.steps)
		if (step.source?.publisher)
			process.stdout.write(
				`${step.identity.ref} (${step.identity.scope}): ${trustLabel(step.source)}${step.source.commit ? ` at commit ${step.source.commit}` : ""}\n`,
			);
	for (const review of plan.reviews ?? []) {
		const step = plan.steps.find((item) => item.identity.ref === review.ref && item.identity.scope === review.scope);
		if (!step) continue;
		if (review.envelope) {
			process.stdout.write(`${review.ref} (${review.scope}) would be allowed to:\n`);
			if (review.growth !== undefined)
				process.stdout.write(
					review.growth.length === 0
						? "  reaches no further than the installed copy\n"
						: `  reaches further than the installed copy: ${review.growth.join("; ")}\n`,
				);
			const id = step.identity.kind === "extension" ? step.identity.name : undefined;
			for (const line of envelopeLines(review.envelope, id)) process.stdout.write(`  ${line}\n`);
			process.stdout.write(`  ${ENVELOPE_SEAT_BELT}\n`);
			if (review.envelopeDigest) process.stdout.write(`  envelope sha256 ${review.envelopeDigest}\n`);
		}
		for (const pair of review.pairs)
			process.stdout.write(
				`${review.ref} (${review.scope}): ${describeHubPair({ kind: step.identity.kind, name: step.identity.name }, pair)}\n`,
			);
	}
	if (plan.egress) {
		if (plan.egress.action === "add") {
			process.stdout.write(
				`network egress: requests adding to safety.egress.main.presets: ${formatEgressPresetList(plan.egress.presets)}\n`,
			);
			if (plan.egress.kept.length > 0)
				process.stdout.write(`  already granted: ${formatEgressPresetList(plan.egress.kept)}\n`);
		} else if (plan.egress.action === "remove") {
			process.stdout.write(
				`network egress: presets added by this pack that can be removed from safety.egress.main.presets: ${formatEgressPresetList(plan.egress.presets)}\n`,
			);
			for (const item of plan.egress.kept) {
				const reason =
					item.reason === "declared-by-pack" && item.by?.length
						? `still declared by ${item.by.join(", ")}`
						: "set by operator";
				process.stdout.write(`  keeping ${item.preset} (${item.origins.join(", ")}): ${reason}\n`);
			}
		} else if (plan.egress.action === "project-ignored") {
			process.stdout.write(
				`network egress: requests ${formatEgressPresetList(plan.egress.presets)} (project scope never modifies user settings)\n`,
			);
		}
	}
}

/** One drift line per package, reporting expected/observed digests and recorded source. */
function printDrift(
	where: string,
	result: {
		status: "clean" | "changed" | "missing" | "unpinned";
		expected?: string;
		observed?: string;
		sourceUrl?: string;
	},
): void {
	const source = result.sourceUrl ? ` from ${result.sourceUrl}` : "";
	const detail =
		result.status === "clean"
			? `matches its pin (sha256 ${result.expected}${source})`
			: result.status === "changed"
				? `differs from its pin (expected ${result.expected}, observed ${result.observed}${source}); update it or reinstall with --force`
				: result.status === "missing"
					? `has no files on disk${result.expected ? ` (expected ${result.expected}${source})` : ""}; reinstall it`
					: "has no verified pin; reinstall it from the hub to record one";
	process.stdout.write(`${where} ${detail}\n`);
}

/** What `hub inspect` prints without --json; the JSON document stays the full record. */
interface InspectView {
	ref: string;
	version?: string | undefined;
	description?: string | undefined;
	facts: Array<[string, string | undefined]>;
	envelope?: ReturnType<typeof reviewExtensionEnvelope>;
	membersHeading: string;
	members: Array<{ kind: string; name: string; description?: string | undefined; note?: string | undefined }>;
	diagnostics: string[];
}

function candidateDiagnostics(candidate: PluginCandidate): string[] {
	return candidate.diagnostics.map((item) => `${item.type}: ${item.message}${item.path ? ` (${item.path})` : ""}`);
}

/** Indented, word-wrapped prose; a stored ellipsis is drawn with the terminal's own glyph. */
function indentedProse(text: string, indent: number, width: number): string[] {
	const prose = text.endsWith("…") ? `${text.slice(0, -1)}${GLYPH.ellipsis}` : text;
	const pad = " ".repeat(indent);
	return wrapPlain(prose, Math.max(20, width - indent), indent).map((line, index) =>
		index === 0 ? `${pad}${line}` : line,
	);
}

function printInspection(view: InspectView): void {
	const width = terminalColumns();
	const lines = [`${view.ref}${view.version ? ` ${view.version}` : ""}`];
	if (view.description) lines.push(...indentedProse(view.description, 2, width));
	for (const [label, value] of view.facts) if (value) lines.push(`${label}: ${value}`);
	if (view.envelope) {
		lines.push("capability envelope:");
		for (const line of envelopeLines(view.envelope.envelope, view.envelope.id)) lines.push(`  ${line}`);
		lines.push(`  ${ENVELOPE_SEAT_BELT}`);
	}
	if (view.members.length > 0) {
		lines.push(`${view.membersHeading}:`);
		for (const member of view.members) {
			lines.push(`  ${member.kind} ${member.name}${member.note ? ` (${member.note})` : ""}`);
			if (member.description) lines.push(...indentedProse(member.description, 4, width));
		}
	}
	if (view.diagnostics.length > 0) {
		lines.push("diagnostics:");
		for (const diagnostic of view.diagnostics) lines.push(`  ${diagnostic}`);
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}

/** A package directory on disk that is not installed: its manifest, contents, and envelope facts. */
function localInspectView(
	candidate: PluginCandidate,
	validation: HubPackValidationResult,
	envelope: ReturnType<typeof reviewExtensionEnvelope>,
	servedPlugin?: string,
): InspectView {
	const manifest = candidate.manifest;
	return {
		ref: manifest ? `${manifest.pancode.kind ?? "plugin"}:${manifest.name}` : candidate.path,
		version: manifest?.version,
		description: manifest?.description,
		facts: [
			["state", candidate.valid ? "local directory, not installed" : "local directory, invalid"],
			["path", candidate.path],
			["partner", servedPlugin ? `serves plugin:${servedPlugin}` : undefined],
			["licence", manifest?.license],
			["resources", manifest ? Object.keys(manifest.pancode.resources).join(", ") : undefined],
			["requires", manifest?.pancode.requires?.join(", ")],
			["egress presets", manifest?.pancode.egressPresets?.join(", ")],
			["sha256", candidate.contentDigest],
			["envelope sha256", envelope?.digest],
		],
		envelope,
		membersHeading: "components",
		members: validation.validation.resources.map((resource) => ({
			kind: resource.kind,
			name: resource.name,
			note: resource.valid ? undefined : "invalid",
		})),
		diagnostics: [
			...candidateDiagnostics(candidate),
			...validation.validation.diagnostics.map((item) => `${item.code}: ${item.message}`),
		],
	};
}

function installedInspectView(
	installed: { description: string; manifest?: { pancode: { egressPresets?: readonly string[] } } },
	inspection: HubCopyInspection,
	catalogRecord: HubPackRecord | undefined,
	pairs: ReadonlyArray<HubPair>,
	envelope: ReturnType<typeof reviewExtensionEnvelope>,
): InspectView {
	const copy = inspection.copy;
	const state = [
		`${copy.state} in ${copy.scope} scope`,
		...(copy.overriddenBy ? [`the ${copy.overriddenBy} copy wins`] : []),
		...(copy.update ? [updateLabel(copy.update)] : []),
	].join("; ");
	return {
		ref: copy.ref,
		version: copy.version,
		description: installed.description,
		facts: [
			["state", state],
			[
				"next",
				copy.state === "loadable" || copy.state === "shadowed"
					? copy.update && copy.update.reason !== "behind-bundled"
						? `update with pancode hub update ${copy.ref} --${copy.scope}`
						: undefined
					: inactiveCopyRemedy(copy),
			],
			["domain", catalogRecord?.category ? hubDomainLabel(catalogRecord.category) : undefined],
			["lineage", formatLineage(catalogRecord?.lineage)],
			...pairs.map((pair): [string, string] => ["partner", describeHubPair({ kind: copy.kind, name: copy.name }, pair)]),
			["origin", originLabel(copy.origin)],
			["trust", copy.state === "untrusted" ? "untrusted (workspace approval required)" : copy.trust],
			[
				"review",
				catalogRecord?.tier || catalogRecord?.publisher
					? trustLabel({
							...(catalogRecord.publisher ? { publisher: catalogRecord.publisher } : {}),
							...(catalogRecord.tier ? { tier: catalogRecord.tier } : {}),
							...(catalogRecord.license ? { license: catalogRecord.license } : {}),
						})
					: undefined,
			],
			["format", copy.format],
			["path", copy.root],
			["sha256", copy.observedDigest ?? copy.recordedDigest],
			["envelope sha256", envelope?.digest],
			["installed", copy.installedAt],
			["egress presets", installed.manifest?.pancode.egressPresets?.join(", ")],
			[
				"needs on this host",
				inspection.prerequisites.map((item) => `${item.type} ${item.identifier}`).join(", ") || undefined,
			],
		],
		envelope,
		membersHeading: "components",
		members: [
			...inspection.resources.map((resource) => ({
				kind: resource.kind,
				name: resource.name,
				description: resource.description,
				note: [resource.componentId ? `component ${resource.componentId}` : "", resource.valid ? "" : "invalid"]
					.filter(Boolean)
					.join(", "),
			})),
			...inspection.ancillary.map((item) => ({ kind: item.kind, name: item.id, note: item.valid ? "" : "invalid" })),
		],
		diagnostics: [
			...copy.diagnostics,
			...inspection.diagnostics,
			...inspection.resources.flatMap((resource) => resource.diagnostics.map((item) => `${resource.name}: ${item}`)),
		],
	};
}

function catalogInspectView(
	entry: HubEntry,
	candidate: PluginCandidate | undefined,
	record: HubPackRecord | undefined,
	pairs: ReadonlyArray<HubPair>,
	envelope: ReturnType<typeof reviewExtensionEnvelope>,
): InspectView {
	const ref = hubEntryRef(entry);
	const provides = record?.provides ?? entry.provides ?? [];
	const remoteSource = entry.source
		? `${entry.source.repo}@${entry.source.commit.slice(0, 12)} (${entry.source.subdir})`
		: undefined;
	return {
		ref,
		version: entry.version ?? candidate?.manifest?.version,
		description: entry.description || candidate?.manifest?.description,
		facts: [
			["state", `not installed; install with pancode hub install ${ref}`],
			["domain", entry.category ? hubDomainLabel(entry.category) : undefined],
			["lineage", formatLineage(entry.lineage)],
			...pairs.map((pair): [string, string] => ["partner", describeHubPair(entry, pair)]),
			["origin", record ? originLabel(record.origin) : undefined],
			["trust", trustLabel({ ...entry, publisher: hubEntryPublisher(entry) })],
			["source", remoteSource],
			["format", record?.format],
			["requires", entry.requires?.join(", ")],
			["verbs", entry.verbs?.length ? entry.verbs.map((name) => `pancode ${name}`).join(", ") : undefined],
			["egress presets", candidate?.manifest?.pancode.egressPresets?.join(", ")],
			["sha256", candidate?.contentDigest ?? entry.sha256],
			["envelope sha256", envelope?.digest ?? entry.envelopeDigest],
			["mcp sha256", entry.mcpDigest],
		],
		envelope,
		membersHeading: "provides",
		members: provides.map((hint: HubProvidedResource) => ({
			kind: hint.kind,
			name: hint.name,
			description: hint.description,
		})),
		diagnostics: candidate ? candidateDiagnostics(candidate) : [],
	};
}

interface HubCommandOptions {
	cwd: string;
	scope?: PluginScope;
	catalog?: string;
}

async function promptEgressApproval(plan: HubActionPlan): Promise<HubEgressApproval> {
	if (!plan.egress || (plan.egress.action !== "add" && plan.egress.action !== "remove")) return "unattended";
	const list = formatEgressPresetList(plan.egress.presets);
	const question =
		plan.egress.action === "add"
			? `Add ${list} to safety.egress.main.presets in user settings? [y/N] `
			: `Remove ${list} from safety.egress.main.presets in user settings? [y/N] `;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		const answer = (await rl.question(question)).trim().toLowerCase();
		return answer === "y" || answer === "yes" ? "approve" : "decline";
	} finally {
		rl.close();
	}
}

/**
 * One reviewed plan and its outcome lines; the caller decides what follows them. A committed update also
 * returns its pack's CHANGELOG.md sections newer than the version it replaced, up to the one it wrote.
 */
async function runLifecycleStep(
	operation: HubOperation,
	ref: string,
	scope: PluginScope | undefined,
	parsed: Parsed,
	options: HubCommandOptions,
	allowPrompt = true,
): Promise<{ plan: HubActionPlan; apply: HubApplyResult; ok: boolean; changelog: string | null }> {
	const plan = planHubAction({
		operation,
		ref,
		cwd: options.cwd,
		...(scope ? { scope } : {}),
		...(options.catalog ? { catalog: options.catalog } : {}),
		force: parsed.force,
	});
	if (!parsed.json) printStepReviews(plan);
	let egress: HubEgressApproval = "unattended";
	if (
		allowPrompt &&
		!parsed.dryRun &&
		!parsed.json &&
		plan.applicable &&
		(plan.egress?.action === "add" || plan.egress?.action === "remove") &&
		process.stdin.isTTY &&
		process.stdout.isTTY
	) {
		try {
			egress = await promptEgressApproval(plan);
		} catch (error) {
			releaseHubAction(plan);
			throw error;
		}
	}
	const apply = applyHubAction(plan, { dryRun: parsed.dryRun, egress });
	const ok = apply.failed === 0 && (apply.dryRun || plan.applicable);
	const target = plan.steps.at(-1);
	const written = apply.outcomes.find(
		(outcome) =>
			outcome.status === "committed" &&
			outcome.identity.ref === target?.identity.ref &&
			outcome.identity.scope === target.identity.scope,
	);
	const from = target?.versions?.from;
	const to = target?.versions?.to;
	const file = written?.destination && path.join(written.destination, "CHANGELOG.md");
	const sections =
		operation === "update" && file && from && to && existsSync(file) && statSync(file).isFile()
			? changelogSections(readFileSync(file, "utf8"), { from, to })
			: [];
	const changelog =
		sections.length > 0
			? sections.map((section) => [section.heading, ...section.lines].join("\n").trim()).join("\n\n")
			: null;
	if (!parsed.json) {
		for (const outcome of apply.outcomes) {
			const step = plan.steps.find(
				(item) => item.identity.ref === outcome.identity.ref && item.identity.scope === outcome.identity.scope,
			);
			const where = `${outcome.identity.ref} (${outcome.identity.scope})`;
			const because = step?.requiredBy?.length ? `; required by ${step.requiredBy.join(", ")}` : "";
			if (outcome.status === "committed")
				printOk(
					`${verb(operation)} ${where}${step?.source ? ` at ${step.destination} (sha256 ${step.source.sha256})` : ""}${
						outcome.recovery?.packageBackup ? `; recovery ${outcome.recovery.packageBackup}` : ""
					}${because}${outcome.error ? `; verification: ${outcome.error.message}` : ""}`,
				);
			else if (outcome.status === "unattempted") {
				// A dry run of a refused step says it would be refused, in the same CLI words as the real run.
				const state = !parsed.dryRun ? "unattempted" : step?.refusal ? "would refuse" : "planned";
				process.stdout.write(`${state} ${operation} ${where}${step?.refusal ? `: ${step.refusal}` : because}\n`);
			} else {
				// A refusal already names its fix; the generic next step is the TUI review's wording.
				const next = outcome.error?.code === "refused" ? "" : (outcome.error?.next ?? "");
				printError(`${operation} ${where} failed: ${outcome.error?.message ?? "unknown"}${next ? `; ${next}` : ""}`);
			}
		}
		if (apply.egress) process.stdout.write(`${apply.egress.message}\n`);
		if (changelog !== null && target)
			process.stdout.write(
				`what changed in ${target.identity.ref} (${target.identity.scope}) since ${from}:\n${changelog}\n`,
			);
	}
	return { plan, apply, ok, changelog };
}

function printRefreshNote(apply: HubApplyResult, cwd = process.cwd()): void {
	if (!apply.committed) return;
	const refresh = apply.refresh;
	const untrustedProject = apply.outcomes.some(
		(item) =>
			item.status === "committed" &&
			item.identity.scope === "project" &&
			!projectPackagesTrusted(cwd, item.identity.kind === "extension" ? "extensions" : "plugins"),
	);
	const touchedExtension = apply.outcomes.some(
		(item) => item.status === "committed" && item.identity.kind === "extension",
	);
	process.stderr.write(
		refresh.status === "not-applicable"
			? untrustedProject
				? touchedExtension
					? "Project-scope install waits for /trust before it loads; ask the operator to run /trust and /reload in this session.\n"
					: "Project-scope install waits for /trust before it loads; ask the operator to run /trust (then /reload hub) in this session.\n"
				: touchedExtension
					? apply.outcomes.some(
							(item) => item.status === "committed" && item.identity.kind === "extension" && item.identity.scope === "project",
						)
						? "A running session stops the old extension runtime until /trust (for changed project code) and /reload.\n"
						: "A running session stops the old extension runtime until /reload.\n"
					: "A running session picks this up after /reload hub.\n"
			: refresh.status === "failed"
				? `session refresh failed: ${refresh.error}\n`
				: `session resources refreshed (generation ${refresh.generation})\n`,
	);
}

/**
 * Bring every copy its catalog row has moved past up to that row. One copy's
 * refusal does not stop the others, and the exit code still reports it. An
 * extension stays out: each of its updates shows what the code would newly be
 * allowed to reach, which is a review a bulk command would skip.
 */
async function updateEveryCopy(
	parsed: Parsed,
	options: HubCommandOptions,
	emit: (value: unknown) => void,
): Promise<number> {
	const copies = readHubInventory({
		cwd: options.cwd,
		...(options.catalog ? { catalog: options.catalog } : {}),
		include: { resources: false },
	}).copies.filter(
		(copy) => copy.update && copy.update.reason !== "behind-bundled" && (!parsed.scope || copy.scope === parsed.scope),
	);
	const outdated = copies.filter((copy) => copy.kind !== "extension");
	const extensions = copies.filter((copy) => copy.kind === "extension");
	const results: Array<{
		ref: string;
		scope: PluginScope;
		ok: boolean;
		error?: string;
		apply?: HubApplyResult;
		changelog?: string | null;
	}> = [];
	let last: HubApplyResult | undefined;
	for (const copy of outdated) {
		try {
			const { apply, ok, changelog } = await runLifecycleStep("update", copy.ref, copy.scope, parsed, options, false);
			if (apply.committed) last = apply;
			results.push({ ref: copy.ref, scope: copy.scope, ok, apply, changelog });
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!parsed.json) printError(`update ${copy.ref} (${copy.scope}) failed: ${message}`);
			results.push({ ref: copy.ref, scope: copy.scope, ok: false, error: message });
		}
	}
	const ok = results.every((result) => result.ok);
	if (parsed.json)
		emit({ ok, results, skipped: extensions.map((copy) => ({ ref: copy.ref, scope: copy.scope, reason: "extension" })) });
	else {
		if (last) printRefreshNote(last, options.cwd);
		for (const copy of extensions)
			process.stdout.write(
				`skipped ${copy.ref} (${copy.scope}): update it on its own with pancode hub update ${copy.ref} --${copy.scope}\n`,
			);
		if (copies.length === 0) process.stdout.write("every installed pack matches its catalog\n");
	}
	return ok ? 0 : 1;
}

export async function runHubCommand(
	args: ReadonlyArray<string>,
	discoveryOptions: { catalog?: string } = {},
): Promise<number> {
	// Help reads nothing, so it opens no process journal (C15).
	if (args.length > 0 && (args[0] === "--help" || args[0] === "-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	if (args[0] === "inventory" && helpRequested(args.slice(1)))
		return (await import("./skills-inventory.js")).runSkillsInventory(args.slice(1));
	const journal = createProcessJournal(pancodeStateDir(), () =>
		writeDiagnostic("[pancode:telemetry] process journal unavailable; coverage is incomplete\n"),
	);
	let exitCode = 1;
	try {
		exitCode = await executeHubCommand(args, discoveryOptions);
	} finally {
		// A lifecycle command whose process scope did not seal has no durable account, so it cannot report success (#434).
		if (!(await journal.close(exitCode)) && exitCode === 0) exitCode = 1;
	}
	return exitCode;
}

function runHubComponents(parsed: Parsed, options: HubCommandOptions, emit: (value: unknown) => void): number {
	const kind = parsed.kind as HubComponentKind | undefined;
	const query = parsed.positional.join(" ");
	const inventory = readHubInventory({
		cwd: options.cwd,
		include: { packages: false },
		...(kind ? { kinds: [kind] } : {}),
		...(parsed.source ? { sources: [parsed.source] } : {}),
		...(query ? { query } : {}),
		all: parsed.all,
	});
	// A package the loaders refuse has no component rows, so it answers here
	// or the operator reads its absence as "not installed".
	const inactive =
		parsed.source && parsed.source !== "package"
			? []
			: inactiveHubCopies(inventory.copies).filter(
					(copy) => (!kind || copy.kind === kind || copy.kind === "plugin") && (!query || hubQueryMatches(query, copy.name)),
				);
	if (parsed.json) {
		const { packages: _packages, copies: _copies, ...rest } = inventory;
		emit({
			...rest,
			...(inactive.length > 0
				? {
						inactivePackages: inactive.map((copy) => ({
							ref: copy.ref,
							scope: copy.scope,
							state: copy.state,
							remedy: inactiveCopyRemedy(copy),
						})),
					}
				: {}),
		});
		return 0;
	}
	for (const resource of inventory.resources) {
		const owner = resource.owner ? `${resource.owner.ref}@${resource.owner.scope}` : resource.source.class;
		process.stdout.write(
			`${resource.kind}\t${resource.name}\t${owner}\t${originLabel(resource.origin)}\t${resource.availability}\t${resource.invocation ?? ""}\n`,
		);
	}
	for (const copy of inactive)
		process.stdout.write(
			`${copy.kind}\t${copy.name}\t${copy.ref}@${copy.scope}\t${originLabel(copy.origin)}\t${copy.state}\t${inactiveCopyRemedy(copy)}\n`,
		);
	if (query && inventory.resources.length === 0 && inactive.length === 0)
		process.stderr.write(
			`no installed component matches "${query}"; pancode hub search also covers packages you have not installed\n`,
		);
	if (inventory.truncated.resources) process.stderr.write("component list truncated; narrow with --kind or a query\n");
	for (const diagnostic of inventory.diagnostics) process.stderr.write(`${diagnostic}\n`);
	return 0;
}

/** Installed copies only, including copies whose catalog row disappeared and extension details. */
function runHubList(parsed: Parsed, options: HubCommandOptions, emit: (value: unknown) => void): number {
	const kind = parsed.kind as HubEntryKind | undefined;
	const inventory = readHubInventory({
		cwd: options.cwd,
		...(options.catalog ? { catalog: options.catalog } : {}),
		include: { packages: true, copies: true, resources: false },
	});
	const packByKey = new Map(
		listInstalledPlugins(options.cwd, { all: true }).map((item) => [
			`${item.kind ?? "plugin"}:${item.id}@${item.scope}`,
			item,
		]),
	);
	const extByKey = new Map(
		listInstalledExtensions(readServedPlugins, options.cwd, { all: true }).map((item) => [
			`extension:${item.id}@${item.scope}`,
			item,
		]),
	);
	const copies = inventory.copies
		.filter((copy) => {
			if (parsed.scope && copy.scope !== parsed.scope) return false;
			if (kind && copy.kind !== kind) return false;
			if (!parsed.all && !parsed.scope && !copy.effective && copy.state !== "untrusted" && copy.valid && copy.compatible)
				return false;
			return true;
		})
		.map((copy) => {
			const key = `${copy.ref}@${copy.scope}`;
			const ext = copy.kind === "extension" ? extByKey.get(key) : undefined;
			const pack = packByKey.get(key);
			const publisher = copyPublisher(copy.kind, copy.name, copy.scope, options.cwd);
			const trust = copy.state === "untrusted" || ext?.trustBlocked ? ("untrusted" as const) : copy.trust;
			const tools = ext ? extensionTools(ext) : [];
			const diagnostics = ext
				? ext.diagnostics.map((diag) => (diag.path ? `${diag.message}: ${diag.path}` : diag.message))
				: copy.diagnostics;
			return {
				...copy,
				description: ext?.description ?? pack?.description ?? "",
				trust,
				...(publisher ? { publisher } : {}),
				...(ext?.plugin ? { plugin: ext.plugin } : {}),
				...(tools.length > 0 ? { tools } : {}),
				...(ext?.pluginPrompts ? { pluginPrompts: ext.pluginPrompts } : {}),
				...(ext?.pluginSource ? { pluginSource: ext.pluginSource } : {}),
				...(copy.state !== "loadable" && copy.state !== "shadowed" ? { remedy: inactiveCopyRemedy(copy) } : {}),
				diagnostics,
			};
		});
	if (parsed.json) {
		emit({ copies, diagnostics: inventory.diagnostics });
		return 0;
	}
	if (copies.length === 0) {
		process.stdout.write(kind ? `no installed ${kind}s\n` : "no installed packages\n");
		return 0;
	}
	const rows: HubListRow[] = copies.map((copy) => {
		const stateNotes = [
			...(copy.state === "shadowed" && copy.overriddenBy ? [`overridden by ${copy.overriddenBy}`] : []),
			...(copy.update ? [updateLabel(copy.update)] : []),
		];
		const state = stateNotes.length ? `${copy.state} (${stateNotes.join("; ")})` : copy.state;
		const extras = [
			...(copy.plugin ? [`serves plugin:${copy.plugin}`] : []),
			...(copy.tools?.length ? [`tools: ${copy.tools.join(", ")}`] : []),
			...(copy.remedy ? [copy.remedy] : []),
		];
		return {
			cells: [copy.ref, copy.scope, copy.version || "-", state, copy.trust, originLabel(copy.origin)],
			narrowDetail: `${copy.trust}, from ${originLabel(copy.origin)}`,
			extras,
			description: copy.description,
		};
	});
	process.stdout.write(
		formatHubList(["package", "scope", "version", "state", "trust", "origin"], 4, rows, terminalColumns()),
	);
	for (const copy of copies)
		for (const diagnostic of copy.diagnostics) process.stderr.write(`${copy.ref} (${copy.scope}): ${diagnostic}\n`);
	return 0;
}

/** Catalog browse and search: excludes installed-only copies whose catalog row disappeared. */
function runHubSearch(parsed: Parsed, options: HubCommandOptions, emit: (value: unknown) => void): number {
	const kind = parsed.kind as HubEntryKind | undefined;
	const discovery = discoverHub(options);
	const query = parsed.positional.join(" ");
	const inventory = readHubInventory({
		cwd: options.cwd,
		...(options.catalog ? { catalog: options.catalog } : {}),
		include: { resources: false },
		...(kind ? { kinds: [kind] } : {}),
		...(parsed.domain ? { domains: [parsed.domain] } : {}),
		...(parsed.lineage ? { lineages: [parsed.lineage] } : {}),
		...(parsed.provides ? { provides: [parsed.provides] } : {}),
		...(query ? { query } : {}),
	});
	const selected = new Map(inventory.packages.map((record) => [record.ref, record]));
	const entries = discovery.entries.flatMap((entry) => {
		if (entry.origin === "installed") return [];
		if (kind && entry.kind !== kind) return [];
		const record = selected.get(hubEntryRef(entry));
		return record
			? [
					{
						...entry,
						provenance: record.origin,
						copies: record.copies
							.filter((copy) => !options.scope || copy.scope === options.scope)
							.map((copy) => {
								const publisher = copyPublisher(entry.kind, entry.name, copy.scope, options.cwd);
								return publisher ? { ...copy, publisher } : copy;
							}),
						...(record.format ? { format: record.format } : {}),
						...(record.provides ? { provides: record.provides } : {}),
						publisher: hubEntryPublisher(entry),
					},
				]
			: [];
	});
	if (query) {
		const score = (entry: (typeof entries)[number]): number =>
			discoveryScore(
				query,
				entry.name,
				[
					entry.description,
					entry.category ? hubDomainLabel(entry.category) : "",
					entry.lineage ? hubLineageLabel(entry.lineage) : "",
					...(entry.provides ?? []).map((hint) => hint.name),
					...(entry.triggers ?? []),
				].join(" "),
			);
		entries.sort((left, right) => score(right) - score(left));
	}
	if (parsed.json) {
		emit({ entries, diagnostics: discovery.diagnostics });
		return 0;
	}
	const rows: HubListRow[] = entries.map((entry) => {
		const primaryCopy = entry.copies.find((item) => item.state === "loadable") ?? entry.copies[0];
		const columnVersion = primaryCopy?.version ?? entry.version ?? "-";
		const states =
			entry.copies
				.map((item) => {
					const copyVersionDiff = item.version && item.version !== columnVersion ? `${item.version} installed` : undefined;
					const updateText = item.update ? updateLabel(item.update) : undefined;
					const ownPublisher = !("publisher" in item) || item.publisher === entry.publisher || item.publisher === "local";
					const indexDiff =
						!updateText && ownPublisher && entry.version && item.version && entry.version !== item.version
							? `index ${entry.version}`
							: undefined;
					const notes = [
						...("publisher" in item && item.publisher !== entry.publisher ? [`installed from ${item.publisher}`] : []),
						...(copyVersionDiff ? [copyVersionDiff] : []),
						...(updateText ? [updateText] : []),
						...(indexDiff ? [indexDiff] : []),
					];
					return `${item.scope}:${item.state}${notes.length ? ` (${notes.join("; ")})` : ""}`;
				})
				.join(", ") || "available";
		const domain = entry.category ? hubDomainLabel(entry.category) : "-";
		const lineage = entry.lineage ? hubLineageLabel(entry.lineage) : "-";
		const trust = trustLabel(entry);
		return {
			cells: [hubEntryRef(entry), columnVersion, states, domain, lineage, trust],
			narrowDetail: `${domain}; ${lineage}; ${trust}; from ${originLabel(entry.provenance)}`,
			extras: [],
			description: entry.description,
		};
	});
	process.stdout.write(
		formatHubList(["package", "version", "state", "domain", "lineage", "trust"], 3, rows, terminalColumns()),
	);
	if (entries.length === 0) {
		const filters = [
			...(kind ? [`kind ${kind}`] : []),
			...(parsed.domain ? [`domain ${parsed.domain}`] : []),
			...(parsed.lineage ? [`lineage ${parsed.lineage}`] : []),
			...(parsed.provides ? [`provides ${parsed.provides}`] : []),
		];
		const suffix = filters.length > 0 ? ` (${filters.join(", ")})` : "";
		process.stderr.write(query ? `no package matches "${query}"${suffix}\n` : `no catalog packages match${suffix}\n`);
	}
	for (const diagnostic of discovery.diagnostics) process.stderr.write(`${diagnostic}\n`);
	return 0;
}

function runHubInspect(
	ref: string,
	parsed: Parsed,
	options: HubCommandOptions,
	emit: (value: unknown) => void,
): number {
	const local = pluginLocalPath(ref, options.cwd);
	if (existsSync(local)) {
		const candidate = readPluginManifest(local);
		const validation = validateHubPack(local);
		const isExt = candidate.manifest?.pancode.kind === "extension";
		const envelope = isExt ? reviewExtensionEnvelope(local) : null;
		const servedPlugin = isExt ? loadManifestFromRoot(local).manifest?.plugin : undefined;
		if (parsed.json)
			emit({
				...candidate,
				...(servedPlugin ? { plugin: servedPlugin } : {}),
				...(envelope ? { envelope: envelope.envelope, envelopeDigest: envelope.digest } : {}),
			});
		else printInspection(localInspectView(candidate, validation, envelope, servedPlugin));
		return candidate.valid ? 0 : 1;
	}
	const pairsByRef = readHubPairs(options);
	// Precedence is a cross-scope fact: list both scopes first, then narrow
	// to the requested scope, so a user copy shadowed by a project copy never
	// reads as effective.
	const installed = installedCopiesNamed(
		listInstalledPlugins(options.cwd, { all: true }).filter((item) => !parsed.scope || item.scope === parsed.scope),
		ref,
	)[0];
	if (installed) {
		const inspection = inspectHubCopy(ref, { ...options, scope: installed.scope });
		const catalogRecord = readHubInventory({
			cwd: options.cwd,
			...(options.catalog ? { catalog: options.catalog } : {}),
			include: { resources: false, copies: false },
			ref: inspection.copy.ref,
		}).packages[0];
		const pairs = pairsByRef.get(inspection.copy.ref) ?? [];
		const envelope = inspection.copy.kind === "extension" ? reviewExtensionEnvelope(inspection.copy.root) : null;
		if (parsed.json)
			emit({
				...installed,
				hub: {
					...inspection,
					...(catalogRecord?.category ? { category: catalogRecord.category } : {}),
					...(catalogRecord?.lineage ? { lineage: catalogRecord.lineage } : {}),
					...(catalogRecord?.tier ? { tier: catalogRecord.tier } : {}),
					...(catalogRecord?.publisher ? { publisher: catalogRecord.publisher } : {}),
					...(catalogRecord?.license ? { license: catalogRecord.license } : {}),
					...(pairs.length > 0 ? { pairs } : {}),
					...(envelope ? { envelope: envelope.envelope, envelopeDigest: envelope.digest } : {}),
				},
			});
		else printInspection(installedInspectView(installed, inspection, catalogRecord, pairs, envelope));
		return installed.valid ? 0 : 1;
	}
	const entry = resolveHubPack(ref, options);
	const entryRef = hubEntryRef(entry);
	const record = readHubInventory({
		cwd: options.cwd,
		...(options.catalog ? { catalog: options.catalog } : {}),
		include: { resources: false, copies: false },
		ref: entryRef,
	}).packages[0];
	const pairs = pairsByRef.get(entryRef) ?? [];
	const isRemote = entry.source !== undefined || /^[a-z][a-z0-9+.-]*:\/\//iu.test(entry.sourceUrl);
	const localSource = isRemote ? undefined : pluginLocalPath(entry.sourceUrl, options.cwd);
	const candidate = localSource !== undefined ? readPluginManifest(localSource) : undefined;
	const envelope =
		localSource !== undefined && entry.kind === "extension" && existsSync(localSource)
			? reviewExtensionEnvelope(localSource)
			: null;
	if (!parsed.json) {
		printInspection(catalogInspectView(entry, candidate, record, pairs, envelope));
		return candidate ? (candidate.valid ? 0 : 1) : 0;
	}
	const hubMeta = {
		...(record ? { origin: record.origin } : {}),
		...(entry.category ? { category: entry.category } : {}),
		...(entry.lineage ? { lineage: entry.lineage } : {}),
		...(entry.tier ? { tier: entry.tier } : {}),
		publisher: hubEntryPublisher(entry),
		...(entry.license ? { license: entry.license } : {}),
		...(record?.format ? { format: record.format } : {}),
		...(record?.provides || entry.provides ? { provides: record?.provides ?? entry.provides } : {}),
		...(pairs.length > 0 ? { pairs } : {}),
		...(envelope
			? { envelope: envelope.envelope, envelopeDigest: envelope.digest }
			: entry.envelopeDigest
				? { envelopeDigest: entry.envelopeDigest }
				: {}),
		...(entry.mcpDigest ? { mcpDigest: entry.mcpDigest } : {}),
	};
	emit(candidate ? { ...candidate, hub: hubMeta } : { valid: true, entry, hub: hubMeta, diagnostics: [] });
	return candidate ? (candidate.valid ? 0 : 1) : 0;
}

async function runHubValidate(
	ref: string,
	parsed: Parsed,
	options: HubCommandOptions,
	emit: (value: unknown) => void,
): Promise<number> {
	const local = pluginLocalPath(ref, options.cwd);
	if (local.endsWith("SKILL.md")) return (await import("./skills.js")).runSkillValidate(local, parsed.json);
	if (isBareSkillDirectory(local)) {
		const code = (await import("./skills.js")).runSkillValidate(path.join(local, "SKILL.md"), parsed.json);
		if (!parsed.json) process.stderr.write(`${bareSkillRemedy(local)}\n`);
		return code;
	}
	const packageRoot = existsSync(local) && statSync(local).isFile() ? path.dirname(local) : local;
	const result = validateHubPack(packageRoot, {
		cwd: options.cwd,
		authoring: { knownSkills: knownSkillNames(options.cwd) },
	});
	if (parsed.json) emit(result);
	else {
		const name = result.manifest?.name ?? path.basename(packageRoot);
		for (const resource of result.validation.resources)
			for (const diag of resource.diagnostics)
				if (diag.severity === "warning")
					process.stderr.write(`  warning: ${resource.name}: ${diag.message}${diag.path ? ` (${diag.path})` : ""}\n`);
		if (result.valid) {
			const count = result.validation.resources.length;
			printOk(`package ${name} is valid (${count} resource${count === 1 ? "" : "s"} checked)`);
		} else if (!result.manifestValid) {
			printError(`package ${name} manifest is invalid`);
			for (const diag of result.diagnostics)
				process.stderr.write(`  [manifest] ${diag.message}${diag.path ? ` (${diag.path})` : ""}\n`);
		} else if (!result.validation.contentValid) {
			printError(`package ${name} authored content is invalid`);
			for (const diag of result.validation.diagnostics)
				process.stderr.write(`  [${diag.code}] ${diag.message}${diag.path ? ` (${diag.path})` : ""}\n`);
		}
	}
	return result.valid ? 0 : 1;
}

async function executeHubCommand(
	args: ReadonlyArray<string>,
	discoveryOptions: { catalog?: string } = {},
): Promise<number> {
	if (args[0] === "inventory") return (await import("./skills-inventory.js")).runSkillsInventory(args.slice(1));
	if (args[0] === "import") return (await import("./hub-import.js")).runHubImport(args.slice(1));
	let parsed: Parsed;
	try {
		parsed = parse(args);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 2;
	}
	if (parsed.help) {
		process.stdout.write(HELP);
		return 0;
	}
	// A bare group is a usage error (C2): its help goes to stderr with the exit.
	if (!parsed.command) {
		process.stderr.write(HELP);
		return 2;
	}
	// An unknown subcommand is a usage error, never a package reference to resolve (CLI audit 1).
	if (!HUB_COMMANDS.includes(parsed.command)) {
		const message = `unknown subcommand: ${parsed.command}${didYouMean(parsed.command, HUB_COMMANDS)}`;
		writeCliFailure({ path: ["hub"], slug: "unknown_command", message, json: parsed.json });
		return 2;
	}
	try {
		validateParsed(parsed);
	} catch (error) {
		printError(error instanceof Error ? error.message : String(error));
		return 2;
	}
	const installTarget =
		parsed.command === "install" && parsed.positional.length === 1 ? parsed.positional[0] : undefined;
	const localInstall =
		installTarget !== undefined &&
		(existsSync(pluginLocalPath(installTarget, process.cwd())) ||
			path.isAbsolute(installTarget) ||
			/^(?:\.\.?[\\/]|~\/)/u.test(installTarget));
	const localOnlySearch = parsed.command === "search" && (parsed.scope !== undefined || parsed.from !== undefined);
	if (["install", "update", "search"].includes(parsed.command) && !localInstall && !localOnlySearch) {
		// A refusal leaves the kept index in place; the command continues from it.
		const note = await autoRefreshRemoteIndex().catch((err: unknown) =>
			err instanceof Error ? err.message : String(err),
		);
		if (note) writeDiagnostic(`[pancode:hub] ${note}\n`);
	}
	const options = {
		cwd: process.cwd(),
		...(parsed.scope ? { scope: parsed.scope } : {}),
		...discoveryOptions,
		...(parsed.from ? { catalog: parsed.from } : {}),
	};
	const emit = (value: unknown): void => {
		process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
	};
	try {
		if (parsed.command === "components") return runHubComponents(parsed, options, emit);
		if (parsed.command === "list") {
			if (parsed.positional.length) throw new Error("hub list takes no arguments");
			return runHubList(parsed, options, emit);
		}
		if (parsed.command === "search") return runHubSearch(parsed, options, emit);
		if (parsed.command === "refresh") {
			if (parsed.positional.length) throw new Error("hub refresh takes no arguments");
			const result = await refreshRemoteIndex();
			if (parsed.json) emit(result.ok ? { ok: true, changed: result.changed, state: result.state } : result);
			else if (result.ok)
				printOk(
					`The hub index sequence ${result.state.indexSequence} ${result.changed ? "verified and kept" : "verified, unchanged"}; expires ${result.state.expires}`,
				);
			else printError(describeRefusal(result));
			return result.ok ? 0 : 1;
		}
		if (parsed.command === "status") {
			if (parsed.positional.length) throw new Error("hub status takes no arguments");
			const state = readHubTrustState();
			const refusal = readHubTrustRefusal();
			const status = {
				url: configuredHubIndexUrl(),
				rootKey: HUB_ROOT_PUBLIC_KEYS.length > 0,
				indexSequence: state?.indexSequence ?? null,
				certificateSequence: state?.certificateSequence ?? null,
				keyId: state?.keyId ?? null,
				commit: state?.commit ?? null,
				expires: state?.expires ?? null,
				expired: state ? !(Date.now() < Date.parse(state.expires)) : null,
				verifiedAt: state?.verifiedAt ?? null,
				revocations: revokedHubDigests().size,
				lastRefusal: refusal ?? null,
			};
			if (parsed.json) emit(status);
			else {
				const rows: Array<[string, string]> = [
					["index", status.url || "off"],
					["root key", status.rootKey ? "present" : "none in this build"],
					["index sequence", status.indexSequence === null ? "none verified" : String(status.indexSequence)],
					["certificate sequence", status.certificateSequence === null ? "none" : String(status.certificateSequence)],
					["signing key", status.keyId ?? "none"],
					["commit", status.commit ?? "none"],
					["expires", status.expires ? `${status.expires}${status.expired ? " (expired)" : ""}` : "none"],
					["verified at", status.verifiedAt ?? "never"],
					["revocations", String(status.revocations)],
					["last refusal", refusal ? `${refusal.at} ${refusal.reason}: ${refusal.message}` : "none"],
				];
				for (const [label, value] of rows) process.stdout.write(`${label}: ${value}\n`);
			}
			return 0;
		}
		if (parsed.command === "sync" || parsed.command === "push") {
			if (parsed.positional.length) throw new Error(`hub ${parsed.command} takes no arguments`);
			await syncHub(parsed.command);
			if (parsed.json) process.stdout.write(`${JSON.stringify(jsonDocument({ ok: true, direction: parsed.command }))}\n`);
			else printOk(`hub ${parsed.command} complete`);
			return 0;
		}
		if (parsed.command === "remote") {
			if (parsed.positional.length !== 2 || parsed.positional[0] !== "confirm")
				throw new Error("hub remote confirm requires a URL");
			const url = confirmHubRemote(parsed.positional[1] as string);
			if (parsed.json) emit({ ok: true, remote: url });
			else printOk(`confirmed hub remote ${url}`);
			return 0;
		}
		const ref = parsed.positional[0];
		if (parsed.command === "update" && parsed.all) {
			if (ref) throw new Error("hub update takes a package reference or --all, not both");
			return await updateEveryCopy(parsed, options, emit);
		}
		if (parsed.command === "drift" && !ref) {
			const results = listInstalledPlugins(options.cwd, { ...options, all: true }).map((item) => ({
				id: item.id,
				kind: item.kind ?? "plugin",
				scope: item.scope,
				...hubEntryDrift({ kind: item.kind ?? "plugin", name: item.id }, { ...options, scope: item.scope }),
			}));
			if (parsed.json) emit({ results });
			else if (results.length === 0) process.stdout.write("no installed packages\n");
			else for (const item of results) printDrift(`${item.kind}:${item.id} (${item.scope})`, item);
			return results.some((item) => item.status !== "clean") ? 1 : 0;
		}
		if (!ref || parsed.positional.length !== 1)
			throw new Error(`hub ${parsed.command} requires one path or package reference`);
		if (parsed.command === "register") {
			const entry = registerHubPack(ref, { ...options, force: parsed.force });
			if (parsed.json) emit({ ok: true, entry });
			else
				printOk(
					`registered ${hubEntryRef(entry)}${entry.version ? ` ${entry.version}` : ""} from ${entry.sourceUrl}; install it with \`pancode hub install ${hubEntryRef(entry)}\``,
				);
			return 0;
		}
		if (parsed.command === "package") {
			const packaged = packageBareSkill(pluginLocalPath(ref, options.cwd), { force: parsed.force, dryRun: parsed.dryRun });
			if (parsed.json) emit({ ok: true, ...packaged });
			else {
				if (parsed.dryRun) process.stdout.write(packaged.manifest);
				else printOk(`wrote ${packaged.manifestPath}`);
				for (const note of packaged.identity.notes) process.stderr.write(`${note}\n`);
				if (!parsed.dryRun)
					process.stderr.write(
						`Check it with pancode hub validate ${path.dirname(packaged.manifestPath)}, then install it with pancode hub install ${path.dirname(packaged.manifestPath)}.\n`,
					);
			}
			return 0;
		}
		if (parsed.command === "validate") return await runHubValidate(ref, parsed, options, emit);
		if (parsed.command === "inspect") return runHubInspect(ref, parsed, options, emit);
		if (HUB_OPERATIONS.includes(parsed.command as HubOperation)) {
			const operation = parsed.command as HubOperation;
			const { plan, apply, ok, changelog } = await runLifecycleStep(operation, ref, parsed.scope, parsed, options);
			const binaries = apply.dryRun
				? []
				: await syncHubPackBinaries(apply, options.cwd, (message) => {
						if (!parsed.json) process.stderr.write(`${message}\n`);
					});
			for (const failure of binaries) printError(failure.message);
			const commandOk = ok && binaries.length === 0;
			if (parsed.json) {
				// The package receipt stands even if a subsequent pinned program download failed.
				emit({
					...lifecycleJson(operation, plan, apply, ok, changelog),
					ok: commandOk,
					...(binaries.length > 0 ? { binaryFailures: binaries } : {}),
				});
			} else printRefreshNote(apply, options.cwd);
			return commandOk ? 0 : 1;
		}
		if (parsed.command === "drift") {
			const entry = resolveInstalledHubEntry(ref, options);
			const result = hubEntryDrift(entry, { ...options, scope: entry.scope });
			if (parsed.json) emit(result);
			else printDrift(`${hubEntryRef(entry)} (${entry.scope})`, result);
			return result.status === "clean" ? 0 : 1;
		}
		throw new Error(`unknown hub command: ${parsed.command}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (parsed.json) emit({ ok: false, error: message });
		else printError(message);
		return 1;
	}
}

interface HubListRow {
	cells: ReadonlyArray<string>;
	narrowDetail: string;
	extras: ReadonlyArray<string>;
	description: string;
}

/**
 * `hub list` and `hub search` as a table: one row of facts per entry, and the first sentence of its description on an
 * indented line under it, cut to the terminal so a long description never wraps across the table. Trailing metadata
 * columns move to an indented line when the full table is wider than the terminal.
 */
function formatHubList(
	headers: ReadonlyArray<string>,
	narrowColumns: number,
	rows: ReadonlyArray<HubListRow>,
	width: number,
): string {
	if (rows.length === 0) return "";
	const table = (cells: ReadonlyArray<ReadonlyArray<string>>) => formatColumns(cells).trimEnd().split("\n");
	let lines = table([headers, ...rows.map((row) => row.cells)]);
	const wide = lines.every((line) => line.length <= width);
	if (!wide) lines = table([headers.slice(0, narrowColumns), ...rows.map((row) => row.cells.slice(0, narrowColumns))]);
	const out = [lines[0] ?? ""];
	const limit = Math.max(20, width - 2);
	for (const [index, row] of rows.entries()) {
		out.push((lines[index + 1] ?? "").trimEnd());
		if (!wide && row.narrowDetail) out.push(`  ${truncate(row.narrowDetail, limit)}`);
		for (const extra of row.extras) out.push(`  ${truncate(extra, limit)}`);
		const summary = firstSentence(row.description);
		if (summary) out.push(`  ${truncate(summary, limit)}`);
	}
	return `${out.join("\n")}\n`;
}

function firstSentence(text: string): string {
	const flat = text.replace(/\s+/gu, " ").trim();
	const end = flat.search(/[.!?](?= [A-Z(])/u);
	return end === -1 ? flat : flat.slice(0, end + 1);
}
