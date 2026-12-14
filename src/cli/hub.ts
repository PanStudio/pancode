// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { changelogSections } from "../core/changelog.js";
import { writeDiagnostic } from "../core/diagnostics.js";
import { GLYPH } from "../core/glyphs.js";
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
import { loadManifestFromRoot } from "../domains/extensions/index.js";
import {
	catalogMatchesCopy,
	confirmHubRemote,
	discoverHub,
	type HubEntry,
	hubEntryPublisher,
	hubEntryRef,
	observeHubDrift,
	registerHubPack,
	resolveHubPack,
	searchHubCatalog,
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
	classifyHubOrigin,
	type HubComponentSourceClass,
	type HubCopyUpdate,
	type HubOrigin,
	hubQueryMatches,
	inactiveCopyRemedy,
	inactiveHubCopies,
	inspectHubCopy,
	readHubInventory,
} from "../domains/hub/hub-inventory.js";
import { HUB_PQ_ROOT_PUBLIC_KEYS, HUB_ROOT_PUBLIC_KEYS } from "../domains/hub/hub-keys.js";
import {
	installedCopiesNamed,
	listHubDriftTargets,
	listInstalledHubPacks as listInstalledPlugins,
	listOperatorCopies,
} from "../domains/hub/hub-packs.js";
import { describeHubPair, type HubPair, pairsForTarget } from "../domains/hub/hub-pairing.js";
import {
	autoRefreshRemoteIndex,
	configuredHubIndexUrl,
	describeRefusal,
	readHubTrustRefusal,
	readHubTrustState,
	refreshRemoteIndex,
} from "../domains/hub/hub-trust.js";
import { type HubPackValidationResult, validateHubPack } from "../domains/hub/hub-validation.js";
import { delistedHubCopyNotice } from "../domains/hub/index.js";
import { bareSkillRemedy, isBareSkillDirectory, packageBareSkill } from "../domains/hub/skills/bare-skill.js";
import { knownSkillNames } from "../domains/hub/skills/marketplace.js";
import { HUB_VERIFIED_LICENSES, pluginLocalPath } from "../domains/plugins/catalog.js";
import {
	type HubComponentKind,
	type HubEntryKind,
	type HubProvidedResource,
	isHubComponentKind,
	isHubKind,
} from "../domains/plugins/hub-types.js";
import type { PluginScope } from "../domains/plugins/index.js";
import { createProcessJournal } from "../domains/telemetry/process-journal.js";
import { formatColumns, printError, printOk } from "./argv.js";
import { didYouMean } from "./lib/did-you-mean.js";
import { parseCommandFlags } from "./lib/flags.js";
import { helpRequested } from "./lib/help.js";
import { jsonDocument, writeCliFailure } from "./lib/json-out.js";
import { leaves as hubLeaves } from "./specs/hub.js";
import { terminalColumns, truncate, wrapPlain } from "./text-layout.js";

const HELP = `pancode hub <command>

Package manager for skills, plugins, and extensions. Plugins may also carry
agents, prompts, and playbooks.
Common: pancode hub search [query], pancode hub list, pancode hub install <ref>.

Commands:
${hubLeaves.map((leaf) => `  pancode ${leaf.usage}`).join("\n")}

Discovery: search browses the catalog (no query lists all; --kind selects
  skill|plugin|extension; --domain, --lineage, and --provides filter by domain,
  provenance, or provided component; --from or --user|--project skips refresh).
  list shows installed copies only (--all includes shadowed copies; never fetches).
  inspect prints contents, domain, lineage, partner, and review facts offline.
Lifecycle: install and register default to user scope; other changes target the
  project copy when present, or the scope selected by --user|--project. --force
  (-f) overwrites an existing copy or manifest; --dry-run plans without writes.
  update --all updates outdated copies except extensions, which review singly.
  Running sessions pick up changes after /reload hub (or /reload for extensions).
Checks & inventory: drift checks installed digests and sources and fails on
  drift; components lists discovered runtime resources; inventory reports skill
  admission (--json emits the bounded, body-free v1 document).
Trust & sync: refresh verifies signed remote indexes (auto-refreshed after 6h
  on install, update, and official search); status shows kept sequences, expiry,
  and revocations. import adopts portable/Claude/Codex plugins or bare skills as
  foreign trust; package writes plugin.json for a bare skill. sync/push need
  integrations.hub.sync and hub remote confirm <url>.
`;
/** Publisher, tier and licence; a licence outside the verified allowlist is labelled so it reads as a fact to check. */
function trustLabel(facts: Pick<HubEntry, "publisher" | "tier" | "license" | "sourceUrl" | "source">): string {
	const licence =
		facts.license === undefined
			? undefined
			: facts.tier !== "core" && !HUB_VERIFIED_LICENSES.has(facts.license)
				? `licence: ${facts.license}`
				: facts.license;
	return [hubEntryPublisher(facts), facts.tier, licence].filter((part) => part !== undefined).join(" ");
}

/** One short operator label per origin; details stay in the JSON record. */
function originLabel(origin: HubOrigin): string {
	switch (origin.kind) {
		case "bundled":
			return "bundled";
		case "remote":
			return `remote ${origin.url}`;
		case "local":
			return origin.host
				? `local (${origin.host}) ${origin.path ?? ""}`
				: origin.ref
					? `${origin.catalog ?? "operator"} catalog (${origin.ref})`
					: `local ${origin.path ?? ""}`;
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
	if (lineage.kind === "synthesized") {
		const sources = lineage.upstreams.length > 0 ? `from ${lineage.upstreams.join(", ")}; ` : "";
		return `${hubLineageLabel(lineage)} (${sources}${lineage.contribution})`;
	}
	return `${hubLineageLabel(lineage)} (${lineage.publisher}, ${lineage.source})`;
}

type ProvidesFilter = HubComponentKind | "mcp";

interface Parsed {
	command?: string;
	positional: string[];
	scope?: PluginScope;
	kind?: string;
	domain?: HubDomain;
	lineage?: HubLineageKind;
	provides?: ProvidesFilter;
	source?: HubComponentSourceClass;
	from?: string;
	all: boolean;
	force: boolean;
	json: boolean;
	help: boolean;
	dryRun: boolean;
}
function parse(args: ReadonlyArray<string>): Parsed {
	const parsed = parseCommandFlags(args, {
		help: { kind: "boolean", short: "h" },
		json: { kind: "boolean" },
		all: { kind: "boolean" },
		force: { kind: "boolean", short: "f" },
		"dry-run": { kind: "boolean" },
		user: { kind: "boolean" },
		project: { kind: "boolean" },
		kind: { kind: "value" },
		domain: { kind: "value" },
		lineage: { kind: "value" },
		provides: { kind: "value" },
		source: { kind: "value" },
		from: { kind: "value" },
	});
	if (!parsed.ok) throw new Error(parsed.message);
	const { flags } = parsed;
	const [command, ...positional] = parsed.positional;
	if (flags.user && flags.project) throw new Error("--user and --project are mutually exclusive");
	const scope: PluginScope | undefined = flags.user ? "user" : flags.project ? "project" : undefined;
	if (flags.kind !== undefined && (flags.kind.length === 0 || flags.kind.startsWith("-"))) {
		throw new Error("--kind requires a value");
	}
	let domain: HubDomain | undefined;
	if (flags.domain !== undefined) {
		if (!isHubDomain(flags.domain)) throw new Error(`--domain requires ${HUB_DOMAINS.join(", ")}`);
		domain = flags.domain;
	}
	let lineage: HubLineageKind | undefined;
	if (flags.lineage !== undefined) {
		if (!(HUB_LINEAGE_KINDS as readonly string[]).includes(flags.lineage)) {
			throw new Error(`--lineage requires ${HUB_LINEAGE_KINDS.join(", ")}`);
		}
		lineage = flags.lineage as HubLineageKind;
	}
	let provides: ProvidesFilter | undefined;
	if (flags.provides !== undefined) {
		if (!isHubComponentKind(flags.provides) && flags.provides !== "mcp") {
			throw new Error("--provides requires skill, agent, prompt, playbook, or mcp");
		}
		provides = flags.provides as ProvidesFilter;
	}
	let source: HubComponentSourceClass | undefined;
	if (flags.source !== undefined) {
		if (!["core", "package", "user", "project", "compat"].includes(flags.source)) {
			throw new Error("--source requires core, package, user, project, or compat");
		}
		source = flags.source as HubComponentSourceClass;
	}
	if (flags.from !== undefined && (flags.from.length === 0 || flags.from.startsWith("-"))) {
		throw new Error("--from requires an index path");
	}
	return {
		...(command !== undefined ? { command } : {}),
		positional,
		...(scope !== undefined ? { scope } : {}),
		...(flags.kind !== undefined ? { kind: flags.kind } : {}),
		...(domain !== undefined ? { domain } : {}),
		...(lineage !== undefined ? { lineage } : {}),
		...(provides !== undefined ? { provides } : {}),
		...(source !== undefined ? { source } : {}),
		...(flags.from !== undefined ? { from: flags.from } : {}),
		all: flags.all === true,
		force: flags.force === true,
		json: flags.json === true,
		help: flags.help === true,
		dryRun: flags["dry-run"] === true,
	};
}

function validateParsed(p: Parsed, c: string): void {
	if (p.kind !== undefined) {
		if (c === "components" && !isHubComponentKind(p.kind))
			throw new Error("hub components --kind requires skill, agent, prompt, or playbook");
		if ((c === "list" || c === "search") && !isHubKind(p.kind))
			throw new Error(`hub ${c} --kind requires skill, plugin, or extension`);
		if (!["list", "search", "components"].includes(c))
			throw new Error("--kind applies to hub list, search, and components");
	}
	if ((p.domain || p.lineage || p.provides) && c !== "search")
		throw new Error(`${p.domain ? "--domain" : p.lineage ? "--lineage" : "--provides"} applies to hub search`);
	if (p.source && c !== "components") throw new Error("--source applies to hub components");
	if (p.all && !["list", "components", "update"].includes(c))
		throw new Error("--all applies to hub list, components, and update");
	if (p.dryRun && c !== "package" && !HUB_OPERATIONS.includes(c as HubOperation))
		throw new Error("--dry-run is supported only for hub install, update, enable, disable, remove and package");
}

/** Every `pancode hub` subcommand, derived from the canonical leaf specs; `inventory` and `import` route before parsing. */
const HUB_COMMANDS: ReadonlyArray<string> = [...new Set(hubLeaves.map((leaf) => leaf.path[1] as string))];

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

function validationDiagnostics(validation: HubPackValidationResult): string[] {
	return [
		...validation.diagnostics.map((d) => `${d.type}: ${d.message}${d.path ? ` (${d.path})` : ""}`),
		...validation.validation.diagnostics.map(
			(d) => `${d.severity}: [${d.code}] ${d.message}${d.path ? ` (${d.path})` : ""}`,
		),
	];
}

function indentedProse(text: string, indent: number, width: number): string[] {
	const prose = text.endsWith("…") ? `${text.slice(0, -1)}${GLYPH.ellipsis}` : text;
	const pad = " ".repeat(indent);
	return wrapPlain(prose, Math.max(20, width - indent), indent).map((line, i) => (i === 0 ? `${pad}${line}` : line));
}

function printInspection(view: InspectView): void {
	const width = terminalColumns();
	const lines = [`${view.ref}${view.version ? ` ${view.version}` : ""}`];
	if (view.description) lines.push(...indentedProse(view.description, 2, width));
	for (const [label, value] of view.facts) if (value) lines.push(`${label}: ${value}`);
	if (view.envelope) {
		lines.push(
			"capability envelope:",
			...envelopeLines(view.envelope.envelope, view.envelope.id).map((l) => `  ${l}`),
			`  ${ENVELOPE_SEAT_BELT}`,
		);
	}
	if (view.members.length > 0) {
		lines.push(`${view.membersHeading}:`);
		for (const member of view.members) {
			lines.push(`  ${member.kind} ${member.name}${member.note ? ` (${member.note})` : ""}`);
			if (member.description) lines.push(...indentedProse(member.description, 4, width));
		}
	}
	if (view.diagnostics.length > 0) lines.push("diagnostics:", ...view.diagnostics.map((d) => `  ${d}`));
	process.stdout.write(`${lines.join("\n")}\n`);
}

function resourceMembers(validation: HubPackValidationResult) {
	return validation.validation.resources.map((r) => ({
		kind: r.kind,
		name: r.name,
		description: r.description,
		note: r.valid ? undefined : "invalid",
	}));
}

function validationJson(validation: HubPackValidationResult, valid = validation.valid) {
	return {
		path: validation.path,
		valid,
		manifestValid: validation.manifestValid,
		contentValid: validation.validation.contentValid,
		...(validation.manifest ? { manifest: validation.manifest } : {}),
		...(validation.contentDigest ? { contentDigest: validation.contentDigest } : {}),
		resources: validation.validation.resources,
	};
}

function catalogFacts(entry: HubEntry) {
	return {
		ref: hubEntryRef(entry),
		...(entry.version ? { version: entry.version } : {}),
		...(entry.category ? { category: entry.category } : {}),
		...(entry.lineage ? { lineage: entry.lineage } : {}),
		...(entry.tier ? { tier: entry.tier } : {}),
		publisher: hubEntryPublisher(entry),
		...(entry.license ? { license: entry.license } : {}),
		...(entry.sha256 ? { sha256: entry.sha256 } : {}),
	};
}

interface HubCommandOptions {
	cwd: string;
	scope?: PluginScope;
	catalog?: string;
}

function readCommandCatalog(options: HubCommandOptions) {
	const discovery = discoverHub({ ...options, includeInstalled: false });
	return { ...discovery, byRef: new Map(discovery.entries.map((entry) => [hubEntryRef(entry), entry])) };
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
			if (outcome.status === "committed") {
				const past = operation === "install" ? "installed" : operation === "update" ? "updated" : `${operation}d`;
				printOk(
					`${past} ${where}${step?.source ? ` at ${step.destination} (sha256 ${step.source.sha256})` : ""}${
						outcome.recovery?.packageBackup ? `; recovery ${outcome.recovery.packageBackup}` : ""
					}${because}${outcome.error ? `; verification: ${outcome.error.message}` : ""}`,
				);
			} else if (outcome.status === "unattempted") {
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
	const catalog = readCommandCatalog(options);
	const allCopies = listOperatorCopies({
		cwd: options.cwd,
		...(parsed.scope ? { scope: parsed.scope } : {}),
		all: true,
		catalogByRef: catalog.byRef,
	});
	const copies = allCopies.filter((copy) => copy.update && copy.update.reason !== "behind-bundled");
	const delisted = allCopies.flatMap((copy) => {
		const message = delistedHubCopyNotice(copy, copy.record, catalog.entries);
		return message ? [{ ref: copy.ref, scope: copy.scope, message }] : [];
	});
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
		emit({
			ok,
			results,
			skipped: extensions.map((copy) => ({ ref: copy.ref, scope: copy.scope, reason: "extension" })),
			delisted,
		});
	else {
		if (last) printRefreshNote(last, options.cwd);
		for (const copy of extensions)
			process.stdout.write(
				`skipped ${copy.ref} (${copy.scope}): update it on its own with pancode hub update ${copy.ref} --${copy.scope}\n`,
			);
		for (const entry of delisted) process.stdout.write(`${entry.message}\n`);
		if (copies.length === 0 && delisted.length === 0)
			process.stdout.write("every installed package matches its catalog\n");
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
						inactivePackages: inactive.map((c) => ({
							ref: c.ref,
							scope: c.scope,
							state: c.state,
							remedy: inactiveCopyRemedy(c),
						})),
					}
				: {}),
		});
		return 0;
	}
	for (const r of inventory.resources)
		process.stdout.write(
			`${r.kind}\t${r.name}\t${r.owner ? `${r.owner.ref}@${r.owner.scope}` : r.source.class}\t${originLabel(r.origin)}\t${r.availability}\t${r.invocation ?? ""}\n`,
		);
	for (const c of inactive)
		process.stdout.write(
			`${c.kind}\t${c.name}\t${c.ref}@${c.scope}\t${originLabel(c.origin)}\t${c.state}\t${inactiveCopyRemedy(c)}\n`,
		);
	if (query && inventory.resources.length === 0 && inactive.length === 0)
		process.stderr.write(
			`no installed component matches "${query}"; pancode hub search also covers packages you have not installed\n`,
		);
	if (inventory.truncated.resources || inventory.truncated.copies)
		process.stderr.write("component list truncated; narrow with --kind or a query\n");
	for (const diagnostic of inventory.diagnostics) process.stderr.write(`${diagnostic}\n`);
	return 0;
}

/** Installed copies only, enumerated unboundedly in one pass, including copies whose catalog row disappeared. */
function runHubList(parsed: Parsed, options: HubCommandOptions, emit: (value: unknown) => void): number {
	const kind = parsed.kind as HubEntryKind | undefined;
	const catalog = readCommandCatalog(options);
	const copies = listOperatorCopies({
		cwd: options.cwd,
		...(kind ? { kind } : {}),
		...(parsed.scope ? { scope: parsed.scope } : {}),
		all: parsed.all,
		catalogByRef: catalog.byRef,
	});
	if (parsed.json) {
		emit({ copies: copies.map(({ pack: _p, record: _r, ...wire }) => wire), diagnostics: catalog.diagnostics });
		return 0;
	}
	if (copies.length === 0) {
		process.stdout.write(kind ? `no installed ${kind}s\n` : "no installed packages\n");
		return 0;
	}
	const rows: HubListRow[] = copies.map((copy) => {
		const notes = [
			...(copy.state === "shadowed" && copy.overriddenBy ? [`overridden by ${copy.overriddenBy}`] : []),
			...(copy.update ? [updateLabel(copy.update)] : []),
		];
		return {
			cells: [
				copy.ref,
				copy.scope,
				copy.version || "-",
				notes.length ? `${copy.state} (${notes.join("; ")})` : copy.state,
				copy.trust,
				originLabel(copy.origin),
			],
			narrowDetail: `${copy.trust}, from ${originLabel(copy.origin)}`,
			extras: [
				...(copy.plugin ? [`serves plugin:${copy.plugin}`] : []),
				...(copy.tools?.length ? [`tools: ${copy.tools.join(", ")}`] : []),
				...(copy.remedy ? [copy.remedy] : []),
			],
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

/** Catalog browse and search over the full catalog with no silent truncation. */
function runHubSearch(parsed: Parsed, options: HubCommandOptions, emit: (value: unknown) => void): number {
	const kind = parsed.kind as HubEntryKind | undefined;
	const query = parsed.positional.join(" ");
	const { entries, diagnostics } = searchHubCatalog({
		...options,
		...(kind ? { kind } : {}),
		...(parsed.domain ? { domain: parsed.domain } : {}),
		...(parsed.lineage ? { lineage: parsed.lineage } : {}),
		...(parsed.provides ? { provides: parsed.provides } : {}),
		...(query ? { query } : {}),
	});
	if (parsed.json) {
		emit({ entries, diagnostics });
		return 0;
	}
	const rows: HubListRow[] = entries.map((entry) => {
		const version =
			(entry.copies.find((c) => c.state === "loadable") ?? entry.copies[0])?.version ?? entry.version ?? "-";
		const states =
			entry.copies
				.map((c) => {
					const ownPub = !c.publisher || c.publisher === entry.publisher || c.publisher === "local";
					const notes = [
						...(c.publisher && c.publisher !== entry.publisher ? [`installed from ${c.publisher}`] : []),
						...(c.version && c.version !== version ? [`${c.version} installed`] : []),
						...(c.update
							? [updateLabel(c.update)]
							: ownPub && entry.version && c.version && entry.version !== c.version
								? [`index ${entry.version}`]
								: []),
					];
					return `${c.scope}:${c.state}${notes.length ? ` (${notes.join("; ")})` : ""}`;
				})
				.join(", ") || "available";
		const [domain, lineage, trust] = [
			entry.category ? hubDomainLabel(entry.category) : "-",
			entry.lineage ? hubLineageLabel(entry.lineage) : "-",
			trustLabel(entry),
		];
		return {
			cells: [hubEntryRef(entry), version, states, domain, lineage, trust],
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
			kind && `kind ${kind}`,
			parsed.domain && `domain ${parsed.domain}`,
			parsed.lineage && `lineage ${parsed.lineage}`,
			parsed.provides && `provides ${parsed.provides}`,
		].filter(Boolean);
		const suffix = filters.length > 0 ? ` (${filters.join(", ")})` : "";
		process.stderr.write(query ? `no package matches "${query}"${suffix}\n` : `no catalog packages match${suffix}\n`);
	}
	for (const diagnostic of diagnostics) process.stderr.write(`${diagnostic}\n`);
	return 0;
}

function partnerFacts(self: Pick<HubEntry, "kind" | "name">, pairs: ReadonlyArray<HubPair>): Array<[string, string]> {
	return pairs.map((pair) => ["partner", describeHubPair(self, pair)]);
}

function runHubInspect(
	ref: string,
	parsed: Parsed,
	options: HubCommandOptions,
	emit: (value: unknown) => void,
): number {
	const finish = (ok: boolean, json: unknown, view: InspectView): number => {
		if (parsed.json) emit(json);
		else printInspection(view);
		return ok ? 0 : 1;
	};
	const originFacts = (origin: HubOrigin, format: string | undefined): Array<[string, string | undefined]> => [
		["origin", originLabel(origin)],
		["catalog", origin.kind === "remote" || origin.kind === "local" ? origin.catalog : undefined],
		["format", format],
	];
	const local = pluginLocalPath(ref, options.cwd);
	if (existsSync(local)) {
		const v = validateHubPack(local, { cwd: options.cwd });
		const m = v.manifest;
		const isExt = m?.pancode.kind === "extension";
		const envelope = isExt ? reviewExtensionEnvelope(local) : null;
		const served = isExt ? loadManifestFromRoot(local).manifest?.plugin : undefined;
		return finish(
			v.valid,
			{
				...validationJson(v),
				...(served ? { plugin: served } : {}),
				...(envelope ? { envelope: envelope.envelope, envelopeDigest: envelope.digest } : {}),
				diagnostics: [...v.diagnostics, ...v.validation.diagnostics],
			},
			{
				ref: m ? `${m.pancode.kind ?? "plugin"}:${m.name}` : v.path,
				version: m?.version,
				description: m?.description,
				facts: [
					["state", v.valid ? "local directory, not installed" : "local directory, invalid"],
					["path", v.path],
					["partner", served ? `serves plugin:${served}` : undefined],
					["licence", m?.license],
					["resources", m ? Object.keys(m.pancode.resources).join(", ") : undefined],
					["requires", m?.pancode.requires?.join(", ")],
					["egress presets", m?.pancode.egressPresets?.join(", ")],
					["sha256", v.contentDigest],
					["envelope sha256", envelope?.digest],
				],
				envelope,
				membersHeading: "components",
				members: resourceMembers(v),
				diagnostics: validationDiagnostics(v),
			},
		);
	}
	const catalog = readCommandCatalog(options);
	const allCopies = listOperatorCopies({ cwd: options.cwd, all: true, catalogByRef: catalog.byRef });
	const allPacks = allCopies.map((c) => c.pack);
	const matched = installedCopiesNamed(
		parsed.scope ? allPacks.filter((p) => p.scope === parsed.scope) : allPacks,
		ref,
	)[0];
	const installed = matched ? allCopies.find((c) => c.pack === matched) : undefined;
	if (installed) {
		const catalogEntry = catalog.byRef.get(installed.ref);
		const inspection = inspectHubCopy(ref, {
			...options,
			scope: installed.scope,
			pack: installed.pack,
			...(installed.record ? { record: installed.record } : {}),
			catalogEntry,
			catalogEntries: catalog.entries,
		});
		const copy = inspection.copy;
		const ok = installed.valid && inspection.valid;
		const verified = catalogMatchesCopy(catalogEntry, installed) ? catalogEntry : undefined;
		const catalogAlt = catalogEntry && !verified ? catalogEntry : undefined;
		const pairs = pairsForTarget(installed, catalog.entries, allPacks, verified !== undefined);
		const catalogPairs = catalogAlt ? pairsForTarget(catalogAlt, catalog.entries, allPacks, true) : [];
		const envelope = installed.kind === "extension" ? reviewExtensionEnvelope(installed.root) : null;
		const projection = { valid: ok, trust: installed.trust, ...(installed.trustBlocked ? { trustBlocked: true } : {}) };
		const altText = catalogAlt
			? `${hubEntryRef(catalogAlt)}${catalogAlt.version ? ` ${catalogAlt.version}` : ""} (${trustLabel(catalogAlt)}${catalogAlt.lineage ? `, ${hubLineageLabel(catalogAlt.lineage)}` : ""})${catalogPairs.length > 0 ? `; partner ${catalogPairs.map((p) => p.ref).join(", ")}` : ""}`
			: undefined;
		return finish(
			ok,
			{
				...installed.pack,
				...projection,
				hub: {
					...inspection,
					copy: { ...copy, ...projection },
					...(verified ? catalogFacts(verified) : {}),
					...(catalogAlt
						? {
								catalogAlternative: {
									...catalogFacts(catalogAlt),
									...(catalogPairs.length > 0 ? { pairs: catalogPairs } : {}),
								},
							}
						: {}),
					...(pairs.length > 0 ? { pairs } : {}),
					...(envelope ? { envelope: envelope.envelope, envelopeDigest: envelope.digest } : {}),
					...(installed.remedy ? { remedy: installed.remedy } : {}),
				},
			},
			{
				ref: copy.ref,
				version: copy.version,
				description: installed.description,
				facts: [
					[
						"state",
						[
							`${copy.state} in ${copy.scope} scope`,
							...(copy.overriddenBy ? [`the ${copy.overriddenBy} copy wins`] : []),
							...(installed.update ? [updateLabel(installed.update)] : []),
						].join("; "),
					],
					[
						"next",
						installed.remedy ??
							(installed.update && installed.update.reason !== "behind-bundled"
								? `update with pancode hub update ${copy.ref} --${copy.scope}`
								: undefined),
					],
					["domain", verified?.category ? hubDomainLabel(verified.category) : undefined],
					["lineage", formatLineage(verified?.lineage)],
					["review", verified ? trustLabel(verified) : undefined],
					["catalog offer (different bytes or source)", altText],
					...partnerFacts(copy, pairs),
					...originFacts(copy.origin, copy.format),
					["trust", installed.trust === "untrusted" ? "untrusted (workspace approval required)" : installed.trust],
					["path", copy.root],
					["recorded sha256", copy.recordedDigest],
					[
						"observed sha256",
						copy.observedDigest && copy.observedDigest !== copy.recordedDigest
							? `${copy.observedDigest} (differs from recorded pin)`
							: copy.recordedDigest
								? undefined
								: copy.observedDigest,
					],
					["envelope sha256", envelope?.digest],
					["installed", copy.installedAt],
					["egress presets", installed.pack.manifest?.pancode.egressPresets?.join(", ")],
					["needs on this host", inspection.prerequisites.map((p) => `${p.type} ${p.identifier}`).join(", ") || undefined],
				],
				envelope,
				membersHeading: "components",
				members: [
					...inspection.resources.map((r) => ({
						kind: r.kind,
						name: r.name,
						description: r.description,
						note: [r.componentId ? `component ${r.componentId}` : "", r.valid ? "" : "invalid"].filter(Boolean).join(", "),
					})),
					...inspection.ancillary.map((a) => ({ kind: a.kind, name: a.id, note: a.valid ? "" : "invalid" })),
				],
				diagnostics: [
					...installed.diagnostics,
					...inspection.diagnostics,
					...inspection.resources.flatMap((r) => r.diagnostics.map((d) => `${r.name}: ${d}`)),
				],
			},
		);
	}
	const entry = resolveHubPack(ref, { ...options, catalogOnly: true, entries: catalog.entries });
	const entryRef = hubEntryRef(entry);
	const origin = classifyHubOrigin({ kind: "catalog-row", entry });
	const pairs = pairsForTarget(entry, catalog.entries, allPacks, true);
	const localSource =
		entry.source !== undefined || /^[a-z][a-z0-9+.-]*:\/\//iu.test(entry.sourceUrl)
			? undefined
			: pluginLocalPath(entry.sourceUrl, options.cwd);
	const v = localSource !== undefined ? validateHubPack(localSource, { cwd: options.cwd }) : undefined;
	const observed = v?.contentDigest;
	const pinMatches =
		v === undefined || entry.sha256 === undefined || (observed !== undefined && observed === entry.sha256);
	const m = v?.manifest;
	const extraErrors: string[] = [];
	if (!pinMatches && entry.sha256)
		extraErrors.push(
			`local source differs from catalog pin (pinned ${entry.sha256}, observed ${observed ?? "unreadable"})`,
		);
	if (m) {
		const mKind = m.pancode.kind ?? "plugin";
		if (mKind !== entry.kind) extraErrors.push(`catalog kind mismatch: expected ${entry.kind}, found ${mKind}`);
		if (m.name !== entry.name) extraErrors.push(`catalog identity mismatch: expected ${entry.name}, found ${m.name}`);
		if (entry.version && m.version !== entry.version)
			extraErrors.push(`catalog version mismatch: expected ${entry.version}, found ${m.version ?? "none"}`);
		if (JSON.stringify([...(m.pancode.requires ?? [])].sort()) !== JSON.stringify([...(entry.requires ?? [])].sort()))
			extraErrors.push(
				`catalog requirement mismatch: ${entry.name}; index and manifest must declare the same requirements`,
			);
	}
	const ok = (v?.valid ?? true) && pinMatches && extraErrors.length === 0;
	const envelope =
		localSource !== undefined && entry.kind === "extension" && existsSync(localSource)
			? reviewExtensionEnvelope(localSource)
			: null;
	const useObserved = v !== undefined && (!pinMatches || !entry.provides?.length);
	const hubMeta = {
		origin: origin.origin,
		...(origin.format ? { format: origin.format } : {}),
		...catalogFacts(entry),
		...(entry.provides ? { provides: entry.provides } : {}),
		...(pairs.length > 0 ? { pairs } : {}),
		...(entry.envelopeDigest ? { envelopeDigest: entry.envelopeDigest } : {}),
		...(envelope && pinMatches ? { envelope: envelope.envelope, envelopeDigest: envelope.digest } : {}),
		...(envelope && !pinMatches ? { observedEnvelopeDigest: envelope.digest } : {}),
		...(entry.mcpDigest ? { mcpDigest: entry.mcpDigest } : {}),
	};
	return finish(
		ok,
		v
			? {
					...validationJson(v, ok),
					...(entry.sha256 !== undefined ? { pinMatches, pinnedSha256: entry.sha256 } : {}),
					...(observed !== undefined ? { observedSha256: observed } : {}),
					diagnostics: [
						...v.diagnostics,
						...v.validation.diagnostics,
						...extraErrors.map((message) => ({ type: "error" as const, message, path: localSource })),
					],
					hub: hubMeta,
				}
			: {
					valid: true,
					entry,
					...(entry.sha256 !== undefined ? { pinnedSha256: entry.sha256 } : {}),
					hub: hubMeta,
					diagnostics: [],
				},
		{
			ref: entryRef,
			version: entry.version ?? m?.version,
			description: entry.description || m?.description,
			facts: [
				[
					"state",
					ok
						? `not installed; install with pancode hub install ${entryRef}`
						: pinMatches
							? "not installed (invalid or disagrees with catalog row)"
							: "not installed (invalid or drifted from catalog pin)",
				],
				["domain", entry.category ? hubDomainLabel(entry.category) : undefined],
				["lineage", formatLineage(entry.lineage)],
				...partnerFacts(entry, pairs),
				...originFacts(origin.origin, origin.format),
				["trust", trustLabel(entry)],
				[
					"source",
					entry.source ? `${entry.source.repo}@${entry.source.commit.slice(0, 12)} (${entry.source.subdir})` : undefined,
				],
				["requires", entry.requires?.join(", ")],
				["verbs", entry.verbs?.length ? entry.verbs.map((n) => `pancode ${n}`).join(", ") : undefined],
				["egress presets", m?.pancode.egressPresets?.join(", ")],
				["pinned sha256", entry.sha256],
				[
					"observed sha256",
					observed && (!entry.sha256 || observed !== entry.sha256)
						? `${observed}${!pinMatches ? " (differs from catalog pin)" : ""}`
						: undefined,
				],
				["envelope sha256", entry.envelopeDigest ?? (pinMatches ? envelope?.digest : undefined)],
				[
					"observed envelope sha256",
					envelope?.digest && envelope.digest !== entry.envelopeDigest && !pinMatches ? envelope.digest : undefined,
				],
				["mcp sha256", entry.mcpDigest],
			],
			envelope: pinMatches ? envelope : null,
			membersHeading: useObserved ? "observed components" : "provides",
			members: useObserved
				? resourceMembers(v)
				: (entry.provides ?? []).map((h: HubProvidedResource) => ({
						kind: h.kind,
						name: h.name,
						description: h.description,
					})),
			diagnostics: [...(v ? validationDiagnostics(v) : []), ...extraErrors.map((e) => `error: ${e}`)],
		},
	);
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
	if (args[0] === "import") return (await import("./hub-import.js")).runHubImport(args.slice(1));
	const emit = (value: unknown): void => {
		process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
	};
	let json = args[0] === "inventory" && args.includes("--json");
	try {
		if (args[0] === "inventory") return (await import("./skills-inventory.js")).runSkillsInventory(args.slice(1));
		let parsed: Parsed;
		try {
			parsed = parse(args);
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
			validateParsed(parsed, parsed.command);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const dashDash = args.indexOf("--");
			const jsonRequested = args.slice(0, dashDash === -1 ? undefined : dashDash).includes("--json");
			writeCliFailure({ path: ["hub"], slug: "usage", message, json: jsonRequested });
			return 2;
		}
		json = parsed.json;
		const installTarget =
			parsed.command === "install" && parsed.positional.length === 1 ? parsed.positional[0] : undefined;
		const localInstall =
			installTarget !== undefined &&
			(existsSync(pluginLocalPath(installTarget, process.cwd())) ||
				path.isAbsolute(installTarget) ||
				/^(?:\.\.?[\\/]|~\/)/u.test(installTarget));
		const explicitCatalog = parsed.from ?? discoveryOptions.catalog;
		const localOnlySearch = parsed.command === "search" && (parsed.scope !== undefined || explicitCatalog !== undefined);
		if (["install", "update", "search"].includes(parsed.command) && !localInstall && !localOnlySearch) {
			// A refusal leaves the kept index in place; the command continues from it.
			const note = await autoRefreshRemoteIndex().catch((err: unknown) =>
				err instanceof Error ? err.message : String(err),
			);
			if (note) writeDiagnostic(`[pancode:hub] ${note}\n`);
		}
		const options: HubCommandOptions = {
			cwd: process.cwd(),
			...(parsed.scope ? { scope: parsed.scope } : {}),
			...(explicitCatalog ? { catalog: explicitCatalog } : {}),
		};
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
			const edRoot = HUB_ROOT_PUBLIC_KEYS.length > 0;
			const pqRoot = HUB_PQ_ROOT_PUBLIC_KEYS.length > 0;
			const status = {
				url: configuredHubIndexUrl(),
				rootKey: edRoot && pqRoot,
				ed25519RootKey: edRoot,
				mlDsa65RootKey: pqRoot,
				indexSequence: state?.indexSequence ?? null,
				certificateSequence: state?.certificateSequence ?? null,
				pqCertificateSequence: state?.pqCertificateSequence ?? null,
				keyId: state?.keyId ?? null,
				pqKeyId: state?.pqKeyId ?? null,
				commit: state?.commit ?? null,
				expires: state?.expires ?? null,
				expired: state ? !(Date.now() < Date.parse(state.expires)) : null,
				verifiedAt: state?.verifiedAt ?? null,
				revocations: revokedHubDigests().size,
				lastRefusal: refusal ?? null,
			};
			if (parsed.json) emit(status);
			else {
				const rootLabel = status.rootKey
					? "Ed25519 + ML-DSA-65 present"
					: edRoot
						? "Ed25519 present, ML-DSA-65 missing (remote index off until supplied)"
						: pqRoot
							? "ML-DSA-65 present, Ed25519 missing (remote index off)"
							: "none in this build";
				const rows: Array<[string, string]> = [
					["index", status.url || "off"],
					["root key", rootLabel],
					["index sequence", status.indexSequence === null ? "none verified" : String(status.indexSequence)],
					["certificate sequence", status.certificateSequence === null ? "none" : String(status.certificateSequence)],
					["pq certificate sequence", status.pqCertificateSequence === null ? "none" : String(status.pqCertificateSequence)],
					["signing key", status.keyId ?? "none"],
					["pq signing key", status.pqKeyId ?? "none"],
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
			if (parsed.positional.length > 0) throw new Error("hub update takes a package reference or --all, not both");
			return await updateEveryCopy(parsed, options, emit);
		}
		if (parsed.command === "drift" && !ref) {
			const { targets, diagnostics } = listHubDriftTargets(options.cwd, parsed.scope);
			const results = targets.map((item) => ({
				id: item.id,
				kind: item.kind,
				scope: item.scope,
				...observeHubDrift(item),
			}));
			if (parsed.json) emit({ results, ...(diagnostics.length > 0 ? { diagnostics } : {}) });
			else {
				if (results.length === 0 && diagnostics.length === 0) process.stdout.write("no installed packages\n");
				for (const item of results) printDrift(`${item.kind}:${item.id} (${item.scope})`, item);
				for (const diagnostic of diagnostics) printError(diagnostic);
			}
			return results.some((item) => item.status !== "clean") || diagnostics.length > 0 ? 1 : 0;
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
			const { targets, diagnostics } = listHubDriftTargets(options.cwd, parsed.scope);
			const target = installedCopiesNamed(targets, ref)[0];
			if (!target) throw new Error(diagnostics.length > 0 ? diagnostics.join("; ") : `package not installed: ${ref}`);
			const result = observeHubDrift(target);
			const prefix = `${target.scope} ${target.kind === "extension" ? "extension" : "plugin"} `;
			const ledgerDiags = diagnostics.filter((d) => d.startsWith(prefix));
			if (parsed.json) emit({ ...result, ...(ledgerDiags.length > 0 ? { diagnostics: ledgerDiags } : {}) });
			else {
				printDrift(`${target.kind}:${target.id} (${target.scope})`, result);
				for (const d of ledgerDiags) printError(d);
			}
			return result.status === "clean" && ledgerDiags.length === 0 ? 0 : 1;
		}
		throw new Error(`unknown hub command: ${parsed.command}`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		if (json) emit({ ok: false, error: message });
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
