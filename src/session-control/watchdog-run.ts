// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * The watchdog's run: one read-only verifier dispatch, one transcript notice.
 *
 * The middleware registration decides when to fire and what the turn changed;
 * this decides nothing. It dispatches through the ordinary path so admission,
 * the receipt, and the Fleet Runs island treat a watchdog run exactly as they
 * treat any other, reads the failed checks out of the `verifier-report`
 * contract, and hands the operator one line. A passing report produces nothing
 * at all.
 */

import type { TelemetryHub } from "../core/telemetry/hub.js";
import { parseVerifierResult } from "../domains/agents/index.js";
import type { DispatchContract, DispatchRequest } from "../domains/dispatch/contract.js";
import { type AgentRoleFactsResolver, requestRunRole } from "../domains/dispatch/execution-role.js";
import { WATCHDOG_TASK, type WatchdogTrigger, watchdogBriefing } from "../domains/middleware/index.js";
import { watchdogBlockersNotice } from "./watchdog-notice.js";

/** The builtin recipe the watchdog reviews with. */
const WATCHDOG_AGENT_ID = "verifier";

interface WatchdogRunDeps {
	dispatch: DispatchContract;
	bus?: TelemetryHub;
	getAgentRoleFacts?: AgentRoleFactsResolver;
	/** `watchdog.target` when the operator set one; the session's active target otherwise. */
	connection?: string | undefined;
	/** One transcript line for the operator. Absent means the finding has nowhere to go and the run is skipped. */
	emitNotice?: (text: string) => void;
}

/** The one line an operator gets when dispatch refuses the review, so an enabled watchdog never goes quiet unseen. */
export function watchdogRefusedNotice(error: unknown): string {
	const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]?.trim() || "no reason given";
	return `[watchdog] This turn's review did not run: dispatch refused it (${reason}). Nothing was changed or queued.`;
}

/**
 * Dispatch one watchdog review and report what it found.
 *
 * Resolves when the run has settled, whatever the outcome. A watchdog that
 * failed is not a turn that failed: the review is advisory, so a run that
 * started and broke stays silent (its receipt is on the dispatch board). A
 * review dispatch refused leaves no receipt anywhere, so that one says so.
 */
export async function runWatchdogReview(trigger: WatchdogTrigger, deps: WatchdogRunDeps): Promise<void> {
	if (!deps.emitNotice) return;
	const request: DispatchRequest = {
		agentId: WATCHDOG_AGENT_ID,
		task: WATCHDOG_TASK,
		briefing: watchdogBriefing(trigger),
		executionRole: requestRunRole({ agentId: WATCHDOG_AGENT_ID, readOnly: true }, deps.getAgentRoleFacts),
		requestOrigin: "internal",
		// Narrowed below whatever the session holds. A reviewer that could write
		// would be a second builder nobody admitted.
		readOnly: true,
		...(deps.connection ? { connection: deps.connection } : {}),
	};
	const progressBus = deps.dispatch.ownsProgressBus?.(deps.bus) === true ? undefined : deps.bus;
	let handle: Awaited<ReturnType<DispatchContract["dispatch"]>>;
	try {
		handle = await deps.dispatch.dispatch(request);
	} catch (error) {
		deps.emitNotice(watchdogRefusedNotice(error));
		return;
	}
	try {
		for await (const event of handle.events) {
			const typed = event as { type?: string };
			if (!typed.type || typed.type === "heartbeat") continue;
			progressBus?.emit("run.progressed", { runId: handle.runId, agentId: WATCHDOG_AGENT_ID, event });
		}
		const receipt = await handle.finalPromise;
		const report = parseVerifierResult(receipt.output?.text ?? null);
		if (report === null) return;
		const notice = watchdogBlockersNotice(report.checks);
		if (notice === null) return;
		deps.emitNotice(notice.text);
	} catch {
		// A review that started and then broke says nothing; its receipt is in
		// the dispatch board like every other run.
	}
}
