// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What one logical task came to, joined from the records its attempts already hold (#105): every retry of the task is
 * an attempt of it, so a failed attempt and the one that landed are one outcome.
 *
 * Delivery, completion, validation and review stay separate facts, and no field combines them. A fact no record states
 * is `unknown`: a run settled before the fact was recorded, a ledger that let the attempt go, a seal that does not
 * verify, or a branch merged by hand. The projection is content-free: identities, digests, counts and closed
 * vocabulary, never a prompt, an answer, a command or a path.
 */

import type { RunTelemetryV1 } from "../../core/telemetry/dto.js";
import type { LandingReceipt, RunHash, RunResultObject } from "../../core/telemetry/run-schemas.js";
import type { RunHashSubject } from "../../core/telemetry/run-vocabulary.js";
import { inspectRunEvidence, type RunEvidence } from "../evidence/index.js";
import { loadSessionTelemetrySource, readRunRecord } from "../telemetry/index.js";
import { readRunLanding } from "./run-directory-records.js";
import { attemptChain } from "./run-result-facts.js";
import { readLedgerSnapshot } from "./state.js";
import type { RunEnvelope } from "./types.js";

type Unknown = "unknown";

interface TaskAttempt {
	runId: string;
	/** Who did the attempt (#104), as recorded when it was dispatched; the definition may have changed since. */
	agent: {
		/** The recipe's name, which a later definition may reuse. */
		definitionId: string;
		/** Digest of the definition the agent started from. */
		revision: string;
		/** The one agent, opaque: two attempts share it only when the second resumed the first one's session. */
		instanceId: string;
		sessionId: string;
		/** 0 for the first attempt. */
		attempt: number | Unknown;
	};
	outcome: string;
	/** The digest of the run.settled the attempt's seal covers: the reference to what it delivered. */
	record: string;
	integrity: RunEvidence["integrity"]["state"];
	/** Digests of the context the attempt was sent, to compare two choices without their text. */
	context: { provenance: string; digests: Pick<RunHash, "field" | "subject" | "hash">[] } | Unknown;
	use:
		| (Pick<RunTelemetryV1["row"], "apiCalls" | "tokens" | "usd"> & {
				contextTokens: NonNullable<RunTelemetryV1["activity"]["contextTokens"]> | Unknown;
		  })
		| Unknown;
	/** Compactions committed while the attempt ran; no event says that a run needed none. */
	compactions: number | Unknown;
}

interface TaskCheck {
	runId: string;
	/** `host` checks are declared ones PanCode ran on the finished work; `worker` checks are those the run ran itself. */
	by: "host" | "worker";
	check: string;
	result: "passed" | "failed" | "not-run";
	/** The commit checked out and the Git tree of its files as the check found them, ignored ones left out. */
	tested: { commit: string; tree: string };
	/** Whether that tree is the one the landing left. Only `true` lets the check speak for what landed. */
	landedTree: boolean | Unknown;
}

interface TaskLanding {
	/**
	 * `landed` changed the destination and `unchanged` merged without changing it. `none` is a task whose record shows no
	 * change to land, such as an advisory reply. Work kept on a branch or written into the checkout is `unknown`, since a
	 * landing made outside PanCode is not observed, and so is work a landing found already there: it was merged by hand,
	 * or by a landing that ended before it was recorded.
	 */
	state: "landed" | "unchanged" | "none" | Unknown;
	/** `sealed` with the run's result, or `recorded` in its run directory when it landed after the seal. */
	evidence: "sealed" | "recorded" | Unknown;
	receipt: LandingReceipt | null;
	/** What the checks that tested exactly the landed tree said; `none` when no check tested it. */
	checked: "passed" | "failed" | "none" | Unknown;
}

export interface TaskOutcome {
	version: 1;
	/** The first attempt known; it names the task's worktree and branch. */
	taskId: string;
	/** `unknown` when the run ledger no longer holds the task's first attempt, so there may have been others. */
	attemptCoverage: "complete" | Unknown;
	attempts: TaskAttempt[];
	/** The four facts below are the last attempt's, which answers for the task. */
	delivery: "final" | "partial" | "none" | Unknown;
	completion: string;
	validation: string;
	review: string;
	checks: TaskCheck[];
	landing: TaskLanding;
}

const CONTEXT_SUBJECTS: ReadonlySet<RunHashSubject> = new Set([
	"worker-prompt",
	"compiled-system-prompt",
	"dynamic-messages",
	"briefing",
	"worker-context-snapshot",
	"worker-context-seed",
	"project-context",
]);

type SettledRun = NonNullable<RunTelemetryV1["settled"]>;

/**
 * One attempt's facts. `row` is its ledger row, null once the ring let it go. `settled` and `result` are null unless its seal verifies, so nothing unauthenticated is read. */
interface AttemptRead {
	runId: string;
	row: RunEnvelope | null;
	evidence: RunEvidence;
	record: RunTelemetryV1 | null;
	settled: SettledRun | null;
	result: RunResultObject | null;
}

async function readAttempt(stateDir: string, runId: string, row: RunEnvelope | null): Promise<AttemptRead> {
	const evidence = await inspectRunEvidence(stateDir, runId);
	const record = evidence.integrity.state === "verified" ? readRunRecord(stateDir, runId) : null;
	return {
		runId,
		row,
		evidence,
		record,
		settled: record?.settled ?? null,
		result: record?.result?.state === "resolved" ? record.result.value : null,
	};
}

/** An axis with nothing recorded behind it reads `unknown` here; the run's own evidence says why it is absent. */
const axis = ({ state }: { state: string }): string => (state === "absent" ? "unknown" : state);

/** A session journals its compactions, and only a main-agent run drives one: a worker's session is its parent's. */
function compactionsOf(stateDir: string, { record, settled }: AttemptRead): number | Unknown {
	const sessionId = record?.row.sessionId ?? null;
	if (settled?.agentId !== "main-agent" || sessionId === null) return "unknown";
	const [from, to] = [Date.parse(settled.startedAt), Date.parse(settled.endedAt)];
	const outcomes = (loadSessionTelemetrySource(stateDir, sessionId)?.journal.records ?? []).flatMap((entry) =>
		entry.k === "compaction.settled" && Date.parse(entry.t) >= from && Date.parse(entry.t) <= to
			? [entry.data.outcome]
			: [],
	);
	return outcomes.length === 0 ? "unknown" : outcomes.filter((outcome) => outcome === "committed").length;
}

function attemptOf(stateDir: string, attempt: AttemptRead): TaskAttempt {
	const { runId, row, evidence, record, settled } = attempt;
	// The dispatch wrote both, and the seal outlives the row; until it settles, a run has only the row.
	const dispatched = settled ?? row;
	return {
		runId,
		agent: {
			definitionId: dispatched?.agentId ?? "unknown",
			revision: dispatched?.agent?.revisionHash ?? "unknown",
			instanceId: dispatched?.agent?.instanceId ?? "unknown",
			sessionId: record?.row.sessionId ?? row?.sessionId ?? "unknown",
			attempt: settled?.attempt ?? row?.lineage?.attempt ?? "unknown",
		},
		outcome: settled?.outcome ?? "unknown",
		record: settled?.digest ?? "unknown",
		integrity: evidence.integrity.state,
		context:
			settled === null
				? "unknown"
				: {
						provenance: axis(evidence.trust.contextProvenance),
						digests: settled.hashes
							.filter((entry) => CONTEXT_SUBJECTS.has(entry.subject))
							.map(({ field, subject, hash }) => ({ field, subject, hash })),
					},
		use:
			record === null || settled === null
				? "unknown"
				: {
						apiCalls: record.row.apiCalls,
						tokens: record.row.tokens,
						usd: record.row.usd,
						contextTokens: record.activity.contextTokens ?? "unknown",
					},
		compactions: compactionsOf(stateDir, attempt),
	};
}

function checksOf({ runId, settled, result }: AttemptRead, landed: LandingReceipt | null): TaskCheck[] {
	const host = (result?.hostVerification?.checks ?? []).map((check): TaskCheck => {
		const tree = check.tree?.content;
		return {
			runId,
			by: "host",
			// A lint script's follow-up is named `<declared id>: <command line>`, and a command never leaves the record.
			check: check.check.replace(/: .*$/su, ""),
			result: check.notRun !== undefined ? "not-run" : check.exitCode === 0 ? "passed" : "failed",
			tested: { commit: check.tree?.head ?? "unknown", tree: tree ?? "unknown" },
			landedTree: landed === null || tree === undefined ? "unknown" : tree === landed.tree,
		};
	});
	// A worker's own check records no tree, and an observed command's source id is the command's text.
	const worker = (settled?.quality?.typedValidations ?? []).map(
		({ sourceId, passed }): TaskCheck => ({
			runId,
			by: "worker",
			check: sourceId === "tool:verify" ? "verify" : "command",
			result: passed ? "passed" : "failed",
			tested: { commit: "unknown", tree: "unknown" },
			landedTree: "unknown",
		}),
	);
	return [...host, ...worker];
}

/** Whether the attempt's sealed record shows that it changed no file. */
function changedNothing({ settled, result }: AttemptRead): boolean {
	if (settled === null) return false;
	const delta = result?.worktree?.changedPaths ?? result?.checkoutChanges?.changedPaths;
	if (delta !== undefined) return delta.length === 0;
	// An external peer that ran its own tools may have written without PanCode seeing it.
	if (settled.toolGovernance === "agent-managed") return false;
	return settled.envelope?.write.mode === "none" || settled.toolActivity?.mutatingSucceeded === false;
}

/** The task's one landing: the latest that changed its destination, since landing the same work again changes nothing. */
function landingOf(stateDir: string, attempts: AttemptRead[]): Pick<TaskLanding, "state" | "evidence" | "receipt"> {
	const sealed = attempts.flatMap(({ result }) => result?.worktree?.landing ?? []);
	const recorded = attempts.flatMap(({ runId }) => readRunLanding(stateDir, runId) ?? []);
	const all = [...sealed, ...recorded];
	const receipt = all.filter(({ changed }) => changed).at(-1) ?? all.at(-1);
	const idle = attempts.every(changedNothing);
	if (receipt === undefined || (receipt.before === receipt.after && !idle))
		return { state: idle ? "none" : "unknown", evidence: "unknown", receipt: null };
	return {
		state: receipt.changed ? "landed" : "unchanged",
		evidence: recorded.includes(receipt) ? "recorded" : "sealed",
		receipt,
	};
}

function landedChecks(attempts: AttemptRead[], checks: TaskCheck[], landed: LandingReceipt | null) {
	if (landed === null) return "unknown";
	const ran = checks.filter(({ result }) => result !== "not-run");
	const onLanded = ran.filter(({ landedTree }) => landedTree === true);
	if (onLanded.length > 0) return onLanded.some(({ result }) => result === "failed") ? "failed" : "passed";
	const unread = attempts.some(({ result }) => result === null);
	return unread || ran.some(({ landedTree }) => landedTree === "unknown") ? "unknown" : "none";
}

/** The outcome of the task `runId` is an attempt of. */
export async function readTaskOutcome(stateDir: string, runId: string): Promise<TaskOutcome> {
	const { runs } = readLedgerSnapshot(null, stateDir);
	const { ids, complete } = attemptChain(runs, runId);
	const rows = new Map(runs.map((run) => [run.id, run]));
	const attempts = await Promise.all(ids.map((id) => readAttempt(stateDir, id, rows.get(id) ?? null)));
	const last = attempts.at(-1) as AttemptRead;
	const landing = landingOf(stateDir, attempts);
	const checks = attempts.flatMap((attempt) => checksOf(attempt, landing.receipt));
	return {
		version: 1,
		taskId: ids[0] ?? runId,
		attemptCoverage: complete ? "complete" : "unknown",
		attempts: attempts.map((attempt) => attemptOf(stateDir, attempt)),
		delivery: last.result === null ? "unknown" : (last.result.output?.state ?? "none"),
		completion: last.settled?.outcome ?? "unknown",
		validation: axis(last.evidence.trust.validationGrounding),
		review: axis(last.evidence.trust.independentReview),
		checks,
		landing: { ...landing, checked: landedChecks(attempts, checks, landing.receipt) },
	};
}
