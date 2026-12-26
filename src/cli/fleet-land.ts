// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings } from "../core/config.js";
import { configureGitCommitAttribution } from "../core/git-commit-attribution.js";
import { shellJoin } from "../core/shell-quote.js";
import { evaluateWikiLandingOffer } from "../domains/context/index.js";
import { releaseKeptRemoteTaskWorktree } from "../domains/dispatch/fleet-change-return.js";
import { unavailableHostChecks } from "../domains/dispatch/host-verification-note.js";
import { recordRunLanding } from "../domains/dispatch/run-directory-records.js";
import { keptTaskRun } from "../domains/dispatch/run-result-facts.js";
import { openRunRegistry } from "../domains/dispatch/state.js";
import { sanitizeCallTargetText } from "../lib/call-target/call-target.js";
import { cleanupCompeteGroup } from "../tools/compete-worktrees.js";
import {
	discardTaskLandResult,
	executeTaskLand,
	listLandableTasks,
	planDiscardTarget,
	planTaskLand,
	type TaskLandMode,
	withTaskLandLock,
} from "../tools/task-land.js";
import { taskWorktreeRemote } from "../tools/task-worktree.js";
import { enclosingTaskWorktree, pastedPath } from "../tools/task-worktree-claims.js";
import { allowedWorktreeParents } from "../tools/worktree-root.js";
import { DETAIL_MAX_WIDTH, sanitizeBounded } from "./fleet-view-model.js";

const HELP = `pancode fleet land [<run id or pancode/task/<run id> branch>] [options]

  (no run)                 list task branches finished runs left to land
  <run>                    preview: commits, changes, destination and conflicts
  --yes                    land it, then remove its branch, worktree and claim
  --squash                 land one commit instead of the branch's history
  --message <text>         message for the landing commit
  --keep                   keep the branch and worktree after landing
  --discard                preview deleting the run's branch, worktree and claim
                           unlanded; with --yes, delete them
  --plan <id>              refuse unless the landing still matches that preview
  --json                   print the plan or the list as JSON

The run lands on the branch it was dispatched from, which must be checked out.
The preview changes no ref, index or worktree; it may write dangling Git
objects, which git gc removes. Conflicts are found before anything changes. The only step that touches the
checkout is a fast-forward, which Git refuses when it would overwrite a local
change. Uncommitted work in a kept worktree is committed onto its task branch
first, and only with --yes.
`;

export function parentsFor(root: string): string[] | undefined {
	try {
		return allowedWorktreeParents(readSettings().fleet.worktrees.root, root);
	} catch {
		// Unreadable settings fall back to the project-root location, which always holds the claims.
		return undefined;
	}
}

export async function runFleetLand(args: ReadonlyArray<string>): Promise<number> {
	if (args.includes("--help") || args.includes("-h")) {
		process.stdout.write(HELP);
		return 0;
	}
	const flags = new Set<string>();
	const values = new Map<string, string>();
	const positional: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i] as string;
		if (["--yes", "--squash", "--keep", "--json", "--discard"].includes(arg)) flags.add(arg);
		else if (arg === "--message" || arg === "--plan") {
			const value = args[++i];
			if (value === undefined || value.startsWith("--")) return usage(`${arg} needs a value`);
			values.set(arg, value);
		} else if (arg.startsWith("-")) return usage(`unknown flag: ${arg}`);
		else positional.push(arg);
	}
	if (positional.length > 1) return usage("land takes one run id");
	// The claim lies in the checkout that dispatched the run, so every answer given in here would be about the wrong branch.
	const inside = enclosingTaskWorktree(process.cwd());
	if (inside !== null) {
		const command = shellJoin(["pancode", "fleet", "land", ...(args.length > 0 ? args : [inside.runId])]);
		process.stderr.write(
			`pancode fleet land: this folder is the worktree of run ${inside.runId}; land it from its checkout: ${sanitizeCallTargetText(`cd ${pastedPath(inside.checkout)} && ${command}`)}\n`,
		);
		return 1;
	}
	if (flags.has("--discard")) {
		const landing = ["--squash", "--keep", "--json", "--message"].find((flag) => flags.has(flag) || values.has(flag));
		if (landing !== undefined) return usage(`--discard does not take ${landing}`);
		if (positional[0] === undefined) return usage("--discard needs a run id");
		return discard(positional[0], flags.has("--yes"), values.get("--plan"));
	}
	const act = () => landOrList(positional[0], flags, values);
	try {
		return await (flags.has("--yes") ? withTaskLandLock(process.cwd(), act) : act());
	} catch (error) {
		process.stderr.write(
			`pancode fleet land: ${sanitizeCallTargetText(error instanceof Error ? error.message : String(error))}\n`,
		);
		return 1;
	}
}

async function landOrList(
	ref: string | undefined,
	flags: ReadonlySet<string>,
	values: ReadonlyMap<string, string>,
): Promise<number> {
	const cwd = process.cwd();
	if (ref === undefined) {
		const tasks = listLandableTasks(cwd, parentsFor(cwd));
		if (flags.has("--json")) process.stdout.write(`${JSON.stringify({ tasks }, null, 2)}\n`);
		else if (tasks.length === 0) process.stdout.write("No task branches to land.\n");
		else {
			for (const task of tasks) {
				const holds = [`${task.commits ?? "?"} commit(s)`];
				if (task.uncommitted !== null && task.uncommitted > 0) holds.push(`${task.uncommitted} uncommitted path(s)`);
				if (task.ignored.length > 0) holds.push(`${task.ignored.length} file(s) Git ignores`);
				process.stdout.write(
					`${sanitizeCallTargetText(task.runId)}  ${sanitizeCallTargetText(task.state)}  ${holds.join(", ")}  worktree ${task.worktreePresent ? "present" : "gone"}  ${sanitizeBounded(task.reason, DETAIL_MAX_WIDTH)}\n`,
				);
			}
			process.stdout.write("Preview one: pancode fleet land <run id>; drop one: pancode fleet land <run id> --discard\n");
		}
		return 0;
	}
	const mode: TaskLandMode = flags.has("--squash") ? "squash" : "merge";
	const root = cwd;
	const parents = parentsFor(root);
	const plan = planTaskLand({ root, ref, mode, ...(parents ? { allowedParents: parents } : {}) });
	if (flags.has("--json")) {
		const { worktree, leftOut, ...rest } = plan;
		process.stdout.write(
			`${JSON.stringify({ ...rest, worktree: worktree?.path ?? null, leftOut: [...leftOut.keys()] }, null, 2)}\n`,
		);
	} else {
		const how = plan.alreadyLanded
			? "already landed"
			: plan.mode === "squash"
				? "squash into one commit"
				: plan.fastForward
					? "fast-forward"
					: "merge commit";
		process.stdout.write(
			`${sanitizeCallTargetText(plan.branch)} onto ${sanitizeCallTargetText(plan.destination)} (${how}), plan ${plan.planId}\n`,
		);
		for (const line of plan.commits) process.stdout.write(`  ${sanitizeBounded(line, DETAIL_MAX_WIDTH)}\n`);
		if (plan.uncommitted > 0)
			process.stdout.write(
				`  plus ${plan.uncommitted} uncommitted path(s) in ${plan.worktree !== null ? sanitizeCallTargetText(plan.worktree.path) : ""}\n`,
			);
		if (plan.leftOut.size > 0)
			process.stdout.write(
				`  ${plan.leftOut.size} file(s) the run's commit left out do not land and go with the worktree: ${sanitizeBounded([...plan.leftOut.keys()].join(", "), DETAIL_MAX_WIDTH)}\n`,
			);
		process.stdout.write(`  changes: ${plan.changed}\n`);
		if (plan.refusal !== null) process.stdout.write(`  cannot land: ${sanitizeCallTargetText(plan.refusal)}\n`);
	}
	if (plan.refusal !== null) return 1;
	const expected = values.get("--plan");
	if (expected !== undefined && expected !== plan.planId) {
		process.stderr.write(
			`pancode fleet land: the landing changed since plan ${sanitizeCallTargetText(expected)} (now ${plan.planId}); preview it again\n`,
		);
		return 1;
	}
	// With --json, stdout holds only the plan so a caller can parse it.
	const notes = flags.has("--json") ? process.stderr : process.stdout;
	const { runResult } = keptTaskRun(openRunRegistry().list(), plan.runId);
	for (const clause of unavailableHostChecks(runResult?.hostVerification?.checks))
		notes.write(`Not verified: ${sanitizeCallTargetText(clause)}.\n`);
	if (!flags.has("--yes")) {
		notes.write(
			`Land it: pancode fleet land ${plan.runId} --yes --plan ${plan.planId}${mode === "squash" ? " --squash" : ""}\n`,
		);
		return 0;
	}
	const message = values.get("--message");
	// No session installed `integrations.git` in this process, and the landing commit's author follows it.
	configureGitCommitAttribution(readSettings().integrations.git);
	const remote = taskWorktreeRemote(plan.root, plan.runId);
	const result = await executeTaskLand(plan, {
		...(message !== undefined ? { message } : {}),
		keep: flags.has("--keep"),
		deferWikiOffer: true,
	});
	recordRunLanding(plan.runId, result.landing);
	const destination = sanitizeCallTargetText(plan.destination);
	notes.write(
		`${result.landed !== null ? `Landed ${result.landed.slice(0, 9)} on ${destination}` : `Nothing new to land on ${destination}`}; ${sanitizeCallTargetText(result.detail)}.\n`,
	);
	// --keep keeps the task's worktrees for more work, the one on its host included.
	const stayed = flags.has("--keep") ? null : await releaseKeptRemoteTaskWorktree(plan.worktree, remote);
	if (stayed !== null) notes.write(`Note: ${sanitizeCallTargetText(stayed)}.\n`);
	if (!flags.has("--json") && result.wikiLanding != null) {
		try {
			const offer = await evaluateWikiLandingOffer(result.wikiLanding);
			if (offer !== null) notes.write(`${offer.message}\n`);
		} catch {
			// Post-landing offer is advisory; never fail a completed landing.
		}
	}
	return 0;
}

async function discard(ref: string, confirmed: boolean, expected: string | undefined): Promise<number> {
	try {
		const root = process.cwd();
		const target = planDiscardTarget(root, ref, parentsFor(root));
		if (target.kind === "compete") {
			const { plan: compete } = target;
			const refsText =
				compete.archiveRefs.length > 0
					? compete.archiveRefs.map(sanitizeCallTargetText).join(", ")
					: "refs/pancode/compete/";
			const group = sanitizeCallTargetText(compete.group);
			if (!confirmed) {
				const branches = compete.branches.map(sanitizeCallTargetText).join(", ") || "no branches";
				process.stdout.write(
					`discard compete group ${group} without landing (${branches}); code will be archived under ${refsText}\n`,
				);
				process.stdout.write(`  worktree dir ${sanitizeCallTargetText(compete.ownership.directory)}\n`);
				process.stdout.write(`Discard it: pancode fleet land ${group} --discard --yes\n`);
				return 0;
			}
			const left = await cleanupCompeteGroup(compete.ownership);
			process.stdout.write(
				`Discarded compete group ${group} (archived under ${refsText}); branch and worktree removed${left !== null ? `; ${sanitizeCallTargetText(left)}` : ""}.\n`,
			);
			return 0;
		}
		const { plan } = target;
		if (!confirmed) {
			process.stdout.write(`discard ${sanitizeCallTargetText(plan.branch)} without landing it, plan ${plan.planId}\n`);
			for (const line of plan.commits) process.stdout.write(`  ${sanitizeBounded(line, DETAIL_MAX_WIDTH)}\n`);
			if (plan.worktree !== null)
				process.stdout.write(
					`  worktree ${sanitizeCallTargetText(plan.worktree.path)}${plan.uncommitted > 0 ? ` with ${plan.uncommitted} uncommitted path(s)` : ""}\n`,
				);
			if (target.ignoredPaths.length > 0)
				process.stdout.write(
					`  gitignored paths that will be deleted: ${target.ignoredPaths.map(sanitizeCallTargetText).join(", ")}\n`,
				);
			process.stdout.write(`Discard it: pancode fleet land ${plan.runId} --discard --yes --plan ${plan.planId}\n`);
			return 0;
		}
		if (expected !== undefined && expected !== plan.planId) {
			process.stderr.write(
				`pancode fleet land: the task changed since plan ${sanitizeCallTargetText(expected)} (now ${plan.planId}); preview it again\n`,
			);
			return 1;
		}
		const remote = taskWorktreeRemote(plan.root, plan.runId);
		const discarded = discardTaskLandResult(plan);
		if (!discarded.ok) throw new Error(discarded.reason);
		process.stdout.write(`Discarded ${plan.runId}: ${sanitizeCallTargetText(discarded.summary)}.\n`);
		const stayed = await releaseKeptRemoteTaskWorktree(plan.worktree, remote);
		if (stayed !== null) process.stdout.write(`Note: ${sanitizeCallTargetText(stayed)}.\n`);
		return 0;
	} catch (error) {
		process.stderr.write(
			`pancode fleet land: ${sanitizeCallTargetText(error instanceof Error ? error.message : String(error))}\n`,
		);
		return 1;
	}
}

function usage(message: string): number {
	process.stderr.write(`pancode fleet land: ${sanitizeCallTargetText(message)}\n${HELP}`);
	return 2;
}
