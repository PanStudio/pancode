// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Owner-fenced sidecar I/O for a session's currently active tool call (`mailbox/<sessionId>/active-tool.json`).
 *
 * Ephemeral metadata only: fixed allow-listed tool label, start time, last-output time, cumulative byte counter
 * (or null when the tool exposes no reliable counter), and count of other concurrent calls. Never stores command
 * arguments, paths, output text, or credentials. Every write and unlink is fenced against the mailbox's current
 * `owner.json` token so a closed or replaced session never overwrites or removes a successor's sidecar.
 */
import { lstatSync, unlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { assertSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { readBoundedJsonFile, readMailboxOwner } from "../../lib/mailbox/store.js";
import {
	type ActiveToolSnapshot,
	isValidActiveToolSnapshot,
	parseActiveToolSnapshot,
} from "../../lib/mailbox/watch.js";

const ACTIVE_TOOL_FILE = "active-tool.json";
const SIDECAR_MAX_BYTES = 4096;
const OUTPUT_WRITE_THROTTLE_MS = 1000;

interface ActiveToolRecord extends ActiveToolSnapshot {
	v: 1;
	sessionId: string;
	ownerToken: string;
}

export interface ActiveToolSidecarWriter {
	/** Publish the reduced active-tool snapshot, or unlink the sidecar when null. */
	publish(snapshot: ActiveToolSnapshot | null): void;
	/** Cancel pending flushes and unlink this opening's sidecar if this process still owns the mailbox. */
	close(): void;
}

function safeMailboxDir(sessionId: string, mailRoot: string): string | null {
	if (sessionId.startsWith(".")) return null;
	try {
		assertSafeId(sessionId, "session");
	} catch {
		return null;
	}
	return join(mailRoot, sessionId);
}

/** Verify a directory exists as a real directory (not a symlink) owned by this user without group/other bits. */
function isOwnerOnlyDir(dir: string): boolean {
	try {
		const stat = lstatSync(dir);
		if (!stat.isDirectory()) return false;
		const uid = process.getuid?.();
		if (uid !== undefined && stat.uid !== uid) return false;
		if (uid !== undefined && (stat.mode & 0o077) !== 0) return false;
		return true;
	} catch {
		return false;
	}
}

function sameSnapshot(a: ActiveToolSnapshot, b: ActiveToolSnapshot): boolean {
	return (
		a.tool === b.tool &&
		a.startedAt === b.startedAt &&
		a.lastOutputAt === b.lastOutputAt &&
		a.bytes === b.bytes &&
		a.others === b.others
	);
}

/** True when only output counters advanced on the same selected tool call and sibling count. */
function isOutputOnlyUpdate(previous: ActiveToolSnapshot, next: ActiveToolSnapshot): boolean {
	return (
		previous.tool === next.tool &&
		previous.startedAt === next.startedAt &&
		previous.others === next.others &&
		previous.bytes !== null &&
		next.bytes !== null
	);
}

/**
 * Create an owner-fenced writer for one mailbox opening. Captures `owner.json` right after `openMailbox` and
 * refuses to write or unlink once another opening replaces that owner token.
 */
export function createActiveToolSidecarWriter(sessionId: string, mailRoot: string): ActiveToolSidecarWriter {
	const dir = safeMailboxDir(sessionId, mailRoot);
	const captured = (() => {
		if (dir === null || !isOwnerOnlyDir(mailRoot) || !isOwnerOnlyDir(dir)) return null;
		const owner = readMailboxOwner(sessionId, mailRoot);
		if (owner === null || owner.sessionId !== sessionId || owner.pid !== process.pid || owner.host !== hostname()) {
			return null;
		}
		return owner;
	})();
	const sidecarPath = dir === null ? null : join(dir, ACTIVE_TOOL_FILE);
	let closed = false;
	let generation = 0;
	let lastWritten: ActiveToolSnapshot | null = null;
	let lastWriteMono = Number.NEGATIVE_INFINITY;
	let pendingSnapshot: ActiveToolSnapshot | null = null;
	let flushTimer: ReturnType<typeof setTimeout> | null = null;

	const clearTimer = (): void => {
		if (flushTimer === null) return;
		clearTimeout(flushTimer);
		flushTimer = null;
	};

	const isStillOwner = (): boolean => {
		if (dir === null || captured === null || !isOwnerOnlyDir(mailRoot) || !isOwnerOnlyDir(dir)) return false;
		const current = readMailboxOwner(sessionId, mailRoot);
		return (
			current !== null &&
			current.sessionId === captured.sessionId &&
			current.pid === captured.pid &&
			current.host === captured.host &&
			current.openedAt === captured.openedAt &&
			current.token === captured.token
		);
	};

	const writeNow = (snapshot: ActiveToolSnapshot): void => {
		if (sidecarPath === null || captured === null || !isStillOwner()) return;
		const record: ActiveToolRecord = {
			v: 1,
			sessionId,
			ownerToken: captured.token,
			tool: snapshot.tool,
			startedAt: snapshot.startedAt,
			lastOutputAt: snapshot.lastOutputAt,
			bytes: snapshot.bytes,
			others: snapshot.others,
		};
		try {
			safeResourceWrite(sidecarPath, `${JSON.stringify(record)}\n`, { mode: 0o600, durable: false });
			lastWritten = { ...snapshot };
			lastWriteMono = performance.now();
		} catch {
			// Sidecar persistence is best effort.
		}
	};

	const unlinkNow = (): void => {
		if (sidecarPath === null || captured === null || !isStillOwner()) return;
		try {
			unlinkSync(sidecarPath);
		} catch {
			// Already absent or unwritable.
		}
	};

	return {
		publish(snapshot) {
			if (closed || captured === null) return;
			if (snapshot === null) {
				generation += 1;
				clearTimer();
				pendingSnapshot = null;
				lastWritten = null;
				unlinkNow();
				return;
			}
			if (!isValidActiveToolSnapshot(snapshot)) return;
			const latest = pendingSnapshot ?? lastWritten;
			if (latest !== null && sameSnapshot(latest, snapshot)) return;
			if (lastWritten === null || !isOutputOnlyUpdate(lastWritten, snapshot)) {
				generation += 1;
				clearTimer();
				pendingSnapshot = null;
				writeNow(snapshot);
				return;
			}
			const elapsed = performance.now() - lastWriteMono;
			if (elapsed >= OUTPUT_WRITE_THROTTLE_MS) {
				generation += 1;
				clearTimer();
				pendingSnapshot = null;
				writeNow(snapshot);
				return;
			}
			pendingSnapshot = { ...snapshot };
			if (flushTimer === null) {
				const scheduledGen = generation;
				flushTimer = setTimeout(
					() => {
						flushTimer = null;
						if (closed || scheduledGen !== generation || pendingSnapshot === null) return;
						const next = pendingSnapshot;
						pendingSnapshot = null;
						writeNow(next);
					},
					Math.max(1, Math.ceil(OUTPUT_WRITE_THROTTLE_MS - elapsed)),
				);
				flushTimer.unref();
			}
		},
		close() {
			if (closed) return;
			closed = true;
			generation += 1;
			clearTimer();
			pendingSnapshot = null;
			lastWritten = null;
			unlinkNow();
		},
	};
}

/**
 * Read and validate a live local session's active-tool sidecar. Returns null whenever the owner record does
 * not match the live heartbeat identity, the opening token differs, or the sidecar is absent or malformed.
 */
export function readActiveToolSidecar(
	sessionId: string,
	expectedOwner: { host: string; pid: number; birth: string | null },
	mailRoot: string,
): ActiveToolSnapshot | null {
	const dir = safeMailboxDir(sessionId, mailRoot);
	if (dir === null) return null;
	const owner = readMailboxOwner(sessionId, mailRoot);
	if (
		owner === null ||
		owner.sessionId !== sessionId ||
		owner.host !== expectedOwner.host ||
		owner.pid !== expectedOwner.pid ||
		owner.birth !== expectedOwner.birth
	) {
		return null;
	}
	const raw = readBoundedJsonFile(join(dir, ACTIVE_TOOL_FILE), SIDECAR_MAX_BYTES) as Partial<ActiveToolRecord> | null;
	if (
		raw === null ||
		typeof raw !== "object" ||
		Array.isArray(raw) ||
		raw.v !== 1 ||
		raw.sessionId !== sessionId ||
		typeof raw.ownerToken !== "string" ||
		raw.ownerToken !== owner.token
	) {
		return null;
	}
	return parseActiveToolSnapshot({
		tool: raw.tool,
		startedAt: raw.startedAt,
		lastOutputAt: raw.lastOutputAt,
		bytes: raw.bytes,
		others: raw.others,
	});
}
