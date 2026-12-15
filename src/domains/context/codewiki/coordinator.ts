// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { Worker } from "node:worker_threads";
import { withStateFileLock } from "../../../core/state-file-lock.js";
import type { Fingerprint } from "../fingerprint.js";
import { sourceWorkerUrl } from "../source-worker-url.js";
import type { ReadWikiSnapshotOptions, WikiGitState, WikiIntegrityIssue, WikiSnapshot } from "../wiki/reader-types.js";
import { codemapPath, codewikiArtifactSummary, readCodewiki, writeCodewiki } from "./artifact.js";
import type {
	CodewikiArtifactRef,
	CodewikiBuildProgress,
	CodewikiBuildWorkerData,
	CodewikiBuildWorkerMessage,
	CodewikiBuildWorkerOutcome,
	CodewikiBuildWorkerRequest,
	CodewikiBuildWorkerResult,
	CodewikiCommitSummary,
	NavWorkerArtifactSummary,
	NavWorkerCall,
	NavWorkerOutcome,
	NavWorkerRequest,
	NavWorkerResponse,
	WikiReadWorkerResponse,
} from "./build-worker-protocol.js";
import { type NavIndex, unpackNavIndex } from "./nav-index.js";
import type { Codewiki } from "./schema.js";

// Fixed 120 s codewiki build watchdog; pairs with the 1,024 MB worker V8 heap cap to isolate the host process (#66).
const BUILD_TIMEOUT_MS = 120_000;
const NAV_WORKER_IDLE_MS = 5 * 60_000;
/**
 * Every codewiki holder takes the lock asynchronously and refreshes it every few seconds, so a lock from another host
 * whose mtime is a minute old was left by a holder that is gone, such as a stopped container on a shared mount.
 */
const CODEWIKI_FOREIGN_LEASE_MS = 60_000;
const workspaceTails = new Map<string, Promise<void>>();
let inProcessForTesting = false;

export function setCodewikiInProcessForTesting(enabled: boolean): void {
	inProcessForTesting = enabled;
}

function buildWorkerUrl(): URL {
	if (!import.meta.url.endsWith(".ts")) return new URL("./codewiki/build-worker.js", import.meta.url);
	return sourceWorkerUrl(new URL("./build-worker.ts", import.meta.url));
}

function startBuildWorker(workerData: CodewikiBuildWorkerData, maxOldGenerationSizeMb = 1024): Worker {
	// Do not inherit test-runner/application `--import` hooks. In particular,
	// `--import tsx` would be re-resolved from a hermetic fixture cwd before the
	// source bootstrap can install its absolute loader.
	// A runaway read or parse fails the worker, not the host process.
	return new Worker(buildWorkerUrl(), { workerData, execArgv: [], resourceLimits: { maxOldGenerationSizeMb } });
}

function artifactRef(current: Codewiki): CodewikiArtifactRef {
	return { source: "artifact", ...codewikiArtifactSummary(current) };
}

type CodewikiWriteRequest = Exclude<CodewikiBuildWorkerRequest, { kind: "check" }>;

/**
 * Hand the worker a reference to the committed artifact instead of the parsed
 * object. Cloning the object serializes it on this thread, deserializes it on
 * the worker, and repeats both on the way back, so the cost grows with index
 * size and lands on the thread that renders the TUI. The substitution is made
 * only when the selector returned the very object this transaction read under
 * the lease (`held`), which is the committed file by construction; any other
 * object is shipped as it was given.
 */
function byReference(request: CodewikiWriteRequest, held: Codewiki | null): CodewikiWriteRequest {
	if (request.kind === "build" || held === null || request.current !== held) return request;
	return { ...request, current: artifactRef(held) };
}

async function executeInWorker(
	request: CodewikiBuildWorkerRequest,
	onProgress?: (progress: CodewikiBuildProgress) => void,
	signal?: AbortSignal,
): Promise<CodewikiBuildWorkerOutcome> {
	signal?.throwIfAborted();
	if (inProcessForTesting) {
		const { executeCodewikiBuildOutcome } = await import("./build-operation.js");
		return executeCodewikiBuildOutcome(request, onProgress ? { onProgress } : {});
	}
	const worker = startBuildWorker({ request });
	let exited = false;
	const exit = new Promise<void>((resolve) => {
		worker.once("exit", () => {
			exited = true;
			resolve();
		});
	});
	let lastProgress: CodewikiBuildProgress | undefined;
	let onAbort: (() => void) | undefined;
	try {
		return await new Promise<CodewikiBuildWorkerOutcome>((resolve, reject) => {
			let settled = false;
			const finish = (callback: () => void): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				callback();
			};
			onAbort = () =>
				finish(() => reject(signal?.reason ?? new DOMException("Context operation cancelled", "AbortError")));
			signal?.addEventListener("abort", onAbort, { once: true });
			const detail = (): string =>
				lastProgress
					? ` during ${lastProgress.stage}${lastProgress.path ? `; last reported file: ${lastProgress.path}` : ""}`
					: " before reporting progress";
			const timer = setTimeout(() => {
				finish(() => reject(new Error(`codewiki build worker exceeded ${BUILD_TIMEOUT_MS} ms${detail()}`)));
			}, BUILD_TIMEOUT_MS);
			timer.unref();
			worker.on("message", (message: CodewikiBuildWorkerMessage) => {
				if (settled) return;
				if ("progress" in message) {
					lastProgress = message.progress;
					onProgress?.(message.progress);
					return;
				}
				finish(() => {
					if (message.ok) resolve(message.result);
					else {
						const error = new Error(message.error);
						if (message.stack) error.stack = message.stack;
						reject(error);
					}
				});
			});
			worker.once("error", (error) =>
				finish(() => {
					reject(new Error(`codewiki build worker failed${detail()}: ${error.message}`, { cause: error }));
				}),
			);
			worker.once("exit", (code) => {
				finish(() =>
					reject(new Error(`codewiki build worker exited with code ${code}${detail()} before returning a result`)),
				);
			});
		});
	} finally {
		if (onAbort) signal?.removeEventListener("abort", onAbort);
		if (signal?.aborted && !exited) await worker.terminate().catch(() => undefined);
		if (!exited) {
			await Promise.race([
				exit,
				new Promise<void>((resolve) => {
					const grace = setTimeout(resolve, 250);
					grace.unref();
				}),
			]);
		}
		if (!exited) await worker.terminate().catch(() => undefined);
	}
}

function enqueueWorkspace<T>(cwd: string, task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const key = codemapPath(cwd);
	const previous = workspaceTails.get(key) ?? Promise.resolve();
	let entered = false;
	const result = previous
		.catch(() => undefined)
		.then(() => {
			entered = true;
			signal?.throwIfAborted();
			return task();
		});
	const tail = result.then(
		() => undefined,
		() => undefined,
	);
	workspaceTails.set(key, tail);
	void tail.finally(() => {
		if (workspaceTails.get(key) === tail) workspaceTails.delete(key);
	});
	if (!signal) return result;
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			if (!entered) reject(signal.reason);
		};
		signal.addEventListener("abort", abort, { once: true });
		if (signal.aborted) abort();
		void result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

export interface CodewikiCoordinatedResult {
	codewiki: Codewiki;
	worker: CodewikiBuildWorkerResult;
	wrote: boolean;
}

interface CodewikiCoordinateOptions {
	signal?: AbortSignal;
	onProgress?: (progress: CodewikiBuildProgress) => void;
	/** Never create an artifact merely because a background session happened to start. */
	requireExisting?: boolean;
	beforeCommit?: (result: CodewikiBuildWorkerResult, workspace: string) => void | Promise<void>;
	afterCommit?: (result: CodewikiBuildWorkerResult, workspace: string) => void | Promise<void>;
}

/**
 * The only production codewiki commit transaction. The in-process queue gives
 * demand, idle, incremental, and explicit operations one generation order; the
 * file lease extends the same order across PanCode processes. The request is
 * selected after the lease is held and the artifact has been re-read, so an
 * incremental update can never be based on a generation that another writer
 * already replaced.
 */
export function coordinateCodewikiWrite(
	cwd: string,
	select: (
		current: Codewiki | null,
		workspace: string,
	) => CodewikiWriteRequest | null | Promise<CodewikiWriteRequest | null>,
	options: CodewikiCoordinateOptions = {},
): Promise<CodewikiCoordinatedResult | null> {
	const workspace = resolve(cwd);
	options.signal?.throwIfAborted();
	options.onProgress?.({ stage: "queue" });
	return enqueueWorkspace(
		workspace,
		() => {
			// Taking the lease creates the lock's parent, so a project that was never
			// indexed gained an empty `.pancode/` from every successful write: the
			// incremental refresh is contractually a no-op there, and it was
			// materializing state before it could say so (issue #248). The check runs
			// inside the queue, so a writer that built the codewiki ahead of this task
			// has already finished and this one sees it. The recheck under the lock
			// stays, and is what still decides the race.
			if (options.requireExisting && !existsSync(codemapPath(workspace))) return Promise.resolve(null);
			return withStateFileLock(
				codemapPath(workspace),
				async () => {
					if (options.requireExisting && !existsSync(codemapPath(workspace))) return null;
					const current = readCodewiki(workspace);
					options.signal?.throwIfAborted();
					const request = await select(current, workspace);
					if (!request) return null;
					const outcome = await executeInWorker(
						byReference({ ...request, cwd: workspace }, current),
						options.onProgress,
						options.signal,
					);
					// An unchanged outcome omits the artifact; restore the very object the caller handed in.
					const handed =
						request.kind === "build" || request.current === null || "source" in request.current ? null : request.current;
					const codewiki = outcome.codewiki ?? handed ?? current;
					if (!codewiki) throw new Error("codewiki reconciliation returned no artifact");
					const worker: CodewikiBuildWorkerResult = { codewiki, fingerprint: outcome.fingerprint, changed: outcome.changed };
					options.signal?.throwIfAborted();
					await options.beforeCommit?.(worker, workspace);
					options.signal?.throwIfAborted();
					const wrote = worker.changed || !existsSync(codemapPath(workspace));
					if (wrote) writeCodewiki(workspace, worker.codewiki);
					await options.afterCommit?.(worker, workspace);
					return { codewiki: !worker.changed && current ? current : worker.codewiki, worker, wrote };
				},
				{ foreignExpiresMs: CODEWIKI_FOREIGN_LEASE_MS, ...(options.signal ? { signal: options.signal } : {}) },
			);
		},
		options.signal,
	);
}

/** Serialize a non-build artifact transaction such as reset with every writer. */
export function coordinateCodewikiExclusive<T>(
	cwd: string,
	task: (workspace: string) => T | Promise<T>,
	signal?: AbortSignal,
): Promise<T> {
	const workspace = resolve(cwd);
	return enqueueWorkspace(
		workspace,
		() =>
			withStateFileLock(
				codemapPath(workspace),
				() => {
					signal?.throwIfAborted();
					return task(workspace);
				},
				{ foreignExpiresMs: CODEWIKI_FOREIGN_LEASE_MS, ...(signal ? { signal } : {}) },
			),
		signal,
	);
}

const NAV_CACHE_LIMIT = 4;
let navWorker: Worker | null = null;
let navWorkerCallId = 0;
let navWorkerTail: Promise<void> = Promise.resolve();
let navWorkerIdleTimer: NodeJS.Timeout | undefined;
/** Mirrors the worker's LRU workspace slots: true when backed by a disk artifact, false when transient-only. */
const navWorkerDiskBacked = new Map<string, boolean>();

function clearNavWorkerState(worker?: Worker): void {
	if (worker !== undefined && navWorker !== worker) return;
	clearTimeout(navWorkerIdleTimer);
	navWorkerIdleTimer = undefined;
	navWorkerDiskBacked.clear();
	navWorker = null;
}

function resetNavWorker(): void {
	const worker = navWorker;
	clearNavWorkerState();
	if (worker) void worker.terminate().catch(() => undefined);
}

function runInNavWorker(request: NavWorkerRequest): Promise<NavWorkerOutcome> {
	const result = navWorkerTail
		.catch(() => undefined)
		.then(async (): Promise<NavWorkerOutcome> => {
			clearTimeout(navWorkerIdleTimer);
			navWorkerIdleTimer = undefined;
			if (navWorker === null) {
				const created = startBuildWorker({ resident: true });
				// Permanent exit and error listeners so a worker that dies while idle is never reused or unhandled.
				created.once("exit", () => clearNavWorkerState(created));
				created.on("error", () => {
					if (navWorker === created) resetNavWorker();
				});
				navWorker = created;
			}
			const worker = navWorker;
			worker.ref();
			const id = ++navWorkerCallId;
			let timer: NodeJS.Timeout | undefined;
			let onMessage: ((message: NavWorkerResponse) => void) | undefined;
			let onError: ((error: Error) => void) | undefined;
			let onExit: ((code: number) => void) | undefined;
			try {
				const outcome = await new Promise<NavWorkerOutcome>((resolve, reject) => {
					timer = setTimeout(() => {
						resetNavWorker();
						reject(new Error(`codewiki nav worker exceeded ${BUILD_TIMEOUT_MS} ms`));
					}, BUILD_TIMEOUT_MS);
					timer.unref();
					onMessage = (message) => {
						if (message.id !== id) return;
						if (message.ok) resolve(message.result);
						else {
							const error = new Error(message.error);
							if (message.stack) error.stack = message.stack;
							reject(error);
						}
					};
					onError = (error) => {
						resetNavWorker();
						reject(new Error(`codewiki nav worker failed: ${error.message}`, { cause: error }));
					};
					onExit = (code) => {
						reject(new Error(`codewiki nav worker exited with code ${code} before returning a result`));
					};
					worker.on("message", onMessage);
					worker.once("error", onError);
					worker.once("exit", onExit);
					worker.postMessage({ id, request } satisfies NavWorkerCall);
				});
				if (request.kind === "nav") {
					navWorkerDiskBacked.delete(request.cwd);
					navWorkerDiskBacked.set(request.cwd, request.diskIdentity !== null);
					if (navWorkerDiskBacked.size > NAV_CACHE_LIMIT) {
						const oldest = navWorkerDiskBacked.keys().next().value;
						if (oldest !== undefined) navWorkerDiskBacked.delete(oldest);
					}
				} else if (
					(request.kind === "commit-incremental" || request.kind === "commit-ensure") &&
					outcome.commit !== null &&
					outcome.commit !== undefined
				) {
					navWorkerDiskBacked.delete(request.cwd);
					navWorkerDiskBacked.set(request.cwd, true);
					if (navWorkerDiskBacked.size > NAV_CACHE_LIMIT) {
						const oldest = navWorkerDiskBacked.keys().next().value;
						if (oldest !== undefined) navWorkerDiskBacked.delete(oldest);
					}
				}
				return outcome;
			} finally {
				clearTimeout(timer);
				if (onMessage) worker.off("message", onMessage);
				if (onError) worker.off("error", onError);
				if (onExit) worker.off("exit", onExit);
				if (navWorker === worker) {
					worker.unref();
					// Tear down after idle only when every cached workspace has a disk artifact;
					// otherwise keep the unref'd worker so transient workspaces refresh incrementally.
					if ([...navWorkerDiskBacked.values()].every(Boolean)) {
						navWorkerIdleTimer = setTimeout(resetNavWorker, NAV_WORKER_IDLE_MS);
						navWorkerIdleTimer.unref();
					}
				}
			}
		});
	navWorkerTail = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

/**
 * Reconcile a read-only compact NavIndex in the resident build worker without structured-cloning the full Codewiki
 * graph onto the main thread. Keeps the last synced Codewiki per workspace inside the worker so post-edit refreshes
 * remain incremental; when `cached` is provided and the tree is unchanged, returns `cached.navIndex` directly.
 */
export async function reconcileNavIndexCandidate(options: {
	cwd: string;
	language?: Codewiki["language"];
	diskIdentity: string | null;
	cached: { navIndex: NavIndex; artifact: NavWorkerArtifactSummary; fingerprint: Fingerprint } | null;
	previous: Fingerprint | null;
}): Promise<{ navIndex: NavIndex; artifact: NavWorkerArtifactSummary; fingerprint: Fingerprint; changed: boolean }> {
	const outcome = await runInNavWorker({
		kind: "nav",
		cwd: options.cwd,
		...(options.language ? { language: options.language } : {}),
		diskIdentity: options.diskIdentity,
		cachedArtifact: options.cached?.artifact ?? null,
		previous: options.previous,
	});
	if (!outcome.artifact || !outcome.fingerprint)
		throw new Error("codewiki nav reconciliation returned incomplete result");
	const navIndex = outcome.navIndex ? unpackNavIndex(outcome.navIndex) : options.cached?.navIndex;
	if (!navIndex) throw new Error("codewiki nav reconciliation returned no index");
	return { navIndex, artifact: outcome.artifact, fingerprint: outcome.fingerprint, changed: outcome.changed === true };
}

/** Load and pack the bundled PanCode code map off the main thread, transferring one compact buffer back. */
export async function loadPancodeNavIndex(packageRoot: string): Promise<NavIndex> {
	const outcome = await runInNavWorker({ kind: "pancode", packageRoot });
	if (!outcome.navIndex) throw new Error("bundled codewiki load returned no index");
	return unpackNavIndex(outcome.navIndex);
}

type CodewikiWorkerCommitRequest =
	| { kind: "commit-incremental"; paths: string[]; previous: Fingerprint | null }
	| { kind: "commit-ensure"; language?: Codewiki["language"]; previous: Fingerprint | null };

interface CodewikiWorkerCommitOptions {
	signal?: AbortSignal;
	/** Never create an artifact merely because a background session happened to start. */
	requireExisting?: boolean;
	afterCommit?: (result: CodewikiCommitSummary, workspace: string) => void | Promise<void>;
}

/**
 * Commit an incremental or session-start codewiki update inside the resident
 * build worker under the same workspace queue and file lease as
 * `coordinateCodewikiWrite`. Keeps artifact parsing, validation, serialization
 * and disk writes off the main thread and returns only the small commit summary.
 */
export function coordinateCodewikiWorkerCommit(
	cwd: string,
	select: (workspace: string) => CodewikiWorkerCommitRequest | null | Promise<CodewikiWorkerCommitRequest | null>,
	options: CodewikiWorkerCommitOptions = {},
): Promise<CodewikiCommitSummary | null> {
	const workspace = resolve(cwd);
	options.signal?.throwIfAborted();
	return enqueueWorkspace(
		workspace,
		() => {
			if (options.requireExisting && !existsSync(codemapPath(workspace))) return Promise.resolve(null);
			return withStateFileLock(
				codemapPath(workspace),
				async () => {
					if (options.requireExisting && !existsSync(codemapPath(workspace))) return null;
					options.signal?.throwIfAborted();
					const selected = await select(workspace);
					if (!selected) return null;
					const request: NavWorkerRequest =
						selected.kind === "commit-incremental"
							? { kind: "commit-incremental", cwd: workspace, paths: selected.paths, previous: selected.previous }
							: {
									kind: "commit-ensure",
									cwd: workspace,
									...(selected.language ? { language: selected.language } : {}),
									previous: selected.previous,
								};
					const outcome = await runInNavWorker(request);
					options.signal?.throwIfAborted();
					const commit = outcome.commit ?? null;
					if (!commit) return null;
					await options.afterCommit?.(commit, workspace);
					return commit;
				},
				{ foreignExpiresMs: CODEWIKI_FOREIGN_LEASE_MS, ...(options.signal ? { signal: options.signal } : {}) },
			);
		},
		options.signal,
	);
}

/**
 * Settle once every writer queued for the workspace at call time has finished. Unlike `drainCodewikiWrites`, it does
 * not follow writers admitted later, so a reader is never starved by a busy queue.
 */
export async function afterCodewikiWritesAhead(cwd: string): Promise<void> {
	await workspaceTails.get(codemapPath(resolve(cwd)));
}

/** Build a preview candidate in the worker without acquiring a writer lease or touching disk. */
export async function buildCodewikiCandidate(
	cwd: string,
	language: Codewiki["language"],
	onProgress?: (progress: CodewikiBuildProgress) => void,
	signal?: AbortSignal,
): Promise<CodewikiBuildWorkerResult> {
	const outcome = await executeInWorker({ kind: "build", cwd: resolve(cwd), language }, onProgress, signal);
	if (!outcome.codewiki) throw new Error("codewiki build returned no artifact");
	return { codewiki: outcome.codewiki, fingerprint: outcome.fingerprint, changed: outcome.changed };
}

/** Await every writer already admitted for one workspace, including idle refresh. */
export async function drainCodewikiWrites(cwd: string): Promise<void> {
	const workspace = resolve(cwd);
	for (;;) {
		const tail = workspaceTails.get(codemapPath(workspace));
		if (!tail) return;
		await tail;
		if (workspaceTails.get(codemapPath(workspace)) === tail) return;
	}
}

const DEFAULT_WIKI_READ_TIMEOUT_MS = 15_000;
const MIN_WIKI_READ_TIMEOUT_MS = 1;
const MAX_WIKI_READ_TIMEOUT_MS = 60_000;
const MAX_CONCURRENT_WIKI_READS = 2;
const WIKI_READ_WORKER_HEAP_MB = 512;

const inFlightWikiReads = new Map<string, Promise<WikiSnapshot>>();
let activeWikiReads = 0;
const wikiReadWaiters: Array<() => void> = [];

function resolveWikiReadTimeoutMs(raw: number | undefined): number {
	if (raw === undefined || Number.isNaN(raw)) return DEFAULT_WIKI_READ_TIMEOUT_MS;
	if (raw === Number.POSITIVE_INFINITY) return MAX_WIKI_READ_TIMEOUT_MS;
	if (raw <= 0) return MIN_WIKI_READ_TIMEOUT_MS;
	return Math.min(MAX_WIKI_READ_TIMEOUT_MS, Math.max(MIN_WIKI_READ_TIMEOUT_MS, Math.trunc(raw)));
}

/**
 * Nonfatal failure snapshot returned when the read-only worker errors, exits
 * early, or hits its deadline. Marks publication and integrity `"invalid"` and
 * git/completeness unknown so a failed read never certifies absence or freshness.
 */
function buildFailedWikiSnapshot(message: string): WikiSnapshot {
	const git: WikiGitState = {
		state: "unavailable",
		recordedHead: null,
		currentHead: null,
		reason: message,
	};
	const issues: WikiIntegrityIssue[] = [{ code: "read_error", message }];
	const hash = createHash("sha256");
	const feed = (value: string): void => {
		const bytes = Buffer.from(value, "utf8");
		hash.update(`${bytes.byteLength}:`);
		hash.update(bytes);
		hash.update("\0");
	};
	feed("pancode-wiki-snapshot-v1");
	feed("invalid");
	feed("meta:absent");
	feed("inventoryCapped:false");
	feed(`git:${git.state}::`);
	feed("enumComplete:false:recordedComplete:false");
	feed(`issue:read_error::${message}`);
	return {
		identity: hash.digest("hex"),
		publication: "invalid",
		updatedAt: null,
		model: null,
		integrity: {
			state: "invalid",
			contentHashMatches: null,
			recordedContentHash: null,
			computedContentHash: null,
			metaValid: false,
			inventoryCapped: false,
			issues,
		},
		git,
		completeness: {
			state: "unknown",
			pagesPlanned: 0,
			pagesWritten: 0,
			pagesPending: 0,
			pendingPaths: [],
			missingWrittenPaths: [],
			unplannedPaths: [],
		},
		pages: [],
		pagesTruncated: false,
	};
}

function acquireWikiReadSlot(deadlineMs: number): Promise<boolean> {
	if (activeWikiReads < MAX_CONCURRENT_WIKI_READS) {
		activeWikiReads += 1;
		return Promise.resolve(true);
	}
	const remainingMs = deadlineMs - Date.now();
	if (remainingMs <= 0) return Promise.resolve(false);
	return new Promise<boolean>((resolveSlot) => {
		let settled = false;
		const grant = (): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolveSlot(true);
		};
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			const index = wikiReadWaiters.indexOf(grant);
			if (index !== -1) wikiReadWaiters.splice(index, 1);
			resolveSlot(false);
		}, remainingMs);
		timer.unref();
		wikiReadWaiters.push(grant);
	});
}

function releaseWikiReadSlot(): void {
	const next = wikiReadWaiters.shift();
	if (next) {
		next();
		return;
	}
	activeWikiReads = Math.max(0, activeWikiReads - 1);
}

async function runWikiReadWorker(workspace: string, timeoutMs: number, remainingMs: number): Promise<WikiSnapshot> {
	let worker: Worker;
	try {
		worker = startBuildWorker({ wikiRead: { cwd: workspace } }, WIKI_READ_WORKER_HEAP_MB);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return buildFailedWikiSnapshot(`wiki read worker failed to start: ${message}`);
	}
	let exited = false;
	const exit = new Promise<void>((resolveExit) => {
		worker.once("exit", () => {
			exited = true;
			resolveExit();
		});
	});
	let timedOut = false;
	try {
		return await new Promise<WikiSnapshot>((resolveSnapshot) => {
			let settled = false;
			const finish = (snapshot: WikiSnapshot): void => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolveSnapshot(snapshot);
			};
			const timer = setTimeout(() => {
				timedOut = true;
				finish(buildFailedWikiSnapshot(`wiki read worker exceeded ${timeoutMs} ms timeout`));
			}, remainingMs);
			timer.unref();
			worker.once("message", (message: WikiReadWorkerResponse) => {
				if (message.ok) {
					finish(message.snapshot ?? buildFailedWikiSnapshot("wiki read worker returned no snapshot"));
					return;
				}
				finish(buildFailedWikiSnapshot(`wiki read worker failed: ${message.error}`));
			});
			worker.once("messageerror", (error) => {
				finish(buildFailedWikiSnapshot(`wiki read worker message error: ${error.message}`));
			});
			worker.on("error", (error) => {
				finish(buildFailedWikiSnapshot(`wiki read worker failed: ${error.message}`));
			});
			worker.once("exit", (code) => {
				finish(buildFailedWikiSnapshot(`wiki read worker exited with code ${code} before returning a snapshot`));
			});
		});
	} finally {
		if (timedOut && !exited) {
			await worker.terminate().catch(() => undefined);
		} else if (!exited) {
			let grace: NodeJS.Timeout | undefined;
			await Promise.race([
				exit,
				new Promise<void>((resolveGrace) => {
					grace = setTimeout(resolveGrace, 250);
					grace.unref();
				}),
			]);
			clearTimeout(grace);
			if (!exited) await worker.terminate().catch(() => undefined);
		}
	}
}

/**
 * Read a bounded, strictly read-only wiki snapshot in a dedicated short-lived
 * worker thread via the existing build-worker entry, bypassing the resident nav
 * queue and all codewiki write locks. Coalesces concurrent requests for the same
 * resolved workspace, bounds concurrency and timeout, and discards settled state
 * so no persistent cache is retained.
 */
export function readWikiSnapshotInWorker(cwd: string, options?: ReadWikiSnapshotOptions): Promise<WikiSnapshot> {
	const workspace = resolve(cwd);
	const existing = inFlightWikiReads.get(workspace);
	if (existing) return existing;
	const timeoutMs = resolveWikiReadTimeoutMs(options?.timeoutMs);
	const deadlineMs = Date.now() + timeoutMs;
	const run = (async (): Promise<WikiSnapshot> => {
		const acquired = await acquireWikiReadSlot(deadlineMs);
		if (!acquired) {
			return buildFailedWikiSnapshot(`wiki read exceeded ${timeoutMs} ms deadline waiting for a worker slot`);
		}
		try {
			const remainingMs = deadlineMs - Date.now();
			if (remainingMs <= 0) {
				return buildFailedWikiSnapshot(`wiki read exceeded ${timeoutMs} ms deadline`);
			}
			return await runWikiReadWorker(workspace, timeoutMs, remainingMs);
		} finally {
			releaseWikiReadSlot();
		}
	})().finally(() => {
		if (inFlightWikiReads.get(workspace) === run) {
			inFlightWikiReads.delete(workspace);
		}
	});
	inFlightWikiReads.set(workspace, run);
	return run;
}
