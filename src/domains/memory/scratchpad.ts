// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Panos-owned per-repository working scratchpad, separate from the operator's
 * durable memory store (`records.json`). Lives under the XDG state root at
 * `memory/scratchpad/<repoKey>.json` for confirmed, non-shallow Git
 * repositories only.
 */
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, type Stats, unlinkSync } from "node:fs";
import { join } from "node:path";
import { withoutRepositoryEnv } from "../../core/internal-git.js";
import { gitExecFileSync } from "../../core/internal-git-run.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { canonicalCheckout, repositoryRoot } from "../../core/project-root.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { withStateFileLock } from "../../core/state-file-lock.js";
import { assertPancodeDirLayout, resolvePancodeDirs, stateRootRemoved } from "../../core/xdg.js";
import { redactForMemoryRoute } from "../../lib/secrets/memory-route.js";
import { operatorStatementHoldsSecret } from "./operator-statement.js";

const SCRATCHPAD_VERSION = 1 as const;
const MAX_ENTRIES = 64;
const MAX_KEY_CHARS = 64;
const KEY_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,63}$/u;
const MAX_TEXT_CHARS = 512;
const MAX_FILE_BYTES = 262_144;
const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TTL_MS = 90 * 24 * 60 * 60 * 1000;

const ENTRY_ID_PATTERN = /^sp-[0-9a-f]{16}$/u;
const COMMIT_HASH_PATTERN = /^[0-9a-f]{40,64}$/u;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

const PEM_MARKER_RE = /-----BEGIN [A-Z0-9 ]+-----|-----END [A-Z0-9 ]+-----/u;
const JWT_TOKEN_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/u;
const MULTILINE_SECRET_ASSIGNMENT_RE =
	/(?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|access[_-]?key|client[_-]?secret|auth|bearer|credential)\s*[:=]\s*\r?\n\s*(?!\$|\$\{|process\.env\.|env\.)[^\s]{6,}/iu;
const SECRET_NAMED_KEY_RE =
	/(?:api[_-]?key|secret|token|password|passwd|pwd|private[_-]?key|access[_-]?key|client[_-]?secret|credential|auth)/iu;
const OPAQUE_TOKEN_RE = /[A-Za-z0-9+/_-]{32,}={0,2}/u;
const ENV_REF_ONLY_RE =
	/^(?:\$[A-Z_][A-Z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|(?:process\.)?env\.[A-Za-z_][A-Za-z0-9_]*)$/u;
const ENV_REF_GLOBAL_RE =
	/(?:\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*|(?:process\.)?env\.[A-Za-z_][A-Za-z0-9_]*)/gu;

const SCRATCHPAD_SECRET_REFUSAL =
	"Refused: scratchpad entries are stored as plain-text JSON on disk and must not hold secrets or credentials. Keep provider keys in `pancode auth login` and other secrets in environment variables or your OS keychain, and record only the variable name.";

const STORE_KEYS = ["version", "repository", "entries"] as const;
const REPOSITORY_KEYS = ["kind", "root", "fingerprint"] as const;
const ENTRY_KEYS = ["id", "key", "text", "createdAt", "updatedAt", "expiresAt"] as const;

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

export interface ScratchpadRepositoryIdentity {
	kind: "canonical-git-repo";
	root: string;
	fingerprint: string;
}

export interface ScratchpadEntry {
	id: string;
	key: string;
	text: string;
	createdAt: string;
	updatedAt: string;
	expiresAt: string;
}

export interface ScratchpadStoreFile {
	version: 1;
	repository: ScratchpadRepositoryIdentity;
	entries: ScratchpadEntry[];
}

export interface ScratchpadOptions {
	now?: Date;
}

export interface ScratchpadSelector {
	id?: string;
	key?: string;
}

export interface ScratchpadSetInput {
	key: string;
	text: string;
	expiresAt?: string;
}

export interface ScratchpadClearInput {
	id?: string;
	key?: string;
	confirm?: boolean;
}

export interface ScratchpadEvictedEntry {
	id: string;
	key: string;
	updatedAt: string;
}

export interface ScratchpadListResult {
	repository: ScratchpadRepositoryIdentity;
	path: string;
	entries: ScratchpadEntry[];
}

export interface ScratchpadGetResult {
	repository: ScratchpadRepositoryIdentity;
	path: string;
	entry: ScratchpadEntry | null;
}

export interface ScratchpadSetResult {
	repository: ScratchpadRepositoryIdentity;
	path: string;
	entry: ScratchpadEntry;
	revised: boolean;
	clamped: boolean;
	evicted?: ScratchpadEvictedEntry;
}

export interface ScratchpadRetireResult {
	repository: ScratchpadRepositoryIdentity;
	path: string;
	retired: boolean;
	entry?: ScratchpadEntry;
}

export interface ScratchpadClearResult {
	repository: ScratchpadRepositoryIdentity;
	path: string;
	cleared: boolean;
	wasCorrupt: boolean;
	removedCount: number;
	entry?: ScratchpadEntry;
}

interface ScratchpadPaths {
	repository: ScratchpadRepositoryIdentity;
	stateDir: string;
	memoryDir: string;
	scratchpadDir: string;
	targetPath: string;
	lockPath: string;
}

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
	return (error as NodeJS.ErrnoException | null)?.code;
}

function resolveNowMs(options?: ScratchpadOptions): number {
	const ms = options?.now !== undefined ? options.now.getTime() : Date.now();
	if (!Number.isFinite(ms)) throw new Error("Invalid `now` timestamp for scratchpad operation.");
	return ms;
}

function resolveConfirmedRepository(cwd: string): { repository: ScratchpadRepositoryIdentity; repoKey: string } {
	if (repositoryRoot(cwd) === null) {
		throw new Error(`Scratchpad requires a confirmed Git repository; no Git repository was found for ${cwd}.`);
	}
	const checkout = canonicalCheckout(cwd);
	if (!checkout.trusted) {
		throw new Error(`Scratchpad refused untrusted Git worktree pointer for ${cwd}.`);
	}
	const root = checkout.project;
	const gitOptions = {
		cwd: root,
		env: withoutRepositoryEnv(),
		encoding: "utf8" as const,
		stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
		timeout: 5000,
	};

	let shallowRaw: string;
	try {
		shallowRaw = gitExecFileSync(["rev-parse", "--is-shallow-repository"], gitOptions);
	} catch (error) {
		throw new Error(`Scratchpad could not verify whether Git repository ${root} is shallow: ${errorMessage(error)}`);
	}
	const shallow = shallowRaw.trim();
	if (shallow !== "false") {
		throw new Error(
			`Scratchpad requires a non-shallow Git repository (${root} reported shallow=${shallow || "<empty>"}).`,
		);
	}

	let rootsRaw: string;
	try {
		rootsRaw = gitExecFileSync(["rev-list", "--max-parents=0", "HEAD"], gitOptions);
	} catch (error) {
		throw new Error(
			`Scratchpad could not compute root commit fingerprint for Git repository ${root}: ${errorMessage(error)}`,
		);
	}
	const rootCommits = rootsRaw
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => COMMIT_HASH_PATTERN.test(line))
		.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
	const fingerprint = rootCommits[0];
	if (fingerprint === undefined) {
		throw new Error(
			`Scratchpad requires a Git repository with at least one commit on HEAD (${root} has no root commits).`,
		);
	}

	const repoKey = sha256Hex(`${root}\0${fingerprint}`).slice(0, 32);
	return {
		repository: { kind: "canonical-git-repo", root, fingerprint },
		repoKey,
	};
}

function resolveScratchpadPaths(cwd: string): ScratchpadPaths {
	const { repository, repoKey } = resolveConfirmedRepository(cwd);
	const dirs = resolvePancodeDirs();
	assertPancodeDirLayout(dirs);
	const stateDir = dirs.state;
	const memoryDir = join(stateDir, "memory");
	const scratchpadDir = join(memoryDir, "scratchpad");
	const targetPath = join(scratchpadDir, `${repoKey}.json`);
	const lockPath = `${targetPath}.lock`;
	return { repository, stateDir, memoryDir, scratchpadDir, targetPath, lockPath };
}

function assertStateRootNotRemoved(): void {
	if (stateRootRemoved()) {
		throw new Error("Refused scratchpad write: PanCode state root was removed.");
	}
}

function lstatOrNull(targetPath: string): Stats | null {
	try {
		return lstatSync(targetPath);
	} catch (error) {
		if (errorCode(error) === "ENOENT") return null;
		throw error;
	}
}

function isOwnedByCurrentUser(stat: Stats): boolean {
	return process.getuid === undefined || stat.uid === process.getuid();
}

function assertSharedAncestorDir(dirPath: string, label: string): boolean {
	const stat = lstatOrNull(dirPath);
	if (stat === null) return false;
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(`Unsafe scratchpad ${label} at ${dirPath}: expected a real directory.`);
	}
	if (process.platform !== "win32") {
		if (!isOwnedByCurrentUser(stat)) {
			throw new Error(`Unsafe scratchpad ${label} at ${dirPath}: directory is not owned by the current user.`);
		}
		if ((stat.mode & 0o022) !== 0) {
			throw new Error(
				`Unsafe scratchpad ${label} at ${dirPath}: directory is writable by group or others (mode 0${(stat.mode & 0o777).toString(8)}).`,
			);
		}
	}
	return true;
}

function assertPrivateScratchpadDir(dirPath: string): boolean {
	const stat = lstatOrNull(dirPath);
	if (stat === null) return false;
	if (stat.isSymbolicLink() || !stat.isDirectory()) {
		throw new Error(`Unsafe scratchpad directory at ${dirPath}: expected a real directory.`);
	}
	if (process.platform !== "win32") {
		if (!isOwnedByCurrentUser(stat)) {
			throw new Error(`Unsafe scratchpad directory at ${dirPath}: directory is not owned by the current user.`);
		}
		if ((stat.mode & 0o077) !== 0) {
			throw new Error(
				`Unsafe scratchpad directory at ${dirPath}: expected mode 0700 (got 0${(stat.mode & 0o777).toString(8)}).`,
			);
		}
	}
	return true;
}

function assertLeafFile(filePath: string, label: string, requireStrictMode: boolean): Stats | null {
	const stat = lstatOrNull(filePath);
	if (stat === null) return null;
	if (stat.isSymbolicLink() || !stat.isFile()) {
		throw new Error(`Unsafe scratchpad ${label} at ${filePath}: expected a regular file.`);
	}
	if (process.platform !== "win32") {
		if (!isOwnedByCurrentUser(stat)) {
			throw new Error(`Unsafe scratchpad ${label} at ${filePath}: file is not owned by the current user.`);
		}
		if (requireStrictMode && (stat.mode & 0o077) !== 0) {
			throw new Error(
				`Unsafe scratchpad ${label} at ${filePath}: expected mode 0600 (got 0${(stat.mode & 0o777).toString(8)}).`,
			);
		}
	}
	return stat;
}

function corruptError(targetPath: string, reason: string): Error {
	return new Error(
		`Corrupt scratchpad store at ${targetPath}: ${reason}. Run \`pancode memory scratchpad clear --yes\` to reset it.`,
	);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(record: Record<string, unknown>, expected: ReadonlyArray<string>): boolean {
	const keys = Object.keys(record);
	return keys.length === expected.length && expected.every((key) => Object.hasOwn(record, key));
}

function isValidIsoTimestamp(value: unknown): value is string {
	return typeof value === "string" && ISO_TIMESTAMP_PATTERN.test(value) && Number.isFinite(Date.parse(value));
}

function parseScratchpadStoreFile(
	targetPath: string,
	stat: Stats,
	identity: ScratchpadRepositoryIdentity,
): ScratchpadStoreFile {
	if (stat.size > MAX_FILE_BYTES) {
		throw corruptError(targetPath, `file size ${stat.size} exceeds ${MAX_FILE_BYTES} bytes`);
	}
	const raw = readFileSync(targetPath);
	if (raw.byteLength > MAX_FILE_BYTES) {
		throw corruptError(targetPath, `file size ${raw.byteLength} exceeds ${MAX_FILE_BYTES} bytes`);
	}
	let text: string;
	try {
		text = UTF8_DECODER.decode(raw);
	} catch {
		throw corruptError(targetPath, "file is not valid UTF-8");
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw corruptError(targetPath, `invalid JSON (${errorMessage(error)})`);
	}
	if (!isPlainObject(parsed) || !hasExactKeys(parsed, STORE_KEYS)) {
		throw corruptError(targetPath, "envelope must be a JSON object with exact keys version, repository, entries");
	}
	if (parsed.version !== SCRATCHPAD_VERSION) {
		throw corruptError(targetPath, `unsupported version ${String(parsed.version)}`);
	}
	const repo = parsed.repository;
	if (!isPlainObject(repo) || !hasExactKeys(repo, REPOSITORY_KEYS)) {
		throw corruptError(targetPath, "repository must be a JSON object with exact keys kind, root, fingerprint");
	}
	if (repo.kind !== "canonical-git-repo" || repo.root !== identity.root || repo.fingerprint !== identity.fingerprint) {
		throw corruptError(targetPath, "repository identity does not match the active repository");
	}
	if (!Array.isArray(parsed.entries)) {
		throw corruptError(targetPath, "entries must be an array");
	}
	if (parsed.entries.length > MAX_ENTRIES) {
		throw corruptError(targetPath, `entry count ${parsed.entries.length} exceeds ${MAX_ENTRIES}`);
	}

	const seenIds = new Set<string>();
	const seenKeys = new Set<string>();
	const entries: ScratchpadEntry[] = [];
	for (let index = 0; index < parsed.entries.length; index += 1) {
		const rawEntry = parsed.entries[index];
		if (!isPlainObject(rawEntry) || !hasExactKeys(rawEntry, ENTRY_KEYS)) {
			throw corruptError(
				targetPath,
				`entries[${index}] must be an object with exact keys id, key, text, createdAt, updatedAt, expiresAt`,
			);
		}
		const { id, key, text: entryText, createdAt, updatedAt, expiresAt } = rawEntry;
		if (typeof id !== "string" || !ENTRY_ID_PATTERN.test(id)) {
			throw corruptError(targetPath, `entries[${index}].id is invalid`);
		}
		if (seenIds.has(id)) {
			throw corruptError(targetPath, `duplicate entry id ${id}`);
		}
		seenIds.add(id);
		if (typeof key !== "string" || key.length > MAX_KEY_CHARS || !KEY_PATTERN.test(key)) {
			throw corruptError(targetPath, `entries[${index}].key is invalid`);
		}
		if (seenKeys.has(key)) {
			throw corruptError(targetPath, `duplicate entry key ${key}`);
		}
		seenKeys.add(key);
		if (typeof entryText !== "string" || entryText.trim().length === 0 || entryText.length > MAX_TEXT_CHARS) {
			throw corruptError(targetPath, `entries[${index}].text is invalid`);
		}
		if (!isValidIsoTimestamp(createdAt) || !isValidIsoTimestamp(updatedAt) || !isValidIsoTimestamp(expiresAt)) {
			throw corruptError(targetPath, `entries[${index}] has an invalid ISO-8601 timestamp`);
		}
		entries.push({ id, key, text: entryText, createdAt, updatedAt, expiresAt });
	}

	return {
		version: SCRATCHPAD_VERSION,
		repository: identity,
		entries,
	};
}

function hasNonEnvOpaqueToken(text: string): boolean {
	if (ENV_REF_ONLY_RE.test(text.trim())) return false;
	const stripped = text.replace(ENV_REF_GLOBAL_RE, " ");
	return OPAQUE_TOKEN_RE.test(stripped);
}

function scratchpadEntryHoldsSecret(key: string, text: string): boolean {
	const combined = `${key}: ${text}`;
	if (
		redactForMemoryRoute(key) !== key ||
		redactForMemoryRoute(text) !== text ||
		redactForMemoryRoute(combined) !== combined
	) {
		return true;
	}
	if (operatorStatementHoldsSecret(text) || operatorStatementHoldsSecret(combined)) {
		return true;
	}
	if (PEM_MARKER_RE.test(combined) || JWT_TOKEN_RE.test(combined)) {
		return true;
	}
	if (MULTILINE_SECRET_ASSIGNMENT_RE.test(text) || MULTILINE_SECRET_ASSIGNMENT_RE.test(combined)) {
		return true;
	}
	if (SECRET_NAMED_KEY_RE.test(key) && hasNonEnvOpaqueToken(text)) {
		return true;
	}
	return false;
}

function compareEntriesDesc(left: ScratchpadEntry, right: ScratchpadEntry): number {
	const timeDiff = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
	if (timeDiff !== 0) return timeDiff;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function compareEntriesLru(left: ScratchpadEntry, right: ScratchpadEntry): number {
	const timeDiff = Date.parse(left.updatedAt) - Date.parse(right.updatedAt);
	if (timeDiff !== 0) return timeDiff;
	return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

function filterActiveEntries(entries: ReadonlyArray<ScratchpadEntry>, nowMs: number): ScratchpadEntry[] {
	return entries.filter((entry) => Date.parse(entry.expiresAt) > nowMs);
}

function readActiveEntriesPure(paths: ScratchpadPaths, nowMs: number): ScratchpadEntry[] {
	if (!assertSharedAncestorDir(paths.stateDir, "state root")) return [];
	if (!assertSharedAncestorDir(paths.memoryDir, "memory directory")) return [];
	if (!assertPrivateScratchpadDir(paths.scratchpadDir)) return [];
	const stat = assertLeafFile(paths.targetPath, "store file", true);
	if (stat === null) return [];
	const store = parseScratchpadStoreFile(paths.targetPath, stat, paths.repository);
	return filterActiveEntries(store.entries, nowMs).sort(compareEntriesDesc);
}

function validateSelector(selector: ScratchpadSelector): { field: "id" | "key"; value: string } {
	const hasId = selector.id !== undefined;
	const hasKey = selector.key !== undefined;
	if (hasId === hasKey) {
		throw new Error("Scratchpad selector requires exactly one of `id` or `key`.");
	}
	if (hasId) {
		const id = selector.id as string;
		if (id.trim().length === 0) throw new Error("Scratchpad `id` must be non-empty.");
		return { field: "id", value: id };
	}
	const key = selector.key as string;
	if (key.trim().length === 0) throw new Error("Scratchpad `key` must be non-empty.");
	return { field: "key", value: key };
}

function serializeStoreFile(store: ScratchpadStoreFile): string {
	const json = `${JSON.stringify(store, null, 2)}\n`;
	const bytes = Buffer.byteLength(json, "utf8");
	if (bytes > MAX_FILE_BYTES) {
		throw new Error(`Scratchpad store size (${bytes} bytes) exceeds the ${MAX_FILE_BYTES}-byte limit.`);
	}
	return json;
}

export function listScratchpadEntries(cwd: string, options?: ScratchpadOptions): ScratchpadListResult {
	const nowMs = resolveNowMs(options);
	const paths = resolveScratchpadPaths(cwd);
	const entries = readActiveEntriesPure(paths, nowMs);
	return { repository: paths.repository, path: paths.targetPath, entries };
}

export function getScratchpadEntry(
	cwd: string,
	selector: ScratchpadSelector,
	options?: ScratchpadOptions,
): ScratchpadGetResult {
	const target = validateSelector(selector);
	const nowMs = resolveNowMs(options);
	const paths = resolveScratchpadPaths(cwd);
	const entries = readActiveEntriesPure(paths, nowMs);
	const entry = entries.find((item) => item[target.field] === target.value) ?? null;
	return { repository: paths.repository, path: paths.targetPath, entry };
}

export function exportScratchpadEntries(cwd: string, options?: ScratchpadOptions): ScratchpadStoreFile {
	const nowMs = resolveNowMs(options);
	const paths = resolveScratchpadPaths(cwd);
	const entries = readActiveEntriesPure(paths, nowMs);
	return { version: SCRATCHPAD_VERSION, repository: paths.repository, entries };
}

export async function setScratchpadEntry(
	cwd: string,
	input: ScratchpadSetInput,
	options?: ScratchpadOptions,
): Promise<ScratchpadSetResult> {
	const nowMs = resolveNowMs(options);
	const { key } = input;
	if (typeof key !== "string" || key.length > MAX_KEY_CHARS || !KEY_PATTERN.test(key)) {
		throw new Error(
			`Invalid scratchpad key "${String(key)}": must match ${KEY_PATTERN.source} and be at most ${MAX_KEY_CHARS} characters.`,
		);
	}
	if (typeof input.text !== "string") {
		throw new Error("Invalid scratchpad text: must be a non-empty string.");
	}
	const text = input.text.trim();
	if (text.length === 0 || text.length > MAX_TEXT_CHARS) {
		throw new Error(`Invalid scratchpad text: must be non-empty and at most ${MAX_TEXT_CHARS} characters.`);
	}
	if (scratchpadEntryHoldsSecret(key, text)) {
		throw new Error(SCRATCHPAD_SECRET_REFUSAL);
	}

	let expiresMs = nowMs + DEFAULT_TTL_MS;
	let clamped = false;
	if (input.expiresAt !== undefined) {
		if (!isValidIsoTimestamp(input.expiresAt)) {
			throw new Error(`Invalid scratchpad expiresAt timestamp "${input.expiresAt}": expected an ISO-8601 timestamp.`);
		}
		const requestedMs = Date.parse(input.expiresAt);
		if (requestedMs <= nowMs) {
			throw new Error("Invalid scratchpad expiresAt timestamp: must be in the future.");
		}
		const maxMs = nowMs + MAX_TTL_MS;
		if (requestedMs > maxMs) {
			expiresMs = maxMs;
			clamped = true;
		} else {
			expiresMs = requestedMs;
		}
	}

	const paths = resolveScratchpadPaths(cwd);
	assertStateRootNotRemoved();

	if (!assertSharedAncestorDir(paths.stateDir, "state root")) {
		makeDirectorySync(paths.stateDir, 0o755);
		assertSharedAncestorDir(paths.stateDir, "state root");
	}
	if (!assertSharedAncestorDir(paths.memoryDir, "memory directory")) {
		makeDirectorySync(paths.memoryDir, 0o755);
		assertSharedAncestorDir(paths.memoryDir, "memory directory");
	}
	if (!assertPrivateScratchpadDir(paths.scratchpadDir)) {
		makeDirectorySync(paths.scratchpadDir, 0o700);
		assertPrivateScratchpadDir(paths.scratchpadDir);
	}
	assertLeafFile(paths.lockPath, "lock file", false);
	assertLeafFile(paths.targetPath, "store file", true);

	return withStateFileLock(
		paths.targetPath,
		async () => {
			assertStateRootNotRemoved();
			assertSharedAncestorDir(paths.stateDir, "state root");
			assertSharedAncestorDir(paths.memoryDir, "memory directory");
			assertPrivateScratchpadDir(paths.scratchpadDir);
			const stat = assertLeafFile(paths.targetPath, "store file", true);

			const existing = stat === null ? [] : parseScratchpadStoreFile(paths.targetPath, stat, paths.repository).entries;
			const active = filterActiveEntries(existing, nowMs);
			const nowIso = new Date(nowMs).toISOString();
			const expiresAtIso = new Date(expiresMs).toISOString();

			const existingIndex = active.findIndex((item) => item.key === key);
			let entry: ScratchpadEntry;
			let revised: boolean;
			let evicted: ScratchpadEvictedEntry | undefined;

			if (existingIndex >= 0) {
				const previous = active[existingIndex] as ScratchpadEntry;
				entry = {
					id: previous.id,
					key: previous.key,
					text,
					createdAt: previous.createdAt,
					updatedAt: nowIso,
					expiresAt: expiresAtIso,
				};
				active[existingIndex] = entry;
				revised = true;
			} else {
				revised = false;
				if (active.length >= MAX_ENTRIES) {
					const sortedLru = [...active].sort(compareEntriesLru);
					const victim = sortedLru[0] as ScratchpadEntry;
					const victimIndex = active.findIndex((item) => item.id === victim.id);
					if (victimIndex >= 0) active.splice(victimIndex, 1);
					evicted = { id: victim.id, key: victim.key, updatedAt: victim.updatedAt };
				}
				entry = {
					id: `sp-${randomBytes(8).toString("hex")}`,
					key,
					text,
					createdAt: nowIso,
					updatedAt: nowIso,
					expiresAt: expiresAtIso,
				};
				active.push(entry);
			}

			active.sort(compareEntriesDesc);
			const json = serializeStoreFile({
				version: SCRATCHPAD_VERSION,
				repository: paths.repository,
				entries: active,
			});
			safeResourceWrite(paths.targetPath, json, { encoding: "utf8", mode: 0o600 });

			return {
				repository: paths.repository,
				path: paths.targetPath,
				entry,
				revised,
				clamped,
				...(evicted !== undefined ? { evicted } : {}),
			};
		},
		{ note: "scratchpad:set" },
	);
}

export async function retireScratchpadEntry(
	cwd: string,
	input: ScratchpadSelector,
	options?: ScratchpadOptions,
): Promise<ScratchpadRetireResult> {
	const target = validateSelector(input);
	const nowMs = resolveNowMs(options);
	const paths = resolveScratchpadPaths(cwd);
	assertStateRootNotRemoved();

	if (!assertSharedAncestorDir(paths.stateDir, "state root")) {
		return { repository: paths.repository, path: paths.targetPath, retired: false };
	}
	if (!assertSharedAncestorDir(paths.memoryDir, "memory directory")) {
		return { repository: paths.repository, path: paths.targetPath, retired: false };
	}
	if (!assertPrivateScratchpadDir(paths.scratchpadDir)) {
		return { repository: paths.repository, path: paths.targetPath, retired: false };
	}
	if (assertLeafFile(paths.targetPath, "store file", true) === null) {
		return { repository: paths.repository, path: paths.targetPath, retired: false };
	}
	assertLeafFile(paths.lockPath, "lock file", false);

	return withStateFileLock(
		paths.targetPath,
		async () => {
			assertStateRootNotRemoved();
			if (!assertSharedAncestorDir(paths.stateDir, "state root")) {
				return { repository: paths.repository, path: paths.targetPath, retired: false };
			}
			if (!assertSharedAncestorDir(paths.memoryDir, "memory directory")) {
				return { repository: paths.repository, path: paths.targetPath, retired: false };
			}
			if (!assertPrivateScratchpadDir(paths.scratchpadDir)) {
				return { repository: paths.repository, path: paths.targetPath, retired: false };
			}
			const stat = assertLeafFile(paths.targetPath, "store file", true);
			if (stat === null) {
				return { repository: paths.repository, path: paths.targetPath, retired: false };
			}

			const store = parseScratchpadStoreFile(paths.targetPath, stat, paths.repository);
			const active = filterActiveEntries(store.entries, nowMs);
			const matchIndex = active.findIndex((item) => item[target.field] === target.value);
			if (matchIndex < 0) {
				return { repository: paths.repository, path: paths.targetPath, retired: false };
			}

			const [removed] = active.splice(matchIndex, 1);
			active.sort(compareEntriesDesc);
			const json = serializeStoreFile({
				version: SCRATCHPAD_VERSION,
				repository: paths.repository,
				entries: active,
			});
			safeResourceWrite(paths.targetPath, json, { encoding: "utf8", mode: 0o600 });

			return {
				repository: paths.repository,
				path: paths.targetPath,
				retired: true,
				...(removed !== undefined ? { entry: removed } : {}),
			};
		},
		{ note: "scratchpad:retire" },
	);
}

export async function clearScratchpadEntries(
	cwd: string,
	input: ScratchpadClearInput,
	options?: ScratchpadOptions,
): Promise<ScratchpadClearResult> {
	const hasId = input.id !== undefined;
	const hasKey = input.key !== undefined;
	if (hasId && hasKey) {
		throw new Error("Scratchpad clear accepts at most one of `id` or `key`.");
	}
	if (hasId || hasKey) {
		const result = await retireScratchpadEntry(
			cwd,
			hasId ? { id: input.id as string } : { key: input.key as string },
			options,
		);
		return {
			repository: result.repository,
			path: result.path,
			cleared: result.retired,
			wasCorrupt: false,
			removedCount: result.retired ? 1 : 0,
			...(result.entry !== undefined ? { entry: result.entry } : {}),
		};
	}

	if (input.confirm !== true) {
		throw new Error(
			"Whole-repository scratchpad clear requires explicit confirmation (--yes). Pass `confirm: true` to clear all entries.",
		);
	}

	const paths = resolveScratchpadPaths(cwd);
	assertStateRootNotRemoved();

	const emptyResult: ScratchpadClearResult = {
		repository: paths.repository,
		path: paths.targetPath,
		cleared: false,
		wasCorrupt: false,
		removedCount: 0,
	};
	if (!assertSharedAncestorDir(paths.stateDir, "state root")) return emptyResult;
	if (!assertSharedAncestorDir(paths.memoryDir, "memory directory")) return emptyResult;
	if (!assertPrivateScratchpadDir(paths.scratchpadDir)) return emptyResult;
	if (assertLeafFile(paths.targetPath, "store file", true) === null) return emptyResult;
	assertLeafFile(paths.lockPath, "lock file", false);

	return withStateFileLock(
		paths.targetPath,
		async () => {
			assertStateRootNotRemoved();
			if (!assertSharedAncestorDir(paths.stateDir, "state root")) return emptyResult;
			if (!assertSharedAncestorDir(paths.memoryDir, "memory directory")) return emptyResult;
			if (!assertPrivateScratchpadDir(paths.scratchpadDir)) return emptyResult;
			const stat = assertLeafFile(paths.targetPath, "store file", true);
			if (stat === null) return emptyResult;

			let wasCorrupt = false;
			let removedCount = 0;
			try {
				const store = parseScratchpadStoreFile(paths.targetPath, stat, paths.repository);
				removedCount = store.entries.length;
			} catch {
				wasCorrupt = true;
				removedCount = 0;
			}

			try {
				unlinkSync(paths.targetPath);
			} catch (error) {
				if (errorCode(error) === "ENOENT") return emptyResult;
				throw error;
			}

			return {
				repository: paths.repository,
				path: paths.targetPath,
				cleared: true,
				wasCorrupt,
				removedCount,
			};
		},
		{ note: "scratchpad:clear" },
	);
}
