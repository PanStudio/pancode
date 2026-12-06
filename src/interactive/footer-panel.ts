// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { formatElapsed } from "../core/format-time.js";
import type { JobRecord } from "../core/job-types.js";
import { jobPollFailure } from "../core/job-types.js";
import type { Text } from "../engine/tui.js";
import { truncateToWidth, visibleWidth } from "../engine/tui.js";
import type { DispatchBoardStatus } from "./dispatch-row-model.js";
import { GLYPH, pancodeTheme } from "./theme/index.js";

/** Shared footer projection of live and failed worker states. */
export const ACTIVE_DISPATCH_STATUSES: ReadonlySet<DispatchBoardStatus> = new Set([
	"running",
	"enqueued",
	"cancelling",
	"retrying",
	"stale",
]);

export interface FooterPanel {
	view: Text;
	refresh(): void;
}

export function fitFooterText(text: string, width: number, ellipsis = ""): string {
	const safeWidth = Math.max(1, Math.floor(width));
	return visibleWidth(text) > safeWidth ? truncateToWidth(text, safeWidth, ellipsis, true) : text;
}

export function loopSegment(jobs: readonly JobRecord[], width: number, now: number): string | null {
	const job = jobs[0];
	if (!job) return null;
	const delivery = job.delivery?.state;
	const pollFailure = job.state === "active" ? jobPollFailure(job) : null;
	const running = job.active !== null || delivery === "running";
	const state =
		job.persistenceError !== null
			? "not saved"
			: job.cancelRequested
				? "cancel requested"
				: delivery === "running" || delivery === "pending"
					? `${job.delivery?.kind === "main_turn" ? "analysis" : "notice"} ${delivery === "running" ? "running" : "waiting"}`
					: job.state === "paused"
						? `paused${running ? ` ${GLYPH.sep} running` : ""}`
						: pollFailure !== null
							? "failing"
							: running
								? "running"
								: job.state === "terminal"
									? "settling"
									: "waiting";
	const theme = pancodeTheme();
	const tone =
		job.cancelRequested || job.state === "paused" || job.persistenceError !== null || pollFailure !== null
			? "warning"
			: "annotation";
	// State leads so a narrow rail keeps "paused" or "not saved". Ids and
	// pending reasons stay with `/loop status`; navigation stores its raw park
	// code as the reason.
	let text = `Loop ${state}`;
	const append = (detail: string): boolean => {
		if (visibleWidth(text) + 3 + visibleWidth(detail) > width) return false;
		text += ` ${GLYPH.sep} ${detail}`;
		return true;
	};
	const counter = job.spec.count === null ? `${job.settled} settled` : `${job.settled}/${job.spec.count}`;
	const dueAt = (state === "waiting" || state === "failing") && !running ? job.nextDueAt : null;
	if (dueAt !== null) {
		const filled = Math.min(6, Math.max(0, Math.floor((1 - (dueAt - now) / job.spec.intervalMs) * 6)));
		const meter =
			theme.fg("meterFill", GLYPH.meterFull.repeat(filled)) + theme.fg("meterFree", GLYPH.meterEmpty.repeat(6 - filled));
		if (!append(`${meter} ${GLYPH.sep} ${counter}`)) append(counter);
	} else append(counter);
	if (pollFailure !== null) {
		const last = `last poll ${pollFailure.exitCode === null ? "failed" : `exit ${pollFailure.exitCode}`}`;
		if (pollFailure.stderr === null || !append(`${last}: ${pollFailure.stderr}`)) append(last);
	}
	if (jobs.length > 1) append(`+${jobs.length - 1} ${jobs.length === 2 ? "loop" : "loops"}`);
	if (dueAt !== null) append(dueAt <= now ? "due now" : `in ${formatElapsed(dueAt - now)}`);
	return theme.base(tone, fitFooterText(text, width, GLYPH.ellipsis));
}
