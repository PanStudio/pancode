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
		...(entry.capacityWait !== undefined ? { capacityWait: { ...entry.capacityWait } } : {}),
		...(entry.taskSummary !== undefined ? { taskSummary: fleetNodeTaskBrief(entry.taskSummary) } : {}),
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
	cancelled: "canceled",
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

/** Marks a run another session owns, so no surface words it as this session's own. */
function ownerMark(
	run: Pick<DispatchBoardRow, "sessionId" | "foreign">,
	activeSession: string | null,
): Pick<DispatchBoardRow, "otherSession"> {
	const elsewhere = typeof run.sessionId === "string" ? run.sessionId !== activeSession : run.foreign === true;
	return elsewhere ? { otherSession: run.sessionId ?? null } : {};
}

function fleetPlanRow(plan: FleetPlanRunView, now: number, activeSession: string | null): DispatchBoardRow {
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
		...(plan.earlier === true ? { earlier: true as const } : ownerMark(plan, activeSession)),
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
	const loadEarlierRuns = (): ReadonlyArray<DispatchBoardRow> => {
		if (earlierRuns !== null) return earlierRuns;
		try {
			const read = readDurableRuns?.() ?? { rows: [], complete: true };
			if (read.complete) earlierRuns = read.rows;
			return read.rows;
		} catch {
			// An unreadable ledger costs the history, never the board.
			earlierRuns = [];
			return earlierRuns;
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

	interface ProjectionMemo {
		storeRevision: number;
		view: TelemetryView | null;
		activeSession: string | null;
		plansRevision: number;
		historyLoaded: ReadonlyArray<DispatchBoardRow> | null;
		historyLength: number;
		clockSecond: number;
		all: ReadonlyArray<DispatchBoardRow>;
		active: ReadonlyArray<DispatchBoardRow>;
		byRun: ReadonlyMap<string, DispatchBoardRow>;
		historyEnriched?: ReadonlyArray<DispatchBoardRow> | undefined;
		rows?: ReadonlyArray<DispatchBoardRow> | undefined;
		workerRows?: ReadonlyArray<DispatchBoardRow> | undefined;
		sessionWorkerRows?: ReadonlyArray<DispatchBoardRow> | undefined;
		liveRows?: ReadonlyArray<DispatchBoardRow> | undefined;
		allLiveRows?: ReadonlyArray<DispatchBoardRow> | undefined;
	}
	let memo: ProjectionMemo | null = null;

	const ensureProjection = (includeHistory: boolean, activeSession = currentSessionId?.() ?? null): ProjectionMemo => {
		const view = projection.read?.live() ?? null;
		const plansRevision = plans.revision;
		const history = includeHistory ? loadEarlierRuns() : null;
		const prev = memo;
		if (
			prev !== null &&
			prev.storeRevision === storeRevision &&
			prev.view === view &&
			prev.activeSession === activeSession
		) {
			const hasLive = prev.active.length > 0 || plans.live().length > 0;
			const nowSecond = hasLive ? Math.floor(Date.now() / 1_000) : 0;
			if (prev.clockSecond !== nowSecond || prev.plansRevision !== plansRevision) {
				const ticked = prev.clockSecond !== nowSecond;
				prev.clockSecond = nowSecond;
				prev.plansRevision = plansRevision;
				prev.rows = undefined;
				prev.liveRows = undefined;
				prev.allLiveRows = undefined;
				if (ticked && prev.active.length > 0) {
					// Only live runs have moving telemetry clocks; settled workers and enriched history stay untouched.
					prev.all = prev.all.map((row) =>
						isTerminalStatus(row.status) ? row : { ...row, telemetry: view?.run(row.runId) ?? null },
					);
					prev.active = prev.all.filter((row) => !isTerminalStatus(row.status));
					prev.byRun = new Map(prev.all.map((row) => [row.runId, row]));
					prev.workerRows = undefined;
					prev.sessionWorkerRows = undefined;
				}
			}
			if (history !== null && (prev.historyLoaded !== history || prev.historyLength !== history.length)) {
				prev.historyLoaded = history;
				prev.historyLength = history.length;
				prev.historyEnriched = undefined;
				prev.rows = undefined;
				prev.workerRows = undefined;
			}
			return prev;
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
				const row = toRow(run, current.generatedAt, usage, dispatchRunTtft(view, run.runId));
				const fromEarlierSession =
					activeSession !== null &&
					isTerminalStatus(row.status) &&
					typeof row.sessionId === "string" &&
					row.sessionId !== activeSession;
				return {
					...row,
					...(fromEarlierSession ? { earlier: true as const } : ownerMark(row, activeSession)),
					telemetry: view?.run(run.runId) ?? null,
					...(row.status === "running"
						? { routeFirstOutput: routeFirstOutput(view, row.connectionId, row.wireModelId, "worker") }
						: {}),
				};
			});
		const active = all.filter((row) => !isTerminalStatus(row.status));
		const reuseHistory =
			prev !== null &&
			prev.view === view &&
			prev.activeSession === activeSession &&
			prev.historyEnriched !== undefined &&
			(history === null || (prev.historyLoaded === history && prev.historyLength === history.length));
		memo = {
			storeRevision,
			view,
			activeSession,
			plansRevision,
			historyLoaded: history ?? (reuseHistory ? prev.historyLoaded : null),
			historyLength: history !== null ? history.length : reuseHistory ? prev.historyLength : -1,
			clockSecond: active.length > 0 || plans.live().length > 0 ? Math.floor(Date.now() / 1_000) : 0,
			all,
			active,
			byRun: new Map(all.map((row) => [row.runId, row])),
			...(reuseHistory && prev.historyEnriched !== undefined ? { historyEnriched: prev.historyEnriched } : {}),
		};
		return memo;
	};

	const historyRows = (target: ProjectionMemo): ReadonlyArray<DispatchBoardRow> => {
		target.historyEnriched ??= (target.historyLoaded ?? []).map((row) => {
			const telemetry = target.view?.run(row.runId) ?? null;
			const next =
				telemetry === null
					? row
					: {
							...row,
							usage: dispatchRunUsage(target.view, row.runId),
							ttft: dispatchRunTtft(target.view, row.runId),
							telemetry,
						};
			if (target.activeSession !== null && next.sessionId === target.activeSession && next.earlier === true) {
				const { earlier: _earlier, ...sameSession } = next;
				return sameSession;
			}
			return next;
		});
		const enriched = target.historyEnriched;
		return target.byRun.size === 0 || !enriched.some((row) => target.byRun.has(row.runId))
			? enriched
			: enriched.filter((row) => !target.byRun.has(row.runId));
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

	return {
		plans,
		rows() {
			const target = ensureProjection(true);
			if (target.rows !== undefined) return target.rows;
			const now = Date.now();
			const planRows = plans
				.runs()
				.map((plan) => fleetPlanRow(planWithWorkers(plan, target.byRun), now, target.activeSession));
			target.plansRevision = plans.revision;
			// This session's runs (including resumed runs from the same session) lead; runs from earlier sessions follow.
			target.rows = orderedBySession([...target.all, ...planRows, ...historyRows(target)]);
			return target.rows;
		},
		activeRows: () => (current.runs.length === 0 ? emptyRows : ensureProjection(false).active),
		liveRows: () => {
			// Fast path when no runs or plans are active: avoids sorting and projecting on every keystroke.
			const activeSession = currentSessionId?.() ?? null;
			const live = plans
				.live()
				.filter((plan) => activeSession === null || typeof plan.sessionId !== "string" || plan.sessionId === activeSession);
			if (current.runs.length === 0 && live.length === 0) return emptyRows;
			const target = ensureProjection(false, activeSession);
			if (target.liveRows !== undefined) return target.liveRows;
			// One projection per frame: the active rows and their settled council siblings are both read from it,
			// scoped to this session so cross-process runs in a shared state home do not crowd another session's band.
			const all = target.all.filter((row) => isSessionRow(row, activeSession));
			const sessionWorkers = withCouncilSiblings(
				all.filter((row) => !isTerminalStatus(row.status)),
				all,
			);
			if (live.length === 0) {
				target.liveRows = sessionWorkers;
				return sessionWorkers;
			}
			const bySessionRun = new Map(all.map((row) => [row.runId, row]));
			const now = Date.now();
			target.liveRows = [
				...live.map((plan) => fleetPlanRow(planWithWorkers(plan, bySessionRun), now, activeSession)),
				...sessionWorkers,
			];
			return target.liveRows;
		},
		allLiveRows: () => {
			const livePlans = plans.live();
			if (current.runs.length === 0 && livePlans.length === 0) return emptyRows;
			const target = ensureProjection(false);
			if (livePlans.length === 0) return target.active;
			if (target.allLiveRows !== undefined) return target.allLiveRows;
			const seen = new Set<string>();
			const out: DispatchBoardRow[] = [];
			const now = Date.now();
			for (const plan of livePlans) {
				const row = fleetPlanRow(planWithWorkers(plan, target.byRun), now, target.activeSession);
				seen.add(row.runId);
				out.push(row);
			}
			for (const worker of target.active) {
				if (seen.has(worker.runId)) continue;
				seen.add(worker.runId);
				out.push(worker);
			}
			target.allLiveRows = out;
			return out;
		},
		workerRows: () => {
			const target = ensureProjection(true);
			target.workerRows ??= orderedBySession([...target.all, ...historyRows(target)]);
			return target.workerRows;
		},
		sessionWorkerRows: () => {
			const target = ensureProjection(false);
			target.sessionWorkerRows ??= boardOrder(target.all.filter((row) => isSessionRow(row, target.activeSession)));
			return target.sessionWorkerRows;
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
