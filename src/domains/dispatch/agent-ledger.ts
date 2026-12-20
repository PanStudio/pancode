// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * What dispatch adds to the agent ledger's board: the run records' side of it. Assignments come from runs, never
 * from posts, and render above the posts the kernel board shows (`renderLedgerBoard`).
 *
 * The render never emits a count, a score, or a consensus line. A single-author finding is the one a merged summary
 * drops, and it is exactly the one a hidden-profile task turns on, so an uncorroborated finding is labeled and left
 * standing on its own rather than folded into a majority view.
 */

import type { FlowRestrictionSet } from "../../core/flow-restrictions.js";
import type { BodyOf } from "../../lib/worker-wire/agentives.js";
import type { LedgerReader, LedgerSeatRef, LedgerSource } from "../agentives/index.js";
import {
	answeredKey,
	boardContributions,
	LEDGER_BOARD_MAX_CHARS,
	readLedgerSource,
	readWorkspaceLedgers,
	renderLedgerBoard,
	visibleEntries,
	workspaceSharedEntries,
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

interface LedgerReceiptFindings {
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

function assignmentLine(item: LedgerAssignment): string {
	const scope =
		item.scopeSource === "none"
			? "scope undeclared"
			: `reads ${item.readRoots.map(oneLine).join(", ") || "workspace"}; writes ${item.writeRoots.map(oneLine).join(", ") || "none"}`;
	const task = Array.from(oneLine(item.task)).slice(0, 160).join("");
	return `${oneLine(item.agentId)} (run ${oneLine(item.runId)}) ${item.outcome ?? item.status}: "${task}"; ${scope}; tool calls ${item.toolCalls ?? "?"}; grounding ${item.grounding ?? "n/a"}`;
}

/**
 * The peers' own posts as one bounded section for a result the main model reads, headed by its size and watermark.
 * `answered` is the sealed findings of the runs a dispatch or collect result prints above the board: the section then
 * leaves out how each run ended and every post restating one of those findings, which that result already says. Null
 * when nothing is left, so a result with nothing to add is byte-identical to one that never had a ledger. A closed
 * collective keeps its entries, so a late read still renders.
 */
export function renderAgentLedgerSection(
	board: LedgerBoardRef,
	answered?: ReadonlyArray<LedgerReceiptFindings>,
): string | null {
	const { source, entries } = boardEntries(board);
	const held = answered && {
		answered: new Set(
			answered.flatMap((item) => [
				...item.findings.map((finding) => answeredKey(item.runId, finding.claim)),
				...item.ungrounded.map((claim) => answeredKey(item.runId, claim)),
			]),
		),
	};
	const count = boardContributions(entries, held?.answered);
	if (count === 0) return null;
	const head = `agent ledger (${count} ${count === 1 ? "entry" : "entries"}, sequence ${source.entries.at(-1)?.seq ?? 0})`;
	return `${head}\n${renderLedgerBoard(entries, { maxChars: LEDGER_BOARD_MAX_CHARS, ...held })}`;
}

/** The flow sets the entries main reads cite, for the caller to carry into main's own flow state. */
export function agentLedgerFlows(board: LedgerBoardRef): FlowRestrictionSet[] {
	const { source, entries } = boardEntries(board);
	return entries.flatMap((entry) => {
		const set = entry.flow === undefined ? undefined : source.flows.get(entry.flow);
		return set === undefined ? [] : [set];
	});
}

function isBlindedCollective(source: LedgerSource, collective: string): boolean {
	const competitorsRoots = new Set<string>();
	let own: BodyOf<"collective.open"> | undefined;
	for (const entry of source.entries) {
		if (entry.body.kind !== "collective.open") continue;
		if (entry.body.form === "competitors" && entry.body.root !== undefined) {
			competitorsRoots.add(entry.body.root);
		}
		if (entry.collective === collective) own = entry.body;
	}
	if (own === undefined) return false;
	if (own.form === "competitors" || own.audience === "slot" || own.audience === "round") return true;
	return own.form === "peers" && own.root !== undefined && competitorsRoots.has(own.root);
}

/**
 * The board a worker starts from, before its seat exists: what any member of the collective sees, restricted entries
 * left out (the prompt carries no flow state). `m0` is never a seat, so slot-addressed entries stay hidden.
 */
export function renderPeerBoard(
	ref: LedgerSeatRef,
	assignments: ReadonlyArray<LedgerAssignment>,
	cwd?: string,
): string {
	const source = readLedgerSource(ref.id);
	const newcomer: LedgerReader = { role: "member", collective: ref.collective, member: "m0" };
	const entries = visibleEntries(source, newcomer);
	const effectiveCwd = cwd ?? source.workspace;
	const workspacePeers =
		effectiveCwd !== undefined && !isBlindedCollective(source, ref.collective)
			? workspaceSharedEntries(readWorkspaceLedgers({ cwd: effectiveCwd, excludeLedger: ref.id }))
			: [];
	return renderLedgerBoard(entries, {
		maxChars: LEDGER_BOARD_MAX_CHARS,
		assignments: assignments.map(assignmentLine),
		localCollective: ref.collective,
		...(workspacePeers.length > 0 ? { workspacePeers } : {}),
	});
}

/**
 * Read-only prior workspace findings for a non-peer worker: shared entries from earlier non-isolated collectives on
 * the same ledger (excluding this run's own collective) plus sibling workspace sessions' ledgers. Flow-restricted
 * entries are omitted so restricted data never enters prompts. Returns null for blinded collectives or when there are
 * no prior board contributions.
 */
export function renderWorkspacePriorBoard(ref: LedgerSeatRef, cwd?: string): string | null {
	const source = readLedgerSource(ref.id);
	if (isBlindedCollective(source, ref.collective)) return null;
	const reader: LedgerReader = { role: "member", collective: ref.collective, member: "m0" };
	const priorLocal = visibleEntries(source, reader).filter((entry) => entry.collective !== ref.collective);
	const effectiveCwd = cwd !== undefined && cwd.trim().length > 0 ? cwd : source.workspace;
	const workspacePeers =
		effectiveCwd !== undefined
			? workspaceSharedEntries(readWorkspaceLedgers({ cwd: effectiveCwd, excludeLedger: ref.id }))
			: [];
	if (boardContributions(priorLocal) === 0 && workspacePeers.length === 0) return null;
	return renderLedgerBoard(priorLocal, {
		maxChars: LEDGER_BOARD_MAX_CHARS,
		roster: { self: "m0", collective: ref.collective, entries: priorLocal },
		...(workspacePeers.length > 0 ? { workspacePeers } : {}),
	});
}
