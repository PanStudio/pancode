// SPDX-License-Identifier: LicenseRef-PanCode-1.0
// SPDX-FileCopyrightText: 2026 Anthony Kougkas
/**
 * Pure view model for the bounded read-only PanTerm worker view (#69).
 *
 * Browser-safe (`rule22`): no Node builtins, no value imports outside `src/core/views/**`.
 * Sanitization, secret redaction, glyph tables and money formatting stay in the interactive renderer.
 */

import type { RunFeedOutputEntry, WorkerCommandOutputPreview } from "../../domains/dispatch/run-event-journal.js";
import type { RunFeedLine } from "../../domains/dispatch/run-feed.js";
import type { RunEnvelope } from "../../domains/dispatch/types.js";
import type { DiffDocument } from "./diff-model.js";
import { runSurfaceState, type SurfaceState } from "./surface-state.js";

export type WorkerViewSurfaceState = Exclude<SurfaceState, "idle">;

export interface WorkerHeaderFacts {
	readonly runId: string;
	readonly agentId: string;
	readonly state: WorkerViewSurfaceState;
	readonly model: string;
	readonly connection: string;
	readonly host: string;
	readonly startedAt: string;
	readonly endedAt: string | null;
	readonly elapsed: string;
	readonly cost: string | null;
	readonly task?: string;
	readonly attempt: number | null;
	readonly terminal: boolean;
}

export interface WorkerProseSegment {
	readonly kind: "prose";
	readonly at: string;
	text: string;
	finalized: boolean;
}

export interface WorkerThinkingSegment {
	readonly kind: "thinking";
	readonly at: string;
	settled: boolean;
}

export type WorkerToolPairing = "matched" | "pending" | "unpaired_finish" | "ambiguous";
export type WorkerToolUnretainedNote = "diff" | "output";

export interface WorkerToolSegment {
	readonly kind: "tool";
	readonly at: string;
	finishedAt?: string;
	readonly tool: string;
	readonly callId?: string;
	verb?: string;
	detail?: string;
	outcome?: "ok" | "error" | "blocked";
	notExecuted?: "observation_budget";
	durationMs?: number;
	reason?: string;
	state: "running" | "settled";
	pairing: WorkerToolPairing;
	unresolved?: true;
	unretainedNote?: WorkerToolUnretainedNote;
	diffDoc?: DiffDocument;
	outputPreview?: WorkerCommandOutputPreview;
}

export type WorkerNoticeLevel = "info" | "success" | "warning" | "error" | "retry";

export interface WorkerNoticeSegment {
	readonly kind: "notice";
	readonly at: string;
	readonly level: WorkerNoticeLevel;
	readonly label: string;
	readonly detail?: string;
}

export interface WorkerTransitionSegment {
	readonly kind: "transition";
	readonly at: string;
	readonly fromRunId: string;
	readonly toRunId: string;
	readonly attempt: number;
	readonly reason?: string;
}

export type WorkerViewSegment =
	| WorkerProseSegment
	| WorkerThinkingSegment
	| WorkerToolSegment
	| WorkerNoticeSegment
	| WorkerTransitionSegment;

export interface WorkerGateSummary {
	readonly cause: "verdict_failed";
	readonly message: string;
	readonly failedChecks: readonly string[];
}

export interface WorkerSummaryFacts {
	readonly evidence: string;
	readonly sealFailed: boolean;
	readonly sealed: boolean;
	readonly modelObservation?: string;
	readonly cost?: string;
	readonly settledLabel?: string;
	readonly outcome: string | null;
	readonly outcomeDetail: string | null;
	readonly gate?: WorkerGateSummary;
}

export interface WorkerViewState {
	readonly header: WorkerHeaderFacts;
	readonly segments: readonly WorkerViewSegment[];
	readonly summary: WorkerSummaryFacts;
	readonly journalPresent: boolean;
	readonly journalUnavailableReason?: string;
	readonly journalPath: string;
	readonly feedTruncated: boolean;
	readonly incompleteHistoryNotice?: string;
	readonly terminal: boolean;
	readonly needsInput: boolean;
}

export interface BuildWorkerViewStateInput {
	readonly run: RunEnvelope;
	readonly lines: readonly RunFeedLine[];
	readonly outputs?: readonly RunFeedOutputEntry[];
	readonly journalPresent: boolean;
	readonly journalUnavailableReason?: string;
	readonly journalPath: string;
	readonly feedTruncated: boolean;
	readonly feedTerminal: { readonly outcome: string; readonly detail?: string } | null;
	readonly needsInput: boolean;
	readonly elapsed: string;
	readonly headerCost: string | null;
	readonly summary: WorkerSummaryFacts;
	readonly priorTransitions?: readonly WorkerTransitionSegment[];
}

const EDIT_WRITE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "artifact"]);
const SHELL_VERIFY_TOOLS: ReadonlySet<string> = new Set(["bash", "run_script", "verify"]);

const QUIET_EVENTS: ReadonlySet<string> = new Set([
	"agent_start",
	"agent_end",
	"message_start",
	"message_update",
	"message_end",
	"turn_start",
	"turn_end",
	"pancode_helper_result",
	"pancode_model_call",
	"pancode_tool_observation",
	"pancode_repair_rounds_started",
	"pancode_telemetry",
]);

function unretainedNoteFor(
	tool: string,
	notExecuted: "observation_budget" | undefined,
): WorkerToolUnretainedNote | undefined {
	if (notExecuted !== undefined) return undefined;
	if (EDIT_WRITE_TOOLS.has(tool)) return "diff";
	if (SHELL_VERIFY_TOOLS.has(tool)) return "output";
	return undefined;
}

function endsProse(line: RunFeedLine): boolean {
	if (line.kind !== "event") return line.kind === "result" || line.kind === "terminal";
	return (
		line.type === "thinking" ||
		line.type === "attempt_start" ||
		line.type === "message_end" ||
		line.type === "agent_end" ||
		line.type === "pancode_tool_start" ||
		line.type === "pancode_tool_finish" ||
		line.type === "pancode_tool_observation"
	);
}

function isJsonObject(text: string): boolean {
	if (!text.startsWith("{") || !text.endsWith("}")) return false;
	try {
		const value: unknown = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value);
	} catch {
		return false;
	}
}

function eventWords(type: string): string {
	return (type.startsWith("pancode_") ? type.slice("pancode_".length) : type).replaceAll("_", " ");
}

function noticeLevelForEvent(type: string): WorkerNoticeLevel {
	if (type === "pancode_permission_escalated" || type === "pancode_helper_result_rejected") return "warning";
	if (type === "pancode_permission_resolved") return "success";
	if (type.includes("retry") || type === "attempt_start") return "retry";
	if (type.includes("error") || type.includes("fail")) return "error";
	return "info";
}

/**
 * Balance unclosed Markdown fenced code blocks (` ``` ` or ` ~~~ `) so a truncated or mid-stream prose segment
 * cannot bleed its fence state into subsequent rendered rows.
 */
export function balanceMarkdownFences(text: string): string {
	if (!text.includes("```") && !text.includes("~~~")) return text;
	const lines = text.split("\n");
	let openFence: { char: "`" | "~"; length: number } | null = null;
	for (const line of lines) {
		const match = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		if (match === null) continue;
		const marker = match[1];
		const rest = match[2] ?? "";
		if (marker === undefined) continue;
		const char = marker[0] as "`" | "~";
		if (openFence === null) {
			// CommonMark: backtick fence info strings cannot contain backticks.
			if (char === "`" && rest.includes("`")) continue;
			openFence = { char, length: marker.length };
		} else if (char === openFence.char && marker.length >= openFence.length && rest.trim().length === 0) {
			openFence = null;
		}
	}
	if (openFence === null) return text;
	const closing = openFence.char.repeat(openFence.length);
	return text.endsWith("\n") ? `${text}${closing}` : `${text}\n${closing}`;
}

/**
 * Positive retry-only predicate: identifies a unique, unambiguous retry attempt for a terminal run.
 * Returns `null` when zero or more than one candidate matches, or when lineage does not positively
 * prove a same-depth `attempt + 1` retry whose `parentRunId` is `current.id`.
 */
export function findPositiveRetry(
	current: RunEnvelope,
	runs: readonly RunEnvelope[],
	visited: ReadonlySet<string>,
): RunEnvelope | null {
	if (current.endedAt === null || current.lineage == null) return null;
	const currentStartedMs = Date.parse(current.startedAt);
	if (!Number.isFinite(currentStartedMs)) return null;
	const matches: RunEnvelope[] = [];
	for (const candidate of runs) {
		if (candidate.id === current.id || visited.has(candidate.id)) continue;
		if (candidate.lineage == null) continue;
		if (candidate.lineage.parentRunId !== current.id) continue;
		if (candidate.lineage.rootRunId !== current.lineage.rootRunId) continue;
		if (candidate.lineage.depth !== current.lineage.depth) continue;
		if (candidate.lineage.attempt !== current.lineage.attempt + 1) continue;
		const candidateStartedMs = Date.parse(candidate.startedAt);
		if (!Number.isFinite(candidateStartedMs) || candidateStartedMs < currentStartedMs) continue;
		if (candidate.agentId !== current.agentId || candidate.sessionId !== current.sessionId) continue;
		if (
			current.owner != null &&
			candidate.owner != null &&
			(candidate.owner.pid !== current.owner.pid || candidate.owner.host !== current.owner.host)
		) {
			continue;
		}
		matches.push(candidate);
	}
	return matches.length === 1 ? (matches[0] ?? null) : null;
}

function isCleanSuccess(terminal: boolean, outcome: string | null, summary: WorkerSummaryFacts): boolean {
	if (!terminal) return false;
	if (!summary.sealed || summary.sealFailed) return false;
	if (outcome !== "succeeded" && outcome !== "completed") return false;
	if (summary.gate !== undefined) return false;
	return true;
}

function incompleteHistoryNoticeOf(feedTruncated: boolean, sawJournalTruncated: boolean): string | undefined {
	if (!feedTruncated) return undefined;
	return sawJournalTruncated ? "Earlier history was truncated by the feed cap" : "Earlier history is incomplete";
}

function applyToolFinish(
	target: WorkerToolSegment,
	line: Extract<RunFeedLine, { kind: "event" }>,
	pairing: WorkerToolPairing,
): void {
	target.state = "settled";
	target.pairing = pairing;
	target.finishedAt = line.at;
	if (line.outcome !== undefined) target.outcome = line.outcome;
	if (line.notExecuted !== undefined) target.notExecuted = line.notExecuted;
	if (line.durationMs !== undefined) target.durationMs = line.durationMs;
	if (line.reason !== undefined) target.reason = line.reason;
	if (target.verb === undefined && line.verb !== undefined) target.verb = line.verb;
	if (target.detail === undefined && line.detail !== undefined) target.detail = line.detail;
	const note = unretainedNoteFor(target.tool, target.notExecuted);
	if (note !== undefined) target.unretainedNote = note;
}

function findToolSegmentForOutput(
	segments: readonly WorkerViewSegment[],
	entry: RunFeedOutputEntry,
): WorkerToolSegment | null {
	if (entry.callId !== undefined) {
		if (entry.callId.length === 0) return null;
		for (let i = segments.length - 1; i >= 0; i -= 1) {
			const seg = segments[i];
			if (seg?.kind === "tool" && seg.callId === entry.callId) return seg;
		}
		return null;
	}
	const candidates: WorkerToolSegment[] = [];
	for (const seg of segments) {
		if (
			seg.kind === "tool" &&
			seg.tool === entry.tool &&
			seg.callId === undefined &&
			seg.diffDoc === undefined &&
			seg.outputPreview === undefined
		) {
			candidates.push(seg);
		}
	}
	return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function foldRunFeedOutputs(
	segments: readonly WorkerViewSegment[],
	outputs: readonly RunFeedOutputEntry[] | undefined,
): void {
	if (outputs === undefined || outputs.length === 0) return;
	for (const entry of outputs) {
		const target = findToolSegmentForOutput(segments, entry);
		if (target === null) continue;
		if (entry.diffDoc !== undefined) target.diffDoc = entry.diffDoc;
		if (entry.outputPreview !== undefined) target.outputPreview = entry.outputPreview;
		delete target.unretainedNote;
	}
}

/**
 * Build the pure, structured worker view state from durable run inputs.
 */
export function buildWorkerViewState(input: BuildWorkerViewStateInput): WorkerViewState {
	const { run, lines, summary } = input;
	const terminal = input.feedTerminal !== null || run.endedAt !== null;
	const effectiveNeedsInput = terminal ? false : input.needsInput;
	const outcome = summary.outcome ?? input.feedTerminal?.outcome ?? run.outcome ?? null;
	const rawState = runSurfaceState({
		ended: terminal,
		clean: isCleanSuccess(terminal, outcome, summary),
		needsInput: effectiveNeedsInput,
	});
	const state: WorkerViewSurfaceState = rawState === "idle" ? "working" : rawState;

	const segments: WorkerViewSegment[] = [];
	if (input.priorTransitions !== undefined) {
		for (const transition of input.priorTransitions) segments.push(transition);
	}

	const pendingTools: WorkerToolSegment[] = [];
	// Held in an object: TypeScript does not see the closures below reassign a plain `let`.
	const open: {
		prose: { segment: WorkerProseSegment; raw: string; report: boolean } | null;
		thinking: WorkerThinkingSegment | null;
	} = { prose: null, thinking: null };
	let sawJournalTruncated = false;

	const settleThinking = (): void => {
		if (open.thinking !== null) {
			open.thinking.settled = true;
			open.thinking = null;
		}
	};

	const settleProse = (finalized: boolean): void => {
		const prose = open.prose;
		if (prose === null) return;
		const trimmed = prose.raw.trim();
		const idx = segments.indexOf(prose.segment);
		if (prose.report && isJsonObject(trimmed)) {
			const notice: WorkerNoticeSegment = {
				kind: "notice",
				at: prose.segment.at,
				level: "info",
				label: "result submitted",
			};
			if (idx >= 0) segments[idx] = notice;
		} else if (trimmed.length === 0) {
			if (idx >= 0) segments.splice(idx, 1);
		} else {
			prose.segment.text = balanceMarkdownFences(trimmed);
			prose.segment.finalized = finalized;
		}
		open.prose = null;
	};

	const appendProse = (at: string, text: string): void => {
		settleThinking();
		if (open.prose === null) {
			const segment: WorkerProseSegment = { kind: "prose", at, text: "", finalized: false };
			segments.push(segment);
			open.prose = { segment, raw: "", report: false };
		}
		open.prose.raw += text;
	};

	for (const line of lines) {
		if (line.kind === "journal_truncated") {
			sawJournalTruncated = true;
			continue;
		}
		if (line.kind === "open") continue;

		if (line.kind === "event" && line.type === "text") {
			if (line.detail !== undefined && line.detail.length > 0) appendProse(line.at, line.detail);
			continue;
		}
		if (line.kind === "event" && line.type === "message_end" && line.detail !== undefined && line.detail.length > 0) {
			appendProse(line.at, line.detail);
		}
		if (line.kind === "event" && line.type === "pancode_helper_result" && open.prose !== null) {
			open.prose.report = true;
		}
		if (endsProse(line)) settleProse(true);

		if (line.kind === "event") {
			if (QUIET_EVENTS.has(line.type)) continue;

			if (line.type === "thinking") {
				if (open.thinking === null) {
					open.thinking = { kind: "thinking", at: line.at, settled: false };
					segments.push(open.thinking);
				}
				continue;
			}

			settleThinking();

			if (line.type === "pancode_tool_start") {
				const tool = line.tool?.trim() ?? "";
				if (tool.length > 0) {
					const seg: WorkerToolSegment = {
						kind: "tool",
						at: line.at,
						tool,
						...(line.callId !== undefined && line.callId.length > 0 ? { callId: line.callId } : {}),
						...(line.verb !== undefined ? { verb: line.verb } : {}),
						...(line.detail !== undefined ? { detail: line.detail } : {}),
						state: "running",
						pairing: "pending",
					};
					segments.push(seg);
					pendingTools.push(seg);
				}
				continue;
			}

			if (line.type === "pancode_tool_finish") {
				const tool = line.tool?.trim() ?? "";
				if (tool.length > 0) {
					const callId = line.callId !== undefined && line.callId.length > 0 ? line.callId : undefined;
					if (callId !== undefined) {
						const matchIndex = pendingTools.findIndex((pending) => pending.callId === callId);
						if (matchIndex >= 0) {
							const matched = pendingTools.splice(matchIndex, 1)[0];
							if (matched !== undefined) applyToolFinish(matched, line, "matched");
						} else {
							const standalone: WorkerToolSegment = {
								kind: "tool",
								at: line.at,
								tool,
								callId,
								state: "settled",
								pairing: "unpaired_finish",
							};
							applyToolFinish(standalone, line, "unpaired_finish");
							segments.push(standalone);
						}
					} else {
						const matchingIndices: number[] = [];
						for (let i = 0; i < pendingTools.length; i += 1) {
							if (pendingTools[i]?.tool === tool) matchingIndices.push(i);
						}
						if (matchingIndices.length === 1 && matchingIndices[0] !== undefined) {
							const matched = pendingTools.splice(matchingIndices[0], 1)[0];
							if (matched !== undefined) applyToolFinish(matched, line, "matched");
						} else {
							const standalone: WorkerToolSegment = {
								kind: "tool",
								at: line.at,
								tool,
								state: "settled",
								pairing: "ambiguous",
							};
							applyToolFinish(standalone, line, "ambiguous");
							segments.push(standalone);
						}
					}
				}
				continue;
			}

			if (line.type === "pancode_helper_result_rejected") {
				const detailParts = [line.reason, line.detail !== undefined ? `submitted ${line.detail}` : undefined].filter(
					(part): part is string => part !== undefined && part.length > 0,
				);
				segments.push({
					kind: "notice",
					at: line.at,
					level: "warning",
					label: "result rejected",
					...(detailParts.length > 0 ? { detail: detailParts.join(" — ") } : {}),
				});
				continue;
			}

			segments.push({
				kind: "notice",
				at: line.at,
				level: noticeLevelForEvent(line.type),
				label: eventWords(line.type),
				...(line.reason !== undefined ? { detail: line.reason } : line.detail !== undefined ? { detail: line.detail } : {}),
			});
			continue;
		}

		settleThinking();

		if (line.kind === "result") {
			segments.push({
				kind: "notice",
				at: line.at,
				level: line.outcome === "succeeded" || line.outcome === "completed" ? "success" : "warning",
				label: `result (${line.outcome}, exit ${line.exitCode ?? "unknown"})`,
			});
			continue;
		}

		if (line.kind === "terminal") {
			segments.push({
				kind: "notice",
				at: line.at,
				level: line.outcome === "succeeded" || line.outcome === "completed" ? "success" : "error",
				label: `terminal (${line.outcome})`,
				...(line.detail !== undefined && line.detail.length > 0 ? { detail: line.detail } : {}),
			});
		}
	}

	settleProse(terminal);
	if (terminal) {
		settleThinking();
		for (const pending of pendingTools) {
			pending.unresolved = true;
		}
	}
	foldRunFeedOutputs(segments, input.outputs);

	const header: WorkerHeaderFacts = {
		runId: run.id,
		agentId: run.agentId,
		state,
		model: run.wireModelId,
		connection: run.connectionId,
		host: run.host?.id ?? "local",
		startedAt: run.startedAt,
		endedAt: run.endedAt,
		elapsed: input.elapsed,
		cost: input.headerCost,
		...(run.task.trim().length > 0 ? { task: run.task } : {}),
		attempt: run.lineage?.attempt ?? null,
		terminal,
	};

	const incompleteHistoryNotice = incompleteHistoryNoticeOf(input.feedTruncated, sawJournalTruncated);

	return {
		header,
		segments,
		summary,
		journalPresent: input.journalPresent,
		...(input.journalUnavailableReason !== undefined ? { journalUnavailableReason: input.journalUnavailableReason } : {}),
		journalPath: input.journalPath,
		feedTruncated: input.feedTruncated,
		...(incompleteHistoryNotice !== undefined ? { incompleteHistoryNotice } : {}),
		terminal,
		needsInput: effectiveNeedsInput,
	};
}
