// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure read-only wiki snapshot builder.
 *
 * Runs synchronously inside a dedicated short-lived worker thread (or in-process
 * under test mode) and deliberately imports no generation, assembly, lock, or
 * write modules so the read path can never mutate workspace state.
 */

import { createHash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	type Dir,
	type Dirent,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { sha256Hex } from "../../../core/hash.js";
import { withoutRepositoryEnv } from "../../../core/internal-git.js";
import { gitExecFileSync } from "../../../core/internal-git-run.js";
import { isSameOrDescendant } from "../../../core/path-containment.js";
import { isRecord } from "../../../core/type-guards.js";
import { enumerateWorkspaceFiles, WORKSPACE_EXCLUDED_DIRS } from "../../../core/workspace-files.js";
import { readWikiPage, stripFrontmatter } from "./frontmatter.js";
import { isGeneratedWikiFile, WIKI_INDEX, WIKI_QUICKSTART } from "./layout.js";
import { inspectWikiMarkdown } from "./markdown.js";
import {
	isWikiDepth,
	MAX_PLAN_INTENT_CHARS,
	MAX_PLAN_PAGES,
	MAX_PLAN_PATH_CHARS,
	type WikiPageFailure,
	type WikiPlan,
	type WikiPlanPage,
} from "./plan.js";
import { sanitizeWikiPlan } from "./plan-store.js";
import { wikiPageId } from "./reader-format.js";
import type {
	WikiDependencyChange,
	WikiGitState,
	WikiIntegrity,
	WikiIntegrityIssue,
	WikiIntegrityIssueCode,
	WikiPublicationState,
	WikiReadPageStatus,
	WikiSnapshot,
	WikiSnapshotCompleteness,
	WikiSnapshotPage,
} from "./reader-types.js";
import type { WikiSourceContent } from "./source-content.js";

const MAX_WIKI_DIRS = 256;
const MAX_WIKI_DEPTH = 16;
const MAX_WIKI_ENTRIES = 2_048;
const MAX_WIKI_FILES = 512;
const MAX_WIKI_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WIKI_TOTAL_MD_BYTES = 16 * 1024 * 1024;
const MAX_WIKI_META_BYTES = 8 * 1024 * 1024;
const MAX_PAGE_BODY_BYTES = 256 * 1024;
const MAX_PAGE_CITATIONS = 512;
const MAX_PAGE_DEPENDENCIES = 512;
const MAX_CHANGED_DEPS_PER_PAGE = 128;
const MAX_SOURCE_FILES = 20_000;
const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;
const GIT_TIMEOUT_MS = 5_000;

const OPEN_STRICT_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

const SHA256_HEX_RE = /^[a-f0-9]{64}$/u;
const GIT_OID_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u;
const CITATION_RE =
	/^([^:#]+)(?:(?::(\d+)(?:-(\d+))?)|(?:#L(\d+)(?:-L?(\d+))?))?(?::([A-Za-z_$][\w$.-]*)|((?:::[A-Za-z_][\w$.-]*)+))?$/u;
const ROOT_SOURCE_FILE_RE =
	/^[^/:#]+\.(?:[cm]?[jt]sx?|py|rs|go|c|h|cpp|hpp|java|rb|sh|json|ya?ml|toml|md|txt|ini|cfg|xml|html|css|sql)(?=[:#]|$)/iu;
const CONVENTIONAL_FILE_RE = /^(?:Makefile|Dockerfile|LICENSE)(?=[:#]|$)/u;
const URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:\/\//iu;

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const INVALID_ISSUE_CODES: ReadonlySet<WikiIntegrityIssueCode> = new Set([
	"symlink_ancestor",
	"symlink_entry",
	"non_regular_file",
	"invalid_utf8",
	"missing_meta",
	"malformed_meta",
	"lossy_plan_normalization",
]);

const STATUS_SEVERITY: Record<WikiReadPageStatus, number> = {
	verified: 0,
	pending: 1,
	unknown: 2,
	changed: 3,
};

interface DirIdentity {
	path: string;
	dev: bigint;
	ino: bigint;
}

interface ByteBudget {
	remaining: number;
}

type ReadFailureKind = "absent" | "symlink-ancestor" | "symlink" | "non-regular" | "too-large" | "changed" | "error";

type StrictReadResult =
	| { ok: true; bytes?: Buffer; sha256: string; stat: BigIntStats }
	| { ok: false; kind: ReadFailureKind; message: string };

interface MarkdownFileEntry {
	relPath: string;
	bytes: Buffer;
	text: string;
	sha256: string;
	stat: BigIntStats;
}

interface WikiInventoryResult {
	files: MarkdownFileEntry[];
	allPaths: string[];
	capped: boolean;
	clean: boolean;
	issues: WikiIntegrityIssue[];
}

interface ParsedRawMeta {
	present: boolean;
	rawBytes: Buffer | null;
	stat: BigIntStats | null;
	metaValid: boolean;
	updatedAt: string | null;
	model: string | null;
	gitHead: string | null;
	contentHash: string | null;
	metaPagePaths: string[] | null;
	generation: { pagesPlanned: number; pagesWritten: number } | null;
	plan: WikiPlan | null;
	recordedSources: WikiSourceContent | null;
	recordedSourcesUncapped: boolean;
	recordedSourcesComplete: boolean;
	issues: WikiIntegrityIssue[];
}

interface SourceLookupIndex {
	allPaths: string[];
	allPathSet: ReadonlySet<string>;
	byBasename: ReadonlyMap<string, string[]>;
}

type CurrentFileObservation =
	| { kind: "hashed"; sha256: string }
	| { kind: "absent" }
	| { kind: "unknown"; reason: string };

interface CurrentSourceObserver {
	observe: (relPath: string) => CurrentFileObservation;
	observations: ReadonlyMap<string, CurrentFileObservation>;
	sawCap: boolean;
	sawNull: boolean;
}

function errnoCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	const code = (error as { code?: unknown }).code;
	return typeof code === "string" ? code : undefined;
}

function isAbsentCode(code: string | undefined): boolean {
	return code === "ENOENT" || code === "ENOTDIR";
}

function compareLocale(a: string, b: string): number {
	return a.localeCompare(b);
}

function compareLex(a: string, b: string): number {
	return a === b ? 0 : a < b ? -1 : 1;
}

function compareIntegrityIssues(a: WikiIntegrityIssue, b: WikiIntegrityIssue): number {
	return compareLex(a.code, b.code) || compareLex(a.path ?? "", b.path ?? "") || compareLex(a.message, b.message);
}

function sortIntegrityIssues(issues: readonly WikiIntegrityIssue[]): WikiIntegrityIssue[] {
	return [...issues].sort(compareIntegrityIssues);
}

function hasGlobalIntegrityIssue(issues: readonly WikiIntegrityIssue[]): boolean {
	return issues.some((issue) => issue.code !== "null_source_evidence");
}

function sameFileStat(a: BigIntStats, b: BigIntStats): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function readFailureToIssueCode(kind: ReadFailureKind): WikiIntegrityIssueCode {
	switch (kind) {
		case "symlink-ancestor":
			return "symlink_ancestor";
		case "symlink":
			return "symlink_entry";
		case "non-regular":
			return "non_regular_file";
		case "changed":
			return "file_changed_during_read";
		case "too-large":
			return "inventory_capped";
		default:
			return "read_error";
	}
}

function verifyDirIdentity(dir: DirIdentity): "ok" | "symlink" | "changed" | "error" {
	try {
		const stat = lstatSync(dir.path, { bigint: true });
		if (stat.isSymbolicLink()) return "symlink";
		if (!stat.isDirectory() || stat.dev !== dir.dev || stat.ino !== dir.ino) return "changed";
		return "ok";
	} catch (error) {
		return isAbsentCode(errnoCode(error)) ? "changed" : "error";
	}
}

/** Verify root identity and every ancestor segment fresh on every call (never cached). */
function verifyAncestors(root: DirIdentity, relPath: string): "dir" | "absent" | "symlink" | "changed" | "error" {
	const rootStatus = verifyDirIdentity(root);
	if (rootStatus !== "ok") return rootStatus;
	const segments = relPath.split("/");
	let currentRel = "";
	for (let index = 0; index < segments.length - 1; index += 1) {
		const segment = segments[index] ?? "";
		currentRel = currentRel.length > 0 ? `${currentRel}/${segment}` : segment;
		try {
			const stat = lstatSync(join(root.path, currentRel));
			if (stat.isSymbolicLink()) return "symlink";
			if (!stat.isDirectory()) return "absent";
		} catch (error) {
			return isAbsentCode(errnoCode(error)) ? "absent" : "error";
		}
	}
	return "dir";
}

function verifyContainedPath(root: DirIdentity, absPath: string): "ok" | "symlink" | "changed" | "error" {
	if (!isSameOrDescendant(absPath, root.path)) return "symlink";
	try {
		const real = realpathSync(absPath);
		if (!isSameOrDescendant(real, root.path) || real !== absPath) return "symlink";
		return "ok";
	} catch (error) {
		return isAbsentCode(errnoCode(error)) ? "changed" : "error";
	}
}

function readStrictRegularFile(
	root: DirIdentity,
	relPath: string,
	maxFileBytes: number,
	budget: ByteBudget,
	sharedBuffer: Buffer,
	retainBytes: boolean,
): StrictReadResult {
	const beforeAncestors = verifyAncestors(root, relPath);
	if (beforeAncestors === "symlink") {
		return { ok: false, kind: "symlink-ancestor", message: "path traverses a symlink ancestor" };
	}
	if (beforeAncestors === "absent") {
		return { ok: false, kind: "absent", message: "ancestor directory is absent" };
	}
	if (beforeAncestors === "changed") {
		return { ok: false, kind: "changed", message: "root directory identity changed before read" };
	}
	if (beforeAncestors === "error") {
		return { ok: false, kind: "error", message: "failed to inspect ancestor directory" };
	}

	const absPath = join(root.path, relPath);
	if (!isSameOrDescendant(absPath, root.path)) {
		return { ok: false, kind: "symlink-ancestor", message: "path escapes root directory" };
	}

	let initialStat: BigIntStats;
	try {
		initialStat = lstatSync(absPath, { bigint: true });
	} catch (error) {
		const code = errnoCode(error);
		if (isAbsentCode(code)) return { ok: false, kind: "absent", message: "file does not exist" };
		return { ok: false, kind: "error", message: `lstat failed (${code ?? "UNKNOWN"})` };
	}
	if (initialStat.isSymbolicLink()) return { ok: false, kind: "symlink", message: "file is a symlink" };
	if (!initialStat.isFile()) return { ok: false, kind: "non-regular", message: "path is not a regular file" };

	const preCap = Math.min(maxFileBytes, Math.max(0, budget.remaining));
	if (initialStat.size > BigInt(preCap)) {
		return { ok: false, kind: "too-large", message: `file exceeds ${preCap}-byte read budget` };
	}

	let fd: number | undefined;
	try {
		fd = openSync(absPath, OPEN_STRICT_FLAGS);
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile()) {
			return { ok: false, kind: "non-regular", message: "opened descriptor is not a regular file" };
		}
		if (before.dev !== initialStat.dev || before.ino !== initialStat.ino) {
			return { ok: false, kind: "changed", message: "file identity changed between lstat and open" };
		}
		const openCap = Math.min(maxFileBytes, Math.max(0, budget.remaining));
		if (before.size > BigInt(openCap)) {
			return { ok: false, kind: "too-large", message: `file exceeds ${openCap}-byte read budget` };
		}

		// Reserve aggregate byte budget BEFORE allocating or reading any bytes.
		const size = Number(before.size);
		budget.remaining -= size;

		const out = retainBytes ? Buffer.allocUnsafe(size) : undefined;
		const streamHash = retainBytes ? undefined : createHash("sha256");
		let offset = 0;
		while (offset < size) {
			const toRead = Math.min(sharedBuffer.length, size - offset);
			const count = readSync(fd, sharedBuffer, 0, toRead, null);
			if (count === 0) return { ok: false, kind: "changed", message: "file shrank during read" };
			if (out) sharedBuffer.copy(out, offset, 0, count);
			else streamHash?.update(sharedBuffer.subarray(0, count));
			offset += count;
		}
		if (readSync(fd, sharedBuffer, 0, 1, null) > 0) {
			return { ok: false, kind: "changed", message: "file grew during read" };
		}

		const after = fstatSync(fd, { bigint: true });
		const afterAncestors = verifyAncestors(root, relPath);
		const pathAfter = lstatSync(absPath, { bigint: true });
		const contained = verifyContainedPath(root, absPath);
		if (afterAncestors === "symlink" || contained === "symlink" || pathAfter.isSymbolicLink()) {
			return { ok: false, kind: "symlink", message: "symlink appeared on path during read" };
		}
		if (
			afterAncestors !== "dir" ||
			contained !== "ok" ||
			!sameFileStat(before, after) ||
			!pathAfter.isFile() ||
			!sameFileStat(before, pathAfter)
		) {
			return { ok: false, kind: "changed", message: "file or ancestor changed during read" };
		}

		const sha256 = out ? sha256Hex(out) : (streamHash?.digest("hex") ?? sha256Hex(""));
		return out ? { ok: true, bytes: out, sha256, stat: before } : { ok: true, sha256, stat: before };
	} catch (error) {
		const code = errnoCode(error);
		if (code === "ELOOP") return { ok: false, kind: "symlink", message: "open refused symlink (ELOOP)" };
		if (isAbsentCode(code)) return { ok: false, kind: "changed", message: "file disappeared during read" };
		return { ok: false, kind: "error", message: `read failed (${code ?? "UNKNOWN"})` };
	} finally {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

function decodeStrictUtf8(bytes: Buffer): string | null {
	try {
		return UTF8_FATAL_DECODER.decode(bytes);
	} catch {
		return null;
	}
}

function truncateUtf8Body(body: string, maxBytes: number): { text: string; truncated: boolean } {
	if (Buffer.byteLength(body, "utf8") <= maxBytes) return { text: body, truncated: false };
	const buf = Buffer.allocUnsafe(maxBytes);
	const written = buf.write(body, 0, maxBytes, "utf8");
	return { text: buf.toString("utf8", 0, written), truncated: true };
}

function closeDirSafe(dir: Dir): void {
	try {
		dir.closeSync();
	} catch {
		// Best-effort cleanup.
	}
}

function inventoryWikiMarkdown(wikiDir: DirIdentity, sharedBuffer: Buffer): WikiInventoryResult {
	const issues: WikiIntegrityIssue[] = [];
	const discoveredPaths: string[] = [];
	let capped = false;
	let clean = true;
	let visitedDirs = 0;
	let visitedEntries = 0;

	let rootDir: Dir;
	try {
		rootDir = opendirSync(wikiDir.path);
	} catch (error) {
		issues.push({ code: "read_error", message: `cannot open .pancode/wiki (${errnoCode(error) ?? "UNKNOWN"})` });
		return { files: [], allPaths: [], capped: false, clean: false, issues };
	}
	if (verifyDirIdentity(wikiDir) !== "ok") {
		closeDirSafe(rootDir);
		issues.push({ code: "file_changed_during_read", path: ".pancode/wiki", message: ".pancode/wiki identity changed" });
		return { files: [], allPaths: [], capped: false, clean: false, issues };
	}

	const stack: Array<{ dir: Dir; prefix: string; depth: number }> = [{ dir: rootDir, prefix: "", depth: 0 }];
	visitedDirs = 1;

	try {
		while (stack.length > 0) {
			const frame = stack.at(-1);
			if (!frame) break;
			let entry: Dirent | null;
			try {
				entry = frame.dir.readSync();
			} catch (error) {
				clean = false;
				issues.push({
					code: "read_error",
					message: `failed to read wiki directory (${errnoCode(error) ?? "UNKNOWN"})`,
					...(frame.prefix ? { path: frame.prefix } : {}),
				});
				closeDirSafe(frame.dir);
				stack.pop();
				continue;
			}
			if (entry === null) {
				closeDirSafe(frame.dir);
				stack.pop();
				continue;
			}

			// Count every directory entry (including hidden entries) before filtering.
			visitedEntries += 1;
			if (visitedEntries > MAX_WIKI_ENTRIES) {
				capped = true;
				clean = false;
				issues.push({ code: "inventory_capped", message: `wiki directory walk exceeded ${MAX_WIKI_ENTRIES}-entry cap` });
				break;
			}
			if (entry.name.startsWith(".")) continue;

			const relPath = frame.prefix.length > 0 ? `${frame.prefix}/${entry.name}` : entry.name;
			const absPath = join(wikiDir.path, relPath);
			let stat: BigIntStats;
			try {
				stat = lstatSync(absPath, { bigint: true });
			} catch (error) {
				clean = false;
				issues.push({
					code: "read_error",
					path: relPath,
					message: `cannot stat wiki entry (${errnoCode(error) ?? "UNKNOWN"})`,
				});
				continue;
			}
			if (stat.isSymbolicLink()) {
				clean = false;
				issues.push({ code: "symlink_entry", path: relPath, message: "symlink inside .pancode/wiki is rejected" });
				continue;
			}
			if (stat.isDirectory()) {
				if (frame.depth + 1 > MAX_WIKI_DEPTH || visitedDirs >= MAX_WIKI_DIRS) {
					capped = true;
					clean = false;
					issues.push({
						code: "inventory_capped",
						path: relPath,
						message: `wiki directory walk exceeded depth (${MAX_WIKI_DEPTH}) or directory (${MAX_WIKI_DIRS}) cap`,
					});
					continue;
				}
				try {
					const child = opendirSync(absPath);
					const afterStat = lstatSync(absPath, { bigint: true });
					const contained = verifyContainedPath(wikiDir, absPath);
					if (
						afterStat.isSymbolicLink() ||
						contained !== "ok" ||
						!afterStat.isDirectory() ||
						afterStat.dev !== stat.dev ||
						afterStat.ino !== stat.ino
					) {
						closeDirSafe(child);
						clean = false;
						issues.push({
							code: afterStat.isSymbolicLink() || contained === "symlink" ? "symlink_entry" : "file_changed_during_read",
							path: relPath,
							message: "wiki subdirectory changed or became a symlink during open",
						});
						continue;
					}
					visitedDirs += 1;
					stack.push({ dir: child, prefix: relPath, depth: frame.depth + 1 });
				} catch (error) {
					clean = false;
					issues.push({
						code: "read_error",
						path: relPath,
						message: `cannot open wiki subdirectory (${errnoCode(error) ?? "UNKNOWN"})`,
					});
				}
				continue;
			}
			if (!entry.name.endsWith(".md")) continue;
			if (!stat.isFile()) {
				clean = false;
				issues.push({ code: "non_regular_file", path: relPath, message: "markdown entry is not a regular file" });
				continue;
			}
			if (discoveredPaths.length >= MAX_WIKI_FILES) {
				capped = true;
				clean = false;
				issues.push({
					code: "inventory_capped",
					path: relPath,
					message: `wiki markdown inventory exceeded ${MAX_WIKI_FILES}-file cap`,
				});
				break;
			}
			discoveredPaths.push(relPath);
		}
	} finally {
		for (const frame of stack) closeDirSafe(frame.dir);
	}

	// Exact sort order matching computeWikiContentHashOfDir in meta.ts.
	discoveredPaths.sort(compareLocale);

	const files: MarkdownFileEntry[] = [];
	const budget: ByteBudget = { remaining: MAX_WIKI_TOTAL_MD_BYTES };
	for (const relPath of discoveredPaths) {
		const read = readStrictRegularFile(wikiDir, relPath, MAX_WIKI_FILE_BYTES, budget, sharedBuffer, true);
		if (!read.ok || !read.bytes) {
			clean = false;
			const kind = read.ok ? "error" : read.kind;
			const message = read.ok ? "missing buffered bytes" : read.message;
			if (kind === "too-large") capped = true;
			issues.push({ code: readFailureToIssueCode(kind), path: relPath, message });
			continue;
		}
		const text = decodeStrictUtf8(read.bytes);
		if (text === null) {
			clean = false;
			issues.push({ code: "invalid_utf8", path: relPath, message: "markdown file contains invalid UTF-8 bytes" });
			continue;
		}
		files.push({ relPath, bytes: read.bytes, text, sha256: read.sha256, stat: read.stat });
	}

	return { files, allPaths: discoveredPaths, capped, clean, issues };
}

/** Exact reproduction of `computeWikiContentHashOfDir` from already-read single-snapshot bytes. */
function computePublicationHashFromFiles(files: readonly MarkdownFileEntry[]): string {
	const hash = createHash("sha256");
	for (const file of files) {
		hash.update(`${file.relPath}\0${file.text.length}\0`);
		hash.update(file.text);
		hash.update("\0");
	}
	return hash.digest("hex");
}

function isCanonicalWikiMdPath(value: unknown, allowQuickstart: boolean): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > MAX_PLAN_PATH_CHARS) return false;
	if (value.trim() !== value || !value.endsWith(".md") || value.includes("\\") || value.includes("\0")) return false;
	if (value.startsWith("/") || value.startsWith("./")) return false;
	const segments = value.split("/");
	if (segments.some((seg) => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith("."))) return false;
	if (isGeneratedWikiFile(value)) return allowQuickstart && value === WIKI_QUICKSTART;
	return true;
}

function isUniqueTrimmedStringArray(value: unknown, maxLen: number): value is string[] {
	if (!Array.isArray(value) || value.length > maxLen) return false;
	const seen = new Set<string>();
	for (const entry of value) {
		if (typeof entry !== "string" || entry.trim().length === 0 || entry.trim() !== entry || seen.has(entry)) {
			return false;
		}
		seen.add(entry);
	}
	return true;
}

function isNonNegativeSafeInt(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isValidSourceContentKey(key: string): boolean {
	if (key.length === 0 || key.includes("\0") || key.includes("\\") || key.startsWith("/")) return false;
	return !key.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

function isValidRawFailure(value: unknown): value is WikiPageFailure {
	if (!isRecord(value)) return false;
	if (value.phase !== "admission" && value.phase !== "writer" && value.phase !== "validation") return false;
	if (typeof value.detail !== "string" || value.detail.trim().length === 0 || value.detail.length > 500) return false;
	if (
		value.runId !== undefined &&
		(typeof value.runId !== "string" ||
			value.runId.trim().length === 0 ||
			value.runId.trim() !== value.runId ||
			value.runId.length > 120)
	) {
		return false;
	}
	return true;
}

function validateRawSourceContent(
	rawSources: unknown,
	issues: WikiIntegrityIssue[],
): {
	malformed: boolean;
	recordedSources: WikiSourceContent | null;
	uncapped: boolean;
	complete: boolean;
} {
	if (rawSources === undefined) {
		issues.push({
			code: "missing_source_evidence",
			path: "meta.json",
			message: "meta.plan.sourceContent is absent; source freshness cannot be verified",
		});
		return { malformed: false, recordedSources: null, uncapped: false, complete: false };
	}
	if (!isRecord(rawSources)) {
		issues.push({
			code: "malformed_meta",
			path: "meta.json",
			message: "meta.plan.sourceContent must be a path-to-sha256 object",
		});
		return { malformed: true, recordedSources: null, uncapped: false, complete: false };
	}
	const entries = Object.entries(rawSources);
	let anyNull = false;
	let anyInvalid = false;
	const parsed: WikiSourceContent = Object.create(null);
	for (const [path, hash] of entries) {
		if (!isValidSourceContentKey(path)) {
			anyInvalid = true;
			continue;
		}
		if (hash === null) {
			anyNull = true;
			parsed[path] = null;
			continue;
		}
		if (typeof hash === "string" && SHA256_HEX_RE.test(hash)) {
			parsed[path] = hash;
			continue;
		}
		anyInvalid = true;
	}
	if (anyInvalid) {
		issues.push({
			code: "malformed_meta",
			path: "meta.json",
			message: "meta.plan.sourceContent contains malformed entries",
		});
	}
	if (entries.length === 0) {
		issues.push({ code: "missing_source_evidence", path: "meta.json", message: "meta.plan.sourceContent is empty" });
	}
	if (entries.length > MAX_SOURCE_FILES) {
		issues.push({
			code: "capped_source_evidence",
			path: "meta.json",
			message: `meta.plan.sourceContent exceeded ${MAX_SOURCE_FILES}-file cap`,
		});
	}
	if (anyNull) {
		issues.push({
			code: "null_source_evidence",
			path: "meta.json",
			message: "meta.plan.sourceContent contains null (uncaptured) entries",
		});
	}
	const validNonEmpty = entries.length > 0 && !anyInvalid;
	const uncapped = validNonEmpty && entries.length <= MAX_SOURCE_FILES;
	return {
		malformed: anyInvalid,
		recordedSources: validNonEmpty ? parsed : null,
		uncapped,
		complete: uncapped && !anyNull,
	};
}

function validateRawPlan(
	rawPlan: unknown,
	issues: WikiIntegrityIssue[],
): {
	valid: boolean;
	plan: WikiPlan | null;
	recordedSources: WikiSourceContent | null;
	recordedSourcesUncapped: boolean;
	recordedSourcesComplete: boolean;
} {
	if (!isRecord(rawPlan)) {
		issues.push({ code: "malformed_meta", path: "meta.json", message: "meta.plan must be an object" });
		return {
			valid: false,
			plan: null,
			recordedSources: null,
			recordedSourcesUncapped: false,
			recordedSourcesComplete: false,
		};
	}
	let valid = true;
	const markLossy = (message: string): void => {
		valid = false;
		issues.push({ code: "lossy_plan_normalization", path: "meta.json", message });
	};

	if (rawPlan.version !== 1) markLossy("meta.plan.version must be 1");
	if (typeof rawPlan.overview !== "string" || rawPlan.overview.trim() !== rawPlan.overview) {
		markLossy("meta.plan.overview must be a trimmed string");
	}
	if (
		rawPlan.depth !== undefined &&
		rawPlan.depth !== "simple" &&
		rawPlan.depth !== "medium" &&
		rawPlan.depth !== "detailed"
	) {
		markLossy("meta.plan.depth is invalid");
	}
	if (rawPlan.requestedDepth !== undefined && !isWikiDepth(rawPlan.requestedDepth)) {
		markLossy("meta.plan.requestedDepth is invalid");
	}
	if (
		rawPlan.sourceTreeHash !== undefined &&
		(typeof rawPlan.sourceTreeHash !== "string" || !SHA256_HEX_RE.test(rawPlan.sourceTreeHash))
	) {
		markLossy("meta.plan.sourceTreeHash must be a sha256 hex string");
	}
	if (
		rawPlan.sourceGitHead !== undefined &&
		(typeof rawPlan.sourceGitHead !== "string" || !GIT_OID_RE.test(rawPlan.sourceGitHead))
	) {
		markLossy("meta.plan.sourceGitHead must be a git commit hex string");
	}

	const rawPages = rawPlan.pages;
	const seenPaths = new Set<string>();
	if (!Array.isArray(rawPages) || rawPages.length === 0) {
		markLossy("meta.plan.pages must be a non-empty array");
	} else {
		if (rawPages.length > MAX_PLAN_PAGES) markLossy(`meta.plan.pages exceeds MAX_PLAN_PAGES (${MAX_PLAN_PAGES})`);
		for (const [index, entry] of rawPages.entries()) {
			if (!isRecord(entry)) {
				markLossy(`meta.plan.pages[${index}] must be an object`);
				continue;
			}
			if (!isCanonicalWikiMdPath(entry.path, false)) {
				markLossy(`meta.plan.pages[${index}].path is non-canonical or invalid`);
			} else if (seenPaths.has(entry.path)) {
				markLossy(`meta.plan.pages[${index}].path duplicates "${entry.path}"`);
			} else {
				seenPaths.add(entry.path);
			}
			if (typeof entry.title !== "string" || entry.title.trim().length === 0 || entry.title.trim() !== entry.title) {
				markLossy(`meta.plan.pages[${index}].title is missing or non-canonical`);
			}
			if (
				typeof entry.intent !== "string" ||
				entry.intent.length > MAX_PLAN_INTENT_CHARS ||
				(entry.intent.length > 0 && entry.intent.trim() !== entry.intent)
			) {
				markLossy(`meta.plan.pages[${index}].intent is invalid or would truncate`);
			}
			if (!isUniqueTrimmedStringArray(entry.sources, 16)) {
				markLossy(`meta.plan.pages[${index}].sources is invalid, duplicated, or exceeds 16 entries`);
			}
			// Empty `dependencies: []` is emitted by generate.ts and explicitly allowed.
			if (entry.dependencies !== undefined && !isUniqueTrimmedStringArray(entry.dependencies, Number.POSITIVE_INFINITY)) {
				markLossy(`meta.plan.pages[${index}].dependencies is invalid or contains duplicates`);
			}
			if (entry.status !== "written" && entry.status !== "pending") {
				markLossy(`meta.plan.pages[${index}].status must be "written" or "pending"`);
			}
			if (!isNonNegativeSafeInt(entry.attempts)) {
				markLossy(`meta.plan.pages[${index}].attempts must be a non-negative safe integer`);
			}
			if (entry.lastFailure !== undefined && (entry.status === "written" || !isValidRawFailure(entry.lastFailure))) {
				markLossy(`meta.plan.pages[${index}].lastFailure is invalid or attached to a written page`);
			}
			if (entry.completedAfterCap !== undefined && (entry.completedAfterCap !== true || entry.status !== "written")) {
				markLossy(`meta.plan.pages[${index}].completedAfterCap is invalid`);
			}
		}
	}

	if (rawPlan.retiredPages !== undefined) {
		if (!Array.isArray(rawPlan.retiredPages) || rawPlan.retiredPages.length > MAX_PLAN_PAGES) {
			markLossy("meta.plan.retiredPages is invalid or exceeds page cap");
		} else {
			const seenRetired = new Set<string>();
			for (const entry of rawPlan.retiredPages) {
				if (!isCanonicalWikiMdPath(entry, false) || seenRetired.has(entry) || seenPaths.has(entry)) {
					markLossy("meta.plan.retiredPages contains invalid, duplicate, or active path");
					break;
				}
				seenRetired.add(entry);
			}
		}
	}

	const sourcesCheck = validateRawSourceContent(rawPlan.sourceContent, issues);
	if (sourcesCheck.malformed) valid = false;

	const sanitized = sanitizeWikiPlan(rawPlan, undefined, { trustStatus: true });
	if (sanitized === null) markLossy("meta.plan failed sanitization");
	else if (Array.isArray(rawPages) && sanitized.pages.length !== rawPages.length) {
		markLossy("meta.plan dropped pages during sanitization");
	}
	return {
		valid,
		plan: sanitized,
		recordedSources: sourcesCheck.recordedSources,
		recordedSourcesUncapped: sourcesCheck.uncapped,
		recordedSourcesComplete: sourcesCheck.complete,
	};
}

function emptyRawMeta(overrides?: Partial<ParsedRawMeta>): ParsedRawMeta {
	return {
		present: false,
		rawBytes: null,
		stat: null,
		metaValid: false,
		updatedAt: null,
		model: null,
		gitHead: null,
		contentHash: null,
		metaPagePaths: null,
		generation: null,
		plan: null,
		recordedSources: null,
		recordedSourcesUncapped: false,
		recordedSourcesComplete: false,
		issues: [],
		...overrides,
	};
}

function readAndValidateRawMeta(wikiDir: DirIdentity, sharedBuffer: Buffer): ParsedRawMeta {
	const budget: ByteBudget = { remaining: MAX_WIKI_META_BYTES };
	const read = readStrictRegularFile(wikiDir, "meta.json", MAX_WIKI_META_BYTES, budget, sharedBuffer, true);
	if (!read.ok || !read.bytes) {
		if (!read.ok && read.kind === "absent") return emptyRawMeta();
		const kind = read.ok ? "error" : read.kind;
		const message = read.ok ? "missing buffered bytes" : read.message;
		return emptyRawMeta({
			present: true,
			issues: [{ code: readFailureToIssueCode(kind), path: "meta.json", message }],
		});
	}

	const text = decodeStrictUtf8(read.bytes);
	if (text === null) {
		return emptyRawMeta({
			present: true,
			rawBytes: read.bytes,
			stat: read.stat,
			issues: [{ code: "invalid_utf8", path: "meta.json", message: "meta.json contains invalid UTF-8 bytes" }],
		});
	}

	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch {
		return emptyRawMeta({
			present: true,
			rawBytes: read.bytes,
			stat: read.stat,
			issues: [{ code: "malformed_meta", path: "meta.json", message: "meta.json is not valid JSON" }],
		});
	}
	if (!isRecord(raw)) {
		return emptyRawMeta({
			present: true,
			rawBytes: read.bytes,
			stat: read.stat,
			issues: [{ code: "malformed_meta", path: "meta.json", message: "meta.json root must be a JSON object" }],
		});
	}

	const issues: WikiIntegrityIssue[] = [];
	let metaValid = true;
	const failMeta = (message: string): void => {
		metaValid = false;
		issues.push({ code: "malformed_meta", path: "meta.json", message });
	};

	if (raw.version !== 1) failMeta("meta.version must be 1");
	const updatedAt = typeof raw.updatedAt === "string" && raw.updatedAt.trim().length > 0 ? raw.updatedAt : null;
	if (updatedAt === null) failMeta("meta.updatedAt must be a non-empty string");
	const model = typeof raw.model === "string" && raw.model.trim().length > 0 ? raw.model : null;
	if (model === null) failMeta("meta.model must be a non-empty string");

	let gitHead: string | null = null;
	if (raw.gitHead === null) gitHead = null;
	else if (typeof raw.gitHead === "string" && GIT_OID_RE.test(raw.gitHead)) gitHead = raw.gitHead;
	else failMeta("meta.gitHead must be null or a 40/64-char lowercase hex commit hash");

	if (
		raw.sourceTreeHash !== undefined &&
		(typeof raw.sourceTreeHash !== "string" || !SHA256_HEX_RE.test(raw.sourceTreeHash))
	) {
		failMeta("meta.sourceTreeHash must be a sha256 hex string when present");
	}
	const contentHash =
		typeof raw.contentHash === "string" && SHA256_HEX_RE.test(raw.contentHash) ? raw.contentHash : null;
	if (contentHash === null) failMeta("meta.contentHash must be a 64-char lowercase hex sha256");

	// Writer `meta.pages` includes `quickstart.md` and content pages, and excludes directory `index.md` files.
	let metaPagePaths: string[] | null = null;
	if (!Array.isArray(raw.pages)) {
		failMeta("meta.pages must be an array");
	} else {
		const seen = new Set<string>();
		const paths: string[] = [];
		for (const [index, entry] of raw.pages.entries()) {
			if (!isRecord(entry)) {
				failMeta(`meta.pages[${index}] must be an object`);
				continue;
			}
			if (!isCanonicalWikiMdPath(entry.path, true)) {
				failMeta(`meta.pages[${index}].path is invalid, non-canonical, or a directory index`);
			} else if (seen.has(entry.path)) {
				failMeta(`meta.pages[${index}].path duplicates "${entry.path}"`);
			} else {
				seen.add(entry.path);
				paths.push(entry.path);
			}
			if (typeof entry.title !== "string" || entry.title.trim().length === 0) {
				failMeta(`meta.pages[${index}].title must be a non-empty string`);
			}
			if (entry.summary !== undefined && typeof entry.summary !== "string") {
				failMeta(`meta.pages[${index}].summary must be a string when present`);
			}
		}
		metaPagePaths = paths;
	}

	let generation: { pagesPlanned: number; pagesWritten: number } | null = null;
	if (raw.generation !== undefined) {
		if (!isRecord(raw.generation)) {
			failMeta("meta.generation must be an object when present");
		} else {
			const g = raw.generation;
			if (
				!isWikiDepth(g.requestedDepth) ||
				!isWikiDepth(g.depth) ||
				g.depth === "auto" ||
				!isNonNegativeSafeInt(g.sourceFiles) ||
				!isNonNegativeSafeInt(g.sourceLines) ||
				!isNonNegativeSafeInt(g.pagesPlanned) ||
				!isNonNegativeSafeInt(g.pagesWritten) ||
				g.pagesWritten > g.pagesPlanned
			) {
				failMeta("meta.generation has invalid fields or pagesWritten > pagesPlanned");
			} else {
				generation = { pagesPlanned: g.pagesPlanned, pagesWritten: g.pagesWritten };
			}
		}
	}

	let plan: WikiPlan | null = null;
	let recordedSources: WikiSourceContent | null = null;
	let recordedSourcesUncapped = false;
	let recordedSourcesComplete = false;
	if (raw.plan !== undefined) {
		const checked = validateRawPlan(raw.plan, issues);
		if (!checked.valid) metaValid = false;
		plan = checked.plan;
		recordedSources = checked.recordedSources;
		recordedSourcesUncapped = checked.recordedSourcesUncapped;
		recordedSourcesComplete = checked.recordedSourcesComplete;
	} else {
		issues.push({
			code: "missing_source_evidence",
			path: "meta.json",
			message: "meta.plan is absent; per-page plan status and source hashes cannot be verified",
		});
	}

	return {
		present: true,
		rawBytes: read.bytes,
		stat: read.stat,
		metaValid,
		updatedAt,
		model,
		gitHead,
		contentHash,
		metaPagePaths,
		generation,
		plan,
		recordedSources,
		recordedSourcesUncapped,
		recordedSourcesComplete,
		issues,
	};
}

function observeGitState(workspaceReal: string, recordedHead: string | null): WikiGitState {
	let currentHead: string | null = null;
	try {
		const raw = gitExecFileSync(["rev-parse", "--verify", "HEAD"], {
			cwd: workspaceReal,
			env: withoutRepositoryEnv(),
			encoding: "utf8",
			timeout: GIT_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (GIT_OID_RE.test(raw)) currentHead = raw;
	} catch {
		currentHead = null;
	}
	if (recordedHead === null) {
		return {
			state: "unavailable",
			recordedHead: null,
			currentHead,
			reason: "recorded wiki gitHead is missing or invalid",
		};
	}
	if (currentHead === null) {
		return { state: "unavailable", recordedHead, currentHead: null, reason: "current git HEAD is unavailable" };
	}
	return currentHead === recordedHead
		? { state: "same", recordedHead, currentHead }
		: { state: "advanced", recordedHead, currentHead };
}

function normalizeClaimPath(raw: string): string | null {
	if (raw.length === 0 || raw.includes("\0") || /[*?{}<>[\]]/u.test(raw)) return null;
	let normalized = raw.replace(/\\/gu, "/").trim();
	if (normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized)) return null;
	while (normalized.startsWith("./")) normalized = normalized.slice(2);
	normalized = normalized.replace(/\/+$/u, "");
	if (normalized.length === 0) return null;
	if (normalized.split("/").some((seg) => seg.length === 0 || seg === "." || seg === "..")) return null;
	return normalized;
}

function isPancodeInternalPath(path: string): boolean {
	return path === ".pancode" || path.startsWith(".pancode/");
}

function sourceExtensionCandidates(path: string): string[] {
	if (path.endsWith(".js")) return [path, `${path.slice(0, -3)}.ts`, `${path.slice(0, -3)}.tsx`];
	if (path.endsWith(".mjs")) return [path, `${path.slice(0, -4)}.mts`];
	if (path.endsWith(".cjs")) return [path, `${path.slice(0, -4)}.cts`];
	return [path];
}

function lowerBoundPrefix(sorted: readonly string[], prefix: string): number {
	let low = 0;
	let high = sorted.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if ((sorted[mid] ?? "") < prefix) low = mid + 1;
		else high = mid;
	}
	return low;
}

function hasDirectoryChildren(allPaths: readonly string[], dirClaim: string): boolean {
	const prefix = `${dirClaim}/`;
	return (allPaths[lowerBoundPrefix(allPaths, prefix)] ?? "").startsWith(prefix);
}

function directoryChildren(allPaths: readonly string[], dirClaim: string): string[] {
	const prefix = `${dirClaim}/`;
	const children: string[] = [];
	for (let index = lowerBoundPrefix(allPaths, prefix); index < allPaths.length; index += 1) {
		const candidate = allPaths[index] ?? "";
		if (!candidate.startsWith(prefix)) break;
		children.push(candidate);
	}
	return children;
}

const GIT_STAGED_ENTRY_RE = /^(\d{6}) [0-9a-f]+ \d\t/u;

function normalizeWorkspaceRelPath(raw: string): string | null {
	const normalized = raw.replace(/\\/gu, "/").replace(/^\.\//u, "");
	if (normalized.length === 0 || normalized.includes("\0") || normalized.startsWith("/")) return null;
	if (/^[A-Za-z]:\//u.test(normalized)) return null;
	const segments = normalized.split("/");
	if (segments.some((segment) => segment.length === 0 || segment === "." || segment === "..")) return null;
	return segments.join("/");
}

/**
 * Run `git ls-files` directly so fallback filesystem enumeration is never
 * mistaken for an authoritative Git listing.
 */
function enumerateGitVisibleFiles(workspaceReal: string): string[] | null {
	let output: Buffer;
	try {
		output = gitExecFileSync(
			[
				"--literal-pathspecs",
				"ls-files",
				"-z",
				"-t",
				"--stage",
				"--cached",
				"--deleted",
				"--others",
				"--exclude-standard",
			],
			{
				cwd: workspaceReal,
				env: withoutRepositoryEnv(),
				maxBuffer: MAX_SOURCE_BYTES,
				timeout: GIT_TIMEOUT_MS,
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
	} catch {
		return null;
	}

	const paths: string[] = [];
	const indexedFiles = new Set<string>();
	const deleted = new Set<string>();
	for (const tagged of output.toString("utf8").split("\0")) {
		if (tagged.length < 3) continue;
		const tag = tagged[0];
		const record = tagged.slice(2);
		const staged = GIT_STAGED_ENTRY_RE.exec(record);
		if (!staged) {
			paths.push(record);
			continue;
		}
		const path = record.slice(staged[0].length);
		if (tag === "R") {
			deleted.add(path);
			continue;
		}
		paths.push(path);
		if (tag === "H" && (staged[1] === "100644" || staged[1] === "100755")) indexedFiles.add(path);
	}
	for (const path of deleted) indexedFiles.delete(path);

	const visible = new Set<string>();
	for (const rawPath of paths) {
		const normalized = normalizeWorkspaceRelPath(rawPath);
		if (normalized === null) continue;
		if (normalized.split("/").some((segment) => WORKSPACE_EXCLUDED_DIRS.has(segment))) continue;
		if (indexedFiles.has(rawPath)) {
			visible.add(normalized);
			continue;
		}
		try {
			if (lstatSync(join(workspaceReal, normalized)).isFile()) visible.add(normalized);
		} catch {
			// Disappeared or unreadable untracked entry is omitted from listing.
		}
	}
	return [...visible].sort(compareLex);
}

function buildSourceLookupIndex(paths: Iterable<string>): SourceLookupIndex {
	const allSet = new Set<string>(paths);
	const allPaths = [...allSet].sort(compareLex);
	const byBasename = new Map<string, string[]>();
	for (const path of allPaths) {
		const name = basename(path);
		const bucket = byBasename.get(name) ?? [];
		bucket.push(path);
		byBasename.set(name, bucket);
	}
	return { allPaths, allPathSet: allSet, byBasename };
}

type ClaimResolution = { kind: "resolved"; path: string } | { kind: "ambiguous" } | { kind: "missing" };

function matchInLookup(normalized: string, lookup: SourceLookupIndex): ClaimResolution {
	const candidates = sourceExtensionCandidates(normalized);
	const direct = candidates[0] ?? normalized;
	if (lookup.allPathSet.has(direct) || hasDirectoryChildren(lookup.allPaths, direct)) {
		return { kind: "resolved", path: direct };
	}
	const aliasMatches = candidates
		.slice(1)
		.filter((candidate) => lookup.allPathSet.has(candidate) || hasDirectoryChildren(lookup.allPaths, candidate));
	if (aliasMatches.length === 1 && aliasMatches[0]) return { kind: "resolved", path: aliasMatches[0] };
	if (aliasMatches.length > 1) return { kind: "ambiguous" };
	return { kind: "missing" };
}

function resolveBodyClaim(
	normalized: string,
	lookup: SourceLookupIndex,
	declaredByBasename: ReadonlyMap<string, Set<string>>,
): ClaimResolution {
	const direct = matchInLookup(normalized, lookup);
	if (direct.kind !== "missing") return direct;

	const candidates = sourceExtensionCandidates(normalized);
	if (!normalized.includes("/")) {
		const declaredHits = new Set<string>();
		for (const candidate of candidates) {
			for (const hit of declaredByBasename.get(candidate) ?? []) declaredHits.add(hit);
		}
		if (declaredHits.size === 1) {
			const only = [...declaredHits][0];
			if (only) return { kind: "resolved", path: only };
		}
		if (declaredHits.size > 1) return { kind: "ambiguous" };

		const repoHits = new Set<string>();
		for (const candidate of candidates) {
			for (const hit of lookup.byBasename.get(candidate) ?? []) repoHits.add(hit);
		}
		if (repoHits.size === 1) {
			const only = [...repoHits][0];
			if (only) return { kind: "resolved", path: only };
		}
		return repoHits.size > 1 ? { kind: "ambiguous" } : { kind: "missing" };
	}

	const suffixMatches = lookup.allPaths.filter((path) =>
		candidates.some((candidate) => path === candidate || path.endsWith(`/${candidate}`)),
	);
	if (suffixMatches.length === 1 && suffixMatches[0]) return { kind: "resolved", path: suffixMatches[0] };
	return suffixMatches.length > 1 ? { kind: "ambiguous" } : { kind: "missing" };
}

function extractBodyCitations(body: string): {
	fileParts: string[];
	unsupported: string[];
	capped: boolean;
} {
	const inspection = inspectWikiMarkdown(body);
	const fileParts: string[] = [];
	const unsupported: string[] = [];
	const seen = new Set<string>();
	let capped = false;

	for (const token of inspection.citations) {
		const cited = token.text;
		if (/\s/u.test(cited) || URL_SCHEME_RE.test(cited)) continue;
		const pathLike = cited.includes("/") && /\.[\w-]+(?=[:#]|$)/u.test(cited);
		if (!pathLike && !ROOT_SOURCE_FILE_RE.test(cited) && !CONVENTIONAL_FILE_RE.test(cited)) continue;
		if (seen.has(cited)) continue;
		seen.add(cited);
		if (seen.size > MAX_PAGE_CITATIONS) {
			capped = true;
			break;
		}
		const match = CITATION_RE.exec(cited);
		const filePart = match?.[1];
		if (!match || !filePart) {
			unsupported.push(cited);
			continue;
		}
		const startText = match[2] ?? match[4];
		if (startText !== undefined) {
			const start = Number(startText);
			const end = Number(match[3] ?? match[5] ?? startText);
			if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
				unsupported.push(cited);
				continue;
			}
		}
		fileParts.push(filePart);
	}
	return { fileParts, unsupported, capped };
}

function hasInvalidFrontmatter(content: string): boolean {
	const { block } = stripFrontmatter(content);
	if (block === null) return /^---\r?\n/u.test(content);
	try {
		const fields: unknown = parseYaml(`\n${block}`, { schema: "core", uniqueKeys: true });
		if (!isRecord(fields)) return true;
		for (const field of ["sources", "tests"] as const) {
			const value = fields[field];
			if (
				value !== undefined &&
				(!Array.isArray(value) || value.some((item) => typeof item !== "string" || item.trim().length === 0))
			) {
				return true;
			}
		}
		return false;
	} catch {
		return true;
	}
}

function createCurrentSourceObserver(workspace: DirIdentity, sharedBuffer: Buffer): CurrentSourceObserver {
	const observations = new Map<string, CurrentFileObservation>();
	const budget: ByteBudget = { remaining: MAX_SOURCE_BYTES };
	let sawCap = false;
	let sawNull = false;

	return {
		observations,
		get sawCap() {
			return sawCap;
		},
		get sawNull() {
			return sawNull;
		},
		observe(relPath: string): CurrentFileObservation {
			const cached = observations.get(relPath);
			if (cached !== undefined) return cached;
			const read = readStrictRegularFile(workspace, relPath, MAX_SOURCE_BYTES, budget, sharedBuffer, false);
			let result: CurrentFileObservation;
			if (read.ok) {
				result = { kind: "hashed", sha256: read.sha256 };
			} else if (read.kind === "absent") {
				result = { kind: "absent" };
			} else if (read.kind === "too-large") {
				sawCap = true;
				sawNull = true;
				result = { kind: "unknown", reason: read.message };
			} else {
				sawNull = true;
				result = { kind: "unknown", reason: read.message };
			}
			observations.set(relPath, result);
			return result;
		},
	};
}

function worstStatus(statuses: readonly WikiReadPageStatus[]): WikiReadPageStatus {
	let worst: WikiReadPageStatus = "verified";
	for (const status of statuses) {
		if (STATUS_SEVERITY[status] > STATUS_SEVERITY[worst]) worst = status;
	}
	return worst;
}

function computeCompleteness(
	meta: ParsedRawMeta,
	contentPathsOnDisk: ReadonlySet<string>,
	inventoryCapped: boolean,
): WikiSnapshotCompleteness {
	if (!meta.metaValid || inventoryCapped) {
		return {
			state: "unknown",
			pagesPlanned: meta.plan?.pages.length ?? meta.generation?.pagesPlanned ?? 0,
			pagesWritten: meta.generation?.pagesWritten ?? 0,
			pagesPending: 0,
			pendingPaths: [],
			missingWrittenPaths: [],
			unplannedPaths: [],
		};
	}
	if (meta.plan) {
		const plannedSet = new Set<string>();
		const pendingPaths: string[] = [];
		const missingWrittenPaths: string[] = [];
		let writtenCount = 0;
		for (const page of meta.plan.pages) {
			plannedSet.add(page.path);
			if (page.status !== "written") pendingPaths.push(page.path);
			else if (!contentPathsOnDisk.has(page.path)) missingWrittenPaths.push(page.path);
			else writtenCount += 1;
		}
		const unplannedPaths = [...contentPathsOnDisk].filter((path) => !plannedSet.has(path)).sort(compareLex);
		const pagesPlanned = meta.plan.pages.length;
		const complete =
			pagesPlanned > 0 &&
			pendingPaths.length === 0 &&
			missingWrittenPaths.length === 0 &&
			(meta.generation === null || meta.generation.pagesWritten >= meta.generation.pagesPlanned);
		return {
			state: complete ? "complete" : "incomplete",
			pagesPlanned,
			pagesWritten: writtenCount,
			pagesPending: pendingPaths.length,
			pendingPaths: pendingPaths.sort(compareLex),
			missingWrittenPaths: missingWrittenPaths.sort(compareLex),
			unplannedPaths,
		};
	}
	if (meta.generation) {
		const pagesPending = Math.max(0, meta.generation.pagesPlanned - meta.generation.pagesWritten);
		return {
			state: pagesPending === 0 && meta.generation.pagesPlanned > 0 ? "complete" : "incomplete",
			pagesPlanned: meta.generation.pagesPlanned,
			pagesWritten: meta.generation.pagesWritten,
			pagesPending,
			pendingPaths: [],
			missingWrittenPaths: [],
			unplannedPaths: [],
		};
	}
	return {
		state: "unknown",
		pagesPlanned: 0,
		pagesWritten: contentPathsOnDisk.size,
		pagesPending: 0,
		pendingPaths: [],
		missingWrittenPaths: [],
		unplannedPaths: [],
	};
}

function classifyIntegrityState(
	publication: WikiPublicationState,
	metaValid: boolean,
	contentHashMatches: boolean | null,
	inventoryCapped: boolean,
	issues: readonly WikiIntegrityIssue[],
): WikiIntegrity["state"] {
	if (publication === "absent") return "ok";
	if (
		publication === "invalid" ||
		publication === "unindexed" ||
		!metaValid ||
		issues.some((issue) => INVALID_ISSUE_CODES.has(issue.code))
	) {
		return "invalid";
	}
	return contentHashMatches !== true || inventoryCapped || issues.length > 0 ? "degraded" : "ok";
}

function computeSnapshotIdentity(input: {
	publication: WikiPublicationState;
	metaRawBytes: Buffer | null;
	metaPresent: boolean;
	markdownFiles: readonly MarkdownFileEntry[];
	inventoryCapped: boolean;
	inventoryClean: boolean;
	git: WikiGitState;
	enumComplete: boolean;
	enumeratedFiles: readonly string[];
	observations: ReadonlyMap<string, CurrentFileObservation>;
	recordedSourcesComplete: boolean;
	issues: readonly WikiIntegrityIssue[];
}): string {
	const hash = createHash("sha256");
	const feed = (value: string | Buffer): void => {
		const bytes = typeof value === "string" ? Buffer.from(value, "utf8") : value;
		hash.update(`${bytes.byteLength}:`);
		hash.update(bytes);
		hash.update("\0");
	};

	feed("pancode-wiki-snapshot-v1");
	feed(input.publication);
	feed(input.metaPresent ? "meta:present" : "meta:absent");
	if (input.metaRawBytes) feed(input.metaRawBytes);
	feed(`inv:${input.inventoryCapped ? "1" : "0"}:${input.inventoryClean ? "1" : "0"}:${input.markdownFiles.length}`);
	for (const file of input.markdownFiles) {
		feed(file.relPath);
		feed(file.bytes);
	}
	feed("git");
	feed(input.git.state);
	feed(input.git.recordedHead ?? "");
	feed(input.git.currentHead ?? "");
	feed(input.git.reason ?? "");
	feed(
		`enum:${input.enumComplete ? "1" : "0"}:${input.recordedSourcesComplete ? "1" : "0"}:${input.enumeratedFiles.length}`,
	);
	for (const path of input.enumeratedFiles) feed(path);

	const obsKeys = [...input.observations.keys()].sort(compareLex);
	feed(`obs:${obsKeys.length}`);
	for (const key of obsKeys) {
		const obs = input.observations.get(key);
		if (!obs) continue;
		feed(key);
		feed(obs.kind);
		if (obs.kind === "hashed") feed(obs.sha256);
		else if (obs.kind === "unknown") feed(obs.reason);
	}

	feed(`issues:${input.issues.length}`);
	for (const issue of input.issues) {
		feed(issue.code);
		feed(issue.path ?? "");
		feed(issue.message);
	}
	return hash.digest("hex");
}

function buildAbsentOrInvalidSnapshot(
	publication: "absent" | "invalid",
	git: WikiGitState,
	issues: WikiIntegrityIssue[],
): WikiSnapshot {
	const sortedIssues = sortIntegrityIssues(issues);
	return {
		identity: computeSnapshotIdentity({
			publication,
			metaRawBytes: null,
			metaPresent: false,
			markdownFiles: [],
			inventoryCapped: false,
			inventoryClean: publication === "absent",
			git,
			enumComplete: false,
			enumeratedFiles: [],
			observations: new Map(),
			recordedSourcesComplete: false,
			issues: sortedIssues,
		}),
		publication,
		updatedAt: null,
		model: null,
		integrity: {
			state: publication === "absent" ? "ok" : "invalid",
			contentHashMatches: null,
			recordedContentHash: null,
			computedContentHash: null,
			metaValid: false,
			inventoryCapped: false,
			issues: sortedIssues,
		},
		git,
		completeness: {
			state: "unknown",
			pagesPlanned: 0,
			pagesWritten: 0,
			pagesPending: 0,
			pendingPaths: [],
			missingWrittenPaths: [],
			unplannedPaths: [],
		},
		pages: [],
		pagesTruncated: false,
	};
}

interface WikiRoots {
	workspace: DirIdentity;
	pancode: DirIdentity;
	wiki: DirIdentity;
}

function inspectWikiRoots(
	workspace: DirIdentity,
): { kind: "present"; roots: WikiRoots } | { kind: "absent" } | { kind: "invalid"; issue: WikiIntegrityIssue } {
	const inspectDir = (
		absPath: string,
		label: string,
	): { kind: "dir"; id: DirIdentity } | { kind: "absent" } | { kind: "invalid"; issue: WikiIntegrityIssue } => {
		try {
			const stat = lstatSync(absPath, { bigint: true });
			if (stat.isSymbolicLink()) {
				return { kind: "invalid", issue: { code: "symlink_ancestor", path: label, message: `${label} is a symlink` } };
			}
			if (!stat.isDirectory()) {
				return {
					kind: "invalid",
					issue: { code: "non_regular_file", path: label, message: `${label} is not a directory` },
				};
			}
			return { kind: "dir", id: { path: absPath, dev: stat.dev, ino: stat.ino } };
		} catch (error) {
			if (isAbsentCode(errnoCode(error))) return { kind: "absent" };
			return {
				kind: "invalid",
				issue: { code: "read_error", path: label, message: `cannot stat ${label} (${errnoCode(error) ?? "UNKNOWN"})` },
			};
		}
	};

	const pancode = inspectDir(join(workspace.path, ".pancode"), ".pancode");
	if (pancode.kind !== "dir") return pancode;
	const wiki = inspectDir(join(pancode.id.path, "wiki"), ".pancode/wiki");
	if (wiki.kind !== "dir") return wiki;

	const contained = verifyContainedPath(workspace, wiki.id.path);
	if (contained !== "ok") {
		return {
			kind: "invalid",
			issue: {
				code: contained === "symlink" ? "symlink_ancestor" : "read_error",
				path: ".pancode/wiki",
				message: ".pancode/wiki escapes or cannot resolve inside workspace root",
			},
		};
	}
	return { kind: "present", roots: { workspace, pancode: pancode.id, wiki: wiki.id } };
}

function evaluateContentPage(input: {
	file: MarkdownFileEntry;
	planPage: WikiPlanPage | undefined;
	metaValid: boolean;
	recordedSources: WikiSourceContent | null;
	recordedSourcesUncapped: boolean;
	recordedLookup: SourceLookupIndex;
	currentLookup: SourceLookupIndex;
	observer: CurrentSourceObserver;
	snapshotCanVerify: boolean;
	snapshotBlockers: readonly string[];
	enumComplete: boolean;
	gitState: WikiGitState["state"];
}): WikiSnapshotPage {
	const { file, planPage, recordedSources, recordedLookup, currentLookup, observer } = input;
	// Parse without sourceRoot so raw frontmatter sources/tests claims are preserved before pruning.
	const parsed = readWikiPage({ pagePath: file.relPath, content: file.text });
	const rawSources = parsed.metadata.sources;
	const rawTests = parsed.metadata.tests;
	const frontmatterInvalid = hasInvalidFrontmatter(file.text);
	const bodyCitations = extractBodyCitations(parsed.body);

	const canonicalClaims = new Set<string>();
	const unsupportedClaims: string[] = [...bodyCitations.unsupported];
	const unknownSet = new Set<string>();
	const recordedDeclaredByBasename = new Map<string, Set<string>>();
	const currentDeclaredByBasename = new Map<string, Set<string>>();
	const recordDeclared = (map: Map<string, Set<string>>, canonical: string, rawNormalized: string): void => {
		for (const name of [basename(rawNormalized), basename(canonical)]) {
			const bucket = map.get(name) ?? new Set<string>();
			bucket.add(canonical);
			map.set(name, bucket);
		}
	};

	const explicitClaims = [...(planPage?.sources ?? []), ...(planPage?.dependencies ?? []), ...rawSources, ...rawTests];
	for (const raw of explicitClaims) {
		if (/[:#]/u.test(raw)) {
			unsupportedClaims.push(raw);
			continue;
		}
		const normalized = normalizeClaimPath(raw);
		if (normalized === null) {
			unsupportedClaims.push(raw);
			continue;
		}
		if (isPancodeInternalPath(normalized)) continue;
		const recordedResolved = matchInLookup(normalized, recordedLookup);
		const currentResolved = matchInLookup(normalized, currentLookup);
		if (recordedResolved.kind === "resolved") {
			canonicalClaims.add(recordedResolved.path);
			recordDeclared(recordedDeclaredByBasename, recordedResolved.path, normalized);
		}
		if (currentResolved.kind === "resolved") {
			canonicalClaims.add(currentResolved.path);
			recordDeclared(currentDeclaredByBasename, currentResolved.path, normalized);
		}
		if (
			recordedResolved.kind === "ambiguous" ||
			currentResolved.kind === "ambiguous" ||
			(recordedResolved.kind === "resolved" &&
				currentResolved.kind === "resolved" &&
				recordedResolved.path !== currentResolved.path)
		) {
			unknownSet.add(normalized);
		} else if (recordedResolved.kind === "missing" && currentResolved.kind === "missing") {
			canonicalClaims.add(normalized);
			recordDeclared(recordedDeclaredByBasename, normalized, normalized);
			recordDeclared(currentDeclaredByBasename, normalized, normalized);
		}
	}

	for (const filePart of bodyCitations.fileParts) {
		const normalized = normalizeClaimPath(filePart);
		if (normalized === null) {
			unsupportedClaims.push(filePart);
			continue;
		}
		if (isPancodeInternalPath(normalized)) continue;
		const recordedResolved = resolveBodyClaim(normalized, recordedLookup, recordedDeclaredByBasename);
		const currentResolved = resolveBodyClaim(normalized, currentLookup, currentDeclaredByBasename);
		if (recordedResolved.kind === "resolved") canonicalClaims.add(recordedResolved.path);
		if (currentResolved.kind === "resolved") canonicalClaims.add(currentResolved.path);
		if (
			recordedResolved.kind === "ambiguous" ||
			currentResolved.kind === "ambiguous" ||
			(recordedResolved.kind === "missing" && currentResolved.kind === "missing") ||
			(recordedResolved.kind === "resolved" &&
				currentResolved.kind === "resolved" &&
				recordedResolved.path !== currentResolved.path)
		) {
			unknownSet.add(normalized);
		}
	}

	const targetFiles = new Set<string>();
	const directoryClaimFiles = new Set<string>();
	let depsCapped = bodyCitations.capped;
	for (const claim of [...canonicalClaims].sort(compareLex)) {
		const isFile = recordedLookup.allPathSet.has(claim) || currentLookup.allPathSet.has(claim);
		const recordedHasDir = hasDirectoryChildren(recordedLookup.allPaths, claim);
		const currentHasDir = hasDirectoryChildren(currentLookup.allPaths, claim);
		const hasDir = recordedHasDir || currentHasDir;
		if (isFile || !hasDir) {
			if (targetFiles.size >= MAX_PAGE_DEPENDENCIES) {
				depsCapped = true;
				break;
			}
			targetFiles.add(claim);
		}
		if (hasDir) {
			const children = new Set<string>();
			if (recordedHasDir) {
				for (const child of directoryChildren(recordedLookup.allPaths, claim)) children.add(child);
			}
			if (currentHasDir) {
				for (const child of directoryChildren(currentLookup.allPaths, claim)) children.add(child);
			}
			for (const child of [...children].sort(compareLex)) {
				if (targetFiles.size >= MAX_PAGE_DEPENDENCIES) {
					depsCapped = true;
					break;
				}
				targetFiles.add(child);
				directoryClaimFiles.add(child);
			}
		}
	}

	const dependencies = [...targetFiles].sort(compareLex);
	const planValidatedDeps = new Set<string>();
	for (const rawDep of planPage?.dependencies ?? []) {
		const normalized = normalizeClaimPath(rawDep);
		if (normalized === null || isPancodeInternalPath(normalized)) continue;
		const recordedResolved = matchInLookup(normalized, recordedLookup);
		const currentResolved = matchInLookup(normalized, currentLookup);
		if (recordedResolved.kind === "resolved") planValidatedDeps.add(recordedResolved.path);
		if (currentResolved.kind === "resolved") planValidatedDeps.add(currentResolved.path);
		if (recordedResolved.kind === "missing" && currentResolved.kind === "missing") {
			planValidatedDeps.add(normalized);
		}
	}

	const changedDependencies: WikiDependencyChange[] = [];
	let changedDependenciesTruncated = false;
	const pushChange = (change: WikiDependencyChange): void => {
		if (changedDependencies.length >= MAX_CHANGED_DEPS_PER_PAGE) {
			changedDependenciesTruncated = true;
			return;
		}
		changedDependencies.push(change);
	};

	for (const dep of dependencies) {
		const hasRecordedEntry = recordedSources !== null && Object.hasOwn(recordedSources, dep);
		const recordedHash = hasRecordedEntry ? (recordedSources[dep] ?? null) : null;
		const current = observer.observe(dep);

		if (recordedHash !== null) {
			if (current.kind === "hashed") {
				if (current.sha256 !== recordedHash) {
					pushChange({ path: dep, kind: "modified", recordedHash, currentHash: current.sha256, provenAbsent: false });
				}
			} else if (current.kind === "absent") {
				pushChange({ path: dep, kind: "deleted", recordedHash, currentHash: null, provenAbsent: true });
			} else {
				unknownSet.add(dep);
			}
			continue;
		}

		if (current.kind === "absent") {
			if (input.metaValid && planValidatedDeps.has(dep)) {
				pushChange({ path: dep, kind: "deleted", recordedHash: null, currentHash: null, provenAbsent: true });
			} else {
				unknownSet.add(dep);
			}
			continue;
		}

		if (
			current.kind === "hashed" &&
			directoryClaimFiles.has(dep) &&
			!hasRecordedEntry &&
			input.metaValid &&
			input.recordedSourcesUncapped &&
			input.enumComplete &&
			input.gitState !== "unavailable"
		) {
			pushChange({ path: dep, kind: "added", recordedHash: null, currentHash: current.sha256, provenAbsent: false });
			continue;
		}

		unknownSet.add(dep);
	}

	const unknownDependencies = [...unknownSet].sort(compareLex);
	const reasons: string[] = [];
	if (changedDependencies.length > 0) {
		reasons.push(
			`${changedDependencies.length}${changedDependenciesTruncated ? "+" : ""} tracked source dependenc${changedDependencies.length === 1 ? "y" : "ies"} changed since publication`,
		);
	}
	if (planPage && planPage.status !== "written") reasons.push("page is marked pending in wiki plan");
	if (planPage === undefined) reasons.push("page is absent from wiki plan");
	if (frontmatterInvalid) reasons.push("page YAML frontmatter is malformed or unclosed");
	if (depsCapped) reasons.push(`tracked citations or dependencies exceeded safety cap`);
	if (unsupportedClaims.length > 0) {
		reasons.push(`${unsupportedClaims.length} claimed source/citation path(s) could not be normalized or parsed`);
	}
	if (dependencies.length === 0) reasons.push("page declares no verifiable source dependencies");
	if (unknownDependencies.length > 0) {
		reasons.push(
			`${unknownDependencies.length} dependenc${unknownDependencies.length === 1 ? "y has" : "ies have"} missing, ambiguous, omitted, or unavailable evidence`,
		);
	}
	for (const blocker of input.snapshotBlockers) {
		if (!reasons.includes(blocker)) reasons.push(blocker);
	}

	let status: WikiReadPageStatus;
	if (changedDependencies.length > 0) status = "changed";
	else if (planPage && planPage.status !== "written") status = "pending";
	else if (
		input.snapshotCanVerify &&
		planPage?.status === "written" &&
		dependencies.length > 0 &&
		unknownDependencies.length === 0 &&
		unsupportedClaims.length === 0 &&
		!frontmatterInvalid &&
		!depsCapped
	) {
		status = "verified";
	} else {
		status = "unknown";
	}

	const { text: boundedBody, truncated: bodyTruncated } = truncateUtf8Body(parsed.body, MAX_PAGE_BODY_BYTES);
	return {
		id: wikiPageId(file.relPath),
		path: file.relPath,
		title: parsed.metadata.title,
		summary: parsed.metadata.summary,
		generated: false,
		body: boundedBody,
		bodyTruncated,
		sha256: file.sha256,
		sources: rawSources,
		tests: rawTests,
		dependencies,
		status,
		reasons,
		changedDependencies,
		changedDependenciesTruncated,
		unknownDependencies,
		...(planPage?.status !== "written" && planPage?.lastFailure ? { lastFailure: planPage.lastFailure } : {}),
	};
}

function evaluateGeneratedNavPage(input: {
	file: MarkdownFileEntry;
	contentPages: readonly WikiSnapshotPage[];
	planPages: readonly WikiPlanPage[];
	snapshotCanVerify: boolean;
	snapshotBlockers: readonly string[];
}): WikiSnapshotPage {
	const { file, contentPages, planPages } = input;
	const parsed = readWikiPage({ pagePath: file.relPath, content: file.text });
	const scopeDir = file.relPath === WIKI_QUICKSTART || file.relPath === WIKI_INDEX ? "." : posix.dirname(file.relPath);
	const inScope = (relPath: string): boolean => scopeDir === "." || relPath.startsWith(`${scopeDir}/`);

	const coveredContent = contentPages.filter((page) => inScope(page.path));
	const coveredSet = new Set(coveredContent.map((page) => page.path));
	const coveredStatuses: WikiReadPageStatus[] = coveredContent.map((page) => page.status);

	let missingWrittenCount = 0;
	let unwrittenPendingCount = 0;
	for (const planned of planPages) {
		if (!inScope(planned.path) || coveredSet.has(planned.path)) continue;
		if (planned.status !== "written") {
			unwrittenPendingCount += 1;
			coveredStatuses.push("pending");
		} else {
			missingWrittenCount += 1;
			coveredStatuses.push("unknown");
		}
	}

	const mergedChanged = new Map<string, WikiDependencyChange>();
	let changedDependenciesTruncated = false;
	const mergedUnknown = new Set<string>();
	for (const child of coveredContent) {
		if (child.changedDependenciesTruncated) changedDependenciesTruncated = true;
		for (const dep of child.changedDependencies) {
			if (mergedChanged.has(dep.path)) continue;
			if (mergedChanged.size >= MAX_CHANGED_DEPS_PER_PAGE) changedDependenciesTruncated = true;
			else mergedChanged.set(dep.path, dep);
		}
		for (const dep of child.unknownDependencies) mergedUnknown.add(dep);
	}

	const reasons: string[] = [];
	const changedChildren = coveredContent.filter((page) => page.status === "changed").length;
	const unknownChildren = coveredContent.filter((page) => page.status === "unknown").length;
	const pendingChildren = coveredContent.filter((page) => page.status === "pending").length + unwrittenPendingCount;
	if (changedChildren > 0) {
		reasons.push(
			`${changedChildren} covered page${changedChildren === 1 ? " has" : "s have"} changed source dependencies`,
		);
	}
	if (unknownChildren > 0) {
		reasons.push(`${unknownChildren} covered page${unknownChildren === 1 ? " is" : "s are"} unverified`);
	}
	if (missingWrittenCount > 0) {
		reasons.push(
			`${missingWrittenCount} planned written page${missingWrittenCount === 1 ? " is" : "s are"} missing on disk`,
		);
	}
	if (pendingChildren > 0) {
		reasons.push(`${pendingChildren} covered page${pendingChildren === 1 ? " is" : "s are"} pending`);
	}
	if (coveredStatuses.length === 0) reasons.push("generated navigation covers no content pages");
	for (const blocker of input.snapshotBlockers) {
		if (!reasons.includes(blocker)) reasons.push(blocker);
	}

	const status: WikiReadPageStatus = coveredStatuses.includes("changed")
		? "changed"
		: !input.snapshotCanVerify || coveredStatuses.length === 0
			? "unknown"
			: worstStatus(coveredStatuses);

	const { text: boundedBody, truncated: bodyTruncated } = truncateUtf8Body(parsed.body, MAX_PAGE_BODY_BYTES);
	return {
		id: wikiPageId(file.relPath),
		path: file.relPath,
		title: parsed.metadata.title,
		summary: parsed.metadata.summary,
		generated: true,
		body: boundedBody,
		bodyTruncated,
		sha256: file.sha256,
		sources: [],
		tests: [],
		dependencies: [],
		status,
		reasons,
		changedDependencies: [...mergedChanged.values()].sort((a, b) => compareLex(a.path, b.path)),
		changedDependenciesTruncated,
		unknownDependencies: [...mergedUnknown].sort(compareLex),
	};
}

/** Recheck root/ancestor identity, meta.json, read markdown files, and Git HEAD at snapshot completion. */
function recheckSnapshotCompletion(
	roots: WikiRoots,
	meta: ParsedRawMeta,
	files: readonly MarkdownFileEntry[],
	initialGit: WikiGitState,
	issues: WikiIntegrityIssue[],
): boolean {
	let drifted = false;
	const pushDrift = (code: WikiIntegrityIssueCode, message: string, path?: string): void => {
		drifted = true;
		issues.push({ code, message, ...(path ? { path } : {}) });
	};

	for (const [id, label] of [
		[roots.workspace, "."],
		[roots.pancode, ".pancode"],
		[roots.wiki, ".pancode/wiki"],
	] as const) {
		const status = verifyDirIdentity(id);
		if (status !== "ok") {
			pushDrift(
				status === "symlink" ? "symlink_ancestor" : "file_changed_during_read",
				`${label} changed or became a symlink before snapshot completed`,
				label,
			);
		}
	}
	if (verifyContainedPath(roots.workspace, roots.wiki.path) !== "ok") {
		pushDrift("symlink_ancestor", ".pancode/wiki containment failed at completion", ".pancode/wiki");
	}

	const metaAbs = join(roots.wiki.path, "meta.json");
	if (meta.stat !== null) {
		try {
			const stat = lstatSync(metaAbs, { bigint: true });
			if (stat.isSymbolicLink()) pushDrift("symlink_entry", "meta.json became a symlink before completion", "meta.json");
			else if (!stat.isFile() || !sameFileStat(meta.stat, stat)) {
				pushDrift("file_changed_during_read", "meta.json changed before snapshot completed", "meta.json");
			}
		} catch {
			pushDrift("file_changed_during_read", "meta.json disappeared or became unreadable before completion", "meta.json");
		}
	} else if (!meta.present) {
		try {
			lstatSync(metaAbs);
			pushDrift("file_changed_during_read", "meta.json appeared during snapshot read", "meta.json");
		} catch (error) {
			if (!isAbsentCode(errnoCode(error))) {
				pushDrift("read_error", "cannot recheck meta.json absence at completion", "meta.json");
			}
		}
	}

	for (const file of files) {
		const ancestors = verifyAncestors(roots.wiki, file.relPath);
		if (ancestors !== "dir") {
			pushDrift(
				ancestors === "symlink" ? "symlink_ancestor" : "file_changed_during_read",
				"wiki page ancestor changed before completion",
				file.relPath,
			);
			continue;
		}
		const absPath = join(roots.wiki.path, file.relPath);
		try {
			const stat = lstatSync(absPath, { bigint: true });
			if (stat.isSymbolicLink() || verifyContainedPath(roots.wiki, absPath) !== "ok") {
				pushDrift("symlink_entry", "wiki page became a symlink before completion", file.relPath);
			} else if (!stat.isFile() || !sameFileStat(file.stat, stat)) {
				pushDrift("file_changed_during_read", "wiki page changed before snapshot completed", file.relPath);
			}
		} catch {
			pushDrift("file_changed_during_read", "wiki page disappeared before snapshot completed", file.relPath);
		}
	}

	const finalGit = observeGitState(roots.workspace.path, meta.gitHead);
	if (finalGit.state !== initialGit.state || finalGit.currentHead !== initialGit.currentHead) {
		pushDrift("file_changed_during_read", "git HEAD changed during wiki snapshot read");
	}
	return drifted;
}

/**
 * Synchronous, bounded, strictly read-only wiki snapshot over a single pass.
 * Intended to execute on the dedicated read-only branch of the codewiki worker
 * thread (or in-process under test mode).
 */
export function readWikiSnapshotSync(cwd: string): WikiSnapshot {
	let workspace: DirIdentity;
	try {
		const workspaceReal = realpathSync(resolve(cwd));
		const stat = lstatSync(workspaceReal, { bigint: true });
		if (!stat.isDirectory()) {
			return buildAbsentOrInvalidSnapshot(
				"invalid",
				{ state: "unavailable", recordedHead: null, currentHead: null, reason: "workspace root is not a directory" },
				[{ code: "non_regular_file", message: "workspace root is not a directory" }],
			);
		}
		workspace = { path: workspaceReal, dev: stat.dev, ino: stat.ino };
	} catch (error) {
		return buildAbsentOrInvalidSnapshot(
			"invalid",
			{ state: "unavailable", recordedHead: null, currentHead: null, reason: "workspace root is unreadable" },
			[{ code: "read_error", message: `workspace root cannot be resolved (${errnoCode(error) ?? "UNKNOWN"})` }],
		);
	}

	const rootCheck = inspectWikiRoots(workspace);
	if (rootCheck.kind === "absent") {
		return buildAbsentOrInvalidSnapshot("absent", observeGitState(workspace.path, null), []);
	}
	if (rootCheck.kind === "invalid") {
		return buildAbsentOrInvalidSnapshot("invalid", observeGitState(workspace.path, null), [rootCheck.issue]);
	}

	const { roots } = rootCheck;
	const sharedBuffer = Buffer.allocUnsafe(READ_CHUNK_BYTES);
	const meta = readAndValidateRawMeta(roots.wiki, sharedBuffer);
	const inventory = inventoryWikiMarkdown(roots.wiki, sharedBuffer);
	const issues: WikiIntegrityIssue[] = [...meta.issues, ...inventory.issues];

	if (!meta.present && inventory.allPaths.length === 0 && inventory.issues.length === 0) {
		return buildAbsentOrInvalidSnapshot("absent", observeGitState(workspace.path, null), []);
	}

	let publication: WikiPublicationState;
	if (!meta.present) {
		publication = inventory.allPaths.length > 0 ? "unindexed" : "invalid";
		issues.push({
			code: "missing_meta",
			path: "meta.json",
			message: ".pancode/wiki is missing meta.json",
		});
	} else {
		publication = meta.metaValid ? "present" : "invalid";
	}

	const computedContentHash =
		!inventory.capped && inventory.clean ? computePublicationHashFromFiles(inventory.files) : null;
	const contentHashMatches =
		meta.contentHash !== null && computedContentHash !== null ? computedContentHash === meta.contentHash : null;
	if (contentHashMatches === false) {
		issues.push({
			code: "content_hash_mismatch",
			path: "meta.json",
			message: "computed wiki publication hash does not match meta.contentHash",
		});
	}

	if (meta.metaValid && meta.metaPagePaths !== null && !inventory.capped && inventory.clean) {
		const expectedOnDisk = inventory.files
			.map((file) => file.relPath)
			.filter((relPath) => relPath === WIKI_QUICKSTART || !isGeneratedWikiFile(relPath))
			.sort(compareLex);
		const recordedSorted = [...meta.metaPagePaths].sort(compareLex);
		if (
			expectedOnDisk.length !== recordedSorted.length ||
			expectedOnDisk.some((path, index) => path !== recordedSorted[index])
		) {
			issues.push({
				code: "meta_pages_drift",
				path: "meta.json",
				message: "meta.pages does not match markdown pages present on disk",
			});
		}
	}

	const git = observeGitState(workspace.path, meta.gitHead);

	let enumeratedFiles: string[] = [];
	let enumComplete = false;
	const gitListed = enumerateGitVisibleFiles(workspace.path);
	if (gitListed !== null) {
		if (gitListed.length > MAX_SOURCE_FILES) {
			enumeratedFiles = gitListed.slice(0, MAX_SOURCE_FILES);
			issues.push({
				code: "capped_source_evidence",
				message: `workspace file enumeration exceeded ${MAX_SOURCE_FILES}-file cap`,
			});
		} else {
			enumeratedFiles = gitListed;
			enumComplete = true;
		}
	} else {
		issues.push({
			code: "capped_source_evidence",
			message: "git file listing failed; fallback workspace enumeration is not authoritative",
		});
		try {
			const fallbackListed = enumerateWorkspaceFiles(workspace.path, WORKSPACE_EXCLUDED_DIRS);
			enumeratedFiles =
				fallbackListed.length > MAX_SOURCE_FILES ? fallbackListed.slice(0, MAX_SOURCE_FILES) : fallbackListed;
		} catch {
			// Fallback enumeration also failed; enumeratedFiles stays empty and enumComplete stays false.
		}
	}

	const recordedLookup = buildSourceLookupIndex(meta.recordedSources ? Object.keys(meta.recordedSources) : []);
	const currentLookup = buildSourceLookupIndex(enumeratedFiles);
	const observer = createCurrentSourceObserver(workspace, sharedBuffer);
	const planByPath = new Map<string, WikiPlanPage>((meta.plan?.pages ?? []).map((page) => [page.path, page]));

	const preBlockers: string[] = [];
	if (!meta.metaValid) preBlockers.push("wiki metadata is missing, malformed, or required lossy plan normalization");
	if (contentHashMatches !== true) preBlockers.push("wiki publication contentHash could not be verified");
	if (inventory.capped) preBlockers.push("wiki markdown inventory hit a walk or byte cap");
	if (git.state === "unavailable") preBlockers.push(git.reason ?? "git comparison is unavailable");
	if (!meta.recordedSourcesUncapped) preBlockers.push("recorded sourceContent evidence is missing or capped");
	if (!enumComplete) preBlockers.push("current workspace file enumeration is incomplete or capped");

	const contentFiles = inventory.files.filter((file) => !isGeneratedWikiFile(file.relPath));
	const generatedFiles = inventory.files.filter((file) => isGeneratedWikiFile(file.relPath));
	const baseCanVerify =
		publication === "present" &&
		meta.metaValid &&
		contentHashMatches === true &&
		!inventory.capped &&
		inventory.clean &&
		git.state !== "unavailable" &&
		meta.recordedSourcesUncapped &&
		enumComplete &&
		!hasGlobalIntegrityIssue(issues);

	const contentPages = contentFiles.map((file) =>
		evaluateContentPage({
			file,
			planPage: planByPath.get(file.relPath),
			metaValid: meta.metaValid,
			recordedSources: meta.recordedSources,
			recordedSourcesUncapped: meta.recordedSourcesUncapped,
			recordedLookup,
			currentLookup,
			observer,
			snapshotCanVerify: baseCanVerify,
			snapshotBlockers: preBlockers,
			enumComplete,
			gitState: git.state,
		}),
	);

	if (observer.sawCap) {
		issues.push({ code: "capped_source_evidence", message: "current workspace source capture exceeded byte budget" });
	}
	if (observer.sawNull) {
		issues.push({
			code: "null_source_evidence",
			message: "one or more current workspace source files could not be hashed",
		});
	}

	const completionDrifted = recheckSnapshotCompletion(roots, meta, inventory.files, git, issues);
	const sortedIssues = sortIntegrityIssues(issues);
	const finalIntegrityState = classifyIntegrityState(
		publication,
		meta.metaValid,
		contentHashMatches,
		inventory.capped,
		sortedIssues,
	);
	const finalCanVerify =
		baseCanVerify && !hasGlobalIntegrityIssue(sortedIssues) && !observer.sawCap && !completionDrifted;
	const finalBlockers = [
		...preBlockers,
		...(observer.sawCap ? ["current workspace source capture hit byte budget"] : []),
		...(completionDrifted ? ["wiki root, metadata, page, or git HEAD changed during snapshot read"] : []),
	];

	const finalContentPages = finalCanVerify
		? contentPages
		: contentPages.map((page) => {
				if (page.status !== "verified") return page;
				const reasons = [...page.reasons];
				for (const blocker of finalBlockers) {
					if (!reasons.includes(blocker)) reasons.push(blocker);
				}
				return { ...page, status: "unknown" as const, reasons };
			});

	const generatedPages = generatedFiles.map((file) =>
		evaluateGeneratedNavPage({
			file,
			contentPages: finalContentPages,
			planPages: meta.plan?.pages ?? [],
			snapshotCanVerify: finalCanVerify,
			snapshotBlockers: finalBlockers,
		}),
	);

	const pages = [...finalContentPages, ...generatedPages].sort((a, b) => compareLocale(a.path, b.path));
	const contentPathsOnDisk = new Set(finalContentPages.map((page) => page.path));

	return {
		identity: computeSnapshotIdentity({
			publication,
			metaRawBytes: meta.rawBytes,
			metaPresent: meta.present,
			markdownFiles: inventory.files,
			inventoryCapped: inventory.capped,
			inventoryClean: inventory.clean && !completionDrifted,
			git,
			enumComplete,
			enumeratedFiles,
			observations: observer.observations,
			recordedSourcesComplete: meta.recordedSourcesComplete,
			issues: sortedIssues,
		}),
		publication,
		updatedAt: meta.updatedAt,
		model: meta.model,
		integrity: {
			state: finalIntegrityState,
			contentHashMatches,
			recordedContentHash: meta.contentHash,
			computedContentHash,
			metaValid: meta.metaValid,
			inventoryCapped: inventory.capped,
			issues: sortedIssues,
		},
		git,
		completeness: computeCompleteness(meta, contentPathsOnDisk, inventory.capped),
		pages,
		pagesTruncated: inventory.capped,
	};
}
