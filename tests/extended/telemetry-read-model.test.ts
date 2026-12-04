// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * P3 lie detectors over the read model (#434 §13.1): the golden P0 session journal builds every
 * session DTO, and every quantity in them must hold L1 (unknown never zero), L2 (never-sent carries nothing), L3 (a
 * partial sum is never a total), L5 (every number resolves through explain to the same fact) and L9 (absent is
 * neither unknown nor zero). Their structure must hold L4 (a cache verdict shows its tokens), L6 (unmeasured never
 * reads false), L7 (every amount priced by the shared policy), L8 (every hash R7-labelled) and L10 (every cause from
 * its closed vocabulary). The detectors live in tests/harness/telemetry-lies.ts so the GUI route tests run the same
 * ones over the DTOs they serve.
 */
import { deepStrictEqual, notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { economyLines } from "../../src/cli/telemetry-read.js";
import {
	CacheReportSchema,
	CallsReportSchema,
	CostReportSchema,
	type CostReportV1,
	SessionTelemetrySchema,
	TimelineSchema,
	WhyStoppedSchema,
} from "../../src/core/telemetry/dto.js";
import { factRef, parseFactRef } from "../../src/core/telemetry/dto-refs.js";
import type { CallEconomics, EconomyGroup } from "../../src/core/telemetry/economy.js";
import { callEconomicsOf } from "../../src/core/telemetry/economy.js";
import type { TelemetryRecord } from "../../src/core/telemetry/envelope.js";
import { makeTelemetryRecord } from "../../src/core/telemetry/envelope.js";
import type { JournalEventName, JournalPayload } from "../../src/core/telemetry/events.js";
import type { FactSum } from "../../src/core/telemetry/fact.js";
import { settingsFingerprintCommitment } from "../../src/core/telemetry/host-schemas.js";
import { telemetrySessionDirectory } from "../../src/core/telemetry/paths.js";
import type { PendingTelemetry } from "../../src/core/telemetry/producer.js";
import type { CallSettled } from "../../src/core/telemetry/schemas.js";
import { ToolNames } from "../../src/core/tool-names.js";
import { openCallJournal } from "../../src/domains/telemetry/call-journal.js";
import { foldEconomy } from "../../src/domains/telemetry/economy-fold.js";
import { continueSource, runningSelectionsForTesting } from "../../src/domains/telemetry/read-model/analysis.js";
import { explain, quantityOf, turnsSum } from "../../src/domains/telemetry/read-model.js";
import { cacheReport } from "../../src/domains/telemetry/read-model-cache.js";
import {
	costReport,
	economyReport,
	repoCostReport,
	runCostReport,
} from "../../src/domains/telemetry/read-model-cost.js";
import { callRecords, callsReport, sessionTelemetry } from "../../src/domains/telemetry/read-model-reports.js";
import type { RepoSource, SessionSource } from "../../src/domains/telemetry/read-model-sources.js";
import { repoOwner, withSettledCalls } from "../../src/domains/telemetry/read-model-sources.js";
import { timeline } from "../../src/domains/telemetry/read-model-timeline.js";
import { sessionOperatorMetrics, usageReport } from "../../src/domains/telemetry/read-model-usage.js";
import { whyStopped } from "../../src/domains/telemetry/read-model-why-stopped.js";
import { conformingAnonymous, shareEconomy } from "../../src/domains/telemetry/share-projection.js";
import { createLiveTelemetryModel } from "../../src/domains/telemetry/telemetry-live.js";
import { loadSessionTelemetrySource } from "../../src/domains/telemetry/telemetry-source.js";
import {
	absentRenderedOtherwise,
	costsOffPolicy,
	freeTextClassifiers,
	quantitiesOf,
	unknownRenderedAsTotal,
	unlabelledHashes,
	unmarkedEstimates,
	unmeasuredRenderedAsFalse,
	unparsableRefs,
	verdictsWithoutTokens,
} from "../harness/telemetry-lies.js";
import { goldenTelemetryRecords, type TelemetryCallOptions, telemetryCall } from "../harness/telemetry-view.js";

const mainContext = (sessionId: string) => ({ sessionId, agent: { role: "main" as const, id: sessionId } });

function journal(records: readonly TelemetryRecord[]): SessionSource["journal"] {
	return { present: true, records, modes: ["standard"], skipped: 0, damaged: 0 };
}

function sessionOf(
	sessionId: string,
	records: readonly TelemetryRecord[],
	options: Partial<Pick<SessionSource, "runs" | "parent" | "accountQuota">> = {},
): SessionSource {
	return { sessionId, journal: journal(records), runs: new Map(), parent: null, ...options };
}

const golden = goldenTelemetryRecords();
const source = sessionOf("golden-p0", golden);
const now = { now: new Date("2026-10-30T00:00:00.000Z") };
const dtos: Array<[string, TSchema, unknown]> = [
	["session", SessionTelemetrySchema, sessionTelemetry(source, now)],
	["calls", CallsReportSchema, callsReport(source, {}, now)],
	["cost by role", CostReportSchema, costReport(source, "role", now)],
	["cost by model", CostReportSchema, costReport(source, "model", now)],
	["cost by turn", CostReportSchema, costReport(source, "turn", now)],
	["cache", CacheReportSchema, cacheReport(source, now)],
	["timeline", TimelineSchema, timeline(source, null, now)],
	["why-stopped", WhyStoppedSchema, whyStopped(source, now)],
];

function assertSchema(schema: TSchema, dto: unknown, name = "DTO") {
	ok(Value.Check(schema, dto), `${name}: ${[...Value.Errors(schema, dto)][0]?.message}`);
}

const all = dtos.flatMap(([, , dto]) => quantitiesOf(dto));

test("model and target rows split a worker's actual routes, including token fields and explained cache share", () => {
	const runId = "mixed-routes";
	const worker = [
		...telemetryCall(source.sessionId, {
			role: "worker",
			connectionId: "alpha",
			model: "one",
			usage: { input: 100, cacheRead: 300, output: 20 },
			usd: 0.1,
		}),
		...telemetryCall(source.sessionId, {
			role: "worker",
			connectionId: "beta",
			model: "two",
			usage: { input: 200, output: 30 },
			usd: 0.2,
		}),
	].map((record) => ({ ...record, ctx: { ...record.ctx, runId } }) as TelemetryRecord);
	const recorded: SessionSource = {
		...source,
		journal: journal([]),
		runs: new Map([[runId, journal(worker)]]),
	};
	for (const by of ["model", "connection"] as const) {
		const report = costReport(recorded, by, now);
		strictEqual(report.groups.length, 2);
		const alpha = report.groups.find((row) => row.key === (by === "model" ? "alpha/one" : "alpha"));
		ok(alpha?.tokenFields && alpha.cacheShare);
		strictEqual(alpha.tokens.display, "420");
		strictEqual(alpha.tokenFields.input.display, "100");
		strictEqual(alpha.cacheShare.display, "75.0%");
		for (const quantity of quantitiesOf(report))
			deepStrictEqual(explain(quantity.ref, { session: recorded }, now)?.value, quantity, quantity.ref);
	}
	// A main run's calls carry its session's context; its run journal names them only in run.settled (bt-45 E).
	const main = [
		...telemetryCall(source.sessionId, { usage: { input: 100, output: 20 }, usd: 0.1 }),
		...telemetryCall(source.sessionId, { model: "two", usage: { input: 200, output: 30 }, usd: 0.2 }),
	];
	const callIds = main.flatMap((record) => (record.k === "call.started" ? [record.data.callId] : []));
	const settledRun = {
		...main[1],
		id: "rec_main-run-settled",
		k: "run.settled",
		ctx: { sessionId: source.sessionId, runId: "main-run", agent: { role: "main", id: source.sessionId } },
		data: { callIds },
	} as unknown as TelemetryRecord;
	const mainRun = withSettledCalls(journal([settledRun]), journal(main));
	for (const by of ["model", "role"] as const) {
		const report = runCostReport("main-run", mainRun, by, now);
		deepStrictEqual(
			report.groups.map((row) => [row.key, row.tokens.display]),
			by === "model"
				? [
						["fixture/fixture-model", "120"],
						["fixture/two", "230"],
					]
				: [["main", "350"]],
		);
		strictEqual(report.total.tokens.display, "350");
	}
	const unpriced = telemetryCall("unknown-cache", { usage: { input: null, cacheRead: 100 }, usd: null });
	const unknown = costReport(sessionOf("unknown-cache", unpriced), "model", now).groups[0];
	ok(unknown);
	ok(/unknown/.test(unknown.cacheShare?.display ?? ""));
	ok(/unknown|not measured/.test(unknown.usd.display));
});

test("operator metrics fold settlements once, keep blocked calls separate, and leave missing timings as gaps", () => {
	const call = (at: string, firstToken: number | undefined) =>
		telemetryCall("operator-metrics", { at }).map((record) => {
			if (record.k !== "call.settled") return record;
			const { firstToken: _old, ...stages } = record.data.stages;
			return {
				...record,
				data: {
					...record.data,
					stages: {
						...stages,
						send: { start: 0, end: 0 },
						settle: 100,
						...(firstToken !== undefined ? { firstToken } : {}),
					},
				},
			};
		});
	const calls = [
		...call("2026-10-30T00:00:01.000Z", 10),
		...call("2026-10-30T00:00:02.000Z", 30),
		...call("2026-10-30T00:00:03.000Z", undefined),
	];
	const first = calls[0];
	if (!first?.ctx.callId) throw new Error("fixture call missing");
	const tools = (["ok", "error", "blocked"] as const).map((outcome, index) =>
		makeTelemetryRecord("tool.settled", { tool: "bash", outcome, durationMs: [10, 50, 0][index] ?? 0 }, first.ctx, {
			t: "2026-10-30T00:00:04.000Z",
			mono: 0,
		}),
	);
	const compact = makeTelemetryRecord(
		"compaction.settled",
		{ callIds: [first.ctx.callId], outcome: "committed", checkpointTurnId: "checkpoint" },
		first.ctx,
		{ t: "2026-10-30T00:00:05.000Z", mono: 0 },
	);
	const recorded: SessionSource = sessionOf("operator-metrics", [...calls, ...tools, ...tools.slice(0, 1), compact]);
	const performance = sessionOperatorMetrics(recorded).performance;
	strictEqual(performance.totals.toolCalls.display, "3");
	strictEqual(performance.tools[0]?.success.display, "50.0%");
	strictEqual(performance.tools[0]?.blocked.display, "1");
	strictEqual(performance.tools[0]?.latency.p50.display, "30ms");
	strictEqual(performance.compactionOutcomes.committed.display, "1");
	strictEqual(performance.sessions[0]?.ttft.p50.display, "20ms");
	strictEqual(performance.sessions[0]?.ttft.p95.display, "30ms");
	strictEqual(performance.sessions[0]?.ttft.missing.display, "1");
	deepStrictEqual(performance.sessions[0]?.trend, [10, 30, null]);
	const repo: RepoSource = { owner: repoOwner(null, 30), sessions: [recorded], runs: new Map() };
	const window = usageReport(repo, Date.parse("2026-10-01"), Date.parse("2026-10-31")).performance;
	for (const quantity of quantitiesOf(window.sessions))
		deepStrictEqual(explain(quantity.ref, { repo }, now)?.value, quantity, quantity.ref);
});

test("every DTO matches its published schema", () => {
	for (const [name, schema, dto] of dtos) assertSchema(schema, dto, name);
	ok(all.length > 100);
});

test("L5: every quantity names a reference that explains to the same fact and wording", () => {
	deepStrictEqual(unparsableRefs(all), []);
	deepStrictEqual(unmarkedEstimates(all), []);
	for (const quantity of all)
		deepStrictEqual(explain(quantity.ref, { session: source }, now)?.value, quantity, quantity.ref);
});

test("L1 and L3: unknown is never zero, and a partial sum is never shown as a total", () => {
	deepStrictEqual(unknownRenderedAsTotal(all), []);
});

test("L2 and L9: a never-sent call carries no usage, and absent renders as not applicable", () => {
	const calls = callsReport(source, { dispositions: ["never_sent"] }, now).calls;
	strictEqual(calls.length, 1);
	strictEqual(calls[0]?.usage, null);
	strictEqual("kind" in (calls[0]?.usd.fact ?? {}) ? (calls[0]?.usd.fact as { kind: string }).kind : null, "absent");
	deepStrictEqual(absentRenderedOtherwise(all), []);
});

test("L4, L6, L7, L8 and L10: every DTO's labels, booleans, prices, hashes and causes hold, and each detector catches its lie", () => {
	for (const [name, , dto] of dtos) {
		deepStrictEqual(verdictsWithoutTokens(dto), [], name);
		deepStrictEqual(unmeasuredRenderedAsFalse(dto), [], name);
		deepStrictEqual(costsOffPolicy(dto), [], name);
		deepStrictEqual(unlabelledHashes(dto), [], name);
		deepStrictEqual(freeTextClassifiers(dto), [], name);
	}
	const unknown = { fact: { kind: "unknown", reason: "not-observed" }, display: "unknown", ref: "x" };
	const measured = (value: number, source = "provider") => ({
		fact: { kind: "measured", value, source },
		display: String(value),
		ref: "x",
	});
	strictEqual(verdictsWithoutTokens({ cache: { verdict: "cold", uncachedPrefill: unknown } }).length, 1);
	deepStrictEqual(verdictsWithoutTokens({ entry: { cacheVerdict: "hot", tokens: measured(40) } }), []);
	strictEqual(unmeasuredRenderedAsFalse({ reused: { fact: unknown.fact, display: "false" } }).length, 1);
	strictEqual(costsOffPolicy({ call: { usd: measured(0.4), pricedBy: "catalog" } }).length, 1);
	deepStrictEqual(costsOffPolicy({ call: { usd: measured(0, "local-count"), pricedBy: "free" } }), []);
	const sum = { measured: 0.4, estimated: 0, unknownCount: 0, absentCount: 0 };
	const fold = { ...sum, coverage: { measured: 2, estimated: 0, unknown: 0 } };
	const pricing = { provider: 1, "connection-rates": 0, catalog: 1, free: 0, none: 0 };
	strictEqual(
		costsOffPolicy({ total: { usd: { fact: fold, display: "$0.40", ref: "x" }, pricedBy: pricing } }).length,
		1,
	);
	strictEqual(unlabelledHashes({ config: { settingsFingerprint: "a".repeat(64) } }).length, 1);
	const ref = { label: "resolvable", function: "sha256", canonicalization: "json-sorted-v1", subject: "config" };
	deepStrictEqual(unlabelledHashes({ settings: { ...ref, id: `obj_${"a".repeat(64)}` } }), []);
	strictEqual(freeTextClassifiers({ byCause: [{ cause: "the provider said no" }] }).length, 1);
	deepStrictEqual(
		freeTextClassifiers({ byCause: [{ cause: "unattributed", expectedColdReasons: ["compaction"] }] }),
		[],
	);
});

async function openSessionWriter(stateDir: string, sessionId: string) {
	const writer = await openCallJournal({
		directory: telemetrySessionDirectory(stateDir, sessionId),
		context: mainContext(sessionId),
		writer: { pancodeVersion: "test", piVersion: "test" },
	});
	const write = async (records: readonly TelemetryRecord[]) => {
		for (const record of records)
			ok(
				writer.enqueue({
					kind: record.k,
					data: record.data,
					ctx: record.ctx,
					wallMs: Date.parse(record.t),
					mono: record.mono,
					recordId: record.id,
				} as PendingTelemetry),
			);
		await writer.flush();
	};
	return { write, close: () => writer.close() };
}

test("live equals CLI: the live model folds exactly the batches a cold read of the same journal holds (#434 §11)", {
	timeout: 10_000,
}, async () => {
	const stateDir = mkdtempSync(join(tmpdir(), "pancode-telemetry-live-"));
	const { write, close } = await openSessionWriter(stateDir, "golden-p0");
	const third = Math.ceil(golden.length / 3);
	await write(golden.slice(0, third));
	const model = createLiveTelemetryModel({ stateDir: () => stateDir });
	try {
		model.bind("golden-p0");
		const seeded = new Promise<void>((resolve) =>
			model.subscribe("session", () => {
				if (model.live()?.seeding === false) resolve();
			}),
		);
		// Before the seed merges, live() is the hub-buffered view marked partial, never null.
		strictEqual(model.live()?.session().journal.seeding, true);
		await write(golden.slice(third, 2 * third));
		await seeded;
		await write(golden.slice(2 * third));
		const timeless = (dto: unknown) =>
			JSON.parse(JSON.stringify(dto, (key, value: unknown) => (key === "generatedAt" ? undefined : value))) as unknown;
		const equalsCold = (records: number) => {
			const live = model.live();
			const cold = loadSessionTelemetrySource(stateDir, "golden-p0");
			ok(live && cold);
			strictEqual(live.session().journal.records, records);
			const pairs: Array<[string, unknown, unknown]> = [
				["session", live.session(), sessionTelemetry(cold)],
				["calls", live.calls(), callsReport(cold)],
				["cost by model", live.cost("model"), costReport(cold, "model")],
				["cost by turn", live.cost("turn"), costReport(cold, "turn")],
				["cache", live.cache(), cacheReport(cold)],
				["timeline", live.timeline(), timeline(cold)],
				["why-stopped", live.whyStopped(), whyStopped(cold)],
			];
			for (const [name, actual, expected] of pairs) deepStrictEqual(timeless(actual), timeless(expected), name);
		};
		equalsCold(golden.length);
		// The live fold extends per batch: one record per batch, read between batches, with a later side call settling
		// before the main call it overlapped, still folds to the cold read's exact sums and order (#434 §11).
		const main = telemetryCall("golden-p0", { turnId: "turn-late", usage: { input: 7, output: null }, usd: 0.0137 });
		const side = telemetryCall("golden-p0", { role: "memory", turnId: "turn-late", usd: 0.0021 });
		// The main call's tool settles after it, so the call's tool time and round-trip facts move on a later batch.
		const settled = main[1] as Extract<TelemetryRecord, { k: "call.settled" }>;
		const settledMain: TelemetryRecord = { ...settled, data: { ...settled.data, stop: { reason: "toolUse" } } };
		main[1] = settledMain;
		const tool = makeTelemetryRecord(
			"tool.settled",
			{ tool: ToolNames.Tasks, outcome: "ok", durationMs: 4 },
			{ ...settledMain.ctx, toolCallId: "tc-late" },
			{ t: settledMain.t, mono: 0 },
		);
		for (const record of [main[0], side[0], side[1], main[1], tool]) {
			await write([record as TelemetryRecord]);
			model.live()?.cost("turn");
		}
		equalsCold(golden.length + 5);
	} finally {
		model.stop();
		await close();
	}
});

for (const buffered of [true, false]) {
	test(`live seed keeps the unseen tail of a partially observed batch (${buffered ? "buffered" : "after seed"})`, async () => {
		const sessionId = `overlap-${buffered}`;
		const stateDir = mkdtempSync(join(tmpdir(), "pancode-telemetry-overlap-"));
		const records = telemetryCall(sessionId, { usd: 0.25 });
		const cold = sessionOf(sessionId, records.slice(0, 1));
		let resolveSeed!: (source: SessionSource) => void;
		const seed = new Promise<SessionSource>((resolve) => {
			resolveSeed = resolve;
		});
		let markReading!: () => void;
		const reading = new Promise<void>((resolve) => {
			markReading = resolve;
		});
		const model = createLiveTelemetryModel({
			stateDir: () => stateDir,
			loader: async () => ({
				loadSessionTelemetrySourceAsync: () => {
					markReading();
					return seed;
				},
				loadRunTelemetrySourceAsync: async () => cold.journal,
			}),
		});
		const { write, close } = await openSessionWriter(stateDir, sessionId);
		try {
			model.bind(sessionId);
			const settled = model.settled();
			await reading;
			if (!buffered) {
				resolveSeed(cold);
				await settled;
			}
			// A cold read may see a complete-line prefix before the writer publishes the whole fsync'd batch.
			await write(records);
			resolveSeed(cold);
			await settled;
			const live = model.live();
			ok(live);
			strictEqual(live.session().journal.records, records.length);
			deepStrictEqual(live.cost().total, costReport({ ...cold, journal: { ...cold.journal, records } }).total);
		} finally {
			resolveSeed(cold);
			model.stop();
			await close();
		}
	});
}

test("a long session keeps a bounded set of running turn selections, and a turn read again folds to its cold sums (#434 §11)", () => {
	const sessionId = "many-turns";
	const sourceOf = (records: readonly TelemetryRecord[]) => sessionOf(sessionId, records);
	const turns = 150;
	const records = Array.from({ length: turns }, (_, turn) =>
		telemetryCall(sessionId, { turnId: `turn-${turn}`, usage: { input: turn + 1, output: 2 }, usd: 0.001 * (turn + 1) }),
	).flat();
	const live = sourceOf(records);
	// Each turn's receipt reads its own turn once, as the chat panel does over a long session.
	for (let turn = 0; turn < turns; turn++) turnsSum(live, [`turn-${turn}`], "input");
	ok(runningSelectionsForTesting(live) <= 65, `${runningSelectionsForTesting(live)} running selections`);
	// A later batch lands on a turn that left the cache and on one still in it.
	const later = [
		...telemetryCall(sessionId, { turnId: "turn-0", usage: { input: 1000, output: 1 }, usd: 0.5 }),
		...telemetryCall(sessionId, { turnId: `turn-${turns - 1}`, usage: { input: 7, output: 3 }, usd: 0.25 }),
	];
	const next = sourceOf([...records, ...later]);
	continueSource(next, live);
	const cold = sourceOf([...records, ...later]);
	for (const turn of ["turn-0", `turn-${turns - 1}`, "turn-80"])
		for (const metric of ["calls", "input", "output", "usd"] as const)
			deepStrictEqual(turnsSum(next, [turn], metric), turnsSum(cold, [turn], metric), `${turn} ${metric}`);
});

test("a session's lifetime tells a clean close, an open owner, an abnormal end and an unprobeable host apart, and why-stopped reads it (#434 §6.1)", () => {
	const owner = { host: "elsewhere", pid: 4242, birthToken: null };
	const lifetime = (ledger: SessionSource["ledger"], alive: boolean | null) =>
		sessionTelemetry({ ...source, ...(ledger ? { ledger } : {}) }, { ...now, alive: () => alive }).lifetime;
	deepStrictEqual(
		{ ...lifetime({ endedAt: "2099-01-01T00:00:00.000Z", owner }, true), firstRecordAt: null, lastRecordAt: null },
		{
			firstRecordAt: null,
			lastRecordAt: null,
			state: "closed",
			closed: { at: "2099-01-01T00:00:00.000Z", reason: null },
		},
	);
	// Facts written after a ledger close, with no journal open or resume after it, do not reopen the session.
	strictEqual(lifetime({ endedAt: "2000-01-01T00:00:00.000Z", owner }, true).state, "closed");
	strictEqual(lifetime({ endedAt: null, owner }, true).state, "open");
	strictEqual(lifetime({ endedAt: null, owner }, false).state, "ended-abnormally");
	strictEqual(lifetime({ endedAt: null, owner }, null).state, "unverifiable");
	strictEqual(lifetime(undefined, true).state, "unknown");
	ok(Value.Check(SessionTelemetrySchema, sessionTelemetry({ ...source, ledger: { endedAt: null, owner } }, now)));
	// why-stopped reads the same lifecycle: a ledger close with no session.closed record reads closed.
	const why = (ledger: NonNullable<SessionSource["ledger"]>, alive: boolean | null) =>
		whyStopped({ ...source, ledger }, { ...now, alive: () => alive });
	const closed = why({ endedAt: "2099-01-01T00:00:00.000Z", owner }, true);
	strictEqual(closed.state, "closed");
	ok(closed.findings.includes("The session closed at 2099-01-01T00:00:00.000Z."));
	// bt-20: a model's normal stop reads as a normal end, not as a stage where something failed.
	const turnEnd = makeTelemetryRecord(
		"turn.settled",
		{ stopReason: "stop", terminal: { cause: null, stage: "streaming", retries: 0, callIds: [] } },
		mainContext(source.sessionId),
		{ t: "2026-10-29T00:00:00.000Z", mono: 0 },
	);
	const ended = whyStopped({ ...source, journal: journal([...golden, turnEnd]) }, now);
	ok(ended.findings.includes("The last turn ended normally (stop)."), ended.findings.join("\n"));
	// bt-session-res J1: a normal stop that answered nothing failed the run; why-stopped says so, never "normally".
	const markupEnd = {
		...turnEnd,
		data: { ...turnEnd.data, terminal: { ...turnEnd.data.terminal, noAnswer: "tool_call_as_text" as const } },
	} as TelemetryRecord;
	const failed = whyStopped({ ...source, journal: journal([...golden, markupEnd]) }, { ...now, alive: () => true });
	strictEqual(failed.lastTurn?.noAnswer, "tool_call_as_text");
	ok(
		failed.findings.includes(
			"The last turn failed without an answer (stop, tool_call_as_text): the model wrote its tool call as plain text (tool-call markup), so nothing ran.",
		),
		failed.findings.join("\n"),
	);
	ok(!failed.findings.some((line) => line.includes("ended normally")), failed.findings.join("\n"));
	ok(Value.Check(WhyStoppedSchema, failed));
	// cf1h-D3: the worker that turn dispatched settles in its own run journal; why-stopped names its stop too.
	const turnCtx = { ...mainContext(source.sessionId), turnId: "turn-worker" };
	const [workerStarted, workerSettled] = telemetryCall(source.sessionId, {
		role: "worker",
		at: "2026-10-28T00:00:01.000Z",
	});
	if (workerSettled?.k !== "call.settled" || !workerStarted) throw new Error("fixture call missing");
	const workerCut: TelemetryRecord = {
		...workerSettled,
		data: { ...workerSettled.data, stop: { reason: "aborted", failure: "turn_timeout" } },
	};
	const whyWithWorker = (runId: string, ...links: TelemetryRecord[]) =>
		whyStopped(
			sessionOf(source.sessionId, [...golden, ...links, { ...turnEnd, ctx: turnCtx }], {
				runs: new Map([[runId, journal([workerStarted, workerCut])]]),
			}),
			now,
		);
	const withWorker = whyWithWorker(
		"run-cut",
		makeTelemetryRecord("run.linked", { runId: "run-cut" }, turnCtx, { t: "2026-10-28T00:00:00.000Z", mono: 0 }),
	);
	ok(withWorker.findings.includes("The last turn ended normally (stop)."), withWorker.findings.join("\n"));
	ok(withWorker.findings.includes("Worker run run-cut stopped: turn_timeout."), withWorker.findings.join("\n"));
	// D3-b: a real dispatch writes no run.linked. The parent's run.enqueued carries the turn, and the call.linked that
	// links the worker's call carries the worker's context, which has no turn.
	const workerCtx = { sessionId: source.sessionId, agent: { role: "worker" as const, id: "run-real" } };
	const dispatched = whyWithWorker(
		"run-real",
		makeTelemetryRecord(
			"run.enqueued",
			{
				runId: "run-real",
				agentId: "debugger",
				requestOrigin: "agent",
				connectionId: "fixture",
				wireModelId: "fixture-model",
				runtimeId: "fixture",
				runtimeKind: "http",
			},
			turnCtx,
			{ t: "2026-10-28T00:00:00.000Z", mono: 0 },
		),
		makeTelemetryRecord("call.linked", { runId: "run-real", callId: workerSettled.data.callId }, workerCtx, {
			t: "2026-10-28T00:00:00.500Z",
			mono: 0,
		}),
	);
	ok(dispatched.findings.includes("Worker run run-real stopped: turn_timeout."), dispatched.findings.join("\n"));
	deepStrictEqual(dispatched.workerStops, [{ runId: "run-real", cause: "turn_timeout" }]);
	ok(Value.Check(WhyStoppedSchema, dispatched));
	strictEqual(ended.workerStops, undefined);
	// bt-26 N2a, N2b: a shutdown that cut off a streaming reply reads as a stop while streaming, never as a failure.
	const [cutStarted, cutSettled] = telemetryCall(source.sessionId, { at: "2026-10-29T00:00:01.000Z" });
	if (cutSettled?.k !== "call.settled" || !cutStarted) throw new Error("fixture call missing");
	const cut: TelemetryRecord = {
		...cutSettled,
		data: { ...cutSettled.data, stop: { reason: "aborted", failure: "shutdown" } },
	};
	const shutdownEnd = makeTelemetryRecord(
		"turn.settled",
		{
			stopReason: "aborted",
			terminal: { cause: "shutdown", stage: "streaming", retries: 0, callIds: [cutSettled.data.callId] },
		},
		mainContext(source.sessionId),
		{ t: "2026-10-29T00:00:02.000Z", mono: 0 },
	);
	const stopped = whyStopped({ ...source, journal: journal([...golden, cutStarted, cut, shutdownEnd]) }, now);
	ok(
		stopped.findings.includes("The last turn stopped (aborted) on shutdown while streaming."),
		stopped.findings.join("\n"),
	);
	ok(
		stopped.findings.some((line) => line.startsWith("Stopped on shutdown: 1 attempt(s)")),
		stopped.findings.join("\n"),
	);
	ok(!stopped.findings.some((line) => line.startsWith("Failed on shutdown")), stopped.findings.join("\n"));
	// bt-20 P-B: a step pipeline stalled at the cap is decisive even though its last turn ended normally.
	const stalled = makeTelemetryRecord(
		"step_pipeline.settled",
		{ stepTool: "wtfp_step", template: "wtfp:advance", done: false, stoppedBy: "cap" },
		mainContext(source.sessionId),
		{ t: "2026-10-29T00:00:00.000Z", mono: 0 },
	);
	const capped = whyStopped({ ...source, journal: journal([...golden, turnEnd, stalled]) }, now);
	assertSchema(WhyStoppedSchema, capped);
	strictEqual(capped.stepPipeline?.stoppedBy, "cap");
	strictEqual(
		capped.findings[1],
		"The step pipeline of prompt template wtfp:advance stopped at the continuation cap with a step still running, before wtfp_step reported pipelineDone; the pipeline did not finish.",
	);
	const crashed = why({ endedAt: null, owner }, false);
	notStrictEqual(crashed.state, "closed");
	ok(crashed.findings.includes("The session's process ended without closing it."));
});

function timelineEvents(sessionId: string, turnId?: string) {
	const ctx = { ...mainContext(sessionId), ...(turnId ? { turnId } : {}) };
	return <K extends JournalEventName>(
		second: number,
		kind: K,
		data: JournalPayload<K>,
		context: TelemetryRecord["ctx"] = ctx,
	) =>
		makeTelemetryRecord(kind, data, context, { t: `2026-10-30T00:00:${String(second).padStart(2, "0")}.000Z`, mono: 0 });
}

test("the timeline and why-stopped carry config, budget and quota records, spend marked as its calls were priced (#434 §8, §12.6)", () => {
	const event = timelineEvents("timeline-records");
	const object = {
		label: "resolvable" as const,
		function: "sha256" as const,
		canonicalization: "json-sorted-v1" as const,
		subject: "config" as const,
		id: `obj_${"a".repeat(64)}`,
	};
	const priced = telemetryCall("timeline-records", { at: "2026-10-30T00:00:01.000Z", usd: 4, pricedBy: "catalog" });
	const unpriced = telemetryCall("timeline-records", { at: "2026-10-30T00:00:02.000Z", usd: null });
	const records: TelemetryRecord[] = [
		event(0, "config.snapshotted", {
			settings: object,
			settingsFingerprint: settingsFingerprintCommitment("f".repeat(64)),
		}),
		...priced,
		...unpriced,
		event(3, "budget.crossed", { level: "at", spendUsd: 5, ceilingUsd: 5, contextTokens: 1200 }),
		event(4, "budget.held", {
			level: "at",
			spendUsd: 5,
			ceilingUsd: 5,
			outcome: "raised",
			waitedMs: 1500,
			raisedToUsd: 10,
			raisedBy: "settings-ui",
		}),
	];
	// A quota window belongs to the account, so the process journal keeps the reading the session reads (#434).
	const accountQuota: TelemetryRecord[] = [
		event(
			5,
			"quota.read",
			{
				provider: "codex",
				displayName: "Codex",
				status: "ok",
				connectionId: "fixture",
				source: "stream-event",
				observedAt: "2026-10-30T00:00:05.000Z",
				windows: [{ key: "primary", usedPct: { kind: "measured", value: 42, source: "provider" } }],
				limitReached: true,
				access: "unknown",
				overage: "unknown",
			},
			{ sessionId: null, processId: "prc_fixture", agent: { role: "main", id: "prc_fixture" } },
		),
	];
	const recorded: SessionSource = sessionOf("timeline-records", records, { accountQuota });
	const dto = timeline(recorded, null, now);
	assertSchema(TimelineSchema, dto);
	deepStrictEqual(
		dto.entries.filter((entry) => entry.kind !== "call").map((entry) => entry.kind),
		["config", "budget", "budget", "quota"],
	);
	const [crossing, wait] = dto.entries.filter((entry) => entry.kind === "budget");
	// A catalog-priced call settled before the crossing makes the spend an estimate; the unpriced call stays beside it.
	strictEqual(crossing?.kind === "budget" ? crossing.spend.display : null, "~$5.00 +?");
	strictEqual(wait?.kind === "budget" ? wait.waited?.display : null, "1.50s");
	strictEqual(wait?.kind === "budget" ? wait.raisedBy : null, "settings-ui");
	// why-stopped reads the same records: the crossing, the held request's release and the limited account (#434 §12.6).
	const why = whyStopped(recorded, now);
	assertSchema(WhyStoppedSchema, why);
	deepStrictEqual(
		why.budget.map((entry) => entry.event),
		["crossing", "wait"],
	);
	strictEqual(why.quota[0]?.limitReached, true);
	deepStrictEqual(
		why.findings.filter((line) => /ceiling|limited/.test(line)),
		[
			"Priced spend reached the $5.00 ceiling at 2026-10-30T00:00:03.000Z: ~$5.00 +?.",
			"1 paid request was held at a ceiling; the last was released (raised to $10.00 by settings-ui) after 1.50s.",
			"codex reported the account limited at 2026-10-30T00:00:05.000Z: primary 42.0%.",
		],
	);
});

test("why-stopped names a yolo halt still standing and the open decisions it left (ob-yolo D7)", () => {
	const event = timelineEvents("yolo-records");
	const usage = { toolCalls: 4, activeMs: 9000, tokens: 1200 };
	const records: TelemetryRecord[] = [
		event(0, "autonomy.entered", { confinement: "contained", capToolCalls: 4, capMinutes: 0, capTokens: 0 }),
		event(1, "autonomy.cap_reached", { kind: "calls", limit: 2, ...usage, openDecisions: 0 }),
		event(2, "autonomy.resumed", { cleared: "calls" }),
		event(3, "autonomy.open_decision", { tool: "bash", kind: "operator-only", seq: 1 }),
		event(4, "autonomy.open_decision", { tool: "bash", kind: "judge-block", rule: "exfil", seq: 2 }),
		event(5, "autonomy.open_decision", { tool: "write", kind: "judge-block", seq: 3 }),
		event(6, "autonomy.cap_reached", { kind: "judge", ...usage, openDecisions: 3 }),
		event(7, "autonomy.ended", { reason: "judge-streak", ...usage, openDecisions: 3 }),
	];
	const why = whyStopped(sessionOf("yolo-records", records), now);
	assertSchema(WhyStoppedSchema, why);
	deepStrictEqual(why.autonomy, {
		halt: { at: "2026-10-30T00:00:06.000Z", kind: "judge" },
		ended: { at: "2026-10-30T00:00:07.000Z", reason: "judge-streak" },
		openDecisions: 3,
		kinds: [
			{ kind: "operator-only", count: 1 },
			{ kind: "judge-block", count: 2 },
		],
	});
	deepStrictEqual(
		why.findings.filter((line) => line.startsWith("YOLO")),
		[
			"YOLO ended the run at 2026-10-30T00:00:06.000Z: the safety judge blocked too many calls (judge-streak).",
			"YOLO left 3 open decisions for the operator: 1 operator-only, 2 judge-block.",
		],
	);
	strictEqual(whyStopped(source, now).autonomy, undefined);
});

test("the timeline carries tool, middleware, auth, prompt, context, System One and worker channel records (#434 §8)", () => {
	const event = timelineEvents("timeline-signals", "turn-1");
	const structure = {
		label: "resolvable" as const,
		function: "sha256" as const,
		canonicalization: "json-sorted-v1" as const,
		subject: "prompt-structure" as const,
		id: `obj_${"b".repeat(64)}`,
	};
	const records: TelemetryRecord[] = [
		event(1, "auth.refreshed", {
			provider: "openai-codex",
			trigger: "expiry",
			attempted: true,
			outcome: "refreshed",
			writerPid: 7,
			durationMs: 210,
		}),
		event(2, "prompt.compiled", { structure, layoutVersion: 1, tokenEstimate: 9000, sections: 12 }),
		event(3, "context.snapshotted", {
			snapshotId: "snap-1",
			providerId: "local",
			runtimeId: "fixture",
			modelId: "model",
			splits: {},
			categories: {
				system: 1,
				tools: 1,
				agents: 0,
				skills: 0,
				memory: 0,
				project: 0,
				messages: 1,
				reserve: 0,
				free: 0,
				streaming: 500,
			},
			window: { desired: 10_000, effective: 10_000, source: "catalog" },
			source: "reconciled",
			estimatedTokens: 900,
			reconciledTokens: 1000,
		}),
		event(4, "system_one.decided", {
			point: "consult",
			set: "consult-v1",
			askId: "dc_1",
			outcome: "timeout",
			latencyMs: 900,
			deadlineMs: 800,
			asked: 2,
			abstained: 2,
			routes: [{ engine: "local", kind: "systemone", profile: "generic", outcome: "timeout", breaker: "opened" }],
			callIds: [],
		}),
		event(5, "middleware.fired", {
			hook: "turn_start",
			phase: "sync",
			ruleId: "plan-request",
			effects: ["inject_reminder"],
			severity: "advisory",
		}),
		event(
			6,
			"tool.settled",
			{ tool: "bash", outcome: "ok", durationMs: 1250, resultBytes: 512 },
			{ ...mainContext("timeline-signals"), turnId: "turn-1", toolCallId: "tc-1" },
		),
		event(7, "run.linked", { runId: "run-signals" }),
	];
	const run = [
		event(
			8,
			"worker.channel_failed",
			{ lane: "stdin", frameType: "steer", errno: "EPIPE", afterExit: true, failure: "write-failed" },
			{ sessionId: "timeline-signals", runId: "run-signals", agent: { role: "worker", id: "run-signals" } },
		),
	];
	const recorded: SessionSource = sessionOf("timeline-signals", records, {
		runs: new Map([["run-signals", journal(run)]]),
	});
	const dto = timeline(recorded, null, now);
	assertSchema(TimelineSchema, dto);
	deepStrictEqual(
		dto.entries.map((entry) => entry.kind),
		["auth", "prompt", "context", "system-one", "middleware", "tool", "run", "worker-channel"],
	);
	const tool = dto.entries.find((entry) => entry.kind === "tool");
	strictEqual(tool?.kind === "tool" ? tool.duration.display : null, "1.25s");
	const context = dto.entries.find((entry) => entry.kind === "context");
	strictEqual(context?.kind === "context" ? context.estimated?.display : null, "~900 est");
	deepStrictEqual(context?.kind === "context" ? context.window.display : null, {
		desired: "10,000",
		effective: "10,000",
	});
	const occupied = sessionTelemetry(recorded, now).context;
	deepStrictEqual(occupied.used.fact, { kind: "measured", value: 1500, source: "provider" });
	deepStrictEqual(occupied.share.fact, { kind: "measured", value: 15, source: "provider" });
	deepStrictEqual(explain(occupied.used.ref, { session: recorded }, now)?.value, occupied.used);
	deepStrictEqual(explain(occupied.share.ref, { session: recorded }, now)?.value, occupied.share);
	const estimatedRecords = records.map((record) => {
		if (record.k !== "context.snapshotted") return record;
		const { reconciledTokens: _reconciled, ...data } = record.data;
		return { ...record, data };
	});
	const estimated = sessionTelemetry(
		{ ...recorded, journal: { ...recorded.journal, records: estimatedRecords } },
		now,
	).context;
	deepStrictEqual(estimated.used.fact, { kind: "estimated", value: 1400, method: "chars/4" });
	deepStrictEqual(estimated.share.fact, { kind: "estimated", value: 14, method: "chars/4" });
	const prompt = dto.entries.find((entry) => entry.kind === "prompt");
	strictEqual(prompt?.kind === "prompt" ? prompt.sectionsShown.display : null, "12");
});

test("the main loop's time splits into harness, network, model and tools, and bookkeeping-only rounds count their re-read (#434 §12.3, §12.4)", () => {
	const stages = {
		admission: { start: 0, end: 10, waitedOn: "budget" as const },
		send: { start: 40, end: 45 },
		firstToken: 300,
		settle: 900,
	};
	const round = (at: string, tool: string, durationMs: number) => {
		const [started, settled] = telemetryCall("overhead", { at, usage: { input: 100, cacheRead: 900 }, usd: 0.01 });
		if (settled?.k !== "call.settled" || !started) throw new Error("fixture call missing");
		const asked: TelemetryRecord = {
			...settled,
			data: { ...settled.data, stop: { reason: "toolUse" }, stages: { ...settled.data.stages, ...stages } },
		};
		const ctx = { ...settled.ctx, toolCallId: `tc-${tool}` };
		return [
			started,
			asked,
			makeTelemetryRecord("tool.settled", { tool, outcome: "ok", durationMs }, ctx, { t: at, mono: 0 }),
		];
	};
	const records = [
		...round("2026-10-30T00:00:01.000Z", ToolNames.Tasks, 5),
		...round("2026-10-30T00:00:02.000Z", ToolNames.Bash, 1250),
	];
	const recorded: SessionSource = sessionOf("overhead", records);
	const overhead = sessionTelemetry(recorded, now).overhead;
	ok(Value.Check(SessionTelemetrySchema, sessionTelemetry(recorded, now)));
	strictEqual(overhead.harness.display, "60ms");
	strictEqual(overhead.tool.display, "1.25s");
	strictEqual(overhead.bookkeepingRounds.display, "1");
	strictEqual(overhead.roundTripTax.display, "1,000");
	strictEqual(overhead.prompt.display, "2,000");
	// No connect span is recorded while Pi owns the socket, so network time stays unknown (option B).
	ok(/unknown/.test(overhead.network.display), overhead.network.display);
	deepStrictEqual(unknownRenderedAsTotal(quantitiesOf(overhead)), []);
	const why = whyStopped(recorded, now);
	ok(why.findings.includes("Bookkeeping-only rounds: 1, re-reading 1,000 prompt tokens."), why.findings.join("\n"));
});

test("a model's cost splits into the sessions' own calls and the worker runs, in a session and a repository window (#434 §11.3)", () => {
	const inRun = (runId: string, records: TelemetryRecord[]) =>
		records.map((record) => ({ ...record, ctx: { ...record.ctx, runId } }) as TelemetryRecord);
	const main = telemetryCall("split-session", { model: "shared", usd: 0.5 });
	const ref = makeTelemetryRecord("run.linked", { runId: "run-owned" }, main[0]?.ctx ?? mainContext("split-session"), {
		t: main[0]?.t ?? now.now.toISOString(),
		mono: 0,
	});
	const session: SessionSource = {
		...source,
		sessionId: "split-session",
		journal: journal([...main, ref]),
		runs: new Map([
			[
				"run-owned",
				journal(inRun("run-owned", telemetryCall("split-session", { role: "worker", model: "shared", usd: 0.25 }))),
			],
		]),
	};
	const standalone = inRun(
		"run-standalone",
		telemetryCall("split-session", { role: "worker", model: "shared", usd: 0.125 }),
	);
	const repo: RepoSource = {
		owner: repoOwner(null, 30),
		sessions: [session],
		runs: new Map([["run-standalone", journal(standalone)]]),
	};
	const usd = (quantity: { fact: unknown }) => (quantity.fact as FactSum).measured;
	const check = (report: CostReportV1, own: number, runs: number, explainIn: Parameters<typeof explain>[1]) => {
		assertSchema(CostReportSchema, report);
		const [group] = report.groups;
		strictEqual(report.groups.length, 1, "one model, whoever called it");
		const audience = group?.audience;
		if (!group || !audience) throw new Error("a model row carries its audience split");
		strictEqual(usd(group.usd), own + runs);
		strictEqual(usd(audience.session.usd), own);
		strictEqual(usd(audience.worker.usd), runs);
		strictEqual(parseFactRef(audience.session.usd.ref)?.scope, "own");
		strictEqual(parseFactRef(audience.worker.usd.ref)?.scope, "runs");
		for (const quantity of [audience.session.usd, audience.worker.tokens, audience.worker.calls])
			deepStrictEqual(explain(quantity.ref, explainIn, now)?.value, quantity, quantity.ref);
	};
	check(costReport(session, "model", now), 0.5, 0.25, { session });
	check(repoCostReport(repo, { repo: "all", days: 30 }, "model", now), 0.5, 0.375, { repo });
	ok(repoCostReport(repo, { repo: "all", days: 30 }, "role", now).groups.every((group) => group.audience === null));
});

test("economics fold once: unknown history survives, cuts reconcile, a run's aggregate never repeats its calls, a fee stands once per pool and period, and a share keeps no pool (token economy S10)", () => {
	const economics = (charge: number, kwh: number): CallEconomics => ({
		additive: {
			providerCharge: { currency: "USD", amount: { kind: "measured", value: charge, source: "provider" } },
			marginalCharge: { currency: "USD", amount: { kind: "measured", value: charge, source: "provider" } },
			seatCredits: {
				nanoAiu: { kind: "estimated", value: 3_000_000_000, method: "seat-listing-tariff" },
				listingAsOf: "2026-10-01",
			},
			energy: {
				kwh: { kind: "estimated", value: kwh, method: "power-time" },
				cost: { currency: "USD", amount: { kind: "estimated", value: kwh / 2, method: "power-time" } },
			},
		},
		comparison: {
			apiEquivalent: {
				currency: "USD",
				amount: { kind: "estimated", value: charge * 2, method: "public-retail-tariff" },
				referenceRowId: "openai/gpt-6-luna",
				asOf: "2026-10-01",
				basis: "served-model",
			},
		},
		funding: {
			kind: "snapshot",
			poolId: "team-plan",
			scheme: { source: "declared", kind: "subscription" },
			payer: "personal",
			unit: "USD",
			period: { kind: "month", start: "2026-10-01T00:00:00.000Z", end: "2026-11-01T00:00:00.000Z" },
		},
	});
	// The seat reported its debit; that wins over the listing estimate at read.
	const billing = {
		provider: "github-copilot",
		premiumRequests: { kind: "measured", value: 1, source: "provider" },
		nanoAiu: { kind: "measured", value: 2_000_000_000, source: "provider" },
		modelCalls: { kind: "measured", value: 1, source: "provider" },
	} as const;
	const priced = (records: TelemetryRecord[], value: CallEconomics) =>
		records.map((record) =>
			record.k === "call.settled"
				? ({ ...record, data: { ...record.data, economics: value, billing } } as TelemetryRecord)
				: record,
		);
	const settledRun = (runId: string, at: string, callIds: string[], value: CallEconomics) => {
		const unknown = { kind: "unknown", reason: "not-captured" } as const;
		return {
			...makeTelemetryRecord("run.linked", { runId }, mainContext("economy"), { t: at, mono: 0 }),
			k: "run.settled",
			ctx: { sessionId: "economy", runId, agent: { role: "main", id: "economy" } },
			data: {
				callIds,
				endedAt: at,
				usage: Object.fromEntries(
					["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning"].map((field) => [field, unknown]),
				),
				totalTokens: unknown,
				apiCalls: unknown,
				repairRounds: unknown,
				pricing: { usd: unknown, pricedBy: "none" },
				economics: { ...value, funding: [value.funding] },
			},
		} as unknown as TelemetryRecord;
	};
	const alpha = priced(
		telemetryCall("economy", { model: "alpha", at: "2026-10-05T10:00:00.000Z" }),
		economics(0.25, 0.25),
	);
	// A call settled before economics were captured: unknown, never zero.
	const beta = telemetryCall("economy", { model: "beta", at: "2026-10-06T10:00:00.000Z" });
	const alphaCall = alpha.flatMap((record) => (record.k === "call.started" ? [record.data.callId] : []));
	const link = makeTelemetryRecord("run.linked", { runId: "main-run" }, mainContext("economy"), {
		t: "2026-10-05T10:00:01.000Z",
		mono: 0,
	});
	const session: SessionSource = {
		...source,
		sessionId: "economy",
		journal: journal([...alpha, ...beta, link]),
		// A main run's settlement repeats its session call's economics; the call already counted it.
		runs: new Map([
			["main-run", journal([settledRun("main-run", "2026-10-05T10:00:02.000Z", alphaCall, economics(0.25, 0.25))])],
		]),
	};
	const repo: RepoSource = {
		owner: repoOwner(null, 30),
		sessions: [session],
		// A worker run whose calls this home never journaled: its settled aggregate is one contribution.
		runs: new Map([
			[
				"worker-run",
				journal([settledRun("worker-run", "2026-10-07T10:00:00.000Z", ["call_worker-unseen"], economics(0.5, 0.5))]),
			],
		]),
	};
	const pool = (amount: number, payer?: "personal" | "sponsor") => ({
		scheme: "declared" as const,
		...(payer ? { payer } : {}),
		fee: { amount, currency: "USD", period: "month" as const },
	});
	const pools = {
		"team-plan": pool(20, "personal"),
		"idle-grant": pool(5, "sponsor"),
		// No payer declared: the fee may be the user's, so cash counts it unknown rather than leaving it out.
		"open-plan": pool(7),
	};
	const from = Date.parse("2026-10-01T00:00:00.000Z");
	const to = Date.parse("2026-11-01T00:00:00.000Z") - 1;
	const reports = usageReport(repo, from, to, pools).cost;
	const economy = reports[0]?.economy;
	ok(economy);
	for (const report of reports) deepStrictEqual(report.economy, economy, "every cost cut carries the one projection");
	deepStrictEqual(usageReport(repo, from, to, pools).cost[0]?.economy, economy, "two reads fold identically");
	deepStrictEqual(economy.sources, { attempts: 2, runs: 1, gaps: 0 });
	const { total } = economy;
	const sum = (value: unknown) => {
		ok(value && typeof value === "object" && "sum" in value, JSON.stringify(value));
		return (value as { sum: FactSum }).sum;
	};
	deepStrictEqual([sum(total.marginalCharge).measured, sum(total.marginalCharge).unknownCount], [0.75, 1]);
	deepStrictEqual(
		[total.energyKwh.estimated, total.energyKwh.unknownCount],
		[0.75, 1],
		"the main run's energy is not repeated",
	);
	strictEqual(total.display.extra, "$0.75 extra for 2 of 3 calls");
	deepStrictEqual([sum(total.seatCredits).measured, sum(total.seatCredits).estimated], [2_000_000_000, 3_000_000_000]);
	const betaRow = economy.groups.model.find((row) => row.key === "fixture/beta");
	strictEqual(betaRow?.display.extra, "extra unknown");
	strictEqual(betaRow?.display.apiEquivalent, "API equiv unknown");
	for (const cut of ["role", "model", "connection", "pool"] as const) {
		const acrossRows = (value: (row: EconomyGroup) => number): number =>
			economy.groups[cut].reduce((n, row) => n + value(row), 0);
		strictEqual(
			acrossRows((row) => row.contributions),
			total.contributions,
			`${cut} contributions`,
		);
		strictEqual(
			acrossRows((row) => sum(row.marginalCharge).measured),
			0.75,
			`${cut} marginal charge`,
		);
		strictEqual(
			acrossRows((row) => row.energyKwh.estimated),
			0.75,
			`${cut} energy`,
		);
	}
	deepStrictEqual(
		economy.fees.map((fee) => [fee.poolId, fee.period.start, fee.partial]),
		[
			["idle-grant", "2026-10-01T00:00:00.000Z", false],
			["open-plan", "2026-10-01T00:00:00.000Z", false],
			["team-plan", "2026-10-01T00:00:00.000Z", false],
		],
	);
	const idle = economy.groups.pool.find((row) => row.key === "idle-grant");
	deepStrictEqual(
		[idle?.contributions, idle?.periods.map((period) => [period.key, period.fees.length])],
		[0, [["month:2026-10-01T00:00:00.000Z", 1]]],
		"a fee stands alone with no calls",
	);
	const team = economy.groups.pool.find((row) => row.key === "team-plan");
	deepStrictEqual(
		team?.periods.map((period) => [period.key, period.contributions, period.fees.length]),
		[["month:2026-10-01T00:00:00.000Z", 2, 1]],
	);
	// Personal fee, marginal charges and electricity in one currency; the sponsor's fee is not the user's cash.
	const [cash] = economy.cash.currencies;
	deepStrictEqual(
		[cash && sum(cash).estimated, cash && sum(cash).measured, economy.cash.unknownCount],
		[20.375, 0.75, 3],
	);
	const own = economyReport(session);
	deepStrictEqual([own.sources, own.total.energyKwh.estimated], [{ attempts: 2, runs: 0, gaps: 0 }, 0.25]);
	const shared = JSON.stringify(shareEconomy(economy, conformingAnonymous));
	for (const leak of ["team-plan", "idle-grant", "personal", "marginalCharge", "providerCharge", "fees", "cash"])
		ok(!shared.includes(leak), leak);
	ok(shared.includes("openai/gpt-6-luna"), "the API equivalent keeps the public row it was priced from");
	// One attempt seen unsettled through one part and settled through another counts as its settlement. A plan-covered
	// zero beside an unknown keeps its known part; electricity in two currencies is not summed, not unknown.
	const covered = economics(0, 0.25);
	const euro = economics(0, 0.25);
	const zero = { kind: "estimated", value: 0, method: "plan-coverage" } as const;
	covered.additive.marginalCharge = { currency: "USD", amount: zero };
	euro.additive.marginalCharge = { currency: "USD", amount: zero };
	euro.additive.energy.cost = { currency: "EUR", amount: { kind: "estimated", value: 0.1, method: "power-time" } };
	const cut = { role: "worker", model: "fixture/alpha", connection: "fixture" };
	const attempt = (attemptId: string) => ({ kind: "attempt" as const, attemptId, callId: `call_${attemptId}` });
	const folded = foldEconomy([
		{ ref: attempt("a"), at: "2026-10-05T10:00:00.000Z", settled: false, economics: callEconomicsOf(null), cut },
		{ ref: attempt("a"), at: "2026-10-05T10:00:01.000Z", settled: true, economics: covered, cut },
		{ ref: attempt("b"), at: "2026-10-05T10:00:02.000Z", settled: true, economics: euro, cut },
		{ ref: attempt("c"), at: null, settled: false, economics: callEconomicsOf(null), cut },
	]);
	deepStrictEqual(
		[folded.sources.attempts, folded.total.display.extra, folded.total.display.energy],
		[3, "included (estimate) for 2 of 3 calls", "~0.5 kWh for 2 of 3 calls, not summed (EUR, USD)"],
	);
	// The economy line says how many calls a partial sum covers and leaves out a field no call measured (R2-F8a).
	strictEqual(
		economyLines(economy)[0],
		"economy: $0.75 extra for 2 of 3 calls · API equiv ~$1.50 for 2 of 3 calls · seat ~5 credits for 2 of 3 calls · energy ~0.75 kWh for 2 of 3 calls, ~$0.38 for 2 of 3 calls · cash ~$21.13 plus 3 unknown amounts",
	);
	const unmeasured = foldEconomy([
		{ ref: attempt("d"), at: "2026-10-05T10:00:03.000Z", settled: true, economics: callEconomicsOf(null), cut },
	]);
	deepStrictEqual(economyLines(unmeasured), ["economy: not measured"]);
});

function orderedCalls(sessionId: string) {
	let second = 0;
	return (options: TelemetryCallOptions) =>
		telemetryCall(sessionId, {
			...options,
			at: new Date(Date.UTC(2026, 10, 6, 12, 0, second++)).toISOString(),
		});
}

test("a cache break re-prefills past the shared band, or an unknown amount on a missed cache, never a boundary loss (#423, #434 §13.2)", () => {
	const nextCall = orderedCalls("cache-breaks");
	// Attempts sort by start time, then attempt id; ids minted in one millisecond are random
	// UUIDv7s, so each call gets its own start second to keep the journal order.
	const call = (
		verdict: CallSettled["cache"]["verdict"],
		rePrefilled: CallSettled["cache"]["rePrefilledTokens"],
		cacheRead: number | null = 0,
		timed?: { input: number; uncached: number },
	) =>
		nextCall({
			usage: { cacheRead, ...(timed ? { input: timed.input } : {}) },
			cache: {
				verdict,
				rePrefilledTokens: rePrefilled,
				...(timed ? { uncachedPrefillTokens: { kind: "measured", value: timed.uncached, source: "provider" } } : {}),
			},
		});
	const measured = (value: number) => ({ kind: "measured" as const, value, source: "local-count" as const });
	const unknown = { kind: "unknown" as const, reason: "not-observed" as const };
	const report = cacheReport(
		sessionOf("cache-breaks", [
			// An ordinary tool-result append on a warm prefix.
			...call("partial", measured(0)),
			// What an append loses at the provider's 128-token boundaries, and a loss under a tenth of the prefix.
			...call("partial", measured(849), 200_000),
			...call("partial", measured(5_000), 100_000),
			// A server whose usage omits its read, which read its prompt less the prefill its timings measured.
			...call("partial", measured(5_000), null, { input: 100_000, uncached: 5_000 }),
			...call("partial", measured(4_096)),
			...call("partial", unknown),
			...call("cold", unknown),
			...call("hot", unknown),
		]),
		now,
	);
	deepStrictEqual(
		report.breaks.map((row) => row.verdict),
		["partial", "partial", "cold"],
	);
	// The read derived from the timed prefill makes the session's cached share an estimate, never a measured figure.
	const share = report.share?.fact;
	ok(share && !("kind" in share) && share.coverage.estimated === 1 && share.measured === 0);
	ok(report.share?.display.startsWith("~"), report.share?.display);
});

test("C-05: an omitted read leaves the cached share a lower bound, and whole-block reads learn the engine floor", () => {
	const nextCall = orderedCalls("cache-floor");
	const call = (cacheRead: number | null, input: number, verdict: CallSettled["cache"]["verdict"]) =>
		nextCall({
			usage: { cacheRead, input },
			cache: { verdict, uncachedPrefillTokens: { kind: "unknown", reason: "not-observed" } },
		});
	const report = cacheReport(
		sessionOf("cache-floor", [
			...call(null, 9_000, "unknown"),
			...call(6_144, 2_600, "partial"),
			...call(6_144, 2_700, "partial"),
			...call(8_192, 2_100, "partial"),
		]),
		now,
	);
	deepStrictEqual(
		report.engineFloor?.map((row) => [row.granularity, row.calls]),
		[[2_048, 3]],
	);
	deepStrictEqual([report.verdicts.hot, report.verdicts.partial, report.breaks.length], [3, 0, 0]);
	const share = report.share?.fact;
	ok(share && !("kind" in share));
	deepStrictEqual([share.unknownCount, share.coverage.measured, share.estimated], [1, 3, 0]);
	ok(Math.abs(share.measured - (100 * 20_480) / (20_480 + 7_400 + 9_000)) < 1e-9);
	strictEqual(report.share?.display, "≥55.5% (1 call unknown)");
});

test("a cold compaction call counts under verdicts.cold without creating an unattributed break", () => {
	const nextCall = orderedCalls("cache-compaction-side");
	const report = cacheReport(
		sessionOf("cache-compaction-side", [
			...nextCall({
				role: "compaction",
				usage: { input: 4, cacheRead: 0, cacheWrite: 44_051 },
				cache: {
					verdict: "cold",
					rePrefilledTokens: { kind: "unknown", reason: "not-observed" },
					uncachedPrefillTokens: { kind: "measured", value: 44_055, source: "provider" },
				},
			}),
		]),
		now,
	);
	deepStrictEqual([report.verdicts.cold, report.verdicts.unknown, report.breaks.length], [1, 0, 0]);
});

test("a cause's re-prefill counts only its breaks, not the calls that fell short of the engine floor", () => {
	const nextCall = orderedCalls("cache-floor-cause");
	const call = (cacheRead: number, input: number, verdict: CallSettled["cache"]["verdict"], rePrefilled: number) =>
		nextCall({
			usage: { cacheRead, input },
			cache: { verdict, rePrefilledTokens: { kind: "measured", value: rePrefilled, source: "local-count" } },
		});
	const sourceOf = (records: readonly TelemetryRecord[]) => sessionOf("cache-floor-cause", records);
	// Whole 2,048-token blocks, each short by under two blocks: hot once three calls teach the engine floor, though
	// each alone re-prefilled enough to be a break.
	const early = [...call(6_144, 2_600, "partial", 2_600), ...call(6_144, 2_700, "partial", 2_700)];
	const cold = call(0, 9_000, "cold", 9_000);
	const later = call(8_192, 2_100, "partial", 2_100);
	const causes = (report: ReturnType<typeof cacheReport>) =>
		report.byCause.map((row) => [row.cause, row.breaks, row.rePrefilled.display]);
	const live = sourceOf([...early, ...cold]);
	deepStrictEqual(causes(cacheReport(live, now)), [["unattributed", 3, "14,300"]]);
	// The call that teaches the floor arrives after the cause was read.
	const grown = sourceOf([...early, ...cold, ...later]);
	continueSource(grown, live);
	const report = cacheReport(grown, now);
	deepStrictEqual([report.engineFloor?.[0]?.calls, report.breaks.length], [3, 1]);
	deepStrictEqual(causes(report), [["unattributed", 1, "9,000"]]);
	deepStrictEqual(causes(cacheReport(sourceOf([...early, ...cold, ...later]), now)), causes(report));
	// A break that lands while the floor holds joins the cause without refiltering the session.
	const again = call(0, 9_000, "cold", 9_000);
	const regrown = sourceOf([...early, ...cold, ...later, ...again]);
	continueSource(regrown, grown);
	deepStrictEqual(causes(cacheReport(regrown, now)), [["unattributed", 2, "18,000"]]);
	deepStrictEqual(causes(cacheReport(sourceOf([...early, ...cold, ...later, ...again]), now)), [
		["unattributed", 2, "18,000"],
	]);
});

test("a resumed request that departs from the last journaled one mid-transcript is a replay mismatch", () => {
	const nextCall = orderedCalls("cache-replay");
	const d = (c: string) => c.repeat(16);
	const call = (structure: NonNullable<CallSettled["cache"]["structure"]>) =>
		nextCall({
			usage: { cacheRead: 0, input: 9_000 },
			cache: { verdict: "cold", rePrefilledTokens: { kind: "unknown", reason: "not-observed" }, structure },
		});
	const head = { system: d("a"), tools: d("b") };
	const sourceOf = (resumed: string[]): SessionSource =>
		sessionOf("cache-replay", [
			// One process: the first request lists its transcript, the next only what it appended.
			...call({ ...head, entries: [`user:${d("1")}`] }),
			...call({ ...head, base: 1, entries: [`assistant:${d("2")}`, `toolResult:${d("3")}`] }),
			// The next process lists the whole transcript again.
			...call({ ...head, entries: resumed }),
		]);
	const report = (resumed: string[]) => cacheReport(sourceOf(resumed), now);
	const mismatched = [`user:${d("1")}`, `assistant:${d("9")}`, `toolResult:${d("3")}`, `user:${d("4")}`];
	const replayed = report(mismatched);
	deepStrictEqual(
		replayed.byCause.map((row) => [row.cause, row.breaks]),
		[
			["replay_mismatch", 1],
			["unattributed", 2],
		],
	);
	strictEqual(replayed.breaks.at(-1)?.firstDivergentSection.display, "message[1]:assistant");
	// The report, and the session DTO ACP's usage update carries, name the replay's breaks and where it departed.
	const fromDto = sessionTelemetry(sourceOf(mismatched)).context.cache?.replayMismatch;
	for (const replay of [replayed.replayMismatch, fromDto])
		deepStrictEqual([replay?.breaks, replay?.firstDivergentSection.display], [1, "message[1]:assistant"]);
	// A resume that only extends the journaled transcript replayed it exactly.
	const exact = [`user:${d("1")}`, `assistant:${d("2")}`, `toolResult:${d("3")}`, `user:${d("4")}`];
	const extended = report(exact);
	deepStrictEqual(
		extended.byCause.map((row) => [row.cause, row.breaks]),
		[["unattributed", 3]],
	);
	strictEqual(extended.replayMismatch, undefined);
	strictEqual(sessionTelemetry(sourceOf(exact)).context.cache?.replayMismatch, undefined);
});

test("a replayed call that only fell short of the engine floor is no break in the report or the session DTO", () => {
	const nextCall = orderedCalls("cache-replay-floor");
	const d = (c: string) => c.repeat(16);
	const call = (cacheRead: number, input: number, structure: NonNullable<CallSettled["cache"]["structure"]>) =>
		nextCall({
			usage: { cacheRead, input },
			cache: { verdict: "partial", rePrefilledTokens: { kind: "unknown", reason: "not-observed" }, structure },
		});
	const head = { system: d("a"), tools: d("b") };
	const floored: SessionSource = sessionOf("cache-replay-floor", [
		...call(6_144, 2_600, { ...head, entries: [`user:${d("1")}`] }),
		...call(6_144, 2_700, { ...head, base: 1, entries: [`assistant:${d("2")}`, `toolResult:${d("3")}`] }),
		...call(8_192, 2_100, {
			...head,
			entries: [`user:${d("1")}`, `assistant:${d("9")}`, `toolResult:${d("3")}`, `user:${d("4")}`],
		}),
	]);
	const report = cacheReport(floored, now);
	deepStrictEqual([report.engineFloor?.[0]?.calls, report.breaks.length], [3, 0]);
	strictEqual(report.replayMismatch, undefined);
	strictEqual(sessionTelemetry(floored).context.cache?.replayMismatch, undefined);
});

test("per-turn index keeps missing, empty and hyphen turnIds distinct across incremental extends and lineage", () => {
	const t0 = Date.UTC(2026, 10, 29, 0, 0, 0);
	const iso = (sec: number) => new Date(t0 + sec * 1000).toISOString();
	const makeCall = (
		sessionId: string,
		turnId: string | undefined,
		start: number,
		settle: number,
		facts: { input: number; usd: number; runId?: string },
	) => {
		const [started, settled] = telemetryCall(sessionId, {
			at: iso(start),
			usage: { input: facts.input, output: 10 },
			usd: facts.usd,
			...(facts.runId ? { role: "worker" } : {}),
		});
		ok(started?.k === "call.started" && settled?.k === "call.settled");
		for (const record of [started, settled]) {
			if (turnId === undefined) delete record.ctx.turnId;
			else record.ctx.turnId = turnId;
			if (facts.runId !== undefined) record.ctx.runId = facts.runId;
		}
		settled.t = iso(settle);
		return { started, settled };
	};
	const missing = makeCall("turn-index", undefined, 1, 2, { input: 100, usd: 0.01 });
	const empty = makeCall("turn-index", "", 3, 4, { input: 200, usd: 0.02 });
	const hyphen = makeCall("turn-index", "-", 5, 6, { input: 300, usd: 0.03 });
	const t1a = makeCall("turn-index", "t1", 4, 5, { input: 400, usd: 0.04 });
	const t1b = makeCall("turn-index", "t1", 8, 9, { input: 500, usd: 0.05 });
	const t2 = makeCall("turn-index", "t2", 2, 3, { input: 600, usd: 0.06 });
	const worker = makeCall("turn-index", "t1", 6, 7, { runId: "run-1", input: 700, usd: 0.07 });
	const runLinked = makeTelemetryRecord(
		"run.linked",
		{ runId: "run-1" },
		{ sessionId: "turn-index", turnId: "t1", agent: { role: "main", id: "turn-index" } },
		{ t: iso(6), mono: 600 },
	);
	const recordsOf = (...pairs: (typeof missing)[]) => pairs.flatMap(({ started, settled }) => [started, settled]);
	const baseRecords = [...recordsOf(missing, empty, hyphen, t1a, t1b, t2), runLinked];
	const runs = new Map([["run-1", journal(recordsOf(worker))]]);
	const sourceOf = (records: readonly TelemetryRecord[]) => sessionOf("turn-index", records, { runs });
	const s0 = sourceOf(baseRecords);
	function assertAttempts(
		session: SessionSource,
		filter: Parameters<typeof callsReport>[1],
		expected: (typeof missing)[],
		scope?: "lineage",
	) {
		deepStrictEqual(
			callsReport(session, filter, now, scope).calls.map((call) => call.attemptId),
			expected.map((pair) => pair.started.data.attemptId),
			JSON.stringify(filter),
		);
	}

	// matches() maps undefined -> "", so turnIds: [""] hits missing + "" (not "-"), while turnIds: ["-"] hits "-" alone.
	assertAttempts(s0, { turnIds: [""] }, [missing, empty]);
	assertAttempts(s0, { turnIds: ["-"] }, [hyphen]);
	// Multi and duplicate turnIds merge in byStart order without duplicating attempts; limit keeps newest.
	assertAttempts(s0, { turnIds: ["t1", "t2", "t1"] }, [t2, t1a, t1b]);
	assertAttempts(s0, { turnIds: ["t1", "t2", "t1"], limit: 2 }, [t1a, t1b]);
	strictEqual(callsReport(s0, { turnIds: [] }, now).matched, 0);
	strictEqual(callRecords(s0, { turnIds: [""] }).length, 4);
	// economyReport with roles: ["worker"] still includes referenced run attempts matching turnIds.
	strictEqual(economyReport(s0, {}, { roles: ["main", "worker"], turnIds: ["t1"] }).total.contributions, 3);
	// attemptInGroup("turn") maps undefined -> "-", so turn "-" hits missing + "-" (not ""), and @turns=- is empty.
	strictEqual(
		quantityOf(factRef({ scope: "own", owner: "turn-index", metric: "calls", group: { by: "turn", key: "-" } }), s0)
			?.display,
		"2",
	);
	strictEqual(turnsSum(s0, ["-"], "calls").display, "2");
	strictEqual(turnsSum(s0, [""], "calls").display, "1");
	deepStrictEqual(
		costReport(s0, "turn", now).groups.map((row) => [row.key, row.calls.display]),
		[
			["", "1"],
			["-", "2"],
			["t1", "3"],
			["t2", "1"],
		],
	);
	const firstToken = (by: "turn" | "turns", key: string) =>
		quantityOf(factRef({ scope: "session", owner: "turn-index", metric: "firstToken", group: { by, key } }), s0);
	deepStrictEqual(firstToken("turns", "-")?.fact, { kind: "unknown", reason: "not-observed" });
	strictEqual(firstToken("turn", "-")?.display, firstToken("turns", "t2,-")?.display);
	strictEqual(turnsSum(s0, ["t1", "t2"], "calls").display, "4");

	// extendAnalysis: settle before start, then late call.started moves startedAt earlier inside t1, plus late tool.settled.
	const outOfOrder = makeCall("turn-index", "t1", 1, 20, { input: 999, usd: 0.09 });
	const s1Records = [...baseRecords, outOfOrder.settled];
	const s1 = sourceOf(s1Records);
	continueSource(s1, s0);
	assertAttempts(s1, { turnIds: ["t1"] }, [t1a, t1b, outOfOrder]);
	const lateTool = makeTelemetryRecord(
		"tool.settled",
		{ tool: ToolNames.Read, outcome: "ok", durationMs: 15, resultBytes: 64 },
		{ ...t1b.started.ctx, callId: t1b.started.data.callId, attemptId: t1b.started.data.attemptId, toolCallId: "tc-1" },
		{ t: iso(21), mono: 2100 },
	);
	const s2Records = [...s1Records, outOfOrder.started, lateTool];
	const s2 = sourceOf(s2Records);
	continueSource(s2, s1);
	deepStrictEqual(callsReport(s2, { turnIds: ["t1"] }, now), callsReport(sourceOf(s2Records), { turnIds: ["t1"] }, now));
	strictEqual(callsReport(s2, { turnIds: ["t1"] }, now).calls[0]?.attemptId, outOfOrder.started.data.attemptId);
	// Rebuild after a failed extend (truncated prefix) matches a cold read.
	const s3Records = s2Records.slice(2);
	const s3 = sourceOf(s3Records);
	continueSource(s3, s2);
	deepStrictEqual(callsReport(s3, { turnIds: [""] }, now), callsReport(sourceOf(s3Records), { turnIds: [""] }, now));

	// Fork lineage: parent owns pt-1, child adds ct-1 and a late call under pt-1, then extends and collides with parent tail.
	const pCall = makeCall("parent-s", "pt-1", 1, 2, { input: 120, usd: 0.01 });
	const cParentTurn = makeCall("child-s", "pt-1", 10, 11, { input: 130, usd: 0.02 });
	const cOwnTurn = makeCall("child-s", "ct-1", 12, 13, { input: 140, usd: 0.03 });
	const parent = { sessionId: "parent-s", turnId: "pt-1", at: iso(9), source: sessionOf("parent-s", recordsOf(pCall)) };
	const childOf = (records: readonly TelemetryRecord[]) => sessionOf("child-s", records, { parent });
	const child0 = childOf(recordsOf(cParentTurn));
	assertAttempts(child0, { turnIds: ["pt-1"] }, [pCall, cParentTurn], "lineage");
	const child1Records = recordsOf(cParentTurn, cOwnTurn);
	const child1 = childOf(child1Records);
	continueSource(child1, child0);
	deepStrictEqual(
		callsReport(child1, { turnIds: ["pt-1", "ct-1"] }, now, "lineage"),
		callsReport(childOf(child1Records), { turnIds: ["pt-1", "ct-1"] }, now, "lineage"),
	);
});
