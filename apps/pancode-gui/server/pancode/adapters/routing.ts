// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/** The routing view: the active preset's slots, the fleet default, and the slot each agent dispatches on. */
import { AGENT_SLOTS, agentSlot, PRESET_SLOTS, presetRoute } from "../../../../../src/core/presets.js";
import { readLayeredSettings, settingsSourceFor } from "../../../../../src/core/settings-layers.js";
import type { Routing } from "../../../contracts/connections-cli.js";

export function readRouting(cwd: string | null): Omit<Routing, "models" | "truncated"> {
	const { settings, sources } = readLayeredSettings(cwd);
	const runtime = (id: string | null): string | null =>
		settings.connections.find((connection) => connection.id === id)?.runtime ?? null;
	const preset = settings.presets.use;
	const active = preset === null ? null : settings.presets[preset];
	const pinned = typeof active === "object" && active !== null ? Object.keys(active.agents ?? {}) : [];
	const fleet = settings.fleet.default;
	return {
		preset,
		slots: PRESET_SLOTS.flatMap((slot) => {
			const route = presetRoute(settings, slot);
			return route
				? [
						{
							slot,
							connection: route.connection,
							runtime: runtime(route.connection),
							model: route.model,
							thinkingLevel: route.thinkingLevel ?? "off",
						},
					]
				: [];
		}),
		default: fleet.connection
			? {
					connection: fleet.connection,
					runtime: runtime(fleet.connection),
					model: fleet.model,
					thinkingLevel: fleet.thinkingLevel,
					source: settingsSourceFor(sources, "fleet.default.connection"),
				}
			: null,
		bindings: [...new Set([...Object.keys(AGENT_SLOTS), ...pinned])].sort().map((agentId) => {
			const slot = agentSlot(settings, agentId);
			const route = presetRoute(settings, slot);
			return {
				agentId,
				slot,
				connection: route?.connection ?? null,
				model: route?.model ?? null,
				resolved: route !== null,
			};
		}),
	};
}
