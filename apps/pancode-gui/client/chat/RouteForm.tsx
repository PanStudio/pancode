// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
// The route picker's form body, loaded only when the user opens the model chip (#61).

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { Link } from "react-router";
import { routes } from "../../contracts/runtime-routes.js";
import type { SessionConfig } from "../../contracts/session-config.js";
import type { SessionSnapshot } from "../../contracts/sessions.js";
import type { Client } from "../api/client.js";
import { ApiProblem } from "../api/client.js";
import { sessionQuery } from "../api/session-query.js";
import { announce } from "../interaction/announcer.js";
import { modelRefusalChoices } from "../pages/model-picker-model.js";
import { ModelList } from "./ModelList.js";
import type { ModelListPick, ModelListState } from "./model-list-model.js";
import {
	asThinkingLevel,
	initialModelListState,
	modelListChanges,
	pickSelectedModel,
	selectedModelRow,
} from "./model-list-model.js";
import type { RouteDraft } from "./route-picker-model.js";
import { routeDraft } from "./route-picker-model.js";

interface ApplyRequest {
	readonly draft: RouteDraft;
	readonly thinkingLevels?: readonly string[];
}

/** Mounted only while the picker is open; fetches `_pancode/models/list` once on open (#61). */
export function RouteForm({
	client,
	sessionId,
	running,
	config,
	modelsAvailable,
	onDone,
}: {
	client: Client;
	sessionId: string;
	running: boolean;
	config: SessionConfig | undefined;
	modelsAvailable: boolean;
	onDone: () => void;
}) {
	const queries = useQueryClient();
	const input = { params: { id: sessionId }, query: {}, body: {} };
	const recoveryId = useId();
	const scopeId = useId();
	const reported = routeDraft(undefined, config, "conversation");
	const hasConnectionControl = config?.options.some((opt) => opt.id === "connection") ?? false;
	const unboundConnection = !hasConnectionControl && reported?.connection === "";
	// Fetch once when the form opens and never refetch while open, so rows stay still while choosing (#61).
	const models = useQuery({
		queryKey: ["session-models", sessionId],
		queryFn: () => client.call(routes.sessionModels, input),
		enabled: modelsAvailable && !unboundConnection,
		staleTime: Number.POSITIVE_INFINITY,
		gcTime: 0,
		refetchOnWindowFocus: false,
		refetchOnReconnect: false,
		refetchOnMount: "always",
		retry: false,
	});
	const [editedState, setEditedState] = useState<ModelListState | null>(null);
	const [failedDraft, setFailedDraft] = useState<RouteDraft | null>(null);
	const [recoveryRequired, setRecoveryRequired] = useState(false);
	const activeThinking = asThinkingLevel(reported?.thinking);
	const rows = models.data?.rows ?? [];
	const listState = unboundConnection
		? null
		: (editedState ?? (models.data ? initialModelListState(rows, activeThinking) : null));

	const refresh = useMutation({
		meta: { errorSurface: "inline" },
		mutationFn: async () => {
			await queries.cancelQueries({ queryKey: ["session", sessionId], exact: true });
			const snapshot = await queries.fetchQuery({
				...sessionQuery(client, sessionId),
				staleTime: 0,
				retry: false,
			});
			if (modelsAvailable && !unboundConnection) {
				await queries.invalidateQueries({ queryKey: ["session-models", sessionId], exact: true });
			}
			return snapshot;
		},
		onSuccess: () => setRecoveryRequired(false),
	});

	const save = useMutation({
		meta: { errorSurface: "inline" },
		retry: false,
		mutationFn: async (request: ApplyRequest) => {
			if (!reported) throw new Error("Read the conversation controls before applying a model.");
			for (const body of modelListChanges(request.draft, reported, request.thinkingLevels))
				await client.call(routes.setSessionConfig, { ...input, body });
			await queries.invalidateQueries({ queryKey: ["session", sessionId] });
		},
		onSuccess: () => {
			setFailedDraft(null);
			announce("Connection, model and thinking changed for this conversation’s next request.");
			onDone();
		},
		onError: (_error, request) => {
			// Separate ACP controls can partly succeed. Read the authoritative state before offering a retry.
			setFailedDraft(request.draft);
			setRecoveryRequired(true);
			refresh.mutate();
		},
	});

	if (!reported)
		return (
			<div className="route-picker__panel">
				<p>Reading this conversation’s model controls…</p>
			</div>
		);

	const draftFromPick = (picked: ModelListPick): RouteDraft => ({
		connection: picked.connection,
		model: picked.model,
		thinking: picked.thinkingLevel ?? reported.thinking,
	});

	const selectedRow = listState ? selectedModelRow(rows, listState) : null;
	const pick = listState ? pickSelectedModel(listState, rows, activeThinking) : null;
	const draft = pick ? draftFromPick(pick) : null;
	const changed = draft !== null && modelListChanges(draft, reported, selectedRow?.thinkingLevels).length > 0;
	const refusal = save.error instanceof ApiProblem ? (save.error.problem.modelSelection ?? null) : null;
	const recoveryConnection = failedDraft?.connection ?? draft?.connection ?? reported.connection;
	const recoveryModels = modelRefusalChoices(refusal, recoveryConnection);
	const locked = running || save.isPending || recoveryRequired;
	const workspaceId = queries.getQueryData<SessionSnapshot>(["session", sessionId])?.workspaceId;

	const applyPick = (picked: ModelListPick) => {
		if (locked) return;
		const nextDraft = draftFromPick(picked);
		const row = rows.find((item) => item.connection === picked.connection && item.model === picked.model);
		const changes = modelListChanges(nextDraft, reported, row?.thinkingLevels);
		if (changes.length === 0) {
			onDone();
			return;
		}
		save.mutate({
			draft: nextDraft,
			...(row !== undefined ? { thinkingLevels: row.thinkingLevels } : {}),
		});
	};

	const handleListChange = (next: ModelListState) => {
		if (locked) return;
		setEditedState(next);
		setFailedDraft(null);
		save.reset();
	};

	return (
		<div className="route-picker__panel">
			<p className="route-picker__title">Model for the next request</p>
			{save.error ? (
				<div role="alert">
					<p>{save.error.message}</p>
					<p>Your selection is kept below. Some earlier controls may already have applied.</p>
					{refusal ? (
						<>
							<p>
								PanCode refused {refusal.requestedModel ?? "the requested model"} for{" "}
								{refusal.connectionId ?? "the reported connection"}.
							</p>
							{recoveryModels.length > 0 ? (
								<label htmlFor={recoveryId}>
									Available models for {refusal.connectionId}
									<select
										id={recoveryId}
										value=""
										disabled={locked}
										onChange={(event) => {
											const replacement = event.target.value;
											if (!replacement || !recoveryConnection) return;
											save.mutate({
												draft: {
													connection: recoveryConnection,
													model: replacement,
													thinking: failedDraft?.thinking ?? reported.thinking,
												},
											});
										}}
									>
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
							setEditedState(null);
							setFailedDraft(null);
							save.reset();
							if (modelsAvailable && !unboundConnection) {
								void queries.invalidateQueries({ queryKey: ["session-models", sessionId], exact: true });
							}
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
			{running ? <p className="route-picker__wait">You can change this when the current turn finishes.</p> : null}
			{unboundConnection ? (
				<p>
					This conversation has no connection bound.{" "}
					<Link
						to={
							workspaceId
								? `/settings/connections?${new URLSearchParams({ workspace: workspaceId })}`
								: "/settings/connections"
						}
					>
						Manage saved connections
					</Link>{" "}
					to configure one, then start a new conversation.
				</p>
			) : !modelsAvailable ? (
				<p>This PanCode build does not expose the model picker list.</p>
			) : models.isPending ? (
				<p>Reading available models…</p>
			) : models.error ? (
				<p role="alert">{models.error.message}</p>
			) : rows.length === 0 ? (
				<p>
					No models are configured for this conversation.{" "}
					<Link
						to={
							workspaceId
								? `/settings/connections?${new URLSearchParams({ workspace: workspaceId })}`
								: "/settings/connections"
						}
					>
						Manage saved connections
					</Link>{" "}
					to add one for chat.
				</p>
			) : listState ? (
				<ModelList
					rows={rows}
					truncated={models.data?.truncated === true}
					state={listState}
					{...(activeThinking !== undefined ? { activeThinking } : {})}
					disabled={locked}
					onChange={handleListChange}
					onApply={applyPick}
				/>
			) : null}
			<p className="route-picker__scope" id={scopeId}>
				<strong>This session (main).</strong> Connection, model and thinking apply from its next request.{" "}
				<Link
					to={workspaceId ? `/settings/routing?${new URLSearchParams({ workspace: workspaceId })}` : "/settings/routing"}
				>
					Edit saved routes
				</Link>{" "}
				in Settings.
			</p>
			<div className="route-picker__actions">
				<button
					type="button"
					className="primary"
					aria-describedby={scopeId}
					disabled={locked || !changed || pick === null}
					onClick={() => {
						if (pick !== null) applyPick(pick);
					}}
				>
					{save.isPending ? "Applying…" : "Apply to this conversation"}
				</button>
				<button type="button" onClick={onDone}>
					Cancel
				</button>
			</div>
		</div>
	);
}
