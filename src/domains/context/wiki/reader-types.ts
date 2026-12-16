// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { WikiPageFailure } from "./plan.js";

/** Overall publication presence of `.pancode/wiki`. */
export type WikiPublicationState = "absent" | "present" | "unindexed" | "invalid";

/** Integrity verdict over metadata, markdown inventory, content hash, and source evidence. */
export type WikiIntegrityState = "ok" | "degraded" | "invalid";

export type WikiIntegrityIssueCode =
	| "symlink_ancestor"
	| "symlink_entry"
	| "non_regular_file"
	| "invalid_utf8"
	| "file_changed_during_read"
	| "inventory_capped"
	| "read_error"
	| "missing_meta"
	| "malformed_meta"
	| "lossy_plan_normalization"
	| "content_hash_mismatch"
	| "meta_pages_drift"
	| "missing_source_evidence"
	| "capped_source_evidence"
	| "null_source_evidence";

export interface WikiIntegrityIssue {
	code: WikiIntegrityIssueCode;
	message: string;
	path?: string;
}

export interface WikiIntegrity {
	state: WikiIntegrityState;
	/** Null when no valid recorded content hash or clean uncapped inventory was available to compare. */
	contentHashMatches: boolean | null;
	recordedContentHash: string | null;
	computedContentHash: string | null;
	/** True only when raw `meta.json` passed pre-sanitization validation with no lossy plan normalization. */
	metaValid: boolean;
	/** True when the `.pancode/wiki` walk hit a directory, entry, file, depth, or byte cap. */
	inventoryCapped: boolean;
	issues: WikiIntegrityIssue[];
}

/** Git HEAD relationship between wiki publication and the current workspace. */
export type WikiGitStatus = "same" | "advanced" | "unavailable";

export interface WikiGitState {
	state: WikiGitStatus;
	recordedHead: string | null;
	currentHead: string | null;
	reason?: string;
}

export type WikiCompletenessState = "complete" | "incomplete" | "unknown";

export interface WikiSnapshotCompleteness {
	state: WikiCompletenessState;
	pagesPlanned: number;
	pagesWritten: number;
	pagesPending: number;
	/** Planned pages whose status is not `"written"` (whether or not an older draft sits on disk). */
	pendingPaths: string[];
	/** Planned pages marked `"written"` whose `.md` file is absent from disk. */
	missingWrittenPaths: string[];
	/** Non-generated `.md` files on disk not present in `plan.pages` when a valid plan exists. */
	unplannedPaths: string[];
}

export type WikiDependencyChangeKind = "modified" | "deleted" | "added";

export interface WikiDependencyChange {
	/** Repository-relative POSIX path of the changed file. */
	path: string;
	kind: WikiDependencyChangeKind;
	/** SHA-256 recorded at wiki publication, or null when newly added or not recorded. */
	recordedHash: string | null;
	/** Current workspace SHA-256, or null when proven absent. */
	currentHash: string | null;
	/** True only when absence on disk was directly proven (ENOENT/ENOTDIR under verified non-symlink ancestors). */
	provenAbsent: boolean;
}

/** Per-page verification status; generated navigation inherits the worst covered status. */
export type WikiReadPageStatus = "verified" | "changed" | "pending" | "unknown";

export interface WikiSnapshotPage {
	/** Stable single-token SHA-256 path ID (e.g. `p_4f2a8c9b01d3e7a6`). */
	id: string;
	/** POSIX-relative path inside `.pancode/wiki`, e.g. `domains/dispatch.md`. */
	path: string;
	title: string;
	summary: string;
	/** True for generated navigation (`quickstart.md`, `index.md`, `<section>/index.md`). */
	generated: boolean;
	/** Bounded markdown body (without frontmatter). */
	body: string;
	/** True when `body` exceeded the snapshot per-page byte retention cap. */
	bodyTruncated: boolean;
	/** SHA-256 hex digest of the full raw `.md` bytes on disk for retrieval binding. */
	sha256: string;
	/** Raw frontmatter `sources` claims before existence pruning. */
	sources: string[];
	/** Raw frontmatter `tests` claims before existence pruning. */
	tests: string[];
	/** Canonical union of plan sources/dependencies, raw frontmatter sources/tests, and body citations. */
	dependencies: string[];
	status: WikiReadPageStatus;
	reasons: string[];
	/** Exact drifted dependencies with recorded and current hashes or proven absence. */
	changedDependencies: WikiDependencyChange[];
	/** True when `changedDependencies` exceeded the per-page retention cap. */
	changedDependenciesTruncated: boolean;
	/** Claimed dependencies whose state could not be certified (missing/null/unreadable evidence). */
	unknownDependencies: string[];
	/** Retained plan failure when the page is pending. */
	lastFailure?: WikiPageFailure;
}

/** Structured-cloneable read-only snapshot of `.pancode/wiki` and its live evidence. */
export interface WikiSnapshot {
	/** SHA-256 digest binding raw metadata (incl. plan), markdown inventory, source observations, and Git state. */
	identity: string;
	publication: WikiPublicationState;
	/** Wiki publication timestamp from `meta.json` (never invented; null when absent or invalid). */
	updatedAt: string | null;
	model: string | null;
	integrity: WikiIntegrity;
	git: WikiGitState;
	completeness: WikiSnapshotCompleteness;
	/** Bounded inventory of `.md` files on disk, including generated `quickstart.md` and `index.md`. */
	pages: WikiSnapshotPage[];
	/** True when markdown inventory or reads hit a walk/byte cap. */
	pagesTruncated: boolean;
}

export interface ReadWikiSnapshotOptions {
	/** Worker timeout in milliseconds (bounded; default 15_000 ms). */
	timeoutMs?: number;
}

export type WikiPageResolution =
	| { ok: true; page: WikiSnapshotPage }
	| { ok: false; kind: "not-found" | "ambiguous"; matches: WikiSnapshotPage[] };
