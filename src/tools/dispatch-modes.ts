// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { pancodeStateDir } from "../core/xdg.js";
import {
	closeCollective,
	openCollective,
	openPeerCollective,
	type PeerCollective,
	skipTasks,
} from "../domains/agentives/index.js";
import {
	projectLedgerAssignments,
	projectReceiptFindings,
	renderAgentLedgerSection,
} from "../domains/dispatch/agent-ledger.js";
import type { DispatchRequest } from "../domains/dispatch/contract.js";
import { reportDispatchDiagnostic } from "../domains/dispatch/dispatch-diagnostic.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import { readVerifiedRun, type SettledRunRecord } from "../domains/telemetry/index.js";
import {
	fallbackProgressBus,
	newGateGroupId,
	PARENT_CANCEL,
	type RegisteredDispatchToolDeps,
} from "./dispatch-call.js";
import { type BackgroundSwitch, DispatchBackgroundedError, watchGrantYield } from "./dispatch-detach.js";
import { isPipelineStepFailure, pipelineFailureReason } from "./dispatch-gate-runs.js";
import { type CompletedRun, completeRun } from "./dispatch-output.js";
import type { DispatchToolDeps } from "./dispatch-types.js";

export class PipelineHaltError extends Error {
	constructor(
		message: string,
		readonly runs: ReadonlyArray<CompletedRun>,
	) {
		super(message);
		this.name = "PipelineHaltError";
	}
}

function ledgerProjectionFor(deps: DispatchToolDeps, ledgerId: string) {
	const runs = deps.dispatch.listRuns().filter((run) => run.projection?.ledgerId === ledgerId);
	const settled = new Map<string, SettledRunRecord | null>();
	// S8: a run whose seal does not verify cannot appear as findings on the board.
	const readRun = (run: RunEnvelope): SettledRunRecord | null => {
		if (!settled.has(run.id)) settled.set(run.id, readVerifiedRun(pancodeStateDir(), run.id));
		return settled.get(run.id) ?? null;
	};
	return {
		assignments: projectLedgerAssignments(runs, readRun),
		// Each run's answer is printed above the board, so its findings are not repeated there.
		answered: projectReceiptFindings(runs, readRun),
	};
}

/**
 * Ledger seam for the serialized forms (sequential, pipeline, a lone task): the host records the collective, its graph
 * and each attempt, and no member reads a board. A ledger that cannot be opened leaves the runs unseated; requests that
 * already sit in a collective keep theirs.
 */
async function openSerializedLedger(
	requests: ReadonlyArray<DispatchRequest>,
	origin: string,
	pipeline: boolean,
): Promise<PeerCollective | null> {
	if (requests.some((request) => request.ledger !== undefined || request.seat !== undefined)) return null;
	try {
		return await openCollective({
			ledger: newGateGroupId("ledger"),
			origin,
			tasks: requests.map((request, index) => ({
				title: request.agentId,
				brief: request.task,
				...(pipeline && index > 0 ? { dependsOn: [index - 1] } : {}),
			})),
			policy: {
				form: "serialized",
				audience: "all",
				carry: pipeline ? "output" : "none",
				failure: pipeline ? "halt-on-quality" : "continue",
				settle: { kind: "all" },
				workers: 1,
			},
		});
	} catch (error) {
		reportDispatchDiagnostic(`open the ${origin} collective`, error);
		return null;
	}
}

function seatSerialized(
	collective: PeerCollective | null,
	requests: ReadonlyArray<DispatchRequest>,
): DispatchRequest[] {
	if (collective === null) return [...requests];
	return requests.map((request, index) => ({
		...request,
		seat: { id: collective.ledger, collective: collective.collective, task: collective.tasks[index] as string },
	}));
}

/**
 * One at a time: each run completes before the next dispatches. Also serves
 * single-task parallel calls, where batching adds nothing. The timeout and
 * abort signal cover the whole sequence; remaining tasks are skipped once
 * either fires and the skip is reported through the thrown error.
 */
export async function runSequential(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	mode: string,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	background: BackgroundSwitch,
): Promise<CompletedRun[]> {
	const collective = await openSerializedLedger(requests, `dispatch ${mode}`, false);
	requests = seatSerialized(collective, requests);
	let backgrounded = false;
	const runs: CompletedRun[] = [];
	let expired = false;
	let activeRunId: string | null = null;
	// The operator signal is a cancel; the timer is a timeout. Both stop the
	// sequence, but the timeout carries a cause so the receipt names it.
	const abortActive = (bySignal: boolean): void => {
		expired = true;
		if (activeRunId !== null) {
			deps.dispatch.abort(
				activeRunId,
				bySignal ? PARENT_CANCEL : { cause: "timeout", detail: `timed out after ${timeoutMs}ms` },
			);
		}
	};
	const onSignalAbort = (): void => abortActive(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abortActive(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		for (const [index, request] of requests.entries()) {
			if (expired || signal?.aborted) {
				throw new Error(
					`${mode} dispatch stopped after ${runs.length}/${requests.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`}`,
				);
			}
			const handle = await deps.dispatch.dispatch(request);
			activeRunId = handle.runId;
			const registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
			const completion = registered.completion.then((value) => ({ kind: "completed" as const, value }));
			const grantYield = watchGrantYield(deps.dispatch, () => [handle.runId]);
			const settled = await Promise.race([
				completion,
				background.requested.then(() => ({ kind: "background" as const })),
				grantYield.requested,
			]).finally(() => grantYield.dispose());
			if (settled.kind === "background" || settled.kind === "yield") {
				// activeRunId stays set on purpose: the finally below only clears the
				// timer and the abort listener, and the live step must survive both.
				completion.catch(() => {});
				backgrounded = true;
				throw new DispatchBackgroundedError(
					newGateGroupId("batch"),
					[{ runId: handle.runId, assignmentId: handle.runId, agentId: request.agentId }],
					[...runs],
					requests.slice(index + 1).map((later) => later.agentId),
					null,
					settled.kind === "yield" ? settled.views : [],
				);
			}
			activeRunId = null;
			runs.push(completeRun(deps, settled.value.receipt, settled.value.summary));
		}
		return runs;
	} finally {
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		if (collective !== null && !backgrounded)
			await closeCollective(collective.ledger, collective.collective, signal?.aborted === true);
	}
}

/**
 * Chain worker outputs: each step runs to completion, then its final assistant
 * text is threaded to the next step as `pipelineInput` (data, not instruction
 * text). Step 1 receives none. A failed step halts the chain and the thrown
 * error names the step and how many later steps were skipped, mirroring
 * runSequential's "stopped after N/M" phrasing. Whole-sequence timeout and
 * abort handling match runSequential.
 */
export async function runPipeline(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): Promise<CompletedRun[]> {
	const collective = await openSerializedLedger(requests, "dispatch pipeline", true);
	requests = seatSerialized(collective, requests);
	const runs: CompletedRun[] = [];
	let expired = false;
	let activeRunId: string | null = null;
	// The operator signal is a cancel; the timer is a timeout. Both stop the
	// chain, but the timeout carries a cause so the receipt names it.
	const abortActive = (bySignal: boolean): void => {
		expired = true;
		if (activeRunId !== null) {
			deps.dispatch.abort(
				activeRunId,
				bySignal ? PARENT_CANCEL : { cause: "timeout", detail: `timed out after ${timeoutMs}ms` },
			);
		}
	};
	const onSignalAbort = (): void => abortActive(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abortActive(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		let previous: { runId: string; text: string } | null = null;
		for (const [index, base] of requests.entries()) {
			if (expired || signal?.aborted) {
				throw new Error(
					`pipeline dispatch stopped after ${runs.length}/${requests.length} task(s): ${signal?.aborted ? "aborted" : `timed out after ${timeoutMs}ms`}`,
				);
			}
			// Thread the previous step's output as data; the task string the
			// orchestrator authored is sent verbatim. Step 1 (previous === null)
			// carries no pipeline input.
			const request: DispatchRequest =
				previous === null
					? base
					: { ...base, pipelineInput: { fromRunId: previous.runId, position: index + 1, text: previous.text } };
			const handle = await deps.dispatch.dispatch(request);
			activeRunId = handle.runId;
			const registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
			const { receipt, summary } = await registered.completion;
			activeRunId = null;
			runs.push(completeRun(deps, receipt, summary));
			// Execution can succeed while a conforming report records a failed
			// check. Keep that receipt truthful, but do not feed failed quality
			// into a dependent step. Review/compete use failure to drive their
			// own repair loops, so this condition belongs only to the pipeline.
			const failedQuality = receipt.quality.resultContract?.quality === "fail";
			if (isPipelineStepFailure(receipt) || failedQuality) {
				const skipped = requests.length - (index + 1);
				const reason = isPipelineStepFailure(receipt) ? pipelineFailureReason(receipt) : "result quality=fail";
				if (collective !== null) {
					try {
						skipTasks(collective.ledger, collective.collective, collective.tasks.slice(index + 1), "upstream-failed");
					} catch (error) {
						reportDispatchDiagnostic("record the pipeline's skipped steps", error);
					}
				}
				throw new PipelineHaltError(
					`pipeline dispatch halted at step ${index + 1}/${requests.length} (run ${receipt.runId}, ${reason}); skipped ${skipped} later step(s)`,
					[...runs],
				);
			}
			previous = {
				runId: receipt.runId,
				text: receipt.output?.state === "final" ? receipt.output.text : "",
			};
		}
		return runs;
	} finally {
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		if (collective !== null) await closeCollective(collective.ledger, collective.collective, signal?.aborted === true);
	}
}

interface BatchOutcome {
	runs: CompletedRun[];
	/** Rendered board of the batch's shared ledger, null when nothing was posted. */
	board: string | null;
}

/** One peer task per request: its agent names it, its task text is the brief. */
function peerTasks(requests: ReadonlyArray<DispatchRequest>) {
	return requests.map((request) => ({ title: request.agentId, brief: request.task }));
}

/** Each request carries its own task on the collective; its attempts take seats on admission. */
function seatRequests(collective: PeerCollective, requests: ReadonlyArray<DispatchRequest>): DispatchRequest[] {
	return requests.map((request, index) => ({
		...request,
		ledger: { id: collective.ledger, collective: collective.collective, task: collective.tasks[index] as string },
	}));
}

/** Ledger seam: opens the peers collective a parallel fan-out shares. */
function openBatchLedger(requests: ReadonlyArray<DispatchRequest>): Promise<PeerCollective> {
	return openPeerCollective({
		ledger: newGateGroupId("ledger"),
		origin: "dispatch parallel batch",
		tasks: peerTasks(requests),
	});
}

/** Ledger seam: opens the peers collective a writer-limited batch's readers and one-at-a-time writers share. */
function openWriterLimitedLedger(requests: ReadonlyArray<DispatchRequest>): Promise<PeerCollective> {
	return openPeerCollective({
		ledger: newGateGroupId("ledger"),
		origin: "dispatch writer-limited batch",
		tasks: peerTasks(requests),
		writers: 1,
	});
}

export async function runBatch(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
	background: BackgroundSwitch,
): Promise<BatchOutcome> {
	// This arm is the concurrent parallel fan-out, so its peers can see each
	// other. The ledger opens before admission and every request carries it, so
	// no worker spawns into a dispatch whose board it cannot reach.
	const collective = await openBatchLedger(requests);
	const ledgerId = collective.ledger;
	const ledgered = seatRequests(collective, requests);
	const handle = await deps.dispatch.dispatchBatch(ledgered);
	const registered = deps.runEvents.registerBatch(
		handle,
		ledgered.map((request) => request.agentId),
		fallbackProgressBus(deps),
	);
	// The operator signal is a cancel; the timer is a timeout. The timeout
	// carries a cause so each killed run's receipt names it.
	const abort = (bySignal: boolean): void => {
		const reason = bySignal ? PARENT_CANCEL : ({ cause: "timeout", detail: `timed out after ${timeoutMs}ms` } as const);
		for (const runId of handle.assignmentIds) deps.dispatch.abort(runId, reason);
	};
	const onSignalAbort = (): void => abort(true);
	const timer = timeoutMs !== undefined ? setTimeout(() => abort(false), timeoutMs) : null;
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	// The board closes when the batch settles in this call. A backgrounded
	// batch settles elsewhere: its runs are still live and still posting, so
	// the ledger rides on the converted record and closes at collect instead.
	let backgrounded = false;
	try {
		const completion = registered.completion.then((value) => ({ kind: "completed" as const, value }));
		const grantYield = watchGrantYield(deps.dispatch, () => handle.assignmentIds);
		const settled = await Promise.race([
			completion,
			background.requested.then(() => ({ kind: "background" as const })),
			grantYield.requested,
		]).finally(() => grantYield.dispose());
		if (settled.kind === "background" || settled.kind === "yield") {
			// The batch drain keeps metering; only this await unwinds. Every run in
			// a parallel batch is already live, so the whole batch converts.
			completion.catch(() => {});
			backgrounded = true;
			throw new DispatchBackgroundedError(
				handle.batchId,
				handle.assignmentIds.map((runId, index) => ({
					runId,
					assignmentId: runId,
					agentId: ledgered[index]?.agentId ?? "unknown",
				})),
				[],
				[],
				ledgerId,
				settled.kind === "yield" ? settled.views : [],
			);
		}
		const { summaries, receipts } = settled.value;
		await closeCollective(ledgerId, collective.collective);
		// Closing flushes the ledger before the final snapshot is rendered.
		const board = renderAgentLedgerSection(ledgerId, ledgerProjectionFor(deps, ledgerId));
		return {
			runs: receipts.map((receipt) =>
				completeRun(
					deps,
					receipt,
					summaries.get(receipt.runId) ?? {
						count: 0,
						types: [],
						lastAssistantText: "",
						terminalAttemptRunId: receipt.runId,
					},
				),
			),
			board,
		};
	} finally {
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		if (!backgrounded) await closeCollective(ledgerId, collective.collective, signal?.aborted === true);
	}
}

/** Admit one checkout writer at a time while every read-only peer remains concurrent. */
export async function runWriterLimitedBatch(
	deps: RegisteredDispatchToolDeps,
	requests: ReadonlyArray<DispatchRequest>,
	timeoutMs: number | undefined,
	signal: AbortSignal | undefined,
): Promise<BatchOutcome> {
	const specs = new Map(deps.getAgentSpecs().map((spec) => [spec.id, spec]));
	const readers = requests.filter((request) => specs.get(request.agentId)?.capabilityClass === "read-only");
	const writers = requests.filter((request) => specs.get(request.agentId)?.capabilityClass !== "read-only");
	const ordered = [...readers, ...writers];
	const collective = await openWriterLimitedLedger(ordered);
	const withSeats = seatRequests(collective, ordered);
	const seated = new Map(ordered.map((request, index) => [request, withSeats[index] ?? request]));
	const ledgerId = collective.ledger;
	const activeIds = new Set<string>();
	const completed = new Map<DispatchRequest, CompletedRun>();
	const start = async (request: DispatchRequest): Promise<CompletedRun> => {
		const ledgered = seated.get(request) ?? request;
		const handle = await deps.dispatch.dispatch(ledgered);
		activeIds.add(handle.runId);
		const registered = deps.runEvents.registerSingle(handle, request.agentId, fallbackProgressBus(deps));
		const value = await registered.completion;
		activeIds.delete(handle.runId);
		const run = completeRun(deps, value.receipt, value.summary);
		completed.set(request, run);
		return run;
	};
	const abort = (bySignal: boolean): void => {
		const reason = bySignal ? PARENT_CANCEL : ({ cause: "timeout", detail: `timed out after ${timeoutMs}ms` } as const);
		for (const runId of activeIds) deps.dispatch.abort(runId, reason);
	};
	const onSignalAbort = (): void => abort(true);
	const timer = timeoutMs === undefined ? null : setTimeout(() => abort(false), timeoutMs);
	signal?.addEventListener("abort", onSignalAbort, { once: true });
	try {
		const readerPromises = readers.map((request) => start(request));
		for (const writer of writers) await start(writer);
		await Promise.all(readerPromises);
		await closeCollective(ledgerId, collective.collective);
		return {
			runs: requests.flatMap((request) => {
				const run = completed.get(request);
				return run === undefined ? [] : [run];
			}),
			board: renderAgentLedgerSection(ledgerId, ledgerProjectionFor(deps, ledgerId)),
		};
	} finally {
		if (timer !== null) clearTimeout(timer);
		signal?.removeEventListener("abort", onSignalAbort);
		await closeCollective(ledgerId, collective.collective, signal?.aborted === true);
	}
}
