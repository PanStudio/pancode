// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The settings page's model catalog note. Apart from model-picker-model.ts, which the task view loads with the picker.
import type { Operation } from "../../contracts/operations.js";
import { ACP_CONNECTION_MODEL_LIMIT } from "../../contracts/runtime.js";
import { formatTime } from "../api/clock.js";

/** A model setting's catalog: the paired connection's models as PanCode last read them, and where from. */
export interface ModelCatalogView {
	readonly models: readonly string[] | null;
	readonly defaultModel: string | null;
	readonly note: string;
	/** Set when the engine lists the connection, so its models can be asked for again. */
	readonly check: { readonly connectionId: string; readonly checking: boolean } | null;
}

interface CatalogConnection {
	readonly id: string;
	readonly models: readonly string[];
	readonly defaultModel: string | null;
	readonly modelsTruncated: boolean;
}

const noCatalog = (note: string): ModelCatalogView => ({ models: null, defaultModel: null, note, check: null });

export function modelCatalogView(input: {
	/** The saved or drafted connection; empty when the connection setting is automatic. */
	readonly connectionId: string;
	readonly connectionLabel: string;
	readonly inventory: {
		readonly pending: boolean;
		readonly connections: readonly CatalogConnection[] | null;
		readonly error: string | null;
	};
	/** The last "Check again", only when it asked this connection. */
	readonly check: { readonly starting: boolean; readonly operation: Operation | undefined } | null;
}): ModelCatalogView {
	const { connectionId, inventory, check } = input;
	if (connectionId === "")
		return noCatalog(`${input.connectionLabel} is automatic, so type an exact model id or choose a connection first.`);
	if (inventory.pending) return noCatalog(`Reading ${connectionId}'s models…`);
	if (!inventory.connections)
		return noCatalog(`The connection list could not be read${inventory.error !== null ? `: ${inventory.error}` : "."}`);
	const connection = inventory.connections.find((row) => row.id === connectionId);
	// The setting saved a connection the running engine does not list; that is what fails, not the choice itself.
	if (!connection)
		return noCatalog(
			`PanCode's engine does not list ${connectionId} among its connections, so its models cannot be shown here and new sessions cannot start on it. Repair or add it in Connections.`,
		);
	const checked = check?.operation;
	const checking = !!check && (check.starting || checked?.status === "queued" || checked?.status === "running");
	const source = checking
		? `Asking ${connectionId} for its models…`
		: checked?.status === "succeeded"
			? `${connectionId} answered at ${formatTime(checked.finishedAt)}: ${connection.models.length} ${connection.models.length === 1 ? "model" : "models"}.`
			: checked?.status === "failed"
				? `The check did not finish: ${checked.problem.detail} These are the models PanCode last read from ${connectionId}.`
				: `The models PanCode last read from ${connectionId}.`;
	return {
		models: connection.models.length > 0 ? connection.models : connection.defaultModel ? [connection.defaultModel] : null,
		defaultModel: connection.defaultModel,
		note: connection.modelsTruncated
			? `${source} The list shows the first ${ACP_CONNECTION_MODEL_LIMIT}; choose Advanced: unverified model id for one not shown.`
			: source,
		check: { connectionId, checking },
	};
}
