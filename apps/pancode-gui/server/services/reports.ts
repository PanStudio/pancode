// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { UsageReport } from "../../contracts/reports.js";
import { USAGE_WINDOW_DAYS, UsagePerformance } from "../../contracts/reports.js";
import { TelemetryCache, TelemetryCost, TelemetrySession } from "../../contracts/telemetry.js";
import type { CliRunner } from "./cli-runner.js";
import { AppProblem } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

const closed = { additionalProperties: false };
const shown = Type.Omit(TelemetrySession.properties.own.properties.tokens.properties.input, ["ref"]);
/** The usage command emits one read-model DTO; the GUI arranges its facts without rewording them (#434). */
const UsageDto = Type.Object(
	{
		sessions: shown,
		runs: shown,
		stepPipelines: Type.Object({ settled: shown, incomplete: shown }, closed),
		decisions: Type.Object(
			{ total: shown, blocked: shown, tools: Type.Array(Type.Object({ tool: Type.String(), count: shown }, closed)) },
			closed,
		),
		approvals: Type.Object({ requested: shown, granted: shown, denied: shown, expired: shown, rate: shown }, closed),
		safetyJudge: Type.Object(
			{ reviewed: shown, allowed: shown, blocked: shown, escalated: shown, noVerdict: shown },
			closed,
		),
		tokens: TelemetrySession.properties.own.properties.tokens,
		cost: Type.Array(TelemetryCost),
		cache: Type.Array(TelemetryCache),
		performance: Type.Optional(UsagePerformance),
	},
	closed,
);

export class ReportsService {
	constructor(
		private readonly runner: CliRunner,
		private readonly workspaces: WorkspaceService,
	) {}
	/** `null` reports across every project, as `pancode usage report` does without `--repo`. */
	async usage(workspaceId: string | null): Promise<UsageReport> {
		const now = Date.now();
		const report =
			workspaceId === null
				? await this.runner.run({ kind: "usage.report", installation: true }, await this.workspaces.installationPath())
				: await this.runner.run({ kind: "usage.report" }, (await this.workspaces.get(workspaceId)).path);
		if (!Value.Check(UsageDto, report)) throw new AppProblem("unavailable", "Usage returned an invalid report DTO.");
		// Every group-by folds the same window, so each cost report carries the same economy; the role cut's is the one.
		const economy = (report.cost.find((cost) => cost.groupBy === "role") ?? report.cost[0])?.economy;
		return {
			schema: "experimental",
			workspaceId,
			windowDays: USAGE_WINDOW_DAYS,
			from: new Date(now - USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000).toISOString(),
			to: new Date(now).toISOString(),
			facts: [
				{ name: "sessions", values: report.sessions },
				{ name: "dispatch-runs", values: report.runs },
				{ name: "step-pipelines", values: report.stepPipelines },
				{ name: "tool-decisions", values: report.decisions },
				{ name: "permission-decisions", values: report.approvals },
				{ name: "safety-judge", values: report.safetyJudge },
				{ name: "telemetry-tokens", values: { tokens: report.tokens } },
				...report.cost.map((cost) => ({ name: "telemetry-cost", values: { groupBy: cost.groupBy, report: cost } })),
				...report.cache.map((cache) => ({
					name: "telemetry-cache",
					values: { sessionId: cache.sessionId, report: cache },
				})),
			],
			...(report.performance ? { performance: report.performance } : {}),
			...(economy ? { economy } : {}),
		};
	}
}
