// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { Static } from "typebox";
import type { TelemetryCalls, TelemetryCost, TelemetryWhyStopped } from "../../contracts/telemetry.js";
import type { StatusTone } from "../design/status.js";
import { type Explainable, explainable, quantityParts } from "./quantity-model.js";

export type WhyStoppedDto = Static<typeof TelemetryWhyStopped>;
export type CallsReportDto = Static<typeof TelemetryCalls>;
export type CostReportDto = Static<typeof TelemetryCost>;
export type CostGroupBy = CostReportDto["groupBy"];

export const COST_GROUP_OPTIONS: readonly { value: CostGroupBy; label: string }[] = [
	{ value: "model", label: "Model" },
	{ value: "connection", label: "Connection" },
	{ value: "role", label: "Role" },
	{ value: "turn", label: "Turn" },
];

export const CALL_DISPOSITIONS = [
	{ value: "", label: "All dispositions" },
	{ value: "settled", label: "Settled" },
	{ value: "settled_no_usage", label: "Settled (no usage)" },
	{ value: "sent_unsettled", label: "Sent, unsettled" },
	{ value: "never_sent", label: "Never sent" },
	{ value: "incomplete", label: "Incomplete" },
] as const;

export const CALLS_PAGE_LIMIT = 50;

export interface LabeledDetail extends Explainable {
	readonly label: string;
}

export interface WhyStoppedSummary {
	readonly tone: StatusTone;
	readonly stateLabel: string;
	readonly headline: string;
	readonly details: readonly LabeledDetail[];
	readonly notes: readonly string[];
}

export interface TelemetryCallView {
	readonly key: string;
	readonly tone: StatusTone;
	readonly disposition: string;
	readonly title: string;
	readonly at: string;
	readonly details: readonly LabeledDetail[];
}

export interface CostBreakdownRow {
	readonly key: string;
	readonly label: string;
	readonly calls: Explainable;
	readonly tokens: Explainable;
	readonly usd: Explainable;
	readonly cacheShare: Explainable | null;
}

const STATE_VIEW: Record<WhyStoppedDto["state"], { label: string; tone: StatusTone }> = {
	"no-turns": { label: "No turns", tone: "neutral" },
	"turn-completed": { label: "Completed", tone: "success" },
	"turn-failed": { label: "Failed", tone: "fail" },
	"turn-cancelled": { label: "Canceled", tone: "warn" },
	closed: { label: "Closed", tone: "neutral" },
};

const STOP_REASON_WORDS: Record<NonNullable<WhyStoppedDto["lastTurn"]>["stopReason"], string> = {
	stop: "answer complete",
	toolUse: "tool call requested",
	length: "output limit reached",
	error: "error",
	aborted: "canceled",
	unknown: "reason not recorded",
};

const humanize = (word: string): string => word.replaceAll("_", " ").replaceAll("-", " ");

const hasPositive = (q: { readonly fact: WhyStoppedDto["spend"]["usd"]["fact"] }): boolean => {
	const parts = quantityParts(q);
	return parts.known && (parts.amount === null || parts.amount > 0);
};

const detail = (label: string, q: Parameters<typeof explainable>[0]): LabeledDetail => ({
	label,
	...explainable(q),
});

/** Distills a cold `why-stopped` report into a calm status headline, explainable friction figures, and notes. */
export function projectWhyStopped(report: WhyStoppedDto): WhyStoppedSummary {
	const state = STATE_VIEW[report.state];
	const turn = report.lastTurn;
	const parts: string[] = [];
	if (turn) {
		parts.push(`Last turn stopped: ${STOP_REASON_WORDS[turn.stopReason]}`);
		if (turn.cause) parts.push(`cause ${humanize(turn.cause)}`);
		if (turn.noAnswer) parts.push(`no answer (${humanize(turn.noAnswer)})`);
		if (turn.retries > 0) parts.push(`${turn.retries} ${turn.retries === 1 ? "retry" : "retries"}`);
	} else {
		parts.push("No turn has settled in this session's journal yet.");
	}

	const details: LabeledDetail[] = [];
	if (hasPositive(report.spend.tokens)) details.push(detail("Session tokens", report.spend.tokens));
	if (hasPositive(report.spend.usd)) details.push(detail("Session spend", report.spend.usd));
	if (hasPositive(report.cache.rePrefilled)) details.push(detail("Cache re-prefilled", report.cache.rePrefilled));
	if (hasPositive(report.cache.breakUsd)) details.push(detail("Cache break cost", report.cache.breakUsd));
	if (hasPositive(report.roundTrips.rounds)) details.push(detail("Bookkeeping rounds", report.roundTrips.rounds));
	if (hasPositive(report.roundTrips.tax)) details.push(detail("Round-trip tax", report.roundTrips.tax));
	for (const wait of report.waits) {
		if (hasPositive(wait.calls)) details.push(detail(`Wait (${wait.on})`, wait.waited));
	}
	for (const cause of report.causes) {
		details.push(detail(`Failure (${humanize(cause.cause)})`, cause.calls));
	}

	const notes: string[] = [];
	if (report.workerStops?.length) {
		notes.push(`Worker stops: ${report.workerStops.map((w) => `${w.runId} (${humanize(w.cause)})`).join(", ")}.`);
	}
	if (report.budget.length > 0) {
		const latest = report.budget[report.budget.length - 1];
		if (latest) {
			notes.push(
				`Budget ${latest.event} (${latest.level} ${latest.ceiling.display}${latest.outcome ? `, ${latest.outcome}` : ""}).`,
			);
		}
	}
	if (report.autonomy?.halt) {
		notes.push(
			`Autonomy halted (${humanize(report.autonomy.halt.kind)})${
				report.autonomy.openDecisions > 0 ? ` · ${report.autonomy.openDecisions} open decisions` : ""
			}.`,
		);
	} else if (report.autonomy?.ended) {
		notes.push(`Autonomy ended (${humanize(report.autonomy.ended.reason)}).`);
	}
	const quotaLimited = report.quota.filter((q) => q.limitReached === true);
	if (quotaLimited.length > 0) {
		notes.push(`Provider quota limit reached on ${quotaLimited.map((q) => q.connectionId).join(", ")}.`);
	}

	return {
		tone: state.tone,
		stateLabel: state.label,
		headline: parts.join(" · "),
		details,
		notes,
	};
}

function callTone(
	disposition: CallsReportDto["calls"][number]["disposition"],
	failure: string | undefined,
): StatusTone {
	if (failure || disposition === "incomplete" || disposition === "sent_unsettled") return "fail";
	if (disposition === "never_sent") return "warn";
	return "success";
}

/** Projects provider call attempts newest first with explainable token, cost, and timing fields. */
export function projectCalls(report: CallsReportDto): readonly TelemetryCallView[] {
	return [...report.calls].reverse().map((call) => {
		const details: LabeledDetail[] = [];
		if (call.usage) details.push(detail("Tokens", call.usage.total));
		details.push(detail("Cost", call.usd));
		if (quantityParts(call.timing.ttft).known) details.push(detail("TTFT", call.timing.ttft));
		if (quantityParts(call.timing.settle).known) details.push(detail("Settle", call.timing.settle));
		if (call.cache.verdict !== "unknown") {
			details.push({ label: "Cache", value: humanize(call.cache.verdict), factRef: null });
		}
		if (call.stop?.failure) {
			details.push({ label: "Failure", value: humanize(call.stop.failure), factRef: null });
		} else if (call.stop?.reason) {
			details.push({ label: "Stop", value: STOP_REASON_WORDS[call.stop.reason], factRef: null });
		}
		const model = call.connection.reportedModel.display || call.connection.requestedModel;
		return {
			key: `${call.callId}:${call.attemptId}`,
			tone: callTone(call.disposition, call.stop?.failure),
			disposition: humanize(call.disposition),
			title: `${call.agent.role} · ${call.connection.connectionId} / ${model}`,
			at: call.startedAt,
			details,
		};
	});
}

/** Projects a cold `cost` report grouped by model, connection, role, or turn. */
export function projectCostGroups(report: CostReportDto): readonly CostBreakdownRow[] {
	return report.groups.map((group) => ({
		key: group.key,
		label: group.key || "(unattributed)",
		calls: explainable(group.calls),
		tokens: explainable(group.tokens),
		usd: explainable(group.usd),
		cacheShare: group.cacheShare ? explainable(group.cacheShare) : null,
	}));
}
