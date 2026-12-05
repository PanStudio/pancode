// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import { runInNewContext } from "node:vm";
import { formatDuration, formatTime, serverClock } from "../client/api/clock.js";
import { budgetBannerView, raiseSettingWrite, settingsHref } from "../client/chat/budget-model.js";
import { taskOverview } from "../client/chat/overview-model.js";
import { readoutAnnouncement, readoutChips } from "../client/chat/readouts-model.js";
import {
	chipFigures,
	contextFigure,
	quotaCards,
	quotaChip,
	sessionSpend,
	usageReadable,
	usageRows,
	usageSummary,
	usageTotals,
} from "../client/chat/session-usage-model.js";
import { metricsScopeNote, recordedSessionsLabel, sessionTitle } from "../client/pages/metrics-scope-model.js";
import { usageCacheEvidence } from "../client/pages/usage-insights-model.js";
import { BARS_CAVEAT, economyView, usageLabel, usageView } from "../client/pages/usage-model.js";
import { countText, explanationView } from "../client/telemetry/quantity-model.js";
import type { AgentCapabilities } from "../contracts/capabilities.js";
import type { SessionReadouts } from "../contracts/readouts.js";
import type { UsageReport } from "../contracts/reports.js";
import type { SessionSnapshot } from "../contracts/sessions.js";
import type { SessionUsage } from "../contracts/usage.js";
import type { ExplanationV1 } from "../contracts/wire.js";

const usageReport = (
	facts: UsageReport["facts"],
	opportunities: UsageReport["opportunities"] = [],
	window: { from: string; to: string } = { from: "2026-08-21", to: "2026-09-20" },
): UsageReport => ({
	schema: "experimental",
	workspaceId: "0".repeat(32),
	windowDays: 30,
	from: window.from,
	to: window.to,
	facts,
	opportunities,
});

/** A read-model quantity as the CLI emits it; `known: false` is a fact with no measured part. */
const readModelQuantity = (
	display: string,
	measured: number,
	unknownCount = 0,
	known = true,
	ref = "repo:all-30d#total",
) => ({
	fact: {
		measured,
		estimated: 0,
		unknownCount,
		absentCount: 0,
		coverage: { measured: known ? 1 : 0, estimated: 0, unknown: unknownCount },
	},
	display,
	ref,
});

describe("budget-model", () => {
	const stop = {
		currentDisplay: "$5.00",
		ceilingDisplay: "$5.00",
		raiseDisplay: "$5.50",
		level: "at" as const,
		currentUsd: 5.0008,
		ceilingUsd: 5,
		contextTokens: 12345,
		raiseToUsd: 5.5009,
		setting: "safety.limits.sessionCostUsd",
	};

	test("the ceiling banner names the spend, the ceiling, the parked request and the one-click raise", () => {
		const view = budgetBannerView(stop, { raisedTo: null, error: null }, true);
		assert.equal(view.tone, "warn");
		assert.match(view.title, /paused at the session cost ceiling/u);
		assert.match(view.detail, /\$5\.00 of \$5\.00/u);
		assert.match(view.detail, /12,345 context tokens/u);
		assert.match(view.detail, /safety\.limits\.sessionCostUsd/u);
		assert.deepEqual(view.raise, {
			label: "Raise ceiling to $5.50",
			path: "safety.limits.sessionCostUsd",
			value: "5.5009",
		});
		assert.deepEqual(raiseSettingWrite(stop), { path: "safety.limits.sessionCostUsd", value: "5.5009" });
		assert.equal(settingsHref(stop), "/settings/advanced?q=sessionCostUsd");
		const over = budgetBannerView({ ...stop, level: "over", contextTokens: null }, { raisedTo: null, error: null }, true);
		assert.match(over.title, /above the session cost ceiling/u);
		assert.doesNotMatch(over.detail, /context tokens/u);
	});

	test("after the raise is written the banner says so, and a refused write keeps the raise on offer", () => {
		const raised = budgetBannerView(stop, { raisedTo: "5.5009", error: null }, true);
		assert.equal(raised.tone, "quiet");
		assert.match(raised.title, /raised to \$5\.50/u);
		assert.equal(raised.raise, null);
		const refused = budgetBannerView(stop, { raisedTo: null, error: "Set by the project layer." }, true);
		assert.equal(refused.tone, "warn");
		assert.match(refused.detail, /not saved: Set by the project layer\./u);
		assert.ok(refused.raise);
	});

	test("a raise promises a resume only while the turn that hit the ceiling is still running", () => {
		assert.equal(
			budgetBannerView(stop, { raisedTo: "1", error: null }, true).detail,
			"PanCode resumes the paused request within a second.",
		);
		assert.equal(
			budgetBannerView(stop, { raisedTo: "1", error: null }, false).detail,
			"The new ceiling applies to your next message.",
		);
		assert.equal(
			budgetBannerView(stop, { raisedTo: null, error: null }, false).detail,
			budgetBannerView(stop, { raisedTo: null, error: null }, true).detail,
			"before a raise the text does not depend on the turn",
		);
	});

	test("server displays retain sub-cent precision and stops without them never invent a money display", () => {
		const view = budgetBannerView(
			{ ...stop, currentDisplay: "$0.0012", ceilingDisplay: "$0.0010" },
			{ raisedTo: null, error: null },
			true,
		);
		assert.match(view.detail, /\$0\.0012 of \$0\.0010/u);
		const { currentDisplay: _current, ceilingDisplay: _ceiling, raiseDisplay: _raise, ...bare } = stop;
		const old = budgetBannerView(bare, { raisedTo: null, error: null }, true);
		assert.match(old.detail, /not measured of not measured/u);
		assert.equal(old.raise?.label, "Raise ceiling");
	});
});

describe("clock-duration", () => {
	// A countdown read "stops in 9m 60s": minutes were floored and seconds rounded on their own.
	test("a duration never shows sixty seconds; it carries into the next unit", () => {
		assert.equal(formatDuration(599_600), "10m 0s");
		assert.equal(formatDuration(59_960), "1m 0s");
		assert.equal(formatDuration(119_499), "1m 59s");
		assert.equal(formatDuration(9_960), "10s");
	});

	test("durations keep their existing precision elsewhere", () => {
		assert.equal(formatDuration(0), "0ms");
		assert.equal(formatDuration(999.4), "999ms");
		assert.equal(formatDuration(1_234), "1.2s");
		assert.equal(formatDuration(12_345), "12s");
		assert.equal(formatDuration(61_000), "1m 1s");
		assert.equal(formatDuration(Number.NaN), "0ms");
	});
});

describe("metrics-scope-model", () => {
	const tasks = [
		{ id: "seeded-1", title: "Survey renamed R2" },
		{ id: "seeded-2", title: "Calibrate" },
		{ id: "fresh-1", title: "New work" },
	];

	test("recorded sessions are named by their task's title, the id only when no task lists them", () => {
		const titles = new Map(tasks.map((task) => [task.id, task.title]));
		assert.equal(sessionTitle("seeded-1", titles), "Survey renamed R2");
		assert.equal(sessionTitle("0123456789abcdef", titles), "0123456789ab");
	});

	test("the scope note names the tasks the metrics leave out and says why", () => {
		assert.equal(
			metricsScopeNote({ recorded: ["seeded-1", "seeded-2", "fresh-1"], recordedCount: 3, tasks, project: true }),
			"Covers all of this project's 3 sessions.",
		);
		const missing = metricsScopeNote({ recorded: ["seeded-1", "seeded-2"], recordedCount: 2, tasks, project: true });
		assert.match(missing ?? "", /^Covers 2 of this project's 3 sessions\. Not counted.*“New work”\.$/u);
		const older = metricsScopeNote({ recorded: ["seeded-1"], recordedCount: 5, tasks, project: false });
		assert.match(older ?? "", /^Shows the 1 most recent of 5 recorded sessions\./u);
		assert.equal(metricsScopeNote({ recorded: [], recordedCount: 0, tasks: [], project: true }), null);
		assert.equal(
			metricsScopeNote({
				recorded: ["seeded-1", "seeded-2", "fresh-1", "0123456789abcdef"],
				recordedCount: 4,
				tasks,
				project: true,
			}),
			"Covers all of this project's 3 sessions. 1 more recorded session is not in the session list, so it is named by id.",
		);
	});

	test("metrics read for one task never count the project's other tasks as missing", () => {
		assert.equal(
			metricsScopeNote({ recorded: ["seeded-1"], recordedCount: 1, tasks, project: false, session: "seeded-1" }),
			null,
		);
		assert.equal(
			metricsScopeNote({ recorded: [], recordedCount: 0, tasks, project: false, session: "fresh-1" }),
			"PanCode has no usage record for this session yet.",
		);
	});

	test("the header count reads whole or as the most recent share", () => {
		assert.equal(recordedSessionsLabel(1, 1), "1 recorded session");
		assert.equal(recordedSessionsLabel(3, 3), "3 recorded sessions");
		assert.equal(recordedSessionsLabel(3, 8), "3 most recent of 8 recorded sessions");
	});
});

describe("readouts-model", () => {
	const NONE: SessionReadouts = { autonomy: null, throughput: null, skills: null, retry: null };
	const YOLO = {
		level: "yolo",
		confinement: "contained",
		osSandbox: true,
		label: "YOLO · contained",
		tone: "warning",
		window: { display: "3/600 calls", tone: "neutral", halted: false },
	} as const;
	const LIVE: SessionReadouts = {
		autonomy: YOLO,
		throughput: { display: "42 tok/s", estimated: false, flowing: false },
		skills: { names: ["review", "release"], display: "skills review, release" },
		retry: { phase: "waiting", active: true, display: "provider retry 1/3 in 4s" },
	};

	test("no readouts, or only nulls, is no chip at all", () => {
		assert.deepEqual(readoutChips(undefined, true), []);
		assert.deepEqual(readoutChips(NONE, true), []);
	});

	test("contained yolo shows its label then its window, in the engine's words", () => {
		const chips = readoutChips({ ...NONE, autonomy: YOLO }, false);
		assert.deepEqual(
			chips.map((chip) => chip.text),
			["YOLO · contained", "3/600 calls"],
		);
		assert.deepEqual(
			chips.map((chip) => chip.tone),
			["warn", "neutral"],
		);
	});

	test("a halted window is a YOLO paused chip carrying the engine's reason", () => {
		const halted = {
			...YOLO,
			window: { display: "600/600 calls", tone: "warning", halted: true, haltDetail: "the call limit was reached" },
		} as const;
		const pause = readoutChips({ ...NONE, autonomy: halted }, false).find((chip) => chip.key === "window");
		assert.equal(pause?.text, "YOLO paused");
		assert.equal(pause?.title, "the call limit was reached");
		assert.equal(pause?.tone, "warn");
	});

	test("an unconfined error-toned yolo maps to fail", () => {
		const unconfined = { ...YOLO, confinement: "unconfined", tone: "error", label: "YOLO · unconfined" } as const;
		assert.equal(readoutChips({ ...NONE, autonomy: unconfined }, false)[0]?.tone, "fail");
	});

	test("the rate and the retry belong to a running turn; yolo and skills do not", () => {
		assert.deepEqual(
			readoutChips(LIVE, false).map((chip) => chip.key),
			["autonomy", "window", "skills"],
		);
		const running = readoutChips(LIVE, true);
		assert.deepEqual(
			running.map((chip) => chip.key),
			["autonomy", "window", "throughput", "skills", "retry"],
		);
		assert.equal(running.find((chip) => chip.key === "throughput")?.dim, true, "a stalled rate is dimmed, not hidden");
		assert.equal(running.find((chip) => chip.key === "skills")?.title, "review, release");
		assert.equal(readoutAnnouncement(running), "provider retry 1/3 in 4s", "the rate never speaks");
	});
});

describe("recovery-cache", () => {
	test("recovery upgrade replaces only owned caches and never caches API or external requests", async () => {
		const source = await readFile(new URL("../client/public/sw.js", import.meta.url), "utf8");
		// The worker bumps its cache version with each recovery asset change, so read the current name from it.
		const cacheName = /const cacheName = "(pancode-recovery-v\d+)";/.exec(source)?.[1];
		assert.ok(cacheName);
		const listeners = new Map<string, (event: Record<string, unknown>) => void>();
		const stores = new Map<string, string[]>([
			["pancode-recovery-v2", ["/offline.html", "/icon-192.png"]],
			["another-app", ["/unrelated"]],
		]);
		const caches = {
			async open(name: string) {
				return {
					async addAll(paths: string[]) {
						stores.set(name, paths);
					},
				};
			},
			async keys() {
				return [...stores.keys()];
			},
			async delete(name: string) {
				return stores.delete(name);
			},
			async match(path: string) {
				return [...stores.values()].some((paths) => paths.includes(path)) ? new Response(path) : undefined;
			},
		};
		runInNewContext(source, {
			URL,
			Response,
			caches,
			fetch: async () => {
				throw new Error("Offline");
			},
			self: {
				location: { origin: "http://127.0.0.1:4419" },
				addEventListener: (name: string, callback: (event: Record<string, unknown>) => void) =>
					listeners.set(name, callback),
				async skipWaiting() {},
				clients: { async claim() {} },
			},
		});
		for (const phase of ["install", "activate"]) {
			let work: Promise<unknown> | undefined;
			listeners.get(phase)?.({
				waitUntil: (promise: Promise<unknown>) => {
					work = promise;
				},
			});
			await work;
		}
		assert.equal(stores.has("pancode-recovery-v2"), false);
		assert.equal(stores.has("another-app"), true);
		assert.deepEqual(
			[...(stores.get(cacheName) ?? [])],
			["/offline.html", "/offline.css", "/offline.js", "/icon-192.png"],
		);
		for (const [url, method] of [
			["http://127.0.0.1:4419/api/sessions?token=private", "GET"],
			["https://pancode.dev/docs.html", "GET"],
			["http://127.0.0.1:4419/api/settings", "POST"],
		]) {
			let intercepted = false;
			listeners.get("fetch")?.({
				request: { url, method, mode: "navigate" },
				respondWith: () => {
					intercepted = true;
				},
			});
			assert.equal(intercepted, false, url);
		}
		let recovery: Promise<Response> | undefined;
		listeners.get("fetch")?.({
			request: { url: "http://127.0.0.1:4419/", method: "GET", mode: "navigate" },
			respondWith: (response: Promise<Response>) => {
				recovery = response;
			},
		});
		assert.ok(recovery);
		assert.equal(await (await recovery).text(), "/offline.html");
	});
});

describe("session-usage-model", () => {
	const partial = (measured: number) => ({
		display: `≥${measured.toLocaleString("en-US")} (1 call unknown)`,
		fact: {
			measured,
			estimated: 0,
			unknownCount: 1,
			absentCount: 0,
			coverage: { measured: 6, estimated: 0, unknown: 1 },
		},
	});
	const unreported = {
		display: "unknown (7 calls unknown)",
		fact: {
			measured: 0,
			estimated: 0,
			unknownCount: 7,
			absentCount: 0,
			coverage: { measured: 0, estimated: 0, unknown: 7 },
		},
	};

	const telemetry = {
		session: {
			totals: {
				tokens: {
					display: "≥5,120 (1 call unknown)",
					ref: "session:s1#total",
					fact: { measured: 5120, estimated: 0, coverage: { measured: 6, estimated: 0, unknown: 1 } },
				},
				usd: { display: "$0.42 +?", ref: "session:s1#usd", fact: { kind: "measured", value: 0.42 } },
			},
			own: {
				tokens: {
					input: partial(4000),
					output: partial(1120),
					cacheRead: unreported,
					cacheWrite: unreported,
					reasoning: unreported,
					total: partial(5120),
				},
				counts: {
					attempts: {
						fact: {
							measured: 7,
							estimated: 0,
							unknownCount: 0,
							absentCount: 0,
							coverage: { measured: 1, estimated: 0, unknown: 0 },
						},
					},
					calls: { display: "7" },
				},
			},
			overhead: {
				share: { display: "unknown", ref: "session:s1#overhead", fact: { kind: "unknown", reason: "not-observed" } },
			},
		},
		cost: {
			groups: [
				{
					key: "claude-sonnet-5",
					calls: { display: "7" },
					tokens: { display: "≥5,120 (1 call unknown)" },
					usd: { display: "$0.42 +?" },
				},
			],
		},
	} as unknown as NonNullable<SessionUsage["telemetry"]>;

	const quotaWindow = (key: string, used: number | null, resetsAt: string | null = null) => ({
		key,
		label: `${key} window`,
		usedPct:
			used === null
				? { fact: { kind: "unknown", reason: "not reported" }, display: "unknown" }
				: { fact: { kind: "measured", value: used, source: "provider" }, display: `${used}%` },
		resetsAt,
	});
	const withQuota = (...windows: ReturnType<typeof quotaWindow>[]) =>
		({
			telemetry,
			telemetryQuota: { providers: [{ provider: "anthropic", stale: false, windows }] },
		}) as unknown as SessionUsage;

	test("the turn overview counts turns and wall time and sums no tokens or cost (#434)", () => {
		const turns = [
			{ status: "succeeded", startedAt: "2026-10-30T10:00:00.000Z", finishedAt: "2026-10-30T10:00:30.000Z", usage: null },
			{ status: "running", startedAt: "2026-10-30T10:01:00.000Z", finishedAt: null, usage: null },
		] as unknown as SessionSnapshot["turns"];
		assert.deepEqual(taskOverview(turns, Date.parse("2026-10-30T10:01:10.000Z")), {
			turns: 2,
			elapsedMs: 40_000,
			running: true,
		});
		// With neither a usage read nor telemetry, a session shows no spend: nothing outside the read model folds one.
		assert.deepEqual(sessionSpend({}), {
			known: { tokens: false, cost: false },
			tokens: null,
			cost: null,
			calls: null,
			source: "none",
			refs: { tokens: null, cost: null, calls: null },
		});
		assert.deepEqual(usageSummary(false, undefined, undefined).totals, []);
	});

	test("the usage view renders the read model displays (#434)", () => {
		const withTelemetry = { telemetry, telemetryQuota: { providers: [] } } as unknown as SessionUsage;
		assert.deepEqual(sessionSpend({ usage: withTelemetry }), {
			known: { tokens: true, cost: true },
			tokens: "≥5,120 (1 call unknown)",
			cost: "$0.42 +?",
			calls: "7",
			source: "telemetry",
			refs: { tokens: "session:s1#total", cost: "session:s1#usd", calls: null },
		});
		assert.deepEqual(usageTotals(withTelemetry), [
			{ label: "Cost", value: "$0.42 +?", factRef: "session:s1#usd" },
			{ label: "Tokens", value: "≥5,120", factRef: "session:s1#total" },
			{ label: "Model calls", value: "7", factRef: null },
		]);
		assert.deepEqual(usageRows(withTelemetry), [
			{
				key: "claude-sonnet-5",
				route: "claude-sonnet-5",
				tokens: "≥5,120 tokens",
				cost: "$0.42 +?",
				calls: "7",
				beside: null,
				refs: { tokens: null, cost: null },
			},
		]);
		// A closed task has no usage read; its cold session fold takes the same place.
		assert.equal(sessionSpend({ cold: telemetry.session }).source, "telemetry");
		const summary = usageSummary(true, withTelemetry, undefined);
		assert.equal(summary.source, "telemetry");
		assert.match(summary.note, /telemetry figures/);
		// Each figure keeps its lower-bound mark; the gaps are said once beside the totals, in /usage's words.
		assert.equal(summary.coverage, "No cache read, cache write or reasoning data · 1 call had no usage data.");
	});

	test("an overhead share nothing reported reads not measured, as every other figure in the pane", () => {
		// Live (gui-r4 #1): the pane said `PanCode overhead unknown` between two `not measured` figures.
		const withTelemetry = { telemetry, telemetryQuota: { providers: [] } } as unknown as SessionUsage;
		assert.deepEqual(usageSummary(true, withTelemetry, undefined).overhead, {
			label: "PanCode overhead",
			value: "not measured",
			factRef: "session:s1#overhead",
		});
		assert.equal(usageSummary(false, undefined, undefined).overhead, null);
	});

	test("the top bar leaves out a figure nobody measured and falls back to the ledger's context percent", () => {
		const unknown = { fact: { kind: "unknown", reason: "not reported" } as never };
		const cold = {
			...telemetry.session,
			totals: { tokens: { ...unknown, display: "unknown" }, usd: { ...unknown, display: "unknown" } },
		} as never;
		assert.deepEqual(chipFigures(sessionSpend({ cold })), { tokens: null, cost: null });
		const withTelemetry = { telemetry, telemetryQuota: { providers: [] } } as unknown as SessionUsage;
		assert.deepEqual(chipFigures(sessionSpend({ usage: withTelemetry })), {
			tokens: "≥5,120 tok",
			cost: "$0.42 +?",
		});
		assert.deepEqual(contextFigure({ ...unknown, display: "unknown" }, "12%"), { text: "12%", fromShare: false });
		assert.deepEqual(contextFigure({ fact: { kind: "measured", value: 0.3 } as never, display: "30%" }, "12%"), {
			text: "30%",
			fromShare: true,
		});
		assert.equal(contextFigure(undefined, null), null);
	});

	test("a quota window with no reported share has no share to draw, and a reported one keeps its own", () => {
		const [card] = quotaCards(withQuota(quotaWindow("five-hour", null), quotaWindow("weekly", 42))).cards;
		assert.deepEqual(
			card?.windows.map((window) => [window.label, window.used, window.share]),
			[
				["five-hour window", "unknown", null],
				["weekly window", "42%", 42],
			],
		);
	});

	test("the quota chip names the fullest window from 80% and turns to failure at 100%", () => {
		assert.equal(quotaChip(undefined), null);
		assert.equal(quotaChip(withQuota(quotaWindow("a", 50), quotaWindow("b", null), quotaWindow("c", 79))), null);
		const chip = quotaChip(withQuota(quotaWindow("a", 50), quotaWindow("b", 86), quotaWindow("c", 91)));
		assert.deepEqual([chip?.text, chip?.tone, chip?.title], ["Quota 91%", "warn", "c window · reset time not reported"]);
		const full = quotaChip(withQuota(quotaWindow("a", 100, "2026-11-14T08:00:00.000Z")));
		assert.equal(full?.tone, "fail");
		assert.match(full?.title ?? "", /^a window · resets \d{4}-\d{2}-\d{2} /u);
	});

	test("the usage read is asked only of a build that names its session, cost and quota methods", () => {
		const telemetryOf = (methods: Record<string, string>) =>
			({ telemetry: { version: 1, methods, update: "_pancode/telemetry/update" } }) as unknown as AgentCapabilities;
		assert.equal(usageReadable(undefined), false);
		assert.equal(usageReadable(telemetryOf({ session: "s" })), false);
		assert.equal(usageReadable(telemetryOf({ session: "s", cost: "c", quota: "q" })), true);
	});
});

describe("trace-formatting", () => {
	test("trace formatting keeps missing counts distinct from zero and adopts server clock once", () => {
		assert.equal(countText(null), "not recorded");
		assert.equal(countText(0), "0");
		assert.equal(countText(1234567), "1,234,567");
		// Rendered in the viewer's zone: noon UTC is still the 11th at UTC-12 and already the 12th at UTC+14.
		assert.match(formatTime("2026-09-11T12:00:00Z"), /^2026-09-1[12] \d{2}:\d{2}:00$/);
		let now = 10000;
		const clock = serverClock(() => now);
		clock.adopt(null);
		clock.adopt(new Date(20000).toUTCString());
		assert.equal(clock.now(), 20000);
		now += 123;
		clock.adopt(new Date(40000).toUTCString());
		assert.equal(clock.now(), 20123);
	});

	test("an explanation reads in the server's words and lists only the contributors it named", () => {
		const explanation = {
			value: {
				fact: {
					measured: 24,
					estimated: 0,
					unknownCount: 1,
					absentCount: 0,
					coverage: { measured: 1, estimated: 0, unknown: 1 },
				},
				display: "≥24 (1 call unknown)",
			},
			coverage: "1 measured, 1 unknown",
			rule: "sum(call.usage.total) over attempts where disposition≠never_sent",
			from: { callIds: ["call-1"], attemptIds: [], runIds: ["run-0"], recordIds: [], omitted: 2 },
		} as unknown as ExplanationV1;
		assert.deepEqual(explanationView(explanation), {
			value: "≥24 (1 call unknown)",
			coverage: "1 measured, 1 unknown",
			rule: "sum(call.usage.total) over attempts where disposition≠never_sent",
			sources: [
				{ label: "Calls", ids: ["call-1"] },
				{ label: "Runs", ids: ["run-0"] },
			],
			omitted: "2 more contributors are not listed.",
		});
	});
});

describe("usage-insights-model", () => {
	test("prompt-cache evidence reads each session's cache report displays", () => {
		const cache = usageCacheEvidence(
			usageReport(
				[
					{
						name: "telemetry-cache",
						values: {
							sessionId: "s1",
							report: {
								kind: "cache",
								sessionId: "s1",
								verdicts: { hot: 4, partial: 1, cold: 1, small: 0, unknown: 0 },
								uncachedPrefill: readModelQuantity("1,200", 1200, 0, true, "repo:all-30d#calls"),
								rePrefilled: readModelQuantity("~800", 800, 0, true, "repo:all-30d#calls"),
								breaks: [{}, {}],
							},
						},
					},
				],
				[],
				{ from: "2026-10-01", to: "2026-10-30" },
			),
		);
		assert.deepEqual(cache.rows, [
			{
				key: "s1",
				session: "s1",
				uncached: "1,200",
				reprocessed: "~800",
				breaks: "2",
				verdicts: "hot: 4 · partial: 1 · cold: 1 · small: 0 · unknown: 0",
			},
		]);
	});
});

describe("usage-model", () => {
	const pricedBy = { provider: 0, "connection-rates": 2, catalog: 0, free: 0, none: 0 };
	const tokens = {
		name: "telemetry-tokens",
		values: {
			tokens: {
				input: readModelQuantity("700", 700),
				output: readModelQuantity("500", 500),
				cacheRead: readModelQuantity("1,000", 1000),
				cacheWrite: readModelQuantity("0", 0),
				cacheWrite1h: readModelQuantity("0", 0),
				reasoning: readModelQuantity("250", 250),
				prompt: readModelQuantity("1,700", 1700),
				total: readModelQuantity("2,200", 2200),
			},
		},
	};
	const cost = (groupBy: "role" | "model", total: Record<string, unknown>, groups: Record<string, unknown>[] = []) => ({
		name: "telemetry-cost",
		values: { groupBy, report: { kind: "cost", scope: { repo: "all", days: 30 }, groupBy, total, groups } },
	});
	const exactTotal = {
		calls: readModelQuantity("12", 12),
		tokens: readModelQuantity("2,200", 2200),
		usd: readModelQuantity("$0.02", 0.02),
		pricedBy,
	};

	test("the window is stated as the report's own two dates", () => {
		assert.equal(usageView(usageReport([])).window, "from 2026-08-21 through 2026-09-20");
		// The CLI sends instants; a window boundary reads as the day, without the clock digits.
		const instants = usageView({
			...usageReport([]),
			from: "2026-08-21T19:08:49.333Z",
			to: "2026-09-20T19:08:49.333Z",
		});
		assert.match(instants.window, /^from \d{4}-\d{2}-\d{2} through \d{4}-\d{2}-\d{2}$/u);
	});

	test("five token bars compare the read model's fields with one another and carry the caveat", () => {
		const view = usageView(usageReport([tokens]));
		assert.deepEqual(
			view.bars.map((bar) => bar.label),
			["Input", "Output", "Cache read", "Cache write", "Reasoning"],
		);
		assert.deepEqual(
			view.bars.map((bar) => bar.value),
			["700", "500", "1,000", "0", "250"],
		);
		// Widths are shares of the largest field, never of the total: these fields overlap.
		assert.deepEqual(
			view.bars.map((bar) => bar.share),
			[0.7, 0.5, 1, 0, 0.25],
		);
		assert.equal(view.barsCaveat, BARS_CAVEAT);
		assert.match(view.barsCaveat, /not additive percentages/u);
	});

	test("a field with nothing observed shows the server's word, and a lower bound draws its known part", () => {
		const view = usageView(
			usageReport([
				{
					name: "telemetry-tokens",
					values: {
						tokens: {
							...tokens.values.tokens,
							cacheRead: readModelQuantity("≥1,000 (1 call unknown)", 1000, 1),
							reasoning: readModelQuantity("unknown (2 calls unknown)", 0, 2, false),
						},
					},
				},
			]),
		);
		const by = new Map(view.bars.map((bar) => [bar.label, bar]));
		assert.equal(by.get("Cache write")?.value, "0");
		assert.equal(by.get("Reasoning")?.value, "not measured");
		assert.equal(by.get("Reasoning")?.share, 0);
		assert.equal(by.get("Cache read")?.share, 1);
		assert.match(view.barsCaveat, /known subtotals/u);
	});

	test("the headline reads the read model's window totals and names an unpriced remainder", () => {
		const view = usageView(
			usageReport([
				cost("role", {
					calls: readModelQuantity("≥14 (1 call unknown)", 14, 1),
					tokens: readModelQuantity("≥2,850 (1 call unknown)", 2850, 1),
					usd: readModelQuantity("$0.03 +?", 0.03, 1),
					pricedBy: { ...pricedBy, none: 1 },
				}),
			]),
		);
		const by = new Map(view.headline.map((figure) => [figure.label, figure]));
		assert.equal(by.get("Tokens")?.value, "≥2,850 (1 call unknown)");
		assert.equal(by.get("Tokens")?.note, "API calls: ≥14 (1 call unknown)");
		assert.equal(by.get("Route price")?.value, "$0.03 +?");
		assert.equal(by.get("Route price")?.note, "Known subtotal; some calls are unpriced");
		assert.match(view.knownSubtotals ?? "", /known subtotals/u);
		assert.equal(usageView(usageReport([cost("role", exactTotal)])).knownSubtotals, null);
	});

	test("an all-free window says it was recorded as free and leaves which rule to the engine's amount", () => {
		const free = { provider: 0, "connection-rates": 0, catalog: 0, free: 3, none: 0 };
		const view = usageView(
			usageReport([cost("role", { ...exactTotal, usd: readModelQuantity("$0.00 free (declared)", 0), pricedBy: free })]),
		);
		const figure = view.headline.find((item) => item.label === "Route price");
		assert.deepEqual([figure?.value, figure?.note], ["$0.00 free (declared)", "Recorded as free"]);
	});

	test("session and run counts retain the read model's canonical display", () => {
		const view = usageView(
			usageReport([
				{ name: "sessions", values: { fact: { kind: "measured", value: 1000, source: "local-count" }, display: "1,000" } },
				{ name: "dispatch-runs", values: { fact: { kind: "measured", value: 0, source: "local-count" }, display: "0" } },
			]),
		);
		const by = new Map(view.headline.map((figure) => [figure.label, figure]));
		assert.equal(by.get("Sessions")?.value, "1,000");
		assert.equal(by.get("Dispatch runs")?.value, "0");
	});

	test("call origins are the label report's groups, in the server's words", () => {
		assert.match(usageView(usageReport([])).originsNote, /were not recorded/u);
		const view = usageView(
			usageReport([
				cost("role", exactTotal, [
					{
						key: "btw",
						calls: readModelQuantity("1", 1),
						tokens: readModelQuantity("40", 40),
						usd: readModelQuantity("$0.00", 0),
						pricedBy,
					},
					{
						key: "main",
						calls: readModelQuantity("9", 9),
						tokens: readModelQuantity("2,000", 2000),
						usd: readModelQuantity("$0.02", 0.02),
						pricedBy,
					},
					{
						key: "worker",
						calls: readModelQuantity("≥2 (1 call unknown)", 2, 1),
						tokens: readModelQuantity("160", 160),
						usd: readModelQuantity("$0.00", 0),
						pricedBy,
					},
				]),
			]),
		);
		assert.deepEqual(
			view.origins.map((origin) => `${origin.label}:${origin.value}`),
			["Side questions:1", "Conversation calls:9", "Worker run calls:≥2 (1 call unknown)"],
		);
		assert.match(view.originsNote, /each run's journal/u);
	});

	test("skills keep the report's order, the read model's rows are claimed, and nothing else is dropped", () => {
		const view = usageView(
			usageReport([
				tokens,
				cost("role", exactTotal),
				cost("model", exactTotal),
				{ name: "skill-activated", values: { skill: "map-codebase", activations: 2 } },
				{ name: "skill-never-activated", values: { skill: "slurm-jobs" } },
				{ name: "memory", values: { approved: 1, pending: 0 } },
			]),
		);
		assert.equal(view.skillsActivated.length, 1);
		assert.deepEqual(view.skillsDormant, ["slurm-jobs"]);
		assert.deepEqual(
			view.rest.map((fact) => fact.label),
			["Memory"],
		);
		assert.deepEqual(view.tables, []);
	});

	test("an unknown fact still reads as words", () => {
		assert.equal(usageLabel("bash-shape"), "Bash shape");
		assert.equal(usageLabel("permission-approval"), "Permission approval");
		assert.equal(usageLabel("unverifiedSuccesses"), "Unverified successes");
	});

	test("a fact recorded many times is one bounded table, and one recorded once stays a card", () => {
		const fact = (name: string, values: Record<string, unknown>) => ({ name, values });
		const view = usageView({
			workspaceId: "w",
			schema: "experimental",
			windowDays: 30,
			from: "2026-01-01T00:00:00.000Z",
			to: "2026-01-31T00:00:00.000Z",
			facts: [
				fact("memory", { approved: 0, pending: 2 }),
				...Array.from({ length: 30 }, (_, index) =>
					fact("session-recall", {
						sessionId: `s${index}`,
						readmittedTokens: null,
						recalls: { tool: 0, operator: index },
					}),
				),
				fact("top-tool", { tool: "read", count: 173, a: 1, b: 2, c: 3, d: 4, e: 5 }),
				fact("top-tool", { tool: "bash", count: 9, a: 1, b: 2, c: 3, d: 4, e: 5 }),
			],
			opportunities: [],
		});
		assert.deepEqual(
			view.rest.map((row) => row.name),
			["memory"],
		);
		const recall = view.tables.find((table) => table.name === "session-recall");
		assert.deepEqual(recall?.columns, ["Session ID", "Readmitted tokens", "Recalls"]);
		assert.deepEqual([recall?.total, recall?.rows.length, recall?.omitted], [30, 24, 6]);
		// Absent is not zero, and a nested record reads as words rather than JSON.
		assert.deepEqual(recall?.rows[3], ["s3", "Not recorded", "tool 0 · operator 3"]);
		const tools = view.tables.find((table) => table.name === "top-tool");
		assert.deepEqual([tools?.columns.length, tools?.omittedColumns, tools?.omitted], [6, 1, 0]);
	});

	test("the economy reads the report's own displays: estimates labelled, unknown neutral, fees once, references as of", () => {
		const sum = (measured: number, estimated: number, unknownCount: number) => ({
			measured,
			estimated,
			unknownCount,
			absentCount: 0,
			coverage: { measured: measured > 0 ? 1 : 0, estimated: estimated > 0 ? 1 : 0, unknown: unknownCount },
		});
		const unknown = { sum: sum(0, 0, 2) };
		const quantities = {
			contributions: 2,
			providerCharge: unknown,
			marginalCharge: { unit: "USD", sum: sum(0, 0.5, 0) },
			seatCredits: { unit: "nano-aiu", sum: sum(3e9, 0, 0) },
			energyKwh: sum(0, 0, 2),
			energyCost: unknown,
			apiEquivalent: { refused: "mixed-unit", units: ["USD", "EUR"] },
			display: {
				extra: "~$0.50 extra",
				providerCharge: "unknown",
				seatCredits: "3 credits",
				energy: "energy unknown",
				apiEquivalent: "API equiv not summed (USD, EUR)",
			},
		};
		const fee = {
			poolId: "team",
			payer: "employer",
			period: { kind: "month", start: "2026-09-01T00:00:00.000Z", end: "2026-10-01T00:00:00.000Z" },
			amount: { kind: "measured", value: 20 },
			currency: "USD",
			evidence: "declared",
			partial: true,
			display: "$20/month declared (partial period)",
		};
		const economy = {
			version: 1,
			total: quantities,
			fees: [fee],
			cash: { currencies: [], unknownCount: 2, display: "unknown" },
			groups: { role: [], model: [], connection: [], pool: [{ ...quantities, key: "team", periods: [] }] },
			references: [
				{ referenceRowId: "openai/gpt-6-luna", asOf: "2026-09-01", basis: "served-model", contributions: 2 },
				{ referenceRowId: "openai/gpt-6-luna", asOf: "2026-09-01", basis: "requested-model", contributions: 1 },
			],
			sources: { attempts: 2, runs: 1, gaps: 0 },
		} as unknown as NonNullable<UsageReport["economy"]>;
		assert.equal(economyView(usageReport([])), null);
		const view = economyView({ ...usageReport([]), economy });
		assert.ok(view);
		assert.deepEqual(
			view.headline.map((figure) => [figure.label, figure.value, figure.tone]),
			[
				["Extra charge", "~$0.50 extra", "estimate"],
				["API equivalent", "API equiv not summed (USD, EUR)", "unknown"],
				["Seat credits", "3 credits", "known"],
				["Local energy", "energy unknown", "unknown"],
				["Cash", "unknown", "unknown"],
			],
		);
		assert.deepEqual(view.pools, [
			{
				pool: "team",
				contributions: "2",
				extra: "~$0.50 extra",
				providerCharge: "unknown",
				apiEquivalent: "API equiv not summed (USD, EUR)",
				seatCredits: "3 credits",
				tone: "estimate",
			},
		]);
		assert.deepEqual(
			view.fees.map((row) => [row.pool, row.payer, row.period, row.value]),
			[["team", "employer", "month from 2026-09-01", "$20/month declared (partial period)"]],
		);
		// One tariff row and date can be both a served-model and a requested-model reference: two rows, two keys.
		assert.deepEqual(view.references, [
			{
				key: "openai/gpt-6-luna:2026-09-01:served-model",
				id: "openai/gpt-6-luna",
				asOf: "2026-09-01",
				basis: "served model",
				contributions: "2 contributions",
			},
			{
				key: "openai/gpt-6-luna:2026-09-01:requested-model",
				id: "openai/gpt-6-luna",
				asOf: "2026-09-01",
				basis: "requested model",
				contributions: "1 contribution",
			},
		]);
		// Cash names what the fold sums; fees are whole-pool, and a provider's gross charge is not cash.
		const cash = view.headline.find((figure) => figure.label === "Cash")?.note ?? "";
		assert.match(cash, /personally/u);
		assert.match(cash, /whole pool's fee, not this workspace's spend/u);
		assert.match(cash, /extra charges and local electricity/u);
		assert.doesNotMatch(cash, /provider charges/u);
		assert.equal(view.sources, "2 attempts · 1 run · 0 gaps");
	});
});
