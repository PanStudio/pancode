// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { closeSync, constants, fstatSync, openSync, readFileSync, statfsSync } from "node:fs";
import { lstat, open, opendir, statfs, unlink } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { ProviderCheckpointHandle, ProviderCompactionResult } from "../engine/types.js";
import { sha256Hex } from "./hash.js";
import { isProviderCheckpointHandle } from "./provider-checkpoint-handle.js";
import { safeResourceWrite } from "./safe-resource-write.js";
import { pancodeStateDir } from "./xdg.js";

export interface ProviderCheckpoint extends ProviderCompactionResult {
	version: 1;
	createdAt: string;
	sessionId: string;
	archive: string;
	cutCursor: string;
	entryRefs: string[];
	receiptRefs: string[];
	recallRefs: string[];
	skillContext: unknown;
}

function checkpointPath(handle: ProviderCheckpointHandle): string {
	if (!isProviderCheckpointHandle(handle)) throw new Error("invalid provider checkpoint handle");
	return join(pancodeStateDir(), "provider-checkpoints", `${handle.digest}.json`);
}

/** Windows and WSL DrvFs synthesize mode bits; ownership and integrity still apply (#423). */
function enforcesPrivateMode(path: string): boolean {
	if (process.platform === "win32") return false;
	if (process.platform === "linux" && (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) {
		const type = statfsSync(path).type;
		if (type === 0x01021997 || type === 0x53464846) return false;
	}
	return true;
}

async function enforcesPrivateModeAsync(path: string): Promise<boolean> {
	if (process.platform === "win32") return false;
	if (process.platform === "linux" && (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) {
		const type = (await statfs(path)).type;
		if (type === 0x01021997 || type === 0x53464846) return false;
	}
	return true;
}

/** The atomic private blob must exist before the session can publish its handle (#423). */
export function prepareProviderCheckpoint(
	checkpoint: ProviderCheckpoint,
	signal?: AbortSignal,
): { handle: ProviderCheckpointHandle; publish: () => void } {
	signal?.throwIfAborted();
	scheduleProviderCheckpointPrune();
	const bytes = JSON.stringify(checkpoint);
	const handle: ProviderCheckpointHandle = {
		version: 1,
		digest: sha256Hex(bytes),
		outputTokens: checkpoint.usage.output,
	};
	return {
		handle,
		publish: () => {
			signal?.throwIfAborted();
			safeResourceWrite(checkpointPath(handle), bytes, { mode: 0o600, beforeRename: () => signal?.throwIfAborted() });
		},
	};
}

/** No caller receives bytes until ownership, mode, version and integrity have been checked (#423). */
export function readProviderCheckpoint(handle: ProviderCheckpointHandle): ProviderCheckpoint {
	const fd = openSync(checkpointPath(handle), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			(enforcesPrivateMode(checkpointPath(handle)) && (stat.mode & 0o777) !== 0o600) ||
			(process.getuid && stat.uid !== process.getuid())
		)
			throw new Error("provider checkpoint is not a private owned file");
		const bytes = readFileSync(fd, "utf8");
		if (sha256Hex(bytes) !== handle.digest) throw new Error("provider checkpoint integrity mismatch");
		const checkpoint = JSON.parse(bytes) as ProviderCheckpoint;
		if (
			checkpoint.version !== 1 ||
			checkpoint.compatibility?.protocol !== "codex-responses-trigger-v1" ||
			typeof checkpoint.outputJson !== "string" ||
			checkpoint.usage?.output !== handle.outputTokens
		)
			throw new Error("unsupported provider checkpoint");
		return checkpoint;
	} finally {
		closeSync(fd);
	}
}

const PRUNE_GRACE_MS = 3_600_000;
const PRUNE_INTERVAL_MS = 60_000;
const PRUNE_MAX_ENTRIES = 16_384;
const PRUNE_MAX_FILE_BYTES = 64 * 1024 * 1024;
const PRUNE_MAX_LINE_CHARS = 1024 * 1024;
const PRUNE_CHUNK_BYTES = 256 * 1024;
const PRUNE_SLICE_MS = 10;
const PRUNE_MAX_WALL_MS = 10_000;
const CHECKPOINT_KEY_MARKER = '"providerCheckpoint"';
let lastSweep: { root: string; at: number } | undefined;
const pendingSweeps = new Map<string, ReturnType<typeof setTimeout>>();
const activeSweeps = new Map<string, Promise<number>>();
const sweepGenerations = new Map<string, number>();

function bumpSweepGeneration(root: string): number {
	const next = (sweepGenerations.get(root) ?? 0) + 1;
	sweepGenerations.set(root, next);
	return next;
}

function yieldEventLoop(): Promise<void> {
	return new Promise((resolve) => {
		setImmediate(resolve);
	});
}

/** Coalesce bulk deletion; the next native cut can also reclaim unreferenced blobs (#423). */
export function scheduleProviderCheckpointPrune(): void {
	const root = pancodeStateDir();
	bumpSweepGeneration(root);
	const pending = pendingSweeps.get(root);
	if (pending) clearTimeout(pending);
	const timer = setTimeout(() => {
		pendingSweeps.delete(root);
		void sweepProviderCheckpoints(root);
	}, 250);
	timer.unref();
	pendingSweeps.set(root, timer);
}

/** Grace protects another publisher; an owned failed append bypasses grace and throttling (#423). */
export function pruneProviderCheckpoints(failedPublication?: ProviderCheckpointHandle): Promise<number> {
	return sweepProviderCheckpoints(pancodeStateDir(), failedPublication);
}

function sweepProviderCheckpoints(root: string, failedPublication?: ProviderCheckpointHandle): Promise<number> {
	const started = performance.now();
	if (!failedPublication) {
		const active = activeSweeps.get(root);
		if (active !== undefined) return active;
		if (lastSweep?.root === root && started - lastSweep.at < PRUNE_INTERVAL_MS) return Promise.resolve(0);
	}
	const generation = sweepGenerations.get(root) ?? 0;
	const run = runProviderCheckpointSweep(root, started, generation, failedPublication);
	if (!failedPublication) {
		activeSweeps.set(root, run);
		void run.finally(() => {
			if (activeSweeps.get(root) === run) activeSweeps.delete(root);
		});
	}
	return run;
}

async function runProviderCheckpointSweep(
	root: string,
	started: number,
	generation: number,
	failedPublication?: ProviderCheckpointHandle,
): Promise<number> {
	const directory = join(root, "provider-checkpoints");
	let remainingEntries = PRUNE_MAX_ENTRIES;
	let sliceStarted = started;
	const checkFreshAndWallClock = (): void => {
		if ((sweepGenerations.get(root) ?? 0) !== generation)
			throw new Error("provider checkpoint retention invalidated by concurrent session change");
		if (performance.now() - started > PRUNE_MAX_WALL_MS)
			throw new Error("provider checkpoint retention budget exhausted");
	};
	const maybeYield = async (): Promise<void> => {
		checkFreshAndWallClock();
		if (performance.now() - sliceStarted >= PRUNE_SLICE_MS) {
			await yieldEventLoop();
			sliceStarted = performance.now();
			checkFreshAndWallClock();
		}
	};
	const withinBudget = async (): Promise<void> => {
		if (--remainingEntries < 0) throw new Error("provider checkpoint retention budget exhausted");
		await maybeYield();
	};
	let removed = 0;
	try {
		const dirStat = await lstat(directory).catch(() => null);
		if (!dirStat?.isDirectory()) return 0;
		if (!failedPublication) lastSweep = { root, at: started };
		const candidates: Array<{ path: string; digest: string }> = [];
		const consider = async (name: string): Promise<void> => {
			await withinBudget();
			if (!/^[a-f0-9]{64}\.json$/u.test(name)) return;
			const path = join(directory, name);
			const stat = await lstat(path);
			if (!stat.isFile() || (!failedPublication && Date.now() - stat.mtimeMs < PRUNE_GRACE_MS)) return;
			if (
				((await enforcesPrivateModeAsync(path)) && (stat.mode & 0o777) !== 0o600) ||
				(process.getuid && stat.uid !== process.getuid())
			)
				return;
			candidates.push({ path, digest: name.slice(0, -5) });
		};
		if (failedPublication) {
			if (!isProviderCheckpointHandle(failedPublication)) return 0;
			await consider(`${failedPublication.digest}.json`);
		} else {
			const entries = await opendir(directory);
			try {
				for await (const entry of entries) await consider(entry.name);
			} finally {
				await entries.close().catch(() => {
					// Already closed by async iterator completion.
				});
			}
		}
		if (candidates.length === 0) return 0;
		const unreferenced = new Set(candidates.map((candidate) => candidate.digest));
		const checkLine = (line: string): boolean => {
			if (!line.includes(CHECKPOINT_KEY_MARKER)) return false;
			const row = JSON.parse(line) as { providerCheckpoint?: unknown };
			if (isProviderCheckpointHandle(row.providerCheckpoint)) {
				unreferenced.delete(row.providerCheckpoint.digest);
				if (unreferenced.size === 0) return true;
			}
			return false;
		};
		const scanTranscript = async (file: string): Promise<void> => {
			const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
			try {
				const stat = await handle.stat();
				if (!stat.isFile()) throw new Error("provider checkpoint transcript path is not a regular file");
				if (stat.size > PRUNE_MAX_FILE_BYTES) throw new Error("provider checkpoint retention byte budget exhausted");
				const buffer = Buffer.allocUnsafe(Math.min(PRUNE_CHUNK_BYTES, Math.max(1, stat.size)));
				const decoder = new StringDecoder("utf8");
				let position = 0;
				let bytesReadTotal = 0;
				let parts: string[] = [];
				let partChars = 0;
				let overflowed = false;
				let overflowTail = "";
				let lineIndex = 0;
				const appendSegment = (segment: string): void => {
					if (segment.length === 0) return;
					if (overflowed) {
						const window = overflowTail + segment;
						if (window.includes(CHECKPOINT_KEY_MARKER))
							throw new Error("provider checkpoint retention oversized record carries checkpoint marker");
						overflowTail = window.slice(-(CHECKPOINT_KEY_MARKER.length - 1));
						return;
					}
					if (partChars + segment.length > PRUNE_MAX_LINE_CHARS) {
						const full = parts.length > 0 ? parts.join("") + segment : segment;
						if (full.includes(CHECKPOINT_KEY_MARKER))
							throw new Error("provider checkpoint retention oversized record carries checkpoint marker");
						parts = [];
						partChars = 0;
						overflowed = true;
						overflowTail = full.slice(-(CHECKPOINT_KEY_MARKER.length - 1));
						return;
					}
					parts.push(segment);
					partChars += segment.length;
				};
				const finishLine = (segment: string): boolean => {
					if (overflowed) {
						if (segment.length > 0 && (overflowTail + segment).includes(CHECKPOINT_KEY_MARKER))
							throw new Error("provider checkpoint retention oversized record carries checkpoint marker");
						overflowed = false;
						overflowTail = "";
						return false;
					}
					if (partChars + segment.length > PRUNE_MAX_LINE_CHARS) {
						const full = parts.length > 0 ? parts.join("") + segment : segment;
						parts = [];
						partChars = 0;
						if (full.includes(CHECKPOINT_KEY_MARKER))
							throw new Error("provider checkpoint retention oversized record carries checkpoint marker");
						return false;
					}
					const line = parts.length === 0 ? segment : parts.join("") + segment;
					parts = [];
					partChars = 0;
					return checkLine(line);
				};
				for (;;) {
					await maybeYield();
					const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
					sliceStarted = performance.now();
					if (bytesRead === 0) break;
					position += bytesRead;
					bytesReadTotal += bytesRead;
					if (bytesReadTotal > PRUNE_MAX_FILE_BYTES) throw new Error("provider checkpoint retention byte budget exhausted");
					const chunk = decoder.write(buffer.subarray(0, bytesRead));
					let start = 0;
					for (let nl = chunk.indexOf("\n", start); nl !== -1; nl = chunk.indexOf("\n", start)) {
						if ((lineIndex++ & 0xff) === 0) await maybeYield();
						if (finishLine(chunk.slice(start, nl))) return;
						start = nl + 1;
					}
					appendSegment(chunk.slice(start));
				}
				const end = decoder.end();
				if (overflowed || partChars > 0 || end.length > 0) finishLine(end);
			} finally {
				await handle.close();
			}
		};
		const visitedDirs: Array<{ path: string; mtimeMs: number }> = [];
		const collect = async (dir: string, mtimeMs: number): Promise<void> => {
			if (unreferenced.size === 0) return;
			visitedDirs.push({ path: dir, mtimeMs });
			const entries = await opendir(dir);
			try {
				for await (const entry of entries) {
					if (unreferenced.size === 0) return;
					await withinBudget();
					if (entry.isSymbolicLink()) throw new Error("provider checkpoint retention encountered symbolic link");
					const child = join(dir, entry.name);
					if (entry.isDirectory()) {
						const childStat = await lstat(child);
						if (!childStat.isDirectory()) throw new Error("provider checkpoint session directory changed");
						await collect(child, childStat.mtimeMs);
					} else if (entry.isFile() && (entry.name === "current.jsonl" || entry.name === "current.jsonl.tmp")) {
						await scanTranscript(child);
					}
				}
			} finally {
				await entries.close().catch(() => {
					// Already closed by async iterator completion.
				});
			}
		};
		const sessionsDir = join(root, "sessions");
		const sessionsStat = await lstat(sessionsDir).catch((error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return null;
			throw error;
		});
		if (sessionsStat !== null) {
			if (!sessionsStat.isDirectory()) throw new Error("provider checkpoint sessions root is not a directory");
			await collect(sessionsDir, sessionsStat.mtimeMs);
		}
		// Verify no session directory changed during the async walk (e.g. a fork into an already-scanned bucket).
		for (const { path: dirPath, mtimeMs } of visitedDirs) {
			await maybeYield();
			const after = await lstat(dirPath);
			if (!after.isDirectory() || after.mtimeMs !== mtimeMs)
				throw new Error("provider checkpoint sessions tree changed during retention scan");
		}
		await maybeYield();
		for (const { path, digest } of candidates) {
			if (!unreferenced.has(digest)) continue;
			await maybeYield();
			try {
				await unlink(path);
				removed += 1;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
		}
	} catch {
		// An incomplete, unreadable, concurrent or over-budget scan cannot prove absence. Retain unproven candidates (#423).
	}
	return removed;
}
