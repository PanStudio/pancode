// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TelemetryContext } from "../../core/telemetry/context.js";
import {
	type ExplanationV1,
	type FactGroup,
	type FactMetric,
	type FactRef,
	factRef,
	type ParsedFactRef,
	parseFactRef,
	type Quantity,
} from "../../core/telemetry/dto.js";
import type { TelemetryRecord } from "../../core/telemetry/envelope.js";
import type { Fact, FactSum } from "../../core/telemetry/fact.js";
import { type FreeRule, freeClaim, sumFactSums } from "../../core/telemetry/pricing.js";
import { renderCount, renderCoverage, renderFact } from "../../core/telemetry/render.js";
import { countsAsToolCall } from "../../core/telemetry/tool-schemas.js";
import {
	type CallJournalFolder,
	callJournalFolder,
	type FoldedAttempt,
	foldRunJournal,
	type JournalFold,
} from "./folds.js";
import { type CacheState, COLD_SELECTION, cacheState, noteCache, shareFact } from "./read-model/cache-state.js";
import {
	ATTEMPT_FACTS,
	attemptFact,
	attemptsSum,
	display,
	firstTokenFact,
	RULES,
	withGap,
} from "./read-model/metrics.js";
import {
	type Attempt,
	BOOKKEEPING_TOOLS,
	byStart,
	EPOCH,
	header,
	invoked,
	type LifecycleRecord,
	localCount,
	modelKey,
	POLICY_GAPS,
	READ_MODEL_FOLD,
	type Run,
	reportsAggregateOnly,
	runGap,
	type ToolSummary,
	unobserved,
	type View,
} from "./read-model/primitives.js";
import {
	allFree,
	attemptInGroup,
	groupAttempts,
	groupedRunParts,
	type Part,
	partSum,
	partsFreeRule,
	type Selection,
	type SelectionState,
	selectedShare,
	selectionState,
	updateSelection,
} from "./read-model/selections.js";
import type { JournalSource, ReadOptions, RepoSource, SessionSource } from "./read-model-sources.js";

function noteTool(tools: Map<string, ToolSummary>, record: TelemetryRecord): string | null {
	if (record.k !== "tool.settled" || record.ctx.callId === undefined || !countsAsToolCall(record.data)) return null;
	const prior = tools.get(record.ctx.callId);
	tools.set(record.ctx.callId, {
		calls: (prior?.calls ?? 0) + 1,
		durationMs: (prior?.durationMs ?? 0) + record.data.durationMs,
		bookkeepingOnly: (prior?.bookkeepingOnly ?? true) && BOOKKEEPING_TOOLS.has(record.data.tool),
	});
	return record.ctx.callId;
}
export interface Analysis {
	sessionId: string;
	/** Every attempt in the read model's order; the same array as the whole selection's members. */
	attempts: Attempt[];
	byAttempt: Map<string, Attempt>;
	fold: Pick<JournalFold, "coverage">;
	/** Unknown contributions added to every whole-scope sum: an incomplete read and unattributed aggregates. */
	gap: number;
	runs: Map<string, Run>;
	/**
	 * One running fold per selection a reader asked for, keyed by group; the whole set is `""` and always stays. The
	 * other groups are the {@link SELECTION_CACHE_LIMIT} most recently read, oldest first; a group read again after it
	 * left folds cold to the same sums.
	 */
	selections: Map<string, SelectionState>;
	/** Engine floors and cache breaks, kept as calls land so a live re-projection never rescans the session. */
	cache: CacheState;
	/** Attempts per role, and the main loop's latest settled sent call, for the same reason. */
	roles: Map<Attempt["agent"]["role"], number>;
	latestMain: Attempt | null;
	growth: Growth;
}

/**
 * What a live analysis needs to fold only the records a later read appends (#434 §11). Records fold as `head` then
 * the fixed `tail` (ancestors' records for a lineage), while a cold read folds appended records
 * before the tail; a new record that names an id the tail carries could fold differently, so it rebuilds instead.
 */
interface Growth {
	folder: CallJournalFolder;
	meta: Map<string, AttemptMeta>;
	replays: ReplayRoutes;
	/** Tool calls by the model call that asked for them, and each call's attempts, so a late tool record moves its call. */
	tools: Map<string, ToolSummary>;
	callAttempts: Map<string, Set<string>>;
	/** The first session record referencing each run. */
	references: Map<string, TelemetryRecord>;
	/**
	 * The turn that dispatched each run, from the parent's `run.enqueued`: a dispatched worker's `call.linked` carries the
	 * worker's context, which has no turn, and its parent writes no `run.linked` (D3-b).
	 */
	enqueuedTurns: Map<string, string>;
	/** A gap other than policy was folded. */
	gapRecord: boolean;
	head: readonly TelemetryRecord[];
	/** The earliest and latest record times in `head`, and its latest lifecycle record. */
	span: { first: string | null; last: string | null; lifecycle: LifecycleRecord | null };
	tail: { records: Set<string>; attempts: Set<string>; runs: Set<string> };
	/** A lineage's parent source; null for a session's own analysis. */
	parent: SessionSource | null;
}

/** Facts an attempt's records give it beyond the fold: when it started and settled, its context and record ids. */
interface AttemptMeta {
	startedAt?: string;
	settledAt?: string;
	ctx?: TelemetryContext;
	ids: Set<string>;
	replay?: string;
}

function noteMeta(meta: Map<string, AttemptMeta>, record: TelemetryRecord): void {
	if (record.k !== "call.started" && record.k !== "call.settled") return;
	const entry = meta.get(record.data.attemptId) ?? { ids: new Set<string>() };
	entry.ids.add(record.id);
	entry.ctx ??= record.ctx;
	if (record.k === "call.started") {
		if (entry.startedAt === undefined || record.t < entry.startedAt) entry.startedAt = record.t;
	} else if (entry.settledAt === undefined || record.t < entry.settledAt) entry.settledAt = record.t;
	meta.set(record.data.attemptId, entry);
}

function attemptOf(
	attempt: FoldedAttempt,
	entry: AttemptMeta | undefined,
	tools: ReadonlyMap<string, ToolSummary>,
): Attempt {
	return {
		...attempt,
		startedAt: entry?.startedAt ?? entry?.settledAt ?? EPOCH,
		settledAt: attempt.settled ? (entry?.settledAt ?? null) : null,
		ctx: entry?.ctx ?? null,
		recordIds: [...(entry?.ids ?? [])].sort(),
		tools: tools.get(attempt.started.callId) ?? null,
		replay: entry?.replay ?? null,
	};
}

/** Each route's transcript rebuilt from its requests' structure digests: all journaled, and the last one sent. */
interface ReplayRoutes {
	journaled: Map<string, string[]>;
	sent: Map<string, string[]>;
}
const replayRoutes = (): ReplayRoutes => ({ journaled: new Map(), sent: new Map() });

/**
 * A request with no `base` is a process's first on its route, so it replayed the transcript from the session file:
 * when its entries part from the last request the provider saw there before that request's last entry, the replay
 * sent a different prefix, named by the first entry that differs, `message[7]:tool`. Followed in journal order, the
 * order the runtime settled them in.
 */
function noteReplay(routes: ReplayRoutes, meta: Map<string, AttemptMeta>, record: TelemetryRecord): void {
	if (record.k !== "call.settled") return;
	const structure = record.data.cache.structure;
	if (!structure) return;
	const route = `${record.ctx.agent.id}\u0000${modelKey(record.data.connection)}`;
	const previous = routes.sent.get(route);
	const entries =
		structure.base === undefined
			? [...structure.entries]
			: [...(routes.journaled.get(route) ?? []).slice(0, structure.base), ...structure.entries];
	routes.journaled.set(route, entries);
	if (record.data.disposition === "never_sent") return;
	routes.sent.set(route, entries);
	if (structure.base !== undefined || previous === undefined) return;
	const index = previous.findIndex((entry, at) => entries[at] !== entry);
	if (index < 0 || index === previous.length - 1) return;
	const entry = entries[index] ?? previous[index] ?? "";
	const attempt = meta.get(record.data.attemptId);
	if (attempt) attempt.replay = `message[${index}]:${entry.slice(0, entry.indexOf(":"))}`;
}

function attemptsOf(records: readonly TelemetryRecord[], attempts: readonly FoldedAttempt[]): Attempt[] {
	const meta = new Map<string, AttemptMeta>();
	const tools = new Map<string, ToolSummary>();
	const routes = replayRoutes();
	for (const record of records) {
		noteMeta(meta, record);
		noteReplay(routes, meta, record);
		noteTool(tools, record);
	}
	return attempts.map((attempt) => attemptOf(attempt, meta.get(attempt.started.attemptId), tools)).sort(byStart);
}

const unavailable: JournalSource = { present: false, records: [], modes: [], skipped: 0, damaged: 0 };

/** A run journal reads the same until the live model swaps its source, so each source is folded once. */
const runAnalyses = new WeakMap<JournalSource, Run>();
export function analyzeRun(
	runId: string,
	source: JournalSource,
	reference?: TelemetryRecord,
	enqueuedTurnId?: string,
): Run {
	const turnId = reference?.ctx.turnId ?? enqueuedTurnId ?? null;
	const cached = runAnalyses.get(source);
	if (cached && cached.runId === runId && cached.reference === (reference ?? null) && cached.turnId === turnId)
		return cached;
	const fold = foldRunJournal(source.records, READ_MODEL_FOLD);
	const attempts = attemptsOf(source.records, fold.calls.attempts);
	let settled: Run["settled"] = null;
	let assessed: Run["assessed"] = null;
	let firstAt: string | null = null;
	let lastAt: string | null = null;
	for (const record of source.records) {
		if (firstAt === null || record.t < firstAt) firstAt = record.t;
		if (lastAt === null || record.t > lastAt) lastAt = record.t;
		if (record.k === "run.settled" && (!settled || record.t >= settled.at)) settled = { at: record.t, data: record.data };
		if (record.k === "evidence.assessed" && (!assessed || record.t >= assessed.at))
			assessed = { at: record.t, data: record.data };
	}
	const run: Run = {
		runId,
		source,
		reference: reference ?? null,
		fold,
		attempts,
		byAttempt: new Map(attempts.map((attempt) => [attempt.started.attemptId, attempt])),
		settled,
		assessed,
		firstAt,
		lastAt,
		sessionId: source.records[0]?.ctx.sessionId ?? reference?.ctx.sessionId ?? null,
		turnId,
		referencedAt: reference?.t ?? null,
		gap: !source.present || source.skipped > 0 || source.damaged > 0 || source.seeding ? 1 : 0,
	};
	runAnalyses.set(source, run);
	return run;
}

/** Fold one record into the growth state; returns the attempts it may have changed. */
function grow(growth: Growth, record: TelemetryRecord): readonly string[] {
	noteMeta(growth.meta, record);
	noteReplay(growth.replays, growth.meta, record);
	if (record.k === "call.started" || record.k === "call.settled") {
		const attempts = growth.callAttempts.get(record.data.callId) ?? new Set<string>();
		attempts.add(record.data.attemptId);
		growth.callAttempts.set(record.data.callId, attempts);
	}
	// A tool settles after the call that asked for it, so its record changes that call's attempts.
	const toolCall = noteTool(growth.tools, record);
	if (toolCall !== null) return [...(growth.callAttempts.get(toolCall) ?? [])];
	if ((record.k === "run.linked" || record.k === "call.linked") && !growth.references.has(record.data.runId))
		growth.references.set(record.data.runId, record);
	if (record.k === "run.enqueued" && record.ctx.turnId && !growth.enqueuedTurns.has(record.data.runId))
		growth.enqueuedTurns.set(record.data.runId, record.ctx.turnId);
	// A mode-filtered or research-cap gap is policy: only research or content kinds go uncaptured, never
	// accountability, so neither makes a total partial (#434, R10).
	if (record.k === "journal.gap" && !POLICY_GAPS.has(record.data.reason)) growth.gapRecord = true;
	return growth.folder.add(record);
}

function settleRuns(analysis: Analysis, runSources: ReadonlyMap<string, JournalSource>, gap: number): void {
	const growth = analysis.growth;
	analysis.gap = gap + (growth.gapRecord ? 1 : 0);
	const runIds = [...new Set([...growth.references.keys(), ...runSources.keys()])].sort();
	const turnOf = (runId: string, seen: Set<string>): string | undefined => {
		const turnId = growth.references.get(runId)?.ctx.turnId ?? growth.enqueuedTurns.get(runId);
		if (turnId !== undefined || seen.has(runId)) return turnId;
		seen.add(runId);
		// A retry or recovery run is enqueued in its own journal, so it inherits the turn that dispatched its parent.
		const parentRunId = runSources.get(runId)?.records.find((record) => record.ctx.parentRunId)?.ctx.parentRunId;
		return parentRunId === undefined ? undefined : turnOf(parentRunId, seen);
	};
	const runs = new Map<string, Run>();
	for (const runId of runIds)
		runs.set(
			runId,
			analyzeRun(runId, runSources.get(runId) ?? unavailable, growth.references.get(runId), turnOf(runId, new Set())),
		);
	analysis.runs = runs;
}

function buildAnalysis(
	sessionId: string,
	head: readonly TelemetryRecord[],
	tail: readonly (readonly TelemetryRecord[])[],
	runSources: ReadonlyMap<string, JournalSource>,
	gap: number,
	parent: SessionSource | null,
): Analysis {
	const growth: Growth = {
		folder: callJournalFolder(undefined, READ_MODEL_FOLD),
		meta: new Map(),
		replays: replayRoutes(),
		tools: new Map(),
		callAttempts: new Map(),
		references: new Map(),
		enqueuedTurns: new Map(),
		gapRecord: false,
		head,
		span: { first: null, last: null, lifecycle: null },
		tail: { records: new Set(), attempts: new Set(), runs: new Set() },
		parent,
	};
	for (const record of head) {
		grow(growth, record);
		noteSpan(growth.span, record);
	}
	for (const segment of tail)
		for (const record of segment) {
			grow(growth, record);
			growth.tail.records.add(record.id);
			if (record.k === "call.started" || record.k === "call.settled") growth.tail.attempts.add(record.data.attemptId);
			if (record.k === "run.linked" || record.k === "call.linked") growth.tail.runs.add(record.data.runId);
		}
	const attempts = growth.folder
		.attempts()
		.map((attempt) => attemptOf(attempt, growth.meta.get(attempt.started.attemptId), growth.tools))
		.sort(byStart);
	const analysis: Analysis = {
		sessionId,
		attempts,
		byAttempt: new Map(attempts.map((attempt) => [attempt.started.attemptId, attempt])),
		fold: { coverage: growth.folder.coverage },
		gap: 0,
		runs: new Map(),
		selections: new Map([["", selectionState(attempts, () => true)]]),
		cache: cacheState(attempts),
		roles: new Map(),
		latestMain: null,
		growth,
	};
	for (const attempt of attempts) noteAttempt(analysis, undefined, attempt);
	settleRuns(analysis, runSources, gap);
	return analysis;
}

/** Move the per-role counts and the main loop's latest call by one attempt changing. */
function noteAttempt(analysis: Analysis, before: Attempt | undefined, after: Attempt | undefined): void {
	const roles = analysis.roles;
	if (before) {
		const count = (roles.get(before.agent.role) ?? 0) - 1;
		if (count > 0) roles.set(before.agent.role, count);
		else roles.delete(before.agent.role);
	}
	if (after) roles.set(after.agent.role, (roles.get(after.agent.role) ?? 0) + 1);
	const latest = analysis.latestMain;
	if (before && before === latest) {
		analysis.latestMain = null;
		// A late tool record replaces the latest call with itself; only a call that stopped qualifying rescans.
		const kept =
			after?.agent.role === "main" &&
			invoked(after) &&
			after.settledAt !== null &&
			after.settledAt >= (before.settledAt ?? "");
		if (!kept) for (const attempt of analysis.attempts) if (attempt !== before) noteLatestMain(analysis, attempt);
	}
	if (after) noteLatestMain(analysis, after);
}

/** The latest settled main call, and of calls settled together the last in the read model's order. */
function noteLatestMain(analysis: Analysis, attempt: Attempt): void {
	const latest = analysis.latestMain;
	if (attempt.agent.role !== "main" || !invoked(attempt) || attempt.settledAt === null) return;
	if (
		!latest ||
		attempt.settledAt > (latest.settledAt ?? "") ||
		(attempt.settledAt === latest.settledAt && byStart(attempt, latest) >= 0)
	)
		analysis.latestMain = attempt;
}

function noteSpan(span: Growth["span"], record: TelemetryRecord): void {
	if (span.first === null || record.t < span.first) span.first = record.t;
	if (span.last === null || record.t > span.last) span.last = record.t;
	if (
		(record.k === "session.opened" || record.k === "session.resumed" || record.k === "session.closed") &&
		(!span.lifecycle || record.t >= span.lifecycle.t)
	)
		span.lifecycle = record;
}

export function latestLifecycleRecord(records: readonly TelemetryRecord[]): LifecycleRecord | null {
	const span: Growth["span"] = { first: null, last: null, lifecycle: null };
	for (const record of records) noteSpan(span, record);
	return span.lifecycle;
}

/**
 * Fold only what `head` appends to the records the analysis already holds, moving every running selection fold by
 * the attempts those records changed. False, with nothing changed, when `head` does not extend what was folded.
 */
function extendAnalysis(
	analysis: Analysis,
	head: readonly TelemetryRecord[],
	runSources: ReadonlyMap<string, JournalSource>,
	gap: number,
): boolean {
	const growth = analysis.growth;
	const folded = growth.head.length;
	if (head.length < folded) return false;
	for (let index = 0; index < folded; index += 1) if (head[index] !== growth.head[index]) return false;
	const tail = growth.tail;
	for (let index = folded; index < head.length; index += 1) {
		const record = head[index] as TelemetryRecord;
		if (
			tail.records.has(record.id) ||
			((record.k === "call.started" || record.k === "call.settled") && tail.attempts.has(record.data.attemptId)) ||
			((record.k === "run.linked" || record.k === "call.linked") && tail.runs.has(record.data.runId))
		)
			return false;
	}
	const touched = new Set<string>();
	for (let index = folded; index < head.length; index += 1) {
		const record = head[index] as TelemetryRecord;
		for (const attemptId of grow(growth, record)) touched.add(attemptId);
		noteSpan(growth.span, record);
	}
	growth.head = head;
	// A new call can move its route's engine floor, and with it which earlier calls a cold group holds.
	if (touched.size > 0)
		for (const key of analysis.selections.keys()) if (key.startsWith(COLD_SELECTION)) analysis.selections.delete(key);
	for (const attemptId of touched) {
		const before = analysis.byAttempt.get(attemptId);
		const folded = growth.folder.attempt(attemptId);
		const after = folded ? attemptOf(folded, growth.meta.get(attemptId), growth.tools) : undefined;
		if (after) analysis.byAttempt.set(attemptId, after);
		else analysis.byAttempt.delete(attemptId);
		for (const selection of analysis.selections.values()) updateSelection(selection, before, after);
		noteCache(analysis.cache, before, after);
		noteAttempt(analysis, before, after);
	}
	settleRuns(analysis, runSources, gap);
	return true;
}

const readGap = (journal: JournalSource) => (journal.skipped > 0 || journal.damaged > 0 || journal.seeding ? 1 : 0);

/**
 * Analyses keyed by the source they fold. A live source declared a continuation of an analyzed one takes that
 * analysis over and folds only its appended records; the older source re-folds from scratch if it is read again.
 */
const analyses = new WeakMap<SessionSource, Analysis>();
const lineages = new WeakMap<SessionSource, Analysis>();
const continuations = new WeakMap<
	SessionSource,
	{ own: SessionSource | undefined; lineage: SessionSource | undefined }
>();

/**
 * Declare `next` a later read of `previous`: the same session with its own journal grown only by appending, so
 * analyzing it folds just the appended records (#434 §11). The read model verifies the append before relying on it.
 */
export function continueSource(next: SessionSource, previous: SessionSource): void {
	const prior = continuations.get(previous);
	continuations.set(next, {
		own: analyses.has(previous) ? previous : prior?.own,
		lineage: lineages.has(previous) ? previous : prior?.lineage,
	});
}

export function analyze(source: SessionSource): Analysis {
	let analysis = analyses.get(source);
	if (analysis) return analysis;
	const gap = readGap(source.journal);
	const continuation = continuations.get(source);
	const base = continuation?.own;
	const prior = base ? analyses.get(base) : undefined;
	if (
		base &&
		prior &&
		prior.sessionId === source.sessionId &&
		extendAnalysis(prior, source.journal.records, source.runs, gap)
	) {
		analyses.delete(base);
		analysis = prior;
	} else analysis = buildAnalysis(source.sessionId, source.journal.records, [], source.runs, gap, null);
	if (continuation) continuation.own = undefined;
	analyses.set(source, analysis);
	return analysis;
}

/** A child's journal holds only its own calls; ancestors contribute theirs once, deduplicated by the fold (#434). */
export function analyzeLineage(source: SessionSource): Analysis {
	let analysis = lineages.get(source);
	if (analysis) return analysis;
	const tail: (readonly TelemetryRecord[])[] = [];
	const runs = new Map<string, JournalSource>();
	let gap = 0;
	for (let node: SessionSource | null = source, depth = 0; node && depth < 128; depth += 1) {
		const own = analyze(node);
		if (node !== source) tail.push(node.journal.records);
		for (const [runId, run] of own.runs) if (!runs.has(runId)) runs.set(runId, run.source);
		gap += own.gap;
		if (node.parent && !node.parent.source) gap += 1;
		node = node.parent?.source ?? null;
	}
	const parent = source.parent?.source ?? null;
	const continuation = continuations.get(source);
	const base = continuation?.lineage;
	const prior = base ? lineages.get(base) : undefined;
	if (
		base &&
		prior &&
		prior.sessionId === source.sessionId &&
		prior.growth.parent === parent &&
		extendAnalysis(prior, source.journal.records, runs, gap)
	) {
		lineages.delete(base);
		analysis = prior;
	} else analysis = buildAnalysis(source.sessionId, source.journal.records, tail, runs, gap, parent);
	if (continuation) continuation.lineage = undefined;
	lineages.set(source, analysis);
	return analysis;
}

// ---- running selection folds ----

/**
 * Group selections kept running besides the whole set. Every turn's receipt reads its own `turn` group, so an
 * unbounded cache grew per turn and every new attempt walked all of them.
 */
const SELECTION_CACHE_LIMIT = 64;

export function selectionOf(analysis: Analysis, group: { by: FactGroup; key: string } | undefined): SelectionState {
	const key = group ? `${group.by}\u0000${group.key}` : "";
	const selections = analysis.selections;
	let selection = selections.get(key);
	if (selection) {
		if (key !== "") {
			selections.delete(key);
			selections.set(key, selection);
		}
		return selection;
	}
	const matches = (attempt: Attempt) => (group ? attemptInGroup(attempt, group) : true);
	selection = selectionState(
		group ? groupAttempts(analysis.attempts, group, analysis.cache) : analysis.attempts,
		matches,
	);
	selections.set(key, selection);
	if (selections.size > SELECTION_CACHE_LIMIT + 1)
		for (const oldest of selections.keys())
			if (oldest !== "") {
				selections.delete(oldest);
				break;
			}
	return selection;
}

/** How many selections a source's own analysis keeps running, the whole set included. */
export function runningSelectionsForTesting(source: SessionSource): number {
	return analyze(source).selections.size;
}

export function unreadableAncestors(source: SessionSource): number {
	let count = 0;
	for (let node: SessionSource | null = source, depth = 0; node && depth < 128; depth += 1) {
		if (node.parent && !node.parent.source) count += 1;
		node = node.parent?.source ?? null;
	}
	return count;
}

// ---- selection ----

export function select(view: View, ref: ParsedFactRef): Selection | null {
	const group = ref.group;
	if ("repo" in view)
		return (ref.scope === "repo" || ref.scope === "own" || ref.scope === "runs") &&
			view.repo.owner === ref.owner &&
			!ref.attemptId
			? selectRepo(view.repo, group, ref.scope)
			: null;
	if (ref.scope === "repo") return null;
	// A process journal folds as a run's does: its calls are whole attempts with no session to split them by (#434).
	if ("process" in view || ref.scope === "process") {
		if (!("process" in view) || ref.scope !== "process" || view.process.runId !== ref.owner) return null;
		const owned = view.process;
		if (ref.attemptId) {
			const attempt = owned.byAttempt.get(ref.attemptId);
			return attempt ? { parts: [{ attempts: [attempt], gap: 0 }], attempt, describe: "one process attempt" } : null;
		}
		const attempts = group ? groupAttempts(owned.attempts, group) : owned.attempts;
		return {
			parts: [{ attempts, gap: owned.gap }],
			describe: `the process journal's attempts${group ? ` where ${group.by}=${group.key}` : ""}`,
		};
	}
	if (ref.scope === "run") {
		const run =
			"run" in view ? (view.run.runId === ref.owner ? view.run : undefined) : analyze(view.session).runs.get(ref.owner);
		if (!run) return null;
		if (ref.attemptId) {
			const attempt = run.byAttempt.get(ref.attemptId);
			return attempt ? { parts: [{ attempts: [attempt], gap: 0 }], attempt, describe: "one run attempt" } : null;
		}
		if (!group || (group.by === "role" && group.key === "worker"))
			return { parts: [{ run, gap: runGap(run) }], describe: "the run's journal fold (calls, or its reported aggregate)" };
		// An aggregate-only run is one contribution: it falls wholly in the group its reported target names, as a
		// session's report places it (#434).
		if (reportsAggregateOnly(run))
			return {
				parts: groupedRunParts(run, group),
				describe: `the run's reported aggregate where ${group.by}=${group.key}`,
			};
		// An aggregate over calls of its own, or a conflicting one, cannot be split by group; its share stays unknown (#434).
		const aggregate = run.fold.source === "calls" ? 0 : 1;
		return {
			parts: [{ attempts: groupAttempts(run.attempts, group), gap: run.gap + aggregate }],
			describe: `the run's attempts where ${group.by}=${group.key}`,
		};
	}
	if ("run" in view) return null;
	if (view.session.sessionId !== ref.owner) return null;
	const analysis = ref.scope === "lineage" ? analyzeLineage(view.session) : analyze(view.session);
	if (ref.attemptId) {
		if (ref.scope !== "own" && ref.scope !== "lineage") return null;
		const attempt = analysis.byAttempt.get(ref.attemptId);
		return attempt ? { parts: [{ attempts: [attempt], gap: 0 }], attempt, describe: "one attempt" } : null;
	}
	if (group?.by === "turns") {
		const keys = new Set(group.key === "-" ? [] : group.key.split(","));
		const parts: Part[] = [...keys].map((key) => {
			const selection = selectionOf(analysis, { by: "turn", key });
			return { attempts: selection.members, selection, gap: 0 };
		});
		if (parts[0]) parts[0].gap = analysis.gap;
		for (const run of analysis.runs.values()) if (keys.has(run.turnId ?? "-")) parts.push({ run, gap: runGap(run) });
		return { parts, describe: "the prompt's operator turns and referenced runs" };
	}
	const parts: Part[] = [];
	const described: string[] = [];
	if (ref.scope !== "runs") {
		const selection = selectionOf(analysis, group);
		parts.push({ attempts: selection.members, selection, gap: analysis.gap });
		described.push(`${ref.scope === "lineage" ? "the lineage's" : "the session's own"} attempts`);
	}
	if (ref.scope !== "own") {
		for (const run of analysis.runs.values()) parts.push(...groupedRunParts(run, group));
		described.push("each referenced run's journal fold");
	}
	return {
		parts,
		describe: `${described.join(" + ")}${group ? ` where ${group.by}=${group.key}` : ""}`,
	};
}

/**
 * Each session's own attempts and its runs, a run two sessions reference counted once, then the scope's own runs.
 * `own` keeps only the sessions' attempts and `runs` only the runs, the window's session and worker audiences.
 */
export function selectRepo(
	repo: RepoSource,
	group: { by: FactGroup; key: string } | undefined,
	scope: "repo" | "own" | "runs",
): Selection {
	if (group?.by === "session") {
		return selectRepo(
			{
				...repo,
				sessions: repo.sessions.filter((session) => session.sessionId === group.key),
				runs: new Map([...repo.runs].filter(([id, source]) => analyzeRun(id, source).sessionId === group.key)),
			},
			undefined,
			scope,
		);
	}
	const parts: Part[] = [];
	const counted = new Set<string>();
	const addRun = (run: Run) => {
		if (scope === "own" || counted.has(run.runId)) return;
		counted.add(run.runId);
		parts.push(...groupedRunParts(run, group));
	};
	for (const session of repo.sessions) {
		const analysis = analyze(session);
		if (scope !== "runs") {
			const selection = selectionOf(analysis, group);
			parts.push({ attempts: selection.members, selection, gap: analysis.gap });
		}
		for (const run of analysis.runs.values()) addRun(run);
	}
	if (scope !== "own")
		for (const [runId, source] of [...repo.runs].sort(([a], [b]) => a.localeCompare(b)))
			addRun(analyzeRun(runId, source));
	const described = [
		...(scope !== "runs" ? [`${renderCount(repo.sessions.length)} sessions' attempts`] : []),
		...(scope !== "own" ? ["each run's journal fold"] : []),
	];
	return { parts, describe: `${described.join(" + ")}${group ? ` where ${group.by}=${group.key}` : ""}` };
}

// ---- measurement ----

interface Measurement {
	quantity: Quantity;
	selection: Selection;
}

const latestContexts = new WeakMap<
	SessionSource,
	{ length: number; record: TelemetryRecord<"context.snapshotted"> | null }
>();
export function latestContext(source: SessionSource): TelemetryRecord<"context.snapshotted"> | null {
	const cached = latestContexts.get(source);
	if (cached?.length === source.journal.records.length) return cached.record;
	let latest: TelemetryRecord<"context.snapshotted"> | null = null;
	for (let index = source.journal.records.length - 1; index >= 0; index--) {
		const record = source.journal.records[index];
		if (record?.k === "context.snapshotted") {
			latest = record;
			break;
		}
	}
	latestContexts.set(source, { length: source.journal.records.length, record: latest });
	return latest;
}

function measure(view: View, ref: ParsedFactRef): Measurement | null {
	// A prompt's first token is its first main-agent response; other scopes take the earliest attempt below (#434).
	if (ref.metric === "firstToken" && "session" in view && ref.scope === "session") {
		if (ref.owner !== view.session.sessionId || ref.attemptId) return null;
		if (ref.group && ref.group.by !== "turns" && ref.group.by !== "turn") return null;
		const analysis = analyze(view.session);
		const turns = ref.group?.by === "turns" ? new Set(ref.group.key === "-" ? [] : ref.group.key.split(",")) : null;
		const first = analysis.attempts.find(
			(attempt) =>
				attempt.agent.role === "main" &&
				(turns ? turns.has(attempt.ctx?.turnId ?? "-") : !ref.group || attemptInGroup(attempt, ref.group)) &&
				(attempt.settled?.disposition === "settled" ||
					attempt.settled?.disposition === "settled_no_usage" ||
					attempt.settled?.stages.firstToken !== undefined),
		);
		// A missing earlier record could own the first response, so a journal gap cannot establish this fact (#434).
		const fact: Fact<number> =
			analysis.gap > 0 ? { kind: "unknown", reason: "writer-gap" } : first ? attemptFact(first, "ttft") : unobserved;
		return {
			quantity: { fact, display: display(ref.metric, fact, false), ref: factRef(ref) },
			selection: {
				parts: [{ attempts: first ? [first] : [], gap: analysis.gap }],
				describe: "the prompt's first main-agent response, excluding follow-up calls and worker runs",
			},
		};
	}
	if (ref.scope === "context") {
		if (
			!["contextUsed", "contextWindow", "contextFree", "contextReserve", "contextShare", "contextTokens"].includes(
				ref.metric,
			)
		)
			return null;
		if (!("session" in view) || view.session.sessionId !== ref.owner) return null;
		const snapshot = latestContext(view.session);
		const data = snapshot?.k === "context.snapshotted" ? snapshot.data : null;
		const category = ref.group?.by === "category" ? ref.group.key : null;
		const promptTokens = data?.reconciledTokens ?? data?.estimatedTokens;
		const tokens = data
			? category
				? data.categories[category as keyof typeof data.categories]
				: promptTokens === undefined
					? undefined
					: promptTokens + data.categories.streaming
			: undefined;
		const value = !data
			? undefined
			: ref.metric === "contextWindow"
				? data.window.effective
				: ref.metric === "contextFree"
					? data.categories.free
					: ref.metric === "contextReserve"
						? data.categories.reserve
						: ref.metric === "contextShare"
							? tokens === undefined || data.window.effective <= 0
								? undefined
								: (100 * tokens) / data.window.effective
							: tokens;
		const measured =
			data?.reconciledTokens !== undefined &&
			category === null &&
			(ref.metric === "contextUsed" || ref.metric === "contextShare");
		const fact: Fact<number> =
			value === undefined
				? unobserved
				: ref.metric === "contextWindow"
					? localCount(value)
					: measured && !category
						? { kind: "measured", value, source: "provider" }
						: { kind: "estimated", value, method: "chars/4" };
		return {
			quantity: {
				fact,
				display: renderFact(fact, ref.metric === "contextShare" ? "percent" : "count"),
				ref: factRef(ref),
			},
			selection: { parts: [], describe: "the latest journaled context snapshot" },
		};
	}

	if (ref.metric === "cacheShare") {
		const selection = select(view, ref);
		if (!selection) return null;
		const fact = shareFact(selectedShare(selection));
		return { quantity: { fact, display: display(ref.metric, fact, false), ref: factRef(ref) }, selection };
	}

	if (ref.metric === "harnessShare" || ref.metric === "callShare") {
		const base = ref.metric === "harnessShare" ? { ...ref, group: { by: "role" as const, key: "main" } } : ref;
		const selection = select(view, base);
		if (!selection) return null;
		const read = (metric: FactMetric, group = base.group) =>
			measure(view, { ...base, metric, ...(group ? { group } : {}) })?.quantity;
		const exact = (q: Quantity | undefined): number | null => {
			if (!q) return null;
			const f = q.fact;
			if ("kind" in f) return f.kind === "measured" ? f.value : null;
			return f.unknownCount === 0 && f.coverage.estimated === 0 ? f.measured : null;
		};
		let value: number | null = null;
		if (ref.metric === "harnessShare") {
			const values = ["harnessTime", "networkTime", "modelTime", "toolTime"].map((metric) =>
				exact(read(metric as FactMetric)),
			);
			if (values.every((part) => part !== null)) {
				const total = values.reduce<number>((sum, part) => sum + (part ?? 0), 0);
				if (total > 0) value = (100 * (values[0] ?? 0)) / total;
			}
		} else {
			const numerator = exact(read("calls"));
			const wholeRef = { ...ref, metric: "calls" as const };
			delete wholeRef.group;
			const denominator = exact(measure(view, wholeRef)?.quantity);
			// A call can fail over between models; overlapping groups do not partition a pie (#434).
			const groupParts = ref.group?.by === "model" || ref.group?.by === "connection" ? selection.parts : [];
			const selectedIds = new Set(
				groupParts.flatMap((part) => part.attempts ?? part.run?.attempts ?? []).map((attempt) => attempt.started.callId),
			);
			const all = select(view, wholeRef);
			const outside = all?.parts
				.flatMap((part) => part.attempts ?? part.run?.attempts ?? [])
				.some(
					(attempt) =>
						selectedIds.has(attempt.started.callId) && ref.group !== undefined && !attemptInGroup(attempt, ref.group),
				);
			if (!outside && numerator !== null && denominator !== null && denominator > 0)
				value = (100 * numerator) / denominator;
		}
		const fact: Fact<number> = value === null ? { kind: "unknown", reason: "not-observed" } : localCount(value);
		return { quantity: { fact, display: renderFact(fact, "percent"), ref: factRef(ref) }, selection };
	}

	const selection = select(view, ref);
	if (!selection) return null;
	const encoded = factRef(ref);
	if (ref.metric === "firstToken") {
		const fact = firstTokenFact(
			selection.attempt
				? [selection.attempt]
				: selection.parts.flatMap((part) => part.attempts ?? part.run?.attempts ?? []),
		);
		return { quantity: { fact, display: display("ttft", fact, false), ref: encoded }, selection };
	}
	const attempt = selection.attempt;
	if (attempt) {
		const metric = ref.metric;
		const fact: Fact<number> | FactSum = ATTEMPT_FACTS.has(metric)
			? attemptFact(attempt, metric)
			: attemptsSum([attempt], metric);
		// A cache-break bill names the rates it was priced by, which a free call's local zero depends on.
		const priced = metric === "breakUsd" ? attempt.settled?.cache.bill : attempt.settled?.pricing;
		const pricedBy = priced?.pricedBy;
		return {
			quantity: { fact, display: display(metric, fact, pricedBy === "free", pricedBy, priced?.freeRule), ref: encoded },
			selection,
		};
	}
	const sums = selection.parts.map((part) => partSum(part, ref.metric));
	const fact = sums.length === 1 && sums[0] ? sums[0] : sumFactSums(sums);
	const free = allFree(selection.parts);
	const agreement = free ? partsFreeRule(selection.parts) : undefined;
	return {
		quantity: {
			fact,
			display: display(ref.metric, fact, free, "none", agreement?.rule, agreement?.mixed),
			ref: encoded,
		},
		selection,
	};
}

/** Several turns read as one; see {@link turnsSum}. */
export interface TurnsSum {
	fact: FactSum;
	display: string;
	/** Every priced call among the turns was free, which the cost display's free claim rests on. */
	free: boolean;
	/** The free rule every one of those calls states, when they agree. */
	freeRule?: FreeRule;
	/** True only when two or more different recorded free rules appeared among the turns. */
	freeRuleMixed?: boolean;
}

/**
 * Several of a session's operator turns read as one, such as the turns one ACP prompt ran: each turn's own attempts
 * and the runs it referenced, the session's read gap counted once. One turn sums exactly as its `@turn=` quantity
 * does. Prompt quantities name this same selection with the `turns` group (#434 §11.3).
 */
export function turnsSum(source: SessionSource, turnIds: readonly string[], metric: FactMetric): TurnsSum {
	const analysis = analyze(source);
	const keys = new Set(turnIds);
	const parts: Part[] = [];
	for (const key of keys) {
		const selection = selectionOf(analysis, { by: "turn", key });
		parts.push({ attempts: selection.members, selection, gap: 0 });
	}
	for (const run of analysis.runs.values()) if (keys.has(run.turnId ?? "-")) parts.push({ run, gap: runGap(run) });
	const fact = withGap(sumFactSums(parts.map((part) => partSum(part, metric))), keys.size > 0 ? analysis.gap : 0);
	const free = allFree(parts);
	const agreement = free ? partsFreeRule(parts) : undefined;
	return {
		fact,
		display: display(metric, fact, free, "none", agreement?.rule, agreement?.mixed),
		...freeClaim(free, agreement),
	};
}

/**
 * Some of a session's attempts read as one, such as the calls one agent segment of a headless run made, or a visit's
 * calls with its workers'. An id resolves among the session's own attempts, then its referenced runs'; a run that gave
 * one adds its own read gap. An id no journal holds yet is one unknown contribution, so the sum is partial rather than
 * short (#434).
 */
export function attemptsTotal(
	source: SessionSource,
	attemptIds: readonly string[],
	metric: FactMetric,
	scope: "session" | "lineage" = "session",
): TurnsSum {
	const analysis = scope === "lineage" ? analyzeLineage(source) : analyze(source);
	const wanted = new Set(attemptIds);
	const attempts = analysis.attempts.filter((attempt) => wanted.has(attempt.started.attemptId));
	const found = new Set(attempts.map((attempt) => attempt.started.attemptId));
	let runsGap = 0;
	for (const run of analysis.runs.values()) {
		const before = attempts.length;
		for (const attempt of run.attempts)
			if (wanted.has(attempt.started.attemptId) && !found.has(attempt.started.attemptId)) {
				found.add(attempt.started.attemptId);
				attempts.push(attempt);
			}
		if (attempts.length > before) runsGap += runGap(run);
	}
	const missing = wanted.size - found.size;
	const fact = withGap(attemptsSum(attempts, metric), missing + runsGap + (wanted.size > 0 ? analysis.gap : 0));
	const part: Part = { attempts, gap: 0 };
	const free = allFree([part]);
	const agreement = free ? partsFreeRule([part]) : undefined;
	return {
		fact,
		display: display(metric, fact, free, "none", agreement?.rule, agreement?.mixed),
		...freeClaim(free, agreement),
	};
}

export function quantity(view: View, ref: ParsedFactRef): Quantity {
	const measured = measure(view, ref);
	if (!measured) throw new Error(`read model cannot resolve its own reference ${factRef(ref)}`);
	return measured.quantity;
}

// ---- DTO builders ----

/** One quantity by reference, measured exactly as every DTO measures it; null when the source cannot see the ref. */
/** Fold a source now, so the first reader after a live seed finds its analysis built (#434 §11). */
export function prepareSource(source: SessionSource): void {
	analyze(source);
	if (source.parent) analyzeLineage(source);
}

export function quantityOf(ref: FactRef, source: SessionSource): Quantity | null {
	const parsed = parseFactRef(ref);
	return parsed ? (measure({ session: source }, parsed)?.quantity ?? null) : null;
}

const EXPLAIN_CAP = 500;

/** Resolve a reference against a session (any scope it can see) or a standalone run. */
export function explain(
	ref: FactRef,
	source: { session: SessionSource } | { runId: string; run: JournalSource } | { repo: RepoSource },
	options: ReadOptions = {},
): ExplanationV1 | null {
	const parsed = parseFactRef(ref);
	if (!parsed) return null;
	const view: View =
		"session" in source
			? { session: source.session }
			: "repo" in source
				? { repo: source.repo }
				: { run: analyzeRun(source.runId, source.run) };
	const measured = measure(view, parsed);
	if (!measured) return null;
	const attempts = measured.selection.parts.flatMap((part) => part.attempts ?? part.run?.attempts ?? []);
	const runIds = measured.selection.parts.flatMap((part) => (part.run ? [part.run.runId] : []));
	const gaps = measured.selection.parts.reduce(
		(total, part) => total + part.gap + (part.run && !part.run.source.present ? 1 : 0),
		0,
	);
	const contextRecord = parsed.scope === "context" && "session" in source ? latestContext(source.session) : null;
	const listed = attempts.slice(0, EXPLAIN_CAP);
	return {
		...header(options),
		kind: "explanation",
		ref: factRef(parsed),
		value: measured.quantity,
		coverage: renderCoverage(measured.quantity.fact),
		rule: `${RULES[parsed.metric]} over ${measured.selection.describe}; ${
			parsed.metric === "firstToken"
				? "never_sent attempts are excluded (R2); missing timing or an unreadable journal keeps the value unknown"
				: "a never_sent attempt contributes nothing (R2), and unknown, unsettled or unreadable contributions keep the sum partial"
		}${gaps > 0 ? ` (${renderCount(gaps)} unreadable or unattributed ${gaps === 1 ? "source" : "sources"})` : ""}`,
		from: {
			callIds: [...new Set(listed.map((attempt) => attempt.started.callId))].sort() as ExplanationV1["from"]["callIds"],
			attemptIds: listed.map((attempt) => attempt.started.attemptId).sort() as ExplanationV1["from"]["attemptIds"],
			runIds: [...new Set(runIds)].sort(),
			recordIds: [
				...new Set([...listed.flatMap((attempt) => attempt.recordIds), ...(contextRecord ? [contextRecord.id] : [])]),
			].sort(),
			omitted: attempts.length - listed.length,
		},
	};
}
