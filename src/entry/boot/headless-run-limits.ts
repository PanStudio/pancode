// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { PancodeSettings } from "../../core/config.js";
import { formatLimit } from "../../core/format-time.js";
import { runStopLine } from "../../core/run-stop-line.js";
import { pricesCalls } from "../../core/telemetry/pricing.js";
import { renderUsdLimit } from "../../core/telemetry/render.js";
import type { ResolvedRuntimeConnection } from "../../domains/providers/index.js";
import { type RunCostCap, routeCarriesSpendCeiling } from "../../domains/scheduling/budget.js";
import { resolveMeteredRouteFacts } from "../../domains/scheduling/index.js";
import type { BootOptions } from "../boot-options.js";

const counted = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;

/**
 * The limits line of a headless main run, from the values that stop it: the armed `--timeout`, the run caps its turns
 * carry and the ceiling `--max-cost-usd` admits paid requests under. Admission gates no request of an unpriced, free,
 * local or subscription route, so there the line leaves the cost out. `--max-context-tokens` is the context window the
 * prompt's Runtime section already names.
 */
export function headlessRunLimits(
	headless: NonNullable<BootOptions["headless"]>,
	settings: Readonly<PancodeSettings>,
	cap: RunCostCap | null,
	route: ResolvedRuntimeConnection,
): string {
	const { maxRequests, maxToolCalls } = headless.constraints?.runCaps ?? {};
	const costBinds =
		cap !== null &&
		(pricesCalls(route.pricedBy) || route.runtime.reportsCallCost === true) &&
		routeCarriesSpendCeiling(resolveMeteredRouteFacts(settings, route).budgetRoute);
	return runStopLine([
		...(headless.deadline === undefined
			? []
			: [`${formatLimit(headless.deadline.seconds * 1000)} of wall-clock time from its start`]),
		...(maxRequests === undefined ? [] : [counted(maxRequests, "model request")]),
		...(maxToolCalls === undefined ? [] : [counted(maxToolCalls, "tool call")]),
		...(costBinds ? [`${renderUsdLimit(settings.safety.limits.sessionCostUsd - cap.startUsd)} of spend`] : []),
	]);
}
