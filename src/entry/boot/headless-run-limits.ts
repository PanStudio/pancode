// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { resolveGuardrail } from "../../core/guardrails.js";
import { clockStop, counted, countStop, runStopLine } from "../../core/run-stop-line.js";
import { pricesCalls } from "../../core/telemetry/pricing.js";
import { renderUsdLimit } from "../../core/telemetry/render.js";
import { ToolNames } from "../../core/tool-names.js";
import { turnAllowsTool } from "../../core/turn-constraints.js";
import { routeCarriesSpendCeiling } from "../../domains/scheduling/budget.js";
import type { SchedulingContract } from "../../domains/scheduling/contract.js";
import { resolveMeteredRouteFacts } from "../../domains/scheduling/index.js";
import type { AutonomyLevel } from "../../lib/autonomy/autonomy.js";
import type { CreateChatLoopDeps } from "../../session-control/chat-loop.js";
import type { BootOptions } from "../boot-options.js";

/**
 * The limits line of a headless main run, from the values that stop it: the armed `--timeout`, the run caps its turns
 * carry, the ceiling paid requests are admitted under (`safety.limits.sessionCostUsd`, or what `--max-cost-usd` leaves
 * of it) and the tool budget of a turn. Admission gates no request of an unpriced, free, local or subscription route,
 * so there the line leaves the cost out. `--max-context-tokens` is the context window the prompt's Runtime section
 * already names.
 *
 * The tool budget asks for a report, so it is no stop. It is the lower tool limit unless `--max-tool-calls` is at or
 * under it, it only grows on a route that calls several tools at once (CLI-P26), a yolo turn rolls into a fresh one at
 * it (XR-6), and a prompt template's own is in the turn's scope text.
 */
export function headlessRunLimits(
	headless: NonNullable<BootOptions["headless"]>,
	getSettings: () => Readonly<PancodeSettings>,
	scheduling: SchedulingContract | undefined,
	getAutonomy: () => AutonomyLevel,
): NonNullable<CreateChatLoopDeps["runLimits"]> {
	const { maxRequests, maxToolCalls = Number.POSITIVE_INFINITY } = headless.constraints?.runCaps ?? {};
	return (route, turn) => {
		const settings = getSettings();
		const { sessionCostUsd } = settings.safety.limits;
		const cap = scheduling?.runCostCap?.() ?? null;
		const costBinds =
			sessionCostUsd > 0 &&
			(pricesCalls(route.pricedBy) || route.runtime.reportsCallCost === true) &&
			routeCarriesSpendCeiling(resolveMeteredRouteFacts(settings, route).budgetRoute);
		const turnCalls =
			getAutonomy() === "yolo" || turn?.budget?.toolCalls !== undefined
				? Number.POSITIVE_INFINITY
				: resolveGuardrail("turnToolCallBudget");
		const callLimit = Number.isFinite(maxToolCalls) && maxToolCalls <= turnCalls;
		const stops = runStopLine(
			[
				...(headless.deadline === undefined
					? []
					: [clockStop(headless.deadline.seconds * 1000, "of wall-clock time from its start")]),
				...(maxRequests === undefined ? [] : [countStop(maxRequests, "model request")]),
				...(callLimit ? [countStop(maxToolCalls, "tool call")] : []),
				...(costBinds
					? [
							{
								at:
									cap === null
										? `${renderUsdLimit(sessionCostUsd)} of spend in this session`
										: `${renderUsdLimit(sessionCostUsd - cap.startUsd)} of spend`,
							},
						]
					: []),
			],
			{ finish: turnAllowsTool(turn, ToolNames.Finish), callLimit },
		);
		if (turnCalls >= maxToolCalls) return stops;
		const budget = `Tool budget: after ${counted(turnCalls, "tool call")} in one turn, or later if you often make several at once, the host refuses more and asks for your report.`;
		return stops.length === 0 ? budget : `${stops} ${budget}`;
	};
}
