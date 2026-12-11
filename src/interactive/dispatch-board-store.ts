// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

/** The dispatch board store: telemetry runs and fleet plans folded into ordered board rows. */
import { type FactMetric, factRef } from "../core/telemetry/dto-refs.js";
import { fleetNodeTaskBrief } from "../domains/dispatch/fleet-node-prompt.js";
import type { TelemetryContract, TelemetryRunSummary, TelemetryView } from "../domains/telemetry/contract.js";
import { withCouncilSiblings } from "./dispatch-board-items.js";
import { planProgressText } from "./dispatch-plan-card.js";
import {
	completedRunFailure,
	type DispatchBoardPhase,
	type DispatchBoardRow,
	type DispatchBoardStatus,
	type DispatchRunUsage,
	isTerminalStatus,
	STATUS_ORDER,
} from "./dispatch-row-model.js";
import { createFleetPlanRuns, type FleetPlanRuns, type FleetPlanRunView } from "./fleet-plan-runs.js";
import { routeFirstOutput } from "./footer/silence-note.js";

function toRow(
	entry: TelemetryRunSummary,
	now: number,
	usage: DispatchRunUsage,
	ttft: string | null,
	taskSummary?: string,
): DispatchBoardRow {
	const retry = entry.retry;
	const progress = entry.progress;
	return {
		...(progress !== undefined ? { progress } : {}),
		...(entry.resultContract !== undefined ? { resultContract: entry.resultContract } : {}),
		...(entry.commitPlacement !== undefined ? { commitPlacement: { ...entry.commitPlacement } } : {}),
		runId: entry.runId,
		...(entry.sessionId !== undefined ? { sessionId: entry.sessionId } : {}),
		...(entry.assignmentId !== undefined ? { assignmentId: entry.assignmentId } : {}),
		...(entry.assignmentScope !== undefined ? { assignmentScope: entry.assignmentScope } : {}),
		...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
		agentId: entry.agentId,
		...(entry.agentAudience !== undefined ? { agentAudience: entry.agentAudience } : {}),
		...(entry.requestOrigin !== undefined ? { requestOrigin: entry.rootRequestOrigin ?? entry.requestOrigin } : {}),
		runtimeKind: entry.runtimeKind ?? "http",
		runtimeId: entry.runtimeId ?? "-",
		connectionId: entry.connectionId ?? "-",
		wireModelId: entry.modelId ?? "-",
		...(entry.endpoint !== undefined ? { endpoint: { ...entry.endpoint } } : {}),
		...(taskSummary !== undefined ? { taskSummary } : {}),
		...(entry.budget !== undefined ? { budget: entry.budget } : {}),
		status: entry.status,
		startedAtMs: entry.startedAtMs,
		elapsedMs: entry.durationMs ?? Math.max(0, (entry.finishedAtMs ?? now) - entry.startedAtMs),
		settledAtMs: entry.finishedAtMs ?? entry.startedAtMs,
		usage,
		ttft,
		...(entry.outcomeDetail !== undefined ? { outcomeDetail: entry.outcomeDetail } : {}),
		...(entry.host !== undefined ? { host: entry.host } : {}),
		...(entry.foreign === true ? { foreign: true as const } : {}),
		...(entry.gate !== undefined ? { gate: { ...entry.gate } } : {}),
		...(entry.council !== undefined ? { council: { ...entry.council } } : {}),
		...(entry.hostVerification !== undefined ? { hostVerification: entry.hostVerification } : {}),
		...(entry.trust !== undefined ? { trust: entry.trust } : {}),
		...(entry.validationFailure !== undefined ? { validationFailure: entry.validationFailure } : {}),
		...(entry.reviewFindings !== undefined ? { reviewFindings: entry.reviewFindings } : {}),
		...(entry.checkerVerdict !== undefined ? { checkerVerdict: entry.checkerVerdict } : {}),
		...(entry.completion !== undefined ? { completion: { ...entry.completion } } : {}),
		...(entry.rerouteCount !== undefined ? { rerouteCount: entry.rerouteCount } : {}),
		...(entry.failoverHops !== undefined ? { failoverHops: entry.failoverHops } : {}),
		...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
		lastContextTokens: entry.lastContextTokens ?? null,
		...(entry.runRecordId !== undefined ? { runRecordId: entry.runRecordId } : {}),
		...(entry.phase !== undefined ? { phase: { ...entry.phase } } : {}),
		// Both tool fields are views of the one projection, so the compact card and
		// the expanded detail can never disagree about what is running.
		currentTool: retry ? null : (progress?.currentAction?.tool ?? null),
		recentTools: progress?.recentActions.map((action) => action.tool) ?? [],
		...(retry ? { retry: { ...retry } } : {}),
		...(entry.steerAcknowledgement ? { steerAcknowledgement: { ...entry.steerAcknowledgement } } : {}),
		...(entry.writeRecordDowngrade ? { writeRecordDowngrade: { ...entry.writeRecordDowngrade } } : {}),
	};
}

const UNAVAILABLE: DispatchRunUsage = { kind: "unavailable" };
const PENDING: DispatchRunUsage = { kind: "pending" };
const runUsages = new WeakMap<TelemetryView, Map<string, DispatchRunUsage>>();

/** Each run the bound session references, read once per view: the read model folds, the board only looks up. */
function runUsagesOf(view: TelemetryView): Map<string, DispatchRunUsage> {
	let usages = runUsages.get(view);
	if (usages) return usages;
	usages = new Map();
	for (const run of view.runs()) {
		const quantity = (metric: FactMetric) => view.quantity(factRef({ scope: "run", owner: run.runId, metric }));
		const prompt = quantity("prompt");
		const output = quantity("output");
		usages.set(
			run.runId,
			prompt && output ? { kind: "ready", prompt, output, total: run.tokens, usd: run.usd } : PENDING,
		);
	}
	runUsages.set(view, usages);
	return usages;
}

const runTtfts = new WeakMap<TelemetryView, Map<string, string | null>>();

/**
 * The run's first generated token, send to first token of its earliest attempt that produced one, as the read model
 * folds the run's journal: never an orchestrator clock that also counts the worker's startup, and never hidden by a
 * failed attempt before it (#434). Null until such an attempt settles.
 */
function dispatchRunTtft(view: TelemetryView | null | undefined, runId: string): string | null {
	if (!view) return null;
	let ttfts = runTtfts.get(view);
	if (!ttfts) {
		ttfts = new Map();
		runTtfts.set(view, ttfts);
	}
	if (ttfts.has(runId)) return ttfts.get(runId) ?? null;
	const first = view.quantity(factRef({ scope: "run", owner: runId, metric: "firstToken" }));
	const kind = first && "kind" in first.fact ? first.fact.kind : null;
	const ttft = first && (kind === "measured" || kind === "estimated") ? first.display : null;
	ttfts.set(runId, ttft);
	return ttft;
}

/** A run's usage in one telemetry view: unavailable without a view, pending until the view's session references it. */
export function dispatchRunUsage(view: TelemetryView | null | undefined, runId: string): DispatchRunUsage {
	return view ? (runUsagesOf(view).get(runId) ?? PENDING) : UNAVAILABLE;
}

const FLEET_PLAN_ROW_STATUS: Record<FleetPlanRunView["state"], DispatchBoardStatus> = {
	running: "running",
	cancelling: "cancelling",
	cancelled: "aborted",
	passed: "completed",
	failed: "failed",
	unsettled: "stale",
};

/** The plan with each agent step's worker run read in, so a step never says less than that run's own row. */
function planWithWorkers(plan: FleetPlanRunView, workers: ReadonlyMap<string, DispatchBoardRow>): FleetPlanRunView {
	if (!plan.steps.some((step) => step.runId !== undefined && workers.has(step.runId))) return plan;
	return {
		...plan,
		steps: plan.steps.map((step) => {
			const row = step.runId === undefined ? undefined : workers.get(step.runId);
			if (row === undefined) return step;
			const caveat = completedRunFailure(row);
			return { ...step, worker: { settled: isTerminalStatus(row.status), caveat: caveat?.words ?? null } };
		}),
	};
}

/** The plan as its settled card reads it, with each step's worker run from these rows. */
export function planWithWorkerRows(plan: FleetPlanRunView, rows: ReadonlyArray<DispatchBoardRow>): FleetPlanRunView {
	return planWithWorkers(plan, new Map(rows.map((row) => [row.runId, row])));
}

function fleetPlanRow(plan: FleetPlanRunView, now: number): DispatchBoardRow {
	return {
		runId: plan.rootId,
		agentId: `plan ${plan.name}`,
		requestOrigin: plan.origin === "model" ? "agent" : "user",
		runtimeKind: "http",
		runtimeId: "fleet",
		connectionId: "",
		wireModelId: "",
		taskSummary: planProgressText(plan),
		status: FLEET_PLAN_ROW_STATUS[plan.state],
		elapsedMs: (plan.finishedAtMs ?? now) - plan.startedAtMs,
		settledAtMs: plan.finishedAtMs ?? plan.startedAtMs,
		...(plan.earlier === true ? { earlier: true as const } : {}),
		usage: UNAVAILABLE,
		ttft: null,
		lastContextTokens: null,
		plan,
	};
}

/**
 * The board's one order: runs still going first, in the order a person acts on them, then settled runs newest first
 * whatever their outcome. Opening the board puts the cursor on the first row, so that row is the run the operator
 * most likely came for; ordering settled runs by outcome put an old failure above the run that just finished.
 */
function boardOrder(rows: ReadonlyArray<DispatchBoardRow>): DispatchBoardRow[] {
	const live = (row: DispatchBoardRow): boolean => !isTerminalStatus(row.status);
	return [...rows].sort((a, b) => {
		if (live(a) !== live(b)) return live(a) ? -1 : 1;
		// A running plan leads the workers its steps started, so the board reads plan, then its steps' runs.
		if (live(a))
			return (
				STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
				Number(b.plan !== undefined) - Number(a.plan !== undefined) ||
				(b.settledAtMs ?? 0) - (a.settledAtMs ?? 0)
			);
		return (b.settledAtMs ?? 0) - (a.settledAtMs ?? 0);
	});
}

function sameTuple(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i += 1) {
		if (a[i] !== b[i]) return false;
	}
	return true;
}

function createRowCache() {
	let entry: { readonly key: readonly unknown[]; readonly rows: ReadonlyArray<DispatchBoardRow> } | null = null;
	return {
		get(key: readonly unknown[]): ReadonlyArray<DispatchBoardRow> | null {
			return entry !== null && sameTuple(entry.key, key) ? entry.rows : null;
		},
		set(key: readonly unknown[], rows: ReadonlyArray<DispatchBoardRow>): ReadonlyArray<DispatchBoardRow> {
			entry = { key, rows };
			return rows;
		},
	};
}

/** The board keeps display order and reads every run fact from telemetry; tokens and cost from its read model. */
export function createDispatchBoardStore(
	projection: Pick<TelemetryContract, "snapshot" | "subscribe" | "reconcileRuns" | "setFleetPhase" | "read">,
	readDurablePlans?: () => ReadonlyArray<FleetPlanRunView>,
	/** The earlier runs loaded so far; read on every call until `complete`, then held. */
	readDurableRuns?: () => { rows: ReadonlyArray<DispatchBoardRow>; complete: boolean },
	/** A settled run's usage from its own record, for a run this session's journal never referenced, such as a plan step. */
	readRecordedUsage?: (runId: string) => DispatchRunUsage,
	/** The active session id so a resumed session's runs group under this session rather than earlier sessions. */
	currentSessionId?: () => string | null,
): {
	rows(): ReadonlyArray<DispatchBoardRow>;
	activeRows(): ReadonlyArray<DispatchBoardRow>;
	/** What the fleet card shows: plans running now, then the active workers. */
	liveRows(): ReadonlyArray<DispatchBoardRow>;
	/** Every live dispatched run and live plan (including reviewers, coders, detached and foreign runs). */
	allLiveRows(): ReadonlyArray<DispatchBoardRow>;
	/**
	 * Every worker run the board shows, without the plan rows, in the board's order: this process's, then the ones an
	 * earlier PanCode recorded. What a count or usage of workers reads.
	 */
	workerRows(): ReadonlyArray<DispatchBoardRow>;
	/** This session's worker runs only, live and settled: what the footer band's unacknowledged failures read. */
	sessionWorkerRows(): ReadonlyArray<DispatchBoardRow>;
	reconcile(): void;
	setFleetPhase(runId: string, phase: DispatchBoardPhase): void;
	/** Plans this session started and the durable ones before it; their rows join `rows()` but never `activeRows()`. */
	plans: FleetPlanRuns;
	unsubscribe(): void;
} {
	let current = projection.snapshot();
	let storeRevision = 0;
	const plans = createFleetPlanRuns(Date.now, readDurablePlans, currentSessionId);
	const unsubscribe = projection.subscribe((snapshot) => {
		current = snapshot;
		storeRevision += 1;
	});
	// Settled workers from before this process, held once complete like the durable plans; until then a paint shows
	// what has loaded. A run this process folds outranks its earlier row.
	let earlierRuns: ReadonlyArray<DispatchBoardRow> | null = null;
	const loadEarlierRuns = (): { rows: ReadonlyArray<DispatchBoardRow>; complete: boolean } => {
		if (earlierRuns !== null) return { rows: earlierRuns, complete: true };
		try {
			const read = readDurableRuns?.() ?? { rows: [], complete: true };
			if (read.complete) earlierRuns = read.rows;
			return read;
		} catch {
			// An unreadable ledger costs the history, never the board.
			earlierRuns = [];
			return { rows: earlierRuns, complete: true };
		}
	};
	// Read once per settled run: its record no longer changes, and a repaint must not read the disk.
	const recorded = new Map<string, DispatchRunUsage>();
	const settledUsage = (runId: string, usage: DispatchRunUsage): DispatchRunUsage => {
		if (usage.kind !== "pending" || readRecordedUsage === undefined) return usage;
		let found = recorded.get(runId);
		if (found === undefined) {
			try {
				found = readRecordedUsage(runId);
			} catch {
				// An unreadable record leaves the usage pending, which the row already words.
				found = usage;
			}
			recorded.set(runId, found);
		}
		return found.kind === "ready" ? found : usage;
	};
	// A run's task prompt never changes while it runs; keep its stripped brief so repaints skip the regex.
	const taskBriefs = new Map<string, { raw: string; brief: string }>();
	const taskBriefOf = (runId: string, raw: string | undefined): string | undefined => {
		if (raw === undefined) return undefined;
		const cached = taskBriefs.get(runId);
		if (cached !== undefined && cached.raw === raw) return cached.brief;
		const brief = fleetNodeTaskBrief(raw);
		taskBriefs.set(runId, { raw, brief });
		return brief;
	};

	interface WorkerProjection {
		storeRevision: number;
		view: TelemetryView | null;
		activeSession: string | null;
		clockSecond: number;
		all: ReadonlyArray<DispatchBoardRow>;
		active: ReadonlyArray<DispatchBoardRow>;
		byRun: ReadonlyMap<string, DispatchBoardRow>;
		sessionWorkers?: ReadonlyArray<DispatchBoardRow>;
	}
	let workerCache: WorkerProjection | null = null;
	const cacheWorkers = (
		all: ReadonlyArray<DispatchBoardRow>,
		view: TelemetryView | null,
		activeSession: string | null,
		clockSecond?: number,
	): WorkerProjection => {
		const active = all.filter((row) => !isTerminalStatus(row.status));
		workerCache = {
			storeRevision,
			view,
			activeSession,
			clockSecond: clockSecond ?? (active.length > 0 ? Math.floor(Date.now() / 1_000) : 0),
			all,
			active,
			byRun: new Map(all.map((row) => [row.runId, row])),
		};
		return workerCache;
	};
	const projectWorkers = (activeSession = currentSessionId?.() ?? null): WorkerProjection => {
		const view = projection.read?.live() ?? null;
		const cached = workerCache;
		if (
			cached !== null &&
			cached.storeRevision === storeRevision &&
			cached.view === view &&
			cached.activeSession === activeSession
		) {
			if (cached.active.length === 0) return cached;
			const nowSecond = Math.floor(Date.now() / 1_000);
			if (cached.clockSecond === nowSecond) return cached;
			// Only live runs have moving telemetry clocks; settled rows stay untouched across second ticks.
			const all = cached.all.map((row) =>
				isTerminalStatus(row.status) ? row : { ...row, telemetry: view?.run(row.runId) ?? null },
			);
			return cacheWorkers(all, view, activeSession, nowSecond);
		}
		const all = [...current.runs]
			.reverse()
			.sort(
				(a, b) =>
					STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
					(b.finishedAtMs ?? b.startedAtMs) - (a.finishedAtMs ?? a.startedAtMs),
			)
			.map((run) => {
				const live = dispatchRunUsage(view, run.runId);
				const usage = isTerminalStatus(run.status) ? settledUsage(run.runId, live) : live;
				const row = toRow(
					run,
					current.generatedAt,
					usage,
					dispatchRunTtft(view, run.runId),
					taskBriefOf(run.runId, run.taskSummary),
				);
				const fromEarlierSession =
					activeSession !== null &&
					isTerminalStatus(row.status) &&
					typeof row.sessionId === "string" &&
					row.sessionId !== activeSession;
				return {
					...row,
					...(fromEarlierSession ? { earlier: true as const } : {}),
					telemetry: view?.run(run.runId) ?? null,
					...(row.status === "running"
						? { routeFirstOutput: routeFirstOutput(view, row.connectionId, row.wireModelId, "worker") }
						: {}),
				};
			});
		return cacheWorkers(all, view, activeSession);
	};

	let historyCache: {
		view: TelemetryView | null;
		activeSession: string | null;
		enriched: ReadonlyArray<DispatchBoardRow>;
		byRun: ReadonlyMap<string, DispatchBoardRow>;
		rows: ReadonlyArray<DispatchBoardRow>;
	} | null = null;
	const historyRows = (workers: WorkerProjection): ReadonlyArray<DispatchBoardRow> => {
		const { rows: loaded, complete } = loadEarlierRuns();
		const reusable =
			historyCache !== null && historyCache.view === workers.view && historyCache.activeSession === workers.activeSession
				? historyCache
				: null;
		if (reusable !== null && reusable.byRun === workers.byRun) return reusable.rows;
		const enriched =
			reusable !== null
				? reusable.enriched
				: loaded.map((row) => {
						const telemetry = workers.view?.run(row.runId) ?? null;
						const next =
							telemetry === null
								? row
								: {
										...row,
										usage: dispatchRunUsage(workers.view, row.runId),
										ttft: dispatchRunTtft(workers.view, row.runId),
										telemetry,
									};
						if (workers.activeSession !== null && next.sessionId === workers.activeSession && next.earlier === true) {
							const { earlier: _earlier, ...sameSession } = next;
							return sameSession;
						}
						return next;
					});
		const filtered =
			workers.byRun.size === 0 || !enriched.some((row) => workers.byRun.has(row.runId))
				? enriched
				: enriched.filter((row) => !workers.byRun.has(row.runId));
		if (complete) {
			historyCache = {
				view: workers.view,
				activeSession: workers.activeSession,
				enriched,
				byRun: workers.byRun,
				rows: filtered,
			};
		}
		return filtered;
	};

	const orderedBySession = (rows: ReadonlyArray<DispatchBoardRow>): DispatchBoardRow[] => {
		const active: DispatchBoardRow[] = [];
		const earlier: DispatchBoardRow[] = [];
		for (const row of rows) (row.earlier === true ? earlier : active).push(row);
		return earlier.length === 0 ? boardOrder(active) : [...boardOrder(active), ...boardOrder(earlier)];
	};
	const isSessionRow = (row: DispatchBoardRow, activeSession: string | null): boolean =>
		row.foreign !== true &&
		row.earlier !== true &&
		(activeSession === null || typeof row.sessionId !== "string" || row.sessionId === activeSession);
	const emptyRows: ReadonlyArray<DispatchBoardRow> = [];

	const rowsCache = createRowCache();
	const workerRowsCache = createRowCache();
	const liveRowsCache = createRowCache();
	const allLiveRowsCache = createRowCache();

	return {
		plans,
		rows() {
			const workers = projectWorkers();
			const history = historyRows(workers);
			const planSecond = plans.live().length > 0 ? Math.floor(Date.now() / 1_000) : 0;
			const cached = rowsCache.get([workers.all, history, plans.revision, planSecond]);
			if (cached !== null) return cached;
			const now = Date.now();
			const planRows = plans.runs().map((plan) => fleetPlanRow(planWithWorkers(plan, workers.byRun), now));
			// This session's runs (including resumed runs from the same session) lead; runs from earlier sessions follow.
			return rowsCache.set(
				[workers.all, history, plans.revision, planSecond],
				orderedBySession([...workers.all, ...planRows, ...history]),
			);
		},
		activeRows: () => (current.runs.length === 0 ? emptyRows : projectWorkers().active),
		liveRows: () => {
			// Fast path when no runs or plans are active: avoids sorting and projecting on every keystroke.
			const activeSession = currentSessionId?.() ?? null;
			const live = plans
				.live()
				.filter((plan) => activeSession === null || typeof plan.sessionId !== "string" || plan.sessionId === activeSession);
			if (current.runs.length === 0 && live.length === 0) return emptyRows;
			const workers = projectWorkers(activeSession);
			const key = [workers.all, plans.revision, live.length > 0 ? Math.floor(Date.now() / 1_000) : 0];
			const cached = liveRowsCache.get(key);
			if (cached !== null) return cached;
			// One projection per frame: the active rows and their settled council siblings are both read from it,
			// scoped to this session so cross-process runs in a shared state home do not crowd another session's band.
			const all = workers.all.filter((row) => isSessionRow(row, activeSession));
			const sessionWorkers = withCouncilSiblings(
				all.filter((row) => !isTerminalStatus(row.status)),
				all,
			);
			const now = Date.now();
			return liveRowsCache.set(
				key,
				live.length === 0
					? sessionWorkers
					: [...live.map((plan) => fleetPlanRow(planWithWorkers(plan, workers.byRun), now)), ...sessionWorkers],
			);
		},
		allLiveRows: () => {
			const livePlans = plans.live();
			if (current.runs.length === 0 && livePlans.length === 0) return emptyRows;
			const workers = projectWorkers();
			if (livePlans.length === 0) return workers.active;
			const key = [workers.all, plans.revision, Math.floor(Date.now() / 1_000)];
			const cached = allLiveRowsCache.get(key);
			if (cached !== null) return cached;
			const seen = new Set<string>();
			const out: DispatchBoardRow[] = [];
			const now = Date.now();
			for (const plan of livePlans) {
				const row = fleetPlanRow(planWithWorkers(plan, workers.byRun), now);
				seen.add(row.runId);
				out.push(row);
			}
			for (const worker of workers.active) {
				if (seen.has(worker.runId)) continue;
				seen.add(worker.runId);
				out.push(worker);
			}
			return allLiveRowsCache.set(key, out);
		},
		workerRows: () => {
			const workers = projectWorkers();
			const history = historyRows(workers);
			const key = [workers.all, history];
			return workerRowsCache.get(key) ?? workerRowsCache.set(key, orderedBySession([...workers.all, ...history]));
		},
		sessionWorkerRows: () => {
			const workers = projectWorkers();
			workers.sessionWorkers ??= boardOrder(workers.all.filter((row) => isSessionRow(row, workers.activeSession)));
			return workers.sessionWorkers;
		},
		reconcile() {
			projection.reconcileRuns();
			current = projection.snapshot();
			storeRevision += 1;
		},
		setFleetPhase(runId, phase) {
			projection.setFleetPhase(runId, phase);
			current = projection.snapshot();
			storeRevision += 1;
		},
		unsubscribe,
	};
}
