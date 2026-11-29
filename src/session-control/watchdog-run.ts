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
import { DISPATCH_INTENT_PATH_LIST_CAP, type DispatchIntent, declaredScopeIntent } from "../domains/dispatch/intent.js";
import { WATCHDOG_TASK, type WatchdogTrigger, watchdogBriefing } from "../domains/middleware/index.js";
import { watchdogBlockersNotice } from "./watchdog-notice.js";

/** The builtin recipe the watchdog reviews with. */
const WATCHDOG_AGENT_ID = "verifier";

interface WatchdogRunDeps {
	dispatch: DispatchContract;
	bus?: TelemetryHub;
	getAgentRoleFacts?: AgentRoleFactsResolver;
	/** `safety.review.connection` when the operator set one; the session's active connection otherwise. */
	connection?: string | undefined;
	/** One transcript line for the operator. Absent means the finding has nowhere to go and the run is skipped. */
	emitNotice?: (text: string) => void;
}

/**
 * The review's scope, declared: the workspace paths the turn changed. A request
 * with no intent infers its scope from the briefing and refuses an absolute
 * token there, and the briefing is data (a diff line can quote "/etc/hosts").
 * A path the grammar refuses (outside the workspace, a glob character) is left
 * out; these paths only select project rules for a read-only run, never authority.
 */
function watchdogScopeIntent(paths: ReadonlyArray<string>): DispatchIntent {
	const relevantPaths = paths
		.filter((path) => declaredScopeIntent({ relevantPaths: [path] }).ok)
		.slice(0, DISPATCH_INTENT_PATH_LIST_CAP);
	const declared = declaredScopeIntent({ relevantPaths });
	if (!declared.ok) throw new Error(`watchdog scope: ${declared.message}`);
	return declared.intent;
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
		intent: watchdogScopeIntent(trigger.paths),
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
