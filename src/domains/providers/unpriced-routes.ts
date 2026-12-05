// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { presetRoute, WORKER_SLOTS } from "../../core/presets.js";
import { resolveEffectivePricing } from "./catalog.js";
import type { ProvidersContract } from "./contract.js";
import { resolveModelReference } from "./resolver.js";
import type { ConnectionDescriptor } from "./types/connection-descriptor.js";

export function resolveConnection(
	providers: ProvidersContract,
	connectionId: string | null | undefined,
): ConnectionDescriptor | null {
	if (!connectionId) return null;
	return providers.getConnection(connectionId);
}

/**
 * The routes a `pancode run --max-cost-usd` run can reach whose cost is
 * unknown: the chat route, the compaction route, the default worker route,
 * every worker slot of the active preset (recipe slots and coordinator
 * slot picks resolve to one), every roster member, and each configured
 * connection at its default model, which a coordinator pin naming only a connection
 * takes. Paid-request admission checks only known or estimated pricing, so
 * the cap cannot bound these; LiteLLM stays unknown until its connection declares
 * `pricing`. A model a coordinator names one-off is not known at boot.
 *
 * `reach` narrows the set to what `run --require-priced` checks before a main run (SPEC 6.9): `main` is the chat
 * and compaction routes of a `--no-delegate` run, `delegating` adds the fleet default, preset worker slots and roster members.
 * Dispatch admission rechecks the route each worker actually resolves.
 */
export function unpricedRunRoutes(
	settings: Readonly<PancodeSettings>,
	providers: ProvidersContract | undefined,
	reach: "all" | "delegating" | "main" = "all",
): string[] {
	if (!providers) return [];
	const routes: Array<{ connection: string | null | undefined; model?: string | null | undefined }> = [settings.chat];
	if (reach !== "main") {
		routes.push(
			settings.fleet.default,
			...WORKER_SLOTS.flatMap((slot) => presetRoute(settings, slot) ?? []),
			...Object.values(settings.fleet.rosters).flatMap((roster) => roster.members),
		);
	}
	if (reach === "all") routes.push(...settings.connections.map((connection) => ({ connection: connection.id })));
	const compaction = settings.context.compaction.model;
	if (compaction) {
		try {
			const selected = resolveModelReference(compaction, providers, { use: "chat" });
			if (selected.ref && !selected.warning)
				routes.push({ connection: selected.ref.connection, model: selected.ref.model });
		} catch {
			// An invalid compaction pattern fails compaction itself with its own message.
		}
	}
	const unpriced = new Set<string>();
	for (const route of routes) {
		const connection = resolveConnection(providers, route.connection);
		const runtime = connection ? providers.getRuntime(connection.runtime) : null;
		const model = route.model ?? connection?.defaultModel;
		if (!connection || !runtime || !model) continue;
		if (resolveEffectivePricing(connection, runtime, model).pricedBy === "none")
			unpriced.add(`${connection.id}/${model}`);
	}
	return [...unpriced];
}
