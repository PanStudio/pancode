// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FileCompletion } from "../../contracts/sessions.js";

/**
 * Matching for the composer's `@` references, over the list of files the workspace shows (the
 * enumeration the terminal completes against, so both name the same set). Three readings of what
 * was typed, the terminal's own: nothing typed lists the root; a path whose folder exists lists
 * that folder's children, narrowed by the rest; anything else is searched across the whole tree.
 */

const FILE_MATCH_LIMIT = 50;
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

interface IndexedEntry {
	readonly path: string;
	readonly lower: string;
	readonly nameLower: string;
	readonly directory: boolean;
}

interface ChildEntry {
	readonly name: string;
	readonly lower: string;
	readonly directory: boolean;
}

export interface FileIndex {
	/** Every file, relative to the root with `/` separators. */
	readonly files: readonly string[];
	/** Every folder that holds a file, without a trailing slash. */
	readonly directories: ReadonlySet<string>;
	/** Folder to the names directly inside it; the root is the empty string. */
	readonly children: ReadonlyMap<string, readonly ChildEntry[]>;
	/** Pre-lowercased directories followed by files for whole-tree fuzzy matching. */
	readonly all: readonly IndexedEntry[];
}

function indexEntry(path: string, directory: boolean): IndexedEntry {
	const lower = path.toLowerCase();
	return { path, lower, nameLower: lower.slice(lower.lastIndexOf("/") + 1), directory };
}

export function buildFileIndex(files: readonly string[]): FileIndex {
	const directories = new Set<string>();
	const children = new Map<string, Map<string, boolean>>();
	const add = (parent: string, name: string, directory: boolean) => {
		let rows = children.get(parent);
		if (rows === undefined) {
			rows = new Map();
			children.set(parent, rows);
		}
		if (!rows.has(name)) rows.set(name, directory);
	};
	for (const file of files) {
		const segments = file.split("/");
		let parent = "";
		for (let index = 0; index < segments.length; index += 1) {
			const name = segments[index] ?? "";
			const last = index === segments.length - 1;
			add(parent, name, !last);
			if (last) break;
			parent = parent === "" ? name : `${parent}/${name}`;
			directories.add(parent);
		}
	}
	const all: IndexedEntry[] = [];
	for (const path of directories) all.push(indexEntry(path, true));
	for (const path of files) all.push(indexEntry(path, false));
	return {
		files,
		directories,
		children: new Map(
			[...children].map(([parent, rows]) => [
				parent,
				[...rows].map(([name, directory]) => ({ name, lower: name.toLowerCase(), directory })),
			]),
		),
		all,
	};
}

/**
 * Lower is better; null does not match. A name that starts with the query beats one that contains
 * it, which beats a path that contains it, which beats letters merely in order; among in-order
 * matches the tighter one wins.
 */
function fuzzyRank(query: string, target: string, name: string): number | null {
	if (query === "") return 0;
	if (name.startsWith(query)) return 0;
	if (name.includes(query)) return 1;
	const at = target.indexOf(query);
	if (at >= 0) return at === 0 || target[at - 1] === "/" ? 2 : 3;
	let from = 0;
	let first = -1;
	for (const character of query) {
		const found = target.indexOf(character, from);
		if (found < 0) return null;
		if (first < 0) first = found;
		from = found + character.length;
	}
	// The span the letters were found across, beyond the query's own length, is the looseness.
	return 4 + (from - first - query.length);
}

interface Candidate {
	readonly path: string;
	readonly directory: boolean;
}

interface RankedCandidate {
	readonly candidate: Candidate;
	readonly rank: number;
}

function compareRanked(a: RankedCandidate, b: RankedCandidate, emptyQuery: boolean): number {
	return (
		a.rank - b.rank ||
		// With nothing typed a listing reads as a tree, folders first; a search ranks on the match alone.
		(emptyQuery ? Number(b.candidate.directory) - Number(a.candidate.directory) : 0) ||
		(emptyQuery ? 0 : a.candidate.path.length - b.candidate.path.length) ||
		COLLATOR.compare(a.candidate.path, b.candidate.path)
	);
}

/** Keeps the best `FILE_MATCH_LIMIT` matches in sorted order without sorting every match in a large repository. */
function topMatches(
	needle: string,
	visit: (push: (candidate: Candidate, target: string, name: string) => void) => void,
): { rows: Candidate[]; truncated: boolean } {
	const emptyQuery = needle === "";
	const best: RankedCandidate[] = [];
	let total = 0;
	visit((candidate, target, name) => {
		const rank = fuzzyRank(needle, target, name);
		if (rank === null) return;
		total += 1;
		const entry: RankedCandidate = { candidate, rank };
		if (best.length === FILE_MATCH_LIMIT) {
			const worst = best[FILE_MATCH_LIMIT - 1] as RankedCandidate;
			if (compareRanked(entry, worst, emptyQuery) >= 0) return;
		}
		let low = 0;
		let high = best.length;
		while (low < high) {
			const mid = (low + high) >>> 1;
			if (compareRanked(entry, best[mid] as RankedCandidate, emptyQuery) < 0) high = mid;
			else low = mid + 1;
		}
		best.splice(low, 0, entry);
		if (best.length > FILE_MATCH_LIMIT) best.pop();
	});
	return { rows: best.map((entry) => entry.candidate), truncated: total > FILE_MATCH_LIMIT };
}

export function matchWorkspaceFiles(index: FileIndex, input: string): FileCompletion {
	const query = input.startsWith("./") ? input.slice(2) : input;
	const slash = query.lastIndexOf("/");
	const parent = slash < 0 ? "" : query.slice(0, slash);
	const { rows, truncated } =
		query === "" || (slash >= 0 && index.directories.has(parent))
			? (() => {
					const prefix = parent === "" ? "" : `${parent}/`;
					const needle = query.slice(slash + 1).toLowerCase();
					const children = index.children.get(parent) ?? [];
					return topMatches(needle, (push) => {
						for (const row of children)
							push({ path: `${prefix}${row.name}`, directory: row.directory }, row.lower, row.lower);
					});
				})()
			: topMatches(query.toLowerCase(), (push) => {
					for (const entry of index.all) push(entry, entry.lower, entry.nameLower);
				});
	return {
		matches: rows.map((row) => ({
			name: row.path.slice(row.path.lastIndexOf("/") + 1),
			path: row.directory ? `${row.path}/` : row.path,
			directory: row.directory,
		})),
		truncated,
	};
}
