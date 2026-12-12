// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCollector, MAX_BODY_BYTES } from "../../apps/pancode-analytics/collector.js";
import type { ProductMeasurement } from "../../src/core/product-analytics.js";
import { makeScratchHome } from "../harness/scratch-env.js";

test("the collector counts duplicate receipts once and rejects uncounted installation details", (t) => {
	let now = new Date("2026-05-01T12:00:00Z");
	const home = makeScratchHome("analytics-db-", { writeSettings: false });
	const dbPath = join(home.dir, "analytics.sqlite");
	const collector = createCollector({ dbPath, now: () => now });
	t.after(() => {
		collector.close();
		home.cleanup();
	});
	if (process.platform !== "win32") strictEqual(statSync(dbPath).mode & 0o777, 0o600);
	const post = (body: string | Uint8Array) =>
		collector.handleRequest({
			method: "POST",
			url: "/v1/measure",
			headers: { "content-type": "application/json" },
			body,
		});
	const receipt: ProductMeasurement = {
		v: 1,
		event: "install",
		day: "2026-05-01",
		nonce: "0".repeat(32),
	};
	for (const invalid of [
		{ prompt: "private" },
		{ version: "0.9.10", platform: "linux", arch: "x64" },
		{ event: "upgrade", version: "0.9.10" },
		{ day: "2026-04-30" },
		{ event: "tool" },
	]) {
		strictEqual(post(JSON.stringify({ ...receipt, ...invalid })).status, 400);
	}
	strictEqual(post(new Uint8Array([0xff, 0xfe])).status, 400);
	strictEqual(post(" ".repeat(MAX_BODY_BYTES + 1)).status, 413);
	for (const event of ["install", "upgrade"]) {
		for (let i = 0; i < 20; i++) {
			const nonce = (event === "install" ? i : i + 20).toString(16).padStart(32, "0");
			const body: string = JSON.stringify({ ...receipt, event, nonce });
			strictEqual(post(body).status, 202);
			strictEqual(post(body).status, 202);
		}
	}
	now = new Date("2026-05-02T00:00:01Z");
	const result = collector.handleRequest({ method: "GET", url: `/v1/stats?day=${receipt.day}` });
	deepStrictEqual(JSON.parse(result.body), {
		v: 1,
		day: receipt.day,
		counts: { install: 20, upgrade: 20 },
		activeBy: {},
	});
});
