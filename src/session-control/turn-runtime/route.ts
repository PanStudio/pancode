// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/**
 * A turn runtime's route: resolving the selected connection, the live capability probe and its poll target, the
 * model-offer check, model synthesis, the reasoning probe, the thinking clamp notice, and previewing or rebinding
 * a route on a settled agent.
 */

import { type ModelRouteRefusal, modelRouteGuarded } from "../../core/response-model-id.js";
import { mainRoute } from "../../core/route-layers.js";
import {
	type ConnectionStatus,
	modelOfferForStatus,
	modelResidencyForStatus,
	type ProvidersContract,
	resolveRuntimeConnection,
	runtimeListsModelsLive,
	runtimeResolutionWarningsBesideThinkingNotice,
	synthesizeConnectionModel,
} from "../../domains/providers/index.js";
import type { EngineModel } from "../../engine/types.js";
import { HOST_STATUS_NOTICE_KEY, THINKING_CLAMP_NOTICE_KEY } from "../chat-loop/messages.js";
import type { ChatLoopConnection } from "../turn-state.js";
import { TurnAdmissionError } from "./errors.js";
import type { TurnRuntimeBaseScope } from "./scope.js";
import type { TurnRuntime } from "./types.js";
import { coldModelNotice } from "./wait.js";

/**
 * Update a live agent's model object in place from a fresh synthesis so the
 * object identity checked by the usage anchor survives while stale fields
 * and removed route controls are cleared.
 */
export function syncEngineModelInPlace(target: EngineModel, fresh: EngineModel): void {
	const targetRecord = target as unknown as Record<string, unknown>;
	const freshRecord = fresh as unknown as Record<string, unknown>;
	for (const key of Object.keys(targetRecord)) {
		if (!(key in freshRecord)) delete targetRecord[key];
	}
	Object.assign(targetRecord, freshRecord);
}

export function createRouteControl(rt: TurnRuntimeBaseScope) {
	const { deps, state, context, persistence } = rt;

	/**
	 * Resolution warnings the operator has already been shown, keyed by
	 * connection+model+message. A resolution runs on every turn, so without this the
	 * same context-window warning would print on every submit; without any
	 * surfacing at all, it printed nowhere. Known template-option limitations
	 * use a brief footer advisory; actionable resolution warnings retain their
	 * transcript notice. Detailed diagnostics remain on the resolution.
	 */
	const announcedResolutionWarnings = new Set<string>();

	const readConnection = (route?: { connection: string; model: string }): ChatLoopConnection | null => {
		const settings = deps.getSettings();
		const main = mainRoute(settings);
		const connectionId = (route?.connection ?? main?.connection)?.trim();
		const wireModelId = (route?.model ?? main?.model)?.trim();
		if (!connectionId || !wireModelId) return null;
		const resolved = resolveRuntimeConnection(deps.providers, {
			connectionId,
			wireModelId,
			requestedThinkingLevel: main?.thinkingLevel ?? "off",
			use: "orchestrator",
			requireTools: false,
			requireOutputBudget: true,
		});
		if (!resolved.ok) {
			const failure = resolved.diagnostics.find((entry) => entry.severity === "error") ?? resolved.diagnostics[0];
			throw new TurnAdmissionError(
				`[PanCode] ${failure?.message ?? "orchestrator connection resolution failed"}`,
				failure?.code ?? "admission-failed",
			);
		}
		for (const entry of resolved.diagnostics) {
			if (entry.code !== "chat-template-kwargs-undeliverable") continue;
			const key = `${connectionId}|${wireModelId}|${entry.code}`;
			if (announcedResolutionWarnings.has(key)) continue;
			announcedResolutionWarnings.add(key);
			deps.emitFooterNotice(
				resolved.connection.modelRuntime.request.undeliverableChatTemplateKwargs?.declaredUnsupported ? "info" : "warning",
				`${resolved.connection.runtime.id} ignores custom template options; continuing.`,
				key,
			);
		}
		// An unverified context window is a fact about the route, not a fault, so it travels as host status.
		const routeStatus = new Set(
			resolved.diagnostics.filter((entry) => entry.code === "context-window-unverified").map((entry) => entry.message),
		);
		// The TUI's thinking indicator owns coercion facts; other surfaces retain their notice.
		for (const message of runtimeResolutionWarningsBesideThinkingNotice(
			resolved.diagnostics.filter((entry) => entry.code !== "chat-template-kwargs-undeliverable"),
			resolved.connection.modelRuntime.thinking.notice,
		)) {
			const key = `${connectionId}|${wireModelId}|${message}`;
			if (announcedResolutionWarnings.has(key)) continue;
			announcedResolutionWarnings.add(key);
			deps.emitNotice(`[PanCode] ${message}`, "info", routeStatus.has(message) ? HOST_STATUS_NOTICE_KEY : undefined);
		}
		return {
			connection: resolved.connection.connection,
			runtime: resolved.connection.runtime,
			wireModelId: resolved.connection.wireModelId,
			runtimeResolution: resolved.connection,
		};
	};

	/**
	 * Refresh the selected route's server report on a short TTL. The key
	 * includes connection settings and wire model, so selection and endpoint edits
	 * refresh immediately on the next poll or submit. A failed probe is retried
	 * after the TTL and never extends a prior serving-window claim.
	 *
	 * Every tier but `cloud` is probed. A self-hosted OpenAI-compatible gateway
	 * serves whatever context it was launched with, and that number lives on the
	 * server. Restricting this to `local-native` meant an `openai-compat`
	 * connection ran the whole session on an assumed window while the server was
	 * one HTTP GET away from reporting the real one. A hosted provider is asked
	 * too when its runtime reports windows (`probeServingWindows`); the rest of
	 * the cloud runtimes keep their labeled catalog fallback.
	 */
	const CONNECTION_PROBE_TTL_MS = 30_000;

	let lastConnectionProbe: { key: string; at: number } | null = null;

	const connectionProbesInFlight = new Map<string, Promise<void>>();
	const ensureLiveCapabilitiesForSelectedModel = async (options?: { silent?: boolean }): Promise<void> => {
		if (rt.disposed) return;
		const settings = deps.getSettings();
		const main = mainRoute(settings);
		const connectionId = main?.connection.trim();
		const wireModelId = main?.model?.trim();
		if (!connectionId || !wireModelId) return;
		const connection = deps.providers.getConnection(connectionId);
		if (!connection) return;
		const runtimeDesc = deps.providers.getRuntime(connection.runtime);
		if (!runtimeDesc || (runtimeDesc.tier === "cloud" && typeof runtimeDesc.probeServingWindows !== "function")) return;
		const key = JSON.stringify([connectionId, wireModelId, connection]);
		const inFlight = connectionProbesInFlight.get(key);
		if (inFlight) {
			await inFlight;
			return;
		}
		const now = Date.now();
		if (lastConnectionProbe?.key === key && now - lastConnectionProbe.at < CONNECTION_PROBE_TTL_MS) return;
		lastConnectionProbe = { key, at: now };
		const probe = (async (): Promise<void> => {
			let status: Awaited<ReturnType<ProvidersContract["probeConnection"]>> = null;
			try {
				status = await deps.providers.probeConnection(connectionId);
			} catch {
				// Unexpected provider-contract failures retry after the TTL.
			}
			if (rt.disposed) return;
			// Any probe's word counts for the rail, including the silent one that spends the TTL before a submit.
			const probed = modelResidencyForStatus(status, wireModelId);
			rt.coldAtProbe =
				probed === "absent" || probed === "loading" ? { connectionId, modelId: wireModelId, state: probed } : null;
			if (!options?.silent) announceColdModel(status, connectionId, wireModelId);
			// A passive refresh must update the attached model and footer budget too;
			// the provider status alone is otherwise invisible until the next submit.
			const liveMain = mainRoute(deps.getSettings());
			if (state.runtime && !state.streaming && liveMain?.connection === connectionId && liveMain.model === wireModelId) {
				rt.late.ensureRuntime({ silent: true });
			}
			context.refreshLiveBudget();
		})();
		connectionProbesInFlight.set(key, probe);
		try {
			await probe;
		} finally {
			if (connectionProbesInFlight.get(key) === probe) connectionProbesInFlight.delete(key);
		}
	};

	/**
	 * Row 384, before any request: a guarded connection whose list lacks the requested model refuses the turn, naming what
	 * it offers. Only the provider's live answer refuses: a cached or absent list is asked live once (`fresh` passes any
	 * runtime cache), and an offered or unknown answer is kept for the session so the check costs one listing.
	 */
	const settledModelOffers = new Set<string>();
	const modelOfferRefusal = async (
		connectionId: string,
		modelId: string,
		signal: AbortSignal | undefined,
	): Promise<ModelRouteRefusal | null> => {
		const key = JSON.stringify([connectionId, modelId]);
		if (settledModelOffers.has(key)) return null;
		const held = modelOfferForStatus(
			deps.providers.list().find((status) => status.connection.id === connectionId),
			modelId,
		);
		const runtime = deps.providers.getRuntime(deps.providers.getConnection(connectionId)?.runtime ?? "");
		if (held.kind === "offered" || !modelRouteGuarded(runtime) || !runtime || !runtimeListsModelsLive(runtime)) {
			settledModelOffers.add(key);
			return null;
		}
		let live: ConnectionStatus | null = null;
		try {
			live = await deps.providers.probeConnection(connectionId, { fresh: true, ...(signal ? { signal } : {}) });
		} catch {
			// No answer is no evidence: the request goes as it would have.
		}
		const offer = modelOfferForStatus(live, modelId);
		if (offer.kind !== "not-offered") {
			settledModelOffers.add(key);
			return null;
		}
		return { code: "model_unavailable", connection: connectionId, requested: modelId, available: offer.available };
	};

	/** One notice per connection+model+state, so a repeated probe stays quiet. */
	const announcedColdModels = new Set<string>();
	const announceColdModel = (
		status: Awaited<ReturnType<ProvidersContract["probeConnection"]>>,
		connectionId: string,
		wireModelId: string,
	): void => {
		const notice = coldModelNotice(status, connectionId, wireModelId);
		if (!notice) return;
		if (announcedColdModels.has(notice.key)) return;
		announcedColdModels.add(notice.key);
		deps.emitNotice(notice.message, "info", HOST_STATUS_NOTICE_KEY);
	};

	const synthesizeModel = (connection: ChatLoopConnection): EngineModel => {
		const { model, runtimeResolution } = synthesizeConnectionModel(
			connection.runtimeResolution,
			deps.providers.knowledgeBase,
		);
		connection.runtimeResolution = runtimeResolution;
		return model;
	};

	const ensureReasoningProbe = (connection: ChatLoopConnection): void => {
		if (deps.providers.getDetectedReasoning(connection.connection.id, connection.wireModelId) !== null) return;
		void deps.providers
			.probeReasoningForModel(connection.connection.id, connection.wireModelId)
			.then((reasoning) => {
				if (
					reasoning !== null &&
					state.runtime &&
					state.runtime.connectionId === connection.connection.id &&
					state.runtime.wireModelId === connection.wireModelId
				) {
					const refreshed = resolveRuntimeConnection(deps.providers, {
						connectionId: connection.connection.id,
						wireModelId: connection.wireModelId,
						requestedThinkingLevel: mainRoute(deps.getSettings())?.thinkingLevel ?? "off",
						use: "orchestrator",
						requireTools: false,
						requireOutputBudget: true,
					});
					if (!refreshed.ok) return;
					if (state.runtime.agent.state.model) {
						const { model: nextModel, runtimeResolution } = synthesizeConnectionModel(
							refreshed.connection,
							deps.providers.knowledgeBase,
						);
						syncEngineModelInPlace(state.runtime.agent.state.model, nextModel);
						state.runtime.agent.state.thinkingLevel = runtimeResolution.effectiveThinkingLevel;
						state.runtime.runtimeResolution = runtimeResolution;
					} else {
						state.runtime.agent.state.thinkingLevel = refreshed.connection.effectiveThinkingLevel;
						state.runtime.runtimeResolution = refreshed.connection;
					}
				}
			})
			.catch(() => {
				// Probe failures are non-fatal; the cache stays cold and /thinking
				// keeps showing the runtime defaults until the next probe attempt.
			});
	};

	/**
	 * One visible line when the requested thinking dial cannot apply as-is
	 * (reasoning-class-never model, always-on model, on/off coercion). Emitted
	 * where the dial takes effect, once per session, model and requested level; the
	 * same facts stay inspectable in receipts via runtimeResolution.thinking.
	 */
	const announcedThinkingNotices = new Set<string>();
	let thinkingNoticeSession: string | undefined;
	const emitThinkingClampNotice = (resolution: ChatLoopConnection["runtimeResolution"]): void => {
		if (deps.interactiveGuidance) return;
		const sessionId = deps.sessionId?.();
		// The first runtime can precede session creation; bind its notices to that session.
		if (sessionId !== thinkingNoticeSession) {
			if (thinkingNoticeSession !== undefined) announcedThinkingNotices.clear();
			thinkingNoticeSession = sessionId;
		}
		const thinking = resolution.modelRuntime.thinking;
		const notice = thinking.notice.trim();
		if (thinking.noticeKind === "applied" || notice.length === 0) return;
		const key = `${resolution.wireModelId}|${resolution.requestedThinkingLevel}`;
		if (announcedThinkingNotices.has(key)) return;
		announcedThinkingNotices.add(key);
		deps.emitNotice(notice, "info", THINKING_CLAMP_NOTICE_KEY);
	};

	const previewRoute: TurnRuntime["previewRoute"] = (route) => {
		const connection = readConnection(route);
		return connection ? { connection, model: synthesizeModel(connection) } : null;
	};

	const rebindRoute: TurnRuntime["rebindRoute"] = (connection) => {
		const runtime = state.runtime;
		if (!runtime) return;
		// Between turns another connection gets a new agent. Mid-turn the submit and the ladder hold this one, and nothing it
		// keeps is the route's own: Pi reads model, thinking, tools and messages from state at each run, and the closures
		// above read the route through `localRuntime`.
		const crossed = runtime.connectionId !== connection.connection.id || runtime.runtimeId !== connection.runtime.id;
		const nextModel = synthesizeModel(connection);
		if (crossed) {
			rt.late.cleanupSessionResources(runtime.agent.sessionId);
			const gatewaySession = connection.runtime.id === "litellm" ? deps.sessionId?.() : undefined;
			if (gatewaySession !== undefined) runtime.agent.sessionId = gatewaySession;
			else delete runtime.agent.sessionId;
		}
		runtime.agent.state.model = nextModel;
		runtime.agent.state.thinkingLevel = connection.runtimeResolution.effectiveThinkingLevel;
		runtime.connectionId = connection.connection.id;
		runtime.runtimeId = connection.runtime.id;
		runtime.wireModelId = connection.wireModelId;
		runtime.runtimeResolution = connection.runtimeResolution;
		delete runtime.lastAuthResolution;
		delete runtime.lastProviderStatus;
		rt.runtimeConnectionSettings = JSON.stringify(connection.connection);
		emitThinkingClampNotice(connection.runtimeResolution);
		persistence.appendModelChangeEntry(connection);
		ensureReasoningProbe(connection);
	};

	return {
		readConnection,
		ensureLiveCapabilitiesForSelectedModel,
		modelOfferRefusal,
		synthesizeModel,
		ensureReasoningProbe,
		emitThinkingClampNotice,
		previewRoute,
		rebindRoute,
	};
}
