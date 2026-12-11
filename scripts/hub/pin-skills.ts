// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Regenerate hub/packs/skills/registry.yaml: the local pinned manifest of marketplace
 * skill content hashes (install-metadata-stripped, so installed copies stamped with
 * install-lifecycle frontmatter still compare equal to their audited source).
 * Run with `pnpm run hub:skill:pin` after editing any hub/packs/skills/<name>/SKILL.md.
 *
 * Runtime package discovery and installation use the shared `hub/index.yaml`.
 *
 * Modes:
 *   default          rewrite the manifest from the catalog
 *   --check          verify the manifest matches the catalog; exit 1 on drift
 *   --dir <path>     operate on a different catalog directory (tests)
 *
 * Malformed frontmatter is a hard failure in both modes: a skill file whose
 * YAML cannot be parsed must never be silently pinned under its folder name.
 * The catalog publishing contract (hub/_authoring/templates/skill/README.md) is
 * enforced here too: every catalog skill must carry the required publication
 * metadata with `pancode-audit: "pass"`.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "yaml";
import { ALL_TOOL_NAMES, isMcpToolName } from "../../src/core/tool-names.js";
import { splitToolList } from "../../src/domains/hub/common-loader.js";
import { SKILL_BODY_LINE_BUDGET } from "../../src/domains/hub/skills/authoring-check.js";
import { normalizedSkillHash } from "../../src/domains/hub/skills/content-hash.js";
import { metadataField, skillMetadata, skillTriggers } from "../../src/domains/hub/skills/skill-metadata.js";

/** Top-level frontmatter every published catalog skill must carry (hub/_authoring/templates/skill/README.md). */
const REQUIRED_CORE_KEYS = ["name", "description", "license"] as const;
/** `metadata` keys every published catalog skill must carry. */
const REQUIRED_METADATA_KEYS = ["pancode-registry-id", "pancode-source-url"] as const;
const PANCODE_TOOL_NAMES = new Set<string>(ALL_TOOL_NAMES);

interface PinSkillsOptions {
	catalogDir?: string;
	check?: boolean;
	write?: boolean;
}

interface PinSkillsResult {
	ok: boolean;
	entries: CatalogEntry[];
	errors: string[];
	manifestPath: string;
	manifest: string;
	manifestDrift: boolean;
	manifestDriftLines: string[];
}

interface PinEntry {
	name: string;
	/** Catalog-relative package path, e.g. "git/create-pr" (or just the folder name in a flat catalog). */
	path: string;
	version: string | null;
	sha256: string;
}

/** A pin entry plus the fields the published marketplace index carries. */
interface CatalogEntry extends PinEntry {
	description: string;
	/** `metadata.pancode-source-url`: the maintained source for this skill's publication record. */
	sourceUrl: string;
	audit: string;
	/** Catalog category folder, or null in a flat catalog. */
	category: string | null;
	/** Trigger phrases from `metadata.pancode-triggers`, published for promotion matching. */
	triggers: string[] | null;
}

/**
 * Skill package directories, recursively: a directory carrying its own
 * SKILL.md is a package (its subfolders such as references/ belong to it); a
 * directory without one is a category folder to descend into. Flat catalogs
 * are the depth-1 case of the same rule.
 */
function collectPackageDirs(dir: string, rel: string): string[] {
	const found: string[] = [];
	for (const dirent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
		if (!dirent.isDirectory() || dirent.name.startsWith(".") || dirent.name === "node_modules") continue;
		const childRel = rel.length > 0 ? `${rel}/${dirent.name}` : dirent.name;
		const child = path.join(dir, dirent.name);
		if (existsSync(path.join(child, "SKILL.md"))) found.push(childRel);
		else found.push(...collectPackageDirs(child, childRel));
	}
	return found;
}

/**
 * Catalog `allowed-tools` must name PanCode tools in canonical lowercase spelling.
 *
 * Not style enforcement. Claude Code reads the same key with the opposite
 * meaning: it merges the listed names into `alwaysAllowRules.command`, so a
 * declaration there *grants* pre-approval instead of narrowing, and its rule
 * matching is exact string equality with no case folding. PanCode's lowercase
 * names therefore match no Claude tool and stay inert when a catalog skill is
 * dropped into `.claude/skills`. Spelling one of them `Bash` would silently
 * auto-approve Bash in Claude Code for anyone who installed the skill. See
 * hub/packs/skills/README.md, "Claude Code interop".
 */
function toolSurfaceErrors(skillPath: string, fm: Record<string, unknown>, metadata: Record<string, string>): string[] {
	const errors: string[] = [];
	const surfaces: Array<[string, unknown]> = [
		["allowed-tools", fm["allowed-tools"]],
		["pancode-disallowed-tools", metadata["pancode-disallowed-tools"]],
	];
	for (const [key, value] of surfaces) {
		if (value === undefined) continue;
		if (typeof value !== "string" || value.includes(",")) {
			errors.push(`${skillPath}: ${key} must be one space-separated string`);
			continue;
		}
		for (const entry of splitToolList(value)) {
			// A full MCP capability name (`mcp_<id>__<tool>`) is PanCode's own spelling;
			// Claude Code names MCP tools `mcp__<server>__<tool>`, so it stays inert there.
			if (PANCODE_TOOL_NAMES.has(entry) || isMcpToolName(entry)) continue;
			const canonical = ALL_TOOL_NAMES.find((tool) => tool === entry.toLowerCase());
			errors.push(
				canonical
					? `${skillPath}: ${key} entry "${entry}" must be spelled "${canonical}"; a capitalized name grants tool approval in Claude Code instead of narrowing`
					: `${skillPath}: ${key} entry "${entry}" is not a PanCode tool name`,
			);
		}
	}
	return errors;
}

function collectEntries(catalogDir: string): { entries: CatalogEntry[]; errors: string[] } {
	const entries: CatalogEntry[] = [];
	const errors: string[] = [];
	for (const relPath of collectPackageDirs(catalogDir, "")) {
		const skillPath = path.join(catalogDir, relPath, "SKILL.md");
		const raw = readFileSync(skillPath, "utf8");
		const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
		if (!fmMatch?.[1]) {
			errors.push(`${skillPath}: missing YAML frontmatter`);
			continue;
		}
		let fm: Record<string, unknown> | null;
		try {
			const parsed = yaml.parse(fmMatch[1]) as unknown;
			if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
				errors.push(`${skillPath}: frontmatter must be a YAML object`);
				continue;
			}
			fm = parsed as Record<string, unknown>;
		} catch (err) {
			errors.push(`${skillPath}: invalid YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`);
			continue;
		}
		let name = path.basename(relPath);
		if (typeof fm.name === "string" && fm.name.trim().length > 0) {
			name = fm.name.trim();
		}
		for (const key of REQUIRED_CORE_KEYS) {
			const value = fm[key];
			if (typeof value !== "string" || value.trim().length === 0) {
				errors.push(`${skillPath}: missing required catalog frontmatter "${key}"`);
			}
		}
		const metadata = skillMetadata(fm);
		for (const key of REQUIRED_METADATA_KEYS) {
			if (metadataField(metadata, key) === undefined) {
				errors.push(`${skillPath}: missing required catalog metadata "${key}"`);
			}
		}
		const audit = metadataField(metadata, "pancode-audit");
		if (audit !== "pass") {
			errors.push(
				`${skillPath}: catalog skills must carry metadata pancode-audit: "pass" (found ${JSON.stringify(audit ?? null)})`,
			);
		}
		const sourceUrl = metadataField(metadata, "pancode-source-url") ?? "";
		// The published index installs from this URL, so a skill that moved
		// between categories without its source-url following would publish a
		// pointer at its old location: `pancode skills install <name>` would then
		// fetch a path the repository no longer has.
		if (sourceUrl.length > 0 && !sourceUrl.replace(/\/+$/, "").endsWith(`/${relPath}`)) {
			errors.push(`${skillPath}: pancode-source-url does not end with the catalog path "${relPath}": ${sourceUrl}`);
		}
		// An unquoted description containing " #" is silently cut at the # by the
		// YAML parser (a plain-scalar comment), so the published index and the
		// model's trigger surface see a fraction of the text. Require quoting.
		const descriptionLine = fmMatch[1].split(/\r?\n/).find((line) => /^description:\s*\S/.test(line));
		const descriptionValue = descriptionLine?.replace(/^description:\s*/, "") ?? "";
		if (descriptionValue.length > 0 && !/^['"]/.test(descriptionValue) && descriptionValue.includes(" #")) {
			errors.push(`${skillPath}: unquoted description contains " #", which YAML truncates as a comment; quote it`);
		}
		let triggers: string[] | null = null;
		if (metadata["pancode-triggers"] !== undefined) {
			triggers = skillTriggers(metadata);
			if (triggers.length === 0) {
				errors.push(`${skillPath}: metadata "pancode-triggers" must hold at least one phrase`);
				triggers = null;
			}
		}
		errors.push(...toolSurfaceErrors(skillPath, fm, metadata));
		// The package version lives only in plugin.json; it is what an installed copy compares.
		const manifestPath = path.join(catalogDir, relPath, "plugin.json");
		const manifestVersion = existsSync(manifestPath)
			? (JSON.parse(readFileSync(manifestPath, "utf8")) as { version?: unknown }).version
			: undefined;
		const version = typeof manifestVersion === "string" ? manifestVersion : null;
		// skill-authoring's sprawl rule, held here because a rule the catalog only
		// states is one 13 of its 34 skills had quietly outgrown.
		const bodyLines = raw.slice(fmMatch[0].length).trim().split(/\r?\n/).length;
		if (bodyLines > SKILL_BODY_LINE_BUDGET) {
			errors.push(
				`${skillPath}: body is ${bodyLines} lines, over the catalog's ${SKILL_BODY_LINE_BUDGET}; move reference material into references/ behind a conditional pointer`,
			);
		}
		const category = path.dirname(relPath);
		entries.push({
			name,
			path: relPath,
			version,
			sha256: normalizedSkillHash(raw),
			description: typeof fm.description === "string" ? fm.description.trim() : "",
			sourceUrl,
			audit: audit ?? "unknown",
			category: category === "." ? null : category,
			triggers,
		});
	}
	return { entries, errors };
}

/**
 * Render the manifest grouped by catalog category (the directory a package
 * lives under), with a comment heading per group so the file reads as the
 * catalog's table of contents. Still one YAML document with a single
 * `skills:` list; comments are invisible to the parser.
 */
function catalogOrder(entries: ReadonlyArray<CatalogEntry>): CatalogEntry[] {
	return [...entries].sort((a, b) => {
		const categoryOrder = path.dirname(a.path).localeCompare(path.dirname(b.path));
		return categoryOrder !== 0 ? categoryOrder : a.name.localeCompare(b.name);
	});
}

function renderManifest(entries: ReadonlyArray<CatalogEntry>): string {
	const lines: string[] = ["skills:"];
	let currentCategory: string | null = null;
	for (const entry of catalogOrder(entries)) {
		const category = path.dirname(entry.path);
		if (category !== currentCategory) {
			currentCategory = category;
			lines.push(`  # ── ${category === "." ? "(catalog root)" : category} ──`);
		}
		const pin: PinEntry = {
			name: entry.name,
			path: entry.path,
			version: entry.version,
			sha256: entry.sha256,
		};
		const rendered = yaml.stringify([pin]).trimEnd();
		lines.push(...rendered.split("\n").map((line) => `  ${line}`));
	}
	return [
		"# Pinned marketplace skill content hashes (install-metadata-stripped sha256).",
		"# Generated by `pnpm run hub:skill:pin`. At activation, an installed skill",
		"# carrying a registry-id is compared against its pinned hash;",
		"# a mismatch surfaces a drift warning.",
		`${lines.join("\n")}\n`,
	].join("\n");
}

/** Human drift summary: which pins are missing, stale, or orphaned. */
function describeDrift(current: string, expected: ReadonlyArray<PinEntry>): string[] {
	const lines: string[] = [];
	let pinned: PinEntry[] = [];
	try {
		const parsed = yaml.parse(current) as { skills?: PinEntry[] } | null;
		pinned = Array.isArray(parsed?.skills) ? parsed.skills : [];
	} catch {
		return ["registry.yaml is not parseable YAML"];
	}
	const pinnedByName = new Map(pinned.map((entry) => [entry.name, entry]));
	const expectedByName = new Map(expected.map((entry) => [entry.name, entry]));
	for (const entry of expected) {
		const pin = pinnedByName.get(entry.name);
		if (!pin) lines.push(`${entry.name}: in catalog but not pinned`);
		else if (pin.sha256 !== entry.sha256 || pin.version !== entry.version) {
			lines.push(`${entry.name}: pin is stale`);
		}
	}
	for (const pin of pinned) {
		if (!expectedByName.has(pin.name)) {
			lines.push(`${pin.name}: pinned but not in catalog`);
		}
	}
	return lines;
}

function readOrNull(file: string): string | null {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

export function pinSkillsCatalog(options: PinSkillsOptions = {}): PinSkillsResult {
	const repoRoot = path.resolve(import.meta.dirname, "../..");
	const catalogDir = options.catalogDir
		? path.resolve(options.catalogDir)
		: path.join(repoRoot, "hub", "packs", "skills");
	const manifestPath = path.join(catalogDir, "registry.yaml");
	const checkMode = options.check === true;

	const { entries, errors } = collectEntries(catalogDir);
	const manifest = renderManifest(entries);

	let manifestDrift = false;
	let manifestDriftLines: string[] = [];
	let ok = errors.length === 0;

	if (errors.length > 0) {
		return {
			ok: false,
			entries,
			errors,
			manifestPath,
			manifest,
			manifestDrift: false,
			manifestDriftLines: [],
		};
	}

	if (checkMode) {
		const currentManifest = readOrNull(manifestPath);
		if (currentManifest !== manifest) {
			manifestDrift = true;
			ok = false;
			manifestDriftLines = describeDrift(currentManifest ?? "", entries);
		}
	} else if (options.write !== false) {
		writeFileSync(manifestPath, manifest, "utf8");
	}

	return {
		ok,
		entries,
		errors,
		manifestPath,
		manifest,
		manifestDrift,
		manifestDriftLines,
	};
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
	const argv = process.argv.slice(2);
	const checkMode = argv.includes("--check");
	const dirFlagIndex = argv.indexOf("--dir");
	const dir = dirFlagIndex >= 0 && argv[dirFlagIndex + 1] ? (argv[dirFlagIndex + 1] as string) : undefined;
	const result = pinSkillsCatalog({ ...(dir ? { catalogDir: dir } : {}), check: checkMode });

	if (result.errors.length > 0) {
		for (const error of result.errors) process.stderr.write(`pin-skills: ${error}\n`);
		process.stderr.write(
			`pin-skills: ${result.errors.length} catalog contract violation(s); nothing was ${checkMode ? "checked" : "pinned"}\n`,
		);
		process.exit(1);
	}

	if (checkMode) {
		if (result.ok) {
			process.stdout.write(`registry pin check ok (${result.entries.length} skills)\n`);
			process.exit(0);
		}
		if (result.manifestDrift) {
			process.stderr.write(`pin-skills: ${result.manifestPath} does not match the catalog content hashes\n`);
			for (const line of result.manifestDriftLines) {
				process.stderr.write(`pin-skills:   ${line}\n`);
			}
		}
		process.stderr.write("pin-skills: run `pnpm run hub:skill:pin` and commit the result\n");
		process.exit(1);
	}

	process.stdout.write(`pinned ${result.entries.length} skills -> ${result.manifestPath}\n`);
}
