// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, symlink } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
	markTokenRejected,
	onTokenRejected,
	originFromLaunchInput,
	ticketFromLaunchInput,
	tokenRejected,
} from "../client/api/auth-state.js";
import { createClient } from "../client/api/client.js";
import type { FrameClock } from "../client/api/frame-buffer.js";
import { FrameEventBuffer, MAX_FRAME_EVENT_BATCH } from "../client/api/frame-buffer.js";
import { afterStreamHello, releaseStreamReads } from "../client/api/stream-gate.js";
import { QUEUE_POLL_MS, queuePollInterval } from "../client/chat/queue-poll-model.js";
import type { Event } from "../contracts/events.js";
import { routes } from "../contracts/routes.js";
import { EventHub } from "../server/services/event-hub.js";
import { fingerprint, OperationRegistry } from "../server/services/operations.js";
import { WorkspaceService } from "../server/services/workspaces.js";
import { AppFiles } from "../server/state/files.js";
import { WorkerHost } from "../server/worker/host.js";
import { harness, terminal } from "./harness/app.js";
import { scratchHome } from "./harness/scratch-home.js";

describe("app state", () => {
	test("app state serializes concurrent owners across three processes without lost rows", {
		timeout: 20000,
	}, async (t) => {
		const home = await scratchHome();
		t.after(home.close);
		const state = join(home.path, "state"),
			files = new AppFiles(state);
		const children = Array.from(
			{ length: 3 },
			() =>
				new Promise<void>((resolve, reject) => {
					const child = spawn(
						process.execPath,
						["--import", "tsx", fileURLToPath(new URL("./fixtures/state-writer.mjs", import.meta.url)), state],
						{ stdio: ["ignore", "ignore", "pipe"] },
					);
					let stderr = "";
					child.stderr.on("data", (chunk) => {
						stderr += String(chunk);
					});
					child.once("error", reject);
					child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`State writer ${code}: ${stderr}`))));
				}),
		);
		await Promise.all(children);
		const rows = await files.read("children");
		assert.ok(Array.isArray(rows));
		assert.equal(rows.length, 45);
		assert.equal(new Set(rows).size, 45);
	});

	test("workspace identity uses canonical directories and app state refuses symlink escape", async (t) => {
		const home = await scratchHome();
		t.after(home.close);
		const state = join(home.path, "state"),
			work = join(home.path, "workspace"),
			alias = join(home.path, "alias");
		await mkdir(work);
		await symlink(work, alias);
		const service = new WorkspaceService(new AppFiles(state));
		const a = await service.open(work),
			b = await service.open(alias);
		assert.equal(a.id, b.id);
		assert.equal(b.path, work);
		assert.equal((await service.list()).length, 1);
		await assert.rejects(service.open("relative"), /absolute/);
		const other = join(home.path, "other-state");
		await mkdir(other);
		await symlink(work, join(other, "gui"));
		await assert.rejects(new AppFiles(other).read("children"), /escapes/);
	});

	test("workspace reads share one ledger scan for two seconds, never across a recents write, and never share mutable rows", async (t) => {
		const home = await scratchHome();
		t.after(home.close);
		const ledger = new WorkerHost("reads", { fixture: true }, home.env);
		t.after(() => ledger.close());
		const scan = t.mock.method(ledger, "call", async () => []);
		const service = new WorkspaceService(new AppFiles(join(home.path, "state")), ledger);
		await service.open(home.path);
		const [first, second, third] = await Promise.all([service.list(), service.list(), service.list()]);
		assert.equal(scan.mock.callCount(), 1);
		assert.deepEqual(first, second);
		assert.deepEqual(second, third);
		assert.notEqual(first, second);
		assert.notEqual(first[0], second[0]);
		first.pop();
		assert.equal(second.length, 1);
		const id = second[0]?.id ?? "";
		await service.get(id);
		await delay(100);
		const again = await service.get(id);
		assert.equal(scan.mock.callCount(), 1);
		again.name = "changed";
		assert.notEqual((await service.list())[0]?.name, "changed");
		assert.equal(scan.mock.callCount(), 1);
		await service.open(home.path);
		await service.list();
		assert.equal(scan.mock.callCount(), 2);
	});
});

describe("event hub", () => {
	test("ring has independent count and byte bounds, ordered replay and epoch/eviction resync", () => {
		const hub = new EventHub();
		for (let i = 0; i < 4200; i++) hub.publish({ type: "programs.changed", payload: { id: "herdr" } });
		assert.equal(hub.size, 4096);
		assert.ok(hub.byteSize <= 8 * 1024 * 1024);
		const missed: Event[] = [];
		hub.connect(`${hub.epoch}:4197`, (event) => missed.push(event))();
		assert.deepEqual(
			missed.filter((event) => event.type === "programs.changed").map((event) => event.seq),
			[4198, 4199, 4200],
		);
		const old: Event[] = [];
		hub.connect(`${hub.epoch}:1`, (event) => old.push(event))();
		assert.equal(old[0]?.type, "resync");
		assert.equal(old.length, 2);
		const restarted: Event[] = [];
		hub.connect("old-epoch:2", (event) => restarted.push(event))();
		assert.ok(restarted[0]?.type === "resync");
		assert.equal(restarted[0].payload.reason, "epoch");
		for (let i = 0; i < 1100; i++)
			hub.publish({
				type: "operation.progress",
				payload: { resource: "op", revision: i + 1, progress: { at: "now", message: "x".repeat(8192) } },
			});
		assert.ok(hub.size < 1100);
		assert.ok(hub.byteSize <= 8 * 1024 * 1024);
	});

	test("SSE sends resync first over HTTP and validates query and header cursors", async (t) => {
		const h = await harness();
		t.after(h.close);
		const response = await h.request("/api/events", { headers: { "Last-Event-ID": "old-epoch:1" } });
		const reader = response.body?.getReader();
		assert.ok(reader);
		const first = new TextDecoder().decode((await reader.read()).value);
		assert.match(first, /event: resync/);
		await reader.cancel();
		assert.equal((await h.request("/api/events?after=malformed")).status, 422);
		assert.equal((await h.request("/api/events?after=a:1&after=a:2")).status, 422);
		assert.equal((await h.request("/api/events", { headers: { "Last-Event-ID": "invalid" } })).status, 422);
	});

	test("a retained replay larger than the live burst budget drains over HTTP without dropping events", async (t) => {
		const h = await harness();
		t.after(h.close);
		for (let i = 0; i < 4000; i++)
			h.hub.publish({
				type: "operation.progress",
				payload: { resource: "op", revision: i + 1, progress: { at: "now", message: "x".repeat(2048) } },
			});
		const after = h.hub.seq - h.hub.size;
		const response = await h.request("/api/events", { headers: { "Last-Event-ID": `${h.hub.epoch}:${after}` } });
		const reader = response.body?.getReader();
		assert.ok(reader);
		const sequences: number[] = [];
		let pending = "",
			done = false;
		while (!done) {
			const chunk = await reader.read();
			if (chunk.done) break;
			pending += new TextDecoder().decode(chunk.value);
			let end = pending.indexOf("\n\n");
			while (end >= 0) {
				const frame = pending.slice(0, end);
				pending = pending.slice(end + 2);
				const data = frame.split("\n").find((line) => line.startsWith("data: "));
				if (data) {
					const event = JSON.parse(data.slice(6)) as Event;
					if (event.type === "hello") done = true;
					else sequences.push(event.seq);
				}
				end = pending.indexOf("\n\n");
			}
		}
		await reader.cancel();
		assert.deepEqual(
			sequences,
			Array.from({ length: h.hub.size }, (_, index) => after + index + 1),
		);
	});
});

describe("frame buffer", () => {
	/** Manual clocks keep the paint cadence deterministic without a browser. */
	class ManualClock implements FrameClock {
		#next = 1;
		readonly callbacks = new Map<number, () => void>();
		readonly canceled: number[] = [];
		request(callback: () => void) {
			const handle = this.#next++;
			this.callbacks.set(handle, callback);
			return handle;
		}
		cancel(handle: number) {
			this.canceled.push(handle);
			this.callbacks.delete(handle);
		}
		paint() {
			const callbacks = [...this.callbacks.values()];
			this.callbacks.clear();
			for (const callback of callbacks) callback();
		}
	}

	const base = { v: 1 as const, epoch: "e1", at: "2026-01-01T00:00:00.000Z" };
	const text = (seq: number, value: string): Event => ({
		...base,
		seq,
		type: "turn.text",
		payload: { resource: "s1", revision: seq, turnId: "t1", text: value, origin: "live" },
	});
	const thought = (seq: number, value: string): Event => ({
		...base,
		seq,
		type: "turn.thought",
		payload: { resource: "s1", revision: seq, turnId: "t1", text: value, origin: "live" },
	});
	const tool = (seq: number): Event => ({
		...base,
		seq,
		type: "turn.tool",
		payload: {
			resource: "s1",
			revision: seq,
			item: {
				id: "tool-1",
				turnId: "t1",
				sequence: seq,
				kind: "tool",
				text: "Read note",
				status: "in_progress",
				origin: "live",
			},
		},
	});
	const sequences = (deliveries: (readonly Event[])[]) => deliveries.map((batch) => batch.map((event) => event.seq));

	test("stream deltas are delivered once on the display frame in exact wire order", () => {
		const clock = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), { paint: clock, isHidden: () => false });
		buffer.push(text(1, "alpha"));
		buffer.push(thought(2, "beta"));
		assert.equal(deliveries.length, 0);
		assert.equal(clock.callbacks.size, 1);
		clock.paint();
		assert.deepEqual(sequences(deliveries), [[1, 2]]);
	});

	test("a control event immediately flushes preceding stream deltas in one ordered delivery", () => {
		const clock = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), { paint: clock, isHidden: () => false });
		buffer.push(text(1, "before tool"));
		buffer.push(tool(2));
		assert.deepEqual(sequences(deliveries), [[1, 2]]);
		assert.equal(clock.callbacks.size, 0);
		assert.equal(clock.canceled.length, 1);
	});

	test("a burst past the default ceiling delivers in bounded chunks rather than growing", () => {
		const clock = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), { paint: clock, isHidden: () => false });
		for (let seq = 1; seq <= MAX_FRAME_EVENT_BATCH + 3; seq++) buffer.push(text(seq, `chunk ${seq}`));
		assert.equal(deliveries.length, 1);
		assert.equal(deliveries[0]?.length, MAX_FRAME_EVENT_BATCH);
		assert.equal(deliveries[0]?.at(-1)?.seq, MAX_FRAME_EVENT_BATCH);
		clock.paint();
		assert.deepEqual(sequences(deliveries).at(-1), [
			MAX_FRAME_EVENT_BATCH + 1,
			MAX_FRAME_EVENT_BATCH + 2,
			MAX_FRAME_EVENT_BATCH + 3,
		]);
	});

	test("the stream queue is bounded and close drops an unpainted presentation batch", () => {
		const clock = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), {
			paint: clock,
			maximumBatch: 2,
			isHidden: () => false,
		});
		buffer.push(text(1, "a"));
		buffer.push(text(2, "b"));
		assert.deepEqual(sequences(deliveries), [[1, 2]]);
		buffer.push(text(3, "discarded on close"));
		buffer.close();
		clock.paint();
		assert.equal(deliveries.length, 1);
		buffer.push(text(4, "ignored after close"));
		assert.equal(deliveries.length, 1);
	});

	test("a hidden tab delivers on the fallback clock and a visible flush drains it", () => {
		const paint = new ManualClock(),
			hidden = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		let isHidden = true;
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), { paint, hidden, isHidden: () => isHidden });
		buffer.push(text(1, "a"));
		assert.equal(paint.callbacks.size, 0);
		assert.equal(hidden.callbacks.size, 1);
		isHidden = false;
		buffer.flush();
		assert.deepEqual(sequences(deliveries), [[1]]);
		assert.equal(hidden.canceled.length, 1);
	});

	test("a visibility flip while a frame is outstanding moves the pending batch to the new clock", () => {
		const paint = new ManualClock(),
			hidden = new ManualClock();
		const deliveries: (readonly Event[])[] = [];
		let isHidden = false;
		const buffer = new FrameEventBuffer((events) => deliveries.push(events), { paint, hidden, isHidden: () => isHidden });
		buffer.push(text(1, "a"));
		assert.equal(paint.callbacks.size, 1);
		isHidden = true;
		buffer.push(text(2, "b"));
		assert.equal(paint.callbacks.size, 0);
		assert.equal(paint.canceled.length, 1);
		assert.equal(hidden.callbacks.size, 1);
		hidden.paint();
		assert.deepEqual(sequences(deliveries), [[1, 2]]);
	});

	test("an invalid maximum frame batch is rejected at construction", () => {
		assert.throws(() => new FrameEventBuffer(() => undefined, { maximumBatch: 0 }), /positive safe integer/u);
		assert.throws(() => new FrameEventBuffer(() => undefined, { maximumBatch: 1.5 }), /positive safe integer/u);
	});
});

describe("idle reads", () => {
	const empty = { steer: [], followUp: [] };

	test("an idle, empty queue is not polled; activity or waiting entries resume polling", () => {
		assert.equal(queuePollInterval(true, false, false, empty), false);
		assert.equal(queuePollInterval(true, false, false, undefined), false);
		assert.equal(queuePollInterval(true, false, true, empty), QUEUE_POLL_MS);
		assert.equal(queuePollInterval(true, false, false, { steer: [], followUp: ["next"] }), QUEUE_POLL_MS);
		assert.equal(queuePollInterval(true, true, true, { steer: ["now"], followUp: [] }), false, "push replaces polling");
		assert.equal(queuePollInterval(false, false, true, empty), false);
	});

	test("an overview read waits for the event stream's hello, then reads at once", async () => {
		const client = createClient({ ticket: "gate-ticket" });
		assert.equal(client.signedIn, true);
		let read = false;
		const waiting = afterStreamHello(client).then(() => {
			read = true;
		});
		await delay(20);
		assert.equal(read, false, "the read is held before the stream opens");
		releaseStreamReads(client);
		await waiting;
		assert.equal(read, true);
		await afterStreamHello(client);
	});

	test("a held read that the hello cancels never proceeds to the network", async () => {
		const client = createClient({ ticket: "gate-ticket" });
		const controller = new AbortController();
		const waiting = afterStreamHello(client, controller.signal);
		controller.abort(new Error("superseded"));
		await assert.rejects(waiting, /superseded/);
	});

	test("a document without credentials reads without waiting", async () => {
		const client = createClient({});
		assert.equal(client.signedIn, false);
		await afterStreamHello(client);
	});
});

describe("operations", () => {
	test("canonical fingerprints, bounded progress, terminal retention and live-operation protection", async () => {
		assert.equal(fingerprint({ b: true, a: { y: 2, x: 1 } }), fingerprint({ a: { x: 1, y: 2 }, b: true }));
		const registry = new OperationRegistry(new EventHub());
		let release: (value: { id: string; message: string }) => void = () => {};
		const live = registry.create({
			kind: "install",
			scope: "installation",
			key: "live",
			fingerprint: "one",
			run: () =>
				new Promise((resolve) => {
					release = resolve;
				}),
		});
		const noisy = registry.create({
			kind: "install",
			scope: "installation",
			key: "noisy",
			fingerprint: "two",
			run: async (progress) => {
				for (let i = 0; i < 400; i++) progress(`line ${i} ${"é".repeat(500)}`);
				return { id: "herdr", message: "done" };
			},
		});
		const record = await terminal(registry, noisy);
		assert.ok(record.progress.length <= 256);
		assert.ok(Buffer.byteLength(JSON.stringify(record.progress)) <= 65536);
		assert.match(record.progress[0]?.message ?? "", /earlier lines omitted/);
		assert.match(record.progress.at(-1)?.message ?? "", /line 399/);
		let last = "";
		for (let i = 0; i < 260; i++)
			last = registry.create({
				kind: "install",
				scope: "installation",
				key: String(i),
				fingerprint: String(i),
				run: async () => ({ id: "herdr", message: "done" }),
			});
		await terminal(registry, last);
		assert.equal(registry.get(live).status, "running");
		assert.throws(() => registry.get(noisy), /no longer retained/);
		// Keep idempotency tombstones for the epoch even after the terminal snapshot is evicted.
		assert.equal(
			registry.create({
				kind: "install",
				scope: "installation",
				key: "noisy",
				fingerprint: "two",
				run: async () => {
					throw new Error("must not run");
				},
			}),
			noisy,
		);
		release({ id: "herdr", message: "done" });
		await terminal(registry, live);
	});

	test("large operation inventories use REST snapshots and byte-bounded terminal retention", async () => {
		const hub = new EventHub(),
			registry = new OperationRegistry(hub);
		const events: Event[] = [];
		const disconnect = hub.connect(undefined, (event) => events.push(event));
		let first = "",
			last = "";
		for (let i = 0; i < 34; i++) {
			last = registry.create({
				kind: "inventory",
				scope: "test",
				key: String(i),
				fingerprint: String(i),
				run: async () => ({ id: "fixture", message: "x".repeat(512 * 1024) }),
			});
			first ||= last;
			await terminal(registry, last);
		}
		assert.throws(() => registry.get(first), /no longer retained/);
		const record = registry.get(last);
		assert.ok(record.status === "succeeded" && record.result.message.length === 512 * 1024);
		assert.ok(events.filter((event) => event.type === "operation.finished").every((event) => !event.payload.operation));
		assert.ok(hub.byteSize < 16_000);
		disconnect();
	});
});

describe("auth recovery", () => {
	const ticket = "vuKW1cCI27gT7rji4ZVCVRhxVCrjwFgDJm6A8uEIhwY";
	const problem = (status: number) =>
		new Response(
			JSON.stringify({
				type: "urn:pancode:problem:unauthorized",
				title: "unauthorized",
				status,
				detail: "A launch ticket, a launch proof or a live credential is required.",
				code: "unauthorized",
				instance: "i",
			}),
			{ status, headers: { "content-type": "application/problem+json" } },
		);

	test("a pasted launch link, one with a path, or its bare fragment yields its ticket; a token link or anything else yields nothing", () => {
		assert.equal(ticketFromLaunchInput(`http://127.0.0.1:4317/#ticket=${ticket}`), ticket);
		assert.equal(ticketFromLaunchInput(` #ticket=${ticket}\n`), ticket);
		assert.equal(ticketFromLaunchInput(`  [pancode:gui] http://127.0.0.1:4317/hub#ticket=${ticket}\n`), ticket);
		assert.equal(ticketFromLaunchInput(`http://127.0.0.1:4317/#token=${ticket}`), null);
		assert.equal(ticketFromLaunchInput(ticket), null);
		assert.equal(ticketFromLaunchInput("http://127.0.0.1:4317/"), null);
		assert.equal(ticketFromLaunchInput("#ticket=short"), null);
		assert.equal(ticketFromLaunchInput(""), null);
	});

	test("only a 401 marks the token refused: a wrong-host 421 and a 503 leave the browser connected", async () => {
		assert.equal(tokenRejected(), false);
		// The event stream learns of a refusal that an ordinary request found after the stream's last error.
		let told = 0;
		let cancelled = 0;
		onTokenRejected(() => told++);
		onTokenRejected(() => cancelled++)();
		for (const status of [421, 503]) {
			const client = createClient({ ticket }, async () => problem(status));
			await assert.rejects(client.call(routes.meta, { params: {}, query: {}, body: {} }));
			assert.equal(tokenRejected(), false, String(status));
		}
		const client = createClient({ ticket }, async () => problem(401));
		await assert.rejects(client.call(routes.meta, { params: {}, query: {}, body: {} }), /fresh launch link/);
		assert.equal(tokenRejected(), true);
		markTokenRejected();
		assert.equal(tokenRejected(), true);
		assert.deepEqual([told, cancelled], [1, 0]);
		// A subscriber that arrives after the refusal is told at once.
		onTokenRejected(() => told++);
		assert.equal(told, 2);
	});

	test("a loopback page follows a loopback link to its port; any other link is spent where the page is", () => {
		const local = `http://127.0.0.1:7373/#ticket=${ticket}`;
		const loopback = new URL("http://127.0.0.1:4317");
		const away = new URL("http://100.64.0.7:4343");
		assert.equal(originFromLaunchInput(`[pancode:gui] ${local}`, loopback), "http://127.0.0.1:7373");
		// The loopback link pasted in a browser on another machine names that machine, not the server.
		assert.equal(originFromLaunchInput(local, away), null);
		assert.equal(originFromLaunchInput(`http://100.64.0.7:4343/#ticket=${ticket}`, loopback), null);
		assert.equal(originFromLaunchInput(`http://127.0.0.1@evil.example/#ticket=${ticket}`, loopback), null);
		// A bare fragment names no address, so it is spent at the page's own (#2).
		assert.equal(originFromLaunchInput(`#ticket=${ticket}`, away), "http://100.64.0.7:4343");
		assert.equal(ticketFromLaunchInput(`http://100.64.0.7:4343/#ticket=${ticket}`), ticket);
	});
});
