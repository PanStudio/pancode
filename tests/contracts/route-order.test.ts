// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";
import { orderTargets } from "../../src/domains/dispatch/route-order.js";
import type { RouteObservation } from "../../src/domains/dispatch/route-policy.js";

function observation(
	qualityLabel: RouteObservation["qualityLabel"],
	costUsd: number | null,
	endToEndMs: number | null,
	reliability: RouteObservation["reliability"] = "success",
): RouteObservation {
	const completed = reliability === "success" && qualityLabel !== "fail";
	return {
		qualityLabel,
		reliability,
		firstPass: reliability === "success",
		completedCostUsd: completed ? costUsd : null,
		completedEndToEndMs: completed ? endToEndMs : null,
		cacheRead: false,
		queueWaitMs: 0,
	};
}

function passes(count: number, costUsd: number | null, endToEndMs: number | null): RouteObservation[] {
	return Array.from({ length: count }, () => observation("pass", costUsd, endToEndMs));
}

function failures(count: number): RouteObservation[] {
	return Array.from({ length: count }, () => observation("fail", 0.05, 30_000, "failure"));
}

describe("route-order", () => {
	it("keeps the listed order when targets have no history", () => {
		const result = orderTargets(["litellm/a", "litellm/b", "litellm/c"], () => []);
		deepStrictEqual(result.targets, ["litellm/a", "litellm/b", "litellm/c"]);
		deepStrictEqual(result.reasons, [
			"0 of 6 labels, keeps its place",
			"0 of 6 labels, keeps its place",
			"0 of 6 labels, keeps its place",
		]);
	});

	it("reorders measured targets once they reach six labels and clear the floors", () => {
		const samples: Record<string, RouteObservation[]> = {
			slow: passes(6, 0.2, 80_000),
			fast: passes(9, 0.03, 41_000),
		};
		const result = orderTargets(["slow", "fast"], (target) => samples[target] ?? []);
		deepStrictEqual(result.targets, ["fast", "slow"]);
		strictEqual(result.reasons[0], "q 0.70, $0.03, 41 s, 9 labels");
		strictEqual(result.reasons[1], "q 0.61, $0.20, 80 s, 6 labels");
	});

	it("keeps an unmeasured target in its listed place while reordering measured ones", () => {
		const samples: Record<string, RouteObservation[]> = {
			fresh: passes(2, 0.01, 5_000),
			slow: passes(6, 0.2, 80_000),
			fast: passes(9, 0.03, 41_000),
		};
		const atStart = orderTargets(["fresh", "slow", "fast"], (target) => samples[target] ?? []);
		deepStrictEqual(atStart.targets, ["fresh", "fast", "slow"]);
		strictEqual(atStart.reasons[0], "2 of 6 labels, keeps its place");

		const inMiddle = orderTargets(["slow", "fresh", "fast"], (target) => samples[target] ?? []);
		deepStrictEqual(inMiddle.targets, ["fast", "fresh", "slow"]);
		strictEqual(inMiddle.reasons[1], "2 of 6 labels, keeps its place");

		const atEnd = orderTargets(["slow", "fast", "fresh"], (target) => samples[target] ?? []);
		deepStrictEqual(atEnd.targets, ["fast", "slow", "fresh"]);
		strictEqual(atEnd.reasons[2], "2 of 6 labels, keeps its place");
	});

	it("ranks a target under a floor after targets that clear it and never drops it", () => {
		const samples: Record<string, RouteObservation[]> = {
			weakQuality: [...passes(2, 0.01, 5_000), ...failures(6)],
			weakReliability: [
				...passes(6, 0.01, 5_000),
				...Array.from({ length: 10 }, () => observation("unmeasured", null, null, "failure")),
			],
			strong: passes(6, 0.05, 20_000),
		};
		const result = orderTargets(["weakQuality", "weakReliability", "strong"], (target) => samples[target] ?? []);
		deepStrictEqual(result.targets, ["strong", "weakQuality", "weakReliability"]);
		match(result.reasons[1] ?? "", /^q 0\.\d{2}, (?:rel 0\.\d{2}, )?below floor, 8 labels$/);
		match(result.reasons[2] ?? "", /^q 0\.\d{2}, rel 0\.\d{2}, below floor, 6 labels$/);
	});

	it("keeps listed order on ties", () => {
		const tied = passes(8, 0.04, 25_000);
		const result = orderTargets(["first", "second", "third"], () => tied);
		deepStrictEqual(result.targets, ["first", "second", "third"]);
	});
});
