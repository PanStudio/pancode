// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Problem } from "../contracts/common.js";
import { WorkerHost } from "../server/worker/host.js";
import { PINNED_PROGRAMS } from "./fixtures/programs.js";
import { harness, json } from "./harness/app.js";
import { scratchHome } from "./harness/scratch-home.js";

describe("worker RPC", { concurrency: 4 }, () => {
	test("65 concurrent HTTP reads overflow the 64-call queue with a retryable problem", async (t) => {
		const h = await harness({ readDelayMs: 20 }, { lanes: "reads" });
		t.after(h.close);
		const replies = await Promise.all(Array.from({ length: 65 }, () => h.request("/api/programs")));
		const refused = replies.filter((response) => response.status === 503);
		assert.ok(refused.length >= 1);
		for (const response of refused) {
			assert.equal((await json(response, Problem)).code, "unavailable");
			assert.equal(response.headers.get("Retry-After"), "1");
		}
		assert.equal(replies.filter((response) => response.status === 200).length, 64);
	});

	describe("single-lane WorkerHost scheduling and deadlines", { concurrency: false }, () => {
		let home: Awaited<ReturnType<typeof scratchHome>>;
		let worker: WorkerHost;

		before(async () => {
			home = await scratchHome();
			worker = new WorkerHost("reads", { fixture: true, readDelayMs: 80, readLanes: 1, backgroundYieldMs: 600 }, home.env);
			await worker.ready();
		});

		after(async () => {
			await worker.close();
			await home.close();
		});

		test("expired synchronous read is discarded, keeps capacity until completion, and later reads work", async (t) => {
			// Its own host with a 600 ms read: against an 80 ms read, a runner stall let the read finish before
			// the 15 ms deadline fired.
			const slow = new WorkerHost("reads", { fixture: true, readDelayMs: 600, readLanes: 1 }, home.env);
			t.after(() => slow.close());
			await slow.ready();
			await slow.call("programs.list", {});
			await assert.rejects(slow.call("programs.list", {}, { deadlineMs: 200 }), /exceeded its deadline/);
			assert.equal(slow.pendingCount, 1);
			await setTimeout(900);
			assert.equal(slow.pendingCount, 0);
			assert.equal((await slow.call("programs.list", {})).rows.length, PINNED_PROGRAMS.length);
		});

		test("a queued read spends its deadline on its own work, not on the call ahead of it", async () => {
			const blocker = worker.call("programs.list", {});
			// 130 ms covers this call's own 80 ms of work but not the 80 ms the blocker
			// still holds the lane for. Under enqueue-time accounting it returned 503 with
			// most of its budget spent waiting rather than working.
			const queued = worker.call("programs.list", {}, { deadlineMs: 130 });
			assert.equal((await queued).rows.length, PINNED_PROGRAMS.length);
			await blocker;
		});

		test("a background read still lands while requests keep every lane busy", { timeout: 20000 }, async () => {
			// Two requests always in flight on one lane: whenever it frees, a request is already waiting.
			// Under pure FIFO the background read would run 3rd (~240 ms, <= 2 foreground completions).
			// With backgroundYieldMs=600, foreground requests run ahead of it until the yield timer promotes it.
			let streaming = true;
			let foregroundCompleted = 0;
			const stream = async () => {
				while (streaming) {
					await worker.call("programs.list", {});
					foregroundCompleted += 1;
				}
			};
			const streams = [stream(), stream()];
			const started = Date.now();
			await worker.call("programs.list", {}, { background: true });
			const waited = Date.now() - started;
			const completedBeforeLanding = foregroundCompleted;
			streaming = false;
			await Promise.all(streams);
			assert.ok(
				waited >= 500 && waited < 3000,
				`background read waited ${waited} ms (expected yield >= 500 ms, not FIFO)`,
			);
			assert.ok(
				completedBeforeLanding >= 4,
				`foreground reads must run ahead of background while yielding; saw ${completedBeforeLanding}`,
			);
		});
	});

	describe("multi-lane WorkerHost warming and priority", { concurrency: false }, () => {
		let home: Awaited<ReturnType<typeof scratchHome>>;
		let worker: WorkerHost;

		before(async () => {
			home = await scratchHome();
			worker = new WorkerHost("reads", { fixture: true, readDelayMs: 50, readLanes: 2 }, home.env);
			await worker.ready();
		});

		after(async () => {
			await worker.close();
			await home.close();
		});

		test("ready settles once a lane listens, and a host closed while booting rejects it", async () => {
			assert.equal(worker.laneCount, 1);
			assert.equal((await worker.call("programs.list", {})).rows.length, PINNED_PROGRAMS.length);
			const cold = new WorkerHost("ops", { fixture: true }, home.env);
			const ready = cold.ready();
			await cold.close();
			await assert.rejects(ready, /closed before it was ready/);
		});

		test("a background read never warms a lane, behind a request or ahead of one", async () => {
			await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {}, { background: true })]);
			await Promise.all([worker.call("programs.list", {}, { background: true }), worker.call("programs.list", {})]);
			assert.equal(worker.laneCount, 1);
		});

		test("a waiting read takes the lane that frees first, not the cold lane warmed for it", async () => {
			const [first, second] = await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {})]);
			assert.equal(worker.laneCount, 2);
			assert.equal(first.threadId, worker.threadId);
			assert.equal(second.threadId, worker.threadId);
		});
	});

	test("worker exit fails pending reads and the next call restarts the worker", async (t) => {
		const home = await scratchHome();
		// The gate's cold compile cache is written while the worker exits, which can outlast the 10 s read deadline.
		const settings = { fixture: true, crashRead: true, readDeadlineMs: 60_000 };
		const worker = new WorkerHost("reads", settings, home.env);
		t.after(async () => {
			await worker.close();
			await home.close();
		});
		await assert.rejects(worker.call("programs.list", {}), /worker exited/);
		settings.crashRead = false;
		assert.equal((await worker.call("programs.list", {})).rows.length, PINNED_PROGRAMS.length);
	});

	test("warm read lanes overlap, so one slow adapter no longer holds the next read", async (t) => {
		const home = await scratchHome();
		const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 150, readLanes: 2 }, home.env);
		t.after(async () => {
			await worker.close();
			await home.close();
		});
		await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {})]);
		assert.equal(worker.laneCount, 2);
		const firstCall = worker.call("programs.list", {});
		const secondCall = worker.call("programs.list", {});
		assert.equal(worker.pendingCount, 2);
		const [first, second] = await Promise.all([firstCall, secondCall]);
		assert.notEqual(
			first.threadId,
			second.threadId,
			"Two warm lanes must overlap concurrent reads on distinct worker threads",
		);
	});

	test("HTTP read deadline returns an unavailable problem while the adapter completes", async (t) => {
		// A 600 ms read keeps a runner stall from finishing it inside the 20 ms deadline.
		const h = await harness({ readDelayMs: 600, readDeadlineMs: 20 }, { lanes: "reads" });
		t.after(h.close);
		// Warm-up only primes the worker; a cold start on a loaded 4-vCPU runner
		// exceeded 2 s in ci (22). The 20 ms read deadline is what this test checks.
		await h.reads.call("programs.list", {}, { deadlineMs: 10_000 });
		const response = await h.request("/api/programs");
		assert.equal(response.status, 503);
		assert.equal((await json(response, Problem)).code, "unavailable");
		assert.equal(h.reads.pendingCount, 1);
		await setTimeout(900);
		assert.equal(h.reads.pendingCount, 0);
	});
});
