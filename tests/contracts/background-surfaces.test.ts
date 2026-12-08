// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { doesNotMatch, match, ok, strictEqual } from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { OutputStyle } from "../../src/core/defaults.js";
import { setPresentationTier } from "../../src/core/presentation-tier.js";
import { spendSumsOf, unobservedRunUsageFacts } from "../../src/core/telemetry/pricing.js";
import { pancodeStateDir } from "../../src/core/xdg.js";
import { createRunFoldCache, successorRunFromLedger } from "../../src/domains/dispatch/index.js";
import type { ProvidersContract } from "../../src/domains/providers/index.js";
import type { TelemetryContract } from "../../src/domains/telemetry/index.js";
import { createWorkerProgressFold } from "../../src/domains/telemetry/worker-progress.js";
import type { Component, TUI } from "../../src/engine/tui.js";
import { stripTerminalSequences, visibleWidth } from "../../src/engine/tui.js";
import type { AgentMessage } from "../../src/engine/types.js";
import { createDispatchBoardView, dispatchBoardHintEntries } from "../../src/interactive/dispatch-board.js";
import { createDispatchTakeoverController } from "../../src/interactive/dispatch-feed-stream.js";
import { renderFleetPlanCard } from "../../src/interactive/dispatch-plan-card.js";
import type { DispatchBoardRow } from "../../src/interactive/dispatch-row-model.js";
import { runTable } from "../../src/interactive/dispatch-run-table.js";
import { dockTop } from "../../src/interactive/dock.js";
import type { FleetPlanRunView } from "../../src/interactive/fleet-plan-runs.js";
import { classifySettledFailures, createFleetBand } from "../../src/interactive/footer/fleet-band.js";
import { createHarnessFactsSource } from "../../src/interactive/harness-facts.js";
import { healthLines } from "../../src/interactive/health-overlay.js";
import { renderDoctorReport } from "../../src/interactive/renderers/doctor-report.js";
import { renderWorkerEntryLines } from "../../src/interactive/renderers/worker-entry.js";
import { reduceStatus } from "../../src/interactive/status/state-machine.js";
import { GLYPH, pancodeTheme } from "../../src/interactive/theme/index.js";
import { transcriptDetail } from "../../src/interactive/transcript-detail.js";
import { openUsageOverlay } from "../../src/interactive/usage-overlay.js";
import { type AgentStatus, INITIAL_STATUS } from "../../src/session-control/status-types.js";
import { footerState } from "../harness/footer-fixture.js";
import { isolatePancodeEnv } from "../harness/scratch-env.js";
import { telemetryCall, telemetryViewOf } from "../harness/telemetry-view.js";

const plain = (lines: readonly string[]) => lines.map(stripTerminalSequences).join("\n");
const fits = (lines: readonly string[], width: number) => {
	for (const line of lines) ok(visibleWidth(line) <= width, `${width}: ${stripTerminalSequences(line)}`);
};

test("fleet band follows live tiers, folds at compact, prioritizes approval waits, and holds unacknowledged failures", () => {
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	let rows: DispatchBoardRow[] = [
		{
			...fixture,
			agentAudience: "base",
			taskSummary: "Inspect the parser",
		},
	];
	let settled: DispatchBoardRow[] = [];
	let boardOpen = false;
	let status: AgentStatus = INITIAL_STATUS;
	const facts = createHarnessFactsSource({
		providers: {} as ProvidersContract,
		getAgentStatus: () => status,
		getLiveDispatchRows: () => rows,
		getSettledWorkerRows: () => settled,
	});
	const band = createFleetBand({
		facts,
		isFleetBoardOpen: () => boardOpen,
		getTerminalRows: () => 40,
	});
	const at = (tier: OutputStyle, width: number) => {
		setPresentationTier(tier);
		facts.bump();
		return band.render(width);
	};
	try {
		for (const width of [40, 80, 120, 200]) {
			const compact = at("compact", width);
			strictEqual(compact.length, 0);
			const standard = at("standard", width);
			const detailed = at("detailed", width);
			match(plain(standard), /^Fleet /);
			match(plain(detailed), /^Fleet /);
			for (const lines of [compact, standard, detailed]) fits(lines, width);
		}
		const first = rows[0];
		ok(first);
		const waiting: DispatchBoardRow = {
			...first,
			runId: "approval",
			agentId: "waiting-worker",
			progress: {
				...createWorkerProgressFold().snapshot(),
				awaitingApproval: true,
				phase: "tool",
				tailText: "",
				recentActions: [],
				currentAction: null,
			},
		};
		rows = [first, waiting];
		// The wait on the operator leads the counts and the run rows.
		match(plain(at("standard", 120)).split("\n")[1] ?? "", /waiting-.*‖ .*approval/);
		ok(waiting.progress);
		match(
			plain(
				renderWorkerEntryLines(
					{
						runId: "approval",
						assignmentId: "approval",
						origin: "user",
						agentId: "waiting-worker",
						runtime: { kind: "pancode" },
						text: "",
						droppedLines: 0,
						pending: true,
						tools: [],
						attempts: [],
						progress: waiting.progress,
					},
					120,
					{ detail: transcriptDetail("compact") },
				),
			),
			/waiting-worker.*approval/,
		);
		// Compact tier does not even read telemetry from worker rows.
		Object.defineProperty(waiting, "usage", {
			get() {
				throw new Error("compact read full telemetry");
			},
		});
		strictEqual(at("compact", 120).length, 0);
		// A failed run is no longer live, yet the band keeps it until review or a clean parent finish.
		const failed: DispatchBoardRow = {
			...first,
			runId: "refused",
			agentId: "pusher",
			status: "failed",
			outcomeDetail: "git push --force refused",
			settledAtMs: 1_000,
		};
		const done: DispatchBoardRow = { ...first, runId: "clean", agentId: "finisher", status: "completed" };
		const stopped: DispatchBoardRow = { ...first, runId: "stopped", agentId: "stopper", status: "aborted" };
		rows = [first, { ...first, runId: "approval", agentId: "waiting-worker", progress: waiting.progress }];
		settled = [first, failed, done, stopped];
		for (const tier of ["standard", "detailed"] as const) {
			const lines = plain(at(tier, 120)).split("\n");
			match(lines[0] ?? "", /^Fleet ─+ ✗ 1 failed · ‖ 1 waiting · ● 1 running · Alt\+W detail ─$/);
			match(lines[1] ?? "", /waiting-/);
			// Live workers keep the listed rows ahead of a settled failure (fleet finding 14).
			match(lines[2] ?? "", /scout/);
			match(lines[3] ?? "", /pusher/);
			doesNotMatch(lines.join("\n"), /finisher|stopper/);
		}
		const finish = (...messages: AgentMessage[]) => {
			status = reduceStatus(
				{ ...INITIAL_STATUS, phase: "preparing", since: 500 },
				{ type: "agent_end", messages },
				{ now: 2_500, localRuntime: false },
			);
			return status.summary?.stopReason;
		};
		const toolUse = {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", id: "read-1", name: "read", arguments: {} }],
		} as AgentMessage;
		const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Fixed." }] } as AgentMessage;
		rows = [];
		for (const [last, reason] of [
			[toolUse, "toolUse"],
			[{ ...answer, content: [] }, "no_answer"],
			[{ ...answer, stopReason: "error" }, "error"],
			[{ ...answer, stopReason: "length" }, "length"],
			[{ ...answer, stopReason: "aborted" }, "aborted"],
			[{ ...answer, stopReason: "aborted", pancodeAbortReason: "repetition" }, "generation_guard"],
		] as const) {
			strictEqual(finish(toolUse, last as AgentMessage), reason);
			match(plain(at("standard", 120)), /pusher/);
		}
		strictEqual(finish(toolUse, answer), "stop");
		match(plain(at("standard", 120)), /^1 earlier failure · Alt\+W$/);
		ok(band.isVisible());

		const later = { ...failed, runId: "later", agentId: "later-pusher", settledAtMs: 3_000 };
		const board = createDispatchBoardView(
			() => settled,
			() => undefined,
			{ failureReview: band },
		);
		boardOpen = true;
		strictEqual(plain(at("standard", 120)), "");
		match(plain(board.render(120)), /1 unread failure\b/);
		settled = [later, failed, done, stopped];
		strictEqual(plain(at("standard", 120)), "");
		board.setBodyRows(2);
		board.toggleDetail(); // At this height the selected row cannot be reviewed.
		match(plain(board.render(120)), /2 unread failures/);
		board.setBodyRows(16);
		match(plain(board.render(120)), /2 unread failures/);
		boardOpen = false;
		match(plain(at("standard", 120)).split("\n")[1] ?? "", /later-p.*✗/);
		boardOpen = true;
		ok(board.selectRun("refused"));
		board.setBodyRows(3);
		board.render(120);
		board.toggleDetail();
		board.render(120);
		strictEqual(band.unreadFailureCount(), 2, "Enter displayed no detail in the three-row board");
		board.setBodyRows(16);
		board.setDisplayedBodyRows(3);
		board.render(120);
		strictEqual(band.unreadFailureCount(), 2, "detail is still below the visible canvas");
		board.setDisplayedBodyRows(16);
		board.render(120);
		match(plain(board.render(120)), /1 unread failure\b/);
		boardOpen = false;
		match(plain(at("standard", 120)), /later-p.*✗/);
		boardOpen = true;
		board.setDisplayedBodyRows(4);
		board.selectPrevious();
		strictEqual(board.selectedRow()?.runId, "later");
		board.render(120);
		strictEqual(band.unreadFailureCount(), 1, "moving the cursor did not reveal the next detail");
		ok(board.selectRun("later", { expandDetail: true }));
		strictEqual(band.unreadFailureCount(), 1, "sidebar selection precedes layout");
		board.setDisplayedBodyRows(16);
		board.render(120);
		doesNotMatch(plain(board.render(120)), /unread failure/);
		boardOpen = false;
		strictEqual(plain(at("standard", 120)), "");
		strictEqual(band.isVisible(), false);

		settled = ["alpha", "bravo", "charlie"].map((label) => ({
			...failed,
			runId: label,
			council: { group: "review", label, round: 1 },
		}));
		facts.bump();
		board.resetSelection();
		board.setBodyRows(12);
		board.setDisplayedBodyRows(7);
		ok(board.selectRun("charlie", { expandDetail: true }));
		board.render(60);
		const clipped = plain(board.render(60).slice(0, 7));
		match(clipped, /alpha/);
		doesNotMatch(clipped, /charlie/);
		strictEqual(band.unreadFailureCount(), 3, "another council member's detail is not a review");
		board.setDisplayedBodyRows(12);
		match(plain(board.render(60)), /charlie/);
		strictEqual(band.unreadFailureCount(), 2);
	} finally {
		setPresentationTier("standard");
	}
});

test("r on the Agents board marks every listed failure read, and the rail offers it only while one is unread", () => {
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	const settled: DispatchBoardRow[] = ["one", "two"].map((runId) => ({ ...fixture, runId, status: "failed" }));
	let reads = 0;
	const facts = createHarnessFactsSource({
		providers: {} as ProvidersContract,
		getSettledWorkerRows: () => {
			reads += 1;
			return settled;
		},
	});
	const band = createFleetBand({ facts, getTerminalRows: () => 40, now: () => 0 });
	const board = createDispatchBoardView(
		() => settled,
		() => undefined,
		{ failureReview: band },
	);
	board.setBodyRows(16);
	match(plain(board.render(120)), /2 unread failures/);
	band.render(120);
	const read = reads;
	board.render(120);
	band.isVisible();
	band.render(120);
	strictEqual(reads, read, "memo-hit frames of the board and the band project no rows");
	ok(dispatchBoardHintEntries(board).some((entry) => entry.key === "r"));
	board.markFailuresRead();
	strictEqual(band.unreadFailureCount(), 0);
	doesNotMatch(plain(board.render(120)), /unread failure/);
	ok(!dispatchBoardHintEntries(board).some((entry) => entry.key === "r"));
});

test("classifySettledFailures drops superseded and parent-turn-recovered failures while keeping unresolved ones", () => {
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	const failed: DispatchBoardRow = { ...fixture, status: "failed", outcomeDetail: "tool error" };

	// Matching per-work-item identity (assignmentId + step) with strictly greater attempt recovers.
	const recoveredByRetry = classifySettledFailures(
		[],
		[
			{
				...failed,
				runId: "f-old",
				assignmentId: "asgn-1",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "s1" },
				attempt: 0,
				settledAtMs: 1_000,
			},
			{
				...fixture,
				runId: "f-ok",
				assignmentId: "asgn-1",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "s1" },
				attempt: 1,
				status: "completed",
				settledAtMs: 2_000,
			},
		],
		null,
	);
	strictEqual(recoveredByRetry.unresolved.length, 0);
	strictEqual(recoveredByRetry.recoveredCount, 1);

	// Explicit plain single dispatch with bare assignmentId + strictly greater attempt recovers.
	const recoveredSingle = classifySettledFailures(
		[],
		[
			{ ...failed, runId: "s-old", assignmentId: "single-1", assignmentScope: "single", attempt: 0, settledAtMs: 1_000 },
			{
				...fixture,
				runId: "s-ok",
				assignmentId: "single-1",
				assignmentScope: "single",
				attempt: 1,
				status: "completed",
				settledAtMs: 2_000,
			},
		],
		null,
	);
	strictEqual(recoveredSingle.unresolved.length, 0);
	strictEqual(recoveredSingle.recoveredCount, 1);

	// Bare fleet root (no member/step) must STAY RED even with a strictly greater attempt.
	const bareFleetRoot = classifySettledFailures(
		[],
		[
			{
				...failed,
				runId: "f-compile",
				assignmentId: "fleet-root",
				assignmentScope: "fleet",
				attempt: 0,
				taskSummary: "compile sources",
				settledAtMs: 1_000,
			},
			{
				...fixture,
				runId: "ok-docs",
				assignmentId: "fleet-root",
				assignmentScope: "fleet",
				attempt: 1,
				taskSummary: "publish docs",
				status: "completed",
				settledAtMs: 2_000,
			},
		],
		null,
	);
	strictEqual(bareFleetRoot.unresolved.length, 1);
	strictEqual(bareFleetRoot.recoveredCount, 0);

	// Unclassified bare root (no assignmentScope, no member/step) also stays red even with a greater attempt.
	const unclassifiedBareRoot = classifySettledFailures(
		[],
		[
			{
				...failed,
				runId: "f-bare0",
				assignmentId: "fleet-root",
				attempt: 0,
				taskSummary: "compile sources",
				settledAtMs: 1_000,
			},
			{
				...fixture,
				runId: "ok-bare1",
				assignmentId: "fleet-root",
				attempt: 1,
				taskSummary: "publish docs",
				status: "completed",
				settledAtMs: 2_000,
			},
		],
		null,
	);
	strictEqual(unclassifiedBareRoot.unresolved.length, 1);
	strictEqual(unclassifiedBareRoot.recoveredCount, 0);

	// Same fleet assignmentId + SAME attempt must NOT recover (peer settling later).
	const sameAttemptPeer = classifySettledFailures(
		[],
		[
			{ ...failed, runId: "f-peer1", assignmentId: "fleet-root", attempt: 0, settledAtMs: 1_000 },
			{ ...fixture, runId: "ok-peer2", assignmentId: "fleet-root", attempt: 0, status: "completed", settledAtMs: 2_000 },
		],
		null,
	);
	strictEqual(sameAttemptPeer.unresolved.length, 1);
	strictEqual(sameAttemptPeer.recoveredCount, 0);

	// Different fleet steps sharing fleet root must NOT recover each other even with higher attempt.
	const differentFleetStep = classifySettledFailures(
		[],
		[
			{
				...failed,
				runId: "f-s1",
				assignmentId: "fleet-root",
				phase: { wave: 0, stepId: "s1" },
				attempt: 0,
				settledAtMs: 1_000,
			},
			{
				...fixture,
				runId: "ok-s2",
				assignmentId: "fleet-root",
				phase: { wave: 0, stepId: "s2" },
				attempt: 1,
				status: "completed",
				settledAtMs: 2_000,
			},
		],
		null,
	);
	strictEqual(differentFleetStep.unresolved.length, 1);
	strictEqual(differentFleetStep.recoveredCount, 0);

	// Unrelated later success on the same agentId must NOT clear the failure.
	const unrelatedSuccess = classifySettledFailures(
		[],
		[
			{
				...failed,
				runId: "f-export",
				agentId: "coder",
				assignmentId: "asgn-export",
				attempt: 0,
				taskSummary: "repair export",
				settledAtMs: 1_000,
			},
			{
				...fixture,
				runId: "ok-glossary",
				agentId: "coder",
				assignmentId: "asgn-glossary",
				attempt: 0,
				taskSummary: "update glossary",
				status: "completed",
				settledAtMs: 2_000,
			},
		],
		null,
	);
	strictEqual(unrelatedSuccess.unresolved.length, 1);
	strictEqual(unrelatedSuccess.recoveredCount, 0);

	// Missing assignmentId with matching taskSummary alone must NOT recover (task summary never proves retry).
	const summaryOnly = classifySettledFailures(
		[],
		[
			{ ...failed, runId: "f-noid", taskSummary: "repair export", settledAtMs: 1_000 },
			{ ...fixture, runId: "ok-noid", taskSummary: "repair export", status: "completed", settledAtMs: 2_000 },
		],
		null,
	);
	strictEqual(summaryOnly.unresolved.length, 1);
	strictEqual(summaryOnly.recoveredCount, 0);

	// Earlier success on the same assignment must NOT clear a later failure.
	const earlierSuccess = classifySettledFailures(
		[],
		[
			{ ...fixture, runId: "ok-early", assignmentId: "asgn-e", attempt: 0, status: "completed", settledAtMs: 1_000 },
			{ ...failed, runId: "f-late", assignmentId: "asgn-e", attempt: 1, settledAtMs: 2_000 },
		],
		null,
	);
	strictEqual(earlierSuccess.unresolved.length, 1);
	strictEqual(earlierSuccess.recoveredCount, 0);

	const recoveredByTurn = classifySettledFailures([], [{ ...failed, runId: "f-turn", settledAtMs: 1_000 }], 2_500);
	strictEqual(recoveredByTurn.unresolved.length, 0);
	strictEqual(recoveredByTurn.recoveredCount, 1);

	const stillUnresolved = classifySettledFailures([], [{ ...failed, runId: "f-live", settledAtMs: 3_000 }], 2_500);
	strictEqual(stillUnresolved.unresolved.length, 1);
	strictEqual(stillUnresolved.recoveredCount, 0);
});

test("fleet run table mutes a failed row's status and detail only for a later successful retry of the same work item", () => {
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	const theme = pancodeTheme();
	const detail = "provider rate limit";
	const mutedStatus = theme.fg("annotation", `${GLYPH.error} failed`);
	const redStatus = `${theme.fg("error", GLYPH.error)} ${theme.fg("error", "failed")}`;
	const mutedDetail = theme.fg("annotation", detail);
	const redDetail = theme.fg("error", detail);
	ok(mutedStatus !== redStatus, "muted and unresolved status tokens must be distinguishable");
	ok(mutedDetail !== redDetail, "muted and unresolved detail tokens must be distinguishable");

	const renderFailedRow = (rows: ReadonlyArray<DispatchBoardRow>): string => {
		const table = runTable(
			rows.map((row) => ({ kind: "run" as const, row })),
			120,
			{ now: 5_000 },
		);
		const rendered = table.rows[0];
		ok(rendered !== undefined);
		match(stripTerminalSequences(rendered), /\bfailed\b/u);
		match(stripTerminalSequences(rendered), /provider rate limit/u);
		return rendered;
	};
	const failedBase: DispatchBoardRow = {
		...fixture,
		runId: "f-0",
		status: "failed",
		outcomeDetail: detail,
		settledAtMs: 1_000,
	};
	const succeededBase: DispatchBoardRow = {
		...fixture,
		runId: "ok-1",
		status: "completed",
		settledAtMs: 2_000,
	};

	const expectMuted = (rows: ReadonlyArray<DispatchBoardRow>, label: string) => {
		const row = renderFailedRow(rows);
		ok(row.includes(mutedStatus), `${label}: expected muted status\n${JSON.stringify(row)}`);
		ok(!row.includes(redStatus), `${label}: unexpected red status\n${JSON.stringify(row)}`);
		ok(row.includes(mutedDetail), `${label}: expected muted detail\n${JSON.stringify(row)}`);
		ok(!row.includes(redDetail), `${label}: unexpected red detail\n${JSON.stringify(row)}`);
	};
	const expectRed = (rows: ReadonlyArray<DispatchBoardRow>, label: string) => {
		const row = renderFailedRow(rows);
		ok(row.includes(redStatus), `${label}: expected red status\n${JSON.stringify(row)}`);
		ok(!row.includes(mutedStatus), `${label}: unexpected muted status\n${JSON.stringify(row)}`);
		ok(row.includes(redDetail), `${label}: expected red detail\n${JSON.stringify(row)}`);
		ok(!row.includes(mutedDetail), `${label}: unexpected muted detail\n${JSON.stringify(row)}`);
	};

	// Later successful retry of the same single work item mutes both status and detail.
	expectMuted(
		[
			{ ...failedBase, assignmentId: "asgn-single", assignmentScope: "single", attempt: 0 },
			{ ...succeededBase, assignmentId: "asgn-single", assignmentScope: "single", attempt: 1 },
		],
		"single-item later successful retry",
	);

	// Later successful retry of the same fleet step mutes both status and detail.
	expectMuted(
		[
			{
				...failedBase,
				assignmentId: "asgn-fleet",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "compile" },
				attempt: 0,
			},
			{
				...succeededBase,
				assignmentId: "asgn-fleet",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "compile" },
				attempt: 1,
			},
		],
		"fleet same-step later successful retry",
	);

	// In-flight retry does not mute /fleet until it actually succeeds.
	expectRed(
		[
			{ ...failedBase, assignmentId: "asgn-live", assignmentScope: "single", attempt: 0 },
			{ ...succeededBase, assignmentId: "asgn-live", assignmentScope: "single", attempt: 1, status: "running" },
		],
		"in-flight retry",
	);

	// Missing assignmentScope stays red even with matching assignmentId and higher attempt.
	expectRed(
		[
			{ ...failedBase, assignmentId: "asgn-noscope", attempt: 0 },
			{ ...succeededBase, assignmentId: "asgn-noscope", attempt: 1 },
		],
		"missing assignmentScope",
	);

	// Equal attempt stays red.
	expectRed(
		[
			{
				...failedBase,
				assignmentId: "asgn-eq",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "compile" },
				attempt: 0,
			},
			{
				...succeededBase,
				assignmentId: "asgn-eq",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "compile" },
				attempt: 0,
			},
		],
		"equal attempt",
	);

	// Different fleet step stays red even with a higher attempt.
	expectRed(
		[
			{
				...failedBase,
				assignmentId: "asgn-step",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "compile" },
				attempt: 0,
			},
			{
				...succeededBase,
				assignmentId: "asgn-step",
				assignmentScope: "fleet",
				phase: { wave: 0, stepId: "publish" },
				attempt: 1,
			},
		],
		"different step",
	);

	// A clean parent stop alone (no retry) quiets the footer but leaves the /fleet table red.
	strictEqual(classifySettledFailures([], [failedBase], 2_500).unresolved.length, 0);
	expectRed([failedBase], "clean parent stop alone");
});

test("a run waiting for the verification slot says so on its worker card and Fleet Runs row until its checks start", () => {
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	const fold = createWorkerProgressFold();
	fold.observe({ type: "agent_start" });
	fold.observe({ type: "agent_end" });
	ok(fold.observe({ type: "host_verification", message: "waiting for a verification slot" }));
	let row: DispatchBoardRow = { ...fixture, status: "running", agentId: "checker", progress: fold.snapshot() };
	const board = createDispatchBoardView(
		() => [row],
		() => undefined,
	);
	board.setBodyRows(30);
	const card = () =>
		plain(
			renderWorkerEntryLines(
				{
					runId: row.runId,
					assignmentId: row.runId,
					origin: "user",
					agentId: "checker",
					runtime: { kind: "pancode" },
					text: "",
					droppedLines: 0,
					pending: true,
					tools: [],
					attempts: [],
					...(row.progress ? { progress: row.progress } : {}),
				},
				120,
				{ detail: transcriptDetail("standard") },
			),
		);
	match(plain(board.render(120)), /waiting for a verification slot/);
	match(card(), /waiting for a verification slot/);
	ok(fold.observe({ type: "host_verification", message: "running host checks" }));
	row = { ...row, progress: fold.snapshot() };
	board.invalidate();
	for (const surface of [plain(board.render(120)), card()]) {
		doesNotMatch(surface, /waiting for a verification slot/);
		match(surface, /running host checks/);
	}
	fold.settle("done", true);
	doesNotMatch(JSON.stringify(fold.snapshot()), /verification|host checks/);
});

test("fleet board tier changes invalidate cached rows and explicit detail overrides compact mode", () => {
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	const row = { ...fixture, agentAudience: "base" as const, taskSummary: "Investigate the parser" };
	const board = createDispatchBoardView(
		() => [row],
		() => undefined,
	);
	board.setBodyRows(30);
	setPresentationTier("compact");
	try {
		const compact = plain(board.render(120));
		doesNotMatch(compact, /route\s|tokens\s/);
		// The route and token facts of the selected run are detailed's (boardFacts).
		setPresentationTier("detailed");
		match(plain(board.render(120)), /route\s/);
		setPresentationTier("compact");
		strictEqual(plain(board.render(120)), compact);
		board.toggleDetail();
		match(plain(board.render(120)), /route\s/);
		strictEqual(board.detailExpanded(), true);
	} finally {
		setPresentationTier("standard");
	}
});

test("settled plans fold routine steps but keep the failed step and a route to detail", () => {
	const plan: FleetPlanRunView = {
		rootId: "plan-1",
		name: "release",
		startedAtMs: 0,
		finishedAtMs: 1000,
		state: "failed",
		requiredStepCount: 20,
		succeededStepCount: 19,
		costText: null,
		steps: Array.from({ length: 20 }, (_, i) => ({
			stepId: `step-${i}`,
			kind: "code",
			label: `check ${i}`,
			state: i === 18 ? "failed" : "passed",
		})),
	};
	const compact = renderFleetPlanCard(plan, 80, "compact");
	const standard = renderFleetPlanCard(plan, 80, "standard");
	match(plain(compact), /20 more steps.*\/fleet/);
	match(plain(standard), /step-18/);
	ok(standard.length < 10);
	fits(standard, 80);
	const fixture = footerState().dispatchRows[0];
	ok(fixture);
	const board = createDispatchBoardView(
		() => [{ ...fixture, plan }],
		() => undefined,
	);
	board.setBodyRows(12);
	board.toggleDetail();
	const first = plain(board.render(80));
	for (let index = 0; index < 15; index++) {
		board.scrollDetail(1);
		fits(board.render(80), 80);
	}
	const end = plain(board.render(80));
	match(end, /step-19/);
	board.scrollDetail(-1);
	ok(plain(board.render(80)) !== end, "one page back works after repeated paging beyond the end");
	for (let index = 0; index < 15; index++) {
		board.scrollDetail(-1);
		board.render(80);
	}
	strictEqual(plain(board.render(80)), first);
});

test("doctor folds routine diagnostics by tier without dropping errors or remediation", () => {
	const findings = [
		{ ok: true, name: "healthy", detail: "routine installation path" },
		{ ok: false, name: "broken", detail: "Repair this component before continuing." },
		{ ok: true, level: "warn" as const, name: "optional", detail: "Install the missing tool." },
	];
	for (const width of [8, 24, 80, 120, 200]) {
		for (const style of ["compact", "standard", "detailed"] as const) {
			const lines = renderDoctorReport(findings, width, style);
			fits(lines, width);
			const text = plain(lines)
				.replace(/^ {2}[│|] /gmu, "")
				.replace(/\s/g, "");
			ok(text.includes("Repairthiscomponentbeforecontinuing."));
			ok(text.includes("Installthemissingtool."));
			strictEqual(text.includes("routineinstallationpath"), style === "detailed");
			strictEqual(text.includes("healthy"), style !== "compact");
			strictEqual(text.match(/routinechecks?folded/g)?.length ?? 0, style === "detailed" ? 0 : 1);
			strictEqual(text.match(/healthy/g)?.length ?? 0, style === "compact" ? 0 : 1);
		}
	}
	const healthy = findings.slice(0, 1);
	match(plain(renderDoctorReport(healthy, 80, "standard")), /OK\s+healthy/);
	match(plain(renderDoctorReport(healthy, 80, "compact")), /1 routine check folded/);
});

test("usage suppresses the empty graph outside Detailed and adapts without reopening", () => {
	let style: OutputStyle = "compact";
	const tui = {
		terminal: { rows: 40, setTitle() {} },
		requestRender() {},
		showOverlay: () => ({ hide() {} }),
	} as unknown as TUI;
	const telemetry = { subscribe: () => () => {} } as unknown as TelemetryContract;
	// /usage reads the tier from the policy table, so each step sets it there.
	setPresentationTier(style);
	const handle = openUsageOverlay(tui, telemetry);
	try {
		const frame = dockTop(tui)?.frame as unknown as Component;
		for (const width of [24, 80, 120, 200]) {
			style = "compact";
			setPresentationTier(style);
			doesNotMatch(plain(frame.render(width)), /182 days|Less.*More/);
			style = "standard";
			setPresentationTier(style);
			doesNotMatch(plain(frame.render(width)), /182 days|Less.*More/);
			style = "detailed";
			setPresentationTier(style);
			const detailed = frame.render(width);
			fits(detailed, width);
			if (width >= 80) match(plain(detailed), /182 days/);
		}
	} finally {
		handle.hide();
		setPresentationTier("standard");
	}
});

test("minimal health folds routine connections but retains failures and recovery information", () => {
	const transport = telemetryViewOf("health", telemetryCall("health")).session().transport;
	ok(transport);
	transport.pinReason = null;
	transport.recovery = null;
	for (const quantity of [transport.websocketFailures, transport.sseFallbacks]) {
		quantity.fact = { kind: "measured", value: 0, source: "provider" };
		quantity.display = "0";
	}
	const data = { health: null, sessionId: "health", transport, quota: null, breakers: [], systemOne: null };
	doesNotMatch(plain(healthLines(data, 80, "compact")), /Connection to the model/);
	transport.pinReason = "auth_rejection";
	for (const width of [24, 80, 120, 200]) {
		for (const style of ["compact", "standard", "detailed"] as const) {
			const rows = healthLines(data, width, style);
			fits(rows, width);
			ok(plain(rows).replace(/\s/g, "").includes("WebSocketsign-inwasrejected"));
		}
	}
	transport.pinReason = null;
	transport.websocketFailures.fact = { kind: "measured", value: 2, source: "provider" };
	transport.websocketFailures.display = "2";
	match(plain(healthLines(data, 80, "compact")), /WebSocket failures\s+2/);
});

test("feed fold cache advances incrementally on a growing feed.jsonl and takeover follows only lineage successors", async () => {
	const env = await isolatePancodeEnv("pancode-feed-fold-");
	try {
		const stateDir = pancodeStateDir();
		const runDir = join(stateDir, "runs", "r1");
		const feedFile = join(runDir, "feed.jsonl");
		const cache = createRunFoldCache(stateDir);

		// Absent feed reports present=false.
		strictEqual(cache.fold("r1").present, false);
		strictEqual(cache.peek("r1").present, false);

		// First write: open + pending tool call + first prose chunk.
		mkdirSync(runDir, { recursive: true });
		const t0 = "2026-12-08T05:00:00.000Z";
		const t1 = "2026-12-08T05:00:01.000Z";
		const t2 = "2026-12-08T05:00:02.000Z";
		writeFileSync(
			feedFile,
			`${[
				JSON.stringify({ v: 1, seq: 1, at: t0, kind: "open", runId: "r1", agentId: "coder" }),
				JSON.stringify({
					v: 1,
					seq: 2,
					at: t0,
					kind: "event",
					type: "pancode_tool_start",
					callId: "c1",
					tool: "read",
					verb: "reading",
					detail: "src/a.ts",
				}),
				JSON.stringify({ v: 1, seq: 3, at: t1, kind: "event", type: "text", detail: "Inspecting " }),
			].join("\n")}\n`,
			"utf8",
		);
		const first = cache.fold("r1");
		strictEqual(first.present, true);
		strictEqual(first.rows.length, 2);
		strictEqual(first.rows[0]?.kind, "tool");
		strictEqual(first.rows[0]?.pending, true);
		strictEqual(first.rows[1]?.kind, "text");
		strictEqual(first.rows[1]?.text, "Inspecting ");

		// Second append: finish the pending tool, add prose, and close with terminal.
		appendFileSync(
			feedFile,
			`${[
				JSON.stringify({
					v: 1,
					seq: 4,
					at: t1,
					kind: "event",
					type: "pancode_tool_finish",
					callId: "c1",
					tool: "read",
					verb: "reading",
					detail: "src/a.ts",
					outcome: "ok",
					durationMs: 42,
				}),
				JSON.stringify({ v: 1, seq: 5, at: t2, kind: "event", type: "text", detail: "Done." }),
				JSON.stringify({ v: 1, seq: 6, at: t2, kind: "terminal", outcome: "failed", detail: "retry needed" }),
			].join("\n")}\n`,
			"utf8",
		);
		// peek() returns the prior in-memory fold without touching disk.
		strictEqual(cache.peek("r1").rows.length, 2);
		strictEqual(cache.peek("r1").phase, "writing");

		const second = cache.fold("r1");
		strictEqual(second.rows.length, 3);
		strictEqual(second.rows[0]?.pending, false);
		strictEqual(second.rows[0]?.outcome, "ok");
		strictEqual(second.rows[0]?.durationMs, 42);
		strictEqual(second.rows[2]?.kind, "text");
		strictEqual(second.rows[2]?.text, "Done.");
		strictEqual(second.phase, "settled");
		strictEqual(second.terminal?.outcome, "failed");

		// Lineage successor lookup: follows parentRunId retries and fleet rootRunId steps, ignores unrelated runs.
		const spend = unobservedRunUsageFacts();
		const spendSums = spendSumsOf(spend);
		const ledgerRow = (
			id: string,
			startedAt: string,
			endedAt: string | null,
			lineage: { rootRunId: string; parentRunId?: string },
		) => ({
			version: 1,
			id,
			agentId: "coder",
			executionRole: "builder",
			connectionId: "test",
			ledgerLocator: null,
			spend,
			spendSums,
			startedAt,
			endedAt,
			lineage,
		});
		const ledgerRuns = [
			ledgerRow("r-unrelated", t2, null, { rootRunId: "r-unrelated" }),
			ledgerRow("r2", t2, null, { parentRunId: "r1", rootRunId: "r1" }),
			ledgerRow("r1", t0, t1, { rootRunId: "r1" }),
			ledgerRow("r-step2", t2, null, { rootRunId: "fleet-1" }),
			ledgerRow("r-step1", t0, t1, { rootRunId: "fleet-1" }),
		];
		writeFileSync(join(stateDir, "runs.json"), `${JSON.stringify(ledgerRuns, null, 2)}\n`, "utf8");
		strictEqual(successorRunFromLedger("r1", stateDir), "r2");
		strictEqual(successorRunFromLedger("r-step1", stateDir), "r-step2");
		strictEqual(successorRunFromLedger("r-unrelated", stateDir), null);

		// Takeover controller opens on live r1, then follows r2 via lineage once r1 finishes.
		const baseRow = footerState().dispatchRows[0];
		ok(baseRow);
		const r1Live: DispatchBoardRow = { ...baseRow, runId: "r1", status: "running", assignmentId: "a1" };
		const r1Failed: DispatchBoardRow = { ...r1Live, status: "failed" };
		const r2Live: DispatchBoardRow = { ...baseRow, runId: "r2", status: "running", assignmentId: "a1" };
		const takeover = createDispatchTakeoverController({ stateDir });
		strictEqual(takeover.open(r1Live), true);
		strictEqual(takeover.snapshot()?.view.runId, "r1");
		strictEqual(takeover.snapshot()?.fold.rows.length, 3);
		const poll = takeover.poll([r1Failed, r2Live]);
		strictEqual(poll.changed, true);
		strictEqual(poll.followedRunId, "r2");
		strictEqual(takeover.snapshot()?.view.runId, "r2");
	} finally {
		env.restore();
	}
});
