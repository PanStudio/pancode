// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import {
	chmodSync,
	closeSync,
	lstatSync,
	openSync,
	readdirSync,
	renameSync,
	rmdirSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import path from "node:path";
import { makeDirectorySync } from "../../core/make-directory.js";
import { isStrictDescendant } from "../../core/path-containment.js";
import { shellJoin } from "../../core/shell-quote.js";
import { errorText } from "../../core/type-guards.js";
import { GITLINK_MODE, parseRawDiff, type RawDiffEntry, runGit, SnapshotUnavailableError, splitNul } from "./git.js";
import {
	headResetsInPlace,
	pinnedBranchNames,
	type RefState,
	type RewindRef,
	readRefState,
	rewindRefs,
} from "./pins.js";
import {
	bytesCall,
	foldersOf,
	objectsCall,
	occupied,
	plumbingConfig,
	type Repository,
	readConverted,
	readFiltered,
	type StagingContext,
} from "./staging.js";
import type { RewindKept, RewindOutcome, RewindPlan, WorkspaceSnapshotRecord } from "./store.js";

/** A path Git reported, held to the work tree it came from. */
function insideRoot(root: string, rel: string): string {
	const abs = path.resolve(root, rel);
	if (!isStrictDescendant(abs, root)) throw new SnapshotUnavailableError(`path ${rel} is outside the work tree`);
	return abs;
}

/**
 * The entries of `diff` whose path exists in `repo.root` and is ignored by `.gitignore`. Git answers for the operator's
 * view and does not report a file it tracks, except one the snapshot lacks: it may have been ignored and not tracked then.
 * Shared by both `planRewind` and snapshot difference counting so the `/rewind` list matches its preview.
 */
export async function ignoredOccupied(
	repo: Repository,
	diff: ReadonlyArray<RawDiffEntry>,
	deadline: number,
): Promise<ReadonlySet<RawDiffEntry>> {
	const present = diff.filter((entry) => occupied(repo.root, entry.path));
	const ignoredAmong = async (entries: RawDiffEntry[], flags: string[]): Promise<RawDiffEntry[]> => {
		if (entries.length === 0) return [];
		const input = `${[...new Set(entries.map((entry) => entry.path))].join("\0")}\0`;
		const call = { cwd: repo.root, deadline, input, allowExit: [1] };
		const ignored = new Set(splitNul((await runGit(["check-ignore", ...flags, "-z", "--stdin"], call)).stdout));
		return entries.filter((entry) => ignored.has(entry.path));
	};
	const [added, held] = await Promise.all([
		ignoredAmong(
			present.filter((entry) => entry.status === "A"),
			["--no-index"],
		),
		ignoredAmong(
			present.filter((entry) => entry.status !== "A"),
			[],
		),
	]);
	return new Set([...added, ...held]);
}

/**
 * The paths in `diff` that `target` lacks because staging left them out and not because they were absent, with the
 * reason. Git's rules of that time decide, read from the snapshot's own `.gitignore` files: a turn that rewrote them
 * would otherwise have the rewind delete the operator's `.env` and build output as new files.
 */
export async function leftOutPaths(
	ctx: StagingContext,
	repo: Repository,
	target: WorkspaceSnapshotRecord,
	diff: ReadonlyArray<RawDiffEntry>,
	deadline: number,
): Promise<Map<string, string>> {
	const left = new Map<string, string>();
	const added = diff.filter((entry) => entry.status === "A").map((entry) => entry.path);
	for (const rel of added) {
		const skip = target.skipped.find((at) => rel === at.path || rel.startsWith(`${at.path}/`));
		if (skip !== undefined)
			left.set(rel, `the snapshot left it out as ${skip.why === "too-large" ? "too large" : "a nested repository"}`);
	}
	const rulesChanged = diff.some((entry) => entry.status !== "A" && path.posix.basename(entry.path) === ".gitignore");
	if (added.length === left.size || !rulesChanged) return left;
	const scratch = path.join(ctx.dir, "rewind-ignore");
	const indexFile = `${scratch}.index`;
	const clear = (): void => {
		rmSync(scratch, { recursive: true, force: true });
		for (const file of [indexFile, `${indexFile}.lock`]) rmSync(file, { force: true });
	};
	clear();
	try {
		makeDirectorySync(scratch);
		const config = await plumbingConfig(repo, deadline);
		const call = objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, indexFile, config });
		await runGit(["read-tree", target.tree], call);
		const { stdout: rules } = await runGit(["ls-files", "-z", "--", ":(glob)**/.gitignore"], call);
		await runGit(["checkout-index", `--prefix=${scratch}/`, "-z", "--stdin"], bytesCall(repo, { ...call, input: rules }));
		const out = await runGit(
			[
				`--git-dir=${path.dirname(repo.realIndex)}`,
				`--work-tree=${scratch}`,
				"check-ignore",
				"--no-index",
				"-z",
				"--stdin",
			],
			{ cwd: scratch, deadline, input: `${added.join("\0")}\0`, allowExit: [1] },
		);
		for (const rel of splitNul(out.stdout)) left.set(rel, "ignored by .gitignore when the snapshot was taken");
	} finally {
		clear();
	}
	return left;
}

/** Whether nothing is left at `rel`. A folder that holds nothing counts: its files are what a rewind would bring back. */
function vacant(root: string, rel: string): boolean {
	try {
		return readdirSync(insideRoot(root, rel)).length === 0;
	} catch {
		return !occupied(root, rel);
	}
}

const goneFor = (rel: string, what: string): RewindKept => ({
	path: rel,
	why: `${what}; it is gone and does not come back`,
	gone: true,
});

/** What the snapshot left out and is gone now: a rewind brings none of it back, so its preview names each. */
export function goneSkips(root: string, target: WorkspaceSnapshotRecord): RewindKept[] {
	return target.skipped
		.filter((skip) => vacant(root, skip.path))
		.map((skip) => goneFor(skip.path, skip.why === "too-large" ? "untracked, over 16 MiB" : "nested repository"));
}

/**
 * What a rewind to `target` changes in a work tree whose current content is
 * `current`. A path in neither tree is something staging leaves out: an ignored
 * file, an oversized untracked file or a nested repository. A rewind never
 * touches those, nor one staging left out of `target` alone ({@link leftOutPaths}).
 */
export async function planRewind(
	ctx: StagingContext,
	repo: Repository,
	target: WorkspaceSnapshotRecord,
	current: string,
	deadline: number,
): Promise<Omit<RewindPlan, "refs" | "outside"> & { converted: ReadonlySet<string> }> {
	const raw = parseRawDiff(
		(
			await runGit(
				["diff-tree", "-r", "-z", "--no-renames", target.tree, current],
				objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline }),
			)
		).stdout,
	);
	const { entries: diff, converted } = await readConverted(ctx, repo, raw, deadline);
	const filtered = await readFiltered(ctx, repo, converted, deadline);
	const leftOut = await leftOutPaths(ctx, repo, target, diff, deadline);
	const ignored = await ignoredOccupied(repo, diff, deadline);
	const restore: string[] = [];
	const remove: string[] = [];
	const kept: RewindKept[] = [];
	for (const entry of diff) {
		const left = leftOut.get(entry.path);
		if (entry.fromMode === GITLINK_MODE || entry.toMode === GITLINK_MODE) {
			const gone = entry.fromMode === GITLINK_MODE && vacant(repo.root, entry.path);
			kept.push(gone ? goneFor(entry.path, "nested repository") : { path: entry.path, why: "nested repository" });
		} else if (left !== undefined) {
			kept.push({ path: entry.path, why: left });
		} else if (entry.status === "A" && !ignored.has(entry)) {
			remove.push(entry.path);
		} else if (
			entry.status === "D" &&
			occupied(repo.root, entry.path) &&
			!lstatSync(insideRoot(repo.root, entry.path)).isDirectory()
		) {
			kept.push({ path: entry.path, why: "an ignored or untracked file is in the way" });
		} else if (filtered.has(entry.path)) {
			// The snapshot's commit and not the index, which holds the agent's version once that is staged or committed.
			const command = shellJoin(["git", "checkout", target.commit.slice(0, 12), "--", entry.path]);
			kept.push({
				path: entry.path,
				why: `the snapshot has only what its Git filter (such as Git LFS) stored, not its content; \`${command}\` brings it back`,
			});
		} else if (ignored.has(entry)) {
			// The private index can still carry a file an earlier snapshot took before it was ignored.
			kept.push({ path: entry.path, why: "ignored by .gitignore" });
		} else {
			restore.push(entry.path);
		}
	}
	// Audit finding 2: inspect replacement directories before deleting their
	// children, or planning can then refuse to restore the original file.
	const removable = new Set(remove);
	const outsideRemoval = (rel: string): string | null => {
		try {
			const stat = lstatSync(insideRoot(repo.root, rel));
			if (!stat.isDirectory()) return removable.has(rel) ? null : rel;
			for (const name of readdirSync(insideRoot(repo.root, rel))) {
				const blocker = outsideRemoval(`${rel}/${name}`);
				if (blocker !== null) return blocker;
			}
			return null;
		} catch {
			return rel;
		}
	};
	const blocked = kept.map((entry) => entry.path);
	for (const rel of restore) {
		if (!occupied(repo.root, rel) || !lstatSync(insideRoot(repo.root, rel)).isDirectory()) continue;
		const blocker = outsideRemoval(rel);
		if (blocker === null) continue;
		blocked.push(rel);
		kept.push({ path: rel, why: `directory contains ${blocker} outside the rewind removal plan` });
	}
	return {
		n: target.n,
		restore: restore.filter((rel) => !blocked.includes(rel)),
		remove: remove.filter((rel) => !blocked.some((parent) => rel.startsWith(`${parent}/`))),
		kept: [...goneSkips(repo.root, target), ...kept],
		converted,
	};
}

/** The target's pins placed against the refs as they stand; unreadable refs leave each pin `unknown`. */
export async function placePins(
	repo: Repository,
	target: WorkspaceSnapshotRecord,
	deadline: number,
): Promise<RewindRef[]> {
	const { pins } = target;
	if (pins.length === 0) return [];
	let now: RefState | null = null;
	try {
		now = await readRefState(repo, deadline, pinnedBranchNames(pins));
	} catch {
		// The preview still lists every pin and the command that recreates it.
	}
	return rewindRefs(pins, now, target.reason === "land");
}

/** Why `rel` cannot be written without destroying something the snapshot does not hold, or null. */
function writeBlocker(root: string, rel: string): string | null {
	let cursor = root;
	for (const part of rel.split("/").slice(0, -1)) {
		cursor = path.join(cursor, part);
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(cursor);
		} catch {
			return null;
		}
		if (stat.isSymbolicLink()) return "a parent directory is a symbolic link";
		if (!stat.isDirectory()) return "a file outside the snapshot is in the way";
	}
	try {
		if (lstatSync(path.join(root, rel)).isDirectory()) {
			const pruneEmpty = (abs: string): void => {
				for (const name of readdirSync(abs)) {
					const child = path.join(abs, name);
					if (lstatSync(child).isDirectory()) pruneEmpty(child);
				}
				rmdirSync(abs);
			};
			try {
				pruneEmpty(insideRoot(root, rel));
			} catch {
				return "a directory is in the way";
			}
		}
	} catch {
		// Nothing there: Git creates it.
	}
	return null;
}

/** What naming the files a failed write left behind may take, also when the write used up the rewind's own time. */
const COMPARE_MS = 10_000;

const HELD_OPEN = "another program has it open";

/**
 * Windows does not delete or replace a file another program has open; renaming it onto itself asks without a change. It
 * does rename a program or library that runs, which it does not delete either, and only refuses to open that for writing.
 */
function heldOpen(root: string, rel: string): boolean {
	if (process.platform !== "win32") return false;
	const abs = insideRoot(root, rel);
	try {
		renameSync(abs, abs);
		closeSync(openSync(abs, "r+"));
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EBUSY";
	}
}

function removeFile(root: string, rel: string): void {
	const abs = insideRoot(root, rel);
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(abs);
	} catch {
		return;
	}
	if (stat.isDirectory()) throw new Error("is a directory");
	if (heldOpen(root, rel)) throw new Error(HELD_OPEN);
	unlinkSync(abs);
	let parent = path.dirname(abs);
	while (parent !== root && parent.startsWith(`${root}${path.sep}`)) {
		try {
			rmdirSync(parent);
		} catch {
			// Not empty, or not ours to remove: stop pruning here.
			break;
		}
		parent = path.dirname(parent);
	}
}

export async function applyRewind(options: {
	ctx: StagingContext;
	repo: Repository;
	target: WorkspaceSnapshotRecord;
	pre: WorkspaceSnapshotRecord;
	deadline: number;
}): Promise<RewindOutcome> {
	const { ctx, repo, target, pre, deadline } = options;
	const plan = await planRewind(ctx, repo, target, pre.tree, deadline);
	for (const rel of [...plan.remove, ...plan.restore]) insideRoot(repo.root, rel);
	// A throwaway index holding the snapshot tree lets checkout-index write exactly the wanted paths with their modes and
	// links. It is made first, so a disk with no room for it stops the rewind before any file has changed.
	const indexFile = path.join(ctx.dir, "rewind-index");
	rmSync(indexFile, { force: true });
	rmSync(`${indexFile}.lock`, { force: true });
	const config = await plumbingConfig(repo, deadline);
	const call = objectsCall(ctx.privateObjects, repo, { cwd: repo.root, deadline, indexFile, config });
	if (plan.restore.length > 0) await runGit(["read-tree", target.tree], call);
	const removed: string[] = [];
	const failed: RewindKept[] = [];
	// Removals first, so a file the snapshot holds as a directory (or the
	// reverse) has its place cleared before Git writes.
	for (const rel of plan.remove) {
		try {
			removeFile(repo.root, rel);
			removed.push(rel);
		} catch (error) {
			failed.push({ path: rel, why: errorText(error) });
		}
	}
	const writable: string[] = [];
	for (const rel of plan.restore) {
		const blocker = writeBlocker(repo.root, rel);
		if (blocker === null && heldOpen(repo.root, rel)) failed.push({ path: rel, why: HELD_OPEN });
		else if (blocker === null) writable.push(rel);
		else plan.kept.push({ path: rel, why: blocker });
	}
	const places = new Set(writable.flatMap((rel) => [rel, ...foldersOf(rel)]));
	const lookAt = (rel: string) => lstatSync(path.join(repo.root, rel), { throwIfNoEntry: false });
	const before = new Map([...places].map((rel) => [rel, lookAt(rel)]));
	const message = writable.length === 0 ? "" : (await runGit(["cat-file", "commit", target.commit], call)).stdout;
	const modes = JSON.parse(/\nModes: ([^\n]*)/u.exec(message)?.[1] ?? "{}") as Record<string, number>;
	const unwritten = new Set<string>();
	for (const convert of [false, true]) {
		const paths = writable.filter((rel) => plan.converted.has(rel) === convert);
		if (paths.length === 0) continue;
		const write = convert ? call : bytesCall(repo, call);
		const input = `${paths.join("\0")}\0`;
		const said = await runGit(["checkout-index", "-f", "-z", "--stdin"], { ...write, input, allowExit: [1, 128] }).then(
			(out) => (out.exitCode === 0 ? "" : out.stderr),
			errorText,
		);
		if (said === "") continue;
		// Git goes on past a file it cannot write and may leave it cut short, so the work tree says which are not whole.
		// `git diff` would answer too, but it writes the index, which a full disk refuses.
		const reasons = said.split("\n").map((line) => line.replace(/^(?:error|fatal): /u, ""));
		const compare = { ...write, deadline: performance.now() + COMPARE_MS };
		const differing = splitNul((await runGit(["ls-files", "-m", "-z"], compare)).stdout);
		const wanted = new Set(paths);
		for (const rel of differing) {
			if (!wanted.has(rel)) continue;
			unwritten.add(rel);
			failed.push({ path: rel, why: reasons.find((line) => line.includes(rel)) ?? `Git stopped at ${reasons[0]}` });
		}
	}
	rmSync(indexFile, { force: true });
	// Git writes 644 or 755 and holds no more of a mode, so a file only the operator could read stays that way or comes
	// back that way, as does its folder. A folder that was there is not the rewind's to change.
	for (const [rel, was] of before) {
		const now = lookAt(rel);
		if (now === undefined || now.isSymbolicLink() || (now.isDirectory() && was !== undefined)) continue;
		const sameKind = was?.isFile() === true && ((was.mode ^ now.mode) & 0o100) === 0;
		const mode = modes[rel] ?? (sameKind ? was.mode & 0o7777 : undefined);
		if (mode !== undefined && mode !== (now.mode & 0o7777)) chmodSync(path.join(repo.root, rel), mode);
	}
	if (target.reason === "land" && failed.length === 0) {
		const headPin = target.pins.find((pin) => pin.kind === "head");
		if (headPin !== undefined) {
			const now = await readRefState(repo, deadline, headPin.branch !== undefined ? [headPin.branch] : []);
			if (headResetsInPlace(headPin, now)) {
				await runGit(["reset", "--mixed", headPin.sha], { cwd: repo.root, deadline });
			}
		}
	}
	const refs = await placePins(repo, target, deadline);
	const restored = writable.filter((rel) => !unwritten.has(rel));
	return { kind: "restored", n: target.n, preRewind: pre, restored, removed, kept: plan.kept, failed, refs };
}
