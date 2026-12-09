// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { SessionMeta } from "../../src/domains/session/contract.js";
import {
	editMemberGoal,
	effectiveThreadId,
	moveGoalMember,
	type SessionContract,
	threadForMember,
} from "../../src/domains/session/index.js";
import { appendTurn, startSession } from "../../src/domains/session/manager.js";
import type { Signals, ThreadRun } from "../../src/domains/session/thread-contract.js";
import { projectThread } from "../../src/domains/session/thread-projection.js";
import { findSessionDir, readSessionMeta } from "../../src/engine/session.js";
import type { OperatorMemoryStorePort } from "../../src/session-control/operator-memory.js";
import { createSemanticSessionTitleController } from "../../src/session-control/semantic-session-title.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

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
		dedicatedModelClient: () => ({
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
