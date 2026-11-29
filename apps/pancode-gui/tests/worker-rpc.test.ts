// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Problem } from "../contracts/common.js";
import { WorkerHost } from "../server/worker/host.js";
import { PINNED_PROGRAMS } from "./fixtures/programs.js";
import { harness, json } from "./harness/app.js";
import { scratchHome } from "./harness/scratch-home.js";

test("65 concurrent HTTP reads overflow the 64-call queue with a retryable problem", async (t) => {
	const h = await harness({ readDelayMs: 20 });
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

test("expired synchronous read is discarded, keeps capacity until completion, and later reads work", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 100 }, home.env);
	t.after(() => worker.close());
	await worker.call("programs.list", {});
	await assert.rejects(worker.call("programs.list", {}, { deadlineMs: 15 }), /exceeded its deadline/);
	assert.equal(worker.pendingCount, 1);
	await setTimeout(130);
	assert.equal(worker.pendingCount, 0);
	assert.equal((await worker.call("programs.list", {})).rows.length, PINNED_PROGRAMS.length);
});

test("worker exit fails pending reads and the next call restarts the worker", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const settings = { fixture: true, crashRead: true };
	const worker = new WorkerHost("reads", settings, home.env);
	t.after(() => worker.close());
	await assert.rejects(worker.call("programs.list", {}), /worker exited/);
	settings.crashRead = false;
	assert.equal((await worker.call("programs.list", {})).rows.length, PINNED_PROGRAMS.length);
});

test("ready settles once a lane listens, and a host closed while booting rejects it", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const warm = new WorkerHost("reads", { fixture: true }, home.env);
	t.after(() => warm.close());
	await warm.ready();
	assert.equal(warm.laneCount, 1);
	assert.equal((await warm.call("programs.list", {})).rows.length, PINNED_PROGRAMS.length);
	const cold = new WorkerHost("ops", { fixture: true }, home.env);
	const ready = cold.ready();
	await cold.close();
	await assert.rejects(ready, /closed before it was ready/);
});

test("a waiting read takes the lane that frees first, not the cold lane warmed for it", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 50, readLanes: 2 }, home.env);
	t.after(() => worker.close());
	await worker.ready();
	const [first, second] = await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {})]);
	assert.equal(worker.laneCount, 2);
	assert.equal(first.threadId, worker.threadId);
	assert.equal(second.threadId, worker.threadId);
});

test("a background read never warms a lane, behind a request or ahead of one", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 50, readLanes: 2 }, home.env);
	t.after(() => worker.close());
	await worker.ready();
	await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {}, { background: true })]);
	await Promise.all([worker.call("programs.list", {}, { background: true }), worker.call("programs.list", {})]);
	assert.equal(worker.laneCount, 1);
});

test("a background read still lands while requests keep every lane busy", { timeout: 20000 }, async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 50, readLanes: 1 }, home.env);
	t.after(() => worker.close());
	await worker.ready();
	// Two requests always in flight on one lane: whenever it frees, a request is already waiting.
	let streaming = true;
	const stream = async () => {
		while (streaming) await worker.call("programs.list", {});
	};
	const streams = [stream(), stream()];
	const started = Date.now();
	await worker.call("programs.list", {}, { background: true });
	const waited = Date.now() - started;
	streaming = false;
	await Promise.all(streams);
	assert.ok(waited >= 1500 && waited < 6000, `background read waited ${waited} ms`);
});

test("warm read lanes overlap, so one slow adapter no longer holds the next read", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 1000, readLanes: 2 }, home.env);
	t.after(() => worker.close());
	await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {})]);
	assert.equal(worker.laneCount, 2);
	const start = performance.now();
	await Promise.all([worker.call("programs.list", {}), worker.call("programs.list", {})]);
	const elapsed = performance.now() - start;
	// Serialized reads take at least 2000 ms; the second of slack absorbs a loaded runner.
	assert.ok(elapsed < 2000, `Two warm lanes must overlap two 1000 ms reads; observed ${elapsed} ms`);
});

test("a queued read spends its deadline on its own work, not on the call ahead of it", async (t) => {
	const home = await scratchHome();
	t.after(home.close);
	const worker = new WorkerHost("reads", { fixture: true, readDelayMs: 300, readLanes: 1 }, home.env);
	t.after(() => worker.close());
	await worker.call("programs.list", {});
	const blocker = worker.call("programs.list", {});
	// 400 ms covers this call's own 300 ms of work but not the 300 ms the blocker
	// still holds the lane for. Under enqueue-time accounting it returned 503 with
	// most of its budget spent waiting rather than working.
	const queued = worker.call("programs.list", {}, { deadlineMs: 400 });
	assert.equal((await queued).rows.length, PINNED_PROGRAMS.length);
	await blocker;
});

test("HTTP read deadline returns an unavailable problem while the adapter completes", async (t) => {
	const h = await harness({ readDelayMs: 100, readDeadlineMs: 20 });
	t.after(h.close);
	// Warm-up only primes the worker; a cold start on a loaded 4-vCPU runner
	// exceeded 2 s in ci (22). The 20 ms read deadline is what this test checks.
	await h.reads.call("programs.list", {}, { deadlineMs: 10_000 });
	const response = await h.request("/api/programs");
	assert.equal(response.status, 503);
	assert.equal((await json(response, Problem)).code, "unavailable");
	assert.equal(h.reads.pendingCount, 1);
	await setTimeout(140);
	assert.equal(h.reads.pendingCount, 0);
});
