// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Owner-authenticated worker control mailbox for interactive worker-view tabs (#69).
 *
 * A worker-view tab runs in a sibling process with no in-memory handle to the owning session's
 * DispatchContract. To cancel or steer a worker, the owning session mints a per-session random
 * token in memory (never written to disk) and hands it to local worker-view tabs via
 * `PANCODE_WORKER_CONTROL_TOKEN`. The tab drops a signed request under
 * `<stateDir>/worker-control/<sessionId>/requests/<requestId>.json`; the owner atomically claims
 * and immediately unlinks it before executing, then writes a status receipt (never echoing steer
 * text) to `receipts/<requestId>.json`.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs";
import { join } from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { type OwnerIdentity, ownerState } from "../../core/process-identity.js";
import { isSafeId } from "../../core/safe-id.js";
import { safeResourceWrite } from "../../core/safe-resource-write.js";
import { pancodeStateDir } from "../../core/xdg.js";
import { directoryIsPlain } from "./run-directory-records.js";
import { isSafeRunId } from "./run-id.js";

export const WORKER_CONTROL_TOKEN_ENV = "PANCODE_WORKER_CONTROL_TOKEN";
export const WORKER_CONTROL_STEER_MAX_CHARS = 4096;
export const WORKER_CONTROL_POLL_MS = 150;
export const WORKER_CONTROL_IDLE_GRACE_MS = 10_000;
export const WORKER_CONTROL_TIMEOUT_MS = 5_000;

const WORKER_CONTROL_MAX_FILES_PER_TICK = 32;
const WORKER_CONTROL_MAX_REQUEST_BYTES = 16 * 1024;
const WORKER_CONTROL_RECEIPT_TTL_MS = 30_000;
const RECORD_VERSION = 1;

export type WorkerControlAction = "cancel" | "steer";

export type WorkerControlRequestPayload =
	| {
			readonly v: typeof RECORD_VERSION;
			readonly requestId: string;
			readonly sessionId: string;
			readonly runId: string;
			readonly owner: OwnerIdentity;
			readonly requestedAt: string;
			readonly action: "cancel";
	  }
	| {
			readonly v: typeof RECORD_VERSION;
			readonly requestId: string;
			readonly sessionId: string;
			readonly runId: string;
			readonly owner: OwnerIdentity;
			readonly requestedAt: string;
			readonly action: "steer";
			readonly text: string;
	  };

export type WorkerControlRequest = WorkerControlRequestPayload & { readonly mac: string };

export type WorkerControlReceiptStatus = "accepted" | "too_late" | "rejected";

export interface WorkerControlReceipt {
	readonly v: typeof RECORD_VERSION;
	readonly requestId: string;
	readonly runId: string;
	readonly action: WorkerControlAction;
	readonly status: WorkerControlReceiptStatus;
	readonly resolvedRunId?: string;
	readonly reason?: string;
	readonly at: string;
}

interface MailboxPaths {
	readonly root: string;
	readonly sessionDir: string;
	readonly ownerFile: string;
	readonly requestsDir: string;
	readonly receiptsDir: string;
}

function mailboxPaths(sessionId: string): MailboxPaths | null {
	if (!isSafeId(sessionId)) return null;
	const root = join(pancodeStateDir(), "worker-control");
	const sessionDir = join(root, sessionId);
	return {
		root,
		sessionDir,
		ownerFile: join(sessionDir, "owner.json"),
		requestsDir: join(sessionDir, "requests"),
		receiptsDir: join(sessionDir, "receipts"),
	};
}

function directoriesArePlain(paths: MailboxPaths): boolean {
	return (
		directoryIsPlain(paths.root) &&
		directoryIsPlain(paths.sessionDir) &&
		directoryIsPlain(paths.requestsDir) &&
		directoryIsPlain(paths.receiptsDir)
	);
}

function readRegularFileBounded(filePath: string, maxBytes: number): string | null {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath, { throwIfNoEntry: false });
	} catch {
		return null;
	}
	if (stat === undefined || !stat.isFile() || stat.isSymbolicLink() || stat.size > maxBytes) return null;
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
	let fd: number | null = null;
	try {
		fd = openSync(filePath, flags);
		const openedStat = fstatSync(fd);
		if (!openedStat.isFile() || openedStat.size > maxBytes) return null;
		return readFileSync(fd, "utf8");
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

function parseJsonObject(raw: string): Record<string, unknown> | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

function parseOwnerIdentity(value: unknown): OwnerIdentity | null {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const record = value as Record<string, unknown>;
	if (typeof record.host !== "string" || !Number.isSafeInteger(record.pid) || (record.pid as number) <= 0) {
		return null;
	}
	if (record.birthToken !== null && typeof record.birthToken !== "string") return null;
	if (record.pidNs !== null && typeof record.pidNs !== "string") return null;
	if (record.bootId !== null && typeof record.bootId !== "string") return null;
	if (record.env !== undefined && typeof record.env !== "string") return null;
	return {
		host: record.host,
		...(record.env !== undefined ? { env: record.env } : {}),
		pid: record.pid as number,
		birthToken: record.birthToken,
		pidNs: record.pidNs,
		bootId: record.bootId,
	};
}

function ownersMatch(actual: OwnerIdentity, expected: OwnerIdentity): boolean {
	return (
		actual.host === expected.host &&
		(actual.env ?? null) === (expected.env ?? null) &&
		actual.pid === expected.pid &&
		actual.birthToken === expected.birthToken &&
		actual.pidNs === expected.pidNs &&
		actual.bootId === expected.bootId
	);
}

/**
 * Compute the hex-encoded HMAC-SHA256 over a canonical JSON encoding of `payload` using the
 * in-memory capability `token` as the key, so the token itself is never persisted to disk.
 */
function computeWorkerControlMac(payload: WorkerControlRequestPayload, token: string): string {
	const canonicalOwner = {
		host: payload.owner.host,
		env: payload.owner.env ?? null,
		pid: payload.owner.pid,
		birthToken: payload.owner.birthToken,
		pidNs: payload.owner.pidNs,
		bootId: payload.owner.bootId,
	};
	const canonical = JSON.stringify({
		v: payload.v,
		requestId: payload.requestId,
		sessionId: payload.sessionId,
		owner: canonicalOwner,
		runId: payload.runId,
		action: payload.action,
		...(payload.action === "steer" ? { text: payload.text } : {}),
		requestedAt: payload.requestedAt,
	});
	return createHmac("sha256", token).update(canonical, "utf8").digest("hex");
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/;

function macsMatch(actual: string, expected: string): boolean {
	if (!HEX_SHA256_RE.test(actual) || !HEX_SHA256_RE.test(expected)) return false;
	const actualBuf = Buffer.from(actual, "utf8");
	const expectedBuf = Buffer.from(expected, "utf8");
	if (actualBuf.byteLength !== expectedBuf.byteLength) return false;
	return timingSafeEqual(actualBuf, expectedBuf);
}

function ensurePrivateDir(dir: string): void {
	const made = makeDirectorySync(dir, 0o700);
	for (const created of made) {
		try {
			chmodSync(created, 0o700);
		} catch {
			// Best-effort tightening on platforms where chmod is unsupported.
		}
	}
}

function sweepDeadOwnerDirs(root: string, keepSessionId: string): void {
	if (!directoryIsPlain(root)) return;
	let entries: string[];
	try {
		entries = readdirSync(root);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (entry === keepSessionId || !isSafeId(entry)) continue;
		const dir = join(root, entry);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(dir, { throwIfNoEntry: false });
		} catch {
			continue;
		}
		if (stat === undefined || !stat.isDirectory() || stat.isSymbolicLink()) continue;
		const raw = readRegularFileBounded(join(dir, "owner.json"), WORKER_CONTROL_MAX_REQUEST_BYTES);
		if (raw === null) continue;
		const parsed = parseJsonObject(raw);
		const owner = parsed === null ? null : parseOwnerIdentity(parsed.owner);
		if (owner === null || ownerState(owner) !== "gone") continue;
		try {
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort sweep of dead sibling directories.
		}
	}
}

function sweepStaleReceipts(receiptsDir: string, nowMs: number): void {
	if (!directoryIsPlain(receiptsDir)) return;
	let names: string[];
	try {
		names = readdirSync(receiptsDir);
	} catch {
		return;
	}
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		const filePath = join(receiptsDir, name);
		try {
			const stat = lstatSync(filePath, { throwIfNoEntry: false });
			if (stat === undefined) continue;
			if (!stat.isFile() || stat.isSymbolicLink() || nowMs - stat.mtimeMs > WORKER_CONTROL_RECEIPT_TTL_MS) {
				rmSync(filePath, { force: true });
			}
		} catch {
			// Best-effort receipt sweep.
		}
	}
}

function parseAuthenticatedRequest(
	raw: string,
	expectedFileName: string,
	expectedSessionId: string,
	expectedToken: string,
	expectedOwner: OwnerIdentity,
): WorkerControlRequest | null {
	if (expectedToken.length === 0) return null;
	const parsed = parseJsonObject(raw);
	if (parsed === null || parsed.v !== RECORD_VERSION) return null;
	if (typeof parsed.requestId !== "string" || !isSafeRunId(parsed.requestId)) return null;
	if (`${parsed.requestId}.json` !== expectedFileName) return null;
	if (parsed.sessionId !== expectedSessionId) return null;
	if (typeof parsed.runId !== "string" || !isSafeRunId(parsed.runId)) return null;
	if (typeof parsed.mac !== "string") return null;
	const owner = parseOwnerIdentity(parsed.owner);
	if (owner === null || !ownersMatch(owner, expectedOwner)) return null;
	if (typeof parsed.requestedAt !== "string") return null;
	let payload: WorkerControlRequestPayload;
	if (parsed.action === "cancel") {
		payload = {
			v: RECORD_VERSION,
			requestId: parsed.requestId,
			sessionId: expectedSessionId,
			runId: parsed.runId,
			owner,
			requestedAt: parsed.requestedAt,
			action: "cancel",
		};
	} else if (parsed.action === "steer" && typeof parsed.text === "string") {
		payload = {
			v: RECORD_VERSION,
			requestId: parsed.requestId,
			sessionId: expectedSessionId,
			runId: parsed.runId,
			owner,
			requestedAt: parsed.requestedAt,
			action: "steer",
			text: parsed.text,
		};
	} else {
		return null;
	}
	const expectedMac = computeWorkerControlMac(payload, expectedToken);
	if (!macsMatch(parsed.mac, expectedMac)) return null;
	return { ...payload, mac: parsed.mac };
}

/**
 * Initialize this session's worker-control mailbox directory (`0o700`), sweeping dead-owner sibling
 * directories once before writing `owner.json` (`0o600`). Returns the session mailbox path or null.
 */
export function initWorkerControlDir(sessionId: string, owner: OwnerIdentity): string | null {
	const paths = mailboxPaths(sessionId);
	if (paths === null || !directoriesArePlain(paths)) return null;
	try {
		ensurePrivateDir(paths.root);
		sweepDeadOwnerDirs(paths.root, sessionId);
		if (!directoriesArePlain(paths)) return null;
		ensurePrivateDir(paths.sessionDir);
		ensurePrivateDir(paths.requestsDir);
		ensurePrivateDir(paths.receiptsDir);
		const record = {
			v: RECORD_VERSION,
			sessionId,
			owner,
			createdAt: new Date().toISOString(),
		};
		safeResourceWrite(paths.ownerFile, `${JSON.stringify(record)}\n`, {
			encoding: "utf8",
			mode: 0o600,
			durable: false,
		});
		return paths.sessionDir;
	} catch {
		return null;
	}
}

/** Remove this session's worker-control mailbox directory if it is a plain directory. */
export function cleanupWorkerControlDir(sessionId: string): void {
	const paths = mailboxPaths(sessionId);
	if (paths === null || !directoryIsPlain(paths.root) || !directoryIsPlain(paths.sessionDir)) return;
	try {
		const stat = lstatSync(paths.sessionDir, { throwIfNoEntry: false });
		if (stat === undefined || !stat.isDirectory() || stat.isSymbolicLink()) return;
		rmSync(paths.sessionDir, { recursive: true, force: true });
	} catch {
		// Best-effort shutdown cleanup.
	}
}

/**
 * Claim up to `WORKER_CONTROL_MAX_FILES_PER_TICK` `.json` requests, immediately unlink each claimed
 * `.take` file before returning, sweep stale receipts, and return authenticated requests ordered
 * with all `"cancel"` requests before `"steer"` requests.
 */
export function drainWorkerControlRequests(
	sessionId: string,
	expectedToken: string,
	expectedOwner: OwnerIdentity,
): WorkerControlRequest[] {
	const paths = mailboxPaths(sessionId);
	if (paths === null || !directoriesArePlain(paths)) return [];
	sweepStaleReceipts(paths.receiptsDir, Date.now());

	let names: string[];
	try {
		names = readdirSync(paths.requestsDir).sort();
	} catch {
		return [];
	}

	const cancels: WorkerControlRequest[] = [];
	const steers: WorkerControlRequest[] = [];
	let processed = 0;

	for (const name of names) {
		if (processed >= WORKER_CONTROL_MAX_FILES_PER_TICK) break;
		if (!name.endsWith(".json")) continue;
		processed++;

		const reqPath = join(paths.requestsDir, name);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(reqPath, { throwIfNoEntry: false });
		} catch {
			continue;
		}
		if (stat === undefined) continue;
		if (!stat.isFile() || stat.isSymbolicLink() || stat.size > WORKER_CONTROL_MAX_REQUEST_BYTES) {
			try {
				rmSync(reqPath, { force: true });
			} catch {
				// Best-effort unlink of invalid entry.
			}
			continue;
		}

		const takePath = `${reqPath}.${process.pid}.take`;
		try {
			renameSync(reqPath, takePath);
		} catch {
			continue;
		}

		let raw: string | null = null;
		try {
			raw = readRegularFileBounded(takePath, WORKER_CONTROL_MAX_REQUEST_BYTES);
		} finally {
			try {
				rmSync(takePath, { force: true });
			} catch {
				// Best-effort immediate unlink so steer prose never lingers on disk.
			}
		}

		if (raw === null) continue;
		const req = parseAuthenticatedRequest(raw, name, sessionId, expectedToken, expectedOwner);
		if (req === null) continue;
		if (req.action === "cancel") cancels.push(req);
		else steers.push(req);
	}

	return [...cancels, ...steers];
}

/** Write a status receipt (`0o600`) for a handled request. Never echoes steer prose. */
export function writeWorkerControlReceipt(sessionId: string, receipt: WorkerControlReceipt): void {
	if (!isSafeRunId(receipt.requestId)) return;
	const paths = mailboxPaths(sessionId);
	if (paths === null || !directoriesArePlain(paths)) return;
	const clean: WorkerControlReceipt = {
		v: RECORD_VERSION,
		requestId: receipt.requestId,
		runId: receipt.runId,
		action: receipt.action,
		status: receipt.status,
		...(receipt.resolvedRunId !== undefined ? { resolvedRunId: receipt.resolvedRunId } : {}),
		...(receipt.reason !== undefined ? { reason: receipt.reason } : {}),
		at: receipt.at,
	};
	try {
		safeResourceWrite(join(paths.receiptsDir, `${receipt.requestId}.json`), `${JSON.stringify(clean)}\n`, {
			encoding: "utf8",
			mode: 0o600,
			durable: false,
		});
	} catch {
		// Best-effort receipt delivery; never crash the owning session.
	}
}

/** Write an HMAC-authenticated control request (`0o600`) without persisting `token`, returning its path. */
export function writeWorkerControlRequest(request: WorkerControlRequestPayload, token: string): string {
	if (token.length === 0) throw new Error("worker control token is empty");
	if (!isSafeRunId(request.requestId)) throw new Error(`invalid worker control request id '${request.requestId}'`);
	if (!isSafeRunId(request.runId)) throw new Error(`invalid worker control run id '${request.runId}'`);
	const paths = mailboxPaths(request.sessionId);
	if (paths === null) throw new Error(`invalid worker control session id '${request.sessionId}'`);
	if (!directoriesArePlain(paths)) {
		throw new Error("worker control mailbox directory is not a plain directory");
	}
	const signed: WorkerControlRequest = { ...request, mac: computeWorkerControlMac(request, token) };
	const reqPath = join(paths.requestsDir, `${request.requestId}.json`);
	safeResourceWrite(reqPath, `${JSON.stringify(signed)}\n`, {
		encoding: "utf8",
		mode: 0o600,
		durable: false,
	});
	return reqPath;
}

/** Read, validate, and immediately remove a receipt for `requestId`. Returns null if absent or invalid. */
export function readAndRemoveWorkerControlReceipt(sessionId: string, requestId: string): WorkerControlReceipt | null {
	if (!isSafeRunId(requestId)) return null;
	const paths = mailboxPaths(sessionId);
	if (paths === null || !directoriesArePlain(paths)) return null;
	const receiptPath = join(paths.receiptsDir, `${requestId}.json`);
	let exists = false;
	try {
		exists = lstatSync(receiptPath, { throwIfNoEntry: false }) !== undefined;
	} catch {
		return null;
	}
	if (!exists) return null;

	const raw = readRegularFileBounded(receiptPath, WORKER_CONTROL_MAX_REQUEST_BYTES);
	try {
		rmSync(receiptPath, { force: true });
	} catch {
		// Best-effort immediate removal.
	}
	if (raw === null) return null;
	const parsed = parseJsonObject(raw);
	if (parsed === null || parsed.v !== RECORD_VERSION || parsed.requestId !== requestId) return null;
	if (typeof parsed.runId !== "string") return null;
	if (parsed.action !== "cancel" && parsed.action !== "steer") return null;
	if (parsed.status !== "accepted" && parsed.status !== "too_late" && parsed.status !== "rejected") return null;
	if (typeof parsed.at !== "string") return null;
	return {
		v: RECORD_VERSION,
		requestId,
		runId: parsed.runId,
		action: parsed.action,
		status: parsed.status,
		...(typeof parsed.resolvedRunId === "string" ? { resolvedRunId: parsed.resolvedRunId } : {}),
		...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}),
		at: parsed.at,
	};
}

/** Best-effort unlink of an unclaimed request file on timeout or owner-gone. */
export function unlinkOrphanedWorkerControlRequest(requestPath: string): void {
	try {
		rmSync(requestPath, { force: true });
	} catch {
		// Best-effort cleanup.
	}
}
