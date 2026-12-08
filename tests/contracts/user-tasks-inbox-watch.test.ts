// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { projectSessionBoard } from "../../src/acp/board.js";
import { createTaskBoardStore } from "../../src/domains/session/task-board.js";
import { formatUserTaskHandoff } from "../../src/domains/user-tasks/handoff.js";
import {
	createUserTasksStore,
	type UserTask,
	type UserTaskStatus,
	UserTasksStoreError,
} from "../../src/domains/user-tasks/store.js";
import { watchUserTasksInbox } from "../../src/domains/user-tasks/watch.js";
import { dockTop } from "../../src/interactive/dock.js";
import { openTasksOverlay } from "../../src/interactive/tasks-overlay.js";
import { createUserTasksInbox } from "../../src/interactive/user-tasks-inbox.js";
import { createTasksTool } from "../../src/tools/tasks.js";

const AT = "2026-12-06T00:00:00.000Z";

function task(id: string, status: UserTaskStatus, extra: Partial<UserTask> = {}): UserTask {
	return { id, title: `Task ${id}`, status, createdAt: AT, updatedAt: AT, ...extra };
}

interface SubmitCall {
	text: string;
	options: { display?: { text: string; note?: string }; origin?: string; onAdmitted?: () => void };
}

function harness(initial: UserTask[] = []) {
	let tasks: ReadonlyArray<UserTask> = initial;
	let streaming = false;
	const watcherListeners = new Set<(tasks: ReadonlyArray<UserTask>) => void>();
	const busHandlers = new Map<string, Set<(payload: unknown) => void>>();
	const submits: SubmitCall[] = [];
	const queued: { text: string; display: unknown; origin: unknown }[] = [];
	const shown: { text: string; origin: string }[] = [];
	const bus = {
		subscribe: (name: string, handler: (payload: unknown) => void) => {
			const set = busHandlers.get(name) ?? new Set();
			set.add(handler);
			busHandlers.set(name, set);
			return () => set.delete(handler);
		},
	};
	const chat = {
		submit: async (text: string, options: SubmitCall["options"]) => {
			submits.push({ text, options });
		},
		queueFollowUp: (text: string, display: unknown, origin: unknown) => {
			queued.push({ text, display, origin });
			return true;
		},
		isStreaming: () => streaming,
		turnPreparation: () => ({ phase: "idle" }),
		getSessionId: () => "S",
		onSessionReset: () => () => undefined,
	};
	const inbox = createUserTasksInbox({
		bus: bus as never,
		watcher: {
			current: () => tasks,
			subscribe: (listener) => {
				watcherListeners.add(listener);
				return () => watcherListeners.delete(listener);
			},
		},
		chat: chat as never,
		showTurn: (text, origin) => shown.push({ text, origin }),
	});
	return {
		inbox,
		submits,
		queued,
		shown,
		push(next: UserTask[]): void {
			tasks = next;
			for (const listener of [...watcherListeners]) listener(next);
		},
		emit(name: string, payload: unknown): void {
			for (const handler of [...(busHandlers.get(name) ?? [])]) handler(payload);
		},
		setStreaming(value: boolean): void {
			streaming = value;
		},
	};
}

describe("live operator inbox: session-addressed handoff", () => {
	it("starts a turn when a task becomes handed to this session, shown once admitted", () => {
		const h = harness([task("u1", "open")]);
		const handed = task("u1", "handed", { handedSessionId: "S", updatedAt: "2026-12-06T00:00:01.000Z" });
		h.push([handed]);
		assert.equal(h.submits.length, 1);
		const text = formatUserTaskHandoff(handed);
		assert.equal(h.submits[0]?.text, text);
		assert.equal(h.shown.length, 0);
		h.submits[0]?.options.onAdmitted?.();
		assert.deepEqual(h.shown, [{ text, origin: "operator task u1 handed to this session" }]);
		h.inbox.dispose();
	});

	it("queues a follow-up while a run streams instead of submitting", () => {
		const h = harness([task("u2", "open")]);
		h.setStreaming(true);
		const handed = task("u2", "handed", { handedSessionId: "S" });
		h.push([handed]);
		const text = formatUserTaskHandoff(handed);
		const origin = "operator task u2 handed to this session";
		assert.equal(h.submits.length, 0);
		assert.deepEqual(h.queued, [{ text, display: { text, note: origin }, origin }]);
		h.inbox.dispose();
	});

	it("never delivers another session's handoff, an open task or an unaddressed hand", () => {
		const h = harness([task("u3", "open"), task("u4", "open"), task("u5", "open")]);
		h.push([task("u3", "handed", { handedSessionId: "other" }), task("u4", "open"), task("u5", "handed")]);
		assert.equal(h.submits.length, 0);
		assert.equal(h.queued.length, 0);
		h.inbox.dispose();
	});

	it("holds a handoff while a tool waits on the operator and delivers it once idle", () => {
		const h = harness([task("u6", "open")]);
		h.emit("agent.status_changed", { phase: "tool_blocked" });
		h.push([task("u6", "handed", { handedSessionId: "S" })]);
		assert.equal(h.submits.length, 0);
		assert.equal(h.queued.length, 0);
		h.emit("agent.status_changed", { phase: "idle" });
		assert.equal(h.submits.length, 1);
		h.inbox.dispose();
	});

	it("never delivers a hand this terminal already submitted", () => {
		const h = harness([task("u7", "open")]);
		const at = "2026-12-06T00:00:07.000Z";
		h.inbox.markHandled("u7", at);
		h.push([task("u7", "handed", { handedSessionId: "S", updatedAt: at })]);
		assert.equal(h.submits.length, 0);
		assert.equal(h.queued.length, 0);
		h.inbox.dispose();
	});

	it("never delivers a local hand edited before the watcher refreshes", () => {
		const h = harness([task("u10", "open")]);
		h.inbox.markHandled("u10", "2026-12-06T00:00:10.000Z", "S");
		h.push([task("u10", "handed", { handedSessionId: "S", updatedAt: "2026-12-06T00:00:11.000Z" })]);
		assert.equal(h.submits.length, 0);
		assert.equal(h.queued.length, 0);
		h.inbox.dispose();
	});

	it("treats a handoff already waiting at start as the baseline and does nothing after dispose", () => {
		const waiting = task("u8", "handed", { handedSessionId: "S" });
		const h = harness([waiting]);
		h.push([waiting, task("u9", "open")]);
		assert.equal(h.submits.length, 0);
		h.inbox.dispose();
		h.push([waiting, task("u9", "handed", { handedSessionId: "S" })]);
		assert.equal(h.submits.length, 0);
		assert.equal(h.queued.length, 0);
	});
});

describe("live operator inbox: two sessions on one real inbox file", () => {
	it("starts a turn only in the session an outside hand addresses, even before .pancode/ exists", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-inbox-watch-"));
		const store = createUserTasksStore({ cwd });
		const open = (sessionId: string) => {
			const submits: string[] = [];
			const queued: string[] = [];
			const watcher = watchUserTasksInbox({ path: store.path, read: () => store.snapshot() });
			const inbox = createUserTasksInbox({
				bus: { subscribe: () => () => undefined } as never,
				watcher,
				chat: {
					submit: async (text: string) => {
						submits.push(text);
					},
					queueFollowUp: (text: string) => {
						queued.push(text);
						return true;
					},
					isStreaming: () => false,
					turnPreparation: () => ({ phase: "idle" }),
					getSessionId: () => sessionId,
					onSessionReset: () => () => undefined,
				} as never,
				showTurn: () => undefined,
			});
			return { watcher, inbox, submits, queued };
		};
		const a = open("sess-a");
		const b = open("sess-b");
		try {
			const u1 = store.add("Outside task");
			const handed = store.hand(u1.id, "sess-a");
			const seenHanded = (tasks: ReadonlyArray<UserTask>): boolean =>
				tasks.some((t) => t.id === u1.id && t.status === "handed" && t.handedSessionId === "sess-a");
			// Bounded wait: the poll backstop attaches once `.pancode/` appears; both watchers must see the hand.
			for (let i = 0; i < 400; i += 1) {
				if (a.submits.length === 1 && seenHanded(b.watcher.current())) break;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			assert.deepEqual(a.submits, [formatUserTaskHandoff(handed)]);
			assert.equal(a.queued.length, 0);
			assert.equal(seenHanded(b.watcher.current()), true);
			assert.equal(b.submits.length, 0);
			assert.equal(b.queued.length, 0);
		} finally {
			a.inbox.dispose();
			b.inbox.dispose();
			a.watcher.dispose();
			b.watcher.dispose();
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

describe("live operator inbox: /tasks overlay", () => {
	it("repaints the open overlay with another terminal's task without a key", () => {
		let userTasks: UserTask[] = [task("u1", "open", { title: "First thing" })];
		let listener: (() => void) | undefined;
		let unsubscribed = 0;
		let renders = 0;
		const tui = {
			terminal: { columns: 100, rows: 40, setTitle() {} },
			requestRender: () => {},
			showOverlay: () => ({ hide() {} }),
		};
		const handle = openTasksOverlay(tui as never, () => null, {
			getUserTasks: () => userTasks,
			subscribeUserTasks: (next) => {
				listener = next;
				return () => {
					unsubscribed += 1;
				};
			},
			requestRender: () => {
				renders += 1;
			},
		});
		// The frame paints inline in the dock; the engine overlay only routes focus and input.
		const frame = dockTop(tui)?.frame as unknown as { render(width: number): string[] } | undefined;
		assert.ok(frame);
		assert.ok(listener);
		assert.equal(frame.render(100).join("\n").includes("First thing"), true);
		assert.equal(frame.render(100).join("\n").includes("Ship it"), false);
		userTasks = [...userTasks, task("u2", "open", { title: "Ship it" })];
		const before = renders;
		listener();
		assert.equal(renders, before + 1);
		assert.equal(frame.render(100).join("\n").includes("Ship it"), true);
		handle.hide();
		assert.equal(unsubscribed, 1);
	});

	it("shows the blocked count and blocked reason for blocked operator tasks", () => {
		let userTasks: UserTask[] = [
			task("u1", "open", { title: "First thing" }),
			task("u2", "blocked", { title: "Blocked work", blockedReason: "waiting on schema sign-off" }),
		];
		let listener: (() => void) | undefined;
		const tui = {
			terminal: { columns: 100, rows: 40, setTitle() {} },
			requestRender: () => {},
			showOverlay: () => ({ hide() {} }),
		};
		const handle = openTasksOverlay(tui as never, () => null, {
			getUserTasks: () => userTasks,
			subscribeUserTasks: (next) => {
				listener = next;
				return () => {};
			},
			requestRender: () => {},
		});
		try {
			const frame = dockTop(tui)?.frame as unknown as { render(width: number): string[] } | undefined;
			assert.ok(frame);
			assert.ok(listener);
			const rendered = stripVTControlCharacters(frame.render(100).join("\n"));
			assert.equal(rendered.includes("1 open"), true, rendered);
			assert.equal(rendered.includes("1 blocked"), true, rendered);
			assert.equal(rendered.includes("Blocked work"), true, rendered);
			assert.equal(rendered.includes("blocked waiting on schema sign-off"), true, rendered);

			userTasks = [task("u1", "open", { title: "First thing" }), task("u2", "open", { title: "Blocked work" })];
			listener();
			const afterUnblock = stripVTControlCharacters(frame.render(100).join("\n"));
			assert.equal(afterUnblock.includes("1 blocked"), false, afterUnblock);
			assert.equal(afterUnblock.includes("waiting on schema sign-off"), false, afterUnblock);
		} finally {
			handle.hide();
		}
	});

	it("lists open operator tasks before settled ones, which fold behind one row that Enter opens newest first", () => {
		const userTasks: UserTask[] = [
			task("u1", "done", { title: "Finished earlier", updatedAt: "2026-12-06T01:00:00.000Z" }),
			task("u2", "open", { title: "Open work" }),
			task("u3", "dropped", { title: "Dropped later", updatedAt: "2026-12-06T02:00:00.000Z" }),
		];
		let input: { handleInput?(data: string): void } | undefined;
		const tui = {
			terminal: { columns: 100, rows: 40, setTitle() {} },
			requestRender: () => {},
			showOverlay: (component: { handleInput?(data: string): void }) => {
				input = component;
				return { hide() {} };
			},
		};
		const handle = openTasksOverlay(tui as never, () => null, { getUserTasks: () => userTasks, requestRender: () => {} });
		try {
			const frame = dockTop(tui)?.frame as unknown as { render(width: number): string[] } | undefined;
			assert.ok(frame);
			assert.ok(input?.handleInput);
			const folded = stripVTControlCharacters(frame.render(100).join("\n"));
			assert.equal(folded.includes("Open work"), true, folded);
			assert.equal(folded.indexOf("Open work") < folded.indexOf("2 settled"), true, folded);
			assert.equal(folded.includes("Finished earlier"), false, folded);
			assert.equal(folded.includes("Dropped later"), false, folded);

			input.handleInput("\x1b[B");
			input.handleInput("\r");
			const opened = stripVTControlCharacters(frame.render(100).join("\n"));
			const settled = opened.indexOf("2 settled");
			assert.equal(opened.indexOf("Open work") < settled, true, opened);
			assert.equal(settled < opened.indexOf("Dropped later"), true, opened);
			assert.equal(opened.indexOf("Dropped later") < opened.indexOf("Finished earlier"), true, opened);
		} finally {
			handle.hide();
		}
	});
});

describe("task board start", () => {
	it("leaves an earlier active row active when another row starts", () => {
		const board = createTaskBoardStore();
		assert.equal(board.apply({ op: "plan", title: "Two lanes", tasks: ["first lane", "second lane"] }).ok, true);
		assert.equal(board.apply({ op: "start", id: "t1" }).ok, true);
		const second = board.apply({ op: "start", id: "t2" });
		assert.equal(second.ok, true);
		assert.deepEqual(second.ok ? second.board.tasks.map((item) => `${item.id}:${item.status}`) : [], [
			"t1:active",
			"t2:active",
		]);
		assert.deepEqual(second.ok ? second.notes : null, []);
	});
});

describe("task board run links", () => {
	it("files no internal run on the active row, while the agent's own run still links there", () => {
		const board = createTaskBoardStore();
		assert.equal(board.apply({ op: "plan", title: "Review", tasks: ["build"] }).ok, true);
		assert.equal(board.apply({ op: "start", id: "t1" }).ok, true);
		board.attachRun("watchdog-run", "verifier", undefined, "internal");
		board.attachRun("agent-run", "scout", "call-1", "agent");
		const after = board.snapshot();
		assert.deepEqual(
			after?.tasks[0]?.runs?.map((run) => run.id),
			["agent-run"],
		);
		assert.deepEqual(after?.activeRunIds, ["agent-run"]);
	});
});

describe("operator task blocked status and tasks tool sync", () => {
	it("tasks tool action=block syncs blockedReason, unblock restores picked status, and invalid transitions are refused", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-task-block-sync-"));
		try {
			const store = createUserTasksStore({ cwd });
			const ledger: unknown[] = [];
			const board = createTaskBoardStore({
				getSessionId: () => "sess-1",
				readEntries: () => ledger,
				appendEntry: (entry) => ledger.push(entry),
			});
			const tool = createTasksTool({ board, userTasks: store, getSessionId: () => "sess-1" });
			const added = store.add("Sync blocker");

			const picked = await tool.run({ action: "pick", id: added.id });
			assert.equal(picked.kind, "ok", picked.kind === "error" ? picked.message : undefined);

			const blocked = await tool.run({ action: "block", id: "t1", note: "waiting on API fixture" });
			assert.equal(blocked.kind, "ok", blocked.kind === "error" ? blocked.message : undefined);
			assert.equal(blocked.output.includes("durable status=blocked"), true, blocked.output);
			assert.equal(blocked.output.includes("blocked reason=waiting on API fixture"), true, blocked.output);

			const durable = store.snapshot().find((item) => item.id === added.id);
			assert.equal(durable?.status, "blocked");
			assert.equal(durable?.blockedReason, "waiting on API fixture");
			assert.equal(durable?.handedSessionId, "sess-1");
			assert.equal(durable?.boardTaskId, "t1");

			const unblocked = store.unblock(added.id);
			assert.equal(unblocked.status, "picked");
			assert.equal(unblocked.blockedReason, undefined);
			assert.equal(unblocked.handedSessionId, "sess-1");
			assert.equal(unblocked.boardTaskId, "t1");

			assert.throws(
				() => store.block(added.id, "   "),
				(error: unknown) => error instanceof UserTasksStoreError && error.code === "validation",
			);
			assert.throws(
				() => store.unblock(added.id),
				(error: unknown) => error instanceof UserTasksStoreError && error.code === "invalid_state",
			);
			store.done(added.id);
			assert.throws(
				() => store.block(added.id, "after done"),
				(error: unknown) => error instanceof UserTasksStoreError && error.code === "invalid_state",
			);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("tasks tool action=done writes its note onto the linked operator task as evidence", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-task-done-evidence-"));
		try {
			const store = createUserTasksStore({ cwd });
			const ledger: unknown[] = [];
			const board = createTaskBoardStore({
				getSessionId: () => "sess-1",
				readEntries: () => ledger,
				appendEntry: (entry) => ledger.push(entry),
			});
			const tool = createTasksTool({ board, userTasks: store, getSessionId: () => "sess-1" });
			const added = store.add("Ship the slice");
			const picked = await tool.run({ action: "pick", id: added.id });
			assert.equal(picked.kind, "ok", picked.kind === "error" ? picked.message : undefined);

			const done = await tool.run({ action: "done", id: "t1", note: "READY-LAND abc123; check and lint pass" });
			assert.equal(done.kind, "ok", done.kind === "error" ? done.message : undefined);

			const durable = createUserTasksStore({ cwd }).get(added.id);
			assert.equal(durable?.status, "done");
			assert.equal(durable?.evidence, "READY-LAND abc123; check and lint pass");
			const projected = projectSessionBoard({ operatorTasks: store.snapshot(), plan: null, decisions: [], memory: null });
			assert.equal(projected.operatorTasks[0]?.evidence, "READY-LAND abc123; check and lint pass");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("tasks hand re-addresses a picked task and the session that picked it is refused", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "pancode-task-rehand-"));
		try {
			const store = createUserTasksStore({ cwd });
			const ledger: unknown[] = [];
			const board = createTaskBoardStore({
				getSessionId: () => "sess-1",
				readEntries: () => ledger,
				appendEntry: (entry) => ledger.push(entry),
			});
			const tool = createTasksTool({ board, userTasks: store, getSessionId: () => "sess-1" });
			const added = store.add("Move me");
			const picked = await tool.run({ action: "pick", id: added.id });
			assert.equal(picked.kind, "ok", picked.kind === "error" ? picked.message : undefined);

			const moved = store.hand(added.id, "sess-2");
			assert.equal(moved.status, "handed");
			assert.equal(moved.handedSessionId, "sess-2");
			assert.equal(moved.boardTaskId, undefined);

			const stale = await tool.run({ action: "done", id: "t1", note: "finished anyway" });
			assert.equal(stale.kind, "error");
			assert.match(stale.kind === "error" ? stale.message : "", /reassigned u1 to session sess-2/);
			const durable = createUserTasksStore({ cwd }).get(added.id);
			assert.equal(durable?.status, "handed");
			assert.equal(durable?.handedSessionId, "sess-2");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});
