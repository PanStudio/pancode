// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { createTelemetryHub } from "../../src/core/telemetry/hub.js";
import { generateSemanticSessionTitle } from "../../src/domains/memory/index.js";
import type { SessionContract } from "../../src/domains/session/index.js";
import type { OperatorMemoryStorePort } from "../../src/session-control/operator-memory.js";
import { createSemanticSessionTitleController } from "../../src/session-control/semantic-session-title.js";

type MemoryClient = ReturnType<NonNullable<OperatorMemoryStorePort["dedicatedModelClient"]>>;
const flush = () => new Promise<void>((r) => setImmediate(r));
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const runGen = (text: string) =>
	generateSemanticSessionTitle({ complete: async () => ({ text }) }, { prompt: "x" }, new AbortController().signal);

function makeHarness(dedicated: MemoryClient) {
	const bus = createTelemetryHub();
	const events: string[] = [];
	bus.subscribe("session.title_changed", (e) => {
		events.push(e.title);
	});
	const names: string[] = [];
	const counts = { current: 0, client: 0, snapshot: 0 };
	const session = {
		current: () => {
			counts.current += 1;
			return { id: "s1", name: names.at(-1) };
		},
		setName: (name: string) => names.push(name),
	} as unknown as SessionContract;
	const store = {
		dedicatedModelClient: () => {
			counts.client += 1;
			return dedicated;
		},
	} as unknown as OperatorMemoryStorePort;
	const controller = createSemanticSessionTitleController({
		store,
		session,
		bus,
		debounceMs: 0,
		getTitleSnapshot: () => {
			counts.snapshot += 1;
			return { activeTasks: ["Ship footer"], recentTools: ["read"] };
		},
	});
	counts.current = 0;
	return { controller, events, names, counts };
}

test("no dedicated route or junk model output emits nothing", async () => {
	for (const client of [null, { complete: async () => ({ text: '{"title":"...","state":"---"}' }) }]) {
		const h = makeHarness(client);
		h.controller.onOperatorTurn("Fix footer contrast");
		await flush();
		await tick();
		deepStrictEqual([h.events, h.names], [[], []]);
		h.controller.dispose();
	}
	for (const text of ["not json", '{"title":"..."}', JSON.stringify({ title: `${"!".repeat(50)}word` })]) {
		strictEqual(await runGen(text), null);
	}
	const res = await runGen(JSON.stringify({ title: "Fixing contrast", state: `${"!".repeat(25)}ok` }));
	deepStrictEqual(res, { title: "Fixing contrast", source: "memory" });
});

test("onOperatorTurn does zero synchronous work on submit", async () => {
	const h = makeHarness({ complete: async () => ({ text: '{"title":"Inspecting footer"}' }) });
	h.controller.onOperatorTurn("Inspect the footer");
	deepStrictEqual(h.counts, { current: 0, client: 0, snapshot: 0 });
	deepStrictEqual([h.events, h.names], [[], []]);
	await flush();
	await tick();
	deepStrictEqual([h.counts.snapshot, h.counts.client], [1, 1]);
	deepStrictEqual([h.events, h.names], [["Inspecting footer"], ["Inspecting footer"]]);
	h.controller.dispose();
});

test("an identical turn supersedes an in-flight request before dedup", async () => {
	const calls: Array<{ signal: AbortSignal; resolve: (text: string) => void }> = [];
	const h = makeHarness({
		complete: ({ signal }) => new Promise((r) => calls.push({ signal, resolve: (text) => r({ text }) })),
	});
	h.controller.onOperatorTurn("Same prompt");
	await flush();
	strictEqual(calls.length, 1);
	h.controller.onOperatorTurn("Same prompt");
	strictEqual(calls[0]?.signal.aborted, true);
	calls[0]?.resolve('{"title":"Stale first title"}');
	await flush();
	await tick();
	strictEqual(calls.length, 2);
	deepStrictEqual(h.events, []);
	calls[1]?.resolve('{"title":"Fresh second title"}');
	await tick();
	deepStrictEqual([h.events, h.names], [["Fresh second title"], ["Fresh second title"]]);
	h.controller.dispose();
});

test("ß capitalization precedes capping and astral code points cap cleanly", async () => {
	const eszett = await runGen(JSON.stringify({ title: `ß${"a".repeat(47)}` }));
	strictEqual(eszett?.title, `SS${"a".repeat(43)}...`);
	strictEqual([...(eszett?.title ?? "")].length, 48);

	const fit = await runGen(JSON.stringify({ title: `Fix ${"𝄞".repeat(26)}`, state: `run ${"𝄞".repeat(14)}` }));
	deepStrictEqual(fit, { title: `Fix ${"𝄞".repeat(26)}`, state: `run ${"𝄞".repeat(14)}`, source: "memory" });

	const capped = await runGen(JSON.stringify({ title: `Fix ${"𝄞".repeat(46)}`, state: `run ${"𝄞".repeat(20)}` }));
	ok(capped?.state);
	strictEqual(capped.title, `Fix ${"𝄞".repeat(41)}...`);
	strictEqual(capped.state, `run ${"𝄞".repeat(13)}...`);
	strictEqual([...capped.title].length, 48);
	strictEqual([...capped.state].length, 20);
});
