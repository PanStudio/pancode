// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	type CallsReportDto,
	type CostReportDto,
	projectCalls,
	projectCostGroups,
	projectWhyStopped,
	type WhyStoppedDto,
} from "../client/telemetry/session-journal-model.js";

const q = (value: number, display: string, ref = "session:s1#calls") => ({
	fact: { kind: "measured" as const, value, source: "provider" as const },
	display,
	ref,
});

const emptyPricedBy = { provider: 1, "connection-rates": 0, catalog: 0, free: 0, none: 0 };

describe("session-journal-model", () => {
	it("projects why-stopped with failure causes, waits, cache impact, and autonomy halt", () => {
		const report: WhyStoppedDto = {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "why-stopped",
			sessionId: "s1",
			state: "turn-failed",
			lastTurn: {
				at: "2026-04-18T17:59:00.000Z",
				turnId: "t1",
				stopReason: "error",
				cause: "rate_limited",
				stage: "stream",
				retries: 2,
				callIds: ["call_1"],
				noAnswer: "empty",
			},
			lastCalls: [],
			workerStops: [{ runId: "run_7", cause: "rate_limited" }],
			causes: [
				{
					cause: "rate_limited",
					calls: q(2, "2", "session:s1#calls@cause=rate_limited"),
					lastAt: "2026-04-18T17:59:00.000Z",
				},
			],
			waits: [{ on: "budget", calls: q(1, "1"), waited: q(4200, "4.2s", "session:s1#admissionWait@wait=budget") }],
			cache: { rePrefilled: q(1200, "1.2k"), breakUsd: q(0.02, "$0.02") },
			roundTrips: { rounds: q(1, "1"), tax: q(500, "500") },
			spend: { tokens: q(4000, "4k", "session:s1#total"), usd: q(0.05, "$0.05", "session:s1#usd") },
			budget: [],
			quota: [],
			autonomy: {
				halt: { at: "2026-04-18T17:58:00.000Z", kind: "judge" },
				ended: null,
				openDecisions: 2,
				kinds: [],
			},
			findings: [],
		};

		const view = projectWhyStopped(report);
		assert.equal(view.tone, "fail");
		assert.equal(view.stateLabel, "Failed");
		assert.match(view.headline, /rate limited/);
		assert.match(view.headline, /2 retries/);
		assert.deepEqual(
			view.details.map((d) => d.label),
			[
				"Session tokens",
				"Session spend",
				"Cache re-prefilled",
				"Cache break cost",
				"Bookkeeping rounds",
				"Round-trip tax",
				"Wait (budget)",
				"Failure (rate limited)",
			],
		);
		assert.deepEqual(view.notes, ["Worker stops: run_7 (rate limited).", "Autonomy halted (judge) · 2 open decisions."]);
	});

	it("says why the last turn stopped in words, not the wire's stop reason", () => {
		const report = (stopReason: NonNullable<WhyStoppedDto["lastTurn"]>["stopReason"]): WhyStoppedDto => ({
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "why-stopped",
			sessionId: "s1",
			state: "turn-completed",
			lastTurn: {
				at: "2026-04-18T17:59:00.000Z",
				turnId: "t1",
				stopReason,
				cause: null,
				stage: null,
				retries: 0,
				callIds: [],
			},
			lastCalls: [],
			causes: [],
			waits: [],
			cache: { rePrefilled: q(0, "0"), breakUsd: q(0, "$0") },
			roundTrips: { rounds: q(0, "0"), tax: q(0, "0") },
			spend: { tokens: q(0, "0"), usd: q(0, "$0") },
			budget: [],
			quota: [],
			autonomy: { halt: null, ended: null, openDecisions: 0, kinds: [] },
			findings: [],
		});
		assert.deepEqual(
			(["stop", "toolUse", "length", "error", "aborted", "unknown"] as const).map(
				(reason) => projectWhyStopped(report(reason)).headline,
			),
			[
				"Last turn stopped: answer complete",
				"Last turn stopped: tool call requested",
				"Last turn stopped: output limit reached",
				"Last turn stopped: error",
				"Last turn stopped: canceled",
				"Last turn stopped: reason not recorded",
			],
		);
	});

	it("orders calls newest first with explainable token, cost, and timing fields", () => {
		const baseCall = (callId: string, startedAt: string, disposition: CallsReportDto["calls"][number]["disposition"]) =>
			({
				callId,
				attemptId: `att_00000000-0000-4000-8000-00000000000${callId.slice(-1)}`,
				attempt: 1,
				agent: { role: "main", id: "main" },
				owner: { sessionId: "s1" },
				startedAt,
				settledAt: startedAt,
				connection: {
					connectionId: "anthropic",
					runtimeId: "rt",
					api: "messages",
					requestedModel: "claude-sonnet",
					reportedModel: { fact: { kind: "measured", value: "claude-sonnet-4" }, display: "claude-sonnet-4" },
				},
				roundKind: "user",
				toolChoice: "auto",
				disposition,
				stop: disposition === "incomplete" ? { reason: "error", failure: "rate_limited" } : { reason: "toolUse" },
				usage: null,
				usd: q(0.01, "$0.01", "own:s1#usd"),
				pricedBy: "provider",
				stages: null,
				timing: {
					ttft: q(320, "320ms", "own:s1#ttft"),
					modelTime: q(1000, "1.0s"),
					settle: q(1200, "1.2s", "own:s1#settle"),
					admissionWait: q(0, "0ms"),
					harness: q(10, "10ms"),
					network: q(50, "50ms"),
					tool: q(0, "0ms"),
				},
				admission: null,
				transport: {
					kind: "http",
					continuation: { fact: { kind: "measured", value: null }, display: "none" },
					requestBytes: q(100, "100 B"),
					sessionPinnedToSse: { fact: { kind: "measured", value: false }, display: "no" },
					connectionReused: { fact: { kind: "measured", value: true }, display: "yes" },
					session: { fact: { kind: "measured", value: null }, display: "—" },
					websocketFailures: q(0, "0"),
					sseFallbacks: q(0, "0"),
					pinReason: null,
					recovery: null,
				},
				cache: {
					verdict: "hot",
					expectedColdReasons: [],
					firstDivergentSection: { fact: { kind: "measured", value: null }, display: "—" },
					rePrefilled: q(0, "0"),
					uncachedPrefill: q(0, "0"),
					breakUsd: q(0, "$0"),
				},
				quota: null,
				responseId: null,
				billing: null,
				economics: { status: "not-captured" },
			}) as unknown as CallsReportDto["calls"][number];

		const report: CallsReportDto = {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "calls",
			sessionId: "s1",
			runId: null,
			filter: {},
			calls: [
				baseCall("call_1", "2026-04-18T17:58:00.000Z", "settled"),
				baseCall("call_2", "2026-04-18T17:59:00.000Z", "incomplete"),
			],
			matched: 2,
		};

		const rows = projectCalls(report);
		assert.deepEqual(
			rows.map((r) => r.at),
			["2026-04-18T17:59:00.000Z", "2026-04-18T17:58:00.000Z"],
		);
		assert.equal(rows[0]?.tone, "fail");
		assert.equal(rows[1]?.tone, "success");
		assert.equal(rows[0]?.title, "main · anthropic / claude-sonnet-4");
		assert.equal(rows[1]?.details.find((d) => d.label === "Stop")?.value, "tool call requested");
	});

	it("projects cost breakdown rows with explainable calls, tokens, and USD", () => {
		const report = {
			v: 1,
			foldVersion: 1,
			generatedAt: "2026-04-18T18:00:00.000Z",
			kind: "cost",
			scope: { sessionId: "s1" },
			groupBy: "model",
			total: { calls: q(3, "3"), tokens: q(9000, "9k"), usd: q(0.12, "$0.12"), pricedBy: emptyPricedBy },
			groups: [
				{
					key: "claude-sonnet",
					calls: q(3, "3", "session:s1#calls@model=claude-sonnet"),
					tokens: q(9000, "9k", "session:s1#total@model=claude-sonnet"),
					usd: q(0.12, "$0.12", "session:s1#usd@model=claude-sonnet"),
					cacheShare: q(82, "82%", "session:s1#cacheShare@model=claude-sonnet"),
					pricedBy: emptyPricedBy,
					callShare: q(100, "100%"),
					audience: null,
				},
			],
			economy: { status: "unavailable" },
		} as unknown as CostReportDto;

		const rows = projectCostGroups(report);
		assert.equal(rows.length, 1);
		assert.equal(rows[0]?.label, "claude-sonnet");
		assert.equal(rows[0]?.usd.factRef, "session:s1#usd@model=claude-sonnet");
		assert.equal(rows[0]?.cacheShare?.value, "82%");
	});
});
