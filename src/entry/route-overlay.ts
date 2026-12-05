// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import type { PancodeSettings } from "../core/config.js";
import { applyPresetSideRoutes, presetRoutingPatch } from "../core/session-routing.js";
import type { BootOptions } from "./boot-options.js";

/**
 * Settings as a session started with `--preset`, `--connection`/`--model` (and `run`'s
 * `--thinking`/`--autonomy`) sees them: the active preset's chat, memory and workers routes on their leaves, then the
 * explicit route flags over them. The caller's copy is untouched, so settings.yaml never learns the session's route.
 */
export function applyRouteOverlay(
	settings: PancodeSettings,
	overrides:
		| Pick<NonNullable<BootOptions["headless"]>, "connection" | "model" | "thinking" | "autonomy" | "preset">
		| undefined,
): PancodeSettings {
	const next = structuredClone(settings);
	if (overrides?.preset !== undefined) next.presets.use = overrides.preset;
	const routed = presetRoutingPatch(next, next.presets.use);
	Object.assign(next.chat, routed.orchestrator);
	Object.assign(next.context.memory, routed.background);
	Object.assign(next.fleet.default, routed.workersDefault);
	applyPresetSideRoutes(next);
	if (!overrides) return next;
	const previousConnection = next.chat.connection;
	if (overrides.connection !== undefined) {
		next.chat.connection = overrides.connection;
		if (overrides.model === undefined && (previousConnection !== overrides.connection || !next.chat.model)) {
			const connection = next.connections.find((entry) => entry.id === overrides.connection);
			if (connection) next.chat.model = connection.defaultModel ?? null;
		}
	}
	if (overrides.model !== undefined) next.chat.model = overrides.model;
	if (overrides.thinking !== undefined) next.chat.thinkingLevel = overrides.thinking;
	if (overrides.autonomy !== undefined) next.safety.autonomy = overrides.autonomy;
	return next;
}
