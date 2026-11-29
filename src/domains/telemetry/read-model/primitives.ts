// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TelemetryContext } from "../../../core/telemetry/context.js";
import { type FactMetric, type ParsedFactRef, TELEMETRY_DTO_VERSION } from "../../../core/telemetry/dto-refs.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import type { EvidenceAssessed } from "../../../core/telemetry/evidence-schemas.js";
import type { Fact, FactSum } from "../../../core/telemetry/fact.js";
import { sumFacts } from "../../../core/telemetry/pricing.js";
import { renderTextFact } from "../../../core/telemetry/render.js";
import type { RunSettled } from "../../../core/telemetry/run-schemas.js";
import type { CallSettled } from "../../../core/telemetry/schemas.js";
import { ToolNames } from "../../../core/tool-names.js";
import { type FoldedAttempt, type FoldOptions, type foldRunJournal, TELEMETRY_FOLD_VERSION } from "../folds.js";
import type { JournalSource, ReadOptions, RepoSource, SessionSource } from "../read-model-sources.js";

export interface Attempt extends FoldedAttempt {
	startedAt: string;
	settledAt: string | null;
	ctx: TelemetryContext | null;
	recordIds: string[];
	/** The tools the attempt's call asked for, as tool.settled recorded them; null when none is recorded. */
	tools: ToolSummary | null;
	/** Where a process's first request on its route departs mid-transcript from the last one journaled there. */
	replay: string | null;
}

/** The tool calls one model call asked for (#434 §12.3, §12.4). */
export interface ToolSummary {
	calls: number;
	durationMs: number;
	/** Every tool was bookkeeping: the round re-read its context for no work on the task. */
	bookkeepingOnly: boolean;
}

/**
 * The tools whose rounds the epic counts as bookkeeping: they update the plan or record a decision and do no work on
 * the task, so a round that called only them paid a context re-read for nothing else (#434 §12.4).
 */
export const BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set([ToolNames.Tasks, ToolNames.Decide]);

export interface Run {
	runId: string;
	source: JournalSource;
	/** The session record that referenced the run, which the run's turn and reference time come from. */
	reference: TelemetryRecord | null;
	fold: ReturnType<typeof foldRunJournal>;
	attempts: Attempt[];
	byAttempt: Map<string, Attempt>;
	settled: { at: string; data: RunSettled } | null;
	assessed: { at: string; data: EvidenceAssessed } | null;
	firstAt: string | null;
	lastAt: string | null;
	sessionId: string | null;
	/** The parent turn whose session record referenced the run. */
	turnId: string | null;
	referencedAt: string | null;
	/** Unreadable lines or a damaged segment; the fold cannot see what they held. */
	gap: number;
}

export const EPOCH = "1970-01-01T00:00:00.000Z";

export const notApplicable: Fact<number> = { kind: "absent", reason: "not-applicable" };

export const unobserved = { kind: "unknown", reason: "not-observed" } as const satisfies Fact<number>;

export const localClock = (value: number): Fact<number> => ({ kind: "measured", value, source: "local-clock" });

export const localCount = (value: number): Fact<number> => ({ kind: "measured", value, source: "local-count" });

export const counted = (value: number): FactSum => sumFacts([{ kind: "measured", value, source: "local-count" }]);

/** One estimate whose producer named no method; a sum marks it `~` without claiming one (R3). */
export const estimatedSum = (value: number): FactSum => ({
	measured: 0,
	estimated: value,
	unknownCount: 0,
	absentCount: 0,
	coverage: { measured: 0, estimated: 1, unknown: 0 },
});

/** `count` unknown contributions, built directly: a count read from a forged record must not size an allocation. */
export const unknownSum = (count: number): FactSum => ({
	measured: 0,
	estimated: 0,
	unknownCount: count,
	absentCount: 0,
	coverage: { measured: 0, estimated: 0, unknown: count },
});

export const header = (options: ReadOptions) => ({
	v: TELEMETRY_DTO_VERSION as typeof TELEMETRY_DTO_VERSION,
	foldVersion: TELEMETRY_FOLD_VERSION,
	generatedAt: (options.now ?? new Date()).toISOString(),
});

/** The read model's attempt order, which per-attempt fact sums follow: start time, then attempt id. */
export function byStart(a: Attempt, b: Attempt): number {
	return a.startedAt === b.startedAt
		? a.started.attemptId.localeCompare(b.started.attemptId)
		: a.startedAt < b.startedAt
			? -1
			: 1;
}

/** {@link foldCalls}'s order, which keeps every reader's floating-point sums identical (#434). */
export const byAttemptId = (a: Attempt, b: Attempt) => a.started.attemptId.localeCompare(b.started.attemptId);

/** Every surface reads an interrupted call's estimate where the provider reported nothing (#430). */
export const READ_MODEL_FOLD: FoldOptions = { interruptedEstimates: true };

export const POLICY_GAPS: ReadonlySet<string> = new Set(["mode-filtered", "research-cap"]);

export type LifecycleRecord = Extract<TelemetryRecord, { k: "session.opened" | "session.resumed" | "session.closed" }>;

/** How an edit moved the end of an ordered list; anything else refolds the list. */
export type Edit = "append" | "replace-last" | "drop-last" | "other";

/** Lower bound: the first index whose item does not sort before `item`. */
function locate(items: readonly Attempt[], item: Attempt, order: (a: Attempt, b: Attempt) => number): number {
	let low = 0;
	let high = items.length;
	while (low < high) {
		const mid = (low + high) >>> 1;
		if (order(items[mid] as Attempt, item) < 0) low = mid + 1;
		else high = mid;
	}
	return low;
}

export function edit(
	items: Attempt[],
	order: (a: Attempt, b: Attempt) => number,
	before: Attempt | undefined,
	after: Attempt | undefined,
): Edit {
	let wasLast = false;
	if (before) {
		const at = locate(items, before, order);
		if (items[at] !== before) {
			// Not where its key says; fall back to identity so the list never keeps a stale attempt.
			const index = items.indexOf(before);
			if (index !== -1) items.splice(index, 1);
			if (after) items.splice(locate(items, after, order), 0, after);
			return "other";
		}
		wasLast = at === items.length - 1;
		items.splice(at, 1);
	}
	if (!after) return wasLast ? "drop-last" : "other";
	const at = locate(items, after, order);
	items.splice(at, 0, after);
	if (at !== items.length - 1) return "other";
	return before === undefined ? "append" : wasLast ? "replace-last" : "other";
}

export type PricedBy = CallSettled["pricing"]["pricedBy"];

export const noPricing = (): Record<PricedBy, number> => ({
	provider: 0,
	"connection-rates": 0,
	catalog: 0,
	free: 0,
	none: 0,
});

export const invoked = (attempt: Attempt) => attempt.settled !== null && attempt.settled.disposition !== "never_sent";

export function modelKey(connection: CallSettled["connection"]): string {
	const model =
		connection.reportedModel.kind === "measured" ? connection.reportedModel.value : connection.requestedModel;
	return `${connection.connectionId}/${model}`;
}

export function runModelKey(run: Run): string {
	const connection =
		run.fold.aggregate?.connection ?? run.attempts[0]?.settled?.connection ?? run.attempts[0]?.started.connection;
	return connection ? modelKey(connection) : "unknown/unknown";
}

export function runConnectionKey(run: Run): string {
	return (
		run.fold.aggregate?.connection.connectionId ??
		run.attempts[0]?.settled?.connection.connectionId ??
		run.attempts[0]?.started.connection.connectionId ??
		"unknown"
	);
}

export type View = { session: SessionSource } | { run: Run } | { repo: RepoSource } | { process: Run };

/** An absent run journal is already one unknown contribution; a damaged one adds its own. */
export const runGap = (run: Run) => (run.source.present ? run.gap : 0);

/** A run that reported one aggregate and journaled no call of its own, as an ACP delegation does. */
export const reportsAggregateOnly = (run: Run) => run.fold.source === "aggregate" && run.attempts.length === 0;

export const own = (sessionId: string, metric: FactMetric, extra: Partial<ParsedFactRef> = {}): ParsedFactRef => ({
	scope: "own",
	owner: sessionId,
	metric,
	...extra,
});

export function textFact(fact: Fact<string | boolean | null>) {
	return { fact, display: renderTextFact(fact) };
}

export const routeOf = (attempt: Attempt) => modelKey(attempt.settled?.connection ?? attempt.started.connection);
