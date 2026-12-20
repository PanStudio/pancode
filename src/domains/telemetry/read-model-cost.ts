// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type { CallFilter, CostReportV1, SessionTelemetryV1 } from "../../core/telemetry/dto.js";
import type { Quantity } from "../../core/telemetry/dto-quantities.js";
import type { FactMetric, ParsedFactRef } from "../../core/telemetry/dto-refs.js";
import {
	callEconomicsOf,
	type EconomyProjection,
	type EconomyQuantities,
	runEconomicsOf,
} from "../../core/telemetry/economy.js";
import type { FactSum } from "../../core/telemetry/fact.js";
import {
	type FreeRule,
	type FreeRuleAgreement,
	freeClaim,
	type PricingSum,
	sumFactSums,
	sumFacts,
} from "../../core/telemetry/pricing.js";
import { renderCount, renderCountSum, renderPricingSum } from "../../core/telemetry/render.js";
import type { CallSettled } from "../../core/telemetry/schemas.js";
import type { PricedSpendRow, TelemetryView } from "./contract.js";
import { type EconomyContribution, type EconomyFoldOptions, foldEconomy } from "./economy-fold.js";
import { analyze, analyzeRun } from "./read-model/analysis.js";
import {
	type Attempt,
	header,
	invoked,
	modelKey,
	type Run,
	reportsAggregateOnly,
	runConnectionKey,
	runGap,
	runModelKey,
	type View,
} from "./read-model/primitives.js";
import type { Part } from "./read-model/selections.js";
import { quantity, select, selectRepo } from "./read-model.js";
import {
	matches,
	pricedByCounts,
	runAttemptsMatching,
	sessionAttemptsMatching,
	tokenQuantities,
} from "./read-model-reports.js";
import type { JournalSource, ReadOptions, RepoSource, SessionSource } from "./read-model-sources.js";

type GroupBy = CostReportV1["groupBy"];
function groupKeys(runs: readonly Run[], attempts: readonly Attempt[], by: GroupBy): string[] {
	const keys = new Set<string>();
	for (const attempt of attempts)
		keys.add(
			by === "role"
				? attempt.agent.role
				: by === "model"
					? modelKey(attempt.settled?.connection ?? attempt.started.connection)
					: by === "connection"
						? (attempt.settled?.connection ?? attempt.started.connection).connectionId
						: (attempt.ctx?.turnId ?? "-"),
		);
	for (const run of runs) {
		if ((by === "model" || by === "connection") && run.fold.source === "calls") {
			for (const key of groupKeys([], run.attempts, by)) keys.add(key);
		} else {
			keys.add(
				by === "role"
					? "worker"
					: by === "model"
						? runModelKey(run)
						: by === "connection"
							? runConnectionKey(run)
							: (run.turnId ?? "-"),
			);
		}
	}
	return [...keys].sort();
}

function costGroups(view: View, base: Omit<ParsedFactRef, "metric">, keys: readonly string[], by: GroupBy) {
	// A session or repository window splits into its own calls and its worker runs; one run is all worker spend.
	const split = by !== "role" && (base.scope === "session" || base.scope === "repo");
	return keys.map((key) => {
		const ref = (metric: FactMetric, scope = base.scope): ParsedFactRef => ({
			...base,
			scope,
			metric,
			group: { by, key },
		});
		const share = (scope: "own" | "runs") => ({
			calls: quantity(view, ref("calls", scope)),
			tokens: quantity(view, ref("total", scope)),
			usd: quantity(view, ref("usd", scope)),
		});
		return {
			key,
			callShare: quantity(view, ref("callShare")),
			calls: quantity(view, ref("calls")),
			tokens: quantity(view, ref("total")),
			tokenFields: tokenQuantities(view, { ...base, group: { by, key } }),
			cacheShare: quantity(view, ref("cacheShare")),
			usd: quantity(view, ref("usd")),
			pricedBy: pricedByCounts(select(view, ref("usd"))?.parts ?? []),
			audience: split ? { session: share("own"), worker: share("runs") } : null,
		};
	});
}

/** A cost report's read options: the header's clock and the declared funding pools its economy adds fees for. */
type CostReadOptions = ReadOptions & EconomyFoldOptions;

const costTotal = (
	view: View,
	base: Omit<ParsedFactRef, "metric">,
	parts: readonly Part[] = select(view, { ...base, metric: "usd" })?.parts ?? [],
) => ({
	calls: quantity(view, { ...base, metric: "calls" }),
	tokens: quantity(view, { ...base, metric: "total" }),
	usd: quantity(view, { ...base, metric: "usd" }),
	pricedBy: pricedByCounts(parts),
});

export function costReport(
	source: SessionSource,
	groupBy: GroupBy = "role",
	options: CostReadOptions = {},
): CostReportV1 {
	const view: View = { session: source };
	const analysis = analyze(source);
	const base = { scope: "session" as const, owner: source.sessionId };
	return {
		...header(options),
		kind: "cost",
		scope: { sessionId: source.sessionId },
		groupBy,
		total: costTotal(view, base),
		groups: costGroups(view, base, groupKeys([...analysis.runs.values()], analysis.attempts, groupBy), groupBy),
		economy: economyReport(source, economyOptions(options)),
	};
}

const economyOptions = (options: CostReadOptions): EconomyFoldOptions => ({
	...(options.pools ? { pools: options.pools } : {}),
	...(options.window ? { window: options.window } : {}),
});

/** One cost report across a repository's sessions and runs over a window (#434 §11.1); refs use the `repo` scope. */
export function repoCostReport(
	repo: RepoSource,
	scope: { repo: string; days: number },
	groupBy: GroupBy = "role",
	options: CostReadOptions = {},
): CostReportV1 {
	const view: View = { repo };
	const base = { scope: "repo" as const, owner: repo.owner };
	const attempts = repo.sessions.flatMap((session) => analyze(session).attempts);
	const runs = new Map<string, Run>();
	for (const session of repo.sessions)
		for (const run of analyze(session).runs.values()) if (!runs.has(run.runId)) runs.set(run.runId, run);
	for (const [runId, source] of repo.runs) if (!runs.has(runId)) runs.set(runId, analyzeRun(runId, source));
	return {
		...header(options),
		kind: "cost",
		scope: { repo: scope.repo, days: scope.days },
		groupBy,
		total: costTotal(view, base),
		groups: costGroups(view, base, groupKeys([...runs.values()], attempts, groupBy), groupBy),
		economy: economyReport(repo, economyOptions(options)),
	};
}

/**
 * A fleet root's spend: its own scope and each step run it settled, folded as a repository window folds its runs. A
 * root settles no run of its own, so the root's scope alone reads as zero calls (collectives finding 4/5).
 */
export function fleetRootCostReport(
	rootId: string,
	runs: ReadonlyMap<string, JournalSource>,
	groupBy: GroupBy = "model",
	options: CostReadOptions = {},
): CostReportV1 {
	return {
		...repoCostReport({ owner: rootId, sessions: [], runs }, { repo: rootId, days: 1 }, groupBy, options),
		scope: { fleetRootId: rootId, runIds: [...runs.keys()] },
	};
}

// ---- economics (token economy S10) ----

const runContribution = (run: Run, economics: EconomyContribution["economics"]): EconomyContribution => ({
	ref: { kind: "run", runId: run.runId },
	at: run.settled?.data.endedAt ?? run.lastAt,
	settled: run.settled !== undefined,
	economics,
	cut: { role: "worker", model: runModelKey(run), connection: runConnectionKey(run) },
});

function attemptContribution(attempt: Attempt): EconomyContribution {
	const connection = attempt.settled?.connection ?? attempt.started.connection;
	return {
		ref: { kind: "attempt", attemptId: attempt.started.attemptId, callId: attempt.started.callId },
		at: attempt.settledAt ?? attempt.startedAt,
		settled: attempt.settled !== null,
		economics: callEconomicsOf(attempt.settled),
		...(attempt.settled?.billing ? { reportedNanoAiu: attempt.settled.billing.nanoAiu } : {}),
		cut: { role: attempt.agent.role, model: modelKey(connection), connection: connection.connectionId },
	};
}

/**
 * The contributions a selection counts, each once: an attempt's settlement; a run folded from its calls as those
 * calls; a run that reported an aggregate as its settled economics in place of its constituents (so its fees and energy
 * are not repeated), or, with none recorded or its calls contradicting it, its visible constituents plus one
 * not-captured share for the rest. A run whose calls were already counted adds nothing; a missing journal or an unreadable stretch of one is an
 * unobserved share.
 */
function economyContributions(parts: readonly Part[]): EconomyContribution[] {
	const counted = new Set<string>();
	for (const part of parts)
		for (const attempt of part.attempts ?? (part.run?.fold.source === "calls" ? part.run.attempts : []))
			counted.add(attempt.started.callId);
	const contributions: EconomyContribution[] = [];
	parts.forEach((part, index) => {
		for (let gap = 0; gap < part.gap; gap += 1)
			contributions.push({
				ref: { kind: "gap", scope: `${part.run ? `run:${part.run.runId}` : `part:${index}`}:${gap}` },
				at: null,
				settled: false,
				economics: callEconomicsOf(null),
				cut: { role: "unknown", model: "unknown", connection: "unknown" },
			});
		const run = part.run;
		if (!run) {
			contributions.push(...(part.attempts ?? []).map(attemptContribution));
			return;
		}
		if (!run.source.present) {
			contributions.push(runContribution(run, callEconomicsOf(null)));
			return;
		}
		if (run.fold.source === "calls") {
			contributions.push(...run.attempts.map(attemptContribution));
			return;
		}
		// A settlement its own calls contradict is not trusted as an aggregate: its calls count, and the rest is unknown.
		const recorded = run.fold.source === "conflict" ? undefined : run.settled?.data.economics;
		const callIds = run.settled?.data.callIds ?? [];
		if (callIds.length > 0 && callIds.every((callId) => counted.has(callId))) return;
		if (recorded && !callIds.some((callId) => counted.has(callId))) {
			contributions.push(runContribution(run, recorded));
			return;
		}
		contributions.push(...run.attempts.map(attemptContribution), runContribution(run, runEconomicsOf({})));
	});
	return contributions;
}

/**
 * The one economics projection (token economy S10) over a session's own attempts and its runs, or a repository
 * window's: every surface that shows a charge, credits, energy, an API equivalent or a fee reads it here.
 */
export function economyReport(
	source: SessionSource | RepoSource,
	options: EconomyFoldOptions = {},
	filter?: CallFilter,
): EconomyProjection {
	// A call filter reads the attempts `callRecords` does, so a run's usage and economics fold one set.
	if (filter !== undefined && !("owner" in source)) {
		const analysis = analyze(source);
		// A run filter reads that referenced run's calls alone, whatever role its journal gave them.
		const run = filter.runId === undefined ? undefined : analysis.runs.get(filter.runId);
		const attempts =
			filter.runId !== undefined
				? (run?.attempts.filter((attempt) => matches(attempt, filter)) ?? [])
				: [
						...sessionAttemptsMatching(analysis, filter),
						...runAttemptsMatching(analysis, filter).map(({ attempt }) => attempt),
					];
		return foldEconomy(attempts.map(attemptContribution), options);
	}
	const selection =
		"owner" in source
			? selectRepo(source, undefined, "repo")
			: select({ session: source }, { scope: "session", owner: source.sessionId, metric: "usd" });
	return foldEconomy(economyContributions(selection?.parts ?? []), options);
}

/** Per-group economy totals folded from the exact selection each `CostReportV1` group summed, for text credit fallback. */
export function groupCostEconomy(
	target:
		| { kind: "session"; source: SessionSource }
		| { kind: "repo"; source: RepoSource }
		| { kind: "run"; runId: string; source: JournalSource },
	groupBy: GroupBy,
	keys: readonly string[],
	options: EconomyFoldOptions = {},
): Map<string, EconomyQuantities> {
	if (keys.length === 0) return new Map();
	const [view, base]: [View, Omit<ParsedFactRef, "metric">] =
		target.kind === "repo"
			? [{ repo: target.source }, { scope: "repo", owner: target.source.owner }]
			: target.kind === "session"
				? [{ session: target.source }, { scope: "session", owner: target.source.sessionId }]
				: [{ run: analyzeRun(target.runId, target.source) }, { scope: "run", owner: target.runId }];
	return new Map(
		keys.map((key) => {
			const selection = select(view, { ...base, metric: "usd", group: { by: groupBy, key } });
			return [key, foldEconomy(economyContributions(selection?.parts ?? []), options).total];
		}),
	);
}

/** A token field over many runs, each run's calls its contributions (#434 §11.3). */
interface RunsTotal {
	/** The known part. */
	known: number;
	/** Contributions that left the field unknown. */
	unknownRuns: number;
	display: string;
}

/**
 * A token field over runs the read model holds no journal fold for, such as the run ledger `fleet status` lists, where
 * reading every run journal costs seconds. Each run's sum over its calls is added as it is, so an unknown call leaves
 * the total a lower bound beside the count of such contributions, never a sum that took it for zero.
 */
export function runsTotal(sums: readonly FactSum[]): RunsTotal {
	const sum = sumFactSums(sums);
	return { known: sum.measured + sum.estimated, unknownRuns: sum.unknownCount, display: renderCountSum(sum, "run") };
}

/**
 * A cost over runs the read model holds no journal fold for, each run's priced sum added as it is, worded by the
 * canonical renderer: an estimated part marks the whole `~`, and an unpriced call leaves it a lower bound (§11.3).
 */
export function runsCost(pricings: readonly PricingSum[]): { fact: FactSum; display: string } {
	const free = pricings.length > 0 && pricings.every((pricing) => pricing.free);
	let seen: FreeRule | undefined;
	let sawMissing = false;
	let sawDifferent = false;
	if (free) {
		for (const pricing of pricings) {
			if (pricing.freeRuleMixed) {
				sawDifferent = true;
				continue;
			}
			if (pricing.freeRule === undefined) {
				sawMissing = true;
				continue;
			}
			if (seen !== undefined && seen !== pricing.freeRule) {
				sawDifferent = true;
				continue;
			}
			seen = pricing.freeRule;
		}
	}
	const agreement: FreeRuleAgreement = sawDifferent
		? { mixed: true }
		: !sawMissing && seen !== undefined
			? { rule: seen, mixed: false }
			: { mixed: false };
	const sum: PricingSum = { usd: sumFactSums(pricings.map((pricing) => pricing.usd)), ...freeClaim(free, agreement) };
	return { fact: sum.usd, display: renderPricingSum(sum) };
}

/**
 * One quantity over a process journal: the calls its process made with no session or run, such as System One outside a
 * session or a startup warm (#434).
 */
export function processQuantity(processId: string, source: JournalSource, metric: FactMetric): Quantity {
	return quantity({ process: analyzeRun(processId, source) }, { scope: "process", owner: processId, metric });
}

/** A repository window's token fields: the session view's token quantities over the `repo` scope (#434 §11.1). */
export function repoTokenQuantities(repo: RepoSource): SessionTelemetryV1["own"]["tokens"] {
	return tokenQuantities({ repo }, { scope: "repo", owner: repo.owner });
}

/**
 * The model a run's reported aggregate names when the run journaled no call of its own: an ACP delegation's session
 * model, which its cost report groups by. Null for a run whose calls name their own models.
 */
export function runAggregateModel(runId: string, source: JournalSource): string | null {
	const run = analyzeRun(runId, source);
	return reportsAggregateOnly(run) ? (run.fold.aggregate?.connection.requestedModel ?? null) : null;
}

export function runCostReport(
	runId: string,
	source: JournalSource,
	groupBy: GroupBy = "model",
	options: CostReadOptions = {},
): CostReportV1 {
	const run = analyzeRun(runId, source);
	const view: View = { run };
	const base = { scope: "run" as const, owner: runId };
	const parts: readonly Part[] = [{ run, gap: runGap(run) }];
	return {
		...header(options),
		kind: "cost",
		scope: { runId },
		groupBy,
		total: costTotal(view, base, parts),
		groups: costGroups(view, base, groupKeys(reportsAggregateOnly(run) ? [run] : [], run.attempts, groupBy), groupBy),
		economy: foldEconomy(economyContributions(parts), economyOptions(options)),
	};
}

// ---- priced spend breakdown toward safety.limits.sessionCostUsd (#90) ----

type PricedBasis = PricedSpendRow["pricedBy"];

function normalizePricedBasis(raw: string | undefined): PricedBasis | null {
	if (raw === "free" || raw === "none") return null;
	if (raw === "provider" || raw === "connection-rates" || raw === "catalog") return raw;
	return "unknown";
}

function connectionModelId(connection: CallSettled["connection"]): string {
	return connection.reportedModel.kind === "measured" ? connection.reportedModel.value : connection.requestedModel;
}

function runModelId(run: Run): string {
	const connection =
		run.fold.aggregate?.connection ?? run.attempts[0]?.settled?.connection ?? run.attempts[0]?.started.connection;
	return connection ? connectionModelId(connection) : "unknown";
}

function runPartsPricedBasis(run: Run): PricedBasis | null {
	const latestByPart = new Map<string, { revision: number; pricedBy: string }>();
	for (const record of run.source.records) {
		if (record.k !== "run.usage_reported" || record.data.partId === undefined) continue;
		const prior = latestByPart.get(record.data.partId);
		if (!prior || record.data.revision >= prior.revision) {
			latestByPart.set(record.data.partId, {
				revision: record.data.revision,
				pricedBy: record.data.pricing.pricedBy,
			});
		}
	}
	const bases = new Set<PricedBasis>();
	let sawAny = false;
	for (const entry of latestByPart.values()) {
		sawAny = true;
		const basis = normalizePricedBasis(entry.pricedBy);
		if (basis !== null) bases.add(basis);
	}
	if (!sawAny || bases.size === 0) return null;
	return bases.size === 1 ? ([...bases][0] ?? "unknown") : "unknown";
}

function runAggregateCalls(run: Run): number | null {
	const apiCalls = run.fold.apiCalls;
	if (apiCalls.unknownCount > 0) return null;
	if (apiCalls.coverage.measured + apiCalls.coverage.estimated === 0) return null;
	const known = apiCalls.measured + apiCalls.estimated;
	return Number.isFinite(known) && known >= 0 ? Math.round(known) : null;
}

interface SpendBucket {
	connectionId: string;
	modelId: string;
	pricedBy: PricedBasis;
	roles: Set<string>;
	calls: number | null;
	sums: FactSum[];
}

/**
 * One read-only priced-spend breakdown over the same `select()` session USD parts as `costReport` (#90).
 * Counts owned settled attempts and referenced call-fold runs per attempt, aggregate-only runs once,
 * and excludes unsent, free, absent, unknown-dollar, and fork-ancestor entries.
 */
export function pricedSpendRows(source: SessionSource): readonly PricedSpendRow[] {
	const selection = select({ session: source }, { scope: "session", owner: source.sessionId, metric: "usd" });
	const parts = selection?.parts ?? [];
	const seenAttempts = new Set<string>();
	const seenCallIds = new Set<string>();
	for (const part of parts) {
		const attempts = part.attempts ?? (part.run?.fold.source === "calls" ? part.run.attempts : []);
		for (const attempt of attempts) seenCallIds.add(attempt.started.callId);
	}

	const buckets = new Map<string, SpendBucket>();
	const addContribution = (
		connectionId: string,
		modelId: string,
		role: string,
		pricedBy: PricedBasis,
		calls: number | null,
		usd: FactSum,
	): void => {
		const key = `${connectionId}\0${modelId}\0${pricedBy}`;
		let bucket = buckets.get(key);
		if (!bucket) {
			bucket = { connectionId, modelId, pricedBy, roles: new Set(), calls: 0, sums: [] };
			buckets.set(key, bucket);
		}
		bucket.roles.add(role);
		bucket.sums.push(usd);
		if (bucket.calls === null || calls === null) bucket.calls = null;
		else bucket.calls += calls;
	};

	const addAttempt = (attempt: Attempt): void => {
		if (seenAttempts.has(attempt.started.attemptId)) return;
		seenAttempts.add(attempt.started.attemptId);
		if (!invoked(attempt) || !attempt.settled) return;
		const { pricing } = attempt.settled;
		const basis = normalizePricedBasis(pricing.pricedBy);
		if (basis === null) return;
		if (pricing.usd.kind !== "measured" && pricing.usd.kind !== "estimated") return;
		const connection = attempt.settled.connection ?? attempt.started.connection;
		addContribution(
			connection.connectionId,
			connectionModelId(connection),
			attempt.agent.role,
			basis,
			1,
			sumFacts([pricing.usd]),
		);
	};

	const seenRuns = new Set<string>();
	for (const part of parts) {
		const run = part.run;
		if (!run) {
			for (const attempt of part.attempts ?? []) addAttempt(attempt);
			continue;
		}
		if (seenRuns.has(run.runId)) continue;
		seenRuns.add(run.runId);
		if (!run.source.present) continue;
		if (run.fold.source === "calls") {
			for (const attempt of run.attempts) addAttempt(attempt);
			continue;
		}
		if (run.fold.source === "conflict") continue;
		const callIds = run.settled?.data.callIds ?? [];
		if (callIds.length > 0 && callIds.every((callId) => seenCallIds.has(callId))) continue;
		if (callIds.length > 0 && callIds.some((callId) => seenCallIds.has(callId))) {
			for (const attempt of run.attempts) addAttempt(attempt);
			continue;
		}
		if (run.fold.allKnownFree) continue;
		const usd = run.fold.usd;
		if (usd.coverage.measured + usd.coverage.estimated === 0) continue;
		const basis =
			run.fold.source === "parts"
				? runPartsPricedBasis(run)
				: normalizePricedBasis(run.fold.aggregate?.pricing.pricedBy ?? run.settled?.data.pricing.pricedBy);
		if (basis === null) continue;
		addContribution(runConnectionKey(run), runModelId(run), "worker", basis, runAggregateCalls(run), usd);
	}

	const rows: PricedSpendRow[] = [];
	for (const bucket of buckets.values()) {
		const usd = sumFactSums(bucket.sums);
		const roles = [...bucket.roles].sort((a, b) => {
			if (a === "main" && b !== "main") return -1;
			if (b === "main" && a !== "main") return 1;
			return a.localeCompare(b);
		});
		rows.push({
			connectionId: bucket.connectionId,
			modelId: bucket.modelId,
			roles,
			pricedBy: bucket.pricedBy,
			calls: bucket.calls,
			usd,
		});
	}
	rows.sort((a, b) => {
		const diff = b.usd.measured + b.usd.estimated - (a.usd.measured + a.usd.estimated);
		if (Math.abs(diff) > 1e-12) return diff;
		return (
			a.connectionId.localeCompare(b.connectionId) ||
			a.modelId.localeCompare(b.modelId) ||
			a.pricedBy.localeCompare(b.pricedBy)
		);
	});
	return rows;
}

function pricedBasisLabel(basis: PricedBasis): string {
	switch (basis) {
		case "provider":
			return "provider-reported";
		case "connection-rates":
			return "connection rates";
		case "catalog":
			return "catalog estimate";
		case "unknown":
			return "pricing basis unknown";
	}
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional terminal/control stripping
const ANSI_ESCAPE_RE = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/gu;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional control character stripping
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]+/gu;
const BIDI_CONTROL_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

function sanitizeSpendLabel(value: string): string {
	return value
		.replace(ANSI_ESCAPE_RE, "")
		.replace(BIDI_CONTROL_RE, "")
		.replace(CONTROL_CHAR_RE, " ")
		.replace(/\s+/gu, " ")
		.trim();
}

/**
 * Render the session's priced spend breakdown lines through `core/telemetry/render.ts` (#90).
 * Pass `limit` (e.g. 4) for compact stop notices and approval prompts; omit for the full list.
 */
export function describePricedSpend(view: TelemetryView | null, limit?: number): readonly string[] {
	if (!view?.pricedSpendRows) return [];
	const rows = view.pricedSpendRows();
	const shown = limit !== undefined && limit > 0 ? rows.slice(0, limit) : rows;
	const lines = shown.map((row) => {
		const calls =
			row.calls === null ? "calls unknown" : `${renderCount(row.calls)} priced ${row.calls === 1 ? "call" : "calls"}`;
		const amount = renderPricingSum({ usd: row.usd, free: false });
		const connectionId = sanitizeSpendLabel(row.connectionId) || "unknown";
		const modelId = sanitizeSpendLabel(row.modelId) || "unknown";
		const roles = row.roles.map(sanitizeSpendLabel).filter((role) => role.length > 0);
		const roleText = roles.length > 0 ? roles.join(", ") : "unknown";
		return `${connectionId}/${modelId} · ${roleText} · ${calls} · ${amount} · ${pricedBasisLabel(row.pricedBy)}`;
	});
	const remaining = rows.length - shown.length;
	if (remaining > 0) {
		lines.push(`+${renderCount(remaining)} more priced ${remaining === 1 ? "group" : "groups"}`);
	}
	const sessionFact = view.session().totals.usd.fact;
	const sessionKnown =
		"kind" in sessionFact
			? sessionFact.kind === "measured" || sessionFact.kind === "estimated"
				? sessionFact.value
				: 0
			: sessionFact.measured + sessionFact.estimated;
	const sessionUnknownCount =
		"kind" in sessionFact ? (sessionFact.kind === "unknown" ? 1 : 0) : sessionFact.unknownCount;
	const rowsKnownSum = sumFactSums(rows.map((row) => row.usd));
	const rowsKnown = rowsKnownSum.measured + rowsKnownSum.estimated;
	if (view.seeding) {
		if (rows.length > 0 || sessionKnown > 0 || sessionUnknownCount > 0) {
			lines.push("Spend detail incomplete: session telemetry is still loading.");
		}
	} else if (Math.abs(sessionKnown - rowsKnown) > 1e-6) {
		lines.push("Spend detail incomplete: some session spend could not be attributed to individual routes.");
	} else if (sessionUnknownCount > 0 && (rows.length > 0 || sessionKnown > 0)) {
		lines.push("Spend detail incomplete: some calls or runs have unpriced or unreadable spend.");
	}
	return lines;
}
