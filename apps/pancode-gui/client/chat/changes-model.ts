// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// What a task changed on disk, as far as the transcript can honestly say. Every number here comes
// from the edit and write calls the agent made and the diffs those calls carried. The browser never
// reads the file system, so a file edited by another process is not listed, a call whose diff was cut
// or skipped leaves its file without a number, and a proposed edit is shown as pending, never counted.

import type { TimelineItem } from "../../contracts/sessions.js";
import type { DiffPanel } from "./diff-model.js";
import { basename, presentTool } from "./tool-presentation.js";

/** Lines added and removed. Where it is null the number is not known, which is not the same as zero. */
export interface LineCount {
	readonly adds: number;
	readonly dels: number;
}

export interface ChangeCall {
	readonly id: string;
	readonly panel: DiffPanel;
	readonly status: string;
}

export interface FileChange {
	/** The path as the tool reported it. */
	readonly path: string;
	/** The path relative to the project when it sits inside it, otherwise as reported. */
	readonly label: string;
	readonly name: string;
	/** Directory part of `label`, empty for a file at the project root. */
	readonly dir: string;
	/** What the edits that landed changed, or null when one of them does not say or none landed. */
	readonly count: LineCount | null;
	/** At least one edit to this file is proposed and not yet applied. */
	readonly pending: boolean;
	/** At least one edit to this file landed. A file with only proposals has not changed. */
	readonly applied: boolean;
	readonly calls: readonly ChangeCall[];
}

export interface ChangeSummary {
	readonly files: readonly FileChange[];
	readonly count: LineCount | null;
	/** Files an edit actually changed. */
	readonly applied: number;
	/** Files that only have a proposed edit so far. */
	readonly pending: number;
}

export const NO_CHANGES: ChangeSummary = { files: [], count: null, applied: 0, pending: 0 };

function relativeTo(path: string, root: string | undefined): string {
	if (root !== undefined && root.length > 0) {
		const prefix = root.endsWith("/") ? root : `${root}/`;
		if (path.startsWith(prefix)) return path.slice(prefix.length);
	}
	return path;
}

function dirname(label: string): string {
	const cut = label.lastIndexOf("/");
	return cut < 0 ? "" : label.slice(0, cut);
}

/** One call's contribution to a file's change, or null when the call changed nothing the transcript can vouch for. */
interface ChangeEntry {
	readonly path: string;
	readonly applied: boolean;
	readonly count: LineCount | null;
	readonly call: ChangeCall;
}

/** The count the diff card states, or null for a cut, skipped, binary or unreadable diff. */
function lineCount({ doc, diff }: DiffPanel): LineCount | null {
	if (doc)
		return doc.truncated || doc.summary.binary === true
			? null
			: { adds: doc.summary.addedLines, dels: doc.summary.removedLines };
	if (diff === null || diff.truncated || diff.rowsDropped > 0 || diff.format === "unparsed") return null;
	return { adds: diff.adds, dels: diff.dels };
}

/** One unknown part leaves the sum unknown, and no parts are nothing to count. */
function totalCount(counts: readonly (LineCount | null)[]): LineCount | null {
	if (counts.length === 0) return null;
	let adds = 0;
	let dels = 0;
	for (const count of counts) {
		if (count === null) return null;
		adds += count.adds;
		dels += count.dels;
	}
	return { adds, dels };
}

// A timeline item keeps its identity until it changes, so what it contributes is read once per item
// and project root. A streamed delta then costs a map lookup per call instead of presenting every call
// again. The cache is keyed weakly, so it never outlives the snapshot that held the item.
const entries = new WeakMap<TimelineItem, { root: string | undefined; entry: ChangeEntry | null }>();

function changeEntry(item: TimelineItem, workspaceRoot: string | undefined): ChangeEntry | null {
	const cached = entries.get(item);
	if (cached !== undefined && cached.root === workspaceRoot) return cached.entry;
	const card = presentTool(item, workspaceRoot === undefined ? {} : { workspaceRoot });
	let entry: ChangeEntry | null = null;
	if (card.body === "diff" && card.diff !== null) {
		const { provenance } = card.diff;
		// The location is absolute however the call spelled its path, so one file stays one entry.
		const path = item.locations?.[0]?.path ?? card.diff.path;
		// A skipped diff is of an edit that landed. A refused or unfinished edit changed nothing the transcript can vouch for.
		const applied = provenance === "applied" || provenance === "skipped";
		if ((applied || provenance === "proposed") && path !== undefined && path !== null && path.trim() !== "")
			entry = {
				path,
				applied,
				count: applied ? lineCount(card.diff) : null,
				call: { id: item.id, panel: card.diff, status: item.status },
			};
	}
	entries.set(item, { root: workspaceRoot, entry });
	return entry;
}

// Four views read the same summary of the same tool list, so one computation serves them all.
const summaries = new WeakMap<readonly TimelineItem[], Map<string, ChangeSummary>>();

/** `tools` in the order the calls were made. */
export function summarizeChanges(tools: readonly TimelineItem[], workspaceRoot?: string): ChangeSummary {
	const memo = summaries.get(tools) ?? new Map<string, ChangeSummary>();
	const key = workspaceRoot ?? "";
	const hit = memo.get(key);
	if (hit !== undefined) return hit;
	const byPath = new Map<string, ChangeEntry[]>();
	for (const item of tools) {
		const entry = changeEntry(item, workspaceRoot);
		if (entry === null) continue;
		const made = byPath.get(entry.path);
		if (made === undefined) byPath.set(entry.path, [entry]);
		else made.push(entry);
	}
	const files: FileChange[] = [...byPath].map(([path, made]) => {
		const label = relativeTo(path, workspaceRoot);
		const landed = made.filter((entry) => entry.applied);
		return {
			path,
			label,
			name: basename(label),
			dir: dirname(label),
			count: totalCount(landed.map((entry) => entry.count)),
			pending: landed.length < made.length,
			applied: landed.length > 0,
			calls: made.map((entry) => entry.call),
		};
	});
	const applied = files.filter((file) => file.applied);
	const summary: ChangeSummary = {
		files,
		count: totalCount(applied.map((file) => file.count)),
		applied: applied.length,
		pending: files.length - applied.length,
	};
	memo.set(key, summary);
	summaries.set(tools, memo);
	return summary;
}

/** `+12 −3` with the real minus sign, or an empty string when the count is not known. */
export function changeCounts(count: LineCount | null): string {
	return count === null ? "" : `+${count.adds} −${count.dels}`;
}

/** "2 files changed" and "1 waiting for approval"; the second leads with a dot when both show. */
export function changeLine(summary: Pick<ChangeSummary, "applied" | "pending">): {
	readonly applied: string | null;
	readonly pending: string | null;
} {
	return {
		applied: summary.applied > 0 ? `${summary.applied} ${summary.applied === 1 ? "file" : "files"} changed` : null,
		pending: summary.pending > 0 ? `${summary.applied > 0 ? " · " : ""}${summary.pending} waiting for approval` : null,
	};
}

/** Up to four letters of the extension, for the tile beside a file's name. */
export function extensionBadge(name: string): string {
	const extension = /\.([A-Za-z0-9]{1,4})$/u.exec(name)?.[1];
	return extension ? extension.toUpperCase() : "FILE";
}

export interface TouchedFile {
	readonly path: string;
	readonly label: string;
	readonly name: string;
	readonly dir: string;
	/** Tool calls that reported this path. */
	readonly calls: number;
}

/**
 * Paths tools reported that no edit changed: files PanCode read, searched or ran against. Newest call
 * first. `changed` is the set of paths `summarizeChanges` already lists.
 */
export function touchedFiles(
	tools: readonly TimelineItem[],
	workspaceRoot: string | undefined,
	changed: ReadonlySet<string>,
): TouchedFile[] {
	const counts = new Map<string, number>();
	for (const item of tools)
		for (const location of item.locations ?? []) {
			const path = location.path;
			if (path.trim() === "" || changed.has(path)) continue;
			const seen = counts.get(path) ?? 0;
			// Re-insert so Map order tracks the most recent call.
			counts.delete(path);
			counts.set(path, seen + 1);
		}
	return [...counts.entries()].reverse().map(([path, calls]) => {
		const label = relativeTo(path, workspaceRoot);
		return { path, label, name: basename(label), dir: dirname(label), calls };
	});
}
