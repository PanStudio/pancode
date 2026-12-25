// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import type { SessionControl, SessionControlAction } from "../../contracts/control.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { SessionSnapshot } from "../../contracts/sessions.js";
import type { Client } from "../api/client.js";
import {
	type ControlState,
	controlBanner,
	controlState,
	type HandoverSelection,
	mergeSessionControl,
	resolveHandoverTarget,
} from "./control-model.js";
import { ConversationBanner } from "./SessionStates.js";

/**
 * Who holds input control of a live session, plus explicit holder-only handover and reclaim.
 * Updates arrive over the event stream (`session.control`). An owner that stays away for 30 s sends none, so every
 * window but the owner's own also asks every 15 s. The answer makes a window that was handed control the owner then.
 */
export function useSessionControl(client: Client, sessionId: string, live: boolean) {
	const queries = useQueryClient();
	const params = { id: sessionId };
	const control = useQuery({
		queryKey: ["session-control", sessionId],
		queryFn: async () => {
			const incoming = await client.call(routes.sessionControl, { params, query: {}, body: {} });
			return mergeSessionControl(queries.getQueryData<SessionControl>(["session-control", sessionId]), incoming, "query");
		},
		enabled: live,
		refetchInterval: ({ state: { data } }) => {
			const { kind } = controlState(data);
			return kind === "unknown" || (kind === "yours" && data?.holder?.isOwner) ? false : 15_000;
		},
	});
	const transfer = useMutation({
		mutationFn: (body: SessionControlAction) =>
			client.call(
				routes.transferSessionControl,
				{ params, query: {}, body },
				undefined,
				undefined,
				undefined,
				body.action === "handover" ? body.grantId : undefined,
			),
		onSuccess: (updated) => {
			queries.setQueryData<SessionControl>(["session-control", sessionId], (current) =>
				mergeSessionControl(current, updated, "transfer"),
			);
			// The window takes the link a claim opened only from this read, so the button stays pending until it is here.
			return queries.invalidateQueries({ queryKey: ["session-control", sessionId] });
		},
	});
	// Fail closed to unknown while the query is pending or errored.
	const state = control.isError ? ({ kind: "unknown" } as const) : controlState(control.data);
	// The window with control hands it over and the others reclaim it, so an error of the other action is an old one.
	const current = transfer.variables?.action === (state.kind === "yours" ? "handover" : "reclaim");
	return { state, error: control.error, transfer: { ...transfer, error: current ? transfer.error : null } };
}

/** Shared explicit handover/reclaim controls for Composer and pending interview/elicitation surfaces. */
export function ControlTransferControls({
	sessionId,
	state,
	transfer,
	buttonClassName,
	showError = true,
	inline = false,
}: {
	sessionId: string;
	state: ControlState;
	transfer: ReturnType<typeof useSessionControl>["transfer"];
	buttonClassName?: string;
	showError?: boolean;
	inline?: boolean;
}) {
	const [selection, setSelection] = useState<HandoverSelection | null>(null);
	const chosenTarget = resolveHandoverTarget(selection, sessionId, state);
	// Clear any invalidated selection so a link that loses and later regains eligibility is never re-selected silently.
	useEffect(() => {
		if (selection !== null && chosenTarget === null) setSelection(null);
	}, [selection, chosenTarget]);

	let content: ReactNode = null;
	if (state.kind === "reserved" && state.canReclaim) {
		content = (
			<>
				<button
					type="button"
					className={buttonClassName ?? "primary"}
					disabled={transfer.isPending}
					onClick={() => transfer.mutate({ action: "reclaim" })}
				>
					{transfer.isPending ? "Reclaiming…" : "Reclaim control"}
				</button>
				{showError && transfer.error ? <span role="alert">{transfer.error.message}</span> : null}
			</>
		);
	} else if (state.kind === "yours" && state.canHandover && state.targets.length > 0) {
		content = (
			<>
				<select
					aria-label="Hand over control to"
					value={chosenTarget?.linkId ?? ""}
					disabled={transfer.isPending}
					onChange={(event) => {
						const picked = state.targets.find((target) => target.linkId === event.target.value);
						setSelection(picked ? { sessionId, grantId: state.grantId, linkId: picked.linkId, label: picked.label } : null);
					}}
				>
					<option value="">Choose watcher…</option>
					{state.targets.map((target) => (
						<option key={target.linkId} value={target.linkId}>
							{target.label}
						</option>
					))}
				</select>
				<button
					type="button"
					{...(buttonClassName !== undefined ? { className: buttonClassName } : {})}
					disabled={transfer.isPending || chosenTarget === null}
					onClick={() => {
						if (chosenTarget) {
							transfer.mutate({ action: "handover", targetLinkId: chosenTarget.linkId, grantId: state.grantId });
						}
					}}
				>
					{transfer.isPending ? "Handing over…" : chosenTarget ? `Hand over to ${chosenTarget.label}` : "Hand over"}
				</button>
				{showError && transfer.error ? <span role="alert">{transfer.error.message}</span> : null}
			</>
		);
	}
	if (content === null) return null;
	return inline ? content : <div className="task-state__actions">{content}</div>;
}

/** Says so when another window controls this task or when control is reserved after holder loss. */
export function ControlBanner({ client, session }: { client: Client; session: SessionSnapshot }) {
	const live = session.state === "open" || session.state === "parked";
	const { state } = useSessionControl(client, session.id, live);
	const banner = live ? controlBanner(state) : null;
	if (!banner) return null;
	return (
		<ConversationBanner tone="quiet" title={banner.title}>
			{banner.detail}
		</ConversationBanner>
	);
}
