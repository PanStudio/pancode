// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * File-backed spool and reattach runner for detached SSH workers (item 219b).
 *
 * Lives under `<remote-state>/runs/remote-<runId>/` (mode 0700, regular files
 * only: `bulk.ndjson`, `stderr.log`, `inbox.ndjson`, `meta.json`). While
 * attached, the worker mirrors every bulk NDJSON line to `bulk.ndjson`. After
 * a post-admit SSH drop, the worker routes stdout and stderr/control frames to
 * the spool, tails `inbox.ndjson` for reattached stdin frames, touches
 * `meta.json` mtime on each heartbeat tick, and watches `inbox.ndjson` mtime
 * (bumped by `--attach`) so reattached runs never hit the orphan cap. The
 * orchestrator removes the spool after settling.
 */

import { timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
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
import { isControlLine } from "../lib/worker-wire/protocol.js";
import { DETACH_RUN_ID_RE, DETACH_TOKEN_RE } from "../lib/worker-wire/spec-contract.js";
import { emitControlFrame } from "./control-lane.js";

const TAIL_POLL_MS = 50;
const ATTACH_HEARTBEAT_MS = 1_000;
const ATTACH_LIVE_MS = 5_000;
const WORKER_HEARTBEAT_FRESH_MS = 5_000;
const WORKER_HEARTBEAT_DEAD_MS = 15_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const APPEND_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | O_NOFOLLOW;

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
	isAttachLive(): boolean;
	startInboxTail(onLine: (line: string) => void): void;
	finish(exitCode: number, keepForAttach: boolean): void;
}

function spoolPaths(runId: string, stateDir: string = pancodeStateDir()) {
	if (!DETACH_RUN_ID_RE.test(runId)) throw new Error(`invalid detach runId '${runId}'`);
	const dir = join(stateDir, "runs", `remote-${runId}`);
	return {
		dir,
		bulk: join(dir, "bulk.ndjson"),
		stderr: join(dir, "stderr.log"),
		inbox: join(dir, "inbox.ndjson"),
		meta: join(dir, "meta.json"),
	};
}

function assertOwnedSpoolDir(dir: string): void {
	const stat = lstatSync(dir);
	if (!stat.isDirectory()) throw new Error("detach spool path is not a directory");
	if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
		throw new Error("detach spool directory is owned by another user");
	}
	if ((stat.mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

function withFd<T>(path: string, flags: number, fn: (fd: number) => T): T {
	const fd = openSync(path, flags | O_NOFOLLOW, 0o600);
	try {
		return fn(fd);
	} finally {
		closeSync(fd);
	}
}

function writeAll(fd: number, text: string): void {
	const buf = Buffer.from(text, "utf8");
	let written = 0;
	while (written < buf.length) written += writeSync(fd, buf, written, buf.length - written);
}

function touchMtime(path: string, at: Date | number = new Date()): void {
	try {
		utimesSync(path, at, at);
	} catch {
		// Best-effort mtime stamp.
	}
}

function writeMetaAtomic(metaPath: string, meta: SpoolMeta): void {
	const tmp = `${metaPath}.${process.pid}.tmp`;
	try {
		withFd(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, (fd) =>
			writeAll(fd, `${JSON.stringify(meta)}\n`),
		);
		renameSync(tmp, metaPath);
	} catch {
		rmSync(tmp, { force: true });
	}
}

function readMeta(metaPath: string): SpoolMeta | null {
	try {
		const p = withFd(metaPath, fsConstants.O_RDONLY, (fd) => JSON.parse(readFileSync(fd, "utf8"))) as Partial<SpoolMeta>;
		if (
			typeof p.runId !== "string" ||
			typeof p.tokenSha256 !== "string" ||
			typeof p.pid !== "number" ||
			(p.state !== "running" && p.state !== "exited")
		) {
			return null;
		}
		return p as SpoolMeta;
	} catch {
		return null;
	}
}

/** Incremental UTF-8 line tailer that preserves multibyte characters split across chunk reads. */
function createLineTail(path: string, onLine: (line: string) => void): (flushEnd?: boolean) => void {
	let offset = 0;
	let remainder = "";
	const decoder = new StringDecoder("utf8");
	return (flushEnd = false): void => {
		let chunk: Buffer | null = null;
		try {
			chunk = withFd(path, fsConstants.O_RDONLY, (fd) => {
				const size = fstatSync(fd).size;
				if (size <= offset) return null;
				const buf = Buffer.allocUnsafe(size - offset);
				return buf.subarray(0, readSync(fd, buf, 0, buf.length, offset));
			});
		} catch {
			chunk = null;
		}
		if (chunk !== null && chunk.length > 0) {
			offset += chunk.length;
			const parts = (remainder + decoder.write(chunk)).split("\n");
			remainder = parts.pop() ?? "";
			for (const line of parts) if (line.length > 0) onLine(line);
		}
		if (flushEnd) {
			const tail = (remainder + decoder.end()).trim();
			remainder = "";
			if (tail.length > 0) onLine(tail);
		}
	};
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

/** Open a per-run remote spool directory for a detachable worker. */
export function openWorkerDetachSpool(opts: {
	runId: string;
	token: string;
	pid: number;
	stateDir?: string;
	onSpoolError?: (error: unknown) => void;
}): WorkerDetachSpool {
	const paths = spoolPaths(opts.runId, opts.stateDir);
	makeDirectorySync(paths.dir, 0o700);
	assertOwnedSpoolDir(paths.dir);
	let bulkFd: number | null = openSync(paths.bulk, APPEND_FLAGS, 0o600);
	let stderrFd: number | null = openSync(paths.stderr, APPEND_FLAGS, 0o600);
	withFd(paths.inbox, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC, () => undefined);
	// Epoch 0 mtime distinguishes "never attached" from an active `--attach` heartbeat.
	touchMtime(paths.inbox, 0);

	const meta: SpoolMeta = {
		runId: opts.runId,
		tokenSha256: sha256Hex(opts.token),
		pid: opts.pid,
		state: "running",
		exitCode: null,
	};
	writeMetaAtomic(paths.meta, meta);

	let broken = false;
	let inboxTimer: ReturnType<typeof setInterval> | null = null;
	const closeFds = (): void => {
		for (const fd of [bulkFd, stderrFd]) {
			if (fd !== null) {
				try {
					closeSync(fd);
				} catch {
					// Ignore close errors during teardown.
				}
			}
		}
		bulkFd = null;
		stderrFd = null;
	};

	return {
		dir: paths.dir,
		appendBulk(line: string): void {
			if (broken || bulkFd === null) return;
			try {
				writeAll(bulkFd, line);
			} catch (error) {
				// Never swallow bulk spool write failures: line counts would drift from stdout on replay.
				broken = true;
				closeFds();
				opts.onSpoolError?.(error);
			}
		},
		appendStderr(text: string): void {
			if (broken || stderrFd === null || text.length === 0) return;
			try {
				writeAll(stderrFd, text);
			} catch {
				// Best-effort diagnostic/control spool write.
			}
		},
		touchHeartbeat(): void {
			if (!broken) touchMtime(paths.meta);
		},
		isAttachLive(): boolean {
			try {
				const mtime = statSync(paths.inbox).mtimeMs;
				return mtime > 0 && Date.now() - mtime <= ATTACH_LIVE_MS;
			} catch {
				return false;
			}
		},
		startInboxTail(onLine: (line: string) => void): void {
			if (inboxTimer !== null) return;
			const poll = createLineTail(paths.inbox, onLine);
			inboxTimer = setInterval(() => poll(), TAIL_POLL_MS);
			inboxTimer.unref?.();
		},
		finish(exitCode: number, keepForAttach: boolean): void {
			if (inboxTimer !== null) {
				clearInterval(inboxTimer);
				inboxTimer = null;
			}
			closeFds();
			if (!keepForAttach) {
				rmSync(paths.dir, { recursive: true, force: true });
				return;
			}
			meta.state = "exited";
			meta.exitCode = exitCode;
			writeMetaAtomic(paths.meta, meta);
		},
	};
}

function parseAttachRequest(line: string) {
	try {
		const p = JSON.parse(line) as Record<string, unknown>;
		const fromSeq = typeof p.fromSeq === "number" ? p.fromSeq : 0;
		const fromControlSeq = typeof p.fromControlSeq === "number" ? p.fromControlSeq : 0;
		if (
			p.type !== "attach" ||
			typeof p.runId !== "string" ||
			!DETACH_RUN_ID_RE.test(p.runId) ||
			typeof p.token !== "string" ||
			!DETACH_TOKEN_RE.test(p.token) ||
			!Number.isSafeInteger(fromSeq) ||
			fromSeq < 0 ||
			!Number.isSafeInteger(fromControlSeq) ||
			fromControlSeq < 0
		) {
			return null;
		}
		return { runId: p.runId, token: p.token, fromSeq, fromControlSeq };
	} catch {
		return null;
	}
}

/**
 * Reattach to a detached worker spool (`pancode worker --attach`).
 * Reads `{type:"attach", runId, token, fromSeq, fromControlSeq}` on stdin so the token never appears in argv/ps.
 */
export async function runWorkerAttach(stateDir: string = pancodeStateDir()): Promise<number> {
	const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const lines = rl[Symbol.asyncIterator]();
	const refuse = (reason: string): number => {
		process.stderr.write(`[worker] detach attach refused: ${reason}\n`);
		rl.close();
		return 2;
	};
	const first = await lines.next();
	if (first.done) return refuse("missing handshake on stdin");
	const req = parseAttachRequest(first.value);
	if (req === null) return refuse("invalid handshake");
	const paths = spoolPaths(req.runId, stateDir);
	try {
		assertOwnedSpoolDir(paths.dir);
	} catch {
		return refuse(`no spool found for run '${req.runId}'`);
	}
	const meta = readMeta(paths.meta);
	if (meta === null) return refuse(`no spool found for run '${req.runId}'`);
	if (!tokensMatch(req.token, meta.tokenSha256)) return refuse("invalid token");

	const inboxFd = openSync(paths.inbox, APPEND_FLAGS, 0o600);
	touchMtime(paths.inbox);
	let stdinClosed = false;
	void (async () => {
		for await (const line of lines) {
			try {
				writeAll(inboxFd, `${line}\n`);
			} catch {
				// Worker spool gone or read-only.
			}
		}
		stdinClosed = true;
	})();

	let seenSeq = 0;
	let seenControlSeq = 0;
	let stdoutBroken = false;
	process.stdout.on("error", () => {
		stdoutBroken = true;
	});
	const drainBulk = createLineTail(paths.bulk, (line) => {
		seenSeq += 1;
		if (seenSeq > req.fromSeq && !stdoutBroken) process.stdout.write(`${line}\n`);
	});
	const drainStderr = createLineTail(paths.stderr, (line) => {
		if (isControlLine(line)) {
			seenControlSeq += 1;
			if (seenControlSeq > req.fromControlSeq) process.stderr.write(`${line}\n`);
			return;
		}
		process.stderr.write(`${line}\n`);
	});
	const metaAgeMs = (): number | null => {
		try {
			return Math.max(0, Date.now() - statSync(paths.meta).mtimeMs);
		} catch {
			return null;
		}
	};
	const emitIfWorkerFresh = (): void => {
		touchMtime(paths.inbox);
		const latest = readMeta(paths.meta);
		if (latest === null) return;
		const age = metaAgeMs();
		if (latest.state === "exited" || (age !== null && age <= WORKER_HEARTBEAT_FRESH_MS)) {
			emitControlFrame({ kind: "heartbeat" });
		}
	};
	emitIfWorkerFresh();
	const hb = setInterval(emitIfWorkerFresh, ATTACH_HEARTBEAT_MS);
	hb.unref?.();

	const finish = async (code: number, message?: string): Promise<number> => {
		drainBulk(true);
		drainStderr(true);
		if (message !== undefined) process.stderr.write(`[worker] ${message}\n`);
		await flushStdout(process.stdout, 2_000);
		return code;
	};
	try {
		while (!stdoutBroken) {
			drainBulk();
			drainStderr();
			const latest = readMeta(paths.meta);
			if (latest === null) return finish(1, `detached worker spool for run '${req.runId}' disappeared`);
			if (latest.state === "exited") return finish(latest.exitCode ?? 1);
			if (!pidAlive(latest.pid)) return finish(1, `detached worker pid ${latest.pid} exited unexpectedly`);
			const age = metaAgeMs();
			if (age !== null && age > WORKER_HEARTBEAT_DEAD_MS) {
				return finish(1, `detached worker pid ${latest.pid} heartbeat stale (${Math.round(age / 1000)}s)`);
			}
			if (stdinClosed) return 255;
			await sleep(TAIL_POLL_MS);
		}
		return 255;
	} finally {
		clearInterval(hb);
		rl.close();
		try {
			closeSync(inboxFd);
		} catch {
			// Ignore close errors during teardown.
		}
	}
}
