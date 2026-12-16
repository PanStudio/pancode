// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { AgentCapabilities } from "../../contracts/capabilities.js";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, problemText } from "../api/client.js";
import { sessionCommandsQuery } from "../api/queries.js";
import { useSessionControl } from "./ControlBanner.js";
import {
	buildWikiCommandRequest,
	isCurrentWikiReply,
	parseWikiReadResult,
	type WikiActionToken,
	type WikiReadView,
	type WikiRequestToken,
	wikiReaderAccess,
} from "./wiki-reader-model.js";

export function WikiReader(props: {
	readonly client: Client;
	readonly sessionId: string;
	readonly sessionOpen: boolean;
	readonly capabilities: AgentCapabilities | undefined;
	readonly busy: boolean;
}) {
	const { client, sessionId, sessionOpen, capabilities, busy } = props;
	const id = useId();
	const [open, setOpen] = useState(false);
	const [view, setView] = useState<WikiReadView | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [inFlight, setInFlight] = useState(false);
	const pendingRef = useRef({ seq: 0, active: null as WikiRequestToken | null, abort: null as AbortController | null });
	const bindingRef = useRef({ client, sessionId, sessionOpen });

	const hasCommandsCapability = Boolean(capabilities?.commands);
	const catalog = useQuery({
		...sessionCommandsQuery(client, sessionId),
		enabled: open && sessionOpen && hasCommandsCapability,
	});
	const { state: controlState } = useSessionControl(client, sessionId, open && sessionOpen);
	const activeGrantId = controlState.kind === "yours" ? controlState.grantId : null;

	const cancelInFlight = useCallback(() => {
		const p = pendingRef.current;
		p.abort?.abort();
		p.abort = null;
		p.seq += 1;
		p.active = null;
	}, []);

	useEffect(() => {
		const prev = bindingRef.current;
		const rebound = prev.client !== client || prev.sessionId !== sessionId || prev.sessionOpen !== sessionOpen;
		bindingRef.current = { client, sessionId, sessionOpen };
		if (rebound) {
			cancelInFlight();
			setOpen(false);
			setView(null);
			setError(null);
			setInFlight(false);
		}
		return cancelInFlight;
	}, [client, sessionId, sessionOpen, cancelInFlight]);

	useEffect(() => {
		if (pendingRef.current.active !== null && pendingRef.current.active.grantId !== activeGrantId) {
			cancelInFlight();
			setInFlight(false);
		}
	}, [activeGrantId, cancelInFlight]);

	const access = wikiReaderAccess({
		sessionOpen,
		hasCommandsCapability,
		catalogPending: open && sessionOpen && hasCommandsCapability && catalog.isPending,
		catalogError: catalog.error ? problemText(catalog.error) : null,
		catalog: catalog.data,
		controlState,
		busy,
		inFlight,
	});

	const invoke = (token?: WikiActionToken) => {
		if (!access.canInvoke || access.grantId === null) return;
		const request = buildWikiCommandRequest(token);
		if (request === null) return;
		const grantId = access.grantId;
		cancelInFlight();
		const controller = new AbortController();
		const replyToken: WikiRequestToken = { seq: pendingRef.current.seq, sessionId, grantId };
		pendingRef.current.abort = controller;
		pendingRef.current.active = replyToken;
		setInFlight(true);
		setError(null);
		const finish = () => {
			if (!isCurrentWikiReply(pendingRef.current.active, replyToken)) return false;
			pendingRef.current.active = null;
			pendingRef.current.abort = null;
			setInFlight(false);
			return true;
		};
		void client
			.call(
				routes.invokeSessionCommand,
				{ params: { id: sessionId }, query: {}, body: request },
				crypto.randomUUID(),
				controller.signal,
				undefined,
				grantId,
			)
			.then(
				(result) => {
					if (finish()) setView(parseWikiReadResult(result));
				},
				(caught: unknown) => {
					if (finish() && !controller.signal.aborted) setError(problemText(caught));
				},
			);
	};

	const nextAction = view?.next ?? null;
	const actionBtn = (label: string, onClick: () => void, key?: string) => (
		<button
			key={key}
			type="button"
			className="drill__btn drill__btn--line"
			disabled={!access.canInvoke}
			onClick={onClick}
		>
			{label}
		</button>
	);

	return (
		<details className="pane-inspection-disclosure" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary id={`${id}-wiki`}>Project wiki</summary>
			{open ? (
				<div className="drill__section">
					{access.supported ? (
						<div className="drill__actions">
							{actionBtn(view ? "Catalog" : "Load catalog", () => invoke())}
							{actionBtn("Changed pages", () => invoke("--changed"))}
							{actionBtn("Preview update", () => invoke("update"))}
						</div>
					) : null}
					{access.reason !== null ? (
						<p
							className={access.reasonTone === "error" ? "drill__note drill__note--error" : "drill__note"}
							role={access.reasonTone === "error" ? "alert" : "status"}
						>
							{access.reason}
						</p>
					) : null}
					{inFlight ? (
						<p className="drill__note" role="status">
							Reading project wiki…
						</p>
					) : null}
					{error !== null ? (
						<p className="drill__note drill__note--error" role="alert">
							{error}
						</p>
					) : null}
					{view !== null ? (
						<>
							<pre className="pane-inspection-original" role={view.isError ? "alert" : undefined}>
								{view.text}
							</pre>
							{view.openActions.length > 0 || nextAction !== null ? (
								<div className="drill__actions">
									{view.openActions.map((a) => actionBtn(a.label, () => invoke(a.token), a.token))}
									{nextAction !== null ? actionBtn(nextAction.label, () => invoke(nextAction.token)) : null}
								</div>
							) : null}
						</>
					) : null}
				</div>
			) : null}
		</details>
	);
}
