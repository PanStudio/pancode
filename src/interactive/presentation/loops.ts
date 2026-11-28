// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The presentation's loops stage: this session's live scheduled jobs, in the order the footer lists them. */

import type { JobRecord } from "../../core/job-types.js";
import { jobIsComplete } from "../../domains/scheduling/job-model.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationLoops(
	scope: Pick<PresentationScope, "deps" | "requestRender" | "sessionId" | "loopSnapshot" | "bumpFacts">,
) {
	const { deps, requestRender, sessionId } = scope;
	let loopSessionId = sessionId();
	const loopJobs = new Map<string, JobRecord>();
	const updateLoopSnapshot = (): void => {
		scope.loopSnapshot = [...loopJobs.values()].sort((left, right) => {
			const priority = (job: JobRecord): number =>
				job.cancelRequested || job.active !== null || job.delivery?.state === "running"
					? 0
					: job.state === "paused"
						? 2
						: 1;
			return priority(left) - priority(right) || (left.nextDueAt ?? Infinity) - (right.nextDueAt ?? Infinity);
		});
	};
	const resetLoopJobs = (): void => {
		loopSessionId = sessionId();
		loopJobs.clear();
		for (const job of deps.jobs?.list() ?? []) {
			if (job.owner.sessionId === loopSessionId && !jobIsComplete(job)) loopJobs.set(job.id, job);
		}
		updateLoopSnapshot();
	};
	resetLoopJobs();
	const unsubscribeLoops = deps.jobs?.subscribe((job) => {
		if (loopSessionId !== sessionId()) resetLoopJobs();
		if (job.owner.sessionId !== loopSessionId) return;
		if (jobIsComplete(job)) loopJobs.delete(job.id);
		else loopJobs.set(job.id, job);
		updateLoopSnapshot();
		scope.bumpFacts?.();
		requestRender();
	});
	return {
		resetLoopJobs,
		unsubscribeLoops,
	};
}
