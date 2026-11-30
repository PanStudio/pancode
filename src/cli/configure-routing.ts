// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { readSettings, updateSavedSettingsDocument } from "../core/config.js";
import { SettingsValidationError } from "../core/settings-issues.js";
import { validateSettings } from "../core/settings-validate.js";
import { isOrchestratorEligibleRuntime } from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import { runtimeNotRegistered } from "../domains/providers/runtime-not-registered.js";
import { chatPickerModels, inventoryNote, resolveSupportedWireModels } from "./configure-connection.js";
import type { ConfigurePrompts } from "./configure-prompts.js";

interface RouteSelectionIo {
	rl: Pick<ConfigurePrompts, "choose">;
	out: NodeJS.WritableStream;
	ok: (text: string) => void;
	warn: (text: string) => void;
}

// Effective settings resolve null to the connection default. Patch the saved
// document directly so selecting inheritance stays null even after validation.
function saveRoute(role: "chat" | "fleet" | "memory", connection: string | null, model: string | null): void {
	updateSavedSettingsDocument((saved) => {
		const document = saved as {
			chat?: Record<string, unknown>;
			fleet?: Record<string, unknown> & { default?: Record<string, unknown> };
			context?: Record<string, unknown> & { memory?: Record<string, unknown> };
		};
		if (role === "chat") document.chat = { ...document.chat, connection: connection, model };
		else if (role === "fleet")
			document.fleet = { ...document.fleet, default: { ...document.fleet?.default, connection: connection, model } };
		else
			document.context = { ...document.context, memory: { ...document.context?.memory, connection: connection, model } };
		const validation = validateSettings(document);
		if (validation.issues.length) throw new SettingsValidationError(validation.issues);
		return document;
	});
}

export async function assignConnection(io: RouteSelectionIo, role: "chat" | "fleet" | "memory"): Promise<void> {
	const settings = readSettings();
	const connections = settings.connections.filter((connection) => {
		const runtime = getRuntimeRegistry().get(connection.runtime);
		return role === "fleet" || (runtime !== null && isOrchestratorEligibleRuntime(runtime));
	});
	if (connections.length === 0 && role !== "memory") {
		io.warn("No eligible connections yet. Open Connections and add one first.");
		return;
	}
	const currentConnection =
		role === "chat"
			? settings.chat.connection
			: role === "fleet"
				? settings.fleet.default.connection
				: settings.context.memory.connection;
	const label = role === "chat" ? "Chat" : role === "fleet" ? "Fleet" : "Proactive memory";
	const connectionOptions = connections.map((connection) => ({
		connection,
		label: `${connection.id} · ${getRuntimeRegistry().get(connection.runtime)?.displayName ?? connection.runtime} · ${
			connection.defaultModel ?? "no default model"
		}`,
	}));
	const connectionChoices = connectionOptions.map((option) => option.label);
	const chatRoute = "Chat route · no memory model set";
	const currentChoice =
		role === "memory" && !currentConnection
			? chatRoute
			: (connectionOptions.find((option) => option.connection.id === currentConnection)?.label ??
				connectionChoices[0] ??
				"");
	const choice = await io.rl.choose(
		`${label} connection`,
		role === "memory" ? [chatRoute, ...connectionChoices] : connectionChoices,
		currentChoice,
		true,
	);
	if (choice === chatRoute) {
		saveRoute("memory", null, null);
		io.ok("Proactive memory uses the chat route because no memory model is set");
		return;
	}
	if (choice === null) return;
	const connection = connectionOptions.find((option) => option.label === choice)?.connection;
	if (!connection) {
		io.warn("Choose one of the listed connections; nothing changed.");
		return;
	}
	const runtime = getRuntimeRegistry().get(connection.runtime);
	if (!runtime) {
		io.warn(
			`Connection ${connection.id} cannot be routed: ${runtimeNotRegistered(connection.runtime)}; repair it in Connections first.`,
		);
		return;
	}
	io.out.write(`  Checking ${connection.id} for selectable models…\n`);
	const inventory = await resolveSupportedWireModels(runtime, connection, connection);
	const note = inventoryNote(runtime, inventory);
	io.out.write(
		`  Model list: ${
			inventory.source === "probe" ? `${inventory.models.length} read live now` : (note ?? "no model list available")
		}\n`,
	);
	const pickerModels = chatPickerModels(inventory);
	const defaultIsSelectable =
		connection.defaultModel !== undefined &&
		(inventory.source !== "probe" || inventory.models.includes(connection.defaultModel));
	if (pickerModels.length === 0 && !defaultIsSelectable) {
		io.warn(
			`No selectable models could be read for ${connection.id}. Open Connections, edit it, and retry after the endpoint is available.`,
		);
		return;
	}
	const useDefault = `Use connection default · ${connection.defaultModel ?? "automatic"}`;
	const modelOptions = pickerModels.map((id) => {
		const display = inventory.labels?.[id];
		return { id, label: display && display !== id ? `${id} — ${display}` : id };
	});
	const choices = [...(defaultIsSelectable ? [useDefault] : []), ...modelOptions.map((option) => option.label)];
	const currentModel =
		role === "chat"
			? settings.chat.model
			: role === "fleet"
				? settings.fleet.default.model
				: settings.context.memory.model;
	const initial =
		currentModel === null || currentModel === connection.defaultModel
			? defaultIsSelectable
				? useDefault
				: (modelOptions[0]?.label ?? "")
			: (modelOptions.find((option) => option.id === currentModel)?.label ?? choices[0] ?? "");
	const modelChoice = await io.rl.choose(`${label} model`, choices, initial, choices.length > 8);
	if (modelChoice === null) return;
	const selected = modelOptions.find((option) => option.label === modelChoice);
	const model = modelChoice === useDefault ? null : (selected?.id ?? null);
	if (modelChoice !== useDefault && !selected) {
		io.warn("Choose a model from the listed inventory; nothing changed.");
		return;
	}
	saveRoute(role, connection.id, model);
	io.ok(`${label} set to ${connection.id}/${model ?? connection.defaultModel ?? "automatic"}`);
}
