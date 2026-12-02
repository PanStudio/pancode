// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { existsSync, readFileSync, renameSync } from "node:fs";
import path from "node:path";
import { makeDirectorySync } from "../make-directory.js";
import { type OwnerIdentity, ownerIdentity, ownerIsThisProcess, ownerState } from "../process-identity.js";
import { safeResourceWrite } from "../safe-resource-write.js";
import { withStateFileLockSync } from "../state-file-lock.js";

/** Map from managed host path to the live process identities holding it. */
type OwnerHolders = Record<string, OwnerIdentity[]>;

function isNullableString(value: unknown): value is string | null {
	return typeof value === "string" || value === null;
}

function isOwnerIdentity(value: unknown): value is OwnerIdentity {
	if (typeof value !== "object" || value === null) return false;
	if (!("host" in value) || !("pid" in value) || !("birthToken" in value) || !("pidNs" in value) || !("bootId" in value))
		return false;
	return (
		typeof value.host === "string" &&
		typeof value.pid === "number" &&
		Number.isInteger(value.pid) &&
		value.pid > 0 &&
		isNullableString(value.birthToken) &&
		isNullableString(value.pidNs) &&
		isNullableString(value.bootId)
	);
}

/** Unknown state (another host on shared NFS, or an invisible PID namespace) counts as live and is never reaped. */
function isHolderLive(holder: OwnerIdentity): boolean {
	return ownerState(holder) !== "gone";
}

function isErrnoCode(error: unknown, code: string): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function readOwnerHolders(recordPath: string): OwnerHolders | "corrupt" {
	let raw: string;
	try {
		raw = readFileSync(recordPath, "utf8");
	} catch (error) {
		if (isErrnoCode(error, "ENOENT")) return {};
		// Present but unreadable record: fail closed so live holders are never overwritten or dropped.
		return "corrupt";
	}
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return "corrupt";
		const holders: OwnerHolders = {};
		for (const [entryPath, entries] of Object.entries(parsed)) {
			if (!Array.isArray(entries) || !entries.every(isOwnerIdentity)) return "corrupt";
			if (entries.length > 0) holders[entryPath] = entries;
		}
		return holders;
	} catch {
		// Present but unparseable record: fail closed so live holders are never overwritten or dropped.
		return "corrupt";
	}
}

function writeOwnerHolders(recordPath: string, holders: OwnerHolders): void {
	safeResourceWrite(recordPath, `${JSON.stringify(holders, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

/**
 * Rename an unreadable or unparseable holder record to a sibling backup under the state file lock (never deleting it)
 * so later bwrap launches can record holds again without touching any pre-existing paths.
 */
function moveCorruptRecordAside(recordPath: string): boolean {
	try {
		renameSync(recordPath, `${recordPath}.corrupt-${Date.now()}`);
		return true;
	} catch {
		// Leave the record alone if renaming fails; callers fail closed without overwriting or deleting it.
		return false;
	}
}

export interface AcquireOwnerHoldsOptions {
	recordPath: string;
	candidates: ReadonlyArray<string>;
	exists: (entryPath: string) => boolean;
	/** True when an existing entry is a PanCode-managed artifact rather than operator data. */
	isManaged: (entryPath: string) => boolean;
	/** Remove a managed entry once no live holder remains. */
	remove: (entryPath: string) => void;
	/** Create an absent entry before recording its hold; omitted when the sandbox itself creates it on spawn. */
	create?: (entryPath: string) => boolean;
	/** Reap dead-owner entries already in the record during acquire, even when `candidates` is empty. */
	reapStaleOnAcquire?: boolean;
}

/**
 * Acquire process-scoped holds on `candidates` under `recordPath`'s state file lock, optionally creating absent
 * entries and reaping stale dead-owner entries. Returns an idempotent non-throwing release callback that drops
 * `self`'s holds and removes entries whose live holders drop to zero.
 */
export function acquireOwnerHolds(options: AcquireOwnerHoldsOptions): () => void {
	const { recordPath, exists, isManaged, remove, create, reapStaleOnAcquire = false } = options;
	const uniqueCandidates = [...new Set(options.candidates)];
	if (uniqueCandidates.length === 0 && (!reapStaleOnAcquire || !existsSync(recordPath))) return () => {};
	const candidateSet = new Set(uniqueCandidates);
	const self = ownerIdentity();
	makeDirectorySync(path.dirname(recordPath), 0o700);
	const held: string[] = [];
	withStateFileLockSync(recordPath, () => {
		const read = readOwnerHolders(recordPath);
		let holders: OwnerHolders;
		if (read === "corrupt") {
			if (!moveCorruptRecordAside(recordPath)) return;
			holders = {};
		} else {
			holders = read;
		}
		const next: OwnerHolders = reapStaleOnAcquire ? {} : holders;
		const toReap = new Set<string>();
		const reclaimed = new Set<string>();
		let dirty = false;
		if (reapStaleOnAcquire) {
			for (const [recordedPath, list] of Object.entries(holders)) {
				const live = list.filter(isHolderLive);
				if (live.length < list.length) dirty = true;
				if (live.length > 0) {
					next[recordedPath] = live;
				} else if (candidateSet.has(recordedPath) && isManaged(recordedPath)) {
					reclaimed.add(recordedPath);
				} else {
					toReap.add(recordedPath);
				}
			}
		}
		const createdThisCall: string[] = [];
		for (const entryPath of uniqueCandidates) {
			if (!exists(entryPath)) {
				if (create !== undefined) {
					if (!create(entryPath)) continue;
					createdThisCall.push(entryPath);
				}
				const live = reapStaleOnAcquire ? [...(next[entryPath] ?? [])] : (next[entryPath] ?? []).filter(isHolderLive);
				live.push(self);
				next[entryPath] = live;
				held.push(entryPath);
				dirty = true;
			} else if ((next[entryPath] !== undefined || reclaimed.has(entryPath)) && isManaged(entryPath)) {
				const live = reapStaleOnAcquire ? [...(next[entryPath] ?? [])] : (next[entryPath] ?? []).filter(isHolderLive);
				live.push(self);
				next[entryPath] = live;
				held.push(entryPath);
				dirty = true;
			}
		}
		// Remove stale entries inside the lock before updating the record so a crash cannot orphan them.
		for (const stale of toReap) {
			remove(stale);
		}
		if (dirty) {
			try {
				writeOwnerHolders(recordPath, next);
			} catch (error) {
				for (const entryPath of createdThisCall) {
					remove(entryPath);
				}
				throw error;
			}
		}
	});
	if (held.length === 0) return () => {};
	let released = false;
	return () => {
		if (released) return;
		released = true;
		releaseOwnerHolds(recordPath, held, self, remove);
	};
}

/**
 * Release `self`'s holds on `held` in `recordPath` under the state file lock, removing any recorded path
 * whose live holders drop to zero (including dead-owner holds left by crashed processes) via `remove`.
 * Non-throwing: callers run this from child exit listeners.
 */
function releaseOwnerHolds(
	recordPath: string,
	held: ReadonlyArray<string>,
	self: OwnerIdentity,
	remove: (entryPath: string) => void,
): void {
	try {
		withStateFileLockSync(recordPath, () => {
			const holders = readOwnerHolders(recordPath);
			if (holders === "corrupt") {
				// Move aside without removing any path so another live holder's entry stays intact.
				moveCorruptRecordAside(recordPath);
				return;
			}
			// Only drop entries whose record actually lived in this file: if a corrupt record was moved aside
			// after hold, a missing entry leaves the path alone so another live holder is not detached.
			for (const entryPath of held) {
				const list = holders[entryPath];
				if (!list) continue;
				const idx = list.findIndex((entry) => ownerIsThisProcess(entry) && entry.birthToken === self.birthToken);
				if (idx !== -1) list.splice(idx, 1);
			}
			const next: OwnerHolders = {};
			const toRemove = new Set<string>();
			for (const [entryPath, list] of Object.entries(holders)) {
				const live = list.filter(isHolderLive);
				if (live.length > 0) next[entryPath] = live;
				else toRemove.add(entryPath);
			}
			// Remove inside the lock before updating the record so no concurrent launch races removal and a crash cannot orphan entries.
			for (const entryPath of toRemove) {
				try {
					remove(entryPath);
				} catch {
					// Runs from a child's exit listener; a missing, non-empty, or operator-owned path stays.
				}
			}
			writeOwnerHolders(recordPath, next);
		});
	} catch {
		// Release runs from child exit listeners; leave any unremoved entry for the next sweep instead of throwing.
	}
}
