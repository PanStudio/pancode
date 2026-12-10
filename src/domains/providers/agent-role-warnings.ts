// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { agentsRoute, mainRoute } from "../../core/route-layers.js";
import { AGENT_ROLE_TOOLS_REQUIRED_REASON, supportsAgentRoleTools } from "./capabilities.js";
import type { ProvidersContract } from "./contract.js";
import { probeCapabilitiesForModel, resolveModelCapabilities } from "./model-capabilities.js";

/**
 * Warn about a configured agent-role model the provider reports cannot call
 * tools. Selection already refuses these, so reaching here means the config
 * was hand-edited or the model's report changed since; a run would otherwise fail later at
 * dispatch admission with a message that names a missing tool rather than the
 * model that cannot use any.
 */
export function agentRoleToolWarnings(providers: ProvidersContract, settings: Readonly<PancodeSettings>): string[] {
	const main = mainRoute(settings);
	const agents = agentsRoute(settings).target;
	const roles: ReadonlyArray<{ label: string; connection: string | null; model: string | null }> = [
		{ label: "orchestrator", connection: main?.connection ?? null, model: main?.model ?? null },
		{ label: "workers.default", connection: agents?.connection ?? null, model: agents?.model ?? null },
	];
	const warnings: string[] = [];
	for (const role of roles) {
		const connectionId = role.connection?.trim();
		const wireModelId = role.model?.trim();
		if (!connectionId || !wireModelId) continue;
		try {
			const status = providers.list().find((entry) => entry.connection.id === connectionId);
			if (!status) continue;
			const capabilities = resolveModelCapabilities(status, wireModelId, providers.knowledgeBase);
			if (supportsAgentRoleTools(capabilities)) continue;
			// A connection that was never probed has reported nothing about this model:
			// the flag is only the runtime's conservative floor. Dispatch admission
			// probes the route itself before it refuses a worker.
			const declared =
				status.connection.capabilities?.tools ??
				providers.knowledgeBase?.lookup(wireModelId, status.runtime?.id ?? status.connection.runtime)?.entry.capabilities
					?.tools;
			if (
				declared === undefined &&
				status.health.lastCheckAt === null &&
				probeCapabilitiesForModel(status, wireModelId) === null
			)
				continue;
			warnings.push(
				`${role.label} model '${wireModelId}' on connection '${connectionId}' ${AGENT_ROLE_TOOLS_REQUIRED_REASON}. ` +
					`Pick another model, or state the correction in a model-catalog.d entry if the provider's flag is wrong.`,
			);
		} catch {
			// An unresolvable capability is not evidence of a missing one.
		}
	}
	return warnings;
}
