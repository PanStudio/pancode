// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { canonicalizeRawPath, judgeByText } from "../../../core/path-canonical.js";
import { relativeWithin } from "../../../core/path-containment.js";
import { dispatchTargetsScout, isReadOnlyCall } from "../../../core/read-only-calls.js";
import { renderCalls } from "../../../core/telemetry/render.js";
import { ToolNames } from "../../../core/tool-names.js";
import { turnCanCallTool } from "../../../core/turn-constraints.js";
import { runRecordEnded, runRecordWord } from "../../../core/views/run-lifecycle.js";
import { expandPath } from "../../../tools/path-utils.js";
import {
	type MiddlewareEffect,
	type MiddlewareHookEvaluationContext,
	type MiddlewareHookInput,
	type MiddlewareHookRegistration,
	metadataString,
} from "../../middleware/index.js";
import type { DispatchContract } from "../contract.js";
import type { DetachedBatchRecord } from "../detached-batches.js";
import { refusedCallsWords } from "../failure-headline.js";
import { fleetRootResultNotSavedMessage, isFleetRootId } from "../fleet-root-record.js";
import type { FleetRunLauncher } from "../fleet-run-launcher.js";
import { dispatchOwnerOf, dispatchOwnership } from "../ownership.js";
import { readRunResultFacts } from "../run-result-facts.js";
import type { RunOutcome } from "../types.js";
import { dispatchMutatedParentWorkspace } from "../workspace-mutation.js";

/**
 * Detached-dispatch collection nudge, packaged as a hook registration (same
 * shape as the open-tasks nudge in task-nudge.ts).
 *
 * A detached batch returns before its runs finish, so nothing in the turn
 * forces the model back to the results. While the turn goes on, the tool
 * boundary after a batch settles names it once with the collect call, so a
 * model that kept working neither polls nor guesses. When a settled turn ends
 * while at least one uncollected batch has every run terminal, the turn is
 * carried onward with a `request_continuation`. The turn controller collects the
 * ready batches before the next model call and supplies their results. Collection marks the batch in the
 * durable store, which removes it from the open list and silences the nudge,
 * including across session resume.
 *
 * A headless reply cannot leave running batches for a later turn, so it gets
 * one chance to wait for their results through monitor. Attended sessions
 * leave them running; aborted and errored turns are never restarted.
 */

const DETACHED_DISPATCH_NUDGE_REGISTRATION_ID = "nudge.detached-dispatch";
const READ_ONLY_EXPLORATION_NUDGE_REGISTRATION_ID = "nudge.read-only-exploration";
const READ_ONLY_EXPLORATION_NUDGE_CALL_THRESHOLD = 9;
const UNBACKED_WORKER_CLAIM_REGISTRATION_ID = "rail.unbacked-worker-claim";

export const EXPLORATION_NUDGE_TURN_LIMIT = 32;
const NO_TURN = "no-turn";
// A short follow-up may reuse exploration; five idle minutes end that scope.
// The stale advice in #431 survived 45 minutes and crossed into a new task.
export const FOLLOW_UP_IDLE_MS = 5 * 60_000;
export const SHORT_FOLLOW_UP = /^(?:continue|go on|keep going|carry on|proceed)(?:[.!]|\s+please[.!]?)?$/iu;

interface ExplorationTurnState {
	readOnlyCalls: number;
	mutated: boolean;
	scoutSucceeded: boolean;
	/** The advisory was already issued for this user turn. */
	advised: boolean;
}

function buildReadOnlyExplorationMessage(): string {
	return `[PanCode] This turn used ${READ_ONLY_EXPLORATION_NUDGE_CALL_THRESHOLD}+ read-only exploration calls without a successful Scout dispatch; delegate broad repository reconnaissance to Scout when more exploration is needed. If Scout already failed, confirm its useful leads with focused reads and synthesize; do not repeat its entire search.`;
}

function isNonRepositoryContextCall(input: MiddlewareHookInput): boolean {
	if (input.toolName !== ToolNames.Context) return false;
	const scope = typeof input.toolArgs?.scope === "string" ? input.toolArgs.scope.trim().toLowerCase() : null;
	return scope !== null && scope !== "workspace";
}

export function isReadOnlyExplorationCall(input: MiddlewareHookInput, workspaceRoot: string): boolean {
	if (isNonRepositoryContextCall(input) || !isReadOnlyCall(input.toolName ?? "", input.toolArgs)) return false;
	// A shell command can read several roots and hide them behind variables.
	// Count only tools whose repository scope can be established (#431).
	if (input.toolName === ToolNames.Bash) return false;
	return isWorkspaceCall(input, workspaceRoot);
}

function isWorkspaceCall(input: MiddlewareHookInput, workspaceRoot: string): boolean {
	return workspaceRelativeTarget(input, workspaceRoot) !== null;
}

/** The call's `path` (under its `cwd`) relative to the workspace root; null outside the workspace or unresolvable. */
export function workspaceRelativeTarget(input: MiddlewareHookInput, workspaceRoot: string): string | null {
	const raw = input.toolArgs?.path ?? ".";
	const cwd = input.toolArgs?.cwd ?? workspaceRoot;
	if (typeof raw !== "string" || typeof cwd !== "string") return null;
	// A refused call is counted too, so its path on another computer is taken by its text.
	return judgeByText(() => {
		const root = canonicalizeRawPath(workspaceRoot, process.cwd());
		const base = canonicalizeRawPath(expandPath(cwd), workspaceRoot);
		if (root === null || base === null) return null;
		const target = canonicalizeRawPath(expandPath(raw), base);
		return target === null ? null : relativeWithin(target, root);
	});
}

/** A succeeded typed change inside the workspace: the same signals the read-only exploration advisory resets on. */
export function changedWorkspace(input: MiddlewareHookInput, workspaceRoot: string): boolean {
	if (input.hook !== "after_tool" || input.metadata?.resultKind !== "ok") return false;
	if (input.toolName === ToolNames.Dispatch) return dispatchMutatedParentWorkspace(input.toolResultDetails);
	return (
		(input.toolName === ToolNames.Edit || input.toolName === ToolNames.Write || input.toolName === "apply_patch") &&
		isWorkspaceCall(input, workspaceRoot)
	);
}

function hasActiveTool(input: MiddlewareHookInput, toolName: string): boolean {
	const activeToolNames = input.metadata?.activeCapabilityNames ?? input.metadata?.activeToolNames;
	return (
		typeof activeToolNames === "string" &&
		activeToolNames
			.split(",")
			.map((name) => name.trim())
			.includes(toolName)
	);
}

function newExplorationTurnState(advised = false): ExplorationTurnState {
	return {
		readOnlyCalls: 0,
		mutated: false,
		scoutSucceeded: false,
		advised,
	};
}

function markScoutSuccess(state: ExplorationTurnState): void {
	state.scoutSucceeded = true;
}

/**
 * Advise Scout for repository exploration without successful mutation or Scout.
 * Keep a completed turn's advice pending until a short, explicit continuation;
 * a fresh task must never inherit it (#431).
 */
function turnKey(input: MiddlewareHookInput): string {
	const userTurnId = input.hook === "turn_end" ? input.metadata?.userTurnId : undefined;
	return (typeof userTurnId === "string" && userTurnId.length > 0 ? userTurnId : input.turnId) ?? input.runId ?? NO_TURN;
}

export function createReadOnlyExplorationNudgeRegistration(
	deps: {
		workspaceRoot?: () => string;
		scoutAdvisedTurns?: ReadonlySet<string>;
		isScoutConstrained?: (turnId: string | undefined) => boolean;
	} = {},
): {
	registration: MiddlewareHookRegistration;
} {
	let pending: { at: number; sessionId: string | undefined } | null = null;
	const byTurn = new Map<string, ExplorationTurnState>();
	const remember = (key: string, state: ExplorationTurnState): ExplorationTurnState => {
		if (byTurn.size >= EXPLORATION_NUDGE_TURN_LIMIT && !byTurn.has(key)) {
			const oldest = byTurn.keys().next().value;
			if (oldest !== undefined) byTurn.delete(oldest);
		}
		byTurn.set(key, state);
		return state;
	};
	const stateForTool = (key: string): ExplorationTurnState =>
		byTurn.get(key) ?? remember(key, newExplorationTurnState());
	// Counts restart for the next model round of the same user turn; whether the
	// advisory is already spent carries across those rounds.
	const takeTurnEndState = (key: string): ExplorationTurnState | null => {
		const bound = byTurn.get(key);
		if (bound === undefined) return null;
		const carried = newExplorationTurnState(bound.advised);
		carried.scoutSucceeded = bound.scoutSucceeded;
		carried.mutated = bound.mutated;
		byTurn.set(key, carried);
		return bound;
	};
	const markAdvised = (key: string): void => {
		const carried = byTurn.get(key);
		if (carried) carried.advised = true;
	};
	return {
		registration: {
			id: READ_ONLY_EXPLORATION_NUDGE_REGISTRATION_ID,
			description: "advise Scout delegation after prolonged read-only repository exploration",
			hooks: ["turn_start", "before_tool", "after_tool", "turn_end"],
			evaluate(input: MiddlewareHookInput, context?: MiddlewareHookEvaluationContext): ReadonlyArray<MiddlewareEffect> {
				if (input.hook === "turn_start") {
					const advice = pending;
					pending = null;
					if (
						advice === null ||
						advice.sessionId !== input.sessionId ||
						performance.now() - advice.at >= FOLLOW_UP_IDLE_MS ||
						(input.metadata?.requestContinuation !== true && !SHORT_FOLLOW_UP.test(input.text?.trim() ?? "")) ||
						!turnCanCallTool(input, ToolNames.Dispatch) ||
						deps.isScoutConstrained?.(metadataString(input, "userTurnId") ?? input.turnId) === true
					)
						return [];
					// The count belongs to the turn that ended; this turn only follows it up (#431).
					context?.evidence?.("count:read-only-calls@prior-turn");
					return [
						{ kind: "inject_reminder", message: buildReadOnlyExplorationMessage(), severity: "info", audience: "model" },
					];
				}
				const key = turnKey(input);
				if (input.hook === "before_tool" || input.hook === "after_tool") {
					if (input.metadata?.origin === "harness") return [];
					const root = deps.workspaceRoot?.() ?? process.cwd();
					const state = stateForTool(key);
					if (changedWorkspace(input, root)) {
						state.mutated = true;
						state.readOnlyCalls = 0;
					}
					if (input.toolName === ToolNames.Dispatch) {
						if (input.hook === "after_tool" && dispatchTargetsScout(input.toolArgs)) {
							if (input.metadata?.resultKind === "ok") markScoutSuccess(state);
						}
						return [];
					}
					if (input.hook === "after_tool" || !isReadOnlyExplorationCall(input, root)) return [];
					state.readOnlyCalls += 1;
					return [];
				}
				if (input.hook !== "turn_end") return [];
				const state = takeTurnEndState(key);
				const stopReason = input.metadata?.stopReason;
				if (stopReason !== undefined && stopReason !== "stop") return [];
				if (!hasActiveTool(input, ToolNames.Dispatch)) return [];
				const scoutAdvised =
					deps.scoutAdvisedTurns?.has(key) === true ||
					(input.turnId !== undefined && deps.scoutAdvisedTurns?.has(input.turnId) === true);
				if (
					!state ||
					state.advised ||
					scoutAdvised ||
					state.mutated ||
					state.scoutSucceeded ||
					state.readOnlyCalls < READ_ONLY_EXPLORATION_NUDGE_CALL_THRESHOLD
				) {
					return [];
				}
				markAdvised(key);
				pending = { at: performance.now(), sessionId: input.sessionId };
				return [];
			},
		},
	};
}

/**
 * Honesty rail for fabricated worker results.
 *
 * A model under context pressure can narrate a worker it never dispatched:
 * "the scout investigation is complete" after twelve inline greps, headed
 * "Scout Shadow Report". Nothing in the turn contradicts it, and the operator
 * has no receipt id to check against.
 *
 * The check is per-turn and mechanical, never an LLM judge: the final
 * assistant text matched against worker-result claim shapes, and whether any
 * dispatch call ran in the same turn. When a claim is made and no dispatch
 * ran, the turn ends with one advisory transcript line. Detection is
 * deliberately conservative: an intention ("let me dispatch a scout") is not a
 * claim, so only a claim of results trips it. A shared `[worker result]` note
 * or collected detached batch also backs a claim without a dispatch in this turn.
 */
const WORKER_NOUN = "(?:scouts?|shadow (?:agent|worker)s?|sub-?agents?|workers?)";
const RESULT_VERB =
	"(?:found|reported|returned|investigated|explored|concluded|confirmed|discovered|surfaced|completed|is complete|came back)";
// Prose that explains how dispatch works ("when the worker has completed, the
// coordinator reads the receipt") shares nouns and verbs with a fabricated
// result. A claim is a definite, specific worker plus a result verb with no
// conditional or modal word between them.
const DEFINITE = "(?<!\\b(?:if|when|whenever|once|until|unless|whether)\\s)(?:the|this|that|our|my|each|both)";
const NOT_HYPOTHETICAL =
	"(?:(?!\\b(?:if|when|whenever|once|until|unless|whether|can|could|may|might|will|would|should|must|shall)\\b)[^.\\n])";

const WORKER_CLAIM_PATTERNS: ReadonlyArray<RegExp> = [
	// "the scout found ...", "the scout investigation is complete", "both workers came back ..."
	new RegExp(
		`\\b${DEFINITE}\\s+(?:[\\w-]+\\s+){0,2}?${WORKER_NOUN}\\b${NOT_HYPOTHETICAL}{0,40}?\\b${RESULT_VERB}\\b`,
		"i",
	),
	// "... reported by the scout"
	new RegExp(`\\b${RESULT_VERB}\\b${NOT_HYPOTHETICAL}{0,24}\\bby\\s+${DEFINITE}\\s+${WORKER_NOUN}\\b`, "i"),
	// A titled worker deliverable, only as a heading or bold title: "## Scout Shadow Report",
	// "**Worker findings**". A mid-sentence "worker summary" is architecture prose.
	/^[ \t]*(?:#{1,6}[ \t]+|\*\*|__)(?:the\s+)?(?:scout|shadow|worker)\b[^\n]{0,20}\b(?:report|findings|summary)\b/im,
];

function claimsWorkerResults(text: string | undefined): boolean {
	if (typeof text !== "string" || text.trim().length === 0) return false;
	return WORKER_CLAIM_PATTERNS.some((pattern) => pattern.test(text));
}

function buildUnbackedWorkerClaimMessage(): string {
	return "[PanCode] No dispatch ran this turn; worker results named above are not backed by a run record. Dispatch the work or state plainly that you did it inline.";
}

/**
 * Contradicts a worker claim that no dispatch call backs. One advisory line,
 * no continuation: the turn is already over and the operator, not another
 * model round, decides what to do about it.
 */
export function createUnbackedWorkerClaimRegistration(): MiddlewareHookRegistration {
	const dispatchedTurns = new Set<string>();
	const remember = (key: string): void => {
		if (dispatchedTurns.size >= EXPLORATION_NUDGE_TURN_LIMIT && !dispatchedTurns.has(key)) {
			const oldest = dispatchedTurns.values().next().value;
			if (oldest !== undefined) dispatchedTurns.delete(oldest);
		}
		dispatchedTurns.add(key);
	};
	return {
		id: UNBACKED_WORKER_CLAIM_REGISTRATION_ID,
		description: "contradict a worker/scout result claim that no dispatch call in the turn backs",
		hooks: ["after_tool", "turn_end"],
		evidence: "regex:WORKER_CLAIM_PATTERNS@assistant-text",
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			const key = turnKey(input);
			if (input.hook === "after_tool") {
				// Any completed dispatch counts, succeeded or not: a run that failed is
				// still visible in the transcript and honestly reportable. Only a turn
				// with no dispatch call at all can fabricate one.
				if (input.toolName === ToolNames.Dispatch) remember(key);
				return [];
			}
			if (input.hook !== "turn_end") return [];
			const dispatched = dispatchedTurns.delete(key);
			const stopReason = input.metadata?.stopReason;
			if (stopReason !== undefined && stopReason !== "stop") return [];
			// A surface without the dispatch tool cannot have dispatched, so a worker
			// mention there is discussion, not a fabricated result.
			if (!hasActiveTool(input, ToolNames.Dispatch)) return [];
			// Shared notes and detached collections bring worker results into this
			// turn without a new dispatch (#73, CLI-P23).
			if (input.metadata?.sharedWorkerNote === true || input.metadata?.collectedDetachedBatch === true) return [];
			if (dispatched || !claimsWorkerResults(input.text)) return [];
			return [{ kind: "inject_reminder", message: buildUnbackedWorkerClaimMessage(), severity: "warn" }];
		},
	};
}

type DetachedTerminalOutcome = RunOutcome | "missing" | "unknown";
type DetachedTerminalOutcomeCounts = Partial<Record<DetachedTerminalOutcome, number>>;

export interface DetachedBatchNudgeView {
	id: string;
	total: number;
	terminal: number;
	terminalOutcomes?: Readonly<DetachedTerminalOutcomeCounts>;
	/** Present when a fleet root finished, but persisting its durable result failed. */
	resultNotSaved?: string;
}

function incrementTerminalOutcome(counts: DetachedTerminalOutcomeCounts, outcome: DetachedTerminalOutcome): void {
	counts[outcome] = (counts[outcome] ?? 0) + 1;
}

/**
 * Open (uncollected) detached batches this session owns or inherited from a
 * session it was forked from, with terminal-run progress, computed from the
 * durable batch store and the run ledger. A ledger row pruned from the bounded
 * ring counts as terminal: it can never complete, so the batch must stay
 * collectible instead of pending forever.
 *
 * The batch store is machine-wide. Without the ownership filter a batch
 * another project dispatched, or one a crashed session left behind, turned
 * every other session's turn end into a forced continuation telling the model
 * to collect results it knew nothing about.
 */
export function openDetachedBatchViews(
	dispatch: Pick<DispatchContract, "detached" | "getRun" | "owner" | "assignments">,
	only?: Iterable<string>,
	snapshot?: ReadonlyArray<DetachedBatchRecord>,
): DetachedBatchNudgeView[] {
	const detached = dispatch.detached;
	if (!detached) return [];
	let records: ReturnType<typeof detached.list>;
	try {
		// Turn control already took a snapshot; a named wake reads only its batches.
		records =
			only === undefined
				? (snapshot ?? detached.list({ owner: dispatchOwnerOf(dispatch) }))
				: [...only].flatMap((id) => {
						const record = detached.get(id);
						return record !== null ? [record] : [];
					});
	} catch {
		return [];
	}
	// Nothing named reaches no owner: a deferred contract's owner() throws and starts the engine load.
	if (records.length === 0) return [];
	const ownership = dispatchOwnership(dispatchOwnerOf(dispatch));
	const owned = records.filter(
		(record) =>
			record.collectedAt === null &&
			ownership.collectsBatch(record) &&
			(record.pendingCollector == null || record.pendingCollector === ownership.owner.sessionId),
	);
	return owned.map((record) => {
		let terminal = 0;
		const terminalOutcomes: DetachedTerminalOutcomeCounts = {};
		for (const run of record.runs) {
			const assignment = dispatch.assignments?.getStored(run.assignmentId) ?? null;
			if (assignment?.status === "running") continue;
			const row = dispatch.getRun(assignment?.terminalRunId ?? run.runId);
			if (row === null) {
				terminal += 1;
				incrementTerminalOutcome(terminalOutcomes, "missing");
			} else if (runRecordEnded(row)) {
				terminal += 1;
				incrementTerminalOutcome(terminalOutcomes, row.outcome ?? "unknown");
			}
		}
		return { id: record.id, total: record.runs.length, terminal, terminalOutcomes };
	});
}

/**
 * A model-started detached fleet root reads as a one-run batch: open while it runs, ready to collect once its durable
 * result seals, and marked `resultNotSaved` (never terminal-without-result) if persisting that result failed.
 */
export function uncollectedFleetRootViews(
	fleetRuns: Pick<FleetRunLauncher, "uncollected"> | null | undefined,
): DetachedBatchNudgeView[] {
	return (fleetRuns?.uncollected() ?? []).map((root) => {
		if (root.sealed) return { id: root.rootId, total: 1, terminal: 1 };
		return {
			id: root.rootId,
			total: 1,
			terminal: 0,
			...(root.resultError !== undefined ? { resultNotSaved: root.resultError } : {}),
		};
	});
}

/** Finished detached batches, and sealed model-started fleet roots nothing has collected. */
export function finishedDetachedBatchIds(
	dispatch: Pick<DispatchContract, "detached" | "getRun" | "owner" | "assignments">,
	fleetRuns?: Pick<FleetRunLauncher, "uncollected"> | null,
	snapshot?: ReadonlyArray<DetachedBatchRecord>,
): ReadonlyArray<string> {
	return [...openDetachedBatchViews(dispatch, undefined, snapshot), ...uncollectedFleetRootViews(fleetRuns)]
		.filter((view) => view.total > 0 && view.terminal >= view.total)
		.map((view) => view.id);
}

/** A batch this session dispatched that a fork of it collected first, which this session has not been told about. */
interface CollectedElsewhereView {
	id: string;
	collectedBy: string;
	/**
	 * `refusedCalls` and `guardedCalls` come from the run's settled facts, the worker card's source, so a run whose
	 * only call was refused is not reported as a clean success.
	 */
	runs: ReadonlyArray<{
		runId: string;
		agentId: string;
		outcome: string;
		toolCalls?: number;
		refusedCalls?: number;
		guardedCalls?: number;
	}>;
}

/**
 * Batches this session dispatched that another session collected first. Only
 * a fork of this session can (first collector wins), and collection silences
 * this session's nudge, so without this the dispatching model goes on saying
 * the runs are still in the background.
 */
export function batchesCollectedElsewhere(
	dispatch: Pick<DispatchContract, "getRun" | "assignments">,
	sessionId: string | null,
	records: ReadonlyArray<DetachedBatchRecord>,
): CollectedElsewhereView[] {
	if (sessionId === null) return [];
	return records.flatMap((record) => {
		const collectedBy = record.collectedBy;
		if (record.sessionId !== sessionId || record.collectedAt === null || record.ownerToldAt !== undefined) return [];
		if (collectedBy === undefined || collectedBy === sessionId) return [];
		const runs = record.runs.map((run) => {
			const assignment = dispatch.assignments?.getStored(run.assignmentId) ?? null;
			const row = dispatch.getRun(assignment?.terminalRunId ?? run.runId);
			const outcome = row === null ? "ledger row missing" : runRecordWord(row);
			const runId = row?.id ?? run.runId;
			const facts = readRunResultFacts(runId);
			return {
				runId,
				agentId: run.agentId,
				outcome,
				...(facts?.toolCalls !== undefined ? { toolCalls: facts.toolCalls } : {}),
				...(facts?.refusedCalls !== undefined ? { refusedCalls: facts.refusedCalls } : {}),
				...(facts?.guardedCalls !== undefined ? { guardedCalls: facts.guardedCalls } : {}),
			};
		});
		return [{ id: record.id, collectedBy, runs }];
	});
}

/** The outcome, plus the worker card's call counts when a call was kept from running. */
function collectedRunOutcome(run: CollectedElsewhereView["runs"][number]): string {
	const refused = run.refusedCalls ?? 0;
	if (refused <= 0) return run.outcome;
	const calls = run.toolCalls !== undefined ? [renderCalls(String(run.toolCalls))] : [];
	return [run.outcome, ...calls, refusedCallsWords(refused, run.guardedCalls ?? 0)].join(" · ");
}

export function collectedElsewhereLine(view: CollectedElsewhereView): string {
	const runs = view.runs.map((run) => `run ${run.runId} (${run.agentId}) ${collectedRunOutcome(run)}`).join(", ");
	return (
		`- batch ${view.id} was collected by session ${view.collectedBy}: ${runs || "no runs"}. ` +
		`It is settled, not running in the background; its results went to that session. ` +
		`monitor(mode="collect", batch_id="${view.id}") re-reads them here.`
	);
}

interface CreateDetachedDispatchNudgeRegistrationOptions {
	/**
	 * Live view of open detached batches; see openDetachedBatchViews. With `only`, the named batches and every
	 * uncollected fleet root, read without the machine-wide scan.
	 */
	getOpenBatches: (only?: Iterable<string>) => ReadonlyArray<DetachedBatchNudgeView>;
	/** The process ends with the turn (a headless run), so no later turn collects a batch that is still running. */
	endsWithTurn?: boolean;
}

const isReady = (view: DetachedBatchNudgeView): boolean =>
	view.resultNotSaved === undefined && view.total > 0 && view.terminal >= view.total;

function collectCall(id: string, viaGateway = false): string {
	const target = isFleetRootId(id) ? "run_id" : "batch_id";
	return viaGateway
		? `gateway(op="call", capability="monitor", args=${JSON.stringify({ mode: "collect", [target]: id })})`
		: `monitor(mode="collect", ${target}=${JSON.stringify(id)})`;
}

function settledBatchNotice(view: DetachedBatchNudgeView): string {
	const outcomes = Object.entries(view.terminalOutcomes ?? {}).map(([outcome, count]) => `${count} ${outcome}`);
	const runs = view.id.startsWith("sh-")
		? "1 command"
		: `${view.total} run(s)${outcomes.length > 0 ? `: ${outcomes.join(", ")}` : ""}`;
	return `[PanCode] Background item ${view.id} finished (${runs}). Its results are not in your context yet: ${collectCall(view.id)} returns them.`;
}

export function createDetachedDispatchNudgeRegistration(
	options: CreateDetachedDispatchNudgeRegistrationOptions,
): MiddlewareHookRegistration {
	// Batches this session detached that are still running, and the settled ones a tool boundary already named.
	const watching = new Set<string>();
	const told = new Set<string>();
	let askedToWait = false;
	const settledSinceLastCall = (input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> => {
		const started = input.toolResultDetails;
		if (started?.mode === "detached" && typeof started.batchId === "string") watching.add(started.batchId);
		let views: ReadonlyArray<DetachedBatchNudgeView>;
		try {
			views = options.getOpenBatches(watching);
		} catch {
			return [];
		}
		const settled = views.filter((view) => isReady(view) && !told.has(view.id));
		for (const view of settled) told.add(view.id);
		// Stop reading a batch once named, or once gone from the open list (collected, by the model or the turn controller).
		for (const id of watching) if (told.has(id) || !views.some((view) => view.id === id)) watching.delete(id);
		return settled.map((view) => ({ kind: "inject_reminder", audience: "model", message: settledBatchNotice(view) }));
	};
	return {
		id: DETACHED_DISPATCH_NUDGE_REGISTRATION_ID,
		description:
			"name settled batches at tool boundaries, collect finished results at turn end, and let a headless reply wait for running batches once",
		hooks: ["turn_start", "after_tool", "turn_end"],
		evidence: "count:ready-detached-batches@turn-end",
		evaluate(input: MiddlewareHookInput): ReadonlyArray<MiddlewareEffect> {
			// A continuation may have a new ledger id, but it does not start a new operator turn.
			if (input.hook === "turn_start" && input.metadata?.requestContinuation !== true) askedToWait = false;
			if (input.hook === "after_tool") return settledSinceLastCall(input);
			if (input.hook !== "turn_end") return [];
			// Only settled stop turns are candidates; aborted and errored turns
			// already carry their own recovery path. Absent stopReason is "stop",
			// mirroring the finish contract.
			const stopReason = input.metadata?.stopReason;
			if (stopReason !== undefined && stopReason !== "stop") return [];
			// A surface without access to monitor can never collect a batch, so
			// nudging it would loop against a wall.
			const activeToolNames = input.metadata?.activeCapabilityNames ?? input.metadata?.activeToolNames;
			if (typeof activeToolNames === "string" && !activeToolNames.split(",").includes(ToolNames.Monitor)) return [];
			let views: ReadonlyArray<DetachedBatchNudgeView>;
			try {
				views = options.getOpenBatches();
			} catch {
				return [];
			}
			const unsaved = views.filter((view) => view.resultNotSaved !== undefined);
			const ready = views.filter(isReady);
			const running = views.filter((view) => view.resultNotSaved === undefined && view.terminal < view.total);
			const effects: MiddlewareEffect[] = [];
			if (unsaved.length > 0) {
				const listed = unsaved.map((view) => fleetRootResultNotSavedMessage(view.id, view.resultNotSaved)).join("; ");
				effects.push({
					kind: "inject_reminder",
					audience: "model",
					severity: "warn",
					message: `[PanCode] ${listed}. Do not wait for it as running; inspect with monitor mode="collect" or report the persistence failure.`,
					fact: "uncollected_run",
				});
			}
			if (
				options.endsWithTurn &&
				!askedToWait &&
				running.length > 0 &&
				input.text?.trim() &&
				typeof activeToolNames === "string" &&
				input.metadata?.terminalToolResult !== true &&
				input.metadata?.completionState === undefined &&
				input.metadata?.toolsLocked !== true
			) {
				askedToWait = true;
				const attached = input.metadata?.activeToolNames;
				const viaGateway = typeof attached === "string" && !attached.split(",").includes(ToolNames.Monitor);
				const calls = running.map(({ id }) => collectCall(id, viaGateway));
				effects.push({
					kind: "request_continuation",
					note: "detached batches are still running at a headless turn end",
					message: `[PanCode] This run ends with your reply. Wait for the running batches with ${calls.join(", ")}, then answer from their results.`,
					fact: "uncollected_run",
				});
			} else if (ready.length > 0) {
				effects.push({
					kind: "request_continuation",
					note: "finished detached batches are waiting",
					toolFree: true,
					message: `PanCode will collect ${ready.length} finished detached batch(es) before the next model call.`,
					fact: "uncollected_run",
				});
			} else if (options.endsWithTurn && input.metadata?.completionState !== undefined && running.length > 0) {
				// A declared run that ends its process seals the uncollected fact without asking for more work (fleet design
				// 4.3). A session goes on: what still runs is named by the turn's receipt and collected when it ends.
				effects.push({
					kind: "inject_reminder",
					audience: "model",
					message: `[PanCode] ${running.length} detached dispatch batch(es) are still running and uncollected; collect them with monitor before calling the work done.`,
					fact: "uncollected_run",
				});
			}
			return effects;
		},
	};
}
