// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import type { AgentRecipe } from "../../src/domains/agents/recipe.js";
import { loadRecipesFromDir } from "../../src/domains/agents/registry.js";
import { resolveAcpContinuation } from "../../src/domains/dispatch/acp-continuation.js";
import { openRunRegistry } from "../../src/domains/dispatch/state.js";
import { readTaskOutcome } from "../../src/domains/dispatch/task-outcome.js";
import type { SpawnedWorker } from "../../src/domains/dispatch/worker-spawn.js";
import { isolateDispatchState, makeDispatchBundle, restoreDispatchState } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { fixtureEnvelope, fixtureReceiptDraft } from "../harness/receipt.js";
import { writeSettledRun } from "../harness/settled-run.js";

beforeEach(async () => isolateDispatchState());
afterEach(() => restoreDispatchState());

/** A finished worker: it read once and reported, or it exited 1. */
function worker(exitCode: number): SpawnedWorker {
	const text = JSON.stringify({ confirmedFacts: [], missingEvidence: [], nextInspections: [] });
	return {
		pid: null,
		promise: Promise.resolve({ exitCode, signal: null }),
		heartbeatAt: { current: Date.now(), monotonic: performance.now() },
		events: (async function* () {
			yield { type: "pancode_tool_finish", payload: { tool: "read", outcome: "ok" } };
			yield { type: "message_end", message: { role: "assistant", stopReason: "stop", content: text } };
		})(),
		abort() {},
	};
}

test("each dispatch keeps the agent and definition revision it ran, through retries, upgrades and recreation (#104)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pancode-recipes-"));
	const file = join(dir, "scout.md");
	const shipped = readFileSync(join("src", "domains", "agents", "builtins", "scout.md"), "utf8");
	const define = (persona: string): void => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(file, `${shipped}\n${persona}\n`);
	};
	const noSkills = () =>
		({ items: [], diagnostics: [] }) as unknown as ReturnType<Parameters<typeof loadRecipesFromDir>[0]>;
	const scout = (): AgentRecipe | null =>
		loadRecipesFromDir(noSkills, { dir, source: "builtin" }).find(({ id }) => id === "scout") ?? null;

	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.staggerSharedPrefix = false;
	settings.fleet.retry.maxRetries = 1;
	const context = dispatchStubContext({ settings });
	const agents = context.getContract("agents");
	ok(agents);
	agents.get = (id) => (id === "scout" ? scout() : null);
	const exits: number[] = [];
	const bundle = makeDispatchBundle(context, { spawnWorker: () => worker(exits.shift() ?? 0) });
	const request = {
		agentId: "scout",
		task: "Inspect the fixture input and report available evidence.",
		executionRole: "explorer" as const,
		requestOrigin: "internal" as const,
		resultContractOverride: { kind: "provenance-report" as const },
	};
	/** Dispatches `count` Scouts at once and reads the task each one belongs to, once all have settled. */
	const dispatched = async (count: number) => {
		const batch = await bundle.contract.dispatchBatch(Array.from({ length: count }, () => ({ ...request })));
		const receipts = await batch.finalPromise;
		return Promise.all(receipts.map(({ runId }) => readTaskOutcome(pancodeStateDir(), runId)));
	};

	await bundle.extension.start();
	try {
		define("PERSONA-ONE");
		const [left, right] = await dispatched(2);
		const [a, b] = [left?.attempts[0]?.agent, right?.attempts[0]?.agent];
		ok(left && a && b);
		notStrictEqual(a.instanceId, b.instanceId, "two concurrent Scouts are two agents");
		notStrictEqual(left.taskId, right?.taskId);
		deepStrictEqual([a.definitionId, a.revision, a.attempt], ["scout", b.revision, 0]);
		match(a.revision, /^[0-9a-f]{64}$/u);
		doesNotMatch(JSON.stringify(left), /PERSONA-ONE|You are Scout/u);

		exits.push(1);
		const [retried] = await dispatched(1);
		deepStrictEqual(
			retried?.attempts.map(({ outcome, agent }) => [outcome, agent.attempt, agent.revision === a.revision]),
			[
				["failed", 0, true],
				["succeeded", 1, true],
			],
			"a retry is an attempt of its task",
		);
		strictEqual(new Set(retried?.attempts.map(({ agent }) => agent.instanceId)).size, 2, "done by a new agent");

		define("PERSONA-TWO");
		const [upgraded] = await dispatched(1);
		notStrictEqual(upgraded?.attempts[0]?.agent.revision, a.revision);
		deepStrictEqual(await readTaskOutcome(pancodeStateDir(), left.taskId), left, "the old run keeps its revision");

		rmSync(dir, { recursive: true });
		define("PERSONA-ONE");
		const [recreated] = await dispatched(1);
		strictEqual(recreated?.attempts.length, 1, "a definition recreated under the same name takes over no attempt");
		notStrictEqual(recreated.taskId, left.taskId);
		notStrictEqual(recreated.attempts[0]?.agent.instanceId, a.instanceId);
	} finally {
		await bundle.extension.stop?.();
	}
});

test("an agent nobody recorded reads unknown, a silent run is not called dead, and a reopened session is the same agent (#104)", async () => {
	const ledger = openRunRegistry();
	const { agentId, executionRole, connectionId, wireModelId, runtimeId, runtimeKind, cwd } = fixtureEnvelope("old");
	const row = { agentId, executionRole, connectionId, wireModelId, runtimeId, runtimeKind, cwd, task: "t" };
	const lineage = (id: string) => ({ parentRunId: null, rootRunId: id, attempt: 0, depth: 0 });
	ledger.create({ ...row, id: "old", sessionId: null });
	ledger.update("old", { lineage: lineage("old") });
	const agent = { instanceId: "silent", revisionHash: "a".repeat(64) };
	ledger.create({ ...row, id: "silent", sessionId: "s1" });
	ledger.update("silent", { lineage: lineage("silent"), status: "running", agent });
	await ledger.persist();
	await writeSettledRun(pancodeStateDir(), fixtureReceiptDraft(fixtureEnvelope("old")));

	const attempt = async (id: string) => (await readTaskOutcome(pancodeStateDir(), id)).attempts[0];
	const old = await attempt("old");
	strictEqual(old?.integrity, "verified", "a record sealed without an agent still reads");
	deepStrictEqual([old.agent.revision, old.agent.instanceId], ["unknown", "unknown"]);
	const silent = await attempt("silent");
	strictEqual(silent?.outcome, "unknown");
	deepStrictEqual(silent.agent, {
		definitionId: agentId,
		revision: agent.revisionHash,
		instanceId: "silent",
		sessionId: "s1",
		attempt: 0,
	});

	const peer = { ...fixtureEnvelope("peer"), runtimeKind: "acp-delegation" as const, acpSession: { sessionId: "p" } };
	const reopened = resolveAcpContinuation({
		runId: "peer",
		row: { ...peer, endedAt: peer.startedAt, agent },
		agentId: peer.agentId,
		ownerSessionId: peer.sessionId,
	});
	deepStrictEqual(reopened.kind === "reopen" && reopened.agent, agent);
});
