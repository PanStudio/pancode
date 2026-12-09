// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { strict as assert } from "node:assert";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type {
	ExtensionContextV2,
	ExtensionRunCommandRequest,
	ExtensionRunEnd,
	ExtensionRunRequest,
	ExtensionRuns,
	ExtensionVerify,
} from "pancode/sdk/extension";
import { blindOrder } from "../../hub/packs/extensions/arena/runtime/blind.ts";
import { type ArenaHost, type ArenaRunRequest, runArenaCli } from "../../hub/packs/extensions/arena/runtime/cli.ts";
import { contenderWrites, readArenaStream } from "../../hub/packs/extensions/arena/runtime/facts.ts";
import { arenaHost } from "../../hub/packs/extensions/arena/runtime/runner.ts";
import { computeStandings } from "../../hub/packs/extensions/arena/runtime/standings.ts";
import {
	ArenaVoteError,
	listMatches,
	readMatch,
	readVote,
	recordVote,
	writeMatch,
} from "../../hub/packs/extensions/arena/runtime/store.ts";
import type { ArenaMatch } from "../../hub/packs/extensions/arena/runtime/types.ts";
import { ArenaRevealRefused, arenaMatchView, fitArenaView } from "../../hub/packs/extensions/arena/runtime/view.ts";
import {
	type CampaignHost,
	CampaignUsageError,
	HELP,
	runCampaignCli,
} from "../../hub/packs/extensions/campaign/runtime/cli.ts";
import { emptyContextFacts } from "../../hub/packs/extensions/campaign/runtime/context-facts.ts";
import { parseRoster, RosterError, readRoster } from "../../hub/packs/extensions/campaign/runtime/roster.ts";
import {
	entryDirName,
	gradeEntry,
	readProbe,
	readRunEnd,
	runCampaign,
	statusOf,
} from "../../hub/packs/extensions/campaign/runtime/runner.ts";
import {
	type CampaignInput,
	type CampaignResult,
	emptyDigest,
} from "../../hub/packs/extensions/campaign/runtime/types.ts";
import { foldAgentRunFrames, hypothesisFromSummary } from "../../hub/packs/extensions/research/runtime/agent.ts";
import { budgetStop, costFromPricing } from "../../hub/packs/extensions/research/runtime/budget.ts";
import { type ResearchHost, runResearchCli } from "../../hub/packs/extensions/research/runtime/cli.ts";
import { describeGrade } from "../../hub/packs/extensions/research/runtime/format.ts";
import { inScope } from "../../hub/packs/extensions/research/runtime/glob.ts";
import { aaIsNoisy, aaLabel, grade } from "../../hub/packs/extensions/research/runtime/grader.ts";
import { researchElapsedMs } from "../../hub/packs/extensions/research/runtime/resume.ts";
import { parseJournal } from "../../hub/packs/extensions/research/runtime/store.ts";
import { match, sum, vote } from "../harness/arena-extension-fixtures.js";

describe("extension-arena-cli", () => {
	function fakeHost(overrides: Partial<ArenaHost> = {}): { host: () => ArenaHost; runs: ArenaRunRequest[] } {
		const runs: ArenaRunRequest[] = [];
		const host: ArenaHost = {
			root: join(mkdtempSync(join(tmpdir(), "arena-cli-")), "arena"),
			yoloRefusal: async () => null,
			run: async (request) => {
				runs.push(request);
				throw new Error("not in this test");
			},
			...overrides,
		};
		return { host: () => host, runs };
	}

	describe("arena argument parsing", () => {
		it("reads --help after -- as prompt text, not a request for help", async () => {
			const { host } = fakeHost();
			const prompt = await runArenaCli(["show", "--", "--help"], host);
			assert.notEqual(prompt.exitCode, 0);
			assert.doesNotMatch(prompt.stdout, /Usage:/);
			const help = await runArenaCli(["show", "--help", "--", "x"], host);
			assert.equal(help.exitCode, 0);
			assert.match(help.stdout, /Usage:/);
		});

		it("never takes the next flag as a value flag's value (I-21)", async () => {
			const { host, runs } = fakeHost();
			assert.equal((await runArenaCli(["run", "--contender", "--timeout", "p"], host)).exitCode, 2);
			assert.equal((await runArenaCli(["list", "--suite", "--reveal"], host)).exitCode, 2);
			assert.equal(runs.length, 0);
		});

		it("answers a usage error as one diagnostic, and as JSON under --json", async () => {
			const { host } = fakeHost();
			const result = await runArenaCli(["run", "--contender", "a/b", "--contender", "c/d", "--json"], host);
			assert.equal(result.exitCode, 2);
			assert.deepEqual(JSON.parse(result.stdout), {
				version: 1,
				ok: false,
				error: { code: "usage", message: "arena run needs a prompt" },
			});
			assert.equal(result.stderr, "pancode arena run: arena run needs a prompt\nsee: pancode arena run --help\n");
		});

		it("refuses a timeout or spend above the declared run ceilings before any run", async () => {
			const { host, runs } = fakeHost();
			const run = (...flags: string[]) =>
				runArenaCli(["run", "--contender", "a/b", "--contender", "c/d", ...flags, "--", "fix"], host);
			assert.match((await run("--timeout", "86401")).stderr, /--timeout takes at most 86400 seconds/);
			assert.match((await run("--max-cost-usd", "1000.5")).stderr, /--max-cost-usd takes at most 1000/);
			assert.equal(runs.length, 0);
			await run("--timeout", "86400", "--max-cost-usd", "1000");
			assert.deepEqual([runs[0]?.timeoutSeconds, runs[0]?.maxCostUsd, runs[0]?.prompt], [86400, 1000, "fix"]);
		});

		it("refuses yolo the host cannot contain as a usage error, before the match", async () => {
			const { host, runs } = fakeHost({ yoloRefusal: async () => "unconfined yolo is refused here" });
			const result = await runArenaCli(
				["run", "--contender", "a/b", "--contender", "c/d", "--autonomy", "yolo", "--", "fix"],
				host,
			);
			assert.equal(result.exitCode, 2);
			assert.match(result.stderr, /unconfined yolo is refused here/);
			assert.equal(runs.length, 0);
		});
	});

	interface Call {
		op: string;
		arg?: unknown;
	}

	/** A host context whose services record each call; every run streams one frame and then waits for the signal. */
	function fakeContext(options: { abortAfterStart?: boolean; resolve?: unknown } = {}) {
		const calls: Call[] = [];
		const controller = new AbortController();
		const projectDir = mkdtempSync(join(tmpdir(), "arena-run-"));
		let worktree = 0;
		let started = 0;
		const ctx = {
			projectDir,
			signal: controller.signal,
			snapshot: { workspace: "/work" },
			progress: (text: string) => calls.push({ op: "progress", arg: text }),
			runs: {
				refusal: async () => null,
				start: async (request: { model: string }) => {
					calls.push({ op: "start", arg: request });
					started++;
					if (options.abortAfterStart === true && started === 2) queueMicrotask(() => controller.abort());
					return { id: `run-${request.model}` };
				},
				frames: async (id: string, { cursor }: { cursor: number }) => {
					if (cursor > 0) {
						if (!controller.signal.aborted && options.abortAfterStart === true)
							await new Promise((done) => controller.signal.addEventListener("abort", done, { once: true }));
						return { frames: [], next: cursor, done: true };
					}
					return {
						frames: [
							{ type: "session", id: `sess-${id}` },
							{ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: `did ${id}` }] } },
						],
						next: 2,
						done: false,
					};
				},
				wait: async (id: string) => {
					calls.push({ op: "wait", arg: id });
					return controller.signal.aborted
						? { exitCode: 130, outcome: "canceled", stderrTail: "" }
						: { exitCode: 0, outcome: "succeeded", stderrTail: "" };
				},
				cancel: async (id: string) => {
					calls.push({ op: "cancel", arg: id });
				},
			},
			worktrees: {
				git: async (_place: unknown, args: string[]) => {
					calls.push({ op: "git", arg: args });
					if (args[0] === "rev-parse")
						return { exitCode: 0, stdout: args.includes("HEAD") ? "base\n" : "/repo\n", stderr: "" };
					return { exitCode: 0, stdout: args.includes("--numstat") ? "1\t0\tanswer.txt\n" : "+answer\n", stderr: "" };
				},
				create: async (request: unknown) => {
					calls.push({ op: "create", arg: request });
					return { id: `t-${++worktree}` };
				},
				copy: async (id: string, files: unknown) => {
					calls.push({ op: "copy", arg: [id, files] });
				},
				commit: async (id: string, message: string) => {
					calls.push({ op: "commit", arg: [id, message] });
					return { head: `${id}-${message.replace(" ", "-")}` };
				},
				remove: async (id: string) => {
					calls.push({ op: "remove", arg: id });
				},
			},
			verify: {
				resolve: async () =>
					options.resolve ?? { ok: true, kind: "catalog", inputs: [".pancode/verifiers.yaml", "ref.json"] },
				check: async (id: string, place: unknown) => {
					calls.push({ op: "check", arg: [id, place] });
					return { exitCode: 0, text: `check ${id} passed\n` };
				},
			},
		};
		return { ctx: ctx as unknown as ExtensionContextV2, calls, projectDir };
	}

	const REQUEST: ArenaRunRequest = {
		prompt: "fix it",
		contenders: [
			{ connection: "a", model: "m1" },
			{ connection: "b", model: "m2" },
		],
		seed: 1,
		suite: null,
		timeoutSeconds: 60,
		maxCostUsd: null,
		check: "unit",
		readOnly: false,
		autonomy: "default",
	};

	describe("arena runner", () => {
		it("runs each contender in its own worktree, copies the check inputs twice, and diffs from the inputs commit", async () => {
			const { ctx, calls, projectDir } = fakeContext();
			const host = arenaHost(ctx);
			const match = await host.run(REQUEST);
			assert.equal(match.status, "complete", match.error ?? "");
			assert.equal(match.isolation, "worktree");
			assert.equal(match.baselineSha, "base");
			assert.deepEqual(
				calls.filter((call) => call.op === "create").map((call) => call.arg),
				[{ base: "base" }, { base: "base" }],
			);
			assert.equal(calls.filter((call) => call.op === "copy").length, 4, "before the contender and before its check");
			const diffs = calls
				.filter((call) => call.op === "git" && (call.arg as string[])[0] === "diff")
				.map((call) => call.arg as string[]);
			assert.ok(diffs.every((args) => /^t-\d-arena-inputs$/.test(args[args.indexOf("--") - 2] as string)));
			assert.deepEqual(diffs[0]?.slice(-3), ["--", ":/", ":(top,exclude).pancode"]);
			assert.deepEqual(
				calls.filter((call) => call.op === "remove").map((call) => call.arg),
				["t-1", "t-2"],
			);
			const saved = readMatch(projectDir, match.id);
			assert.equal(saved?.status, "complete");
			const first = saved?.contenders[0]?.facts;
			assert.deepEqual([first?.writes, first?.check?.tail, first?.diff?.files], [1, "check unit passed", 1]);
			assert.equal(readFileSync(join(projectDir, match.id, "contender-1.diff"), "utf8"), "+answer\n");
			assert.match(readFileSync(join(projectDir, match.id, "contender-1.ndjson"), "utf8"), /"sess-run-m1"/);
		});

		it("cancels every run on interrupt, records the match as failed and still removes the worktrees", async () => {
			const { ctx, calls, projectDir } = fakeContext({ abortAfterStart: true });
			const match = await arenaHost(ctx).run(REQUEST);
			assert.equal(match.status, "failed");
			assert.equal(match.error, "canceled before every contender finished");
			assert.deepEqual(
				calls
					.filter((call) => call.op === "cancel")
					.map((call) => call.arg)
					.sort(),
				["run-m1", "run-m2"],
			);
			assert.equal(calls.filter((call) => call.op === "check").length, 0, "no check runs after the interrupt");
			assert.equal(calls.filter((call) => call.op === "remove").length, 2);
			assert.equal(readMatch(projectDir, match.id)?.contenders[0]?.facts?.check?.tail, "canceled before the check ran");
		});

		it("refuses a check the project cannot resolve before any worktree or run", async () => {
			const { ctx, calls } = fakeContext({ resolve: { ok: false, message: "no check 'unit'" } });
			const result = await runArenaCli(
				["run", "--contender", "a/m1", "--contender", "b/m2", "--check", "unit", "--", "x"],
				() => arenaHost(ctx),
			);
			assert.equal(result.exitCode, 1);
			assert.equal(result.stderr, "error: arena --check unit: no check 'unit'\n");
			assert.deepEqual(
				calls.filter((call) => call.op !== "progress"),
				[],
			);
		});
	});
});

describe("extension-arena-facts", () => {
	function frames(...values: unknown[]): string {
		return values.map((value) => JSON.stringify(value)).join("\n");
	}

	describe("arena stream facts", () => {
		it("counts writes, blocks and errors and keeps unpriced cost unmeasured", () => {
			const facts = readArenaStream(
				frames(
					{ type: "session", id: "sess1" },
					{ type: "tool_execution_end", actionClass: "write", outcome: "ok", isError: false },
					{ type: "tool_execution_end", actionClass: "write", outcome: "blocked", decision: "blocked", isError: true },
					{ type: "tool_execution_end", actionClass: "read", outcome: "error", isError: true },
					{ type: "tool_execution_end", actionClass: "read", outcome: "ok", decision: "denied" },
					{ type: "turn_end", message: { role: "assistant", content: [{ type: "toolCall" }] } },
					{ type: "turn_end", message: { role: "assistant", content: [{ type: "text", text: "done here" }] } },
					{ type: "agent_end", usage: { totalTokens: sum(10), cost: { usd: sum(0, 2), free: false } } },
					{ type: "agent_end", usage: { totalTokens: sum(5), cost: { usd: sum(0, 1), free: false } } },
					"not json",
				),
			);
			assert.equal(facts.sessionId, "sess1");
			assert.deepEqual([facts.toolCalls, facts.writes, facts.blocks, facts.toolErrors, facts.turns], [4, 1, 2, 1, 2]);
			assert.equal(facts.finalText, "done here");
			assert.equal(facts.totalTokens?.measured, 15);
			assert.equal(facts.cost?.usd.unknownCount, 3);
			assert.equal(facts.cost?.usd.measured, 0);
		});

		it("counts a gateway chain as its steps, not its steps and the wrapper frame", () => {
			const facts = readArenaStream(
				frames(
					{ type: "tool_execution_end", toolCallId: "c1", toolName: "gateway", outcome: "error", isError: true },
					{ type: "tool_execution_end", toolCallId: "c1:w", parentToolCallId: "c1", actionClass: "write", outcome: "ok" },
					{ type: "tool_execution_end", toolCallId: "c1:r", parentToolCallId: "c1", outcome: "error", isError: true },
					{ type: "tool_execution_end", toolCallId: "g2", toolName: "gateway", outcome: "ok" },
				),
			);
			assert.deepEqual([facts.toolCalls, facts.writes, facts.toolErrors], [3, 1, 1]);
		});

		it("counts a file an extension tool wrote, which the stream reports as execute", () => {
			const facts = readArenaStream(
				frames({ type: "tool_execution_end", toolName: "extension_desk__record", actionClass: "execute", outcome: "ok" }),
			);
			assert.equal(facts.writes, 0);
			assert.equal(contenderWrites(facts.writes, { files: 1, insertions: 25, deletions: 0 }), 1);
			assert.equal(contenderWrites(3, { files: 1, insertions: 2, deletions: 0 }), 3, "edits to one file keep their count");
			assert.equal(contenderWrites(0, null), 0, "a read-only contender has no diff");
		});
	});

	describe("arena blind order", () => {
		it("is a seeded permutation", () => {
			assert.deepEqual(blindOrder(4, 7), blindOrder(4, 7));
			assert.deepEqual([...blindOrder(4, 7)].sort(), [0, 1, 2, 3]);
			const seen = new Set<string>();
			for (let seed = 0; seed < 50; seed++) seen.add(blindOrder(3, seed).join(""));
			assert.ok(seen.size > 3, "different seeds give different orders");
		});
	});

	describe("arena standings", () => {
		const duel = (n: number, choice: string) => ({
			match: match(`20260101-00000${n}-0000`, [
				["x", "strong"],
				["y", "weak"],
			]),
			vote: vote(choice),
		});

		it("tallies wins, ties and both-bad, and scores only past the vote floor", () => {
			const entries = [
				...[0, 1, 2, 3].map((n) => duel(n, "A")),
				duel(4, "tie"),
				duel(5, "both-bad"),
				{ match: duel(6, "A").match, vote: null },
				{
					match: match("20260101-000007-0000", [
						["x", "strong"],
						["x", "strong"],
					]),
					vote: vote("A"),
				},
			];
			const result = computeStandings(entries);
			assert.equal(result.matches, 8);
			assert.equal(result.votedMatches, 6);
			const [first, second] = result.standings;
			assert.equal(first?.identity, "x/strong");
			assert.deepEqual([first?.wins, first?.losses, first?.ties, first?.bad, first?.votes], [4, 0, 1, 1, 6]);
			assert.deepEqual([second?.wins, second?.losses], [0, 4]);
			assert.ok((first?.score ?? 0) > 1000 && (second?.score ?? 2000) < 1000);
			assert.ok(computeStandings(entries.slice(0, 2)).standings.every((s) => s.score === null));
			assert.equal(computeStandings(entries, "other").standings.length, 0);
		});

		it("rates by Elo, replayed in match order whatever order the records arrive in", () => {
			// x wins five, then y wins the sixth: 1067/933 after the streak, 1045/955 after the upset.
			const entries = [duel(0, "A"), duel(1, "A"), duel(2, "A"), duel(3, "A"), duel(4, "A"), duel(5, "B")];
			for (const order of [entries, [...entries].reverse()]) {
				const scores = Object.fromEntries(computeStandings(order).standings.map((s) => [s.identity, s.score]));
				assert.deepEqual(scores, { "x/strong": 1045, "y/weak": 955 });
			}
		});

		it("does not count a vote whose label names no contender", () => {
			const result = computeStandings([duel(0, "A"), ...[1, 2, 3, 4].map((n) => duel(n, "D"))]);
			assert.equal(result.votedMatches, 1);
			assert.ok(result.standings.every((s) => s.votes === 1 && s.score === null));
		});

		it("splits K across a many-way match and leaves ratings alone on both-bad", () => {
			const four = (n: number, choice: string) => ({
				match: match(`20260101-00000${n}-0000`, [
					["x", "a"],
					["x", "b"],
					["x", "c"],
					["x", "d"],
				]),
				vote: vote(choice),
			});
			const won = computeStandings([0, 1, 2, 3, 4].map((n) => four(n, "A"))).standings;
			assert.equal(won[0]?.identity, "x/a");
			assert.deepEqual(
				won.map((s) => s.score),
				[1071, 976, 976, 976],
			);
			assert.ok(
				computeStandings([0, 1, 2, 3, 4].map((n) => four(n, "both-bad"))).standings.every((s) => s.score === 1000),
			);
			assert.ok(computeStandings([0, 1, 2, 3, 4].map((n) => four(n, "tie"))).standings.every((s) => s.score === 1000));
		});
	});
});

describe("extension-arena-store", () => {
	const scratch = (): string => join(mkdtempSync(join(tmpdir(), "arena-")), "arena");
	const pair: Array<[string, string]> = [
		["t1", "m1"],
		["t2", "m2"],
	];

	describe("arena votes and reveal", () => {
		it("hides identity until a vote, refuses early reveal, and journals replacements", async () => {
			const root = scratch();
			const id = "20260101-000000-abcd";
			writeMatch(root, match(id, pair, { order: [1, 0] }));
			const blind = arenaMatchView(root, match(id, pair, { order: [1, 0] }), null);
			assert.equal(blind.revealed, false);
			assert.ok(blind.entries.every((entry) => entry.reveal === null));
			assert.equal(blind.entries[0]?.finalText, "answer 1");
			assert.doesNotMatch(JSON.stringify(blind), /t1|m2|"tokens"|"cost"|durationMs/);
			assert.throws(() => arenaMatchView(root, match(id, pair), null, { reveal: true }), ArenaRevealRefused);

			await assert.rejects(recordVote(root, id, { choice: "C", note: null, replace: false }), ArenaVoteError);
			await recordVote(root, id, { choice: "A", note: "cleaner", replace: false });
			await assert.rejects(recordVote(root, id, { choice: "B", note: null, replace: false }), /--replace/);
			const replaced = await recordVote(root, id, { choice: "B", note: null, replace: true });
			assert.equal(replaced.replaced, true);
			assert.equal(readVote(root, id)?.choice, "B");
			assert.equal(readFileSync(join(root, "votes.jsonl"), "utf8").trim().split("\n").length, 2);

			const listed = listMatches(root);
			const shown = arenaMatchView(root, listed[0]?.match as ArenaMatch, listed[0]?.vote ?? null, { reveal: true });
			assert.equal(shown.entries[0]?.reveal?.connection, "t2");
			assert.equal(shown.entries[0]?.reveal?.cost, "not measured");
		});

		it("refuses a vote on a match that has not completed", async () => {
			const root = scratch();
			const id = "20260101-000000-0001";
			writeMatch(root, match(id, pair, { status: "running" }));
			await assert.rejects(recordVote(root, id, { choice: "A", note: null, replace: false }), /running/);
		});

		it("redacts contender identities, sessions and worktrees before a vote and keeps them raw after", () => {
			const root = scratch();
			const id = "20260101-000000-feed";
			const raw =
				"connection t2 not found in settings.connections; model gpt-6-luna. session sess-abc at /r/.pancode/worktrees/ext-arena/t-0123456789abcdef (contender 2)";
			const failed = match(
				id,
				[
					["t1", "m1"],
					["t2", "gpt-6-luna"],
				],
				{ order: [1, 0], error: "contender 2 failed: connection t2 not found" },
			);
			const second = failed.contenders[1];
			const answer =
				"Fixed /repo/.pancode/worktrees/ext-arena/t-0123456789abcdef/src/foo.ts; log in /state/sessions/sess-abc.json, model gpt-6-luna";
			if (second?.facts) {
				second.facts.sessionId = "sess-abc";
				second.facts.error = raw;
				second.facts.check = { id: "unit", exitCode: 1, tail: `fail in ${raw}` };
				second.facts.finalText = answer;
			}
			writeMatch(root, failed);
			mkdirSync(join(root, id), { recursive: true });
			writeFileSync(join(root, id, "contender-2.diff"), "+// tuned for gpt-6-luna via t2/gpt-6-luna\n");
			const blind = arenaMatchView(root, failed, null);
			assert.equal(
				blind.entries[0]?.finalText,
				"Fixed [worktree]/src/foo.ts; log in /state/sessions/[hidden].json, model [hidden]",
			);
			assert.equal(blind.entries[0]?.diff, "+// tuned for [hidden] via [hidden]\n");
			const text = JSON.stringify([
				blind.error,
				...blind.entries.map((entry) => [entry.error, entry.check, entry.finalText, entry.diff]),
			]);
			assert.doesNotMatch(text, /\bt2\b|gpt-6-luna|sess-abc|0123456789abcdef|contender 2/);
			const shown = arenaMatchView(root, failed, vote("A"), { reveal: true });
			assert.equal(shown.entries[0]?.error, raw);
			assert.equal(shown.entries[0]?.finalText, answer);
			assert.equal(shown.error, "contender 2 failed: connection t2 not found");
		});
	});

	describe("arena vote lock", () => {
		it("lets exactly one of several concurrent processes land a first vote", async () => {
			const root = scratch();
			const base = join(root, "..");
			const id = "20260101-000000-1111";
			writeMatch(root, match(id, pair));
			const go = join(base, "go");
			const script = join(base, "voter.mjs");
			writeFileSync(
				script,
				`import { existsSync } from "node:fs";
const { recordVote } = await import(${JSON.stringify(join(import.meta.dirname, "../../hub/packs/extensions/arena/runtime/store.ts"))});
while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 5));
try { await recordVote(${JSON.stringify(root)}, ${JSON.stringify(id)}, { choice: process.argv[2], note: null, replace: false }); console.log("ok"); }
catch (error) { console.log("refused " + error.message); }
`,
			);
			const voters = ["A", "B", "tie", "A", "B", "both-bad"].map(
				(choice) =>
					new Promise<string>((done, fail) => {
						const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", script, choice], {
							stdio: ["ignore", "pipe", "inherit"],
						});
						let out = "";
						child.stdout.on("data", (chunk) => {
							out += chunk;
						});
						child.on("error", fail);
						child.on("close", () => done(out.trim()));
					}),
			);
			await new Promise((r) => setTimeout(r, 1500));
			writeFileSync(go, "");
			const outcomes = await Promise.all(voters);
			assert.equal(outcomes.filter((line) => line === "ok").length, 1, outcomes.join("\n"));
			assert.ok(
				outcomes.every((line) => line === "ok" || /already has a vote/.test(line)),
				outcomes.join("\n"),
			);
			assert.equal(readFileSync(join(root, "votes.jsonl"), "utf8").trim().split("\n").length, 1);
		});
	});

	describe("arena answer budget", () => {
		it("cuts the longest diff first, then the longest final text, until the answer fits", () => {
			const root = scratch();
			const id = "20260101-000000-b0d9";
			const m = match(id, pair);
			const first = m.contenders[0];
			if (first?.facts) first.facts.finalText = "f".repeat(20_000);
			writeMatch(root, m);
			writeFileSync(join(root, id, "contender-1.diff"), "d".repeat(30_000));
			writeFileSync(join(root, id, "contender-2.diff"), "e".repeat(5_000));
			const render = (view: ReturnType<typeof arenaMatchView>): string => JSON.stringify(view);
			const view = arenaMatchView(root, m, null);
			const fitted = fitArenaView(view, render, 40_000);
			assert.ok(Buffer.byteLength(JSON.stringify(fitted)) <= 40_000);
			assert.equal(view.entries[0]?.diffTruncated, true);
			assert.equal(view.entries[1]?.diffTruncated, false, "the shorter diff is left whole");
			assert.equal(view.entries[0]?.finalText.length, 20_000, "final text is cut only once the diffs are gone");

			const tight = arenaMatchView(root, m, null);
			fitArenaView(tight, render, 8_000);
			assert.deepEqual(
				tight.entries.map((entry) => entry.diff),
				["", ""],
			);
			assert.match(tight.entries[0]?.finalText ?? "", /\[final text cut to fit the answer;/);
		});
	});
});

describe("extension-campaign-cli", () => {
	interface Setup {
		root: string;
		args: string[];
		host: (overrides?: Partial<CampaignHost>) => () => CampaignHost;
		runs: CampaignInput[];
	}

	function setup(): Setup {
		const root = mkdtempSync(join(tmpdir(), "campaign-cli-"));
		mkdirSync(join(root, "fixture"));
		writeFileSync(join(root, "roster.yaml"), JSON.stringify({ roster: [{ connection: "t", model: "m" }] }));
		writeFileSync(join(root, "answers.yaml"), "answers: []\n");
		const args = [
			"run",
			"--fixture",
			join(root, "fixture"),
			"--roster",
			join(root, "roster.yaml"),
			"--answers",
			join(root, "answers.yaml"),
			"--prompt",
			"go",
			"--out",
			join(root, "out"),
		];
		const runs: CampaignInput[] = [];
		const host =
			(overrides: Partial<CampaignHost> = {}) =>
			(): CampaignHost => ({
				path: (flag) => {
					const index = args.indexOf(flag);
					return args[index + 1] as string;
				},
				readText: (file) => readFileSync(file, "utf8"),
				yaml: async (text) => JSON.parse(text),
				answersRefusal: async () => null,
				yoloRefusal: async () => null,
				run: async (input) => {
					runs.push(input);
					return result(input, ["completed", "failed"]);
				},
				interrupted: () => false,
				...overrides,
			});
		return { root, args, host, runs };
	}

	function result(input: CampaignInput, statuses: Array<CampaignResult["entries"][number]["status"]>): CampaignResult {
		return {
			schemaVersion: 2,
			fixture: input.fixture,
			answers: input.answersFile,
			prompt: input.prompt,
			out: input.out,
			timeoutSeconds: input.timeoutSeconds,
			repeat: 1,
			autonomy: input.autonomy,
			grader: input.grader,
			arm: input.arm,
			startedAt: "2026-01-01T00:00:00.000Z",
			completedAt: "2026-01-01T00:01:00.000Z",
			canceled: false,
			entries: statuses.map((status, index) => ({
				schemaVersion: 2,
				arm: input.arm,
				index,
				repetition: 0,
				label: `e${index}`,
				connection: "t",
				model: "m",
				thinking: null,
				status,
				exitCode: status === "completed" ? 0 : 1,
				startedAt: null,
				wallMs: 1500,
				dir: join(input.out, `0${index + 1}-e${index}`),
				metrics: { ...emptyDigest(), gates: { reached: ["c1"], interviews: 1, answered: 1, unscripted: 0, unanswered: 0 } },
				completion: { claimed: "done", assessed: "partly_done", facts: ["failed_check"] },
				verification: null,
				grade:
					index === 0
						? {
								checks: [
									{ id: "hidden", execution: "succeeded", validation: "passed", exitCode: 0, durationMs: 9, passed: true },
									{ id: "edge", execution: "succeeded", validation: "failed", exitCode: 1, durationMs: 9, passed: false },
								],
								passed: 1,
								total: 2,
								error: null,
							}
						: null,
				context:
					index === 0
						? {
								...emptyContextFacts(),
								sessions: 1,
								window: 50_000,
								peakContextTokens: 41_234,
								pruned: { llm_summary: { count: 2, tokensRemoved: 30_000, triggers: { auto: 1, overflow: 1 } } },
								compactions: { committed: 2 },
							}
						: null,
				desk: null,
				error: status === "completed" ? null : "boom\nbang",
			})),
		};
	}

	const usage = (message: string): string => `error: campaign: ${message}\n  see pancode campaign --help\n`;

	describe("campaign command line", () => {
		it("prints help for no command, --help and -h anywhere", async () => {
			const { host } = setup();
			for (const args of [[], ["--help"], ["run", "-h"], ["run", "--fixture", "x", "--help"]]) {
				const answer = await runCampaignCli(args, host());
				assert.equal(answer.exitCode, 0);
				assert.equal(answer.stdout, `${HELP}\n`);
			}
		});

		it("words usage errors as the core command did, in its order", async () => {
			const { args, host, root } = setup();
			const cases: Array<[string[], string]> = [
				[["frob"], "unknown campaign command: frob"],
				[["run"], "campaign run needs --fixture"],
				[["run", "--fixture", "f"], "campaign run needs --out"],
				[[...args, "--bogus"], "unknown option: --bogus"],
				[[...args, "stray"], "unexpected argument: stray"],
				[[...args, "--out", "o2"], "--out given more than once"],
				[[...args, "--timeout"], "--timeout needs a value"],
				[[...args, "--probe", "nocolon"], "--probe takes <extension>:<command>, got 'nocolon'"],
				[[...args, "--timeout", "0"], "--timeout takes a positive whole number of seconds"],
				[[...args, "--timeout", "86401"], "--timeout takes at most 86400 seconds"],
				[[...args, "--repeat", "x"], "--repeat takes a positive whole number"],
				[[...args, "--autonomy", "wild"], "--autonomy takes default or yolo"],
				[[...args.slice(0, 8), "  ", ...args.slice(9)], "campaign run needs --prompt"],
			];
			for (const [argv, message] of cases) {
				const answer = await runCampaignCli(argv, host());
				assert.equal(answer.stderr, usage(message), argv.join(" "));
				assert.equal(answer.exitCode, 2);
			}
			const missingFixture = args.map((arg) => (arg === join(root, "fixture") ? join(root, "nofix") : arg));
			const answer = await runCampaignCli(
				missingFixture,
				setup().host({ path: (flag) => missingFixture[missingFixture.indexOf(flag) + 1] as string }),
			);
			assert.equal(answer.stderr, usage(`--fixture ${join(root, "nofix")} does not exist`));
		});

		it("takes a value flag's next argument as its value even when it starts with --", async () => {
			const { args, host } = setup();
			const answer = await runCampaignCli([...args.slice(0, 8), "--json", ...args.slice(9)], host());
			assert.equal(answer.exitCode, 0);
		});

		it("prefixes the file to roster, answers and path refusals", async () => {
			const { args, host, root } = setup();
			writeFileSync(join(root, "bad.yaml"), JSON.stringify({ roster: [{ connection: "t" }] }));
			const roster = await runCampaignCli(
				args,
				host({
					readText: (file) => (file.endsWith("roster.yaml") ? JSON.stringify({ roster: [{ connection: "t" }] }) : ""),
				}),
			);
			assert.equal(
				roster.stderr,
				usage(`--roster ${join(root, "roster.yaml")}: roster[0].model: expected a non-empty string`),
			);
			const unreadable = await runCampaignCli(
				args,
				host({
					readText: () => {
						throw new Error("ENOENT: gone");
					},
				}),
			);
			assert.equal(unreadable.stderr, usage(`--roster ${join(root, "roster.yaml")}: cannot read the file: ENOENT: gone`));
			const answers = await runCampaignCli(args, host({ answersRefusal: async () => "answers: expected a list" }));
			assert.equal(answers.stderr, usage(`--answers ${join(root, "answers.yaml")}: answers: expected a list`));
			const inside = args.map((arg) => (arg === join(root, "out") ? join(root, "fixture", "sub") : arg));
			const nested = await runCampaignCli(inside, host({ path: (flag) => inside[inside.indexOf(flag) + 1] as string }));
			assert.equal(
				nested.stderr,
				usage(`--out ${join(root, "fixture", "sub")} is inside the fixture; the fixture is copied whole`),
			);
			symlinkSync(join(root, "fixture"), join(root, "fixture-link"));
			const viaLink = args.map((arg) =>
				arg === join(root, "fixture")
					? join(root, "fixture-link")
					: arg === join(root, "out")
						? join(root, "fixture", "sub")
						: arg,
			);
			const nestedViaLink = await runCampaignCli(
				viaLink,
				host({ path: (flag) => viaLink[viaLink.indexOf(flag) + 1] as string }),
			);
			assert.equal(
				nestedViaLink.stderr,
				usage(`--out ${join(root, "fixture", "sub")} is inside the fixture; the fixture is copied whole`),
			);
			const fileFixture = args.map((arg) => (arg === join(root, "fixture") ? join(root, "roster.yaml") : arg));
			const notDir = await runCampaignCli(
				fileFixture,
				host({ path: (flag) => fileFixture[fileFixture.indexOf(flag) + 1] as string }),
			);
			assert.equal(notDir.stderr, usage(`--fixture ${join(root, "roster.yaml")} is not a directory`));
			mkdirSync(join(root, "out"));
			writeFileSync(join(root, "out", "x"), "");
			const full = await runCampaignCli(args, host());
			assert.equal(full.exitCode, 2);
			assert.equal(
				full.stderr,
				usage(`--out ${join(root, "out")} already holds files; name an absent or empty directory`),
			);
		});

		it("refuses a path no grant opened, and yolo the host cannot contain", async () => {
			const { args, host } = setup();
			const ungranted = await runCampaignCli(
				args,
				host({
					path: (flag) => {
						throw new CampaignUsageError(`${flag} not granted`);
					},
				}),
			);
			assert.equal(ungranted.stderr, usage("--fixture not granted"));
			const yolo = await runCampaignCli([...args, "--autonomy", "yolo"], host({ yoloRefusal: async () => "no sandbox" }));
			assert.equal(yolo.stderr, usage("no sandbox"));
		});

		it("passes a grader holding a catalog and no --out, and refuses any other", async () => {
			const { args, host, root, runs } = setup();
			const withGrader = (grader: string): string[] => [...args, "--grader", grader];
			const pathOf = (list: string[]) => (flag: string) => list[list.indexOf(flag) + 1] as string;
			mkdirSync(join(root, "grader"));
			const empty = withGrader(join(root, "grader"));
			assert.equal(
				(await runCampaignCli(empty, host({ path: pathOf(empty) }))).stderr,
				usage(`--grader ${join(root, "grader")} holds no .pancode/verifiers.yaml to judge with`),
			);
			mkdirSync(join(root, "grader", ".pancode"));
			writeFileSync(join(root, "grader", ".pancode", "verifiers.yaml"), "version: 2\nchecks: []\n");
			const holdsOut = withGrader(join(root, "grader")).map((arg) =>
				arg === join(root, "out") ? join(root, "grader", "out") : arg,
			);
			assert.equal(
				(await runCampaignCli(holdsOut, host({ path: pathOf(holdsOut) }))).stderr,
				usage(`--out ${join(root, "grader", "out")} is inside the grader; the grader is copied whole`),
			);
			const answer = await runCampaignCli(empty, host({ path: pathOf(empty) }));
			assert.equal(answer.exitCode, 0, answer.stderr);
			assert.equal(runs[0]?.grader, join(root, "grader"));
		});

		it("records --arm on the input and the summary, and refuses a label it cannot be", async () => {
			const { args, host, runs } = setup();
			const answer = await runCampaignCli([...args, "--arm", "fold-off"], host());
			assert.equal(runs[0]?.arm, "fold-off");
			assert.ok(answer.stdout.includes("\narm fold-off\nentries and logs under "));
			assert.equal(
				(await runCampaignCli([...args, "--arm", "-x y"], host())).stderr,
				usage("--arm takes at most 80 letters, digits and . _ @ / : + -, starting with a letter or digit"),
			);
		});

		it("runs with the answers text and the longest timeout by default, forwards --repeat, and gates --exit-code on fail", async () => {
			const { args, host, runs } = setup();
			const answer = await runCampaignCli([...args, "--json"], host());
			assert.equal(answer.exitCode, 0);
			assert.equal(runs[0]?.answers, "answers: []\n");
			assert.equal(runs[0]?.timeoutSeconds, 86_400);
			const document = JSON.parse(answer.stdout);
			assert.deepEqual(document.completion, { state: "completed", stopReason: null });
			assert.equal(document.verdict.aggregate, "partial");
			assert.equal((await runCampaignCli([...args, "--exit-code"], host())).exitCode, 1);

			const repeated = await runCampaignCli([...args, "--repeat", "2", "--json"], host());
			assert.equal(repeated.exitCode, 0);
			assert.equal(runs[2]?.repeat, 2);

			const allFailed = await runCampaignCli(
				[...args, "--json", "--exit-code"],
				host({ run: async (input) => result(input, ["failed", "unscripted"]) }),
			);
			assert.equal(allFailed.exitCode, 1);
			assert.equal(JSON.parse(allFailed.stdout).verdict.aggregate, "fail");
		});

		it("renders the table with its notes", async () => {
			const { args, host, root } = setup();
			const answer = await runCampaignCli(args, host());
			const lines = answer.stdout.split("\n");
			assert.match(
				lines[0] ?? "",
				/^ENTRY {2}STATUS +EXIT {2}DONE +GRADE {2}GATES {2}REFUSALS h\/t {2}LOOP {2}INPUT {2}FRESH {2}CACHED {2}OUTPUT {2}CONTEXT +WALL {2}DESK$/,
			);
			assert.match(
				lines[1] ?? "",
				/^e0 +completed +0 +done>partly_done +1\/2 +1 +0\/0 +0 +- +- +- +- +41\.2K\/50\.0K +1\.5s +-$/,
			);
			assert.ok(answer.stdout.includes("e0: context llm_summary 2 (auto 1, overflow 1) -30.0K; compactions committed 2"));
			assert.ok(answer.stdout.includes("e0: grade missed edge (failed)"));
			assert.ok(answer.stdout.includes("e1: boom / bang"));
			assert.ok(answer.stdout.includes("e0: completion facts failed_check"));
			assert.ok(answer.stdout.endsWith(`\nentries and logs under ${join(root, "out")}\n`));
		});

		it("reports any other failure with exit 1", async () => {
			const { args, host } = setup();
			const answer = await runCampaignCli(
				args,
				host({
					run: async () => {
						throw new Error("no runs service");
					},
				}),
			);
			assert.equal(answer.stderr, "error: campaign: no runs service\n");
			assert.equal(answer.exitCode, 1);
		});
	});
});

describe("extension-campaign-roster", () => {
	const yaml = async (text: string): Promise<unknown> => JSON.parse(text);

	describe("campaign roster", () => {
		it("defaults a label from connection, model and thinking", () => {
			assert.deepEqual(
				parseRoster({
					roster: [
						{ connection: "t", model: "m", thinking: "high" },
						{ connection: "t", model: "n" },
					],
				}),
				[
					{ connection: "t", model: "m", thinking: "high", label: "t/m@high" },
					{ connection: "t", model: "n", thinking: null, label: "t/n" },
				],
			);
		});

		it("names the offending entry", () => {
			const cases: Array<[unknown, RegExp]> = [
				[null, /^roster: expected a mapping with one key, roster$/],
				[{ roster: [], extra: 1 }, /^extra: unknown key/],
				[{ roster: [] }, /^roster: expected a non-empty list/],
				[{ roster: [{ connection: "t" }] }, /^roster\[0\]\.model: expected a non-empty string$/],
				[
					{ roster: [{ connection: "t", model: "m", thinking: "huge" }] },
					/^roster\[0\]\.thinking: expected one of off, minimal/,
				],
				[{ roster: [{ connection: "t", model: "m", cost: 1 }] }, /^roster\[0\]\.cost: unknown key/],
				[{ roster: [{ connection: "t", model: "m", label: "-x" }] }, /^roster\[0\]\.label: use at most 80/],
				[
					{
						roster: [
							{ connection: "t", model: "m" },
							{ connection: "t", model: "m" },
						],
					},
					/^roster\[1\]\.label: "t\/m" names an earlier entry too/,
				],
			];
			for (const [document, pattern] of cases)
				assert.throws(
					() => parseRoster(document),
					(error: unknown) => error instanceof RosterError && pattern.test(error.message),
				);
		});

		it("reports text the host cannot parse, and text over 64 KiB, as roster errors", async () => {
			await assert.rejects(
				readRoster("{", yaml),
				(error: unknown) => error instanceof RosterError && /^roster: not valid YAML: /.test(error.message),
			);
			await assert.rejects(readRoster(" ".repeat(64 * 1024 + 1), yaml), /larger than 64 KiB/);
		});
	});
});

describe("extension-campaign-runner", () => {
	const end = (overrides: Partial<ExtensionRunEnd> = {}): ExtensionRunEnd => ({
		exitCode: 0,
		outcome: "succeeded",
		end: null,
		stderrTail: "",
		...overrides,
	});

	const RUN_END = {
		type: "run_end",
		schemaVersion: 3,
		outcome: "succeeded",
		completion: { claimed: "done", assessed: "partly_done", facts: ["failed_check", 3] },
		causes: [{ code: "c.one" }, "skip"],
		verify: { checks: [{ command: "npm test", status: "passed" }, { command: 1 }] },
	};

	describe("campaign entry status", () => {
		it("maps the run's end the way the core command mapped its exit", () => {
			assert.equal(statusOf(end(), false), "completed");
			assert.equal(statusOf(end(), true), "canceled");
			assert.equal(statusOf(end({ outcome: "canceled", exitCode: null }), false), "canceled");
			assert.equal(statusOf(end({ exitCode: 124, outcome: "timed_out" }), false), "timed-out");
			assert.equal(statusOf(end({ exitCode: null, outcome: "timed_out" }), false), "timed-out");
			assert.equal(statusOf(end({ exitCode: null, outcome: "error" }), false), "error");
			assert.equal(statusOf(end({ exitCode: 5, outcome: "failed" }), false), "unscripted");
			assert.equal(statusOf(end({ exitCode: 1, outcome: "failed" }), false), "failed");
		});

		it("reads completion and verification from a schema 3 run_end frame only", () => {
			assert.deepEqual(readRunEnd(RUN_END), {
				completion: { claimed: "done", assessed: "partly_done", facts: ["failed_check"] },
				verification: {
					outcome: "succeeded",
					outcomeDetail: null,
					causes: ["c.one"],
					checks: [{ command: "npm test", status: "passed" }],
				},
			});
			assert.deepEqual(readRunEnd({ ...RUN_END, schemaVersion: 2 }), { completion: null, verification: null });
			assert.deepEqual(readRunEnd(null), { completion: null, verification: null });
		});

		it("keeps the probe's --json answer, or why there is none", () => {
			const probe = { extension: "desk", command: "status" };
			const ok = readProbe(probe, {
				exitCode: 0,
				stdout: '{"output":{"text":" ready \\n","data":{"n":1}}}',
				stderrTail: "",
			});
			assert.deepEqual(ok, { ...probe, exitCode: 0, text: "ready", data: { n: 1 }, error: null });
			const failed = readProbe(probe, { exitCode: 1, stdout: "", stderrTail: "a\nerror: b\nerror: c\nerror: d\n" });
			assert.equal(failed.error, "b\nc\nd");
			assert.equal(readProbe(probe, { exitCode: null, stdout: "", stderrTail: "", error: "stopped" }).error, "stopped");
			assert.match(
				readProbe(probe, { exitCode: 0, stdout: "nope", stderrTail: "" }).error ?? "",
				/^unreadable --json result: /,
			);
		});

		it("names entry directories by position and label, with the pass when the roster repeats", () => {
			assert.equal(entryDirName(0, "t/m@high", 0, 1), "01-t-m-high");
			assert.equal(entryDirName(11, "x", 1, 3), "12-x-r2");
		});
	});

	interface FakeRuns {
		runs: ExtensionRuns;
		starts: ExtensionRunRequest[];
		commands: ExtensionRunCommandRequest[];
		canceled: string[];
	}

	function fakeRuns(ends: ExtensionRunEnd[]): FakeRuns {
		const starts: ExtensionRunRequest[] = [];
		const commands: ExtensionRunCommandRequest[] = [];
		const canceled: string[] = [];
		const runs: ExtensionRuns = {
			async start(request) {
				starts.push(request);
				return { id: String(starts.length - 1) };
			},
			async frames(id, options) {
				const cursor = options?.cursor ?? 0;
				if (cursor > 0) return { frames: [], next: cursor, dropped: 0, done: true };
				return { frames: [{ type: "system", id }, { ...RUN_END }], next: 2, dropped: 0, done: false };
			},
			async wait(id) {
				return ends[Number(id)] ?? end();
			},
			async cancel(id) {
				canceled.push(id);
			},
			async refusal() {
				return null;
			},
			async digest(id) {
				return { ...emptyDigest(), sessionId: `s${id}` };
			},
			async command(request) {
				commands.push(request);
				return { exitCode: 0, stdout: '{"output":{"text":"desk ok"}}', stderrTail: "" };
			},
		};
		return { runs, starts, commands, canceled };
	}

	function input(overrides: Partial<CampaignInput> = {}): CampaignInput {
		const root = mkdtempSync(join(tmpdir(), "campaign-run-"));
		mkdirSync(join(root, "fixture"));
		writeFileSync(join(root, "fixture", "a.txt"), "seed");
		return {
			fixture: join(root, "fixture"),
			roster: [
				{ connection: "t", model: "m", thinking: "high", label: "one" },
				{ connection: "t", model: "n", thinking: null, label: "two" },
			],
			answersFile: join(root, "answers.yaml"),
			answers: "answers: []\n",
			prompt: "go",
			out: join(root, "out"),
			repeat: 1,
			timeoutSeconds: 600,
			autonomy: "default",
			probe: null,
			grader: null,
			arm: null,
			...overrides,
		};
	}

	describe("campaign run", () => {
		it("runs each entry in its own copy and home, and folds what the services report", async () => {
			const fake = fakeRuns([
				end({ end: RUN_END }),
				end({ exitCode: 1, outcome: "failed", stderrTail: "x\nerror: broke\n" }),
			]);
			const campaign = input({ probe: { extension: "desk", command: "status" }, arm: "fold-on" });
			const progress: string[] = [];
			const result = await runCampaign(fake.runs, new AbortController().signal, campaign, (line) => progress.push(line));
			const dir = join(campaign.out, "01-one");
			assert.deepEqual(fake.starts[0], {
				prompt: "go",
				connection: "t",
				model: "m",
				thinking: "high",
				cwd: { path: join(dir, "project") },
				home: join(dir, "home"),
				autonomy: "default",
				answers: "answers: []\n",
				timeoutSeconds: 600,
			});
			assert.equal(readFileSync(join(dir, "project", "a.txt"), "utf8"), "seed");
			assert.equal(readFileSync(join(dir, "run.stdout.log"), "utf8").split("\n").length, 3);
			assert.deepEqual(fake.commands[0], {
				extension: "desk",
				command: "status",
				cwd: { path: join(dir, "project") },
				home: join(dir, "home"),
				timeoutSeconds: 120,
			});
			const [first, second] = result.entries;
			assert.equal(first?.status, "completed");
			assert.equal(first?.arm, "fold-on");
			assert.equal(result.arm, "fold-on");
			assert.equal(first?.metrics.sessionId, "s0");
			assert.equal(first?.completion?.assessed, "partly_done");
			assert.equal(first?.desk?.text, "desk ok");
			assert.equal(second?.status, "failed");
			assert.equal(second?.error, "x\nbroke");
			assert.equal(readFileSync(join(campaign.out, "02-two", "run.stderr.log"), "utf8"), "x\nerror: broke\n");
			assert.equal(JSON.parse(readFileSync(join(campaign.out, "02-two", "entry.json"), "utf8")).status, "failed");
			assert.deepEqual(progress, ["entry 1/2 one: running", progress[1], "entry 2/2 two: running", progress[3]]);
			assert.match(progress[1] ?? "", /^entry 1\/2 one: completed in \d+\.\ds$/);
			assert.equal(result.timeoutSeconds, 600);
			assert.equal(result.canceled, false);
		});

		it("grades each copy with the hidden checks after its run, and folds its session journals", async () => {
			const fake = fakeRuns([]);
			const start = fake.runs.start;
			fake.runs.start = async (request) => {
				const sessions = join(request.home as string, "state", "telemetry", "sessions");
				const line = (k: string, data: unknown): string => `${JSON.stringify({ k, data })}\t#ab12\n`;
				const measured = (value: number) => ({ kind: "measured", value });
				mkdirSync(join(sessions, "main"), { recursive: true });
				writeFileSync(
					join(sessions, "main", "journal.jsonl"),
					[
						line("context.snapshotted", { estimatedTokens: 30_000, window: { effective: 50_000 } }),
						line("context.snapshotted", { estimatedTokens: 41_000, window: { effective: 50_000 } }),
						line("call.settled", {
							usage: { total: measured(42_000), output: measured(500), cacheRead: measured(20_000) },
							cache: { verdict: "cold", expectedColdReasons: ["tool_choice_change"], rePrefilledTokens: measured(9) },
						}),
						line("context.pruned", { stage: "llm_summary", trigger: "auto", tokensBefore: 41_000, tokensAfter: 9_000 }),
						line("context.fold", { checkpoint: "tool_batch", tokensBefore: 41_000, tokensAfter: 9_000 }),
						line("compaction.settled", { outcome: "committed" }),
						'{"k":"call.settled","da',
					].join(""),
				);
				mkdirSync(join(sessions, "worker"));
				writeFileSync(join(sessions, "worker", "journal.jsonl"), line("call.settled", { usage: {}, cache: {} }));
				return start(request);
			};
			const campaign = input({ roster: [{ connection: "t", model: "m", thinking: null, label: "one" }] });
			const grader = join(campaign.out, "..", "grader");
			mkdirSync(join(grader, ".pancode"), { recursive: true });
			writeFileSync(join(grader, "hidden.test.txt"), "hidden");
			const judged: string[] = [];
			const verify = {
				async list(place: unknown) {
					const project = (place as { path: string }).path;
					assert.equal(readFileSync(join(project, "hidden.test.txt"), "utf8"), "hidden");
					assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "seed");
					return [{ id: "hidden" }, { id: "edge" }, { id: "command" }];
				},
				async check(id: string) {
					judged.push(id);
					// A plain command check carries `exit-code`; its exit code 0 is the pass.
					if (id === "command") return { execution: "succeeded", validation: "exit-code", exitCode: 0, durationMs: 5 };
					const passed = id === "hidden";
					return {
						execution: "succeeded",
						validation: passed ? "passed" : "failed",
						exitCode: passed ? 0 : 1,
						durationMs: 5,
					};
				},
			} as unknown as ExtensionVerify;
			const result = await runCampaign(
				fake.runs,
				new AbortController().signal,
				{ ...campaign, grader },
				() => undefined,
				verify,
			);
			const [entry] = result.entries;
			assert.deepEqual(judged, ["hidden", "edge", "command"]);
			assert.deepEqual(entry?.grade, {
				checks: [
					{ id: "hidden", execution: "succeeded", validation: "passed", exitCode: 0, durationMs: 5, passed: true },
					{ id: "edge", execution: "succeeded", validation: "failed", exitCode: 1, durationMs: 5, passed: false },
					{ id: "command", execution: "succeeded", validation: "exit-code", exitCode: 0, durationMs: 5, passed: true },
				],
				passed: 2,
				total: 3,
				error: null,
			});
			assert.deepEqual(entry?.context, {
				sessions: 2,
				calls: 2,
				window: 50_000,
				peakContextTokens: 41_000,
				peakPromptTokens: 41_500,
				folds: { count: 1, byCheckpoint: { tool_batch: 1 }, tokensRemoved: 32_000 },
				pruned: { llm_summary: { count: 1, tokensRemoved: 32_000, triggers: { auto: 1 } } },
				compactions: { committed: 1 },
				cache: {
					verdicts: { cold: 1, unknown: 1 },
					coldReasons: { tool_choice_change: 1 },
					cacheReadTokens: 20_000,
					rePrefilledTokens: 9,
				},
			});
			const noVerify = await gradeEntry(
				undefined,
				grader,
				join(campaign.out, "01-one", "project"),
				new AbortController().signal,
			);
			assert.equal(noVerify.error, "this host did not provide the verify service");
		});

		it("records an entry the runs service refuses as an error and goes on", async () => {
			const fake = fakeRuns([]);
			const start = fake.runs.start;
			let calls = 0;
			fake.runs.start = async (request) => {
				calls++;
				if (calls === 1) throw new Error("runs.start: runs nested too deep");
				return start(request);
			};
			const result = await runCampaign(fake.runs, new AbortController().signal, input(), () => undefined);
			assert.equal(result.entries[0]?.status, "error");
			assert.equal(result.entries[0]?.error, "runs.start: runs nested too deep");
			assert.equal(result.entries[1]?.status, "completed");
		});

		it("cancels the running entry on a stop and starts none after it", async () => {
			const fake = fakeRuns([end({ exitCode: null, outcome: "canceled" })]);
			const controller = new AbortController();
			const frames = fake.runs.frames;
			fake.runs.frames = async (id, options) => {
				controller.abort();
				return frames(id, options);
			};
			const campaign = input({ repeat: 2 });
			const result = await runCampaign(fake.runs, controller.signal, campaign, () => undefined);
			assert.deepEqual(fake.canceled, ["0"]);
			assert.equal(fake.starts.length, 1);
			assert.deepEqual(
				result.entries.map((entry) => [entry.status, entry.error]),
				[
					["canceled", null],
					["canceled", "canceled before it started"],
					["canceled", "canceled before it started"],
					["canceled", "canceled before it started"],
				],
			);
			assert.ok(existsSync(join(campaign.out, "02-two-r2", "entry.json")));
			assert.equal(result.canceled, true);
		});

		it("repeats the roster once per pass and records unscripted runs with repetition, completion, and verification", async () => {
			const fake = fakeRuns([end({ end: RUN_END }), end({ exitCode: 5, outcome: "failed", end: RUN_END })]);
			const campaign = input({
				roster: [{ connection: "t", model: "m", thinking: null, label: "one" }],
				repeat: 2,
			});
			const result = await runCampaign(fake.runs, new AbortController().signal, campaign, () => undefined);
			assert.deepEqual([result.schemaVersion, result.repeat], [3, 2]);
			assert.deepEqual(readdirSync(campaign.out).sort(), ["01-one-r1", "01-one-r2"]);
			assert.deepEqual(
				result.entries.map((entry) => [entry.index, entry.repetition, entry.status, entry.exitCode]),
				[
					[0, 0, "completed", 0],
					[0, 1, "unscripted", 5],
				],
			);
			for (const entry of result.entries) {
				const saved = JSON.parse(readFileSync(join(entry.dir, "entry.json"), "utf8")) as CampaignResult["entries"][number];
				assert.equal(saved.repetition, entry.repetition);
				assert.deepEqual(saved.completion, { claimed: "done", assessed: "partly_done", facts: ["failed_check"] });
				assert.deepEqual(saved.verification, {
					outcome: "succeeded",
					outcomeDetail: null,
					causes: ["c.one"],
					checks: [{ command: "npm test", status: "passed" }],
				});
			}
		});
	});
});

describe("extension-research-campaign", () => {
	const base = { direction: "min" as const, minImprovement: 0.05, seed: 7, resamples: 2000 };

	describe("research scope", () => {
		it("lets scope wildcards cross dot segments while literal names stay exact", () => {
			ok(inScope(".github/workflows/ci.yml", ["**"]));
			ok(inScope(".github/workflows/ci.yml", ["**/*.yml"]));
			ok(inScope("src/.cache/a.ts", ["src/**/*.ts"]));
			ok(inScope(".env", ["*"]));
			ok(inScope(".github/workflows/ci.yml", [".github/**"]));
			ok(inScope("src/a.ts", []));
			ok(!inScope(".github/workflows/ci.yml", ["src/**"]));
			ok(!inScope(".github/x.yml", [".gitlab/**"]));
			ok(!inScope("src/a.ts", ["src/*.js"]));
			ok(inScope(".github/.cache/ci.yml", ["{.github,src}/**/*.yml"]));
			ok(inScope(".github/.cache/ci.yml", ["[.]github/**/*.yml"]));
			ok(!inScope(".env", ["[!.]*"]));
			ok(inScope("env", ["[!.]*"]));
			ok(!inScope(".github/ci.yml", ["!(.github)/**"]));
			ok(!inScope("src/../x", ["src/**"]));
			ok(inScope("src-other/a.ts", ["!(src)/**"]));
			ok(!inScope("src/unrelated.ts", ["!important.ts"]));
			ok(inScope("!notes.txt", ["[[!]*"]));
			ok(!inScope("^notes.txt", ["[[!]*"]));
			ok(inScope("src/a.ts", ["src\\*.ts"]));
			ok(!inScope("foo*", ["foo\\*"]));
		});
	});

	describe("research grading", () => {
		it("calls a clear drop improved, the same samples unchanged, and repeats itself under one seed", () => {
			const before = [100, 101, 99, 100, 102];
			const after = [50, 51, 49, 50, 52];
			const improved = grade({ ...base, base: before, candidate: after });
			strictEqual(improved.verdict, "improved");
			ok(improved.ci !== null && improved.ci.high < 0);
			deepStrictEqual(grade({ ...base, base: before, candidate: after }), improved);
			const same = grade({ ...base, base: before, candidate: before });
			strictEqual(same.verdict, "unchanged");
			strictEqual(aaIsNoisy(same), false);
			strictEqual(grade({ ...base, direction: "max", base: before, candidate: after }).verdict, "regressed");
		});

		it("does not call a delta past the threshold improved when the interval straddles zero", () => {
			const verdict = grade({ ...base, base: [100, 100, 100, 100], candidate: [10, 200, 10, 200] }).verdict;
			ok(verdict === "inconclusive" || verdict === "regressed", verdict);
		});

		it("reads an A/A check whose delta passes the threshold with an interval spanning zero as inconclusive, not quiet", () => {
			const underpowered = grade({ ...base, base: [100, 90, 110, 95, 105], candidate: [100, 250, 90, 160, 141] });
			strictEqual(underpowered.verdict, "inconclusive");
			ok(underpowered.ci !== null && underpowered.ci.low < 0 && underpowered.ci.high > 0);
			strictEqual(aaIsNoisy(underpowered), false);
			ok(aaLabel(underpowered).startsWith("inconclusive (too few trials"), aaLabel(underpowered));
			const before = [100, 101, 99, 100, 102];
			strictEqual(aaLabel(grade({ ...base, base: before, candidate: before })), "quiet");
			strictEqual(aaLabel(grade({ ...base, base: before, candidate: [50, 51, 49, 50, 52] })), "noisy");
		});

		it("labels a sure move inside the threshold below threshold or a small regression, and still unchanged", () => {
			const before = [100, 100.2, 99.8, 100.1, 99.9];
			const lower = grade({ ...base, base: before, candidate: [96, 96.2, 95.8, 96.1, 95.9] });
			strictEqual(lower.verdict, "unchanged");
			ok(
				describeGrade(lower, base).startsWith("below threshold (-4.00% vs required -5.00%), "),
				describeGrade(lower, base),
			);
			const higher = grade({ ...base, base: before, candidate: [103, 103.2, 102.8, 103.1, 102.9] });
			strictEqual(higher.verdict, "unchanged");
			ok(
				describeGrade(higher, base).startsWith("small regression (+3.00%, inside the ±5.00% threshold), "),
				describeGrade(higher, base),
			);
		});
	});

	describe("research budget", () => {
		it("never counts unknown spend as zero against a cost cap", () => {
			const unknown = costFromPricing([]);
			strictEqual(unknown.kind, "unknown");
			const capped = { maxIterations: 9, maxCostUsd: 1, allowUnpriced: false };
			strictEqual(budgetStop(capped, { iterations: 1, elapsedMs: 0, costs: [unknown] })?.reason, "budget-unenforceable");
			strictEqual(budgetStop({ ...capped, allowUnpriced: true }, { iterations: 1, elapsedMs: 0, costs: [unknown] }), null);
			strictEqual(
				budgetStop(capped, { iterations: 1, elapsedMs: 0, costs: [{ kind: "measured", usd: 1.5 }] })?.reason,
				"max-cost-usd",
			);
			strictEqual(budgetStop(capped, { iterations: 9, elapsedMs: 0, costs: [] })?.reason, "max-iterations");
		});
	});

	describe("research journal", () => {
		it("keeps every whole event and counts a torn last line as unreadable", () => {
			const read = parseJournal(
				`${JSON.stringify({ type: "stopped", at: "x", reason: "max-iterations", detail: "d", best: "b" })}\n{"type":"agent-fin`,
			);
			strictEqual(read.events.length, 1);
			strictEqual(read.unreadable, 1);
		});

		it("counts wall time from each start to its stop, or to the last event of a run that died", () => {
			const t0 = Date.parse("2026-01-01T00:00:00.000Z");
			const at = (seconds: number): string => new Date(t0 + seconds * 1000).toISOString();
			strictEqual(
				researchElapsedMs([
					{ type: "opened", at: at(0), base: "b", ref: "r" },
					{ type: "stopped", at: at(60), reason: "stopped", detail: "", best: "b" },
					{ type: "resumed", at: at(120), best: "b", iterations: 1, elapsedMs: 60_000, interrupted: [] },
					{ type: "iteration-started", at: at(150), iteration: 2, parent: "b", worktree: "w" },
					{ type: "resumed", at: at(300), best: "b", iterations: 2, elapsedMs: 90_000, interrupted: [2] },
					{ type: "stopped", at: at(310), reason: "max-iterations", detail: "", best: "b" },
				]),
				100_000,
			);
		});
	});

	describe("research agent runs", () => {
		it("folds a run's frames into its session, answer, outcome and summed spend", () => {
			const usage = (usd: number) => ({ cost: { usd: { measured: usd, estimated: 0, unknownCount: 0 }, free: false } });
			const result = foldAgentRunFrames(
				[
					{ type: "session", id: "s1" },
					{ type: "agent_end", usage: usage(0.25) },
					{ type: "agent_end", usage: usage(0.5) },
					{
						type: "run_end",
						schemaVersion: 3,
						sessionId: "s2",
						outcome: "completed",
						result: { text: "Hypothesis: fewer allocations\nPrediction: faster" },
					},
				],
				0,
				"",
			);
			strictEqual(result.sessionId, "s2");
			strictEqual(result.outcome, "completed");
			deepStrictEqual(result.cost, { kind: "measured", usd: 0.75 });
			deepStrictEqual(hypothesisFromSummary(result.summary), {
				statement: "fewer allocations",
				prediction: "faster",
			});
			const failed = foldAgentRunFrames([], 1, "line one\nboom\n");
			strictEqual(failed.cost.kind, "unknown");
			strictEqual(failed.summary, "line one boom");
		});
	});

	describe("research wall-deadline gate stop", () => {
		it("stops launching further gates once the wall deadline expires during an earlier gate", async () => {
			const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
			const { tmpdir } = await import("node:os");
			const { join } = await import("node:path");
			const { openResearchCampaign, runResearchCampaign } = await import(
				"../../hub/packs/extensions/research/runtime/loop.ts"
			);
			const { readJournal } = await import("../../hub/packs/extensions/research/runtime/store.ts");

			const dir = mkdtempSync(join(tmpdir(), "research-gate-deadline-"));
			const wt = join(dir, "wt");
			const { mkdirSync } = await import("node:fs");
			mkdirSync(wt);
			try {
				const checks = new Map<string, Record<string, unknown>>([
					["bench", { id: "bench", kind: "command", command: ["echo", "1"], cwd: ".", timeoutMs: 1000 }],
					["g1", { id: "g1", kind: "command", command: ["echo", "ok"], cwd: ".", timeoutMs: 1000 }],
					["g2", { id: "g2", kind: "command", command: ["echo", "ok"], cwd: ".", timeoutMs: 1000 }],
				]);
				let clockMs = 0;
				let commits = 0;
				const gateCalls: string[] = [];
				const finishedOutcomes: unknown[] = [];
				let inIteration = false;
				const services = {
					worktrees: {
						create: async ({ base }: { base?: string } = {}) => ({
							id: `t-${++commits}`,
							path: wt,
							cwd: wt,
							head: base ?? "base-sha",
							kept: false,
						}),
						list: async () => [],
						remove: async () => undefined,
						git: async (_place: unknown, args: ReadonlyArray<string>) => {
							const [cmd] = args;
							if (cmd === "rev-parse" && args.includes("--show-toplevel"))
								return { exitCode: 0, stdout: `${dir}\n`, stderr: "" };
							if (cmd === "rev-parse" && args.some((a) => a.endsWith("^{commit}")))
								return { exitCode: 0, stdout: "base-sha\n", stderr: "" };
							if (cmd === "rev-parse" && args.some((a) => a.endsWith("^{tree}"))) {
								const rev = args[args.length - 1] ?? "";
								return { exitCode: 0, stdout: `${rev.replace("^{tree}", "")}-tree\n`, stderr: "" };
							}
							if (cmd === "diff") return { exitCode: 0, stdout: "src/app.ts\0", stderr: "" };
							return { exitCode: 0, stdout: "", stderr: "" };
						},
						checkout: async () => undefined,
						clean: async () => undefined,
						copy: async () => undefined,
						commit: async () => ({ head: "cand-sha", leftOut: [] }),
						refs: {
							get: async () => "base-sha",
							create: async () => undefined,
							swap: async () => true,
							delete: async () => true,
						},
					},
					verify: {
						list: async () =>
							[...checks.values()].map((c) => ({
								id: String(c.id),
								kind: String(c.kind),
								command: c.command as string[],
								cwd: ".",
								timeoutMs: 1000,
								inputs: [],
							})),
						resolve: async (id: string) => ({
							ok: true as const,
							kind: "catalog" as const,
							inputs: [],
							check: checks.get(id),
						}),
						check: async (id: string) => {
							if (inIteration) gateCalls.push(id);
							if (inIteration && id === "g1") clockMs += 120_000;
							return { ok: true, execution: "succeeded", validation: "passed", exitCode: 0, text: "ok", receipt: `r-${id}` };
						},
						measure: async (_id: string, _metric: string, place?: unknown) => ({
							ok: true as const,
							value:
								place && typeof place === "object" && "worktree" in place && (place as { worktree: string }).worktree === "t-2"
									? 100
									: 50,
							receipt: "r-bench",
						}),
					},
					claims: {
						hypotheses: async () => ({ H1: "h1" }),
						read: async () => [{ id: "h1", criterion: { kind: "research-objective" } }],
						begin: async () => ({ bench: ["h1"], g1: [], g2: [] }),
						finish: async (_run: string, outcomes: ReadonlyArray<unknown>) => {
							finishedOutcomes.push(...outcomes);
							return {};
						},
					},
				};
				writeFileSync(join(wt, "src.txt"), "ok");
				const campaign = await openResearchCampaign(services as never, {
					root: dir,
					objective: { check: "bench", metric: "ms", direction: "min", minImprovement: 0.05, trials: 3 },
					gates: ["g1", "g2"],
					scope: ["src/**"],
					budget: { maxIterations: 3, maxWallMinutes: 1, allowUnpriced: true },
					allowNoisy: true,
					keep: false,
					agent: { autonomy: "default" },
					pancodeVersion: "0.9.2",
				});
				const outcome = await runResearchCampaign(campaign, {
					root: dir,
					services: services as never,
					clock: () => clockMs,
					agent: async () => {
						inIteration = true;
						return {
							exitCode: 0,
							sessionId: "s1",
							outcome: "completed",
							summary: "Hypothesis: faster\nPrediction: lower ms",
							cost: { kind: "free" },
						};
					},
				});
				strictEqual(outcome.reason, "max-wall-minutes", outcome.detail);
				deepStrictEqual(gateCalls, ["g1"]);
				deepStrictEqual(finishedOutcomes, [
					{ check: "bench", receipt: "r-bench" },
					{ check: "g1", receipt: "r-g1" },
					{ check: "g2", execution: "aborted" },
				]);
				const graded = readJournal(dir, campaign.id).events.find((e) => e.type === "graded");
				ok(graded && graded.type === "graded");
				deepStrictEqual(
					graded.gates.map((g) => [g.check, g.passed, g.execution]),
					[
						["g1", true, "succeeded"],
						["g2", false, "aborted"],
					],
				);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});
	});
});

describe("extension-research-cli", () => {
	function fakeHost(overrides: Partial<ResearchHost> = {}): {
		host: () => ResearchHost;
		opened: number;
		lines: string[];
	} {
		const project = mkdtempSync(join(tmpdir(), "research-cli-"));
		const state = { opened: 0, lines: [] as string[] };
		const host: ResearchHost = {
			root: join(project, ".pancode", "data", "research"),
			project,
			yoloRefusal: async () => null,
			open: async () => {
				state.opened += 1;
				throw new Error("check 'nope' is not declared in .pancode/verifiers.yaml (declared: score)");
			},
			run: async () => {
				throw new Error("not in this test");
			},
			resume: async () => {
				throw new Error("not in this test");
			},
			progress: (line) => state.lines.push(line),
			...overrides,
		};
		return {
			host: () => host,
			get opened() {
				return state.opened;
			},
			lines: state.lines,
		};
	}

	const start = ["start", "--check", "score", "--metric", "score", "--direction", "min", "--max-iterations", "1"];

	describe("research usage", () => {
		it("answers a usage error as one diagnostic and a pointer to help, and as JSON under --json", async () => {
			const { host } = fakeHost();
			const missing = await runResearchCli(["start", "--check", "score", "--json"], host);
			strictEqual(missing.exitCode, 2);
			deepStrictEqual(JSON.parse(missing.stdout), {
				version: 1,
				ok: false,
				error: { code: "usage", message: "--metric <key> is required" },
			});
			strictEqual(
				missing.stderr,
				"pancode research start: --metric <key> is required\nsee: pancode research start --help\n",
			);
			const verb = await runResearchCli(["frob", "--json"], host);
			strictEqual(verb.exitCode, 2);
			strictEqual(JSON.parse(verb.stdout).error.code, "unknown_command");
			strictEqual(verb.stderr, "pancode research: unknown subcommand 'frob'\nsee: pancode research --help\n");
			const flag = await runResearchCli(["list", "--wide"], host);
			strictEqual(flag.stdout, "");
			strictEqual(flag.stderr, "pancode research list: unknown flag: --wide\nsee: pancode research list --help\n");
			const id = await runResearchCli(["status", "r-nope"], host);
			strictEqual(
				id.stderr.split("\n")[0],
				"pancode research status: 'r-nope' is not a campaign id (r<yyyymmdd>-<hhmmss>-<hex>)",
			);
			strictEqual((await runResearchCli(["resume"], host)).exitCode, 2);
			strictEqual((await runResearchCli(["report"], host)).exitCode, 2);
		});

		it("never takes the next flag as a value, and names connection and model together", async () => {
			const { host } = fakeHost();
			const value = await runResearchCli(["start", "--check", "--metric", "score"], host);
			strictEqual(value.stderr.split("\n")[0], "pancode research start: --check needs a value");
			const pair = await runResearchCli([...start, "--connection", "openai"], host);
			strictEqual(pair.exitCode, 2);
			ok(pair.stderr.includes("--connection and --model go together"), pair.stderr);
			const trials = await runResearchCli([...start, "--trials", "1"], host);
			ok(trials.stderr.includes("--trials needs at least 2 pairs for an interval"), trials.stderr);
		});

		it("prints help for any verb and lists an empty project", async () => {
			const { host } = fakeHost();
			const help = await runResearchCli(["start", "--help"], host);
			strictEqual(help.exitCode, 0);
			ok(help.stdout.startsWith("Usage:\n  pancode research start"));
			ok(help.stdout.includes(".pancode/data/research/<id>/"));
			const resolved = host();
			strictEqual((await runResearchCli([], host)).stdout, `no research campaigns in ${resolved.project}\n`);
			deepStrictEqual(JSON.parse((await runResearchCli(["list", "--json"], host)).stdout), {
				project: resolved.project,
				campaigns: [],
			});
			deepStrictEqual(JSON.parse((await runResearchCli(["status", "--json"], host)).stdout), {
				project: resolved.project,
				campaign: null,
			});
		});
	});

	describe("research start", () => {
		it("reports a campaign that cannot open on stderr alone, exit 1, even under --json", async () => {
			const fake = fakeHost();
			const result = await runResearchCli([...start, "--json"], fake.host);
			strictEqual(result.exitCode, 1);
			strictEqual(result.stdout, "");
			strictEqual(
				result.stderr,
				"error: research start: check 'nope' is not declared in .pancode/verifiers.yaml (declared: score)\n",
			);
			strictEqual(fake.opened, 1);
		});

		it("refuses unconfined yolo with exit 2 before anything opens", async () => {
			const fake = fakeHost({ yoloRefusal: async () => "yolo here is unconfined; contained yolo runs it" });
			const result = await runResearchCli([...start, "--autonomy", "yolo"], fake.host);
			strictEqual(result.exitCode, 2);
			strictEqual(result.stderr, "error: research start: yolo here is unconfined; contained yolo runs it\n");
			strictEqual(fake.opened, 0);
		});

		it("answers a refused resume as a research error, exit 1", async () => {
			const busy = new Error(
				"campaign r20260101-000000-abcd is already running (since 2026-01-01T00:00:00.000Z); stop it first",
			);
			busy.name = "ResearchResumeError";
			const fake = fakeHost({
				open: async () =>
					({
						id: "r20260101-000000-abcd",
						base: "0123456789abcdef",
						ref: "refs/heads/pancode/research/r20260101-000000-abcd",
						agent: { autonomy: "default" },
					}) as never,
				run: async () => {
					throw busy;
				},
			});
			const result = await runResearchCli(start, fake.host);
			strictEqual(result.exitCode, 1);
			strictEqual(result.stderr, `error: research: ${busy.message}\n`);
			deepStrictEqual(fake.lines, [
				"r20260101-000000-abcd: opened at 0123456789ab on pancode/research/r20260101-000000-abcd, agent autonomy default",
			]);
		});
	});
});
