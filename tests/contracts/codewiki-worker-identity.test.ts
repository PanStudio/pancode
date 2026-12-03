// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Read-only code_nav reconciles its snapshot in the codewiki worker on every call and caches its nav index per
 * codewiki object. An unchanged reconcile must hand back the very object the caller passed in: a clone posted back
 * from the worker missed that cache and rebuilt the index on each call. The second case holds the same at the tool
 * layer, for a transient snapshot and for one read from disk.
 */
import { notStrictEqual, ok, strictEqual } from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, it } from "node:test";
import { coordinateCodewikiWrite, reconcileNavIndexCandidate } from "../../src/domains/context/codewiki/coordinator.js";
import { loadNavIndexForTool } from "../../src/tools/codewiki/shared.js";
import { type IsolatedPancodeEnv, isolatePancodeEnv } from "../harness/scratch-env.js";

let isolated: IsolatedPancodeEnv;
beforeEach(async () => {
	isolated = await isolatePancodeEnv("pancode-codewiki-identity-");
});
afterEach(() => isolated.restore());

it("an unchanged worker reconcile returns the caller's object, and a changed one its replacement", async () => {
	const cwd = isolated.dir;
	writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
	const base = { cwd, language: "typescript" as const, diskIdentity: null };
	const initial = await reconcileNavIndexCandidate({ ...base, cached: null, previous: null });
	const cached = { navIndex: initial.navIndex, artifact: initial.artifact, fingerprint: initial.fingerprint };

	const unchanged = await reconcileNavIndexCandidate({ ...base, cached, previous: initial.fingerprint });
	strictEqual(unchanged.changed, false);
	strictEqual(unchanged.navIndex, initial.navIndex);

	writeFileSync(join(cwd, "a.ts"), "export const second = 2;\n");
	const changed = await reconcileNavIndexCandidate({ ...base, cached, previous: unchanged.fingerprint });
	strictEqual(changed.changed, true);
	notStrictEqual(changed.navIndex, initial.navIndex);
	ok(changed.navIndex.fileIdsForSymbol("second").length > 0);
});

it("read-only navigation keeps the object it holds when the tree is unchanged", async () => {
	// code_nav caches its nav index per workspace; an unchanged reconcile must
	// return the same object instead of rebuilding or unpacking a copy.
	const cwd = isolated.dir;
	writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
	const transient = await loadNavIndexForTool(cwd);
	ok(transient.ok);
	const again = await loadNavIndexForTool(cwd);
	ok(again.ok);
	strictEqual(again.navIndex, transient.navIndex);
	ok(await coordinateCodewikiWrite(cwd, () => ({ kind: "build", cwd, language: "typescript" })));
	const disk = await loadNavIndexForTool(cwd);
	ok(disk.ok);
	const unchanged = await loadNavIndexForTool(cwd);
	ok(unchanged.ok);
	strictEqual(unchanged.navIndex, disk.navIndex);
	writeFileSync(join(cwd, "a.ts"), "export const two = 2;\n");
	const stale = await loadNavIndexForTool(cwd);
	ok(stale.ok);
	ok(stale.navIndex.fileIdsForSymbol("two").length > 0);
});

it("concurrent code_nav loads for one workspace share one reconciliation worker", async () => {
	// Parallel code_nav calls each started a 1 GiB-heap worker over the same tree.
	const cwd = isolated.dir;
	writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
	let workers = 0;
	const count = (): void => {
		workers += 1;
	};
	subscribe("worker_threads", count);
	try {
		const loads = await Promise.all([loadNavIndexForTool(cwd), loadNavIndexForTool(cwd), loadNavIndexForTool(cwd)]);
		ok(workers <= 1);
		const [first, ...rest] = loads;
		ok(first?.ok);
		for (const load of rest) strictEqual(load.ok && load.navIndex, first.navIndex);
	} finally {
		unsubscribe("worker_threads", count);
	}
});

it("a load behind a queued writer reconciles from the artifact that writer committed", async () => {
	// Inputs read before the writer committed were cached under the replaced identity, so the next call missed.
	const cwd = isolated.dir;
	writeFileSync(join(cwd, "a.ts"), "export const one = 1;\n");
	const write = coordinateCodewikiWrite(cwd, () => ({ kind: "build", cwd, language: "typescript" }));
	const load = loadNavIndexForTool(cwd);
	ok(await write);
	const behind = await load;
	ok(behind.ok);
	const next = await loadNavIndexForTool(cwd);
	ok(next.ok);
	strictEqual(next.navIndex, behind.navIndex);
});
