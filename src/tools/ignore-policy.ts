// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { relativePathEscapes } from "../core/path-containment.js";
import { toPosixPath } from "./path-utils.js";

/**
 * Shared exclusions for path-walking OBSERVE tools. Native rg/fd searches
 * honor gitignore rules as well as generated-directory and internal-state
 * exclusions. Pure-Node fallback walkers apply GENERATED_DIRS and internal
 * exclusions only; they do not interpret .gitignore or .ignore files, so their
 * visible paths can differ from native searches.
 *
 * The policy has three layers:
 *   1. ALWAYS excluded: pancode-internal state and .git. Never searchable unless
 *      the search root itself sits inside one of them (pointing a tool at
 *      .pancode explicitly means the caller wants those paths).
 *   2. .gitignore: honored natively by rg/fd. Outside a git repo the binaries
 *      get --no-require-git so plain .gitignore/.ignore files still apply;
 *      fallback walkers do not apply this layer. Inside a repo the default
 *      git-aware behavior keeps parent ignore rules
 *      from leaking across nested-repo boundaries.
 *   3. GENERATED_DIRS: universal build/dependency noise force-excluded even
 *      when a project forgets to gitignore it.
 *
 * `include_ignored: true` on grep/find disables layers 2 and 3 together;
 * layer 1 always stands.
 */

const ALWAYS_EXCLUDED_DIRS: ReadonlyArray<string> = [".pancode", ".fallow", ".git"];

const GENERATED_DIRS: ReadonlyArray<string> = [
	".cache",
	".next",
	".pytest_cache",
	".turbo",
	".venv",
	"build",
	"coverage",
	"dist",
	"node_modules",
	"target",
];

/**
 * Walk up from the search path to find the nearest ancestor holding a `.git`
 * marker (a directory in a normal repo, a file in worktrees/submodules).
 */
function findGitRepoRoot(startPath: string): string | null {
	let current = resolve(startPath);
	for (;;) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * Path segments of `searchPath` relative to its enclosing root (nearest `.git`
 * ancestor, or `process.cwd()` outside a repository). Ancestor segments above
 * the root, such as `<project>/.pancode/worktrees/<run>` or `/build/app`, must
 * not drop exclusions or disable `.gitignore` inside the workspace.
 */
function relativeSearchSegments(searchPath: string, gitRoot: string | null): string[] {
	const rel = relative(gitRoot ?? process.cwd(), resolve(searchPath));
	if (rel.length === 0) return [];
	return toPosixPath(rel)
		.split("/")
		.filter((segment) => segment.length > 0);
}

/**
 * Directories to force-exclude for a given search root, skipping any dir the
 * search path sits inside relative to the enclosing root: pointing a tool at
 * node_modules (or .pancode) means the caller wants those matches, so the
 * exclude must not suppress them.
 */
function excludedDirsFor(segments: ReadonlyArray<string>, includeIgnored: boolean): string[] {
	const segmentSet = new Set(segments);
	const dirs = includeIgnored ? ALWAYS_EXCLUDED_DIRS : [...ALWAYS_EXCLUDED_DIRS, ...GENERATED_DIRS];
	return dirs.filter((dir) => !segmentSet.has(dir));
}

/** Explain filtered no-matches without claiming anything about excluded paths' existence. */
export function internalSearchExclusionNotice(searchPath: string): string {
	const excluded = excludedDirsFor(relativeSearchSegments(searchPath, findGitRepoRoot(searchPath)), true);
	if (excluded.length === 0) return "";
	return `\n[Internal directories ${excluded.join(", ")} are excluded from this search, even with include_ignored=true. No match does not prove a supplied file is absent. Search inside its explicit directory (for example path=".pancode/prototypes") or read the supplied exact file.]`;
}

/**
 * What an empty search result says beside its emptiness: what was searched, that an empty match proves no file absent,
 * and the call that lists a directory. A worker that took one empty search for "the files are not there" reported a
 * populated src/ tree as missing (M-39), so the result states the limit of what it observed. `dir` names a directory
 * the caller knows exists; without one the call shows the placeholder.
 */
export function emptySearchText(searched: string, dir?: string): string {
	const listed = dir === undefined ? "<dir>/" : `${dir}/`;
	return `Searched ${searched}; nothing matched. An empty match is not evidence that files are absent: list a directory with code_nav mode=path query=${listed} or ls, and read the exact path before saying it does not exist.`;
}

/** The searched tree as the empty-result line names it: workspace-relative inside the cwd, absolute outside it. */
export function searchedTree(searchPath: string): string {
	const inside = relative(process.cwd(), searchPath);
	if (inside.length === 0) return ".";
	return relativePathEscapes(inside) ? toPosixPath(searchPath) : toPosixPath(inside);
}

/**
 * `.pancode/.gitignore` keeps generated files out of Git, not out of reach: a
 * search rooted inside the project's own `.pancode` directory asked for
 * exactly those files.
 */
function rootedInPancodeProjectDir(segments: ReadonlyArray<string>): boolean {
	return segments.includes(".pancode");
}

/** Ignore-policy argv fragment for ripgrep. */
export function rgIgnoreArgs(searchPath: string, includeIgnored: boolean): string[] {
	const gitRoot = findGitRepoRoot(searchPath);
	const segments = relativeSearchSegments(searchPath, gitRoot);
	const args = ["--hidden"];
	if (includeIgnored || rootedInPancodeProjectDir(segments)) args.push("--no-ignore");
	else if (gitRoot === null) args.push("--no-require-git");
	for (const dir of excludedDirsFor(segments, includeIgnored)) args.push("--glob", `!**/${dir}/**`);
	return args;
}

/** Ignore-policy argv fragment for fd. */
export function fdIgnoreArgs(searchPath: string, includeIgnored: boolean): string[] {
	const gitRoot = findGitRepoRoot(searchPath);
	const segments = relativeSearchSegments(searchPath, gitRoot);
	const args = ["--hidden"];
	if (includeIgnored || rootedInPancodeProjectDir(segments)) args.push("--no-ignore");
	else if (gitRoot === null) args.push("--no-require-git");
	for (const dir of excludedDirsFor(segments, includeIgnored)) args.push("--exclude", dir);
	return args;
}

/**
 * Directory names the pure-Node fallback walkers skip. The fallbacks cannot
 * read .gitignore, so the generated-dirs layer is their only stand-in for it.
 */
export function fallbackIgnoredDirs(includeIgnored: boolean): ReadonlySet<string> {
	return new Set(includeIgnored ? ALWAYS_EXCLUDED_DIRS : [...ALWAYS_EXCLUDED_DIRS, ...GENERATED_DIRS]);
}

// Glob matching primitives shared by the fallback walkers and code_nav.
// Moved from the deleted glob tool; the pattern dialect (*, **, ?, [abc])
// is unchanged.

export function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function escapeRegexChar(ch: string): string {
	return /[\\^$+?.()|{}]/.test(ch) ? `\\${ch}` : ch;
}

function escapeClassChar(ch: string): string {
	return /[\\\]^-]/.test(ch) ? `\\${ch}` : ch;
}

export function normalizeGlobInput(input: string): string {
	return input.replace(/\\/g, "/");
}

export function compileGlobRegex(pattern: string): RegExp {
	const normalized = normalizeGlobInput(pattern);
	if (normalized.length === 0) {
		throw new Error("glob: pattern must not be empty");
	}

	let regex = "^";
	for (let i = 0; i < normalized.length; ) {
		const ch = normalized[i];
		if (ch === undefined) break;

		if (ch === "*") {
			if (normalized[i + 1] === "*") {
				if (normalized[i + 2] === "/") {
					regex += "(?:.*\\/)?";
					i += 3;
					continue;
				}
				regex += ".*";
				i += 2;
				continue;
			}
			regex += "[^/]*";
			i += 1;
			continue;
		}

		if (ch === "?") {
			regex += "[^/]";
			i += 1;
			continue;
		}

		if (ch === "[") {
			const end = normalized.indexOf("]", i + 1);
			if (end === -1) {
				throw new Error(`glob: invalid pattern (unclosed character class): ${pattern}`);
			}
			let content = normalized.slice(i + 1, end);
			// `[!x]` and `[^x]` negate, as in fd and gitignore; a lone `!` or `^` is that character.
			const negated = content.length > 1 && (content[0] === "!" || content[0] === "^");
			if (negated) content = content.slice(1);
			if (content.length === 0) {
				throw new Error(`glob: invalid pattern (empty character class): ${pattern}`);
			}
			const chars = Array.from(content);
			// A `-` between two characters is a range; at either end it is literal.
			const body = chars
				.map((c, index) => (c === "-" && index > 0 && index < chars.length - 1 ? "-" : escapeClassChar(c)))
				.join("");
			// A negated class still matches within one path segment, like `?`.
			regex += negated ? `[^/${body}]` : `[${body}]`;
			i = end + 1;
			continue;
		}

		regex += escapeRegexChar(ch);
		i += 1;
	}

	regex += "$";
	try {
		return new RegExp(regex);
	} catch {
		// Only a class range can fail to compile here, such as the reversed `[z-a]`.
		throw new Error(`glob: invalid pattern (bad character class range): ${pattern}`);
	}
}
