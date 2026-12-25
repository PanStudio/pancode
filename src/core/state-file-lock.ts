// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { randomBytes } from "node:crypto";
import {
	closeSync,
	type Dirent,
	openSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { makeDirectorySync } from "./make-directory.js";
import {
	type OwnerIdentity,
	ownerIdentity,
	ownerInSameEnvironment,
	ownerIsThisProcess,
	ownerState,
} from "./process-identity.js";

/**
 * The one cross-process advisory file lock. Every durable lock in the tree runs
 * through it (settings.yaml, the dispatch admission state file,
 * credentials.yaml, residency mutations) so there is a single staleness policy
 * instead of four that disagreed by a factor of 26.
 *
 * The lock is keyed by target path (`<target>.lock`) and records the owner's
 * host, pid, birth token, pid namespace and boot id. A holder is presumed gone
 * only when its pid is gone on this host; a record from another host is never
 * adjudicated here, and one from another pid namespace (an Apptainer container,
 * or the host seen from inside one) is never judged by a local pid. The age of
 * the lockfile decides only for a record whose owner cannot be read or probed, so
 * staleness is a backstop rather than a cap on how long a critical section may
 * legitimately take: the settings lock used to steal itself back from a healthy
 * writer after five seconds. Async holders additionally refresh the lockfile mtime while
 * they work, so even the backstop does not fire under a live holder. The sync
 * path blocks the event loop by construction and cannot run that timer; pid
 * liveness is what protects it.
 */

/** Consulted only for a recorded owner that cannot be probed from here. */
const STALE_LOCK_MS = 30_000;
/** A lock without a readable owner is lost once its mtime is this far from the clock in either direction... */
const OWNERLESS_LOCK_MS = 5_000;
/** ...and a second look this much later finds neither an owner nor another mtime. */
const OWNERLESS_LOCK_CONFIRM_MS = 50;
/** Well under both ages, so a slow holder never reads as an abandoned one, even to a user who may not read its lock. */
const REFRESH_LOCK_MS = 2_000;
/**
 * Default acquisition budget. Deliberately under the lease TTL (LEASE_TTL_MS):
 * the sync path blocks the event loop, so a process waiting here also stalls its
 * own lease heartbeat, and a wait longer than a lease lives would let a live
 * holder's lease expire under it. capacity-lease.ts asserts the relation.
 */
export const FILE_LOCK_ACQUIRE_TIMEOUT_MS = 20_000;

export interface StateFileLockOptions {
	/** Acquisition budget. Default `FILE_LOCK_ACQUIRE_TIMEOUT_MS`. */
	timeoutMs?: number;
	/** Cancel an asynchronous lock wait and never enter or commit its critical section. */
	signal?: AbortSignal;
	/**
	 * `run-unlocked` runs `fn` anyway when the lock cannot be taken. Residency
	 * mutations need it: serializing them is an optimization and must never fail
	 * or stall a turn. Everything else fails closed.
	 */
	onAcquireFailure?: "throw" | "run-unlocked";
	/**
	 * Reclaim a lock held on another host once its mtime is this old. Only for locks every holder takes through the
	 * asynchronous path, which refreshes the mtime every few seconds, so the age is the holder's lease expiry. Without
	 * it a foreign holder is never adjudicated.
	 */
	foreignExpiresMs?: number;
	/** What this holder is doing, recorded in the lock so a waiter can say who it waits for. */
	note?: string;
	/** An asynchronous wait found another holder, or the holder changed; null when its record cannot be read. */
	onContended?: (holder: StateFileLockHolder | null) => void;
}

interface LockOwner extends OwnerIdentity {
	token?: string;
	note?: string;
}

/** Per-module-instance nonce and active acquire tokens; an inactive token under this nonce is our own unreleased lock. */
const LOCK_INSTANCE_PREFIX = `${randomBytes(12).toString("hex")}:`;
let nextAcquireToken = 0;
const activeTokens = new Set<string>();

/** Who holds a lock, as its record states. A null `host` is this machine. */
interface StateFileLockHolder {
	pid: number;
	host: string | null;
	self: boolean;
	note: string | null;
}

function ownerHostLabel(owner: LockOwner): string {
	return owner.env !== undefined ? `${owner.host} (${owner.env})` : owner.host;
}

function lockHolder(lockPath: string): StateFileLockHolder | null {
	const owner = readLockOwner(lockPath);
	if (owner === null) return null;
	const foreign = !ownerInSameEnvironment(owner);
	return {
		pid: owner.pid,
		host: foreign ? ownerHostLabel(owner) : null,
		self: ownerIsThisProcess(owner),
		note: owner.note ?? null,
	};
}

function readLockOwner(lockPath: string): LockOwner | null {
	try {
		const record = JSON.parse(readFileSync(lockPath, "utf8")) as Record<string, unknown>;
		const { host, env, pid, birthToken, pidNs, bootId, token, note } = record;
		if (typeof host !== "string" || typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
		return {
			host,
			...(typeof env === "string" && env.length > 0 ? { env } : {}),
			pid,
			birthToken: typeof birthToken === "string" ? birthToken : null,
			pidNs: typeof pidNs === "string" ? pidNs : null,
			bootId: typeof bootId === "string" ? bootId : null,
			...(typeof token === "string" && token.length > 0 ? { token } : {}),
			...(typeof note === "string" ? { note } : {}),
		};
	} catch {
		return null;
	}
}

function lockfileMtimeMs(lockPath: string): number | null {
	try {
		return statSync(lockPath).mtimeMs;
	} catch {
		return null;
	}
}

/** Create the lock file exclusively; returns its active acquire token, or null when it already exists. */
function createLock(lockPath: string, note?: string): string | null {
	const token = `${LOCK_INSTANCE_PREFIX}${++nextAcquireToken}`;
	try {
		const fd = openSync(lockPath, "wx", 0o600);
		try {
			writeSync(
				fd,
				`${JSON.stringify({ ...ownerIdentity(), token, at: new Date().toISOString(), ...(note !== undefined ? { note } : {}) })}\n`,
			);
		} catch (err) {
			// A failed write (ENOSPC, EDQUOT) would leave an ownerless empty lock that blocks every waiter until it ages out.
			closeSync(fd);
			removeLockFile(lockPath);
			throw err;
		}
		closeSync(fd);
		// A process stopped between create and write, as by a suspend, may find its lock taken over when it resumes.
		if (readLockOwner(lockPath)?.token !== token) return null;
		activeTokens.add(token);
		return token;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
		return null;
	}
}

/**
 * Whether a lock's recorded owner is provably gone, the same test a stale takeover uses. `foreignExpiresMs` is the
 * option of the same name: only for a lock whose holders all refresh it asynchronously. The second look at an ownerless
 * lock blocks for OWNERLESS_LOCK_CONFIRM_MS; a caller that yields passes `sightings` and looks again that much later.
 */
export function stateLockIsAbandoned(
	lockPath: string,
	foreignExpiresMs?: number,
	sightings?: Map<string, number>,
): boolean {
	const owner = readLockOwner(lockPath);
	if (owner?.token?.startsWith(LOCK_INSTANCE_PREFIX)) return !activeTokens.has(owner.token);
	const state = owner === null ? "unknown" : ownerState(owner);
	if (state !== "unknown") return state === "gone";
	// Another host or OS/WSL environment without an opted-in lease is never adjudicated.
	if (owner !== null && foreignExpiresMs === undefined && !ownerInSameEnvironment(owner)) return false;
	const mtimeMs = lockfileMtimeMs(lockPath);
	if (mtimeMs === null) return false;
	const ageMs = Date.now() - mtimeMs;
	// A foreign lease, or this host's record from a pid namespace not visible here (a container that has exited, or the
	// host seen from inside one): the age backstop, which an async holder's refresh keeps from firing.
	if (owner !== null) return ageMs > (foreignExpiresMs ?? STALE_LOCK_MS);
	// A power cut can keep a lock file and lose its text (#112). A live lock is without text only between its create and
	// its write, and its mtime may be far off when another machine's clock stamps the files, so the mtime alone is no proof.
	if (Math.abs(ageMs) <= OWNERLESS_LOCK_MS) return false;
	if (sightings !== undefined) {
		const seenMtimeMs = sightings.get(lockPath);
		sightings.set(lockPath, mtimeMs);
		return seenMtimeMs === mtimeMs;
	}
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, OWNERLESS_LOCK_CONFIRM_MS);
	return readLockOwner(lockPath) === null && lockfileMtimeMs(lockPath) === mtimeMs;
}

/** Remove a lock whose owner is provably gone, under the same reclaim guard a waiter uses. */
export function clearAbandonedStateLock(lockPath: string, foreignExpiresMs?: number): void {
	if (stateLockIsAbandoned(lockPath, foreignExpiresMs)) reclaimAbandonedLock(lockPath, foreignExpiresMs);
}

function removeLockFile(lockPath: string): void {
	try {
		unlinkSync(lockPath);
	} catch {
		// Already gone, or temporarily unwritable; callers treat unlink failure as non-fatal.
	}
}

/**
 * Remove an abandoned lock under an exclusive reclaim guard. POSIX has no conditional unlink, so a waiter acting on an
 * earlier read of the dead owner would delete the fresh lock another waiter just took. Inside the guard the only other
 * deleter of this file is its owner, and the re-read proves that owner gone, so the file cannot change before the
 * unlink. The guard is held for a few synchronous syscalls. A guard left by a holder that died in that window is itself
 * reclaimed by owner, and two waiters racing that recovery in the same instant is an accepted double fault.
 */
function reclaimAbandonedLock(lockPath: string, foreignExpiresMs?: number, sightings?: Map<string, number>): boolean {
	// Ends in .lock so a forced release of a dead owner's locks also clears a guard it left (#439).
	const guardPath = `${lockPath}.reclaim.lock`;
	let guardToken = createLock(guardPath);
	if (guardToken === null) {
		if (!stateLockIsAbandoned(guardPath, foreignExpiresMs, sightings)) return false;
		removeLockFile(guardPath);
		guardToken = createLock(guardPath);
		if (guardToken === null) return false;
	}
	try {
		if (stateLockIsAbandoned(lockPath, foreignExpiresMs, sightings)) removeLockFile(lockPath);
	} finally {
		release(guardPath, guardToken);
	}
	return true;
}

/** Acquire token once the lock is ours, or null. Steals only from an owner that is gone or our own unreleased lock. */
function tryAcquire(
	lockPath: string,
	note?: string,
	foreignExpiresMs?: number,
	sightings?: Map<string, number>,
): string | null {
	const token = createLock(lockPath, note);
	if (token !== null) return token;
	if (!stateLockIsAbandoned(lockPath, foreignExpiresMs, sightings)) return null;
	if (!reclaimAbandonedLock(lockPath, foreignExpiresMs, sightings)) return null;
	// Acquire in the same attempt as the reclaim: a caller with no wait budget, such as a recovery writer, would
	// otherwise reclaim a dead owner's lock and still give up (#434).
	return createLock(lockPath, note);
}

/** The acquisition budget ran out while another holder kept the lock. Callers that refuse on it can tell it from a failure. */
export class StateFileLockTimeoutError extends Error {
	/** The acquisition budget that ran out. */
	readonly timeoutMs: number;
	constructor(message: string, timeoutMs: number) {
		super(message);
		this.name = "StateFileLockTimeoutError";
		this.timeoutMs = timeoutMs;
	}
}

/** The holder's command line, read only for a pid this host's /proc can name; null otherwise. */
function holderCommand(owner: LockOwner): string | null {
	if (!ownerInSameEnvironment(owner)) return null;
	if (owner.pidNs !== null && owner.pidNs !== ownerIdentity().pidNs) return null;
	try {
		const command = readFileSync(`/proc/${owner.pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
		return command.length > 0 ? (command.length > 160 ? `${command.slice(0, 157)}...` : command) : null;
	} catch {
		return null;
	}
}

/**
 * The remedy for a lock wait that ran out: it names the holder and says to wait for it or stop it. Only an owner that
 * is provably gone is a lock to delete; a live one is never, and one that cannot be checked from here is deleted only
 * once the operator has seen it gone.
 */
function lockTimeoutRemedy(lockPath: string): string {
	const owner = readLockOwner(lockPath);
	if (owner === null)
		return `its owner record cannot be read; it is reclaimed once its file time is more than ${OWNERLESS_LOCK_MS / 1000} s from this machine's clock`;
	const foreign = !ownerInSameEnvironment(owner);
	const host = foreign ? ownerHostLabel(owner) : owner.host;
	const state = ownerState(owner);
	if (state === "gone") return `its owner pid ${owner.pid} on ${host} is gone; delete ${lockPath}`;
	const command = state === "alive" ? holderCommand(owner) : null;
	const holder = `pid ${owner.pid} on ${host}${command !== null ? ` (${command})` : ""}${owner.note !== undefined ? `, ${owner.note}` : ""}`;
	if (state === "alive") return `held by ${holder}; wait for it to finish or stop that process`;
	return `held by ${holder}, which cannot be checked from here; wait for it, or delete ${lockPath} once that process is gone`;
}

function timeoutError(lockPath: string, timeoutMs: number): Error {
	return new StateFileLockTimeoutError(
		`timed out after ${timeoutMs}ms waiting for ${lockPath}: ${lockTimeoutRemedy(lockPath)}`,
		timeoutMs,
	);
}

function backoffMs(attempt: number): number {
	return Math.min(100, 5 * 2 ** Math.min(attempt, 5));
}

function release(lockPath: string, token: string): void {
	activeTokens.delete(token);
	// Only unlink a lock carrying this acquire's exact token. If ours was replaced
	// (including by a legacy tokenless record), deleting here would open another holder's section.
	// A failed unlink (e.g. unwritable dir) stays recoverable because `token` is already inactive.
	if (readLockOwner(lockPath)?.token !== token) return;
	removeLockFile(lockPath);
}

/**
 * Keep a held lock's mtime current so the staleness backstop cannot fire under
 * a live holder. Only the async path can do this; see the module comment.
 */
function startRefresh(lockPath: string): () => void {
	const timer = setInterval(() => {
		const at = new Date();
		try {
			utimesSync(lockPath, at, at);
		} catch {
			// Released or stolen; `release` re-checks ownership either way.
		}
	}, REFRESH_LOCK_MS);
	timer.unref();
	return () => clearInterval(timer);
}

/** Synchronous variant for admission planners whose host API cannot yield. */
export function withStateFileLockSync<T>(targetPath: string, fn: () => T, options: StateFileLockOptions = {}): T {
	const lockPath = `${targetPath}.lock`;
	const timeoutMs = options.timeoutMs ?? FILE_LOCK_ACQUIRE_TIMEOUT_MS;
	let token: string | null = null;
	try {
		options.signal?.throwIfAborted();
		makeDirectorySync(dirname(lockPath));
		const deadlineMs = performance.now() + timeoutMs;
		for (let attempt = 1; ; attempt += 1) {
			token = tryAcquire(lockPath, options.note);
			if (token !== null) break;
			options.signal?.throwIfAborted();
			if (performance.now() > deadlineMs) throw timeoutError(lockPath, timeoutMs);
			// Atomics.wait rather than a timer: the callers of this variant are
			// inside host APIs that cannot yield.
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, backoffMs(attempt));
		}
	} catch (err) {
		options.signal?.throwIfAborted();
		if (options.onAcquireFailure !== "run-unlocked") throw err;
	}
	try {
		return fn();
	} finally {
		if (token !== null) release(lockPath, token);
	}
}

/**
 * Run `fn` under the lock only if the lock is free right now; never waits and
 * never blocks. A caller with an asynchronous fallback keeps its uncontended
 * path synchronous with this, and waits through `withStateFileLockSection`
 * only when another holder is present.
 */
export function tryWithStateFileLockSync<T>(
	targetPath: string,
	fn: () => T,
): { held: true; value: T } | { held: false } {
	const lockPath = `${targetPath}.lock`;
	makeDirectorySync(dirname(lockPath));
	const token = tryAcquire(lockPath);
	if (token === null) return { held: false };
	try {
		return { held: true, value: fn() };
	} finally {
		release(lockPath, token);
	}
}

/**
 * The asynchronous acquisition loop shared by both yielding variants. `enter`
 * runs in the same synchronous step that took the lock, so nothing else in
 * this process runs between acquisition and the critical section.
 */
async function acquireAsync<T>(
	lockPath: string,
	options: StateFileLockOptions,
	enter: (token: string | null) => T | Promise<T>,
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? FILE_LOCK_ACQUIRE_TIMEOUT_MS;
	let token: string | null = null;
	try {
		options.signal?.throwIfAborted();
		makeDirectorySync(dirname(lockPath));
		const deadlineMs = performance.now() + timeoutMs;
		let reported: number | null | undefined;
		const sightings = new Map<string, number>();
		for (let attempt = 1; ; attempt += 1) {
			token = tryAcquire(lockPath, options.note, options.foreignExpiresMs, sightings);
			if (token !== null) break;
			options.signal?.throwIfAborted();
			// A wait without a budget still gets the second look at an ownerless lock, or it would give up on it every time.
			if (performance.now() > deadlineMs && sightings.size < attempt) throw timeoutError(lockPath, timeoutMs);
			if (options.onContended) {
				const holder = lockHolder(lockPath);
				if ((holder?.pid ?? null) !== reported) {
					reported = holder?.pid ?? null;
					options.onContended(holder);
				}
			}
			const base = Math.max(backoffMs(attempt), sightings.size > 0 ? OWNERLESS_LOCK_CONFIRM_MS : 0);
			const delayMs = base + Math.floor(Math.random() * base);
			if (options.signal) await sleep(delayMs, undefined, { signal: options.signal });
			else await sleep(delayMs);
		}
		options.signal?.throwIfAborted();
	} catch (err) {
		// An abort that lands after a successful acquisition must hand the lock
		// back: the rethrow below skips the caller's release, and a live pid
		// keeps every other waiter out until this process exits.
		if (token !== null) {
			release(lockPath, token);
			token = null;
		}
		options.signal?.throwIfAborted();
		if (options.onAcquireFailure !== "run-unlocked") throw err;
	}
	return enter(token);
}

export async function withStateFileLock<T>(
	targetPath: string,
	fn: () => T | Promise<T>,
	options: StateFileLockOptions = {},
): Promise<T> {
	const lockPath = `${targetPath}.lock`;
	return acquireAsync(lockPath, options, async (token) => {
		const stopRefresh = token !== null ? startRefresh(lockPath) : null;
		try {
			return await fn();
		} finally {
			stopRefresh?.();
			if (token !== null) release(lockPath, token);
		}
	});
}

/**
 * Wait for the lock without blocking the event loop, then run a synchronous
 * critical section and release before returning. `withStateFileLock` holds the
 * lock across at least one microtask after `fn` returns; a same-process
 * `withStateFileLockSync` caller reached in that gap would spin on its own pid
 * until the acquisition budget runs out. Admission paths that mix both
 * variants on one lock use this one.
 */
export function withStateFileLockSection<T>(
	targetPath: string,
	fn: () => T,
	options: StateFileLockOptions = {},
): Promise<T> {
	const lockPath = `${targetPath}.lock`;
	return acquireAsync(lockPath, options, (token) => {
		try {
			return fn();
		} finally {
			if (token !== null) release(lockPath, token);
		}
	});
}

/** The owner triple a forced release matches; see `releaseStateLocksOwnedBy`. */
export interface StateLockOwner {
	host: string;
	pid: number;
	birth: string | null;
}

function lockFilesUnder(root: string, depth: number): string[] {
	let entries: Dirent[];
	try {
		entries = readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const found: string[] = [];
	for (const entry of entries) {
		const path = join(root, entry.name);
		if (entry.isFile() && entry.name.endsWith(".lock")) found.push(path);
		else if (entry.isDirectory() && depth > 0) found.push(...lockFilesUnder(path, depth - 1));
	}
	return found;
}

/**
 * Remove every `*.lock` under `root` (two directory levels deep) whose recorded
 * owner is exactly `owner`. `tryAcquire` never adjudicates a foreign host, so
 * a lock left by a dead owner on another host blocks forever; this is the
 * release `pancode session terminate --force` runs once that owner's session
 * heartbeat is stale (#439). A record without a host or birth token is never
 * matched: only the full triple identifies the dead process.
 */
export function releaseStateLocksOwnedBy(root: string, owner: StateLockOwner): string[] {
	if (owner.birth === null) return [];
	const released: string[] = [];
	for (const lockPath of lockFilesUnder(root, 2)) {
		const held = readLockOwner(lockPath);
		if (held?.host !== owner.host || held.pid !== owner.pid || held.birthToken !== owner.birth) continue;
		try {
			unlinkSync(lockPath);
			released.push(lockPath);
		} catch {
			// Already gone.
		}
	}
	return released;
}
