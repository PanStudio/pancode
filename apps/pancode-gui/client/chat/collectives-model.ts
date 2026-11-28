// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure decision and presentation model for read-only collectives views (spec 8, 13 V3).
 *
 * Keeps all formatting, audience/rights badges, honest isolation warnings, untrusted peer board
 * labels, and delta/resync state transitions free of React and DOM dependencies.
 */
import type {
	CollectivesAudience,
	CollectivesCursor,
	CollectivesDeltas,
	CollectivesRights,
	CollectivesSnapshot,
	ScopedCollective,
} from "../../contracts/collectives.js";

type CollectiveTone = "running" | "success" | "fail" | "unverified" | "neutral";

/** Explicit label required whenever peer board posts are rendered (spec 8, V2/V3). */
export const BOARD_UNTRUSTED_LABEL = "Board · untrusted peer data";

/** Honest notice rendered whenever a collective's isolation policy is unenforced (spec 13). */
export const UNENFORCED_ISOLATION_LABEL = "Unenforced isolation";

export function collectiveFormLabel(policy: ScopedCollective["policy"]): string {
	if (policy.form === "peers" && policy.audience === "round") return "Council";
	switch (policy.form) {
		case "peers":
			return "Peers";
		case "competitors":
			return "Competitors";
		case "serialized":
			return "Serialized";
	}
}

export function collectiveStatusMeta(status: ScopedCollective["status"]): {
	label: string;
	tone: CollectiveTone;
	live: boolean;
} {
	switch (status) {
		case "open":
			return { label: "Open", tone: "running", live: true };
		case "settling":
			return { label: "Settling", tone: "running", live: true };
		case "closed":
			return { label: "Closed", tone: "neutral", live: false };
		case "collected":
			return { label: "Collected", tone: "success", live: false };
		case "told":
			return { label: "Told", tone: "success", live: false };
	}
}

function isCollectiveActive(status: ScopedCollective["status"]): boolean {
	return status === "open" || status === "settling";
}

export function taskStateLabel(state: ScopedCollective["tasks"][number]["state"]): string {
	switch (state) {
		case "pending":
			return "Pending";
		case "ready":
			return "Ready";
		case "assigned":
			return "Assigned";
		case "running":
			return "Running";
		case "done":
			return "Done";
		case "failed":
			return "Failed";
		case "cancelled":
			return "Canceled";
		case "skipped":
			return "Skipped";
		case "superseded":
			return "Superseded";
	}
}

export function taskStateTone(state: ScopedCollective["tasks"][number]["state"]): CollectiveTone {
	switch (state) {
		case "running":
		case "assigned":
			return "running";
		case "done":
			return "success";
		case "failed":
			return "fail";
		case "cancelled":
		case "skipped":
		case "superseded":
			return "unverified";
		case "pending":
		case "ready":
			return "neutral";
	}
}

export function collectiveRightsLabels(rights: CollectivesRights): string[] {
	if (!rights.collect && !rights.control) return ["Read only"];
	const labels: string[] = [];
	if (rights.read) labels.push("Read");
	if (rights.collect) labels.push("Collect");
	if (rights.control) labels.push("Control");
	return labels;
}

export function isIsolationUnenforced(policy: ScopedCollective["policy"]): boolean {
	return policy.isolation === "unenforced";
}

export function memberCapabilitiesSummary(
	capabilities: NonNullable<ScopedCollective["members"][number]["join"]>["capabilities"],
): string[] {
	const active: string[] = [];
	if (capabilities.hostFacts) active.push("hostFacts");
	if (capabilities.readBoard) active.push("readBoard");
	if (capabilities.propose) active.push("propose");
	if (capabilities.peerData) active.push("peerData");
	if (capabilities.directive) active.push("directive");
	if (capabilities.abort) active.push("abort");
	return active;
}

interface CollectiveCardSummary {
	readonly id: string;
	readonly ledger: string;
	readonly formLabel: string;
	readonly status: { label: string; tone: CollectiveTone; live: boolean };
	readonly isolationWarning: boolean;
	readonly inheritedFrom: string | null;
	readonly rightsLabels: readonly string[];
	readonly liveMembers: number;
	readonly totalMembers: number;
	readonly doneTasks: number;
	readonly totalTasks: number;
	readonly round: number;
	readonly barrierCount: number;
	readonly boardCounts: {
		readonly total: number;
		readonly claims: number;
		readonly findings: number;
		readonly reviews: number;
		readonly messages: number;
		readonly proposals: number;
	};
	readonly governanceCounts: {
		readonly verdicts: number;
		readonly directives: number;
		readonly grants: number;
		readonly stops: number;
	};
	readonly closeOutcome: string | null;
	readonly collectedBy: string | null;
	readonly told: boolean;
}

export function summarizeCollective(item: ScopedCollective): CollectiveCardSummary {
	const claims = item.board.claims.length;
	const findings = item.board.findings.length;
	const reviews = item.board.reviews.length;
	const messages = item.board.messages.length;
	const proposals = item.board.proposals.length;
	return {
		id: item.id,
		ledger: item.ledger,
		formLabel: collectiveFormLabel(item.policy),
		status: collectiveStatusMeta(item.status),
		isolationWarning: isIsolationUnenforced(item.policy),
		inheritedFrom: item.inheritedFrom ?? null,
		rightsLabels: collectiveRightsLabels(item.rights),
		liveMembers: item.members.filter((m) => m.live).length,
		totalMembers: item.members.length,
		doneTasks: item.tasks.filter((t) => t.state === "done").length,
		totalTasks: item.tasks.length,
		round: item.round,
		barrierCount: item.barriers.length,
		boardCounts: {
			total: claims + findings + reviews + messages + proposals,
			claims,
			findings,
			reviews,
			messages,
			proposals,
		},
		governanceCounts: {
			verdicts: item.verdicts.length,
			directives: item.directives.length,
			grants: item.grants.length,
			stops: item.stops.length,
		},
		closeOutcome: item.close?.outcome ?? null,
		collectedBy: item.collectedBy ?? null,
		told: item.told,
	};
}

interface CollectivesSnapshotSummary {
	readonly ledger: string;
	readonly audience: CollectivesAudience;
	readonly activeCount: number;
	readonly totalCount: number;
	readonly damageEntries: readonly { ledger: string; reason: string }[];
	readonly items: readonly CollectiveCardSummary[];
}

export function summarizeSnapshot(snapshot: CollectivesSnapshot): CollectivesSnapshotSummary {
	const items = snapshot.collectives.map(summarizeCollective);
	const damageEntries = snapshot.damage
		? Object.entries(snapshot.damage).map(([ledger, reason]) => ({ ledger, reason }))
		: [];
	return {
		ledger: snapshot.ledger,
		audience: snapshot.audience,
		activeCount: snapshot.collectives.filter((item) => isCollectiveActive(item.status)).length,
		totalCount: items.length,
		damageEntries,
		items,
	};
}

interface CollectivesDeltaState {
	readonly cursor: CollectivesCursor;
	readonly needsResync: boolean;
	readonly resyncReason: string | null;
	readonly more: boolean;
	readonly needsRefresh: boolean;
	readonly newEntryCount: number;
}

/** Pure transition for a paged `/deltas` answer (or a `resync` notice). */
export function applyDeltaPage(currentCursor: CollectivesCursor, page: CollectivesDeltas): CollectivesDeltaState {
	if (page.resync) {
		return {
			cursor: currentCursor,
			needsResync: true,
			resyncReason: page.reason,
			more: false,
			needsRefresh: true,
			newEntryCount: 0,
		};
	}
	return {
		cursor: page.cursor,
		needsResync: false,
		resyncReason: null,
		more: page.more,
		needsRefresh: page.entries.length > 0,
		newEntryCount: page.entries.length,
	};
}

/** Filter collectives for the `/fleet` search bar by free text and activity filter. */
export function filterCollectives(
	collectives: readonly ScopedCollective[],
	query: string,
	status: string,
): ScopedCollective[] {
	const needle = query.trim().toLowerCase();
	return collectives.filter((item) => {
		const active = isCollectiveActive(item.status);
		if (status === "active" && !active) return false;
		if (status === "finished" && active) return false;
		if (!needle) return true;
		const haystack = [
			item.id,
			item.ledger,
			item.status,
			collectiveFormLabel(item.policy),
			item.policy.origin,
			item.inheritedFrom ?? "",
			...item.tasks.map((task) => `${task.id} ${task.def.title}`),
			...item.members.map((member) => `${member.id} ${member.join?.agent ?? ""} ${member.join?.role ?? ""}`),
		]
			.join(" ")
			.toLowerCase();
		return haystack.includes(needle);
	});
}
