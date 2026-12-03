// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { type Dirent, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { HOME_SECRET_RELATIVE_PATHS, WORKSPACE_SECRET_PATHS } from "../../lib/secrets/secret-paths.js";
import { gitExecFileSync } from "../internal-git-run.js";
import { isStrictDescendant } from "../path-containment.js";
import type { SandboxMaskedPath } from "./types.js";

/**
 * Secret files inside the trees a sandboxed command can read and write: the
 * workspace and the scratch roots of the main session, the worktree and
 * checkouts of a worker. The sandbox reads the whole filesystem and already
 * masks the home directory's credential stores, but a project's `.env`,
 * private keys and service-account files sit in the workspace itself. Each
 * launch masks the ones found here the way it masks the home credentials:
 * under bubblewrap `/dev/null` is bound over a secret file, which the bind's
 * `nodev` turns into a refused open, and an empty tmpfs over a secret
 * directory; Seatbelt denies reading either. The names come from the list
 * the typed tools refuse (`WORKSPACE_SECRET_PATHS`), matched by name at any
 * depth, plus the home credential stores when a copy sits inside a scanned
 * root.
 */

/**
 * Individual-mask budget before discovery collapses overflow roots to whole-directory
 * masks so bubblewrap's argv and Seatbelt's profile stay bounded without leaving
 * secret candidates unmasked.
 */
const SECRET_MASK_LIMIT = 512;
/** Per-root ceiling on fail-closed fallback frontier masks before collapsing to top-level folders or the root. */
const FALLBACK_MASKS_PER_ROOT = 32;
/** Directory levels below a root a scan descends. */
const SCAN_DEPTH = 6;
/**
 * Directories one root's walk may read before it stops and reports itself
 * capped. Reading a directory is the cost, one call however many names it
 * holds, so a directory once read is judged whole: a tool's flat cache of
 * 40,000 files in /tmp costs one read and no longer ends the walk of the
 * rest of /tmp.
 */
const WALK_DIRECTORY_BUDGET = 2_000;
/** Names one root's walk may judge before it reads no further directory. */
const WALK_ENTRY_BUDGET = 100_000;
/** Shared wall-clock budget for `git ls-files` probes across one discovery call (remaining roots fall back to the bounded walk). */
const GIT_SCAN_BUDGET_MS = 2_000;
/** Wall-clock limits on synchronous directory walks, top-level signatures, and fallback reads so a slow disk never stalls heartbeats. */
const WALK_ROOT_TIME_BUDGET_MS = 1_000;
const WALK_TOTAL_TIME_BUDGET_MS = 4_000;
/** A workspace's scan is reused this long, or until its top directory changes. */
const WORKSPACE_SCAN_TTL_MS = 10_000;
/**
 * In a git work tree whose index file has not changed, the workspace scan
 * (a full `git ls-files` walk) is reused this long instead. An untracked file
 * created deep in the tree waits at most this long; one beside the project is
 * still seen at once through the top directory stamp.
 */
const WORKSPACE_STABLE_INDEX_TTL_MS = 60_000;
/** A scratch root such as /tmp changes all the time and is often large, so its scan lives longer. */
const SCRATCH_SCAN_TTL_MS = 30_000;
/**
 * Generated and dependency trees are never walked, and neither is a Python
 * environment found under another name (it holds `pyvenv.cfg` or
 * `conda-meta`): a secret kept in one is not masked.
 */
const SKIPPED_DIRS = new Set([
	"node_modules",
	".venv",
	"venv",
	".git",
	"target",
	"dist",
	"build",
	"__pycache__",
	"site-packages",
	"dist-packages",
	".tox",
	".nox",
]);
const ENVIRONMENT_MARKERS = ["pyvenv.cfg", "conda-meta"] as const;

/**
 * The discovery bounds: the depth is shared with the safety rail that judges
 * a recursive search's walk, and doctor names the budgets when a root runs out.
 */
export const SECRET_SCAN_LIMITS = {
	depth: SCAN_DEPTH,
	directoryBudget: WALK_DIRECTORY_BUDGET,
	entryBudget: WALK_ENTRY_BUDGET,
} as const;

/** True for a generated or dependency tree the discovery walk never enters. */
export function isSkippedSecretScanDirectory(name: string): boolean {
	return SKIPPED_DIRS.has(name);
}
/** Templates that document a secret's shape (`.env.example`) hold none. */
const EXAMPLE_FILE = /\.(?:example|sample|template)$/iu;
/** A literal npm registry credential; `${NPM_TOKEN}` names a variable and stays readable. */
const NPMRC_LITERAL_CREDENTIAL = /^\s*(?:\/\/\S*:)?_(?:authToken|auth|password)\s*=\s*(?!["']?\$\{)\S/mu;
const NPMRC_READ_BYTES = 64 * 1024;
/**
 * A `.pem` is masked only when it holds a private key. Certificate bundles
 * (certifi's cacert.pem, a test CA) are public, and an empty one breaks every
 * TLS client in the sandbox; a bundle past this size is taken for one.
 */
const PEM_READ_BYTES = 1024 * 1024;

interface SecretNameMatcher {
	/** Exact base names of secret files. */
	fileNames: ReadonlySet<string>;
	/** Exact base names of directories masked whole. `.env` is not one: it is a common virtualenv name. */
	dirNames: ReadonlySet<string>;
	/** Every single-segment glob as one expression over a base name. */
	glob: RegExp;
	/**
	 * Cheap gate in front of `glob`: the extensions its patterns end in, and the
	 * prefixes of the ones ending in `*`. Most base names pass neither.
	 */
	globExtensions: ReadonlySet<string>;
	globPrefixes: ReadonlyArray<string>;
	/** Multi-segment paths (`.docker/config.json`) keyed by their last segment, matched as a path suffix. */
	suffixes: ReadonlyMap<string, ReadonlyArray<string>>;
}

function globSource(pattern: string): string {
	return pattern
		.split("*")
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
		.join("[^/]*");
}

function compileMatcher(): SecretNameMatcher {
	const fileNames = new Set<string>();
	const dirNames = new Set<string>();
	const globs: string[] = [];
	const globExtensions = new Set<string>();
	const globPrefixes: string[] = [];
	const suffixes = new Map<string, string[]>();
	const add = (raw: string, home: boolean): void => {
		const entry = raw.replace(/\/+$/u, "");
		// A project's .npmrc usually holds registry settings, so only a literal token masks it.
		if (entry === ".npmrc") return;
		if (entry.includes("/")) {
			const last = entry.slice(entry.lastIndexOf("/") + 1);
			suffixes.set(last, [...(suffixes.get(last) ?? []), entry]);
		} else if (entry.includes("*")) {
			globs.push(globSource(entry));
			if (entry.endsWith("*")) globPrefixes.push(entry.slice(0, entry.indexOf("*")));
			else globExtensions.add(entry.slice(entry.lastIndexOf(".") + 1));
		} else {
			// The home list names credential stores of either kind; the workspace list marks directories.
			if (home || raw.endsWith("/")) dirNames.add(entry);
			if (home || !raw.endsWith("/")) fileNames.add(entry);
		}
	};
	for (const entry of WORKSPACE_SECRET_PATHS) add(entry, false);
	for (const entry of HOME_SECRET_RELATIVE_PATHS) add(entry, true);
	return {
		fileNames,
		dirNames,
		glob: new RegExp(`^(?:${globs.join("|")})$`, "u"),
		globExtensions,
		globPrefixes,
		suffixes,
	};
}

let matcher: SecretNameMatcher | null = null;

function secretMatcher(): SecretNameMatcher {
	matcher ??= compileMatcher();
	return matcher;
}

/** What a matching path needs before it is masked: nothing, or a look at its content. */
type SecretPathKind = "secret" | "npmrc" | "pem";

/** Cheap gate in front of the glob: whether `base` ends in a glob's extension or starts with a glob's prefix. */
function globGate(base: string): boolean {
	const { globExtensions, globPrefixes } = secretMatcher();
	return (
		globExtensions.has(base.slice(base.lastIndexOf(".") + 1)) || globPrefixes.some((prefix) => base.startsWith(prefix))
	);
}

/**
 * False for a base name {@link secretPathKind} leaves readable in either mode, wherever it sits: every match it
 * makes starts from one of these. The walk judges most names by this alone.
 */
function mayBeSecretName(base: string): boolean {
	const { fileNames, dirNames, suffixes } = secretMatcher();
	return (
		fileNames.has(base) ||
		dirNames.has(base) ||
		suffixes.has(base) ||
		base === ".npmrc" ||
		base.toLowerCase().endsWith(".pem") ||
		globGate(base)
	);
}

/** `relative` ends with one of the multi-segment secret paths whose last segment is `base`. */
function suffixMatch(relative: string, base: string): boolean {
	const candidates = secretMatcher().suffixes.get(base);
	return candidates?.some((suffix) => relative === suffix || relative.endsWith(`/${suffix}`)) === true;
}

/**
 * Pure: how a path relative to a scanned root (`/`-separated) is treated.
 * `secret` masks it, `npmrc` and `pem` mask it when its content holds a
 * literal credential or a private key, and `null` leaves it readable. A
 * directory matches by exact name only, so a directory that happens to be
 * called `x.key` is walked instead of hidden.
 */
function secretPathKind(relative: string, directory = false): SecretPathKind | null {
	const base = relative.slice(relative.lastIndexOf("/") + 1);
	if (base.length === 0) return null;
	const { fileNames, dirNames, glob } = secretMatcher();
	let kind: SecretPathKind | null;
	if (suffixMatch(relative, base)) kind = "secret";
	else if (directory) kind = dirNames.has(base) ? "secret" : null;
	else if (base.toLowerCase().endsWith(".pem")) kind = "pem";
	else if (fileNames.has(base) || (globGate(base) && glob.test(base))) kind = "secret";
	else kind = base === ".npmrc" ? "npmrc" : null;
	return kind !== null && EXAMPLE_FILE.test(base) ? null : kind;
}

/** The whole file when it is at most `bytes` long, else null. */
function readSmall(file: string, bytes: number): string | null {
	try {
		return statSync(file).size > bytes ? null : readFileSync(file, "utf8");
	} catch {
		// Unreadable here is unreadable in the sandbox too.
		return null;
	}
}

/** Content checks for the kinds that need one; a plain secret needs none. */
function contentIsSecret(kind: SecretPathKind, file: string): boolean {
	if (kind === "secret") return true;
	if (kind === "npmrc") return NPMRC_LITERAL_CREDENTIAL.test(readSmall(file, NPMRC_READ_BYTES) ?? "");
	return (readSmall(file, PEM_READ_BYTES) ?? "").includes("PRIVATE KEY");
}

/** A path the scan found, before link resolution. */
interface SecretCandidate {
	path: string;
	kind: SecretPathKind;
	/**
	 * Hidden whatever it resolves to: matched by a directory name, or inside a
	 * secret directory. A file-name match that resolves to a directory
	 * (`.env -> venv`) is left alone.
	 */
	anyKind: boolean;
	/** Emitted by fail-closed unscanned-folder / depth-cap fallback rather than a matched secret name. */
	fallback?: true;
}

interface RootScan {
	candidates: SecretCandidate[];
	capped: boolean;
}

/** Git with no repository overrides from PanCode's own environment and no fsmonitor hook. */
function gitProbeEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (!key.startsWith("GIT_")) env[key] = value;
	}
	return env;
}

interface ScanBudget {
	gitRemainingMs: number;
	gitExhausted: boolean;
	walkRemainingMs: number;
}

function isTimeoutError(error: unknown): boolean {
	const err = error as { code?: unknown; signal?: unknown; killed?: unknown } | null;
	return err?.code === "ETIMEDOUT" || err?.killed === true || err?.signal === "SIGTERM";
}

function git(root: string, args: ReadonlyArray<string>, budget: ScanBudget): string[] | null {
	if (budget.gitExhausted || budget.gitRemainingMs <= 0) {
		budget.gitExhausted = true;
		return null;
	}
	const started = performance.now();
	try {
		const output = gitExecFileSync(["--literal-pathspecs", ...args], {
			cwd: root,
			env: gitProbeEnv(),
			stdio: ["ignore", "pipe", "ignore"],
			timeout: Math.max(1, Math.ceil(budget.gitRemainingMs)),
			maxBuffer: 64 * 1024 * 1024,
		});
		return output
			.toString("utf8")
			.split("\0")
			.filter((entry) => entry.length > 0);
	} catch (error) {
		if (isTimeoutError(error)) budget.gitExhausted = true;
		return null;
	} finally {
		budget.gitRemainingMs = Math.max(0, budget.gitRemainingMs - (performance.now() - started));
		if (budget.gitRemainingMs <= 0) budget.gitExhausted = true;
	}
}

interface GitEntry {
	/** `/`-separated, relative to the root; a wholly untracked directory keeps its trailing slash. */
	path: string;
	/** Tracked and, as far as the index says, unchanged (`ls-files -v` tag `H`). */
	clean: boolean;
}

/**
 * Tracked files plus every untracked one, ignored included (secrets usually
 * are), with each wholly untracked directory collapsed to one `dir/` entry.
 * Null outside a work tree or when the shared git wall-clock budget runs out.
 * Lowercase tags (assume-unchanged) and skip-worktree entries are not clean:
 * their working copy may differ.
 */
function gitListing(root: string, budget: ScanBudget): GitEntry[] | null {
	const lines = git(root, ["ls-files", "-z", "-v", "--cached", "--others", "--directory"], budget);
	if (lines === null) return null;
	return lines.map((line) => ({ path: line.slice(2), clean: line.startsWith("H ") }));
}

interface WalkState {
	directories: number;
	visited: number;
	capped: boolean;
	exclude: ReadonlySet<string>;
}

function isEnvironmentMarker(name: string): boolean {
	return (ENVIRONMENT_MARKERS as ReadonlyArray<string>).includes(name);
}

interface WalkSeed {
	relative: string;
	depth: number;
	out: SecretCandidate[];
}

function isExcludedDirectory(dir: string, exclude: ReadonlySet<string>): boolean {
	if (exclude.has(dir)) return true;
	for (const skipped of exclude) {
		if (isStrictDescendant(dir, skipped)) return true;
	}
	return false;
}

function hasExcludedDescendant(dir: string, exclude: ReadonlySet<string>): boolean {
	for (const skipped of exclude) {
		if (isStrictDescendant(skipped, dir)) return true;
	}
	return false;
}

function classifySecretFile(relative: string, absolute: string, out: SecretCandidate[]): void {
	// A link under a directory name (`.aws -> /mnt/c/...`) hides whatever it resolves to.
	const anyKind = secretPathKind(relative, true) !== null;
	const kind = anyKind ? "secret" : secretPathKind(relative);
	if (kind !== null) out.push({ path: absolute, kind, anyKind });
}

/**
 * Fail closed when the walk wall-clock budget stops a root scan early: mask top-level
 * secret files and every non-excluded, non-skipped subdirectory rather than leaving
 * unscanned subtrees readable. Recurses only along ancestors of excluded roots so an
 * excluded root (such as a nested task worktree) stays unmasked for its own scan.
 */
function maskUnscannedDirectory(
	dir: string,
	exclude: ReadonlySet<string>,
	out: SecretCandidate[],
	budget: ScanBudget,
): void {
	if (budget.walkRemainingMs <= 0 && !hasExcludedDescendant(dir, exclude)) {
		out.push({ path: dir, kind: "secret", anyKind: true, fallback: true });
		return;
	}
	const started = performance.now();
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	} finally {
		budget.walkRemainingMs = Math.max(0, budget.walkRemainingMs - (performance.now() - started));
	}
	for (const entry of entries) {
		const childAbsolute = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (exclude.has(childAbsolute) || isSkippedSecretScanDirectory(entry.name)) continue;
			if (hasExcludedDescendant(childAbsolute, exclude)) {
				maskUnscannedDirectory(childAbsolute, exclude, out, budget);
			} else {
				out.push({ path: childAbsolute, kind: "secret", anyKind: true, fallback: true });
			}
			continue;
		}
		if (mayBeSecretName(entry.name)) classifySecretFile(entry.name, childAbsolute, out);
	}
}

/** Per-parent unscanned-folder count past which fallback masking collapses sibling frames into one parent mask so SECRET_MASK_LIMIT never starves later roots. */
const FALLBACK_PARENT_COLLAPSE_THRESHOLD = 24;

/**
 * Mask remaining unscanned folders in `buckets` (BFS guarantees they never overlap).
 * Collapses a non-root parent with many unscanned children into one parent mask so
 * a wide directory tree cannot exhaust SECRET_MASK_LIMIT and starve later roots.
 * When the walk ran without git, remaining tracked subdirectories reached later in
 * BFS are masked here too: without a git listing the scan cannot tell tracked from untracked.
 */
function maskUnscannedBuckets(
	root: string,
	buckets: ReadonlyArray<ReadonlyArray<{ relative: string; out: SecretCandidate[] }>>,
	startDepth: number,
	startHead: number,
	exclude: ReadonlySet<string>,
	budget: ScanBudget,
): void {
	const remaining: Array<{ relative: string; parent: string; out: SecretCandidate[] }> = [];
	const parentCounts = new Map<string, number>();
	for (let depth = startDepth; depth < buckets.length; depth += 1) {
		const level = buckets[depth];
		if (level === undefined) continue;
		for (let i = depth === startDepth ? startHead : 0; i < level.length; i += 1) {
			const frame = level[i];
			if (frame === undefined) continue;
			const slash = frame.relative.lastIndexOf("/");
			const parent = slash > 0 ? frame.relative.slice(0, slash) : "";
			remaining.push({ relative: frame.relative, parent, out: frame.out });
			if (parent.length > 0) parentCounts.set(parent, (parentCounts.get(parent) ?? 0) + 1);
		}
	}
	const collapsedParents = new Set<string>();
	for (const frame of remaining) {
		if (frame.relative.length === 0) {
			maskUnscannedDirectory(root, exclude, frame.out, budget);
			continue;
		}
		if (frame.parent.length > 0 && (parentCounts.get(frame.parent) ?? 0) >= FALLBACK_PARENT_COLLAPSE_THRESHOLD) {
			const parentAbs = path.join(root, frame.parent);
			if (!hasExcludedDescendant(parentAbs, exclude)) {
				if (!collapsedParents.has(parentAbs)) {
					collapsedParents.add(parentAbs);
					frame.out.push({ path: parentAbs, kind: "secret", anyKind: true, fallback: true });
				}
				continue;
			}
		}
		const target = path.join(root, frame.relative);
		if (hasExcludedDescendant(target, exclude)) {
			maskUnscannedDirectory(target, exclude, frame.out, budget);
		} else {
			frame.out.push({ path: target, kind: "secret", anyKind: true, fallback: true });
		}
	}
}

/** Collapse one root's fallback frontier masks when they exceed {@link FALLBACK_MASKS_PER_ROOT}. */
function collapseRootFallbacks(
	root: string,
	candidates: SecretCandidate[],
	exclude: ReadonlySet<string>,
	budget: ScanBudget,
): SecretCandidate[] {
	let fallbackCount = 0;
	for (const candidate of candidates) if (candidate.fallback === true) fallbackCount += 1;
	if (fallbackCount <= FALLBACK_MASKS_PER_ROOT) return candidates;
	const real: SecretCandidate[] = [];
	const topTargets = new Set<string>();
	for (const candidate of candidates) {
		if (candidate.fallback !== true) {
			real.push(candidate);
			continue;
		}
		const rel = path.relative(root, candidate.path);
		if (rel.length === 0 || rel.startsWith("..")) {
			topTargets.add(root);
		} else {
			const top = rel.split(path.sep, 1)[0] ?? "";
			topTargets.add(top.length > 0 ? path.join(root, top) : root);
		}
	}
	const collapsed: SecretCandidate[] = [];
	if (topTargets.has(root) || (topTargets.size > FALLBACK_MASKS_PER_ROOT && !hasExcludedDescendant(root, exclude))) {
		if (hasExcludedDescendant(root, exclude)) {
			maskUnscannedDirectory(root, exclude, collapsed, budget);
		} else {
			collapsed.push({ path: root, kind: "secret", anyKind: true, fallback: true });
		}
	} else {
		for (const target of topTargets) {
			if (hasExcludedDescendant(target, exclude)) {
				maskUnscannedDirectory(target, exclude, collapsed, budget);
			} else {
				collapsed.push({ path: target, kind: "secret", anyKind: true, fallback: true });
			}
		}
	}
	return [...real, ...collapsed];
}

/** Bounded breadth-first walk below `seeds`; links are tested by name and never followed. */
function walk(
	root: string,
	seeds: ReadonlyArray<WalkSeed>,
	state: WalkState,
	budget: ScanBudget,
	failClosed = false,
): void {
	const started = performance.now();
	const deadlineMs = started + Math.min(WALK_ROOT_TIME_BUDGET_MS, budget.walkRemainingMs);
	const buckets: Array<Array<{ relative: string; out: SecretCandidate[] }>> = Array.from(
		{ length: SCAN_DEPTH },
		() => [],
	);
	for (const seed of seeds) {
		if (seed.depth < SCAN_DEPTH) buckets[seed.depth]?.push({ relative: seed.relative, out: seed.out });
	}
	let maskAt: { depth: number; head: number } | null = null;
	outer: for (let depth = 0; depth < SCAN_DEPTH; depth += 1) {
		const level = buckets[depth];
		if (level === undefined) continue;
		for (let head = 0; head < level.length; head += 1) {
			// Without failClosed (non-git roots and post-git untracked walks), count caps keep v097's
			// contract (report cappedRoots without masking arbitrary project trees). When a git work
			// tree lost `git ls-files` (failClosed), both count caps and the wall-clock deadline fail
			// closed by masking remaining unscanned folders (tracked subtrees included).
			if (state.directories >= WALK_DIRECTORY_BUDGET || state.visited >= WALK_ENTRY_BUDGET) {
				state.capped = true;
				if (failClosed) maskAt = { depth, head };
				break outer;
			}
			if (performance.now() >= deadlineMs) {
				state.capped = true;
				maskAt = { depth, head };
				break outer;
			}
			const frame = level[head];
			if (frame === undefined) break;
			const absolute = frame.relative.length === 0 ? root : path.join(root, frame.relative);
			state.directories += 1;
			let entries: Dirent[];
			try {
				entries = readdirSync(absolute, { withFileTypes: true });
			} catch {
				// Unreadable to this process is unreadable inside its sandbox too.
				continue;
			}
			state.visited += entries.length;
			if (frame.relative.length > 0 && entries.some((entry) => isEnvironmentMarker(entry.name))) continue;
			for (const entry of entries) {
				const directory = entry.isDirectory();
				const named = mayBeSecretName(entry.name);
				if (!directory && !named) continue;
				const relative = frame.relative.length === 0 ? entry.name : `${frame.relative}/${entry.name}`;
				const childAbsolute = path.join(root, relative);
				if (directory) {
					if (state.exclude.has(childAbsolute)) continue;
					if (named && secretPathKind(relative, true) !== null)
						frame.out.push({ path: childAbsolute, kind: "secret", anyKind: true });
					else if (!isSkippedSecretScanDirectory(entry.name)) {
						if (depth + 1 < SCAN_DEPTH) {
							buckets[depth + 1]?.push({ relative, out: frame.out });
						} else if (failClosed) {
							// A git work tree that lost `git ls-files` cannot see past SCAN_DEPTH; mask its
							// depth-cap frontier fail-closed so deeper secrets stay hidden. If an own root
							// exhausts or fails git, tracked files past SCAN_DEPTH are masked too while
							// shallow tracked files stay readable.
							state.capped = true;
							if (hasExcludedDescendant(childAbsolute, state.exclude)) {
								maskUnscannedDirectory(childAbsolute, state.exclude, frame.out, budget);
							} else {
								frame.out.push({ path: childAbsolute, kind: "secret", anyKind: true, fallback: true });
							}
						}
					}
					continue;
				}
				classifySecretFile(relative, childAbsolute, frame.out);
			}
		}
	}
	budget.walkRemainingMs = Math.max(0, budget.walkRemainingMs - (performance.now() - started));
	if (maskAt !== null) {
		maskUnscannedBuckets(root, buckets, maskAt.depth, maskAt.head, state.exclude, budget);
	}
}

/** The secret directory an entry sits in, by the names that mask a directory whole. */
function secretAncestor(relative: string): string | null {
	const { dirNames, suffixes } = secretMatcher();
	let start = 0;
	let index = relative.indexOf("/");
	while (index !== -1) {
		const name = relative.slice(start, index);
		if (dirNames.has(name) || (suffixes.has(name) && suffixMatch(relative.slice(0, index), name))) {
			return relative.slice(0, index);
		}
		start = index + 1;
		index = relative.indexOf("/", start);
	}
	return null;
}

/**
 * Impure: whether the scan would hide the path by its name, by a secret directory it sits in, or for a file whose
 * kind needs one, by its content. `relative` is `/`-separated from the root it was found under; `absolute` is read
 * for the content check. A clean tracked file counts too, unlike in the scan: this answers what the file is, not
 * whether a mount over it would break git.
 */
export function isSecretPath(relative: string, absolute: string, directory: boolean): boolean {
	if (secretAncestor(relative) !== null || secretPathKind(relative, true) !== null) return true;
	if (directory) return false;
	const kind = secretPathKind(relative);
	return kind !== null && contentIsSecret(kind, absolute);
}

function scanRoot(root: string, exclude: ReadonlySet<string>, budget: ScanBudget): RootScan {
	const candidates: SecretCandidate[] = [];
	const state: WalkState = { directories: 0, visited: 0, capped: false, exclude };
	const listing = gitListing(root, budget);
	if (listing === null) {
		walk(root, [{ relative: "", depth: 0, out: candidates }], state, budget, budget.gitExhausted || inGitWorkTree(root));
		return { candidates: collapseRootFallbacks(root, candidates, exclude, budget), capped: state.capped };
	}
	// A clean tracked file stays readable: its committed content is readable
	// through git objects in the sandbox anyway, and a masked tracked file
	// breaks `git add -A` and `git commit -a` there. A secret directory that
	// holds one is therefore masked file by file, never whole, or a contained
	// `git add -A` would stage the deletion of everything tracked inside it.
	const cleanTracked = new Map<string, SecretCandidate>();
	// Every listed entry is judged before any untracked directory is walked,
	// so a large one can cost the tail of the walk but never a `.env` beside
	// the project. Each walk fills its own slot, keeping the listing's order.
	const slots: SecretCandidate[][] = [[]];
	const pending: WalkSeed[] = [];
	for (const { path: raw, clean } of listing) {
		const current = slots[slots.length - 1] ?? [];
		const directory = raw.endsWith("/");
		const relative = directory ? raw.slice(0, -1) : raw;
		const absolute = path.join(root, relative);
		const inSecretDirectory = secretAncestor(relative) !== null;
		if (!directory) {
			const anyKind = inSecretDirectory || secretPathKind(relative, true) !== null;
			const kind = anyKind ? "secret" : secretPathKind(relative);
			if (kind === null) continue;
			const candidate = { path: absolute, kind, anyKind };
			if (clean) cleanTracked.set(relative, candidate);
			else current.push(candidate);
			continue;
		}
		// A wholly untracked directory: hidden whole when it is or sits in a secret directory, else walked.
		const name = relative.slice(relative.lastIndexOf("/") + 1);
		if (inSecretDirectory || secretPathKind(relative, true) !== null) {
			current.push({ path: absolute, kind: "secret", anyKind: true });
		} else if (!isSkippedSecretScanDirectory(name) && !isExcludedDirectory(absolute, exclude)) {
			const depth = relative.split("/").length;
			if (depth < SCAN_DEPTH) {
				const slot: SecretCandidate[] = [];
				pending.push({ relative, depth, out: slot });
				slots.push(slot, []);
			}
		}
	}
	if (pending.length > 0) walk(root, pending, state, budget);
	candidates.push(...slots.flat());
	if (cleanTracked.size > 0) {
		// Unknown modification state hides them all rather than none.
		const modified = git(root, ["ls-files", "-z", "--modified", "--", ...cleanTracked.keys()], budget) ?? [
			...cleanTracked.keys(),
		];
		for (const relative of modified) {
			const candidate = cleanTracked.get(relative);
			if (candidate !== undefined) candidates.push(candidate);
		}
	}
	return { candidates: collapseRootFallbacks(root, candidates, exclude, budget), capped: state.capped };
}

/** Top-level entry count past which the workspace cache falls back to directory mtime alone. */
const TOP_LEVEL_SIGNATURE_LIMIT = 128;

interface CachedScan {
	root: string;
	at: number;
	stamp: number | null;
	/** Sorted top-level `name\0dev:ino` snapshot captured before the scan; null above the limit or for scratch roots. */
	topLevel: string | null;
	index: string | null;
	workspace: boolean;
	scan: RootScan;
	/** Identity of each candidate and every directory between it and the root, as found. */
	identities: ReadonlyMap<string, string | null>;
}

/**
 * Device, inode and change time of a path, not following a link. A contained
 * command can restore an mtime (`touch -d`) but not these, so a rename, a
 * decoy put in a moved entry's place, or a link to where it went all differ.
 */
function pathIdentity(entry: string): string | null {
	try {
		const stats = lstatSync(entry, { bigint: true });
		return `${stats.dev}:${stats.ino}:${stats.ctimeNs}`;
	} catch {
		return null;
	}
}

/**
 * Top-level entry names with their device and inode, not following links.
 * Startup-path mount points come and go on every launch and move the root's
 * mtime without changing any real entry; an added, removed, renamed or
 * atomically replaced top-level entry changes this signature.
 */
function topLevelSignature(root: string, budget: ScanBudget): string | null {
	if (budget.walkRemainingMs <= 0) return null;
	const started = performance.now();
	const deadlineMs = started + Math.min(WALK_ROOT_TIME_BUDGET_MS, budget.walkRemainingMs);
	try {
		const names = readdirSync(root);
		if (names.length > TOP_LEVEL_SIGNATURE_LIMIT) return null;
		names.sort();
		const parts: string[] = [];
		for (const name of names) {
			if (performance.now() >= deadlineMs) return null;
			const stats = lstatSync(path.join(root, name), { bigint: true });
			parts.push(`${name}\0${stats.dev}:${stats.ino}`);
		}
		return parts.join("\n");
	} catch {
		return null;
	} finally {
		budget.walkRemainingMs = Math.max(0, budget.walkRemainingMs - (performance.now() - started));
	}
}

/**
 * The masks are bind mounts made per launch at the paths a scan found, so a
 * secret whose parent was renamed since is masked nowhere. A cached scan is
 * reused only while every candidate and directory above it is still the one
 * found; a candidate already gone when recorded never matches.
 */
function scanIdentities(root: string, scan: RootScan): Map<string, string | null> {
	const identities = new Map<string, string | null>();
	for (const candidate of scan.candidates) {
		let entry = candidate.path;
		while (isStrictDescendant(entry, root) && !identities.has(entry)) {
			identities.set(entry, pathIdentity(entry));
			entry = path.dirname(entry);
		}
	}
	return identities;
}

function identitiesHold(identities: ReadonlyMap<string, string | null>): boolean {
	for (const [entry, identity] of identities) {
		if (identity === null || pathIdentity(entry) !== identity) return false;
	}
	return true;
}

const scanCache = new Map<string, CachedScan>();

function directoryStamp(root: string): number | null {
	try {
		return statSync(root).mtimeMs;
	} catch {
		return null;
	}
}

/** Size and mtime of the work tree's git index, or null when there is none to read. */
function gitIndexStamp(root: string): string | null {
	let gitDir = path.join(root, ".git");
	try {
		if (!statSync(gitDir).isDirectory()) {
			// A linked worktree: `.git` is a file naming the real git directory.
			const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitDir, "utf8"));
			if (match?.[1] === undefined) return null;
			gitDir = path.resolve(root, match[1]);
		}
		const index = statSync(path.join(gitDir, "index"));
		return `${index.size}:${index.mtimeMs}`;
	} catch {
		return null;
	}
}

function cachedScan(
	root: string,
	workspace: boolean,
	exclude: ReadonlySet<string>,
	now: number,
	budget: ScanBudget,
): RootScan {
	const stamp = workspace ? directoryStamp(root) : null;
	const index = workspace ? gitIndexStamp(root) : null;
	// The roots a scan skips change what it finds, so they are part of its key.
	const key = [root, ...[...exclude].sort()].join("\0");
	const cached = scanCache.get(key);
	let currentTopLevel: string | null | undefined;
	if (cached !== undefined) {
		const stable = index !== null && cached.index === index;
		const ttl = !workspace ? SCRATCH_SCAN_TTL_MS : stable ? WORKSPACE_STABLE_INDEX_TTL_MS : WORKSPACE_SCAN_TTL_MS;
		if (now - cached.at < ttl) {
			let sameRoot = cached.stamp === stamp;
			if (!sameRoot && workspace && cached.topLevel !== null) {
				currentTopLevel = topLevelSignature(root, budget);
				sameRoot = currentTopLevel !== null && currentTopLevel === cached.topLevel;
			}
			if (sameRoot && identitiesHold(cached.identities)) {
				cached.stamp = stamp;
				return cached.scan;
			}
		}
	}
	// Capture the top-level signature before scanning so an entry added during the scan forces a rescan next call.
	const beforeTopLevel = workspace
		? currentTopLevel !== undefined
			? currentTopLevel
			: topLevelSignature(root, budget)
		: null;
	const scan = scanRoot(root, exclude, budget);
	scanCache.set(key, {
		root,
		at: now,
		stamp,
		topLevel: beforeTopLevel,
		index,
		workspace,
		scan,
		identities: scanIdentities(root, scan),
	});
	return scan;
}

function physicalPath(entry: string): string | null {
	try {
		return realpathSync(entry);
	} catch {
		return null;
	}
}

/**
 * Drop cached workspace scans when one of PanCode's own tools may have written
 * in the workspace, so a secret the agent just created is never served from a
 * scan the 10 s (60 s with unchanged git index) reuse would otherwise keep.
 * When `roots` is given (a worker's own writable/readable roots), only those
 * roots are cleared so sibling worktrees keep their cached scans and refresh
 * on their normal TTL and stamp checks.
 */
export function invalidateWorkspaceSecretScans(roots?: ReadonlyArray<string>): void {
	const targets = roots === undefined ? null : new Set(roots.map((entry) => physicalPath(entry) ?? path.resolve(entry)));
	for (const [key, cached] of scanCache) {
		if (cached.workspace && (targets === null || targets.has(cached.root))) scanCache.delete(key);
	}
}

/** Whether `root` sits inside a git work tree (at `root` itself or an ancestor), without spawning Git. */
function inGitWorkTree(root: string): boolean {
	let dir = root;
	for (;;) {
		if (gitCommonDir(dir) !== null) return true;
		const parent = path.dirname(dir);
		if (parent === dir) return false;
		dir = parent;
	}
}

/** The repository's common git directory for a work tree root, read from `.git` without spawning Git. */
function gitCommonDir(root: string): string | null {
	const dotGit = path.join(root, ".git");
	try {
		let gitDir = dotGit;
		if (!statSync(dotGit).isDirectory()) {
			const match = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, "utf8"));
			if (match?.[1] === undefined) return null;
			gitDir = path.resolve(root, match[1]);
		}
		try {
			const common = readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
			if (common.length > 0) return path.resolve(gitDir, common);
		} catch {
			// No `commondir`: the git directory is the common one.
		}
		return gitDir;
	} catch {
		return null;
	}
}

/**
 * The work trees linked to `root`'s repository that lie inside it (PanCode's
 * task worktrees under `.pancode/worktrees` by default), read from each
 * `<common>/worktrees/<id>/gitdir`. None inside a `.git` directory.
 */
function nestedLinkedWorktrees(root: string): string[] {
	const commonDir = gitCommonDir(root);
	if (commonDir === null) return [];
	let ids: string[];
	try {
		ids = readdirSync(path.join(commonDir, "worktrees"));
	} catch {
		return [];
	}
	const trees: string[] = [];
	for (const id of ids) {
		try {
			const gitFile = readFileSync(path.join(commonDir, "worktrees", id, "gitdir"), "utf8").trim();
			if (gitFile.length === 0) continue;
			const tree = realpathSync(path.dirname(path.resolve(commonDir, "worktrees", id, gitFile)));
			if (isStrictDescendant(tree, root) && !path.relative(root, tree).split(path.sep).includes(".git")) trees.push(tree);
		} catch {
			// A pruned or half-made entry names no tree to scan.
		}
	}
	return trees;
}

export interface SecretMaskScan {
	masks: SandboxMaskedPath[];
	/** True when a walk ran out of budget or more than {@link SECRET_MASK_LIMIT} secrets were found. */
	capped: boolean;
	/** The physical roots whose walk ran out of budget, so secret files further in them stay readable. */
	cappedRoots: string[];
	/** The subset of `cappedRoots` that belong to `workspaceRoots` (nested linked worktrees included). */
	cappedWorkspaceRoots: string[];
	/** True when discovery hit {@link SECRET_MASK_LIMIT} and collapsed overflow roots to whole-directory masks. */
	maskLimitHit: boolean;
}

function collapseRootMasks(root: string, exclude: ReadonlySet<string>, budget: ScanBudget): SecretCandidate[] {
	if (!hasExcludedDescendant(root, exclude)) return [{ path: root, kind: "secret", anyKind: true, fallback: true }];
	const out: SecretCandidate[] = [];
	maskUnscannedDirectory(root, exclude, out, budget);
	return out;
}

/**
 * Impure: masks for the secret files under `workspaceRoots` and
 * `scratchRoots`. A workspace scan is redone when its top directory changes
 * (a new `.env` beside the project) or after 10 s, 60 s while its git index
 * is unchanged; a scratch root such as
 * /tmp changes constantly, so only a 30 s TTL renews it. Each mask names the
 * physical path, since a mount over a link fails, and a file the scan found
 * that is gone by now is skipped. Masks inside a masked directory and paths
 * already in `existing` are dropped.
 */
export function discoverSecretMasks(
	roots: { workspaceRoots: ReadonlyArray<string>; scratchRoots?: ReadonlyArray<string> },
	existing: ReadonlyArray<SandboxMaskedPath> = [],
	now: number = Date.now(),
): SecretMaskScan {
	const workspaceRoots = [...new Set(roots.workspaceRoots.map(physicalPath).filter((root) => root !== null))];
	const scratchRoots = [...new Set((roots.scratchRoots ?? []).map(physicalPath).filter((root) => root !== null))];
	// Task worktrees nested in a workspace are full checkouts: walked as part
	// of it they use up its budget before its own secrets, so each is a root
	// of its own, where the git listing is cheap.
	for (const root of [...workspaceRoots]) {
		for (const tree of nestedLinkedWorktrees(root)) if (!workspaceRoots.includes(tree)) workspaceRoots.push(tree);
	}
	const existingDirs = existing
		.filter((mask) => mask.kind === "directory")
		.map((mask) => physicalPath(mask.path) ?? path.resolve(mask.path));
	const cappedRoots: string[] = [];
	const cappedWorkspaceRoots: string[] = [];
	const rootScans: Array<{
		root: string;
		exclude: ReadonlySet<string>;
		real: SecretCandidate[];
		fallback: SecretCandidate[];
	}> = [];
	const allRoots = [...workspaceRoots, ...scratchRoots];
	const budget: ScanBudget = {
		gitRemainingMs: GIT_SCAN_BUDGET_MS,
		gitExhausted: false,
		walkRemainingMs: WALK_TOTAL_TIME_BUDGET_MS,
	};
	for (const [index, root] of allRoots.entries()) {
		// A root already hidden by an existing directory mask holds nothing left to discover.
		if (existingDirs.some((dir) => dir === root || isStrictDescendant(root, dir))) continue;
		// A workspace under /tmp is scanned once, as the workspace; caller-masked
		// directories are excluded up front so walking them never consumes budget.
		const exclude = new Set([
			...allRoots.filter((other) => isStrictDescendant(other, root)),
			...existingDirs.filter((dir) => isStrictDescendant(dir, root)),
		]);
		const isWorkspaceRoot = index < workspaceRoots.length;
		const scan = cachedScan(root, isWorkspaceRoot, exclude, now, budget);
		if (scan.capped) {
			cappedRoots.push(root);
			if (isWorkspaceRoot) cappedWorkspaceRoots.push(root);
		}
		const real: SecretCandidate[] = [];
		const fallback: SecretCandidate[] = [];
		for (const candidate of scan.candidates) {
			if (candidate.fallback === true) fallback.push(candidate);
			else real.push(candidate);
		}
		rootScans.push({ root, exclude, real, fallback });
	}
	let capped = cappedRoots.length > 0;
	let maskLimitHit = false;
	const taken = new Set(existing.map((mask) => mask.path));
	const directories = existing.filter((mask) => mask.kind === "directory").map((mask) => mask.path);
	const masks: SandboxMaskedPath[] = [];
	const resolveMask = (candidate: SecretCandidate): SandboxMaskedPath | null => {
		const target = physicalPath(candidate.path);
		if (target === null || taken.has(target)) return null;
		if (directories.some((dir) => isStrictDescendant(target, dir))) return null;
		let isDirectory: boolean;
		try {
			isDirectory = statSync(target).isDirectory();
		} catch {
			return null;
		}
		if (isDirectory ? !candidate.anyKind : !contentIsSecret(candidate.kind, target)) return null;
		return { path: target, kind: isDirectory ? "directory" : "file" };
	};
	const addMask = (mask: SandboxMaskedPath): void => {
		if (mask.kind === "directory") {
			// Drop any masks strictly inside this directory so collapsing a root frees budget.
			for (let i = masks.length - 1; i >= 0; i -= 1) {
				const entry = masks[i];
				if (entry !== undefined && isStrictDescendant(entry.path, mask.path)) {
					taken.delete(entry.path);
					masks.splice(i, 1);
				}
			}
			directories.push(mask.path);
		}
		taken.add(mask.path);
		masks.push(mask);
	};
	const addCollapsedRoot = (entry: { root: string; exclude: ReadonlySet<string> }): void => {
		for (const collapsed of collapseRootMasks(entry.root, entry.exclude, budget)) {
			const resolved = resolveMask(collapsed);
			if (resolved !== null) addMask(resolved);
		}
	};

	// Pass 1: mask real secret candidates across every root before any fallback frontier masks.
	for (const [rootIndex, entry] of rootScans.entries()) {
		let overflowed = false;
		for (const candidate of entry.real) {
			const resolved = resolveMask(candidate);
			if (resolved === null) continue;
			if (masks.length >= SECRET_MASK_LIMIT) {
				capped = true;
				maskLimitHit = true;
				overflowed = true;
				break;
			}
			addMask(resolved);
		}
		if (overflowed) {
			// Collapse this root and every remaining root with candidates rather than dropping secrets fail-open.
			for (let i = rootIndex; i < rootScans.length; i += 1) {
				const remaining = rootScans[i];
				if (remaining !== undefined && (remaining.real.length > 0 || remaining.fallback.length > 0)) {
					addCollapsedRoot(remaining);
					remaining.fallback.length = 0;
				}
			}
			break;
		}
	}

	// Pass 2: emit fallback frontier masks. If total fallback candidates exceed remaining budget,
	// collapse trailing roots (siblings before own root) to whole-directory masks so nothing is dropped.
	let totalFallback = rootScans.reduce((sum, entry) => sum + entry.fallback.length, 0);
	const collapseFromBack = new Set<number>();
	if (masks.length + totalFallback > SECRET_MASK_LIMIT) {
		for (let i = rootScans.length - 1; i >= 0 && masks.length + totalFallback > SECRET_MASK_LIMIT; i -= 1) {
			const count = rootScans[i]?.fallback.length ?? 0;
			if (count <= 1) continue;
			collapseFromBack.add(i);
			totalFallback -= count - 1;
		}
	}
	for (const [rootIndex, entry] of rootScans.entries()) {
		if (entry.fallback.length === 0) continue;
		if (collapseFromBack.has(rootIndex)) {
			capped = true;
			maskLimitHit = true;
			addCollapsedRoot(entry);
			continue;
		}
		for (const candidate of entry.fallback) {
			const resolved = resolveMask(candidate);
			if (resolved === null) continue;
			if (masks.length >= SECRET_MASK_LIMIT) {
				capped = true;
				maskLimitHit = true;
				addCollapsedRoot(entry);
				break;
			}
			addMask(resolved);
		}
	}
	// A directory found after a file inside it still hides that file; the file mask would only fail.
	return {
		masks: masks.filter((mask) => !directories.some((dir) => isStrictDescendant(mask.path, dir))),
		capped,
		cappedRoots,
		cappedWorkspaceRoots,
		maskLimitHit,
	};
}
