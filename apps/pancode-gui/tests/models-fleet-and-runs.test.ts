// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { activityDigest } from "../client/chat/activity.js";
import { autonomyConfirmState, autonomyFace, autonomyMenu, currentAutonomy } from "../client/chat/autonomy-model.js";
import { boardView, memoryLine } from "../client/chat/board-model.js";
import {
	applyDeltaPage,
	BOARD_UNTRUSTED_LABEL,
	collectiveFormLabel,
	collectiveRightsLabels,
	collectiveStatusMeta,
	filterCollectives,
	isIsolationUnenforced,
	memberCapabilitiesSummary,
	summarizeCollective,
	summarizeSnapshot,
	taskStateLabel,
	taskStateTone,
	UNENFORCED_ISOLATION_LABEL,
} from "../client/chat/collectives-model.js";
import { fleetPlanView, parseFleetVars } from "../client/chat/fleet-run-model.js";
import { readGateway } from "../client/chat/gateway-model.js";
import { describeTool, presentTool } from "../client/chat/tool-presentation.js";
import {
	FACT_LIMITS,
	factsOf,
	humanizeKey,
	humanizeToken,
	omittedSentence,
	reportedCount,
	scalarText,
} from "../client/design/facts-model.js";
import { matchesText } from "../client/design/text-match.js";
import {
	arenaGridTemplate,
	arenaRequest,
	entryFacts,
	standingRows,
	voteOptions,
	voteState,
} from "../client/pages/arena-model.js";
import { toolCandidateNote, toolResolution } from "../client/pages/programs-model.js";
import {
	aaLine,
	bestCurve,
	campaignFacts,
	campaignFromProgress,
	curveChart,
	describeGrade,
	emptyResearchDraft,
	followedOperation,
	iterationRows,
	logLine,
	regradeLines,
	researchRequest,
	summaryMeta,
} from "../client/pages/research-model.js";
import { evidenceDestination, listDestination } from "../client/pages/run-inspection-model.js";
import { contractName, runRecordChecks, runRecordIntegrity } from "../client/pages/traces/run-record-checks-model.js";
import {
	callPosition,
	histogram,
	runModelSpend,
	runTone,
	runTotals,
	stageBars,
} from "../client/pages/traces/trace-model.js";
import type { ArenaMatch } from "../contracts/arena.js";
import type { SessionBoard } from "../contracts/board.js";
import type { CollectivesSnapshot, ScopedCollective } from "../contracts/collectives.js";
import type { ResearchCampaign, ResearchReport } from "../contracts/research.js";
import { routes } from "../contracts/routes.js";
import type { TimelineItem } from "../contracts/sessions.js";
import type { TraceRun } from "../contracts/traces.js";
import type { RunEvidenceV1, RunTimelineEntry } from "../contracts/wire.js";
import { commandPlan } from "../server/cli-commands.js";
import { renderUsdLimit, renderUsdSpend } from "../server/pancode/http-shims.js";
import { packProblem } from "../server/services/cli-runner.js";
import { AppProblem } from "../server/services/problem.js";
import { summarizeCampaigns, withDisplay } from "../server/services/research.js";
import type { SshEndpoint } from "../server/ssh-model.js";
import {
	parseReadyLine,
	reconnectDelayMs,
	remoteGuiCommand,
	sshCommandArgs,
	sshForwardArgs,
	versionGate,
} from "../server/ssh-model.js";
import { harness, json } from "./harness/app.js";

function runQuantity(display: string, metric: string, measured: number, unknownCount: number) {
	return {
		fact: {
			measured,
			estimated: 0,
			unknownCount,
			absentCount: 0,
			coverage: { measured: 1, estimated: 0, unknown: unknownCount },
		},
		display,
		ref: `run:run-0#${metric}`,
	};
}

describe("arena-model", () => {
	const entry = (label: "A" | "B", reveal: boolean): ArenaMatch["entries"][number] => ({
		label,
		status: "done",
		exitCode: 0,
		timedOut: false,
		turns: 2,
		toolCalls: 3,
		toolErrors: 0,
		writes: 1,
		blocks: 0,
		diffStat: { files: 1, insertions: 1, deletions: 1 },
		check: null,
		finalText: "Fixed.",
		diff: "diff --git",
		diffTruncated: false,
		error: null,
		reveal: reveal
			? {
					index: 1,
					connection: "node-a",
					model: "qwen",
					durationMs: 1500,
					sessionId: null,
					tokens: "1.2k",
					cost: "not measured",
				}
			: null,
	});

	test("arena: a blind entry shows work facts only; a revealed one adds identity, time, tokens and cost", () => {
		const blind = entryFacts(entry("A", false)).map((fact) => fact.label);
		for (const hidden of ["Contender", "Duration", "Tokens", "Cost"]) assert.equal(blind.includes(hidden), false);
		const shown = Object.fromEntries(entryFacts(entry("A", true)).map((fact) => [fact.label, fact.value]));
		assert.equal(shown.Contender, "node-a/qwen");
		assert.equal(shown.Duration, "1.5 s");
		assert.equal(shown.Cost, "not measured");
		assert.equal(shown.Diff, "1 files, +1 -1");
	});

	test("arena: votes open only on a finished, unvoted match and offer only its own labels", () => {
		assert.equal(voteState({ status: "running", vote: null }).kind, "waiting");
		assert.equal(voteState({ status: "failed", vote: null }).kind, "waiting");
		assert.equal(voteState({ status: "complete", vote: null }).kind, "open");
		assert.deepEqual(voteState({ status: "complete", vote: { choice: "B", note: null, votedAt: "t" } }), {
			kind: "recorded",
			choice: "B",
			note: null,
		});
		assert.deepEqual(
			voteOptions(["A", "B"]).map((option) => option.choice),
			["A", "B", "tie", "both-bad"],
		);
	});

	test("arena: the form sends a request only when every field is valid", () => {
		const draft = {
			prompt: "  fix the bug  ",
			contenders: [
				{ connection: "node-a", model: "qwen3.8-27b-iq4r-v4" },
				{ connection: "copilot", model: "claude-haiku-5.5" },
				{ connection: "", model: "" },
			],
			timeoutSeconds: "300",
			suite: "",
			check: "",
		};
		assert.deepEqual(arenaRequest(draft), {
			request: {
				prompt: "fix the bug",
				contenders: [
					{ connection: "node-a", model: "qwen3.8-27b-iq4r-v4" },
					{ connection: "copilot", model: "claude-haiku-5.5" },
				],
				timeoutSeconds: 300,
			},
		});
		assert.ok("problem" in arenaRequest({ ...draft, prompt: " " }));
		assert.ok("problem" in arenaRequest({ ...draft, contenders: draft.contenders.slice(0, 1) }));
		assert.ok("problem" in arenaRequest({ ...draft, timeoutSeconds: "10" }));
		assert.ok("problem" in arenaRequest({ ...draft, suite: "a b" }));
		assert.ok(
			"problem" in
				arenaRequest({
					...draft,
					contenders: [
						{ connection: "node-a", model: "-x" },
						{ connection: "copilot", model: "claude-haiku-5.5" },
					],
				}),
		);
	});

	test("arena: columns size from their grips and standings name the votes a score still needs", () => {
		assert.equal(arenaGridTemplate(2), "var(--arena-col-0, minmax(240px, 1fr)) minmax(240px, 1fr)");
		const rows = standingRows({
			suite: null,
			matches: 3,
			votedMatches: 3,
			minVotesForScore: 5,
			standings: [
				{ identity: "a/x", connection: "a", model: "x", votes: 4, wins: 2, losses: 1, ties: 1, bad: 0, score: null },
				{ identity: "b/y", connection: "b", model: "y", votes: 5, wins: 3, losses: 2, ties: 0, bad: 0, score: 1042 },
			],
		});
		assert.deepEqual(
			rows.map((row) => [row.record, row.score]),
			[
				["2-1-1", "needs 1 more vote"],
				["3-2-0", "1042"],
			],
		);
	});

	test("arena: CLI commands are fixed argv, the prompt follows --, and nothing else passes through", () => {
		const matchId = "20261108-115256-7967";
		assert.deepEqual(commandPlan({ kind: "arena.list" }).argv, ["arena", "list", "--json"]);
		assert.deepEqual(commandPlan({ kind: "arena.show", matchId }).argv, ["arena", "show", matchId, "--json"]);
		assert.deepEqual(commandPlan({ kind: "arena.standings", suite: "bugs" }).argv, [
			"arena",
			"standings",
			"--json",
			"--suite",
			"bugs",
		]);
		assert.deepEqual(commandPlan({ kind: "arena.vote", matchId, choice: "tie", note: "close", replace: true }).argv, [
			"arena",
			"vote",
			matchId,
			"tie",
			"--json",
			"--note",
			"close",
			"--replace",
		]);
		const run = {
			kind: "arena.run",
			request: {
				prompt: "--help me",
				contenders: [
					{ connection: "node-a", model: "qwen3.8-27b-iq4r-v4" },
					{ connection: "copilot", model: "claude-haiku-5.5" },
				],
				timeoutSeconds: 120,
				check: "unit",
			},
		} as const;
		assert.deepEqual(commandPlan(run).argv, [
			"arena",
			"run",
			"--json",
			"--timeout",
			"120",
			"--contender",
			"node-a/qwen3.8-27b-iq4r-v4",
			"--contender",
			"copilot/claude-haiku-5.5",
			"--check",
			"unit",
			"--",
			"--help me",
		]);
		for (const input of [
			{ kind: "arena.show", matchId: "../x" },
			{ kind: "arena.vote", matchId, choice: "E", replace: false },
			{ kind: "arena.vote", matchId, choice: "A", replace: false, note: "a\nb" },
			{ kind: "arena.list", extra: "--cwd" },
			{ ...run, request: { ...run.request, contenders: run.request.contenders.slice(0, 1) } },
			{
				...run,
				request: { ...run.request, contenders: [{ connection: "--cwd", model: "x" }, run.request.contenders[1]] },
			},
			{ ...run, request: { ...run.request, timeoutSeconds: 5 } },
			{ ...run, request: { ...run.request, readOnly: true } },
		])
			assert.throws(() => commandPlan(input), AppProblem);
	});

	test("arena: structured pack-absent JSON stderr maps to an actionable unsupported problem without echoing raw stderr", () => {
		const missing = packProblem(
			"arena",
			`${JSON.stringify({ error: { code: "pack-absent", pack: "arena", status: "not-installed" } })}\n`,
		);
		assert.equal(missing?.problem.code, "unsupported");
		assert.match(missing?.problem.detail ?? "", /pancode hub install extension:arena/);

		const disabled = packProblem(
			"arena",
			`${JSON.stringify({ error: { code: "pack-absent", pack: "arena", status: "disabled" } })}\n`,
		);
		assert.equal(disabled?.problem.code, "unsupported");
		assert.match(disabled?.problem.detail ?? "", /pancode extensions enable arena/);

		const broken = packProblem(
			"arena",
			`${JSON.stringify({ error: { code: "pack-absent", pack: "arena", status: "load-failed" } })}\n`,
		);
		assert.equal(broken?.problem.code, "unsupported");
		assert.match(broken?.problem.detail ?? "", /pancode extensions list/);

		assert.equal(packProblem("arena", "some-private-stderr-secret"), null);
	});
});

describe("autonomy-model", () => {
	const DEFAULT =
		"Edits and commands inside this workspace go ahead. Commands run in a sandbox that limits what they can change. Riskier calls go to an automatic safety check, which runs them, refuses them or asks you. Decisions only you can make ask you directly.";
	const YOLO =
		"No approval card waits for you. Commands run in a sandbox that limits what they can change. The automatic safety check works as it does in default, and anything that would ask you is refused back to PanCode instead. PanCode's built-in blocks, your own safety rules and the run's limits still apply, and questions PanCode asks still reach you.";
	const modes = [
		{ id: "default", name: "default", description: DEFAULT },
		{ id: "yolo", name: "yolo", description: YOLO },
	];

	test("the autonomy menu repeats the engine's mode descriptions verbatim", () => {
		const menu = autonomyMenu({ level: "default", source: "settings", modes });
		assert.deepEqual(
			menu.rows.map((row) => [row.level, row.description, row.current, row.disabled]),
			[
				["default", DEFAULT, true, false],
				["yolo", YOLO, false, false],
			],
		);
		assert.ok(menu.confirmation.includes(YOLO));
		assert.ok(menu.confirmation.startsWith("Switch this session to YOLO? "));
		assert.ok(menu.confirmation.endsWith(" It lasts until the session closes."));
		assert.equal(menu.unrecognized, undefined);
	});

	test("an engine that describes no modes gets a plain statement, not invented semantics", () => {
		const menu = autonomyMenu({ level: "yolo", source: "session" });
		const undescribed = "PanCode did not describe this mode.";
		assert.deepEqual(
			menu.rows.map((row) => row.description),
			[undescribed, undescribed],
		);
	});

	test("an unknown current mode disables both rows and is preferred from the newer push", () => {
		const read = { level: "default" as const, source: "session", modes };
		const pushed = { ...read, unrecognized: "plan" };
		const menu = autonomyMenu(currentAutonomy(read, pushed));
		assert.equal(menu.unrecognized, "plan");
		assert.ok(menu.rows.every((row) => row.disabled && !row.current));
		assert.equal(currentAutonomy(read, { ...pushed, level: "yolo" }), read);
	});

	test("the session's mode is offered as the saved default only when it differs and the engine knows it", () => {
		const yolo = { level: "yolo" as const, source: "session", modes };
		assert.equal(autonomyMenu(yolo).saveDefault, undefined, "no readable saved default, no offer");
		assert.equal(autonomyMenu(yolo, "yolo").saveDefault, undefined);
		assert.equal(autonomyMenu(yolo, "default").saveDefault, "yolo");
		assert.equal(autonomyMenu({ ...yolo, level: "default" }, "yolo").saveDefault, "default");
		assert.equal(autonomyMenu({ ...yolo, unrecognized: "plan" }, "default").saveDefault, undefined);
		const confirmation = autonomyMenu(yolo, "default").defaultConfirmation;
		assert.ok(confirmation.startsWith("Start every new session in YOLO? "));
		assert.ok(confirmation.includes(YOLO));
	});

	test("autonomy face and confirmation state clear a stale YOLO prompt once the session switches or goes unknown", () => {
		const def = { level: "default" as const, source: "settings", modes };
		const yolo = { level: "yolo" as const, source: "session", modes };
		const unknown = { level: "default" as const, source: "session", modes, unrecognized: "plan" };

		assert.deepEqual(autonomyFace("default", autonomyMenu(def)), {
			title: `Default. ${DEFAULT}`,
			short: "Default",
			icon: "shield",
		});
		assert.equal(autonomyFace("yolo", autonomyMenu(yolo)).icon, "bolt");
		assert.equal(autonomyFace("default", autonomyMenu(unknown)).short, "Mode: plan");

		assert.deepEqual(autonomyConfirmState("default", autonomyMenu(def, "yolo"), true, false), {
			switchYolo: true,
			saveDefaultOffer: undefined,
			confirmDefaultYolo: false,
		});
		assert.deepEqual(autonomyConfirmState("yolo", autonomyMenu(yolo, "default"), true, false), {
			switchYolo: false,
			saveDefaultOffer: "yolo",
			confirmDefaultYolo: false,
		});
		assert.deepEqual(autonomyConfirmState("default", autonomyMenu(unknown, "yolo"), true, true), {
			switchYolo: false,
			saveDefaultOffer: undefined,
			confirmDefaultYolo: false,
		});
	});
});

describe("board-model", () => {
	const board: SessionBoard = {
		version: 1,
		operatorTasks: [
			{ id: "u1", title: "Write the report", status: "open", expectedOutputs: ["report.md"], verificationChecks: 2 },
			{ id: "u2", title: "Old idea", status: "dropped", expectedOutputs: [], verificationChecks: 0 },
			{ id: "u3", title: "Ship it", status: "picked", expectedOutputs: [], verificationChecks: 0 },
		],
		plan: {
			title: "Refactor the loader",
			tasks: [
				{ id: "1", title: "Read the loader", status: "completed", origin: "agent", reason: null },
				{ id: "2", title: "Split the parser", status: "blocked", origin: "user", reason: "waiting on review" },
				{ id: "3", title: "Mystery", status: "paused", origin: "agent", reason: null },
			],
		},
		decisions: [
			{
				ref: "i1/db",
				key: "db",
				label: "Database",
				value: "sqlite",
				status: "active",
				source: "operator",
				decidedAt: "2026-09-26T00:00:00Z",
				rationale: null,
				correction: null,
			},
			{
				ref: "agent:1/cache",
				key: "cache",
				label: null,
				value: "none",
				status: "superseded",
				source: "agent",
				decidedAt: "2026-09-26T00:00:00Z",
				rationale: "simpler",
				correction: "use redis",
			},
		],
		memory: { enabled: true, tier: "llm", entries: 1, stepInFlight: true },
		truncated: false,
	};

	test("operator tasks carry exactly the actions their state admits", () => {
		const view = boardView(board);
		assert.deepEqual(
			view.tasks.map((task) => [task.id, task.word, task.actions, task.acceptance]),
			[
				["u1", "Open", ["hand", "done", "remove"], "expects report.md · 2 declared checks"],
				["u2", "Dropped", [], ""],
				["u3", "In PanCode's plan", ["done", "remove"], ""],
			],
		);
	});

	test("the plan reads as PanCode's report and an unknown state stays unverified", () => {
		const rows = boardView(board).plan?.rows ?? [];
		assert.deepEqual(
			rows.map((row) => [row.word, row.tone, row.reason]),
			[
				["Completed", "success", null],
				["Blocked", "warn", "waiting on review"],
				["paused", "unverified", null],
			],
		);
		assert.equal(boardView({ ...board, plan: null }).plan, null);
	});

	test("decisions split into active and earlier, with who decided and why", () => {
		const view = boardView(board);
		assert.deepEqual(view.activeDecisions, [
			{ ref: "i1/db", name: "Database", value: "sqlite", who: "Your answer", note: null, target: null },
		]);
		assert.deepEqual(view.earlierDecisions, [
			{
				ref: "agent:1/cache",
				name: "cache",
				value: "none",
				who: "Decided by PanCode",
				note: "use redis",
				target: null,
			},
		]);
	});

	test("memory reads as a sentence and a missing report says so", () => {
		assert.equal(memoryLine(board.memory), "Task memory is on, model tier, 1 entry, updating now.");
		assert.equal(memoryLine({ enabled: false, tier: "rules", entries: 0, stepInFlight: false }), "Task memory is off.");
		assert.equal(memoryLine(null), "PanCode does not report task memory here.");
	});

	test("board writes are worded as what happened, and a proposal always names its review step", async () => {
		const { memoryOutcome, supersedeOutcome } = await import("../client/chat/board-model.js");
		assert.equal(
			memoryOutcome({ status: "proposed", recordId: "memory-1" }).text,
			"Proposed memory-1. Review it under Waiting for review.",
		);
		assert.match(memoryOutcome({ status: "existing", recordId: "memory-1" }).text, /^Already proposed as memory-1\./);
		assert.equal(memoryOutcome({ status: "needs_acknowledgement", reason: "x" }).tone, "warning");
		assert.equal(memoryOutcome({ status: "refused", reason: "no session" }).text, "Not proposed: no session.");
		assert.match(supersedeOutcome({ status: "superseded" }, false).text, /stays in the record/);
		assert.match(
			supersedeOutcome({ status: "superseded", correctionTurn: "x" }, true).text,
			/sent to PanCode as a request/,
		);
		assert.match(supersedeOutcome({ status: "already_superseded" }, false).text, /nothing was written/);
	});

	test("with only superseded decisions the board says none is active, not that none was recorded", async () => {
		const { decisionsEmptyLine } = await import("../client/chat/board-model.js");
		assert.equal(
			decisionsEmptyLine({ activeDecisions: [], earlierDecisions: [] }),
			"No decision has been recorded in this session.",
		);
		assert.equal(
			decisionsEmptyLine({ activeDecisions: [], earlierDecisions: [{} as never] }),
			"No decision is active. The earlier one is below.",
		);
		assert.equal(decisionsEmptyLine({ activeDecisions: [{} as never], earlierDecisions: [] }), null);
	});
});

describe("collectives-model", () => {
	function collective(overrides: Partial<ScopedCollective> = {}): ScopedCollective {
		return {
			id: "c1",
			ledger: "s1",
			status: "open",
			policy: {
				form: "peers",
				audience: "round",
				carry: "none",
				failure: "continue",
				settle: { kind: "all" },
				limits: { workers: 3, writers: 1 },
				origin: "dispatch",
				isolation: "unenforced",
			},
			opened: "2026-11-28T17:00:00.000Z",
			tasks: [
				{
					id: "t1",
					rev: 1,
					state: "running",
					def: { title: "Draft architecture", writes: [], dependsOn: [], brief: "a".repeat(64) },
					attempts: ["e1"],
				},
				{
					id: "t2",
					rev: 1,
					state: "done",
					def: { title: "Audit seams", writes: [], dependsOn: [], brief: "b".repeat(64) },
					attempts: ["e2"],
				},
			],
			members: [
				{
					id: "m1",
					live: true,
					attempts: ["e1"],
					join: {
						agent: "architect",
						role: "worker",
						run: "run-1",
						host: "local",
						route: { connection: "anthropic", model: "claude-sonnet" },
						capabilities: {
							hostFacts: true,
							readBoard: true,
							propose: true,
							peerData: true,
							directive: false,
							abort: true,
						},
					},
				},
			],
			attempts: [],
			board: {
				claims: [
					{
						id: "e3",
						at: "2026-11-28T17:00:02.000Z",
						author: { principal: "member", member: "m1" },
						scope: ["src/a.ts"],
						intent: "inspecting",
						active: true,
					},
				],
				findings: [],
				messages: [],
				reviews: [],
				proposals: [],
			},
			round: 2,
			barriers: [{ round: 1, present: ["m1"], missing: [] }],
			verdicts: [],
			directives: [],
			grants: [],
			stops: [],
			told: false,
			rights: { read: true, collect: true, control: true },
			...overrides,
		};
	}

	test("form labels, status/task tones, D15 isolation warning, and untrusted board label", () => {
		const c = collective();
		assert.equal(collectiveFormLabel(c.policy), "Council");
		assert.equal(collectiveFormLabel({ ...c.policy, form: "competitors", audience: "slot" }), "Competitors");
		assert.equal(collectiveFormLabel({ ...c.policy, form: "serialized", audience: "all" }), "Serialized");
		assert.equal(collectiveStatusMeta("open").tone, "running");
		assert.equal(collectiveStatusMeta("closed").tone, "neutral");
		assert.equal(collectiveStatusMeta("collected").tone, "success");
		assert.equal(taskStateTone("failed"), "fail");
		assert.equal(taskStateTone("running"), "running");
		assert.equal(taskStateLabel("cancelled"), "Canceled");
		assert.equal(taskStateLabel("running"), "Running");
		assert.equal(isIsolationUnenforced(c.policy), true);
		assert.ok(UNENFORCED_ISOLATION_LABEL.toLowerCase().includes("unenforced"));
		assert.ok(BOARD_UNTRUSTED_LABEL.toLowerCase().includes("untrusted"));
	});

	test("D16 rights labels distinguish full, inherited collect-only, and read-only collectives", () => {
		assert.deepEqual(collectiveRightsLabels({ read: true, collect: true, control: true }), [
			"Read",
			"Collect",
			"Control",
		]);
		assert.deepEqual(collectiveRightsLabels({ read: true, collect: true, control: false }), ["Read", "Collect"]);
		assert.deepEqual(collectiveRightsLabels({ read: true, collect: false, control: false }), ["Read only"]);
	});

	test("member capability summary reflects honest per-seat runtime capabilities", () => {
		const c = collective();
		const join = c.members[0]?.join;
		assert.ok(join);
		assert.deepEqual(memberCapabilitiesSummary(join.capabilities), [
			"hostFacts",
			"readBoard",
			"propose",
			"peerData",
			"abort",
		]);
	});

	test("summarizeCollective and summarizeSnapshot aggregate counts without summing telemetry quantities", () => {
		const c = collective();
		const summary = summarizeCollective(c);
		assert.equal(summary.formLabel, "Council");
		assert.equal(summary.liveMembers, 1);
		assert.equal(summary.totalMembers, 1);
		assert.equal(summary.doneTasks, 1);
		assert.equal(summary.totalTasks, 2);
		assert.equal(summary.boardCounts.total, 1);
		assert.equal(summary.isolationWarning, true);

		const snap: CollectivesSnapshot = {
			ledger: "s1",
			cursor: { ledger: "s1", epoch: 1, seq: 3 },
			audience: "operator",
			collectives: [c],
			damage: { s1: "chain damaged" },
		};
		const totals = summarizeSnapshot(snap);
		assert.equal(totals.totalCount, 1);
		assert.equal(totals.activeCount, 1);
		assert.equal(totals.items[0]?.liveMembers, 1);
		assert.deepEqual(totals.damageEntries, [{ ledger: "s1", reason: "chain damaged" }]);
	});

	test("applyDeltaPage advances cursor or requests resync explicitly", () => {
		const cursor = { ledger: "s1", epoch: 1, seq: 2 };
		const advanced = applyDeltaPage(cursor, {
			resync: false,
			ledger: "s1",
			cursor: { ledger: "s1", epoch: 1, seq: 5 },
			entries: [],
			more: true,
		});
		assert.equal(advanced.needsResync, false);
		assert.equal(advanced.cursor.seq, 5);
		assert.equal(advanced.more, true);

		const resync = applyDeltaPage(cursor, {
			resync: true,
			ledger: "s1",
			reason: "barrier opened",
		});
		assert.equal(resync.needsResync, true);
		assert.equal(resync.resyncReason, "barrier opened");
		assert.equal(resync.cursor.seq, 2);
	});

	test("filterCollectives filters by active/finished status and search text", () => {
		const open = collective({ id: "c1", status: "open" });
		const closed = collective({
			id: "c2",
			status: "closed",
			policy: { ...collective().policy, form: "competitors", audience: "slot" },
		});
		assert.deepEqual(
			filterCollectives([open, closed], "", "active").map((item) => item.id),
			["c1"],
		);
		assert.deepEqual(
			filterCollectives([open, closed], "", "finished").map((item) => item.id),
			["c2"],
		);
		assert.deepEqual(
			filterCollectives([open, closed], "competitors", "").map((item) => item.id),
			["c2"],
		);
	});

	test("GUI HTTP collectives routes serve read-only cold snapshots, deltas, and fleet listings", async (t) => {
		const h = await harness();
		t.after(h.close);

		const fleet = await json(await h.request("/api/fleet/collectives"), routes.fleetCollectives.response);
		assert.deepEqual(fleet.items, []);

		const snap = await json(
			await h.request("/api/sessions/session-cold/collectives"),
			routes.sessionCollectives.response,
		);
		assert.equal(snap.ledger, "session-cold");
		assert.equal(snap.audience, "operator");
		assert.deepEqual(snap.collectives, []);

		const deltas = await json(
			await h.post("/api/sessions/session-cold/collectives/deltas", {
				cursor: snap.cursor,
			}),
			routes.sessionCollectivesDeltas.response,
		);
		assert.equal(deltas.resync, false);
		assert.equal(deltas.ledger, "session-cold");
		assert.deepEqual(deltas.entries, []);
		assert.equal(deltas.more, false);
	});
});

describe("facts-model", () => {
	test("keys read as words and keep their acronyms", () => {
		assert.equal(humanizeKey("toolCallsPerRun"), "Tool calls per run");
		assert.equal(humanizeKey("costUsd"), "Cost");
		assert.equal(humanizeKey("sha256"), "SHA256");
		assert.equal(humanizeKey("run_id"), "Run ID");
		assert.equal(humanizeKey("wallTimeMs"), "Wall time");
		assert.equal(humanizeKey("ms"), "MS", "a key that is only a unit keeps its word");
		assert.equal(humanizeKey("id"), "id".toUpperCase());
		assert.equal(humanizeKey(""), "");
	});

	test("absent and zero are different facts, and the key chooses the unit", () => {
		assert.deepEqual(scalarText("costUsd", null), { text: "not measured" });
		// A local runtime that prices at zero is not a run whose cost was never recorded.
		assert.deepEqual(scalarText("costUsd", 0), { text: "not measured" });
		assert.deepEqual(scalarText("costUsd", 0.004, "$0.0040"), { text: "$0.0040" });
		assert.deepEqual(scalarText("wallTimeMs", 61_000), { text: "1m 1s" });
		assert.deepEqual(scalarText("tokens", 1234567), { text: "1,234,567" });
		// A server-worded sibling wins for any key, lower-bound marker and all (#434).
		assert.deepEqual(scalarText("tokens", 1234, "≥1,234 (1 call unmeasured)"), { text: "≥1,234 (1 call unmeasured)" });
		assert.deepEqual(scalarText("readBytes", 2048), { text: "2,048 bytes" });
		assert.deepEqual(scalarText("tokens", Number.NaN), { text: "Not recorded", tone: "absent" });
		assert.deepEqual(scalarText("verified", true), { text: "Yes", tone: "yes" });
		assert.deepEqual(scalarText("verified", false), { text: "No", tone: "no" });
		assert.deepEqual(scalarText("note", ""), { text: "Empty", tone: "absent" });
		assert.equal(scalarText("runId", "abc").mono, true);
		assert.equal(scalarText("note", "a".repeat(64)).mono, true, "a long hex string reads as a digest");
		assert.equal(scalarText("note", "plain words").mono, undefined);
		// Rendered in the viewer's zone: the day is the 19th west of UTC-10 and the 21st east of UTC+13.
		assert.match(scalarText("startedAt", "2026-09-20T10:11:12.000Z").text, /^2026-09-(?:19|20|21) \d{2}:\d{2}:12$/);
		assert.equal(scalarText("note", "x".repeat(2000)).text.length, FACT_LIMITS.text);
	});

	test("named keys lead in the requested order, hidden keys vanish, and the rest keep wire order", () => {
		const { facts } = factsOf(
			{ z: 1, verdict: "grounded", a: 2, secret: "x", claimant: "pancode" },
			{ order: ["claimant", "verdict", "missing"], hide: ["secret"] },
		);
		assert.deepEqual(
			facts.map((fact) => fact.label),
			["Claimant", "Verdict", "Z", "A"],
		);
	});

	test("collections keep their shape, and every bound that drops something says how much", () => {
		const { facts } = factsOf({
			tags: ["a", "b"],
			none: [],
			empty: {},
			nested: { inner: { deep: 1 } },
			runs: [
				{ runId: "r1", ok: true },
				{ runId: "r2", ok: false },
			],
			many: Array.from({ length: FACT_LIMITS.items + 5 }, (_, index) => index),
		});
		const by = new Map(facts.map((fact) => [fact.label, fact]));
		assert.deepEqual(by.get("Tags"), { kind: "list", label: "Tags", items: ["a", "b"], omitted: 0 });
		assert.deepEqual(by.get("None"), { kind: "value", label: "None", text: "None", tone: "absent" });
		assert.deepEqual(by.get("Empty"), { kind: "value", label: "Empty", text: "None", tone: "absent" });
		assert.equal(by.get("Nested")?.kind, "group");
		const runs = by.get("Runs");
		assert.equal(runs?.kind === "rows" && runs.rows.length, 2);
		const many = by.get("Many");
		assert.equal(many?.kind === "list" && many.omitted, 5);

		const wide = factsOf(
			Object.fromEntries(Array.from({ length: FACT_LIMITS.keys + 3 }, (_, index) => [`k${index}`, index])),
		);
		assert.equal(wide.facts.length, FACT_LIMITS.keys);
		assert.equal(wide.omitted, 3);
		assert.equal(omittedSentence(3, "field"), "3 more fields are outside this bounded view.");
		assert.equal(omittedSentence(1, "record"), "1 more record is outside this bounded view.");
		assert.equal(omittedSentence(0, "field"), "");
	});

	test("depth is bounded, so a hostile or cyclic-looking record cannot hang a page", () => {
		let value: Record<string, unknown> = { leaf: 1 };
		for (let index = 0; index < 12; index++) value = { next: value };
		let cursor = factsOf(value).facts[0];
		let depth = 0;
		while (cursor?.kind === "group") {
			cursor = cursor.facts[0];
			depth++;
		}
		assert.ok(depth <= FACT_LIMITS.depth);
		assert.equal(cursor?.kind === "value" && cursor.text, "1 nested fields");
	});

	test("a vocabulary key reads its wire word as words, and an identifier is never rewritten", () => {
		assert.equal(scalarText("reason", "not_observed").text, "Not observed");
		assert.equal(scalarText("kind", "run_seal").text, "Run seal");
		assert.equal(scalarText("state", "absent").text, "Absent");
		assert.equal(scalarText("reloadClass", "next-turn").text, "Next turn");
		assert.equal(scalarText("source_kind", "external_system").text, "External system");
		assert.equal(scalarText("kind", "acp_adapter").text, "ACP adapter");
		// The key decides. The same shapes under an identifier key stay exactly as written, and stay mono.
		assert.deepEqual(scalarText("id", "historical-persisted-format"), {
			text: "historical-persisted-format",
			mono: true,
		});
		assert.equal(scalarText("name", "sprint-plan").text, "sprint-plan");
		assert.equal(scalarText("model", "qwen3-coder").text, "qwen3-coder");
		assert.equal(scalarText("skill", "not_observed").text, "not_observed");
		// Free text and mixed case under a vocabulary key are prose or names, not wire words.
		assert.equal(scalarText("reason", "the validator timed out").text, "the validator timed out");
		assert.equal(scalarText("kind", "n/a").text, "n/a");
		assert.equal(scalarText("status", "HTTP_502").text, "HTTP_502");
		// A key that merely ends in the letters of a vocabulary word is not one.
		assert.equal(scalarText("commode", "not_observed").text, "not_observed");
		assert.equal(humanizeToken("not_applicable"), "Not applicable");
	});

	test("a limit reads through its server display beside the number and is never unmeasured (#434)", () => {
		const { facts } = factsOf({ budgetUsd: 5, budgetUsdDisplay: "$5.00", costUsd: 0.5, costDisplay: "$0.50" });
		assert.deepEqual(
			facts.map((fact) => (fact.kind === "value" ? [fact.label, fact.text] : [fact.label])),
			[
				["Budget", "$5.00"],
				["Cost", "$0.50"],
			],
		);
	});
});

describe("fleet-run-model", () => {
	test("fleet variables are name=value lines, checked before anything is sent", () => {
		assert.deepEqual(parseFleetVars("site = plot-7\n\ndepth=2 m\n"), { vars: { site: "plot-7", depth: "2 m" } });
		assert.deepEqual(parseFleetVars(""), { vars: {} });
		assert.match((parseFleetVars("just words") as { error: string }).error, /not name=value/);
		assert.match((parseFleetVars("9lives=x") as { error: string }).error, /not a variable name/);
		assert.match((parseFleetVars("a=1\na=2") as { error: string }).error, /set twice/);
	});

	test("a compiled plan reads as waves of steps with placement, scope and declared writes", () => {
		const view = fleetPlanView({
			status: "ready",
			name: "survey",
			planHash: "b".repeat(64),
			stepCount: 2,
			isolation: "workspace",
			truncated: false,
			budget: {
				ceilingUsd: 5,
				currentUsd: 0.25,
				playbookUsd: 1,
				ceilingDisplay: "$5.00",
				currentDisplay: "$0.25",
				playbookDisplay: "$1.00",
			},
			waves: [
				{
					index: 0,
					steps: [
						{
							stepId: "survey",
							kind: "agent",
							scope: "readonly",
							agentId: "scout",
							writes: null,
							route: { connectionId: "node-a", model: "gemma", hostId: "local" },
						},
					],
				},
				{
					index: 1,
					steps: [
						{ stepId: "lint", kind: "code", scope: "workspace", commandId: "lint", argv: ["pnpm", "lint"], writes: [] },
					],
				},
			],
		});
		assert.equal(view.heading, "2 steps in 2 waves");
		assert.deepEqual(
			view.waves.map((wave) => [wave.label, wave.rows.map((row) => [row.who, row.where, row.notes])]),
			[
				["Wave 1", [["scout", "node-a · gemma", ["Reads only"]]]],
				["Wave 2", [["command lint", "pnpm lint", ["May change the workspace", "Declares no writes"]]]],
			],
		);
		assert.equal(view.budget, "$0.25 of this session's $5.00 ceiling is spent; the playbook asks for up to $1.00.");
		assert.equal(view.hash.short, "bbbbbbbbbbbb");
	});
});

describe("gateway-model", () => {
	function toolItem(overrides: Partial<TimelineItem> = {}): TimelineItem {
		return {
			id: "t1:tool:c1",
			turnId: "t1",
			sequence: 1,
			kind: "tool",
			text: "",
			status: "completed",
			origin: "live",
			title: "bash",
			toolKind: "execute",
			toolCallId: "c1",
			...overrides,
		};
	}

	const gatewayBash = {
		rawInput: { op: "call", capability: "bash", args: { command: "npm test" } },
		rawOutput: {
			result: { content: [{ type: "text", text: "ok" }], details: { capability: "bash", exitCode: 0 } },
			isError: false,
		},
	};

	const chainInput = {
		op: "chain",
		steps: [
			{ id: "a", capability: "grep", args: { pattern: "TODO", path: "src" } },
			{ id: "b", capability: "read", args: { path: "src/x.ts" } },
			{ id: "c", capability: "bash", args: { command: "npm test" } },
			{ id: "d", capability: "ls", args: { path: "." } },
		],
	};

	const chainOutput = {
		result: {
			content: [{ type: "text", text: '{"status":"failed","results":[],"pending":["d"]}' }],
			details: {
				op: "chain",
				pending: ["d"],
				chainResults: [
					{ id: "a", capability: "grep", args: { pattern: "TODO", path: "src" }, isError: false, result: {} },
					{ id: "b", capability: "read", args: { path: "src/x.ts" }, isError: false, result: {} },
					{ id: "c", capability: "bash", args: { command: "npm test" }, isError: true, result: {} },
				],
			},
		},
		isError: true,
	};

	test("a gateway op=call reads as its capability, with that capability's own arguments", () => {
		// The ACP server titles the call with its capability; a replayed item may still say gateway.
		for (const title of ["bash", "gateway"]) {
			const reading = readGateway(toolItem({ title, ...gatewayBash }));
			assert.equal(reading.name, "bash");
			assert.deepEqual(reading.input, { command: "npm test" });
			assert.equal(reading.viaGateway, true);
			assert.equal(reading.steps, null);
		}
	});

	test("a tool of another name whose arguments carry op and capability is left alone", () => {
		const reading = readGateway(
			toolItem({ title: "mcp_x__run", rawInput: { op: "call", capability: "bash", args: {} } }),
		);
		assert.equal(reading.name, null);
		assert.equal(reading.viaGateway, false);
	});

	test("a gateway card reads exactly like the direct call it made, plus the gateway marker", () => {
		const direct = presentTool(
			toolItem({
				rawInput: { command: "npm test" },
				rawOutput: gatewayBash.rawOutput,
			}),
		);
		const viaGateway = presentTool(toolItem({ title: "gateway", toolKind: "other", ...gatewayBash }));
		for (const field of ["name", "chip", "verb", "headline", "body", "digest"] as const) {
			assert.equal(viaGateway[field], direct[field], field);
		}
		assert.equal(direct.headline, "npm test");
		assert.equal(direct.digest, "exit 0");
		assert.equal(direct.viaGateway, false);
		assert.equal(viaGateway.viaGateway, true);
		assert.equal(describeTool(toolItem({ title: "gateway", ...gatewayBash })), "Run npm test");
	});

	test("a chain lists each settled step as its own line, then the steps it never ran", () => {
		const reading = readGateway(toolItem({ title: "gateway", rawInput: chainInput, rawOutput: chainOutput }));
		assert.deepEqual(
			reading.steps?.map((step) => [step.id, step.capability, step.status]),
			[
				["a", "grep", "done"],
				["b", "read", "done"],
				["c", "bash", "failed"],
				["d", "ls", "not run"],
			],
		);
		const card = presentTool(
			toolItem({ title: "gateway", toolKind: "other", status: "failed", rawInput: chainInput, rawOutput: chainOutput }),
		);
		assert.equal(card.body, "chain");
		assert.equal(card.verb, "Chain");
		assert.equal(card.headline, "4 steps · grep, read, bash, ls");
		assert.equal(card.digest, "1 failed");
		assert.deepEqual(
			card.steps.map((step) => [step.name, step.headline, step.status]),
			[
				["grep", "/TODO/ in src", "done"],
				["read", "x.ts", "done"],
				["bash", "npm test", "failed"],
				["ls", ".", "not run"],
			],
		);
	});

	test("a running chain lists its planned steps", () => {
		const card = presentTool(toolItem({ title: "gateway", status: "in_progress", rawInput: chainInput }));
		assert.deepEqual(
			card.steps.map((step) => step.status),
			["planned", "planned", "planned", "planned"],
		);
	});

	test("the activity digest counts a gateway call as the capability it ran", () => {
		const read = (id: string, path: string) =>
			toolItem({
				id,
				title: "gateway",
				rawInput: { op: "call", capability: "read", args: { path } },
				rawOutput: { result: { content: [], details: { capability: "read" } }, isError: false },
			});
		assert.equal(activityDigest([read("a", "a.ts"), read("b", "b.ts")]), "read 2 files");
	});
});

describe("inspector-model", () => {
	const tool = (supported: boolean, source: "path" | "vendored" | "none") => ({
		supported,
		resolution: {
			source,
			binaryPath: null,
			version: null,
			description: "",
			vendoredPath: null,
			pathCandidate: null,
		},
	});

	test("a tool's resolution is a deliberate three-way split, and an unsupported platform is not a failure", () => {
		assert.deepEqual(toolResolution(tool(false, "none")), { label: "Platform unsupported", tone: "neutral" });
		// An unsupported platform stays neutral even when a copy happens to resolve.
		assert.deepEqual(toolResolution(tool(false, "path")), { label: "Platform unsupported", tone: "neutral" });
		assert.deepEqual(toolResolution(tool(true, "path")), { label: "Using PATH", tone: "success" });
		assert.deepEqual(toolResolution(tool(true, "vendored")), { label: "Using pinned copy", tone: "success" });
		assert.deepEqual(toolResolution(tool(true, "none")), { label: "Not available", tone: "warn" });
	});

	test("a PATH copy that lost to the pin says why", () => {
		const base = tool(true, "vendored");
		assert.equal(toolCandidateNote(base), null);
		assert.equal(
			toolCandidateNote({
				resolution: {
					...base.resolution,
					pathCandidate: { path: "/usr/bin/herdr", version: "0.1.0", satisfiesMinimum: false },
				},
			}),
			"A copy at /usr/bin/herdr reports 0.1.0, which is below the pinned minimum, so PanCode does not use it.",
		);
		assert.equal(
			toolCandidateNote({
				resolution: {
					...base.resolution,
					pathCandidate: { path: "/usr/bin/herdr", version: "9.9.9", satisfiesMinimum: true },
				},
			}),
			null,
		);
	});

	test("an offline inventory reports a capability or says it did not, and never reads as a limit of zero", () => {
		assert.equal(reportedCount(200_000), "200,000");
		assert.equal(reportedCount(0), "Not reported");
		assert.equal(reportedCount(null), "Not reported");
		assert.equal(reportedCount(undefined), "Not reported");
		assert.equal(reportedCount(Number.NaN), "Not reported");
	});

	/** A run row as the read model serves it: every quantity already carries its display (#434). */
	const journaled = (tokens: string, usd: string, apiCalls: string): TraceRun["telemetry"] => {
		return {
			runId: "run-0",
			sessionId: null,
			turnId: null,
			firstAt: "2026-09-20T10:00:00.000Z",
			lastAt: "2026-09-20T10:00:30.000Z",
			terminalReason: null,
			source: "calls",
			apiCalls: runQuantity(apiCalls, "apiCalls", 1, 0),
			tokens: runQuantity(tokens, "total", 4200, 0),
			usd: runQuantity(usd, "usd", 0, 0),
		};
	};
	const run = (over: Partial<TraceRun> = {}): TraceRun => ({
		runId: "run-0",
		status: "success",
		writtenAt: "2026-09-20T10:00:30.000Z",
		identity: {
			agentId: "coder",
			task: "Inspect fixture 0",
			connectionId: "local",
			model: "model-a",
			runtimeId: "openai",
			host: null,
			status: "completed",
			outcome: "succeeded",
			startedAt: "2026-09-20T10:00:00.000Z",
			endedAt: "2026-09-20T10:00:30.000Z",
			sessionId: null,
			parentRunId: null,
			rootRunId: null,
		},
		evidence: {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-10-31T00:00:00.000Z",
			kind: "run-evidence",
			runId: "run-0",
			record: "unsettled",
			integrity: { state: "unavailable", display: "unavailable", detail: "the run has not settled" },
			trust: {
				artifactIntegrity: { state: "absent", display: "absent", authority: null },
				validationGrounding: { state: "absent", display: "absent", authority: null },
				independentReview: { state: "absent", display: "absent", authority: null },
				contextProvenance: { state: "absent", display: "absent", authority: null },
				completionEvidence: { state: "absent", display: "absent", authority: null },
				validation: "unmeasured",
			},
			sealed: null,
			evidence: null,
		},
		telemetry: journaled("4,200", "$0.00 local", "1"),
		...over,
	});

	test("a run's totals are its journal's tokens, cost and model calls, then wall time and the runtime", () => {
		assert.deepEqual(runTotals(run(), undefined, Date.parse("2026-09-20T10:05:00.000Z")), [
			{ label: "Tokens", value: "4,200", factRef: "run:run-0#total" },
			{ label: "Cost", value: "$0.00 local", factRef: "run:run-0#usd" },
			{ label: "Model calls", value: "1", factRef: "run:run-0#apiCalls" },
			{ label: "Wall time", value: "30s", factRef: null },
			{ label: "Runtime", value: "openai", factRef: null },
		]);
		// A live run measures against now; a run the ledger does not hold spans its journal and names no runtime.
		const base = run();
		const live = runTotals(
			run({ status: "running", identity: base.identity ? { ...base.identity, endedAt: null } : null }),
			undefined,
			Date.parse("2026-09-20T10:01:00.000Z"),
		);
		assert.deepEqual(live[3], { label: "Wall time", value: "1m 0s", factRef: null });
		assert.deepEqual(runTotals(run({ identity: null }), undefined, 0).slice(3), [
			{ label: "Wall time", value: "30s", factRef: null },
			{ label: "Runtime", value: "not recorded", factRef: null },
		]);
	});

	test("run status reads on the shared ramp, and an unknown status is neither success nor failure", () => {
		assert.equal(runTone("success"), "success");
		assert.equal(runTone("fail"), "fail");
		assert.equal(runTone("queued"), "warn");
		assert.equal(runTone("running"), "running");
		assert.equal(runTone("unknown"), "neutral");
	});

	test("a histogram counts kinds, commonest first, and says how many rarer kinds it left out", () => {
		const kinds = ["tool_call", "tool_call", "tool_call", "error", "message", "message"];
		const { rows, omitted } = histogram(kinds);
		assert.deepEqual(rows, [
			{ label: "tool_call", count: 3, share: 1 },
			{ label: "message", count: 2, share: 2 / 3 },
			{ label: "error", count: 1, share: 1 / 3 },
		]);
		assert.equal(omitted, "");

		const wide = histogram(["a", "b", "c", "d"], 2);
		assert.deepEqual(
			wide.rows.map((row) => row.label),
			["a", "b"],
		);
		assert.equal(wide.omitted, "2 more kinds are outside this bounded view.");
		assert.deepEqual(histogram([]).rows, []);
	});
});

describe("research-model", () => {
	const captured = <T>(name: string): T =>
		JSON.parse(readFileSync(new URL(`./fixtures/research/${name}.json`, import.meta.url), "utf8")) as T;
	const list = captured<{ project: string; campaigns: ResearchCampaign[] }>("list");
	const byId = (id: string) => list.campaigns.find((view) => view.id === id) as ResearchCampaign;

	test("the best-so-far curve starts at the A/A base and moves only on a ratchet", () => {
		const view = byId("r20261108-123812-bacf");
		const points = bestCurve(view);
		assert.deepEqual(
			points.map((point) => [point.iteration, point.ratcheted]),
			[
				[0, false],
				[1, true],
				[2, false],
			],
		);
		assert.equal(points[0]?.value, view.aa?.grade.baseMedian);
		assert.equal(points[1]?.value, view.iterations[0]?.grade?.candidateMedian);
		assert.equal(points[2]?.value, points[1]?.value, "an archived iteration kept the best so far");

		const chart = curveChart(points, 560, 160);
		assert.ok(chart);
		assert.match(chart.path, /^M8 8H280V152H552V152$/);
		assert.deepEqual(
			chart.dots.map((dot) => dot.ratcheted),
			[false, true, false],
		);
		assert.equal(curveChart(points.slice(0, 1), 560, 160), null);
		assert.deepEqual(bestCurve({ ...view, aa: null, iterations: [] }), []);
	});

	test("timeline rows, the A/A line and summaries say what happened in words", () => {
		const rows = iterationRows(byId("r20261108-123812-bacf"));
		assert.deepEqual(
			rows.map((row) => [row.label, row.outcome, row.ratcheted]),
			[
				["it-0001", "ratcheted", true],
				["it-0002", "archived: not improved", false],
			],
		);
		assert.match(rows[0]?.commit ?? "", /^[0-9a-f]{12} → [0-9a-f]{12}$/);
		assert.match(rows[0]?.grade ?? "", /^improved/);
		assert.equal(iterationRows(byId("r20261108-123902-22f8"))[1]?.outcome, "archived: interrupted");
		assert.match(aaLine(byId("r20261108-120739-d20d").aa), /^A\/A quiet: inconclusive/);
		assert.equal(aaLine(null), "The A/A check has not run yet.");

		const summaries = summarizeCampaigns(list).campaigns;
		assert.equal(summaries[0]?.id, "r20261108-123902-22f8", "newest first");
		assert.match(summaryMeta(summaries[0] as never), /· 1 of 2 kept$/);
		assert.equal(summaryMeta({ id: "r20261108-000000-0000", error: "bad journal" }), "unreadable: bad journal");
	});

	test("an unchanged grade outside zero reads as the CLI names it: below threshold or a small regression", () => {
		const grade = (low: number, high: number) => ({
			verdict: "unchanged" as const,
			delta: (low + high) / 2,
			ci: { low, high },
		});
		const cases = [
			[
				grade(-0.03, -0.01),
				{ direction: "min" as const, minImprovement: 0.05 },
				/^below threshold \(-2\.00% vs required -5\.00%\)/,
			],
			[
				grade(0.01, 0.03),
				{ direction: "min" as const, minImprovement: 0.05 },
				/^small regression \(\+2\.00%, inside the ±5\.00% threshold\)/,
			],
			[
				grade(0.01, 0.03),
				{ direction: "max" as const, minImprovement: 0.05 },
				/^below threshold \(\+2\.00% vs required \+5\.00%\)/,
			],
			[grade(-0.01, 0.03), { direction: "min" as const, minImprovement: 0.05 }, /^unchanged, /],
		] as const;
		for (const [g, objective, label] of cases) {
			assert.match(describeGrade(g, objective), label);
		}
		const view = byId("r20261108-123812-bacf");
		const objective = { ...view.campaign.objective, direction: "min" as const, minImprovement: 0.05 };
		const row = iterationRows({
			...view,
			campaign: { ...view.campaign, objective },
			iterations: view.iterations.map((it) => (it.grade ? { ...it, grade: { ...it.grade, ...grade(-0.03, -0.01) } } : it)),
		})[0];
		assert.match(row?.grade ?? "", /^below threshold/);
	});

	test("money on the page is what the server rendered with PanCode's own renderer", () => {
		const view = byId("r20261108-120921-31df");
		const shown = withDisplay(view);
		const fact = (label: string) => campaignFacts(shown).find((row) => row.label === label)?.value ?? "";
		assert.equal(fact("Spend"), `${renderUsdSpend(0, { estimated: false, unpriced: true })}; 1 run had unknown spend`);
		assert.ok(fact("Budget").includes(`${renderUsdLimit(0.5)} cap`), fact("Budget"));
		assert.equal(iterationRows(shown)[0]?.cost, "unknown");

		const priced = withDisplay({
			...view,
			spend: { usd: 0.0123, unknownRuns: 0, estimated: true },
			iterations: view.iterations.map((row) => ({ ...row, cost: { kind: "estimated" as const, usd: 0.0123 } })),
		});
		assert.equal(priced.display?.spend, renderUsdSpend(0.0123, { estimated: true, unpriced: false }));
		assert.deepEqual(priced.display?.costs, [renderUsdSpend(0.0123, { estimated: true, unpriced: false })]);
		assert.equal(iterationRows(view)[0]?.cost, "not rendered", "the page never formats a raw amount");
	});

	test("regrade lines and live progress lines come from the CLI's own output", () => {
		const report = captured<ResearchReport>("report");
		assert.deepEqual(
			regradeLines(report).map((line) => [line.of, line.agrees]),
			[
				["A/A", true],
				["it-0001", true],
			],
		);
		const progress = [
			"pancode research: r20261108-123812-bacf: opened at 6af8f20fdee1",
			"pancode research: r20261108-123812-bacf: A/A unchanged",
		];
		assert.equal(campaignFromProgress(["starting", ...progress]), "r20261108-123812-bacf");
		assert.equal(campaignFromProgress(["pancode: research start: no such check"]), null);
		assert.equal(logLine(progress[1] as string), "A/A unchanged");
	});

	test("the form sends only a request the contract accepts", () => {
		const draft = { ...emptyResearchDraft(), check: "bench", metric: " wall_ms ", gates: ["bench", "correct"] };
		assert.deepEqual(researchRequest(draft), {
			request: {
				check: "bench",
				metric: "wall_ms",
				direction: "min",
				maxIterations: 3,
				minImprovement: 0.05,
				trials: 5,
				gates: ["bench", "correct"],
				scope: [],
				maxWallMinutes: 30,
				allowUnpriced: false,
			},
		});
		const full = researchRequest({
			...draft,
			scope: "src/**/*.{ts,tsx}\n  lib/*.py\n\n",
			maxCostUsd: "2",
			goal: "  make\n it   faster ",
			connection: "litellm",
			model: "node-a/qwen3.8-27b-iq4r-v4",
		});
		assert.ok("request" in full);
		// One glob per line: a comma belongs to a brace glob, never splits it.
		assert.deepEqual(full.request.scope, ["src/**/*.{ts,tsx}", "lib/*.py"]);
		assert.equal(full.request.goal, "make it faster");
		assert.equal(full.request.model, "node-a/qwen3.8-27b-iq4r-v4");

		const refused: [Partial<typeof draft>, RegExp][] = [
			[{ check: "" }, /Pick the check/],
			[{ metric: "1x" }, /Name the metric/],
			[{ maxIterations: "0" }, /Max iterations/],
			[{ maxIterations: "1.5" }, /Max iterations/],
			[{ minImprovement: "1" }, /cannot fall by 100%/],
			[{ trials: "1" }, /Trials/],
			[{ scope: "--all" }, /cannot start with a dash/],
			[{ maxWallMinutes: "-3" }, /Max wall minutes/],
			[{ goal: "--yolo" }, /goal cannot start with a dash/],
			[{ model: "m" }, /Pick the connection/],
			[{ connection: "litellm", model: "bad model" }, /characters/],
		];
		for (const [change, problem] of refused) {
			const result = researchRequest({ ...draft, ...change });
			assert.ok("problem" in result, JSON.stringify(change));
			assert.match(result.problem, problem);
		}
		assert.ok("request" in researchRequest({ ...draft, direction: "max", minImprovement: "1.5" }));
	});

	test("the page follows the workspace's running campaign over one this window started earlier", () => {
		const mine = { workspaceId: "w1", operationId: "op-a" };
		// Just started here: the list has not caught up yet.
		assert.equal(followedOperation(mine, "w1", undefined), "op-a");
		// Campaign A settled and campaign B was started elsewhere: follow B so Stop and the disabled form apply to it.
		assert.equal(followedOperation(mine, "w1", "op-b"), "op-b");
		// Another workspace never shows this window's campaign.
		assert.equal(followedOperation(mine, "w2", undefined), null);
		assert.equal(followedOperation(mine, "w2", "op-c"), "op-c");
		assert.equal(followedOperation(null, "w1", undefined), null);
	});
});

describe("run-inspection-model", () => {
	/** A run row as the read model serves it: every quantity already carries its display (#434). */
	const journaled = (tokens: string, usd: string, apiCalls: string): TraceRun["telemetry"] => {
		return {
			runId: "run-0",
			sessionId: null,
			turnId: null,
			firstAt: "2026-09-26T10:00:00Z",
			lastAt: null,
			terminalReason: null,
			source: "calls",
			apiCalls: runQuantity(apiCalls, "apiCalls", 1, 1),
			tokens: runQuantity(tokens, "total", 1, 1),
			usd: runQuantity(usd, "usd", 1, 1),
		};
	};
	const run: TraceRun = {
		runId: "run-0",
		status: "success",
		writtenAt: null,
		identity: {
			agentId: "coder",
			task: "Inspect",
			connectionId: "local",
			model: "m",
			runtimeId: "worker",
			host: null,
			status: "completed",
			outcome: null,
			startedAt: "2026-09-26T10:00:00Z",
			endedAt: "2026-09-26T10:01:00Z",
			sessionId: null,
			parentRunId: null,
			rootRunId: null,
		},
		evidence: {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-10-31T00:00:00.000Z",
			kind: "run-evidence",
			runId: "run-0",
			record: "unsettled",
			integrity: { state: "unavailable", display: "unavailable", detail: "the run has not settled" },
			trust: {
				artifactIntegrity: { state: "absent", display: "absent", authority: null },
				validationGrounding: { state: "absent", display: "absent", authority: null },
				independentReview: { state: "absent", display: "absent", authority: null },
				contextProvenance: { state: "absent", display: "absent", authority: null },
				completionEvidence: { state: "absent", display: "absent", authority: null },
				validation: "unmeasured",
			},
			sealed: null,
			evidence: null,
		},
		telemetry: journaled("not journaled", "not journaled", "not journaled"),
	};
	const identity = run.identity as NonNullable<TraceRun["identity"]>;
	const now = Date.parse("2026-09-26T10:02:00Z");
	const call = {
		kind: "call",
		at: "2026-09-26T10:00:15Z",
		endAt: "2026-09-26T10:00:30Z",
		disposition: "settled",
		stages: { admission: { start: 0, end: 1500 }, send: { start: 1500, end: 3000 }, firstToken: 6000, settle: 15000 },
	} as unknown as Extract<RunTimelineEntry, { kind: "call" }>;

	test("call geometry uses recorded times and offsets and refuses to invent missing timing", () => {
		const span = { start: Date.parse("2026-09-26T10:00:00Z"), end: Date.parse("2026-09-26T10:01:00Z") };
		assert.deepEqual(callPosition(call, span, now), { left: 25, width: 25 });
		assert.equal(callPosition({ ...call, endAt: null }, span, now), null);
		assert.equal(callPosition({ ...call, at: "invalid" }, span, now), null);
		assert.deepEqual(callPosition({ ...call, endAt: null, disposition: "incomplete" }, span, now), {
			left: 25,
			width: 75,
		});
		assert.deepEqual(
			stageBars(call).map((bar) => [bar.stage, bar.left, bar.width]),
			[
				["admission", 0, 10],
				["send", 10, 10],
				["model", 40, 60],
			],
		);
		assert.deepEqual(stageBars({ ...call, stages: null }), []);
		assert.deepEqual(stageBars({ ...call, stages: { ...call.stages, settle: null } as typeof call.stages }), []);
	});

	test("finished records without an end retain unknown wall time, and a live run measures to now", () => {
		const ended = { ...run, identity: { ...identity, endedAt: null } };
		assert.equal(runTotals(ended, undefined, now).find((total) => total.label === "Wall time")?.value, "not recorded");
		assert.equal(runTotals({ ...ended, status: "running" }, undefined, now)[3]?.value, "2m 0s");
	});

	test("trace detail totals show the journal's displays verbatim, partial and estimate marks included", () => {
		const totals = runTotals({ ...run, telemetry: journaled("≥24 (1 call unknown)", "~$0.25 +?", "2") }, undefined, now);
		assert.deepEqual(
			totals.slice(0, 3).map((total) => total.value),
			["≥24 (1 call unknown)", "~$0.25 +?", "2"],
		);
	});

	test("list navigation preserves owned filters and never propagates launch credentials", () => {
		const search = new URLSearchParams({
			q: "a/b & model",
			source: "dispatch",
			status: "fail",
			phase: "phase-1",
			token: "private",
		});
		const destination = listDestination("/traces", search, ["q", "source", "status"]);
		assert.equal(destination, "/traces?q=a%2Fb+%26+model&source=dispatch&status=fail");
		assert.doesNotMatch(destination, /token|private|phase/);
		assert.equal(listDestination("/fleet", new URLSearchParams(), ["q", "status"]), "/fleet");
		assert.equal(evidenceDestination("run a/b"), "/evidence?run=run+a%2Fb");
	});

	test("loaded artifact discovery is case-insensitive and requires every search term", () => {
		assert.equal(matchesText(" WORKER model ", ["worker-42", "Model-A", null]), true);
		assert.equal(matchesText("worker unknown", ["worker-42", "model-a"]), false);
		assert.equal(matchesText("", [undefined]), true);
	});

	test("a run's spend by model keeps each group's server words and reference, and a model id may hold a slash (#434 §11.3)", () => {
		const figure = (display: string, metric: string) => ({
			fact: {
				kind: "measured",
				value: Number.parseFloat(display.replace(/[^0-9.]/gu, "")),
				source: "local-count",
			} as const,
			display,
			ref: `run:run-0#${metric}` as never,
		});
		const group = (key: string) => ({
			key,
			calls: figure("1", "calls"),
			tokens: figure("240", "total"),
			usd: figure("$0.0024", "usd"),
			pricedBy: { provider: 0, "connection-rates": 1, catalog: 0, free: 0, none: 0 },
			audience: null,
		});
		const report = { groups: [group("local/qwen/coder"), group("fallback-only")] } as unknown as Parameters<
			typeof runModelSpend
		>[0];
		assert.deepEqual(
			runModelSpend(report).map((row) => [row.connection, row.model, row.tokens.value, row.cost.factRef]),
			[
				["local", "qwen/coder", "240", "run:run-0#usd"],
				["Unknown connection", "fallback-only", "240", "run:run-0#usd"],
			],
		);
	});
});

describe("run-record-checks-model", () => {
	// Fixtures state the check-bearing facts projected from a sealed run record (#434).
	// Digests are shortened stand-ins; the states, bases and claim names follow the run contract.
	const schemaOff = { sourceId: null, schemaDigest: null, runtimeEnforceable: false, enforcementPassed: null };
	const verifiedTool = {
		verification: { state: "verified", basis: "validation-tool" },
		quality: {
			version: 1,
			typedValidations: [{ sourceId: "tool:verify", validatorDigest: "56b553e90c163eb12020273f", passed: true }],
			responseSchema: schemaOff,
			resultContract: null,
		},
	};
	const mutationClaimedNothingRan = {
		verification: { state: "unverified", basis: "no-validation-tool" },
		quality: {
			version: 1,
			typedValidations: [],
			responseSchema: schemaOff,
			resultContract: {
				sourceId: "agent-result-contract:mutation-report:8399543b0144",
				validatorDigest: "bd7ffaa4eb8a0d5b6a79",
				conformance: "pass",
				quality: "unmeasured",
			},
		},
		validationGrounding: { claimed: 1, grounded: 0, ungrounded: ["response"], basis: "no-command-executed" },
	};
	const verifierFailedCheck = {
		verification: { state: "unverified", basis: "validation-tool" },
		quality: {
			version: 1,
			typedValidations: [{ sourceId: "tool:verify", validatorDigest: "0aef27d554b6", passed: false }],
			responseSchema: schemaOff,
			resultContract: {
				sourceId: "agent-result-contract:verifier-report:b5b7b83f99dd",
				validatorDigest: "cab6258cfe95",
				conformance: "pass",
				quality: "fail",
			},
		},
	};
	const verifierNeverFinished = {
		verification: { state: "unverified", basis: "no-validation-tool" },
		hostVerification: { status: "skipped", reason: "worker_not_successful", checks: [] },
		quality: {
			version: 1,
			typedValidations: [],
			responseSchema: schemaOff,
			resultContract: {
				sourceId: "agent-result-contract:verifier-report:b5b7b83f99dd",
				validatorDigest: "9424112f7214",
				conformance: "not-reached",
				quality: "unmeasured",
			},
		},
	};
	const unmatchedCommands = {
		...mutationClaimedNothingRan,
		validationGrounding: {
			claimed: 3,
			grounded: 0,
			ungrounded: ["read pages.ts (current on-disk, line-numbered)", "contrast ratio check for dim/frame tokens"],
			basis: "unmatched-command",
		},
	};
	const scoutPassed = {
		verification: { state: "not_applicable", basis: "read-only-agent" },
		quality: {
			version: 1,
			typedValidations: [],
			responseSchema: schemaOff,
			resultContract: {
				sourceId: "agent-result-contract:scout-report:b38f0dd8fa91",
				validatorDigest: "d0f57151b941",
				conformance: "pass",
				quality: "pass",
			},
		},
	};

	/**
	 * A fixture as the read model states it under a seal that verifies: the record's quality block flattens into the
	 * sealed facts, and a quality block with no result contract reads `unmeasured` (#434 §11.3).
	 */
	function sealedEvidence(raw: Record<string, unknown>): RunEvidenceV1 {
		const quality = raw.quality && typeof raw.quality === "object" ? (raw.quality as Record<string, unknown>) : null;
		return {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-10-30T00:00:00.000Z",
			kind: "run-evidence",
			runId: "run-1",
			record: "settled",
			integrity: { state: "verified", display: "verified", detail: null },
			sealed: {
				outcome: "succeeded",
				outcomeCode: null,
				exitCode: 0,
				failureMessage: null,
				verification: raw.verification ?? null,
				typedValidations: quality ? (quality.typedValidations ?? null) : null,
				hostVerification: raw.hostVerification ?? null,
				resultContract: quality ? (quality.resultContract ?? "unmeasured") : null,
				responseSchema: quality?.responseSchema ?? null,
				validationGrounding: raw.validationGrounding ?? null,
			},
			evidence: null,
		} as unknown as RunEvidenceV1;
	}
	const byKey = (record: Record<string, unknown>) =>
		new Map(runRecordChecks(sealedEvidence(record)).map((row) => [row.key, row]));

	test("a verify-tool pass is a verified run with one passed check, and nothing else is promoted", () => {
		const rows = byKey(verifiedTool);
		assert.equal(rows.get("verification")?.tone, "success");
		assert.equal(rows.get("verification")?.meaning, "A validation tool ran and passed.");
		assert.equal(rows.get("typed")?.word, "1 passed");
		assert.deepEqual(
			rows.get("typed")?.items.map((item) => [item.name, item.word, item.facts]),
			[["verify tool", "Passed", ["digest 56b553e90c16"]]],
		);
		assert.equal(rows.get("conformance")?.word, "No contract");
		assert.equal(rows.get("conformance")?.tone, "neutral");
		assert.equal(rows.has("quality"), false, "No contract means no quality row to misread");
		assert.equal(rows.get("grounding")?.word, "None claimed");
		assert.equal(rows.get("host")?.word, "None declared");
		assert.equal(rows.get("schema")?.word, "Not enforced");
	});

	test("format conformance and unmeasured quality stay two facts, and an ungrounded claim fails its own row", () => {
		const rows = byKey(mutationClaimedNothingRan);
		assert.equal(rows.get("conformance")?.tone, "success");
		assert.equal(rows.get("conformance")?.word, "Conforms");
		assert.match(
			rows.get("conformance")?.meaning ?? "",
			/mutation report contract requires\. Shape is not correctness\./,
		);
		assert.equal(rows.get("conformance")?.exact, "mutation report contract · digest bd7ffaa4eb8a");
		assert.equal(rows.get("quality")?.tone, "unverified");
		assert.equal(rows.get("quality")?.word, "Not measured");
		assert.match(rows.get("quality")?.meaning ?? "", /not a quality pass/);
		assert.equal(rows.get("grounding")?.tone, "fail");
		assert.equal(rows.get("grounding")?.word, "0 of 1 claim grounded");
		assert.deepEqual(
			rows.get("grounding")?.items.map((item) => item.name),
			["response"],
		);
		assert.equal(rows.get("typed")?.word, "None ran");
		assert.equal(rows.get("typed")?.tone, "unverified");
		assert.equal(rows.get("verification")?.word, "Unverified");
	});

	test("a failed typed check and a failed quality label read as failures while the shape still conforms", () => {
		const rows = byKey(verifierFailedCheck);
		assert.equal(rows.get("verification")?.meaning, "A validation tool ran and did not pass.");
		assert.equal(rows.get("typed")?.tone, "fail");
		assert.equal(rows.get("typed")?.word, "1 failed");
		assert.equal(rows.get("conformance")?.tone, "success");
		assert.equal(rows.get("quality")?.tone, "fail");
		assert.equal(rows.get("quality")?.word, "Failed");
	});

	test("a run that never produced a result reads as not reached, and skipped host checks are not passes", () => {
		const rows = byKey(verifierNeverFinished);
		assert.equal(rows.get("conformance")?.word, "Not reached");
		assert.equal(rows.get("conformance")?.tone, "neutral");
		assert.equal(rows.get("quality")?.meaning, "Nothing was judged, so quality is unknown.");
		assert.equal(rows.get("host")?.word, "Skipped");
		assert.equal(rows.get("host")?.meaning, "The worker did not succeed, so the declared checks did not run.");
	});

	test("unmatched commands are reported as a warning with the claims named", () => {
		const rows = byKey(unmatchedCommands);
		assert.equal(rows.get("grounding")?.tone, "warn");
		assert.equal(rows.get("grounding")?.word, "0 of 3 claims grounded");
		assert.match(rows.get("grounding")?.meaning ?? "", /not held against the run/);
		assert.equal(rows.get("grounding")?.items.length, 2);
	});

	test("a read-only scout keeps verification not applicable beside a quality pass", () => {
		const rows = byKey(scoutPassed);
		assert.equal(rows.get("verification")?.word, "Not applicable");
		assert.equal(rows.get("verification")?.tone, "neutral");
		assert.equal(rows.get("quality")?.tone, "success");
		assert.equal(rows.get("conformance")?.meaning.includes("scout report"), true);
	});

	test("host checks list each command with its exit or why it did not run, reuse and output", () => {
		const reusedTypecheck = {
			check: "typecheck",
			argv: ["pnpm", "tsc"],
			cwd: "/r",
			exitCode: 0,
			durationMs: 812,
			memo: true,
			outputTail: "",
		};
		const rows = byKey({
			...verifiedTool,
			hostVerification: {
				status: "rejected",
				strategy: "batch-settled",
				checks: [
					reusedTypecheck,
					{
						check: "unit",
						argv: ["pnpm", "test"],
						cwd: "/r",
						exitCode: 1,
						durationMs: 4100,
						memo: false,
						outputTail: "1 failing",
						evidenceRunId: "run-2",
					},
					{
						check: "repro",
						argv: ["missing-bin"],
						cwd: "/r",
						exitCode: 1,
						notRun: "spawn-failed",
						durationMs: 0,
						memo: false,
						outputTail: "",
					},
				],
			},
		});
		const host = rows.get("host");
		assert.equal(host?.tone, "fail");
		assert.equal(host?.word, "Rejected");
		assert.match(host?.meaning ?? "", /once for the whole batch/);
		assert.deepEqual(
			host?.items.map((item) => [item.name, item.word, item.facts, item.output ?? null]),
			[
				["typecheck", "Reused", ["exit 0", "812 ms", "not run for this run: an earlier run's pass was reused"], null],
				["unit", "Failed", ["exit 1", "4100 ms", "evidence from run run-2"], "1 failing"],
				["repro", "Did not run", ["did not run: its process could not start", "0 ms"], null],
			],
		);
		assert.equal(host?.items[0]?.tone, "unverified");
		assert.equal(host?.items[2]?.tone, "warn");
		assert.equal(new Set(host?.items.map((item) => item.id)).size, 3);
		const reusedOnly = byKey({
			...verifiedTool,
			hostVerification: { status: "verified", strategy: "single", checks: [reusedTypecheck] },
		}).get("host");
		assert.equal(reusedOnly?.word, "Passed");
		assert.match(reusedOnly?.meaning ?? "", /1 check reused an earlier run's pass instead of running for this run\./);
	});

	test("an enforced response schema reports its own pass or failure", () => {
		const pass = byKey({
			quality: {
				...verifiedTool.quality,
				responseSchema: { ...schemaOff, runtimeEnforceable: true, enforcementPassed: true },
			},
		});
		assert.equal(pass.get("schema")?.tone, "success");
		const fail = byKey({
			quality: {
				...verifiedTool.quality,
				responseSchema: { ...schemaOff, runtimeEnforceable: true, enforcementPassed: false },
			},
		});
		assert.equal(fail.get("schema")?.tone, "fail");
		const unknown = byKey({
			quality: { ...verifiedTool.quality, responseSchema: { ...schemaOff, runtimeEnforceable: true } },
		});
		assert.equal(unknown.get("schema")?.tone, "unverified");
	});

	test("absent or unfamiliar fields never read as success", () => {
		const shapes: Record<string, unknown>[] = [
			{},
			{ quality: null, verification: "verified" },
			{ quality: { typedValidations: "yes" }, validationGrounding: { claimed: "1" } },
			{
				quality: {
					typedValidations: [{ sourceId: "tool:verify" }],
					resultContract: { conformance: "ok", quality: "great" },
				},
			},
			{ verification: { state: "trusted" }, hostVerification: { status: "fine", checks: [{ check: "x" }] } },
		];
		for (const shape of shapes)
			for (const row of runRecordChecks(sealedEvidence(shape))) {
				assert.notEqual(row.tone, "success", `${JSON.stringify(shape)} promoted ${row.key}`);
				for (const item of row.items)
					assert.notEqual(item.tone, "success", `${JSON.stringify(shape)} promoted ${item.name}`);
			}
		const empty = byKey({});
		assert.equal(empty.get("verification")?.word, "Not recorded");
		assert.equal(empty.get("typed")?.word, "Not recorded");
		assert.equal(empty.get("conformance")?.word, "Not recorded");
		assert.equal(empty.get("quality")?.word, "Not recorded");
	});

	test("a seal that does not verify shows no check, only the read model's integrity word and why", () => {
		const tampered = {
			...sealedEvidence(verifiedTool),
			integrity: { state: "failed", display: "seal failed", detail: "digest mismatch" },
			sealed: null,
		} as RunEvidenceV1;
		assert.deepEqual(runRecordChecks(tampered), []);
		assert.deepEqual(runRecordIntegrity(tampered), {
			tone: "fail",
			word: "seal failed",
			meaning: "The run seal does not verify, so none of the run's checks are shown. digest mismatch",
		});
		assert.equal(
			runRecordIntegrity({ ...tampered, record: "missing" }).meaning,
			"No run journal was found for this run.",
		);
		assert.equal(runRecordIntegrity(sealedEvidence(verifiedTool)).tone, "success");
	});

	test("contract names come from the source id's kind segment", () => {
		assert.equal(contractName("agent-result-contract:architect-plan:12e2"), "architect plan");
		assert.equal(contractName("custom:source"), "custom:source");
		assert.equal(contractName(null), null);
	});
});

describe("ssh-model", () => {
	const host: SshEndpoint = {
		id: "node-a",
		host: "node-a.lan",
		user: "ops",
		port: 2222,
		identityFile: "/home/me/.ssh/fleet",
		connectTimeoutSec: 4,
		pancodeEntry: '"$HOME/.local/share/pancode/workers/abc/node_modules/.bin/pancode" worker',
	};

	test("the command channel is a batch, keepalive, no-terminal ssh with the host's user, port and key", () => {
		assert.deepEqual(sshCommandArgs(host, "run me"), [
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=4",
			"-o",
			"ServerAliveInterval=15",
			"-o",
			"ServerAliveCountMax=3",
			"-T",
			"-p",
			"2222",
			"-i",
			"/home/me/.ssh/fleet",
			"-l",
			"ops",
			"node-a.lan",
			"--",
			"run me",
		]);
		assert.deepEqual(sshCommandArgs({ id: "node-b", host: "node-b" }, "x").slice(0, 4), [
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=10",
		]);
		assert.deepEqual(sshCommandArgs({ id: "node-b", host: "node-b", user: "", port: null }, "x").slice(-3), [
			"node-b",
			"--",
			"x",
		]);
		assert.throws(() => sshCommandArgs({ id: "bad", host: "-oProxyCommand=x" }, "x"), /usable SSH host/);
	});

	test("the forward runs no command, fails on a refused forward and never uses a mux master", () => {
		assert.deepEqual(sshForwardArgs(host, 40001, 38211), [
			"-o",
			"BatchMode=yes",
			"-o",
			"ConnectTimeout=4",
			"-o",
			"ServerAliveInterval=15",
			"-o",
			"ServerAliveCountMax=3",
			"-N",
			"-o",
			"ExitOnForwardFailure=yes",
			"-o",
			"ControlMaster=no",
			"-o",
			"ControlPath=none",
			"-o",
			"PermitLocalCommand=yes",
			"-o",
			"LocalCommand=echo pancode-forward-held",
			"-L",
			"127.0.0.1:40001:127.0.0.1:38211",
			"-p",
			"2222",
			"-i",
			"/home/me/.ssh/fleet",
			"-l",
			"ops",
			"node-a.lan",
		]);
		assert.throws(() => sshForwardArgs(host, 0, 38211), /Local forward port/);
		assert.throws(() => sshForwardArgs(host, 40001, 70000), /Remote PanCode port/);
	});

	test("the remote GUI command comes from the installed worker entry, else the pancode on the host's PATH", () => {
		const flags = "gui --foreground --port 0 --no-open --idle-exit 600000 --token-stdin";
		assert.equal(
			remoteGuiCommand(host.pancodeEntry),
			`"$HOME/.local/share/pancode/workers/abc/node_modules/.bin/pancode" ${flags}`,
		);
		assert.equal(remoteGuiCommand(undefined), `pancode ${flags}`);
		assert.equal(remoteGuiCommand("  "), `pancode ${flags}`);
		assert.equal(
			remoteGuiCommand("/opt/pancode/bin/pancode", 5000),
			"/opt/pancode/bin/pancode gui --foreground --port 0 --no-open --idle-exit 5000 --token-stdin",
		);
		assert.throws(() => remoteGuiCommand(null, 0), /positive/);
	});

	test("the ready line yields the port with or without a launch fragment and nothing else does", () => {
		assert.equal(parseReadyLine("[pancode:gui] http://127.0.0.1:38211/"), 38211);
		assert.equal(parseReadyLine("[pancode:gui] http://127.0.0.1:38211/#ticket=abc\n"), 38211);
		assert.equal(parseReadyLine("[pancode:gui] http://127.0.0.1:38211/sessions"), 38211);
		assert.equal(parseReadyLine("[pancode:gui] Background app ready at http://127.0.0.1:4343."), null);
		assert.equal(parseReadyLine("[pancode:gui] http://10.0.0.5:38211/"), null);
		assert.equal(parseReadyLine("[pancode:gui] http://127.0.0.1:0/"), null);
		assert.equal(parseReadyLine("PanCode runs while this terminal stays open."), null);
	});

	test("the version gate refuses a different package version or a different known build and names the install", () => {
		assert.deepEqual(versionGate("node-a", { pancode: "0.6.7", build: "b1" }, { pancode: "0.6.7", build: "b1" }), {
			ok: true,
		});
		assert.deepEqual(versionGate("node-a", { pancode: "0.6.7", build: null }, { pancode: "0.6.7", build: "b1" }), {
			ok: true,
		});
		assert.deepEqual(versionGate("node-a", { pancode: "0.6.7", build: "b1" }, { pancode: "0.6.7", build: null }), {
			ok: true,
		});
		const version = versionGate("node-a", { pancode: "0.6.7-dev", build: "b1" }, { pancode: "0.6.6", build: "b1" });
		assert.equal(version.ok, false);
		assert.match(version.ok ? "" : version.detail, /0\.6\.6 and this machine runs 0\.6\.7-dev/);
		assert.match(version.ok ? "" : version.detail, /pancode fleet hosts install node-a --yes$/);
		const build = versionGate("node-a", { pancode: "0.6.7-dev", build: "b1" }, { pancode: "0.6.7-dev", build: "b2" });
		assert.equal(build.ok, false);
		assert.match(build.ok ? "" : build.detail, /different build of PanCode 0\.6\.7-dev \(b2, this machine runs b1\)/);
		assert.match(build.ok ? "" : build.detail, /pancode fleet hosts install node-a --yes$/);
	});

	test("reconnects back off from one second, double, and stop after the fifth failure", () => {
		assert.deepEqual([1, 2, 3, 4, 5, 6, 0].map(reconnectDelayMs), [1000, 2000, 4000, 8000, 16000, null, null]);
	});
});
