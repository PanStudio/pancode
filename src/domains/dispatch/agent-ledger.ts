// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What dispatch adds to the agent ledger's board: the run records' side of it. Assignments and sealed findings come
 * from runs, never from posts, and render above the posts the kernel board shows (`renderLedgerBoard`).
 *
 * The render never emits a count, a score, or a consensus line. A single-author finding is the one a merged summary
 * drops, and it is exactly the one a hidden-profile task turns on, so an uncorroborated finding is labeled and left
 * standing on its own rather than folded into a majority view.
 */

import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import type { BoardEntry, BoardOptions, LedgerReader, LedgerSeatRef } from "../agentives/index.js";
import {
	answeredKey,
	boardContributions,
	LEDGER_BOARD_MAX_CHARS,
	readLedgerSource,
	renderLedgerBoard,
	visibleEntries,
} from "../agentives/index.js";
import type { SettledRunRecord } from "../telemetry/index.js";
import type { RunEnvelope, RunLedgerProjection, RunOutcome, RunStatus } from "./types.js";

/**
 * Main reads every entry of a dispatch's collective, restricted ones included; the caller carries their sets into
 * main's flow state (`agentLedgerFlows`).
 */
const MAIN_READER: LedgerReader = { role: "coord", flowAdmits: () => true };

export type LedgerBoardRef = NonNullable<RunLedgerProjection["board"]>;

/** Whether the run sat on this collective's board. */
export function runOnBoard(run: RunEnvelope, board: LedgerBoardRef): boolean {
	return run.projection?.board?.ledger === board.ledger && run.projection.board.collective === board.collective;
}

function boardEntries(board: LedgerBoardRef) {
	const source = readLedgerSource(board.ledger);
	return {
		source,
		entries: visibleEntries(source, MAIN_READER).filter((entry) => entry.collective === board.collective),
	};
}

export interface LedgerAssignment {
	runId: string;
	assignmentId: string | null;
	agentId: string;
	task: string;
	readRoots: ReadonlyArray<string>;
	writeRoots: ReadonlyArray<string>;
	status: RunStatus;
	outcome: RunOutcome | null;
	toolCalls: number | null;
	grounding: string | null;
	scopeSource?: RunLedgerProjection["scopeSource"];
}

export interface LedgerReceiptFindings {
	runId: string;
	agentId: string;
	findings: ReadonlyArray<{ claim: string; path?: string; line?: number }>;
	ungrounded: ReadonlyArray<string>;
}

function oneLine(value: string): string {
	return value.replace(/\s+/gu, " ").trim();
}

export function projectLedgerAssignments(
	runs: ReadonlyArray<RunEnvelope>,
	readRun: (run: RunEnvelope) => SettledRunRecord | null,
): ReadonlyArray<LedgerAssignment> {
	return runs.map((run) => {
		const settled = readRun(run)?.settled;
		const scope = run.projection;
		return {
			runId: run.id,
			assignmentId: run.lineage?.rootRunId ?? null,
			agentId: run.agentId,
			task: Array.from(oneLine(run.task)).slice(0, 160).join(""),
			readRoots: scope?.readRoots ?? [],
			writeRoots: scope?.writeRoots ?? [],
			scopeSource: scope?.scopeSource ?? "none",
			status: run.status,
			outcome: run.outcome ?? null,
			toolCalls: settled?.toolCalls ?? null,
			grounding: settled?.validationGrounding
				? `claimed:${settled.validationGrounding.claimed} grounded:${settled.validationGrounding.grounded}`
				: null,
		};
	});
}

/** The reader supplies runs whose seal verified; only final passing helper handoffs are projected. */
export function projectReceiptFindings(
	runs: ReadonlyArray<RunEnvelope>,
	readRun: (run: RunEnvelope) => SettledRunRecord | null,
): ReadonlyArray<LedgerReceiptFindings> {
	return runs.flatMap((run) => {
		const record = readRun(run);
		const settled = record?.settled;
		const output = record?.result?.state === "resolved" ? record.result.value.output : null;
		const result = output?.structured;
		if (
			settled?.outcome !== "succeeded" ||
			settled.exitCode !== 0 ||
			output?.state !== "final" ||
			output.truncated ||
			settled.quality?.resultContract?.conformance !== "pass" ||
			result?.kind !== "scout-report"
		)
			return [];
		const findings: Array<{ claim: string; path?: string; line?: number }> = [];
		const ungrounded: string[] = [];
		if (Array.isArray(result.data.findings))
			for (const finding of result.data.findings) {
				if (!finding || typeof finding !== "object" || typeof finding.claim !== "string") continue;
				if (typeof finding.path !== "string" || typeof finding.line !== "number") ungrounded.push(finding.claim);
				else findings.push({ claim: finding.claim, path: finding.path, line: finding.line });
			}
		if (Array.isArray(result.data.ungroundedClaims))
			for (const claim of result.data.ungroundedClaims) if (typeof claim === "string") ungrounded.push(claim);
		return [{ runId: run.id, agentId: run.agentId, findings, ungrounded }];
	});
}

export interface LedgerBoardProjection {
	assignments?: ReadonlyArray<LedgerAssignment>;
	receiptFindings?: ReadonlyArray<LedgerReceiptFindings>;
	/**
	 * Runs whose answers the reader already holds (a dispatch or collect result prints each run's answer above the
	 * board): their sealed findings are not repeated, and a finding post restating one of them is left out.
	 */
	answered?: ReadonlyArray<LedgerReceiptFindings>;
}

function assignmentLine(item: LedgerAssignment): string {
	const scope =
		item.scopeSource === "none"
			? "scope undeclared"
			: `reads ${item.readRoots.map(oneLine).join(", ") || "workspace"}; writes ${item.writeRoots.map(oneLine).join(", ") || "none"}`;
	const task = Array.from(oneLine(item.task)).slice(0, 160).join("");
	return `${oneLine(item.agentId)} (run ${oneLine(item.runId)}) ${item.outcome ?? item.status}: "${task}"; ${scope}; tool calls ${item.toolCalls ?? "?"}; grounding ${item.grounding ?? "n/a"}`;
}

function findingLines(item: LedgerReceiptFindings): string[] {
	return [
		...item.findings.map(
			(finding) =>
				`${oneLine(item.agentId)} run ${oneLine(item.runId)}: ${oneLine(finding.claim)}${finding.path ? ` (${oneLine(finding.path)}${finding.line === undefined ? "" : `:${finding.line}`})` : " [ungrounded lead]"}`,
		),
		...item.ungrounded.map(
			(claim) => `${oneLine(item.agentId)} run ${oneLine(item.runId)}: ${oneLine(claim)} [ungrounded lead]`,
		),
	];
}

function boardOptions(projection: LedgerBoardProjection, maxChars = LEDGER_BOARD_MAX_CHARS): BoardOptions {
	const answered = new Set(
		(projection.answered ?? []).flatMap((item) => [
			...item.findings.map((finding) => answeredKey(item.runId, finding.claim)),
			...item.ungrounded.map((claim) => answeredKey(item.runId, claim)),
		]),
	);
	return {
		maxChars,
		assignments: (projection.assignments ?? []).map(assignmentLine),
		runFindings: (projection.receiptFindings ?? []).flatMap(findingLines),
		answered,
	};
}

/** The board text for entries a caller already read, with dispatch's own projections folded in. */
export function renderAgentLedger(
	entries: ReadonlyArray<BoardEntry>,
	projection: LedgerBoardProjection & { maxChars?: number } = {},
): string {
	return renderLedgerBoard(entries, boardOptions(projection, projection.maxChars));
}

/**
 * The board as one bounded section for a result the main model reads, headed by its size and watermark. Null when
 * there is nothing on it, so a result with nothing to add is byte-identical to one that never had a ledger. A closed
 * collective keeps its entries, so a late read still renders.
 */
export function renderAgentLedgerSection(board: LedgerBoardRef, projection: LedgerBoardProjection = {}): string | null {
	const { source, entries } = boardEntries(board);
	const count = boardContributions(entries);
	if (count === 0 && (projection.assignments?.length ?? 0) === 0 && (projection.receiptFindings?.length ?? 0) === 0)
		return null;
	const head = `agent ledger (${count} ${count === 1 ? "entry" : "entries"}, sequence ${source.entries.at(-1)?.seq ?? 0})`;
	return `${head}\n${renderLedgerBoard(entries, boardOptions(projection))}`;
}

/** The flow sets the entries main reads cite, for the caller to carry into main's own flow state. */
export function agentLedgerFlows(board: LedgerBoardRef): FlowRestrictionSet[] {
	const { source, entries } = boardEntries(board);
	return entries.flatMap((entry) => {
		const set = entry.flow === undefined ? undefined : source.flows.get(entry.flow);
		return set === undefined ? [] : [set];
	});
}

/**
 * The board a worker starts from, before its seat exists: what any member of the collective sees, restricted entries
 * left out (the prompt carries no flow state). `m0` is never a seat, so slot-addressed entries stay hidden.
 */
export function renderPeerBoard(ref: LedgerSeatRef, assignments: ReadonlyArray<LedgerAssignment>): string {
	const newcomer: LedgerReader = { role: "member", collective: ref.collective, member: "m0" };
	const entries = visibleEntries(readLedgerSource(ref.id), newcomer);
	return renderLedgerBoard(entries, boardOptions({ assignments }));
}
