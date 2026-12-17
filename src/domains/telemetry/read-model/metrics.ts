// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { FactMetric } from "../../../core/telemetry/dto-refs.js";
import type { Fact, FactSum } from "../../../core/telemetry/fact.js";
import { type FreeRule, sumFactSums, sumFacts } from "../../../core/telemetry/pricing.js";
import {
	renderCountSum,
	renderDurationSum,
	renderFact,
	renderShareSum,
	renderUsdFact,
	renderUsdSum,
} from "../../../core/telemetry/render.js";
import type { CallUsage } from "../../../core/telemetry/schemas.js";
import { addCallTotals, type CallTotals, componentSubtotal, emptyCallTotals, foldCalls } from "../folds.js";
import {
	type Attempt,
	BOOKKEEPING_TOOLS,
	counted,
	invoked,
	localClock,
	localCount,
	notApplicable,
	type Run,
	unknownSum,
	unobserved,
} from "./primitives.js";

type Family = "count" | "usd" | "duration" | "percent";

const FAMILY: Record<FactMetric, Family> = {
	calls: "count",
	attempts: "count",
	neverSent: "count",
	sentUnsettled: "count",
	settledNoUsage: "count",
	settled: "count",
	incomplete: "count",
	input: "count",
	output: "count",
	cacheRead: "count",
	cacheWrite: "count",
	cacheWrite1h: "count",
	reasoning: "count",
	prompt: "count",
	total: "count",
	usd: "usd",
	apiCalls: "count",
	unmeteredCalls: "count",
	ttft: "duration",
	firstToken: "duration",
	modelTime: "duration",
	settle: "duration",
	admissionWait: "duration",
	requestBytes: "count",
	websocketFailures: "count",
	sseFallbacks: "count",
	rePrefilled: "count",
	uncachedPrefill: "count",
	breakUsd: "usd",
	repairRounds: "count",
	runs: "count",
	contextUsed: "count",
	contextWindow: "count",
	contextFree: "count",
	contextReserve: "count",
	contextShare: "percent",
	contextTokens: "count",
	runRecords: "count",
	toolCalls: "count",
	toolErrors: "count",
	harnessShare: "percent",
	callShare: "percent",
	cacheShare: "percent",
	harnessTime: "duration",
	networkTime: "duration",
	toolTime: "duration",
	bookkeepingRounds: "count",
	roundTripTax: "count",
};

export const RULES: Record<FactMetric, string> = {
	contextUsed: "latest context snapshot (reconciledTokens or estimatedTokens) + categories.streaming",
	contextWindow: "latest context snapshot effective window",
	contextFree: "latest context snapshot free tokens",
	contextReserve: "latest context snapshot reserve tokens",
	contextShare: "100 × context tokens / effective window",
	contextTokens: "latest context snapshot category tokens",
	runRecords: "sealed evidence run records",
	toolCalls: "sealed evidence tool calls",
	toolErrors: "sealed evidence tool errors",
	harnessShare: "100 × harnessTime / (harnessTime + networkTime + modelTime + toolTime), main-loop calls only",
	callShare: "100 × group calls / whole-scope calls; unknown when model groups overlap",
	cacheShare:
		"100 × cache-read tokens / prompt tokens of the sent calls; ≥ while a call's read went unreported, ~ when a read was derived from the uncached prefill",
	calls: "count(distinct callId); a run contributes its API calls",
	attempts: "count(attempts)",
	neverSent: "count(attempts where disposition=never_sent)",
	sentUnsettled: "count(attempts where disposition=sent_unsettled)",
	settledNoUsage: "count(attempts where disposition=settled_no_usage)",
	settled: "count(attempts where disposition=settled)",
	incomplete: "count(attempts with no trustworthy settlement)",
	input: "sum(usage.input)",
	output: "sum(usage.output), reasoning included",
	cacheRead: "sum(usage.cacheRead)",
	cacheWrite: "sum(usage.cacheWrite)",
	cacheWrite1h: "sum(usage.cacheWrite1h), a cacheWrite subfield",
	reasoning: "sum(usage.reasoning), already inside output",
	prompt: "sum(usage.input + usage.cacheRead + usage.cacheWrite)",
	total: "sum(usage.total where reported, else input + cacheRead + cacheWrite + output)",
	usd: "sum(pricing.usd)",
	apiCalls: "count(attempts that reached the provider)",
	unmeteredCalls: "count(sent attempts whose token usage is unknown)",
	ttft: "stages.firstToken − stages.send.end, per attempt",
	firstToken:
		"ttft of the earliest attempt that measured or estimated one (for a prompt, among its main-agent responses), so a failed attempt before it never hides it",
	modelTime: "stages.settle − stages.firstToken, per attempt",
	settle: "stages.settle, per attempt",
	admissionWait: "stages.admission.end − stages.admission.start, per attempt",
	requestBytes: "transport.requestBytes",
	websocketFailures: "transport.websocketFailures, where the call's connection counters were attributable",
	sseFallbacks: "transport.sseFallbacks, where the call's connection counters were attributable",
	rePrefilled: "cache.rePrefilledTokens (each an upper bound on what the call prefilled again)",
	uncachedPrefill: "cache.uncachedPrefillTokens",
	breakUsd:
		"rePrefilledTokens × (input rate − cache-read rate), as each call records it (an upper bound, like rePrefilledTokens)",
	repairRounds: "run.settled.repairRounds",
	runs: "count(referenced runs)",
	harnessTime: "stages.send.start − (stages.admission.end − stages.admission.start): PanCode's own work before sending",
	networkTime: "(stages.connect.end − stages.connect.start) + (stages.firstByte − stages.send.end)",
	toolTime: "sum(tool.settled.durationMs) over the tools the call asked for, approval parks excluded",
	bookkeepingRounds: `count(main attempts whose every tool was ${[...BOOKKEEPING_TOOLS].join(" or ")})`,
	roundTripTax: `sum(prompt tokens of main attempts whose every tool was ${[...BOOKKEEPING_TOOLS].join(" or ")})`,
};

const USAGE_FIELDS = new Set<FactMetric>(["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h", "reasoning"]);

/** Metrics one attempt states as a single fact; the rest are folds even over one attempt (prompt, total, counts). */
export const ATTEMPT_FACTS = new Set<FactMetric>([
	...USAGE_FIELDS,
	"usd",
	"ttft",
	"modelTime",
	"settle",
	"admissionWait",
	"requestBytes",
	"websocketFailures",
	"sseFallbacks",
	"rePrefilled",
	"uncachedPrefill",
	"breakUsd",
	"harnessTime",
	"networkTime",
	"toolTime",
	"bookkeepingRounds",
	"roundTripTax",
]);

/** One attempt's own fact for a per-attempt metric; never_sent reached nothing, so it is not applicable (R2). */
export function attemptFact(attempt: Attempt, metric: FactMetric): Fact<number> {
	const settled = attempt.settled;
	if (metric === "admissionWait") {
		const admission = settled?.stages.admission;
		return admission ? localClock(admission.end - admission.start) : unobserved;
	}
	if (settled?.disposition === "never_sent") return notApplicable;
	if (!settled) return unobserved;
	if (USAGE_FIELDS.has(metric)) return settled.usage?.[metric as keyof CallUsage] ?? unobserved;
	const stages = settled.stages;
	const noFirstToken = settled.disposition === "settled" ? unobserved : notApplicable;
	switch (metric) {
		case "usd":
			return settled.pricing.usd;
		case "ttft":
			if (stages.settle === null || !stages.send) return unobserved;
			return stages.firstToken === undefined ? noFirstToken : localClock(Math.max(0, stages.firstToken - stages.send.end));
		case "modelTime":
			if (stages.settle === null) return unobserved;
			return stages.firstToken === undefined ? noFirstToken : localClock(Math.max(0, stages.settle - stages.firstToken));
		case "settle":
			return stages.settle === null ? unobserved : localClock(stages.settle);
		case "requestBytes":
			return settled.transport.requestBytes;
		case "websocketFailures":
			return settled.transport.websocketFailures ?? unobserved;
		case "sseFallbacks":
			return settled.transport.sseFallbacks ?? unobserved;
		case "rePrefilled":
			return settled.cache.rePrefilledTokens;
		case "uncachedPrefill":
			return settled.cache.uncachedPrefillTokens;
		case "breakUsd":
			// Fixed at settle from the call's own rates; a call settled before cache physics has none (#434 P2.4).
			return settled.cache.bill?.usd ?? unobserved;
		case "harnessTime": {
			if (!stages.send) return unobserved;
			const held = stages.admission ? stages.admission.end - stages.admission.start : 0;
			return localClock(Math.max(0, stages.send.start - held));
		}
		case "networkTime":
			// Pi owns the provider socket, so a call that recorded no connect span cannot split network from the wait for
			// the model (option B, #434).
			if (!stages.connect || stages.firstByte === undefined || !stages.send)
				return { kind: "unknown", reason: "unsupported" };
			return localClock(stages.connect.end - stages.connect.start + Math.max(0, stages.firstByte - stages.send.end));
		case "toolTime":
			if (settled.stop.reason !== "toolUse") return localClock(0);
			return attempt.tools ? localClock(attempt.tools.durationMs) : unobserved;
		case "bookkeepingRounds":
		case "roundTripTax":
			return roundTrip(attempt, metric);
		default:
			return unobserved;
	}
}

/**
 * A main-loop round whose every tool was bookkeeping re-read its whole context for no work on the task (#434 §12.4).
 * A round that asked for no tool is no such round; one whose tools went unrecorded is unknown.
 */
function roundTrip(attempt: Attempt, metric: "bookkeepingRounds" | "roundTripTax"): Fact<number> {
	const settled = attempt.settled;
	if (attempt.agent.role !== "main" || !settled) return notApplicable;
	if (settled.stop.reason !== "toolUse") return localCount(0);
	if (!attempt.tools) return unobserved;
	if (!attempt.tools.bookkeepingOnly) return localCount(0);
	if (metric === "bookkeepingRounds") return localCount(1);
	const totals = emptyCallTotals();
	addCallTotals(totals, settled);
	const prompt = totals.promptTokens;
	if (prompt.unknownCount > 0) return unobserved;
	if (prompt.coverage.estimated === 0) return { kind: "measured", value: prompt.measured, source: "provider" };
	// The prompt is estimated by the method its estimated counts name (R3).
	const usage = settled.usage;
	const method = [usage?.input, usage?.cacheRead, usage?.cacheWrite].find((fact) => fact?.kind === "estimated");
	return method?.kind === "estimated"
		? { kind: "estimated", value: prompt.measured + prompt.estimated, method: method.method }
		: unobserved;
}

export function attemptsSum(attempts: readonly Attempt[], metric: FactMetric): FactSum {
	return callSum(
		() => foldCalls(attempts),
		metric,
		() => foldCalls(attempts.filter(invoked)).totalTokens.unknownCount,
		() => sumFacts(attempts.map((attempt) => attemptFact(attempt, metric))),
	);
}

export function callSum(
	totals: () => CallTotals,
	metric: FactMetric,
	missing: () => number,
	facts: () => FactSum,
): FactSum {
	switch (metric) {
		case "calls":
			return counted(totals().logicalCalls);
		case "attempts":
			return counted(totals().attempts);
		case "neverSent":
		case "sentUnsettled":
		case "settledNoUsage":
		case "settled":
		case "incomplete":
			return counted(totals()[metric]);
		case "input":
		case "output":
		case "cacheRead":
		case "cacheWrite":
		case "cacheWrite1h":
		case "reasoning":
			return totals().usage[metric];
		case "prompt":
			return totals().promptTokens;
		case "total":
			return totals().totalTokens;
		case "usd":
			return totals().usd;
		case "apiCalls": {
			const all = totals();
			return counted(all.settled + all.settledNoUsage + all.sentUnsettled);
		}
		case "unmeteredCalls":
			return counted(missing());
		case "runs":
			return counted(0);
		case "repairRounds":
			return sumFacts([]);
		default:
			return facts();
	}
}

export function runSum(run: Run, metric: FactMetric): FactSum {
	if (!run.source.present) return unknownSum(1);
	const fold = run.fold;
	const aggregateOnly = fold.source !== "calls";
	const counts = (value: number) => (aggregateOnly ? sumFactSums([counted(value), unknownSum(1)]) : counted(value));
	switch (metric) {
		case "input":
		case "output":
		case "cacheRead":
		case "cacheWrite":
		case "cacheWrite1h":
		case "reasoning":
			return fold.usage[metric];
		case "prompt":
			// An aggregate states its input and cache parts, so its prompt is their lower bound as its total is (#434).
			return aggregateOnly
				? componentSubtotal([fold.usage.input, fold.usage.cacheRead, fold.usage.cacheWrite])
				: fold.calls.totals.promptTokens;
		case "total":
			return fold.totalTokens;
		case "usd":
			return fold.usd;
		case "calls":
		case "apiCalls":
			return fold.apiCalls;
		case "unmeteredCalls":
			return fold.unmeteredCalls;
		case "attempts":
			return counts(fold.calls.totals.attempts);
		case "neverSent":
		case "sentUnsettled":
		case "settledNoUsage":
		case "settled":
		case "incomplete":
			return counts(fold.calls.totals[metric]);
		case "runs":
			return counted(1);
		case "repairRounds":
			return run.settled ? sumFacts([run.settled.data.repairRounds]) : unknownSum(1);
		case "rePrefilled":
		case "uncachedPrefill":
		case "breakUsd":
			return aggregateOnly ? unknownSum(1) : sumFacts(run.attempts.map((attempt) => attemptFact(attempt, metric)));
		default:
			return sumFacts(run.attempts.map((attempt) => attemptFact(attempt, metric)));
	}
}

export function withGap(sum: FactSum, gap: number): FactSum {
	return gap > 0 ? sumFactSums([sum, unknownSum(gap)]) : sum;
}

export function display(
	metric: FactMetric,
	fact: Fact<number> | FactSum,
	free: boolean,
	pricedBy = "none",
	freeRule?: FreeRule,
	freeRuleMixed?: boolean,
): string {
	const family = FAMILY[metric];
	if ("kind" in fact) {
		if (family === "usd") return renderUsdFact(fact, pricedBy, freeRule);
		return renderFact(fact, family === "duration" ? "duration" : family === "percent" ? "percent" : "count");
	}
	if (family === "usd") return renderUsdSum(fact, free, freeRule, freeRuleMixed);
	if (family === "duration") return renderDurationSum(fact);
	if (family === "percent") return renderShareSum(fact);
	return renderCountSum(fact);
}

/**
 * The first generated token of a selection: the TTFT of its earliest attempt that has one. A retry after a failed
 * request still shows when the work first produced output (#434).
 */
export function firstTokenFact(attempts: readonly Attempt[]): Fact<number> {
	const ordered = [...attempts].sort((a, b) => (a.startedAt < b.startedAt ? -1 : a.startedAt > b.startedAt ? 1 : 0));
	for (const attempt of ordered) {
		const fact = attemptFact(attempt, "ttft");
		if (fact.kind === "measured" || fact.kind === "estimated") return fact;
	}
	return unobserved;
}
