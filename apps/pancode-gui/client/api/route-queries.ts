// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { queryOptions } from "@tanstack/react-query";
import { routes } from "../../contracts/runtime-routes.js";
import type { Client } from "./client.js";
import { SWITCH_FRESHNESS } from "./queries.js";

function idInput(id: string) {
	return { params: { id }, query: {}, body: {} };
}

/** Shared reads used by lazy route chunks; kept out of `queries.ts` so the eager shell bundle stays small. */
export function workspaceQuery(client: Client, id: string) {
	return queryOptions({
		queryKey: ["workspace", id],
		queryFn: () => client.call(routes.workspace, idInput(id)),
		...SWITCH_FRESHNESS,
	});
}

export function workspaceFilesQuery(client: Client, workspaceId: string | null, input: string) {
	return queryOptions({
		queryKey: ["workspace-files", workspaceId, input],
		queryFn: () => client.call(routes.workspaceFiles, { params: { id: workspaceId ?? "" }, query: { input }, body: {} }),
		staleTime: 4_000,
		retry: false,
		// The previous list stays up while the next keystroke's answer is on its way.
		placeholderData: (previous) => previous,
	});
}

export function sessionSettingsQuery(client: Client, id: string) {
	return queryOptions({
		queryKey: ["session-settings", id],
		queryFn: () => client.call(routes.sessionSettings, idInput(id)),
		...SWITCH_FRESHNESS,
	});
}
