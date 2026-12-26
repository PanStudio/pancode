// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import { gunzip } from "node:zlib";
import { leaveLinksUnread } from "../../../core/unread-links.js";
import { buildProjectOrientation } from "../orientation.js";
import { readWikiSnapshotSync } from "../wiki/reader-snapshot.js";
import { codemapPath, codewikiArtifactSummary, parseCodewikiRaw, readCodewiki, writeCodewiki } from "./artifact.js";
import { executeCodewikiBuildOutcome } from "./build-operation.js";
import type {
	CodewikiBuildWorkerData,
	CodewikiBuildWorkerMessage,
	NavWorkerCall,
	NavWorkerOutcome,
	NavWorkerRequest,
	NavWorkerResponse,
	WikiReadWorkerResponse,
} from "./build-worker-protocol.js";
import { packNavIndex } from "./nav-index.js";
import { packageRootResolvedPath } from "./paths.js";
import type { Codewiki } from "./schema.js";

const port = parentPort;
if (!port) throw new Error("codewiki build worker requires a worker_threads parent");
const data = workerData as CodewikiBuildWorkerData;
// A thread has file functions of its own.
leaveLinksUnread(process.cwd());

const NAV_CACHE_LIMIT = 4;
const PANCODE_MAP_PATHS = [join("dist", "assets", "codemap.json.gz"), join("dist", "assets", "codemap.json")];
const gunzipAsync = promisify(gunzip);

async function readPancodeCodewikiText(packageRoot: string): Promise<string> {
	for (const rel of PANCODE_MAP_PATHS) {
		try {
			const buf = await readFile(join(packageRoot, rel));
			return rel.endsWith(".gz") ? (await gunzipAsync(buf)).toString("utf8") : buf.toString("utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	throw new Error(`bundled codemap not found at ${join(packageRoot, PANCODE_MAP_PATHS[0] as string)}`);
}

function errorFields(error: unknown): { ok: false; error: string; stack?: string } {
	const message = error instanceof Error ? error.message : String(error);
	return { ok: false, error: message, ...(error instanceof Error && error.stack ? { stack: error.stack } : {}) };
}

async function codewikiDiskIdentity(cwd: string): Promise<string | null> {
	try {
		const stats = await stat(codemapPath(cwd), { bigint: true });
		if (!stats.isFile()) return null;
		return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.size}`;
	} catch {
		return null;
	}
}

if ("resident" in data) {
	const navCache = new Map<string, { codewiki: Codewiki; diskIdentity: string | null }>();
	const cacheCodewiki = (cwd: string, codewiki: Codewiki, diskIdentity: string | null): void => {
		navCache.delete(cwd);
		navCache.set(cwd, { codewiki, diskIdentity });
		while (navCache.size > NAV_CACHE_LIMIT) {
			const oldest = navCache.keys().next().value;
			if (oldest !== undefined) navCache.delete(oldest);
		}
	};
	const handle = async (request: NavWorkerRequest): Promise<{ result: NavWorkerOutcome; transfer?: [ArrayBuffer] }> => {
		if (request.kind === "pancode") {
			const parsed = parseCodewikiRaw(await readPancodeCodewikiText(request.packageRoot));
			if (!parsed) throw new Error("bundled artifact is not a valid codemap");
			const navIndex = packNavIndex({
				...parsed,
				files: parsed.files.map((file) => ({ ...file, path: packageRootResolvedPath(request.packageRoot, file.path) })),
			});
			return { result: { navIndex }, transfer: [navIndex.buffer] };
		}
		if (request.kind === "commit-incremental" || request.kind === "commit-ensure") {
			const diskIdentity = await codewikiDiskIdentity(request.cwd);
			const cached = navCache.get(request.cwd);
			const base =
				diskIdentity !== null && cached && cached.diskIdentity === diskIdentity
					? cached.codewiki
					: diskIdentity !== null
						? readCodewiki(request.cwd)
						: null;
			if (request.kind === "commit-incremental" && base === null) {
				return { result: { navIndex: null, commit: null } };
			}
			const outcome = await executeCodewikiBuildOutcome(
				request.kind === "commit-incremental"
					? {
							kind: "incremental",
							cwd: request.cwd,
							current: base as Codewiki,
							paths: request.paths,
							previous: request.previous,
						}
					: {
							kind: "ensure",
							cwd: request.cwd,
							...(request.language ? { language: request.language } : {}),
							current: base,
							previous: request.previous,
						},
			);
			const codewiki = outcome.codewiki ?? base;
			if (!codewiki) throw new Error("codewiki reconciliation returned no artifact");
			const wrote = outcome.changed || diskIdentity === null;
			let finalDiskIdentity = diskIdentity;
			if (wrote) {
				writeCodewiki(request.cwd, codewiki);
				finalDiskIdentity = await codewikiDiskIdentity(request.cwd);
			}
			cacheCodewiki(request.cwd, codewiki, finalDiskIdentity);
			return {
				result: {
					navIndex: null,
					commit: {
						changed: outcome.changed,
						wrote,
						fingerprint: outcome.fingerprint,
						codewikiVersion: codewiki.version,
						language: codewiki.language,
						...(outcome.changed || wrote || request.kind === "commit-ensure"
							? { orientation: buildProjectOrientation(request.cwd, codewiki, outcome.fingerprint) }
							: {}),
					},
				},
			};
		}
		if (request.cachedArtifact !== null) {
			const check = await executeCodewikiBuildOutcome({
				kind: "check",
				cwd: request.cwd,
				current: request.cachedArtifact,
				previous: request.previous,
			});
			if (!check.changed) {
				return {
					result: { navIndex: null, artifact: request.cachedArtifact, fingerprint: check.fingerprint, changed: false },
				};
			}
		}
		// Keep the last synced Codewiki per workspace in the worker so post-edit refreshes stay incremental
		// without cloning the full graph onto the main thread.
		const cached = navCache.get(request.cwd);
		const base =
			cached && cached.diskIdentity === request.diskIdentity
				? cached.codewiki
				: request.diskIdentity !== null
					? readCodewiki(request.cwd)
					: null;
		const outcome = await executeCodewikiBuildOutcome({
			kind: "ensure",
			cwd: request.cwd,
			...(request.language ? { language: request.language } : {}),
			current: base,
			previous: request.cachedArtifact !== null ? null : request.previous,
		});
		const codewiki = outcome.codewiki ?? base;
		if (!codewiki) throw new Error("codewiki nav reconciliation returned no artifact");
		cacheCodewiki(request.cwd, codewiki, request.diskIdentity);
		const navIndex = packNavIndex(codewiki);
		return {
			result: {
				navIndex,
				artifact: codewikiArtifactSummary(codewiki),
				fingerprint: outcome.fingerprint,
				changed: outcome.changed,
			},
			transfer: [navIndex.buffer],
		};
	};
	port.on("message", (call: NavWorkerCall) => {
		void handle(call.request).then(
			({ result, transfer }) => port.postMessage({ id: call.id, ok: true, result } satisfies NavWorkerResponse, transfer),
			(error: unknown) => port.postMessage({ id: call.id, ...errorFields(error) } satisfies NavWorkerResponse),
		);
	});
} else if ("wikiRead" in data) {
	try {
		const snapshot = readWikiSnapshotSync(data.wikiRead.cwd);
		port.postMessage({ ok: true, snapshot } satisfies WikiReadWorkerResponse);
	} catch (error: unknown) {
		port.postMessage(errorFields(error) satisfies WikiReadWorkerResponse);
	} finally {
		port.close();
	}
} else {
	let lastProgressAt = 0;
	let lastStage = "";
	executeCodewikiBuildOutcome(data.request, {
		onProgress: (progress) => {
			const now = performance.now();
			if (progress.stage === lastStage && now - lastProgressAt < 150 && progress.current !== progress.total) return;
			lastProgressAt = now;
			lastStage = progress.stage;
			port.postMessage({ progress } satisfies CodewikiBuildWorkerMessage);
		},
	}).then(
		(result) => {
			// Unchanged means the artifact is the one the caller handed in; posting it
			// back would clone the whole index again and hand the caller a copy.
			const posted = result.changed ? result : { ...result, codewiki: null };
			port.postMessage({ ok: true, result: posted } satisfies CodewikiBuildWorkerMessage);
			port.close();
		},
		(error: unknown) => {
			port.postMessage(errorFields(error) satisfies CodewikiBuildWorkerMessage);
			port.close();
		},
	);
}
