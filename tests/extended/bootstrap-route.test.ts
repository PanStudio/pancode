// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { deepStrictEqual, match, throws } from "node:assert/strict";
import { it } from "node:test";
import { resolveBootstrapRoute } from "../../src/cli/bootstrap-generate.js";
import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";

it("names the current fleet settings keys when bootstrap has no route", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.fleet.agentProfiles = {};
	settings.fleet.default = { ...settings.fleet.default, connection: null };
	throws(
		() => resolveBootstrapRoute(settings),
		(error: Error) => {
			match(error.message, /fleet\.agentProfiles\.context-bootstrap is unbound/);
			match(error.message, /fleet\.default has no connection/);
			match(error.message, /set fleet\.default\.connection/);
			return !/workers\./.test(error.message);
		},
	);
});

it("honors context-bootstrap bindings and does not fall back to scout bindings", () => {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.chat = { ...settings.chat, connection: "chat-conn", model: "chat-model", thinkingLevel: "low" };
	settings.fleet.profiles = {
		scoutProfile: { connection: "scout-conn", model: "scout-model", thinkingLevel: "off" },
		bootstrapProfile: { connection: "boot-conn", model: "boot-model", thinkingLevel: "medium" },
	};
	settings.fleet.agentProfiles = { scout: "scoutProfile" };
	deepStrictEqual(resolveBootstrapRoute(settings), {
		connection: "chat-conn",
		model: "chat-model",
		thinkingLevel: "low",
	});

	settings.fleet.agentProfiles = { scout: "scoutProfile", "context-bootstrap": "bootstrapProfile" };
	deepStrictEqual(resolveBootstrapRoute(settings), {
		connection: "boot-conn",
		model: "boot-model",
		thinkingLevel: "medium",
	});
});
