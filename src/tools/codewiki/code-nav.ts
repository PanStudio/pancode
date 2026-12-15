// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile } from "node:fs/promises";
import { join, normalize, resolve } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { resolvePackageRoot } from "../../core/package-root.js";
import { ToolNames } from "../../core/tool-names.js";
import { isRecord } from "../../core/type-guards.js";
import { loadPancodeNavIndex } from "../../domains/context/codewiki/coordinator.js";
import { missingGrammarNote } from "../../domains/context/codewiki/fetched-grammars.js";
import {
	indexSingleFile,
	listIndexedPaths,
	resolveSingleFileDeps,
	roleFor,
	summarizeIndexedFile,
} from "../../domains/context/codewiki/indexer.js";
import type { NavIndex } from "../../domains/context/codewiki/nav-index.js";
import { languageForPath, packageRootResolvedPath } from "../../domains/context/codewiki/paths.js";
import type { CodewikiFile, CodewikiSymbol } from "../../domains/context/codewiki/schema.js";
import { computeFingerprint } from "../../domains/context/fingerprint.js";
import {
	readWikiSnapshot,
	resolveWikiPage,
	type WikiSnapshot,
	type WikiSnapshotPage,
} from "../../domains/context/index.js";
import type { BuiltinToolSurface } from "../builtin-tool-catalog.js";
import { compileGlobRegex, emptySearchText } from "../ignore-policy.js";
import {
	commitObservationReservation,
	finalizeObservation,
	OBSERVE_SELF_CAPS,
	observationBudgetExhausted,
	releaseObservation,
	reserveObservation,
} from "../observation.js";
import { resolveReadPath } from "../path-utils.js";
import { writeToolOffload } from "../result-shaping.js";
import type { ToolResult } from "../tool-spec.js";
import { byteLength, utf8Prefix } from "../truncate-utf8.js";
import {
	codeNavToolSurface,
	CODE_NAV_DEFAULT_ENTRY_LIMIT as DEFAULT_ENTRY_LIMIT,
	CODE_NAV_DEFAULT_LIMIT as DEFAULT_LIMIT,
	CODE_NAV_DEFAULT_RELATED_LIMIT as DEFAULT_RELATED_LIMIT,
	CODE_NAV_MAX_LIMIT as MAX_LIMIT,
} from "./code-nav-surface.js";
import { loadNavIndexForTool } from "./shared.js";

const REGEX_SYNTAX_HINTS = /\.\*|\.\+|\^|\$|\\[dDwWsSbB]|\(\?:|\(\?=|\(\?!/;
const PANCODE_CODEWIKI_RELATIVE_PATH = join("dist", "assets", "codemap.json.gz");

type CodeNavSource = "workspace" | "pancode";

interface LoadedNavSource {
	index: NavIndex;
	entryRoot: string | null;
}

/** One mode's result: a JSON-clean payload plus the envelope counts. */
interface NavPayload {
	payload: Record<string, unknown>;
	shownCount: number;
	totalCount: number;
	next?: string;
	/** The complete listing a byte-cut answer offloaded, handed to the observation as its offload source. */
	fullOutput?: string;
}

let pancodeNavCache: { packageRoot: string; index: NavIndex } | null = null;

async function loadPancodeCodewikiForTool(): Promise<
	{ ok: true; loaded: LoadedNavSource } | { ok: false; message: string }
> {
	try {
		const packageRoot = resolvePackageRoot();
		if (pancodeNavCache?.packageRoot === packageRoot) {
			return { ok: true, loaded: { index: pancodeNavCache.index, entryRoot: packageRoot } };
		}
		const index = await loadPancodeNavIndex(packageRoot);
		pancodeNavCache = { packageRoot, index };
		return { ok: true, loaded: { index, entryRoot: packageRoot } };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			ok: false,
			message: `code_nav: bundled PanCode code map unavailable at ${PANCODE_CODEWIKI_RELATIVE_PATH}: ${message}`,
		};
	}
}

async function loadNavSource(
	source: CodeNavSource,
): Promise<{ ok: true; loaded: LoadedNavSource } | { ok: false; message: string }> {
	if (source === "pancode") return loadPancodeCodewikiForTool();
	const loaded = await loadNavIndexForTool(process.cwd());
	return loaded.ok
		? { ok: true, loaded: { index: loaded.navIndex, entryRoot: null } }
		: { ok: false, message: loaded.message };
}

function regexFromPattern(pattern: string): RegExp | null {
	if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
		const last = pattern.lastIndexOf("/");
		const body = pattern.slice(1, last);
		// Strip g/y: the regex is reused across .test() in a .filter, and a sticky/global
		// flag advances lastIndex between calls, silently skipping matching paths.
		const flags = pattern.slice(last + 1).replace(/[gy]/g, "");
		try {
			return new RegExp(body, flags);
		} catch {
			return null;
		}
	}
	if (REGEX_SYNTAX_HINTS.test(pattern)) {
		try {
			return new RegExp(pattern);
		} catch {
			// fall through to glob or substring
		}
	}
	if (/[*?[\]]/.test(pattern)) {
		try {
			return compileGlobRegex(pattern);
		} catch {
			return null;
		}
	}
	return null;
}

async function readPackageEntryPaths(cwd: string, resolveFromRoot: boolean): Promise<Set<string>> {
	const out = new Set<string>();
	const pkgPath = join(cwd, "package.json");
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(pkgPath, "utf8"));
	} catch {
		return out;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
	const pkg = parsed as Record<string, unknown>;
	const add = (value: string): void => {
		const normalized = normalizeEntryPath(value);
		out.add(resolveFromRoot ? packageRootResolvedPath(cwd, normalized) : normalized);
	};
	if (typeof pkg.main === "string") add(pkg.main);
	if (typeof pkg.bin === "string") add(pkg.bin);
	if (typeof pkg.bin === "object" && pkg.bin !== null && !Array.isArray(pkg.bin)) {
		for (const value of Object.values(pkg.bin)) {
			if (typeof value === "string") add(value);
		}
	}
	return out;
}

function normalizeEntryPath(value: string): string {
	return normalize(value)
		.split("\\")
		.join("/")
		.replace(/^\.\/+/, "");
}

function comparePath(a: { path: string }, b: { path: string }): number {
	return a.path.localeCompare(b.path);
}

function fileSummary(file: CodewikiFile): Record<string, unknown> {
	return {
		id: file.id,
		path: file.path,
		lang: file.lang,
		loc: file.loc,
		role: file.role,
		...(file.summary ? { summary: file.summary } : {}),
	};
}

function symbolSummary(symbol: CodewikiSymbol): Record<string, unknown> {
	return {
		name: symbol.name,
		kind: symbol.kind,
		fileId: symbol.fileId,
		line: symbol.line,
		...(symbol.sig ? { sig: symbol.sig } : {}),
	};
}

/**
 * A directory the index holds, for the empty-result line's listing call: the query's leading word when it names one
 * ("src users catalog" names src), else the first top-level directory. None when every indexed file is at the root.
 */
function listedDirectory(paths: readonly string[], query: string): string | undefined {
	const dirs = [...new Set(paths.filter((path) => path.includes("/")).map((path) => path.split("/")[0] ?? ""))]
		.filter((dir) => dir.length > 0)
		.sort((a, b) => a.localeCompare(b));
	const lead = query.split(/[\s/]+/u).find((word) => word.length > 0);
	return lead !== undefined && dirs.includes(lead) ? lead : dirs[0];
}

/** The empty-result line of a symbol or path search, naming the query exactly as it was matched. */
function navNoMatch(paths: readonly string[], query: string, searched: string): string {
	const spaced = /\s/u.test(query) ? " (matched as one string, spaces included)" : "";
	return emptySearchText(`${searched}${spaced}`, listedDirectory(paths, query));
}

/** Whether a result, as the call would return it, fits the call's observation cap. */
type NavFits = (nav: NavPayload) => boolean;

/** The call's byte fit, and the writer that offloads a complete listing as the call would render it. */
interface NavFit {
	fits: NavFits;
	offload: (nav: NavPayload) => { text: string; path: string | null };
}

/**
 * The most rows, up to `rows`, whose result fits the call's byte cap. Bytes grow with the row count, so a binary search
 * finds it. When even zero rows overflow, the zero-row result goes out and the observation's oversize stub replaces it
 * whole; that stub is kept for a payload nothing can shrink.
 */
function largestFit(
	build: (rows: number) => NavPayload,
	rows: number,
	fits: NavFits,
): { rows: number; nav: NavPayload } {
	const full = build(rows);
	if (fits(full)) return { rows, nav: full };
	let low = 0;
	let high = rows - 1;
	let best = { rows: 0, nav: build(0) };
	while (low <= high) {
		const mid = Math.floor((low + high) / 2);
		const candidate = build(mid);
		if (fits(candidate)) {
			best = { rows: mid, nav: candidate };
			low = mid + 1;
		} else {
			high = mid - 1;
		}
	}
	return best;
}

interface ListMore {
	next?: string;
	byteLimited?: true;
	offloadPath?: string;
	rest?: string;
}

const LIST_REST_OFFLOADED =
	"every row is in offloadPath: read it, or narrow the query (mode=path with a subdirectory, mode=outline for one file)";
const LIST_REST_NARROW =
	"the omitted rows did not fit this call: narrow the query (mode=path with a subdirectory, mode=outline for one file)";

/**
 * A row-bounded listing fitted to the call cap (field F3: 134 same-named definitions overflowed it, and the stub
 * showed none and offered a larger limit that could not fit either). It shows the most rows up to `limit` that fit.
 * When a larger limit fits more, `next` names it: up to twice the limit, never past the matches or MAX_LIMIT. When no
 * limit can show more, because the bytes cut the answer (byteLimited) or nothing past it fits, the complete listing is
 * offloaded and the payload names offloadPath, since a limit continuation would only repeat the rows shown. `size` is
 * the row dimension, so `rows === size` shows everything.
 */
function fitList(
	size: number,
	limit: number,
	fit: NavFit,
	build: (rows: number, more: ListMore) => NavPayload,
): NavPayload {
	const wanted = Math.min(limit, size);
	const ceiling = Math.max(wanted, Math.min(limit * 2, MAX_LIMIT, size));
	// Probe with the widest continuation, so the rows chosen still fit once the real one is attached.
	const probe = (rows: number): NavPayload => build(rows, rows < size ? { next: `limit=${ceiling}` } : {});
	const shown = largestFit(probe, wanted, fit.fits).rows;
	if (shown === size) return build(shown, {});
	if (shown === wanted) {
		const reach = largestFit(probe, ceiling, fit.fits).rows;
		if (reach > shown) return build(shown, { next: `limit=${reach}` });
	}
	const { text, path } = fit.offload(build(size, {}));
	const cut: ListMore = {
		...(shown < wanted ? { byteLimited: true } : {}),
		...(path !== null ? { offloadPath: path, rest: LIST_REST_OFFLOADED } : { rest: LIST_REST_NARROW }),
	};
	// The offload pointer is longer than the probed continuation, so fit the rows again with it attached.
	const fitted = largestFit((rows) => build(rows, cut), shown, fit.fits).nav;
	return path !== null ? { ...fitted, fullOutput: text } : fitted;
}

function listTail(more: ListMore, missNext?: string): Record<string, unknown> {
	const next = more.next ?? missNext;
	return {
		...(more.byteLimited ? { byteLimited: true } : {}),
		...(more.offloadPath !== undefined ? { offloadPath: more.offloadPath } : {}),
		...(more.rest !== undefined ? { rest: more.rest } : {}),
		...(next !== undefined ? { next } : {}),
	};
}

function runSymbol(index: NavIndex, query: string, limit: number, fit: NavFit): NavPayload {
	const ids = index.fileIdsForSymbol(query);
	const files = ids.map((id) => index.fileById(id)).filter((file): file is CodewikiFile => Boolean(file));
	// Return the matching symbol records with their path, line, and signature so the model
	// gets the exact definition site (file:line) from the index instead of grepping for it.
	const matched: Array<{ file: CodewikiFile; symbol: CodewikiSymbol }> = [];
	for (const file of files) {
		for (const symbol of index.symbolsForFile(file.id)) {
			if (symbol.name === query) matched.push({ file, symbol });
		}
	}
	matched.sort(
		(a, b) =>
			a.file.path.localeCompare(b.file.path) ||
			a.symbol.line - b.symbol.line ||
			a.symbol.kind.localeCompare(b.symbol.kind),
	);
	files.sort(comparePath);
	const missNext = matched.length === 0 ? `mode=path query=${query}` : undefined;
	return fitList(matched.length, limit, fit, (rows, more) => {
		const shown = matched.slice(0, rows);
		const tail = listTail(more, missNext);
		return {
			payload: {
				symbols: shown.map(({ file, symbol }) => ({ ...symbolSummary(symbol), path: file.path })),
				files: files.slice(0, rows).map(fileSummary),
				omitted: matched.length - shown.length,
				...tail,
				...(matched.length === 0
					? { noMatch: navNoMatch(index.paths, query, `the code map's symbols for the exact name "${query}"`) }
					: {}),
			},
			shownCount: shown.length,
			totalCount: matched.length,
			...(typeof tail.next === "string" ? { next: tail.next } : {}),
		};
	});
}

function runPath(
	allPaths: readonly string[],
	lookupFile: (path: string) => CodewikiFile | undefined,
	query: string,
	limit: number,
	fit: NavFit,
): NavPayload {
	const regex = regexFromPattern(query);
	const matchedPaths = allPaths.filter((path) => (regex ? regex.test(path) : path.includes(query)));
	const how = regex ? `the pattern ${query}` : `the substring "${query}"`;
	const missNext = matchedPaths.length === 0 ? "mode=entries" : undefined;
	return fitList(matchedPaths.length, limit, fit, (rows, more) => {
		const shown = matchedPaths
			.slice(0, rows)
			.map(lookupFile)
			.filter((file): file is CodewikiFile => Boolean(file));
		const tail = listTail(more, missNext);
		return {
			payload: {
				files: shown.map(fileSummary),
				omitted: matchedPaths.length - shown.length,
				...tail,
				...(matchedPaths.length === 0
					? { noMatch: navNoMatch(allPaths, query, `the code map's ${allPaths.length} indexed paths for ${how}`) }
					: {}),
			},
			shownCount: shown.length,
			totalCount: matchedPaths.length,
			...(typeof tail.next === "string" ? { next: tail.next } : {}),
		};
	});
}

async function runEntries(
	allPaths: readonly string[],
	roleOf: (path: string) => { lang: CodewikiFile["lang"]; role: CodewikiFile["role"] } | undefined,
	lookupFile: (path: string) => CodewikiFile | undefined,
	limit: number,
	entryRoot: string | null,
	fit: NavFit,
): Promise<NavPayload> {
	const packageEntries = await readPackageEntryPaths(entryRoot ?? process.cwd(), entryRoot !== null);
	const rankedPaths = allPaths
		.filter((path) => {
			const info = roleOf(path);
			return info !== undefined && info.lang !== "config" && (info.role === "entry" || packageEntries.has(path));
		})
		.sort((a, b) => Number(!packageEntries.has(a)) - Number(!packageEntries.has(b)) || a.localeCompare(b));
	const missNext = rankedPaths.length === 0 ? "mode=path query=src/" : undefined;
	return fitList(rankedPaths.length, limit, fit, (rows, more) => {
		const shown = rankedPaths
			.slice(0, rows)
			.map(lookupFile)
			.filter((file): file is CodewikiFile => Boolean(file));
		const tail = listTail(more, missNext);
		return {
			payload: { files: shown.map(fileSummary), omitted: rankedPaths.length - shown.length, ...tail },
			shownCount: shown.length,
			totalCount: rankedPaths.length,
			...(typeof tail.next === "string" ? { next: tail.next } : {}),
		};
	});
}

function notIndexedPathError(query: string): string {
	return (
		`path '${query}' is not an indexed file path. deps/dependents/outline take file paths; ` +
		`for a symbol name use mode=symbol query=${query}, or use grep/read on the workspace directly.`
	);
}

function resolveIndexedPath(paths: readonly string[], query: string): string | { error: string } {
	if (paths.includes(query)) return query;
	const matches = paths.filter((path) => path.includes(query));
	if (matches.length === 1 && matches[0] !== undefined) return matches[0];
	if (matches.length > 1) {
		const directoryPrefix = `${query.replace(/\/+$/u, "")}/`;
		if (matches.every((path) => path.startsWith(directoryPrefix))) {
			return {
				error:
					`path '${query}' is a directory-like prefix, but deps/dependents/outline require one indexed file. ` +
					`Use mode=path query=${query} to list files, then pass an exact file path to this mode.`,
			};
		}
		return { error: `ambiguous path '${query}' matched ${matches.length} files; use an exact indexed path` };
	}
	// The code map indexes source files, not notebooks; read renders a notebook as numbered cells, which is its outline.
	if (query.toLowerCase().endsWith(".ipynb")) {
		return {
			error: `path '${query}' is a Jupyter notebook, which the code map does not index; read it: read shows each cell with its number and id.`,
		};
	}
	// Point-of-failure redirect: measured on a live coder worker, symbol names
	// fed to deps mode ("mean", "median") returned a bare not-found that gave
	// the model nothing to pivot on, and it retried the same call into the
	// loop guard. Name the working alternatives instead.
	return { error: notIndexedPathError(query) };
}

function resolveFile(index: NavIndex, query: string): CodewikiFile | { error: string } {
	const exact = index.fileByPath(query);
	if (exact) return exact;
	const resolved = resolveIndexedPath(index.paths, query);
	if (typeof resolved !== "string") return resolved;
	return index.fileByPath(resolved) ?? { error: `path '${query}' is not an indexed file path.` };
}

function formatOutline(file: CodewikiFile, symbols: readonly CodewikiSymbol[], limit: number, fit: NavFit): NavPayload {
	return fitList(symbols.length, limit, fit, (rows, more) => {
		const shown = symbols.slice(0, rows);
		const tail = listTail(more);
		return {
			payload: {
				file: fileSummary(file),
				symbols: shown.map(symbolSummary),
				omitted: symbols.length - shown.length,
				...tail,
			},
			shownCount: shown.length,
			totalCount: symbols.length,
			...(typeof tail.next === "string" ? { next: tail.next } : {}),
		};
	});
}

function formatDeps(
	file: CodewikiFile,
	deps: { internal: readonly string[]; external: readonly string[] },
	limit: number,
	fit: NavFit,
): NavPayload {
	const total = deps.internal.length + deps.external.length;
	// The limit bounds each list, so the row dimension is the longer one.
	return fitList(Math.max(deps.internal.length, deps.external.length), limit, fit, (rows, more) => {
		const internal = deps.internal.slice(0, rows);
		const external = deps.external.slice(0, rows);
		const shown = internal.length + external.length;
		const tail = listTail(more);
		return {
			payload: { file: fileSummary(file), deps: { internal, external }, omitted: total - shown, ...tail },
			shownCount: shown,
			totalCount: total,
			...(typeof tail.next === "string" ? { next: tail.next } : {}),
		};
	});
}

function pathRole(
	path: string,
	singleSource: boolean,
): { lang: CodewikiFile["lang"]; role: CodewikiFile["role"] } | undefined {
	const lang = languageForPath(path);
	return lang ? { lang, role: roleFor(path, lang, singleSource) } : undefined;
}

const isSingleSource = (paths: readonly string[]): boolean =>
	paths.filter((path) => languageForPath(path) !== "config").length === 1;

function lazyFileLookup(cwd: string, singleSource: boolean): (path: string) => CodewikiFile | undefined {
	const cache = new Map<string, CodewikiFile | undefined>();
	return (path) => {
		if (!cache.has(path)) cache.set(path, summarizeIndexedFile(cwd, path, singleSource) ?? undefined);
		return cache.get(path);
	};
}

async function loadWorkspaceFileLazy(
	cwd: string,
	query: string,
): Promise<{ paths: string[]; file: CodewikiFile; symbols: CodewikiSymbol[] } | ToolResult> {
	const paths = await listIndexedPaths(cwd);
	const target = resolveIndexedPath(paths, query);
	if (typeof target !== "string") return { kind: "error", message: `code_nav: ${target.error}` };
	const built = await indexSingleFile(cwd, target, isSingleSource(paths));
	return built ? { paths, ...built } : { kind: "error", message: `code_nav: ${notIndexedPathError(query)}` };
}

async function runWorkspaceProjectLazy(cwd: string): Promise<NavPayload> {
	const { readProjectStatus } = await import("../../domains/context/project-status.js");
	try {
		const paths = await listIndexedPaths(cwd);
		const fingerprint = computeFingerprint(cwd, null);
		const singleSource = isSingleSource(paths);
		const files = paths.flatMap((path) => {
			const info = pathRole(path, singleSource);
			return info ? [{ path, ...info }] : [];
		});
		return { payload: await readProjectStatus(cwd, { codewiki: { files }, fingerprint }), shownCount: 1, totalCount: 1 };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		const codemapError = `codemap unavailable. run /context refresh to rebuild it. ${msg}`;
		return { payload: await readProjectStatus(cwd, undefined, codemapError), shownCount: 1, totalCount: 1 };
	}
}

function runDependents(index: NavIndex, query: string, limit: number, fit: NavFit): NavPayload | ToolResult {
	const file = resolveFile(index, query);
	if ("error" in file) return { kind: "error", message: `code_nav: ${file.error}` };
	const dependents = index.dependentsForFile(file.id);
	return fitList(dependents.length, limit, fit, (rows, more) => {
		const shown = dependents.slice(0, rows);
		const tail = listTail(more);
		return {
			payload: { file: fileSummary(file), dependents: shown, omitted: dependents.length - shown.length, ...tail },
			shownCount: shown.length,
			totalCount: dependents.length,
			...(typeof tail.next === "string" ? { next: tail.next } : {}),
		};
	});
}

// The related bundle answers "what surrounds this definition" from the same
// index the single-relation modes read, so one call replaces outline + deps +
// dependents without a second scan. Its limit is one budget for the whole
// bundle: categories fill round-robin, so a heavily imported module cannot
// crowd out its own definitions and the response stays proportional.
const RELATED_NOTE =
	"importers import this file directly and are not call sites; testImporters are role=test importers, a hint for which checks to run, not proof of coverage";

interface RelatedCategory {
	key: "definitions" | "imports" | "importers" | "testImporters" | "externalImports";
	items: readonly unknown[];
	/** Single-relation mode call that lists this category in full. */
	more: string;
}

function allocateRelatedBudget(budget: number, sizes: readonly number[]): number[] {
	const shown = sizes.map(() => 0);
	let left = budget;
	while (left > 0) {
		let progressed = false;
		for (let i = 0; i < sizes.length && left > 0; i++) {
			if ((shown[i] ?? 0) < (sizes[i] ?? 0)) {
				shown[i] = (shown[i] ?? 0) + 1;
				left--;
				progressed = true;
			}
		}
		if (!progressed) break;
	}
	return shown;
}

function definitionSummary(symbol: CodewikiSymbol): Record<string, unknown> {
	return { name: symbol.name, kind: symbol.kind, line: symbol.line, ...(symbol.sig ? { sig: symbol.sig } : {}) };
}

function observedNavLines(payload: Record<string, unknown>, cwd: string): Record<string, number[]> | undefined {
	const byRawPath = new Map<string, Set<number>>();
	const record = (rawPath: unknown, line: unknown): void => {
		if (typeof rawPath !== "string" || rawPath.length === 0) return;
		if (typeof line !== "number" || !Number.isInteger(line) || line <= 0) return;
		const lines = byRawPath.get(rawPath) ?? new Set<number>();
		lines.add(line);
		byRawPath.set(rawPath, lines);
	};
	const ownerFile = payload.file;
	const ownerPath =
		ownerFile !== null && typeof ownerFile === "object" && typeof (ownerFile as { path?: unknown }).path === "string"
			? (ownerFile as { path: string }).path
			: undefined;
	const collect = (rows: unknown, fallbackPath: string | undefined): void => {
		if (!Array.isArray(rows)) return;
		for (const row of rows) {
			if (row === null || typeof row !== "object") continue;
			const item = row as { path?: unknown; line?: unknown };
			record(typeof item.path === "string" ? item.path : fallbackPath, item.line);
		}
	};
	collect(payload.symbols, ownerPath);
	collect(payload.definitions, ownerPath);
	collect(payload.candidates, undefined);
	if (byRawPath.size === 0) return undefined;
	const observed: Record<string, number[]> = {};
	for (const [rawPath, lines] of byRawPath) {
		const file = resolveReadPath(resolve(cwd, rawPath), cwd);
		const existing = observed[file];
		observed[file] =
			existing === undefined
				? [...lines].sort((a, b) => a - b)
				: [...new Set([...existing, ...lines])].sort((a, b) => a - b);
	}
	return observed;
}

function relatedLimit(count: number): number {
	return Math.min(Math.max(count, 1), MAX_LIMIT);
}

function relatedBundle(
	index: NavIndex,
	file: CodewikiFile,
	definitions: readonly CodewikiSymbol[],
	head: Record<string, unknown>,
	definitionsMore: string,
	budget: number,
	fits: NavFits,
	sourcePrefix: string,
): NavPayload {
	const deps = index.depsForFile(file.id);
	const importers: string[] = [];
	const testImporters: string[] = [];
	for (const path of index.dependentsForFile(file.id)) {
		if (index.fileByPath(path)?.role === "test") testImporters.push(path);
		else importers.push(path);
	}
	const depsMore = `mode=deps query=${file.path} limit=${relatedLimit(Math.max(deps.internal.length, deps.external.length))}`;
	const dependentsMore = `mode=dependents query=${file.path} limit=${relatedLimit(importers.length + testImporters.length)}`;
	// Priority order: round-robin hands out slots in this order each pass.
	const categories: RelatedCategory[] = [
		{ key: "definitions", items: definitions.map(definitionSummary), more: definitionsMore },
		{ key: "imports", items: deps.internal, more: depsMore },
		{ key: "importers", items: importers, more: dependentsMore },
		{ key: "testImporters", items: testImporters, more: dependentsMore },
		{ key: "externalImports", items: deps.external, more: depsMore },
	];
	const totalCount = categories.reduce((sum, category) => sum + category.items.length, 0);
	const build = (items: number): NavPayload => {
		const shown = allocateRelatedBudget(
			items,
			categories.map((category) => category.items.length),
		);
		const slice = (i: number): unknown[] => categories[i]?.items.slice(0, shown[i] ?? 0) ?? [];
		const more: Record<string, { omitted: number; next: string }> = {};
		let next: string | undefined;
		let largestOmitted = 0;
		categories.forEach((category, i) => {
			const omitted = category.items.length - (shown[i] ?? 0);
			if (omitted === 0) return;
			more[category.key] = { omitted, next: `${sourcePrefix}${category.more}` };
			if (omitted > largestOmitted) {
				largestOmitted = omitted;
				next = category.more;
			}
		});
		const shownCount = shown.reduce((sum, count) => sum + count, 0);
		return {
			payload: {
				related: true,
				...head,
				file: fileSummary(file),
				definitions: slice(0),
				imports: { internal: slice(1), external: slice(4) },
				importers: slice(2),
				testImporters: slice(3),
				omitted: totalCount - shownCount,
				budget: items,
				...(items < budget ? { byteLimited: true } : {}),
				...(Object.keys(more).length > 0 ? { more } : {}),
				...(next !== undefined ? { next } : {}),
				note: RELATED_NOTE,
			},
			shownCount,
			totalCount,
			...(next !== undefined ? { next } : {}),
		};
	};
	// The item budget bounds the shape; the call's observation cap bounds the
	// bytes. Shrink the item budget until the JSON fits so a pool-limited or
	// signature-heavy bundle degrades to fewer facts with honest omitted counts
	// instead of the all-or-nothing oversize stub.
	return largestFit(build, budget, fits).nav;
}

function runSymbolRelated(
	index: NavIndex,
	query: string,
	budget: number,
	fits: NavFits,
	sourcePrefix: string,
): NavPayload {
	const files = index
		.fileIdsForSymbol(query)
		.map((id) => index.fileById(id))
		.filter((file): file is CodewikiFile => Boolean(file))
		.sort(comparePath);
	if (files.length === 0) {
		const next = `mode=path query=${query}`;
		return {
			payload: { related: true, symbol: query, definitions: [], omitted: 0, next },
			shownCount: 0,
			totalCount: 0,
			next,
		};
	}
	const definitionsIn = (file: CodewikiFile): CodewikiSymbol[] =>
		index.symbolsForFile(file.id).filter((symbol) => symbol.name === query);
	const [only] = files;
	if (files.length === 1 && only) {
		return relatedBundle(
			index,
			only,
			definitionsIn(only),
			{ symbol: query },
			`mode=symbol query=${query} limit=${relatedLimit(definitionsIn(only).length)}`,
			budget,
			fits,
			sourcePrefix,
		);
	}
	// Same name in several files: the neighborhood belongs to one owning file,
	// and choosing for the model would answer a question it did not ask.
	const candidates = files.slice(0, budget).map((file) => {
		const defs = definitionsIn(file);
		const first = defs[0];
		return {
			path: file.path,
			role: file.role,
			...(first ? { line: first.line, kind: first.kind, ...(first.sig ? { sig: first.sig } : {}) } : {}),
			...(defs.length > 1 ? { definitions: defs.length } : {}),
		};
	});
	const firstPath = files[0]?.path ?? "";
	const next = `mode=outline related=true query=${firstPath}`;
	return {
		payload: {
			related: true,
			symbol: query,
			ambiguous: true,
			message: `'${query}' is defined in ${files.length} indexed files; related=true needs one owning file. Re-run mode=outline related=true with the exact path you mean.`,
			candidates,
			omitted: files.length - candidates.length,
			next,
		},
		shownCount: candidates.length,
		totalCount: files.length,
		next,
	};
}

function runOutlineRelated(
	index: NavIndex,
	query: string,
	budget: number,
	fits: NavFits,
	sourcePrefix: string,
): NavPayload | ToolResult {
	const file = resolveFile(index, query);
	if ("error" in file) return { kind: "error", message: `code_nav: ${file.error}` };
	if (file.path !== query) {
		return {
			kind: "error",
			message: `code_nav: related=true takes an exact indexed path; '${query}' only partially matches. Re-run with query=${file.path}`,
		};
	}
	const symbols = index.symbolsForFile(file.id);
	return relatedBundle(
		index,
		file,
		symbols,
		{},
		`mode=outline query=${file.path} limit=${relatedLimit(symbols.length)}`,
		budget,
		fits,
		sourcePrefix,
	);
}

const WIKI_UPDATE_CMD = "pancode context wiki --update";
const WIKI_MAX_PAYLOAD_BYTES = 16 * 1024;
const WIKI_MAX_ERROR_BYTES = 512;
const WIKI_CURSOR_PREFIX = "cursor:v1:";
const WIKI_MAX_CURSOR_CHARS = 200;
// 16 ("mode=wiki query=") + 10 ("cursor:v1:") + ceil(130 * 4 / 3) = 200 chars.
const WIKI_MAX_CURSOR_JSON_BYTES = 130;
const WIKI_MAX_CURSOR_OFFSET = 999_999_999;
const WIKI_SHA256_RE = /^[0-9a-f]{64}$/u;
const WIKI_B64URL_RE = /^[A-Za-z0-9_-]+$/u;
const WIKI_UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });
const WIKI_ESCAPE_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal escape neutralization
	/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)?|[PX^_][^\x1b]*(?:\x1b\\)?|\[[0-?]*[ -/]*[@-~]?|[ -/]*[0-~])|\x1b|\u009b[0-?]*[ -/]*[@-~]?|\u009d[^\u0007\u009c\x1b]*(?:\u0007|\u009c|\x1b\\)?|[\u0090\u0098\u009e\u009f][^\u009c\x1b]*(?:\u009c|\x1b\\)?/gu;
const WIKI_CTRL_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control and bidi neutralization
	/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu;
const WIKI_FORBIDDEN_RE =
	// biome-ignore lint/suspicious/noControlCharactersInRegex: reject control and bidi chars in cursor fields
	/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

type WikiCursorTarget = { kind: "list" | "changed"; offset: number } | { kind: "amb"; query: string; offset: number };
type ParsedWikiCursor =
	| { ok: true; snapshot: string; kind: "list" | "changed"; offset: number }
	| { ok: true; snapshot: string; kind: "amb"; query: string; offset: number }
	| { ok: false; message: string };

function boundWikiText(text: string, maxBytes: number): string {
	if (maxBytes <= 0) return "";
	const clean = text
		.replace(WIKI_ESCAPE_RE, "")
		.replace(/[\r\n\u2028\u2029]+/gu, " ")
		.replace(/\t/gu, "  ")
		.replace(WIKI_CTRL_RE, "")
		.trim();
	if (byteLength(clean) <= maxBytes) return clean;
	return maxBytes <= 3 ? utf8Prefix(clean, maxBytes) : `${utf8Prefix(clean, maxBytes - 3).trimEnd()}...`;
}

const wikiError = (message: string, capBytes: number): ToolResult => ({
	kind: "error",
	message: boundWikiText(message, Math.max(0, Math.min(WIKI_MAX_ERROR_BYTES, capBytes))),
});

const normalizeWikiId = (id: string): string => (WIKI_SHA256_RE.test(id) ? id : sha256Hex(id));

function encodeWikiCursor(snapshot: WikiSnapshot, target: WikiCursorTarget): string | null {
	const s = normalizeWikiId(snapshot.identity);
	const o = Math.max(0, Math.min(WIKI_MAX_CURSOR_OFFSET, Math.trunc(target.offset)));
	const body = target.kind === "amb" ? { v: 1, s, k: "amb", q: target.query, o } : { v: 1, s, k: target.kind, o };
	const json = JSON.stringify(body);
	if (byteLength(json) > WIKI_MAX_CURSOR_JSON_BYTES) return null;
	const token = `${WIKI_CURSOR_PREFIX}${Buffer.from(json, "utf8").toString("base64url")}`;
	return token.length <= WIKI_MAX_CURSOR_CHARS ? token : null;
}

function parseWikiCursor(token: string): ParsedWikiCursor {
	const fail = (message: string): ParsedWikiCursor => ({ ok: false, message });
	if (token.length > WIKI_MAX_CURSOR_CHARS) return fail(`wiki cursor exceeds ${WIKI_MAX_CURSOR_CHARS} chars`);
	if (!token.startsWith(WIKI_CURSOR_PREFIX)) return fail(`malformed wiki cursor; expected ${WIKI_CURSOR_PREFIX}<b64>`);
	const raw = token.slice(WIKI_CURSOR_PREFIX.length);
	if (raw.length === 0 || !WIKI_B64URL_RE.test(raw)) return fail("malformed wiki cursor encoding");
	const bytes = Buffer.from(raw, "base64url");
	if (bytes.byteLength === 0 || bytes.toString("base64url") !== raw) return fail("non-canonical wiki cursor encoding");
	let parsed: unknown;
	try {
		parsed = JSON.parse(WIKI_UTF8_FATAL.decode(bytes));
	} catch {
		return fail("wiki cursor is not valid UTF-8 JSON");
	}
	if (!isRecord(parsed) || parsed.v !== 1) return fail("unsupported wiki cursor version");
	const { s, k, o, q } = parsed;
	if (typeof s !== "string" || !WIKI_SHA256_RE.test(s)) return fail("invalid wiki cursor snapshot");
	if (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0 || o > WIKI_MAX_CURSOR_OFFSET) {
		return fail("invalid wiki cursor offset");
	}
	const keys = Object.keys(parsed);
	if (k === "list" || k === "changed") {
		const valid = keys.length === 4 && keys.every((x) => x === "v" || x === "s" || x === "k" || x === "o");
		return valid ? { ok: true, snapshot: s, kind: k, offset: o } : fail("unexpected wiki cursor fields");
	}
	if (k === "amb") {
		const valid =
			keys.length === 5 &&
			keys.every((x) => x === "v" || x === "s" || x === "k" || x === "q" || x === "o") &&
			typeof q === "string" &&
			q.length > 0 &&
			!WIKI_FORBIDDEN_RE.test(q);
		return valid ? { ok: true, snapshot: s, kind: "amb", query: q, offset: o } : fail("invalid wiki ambiguity cursor");
	}
	return fail("wiki cursor kind must be list, changed, or amb");
}

function wikiStatusCounts(pages: readonly WikiSnapshotPage[]): Record<WikiSnapshotPage["status"], number> {
	const counts: Record<WikiSnapshotPage["status"], number> = { verified: 0, changed: 0, pending: 0, unknown: 0 };
	for (const page of pages) counts[page.status] += 1;
	return counts;
}

const wikiSummaryText = (page: WikiSnapshotPage, compact: boolean): string =>
	boundWikiText(page.summary.length > 0 ? page.summary : "Read the page for details.", compact ? 160 : 240);

function wikiWarning(snapshot: WikiSnapshot, compact: boolean, page?: WikiSnapshotPage): string {
	if (snapshot.publication === "absent") {
		return `Warning: No wiki under .pancode/wiki; operator-only: run \`${WIKI_UPDATE_CMD}\`. Inspect current code.`;
	}
	const caveats: string[] = [];
	if (page) {
		if (page.status === "changed") {
			caveats.push(`${page.changedDependencies.length}${page.changedDependenciesTruncated ? "+" : ""} changed dep(s)`);
		} else if (page.status !== "verified") {
			caveats.push(page.status === "pending" ? "pending validation" : "freshness unverified");
		}
	} else {
		const c = wikiStatusCounts(snapshot.pages);
		for (const k of ["changed", "unknown", "pending"] as const) if (c[k] > 0) caveats.push(`${c[k]} ${k}`);
		if (snapshot.completeness.missingWrittenPaths.length > 0) {
			caveats.push(`${snapshot.completeness.missingWrittenPaths.length} missing`);
		}
	}
	if (snapshot.git.state !== "same") caveats.push(`git ${snapshot.git.state}`);
	if (snapshot.integrity.state !== "ok") caveats.push(`integrity ${snapshot.integrity.state}`);
	if (snapshot.pagesTruncated) caveats.push("inventory capped");
	const pub = snapshot.updatedAt !== null ? boundWikiText(snapshot.updatedAt, 64) : "unrecorded";
	const note = caveats.length > 0 ? ` (${caveats.join("; ")})` : "";
	return boundWikiText(
		`Warning: Historical wiki from ${pub} (page dates not recorded)${note}; verify against current code. ` +
			`Operator-only: \`${WIKI_UPDATE_CMD}\`.`,
		compact ? 200 : 320,
	);
}

function wikiHeader(s: WikiSnapshot, view: string, compact: boolean, page?: WikiSnapshotPage): Record<string, unknown> {
	const { git, integrity: ig, completeness: c } = s;
	const codes = compact ? [] : [...new Set(ig.issues.map((i) => i.code))].slice(0, 6);
	return {
		view,
		snapshot: normalizeWikiId(s.identity),
		publication: s.publication,
		publishedAt: s.updatedAt,
		pageDatesRecorded: false,
		git: {
			state: git.state,
			recordedHead: git.recordedHead,
			currentHead: git.currentHead,
			...(!compact && git.reason ? { reason: boundWikiText(git.reason, 120) } : {}),
		},
		integrity: {
			state: ig.state,
			metaValid: ig.metaValid,
			contentHashMatches: ig.contentHashMatches,
			issueCount: ig.issues.length,
			...(codes.length > 0 ? { issueCodes: codes } : {}),
		},
		completeness: {
			state: c.state,
			planned: c.pagesPlanned,
			written: c.pagesWritten,
			pending: c.pagesPending,
			missing: c.missingWrittenPaths.length,
			unplanned: c.unplannedPaths.length,
		},
		...(s.pagesTruncated ? { pagesTruncated: true } : {}),
		...(page ? { status: page.status } : { statusCounts: wikiStatusCounts(s.pages) }),
		warning: wikiWarning(s, compact, page),
	};
}

function wikiPageRow(page: WikiSnapshotPage, compact: boolean, detail: boolean): Record<string, unknown> {
	const counts = {
		sources: page.sources.length,
		tests: page.tests.length,
		dependencies: page.dependencies.length,
		changedDependencies: page.changedDependencies.length,
		...(page.changedDependenciesTruncated ? { changedDependenciesTruncated: true } : {}),
		unknownDependencies: page.unknownDependencies.length,
		reasons: page.reasons.length,
	};
	return {
		id: page.id,
		path: `.pancode/wiki/${page.path}`,
		status: page.status,
		generated: page.generated,
		...(detail ? { sha256: page.sha256, counts } : { changedDeps: page.changedDependencies.length }),
		...(detail && page.bodyTruncated ? { bodyTruncated: true } : {}),
		title: boundWikiText(page.title, compact ? 100 : 200),
		summary: wikiSummaryText(page, compact),
		...(detail && !compact && page.reasons.length > 0
			? { reasons: page.reasons.slice(0, 3).map((r) => boundWikiText(r, 120)) }
			: {}),
		...(detail && !compact && page.lastFailure
			? { lastFailure: { phase: page.lastFailure.phase, detail: boundWikiText(page.lastFailure.detail, 120) } }
			: {}),
	};
}

function fitWikiOne(
	build: (c: boolean) => NavPayload,
	fits: NavFits,
	cap: number,
	refusal: string,
): NavPayload | ToolResult {
	for (const compact of [false, true]) {
		const nav = build(compact);
		if (fits(nav)) return nav;
	}
	return wikiError(refusal, cap);
}

function runWikiSlice(
	snapshot: WikiSnapshot,
	view: "catalog" | "changed" | "ambiguous",
	pages: readonly WikiSnapshotPage[],
	offset: number,
	limit: number,
	capBytes: number,
	fits: NavFits,
	cursorTarget: (nextOffset: number) => WikiCursorTarget,
	extra?: Record<string, unknown>,
): NavPayload | ToolResult {
	if (pages.length === 0) {
		if (offset > 0) {
			return wikiError(`code_nav: wiki cursor offset ${offset} out of range; restart with mode=wiki.`, capBytes);
		}
		return fitWikiOne(
			(compact) => ({
				payload: { ...wikiHeader(snapshot, view, compact), ...extra, offset: 0, total: 0, omitted: 0, pages: [] },
				shownCount: 0,
				totalCount: 0,
			}),
			fits,
			capBytes,
			"code_nav: wiki response exceeded observation byte cap.",
		);
	}
	if (offset < 0 || offset >= pages.length) {
		return wikiError(`code_nav: wiki cursor offset ${offset} out of range for ${pages.length} pages.`, capBytes);
	}
	const listKey = view === "ambiguous" ? "matches" : "pages";
	const wanted = Math.min(limit, pages.length - offset);
	for (const compact of [false, true]) {
		const hit = largestFit(
			(rows) => {
				const shown = pages.slice(offset, offset + rows);
				const nextOffset = offset + rows;
				const nextCursor = nextOffset < pages.length ? encodeWikiCursor(snapshot, cursorTarget(nextOffset)) : null;
				const next = nextCursor !== null ? `mode=wiki query=${nextCursor}` : undefined;
				return {
					payload: {
						...wikiHeader(snapshot, view, compact),
						...extra,
						offset,
						total: pages.length,
						omitted: pages.length - nextOffset,
						[listKey]: shown.map((p) => wikiPageRow(p, compact, false)),
						...(nextCursor !== null ? { nextCursor } : {}),
						...(next !== undefined ? { next } : {}),
					},
					shownCount: shown.length,
					totalCount: pages.length,
					...(next !== undefined ? { next } : {}),
				};
			},
			wanted,
			fits,
		);
		if (hit.rows > 0) return hit.nav;
	}
	return wikiError("code_nav: wiki response cannot fit even one row within observation byte cap.", capBytes);
}

async function runWiki(
	cwd: string,
	query: string,
	limit: number,
	capBytes: number,
	fits: NavFits,
): Promise<NavPayload | ToolResult> {
	let snapshot: WikiSnapshot;
	try {
		snapshot = await readWikiSnapshot(cwd);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return wikiError(`code_nav: wiki snapshot unavailable: ${msg}`, capBytes);
	}
	const rank = (p: WikiSnapshotPage): number => (p.path === "quickstart.md" ? 0 : p.generated ? 2 : 1);
	const list = (kind: "list" | "changed", offset: number): NavPayload | ToolResult => {
		const view = kind === "changed" ? "changed" : "catalog";
		const target = (o: number): WikiCursorTarget => ({ kind, offset: o });
		if (snapshot.publication === "absent") {
			const extra = { message: `no wiki exists; operator-only: run \`${WIKI_UPDATE_CMD}\`` };
			return runWikiSlice(snapshot, view, [], offset, limit, capBytes, fits, target, extra);
		}
		const ordered = [...snapshot.pages].sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path));
		const pages = kind === "changed" ? ordered.filter((p) => p.status === "changed") : ordered;
		return runWikiSlice(snapshot, view, pages, offset, limit, capBytes, fits, target);
	};
	const ambiguous = (q: string, matches: readonly WikiSnapshotPage[], offset: number): NavPayload | ToolResult =>
		runWikiSlice(
			snapshot,
			"ambiguous",
			matches,
			offset,
			limit,
			capBytes,
			fits,
			(o) => ({ kind: "amb", query: q, offset: o }),
			{
				ambiguous: true,
				query: boundWikiText(q, 160),
				message: `matched ${matches.length} pages; re-run mode=wiki with query=<id>.`,
			},
		);

	if (query.length === 0) return list("list", 0);
	if (query === "--changed") return list("changed", 0);
	if (query.startsWith("cursor:")) {
		const parsed = parseWikiCursor(query);
		if (!parsed.ok) return wikiError(`code_nav: ${parsed.message}; restart with mode=wiki.`, capBytes);
		const cur = normalizeWikiId(snapshot.identity);
		if (parsed.snapshot !== cur) {
			const drift = `${parsed.snapshot.slice(0, 16)} != ${cur.slice(0, 16)}`;
			return wikiError(`code_nav: wiki cursor snapshot drift (${drift}); restart with mode=wiki.`, capBytes);
		}
		if (parsed.kind === "amb") {
			const resolved = resolveWikiPage(snapshot, parsed.query);
			if (!resolved.ok && resolved.kind === "ambiguous") return ambiguous(parsed.query, resolved.matches, parsed.offset);
			return wikiError("code_nav: wiki ambiguity cursor is no longer ambiguous; restart with mode=wiki.", capBytes);
		}
		return list(parsed.kind, parsed.offset);
	}
	if (snapshot.publication === "absent") {
		return wikiError(
			`code_nav: no wiki page matches '${boundWikiText(query, 80)}'; operator-only: run \`${WIKI_UPDATE_CMD}\`.`,
			capBytes,
		);
	}
	const resolved = resolveWikiPage(snapshot, query);
	if (!resolved.ok) {
		if (resolved.kind === "ambiguous") return ambiguous(query, resolved.matches, 0);
		return wikiError(
			`code_nav: no wiki page matches '${boundWikiText(query, 80)}' (${snapshot.pages.length} pages); run mode=wiki.`,
			capBytes,
		);
	}
	return fitWikiOne(
		(compact) => ({
			payload: {
				...wikiHeader(snapshot, "detail", compact, resolved.page),
				page: wikiPageRow(resolved.page, compact, true),
			},
			shownCount: 1,
			totalCount: 1,
		}),
		fits,
		capBytes,
		`code_nav: wiki detail for ${resolved.page.id} exceeded observation byte cap.`,
	);
}

const MODES: readonly string[] = ["symbol", "path", "entries", "outline", "deps", "dependents", "wiki", "project"];

function parseLimit(value: unknown, fallback: number): number {
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.min(Math.floor(value), MAX_LIMIT);
	return fallback;
}

export const codeNavTool: BuiltinToolSurface = {
	...codeNavToolSurface,
	async run(args, options): Promise<ToolResult> {
		const rawSource = args.source;
		if (rawSource !== undefined && rawSource !== "workspace" && rawSource !== "pancode") {
			return {
				kind: "error",
				message: `code_nav: source must be workspace or pancode; got '${String(rawSource)}'`,
			};
		}
		const source: CodeNavSource = rawSource === "pancode" ? "pancode" : "workspace";
		const mode = typeof args.mode === "string" ? args.mode : "";
		if (source === "pancode" && (mode === "wiki" || mode === "project")) {
			// Name pancode_docs only where this run may call it, so the remedy never costs a refused call (bt-37).
			const admitted = [options?.allowedTools, options?.turnConstraints?.allowedTools].every(
				(tools) => tools === undefined || tools.includes(ToolNames.PancodeDocs),
			);
			return {
				kind: "error",
				message: admitted
					? "code_nav: source=pancode does not provide mode=wiki/project; use the pancode_docs capability through gateway for PanCode documentation"
					: "code_nav: source=pancode does not provide mode=wiki/project, and PanCode documentation is not available on this run",
			};
		}

		if (args.related !== undefined && typeof args.related !== "boolean") {
			return { kind: "error", message: `code_nav: related must be true or false; got '${String(args.related)}'` };
		}
		// Only symbol and outline have a related view; elsewhere the flag is dropped with a note, not refused, so the
		// model learns it without spending a call.
		const relatedIgnored = args.related === true && mode !== "symbol" && mode !== "outline" && MODES.includes(mode);
		const related = args.related === true && !relatedIgnored;

		const query = typeof args.query === "string" ? args.query.trim() : "";
		const limit = parseLimit(
			args.limit,
			related ? DEFAULT_RELATED_LIMIT : mode === "entries" ? DEFAULT_ENTRY_LIMIT : DEFAULT_LIMIT,
		);
		const reservation = reserveObservation(OBSERVE_SELF_CAPS.codeNav, options);
		if (reservation.exhausted) {
			return observationBudgetExhausted({
				tool: ToolNames.CodeNav,
				unit: "results",
				reservation,
				subject: `mode=${mode}`,
				hint: "Use a lower limit or continue in a follow-up turn.",
			});
		}
		// The index load below awaits, so charge the cap now: parallel siblings
		// reserving meanwhile must see this spend. Finalize reconciles it to the
		// bytes returned and the finally block refunds every error return.
		commitObservationReservation(reservation);
		try {
			let grammarNote: string | undefined;
			const present = (nav: NavPayload): { payload: Record<string, unknown>; next: string | undefined } => {
				const next = source === "pancode" && nav.next !== undefined ? `source=pancode ${nav.next}` : nav.next;
				const paged = next === nav.next ? nav.payload : { ...nav.payload, next };
				const noted = relatedIgnored ? { ...paged, note: `related ignored for mode=${mode}` } : paged;
				return { payload: grammarNote !== undefined ? { ...noted, grammarNote } : noted, next };
			};
			// Builders shrink to the payload as returned, grammar note and source prefix included.
			const fits: NavFits = (nav) => byteLength(JSON.stringify(present(nav).payload)) <= reservation.callCapBytes;
			// The offload is named by its text's digest, so finalize, given the same text, records this very path.
			const fit: NavFit = {
				fits,
				offload: (nav) => {
					const text = JSON.stringify(present(nav).payload);
					return { text, path: writeToolOffload(text, options) };
				},
			};
			const close = (nav: NavPayload | ToolResult): ToolResult => {
				if ("kind" in nav) return nav;
				const { payload, next } = present(nav);
				const output = JSON.stringify(payload);
				const observedLines =
					byteLength(output) <= reservation.callCapBytes ? observedNavLines(payload, process.cwd()) : undefined;
				return finalizeObservation({
					tool: ToolNames.CodeNav,
					unit: "results",
					format: "json",
					output,
					...(nav.fullOutput !== undefined ? { fullOutput: nav.fullOutput } : {}),
					shownCount: nav.shownCount,
					totalCount: nav.totalCount,
					truncated: nav.shownCount < nav.totalCount,
					...(next !== undefined ? { next } : {}),
					...(observedLines !== undefined ? { details: { observedLines } } : {}),
					reservation,
					...(options ? { options } : {}),
				});
			};
			if (!MODES.includes(mode))
				return {
					kind: "error",
					message: `code_nav: mode must be symbol, path, entries, outline, deps, dependents, wiki, or project; got '${mode}'`,
				};
			if (mode === "wiki") {
				const wikiCapBytes = Math.min(WIKI_MAX_PAYLOAD_BYTES, reservation.callCapBytes);
				const wikiFits: NavFits = (nav) => byteLength(JSON.stringify(present(nav).payload)) <= wikiCapBytes;
				return close(await runWiki(process.cwd(), query, limit, wikiCapBytes, wikiFits));
			}
			if (source === "workspace") {
				const cwd = process.cwd();
				if (mode === "project") return close(await runWorkspaceProjectLazy(cwd));
				if (mode === "path") {
					if (query.length === 0) return { kind: "error", message: "code_nav: mode=path requires query" };
					const paths = await listIndexedPaths(cwd);
					return close(runPath(paths, lazyFileLookup(cwd, isSingleSource(paths)), query, limit, fit));
				}
				if (mode === "entries") {
					const paths = await listIndexedPaths(cwd);
					const singleSource = isSingleSource(paths);
					return close(
						await runEntries(
							paths,
							(path) => pathRole(path, singleSource),
							lazyFileLookup(cwd, singleSource),
							limit,
							null,
							fit,
						),
					);
				}
				if (mode === "outline" && !related) {
					if (query.length === 0) return { kind: "error", message: "code_nav: mode=outline requires query path" };
					const single = await loadWorkspaceFileLazy(cwd, query);
					if ("kind" in single) return single;
					grammarNote = missingGrammarNote([single.file]);
					return close(formatOutline(single.file, single.symbols, limit, fit));
				}
				if (mode === "deps") {
					if (query.length === 0) return { kind: "error", message: "code_nav: mode=deps requires query path" };
					const single = await loadWorkspaceFileLazy(cwd, query);
					if ("kind" in single) return single;
					return close(formatDeps(single.file, resolveSingleFileDeps(cwd, single.file, single.paths), limit, fit));
				}
			}
			const loaded = await loadNavSource(source);
			if (!loaded.ok) return { kind: "error", message: loaded.message };
			const index = loaded.loaded.index;
			// Symbol and outline answers depend on how files were parsed; a symbol
			// search spans every language in the index, an outline only its file's.
			if (source === "workspace" && (mode === "symbol" || mode === "outline")) {
				const outlined = mode === "outline" ? resolveFile(index, query) : null;
				grammarNote = missingGrammarNote(
					outlined === null ? index.missingGrammarFiles : "error" in outlined ? [] : [outlined],
				);
			}
			const sourcePrefix = source === "pancode" ? "source=pancode " : "";
			const byPath = (path: string) => index.fileByPath(path);
			if (mode === "symbol") {
				if (query.length === 0) return { kind: "error", message: "code_nav: mode=symbol requires query" };
				if (related) return close(runSymbolRelated(index, query, limit, fits, sourcePrefix));
				return close(runSymbol(index, query, limit, fit));
			}
			if (mode === "path") {
				if (query.length === 0) return { kind: "error", message: "code_nav: mode=path requires query" };
				return close(runPath(index.paths, byPath, query, limit, fit));
			}
			if (mode === "entries")
				return close(await runEntries(index.paths, byPath, byPath, limit, loaded.loaded.entryRoot, fit));
			if (mode === "outline") {
				if (query.length === 0) return { kind: "error", message: "code_nav: mode=outline requires query path" };
				if (related) return close(runOutlineRelated(index, query, limit, fits, sourcePrefix));
				const file = resolveFile(index, query);
				return "error" in file
					? { kind: "error", message: `code_nav: ${file.error}` }
					: close(formatOutline(file, index.symbolsForFile(file.id), limit, fit));
			}
			if (mode === "deps") {
				if (query.length === 0) return { kind: "error", message: "code_nav: mode=deps requires query path" };
				const file = resolveFile(index, query);
				return "error" in file
					? { kind: "error", message: `code_nav: ${file.error}` }
					: close(formatDeps(file, index.depsForFile(file.id), limit, fit));
			}
			if (mode === "dependents") {
				if (query.length === 0) return { kind: "error", message: "code_nav: mode=dependents requires query path" };
				return close(runDependents(index, query, limit, fit));
			}
			return {
				kind: "error",
				message: `code_nav: mode must be symbol, path, entries, outline, deps, dependents, wiki, or project; got '${mode}'`,
			};
		} finally {
			releaseObservation(reservation);
		}
	},
};
