// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import { validPayload } from "../../src/core/telemetry/events.js";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import type { BudgetAlertPayload, ConfigChangePayload } from "../../src/core/telemetry/live-events.js";
import type { PendingTelemetry } from "../../src/core/telemetry/producer.js";
import { registerTelemetrySink } from "../../src/core/telemetry/producer.js";
import type { ConfigContract } from "../../src/domains/config/index.js";
import {
	type BudgetBlockView,
	type BudgetSpendPricing,
	budgetBlockSpendText,
	budgetRemainingText,
	describeBudgetBlock,
	readBudgetBlock,
	routeCarriesSpendCeiling,
	sessionCeilingReached,
} from "../../src/domains/scheduling/budget.js";
import { createSchedulingBundle } from "../../src/domains/scheduling/extension.js";

it("a held paid request journals one crossing per ceiling and its hold, with the raise that released it (#424)", async () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.limits.sessionCostUsd = 1;
	const listeners: Array<(payload: ConfigChangePayload) => void> = [];
	const config = {
		get: () => settings,
		onChange: (_kind: string, listener: (payload: ConfigChangePayload) => void) => {
			listeners.push(listener);
			return () => {};
		},
	} as unknown as ConfigContract;
	const spent = { usd: 1.25, estimated: false, unpriced: false, ref: null };
	const telemetryContract = { sessionSpend: () => spent, settledSessionSpend: async () => spent };
	const bus = createTelemetryHub();
	const { contract, extension } = createSchedulingBundle({
		bus,
		getContract: (<T>(name: string) =>
			(name === "config" ? config : name === "telemetry" ? telemetryContract : undefined) as T | undefined) as never,
	});
	const records: PendingTelemetry[] = [];
	const release = registerTelemetrySink("budget-session", { enqueue: (record) => Boolean(records.push(record)) });
	const telemetry = {
		sessionId: "budget-session",
		agent: { role: "main" as const, id: "budget-session" },
		callId: "cal_held",
		attemptId: "att_held",
	};
	try {
		await extension.start?.();
		const held = contract.admitPaidRequest?.({ waitForRaise: true, contextTokens: 900, telemetry });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const previous = structuredClone(settings);
		settings.safety.limits.sessionCostUsd = 5;
		const change = {
			diff: { hotReload: ["safety.limits.sessionCostUsd"], nextTurn: [], restartRequired: [] },
			settings,
			previous,
			source: "settings-ui",
		} satisfies ConfigChangePayload;
		for (const listener of listeners) listener(change);
		await held;
		settings.safety.limits.sessionCostUsd = 1;
		await contract.admitPaidRequest?.({ waitForRaise: false, telemetry }).catch(() => undefined);
		// A raise made for this session alone arrives as a session settings change, not a saved one (#434).
		const sessionHeld = contract.admitPaidRequest?.({ waitForRaise: true, telemetry });
		await new Promise((resolve) => setTimeout(resolve, 20));
		const beforeSession = structuredClone(settings);
		settings.safety.limits.sessionCostUsd = 3;
		bus.emit("config.session_changed", {
			...change,
			settings,
			previous: beforeSession,
			sessionId: "budget-session",
			scope: "session",
		});
		await sessionHeld;
		const crossings = records.filter((record) => record.kind === "budget.crossed");
		const holds = records.flatMap((record) => (record.kind === "budget.held" ? [record.data] : []));
		strictEqual(crossings.length, 1, "a crossing is journaled once per ceiling");
		deepStrictEqual(crossings[0]?.data, { level: "over", spendUsd: 1.25, ceilingUsd: 1, contextTokens: 900 });
		strictEqual(crossings[0]?.ctx.callId, "cal_held");
		strictEqual(holds.length, 3);
		const [raised, refused, sessionRaised] = holds;
		strictEqual(raised?.outcome, "raised");
		strictEqual(raised?.raisedToUsd, 5);
		strictEqual(raised?.raisedBy, "settings-ui");
		ok((raised?.waitedMs ?? 0) > 0);
		strictEqual(refused?.outcome, "refused");
		strictEqual(sessionRaised?.raisedToUsd, 3);
		strictEqual(sessionRaised?.raisedBy, "settings-ui");
		ok(records.every((record) => validPayload(record.kind, record.data)));
	} finally {
		release();
		await extension.stop?.();
	}
});

it("a ceiling stop names estimated or partly unpriced spend as it was priced, and an older stop as before (#434 §6.3)", async () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.limits.sessionCostUsd = 1;
	const config = { get: () => settings, onChange: () => () => {} } as unknown as ConfigContract;
	const summary = { knownUsd: 1.25, hasEstimated: true, hasUnknown: false, allKnownFree: false, calls: 3 };
	const spend = () => ({
		usd: summary.knownUsd,
		estimated: summary.hasEstimated,
		unpriced: summary.hasUnknown,
		ref: null,
	});
	const telemetryContract = { sessionSpend: spend, settledSessionSpend: async () => spend() };
	const { contract, extension } = createSchedulingBundle({
		bus: createTelemetryHub(),
		getContract: (<T>(name: string) =>
			(name === "config" ? config : name === "telemetry" ? telemetryContract : undefined) as T | undefined) as never,
	});
	const records: PendingTelemetry[] = [];
	const release = registerTelemetrySink("priced-session", { enqueue: (record) => Boolean(records.push(record)) });
	const telemetry = {
		sessionId: "priced-session",
		agent: { role: "main" as const, id: "priced-session" },
		callId: "cal_priced",
		attemptId: "att_priced",
	};
	try {
		await extension.start?.();
		const blocks: BudgetAlertPayload[] = [];
		const stop = (options: { additionalUsd?: number; additionalPricing?: BudgetSpendPricing } = {}) =>
			contract
				.admitPaidRequest?.({ waitForRaise: false, onBlocked: (block) => blocks.push(block), telemetry, ...options })
				.then(
					() => "admitted",
					(error: Error) => error.message,
				);
		ok((await stop())?.includes("session priced spend ~$1.25 est reached the $1.00 ceiling"));
		ok(
			describeBudgetBlock(readBudgetBlock(blocks[0]) as BudgetBlockView).text.startsWith(
				"[budget] Session priced spend ~$1.25 est of $1.00 ceiling exceeded.",
			),
		);
		summary.hasEstimated = false;
		await stop({ additionalUsd: 0.5, additionalPricing: { estimated: false, unpriced: true } });
		deepStrictEqual(blocks[1]?.pricing, { estimated: false, unpriced: true });
		// Spend so far and the projected cost are separate fields; the stop compares and names both (#434).
		strictEqual(blocks[1]?.currentUsd, 1.25);
		strictEqual(blocks[1]?.projectedUsd, 0.5);
		strictEqual(
			budgetBlockSpendText(readBudgetBlock(blocks[1]) as BudgetBlockView),
			"$1.75 +? of $1.00 ceiling (~$0.50 est pending)",
		);
		// A stop that carries no pricing names its spend without a mark.
		const { pricing: _, projectedUsd: _projected, ...unmarked } = blocks[1] as BudgetAlertPayload;
		strictEqual(budgetBlockSpendText(readBudgetBlock(unmarked) as BudgetBlockView), "$1.25 of $1.00 ceiling");
		ok(records.every((record) => validPayload(record.kind, record.data)));
	} finally {
		release();
		await extension.stop?.();
	}
});

it("the session budget a spend leaves carries the spend's estimate, and an unpriced part makes it an upper bound (#434 §6.3)", () => {
	strictEqual(budgetRemainingText(5, 1.25, undefined), "$3.75");
	strictEqual(budgetRemainingText(5, 1.25, { estimated: false, unpriced: false }), "$3.75");
	strictEqual(budgetRemainingText(5, 1.25, { estimated: true, unpriced: false }), "~$3.75 est");
	strictEqual(budgetRemainingText(5, 1.25, { estimated: false, unpriced: true }), "at most $3.75");
	strictEqual(budgetRemainingText(5, 1.25, { estimated: true, unpriced: true }), "at most ~$3.75 est");
});

it("subscription-funded routes carry no USD spend ceiling while pay-per-token routes still enforce it", async () => {
	for (const runtime of ["anthropic-max", "claude-sdk", "claude-code", "openai-codex", "codex-cli", "copilot-sdk"]) {
		strictEqual(routeCarriesSpendCeiling({ runtime, pricedBy: "catalog" }), false, runtime);
		strictEqual(sessionCeilingReached(50, 5, { runtime, pricedBy: "catalog" }), false, runtime);
	}
	const monthlyPool = {
		status: "declared" as const,
		poolId: "seat",
		pool: { scheme: "declared" as const, fee: { amount: 20, currency: "USD", period: "month" as const } },
	};
	strictEqual(
		routeCarriesSpendCeiling({
			runtime: { id: "openai-compat", tier: "protocol", auth: "api-key" },
			funding: monthlyPool,
		}),
		false,
	);
	// Unverified detected pools and explicit unknown resolutions must not bypass the spend ceiling.
	strictEqual(
		routeCarriesSpendCeiling({
			runtime: { id: "openai-compat", tier: "protocol", auth: "api-key" },
			definitions: { oauth: { scheme: "detected" } },
			binding: {
				pool: "oauth",
				detection: { signal: "oauth-login", loginStamp: "a".repeat(64), verifiedAt: "2026-11-30T00:00:00.000Z" },
			},
		}),
		true,
	);
	strictEqual(
		routeCarriesSpendCeiling({
			runtime: { id: "openai-compat", tier: "protocol", auth: "api-key" },
			funding: { status: "unknown", reason: "login-changed" },
			definitions: { pro: monthlyPool.pool },
			binding: { pool: "pro" },
		}),
		true,
	);
	strictEqual(
		routeCarriesSpendCeiling({
			runtime: { id: "anthropic", tier: "cloud", auth: "api-key" },
			pricedBy: "catalog",
		}),
		true,
	);
	strictEqual(
		routeCarriesSpendCeiling({
			runtime: { id: "openrouter", tier: "cloud", auth: "api-key" },
			pricedBy: "none",
			reportsCallCost: true,
		}),
		true,
	);

	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.safety.limits.sessionCostUsd = 1;
	settings.funding = {
		pro: { scheme: "declared", fee: { amount: 20, currency: "USD", period: "month" } },
	};
	settings.connections = [
		{ id: "codex-seat", runtime: "openai-codex", defaultModel: "gpt-6-luna" },
		{ id: "declared-seat", runtime: "openai-compat", url: "http://127.0.0.1:4000", funding: { pool: "pro" } },
		{ id: "api-paid", runtime: "anthropic", defaultModel: "claude-sonnet-5-5" },
	];
	settings.chat.connection = "codex-seat";
	const config = { get: () => settings, onChange: () => () => {} } as unknown as ConfigContract;
	const spent = { usd: 25, estimated: false, unpriced: false, ref: null };
	const telemetryContract = { sessionSpend: () => spent, settledSessionSpend: async () => spent };
	const bus = createTelemetryHub();
	const { contract, extension } = createSchedulingBundle({
		bus,
		getContract: (<T>(name: string) =>
			(name === "config" ? config : name === "telemetry" ? telemetryContract : undefined) as T | undefined) as never,
	});
	const mainTelemetry = {
		sessionId: "sub-session",
		agent: { role: "main" as const, id: "sub-session" },
		callId: "cal_sub",
		attemptId: "att_sub",
	};
	try {
		await extension.start?.();
		let blocked = 0;
		// Subscription chat route admits without holding or alerting even well past sessionCostUsd.
		await contract.admitPaidRequest?.({
			waitForRaise: false,
			telemetry: mainTelemetry,
			onBlocked: () => {
				blocked += 1;
			},
		});
		strictEqual(blocked, 0);
		strictEqual(contract.preflight({ runtime: "openai-codex", pricedBy: "catalog" }).verdict, "under");
		strictEqual(contract.preflight({ runtime: "openai-codex", pricedBy: "catalog" }).ceilingUsd, 0);

		// Declared monthly funding pool on an otherwise API-key runtime also carries no spend ceiling.
		settings.chat.connection = "declared-seat";
		await contract.admitPaidRequest?.({ waitForRaise: false, telemetry: mainTelemetry });

		// Compaction overriding chat onto a paid connection still enforces the spend ceiling.
		settings.chat.connection = "codex-seat";
		settings.context.compaction.model = "api-paid/claude-sonnet-5-5";
		let compactionRefused: unknown;
		await contract
			.admitPaidRequest?.({
				waitForRaise: false,
				telemetry: { ...mainTelemetry, agent: { role: "compaction", id: "sub-session" } },
			})
			.catch((err) => {
				compactionRefused = err;
			});
		ok(compactionRefused instanceof Error && compactionRefused.message.includes("safety.limits.sessionCostUsd"));
		delete settings.context.compaction.model;

		// Enqueuing a subscription worker run emits no spurious budget alert, while a paid worker run still does.
		const alerts: BudgetAlertPayload[] = [];
		const offAlert = bus.subscribe("budget.alerted", (alert) => {
			alerts.push(alert);
		});
		try {
			bus.emit("run.enqueued", {
				runId: "run_sub",
				agentId: "coder",
				requestOrigin: "user",
				connectionId: "codex-seat",
				wireModelId: "gpt-6-luna",
				runtimeId: "openai-codex",
				runtimeKind: "http",
			} as never);
			strictEqual(alerts.length, 0);
			bus.emit("run.enqueued", {
				runId: "run_paid",
				agentId: "coder",
				requestOrigin: "user",
				connectionId: "api-paid",
				wireModelId: "claude-sonnet-5-5",
				runtimeId: "anthropic",
				runtimeKind: "http",
			} as never);
			strictEqual(alerts.length, 1);
		} finally {
			offAlert();
		}

		// Switching to a pay-per-token API route enforces the ceiling.
		settings.chat.connection = "api-paid";
		let refused: unknown;
		await contract.admitPaidRequest?.({ waitForRaise: false, telemetry: mainTelemetry }).catch((err) => {
			refused = err;
		});
		ok(refused instanceof Error && refused.message.includes("safety.limits.sessionCostUsd"));
	} finally {
		await extension.stop?.();
	}
});
