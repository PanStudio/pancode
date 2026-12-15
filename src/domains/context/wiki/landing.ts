// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Verified post-landing wiki review offer (#37).
 *
 * Captures the destination symbolic ref and before/after OIDs immediately around
 * a confirmed landing, then asynchronously verifies ancestry/merge parents,
 * NUL-delimited net diff (`--no-renames`), exact before/after blob SHA-256s
 * against recorded/current wiki dependency hashes (including proven absence),
 * and clean destination state before emitting one deduplicated live fact or
 * returning a text offer for standalone CLI.
 */

import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256Hex } from "../../../core/hash.js";
import { withoutRepositoryEnv } from "../../../core/internal-git.js";
import { gitExecFileAsync, gitSpawnSync } from "../../../core/internal-git-run.js";
import { type TelemetryHub, telemetryContext, telemetryHub } from "../../../core/telemetry/hub.js";
import type { ContextWikiLandingOfferPayload } from "../../../core/telemetry/live-events.js";
import { dropHostTerminalEnv, TOOL_SESSION_SPAWN } from "../../../core/tool-env-controls.js";
import { readWikiSnapshot } from "./reader.js";
import type { WikiDependencyChange, WikiSnapshot } from "./reader-types.js";

const OID_RE = /^[0-9a-f]{40,64}$/u;
const SHA256_RE = /^[0-9a-f]{64}$/u;
const ZERO_OID_RE = /^0+$/u;
const RAW_DIFF_HEADER_RE = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])$/u;
const REGULAR_FILE_MODES = new Set(["100644", "100755"]);
const GIT_OPERATION_MARKERS = [
	"MERGE_HEAD",
	"CHERRY_PICK_HEAD",
	"REVERT_HEAD",
	"rebase-merge",
	"rebase-apply",
	"sequencer",
] as const;
const MAX_DEDUP_KEYS = 256;
const MAX_DIFF_BUFFER = 16 * 1024 * 1024;
const MAX_DIFF_ENTRIES = 10_000;
const MAX_BLOB_BUFFER = 8 * 1024 * 1024;
const MAX_BLOB_CHECKS = 64;
const MAX_TOTAL_BLOB_BYTES = 32 * 1024 * 1024;
const MAX_DEPENDENCY_CHECKS = 512;
const GIT_SYNC_TIMEOUT_MS = 5_000;
const GIT_ASYNC_TIMEOUT_MS = 10_000;
const SNAPSHOT_TIMEOUT_MS = 10_000;
const MAX_EVALUATION_MS = 20_000;

export type WikiLandingExpected =
	| { kind: "ff-or-merge"; target: string }
	| { kind: "squash"; commit: string }
	| { kind: "merge-commit"; commit: string; secondParent: string };

export interface WikiLandingBefore {
	workspace: string;
	root: string;
	ref: string;
	before: string;
	sessionId: string | null;
}

export interface WikiLandingCapture extends WikiLandingBefore {
	after: string;
	expected: WikiLandingExpected;
}

interface RawDiffEntry {
	oldMode: string;
	newMode: string;
	oldOid: string;
	newOid: string;
	status: string;
}

const emittedOfferKeys = new Set<string>();

function gitEnv(): NodeJS.ProcessEnv {
	return { ...dropHostTerminalEnv(withoutRepositoryEnv()), LC_ALL: "C", LANGUAGE: "" };
}

function canonicalWorkspace(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return resolve(root);
	}
}

function isAttachedBranchRef(ref: string): boolean {
	return ref.startsWith("refs/heads/") && ref.length > "refs/heads/".length;
}

function hasBoundSessionId(sessionId: string | null): sessionId is string {
	return typeof sessionId === "string" && sessionId.trim().length > 0;
}

function remainingBudgetMs(deadlineMs: number): number {
	return Math.max(0, deadlineMs - Date.now());
}

function parseSymbolicHeadOutput(stdout: string): { ref: string; oid: string } | null {
	const lines = stdout
		.trim()
		.split(/\r?\n/u)
		.filter((line) => line.length > 0);
	if (lines.length !== 2) return null;
	const [oid, ref] = lines;
	if (oid === undefined || ref === undefined) return null;
	if (!OID_RE.test(oid) || !isAttachedBranchRef(ref)) return null;
	return { ref, oid };
}

function readHeadSync(root: string): { ref: string; oid: string } | null {
	const result = gitSpawnSync(["-C", root, "rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], {
		cwd: root,
		encoding: "utf8",
		timeout: GIT_SYNC_TIMEOUT_MS,
		maxBuffer: 1024 * 1024,
		...TOOL_SESSION_SPAWN,
		env: gitEnv(),
	});
	if (result.status !== 0) return null;
	return parseSymbolicHeadOutput(result.stdout ?? "");
}

async function gitTextAsync(
	root: string,
	args: ReadonlyArray<string>,
	deadlineMs: number,
	maxBuffer = 1024 * 1024,
): Promise<string | null> {
	const timeout = Math.min(GIT_ASYNC_TIMEOUT_MS, remainingBudgetMs(deadlineMs));
	if (timeout <= 0) return null;
	try {
		const { stdout } = await gitExecFileAsync(["-C", root, ...args], {
			cwd: root,
			encoding: "utf8",
			timeout,
			maxBuffer,
			env: gitEnv(),
		});
		return stdout;
	} catch {
		return null;
	}
}

async function gitBufferAsync(
	root: string,
	args: ReadonlyArray<string>,
	deadlineMs: number,
	maxBuffer = MAX_BLOB_BUFFER,
): Promise<Buffer | null> {
	const timeout = Math.min(GIT_ASYNC_TIMEOUT_MS, remainingBudgetMs(deadlineMs));
	if (timeout <= 0) return null;
	try {
		const { stdout } = await gitExecFileAsync(["-C", root, ...args], {
			cwd: root,
			encoding: "buffer",
			timeout,
			maxBuffer,
			env: gitEnv(),
		});
		return stdout;
	} catch {
		return null;
	}
}

async function readHeadAsync(root: string, deadlineMs: number): Promise<{ ref: string; oid: string } | null> {
	const stdout = await gitTextAsync(root, ["rev-parse", "HEAD", "--symbolic-full-name", "HEAD"], deadlineMs);
	return stdout === null ? null : parseSymbolicHeadOutput(stdout);
}

async function hasGitOperationInProgress(root: string, deadlineMs: number): Promise<boolean> {
	const raw = await gitTextAsync(root, ["rev-parse", "--absolute-git-dir"], deadlineMs);
	if (raw === null) return true;
	const gitDir = raw.trim();
	if (gitDir.length === 0) return true;
	return GIT_OPERATION_MARKERS.some((marker) => existsSync(join(gitDir, marker)));
}

async function verifyCurrentHeadAndClean(
	root: string,
	ref: string,
	after: string,
	deadlineMs: number,
): Promise<boolean> {
	const head = await readHeadAsync(root, deadlineMs);
	if (head === null || head.ref !== ref || head.oid !== after) return false;
	if (await hasGitOperationInProgress(root, deadlineMs)) return false;
	const status = await gitTextAsync(root, ["status", "--porcelain", "--untracked-files=no"], deadlineMs);
	if (status === null || status.length > 0) return false;
	return true;
}

async function readCommitParents(root: string, oid: string, deadlineMs: number): Promise<string[] | null> {
	const raw = await gitTextAsync(root, ["rev-list", "--parents", "-n", "1", oid], deadlineMs);
	if (raw === null) return null;
	const tokens = raw
		.trim()
		.split(/\s+/u)
		.filter((token) => token.length > 0);
	if (tokens[0] !== oid) return null;
	const parents = tokens.slice(1);
	if (!parents.every((parent) => OID_RE.test(parent))) return null;
	return parents;
}

async function isAncestorAsync(
	root: string,
	ancestor: string,
	descendant: string,
	deadlineMs: number,
): Promise<boolean> {
	const stdout = await gitTextAsync(root, ["merge-base", "--is-ancestor", ancestor, descendant], deadlineMs);
	return stdout !== null;
}

async function verifyLandingRelationship(capture: WikiLandingCapture, deadlineMs: number): Promise<boolean> {
	const { root, before, after, expected } = capture;
	if (expected.kind === "squash") {
		if (after !== expected.commit) return false;
		const parents = await readCommitParents(root, after, deadlineMs);
		return parents !== null && parents.length === 1 && parents[0] === before;
	}
	if (expected.kind === "merge-commit") {
		if (after !== expected.commit) return false;
		const parents = await readCommitParents(root, after, deadlineMs);
		return parents !== null && parents.length === 2 && parents[0] === before && parents[1] === expected.secondParent;
	}
	if (after === expected.target) {
		return isAncestorAsync(root, before, after, deadlineMs);
	}
	const parents = await readCommitParents(root, after, deadlineMs);
	return parents !== null && parents.length === 2 && parents[0] === before && parents[1] === expected.target;
}

function parseRawDiffZ(stdout: string): Map<string, RawDiffEntry> | null {
	if (stdout.length === 0) return new Map();
	const parts = stdout.split("\0");
	const entries = new Map<string, RawDiffEntry>();
	for (let i = 0; i < parts.length; i += 2) {
		const header = parts[i];
		if (header === "" && i === parts.length - 1) break;
		const filePath = parts[i + 1];
		if (header === undefined || filePath === undefined || filePath.length === 0) return null;
		const match = RAW_DIFF_HEADER_RE.exec(header);
		if (match === null) return null;
		const [, oldMode, newMode, oldOid, newOid, status] = match;
		if (
			oldMode === undefined ||
			newMode === undefined ||
			oldOid === undefined ||
			newOid === undefined ||
			status === undefined
		) {
			return null;
		}
		if (status === "R" || status === "C") return null;
		if (entries.size >= MAX_DIFF_ENTRIES) return null;
		entries.set(filePath, { oldMode, newMode, oldOid, newOid, status });
	}
	return entries;
}

function isProvenCleanSnapshot(snapshot: WikiSnapshot, after: string): boolean {
	if (snapshot.publication !== "present") return false;
	if (!SHA256_RE.test(snapshot.identity)) return false;
	if (
		snapshot.integrity.state !== "ok" ||
		!snapshot.integrity.metaValid ||
		snapshot.integrity.contentHashMatches !== true ||
		snapshot.integrity.inventoryCapped ||
		snapshot.integrity.issues.length > 0
	) {
		return false;
	}
	if (snapshot.completeness.state !== "complete") return false;
	if (snapshot.pagesTruncated) return false;
	if (snapshot.git.state === "unavailable" || snapshot.git.currentHead !== after) return false;
	return true;
}

function isValidExpected(expected: WikiLandingExpected): boolean {
	if (expected.kind === "ff-or-merge") return OID_RE.test(expected.target);
	if (expected.kind === "squash") return OID_RE.test(expected.commit);
	return OID_RE.test(expected.commit) && OID_RE.test(expected.secondParent);
}

/** Format the concise operator-facing post-landing wiki offer line. */
export function formatWikiLandingOfferMessage(affectedPages: number): string {
	const pageUnit = affectedPages === 1 ? "page" : "pages";
	return `${affectedPages} wiki ${pageUnit} affected by this landing. Review changed pages: /context wiki --changed`;
}

/** Deduplication key binding a post-landing offer to session, workspace, ref, after OID, and snapshot. */
export function wikiLandingOfferDedupKey(
	offer: Pick<ContextWikiLandingOfferPayload, "sessionId" | "workspace" | "ref" | "after" | "snapshot">,
): string {
	return `${offer.sessionId ?? ""}\u0000${offer.workspace}\u0000${offer.ref}\u0000${offer.after}\u0000${offer.snapshot}`;
}

/**
 * Capture destination symbolic ref, current OID, and bound session immediately
 * before a landing mutates HEAD. Returns null on detached HEAD or any error.
 */
export function captureWikiLandingBefore(root: string): WikiLandingBefore | null {
	try {
		const head = readHeadSync(root);
		if (head === null) return null;
		const rawSessionId = telemetryContext()?.sessionId ?? null;
		return {
			workspace: canonicalWorkspace(root),
			root,
			ref: head.ref,
			before: head.oid,
			sessionId: hasBoundSessionId(rawSessionId) ? rawSessionId : null,
		};
	} catch {
		return null;
	}
}

/**
 * Capture destination symbolic ref and OID immediately after a landing succeeds.
 * Returns null if detached, ref changed, OID did not move, or target is invalid.
 */
export function captureWikiLandingAfter(
	root: string,
	before: WikiLandingBefore | null,
	expected: WikiLandingExpected,
): WikiLandingCapture | null {
	try {
		if (before === null || !isValidExpected(expected)) return null;
		const head = readHeadSync(root);
		if (head === null) return null;
		if (head.ref !== before.ref || head.oid === before.before) return null;
		return { ...before, after: head.oid, expected };
	} catch {
		return null;
	}
}

/**
 * Verify a captured landing end-to-end against `.pancode/wiki` and return the
 * offer payload, or null when suppressed or on any error.
 */
export async function evaluateWikiLandingOffer(
	capture: WikiLandingCapture,
): Promise<ContextWikiLandingOfferPayload | null> {
	try {
		const deadlineMs = Date.now() + MAX_EVALUATION_MS;
		if (capture.before === capture.after || !isAttachedBranchRef(capture.ref)) return null;
		if (!OID_RE.test(capture.before) || !OID_RE.test(capture.after) || !isValidExpected(capture.expected)) return null;
		if (!(await verifyCurrentHeadAndClean(capture.root, capture.ref, capture.after, deadlineMs))) return null;
		if (!(await verifyLandingRelationship(capture, deadlineMs))) return null;

		const rawDiff = await gitTextAsync(
			capture.root,
			["diff", "--raw", "-z", "--no-renames", "--no-abbrev", capture.before, capture.after],
			deadlineMs,
			MAX_DIFF_BUFFER,
		);
		if (rawDiff === null) return null;
		const diffEntries = parseRawDiffZ(rawDiff);
		if (diffEntries === null || diffEntries.size === 0) return null;

		const snapshotTimeoutMs = Math.min(SNAPSHOT_TIMEOUT_MS, remainingBudgetMs(deadlineMs));
		if (snapshotTimeoutMs <= 0) return null;
		const snapshot = await readWikiSnapshot(capture.workspace, { timeoutMs: snapshotTimeoutMs });
		if (!isProvenCleanSnapshot(snapshot, capture.after)) return null;

		const blobCache = new Map<string, string | null>();
		let blobChecks = 0;
		let totalBlobBytes = 0;
		let dependencyChecks = 0;
		let budgetExceeded = false;

		const blobSha256 = async (oid: string): Promise<string | null> => {
			if (blobCache.has(oid)) return blobCache.get(oid) ?? null;
			if (budgetExceeded || blobChecks >= MAX_BLOB_CHECKS || remainingBudgetMs(deadlineMs) <= 0) {
				budgetExceeded = true;
				return null;
			}
			blobChecks += 1;
			const bytes = await gitBufferAsync(capture.root, ["cat-file", "blob", oid], deadlineMs, MAX_BLOB_BUFFER);
			if (bytes === null) {
				if (remainingBudgetMs(deadlineMs) <= 0) budgetExceeded = true;
				blobCache.set(oid, null);
				return null;
			}
			totalBlobBytes += bytes.byteLength;
			if (totalBlobBytes > MAX_TOTAL_BLOB_BYTES) {
				budgetExceeded = true;
				return null;
			}
			const hash = sha256Hex(bytes);
			blobCache.set(oid, hash);
			return hash;
		};

		const dependencyProvenByLanding = async (dep: WikiDependencyChange, entry: RawDiffEntry): Promise<boolean> => {
			if (dep.kind === "modified") {
				if (
					dep.recordedHash === null ||
					!SHA256_RE.test(dep.recordedHash) ||
					dep.currentHash === null ||
					!SHA256_RE.test(dep.currentHash) ||
					dep.provenAbsent ||
					dep.recordedHash === dep.currentHash
				) {
					return false;
				}
				if (
					!REGULAR_FILE_MODES.has(entry.oldMode) ||
					ZERO_OID_RE.test(entry.oldOid) ||
					!REGULAR_FILE_MODES.has(entry.newMode) ||
					ZERO_OID_RE.test(entry.newOid)
				) {
					return false;
				}
				const beforeHash = await blobSha256(entry.oldOid);
				if (budgetExceeded || beforeHash !== dep.recordedHash) return false;
				const afterHash = await blobSha256(entry.newOid);
				return !budgetExceeded && afterHash === dep.currentHash;
			}
			if (dep.kind === "deleted") {
				if (
					dep.recordedHash === null ||
					!SHA256_RE.test(dep.recordedHash) ||
					dep.currentHash !== null ||
					!dep.provenAbsent
				) {
					return false;
				}
				if (
					!REGULAR_FILE_MODES.has(entry.oldMode) ||
					ZERO_OID_RE.test(entry.oldOid) ||
					entry.newMode !== "000000" ||
					!ZERO_OID_RE.test(entry.newOid)
				) {
					return false;
				}
				const beforeHash = await blobSha256(entry.oldOid);
				return !budgetExceeded && beforeHash === dep.recordedHash;
			}
			// dep.kind === "added"
			if (dep.recordedHash !== null || dep.currentHash === null || !SHA256_RE.test(dep.currentHash) || dep.provenAbsent) {
				return false;
			}
			if (
				entry.oldMode !== "000000" ||
				!ZERO_OID_RE.test(entry.oldOid) ||
				!REGULAR_FILE_MODES.has(entry.newMode) ||
				ZERO_OID_RE.test(entry.newOid)
			) {
				return false;
			}
			const afterHash = await blobSha256(entry.newOid);
			return !budgetExceeded && afterHash === dep.currentHash;
		};

		let affectedPages = 0;
		for (const page of snapshot.pages) {
			if (page.generated) continue;
			if (page.status === "unknown" || page.status === "pending") return null;
			if (page.status !== "changed") continue;
			if (page.changedDependenciesTruncated) return null;
			let proven = false;
			for (const dep of page.changedDependencies) {
				const entry = diffEntries.get(dep.path);
				if (entry === undefined) continue;
				if (dependencyChecks >= MAX_DEPENDENCY_CHECKS || remainingBudgetMs(deadlineMs) <= 0) return null;
				dependencyChecks += 1;
				if (await dependencyProvenByLanding(dep, entry)) {
					proven = true;
					break;
				}
				if (budgetExceeded) return null;
			}
			if (budgetExceeded) return null;
			if (proven) affectedPages += 1;
		}
		if (budgetExceeded || affectedPages === 0) return null;

		// Recheck destination ref, OID, and cleanliness immediately before delivery.
		if (!(await verifyCurrentHeadAndClean(capture.root, capture.ref, capture.after, deadlineMs))) return null;

		return {
			sessionId: hasBoundSessionId(capture.sessionId) ? capture.sessionId : null,
			workspace: capture.workspace,
			ref: capture.ref,
			after: capture.after,
			snapshot: snapshot.identity,
			affectedPages,
			message: formatWikiLandingOfferMessage(affectedPages),
		};
	} catch {
		return null;
	}
}

function recordDedupKey(key: string): boolean {
	if (emittedOfferKeys.has(key)) return false;
	if (emittedOfferKeys.size >= MAX_DEDUP_KEYS) {
		const oldest = emittedOfferKeys.values().next().value;
		if (oldest !== undefined) emittedOfferKeys.delete(oldest);
	}
	emittedOfferKeys.add(key);
	return true;
}

/**
 * Evaluate and emit one deduplicated `context.wiki_landing_offer` live fact.
 * Never throws; isolates all errors from the landing outcome.
 */
export async function emitWikiLandingOffer(
	capture: WikiLandingCapture,
	hub?: Pick<TelemetryHub, "emit">,
): Promise<ContextWikiLandingOfferPayload | null> {
	try {
		if (!hasBoundSessionId(capture.sessionId)) return null;
		const offer = await evaluateWikiLandingOffer(capture);
		if (offer === null || !hasBoundSessionId(offer.sessionId)) return null;
		const key = wikiLandingOfferDedupKey(offer);
		if (!recordDedupKey(key)) return null;
		(hub ?? telemetryHub()).emit("context.wiki_landing_offer", offer);
		return offer;
	} catch {
		return null;
	}
}

/**
 * Schedule post-landing verification and live emission off the synchronous merge
 * path. Never delays the caller or throws.
 */
export function scheduleWikiLandingOffer(capture: WikiLandingCapture | null, hub?: Pick<TelemetryHub, "emit">): void {
	try {
		if (capture === null || !hasBoundSessionId(capture.sessionId)) return;
		const targetHub = hub;
		queueMicrotask(() => {
			void emitWikiLandingOffer(capture, targetHub).catch(() => undefined);
		});
	} catch {
		// Post-landing offer is advisory; never fail a completed landing.
	}
}
