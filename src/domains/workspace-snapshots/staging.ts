// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { randomBytes } from "node:crypto";
import {
	closeSync,
	existsSync,
	linkSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	type Stats,
	unlinkSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { copyGitIndex } from "../../core/git-index-copy.js";
import { makeDirectorySync } from "../../core/make-directory.js";
import { type GitCall, type RawDiffEntry, runGit, SnapshotUnavailableError, splitNul } from "./git.js";
import type { SnapshotSkip, WorkspaceSnapshotRecord } from "./store.js";

export interface Repository {
	root: string;
	commonDir: string;
	/** The operator's own index, read only to seed the private one. */
	realIndex: string;
	/** The empty tree in the repository's hash. */
	emptyTree: string;
}

export interface StagedWorkspace {
	tree: string;
	skipped: SnapshotSkip[];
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
	// A sparse checkout has `git add` refuse a file outside its patterns, and the operator's file there is as much theirs.
	const config = ["core.hooksPath=/dev/null", "core.fsmonitor=false", "core.sparseCheckout=false"];
	for (const key of keys) {
		if (/^filter\..*\.(?:clean|smudge|process|required)$/u.test(key))
			config.push(`${key}=${key.endsWith(".required") ? "false" : ""}`);
	}
	plumbingConfigCache.set(repo.commonDir, { at: now, config });
	return config;
}

/**
 * A call that stores or writes files as the bytes in the work tree: no line-end, ident or encoding conversion, whatever
 * `core.autocrlf` and `.gitattributes` say. Attributes are read from the empty tree, which a Git before 2.41 does not
 * do, and `$GIT_DIR/info/attributes` still applies.
 */
export function bytesCall(repo: Repository, call: GitCall): GitCall {
	return {
		...call,
		config: [...(call.config ?? []), "core.autocrlf=false", "core.attributesFile=/dev/null"],
		env: { ...call.env, GIT_ATTR_NOSYSTEM: "1", GIT_ATTR_SOURCE: repo.emptyTree },
	};
}

/** A second name for an index: Git replaces one by a rename and never edits it in place, so the name keeps this state. */
export function nameIndex(from: string, to: string): void {
	rmSync(to, { force: true });
	try {
		linkSync(from, to);
	} catch {
		// A file system without hard links.
		copyGitIndex(from, to);
	}
}

/** The private index as first staged. Its entries copied from the operator's index name what Git's conversion stored. */
const firstIndex = (ctx: StagingContext): string => path.join(ctx.dir, "index.first");

/**
 * Which of `diff`'s `<from>` blobs are not the bytes the work tree had. An unchanged file keeps the blob the operator's
 * index names, since storing every file again as bytes takes longer than a snapshot may (5000 CRLF files: 44 s on
 * Windows), so its CRLF is an LF blob there. The first index has the size the file had, and another size than the blob's
 * means converted. `converted` holds those paths, for a checkout with the operator's conversion; `entries` is `diff`
 * without the ones whose file still has those bytes, although it was stored again since.
 */
export async function readConverted(
	ctx: StagingContext,
	repo: Repository,
	diff: RawDiffEntry[],
	deadline: number,
): Promise<{ entries: RawDiffEntry[]; converted: ReadonlySet<string> }> {
	const wanted = new Set(diff.filter((entry) => entry.status !== "A").map((entry) => `${entry.fromId} ${entry.path}`));
	if (wanted.size === 0 || !existsSync(firstIndex(ctx))) return { entries: diff, converted: new Set() };
	const call = { cwd: repo.root, deadline };
	const listed = await runGit(["ls-files", "-s", "-z", "--debug"], { ...call, indexFile: firstIndex(ctx) });
	const first = [...listed.stdout.matchAll(/\d{6} ([0-9a-f]+) 0\t([^\0]+)\0(?: {2}.*\n)*? {2}size: (\d+)\t.*\n/gu)]
		.map(([, id = "", rel = "", size]) => ({ id, rel, size: Number(size) }))
		.filter(({ id, rel, size }) => size > 0 && wanted.has(`${id} ${rel}`));
	if (first.length === 0) return { entries: diff, converted: new Set() };
	const blobs = await runGit(
		["cat-file", "--batch-check=%(objectsize)"],
		objectsCall(ctx.privateObjects, repo, { ...call, input: `${first.map(({ id }) => id).join("\n")}\n` }),
	);
	const blobSizes = blobs.stdout.split("\n");
	const converted = first.filter(({ size }, index) => size !== Number(blobSizes[index]));
	const sameSize = converted.filter(({ rel, size }) => {
		// hash-object takes one path a line, and a leading quote as the start of a quoted one.
		if (/^"|\n/u.test(rel)) return false;
		const stat = lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false });
		return stat?.isFile() === true && stat.size === size;
	});
	const unchanged = new Set<string>();
	if (sameSize.length > 0) {
		const config = await plumbingConfig(repo, deadline);
		const input = `${sameSize.map(({ rel }) => rel).join("\n")}\n`;
		const ids = (await runGit(["hash-object", "--stdin-paths"], { ...call, config, input })).stdout.split("\n");
		for (const [index, { id, rel }] of sameSize.entries()) if (ids[index] === id) unchanged.add(`${id} ${rel}`);
	}
	return {
		entries: diff.filter((entry) => entry.fromMode !== entry.toMode || !unchanged.has(`${entry.fromId} ${entry.path}`)),
		converted: new Set(converted.map(({ rel }) => rel)),
	};
}

/**
 * Which of the `converted` paths went through a clean filter the config names, as Git LFS files do. Their blob is what
 * the filter stored, and no filter runs here that would turn it back. Asked of the attributes in the first index, since
 * the agent may have changed the file that sets them.
 */
export async function readFiltered(
	ctx: StagingContext,
	repo: Repository,
	converted: ReadonlySet<string>,
	deadline: number,
): Promise<ReadonlySet<string>> {
	if (converted.size === 0) return new Set();
	const config = await plumbingConfig(repo, deadline);
	const { stdout } = await runGit(
		["check-attr", "--cached", "--stdin", "-z", "filter"],
		objectsCall(ctx.privateObjects, repo, {
			cwd: repo.root,
			deadline,
			indexFile: firstIndex(ctx),
			input: `${[...converted].join("\0")}\0`,
		}),
	);
	const drivers = [...stdout.matchAll(/([^\0]+)\0filter\0([^\0]*)\0/gu)];
	const driven = (name = ""): boolean => config.some((pair) => pair.startsWith(`filter.${name}.`));
	return new Set(drivers.flatMap(([, rel = "", name]) => (driven(name) ? [rel] : [])));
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

/** True when anything, of any type, is at `rel` under `root`. A link there is not followed: it may lead to another computer. */
export function occupied(root: string, rel: string): boolean {
	try {
		lstatSync(path.join(root, rel));
		return true;
	} catch {
		return false;
	}
}

/**
 * The operator tells Git not to look at some files (`assume-unchanged`, `skip-worktree`), such as a config with local
 * values. A copied index that kept the mark would hide the agent's change to one from every snapshot. A sparse checkout
 * marks the files it leaves off the disk the same way, and those stay marked until they are on the disk.
 */
async function clearUnwatched(ctx: StagingContext, repo: Repository, deadline: number): Promise<void> {
	const call = objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, indexFile: ctx.indexFile });
	const marked = splitNul((await runGit(["ls-files", "-s", "-v", "-z"], call)).stdout)
		.filter((line) => /^[a-zS] /u.test(line) && occupied(repo.root, line.slice(line.indexOf("\t") + 1)))
		.map((line) => `${line.slice(2)}\0`);
	if (marked.length > 0) await runGit(["update-index", "-z", "--index-info"], { ...call, input: marked.join("") });
}

/**
 * Copy the operator's index so the first snapshot inherits its stat cache instead of rehashing every file,
 * keeping its racily clean entries racy so a same-size edit in the index's second is still captured.
 */
async function seedIndex(ctx: StagingContext, repo: Repository, deadline: number): Promise<"copy" | "head" | "empty"> {
	try {
		copyGitIndex(repo.realIndex, ctx.indexFile);
		await clearUnwatched(ctx, repo, deadline);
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
		bytesCall(
			repo,
			objectsCall(ctx.privateObjects, repo, {
				cwd: repo.root,
				deadline,
				indexFile: ctx.indexFile,
				config: await plumbingConfig(repo, deadline),
				input: `${specs}\0`,
			}),
		),
	);
	return stdout;
}

async function listUntracked(repo: Repository, deadline: number): Promise<string[]> {
	const config = await plumbingConfig(repo, deadline);
	const args = ["ls-files", "-z", "--others", "--exclude-standard"];
	return splitNul((await runGit(args, { cwd: repo.root, deadline, config })).stdout);
}

/**
 * Files the operator's index tracks although `.gitignore` names them, after a `git add -f` or on another branch.
 * `git add -A` passes over one the private index does not have yet.
 */
async function listTrackedIgnored(repo: Repository, deadline: number): Promise<string[]> {
	const args = ["ls-files", "-z", "--cached", "--ignored", "--exclude-standard"];
	return splitNul((await runGit(args, { cwd: repo.root, deadline })).stdout).filter(
		(rel) => lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false })?.isDirectory() !== true,
	);
}

/** `rel`'s folders inside the work tree, innermost first. */
export function foldersOf(rel: string): string[] {
	const parent = path.posix.dirname(rel);
	return parent === "." ? [] : [parent, ...foldersOf(parent)];
}

/** How long the terminal may stand still for {@link privateModes}. */
const MODES_SLICE_MS = 8;

/**
 * The modes of the files and folders others may not read. Git keeps 644 or 755 of a file and nothing of a folder, so
 * without these a private file the agent deleted would come back readable. Windows has no such mode.
 */
export async function privateModes(repo: Repository, deadline: number): Promise<Record<string, number>> {
	const modes: Record<string, number> = {};
	if (process.platform === "win32") return modes;
	const args = ["ls-files", "-z", "--cached", "--others", "--exclude-standard"];
	const config = await plumbingConfig(repo, deadline);
	const files = splitNul((await runGit(args, { cwd: repo.root, deadline, config })).stdout);
	const paths = [...new Set(files.flatMap((file) => [file, ...foldersOf(file)]))];
	const readable = 0o444 & ~process.umask();
	const note = (rel: string, stat: Stats | null | undefined): void => {
		if (stat && !stat.isSymbolicLink() && (readable & ~stat.mode) !== 0) modes[rel] = stat.mode & 0o7777;
	};
	// A local disk answers 20,000 lookups in 0.1 s here and in 1 s on Node's threads. A Windows drive under WSL answers
	// 3,000 in 12 s here and in 1 s there.
	let slow = false;
	for (let next = 0; next < paths.length; ) {
		const at = performance.now();
		if (at >= deadline) throw new SnapshotUnavailableError("reading the file modes timed out");
		const from = next;
		if (slow) {
			next += 500;
			const batch = paths.slice(from, next);
			// A file deleted since the listing has no mode.
			const stats = await Promise.all(batch.map((rel) => lstat(path.join(repo.root, rel)).catch(() => null)));
			for (const [index, rel] of batch.entries()) note(rel, stats[index]);
			continue;
		}
		for (let rel = paths[next]; rel !== undefined && performance.now() - at < MODES_SLICE_MS; rel = paths[++next])
			note(rel, lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false }));
		slow = next - from < 200;
		// The terminal and the Git calls beside this one get their turn.
		await setImmediate();
	}
	return modes;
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

/** Whether reading the work tree again would leave out the same paths and give the same modes and tree. */
export async function stillStaged(
	ctx: StagingContext,
	repo: Repository,
	{ staged: { skipped }, modes }: { staged: StagedWorkspace; modes: Record<string, number> },
	deadline: number,
): Promise<boolean> {
	const [skips, modesNow, differences] = await Promise.all([
		// Only what was left out needs a listing: Git names any other file that came, went, changed or grew.
		skipped.length === 0 ? skipped : listUntracked(repo, deadline).then((listed) => skipsAmong(ctx, repo, listed)),
		privateModes(repo, deadline),
		addAll(ctx, repo, skipped, deadline, ["--dry-run"]),
	]);
	return differences.length === 0 && JSON.stringify([skips, modesNow]) === JSON.stringify([skipped, modes]);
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
	if (seed === "existing" && existsSync(path.join(path.dirname(repo.realIndex), "info", "sparse-checkout")))
		await clearUnwatched(ctx, repo, deadline);
	const at = performance.now();
	const [untracked, trackedIgnored] = await Promise.all([
		listUntracked(repo, deadline),
		listTrackedIgnored(repo, deadline),
	]);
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
	if (trackedIgnored.length > 0) {
		const input = `${trackedIgnored.join("\0")}\0`;
		const call = { cwd: repo.root, deadline, indexFile: ctx.indexFile, config, input };
		await runGit(
			["update-index", "--add", "--remove", "-z", "--stdin"],
			bytesCall(repo, objectsCall(ctx.privateObjects, repo, call)),
		);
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
	if (seed !== "existing" || !existsSync(firstIndex(ctx))) nameIndex(ctx.indexFile, firstIndex(ctx));
	return { tree, skipped, at };
}
