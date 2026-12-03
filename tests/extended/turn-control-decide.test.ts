// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { it } from "node:test";
import { parse } from "yaml";
import { DEFAULT_SETTINGS, SETTINGS_SCAFFOLD_YAML } from "../../src/core/defaults.js";
import { settingsChangeKind } from "../../src/core/settings-change-kind.js";
import { validateSettings } from "../../src/core/settings-validate.js";
import type { TurnFacts } from "../../src/lib/turn-control/index.js";
import { decide, decisionHash, factsDigest, renderCollectedBlock } from "../../src/lib/turn-control/index.js";

const facts = (overrides: Partial<TurnFacts> = {}): TurnFacts => ({
	explicitConstraints: false,
	finishedDetachedBatchIds: [],
	...overrides,
});
const on = { hooks: ["detached-collection" as const] };

it("collects finished batches only when the hook is on and no explicit constraints apply", () => {
	deepStrictEqual(decide(facts({ finishedDetachedBatchIds: ["a", "b"] }), on), {
		kind: "collect",
		batchIds: ["a", "b"],
	});
	deepStrictEqual(decide(facts(), on), { kind: "none", reason: "nothing-finished" });
	deepStrictEqual(decide(facts({ finishedDetachedBatchIds: ["a"] }), { hooks: [] }), {
		kind: "none",
		reason: "off",
	});
	deepStrictEqual(decide(facts({ explicitConstraints: true, finishedDetachedBatchIds: ["a"] }), on), {
		kind: "none",
		reason: "constraints",
	});
});

it("hashes decisions and facts stably and hands the collected results over whole", () => {
	strictEqual(decisionHash({ kind: "collect", batchIds: ["a"] }), decisionHash({ kind: "collect", batchIds: ["a"] }));
	strictEqual(factsDigest(facts()), factsDigest(facts()));
	strictEqual(
		renderCollectedBlock("sealed findings"),
		"[Collected]\nThese detached runs finished and PanCode collected them; their sealed run records are the durable record. Use these results for synthesis and do not call monitor to collect them again.\n\nsealed findings",
	);
	// Collect fits each batch and leaves pointers for what it cuts; cutting again here dropped answers with none.
	strictEqual(renderCollectedBlock("x".repeat(9000)).endsWith("x".repeat(9000)), true);
});

it("round-trips the defaults and refuses a retired or invented hook", () => {
	const defaults = validateSettings(parse(SETTINGS_SCAFFOLD_YAML));
	deepStrictEqual(defaults.issues, []);
	deepStrictEqual(defaults.settings.turnControl, DEFAULT_SETTINGS.turnControl);
	// `pancode upgrade` removed the retired values from the user file; the reader no longer drops them.
	const home = validateSettings({
		turnControl: {
			hooks: ["orientation", "detached-collection"],
			orientation: { maxSplit: 4, maxCostUsdPerTurn: null },
		},
	});
	deepStrictEqual(
		home.issues.map((issue) => issue.path),
		["turnControl.orientation", "turnControl.hooks[0]"],
	);
	strictEqual(home.issues[0]?.message, "unknown key");
	const unknown = validateSettings({ turnControl: { hooks: ["invented"] } });
	strictEqual(unknown.issues[0]?.path, "turnControl.hooks[0]");
	match(unknown.issues[0]?.message ?? "", /detached-collection/);
	for (const key of ["turnControl", "turnControl.hooks"]) strictEqual(settingsChangeKind(key), "nextTurn", key);
});
