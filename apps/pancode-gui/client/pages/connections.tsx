// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import { type Client, emptyInput } from "../api/client.js";
import { RequestRecovery, useOperationRequest } from "../api/operation-request.js";
import { connectionsOperationResult, connectionsQuery, freshMeta } from "../api/queries.js";
import { humanizeKey, reportedCount } from "../design/facts-model.js";
import { Boundary, PanelEmpty, PanelHeading } from "../design/panel.js";
import { emptyState, PANELS } from "../design/panel-model.js";
import { StatusMark } from "../design/status.js";
import { useRevealCurrent } from "../interaction/use-reveal-current.js";
import { ConnectionSetup } from "./connection-onboarding.js";
import { connectionAvailability, connectionEndpoint, connectionOperationView } from "./connections-model.js";
import { capabilityLabels } from "./model-picker-model.js";
import { ConfigurationTabs } from "./settings.js";
import { useWorkspaceSelection, WorkspacePicker } from "./workspace-selection.js";

type ConnectionAction = "probe" | "use" | "signout" | "remove";
/** Each connection action, inside a project and with none open. */
const CONNECTION_ACTION_ROUTES = {
	probe: [routes.connectionsProbe, routes.userConnectionsProbe],
	use: [routes.connectionsUse, routes.userConnectionsUse],
	signout: [routes.connectionsSignOut, routes.userConnectionsSignOut],
	remove: [routes.connectionsRemove, routes.userConnectionsRemove],
} as const;

export function ConnectionsPage({ client, view }: { client: Client; view: "connections" | "routing" }) {
	const queries = useQueryClient();
	const [routingView, setRoutingView] = useState("profiles");
	const routingBar = useRevealCurrent<HTMLElement>(routingView);
	const selection = useWorkspaceSelection(client),
		{ id } = selection;
	// With no project open the page shows the user's own connections; a project layers its overrides on them.
	const resolved = !selection.workspaces.isPending && !selection.missing;
	const connections = useQuery({
		...connectionsQuery(client, id),
		meta: { errorSurface: "inline" },
		enabled: resolved && view === "connections",
	});
	const routing = useQuery({
		queryKey: ["routing", id],
		meta: { errorSurface: "inline" },
		queryFn: () =>
			id ? client.call(routes.routing, { ...emptyInput, params: { id } }) : client.call(routes.userRouting, emptyInput),
		enabled: resolved && view === "routing",
	});
	const tracking = useOperationRequest(client, "connections", (request) => {
		const [scoped, user] = CONNECTION_ACTION_ROUTES[request.action as ConnectionAction];
		const connectionId = request.resourceId;
		return request.workspaceId
			? client.call(
					scoped,
					{ ...emptyInput, params: { id: request.workspaceId, connectionId } },
					request.key,
					undefined,
					request.epoch ?? undefined,
				)
			: client.call(user, { ...emptyInput, params: { connectionId } }, request.key, undefined, request.epoch ?? undefined);
	});
	const { operation, request, busy } = tracking;
	const operationView = operation.data ? connectionOperationView(operation.data) : null;
	const operationId = request?.operationId;
	const cancel = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async () => {
			const meta = await freshMeta(client, queries);
			if (!operationId || request?.epoch !== meta.epoch)
				throw new Error("The original operation belongs to another server. Refresh its status before continuing.");
			return client.call(routes.cancel, { ...emptyInput, params: { id: operationId } });
		},
	});
	useEffect(() => {
		const updated = connectionsOperationResult(operation.data);
		if (!updated || !request?.settled || tracking.epochChanged) return;
		queries.setQueryData(connectionsQuery(client, request.workspaceId).queryKey, updated);
		for (const key of ["routing", "settings-report", "config-graph", "settings-controls"])
			void queries.invalidateQueries({ queryKey: [key] });
	}, [client, operation.data, request, tracking.epochChanged, queries]);
	return (
		<section className="settings-connections">
			<PanelHeading panel={view === "connections" ? PANELS.connections : PANELS.routing} level={1} />
			<WorkspacePicker selection={selection} purpose="settings" />
			<ConfigurationTabs id={id} active={view} />
			<RequestRecovery tracking={tracking} />
			{view === "connections" ? (
				<>
					<p>Use a connection for chat and fleet, inspect its current health, or add a new connection.</p>
					<p className="panel-note">
						Check a connection to read its current availability and model list. A listed model alone does not confirm
						reachability.
					</p>
					{connections.isPending && resolved && <p>Reading connections…</p>}
					{connections.error && (
						<div className="settings-refresh" role="alert">
							<span>{connections.error.message}</span>
							<button type="button" onClick={() => void connections.refetch()}>
								Retry connections
							</button>
						</div>
					)}
					{connections.data?.truncated && <PanelEmpty>{emptyState.bounded("connections", "Later")}</PanelEmpty>}
					{connections.data && !connections.data.connections.length && (
						<PanelEmpty>No model connection is configured yet. Add a connection to start a conversation.</PanelEmpty>
					)}
					<ConnectionSetup />
					{operation.data && !tracking.sending && !tracking.epochChanged && (
						<section className="trace-panel" aria-label="Connection operation">
							{/* aria-live, not role="status": a role on the h2 would replace its heading role. */}
							<h2 aria-live="polite">{operationView?.heading}</h2>
							{operationView && operationView.progress.length > 0 && (
								<ul>
									{operationView.progress.map((row) => (
										<li key={`${row.at}:${row.message}`}>{row.message}</li>
									))}
								</ul>
							)}
							{operation.data.status === "failed" && (
								<p role="alert">
									{operation.data.problem.detail}
									<br />
									{operation.data.problem.code} · Reference {operation.data.problem.instance}
								</p>
							)}
							{operation.data.status === "succeeded" && <p>{operation.data.result.message}</p>}
							{busy && !operation.error && operation.data.cancellable && (
								<button type="button" onClick={() => cancel.mutate()} disabled={cancel.isPending}>
									{cancel.isPending ? "Canceling…" : "Cancel probe"}
								</button>
							)}
							{cancel.error && <p role="alert">{cancel.error.message}</p>}
						</section>
					)}
					<div className="config-entries">
						{connections.data?.connections.map((connection) => (
							<article className="trace-panel connection-card" key={connection.id} aria-label={connection.id}>
								<h2>{connection.id}</h2>
								<p>
									{connection.runtime} · {connection.tier}
								</p>
								<p className="panel-marks">
									<StatusMark {...connectionAvailability(connection)} />
									<span>Health {humanizeKey(connection.health).toLowerCase()}</span>
								</p>
								<p className="config-path">{connectionEndpoint(connection)}</p>
								<dl className="connection-card__model">
									<dt>Default model</dt>
									<dd>{connection.defaultModel ?? "Not reported"}</dd>
								</dl>
								<details>
									<summary>
										Known models · {connection.models.length}
										{connection.modelsTruncated ? "+" : ""}
									</summary>
									{connection.models.length ? (
										<ul>
											{connection.models.map((model) => (
												<li key={model}>{model}</li>
											))}
										</ul>
									) : (
										<PanelEmpty>{emptyState.emptyStore("model", "for this connection")}</PanelEmpty>
									)}
								</details>
								<ConnectionSetup connectionId={connection.id} />
								<div className="actions connection-card__actions">
									<button
										type="button"
										disabled={busy}
										onClick={() => tracking.start({ workspaceId: id, resourceId: connection.id, action: "probe" })}
									>
										Check connection
									</button>
									<button
										type="button"
										disabled={busy}
										onClick={() => tracking.start({ workspaceId: id, resourceId: connection.id, action: "use" })}
									>
										Use for chat &amp; fleet
									</button>
								</div>
								<details className="connection-card__advanced">
									<summary>Credential & removal options</summary>
									<div className="actions">
										<button
											type="button"
											disabled={busy}
											title="Remove the API key or login PanCode stored for this connection. The connection itself stays."
											onClick={() => {
												if (
													window.confirm(
														`Sign out of ${connection.id}? PanCode removes the credential it stored for this connection. The connection stays configured.`,
													)
												)
													tracking.start({ workspaceId: id, resourceId: connection.id, action: "signout" });
											}}
										>
											Sign out
										</button>
										<button
											type="button"
											disabled={busy}
											onClick={() => {
												if (window.confirm(`Remove connection ${connection.id} and its routing references from user settings?`))
													tracking.start({ workspaceId: id, resourceId: connection.id, action: "remove" });
											}}
										>
											Remove connection
										</button>
									</div>
								</details>
							</article>
						))}
					</div>
				</>
			) : (
				<>
					<p>Model inventory is read offline. Live reachability is not implied by a cached model or routing profile.</p>
					{routing.isPending && resolved && <p>Reading routing inventory…</p>}
					{routing.error && (
						<div className="settings-refresh" role="alert">
							<span>{routing.error.message}</span>
							<button type="button" onClick={() => void routing.refetch()}>
								Retry routing
							</button>
						</div>
					)}
					{routing.data && (
						<>
							<div className="routing-guide">
								<strong>Agent → profile → connection & model</strong>
								<p>
									Profiles select a model. Agent routes choose a profile. Inspect each step below or{" "}
									<Link to={`/settings/advanced?${new URLSearchParams({ ...(id ? { workspace: id } : {}), q: "fleet" })}`}>
										edit fleet settings
									</Link>
									.
								</p>
							</div>
							<nav ref={routingBar} className="settings-tabs" aria-label="Routing inventory">
								{[
									{ id: "profiles", label: "Profiles", count: routing.data.profiles.length },
									{ id: "bindings", label: "Agent routes", count: routing.data.bindings.length },
									{ id: "models", label: "Cached models", count: routing.data.models.length },
								].map((tab) => (
									<button
										key={tab.id}
										type="button"
										aria-pressed={routingView === tab.id}
										onClick={() => setRoutingView(tab.id)}
									>
										{tab.label} · {tab.count}
									</button>
								))}
							</nav>
							{routing.data.truncated && <PanelEmpty>{emptyState.bounded("rows", "Later")}</PanelEmpty>}
							<section hidden={routingView !== "models"}>
								<h2>Models · {routing.data.models.length}</h2>
								<p>Capability marks: C chat, T tools, R reasoning, V vision, E embeddings, K rerank, F fill in the middle.</p>
								{!routing.data.models.length && <PanelEmpty>{emptyState.emptyStore("cached model")}</PanelEmpty>}
								<dl className="settings-list">
									{routing.data.models.map((row) => (
										<div key={`${row.connection}:${row.id}`}>
											<dt>
												{row.id ?? "No models reported"}
												<br />
												<small>
													{row.connection} · {row.runtime}
												</small>
											</dt>
											<dd>
												<span className="routing-capabilities">
													<span className="sr-only">Reported capabilities: </span>
													{capabilityLabels(row.capabilities).map((label) => (
														<span className="routing-capabilities__chip" key={label}>
															{label}
														</span>
													))}
												</span>{" "}
												<small>Recorded state: {row.state ?? "—"}</small>
												<br />
												Context: {reportedCount(row.context)} · Output: {reportedCount(row.maxOutputTokens)}
											</dd>
											<dd />
										</div>
									))}
								</dl>
							</section>
							<section hidden={routingView !== "profiles"}>
								<h2>Profiles · {routing.data.profiles.length}</h2>
								{routing.data.default ? (
									<dl className="settings-list" aria-label="Fleet default">
										<div>
											<dt>Fleet default</dt>
											<dd>
												{routing.data.default.connection} · {routing.data.default.model ?? "No model"}
											</dd>
											<dd>
												{routing.data.default.thinkingLevel}
												{routing.data.default.source ? <small> · {routing.data.default.source} settings</small> : null}
											</dd>
										</div>
									</dl>
								) : (
									<p>No fleet default is set; a run without a profile has no connection.</p>
								)}
								{!routing.data.profiles.length && <PanelEmpty>{emptyState.emptyStore("fleet profile")}</PanelEmpty>}
								<dl className="settings-list">
									{routing.data.profiles.map((row) => (
										<div key={row.name}>
											<dt>{row.name}</dt>
											<dd>
												{row.connection ?? "No connection"} · {row.model ?? "No model"}
											</dd>
											<dd>
												{row.thinkingLevel}
												{row.source ? <small> · {row.source} settings</small> : null}
											</dd>
										</div>
									))}
								</dl>
							</section>
							<section hidden={routingView !== "bindings"}>
								<h2>Agent routes · {routing.data.bindings.length}</h2>
								{!routing.data.bindings.length && <PanelEmpty>{emptyState.emptyStore("agent binding")}</PanelEmpty>}
								<dl className="settings-list">
									{routing.data.bindings.map((row) => (
										<div key={row.agentId}>
											<dt>{row.agentId}</dt>
											<dd>
												{row.profile} → {row.connection ?? "Connection not reported"}
												<small>{row.model ?? "Model not reported"}</small>
											</dd>
											<dd>{row.resolved ? "Resolved" : "Missing profile"}</dd>
										</div>
									))}
								</dl>
							</section>
							<Boundary panel={PANELS.routing} />
						</>
					)}
				</>
			)}
		</section>
	);
}
