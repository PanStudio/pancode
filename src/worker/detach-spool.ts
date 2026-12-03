// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * File-backed spool and reattach runner for detached SSH workers (item 219b).
 *
 * Lives under `<remote-state>/runs/remote-<runId>/` (mode 0700, regular files
 * only — no Unix socket path-length limits). While attached, the worker mirrors
 * every bulk NDJSON frame to `bulk.ndjson`. After a post-admit SSH drop, the
 * worker switches to spool-only stdout and stderr (`stderr.log`), tails
 * `inbox.ndjson` for reattached stdin frames, updates `meta.json` mtime on each
 * heartbeat tick, and records its final `exitCode` in `meta.json`.
 * `pancode worker --attach` authenticates via a stdin handshake (keeping the
 * token off argv/ps), replays lines > `fromSeq`, forwards stdin into
 * `inbox.ndjson`, emits heartbeats only while `meta.json` mtime is fresh, and
 * leaves spool deletion to the 24 h sweep so concurrent attaches cannot race.
 */

import { timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256Hex } from "../core/hash.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { flushStdout } from "../core/termination.js";
import { pancodeStateDir } from "../core/xdg.js";
import { DETACH_RUN_ID_RE, DETACH_TOKEN_RE } from "../lib/worker-wire/spec-contract.js";
import { emitControlFrame } from "./control-lane.js";

const REMOTE_SPOOL_PREFIX = "remote-";
const STALE_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TAIL_POLL_MS = 50;
const ATTACH_HEARTBEAT_MS = 1_000;
const WORKER_HEARTBEAT_FRESH_MS = 5_000;
const WORKER_HEARTBEAT_DEAD_MS = 15_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

interface SpoolMeta {
	runId: string;
	tokenSha256: string;
	pid: number;
	state: "running" | "exited";
	exitCode: number | null;
}

export interface WorkerDetachSpool {
	readonly dir: string;
	appendBulk(line: string): void;
	appendStderr(text: string): void;
	touchHeartbeat(): void;
	startInboxTail(onLine: (line: string) => void): void;
	finish(exitCode: number, keepForAttach: boolean): void;
}

function spoolDirFor(runId: string, stateDir: string = pancodeStateDir()): string {
	if (!DETACH_RUN_ID_RE.test(runId)) throw new Error(`invalid detach runId '${runId}'`);
	return join(stateDir, "runs", `${REMOTE_SPOOL_PREFIX}${runId}`);
}

/** Verify an existing spool directory is a real directory owned by us with 0700 mode. */
function assertOwnedSpoolDir(dir: string): void {
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error("detach spool path is not a directory");
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error("detach spool directory is owned by another user");
	}
	if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function writeNoFollow(path: string, content: string, append: boolean): void {
	const flags =
		fsConstants.O_WRONLY | fsConstants.O_CREAT | (append ? fsConstants.O_APPEND : fsConstants.O_TRUNC) | O_NOFOLLOW;
	const fd = openSync(path, flags, 0o600);
	try {
		const buf = Buffer.from(content, "utf8");
		let written = 0;
		while (written < buf.length) written += writeSync(fd, buf, written, buf.length - written);
	} finally {
		closeSync(fd);
	}
}

function writeMetaAtomic(metaPath: string, meta: SpoolMeta): void {
	const tmp = `${metaPath}.${process.pid}.tmp`;
	try {
		writeNoFollow(tmp, `${JSON.stringify(meta)}\n`, false);
		renameSync(tmp, metaPath);
	} catch {
		rmSync(tmp, { force: true });
	}
}

function readMeta(metaPath: string): SpoolMeta | null {
	let fd: number | null = null;
	try {
		fd = openSync(metaPath, fsConstants.O_RDONLY | O_NOFOLLOW);
		const parsed = JSON.parse(readFileSync(fd, "utf8")) as Partial<SpoolMeta>;
		if (
			typeof parsed.runId !== "string" ||
			typeof parsed.tokenSha256 !== "string" ||
			typeof parsed.pid !== "number" ||
			(parsed.state !== "running" && parsed.state !== "exited")
		) {
			return null;
		}
		return parsed as SpoolMeta;
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error on read handle.
			}
		}
	}
}

function pidAlive(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function tokensMatch(token: string, expectedSha256: string): boolean {
	const actual = Buffer.from(sha256Hex(token), "utf8");
	const expected = Buffer.from(expectedSha256, "utf8");
	return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/** Remove dead remote-worker spool directories older than 24 h. */
export function sweepStaleSpools(stateDir: string = pancodeStateDir(), nowMs: number = Date.now()): void {
	const runsDir = join(stateDir, "runs");
	let entries: string[];
	try {
		entries = readdirSync(runsDir);
	} catch {
		return;
	}
	for (const name of entries) {
		if (!name.startsWith(REMOTE_SPOOL_PREFIX)) continue;
		const dir = join(runsDir, name);
		try {
			const stat = lstatSync(dir);
			if (!stat.isDirectory() || nowMs - stat.mtimeMs < STALE_SPOOL_MAX_AGE_MS) continue;
			const meta = readMeta(join(dir, "meta.json"));
			if (meta !== null && meta.state === "running" && pidAlive(meta.pid)) continue;
			rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of stale remote spools.
		}
	}
}

/** Open a per-run remote spool directory for a detachable worker. */
export function openWorkerDetachSpool(opts: {
	runId: string;
	token: string;
	pid: number;
	stateDir?: string;
}): WorkerDetachSpool {
	const dir = spoolDirFor(opts.runId, opts.stateDir);
	makeDirectorySync(dir, 0o700);
	assertOwnedSpoolDir(dir);
	const bulkPath = join(dir, "bulk.ndjson");
	const stderrPath = join(dir, "stderr.log");
	const inboxPath = join(dir, "inbox.ndjson");
	const metaPath = join(dir, "meta.json");
	writeNoFollow(bulkPath, "", false);
	writeNoFollow(stderrPath, "", false);
	writeNoFollow(inboxPath, "", false);

	const meta: SpoolMeta = {
		runId: opts.runId,
		tokenSha256: sha256Hex(opts.token),
		pid: opts.pid,
		state: "running",
		exitCode: null,
	};
	writeMetaAtomic(metaPath, meta);

	let inboxOffset = 0;
	let inboxRemainder = "";
	const inboxDecoder = new StringDecoder("utf8");
	let inboxTimer: ReturnType<typeof setInterval> | null = null;

	const pollInbox = (onLine: (line: string) => void): void => {
		const chunk = readNewBuffer(inboxPath, inboxOffset);
		if (chunk === null || chunk.length === 0) return;
		inboxOffset += chunk.length;
		const lines = (inboxRemainder + inboxDecoder.write(chunk)).split("\n");
		inboxRemainder = lines.pop() ?? "";
		for (const line of lines) {
			if (line.length > 0) onLine(line);
		}
	};

	return {
		dir,
		appendBulk(line: string): void {
			try {
				writeNoFollow(bulkPath, line, true);
			} catch {
				// Best-effort spool append; stdout remains authoritative while attached.
			}
		},
		appendStderr(text: string): void {
			if (text.length === 0) return;
			try {
				writeNoFollow(stderrPath, text, true);
			} catch {
				// Best-effort diagnostic spool.
			}
		},
		touchHeartbeat(): void {
			try {
				const now = new Date();
				utimesSync(metaPath, now, now);
			} catch {
				// Best-effort liveness stamp; attach stops heartbeating if meta.json goes stale.
			}
		},
		startInboxTail(onLine: (line: string) => void): void {
			if (inboxTimer !== null) return;
			inboxTimer = setInterval(() => pollInbox(onLine), TAIL_POLL_MS);
			inboxTimer.unref?.();
		},
		finish(exitCode: number, keepForAttach: boolean): void {
			if (inboxTimer !== null) {
				clearInterval(inboxTimer);
				inboxTimer = null;
			}
			if (!keepForAttach) {
				rmSync(dir, { recursive: true, force: true });
				return;
			}
			meta.state = "exited";
			meta.exitCode = exitCode;
			writeMetaAtomic(metaPath, meta);
		},
	};
}

function readNewBuffer(path: string, offset: number): Buffer | null {
	let fd: number | null = null;
	try {
		fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW);
		const stat = fstatSync(fd);
		if (stat.size <= offset) return Buffer.alloc(0);
		const toRead = stat.size - offset;
		const buf = Buffer.allocUnsafe(toRead);
		const bytesRead = readSync(fd, buf, 0, toRead, offset);
		return buf.subarray(0, bytesRead);
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close error on read handle.
			}
		}
	}
}

interface AttachRequest {
	runId: string;
	token: string;
	fromSeq: number;
}

function parseAttachRequest(line: string): AttachRequest | null {
	try {
		const parsed = JSON.parse(line) as Record<string, unknown>;
		if (parsed.type !== "attach") return null;
		if (typeof parsed.runId !== "string" || !DETACH_RUN_ID_RE.test(parsed.runId)) return null;
		if (typeof parsed.token !== "string" || !DETACH_TOKEN_RE.test(parsed.token)) return null;
		const fromSeq = typeof parsed.fromSeq === "number" ? parsed.fromSeq : 0;
		if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) return null;
		return { runId: parsed.runId, token: parsed.token, fromSeq };
	} catch {
		return null;
	}
}

/**
 * Reattach to a detached worker spool (`pancode worker --attach`).
 * Reads `{type:"attach", runId, token, fromSeq}` on stdin so the token never appears in argv/ps.
 * Never removes the spool dir (reaped by 24 h sweep) so a stale attach cannot race a newer attach.
 */
export async function runWorkerAttach(stateDir: string = pancodeStateDir()): Promise<number> {
	const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	let firstLine: string | null = null;
	let stdinClosed = false;
	const queuedStdin: string[] = [];
	let inboxPathForForward: string | null = null;

	const firstPromise = new Promise<string | null>((resolve) => {
		rl.on("line", (line) => {
			if (firstLine === null) {
				firstLine = line;
				resolve(line);
				return;
			}
			if (inboxPathForForward !== null) {
				try {
					writeNoFollow(inboxPathForForward, `${line}\n`, true);
				} catch {
					// Worker spool gone or read-only.
				}
			} else {
				queuedStdin.push(line);
			}
		});
		rl.once("close", () => {
			stdinClosed = true;
			if (firstLine === null) resolve(null);
		});
	});

	const handshake = await firstPromise;
	if (handshake === null) {
		process.stderr.write("[worker] detach attach missing handshake on stdin\n");
		return 2;
	}
	const req = parseAttachRequest(handshake);
	if (req === null) {
		process.stderr.write("[worker] detach attach refused: invalid handshake\n");
		return 2;
	}
	const dir = spoolDirFor(req.runId, stateDir);
	try {
		assertOwnedSpoolDir(dir);
	} catch {
		process.stderr.write(`[worker] detach attach refused: no spool found for run '${req.runId}'\n`);
		return 2;
	}
	const metaPath = join(dir, "meta.json");
	const meta = readMeta(metaPath);
	if (meta === null) {
		process.stderr.write(`[worker] detach attach refused: no spool found for run '${req.runId}'\n`);
		return 2;
	}
	if (!tokensMatch(req.token, meta.tokenSha256)) {
		process.stderr.write("[worker] detach attach refused: invalid token\n");
		return 2;
	}

	const bulkPath = join(dir, "bulk.ndjson");
	const stderrPath = join(dir, "stderr.log");
	const inboxPath = join(dir, "inbox.ndjson");
	inboxPathForForward = inboxPath;
	for (const line of queuedStdin.splice(0)) {
		try {
			writeNoFollow(inboxPath, `${line}\n`, true);
		} catch {
			// Ignore if spool was removed.
		}
	}

	let bulkOffset = 0;
	let bulkRemainder = "";
	const bulkDecoder = new StringDecoder("utf8");
	let seenSeq = 0;
	let stderrOffset = 0;
	const stderrDecoder = new StringDecoder("utf8");
	let stdoutBroken = false;
	process.stdout.on("error", () => {
		stdoutBroken = true;
	});

	const drainFiles = (flushEnd = false): void => {
		const bulk = readNewBuffer(bulkPath, bulkOffset);
		if (bulk !== null && bulk.length > 0) {
			bulkOffset += bulk.length;
			const lines = (bulkRemainder + bulkDecoder.write(bulk)).split("\n");
			bulkRemainder = lines.pop() ?? "";
			for (const line of lines) {
				if (line.length === 0) continue;
				seenSeq += 1;
				if (seenSeq > req.fromSeq && !stdoutBroken) process.stdout.write(`${line}\n`);
			}
		}
		if (flushEnd) {
			const tail = (bulkRemainder + bulkDecoder.end()).trim();
			bulkRemainder = "";
			if (tail.length > 0) {
				seenSeq += 1;
				if (seenSeq > req.fromSeq && !stdoutBroken) process.stdout.write(`${tail}\n`);
			}
		}
		const diag = readNewBuffer(stderrPath, stderrOffset);
		if (diag !== null && diag.length > 0) {
			stderrOffset += diag.length;
			process.stderr.write(stderrDecoder.write(diag));
		}
		if (flushEnd) {
			const errTail = stderrDecoder.end();
			if (errTail.length > 0) process.stderr.write(errTail);
		}
	};

	const metaAgeMs = (): number | null => {
		try {
			return Math.max(0, Date.now() - statSync(metaPath).mtimeMs);
		} catch {
			return null;
		}
	};
	const emitIfWorkerFresh = (): void => {
		const latest = readMeta(metaPath);
		if (latest === null) return;
		if (latest.state === "exited") {
			emitControlFrame({ kind: "heartbeat" });
			return;
		}
		const age = metaAgeMs();
		if (age !== null && age <= WORKER_HEARTBEAT_FRESH_MS) emitControlFrame({ kind: "heartbeat" });
	};
	emitIfWorkerFresh();
	const hb = setInterval(emitIfWorkerFresh, ATTACH_HEARTBEAT_MS);
	hb.unref?.();

	try {
		while (!stdoutBroken) {
			drainFiles();
			const latest = readMeta(metaPath);
			if (latest === null) {
				process.stderr.write(`[worker] detached worker spool for run '${req.runId}' disappeared\n`);
				return 1;
			}
			if (latest.state === "exited") {
				drainFiles(true);
				await flushStdout(process.stdout, 2_000);
				return latest.exitCode ?? 1;
			}
			if (!pidAlive(latest.pid)) {
				drainFiles(true);
				process.stderr.write(`[worker] detached worker pid ${latest.pid} exited unexpectedly\n`);
				await flushStdout(process.stdout, 2_000);
				return 1;
			}
			const age = metaAgeMs();
			if (age !== null && age > WORKER_HEARTBEAT_DEAD_MS) {
				drainFiles(true);
				process.stderr.write(`[worker] detached worker pid ${latest.pid} heartbeat stale (${Math.round(age / 1000)}s)\n`);
				await flushStdout(process.stdout, 2_000);
				return 1;
			}
			if (stdinClosed) return 255;
			await sleep(TAIL_POLL_MS);
		}
		return 255;
	} finally {
		clearInterval(hb);
		rl.close();
	}
}
