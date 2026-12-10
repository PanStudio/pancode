// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Presets: named templates that map role slots to routes. `presets.use` names the active one; the session's routing
 * overlays its own choice (`--preset`, `/preset`) onto the effective view, so this module reads only that view.
 */

import type { PancodeSettings } from "./config.js";
import { isRecord } from "./type-guards.js";
import type { ThinkingLevel } from "./views/thinking-levels.js";
import { THINKING_LEVELS } from "./views/thinking-levels.js";

export const PRESET_SLOTS = [
	"chat",
	"architect",
	"critical",
	"workers",
	"harness",
	"memory",
	"compaction",
	"judge",
	"triage",
	"vision",
] as const;
export type PresetSlot = (typeof PRESET_SLOTS)[number];
/** Slots routed to dispatched workers or side models rather than the chat plane. */
export const WORKER_SLOTS: ReadonlyArray<PresetSlot> = ["architect", "critical", "workers", "harness", "vision"];

/** A named preset: slots to `connection/model[:thinking]` routes, plus agents pinned to another slot. */
export type PresetBody = { [slot in PresetSlot]?: string } & { agents?: Record<string, PresetSlot> };
/** `use` names the active preset; every other key is a preset. */
export type PresetSettings = { use: string | null } & { [name: string]: PresetBody | string | null };

const slotAgents = (slot: PresetSlot, ids: ReadonlyArray<string>) => ids.map((id) => [id, slot] as const);

/** The slot each built-in agent dispatches on; an agent not listed takes `workers`. */
export const AGENT_SLOTS: Readonly<Record<string, PresetSlot>> = Object.fromEntries([
	...slotAgents("critical", ["oracle", "debugger"]),
	...slotAgents("harness", [
		"scout",
		"beta-scout",
		"provenance",
		"researcher",
		"world-knowledge",
		"context-bootstrap",
		"wiki-repair",
	]),
	...slotAgents("workers", [
		"verifier",
		"tester",
		"reviewer",
		"coder",
		"implementer",
		"documenter",
		"wiki-writer",
		"git-master",
	]),
	...slotAgents("architect", ["architect"]),
]);

export interface SlotRoute {
	connection: string;
	/** Null takes the connection's default model. */
	model: string | null;
	/** Null when the route names none; the consumer keeps its own level. */
	thinkingLevel: ThinkingLevel | null;
}

/**
 * Strip an optional `:thinkingLevel` suffix. Only the known levels are recognised; anything else is part of the model
 * id, which can legitimately contain colons (OpenRouter's `model:exacto`).
 */
export function splitThinkingSuffix(pattern: string): { base: string; thinkingLevel?: ThinkingLevel } {
	const idx = pattern.lastIndexOf(":");
	if (idx === -1) return { base: pattern };
	const suffix = pattern.slice(idx + 1).trim();
	if (!(THINKING_LEVELS as ReadonlyArray<string>).includes(suffix)) return { base: pattern };
	const base = pattern.slice(0, idx).trim();
	return base ? { base, thinkingLevel: suffix as ThinkingLevel } : { base: pattern };
}

/** Parse `connection[/model][:thinking]`; null for an empty connection. */
export function parseSlotRoute(text: string): SlotRoute | null {
	const { base, thinkingLevel } = splitThinkingSuffix(text.trim());
	const slash = base.indexOf("/");
	const connection = (slash === -1 ? base : base.slice(0, slash)).trim();
	const model = slash === -1 ? "" : base.slice(slash + 1).trim();
	if (!connection) return null;
	return { connection, model: model || null, thinkingLevel: thinkingLevel ?? null };
}

/** `use` names the active preset; the rest would resolve through Object.prototype on a plain map. */
export function isReservedPresetName(name: string): boolean {
	return name === "use" || name === "__proto__" || name === "constructor" || name === "prototype";
}

const PRESET_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/u;

/** Whether `name` is a valid preset name (a non-option route word that is not a reserved presets key). */
export function isValidPresetName(name: string): boolean {
	return PRESET_NAME_PATTERN.test(name) && !isReservedPresetName(name);
}

/** Defined preset names, in file order. */
export function presetNames(settings: Readonly<Pick<PancodeSettings, "presets">>): string[] {
	return Object.keys(settings.presets).filter((name) => !isReservedPresetName(name) && isRecord(settings.presets[name]));
}

function activePreset(settings: Readonly<Pick<PancodeSettings, "presets">>): PresetBody | null {
	const name = settings.presets.use;
	const body = name === null ? undefined : settings.presets[name];
	return isRecord(body) ? (body as PresetBody) : null;
}

/** The active preset's route for a slot, or null when no preset is active or it leaves the slot unset. */
export function presetRoute(settings: Readonly<Pick<PancodeSettings, "presets">>, slot: PresetSlot): SlotRoute | null {
	const text = activePreset(settings)?.[slot];
	return typeof text === "string" ? parseSlotRoute(text) : null;
}

/** The slot the active preset pins an agent to, when it pins one. */
export function presetAgentPin(
	settings: Readonly<Pick<PancodeSettings, "presets">>,
	agentId: string,
): PresetSlot | undefined {
	return activePreset(settings)?.agents?.[agentId];
}

/** The roles that run beside the chat plane: on their preset slot when the active preset sets it, else on the chat route. */
export const SIDE_SLOTS = ["memory", "compaction", "judge", "triage"] as const satisfies ReadonlyArray<PresetSlot>;
export type SideSlot = (typeof SIDE_SLOTS)[number];
export const isSideSlot = (slot: PresetSlot): slot is SideSlot => (SIDE_SLOTS as ReadonlyArray<string>).includes(slot);

/** `slot` when the active preset sets the slot, `chat` when the role follows the chat route. */
export type SideRoute = {
	model: string | null;
	/** The slot's `:thinking` suffix; null asks for off. */
	thinkingLevel: ThinkingLevel | null;
} & ({ source: "slot"; connection: string } | { source: "chat"; connection: string | null });

/**
 * The one route a side role resolves: the active preset's slot, its model defaulting to the connection's, else the
 * chat route. The slot is the only place these routes are configured.
 */
export function sideRoute(
	settings: Readonly<Pick<PancodeSettings, "presets" | "chat" | "connections">>,
	slot: SideSlot,
): SideRoute {
	const route = presetRoute(settings, slot);
	if (route === null) {
		return {
			connection: settings.chat.connection ?? null,
			model: settings.chat.model ?? null,
			thinkingLevel: null,
			source: "chat",
		};
	}
	const model = route.model ?? settings.connections.find((entry) => entry.id === route.connection)?.defaultModel ?? null;
	return { connection: route.connection, model, thinkingLevel: route.thinkingLevel, source: "slot" };
}

/**
 * Point the active preset's slot at `connection/model`, keeping the slot's `:thinking` suffix. A side role's route
 * lives only in a preset, so with none active there is nowhere to write it and the caller is told so.
 */
export function setActivePresetSlot(
	settings: Pick<PancodeSettings, "presets">,
	slot: PresetSlot,
	connection: string,
	model: string | null,
): void {
	const name = settings.presets.use;
	const body = name === null ? undefined : settings.presets[name];
	if (name === null || !isRecord(body)) {
		throw new Error(
			`the ${slot} route is a preset slot and no preset is active; set presets.use, or add ${slot}: ${connection}${model ? `/${model}` : ""} to a preset`,
		);
	}
	const thinking = presetRoute(settings, slot)?.thinkingLevel;
	(body as PresetBody)[slot] = `${connection}${model ? `/${model}` : ""}${thinking ? `:${thinking}` : ""}`;
}

/** The slot an agent dispatches on: the active preset's pin, else the built-in table, else `workers`. */
export function agentSlot(settings: Readonly<Pick<PancodeSettings, "presets">>, agentId: string): PresetSlot {
	return presetAgentPin(settings, agentId) ?? AGENT_SLOTS[agentId] ?? "workers";
}

/** The active preset's route for an agent (its slot, or the named slot), null when that slot is unset. */
export function agentRoute(
	settings: Readonly<Pick<PancodeSettings, "presets">>,
	agentId: string,
	slot?: PresetSlot,
): { slot: PresetSlot; route: SlotRoute | null } {
	const resolved = slot ?? agentSlot(settings, agentId);
	return { slot: resolved, route: presetRoute(settings, resolved) };
}

export function isPresetSlot(value: string): value is PresetSlot {
	return (PRESET_SLOTS as ReadonlyArray<string>).includes(value);
}
