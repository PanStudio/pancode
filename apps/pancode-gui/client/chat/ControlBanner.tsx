// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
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
 * Who holds input control of a live session, plus explicit holder-only handover and owner-only reclaim.
 * Updates arrive over the event stream (`session.control`); this query never polls for unlock.
 */
export function useSessionControl(client: Client, sessionId: string, live: boolean) {
	const queries = useQueryClient();
	const params = { id: sessionId };
	const control = useQuery({
		queryKey: ["session-control", sessionId],
		queryFn: () => client.call(routes.sessionControl, { params, query: {}, body: {} }),
		enabled: live,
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
			void queries.invalidateQueries({ queryKey: ["session-control", sessionId] });
		},
	});
	// Fail closed to unknown while the query is pending or errored.
	const state = control.isError ? ({ kind: "unknown" } as const) : controlState(control.data);
	return { state, error: control.error, transfer };
}

/** Explicit handover/reclaim controls usable inside pending interview/elicitation surfaces without resolving them. */
export function ControlTransferControls({
	sessionId,
	state,
	transfer,
}: {
	sessionId: string;
	state: ControlState;
	transfer: ReturnType<typeof useSessionControl>["transfer"];
}) {
	const [selection, setSelection] = useState<HandoverSelection | null>(null);
	const chosenTarget = resolveHandoverTarget(selection, sessionId, state);
	if (state.kind === "reserved" && state.canReclaim) {
		return (
			<div className="task-state__actions">
				<button
					type="button"
					className="primary"
					disabled={transfer.isPending}
					onClick={() => transfer.mutate({ action: "reclaim" })}
				>
					{transfer.isPending ? "Reclaiming…" : "Reclaim control"}
				</button>
				{transfer.error ? <span role="alert">{transfer.error.message}</span> : null}
			</div>
		);
	}
	if (state.kind === "yours" && state.canHandover && state.targets.length > 0) {
		return (
			<div className="task-state__actions">
				<select
					aria-label="Hand over control to"
					value={chosenTarget?.linkId ?? ""}
					disabled={transfer.isPending}
					onChange={(event) => {
						const picked = state.targets.find((target) => target.linkId === event.target.value);
						setSelection(
							picked ? { sessionId, grantId: state.grantId, linkId: picked.linkId, label: picked.label } : null,
						);
					}}
				>
					<option value="">Hand over control…</option>
					{state.targets.map((target) => (
						<option key={target.linkId} value={target.linkId}>
							{target.label}
						</option>
					))}
				</select>
				<button
					type="button"
					disabled={transfer.isPending || chosenTarget === null}
					onClick={() => {
						if (chosenTarget) {
							transfer.mutate({ action: "handover", targetLinkId: chosenTarget.linkId, grantId: state.grantId });
						}
					}}
				>
					{transfer.isPending ? "Handing over…" : chosenTarget ? `Hand over to ${chosenTarget.label}` : "Hand over"}
				</button>
				{transfer.error ? <span role="alert">{transfer.error.message}</span> : null}
			</div>
		);
	}
	return null;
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
