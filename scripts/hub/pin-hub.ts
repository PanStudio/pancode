// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { spawnSync } from "node:child_process";
import {
	accessSync,
	cpSync,
	existsSync,
	constants as fsConstants,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	type Stats,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import type { HubRevocation } from "../../src/core/hub-revocations.js";
import { safeResourceWrite } from "../../src/core/safe-resource-write.js";
import { HUB_ENTRY_KINDS } from "../../src/core/views/hub-words.js";
import { keepFrontmatterCacheInMemory } from "../../src/domains/agents/index.js";
import { validateHubPack } from "../../src/domains/hub/hub-validation.js";
import { type HubCatalogBaseline, validateHubCatalog } from "../../src/domains/plugins/catalog.js";
import type { HubDomain, HubLineage, HubRequirementRef } from "../../src/domains/plugins/hub-types.js";
import { buildPluginServers } from "./build-plugin-servers.js";
import { generateClaudeMcpFiles, generateHubMarketplace, REMOTE_SOURCE_URL } from "./generate-hub-marketplace.js";
import {
	buildRegistryRow,
	mergeCommunityRows,
	type RegistryRow,
	readCommunityRowFiles,
	readPublisherRegistry,
	readRevokedList,
	requiredDigestProblems,
	unpinnedLaunches,
} from "./pin-hub-remote.js";
import { pinSkillsCatalog } from "./pin-skills.js";

keepFrontmatterCacheInMemory();
const root = path.resolve(import.meta.dirname, "../..");
const destination = path.join(root, "hub", "index.yaml");
const checkMode = process.argv.includes("--check");
const requireBaseline = process.argv.includes("--require-baseline");
const verifyChanged = process.argv.includes("--verify-changed");
const bootstrapMode = process.argv.includes("--bootstrap");
const baselineFlagIndex = process.argv.indexOf("--baseline");
const explicitBaselineRef = baselineFlagIndex >= 0 ? process.argv[baselineFlagIndex + 1] : undefined;
if (baselineFlagIndex >= 0 && (!explicitBaselineRef || explicitBaselineRef.startsWith("-"))) {
	process.stderr.write("hub:pin: --baseline requires a git ref\n");
	process.exit(2);
}
const baselineFileFlagIndex = process.argv.indexOf("--baseline-file");
const explicitBaselineFile = baselineFileFlagIndex >= 0 ? process.argv[baselineFileFlagIndex + 1] : undefined;
if (baselineFileFlagIndex >= 0 && (!explicitBaselineFile || explicitBaselineFile.startsWith("-"))) {
	process.stderr.write("hub:pin: --baseline-file requires a file path\n");
	process.exit(2);
}

interface ParsedBaseline {
	label: string;
	entries: RegistryRow[];
	rowsByRef: Map<string, RegistryRow>;
	revoked: HubRevocation[];
}

const BASELINE_SHA256 = /^[a-f0-9]{64}$/u;
const BASELINE_KINDS = new Set<string>(HUB_ENTRY_KINDS);

function parseBaselineYaml(label: string, text: string): ParsedBaseline {
	let parsed: unknown;
	try {
		parsed = parse(text);
	} catch (error) {
		throw new Error(`baseline ${label} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
		throw new Error(`baseline ${label} must be a mapping containing an entries list`);
	const doc = parsed as { entries?: unknown; revoked?: unknown };
	if (!Array.isArray(doc.entries)) throw new Error(`baseline ${label} is missing an entries list`);
	const rowsByRef = new Map<string, RegistryRow>();
	for (const [index, item] of doc.entries.entries()) {
		const row = item as { kind?: unknown; name?: unknown; version?: unknown; sha256?: unknown } | null;
		if (
			!row ||
			typeof row !== "object" ||
			Array.isArray(row) ||
			typeof row.kind !== "string" ||
			!BASELINE_KINDS.has(row.kind) ||
			typeof row.name !== "string" ||
			row.name.trim().length === 0 ||
			typeof row.version !== "string" ||
			row.version.trim().length === 0 ||
			typeof row.sha256 !== "string" ||
			!BASELINE_SHA256.test(row.sha256)
		) {
			throw new Error(`baseline ${label}: entries[${index}] must carry valid kind, name, version, and sha256`);
		}
		const ref = `${row.kind}:${row.name}`;
		if (rowsByRef.has(ref)) throw new Error(`baseline ${label}: duplicate entry ${ref}`);
		rowsByRef.set(ref, row as RegistryRow);
	}
	if (doc.revoked !== undefined && !Array.isArray(doc.revoked))
		throw new Error(`baseline ${label}: revoked must be a list`);
	const revoked: HubRevocation[] = [];
	for (const [index, item] of (doc.revoked ?? []).entries()) {
		const record = item as { sha256?: unknown; reason?: unknown; date?: unknown } | null;
		if (
			!record ||
			typeof record !== "object" ||
			Array.isArray(record) ||
			typeof record.sha256 !== "string" ||
			!BASELINE_SHA256.test(record.sha256)
		)
			throw new Error(`baseline ${label}: revoked[${index}] must carry a valid sha256 digest`);
		revoked.push({
			sha256: record.sha256,
			reason: typeof record.reason === "string" ? record.reason : "",
			date: typeof record.date === "string" ? record.date : "",
		});
	}
	return { label, entries: [...rowsByRef.values()], rowsByRef, revoked };
}

function readGitIndexBaseline(ref: string): ParsedBaseline | null {
	const shown = spawnSync("git", ["show", `${ref}:hub/index.yaml`], {
		cwd: root,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (shown.status !== 0) return null;
	return parseBaselineYaml(ref, shown.stdout);
}

function readFileIndexBaseline(file: string): ParsedBaseline | null {
	if (!existsSync(file)) return null;
	return parseBaselineYaml(file, readFileSync(file, "utf8"));
}

function lastReleaseBaseline(): ParsedBaseline | null {
	const tag = spawnSync("git", ["describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"], {
		cwd: root,
		encoding: "utf8",
	});
	if (tag.status !== 0) return null;
	return readGitIndexBaseline(tag.stdout.trim());
}

const baselines: ParsedBaseline[] = [];
let releaseBaseline: ParsedBaseline | null = null;
let explicitBaseline: ParsedBaseline | null = null;
try {
	releaseBaseline = lastReleaseBaseline();
	if (releaseBaseline) baselines.push(releaseBaseline);
	if (explicitBaselineFile) {
		explicitBaseline = readFileIndexBaseline(explicitBaselineFile);
		if (!explicitBaseline) throw new Error(`could not read --baseline-file ${explicitBaselineFile}`);
		baselines.push(explicitBaseline);
	} else if (explicitBaselineRef) {
		explicitBaseline = readGitIndexBaseline(explicitBaselineRef);
		if (!explicitBaseline) throw new Error(`could not read hub/index.yaml at --baseline ${explicitBaselineRef}`);
		baselines.push(explicitBaseline);
	}
} catch (error) {
	process.stderr.write(
		`hub:${checkMode ? "check" : "pin"}: ${error instanceof Error ? error.message : String(error)}\n`,
	);
	process.exit(1);
}
if (requireBaseline && !explicitBaseline) {
	process.stderr.write(
		`hub:${checkMode ? "check" : "pin"}: --require-baseline requires --baseline or --baseline-file (a release tag never satisfies it)\n`,
	);
	process.exit(1);
}
const rowReuseBaseline = bootstrapMode
	? null
	: verifyChanged || requireBaseline
		? explicitBaseline
		: (explicitBaseline ?? releaseBaseline);

// ---------------------------------------------------------------------------
// 0. Stage each plugin's MCP server (`server.mjs`, `mcp.json`) and Claude Code
// `.mcp.json` in memory without writing into the repository. Staged copies are
// validated and hashed below; nothing is promoted to disk until every gate passes.
// ---------------------------------------------------------------------------
const servers = await buildPluginServers({ root });
const stagedServerMap = new Map(servers.outputs.map((file) => [file.path, file.content]));
const claudeForms =
	servers.errors.length > 0
		? { changed: [], outputs: [], errors: [] }
		: generateClaudeMcpFiles({ root, stagedFiles: stagedServerMap });
const buildErrors = [...servers.errors, ...claudeForms.errors];
if (buildErrors.length > 0) {
	for (const error of buildErrors) process.stderr.write(`hub plugin server error: ${error}\n`);
	process.exit(1);
}
if (checkMode && servers.changed.length + claudeForms.changed.length > 0) {
	for (const file of [...servers.changed, ...claudeForms.changed])
		process.stderr.write(`hub:check: ${file} does not match what its plugin's src/ builds\n`);
	process.stderr.write("Run `pnpm hub:pin` and commit the result.\n");
	process.exit(1);
}
const stagedPackageOutputs = [...servers.outputs, ...claudeForms.outputs];
const stagedDirs = new Map<string, string>();
if (!checkMode && stagedPackageOutputs.length > 0) {
	const stageRoot = mkdtempSync(path.join(tmpdir(), "pancode-hub-pin-stage-"));
	process.on("exit", () => rmSync(stageRoot, { recursive: true, force: true }));
	const byDir = new Map<string, Array<{ rel: string; content: string }>>();
	for (const output of stagedPackageOutputs) {
		const absolute = path.join(root, output.path);
		const dir = path.dirname(absolute);
		const list = byDir.get(dir) ?? [];
		list.push({ rel: path.basename(absolute), content: output.content });
		byDir.set(dir, list);
	}
	for (const [realDir, files] of byDir) {
		const copyDir = path.join(stageRoot, path.relative(root, realDir));
		mkdirSync(path.dirname(copyDir), { recursive: true });
		cpSync(realDir, copyDir, { recursive: true, verbatimSymlinks: true });
		for (const file of files) {
			const stagedTarget = path.join(copyDir, file.rel);
			rmSync(stagedTarget, { recursive: true, force: true });
			writeFileSync(stagedTarget, file.content, { flag: "wx" });
		}
		stagedDirs.set(realDir, copyDir);
	}
}

// ---------------------------------------------------------------------------
// 1. Validate curated packages and authoring templates
// ---------------------------------------------------------------------------
const KIND_DIRS = [
	{ dirName: "skills", expectedKind: "skill" },
	{ dirName: "plugins", expectedKind: "plugin" },
	{ dirName: "extensions", expectedKind: "extension" },
] as const;

interface PackageTarget {
	directory: string;
	expectedKind: string;
}

const packages: PackageTarget[] = [];
function collect(directory: string, expectedKind: string): void {
	if (existsSync(path.join(directory, "plugin.json")) || existsSync(path.join(directory, "pancode-extension.yaml"))) {
		packages.push({ directory, expectedKind });
		return;
	}
	for (const item of readdirSync(directory, { withFileTypes: true })) {
		if (item.isDirectory() && !item.name.startsWith(".")) collect(path.join(directory, item.name), expectedKind);
	}
}

for (const { dirName, expectedKind } of KIND_DIRS) {
	const kindDir = path.join(root, "hub", "packs", dirName);
	if (existsSync(kindDir)) collect(kindDir, expectedKind);
}

// Authoring templates to validate (explicitly excluded from catalog entries)
const templatesDir = path.join(root, "hub", "_authoring", "templates");
const templateTargets: string[] = [];
if (existsSync(templatesDir)) {
	for (const item of readdirSync(templatesDir, { withFileTypes: true })) {
		if (item.isDirectory() && !item.name.startsWith(".")) {
			const templatePath = path.join(templatesDir, item.name);
			if (existsSync(path.join(templatePath, "plugin.json"))) {
				templateTargets.push(templatePath);
			}
		}
	}
}

const validationErrors: string[] = [];

// A digest covers the whole tree, so a file or an empty directory git ignores
// (a test run's __pycache__, an editor backup) would pin bytes no clean clone
// has, and the package would then fail verification on every install. Every
// entry of every package goes to `git check-ignore` as raw NUL-separated
// paths, so quoting and empty directories cannot hide one; tracked files are
// never reported.
function packageEntries(directory: string): string[] {
	return readdirSync(directory, { recursive: true, withFileTypes: true }).map((entry) =>
		path.relative(root, path.join(entry.parentPath, entry.name)),
	);
}
const packagePaths = packages.flatMap((target) => packageEntries(target.directory));
const probe = spawnSync("git", ["check-ignore", "-z", "--stdin"], {
	cwd: root,
	input: `${packagePaths.join("\0")}\0`,
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
});
// Exit 1 means nothing matched; anything else but 0 means git could not answer
// (no checkout), and pinning then proceeds as it did before this check.
const ignoredPaths =
	probe.status === 0
		? probe.stdout
				.split("\0")
				.filter(Boolean)
				.map((file) => path.join(root, file))
		: [];
for (const target of packages) {
	const inside = ignoredPaths.filter((file) => file.startsWith(`${target.directory}${path.sep}`));
	if (inside.length > 0)
		validationErrors.push(
			`${path.relative(root, target.directory)}: holds files git ignores (${inside
				.slice(0, 3)
				.map((file) => path.relative(target.directory, file))
				.join(", ")}); remove them and pin again, or the digest will not match a clean clone`,
		);
	// Git carries no directory without a file under it, so the digest of a clean
	// clone would lack one just the same.
	const entries = readdirSync(target.directory, { recursive: true, withFileTypes: true });
	const holdingFiles = new Set<string>();
	for (const entry of entries) {
		if (entry.isDirectory()) continue;
		for (let dir = entry.parentPath; dir.startsWith(target.directory); dir = path.dirname(dir)) holdingFiles.add(dir);
	}
	const empty = entries
		.filter((entry) => entry.isDirectory() && !holdingFiles.has(path.join(entry.parentPath, entry.name)))
		.map((entry) => path.relative(target.directory, path.join(entry.parentPath, entry.name)));
	if (empty.length > 0)
		validationErrors.push(
			`${path.relative(root, target.directory)}: holds directories with no file under them (${empty
				.slice(0, 3)
				.join(", ")}); git does not carry them, so remove them and pin again, or the digest will not match a clean clone`,
		);
}

// Collect skill names in a lightweight pass so validateHubPack runs once per pack.
const knownSkills = new Set<string>();
for (const { directory } of packages) {
	for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
		if (!entry.isFile() || entry.name !== "SKILL.md") continue;
		const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(
			readFileSync(path.join(entry.parentPath, entry.name), "utf8"),
		)?.[1];
		let name = path.basename(entry.parentPath);
		if (fm) {
			try {
				const parsed = (parse(fm) as { name?: unknown } | null)?.name;
				if (typeof parsed === "string" && parsed.trim()) name = parsed.trim();
			} catch {
				// Full validation reports malformed frontmatter below.
			}
		}
		knownSkills.add(name);
	}
}
const validatedPackages: {
	directory: string;
	expectedKind: string;
	result: ReturnType<typeof validateHubPack>;
}[] = [];
// Warnings speak to whoever is pinning; the check runs inside every lint and stays quiet.
function reportAuthoringWarnings(result: ReturnType<typeof validateHubPack>): void {
	if (checkMode) return;
	for (const resource of result.validation.resources)
		for (const diag of resource.diagnostics)
			if (diag.severity === "warning")
				process.stderr.write(`hub warning: ${path.relative(root, diag.path ?? resource.path)}: ${diag.message}\n`);
}
for (const target of packages) {
	const effectiveDir = stagedDirs.get(target.directory) ?? target.directory;
	const result = validateHubPack(effectiveDir, { authoring: { knownSkills } });
	reportAuthoringWarnings(result);
	const launcherErrors = unpinnedLaunches(effectiveDir);
	if (!result.valid || launcherErrors.length > 0) {
		const msgs = [
			...result.diagnostics.map((d) => d.message),
			...result.validation.diagnostics.map((d) => `[${d.code}] ${d.message}`),
			...launcherErrors,
		];
		validationErrors.push(`${path.relative(root, target.directory)}: ${msgs.join("; ")}`);
	} else {
		validatedPackages.push({ ...target, result });
	}
}

// Validate authoring templates
for (const templatePath of templateTargets) {
	const result = validateHubPack(templatePath, { authoring: { knownSkills } });
	reportAuthoringWarnings(result);
	if (!result.valid) {
		const msgs = [
			...result.diagnostics.map((d) => d.message),
			...result.validation.diagnostics.map((d) => `[${d.code}] ${d.message}`),
		];
		validationErrors.push(`${path.relative(root, templatePath)}: ${msgs.join("; ")}`);
	}
}

if (validationErrors.length > 0) {
	for (const err of validationErrors) process.stderr.write(`hub validation error: ${err}\n`);
	process.stderr.write(
		`hub:${checkMode ? "check" : "pin"}: ${validationErrors.length} pack/template validation violation(s)\n`,
	);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// 2. Compute full-tree package pins and hold them to their versions. This comes
// before anything is written, so a refused pin leaves every generated file as it
// was. The registry itself is written below, once skill evidence is current.
// ---------------------------------------------------------------------------
// Editorial domain and lineage assignments for every bundled package, keyed by full ref.
// Domain (`category`) is never derived from a skill folder path.
// Lineage follows the maintainer's 2026-12-11 skill attestation ledger (lines 1-40):
// - Removed: skill:credentials, skill:experiment-protocol, skill:scientific-debugging, skill:scientific-modernization
// - Renamed: skill:coding-standards -> skill:ts-standards
const NATIVE: HubLineage = { kind: "native" };
const synthesized = (contribution: string, upstreams: string[] = []): HubLineage => ({
	kind: "synthesized",
	upstreams,
	contribution,
});
const MATT_POCOCK_SKILLS = "https://github.com/mattpocock/skills";
const MATT_POCOCK_REVISION = "5bcbabacf49c8158152a05ce361e0b5b846dd888";
const VERCEL_SKILLS = "https://github.com/vercel-labs/skills";
const VERCEL_SKILLS_REVISION = "d6a9216cb6f70efaec9906aa923dd4a3d4b1f5a3";

const BUNDLED_CATALOG_ASSIGNMENTS: Readonly<Record<HubRequirementRef, { category: HubDomain; lineage: HubLineage }>> = {
	// Developer tools (24; skill:credentials removed)
	"skill:ast-grep": {
		category: "developer-tools",
		lineage: synthesized(
			"Synthesized cross-model structural search workflow with PanCode scratch fixtures and safety constraints.",
			["https://github.com/ast-grep/agent-skill @ eeaf83b410 (MIT)"],
		),
	},
	"skill:ts-standards": { category: "developer-tools", lineage: NATIVE },
	"skill:prototype": {
		category: "developer-tools",
		lineage: {
			kind: "curated",
			upstream: `${MATT_POCOCK_SKILLS} (skills/engineering/prototype)`,
			revision: MATT_POCOCK_REVISION,
			license: "MIT",
			adaptation: "Adapted for PanCode tools, disposable scratch prototypes, and cross-model execution.",
		},
	},
	"skill:tdd": {
		category: "developer-tools",
		lineage: synthesized(
			"Synthesized cross-model test-driven development workflow combining named and community patterns for PanCode verification across models.",
			[MATT_POCOCK_SKILLS, "https://github.com/obra/superpowers"],
		),
	},
	"skill:web-debug": { category: "developer-tools", lineage: NATIVE },
	"skill:harden": {
		category: "developer-tools",
		lineage: synthesized(
			"Synthesized surface-indexed hardening audit workflow and Node builtins TLS key-share probe for PanCode.",
			["https://github.com/disler/post-quantum-cryptography-migrator @ 9236dc1 (MIT)"],
		),
	},
	"skill:branch-closeout": {
		category: "developer-tools",
		lineage: synthesized(
			"Synthesized cross-model branch verification, worktree cleanup, and ref audit workflow for PanCode.",
		),
	},
	"skill:code-review": {
		category: "developer-tools",
		lineage: synthesized("Synthesized cross-model evidence-grounded read-only code review procedure for PanCode."),
	},
	"skill:file-ticket": {
		category: "developer-tools",
		lineage: {
			kind: "curated",
			upstream: MATT_POCOCK_SKILLS,
			revision: MATT_POCOCK_REVISION,
			license: "MIT",
			adaptation: "Adapted for PanCode issue evidence capture, deduplication, confirmation, and gh tracker workflows.",
		},
	},
	"skill:fix-issue": {
		category: "developer-tools",
		lineage: synthesized("Synthesized cross-model issue diagnosis, targeted fix, and verification workflow for PanCode."),
	},
	"skill:resolve-merge-conflicts": {
		category: "developer-tools",
		lineage: synthesized("Synthesized cross-model Git conflict resolution and verification workflow for PanCode."),
	},
	"skill:ship": { category: "developer-tools", lineage: NATIVE },
	"skill:worktree-create": {
		category: "developer-tools",
		lineage: synthesized("Synthesized cross-model Git worktree creation and isolation workflow for PanCode."),
	},
	"skill:extension-authoring": { category: "developer-tools", lineage: NATIVE },
	"skill:find-skills": {
		category: "developer-tools",
		lineage: {
			kind: "curated",
			upstream: `${VERCEL_SKILLS} (skills/find-skills)`,
			revision: VERCEL_SKILLS_REVISION,
			license: "MIT",
			adaptation: "Adapted for PanHub catalog discovery and reviewed operator installation without unrequested installs.",
		},
	},
	"skill:herdr-contained": {
		category: "developer-tools",
		lineage: synthesized("Synthesized cross-model contained terminal orchestration procedure for PanCode."),
	},
	"skill:pancode-dev": { category: "developer-tools", lineage: NATIVE },
	"skill:pancode-test": { category: "developer-tools", lineage: NATIVE },
	"skill:skill-authoring": {
		category: "developer-tools",
		lineage: synthesized("Synthesized cross-model Agent Skills authoring and validation workflow tailored for PanCode."),
	},
	"plugin:ts-simplify": { category: "developer-tools", lineage: NATIVE },
	"extension:arena": { category: "developer-tools", lineage: NATIVE },
	"extension:campaign": { category: "developer-tools", lineage: NATIVE },
	"extension:local-status": { category: "developer-tools", lineage: NATIVE },
	"extension:research": { category: "developer-tools", lineage: NATIVE },

	// Planning, teamwork and learning (12)
	"skill:architecture": {
		category: "planning-and-teamwork",
		lineage: synthesized(
			"Synthesized cross-model architecture trade-off investigation and decision workflow for PanCode.",
		),
	},
	"skill:backlog": {
		category: "planning-and-teamwork",
		lineage: synthesized("Synthesized cross-model backlog decomposition and tracker creation workflow for PanCode."),
	},
	"skill:map-codebase": {
		category: "planning-and-teamwork",
		lineage: synthesized(
			"Synthesized cross-model codebase exploration and mapping workflow using PanCode code navigation.",
		),
	},
	"skill:prd": {
		category: "planning-and-teamwork",
		lineage: synthesized("Synthesized cross-model product requirements authoring workflow tailored for PanCode."),
	},
	"skill:tech-spec": {
		category: "planning-and-teamwork",
		lineage: synthesized("Synthesized cross-model typed technical specification workflow tailored for PanCode."),
	},
	"skill:context-handoff": {
		category: "planning-and-teamwork",
		lineage: synthesized(
			"Synthesized cross-model session handoff workflow combining community handoff patterns with PanCode session and state practice.",
		),
	},
	"skill:context-prime": {
		category: "planning-and-teamwork",
		lineage: synthesized(
			"Synthesized cross-model context priming procedure tailored for PanCode code navigation and scoped context loading.",
		),
	},
	"skill:socratic-tutor": {
		category: "planning-and-teamwork",
		lineage: synthesized("Synthesized cross-model interactive codebase tutoring workflow tailored for PanCode."),
	},
	"skill:design-council": { category: "planning-and-teamwork", lineage: NATIVE },
	"skill:plan-interview": {
		category: "planning-and-teamwork",
		lineage: {
			kind: "curated",
			upstream: `${MATT_POCOCK_SKILLS} (skills/productivity/grill-me)`,
			revision: MATT_POCOCK_REVISION,
			license: "MIT",
			adaptation: "Adapted phased plan stress-testing interview for PanCode ask_user prompts and compact decision logs.",
		},
	},
	"skill:sprint-plan": {
		category: "planning-and-teamwork",
		lineage: synthesized("Synthesized cross-model sprint slicing and task planning workflow tailored for PanCode."),
	},
	"skill:team-lead": { category: "planning-and-teamwork", lineage: NATIVE },

	// Science and data (4; experiment-protocol, scientific-debugging, scientific-modernization removed)
	"plugin:data-analytics": { category: "science-and-data", lineage: NATIVE },
	"plugin:science-data": { category: "science-and-data", lineage: NATIVE },
	"plugin:hpc": { category: "science-and-data", lineage: NATIVE },
	"plugin:life-science": { category: "science-and-data", lineage: NATIVE },

	// Documents and knowledge (2 bundled; pantldr and keepindex are external)
	"skill:report-writing": {
		category: "documents-and-knowledge",
		lineage: synthesized("Synthesized cross-model narrative report drafting workflow tailored for PanCode."),
	},
	"skill:deep-research": {
		category: "documents-and-knowledge",
		lineage: synthesized("Synthesized cross-model decision-driven multi-source research workflow tailored for PanCode."),
	},

	// Papers, citations and writing (2 bundled; pancite and both panwrite refs are external)
	"skill:arxiv-literature": { category: "papers-and-writing", lineage: NATIVE },
	"plugin:literature": { category: "papers-and-writing", lineage: NATIVE },

	// Communications (1 bundled; zulipchat is external)
	"skill:panvoice": { category: "communications", lineage: NATIVE },
};

const names = new Set<string>();
const assignedRefs = new Set<string>();
const assignmentErrors: string[] = [];
const localEntries: RegistryRow[] = validatedPackages.flatMap(({ directory, expectedKind, result }) => {
	if (!result.manifest) {
		throw new Error(`${directory}: missing manifest`);
	}
	const actualKind = result.manifest.pancode.kind ?? "plugin";
	if (actualKind !== expectedKind) {
		throw new Error(`${directory}: package kind "${actualKind}" does not match kind directory "${expectedKind}"`);
	}
	// Plugin-backed kinds share one install directory per scope and extensions
	// have their own, so a plugin and the extension serving it may share a name.
	const identity = `${expectedKind === "extension" ? "extension" : "plugin"}:${result.manifest.name}`;
	if (names.has(identity)) throw new Error(`duplicate hub pack identity: ${identity}`);
	names.add(identity);
	const ref = `${actualKind}:${result.manifest.name}` as HubRequirementRef;
	const assignment = BUNDLED_CATALOG_ASSIGNMENTS[ref];
	if (!assignment) {
		assignmentErrors.push(`${ref}: missing domain and lineage assignment in BUNDLED_CATALOG_ASSIGNMENTS`);
		return [];
	}
	assignedRefs.add(ref);
	const effectiveDir = stagedDirs.get(directory) ?? directory;
	const sourceUrl = path.relative(path.dirname(destination), directory).split(path.sep).join("/");
	const row = buildRegistryRow(effectiveDir, result, { sourceUrl }, assignment);
	for (const digestError of requiredDigestProblems(effectiveDir, row)) assignmentErrors.push(`${ref}: ${digestError}`);
	return [row];
});
for (const ref of Object.keys(BUNDLED_CATALOG_ASSIGNMENTS)) {
	if (!assignedRefs.has(ref))
		assignmentErrors.push(`${ref}: declared in BUNDLED_CATALOG_ASSIGNMENTS with no package under hub/packs`);
}
if (assignmentErrors.length > 0) {
	for (const error of assignmentErrors) process.stderr.write(`hub assignment error: ${error}\n`);
	process.stderr.write(`hub:${checkMode ? "check" : "pin"}: ${assignmentErrors.length} catalog assignment error(s)\n`);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// hub/defaults.yaml names the first-party packs a PanCode install gives once;
// their rows carry `default: true` for `upgrade --post-install` to read.
// ---------------------------------------------------------------------------
const defaultsFile = path.join(root, "hub", "defaults.yaml");
let defaultRefs: unknown = [];
if (existsSync(defaultsFile)) {
	const parsed = parse(readFileSync(defaultsFile, "utf8")) as unknown;
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		process.stderr.write("hub/defaults.yaml: must be a YAML mapping with a defaults list\n");
		process.exit(1);
	}
	defaultRefs = (parsed as { defaults?: unknown }).defaults ?? [];
}
if (!Array.isArray(defaultRefs) || defaultRefs.some((ref) => typeof ref !== "string")) {
	process.stderr.write("hub/defaults.yaml: defaults must be a list of kind:name refs\n");
	process.exit(1);
}
for (const ref of defaultRefs as string[]) {
	const row = localEntries.find((item) => `${item.kind}:${item.name}` === ref);
	if (row?.tier !== "core" || row.publisher !== "pancode") {
		process.stderr.write(`hub/defaults.yaml: ${ref} is not a core pancode pack under hub/packs\n`);
		process.exit(1);
	}
	row.default = true;
}

// ---------------------------------------------------------------------------
// 3a. Community rows. hub:pin fetches each row file's exact commit with
// enrolled publisher signature verification and regenerates its index row from
// the tree. hub:check enforces current publisher enrollment, requires the
// accepted baseline (unless --bootstrap), and with --verify-changed runs
// connected verification on new or changed remote declarations.
// ---------------------------------------------------------------------------
const community = readCommunityRowFiles(root);
const publishers = readPublisherRegistry(root);
const revokedList = readRevokedList(root);
const communityErrors: string[] = [...community.problems, ...publishers.problems, ...revokedList.problems];
const committedRows = new Map<string, RegistryRow>();
if (existsSync(destination)) {
	const committed = parse(readFileSync(destination, "utf8")) as { entries?: RegistryRow[] } | null;
	for (const row of committed?.entries ?? []) committedRows.set(`${row.kind}:${row.name}`, row);
}
const merged = mergeCommunityRows(community.files, {
	committedRows,
	...(rowReuseBaseline ? { baselineRows: rowReuseBaseline.rowsByRef } : {}),
	identities: names,
	check: checkMode,
	requireBaseline: requireBaseline || verifyChanged,
	verifyChanged: verifyChanged || bootstrapMode,
	bootstrap: bootstrapMode,
	publishers,
});
const communityEntries = merged.entries;
const fetchFailures = merged.failures.length;
const fetchedRows = merged.fetched;
communityErrors.push(...merged.errors);
for (const failure of merged.failures) process.stderr.write(`hub:${checkMode ? "check" : "pin"}: ${failure}\n`);
if (communityErrors.length > 0 || fetchFailures > 0) {
	for (const error of communityErrors) process.stderr.write(`hub community error: ${error}\n`);
	if (fetchFailures > 0) {
		process.stderr.write(
			`hub:${checkMode ? "check" : "pin"}: ${fetchFailures} community row(s) failed verification; refusing without writing generated files\n`,
		);
	} else if (checkMode) {
		process.stderr.write(`hub:check: ${communityErrors.length} community row violation(s); run pnpm hub:pin\n`);
	}
	process.exit(1);
}

const KIND_ORDER: Readonly<Record<string, number>> = { plugin: 0, skill: 1, extension: 2 };
const entries: RegistryRow[] = [...localEntries, ...communityEntries].sort(
	(a, b) => a.name.localeCompare(b.name) || (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9),
);

const content = `# Generated by pnpm hub:pin. SHA-256 covers every package file.\n${stringify({ entries, revoked: revokedList.revoked })}`;

// ---------------------------------------------------------------------------
// 3b. Run the single strict catalog-wide validator BEFORE promoting any output.
// ---------------------------------------------------------------------------
const contentBytes = Buffer.from(content, "utf8");
const parsedCandidate = parse(content) as unknown;
const catalogErrors: string[] = [];
const checksToRun: Array<HubCatalogBaseline | undefined> =
	baselines.length > 0
		? baselines.map((baseline) => ({ label: baseline.label, entries: baseline.entries, revoked: baseline.revoked }))
		: [undefined];
for (const baseline of checksToRun) {
	const validated = validateHubCatalog(parsedCandidate, destination, {
		mode: "bundled",
		packsRoot: path.dirname(destination),
		bytes: contentBytes,
		...(baseline ? { baseline } : {}),
	});
	for (const message of validated.diagnostics) {
		if (!catalogErrors.includes(message)) catalogErrors.push(message);
	}
}
if (catalogErrors.length > 0) {
	for (const error of catalogErrors) process.stderr.write(`hub catalog error: ${error}\n`);
	process.stderr.write(`hub:${checkMode ? "check" : "pin"}: ${catalogErrors.length} catalog validation violation(s)\n`);
	process.exit(1);
}

// ---------------------------------------------------------------------------
// 3c. Validate normalized skill pins and marketplace projection in memory
// BEFORE promoting any generated file to disk.
// ---------------------------------------------------------------------------
const skillResult = pinSkillsCatalog({ check: checkMode, write: false });
if (!skillResult.ok) {
	if (skillResult.errors.length > 0) {
		for (const err of skillResult.errors) process.stderr.write(`pin-skills: ${err}\n`);
	}
	if (checkMode) {
		if (skillResult.manifestDrift) {
			process.stderr.write(`pin-skills: ${skillResult.manifestPath} does not match the catalog content hashes\n`);
			for (const line of skillResult.manifestDriftLines) {
				process.stderr.write(`pin-skills:   ${line}\n`);
			}
		}
		process.stderr.write("pin-skills: run `pnpm run hub:skill:pin` or `pnpm run hub:pin` and commit the result\n");
	}
	process.exit(1);
}

const marketplace = generateHubMarketplace({
	root,
	check: checkMode,
	indexContent: content,
	stagedDirs,
});
for (const skip of marketplace.excluded) {
	process.stdout.write(
		`not published to Claude Code: ${skip.name} (${REMOTE_SOURCE_URL.test(skip.sourceUrl) ? skip.sourceUrl : `hub/${skip.sourceUrl}`}) — ${skip.reason}\n`,
	);
}
if (!marketplace.ok) {
	for (const error of marketplace.errors) process.stderr.write(`hub marketplace error: ${error}\n`);
	if (checkMode && marketplace.drift) {
		process.stderr.write(".claude-plugin/marketplace.json does not match the pinned packs\n");
		for (const line of marketplace.driftLines) process.stderr.write(`  ${line}\n`);
		process.stderr.write("Run `pnpm hub:pin` and commit the result.\n");
	}
	process.exit(1);
}

function nearestExistingDir(dir: string): string {
	let cur = dir;
	while (!existsSync(cur)) {
		const parent = path.dirname(cur);
		if (parent === cur) break;
		cur = parent;
	}
	return cur;
}

function commitStagedOutputs(outputs: ReadonlyArray<{ target: string; content: string }>): void {
	const planned: Array<{ target: string; content: string; previous: Buffer | null; mode?: number }> = [];
	for (const { target, content } of outputs) {
		let previous: Buffer | null = null;
		let mode: number | undefined;
		let stat: Stats | undefined;
		try {
			stat = lstatSync(target);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
		if (stat) {
			if (!stat.isFile()) throw new Error(`${path.relative(root, target)}: destination is not a regular file`);
			accessSync(target, fsConstants.W_OK);
			previous = readFileSync(target);
			mode = stat.mode & 0o777;
		}
		accessSync(nearestExistingDir(path.dirname(target)), fsConstants.W_OK | fsConstants.X_OK);
		if (previous !== null && Buffer.from(content, "utf8").equals(previous)) continue;
		planned.push({ target, content, previous, ...(mode !== undefined ? { mode } : {}) });
	}
	const applied: typeof planned = [];
	try {
		for (const item of planned) {
			safeResourceWrite(item.target, item.content, item.mode !== undefined ? { mode: item.mode } : {});
			applied.push(item);
		}
	} catch (error) {
		for (const item of [...applied].reverse()) {
			try {
				if (item.previous === null) rmSync(item.target, { force: true });
				else safeResourceWrite(item.target, item.previous, item.mode !== undefined ? { mode: item.mode } : {});
			} catch (rollbackError) {
				process.stderr.write(
					`hub:pin: rollback failed for ${path.relative(root, item.target)}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}\n`,
				);
			}
		}
		throw error;
	}
}

if (checkMode) {
	if (!existsSync(destination) || readFileSync(destination, "utf8") !== content) {
		process.stderr.write("The hub pins are stale; run pnpm hub:pin.\n");
		process.exit(1);
	}
	process.stdout.write(
		`Verified ${templateTargets.length} authoring templates, ${skillResult.entries.length} normalized skills, ${localEntries.length} full-tree hub pack pins, ${communityEntries.length} community rows against their row files, ${revokedList.revoked.length} revocations, and ${marketplace.entries.length} of ${entries.length} packages published as Claude Code marketplace entries.\n`,
	);
} else {
	try {
		commitStagedOutputs([
			...stagedPackageOutputs.map((file) => ({ target: path.join(root, file.path), content: file.content })),
			{ target: skillResult.manifestPath, content: skillResult.manifest },
			{ target: destination, content },
			{ target: marketplace.path, content: marketplace.content },
		]);
	} catch (error) {
		process.stderr.write(`hub:pin: ${error instanceof Error ? error.message : String(error)}\n`);
		process.exit(1);
	}
	process.stdout.write(
		`Validated ${templateTargets.length} templates, refreshed ${skillResult.entries.length} skills, pinned ${entries.length} packs (${fetchedRows} community rows fetched by commit), and published ${marketplace.entries.length} of ${entries.length} as Claude Code marketplace entries.\n`,
	);
}
