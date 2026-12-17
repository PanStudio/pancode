// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { ExplanationV1 } from "../../core/telemetry/dto.js";
import type { Quantity } from "../../core/telemetry/dto-quantities.js";
import {
	type FactGroup,
	type FactMetric,
	type FactRef,
	factRef,
	type ParsedFactRef,
	parseFactRef,
} from "../../core/telemetry/dto-refs.js";
import type { Fact, FactSum } from "../../core/telemetry/fact.js";
import { type FreeRule, freeClaim, sumFactSums } from "../../core/telemetry/pricing.js";
import { renderCount, renderCoverage, renderFact } from "../../core/telemetry/render.js";
import {
	analyze,
	analyzeLineage,
	analyzeRun,
	attemptsForTurnKeys,
	latestContext,
	selectionOf,
} from "./read-model/analysis.js";
import { shareFact } from "./read-model/cache-state.js";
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
	header,
	localCount,
	type Run,
	reportsAggregateOnly,
	runGap,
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
	selectedShare,
} from "./read-model/selections.js";
import type { JournalSource, ReadOptions, RepoSource, SessionSource } from "./read-model-sources.js";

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
			parts: [
				{
					attempts: groupAttempts(run.attempts, group, undefined, { includeAllRoles: true }),
					gap: run.gap + aggregate,
				},
			],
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

function measure(view: View, ref: ParsedFactRef): Measurement | null {
	// A prompt's first token is its first main-agent response; other scopes take the earliest attempt below (#434).
	if (ref.metric === "firstToken" && "session" in view && ref.scope === "session") {
		if (ref.owner !== view.session.sessionId || ref.attemptId) return null;
		if (ref.group && ref.group.by !== "turns" && ref.group.by !== "turn") return null;
		const analysis = analyze(view.session);
		const candidates =
			ref.group === undefined
				? analysis.attempts
				: ref.group.by === "turn"
					? attemptsForTurnKeys(analysis, [ref.group.key])
					: attemptsForTurnKeys(analysis, ref.group.key === "-" ? [] : ref.group.key.split(","));
		const first = candidates.find(
			(attempt) =>
				attempt.agent.role === "main" &&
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
