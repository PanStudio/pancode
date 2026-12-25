// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { copyGitIndex } from "../../core/git-index-copy.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { type GitCall, runGit, runGitWhenFed, SnapshotUnavailableError, splitNul } from "./git.js";
import type { SnapshotSkip, WorkspaceSnapshotRecord } from "./store.js";

export interface Repository {
	root: string;
	/** The work tree's own Git directory; `commonDir` unless it is a linked worktree. */
	gitDir: string;
	commonDir: string;
	/** The operator's own index, read only to seed the private one. */
	realIndex: string;
}

export interface StagedWorkspace {
	tree: string;
	skipped: SnapshotSkip[];
	/** Every folder that holds an untracked file; one that becomes a nested repository is left out from then on. */
	untrackedDirs: ReadonlySet<string>;
}

export interface StagingContext {
	readonly dir: string;
	readonly indexFile: string;
	readonly privateObjects: string;
	readonly maxUntrackedBytes: number;
	readonly keep: number;
}

/**
 * Automatic preservation runs no repository-configured command: no hooks, no
 * fsmonitor, and no clean, smudge or process filter (the same stance as the
 * dispatch workspace checkpoint). A filtered file is stored and restored as
 * the bytes in the work tree. Read once a minute per repository.
 */
const PLUMBING_CONFIG_TTL_MS = 60_000;
const plumbingConfigCache = new Map<string, { at: number; config: string[] }>();

export async function plumbingConfig(repo: Repository, deadline: number): Promise<string[]> {
	const cached = plumbingConfigCache.get(repo.commonDir);
	const now = performance.now();
	if (cached !== undefined && now - cached.at < PLUMBING_CONFIG_TTL_MS && now >= cached.at) return cached.config;
	const keys = splitNul(
		(
			await runGit(["config", "--null", "--name-only", "--list"], {
				cwd: repo.root,
				deadline,
				allowExit: [1],
			})
		).stdout,
	);
	const config = ["core.hooksPath=/dev/null", "core.fsmonitor=false"];
	for (const key of keys) {
		if (/^filter\..*\.(?:clean|smudge|process|required)$/u.test(key))
			config.push(`${key}=${key.endsWith(".required") ? "false" : ""}`);
	}
	plumbingConfigCache.set(repo.commonDir, { at: now, config });
	return config;
}

/**
 * Whether a file can be created in `dir`. Asked of the filesystem by trying,
 * since a read-only bind mount and Landlock both refuse the write itself
 * while `access(2)` may still answer yes.
 */
function canCreateIn(dir: string): boolean {
	const probe = path.join(dir, `.pancode-probe-${process.pid}-${randomBytes(6).toString("hex")}`);
	try {
		closeSync(openSync(probe, "wx"));
	} catch {
		return false;
	}
	try {
		unlinkSync(probe);
	} catch {
		// Left behind only if the directory changed under us; Git ignores it.
	}
	return true;
}

/**
 * A call that reads or writes snapshot objects. Once this session holds a
 * private object directory every such call uses it, with the repository's
 * objects as an alternate, so earlier snapshots in the repository stay readable.
 */
export function objectsCall(privateObjects: string, repo: Repository, call: GitCall): GitCall {
	return existsSync(privateObjects)
		? {
				...call,
				env: {
					...call.env,
					GIT_OBJECT_DIRECTORY: privateObjects,
					GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repo.commonDir, "objects"),
				},
			}
		: call;
}

/**
 * Retention for the private object store, which no `git gc` reaches. Each
 * private snapshot adds a pack and loose objects, so once the store holds more
 * packs than the session keeps snapshots it is rewritten as one pack of what
 * the retained private snapshots reach, and everything else is deleted. Runs
 * under the session lock right after a commit of the private index's tree,
 * so every object the index names is in the new pack.
 */
export async function compactPrivateObjects(
	ctx: StagingContext,
	repo: Repository,
	retained: ReadonlyArray<WorkspaceSnapshotRecord>,
	deadline: number,
): Promise<void> {
	const packDir = path.join(ctx.privateObjects, "pack");
	const packs = readdirSync(packDir).filter((name) => /^pack-[0-9a-f]+\.pack$/u.test(name));
	if (packs.length <= ctx.keep) return;
	const commits = [...new Set(retained.filter((record) => record.ref === undefined).map((record) => record.commit))];
	if (commits.length === 0) return;
	const written = (
		await runGit(
			["pack-objects", "-q", "--revs", path.join(packDir, "pack")],
			objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, input: `${commits.join("\n")}\n` }),
		)
	).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/u.test(written)) throw new SnapshotUnavailableError("git pack-objects returned no pack");
	for (const name of readdirSync(packDir)) {
		if (/^pack-[0-9a-f]+\.[a-z]+$/u.test(name) && !name.startsWith(`pack-${written}.`))
			rmSync(path.join(packDir, name), { force: true });
	}
	for (const name of readdirSync(ctx.privateObjects)) {
		if (/^[0-9a-f]{2}$/u.test(name)) rmSync(path.join(ctx.privateObjects, name), { recursive: true, force: true });
	}
}

async function seedFromHead(ctx: StagingContext, repo: Repository, deadline: number): Promise<"head" | "empty"> {
	rmSync(ctx.indexFile, { force: true });
	const head = await runGit(["rev-parse", "--verify", "-q", "HEAD^{tree}"], {
		cwd: repo.root,
		deadline,
		allowExit: [1, 128],
	});
	const tree = head.stdout.trim();
	if (head.exitCode !== 0 || tree.length === 0) return "empty";
	await runGit(
		["read-tree", tree],
		objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, indexFile: ctx.indexFile }),
	);
	return "head";
}

/**
 * Copy the operator's index so the first snapshot inherits its stat cache instead of rehashing every file,
 * keeping its racily clean entries racy so a same-size edit in the index's second is still captured.
 */
async function seedIndex(ctx: StagingContext, repo: Repository, deadline: number): Promise<"copy" | "head" | "empty"> {
	try {
		copyGitIndex(repo.realIndex, ctx.indexFile);
		return "copy";
	} catch {
		// No index yet (a fresh repository): fall back to HEAD's tree.
	}
	return seedFromHead(ctx, repo, deadline);
}

const ADD_ARGS = ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"];

/** What `git add` reads: everything but the skipped paths. */
const addSpecs = (skipped: ReadonlyArray<SnapshotSkip>): string =>
	`${[".", ...skipped.map((skip) => `:(exclude,literal)${skip.path}`)].join("\0")}\0`;

/** Whether a path is still left out of a snapshot for the reason, and at the size, it was. */
function stillSkipped(root: string, skip: SnapshotSkip): boolean {
	const file = path.join(root, skip.path);
	if (skip.why === "nested-repository") return existsSync(path.join(file, ".git"));
	const stat = lstatSync(file, { throwIfNoEntry: false });
	return stat?.isFile() === true && stat.size === skip.bytes;
}

/** One line that changes whenever something writes or replaces one of `files`. */
function stampFiles(files: ReadonlyArray<string>): string {
	return files
		.map((file) => {
			try {
				const { ino, size, mtimeNs, ctimeNs } = lstatSync(file, { bigint: true });
				return [ino, size, mtimeNs, ctimeNs].join(" ");
			} catch {
				return "absent";
			}
		})
		.join("\n");
}

/** Changes with HEAD, its branch, the stash, however Git stores refs, and the operator's index. */
export function repositoryStamp({ gitDir, commonDir, realIndex }: Repository): string {
	let branch = "HEAD";
	try {
		branch = /^ref: (\S+)/u.exec(readFileSync(path.join(gitDir, "HEAD"), "utf8"))?.[1] ?? branch;
	} catch {
		// Unreadable now; its stamp says so.
	}
	const names = ["HEAD", branch, "packed-refs", "refs/stash", "logs/refs/stash", "reftable/tables.list"];
	return stampFiles([realIndex, ...[gitDir, commonDir].flatMap((dir) => names.map((name) => path.join(dir, name)))]);
}

/**
 * Starts what tells later, without starting a process then, whether staging the work tree again would give the tree
 * just staged. The Git it leaves waiting reads the index and the work tree only once it has its pathspec, and it
 * holds the private index's lock until it is asked.
 */
export async function watchStaged(
	ctx: StagingContext,
	repo: Repository,
	{ skipped, untrackedDirs }: StagedWorkspace,
	deadline: number,
): Promise<() => Promise<boolean>> {
	const index = stampFiles([ctx.indexFile]);
	const differences = runGitWhenFed(
		["add", "--dry-run", ...ADD_ARGS.slice(1)],
		objectsCall(ctx.privateObjects, repo, {
			cwd: repo.root,
			deadline,
			indexFile: ctx.indexFile,
			config: await plumbingConfig(repo, deadline),
		}),
	);
	return async () => {
		const differs = await differences(addSpecs(skipped)).then(
			(result) => result.stdout.length > 0,
			() => true,
		);
		return (
			!differs &&
			stampFiles([ctx.indexFile]) === index &&
			skipped.every((skip) => stillSkipped(repo.root, skip)) &&
			![...untrackedDirs].some((dir) => existsSync(path.join(repo.root, dir, ".git")))
		);
	};
}

/**
 * Bring the private index level with the work tree and write its tree. The
 * untracked listing reads the operator's index, so "untracked" means what
 * the operator sees as untracked; `.gitignore` is respected by both Git
 * passes. Oversized untracked files and nested repositories are excluded
 * before Git reads them, then dropped from the private index in case an
 * earlier snapshot carried them.
 */
export async function stageWorkspace(
	ctx: StagingContext,
	repo: Repository,
	deadline: number,
): Promise<StagedWorkspace> {
	makeDirectorySync(ctx.dir);
	// Every staging decides where objects go, so a preview in a read-only
	// repository works before any snapshot has switched the session over.
	if (
		!existsSync(ctx.privateObjects) &&
		!(canCreateIn(path.join(repo.commonDir, "objects")) && canCreateIn(path.join(repo.commonDir, "refs")))
	)
		makeDirectorySync(ctx.privateObjects);
	// Only this session writes its private index, under the session lock, so
	// a lock file is what a killed Git left behind.
	rmSync(`${ctx.indexFile}.lock`, { force: true });
	const seed = existsSync(ctx.indexFile) ? "existing" : await seedIndex(ctx, repo, deadline);
	const config = await plumbingConfig(repo, deadline);
	const others = splitNul(
		(await runGit(["ls-files", "-z", "--others", "--exclude-standard"], { cwd: repo.root, deadline, config })).stdout,
	);
	const skipped: SnapshotSkip[] = [];
	const untrackedDirs = new Set<string>();
	for (const rel of others) {
		if (rel.endsWith("/")) {
			skipped.push({ path: rel.slice(0, -1), why: "nested-repository" });
			continue;
		}
		for (let dir = path.dirname(rel); dir !== "." && !untrackedDirs.has(dir); dir = path.dirname(dir))
			untrackedDirs.add(dir);
		try {
			const stat = lstatSync(path.join(repo.root, rel));
			if (stat.isFile() && stat.size > ctx.maxUntrackedBytes)
				skipped.push({ path: rel, why: "too-large", bytes: stat.size });
		} catch {
			// Deleted since the listing; `git add -A` sees the same absence.
		}
	}
	const add = () =>
		runGit(
			ADD_ARGS,
			objectsCall(ctx.privateObjects, repo, {
				cwd: repo.root,
				deadline,
				indexFile: ctx.indexFile,
				config,
				input: addSpecs(skipped),
			}),
		);
	try {
		await add();
	} catch (error) {
		// A copied index Git cannot use here (a split index, an extension this
		// Git does not know) is replaced by HEAD's tree and tried once more.
		if (seed !== "copy") throw error;
		await seedFromHead(ctx, repo, deadline);
		await add();
	}
	if (skipped.length > 0) {
		await runGit(
			["rm", "--cached", "-f", "-r", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"],
			objectsCall(ctx.privateObjects, repo, {
				cwd: repo.root,
				deadline,
				indexFile: ctx.indexFile,
				config,
				input: `${skipped.map((skip) => `:(literal)${skip.path}`).join("\0")}\0`,
			}),
		);
	}
	const tree = (
		await runGit(
			["write-tree"],
			objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, indexFile: ctx.indexFile }),
		)
	).stdout.trim();
	if (!/^[0-9a-f]{40,64}$/u.test(tree)) throw new SnapshotUnavailableError("git write-tree returned no tree");
	return { tree, skipped, untrackedDirs };
}
