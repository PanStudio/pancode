// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas

import { readFileSync } from "node:fs";
import { normalizeOutputStyle, type OutputStyle } from "../core/defaults.js";
import type { RunIntegrity, RunOrigin, RunValidation } from "../core/run-row.js";
import { factKnownValue } from "../core/telemetry/known.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	isCheckerValidationExempt,
	refusedCallsWords,
	reviewFindingsWords,
} from "../domains/dispatch/failure-headline.js";
import {
	createRunFoldCache,
	type FleetRunContext,
	findSuccessorRun,
	type RunFold,
	type RunFoldCache,
	readFleetRunContext,
	type StreamRow,
	type StreamRowKind,
	type WorkerPhase,
} from "../domains/dispatch/index.js";
import { readRunResultFacts } from "../domains/dispatch/run-result-facts.js";
import type { LedgerSnapshot } from "../domains/dispatch/state.js";
import { readLedgerSnapshot } from "../domains/dispatch/state.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { trustStateWord, trustVerdictWord, validationClause } from "../domains/evidence/trust-projection.js";
import { sizeCallJournalCache } from "../domains/telemetry/call-journal.js";
import { runTelemetry } from "../domains/telemetry/read-model-runs.js";
import { loadRunTelemetrySource, runTelemetryJournalStamp } from "../domains/telemetry/telemetry-source.js";
import { isStructuredAnswerText } from "../domains/telemetry/worker-progress.js";

import type { fleetInspectionScope } from "./fleet-project-scope.js";
import { sealedReportAnswer } from "./run-output.js";

/** Finished workers the board lists after the running ones. */
const FINISHED_CARD_LIMIT = 24;

export type { FleetRunContext as FleetContext, RunFold, RunFoldCache, StreamRow, StreamRowKind, WorkerPhase };

// ---------------------------------------------------------------------------
// Selection request
// ---------------------------------------------------------------------------

/**
 * What PanCode wrote into the watch selection file. The first line is the run a
 * takeover was requested for (blank asks for the board); `seq` changes on each
 * request so asking for the same run twice still takes the dock over; the
 * session and the boot instant scope the board to this session's workers.
 * A viewer from before this format reads only the first line and keeps working.
 */
export interface WatchRequest {
	outputDetail: OutputStyle;
	runId: string | null;
	seq: string;
	sessionId: string | null;
	sinceMs: number | null;
}

function parseWatchRequest(raw: string): WatchRequest {
	const lines = raw.split("\n");
	const first = lines[0]?.trim() ?? "";
	const fields = new Map<string, string>();
	for (const line of lines.slice(1)) {
		const eq = line.indexOf("=");
		if (eq > 0) fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
	}
	const since = Date.parse(fields.get("since") ?? "");
	const session = fields.get("session") ?? "";
	return {
		outputDetail: normalizeOutputStyle(fields.get("outputDetail")) ?? "standard",
		runId: first.length > 0 && first.length <= 128 ? first : null,
		// Without a counter the run id itself is the request, which is how the
		// one-line format behaved.
		seq: fields.get("seq") ?? `run:${first}`,
		sessionId: session.length > 0 && session.length <= 128 ? session : null,
		sinceMs: Number.isFinite(since) ? since : null,
	};
}

export function readWatchRequest(path: string): WatchRequest | null {
	try {
		return parseWatchRequest(readFileSync(path, "utf8"));
	} catch {
		return null;
	}
}

// Run fold implementation lives in src/domains/dispatch/run-feed-fold.ts.

// ---------------------------------------------------------------------------
// Run record facts
// ---------------------------------------------------------------------------

/** What a finished card and the takeover's summary say about the sealed record. */
export interface RunRecordView {
	outcome: string;
	outcomeCode?: string;
	contract?: string;
	/** The artifact-integrity words (`sealed`, `seal broken`), from an authenticated read-back only. */
	seal?: string;
	/** The overall trust verdict in the shared vocabulary (`grounded`, `unverified`, …). */
	verdict?: string;
	validation?: string;
	/** The run row's integrity input: verified only on an authenticated seal, compromised on a broken one. */
	integrity: RunIntegrity;
	/** The run row's validation input, from the record's validation grounding. */
	validationState: RunValidation;
	failure?: string;
	answer?: string;
	changedPaths?: ReadonlyArray<string>;
	/** The calls kept from running, in words that say who stopped them (`2 calls refused`), as the worker card says. */
	refused?: string;
}

/** Whether a record's seal has been checked, verified or broken; before then its words are provisional. */
function sealChecked(view: RunRecordView | null): boolean {
	return (
		view?.seal === trustStateWord("artifactIntegrity", "verified") ||
		view?.seal === trustStateWord("artifactIntegrity", "failed")
	);
}

function integrityInput(state: string | undefined): RunIntegrity {
	if (state === "verified" || state === "not_applicable") return "verified";
	return state === "failed" ? "compromised" : "unverified";
}

/** A validation claimed and never observed passed only on the worker's own report. */
function validationInput(state: string | undefined): RunValidation {
	switch (state) {
		case "validated":
			return "passed";
		case "failed":
			return "failed";
		case "ungrounded":
			return "self-reported";
		case "absent":
		case "not_applicable":
			return "none";
		default:
			return "unknown";
	}
}

function runRecordView(runId: string, stateDir: string): RunRecordView | null {
	const facts = readRunResultFacts(runId, stateDir);
	if (facts === null) return null;
	const integrity = facts.trust?.artifactIntegrity;
	const changedPaths =
		facts.changedPaths !== undefined && facts.changedPaths.length > 0 ? facts.changedPaths : undefined;
	return {
		outcome: facts.outcome,
		integrity: integrityInput(integrity?.state),
		// A succeeded checker's failing check is a finding/caveat, not a failed check of its own work.
		validationState: isCheckerValidationExempt(facts, facts.trust?.validationGrounding.state)
			? "none"
			: validationInput(facts.trust?.validationGrounding.state),
		...(facts.outcomeCode !== undefined ? { outcomeCode: facts.outcomeCode } : {}),
		...(facts.contract !== undefined ? { contract: facts.contract } : {}),
		...(integrity !== undefined ? { seal: trustStateWord("artifactIntegrity", integrity.state) } : {}),
		...(facts.trust !== undefined
			? facts.reviewFindings !== undefined
				? { validation: reviewFindingsWords(facts.reviewFindings) }
				: typeof facts.checkerVerdict === "string"
					? { validation: facts.checkerVerdict }
					: { verdict: trustVerdictWord(facts.trust), validation: validationClause(facts.trust) }
			: {}),
		...(facts.failureMessage !== undefined ? { failure: facts.failureMessage } : {}),

		// A sealed report reads in its own words, as the transcript card reads it; its changed paths are already listed.
		...(facts.text !== undefined && facts.text.trim().length > 0
			? { answer: sealedReportAnswer(facts.text, facts.structured, { changed: changedPaths === undefined }) }
			: {}),
		...(changedPaths !== undefined ? { changedPaths } : {}),
		...(facts.refusedCalls !== undefined && facts.refusedCalls > 0
			? { refused: refusedCallsWords(facts.refusedCalls, facts.guardedCalls ?? 0) }
			: {}),
	};
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

export type CardState = "queued" | "running" | "stale" | "succeeded" | "failed" | "canceled";

export interface WorkerCard {
	runId: string;
	agentId: string;
	task: string;
	state: CardState;
	startedAtMs: number;
	endedAtMs: number | null;
	connection: string;
	model: string;
	/** Who asked for the run, for the identity cell. */
	origin: RunOrigin;
	/** A helper PanCode runs for the model (`↳`). */
	helper: boolean;
	toolCalls: number;
	elapsed?: string;
	/** The run's clock in milliseconds, live or stopped at its end. */
	elapsedMs?: number;
	toolCallsDisplay?: string;
	toolCap?: number;
	/** The run's tokens as the read model words a count: `~` estimated, `≥` with its unknown calls when partial. */
	tokens?: string;
	/** Formatted cost when something priced the run; absent rather than `$0.00` when nothing did. */
	cost?: string;
	phase: WorkerPhase;
	current: StreamRow | null;
	last: StreamRow | null;
	/** A permission ask waiting on the operator while the run is live. */
	asking: StreamRow | null;
	/** The newest finished calls, oldest first, for the detail's tool trail. */
	trail: StreamRow[];
	/** Newest prose, for a running card that is writing rather than calling tools. */
	lastText?: string;
	record: RunRecordView | null;
	/** Present on a step of a fleet run: the root it belongs to. */
	fleetRootId?: string;
	attempt: number;
	/** The ledger closed the row without a record; its own words. */
	ledgerDetail?: string;
}

function cardState(run: RunEnvelope): CardState {
	if (run.endedAt === null) {
		if (run.status === "queued") return "queued";
		if (run.status === "stale") return "stale";
		return "running";
	}
	const outcome = run.outcome ?? (run.status === "completed" ? "succeeded" : "failed");
	if (outcome === "succeeded") return "succeeded";
	if (outcome === "canceled") return "canceled";
	return "failed";
}

export function isLive(state: CardState): boolean {
	return state === "queued" || state === "running" || state === "stale";
}

function toolCapOf(run: RunEnvelope): number | undefined {
	const effective = run.budget?.effective;
	const cap = effective?.ceiling ?? effective?.toolCalls;
	return typeof cap === "number" && Number.isFinite(cap) && cap > 0 ? cap : undefined;
}

function lastProse(fold: RunFold): string | undefined {
	for (let index = fold.rows.length - 1; index >= 0; index -= 1) {
		const row = fold.rows[index];
		// A result-contract report is not prose: the card says the worker is writing, not its first JSON line.
		if (row?.kind === "text" && row.text.trim().length > 0)
			return isStructuredAnswerText(row.text) ? undefined : row.text;
		if (row?.kind === "tool") return undefined;
	}
	return undefined;
}

export interface BoardSource {
	stateDir: string;
	folds: RunFoldCache;
	/** Run records are immutable once sealed, so each is authenticated and read once its seal is checked. */
	records: Map<string, RunRecordView | null>;
	/**
	 * When a finished run whose seal was not yet checked is read again. The ledger closes a run before its record is
	 * sealed, and a read in that gap kept `seal unchecked` on the dock while `evidence inspect` said verified (bt-11).
	 */
	unsealed: Map<string, number>;
	ledger: LedgerSnapshot | null;
	/** A finished run's telemetry facts, kept while its journal's stamp is unchanged, so a sealed run folds once. */
	telemetry: Map<string, { stamp: string; facts: CardTelemetry }>;
}

export function createBoardSource(stateDir: string = pancodeStateDir()): BoardSource {
	return {
		stateDir,
		folds: createRunFoldCache(stateDir),
		records: new Map(),
		unsealed: new Map(),
		ledger: null,
		telemetry: new Map(),
	};
}

/** The ledger rows, re-read only when `runs.json` changed. A torn or failed read keeps the last good copy. */
function ledgerRuns(source: BoardSource): ReadonlyArray<RunEnvelope> {
	source.ledger = readLedgerSnapshot(source.ledger, source.stateDir);
	return source.ledger.runs;
}

/** A finished record is re-read at most this often until its seal is checked, and not past the wait after it ended. */
const UNSEALED_REREAD_MS = 1_000;
const UNSEALED_WAIT_MS = 60_000;

function finishedRecord(source: BoardSource, run: RunEnvelope, nowMs: number): RunRecordView | null {
	const retryAt = source.unsealed.get(run.id);
	if (source.records.has(run.id) && (retryAt === undefined || nowMs < retryAt))
		return source.records.get(run.id) ?? null;
	const view = runRecordView(run.id, source.stateDir);
	source.records.set(run.id, view);
	const endedAtMs = run.endedAt === null ? nowMs : Date.parse(run.endedAt);
	if (sealChecked(view) || !(nowMs - endedAtMs < UNSEALED_WAIT_MS)) source.unsealed.delete(run.id);
	else source.unsealed.set(run.id, nowMs + UNSEALED_REREAD_MS);
	return view;
}

interface CardTelemetry {
	toolCalls: number;
	elapsed: string;
	elapsedMs: number;
	toolCallsDisplay: string;
	tokens: string | undefined;
	cost: string | null;
}

/**
 * A run's telemetry as its card shows it. A finished run's clock stops at the ledger's end, so its facts depend on
 * its journal alone and are folded again only when the journal's stamp changes; a live run's clock moves every poll.
 */
function cardTelemetry(source: BoardSource, run: RunEnvelope, nowMs: number): CardTelemetry {
	const endedAtMs = run.endedAt === null ? Number.NaN : Date.parse(run.endedAt);
	const stamp = Number.isFinite(endedAtMs) ? runTelemetryJournalStamp(source.stateDir, run.id) : null;
	const kept = source.telemetry.get(run.id);
	if (stamp !== null && kept?.stamp === stamp) return kept.facts;
	const telemetry = runTelemetry(run.id, loadRunTelemetrySource(source.stateDir, run.id), {
		now: new Date(stamp !== null ? endedAtMs : nowMs),
	});
	const facts: CardTelemetry = {
		toolCalls: factKnownValue(telemetry.activity.toolCalls.fact),
		elapsed: telemetry.activity.elapsed.display,
		elapsedMs: factKnownValue(telemetry.activity.elapsed.fact),
		toolCallsDisplay: telemetry.activity.toolCalls.display,
		tokens: telemetry.row.tokens.display,
		cost: telemetry.row.usd.display,
	};
	if (stamp !== null) source.telemetry.set(run.id, { stamp, facts });
	return facts;
}

/** Rows of the detail's tool trail at the most generous tier. */
const TRAIL_ROWS = 3;

function runOrigin(run: RunEnvelope): RunOrigin {
	const origin = run.rootRequestOrigin ?? run.requestOrigin;
	return origin === "user" ? "operator" : origin === "agent" || origin === undefined ? "model" : "harness";
}

function toolTrail(fold: RunFold): StreamRow[] {
	const trail: StreamRow[] = [];
	for (let index = fold.rows.length - 1; index >= 0 && trail.length < TRAIL_ROWS; index -= 1) {
		const row = fold.rows[index];
		if (row?.kind === "tool" && row.pending !== true) trail.unshift(row);
	}
	return trail;
}

function buildCard(source: BoardSource, run: RunEnvelope, nowMs: number): WorkerCard {
	const fold = source.folds.fold(run.id);
	const state = cardState(run);
	let record: RunRecordView | null = null;
	if (!isLive(state)) record = finishedRecord(source, run, nowMs);
	const startedAtMs = Date.parse(run.startedAt);
	const endedAtMs = run.endedAt === null ? null : Date.parse(run.endedAt);
	const toolCap = toolCapOf(run);
	const telemetry = cardTelemetry(source, run, nowMs);
	const tokens = telemetry.tokens;
	const cost = telemetry.cost;
	const lastText = lastProse(fold);
	const rootRunId = run.lineage?.rootRunId;
	return {
		runId: run.id,
		agentId: run.agentId,
		task: run.task,
		state,
		startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : nowMs,
		endedAtMs: endedAtMs !== null && Number.isFinite(endedAtMs) ? endedAtMs : null,
		connection: run.connectionId,
		model: run.wireModelId,
		origin: runOrigin(run),
		helper: run.agentAudience === "shadow" || run.agentAudience === "internal",
		toolCalls: telemetry.toolCalls,
		elapsed: telemetry.elapsed,
		elapsedMs: telemetry.elapsedMs,
		toolCallsDisplay: telemetry.toolCallsDisplay,
		...(toolCap !== undefined ? { toolCap } : {}),
		...(tokens !== undefined ? { tokens } : {}),
		...(cost !== null ? { cost } : {}),
		phase: isLive(state) ? fold.phase : "settled",
		current: isLive(state) ? fold.current : null,
		last: fold.last,
		asking: isLive(state) ? fold.asking : null,
		trail: toolTrail(fold),
		...(lastText !== undefined ? { lastText } : {}),
		record,
		...(rootRunId?.startsWith("fleet-") ? { fleetRootId: rootRunId } : {}),
		attempt: run.lineage?.attempt ?? 0,
		...(record === null && !isLive(state) && run.outcomeDetail ? { ledgerDetail: run.outcomeDetail } : {}),
	};
}

export interface BoardModel {
	running: WorkerCard[];
	finished: WorkerCard[];
	/** True when the scope came from a session id rather than only the boot instant. */
	scopedToSession: boolean;
}

/** Where a finished run sorts on the board: its end, else its start, as its card reads them. */
function finishedOrderMs(run: RunEnvelope, nowMs: number): number {
	const endedAtMs = run.endedAt === null ? Number.NaN : Date.parse(run.endedAt);
	if (Number.isFinite(endedAtMs)) return endedAtMs;
	const startedAtMs = Date.parse(run.startedAt);
	return Number.isFinite(startedAtMs) ? startedAtMs : nowMs;
}

/**
 * The board: this session's workers in the inspection scope, running first
 * (newest first), then the most recent finished ones. A run with no session
 * stamp belongs here when it started after this PanCode did.
 */
export function loadBoard(
	source: BoardSource,
	request: WatchRequest | null,
	scope: ReturnType<typeof fleetInspectionScope>,
	nowMs: number,
): BoardModel {
	const runs = ledgerRuns(source);
	const sessionId = request?.sessionId ?? null;
	const sinceMs = request?.sinceMs ?? null;
	// Every attempt of a failover is its own card, as on the Fleet Runs board: an earlier failed attempt is a run with
	// its own route and reason, and the counts of the two surfaces agree.
	const mine = runs.filter((run) => {
		if (!scope.seesRun(run)) return false;
		if (sessionId !== null && run.sessionId === sessionId) return true;
		const started = Date.parse(run.startedAt);
		if (sinceMs !== null) return run.sessionId === null || sessionId === null ? started >= sinceMs : false;
		return sessionId === null;
	});
	// Rows are picked before any card is built: the ledger keeps up to a thousand, and each card reads a journal.
	const live = mine.filter((run) => isLive(cardState(run)));
	const shown = mine
		.filter((run) => !isLive(cardState(run)))
		.sort((a, b) => finishedOrderMs(b, nowMs) - finishedOrderMs(a, nowMs))
		.slice(0, FINISHED_CARD_LIMIT);
	sizeCallJournalCache(live.length + shown.length);
	const running = live.map((run) => buildCard(source, run, nowMs)).sort((a, b) => b.startedAtMs - a.startedAtMs);
	const finished = shown.map((run) => buildCard(source, run, nowMs));
	// A run that leaves the board but stays in the ledger can come back; its fold resumes rather than restarts.
	const ledgerIds = new Set(runs.map((run) => run.id));
	source.folds.retain(ledgerIds);
	for (const runId of source.telemetry.keys()) if (!ledgerIds.has(runId)) source.telemetry.delete(runId);
	return { running, finished, scopedToSession: sessionId !== null };
}

// ---------------------------------------------------------------------------
// Takeover
// ---------------------------------------------------------------------------

export interface TakeoverModel {
	card: WorkerCard;
	fold: RunFold;
	fleet: FleetRunContext | null;
}

export function loadTakeover(source: BoardSource, runId: string, nowMs: number): TakeoverModel | null {
	const run = ledgerRuns(source).find((entry) => entry.id === runId);
	if (run === undefined) return null;
	const card = buildCard(source, run, nowMs);
	const fleet = card.fleetRootId === undefined ? null : readFleetRunContext(card.fleetRootId);
	return { card, fold: source.folds.fold(runId), fleet };
}

export function successorRun(source: BoardSource, runId: string): string | null {
	return findSuccessorRun(ledgerRuns(source), runId);
}
