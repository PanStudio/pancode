// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { TelemetryContext } from "../../../core/telemetry/context.js";
import type { FactGroup } from "../../../core/telemetry/dto-refs.js";
import type { TelemetryRecord } from "../../../core/telemetry/envelope.js";
import { countsAsToolCall } from "../../../core/telemetry/tool-schemas.js";
import {
	type CallJournalFolder,
	callJournalFolder,
	type FoldedAttempt,
	foldRunJournal,
	type JournalFold,
} from "../folds.js";
import type { JournalSource, SessionSource } from "../read-model-sources.js";
import { type CacheState, COLD_SELECTION, cacheState, noteCache } from "./cache-state.js";
import {
	type Attempt,
	BOOKKEEPING_TOOLS,
	byStart,
	EPOCH,
	edit,
	invoked,
	type LifecycleRecord,
	modelKey,
	POLICY_GAPS,
	READ_MODEL_FOLD,
	type Run,
	type ToolSummary,
} from "./primitives.js";
import { attemptInGroup, groupAttempts, type SelectionState, selectionState, updateSelection } from "./selections.js";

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
	/** Attempts grouped by their raw `ctx?.turnId`, each bucket kept in `byStart` order. */
	byTurn: Map<string | undefined, Attempt[]>;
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
	const ref = reference ?? null;
	const turnId = reference?.ctx.turnId ?? enqueuedTurnId ?? null;
	const cached = runAnalyses.get(source);
	if (cached && cached.runId === runId) {
		if (cached.reference === ref && cached.turnId === turnId) return cached;
		return {
			...cached,
			reference: ref,
			sessionId: source.records[0]?.ctx.sessionId ?? reference?.ctx.sessionId ?? null,
			turnId,
			referencedAt: reference?.t ?? null,
		};
	}
	const fold = foldRunJournal(source.records, READ_MODEL_FOLD);
	const attempts = attemptsOf(source.records, fold.calls.attempts);
	let settled: Run["settled"] = null;
	let assessed: Run["assessed"] = null;
	let firstAt: string | null = null;
	let lastAt: string | null = null;
	let hostFirstAt: string | null = null;
	let hostLastAt: string | null = null;
	for (const record of source.records) {
		if (firstAt === null || record.t < firstAt) firstAt = record.t;
		if (lastAt === null || record.t > lastAt) lastAt = record.t;
		if (record.origin === undefined) {
			if (hostFirstAt === null || record.t < hostFirstAt) hostFirstAt = record.t;
			if (hostLastAt === null || record.t > hostLastAt) hostLastAt = record.t;
		}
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
		firstAt: hostFirstAt ?? firstAt,
		lastAt: hostLastAt ?? lastAt,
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
	const byTurn = new Map<string | undefined, Attempt[]>();
	for (const attempt of attempts) {
		const key = attempt.ctx?.turnId;
		const bucket = byTurn.get(key);
		if (bucket) bucket.push(attempt);
		else byTurn.set(key, [attempt]);
	}
	const analysis: Analysis = {
		sessionId,
		attempts,
		byAttempt: new Map(attempts.map((attempt) => [attempt.started.attemptId, attempt])),
		byTurn,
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

/** Keep `byTurn` in `byStart` order as one attempt is inserted, updated or removed, dropping empty buckets. */
function noteTurn(
	byTurn: Map<string | undefined, Attempt[]>,
	before: Attempt | undefined,
	after: Attempt | undefined,
): void {
	const beforeKey = before?.ctx?.turnId;
	const afterKey = after?.ctx?.turnId;
	if (before && after && beforeKey === afterKey) {
		const bucket = byTurn.get(afterKey);
		if (bucket) edit(bucket, byStart, before, after);
		else byTurn.set(afterKey, [after]);
		return;
	}
	if (before) {
		const bucket = byTurn.get(beforeKey);
		if (bucket) {
			edit(bucket, byStart, before, undefined);
			if (bucket.length === 0) byTurn.delete(beforeKey);
		}
	}
	if (after) {
		const bucket = byTurn.get(afterKey);
		if (bucket) edit(bucket, byStart, undefined, after);
		else byTurn.set(afterKey, [after]);
	}
}

const EMPTY_ATTEMPTS: readonly Attempt[] = [];

/** Merge two or more `byStart`-sorted buckets into one new `byStart`-sorted array. */
function mergeBuckets(buckets: readonly (readonly Attempt[])[]): Attempt[] {
	if (buckets.length === 2) {
		const left = buckets[0] as readonly Attempt[];
		const right = buckets[1] as readonly Attempt[];
		const merged: Attempt[] = [];
		let i = 0;
		let j = 0;
		while (i < left.length && j < right.length) {
			const a = left[i] as Attempt;
			const b = right[j] as Attempt;
			if (byStart(a, b) <= 0) {
				merged.push(a);
				i += 1;
			} else {
				merged.push(b);
				j += 1;
			}
		}
		while (i < left.length) merged.push(left[i++] as Attempt);
		while (j < right.length) merged.push(right[j++] as Attempt);
		return merged;
	}
	let total = 0;
	for (const bucket of buckets) total += bucket.length;
	const merged = new Array<Attempt>(total);
	let offset = 0;
	for (const bucket of buckets) {
		for (let index = 0; index < bucket.length; index += 1) merged[offset++] = bucket[index] as Attempt;
	}
	return merged.sort(byStart);
}

function collectTurnBuckets(
	byTurn: ReadonlyMap<string | undefined, readonly Attempt[]>,
	keys: readonly string[],
	missingAlias: "" | "-",
): readonly Attempt[] {
	if (keys.length === 0) return EMPTY_ATTEMPTS;
	if (keys.length === 1) {
		const only = keys[0] as string;
		if (only !== missingAlias) return byTurn.get(only) ?? EMPTY_ATTEMPTS;
		const literal = byTurn.get(missingAlias);
		const missing = byTurn.get(undefined);
		if (!literal) return missing ?? EMPTY_ATTEMPTS;
		if (!missing) return literal;
		return mergeBuckets([literal, missing]);
	}
	const seen = new Set<string | undefined>();
	const buckets: (readonly Attempt[])[] = [];
	const take = (key: string | undefined): void => {
		if (seen.has(key)) return;
		seen.add(key);
		const bucket = byTurn.get(key);
		if (bucket) buckets.push(bucket);
	};
	for (const key of keys) {
		take(key);
		if (key === missingAlias) take(undefined);
	}
	if (buckets.length === 0) return EMPTY_ATTEMPTS;
	if (buckets.length === 1) return buckets[0] as readonly Attempt[];
	return mergeBuckets(buckets);
}

/**
 * Attempts whose `ctx?.turnId ?? ""` is in `turnIds`, in `byStart` order (matching `matches()`).
 * Callers must treat the returned array as read-only.
 */
export function attemptsForTurnIds(analysis: Analysis, turnIds: readonly string[]): readonly Attempt[] {
	return collectTurnBuckets(analysis.byTurn, turnIds, "");
}

/**
 * Attempts whose `ctx?.turnId ?? "-"` is in `keys`, in `byStart` order (matching `attemptInGroup("turn")`).
 * Callers must treat the returned array as read-only.
 */
export function attemptsForTurnKeys(analysis: Analysis, keys: readonly string[]): readonly Attempt[] {
	return collectTurnBuckets(analysis.byTurn, keys, "-");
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
 * `appended` skips the prefix check for a caller that knows `head` only grew by appending.
 */
function extendAnalysis(
	analysis: Analysis,
	head: readonly TelemetryRecord[],
	runSources: ReadonlyMap<string, JournalSource>,
	gap: number,
	appended: boolean,
): boolean {
	const growth = analysis.growth;
	const folded = growth.head.length;
	if (head.length < folded) return false;
	if (!appended) for (let index = 0; index < folded; index += 1) if (head[index] !== growth.head[index]) return false;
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
		noteTurn(analysis.byTurn, before, after);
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

interface Continuation {
	own: SessionSource | undefined;
	lineage: SessionSource | undefined;
	/** Whether every read from `own` (`lineage`) to this one was declared an append, so its prefix needs no check. */
	ownAppended: boolean;
	lineageAppended: boolean;
}
const continuations = new WeakMap<SessionSource, Continuation>();

/**
 * Declare `next` a later read of `previous`: the same session with its own journal grown only by appending, so
 * analyzing it folds just the appended records (#434 §11). The read model verifies the append before relying on it,
 * unless `appended` says the caller knows `next`'s records extend `previous`'s, the same objects in the same order.
 */
export function continueSource(next: SessionSource, previous: SessionSource, appended = false): void {
	const prior = continuations.get(previous);
	continuations.set(next, {
		own: analyses.has(previous) ? previous : prior?.own,
		lineage: lineages.has(previous) ? previous : prior?.lineage,
		ownAppended: appended && (analyses.has(previous) || prior?.ownAppended === true),
		lineageAppended: appended && (lineages.has(previous) || prior?.lineageAppended === true),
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
		extendAnalysis(prior, source.journal.records, source.runs, gap, continuation?.ownAppended === true)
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
		extendAnalysis(prior, source.journal.records, runs, gap, continuation?.lineageAppended === true)
	) {
		lineages.delete(base);
		analysis = prior;
	} else analysis = buildAnalysis(source.sessionId, source.journal.records, tail, runs, gap, parent);
	if (continuation) continuation.lineage = undefined;
	lineages.set(source, analysis);
	return analysis;
}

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
	const members =
		group === undefined
			? analysis.attempts
			: group.by === "turn"
				? [...attemptsForTurnKeys(analysis, [group.key])]
				: groupAttempts(analysis.attempts, group, analysis.cache);
	selection = selectionState(members, matches);
	selections.set(key, selection);
	if (selections.size > SELECTION_CACHE_LIMIT + 1)
		for (const oldest of selections.keys())
			if (oldest !== "") {
				selections.delete(oldest);
				break;
			}
	return selection;
}

export function unreadableAncestors(source: SessionSource): number {
	let count = 0;
	for (let node: SessionSource | null = source, depth = 0; node && depth < 128; depth += 1) {
		if (node.parent && !node.parent.source) count += 1;
		node = node.parent?.source ?? null;
	}
	return count;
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

/** One quantity by reference, measured exactly as every DTO measures it; null when the source cannot see the ref. */
/** Fold a source now, so the first reader after a live seed finds its analysis built (#434 §11). */
export function prepareSource(source: SessionSource): void {
	analyze(source);
	if (source.parent) analyzeLineage(source);
}
