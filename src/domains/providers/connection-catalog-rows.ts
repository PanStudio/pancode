// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Each connection's own catalog rows, held in memory for the synchronous pricing and model-synthesis paths,
 * which never touch the filesystem. The connection model snapshot fills it whenever it is read or written, so a
 * re-probe (new key, new list) replaces the rows and a snapshot that no longer describes the connection clears them.
 * A lookup also checks the connection's runtime and URL, so an edited connection stops using the old rows at once.
 *
 * A worker process pins the one row its spec carries: pricing and the model it builds read what main dispatched,
 * and nothing the worker reads from disk replaces it.
 */
import type { CatalogRow } from "../../core/catalog-row.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";

export type ConnectionIdentity = Pick<ConnectionDescriptor, "id" | "runtime" | "url">;

interface ConnectionCatalogRows {
	runtime: string;
	url: string | null;
	rows: ReadonlyMap<string, CatalogRow>;
	pinned: boolean;
}

interface ConnectionCatalogAliases {
	runtime: string;
	url: string | null;
	aliases: ReadonlyMap<string, string>;
}

const rowsByConnection = new Map<string, ConnectionCatalogRows>();
const aliasesByConnection = new Map<string, ConnectionCatalogAliases>();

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

/** Replace a connection's alias -> concrete catalog model id map; empty/undefined clears it. */
export function setConnectionCatalogAliases(
	connection: ConnectionIdentity,
	aliases: Readonly<Record<string, string>> | undefined,
): void {
	if (aliases === undefined) {
		aliasesByConnection.delete(connection.id);
		return;
	}
	const next = new Map<string, string>();
	for (const [alias, target] of Object.entries(aliases)) {
		const a = alias.trim();
		const t = target.trim();
		if (a.length > 0 && t.length > 0 && a !== t) next.set(a, t);
	}
	if (next.size === 0) {
		aliasesByConnection.delete(connection.id);
		return;
	}
	aliasesByConnection.set(connection.id, {
		runtime: connection.runtime,
		url: connection.url ?? null,
		aliases: next,
	});
}

export function resolveConnectionCatalogModelId(
	connection: ConnectionIdentity | undefined,
	wireModelId: string,
): string {
	if (!connection) return wireModelId;
	const entry = aliasesByConnection.get(connection.id);
	if (!entry || entry.runtime !== connection.runtime || entry.url !== (connection.url ?? null)) return wireModelId;
	return entry.aliases.get(wireModelId) ?? wireModelId;
}
