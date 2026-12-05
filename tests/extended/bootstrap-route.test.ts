// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, throws } from "node:assert/strict";
import { it } from "node:test";
import { resolveBootstrapRoute } from "../../src/cli/bootstrap-generate.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";

it("names the current routing keys when bootstrap has no route", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.default = { ...settings.fleet.default, connection: null };
	throws(
		() => resolveBootstrapRoute(settings),
		(error: Error) => {
			match(error.message, /leaves slot harness unset/);
			match(error.message, /fleet\.default has no connection/);
			match(error.message, /set fleet\.default\.connection/);
			return !/workers\./.test(error.message);
		},
	);
});

it("honors the context-bootstrap slot and falls back to chat when it is unset", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat = { ...settings.chat, connection: "chat-conn", model: "chat-model", thinkingLevel: "low" };
	settings.presets = { use: "p", p: { workers: "scout-conn/scout-model" } };
	deepStrictEqual(resolveBootstrapRoute(settings), {
		connection: "chat-conn",
		model: "chat-model",
		thinkingLevel: "low",
	});

	settings.presets = { use: "p", p: { workers: "scout-conn/scout-model", harness: "boot-conn/boot-model:medium" } };
	deepStrictEqual(resolveBootstrapRoute(settings), {
		connection: "boot-conn",
		model: "boot-model",
		thinkingLevel: "medium",
	});
});
