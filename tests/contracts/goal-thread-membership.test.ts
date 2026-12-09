// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepEqual, equal, match, throws } from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pancodeStatePath } from "../../src/core/xdg.js";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import { appendTurn, resumeSessionState, startSession } from "../../src/domains/session/manager.js";
import {
	attachToMemberGoal,
	editMemberGoal,
	effectiveThreadId,
	GoalChangedError,
	listGoalMembers,
	moveGoalMember,
	requireJoinableThread,
	threadForMember,
	threadSettingsLayer,
} from "../../src/domains/session/thread-store.js";
import { forkSessionAtRest } from "../../src/domains/session/tree/fork.js";
import { readSessionMeta, sessionPaths } from "../../src/engine/session.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

const threadsDir = () => join(pancodeStatePath(), "threads");
const ref = (meta: SessionMeta) => {
	const thread = threadForMember(meta);
	return { sessionId: meta.id, threadId: thread.id, revision: thread.revision };
};
const onDisk = (id: string) => readSessionMeta(id) as SessionMeta;

it("reads a legacy singleton without writes; a fork and a restart keep the founding goal", async (t) => {
	const { dir } = await isolatePancodeEnvForTest(t, "goal-fork-");
	const parent = startSession({ cwd: dir });
	appendTurn(parent, { parentId: null, kind: "user", payload: "Make uploads resumable" });
	await parent.writer.close();
	const metaMtime = statSync(sessionPaths(parent.meta).meta).mtimeMs;
	const goal = threadForMember(onDisk(parent.meta.id));
	deepEqual([goal.id, goal.revision, goal.disposition], [`t_${parent.meta.id}`, 0, "open"]);
	// Members carry the listing's enrichment, so an unnamed goal can fall back to its founder's first ask.
	equal(listGoalMembers().find((m) => m.id === parent.meta.id)?.firstMessagePreview, "Make uploads resumable");
	equal(existsSync(threadsDir()), false);
	equal(statSync(sessionPaths(parent.meta).meta).mtimeMs, metaMtime);

	const { next } = forkSessionAtRest(parent.meta.id);
	await next.writer.close();
	equal(onDisk(next.meta.id).threadId, goal.id);
	equal(statSync(threadsDir()).mode & 0o777, 0o700);
	equal(threadForMember(onDisk(next.meta.id)).revision, 1);
	equal(onDisk(parent.meta.id).threadId, undefined);
	const resumed = resumeSessionState(next.meta.id).state;
	await resumed.writer.close();
	deepEqual([onDisk(next.meta.id).threadId, onDisk(next.meta.id).parentSessionId], [goal.id, parent.meta.id]);
});

it("keeps old membership when the pointer was never published, and refuses a dangling explicit pointer", async (t) => {
	const { dir } = await isolatePancodeEnvForTest(t, "goal-crash-");
	const source = startSession({ cwd: dir });
	const target = startSession({ cwd: dir });
	await Promise.all([source.writer.close(), target.writer.close()]);
	// The header is published; a crash here, before the pointer, leaves the source where it was.
	const to = attachToMemberGoal(onDisk(target.meta.id));
	equal(effectiveThreadId(onDisk(source.meta.id)), `t_${source.meta.id}`);
	const member = startSession({ cwd: dir, threadId: requireJoinableThread(to) });
	await member.writer.close();
	unlinkSync(join(threadsDir(), `${to}.json`));
	throws(() => threadForMember(onDisk(member.meta.id)), /is missing; a session points at it/);
	throws(() => requireJoinableThread(to), /is missing/);
	// A healthy goal stays readable beside the broken one.
	equal(threadForMember(onDisk(source.meta.id)).id, `t_${source.meta.id}`);
});

it("lets exactly one of two processes move a member from the same observation", async (t) => {
	const { dir } = await isolatePancodeEnvForTest(t, "goal-race-");
	const source = startSession({ cwd: dir });
	const targets = [startSession({ cwd: dir }), startSession({ cwd: dir })];
	await Promise.all([source, ...targets].map((s) => s.writer.close()));
	const store = pathToFileURL(resolve("src/domains/session/thread-store.ts")).href;
	const code = `const { moveGoalMember } = await import(${JSON.stringify(store)});
const [from, to] = JSON.parse(process.argv[1]);
moveGoalMember(from, to, true);`;
	const from = ref(onDisk(source.meta.id));
	const results = await Promise.allSettled(
		targets.map((target) =>
			promisify(execFile)(process.execPath, [
				"--import",
				"tsx",
				"--input-type=module",
				"-e",
				code,
				JSON.stringify([from, ref(onDisk(target.meta.id))]),
			]),
		),
	);
	const won = results.findIndex((r) => r.status === "fulfilled");
	equal(results.filter((r) => r.status === "fulfilled").length, 1);
	match(String(results.find((r) => r.status === "rejected")?.reason), /Goal membership changed/);
	equal(onDisk(source.meta.id).threadId, `t_${targets[won]?.meta.id}`);
});

it("moves a session this process holds through its writer, and refuses stale and last-member moves", async (t) => {
	const { dir } = await isolatePancodeEnvForTest(t, "goal-owned-");
	const live = startSession({ cwd: dir });
	const other = startSession({ cwd: dir });
	await other.writer.close();
	throws(() => moveGoalMember(ref(live.meta), ref(onDisk(other.meta.id)), false), /last session/);
	const stale = ref(live.meta);
	editMemberGoal(stale, { kind: "goal", goal: "Cut cold start" });
	throws(() => editMemberGoal(stale, { kind: "rename", title: "late" }), GoalChangedError);
	moveGoalMember(ref(live.meta), ref(onDisk(other.meta.id)), true);
	equal(live.meta.threadId, `t_${other.meta.id}`);
	await live.writer.close();
	equal(onDisk(live.meta.id).threadId, `t_${other.meta.id}`);
	// The emptied goal keeps its header: nothing is deleted.
	equal(JSON.parse(readFileSync(join(threadsDir(), `t_${live.meta.id}.json`), "utf8")).goal, "Cut cold start");
});

it("homes an implicit goal in its cwd, written only when first materialized; folders and config edit under the lock", async (t) => {
	const { dir } = await isolatePancodeEnvForTest(t, "goal-folders-");
	const home = join(realpathSync(dir), "home");
	const extra = join(realpathSync(dir), "extra");
	const elsewhere = join(realpathSync(dir), "elsewhere");
	for (const folder of [home, extra, elsewhere]) mkdirSync(folder);
	const s = startSession({ cwd: home });
	const mover = startSession({ cwd: elsewhere });
	await Promise.all([s.writer.close(), mover.writer.close()]);
	const member = onDisk(s.meta.id);
	const synthetic = threadForMember(member);
	deepEqual([synthetic.revision, synthetic.resources], [0, { folders: [home] }]);
	equal(existsSync(join(threadsDir(), `${synthetic.id}.json`)), false);

	const attached = editMemberGoal(ref(member), { kind: "attach", folder: extra });
	deepEqual([attached.revision, attached.resources?.folders], [1, [home, extra]]);
	equal(JSON.parse(readFileSync(join(threadsDir(), `${attached.id}.json`), "utf8")).resources.folders[0], home);
	throws(() => editMemberGoal({ ...ref(member), revision: 0 }, { kind: "detach", folder: extra }), GoalChangedError);
	const missing = join(home, "missing");
	throws(() => editMemberGoal(ref(member), { kind: "attach", folder: missing }), new RegExp(missing));
	throws(() => editMemberGoal(ref(member), { kind: "attach", folder: join(dir, "state") }), /PanCode's own folders/);
	throws(() => editMemberGoal(ref(member), { kind: "config", config: { autonomy: "max" as never } }), /autonomy/);
	equal(editMemberGoal(ref(member), { kind: "config", config: { autonomy: "default" } }).config?.autonomy, "default");

	// A session moved in from another folder gains the attached folder as a root, never the goal's home.
	moveGoalMember(ref(onDisk(mover.meta.id)), ref(member), true);
	deepEqual(threadSettingsLayer(onDisk(mover.meta.id), elsewhere)?.roots, [extra]);
	deepEqual(threadSettingsLayer(member, home)?.roots, [extra]);

	// A goal saved without folders is homed in its founder's folder, whoever edits it.
	const file = join(threadsDir(), `${attached.id}.json`);
	const { resources: _resources, ...bare } = JSON.parse(readFileSync(file, "utf8"));
	writeFileSync(file, JSON.stringify(bare));
	const from = onDisk(mover.meta.id);
	deepEqual(editMemberGoal(ref(from), { kind: "attach", folder: extra }).resources, { folders: [home, extra] });

	editMemberGoal(ref(member), { kind: "detach", folder: home });
	deepEqual(editMemberGoal(ref(member), { kind: "detach", folder: extra }).resources, { folders: [] });
	symlinkSync(extra, join(home, "link"));
	deepEqual(editMemberGoal(ref(member), { kind: "attach", folder: join(home, "link") }).resources, { folders: [extra] });
});
