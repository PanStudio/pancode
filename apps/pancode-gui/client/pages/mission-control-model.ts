// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { SessionOverviewItem } from "../../contracts/session-overview.js";
import type { Workspace } from "../../contracts/sessions.js";
import { toneForOutcome } from "../design/status.js";
import { matchesText } from "../design/text-match.js";
import { READY_LABEL, STATE_LABELS, SURFACE_MARKS, taskState, taskSurfaceState } from "../shell/shell-model.js";

export const SESSION_FILTERS = ["all", "attention", "working", "ready", "closed"] as const;
export type SessionFilter = (typeof SESSION_FILTERS)[number];
export const ACTIVITY: Readonly<
	Record<SessionOverviewItem["activity"], { label: string; group: SessionFilter; order: number }>
> = {
	approval: { label: STATE_LABELS.approval, group: "attention", order: 0 },
	question: { label: STATE_LABELS.question, group: "attention", order: 0 },
	unknown: { label: STATE_LABELS.unknown, group: "attention", order: 1 },
	failed: { label: STATE_LABELS.failed, group: "attention", order: 2 },
	working: { label: STATE_LABELS.working, group: "working", order: 3 },
	starting: { label: STATE_LABELS.starting, group: "working", order: 4 },
	queued: { label: STATE_LABELS.waiting, group: "working", order: 5 },
	ready: { label: READY_LABEL, group: "ready", order: 6 },
	parked: { label: STATE_LABELS.paused, group: "ready", order: 7 },
	closed: { label: "Closed", group: "closed", order: 8 },
};

/** The card's mark: the tone of the session's state in the shared set, as the sidebar marks it. */
export function activityMark(item: Pick<SessionOverviewItem, "activity">) {
	const state = item.activity === "closed" ? "done" : taskSurfaceState(taskState(item));
	return { tone: toneForOutcome(state), glyph: SURFACE_MARKS[state] };
}

/** The card's state word: the sidebar's, except that a failed agent is not a failed turn. */
export function activityLabel(item: Pick<SessionOverviewItem, "activity" | "state">): string {
	return item.activity === "failed" && item.state === "failed" ? "Session failed" : ACTIVITY[item.activity].label;
}

/** What waits on the operator; approvals outrank questions. Null when nothing waits. */
export function attentionLine(item: Pick<SessionOverviewItem, "pendingApprovals" | "pendingQuestions">): string | null {
	if (item.pendingApprovals) return `${item.pendingApprovals} approval${item.pendingApprovals === 1 ? "" : "s"} waiting`;
	if (item.pendingQuestions) return `${item.pendingQuestions} question${item.pendingQuestions === 1 ? "" : "s"} waiting`;
	return null;
}

export function cardOpenLabel(item: Pick<SessionOverviewItem, "activity" | "state">): string {
	return ACTIVITY[item.activity].group === "attention" ? "Review" : item.state === "parked" ? "Continue" : "Open";
}

export function sessionInventory(
	items: readonly SessionOverviewItem[],
	workspaces: readonly Workspace[],
	query: string,
	project: string,
	filter: SessionFilter,
) {
	const projects = new Map(workspaces.map((workspace) => [workspace.id, workspace]));
	return items
		.filter((item) => {
			if (project && item.workspaceId !== project) return false;
			if (filter !== "all" && ACTIVITY[item.activity].group !== filter) return false;
			const workspace = projects.get(item.workspaceId);
			return matchesText(query, [
				item.title,
				item.id,
				item.model,
				item.connection,
				workspace?.name,
				workspace?.path,
				...item.hosts,
			]);
		})
		.sort(
			(left, right) =>
				ACTIVITY[left.activity].order - ACTIVITY[right.activity].order ||
				(Date.parse(right.updatedAt ?? "") || 0) - (Date.parse(left.updatedAt ?? "") || 0) ||
				left.id.localeCompare(right.id),
		);
}
