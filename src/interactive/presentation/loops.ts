// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The presentation's loops stage: this session's live scheduled jobs, in the order the footer lists them. */

import type { JobRecord } from "../../core/job-types.js";
import { jobIsComplete } from "../../domains/scheduling/job-model.js";
import { compareLoopPriority } from "../renderers/loop-rail.js";
import type { PresentationScope } from "./scope.js";

export function createPresentationLoops(
	scope: Pick<PresentationScope, "deps" | "requestRender" | "sessionId" | "loopSnapshot" | "bumpFacts">,
) {
	const { deps, requestRender, sessionId } = scope;
	let loopSessionId = sessionId();
	const loopJobs = new Map<string, JobRecord>();
	const updateLoopSnapshot = (): void => {
		// Failed first, then firing, waiting and paused; the bottom rail and the deck read the same order.
		const now = Date.now();
		scope.loopSnapshot = [...loopJobs.values()].sort((left, right) => compareLoopPriority(left, right, now));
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
