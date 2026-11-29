// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionConfig, SetConfigOption } from "../../contracts/session-config.js";
import type {
	AcpSafeSettings as SafeSettings,
	AcpSafeSettingsPatch as SafeSettingsPatch,
} from "../../contracts/wire.js";
import { formatTime } from "../api/clock.js";
import { ACP_CONNECTION_MODEL_LIMIT, catalogMayBeCut, type ModelOption } from "../pages/model-picker-model.js";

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

export function savedRoutePatch(draft: RouteDraft, reported: RouteDraft): SafeSettingsPatch {
	const patch: SafeSettingsPatch = {};
	if (draft.connection !== reported.connection) patch["chat.connection"] = draft.connection || null;
	if (draft.model !== reported.model) patch["chat.model"] = draft.model || null;
	if (draft.thinking !== reported.thinking)
		patch["chat.thinkingLevel"] = draft.thinking as NonNullable<SafeSettingsPatch["chat.thinkingLevel"]>;
	return patch;
}

/** Capabilities come from the engine's resolution of this exact connection and model. */
export function modelThinkingLevels(
	config: SessionConfig | undefined,
	model: string,
	catalog: Readonly<Record<string, readonly string[]>> | undefined,
	conversation: boolean,
): readonly string[] {
	const declared = conversation
		? config?.options.find((row) => row.id === "model")?.options.find((row) => row.value === model)?.thinkingLevels
		: catalog?.[model];
	if (declared) return declared;
	if (conversation && config?.options.find((row) => row.id === "model")?.currentValue === model)
		return config.options.find((row) => row.id === "thinkingLevel")?.options.map((row) => row.value) ?? [];
	return [];
}

export function draftWithSupportedThinking(draft: RouteDraft | null, levels: readonly string[]): RouteDraft | null {
	if (!draft || levels.length === 0 || levels.includes(draft.thinking)) return draft;
	return { ...draft, thinking: draft.thinking === "off" ? (levels[0] ?? "off") : (levels.at(-1) ?? "off") };
}

/** Session configuration is the authority for eligible connections and current model choices. */
export function routePickerChoices(
	config: SessionConfig | undefined,
	draft: RouteDraft,
	inventory: ReadonlyArray<{ id: string; models: readonly string[] }> | undefined,
): {
	connections: ModelOption[];
	models: ModelOption[];
	connectionEditable: boolean;
	modelEditable: boolean;
	needsConnectionSetup: boolean;
} {
	const connectionControl = config?.options.find((option) => option.id === "connection");
	const modelControl = config?.options.find((option) => option.id === "model");
	const connections: ModelOption[] = (connectionControl?.options ?? []).map((row) => ({
		value: row.value,
		label: row.name,
	}));
	if (draft.connection && !connections.some((row) => row.value === draft.connection))
		connections.unshift({ value: draft.connection, label: draft.connection });
	if (!draft.connection)
		connections.unshift({
			value: "",
			label: config?.connection === null ? "No connection selected" : "Connection not reported",
		});
	const current = draft.connection === (config?.connection ?? "");
	const models: ModelOption[] = current
		? (modelControl?.options ?? []).map((row) => ({ value: row.value, label: row.name }))
		: (inventory?.find((row) => row.id === draft.connection)?.models ?? []).map((model) => ({
				value: model,
				label: model,
			}));
	if (draft.model && !models.some((row) => row.value === draft.model))
		models.unshift({ value: draft.model, label: `${draft.model} · not in the reported choices` });
	if (!draft.model) models.push({ value: "", label: "Use connection default" });
	return {
		connections,
		models,
		connectionEditable: (connectionControl?.options.length ?? 0) > 0,
		modelEditable: models.some((row) => row.value !== draft.model),
		needsConnectionSetup: config?.connection === null && connectionControl === undefined,
	};
}

/** An absent control reports no capability; an empty capability list does not mean thinking is off. */
export function thinkingControlNote(
	config: SessionConfig | undefined,
	draft: RouteDraft,
	levels: readonly string[],
): string | null {
	if (
		draft.connection === (config?.connection ?? "") &&
		draft.model === config?.options.find((row) => row.id === "model")?.currentValue
	) {
		const control = config?.options.find((row) => row.id === "thinkingLevel");
		if (control?.notice) return control.notice;
		if (!control) return "PanCode has not reported a thinking control for this conversation.";
	}
	if (levels.length === 0)
		return "No thinking choices are reported for this model. PanCode will resolve its thinking behavior when the model is applied.";
	if (levels.length === 1 && levels[0] === "off") return "This model reports thinking off as its only supported choice.";
	return null;
}

export function thinkingChoices(draft: RouteDraft, levels: readonly string[]): ModelOption[] {
	return [
		...(levels.includes(draft.thinking)
			? []
			: [
					{
						value: draft.thinking,
						label: draft.thinking ? `${draft.thinking} · reported for the current model` : "Not reported",
					},
				]),
		...levels.map((level) => ({ value: level, label: level })),
	];
}

/**
 * Why the picker shows the remembered models instead of a fresh list. `unsupported` means the connection's runtime
 * cannot list its models at all, which said "did not answer" about a connection that answers chat fine.
 */
export function catalogFallbackNote(connection: string, reason: string | null | undefined): string {
	if (reason === "unsupported")
		return `${connection} cannot list its models. These are the models PanCode knows for it.`;
	return `${connection} did not answer (${reason ?? "no reason reported"}). These are the models PanCode last knew for it.`;
}

/**
 * The line under the picker's fields: where the chosen connection's models came from and how many there are. Its
 * wording differs from the settings page's catalog note, so the two do not share code.
 */
export function catalogNote(input: {
	/** The chosen connection; empty when none is chosen. */
	readonly connection: string;
	readonly models: readonly string[] | null;
	readonly asking: boolean;
	readonly answer: { readonly healthy: boolean; readonly reason?: string | null } | undefined;
	readonly answeredAt: number;
	/** The failed check's message, or null when it did not fail. */
	readonly error: string | null;
}): string {
	const { connection, models, answer } = input;
	if (connection === "") return "Select a connection before applying a model to this conversation.";
	if (input.asking) return `Asking ${connection} for its models…`;
	const cut =
		models !== null && catalogMayBeCut(models)
			? ` PanCode lists at most ${ACP_CONNECTION_MODEL_LIMIT} models per connection.`
			: "";
	const count = models === null ? "" : ` ${models.length} ${models.length === 1 ? "model" : "models"}.`;
	if (answer?.healthy)
		return `${connection} answered at ${formatTime(new Date(input.answeredAt).toISOString())}.${count}${cut}`;
	if (answer) return `${catalogFallbackNote(connection, answer.reason)}${cut}`;
	if (input.error !== null)
		return `The check failed: ${input.error} These are the models PanCode last knew for it.${cut}`;
	return `The models PanCode knows for ${connection}.${count}${cut}`;
}
