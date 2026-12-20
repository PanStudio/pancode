// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pre-manifest remote work exporter for Single-Host SSH Recovery v1 (#41, Part 2).
 *
 * Re-attests the remote task worktree, branch, and baseline, enforces
 * `WorkReturnPolicy` (`writeRoots`, `protectedPaths`, `declaredOutputs`),
 * commits ONLY permitted Git paths through `src/core/internal-git-run.ts`
 * (rule 24), streams a binary Git bundle directly into encrypted chunks in
 * `work.bundle.enc` (never writing a plaintext bundle to disk), and writes the
 * encrypted `WorkManifest` plus separate file chunks into `work-files.enc`.
 *
 * Unpermitted, symlinked, unreadable, over-limit, or leftover items are
 * recorded as `unreturned` with `unaccountedWork: true` and are NEVER deleted
 * from the remote checkout.
 */

import { createHash } from "node:crypto";
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { PANCODE_COMMIT_EMAIL, PANCODE_COMMIT_NAME } from "../core/commit-attribution.js";
import { landCommitAttribution } from "../core/git-commit-attribution.js";
import { sha256Hex } from "../core/hash.js";
import { withoutRepositoryEnv } from "../core/internal-git.js";
import { gitExecFileSync, gitSpawn } from "../core/internal-git-run.js";
import {
	EMPTY_SHA256_HEX,
	isPathPermittedByWorkReturn,
	isPathProtectedByWorkReturn,
	normalizeWorkRelativePath,
	parseWorkManifest,
	summarizeWorkManifest,
	WORK_CHUNK_MAX_PLAIN_BYTES,
	WORK_MAX_ENTRIES,
	WORK_MAX_SINGLE_FILE_BYTES,
	WORK_MAX_TOTAL_PLAIN_BYTES,
	WORK_MAX_UNRETURNED,
	type WorkBundleDescriptor,
	type WorkChunkPayload,
	type WorkManifest,
	type WorkManifestEntry,
	type WorkReturnPolicy,
	type WorkSummary,
	type WorkUnreturnedEntry,
	type WorkUnreturnedReasonCode,
} from "../lib/worker-wire/delivery-work.js";
import type { SpoolFaultHook } from "./detach-store.js";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const GIT_TIMEOUT_MS = 60_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const SAFE_PATH_ID_RE = /^[a-zA-Z0-9._:/-]{1,200}$/u;
const SECRET_FILENAME_RE = /(?:token|secret|password|passwd|private[_-]?key|credential|\.env|\.pem|\.key)/iu;
const FALLBACK_COMMITTER_NAME = "PanCode Worker";
const FALLBACK_COMMITTER_EMAIL = PANCODE_COMMIT_EMAIL;

export interface InitialWorkInventory {
	readonly capturedAtMs: number;
	readonly ignoredFingerprints: ReadonlyMap<string, string>;
	readonly untrackedFingerprints: ReadonlyMap<string, string>;
}

export interface ExportRemoteWorkInput {
	deliveryId: string;
	runId: string;
	agentId?: string;
	policy: WorkReturnPolicy;
	initialInventory: InitialWorkInventory | null;
	appendWorkChunk: (file: "work.bundle.enc" | "work-files.enc", chunk: WorkChunkPayload) => void;
	fault?: SpoolFaultHook;
}

interface StatusRecord {
	readonly indexCode: string;
	readonly workCode: string;
	readonly path: string;
	readonly origPath?: string;
}

function cleanGitEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
	return { ...withoutRepositoryEnv(process.env), ...(extra ?? {}) };
}

function runGitUtf8(cwd: string, args: ReadonlyArray<string>, extraEnv?: Record<string, string>): string {
	return gitExecFileSync(["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		env: cleanGitEnv(extraEnv),
		encoding: "utf8",
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: GIT_MAX_BUFFER,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function runGitBuffer(cwd: string, args: ReadonlyArray<string>): Buffer {
	return gitExecFileSync(["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], {
		cwd,
		env: cleanGitEnv(),
		timeout: GIT_TIMEOUT_MS,
		maxBuffer: WORK_MAX_SINGLE_FILE_BYTES + 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function safePathId(rawPath: string): string {
	if (SAFE_PATH_ID_RE.test(rawPath) && !SECRET_FILENAME_RE.test(rawPath) && !rawPath.includes("..")) {
		return rawPath;
	}
	return `path:${sha256Hex(rawPath).slice(0, 16)}`;
}

function fingerprintPath(worktreeRoot: string, relPath: string): string | null {
	try {
		const st = lstatSync(join(worktreeRoot, ...relPath.split("/")), { bigint: true });
		return `${st.mode}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
	} catch {
		return null;
	}
}

/** Parse `git status --porcelain=v1 -uall --ignored=matching -z` NUL-delimited output. */
function parsePorcelainZ(raw: string): StatusRecord[] {
	const tokens = raw.split("\0");
	const out: StatusRecord[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === undefined || token.length < 4) continue;
		const indexCode = token[0] as string;
		const workCode = token[1] as string;
		const filePath = token.slice(3);
		if (indexCode === "R" || indexCode === "C" || workCode === "R" || workCode === "C") {
			const origPath = tokens[i + 1];
			i += 1;
			out.push({
				indexCode,
				workCode,
				path: filePath,
				...(origPath !== undefined ? { origPath } : {}),
			});
		} else {
			out.push({ indexCode, workCode, path: filePath });
		}
	}
	return out;
}

/**
 * Snapshot baseline untracked & ignored files in the remote worktree before the
 * worker executes so newly created ignored leftovers can be detected at export.
 */
export function snapshotInitialWorkInventory(policy: WorkReturnPolicy): InitialWorkInventory | null {
	try {
		const wtStat = lstatSync(policy.worktreePath);
		if (!wtStat.isDirectory()) return null;
		const realTree = realpathSync(policy.worktreePath);
		const raw = runGitUtf8(realTree, ["status", "--porcelain=v1", "-uall", "--ignored=matching", "-z"]);
		const records = parsePorcelainZ(raw);
		const ignoredFingerprints = new Map<string, string>();
		const untrackedFingerprints = new Map<string, string>();
		for (const rec of records) {
			const norm = normalizeWorkRelativePath(rec.path, { allowTrailingSlash: false, rejectGlobs: false });
			if (norm === null) continue;
			const fp = fingerprintPath(realTree, norm);
			if (fp === null) continue;
			if (rec.indexCode === "!" && rec.workCode === "!") ignoredFingerprints.set(norm, fp);
			else if (rec.indexCode === "?" && rec.workCode === "?") untrackedFingerprints.set(norm, fp);
		}
		return { capturedAtMs: Date.now(), ignoredFingerprints, untrackedFingerprints };
	} catch {
		return null;
	}
}

/** Verify no parent segment beneath `realWorktree` is a symlink and inspect the leaf via `lstat`. */
function inspectWorktreeRegularFile(
	realWorktree: string,
	relPath: string,
):
	| { ok: true; absPath: string; mode: number; size: number; fingerprint: string }
	| { ok: false; reason: WorkUnreturnedReasonCode } {
	const segments = relPath.split("/");
	let current = realWorktree;
	for (let i = 0; i < segments.length - 1; i += 1) {
		current = join(current, segments[i] as string);
		try {
			const st = lstatSync(current);
			if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
			if (!st.isDirectory()) return { ok: false, reason: "unsafe_path" };
		} catch {
			return { ok: false, reason: "unreadable" };
		}
	}
	const absPath = join(current, segments[segments.length - 1] as string);
	if (!absPath.startsWith(`${realWorktree}${sep}`)) {
		return { ok: false, reason: "unsafe_path" };
	}
	try {
		const st = lstatSync(absPath, { bigint: true });
		if (st.isSymbolicLink()) return { ok: false, reason: "symlink" };
		if (st.isDirectory()) return { ok: false, reason: "submodule" };
		if (!st.isFile()) return { ok: false, reason: "special_file" };
		const sizeNum = Number(st.size);
		if (!Number.isSafeInteger(sizeNum) || sizeNum < 0 || sizeNum > WORK_MAX_SINGLE_FILE_BYTES) {
			return { ok: false, reason: "oversize" };
		}
		const modeNum = Number(st.mode) & 0o7777;
		return {
			ok: true,
			absPath,
			mode: modeNum,
			size: sizeNum,
			fingerprint: `${st.mode}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`,
		};
	} catch {
		return { ok: false, reason: "unreadable" };
	}
}

/** Hash a regular file safely without following symlinks and detect concurrent modification during read. */
function hashRegularFileStable(
	absPath: string,
	expectedSize: number,
): { ok: true; bytes: number; sha256: string; fingerprint: string } | { ok: false; reason: WorkUnreturnedReasonCode } {
	let fd: number | null = null;
	try {
		fd = openSync(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
		const before = fstatSync(fd, { bigint: true });
		if (!before.isFile()) return { ok: false, reason: "special_file" };
		if (Number(before.size) !== expectedSize) return { ok: false, reason: "changed_during_export" };
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(WORK_CHUNK_MAX_PLAIN_BYTES);
		let total = 0;
		for (;;) {
			const read = readSync(fd, buf, 0, buf.byteLength, null);
			if (read === 0) break;
			total += read;
			if (total > WORK_MAX_SINGLE_FILE_BYTES) return { ok: false, reason: "oversize" };
			hash.update(buf.subarray(0, read));
		}
		const after = fstatSync(fd, { bigint: true });
		if (
			after.ino !== before.ino ||
			after.size !== before.size ||
			after.mtimeNs !== before.mtimeNs ||
			total !== Number(before.size)
		) {
			return { ok: false, reason: "changed_during_export" };
		}
		return {
			ok: true,
			bytes: total,
			sha256: hash.digest("hex"),
			fingerprint: `${after.mode}:${after.ino}:${after.size}:${after.mtimeNs}:${after.ctimeNs}`,
		};
	} catch {
		return { ok: false, reason: "unreadable" };
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Best-effort close.
			}
		}
	}
}

/** Stream one separate file in bounded 48 KiB encrypted chunks and verify its SHA-256 matches the manifest. */
function streamFileChunks(
	absPath: string,
	entryIndex: number,
	expectedBytes: number,
	expectedSha256: string,
	appendWorkChunk: (file: "work.bundle.enc" | "work-files.enc", chunk: WorkChunkPayload) => void,
	fault?: SpoolFaultHook,
): void {
	if (expectedBytes === 0) {
		if (expectedSha256 !== EMPTY_SHA256_HEX) {
			throw new Error(`zero-length file entry ${entryIndex} sha256 mismatch`);
		}
		fault?.("work.chunk", { kind: "file", entryIndex, offset: 0, length: 0 });
		appendWorkChunk("work-files.enc", {
			kind: "file",
			entryIndex,
			offset: 0,
			length: 0,
			contentBase64: "",
		});
		return;
	}
	const fd = openSync(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
	try {
		const hash = createHash("sha256");
		const buf = Buffer.allocUnsafe(WORK_CHUNK_MAX_PLAIN_BYTES);
		let offset = 0;
		for (;;) {
			const read = readSync(fd, buf, 0, buf.byteLength, offset);
			if (read === 0) break;
			const slice = buf.subarray(0, read);
			hash.update(slice);
			fault?.("work.chunk", { kind: "file", entryIndex, offset, length: read });
			appendWorkChunk("work-files.enc", {
				kind: "file",
				entryIndex,
				offset,
				length: read,
				contentBase64: slice.toString("base64"),
			});
			offset += read;
			if (offset > expectedBytes) {
				throw new Error(`file entry ${entryIndex} grew during chunk export`);
			}
		}
		if (offset !== expectedBytes || hash.digest("hex") !== expectedSha256) {
			throw new Error(`file entry ${entryIndex} changed during chunk export`);
		}
	} finally {
		closeSync(fd);
	}
}

/** Stream `git bundle create - refs/heads/<branch> ^<base>` directly into encrypted chunks (never writing plaintext bundle). */
async function streamGitBundleToSpool(input: {
	realWorktree: string;
	branch: string;
	baseCommit: string;
	maxBundleBytes: number;
	appendWorkChunk: (file: "work.bundle.enc" | "work-files.enc", chunk: WorkChunkPayload) => void;
	fault?: SpoolFaultHook;
}): Promise<WorkBundleDescriptor> {
	return new Promise((resolve, reject) => {
		const child = gitSpawn(
			[
				"-C",
				input.realWorktree,
				"-c",
				"core.hooksPath=/dev/null",
				"bundle",
				"create",
				"-",
				`refs/heads/${input.branch}`,
				`^${input.baseCommit}`,
			],
			{
				cwd: input.realWorktree,
				env: cleanGitEnv(),
				stdio: ["ignore", "pipe", "pipe"],
			},
		);
		const hash = createHash("sha256");
		let offset = 0;
		let pending: Buffer = Buffer.alloc(0);
		let stderrText = "";
		let settled = false;

		const fail = (error: Error): void => {
			if (settled) return;
			settled = true;
			try {
				child.kill("SIGKILL");
			} catch {
				// Best-effort child stop.
			}
			reject(error);
		};

		const emitChunk = (slice: Buffer): void => {
			if (slice.byteLength === 0) return;
			if (offset + slice.byteLength > input.maxBundleBytes) {
				fail(new Error(`git bundle exceeds ${input.maxBundleBytes} bytes`));
				return;
			}
			hash.update(slice);
			input.fault?.("work.chunk", { kind: "bundle", offset, length: slice.byteLength });
			input.appendWorkChunk("work.bundle.enc", {
				kind: "bundle",
				offset,
				length: slice.byteLength,
				contentBase64: slice.toString("base64"),
			});
			offset += slice.byteLength;
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			try {
				pending = pending.byteLength === 0 ? chunk : Buffer.concat([pending, chunk]);
				while (pending.byteLength >= WORK_CHUNK_MAX_PLAIN_BYTES) {
					emitChunk(pending.subarray(0, WORK_CHUNK_MAX_PLAIN_BYTES));
					pending = pending.subarray(WORK_CHUNK_MAX_PLAIN_BYTES);
				}
			} catch (err) {
				fail(err instanceof Error ? err : new Error(String(err)));
			}
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrText.length < 1024) stderrText += chunk.toString("utf8");
		});
		child.on("error", (err) => fail(err));
		child.on("close", (code) => {
			if (settled) return;
			if (code !== 0) {
				fail(new Error(`git bundle create failed (exit ${String(code)}): ${stderrText.trim().slice(0, 200)}`));
				return;
			}
			try {
				if (pending.byteLength > 0) {
					emitChunk(pending);
					pending = Buffer.alloc(0);
				}
				if (offset === 0) {
					fail(new Error("git bundle create produced zero bytes"));
					return;
				}
				settled = true;
				resolve({ bytes: offset, sha256: hash.digest("hex") });
			} catch (err) {
				fail(err instanceof Error ? err : new Error(String(err)));
			}
		});
	});
}

function addUnreturned(
	list: WorkUnreturnedEntry[],
	seenKeys: Set<string>,
	rawPath: string,
	reasonCode: WorkUnreturnedReasonCode,
): void {
	if (list.length >= WORK_MAX_UNRETURNED) return;
	const pathId = safePathId(rawPath);
	const key = `${pathId}\0${reasonCode}`;
	if (seenKeys.has(key)) return;
	seenKeys.add(key);
	list.push({ pathId, reasonCode });
}

function verifyWorktreeAndHistory(
	policy: WorkReturnPolicy,
): { ok: true; realWorktree: string; headCommit: string } | { ok: false; reason: WorkUnreturnedReasonCode } {
	try {
		const st = lstatSync(policy.worktreePath);
		if (!st.isDirectory()) return { ok: false, reason: "export_error" };
		const realWorktree = realpathSync(policy.worktreePath);
		const top = realpathSync(runGitUtf8(realWorktree, ["rev-parse", "--show-toplevel"]).trim());
		if (top !== realWorktree) return { ok: false, reason: "unsafe_git_history" };
		const symRef = runGitUtf8(realWorktree, ["symbolic-ref", "HEAD"]).trim();
		if (symRef !== `refs/heads/${policy.branch}`) return { ok: false, reason: "unsafe_git_history" };
		const verifiedBase = runGitUtf8(realWorktree, ["rev-parse", "--verify", `${policy.baseCommit}^{commit}`]).trim();
		if (verifiedBase !== policy.baseCommit) return { ok: false, reason: "unsafe_git_history" };
		const headCommit = runGitUtf8(realWorktree, ["rev-parse", "HEAD"]).trim();
		const mergeBase = runGitUtf8(realWorktree, ["merge-base", policy.baseCommit, headCommit]).trim();
		if (mergeBase !== policy.baseCommit) return { ok: false, reason: "unsafe_git_history" };
		const merges = runGitUtf8(realWorktree, ["rev-list", "--merges", `${policy.baseCommit}..${headCommit}`]).trim();
		if (merges.length > 0) return { ok: false, reason: "unsafe_git_history" };
		if (headCommit !== policy.baseCommit) {
			const touched = runGitUtf8(realWorktree, [
				"log",
				"--format=",
				"--name-only",
				"-z",
				"--no-renames",
				`${policy.baseCommit}..${headCommit}`,
			])
				.split("\0")
				.filter(Boolean);
			for (const rel of touched) {
				if (!isPathPermittedByWorkReturn(rel, policy)) {
					return { ok: false, reason: "unsafe_git_history" };
				}
			}
		}
		return { ok: true, realWorktree, headCommit };
	} catch {
		return { ok: false, reason: "export_error" };
	}
}

function unstageUnpermittedIndexPaths(realWorktree: string, policy: WorkReturnPolicy): void {
	const stagedRaw = runGitUtf8(realWorktree, ["diff", "--cached", "--name-only", "-z", "--no-renames"]);
	const staged = stagedRaw.split("\0").filter(Boolean);
	const unpermitted = staged.filter((p) => !isPathPermittedByWorkReturn(p, policy));
	for (let i = 0; i < unpermitted.length; i += 256) {
		const batch = unpermitted.slice(i, i + 256).map((p) => `:(top,literal)${p}`);
		runGitUtf8(realWorktree, ["reset", "-q", "HEAD", "--", ...batch]);
	}
}

function resolveRemoteCommitEnvAndMessage(
	realWorktree: string,
	runId: string,
	agentId: string | undefined,
): { env: Record<string, string>; message: string } {
	const { authorship, message } = landCommitAttribution(
		realWorktree,
		`PanCode remote task ${runId}`,
		agentId === undefined ? {} : { agentId },
	);
	let committerName = FALLBACK_COMMITTER_NAME;
	let committerEmail = FALLBACK_COMMITTER_EMAIL;
	try {
		const ident = runGitUtf8(realWorktree, ["var", "GIT_COMMITTER_IDENT"]).trim();
		const match = /^(.+?)\s+<([^>]+)>\s+\d+\s+[+-]\d{4}$/u.exec(ident);
		if (match?.[1] && match[2]) {
			committerName = match[1];
			committerEmail = match[2];
		}
	} catch {
		// Remote host may have no user.name/user.email; fall back to PanCode worker committer identity.
	}
	const authorName = authorship !== null ? PANCODE_COMMIT_NAME : committerName;
	const authorEmail = authorship !== null ? PANCODE_COMMIT_EMAIL : committerEmail;
	return {
		env: {
			GIT_AUTHOR_NAME: authorName,
			GIT_AUTHOR_EMAIL: authorEmail,
			GIT_COMMITTER_NAME: committerName,
			GIT_COMMITTER_EMAIL: committerEmail,
		},
		message,
	};
}

interface RawDiffEntry {
	readonly status: string;
	readonly newMode: number;
	readonly newOid: string;
	readonly path: string;
}

/** Parse `git diff --raw --no-renames -z <base> <tip>` entries. */
function parseRawDiffZ(raw: string): RawDiffEntry[] {
	const parts = raw.split("\0");
	const out: RawDiffEntry[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const header = parts[i];
		const relPath = parts[i + 1];
		if (!header || !relPath || !header.startsWith(":")) continue;
		const fields = header.slice(1).split(" ");
		// :<oldMode> <newMode> <oldOid> <newOid> <status>
		if (fields.length < 5) continue;
		const newMode = Number.parseInt(fields[1] as string, 8);
		const newOid = fields[3] as string;
		const status = fields[4] as string;
		out.push({ status, newMode: Number.isFinite(newMode) ? newMode : 0, newOid, path: relPath });
	}
	return out;
}

function writeIncompleteWorkManifest(input: ExportRemoteWorkInput, reasonCode: WorkUnreturnedReasonCode): WorkSummary {
	const manifest: WorkManifest = parseWorkManifest(
		{
			version: 1,
			deliveryId: input.deliveryId,
			baseCommit: input.policy.baseCommit,
			branch: input.policy.branch,
			tip: null,
			bundle: null,
			entries: [],
			unaccountedWork: true,
			unreturned: [{ pathId: "worktree", reasonCode }],
			complete: false,
		},
		"incompleteWorkManifest",
	);
	input.appendWorkChunk("work-files.enc", { kind: "manifest", manifest });
	return summarizeWorkManifest(manifest);
}

/**
 * Perform full pre-manifest remote work inventory, guarded linear commit,
 * streaming encrypted Git bundle export, and encrypted manifest + separate-file
 * export. Always produces a verified `WorkSummary` bound to `FinalSpoolMeta`.
 */
export async function exportRemoteWorkToSpool(input: ExportRemoteWorkInput): Promise<WorkSummary> {
	input.fault?.("work.inventory", { deliveryId: input.deliveryId });
	const attestation = verifyWorktreeAndHistory(input.policy);
	if (!attestation.ok) {
		return writeIncompleteWorkManifest(input, attestation.reason);
	}
	const { realWorktree } = attestation;
	const unreturned: WorkUnreturnedEntry[] = [];
	const seenUnreturned = new Set<string>();
	const declaredSet = new Set(input.policy.declaredOutputs);
	let complete = true;

	const statusRaw = runGitUtf8(realWorktree, ["status", "--porcelain=v1", "-uall", "--ignored=matching", "-z"]);
	const statusRecords = parsePorcelainZ(statusRaw);

	// Detect case collisions across all observed candidate paths + declared outputs.
	const lowerToCanonical = new Map<string, string>();
	const collidingPaths = new Set<string>();
	const trackCase = (rel: string): void => {
		const lower = rel.toLowerCase();
		const existing = lowerToCanonical.get(lower);
		if (existing !== undefined && existing !== rel) {
			collidingPaths.add(existing);
			collidingPaths.add(rel);
		} else {
			lowerToCanonical.set(lower, rel);
		}
	};
	for (const rec of statusRecords) {
		const norm = normalizeWorkRelativePath(rec.path, { allowTrailingSlash: false, rejectGlobs: false });
		if (norm !== null) trackCase(norm);
		if (rec.origPath !== undefined) {
			const origNorm = normalizeWorkRelativePath(rec.origPath, { allowTrailingSlash: false, rejectGlobs: false });
			if (origNorm !== null) trackCase(origNorm);
		}
	}
	for (const out of input.policy.declaredOutputs) trackCase(out);

	const permittedGitStagePaths = new Set<string>();
	const permittedGitDeletePaths = new Set<string>();
	const inspectedFingerprints = new Map<string, string>();

	for (const rec of statusRecords) {
		const isIgnored = rec.indexCode === "!" && rec.workCode === "!";
		const isDelete = rec.workCode === "D" || (rec.indexCode === "D" && rec.workCode === " ");
		const norm = normalizeWorkRelativePath(rec.path, { allowTrailingSlash: false, rejectGlobs: false });
		if (norm === null) {
			addUnreturned(unreturned, seenUnreturned, rec.path, "unsafe_path");
			continue;
		}
		if (collidingPaths.has(norm)) {
			addUnreturned(unreturned, seenUnreturned, norm, "case_collision");
			continue;
		}
		// Ignored files are excluded from Git staging; only declared outputs or pre-existing unchanged ignored files pass.
		if (isIgnored) {
			if (declaredSet.has(norm)) continue;
			const currentFp = fingerprintPath(realWorktree, norm);
			const initialFp = input.initialInventory?.ignoredFingerprints.get(norm);
			if (initialFp !== undefined && currentFp === initialFp) continue;
			addUnreturned(unreturned, seenUnreturned, norm, "unapproved_leftover");
			continue;
		}
		// Validate both sides of renames/copies before permitting either side.
		if (rec.origPath !== undefined) {
			const origNorm = normalizeWorkRelativePath(rec.origPath, { allowTrailingSlash: false, rejectGlobs: false });
			if (origNorm === null) {
				addUnreturned(unreturned, seenUnreturned, rec.origPath, "unsafe_path");
				continue;
			}
			if (isPathProtectedByWorkReturn(origNorm, input.policy.protectedPaths)) {
				addUnreturned(unreturned, seenUnreturned, origNorm, "protected_path");
				continue;
			}
			if (!isPathPermittedByWorkReturn(origNorm, input.policy)) {
				addUnreturned(unreturned, seenUnreturned, origNorm, "outside_write_roots");
				continue;
			}
		}
		if (isPathProtectedByWorkReturn(norm, input.policy.protectedPaths)) {
			addUnreturned(unreturned, seenUnreturned, norm, "protected_path");
			continue;
		}
		if (!isPathPermittedByWorkReturn(norm, input.policy)) {
			addUnreturned(unreturned, seenUnreturned, norm, "outside_write_roots");
			continue;
		}
		if (isDelete) {
			permittedGitDeletePaths.add(norm);
			continue;
		}
		const check = inspectWorktreeRegularFile(realWorktree, norm);
		if (!check.ok) {
			addUnreturned(unreturned, seenUnreturned, norm, check.reason);
			continue;
		}
		inspectedFingerprints.set(norm, check.fingerprint);
		permittedGitStagePaths.add(norm);
		if (rec.origPath !== undefined) {
			const origNorm = normalizeWorkRelativePath(rec.origPath, { allowTrailingSlash: false, rejectGlobs: false });
			if (origNorm !== null) permittedGitDeletePaths.add(origNorm);
		}
	}

	input.fault?.("work.export", { deliveryId: input.deliveryId });

	// Stage ONLY permitted paths after removing any unpermitted staged entries from the index (checkout files preserved).
	unstageUnpermittedIndexPaths(realWorktree, input.policy);
	const stageList = [...permittedGitStagePaths].sort();
	for (let i = 0; i < stageList.length; i += 256) {
		const batch = stageList.slice(i, i + 256).map((p) => `:(top,literal)${p}`);
		runGitUtf8(realWorktree, ["add", "--", ...batch]);
	}
	const deleteList = [...permittedGitDeletePaths].sort();
	for (let i = 0; i < deleteList.length; i += 256) {
		const batch = deleteList.slice(i, i + 256).map((p) => `:(top,literal)${p}`);
		runGitUtf8(realWorktree, ["add", "-u", "--", ...batch]);
	}
	// Re-verify nothing unpermitted remains in index before committing.
	unstageUnpermittedIndexPaths(realWorktree, input.policy);

	const stagedNow = runGitUtf8(realWorktree, ["diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean);
	if (stagedNow.length > 0) {
		const { env, message } = resolveRemoteCommitEnvAndMessage(realWorktree, input.runId, input.agentId);
		runGitUtf8(realWorktree, ["commit", "--no-verify", "-m", message], env);
	}

	// Re-attest history after commit.
	const postAttest = verifyWorktreeAndHistory(input.policy);
	if (!postAttest.ok) {
		return writeIncompleteWorkManifest(input, postAttest.reason);
	}
	const tipCommit = postAttest.headCommit === input.policy.baseCommit ? null : postAttest.headCommit;

	// Build git entries from committed diff against baseCommit.
	const entryByPath = new Map<string, WorkManifestEntry>();
	let separateFileTotalBytes = 0;
	if (tipCommit !== null) {
		const rawDiff = runGitUtf8(realWorktree, ["diff", "--raw", "--no-renames", "-z", input.policy.baseCommit, tipCommit]);
		const diffEntries = parseRawDiffZ(rawDiff);
		for (const item of diffEntries) {
			const norm = normalizeWorkRelativePath(item.path, { allowTrailingSlash: false, rejectGlobs: false });
			if (norm === null || !isPathPermittedByWorkReturn(norm, input.policy)) {
				return writeIncompleteWorkManifest(input, "unsafe_git_history");
			}
			if (entryByPath.size >= WORK_MAX_ENTRIES) {
				addUnreturned(unreturned, seenUnreturned, norm, "over_count");
				complete = false;
				continue;
			}
			if (item.status === "D") {
				entryByPath.set(norm, {
					path: norm,
					kind: "delete",
					mode: 0,
					bytes: 0,
					sha256: EMPTY_SHA256_HEX,
					source: "git",
				});
				continue;
			}
			if (item.newMode === 0o160000) {
				return writeIncompleteWorkManifest(input, "submodule");
			}
			const blob = runGitBuffer(realWorktree, ["cat-file", "blob", item.newOid]);
			if (blob.byteLength > WORK_MAX_SINGLE_FILE_BYTES) {
				addUnreturned(unreturned, seenUnreturned, norm, "oversize");
				complete = false;
				continue;
			}
			entryByPath.set(norm, {
				path: norm,
				kind: item.status === "A" ? "add" : "modify",
				mode: item.newMode,
				bytes: blob.byteLength,
				sha256: sha256Hex(blob),
				source: "git",
			});
		}
	}

	// Capture declared outputs that are not already carried in the Git diff (e.g. gitignored/non-Git outputs).
	const separateFilePlan: Array<{ path: string; absPath: string; entry: WorkManifestEntry; fingerprint: string }> = [];
	for (const declared of input.policy.declaredOutputs) {
		if (entryByPath.has(declared)) {
			// Verify the committed declared output was not mutated after staging.
			const prevFp = inspectedFingerprints.get(declared);
			const nowFp = fingerprintPath(realWorktree, declared);
			if (prevFp !== undefined && nowFp !== prevFp) {
				addUnreturned(unreturned, seenUnreturned, declared, "changed_during_export");
				complete = false;
			}
			continue;
		}
		if (collidingPaths.has(declared)) {
			addUnreturned(unreturned, seenUnreturned, declared, "case_collision");
			complete = false;
			continue;
		}
		const inspected = inspectWorktreeRegularFile(realWorktree, declared);
		if (!inspected.ok) {
			const missing = fingerprintPath(realWorktree, declared) === null;
			addUnreturned(unreturned, seenUnreturned, declared, missing ? "missing_declared_output" : inspected.reason);
			complete = false;
			continue;
		}
		const hashed = hashRegularFileStable(inspected.absPath, inspected.size);
		if (!hashed.ok) {
			addUnreturned(unreturned, seenUnreturned, declared, hashed.reason);
			complete = false;
			continue;
		}
		if (entryByPath.size >= WORK_MAX_ENTRIES) {
			addUnreturned(unreturned, seenUnreturned, declared, "over_count");
			complete = false;
			continue;
		}
		if (separateFileTotalBytes + hashed.bytes > WORK_MAX_TOTAL_PLAIN_BYTES) {
			addUnreturned(unreturned, seenUnreturned, declared, "oversize");
			complete = false;
			continue;
		}
		const entry: WorkManifestEntry = {
			path: declared,
			kind: "output",
			mode: inspected.mode,
			bytes: hashed.bytes,
			sha256: hashed.sha256,
			source: "files",
		};
		entryByPath.set(declared, entry);
		separateFileTotalBytes += hashed.bytes;
		separateFilePlan.push({ path: declared, absPath: inspected.absPath, entry, fingerprint: hashed.fingerprint });
	}

	// Stream Git bundle BEFORE writing `work-files.enc` so the single `work` sequence flows bundle -> files.
	let bundleDescriptor: WorkBundleDescriptor | null = null;
	if (tipCommit !== null) {
		const maxBundleBytes = Math.min(WORK_MAX_SINGLE_FILE_BYTES, WORK_MAX_TOTAL_PLAIN_BYTES - separateFileTotalBytes);
		if (maxBundleBytes <= 0) {
			return writeIncompleteWorkManifest(input, "oversize");
		}
		bundleDescriptor = await streamGitBundleToSpool({
			realWorktree,
			branch: input.policy.branch,
			baseCommit: input.policy.baseCommit,
			maxBundleBytes,
			appendWorkChunk: input.appendWorkChunk,
			...(input.fault !== undefined ? { fault: input.fault } : {}),
		});
	}

	// Second inventory reconciliation before finalizing manifest to detect concurrent changes or new leftovers.
	const postStatusRaw = runGitUtf8(realWorktree, ["status", "--porcelain=v1", "-uall", "--ignored=matching", "-z"]);
	for (const rec of parsePorcelainZ(postStatusRaw)) {
		const norm = normalizeWorkRelativePath(rec.path, { allowTrailingSlash: false, rejectGlobs: false });
		if (norm === null) {
			addUnreturned(unreturned, seenUnreturned, rec.path, "unsafe_path");
			continue;
		}
		if (rec.indexCode === "!" && rec.workCode === "!") {
			if (declaredSet.has(norm)) continue;
			const currentFp = fingerprintPath(realWorktree, norm);
			const initialFp = input.initialInventory?.ignoredFingerprints.get(norm);
			if (initialFp !== undefined && currentFp === initialFp) continue;
			addUnreturned(unreturned, seenUnreturned, norm, "unapproved_leftover");
			continue;
		}
		// Any remaining dirty tracked or untracked file not exported cleanly is unaccounted.
		if (entryByPath.has(norm)) {
			addUnreturned(unreturned, seenUnreturned, norm, "changed_during_export");
			complete = false;
		} else if (!isPathPermittedByWorkReturn(norm, input.policy)) {
			const reason: WorkUnreturnedReasonCode = isPathProtectedByWorkReturn(norm, input.policy.protectedPaths)
				? "protected_path"
				: "outside_write_roots";
			addUnreturned(unreturned, seenUnreturned, norm, reason);
		} else {
			addUnreturned(unreturned, seenUnreturned, norm, "unapproved_leftover");
		}
	}

	// Verify separate files did not change before writing the manifest.
	for (const item of separateFilePlan) {
		const nowFp = fingerprintPath(realWorktree, item.path);
		if (nowFp !== item.fingerprint) {
			addUnreturned(unreturned, seenUnreturned, item.path, "changed_during_export");
			entryByPath.delete(item.path);
			complete = false;
		}
	}

	const sortedEntries = [...entryByPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	const indexByPath = new Map<string, number>();
	for (let i = 0; i < sortedEntries.length; i += 1) {
		indexByPath.set((sortedEntries[i] as WorkManifestEntry).path, i);
	}

	const unaccountedWork = unreturned.length > 0;
	const manifest: WorkManifest = parseWorkManifest(
		{
			version: 1,
			deliveryId: input.deliveryId,
			baseCommit: input.policy.baseCommit,
			branch: input.policy.branch,
			tip: tipCommit,
			bundle: bundleDescriptor,
			entries: sortedEntries,
			unaccountedWork,
			unreturned,
			complete,
		},
		"workManifest",
	);

	// First record of `work-files.enc` is always the encrypted manifest.
	input.appendWorkChunk("work-files.enc", { kind: "manifest", manifest });

	// Follow with 48 KiB encrypted file chunks for each `source: "files"` entry in manifest order.
	const orderedSeparateFiles = separateFilePlan
		.map((item) => ({ item, entryIndex: indexByPath.get(item.path) }))
		.filter(
			(pair): pair is { item: (typeof separateFilePlan)[number]; entryIndex: number } => pair.entryIndex !== undefined,
		)
		.sort((a, b) => a.entryIndex - b.entryIndex);
	for (const { item, entryIndex } of orderedSeparateFiles) {
		streamFileChunks(item.absPath, entryIndex, item.entry.bytes, item.entry.sha256, input.appendWorkChunk, input.fault);
	}

	return summarizeWorkManifest(manifest);
}
