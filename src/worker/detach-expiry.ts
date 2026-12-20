// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Suspend-inclusive boot-clock adapter, 8-hour retention lease evaluator,
 * tokenless expiry sweeper, and detached sweeper coordinator for remote SSH
 * delivery spools (#41).
 *
 * Wall-clock time is never used to compute spool age or extend retention.
 */

import { execFileSync, spawn } from "node:child_process";
import {
	closeSync,
	constants as fsConstants,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { uptime } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDirectorySync } from "../core/make-directory.js";
import { fsyncDirectory, safeResourceWrite } from "../core/safe-resource-write.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	canonicalDeliveryJson,
	DELIVERY_ID_RE,
	DELIVERY_TTL_MS,
	parseStrictJsonObject,
} from "../lib/worker-wire/delivery-codec.js";
import { DETACH_RUN_ID_RE } from "../lib/worker-wire/spec-contract.js";

const BOOT_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/u;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const RECEIPT_FILE_RE = /^receipt-([0-9a-f]{32})\.json$/u;
const REMOTE_SPOOL_DIR_RE = /^remote-([a-zA-Z0-9_-]{4,64})$/u;
const SWEEPER_POLL_INTERVAL_MS = 60_000;
const SWEEPER_MAX_LIFETIME_MS = DELIVERY_TTL_MS + 120_000;
const LOCK_STALE_CHECK_ATTEMPTS = 40;

export interface SpoolClock {
	bootId(): string | null;
	bootElapsedMs(): number | null;
	wallNowMs(): number;
}

export interface SpoolClockSample {
	bootId: string;
	bootElapsedMs: number;
}

export interface ExpiryLeaseInput {
	finishedBootId: string;
	finishedMonotonicMs: number;
	expiresAfterMs: number;
}

export type SpoolExpiryReason =
	| "ttl_elapsed"
	| "clock_unavailable"
	| "boot_changed"
	| "clock_rollback"
	| "invalid_lease";

export type SpoolExpiryEvaluation =
	| { state: "active"; expired: false; remainingMs: number; reason: null }
	| { state: "expired"; expired: true; remainingMs: 0; reason: "ttl_elapsed" }
	| {
			state: "unknown_age";
			expired: true;
			remainingMs: null;
			reason: Exclude<SpoolExpiryReason, "ttl_elapsed">;
	  };

export interface SweepExpiredResult {
	purgedSpools: string[];
	purgedTombstones: string[];
	skippedActive: number;
	skippedUnknownClock: number;
}

function readLinuxBootId(): string | null {
	try {
		const raw = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
		return BOOT_ID_RE.test(raw) ? raw : null;
	} catch {
		return null;
	}
}

function readLinuxBootElapsedMs(): number | null {
	try {
		const raw = readFileSync("/proc/uptime", "utf8").trim();
		const first = raw.split(/\s+/u, 1)[0];
		if (first === undefined || first.length === 0) return null;
		const seconds = Number(first);
		if (!Number.isFinite(seconds) || seconds < 0) return null;
		const ms = Math.floor(seconds * 1000);
		return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
	} catch {
		return null;
	}
}

function readDarwinBootId(): string | null {
	try {
		const uuid = execFileSync("sysctl", ["-n", "kern.bootsessionuuid"], {
			encoding: "utf8",
			timeout: 1_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (BOOT_ID_RE.test(uuid)) return `darwin:${uuid.toLowerCase()}`;
	} catch {
		// Fall through to kern.boottime identity.
	}
	try {
		const raw = execFileSync("sysctl", ["-n", "kern.boottime"], {
			encoding: "utf8",
			timeout: 1_000,
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		const match = /sec\s*=\s*(\d+)\s*,\s*usec\s*=\s*(\d+)/u.exec(raw);
		if (match?.[1] !== undefined && match[2] !== undefined) {
			return `darwin-boot:${match[1]}.${match[2]}`;
		}
	} catch {
		// Unobservable on this host.
	}
	return null;
}

function readDarwinBootElapsedMs(): number | null {
	if (readDarwinBootId() === null) return null;
	const seconds = uptime();
	if (!Number.isFinite(seconds) || seconds < 0) return null;
	const ms = Math.floor(seconds * 1000);
	return Number.isSafeInteger(ms) && ms >= 0 ? ms : null;
}

/** Real host `SpoolClock` backed by suspend-inclusive boottime and OS boot identity. Fails closed on unsupported hosts. */
export function systemSpoolClock(): SpoolClock {
	return {
		bootId(): string | null {
			if (process.platform === "linux") return readLinuxBootId();
			if (process.platform === "darwin") return readDarwinBootId();
			return null;
		},
		bootElapsedMs(): number | null {
			if (process.platform === "linux") return readLinuxBootElapsedMs();
			if (process.platform === "darwin") return readDarwinBootElapsedMs();
			return null;
		},
		wallNowMs(): number {
			return Date.now();
		},
	};
}

/**
 * Sample `bootId` strictly before and after `bootElapsedMs`. Returns null if
 * either value is unavailable, invalid, or changes across the sample.
 */
export function sampleSpoolClock(clock: SpoolClock): SpoolClockSample | null {
	const before = clock.bootId();
	if (before === null || !BOOT_ID_RE.test(before)) return null;
	const elapsed = clock.bootElapsedMs();
	if (elapsed === null || typeof elapsed !== "number" || !Number.isSafeInteger(elapsed) || elapsed < 0) {
		return null;
	}
	const after = clock.bootId();
	if (after === null || after !== before) return null;
	return { bootId: before, bootElapsedMs: elapsed };
}

/**
 * Evaluate a finalized delivery's 8-hour lease against `clock`.
 * Active iff identical trusted boot and `0 <= age < expiresAfterMs`.
 * Equality expires; boot change, clock unavailability, or rollback fails closed as `unknown_age`.
 */
export function evaluateSpoolExpiry(lease: ExpiryLeaseInput, clock: SpoolClock): SpoolExpiryEvaluation {
	if (
		typeof lease.finishedBootId !== "string" ||
		!BOOT_ID_RE.test(lease.finishedBootId) ||
		!Number.isSafeInteger(lease.finishedMonotonicMs) ||
		lease.finishedMonotonicMs < 0 ||
		!Number.isSafeInteger(lease.expiresAfterMs) ||
		lease.expiresAfterMs <= 0 ||
		lease.expiresAfterMs > DELIVERY_TTL_MS
	) {
		return { state: "unknown_age", expired: true, remainingMs: null, reason: "invalid_lease" };
	}
	const sample = sampleSpoolClock(clock);
	if (sample === null) {
		return { state: "unknown_age", expired: true, remainingMs: null, reason: "clock_unavailable" };
	}
	if (sample.bootId !== lease.finishedBootId) {
		return { state: "unknown_age", expired: true, remainingMs: null, reason: "boot_changed" };
	}
	const age = sample.bootElapsedMs - lease.finishedMonotonicMs;
	if (!Number.isSafeInteger(age) || age < 0) {
		return { state: "unknown_age", expired: true, remainingMs: null, reason: "clock_rollback" };
	}
	if (age >= lease.expiresAfterMs) {
		return { state: "expired", expired: true, remainingMs: 0, reason: "ttl_elapsed" };
	}
	return {
		state: "active",
		expired: false,
		remainingMs: lease.expiresAfterMs - age,
		reason: null,
	};
}

/** Observe a stable process-start identity for `pid` to distinguish live workers from PID reuse. */
export function observeProcessStartId(pid: number): string | null {
	if (!Number.isSafeInteger(pid) || pid <= 1) return null;
	if (process.platform !== "linux") return null;
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const closeParen = stat.lastIndexOf(")");
		if (closeParen < 0) return null;
		const fields = stat
			.slice(closeParen + 1)
			.trim()
			.split(/\s+/u);
		// Field 22 (starttime) is index 19 after comm (field 2).
		const startTicks = fields[19];
		if (startTicks === undefined || !/^\d+$/u.test(startTicks)) return null;
		return `linux:${startTicks}`;
	} catch {
		return null;
	}
}

function isOwnedDirectory(dirPath: string): boolean {
	try {
		const stat = lstatSync(dirPath);
		if (!stat.isDirectory()) return false;
		if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return false;
		return true;
	} catch {
		return false;
	}
}

function isPidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function tryAcquireFileLock(lockPath: string): (() => void) | null {
	const ownPayload = `${JSON.stringify({
		pid: process.pid,
		startId: observeProcessStartId(process.pid),
		at: Date.now(),
	})}\n`;
	for (let attempt = 0; attempt < LOCK_STALE_CHECK_ATTEMPTS; attempt += 1) {
		try {
			const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
			try {
				const buf = Buffer.from(ownPayload, "utf8");
				for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
			} finally {
				closeSync(fd);
			}
			let released = false;
			return () => {
				if (released) return;
				released = true;
				try {
					unlinkSync(lockPath);
				} catch {
					// Lock already removed.
				}
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
			// Inspect holder; reclaim only when holder PID is proven dead or reused.
			try {
				const holderStat = lstatSync(lockPath);
				if (!holderStat.isFile() || (typeof process.getuid === "function" && holderStat.uid !== process.getuid())) {
					return null;
				}
				const fd = openSync(lockPath, fsConstants.O_RDONLY | O_NOFOLLOW);
				let raw: string;
				try {
					raw = readFileSync(fd, "utf8");
				} finally {
					closeSync(fd);
				}
				const parsed = JSON.parse(raw) as { pid?: unknown; startId?: unknown };
				const holderPid = typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) ? parsed.pid : null;
				if (holderPid === null) return null;
				if (holderPid === process.pid) return null;
				if (!isPidAlive(holderPid)) {
					try {
						unlinkSync(lockPath);
					} catch {
						// Race with another reclaimer.
					}
					continue;
				}
				const recordedStart = typeof parsed.startId === "string" ? parsed.startId : null;
				const currentStart = observeProcessStartId(holderPid);
				if (recordedStart !== null && currentStart !== null && recordedStart !== currentStart) {
					try {
						unlinkSync(lockPath);
					} catch {
						// Race with another reclaimer.
					}
					continue;
				}
				return null;
			} catch {
				return null;
			}
		}
	}
	return null;
}

function readUnauthenticatedLease(
	filePath: string,
): { runId: string; deliveryId: string; lease: ExpiryLeaseInput } | null {
	let fd: number | null = null;
	try {
		fd = openSync(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
		const raw = readFileSync(fd, "utf8").trim();
		const obj = parseStrictJsonObject(raw, filePath);
		if (obj.version !== 1) return null;
		if (typeof obj.runId !== "string" || !DETACH_RUN_ID_RE.test(obj.runId)) return null;
		if (typeof obj.deliveryId !== "string" || !DELIVERY_ID_RE.test(obj.deliveryId)) return null;
		if (typeof obj.finishedBootId !== "string" || !BOOT_ID_RE.test(obj.finishedBootId)) return null;
		if (
			typeof obj.finishedMonotonicMs !== "number" ||
			!Number.isSafeInteger(obj.finishedMonotonicMs) ||
			obj.finishedMonotonicMs < 0
		) {
			return null;
		}
		if (typeof obj.expiresAfterMs !== "number" || !Number.isSafeInteger(obj.expiresAfterMs) || obj.expiresAfterMs <= 0) {
			return null;
		}
		// Never trust unauthenticated metadata to extend retention beyond DELIVERY_TTL_MS.
		const boundedTtl = Math.min(obj.expiresAfterMs, DELIVERY_TTL_MS);
		return {
			runId: obj.runId,
			deliveryId: obj.deliveryId,
			lease: {
				finishedBootId: obj.finishedBootId,
				finishedMonotonicMs: obj.finishedMonotonicMs,
				expiresAfterMs: boundedTtl,
			},
		};
	} catch {
		return null;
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

function writeExpiredTombstone(
	runsDir: string,
	runId: string,
	deliveryId: string,
	reason: SpoolExpiryReason,
	purgedAtMs: number,
): void {
	try {
		const runDir = join(runsDir, runId);
		makeDirectorySync(runDir, 0o700);
		if (!isOwnedDirectory(runDir)) return;
		const payload = canonicalDeliveryJson({
			version: 1,
			runId,
			deliveryId,
			reason,
			purgedAtMs: Number.isSafeInteger(purgedAtMs) && purgedAtMs >= 0 ? purgedAtMs : 0,
		});
		safeResourceWrite(join(runDir, `expired-${deliveryId}.json`), `${payload}\n`, { mode: 0o600, durable: true });
	} catch {
		// Best-effort bounded non-secret expiry notice.
	}
}

/**
 * Tokenless expiry sweep across `<stateDir>/runs/remote-*` and
 * `<stateDir>/runs/<runId>/receipt-*.json`.
 *
 * Purges only finalized spools and receipt tombstones proven expired or from a
 * prior boot, under per-run owner-checked locks. Never touches active live
 * workers or user checkouts, and leaves unreadable/transient-clock spools
 * intact for explicit denied/incomplete reporting.
 */
export function sweepExpiredRemoteSpools(
	stateDir: string = pancodeStateDir(),
	clock: SpoolClock = systemSpoolClock(),
	opts?: { skipRunId?: string },
): SweepExpiredResult {
	const result: SweepExpiredResult = {
		purgedSpools: [],
		purgedTombstones: [],
		skippedActive: 0,
		skippedUnknownClock: 0,
	};
	const runsDir = join(stateDir, "runs");
	if (!isOwnedDirectory(runsDir)) return result;

	let entries: string[];
	try {
		entries = readdirSync(runsDir);
	} catch {
		return result;
	}

	for (const name of entries) {
		const spoolMatch = REMOTE_SPOOL_DIR_RE.exec(name);
		if (spoolMatch?.[1] !== undefined) {
			const runId = spoolMatch[1];
			if (opts?.skipRunId === runId) continue;
			const spoolDir = join(runsDir, name);
			if (!isOwnedDirectory(spoolDir)) continue;

			const lockPath = join(runsDir, `.lock-remote-${runId}`);
			const release = tryAcquireFileLock(lockPath);
			if (release === null) {
				result.skippedActive += 1;
				continue;
			}
			try {
				const metaPath = join(spoolDir, "meta.json");
				const parsed = readUnauthenticatedLease(metaPath);
				if (parsed === null || parsed.runId !== runId) {
					// Either still running (running.json only), legacy, or corrupt metadata; never purge live/corrupt data here.
					continue;
				}
				const evaluation = evaluateSpoolExpiry(parsed.lease, clock);
				if (evaluation.state === "active") {
					result.skippedActive += 1;
					continue;
				}
				if (evaluation.state === "unknown_age" && evaluation.reason !== "boot_changed") {
					result.skippedUnknownClock += 1;
					continue;
				}
				writeExpiredTombstone(runsDir, runId, parsed.deliveryId, evaluation.reason, clock.wallNowMs());
				rmSync(spoolDir, { recursive: true, force: true });
				fsyncDirectory(runsDir);
				result.purgedSpools.push(runId);
			} catch {
				// Leave intact on unexpected I/O error.
			} finally {
				release();
			}
			continue;
		}

		// Sweep expired receipt tombstones under `<stateDir>/runs/<runId>/receipt-<deliveryId>.json`.
		if (!DETACH_RUN_ID_RE.test(name)) continue;
		const runDir = join(runsDir, name);
		if (!isOwnedDirectory(runDir)) continue;
		let files: string[];
		try {
			files = readdirSync(runDir);
		} catch {
			continue;
		}
		for (const file of files) {
			const receiptMatch = RECEIPT_FILE_RE.exec(file);
			if (receiptMatch?.[1] === undefined) continue;
			const fullPath = join(runDir, file);
			const parsed = readUnauthenticatedLease(fullPath);
			if (parsed === null || parsed.runId !== name || parsed.deliveryId !== receiptMatch[1]) continue;
			const evaluation = evaluateSpoolExpiry(parsed.lease, clock);
			if (evaluation.state === "expired" || (evaluation.state === "unknown_age" && evaluation.reason === "boot_changed")) {
				try {
					unlinkSync(fullPath);
					fsyncDirectory(runDir);
					result.purgedTombstones.push(`${name}/${parsed.deliveryId}`);
				} catch {
					// Best-effort cleanup.
				}
			}
		}
	}

	return result;
}

/**
 * Spawn a single detached, tokenless sweeper via the worker entry point so
 * finalized spools expire even if no SSH client reconnects. No token or secret
 * ever crosses argv or env.
 */
export function scheduleDetachedExpirySweep(stateDir: string = pancodeStateDir()): void {
	try {
		const runsDir = join(stateDir, "runs");
		if (!isOwnedDirectory(runsDir)) return;
		const entryScript = join(dirname(fileURLToPath(import.meta.url)), "entry.js");
		const env: NodeJS.ProcessEnv = {
			PATH: process.env.PATH ?? "",
			HOME: process.env.HOME ?? "",
			PANCODE_STATE_DIR: stateDir,
		};
		const child = spawn(process.execPath, [entryScript, "--sweep-spools"], {
			detached: true,
			stdio: "ignore",
			env,
		});
		child.unref();
	} catch {
		// Startup and pre-access sweeps cover any lost background timer.
	}
}

function findNextSpoolWakeMs(stateDir: string, clock: SpoolClock): number | null {
	const runsDir = join(stateDir, "runs");
	if (!isOwnedDirectory(runsDir)) return null;
	let entries: string[];
	try {
		entries = readdirSync(runsDir);
	} catch {
		return null;
	}
	let soonest: number | null = null;
	for (const name of entries) {
		const match = REMOTE_SPOOL_DIR_RE.exec(name);
		if (match?.[1] === undefined) continue;
		const parsed = readUnauthenticatedLease(join(runsDir, name, "meta.json"));
		if (parsed === null) continue;
		const evalResult = evaluateSpoolExpiry(parsed.lease, clock);
		if (evalResult.state === "active") {
			soonest = soonest === null ? evalResult.remainingMs : Math.min(soonest, evalResult.remainingMs);
		}
	}
	return soonest;
}

/**
 * Bounded single-instance sweeper loop invoked by `entry.ts --sweep-spools`.
 * Periodically rescans (resilient to host suspend/resume) until no active
 * finalized spools remain or the bounded horizon completes.
 */
export async function runDetachedSpoolSweeper(
	stateDir: string = pancodeStateDir(),
	clock: SpoolClock = systemSpoolClock(),
): Promise<number> {
	const runsDir = join(stateDir, "runs");
	if (!isOwnedDirectory(runsDir)) return 0;
	const lockPath = join(runsDir, ".sweeper.lock");
	const release = tryAcquireFileLock(lockPath);
	if (release === null) return 0;

	const startSample = sampleSpoolClock(clock);
	try {
		for (;;) {
			sweepExpiredRemoteSpools(stateDir, clock);
			const nextRemaining = findNextSpoolWakeMs(stateDir, clock);
			if (nextRemaining === null) return 0;
			const nowSample = sampleSpoolClock(clock);
			if (
				startSample !== null &&
				nowSample !== null &&
				(nowSample.bootId !== startSample.bootId ||
					nowSample.bootElapsedMs - startSample.bootElapsedMs >= SWEEPER_MAX_LIFETIME_MS)
			) {
				return 0;
			}
			const waitMs = Math.max(1_000, Math.min(SWEEPER_POLL_INTERVAL_MS, nextRemaining + 50));
			await new Promise<void>((resolve) => {
				setTimeout(resolve, waitMs);
			});
		}
	} finally {
		release();
	}
}
