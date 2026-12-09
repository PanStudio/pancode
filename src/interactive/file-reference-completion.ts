// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gitExecFile } from "../core/internal-git-run.js";
import { lettersInOrder } from "../core/views/slash-words.js";
import { enumerateWorkspaceFilesAsync, WORKSPACE_EXCLUDED_DIRS } from "../core/workspace-files.js";
import { formatSize } from "../engine/truncate.js";
import { stripTerminalSequences } from "../engine/tui.js";
import { isEditorSteerTargetToken } from "./editor-steer.js";
import { GLYPH } from "./theme/index.js";

const MAX_COMPLETION_ROWS = 40;
/** Files a bare `@` offers first: the ones recent completions named, then the ones changed since HEAD. */
const HOT_ROWS = 8;
const PREVIEW_BYTES = 2048;
const PREVIEW_CHARS = 120;
const SNAPSHOT_TTL_MS = 2_000;
/** In a repository the list lives until `.git/index` changes, but never longer than this. */
const GIT_SNAPSHOT_MAX_AGE_MS = 30_000;
const GIT_OUTPUT_LIMIT_BYTES = 128 * 1024 * 1024;
/** Descriptions kept per snapshot; past this the memo starts over rather than growing with a long session. */
const DESCRIPTION_MEMO_LIMIT = 4_000;

/**
 * One candidate's score, lower first. The match tier outranks everything else; within a tier a
 * shallower path, a tracked file, a file over a folder and a neighbour of the files in play come first.
 */
const TIER_COST = 100;
const DEPTH_COST = 12;
const UNTRACKED_COST = 24;
const DIRECTORY_COST = 4;
const RELATED_BONUS = 10;
/** `@REA` prefers `README.md` over `readme/` when the operator typed the capitals. */
const TYPED_CASE_BONUS = 5;
const FOLDER_MATCHES: ReadonlyArray<readonly [cost: number, matches: (folder: string, typed: string) => boolean]> = [
	[0, (folder, typed) => folder.startsWith(typed)],
	[10, (folder, typed) => folder.includes(typed)],
	[25, (folder, typed) => lettersInOrder(typed, folder)],
];

export interface FileReferenceCompletionRequest {
	/** Text after the active `@`, decoded when the reference is quoted. */
	query: string;
	signal: AbortSignal;
	/** Paths recent completions named, newest first; their folders rank up. */
	mentioned?: ReadonlyArray<string>;
}

export interface FileReferenceCompletionValue {
	id: string;
	/** Complete inline reference spelling, including `@` and any quotes. */
	value: string;
	/** Workspace/path spelling without the leading `@` or a trailing slash. */
	path: string;
	label: string;
	description: string;
	isDirectory: boolean;
	tracked: boolean;
	/** Where the row lives on disk; absent for rows that are not files, such as MCP resources. */
	absolutePath?: string;
}

export type FileReferenceCompletionSource = (
	request: FileReferenceCompletionRequest,
) => Promise<ReadonlyArray<FileReferenceCompletionValue>>;

export interface FileReferenceCompletionOptions {
	basePath: string;
}

interface FileCandidate {
	path: string;
	/** Parent directory, `""` at the top level; precomputed because every query filters on it. */
	parent: string;
	absolutePath: string;
	isDirectory: boolean;
	tracked: boolean;
	/** Changed since HEAD. */
	modified: boolean;
	descendantFiles: number;
	workspace: boolean;
	/** The basename as spelled, for case and word boundaries. */
	base: string;
	/** Lowercased basename, folder segments and path: every keystroke scores against these. */
	name: string;
	folders: string[];
	lowerPath: string;
}

interface WorkspaceSnapshot {
	candidates: FileCandidate[];
	files: ReadonlyMap<string, FileCandidate>;
	directories: ReadonlySet<string>;
	trackedFiles: ReadonlySet<string>;
	modified: ReadonlySet<string>;
}

interface CachedSnapshot {
	expiresAt: number;
	/** The repository's index; its mtime changing invalidates the list. Null outside Git. */
	indexPath: string | null;
	indexMtime: number | null;
	snapshot: WorkspaceSnapshot | null;
}

function posixPath(path: string): string {
	return sep === "\\" ? path.replaceAll("\\", "/") : path;
}

function safeRelativePath(path: string): string | null {
	const normalized = posixPath(path).replace(/^\.\//u, "").replace(/\/$/u, "");
	if (normalized.length === 0 || normalized.startsWith("/") || normalized.includes("\0") || /[\r\n]/u.test(normalized)) {
		return null;
	}
	const segments = normalized.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null;
	return segments.join("/");
}

function gitIndexPath(basePath: string): Promise<string | null> {
	return new Promise((resolveIndex) => {
		try {
			gitExecFile(["rev-parse", "--git-path", "index"], { cwd: basePath, encoding: "utf8" }, (error, stdout) => {
				const path = stdout.trim();
				resolveIndex(error || path.length === 0 ? null : resolve(basePath, path));
			});
		} catch {
			resolveIndex(null);
		}
	});
}

async function mtimeOf(path: string | null): Promise<number | null> {
	if (path === null) return null;
	try {
		return (await stat(path)).mtimeMs;
	} catch {
		return null;
	}
}

/** The NUL-separated paths one Git listing prints; a failed listing is empty and completion goes on without its hints. */
function gitPaths(basePath: string, args: ReadonlyArray<string>): Promise<ReadonlySet<string>> {
	return new Promise((resolvePaths) => {
		try {
			gitExecFile(
				["--no-optional-locks", "--literal-pathspecs", ...args],
				{ cwd: basePath, encoding: "utf8", maxBuffer: GIT_OUTPUT_LIMIT_BYTES },
				(error, stdout) => {
					const paths = new Set<string>();
					if (!error) {
						for (const raw of stdout.split("\0")) {
							const normalized = safeRelativePath(raw);
							if (normalized) paths.add(normalized);
						}
					}
					resolvePaths(paths);
				},
			);
		} catch {
			// PanCode refused its own read after config drift; completion goes on without these hints.
			resolvePaths(new Set());
		}
	});
}

function candidateOf(
	path: string,
	absolutePath: string,
	facts: Pick<FileCandidate, "isDirectory" | "tracked" | "modified" | "descendantFiles" | "workspace">,
): FileCandidate {
	const lowerPath = path.toLowerCase();
	const folders = lowerPath.split("/");
	const name = folders.pop() ?? "";
	return { path, parent: candidateParent(path), absolutePath, ...facts, base: basename(path), name, folders, lowerPath };
}

function buildWorkspaceSnapshot(
	basePath: string,
	visibleFiles: ReadonlyArray<string>,
	trackedFiles: ReadonlySet<string>,
	modified: ReadonlySet<string>,
): WorkspaceSnapshot {
	const files = new Map<string, FileCandidate>();
	const directoryFacts = new Map<string, { tracked: boolean; descendantFiles: number }>();
	for (const raw of visibleFiles) {
		const path = safeRelativePath(raw);
		if (!path) continue;
		const tracked = trackedFiles.has(path);
		files.set(
			path,
			candidateOf(path, join(basePath, path), {
				isDirectory: false,
				tracked,
				modified: modified.has(path),
				descendantFiles: 0,
				workspace: true,
			}),
		);
		const segments = path.split("/");
		for (let index = 1; index < segments.length; index += 1) {
			const directory = segments.slice(0, index).join("/");
			const facts = directoryFacts.get(directory) ?? { tracked: false, descendantFiles: 0 };
			facts.tracked ||= tracked;
			facts.descendantFiles += 1;
			directoryFacts.set(directory, facts);
		}
	}
	const directories = [...directoryFacts].map(([path, facts]) =>
		candidateOf(path, join(basePath, path), { isDirectory: true, modified: false, workspace: true, ...facts }),
	);
	return {
		candidates: [...directories, ...files.values()],
		files,
		directories: new Set(directoryFacts.keys()),
		trackedFiles,
		modified,
	};
}

function candidateParent(path: string): string {
	const parent = posixPath(dirname(path));
	return parent === "." ? "" : parent;
}

/** How a name holds the query: 0 the name or its stem, 1 its start, 2 a word inside it, 3 inside it, 4 its letters in order, -1 none. */
function nameTier(candidate: FileCandidate, query: string): number {
	const { name } = candidate;
	const dot = name.lastIndexOf(".");
	if (name === query || (dot > 0 && name.slice(0, dot) === query)) return 0;
	if (name.startsWith(query)) return 1;
	const at = name.indexOf(query);
	if (at > 0) {
		const previous = candidate.base[at - 1] ?? "";
		const wordStart =
			!/[\p{L}\p{N}]/u.test(previous) || (/[\p{Ll}\p{N}]/u.test(previous) && /\p{Lu}/u.test(candidate.base[at] ?? ""));
		return wordStart ? 2 : 3;
	}
	return lettersInOrder(query, name) ? 4 : -1;
}

/** What typed folder segments cost, each naming a folder on the candidate's path in order; -1 when one names none. */
function folderCost(folders: ReadonlyArray<string>, typed: ReadonlyArray<string>): number {
	let total = 0;
	let from = 0;
	for (const segment of typed) {
		let found = -1;
		for (const [cost, matches] of FOLDER_MATCHES) {
			found = folders.findIndex((folder, index) => index >= from && matches(folder, segment));
			if (found >= 0) {
				total += cost;
				break;
			}
		}
		if (found < 0) return -1;
		from = found + 1;
	}
	return total;
}

/**
 * The best `MAX_COMPLETION_ROWS` of `pool` for a typed name: `@REA` puts `README.md` before
 * `docs/README.md` before deeper matches, and letters spread over the whole path come last.
 * `folders` are typed segments that named no real directory (`src/inter/pan`).
 */
function ranked(
	pool: Iterable<FileCandidate>,
	typed: string,
	related: ReadonlySet<string>,
	folders: ReadonlyArray<string> = [],
	scopeDepth = 0,
): FileCandidate[] {
	const query = typed.toLowerCase();
	// The best rows so far, in order: a keystroke over a 100k-file tree scores every candidate but sorts only these.
	const best: Array<{ candidate: FileCandidate; score: number }> = [];
	for (const candidate of pool) {
		const folderPenalty = folders.length > 0 ? folderCost(candidate.folders, folders) : 0;
		if (folderPenalty < 0) continue;
		let tier = nameTier(candidate, query);
		if (tier < 0) {
			if (folders.length > 0 || !lettersInOrder(query, candidate.lowerPath)) continue;
			tier = 5;
		}
		const score =
			tier * TIER_COST +
			(candidate.folders.length - scopeDepth) * DEPTH_COST +
			folderPenalty +
			(candidate.tracked ? 0 : UNTRACKED_COST) +
			(candidate.isDirectory ? DIRECTORY_COST : 0) -
			(related.has(candidate.isDirectory ? candidate.path : candidate.parent) ? RELATED_BONUS : 0) -
			(typed !== query && candidate.base.startsWith(typed) ? TYPED_CASE_BONUS : 0) +
			Math.min(candidate.name.length - query.length, 20) / 2;
		let at = best.length;
		for (; at > 0; at -= 1) {
			const than = best[at - 1];
			if (than === undefined || score > than.score || (score === than.score && candidate.path > than.candidate.path))
				break;
		}
		if (at === MAX_COMPLETION_ROWS) continue;
		best.splice(at, 0, { candidate, score });
		if (best.length > MAX_COMPLETION_ROWS) best.pop();
	}
	return best.map((entry) => entry.candidate);
}

/** One folder's entries as a file manager lists them: tracked folders, tracked files, then the untracked. */
function listing(pool: ReadonlyArray<FileCandidate>): FileCandidate[] {
	const rank = (candidate: FileCandidate): number => (candidate.tracked ? 0 : 2) + (candidate.isDirectory ? 0 : 1);
	return pool
		.slice()
		.sort((a, b) => rank(a) - rank(b))
		.slice(0, MAX_COMPLETION_ROWS);
}

function workspaceCandidates(
	snapshot: WorkspaceSnapshot,
	rawQuery: string,
	mentioned: ReadonlyArray<string>,
): FileCandidate[] {
	const explicitDot = rawQuery.startsWith("./");
	const query = explicitDot ? rawQuery.slice(2) : rawQuery;
	const named = mentioned.map(safeRelativePath).filter((path): path is string => path !== null);
	const related = new Set([...named, ...snapshot.modified].map(candidateParent));
	let found: FileCandidate[];
	const slash = query.lastIndexOf("/");
	const parent = query.slice(0, Math.max(0, slash));
	const fragment = query.slice(slash + 1);
	if (query.length === 0) {
		const hot = [...new Set([...named, ...snapshot.modified])]
			.map((path) => snapshot.files.get(path))
			.filter((candidate): candidate is FileCandidate => candidate !== undefined)
			.slice(0, HOT_ROWS);
		const top = listing(snapshot.candidates.filter((candidate) => candidate.parent === ""));
		found = [...hot, ...top.filter((candidate) => !hot.includes(candidate))].slice(0, MAX_COMPLETION_ROWS);
	} else if (slash > 0 && snapshot.directories.has(parent)) {
		// A real folder scopes the search to what lies under it; nothing typed after it lists its children.
		found =
			fragment.length === 0
				? listing(snapshot.candidates.filter((candidate) => candidate.parent === parent))
				: ranked(
						snapshot.candidates.filter((candidate) => candidate.path.startsWith(`${parent}/`)),
						fragment,
						related,
						[],
						parent.split("/").length,
					);
	} else if (slash > 0 && fragment.length === 0) {
		// `src/inter/` names no folder: offer the folders its segments name, to drill into.
		const segments = parent.split("/");
		const name = segments.pop() ?? "";
		found = ranked(
			snapshot.candidates.filter((candidate) => candidate.isDirectory),
			name,
			related,
			segments.map((segment) => segment.toLowerCase()),
		);
	} else {
		found = ranked(snapshot.candidates, fragment, related, slash > 0 ? parent.toLowerCase().split("/") : []);
	}
	return explicitDot ? found.map((candidate) => ({ ...candidate, path: `./${candidate.path}` })) : found;
}

function explicitPathQuery(query: string): boolean {
	return query.startsWith("../") || query.startsWith("~/") || query.startsWith("/");
}

function resolveDisplayBase(basePath: string, displayBase: string): string {
	if (displayBase.startsWith("~/")) return resolve(homedir(), displayBase.slice(2));
	if (displayBase.startsWith("/")) return resolve(displayBase);
	return resolve(basePath, displayBase);
}

function workspaceRelative(basePath: string, absolutePath: string): string | null {
	const candidate = posixPath(relative(basePath, absolutePath));
	if (candidate.length === 0 || candidate === ".." || candidate.startsWith("../")) return null;
	return safeRelativePath(candidate);
}

/**
 * One directory listing. `workspaceOnly` is the fallback for a workspace too
 * large to enumerate outside Git: it lists the directory the typed prefix names
 * and keeps the workspace rules for excluded directories and symlinks.
 */
async function explicitCandidates(
	basePath: string,
	query: string,
	trackedFiles: ReadonlySet<string>,
	workspaceOnly = false,
): Promise<FileCandidate[]> {
	const slash = query.lastIndexOf("/");
	if (slash < 0 && !workspaceOnly) return [];
	const displayBase = query.slice(0, slash + 1);
	const fragment = query.slice(slash + 1);
	const directory = resolveDisplayBase(basePath, displayBase);
	const candidates: FileCandidate[] = [];
	for (const entry of await readdir(directory, { withFileTypes: true })) {
		if (entry.name === ".git" || /[\r\n\0]/u.test(entry.name)) continue;
		if (workspaceOnly && (WORKSPACE_EXCLUDED_DIRS.has(entry.name) || entry.isSymbolicLink())) continue;
		const absolutePath = join(directory, entry.name);
		let isDirectory = entry.isDirectory();
		let isFile = entry.isFile();
		if (!isDirectory && !isFile && entry.isSymbolicLink()) {
			try {
				const facts = await stat(absolutePath);
				isDirectory = facts.isDirectory();
				isFile = facts.isFile();
			} catch {
				continue;
			}
		}
		if (!isDirectory && !isFile) continue;
		const relativePath = workspaceRelative(basePath, absolutePath);
		candidates.push(
			candidateOf(`${displayBase}${entry.name}`, absolutePath, {
				isDirectory,
				tracked: relativePath !== null && trackedFiles.has(relativePath),
				modified: false,
				descendantFiles: 0,
				workspace: relativePath !== null,
			}),
		);
	}
	return fragment.length === 0 ? listing(candidates) : ranked(candidates, fragment, new Set());
}

function cleanPreview(bytes: Buffer): string | null {
	if (bytes.includes(0)) return "binary file";
	const text = stripTerminalSequences(bytes.toString("utf8"));
	const line = text
		.split(/\r?\n/u)
		.map((candidate) =>
			Array.from(candidate, (character) => {
				const code = character.codePointAt(0) ?? 0;
				return code < 32 || code === 127 ? " " : character;
			})
				.join("")
				.trim(),
		)
		.find((candidate) => candidate.length > 0);
	if (!line) return null;
	return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - GLYPH.ellipsis.length)}${GLYPH.ellipsis}` : line;
}

async function candidateDescription(candidate: FileCandidate): Promise<string> {
	const provenance = candidate.modified
		? "modified"
		: candidate.tracked
			? "git tracked"
			: candidate.workspace
				? "untracked"
				: "filesystem";
	if (candidate.isDirectory) {
		const count = candidate.descendantFiles > 0 ? ` ${GLYPH.sep} ${candidate.descendantFiles} files` : "";
		return `${provenance} directory${count} ${GLYPH.sep} Tab/Enter opens`;
	}
	try {
		const facts = await stat(candidate.absolutePath);
		const handle = await open(candidate.absolutePath, "r");
		let preview: string | null = null;
		try {
			const buffer = Buffer.alloc(Math.min(PREVIEW_BYTES, Math.max(0, facts.size)));
			if (buffer.length > 0) {
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				preview = cleanPreview(buffer.subarray(0, bytesRead));
			}
		} finally {
			await handle.close();
		}
		return `${provenance} ${GLYPH.sep} ${formatSize(facts.size)}${preview ? ` ${GLYPH.sep} ${preview}` : ""}`;
	} catch {
		return `${provenance} ${GLYPH.sep} preview unavailable`;
	}
}

/** Quote a completion exactly the way the inline-reference scanner accepts. */
function formatInlineFileReference(path: string, isDirectory: boolean): string {
	const completionPath = isDirectory ? `${path.replace(/\/$/u, "")}/` : path;
	if (!/[\s"'\\]/u.test(completionPath) && !isEditorSteerTargetToken(completionPath)) return `@${completionPath}`;
	return `@"${completionPath.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

function completionId(candidate: FileCandidate): string {
	return `file-reference:${candidate.isDirectory ? "directory" : "file"}:${candidate.absolutePath}`;
}

/**
 * Workspace-aware `@` source for PanCode's one grammar-aware composer provider.
 * A bare `@` offers the files in play, then the top-level tree; a typed name
 * ranks the whole workspace by how its basename and path hold the text; a real
 * directory prefix scopes the search under it. Explicit `../`, `~/`, and
 * absolute prefixes stay scoped filesystem navigation.
 */
export function createFileReferenceCompletionSource(
	options: FileReferenceCompletionOptions,
): FileReferenceCompletionSource {
	const basePath = resolve(options.basePath);
	// `snapshot: null` records an enumeration that failed (a non-Git tree over the
	// walk's limits), so keystrokes fall back to one directory listing instead of
	// walking the tree again.
	let cached: CachedSnapshot | null = null;
	let loading: Promise<CachedSnapshot> | null = null;
	// Each keystroke describes up to 40 rows; most were described a keystroke ago. A new snapshot starts the memo over.
	let descriptions = new Map<string, string>();

	const fresh = async (entry: CachedSnapshot): Promise<boolean> => {
		if (Date.now() >= entry.expiresAt) return false;
		return entry.indexPath === null || (await mtimeOf(entry.indexPath)) === entry.indexMtime;
	};

	const load = async (): Promise<CachedSnapshot> => {
		const indexPath = await gitIndexPath(basePath);
		const indexMtime = await mtimeOf(indexPath);
		let next: WorkspaceSnapshot | null = null;
		try {
			const [visible, tracked, modified] = await Promise.all([
				enumerateWorkspaceFilesAsync(basePath),
				gitPaths(basePath, ["ls-files", "-z", "--cached"]),
				gitPaths(basePath, ["diff", "--name-only", "--relative", "-z", "HEAD"]),
			]);
			next = buildWorkspaceSnapshot(basePath, visible, tracked, modified);
		} catch {
			// Enumeration refused or failed; queries list one directory instead.
		}
		// Stamped when the load completes: a load slower than the TTL must still be reused.
		const ttl = indexPath === null || indexMtime === null ? SNAPSHOT_TTL_MS : GIT_SNAPSHOT_MAX_AGE_MS;
		return { expiresAt: Date.now() + ttl, indexPath: indexMtime === null ? null : indexPath, indexMtime, snapshot: next };
	};

	const snapshot = async (): Promise<WorkspaceSnapshot | null> => {
		if (cached && (await fresh(cached))) return cached.snapshot;
		loading ??= load();
		try {
			const loaded = await loading;
			if (loaded !== cached) descriptions = new Map();
			cached = loaded;
			return loaded.snapshot;
		} finally {
			loading = null;
		}
	};

	const describe = async (candidate: FileCandidate): Promise<string> => {
		const id = completionId(candidate);
		const known = descriptions.get(id);
		if (known !== undefined) return known;
		const description = await candidateDescription(candidate);
		if (descriptions.size >= DESCRIPTION_MEMO_LIMIT) descriptions.clear();
		descriptions.set(id, description);
		return description;
	};

	return async (request) => {
		if (request.signal.aborted) return [];
		try {
			const workspace = await snapshot();
			if (request.signal.aborted) return [];
			const candidates = explicitPathQuery(request.query)
				? await explicitCandidates(basePath, request.query, workspace?.trackedFiles ?? new Set())
				: workspace
					? workspaceCandidates(workspace, request.query, request.mentioned ?? [])
					: await explicitCandidates(basePath, request.query, new Set(), true);
			if (request.signal.aborted) return [];
			const descriptions = await Promise.all(candidates.map(describe));
			if (request.signal.aborted) return [];
			return candidates.map((candidate, index) => ({
				id: completionId(candidate),
				value: formatInlineFileReference(candidate.path, candidate.isDirectory),
				path: candidate.path,
				label: `${candidate.path}${candidate.isDirectory ? "/" : ""}`,
				description: descriptions[index] ?? "preview unavailable",
				isDirectory: candidate.isDirectory,
				tracked: candidate.tracked,
				absolutePath: candidate.absolutePath,
			}));
		} catch {
			return [];
		}
	};
}
