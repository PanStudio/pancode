// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual, throws } from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createCollector } from "../../apps/pancode-analytics/collector.js";
import type { ProductMeasurement } from "../../src/core/product-analytics.js";
import { pancodeStatePath } from "../../src/core/xdg.js";
import {
	getProductAnalyticsStatus,
	recordProductStart,
	setProductAnalyticsConsent,
} from "../../src/domains/install/product-analytics.js";
import { isolatePancodeEnvForTest } from "../harness/scratch-env.js";

test("analytics consent covers only the named format and destination, and off clears all counters", async (t) => {
	await isolatePancodeEnvForTest(t, "analytics-consent-");
	for (const key of ["AI_AGENT", "CI", "DO_NOT_TRACK", "PANCODE_BUNDLE", "PANCODE_PRODUCT_ANALYTICS"])
		delete process.env[key];
	const path = join(pancodeStatePath(), "analytics.json");
	const read = () => JSON.parse(readFileSync(path, "utf8"));
	const events: string[] = [];
	let now = new Date("2026-12-01T12:00:00Z");
	const collector = createCollector({ now: () => now });
	t.after(() => collector.close());
	const send = (receipt: ProductMeasurement) => {
		const response = collector.handleRequest({
			method: "POST",
			url: "/v1/measure",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(receipt),
		});
		strictEqual(response.status, 202);
		events.push(receipt.event);
	};
	const transport = { destination: "in-memory", send };
	const start = (version = "0.9.10") => recordProductStart({ version, platform: "linux", arch: "x64", now, transport });
	strictEqual(await start(), "disabled");
	strictEqual(existsSync(path), false);

	setProductAnalyticsConsent(true);
	const granted = read();
	deepStrictEqual(granted, { v: 1, consent: "on", receiptVersion: 1, destination: "none" });
	strictEqual(await start(), "disabled");
	for (const change of [{ receiptVersion: 2 }, { destination: "elsewhere" }]) {
		writeFileSync(path, JSON.stringify({ ...granted, ...change }));
		strictEqual(getProductAnalyticsStatus().savedConsent, "unset");
		strictEqual(await start(), "disabled");
	}
	writeFileSync(path, '{"v":2}');
	setProductAnalyticsConsent(true);
	strictEqual(await recordProductStart(), "no-transport");
	deepStrictEqual(read(), granted);
	const home = join(pancodeStatePath(), "home.json");
	writeFileSync(home, JSON.stringify({ installedAt: "2026-11-30T23:59:59Z" }));
	setProductAnalyticsConsent(true, transport);
	await start();
	deepStrictEqual(events.splice(0), ["active"]);
	setProductAnalyticsConsent(false);
	setProductAnalyticsConsent(true, transport);
	writeFileSync(home, JSON.stringify({ installedAt: "2026-12-01T09:00:00Z" }));
	strictEqual(await recordProductStart({ transport: { destination: "elsewhere", send } }), "disabled");
	await start();
	deepStrictEqual(events, ["install", "active"]);
	process.env.PANCODE_PRODUCT_ANALYTICS = "1";
	process.env.DO_NOT_TRACK = "yes";
	strictEqual(await start(), "disabled");
	process.env.DO_NOT_TRACK = "false";
	await start();
	await start();
	await start("0.9.11");
	now = new Date("2026-12-02T00:00:00Z");
	await start("0.9.10");
	deepStrictEqual(events, ["install", "active", "upgrade", "active"]);
	process.env.PANCODE_AUTONOMY_CEILING = "default";
	throws(() => setProductAnalyticsConsent(true), /agent shell/);
	setProductAnalyticsConsent(false);
	delete process.env.PANCODE_AUTONOMY_CEILING;
	deepStrictEqual(read(), { v: 1, consent: "off" });
	strictEqual(await start(), "disabled");
	writeFileSync(path, '{"v":2,"consent":"off"}');
	strictEqual(await start(), "disabled");
	writeFileSync(path, '{"v":');
	setProductAnalyticsConsent(false);
	strictEqual(getProductAnalyticsStatus().enabled, false);
	deepStrictEqual(read(), { v: 1, consent: "off" });
});
