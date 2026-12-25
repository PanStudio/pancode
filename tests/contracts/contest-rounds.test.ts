// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, doesNotMatch, match, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { contestText } from "../../src/cli/contest.js";
import { withTelemetryContext } from "../../src/core/telemetry/context.js";
import type { DispatchRequest } from "../../src/domains/dispatch/contract.js";
import { validateJobSpec } from "../../src/domains/dispatch/validation.js";
import type { RegisteredDispatchToolDeps } from "../../src/tools/dispatch-call.js";
import { type ContestInput, resumeContest, runContest, voteContest } from "../../src/tools/dispatch-contest.js";
import { createDispatchRunEventRegistry } from "../../src/tools/dispatch-run-events.js";
import { fixtureEnvelope, fixtureReceiptDraft, measuredRunSpend } from "../harness/receipt.js";
import { makeScratchHome, withPancodeEnv } from "../harness/scratch-env.js";

const CHECKS = `version: 2
checks:
  - { id: bench, description: prints the cost, command: [node, bench.mjs], cwd: ".", timeoutMs: 60000, tags: [] }
  - { id: gate, description: refuses a cost below 20, command: [node, gate.mjs], cwd: ".", timeoutMs: 60000, tags: [] }
`;

/** A repository whose only number is the cost in `work.mjs`, and coders that each write it once for one dollar. */
async function withContest(
	costOf: (model: string, turn: number) => number,
	body: (contest: {
		deps: RegisteredDispatchToolDeps;
		runs: ReadonlyArray<{ gate: DispatchRequest["gate"]; task: string }>;
		git: (...args: string[]) => string;
		root: string;
		quiet: { warn: () => void; changed: () => void };
	}) => Promise<void>,
): Promise<void> {
	const home = makeScratchHome("pancode-contest-");
	const root = join(home.dir, "repo");
	const git = (...args: string[]): string => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
	mkdirSync(join(root, ".pancode"), { recursive: true });
	const write = (dir: string, cost: number): void =>
		writeFileSync(join(dir, "work.mjs"), `export const cost = ${cost};\n`);
	write(root, 100);
	const load = 'import { cost } from "./work.mjs";\n';
	writeFileSync(join(root, "bench.mjs"), `${load}console.log(JSON.stringify({ ms: cost }));\n`);
	writeFileSync(join(root, "gate.mjs"), `${load}process.exit(cost < 20 ? 1 : 0);\n`);
	writeFileSync(join(root, ".gitignore"), ".pancode/\n");
	writeFileSync(join(root, ".pancode/verifiers.yaml"), CHECKS);
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Operator");
	git("config", "user.email", "operator@example.invalid");
	git("add", "-A");
	git("commit", "-qm", "start");
	// The operator is in the middle of something.
	writeFileSync(join(root, "bench.mjs"), "edited, not committed\n");
	const runs: Array<{ gate: DispatchRequest["gate"]; task: string } & ReturnType<typeof measuredRunSpend>> = [];
	const dispatch = {
		getRun: () => null,
		abort: () => {},
		listRuns: (_status: unknown, keep: (run: (typeof runs)[number]) => boolean) => runs.filter(keep),
		preview: (request: DispatchRequest) => ({
			connectionId: "lab",
			wireModelId: request.route,
			costUpperBoundKnown: true,
		}),
		dispatch: async (
			request: DispatchRequest,
			observer: { onAdmitted: (run: { runId: string; pid: null; runtimeKind: "http" }) => void },
		) => {
			runs.push({ gate: request.gate, task: request.task, ...measuredRunSpend({ input: 1, output: 1 }, 1) });
			const runId = `run-${runs.length}`;
			observer.onAdmitted({ runId, pid: null, runtimeKind: "http" });
			const [connectionId, wireModelId] = String(request.route).split("/") as [string, string];
			write(request.cwd as string, costOf(wireModelId, runs.length));
			const receipt = {
				...fixtureReceiptDraft(fixtureEnvelope(runId)),
				digest: "0".repeat(64),
				connectionId,
				wireModelId,
				// A receipt that does not say its run could write counts as a read-only one.
				safety: { permit: { ceiling: { readOnly: false } } },
			};
			return { runId, events: (async function* () {})(), finalPromise: Promise.resolve(receipt) };
		},
	} as unknown as RegisteredDispatchToolDeps["dispatch"];
	const checkout = (): string[] => [
		git("rev-parse", "HEAD"),
		git("symbolic-ref", "HEAD"),
		git("status", "--porcelain"),
		git("hash-object", "bench.mjs", "work.mjs"),
		git("worktree", "list", "--porcelain"),
	];
	const before = checkout();
	try {
		await withPancodeEnv({ ...process.env, ...home.env }, () =>
			withTelemetryContext({ sessionId: "contest", agent: { role: "main", id: "contest" } }, () =>
				body({
					deps: { dispatch, getAgentSpecs: () => [], runEvents: createDispatchRunEventRegistry({ journal: null }) },
					runs,
					git,
					root,
					quiet: { warn: () => {}, changed: () => {} },
				}),
			),
		);
		deepStrictEqual(checkout(), before, "the operator's checkout never changes");
	} finally {
		home.cleanup();
	}
}

const BASE = { task: "Make it cheaper.", agent: "coder", writes: [] } satisfies Partial<ContestInput["settings"]>;

describe("contest rounds", () => {
	it("climbs from the best commit, drops a better number that fails its gate, and goes on after its cost cap", async () => {
		const costs = [80, 10, 60];
		await withContest(
			(_model, turn) => costs[turn - 1] as number,
			async ({ deps, runs, git, root, quiet }) => {
				const capped = await runContest({
					deps,
					cwd: root,
					...quiet,
					settings: {
						...BASE,
						form: "climb",
						routes: ["lab/m-a"],
						pick: "score",
						score: { check: "bench", metric: "ms", direction: "min" },
						gates: ["gate"],
						rounds: 3,
						trials: 3,
						costCapUsd: 1.5,
					},
				});
				strictEqual(capped.stop?.reason, "cost-cap", capped.stop?.detail);
				const [first, second] = capped.rounds;
				ok(Math.abs((first?.kept?.gain?.median ?? 0) - 0.2) < 1e-9, first?.detail);
				strictEqual(second?.kept, undefined, "a cost of 10 fails the gate");
				match(second?.detail ?? "", /did not pass/);
				match(runs[1]?.task ?? "", /^- round 1: 1 file changed, .*; \+20\.0% \(95% .*\); kept$/mu);
				match(contestText(capped, "pancode climb"), /reached its cost cap; go on with: pancode climb resume/);

				const done = await resumeContest({ deps, ...quiet, id: capped.id, limits: { costCapUsd: 10 } });
				strictEqual(done.stop?.reason, "finished", done.stop?.detail);
				strictEqual(done.rounds.length, 3);
				const bases = done.rounds.map((round) => round.collective?.board.submissions[0]?.base);
				deepStrictEqual(bases, [done.settings.start, first?.kept?.commit, first?.kept?.commit]);
				strictEqual(git("show", `pancode/climb/${done.id}:work.mjs`), "export const cost = 60;");
				ok(Math.abs((done.stop?.gain?.median ?? 0) - 0.4) < 1e-9, "the gain is over the first commit");
				match(contestText(done, "pancode climb"), new RegExp(`git merge pancode/climb/${done.id}`));

				const settings = { ...capped.settings, gates: [], holdout: "gate" };
				const held = await runContest({ deps, cwd: root, ...quiet, signal: AbortSignal.abort(), settings });
				writeFileSync(join(root, ".pancode/verifiers.yaml"), CHECKS.replace("gate.mjs]", "gate.mjs, more]"));
				await rejects(resumeContest({ deps, ...quiet, id: held.id }), /the checks .* started with changed since/);
			},
		);
	});

	it("keeps an arena's coders unnamed until the vote, then says who was who", async () => {
		await withContest(
			(model) => (model === "m-a" ? 70 : 90),
			async ({ deps, runs, git, root, quiet }) => {
				const blind = await runContest({
					deps,
					cwd: root,
					...quiet,
					settings: { ...BASE, form: "arena", routes: ["lab/m-a", "lab/m-b"], pick: "vote", gates: [], rounds: 1 },
				});
				const ballot = contestText(blind, "pancode arena");
				match(ballot, /waits for your vote on A and B/);
				doesNotMatch(ballot, /\b(?:m-[ab]|lab)\b/);
				for (const { gate } of runs) {
					const checked = validateJobSpec({ agentId: "coder", task: BASE.task, gate });
					ok(checked.ok && checked.spec.gate?.blind === true, "the worker views leave a coder out only while it says blind");
				}
				strictEqual(git("branch", "--list", "pancode/arena/*"), "");

				const voted = await voteContest({ id: blind.id, round: 1, candidate: 2 });
				const text = contestText(voted, "pancode arena");
				const winner = /B won your vote, built by lab\/(m-[ab])/.exec(text)?.[1];
				ok(winner !== undefined, text);
				match(text, new RegExp(`A {2}lab/${winner === "m-a" ? "m-b" : "m-a"}`));
				const kept = git("show", `pancode/arena/${blind.id}/1:work.mjs`);
				strictEqual(kept, `export const cost = ${winner === "m-a" ? 70 : 90};`);
			},
		);
	});
});
