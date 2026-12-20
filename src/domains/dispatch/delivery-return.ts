// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Local work-artifact decryption, bundle verification, private returned-file
 * staging, and write-ahead apply/reconcile transaction (`runs/<runId>/apply-intent.json`)
 * for Single-Host SSH Recovery v1 (#41, Part 2).
 *
 * Zero post-run SSH Git fetches: all Git work is imported strictly from verified
 * local encrypted spool artifacts through `src/core/internal-git-run.ts` (Rule 24).
 */

import { randomBytes } from "node:crypto";
import { existsSync, constants as fsConstants, lstatSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { sha256Hex } from "../../core/hash.js";
import { gitExecFileSync, gitVia } from "../../core/internal-git-run.js";
import { writeRootsCover } from "../../core/path-boundary.js";
import { relativePathEscapes } from "../../core/path-containment.js";
import { runCommandVector } from "../../core/safe-exec.js";
import { isRecord } from "../../core/type-guards.js";
import {
	DELIVERY_ID_RE,
	type DeliveryKeys,
	parseStrictJsonObject,
	SHA256_HEX_RE,
} from "../../lib/worker-wire/delivery-codec.js";
import {
	computeWorkManifestDigest,
	EMPTY_SHA256_HEX,
	isPathPermittedByWorkReturn,
	normalizeWorkRelativePath,
	parseWorkChunkPayload,
	parseWorkManifest,
	validateWorkReturnPolicy,
	type WorkManifest,
	type WorkManifestEntry,
	type WorkReturnPolicy,
	type WorkUnreturnedEntry,
} from "../../lib/worker-wire/delivery-work.js";
import { DETACH_RUN_ID_RE } from "../../lib/worker-wire/spec-contract.js";
import type { TaskWorktree } from "../../tools/task-worktree.js";
import { type ReconstructedStage, reconstructContiguousCursors } from "./delivery-stage.js";
import {
	type DeliveryFaultHook,
	ensureOwnedPrivateDirSync,
	type HomeDeliveryIo,
	homeDeliveryPaths,
	readOwnedRegularFileSync,
	resolveHomeDeliveryIo,
	writeAtomicHomeFileSync,
} from "./delivery-state.js";

const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
const APPLY_INTENT_PHASES = ["planned", "applied", "held"] as const;
const APPLY_INTENT_FILE_STATES = ["pending", "applied", "held"] as const;

export type ApplyIntentPhase = (typeof APPLY_INTENT_PHASES)[number];
export type ApplyIntentFileState = (typeof APPLY_INTENT_FILE_STATES)[number];

export interface DeliveryGitResult {
	exitCode: number;
	stdout: string;
	stderr: string;
}

/** Injectable Git runner; production defaults strictly to `gitVia` (`src/core/internal-git-run.ts`, Rule 24). */
export type DeliveryGitRunner = (cwd: string, args: ReadonlyArray<string>) => Promise<DeliveryGitResult>;

export interface AssembleStagedWorkInput {
	stateDir: string;
	runId: string;
	deliveryId: string;
	keys: DeliveryKeys;
	expectedManifest?: WorkManifest;
}

export interface AssembledStagedWork {
	manifest: WorkManifest;
	bundleBytes: Buffer | null;
	filePayloads: Map<string, Buffer>;
	reconstructed: ReconstructedStage;
}

export interface StagedReturnedFile {
	pathId: string;
	relPath: string;
	stagedPath: string;
	bytes: number;
	sha256: string;
	mode: number;
}

export interface ImportStagedWorkBundleInput {
	stateDir: string;
	runId: string;
	deliveryId: string;
	worktree: Pick<TaskWorktree, "root" | "runId" | "path" | "branch" | "base">;
	policy: WorkReturnPolicy;
	manifest: WorkManifest;
	bundleBytes: Buffer | null;
	filePayloads: ReadonlyMap<string, Buffer>;
	writeRoots: ReadonlyArray<string>;
	protectedPaths: ReadonlyArray<string>;
	runGit?: DeliveryGitRunner;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}

export interface ImportStagedWorkBundleResult {
	ref: string;
	base: string;
	tip: string;
	hasGitChanges: boolean;
	changedPaths: string[];
	stagedFiles: StagedReturnedFile[];
	returnedFilesDir: string | null;
	unaccountedWork: boolean;
	unreturned: ReadonlyArray<WorkUnreturnedEntry>;
	complete: boolean;
	alreadyAtTip: boolean;
}

export interface ApplyIntentFileEntry {
	pathId: string;
	relPath: string;
	beforeHash: string | null;
	afterHash: string;
	state: ApplyIntentFileState;
}

export interface ApplyIntentRecord {
	version: 1;
	runId: string;
	deliveryId: string;
	rootDigest: string;
	base: string;
	tip: string;
	ref: string;
	worktreePath: string;
	branch: string;
	expectedHead: string;
	expectedTree: string;
	targetTree: string;
	policyDigest: string;
	files: ApplyIntentFileEntry[];
	phase: ApplyIntentPhase;
	reason?: string;
}

export interface ApplyOrReconcileStagedWorkInput {
	stateDir: string;
	runId: string;
	deliveryId: string;
	rootDigest: string;
	worktree: Pick<TaskWorktree, "root" | "runId" | "path" | "branch" | "base">;
	tip: string;
	ref: string;
	manifest: WorkManifest;
	filePayloads: ReadonlyMap<string, Buffer>;
	policyDigest: string;
	/** When false (failure, cancel, unaccounted work, incomplete), hold cleanly without mutating the worktree. */
	allowMutate?: boolean;
	holdReason?: string;
	writeRoots?: ReadonlyArray<string>;
	protectedPaths?: ReadonlyArray<string>;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
	runGit?: DeliveryGitRunner;
}

export interface ApplyOrReconcileStagedWorkResult {
	phase: "applied" | "held";
	intent: ApplyIntentRecord;
	alreadyApplied: boolean;
	reason?: string;
}

async function defaultDeliveryGitRunner(cwd: string, args: ReadonlyArray<string>): Promise<DeliveryGitResult> {
	const result = await gitVia(runCommandVector, ["-C", cwd, "-c", "core.hooksPath=/dev/null", ...args], {
		timeoutMs: 60_000,
		maxOutputBytes: 4 * 1024 * 1024,
	});
	return {
		exitCode: result.exitCode ?? 1,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

async function requireGit(
	runGit: DeliveryGitRunner,
	cwd: string,
	args: ReadonlyArray<string>,
	label: string,
): Promise<string> {
	const res = await runGit(cwd, args);
	if (res.exitCode !== 0) {
		throw new Error(`SSH work return (${label}): ${res.stderr.trim() || `git exited ${res.exitCode}`}`);
	}
	return res.stdout;
}

function stablePathId(relPath: string): string {
	return `file:${sha256Hex(relPath).slice(0, 16)}`;
}

function assertExactKeys(record: Record<string, unknown>, allowed: ReadonlyArray<string>, source: string): void {
	for (const key of Object.keys(record)) {
		if (!allowed.includes(key)) throw new Error(`${source}.${key} is unknown`);
	}
}

function parseApplyIntentFileEntry(value: unknown, source: string): ApplyIntentFileEntry {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(value, ["pathId", "relPath", "beforeHash", "afterHash", "state"], source);
	if (typeof value.pathId !== "string" || value.pathId.length === 0 || value.pathId.length > 256) {
		throw new Error(`${source}.pathId is invalid`);
	}
	if (typeof value.relPath !== "string") throw new Error(`${source}.relPath must be a string`);
	const relPath = normalizeWorkRelativePath(value.relPath, { allowTrailingSlash: false, rejectGlobs: false });
	if (relPath === null) throw new Error(`${source}.relPath is not a canonical relative path`);
	const beforeHash =
		value.beforeHash === null
			? null
			: typeof value.beforeHash === "string" && SHA256_HEX_RE.test(value.beforeHash)
				? value.beforeHash
				: (() => {
						throw new Error(`${source}.beforeHash must be null or a sha256 hex digest`);
					})();
	if (typeof value.afterHash !== "string" || !SHA256_HEX_RE.test(value.afterHash)) {
		throw new Error(`${source}.afterHash must be a sha256 hex digest`);
	}
	if (typeof value.state !== "string" || !(APPLY_INTENT_FILE_STATES as ReadonlyArray<string>).includes(value.state)) {
		throw new Error(`${source}.state is invalid`);
	}
	return {
		pathId: value.pathId,
		relPath,
		beforeHash,
		afterHash: value.afterHash,
		state: value.state as ApplyIntentFileState,
	};
}

function parseApplyIntentRecord(value: unknown, source = "apply-intent.json"): ApplyIntentRecord {
	if (!isRecord(value)) throw new Error(`${source} must be an object`);
	assertExactKeys(
		value,
		[
			"version",
			"runId",
			"deliveryId",
			"rootDigest",
			"base",
			"tip",
			"ref",
			"worktreePath",
			"branch",
			"expectedHead",
			"expectedTree",
			"targetTree",
			"policyDigest",
			"files",
			"phase",
			"reason",
		],
		source,
	);
	if (value.version !== 1) throw new Error(`${source}.version must be 1`);
	if (typeof value.runId !== "string" || !DETACH_RUN_ID_RE.test(value.runId)) {
		throw new Error(`${source}.runId is invalid`);
	}
	if (typeof value.deliveryId !== "string" || !DELIVERY_ID_RE.test(value.deliveryId)) {
		throw new Error(`${source}.deliveryId is invalid`);
	}
	if (typeof value.rootDigest !== "string" || !SHA256_HEX_RE.test(value.rootDigest)) {
		throw new Error(`${source}.rootDigest must be a sha256 hex digest`);
	}
	for (const oidField of ["base", "tip", "expectedHead", "expectedTree", "targetTree"] as const) {
		const raw = value[oidField];
		if (typeof raw !== "string" || !GIT_OID_RE.test(raw)) {
			throw new Error(`${source}.${oidField} must be a lowercase hex Git OID`);
		}
	}
	if (typeof value.ref !== "string" || value.ref.length === 0 || value.ref.length > 512) {
		throw new Error(`${source}.ref is invalid`);
	}
	if (typeof value.worktreePath !== "string" || value.worktreePath.length === 0 || value.worktreePath.length > 2048) {
		throw new Error(`${source}.worktreePath is invalid`);
	}
	if (typeof value.branch !== "string" || value.branch.length === 0 || value.branch.length > 256) {
		throw new Error(`${source}.branch is invalid`);
	}
	if (typeof value.policyDigest !== "string" || !SHA256_HEX_RE.test(value.policyDigest)) {
		throw new Error(`${source}.policyDigest must be a sha256 hex digest`);
	}
	if (!Array.isArray(value.files)) throw new Error(`${source}.files must be an array`);
	const files = value.files.map((item, idx) => parseApplyIntentFileEntry(item, `${source}.files[${idx}]`));
	if (typeof value.phase !== "string" || !(APPLY_INTENT_PHASES as ReadonlyArray<string>).includes(value.phase)) {
		throw new Error(`${source}.phase is invalid`);
	}
	if (value.reason !== undefined && (typeof value.reason !== "string" || value.reason.length > 1024)) {
		throw new Error(`${source}.reason must be a bounded string`);
	}
	return {
		version: 1,
		runId: value.runId,
		deliveryId: value.deliveryId,
		rootDigest: value.rootDigest,
		base: value.base as string,
		tip: value.tip as string,
		ref: value.ref,
		worktreePath: value.worktreePath,
		branch: value.branch,
		expectedHead: value.expectedHead as string,
		expectedTree: value.expectedTree as string,
		targetTree: value.targetTree as string,
		policyDigest: value.policyDigest,
		files,
		phase: value.phase as ApplyIntentPhase,
		...(value.reason !== undefined ? { reason: value.reason } : {}),
	};
}

/** Read and validate `runs/<runId>/apply-intent.json`, returning null if absent. */
export function readApplyIntent(stateDir: string, runId: string): ApplyIntentRecord | null {
	const paths = homeDeliveryPaths(stateDir, runId);
	if (!existsSync(paths.applyIntentPath)) return null;
	const raw = readOwnedRegularFileSync(paths.applyIntentPath).toString("utf8").trim();
	const parsed = parseStrictJsonObject(raw, "apply-intent.json");
	const record = parseApplyIntentRecord(parsed, "apply-intent.json");
	if (record.runId !== runId) {
		throw new Error(`apply-intent.json runId '${record.runId}' disagrees with directory runId '${runId}'`);
	}
	return record;
}

function writeApplyIntent(
	stateDir: string,
	record: ApplyIntentRecord,
	io: HomeDeliveryIo,
	fault?: DeliveryFaultHook,
	faultPrefix = "apply.intent",
): ApplyIntentRecord {
	const validated = parseApplyIntentRecord(record, "apply-intent.json");
	const paths = homeDeliveryPaths(stateDir, validated.runId);
	writeAtomicHomeFileSync(paths.applyIntentPath, `${JSON.stringify(validated, null, "\t")}\n`, io, fault, faultPrefix);
	return validated;
}

/**
 * Decrypt and assemble staged work artifacts from `runs/<runId>/stage/<deliveryId>/work/*.rec`:
 *   - Reconstructs `work.bundle.enc` chunks into exact binary bundle bytes, verifying `bytes` and `sha256`.
 *   - Parses `work-files.enc` record 0 as `WorkManifest` and remaining file chunks into `filePayloads`,
 *     verifying every entry's `bytes` and `sha256` against `WorkManifest`.
 */
export function assembleStagedWorkArtifacts(input: AssembleStagedWorkInput): AssembledStagedWork {
	if (!DELIVERY_ID_RE.test(input.deliveryId)) {
		throw new Error("assembleStagedWorkArtifacts: invalid deliveryId");
	}
	const reconstructed = reconstructContiguousCursors(input.stateDir, input.runId, input.deliveryId, input.keys);
	if (reconstructed.corrupt !== null) {
		throw new Error(
			`corrupt staged work record (${reconstructed.corrupt.lane}#${reconstructed.corrupt.seq}): ${reconstructed.corrupt.reason}`,
		);
	}
	if (reconstructed.extraRecords.length > 0) {
		const first = reconstructed.extraRecords[0];
		throw new Error(`unexpected extra staged record (${first?.lane}#${first?.seq})`);
	}
	if (reconstructed.workFileRecords.length < 1) {
		throw new Error("staged work delivery is missing encrypted WorkManifest");
	}

	const firstFileRec = reconstructed.workFileRecords[0];
	if (firstFileRec === undefined) {
		throw new Error("staged work delivery is missing encrypted WorkManifest");
	}
	const firstChunk = parseWorkChunkPayload(
		parseStrictJsonObject(firstFileRec.plaintext.toString("utf8").trim(), "work-files#0"),
		"work-files#0",
	);
	if (firstChunk.kind !== "manifest") {
		throw new Error("first work-files record is not a WorkManifest");
	}
	const manifest = firstChunk.manifest;
	if (manifest.deliveryId !== input.deliveryId) {
		throw new Error("WorkManifest deliveryId mismatch");
	}
	if (
		input.expectedManifest !== undefined &&
		computeWorkManifestDigest(manifest) !== computeWorkManifestDigest(input.expectedManifest)
	) {
		throw new Error("assembled WorkManifest digest disagrees with verified metadata");
	}

	let bundleBytes: Buffer | null = null;
	if (manifest.bundle === null) {
		if (reconstructed.workBundleRecords.length !== 0) {
			throw new Error("unexpected bundle chunks present when WorkManifest.bundle is null");
		}
	} else {
		const chunks: Buffer[] = [];
		let offset = 0;
		for (const rec of reconstructed.workBundleRecords) {
			const chunk = parseWorkChunkPayload(
				parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work.bundle#${rec.seq}`),
				`work.bundle#${rec.seq}`,
			);
			if (chunk.kind !== "bundle") {
				throw new Error(`work.bundle record #${rec.seq} is not a bundle chunk`);
			}
			if (chunk.offset !== offset) {
				throw new Error(`work.bundle chunk #${rec.seq} offset ${chunk.offset} disagrees with expected ${offset}`);
			}
			const decoded = Buffer.from(chunk.contentBase64, "base64");
			chunks.push(decoded);
			offset += decoded.byteLength;
		}
		bundleBytes = Buffer.concat(chunks, offset);
		if (bundleBytes.byteLength !== manifest.bundle.bytes) {
			throw new Error(
				`assembled git bundle bytes ${bundleBytes.byteLength} disagrees with manifest ${manifest.bundle.bytes}`,
			);
		}
		if (sha256Hex(bundleBytes) !== manifest.bundle.sha256) {
			throw new Error("assembled git bundle sha256 disagrees with WorkManifest");
		}
	}

	const collectors = new Map<number, { entry: WorkManifestEntry; offset: number; chunks: Buffer[] }>();
	for (let idx = 0; idx < manifest.entries.length; idx += 1) {
		const entry = manifest.entries[idx];
		if (entry !== undefined && entry.source === "files") {
			collectors.set(idx, { entry, offset: 0, chunks: [] });
		}
	}

	for (let i = 1; i < reconstructed.workFileRecords.length; i += 1) {
		const rec = reconstructed.workFileRecords[i];
		if (rec === undefined) continue;
		const chunk = parseWorkChunkPayload(
			parseStrictJsonObject(rec.plaintext.toString("utf8").trim(), `work-files#${rec.seq}`),
			`work-files#${rec.seq}`,
		);
		if (chunk.kind !== "file") {
			throw new Error(`work-files record #${rec.seq} must be a file chunk`);
		}
		const collector = collectors.get(chunk.entryIndex);
		if (collector === undefined) {
			throw new Error(`work-files chunk #${rec.seq} references non-file entryIndex ${chunk.entryIndex}`);
		}
		if (chunk.offset !== collector.offset) {
			throw new Error(`work-files chunk #${rec.seq} offset ${chunk.offset} disagrees with expected ${collector.offset}`);
		}
		const decoded = Buffer.from(chunk.contentBase64, "base64");
		collector.chunks.push(decoded);
		collector.offset += decoded.byteLength;
	}

	const filePayloads = new Map<string, Buffer>();
	for (const { entry, offset, chunks } of collectors.values()) {
		const payload = Buffer.concat(chunks, offset);
		if (payload.byteLength !== entry.bytes) {
			throw new Error(`assembled file '${entry.path}' bytes ${payload.byteLength} disagrees with manifest ${entry.bytes}`);
		}
		const digest = payload.byteLength === 0 ? EMPTY_SHA256_HEX : sha256Hex(payload);
		if (digest !== entry.sha256) {
			throw new Error(`assembled file '${entry.path}' sha256 disagrees with WorkManifest`);
		}
		filePayloads.set(entry.path, payload);
	}

	return { manifest, bundleBytes, filePayloads, reconstructed };
}

function normalizeProtectedBoundaries(
	worktree: Pick<TaskWorktree, "root" | "path">,
	protectedPaths: ReadonlyArray<string>,
): string[] {
	const out: string[] = [];
	for (const raw of protectedPaths) {
		const resolved = resolve(raw);
		out.push(resolved);
		const relFromRoot = relative(worktree.root, resolved);
		if (relFromRoot.length > 0 && !relativePathEscapes(relFromRoot)) {
			out.push(resolve(worktree.path, relFromRoot));
		}
	}
	return out;
}

function assertPathAllowedInWorktree(input: {
	relPath: string;
	worktreePath: string;
	policy?: WorkReturnPolicy;
	writeRoots: ReadonlyArray<string>;
	normalizedProtected: ReadonlyArray<string>;
}): string {
	const norm = normalizeWorkRelativePath(input.relPath, { allowTrailingSlash: false, rejectGlobs: false });
	if (norm === null) {
		throw new Error(`SSH work return: invalid repository-relative path '${input.relPath}'`);
	}
	if (input.policy !== undefined && !isPathPermittedByWorkReturn(norm, input.policy)) {
		throw new Error(`SSH work return: path '${norm}' violates frozen work-return policy`);
	}
	const candidate = resolve(input.worktreePath, norm);
	const rel = relative(input.worktreePath, candidate);
	if (
		!rel ||
		relativePathEscapes(rel) ||
		(input.writeRoots.length > 0 && !writeRootsCover(input.writeRoots, candidate))
	) {
		throw new Error(`SSH work return: path outside write permit: ${norm}; preserved`);
	}
	if (input.normalizedProtected.some((p) => candidate === p || candidate.startsWith(`${p}${sep}`))) {
		throw new Error(`SSH work return: protected path changed: ${norm}; preserved`);
	}
	return norm;
}

function writePrivateTempBundleSync(stageDir: string, bundleBytes: Buffer, io: HomeDeliveryIo): string {
	ensureOwnedPrivateDirSync(stageDir, io);
	const tempPath = join(stageDir, `.import-bundle-${process.pid}-${randomBytes(8).toString("hex")}.bundle`);
	let created = false;
	try {
		const fd = io.openSync(tempPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
		created = true;
		try {
			let offset = 0;
			while (offset < bundleBytes.byteLength) {
				const written = io.writeSync(fd, bundleBytes, offset, bundleBytes.byteLength - offset);
				if (written <= 0) throw new Error("short write writing staged git bundle temp file");
				offset += written;
			}
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		io.fsyncDirSync(stageDir);
		return tempPath;
	} catch (error) {
		if (created) {
			try {
				io.unlinkSync(tempPath);
			} catch {
				// Best-effort cleanup of temp bundle file.
			}
		}
		throw error;
	}
}

interface ParsedStatusEntry {
	code: string;
	path: string;
}

function parsePorcelainStatusZ(raw: string): ParsedStatusEntry[] {
	const tokens = raw.split("\0");
	const entries: ParsedStatusEntry[] = [];
	for (let i = 0; i < tokens.length; i += 1) {
		const token = tokens[i];
		if (token === undefined || token.length < 4) continue;
		const code = token.slice(0, 2);
		const filePath = token.slice(3);
		if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
			i += 1;
		}
		entries.push({ code, path: filePath });
	}
	return entries;
}

function hashWorktreeRegularFile(
	worktreePath: string,
	relPath: string,
): { ok: true; hash: string | null } | { ok: false; reason: string } {
	const segments = relPath.split("/");
	let cursor = worktreePath;
	for (let i = 0; i < segments.length - 1; i += 1) {
		cursor = join(cursor, segments[i] as string);
		if (!existsSync(cursor)) return { ok: true, hash: null };
		const st = lstatSync(cursor);
		if (st.isSymbolicLink()) return { ok: false, reason: `symlink directory segment along '${relPath}'` };
		if (!st.isDirectory()) return { ok: false, reason: `non-directory segment along '${relPath}'` };
	}
	const target = join(cursor, segments[segments.length - 1] as string);
	if (!existsSync(target)) return { ok: true, hash: null };
	const st = lstatSync(target);
	if (st.isSymbolicLink() || !st.isFile()) {
		return { ok: false, reason: `target '${relPath}' in local worktree is not a regular file` };
	}
	const bytes = readOwnedRegularFileSync(target);
	return { ok: true, hash: bytes.byteLength === 0 ? EMPTY_SHA256_HEX : sha256Hex(bytes) };
}

function ensureWorktreeParentDirsSync(worktreePath: string, targetDir: string, io: HomeDeliveryIo): void {
	const resolvedRoot = resolve(worktreePath);
	const resolvedDir = resolve(targetDir);
	if (resolvedDir === resolvedRoot) return;
	const rel = relative(resolvedRoot, resolvedDir);
	if (!rel || relativePathEscapes(rel)) {
		throw new Error(`SSH work return: output directory '${targetDir}' escapes task worktree`);
	}
	let cursor = resolvedRoot;
	for (const part of rel.split(sep)) {
		if (!part) continue;
		cursor = join(cursor, part);
		if (existsSync(cursor)) {
			const st = lstatSync(cursor);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new Error(`SSH work return: unsafe parent directory '${cursor}'`);
			}
			continue;
		}
		try {
			io.mkdirSync(cursor, 0o755);
			io.fsyncDirSync(dirname(cursor));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const st = lstatSync(cursor);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new Error(`SSH work return: unsafe parent directory '${cursor}'`);
			}
		}
	}
}

function writeAtomicWorktreeFileSync(
	worktreePath: string,
	targetPath: string,
	contents: Buffer,
	mode: number,
	io: HomeDeliveryIo,
	fault?: DeliveryFaultHook,
): void {
	const dir = dirname(targetPath);
	ensureWorktreeParentDirsSync(worktreePath, dir, io);
	const base = basename(targetPath);
	const tempPath = join(dir, `.${base}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
	const fileMode = mode !== 0 ? mode & 0o777 : 0o644;
	let tempCreated = false;
	try {
		const fd = io.openSync(
			tempPath,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW,
			fileMode,
		);
		tempCreated = true;
		try {
			fault?.("apply.file.write", { path: targetPath, bytes: contents.byteLength });
			let offset = 0;
			while (offset < contents.byteLength) {
				const written = io.writeSync(fd, contents, offset, contents.byteLength - offset);
				if (written <= 0) throw new Error("short write publishing non-git output into task worktree");
				offset += written;
			}
			fault?.("apply.file.fsync", { path: targetPath });
			io.fsyncFileSync(fd);
		} finally {
			io.closeSync(fd);
		}
		fault?.("apply.file.rename", { path: targetPath });
		io.renameSync(tempPath, targetPath);
		tempCreated = false;
		io.fsyncDirSync(dir);
		fault?.("apply.file.dirsync", { dir });
	} catch (error) {
		if (tempCreated) {
			try {
				io.unlinkSync(tempPath);
			} catch {
				// Best-effort temp cleanup.
			}
		}
		throw error;
	}
}

function assertWorktreeNoSymlinkParents(worktreePath: string, relPath: string): string {
	const segments = relPath.split("/");
	let cursor = worktreePath;
	for (let i = 0; i < segments.length - 1; i += 1) {
		cursor = join(cursor, segments[i] as string);
		if (existsSync(cursor)) {
			const st = lstatSync(cursor);
			if (st.isSymbolicLink() || !st.isDirectory()) {
				throw new Error(`SSH work return: unsafe parent directory for '${relPath}'`);
			}
		}
	}
	const target = join(cursor, segments[segments.length - 1] as string);
	if (existsSync(target)) {
		const st = lstatSync(target);
		if (st.isSymbolicLink() || !st.isFile()) {
			throw new Error(`SSH work return: target '${relPath}' is a symlink or non-regular file`);
		}
	}
	return target;
}

/**
 * Verify and import a locally assembled Git bundle into `refs/pancode/remote/<runId>`
 * and stage verified non-Git `declaredOutputs` into `<stateDir>/runs/<runId>/returned-files/`.
 *
 * Uses ONLY `src/core/internal-git-run.ts` (Rule 24) with zero post-run SSH Git fetches.
 */
export async function importStagedWorkBundle(
	input: ImportStagedWorkBundleInput,
): Promise<ImportStagedWorkBundleResult> {
	if (!DETACH_RUN_ID_RE.test(input.runId)) throw new Error("importStagedWorkBundle: invalid runId");
	if (!DELIVERY_ID_RE.test(input.deliveryId)) throw new Error("importStagedWorkBundle: invalid deliveryId");

	const policy = validateWorkReturnPolicy(input.policy, "workReturnPolicy");
	const manifest = parseWorkManifest(input.manifest, "workManifest");
	const io = resolveHomeDeliveryIo(input.io);
	const runGit = input.runGit ?? defaultDeliveryGitRunner;
	const { worktree } = input;

	if (manifest.deliveryId !== input.deliveryId) {
		throw new Error("SSH work return: WorkManifest deliveryId disagrees with delivery");
	}
	if (manifest.baseCommit !== policy.baseCommit || manifest.baseCommit !== worktree.base) {
		throw new Error("SSH work return: WorkManifest baseCommit disagrees with approved baseline");
	}
	if (manifest.branch !== policy.branch || manifest.branch !== worktree.branch) {
		throw new Error("SSH work return: WorkManifest branch disagrees with approved task branch");
	}

	const normalizedProtected = normalizeProtectedBoundaries(worktree, input.protectedPaths);
	for (const entry of manifest.entries) {
		assertPathAllowedInWorktree({
			relPath: entry.path,
			worktreePath: worktree.path,
			policy,
			writeRoots: input.writeRoots,
			normalizedProtected,
		});
	}

	// Verify local repository has the prerequisite base commit.
	const verifiedBase = (
		await requireGit(runGit, worktree.root, ["rev-parse", "--verify", `${worktree.base}^{commit}`], "base-verify")
	).trim();
	if (verifiedBase !== worktree.base) {
		throw new Error("SSH work return: local repository missing approved baseline commit");
	}

	// Verify local task worktree identity & cleanliness (allowing HEAD === tip on idempotent restart).
	const localSymRef = (await requireGit(runGit, worktree.path, ["symbolic-ref", "HEAD"], "local-branch")).trim();
	if (localSymRef !== `refs/heads/${worktree.branch}`) {
		throw new Error("SSH work return: local task worktree branch changed; preserved");
	}
	const localHead = (await requireGit(runGit, worktree.path, ["rev-parse", "HEAD"], "local-head")).trim();
	const expectedTip = manifest.tip ?? worktree.base;
	const alreadyAtTip = manifest.tip !== null && localHead === manifest.tip;
	if (localHead !== worktree.base && !alreadyAtTip) {
		throw new Error("SSH work return: local task worktree HEAD moved from approved baseline; preserved");
	}
	const localPorcelain = await requireGit(runGit, worktree.path, ["status", "--porcelain", "-z"], "local-status");
	const allowedOutputPaths = new Set(
		manifest.entries.filter((entry) => entry.source === "files").map((entry) => entry.path),
	);
	for (const entry of parsePorcelainStatusZ(localPorcelain)) {
		const isAllowedReturnedOutput = alreadyAtTip && entry.code === "??" && allowedOutputPaths.has(entry.path);
		if (!isAllowedReturnedOutput) {
			throw new Error("SSH work return: local task worktree is dirty; preserved");
		}
	}

	const paths = homeDeliveryPaths(input.stateDir, input.runId);
	const fetchedRef = `refs/pancode/remote/${input.runId}`;
	let changedPaths: string[] = [];

	if (manifest.tip !== null) {
		if (input.bundleBytes === null || manifest.bundle === null) {
			throw new Error("SSH work return: missing binary git bundle for non-empty WorkManifest tip");
		}
		if (
			input.bundleBytes.byteLength !== manifest.bundle.bytes ||
			sha256Hex(input.bundleBytes) !== manifest.bundle.sha256
		) {
			throw new Error("SSH work return: git bundle bytes or sha256 disagrees with WorkManifest");
		}

		let tempBundlePath: string | null = null;
		try {
			tempBundlePath = writePrivateTempBundleSync(paths.stageDir, input.bundleBytes, io);

			// 1. Validate bundle prerequisites and single expected branch ref before fetching any objects.
			await requireGit(runGit, worktree.root, ["bundle", "verify", tempBundlePath], "bundle-verify");
			const headsOut = await requireGit(runGit, worktree.root, ["bundle", "list-heads", tempBundlePath], "bundle-heads");
			const headLines = headsOut
				.split(/\r?\n/u)
				.map((line) => line.trim())
				.filter((line) => line.length > 0);
			if (headLines.length !== 1) {
				throw new Error(`SSH work return: bundle must advertise exactly 1 head ref, found ${headLines.length}`);
			}
			const parts = (headLines[0] as string).split(/\s+/u);
			const advertisedOid = parts[0];
			const advertisedRef = parts[1];
			if (parts.length !== 2 || advertisedOid !== manifest.tip || advertisedRef !== `refs/heads/${worktree.branch}`) {
				throw new Error(
					`SSH work return: bundle head '${headLines[0]}' disagrees with expected '${manifest.tip} refs/heads/${worktree.branch}'`,
				);
			}

			// 2. Import ONLY that tip into refs/pancode/remote/<runId>; never overwrite a conflicting ref.
			const existingRef = await runGit(worktree.root, ["rev-parse", "--verify", "--quiet", fetchedRef]);
			if (existingRef.exitCode === 0) {
				const existingOid = existingRef.stdout.trim();
				if (existingOid !== manifest.tip) {
					throw new Error(
						`SSH work return: refusing to overwrite conflicting existing ref '${fetchedRef}' (${existingOid} != ${manifest.tip})`,
					);
				}
			} else {
				input.fault?.("ref.import", { runId: input.runId, ref: fetchedRef, tip: manifest.tip });
				await requireGit(
					runGit,
					worktree.root,
					["fetch", "--no-tags", "--no-write-fetch-head", tempBundlePath, `refs/heads/${worktree.branch}:${fetchedRef}`],
					"bundle-fetch",
				);
			}
		} finally {
			if (tempBundlePath !== null) {
				try {
					io.unlinkSync(tempBundlePath);
					io.fsyncDirSync(paths.stageDir);
				} catch {
					// Best-effort temp bundle cleanup.
				}
			}
		}

		// 3. Re-verify ALL fleet-change-return.ts security & history invariants locally.
		const refOid = (await requireGit(runGit, worktree.root, ["rev-parse", fetchedRef], "ref-verify")).trim();
		if (refOid !== manifest.tip) {
			throw new Error("SSH work return: imported ref does not match manifest tip");
		}
		const mergeBase = (
			await requireGit(runGit, worktree.root, ["merge-base", worktree.base, manifest.tip], "merge-base")
		).trim();
		if (mergeBase !== worktree.base) {
			throw new Error("SSH work return: returned commit does not descend from approved baseline");
		}
		const merges = (
			await requireGit(runGit, worktree.root, ["rev-list", "--merges", `${worktree.base}..${manifest.tip}`], "no-merges")
		).trim();
		if (merges.length > 0) {
			throw new Error("SSH work return: merge commits are not supported; preserved");
		}

		const netChanged = (
			await requireGit(
				runGit,
				worktree.root,
				["diff", "--no-renames", "--name-only", "-z", worktree.base, manifest.tip],
				"diff-names",
			)
		)
			.split("\0")
			.filter(Boolean);
		const allHistoryChanged = (
			await requireGit(
				runGit,
				worktree.root,
				["log", "--format=", "--name-only", "-z", "--no-renames", `${worktree.base}..${manifest.tip}`],
				"history-names",
			)
		)
			.split("\0")
			.filter(Boolean);

		const checkedHistoryPaths = new Set<string>();
		for (const rawPath of [...netChanged, ...allHistoryChanged]) {
			if (checkedHistoryPaths.has(rawPath)) continue;
			checkedHistoryPaths.add(rawPath);
			assertPathAllowedInWorktree({
				relPath: rawPath,
				worktreePath: worktree.path,
				policy,
				writeRoots: input.writeRoots,
				normalizedProtected,
			});
		}

		// Cross-check net git diff against `source === "git"` manifest entries (and verify tree object types/hashes).
		const gitManifestByPath = new Map<string, WorkManifestEntry>();
		for (const entry of manifest.entries) {
			if (entry.source === "git") gitManifestByPath.set(entry.path, entry);
		}
		const netSet = new Set(netChanged);
		for (const path of netSet) {
			if (!gitManifestByPath.has(path)) {
				throw new Error(`SSH work return: git diff path '${path}' is absent from WorkManifest`);
			}
		}
		for (const [path, entry] of gitManifestByPath.entries()) {
			if (!netSet.has(path)) {
				throw new Error(`SSH work return: WorkManifest git entry '${path}' is absent from imported git diff`);
			}
			if (entry.kind !== "delete") {
				const lsTreeOut = await requireGit(runGit, worktree.root, ["ls-tree", "-z", manifest.tip, "--", path], "ls-tree");
				const firstTreeLine = lsTreeOut.split("\0").filter(Boolean)[0];
				if (firstTreeLine === undefined) {
					throw new Error(`SSH work return: WorkManifest entry '${path}' missing in tip tree`);
				}
				const modeStr = firstTreeLine.split(" ")[0] ?? "";
				const treeMode = Number.parseInt(modeStr, 8);
				if (treeMode === 0o120000 || treeMode === 0o160000) {
					throw new Error(`SSH work return: forbidden symlink or submodule mode (${modeStr}) for '${path}'`);
				}
				// Verify exact binary blob bytes & sha256 against manifest when running against real Git.
				if (input.runGit === undefined) {
					const blobBytes = gitExecFileSync(
						["-C", worktree.root, "-c", "core.hooksPath=/dev/null", "cat-file", "blob", `${manifest.tip}:${path}`],
						{ cwd: worktree.root, timeout: 30_000, maxBuffer: 68 * 1024 * 1024 },
					);
					if (blobBytes.byteLength !== entry.bytes || sha256Hex(blobBytes) !== entry.sha256) {
						throw new Error(`SSH work return: imported git blob '${path}' disagrees with WorkManifest digest`);
					}
				}
			}
		}
		changedPaths = [...netSet].sort();
	}

	// Stage verified non-git `declaredOutputs` into `<stateDir>/runs/<runId>/returned-files/`.
	const separateEntries = manifest.entries.filter((entry) => entry.source === "files");
	const stagedFiles: StagedReturnedFile[] = [];
	let returnedFilesDir: string | null = null;
	if (separateEntries.length > 0) {
		returnedFilesDir = join(paths.runDir, "returned-files");
		ensureOwnedPrivateDirSync(returnedFilesDir, io);
		const declaredSet = new Set(policy.declaredOutputs);
		for (const entry of separateEntries) {
			if (!declaredSet.has(entry.path)) {
				throw new Error(`SSH work return: non-git file '${entry.path}' is not in approved declaredOutputs`);
			}
			const payload = input.filePayloads.get(entry.path);
			if (payload === undefined) {
				throw new Error(`SSH work return: missing decrypted payload for declared output '${entry.path}'`);
			}
			const actualHash = payload.byteLength === 0 ? EMPTY_SHA256_HEX : sha256Hex(payload);
			if (payload.byteLength !== entry.bytes || actualHash !== entry.sha256) {
				throw new Error(`SSH work return: declared output '${entry.path}' hash or size disagrees with WorkManifest`);
			}
			const stagedPath = join(returnedFilesDir, `${sha256Hex(entry.path)}.bin`);
			writeAtomicHomeFileSync(stagedPath, payload, io, input.fault, "returned-files.stage");
			stagedFiles.push({
				pathId: stablePathId(entry.path),
				relPath: entry.path,
				stagedPath,
				bytes: entry.bytes,
				sha256: entry.sha256,
				mode: entry.mode,
			});
		}
	}

	return {
		ref: fetchedRef,
		base: worktree.base,
		tip: expectedTip,
		hasGitChanges: manifest.tip !== null,
		changedPaths,
		stagedFiles,
		returnedFilesDir,
		unaccountedWork: manifest.unaccountedWork,
		unreturned: manifest.unreturned,
		complete: manifest.complete,
		alreadyAtTip,
	};
}

/**
 * Write-ahead apply / crash-reconcile transaction (`runs/<runId>/apply-intent.json`):
 *   - Exact post-image (`HEAD === tip`, tree === `targetTree`, files match `afterHash`) -> marks `"applied"`
 *     WITHOUT invoking `git merge` again (0 double-apply).
 *   - Exact pre-image (`HEAD === base`, clean tree === `expectedTree`, files match `beforeHash`) -> persists
 *     `apply-intent.json` (`phase: "planned"`) + fsync BEFORE mutating, executes guarded
 *     `git merge --ff-only --no-edit <tip>`, atomically publishes permitted non-git outputs, verifies
 *     post-image, and persists `phase: "applied"`.
 *   - Mixed, dirty, drifted, or withheld (`allowMutate === false`, unaccounted/incomplete) -> persists
 *     `phase: "held"` with clear drift reason, preserving BOTH copies without reset/stash/overwrite.
 */
export async function applyOrReconcileStagedWork(
	input: ApplyOrReconcileStagedWorkInput,
): Promise<ApplyOrReconcileStagedWorkResult> {
	if (!DETACH_RUN_ID_RE.test(input.runId)) throw new Error("applyOrReconcileStagedWork: invalid runId");
	if (!DELIVERY_ID_RE.test(input.deliveryId)) throw new Error("applyOrReconcileStagedWork: invalid deliveryId");
	if (!SHA256_HEX_RE.test(input.rootDigest)) throw new Error("applyOrReconcileStagedWork: invalid rootDigest");
	if (!SHA256_HEX_RE.test(input.policyDigest)) throw new Error("applyOrReconcileStagedWork: invalid policyDigest");

	const io = resolveHomeDeliveryIo(input.io);
	const runGit = input.runGit ?? defaultDeliveryGitRunner;
	const { worktree, manifest } = input;
	const base = worktree.base;
	const tip = input.tip;

	const existing = readApplyIntent(input.stateDir, input.runId);
	if (
		existing !== null &&
		(existing.deliveryId !== input.deliveryId || existing.rootDigest !== input.rootDigest || existing.tip !== tip)
	) {
		const reason = "conflicting existing apply-intent.json for a different delivery or tip";
		return { phase: "held", intent: existing, alreadyApplied: false, reason };
	}

	const expectedTree = (await requireGit(runGit, worktree.root, ["rev-parse", `${base}^{tree}`], "base-tree")).trim();
	const targetTree = (await requireGit(runGit, worktree.root, ["rev-parse", `${tip}^{tree}`], "tip-tree")).trim();
	const currentSymRef = (await requireGit(runGit, worktree.path, ["symbolic-ref", "HEAD"], "current-branch")).trim();
	const currentHead = (await requireGit(runGit, worktree.path, ["rev-parse", "HEAD"], "current-head")).trim();
	const currentTree = (await requireGit(runGit, worktree.path, ["rev-parse", "HEAD^{tree}"], "current-tree")).trim();
	const porcelain = await requireGit(runGit, worktree.path, ["status", "--porcelain", "-z"], "current-status");

	const separateEntries = manifest.entries.filter((entry) => entry.source === "files");
	const existingBeforeByPath = new Map<string, string | null>(
		(existing?.files ?? []).map((entry) => [entry.relPath, entry.beforeHash]),
	);

	const inspectedFiles: Array<{
		entry: WorkManifestEntry;
		pathId: string;
		beforeHash: string | null;
		actualHash: string | null;
		afterHash: string;
		unsafeReason: string | null;
	}> = [];
	for (const entry of separateEntries) {
		const inspected = hashWorktreeRegularFile(worktree.path, entry.path);
		const actualHash = inspected.ok ? inspected.hash : null;
		const beforeHash = existingBeforeByPath.has(entry.path) ? (existingBeforeByPath.get(entry.path) ?? null) : actualHash;
		inspectedFiles.push({
			entry,
			pathId: stablePathId(entry.path),
			beforeHash,
			actualHash,
			afterHash: entry.sha256,
			unsafeReason: inspected.ok ? null : inspected.reason,
		});
	}

	const fileInfoByPath = new Map(inspectedFiles.map((item) => [item.entry.path, item]));
	const porcelainEntries = parsePorcelainStatusZ(porcelain);
	let unexpectedDirtyPath: string | null = null;
	for (const item of porcelainEntries) {
		const fileInfo = fileInfoByPath.get(item.path);
		const matchesKnownOutput =
			item.code === "??" &&
			fileInfo !== undefined &&
			fileInfo.unsafeReason === null &&
			fileInfo.actualHash !== null &&
			(fileInfo.actualHash === fileInfo.afterHash || fileInfo.actualHash === fileInfo.beforeHash);
		if (!matchesKnownOutput) {
			unexpectedDirtyPath = item.path;
			break;
		}
	}

	const branchMatches = currentSymRef === `refs/heads/${worktree.branch}`;
	const unsafeFile = inspectedFiles.find((item) => item.unsafeReason !== null);
	const allFilesPost = unsafeFile === undefined && inspectedFiles.every((item) => item.actualHash === item.afterHash);
	const allFilesPre = unsafeFile === undefined && inspectedFiles.every((item) => item.actualHash === item.beforeHash);
	const allFilesPreOrPost =
		unsafeFile === undefined &&
		inspectedFiles.every((item) => item.actualHash === item.beforeHash || item.actualHash === item.afterHash);

	const makeIntent = (
		phase: ApplyIntentPhase,
		fileStateFor: (item: (typeof inspectedFiles)[number]) => ApplyIntentFileState,
		reason?: string,
	): ApplyIntentRecord => ({
		version: 1,
		runId: input.runId,
		deliveryId: input.deliveryId,
		rootDigest: input.rootDigest,
		base,
		tip,
		ref: input.ref,
		worktreePath: worktree.path,
		branch: worktree.branch,
		expectedHead: base,
		expectedTree,
		targetTree,
		policyDigest: input.policyDigest,
		files: inspectedFiles.map((item) => ({
			pathId: item.pathId,
			relPath: item.entry.path,
			beforeHash: item.beforeHash,
			afterHash: item.afterHash,
			state: fileStateFor(item),
		})),
		phase,
		...(reason !== undefined ? { reason } : {}),
	});

	const hold = (reason: string): ApplyOrReconcileStagedWorkResult => {
		const heldIntent = writeApplyIntent(
			input.stateDir,
			makeIntent("held", (item) => (item.actualHash === item.afterHash ? "applied" : "held"), reason),
			io,
			input.fault,
			"apply.record",
		);
		return { phase: "held", intent: heldIntent, alreadyApplied: false, reason };
	};

	const hasWorkMutation = tip !== base || inspectedFiles.length > 0;
	const withholdRequested = input.allowMutate === false || manifest.unaccountedWork || !manifest.complete;

	// 1. Exact post-image reconciliation (0 double-apply on crash restart!).
	//    When work was already applied to disk (`hasWorkMutation` present and post-image holds),
	//    reconcile as `applied` without calling `git merge` again. When there is no work mutation
	//    (`tip === base` and no separate files), honor `withholdRequested` first so an unaccounted
	//    or incomplete empty delivery transitions cleanly to `held`.
	const alreadyAppliedOnDisk =
		branchMatches &&
		currentHead === tip &&
		currentTree === targetTree &&
		unexpectedDirtyPath === null &&
		allFilesPost &&
		(hasWorkMutation ? tip !== base || existing !== null || !withholdRequested : !withholdRequested);
	if (alreadyAppliedOnDisk) {
		const appliedIntent = writeApplyIntent(
			input.stateDir,
			makeIntent("applied", () => "applied"),
			io,
			input.fault,
			"apply.record",
		);
		return { phase: "applied", intent: appliedIntent, alreadyApplied: true };
	}

	// 2. Withhold mutation on failure, cancel, unaccounted work, or incomplete export.
	if (withholdRequested) {
		const reason =
			input.holdReason ??
			(manifest.unaccountedWork
				? "unaccounted work remains on remote checkout; automatic apply withheld"
				: "work delivery is incomplete; automatic apply withheld");
		return hold(reason);
	}

	if (!branchMatches) {
		return hold(`local task worktree switched from branch '${worktree.branch}' to '${currentSymRef}'`);
	}
	if (unsafeFile !== undefined) {
		return hold(`unsafe local target path: ${unsafeFile.unsafeReason}`);
	}
	if (unexpectedDirtyPath !== null) {
		return hold(`local task worktree has dirty or drifted path '${unexpectedDirtyPath}'; preserved both copies`);
	}

	const normalizedProtected = normalizeProtectedBoundaries(worktree, input.protectedPaths ?? []);
	const writeRoots = input.writeRoots ?? [];

	const publishRemainingFiles = (): void => {
		for (const item of inspectedFiles) {
			if (item.actualHash === item.afterHash) continue;
			assertPathAllowedInWorktree({
				relPath: item.entry.path,
				worktreePath: worktree.path,
				writeRoots,
				normalizedProtected,
			});
			const payload = input.filePayloads.get(item.entry.path);
			if (payload === undefined) {
				throw new Error(`SSH work return: missing staged payload for '${item.entry.path}'`);
			}
			const digest = payload.byteLength === 0 ? EMPTY_SHA256_HEX : sha256Hex(payload);
			if (payload.byteLength !== item.entry.bytes || digest !== item.afterHash) {
				throw new Error(`SSH work return: payload hash mismatch before publishing '${item.entry.path}'`);
			}
			const targetAbs = assertWorktreeNoSymlinkParents(worktree.path, item.entry.path);
			input.fault?.("apply.file", { runId: input.runId, pathId: item.pathId, relPath: item.entry.path });
			writeAtomicWorktreeFileSync(worktree.path, targetAbs, payload, item.entry.mode, io, input.fault);
		}
	};

	const verifyPostImage = async (): Promise<string | null> => {
		const postHead = (await requireGit(runGit, worktree.path, ["rev-parse", "HEAD"], "post-head")).trim();
		const postTree = (await requireGit(runGit, worktree.path, ["rev-parse", "HEAD^{tree}"], "post-tree")).trim();
		if (postHead !== tip || postTree !== targetTree) {
			return `post-apply worktree HEAD/tree (${postHead}) disagrees with target (${tip})`;
		}
		for (const item of inspectedFiles) {
			const check = hashWorktreeRegularFile(worktree.path, item.entry.path);
			if (!check.ok || check.hash !== item.afterHash) {
				return `post-apply file '${item.entry.path}' disagrees with expected hash`;
			}
		}
		return null;
	};

	// 3. Exact pre-image -> write-ahead `planned` intent BEFORE mutating worktree.
	if (currentHead === base && currentTree === expectedTree && allFilesPre) {
		writeApplyIntent(
			input.stateDir,
			makeIntent("planned", () => "pending"),
			io,
			input.fault,
			"apply.intent",
		);
		if (tip !== base) {
			input.fault?.("apply.ff", { runId: input.runId, tip });
			await requireGit(runGit, worktree.path, ["merge", "--ff-only", "--no-edit", tip], "ff-only-merge");
		}
		publishRemainingFiles();
		const postErr = await verifyPostImage();
		if (postErr !== null) return hold(postErr);
		const appliedIntent = writeApplyIntent(
			input.stateDir,
			makeIntent("applied", () => "applied"),
			io,
			input.fault,
			"apply.record",
		);
		return { phase: "applied", intent: appliedIntent, alreadyApplied: false };
	}

	// 4. Partial crash recovery: `planned` intent where Git ff-only succeeded and some files remain at pre-image.
	if (existing?.phase === "planned" && currentHead === tip && currentTree === targetTree && allFilesPreOrPost) {
		publishRemainingFiles();
		const postErr = await verifyPostImage();
		if (postErr !== null) return hold(postErr);
		const appliedIntent = writeApplyIntent(
			input.stateDir,
			makeIntent("applied", () => "applied"),
			io,
			input.fault,
			"apply.record",
		);
		return { phase: "applied", intent: appliedIntent, alreadyApplied: false };
	}

	// 5. Mixed / drifted state -> hold and preserve both copies.
	return hold(
		`local task worktree drifted (HEAD=${currentHead}, expected base=${base} or tip=${tip}); preserved both copies`,
	);
}

/**
 * Record write-ahead landing intent in `runs/<runId>/apply-intent.json` for a v1 SSH
 * delivery before or after local task-worktree landing, refusing duplicate landing on
 * an already-held conflict.
 */
export function recordDeliveryLandingIntent(input: {
	stateDir: string;
	runId: string;
	phase: ApplyIntentPhase;
	reason?: string;
	io?: Partial<HomeDeliveryIo>;
	fault?: DeliveryFaultHook;
}): ApplyIntentRecord | null {
	const existing = readApplyIntent(input.stateDir, input.runId);
	if (existing === null) return null;
	const io = resolveHomeDeliveryIo(input.io);
	const next: ApplyIntentRecord = {
		...existing,
		phase: input.phase,
		...(input.reason !== undefined ? { reason: input.reason } : {}),
	};
	return writeApplyIntent(
		input.stateDir,
		next,
		io,
		input.fault,
		input.phase === "planned" ? "land.intent" : "land.record",
	);
}
