// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import type { Thread, ThreadLinks, ThreadRow } from "../../src/domains/session/thread-contract.js";
import { stripTerminalSequences } from "../../src/engine/tui.js";
import type { DispatchBoardRow } from "../../src/interactive/dispatch-row-model.js";
import type { SidebarNavController } from "../../src/interactive/sidebar-nav.js";
import {
	buildSidebarNavSnapshot,
	type SidebarMenuAction,
	type SidebarNavSnapshot,
} from "../../src/interactive/sidebar-nav-model.js";
import { createSidebarRail } from "../../src/interactive/sidebar-rail.js";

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
		ok(collapsedLines.some((line) => line.includes("This thread")));
		ok(collapsedLines.some((line) => line.includes("Active: current session")));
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
