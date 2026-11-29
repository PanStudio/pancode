// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ACP_CONNECTION_MODEL_LIMIT,
	catalogMayBeCut,
	MODEL_CONNECTION_PATHS,
	modelAfterConnectionChange,
	modelOptions,
	OTHER_MODEL,
} from "../client/pages/model-picker-model.js";

test("modelOptions offers the connection's catalog, keeps a saved id it lacks, and ends with a typed escape", () => {
	const options = modelOptions(["mercury-2.5", "mercury-2", "mercury-2.5"], "mercury-2", "mercury-2.5");
	assert.deepEqual(
		options.map((option) => option.value),
		["", "mercury-2", "mercury-2.5", OTHER_MODEL],
	);
	assert.equal(options[0]?.label, "Use connection default · mercury-2.5");
	assert.equal(options.at(-1)?.label, "Advanced: unverified model id…");

	const stale = modelOptions(["a", "b"], "retired-model", null);
	assert.deepEqual(stale[1], { value: "retired-model", label: "retired-model · not in this connection's list" });
	assert.equal(stale[0]?.label, "Use connection default", "an unknown default is not guessed");
});

test("a catalog as long as the wire allows may be cut, and says so", () => {
	assert.equal(catalogMayBeCut(Array.from({ length: ACP_CONNECTION_MODEL_LIMIT }, (_, index) => `m${index}`)), true);
	assert.equal(catalogMayBeCut(["one", "two"]), false);
});

test("a connection change keeps the model only when the new connection lists it", () => {
	assert.equal(modelAfterConnectionChange("mercury-2", ["mercury-2.5", "mercury-2"]), "mercury-2");
	assert.equal(modelAfterConnectionChange("gpt-6-astra", ["mercury-2.5"]), "");
	assert.equal(modelAfterConnectionChange("gpt-6-astra", null), "", "an unread catalog cannot vouch for the model");
	assert.equal(modelAfterConnectionChange("", ["mercury-2.5"]), "");
});

test("every model setting names the connection whose catalog it picks from", () => {
	assert.equal(MODEL_CONNECTION_PATHS["chat.model"], "chat.connection");
	assert.equal(MODEL_CONNECTION_PATHS["fleet.default.model"], "fleet.default.connection");
	assert.equal(MODEL_CONNECTION_PATHS["context.memory.model"], "context.memory.connection");
	assert.equal(MODEL_CONNECTION_PATHS["context.compaction.model"], "chat.connection");
});
