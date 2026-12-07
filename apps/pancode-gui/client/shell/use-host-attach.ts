// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { HostAttachment, HostAttachments } from "../../contracts/hosts.js";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, emptyInput } from "../api/client.js";
import { attachmentsSettling, pendingOutcome } from "./host-switcher-model.js";

/**
 * The attachments the app on this machine holds to registered hosts, and the way to open one. An
 * Open waits for its host to become ready, then leaves for the host's own view in this window.
 */
export function useHostAttach(local: Client, enabled = true) {
	const queries = useQueryClient();
	type Target = { id: string; endpointKey: string; workspaceId?: string };
	const [pending, setPending] = useState<Target | null>(null);
	const attachments = useQuery({
		queryKey: ["host-attachments"],
		queryFn: ({ signal }) => local.call(routes.hostAttachments, emptyInput, undefined, signal),
		enabled: enabled && local.signedIn,
		staleTime: 5_000,
		retry: false,
		refetchInterval: (query) =>
			pending !== null || attachmentsSettling(query.state.data?.attachments ?? []) ? 2_000 : false,
		meta: { errorSurface: "inline" },
	});
	const attach = useMutation({
		mutationFn: ({ id, ...body }: Target) => local.call(routes.hostAttach, { ...emptyInput, params: { id }, body }),
		onSuccess: (attachment: HostAttachment, target: Target) => {
			queries.setQueryData<HostAttachments>(["host-attachments"], (current) =>
				current
					? {
							attachments: current.attachments.some((row) => row.id === attachment.id)
								? current.attachments.map((row) => (row.id === attachment.id ? attachment : row))
								: [...current.attachments, attachment],
						}
					: { attachments: [attachment] },
			);
			if (attachment.endpointKey === target.endpointKey) setPending(target);
		},
		onError: () => {
			setPending(null);
			void queries.invalidateQueries({ queryKey: ["host-attachments"] });
			void queries.invalidateQueries({ queryKey: ["hosts"] });
		},
	});
	const rows = attachments.isError ? [] : (attachments.data?.attachments ?? []);
	useEffect(() => {
		const outcome = pendingOutcome(rows, pending);
		if (outcome.kind === "go") {
			setPending(null);
			window.location.assign(outcome.destination);
		} else if (outcome.kind === "stop" && pending !== null) setPending(null);
	}, [rows, pending]);
	return {
		attachments: rows,
		error: attach.error ?? attachments.error,
		loading: attachments.isPending,
		pending: pending?.id ?? (attach.isPending ? attach.variables.id : null),
		open: (id: string, endpointKey: string, workspaceId?: string) => {
			if (pending !== null || attach.isPending) return;
			attach.mutate({ id, endpointKey, ...(workspaceId ? { workspaceId } : {}) });
		},
	};
}
