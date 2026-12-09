// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A goal thread's own Panos configuration: the thread record carries it (`src/domains/session/thread-store.ts`) and
 * the settings stack layers it above the project's local file (`settings-layers.ts`). The shapes are the settings'
 * own: `routes` and `agents` are a preset body's slots and pins, `autonomy` is `safety.autonomy`. An unset key falls
 * through to the layers below.
 */
import { type AutonomyLevel, isAutonomyLevel } from "../lib/autonomy/autonomy.js";
import { isPresetSlot, type PresetSlot, parseSlotRoute } from "./presets.js";
import { isRecord } from "./type-guards.js";

export type ThreadConfig = {
	/** Preset slots to `connection[/model][:thinking]` routes. */
	routes?: { [slot in PresetSlot]?: string };
	autonomy?: AutonomyLevel;
	/** Agents pinned to a slot, as a preset's `agents`. */
	agents?: Record<string, PresetSlot>;
};

const CONFIG_KEYS: ReadonlySet<string> = new Set(["routes", "autonomy", "agents"]);
const RESERVED = new Set(["__proto__", "constructor", "prototype"]);

/** Why a stored or edited thread config is not one, or null when it is. */
export function threadConfigIssue(value: unknown): string | null {
	if (!isRecord(value)) return "config is not an object";
	for (const key of Object.keys(value)) if (!CONFIG_KEYS.has(key)) return `config has unknown key '${key}'`;
	const { routes, autonomy, agents } = value as ThreadConfig;
	if (routes !== undefined) {
		if (!isRecord(routes)) return "config routes is not a map";
		for (const [slot, route] of Object.entries(routes)) {
			if (!isPresetSlot(slot)) return `config routes names unknown slot '${slot}'`;
			if (typeof route !== "string" || parseSlotRoute(route) === null)
				return `config route '${slot}' is not connection[/model][:thinking]`;
		}
	}
	if (autonomy !== undefined && !isAutonomyLevel(autonomy)) return "config autonomy is not an autonomy level";
	if (agents !== undefined) {
		if (!isRecord(agents)) return "config agents is not a map";
		for (const [agent, slot] of Object.entries(agents)) {
			if (agent.trim().length === 0 || RESERVED.has(agent)) return `config agents names invalid agent '${agent}'`;
			if (typeof slot !== "string" || !isPresetSlot(slot)) return `config agent '${agent}' names unknown slot`;
		}
	}
	return null;
}
