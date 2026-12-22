// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { ok, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { gainImproves, gainMoves, pairedGain } from "../../src/tools/verify/paired-grade.js";

/** Milliseconds per trial, lower is better. */
const steady = [100, 101, 99, 100, 102];

describe("grading a climb's change in paired trials", () => {
	it("stops on a base that moves by itself and passes one that holds still", () => {
		const drifting = pairedGain("min", steady, [80, 81, 78, 82, 79]);
		ok(gainMoves(drifting), "a commit 20% faster than itself is noise");
		// The same drift the other way is as noisy.
		ok(gainMoves(pairedGain("min", [80, 81, 78, 82, 79], steady)));
		strictEqual(gainMoves(pairedGain("min", steady, [101, 100, 100, 99, 101])), false);
	});

	it("passes a real gain, whichever way is better", () => {
		const faster = pairedGain("min", steady, [80, 82, 79, 80, 81]);
		ok(gainImproves(faster));
		ok(Math.abs(faster.median - 0.2) < 0.02, `median ${faster.median}`);
		ok(faster.low > 0 && faster.low <= faster.median && faster.median <= faster.high);
		ok(gainImproves(pairedGain("max", steady, [120, 121, 119, 122, 120])));
		strictEqual(gainImproves(pairedGain("max", steady, [80, 82, 79, 80, 81])), false, "a loss is no gain");
	});

	it("fails a gain inside the noise and one below the smallest gain", () => {
		// The median is 10% better, but two of five pairs are worse, so the interval holds zero.
		const wobbly = pairedGain("min", steady, [90, 91, 120, 88, 125]);
		ok(wobbly.median > 0.05);
		strictEqual(gainImproves(wobbly), false);
		const small = pairedGain("min", steady, [97, 98, 96, 97, 99]);
		strictEqual(gainImproves(small), false, "3% is below the usual 5%");
		ok(gainImproves(small, 0.02), "and enough for a contest that asks for 2%");
	});
});
