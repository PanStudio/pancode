// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { modelWikiGenerate } from "../../src/cli/wiki-generate.js";
import type { Codewiki } from "../../src/domains/context/codewiki/schema.js";
import { WIKI_PLAN_FILE } from "../../src/domains/context/wiki/layout.js";
import { planWikiGeneration } from "../../src/domains/context/wiki/plan.js";
import { readWikiPlanFile, wikiLimitationNote, writeWikiPlanFile } from "../../src/domains/context/wiki/plan-store.js";
import type { DispatchContract, DispatchRequest } from "../../src/domains/dispatch/contract.js";
import type { RunResult } from "../../src/domains/dispatch/types.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

const grounded = "---\nsources: [main.py]\n---\n# Architecture\n\nThe entry point prints a greeting in `main.py:1`.\n";
const limitation = "Unchecked\n\toptional\u200bexample API_KEY=sk-live-0123456789abcdef";

async function seed(t: TestContext) {
	const isolated = await isolatePancodeEnv("pancode-wiki-generate-");
	t.after(isolated.restore);
	const cwd = join(isolated.dir, "repo");
	const outputDir = join(cwd, ".pancode", "wiki-staging");
	mkdirSync(outputDir, { recursive: true });
	writeFileSync(join(cwd, "main.py"), 'print("hello")\n');
	const codewiki: Codewiki = {
		version: 5,
		language: "python",
		files: [{ id: "main", path: "main.py", loc: 1, role: "entry", lang: "python", hash: "fixture", imports: [] }],
		symbols: [],
		edges: [],
	};
	const generation = planWikiGeneration(codewiki, "simple");
	const plan = generation.plan;
	writeWikiPlanFile(outputDir, plan);
	return { cwd, outputDir, codewiki, generation, plan, mode: "init" as const, unclaimedAreas: [] };
}

function fakeDispatch(
	onDispatch: () => void,
	result: Pick<RunResult, "exitCode" | "outcomeCode" | "toolActivity" | "output">,
) {
	const requests: DispatchRequest[] = [];
	const dispatch: Pick<DispatchContract, "dispatch" | "abort"> = {
		async dispatch(request) {
			requests.push(request);
			onDispatch();
			const runId = "wiki-test";
			async function* events() {
				yield* [];
			}
			return { runId, events: events(), finalPromise: Promise.resolve({ runId, ...result } as RunResult) };
		},
		abort: () => undefined,
	};
	return { generate: modelWikiGenerate({ dispatch: dispatch as DispatchContract }), requests };
}

async function interruptedWriter(
	t: TestContext,
	options: { draft?: string; prior?: string; state?: "partly_done" | "not_done"; mutatingSucceeded?: boolean },
) {
	const input = await seed(t);
	const file = join(input.outputDir, "architecture.md");
	if (options.prior !== undefined) writeFileSync(file, options.prior);
	const text = JSON.stringify({
		summary: "Drafted architecture",
		completion: {
			state: options.state ?? "partly_done",
			limitations: [{ what: limitation, why: "out_of_budget" }],
			unverified: [],
		},
	});
	const mutatingSucceeded = options.mutatingSucceeded ?? true;
	const { generate, requests } = fakeDispatch(
		() => {
			if (options.draft !== undefined) writeFileSync(file, options.draft);
		},
		{
			exitCode: 1,
			outcomeCode: "worker_partial_work",
			toolActivity: { calls: 1, succeeded: 1, failed: 0, blocked: 0, mutatingSucceeded },
			output: { state: "final", text, bytes: Buffer.byteLength(text), truncated: false },
		},
	);
	await generate({ ...input, resumed: true });
	assert.equal(requests.length, 1);
	assert.equal(requests[0]?.resultContractOverride?.kind, "artifact-report");
	const page = readWikiPlanFile(input.outputDir)?.pages[0];
	assert.ok(page);
	assert.equal(page.path, "architecture.md");
	assert.equal(page.attempts, 1);
	return { page, file, checkpoint: readFileSync(join(input.outputDir, WIKI_PLAN_FILE), "utf8") };
}

test("a partly_done writer can publish a new grounded page without a seed", async (t) => {
	const { page } = await interruptedWriter(t, { draft: grounded });
	assert.equal(page.status, "written");
	assert.deepEqual(page.dependencies, ["main.py"]);
});

test("a partly_done writer can publish a changed grounded page with a sanitized limitation", async (t) => {
	const { page, file, checkpoint } = await interruptedWriter(t, { prior: "Old draft", draft: grounded });
	assert.equal(page.status, "written");
	assert.equal(page.lastFailure, undefined);
	assert.equal(page.completedAfterCap, undefined);
	assert.deepEqual(page.dependencies, ["main.py"]);
	assert.equal(readFileSync(file, "utf8"), grounded);
	const note = wikiLimitationNote(`${limitation} (out_of_budget)`);
	assert.equal(note, "Unchecked optional example API_KEY=[redacted] (out_of_budget)");
	assert.equal(page.limitation, note);
	// The checkpoint must already be safe before the reader normalizes it again.
	assert.ok(checkpoint.includes(note));
	assert.ok(!checkpoint.includes("sk-live-"));
});

for (const [reason, options] of [
	["missing page", {}],
	["empty draft", { draft: " \n\t" }],
	["unchanged grounded draft", { prior: grounded, draft: grounded }],
	["no successful mutation", { draft: grounded, mutatingSucceeded: false }],
	["not_done despite a mutation", { draft: grounded, state: "not_done" }],
] as const) {
	test(`worker_partial_work leaves the page pending: ${reason}`, async (t) => {
		const { page } = await interruptedWriter(t, options);
		assert.equal(page.status, "pending");
		assert.equal(page.lastFailure?.phase, "writer");
		assert.equal(page.limitation, undefined);
	});
}

test("a changed partly_done draft still has to pass the evidence gate", async (t) => {
	const draft = grounded.replace("sources:", "coverage_gaps: [Unverified startup]\nsources:");
	const { page } = await interruptedWriter(t, { draft });
	assert.equal(page.status, "pending");
	assert.match(page.lastFailure?.detail ?? "", /Coverage gap: Unverified startup/);
});

for (const revision of ["authored", "unchanged", "invalid", "empty"] as const) {
	test(`failed planner with ${revision} plan: only a usable change replaces the candidate`, async (t) => {
		const input = await seed(t);
		const authored = { ...input.plan, overview: "Prints a greeting." };
		const revise = () => {
			if (revision === "authored") writeWikiPlanFile(input.outputDir, authored);
			if (revision === "invalid") writeFileSync(join(input.outputDir, WIKI_PLAN_FILE), "{");
			if (revision === "empty") writeWikiPlanFile(input.outputDir, { ...authored, pages: [] });
		};
		const { generate, requests } = fakeDispatch(revise, { exitCode: 1 });
		const messages: string[] = [];
		await generate({ ...input, resumed: false, onlyPages: [], progress: ({ message }) => messages.push(message) });
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?.resultContractOverride, undefined);
		assert.deepEqual(readWikiPlanFile(input.outputDir), revision === "authored" ? authored : input.plan);
		// An untouched seed also parses as a valid plan; progress distinguishes fallback from false acceptance.
		assert.match(messages.join("\n"), revision === "authored" ? /accepted authored plan/ : /indexed candidate plan/);
	});
}
