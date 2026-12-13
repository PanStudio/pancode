// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { pancodeProjectRoot } from "../../core/project-root.js";
import { captureProjectSurface } from "../../core/workspace-trust.js";
import { resolvePancodeDirs } from "../../core/xdg.js";
import type { CapabilityFlags } from "./types/capability-flags.js";
import type { KnowledgeBaseEntry, KnowledgeBaseHit, KnowledgeBaseRoot } from "./types/knowledge-base.js";

/**
 * The operator's `model-catalog.d` overlays: YAML lists of catalog entries matched by substring, read
 * from the config dir, the project's `.pancode` dir when its settings are trusted, and
 * `PANCODE_MODEL_CATALOG_DIRS`, lowest precedence first.
 */
const MODEL_CATALOG_OVERLAY_DIR = "model-catalog.d";
export const MODEL_CATALOG_DIRS_ENV = "PANCODE_MODEL_CATALOG_DIRS";

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

function uniqueExistingDirs(paths: ReadonlyArray<string | null | undefined>): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const candidate of paths) {
		const path = candidate?.trim();
		if (!path || seen.has(path) || !isDirectory(path)) continue;
		seen.add(path);
		out.push(path);
	}
	return out;
}

function envOverlayDirs(): string[] {
	const raw = process.env[MODEL_CATALOG_DIRS_ENV]?.trim();
	if (!raw) return [];
	return raw
		.split(delimiter)
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
}

/** The project's overlay directory when one exists, trusted or not. */
function projectOverlayDir(cwd: string): string | null {
	const dir = join(pancodeProjectRoot(cwd, MODEL_CATALOG_OVERLAY_DIR), ".pancode", MODEL_CATALOG_OVERLAY_DIR);
	return isDirectory(dir) ? dir : null;
}

/**
 * A project's overlay rewrites request quirks and model metadata for every route, so it loads only beside project
 * settings the operator trusted as they are now: the trusted snapshot's root must be the overlay's own root, so a
 * subdirectory's approval never admits its repository's overlay, nor the reverse.
 */
function projectOverlayTrusted(cwd: string, dir: string): boolean {
	try {
		const settings = captureProjectSurface(cwd, "settings");
		return (
			settings.verdict === "trusted" &&
			realpathSync(dir) === join(settings.workspaceRoot, ".pancode", MODEL_CATALOG_OVERLAY_DIR)
		);
	} catch {
		// An unreadable workspace or overlay carries no consent.
		return false;
	}
}

/** The project overlay directory skipped because no trusted project settings stand beside it, or null. */
export function untrustedProjectModelCatalog(options: { cwd?: string } = {}): string | null {
	const cwd = options.cwd ?? process.cwd();
	const dir = projectOverlayDir(cwd);
	if (dir === null || projectOverlayTrusted(cwd, dir)) return null;
	// Listed in PANCODE_MODEL_CATALOG_DIRS, the operator loads it on purpose.
	return envOverlayDirs().some((entry) => resolve(entry) === resolve(dir)) ? null : dir;
}

/** Existing overlay roots, lowest precedence first: config dir, trusted project, then the env list in order. */
export function resolveModelCatalogOverlayRoots(options: { cwd?: string } = {}): KnowledgeBaseRoot[] {
	const cwd = options.cwd ?? process.cwd();
	const project = projectOverlayDir(cwd);
	return uniqueExistingDirs([
		join(resolvePancodeDirs().config, MODEL_CATALOG_OVERLAY_DIR),
		project !== null && projectOverlayTrusted(cwd, project) ? project : null,
		...envOverlayDirs(),
	]).map((dir) => ({ dir }));
}

/** A file the last load skipped: its path, and what is wrong with it, which can run over several lines. */
interface ModelCatalogOverlayProblem {
	path: string;
	message: string;
}

/**
 * Overlay entries in load order. A bad root throws from the constructor and from `reload`; a malformed file is
 * skipped alone and named in `problems()`, so the files beside it still load.
 */
export class ModelCatalogOverlays {
	private readonly roots: () => KnowledgeBaseRoot[];
	private loaded: KnowledgeBaseEntry[] = [];
	private skipped: ModelCatalogOverlayProblem[] = [];
	private loadedRoots = "";

	/** A function of roots is asked again on every reload, so trust withdrawn since construction takes effect. */
	constructor(roots: ReadonlyArray<string | KnowledgeBaseRoot> | (() => ReadonlyArray<string | KnowledgeBaseRoot>)) {
		this.roots = typeof roots === "function" ? () => normalizeRoots(roots()) : () => normalizeRoots(roots);
		this.reload();
	}

	/** Rereads every root; a root that cannot be listed leaves the previous entries in place while the roots are the same. */
	reload(): void {
		const roots = this.roots();
		const rootSet = roots.map((root) => root.dir).join("\u0000");
		// A root withdrawn since the last load (trust revoked, say) must not survive a failure to list another root.
		if (rootSet !== this.loadedRoots) {
			this.loaded = [];
			this.skipped = [];
			this.loadedRoots = rootSet;
		}
		const next: KnowledgeBaseEntry[] = [];
		const skipped: ModelCatalogOverlayProblem[] = [];
		for (const root of roots) {
			for (const file of collectYamlFiles(root.dir)) {
				try {
					const parsed = parseYaml(readFileSync(file.path, "utf8"));
					if (!Array.isArray(parsed)) throw new Error("must be a YAML list of catalog entries");
					next.push(...parsed.map(normalizeEntry));
				} catch (err) {
					skipped.push({ path: file.path, message: (err instanceof Error ? err.message : String(err)).trimEnd() });
				}
			}
		}
		this.loaded = next;
		this.skipped = skipped;
	}

	entries(): ReadonlyArray<KnowledgeBaseEntry> {
		return this.loaded;
	}

	/** One problem per file the last load skipped. */
	problems(): ReadonlyArray<ModelCatalogOverlayProblem> {
		return this.skipped;
	}
}

/**
 * The longest pattern contained in the id wins, case-insensitively; on a tie the later entry wins, so an
 * overlay beats the packaged tier and a higher-precedence overlay beats a lower one.
 */
export function substringCatalogLookup(
	entries: ReadonlyArray<KnowledgeBaseEntry>,
	modelId: string,
): KnowledgeBaseHit | null {
	const needle = modelId.toLowerCase();
	let best: { entry: KnowledgeBaseEntry; pattern: string } | null = null;
	for (const entry of entries) {
		for (const pattern of entry.matchPatterns) {
			if (!needle.includes(pattern.toLowerCase())) continue;
			if (best === null || pattern.length >= best.pattern.length) {
				best = { entry, pattern };
			}
		}
	}
	if (best === null) return null;
	const isFamilyMatch = best.pattern.toLowerCase() === best.entry.family.toLowerCase();
	return { entry: best.entry, matchKind: isFamilyMatch ? "family" : "alias" };
}

function normalizeRoots(roots: ReadonlyArray<string | KnowledgeBaseRoot>): KnowledgeBaseRoot[] {
	const out: KnowledgeBaseRoot[] = [];
	const seen = new Set<string>();
	for (const raw of roots.map((entry) => (typeof entry === "string" ? { dir: entry } : entry))) {
		const dir = raw.dir.trim();
		if (dir.length === 0 || seen.has(dir)) continue;
		let isRootDir = false;
		try {
			isRootDir = statSync(dir).isDirectory();
		} catch (err) {
			if (raw.optional === true) continue;
			throw err;
		}
		if (!isRootDir) {
			if (raw.optional === true) continue;
			throw new Error(`knowledge base path is not a directory: ${dir}`);
		}
		seen.add(dir);
		out.push({ dir, ...(raw.optional === true ? { optional: true } : {}) });
	}
	return out;
}

function collectYamlFiles(dir: string): Array<{ path: string }> {
	const out: Array<{ path: string }> = [];
	const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
	for (const entry of entries) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...collectYamlFiles(path));
			continue;
		}
		if (!entry.isFile()) continue;
		if (!entry.name.endsWith(".yaml") && !entry.name.endsWith(".yml")) continue;
		out.push({ path });
	}
	return out;
}

function normalizeEntry(raw: unknown): KnowledgeBaseEntry {
	if (typeof raw !== "object" || raw === null) {
		throw new Error("every entry must be an object");
	}
	const candidate = raw as Record<string, unknown>;
	const family = candidate.family;
	const patterns = candidate.matchPatterns;
	const capabilities = candidate.capabilities;
	if (typeof family !== "string" || family.length === 0) {
		throw new Error("entry is missing 'family' string");
	}
	if (!Array.isArray(patterns) || patterns.some((p) => typeof p !== "string")) {
		throw new Error(`entry '${family}' needs matchPatterns: string[]`);
	}
	if (typeof capabilities !== "object" || capabilities === null || Array.isArray(capabilities)) {
		throw new Error(`entry '${family}' needs capabilities object`);
	}
	const entry: KnowledgeBaseEntry = {
		family,
		matchPatterns: patterns as string[],
		capabilities: capabilities as Partial<CapabilityFlags>,
	};
	if (candidate.quirks !== undefined) {
		if (typeof candidate.quirks !== "object" || candidate.quirks === null || Array.isArray(candidate.quirks)) {
			throw new Error(`entry '${family}' quirks must be an object`);
		}
		entry.quirks = candidate.quirks as Record<string, unknown>;
	}
	const metadata = candidate.pancode;
	if (metadata !== undefined) {
		if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
			throw new Error(`entry '${family}' pancode metadata must be an object`);
		}
		entry.pancode = metadata as Record<string, unknown>;
	}
	return entry;
}
