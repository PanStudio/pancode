// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import chalk from "chalk";
import { readSettings } from "../core/config.js";
import { mainRoute, routeOf, type SetRouteOptions } from "../core/route-layers.js";
import { formatRouteTarget, type RouteTarget } from "../core/routes.js";
import {
	isOrchestratorEligibleRuntime,
	planRoutes,
	type RoutePlan,
	type RouteProposal,
	type RouteStatusSnapshot,
	resolveMeteredProposals,
} from "../domains/providers/index.js";
import { getRuntimeRegistry } from "../domains/providers/registry.js";
import type { ConnectionDescriptor } from "../domains/providers/types/connection-descriptor.js";
import type { RuntimeDescriptor } from "../domains/providers/types/runtime-descriptor.js";
import type { Answers, Wizard } from "./configure-onboarding-state.js";
import { askSetup } from "./discover-machine.js";

function onboardingModelsSource(answers: Answers): RouteStatusSnapshot["discoveredModelsSource"] {
	const source = answers.inventory?.source;
	if (source !== undefined) {
		switch (source) {
			case "probe":
				return "probe";
			case "cache":
				return "cache";
			case "catalog":
				return "runtime";
			case "existing":
			case "none":
				return "none";
		}
	}
	return answers.probe?.modelsSource;
}

function onboardingStatusFor(answers: Answers, descriptor: ConnectionDescriptor): RouteStatusSnapshot | null {
	const models = answers.inventory?.models ?? answers.probe?.models;
	const discoveredModelsSource = onboardingModelsSource(answers);
	const confirmedListing = discoveredModelsSource === "probe" || discoveredModelsSource === "cache";
	if (!models || (models.length === 0 && !confirmedListing)) return null;
	return {
		connection: descriptor,
		available: true,
		health: { status: "healthy" },
		probeModelCapabilities: answers.probe?.modelCapabilities ?? null,
		...(answers.probe?.modelEndpoints ? { discoveredModelEndpoints: answers.probe.modelEndpoints } : {}),
		discoveredModels: models,
		...(discoveredModelsSource !== undefined ? { discoveredModelsSource } : {}),
		discoveredModelStates: answers.probe?.modelStates ?? null,
	};
}

function formatPlanLines({ main, table, reasons, unrouted }: RoutePlan): string[] {
	const lines: string[] = [];
	if (main !== null) lines.push(`  main -> ${formatRouteTarget(main)} (saved)`);
	for (const [role, entry] of Object.entries(table.routes)) {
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
	const target: RouteTarget | null = chatEligible
		? {
				connection: descriptor.id,
				model: answers.model ?? descriptor.defaultModel ?? null,
				thinkingLevel: answers.mode === "first" ? (answers.thinking ?? null) : null,
			}
		: null;
	// A main the operator turned off stays off after an add (#53), so the plan must not show the new target as main.
	const main =
		answers.mode === "first" && target
			? target
			: routeOf(settings, "main").status === "off"
				? null
				: (mainRoute(settings) ?? target);

	const liveStatus = onboardingStatusFor(answers, descriptor);
	const plan = planRoutes({
		settings,
		main,
		...(liveStatus !== null ? { statuses: [liveStatus] } : {}),
		runtimeFor: (id) => registry.get(id),
		...(options.stateDir !== undefined ? { stateDir: options.stateDir } : {}),
	});

	const sameModel = (to: RouteTarget | "main") =>
		to === "main" || (to.connection === main?.connection && (!to.model || to.model === main.model));
	if (
		answers.mode === "first" &&
		main?.model &&
		!plan.pendingProposals.length &&
		Object.values(plan.table.routes).every((route) => route.to.every(sameModel))
	) {
		wizard.presenter.note(`PanCode will use ${main.model} for everything. Change this later with /model.`);
	} else {
		const lines = formatPlanLines(plan);
		// One note per route: a single note reflows its lines into one paragraph (#53).
		if (lines.length) wizard.presenter.note("Computed default routes (not written unless you pin them):");
		for (const line of lines) wizard.presenter.note(line);
	}

	if (plan.pendingProposals.length === 0) return;

	const confirmProposal = async (proposal: RouteProposal): Promise<boolean> => {
		const targetText = formatRouteTarget(proposal.target);
		const decision = await askSetup(
			wizard,
			[
				"",
				chalk.bold(`Route suggestion for ${proposal.role}`),
				`  ${proposal.role} -> ${targetText}`,
				`  ${proposal.reason}`,
				"  PanCode never pins a metered provider, or background memory on another Hosted provider, on its own.",
				"  Saying no remembers your choice.",
			],
			[
				{ value: true, label: `Pin ${proposal.role} to ${targetText}`, hint: "writes user routes" },
				{ value: false, label: "No, keep computed default", hint: "do not ask again for this pair" },
			],
			1,
		);
		return decision.kind === "selected" && decision.value;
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
			wizard.presenter.completedStep(`pinned route suggestions (${summary})`);
			wizard.answer("Routes", summary);
		}
	} catch (error) {
		wizard.presenter.warn(`Could not save route suggestion: ${error instanceof Error ? error.message : String(error)}`);
	}
}
