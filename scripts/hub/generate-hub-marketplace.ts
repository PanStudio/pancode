// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Regenerate `.claude-plugin/marketplace.json`: the standard Claude Code
 * repository marketplace that makes the canonical `hub/` packs
 * installable by another agent without duplicating a single recipe body.
 *
 * Run through `pnpm run hub:pin`; verified by `pnpm run hub:check`,
 * which `lint` runs, so a stale marketplace fails the gate.
 * Local host interoperability checks reproduce the host behavior this file
 * relies on, against real host CLIs in throwaway homes.
 *
 * Behavior measured against Claude Code 2.1.267 rather than assumed:
 *
 * - Every entry is a relative-path source into the canonical tree. Claude Code
 *   resolves it against the marketplace root, which is the repository root, and
 *   copies those bytes into its own plugin cache at install.
 * - A package with a root `SKILL.md`, no `skills/` subdirectory and no
 *   top-level `skills` manifest field loads as a single-skill plugin. Its
 *   invocation name comes from the `SKILL.md` frontmatter, so it survives the
 *   versioned cache directory. This is the standalone skill layout.
 * - A package with a `skills/` directory publishes exactly those skills.
 * - No package needs a `.claude-plugin/plugin.json` and no entry needs
 *   `strict: false`. Claude Code reads only `.claude-plugin/plugin.json`, treats
 *   it as optional, and takes display metadata from the entry.
 *
 * The entries are derived from `hub/index.yaml`, which `pin-hub.ts`
 * generates from the actual package manifests and content digests. This file is
 * therefore a projection of the curated packages, never a second catalog anyone
 * edits by hand.
 *
 * References: Agent Skills specification (https://agentskills.io/specification);
 * the Claude Code plugins and plugin-marketplace references; the Codex "Build
 * skills" guide.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { biomeJson } from "./build-plugin-servers.js";

/** Public-facing marketplace id: users type `<plugin>@pancode` to install. */
const MARKETPLACE_NAME = "pancode";
const MARKETPLACE_DESCRIPTION =
	"The PanCode hub: curated skills for planning, research, git and scientific software work, plus domain plugins.";
const OWNER_NAME = "PanCode";

/** A registry source URL, as opposed to a path relative to `hub/`. */
export const REMOTE_SOURCE_URL = /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i;

/** Entry fields Claude Code documents; anything else would fail `validate --strict`. */
interface MarketplaceEntry {
	name: string;
	source: string;
	description?: string;
	version?: string;
	category?: string;
	license?: string;
	author?: { name: string; email?: string; url?: string };
}

interface RegistryEntry {
	kind: string;
	name: string;
	description?: string;
	category?: string;
	version: string;
	/** A first-party pack's directory relative to `hub/`; a community row names `source` instead. */
	sourceUrl?: string;
	source?: { repo: string; commit: string; subdir?: string };
}

interface PortableManifest {
	name?: string;
	version?: string;
	license?: string;
	author?: { name?: string; email?: string; url?: string } | string;
	skills?: unknown;
}

/**
 * Directories and files Claude Code loads by default from a plugin root, with
 * no manifest and no marketplace field asking it to. Measured on 2.1.267 by
 * publishing the composite authoring template, whose root `agents/` holds a
 * PanCode strict-v1 recipe: `claude plugin details` reported `Agents (1)
 * data-curator`, and `claude plugin validate --strict` did not object.
 *
 * The hub accepts agent-, prompt- and playbook-only packages and its composite
 * template uses ordinary top-level `agents/` and `prompts/` directories. Those
 * are first-class packs; they simply have no vendor projection here.
 * PanCode `prompts/` and `playbooks/` are inert to Claude Code, but a root `agents/`
 * would silently present a PanCode agent recipe as a native Claude agent, with
 * tools, model and budget fields the host never honors. A package like that is
 * not publishable, and saying so is the point: the alternative is a claimed
 * compatibility that was never measured. An author who wants one package to
 * serve both audiences declares its PanCode resource roots at paths no host scans,
 * such as `native/agents`, through the resources map in the manifest.
 */
const HOST_SCANNED_ROOTS = ["agents", "commands", "hooks", "output-styles", ".mcp.json", ".claude-plugin"] as const;

/** PanCode's plugin directory variables and Claude Code's names for the same directories. */
const CLAUDE_PLUGIN_VARIABLES: ReadonlyArray<[string, string]> = [
	[`\${PLUGIN_ROOT}`, `\${CLAUDE_PLUGIN_ROOT}`],
	[`\${PLUGIN_DATA}`, `\${CLAUDE_PLUGIN_DATA}`],
	[`\${WORKSPACE_ROOT}`, "."],
];

/**
 * Fields of a PanCode `mcp.json` stdio server that are PanCode's own policy,
 * which Claude Code's `.mcp.json` has no place for. `envVars` goes with them:
 * Claude Code starts a stdio server with its own environment.
 */
const PANCODE_ONLY_SERVER_FIELDS = new Set([
	"toolActionClasses",
	"toolPathArguments",
	"envVars",
	"network",
	"fileTargets",
	"timeoutMs",
]);

/**
 * The Claude Code `.mcp.json` for a plugin's PanCode `mcp.json`: each stdio
 * server's command, args and env, with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`
 * renamed to `${CLAUDE_PLUGIN_ROOT}` and `${CLAUDE_PLUGIN_DATA}`, and
 * PanCode's policy fields dropped. A server with a field that has no Claude
 * Code form (a remote server, a cwd) is an error, never a silent omission.
 */
export function claudeMcpForm(declaration: unknown): { value: unknown } | { error: string } {
	const rename = (text: string): string =>
		CLAUDE_PLUGIN_VARIABLES.reduce((out, [ours, theirs]) => out.split(ours).join(theirs), text);
	const servers = (declaration as { mcpServers?: unknown } | null)?.mcpServers;
	if (typeof servers !== "object" || servers === null || Array.isArray(servers))
		return { error: "mcp.json has no mcpServers mapping" };
	const out: Record<string, unknown> = {};
	for (const [id, server] of Object.entries(servers as Record<string, unknown>)) {
		if (typeof server !== "object" || server === null || Array.isArray(server))
			return { error: `mcpServers.${id} must be an object` };
		const { type, command, args, env, cwd, ...rest } = server as Record<string, unknown>;
		const untranslated = Object.keys(rest).filter((field) => !PANCODE_ONLY_SERVER_FIELDS.has(field));
		// Claude Code starts plugin stdio servers in the workspace root, so cwd="${WORKSPACE_ROOT}" is a no-op there.
		if (cwd !== undefined && cwd !== `\${WORKSPACE_ROOT}`) untranslated.push("cwd");
		if ((type !== undefined && type !== "stdio") || untranslated.length > 0)
			return {
				error: `mcpServers.${id} has no Claude Code form: ${type !== undefined && type !== "stdio" ? `type ${String(type)}` : untranslated.join(", ")}`,
			};
		if (typeof command !== "string") return { error: `mcpServers.${id}.command must be a string` };
		if (args !== undefined && (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")))
			return { error: `mcpServers.${id}.args must be an array of strings` };
		if (
			env !== undefined &&
			(typeof env !== "object" ||
				env === null ||
				Array.isArray(env) ||
				!Object.values(env).every((value) => typeof value === "string"))
		)
			return { error: `mcpServers.${id}.env must be an object of strings` };
		out[id] = {
			command,
			...(args !== undefined ? { args: args.map((arg) => rename(arg)) } : {}),
			...(env !== undefined
				? {
						env: Object.fromEntries(
							Object.entries(env as Record<string, string>).map(([key, value]) => [key, rename(value)]),
						),
					}
				: {}),
		};
	}
	return { value: { mcpServers: out } };
}

/**
 * Writes each first-party plugin's `.mcp.json` from its `mcp.json`, or with
 * `check` reports each one that differs. `pin-hub.ts` runs it before pinning,
 * so the pinned tree holds the file Claude Code reads.
 */
export function generateClaudeMcpFiles(options: {
	root: string;
	check: boolean;
	write?: boolean;
	stagedFiles?: ReadonlyMap<string, string>;
}): {
	changed: string[];
	outputs: Array<{ path: string; content: string }>;
	errors: string[];
} {
	const plugins = path.join(options.root, "hub", "packs", "plugins");
	const changed: string[] = [];
	const outputs: Array<{ path: string; content: string }> = [];
	const errors: string[] = [];
	const shouldWrite = options.write ?? !options.check;
	if (!existsSync(plugins)) return { changed, outputs, errors };
	for (const entry of readdirSync(plugins, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory()) continue;
		const source = path.join(plugins, entry.name, "mcp.json");
		const where = path.relative(options.root, source);
		const staged = options.stagedFiles?.get(where);
		if (staged === undefined && !existsSync(source)) continue;
		let parsed: unknown;
		try {
			parsed = staged !== undefined ? JSON.parse(staged) : readJson<unknown>(source);
		} catch (error) {
			errors.push(`${where}: ${error instanceof Error ? error.message : String(error)}`);
			continue;
		}
		const form = claudeMcpForm(parsed);
		if ("error" in form) {
			errors.push(`${where}: ${form.error}`);
			continue;
		}
		const destination = path.join(plugins, entry.name, ".mcp.json");
		const content = biomeJson(options.root, destination, form.value);
		const current = existsSync(destination) ? readFileSync(destination, "utf8") : null;
		if (current === content) continue;
		const relDest = path.relative(options.root, destination);
		changed.push(relDest);
		outputs.push({ path: relDest, content });
		if (shouldWrite) writeFileSync(destination, content);
	}
	return { changed, outputs, errors };
}

/** Why a pinned package is not published to the Claude Code marketplace. */
interface Exclusion {
	name: string;
	sourceUrl: string;
	reason: string;
}

/**
 * The portable inclusion rule, in one place: a package publishes only when it
 * has a skill surface Claude Code actually loads, and carries nothing Claude
 * Code would default-scan into a host-native component.
 *
 * Returning a reason rather than throwing is deliberate. A future native-only
 * pack is a normal hub contribution, not a pinning failure, so it is
 * reported and skipped instead of breaking `hub:pin` for everything else.
 */
function portabilityVerdict(directory: string, manifest: PortableManifest): { publish: boolean; reason?: string } {
	// A pack whose `.mcp.json` is generated from its `mcp.json` publishes that server beside its skills.
	const generatedMcp = existsSync(path.join(directory, "mcp.json"));
	for (const scanned of HOST_SCANNED_ROOTS) {
		if (generatedMcp && scanned === ".mcp.json") continue;
		if (existsSync(path.join(directory, scanned))) {
			return {
				publish: false,
				reason: `a root ${scanned} would be default-scanned by Claude Code as a host-native component; the pack stays a valid hub pack, and to publish it too, declare its PanCode resource roots at a path no host scans, such as native/agents`,
			};
		}
	}
	const skillsDirectory = path.join(directory, "skills");
	const hasSkillsDirectory = existsSync(skillsDirectory);
	if (hasSkillsDirectory) {
		const published = readdirSync(skillsDirectory, { withFileTypes: true }).filter(
			(item) => item.isDirectory() && existsSync(path.join(skillsDirectory, item.name, "SKILL.md")),
		);
		if (published.length === 0) {
			return { publish: false, reason: "skills/ holds no <name>/SKILL.md, so a host would publish nothing" };
		}
		return { publish: true };
	}

	if (!existsSync(path.join(directory, "SKILL.md"))) {
		return {
			publish: false,
			reason: "no portable skill surface: neither a root SKILL.md nor a skills/ directory, so a host would load nothing",
		};
	}
	if (manifest.skills !== undefined) {
		return {
			publish: false,
			reason: "a top-level skills manifest field suppresses the root SKILL.md fallback; add a skills/ directory instead",
		};
	}
	return { publish: true };
}

interface GenerateMarketplaceOptions {
	root?: string;
	check?: boolean;
	write?: boolean;
	/** In-memory `hub/index.yaml` text, used so marketplace validation runs before `hub/index.yaml` is written. */
	indexContent?: string;
	/** Optional map from real pack directory path to its staged copy holding unpromoted generated files. */
	stagedDirs?: ReadonlyMap<string, string>;
}

interface GenerateMarketplaceResult {
	ok: boolean;
	path: string;
	content: string;
	drift: boolean;
	driftLines: string[];
	errors: string[];
	entries: MarketplaceEntry[];
	excluded: Exclusion[];
}

/** `hub/index.yaml` records `sourceUrl` relative to `hub/`. */
function entrySource(registrySourceUrl: string): string {
	return `./hub/${registrySourceUrl}`;
}

/**
 * Marketplace-visible author, from the package's own portable manifest. A bare
 * string author has no documented object form here, so it is dropped rather
 * than guessed at.
 */
function entryAuthor(manifest: PortableManifest): MarketplaceEntry["author"] {
	const author = manifest.author;
	if (!author || typeof author === "string" || typeof author.name !== "string") return undefined;
	return {
		name: author.name,
		...(author.email ? { email: author.email } : {}),
		...(author.url ? { url: author.url } : {}),
	};
}

function readJson<T>(file: string): T {
	return JSON.parse(readFileSync(file, "utf8")) as T;
}

export function renderHubMarketplace(options: GenerateMarketplaceOptions = {}): {
	content: string;
	entries: MarketplaceEntry[];
	excluded: Exclusion[];
	errors: string[];
} {
	const root = options.root ? path.resolve(options.root) : path.resolve(import.meta.dirname, "../..");
	const registryPath = path.join(root, "hub", "index.yaml");
	const errors: string[] = [];

	if (options.indexContent === undefined && !existsSync(registryPath)) {
		return {
			content: "",
			entries: [],
			excluded: [],
			errors: [`${registryPath} is missing; run pnpm run hub:pin first`],
		};
	}

	const parsed = parse(options.indexContent ?? readFileSync(registryPath, "utf8")) as {
		entries?: RegistryEntry[];
	} | null;
	const registry = Array.isArray(parsed?.entries) ? parsed.entries : [];
	if (registry.length === 0) errors.push("hub/index.yaml has no entries");

	const entries: MarketplaceEntry[] = [];
	const excluded: Exclusion[] = [];
	for (const entry of registry) {
		const where = entry.source
			? `${entry.source.repo}@${entry.source.commit}${entry.source.subdir ? `/${entry.source.subdir}` : ""}`
			: (entry.sourceUrl ?? "");
		if (entry.kind === "extension") {
			excluded.push({
				name: entry.name,
				sourceUrl: where,
				reason: "PanCode extension, not an Agent Plugin; other hosts cannot load it",
			});
			continue;
		}
		if (entry.source || !entry.sourceUrl || REMOTE_SOURCE_URL.test(entry.sourceUrl)) {
			excluded.push({
				name: entry.name,
				sourceUrl: where,
				reason: "remote package; not vendored into the marketplace tree, so it has no local plugin.json to project",
			});
			continue;
		}
		const realDir = path.join(root, "hub", entry.sourceUrl);
		const directory = options.stagedDirs?.get(realDir) ?? realDir;
		const manifestPath = path.join(directory, "plugin.json");
		if (!existsSync(manifestPath)) {
			errors.push(`${entry.name}: no portable plugin.json at hub/${entry.sourceUrl}`);
			continue;
		}
		const manifest = readJson<PortableManifest>(manifestPath);
		if (manifest.name !== entry.name) {
			errors.push(`${entry.name}: manifest name is ${JSON.stringify(manifest.name)}`);
		}
		if (manifest.version !== entry.version) {
			errors.push(`${entry.name}: manifest version ${manifest.version} does not match pinned ${entry.version}`);
		}
		const verdict = portabilityVerdict(directory, manifest);
		if (!verdict.publish) {
			excluded.push({ name: entry.name, sourceUrl: entry.sourceUrl, reason: verdict.reason ?? "not portable" });
			continue;
		}
		const author = entryAuthor(manifest);
		entries.push({
			name: entry.name,
			source: entrySource(entry.sourceUrl),
			...(entry.description ? { description: entry.description } : {}),
			version: entry.version,
			...(entry.category ? { category: entry.category } : {}),
			...(manifest.license ? { license: manifest.license } : {}),
			...(author ? { author } : {}),
		});
	}

	const packageJson = readJson<{ homepage?: string; repository?: { url?: string } }>(path.join(root, "package.json"));
	const marketplace = {
		name: MARKETPLACE_NAME,
		owner: {
			name: OWNER_NAME,
			...(packageJson.homepage ? { url: packageJson.homepage } : {}),
		},
		description: MARKETPLACE_DESCRIPTION,
		plugins: entries,
	};

	return { content: `${JSON.stringify(marketplace, null, "\t")}\n`, entries, excluded, errors };
}

/** Which entries a stale file is missing, holding stale, or holding orphaned. */
function describeDrift(current: string, expected: ReadonlyArray<MarketplaceEntry>): string[] {
	let actual: MarketplaceEntry[] = [];
	try {
		const parsed = JSON.parse(current) as { plugins?: MarketplaceEntry[] };
		actual = Array.isArray(parsed.plugins) ? parsed.plugins : [];
	} catch {
		return ["marketplace.json is not parseable JSON"];
	}
	const lines: string[] = [];
	const actualByName = new Map(actual.map((entry) => [entry.name, entry]));
	const expectedByName = new Map(expected.map((entry) => [entry.name, entry]));
	for (const entry of expected) {
		const found = actualByName.get(entry.name);
		if (!found) lines.push(`${entry.name}: pinned in the hub but missing from the marketplace`);
		else if (found.version !== entry.version || found.source !== entry.source) {
			lines.push(`${entry.name}: marketplace entry is stale`);
		}
	}
	for (const entry of actual) {
		if (!expectedByName.has(entry.name)) lines.push(`${entry.name}: in the marketplace but not a pinned hub pack`);
	}
	return lines;
}

export function generateHubMarketplace(options: GenerateMarketplaceOptions = {}): GenerateMarketplaceResult {
	const root = options.root ? path.resolve(options.root) : path.resolve(import.meta.dirname, "../..");
	const destination = path.join(root, ".claude-plugin", "marketplace.json");
	const { content, entries, excluded, errors } = renderHubMarketplace({
		root,
		...(options.indexContent !== undefined ? { indexContent: options.indexContent } : {}),
		...(options.stagedDirs ? { stagedDirs: options.stagedDirs } : {}),
	});

	if (errors.length > 0) {
		return { ok: false, path: destination, content, drift: false, driftLines: [], errors, entries, excluded };
	}

	const current = existsSync(destination) ? readFileSync(destination, "utf8") : null;
	if (options.check) {
		const drift = current !== content;
		return {
			ok: !drift,
			path: destination,
			content,
			drift,
			driftLines: drift ? describeDrift(current ?? "", entries) : [],
			errors,
			entries,
			excluded,
		};
	}

	if (options.write !== false) {
		mkdirSync(path.dirname(destination), { recursive: true });
		writeFileSync(destination, content);
	}
	return {
		ok: true,
		path: destination,
		content,
		drift: current !== content,
		driftLines: [],
		errors,
		entries,
		excluded,
	};
}
