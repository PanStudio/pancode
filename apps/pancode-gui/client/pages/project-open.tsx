// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// Opening a project and starting a task in it, one launch at a time. The rail, the project task list
// and the Open workspace dialog all start tasks through this hook.

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import { useNavigate } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import type { HostStartedSession, Workspace } from "../../contracts/sessions.js";
import { type Client, emptyInput } from "../api/client.js";
import { sessionBuffer } from "../api/sessions.js";
import { rememberOwnDraft } from "../shell/own-drafts.js";
import { withOpenedWorkspace } from "./home-draft-model.js";

export interface ProjectLaunch {
	/** Open a folder as a project, then start a conversation there or show its saved ones. */
	open(projectPath: string, startConversation: boolean): void;
	/** Start a new conversation in a project already opened here. */
	start(workspaceId: string): void;
	/** Start a host-owned PanCode session in this project without opening an ACP chat child. */
	startHost(workspaceId: string): void;
	readonly busy: boolean;
	/** The project a conversation is starting in, for its button's "Starting…". */
	readonly starting: string | null;
	/** The project a host-owned session is starting in. */
	readonly startingHost: string | null;
	/** The most recently started host-owned session, if any. */
	readonly hostStarted: HostStartedSession | null;
	readonly error: Error | null;
}

/** One launch at a time, however many buttons are pressed, so a double press opens one conversation. */
export function useProjectLaunch(client: Client): ProjectLaunch {
	const navigate = useNavigate(),
		queries = useQueryClient();
	const inFlight = useRef(false);
	const start = useMutation({
		mutationFn: (workspaceId: string) =>
			client.call(routes.newSession, { params: { id: workspaceId }, query: {}, body: {} }),
		onSuccess: (session) => {
			rememberOwnDraft(session.id);
			queries.setQueryData(["session", session.id], sessionBuffer(session.id).snapshot(session));
			void queries.invalidateQueries({ queryKey: ["sessions"] });
			void navigate(`/sessions/${session.id}`);
		},
		onSettled: () => {
			inFlight.current = false;
		},
	});
	const startHost = useMutation({
		mutationFn: (workspaceId: string) =>
			client.call(routes.startHostSession, { params: { id: workspaceId }, query: {}, body: {} }),
		onSuccess: (started) => {
			void queries.invalidateQueries({ queryKey: ["session-history", started.workspaceId] });
		},
		onSettled: () => {
			inFlight.current = false;
		},
	});
	const open = useMutation({
		mutationFn: ({ projectPath }: { projectPath: string; startConversation: boolean }) =>
			client.call(routes.openWorkspace, { ...emptyInput, body: { path: projectPath } }),
		onSuccess: (workspace, request) => {
			// With data in place, the refresh below replaces a list read still in flight instead of waiting on it.
			queries.setQueryData<Workspace[]>(["workspaces"], (listed) => withOpenedWorkspace(listed, workspace));
			void queries.invalidateQueries({ queryKey: ["workspaces"] });
			if (request.startConversation) start.mutate(workspace.id);
			else {
				inFlight.current = false;
				void navigate(`/workspaces/${workspace.id}/sessions`);
			}
		},
		onError: () => {
			inFlight.current = false;
		},
	});
	const launchOnce = (run: () => void) => {
		if (inFlight.current) return;
		inFlight.current = true;
		run();
	};
	return {
		open: (projectPath, startConversation) => launchOnce(() => open.mutate({ projectPath, startConversation })),
		start: (workspaceId) => launchOnce(() => start.mutate(workspaceId)),
		startHost: (workspaceId) => launchOnce(() => startHost.mutate(workspaceId)),
		busy: open.isPending || start.isPending || startHost.isPending,
		starting: start.isPending ? start.variables : null,
		startingHost: startHost.isPending ? startHost.variables : null,
		hostStarted: startHost.data ?? null,
		error: open.error ?? start.error ?? startHost.error,
	};
}
