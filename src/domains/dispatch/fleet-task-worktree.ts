// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The task worktree a `worktree`-scoped fleet runs in.
 *
 * A playbook that asks for `worktree` runs every step (builds, repairs, the checks that read the change, code steps)
 * in one task worktree cut from the checkout's HEAD, on `pancode/task/<fleet root id>`, the branch `run --agent
 * --worktree` uses for a single run. The fleet keeps it at the end exactly as a preserve-mode dispatch keeps its own,
 * so `pancode fleet land <id>` previews and lands it and the operator's checkout never changes during the run.
 */

import { existsSync } from "node:fs";
import { noRepository } from "../../core/internal-git-run.js";
import {
	applyTaskWorktree,
	createTaskWorktree,
	discardIdleTaskWorktree,
	gitCheckoutRootAsync,
	reopenTaskWorktree,
	settleTaskWorktree,
	type TaskWorktree,
} from "../../tools/task-worktree.js";
import { loadKeptTaskWorktree, taskWorktreeHoldsWork } from "../../tools/task-worktree-claims.js";
import type { TaskWorktreePreview } from "../../tools/task-worktree-preview.js";
import { WORKTREE_COMMIT_REFUSED } from "../../tools/task-worktree-reasons.js";
import { dropStepStart, keepStepStart, restartCutOffSteps } from "../../tools/task-worktree-step.js";
import { gitFailureReason } from "../../tools/worktree-git.js";
import {
	allowedWorktreeParents,
	prepareWorktreeRootAsync,
	type WorktreeRootSetting,
} from "../../tools/worktree-root.js";
import type { FleetRunStepOutcome } from "./fleet-run-types.js";
import type { RunResult } from "./types.js";

interface FleetTaskWorktreeInput {
	/** The operator's checkout the run was started in. */
	workspaceRoot: string;
	fleetRootId: string;
	/** The prior run's worktree when this run resumes one, and the steps whose finished work is there and not run again. */
	resume?: { worktree: string; done: ReadonlySet<string> };
	/** `fleet.worktrees.root`; absent reads as `disk`. */
	worktreeRootSetting?: WorktreeRootSetting;
	/** True when fleet hosts are configured, as dispatch decides it for one task worktree. */
	remoteEligible: boolean;
	onNotice?: (text: string, kind?: "progress") => void;
}

/** Create the run's worktree, or take back the one a resumed run left. Throws before any step starts. */
export async function openFleetTaskWorktree(input: FleetTaskWorktreeInput): Promise<TaskWorktree> {
	const root = await gitCheckoutRootAsync(input.workspaceRoot);
	if (root === null) {
		throw new Error(
			`fleet ${input.fleetRootId}: a playbook with scope 'worktree' runs in a task worktree, and ${noRepository(input.workspaceRoot)}`,
		);
	}
	const setting = input.worktreeRootSetting ?? "disk";
	if (input.resume !== undefined) {
		const kept = loadKeptTaskWorktree(root, input.resume.worktree, allowedWorktreeParents(setting, root));
		if (kept === null) {
			throw new Error(
				`fleet ${input.fleetRootId}: the task worktree ${input.resume.worktree} the resumed run worked in is gone (landed or removed); start a new run instead of resuming`,
			);
		}
		if (kept.kind === "running") {
			throw new Error(`fleet ${input.fleetRootId}: task worktree ${input.resume.worktree} is still in use by a live run`);
		}
		reopenTaskWorktree(kept.worktree);
		try {
			for (const said of restartCutOffSteps(kept.worktree, input.resume.done))
				input.onNotice?.(`fleet ${input.fleetRootId}: ${said}`);
		} catch (error) {
			settleTaskWorktree(kept.worktree);
			const message = gitFailureReason(error, error instanceof Error ? error.message : String(error));
			throw new Error(
				`fleet ${input.fleetRootId}: a step of the resumed run was cut off, and its half work in ${kept.worktree.path} could not be put aside: ${message}; nothing ran`,
			);
		}
		return kept.worktree;
	}
	const resolved = await prepareWorktreeRootAsync({ setting, projectRoot: root, remoteEligible: input.remoteEligible });
	if (resolved.notice !== undefined) input.onNotice?.(`fleet ${input.fleetRootId} task worktree: ${resolved.notice}`);
	return createTaskWorktree(root, input.fleetRootId, undefined, "preserve", resolved.parent);
}

/**
 * Keeps the files as they stood before the writing steps at work until all of these ended by themselves, so a resume can
 * start one that was cut off from clean files. Once one was cut off, every later start stays too: only so can the resume
 * tell whether the files may go back to before that one.
 */
export function fleetStepStarts(
	worktree: Pick<TaskWorktree, "root" | "path" | "runId">,
	onNotice: (text: string) => void,
): { begin(stepIds: ReadonlyArray<string>): void; settled(stepId: string, byItself: boolean): void } {
	const open = new Set<string>();
	let cutOff = false;
	return {
		begin(stepIds) {
			open.clear();
			try {
				keepStepStart(worktree, stepIds, cutOff);
				for (const id of stepIds) open.add(id);
			} catch (error) {
				cutOff = false;
				const message = gitFailureReason(error, error instanceof Error ? error.message : String(error));
				onNotice(
					`the files before ${stepIds.join(", ")} could not be kept (${message}); a resume runs what is cut off by then on top of its half work`,
				);
			}
		},
		settled(stepId, byItself) {
			if (!open.delete(stepId)) return;
			cutOff ||= !byItself;
			if (cutOff || open.size > 0) return;
			try {
				dropStepStart(worktree);
			} catch {
				// The step is on record by now, so a resume drops the ref instead; it goes with the worktree at the latest.
			}
		},
	};
}

/** How a worker's loop ends when the worker was through, whatever its result is worth. */
const THROUGH: ReadonlySet<string> = new Set([
	"completed",
	"contract_exhausted_after_repair",
	"final_output_missing_no_repair",
] satisfies RunResult["terminalReason"][]);

/** False for a step that a stop, a kill, a crash or a limit ended while its worker or command was still at work. */
export function stepEndedByItself(outcome: FleetRunStepOutcome | undefined): boolean {
	const command = outcome?.codeStep;
	if (command !== undefined) return command.canceled !== true && !command.timedOut && command.signal === null;
	return THROUGH.has(outcome?.run?.terminalReason ?? "completed");
}

/** The task worktree a run kept for `fleet land`, as the result document of a fleet or a `run --agent` names it. */
export interface FleetKeptWorktree {
	path: string;
	branch: string;
	/** The task branch tip holding the run's work; null when the settle commit could not be made. */
	commit: string | null;
	/** Set when Git refused that commit: why, where the work lies and what lands it once Git can commit. */
	refused?: string;
	/** `fleet land` previews it. */
	preview: string;
	/** `fleet land --yes` lands it on the checkout's branch. */
	land: string;
}

function keptWorktree(
	{ path, branch }: Pick<TaskWorktree, "path" | "branch">,
	{ commit, reason, detail }: Pick<NonNullable<RunResult["worktree"]>, "commit" | "reason" | "detail">,
): FleetKeptWorktree {
	const preview = `pancode fleet land ${branch.replace("pancode/task/", "")}`;
	const refused = reason === WORKTREE_COMMIT_REFUSED && detail !== undefined ? { refused: detail } : {};
	return { path, branch, commit: commit ?? null, ...refused, preview, land: `${preview} --yes` };
}

/** The worktree a settled run left its work in, however it ended; null when the work landed or the tree is gone. */
export function runKeptWorktree({ worktree }: Pick<RunResult, "worktree">): FleetKeptWorktree | null {
	if (worktree === undefined || worktree.applied || !existsSync(worktree.path)) return null;
	return keptWorktree(worktree, worktree);
}

/** Where that work is and what takes it, in one line: the answer above it names the changed files as if they were here. */
export function runKeptWorktreeLine(kept: FleetKeptWorktree, { worktree }: Pick<RunResult, "worktree">): string {
	if (worktree?.changedPaths?.length === 0)
		return `Git lists no change in the worker's worktree ${kept.path}, which stays until you drop it: ${kept.preview} --discard`;
	if (kept.refused !== undefined)
		return `the worker's change is not in your checkout. ${kept.refused}; preview it: ${kept.preview}`;
	const where = kept.commit === null ? `uncommitted in ${kept.path}` : `on branch ${kept.branch} in ${kept.path}`;
	return `the worker's change is ${where}, not in your checkout; preview it: ${kept.preview}; land it: ${kept.land}`;
}

/**
 * Keep the worktree for `fleet land` when it holds work, remove it when the run changed nothing, and say which.
 * When `resumeRootId` is set (a stopped run that wrote its ledger record, or a resumed run that ended before writing
 * its own), an idle worktree stays settled for `fleet run --resume <resumeRootId>` instead, with nothing to land.
 * The run's work is committed onto the task branch first, as a preserve-mode dispatch commits its own, so the branch
 * holds it even if the worktree directory is removed by hand. Returns what was kept for `fleet land`, or null when
 * nothing was. Never throws: the run's own outcome stands, and a claim left active is what restart recovery reads as a
 * crash.
 */
export async function keepFleetTaskWorktree(
	worktree: TaskWorktree,
	run: { fleetRootId: string; commitMessage: string; agentId?: string; resumeRootId: string | null },
	onNotice?: (text: string, kind?: "progress") => void,
): Promise<FleetKeptWorktree | null> {
	const { fleetRootId } = run;
	try {
		if (!taskWorktreeHoldsWork(worktree, true)) {
			if (run.resumeRootId !== null) {
				settleTaskWorktree(worktree);
				onNotice?.(
					run.resumeRootId === fleetRootId
						? `fleet ${fleetRootId} stopped before it changed anything; kept its task worktree ${worktree.path} for fleet run --resume ${fleetRootId}`
						: `fleet ${fleetRootId} ended before starting; kept task worktree ${worktree.path} for fleet run --resume ${run.resumeRootId}`,
					"progress",
				);
				return null;
			}
			if (discardIdleTaskWorktree(worktree)) {
				onNotice?.(`fleet ${fleetRootId} changed nothing; removed its task worktree`, "progress");
				return null;
			}
		}
		let accounted: TaskWorktreePreview | undefined;
		let settled: Partial<NonNullable<RunResult["worktree"]>> = {};
		try {
			// The fleet keeps no per-file write record across steps and code steps, so every untracked file is taken,
			// exactly what `fleet land --yes` commits for a worktree it finds uncommitted.
			const receipt = await applyTaskWorktree({
				worktree,
				apply: "preserve",
				commitMessage: run.commitMessage,
				...(run.agentId !== undefined ? { agentId: run.agentId } : {}),
				authoredPaths: null,
				onAccounted: (value) => {
					accounted = value;
				},
			});
			settled = receipt;
			if (receipt.reason !== undefined) {
				onNotice?.(
					`fleet ${fleetRootId} could not commit its work onto ${worktree.branch}: ${receipt.detail ?? receipt.reason}`,
				);
			}
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			onNotice?.(`fleet ${fleetRootId} could not commit its work onto ${worktree.branch}: ${message}`);
		}
		settleTaskWorktree(worktree, accounted);
		const kept = keptWorktree(worktree, settled);
		const { commit } = kept;
		const unlisted = settled.changedPaths?.length === 0 ? settled.leftUncommitted?.paths : undefined;
		onNotice?.(
			unlisted !== undefined
				? `fleet ${fleetRootId} changed nothing a landing takes, but left files Git ignores (${unlisted.join(", ")}) in ${worktree.path}, which stays until you drop it: ${kept.preview} --discard`
				: `fleet ${fleetRootId} kept its work on ${worktree.branch}${commit !== null ? ` at ${commit.slice(0, 12)}` : ""} in ${worktree.path}; the checkout is unchanged. Preview: ${kept.preview}; land: ${kept.land}; drop: ${kept.preview} --discard`,
			"progress",
		);
		return kept;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		onNotice?.(`fleet ${fleetRootId} could not settle its task worktree ${worktree.path}: ${message}`);
		return null;
	}
}
