// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Rows for `hub/index.yaml`: the shared row builder for first-party packs and
 * community packs, and the community row files under `hub/community/`.
 *
 * A community pack enters as `hub/community/<publisher>/<name>.yaml` holding
 * one row, or a plugin row and the extension row that serves it. `hub:pin`
 * fetches each row's exact commit, requires the fetched tree to match the
 * row's `sha256`, and regenerates the index row from that tree. A row whose
 * fetch or validation fails is never rewritten: the committed index row stays
 * byte for byte, a changed row file is not merged, and the pin run fails.
 * `hub:check` reads the same files offline and never fetches.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { loadManifestFromRoot } from "../../src/domains/extensions/index.js";
import { hubEnvelopeDigest, hubMcpDigest } from "../../src/domains/hub/hub-digests.js";
import { type HubPackValidationResult, validateHubPack } from "../../src/domains/hub/hub-validation.js";
import { skillMetadata, skillTriggers } from "../../src/domains/hub/skills/skill-metadata.js";
import {
	canonicalHubRepo,
	type FetchPluginCommitOptions,
	type FetchPluginCommitSigner,
	fetchPluginCommit,
	HUB_PUBLISHER_PATTERN,
	isCalendarDate,
	type PluginSource,
	validateHubCatalog,
} from "../../src/domains/plugins/catalog.js";
import {
	clipAtWord,
	HUB_PROVIDES_LIMITS,
	type HubDomain,
	type HubLineage,
	type HubProvidedResource,
	type HubRowSource,
	type HubTier,
	isHubComponentKind,
} from "../../src/domains/plugins/hub-types.js";

export type RegistryRow = Record<string, unknown> & { kind: string; name: string };

/** Where a row's tree comes from: a directory under `hub/`, or an exact commit of a community repository. */
type RowLocation = { sourceUrl: string } | { source: HubRowSource };

/** Who answers for a row, as the row states it. */
interface RowTrust {
	publisher: string;
	tier: HubTier;
	/** The row's licence; a first-party row reads it from the pack manifest instead. */
	license?: string;
}

/** Fields a submitter states in a row file; everything else `hub:pin` derives from the fetched tree. */
const ROW_FILE_FIELDS = new Set([
	"kind",
	"publisher",
	"name",
	"version",
	"description",
	"source",
	"sha256",
	"license",
	"tier",
	"envelopeDigest",
	"mcpDigest",
	"plugin",
	"category",
	"lineage",
]);

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

function exactPythonSpec(spec: string): boolean {
	const match = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9,._-]+\])?(?:==|@)(.+)$/.exec(spec);
	return !!match?.[1] && EXACT_VERSION.test(match[1]);
}

function exactNodeSpec(spec: string): boolean {
	const match = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@(.+)$/.exec(spec);
	return !!match?.[1] && EXACT_VERSION.test(match[1]);
}

const UVX_REFUSED_FLAGS = ["--index-url", "--extra-index-url", "--default-index", "--with-requirements"] as const;

function matchedFlag(arg: string, flags: readonly string[]): { flag: string; inlineValue?: string } | undefined {
	for (const flag of flags) {
		if (arg === flag) return { flag };
		if (arg.startsWith(`${flag}=`)) return { flag, inlineValue: arg.slice(flag.length + 1) };
	}
	return undefined;
}

/**
 * Every `uvx` or `npx` launch in a pack's `mcp.json` that uses a disallowed
 * index/registry/requirements flag or does not name an exact version:
 * `pkg==x.y.z`, `--from pkg==x.y.z`, `--with pkg==x.y.z`, or `pkg@x.y.z`.
 * Shared by `hub:pin`, `refreshCommunityRow`, and `hub-review`.
 */
export function unpinnedLaunches(root: string): string[] {
	const file = path.join(root, "mcp.json");
	if (!existsSync(file)) return [];
	let parsed: { mcpServers?: Record<string, { command?: unknown; args?: unknown }> };
	try {
		parsed = JSON.parse(readFileSync(file, "utf8")) as typeof parsed;
	} catch (error) {
		return [`mcp.json: ${error instanceof Error ? error.message : String(error)}`];
	}
	const problems: string[] = [];
	for (const [id, server] of Object.entries(parsed.mcpServers ?? {})) {
		if (typeof server?.command !== "string") continue;
		const launcher = path.basename(server.command);
		if (launcher !== "uvx" && launcher !== "npx") continue;
		const args = Array.isArray(server.args) ? server.args.map(String) : [];
		if (launcher === "uvx") {
			const specs: string[] = [];
			let sawFrom = false;
			let firstPositional: string | undefined;
			let afterDoubleDash = false;
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if (arg === undefined) continue;
				if (afterDoubleDash) {
					firstPositional = arg;
					break;
				}
				if (arg === "--") {
					afterDoubleDash = true;
					continue;
				}
				const refused = matchedFlag(arg, UVX_REFUSED_FLAGS);
				if (refused) {
					problems.push(`mcpServers.${id}: uvx ${refused.flag} is not allowed`);
					if (refused.inlineValue === undefined && !(args[i + 1] ?? "-").startsWith("-")) i++;
					continue;
				}
				const specFlag = matchedFlag(arg, ["--from", "--with"]);
				if (specFlag) {
					if (specFlag.flag === "--from") sawFrom = true;
					if (specFlag.inlineValue !== undefined) {
						if (specFlag.inlineValue.length === 0) {
							problems.push(`mcpServers.${id}: uvx ${specFlag.flag} requires a package spec`);
						} else {
							specs.push(specFlag.inlineValue);
						}
					} else {
						const next = args[i + 1];
						if (next === undefined || next.startsWith("-")) {
							problems.push(`mcpServers.${id}: uvx ${specFlag.flag} requires a package spec`);
						} else {
							i++;
							specs.push(next);
						}
					}
					continue;
				}
				if (!arg.startsWith("-")) {
					// Launcher options end at the first positional; remaining arguments go to the launched program.
					firstPositional = arg;
					break;
				}
			}
			for (const spec of specs) {
				if (!exactPythonSpec(spec)) problems.push(`mcpServers.${id}: uvx ${spec} names no exact version`);
			}
			if (!sawFrom && (!firstPositional || !exactPythonSpec(firstPositional))) {
				problems.push(`mcpServers.${id}: uvx ${firstPositional ?? "(no package)"} names no exact version`);
			}
		} else {
			const specs: string[] = [];
			let sawPackage = false;
			let firstPositional: string | undefined;
			let afterDoubleDash = false;
			for (let i = 0; i < args.length; i++) {
				const arg = args[i];
				if (arg === undefined) continue;
				if (afterDoubleDash) {
					firstPositional = arg;
					break;
				}
				if (arg === "--") {
					afterDoubleDash = true;
					continue;
				}
				const refused = matchedFlag(arg, ["--registry"]);
				if (refused) {
					problems.push(`mcpServers.${id}: npx ${refused.flag} is not allowed`);
					if (refused.inlineValue === undefined && !(args[i + 1] ?? "-").startsWith("-")) i++;
					continue;
				}
				const specFlag = matchedFlag(arg, ["-p", "--package"]);
				if (specFlag) {
					sawPackage = true;
					if (specFlag.inlineValue !== undefined) {
						if (specFlag.inlineValue.length === 0) {
							problems.push(`mcpServers.${id}: npx ${specFlag.flag} requires a package spec`);
						} else {
							specs.push(specFlag.inlineValue);
						}
					} else {
						const next = args[i + 1];
						if (next === undefined || next.startsWith("-")) {
							problems.push(`mcpServers.${id}: npx ${specFlag.flag} requires a package spec`);
						} else {
							i++;
							specs.push(next);
						}
					}
					continue;
				}
				if (arg.startsWith("-p") && arg.length > 2) {
					sawPackage = true;
					specs.push(arg.slice(2));
					continue;
				}
				if (!arg.startsWith("-")) {
					// Launcher options end at the first positional; remaining arguments go to the launched program.
					firstPositional = arg;
					break;
				}
			}
			for (const spec of specs) {
				if (!exactNodeSpec(spec)) problems.push(`mcpServers.${id}: npx ${spec} names no exact version`);
			}
			if (!sawPackage && (!firstPositional || !exactNodeSpec(firstPositional))) {
				problems.push(`mcpServers.${id}: npx ${firstPositional ?? "(no package)"} names no exact version`);
			}
		}
	}
	return problems;
}

/** Verify required derived review digests (MCP declarations and extension runtime envelopes) are present. */
export function requiredDigestProblems(root: string, row: RegistryRow): string[] {
	const problems: string[] = [];
	if (existsSync(path.join(root, "mcp.json")) && typeof row.mcpDigest !== "string")
		problems.push("pack ships mcp.json without a computed mcpDigest");
	if (
		row.kind === "extension" &&
		loadManifestFromRoot(root).manifest?.runtimeV2 &&
		typeof row.envelopeDigest !== "string"
	)
		problems.push("extension declares runtimeV2 without a computed envelopeDigest");
	return problems;
}

export interface EnrolledPublisher {
	allowedSigners: string[];
	repos?: string[];
}

export interface PublisherRegistry {
	present: boolean;
	publishers: ReadonlyMap<string, EnrolledPublisher>;
	problems: string[];
}

export const PUBLISHERS_FILE = "hub/community/publishers.yaml";

/** Parse an enrolled publisher signing registry (`hub/community/publishers.yaml`). */
export function parsePublisherRegistry(parsed: unknown, file = PUBLISHERS_FILE): PublisherRegistry {
	const publishers = new Map<string, EnrolledPublisher>();
	const problems: string[] = [];
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { present: true, publishers, problems: [`${file}: must be a mapping with publishers`] };
	}
	const extra = Object.keys(parsed).filter((key) => key !== "publishers");
	if (extra.length > 0) problems.push(`${file}: unknown top-level field(s): ${extra.join(", ")}`);
	const table = (parsed as { publishers?: unknown }).publishers;
	if (!table || typeof table !== "object" || Array.isArray(table)) {
		return { present: true, publishers, problems: [...problems, `${file}: publishers must be a mapping`] };
	}
	for (const [publisher, raw] of Object.entries(table as Record<string, unknown>)) {
		if (!HUB_PUBLISHER_PATTERN.test(publisher)) {
			problems.push(`${file}: invalid publisher name ${publisher}`);
			continue;
		}
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
			problems.push(`${file}: publisher ${publisher} must be a mapping`);
			continue;
		}
		const record = raw as Record<string, unknown>;
		const unknown = Object.keys(record).filter((key) => key !== "allowedSigners" && key !== "repos");
		if (unknown.length > 0) problems.push(`${file}: ${publisher} has unknown field(s): ${unknown.join(", ")}`);
		if (
			!Array.isArray(record.allowedSigners) ||
			record.allowedSigners.length === 0 ||
			record.allowedSigners.some(
				(key) => typeof key !== "string" || !/^(?:ssh-|sk-ssh-|ecdsa-sha2-)\S+\s+\S+/u.test(key.trim()),
			)
		) {
			problems.push(`${file}: ${publisher}.allowedSigners must be a non-empty list of SSH public keys`);
			continue;
		}
		let repos: string[] | undefined;
		if (record.repos !== undefined) {
			if (
				!Array.isArray(record.repos) ||
				record.repos.some((repo) => typeof repo !== "string" || repo.trim().length === 0)
			) {
				problems.push(`${file}: ${publisher}.repos must be a list of repository URLs`);
				continue;
			}
			repos = record.repos.map((repo) => canonicalHubRepo(repo));
		}
		publishers.set(publisher, {
			allowedSigners: (record.allowedSigners as string[]).map((key) => key.trim()),
			...(repos ? { repos } : {}),
		});
	}
	return { present: true, publishers, problems };
}

/** Read `hub/community/publishers.yaml` if present in `root`. */
export function readPublisherRegistry(root: string): PublisherRegistry {
	const file = path.join(root, PUBLISHERS_FILE);
	if (!existsSync(file)) return { present: false, publishers: new Map(), problems: [] };
	try {
		return parsePublisherRegistry(parse(readFileSync(file, "utf8")));
	} catch (error) {
		return {
			present: true,
			publishers: new Map(),
			problems: [`${PUBLISHERS_FILE}: ${error instanceof Error ? error.message : String(error)}`],
		};
	}
}

/**
 * Authorize a publisher and canonical repository against an enrolled registry, returning its signer config.
 * Fails closed: a missing registry, malformed registry, unenrolled publisher, or unauthorized repository refuses.
 */
export function authorizePublisherSource(
	registry: PublisherRegistry | undefined,
	publisher: string,
	repo: string,
): { ok: true; signer: FetchPluginCommitSigner } | { ok: false; error: string } {
	if (!registry?.present)
		return { ok: false, error: `${PUBLISHERS_FILE} is missing; cannot authorize publisher ${publisher}` };
	if (registry.problems.length > 0)
		return { ok: false, error: `${PUBLISHERS_FILE} is invalid: ${registry.problems.join("; ")}` };
	const enrolled = registry.publishers.get(publisher);
	if (!enrolled) return { ok: false, error: `publisher ${publisher} is not enrolled in ${PUBLISHERS_FILE}` };
	const canonical = canonicalHubRepo(repo);
	if (enrolled.repos && enrolled.repos.length > 0 && !enrolled.repos.includes(canonical))
		return { ok: false, error: `repository ${canonical} is not authorized for publisher ${publisher}` };
	return { ok: true, signer: { publisher, allowedSigners: enrolled.allowedSigners } };
}

/** The licence a pack declares in its own manifest, if any. */
export function packLicense(root: string, result: Pick<HubPackValidationResult, "manifest">): string | undefined {
	if (result.manifest?.pancode.kind === "extension") return loadManifestFromRoot(root).manifest?.license;
	return result.manifest?.license;
}

/** Declared MCP server ids in a pack's `mcp.json`, sorted. */
function declaredMcpServers(root: string): string[] {
	const file = path.join(root, "mcp.json");
	if (!existsSync(file)) return [];
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as { mcpServers?: unknown };
		if (!parsed || typeof parsed !== "object" || !parsed.mcpServers || typeof parsed.mcpServers !== "object") return [];
		return Object.keys(parsed.mcpServers as Record<string, unknown>).sort();
	} catch {
		return [];
	}
}

/**
 * Build one registry row from a validated package root. First-party and
 * community packs derive their rows from the same evidence (manifest, content
 * digest, parsed resource hints including MCP servers, envelope and MCP
 * digests); only the location, domain/lineage assignment, and review trust
 * fields differ. `category` carries the primary browse domain across all
 * installable kinds.
 */
export function buildRegistryRow(
	root: string,
	result: Pick<HubPackValidationResult, "manifest" | "contentDigest" | "validation">,
	location: RowLocation,
	editorial: { category: HubDomain; lineage: HubLineage },
	trust: RowTrust = { publisher: "pancode", tier: "core" },
): RegistryRow {
	const manifest = result.manifest;
	if (!manifest) throw new Error(`${root}: missing manifest`);
	if (!result.contentDigest) throw new Error(`${root}: missing content digest`);
	const skillFile = path.join(root, "SKILL.md");
	const frontmatter = existsSync(skillFile)
		? /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(readFileSync(skillFile, "utf8"))?.[1]
		: undefined;
	const parsedFrontmatter: unknown = frontmatter ? parse(frontmatter) : null;
	const triggers =
		parsedFrontmatter !== null && typeof parsedFrontmatter === "object" && !Array.isArray(parsedFrontmatter)
			? skillTriggers(skillMetadata(parsedFrontmatter as Record<string, unknown>))
			: [];
	// Hints are the validator's actual parsed runtime names plus declared MCP server ids, never component
	// ids or display titles. Ancillary scripts/resources stay manifest metadata.
	const mcpHints: HubProvidedResource[] = declaredMcpServers(root).map((name) => ({ kind: "mcp", name }));
	const rawProvides: HubProvidedResource[] = [
		...result.validation.resources.flatMap((resource): HubProvidedResource[] => {
			// A local binding carries the narrowing into the object literal.
			const kind = resource.kind;
			if (!(isHubComponentKind(kind) || kind === "extension") || !resource.valid) return [];
			return [
				{
					kind,
					name: resource.name,
					...(resource.description
						? { description: clipAtWord(resource.description, HUB_PROVIDES_LIMITS.description) }
						: {}),
				},
			];
		}),
		...mcpHints,
	];
	const seenProvides = new Set<string>();
	const provides: HubProvidedResource[] = rawProvides
		.filter((hint) => {
			const key = `${hint.kind}:${hint.name}`;
			if (seenProvides.has(key)) return false;
			seenProvides.add(key);
			return true;
		})
		.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name))
		.slice(0, HUB_PROVIDES_LIMITS.entries);
	if (provides.length === 1 && provides[0]?.description) {
		const rowDescription = manifest.description ?? "";
		if (
			provides[0].description === rowDescription ||
			provides[0].description === clipAtWord(rowDescription, HUB_PROVIDES_LIMITS.description)
		) {
			provides[0] = { kind: provides[0].kind, name: provides[0].name };
		}
	}
	const kind = manifest.pancode.kind ?? "plugin";
	// An extension row names the plugin it serves, so a plugin and its extension pair without reading package trees.
	const extension = kind === "extension" ? loadManifestFromRoot(root).manifest : undefined;
	const serves = extension?.plugin;
	// The `pancode <verb>` names it declares, so a verb typed before the pack is installed can name the pack.
	const verbs = (extension?.runtimeV2?.cli ?? []).map((entry) => entry.verb).sort();
	const license = trust.license ?? packLicense(root, result);
	const envelopeDigest = kind === "extension" ? hubEnvelopeDigest(root) : undefined;
	const mcpDigest = hubMcpDigest(root, result.contentDigest);
	return {
		kind,
		publisher: trust.publisher,
		name: manifest.name,
		description: manifest.description ?? "",
		category: editorial.category,
		lineage: editorial.lineage,
		...(kind === "skill" ? { audit: "pass", ...(triggers.length ? { triggers } : {}) } : {}),
		version: manifest.version,
		...location,
		sha256: result.contentDigest,
		...(license ? { license } : {}),
		tier: trust.tier,
		...(envelopeDigest ? { envelopeDigest } : {}),
		...(mcpDigest ? { mcpDigest } : {}),
		...(manifest.pancode.requires ? { requires: manifest.pancode.requires } : {}),
		...(serves ? { plugin: serves } : {}),
		...(verbs.length ? { verbs } : {}),
		...(provides.length ? { provides } : {}),
	};
}

/** One community row file and the rows it states. */
export interface CommunityRowFile {
	/** Path relative to the repository root, with forward slashes. */
	file: string;
	publisher: string;
	name: string;
	rows: RegistryRow[];
}

/**
 * Check one row file's parsed content against the row schema and its path.
 * Returns the problems; an empty list means the file is well formed.
 */
export function rowFileProblems(file: string, publisher: string, name: string, parsed: unknown): string[] {
	const problems: string[] = [];
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [`${file}: must be a mapping with rows`];
	const extra = Object.keys(parsed).filter((key) => key !== "rows");
	if (extra.length) problems.push(`${file}: unknown top-level field(s): ${extra.join(", ")}`);
	const rows = (parsed as { rows?: unknown }).rows;
	if (!Array.isArray(rows) || rows.length === 0 || rows.length > 2)
		return [...problems, `${file}: rows must hold one row, or a plugin row and the extension that serves it`];
	const validated = validateHubCatalog({ entries: rows }, file, { mode: "remote", allowExternalRequires: true });
	for (const message of validated.diagnostics) problems.push(`${file}: ${message}`);
	if (!validated.ok || validated.entries.length !== rows.length) return problems;
	for (const row of rows as Array<Record<string, unknown>>) {
		const unknown = Object.keys(row).filter((key) => !ROW_FILE_FIELDS.has(key));
		if (unknown.length)
			problems.push(`${file}: ${row.kind}:${row.name} states field(s) hub:pin derives: ${unknown.join(", ")}`);
		if (row.source === undefined) problems.push(`${file}: ${row.kind}:${row.name} must name a source commit`);
		if (row.publisher !== publisher) problems.push(`${file}: ${row.kind}:${row.name} publisher must be ${publisher}`);
		if (row.name !== name) problems.push(`${file}: row name ${String(row.name)} must be ${name}`);
	}
	if (rows.length === 2) {
		const [first, second] = rows as Array<Record<string, unknown>>;
		const kinds = [first?.kind, second?.kind].sort().join(",");
		const extension = first?.kind === "extension" ? first : second;
		if (kinds !== "extension,plugin" || extension?.plugin !== name)
			problems.push(`${file}: two rows must be a plugin and the extension that names it as its plugin`);
	}
	return problems;
}

/** Every row file under `hub/community/`, read and checked offline. */
export function readCommunityRowFiles(root: string): { files: CommunityRowFile[]; problems: string[] } {
	const base = path.join(root, "hub", "community");
	const files: CommunityRowFile[] = [];
	const problems: string[] = [];
	if (!existsSync(base)) return { files, problems };
	for (const publisher of readdirSync(base, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!publisher.isDirectory()) {
			if (publisher.name !== "README.md" && publisher.name !== "publishers.yaml")
				problems.push(`hub/community/${publisher.name}: not a publisher directory`);
			continue;
		}
		for (const entry of readdirSync(path.join(base, publisher.name), { withFileTypes: true }).sort((a, b) =>
			a.name.localeCompare(b.name),
		)) {
			const file = `hub/community/${publisher.name}/${entry.name}`;
			if (!entry.isFile() || !entry.name.endsWith(".yaml")) {
				problems.push(`${file}: a row file is <name>.yaml`);
				continue;
			}
			const name = entry.name.slice(0, -".yaml".length);
			let parsed: unknown;
			try {
				parsed = parse(readFileSync(path.join(root, file), "utf8"));
			} catch (error) {
				problems.push(`${file}: ${error instanceof Error ? error.message : String(error)}`);
				continue;
			}
			const found = rowFileProblems(file, publisher.name, name, parsed);
			if (found.length) {
				problems.push(...found);
				continue;
			}
			files.push({ file, publisher: publisher.name, name, rows: (parsed as { rows: RegistryRow[] }).rows });
		}
	}
	return { files, problems };
}

/** The `revoked` list from `hub/revoked.yaml`, checked for shape. */
export function readRevokedList(root: string): { revoked: Array<Record<string, unknown>>; problems: string[] } {
	const file = path.join(root, "hub", "revoked.yaml");
	if (!existsSync(file)) return { revoked: [], problems: ["hub/revoked.yaml is missing"] };
	const parsed = parse(readFileSync(file, "utf8")) as { revoked?: unknown } | null;
	if (!parsed || !Array.isArray(parsed.revoked))
		return { revoked: [], problems: ["hub/revoked.yaml must hold a revoked list"] };
	const problems: string[] = [];
	const revoked = parsed.revoked.filter((item, index): item is Record<string, unknown> => {
		const row = item as Record<string, unknown> | null;
		const ok =
			!!row &&
			typeof row === "object" &&
			typeof row.sha256 === "string" &&
			/^[a-f0-9]{64}$/.test(row.sha256) &&
			typeof row.reason === "string" &&
			row.reason.trim().length > 0 &&
			typeof row.date === "string" &&
			isCalendarDate(row.date);
		if (!ok) problems.push(`hub/revoked.yaml: revoked[${index}] must be { sha256, reason, date: YYYY-MM-DD }`);
		return ok;
	});
	return { revoked, problems };
}

export interface CommunityFetchDeps {
	fetchPluginCommit: (source: HubRowSource, options?: FetchPluginCommitOptions) => PluginSource;
	validateHubPack: (root: string) => HubPackValidationResult;
}

const defaultDeps: CommunityFetchDeps = { fetchPluginCommit, validateHubPack };

type CommunityRowResult = { ok: true; row: RegistryRow } | { ok: false; error: string };

function sameValue(a: unknown, b: unknown): boolean {
	return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Fetch one community row's exact commit and regenerate its index row from the
 * tree. Requires an enrolled publisher signing identity, refuses a tree whose
 * digest differs from the row's `sha256`, and verifies exact launcher pins,
 * required review digests, and every field stated in the row file.
 */
function refreshCommunityRow(
	row: RegistryRow,
	deps: CommunityFetchDeps = defaultDeps,
	options: { publishers?: PublisherRegistry } = {},
): CommunityRowResult {
	let fetched: PluginSource | undefined;
	try {
		const source = row.source as HubRowSource;
		const publisher = row.publisher as string;
		const auth = authorizePublisherSource(options.publishers, publisher, source.repo);
		if (!auth.ok) throw new Error(auth.error);
		fetched = deps.fetchPluginCommit(source, {
			expectedSha256: row.sha256 as string,
			verifySigner: auth.signer,
		});
		const result = deps.validateHubPack(fetched.root);
		if (!result.valid || !result.manifest) {
			const messages = [
				...result.diagnostics.map((d) => d.message),
				...result.validation.diagnostics.map((d) => `[${d.code}] ${d.message}`),
			];
			throw new Error(messages.join("; ") || "fetched package failed validation");
		}
		const launcherErrors = unpinnedLaunches(fetched.root);
		if (launcherErrors.length > 0) throw new Error(launcherErrors.join("; "));
		const manifestLicense = packLicense(fetched.root, result);
		if (manifestLicense !== undefined && manifestLicense !== row.license)
			throw new Error(`the pack declares license ${manifestLicense}, the row states ${String(row.license)}`);
		const regenerated = buildRegistryRow(
			fetched.root,
			result,
			{ source: { repo: source.repo, commit: source.commit, subdir: source.subdir } },
			{ category: row.category as HubDomain, lineage: row.lineage as HubLineage },
			{ publisher, tier: row.tier as HubTier, license: row.license as string },
		);
		const digestErrors = requiredDigestProblems(fetched.root, regenerated);
		if (digestErrors.length > 0) throw new Error(digestErrors.join("; "));
		// Every field the row file states must hold at the commit; the rest is derived from the tree.
		const mismatched = Object.keys(row).filter((field) => !sameValue(row[field], regenerated[field]));
		if (mismatched.length)
			throw new Error(
				mismatched
					.map(
						(field) =>
							`${field} is ${JSON.stringify(regenerated[field] ?? null)} at the commit, the row states ${JSON.stringify(row[field])}`,
					)
					.join("; "),
			);
		return { ok: true, row: regenerated };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	} finally {
		fetched?.cleanup();
	}
}

/**
 * Whether a committed index row is the one a row file states: every field the
 * row file names is repeated exactly. `hub:check` uses this to hold the index to
 * its row files without fetching.
 */
function indexRowMatches(stated: RegistryRow, indexed: RegistryRow): boolean {
	return Object.keys(stated).every((field) => sameValue(stated[field], indexed[field]));
}

interface CommunityMergeResult {
	/** Index rows for the community files: regenerated, or the committed row kept unverified on failure. */
	entries: RegistryRow[];
	/** Schema and identity errors, and in check mode every row file the index does not hold. */
	errors: string[];
	/** Rows whose fetch or validation failed during a pin run. */
	failures: string[];
	fetched: number;
}

/**
 * Merge the community row files into index rows. A pin run fetches each row's
 * commit; a row that fails keeps its committed index row byte for byte, and a
 * changed row file whose fetch fails is not merged at all. A check run never
 * fetches and holds each committed index row to the row file that states it.
 */
export function mergeCommunityRows(
	files: ReadonlyArray<CommunityRowFile>,
	options: {
		committedRows: ReadonlyMap<string, RegistryRow>;
		/** Exact rows from the protected accepted baseline; required in check mode when `requireBaseline` is set unless `bootstrap` is explicit. */
		baselineRows?: ReadonlyMap<string, RegistryRow>;
		/** Identities already taken by first-party rows; extended with the community rows. */
		identities: Set<string>;
		check: boolean;
		/** When true in check mode, refuse to verify unchanged remote rows without `baselineRows` unless `bootstrap` is explicit. */
		requireBaseline?: boolean;
		/** When true in check mode (protected promotion), connected-verify every new or changed remote row against its signed commit. */
		verifyChanged?: boolean;
		/** Explicit initial-publication override when no prior published baseline exists. */
		bootstrap?: boolean;
		publishers?: PublisherRegistry;
		deps?: CommunityFetchDeps;
	},
): CommunityMergeResult {
	const result: CommunityMergeResult = { entries: [], errors: [], failures: [], fetched: 0 };
	const hasCommunityRows = files.some((file) => file.rows.length > 0);
	if (
		options.check &&
		options.requireBaseline &&
		hasCommunityRows &&
		options.baselineRows === undefined &&
		!options.bootstrap
	) {
		result.errors.push("offline check requires an accepted baseline to verify unchanged remote rows");
		return result;
	}
	for (const file of files) {
		for (const row of file.rows) {
			const identity = `${row.kind === "extension" ? "extension" : "plugin"}:${row.name}`;
			if (options.identities.has(identity)) {
				result.errors.push(`${file.file}: duplicate hub pack identity: ${identity}`);
				continue;
			}
			options.identities.add(identity);
			const ref = `${row.kind}:${row.name}`;
			const source = row.source as HubRowSource;
			const committed = options.committedRows.get(ref);
			const baseline = options.baselineRows?.get(ref);
			if (options.check) {
				// Enforce current publisher enrollment on every checked remote row, including unchanged rows.
				const auth = authorizePublisherSource(options.publishers, row.publisher as string, source.repo);
				if (!auth.ok) {
					result.errors.push(`${file.file}: ${ref}: ${auth.error}`);
					continue;
				}
				if (!committed || !indexRowMatches(row, committed)) {
					result.errors.push(`${file.file}: hub/index.yaml does not hold the ${ref} row this file states`);
					continue;
				}
				if (!options.bootstrap && baseline && indexRowMatches(row, baseline)) {
					if (!sameValue(committed, baseline)) {
						result.errors.push(
							`${file.file}: unchanged remote row ${ref} in hub/index.yaml differs from the accepted baseline`,
						);
						continue;
					}
					result.entries.push(committed);
					continue;
				}
				if (options.verifyChanged || options.bootstrap) {
					const refreshed = refreshCommunityRow(row, options.deps, {
						...(options.publishers ? { publishers: options.publishers } : {}),
					});
					if (!refreshed.ok) {
						result.failures.push(`${file.file} ${ref} at ${source.commit}: ${refreshed.error}`);
						continue;
					}
					result.fetched++;
					if (!sameValue(committed, refreshed.row)) {
						result.errors.push(
							`${file.file}: changed remote row ${ref} in hub/index.yaml does not match the complete regenerated row from ${source.commit}`,
						);
						continue;
					}
				}
				result.entries.push(committed);
				continue;
			}
			const refreshed = refreshCommunityRow(row, options.deps, {
				...(options.publishers ? { publishers: options.publishers } : {}),
			});
			if (refreshed.ok) {
				result.fetched++;
				result.entries.push(refreshed.row);
				continue;
			}
			result.failures.push(`${file.file} ${ref} at ${source.commit}: ${refreshed.error}`);
		}
	}
	return result;
}
