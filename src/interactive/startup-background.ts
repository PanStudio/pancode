// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { publishPancodeCompileCache } from "../core/compile-cache.js";
import type { PancodeSettings } from "../core/config.js";
import { canonicalEndpointUrl } from "../core/endpoint-key.js";
import { agentsRoute, mainRoute, routeLayersOf } from "../core/route-layers.js";
import { parseRouteTable, SIDE_ROLES } from "../core/routes.js";
import { endpointCapacityUsage } from "../domains/dispatch/index.js";
import { observeCacheDeployment } from "../domains/providers/cache-deployment.js";
import { type EffectivePricing, resolveEffectivePricing } from "../domains/providers/catalog.js";
import type { ConnectionStatus, ProvidersContract } from "../domains/providers/contract.js";
import { canonicalEndpointKey, registerForegroundStream } from "../domains/providers/endpoint-capacity.js";
import { resolveMeteredRouteFacts } from "../domains/scheduling/index.js";
import type { CallJournalOptions } from "../domains/telemetry/call-scope.js";
import { runPrewarmRound } from "../engine/prewarm.js";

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
	const pricing = resolveEffectivePricing(connection, runtime, modelId);
	// Never warm a metered worker route at startup, even with operator consent (#90).
	const facts = resolveMeteredRouteFacts(input.settings, {
		connectionId: connection.id,
		runtimeId: runtime.id,
		wireModelId: modelId,
		connection,
		runtime,
		pricing,
	});
	if (facts.metered) return;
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
	const telemetry = input.callJournal?.(connection.id, runtime.id, pricing.pricedBy);
	try {
		await (input.warm ?? runPrewarmRound)({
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
}

/** Post-paint, bounded work. No model requests unless the connection explicitly opts in. */
export async function prepareWorkerConnections(input: StartupPreparation): Promise<void> {
	const { settings, providers, signal, isBusy } = input;
	if (signal.aborted || isBusy()) return;
	publishPancodeCompileCache();
	const routes: Array<{ connection: string | null | undefined; model?: string | null | undefined }> = [];
	const agents = agentsRoute(settings).target;
	if (agents) routes.push(agents);
	const sideIds = new Set(["main", "side", ...SIDE_ROLES.map((spec) => spec.id)]);
	for (const layer of routeLayersOf(settings)) {
		const tables = layer.set ? [layer.table, layer.set.table] : [layer.table];
		for (const table of tables) {
			for (const [key, entry] of Object.entries(table.routes)) {
				if (sideIds.has(key)) continue;
				for (const target of entry.to) {
					if (target !== "main") routes.push(target);
				}
			}
		}
	}
	for (const roster of Object.values(settings.fleet.rosters)) {
		for (const member of roster.members) {
			const entry = parseRouteTable({ seat: member.route }).table.routes.seat;
			for (const target of entry?.to ?? []) {
				if (target !== "main") routes.push(target);
			}
		}
	}
	const mainConnId = mainRoute(settings)?.connection ?? null;
	const mainConnection = mainConnId ? providers.getConnection(mainConnId) : null;
	const mainEndpoints = new Set([
		mainConnection ? canonicalEndpointKey(mainConnection) : null,
		canonicalEndpointUrl(mainConnection?.cache?.deployment?.controlUrl),
	]);
	const endpoints = new Set<string>();
	let remaining = 4;
	for (const route of routes) {
		if (signal.aborted || isBusy()) return;
		if (!route.connection || route.connection === mainConnId) continue;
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
