// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { acpDelegationCapabilities } from "../../src/acp/adapter.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { FlowRestrictionSet } from "../../src/core/flow-restrictions.js";
import { gitExecFileSync } from "../../src/core/internal-git-run.js";
import { ToolNames } from "../../src/core/tool-names.js";
import {
	AgentLedger,
	hostLedger,
	memberCapabilities,
	openPeerCollective,
	SUBPROCESS_MEMBER_CAPABILITIES,
	workerPage,
} from "../../src/domains/agentives/index.js";
import { type AttemptLedgerSeat, joinAttemptSeat, submitFromSeat } from "../../src/domains/dispatch/attempt-ledger.js";
import {
	CLAUDE_SDK_WORKER_CAPABILITIES,
	NATIVE_WORKER_CAPABILITIES,
	SUBPROCESS_WORKER_CAPABILITIES,
	workerRuntimeCapabilities,
} from "../../src/engine/worker-runtime-capabilities.js";
import { createWorkerSafety, createWorkerToolRegistry } from "../../src/engine/worker-tools.js";
import type { LedgerBody, LedgerProposal, LedgerWireEntry } from "../../src/lib/worker-wire/agentives.js";
import { LEDGER_POSTS_PER_ATTEMPT } from "../../src/lib/worker-wire/agentives.js";
import type { AgentLedgerPort, WorkerControlFrame, WorkerLedgerPage } from "../../src/lib/worker-wire/protocol.js";
import { ledgerFlowDigest } from "../../src/lib/worker-wire/protocol.js";
import { FLOW_RESTRICTIONS_DETAIL } from "../../src/tools/registry/verdicts.js";
import type { ToolResult } from "../../src/tools/tool-spec.js";
import { resolveVerifyCall } from "../../src/tools/verify/resolve.js";
import { createWorkerAgentLedgerPort } from "../../src/worker/ledger-mirror.js";
import { makeDispatchBundle } from "../harness/dispatch.js";
import { dispatchStubContext } from "../harness/dispatch-stub-context.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";

/**
 * The ledger tool through a worker registry bound to the real worker-side
 * port. The orchestrator is the only stand-in: proposals land as control
 * frames in an array and are acked at once with an entry id, and the board it
 * would page back arrives through acceptPage.
 */

const LEDGER = { id: "ledger-1", collective: "c1", member: "m2", task: "t2", view: "all" } as const;

function workerLedger(ledger: typeof LEDGER | null = LEDGER) {
	const frames: WorkerControlFrame[] = [];
	const cursors: number[] = [];
	let cursor = 0;
	const page = (fields: Partial<WorkerLedgerPage>): WorkerLedgerPage => {
		cursor += 1;
		return { view: "all", cursor, entries: [], flows: new Map(), acks: [], dropped: 0, ...fields };
	};
	const port = createWorkerAgentLedgerPort({
		...(ledger ? { ledger } : {}),
		emitControlFrame: (frame) => {
			if (frame.kind === "ledger_cursor") cursors.push(frame.cursor);
			else frames.push(frame);
			if (frame.kind === "ledger_propose") port.acceptPage(page({ acks: [{ p: frame.p, id: `e${frame.p}` }] }));
		},
	});
	return { frames, cursors, port, page, call: registryCall(port) };
}

function registryCall(port?: AgentLedgerPort) {
	const registry = createWorkerToolRegistry(
		undefined,
		createWorkerSafety(),
		undefined,
		undefined,
		undefined,
		undefined,
		port,
	);
	return async (args: Record<string, unknown>): Promise<ToolResult> => {
		const verdict = await registry.invoke({ tool: ToolNames.Ledger, args });
		if (verdict.kind !== "ok") throw new Error(`ledger was not admitted: ${JSON.stringify(verdict)}`);
		return verdict.result;
	};
}

function entry(seq: number, member: string, body: LedgerBody, flow?: string): LedgerWireEntry {
	return {
		v: 1,
		seq,
		id: `e${seq}`,
		at: `2026-09-22T00:00:0${seq}.000Z`,
		epoch: 1,
		collective: "c1",
		author: { principal: "member", member },
		aud: "all",
		body,
		...(flow === undefined ? {} : { flow }),
	};
}

function errorMessage(result: ToolResult): string {
	if (result.kind !== "error") throw new Error(`expected error, got ${JSON.stringify(result)}`);
	return result.message;
}

describe("ledger tool", () => {
	it("proposes kernel proposals for the assigned collective and task, repairs weak-model argument shapes first, and reports the acked id", async () => {
		const f = workerLedger();
		const claimed = await f.call({ action: "post", kind: "claim", scope: '["src/tools", "tests"]', intent: "add tests" });
		strictEqual(claimed.kind, "ok", JSON.stringify(claimed));
		if (claimed.kind === "ok") {
			deepStrictEqual(claimed.details, { action: "post", kind: "claim", id: "e1", ledger: true });
			ok(claimed.output.startsWith("posted a claim as e1"), claimed.output);
		}
		const reviewed = await f.call({ action: "post", kind: "review", target: 3, passed: false, evidence: "reran it" });
		strictEqual(reviewed.kind, "ok", JSON.stringify(reviewed));
		const finding = await f.call({ action: "post", kind: "finding", claim: "  cap is 20  ", path: "src/x.ts", line: 4 });
		strictEqual(finding.kind, "ok", JSON.stringify(finding));
		const posts: Array<Record<string, unknown>> = [
			{ action: "post", kind: "message", to: "main, m3", text: "Ready for review", replyTo: "e3" },
			{ action: "post", kind: "message", to: "all", text: "Heads up" },
			{ action: "post", kind: "release", target: 1 },
			{ action: "post", kind: "graph.propose", tasks: '[{"key":"a","title":"Add tests","writes":["tests"]}]' },
		];
		for (const args of posts) strictEqual((await f.call(args)).kind, "ok", JSON.stringify(args));
		const scope = { collective: "c1", task: "t2" };
		deepStrictEqual(
			f.frames.map((frame) => (frame.kind === "ledger_propose" ? frame.proposal : frame)),
			[
				{ ...scope, body: { kind: "claim", scope: ["src/tools", "tests"], intent: "add tests" } },
				{ ...scope, refs: ["e3"], body: { kind: "review", passed: false, evidence: "reran it" } },
				{ ...scope, body: { kind: "finding", claim: "cap is 20", path: "src/x.ts", line: 4 } },
				{ ...scope, to: ["main", "m3"], refs: ["e3"], body: { kind: "message", text: "Ready for review" } },
				{ ...scope, body: { kind: "message", text: "Heads up" } },
				{ ...scope, refs: ["e1"], body: { kind: "release" } },
				{
					...scope,
					body: { kind: "graph.propose", tasks: [{ key: "a", title: "Add tests", dependsOn: [], writes: ["tests"] }] },
				},
			],
		);
		deepStrictEqual(
			f.frames.map((frame) => (frame.kind === "ledger_propose" ? frame.p : 0)),
			[1, 2, 3, 4, 5, 6, 7],
		);
		deepStrictEqual(f.cursors, [1, 2, 3, 4, 5, 6, 7], "every applied page returns its credit");
	});

	it("answers a proposal with the refusal and reason the orchestrator acked", async () => {
		const frames: WorkerControlFrame[] = [];
		const port = createWorkerAgentLedgerPort({
			ledger: LEDGER,
			emitControlFrame: (frame) => {
				frames.push(frame);
				if (frame.kind === "ledger_propose")
					port.acceptPage({
						view: "all",
						cursor: 1,
						entries: [],
						flows: new Map(),
						acks: [{ p: frame.p, refusal: "full", reason: "c1 holds 4096 entries" }],
						dropped: 0,
					});
			},
		});
		match(
			errorMessage(await registryCall(port)({ action: "post", kind: "finding", claim: "x" })),
			/ledger is full; nothing further is postable: c1 holds 4096 entries$/,
		);
	});

	it("reads the pushed board with its watermark and flow sets, and narrows it by kind and sequence", async () => {
		const f = workerLedger();
		const empty = await f.call({ action: "read" });
		strictEqual(empty.kind, "ok");
		if (empty.kind === "ok")
			match(empty.output, /No peer contributions yet\.\n\nboard as of sequence 0 \(open; delivered snapshot\)/);
		const set: FlowRestrictionSet = {
			version: 1,
			restrictions: [{ ruleId: "private", policyHash: "h", sourceRef: "src/parser", recipients: [] }],
		};
		const digest = ledgerFlowDigest(set);
		f.port.acceptPage(
			f.page({
				entries: [
					entry(1, "m1", { kind: "claim", scope: ["src/parser"], intent: "rewrite the tokenizer" }),
					entry(2, "m2", { kind: "finding", claim: "tokenizer drops tabs", path: "src/parser/lex.ts", line: 12 }, digest),
				],
				flows: new Map([[digest, set]]),
			}),
		);
		// A replayed entry is deduped by seq rather than listed twice.
		f.port.acceptPage(f.page({ entries: [entry(2, "m2", { kind: "finding", claim: "tokenizer drops tabs" })] }));
		// A page for another view returns its credit but never reaches the mirror.
		f.port.acceptPage(f.page({ view: "other", entries: [entry(3, "m9", { kind: "finding", claim: "leaked view" })] }));
		const board = await f.call({ action: "read" });
		strictEqual(board.kind, "ok");
		if (board.kind !== "ok") return;
		deepStrictEqual(board.details, { action: "read", ledger: true, [FLOW_RESTRICTIONS_DETAIL]: set });
		match(board.output, /rewrite the tokenizer/);
		match(board.output, /tokenizer drops tabs/);
		match(board.output, /board as of sequence 2 \(open; delivered snapshot\)/);
		const findings = await f.call({ action: "read", kinds: '["finding"]' });
		ok(findings.kind === "ok" && !findings.output.includes("rewrite the tokenizer"), JSON.stringify(findings));
		const since = await f.call({ action: "read", since: 1 });
		ok(since.kind === "ok" && !since.output.includes("rewrite the tokenizer"), JSON.stringify(since));
		ok(since.kind === "ok" && since.output.includes("tokenizer drops tabs"), JSON.stringify(since));
		ok(!board.output.includes("leaked view"), board.output);
		strictEqual(f.frames.length, 0, "reads never post");
		deepStrictEqual(f.cursors, [1, 2, 3]);
	});

	it("opens the board with the seats the reader can address, its own marked, whatever the read filters", async () => {
		const f = workerLedger();
		const host = (seq: number, body: LedgerBody, task?: string): LedgerWireEntry => ({
			...entry(seq, "m1", body),
			author: { principal: "host" },
			...(task === undefined ? {} : { task }),
		});
		const def = (title: string) => ({ title, dependsOn: [], writes: [], brief: "0".repeat(64) });
		const join = (seq: number, member: string): LedgerWireEntry =>
			host(seq, {
				kind: "member.join",
				member,
				attempt: `a-${member}`,
				agent: "coder",
				role: "builder",
				run: `run-${member}`,
				node: "local",
				route: { connection: "t", model: "m" },
				capabilities: { hostFacts: true, readBoard: true, propose: true, peerData: true, directive: true, abort: true },
			});
		f.port.acceptPage(
			f.page({
				entries: [
					host(1, {
						kind: "graph.revise",
						add: [
							{ task: "t1", def: def("alpha") },
							{ task: "t2", def: def("beta") },
						],
						revise: [],
						cancel: [],
						rewire: [],
					}),
					host(2, { kind: "task.assign", member: "m1", attempt: "a-m1" }, "t1"),
					host(3, { kind: "task.assign", member: "m2", attempt: "a-m2" }, "t2"),
					host(4, { kind: "task.assign", member: "m3", attempt: "a-m3" }),
					join(5, "m3"),
					entry(6, "m1", { kind: "finding", claim: "add returns a plus b" }),
				],
			}),
		);
		for (const args of [{ action: "read" }, { action: "read", kinds: '["finding"]', since: 5 }]) {
			const read = await f.call(args);
			ok(read.kind === "ok" && read.output.startsWith("Seats: m1 alpha, m2 beta (you), m3 coder\n"), JSON.stringify(read));
		}
	});

	it("refuses each malformed post by naming the field, and posts nothing", async () => {
		const f = workerLedger();
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[{ action: "write" }, /action must be one of post, read; got 'write'/],
			[
				{ action: "post", kind: "note" },
				/kind must be one of claim, release, finding, review, message, graph.propose, submit; got 'note'/,
			],
			[{ action: "post", kind: "claim", scope: ["src"] }, /a claim requires intent/],
			[{ action: "post", kind: "claim", intent: "x" }, /a claim requires scope/],
			[{ action: "post", kind: "finding" }, /a finding requires claim/],
			[{ action: "post", kind: "finding", claim: "x", line: 0 }, /finding line /],
			[{ action: "post", kind: "review", passed: true, evidence: "x" }, /a review requires target/],
			[{ action: "post", kind: "review", target: "e1", evidence: "x" }, /a review requires passed/],
			[{ action: "post", kind: "review", target: "e1", passed: true }, /a review requires evidence/],
			[
				{ action: "post", kind: "review", target: "latest", passed: true, evidence: "x" },
				/proposal refs\.0 must match pattern "\^e\[1-9\]\[0-9\]\*\$"; got 'latest'$/,
			],
			[{ action: "post", kind: "claim", scope: ["src"], intent: "i".repeat(201) }, /claim intent .*; got 201$/],
			[{ action: "post", kind: "finding", claim: "c".repeat(401) }, /finding claim .*; got 401$/],
			[{ action: "post", kind: "release" }, /a release requires target/],
			[{ action: "post", kind: "graph.propose" }, /a graph.propose requires tasks/],
			[
				{ action: "post", kind: "message", text: "x", to: ["m1", "beta"] },
				/proposal to\.1 must be 'main' or must match pattern "\^m\[1-9\]\[0-9\]\*\$"; got 'beta'$/,
			],
		];
		for (const [args, expected] of cases) match(errorMessage(await f.call(args)), expected, JSON.stringify(args));
		deepStrictEqual(f.frames, []);
	});

	it("stops at the per-attempt proposal budget with a refusal the model can act on", async () => {
		const f = workerLedger();
		for (let i = 0; i < LEDGER_POSTS_PER_ATTEMPT; i += 1) {
			strictEqual((await f.call({ action: "post", kind: "finding", claim: `observation ${i}` })).kind, "ok");
		}
		match(
			errorMessage(await f.call({ action: "post", kind: "finding", claim: "one too many" })),
			/used all 20 of its ledger posts/,
		);
		strictEqual(f.frames.length, LEDGER_POSTS_PER_ATTEMPT);
	});

	it("resolves a proposal pending at channel close as outcome unknown, and refuses later ones as unsent", async () => {
		const frames: WorkerControlFrame[] = [];
		const port = createWorkerAgentLedgerPort({
			ledger: LEDGER,
			emitControlFrame: (frame) => frames.push(frame),
		});
		const pending = port.post({ collective: "c1", task: "t2", body: { kind: "finding", claim: "in flight" } });
		strictEqual(frames.length, 1, "the proposal is on the wire before the channel closes");
		port.channelClosed();
		deepStrictEqual(await pending, { ok: false, reason: "outcome-unknown" });
		match(
			errorMessage(await registryCall(port)({ action: "post", kind: "finding", claim: "after" })),
			/channel is closed; the entry was not posted/,
		);
		strictEqual(frames.length, 1, "nothing is proposed after the channel closed");
	});

	it("answers without a board when the run has no peers, whether or not a port is bound", async () => {
		for (const call of [workerLedger(null).call, registryCall()]) {
			const read = await call({ action: "read" });
			deepStrictEqual(read, {
				kind: "ok",
				output: "There is no coordination ledger for this run: no peers are running alongside it.",
				details: { action: "read", ledger: false },
			});
			match(
				errorMessage(await call({ action: "post", kind: "finding", claim: "x" })),
				/^ledger: There is no coordination ledger/,
			);
		}
	});

	it("reports honest capability rows for every runtime and refuses ledger proposals when propose is false", async () => {
		deepStrictEqual(workerRuntimeCapabilities({ id: "openai", kind: "http" }), NATIVE_WORKER_CAPABILITIES);
		deepStrictEqual(workerRuntimeCapabilities({ id: "openai", kind: "http" }, { ledgerAdmitted: false }), {
			hostFacts: true,
			readBoard: false,
			propose: false,
			peerData: false,
			directive: true,
			abort: true,
		});
		deepStrictEqual(
			memberCapabilities({ runtime: { id: "openai", kind: "http" }, bridgesLedger: false }),
			workerRuntimeCapabilities({ id: "openai", kind: "http" }, { ledgerAdmitted: false }),
		);
		deepStrictEqual(workerRuntimeCapabilities({ id: "claude-sdk", kind: "sdk" }), CLAUDE_SDK_WORKER_CAPABILITIES);
		strictEqual(CLAUDE_SDK_WORKER_CAPABILITIES.readBoard, true);
		strictEqual(CLAUDE_SDK_WORKER_CAPABILITIES.propose, true);
		strictEqual(CLAUDE_SDK_WORKER_CAPABILITIES.peerData, false);
		strictEqual(CLAUDE_SDK_WORKER_CAPABILITIES.directive, true);

		for (const cli of ["codex-cli", "claude-code", "opencode-cli", "pi-cli"]) {
			deepStrictEqual(workerRuntimeCapabilities({ id: cli, kind: "subprocess" }), SUBPROCESS_WORKER_CAPABILITIES);
			deepStrictEqual(workerRuntimeCapabilities({ id: cli, kind: "subprocess" }), SUBPROCESS_MEMBER_CAPABILITIES);
		}

		deepStrictEqual(acpDelegationCapabilities({ id: "antigravity", command: "agy", args: ["acp"] }), {
			hostFacts: true,
			readBoard: false,
			propose: false,
			peerData: false,
			directive: true,
			abort: true,
		});
		deepStrictEqual(acpDelegationCapabilities({ id: "other-acp", command: "peer", args: [] }), {
			hostFacts: true,
			readBoard: false,
			propose: false,
			peerData: false,
			directive: false,
			abort: true,
		});

		const root = mkdtempSync(join(tmpdir(), "pancode-x1-refuse-"));
		const ledger = await AgentLedger.open({ ledger: "x1-refuse", root, owned: () => true });
		try {
			ledger.record({
				collective: "c1",
				body: {
					kind: "collective.open",
					form: "peers",
					audience: "all",
					carry: "none",
					failure: "continue",
					isolation: "unenforced",
					limits: { workers: 1, writers: 1 },
					origin: "x1 test",
					settle: { kind: "all" },
				},
			});
			ledger.record({
				collective: "c1",
				body: {
					kind: "graph.revise",
					add: [{ task: "t1", def: { title: "cli run", dependsOn: [], writes: [], brief: "a".repeat(64) } }],
					revise: [],
					rewire: [],
					cancel: [],
				},
			});
			ledger.record({
				collective: "c1",
				task: "t1",
				body: { kind: "task.assign", member: "m1", attempt: "a1" },
			});
			ledger.record({
				collective: "c1",
				body: {
					kind: "member.join",
					member: "m1",
					attempt: "a1",
					agent: "coder",
					role: "builder",
					run: "run-1",
					node: "local",
					route: { connection: "codex-cli", model: "gpt-6-luna" },
					capabilities: { ...SUBPROCESS_WORKER_CAPABILITIES },
				},
			});
			const refused = ledger.propose(
				{ principal: "member", collective: "c1", member: "m1", attempt: "a1", run: "run-1" },
				{ collective: "c1", task: "t1", body: { kind: "finding", claim: "unauthorized post" } },
			);
			deepStrictEqual(refused, {
				ok: false,
				code: "invalid",
				reason: "m1's runtime cannot post to the ledger",
			});
			strictEqual(ledger.collective("c1")?.board.findings.length, 0);
		} finally {
			await ledger.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	async function openSubmitFixture(options: {
		id: string;
		scoreScript: string;
		gitignore?: string;
		workers?: number;
		cursor?: () => number;
	}) {
		const root = mkdtempSync(join(tmpdir(), `pancode-${options.id}-`));
		const repo = join(root, "repo");
		const ledgerRoot = join(root, "ledger");
		const git = (args: string[]) => gitExecFileSync(["-C", repo, ...args], { encoding: "utf8" }).trim();
		const ledger = await AgentLedger.open({ ledger: options.id, root: ledgerRoot, owned: () => true });
		gitExecFileSync(["init", "-q", "-b", "main", repo], { encoding: "utf8" });
		git(["config", "user.name", "Test"]);
		git(["config", "user.email", "test@example.com"]);
		mkdirSync(join(repo, ".pancode"), { recursive: true });
		const committed = ["score.txt", "score.js", ".pancode/verifiers.yaml"];
		if (options.gitignore !== undefined) {
			writeFileSync(join(repo, ".gitignore"), options.gitignore, "utf8");
			committed.unshift(".gitignore");
		}
		writeFileSync(join(repo, "score.txt"), "42\n", "utf8");
		writeFileSync(join(repo, "score.js"), options.scoreScript, "utf8");
		writeFileSync(
			join(repo, ".pancode", "verifiers.yaml"),
			JSON.stringify({
				version: 2,
				checks: [
					{
						id: "bench",
						description: "bench",
						kind: "command",
						command: [process.execPath, "score.js"],
						cwd: ".",
						timeoutMs: 10_000,
						tags: [],
					},
				],
			}),
			"utf8",
		);
		git(["add", ...committed]);
		git(["commit", "-q", "-m", "base"]);
		const base = git(["rev-parse", "HEAD"]);
		const resolvedBench = resolveVerifyCall(repo, { check: "bench" });
		strictEqual(resolvedBench.kind, "catalog");
		const workers = options.workers ?? 1;
		ledger.record({
			collective: "c1",
			body: {
				kind: "collective.open",
				form: "peers",
				audience: "all",
				carry: "none",
				failure: "continue",
				isolation: "unenforced",
				limits: { workers, writers: workers },
				origin: `${options.id} test`,
				settle: { kind: "all" },
			},
		});
		const taskAdd = Array.from({ length: workers }, (_, i) => ({
			task: `t${i + 1}`,
			def: { title: `m${i + 1}`, dependsOn: [], writes: ["score.txt"], brief: "a".repeat(64) },
		}));
		ledger.record({
			collective: "c1",
			body: { kind: "graph.revise", add: taskAdd, revise: [], rewire: [], cancel: [] },
		});
		for (let i = 1; i <= workers; i += 1) {
			ledger.record({ collective: "c1", task: `t${i}`, body: { kind: "task.assign", member: `m${i}`, attempt: `a${i}` } });
		}
		const makeSeat = (member: string, attempt: string, task: string): AttemptLedgerSeat => ({
			ledger,
			ref: { id: options.id, collective: "c1", task },
			member,
			attempt,
			board: true,
			ingress: null,
			run: null,
			joinedAt: 0,
			confirmedCursor: options.cursor ?? (() => 4),
		});
		const m1Seat = makeSeat("m1", "a1", "t1");
		ok(
			joinAttemptSeat(m1Seat, {
				agent: "coder",
				role: "builder",
				run: "run-m1",
				node: "local",
				route: { connection: "copilot", model: "claude-haiku-5.5" },
				capabilities: { ...NATIVE_WORKER_CAPABILITIES },
				worktree: true,
			}),
		);
		const submitContext = {
			projectCwd: repo,
			taskWorktree: {
				root: repo,
				runId: "run-m1",
				path: repo,
				branch: "main",
				base,
				ownerToken: "tok",
			},
			select: { check: "bench", metric: "score", direction: "min" as const, resolved: resolvedBench.check },
		};
		return {
			repo,
			git,
			base,
			ledger,
			m1Seat,
			makeSeat,
			submitContext,
			async cleanup() {
				await ledger.close();
				rmSync(root, { recursive: true, force: true });
			},
		};
	}

	it("a submit proposal produces one host-stamped submission with a measured value, and a member without propose is refused", async () => {
		const fx = await openSubmitFixture({
			id: "s3b-submit",
			workers: 2,
			scoreScript:
				"process.stdout.write(JSON.stringify({score:Number(require('node:fs').readFileSync('score.txt','utf8').trim())}));\n",
		});
		try {
			writeFileSync(join(fx.repo, "score.txt"), "17\n", "utf8");
			const m2Seat = fx.makeSeat("m2", "a2", "t2");
			ok(
				joinAttemptSeat(m2Seat, {
					agent: "coder",
					role: "builder",
					run: "run-m2",
					node: "local",
					route: { connection: "codex-cli", model: "gpt-6-luna" },
					capabilities: { ...SUBPROCESS_WORKER_CAPABILITIES },
				}),
			);

			let pushedCursor = 0;
			const port = createWorkerAgentLedgerPort({
				ledger: { id: "s3b-submit", collective: "c1", member: "m1", task: "t1", view: "all" },
				emitControlFrame: (frame) => {
					if (frame.kind !== "ledger_propose") return;
					void submitFromSeat(
						fx.m1Seat,
						frame.proposal as LedgerProposal,
						frame.flow as FlowRestrictionSet | undefined,
						fx.submitContext,
					).then((answer) => {
						const delta = workerPage(
							fx.ledger.source,
							{ role: "member", collective: "c1", member: "m1", flowAdmits: () => true },
							pushedCursor,
						);
						pushedCursor = delta.head;
						port.acceptPage({
							view: "all",
							cursor: delta.head,
							entries: delta.entries,
							flows: new Map(delta.flows),
							acks: [
								"id" in answer ? { p: frame.p, id: answer.id } : { p: frame.p, refusal: answer.refusal, reason: answer.reason },
							],
							dropped: 0,
						});
					});
				},
			});
			const call = registryCall(port);
			const posted = await call({ action: "post", kind: "submit" });
			strictEqual(posted.kind, "ok", JSON.stringify(posted));
			strictEqual(fx.git(["rev-parse", "HEAD"]), fx.base);
			const submissions = fx.ledger.collective("c1")?.board.submissions ?? [];
			strictEqual(submissions.length, 1);
			const sub = submissions[0];
			ok(sub !== undefined);
			strictEqual(sub.member, "m1");
			strictEqual(sub.midRun, true);
			strictEqual(sub.retention, "unreferenced");
			strictEqual(sub.base, fx.base);
			notStrictEqual(sub.commit, fx.base);
			strictEqual(sub.seen, 4);
			strictEqual(sub.check?.id, "bench");
			strictEqual(sub.check?.status, "passed");
			strictEqual(sub.check?.metric, "score");
			strictEqual(sub.check?.direction, "min");
			strictEqual(sub.check?.value, 17);
			match(sub.check?.receipt ?? "", /^[0-9a-f]{64}$/u);
			if (posted.kind === "ok") {
				match(posted.output, /mid-run submission .*\(unreferenced\) check bench:passed score=17/);
				match(posted.output, /best m1#e\d+ \(score=17, min\)/);
			}

			const refused = await submitFromSeat(
				m2Seat,
				{ collective: "c1", task: "t2", body: { kind: "submit" } },
				undefined,
				fx.submitContext,
			);
			deepStrictEqual(refused, {
				refusal: "invalid",
				reason: "m2's runtime cannot post to the ledger",
			});
			strictEqual(fx.ledger.collective("c1")?.board.submissions.length, 1);
		} finally {
			await fx.cleanup();
		}
	});

	it("mid-run submit measures snapshot.commit in a clean checkout, ignores live gitignored edits, and tolerates check-written files", async () => {
		const fx = await openSubmitFixture({
			id: "s3b-clean-submit",
			gitignore: "ignored.txt\n",
			cursor: () => 2,
			scoreScript: [
				"const fs = require('node:fs');",
				"fs.writeFileSync('check-artifact.tmp', 'written during measurement\\n');",
				"const base = Number(fs.readFileSync('score.txt', 'utf8').trim());",
				"const leak = fs.existsSync('ignored.txt') ? 1000 : 0;",
				"process.stdout.write(JSON.stringify({ score: base + leak }));",
			].join("\n"),
		});
		try {
			writeFileSync(join(fx.repo, "score.txt"), "11\n", "utf8");
			writeFileSync(join(fx.repo, "ignored.txt"), "must not leak into clean checkout\n", "utf8");
			const answer = await submitFromSeat(
				fx.m1Seat,
				{ collective: "c1", task: "t1", body: { kind: "submit" } },
				undefined,
				fx.submitContext,
			);
			ok("id" in answer, JSON.stringify(answer));
			const submissions = fx.ledger.collective("c1")?.board.submissions ?? [];
			strictEqual(submissions.length, 1);
			strictEqual(submissions[0]?.check?.status, "passed");
			strictEqual(submissions[0]?.check?.value, 11);
			strictEqual(existsSync(join(fx.repo, "check-artifact.tmp")), false);
			strictEqual(fx.git(["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1);
		} finally {
			await fx.cleanup();
		}
	});

	it("mid-run submit captures seen cursor before measurement so concurrent teammate submissions are not counted as exposed", async () => {
		let cursor = 5;
		const fx = await openSubmitFixture({
			id: "s3b-seen-capture",
			workers: 2,
			cursor: () => cursor,
			scoreScript:
				"setTimeout(() => { process.stdout.write(JSON.stringify({ score: Number(require('node:fs').readFileSync('score.txt', 'utf8').trim()) })); }, 60);\n",
		});
		try {
			writeFileSync(join(fx.repo, "score.txt"), "15\n", "utf8");
			const submitPromise = submitFromSeat(
				fx.m1Seat,
				{ collective: "c1", task: "t1", body: { kind: "submit" } },
				undefined,
				fx.submitContext,
			);
			// Teammate posts and worker cursor advances while measurement is in flight.
			cursor = 99;
			const answer = await submitPromise;
			ok("id" in answer, JSON.stringify(answer));
			const submissions = fx.ledger.collective("c1")?.board.submissions ?? [];
			strictEqual(submissions.length, 1);
			strictEqual(submissions[0]?.seen, 5);
		} finally {
			await fx.cleanup();
		}
	});

	it("mid-run submit is refused when attempt.trustedFlow is restricted even if the worker's carried flow is empty", async () => {
		const env = await isolatePancodeEnv("pancode-s3b-trusted-flow-");
		const repo = join(env.dir, "repo");
		const git = (args: string[]) => gitExecFileSync(["-C", repo, ...args], { encoding: "utf8" }).trim();
		const settings = structuredClone(DEFAULT_SETTINGS);
		settings.safety.sandbox = "off";
		settings.fleet.retry.maxRetries = 0;
		settings.connections = [{ id: "only-route", runtime: "openai", defaultModel: "fixture-model" }];
		settings.fleet.default = { connection: "only-route", model: "fixture-model", thinkingLevel: "off" };
		settings.fleet.profiles = {};
		let submitAnswer: unknown = null;
		let findingAnswer: unknown = null;
		const restriction: FlowRestrictionSet = {
			version: 1,
			restrictions: [
				{ ruleId: "secret-data", policyHash: "a".repeat(64), sourceRef: "secret.txt", recipients: ["local"] },
			],
		};
		const context = dispatchStubContext({ settings });
		const bundle = makeDispatchBundle(context, {
			spawnWorker: (_spec, options) => {
				const cwd = options?.cwd;
				ok(cwd);
				writeFileSync(join(cwd, "score.txt"), "7\n", "utf8");
				return {
					pid: null,
					promise: Promise.resolve({ exitCode: 0, signal: null }),
					heartbeatAt: { current: Date.now(), monotonic: performance.now() },
					abort() {},
					events: (async function* () {
						// Populate attempt.trustedFlow via worker flow event while spec/carried flow stays empty.
						yield { type: "pancode_flow_restrictions", payload: { set: restriction } };
						yield { type: "tool_execution_start", toolCallId: "w", toolName: "write", args: { path: "score.txt" } };
						yield { type: "tool_execution_end", toolCallId: "w", toolName: "write", isError: false };
						yield { type: "pancode_tool_finish", payload: { tool: "write", outcome: "ok", durationMs: 1 } };
						ok(options?.onLedgerPropose);
						submitAnswer = await options.onLedgerPropose(
							{ collective: peer.collective, task: peer.tasks[0] as string, body: { kind: "submit" } },
							undefined,
						);
						findingAnswer = await options.onLedgerPropose(
							{
								collective: peer.collective,
								task: peer.tasks[0] as string,
								body: { kind: "finding", claim: "restricted observation", path: "score.txt", line: 1 },
							},
							undefined,
						);
						yield {
							type: "message_end",
							message: {
								role: "assistant",
								stopReason: "stop",
								content: JSON.stringify({
									completion: { state: "done", limitations: [], unverified: [] },
									mutatedPaths: ["score.txt"],
									validations: [],
								}),
							},
						};
					})(),
				};
			},
		});
		let peer!: Awaited<ReturnType<typeof openPeerCollective>>;
		await bundle.extension.start();
		try {
			gitExecFileSync(["init", "-q", "-b", "main", repo], { encoding: "utf8" });
			git(["config", "user.name", "Test"]);
			git(["config", "user.email", "test@example.com"]);
			writeFileSync(join(repo, "score.txt"), "42\n", "utf8");
			git(["add", "score.txt"]);
			git(["commit", "-q", "-m", "base"]);

			peer = await openPeerCollective({
				ledger: "s3b-trusted-flow",
				origin: "trusted-flow test",
				tasks: [{ title: "edit", brief: "a".repeat(64), writes: ["score.txt"] }],
			});
			const handle = await bundle.contract.dispatch({
				agentId: "coder",
				executionRole: "builder",
				task: "Edit score.txt.",
				cwd: repo,
				worktree: true,
				apply: "preserve",
				writeRoots: [join(repo, "score.txt")],
				ledger: { id: peer.ledger, collective: peer.collective, task: peer.tasks[0] as string },
			});
			await handle.finalPromise;
			deepStrictEqual(submitAnswer, {
				refusal: "invalid",
				reason: "mid-run submit is not allowed for a seat with restricted data flow",
			});
			const ledger = await hostLedger(peer.ledger);
			strictEqual(ledger.collective(peer.collective)?.board.submissions.length, 0);
			ok(findingAnswer !== null && typeof findingAnswer === "object" && "id" in findingAnswer);
			const findingEntry = ledger.source.entries.find((entry) => entry.id === (findingAnswer as { id: string }).id);
			ok(findingEntry?.flow !== undefined, "non-submit post must carry attempt.trustedFlow");
			deepStrictEqual(ledger.source.flows.get(findingEntry.flow), restriction);
		} finally {
			await bundle.extension.stop?.();
			env.restore();
		}
	});
});
