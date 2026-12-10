// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import { readSettings } from "../core/config.js";
import { mainRoute, type SetRouteOptions } from "../core/route-layers.js";
import { formatRouteTarget, type RouteTarget } from "../core/routes.js";
import {
	type ConnectionStatus,
	EMPTY_CAPABILITIES,
	isOrchestratorEligibleRuntime,
	planRoutes,
	type RouteProposal,
	resolveMeteredProposals,
} from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import type { Answers, Wizard } from "./configure-onboarding-state.js";

function onboardingStatusFor(
	answers: Answers,
	descriptor: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
): ConnectionStatus | null {
	const models = answers.inventory?.models ?? answers.probe?.models;
	if (!models || models.length === 0) return null;
	const source =
		answers.inventory?.source === "probe" || answers.probe?.ok
			? "probe"
			: answers.inventory?.source === "cache"
				? "cache"
				: "runtime";
	return {
		connection: descriptor,
		runtime,
		available: true,
		reason: "onboarding",
		health: { status: "healthy", lastCheckAt: new Date().toISOString(), lastError: null, latencyMs: null },
		capabilities: { ...EMPTY_CAPABILITIES, ...runtime.defaultCapabilities, ...(descriptor.capabilities ?? {}) },
		probeCapabilities: answers.probe?.discoveredCapabilities ?? null,
		probeModelCapabilities: answers.probe?.modelCapabilities ?? null,
		...(answers.probe?.modelEndpoints ? { discoveredModelEndpoints: answers.probe.modelEndpoints } : {}),
		discoveredModels: models,
		discoveredModelsSource: source,
		discoveredModelStates: answers.probe?.modelStates ?? null,
	};
}

function formatPlanLines(
	main: RouteTarget | null,
	routes: Readonly<Record<string, { to: ReadonlyArray<RouteTarget | "main"> }>>,
	reasons: Readonly<Record<string, string>>,
	unrouted: ReadonlyArray<{ readonly role: string; readonly reason: string }>,
): string[] {
	const lines: string[] = [];
	if (main !== null) lines.push(`  main -> ${formatRouteTarget(main)} (saved)`);
	for (const [role, entry] of Object.entries(routes)) {
		const first = entry.to[0];
		if (!first) continue;
		const targetText = first === "main" ? "main" : formatRouteTarget(first);
		const reason = reasons[role];
		lines.push(`  ${role} -> ${targetText}${reason ? ` (${reason})` : ""}`);
	}
	for (const item of unrouted) {
		if (item.role === "main" && main !== null) continue;
		lines.push(`  ${item.role}: unrouted (${item.reason})`);
	}
	return lines;
}

/**
 * Show the computed default route plan (`planRoutes()`) for any newly added connection (local AI, API key or
 * subscription). Onboarding writes only `routes.main`; computed defaults stay computed unless the operator pins them.
 * Metered cross-provider proposals are asked once per `(role, target)`: yes writes to user `routes` through `setRoute`,
 * no is recorded in the state root so it is not asked again.
 */
export async function offerRoleMapAssignment(
	wizard: Wizard,
	answers: Answers,
	descriptor: ConnectionDescriptor,
	runtime: RuntimeDescriptor,
	options: { setRouteOptions?: SetRouteOptions; stateDir?: string } = {},
): Promise<void> {
	const settings = readSettings();
	const registry = getRuntimeRegistry();
	const chatEligible = isOrchestratorEligibleRuntime(runtime);
	const main: RouteTarget | null =
		answers.mode === "first" && chatEligible
			? {
					connection: descriptor.id,
					model: answers.model ?? descriptor.defaultModel ?? null,
					thinkingLevel: answers.thinking ?? null,
				}
			: (mainRoute(settings) ??
				(chatEligible
					? {
							connection: descriptor.id,
							model: answers.model ?? descriptor.defaultModel ?? null,
							thinkingLevel: null,
						}
					: null));

	const liveStatus = onboardingStatusFor(answers, descriptor, runtime);
	const plan = planRoutes({
		settings,
		main,
		...(liveStatus !== null ? { statuses: [liveStatus] } : {}),
		runtimeFor: (id) => registry.get(id),
		...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
	});

	const lines = formatPlanLines(plan.main, plan.table.routes, plan.reasons, plan.unrouted);
	if (lines.length > 0) {
		wizard.presenter.note(
			[
				"Computed default routes (not written; defaults stay computed unless pinned via `/routes` or `pancode routes set`):",
				...lines,
			].join("\n"),
		);
	}

	if (plan.pendingProposals.length === 0) return;

	const confirmProposal = async (proposal: RouteProposal): Promise<boolean> => {
		const targetText = formatRouteTarget(proposal.target);
		const decision = await wizard.select<"yes" | "no">({
			heading: [
				"",
				chalk.bold(`Metered route suggestion for ${proposal.role}`),
				`  ${proposal.role} -> ${targetText}`,
				`  ${proposal.reason}`,
				"  Metered providers are never enabled automatically. Saying no remembers your choice.",
			],
			choices: [
				{ value: "yes", label: `Pin ${proposal.role} to ${targetText}`, hint: "writes user routes" },
				{ value: "no", label: "No, keep computed default", hint: "do not ask again for this pair" },
			],
			initialIndex: 1,
			railPrefix: wizard.rail,
			backLabel: "skip",
			clearOnExit: true,
			input: wizard.input,
			output: wizard.output,
		});
		return decision.kind === "selected" && decision.value === "yes";
	};

	try {
		const outcome = await resolveMeteredProposals(plan.pendingProposals, {
			attended: true,
			confirm: confirmProposal,
			...(options.setRouteOptions !== undefined ? { setRouteOptions: options.setRouteOptions } : {}),
			...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
		});
		if (outcome.applied.length > 0) {
			const summary = outcome.applied.map((item) => `${item.role}=${formatRouteTarget(item.target)}`).join(", ");
			wizard.presenter.completedStep(`pinned metered route suggestions (${summary})`);
			wizard.answer("Routes", summary);
		}
	} catch (error) {
		wizard.presenter.warn(
			`Could not save metered route suggestion: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}
