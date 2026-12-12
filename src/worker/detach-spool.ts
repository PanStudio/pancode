// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * File-backed spool, reattach runner, and freshness-verified orphan reaper for detached SSH workers (item 219b).
 *
 * Lives under `<remote-state>/runs/remote-<runId>/` (mode 0700, regular files only: `bulk.ndjson`,
 * `stderr.log`, `inbox.ndjson`, `meta.json`). Every path derives from the remote host's own
 * `pancodeStateDir()`, so spool cleanup works under `PANCODE_STATE_DIR`, `PANCODE_HOME`, and macOS.
 */

import { timingSafeEqual } from "node:crypto";
import {
	chmodSync,
	closeSync,
	existsSync,
	constants as fsConstants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { createInterface } from "node:readline";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256Hex } from "../core/hash.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { safeResourceWrite } from "../core/safe-resource-write.js";
import { flushStdout } from "../core/termination.js";
import { pancodeStateDir } from "../core/xdg.js";
import { isControlLine, WORKER_DETACH_EXITED_MARKER } from "../lib/worker-wire/protocol.js";
import { DETACH_RUN_ID_RE, DETACH_TOKEN_RE, validWorkerProcessId } from "../lib/worker-wire/spec-contract.js";
import { emitControlFrame } from "./control-lane.js";

const ATTACH_EXIT_STALE = 75;
const ATTACH_EXIT_SPOOL_GONE = 76;
const ATTACH_EXIT_UNEXPECTED = 77;
const TAIL_POLL_MS = 50;
const ATTACH_HEARTBEAT_MS = 1_000;
const ATTACH_LIVE_MS = 5_000;
const WORKER_HEARTBEAT_FRESH_MS = 5_000;
const WORKER_HEARTBEAT_DEAD_MS = 15_000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const APPEND_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | O_NOFOLLOW;
const TRUNC_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | O_NOFOLLOW;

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
	/** After finishing with `keepForAttach`, hold until `--attach` removes the spool on ack or `waitMs` elapses, then delete it. */
	waitForAttachOrExpire(waitMs: number, signal?: AbortSignal): Promise<void>;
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
	if (typeof process.getuid === "function" && stat.uid !== process.getuid())
		throw new Error("detach spool directory is owned by another user");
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
	for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off, buf.length - off);
}

/** Run a non-fatal spool teardown or signal call whose failure is expected when the spool or process is already gone. */
function ignoreFailure(fn: () => void): void {
	try {
		fn();
	} catch {}
}

function touchMtime(path: string, at: Date | number = new Date()): void {
	ignoreFailure(() => utimesSync(path, at, at));
}

function mtimeAgeMs(path: string): number | null {
	try {
		return Math.max(0, Date.now() - statSync(path).mtimeMs);
	} catch {
		return null;
	}
}

function writeMetaAtomic(metaPath: string, meta: SpoolMeta): void {
	try {
		safeResourceWrite(metaPath, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
	} catch {
		// Best-effort spool metadata update; callers tolerate a stale or absent meta file.
	}
}

function readMeta(metaPath: string): SpoolMeta | null {
	try {
		const p = withFd(metaPath, fsConstants.O_RDONLY, (fd) => JSON.parse(readFileSync(fd, "utf8"))) as Partial<SpoolMeta>;
		return typeof p.runId === "string" &&
			typeof p.tokenSha256 === "string" &&
			typeof p.pid === "number" &&
			(p.state === "running" || p.state === "exited")
			? (p as SpoolMeta)
			: null;
	} catch {
		return null;
	}
}

/** Incremental UTF-8 line tailer preserving multibyte characters split across chunk reads. */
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
		} catch {}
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

function targetAlive(target: number): boolean {
	if (!Number.isSafeInteger(target) || target === 0 || target === -1) return false;
	try {
		process.kill(target, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

function parseJsonObject(line: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(line);
		return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : null;
	} catch {
		return null;
	}
}

export function openWorkerDetachSpool(opts: {
	runId: string;
	token: string;
	pid: number;
	stateDir?: string;
	onSpoolError?: (error: unknown, spoolDir: string) => void;
}): WorkerDetachSpool {
	const paths = spoolPaths(opts.runId, opts.stateDir);
	makeDirectorySync(paths.dir, 0o700);
	assertOwnedSpoolDir(paths.dir);
	let bulkFd: number | null = openSync(paths.bulk, APPEND_FLAGS, 0o600);
	let stderrFd: number | null = openSync(paths.stderr, APPEND_FLAGS, 0o600);
	withFd(paths.inbox, TRUNC_FLAGS, () => undefined);
	touchMtime(paths.inbox, 0);

	const meta: SpoolMeta = {
		runId: opts.runId,
		tokenSha256: sha256Hex(opts.token),
		pid: opts.pid,
		state: "running",
		exitCode: null,
	};
	writeMetaAtomic(paths.meta, meta);

	let lastInboxMtimeMs = 0;
	let lastAttachLiveAt = Number.NEGATIVE_INFINITY;
	let inboxTimer: ReturnType<typeof setInterval> | null = null;
	const closeFds = (): void => {
		for (const fd of [bulkFd, stderrFd]) if (fd !== null) ignoreFailure(() => closeSync(fd));
		bulkFd = null;
		stderrFd = null;
	};
	const appendStderr = (text: string): void => {
		const fd = stderrFd;
		if (fd !== null && text.length > 0) ignoreFailure(() => writeAll(fd, text));
	};

	return {
		dir: paths.dir,
		appendBulk(line: string): void {
			if (bulkFd === null) return;
			try {
				writeAll(bulkFd, line);
			} catch (error) {
				appendStderr(
					`[worker] detach spool bulk write failed: ${error instanceof Error ? error.message : String(error)}\n`,
				);
				closeFds();
				opts.onSpoolError?.(error, paths.dir);
			}
		},
		appendStderr,
		touchHeartbeat(): void {
			if (bulkFd !== null) touchMtime(paths.meta);
		},
		isAttachLive(): boolean {
			try {
				const mtime = statSync(paths.inbox).mtimeMs;
				if (mtime > 0 && mtime !== lastInboxMtimeMs) {
					lastInboxMtimeMs = mtime;
					lastAttachLiveAt = performance.now();
				}
				return performance.now() - lastAttachLiveAt <= ATTACH_LIVE_MS;
			} catch {
				return false;
			}
		},
		startInboxTail(onLine: (line: string) => void): void {
			if (inboxTimer !== null) return;
			inboxTimer = setInterval(createLineTail(paths.inbox, onLine), TAIL_POLL_MS).unref();
		},
		finish(exitCode: number, keepForAttach: boolean): void {
			clearInterval(inboxTimer ?? undefined);
			inboxTimer = null;
			closeFds();
			if (keepForAttach) writeMetaAtomic(paths.meta, { ...meta, state: "exited", exitCode });
			else rmSync(paths.dir, { recursive: true, force: true });
		},
		async waitForAttachOrExpire(waitMs: number, signal?: AbortSignal): Promise<void> {
			const deadline = performance.now() + Math.max(0, waitMs);
			while (existsSync(paths.dir) && performance.now() < deadline && !signal?.aborted) {
				await sleep(
					Math.min(TAIL_POLL_MS, Math.max(1, deadline - performance.now())),
					undefined,
					signal ? { signal } : undefined,
				).catch(() => undefined);
			}
			rmSync(paths.dir, { recursive: true, force: true });
		},
	};
}

/**
 * Reattach to a detached worker spool (`pancode worker --attach`).
 * Reads `{type:"attach", runId, token, fromSeq, fromControlSeq}` on stdin so the token never appears in argv/ps.
 * Removes the spool only on explicit `attach_ack` after emitting `WORKER_DETACH_EXITED_MARKER`.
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
	const p = parseJsonObject(first.value);
	const fromSeq = typeof p?.fromSeq === "number" ? p.fromSeq : 0;
	const fromControlSeq = typeof p?.fromControlSeq === "number" ? p.fromControlSeq : 0;
	if (
		p?.type !== "attach" ||
		typeof p.runId !== "string" ||
		!DETACH_RUN_ID_RE.test(p.runId) ||
		typeof p.token !== "string" ||
		!DETACH_TOKEN_RE.test(p.token) ||
		!Number.isSafeInteger(fromSeq) ||
		fromSeq < 0 ||
		!Number.isSafeInteger(fromControlSeq) ||
		fromControlSeq < 0
	) {
		return refuse("invalid handshake");
	}
	const { runId, token } = p;
	const paths = spoolPaths(runId, stateDir);
	let meta: SpoolMeta | null = null;
	try {
		assertOwnedSpoolDir(paths.dir);
		meta = readMeta(paths.meta);
	} catch {
		// Missing, non-directory, or foreign-owned spool falls through to refuse below.
	}
	if (meta === null) return refuse(`no spool found for run '${runId}'`);
	const actualToken = Buffer.from(sha256Hex(token), "utf8");
	const expectedToken = Buffer.from(meta.tokenSha256, "utf8");
	if (actualToken.length !== expectedToken.length || !timingSafeEqual(actualToken, expectedToken)) {
		return refuse("invalid token");
	}

	const inboxFd = openSync(paths.inbox, APPEND_FLAGS, 0o600);
	touchMtime(paths.inbox);
	let stdinClosed = false;
	let finalSeq: number | undefined;
	let acked = false;
	let resolveAck = (): void => {};
	const ackPromise = new Promise<void>((r) => {
		resolveAck = r;
	});
	void (async () => {
		for await (const line of lines) {
			const frame = parseJsonObject(line);
			if (frame?.type === "attach_ack") {
				if (finalSeq !== undefined && frame.seq === finalSeq) {
					acked = true;
					resolveAck();
				}
				continue;
			}
			ignoreFailure(() => writeAll(inboxFd, `${line}\n`));
		}
		stdinClosed = true;
		resolveAck();
	})();

	let seenControlSeq = 0;
	let stdoutBroken = false;
	process.stdout.on("error", () => {
		stdoutBroken = true;
	});
	// Count complete frames on raw bytes. A reconnect starts at the last newline
	// the parent accepted, even if the pipe failed halfway through a UTF-8 frame (#15).
	let offset = 0;
	let seenSeq = 0;
	let atBoundary = true;
	const drainBulk = async (): Promise<boolean> => {
		const file = await open(paths.bulk, fsConstants.O_RDONLY | O_NOFOLLOW);
		try {
			const { size } = await file.stat();
			if (size < offset) throw new Error("bulk spool shrank during replay");
			while (offset < size) {
				if (stdoutBroken || stdinClosed) return false;
				const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
				const { bytesRead } = await file.read(chunk, 0, chunk.length, offset);
				if (bytesRead === 0) throw new Error("unexpected end of bulk spool");
				offset += bytesRead;
				const bytes = chunk.subarray(0, bytesRead);
				atBoundary = bytes.at(-1) === 10;
				let start = seenSeq < fromSeq ? bytesRead : 0;
				for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) {
					if (++seenSeq === fromSeq) start = i + 1;
				}
				if (start < bytesRead && !process.stdout.write(bytes.subarray(start))) {
					if ((await flushStdout(process.stdout, 2_000)).kind !== "flushed") return false;
				}
			}
			return true;
		} finally {
			await file.close();
		}
	};
	const drainStderr = createLineTail(paths.stderr, (line) => {
		if (isControlLine(line)) {
			seenControlSeq += 1;
			if (seenControlSeq > fromControlSeq) process.stderr.write(`${line}\n`);
			return;
		}
		process.stderr.write(`${line.startsWith(WORKER_DETACH_EXITED_MARKER) ? ` ${line}` : line}\n`);
	});
	const emitIfWorkerFresh = (): void => {
		touchMtime(paths.inbox);
		const latest = readMeta(paths.meta);
		if (latest === null) return;
		if (latest.state === "exited" || (mtimeAgeMs(paths.meta) ?? Number.POSITIVE_INFINITY) <= WORKER_HEARTBEAT_FRESH_MS) {
			emitControlFrame({ kind: "heartbeat" });
		}
	};
	emitIfWorkerFresh();
	const hb = setInterval(emitIfWorkerFresh, ATTACH_HEARTBEAT_MS).unref();

	const failure = (code: number, message: string): number => {
		process.stderr.write(`[worker] ${message}\n`);
		return code;
	};
	try {
		while (!stdoutBroken && !stdinClosed) {
			const latest = readMeta(paths.meta);
			if (latest === null) return failure(ATTACH_EXIT_SPOOL_GONE, `detached worker spool for run '${runId}' disappeared`);
			drainStderr(latest.state === "exited");
			if (!(await drainBulk())) return failure(255, "detached replay interrupted or stalled");
			if (latest.state === "exited") {
				if (!atBoundary || seenSeq < fromSeq) return failure(255, "incomplete bulk spool");
				if ((await flushStdout(process.stdout, 2_000)).kind !== "flushed" || stdoutBroken || stdinClosed)
					return failure(255, "detached replay did not flush");
				const exitCode = latest.exitCode ?? 1;
				finalSeq = seenSeq;
				process.stderr.write(`${WORKER_DETACH_EXITED_MARKER}${exitCode} ${finalSeq}\n`);
				await Promise.race([ackPromise, sleep(2_000, undefined, { ref: false })]);
				if (!acked) return failure(255, "detached replay was not acknowledged");
				rmSync(paths.dir, { recursive: true, force: true });
				return exitCode;
			}
			if (!targetAlive(latest.pid)) {
				if (readMeta(paths.meta)?.state === "exited") continue;
				return failure(ATTACH_EXIT_UNEXPECTED, `detached worker pid ${latest.pid} exited unexpectedly`);
			}
			const age = mtimeAgeMs(paths.meta);
			if (age !== null && age > WORKER_HEARTBEAT_DEAD_MS) {
				if (readMeta(paths.meta)?.state === "exited") continue;
				return failure(ATTACH_EXIT_STALE, `detached worker pid ${latest.pid} heartbeat stale (${Math.round(age / 1000)}s)`);
			}
			if (stdinClosed) return 255;
			await sleep(TAIL_POLL_MS);
		}
		return 255;
	} catch (error) {
		return failure(255, `detached replay failed: ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		clearInterval(hb);
		rl.close();
		ignoreFailure(() => closeSync(inboxFd));
	}
}

/**
 * Orphan reaper (`pancode worker --reap`).
 * Verifies `pid`/`pgid > 1`, matches `meta.json` (`runId`, `pid`) and `meta.json` mtime freshness
 * (a live worker touches `meta.json` every second, so stale meta + live pid is PID reuse -> exit 1 without signalling),
 * kills the process group when verified live, and removes the spool on verified exit.
 */
export async function runWorkerReap(stateDir: string = pancodeStateDir()): Promise<number> {
	const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	const first = await rl[Symbol.asyncIterator]().next();
	rl.close();
	const parsed = first.done ? null : parseJsonObject(first.value);
	const runId = typeof parsed?.runId === "string" && DETACH_RUN_ID_RE.test(parsed.runId) ? parsed.runId : null;
	const pid = validWorkerProcessId(parsed?.pid);
	const pgid = parsed?.processGroupId == null ? null : validWorkerProcessId(parsed.processGroupId);
	if (parsed?.type !== "reap" || runId === null || pid === null || (parsed.processGroupId != null && pgid === null)) {
		process.stderr.write("[worker] reap refused: invalid runId, pid or processGroupId\n");
		return 1;
	}
	const paths = spoolPaths(runId, stateDir);
	const meta = readMeta(paths.meta);
	if (meta === null || meta.runId !== runId || meta.pid !== pid) return targetAlive(pid) ? 1 : 0;
	const target = pgid !== null ? -pgid : pid;
	const anyAlive = (): boolean => targetAlive(target) || targetAlive(pid);
	if (meta.state === "exited" || !anyAlive()) {
		rmSync(paths.dir, { recursive: true, force: true });
		return 0;
	}
	const age = mtimeAgeMs(paths.meta);
	if (age === null || age > WORKER_HEARTBEAT_FRESH_MS) {
		process.stderr.write(`[worker] reap incomplete: stale meta.json for live pid ${pid}\n`);
		return 1;
	}
	const inboxAge = mtimeAgeMs(paths.inbox);
	if (inboxAge !== null && inboxAge < ATTACH_LIVE_MS) {
		// A reap refused right after an owner crash is bounded by the worker's orphan cap (startWorkerHeartbeat in src/worker/entry.ts).
		process.stderr.write(`[worker] reap refused: live attach active for run '${runId}'\n`);
		return 1;
	}
	ignoreFailure(() => process.kill(target, "SIGTERM"));
	for (let i = 0; i < 60 && anyAlive(); i += 1) await sleep(50);
	if (anyAlive()) {
		ignoreFailure(() => process.kill(target, "SIGKILL"));
		await sleep(200);
	}
	if (anyAlive()) return 1;
	rmSync(paths.dir, { recursive: true, force: true });
	return 0;
}
