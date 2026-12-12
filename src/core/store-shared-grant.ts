// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A store grant sent to a worker on another host. The dispatcher names the
 * project by its `store.projectId` key, each root by the id in its `root.json`
 * and each granted tag by its directory relative to that root; mount paths may
 * differ between hosts, so the ids decide. The grant also names the
 * dispatcher's backend kind, whose lock rule both hosts must follow. A shared
 * folder's grant names each tag's staging directory and the project's
 * incarnation in the folder's log, so a project adopted or rebound since the
 * dispatch is not the one granted. The receiving worker checks every name
 * against its own configuration before it starts and refuses on the first
 * mismatch, so a worker whose store is not the dispatcher's writes nothing.
 */
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import {
	createSharedStoreBackend,
	ensureStoreRootId,
	readStoreRootId,
	recordsTag,
	type StoreRootSpec,
} from "@pancode/store";
import type { StoreBackendSetting } from "./defaults.js";
import { relativePathEscapes } from "./path-containment.js";
import {
	storeBackendKind,
	storeProjectIdFor,
	storeProjectKeyFor,
	storeProjectRoot,
	storeRootSpecs,
	storeTagDir,
} from "./store-paths.js";
import { pancodeCachePath } from "./xdg.js";

export interface SharedStoreGrant {
	/** local takes over only a lock whose holder died on its own host; shared takes over a lease left unrenewed. */
	backend: StoreBackendSetting;
	projectId: string;
	/** The project's incarnation in a shared folder's log; absent for local. */
	incarnation?: string;
	projectKey: string;
	roots: ReadonlyArray<{ id: string; name: string }>;
	/** `path` is the tag's directory relative to the root whose id is `rootId`. */
	tags: ReadonlyArray<{ tag: string; rootId: string; path: string }>;
}

function isUnder(root: string, target: string): boolean {
	const relative = path.relative(root, target);
	return relative !== "" && !relativePathEscapes(relative);
}

/** The configured root a tag directory lies under, the deepest when roots nest. */
function rootOf(roots: ReadonlyArray<StoreRootSpec>, dir: string): StoreRootSpec | undefined {
	return roots.filter((root) => isUnder(root.path, dir)).sort((a, b) => b.path.length - a.path.length)[0];
}

/**
 * The dispatcher's half: the grant's shared names for `tags` and the roots
 * they live on, the primary first. `sharedFsOf` answers the backend's facts
 * for a root; a root known to be local to this host is refused by name. Each
 * root's `root.json` is created here when it is absent.
 */
export async function prepareSharedStoreGrant(
	cwd: string,
	tags: ReadonlyArray<string>,
	sharedFsOf: (root: StoreRootSpec) => boolean | "unverified",
	hostId: string,
): Promise<SharedStoreGrant> {
	const projectRoot = storeProjectRoot(cwd);
	const projectId = storeProjectIdFor(projectRoot);
	if (projectId === undefined)
		throw new Error(
			`dispatch: admission denied: host '${hostId}' reaches this project's store only when the project's tracked .pancode/settings.yaml sets store.projectId`,
		);
	const shared = storeBackendKind() === "shared";
	const incarnation = shared ? await sharedProjectIncarnation(cwd) : null;
	if (shared && incarnation === null)
		throw new Error(
			`dispatch: admission denied: this project has nothing in the shared folder's log yet, so host '${hostId}' cannot be granted tags ${JSON.stringify(tags)}; create them first`,
		);
	const roots = storeRootSpecs();
	const primary = roots[0] as StoreRootSpec;
	const placed: Array<{ tag: string; root: StoreRootSpec; dir: string }> = [];
	for (const tag of tags) {
		// A shared folder keeps records in its log: the tag's staging directory is all a grant names.
		for (const name of shared ? [tag] : [tag, recordsTag(tag)]) {
			const dir = storeTagDir(cwd, name);
			const root = rootOf(roots, dir) ?? primary;
			placed.push({ tag: name, root, dir });
		}
	}
	const used = [primary, ...roots.filter((root) => root !== primary && placed.some((entry) => entry.root === root))];
	const ids = new Map<StoreRootSpec, string>();
	for (const root of used) {
		if (sharedFsOf(root) === false)
			throw new Error(
				`dispatch: admission denied: store root '${root.name}' (${root.path}) is on a file system local to this host, so host '${hostId}' cannot reach it; place the granted tags on a shared root or run this task on the local host`,
			);
		if ((shared || root !== primary) && statSync(root.path, { throwIfNoEntry: false })?.isDirectory() !== true)
			throw new Error(
				`dispatch: admission denied: store root '${root.name}' (${root.path}) is missing or not a directory; mount it before granting tags to host '${hostId}'`,
			);
		ids.set(root, await ensureStoreRootId(root.path));
	}
	return {
		backend: storeBackendKind(),
		projectId,
		...(shared ? { incarnation: incarnation as string } : {}),
		projectKey: storeProjectKeyFor(projectRoot),
		roots: used.map((root) => ({ id: ids.get(root) as string, name: root.name })),
		tags: placed.map((entry) => ({
			tag: entry.tag,
			rootId: ids.get(entry.root) as string,
			path: path.relative(entry.root.path, entry.dir),
		})),
	};
}

/** The project's incarnation in this host's shared folder's log, or null before anything was stored for it. */
async function sharedProjectIncarnation(cwd: string): Promise<string | null> {
	const projectRoot = storeProjectRoot(cwd);
	const projectId = storeProjectIdFor(projectRoot);
	const backend = createSharedStoreBackend({
		root: (storeRootSpecs()[0] as StoreRootSpec).path,
		cacheDir: pancodeCachePath(),
		projectKey: storeProjectKeyFor(projectRoot),
		...(projectId !== undefined ? { projectId } : {}),
		projectRoot,
	});
	return backend.log.projectIncarnation();
}

function physical(target: string): string {
	try {
		return realpathSync(target);
	} catch {
		// A directory not made yet compares by its resolved name.
		return path.resolve(target);
	}
}

/**
 * The receiving worker's half. Answers this host's absolute tag directories
 * when every name matches, or throws one refusal naming what differed.
 */
export async function verifySharedStoreGrant(cwd: string, grant: SharedStoreGrant): Promise<string[]> {
	const backend = storeBackendKind();
	if (backend !== grant.backend)
		throw new Error(
			`store grant refused: backend: this host's store.backend is ${backend}, the dispatcher's is ${grant.backend}; hosts writing one store follow one lock rule, so both set store.backend ${grant.backend}`,
		);
	const projectRoot = storeProjectRoot(cwd);
	const projectKey = storeProjectKeyFor(projectRoot);
	if (projectKey !== grant.projectKey) {
		const local = storeProjectIdFor(projectRoot);
		throw new Error(
			`store grant refused: project id: this host's checkout ${projectRoot} keys the store ${projectKey} (${
				local === undefined ? "no store.projectId" : `store.projectId ${local}`
			}), the dispatcher's is ${grant.projectKey} (store.projectId ${grant.projectId})`,
		);
	}
	const roots = storeRootSpecs();
	const byId = new Map<string, StoreRootSpec>();
	for (const { id, name } of grant.roots) {
		const matches: StoreRootSpec[] = [];
		for (const root of roots) {
			let rootId: string | null;
			try {
				rootId = await readStoreRootId(root.path);
			} catch {
				// A root whose root.json cannot be read is not the root this grant names.
				rootId = null;
			}
			if (rootId === id) matches.push(root);
		}
		if (matches.length !== 1)
			throw new Error(
				`store grant refused: root ${name} id ${id} not found on this host${matches.length > 1 ? ` (${matches.length} roots carry it)` : ""}`,
			);
		byId.set(id, matches[0] as StoreRootSpec);
	}
	if (backend === "shared") {
		const own = await sharedProjectIncarnation(cwd);
		if (own !== grant.incarnation)
			throw new Error(
				`store grant refused: project incarnation: the shared folder's log has ${own ?? "no binding"} for project ${projectKey}, the dispatcher granted ${grant.incarnation ?? "none"}; the project was adopted or rebound since the dispatch`,
			);
	}
	const dirs: string[] = [];
	for (const { tag, rootId, path: relative } of grant.tags) {
		const root = byId.get(rootId);
		const named = root === undefined ? null : path.resolve(root.path, relative);
		const own = storeTagDir(cwd, tag);
		if (root === undefined || named === null || !isUnder(root.path, named) || physical(named) !== physical(own))
			throw new Error(
				`store grant refused: tag ${tag} resolves elsewhere: the grant names ${named ?? `root id ${rootId}`}, this host's store has ${own}`,
			);
		dirs.push(`${own}/`);
	}
	return dirs;
}
