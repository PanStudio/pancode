// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { dataClassWord } from "../../../../src/core/views/data-class-words.js";
import { routes } from "../../contracts/runtime-routes.js";
import type { AcpRoutesSetParams } from "../../contracts/wire.js";
import { type Client, emptyInput } from "../api/client.js";
import { RequestRecovery, useOperationRequest } from "../api/operation-request.js";
import { connectionsOperationResult, connectionsQuery, freshMeta } from "../api/queries.js";
import { humanizeKey, reportedCount } from "../design/facts-model.js";
import { Boundary, PanelEmpty, PanelHeading } from "../design/panel.js";
import { emptyState, PANELS } from "../design/panel-model.js";
import { StatusMark } from "../design/status.js";
import { useRevealCurrent } from "../interaction/use-reveal-current.js";
import { ConnectionSetup } from "./connection-onboarding.js";
import {
	connectionAvailability,
	connectionDataLabel,
	connectionEndpoint,
	connectionOperationView,
} from "./connections-model.js";
import { capabilityLabels } from "./model-picker-model.js";
import {
	type EditableRouteScope,
	groupRouteRows,
	initialRouteDraft,
	type RouteEditDraft,
	resolveRouteDraftSubmit,
	routeClearPayload,
	routeDraftsEqual,
	routeUseSetPayload,
} from "./routing-model.js";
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
	const [routingView, setRoutingView] = useState("routes");
	const [editingRoute, setEditingRoute] = useState<{
		draft: RouteEditDraft;
		opening: RouteEditDraft;
		conflictLatest: RouteEditDraft | null;
	} | null>(null);
	const [expandedWhy, setExpandedWhy] = useState<string | null>(null);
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
	const saveRoute = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async (body: AcpRoutesSetParams) =>
			id
				? client.call(routes.setRoute, { ...emptyInput, params: { id }, body })
				: client.call(routes.userSetRoute, { ...emptyInput, body }),
		onSuccess: (updated) => {
			setEditingRoute(null);
			queries.setQueryData(["routing", id], (prev: typeof routing.data) => (prev ? { ...prev, ...updated } : prev));
			for (const key of ["routing", "settings-report", "config-graph", "settings-controls"])
				void queries.invalidateQueries({ queryKey: [key] });
		},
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
						{connections.data?.connections.map((connection) => {
							const dataLabel = connectionDataLabel(connection);
							return (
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
										<dd>
											{connection.defaultModel ?? "Not reported"}
											{dataLabel ? ` · ${dataLabel}` : ""}
										</dd>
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
							);
						})}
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
								<strong>Role → target &amp; scope</strong>
								<p>
									Active route set: <code>{routing.data.activeSet ?? "none"}</code>
									{routing.data.hasSessionRoute ? " · session overrides active" : ""}. Edit any role below to save to user or
									project-local settings through ACP.
								</p>
								{routing.data.routeSets.length > 0 && (
									<label>
										Route set{" "}
										<select
											value={routing.data.activeSet ?? ""}
											disabled={saveRoute.isPending}
											onChange={(event) => {
												const next = event.target.value;
												saveRoute.mutate(routeUseSetPayload(next || null, id ? "project.local" : "user"));
											}}
										>
											<option value="">None</option>
											{routing.data.routeSets.map((name) => (
												<option key={name} value={name}>
													{name}
												</option>
											))}
										</select>
									</label>
								)}
							</div>
							{saveRoute.error && (
								<div className="settings-refresh" role="alert">
									<span>{saveRoute.error.message}</span>
								</div>
							)}
							<nav ref={routingBar} className="settings-tabs" aria-label="Routing inventory">
								{[
									{ id: "routes", label: "Routes", count: routing.data.rows.length },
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
							<section hidden={routingView !== "routes"}>
								{!routing.data.rows.length && <PanelEmpty>{emptyState.emptyStore("route")}</PanelEmpty>}
								{groupRouteRows(routing.data.rows).map((section) => (
									<div key={section.group}>
										<h2>
											{section.label} · {section.rows.length}
										</h2>
										<dl className="settings-list">
											{section.rows.map((row) => {
												const isEditing = editingRoute?.draft.role === row.role;
												const isWhyOpen = expandedWhy === row.role;
												const latestDraft = isEditing ? initialRouteDraft(row, Boolean(id)) : null;
												const conflictActive =
													isEditing &&
													editingRoute !== null &&
													editingRoute.conflictLatest !== null &&
													latestDraft !== null &&
													!routeDraftsEqual(editingRoute.opening, latestDraft);
												return (
													<div key={row.role}>
														<dt>
															{row.role}
															{row.state ? <small> · {row.state}</small> : null}
														</dt>
														<dd>
															<code>{row.targetText}</code>
															{row.fallbacks.length > 0 ? <small> (+{row.fallbacks.length})</small> : null}
															{row.hosts.length > 0 ? <small> [{row.hosts.join(", ")}]</small> : null}
															{row.dataClass ? <small> · {dataClassWord(row.dataClass)}</small> : null}
															<br />
															<small>
																{row.originText || "unrouted"}
																{row.origin?.scope === "team" ? " · a lead's live table, above every saved scope" : ""}
															</small>
															{isWhyOpen && <pre className="routing-why">{row.explanation.join("\n")}</pre>}
															{isEditing && editingRoute && (
																<form
																	className="routing-edit-form"
																	onSubmit={(event) => {
																		event.preventDefault();
																		const decision = resolveRouteDraftSubmit(
																			editingRoute.draft,
																			editingRoute.opening,
																			row,
																			Boolean(id),
																			editingRoute.conflictLatest,
																		);
																		if (decision.kind === "close") setEditingRoute(null);
																		else if (decision.kind === "conflict")
																			setEditingRoute({ ...editingRoute, conflictLatest: decision.latest });
																		else saveRoute.mutate(decision.payload);
																	}}
																>
																	{conflictActive && latestDraft && (
																		<div className="settings-refresh" role="alert">
																			<span>
																				This route changed while you were editing it. Reload the latest values, or save again to overwrite
																				it.
																			</span>
																			<button
																				type="button"
																				onClick={() =>
																					setEditingRoute({
																						draft: latestDraft,
																						opening: latestDraft,
																						conflictLatest: null,
																					})
																				}
																			>
																				Reload latest
																			</button>
																		</div>
																	)}
																	<label>
																		Target(s){" "}
																		<input
																			type="text"
																			value={editingRoute.draft.targetsText}
																			placeholder="connection/model[:thinking], main, or off"
																			onChange={(event) =>
																				setEditingRoute({
																					...editingRoute,
																					draft: { ...editingRoute.draft, targetsText: event.target.value },
																				})
																			}
																		/>
																	</label>
																	{row.group === "agents" && (
																		<label>
																			Hosts{" "}
																			<input
																				type="text"
																				value={editingRoute.draft.hostsText}
																				placeholder="optional comma-separated host ids"
																				onChange={(event) =>
																					setEditingRoute({
																						...editingRoute,
																						draft: { ...editingRoute.draft, hostsText: event.target.value },
																					})
																				}
																			/>
																		</label>
																	)}
																	<label>
																		Scope{" "}
																		<select
																			value={editingRoute.draft.scope}
																			onChange={(event) =>
																				setEditingRoute({
																					...editingRoute,
																					draft: {
																						...editingRoute.draft,
																						scope: event.target.value as EditableRouteScope,
																					},
																				})
																			}
																		>
																			<option value="user">All projects (user settings.yaml)</option>
																			{id ? <option value="project.local">This project (.pancode/settings.local.yaml)</option> : null}
																		</select>
																	</label>
																	<div className="action-row">
																		<button type="submit" disabled={saveRoute.isPending}>
																			{saveRoute.isPending ? "Saving…" : conflictActive ? "Save anyway" : "Save"}
																		</button>
																		<button
																			type="button"
																			disabled={saveRoute.isPending}
																			onClick={() => saveRoute.mutate(routeClearPayload(row.role, editingRoute.draft.scope))}
																		>
																			Clear
																		</button>
																		<button type="button" onClick={() => setEditingRoute(null)}>
																			Cancel
																		</button>
																	</div>
																</form>
															)}
														</dd>
														<dd>
															<div className="action-row">
																<button
																	type="button"
																	disabled={saveRoute.isPending}
																	onClick={() => {
																		if (isEditing) {
																			setEditingRoute(null);
																		} else {
																			const opening = initialRouteDraft(row, Boolean(id));
																			setEditingRoute({ draft: opening, opening, conflictLatest: null });
																		}
																	}}
																>
																	{isEditing ? "Close" : "Edit"}
																</button>
																<button type="button" onClick={() => setExpandedWhy(isWhyOpen ? null : row.role)}>
																	{isWhyOpen ? "Hide why" : "Why"}
																</button>
															</div>
														</dd>
													</div>
												);
											})}
										</dl>
									</div>
								))}
							</section>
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
							<Boundary panel={PANELS.routing} />
						</>
					)}
				</>
			)}
		</section>
	);
}
