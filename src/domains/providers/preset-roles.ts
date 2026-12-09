// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The resolved route of every preset role, as one table `/preset` prints and `pancode doctor` reports. Residency comes
 * from what the connection's last probe saw; nothing here sends a request.
 */

import type { PancodeSettings } from "../../core/config.js";
import { isSideSlot, PRESET_SLOTS, presetRoute, sideRoute } from "../../core/presets.js";
import type { ConnectionStatus } from "./contract.js";
import { modelResidencyForStatus } from "./model-discovery.js";

type RoleSettings = Readonly<Pick<PancodeSettings, "presets" | "chat" | "connections" | "fleet">>;
type StatusOf = (connectionId: string) => Pick<ConnectionStatus, "discoveredModelStates"> | null | undefined;

export interface PresetRoleRow {
	slot: string;
	/** `connection/model[:thinking]`, or null when the role has no route. */
	route: string | null;
	source: "slot" | "chat" | "fleet default" | "off";
	/** The residency word when the probe knew it. */
	residency: "resident" | "loading" | "absent" | null;
	/** Set for a side role whose slot route is not resident: it runs on the chat route instead. */
	fallback: string | null;
}

const routeText = (connection: string | null, model: string | null, thinking: string | null) =>
	connection === null ? null : `${connection}${model ? `/${model}` : ""}${thinking ? `:${thinking}` : ""}`;

export function presetRoleRows(settings: RoleSettings, statusOf: StatusOf): PresetRoleRow[] {
	const chatRoute = routeText(settings.chat.connection ?? null, settings.chat.model ?? null, null);
	return PRESET_SLOTS.map((slot): PresetRoleRow => {
		const set = presetRoute(settings, slot);
		const resolved = isSideSlot(slot)
			? sideRoute(settings, slot)
			: set !== null
				? {
						connection: set.connection,
						model: set.model ?? settings.connections.find((entry) => entry.id === set.connection)?.defaultModel ?? null,
						thinkingLevel: set.thinkingLevel,
						source: "slot" as const,
					}
				: slot === "chat"
					? {
							connection: settings.chat.connection ?? null,
							model: settings.chat.model ?? null,
							thinkingLevel: null,
							source: "chat" as const,
						}
					: slot === "vision"
						? { connection: null, model: null, thinkingLevel: null, source: "off" as const }
						: {
								connection: settings.fleet.default.connection ?? null,
								model: settings.fleet.default.model ?? null,
								thinkingLevel: null,
								source: "fleet default" as const,
							};
		const word =
			resolved.connection && resolved.model
				? modelResidencyForStatus(statusOf(resolved.connection), resolved.model)
				: "unknown";
		const residency = word === "unknown" ? null : word;
		const cold = isSideSlot(slot) && resolved.source === "slot" && (residency === "absent" || residency === "loading");
		return {
			slot,
			route: routeText(resolved.connection, resolved.model, resolved.thinkingLevel),
			source: resolved.source,
			residency,
			fallback: cold ? (chatRoute ?? "no chat route") : null,
		};
	});
}

export function formatPresetRoleRow(row: PresetRoleRow): string {
	const facts = [row.source, row.residency, row.fallback === null ? null : `runs on chat ${row.fallback}`].filter(
		Boolean,
	);
	return `${row.slot} ${row.route ?? "(none)"} (${facts.join(", ")})`;
}
