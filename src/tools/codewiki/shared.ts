// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { codemapPath, readCodewiki } from "../../domains/context/codewiki/artifact.js";
import type { CodewikiArtifactRef } from "../../domains/context/codewiki/build-worker-protocol.js";
import {
	afterCodewikiWritesAhead,
	reconcileCodewikiCandidate,
	reconcileNavIndexCandidate,
} from "../../domains/context/codewiki/coordinator.js";
import type { NavIndex } from "../../domains/context/codewiki/nav-index.js";
import type { Codewiki } from "../../domains/context/codewiki/schema.js";
import { readPancodeState } from "../../domains/context/state.js";

const CODEWIKI_ARTIFACT_CACHE_LIMIT = 4;

interface CodewikiArtifactIdentity {
	dev: bigint;
	ino: bigint;
	mtimeNs: bigint;
	size: bigint;
}

interface CodewikiArtifactCacheEntry {
	identity: CodewikiArtifactIdentity;
	codewiki: Codewiki;
}

const transientCodewikis = new Map<
	string,
	{
		codewiki: Codewiki;
		fingerprint: import("../../domains/context/fingerprint.js").Fingerprint;
		identity: CodewikiArtifactIdentity | null;
	}
>();

const codewikiArtifactCache = new Map<string, CodewikiArtifactCacheEntry>();

type CodewikiToolLoad =
	| { ok: true; codewiki: Codewiki; fingerprint: import("../../domains/context/fingerprint.js").Fingerprint }
	| { ok: false; message: string };

/** One reconciliation per workspace at a time; every concurrent caller awaits it. Settled loads leave the map. */
const inflightCodewikis = new Map<string, Promise<CodewikiToolLoad>>();

async function codewikiArtifactIdentity(cwd: string): Promise<CodewikiArtifactIdentity | null> {
	try {
		const stats = await stat(codemapPath(cwd), { bigint: true });
		if (!stats.isFile()) return null;
		return { dev: stats.dev, ino: stats.ino, mtimeNs: stats.mtimeNs, size: stats.size };
	} catch {
		return null;
	}
}

function sameArtifactIdentity(a: CodewikiArtifactIdentity, b: CodewikiArtifactIdentity): boolean {
	return a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs && a.size === b.size;
}

function rememberCodewikiArtifact(cwd: string, identity: CodewikiArtifactIdentity, codewiki: Codewiki): void {
	const key = codemapPath(cwd);
	codewikiArtifactCache.delete(key);
	codewikiArtifactCache.set(key, { identity, codewiki });
	while (codewikiArtifactCache.size > CODEWIKI_ARTIFACT_CACHE_LIMIT) {
		const oldest = codewikiArtifactCache.keys().next().value;
		if (oldest === undefined) break;
		codewikiArtifactCache.delete(oldest);
	}
}

async function readCodewikiForTool(cwd: string): Promise<Codewiki | null> {
	const key = codemapPath(cwd);
	const identity = await codewikiArtifactIdentity(cwd);
	if (!identity) {
		codewikiArtifactCache.delete(key);
		return null;
	}
	const cached = codewikiArtifactCache.get(key);
	if (cached && sameArtifactIdentity(cached.identity, identity)) {
		rememberCodewikiArtifact(cwd, identity, cached.codewiki);
		return cached.codewiki;
	}
	const codewiki = readCodewiki(cwd);
	if (!codewiki) {
		codewikiArtifactCache.delete(key);
		return null;
	}
	rememberCodewikiArtifact(cwd, identity, codewiki);
	return codewiki;
}

/**
 * The current code map for a tool call, reconciled with the working tree in
 * memory. Nothing is written: the result is held per workspace, keyed to the
 * artifact on disk, so the next call checks freshness from it instead of
 * reindexing. Concurrent calls for one workspace share a single reconciliation
 * (each one is a worker with its own 1 GiB heap), and a failed load is not
 * kept, so the next call retries.
 */
export function loadCodewikiForTool(cwd: string = process.cwd()): Promise<CodewikiToolLoad> {
	let workspace: string;
	try {
		workspace = resolve(cwd);
	} catch (err) {
		return Promise.resolve(codewikiUnavailable(err));
	}
	const pending = inflightCodewikis.get(workspace);
	if (pending) return pending;
	const load = reconcileCodewikiForTool(workspace).finally(() => {
		if (inflightCodewikis.get(workspace) === load) inflightCodewikis.delete(workspace);
	});
	inflightCodewikis.set(workspace, load);
	return load;
}

function codewikiUnavailable(err: unknown): { ok: false; message: string } {
	const msg = err instanceof Error ? err.message : String(err);
	return { ok: false, message: `codemap unavailable. run /context refresh to rebuild it. ${msg}` };
}

async function reconcileCodewikiForTool(workspace: string): Promise<CodewikiToolLoad> {
	try {
		// Take the inputs after writers queued ahead commit, or the snapshot predates them and is cached under the
		// artifact identity they replaced.
		await afterCodewikiWritesAhead(workspace);
		const identity = await codewikiArtifactIdentity(workspace);
		const cached = transientCodewikis.get(workspace);
		const sameDisk =
			cached &&
			(identity === null
				? cached.identity === null
				: cached.identity !== null && sameArtifactIdentity(identity, cached.identity));
		const state = readPancodeState(workspace);
		const current = sameDisk ? cached.codewiki : await readCodewikiForTool(workspace);
		const language = state?.projectType ?? current?.language;
		const result = await reconcileCodewikiCandidate({
			kind: "ensure",
			cwd: workspace,
			current,
			previous: sameDisk ? cached.fingerprint : (state?.fingerprint ?? null),
			...(language ? { language } : {}),
		});
		transientCodewikis.delete(workspace);
		transientCodewikis.set(workspace, { codewiki: result.codewiki, fingerprint: result.fingerprint, identity });
		while (transientCodewikis.size > CODEWIKI_ARTIFACT_CACHE_LIMIT) {
			const oldest = transientCodewikis.keys().next().value;
			if (oldest !== undefined) transientCodewikis.delete(oldest);
		}
		return { ok: true, codewiki: result.codewiki, fingerprint: result.fingerprint };
	} catch (err) {
		return codewikiUnavailable(err);
	}
}

const transientNavIndices = new Map<
	string,
	{
		navIndex: NavIndex;
		artifact: Pick<CodewikiArtifactRef, "needsBackfill" | "loc">;
		fingerprint: import("../../domains/context/fingerprint.js").Fingerprint;
		identity: CodewikiArtifactIdentity | null;
	}
>();

type NavIndexToolLoad =
	| { ok: true; navIndex: NavIndex; fingerprint: import("../../domains/context/fingerprint.js").Fingerprint }
	| { ok: false; message: string };

const inflightNavIndices = new Map<string, Promise<NavIndexToolLoad>>();

/** Load a compact NavIndex built in the worker thread, keeping the main thread free of full-graph cloning and sorting. */
export function loadNavIndexForTool(cwd: string = process.cwd()): Promise<NavIndexToolLoad> {
	let workspace: string;
	try {
		workspace = resolve(cwd);
	} catch (err) {
		return Promise.resolve(codewikiUnavailable(err));
	}
	const pending = inflightNavIndices.get(workspace);
	if (pending) return pending;
	const load = reconcileNavIndexForTool(workspace).finally(() => {
		if (inflightNavIndices.get(workspace) === load) inflightNavIndices.delete(workspace);
	});
	inflightNavIndices.set(workspace, load);
	return load;
}

async function reconcileNavIndexForTool(workspace: string): Promise<NavIndexToolLoad> {
	try {
		await afterCodewikiWritesAhead(workspace);
		const identity = await codewikiArtifactIdentity(workspace);
		const cached = transientNavIndices.get(workspace);
		const sameDisk =
			cached !== undefined &&
			(identity === null
				? cached.identity === null
				: cached.identity !== null && sameArtifactIdentity(identity, cached.identity));
		const state = readPancodeState(workspace);
		const result = await reconcileNavIndexCandidate({
			cwd: workspace,
			hasDiskArtifact: identity !== null,
			cached: sameDisk ? cached : null,
			previous: sameDisk ? cached.fingerprint : (state?.fingerprint ?? null),
			...(state?.projectType ? { language: state.projectType } : {}),
		});
		transientNavIndices.delete(workspace);
		transientNavIndices.set(workspace, {
			navIndex: result.navIndex,
			artifact: result.artifact,
			fingerprint: result.fingerprint,
			identity,
		});
		while (transientNavIndices.size > CODEWIKI_ARTIFACT_CACHE_LIMIT) {
			const oldest = transientNavIndices.keys().next().value;
			if (oldest !== undefined) transientNavIndices.delete(oldest);
		}
		return { ok: true, navIndex: result.navIndex, fingerprint: result.fingerprint };
	} catch (err) {
		return codewikiUnavailable(err);
	}
}

export function renderJson(value: unknown): string {
	return JSON.stringify(value);
}
