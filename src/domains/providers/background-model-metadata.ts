// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { markColdRouteFailure } from "../../core/call-failure.js";
import { PROVIDER_PROBE_TIMEOUT_MS, type ProvidersContract } from "./contract.js";
import { modelResidencyForStatus } from "./model-discovery.js";

/** Cold gateway roles need their own declared model controls before synthesis.
 * Read metadata only; an unknown/mixed successful probe remains authoritative.
 * A held absent or loading residency is re-read, so a model the operator just loaded is seen; a resident or unknown
 * one costs no request. Memory supplies its existing deadline/generation signal, including auth.
 */
export async function prepareBackgroundModelMetadata(
	providers: ProvidersContract,
	connectionId: string,
	modelId: string,
	signal?: AbortSignal,
): Promise<void> {
	signal?.throwIfAborted();
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	if (status?.connection.runtime === "litellm") {
		const residency = modelResidencyForStatus(status, modelId);
		const stale = residency === "absent" || residency === "loading";
		if (status.health.lastCheckAt === null || stale) {
			await providers.probeConnection(connectionId, {
				reasoning: false,
				...(stale ? { fresh: true } : {}),
				...(signal ? { signal } : {}),
			});
		}
	}
	signal?.throwIfAborted();
}

const reprobing = new Set<string>();

/**
 * Refuse a model the connection's last probe saw absent or loading, with an error `isColdRouteFailure` reads. The
 * refusal re-reads the connection once in the background (passive, no generation), so the next call sees a model the
 * operator has since loaded.
 */
export function refuseColdModel(
	providers: Pick<ProvidersContract, "list" | "probeConnection">,
	connectionId: string,
	modelId: string,
): void {
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	const residency = modelResidencyForStatus(status, modelId);
	if (residency !== "absent" && residency !== "loading") return;
	if (!reprobing.has(connectionId)) {
		reprobing.add(connectionId);
		void providers
			.probeConnection(connectionId, { reasoning: false, fresh: true })
			.catch(() => null)
			.finally(() => reprobing.delete(connectionId));
	}
	throw markColdRouteFailure(new Error(`model ${modelId} is ${residency}`));
}

/**
 * A runtime whose listing carries per-model capabilities (Copilot) has none to
 * resolve against until it lists, so a worker resolved from a cold or stale
 * listing cache would run with no reasoning and no budgets. List it once,
 * bounded by the probe timeout; on failure resolution keeps today's fallback.
 */
export async function prepareListedModelCapabilities(
	providers: ProvidersContract,
	connectionId: string,
	timeoutMs: number = PROVIDER_PROBE_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<void> {
	const status = providers.list().find((entry) => entry.connection.id === connectionId);
	if (!status || providers.getRuntime(status.connection.runtime)?.listsModelCapabilities !== true) return;
	if (Object.keys(status.probeModelCapabilities ?? {}).length > 0) return;
	if (signal?.aborted) return;
	const controller = new AbortController();
	const cancel = (): void => controller.abort(signal?.reason);
	signal?.addEventListener("abort", cancel, { once: true });
	const timer = setTimeout(() => controller.abort(new Error(`model listing exceeded ${timeoutMs}ms`)), timeoutMs);
	// A timeout or the caller's cancellation ends the wait even if the listing never answers.
	const stopped = new Promise<void>((resolve) =>
		controller.signal.addEventListener("abort", () => resolve(), { once: true }),
	);
	try {
		await Promise.race([
			providers.probeConnection(connectionId, { reasoning: false, signal: controller.signal }).catch(() => null),
			stopped,
		]);
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
	}
}
