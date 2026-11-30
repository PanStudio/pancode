// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { describe, it, type TestContext } from "node:test";
import { setImmediate as nextLoop } from "node:timers/promises";
import {
	classifyRecoveryFailure,
	DEFAULT_RETRY_SETTINGS,
	isRateLimitErrorMessage,
	isRetryableErrorMessage,
	RATE_LIMIT_WAIT_BUDGET_MS,
	retryWaitCause,
	statedRetryWaitMs,
} from "../../src/domains/session/retry.js";
import type { RetryStatusPayload, TurnRecoveryDeps } from "../../src/session-control/turn-recovery.js";
import { createTurnRecovery } from "../../src/session-control/turn-recovery.js";
import { type AgentRuntime, createTurnState } from "../../src/session-control/turn-state.js";

const RATE_LIMITED = "429 rate_limit_error: This request would exceed your rate limit";

async function run(
	c: TestContext,
	input: {
		yolo: boolean;
		errorMessage?: string;
		runtimeId?: string;
		retryAfterSeconds?: number;
		failingContinues: number;
	},
) {
	c.mock.timers.enable({ apis: ["setTimeout"] });
	let clock = 0;
	c.mock.method(performance, "now", () => clock);
	const errorMessage = input.errorMessage ?? RATE_LIMITED;
	const failure = (): Record<string, unknown> => ({
		role: "assistant",
		content: [],
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
		...(input.retryAfterSeconds === undefined
			? {}
			: { anthropicResponse: { retryAfterSeconds: input.retryAfterSeconds } }),
	});
	let continues = 0;
	const runtime = {
		runtimeId: input.runtimeId ?? "anthropic-max",
		runtimeResolution: { contextWindowDetails: { effectiveContextWindow: 131072 } },
		agent: {
			state: { messages: [] as unknown[], errorMessage: undefined as string | undefined },
			async continue() {
				continues++;
				this.state.messages.push(
					continues <= input.failingContinues
						? failure()
						: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", timestamp: Date.now() },
				);
			},
		},
	} as unknown as AgentRuntime;
	const state = createTurnState();
	const statuses: RetryStatusPayload[] = [];
	const recovery = createTurnRecovery({
		state,
		isYolo: () => input.yolo,
		turnIdentity: () => state,
		persistence: { appendRetryStatus() {}, wasPersisted: () => true } as unknown as TurnRecoveryDeps["persistence"],
		context: {} as unknown as TurnRecoveryDeps["context"],
		retrySettings: () => DEFAULT_RETRY_SETTINGS,
		markPersistedUserEcho: async (_text, prompt) => prompt(),
		emitRetryStatus: (status) => {
			statuses.push(status);
		},
		emitFailureMessage() {},
		emitNotice() {},
	});
	let done = false;
	let handled: boolean | undefined;
	void recovery
		.runTransientRetryChain(runtime, "request", {
			stopReason: "error",
			errorMessage,
			message: failure() as never,
		})
		.then((value) => {
			handled = value;
			done = true;
		});
	for (let tick = 0; !done && tick < 10_000; tick++) {
		await nextLoop();
		clock += 1000;
		c.mock.timers.tick(1000);
	}
	ok(done, "the ladder settled");
	const delays = statuses.filter((status) => status.phase === "scheduled").map((status) => status.delayMs ?? 0);
	return { continues, delays, state, handled, phases: statuses.map((status) => status.phase) };
}

describe("rate limit ladder at yolo (#445)", () => {
	it("keeps retrying a rate limit past maxRetries until an hour of waiting is spent", async (c) => {
		const { continues, delays, state, phases } = await run(c, { yolo: true, failingContinues: 1000 });
		strictEqual(
			delays.reduce((sum, delay) => sum + delay, 0),
			RATE_LIMIT_WAIT_BUDGET_MS,
		);
		ok(continues > DEFAULT_RETRY_SETTINGS.maxRetries);
		strictEqual(phases.at(-1), "exhausted");
		strictEqual(state.continuation.stop?.cause, "retries_exhausted");
	});

	it("waits the provider's Retry-After instead of its own backoff", async (c) => {
		const { continues, delays, phases } = await run(c, { yolo: true, retryAfterSeconds: 120, failingContinues: 0 });
		deepStrictEqual(delays, [120_000]);
		strictEqual(continues, 1);
		strictEqual(phases.at(-1), "recovered");
	});

	it("stops without another attempt on a Retry-After past the budget", async (c) => {
		const { continues, delays, state } = await run(c, { yolo: true, retryAfterSeconds: 7200, failingContinues: 1000 });
		deepStrictEqual(delays, []);
		strictEqual(continues, 0);
		strictEqual(state.continuation.stop?.cause, "wait_past_budget");
	});

	it("leaves other autonomy levels on the short ladder", async (c) => {
		const { continues, delays } = await run(c, { yolo: false, failingContinues: 1000 });
		deepStrictEqual(delays, [2000, 4000, 8000]);
		strictEqual(continues, 3);
	});

	it("keeps pay-per-token quota terminal at yolo", async (c) => {
		const { continues, delays, state } = await run(c, {
			yolo: true,
			runtimeId: "openai",
			errorMessage: "429 insufficient_quota: You exceeded your current quota",
			failingContinues: 1000,
		});
		strictEqual(continues, 0);
		deepStrictEqual(delays, []);
		strictEqual(state.continuation.stop, null);
	});

	it("backs off and pauses cleanly on subscription runtime quota and rate-limit signals", async (c) => {
		for (const runtimeId of ["anthropic-max", "openai-codex", "copilot-sdk", "claude-sdk"]) {
			const quotaMsg = "Usage limit reached. Resets in 90s.";
			const classified = classifyRecoveryFailure({ runtimeId, message: quotaMsg, status: 429 });
			strictEqual(classified.kind, "transient-provider", runtimeId);
			strictEqual(retryWaitCause(classified), "rate-limit", runtimeId);
			strictEqual(isRetryableErrorMessage(quotaMsg, runtimeId), true, runtimeId);
			strictEqual(isRateLimitErrorMessage(quotaMsg, runtimeId), true, runtimeId);
			strictEqual(statedRetryWaitMs(null, quotaMsg, runtimeId), 90_000, runtimeId);
		}
		const now = Date.parse("2026-11-30T12:00:00.000Z");
		strictEqual(
			statedRetryWaitMs(
				{ api: "openai-codex-responses" },
				"You exceeded your current quota; resets at 2026-11-30T12:02:00.000Z",
				undefined,
				now,
			),
			120_000,
		);
		// Content filters and local OS limits remain terminal on subscription runtimes; unit boundaries hold.
		strictEqual(
			classifyRecoveryFailure({
				runtimeId: "openai-codex",
				message: "provider content filter refused the response (content_filter): usage limit",
			}).kind,
			"terminal-provider",
		);
		strictEqual(
			classifyRecoveryFailure({ runtimeId: "anthropic-max", message: "inotify watch usage limit reached" }).kind,
			"terminal-provider",
		);
		strictEqual(statedRetryWaitMs(null, "Rate limit hit; please retry in 5 more seconds", "anthropic-max"), 5_000);
		const paused = await run(c, {
			yolo: false,
			runtimeId: "anthropic-max",
			errorMessage: "429 insufficient_quota: You exceeded your current quota",
			failingContinues: 1,
		});
		deepStrictEqual(paused.delays, [2000, 4000]);
		strictEqual(paused.continues, 2);
		strictEqual(paused.phases.at(-1), "recovered");
	});

	it("waits out a litellm rate limit only at yolo", async (c) => {
		const atYolo = await run(c, { yolo: true, runtimeId: "litellm", retryAfterSeconds: 60, failingContinues: 0 });
		strictEqual(atYolo.continues, 1);
		c.mock.timers.reset();
		c.mock.restoreAll();
		const attended = await run(c, { yolo: false, runtimeId: "litellm", failingContinues: 0 });
		strictEqual(attended.continues, 0);
	});

	// An overloaded 503 names no rate limit: it once waited out the whole hour at maxDelayMs, 425 calls at 200 ms (M-9).
	for (const errorMessage of [
		"503 service unavailable",
		'503: {"message":"fixture overloaded","type":"server_error"}',
	]) {
		it(`does not wait on a transient failure that is not a rate limit: ${errorMessage}`, async (c) => {
			const { continues, delays, state } = await run(c, { yolo: true, errorMessage, failingContinues: 1000 });
			deepStrictEqual(delays, [2000, 4000, 8000]);
			strictEqual(continues, 3);
			strictEqual(state.continuation.stop?.cause, "retries_exhausted");
		});
	}
});
