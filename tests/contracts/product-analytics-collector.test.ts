// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import type { DailyStatsSnapshot } from "../../apps/pancode-analytics/collector.mjs";
import { createCollector, MAX_BODY_BYTES, MIN_PUBLISHED_COUNT } from "../../apps/pancode-analytics/collector.mjs";
import type { ProductMeasurement } from "../../src/core/product-analytics.js";

function nonceFor(index: number): string {
	return index.toString(16).padStart(32, "0");
}

function makeMeasurement(overrides: Partial<ProductMeasurement> & { nonce: string }): ProductMeasurement {
	return {
		v: 1,
		event: "active",
		day: "2026-05-01",
		version: "0.9.10",
		platform: "linux",
		arch: "x64",
		...overrides,
	};
}

describe("contracts/product-analytics-collector", () => {
	it("accounts duplicate nonces idempotently for the current UTC day and rejects invalid wire shapes", () => {
		let nowMs = Date.parse("2026-05-01T12:00:00.000Z");
		const collector = createCollector({ dbPath: ":memory:", now: () => nowMs });
		try {
			const postMeasure = (body: string | Uint8Array, headers?: Record<string, string>) =>
				collector.handleRequest({
					method: "POST",
					url: "/v1/measure",
					...(headers !== undefined ? { headers } : {}),
					body,
				});

			for (let i = 1; i <= MIN_PUBLISHED_COUNT; i++) {
				const install = makeMeasurement({ event: "install", nonce: nonceFor(100 + i) });
				const res = postMeasure(JSON.stringify(install), { "content-type": "application/json; charset=utf-8" });
				strictEqual(res.status, 202);
				deepStrictEqual(JSON.parse(res.body), { ok: true });
			}
			// Replaying existing nonces on the same UTC day must remain idempotent and never inflate counts.
			for (const dupNonce of [nonceFor(101), nonceFor(100 + MIN_PUBLISHED_COUNT)]) {
				const res = postMeasure(JSON.stringify(makeMeasurement({ event: "install", nonce: dupNonce })));
				strictEqual(res.status, 202);
				deepStrictEqual(JSON.parse(res.body), { ok: true });
			}

			for (let i = 1; i <= MIN_PUBLISHED_COUNT - 1; i++) {
				const upgrade = makeMeasurement({ event: "upgrade", nonce: nonceFor(200 + i) });
				strictEqual(postMeasure(JSON.stringify(upgrade)).status, 202);
			}
			// Duplicate upgrade receipts must not push 19 unique receipts across the 20-receipt threshold.
			for (let i = 1; i <= 5; i++) {
				const dupUpgrade = makeMeasurement({ event: "upgrade", nonce: nonceFor(201) });
				strictEqual(postMeasure(JSON.stringify(dupUpgrade)).status, 202);
			}

			for (let i = 1; i <= MIN_PUBLISHED_COUNT; i++) {
				const active = makeMeasurement({ event: "active", nonce: nonceFor(300 + i) });
				strictEqual(postMeasure(JSON.stringify(active)).status, 202);
			}
			// Reusing a seen active nonce with different fields must still be ignored by nonce dedup.
			const conflictingDup = makeMeasurement({
				event: "active",
				version: "0.9.9",
				platform: "darwin",
				arch: "arm64",
				nonce: nonceFor(301),
			});
			strictEqual(postMeasure(JSON.stringify(conflictingDup)).status, 202);

			// Invalid JSON, invalid UTF-8, oversized bodies, bad media types, and bad wire shapes are rejected.
			strictEqual(postMeasure("{").status, 400);
			deepStrictEqual(JSON.parse(postMeasure("{").body), { error: "invalid_json" });
			strictEqual(postMeasure("").status, 400);
			strictEqual(postMeasure(new Uint8Array([0xff, 0xfe])).status, 400);

			const oversized = " ".repeat(MAX_BODY_BYTES + 1);
			const tooLarge = postMeasure(oversized);
			strictEqual(tooLarge.status, 413);
			deepStrictEqual(JSON.parse(tooLarge.body), { error: "payload_too_large" });
			const headerTooLarge = postMeasure("{}", { "content-length": String(MAX_BODY_BYTES + 1) });
			strictEqual(headerTooLarge.status, 413);

			const wrongMedia = postMeasure(JSON.stringify(makeMeasurement({ nonce: nonceFor(901) })), {
				"content-type": "text/plain",
			});
			strictEqual(wrongMedia.status, 415);
			deepStrictEqual(JSON.parse(wrongMedia.body), { error: "unsupported_media_type" });

			const invalidPayloads: unknown[] = [
				null,
				[],
				{ ...makeMeasurement({ nonce: nonceFor(902) }), extra: true },
				{ v: 1, event: "active", day: "2026-05-01", version: "0.9.10", platform: "linux", arch: "x64" },
				{ ...makeMeasurement({ nonce: nonceFor(903) }), v: 2 },
				{ ...makeMeasurement({ nonce: nonceFor(904) }), event: "launch" },
				{ ...makeMeasurement({ nonce: nonceFor(905) }), version: "0.9.10-beta.1" },
				{ ...makeMeasurement({ nonce: nonceFor(906) }), platform: "freebsd" },
				{ ...makeMeasurement({ nonce: nonceFor(907) }), arch: "ia32" },
				{ ...makeMeasurement({ nonce: nonceFor(908) }), nonce: "ABCDEF0123456789abcdef0123456789" },
				{ ...makeMeasurement({ nonce: nonceFor(909) }), nonce: "short" },
				{ ...makeMeasurement({ nonce: nonceFor(910) }), day: "2026-02-29" },
			];
			for (const invalid of invalidPayloads) {
				const res = postMeasure(JSON.stringify(invalid));
				strictEqual(res.status, 400);
				deepStrictEqual(JSON.parse(res.body), { error: "invalid_measurement" });
			}

			for (const wrongDay of ["2026-04-30", "2026-05-02"]) {
				const res = postMeasure(JSON.stringify(makeMeasurement({ day: wrongDay, nonce: nonceFor(911) })));
				strictEqual(res.status, 400);
				deepStrictEqual(JSON.parse(res.body), { error: "day_not_current" });
			}

			strictEqual(collector.handleRequest({ method: "POST", url: "/v1/measure?foo=1", body: "{}" }).status, 400);
			const badMeasureMethod = collector.handleRequest({ method: "GET", url: "/v1/measure" });
			strictEqual(badMeasureMethod.status, 405);
			strictEqual(badMeasureMethod.headers.allow, "POST");
			const badStatsMethod = collector.handleRequest({ method: "POST", url: "/v1/stats?day=2026-05-01" });
			strictEqual(badStatsMethod.status, 405);
			strictEqual(badStatsMethod.headers.allow, "GET");
			strictEqual(collector.handleRequest({ method: "GET", url: "/v1/stats?day=2026-05-01&platform=linux" }).status, 400);
			strictEqual(collector.handleRequest({ method: "GET", url: "/v1/stats?day=2026-02-29" }).status, 400);
			strictEqual(collector.handleRequest({ method: "GET", url: "/unknown" }).status, 404);

			// Advance past 2026-05-01 UTC so the completed daily snapshot becomes readable.
			nowMs = Date.parse("2026-05-02T00:00:01.000Z");
			const day1Stats = collector.handleRequest({ method: "GET", url: "/v1/stats?day=2026-05-01" });
			strictEqual(day1Stats.status, 200);
			deepStrictEqual(JSON.parse(day1Stats.body) as DailyStatsSnapshot, {
				v: 1,
				day: "2026-05-01",
				counts: { install: MIN_PUBLISHED_COUNT, active: MIN_PUBLISHED_COUNT },
				activeBy: {
					version: { "0.9.10": MIN_PUBLISHED_COUNT },
					platform: { linux: MIN_PUBLISHED_COUNT },
					arch: { x64: MIN_PUBLISHED_COUNT },
				},
			});

			// Past-day dedup keys are discarded on UTC rollover, so day-1 nonces count fresh on day 2.
			for (let i = 1; i <= MIN_PUBLISHED_COUNT; i++) {
				const day2Active = makeMeasurement({
					event: "active",
					day: "2026-05-02",
					nonce: nonceFor(300 + i),
				});
				strictEqual(postMeasure(JSON.stringify(day2Active)).status, 202);
			}
			nowMs = Date.parse("2026-05-03T00:00:01.000Z");
			const day2Stats = collector.handleRequest({ method: "GET", url: "/v1/stats?day=2026-05-02" });
			strictEqual(day2Stats.status, 200);
			deepStrictEqual(JSON.parse(day2Stats.body) as DailyStatsSnapshot, {
				v: 1,
				day: "2026-05-02",
				counts: { active: MIN_PUBLISHED_COUNT },
				activeBy: {
					version: { "0.9.10": MIN_PUBLISHED_COUNT },
					platform: { linux: MIN_PUBLISHED_COUNT },
					arch: { x64: MIN_PUBLISHED_COUNT },
				},
			});
		} finally {
			collector.close();
		}
	});
});
