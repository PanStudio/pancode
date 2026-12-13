// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionConfig, SetConfigOption } from "../../contracts/session-config.js";
import type { AcpSafeSettings as SafeSettings } from "../../contracts/wire.js";

export type RouteScope = "conversation" | "every-project";
export type RouteDraft = { connection: string; model: string; thinking: string };

export function routeDraft(
	settings: SafeSettings | undefined,
	config: SessionConfig | undefined,
	scope: RouteScope,
): RouteDraft | null {
	if (scope === "every-project" && !settings) return null;
	if (scope === "conversation" && !config) return null;
	const chat = settings?.settings.chat;
	return {
		connection:
			(scope === "conversation" && config?.connection !== undefined ? config.connection : chat?.connection) ?? "",
		model:
			(scope === "conversation" ? config?.options.find((row) => row.id === "model")?.currentValue : chat?.model) ?? "",
		thinking:
			(scope === "conversation"
				? config?.options.find((row) => row.id === "thinkingLevel")?.currentValue
				: chat?.thinkingLevel) ?? (scope === "conversation" ? "" : "off"),
	};
}

export function conversationChanges(
	draft: RouteDraft,
	reported: RouteDraft,
	thinkingLevels?: readonly string[],
): SetConfigOption[] {
	const changes: SetConfigOption[] = [];
	if (draft.connection !== reported.connection) changes.push({ configId: "connection", value: draft.connection });
	if (draft.model !== "" && draft.model !== reported.model) changes.push({ configId: "model", value: draft.model });
	if (
		draft.thinking !== "" &&
		draft.thinking !== reported.thinking &&
		(thinkingLevels === undefined || thinkingLevels.includes(draft.thinking))
	)
		changes.push({ configId: "thinkingLevel", value: draft.thinking });
	return changes;
}
