// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { dataClassWord } from "../../../../src/core/views/data-class-words.js";
import type { CliConnections } from "../../contracts/connections-cli.js";
import type { Operation } from "../../contracts/operations.js";
import { terminalOperation } from "../api/operation-request-model.js";
import type { StatusTone } from "../design/status.js";

type CliConnection = CliConnections["connections"][number];

const ACTION_TITLE: Readonly<Record<string, string>> = {
	"connections.probe": "Connection check",
	"connections.use": "Use for chat & fleet",
	"connections.remove": "Remove connection",
	"connections.signout": "Sign out",
};

const STATUS_WORD: Readonly<Record<Operation["status"], string>> = {
	queued: "queued",
	running: "running",
	succeeded: "done",
	failed: "failed",
	cancelled: "canceled",
};

/**
 * The connection operation panel. A probe that ran to the end "succeeded" as an operation whatever it
 * found, so its heading carries what it found instead; and the running notes go once the operation
 * is over, so a settled check never still says it is probing.
 */
export function connectionOperationView(operation: Operation): { heading: string; progress: Operation["progress"] } {
	const title = ACTION_TITLE[operation.kind] ?? operation.kind.replace("connections.", "Connection ");
	let outcome = STATUS_WORD[operation.status];
	if (operation.kind === "connections.probe" && operation.status === "succeeded" && "connections" in operation.result) {
		const { id, probe } = operation.result;
		const connection = operation.result.connections.connections.find((row) => row.id === id);
		outcome =
			probe?.reason === "component-missing"
				? "component not installed"
				: connection === undefined || connection.health === "unknown"
					? "reachability unknown"
					: connection.available && (connection.health === "healthy" || connection.health === "degraded")
						? "reachable"
						: "not reachable";
	}
	return {
		heading: `${title} · ${outcome}`,
		progress: terminalOperation(operation) ? [] : operation.progress,
	};
}

/** A connection's availability mark; an unknown health says so rather than guessing from the flag. */
export function connectionAvailability(connection: Pick<CliConnection, "health" | "available">): {
	tone: StatusTone;
	label: string;
} {
	if (connection.health === "unknown") return { tone: "unverified", label: "Availability unknown" };
	return connection.available ? { tone: "success", label: "Available" } : { tone: "warn", label: "Unavailable" };
}

export function connectionEndpoint(connection: Pick<CliConnection, "url" | "builtIn">): string {
	return connection.url ?? (connection.builtIn ? "Built-in endpoint" : "Endpoint not reported");
}

/**
 * Data-class label for a connection card (#50). The contract carries the default model's class only, so the card shows it
 * beside the default model, where it cannot read as covering a router's other models.
 */
export function connectionDataLabel(connection: Pick<CliConnection, "data">): string | null {
	return connection.data ? dataClassWord(connection.data) : null;
}
