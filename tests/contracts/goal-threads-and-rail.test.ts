// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { deepEqual, deepStrictEqual, equal, match, notStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { pancodeStatePath } from "../../src/core/xdg.js";
import type { AgentListing } from "../../src/domains/agentives/index.js";
import { type EvidenceCommandRunner, readThreadEvidence } from "../../src/domains/dispatch/thread-evidence.js";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import {
	editMemberGoal as editMemberGoal_1,
	effectiveThreadId as effectiveThreadId_2,
	moveGoalMember as moveGoalMember_3,
	type SessionContract,
	threadForMember as threadForMember_4,
} from "../../src/domains/session/index.js";
import { appendTurn, resumeSessionState, startSession } from "../../src/domains/session/manager.js";
import type {
	Evidence,
	Signals,
	Thread,
	ThreadLinks,
	ThreadRow,
	ThreadRun,
} from "../../src/domains/session/thread-contract.js";
import { projectThread } from "../../src/domains/session/thread-projection.js";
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
import { findSessionDir, readSessionMeta, sessionPaths } from "../../src/engine/session.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import type { DispatchBoardRow } from "../../src/interactive/dispatch-row-model.js";
import { isWithin, moveToTrash, planTrash, trashRefusal } from "../../src/interactive/folder-rail-ops.js";
import { createHomeSource } from "../../src/interactive/home-rail-actions.js";
import type { SidebarNavController } from "../../src/interactive/sidebar-nav.js";
import {
	buildSidebarNavSnapshot,
	type SidebarMenuAction,
	type SidebarNavSnapshot,
} from "../../src/interactive/sidebar-nav-model.js";
import { createSidebarRail } from "../../src/interactive/sidebar-rail.js";
import { createThreadHeader } from "../../src/interactive/thread-header.js";
import type { OperatorMemoryStorePort } from "../../src/session-control/operator-memory.js";
import { createSemanticSessionTitleController } from "../../src/session-control/semantic-session-title.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

describe("goal-thread-git", () => {
	const member = { id: "s1", cwd: "/w", createdAt: "2026-12-09T00:00:00.000Z" } as SessionMeta;
	const thread = (links: ThreadLinks): Thread => ({
		version: 1,
		id: "t_s1",
		goal: "Ship uploads",
		title: null,
		titleSource: "provisional",
		disposition: "open",
		revision: 1,
		createdAt: member.createdAt,
		updatedAt: member.createdAt,
		links,
	});
	const evidence = (links: ThreadLinks, deps = {}) =>
		readThreadEvidence(thread(links), [member], new AbortController().signal, deps);

	it("a linked branch is shipped only when it advanced past its start and its tip reached the target", async (t) => {
		const repo = realpathSync(mkdtempSync(join(tmpdir(), "goal-git-")));
		t.after(() => rmSync(repo, { recursive: true, force: true }));
		const git = (...args: string[]) =>
			execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-C", repo, ...args], { encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		git("config", "user.email", "fixture@example.invalid");
		git("config", "user.name", "Fixture");
		git("commit", "-q", "--allow-empty", "-m", "base");
		const startOid = git("rev-parse", "HEAD");
		git("branch", "topic");
		const local = { worktree: repo, branch: "refs/heads/topic", targetRef: "refs/heads/main", startOid };

		deepStrictEqual((await evidence({ local })).git, "neutral", "equal at the baseline is no proof");
		git("checkout", "-q", "topic");
		git("commit", "-q", "--allow-empty", "-m", "work");
		git("checkout", "-q", "main");
		const unmerged = await evidence({ local });
		deepStrictEqual([unmerged.git, unmerged.reasons], ["neutral", ["branch topic not merged into main"]]);
		git("merge", "-q", "--ff-only", "topic");
		deepStrictEqual(await evidence({ local }), {
			plan: "unknown",
			git: "shipped",
			reasons: ["branch topic merged into main"],
		});
		git("branch", "-q", "-D", "topic");
		strictEqual((await evidence({ local })).git, "unknown", "a deleted topic is unknown, not shipped");
		strictEqual((await evidence({ local: { ...local, worktree: join(repo, "gone") } })).git, "unknown");
	});

	it("reads only the linked PR or issue through a stubbed gh, and unknown never reads as success", async () => {
		const calls: string[][] = [];
		const stub =
			(view: object | null, exitCode = 0): EvidenceCommandRunner =>
			async (_file, args) => {
				calls.push([...args]);
				return { exitCode, stdout: view === null ? "" : JSON.stringify(view) };
			};
		const pr = { host: "github.com", owner: "o", repo: "r", kind: "pr", number: 12 } as const;
		const read = async (forge: NonNullable<ThreadLinks["forge"]>, run: EvidenceCommandRunner) =>
			(await evidence({ forge }, { run, findGh: () => "/bin/gh", env: {} })).git;

		strictEqual(await read(pr, stub({ state: "MERGED", mergedAt: "2026-12-01T00:00:00Z" })), "shipped");
		deepStrictEqual(calls[0], [
			"pr",
			"view",
			"12",
			"--repo",
			"github.com/o/r",
			"--json",
			"state,mergedAt,isDraft,reviewDecision,reviewRequests",
		]);
		strictEqual(await read(pr, stub({ state: "OPEN", isDraft: false, reviewDecision: "REVIEW_REQUIRED" })), "review");
		strictEqual(await read(pr, stub({ state: "OPEN", isDraft: true, reviewDecision: "REVIEW_REQUIRED" })), "neutral");
		strictEqual(await read(pr, stub({ state: "OPEN", isDraft: false, reviewDecision: "APPROVED" })), "neutral");
		strictEqual(await read(pr, stub({ state: "CLOSED", mergedAt: null })), "neutral");
		strictEqual(await read(pr, stub(null, 1)), "unknown", "missing auth or network is unknown");
		const issue = { ...pr, kind: "issue" } as const;
		strictEqual(await read(issue, stub({ state: "CLOSED", stateReason: "COMPLETED" })), "shipped");
		strictEqual(await read(issue, stub({ state: "CLOSED", stateReason: "NOT_PLANNED" })), "neutral");
		const before = calls.length;
		strictEqual(await read({ ...pr, host: "forge.example.invalid" }, stub({ state: "MERGED" })), "unknown");
		strictEqual(calls.length, before, "an unlisted host is never asked");
		strictEqual((await evidence({ forge: pr }, { findGh: () => null })).git, "unknown");
	});

	it("a PR awaiting review needs the operator; a shipped link settles; neither overrides an outstanding request", () => {
		const project = (git: Evidence["git"], waiting: string[] = []) =>
			projectThread(thread({}), [member], {
				currentId: null,
				live: new Set(),
				waiting: new Set(waiting),
				runs: [],
				evidence: { plan: "unknown", git, reasons: git === "unknown" ? [] : [`PR o/r#12 ${git}`] },
			});
		deepStrictEqual(
			["review", "shipped", "neutral", "unknown"].map((git) => project(git as Evidence["git"]).state),
			["Needs you", "Settled", "Parked", "Parked"],
		);
		strictEqual(project("shipped").reason, "Settled: PR o/r#12 shipped");
		strictEqual(project("shipped", ["s1"]).reason, "Needs you: 1 session waiting");
	});
});

describe("goal-thread-membership", () => {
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
		deepEqual(editMemberGoal(ref(member), { kind: "attach", folder: join(home, "link") }).resources, {
			folders: [extra],
		});
	});
});

describe("goal-thread-projection", () => {
	const editMemberGoal = editMemberGoal_1;
	const effectiveThreadId = effectiveThreadId_2;
	const moveGoalMember = moveGoalMember_3;
	const threadForMember = threadForMember_4;
	const idle = (overrides: Partial<Signals> = {}): Signals => ({
		currentId: null,
		live: new Set(),
		waiting: new Set(),
		runs: [],
		evidence: { plan: "unknown", git: "unknown", reasons: [] },
		...overrides,
	});
	const meta = (id: string) => readSessionMeta(id) as SessionMeta;
	const ref = (id: string) => {
		const member = meta(id);
		return { sessionId: id, threadId: effectiveThreadId(member), revision: threadForMember(member).revision };
	};

	async function closedSession(cwd: string, ask: string): Promise<string> {
		const state = startSession({ cwd });
		appendTurn(state, { parentId: null, kind: "user", payload: ask });
		await state.writer.close();
		return state.meta.id;
	}

	/** A titler over a real at-rest session whose one model call resolves when the test says so. */
	function titler(sessionId: string) {
		let resolve: (text: string) => void = () => {};
		const store = {
			titleModelClient: () => ({
				complete: () => new Promise<{ text: string }>((r) => (resolve = (text) => r({ text }))),
			}),
		} as unknown as OperatorMemoryStorePort;
		const session = { current: () => meta(sessionId), setName: () => {} } as unknown as SessionContract;
		const controller = createSemanticSessionTitleController({ store, session, bus: createTelemetryHub(), debounceMs: 0 });
		return {
			async start(prompt: string) {
				controller.onOperatorTurn(prompt);
				await new Promise<void>((r) => setImmediate(r));
			},
			async finish(title: string) {
				resolve(JSON.stringify({ title }));
				await new Promise<void>((r) => setTimeout(r, 0));
				controller.dispose();
			},
		};
	}

	it("a late semantic title names only the founder's untouched goal, never after a rename or a move", async (t) => {
		const { dir } = await isolatePancodeEnvForTest(t, "goal-title-");
		const founder = await closedSession(dir, "Make uploads resumable");
		const fresh = titler(founder);
		await fresh.start("Make uploads resumable");
		await fresh.finish("Resumable uploads");
		deepStrictEqual(
			[threadForMember(meta(founder)).title, threadForMember(meta(founder)).titleSource],
			["Resumable uploads", "semantic"],
		);

		const renamed = await closedSession(dir, "Cut cold start");
		const late = titler(renamed);
		await late.start("Cut cold start");
		editMemberGoal(ref(renamed), { kind: "rename", title: "Boot under 300ms" });
		await late.finish("Cold start work");
		deepStrictEqual(
			[threadForMember(meta(renamed)).title, threadForMember(meta(renamed)).titleSource],
			["Boot under 300ms", "user"],
		);

		const moved = await closedSession(dir, "Replace the exporter");
		const away = titler(moved);
		await away.start("Replace the exporter");
		moveGoalMember(ref(moved), ref(founder), true);
		await away.finish("Exporter rewrite");
		strictEqual(effectiveThreadId(meta(moved)), `t_${founder}`);
		strictEqual(threadForMember(meta(founder)).title, "Resumable uploads", "the destination goal keeps its title");
		const { threadId: _destination, ...singleton } = meta(moved);
		strictEqual(threadForMember(singleton).title, null, "the source goal keeps its title too");
	});

	it("archive and restore change the goal's state only; its sessions and transcripts stay intact", async (t) => {
		const { dir } = await isolatePancodeEnvForTest(t, "goal-archive-");
		const id = await closedSession(dir, "Ship resumable uploads");
		const transcript = join(findSessionDir(id), "current.jsonl");
		const before = readFileSync(transcript);
		const archived = editMemberGoal(ref(id), { kind: "disposition", value: "archived" });
		strictEqual(projectThread(archived, [meta(id)], idle()).state, "Archived");
		strictEqual(
			projectThread(archived, [meta(id)], idle({ live: new Set([id]) })).state,
			"Active",
			"late live work is never hidden behind an archive",
		);
		const restored = editMemberGoal(ref(id), { kind: "disposition", value: "parked" });
		deepStrictEqual(projectThread(restored, [meta(id)], idle()).state, "Parked");
		deepStrictEqual(readFileSync(transcript), before);
		strictEqual(meta(id).id, id);
	});

	it("live and history copies of a run count once, and a plan root counts once with its steps", () => {
		const member = { id: "s1", cwd: "/w", createdAt: "2026-12-09T00:00:00.000Z" } as SessionMeta;
		const run = (runId: string, extra: Partial<ThreadRun>): ThreadRun => ({
			runId,
			sessionId: "s1",
			live: false,
			needsYou: false,
			completed: false,
			...extra,
		});
		const runs = [
			run("w1", { live: true }),
			run("w1", { completed: true }),
			run("fleet-1", { rootId: "fleet-1", live: true, steps: { done: 2, total: 4 } }),
			run("fleet-1", { rootId: "fleet-1", steps: { done: 1, total: 4 } }),
			run("st1", { rootId: "fleet-1", completed: true }),
			run("st2", { rootId: "fleet-1", completed: true }),
			run("st3", { rootId: "fleet-1", live: true }),
			run("w2", { completed: true }),
			run("x", { sessionId: "other", live: true, needsYou: true }),
		];
		const thread = {
			version: 1,
			id: "t_s1",
			goal: null,
			title: null,
			titleSource: "provisional",
			disposition: "open",
			revision: 0,
			createdAt: member.createdAt,
			updatedAt: member.createdAt,
		} as const;
		const row = projectThread(thread, [member], idle({ runs }));
		deepStrictEqual(
			[row.state, row.reason, row.activeRuns, row.completedRuns, row.steps],
			["Active", "Active: 1 worker running", 1, 2, { done: 2, total: 4 }],
		);
	});
});

describe("sidebar-rail-goals", () => {
	const CWD = "/workspace/repo";
	const NOW = "2026-12-09T10:00:00.000Z";

	function makeMeta(id: string, overrides: Partial<SessionMeta> = {}): SessionMeta {
		return {
			id,
			cwd: CWD,
			cwdHash: "hash",
			createdAt: NOW,
			endedAt: NOW,
			model: null,
			connection: null,
			pancodeVersion: "0.9.9-rc.1",
			piMonoVersion: "1.8.0",
			platform: "linux",
			nodeVersion: "v24.0.0",
			sessionFormatVersion: 2,
			...overrides,
		};
	}

	function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
		return {
			version: 1,
			id: `t_${id}`,
			goal: null,
			title: null,
			titleSource: "provisional",
			disposition: "open",
			revision: 0,
			createdAt: NOW,
			updatedAt: NOW,
			...overrides,
		};
	}

	function makeGoalEntry(
		id: string,
		options: {
			title?: string;
			state?: ThreadRow["state"];
			reason?: string;
			current?: boolean;
			members?: readonly SessionMeta[];
			folders?: readonly string[];
			steps?: ThreadRow["steps"];
			activeRuns?: number;
			thread?: Partial<Thread>;
			links?: ThreadLinks;
		} = {},
	): { row: ThreadRow; thread: Thread; links?: ThreadLinks } {
		const members = options.members ?? [makeMeta(id)];
		const thread = makeThread(id, {
			...(options.links ? { links: options.links } : {}),
			...options.thread,
		});
		const row: ThreadRow = {
			id: thread.id,
			revision: thread.revision,
			title: options.title ?? id,
			state: options.state ?? "Parked",
			reason: options.reason ?? options.state ?? "Parked",
			current: options.current ?? false,
			sessionId: members[0]?.id ?? id,
			members,
			folders: options.folders ?? [CWD],
			activeRuns: options.activeRuns ?? 0,
			completedRuns: 0,
			steps: options.steps ?? null,
		};
		return { row, thread, ...(options.links ? { links: options.links } : {}) };
	}

	function makeNav(getSnapshot: () => SidebarNavSnapshot, actions: SidebarMenuAction[]): SidebarNavController {
		return {
			readSnapshot: async () => getSnapshot(),
			inspectRun: () => ({ status: "unavailable", reason: "test" }),
			openSettings: () => ({ status: "unavailable", reason: "test" }),
			runAction: async (action) => {
				actions.push(action);
				return { kind: "goal", outcome: { status: "done" } };
			},
		};
	}

	function plain(lines: readonly string[]): string[] {
		return lines.map((line) => stripTerminalSequences(line));
	}

	it("renders collapsed non-current goals as strictly one row while keeping current and expanded goals expandable", async () => {
		const currentGoal = makeGoalEntry("cur", {
			title: "Current work",
			state: "Active",
			reason: "Active: current session",
			current: true,
			thread: { title: "Current work", titleSource: "user", revision: 1 },
		});
		const parkedGoal = makeGoalEntry("parked", {
			title: "Parked goal",
			state: "Parked",
			reason: "Parked",
			folders: [CWD, "/workspace/other"],
			steps: { done: 1, total: 3 },
			thread: { title: "Parked goal", titleSource: "user", revision: 1 },
		});
		const expanded = new Set<string>();
		const actions: SidebarMenuAction[] = [];
		const buildSnap = (): SidebarNavSnapshot =>
			buildSidebarNavSnapshot({
				currentCwd: CWD,
				currentSession: currentGoal.row.members[0] ?? null,
				settingsAvailable: true,
				runSelectionAvailable: true,
				rows: [],
				goals: [currentGoal, parkedGoal],
				expandedGoals: expanded,
			});

		const rail = createSidebarRail({
			initialExpanded: true,
			getNav: () => makeNav(buildSnap, actions),
			canInteract: () => true,
			getTerminalColumns: () => 140,
			getViewportRows: () => 28,
			requestRender: () => {},
		});
		try {
			await rail.refresh();
			const collapsedLines = plain(rail.component.render(28));
			ok(collapsedLines.some((line) => line.includes("Current work")));
			ok(collapsedLines.some((line) => line.includes("repo · idle")));
			const parkedIndex = collapsedLines.findIndex((line) => line.includes("Parked goal"));
			ok(parkedIndex >= 0);
			// Strictly one row for collapsed non-current goal: no Parked detail row and no steps/folders sub-row.
			ok(!collapsedLines.some((line) => line.includes("Parked") && !line.includes("Parked goal")));
			ok(!collapsedLines.some((line) => line.includes("2 folders")));
			ok(!collapsedLines.some((line) => line.includes("1/3 goal steps")));

			// Expanding the non-current goal reveals its detail, facts, and member session.
			expanded.add(parkedGoal.row.id);
			await rail.refresh();
			const expandedLines = plain(rail.component.render(28));
			ok(expandedLines.some((line) => line.includes("2 folders") && line.includes("1/3")));
			ok(parkedGoal.row.members[0] !== undefined);
			ok(expandedLines.some((line) => line.includes("parked")));

			// Keyboard Space on a focused goal row dispatches toggle-goal while keeping focus on the rail.
			expanded.delete(parkedGoal.row.id);
			await rail.refresh();
			rail.component.render(28);
			ok(rail.focus());
			rail.component.render(28);
			// Walk down until the Parked goal row is selected.
			for (let i = 0; i < 10; i += 1) {
				if (rail.focusHint().extra?.includes("Space details") && rail.focusHint().enter === "open") {
					// Step onto the second goal row if on the first.
					const beforeActions = actions.length;
					ok(rail.handleFocusKey(" "));
					strictEqual(actions.length, beforeActions + 1);
					strictEqual(actions.at(-1)?.kind, "toggle-goal");
					ok(rail.isFocused());
					break;
				}
				rail.handleFocusKey("\x1b[B");
			}
			ok(actions.some((action) => action.kind === "toggle-goal"));
		} finally {
			rail.dispose();
		}
	});

	it("never renders double ellipses on clipped goal or fleet run rows and keeps inline menus keyboard- and right-click-reachable", async () => {
		const longGoal = makeGoalEntry("long", {
			title: "Implement a very long goal title that definitely clips inside the rail",
			state: "Parked",
			thread: {
				title: "Implement a very long goal title that definitely clips inside the rail",
				titleSource: "user",
				revision: 1,
			},
		});
		const longRun: DispatchBoardRow = {
			runId: "run-1",
			agentId: "coder",
			runtimeKind: "http",
			runtimeId: "local",
			connectionId: "conn-1",
			wireModelId: "model-1",
			status: "running",
			startedAtMs: Date.now(),
			elapsedMs: 1000,
			usage: { kind: "unavailable" },
			ttft: null,
			lastContextTokens: null,
			taskSummary: "Verify a very long worker task summary that clips cleanly inside the rail",
		};
		const actions: SidebarMenuAction[] = [];
		const snap = buildSidebarNavSnapshot({
			currentCwd: CWD,
			currentSession: null,
			settingsAvailable: true,
			runSelectionAvailable: true,
			rows: [longRun],
			goals: [longGoal],
		});

		const rail = createSidebarRail({
			initialExpanded: true,
			getNav: () => makeNav(() => snap, actions),
			canInteract: () => true,
			getTerminalColumns: () => 140,
			getViewportRows: () => 28,
			requestRender: () => {},
		});
		try {
			await rail.refresh();
			const lines = plain(rail.component.render(28));
			const goalLine = lines.find((line) => line.includes("Implement a very"));
			const runLine = lines.find((line) => line.includes("Verify a very"));
			ok(goalLine !== undefined);
			ok(runLine !== undefined);
			// Clipped rows carry at most one ellipsis, never `… …`.
			strictEqual((goalLine.match(/…/gu) ?? []).length, 1, `unexpected ellipses in goal row: ${goalLine}`);
			strictEqual((runLine.match(/…/gu) ?? []).length, 1, `unexpected ellipses in run row: ${runLine}`);
			ok(!goalLine.includes("… …"));
			ok(!runLine.includes("… …"));

			// Keyboard `m` opens the inline menu on the focused goal row, and `focusHint` advertises it.
			ok(rail.focus());
			rail.component.render(28);
			let foundGoalStop = false;
			for (let i = 0; i < 10; i += 1) {
				const hint = rail.focusHint();
				if (hint.enter === "open") {
					foundGoalStop = true;
					ok(hint.extra?.includes("m menu"));
					ok(hint.extra?.includes("Space details"));
					ok(rail.handleFocusKey("m"));
					deepStrictEqual(rail.openMenu(), { kind: "goal", id: longGoal.row.id });
					strictEqual(rail.focusHint().escBack, true);
					const menuLines = plain(rail.component.render(28));
					ok(menuLines.some((line) => line.includes("Show details")));
					ok(menuLines.some((line) => line.includes("Rename")));
					// Esc closes the menu and stays focused on the rail.
					ok(rail.handleFocusKey("\x1b"));
					strictEqual(rail.openMenu(), null);
					ok(rail.isFocused());
					break;
				}
				rail.handleFocusKey("\x1b[B");
			}
			ok(foundGoalStop);

			// Right-click on the run row opens the run's inline menu too.
			const postCloseLines = plain(rail.component.render(28));
			const runRowY = postCloseLines.findIndex((line) => line.includes("Verify a very"));
			ok(runRowY >= 0);
			rail.component.handleMouse?.({
				type: "press",
				button: "right",
				x: 4,
				y: runRowY,
				screenX: 4,
				screenY: runRowY,
				width: 28,
				height: 28,
				shift: false,
				ctrl: false,
				alt: false,
			});
			deepStrictEqual(rail.openMenu(), { kind: "run", id: longRun.runId });
		} finally {
			rail.dispose();
		}
	});

	it("projects agent activity marks, ended children, foreign see-only menus, owned workers and open-idle goals", async () => {
		const currentMeta = makeMeta("cur", { endedAt: null });
		const endedMeta = makeMeta("child-ended", { cwd: "/workspace/notes", name: "Cleanup" });
		const openIdleGoal = {
			...makeGoalEntry("other-idle", { title: "Idle elsewhere", state: "Parked" }),
			openIdle: true,
		};
		const parkedGoal = makeGoalEntry("plain-parked", { title: "Truly parked", state: "Parked" });
		const endedGoal = makeGoalEntry("child-ended", {
			title: "Cleanup",
			state: "Parked",
			members: [endedMeta],
			folders: ["/workspace/notes"],
		});
		const listings: AgentListing[] = [
			{
				address: "session:child-ask",
				relation: "child",
				reachable: true,
				name: "Needs pick",
				cwd: "/workspace/notes",
				state: "awaiting-answer",
			},
			{
				address: "session:child-approve",
				relation: "child",
				reachable: true,
				name: "Needs ok",
				cwd: "/workspace/notes",
				state: "awaiting-approval",
			},
			{
				address: "session:child-work",
				relation: "child",
				reachable: true,
				name: "Working child",
				cwd: "/workspace/app",
				state: "working",
			},
			{
				address: "session:child-idle",
				relation: "child",
				reachable: true,
				name: "Idle child",
				cwd: "/workspace/app",
				state: "idle",
			},
			{
				address: "session:child-ended",
				relation: "child",
				reachable: true,
				state: "ended",
			},
			{
				address: "session:foreign-1",
				relation: "foreign",
				reachable: false,
				name: "Other Panos",
				cwd: "/workspace/homelab",
				state: "idle",
			},
		];
		const baseRun = (overrides: Partial<DispatchBoardRow>): DispatchBoardRow => ({
			runId: "run-own",
			sessionId: currentMeta.id,
			agentId: "coder",
			runtimeKind: "http",
			runtimeId: "local",
			connectionId: "conn-1",
			wireModelId: "model-1",
			status: "running",
			startedAtMs: Date.now(),
			elapsedMs: 1000,
			usage: { kind: "unavailable" },
			ttft: null,
			lastContextTokens: null,
			taskSummary: "Owned worker task",
			...overrides,
		});
		const snap = buildSidebarNavSnapshot({
			currentCwd: CWD,
			currentSession: currentMeta,
			settingsAvailable: true,
			runSelectionAvailable: true,
			rows: [
				baseRun({ runId: "run-own", status: "running" }),
				baseRun({ runId: "run-foreign", foreign: true }),
				baseRun({ runId: "run-other-session", sessionId: "someone-else" }),
			],
			goals: [openIdleGoal, parkedGoal, endedGoal],
			agents: { listings, tabsUnavailable: "not yet" },
		});

		const byAddr = new Map(snap.agents.map((agent) => [agent.address, agent]));
		// 1. Activity states map to rail marks.
		strictEqual(byAddr.get("session:child-ask")?.mark, "needs");
		strictEqual(byAddr.get("session:child-approve")?.mark, "needs");
		strictEqual(byAddr.get("session:child-work")?.mark, "live");
		strictEqual(byAddr.get("session:child-idle")?.mark, "idle");

		// 2. Ended child gets the settled (check) mark and recovers folder/name from goal membership.
		const ended = byAddr.get("session:child-ended");
		strictEqual(ended?.mark, "settled");
		strictEqual(ended?.label, "Cleanup");
		strictEqual(ended?.subtitle, "notes · ended");
		deepStrictEqual(ended?.primaryAction, {
			kind: "agent",
			op: "open",
			address: "session:child-ended",
			name: "Cleanup",
			cwd: "/workspace/notes",
		});

		// 3. Foreign session is dimmed, placed after owned rows, and offers operator rail actions (tabs gated on PanTerm).
		const foreign = byAddr.get("session:foreign-1");
		strictEqual(foreign?.reachable, false);
		strictEqual(snap.agents.at(-1)?.address, "session:foreign-1");
		const foreignMsg = foreign?.menu.find((item) => item.id === "agent-message");
		const foreignClose = foreign?.menu.find((item) => item.id === "agent-close");
		deepStrictEqual([foreignMsg?.enabled, foreignMsg?.disabledReason], [true, undefined]);
		deepStrictEqual([foreignClose?.enabled, foreignClose?.disabledReason], [false, "not yet"]);

		// 4. Owned live worker appears under agents with its own verb and inspect-run; other live runs stay unreachable.
		const worker = byAddr.get("worker:run-own");
		ok(worker !== undefined);
		strictEqual(worker.reachable, true);
		strictEqual(worker.depth, 1);
		strictEqual(worker.primaryAction.kind, "agent");
		strictEqual(worker.primaryAction.op, "open");
		strictEqual(worker.menu.find((item) => item.id === "agent-message")?.enabled, true);
		ok(worker.menu.some((item) => item.id === "inspect-run" && item.enabled));
		strictEqual(byAddr.get("worker:run-foreign")?.reachable, false);
		strictEqual(byAddr.get("worker:run-foreign")?.depth, 0);
		strictEqual(byAddr.get("worker:run-other-session")?.reachable, false);

		// 5. openIdle turns a Parked goal into idle without changing truly parked goals.
		strictEqual(snap.goals.find((goal) => goal.row.id === openIdleGoal.row.id)?.mark, "idle");
		strictEqual(snap.goals.find((goal) => goal.row.id === parkedGoal.row.id)?.mark, "parked");

		// Rendered rail shows the agents section, marks, and foreign popup labels.
		const rail = createSidebarRail({
			initialExpanded: true,
			getNav: () => makeNav(() => snap, []),
			canInteract: () => true,
			getTerminalColumns: () => 140,
			getViewportRows: () => 36,
			requestRender: () => {},
		});
		try {
			await rail.refresh();
			const lines = plain(rail.component.render(28));
			ok(lines.some((line) => line.includes("agents")));
			ok(lines.some((line) => line.includes("! Needs pick")));
			ok(lines.some((line) => line.includes("✓ Cleanup")));
			ok(lines.some((line) => line.includes("Idle elsewhere")));
			ok(lines.some((line) => line.includes("repo · idle")));
			const foreignY = lines.findIndex((line) => line.includes("Other Panos"));
			ok(foreignY >= 0);
			rail.component.handleMouse?.({
				type: "press",
				button: "right",
				x: 4,
				y: foreignY,
				screenX: 4,
				screenY: foreignY,
				width: 28,
				height: 36,
				shift: false,
				ctrl: false,
				alt: false,
			});
			const popupLines = plain(rail.component.render(28));
			ok(popupLines.some((line) => line.includes("Message…")));
			ok(popupLines.some((line) => line.includes("Close (not yet)")));
		} finally {
			rail.dispose();
		}
	});

	it("navigates thread header items by keyboard, opens the folder menu, moves on detach and blurs on Esc", async () => {
		let folders = [CWD];
		const asked: string[] = [];
		const currentMeta = makeMeta("hdr", { endedAt: null });
		const header = createThreadHeader({
			read: () =>
				makeGoalEntry("hdr", {
					title: "Ship header",
					state: "Active",
					current: true,
					members: [currentMeta],
					folders,
					thread: { title: "Ship header", titleSource: "user", revision: 1, resources: { folders } },
				}),
			current: () => currentMeta,
			settings: () => ({ model: "local/qwen4", autonomy: "default", yoloAccepted: false }),
			ask: async (questions) => {
				const first = questions[0];
				asked.push(first?.header ?? "");
				const label = first?.options?.[0]?.label;
				folders = [];
				return {
					answers: label ? [{ question: first?.question ?? "", answer: label, options: [label] }] : [],
				};
			},
			resume: async () => null,
			canInteract: () => true,
			turnState: () => "idle",
			notify: () => {},
			requestRender: () => {},
			subscribe: () => () => {},
		});
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			header.component.render(100);
			ok(header.focus());
			ok(header.isFocused());
			// state -> goal -> config -> folder
			for (let step = 0; step < 3; step += 1) ok(header.handleFocusKey("\x1b[C"));
			strictEqual(header.focusHint().enter, "open");
			ok(header.handleFocusKey("\r"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			deepStrictEqual(asked, ["Folder"]);
			// Detaching removes the folder stop; the same render moves the band onto its neighbour (+ attach).
			const afterDetach = header.component.render(100);
			strictEqual(header.focusHint().enter, "attach");
			ok(afterDetach[1]?.includes("+ attach"));
			ok(header.handleFocusKey("\x1b"));
			strictEqual(header.isFocused(), false);
		} finally {
			header.dispose();
		}
	});

	it("renders HOME in ~ and THREADS in a project, switches views, scrolls to Start at 24 rows, guards digits and focus, and degrades offline", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-home-rail-")));
		const dirs = [1, 2, 3, 4, 5, 6].map((n) => join(root, `proj-${n}`));
		for (const d of dirs) mkdirSync(d, { recursive: true });
		const [openedTabs, copied]: [string[], string[]] = [[], []];
		let tabsOnline = true;
		const tick = () => new Promise<void>((r) => setImmediate(r));
		const home = createHomeSource({
			ask: async () => ({ answers: [], cancelled: true }),
			notify: () => {},
			copy: (text) => copied.push(text),
			homeDir: () => root,
			tabsAvailable: () => tabsOnline,
			openTab: async (req) => {
				openedTabs.push(req.home);
				return { ok: true, tab: "opened" };
			},
			validateResume: () => null,
			sources: {
				workspaces: () => dirs.map((cwd, i) => ({ cwd, sessions: 1, lastActivityAt: `2026-12-09T10:0${6 - i}:00.000Z` })),
				sessionsForCwd: (cwd) => [makeMeta(`s-${basename(cwd)}`, { cwd, name: `Resume ${basename(cwd)}` })],
				folder: (dir) => dir,
			},
		});
		const snap: SidebarNavSnapshot = { currentCwd: dirs[0] as string, goals: [], agents: [], appActions: [] };
		const makeRail = (cwd: string) =>
			createSidebarRail({
				initialExpanded: true,
				home,
				getNav: () => ({ ...makeNav(() => snap, []), getCwd: () => cwd }),
				canInteract: () => true,
				getTerminalColumns: () => 140,
				getViewportRows: () => 24,
				requestRender: () => {},
			});
		const [projectRail, rail] = [makeRail(dirs[0] as string), makeRail(homedir())];
		const mods = { shift: false, ctrl: false, alt: false, width: 28, height: 24 };
		const hit = (y: number, over: Record<string, unknown> = {}) =>
			rail.component.handleMouse?.({ type: "press", button: "left", x: 4, y, screenX: 4, screenY: y, ...mods, ...over });
		try {
			deepStrictEqual([projectRail.activeView(), rail.activeView()], ["threads", "home"]);
			await rail.refresh();
			const top = plain(rail.component.render(28));
			ok(top[0]?.includes("home") && top[0]?.includes("threads") && top.some((l) => l.includes("1 proj-1")));
			strictEqual(rail.handleFocusKey("1"), false);
			const proj1Y = top.findIndex((l) => l.includes("1 proj-1"));
			hit(proj1Y);
			await tick();
			deepStrictEqual([openedTabs, rail.isFocused()], [[dirs[0]], false]);
			hit(proj1Y, { button: "right" });
			const popup = plain(rail.component.render(28));
			ok(["Open in new tab", "Open here", "Copy path"].every((s) => popup.some((l) => l.includes(s))));
			hit(popup.findIndex((l) => l.includes("Copy path")));
			await tick();
			deepStrictEqual(copied, [dirs[0]]);
			for (let i = 0; i < 6; i += 1) hit(6, { type: "wheel", wheelDelta: 1 });
			ok(plain(rail.component.render(28)).some((l) => l.includes("Start here")));
			for (let i = 0; i < 6; i += 1) hit(6, { type: "wheel", wheelDelta: -1 });
			rail.component.render(28);
			ok(rail.focus());
			for (let i = 0; i < 12; i += 1) rail.handleFocusKey("j");
			ok(plain(rail.component.render(28)).some((l) => l.includes("Start here")));
			ok(rail.handleFocusKey("t") && rail.activeView() === "threads");
			ok(rail.handleFocusKey("\x1b[Z") && rail.activeView() === "home");
			hit(0, { x: 8 });
			strictEqual(rail.activeView(), "threads");
			ok(rail.handleFocusKey("\t") && rail.activeView() === "home" && rail.handleFocusKey("2"));
			await tick();
			strictEqual(openedTabs[1], dirs[1]);
			tabsOnline = false;
			await rail.refresh();
			const offline = plain(rail.component.render(28));
			const offY = offline.findIndex((l) => l.includes("2 proj-2"));
			hit(offY, { button: "right" });
			ok(offline.some((l) => l.includes("no tab")));
			ok(plain(rail.component.render(28)).some((l) => l.includes("Open in new tab (no")));
		} finally {
			projectRail.dispose();
			rail.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("folder-rail-trash", () => {
	it("moves a project into the freedesktop Trash under a free name and refuses what a delete must never reach", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "pancode-trash-")));
		const previous = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = join(root, "data");
		try {
			const project = join(root, "work", "proj");
			mkdirSync(project, { recursive: true });
			const first = await moveToTrash(project);
			mkdirSync(project);
			const second = await moveToTrash(project);
			strictEqual(basename(first), "proj");
			strictEqual(basename(second), "proj.2");
			ok(!existsSync(project) && existsSync(first) && existsSync(second));
			const info = readFileSync(join(root, "data", "Trash", "info", "proj.2.trashinfo"), "utf8");
			ok(info.startsWith(`[Trash Info]\nPath=${project}\nDeletionDate=`));

			notStrictEqual(await trashRefusal(realpathSync(homedir()), []), null);
			// A folder holding a rail root goes with it, so it is refused like the root itself.
			notStrictEqual(await trashRefusal(root, [join(root, "work")]), null);
			strictEqual(await trashRefusal(join(root, "work", "other"), [join(root, "work")]), null);

			// Reached through a link, a live folder is still live: every check runs on the real path.
			const live = join(root, "real", "app");
			mkdirSync(live, { recursive: true });
			symlinkSync(join(root, "real"), join(root, "link"));
			const liveIn = (real: string): string | null => (isWithin(live, real) ? "live" : null);
			deepStrictEqual(await planTrash(join(root, "link", "app"), [], liveIn), { ok: false, reason: "live" });
			strictEqual((await planTrash(join(root, "link"), [], liveIn)).ok, false);

			// A repository git cannot read warns instead of reading as clean.
			const broken = join(root, "work", "broken");
			mkdirSync(broken);
			writeFileSync(join(broken, ".git"), "gitdir: ./missing\n");
			const plan = await planTrash(broken, [], () => null);
			ok(plan.ok && plan.warnings.some((warning) => warning.includes("could not check")));
		} finally {
			if (previous === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previous;
		}
	});
});
