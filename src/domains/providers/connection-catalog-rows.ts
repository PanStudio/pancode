// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Each connection's own catalog rows (R52), held in memory for the synchronous pricing and model-synthesis paths,
 * which never touch the filesystem. The connection model snapshot fills it whenever it is read or written, so a
 * re-probe (new key, new list) replaces the rows and a snapshot that no longer describes the connection clears them.
 * A lookup also checks the connection's runtime and URL, so an edited connection stops using the old rows at once.
 *
 * A worker process pins the one row its spec carries: pricing and the model it builds read what main dispatched,
 * and nothing the worker reads from disk replaces it.
 */
import type { CatalogRow } from "../../core/catalog-row.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";

type ConnectionIdentity = Pick<ConnectionDescriptor, "id" | "runtime" | "url">;

interface ConnectionCatalogRows {
	runtime: string;
	url: string | null;
	rows: ReadonlyMap<string, CatalogRow>;
	pinned: boolean;
}

const rowsByConnection = new Map<string, ConnectionCatalogRows>();

/** Replace a connection's rows with what its snapshot now says; none clears them. A pinned worker row stands. */
export function setConnectionCatalogRows(
	connection: ConnectionIdentity,
	rows: Readonly<Record<string, CatalogRow>> | undefined,
): void {
	if (rowsByConnection.get(connection.id)?.pinned) return;
	if (rows === undefined || Object.keys(rows).length === 0) {
		rowsByConnection.delete(connection.id);
		return;
	}
	rowsByConnection.set(connection.id, {
		runtime: connection.runtime,
		url: connection.url ?? null,
		rows: new Map(Object.entries(rows).map(([id, row]) => [id, structuredClone(row)])),
		pinned: false,
	});
}

/** Worker side: the dispatched model's row from the spec, or none, is the only row this connection has. */
export function pinConnectionCatalogRow(
	connection: ConnectionIdentity,
	wireModelId: string,
	row: CatalogRow | undefined,
): void {
	rowsByConnection.set(connection.id, {
		runtime: connection.runtime,
		url: connection.url ?? null,
		rows: new Map(row === undefined ? [] : [[wireModelId, structuredClone(row)]]),
		pinned: true,
	});
}

export function connectionCatalogRow(connection: ConnectionIdentity, wireModelId: string): CatalogRow | undefined {
	const entry = rowsByConnection.get(connection.id);
	if (!entry || entry.runtime !== connection.runtime || entry.url !== (connection.url ?? null)) return undefined;
	const row = entry.rows.get(wireModelId);
	return row === undefined ? undefined : structuredClone(row);
}
