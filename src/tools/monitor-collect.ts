// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { join } from "node:path";
import type { RunTelemetryV1 } from "../core/telemetry/dto.js";
import { telemetryObjectsDirectory, telemetryRunDirectory } from "../core/telemetry/paths.js";
import { renderFactField, renderPricing } from "../core/telemetry/render.js";
import {
	isPartialWorkOutcomeCode,
	PARTIAL_WORK_LABEL,
	PARTIAL_WORK_SHORT_LABEL,
	runRecordEnded,
	runRecordWord,
} from "../core/views/run-lifecycle.js";
import { pancodeStateDir } from "../core/xdg.js";
import {
	type CollectiveView,
	foldLedger,
	type GraphProposalView,
	heldLedger,
	pendingGraphProposals,
	readLedgerSource,
} from "../domains/agentives/index.js";
import {
	agentLedgerFlows,
	type LedgerBoardRef,
	projectReceiptFindings,
	renderAgentLedgerSection,
	runOnBoard,
} from "../domains/dispatch/agent-ledger.js";
import type { AssignmentStatus } from "../domains/dispatch/assignment.js";
import type { DispatchContract } from "../domains/dispatch/contract.js";
import { ANSWER_BUDGET_BYTES, BATCH_RESULT_BYTES } from "../domains/dispatch/handback.js";
import type { DispatchOwnership } from "../domains/dispatch/ownership.js";
import { UNVERIFIABLE_RUN_VERIFICATION } from "../domains/dispatch/run-findings.js";
import type { RunEnvelope } from "../domains/dispatch/types.js";
import type { CanonicalTrustStatus } from "../domains/evidence/trust-status.js";
import { inspectRunTrustStatus, type RunIntegrity } from "../domains/evidence/trust-status.js";
import { mergeFlowRestrictions } from "../domains/safety/information-flow.js";
import { readRunRecord, readVerifiedRun } from "../domains/telemetry/index.js";
import type { BackgroundShell, BackgroundWork } from "./background-work.js";
import {
	backgroundShellLabel,
	backgroundShellLiveOutput,
	markCollectedShellResult,
	renderBackgroundShellResult,
} from "./background-work.js";
import {
	earlierFailedAttempts,
	fitBatchResult,
	flowRestrictionsOfRuns,
	recoveredAttemptLines,
} from "./dispatch-output.js";
import type { MonitorToolDeps } from "./monitor.js";
import type { OperatorMailChannel } from "./registry/contract.js";
import { OPERATOR_MAIL_YIELD_TEXT } from "./registry/contract.js";
import { FLOW_RESTRICTIONS_DETAIL } from "./registry/verdicts.js";
import type { ToolResult } from "./tool-spec.js";
import {
	compactAnswer,
	compactHelperResultLines,
	type FinishedRun,
	runAnswerBudgetBytes,
	runEvidenceLabels,
	runHelperResult,
	workerTextLabel,
	workerTextNonEvidenceNotices,
} from "./worker-evidence.js";

interface DurableRunEvidence {
	/** The run's settled facts and result object, present only when its seal verifies. */
	run: FinishedRun | null;
	integrity: RunIntegrity;
	trustStatus: CanonicalTrustStatus;
	/** Why the record cannot be read as evidence; null when it can. */
	integrityNote: string | null;
	integrityFailure: boolean;
	/** The result object's file in the run scope, which holds the full captured answer. */
	resultPath: string | null;
}

/**
 * Read one terminal run's durable evidence boundary exactly once, from its sealed run scope. Settled facts and worker
 * text become renderable only under a seal that verifies. Every other state returns unknown verification plus an
 * explicit note; unauthenticated prose is withheld (#434).
 */
export function durableRunEvidence(envelope: RunEnvelope | null): DurableRunEvidence {
	let record: RunTelemetryV1 | null = null;
	if (envelope !== null) {
		try {
			record = readRunRecord(pancodeStateDir(), envelope.id);
		} catch {
			// An unreadable run scope reads as a run with no record.
			record = null;
		}
	}
	const inspection = inspectRunTrustStatus(record, envelope?.endedAt === null);
	// Without its ledger row the run's scope was never looked for, so nothing is known of its telemetry.
	const integrity: RunIntegrity =
		envelope === null ? { state: "unsealed", reason: "run ledger envelope unavailable" } : inspection.integrity;
	const settled = record?.settled ?? null;
	if (record === null || settled === null || integrity.state !== "verified") {
		const reason = integrity.state === "verified" ? "the run has not settled" : integrity.reason;
		return {
			run: null,
			integrity,
			trustStatus: inspection.status,
			integrityNote: `run record unavailable as evidence: ${reason}; worker text is ${integrity.state === "failed" ? "withheld as untrusted" : "unavailable"} and validation is unknown.`,
			integrityFailure: integrity.state === "failed",
			resultPath: null,
		};
	}
	return {
		run: {
			runId: record.row.runId,
			digest: settled.digest,
			facts: settled,
			delivered: record.result?.state === "resolved" ? record.result.value : null,
			assessment: record.assessment,
		},
		integrity,
		trustStatus: inspection.status,
		integrityNote: null,
		integrityFailure: false,
		resultPath: join(
			telemetryObjectsDirectory(telemetryRunDirectory(pancodeStateDir(), record.row.runId)),
			`${settled.result.id}.json`,
		),
	};
}

interface CollectRow {
	/** Terminal attempt id when known, otherwise the root run id. */
	runId: string;
	assignmentId: string | null;
	attemptRunIds: ReadonlyArray<string>;
	assignmentStatus: AssignmentStatus | null;
	agentId: string;
	run: RunEnvelope | null;
}

/** How a row's run ended, or that its ledger row is gone; a declared partial with kept changes is not a crash. */
function rowState(row: CollectRow) {
	if (row.run === null) return "missing";
	return isPartialWorkOutcomeCode(row.run.outcomeCode) ? PARTIAL_WORK_SHORT_LABEL : runRecordWord(row.run);
}

interface CollectedRunRow extends CollectRow {
	evidence: DurableRunEvidence;
}

function collectRunLine(row: CollectedRunRow, dispatch: DispatchContract): string[] {
	// The answer budget sealed at dispatch, the number the sync result showed and the worker was told (M3).
	const answerBytes = row.evidence.run !== null ? runAnswerBudgetBytes(row.evidence.run) : ANSWER_BUDGET_BYTES;
	// The route warnings and notices the dispatch result prints, read back from the sealed record (FL-6).
	const facts = row.evidence.run?.facts;
	const notices = [
		...(facts?.routeWarnings ?? []).map((message) => `  route_warning ${row.runId}: ${message}`),
		...(facts?.notices ?? []).map((notice) => `  ${notice}`),
	];
	if (row.evidence.run !== null) {
		const helperLines = compactHelperResultLines(row.evidence.run, row.evidence.integrity, answerBytes);
		if (helperLines !== null) return [...helperLines, ...notices];
	}
	const run = row.run;
	const lines = run
		? [
				`- ${run.id} agent=${run.agentId} state=${isPartialWorkOutcomeCode(run.outcomeCode) ? `${PARTIAL_WORK_SHORT_LABEL} (${PARTIAL_WORK_LABEL})` : runRecordWord(run)} host=${run.host?.id ?? "local"} exit=${run.exitCode ?? "n/a"} tokens=${renderFactField(run.spend.totalTokens)} cost=${renderPricing(run.spend.pricing)}${run.outcomeDetail ? ` detail=${run.outcomeDetail}` : ""}`,
			]
		: [`- ${row.runId} agent=${row.agentId} state=missing (ledger row pruned; its run journal may still exist)`];
	if (row.assignmentId !== null) {
		lines.unshift(
			`- assignment=${row.assignmentId} status=${row.assignmentStatus ?? "unknown"} terminal=${row.runId}`,
			`  attempts=${row.attemptRunIds.join(",") || "none"}`,
		);
	}
	if (row.evidence.run !== null) {
		lines.push(
			...runEvidenceLabels(row.evidence.run, row.evidence.integrity, dispatch.agentTraits?.bind(dispatch)).map(
				(label) => `  ${label}`,
			),
		);
	} else {
		const reason = row.evidence.integrity.state === "verified" ? "no settled record" : row.evidence.integrity.reason;
		lines.push(
			row.evidence.integrityFailure
				? `  RUN SEAL FAILED for ${row.runId} (${reason}); its settled facts and worker text are untrusted.`
				: `  run_integrity=unavailable reason=${JSON.stringify(reason)}`,
		);
	}
	if (row.evidence.integrityNote) lines.push(`  ${row.evidence.integrityNote}`);
	lines.push(...notices);
	lines.push(`  ${workerTextLabel(row.evidence.trustStatus, row.evidence.run)}`);
	const output = row.evidence.run?.delivered?.output ?? null;
	if (output) {
		const capped = compactAnswer(output.text, row.runId, answerBytes);
		const qualifier = output.state === "partial" ? " (partial; the run did not complete this message)" : "";
		const truncatedNote = output.truncated ? ` (stored output truncated; full text was ${output.bytes} bytes)` : "";
		lines.push(`  agent output${qualifier}${truncatedNote}:`, ...capped.split("\n").map((line) => `  ${line}`));
		if (row.evidence.run) {
			lines.push(
				...workerTextNonEvidenceNotices(row.evidence.run, row.evidence.trustStatus, output.text).map(
					(notice) => `  ${notice}`,
				),
			);
		}
	} else if (row.evidence.run !== null) {
		lines.push("  (no assistant text captured)");
	}
	return lines;
}

function resolveCollectRow(deps: MonitorToolDeps, originalRunId: string, agentId: string): CollectRow {
	const original = deps.dispatch.getRun(originalRunId);
	// The durable assignment record is written asynchronously at admission, so a
	// collect issued in that window sees none yet and reads the attempt directly.
	// terminalRunId is null while the assignment is still running.
	const assignment = deps.dispatch.assignments?.getStored(originalRunId) ?? null;
	const runId = assignment?.terminalRunId ?? originalRunId;
	const run = deps.dispatch.getRun(runId) ?? original;
	return {
		runId,
		assignmentId: assignment?.assignmentId ?? null,
		attemptRunIds: assignment?.attempts ?? [originalRunId],
		assignmentStatus: assignment?.status ?? null,
		agentId: run?.agentId ?? agentId,
		run,
	};
}

const COLLECTIVE_BATCH_ID = /^([A-Za-z0-9][A-Za-z0-9._-]{0,127})\/(c[1-9][0-9]*)$/;

function collectiveRefForBatch(batchId: string, board: LedgerBoardRef | null): LedgerBoardRef | null {
	if (board !== null) return board;
	const match = COLLECTIVE_BATCH_ID.exec(batchId);
	if (match === null || match[1] === undefined || match[2] === undefined) return null;
	return { ledger: match[1], collective: match[2] };
}

function readCollectiveView(ref: LedgerBoardRef | null): CollectiveView | null {
	if (ref === null) return null;
	const live = heldLedger(ref.ledger)?.collective(ref.collective);
	if (live !== undefined) return live;
	try {
		const source = readLedgerSource(ref.ledger);
		if (source.entries.length === 0) return null;
		return foldLedger(source.entries).collectives.find((candidate) => candidate.id === ref.collective) ?? null;
	} catch {
		return null;
	}
}

function pendingProposalLines(collectiveId: string, proposals: ReadonlyArray<GraphProposalView>): string[] {
	if (proposals.length === 0) return [];
	return [
		`pending graph proposals in collective ${collectiveId} (decide before the collective can close):`,
		...proposals.map(
			(proposal) =>
				`- proposal ${proposal.id} from ${proposal.author}: ${proposal.tasks.map((task) => `${task.key}="${task.title}"`).join(", ")}`,
		),
		`Decide each with steer(action="admit_proposal"|"refuse_proposal", collective="${collectiveId}", proposal_id="<id>") or dispatch(collective="${collectiveId}", admit_proposal="<id>", ...).`,
	];
}

/** Shell ids live in memory only (#58), so a resumed conversation can name one that ended with the last PanCode. */
function unknownBackgroundShell(batchId: string): ToolResult {
	return {
		kind: "error",
		message: `monitor: no background command '${batchId}' here. If this conversation started it, it has ended: PanCode stops its background commands when it exits.`,
	};
}

/**
 * Wait for a background `bash` command (`sh-<n>`) up to `timeoutMs` and return its stored result (#58).
 * Collecting an already-collected shell returns the stored result again; a still-running shell after the wait
 * returns a pending snapshot (`complete: false`) without stopping the command.
 */
export async function collectBackgroundShell(
	backgroundWork: BackgroundWork | undefined,
	batchId: string,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	operatorMail?: OperatorMailChannel,
	waitSliceMs?: number,
): Promise<ToolResult> {
	if (backgroundWork === undefined) {
		return unknownBackgroundShell(batchId);
	}
	const startedAt = performance.now();
	let mailYielded = false;
	let waitSignal = signal;
	let unsubscribeMail: (() => void) | undefined;
	let forwardAbort: (() => void) | undefined;
	if (operatorMail !== undefined) {
		const waitController = new AbortController();
		waitSignal = waitController.signal;
		if (signal !== undefined) {
			if (signal.aborted) {
				waitController.abort();
			} else {
				forwardAbort = () => waitController.abort();
				signal.addEventListener("abort", forwardAbort, { once: true });
			}
		}
		const wakeForMail = (): void => {
			mailYielded = true;
			waitController.abort();
		};
		unsubscribeMail = operatorMail.subscribe(wakeForMail);
		if (operatorMail.hasPendingSteer()) wakeForMail();
	}
	let shell: BackgroundShell | null;
	try {
		shell = await backgroundWork.wait(batchId, timeoutMs, waitSignal);
	} finally {
		unsubscribeMail?.();
		if (signal !== undefined && forwardAbort !== undefined) {
			signal.removeEventListener("abort", forwardAbort);
		}
	}
	if (shell === null) {
		return unknownBackgroundShell(batchId);
	}
	const waitedMs = Math.round(performance.now() - startedAt);
	if (shell.state === "running") {
		if (signal?.aborted === true) {
			return { kind: "error", message: "monitor: collect aborted" };
		}
		if (mailYielded && operatorMail?.hasPendingSteer() === true) {
			return {
				kind: "ok",
				output: `${batchId} is still running (${backgroundShellLabel(shell.command)}).\n\n${OPERATOR_MAIL_YIELD_TEXT}`,
				details: {
					mode: "collect-shell",
					batchId,
					complete: false,
					timedOut: false,
					operatorMailPending: true,
					waitedMs,
				},
			};
		}
		if (waitSliceMs !== undefined) {
			const live = backgroundShellLiveOutput(shell);
			const totalElapsedMs = Math.max(waitedMs, Date.now() - shell.startedAt);
			const elapsedSeconds = `${Math.round(totalElapsedMs / 100) / 10}s`;
			const sliceSeconds = `${Math.round(waitSliceMs / 100) / 10}s`;
			const lines = [
				`${batchId} is still running (${backgroundShellLabel(shell.command)}) after ${elapsedSeconds} (${waitedMs}ms waited this slice).`,
				`Waiting yielded at the ${sliceSeconds} cache-TTL wait slice to keep the provider prompt cache warm; the command keeps running normally.`,
				`Continue waiting or collect its exit code and output with monitor(mode="collect", batch_id=${JSON.stringify(batchId)}).`,
			];
			if (live?.omittedByPolicy === true) {
				lines.push(`captured ${live.outputBytes} bytes; stdout/stderr omitted by metadata-only policy.`);
			} else if (live !== null && live.output.trim().length > 0) {
				lines.push(`tail of output:\n${live.output.trimEnd()}`);
			}
			return {
				kind: "ok",
				output: lines.join("\n"),
				details: {
					mode: "collect-shell",
					batchId,
					complete: false,
					timedOut: true,
					waitedMs,
					elapsedMs: totalElapsedMs,
					state: "running",
					waitSliced: true,
					waitSliceMs,
					...(live !== null ? { outputBytes: live.outputBytes } : {}),
				},
			};
		}
		return {
			kind: "ok",
			output: `${batchId} is still running (${backgroundShellLabel(shell.command)}); collect again later.`,
			details: {
				mode: "collect-shell",
				batchId,
				complete: false,
				timedOut: true,
				waitedMs,
			},
		};
	}
	const result = backgroundWork.collect(batchId);
	if (result === null) {
		return unknownBackgroundShell(batchId);
	}
	// Bind this completed shell return to its trusted in-process record so registry shaping applies
	// the shell projection policy rather than monitor's worker-batch cap (#66).
	return markCollectedShellResult(
		{
			kind: "ok",
			output: renderBackgroundShellResult(shell, result),
			details: {
				mode: "collect-shell",
				batchId,
				complete: true,
				shellCollected: true,
				timedOut: false,
				waitedMs,
				command: shell.command,
				...(shell.cwd !== undefined ? { cwd: shell.cwd } : {}),
				...(result.details?.exitCode !== undefined ? { exitCode: result.details.exitCode } : {}),
				...(result.details?.outcome !== undefined ? { outcome: result.details.outcome } : {}),
				...(result.kind === "error" ? { shellFailed: true } : {}),
				...(result.details?.checkExitCode !== undefined ? { checkExitCode: result.details.checkExitCode } : {}),
				...(result.details?.timedOut === true ? { shellTimedOut: true } : {}),
				...(result.details?.aborted === true ? { shellAborted: true } : {}),
			},
		},
		shell,
		result,
	);
}

/**
 * Batch barrier over a durable batch id or an explicit run-id list. Never
 * blocks: while any run is in flight it returns a pending snapshot; once all
 * are terminal it returns the full results and marks the batch collected so
 * completion nudges stop. A ledger row pruned from the bounded ring counts as
 * terminal (it can never complete) and is reported as missing.
 */
export async function collectRuns(
	deps: MonitorToolDeps,
	batchId: string,
	runIds: ReadonlyArray<string>,
	ownership: DispatchOwnership,
	preparing?: AbortSignal,
): Promise<ToolResult> {
	let rows: CollectRow[];
	let scope: string;
	let ledgerBoard: LedgerBoardRef | null = null;
	let collectiveRef: LedgerBoardRef | null = null;
	if (batchId.length > 0) {
		const detached = deps.dispatch.detached;
		if (!detached) return { kind: "error", message: "monitor: no detached batch records are available in this context" };
		const record = detached.get(batchId);
		if (!record) return { kind: "error", message: `monitor: unknown batch '${batchId}'` };
		// Collecting marks the batch collected, which silences the owner's
		// nudge. Only the session
		// that dispatched the batch, or a fork of it while the batch is still
		// uncollected, may do that.
		if (!ownership.collectsBatch(record)) {
			if (ownership.inherits(record)) {
				return {
					kind: "error",
					message: `monitor: batch '${batchId}' was already collected by another session in this session's fork lineage; its results went there`,
				};
			}
			return {
				kind: "error",
				message: `monitor: batch '${batchId}' belongs to another session; only the session that dispatched it can collect it`,
			};
		}
		ledgerBoard = record.board ?? null;
		collectiveRef = collectiveRefForBatch(record.id, ledgerBoard);
		rows = record.runs.map((entry) => resolveCollectRow(deps, entry.assignmentId, entry.agentId));
		const firstCollector =
			record.collectedBy !== undefined && record.collectedBy !== ownership.owner.sessionId
				? ` by session ${record.collectedBy}`
				: "";
		scope = `batch ${batchId}${record.collectedAt !== null ? ` (already collected${firstCollector})` : ""}`;
	} else {
		rows = runIds.map((runId) => resolveCollectRow(deps, runId, "unknown"));
		const foreign = rows.find((row) => row.run !== null && !ownership.readsRun(row.run));
		if (foreign !== undefined) {
			return {
				kind: "error",
				message: `monitor: run '${foreign.assignmentId ?? foreign.runId}' belongs to another session; collect only runs this session dispatched`,
			};
		}
		scope = `${rows.length} run(s)`;
	}
	const collectiveView = readCollectiveView(collectiveRef);
	const openProposals =
		collectiveView !== null && collectiveView.close === undefined ? pendingGraphProposals(collectiveView) : [];
	const liveCollective =
		collectiveRef === null
			? null
			: (deps.dispatch.collectives?.get(`${collectiveRef.ledger}:${collectiveRef.collective}`) ?? null);
	const pendingCollectiveTasks =
		collectiveView !== null && collectiveView.close === undefined && liveCollective !== null
			? collectiveView.tasks.filter(
					(task) =>
						task.state === "pending" || task.state === "ready" || task.state === "assigned" || task.state === "running",
				)
			: [];
	// A durably-running assignment is never collectable: a genuinely in-flight
	// one still has an active attempt or a queued retry, and an orphaned one is
	// reconciled to terminal at startup. Reporting it complete while its status
	// is still "running" would let a caller consume a non-final attempt.
	const pending = rows.filter((row) => {
		if (row.assignmentStatus === null) return row.run !== null && !runRecordEnded(row.run);
		return row.assignmentStatus === "running";
	});
	if (pending.length > 0 || openProposals.length > 0 || pendingCollectiveTasks.length > 0) {
		const reasons: string[] = [];
		if (pending.length > 0) reasons.push(`${pending.length} of ${rows.length} run(s) still in flight`);
		if (pendingCollectiveTasks.length > 0)
			reasons.push(`${pendingCollectiveTasks.length} collective task(s) still pending`);
		if (openProposals.length > 0) reasons.push(`${openProposals.length} graph proposal(s) awaiting decision`);
		const lines = [
			`collect pending: ${reasons.join(", ")} for ${scope}`,
			...rows.map((row) => {
				return `- ${row.assignmentId ?? row.runId} agent=${row.agentId} state=${row.assignmentStatus ?? rowState(row)}`;
			}),
			...(collectiveRef !== null && openProposals.length > 0
				? ["", ...pendingProposalLines(collectiveRef.collective, openProposals)]
				: []),
			"",
			openProposals.length > 0
				? "Collect again after deciding pending proposals and waiting for any added tasks to settle."
				: 'Collect again to keep waiting, or block on a single run with mode="wait".',
		];
		return {
			kind: "ok",
			output: lines.join("\n"),
			details: {
				mode: "collect",
				...(batchId.length > 0 ? { batchId } : {}),
				...(collectiveRef !== null ? { collective: collectiveRef.collective } : {}),
				complete: false,
				pendingCount: pending.length,
				runCount: rows.length,
				pendingRunIds: pending.map((row) => row.assignmentId ?? row.runId),
				...(pendingCollectiveTasks.length > 0 ? { pendingTaskIds: pendingCollectiveTasks.map((task) => task.id) } : {}),
				...(openProposals.length > 0
					? {
							pendingProposals: openProposals.map((proposal) => ({
								id: proposal.id,
								author: proposal.author,
								tasks: proposal.tasks,
							})),
						}
					: {}),
			},
		};
	}
	const failed = rows.filter(
		(row) =>
			row.run === null ||
			row.run.exitCode !== 0 ||
			(row.run.outcome !== undefined && row.run.outcome !== "succeeded" && row.run.outcome !== null),
	);
	const missing = rows.filter((row) => row.run === null);
	const partial = failed.filter((row) => isPartialWorkOutcomeCode(row.run?.outcomeCode));
	// Every run is terminal here, so the board is what the peers finished with,
	// and a closed board still renders, so a repeated collect answers the same
	// way as the first.
	const shared = ledgerBoard;
	const ledgerRuns = shared === null ? [] : deps.dispatch.listRuns().filter((run) => runOnBoard(run, shared));
	const settledRuns = new Map(ledgerRuns.map((run) => [run.id, readVerifiedRun(pancodeStateDir(), run.id)]));
	const readRun = (run: RunEnvelope) => settledRuns.get(run.id) ?? null;
	const board =
		ledgerBoard === null
			? null
			: // Each run's answer is printed with its run, so its findings are not repeated on the board.
				renderAgentLedgerSection(ledgerBoard, projectReceiptFindings(ledgerRuns, readRun));
	const collectedRows: CollectedRunRow[] = rows.map((row) => ({ ...row, evidence: durableRunEvidence(row.run) }));
	// A background batch shows the attempts a retry recovered from, as a foreground dispatch result does (FL-9).
	const failedAttempts = rows.flatMap((row) =>
		row.run === null
			? []
			: earlierFailedAttempts((id) => deps.dispatch.getRun(id), row.run.lineage).map((prior) => ({
					...prior,
					recoveredBy: row.runId,
				})),
	);
	const recoveredCount = new Set(failedAttempts.map((entry) => entry.recoveredBy)).size;
	const head = [
		`collect complete for ${scope}: total=${rows.length} failed=${failed.length - partial.length}${partial.length > 0 ? ` partial=${partial.length}` : ""}${missing.length > 0 ? ` missing=${missing.length}` : ""}${recoveredCount > 0 ? ` recovered=${recoveredCount}` : ""}`,
		// Every run is named up front: per-run detail below can be long, and the batch cap cuts runs to pointers.
		`runs: ${rows.map((row) => `${row.runId}=${rowState(row)}`).join(" ")}`,
		...rows.flatMap((row) =>
			recoveredAttemptLines(
				row.runId,
				failedAttempts.filter((entry) => entry.recoveredBy === row.runId),
			),
		),
	];
	// A big batch fits the cap the sync result fits, so each run it cuts still names where its answer is (M3).
	const blocks = collectedRows.map((row) => ({
		runId: row.runId,
		outcome: rowState(row),
		answered: (row.evidence.run?.delivered?.output?.text ?? "").length > 0,
		lines: collectRunLine(row, deps.dispatch),
	}));
	let output = fitBatchResult(head.join("\n"), blocks, BATCH_RESULT_BYTES, board);
	let collected = false;
	if (batchId.length > 0) {
		const sessionId = ownership.owner.sessionId;
		const marked = await deps.dispatch.detached?.markCollected(batchId, sessionId, preparing).catch((error: unknown) => {
			if (preparing) throw error;
			return null;
		});
		if (preparing) {
			if (marked?.pendingCollector !== sessionId && marked?.pendingCollector !== null)
				return { kind: "error", message: `monitor: batch '${batchId}' could not be reserved for this session` };
		} else {
			collected = marked?.collectedAt != null;
			if (!collected)
				output += "\n\nnote: the batch record could not be marked collected; it stays open for a later collect.";
		}
	}
	return {
		kind: "ok",
		output,
		details: {
			mode: "collect",
			...(() => {
				const carried = mergeFlowRestrictions(
					flowRestrictionsOfRuns(collectedRows.map((row) => row.evidence.run?.facts.flowRestrictions ?? null)),
					...(ledgerBoard === null ? [] : agentLedgerFlows(ledgerBoard)),
				);
				return carried !== null ? { [FLOW_RESTRICTIONS_DETAIL]: carried } : {};
			})(),
			...(batchId.length > 0 ? { batchId, collected } : {}),
			...(board !== null ? { agentLedgerBoard: board } : {}),
			complete: true,
			runCount: rows.length,
			failedCount: failed.length - partial.length,
			partialCount: partial.length,
			...(recoveredCount > 0 ? { recoveredCount, failedAttempts } : {}),
			runs: collectedRows.map((row) => {
				const evidenceRun = row.evidence.run;
				const output = evidenceRun?.delivered?.output ?? null;
				const helperResult = evidenceRun === null ? null : runHelperResult(evidenceRun, row.evidence.integrity);
				return {
					...(helperResult !== null ? { helperResult } : {}),
					runId: row.runId,
					...(row.assignmentId !== null
						? {
								assignmentId: row.assignmentId,
								assignmentStatus: row.assignmentStatus,
								attemptRunIds: [...row.attemptRunIds],
								terminalRunId: row.runId,
							}
						: {}),
					agentId: row.agentId,
					state: rowState(row),
					exitCode: row.run?.exitCode ?? null,
					runIntegrity: row.evidence.integrity,
					trustStatus: row.evidence.trustStatus,
					evidenceVerification: evidenceRun?.facts.verification ?? UNVERIFIABLE_RUN_VERIFICATION,
					hostVerification: evidenceRun?.facts.hostVerification ?? null,
					context: evidenceRun?.facts.context ?? null,
					...(output ? { output: { state: output.state, bytes: output.bytes, truncated: output.truncated } } : {}),
				};
			}),
		},
	};
}
