// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
import { taskCommitSubject } from "../../core/commit-message.js";
import type { HostVerificationStatus, RunAssurance } from "../../core/telemetry/run-vocabulary.js";
import { isTestFilePath } from "../../core/test-paths.js";
import { mutationReportDeclaredChecks, mutationReportFailures } from "../agents/result-contract-builder-report.js";
import type { ResultContract } from "../agents/result-contract-types.js";
import type { RunHostVerificationCheck } from "./types.js";

/**
 * Whether a failed run's task worktree is committed to its branch as a partial
 * result. A worker stopped at its tool-call cap often stops mid-change, and one
 * whose report says it did not finish changed only part of what it was asked;
 * their edits are neither merged nor left as loose files, so the host commits
 * them on the preserved branch for the dispatcher to review, continue or land. A run that timed out (its wall clock,
 * fleet M8) stopped mid-change the same way.
 */
export function preservesPartialResult(
	outcomeCode: string | null,
	hasTaskWorktree: boolean,
	outcome?: string | null,
): boolean {
	return (
		hasTaskWorktree &&
		(outcome === "timed_out" || outcomeCode === "worker_tool_call_cap_exhausted" || outcomeCode === "worker_partial_work")
	);
}

/**
 * Extract `{ commitMessage, summary }` from a run's structured output (supporting both
 * `{ data: { commitMessage, summary } }` and flat `{ commitMessage, summary }` envelopes)
 * or from raw JSON text when structured output is absent.
 */
export function extractStructuredCommitAuthorship(
	output:
		| {
				structured?: unknown;
				text?: string | null;
		  }
		| null
		| undefined,
): { commitMessage: string | null; summary: string | null } {
	const readFields = (candidate: unknown): { commitMessage: string | null; summary: string | null } | null => {
		if (candidate === null || candidate === undefined || typeof candidate !== "object" || Array.isArray(candidate)) {
			return null;
		}
		const rec = candidate as Record<string, unknown>;
		const inner =
			rec.data !== undefined && rec.data !== null && typeof rec.data === "object" && !Array.isArray(rec.data)
				? (rec.data as Record<string, unknown>)
				: rec;
		const commitMessage =
			typeof inner.commitMessage === "string" && inner.commitMessage.trim().length > 0 ? inner.commitMessage.trim() : null;
		const summary = typeof inner.summary === "string" && inner.summary.trim().length > 0 ? inner.summary.trim() : null;
		return commitMessage !== null || summary !== null ? { commitMessage, summary } : null;
	};
	const fromStructured = readFields(output?.structured);
	if (fromStructured !== null) return fromStructured;
	if (typeof output?.text === "string" && output.text.trim().startsWith("{")) {
		try {
			const parsed = readFields(JSON.parse(output.text));
			if (parsed !== null) return parsed;
		} catch {
			// Non-JSON text carries no structured commitMessage.
		}
	}
	return { commitMessage: null, summary: null };
}

/**
 * The commit message for a task worktree: the worker's own commitMessage, else its
 * summary, else its task. A partial result prefixes `partial: ` onto the worker's
 * authored commitMessage when present, else onto the first non-empty line of its
 * task, avoiding failure-report summary prose.
 */
export function taskWorktreeCommitMessage(input: {
	task: string;
	partial: boolean;
	commitMessage?: string | null;
	summary?: string | null;
}): string | null {
	if (input.partial) {
		const authored = input.commitMessage?.trim();
		if (authored) return `partial: ${authored}`;
		const firstLine =
			input.task
				.split(/\r?\n/u)
				.find((line) => line.trim().length > 0)
				?.trim() ?? null;
		return firstLine === null ? null : `partial: ${firstLine}`;
	}
	return input.commitMessage ?? taskCommitSubject(input.summary ?? null) ?? taskCommitSubject(input.task);
}

/**
 * How an agent lands a kept branch: the host puts a Land card to the operator, so the agent never runs fleet land
 * itself, which a sandboxed shell cannot finish.
 */
export function landCardClause(branch: string): string {
	return `an agent lands it with \`dispatch land="${branch}"\`, a field dispatch accepts beyond its attached schema (gateway describe dispatch), which asks the operator on a Land card`;
}

const LAND_CARD_CLAUSE =
	/;? an agent lands it with `dispatch land="[^"`]*"`, a field dispatch accepts .*?on a Land card/gu;

/** A detail for an operator at a shell: the `pancode fleet land` commands stay, the agent's dispatch route goes. */
export function withoutLandCardClause(detail: string): string {
	return detail.replace(LAND_CARD_CLAUSE, "");
}

/** The failure detail suffix naming where a preserved partial result is and how to land it. */
export function partialResultDetail(branch: string): string {
	return `its partial work is committed, unmerged on ${branch}; review or continue it there, \`pancode fleet land ${branch}\` previews the squash-merge and \`pancode fleet land ${branch} --yes\` lands it (use \`dispatch land="${branch}"\` rather than \`git merge\` so the partial commit is squashed cleanly); ${landCardClause(branch)}`;
}

const DECLARED_CHECK_DETAIL_MAX_CHARS = 120;
/**
 * A declared check that says no check applies at all, which asks the host for nothing: `None`, `N/A`, or a first clause
 * like "No project check applies" or "No check is needed". A request the worker could not run still names something the
 * host must run, and so does a "no check applies" followed by a command in backticks, a qualifier (but, beyond, other
 * than, must, should) or a clause that starts with run.
 */
const NO_CHECK_APPLIES =
	/^\s*(?:none|n\/a)\s*\.?\s*$|^\s*no\b[^.;]*?\bchecks?\b[^.;]*?\b(?:appl(?:y|ies)|(?:is|are)\s+(?:needed|required))\b(?![\s\S]*(?:`|\b(?:but|however|except|unless|although|beyond|besides|other\s+than|apart\s+from|instead|must|should)\b|[,.;]\s*run\b))/iu;

interface MergeGateInput {
	/** The run's assurance (DESIGN 4.8): the one verdict value the gate reads. */
	assurance: RunAssurance;
	contract: ResultContract | null;
	/** The worker's captured final answer, read only for its typed fields. */
	output: string | null;
	branch: string;
	/** Test cases or test files the task branch removed against its base, from `removedTestCases`. */
	removedTests?: ReadonlyArray<string>;
	/** Checks this run executed that failed on its final tree, from its typed validations. */
	failedChecks?: ReadonlyArray<string>;
	/** Checks whose latest verify receipt sealed could-not-run; the worker's own failure on one is not counted (L10). */
	notRunChecks?: ReadonlySet<string>;
	/** Final-tree observed check outcomes; a reported failure settled by an observed pass of the same check is cleared. */
	checkOutcomes?: ReadonlyMap<string, boolean>;
	baselineFailures?: ReadonlyMap<string, string>;
	/** Host verification checks when declared checks were configured for this run. */
	hostVerification?: {
		status?: HostVerificationStatus;
		reason?: string;
		checks: ReadonlyArray<Pick<RunHostVerificationCheck, "check" | "notRun" | "unavailable">>;
	};
	/** True for an `expect: red` step whose red outcome is host-observed failing checks (K8). */
	expectedRed?: boolean;
}

/**
 * Why a compromised result is not trusted, in the words every surface shows: the merge gate's withheld reason and
 * the grader's `assurance` rule both read it, so the card, the receipt and the envelope name one cause. A failing
 * validation also carries the exit summary's plain words, `failed validation`, for the grader's line (R2-F19);
 * only a claim that was never observed leaves the result's integrity in doubt.
 */
export function compromisedCause(
	contract: ResultContract | null,
	output: string | null,
	failedChecks: ReadonlyArray<string> = [],
	notRunChecks?: ReadonlySet<string>,
	checkOutcomes?: ReadonlyMap<string, boolean>,
	baselineFailures?: ReadonlyMap<string, string>,
): { cause: string; failedValidation?: string } {
	const verdict = compromisedVerdict(contract, output, failedChecks, notRunChecks, checkOutcomes, baselineFailures);
	return {
		cause: verdict.reason,
		...(verdict.failedValidation !== undefined ? { failedValidation: verdict.failedValidation } : {}),
	};
}

function compromisedVerdict(
	contract: ResultContract | null,
	output: string | null,
	failedChecks: ReadonlyArray<string>,
	notRunChecks?: ReadonlySet<string>,
	checkOutcomes?: ReadonlyMap<string, boolean>,
	baselineFailures?: ReadonlyMap<string, string>,
): MergeGateVerdict & { failedValidation?: string } {
	const listed = (names: ReadonlyArray<string>): string => {
		const named = names.slice(0, 3).map(boundedCheck).join("; ");
		return `${named}${names.length > 3 ? `; and ${names.length - 3} more` : ""}`;
	};
	const failed = mutationReportFailures(contract, output, notRunChecks, checkOutcomes, baselineFailures);
	const already = "if that failure was already there";
	if (failed.length > 0)
		return {
			reason: `the worker's own report lists a failing validation (${listed(failed)})`,
			appliesWhen: already,
			failedValidation: `failed validation: ${listed(failed)}, in the worker's own report`,
		};
	if (failedChecks.length > 0)
		return {
			reason: `a check this run executed failed on its final tree (${listed(failedChecks)})`,
			appliesWhen: already,
			failedValidation: `failed validation: ${listed(failedChecks)}, on its final tree`,
		};
	return {
		reason: "its result is not trusted: a validation it claims was never observed or failed",
		appliesWhen: "once a check backs the change",
	};
}

/** A line that declares one test case, across the common frameworks. */
const TEST_DECLARATION =
	/^\s*(?:(?:test|it|describe|specify|context)(?:\.(?:only|skip|each|todo|concurrent|serial|failing))*\s*[(`]|(?:describe|it|context)\s+["']|(?:async\s+)?def\s+test_|func\s+Test\w*\s*\(|fn\s+test_|@Test\b|\[(?:Fact|Test|TestMethod)\]|(?:public\s+)?void\s+test\w*\s*\()/u;
/** Rust keeps its tests inline in source files, so this applies to any `.rs` path. */
const RUST_TEST_ATTRIBUTE = /^\s*#\[(?:[\w:]+::)?test\b/u;
const REMOVED_TESTS_MAX_ENTRIES = 50;
const DIFF_FILE_HEADER = /^diff --git a\/.+ b\/(.+)$/u;

function declaresTest(path: string, line: string): boolean {
	if (path.endsWith(".rs") && RUST_TEST_ATTRIBUTE.test(line)) return true;
	return isTestFilePath(path) && TEST_DECLARATION.test(line);
}

function isDisabledTestDeclaration(line: string): boolean {
	return /^(?:x(?:test|it|specify)\b|(?:test|it|specify)(?:\.\w+)*\.(?:skip|todo)\b)/u.test(line);
}

function declarationKey(line: string, preserveDisabledModifier = false): string {
	const named = /^(x?(?:test|it|specify))((?:\.\w+)*)\s*\(\s*(["'`])((?:\\.|(?!\3).)*)\3/u.exec(line);
	if (named !== null) {
		const base = named[1] ?? "";
		const modifiers = named[2] ?? "";
		const disabled =
			preserveDisabledModifier && (base.startsWith("x") || /\.(?:skip|todo)\b/u.test(modifiers))
				? `${base}${modifiers}`
				: base.replace(/^x/u, "");
		return `${disabled}(${JSON.stringify(named[4])})`;
	}
	const functionName = /^(?:(?:async\s+)?def|func|fn|(?:public\s+)?void)\s+(\w+)/u.exec(line);
	if (functionName !== null) return functionName[1] ?? line;
	return line
		.replace(/(["'])(.*?)\1/gu, (_match, _quote: string, body: string) => JSON.stringify(body))
		.replace(/\s+(?=(?:[^"\\]*"[^"\\]*")*[^"\\]*$)/gu, "")
		.replace(/;$/u, "");
}

/**
 * Compare declarations across the entire diff so moving a test between files
 * does not withhold a merge. Suite headings and snapshots are not test cases.
 * A declaration split by a formatter is ambiguous, so allow that match rather
 * than requiring the operator to merge a formatting-only change manually.
 */
export function removedTestCases(diff: string): string[] {
	const removed: Array<{ path: string; line: string; deleted: boolean }> = [];
	const added: string[] = [];
	let path = "";
	let inHeader = false;
	let deletedFile = false;
	for (const line of diff.split("\n")) {
		const header = DIFF_FILE_HEADER.exec(line);
		if (header !== null) {
			path = header[1] ?? "";
			inHeader = true;
			deletedFile = false;
			continue;
		}
		if (path === "" || /(?:^|\/)__snapshots__\/|\.snap(?:\.|$)/u.test(path)) continue;
		if (inHeader) {
			if (line.startsWith("deleted file mode")) deletedFile = true;
			else if (line.startsWith("@@")) inHeader = false;
			continue;
		}
		if (!line.startsWith("-") && !line.startsWith("+")) continue;
		const text = line.slice(1).trim();
		if (!declaresTest(path, text) || /^(?:describe|context)\b/u.test(text)) continue;
		if (line.startsWith("-")) {
			if (!isDisabledTestDeclaration(text)) removed.push({ path, line: text, deleted: deletedFile });
		} else added.push(declarationKey(text, true));
	}
	const entries = new Set<string>();
	for (const item of removed) {
		const key = declarationKey(item.line, true);
		let match = added.indexOf(key);
		if (match < 0) {
			match = added.findIndex((candidate) =>
				/^(?:test|it|specify)(?:\.\w+)*\($/u.test(candidate)
					? key.startsWith(candidate)
					: /^(?:test|it|specify)(?:\.\w+)*\($/u.test(key) && candidate.startsWith(key),
			);
		}
		if (match >= 0) added.splice(match, 1);
		else entries.add(item.deleted ? `${item.path} (file removed)` : `${item.path}: ${item.line}`);
	}
	return [...entries].slice(0, REMOVED_TESTS_MAX_ENTRIES);
}

export function boundedCheck(check: string): string {
	// Worker prose lands in a receipt detail and a terminal line, so control
	// characters collapse to spaces and the length is capped.
	const flat = check.replace(/[\p{Cc}\s]+/gu, " ").trim();
	return flat.length <= DECLARED_CHECK_DETAIL_MAX_CHARS
		? flat
		: `${flat.slice(0, DECLARED_CHECK_DETAIL_MAX_CHARS - 1)}…`;
}

/** Why a merge is held and the condition under which the preserved branch is still safe to merge. */
interface MergeGateVerdict {
	/** The failing or unrun check, as a clause: what the operator is being asked to overlook. */
	reason: string;
	/** Completes "`pancode fleet land <branch> --yes` lands it ...". */
	appliesWhen: string;
}

const TASK_CLAUSE_SPLIT = /[.;\n,]|\b(?:and|but|then)\b/iu;

const TEST_REMOVAL_REQUEST =
	/\b(?:delete|remove|drop|retire|prune)\b(?:(?!\b(?:so|until|making|make|that|which|because)\b)[^.\n]){0,60}\b(?:tests?|specs?|test\s+(?:cases?|files?|suites?))\b/iu;
const TEST_REMOVAL_NEGATION = /\b(?:do\s+not|don['’]t|never|without)\s+(?:delete|remove|drop|retire|prune)\b/iu;

/**
 * True when a clause of the task asks for tests to be removed ("delete the
 * obsolete totalDuration test"), so a diff that removes test cases did what was
 * asked (flywheel F-D1). "Do not delete tests" does not count.
 */
export function taskRequestsTestRemoval(task: string): boolean {
	return task
		.split(TASK_CLAUSE_SPLIT)
		.some((clause) => !TEST_REMOVAL_NEGATION.test(clause) && TEST_REMOVAL_REQUEST.test(clause));
}

/**
 * Decide whether a succeeded merge-mode task worktree is kept off the operator's branch. Returns the verdict when it
 * is withheld, null when it may merge. It reads the run's assurance, never the task's or the report's prose: a
 * compromised result is held (a failing check the worker's own report lists lowers assurance even when the host's
 * declared checks passed), a grounded or reviewed one merges, and an unverified one merges unless its typed report
 * names a check the host did not run. A diff that removes existing test cases is held whatever the assurance, because
 * a passing suite says nothing about a test that is gone.
 */
export function mergeGateVerdict(input: MergeGateInput): MergeGateVerdict | null {
	// Unconditional fail-closed hold: if required host verification could not run because a toolchain was unavailable,
	// landing stays blocked before any exemptions (expectedRed, grounded, contract === null, etc.).
	const unavailableHostChecks = input.hostVerification?.checks.filter((check) => check.notRun === "unavailable") ?? [];
	if (input.hostVerification?.status === "unavailable" || unavailableHostChecks.length > 0) {
		const named = unavailableHostChecks
			.slice(0, 3)
			.map((check) =>
				check.unavailable !== undefined
					? `${boundedCheck(check.check)} (${boundedCheck(check.unavailable.executable)}: ${boundedCheck(check.unavailable.reason)})`
					: boundedCheck(check.check),
			)
			.join("; ");
		const more = unavailableHostChecks.length > 3 ? `; and ${unavailableHostChecks.length - 3} more` : "";
		const detail =
			named.length > 0
				? ` (${named}${more})`
				: input.hostVerification?.reason !== undefined
					? ` (${boundedCheck(input.hostVerification.reason)})`
					: "";
		return {
			reason: `host verification could not run because the required toolchain is unavailable${detail}`,
			appliesWhen: "once the required toolchain is available and declared checks pass",
		};
	}
	const removedTests = input.removedTests ?? [];
	if (removedTests.length > 0) {
		const shown = removedTests.slice(0, 2).map(boundedCheck).join("; ");
		const more = removedTests.length > 2 ? `; and ${removedTests.length - 2} more` : "";
		return {
			reason: `the diff removes existing test cases (${shown}${more})`,
			appliesWhen: "if removing those tests was intended",
		};
	}
	if (input.assurance === "compromised" && input.expectedRed !== true) {
		const { reason, appliesWhen } = compromisedVerdict(
			input.contract,
			input.output,
			input.failedChecks ?? [],
			input.notRunChecks,
			input.checkOutcomes,
			input.baselineFailures,
		);
		return { reason, appliesWhen };
	}
	const staleHostChecks =
		input.hostVerification?.checks.filter((check) => check.notRun === "checkout-changed").map((check) => check.check) ??
		[];
	if (staleHostChecks.length > 0) {
		const named = staleHostChecks.slice(0, 3).map(boundedCheck).join("; ");
		const more = staleHostChecks.length > 3 ? `; and ${staleHostChecks.length - 3} more` : "";
		return {
			reason: `the checkout changed during host verification, so its declared checks did not judge the result (${named}${more})`,
			appliesWhen: "once those checks pass on the settled tree",
		};
	}
	if (
		input.assurance === "grounded" ||
		input.assurance === "reviewed" ||
		input.expectedRed === true ||
		input.contract === null
	)
		return null;
	const first = mutationReportDeclaredChecks(input.contract, input.output).find(
		(entry) => !NO_CHECK_APPLIES.test(entry),
	);
	if (first === undefined) return null;
	return {
		reason: `the worker asked for a check the host did not run (${boundedCheck(first)})`,
		appliesWhen: "once that check passes",
	};
}

/** The receipt detail for a withheld merge, or null when the merge may proceed. */
export function mergeWithheldDetail(input: MergeGateInput): string | null {
	const verdict = mergeGateVerdict(input);
	if (verdict === null) return null;
	return `merge withheld: ${verdict.reason}; its work is committed on the preserved branch ${input.branch}, \`pancode fleet land ${input.branch}\` previews the merge and \`pancode fleet land ${input.branch} --yes\` lands it ${verdict.appliesWhen}; ${landCardClause(input.branch)}`;
}
