// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Bounded, 1-based line-numbered source and test pre-injection packs for wiki
 * planning and page-writing dispatches.
 */

import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, posix } from "node:path";
import { isSameOrDescendant } from "../../../core/path-containment.js";
import { redactSecretString } from "../../../lib/secrets/redaction.js";
import type { Codewiki, CodewikiFile } from "../codewiki/schema.js";
import type { ResolvedWikiDepth, WikiPlanPage } from "./plan.js";
import { classifyOperationalFiles } from "./repo-files.js";

const MAX_FILE_BYTES = 128 * 1024;
const BINARY_PROBE_BYTES = 4096;
const PLAN_SUMMARY_MAX_CHARS = 4_000;
const README_MAX_LINES = 50;
const README_MAX_CHARS = 1_400;
const MANIFEST_MAX_LINES = 50;
const MANIFEST_MAX_CHARS = 1_200;
const OPS_LIST_MAX_PATHS = 20;
const SMALL_REPO_FILE_THRESHOLD = 60;
const SMALL_REPO_LIST_MAX_CHARS = 1_200;
const LARGE_REPO_TOP_DIRS = 25;
const MAX_INLINED_TESTS_BY_DEPTH: Record<ResolvedWikiDepth, number> = {
	simple: 1,
	medium: 2,
	detailed: 3,
};
const ARCH_FALLBACK_PRIMARY_SOURCES = 2;
const ARCH_MODULE_HEADERS_MAX_CHARS = 3_500;
const ARCH_MODULE_HEADERS_MAX_FILES = 25;
const ARCH_MODULE_HEADER_LINES = 4;
const ARCH_MODULE_MAX_EXPORTS = 12;
const MAX_IMPORTED_DEP_CHARS = 6_000;
const MIN_FILE_BUDGET = 2_000;

const PAGE_SOURCE_BUDGETS: Record<ResolvedWikiDepth, number> = {
	simple: 30_000,
	medium: 44_000,
	detailed: 56_000,
};

const ARCH_ROLE_PRIORITY: Record<CodewikiFile["role"], number> = {
	entry: 0,
	module: 1,
	config: 2,
	test: 3,
};

const SCHEMA_MODEL_CONFIG_RE =
	/(?:^|[/_.-])(?:schema|schemas|model|models|config|configs|settings|types|constants|options|params|contracts?)(?:[/_.-]|\.[^.]+$|$)/i;

const SECRET_FILENAME_RE = /(?:^\.env|\.pem$|\.key$|secret|credential|^id_rsa|^id_ed25519)/i;

const GENERIC_STEMS = new Set(["index", "main", "init", "__init__", "mod", "lib", "utils", "types"]);

const PRIMARY_MANIFEST_ORDER = [
	"package.json",
	"Cargo.toml",
	"pyproject.toml",
	"go.mod",
	"pom.xml",
	"build.gradle",
	"build.gradle.kts",
	"composer.json",
	"Gemfile",
	"Package.swift",
	"CMakeLists.txt",
	"Makefile",
	"setup.py",
	"setup.cfg",
	"mix.exs",
	"flake.nix",
	"deno.json",
	"deno.jsonc",
	"bunfig.toml",
	"tsconfig.json",
] as const;

function normalizeRelPath(relPath: string): string {
	return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function isSecretFilename(filePath: string): boolean {
	return SECRET_FILENAME_RE.test(basename(filePath));
}

function readContainedTextFile(cwd: string, relPath: string, maxBytes = MAX_FILE_BYTES): string | null {
	if (!relPath || isAbsolute(relPath) || relPath.startsWith("/") || relPath.startsWith("\\")) return null;
	const normalized = normalizeRelPath(relPath);
	if (normalized.length === 0) return null;
	const segments = normalized.split("/");
	if (segments.some((segment) => segment === "..")) return null;
	if (isSecretFilename(normalized)) return null;

	let rootReal: string;
	let targetReal: string;
	try {
		rootReal = realpathSync(cwd);
		targetReal = realpathSync(join(cwd, normalized));
	} catch {
		return null;
	}
	if (!isSameOrDescendant(targetReal, rootReal)) return null;
	if (isSecretFilename(targetReal)) return null;

	let fd: number | undefined;
	try {
		fd = openSync(targetReal, constants.O_RDONLY | constants.O_NONBLOCK);
		const stat = fstatSync(fd);
		if (!stat.isFile()) return null;
		const toRead = Math.min(stat.size, maxBytes);
		if (toRead === 0) return "";
		const buffer = Buffer.alloc(toRead);
		let offset = 0;
		while (offset < toRead) {
			const count = readSync(fd, buffer, offset, toRead - offset, null);
			if (count === 0) break;
			offset += count;
		}
		const slice = buffer.subarray(0, offset);
		const probeLen = Math.min(slice.length, BINARY_PROBE_BYTES);
		if (slice.subarray(0, probeLen).includes(0)) return null;
		return redactSecretString(slice.toString("utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function splitLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

function formatNumberedLines(text: string, maxChars: number): string {
	const lines = splitLines(text);
	const total = lines.length;
	if (total === 0) return "";
	const out: string[] = [];
	let used = 0;
	for (let i = 0; i < total; i += 1) {
		const entry = `${i + 1} | ${lines[i] ?? ""}`;
		const added = out.length === 0 ? entry.length : entry.length + 1;
		if (used + added > maxChars) {
			const notice = `[truncated after line ${out.length} of ${total}; use read with offset=${out.length + 1} only if needed]`;
			return out.length > 0 ? `${out.join("\n")}\n${notice}` : notice;
		}
		out.push(entry);
		used += added;
	}
	return out.join("\n");
}

function excerptBounded(text: string, maxLines: number, maxChars: number): string {
	const lines = splitLines(text);
	const total = lines.length;
	if (total === 0 || maxChars <= 0) return "";
	const limit = Math.min(total, maxLines);
	const out: string[] = [];
	let used = 0;
	for (let i = 0; i < limit; i += 1) {
		const line = lines[i] ?? "";
		const added = out.length === 0 ? line.length : line.length + 1;
		if (used + added > maxChars) break;
		out.push(line);
		used += added;
	}
	const body = out.join("\n");
	if (out.length < total) {
		const notice = `[truncated after line ${out.length} of ${total}]`;
		const withNotice = body.length > 0 ? `${body}\n${notice}` : notice;
		if (withNotice.length <= maxChars) return withNotice;
	}
	return body;
}

function pickRootReadme(files: readonly string[]): string | null {
	const candidates = files
		.filter((file) => !file.includes("/") && /^readme(?:\.[^/]+)?$/i.test(file))
		.sort((a, b) => {
			const aMd = a.toLowerCase() === "readme.md" ? 0 : 1;
			const bMd = b.toLowerCase() === "readme.md" ? 0 : 1;
			return aMd - bMd || (a < b ? -1 : a > b ? 1 : 0);
		});
	return candidates[0] ?? null;
}

function pickPrimaryManifest(files: readonly string[]): string | null {
	const rootByLower = new Map<string, string>();
	for (const file of files) {
		if (file.includes("/")) continue;
		const lower = file.toLowerCase();
		if (!rootByLower.has(lower)) rootByLower.set(lower, file);
	}
	for (const candidate of PRIMARY_MANIFEST_ORDER) {
		const match = rootByLower.get(candidate.toLowerCase());
		if (match) return match;
	}
	return null;
}

function buildInventoryLines(files: readonly string[], maxChars: number): string {
	if (files.length === 0) return "";
	if (files.length <= SMALL_REPO_FILE_THRESHOLD) {
		const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
		const out: string[] = [];
		let used = 0;
		for (const file of sorted) {
			const line = `- ${file}`;
			const added = out.length === 0 ? line.length : line.length + 1;
			if (used + added > maxChars) {
				const remaining = sorted.length - out.length;
				const notice = `- ... (+${remaining} more)`;
				if (used + (out.length === 0 ? notice.length : notice.length + 1) <= maxChars) out.push(notice);
				break;
			}
			out.push(line);
			used += added;
		}
		return out.join("\n");
	}
	const counts = new Map<string, number>();
	for (const file of files) {
		const dirs = file.split("/").slice(0, -1);
		const key = dirs.length === 0 ? "." : dirs.slice(0, 2).join("/");
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const top = [...counts.entries()]
		.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
		.slice(0, LARGE_REPO_TOP_DIRS);
	const out: string[] = [];
	let used = 0;
	for (const [dir, count] of top) {
		const line = `- ${dir}: ${count} ${count === 1 ? "file" : "files"}`;
		const added = out.length === 0 ? line.length : line.length + 1;
		if (used + added > maxChars) break;
		out.push(line);
		used += added;
	}
	return out.join("\n");
}

function appendBoundedSection(sections: string[], usedChars: number, heading: string, body: string): number {
	if (body.length === 0) return usedChars;
	const sep = sections.length === 0 ? 0 : 2;
	const block = `${heading}\n${body}`;
	if (usedChars + sep + block.length > PLAN_SUMMARY_MAX_CHARS) return usedChars;
	sections.push(block);
	return usedChars + sep + block.length;
}

/**
 * Build a compact, strictly bounded (<= 4,000 chars) summary pack for the wiki
 * planning pass: root README excerpt, primary manifest excerpt, operational
 * files list, and repository file inventory.
 */
export function buildPlanSummaryPack(cwd: string, workspaceFiles: readonly string[]): string {
	const normalized = [...new Set(workspaceFiles.map(normalizeRelPath).filter((p) => p.length > 0))];
	const classified = classifyOperationalFiles(normalized);
	const sections: string[] = [];
	let used = 0;

	const readmePath = pickRootReadme(classified.overviewFiles) ?? pickRootReadme(normalized);
	if (readmePath) {
		const content = readContainedTextFile(cwd, readmePath, MAX_FILE_BYTES);
		if (content !== null && content.length > 0) {
			const heading = `### \`${readmePath}\``;
			const overhead = (sections.length === 0 ? 0 : 2) + heading.length + 1 + "```text\n\n```".length;
			const budget = Math.min(README_MAX_CHARS, PLAN_SUMMARY_MAX_CHARS - used - overhead);
			const excerpt = excerptBounded(content, README_MAX_LINES, budget);
			if (excerpt.length > 0) {
				used = appendBoundedSection(sections, used, heading, `\`\`\`text\n${excerpt}\n\`\`\``);
			}
		}
	}

	const manifestPath = pickPrimaryManifest(classified.overviewFiles) ?? pickPrimaryManifest(normalized);
	if (manifestPath && manifestPath !== readmePath) {
		const content = readContainedTextFile(cwd, manifestPath, MAX_FILE_BYTES);
		if (content !== null && content.length > 0) {
			const heading = `### \`${manifestPath}\``;
			const overhead = (sections.length === 0 ? 0 : 2) + heading.length + 1 + "```text\n\n```".length;
			const budget = Math.min(MANIFEST_MAX_CHARS, PLAN_SUMMARY_MAX_CHARS - used - overhead);
			const excerpt = excerptBounded(content, MANIFEST_MAX_LINES, budget);
			if (excerpt.length > 0) {
				used = appendBoundedSection(sections, used, heading, `\`\`\`text\n${excerpt}\n\`\`\``);
			}
		}
	}

	const opsList = classified.allOpsFiles.length > 0 ? classified.allOpsFiles : classified.opsFiles;
	if (opsList.length > 0) {
		const heading = "### Operational files";
		const overhead = (sections.length === 0 ? 0 : 2) + heading.length + 1;
		const budget = PLAN_SUMMARY_MAX_CHARS - used - overhead;
		if (budget > 0) {
			const shown = opsList.slice(0, OPS_LIST_MAX_PATHS);
			const lines: string[] = [];
			let listUsed = 0;
			for (const file of shown) {
				const line = `- ${file}`;
				const added = lines.length === 0 ? line.length : line.length + 1;
				if (listUsed + added > budget) break;
				lines.push(line);
				listUsed += added;
			}
			const omitted = opsList.length - lines.length;
			if (omitted > 0) {
				const more = `- ... (+${omitted} more)`;
				if (listUsed + (lines.length === 0 ? more.length : more.length + 1) <= budget) lines.push(more);
			}
			if (lines.length > 0) {
				used = appendBoundedSection(sections, used, heading, lines.join("\n"));
			}
		}
	}

	if (normalized.length > 0) {
		const heading =
			normalized.length <= SMALL_REPO_FILE_THRESHOLD
				? `### Repository files (${normalized.length})`
				: `### Repository directories (${normalized.length} files)`;
		const overhead = (sections.length === 0 ? 0 : 2) + heading.length + 1;
		const budget = Math.min(SMALL_REPO_LIST_MAX_CHARS, PLAN_SUMMARY_MAX_CHARS - used - overhead);
		if (budget > 0) {
			const body = buildInventoryLines(normalized, budget);
			if (body.length > 0) {
				used = appendBoundedSection(sections, used, heading, body);
			}
		}
	}

	const result = sections.join("\n\n");
	return result.length <= PLAN_SUMMARY_MAX_CHARS ? result : result.slice(0, PLAN_SUMMARY_MAX_CHARS);
}

function fileStem(filePath: string): string {
	const base = posix.basename(normalizeRelPath(filePath));
	return base.replace(/\.[^.]+$/, "").toLowerCase();
}

function matchFocusedTests(codewiki: Codewiki, sources: readonly string[]): string[] {
	const fileByPath = new Map(codewiki.files.map((file) => [file.path, file] as const));
	const sourceIds = new Set<string>();
	const sourceStems = new Set<string>();
	for (const source of sources) {
		const indexed = fileByPath.get(source);
		if (indexed) sourceIds.add(indexed.id);
		const stem = fileStem(source);
		if (stem.length >= 3 && !GENERIC_STEMS.has(stem)) sourceStems.add(stem);
	}

	const edgeMatchedIds = new Set<string>();
	if (sourceIds.size > 0) {
		for (const edge of codewiki.edges) {
			if ("toFileId" in edge && sourceIds.has(edge.toFileId)) {
				edgeMatchedIds.add(edge.fileId);
			}
		}
	}

	const matched: Array<{ file: CodewikiFile; priority: 1 | 2 }> = [];
	for (const file of codewiki.files) {
		if (file.role !== "test") continue;
		if (edgeMatchedIds.has(file.id)) {
			matched.push({ file, priority: 1 });
			continue;
		}
		if (sourceStems.size > 0) {
			const testStem = fileStem(file.path);
			for (const stem of sourceStems) {
				if (testStem.includes(stem)) {
					matched.push({ file, priority: 2 });
					break;
				}
			}
		}
	}

	matched.sort(
		(a, b) =>
			a.priority - b.priority ||
			a.file.loc - b.file.loc ||
			(a.file.path < b.file.path ? -1 : a.file.path > b.file.path ? 1 : 0),
	);
	return matched.map((entry) => entry.file.path);
}

export interface BuildPageSourcePackInput {
	cwd: string;
	codewiki: Codewiki;
	page: WikiPlanPage;
	depth: ResolvedWikiDepth;
	workspaceFiles?: readonly string[];
}

export interface PageSourcePack {
	section: string;
	relatedTests: string[];
	fullInlinedPaths: Set<string>;
}

interface LoadedPackFile {
	path: string;
	text: string;
	totalLines: number;
	fullNumbered: string;
}

function loadPackFiles(cwd: string, paths: readonly string[]): LoadedPackFile[] {
	const loaded: LoadedPackFile[] = [];
	for (const relPath of paths) {
		const text = readContainedTextFile(cwd, relPath, MAX_FILE_BYTES);
		if (text === null) continue;
		loaded.push({
			path: relPath,
			text,
			totalLines: splitLines(text).length,
			fullNumbered: formatNumberedLines(text, Number.POSITIVE_INFINITY),
		});
	}
	return loaded;
}

function allocateWaterFill(items: readonly LoadedPackFile[], totalBudget: number): Map<string, number> {
	const budgets = new Map<string, number>();
	if (items.length === 0) return budgets;
	const totalFull = items.reduce((sum, item) => sum + item.fullNumbered.length, 0);
	if (totalFull <= totalBudget) {
		for (const item of items) budgets.set(item.path, item.fullNumbered.length);
		return budgets;
	}
	const bySize = [...items].sort((a, b) => a.fullNumbered.length - b.fullNumbered.length);
	let remainingBudget = totalBudget;
	for (let i = 0; i < bySize.length; i += 1) {
		const item = bySize[i];
		if (!item) continue;
		const remainingCount = bySize.length - i;
		const fairShare = Math.floor(remainingBudget / remainingCount);
		if (item.fullNumbered.length <= fairShare) {
			budgets.set(item.path, item.fullNumbered.length);
			remainingBudget -= item.fullNumbered.length;
		} else {
			const share = Math.max(MIN_FILE_BUDGET, fairShare);
			for (let j = i; j < bySize.length; j += 1) {
				const oversized = bySize[j];
				if (oversized) budgets.set(oversized.path, share);
			}
			break;
		}
	}
	return budgets;
}

function collectExportedSymbolNames(codewiki: Codewiki): Map<string, string[]> {
	const explicit = new Map<string, Array<{ name: string; line: number }>>();
	const fallback = new Map<string, Array<{ name: string; line: number }>>();
	for (const symbol of codewiki.symbols) {
		if (symbol.exported === true) {
			const list = explicit.get(symbol.fileId) ?? [];
			list.push({ name: symbol.name, line: symbol.line });
			explicit.set(symbol.fileId, list);
		} else if (symbol.exported !== false && !symbol.name.startsWith("_")) {
			const list = fallback.get(symbol.fileId) ?? [];
			list.push({ name: symbol.name, line: symbol.line });
			fallback.set(symbol.fileId, list);
		}
	}
	const result = new Map<string, string[]>();
	for (const file of codewiki.files) {
		const raw = explicit.get(file.id) ?? fallback.get(file.id);
		if (!raw || raw.length === 0) continue;
		raw.sort((a, b) => a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		const unique: string[] = [];
		const seen = new Set<string>();
		for (const item of raw) {
			if (seen.has(item.name)) continue;
			seen.add(item.name);
			unique.push(item.name);
		}
		if (unique.length > 0) result.set(file.id, unique);
	}
	return result;
}

function buildArchitectureModuleHeaders(cwd: string, codewiki: Codewiki): string {
	const nonTestFiles = codewiki.files
		.filter((file) => file.role !== "test")
		.sort(
			(a, b) =>
				(ARCH_ROLE_PRIORITY[a.role] ?? 3) - (ARCH_ROLE_PRIORITY[b.role] ?? 3) ||
				(a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
		)
		.slice(0, ARCH_MODULE_HEADERS_MAX_FILES);
	if (nonTestFiles.length === 0) return "";

	const exportsByFileId = collectExportedSymbolNames(codewiki);
	const heading = "## Codebase module headers";
	const entries: string[] = [];
	let used = heading.length;

	for (const file of nonTestFiles) {
		const normalized = normalizeRelPath(file.path);
		if (!normalized) continue;
		const exportsList = exportsByFileId.get(file.id) ?? [];
		const shownExports = exportsList.slice(0, ARCH_MODULE_MAX_EXPORTS);
		const exportsSuffix =
			shownExports.length > 0
				? ` | exports: ${shownExports.join(", ")}${exportsList.length > shownExports.length ? ", ..." : ""}`
				: "";
		const itemHeading = `### \`${normalized}\` (${file.loc} loc${exportsSuffix})`;
		const content = readContainedTextFile(cwd, normalized, MAX_FILE_BYTES);
		const headerLines =
			content !== null
				? splitLines(content)
						.filter((line) => line.trim().length > 0)
						.slice(0, ARCH_MODULE_HEADER_LINES)
				: [];

		const sep = 2;
		const remaining = ARCH_MODULE_HEADERS_MAX_CHARS - used - sep;
		if (remaining < itemHeading.length) break;

		if (headerLines.length === 0) {
			entries.push(itemHeading);
			used += sep + itemHeading.length;
			continue;
		}

		const fenceOverhead = itemHeading.length + 1 + "```text\n\n```".length;
		const bodyBudget = remaining - fenceOverhead;
		if (bodyBudget <= 0) {
			entries.push(itemHeading);
			used += sep + itemHeading.length;
			continue;
		}

		const fitted: string[] = [];
		let bodyUsed = 0;
		for (const line of headerLines) {
			const added = fitted.length === 0 ? line.length : line.length + 1;
			if (bodyUsed + added > bodyBudget) break;
			fitted.push(line);
			bodyUsed += added;
		}
		const block = fitted.length > 0 ? `${itemHeading}\n\`\`\`text\n${fitted.join("\n")}\n\`\`\`` : itemHeading;
		entries.push(block);
		used += sep + block.length;
	}

	if (entries.length === 0) return "";
	return [heading, ...entries].join("\n\n");
}

function findCompactImportedDependency(
	cwd: string,
	codewiki: Codewiki,
	sources: readonly string[],
	seen: ReadonlySet<string>,
	maxChars: number,
): LoadedPackFile | null {
	if (maxChars <= 0 || sources.length === 0) return null;
	const fileByPath = new Map<string, CodewikiFile>();
	const fileById = new Map<string, CodewikiFile>();
	for (const file of codewiki.files) {
		fileByPath.set(normalizeRelPath(file.path), file);
		fileById.set(file.id, file);
	}
	const sourceIds = new Set<string>();
	for (const source of sources) {
		const indexed = fileByPath.get(normalizeRelPath(source));
		if (indexed) sourceIds.add(indexed.id);
	}
	if (sourceIds.size === 0) return null;

	const refCounts = new Map<string, number>();
	for (const edge of codewiki.edges) {
		if (!("toFileId" in edge)) continue;
		if (!sourceIds.has(edge.fileId) || sourceIds.has(edge.toFileId)) continue;
		refCounts.set(edge.toFileId, (refCounts.get(edge.toFileId) ?? 0) + 1);
	}

	const candidates: Array<{ path: string; file: CodewikiFile; refs: number }> = [];
	for (const [fileId, refs] of refCounts) {
		const target = fileById.get(fileId);
		if (!target || target.role === "test") continue;
		const normalized = normalizeRelPath(target.path);
		if (!normalized || seen.has(normalized)) continue;
		if (target.role !== "config" && !SCHEMA_MODEL_CONFIG_RE.test(normalized)) continue;
		candidates.push({ path: normalized, file: target, refs });
	}
	candidates.sort(
		(a, b) => b.refs - a.refs || a.file.loc - b.file.loc || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
	);

	for (const candidate of candidates) {
		const text = readContainedTextFile(cwd, candidate.path, MAX_FILE_BYTES);
		if (text === null) continue;
		const fullNumbered = formatNumberedLines(text, Number.POSITIVE_INFINITY);
		if (fullNumbered.length <= maxChars) {
			return {
				path: candidate.path,
				text,
				totalLines: splitLines(text).length,
				fullNumbered,
			};
		}
	}
	return null;
}

/**
 * Build a depth-budgeted, 1-based line-numbered source and focused-test pack
 * for a single wiki page dispatch.
 */
export function buildPageSourcePack(input: BuildPageSourcePackInput): PageSourcePack {
	const isArchitecture = input.page.path === "architecture.md";
	const sourceCandidates: string[] = [];
	const seen = new Set<string>();
	const pushSource = (relPath: string): boolean => {
		const normalized = normalizeRelPath(relPath);
		if (!normalized || seen.has(normalized)) return false;
		seen.add(normalized);
		sourceCandidates.push(normalized);
		return true;
	};

	if (isArchitecture) {
		const overviewFiles =
			input.workspaceFiles && input.workspaceFiles.length > 0
				? classifyOperationalFiles(input.workspaceFiles).overviewFiles
				: [];
		for (const overview of overviewFiles) pushSource(overview);
		if (overviewFiles.length === 0) {
			let primarySources = 0;
			for (const source of input.page.sources) {
				if (primarySources >= ARCH_FALLBACK_PRIMARY_SOURCES) break;
				if (pushSource(source)) primarySources += 1;
			}
		}
	} else {
		for (const source of input.page.sources) pushSource(source);
	}

	const relatedTests = isArchitecture ? [] : matchFocusedTests(input.codewiki, input.page.sources);
	const loadedSources = loadPackFiles(input.cwd, sourceCandidates);
	const totalBudget = PAGE_SOURCE_BUDGETS[input.depth];

	// Pass 1: allocate budget to owned sources first so tests never truncate them.
	const budgets = allocateWaterFill(loadedSources, totalBudget);
	const usedChars = loadedSources.reduce((sum, item) => sum + (budgets.get(item.path) ?? MIN_FILE_BUDGET), 0);
	const remainingBudget = totalBudget - usedChars;

	// Pass 2: inline focused tests into remaining budget, capped by depth.
	const inlinedTests: LoadedPackFile[] = [];
	let testsAllocated = 0;
	if (!isArchitecture && remainingBudget >= MIN_FILE_BUDGET && relatedTests.length > 0) {
		const maxTests = MAX_INLINED_TESTS_BY_DEPTH[input.depth];
		const testCandidates: string[] = [];
		for (const testPath of relatedTests) {
			const normalized = normalizeRelPath(testPath);
			if (!normalized || seen.has(normalized)) continue;
			seen.add(normalized);
			testCandidates.push(normalized);
		}
		const loadedTests: LoadedPackFile[] = [];
		for (const relPath of testCandidates) {
			if (loadedTests.length >= maxTests) break;
			const text = readContainedTextFile(input.cwd, relPath, MAX_FILE_BYTES);
			if (text === null) continue;
			loadedTests.push({
				path: relPath,
				text,
				totalLines: splitLines(text).length,
				fullNumbered: formatNumberedLines(text, Number.POSITIVE_INFINITY),
			});
		}
		for (let k = loadedTests.length; k >= 1; k -= 1) {
			const subset = loadedTests.slice(0, k);
			const testBudgets = allocateWaterFill(subset, remainingBudget);
			const allocated = subset.reduce((sum, item) => sum + (testBudgets.get(item.path) ?? MIN_FILE_BUDGET), 0);
			if (allocated <= remainingBudget) {
				for (const item of subset) {
					const testBudget = testBudgets.get(item.path);
					if (testBudget !== undefined) budgets.set(item.path, testBudget);
					inlinedTests.push(item);
				}
				testsAllocated = allocated;
				break;
			}
		}
	}

	// Pass 3: for code pages, inline up to 1 compact imported schema/model/config dependency if budget remains.
	const inlinedDeps: LoadedPackFile[] = [];
	if (!isArchitecture && input.page.path !== "operations.md") {
		const depCap = Math.min(MAX_IMPORTED_DEP_CHARS, remainingBudget - testsAllocated);
		const importedDep = findCompactImportedDependency(input.cwd, input.codewiki, input.page.sources, seen, depCap);
		if (importedDep) {
			seen.add(importedDep.path);
			budgets.set(importedDep.path, importedDep.fullNumbered.length);
			inlinedDeps.push(importedDep);
		}
	}

	const loaded = [...loadedSources, ...inlinedTests, ...inlinedDeps];
	const fullInlinedPaths = new Set<string>();
	const blocks = loaded.map((item) => {
		const budget = budgets.get(item.path) ?? MIN_FILE_BUDGET;
		const isFull = budget >= item.fullNumbered.length;
		if (isFull) fullInlinedPaths.add(item.path);
		const body = isFull ? item.fullNumbered : formatNumberedLines(item.text, budget);
		return `### \`${item.path}\` (${item.totalLines} lines)\n\`\`\`text\n${body}\n\`\`\``;
	});

	if (isArchitecture) {
		const moduleHeaders = buildArchitectureModuleHeaders(input.cwd, input.codewiki);
		if (moduleHeaders.length > 0) blocks.push(moduleHeaders);
	}

	if (blocks.length === 0) return { section: "", relatedTests, fullInlinedPaths };
	return { section: blocks.join("\n\n"), relatedTests, fullInlinedPaths };
}
