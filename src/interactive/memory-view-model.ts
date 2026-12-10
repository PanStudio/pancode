// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import type {
	MemoryDecision,
	MemoryPromptSelection,
	MemoryRecord,
	RecallUseEntry,
	TaskMemoryEntry,
	TaskMemoryOperatorStatus,
	TaskMemorySnapshot,
} from "../domains/memory/index.js";
import { lessonSubject, MEMORY_MAIN_PROMPT_SCOPES } from "../domains/memory/index.js";
import { lessonCommands } from "../domains/memory/lesson-evidence.js";
import { stampLocal } from "./format-time.js";

export type MemoryReviewState = "approved" | "pending";

export function memoryReviewState(record: MemoryRecord): MemoryReviewState {
	return record.approved ? "approved" : "pending";
}

export function memoryProposalSummary(record: MemoryRecord): string | null {
	if (record.approved || record.supersedes === undefined || record.supersedes.length === 0) return null;
	return `replaces ${record.supersedes.length} record${record.supersedes.length === 1 ? "" : "s"}`;
}

export function memoryRecordExpired(record: MemoryRecord, nowMs = Date.now()): boolean {
	if (record.expiresAt === undefined) return false;
	const parsed = Date.parse(record.expiresAt);
	return Number.isFinite(parsed) && parsed <= nowMs;
}

export function memoryBankEntries(snapshot: TaskMemorySnapshot): TaskMemoryEntry[] {
	return [...(snapshot.status === null ? [] : [snapshot.status]), ...snapshot.knowledge, ...snapshot.procedural];
}

/**
 * How a lesson reaches this session's main agent: its prompt, `memory_recall`
 * alone, or neither. The prompt draws from {@link MEMORY_MAIN_PROMPT_SCOPES};
 * every other eligible scope is reachable only by recall.
 */
export type MemoryReach = "prompt" | "recall" | "none";

export function memoryReach(record: MemoryRecord, eligible: boolean): MemoryReach {
	if (!eligible) return "none";
	return MEMORY_MAIN_PROMPT_SCOPES.includes(record.scope) ? "prompt" : "recall";
}

/**
 * The commands, paths and variables a lesson's own text names; no model reads it. A lesson bound to a quoted source
 * span concerns that file, and the code its backticks quote is not a command to run.
 */
function memorySubjectLines(text: string, claim?: MemoryRecord["claim"]): string[] {
	const subject = lessonSubject(text);
	const source = claim?.kind === "source" ? claim.path : undefined;
	const paths = subject.paths.filter((path) => path !== source);
	const lines = [
		...(source !== undefined ? [`Source ${source}`] : []),
		...subject.commands.map((quoted) => `${source !== undefined ? "Quote" : "Command"} \`${quoted}\``),
		...(paths.length ? [`Paths: ${paths.join(", ")}`] : []),
		...(subject.envVars.length ? [`Environment: ${subject.envVars.join(", ")}`] : []),
	];
	return lines.length ? lines : ["No command, path or environment variable named."];
}

function applicability(record: MemoryRecord): string {
	if (record.scope === "repo")
		return record.repository ? `Repository ${record.repository.key}` : "Repository not recorded";
	if (record.scope === "global") return "Every repository";
	if (record.scope === "runtime") return record.runtime ? `Runtime ${record.runtime.key}` : "Runtime not recorded";
	if (record.scope === "agent") return record.agent ? `Worker agent ${record.agent.key}` : "Worker agent not recorded";
	return `${record.scope} scope`;
}

/** Eligibility belongs to memory policy; inspection explains its result without adding another gate. */
function reachLine(
	record: MemoryRecord,
	eligible: boolean,
	selection: MemoryPromptSelection | null,
	memoryOn: boolean,
	refusal: string | null,
): string {
	if (memoryRecordExpired(record)) return "Expired; excluded from the prompt and recall.";
	if (record.regressions?.length) return "Contradicted; excluded from the prompt and recall.";
	if (!record.approved) {
		const proposal = memoryProposalSummary(record);
		return proposal !== null
			? `Distillation proposal (${proposal}); awaiting approval.`
			: "Awaiting approval; excluded from the prompt and recall.";
	}
	if (!record.evidenceRefs.length) return "No evidence recorded; excluded from the prompt and recall.";
	const reach = memoryReach(record, eligible);
	if (reach === "none")
		return record.scope === "agent"
			? "Delegated workers only; not this session's agent."
			: "Outside this session's repository or runtime.";
	// A selection built before memory went off still names this record, and it no longer describes the prompt.
	if (!memoryOn) return "Memory is off, so the prompt, reminders and memory_recall do not carry it.";
	if (reach === "recall") return `Through memory_recall only; the prompt does not carry ${record.scope} scope.`;
	const withheld = memoryDeliveryWithheld(record, selection, refusal);
	if (withheld !== null) return `Withheld from this session's prompt and reminders: ${withheld}.`;
	const item = selection?.items.find((candidate) => candidate.id === record.id);
	if (item === undefined) {
		if (selection?.withheld?.some((candidate) => candidate.id === record.id && candidate.reason === "not-relevant"))
			return "Prompt scope; left out of this session's prompt as not relevant to its work.";
		return selection === null
			? "Prompt scope; no prompt has been built with it yet."
			: "Prompt scope; not in the prompt built for this session's latest turn.";
	}
	return item.reason === "selected"
		? `In this session's prompt, rank ${item.rank}.`
		: `Eligible, but the prompt's ${item.reason === "token-budget" ? "token budget" : "item limit"} left it out.`;
}

/**
 * Why the delivery check withholds the lesson in this checkout, or null. The checkout's own check answers even when
 * the relevance gate left the lesson out first, so the prompt never reached its check; the prompt's refusal is the
 * fallback when no check is supplied.
 */
export function memoryDeliveryWithheld(
	record: MemoryRecord,
	selection: MemoryPromptSelection | null,
	refusal: string | null,
): string | null {
	if (refusal !== null) return refusal;
	return selection?.withheld?.some((item) => item.id === record.id && item.reason === "delivery-refused") === true
		? "it failed its delivery check; pancode memory list says why"
		: null;
}

/**
 * Whether use can be scored from tool evidence for this record. Plain facts, preferences, and rules that recommend no
 * command are unscored, so reporting "used in 0" reads as a failure when there is no signal (design 3.5a).
 */
function recordRecommendsCommand(record: MemoryRecord): boolean {
	if (record.claim?.kind === "command" || record.claim?.kind === "fix") return true;
	return lessonCommands(record.lesson, record.evidenceRefs).recommended.length > 0;
}

/**
 * Verdicts counted once per session: two from one session are one track-record entry. A delivery is a reminder the
 * host framed into a request; the turns that carried the lesson by the prompt, a reminder or memory_recall are the
 * recall ledger's, counted as each turn settles.
 */
function trackRecord(record: MemoryRecord, use: RecallUseEntry | undefined): string[] {
	const sessions = (kind: "held" | "contradicted") =>
		new Set((record.observations ?? []).filter((item) => item.kind === kind).map((item) => item.sessionId));
	const held = sessions("held");
	const source = record.provenance?.sourceSessionId;
	const heldElsewhere = [...held].filter((sessionId) => sessionId !== source).length;
	const delivered = record.deliveredCount ?? 0;
	const carried = use?.recalled ?? 0;
	const used = use?.used ?? 0;
	const carryLine =
		recordRecommendsCommand(record) || used > 0
			? `Carried into ${carried} turn${carried === 1 ? "" : "s"} by the prompt, a reminder or memory_recall; used in ${used}.`
			: `Carried ${carried} time${carried === 1 ? "" : "s"} by the prompt, a reminder or memory_recall.`;
	return [
		carryLine,
		`Delivered ${delivered} time${delivered === 1 ? "" : "s"} as a reminder; held in ${heldElsewhere} later sessions${
			source !== undefined && held.has(source) ? " and in the session it came from" : ""
		}; contradicted after delivery in ${sessions("contradicted").size} sessions.`,
		`Last verified ${record.lastVerifiedAt ?? "never"}; learned ${record.createdAt}.`,
		...(record.revisions !== undefined
			? [
					`Reworded ${record.revisions.length - 1} time${record.revisions.length === 2 ? "" : "s"}; verdicts count per wording.`,
				]
			: []),
	];
}

/** The claim a record stores, as an operator reads it; a record whose evidence claims nothing shows none. */
function claimLine(record: MemoryRecord): string[] {
	const claim = record.claim;
	if (claim === undefined) return [];
	const words = (argv: readonly string[]) => `\`${argv.join(" ")}\``;
	switch (claim.kind) {
		case "command":
			return [`Claim: command ${words(claim.command.argv)}`];
		case "fix":
			return [`Claim: ${words(claim.fixed.argv)} fixes a failed ${words(claim.failed.argv)}`];
		case "source":
			return [`Claim: a quoted span of ${claim.path}`];
	}
}

export function memoryLessonDetail(
	record: MemoryRecord,
	eligible: boolean,
	selection: MemoryPromptSelection | null = null,
	memoryOn = true,
	use: { readonly recall?: RecallUseEntry | undefined; readonly refusal?: string | null } = {},
): string[] {
	const observations = record.observations ?? [];
	// The repository condition repeats the applicability line above it.
	const when = record.appliesWhen.filter((condition) => !condition.startsWith("repository:"));
	const approval = record.approved
		? record.approval
			? `Approved by ${record.approval.by} at ${record.approval.at}.`
			: "Approved; reviewer and approval time were not recorded."
		: "Not approved.";
	const proposal = memoryProposalSummary(record);
	const distilledFrom = record.provenance?.distilledFrom ?? [];
	return [
		// The pane names the lesson first, so a key pressed on it is never blind.
		`# ${record.lesson.split("\n")[0]?.trim() || record.id}`,
		"## Concerns",
		...memorySubjectLines(record.lesson, record.claim),
		"",
		"## Lesson",
		record.lesson,
		"",
		"## Applies",
		applicability(record),
		reachLine(record, eligible, selection, memoryOn, use.refusal ?? null),
		...(proposal !== null && record.supersedes !== undefined
			? [
					`Proposal: ${proposal} (${record.supersedes.map((item) => item.id).join(", ")}). Press a to apply or x to reject.`,
				]
			: []),
		...(record.expiresAt !== undefined ? [`Expires: ${stampLocal(record.expiresAt)} (${record.expiresAt})`] : []),
		...when.map((condition) => `When: ${condition}`),
		...record.avoidWhen.map((condition) => `Not when: ${condition}`),
		...(record.regressions ?? []).map((regression) => `Contradiction: ${regression}`),
		"",
		"## Track record",
		...trackRecord(record, use.recall),
		"Delivery and recall do not prove that a lesson changed the result of a task.",
		"",
		"## Evidence",
		...claimLine(record),
		...(record.evidenceRefs.length ? record.evidenceRefs.map((ref) => `- ${ref}`) : ["No evidence reference recorded."]),
		...(record.provenance?.evidenceId ? [`Evidence artifact: ${record.provenance.evidenceId}`] : []),
		...(record.provenance?.distilledBy ? [`Distilled by: ${record.provenance.distilledBy}`] : []),
		...distilledFrom.map(
			(source) =>
				`- source ${source.id} (${source.sourceKind ?? "unknown"}, held ${source.held}, contradicted ${source.contradicted})`,
		),
		approval,
		...observations
			.slice(-6)
			.reverse()
			.map((item) => `- ${item.kind} at ${item.at}; session ${item.sessionId}`),
		"",
		`Record ID: ${record.id}`,
	];
}

export const FORGOTTEN_DECISION_OPS: ReadonlySet<MemoryDecision["op"]> = new Set([
	"drop",
	"expire",
	"merge",
	"distill",
	"reject",
	"evict",
]);

export function undoneDecisionIds(decisions: ReadonlyArray<MemoryDecision>): Set<string> {
	return new Set(decisions.flatMap((decision) => (decision.op === "undo" && decision.undoes ? [decision.undoes] : [])));
}

export function isDecisionRestorable(decision: MemoryDecision, undone: ReadonlySet<string>): boolean {
	return (
		FORGOTTEN_DECISION_OPS.has(decision.op) &&
		decision.purged !== true &&
		!undone.has(decision.id) &&
		decision.items.some((item) => item.before !== undefined)
	);
}

export function latestRestorableDecisionId(decisions: ReadonlyArray<MemoryDecision>): string | null {
	const undone = undoneDecisionIds(decisions);
	for (let index = decisions.length - 1; index >= 0; index -= 1) {
		const decision = decisions[index];
		if (decision !== undefined && isDecisionRestorable(decision, undone)) return decision.id;
	}
	return null;
}

export function memoryDecisionDetail(decision: MemoryDecision, undone: boolean): string[] {
	const state = decision.purged
		? "Purged; record content was erased and cannot be restored."
		: undone
			? "Already restored by a later undo decision."
			: decision.items.some((item) => item.before !== undefined)
				? "Restorable within the 30-day undo window. Press r to restore."
				: "Tombstone only; retained record image has expired.";
	return [
		`# ${decision.op} (${decision.id})`,
		`**When:** ${stampLocal(decision.at)} (${decision.at})`,
		`**By:** ${decision.by.actor} via ${decision.by.surface}${decision.by.sessionId ? ` (session ${decision.by.sessionId})` : ""}`,
		`**State:** ${state}`,
		...(decision.reason.length > 0 ? [`**Reason:** ${decision.reason}`] : []),
		...(decision.into !== undefined ? [`**Replaced by:** ${decision.into}`] : []),
		...(decision.undoes !== undefined ? [`**Undoes:** ${decision.undoes}`] : []),
		"",
		"## Affected records",
		...(decision.items.length === 0
			? ["None."]
			: decision.items.flatMap((item) => [
					`- ${item.id} (${item.key})`,
					...(item.before !== undefined ? [`  ${item.before.scope}: ${item.before.lesson}`] : []),
				])),
		"",
		`Decision ID: ${decision.id}`,
	];
}

export function memoryTaskDetail(entry: TaskMemoryEntry): string[] {
	const subject = [
		...(entry.evidenceCommand ? [`Command \`${entry.evidenceCommand}\``] : []),
		...(entry.evidenceSource ? [`Path ${entry.evidenceSource.path}`] : []),
	];
	return [
		"## Concerns",
		...(subject.length ? subject : memorySubjectLines(entry.content)),
		"",
		"## Current task state",
		entry.content,
		"",
		"## Lifetime and visibility",
		entry.kind === "status"
			? "Private session status. It is excluded from memory_recall and cannot be promoted."
			: "This entry belongs to the current session. Approval as a reusable lesson is shown separately in Lessons.",
		entry.kind === "procedural"
			? "Recorded attempt and outcome."
			: entry.kind === "knowledge"
				? "Recorded task knowledge."
				: "",
		...(entry.evidenceSource ? ["", "## Source evidence", entry.evidenceSource.path, entry.evidenceSource.quote] : []),
		"",
		"## History",
		`Created: ${stampLocal(entry.createdAt)}`,
		`Last touched: ${stampLocal(entry.lastTouchedAt)}`,
		`Recorded reminder contributions: ${entry.injectionCount}. This does not prove causal use.`,
		"",
		`Entry ID: ${entry.id}`,
	].filter((line, index, lines) => line !== "" || lines[index - 1] !== "");
}

/** Every displayed field participates, including changed text, applicability, feedback and decisions. */
export function memoryViewSignature(
	status: TaskMemoryOperatorStatus,
	records: readonly MemoryRecord[],
	eligibility: unknown,
	decisions: readonly MemoryDecision[] = [],
): string {
	return JSON.stringify([status, records, eligibility, decisions]);
}
