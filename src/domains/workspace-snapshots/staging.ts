// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { copyGitIndex } from "../../core/git-index-copy.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { type GitCall, runGit, SnapshotUnavailableError, splitNul } from "./git.js";
import type { SnapshotSkip, WorkspaceSnapshotRecord } from "./store.js";

export interface Repository {
	root: string;
	commonDir: string;
	/** The operator's own index, read only to seed the private one. */
	realIndex: string;
}

export interface StagedWorkspace {
	tree: string;
	skipped: SnapshotSkip[];
	/** The untracked paths Git listed, from which `skipped` was chosen. */
	untracked: ReadonlyArray<string>;
	/** `performance.now()` before the first file was read. */
	at: number;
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

/** Brings `ctx.indexFile` level with the work tree but for the skipped paths, and answers what Git printed. */
async function addAll(
	ctx: StagingContext,
	repo: Repository,
	skipped: ReadonlyArray<SnapshotSkip>,
	deadline: number,
	flags: ReadonlyArray<string> = [],
): Promise<string> {
	const specs = [".", ...skipped.map((skip) => `:(exclude,literal)${skip.path}`)].join("\0");
	const { stdout } = await runGit(
		["add", "-A", ...flags, "--pathspec-from-file=-", "--pathspec-file-nul"],
		objectsCall(ctx.privateObjects, repo, {
			cwd: repo.root,
			deadline,
			indexFile: ctx.indexFile,
			config: await plumbingConfig(repo, deadline),
			input: `${specs}\0`,
		}),
	);
	return stdout;
}

async function listUntracked(repo: Repository, deadline: number): Promise<string[]> {
	const config = await plumbingConfig(repo, deadline);
	const args = ["ls-files", "-z", "--others", "--exclude-standard"];
	return splitNul((await runGit(args, { cwd: repo.root, deadline, config })).stdout);
}

/** The untracked paths a snapshot leaves out: nested repositories, and files over the limit. */
function skipsAmong(ctx: StagingContext, repo: Repository, untracked: ReadonlyArray<string>): SnapshotSkip[] {
	const skipped: SnapshotSkip[] = [];
	for (const rel of untracked) {
		if (rel.endsWith("/")) {
			skipped.push({ path: rel.slice(0, -1), why: "nested-repository" });
			continue;
		}
		try {
			const stat = lstatSync(path.join(repo.root, rel));
			if (stat.isFile() && stat.size > ctx.maxUntrackedBytes)
				skipped.push({ path: rel, why: "too-large", bytes: stat.size });
		} catch {
			// Deleted since the listing; `git add -A` sees the same absence.
		}
	}
	return skipped;
}

/** Changes with HEAD, its branch, the stash, however Git stores refs, the operator's index and the config. */
export function repositoryStamp({ commonDir, realIndex }: Repository): string {
	const gitDir = path.dirname(realIndex);
	let branch = "HEAD";
	try {
		branch = /^ref: (\S+)/u.exec(readFileSync(path.join(gitDir, "HEAD"), "utf8"))?.[1] ?? branch;
	} catch {
		// Unreadable now; its stamp says so.
	}
	const names = ["HEAD", branch, "packed-refs", "refs/stash", "logs/refs/stash", "reftable/tables.list", "config"];
	return [realIndex, ...[gitDir, commonDir].flatMap((dir) => names.map((name) => path.join(dir, name)))]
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

/** Whether staging the work tree again would leave out the same paths and give the tree just staged. */
export async function stillStaged(
	ctx: StagingContext,
	repo: Repository,
	{ skipped, untracked }: StagedWorkspace,
	deadline: number,
): Promise<boolean> {
	const [listed, differences] = await Promise.all([
		listUntracked(repo, deadline),
		addAll(ctx, repo, skipped, deadline, ["--dry-run"]),
	]);
	const now = [listed, skipsAmong(ctx, repo, listed)];
	return differences.length === 0 && JSON.stringify(now) === JSON.stringify([untracked, skipped]);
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
	const at = performance.now();
	const untracked = await listUntracked(repo, deadline);
	const skipped = skipsAmong(ctx, repo, untracked);
	try {
		await addAll(ctx, repo, skipped, deadline);
	} catch (error) {
		// A copied index Git cannot use here (a split index, an extension this
		// Git does not know) is replaced by HEAD's tree and tried once more.
		if (seed !== "copy") throw error;
		await seedFromHead(ctx, repo, deadline);
		await addAll(ctx, repo, skipped, deadline);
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
	let tree: string;
	try {
		tree = (
			await runGit(
				["write-tree"],
				objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, indexFile: ctx.indexFile }),
			)
		).stdout.trim();
	} catch (error) {
		// A `git gc` takes what an earlier staging wrote and no snapshot holds; the index that names it is made anew.
		if (seed !== "existing" || performance.now() >= deadline) throw error;
		rmSync(ctx.indexFile, { force: true });
		return stageWorkspace(ctx, repo, deadline);
	}
	if (!/^[0-9a-f]{40,64}$/u.test(tree)) throw new SnapshotUnavailableError("git write-tree returned no tree");
	return { tree, skipped, untracked, at };
}
