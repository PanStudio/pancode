// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { parentPort, workerData } from "node:worker_threads";
import { gunzip } from "node:zlib";
import { codewikiNeedsBackfill, parseCodewikiRaw, readCodewiki } from "./artifact.js";
import { executeCodewikiBuildOutcome } from "./build-operation.js";
import type {
	CodewikiBuildWorkerData,
	CodewikiBuildWorkerMessage,
	NavWorkerCall,
	NavWorkerOutcome,
	NavWorkerRequest,
	NavWorkerResponse,
} from "./build-worker-protocol.js";
import { packNavIndex } from "./nav-index.js";
import { packageRootResolvedPath } from "./paths.js";
import type { Codewiki } from "./schema.js";

const port = parentPort;
if (!port) throw new Error("codewiki build worker requires a worker_threads parent");
const data = workerData as CodewikiBuildWorkerData;

const NAV_CACHE_LIMIT = 4;
const PANCODE_MAP_PATHS = [
	join("dist", "assets", "codemap.json.gz"),
	join("dist", "assets", "codemap.json"),
	join("dist", "assets", "codewiki.json"),
];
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
	return readFile(join(packageRoot, PANCODE_MAP_PATHS[0] as string), "utf8");
}

function errorFields(error: unknown): { ok: false; error: string; stack?: string } {
	const message = error instanceof Error ? error.message : String(error);
	return { ok: false, error: message, ...(error instanceof Error && error.stack ? { stack: error.stack } : {}) };
}

if ("resident" in data) {
	const navCache = new Map<string, { codewiki: Codewiki; diskIdentity: string | null }>();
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
		navCache.delete(request.cwd);
		navCache.set(request.cwd, { codewiki, diskIdentity: request.diskIdentity });
		while (navCache.size > NAV_CACHE_LIMIT) {
			const oldest = navCache.keys().next().value;
			if (oldest !== undefined) navCache.delete(oldest);
		}
		const navIndex = packNavIndex(codewiki);
		const artifact = {
			needsBackfill: codewikiNeedsBackfill(codewiki),
			loc: codewiki.files.reduce((sum, file) => (file.lang === "config" ? sum : sum + file.loc), 0),
		};
		return {
			result: { navIndex, artifact, fingerprint: outcome.fingerprint, changed: outcome.changed },
			transfer: [navIndex.buffer],
		};
	};
	port.on("message", (call: NavWorkerCall) => {
		void handle(call.request).then(
			({ result, transfer }) => port.postMessage({ id: call.id, ok: true, result } satisfies NavWorkerResponse, transfer),
			(error: unknown) => port.postMessage({ id: call.id, ...errorFields(error) } satisfies NavWorkerResponse),
		);
	});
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
