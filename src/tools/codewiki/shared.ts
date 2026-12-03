// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { codemapPath } from "../../domains/context/codewiki/artifact.js";
import type { NavWorkerArtifactSummary } from "../../domains/context/codewiki/build-worker-protocol.js";
import {
	afterCodewikiWritesAhead,
	loadPancodeNavIndex,
	reconcileNavIndexCandidate,
} from "../../domains/context/codewiki/coordinator.js";
import type { NavIndex } from "../../domains/context/codewiki/nav-index.js";
import type { Fingerprint } from "../../domains/context/fingerprint.js";
import { readPancodeState } from "../../domains/context/state.js";

const CODEWIKI_ARTIFACT_CACHE_LIMIT = 4;

async function codewikiArtifactIdentity(cwd: string): Promise<string | null> {
	try {
		const stats = await stat(codemapPath(cwd), { bigint: true });
		if (!stats.isFile()) return null;
		return `${stats.dev}:${stats.ino}:${stats.mtimeNs}:${stats.size}`;
	} catch {
		return null;
	}
}

function codewikiUnavailable(err: unknown): { ok: false; message: string } {
	const msg = err instanceof Error ? err.message : String(err);
	return { ok: false, message: `codemap unavailable. run /context refresh to rebuild it. ${msg}` };
}

const transientNavIndices = new Map<
	string,
	{
		navIndex: NavIndex;
		artifact: NavWorkerArtifactSummary;
		fingerprint: Fingerprint;
		diskIdentity: string | null;
	}
>();

type NavIndexToolLoad = { ok: true; navIndex: NavIndex; fingerprint: Fingerprint } | { ok: false; message: string };

/** One reconciliation per workspace at a time; every concurrent caller awaits it. Settled loads leave the map. */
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
		// Take the inputs after writers queued ahead commit, or the snapshot predates them and is cached under the
		// artifact identity they replaced.
		await afterCodewikiWritesAhead(workspace);
		const diskIdentity = await codewikiArtifactIdentity(workspace);
		const cached = transientNavIndices.get(workspace);
		const sameDisk = cached !== undefined && cached.diskIdentity === diskIdentity;
		const state = readPancodeState(workspace);
		const result = await reconcileNavIndexCandidate({
			cwd: workspace,
			diskIdentity,
			cached: sameDisk ? cached : null,
			previous: sameDisk ? cached.fingerprint : (state?.fingerprint ?? null),
			...(state?.projectType ? { language: state.projectType } : {}),
		});
		transientNavIndices.delete(workspace);
		transientNavIndices.set(workspace, {
			navIndex: result.navIndex,
			artifact: result.artifact,
			fingerprint: result.fingerprint,
			diskIdentity,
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

export { loadPancodeNavIndex };

export function renderJson(value: unknown): string {
	return JSON.stringify(value);
}
