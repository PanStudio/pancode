// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { test } from "node:test";
import { createCollector } from "../../apps/pancode-analytics/collector.js";
import { productMeasurement } from "../../src/domains/install/product-analytics.js";

test("public stats hide live days, small counts and entire breakdowns that would reveal a rare version", (t) => {
	let now = new Date("2026-12-01T12:00:00Z");
	const collector = createCollector({ now: () => now });
	t.after(() => collector.close());
	const stats = (day: string) => collector.handleRequest({ method: "GET", url: `/v1/stats?day=${day}` });
	const send = (version: string) => {
		const receipt = productMeasurement("active", {
			now,
			platform: "linux",
			arch: "x64",
			version,
		});
		const result = collector.handleRequest({
			method: "POST",
			url: "/v1/measure",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(receipt),
		});
		strictEqual(result.status, 202);
	};
	send("0.9.9");
	now = new Date("2026-12-02T00:00:00Z");
	send("0.9.9");
	for (let i = 0; i < 20; i++) send("0.9.10");
	strictEqual(stats("2026-12-02").status, 404);
	deepStrictEqual(JSON.parse(stats("2026-12-01").body), { v: 1, day: "2026-12-01", counts: {}, activeBy: {} });
	now = new Date("2026-12-03T00:00:00Z");
	deepStrictEqual(JSON.parse(stats("2026-12-02").body), {
		v: 1,
		day: "2026-12-02",
		counts: { active: 21 },
		activeBy: { platform: { linux: 21 }, arch: { x64: 21 } },
	});
});
