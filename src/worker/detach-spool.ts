// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * File-backed spool and reattach runner for detached SSH workers (item 219b).
 *
 * Lives under `<remote-state>/runs/remote-<runId>/` (mode 0700) with regular
 * files only (no Unix socket path-length limits). While the initial SSH pipe is
 * open, the worker writes every bulk NDJSON frame to both stdout and
 * `bulk.ndjson`. After a post-admit SSH drop, the worker switches to spool-only
 * output, tails `inbox.ndjson` for reattached control frames, and persists its
 * final `exitCode` in `meta.json`. `pancode worker --attach` authenticates via
 * a stdin handshake (keeping the token off argv/ps), replays lines > `fromSeq`,
 * forwards stdin into `inbox.ndjson`, emits control heartbeats, and removes the
 * spool once the exited run has been drained.
 */

import { timingSafeEqual } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { sha256Hex } from "../core/hash.js";
import { makeDirectorySync } from "../core/make-directory.js";
import { flushStdout } from "../core/termination.js";
import { pancodeStateDir } from "../core/xdg.js";
import { emitControlFrame } from "./control-lane.js";

const DETACH_RUN_ID = /^[a-zA-Z0-9_-]{4,64}$/u;
const DETACH_TOKEN = /^[0-9a-f]{32,128}$/u;
const REMOTE_SPOOL_PREFIX = "remote-";
const STALE_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const TAIL_POLL_MS = 50;
const ATTACH_HEARTBEAT_MS = 1_000;

interface SpoolMeta {
	version: 1;
	runId: string;
	tokenSha256: string;
	pid: number;
	pgid: number | null;
	state: "running" | "exited";
	exitCode: number | null;
	lastSeq: number;
	startedAt: string;
	endedAt: string | null;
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
	if (!DETACH_RUN_ID.test(runId)) throw new Error(`invalid detach runId '${runId}'`);
	return join(stateDir, "runs", `${REMOTE_SPOOL_PREFIX}${runId}`);
}

function writeMetaAtomic(metaPath: string, meta: SpoolMeta): void {
	const tmp = `${metaPath}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${JSON.stringify(meta)}\n`, { mode: 0o600 });
		renameSync(tmp, metaPath);
	} catch {
		rmSync(tmp, { force: true });
	}
}

function readMeta(metaPath: string): SpoolMeta | null {
	try {
		const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<SpoolMeta>;
		if (
			parsed.version !== 1 ||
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
			const stat = statSync(dir);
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
	pgid: number | null;
	stateDir?: string;
}): WorkerDetachSpool {
	const dir = spoolDirFor(opts.runId, opts.stateDir);
	makeDirectorySync(dir, 0o700);
	const bulkPath = join(dir, "bulk.ndjson");
	const stderrPath = join(dir, "stderr.log");
	const inboxPath = join(dir, "inbox.ndjson");
	const hbPath = join(dir, "hb");
	const metaPath = join(dir, "meta.json");
	writeFileSync(bulkPath, "", { mode: 0o600 });
	writeFileSync(stderrPath, "", { mode: 0o600 });
	writeFileSync(inboxPath, "", { mode: 0o600 });
	writeFileSync(hbPath, "", { mode: 0o600 });

	const meta: SpoolMeta = {
		version: 1,
		runId: opts.runId,
		tokenSha256: sha256Hex(opts.token),
		pid: opts.pid,
		pgid: opts.pgid,
		state: "running",
		exitCode: null,
		lastSeq: 0,
		startedAt: new Date().toISOString(),
		endedAt: null,
	};
	writeMetaAtomic(metaPath, meta);

	let inboxOffset = 0;
	let inboxRemainder = "";
	let inboxTimer: ReturnType<typeof setInterval> | null = null;

	const pollInbox = (onLine: (line: string) => void): void => {
		const chunk = readNewBytes(inboxPath, inboxOffset);
		if (chunk === null || chunk.bytesRead === 0) return;
		inboxOffset += chunk.bytesRead;
		const combined = inboxRemainder + chunk.text;
		const lines = combined.split("\n");
		inboxRemainder = lines.pop() ?? "";
		for (const line of lines) {
			if (line.length > 0) onLine(line);
		}
	};

	return {
		dir,
		appendBulk(line: string): void {
			try {
				appendFileSync(bulkPath, line, { mode: 0o600 });
				meta.lastSeq += 1;
			} catch {
				// Best-effort spool append; stdout remains authoritative while attached.
			}
		},
		appendStderr(text: string): void {
			if (text.length === 0) return;
			try {
				appendFileSync(stderrPath, text, { mode: 0o600 });
			} catch {
				// Best-effort diagnostic spool.
			}
		},
		touchHeartbeat(): void {
			try {
				writeFileSync(hbPath, "", { mode: 0o600 });
			} catch {
				// Best-effort liveness stamp; attach stops heartbeating if this goes stale.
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
			meta.endedAt = new Date().toISOString();
			writeMetaAtomic(metaPath, meta);
		},
	};
}

function readNewBytes(path: string, offset: number): { text: string; bytesRead: number } | null {
	let fd: number | null = null;
	try {
		const stat = statSync(path);
		if (stat.size <= offset) return { text: "", bytesRead: 0 };
		const toRead = stat.size - offset;
		const buf = Buffer.allocUnsafe(toRead);
		fd = openSync(path, "r");
		const bytesRead = readSync(fd, buf, 0, toRead, offset);
		return { text: buf.subarray(0, bytesRead).toString("utf8"), bytesRead };
	} catch {
		return null;
	} finally {
		if (fd !== null) {
			try {
				closeSync(fd);
			} catch {
				// Ignore close errors on read handle.
			}
		}
	}
}

interface AttachRequest {
	runId: string;
	token: string;
	fromSeq: number;
	cleanupOnly?: boolean;
}

function parseAttachRequest(line: string): AttachRequest | null {
	try {
		const parsed = JSON.parse(line) as Record<string, unknown>;
		if (parsed.type !== "attach") return null;
		if (typeof parsed.runId !== "string" || !DETACH_RUN_ID.test(parsed.runId)) return null;
		if (typeof parsed.token !== "string" || !DETACH_TOKEN.test(parsed.token)) return null;
		const fromSeq = typeof parsed.fromSeq === "number" ? parsed.fromSeq : 0;
		if (!Number.isSafeInteger(fromSeq) || fromSeq < 0) return null;
		return {
			runId: parsed.runId,
			token: parsed.token,
			fromSeq,
			...(parsed.cleanupOnly === true ? { cleanupOnly: true } : {}),
		};
	} catch {
		return null;
	}
}

/**
 * Reattach to a detached worker spool (`pancode worker --attach`).
 * Reads `{type:"attach", runId, token, fromSeq}` on stdin so the token never appears in argv/ps.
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
					appendFileSync(inboxPathForForward, `${line}\n`, { mode: 0o600 });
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
	if (req.cleanupOnly === true) {
		rmSync(dir, { recursive: true, force: true });
		return 0;
	}

	const bulkPath = join(dir, "bulk.ndjson");
	const stderrPath = join(dir, "stderr.log");
	const inboxPath = join(dir, "inbox.ndjson");
	const hbPath = join(dir, "hb");
	inboxPathForForward = inboxPath;
	for (const line of queuedStdin.splice(0)) {
		try {
			appendFileSync(inboxPath, `${line}\n`, { mode: 0o600 });
		} catch {
			// Ignore if spool was removed.
		}
	}

	let bulkOffset = 0;
	let bulkRemainder = "";
	let seenSeq = 0;
	let stderrOffset = 0;
	let stdoutBroken = false;
	process.stdout.on("error", () => {
		stdoutBroken = true;
	});

	const drainFiles = (): void => {
		const bulk = readNewBytes(bulkPath, bulkOffset);
		if (bulk !== null && bulk.bytesRead > 0) {
			bulkOffset += bulk.bytesRead;
			const combined = bulkRemainder + bulk.text;
			const lines = combined.split("\n");
			bulkRemainder = lines.pop() ?? "";
			for (const line of lines) {
				if (line.length === 0) continue;
				seenSeq += 1;
				if (seenSeq > req.fromSeq && !stdoutBroken) {
					process.stdout.write(`${line}\n`);
				}
			}
		}
		const diag = readNewBytes(stderrPath, stderrOffset);
		if (diag !== null && diag.bytesRead > 0) {
			stderrOffset += diag.bytesRead;
			process.stderr.write(diag.text);
		}
	};

	const emitIfWorkerFresh = (): void => {
		const latest = readMeta(metaPath);
		if (latest === null) return;
		if (latest.state === "exited") {
			emitControlFrame({ kind: "heartbeat" });
			return;
		}
		try {
			if (Date.now() - statSync(hbPath).mtimeMs <= 5_000) emitControlFrame({ kind: "heartbeat" });
		} catch {
			// Missing heartbeat file leaves the orchestrator watchdog in charge.
		}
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
				// Final drain catches any frame written right before meta.json flipped to exited.
				drainFiles();
				await flushStdout(process.stdout, 2_000);
				if (!stdoutBroken && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
				return latest.exitCode ?? 1;
			}
			if (!pidAlive(latest.pid)) {
				drainFiles();
				process.stderr.write(`[worker] detached worker pid ${latest.pid} exited unexpectedly\n`);
				await flushStdout(process.stdout, 2_000);
				if (!stdoutBroken && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
				return 1;
			}
			// Another SSH drop on the attach channel itself: exit without touching the running worker or spool.
			if (stdinClosed) return 255;
			await sleep(TAIL_POLL_MS);
		}
		return 255;
	} finally {
		clearInterval(hb);
		rl.close();
	}
}
