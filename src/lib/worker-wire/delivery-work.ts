// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Shared Part 2 work-return wire types, strict path/policy validators, and
 * encrypted work chunk / manifest codecs for Single-Host SSH Recovery v1 (#41).
 *
 * Lives under `src/lib/worker-wire/` so the remote worker and home dispatch
 * verify identical bounds, canonical paths, and digests without violating
 * worker/domain import boundaries (rules 2 and 25).
 */

import { isAbsolute } from "node:path";
import { canonicalJsonStrict } from "../../core/canonical-json.js";
import { sha256Hex } from "../../core/hash.js";
import { isRecord } from "../../core/type-guards.js";

/** Plaintext chunk ceiling for streaming `work.bundle.enc` and `work-files.enc` records. */
export const WORK_CHUNK_MAX_PLAIN_BYTES = 48 * 1024;
/** Maximum manifest entries accepted in one v1 work delivery. */
export const WORK_MAX_ENTRIES = 10_000;
/** Maximum unreturned records carried in one v1 work manifest. */
export const WORK_MAX_UNRETURNED = 1_000;
/** Maximum plaintext bytes for one exported file or bundle. */
export const WORK_MAX_SINGLE_FILE_BYTES = 64 * 1024 * 1024;
/** Maximum total plaintext bytes across bundle and separate files in one delivery. */
export const WORK_MAX_TOTAL_PLAIN_BYTES = 256 * 1024 * 1024;
/** Maximum items in each policy path list (`writeRoots`, `protectedPaths`, `declaredOutputs`). */
export const WORK_POLICY_MAX_LIST_ITEMS = 512;
/** Maximum UTF-16 code units in one repository-relative or worktree path string. */
export const WORK_PATH_MAX_CHARS = 1024;
/** SHA-256 hex digest of an empty byte sequence (used for deletions and empty files). */
export const EMPTY_SHA256_HEX = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export const WORK_MANIFEST_ENTRY_KINDS = ["add", "modify", "delete", "output"] as const;
export type WorkManifestEntryKind = (typeof WORK_MANIFEST_ENTRY_KINDS)[number];

export const WORK_MANIFEST_ENTRY_SOURCES = ["git", "files"] as const;
export type WorkManifestEntrySource = (typeof WORK_MANIFEST_ENTRY_SOURCES)[number];

export const WORK_UNRETURNED_REASON_CODES = [
	"outside_write_roots",
	"protected_path",
	"symlink",
	"special_file",
	"submodule",
	"unsafe_path",
	"case_collision",
	"oversize",
	"over_count",
	"unreadable",
	"changed_during_export",
	"missing_declared_output",
	"unapproved_leftover",
	"unsafe_git_history",
	"export_error",
] as const;
export type WorkUnreturnedReasonCode = (typeof WORK_UNRETURNED_REASON_CODES)[number];

const DELIVERY_ID_PATTERN = /^[0-9a-f]{32}$/u;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;
const GIT_OID_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const PATH_ID_PATTERN = /^[a-zA-Z0-9._:/-]{1,256}$/u;
const CANONICAL_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const GLOB_CHAR_PATTERN = /[*?[\]{}]/u;

export interface WorkReturnPolicy {
	baseCommit: string;
	branch: string;
	worktreePath: string;
	writeRoots: ReadonlyArray<string>;
	protectedPaths: ReadonlyArray<string>;
	declaredOutputs: ReadonlyArray<string>;
}

export interface WorkManifestEntry {
	path: string;
	kind: WorkManifestEntryKind;
	mode: number;
	bytes: number;
	sha256: string;
	source: WorkManifestEntrySource;
}

export interface WorkUnreturnedEntry {
	pathId: string;
	reasonCode: WorkUnreturnedReasonCode;
}

export interface WorkBundleDescriptor {
	bytes: number;
	sha256: string;
}

export interface WorkManifest {
	version: 1;
	deliveryId: string;
	baseCommit: string;
	branch: string;
	tip: string | null;
	bundle: WorkBundleDescriptor | null;
	entries: ReadonlyArray<WorkManifestEntry>;
	unaccountedWork: boolean;
	unreturned: ReadonlyArray<WorkUnreturnedEntry>;
	complete: boolean;
}

export interface WorkSummary {
	manifestDigest: string;
	baseCommit: string;
	tip: string | null;
	fileCount: number;
	plainBytes: number;
	unaccountedWork: boolean;
	unreturnedCount: number;
	complete: boolean;
}

export type WorkChunkPayload =
	| {
			kind: "bundle";
			offset: number;
			length: number;
			contentBase64: string;
	  }
	| {
			kind: "manifest";
			manifest: WorkManifest;
	  }
	| {
			kind: "file";
			entryIndex: number;
			offset: number;
			length: number;
			contentBase64: string;
	  };

function assertExactKeys(record: Record<string, unknown>, allowed: ReadonlyArray<string>, source: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.includes(key)) throw new Error(`${source}.${key} is unknown`);
	}
}

function assertNonNegSafeInt(value: unknown, source: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${source} must be a non-negative safe integer`);
	}
	return value;
}

function assertCanonicalBase64(value: unknown, source: string, maxDecodedBytes: number): Buffer {
	if (typeof value !== "string") throw new Error(`${source} must be a base64 string`);
	if (value.length > Math.ceil(maxDecodedBytes / 3) * 4 + 4 || !CANONICAL_BASE64_PATTERN.test(value)) {
		throw new Error(`${source} must be canonical base64`);
	}
	const decoded = Buffer.from(value, "base64");
	if (decoded.toString("base64") !== value) {
		throw new Error(`${source} must be canonical base64`);
	}
	if (decoded.byteLength > maxDecodedBytes) {
		throw new Error(`${source} exceeds ${maxDecodedBytes} decoded bytes`);
	}
	return decoded;
}

/** True when `value` is a lowercase 40-char SHA-1 or 64-char SHA-256 Git object id. */
function isValidGitOid(value: unknown): value is string {
	return typeof value === "string" && GIT_OID_PATTERN.test(value);
}

/** Strict Git branch name validator following `git-check-ref-format` rules without spawning Git. */
function isValidGitBranchName(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > 255) return false;
	if (value === "@" || value.startsWith("/") || value.endsWith("/") || value.startsWith(".") || value.endsWith(".")) {
		return false;
	}
	if (
		value.includes("//") ||
		value.includes("..") ||
		value.includes("@{") ||
		value.includes("\\") ||
		value.includes("\0")
	) {
		return false;
	}
	// Reject ASCII control chars (<= 0x20, 0x7f) and Git ref metacharacters (~ ^ : ? * [).
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return false;
	}
	if (/[~^:?*[\]]/u.test(value)) return false;
	for (const segment of value.split("/")) {
		if (segment.length === 0 || segment.startsWith(".") || segment.endsWith(".lock")) return false;
	}
	return true;
}

/**
 * Validate and check canonical form of a repository-relative POSIX path.
 * Returns the exact canonical string when valid, or null when malformed,
 * absolute, traversing (`..` or `.`), referencing `.git`, containing backslashes,
 * control characters, globs, or noncanonical slashes.
 */
export function normalizeWorkRelativePath(
	raw: string,
	options?: { allowTrailingSlash?: boolean; rejectGlobs?: boolean },
): string | null {
	if (typeof raw !== "string" || raw.length === 0 || raw.length > WORK_PATH_MAX_CHARS) return null;
	if (raw.includes("\0") || raw.includes("\r") || raw.includes("\n") || raw.includes("\\")) return null;
	if (raw.startsWith("/") || /^[A-Za-z]:/u.test(raw)) return null;
	if (options?.rejectGlobs !== false && GLOB_CHAR_PATTERN.test(raw)) return null;
	const trailingSlash = raw.endsWith("/");
	if (trailingSlash && options?.allowTrailingSlash !== true) return null;
	const body = trailingSlash ? raw.slice(0, -1) : raw;
	if (body.length === 0) return null;
	const segments = body.split("/");
	for (const segment of segments) {
		if (segment.length === 0 || segment === "." || segment === "..") return null;
		if (segment.toLowerCase() === ".git") return null;
	}
	const canonical = trailingSlash ? `${segments.join("/")}/` : segments.join("/");
	return canonical === raw ? canonical : null;
}

function validatePathRuleList(
	value: unknown,
	source: string,
	options: { allowTrailingSlash: boolean },
): ReadonlyArray<string> {
	if (!Array.isArray(value)) throw new Error(`${source} must be an array`);
	if (value.length > WORK_POLICY_MAX_LIST_ITEMS) {
		throw new Error(`${source} exceeds max length ${WORK_POLICY_MAX_LIST_ITEMS}`);
	}
	const seenLower = new Set<string>();
	const out: string[] = [];
	for (let index = 0; index < value.length; index += 1) {
		const raw = value[index];
		if (typeof raw !== "string") throw new Error(`${source}[${index}] must be a string`);
		const normalized = normalizeWorkRelativePath(raw, {
			allowTrailingSlash: options.allowTrailingSlash,
			rejectGlobs: true,
		});
		if (normalized === null) {
			throw new Error(`${source}[${index}] must be a canonical repository-relative path without '.', '..' or '.git'`);
		}
		const key = normalized.toLowerCase();
		if (seenLower.has(key)) {
			throw new Error(`${source}[${index}] duplicates or case-collides with another entry`);
		}
		seenLower.add(key);
		out.push(normalized);
	}
	return out;
}

function validateWorktreePath(value: unknown, source: string): string {
	if (typeof value !== "string" || value.length === 0 || value.length > WORK_PATH_MAX_CHARS) {
		throw new Error(`${source} must be a non-empty bounded path`);
	}
	if (value.includes("\0") || value.includes("\r") || value.includes("\n") || !isAbsolute(value)) {
		throw new Error(`${source} must be an absolute path without control characters`);
	}
	const segments = value.split(/[/\\]/u);
	if (segments.includes("..")) {
		throw new Error(`${source} must not contain '..' traversal segments`);
	}
	return value;
}

/** Whether `outerRule` covers `innerRule` (both canonical repo-relative exact-file or trailing-slash-subtree rules). */
export function workRootRuleCovers(outerRule: string, innerRule: string): boolean {
	if (outerRule.endsWith("/")) {
		return innerRule.startsWith(outerRule);
	}
	return !innerRule.endsWith("/") && innerRule === outerRule;
}

/** True when canonical repo-relative file path `relPath` falls under any entry in `protectedPaths`. */
export function isPathProtectedByWorkReturn(relPath: string, protectedPaths: ReadonlyArray<string>): boolean {
	const normalized = normalizeWorkRelativePath(relPath, { allowTrailingSlash: false, rejectGlobs: false });
	if (normalized === null) return true;
	for (const rule of protectedPaths) {
		const prefix = rule.endsWith("/") ? rule : `${rule}/`;
		if (normalized === rule || normalized.startsWith(prefix)) return true;
		// Also guard case-insensitive collisions on protected rules.
		const lowerNorm = normalized.toLowerCase();
		const lowerRule = rule.toLowerCase();
		const lowerPrefix = prefix.toLowerCase();
		if (lowerNorm === lowerRule || lowerNorm.startsWith(lowerPrefix)) return true;
	}
	return false;
}

/**
 * True when repository-relative path `relPath` is valid, not protected, and
 * admitted by `policy.writeRoots`. Protected paths always win.
 */
export function isPathPermittedByWorkReturn(
	relPath: string,
	policy: Pick<WorkReturnPolicy, "writeRoots" | "protectedPaths">,
): boolean {
	const normalized = normalizeWorkRelativePath(relPath, { allowTrailingSlash: false, rejectGlobs: false });
	if (normalized === null) return false;
	if (isPathProtectedByWorkReturn(normalized, policy.protectedPaths)) return false;
	if (policy.writeRoots.length === 0) return true;
	return policy.writeRoots.some((root) => workRootRuleCovers(root, normalized));
}

/** Strictly parse and validate a `WorkReturnPolicy` from wire or persisted state. */
export function validateWorkReturnPolicy(value: unknown, source = "workReturn"): WorkReturnPolicy {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		["baseCommit", "branch", "worktreePath", "writeRoots", "protectedPaths", "declaredOutputs"],
		source,
	);
	if (!isValidGitOid(value.baseCommit)) {
		throw new Error(`${source}.baseCommit must be a lowercase hex Git OID`);
	}
	if (!isValidGitBranchName(value.branch)) {
		throw new Error(`${source}.branch must be a valid Git branch name`);
	}
	const worktreePath = validateWorktreePath(value.worktreePath, `${source}.worktreePath`);
	const writeRoots = validatePathRuleList(value.writeRoots, `${source}.writeRoots`, { allowTrailingSlash: true });
	const protectedPaths = validatePathRuleList(value.protectedPaths, `${source}.protectedPaths`, {
		allowTrailingSlash: true,
	});
	const declaredOutputs = validatePathRuleList(value.declaredOutputs, `${source}.declaredOutputs`, {
		allowTrailingSlash: false,
	});
	const policy: WorkReturnPolicy = {
		baseCommit: value.baseCommit,
		branch: value.branch,
		worktreePath,
		writeRoots,
		protectedPaths,
		declaredOutputs,
	};
	for (let index = 0; index < declaredOutputs.length; index += 1) {
		const output = declaredOutputs[index] as string;
		if (!isPathPermittedByWorkReturn(output, policy)) {
			throw new Error(`${source}.declaredOutputs[${index}] is outside writeRoots or falls under protectedPaths`);
		}
	}
	return policy;
}

/** Deterministic SHA-256 digest of the canonical sorted-key JSON encoding of a `WorkManifest`. */
export function computeWorkManifestDigest(manifest: WorkManifest): string {
	return sha256Hex(canonicalJsonStrict(manifest));
}

/** Derive the committed `WorkSummary` from a validated `WorkManifest`. */
export function summarizeWorkManifest(manifest: WorkManifest): WorkSummary {
	let filePlainBytes = 0;
	for (const entry of manifest.entries) {
		if (entry.source === "files") {
			filePlainBytes += entry.bytes;
		}
	}
	const bundleBytes = manifest.bundle?.bytes ?? 0;
	const plainBytes = bundleBytes + filePlainBytes;
	if (!Number.isSafeInteger(plainBytes) || plainBytes < 0 || plainBytes > WORK_MAX_TOTAL_PLAIN_BYTES) {
		throw new Error(`work summary plainBytes ${plainBytes} exceeds limit ${WORK_MAX_TOTAL_PLAIN_BYTES}`);
	}
	return {
		manifestDigest: computeWorkManifestDigest(manifest),
		baseCommit: manifest.baseCommit,
		tip: manifest.tip,
		fileCount: manifest.entries.length,
		plainBytes,
		unaccountedWork: manifest.unaccountedWork,
		unreturnedCount: manifest.unreturned.length,
		complete: manifest.complete,
	};
}

function parseWorkBundleDescriptor(value: unknown, source: string): WorkBundleDescriptor {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["bytes", "sha256"], source);
	const bytes = assertNonNegSafeInt(value.bytes, `${source}.bytes`);
	if (bytes === 0 || bytes > WORK_MAX_SINGLE_FILE_BYTES) {
		throw new Error(`${source}.bytes must be between 1 and ${WORK_MAX_SINGLE_FILE_BYTES}`);
	}
	if (typeof value.sha256 !== "string" || !SHA256_HEX_PATTERN.test(value.sha256)) {
		throw new Error(`${source}.sha256 must be a lowercase sha256 hex digest`);
	}
	return { bytes, sha256: value.sha256 };
}

function parseWorkManifestEntry(value: unknown, source: string): WorkManifestEntry {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["path", "kind", "mode", "bytes", "sha256", "source"], source);
	if (typeof value.path !== "string") throw new Error(`${source}.path must be a string`);
	const normalizedPath = normalizeWorkRelativePath(value.path, { allowTrailingSlash: false, rejectGlobs: false });
	if (normalizedPath === null) {
		throw new Error(`${source}.path must be a canonical repository-relative file path`);
	}
	const kind = value.kind;
	if (typeof kind !== "string" || !(WORK_MANIFEST_ENTRY_KINDS as ReadonlyArray<string>).includes(kind)) {
		throw new Error(`${source}.kind must be one of: ${WORK_MANIFEST_ENTRY_KINDS.join(", ")}`);
	}
	const entrySource = value.source;
	if (typeof entrySource !== "string" || !(WORK_MANIFEST_ENTRY_SOURCES as ReadonlyArray<string>).includes(entrySource)) {
		throw new Error(`${source}.source must be one of: ${WORK_MANIFEST_ENTRY_SOURCES.join(", ")}`);
	}
	const mode = assertNonNegSafeInt(value.mode, `${source}.mode`);
	if (mode > 0o177777) throw new Error(`${source}.mode is out of POSIX mode range`);
	const bytes = assertNonNegSafeInt(value.bytes, `${source}.bytes`);
	if (bytes > WORK_MAX_SINGLE_FILE_BYTES) {
		throw new Error(`${source}.bytes exceeds ${WORK_MAX_SINGLE_FILE_BYTES}`);
	}
	if (typeof value.sha256 !== "string" || !SHA256_HEX_PATTERN.test(value.sha256)) {
		throw new Error(`${source}.sha256 must be a lowercase sha256 hex digest`);
	}
	if (kind === "delete" && (bytes !== 0 || value.sha256 !== EMPTY_SHA256_HEX)) {
		throw new Error(`${source} delete entry must have bytes=0 and empty sha256 digest`);
	}
	if (kind === "output" && entrySource !== "files") {
		throw new Error(`${source} output entry must have source='files'`);
	}
	return {
		path: normalizedPath,
		kind: kind as WorkManifestEntryKind,
		mode,
		bytes,
		sha256: value.sha256,
		source: entrySource as WorkManifestEntrySource,
	};
}

function parseWorkUnreturnedEntry(value: unknown, source: string): WorkUnreturnedEntry {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["pathId", "reasonCode"], source);
	if (typeof value.pathId !== "string" || !PATH_ID_PATTERN.test(value.pathId)) {
		throw new Error(`${source}.pathId must be a safe bounded identifier`);
	}
	const reasonCode = value.reasonCode;
	if (typeof reasonCode !== "string" || !(WORK_UNRETURNED_REASON_CODES as ReadonlyArray<string>).includes(reasonCode)) {
		throw new Error(`${source}.reasonCode must be a closed unreturned reason code`);
	}
	return {
		pathId: value.pathId,
		reasonCode: reasonCode as WorkUnreturnedReasonCode,
	};
}

/** Strictly parse and validate a decrypted `WorkManifest` (v1), enforcing sorted unique non-colliding paths. */
export function parseWorkManifest(value: unknown, source = "workManifest"): WorkManifest {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"deliveryId",
			"baseCommit",
			"branch",
			"tip",
			"bundle",
			"entries",
			"unaccountedWork",
			"unreturned",
			"complete",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_PATTERN.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId must be a 32-char lowercase hex delivery id`);
	}
	if (!isValidGitOid(value.baseCommit)) {
		throw new Error(`${source}.baseCommit must be a lowercase hex Git OID`);
	}
	if (!isValidGitBranchName(value.branch)) {
		throw new Error(`${source}.branch must be a valid Git branch name`);
	}
	const tip = value.tip;
	if (tip !== null && !isValidGitOid(tip)) {
		throw new Error(`${source}.tip must be null or a lowercase hex Git OID`);
	}
	const bundle = value.bundle === null ? null : parseWorkBundleDescriptor(value.bundle, `${source}.bundle`);
	if ((tip === null) !== (bundle === null)) {
		throw new Error(`${source}.tip and ${source}.bundle must either both be null or both be present`);
	}
	if (!Array.isArray(value.entries)) throw new Error(`${source}.entries must be an array`);
	if (value.entries.length > WORK_MAX_ENTRIES) {
		throw new Error(`${source}.entries exceeds max count ${WORK_MAX_ENTRIES}`);
	}
	const entries: WorkManifestEntry[] = [];
	const seenLower = new Set<string>();
	let prevPath: string | null = null;
	let totalSeparateFileBytes = 0;
	for (let index = 0; index < value.entries.length; index += 1) {
		const entry = parseWorkManifestEntry(value.entries[index], `${source}.entries[${index}]`);
		if (prevPath !== null && entry.path <= prevPath) {
			throw new Error(`${source}.entries must be strictly sorted by canonical path`);
		}
		const lower = entry.path.toLowerCase();
		if (seenLower.has(lower)) {
			throw new Error(`${source}.entries[${index}] case-collides with another path`);
		}
		seenLower.add(lower);
		prevPath = entry.path;
		if (entry.source === "files") {
			totalSeparateFileBytes += entry.bytes;
		}
		entries.push(entry);
	}
	const totalPlainBytes = (bundle?.bytes ?? 0) + totalSeparateFileBytes;
	if (totalPlainBytes > WORK_MAX_TOTAL_PLAIN_BYTES) {
		throw new Error(`${source} total plain bytes ${totalPlainBytes} exceeds limit ${WORK_MAX_TOTAL_PLAIN_BYTES}`);
	}
	if (typeof value.unaccountedWork !== "boolean") {
		throw new Error(`${source}.unaccountedWork must be a boolean`);
	}
	if (!Array.isArray(value.unreturned)) throw new Error(`${source}.unreturned must be an array`);
	if (value.unreturned.length > WORK_MAX_UNRETURNED) {
		throw new Error(`${source}.unreturned exceeds max count ${WORK_MAX_UNRETURNED}`);
	}
	const unreturned = value.unreturned.map((item, index) =>
		parseWorkUnreturnedEntry(item, `${source}.unreturned[${index}]`),
	);
	if (unreturned.length > 0 && !value.unaccountedWork) {
		throw new Error(`${source}.unaccountedWork must be true when unreturned entries are present`);
	}
	if (typeof value.complete !== "boolean") {
		throw new Error(`${source}.complete must be a boolean`);
	}
	return {
		version: 1,
		deliveryId: value.deliveryId,
		baseCommit: value.baseCommit,
		branch: value.branch,
		tip,
		bundle,
		entries,
		unaccountedWork: value.unaccountedWork,
		unreturned,
		complete: value.complete,
	};
}

/** Strictly parse and validate a `WorkSummary` embedded inside `FinalSpoolMeta`. */
export function parseWorkSummary(value: unknown, source = "work"): WorkSummary {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		["manifestDigest", "baseCommit", "tip", "fileCount", "plainBytes", "unaccountedWork", "unreturnedCount", "complete"],
		source,
	);
	if (typeof value.manifestDigest !== "string" || !SHA256_HEX_PATTERN.test(value.manifestDigest)) {
		throw new Error(`${source}.manifestDigest must be a lowercase sha256 hex digest`);
	}
	if (!isValidGitOid(value.baseCommit)) {
		throw new Error(`${source}.baseCommit must be a lowercase hex Git OID`);
	}
	const tip = value.tip;
	if (tip !== null && !isValidGitOid(tip)) {
		throw new Error(`${source}.tip must be null or a lowercase hex Git OID`);
	}
	const fileCount = assertNonNegSafeInt(value.fileCount, `${source}.fileCount`);
	if (fileCount > WORK_MAX_ENTRIES) throw new Error(`${source}.fileCount exceeds max ${WORK_MAX_ENTRIES}`);
	const plainBytes = assertNonNegSafeInt(value.plainBytes, `${source}.plainBytes`);
	if (plainBytes > WORK_MAX_TOTAL_PLAIN_BYTES) {
		throw new Error(`${source}.plainBytes exceeds max ${WORK_MAX_TOTAL_PLAIN_BYTES}`);
	}
	if (typeof value.unaccountedWork !== "boolean") {
		throw new Error(`${source}.unaccountedWork must be a boolean`);
	}
	const unreturnedCount = assertNonNegSafeInt(value.unreturnedCount, `${source}.unreturnedCount`);
	if (unreturnedCount > WORK_MAX_UNRETURNED) {
		throw new Error(`${source}.unreturnedCount exceeds max ${WORK_MAX_UNRETURNED}`);
	}
	if (unreturnedCount > 0 && !value.unaccountedWork) {
		throw new Error(`${source}.unaccountedWork must be true when unreturnedCount > 0`);
	}
	if (typeof value.complete !== "boolean") {
		throw new Error(`${source}.complete must be a boolean`);
	}
	return {
		manifestDigest: value.manifestDigest,
		baseCommit: value.baseCommit,
		tip,
		fileCount,
		plainBytes,
		unaccountedWork: value.unaccountedWork,
		unreturnedCount,
		complete: value.complete,
	};
}

/** Strictly parse and validate one decrypted `WorkChunkPayload` record from `work.bundle.enc` or `work-files.enc`. */
export function parseWorkChunkPayload(value: unknown, source = "workChunk"): WorkChunkPayload {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	if (value.kind === "manifest") {
		assertExactKeys(value, ["kind", "manifest"], source);
		return { kind: "manifest", manifest: parseWorkManifest(value.manifest, `${source}.manifest`) };
	}
	if (value.kind === "bundle") {
		assertExactKeys(value, ["kind", "offset", "length", "contentBase64"], source);
		const offset = assertNonNegSafeInt(value.offset, `${source}.offset`);
		const length = assertNonNegSafeInt(value.length, `${source}.length`);
		if (length === 0 || length > WORK_CHUNK_MAX_PLAIN_BYTES) {
			throw new Error(`${source}.length must be between 1 and ${WORK_CHUNK_MAX_PLAIN_BYTES}`);
		}
		if (offset + length > WORK_MAX_SINGLE_FILE_BYTES) {
			throw new Error(`${source} chunk range exceeds ${WORK_MAX_SINGLE_FILE_BYTES} bytes`);
		}
		const decoded = assertCanonicalBase64(value.contentBase64, `${source}.contentBase64`, WORK_CHUNK_MAX_PLAIN_BYTES);
		if (decoded.byteLength !== length) {
			throw new Error(`${source}.length (${length}) does not match decoded content length (${decoded.byteLength})`);
		}
		return { kind: "bundle", offset, length, contentBase64: value.contentBase64 as string };
	}
	if (value.kind === "file") {
		assertExactKeys(value, ["kind", "entryIndex", "offset", "length", "contentBase64"], source);
		const entryIndex = assertNonNegSafeInt(value.entryIndex, `${source}.entryIndex`);
		if (entryIndex >= WORK_MAX_ENTRIES) throw new Error(`${source}.entryIndex out of range`);
		const offset = assertNonNegSafeInt(value.offset, `${source}.offset`);
		const length = assertNonNegSafeInt(value.length, `${source}.length`);
		if (length > WORK_CHUNK_MAX_PLAIN_BYTES) {
			throw new Error(`${source}.length exceeds ${WORK_CHUNK_MAX_PLAIN_BYTES}`);
		}
		if (offset + length > WORK_MAX_SINGLE_FILE_BYTES) {
			throw new Error(`${source} chunk range exceeds ${WORK_MAX_SINGLE_FILE_BYTES} bytes`);
		}
		const decoded = assertCanonicalBase64(value.contentBase64, `${source}.contentBase64`, WORK_CHUNK_MAX_PLAIN_BYTES);
		if (decoded.byteLength !== length) {
			throw new Error(`${source}.length (${length}) does not match decoded content length (${decoded.byteLength})`);
		}
		return { kind: "file", entryIndex, offset, length, contentBase64: value.contentBase64 as string };
	}
	throw new Error(`${source}.kind must be 'bundle', 'manifest', or 'file'`);
}
