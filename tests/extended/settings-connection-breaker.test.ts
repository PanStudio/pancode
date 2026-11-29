// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { strictEqual } from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_SETTINGS } from "../../src/core/defaults.js";
import type { RouteBreakerView } from "../../src/domains/dispatch/contract.js";
import { connectionRows } from "../../src/interactive/overlays/settings-connection-rows.js";

function settingsWithConnections() {
	const settings = structuredClone(DEFAULT_SETTINGS);
	settings.connections = [
		{ id: "mini", runtime: "openai-compat", url: "http://mini:8080", defaultModel: "qwen" },
		{ id: "dragon", runtime: "openai-compat", url: "http://dragon:8080", defaultModel: "llama" },
	];
	return settings;
}

function route(overrides: Partial<RouteBreakerView>): RouteBreakerView {
	return {
		connectionId: "mini",
		runtimeId: "openai-compat",
		wireModelId: "qwen",
		state: "open",
		remainingMs: 41_200,
		reason: "connection-transient",
		consecutiveFailures: 1,
		...overrides,
	};
}

describe("settings targets rows show the in-session breaker", () => {
	it("renders an open route with its remaining time and a probing route by phrase", () => {
		const routes = [
			route({}),
			route({ wireModelId: "coder", state: "closed", remainingMs: 0, reason: "target-overloaded" }),
			route({ connectionId: "dragon", wireModelId: "llama", state: "probing", remainingMs: 0 }),
		];
		const [mini, dragon] = connectionRows(settingsWithConnections(), { getRouteBreakers: () => routes });
		strictEqual(mini?.connectionConsole?.health.text, "○ paused 42s");
		strictEqual(mini?.connectionConsole?.health.tone, "unhealthy");
		strictEqual(
			mini?.help,
			"Last probe: never · Breaker: qwen paused 42s after connection-transient; coder 1 failure (target-overloaded)",
		);
		strictEqual(dragon?.connectionConsole?.health.text, "◐ probing");
		strictEqual(dragon?.help?.endsWith("Breaker: llama probing after connection-transient"), true);
	});

	it("keeps probe health when no route on the target carries breaker state", () => {
		const [mini] = connectionRows(settingsWithConnections(), { getRouteBreakers: () => [] });
		strictEqual(mini?.connectionConsole?.health.text, "? unknown");
		strictEqual(mini?.help, "Last probe: never");
	});
});
