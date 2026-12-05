// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { publishPancodeCompileCache } from "../core/compile-cache.js";
import type { PancodeSettings } from "../core/config.js";
import { canonicalEndpointUrl } from "../core/endpoint-key.js";
import { presetRoute, WORKER_SLOTS } from "../core/presets.js";
import { telemetryHub } from "../core/telemetry/hub.js";
import { endpointCapacityUsage } from "../domains/dispatch/index.js";
import { observeCacheDeployment } from "../domains/providers/cache-deployment.js";
import { type EffectivePricing, resolveEffectivePricing } from "../domains/providers/catalog.js";
import type { ConnectionStatus, ProvidersContract } from "../domains/providers/contract.js";
import { canonicalEndpointKey, registerForegroundStream } from "../domains/providers/endpoint-capacity.js";
import type { CallJournalOptions } from "../domains/telemetry/call-scope.js";
import { type PrewarmRoundResult, runPrewarmRound } from "../engine/prewarm.js";

interface StartupPreparation {
	settings: Readonly<PancodeSettings>;
	providers: ProvidersContract;
	signal: AbortSignal;
	isBusy: () => boolean;
	/** The session journal that owns each warm's call facts, as a turn prewarm's does (#434). */
	callJournal?: (
		connection: string,
		runtime: string,
		pricedBy: EffectivePricing["pricedBy"],
	) => CallJournalOptions | undefined;
	/** Test seams; production always uses the normal engine and deployment checks. */
	observe?: typeof observeCacheDeployment;
	warm?: typeof runPrewarmRound;
}

/** One tiny inference handshake, not a claim to cache a future worker's prompt. */
async function warmWorkerConnection(
	input: StartupPreparation,
	status: ConnectionStatus,
	modelId: string,
): Promise<void> {
	const { connection, runtime } = status;
	if (!runtime || connection.cache?.warm?.startup !== true || connection.cache.retention === "none") return;
	if (connection.pricing && connection.pricing !== "free" && Object.values(connection.pricing).some((rate) => rate > 0))
		return;
	const identity = JSON.stringify(connection);
	const signal = AbortSignal.any([
		input.signal,
		AbortSignal.timeout(Math.min(2000, connection.cache.warm.maxDurationMs ?? 2000)),
	]);
	const auth = await input.providers.auth.resolveForConnection(connection, runtime, { signal });
	const deployment = await (input.observe ?? observeCacheDeployment)(connection, modelId, {
		signal,
		...(auth.apiKey ? { routerApiKey: auth.apiKey } : {}),
	});
	if (
		!deployment.endpoint ||
		(deployment.warm !== "bounded" && !(deployment.backend === "lmstudio" && deployment.reason === "model-not-loaded"))
	) {
		telemetryHub().emit("prewarm.decided", {
			round: "worker",
			connectionId: connection.id,
			model: modelId,
			ran: false,
			reason: deployment.reason,
		});
		return;
	}
	if (signal.aborted || input.isBusy() || JSON.stringify(input.providers.getConnection(connection.id)) !== identity)
		return;
	if ((endpointCapacityUsage()[deployment.endpoint] ?? 0) > 0) return;
	const model = runtime.synthesizeModel(
		connection,
		modelId,
		input.providers.knowledgeBase?.lookup(modelId, runtime.id) ?? null,
	);
	const release = registerForegroundStream(deployment.endpoint);
	const telemetry = input.callJournal?.(
		connection.id,
		runtime.id,
		resolveEffectivePricing(connection, runtime, modelId).pricedBy,
	);
	let result: PrewarmRoundResult;
	try {
		result = await (input.warm ?? runPrewarmRound)({
			...(telemetry ? { telemetry } : {}),
			model,
			state: { systemPrompt: "", messages: [], tools: [], thinkingLevel: "off" },
			...(auth.apiKey === undefined ? {} : { apiKey: auth.apiKey }),
			signal,
			maxInputTokens: Math.min(256, connection.cache.warm.maxInputTokens ?? 256),
			canSend: () =>
				!signal.aborted && !input.isBusy() && JSON.stringify(input.providers.getConnection(connection.id)) === identity,
		});
	} finally {
		release();
	}
	telemetryHub().emit("prewarm.settled", {
		round: "worker",
		connectionId: connection.id,
		model: modelId,
		ttftMs: result.timing.ttftMs,
		apiMs: result.timing.apiMs,
		aborted: result.aborted,
		failed: Boolean(result.errorMessage),
	});
}

/** Post-paint, bounded work. No model requests unless the connection explicitly opts in. */
export async function prepareWorkerConnections(input: StartupPreparation): Promise<void> {
	const { settings, providers, signal, isBusy } = input;
	if (signal.aborted || isBusy()) return;
	publishPancodeCompileCache();
	const routes = [
		settings.fleet.default,
		...WORKER_SLOTS.flatMap((slot) => presetRoute(settings, slot) ?? []),
		...Object.values(settings.fleet.rosters).flatMap((roster) => roster.members),
	];
	const mainConnection = settings.chat.connection ? providers.getConnection(settings.chat.connection) : null;
	const mainEndpoints = new Set([
		mainConnection ? canonicalEndpointKey(mainConnection) : null,
		canonicalEndpointUrl(mainConnection?.cache?.deployment?.controlUrl),
	]);
	const endpoints = new Set<string>();
	let remaining = 4;
	for (const route of routes) {
		if (signal.aborted || isBusy()) return;
		if (!route.connection || route.connection === settings.chat.connection) continue;
		const status = providers.list().find((entry) => entry.connection.id === route.connection);
		if (!status?.available || !status.runtime || status.runtime.kind !== "http") continue;
		if (
			status.runtime.tier !== "local-native" &&
			!(
				status.runtime.id === "litellm" &&
				status.connection.cache?.deployment?.backend === "lmstudio" &&
				status.connection.cache.warm?.startup === true
			)
		)
			continue;
		const endpoint =
			canonicalEndpointUrl(status.connection.cache?.deployment?.controlUrl) ?? canonicalEndpointKey(status.connection);
		if (!endpoint || mainEndpoints.has(endpoint) || endpoints.has(endpoint)) continue;
		endpoints.add(endpoint);
		if (remaining-- <= 0) break;
		try {
			if (status.health.lastCheckAt === null) {
				await providers.probeConnection(route.connection, {
					reasoning: false,
					tools: false,
					signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
				});
			}
			if (signal.aborted || isBusy()) return;
			const model = route.model ?? status.connection.defaultModel;
			if (model) await warmWorkerConnection(input, status, model);
		} catch {
			// Foreground admission retries normally. An optional warm is never a notice.
		}
	}
}
