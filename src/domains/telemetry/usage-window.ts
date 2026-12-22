// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { cwdHash } from "../../core/cwd-hash.js";
import type { FundingDefinitions } from "../../core/funding-config.js";
import type { ExplanationV1 } from "../../core/telemetry/dto.js";
import type { ParsedFactRef } from "../../core/telemetry/dto-refs.js";
import { isRecord } from "../../core/type-guards.js";
import { explain } from "./read-model.js";
import { parseRepoOwner, type RepoSource, repoOwner, type SessionSource } from "./read-model-sources.js";
import { usageReport } from "./read-model-usage.js";
import { loadRepoTelemetrySources } from "./telemetry-source.js";

/**
 * The window `usage report` folds and `telemetry explain` rebuilds for a repository reference (#434 §11.1, §11.4).
 * It lives here, not in the CLI, so the GUI's read model resolves the same window with none of the report's memory,
 * skill or tool-surface reads.
 */

const USAGE_WINDOW_FUTURE_SKEW_MS = 5_000;

/** What the window read could not use, counted and named so a report says so instead of reading it as quiet. */
interface UsageDiagnostics {
	unreadableSessions: number;
	malformedSessionLines: number;
	notes: string[];
}

function emptyUsageDiagnostics(): UsageDiagnostics {
	return { unreadableSessions: 0, malformedSessionLines: 0, notes: [] };
}

const TASK_WORKTREES = `${sep}.pancode${sep}worktrees${sep}`;

/**
 * The project a working directory's usage counts toward. A fleet task or extension worktree under
 * `<project>/.pancode/worktrees/` is that project's work, so its sessions and runs roll up there and a project's
 * window agrees with the every-project total. A worktree placed off disk (`fleet.worktrees.root`) names no project
 * in its path and counts as its own directory.
 */
function usageProject(cwd: string): string {
	const path = resolve(cwd);
	const at = path.indexOf(TASK_WORKTREES);
	return at < 0 ? path : path.slice(0, at);
}

/**
 * The window `usage report` folds: the project's sessions and its task worktrees' (every bucket's without a project),
 * and the runs no session references that the run ledger or their retained run objects attribute to it by cwd.
 * `telemetry explain` rebuilds a `repo:` reference's window through it, ending at its own now (#434 §11.4).
 */
export async function usageWindow(
	stateDir: string,
	projectHash: string | null,
	days: number,
	now: number,
	diagnostics: UsageDiagnostics = emptyUsageDiagnostics(),
): Promise<{ repo: RepoSource }> {
	const windowStart = now - days * 24 * 60 * 60 * 1000;
	const ledger = await readLedgerRows(stateDir, diagnostics);
	const owns = (cwd: string) => cwdHash(cwd) === projectHash || cwdHash(usageProject(cwd)) === projectHash;
	const { sessions, runs, unattributedStandaloneRuns } = loadRepoTelemetrySources(stateDir, {
		cwdHash: projectHash,
		...(projectHash === null ? {} : { owns, runLedger: ledger }),
		from: windowStart,
		to: now + USAGE_WINDOW_FUTURE_SKEW_MS,
		standaloneRuns: projectHash === null ? "all" : "by-workspace",
	});
	if (unattributedStandaloneRuns !== undefined && unattributedStandaloneRuns > 0) {
		diagnostics.notes.push(
			`${unattributedStandaloneRuns} standalone ${unattributedStandaloneRuns === 1 ? "run" : "runs"} in window missing from the run ledger had no recorded workspace and could not be attributed to this --repo`,
		);
	}

	return {
		repo: { owner: repoOwner(projectHash, days), sessions, runs },
	};
}

/**
 * `usage report`'s figure: the window of `days` ending at `now`, folded with the operator's declared pools, and what
 * the read could not use. The CLI prints it and the GUI serves it, so both show one number. `untold` are the runs of an
 * arena the operator still votes on: a figure by model would say who they were.
 */
export async function usageReportWindow(
	stateDir: string,
	projectHash: string | null,
	days: number,
	now: number,
	pools?: Readonly<FundingDefinitions>,
	untold: ReadonlySet<string> = new Set(),
) {
	const from = now - days * 24 * 60 * 60 * 1000;
	const diagnostics = emptyUsageDiagnostics();
	const { repo } = await usageWindow(stateDir, projectHash, days, now, diagnostics);
	const report = usageReport(withoutRuns(repo, untold), from, now, pools);
	return { from, to: now, report, diagnostics };
}

/** A session or window without some of its runs, nor the references to them, which would read as unreadable runs. */
export function withoutRuns<T extends SessionSource | RepoSource>(source: T, left: ReadonlySet<string>): T {
	if (left.size === 0) return source;
	const runs = new Map([...source.runs].filter(([id]) => !left.has(id)));
	if ("sessions" in source) return { ...source, runs, sessions: source.sessions.map((each) => withoutRuns(each, left)) };
	const records = source.journal.records.filter(
		(record) => (record.k !== "run.linked" && record.k !== "call.linked") || !left.has(record.data.runId),
	);
	const parent = source.parent?.source && { ...source.parent, source: withoutRuns(source.parent.source, left) };
	return {
		...source,
		runs,
		journal: { ...source.journal, records },
		...(parent ? { parent } : {}),
	};
}

/** The run ledger's cwd per run, while the ring keeps its row. */
async function readLedgerRows(
	stateDir: string,
	diagnostics: UsageDiagnostics,
): Promise<Map<string, { cwd: string | null }>> {
	const rows = new Map<string, { cwd: string | null }>();
	try {
		const parsed = JSON.parse(await readFile(join(stateDir, "runs.json"), "utf8")) as unknown;
		if (!Array.isArray(parsed)) throw new Error("expected array");
		for (const entry of parsed) {
			if (!isRecord(entry) || typeof entry.id !== "string") continue;
			rows.set(entry.id, {
				cwd: typeof entry.cwd === "string" ? entry.cwd : null,
			});
		}
	} catch (error) {
		// No ledger falls back to retained run objects; a ledger that does not parse says so.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT")
			diagnostics.notes.push(
				`run ledger unreadable, falling back to retained run objects for --repo attribution: ${error instanceof Error ? error.message : String(error)}`,
			);
	}
	return rows;
}

/** Whether a reference names a repository window: a `repo` one, or an `own` or `runs` one whose owner is a window. */
export function isRepoRef(ref: Pick<ParsedFactRef, "scope" | "owner">): boolean {
	return ref.scope === "repo" || ((ref.scope === "own" || ref.scope === "runs") && parseRepoOwner(ref.owner) !== null);
}

/**
 * A repository reference names a window, not a moment: it is rebuilt the way `usage report` loads it, ending now, so a
 * reference copied from an earlier report folds whatever the window holds today (#434 §11.4).
 */
export async function explainRepoRef(stateDir: string, ref: string, owner: string): Promise<ExplanationV1 | null> {
	const window = parseRepoOwner(owner);
	if (!window) return null;
	const { repo } = await usageWindow(stateDir, window.cwdHash, window.days, Date.now());
	return explain(ref, { repo });
}
