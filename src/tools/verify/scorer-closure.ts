// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Base-commit scorer closure discovery for item 227 ("Score on base tooling").
 *
 * Resolves the scorer's supporting files from the baseline commit alone (package.json when a check runs a package
 * script, standard test/build configs, test-tooling directories, and bounded transitive static imports of tooling
 * files) and identifies candidate-added configs to strip so `measureCommitInCleanCheckout` restores the baseline
 * tooling while leaving candidate solution files intact.
 *
 * Known limits:
 * - Python startup hooks such as `sitecustomize.py`, `usercustomize.py`, or `.pth` files placed on Python import
 *   paths are not modeled outside `SCORER_CONFIG_PATTERNS` / restored tooling directories.
 * - Dynamic or computed non-literal imports (`import(expr)`, `require(expr)`, `importlib.import_module`) cannot be
 *   discovered statically from baseline source.
 * - Globs into arbitrary non-tooling directories not named by the check or its `package.json` script, and scorer
 *   helpers placed under ordinary source directories (`src/`, `lib/`, `app/`, `pkg/`, `packages/`), stay uncovered.
 */
import { posix } from "node:path";
import { relativePathEscapes } from "../../core/path-containment.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { git } from "../worktree-git.js";
import type { DeclaredCheck } from "./catalog.js";

const MAX_CLOSURE_FILES = 64;
const MAX_CLOSURE_DEPTH = 8;
const MAX_SOURCE_BYTES = 256 * 1024;

/** Known test and build config filenames restored from baseline in repo root and check cwd. */
const SCORER_CONFIG_PATTERNS: ReadonlyArray<RegExp> = [
	/^vitest\.config\.[cm]?[jt]s$/u,
	/^jest\.config(?:\.[cm]?[jt]s|\.json)$/u,
	/^playwright\.config\.[cm]?[jt]s$/u,
	/^mocha\.opts$/u,
	/^\.mocharc(?:\.(?:json|jsonc|ya?ml|[cm]?js))?$/u,
	/^pytest\.ini$/u,
	/^conftest\.py$/u,
	/^tox\.ini$/u,
	/^setup\.cfg$/u,
	/^pyproject\.toml$/u,
	/^tsconfig(?:\.[^/]+)?\.json$/u,
	/^babel\.config(?:\.[cm]?[jt]s|\.json)$/u,
	/^\.babelrc(?:\.(?:json|[cm]?js))?$/u,
];

const TEST_TOOLING_DIRS = new Set([
	"test",
	"tests",
	"__tests__",
	"spec",
	"specs",
	"fixtures",
	"testdata",
	"__fixtures__",
	"__mocks__",
]);

const SCRIPT_TOOLING_DIRS = new Set(["scripts", "bench", "benchmarks", "eval", "evals"]);
const SOURCE_ROOT_DIRS = new Set(["src", "lib", "app", "pkg", "packages"]);

const JS_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".ts", ".mts", ".cts", ".jsx", ".tsx"]);
const JS_RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"];

export interface ScorerClosure {
	/** Individual baseline files to restore (package.json, configs, static tooling imports, script targets). */
	files: string[];
	/** Baseline tooling directories to restore (and strip candidate-added files from). */
	dirs: string[];
	/** Candidate-added config or package.json files absent from baseline that must be stripped. */
	removeFiles: string[];
	/** True when `MAX_CLOSURE_FILES` or `MAX_CLOSURE_DEPTH` cut the transitive import walk short. */
	truncated: boolean;
}

function normalizePosix(rel: string): string | null {
	const normalized = posix.normalize(rel.replaceAll("\\", "/")).replace(/\/+$/u, "");
	if (normalized.length === 0 || normalized === "." || relativePathEscapes(normalized) || posix.isAbsolute(normalized)) {
		return null;
	}
	return normalized;
}

function isConfigFile(rel: string): boolean {
	const name = posix.basename(rel);
	return SCORER_CONFIG_PATTERNS.some((pattern) => pattern.test(name));
}

function isJsPath(rel: string): boolean {
	return JS_EXTENSIONS.has(posix.extname(rel));
}

function isPythonPath(rel: string): boolean {
	return posix.extname(rel) === ".py";
}

function listTreeEntries(root: string, ref: string, dir: string): Array<{ type: string; path: string }> {
	const target = dir.length > 0 ? `${ref}:${dir}` : ref;
	const out = git(root, ["ls-tree", "-z", target]);
	const entries: Array<{ type: string; path: string }> = [];
	for (const row of out.split("\0")) {
		if (row.length === 0) continue;
		const tab = row.indexOf("\t");
		if (tab < 0) continue;
		const meta = row.slice(0, tab).split(" ");
		const type = meta[1] ?? "";
		const name = row.slice(tab + 1);
		const full = dir.length > 0 ? `${dir}/${name}` : name;
		entries.push({ type, path: full });
	}
	return entries;
}

function existingBaselinePaths(root: string, ref: string, candidates: ReadonlyArray<string>): Set<string> {
	if (candidates.length === 0) return new Set();
	const out = git(root, ["--literal-pathspecs", "ls-tree", "-r", "-t", "--name-only", "-z", ref, "--", ...candidates]);
	return new Set(out.split("\0").filter((entry) => entry.length > 0));
}

function readBaselineText(root: string, ref: string, rel: string): string | null {
	const sizeText = git(root, ["cat-file", "-s", `${ref}:${rel}`]);
	const size = Number.parseInt(sizeText, 10);
	if (!Number.isFinite(size) || size < 0) {
		throw new Error(`unexpected git cat-file size '${sizeText}' for ${rel}`);
	}
	// Empty files and files over MAX_SOURCE_BYTES are skipped quietly without failing the measurement.
	if (size === 0 || size > MAX_SOURCE_BYTES) return null;
	return git(root, ["cat-file", "-p", `${ref}:${rel}`]);
}

/** Detect the package script name when `command` invokes npm/pnpm/yarn/bun run/test or `node --run`. */
function detectPackageScriptName(command: ReadonlyArray<string>): string | null {
	const bin = posix.basename((command[0] ?? "").replaceAll("\\", "/")).replace(/\.(?:exe|cmd|bat)$/iu, "");
	const args = command.slice(1);
	if (bin === "node") {
		for (let i = 0; i < args.length; i += 1) {
			const arg = args[i] ?? "";
			if (arg === "--run" && args[i + 1] !== undefined) return args[i + 1] as string;
			if (arg.startsWith("--run=") && arg.length > 6) return arg.slice(6);
		}
		return null;
	}
	if (bin !== "npm" && bin !== "pnpm" && bin !== "yarn" && bin !== "bun") return null;
	const nonFlags = args.filter((arg) => arg.length > 0 && !arg.startsWith("-"));
	const first = nonFlags[0];
	if (first === undefined) return null;
	if (first === "run" || first === "run-script") return nonFlags[1] ?? null;
	if (first === "test" || first === "t") return "test";
	if (bin === "pnpm" || bin === "yarn") return first;
	return null;
}

/** Extract repo-relative candidate paths mentioned in a package.json script command line. */
function scriptBodyCandidates(script: string, baseDir: string): string[] {
	const out = new Set<string>();
	for (const raw of script.split(/[\s;&|]+/u)) {
		const token = raw.replace(/^['"]+|['"]+$/gu, "");
		if (token.length === 0) continue;
		const eq = token.indexOf("=");
		const candidate = token.startsWith("-") ? (eq >= 0 ? token.slice(eq + 1) : "") : eq >= 0 ? "" : token;
		if (candidate.length === 0 || candidate.startsWith("-")) continue;
		const joined = baseDir.length > 0 ? posix.join(baseDir, candidate) : candidate;
		const normJoined = normalizePosix(joined);
		if (normJoined !== null) out.add(normJoined);
		const normRaw = normalizePosix(candidate);
		if (normRaw !== null) out.add(normRaw);
	}
	return [...out];
}

function jsImportSpecifiers(source: string): string[] {
	const specs = new Set<string>();
	const patterns = [
		/(?:^|[^\w$])(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["'](\.{1,2}\/[^"'\r\n]+)["']/gu,
		/(?:^|[^\w$])(?:require(?:\.resolve)?|import)\s*\(\s*["'](\.{1,2}\/[^"'\r\n]+)["']\s*\)/gu,
	];
	for (const pattern of patterns) {
		for (const match of source.matchAll(pattern)) {
			const spec = match[1];
			if (spec !== undefined) specs.add(spec);
		}
	}
	return [...specs];
}

function jsCandidatePaths(fromFile: string, spec: string): string[] {
	const dir = posix.dirname(fromFile);
	const raw = dir === "." ? spec : posix.join(dir, spec);
	const base = normalizePosix(raw);
	if (base === null) return [];
	const candidates = new Set<string>([base]);
	const ext = posix.extname(base);
	if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
		const stem = base.slice(0, -ext.length);
		const tsExt = ext === ".mjs" ? ".mts" : ext === ".cjs" ? ".cts" : ".ts";
		candidates.add(`${stem}${tsExt}`);
		if (ext === ".js") candidates.add(`${stem}.tsx`);
	} else if (ext.length === 0) {
		for (const e of JS_RESOLVE_EXTENSIONS) candidates.add(`${base}${e}`);
		for (const e of [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs"]) candidates.add(`${base}/index${e}`);
	}
	return [...candidates];
}

function pythonCandidatePaths(fromFile: string, relCwd: string, source: string): string[] {
	const candidates = new Set<string>();
	const fromDir = posix.dirname(fromFile);
	const addModule = (baseDir: string, dotted: string, names?: ReadonlyArray<string>): void => {
		const parts = dotted.split(".").filter((p) => p.length > 0);
		if (parts.length > 0) {
			const modRel = normalizePosix(
				baseDir.length > 0 && baseDir !== "." ? posix.join(baseDir, ...parts) : parts.join("/"),
			);
			if (modRel !== null) {
				candidates.add(`${modRel}.py`);
				candidates.add(`${modRel}/__init__.py`);
			}
		}
		for (const name of names ?? []) {
			if (!/^[A-Za-z_]\w*$/u.test(name)) continue;
			const subParts = [...parts, name];
			const subRel = normalizePosix(
				baseDir.length > 0 && baseDir !== "." ? posix.join(baseDir, ...subParts) : subParts.join("/"),
			);
			if (subRel !== null) {
				candidates.add(`${subRel}.py`);
				candidates.add(`${subRel}/__init__.py`);
			}
		}
	};

	for (const match of source.matchAll(/^[ \t]*from[ \t]+(\.+[\w.]*|[\w.]+)[ \t]+import[ \t]+([^\r\n#]+)/gmu)) {
		const target = match[1] ?? "";
		const imported = (match[2] ?? "")
			.replace(/[()]/gu, "")
			.split(",")
			.map(
				(part) =>
					part
						.trim()
						.split(/\s+as\s+/u)[0]
						?.trim() ?? "",
			)
			.filter((name) => name.length > 0);
		const dots = /^\.+/u.exec(target)?.[0].length ?? 0;
		if (dots > 0) {
			let anchor = fromDir === "." ? "" : fromDir;
			for (let i = 1; i < dots; i += 1) anchor = anchor.length === 0 ? ".." : posix.dirname(anchor);
			if (anchor === ".") anchor = "";
			if (!relativePathEscapes(anchor)) addModule(anchor, target.slice(dots), imported);
		} else {
			addModule("", target, imported);
			if (relCwd.length > 0) addModule(relCwd, target, imported);
		}
	}

	for (const match of source.matchAll(/^[ \t]*import[ \t]+([^\r\n#]+)/gmu)) {
		for (const part of (match[1] ?? "").split(",")) {
			const mod =
				part
					.trim()
					.split(/\s+as\s+/u)[0]
					?.trim() ?? "";
			if (!/^[\w.]+$/u.test(mod)) continue;
			addModule("", mod);
			if (relCwd.length > 0) addModule(relCwd, mod);
		}
	}
	return [...candidates];
}

function isScorerToolingPath(rel: string, relCwd: string, seedDirs: ReadonlySet<string>): boolean {
	if (isTestFilePath(rel) || isConfigFile(rel)) return true;
	const segments = rel.split("/");
	const dirSegments = segments.slice(0, -1);
	if (dirSegments.some((seg) => TEST_TOOLING_DIRS.has(seg) || SCRIPT_TOOLING_DIRS.has(seg))) return true;
	const dir = posix.dirname(rel);
	if (dir !== "." && dir !== relCwd && seedDirs.has(dir) && !SOURCE_ROOT_DIRS.has(segments[0] ?? "")) return true;
	return false;
}

function toolingDirForSeed(rel: string): string | null {
	const segments = rel.split("/");
	const dirSegments = segments.slice(0, -1);
	for (let i = 0; i < dirSegments.length; i += 1) {
		const seg = dirSegments[i] ?? "";
		if (TEST_TOOLING_DIRS.has(seg) || SCRIPT_TOOLING_DIRS.has(seg)) {
			return dirSegments.slice(0, i + 1).join("/");
		}
	}
	return null;
}

/**
 * Resolve the baseline scorer closure for `check`: package.json & script targets, standard test configs,
 * test-tooling directories, bounded transitive static imports of tooling files read at `baseline`, and
 * candidate-added configs in root or `check.cwd` that must be stripped. Fails closed on any Git error.
 */
export function resolveScorerClosure(options: {
	root: string;
	baseline: string;
	commit: string;
	check: DeclaredCheck;
	ownBaselinePaths: ReadonlyArray<string>;
	relCwd: string;
}): { ok: true; closure: ScorerClosure } | { ok: false; reason: string } {
	const { root, baseline, commit, check, ownBaselinePaths, relCwd } = options;
	try {
		const closureFiles = new Set<string>();
		const closureDirs = new Set<string>();
		const removeFiles = new Set<string>();
		const seedFiles = new Set<string>();
		const seedDirs = new Set<string>();

		const addSeed = (rel: string, includeAsFile: boolean): void => {
			if (includeAsFile) closureFiles.add(rel);
			if (isJsPath(rel) || isPythonPath(rel)) seedFiles.add(rel);
			const dir = posix.dirname(rel);
			if (dir !== ".") seedDirs.add(dir);
			const toolingDir = toolingDirForSeed(rel);
			if (toolingDir !== null) closureDirs.add(toolingDir);
		};

		for (const rel of ownBaselinePaths) addSeed(rel, false);

		const scriptName = detectPackageScriptName(check.command);

		// 1. Standard test configs and test-tooling dirs at repo root and check cwd, plus candidate-added configs to strip.
		const scanDirs = relCwd.length > 0 ? ["", relCwd] : [""];
		const relCwdInBaseline = relCwd.length === 0 || existingBaselinePaths(root, baseline, [relCwd]).has(relCwd);
		for (const dir of scanDirs) {
			const baselineEntries = dir.length === 0 || relCwdInBaseline ? listTreeEntries(root, baseline, dir) : [];
			const baselineBlobs = new Set<string>();
			for (const entry of baselineEntries) {
				const base = posix.basename(entry.path);
				if (entry.type === "blob") {
					baselineBlobs.add(entry.path);
					if (isConfigFile(entry.path)) addSeed(entry.path, true);
				} else if (entry.type === "tree" && TEST_TOOLING_DIRS.has(base)) {
					closureDirs.add(entry.path);
				}
			}
			for (const entry of listTreeEntries(root, commit, dir)) {
				if (entry.type !== "blob" || baselineBlobs.has(entry.path)) continue;
				if (isConfigFile(entry.path) || (scriptName !== null && posix.basename(entry.path) === "package.json")) {
					removeFiles.add(entry.path);
				}
			}
		}

		// 2. Package scripts: restore root and check.cwd package.json and seed paths named in the baseline script body.
		if (scriptName !== null) {
			const pkgCandidates = relCwd.length > 0 ? ["package.json", `${relCwd}/package.json`] : ["package.json"];
			const existingPkgs = existingBaselinePaths(root, baseline, pkgCandidates);
			for (const pkg of existingPkgs) closureFiles.add(pkg);
			const primaryPkg =
				relCwd.length > 0 && existingPkgs.has(`${relCwd}/package.json`)
					? `${relCwd}/package.json`
					: existingPkgs.has("package.json")
						? "package.json"
						: null;
			if (primaryPkg !== null) {
				const raw = readBaselineText(root, baseline, primaryPkg);
				if (raw !== null) {
					try {
						const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
						const body = parsed.scripts?.[scriptName];
						if (typeof body === "string" && body.length > 0) {
							const pkgDir = posix.dirname(primaryPkg);
							const candidates = scriptBodyCandidates(body, pkgDir === "." ? "" : pkgDir);
							for (const found of existingBaselinePaths(root, baseline, candidates)) {
								addSeed(found, true);
							}
						}
					} catch {
						// Malformed package.json at baseline: still restored whole, just yields no extra script seeds.
					}
				}
			}
		}

		// 3. Bounded transitive static import walk at baseline, stopping at ordinary solution files.
		const visited = new Set<string>(seedFiles);
		let frontier = [...seedFiles];
		let truncated = false;
		for (let depth = 0; depth < MAX_CLOSURE_DEPTH && frontier.length > 0; depth += 1) {
			if (closureFiles.size >= MAX_CLOSURE_FILES) {
				truncated = true;
				break;
			}
			const nextCandidates = new Set<string>();
			for (const file of frontier) {
				const source = readBaselineText(root, baseline, file);
				if (source === null) continue;
				if (isJsPath(file)) {
					for (const spec of jsImportSpecifiers(source)) {
						for (const candidate of jsCandidatePaths(file, spec)) nextCandidates.add(candidate);
					}
				} else if (isPythonPath(file)) {
					for (const candidate of pythonCandidatePaths(file, relCwd, source)) nextCandidates.add(candidate);
				}
			}
			const resolved = existingBaselinePaths(root, baseline, [...nextCandidates]);
			const nextFrontier: string[] = [];
			for (const target of [...resolved].sort()) {
				if (!isScorerToolingPath(target, relCwd, seedDirs)) continue;
				if (!closureFiles.has(target) && closureFiles.size >= MAX_CLOSURE_FILES) {
					truncated = true;
					break;
				}
				closureFiles.add(target);
				if (!visited.has(target) && (isJsPath(target) || isPythonPath(target))) {
					visited.add(target);
					nextFrontier.push(target);
				}
			}
			frontier = nextFrontier;
		}
		if (frontier.length > 0) truncated = true;

		return {
			ok: true,
			closure: {
				files: [...closureFiles].sort(),
				dirs: [...closureDirs].sort(),
				removeFiles: [...removeFiles].sort(),
				truncated,
			},
		};
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { ok: false, reason: `could not resolve baseline scorer closure: ${detail}` };
	}
}
