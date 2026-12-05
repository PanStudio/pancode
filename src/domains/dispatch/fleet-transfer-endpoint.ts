// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { LOCAL_HOST_ID } from "./transport.js";

/** One side of a transfer: `local` is this machine, any other id a registered fleet host. */
export interface FleetTransferEndpoint {
	host: string;
	/** Empty on the destination means the source path. On a host, a relative path is relative to the SSH user's home. */
	path: string;
}

const HOST_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

/**
 * `<host>:<path>` names a path on a registered host (`local:` is this machine); anything else is a path here.
 * A destination of `<host>:` keeps the source path.
 */
export function parseFleetTransferEndpoint(value: string): FleetTransferEndpoint {
	const colon = value.indexOf(":");
	const prefix = colon > 0 ? value.slice(0, colon) : "";
	if (HOST_ID.test(prefix)) return { host: prefix, path: value.slice(colon + 1) };
	return { host: LOCAL_HOST_ID, path: value };
}

export function formatFleetTransferEndpoint(endpoint: FleetTransferEndpoint): string {
	return `${endpoint.host}:${endpoint.path}`;
}
