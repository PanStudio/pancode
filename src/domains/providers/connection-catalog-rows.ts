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
import { isDeepStrictEqual } from "node:util";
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
let revision = 0;

/** Moves when a stored row or alias changes, not when a re-read snapshot says the same again. */
export function connectionCatalogRevision(): number {
	return revision;
}

function store<T>(entries: Map<string, T>, id: string, next: T | undefined): void {
	if (isDeepStrictEqual(entries.get(id), next)) return;
	revision++;
	if (next === undefined) entries.delete(id);
	else entries.set(id, next);
}

/** Replace a connection's rows with what its snapshot now says; none clears them. A pinned worker row stands. */
export function setConnectionCatalogRows(
	connection: ConnectionIdentity,
	rows: Readonly<Record<string, CatalogRow>> | undefined,
): void {
	if (rowsByConnection.get(connection.id)?.pinned) return;
	const listed = Object.entries(rows ?? {});
	store(
		rowsByConnection,
		connection.id,
		listed.length === 0
			? undefined
			: {
					runtime: connection.runtime,
					url: connection.url ?? null,
					rows: new Map(listed.map(([id, row]) => [id, structuredClone(row)])),
					pinned: false,
				},
	);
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

/** Replace a connection's alias -> concrete catalog model id map, normalized by the snapshot; none clears it. */
export function setConnectionCatalogAliases(
	connection: ConnectionIdentity,
	aliases: Readonly<Record<string, string>> | undefined,
): void {
	store(
		aliasesByConnection,
		connection.id,
		aliases && {
			runtime: connection.runtime,
			url: connection.url ?? null,
			aliases: new Map(Object.entries(aliases)),
		},
	);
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
