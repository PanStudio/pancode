// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { queryOptions } from "@tanstack/react-query";
import { routes } from "../../contracts/runtime-routes.js";
import { ApiProblem, type Client } from "./client.js";
import { sessionBuffer } from "./sessions.js";

/**
 * A task this server has not opened, said the way the snapshot route says it, so the page's search for its project
 * starts exactly as before. No request carried it: the presence read answered first.
 */
function notOpenHere(id: string): ApiProblem {
	return new ApiProblem({
		type: "urn:pancode:problem:not_found",
		title: "not found",
		status: 404,
		detail: "Session is not open in this server.",
		code: "not_found",
		instance: id,
	});
}

/**
 * Opening a prefetched session shares both its read and the revision rules used by the live view. A first read with
 * no snapshot held asks whether the server holds the task at all: a saved task, or one live in a terminal, is
 * answered there instead of by a 404 the browser logs as an error.
 */
export function sessionQuery(client: Client, id: string) {
	return queryOptions({
		queryKey: ["session", id],
		queryFn: async ({ signal, client: queries, queryKey }) => {
			if (queries.getQueryData(queryKey) === undefined) {
				const presence = await client.call(
					routes.sessionPresence,
					{ params: { id }, query: {}, body: {} },
					undefined,
					signal,
				);
				if (!presence.open) throw notOpenHere(id);
			}
			const snapshot = await client.call(routes.session, { params: { id }, query: {}, body: {} }, undefined, signal);
			return sessionBuffer(id).snapshot(snapshot);
		},
		// The event stream keeps the snapshot current: deltas fold into it, a revision gap and a reconnect
		// invalidate it, and invalidation refetches an active query whatever its staleTime.
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 30 * 60_000,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
	});
}

/**
 * A component that only reads the snapshot the conversation already holds. Every observer of the session shares
 * `sessionQuery`'s function: an observer's options replace the query's, so a raw read here made the next refetch skip
 * the session buffer and store a snapshot older than the deltas already folded, which no later delta corrected.
 */
export function heldSessionQuery(client: Client, id: string) {
	return queryOptions({ ...sessionQuery(client, id), enabled: false });
}
