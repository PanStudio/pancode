// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * A goal thread's own Panos configuration: the thread record carries it (`src/domains/session/thread-store.ts`) and
 * the settings stack layers it above the project's local file (`settings-layers.ts`). The shapes are the settings'
 * own: `routes` and `agents` are a preset body's slots and pins, `autonomy` is `safety.autonomy`. An unset key falls
 * through to the layers below.
 */
import { type AutonomyLevel, isAutonomyLevel } from "../lib/autonomy/autonomy.js";
import type { PancodeSettings } from "./config.js";
import { isPresetSlot, type PresetSlot, parseSlotRoute } from "./presets.js";
import type { RoutingPatch } from "./session-routing.js";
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

/**
 * The settings blob a thread config layers above the project's local file. `merged` is the stack below it, raw.
 * Routes and agent pins land in every preset slot by slot, so an unset slot or pin keeps the live preset's own; with
 * no preset active the chat and workers routes also land on their leaves, and with no preset defined the other slots
 * are dropped. Yolo needs the operator's own acceptance, which only the user file carries.
 */
export function threadSettingsBlob(
	config: ThreadConfig,
	merged: Readonly<Record<string, unknown>>,
	drop: (path: string, message: string) => void,
): Record<string, unknown> {
	const blob: Record<string, unknown> = {};
	if (config.autonomy !== undefined) {
		const accepted = isRecord(merged.safety) && merged.safety.yoloAccepted === true;
		if (config.autonomy === "yolo" && !accepted)
			drop("safety.autonomy", "thread autonomy yolo needs yolo accepted in user settings; kept the layers below");
		else blob.safety = { autonomy: config.autonomy };
	}
	const routes = Object.entries(config.routes ?? {});
	const agents = config.agents ?? {};
	if (routes.length === 0 && Object.keys(agents).length === 0) return blob;
	const presets = isRecord(merged.presets) ? merged.presets : {};
	// Every preset carries the thread's slots, so whichever one is live (saved, or a session's /preset) routes them.
	const names = Object.keys(presets).filter((name) => name !== "use" && isRecord(presets[name]));
	const body = { ...Object.fromEntries(routes), ...(Object.keys(agents).length > 0 ? { agents } : {}) };
	if (names.length > 0) blob.presets = Object.fromEntries(names.map((name) => [name, body]));
	if (typeof presets.use === "string" && names.includes(presets.use)) return blob;
	// With no preset active the chat and workers routes live on their leaves, as in any settings file.
	for (const [slot, text] of routes) {
		const route = parseSlotRoute(text as string);
		const leaf = slot === "chat" ? "chat" : slot === "workers" ? "fleet" : null;
		if (route === null || leaf === null) {
			if (names.length === 0) drop(`presets.${slot}`, `thread route '${slot}' needs a preset; define one in settings`);
			continue;
		}
		const fields = {
			connection: route.connection,
			model: route.model,
			...(route.thinkingLevel !== null ? { thinkingLevel: route.thinkingLevel } : {}),
		};
		if (leaf === "chat") blob.chat = fields;
		else blob.fleet = { default: fields };
	}
	if (names.length === 0 && Object.keys(agents).length > 0)
		drop("presets.agents", "thread agent pins need a preset; define one in settings");
	return blob;
}

/**
 * The session routing a thread's chat and workers routes give, applied at session scope when a session of the thread
 * is created or resumed. Null when the thread routes neither, so every other session keeps the route it has.
 */
export function threadRoutingPatch(
	config: ThreadConfig,
	settings: Readonly<Pick<PancodeSettings, "connections">>,
): RoutingPatch | null {
	const leg = (slot: "chat" | "workers") => {
		const route = config.routes?.[slot] === undefined ? null : parseSlotRoute(config.routes[slot]);
		const connection = route && settings.connections.find((entry) => entry.id === route.connection);
		// A route on a connection these settings do not define is dropped by the layer too; keep the session's own.
		if (!route || !connection) return undefined;
		return {
			connection: route.connection,
			model: route.model ?? connection.defaultModel ?? null,
			...(route.thinkingLevel !== null ? { thinkingLevel: route.thinkingLevel } : {}),
		};
	};
	const orchestrator = leg("chat");
	const workersDefault = leg("workers");
	if (orchestrator === undefined && workersDefault === undefined) return null;
	return {
		...(orchestrator !== undefined ? { orchestrator } : {}),
		...(workersDefault !== undefined ? { workersDefault } : {}),
	};
}
