// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type {
	ResearchCampaignSummary,
	ResearchCampaigns,
	ResearchStartRequest,
} from "../../contracts/research.js";
import { ResearchCampaign, ResearchCliList, ResearchReport } from "../../contracts/research.js";
import { renderUsdLimit, renderUsdSpend } from "../pancode/http-shims.js";
import type { CliRunner } from "./cli-runner.js";
import { packProblem } from "./cli-runner.js";
import type { OperationRegistry } from "./operations.js";
import { fingerprint } from "./operations.js";
import type { ProgramResult } from "./owned-run.js";
import { checked, OwnedRun, parseStdoutJson } from "./owned-run.js";
import { AppProblem } from "./problem.js";
import type { WorkspaceService } from "./workspaces.js";

/** A campaign without a wall cap is still bounded here; past it the GUI stops the campaign like Ctrl-C would. */
const DEFAULT_CEILING_MINUTES = 12 * 60;
/** Past the wall cap the CLI still finishes the iteration it is grading, journals and removes worktrees. */
const SETTLE_MS = 5 * 60_000;
const LINE = /^pancode research: (r[0-9]{8}-[0-9]{6}-[0-9a-f]{4}): (.*)$/;

/** The list row the page needs, newest first; a campaign whose files cannot be read keeps its id and the reason. */
/** The view's money in the words `research status` prints, rendered by PanCode's canonical renderer. */
export function withDisplay<T extends ResearchCampaign | ResearchReport>(view: T): T {
	const { spend } = view;
	const known = renderUsdSpend(spend.usd, { estimated: spend.estimated, unpriced: spend.unknownRuns > 0 });
	const { maxCostUsd } = view.campaign.budget;
	return {
		...view,
		display: {
			spend:
				spend.unknownRuns > 0
					? `${known}; ${spend.unknownRuns} ${spend.unknownRuns === 1 ? "run" : "runs"} had unknown spend`
					: known,
			...(maxCostUsd !== undefined ? { cap: renderUsdLimit(maxCostUsd) } : {}),
			costs: view.iterations.map(({ cost }) =>
				cost === null
					? "not recorded"
					: cost.kind === "free" || cost.kind === "unknown"
						? cost.kind
						: renderUsdSpend(cost.usd, { estimated: cost.kind === "estimated", unpriced: false }),
			),
		},
	};
}

export function summarizeCampaigns(list: ResearchCliList): ResearchCampaigns {
	const campaigns: ResearchCampaignSummary[] = list.campaigns.map((entry) =>
		"error" in entry
			? { id: entry.id, error: entry.error }
			: {
					id: entry.id,
					createdAt: entry.campaign.createdAt,
					state: entry.state,
					objective: {
						check: entry.campaign.objective.check,
						metric: entry.campaign.objective.metric,
						direction: entry.campaign.objective.direction,
					},
					stop: entry.stop?.reason ?? null,
					iterations: entry.iterations.length,
					ratchets: entry.ratchets,
				},
	);
	return { campaigns: campaigns.reverse() };
}

/**
 * Reads go through the shared CLI runner. A campaign runs for minutes to hours, so `research start` is its own owned
 * child: started and stopped only through process policy, bounded by the campaign's wall cap, cancelled with its
 * operation (SIGTERM, which the CLI turns into a journaled `stopped` with worktrees removed), and stopped by `close()`
 * when the GUI shuts down.
 */
export class ResearchService {
	private readonly owned: OwnedRun;
	/** One campaign per workspace: concurrent benchmarks in one repository distort each other's measurements. */
	private active = new Map<string, { operationId: string; key: string }>();
	constructor(
		private readonly runner: CliRunner,
		private readonly workspaces: WorkspaceService,
		private readonly operations: OperationRegistry,
		env: NodeJS.ProcessEnv = process.env,
	) {
		this.owned = new OwnedRun(env);
	}
	async list(workspaceId: string, signal?: AbortSignal): Promise<ResearchCampaigns> {
		const workspace = await this.workspaces.get(workspaceId);
		const list = checked(
			ResearchCliList,
			await this.runner.run({ kind: "research.list" }, workspace.path, signal),
			"research list",
		);
		const running = this.active.get(workspaceId);
		return { ...summarizeCampaigns(list), ...(running ? { runningOperationId: running.operationId } : {}) };
	}
	async status(workspaceId: string, id: string, signal?: AbortSignal): Promise<ResearchCampaign> {
		const workspace = await this.workspaces.get(workspaceId);
		try {
			const view = await this.runner.run({ kind: "research.status", id }, workspace.path, signal);
			return withDisplay(checked(ResearchCampaign, view, "research campaign"));
		} catch (error) {
			throw missing(error, id);
		}
	}
	/** Regrades every measurement from its raw samples; a disagreement is a result, not a failure. */
	async report(workspaceId: string, id: string, signal?: AbortSignal): Promise<ResearchReport> {
		const workspace = await this.workspaces.get(workspaceId);
		try {
			const report = await this.runner.run({ kind: "research.report", id }, workspace.path, signal);
			return withDisplay(checked(ResearchReport, report, "research report"));
		} catch (error) {
			throw missing(error, id);
		}
	}
	async start(workspaceId: string, request: ResearchStartRequest, key: string): Promise<string> {
		const workspace = await this.workspaces.get(workspaceId);
		if (this.owned.closed) throw new AppProblem("unavailable", "PanCode is stopping; no new research campaign starts.");
		const running = this.active.get(workspaceId);
		// A replay of the running start's own key still resolves to its operation through the registry.
		if (running && running.key !== key)
			throw new AppProblem(
				"conflict",
				"A research campaign is already running in this workspace; stop it before starting another.",
			);
		let operationId = "";
		operationId = this.operations.create({
			kind: "research.start",
			scope: workspaceId,
			key,
			fingerprint: fingerprint({ workspaceId, request }),
			cancellable: true,
			run: (progress, signal) =>
				this.execute(workspace.path, request, progress, signal).finally(() => {
					if (this.active.get(workspaceId)?.operationId === operationId) this.active.delete(workspaceId);
				}),
		});
		// A replayed key can return a settled operation whose run never comes back to clear the entry.
		const { status } = this.operations.get(operationId);
		if (!running && (status === "queued" || status === "running")) this.active.set(workspaceId, { operationId, key });
		return operationId;
	}
	private execute(
		cwd: string,
		request: ResearchStartRequest,
		progress: (message: string) => void,
		signal: AbortSignal,
	): Promise<ProgramResult> {
		let campaignId: string | undefined;
		let lastError = "";
		return this.owned.execute({ kind: "research.start", request }, cwd, {
			signal,
			timeoutMs: (request.maxWallMinutes ?? DEFAULT_CEILING_MINUTES) * 60_000 + SETTLE_MS,
			messages: {
				abortedBeforeStart: "Research campaign was canceled before it started.",
				canceled: "Research campaign was canceled.",
				timedOut: "Research campaign exceeded its time limit.",
				outputExceeded: "Research output exceeded 8 MiB.",
				startFailed: "Research campaign could not start.",
			},
			onStart: () => progress(`PanCode is opening a campaign on ${request.check}/${request.metric}.`),
			onStderrLine: (line) => {
				const match = LINE.exec(line);
				if (match?.[1]) {
					campaignId ??= match[1];
					progress(line.slice(0, 2000));
				} else if (line.trim()) lastError = line.trim().slice(0, 500);
			},
			onFailure: (failure) =>
				campaignId ? new AppProblem("operation_failed", `${failure.message} (campaign ${campaignId})`) : failure,
			onClose: ({ code, termination, stdout }) => {
				const view = parseStdoutJson(ResearchCampaign, stdout);
				// A campaign that stopped noisy, on unenforceable spend or on an error exits 1 with its record.
				if (view && (code === 0 || code === 1)) {
					return {
						id: view.id,
						message: `Campaign ${view.id} stopped${view.stop ? ` (${view.stop.reason}: ${view.stop.detail})` : ""} with ${view.ratchets} ${view.ratchets === 1 ? "ratchet" : "ratchets"}.`,
					};
				}
				const pack = code === 2 ? packProblem("research", lastError) : null;
				if (pack) throw pack;
				throw new AppProblem(
					"operation_failed",
					`Research campaign exited with ${code === null ? `signal ${termination ?? "unknown"}` : `exit code ${code}`}${campaignId ? ` (campaign ${campaignId})` : ""}${lastError ? `: ${lastError}` : "."}`,
				);
			},
		});
	}
	/** Stops every live campaign child and waits for it to settle, so shutdown leaves no orphan run or worktree. */
	close() {
		return this.owned.close();
	}
}

/** The runner keeps no stderr, so the usual reason `research status|report` fails is named here. */
function missing(error: unknown, id: string): unknown {
	if (error instanceof AppProblem && /exit code 1\b|invalid UTF-8 or JSON/.test(error.message))
		return new AppProblem("not_found", `PanCode could not read research campaign ${id} in this workspace.`);
	return error;
}
