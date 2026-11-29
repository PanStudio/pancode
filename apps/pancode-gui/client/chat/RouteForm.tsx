// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The route picker's form body, loaded only when the user opens the model chip.

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Link } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import type { SessionConfig } from "../../contracts/session-config.js";
import type { SessionSnapshot } from "../../contracts/sessions.js";
import { ApiProblem, type Client } from "../api/client.js";
import { sessionSettingsQuery } from "../api/route-queries.js";
import { sessionQuery } from "../api/session-query.js";
import { announce } from "../interaction/announcer.js";
import { modelAfterConnectionChange, modelRefusalChoices, modelSelectionRefusal } from "../pages/model-picker-model.js";
import type { RouteDraft } from "./route-picker-model.js";
import {
	catalogNote,
	conversationChanges,
	draftWithSupportedThinking,
	modelThinkingLevels,
	routeDraft,
	routePickerChoices,
	savedRoutePatch,
	thinkingChoices,
	thinkingControlNote,
} from "./route-picker-model.js";

/** Mounted only while the picker is open, so a closed chip never asks an endpoint for its catalog. */
export function RouteForm({
	client,
	sessionId,
	running,
	config,
	list,
	probe,
	canReadSettings,
	canSaveDefault,
	onDone,
}: {
	client: Client;
	sessionId: string;
	running: boolean;
	config: SessionConfig | undefined;
	list: boolean;
	probe: boolean;
	canReadSettings: boolean;
	canSaveDefault: boolean;
	onDone: () => void;
}) {
	const queries = useQueryClient();
	const input = { params: { id: sessionId }, query: {}, body: {} };
	const connectionId = useId();
	const modelId = useId();
	const thinkingId = useId();
	const thinkingNoteId = useId();
	const recoveryId = useId();
	const scopeId = useId();
	const connections = useQuery({
		queryKey: ["session-connections", sessionId],
		queryFn: () => client.call(routes.sessionConnections, input),
		enabled: list,
	});
	const sessionSettings = useQuery({
		...sessionSettingsQuery(client, sessionId),
		enabled: canReadSettings,
	});
	const [edited, setEdited] = useState<RouteDraft | null>(null);
	const reported = routeDraft(undefined, config, "conversation");
	const requested = edited ?? reported;
	const thinkingLevels = modelThinkingLevels(
		config,
		requested?.model ?? "",
		connections.data?.connections.find((row) => row.id === requested?.connection)?.thinkingLevels,
		requested?.connection === (config?.connection ?? ""),
	);
	const draft = draftWithSupportedThinking(requested, thinkingLevels);
	const chosenConnection = draft?.connection ?? "";
	// The chosen connection is asked for its catalog at most every five minutes, so the list is what the
	// endpoint offers rather than what the configuration last recorded.
	const catalogCheck = useQuery({
		queryKey: ["session-connection-probe", sessionId, chosenConnection],
		queryFn: async () => {
			const result = await client.call(routes.probeSessionConnection, {
				params: { id: sessionId, connectionId: chosenConnection },
				query: {},
				body: {},
			});
			void queries.invalidateQueries({ queryKey: ["session-connections", sessionId] });
			return result;
		},
		enabled: chosenConnection !== "" && probe,
		staleTime: 5 * 60_000,
		retry: false,
	});
	const catalogFor = (connection: string) =>
		connections.data?.connections.find((row) => row.id === connection)?.models ?? null;
	const models = chosenConnection === "" ? null : catalogFor(chosenConnection);
	const [recoveryRequired, setRecoveryRequired] = useState(false);
	const refresh = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async () => {
			await queries.cancelQueries({ queryKey: ["session", sessionId], exact: true });
			return queries.fetchQuery({
				...sessionQuery(client, sessionId),
				staleTime: 0,
				retry: false,
			});
		},
		onSuccess: () => setRecoveryRequired(false),
	});
	const save = useMutation({
		meta: { errorSurface: "inline" },
		retry: false,
		mutationFn: async (requested: RouteDraft) => {
			if (!reported) throw new Error("Read the conversation controls before applying a model.");
			for (const body of conversationChanges(requested, reported, thinkingLevels))
				await client.call(routes.setSessionConfig, { ...input, body });
			await queries.invalidateQueries({ queryKey: ["session", sessionId] });
		},
		onSuccess: () => {
			announce("Connection, model and thinking changed for this conversation’s next request.");
			onDone();
		},
		onError: (_error, requested) => {
			// Separate ACP controls can partly succeed. Read the authoritative state before offering a retry.
			setEdited(requested);
			setRecoveryRequired(true);
			refresh.mutate();
		},
	});
	const saveDefault = useMutation({
		meta: { errorSurface: "inline" },
		retry: false,
		mutationFn: async (requested: RouteDraft) => {
			const savedReported = routeDraft(sessionSettings.data, config, "every-project");
			if (!savedReported) throw new Error("Read your saved defaults before updating them.");
			const patch = savedRoutePatch(requested, savedReported);
			if (Object.keys(patch).length === 0) return;
			const saved = await client.call(routes.patchSessionSettings, { ...input, body: patch }, crypto.randomUUID());
			queries.setQueryData(sessionSettingsQuery(client, sessionId).queryKey, saved);
			await queries.invalidateQueries({ queryKey: ["settings-report"] });
		},
		onSuccess: () => {
			announce("Saved connection, model and thinking as your default for new sessions.");
			onDone();
		},
	});
	if (!draft || !reported)
		return (
			<div className="route-picker__panel">
				<p>Reading this conversation’s model controls…</p>
			</div>
		);
	const changed = conversationChanges(draft, reported, thinkingLevels).length > 0;
	const savedReported = routeDraft(sessionSettings.data, config, "every-project");
	const defaultChanged = savedReported !== null && Object.keys(savedRoutePatch(draft, savedReported)).length > 0;
	const modelNeedsConnection = draft.connection === "" && draft.model.trim() !== "";
	const edit = (next: Partial<RouteDraft>) => {
		setEdited({ ...draft, ...next });
		save.reset();
		saveDefault.reset();
	};
	const note = catalogNote({
		connection: chosenConnection,
		models,
		asking: catalogCheck.isFetching,
		answer: catalogCheck.data,
		answeredAt: catalogCheck.dataUpdatedAt,
		error: catalogCheck.error?.message ?? null,
	});
	const choices = routePickerChoices(config, draft, connections.data?.connections);
	const thinkingNote = thinkingControlNote(config, draft, thinkingLevels);
	const refusal = modelSelectionRefusal(save.error instanceof ApiProblem ? save.error.problem : null);
	const recoveryModels = modelRefusalChoices(refusal, draft.connection);
	const locked = running || save.isPending || saveDefault.isPending || recoveryRequired;
	const workspaceId = queries.getQueryData<SessionSnapshot>(["session", sessionId])?.workspaceId;
	return (
		<div className="route-picker__panel">
			<p className="route-picker__title">Model for the next request</p>
			<div className="route-picker__fields">
				<label htmlFor={connectionId}>Connection</label>
				<select
					id={connectionId}
					value={draft.connection}
					disabled={locked || !choices.connectionEditable}
					onChange={(event) => {
						const connection = event.target.value;
						edit({
							connection,
							model: modelAfterConnectionChange(draft.model, connection === "" ? null : catalogFor(connection)),
						});
					}}
				>
					{choices.connections.map((row) => (
						<option key={row.value} value={row.value}>
							{row.label}
						</option>
					))}
				</select>
				<label htmlFor={modelId}>Model</label>
				<select
					id={modelId}
					value={draft.model}
					disabled={locked || !choices.modelEditable}
					onChange={(event) => edit({ model: event.target.value })}
				>
					{choices.models.map((row) => (
						<option key={row.value} value={row.value}>
							{row.label}
						</option>
					))}
				</select>
				<label htmlFor={thinkingId}>Thinking</label>
				<select
					id={thinkingId}
					aria-describedby={thinkingNote ? thinkingNoteId : undefined}
					value={draft.thinking}
					disabled={locked || thinkingLevels.length === 0}
					onChange={(event) => edit({ thinking: event.target.value })}
				>
					{thinkingChoices(draft, thinkingLevels).map((choice) => (
						<option key={choice.value} value={choice.value}>
							{choice.label}
						</option>
					))}
				</select>
			</div>
			{thinkingNote ? <p id={thinkingNoteId}>{thinkingNote}</p> : null}
			<p>{note}</p>
			{choices.needsConnectionSetup ? (
				<p>
					No connection is selected, and PanCode has not exposed a connection selector for this conversation.{" "}
					<Link
						to={
							workspaceId
								? `/settings/connections?${new URLSearchParams({ workspace: workspaceId })}`
								: "/settings/connections"
						}
					>
						Manage saved connections
					</Link>{" "}
					to select one for chat, then open a new conversation.
				</p>
			) : modelNeedsConnection ? (
				<p role="alert">Choose a connection before naming a model.</p>
			) : null}
			<p className="route-picker__scope" id={scopeId}>
				<strong>This conversation.</strong> Connection, model and thinking apply from its next request.{" "}
				<Link to={workspaceId ? `/settings/models?${new URLSearchParams({ workspace: workspaceId })}` : "/settings/models"}>
					Edit saved defaults
				</Link>{" "}
				for your projects in Settings.
			</p>
			{save.error ? (
				<div role="alert">
					<p>{save.error.message}</p>
					<p>Your requested connection and model are kept above. Some earlier controls may already have applied.</p>
					{refusal ? (
						<>
							<p>
								PanCode refused {refusal.requestedModel ?? "the requested model"} for{" "}
								{refusal.connectionId ?? "the reported connection"}.
							</p>
							{recoveryModels.length > 0 ? (
								<label htmlFor={recoveryId}>
									Available models for {refusal.connectionId}
									<select id={recoveryId} value="" disabled={locked} onChange={(event) => edit({ model: event.target.value })}>
										<option value="" disabled>
											Choose a replacement…
										</option>
										{recoveryModels.map((model) => (
											<option key={model} value={model}>
												{model}
											</option>
										))}
									</select>
								</label>
							) : (
								<p>No replacement models were reported for the selected connection.</p>
							)}
							<p>{refusal.remedy}</p>
						</>
					) : null}
					<button
						type="button"
						disabled={locked}
						onClick={() => {
							setEdited(null);
							save.reset();
						}}
					>
						Use current controls
					</button>
				</div>
			) : null}
			{recoveryRequired ? (
				<div role="status">
					<p>
						{refresh.isPending
							? "Reading the conversation’s current controls before you retry…"
							: "Current controls could not be read. Refresh them before applying another change."}
					</p>
					{refresh.error ? <p>{refresh.error.message}</p> : null}
					<button type="button" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
						Refresh current controls
					</button>
				</div>
			) : null}
			{saveDefault.error ? (
				<div role="alert">
					<p>{saveDefault.error.message}</p>
				</div>
			) : null}
			{running ? <p className="route-picker__wait">You can change this when the current turn finishes.</p> : null}
			<div className="route-picker__actions">
				<button
					type="button"
					className="primary"
					aria-describedby={scopeId}
					disabled={locked || !changed || modelNeedsConnection}
					onClick={() => save.mutate({ ...draft })}
				>
					{save.isPending ? "Applying…" : "Apply to this conversation"}
				</button>
				{canSaveDefault ? (
					<button
						type="button"
						disabled={locked || !defaultChanged || modelNeedsConnection}
						onClick={() => saveDefault.mutate({ ...draft })}
					>
						{saveDefault.isPending ? "Saving default…" : "Save as default"}
					</button>
				) : null}
				<button type="button" onClick={onDone}>
					Cancel
				</button>
			</div>
			{connections.error ? <p role="alert">{connections.error.message}</p> : null}
		</div>
	);
}
